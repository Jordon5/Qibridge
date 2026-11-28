import http from 'node:http';
import { spawn } from 'node:child_process';
import { createStreamReplay } from './stream-replay.mjs';
import { createSessionStatus } from './session-status.mjs';
import { createEngineRouter } from './engine-router.mjs';
import { createPiClient } from './pi-client.mjs';
import { createSessionIndex } from './session-index.mjs';
import { createManagedDsh, resolveDshEntry } from './managed-dsh.mjs';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { delimiter, join } from 'node:path';

const require = createRequire(import.meta.url);
const error = (code, message, status = 502) => Object.assign(new Error(message), { code, status });
const validate = condition => { if (!condition) throw error('invalid', 'Invalid request fields', 400); };
const text = value => typeof value === 'string' && value.trim().length > 0;
const integer = value => Number.isSafeInteger(value) && value >= 0;
function fields(value, allowed) { validate(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => allowed.includes(key))); }
function strings(value, names) { for (const name of names) validate(value[name] === undefined || text(value[name])); }
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IMAGE_BYTES = 8 * 1024 * 1024;
function imageData(mediaType, data) {
  validate(IMAGE_TYPES.has(mediaType) && typeof data === 'string' && data.length > 0);
  if (data.length > Math.ceil(IMAGE_BYTES / 3) * 4) throw error('invalid', 'Image too large', 413);
  validate(data.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(data));
  const bytes = Buffer.from(data, 'base64');
  validate(bytes.length > 0 && bytes.toString('base64') === data);
  if (bytes.length > IMAGE_BYTES) throw error('invalid', 'Image too large', 413);
  const signature = mediaType === 'image/png' ? bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
    : mediaType === 'image/jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
    : mediaType === 'image/gif' ? ['GIF87a','GIF89a'].includes(bytes.subarray(0,6).toString('ascii'))
    : bytes.subarray(0,4).toString('ascii') === 'RIFF' && bytes.subarray(8,12).toString('ascii') === 'WEBP';
  validate(signature);
  return bytes;
}
function textOnlyAttachments(value) {
  if (value !== undefined && (!Array.isArray(value) || value.length !== 0)) throw error('invalid', 'Text-only conversations do not support images or attachments', 400);
}

const TERRA_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const TERRA_DEFAULT_EFFORT = 'medium';
const isTerra = (provider, model) => provider === 'iottepagpt' && model === 'gpt-6.1-terra';
function terraSelection(options) {
  if (!isTerra(options.provider, options.model)) return options;
  const reasoningEffort = options.reasoningEffort === undefined ? TERRA_DEFAULT_EFFORT : options.reasoningEffort;
  if (!TERRA_EFFORTS.includes(reasoningEffort)) throw error('invalid', 'Invalid reasoningEffort for iottepagpt/gpt-6.1-terra; expected one of: ' + TERRA_EFFORTS.join(', '), 400);
  return { ...options, reasoningEffort };
}
function terraCatalog(catalog) {
  if (!Array.isArray(catalog?.groups)) return catalog;
  return { ...catalog, groups: catalog.groups.map(group => group.id !== 'iottepagpt' || !Array.isArray(group.models) ? group : {
    ...group, models: group.models.map(model => !isTerra(group.id, model.id) || !Array.isArray(model.reasoning?.efforts) ? model : {
      ...model, reasoning: {
        ...model.reasoning,
        efforts: model.reasoning.efforts.filter(effort => TERRA_EFFORTS.includes(effort.id)),
        defaultEffort: TERRA_DEFAULT_EFFORT
      }
    })
  }) };
}

async function sessionControl(client, sessionId, action, body) {
  if (action === 'create') {
    if (body?.engine === 'pi') fields(body, ['engine', 'cwd']);
    else fields(body, ['engine', 'cwd', 'workspaceId', 'sessionId', 'agentPreset']);
    strings(body, ['cwd', 'workspaceId', 'sessionId', 'agentPreset']);
    validate(body.engine === undefined || ['dsh', 'pi'].includes(body.engine));
    validate(!(body.cwd && body.workspaceId));
    const { engine, ...request } = body;
    return client.create(engine === 'pi' ? { ...request, engine } : request);
  }
  if (action === 'rename') { fields(body, ['title']); validate(text(body.title)); return client.rename(sessionId, body.title); }
  if (action === 'fork') { fields(body, ['atSeq', 'allowMigration']); validate(body.atSeq === undefined || integer(body.atSeq)); validate(body.allowMigration === undefined || typeof body.allowMigration === 'boolean'); return client.fork(sessionId, body); }
  if (['model', 'selectModel'].includes(action)) {
    fields(body, ['provider', 'model', 'reasoningEffort']); validate(text(body.provider) && text(body.model));
    // DSH's target-model adapter validates all explicit effort values, including malformed ones.
    if (sessionId.startsWith('pi:') || !isTerra(body.provider, body.model)) strings(body, ['reasoningEffort']);
    return client.selectModel(sessionId, body);
  }
  if (action === 'permission') { fields(body, ['value']); validate(text(body.value) && /^[\w-]+$/.test(body.value)); return client.permission(sessionId, body.value); }
  if (action === 'queue') {
    fields(body, ['itemId', 'action']); validate(text(body.itemId)); fields(body.action, body.action?.kind === 'edit' ? ['kind', 'content'] : ['kind']); validate(['edit', 'remove', 'steer'].includes(body.action.kind));
    if (body.action.kind === 'edit') { validate(Array.isArray(body.action.content) && body.action.content.length > 0); for (const part of body.action.content) { fields(part, ['type', 'text']); validate(part.type === 'text' && typeof part.text === 'string'); } validate(body.action.content.some(part => part.text.trim())); }
    return client.queue(sessionId, body);
  }
  if (action.startsWith('questions/')) {
    fields(body, ['answers']); validate(Array.isArray(body.answers));
    for (const answer of body.answers) { fields(answer, ['id', 'selected', 'custom']); validate(text(answer.id) && Array.isArray(answer.selected) && answer.selected.every(text)); validate(answer.custom === undefined || typeof answer.custom === 'string'); }
    let callId; try { callId = decodeURIComponent(action.slice(10)); } catch { validate(false); } validate(text(callId) && callId.length <= 512);
    return client.answerQuestions(sessionId, callId, body);
  }
  throw error('not_found', 'Not found', 404);
}

export function createDshClient({ baseUrl, token, getToken = () => token, WebSocketImpl, fetchImpl = fetch, heartbeatMs = 15000, now = Date.now }) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw error('configuration', 'Invalid DSH_URL', 500);
  if (base.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw error('configuration', 'Plain HTTP DSH_URL must use loopback', 500);
  let active, connecting;
  const streams = new Map();
  const lifecycleListeners = new Set();
  const pending = new Map();
  let leaseUntil = 0, leaseTimer, closed = false, releasing = Promise.resolve();
  const visible = () => !closed && now() < leaseUntil;
  function connectionLost(peer) {
    if (active !== peer) return;
    active = undefined;
    for (const listener of lifecycleListeners) { try { listener('connection/lost'); } catch {} }
  }
  function abandon(peer) {
    for (const [id, entry] of pending) if (entry.peer === peer) pending.delete(id);
  }
  async function deliver(entry, outcome) {
    if (entry.peer !== active || entry.peer.ws.readyState !== 1) throw error('stale_interaction', 'Interaction connection expired', 409);
    try { return await rpc('$events/result', { clientId: entry.clientId, eventId: entry.eventId, outcome }, entry.peer); }
    catch (err) { abandon(entry.peer); entry.peer.ws.close(); throw err; }
  }
  async function release() {
    leaseUntil = 0; clearTimeout(leaseTimer);
    const entries = [...pending.values()]; pending.clear();
    const previous = releasing;
    releasing = Promise.allSettled([previous, ...entries.map(entry => deliver(entry, { kind: 'next' }))]);
    await releasing;
  }
  function events(peer) {
    const streamId = randomUUID(); peer.eventStreamId = streamId; peer.streamIds.add(streamId);
    streams.set(streamId, (err, frame) => {
      if (err || frame.type === 'end' || frame.type === 'error') { abandon(peer); streams.delete(streamId); peer.streamIds.delete(streamId); if (active === peer) { connectionLost(peer); peer.ws.close(); } return; }
      if (frame.type !== 'item') return;
      const value = frame.value;
      if (!peer.clientId) {
        if (value?.type !== 'ready' || typeof value.clientId !== 'string' || !value.clientId) { peer.ws.close(); return; }
        peer.clientId = value.clientId; return;
      }
      if (value?.type === 'emit') {
        if (['api-session/status', 'api-session/error'].includes(value.event) && Array.isArray(value.args) && value.args.length === 2 && text(value.args[0]) && (value.event === 'api-session/status' ? typeof value.args[1] === 'boolean' : typeof value.args[1] === 'string')) {
          for (const listener of lifecycleListeners) { try { listener(value.event, ...value.args); } catch {} }
        }
        return;
      }
      if (value?.type === 'cancel') { pending.delete(value.eventId); return; }
      if (value?.type !== 'waterfall' || typeof value.eventId !== 'string' || !value.eventId) return;
      const entry = { ...value, clientId: peer.clientId, peer };
      if (value.event === 'approval/request' && typeof value.agentId === 'string' && value.request && typeof value.request === 'object' && visible()) pending.set(value.eventId, entry);
      else void deliver(entry, { kind: 'next' }).catch(() => {});
    });
    peer.ws.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }));
  }
  async function interactions() {
    const reclaim = !visible(), previousStream = active?.eventStreamId;
    if (reclaim && pending.size) await release();
    await releasing;
    leaseUntil = now() + heartbeatMs; clearTimeout(leaseTimer);
    leaseTimer = setTimeout(() => { void release(); }, heartbeatMs); leaseTimer.unref?.();
    const peer = await connect();
    // A new answering subscription receives the host's still-pending waterfalls again.
    // Refresh only when foreground ownership resumes, never on ordinary heartbeats.
    if (reclaim && previousStream && peer.eventStreamId === previousStream) {
      streams.delete(previousStream); peer.streamIds.delete(previousStream);
      peer.ws.send(JSON.stringify({ type: 'cancel', streamId: previousStream }));
      peer.clientId = undefined;
      events(peer);
    }
    return { pending: [...pending.values()].map(({ eventId, agentId, event, request }) => ({ eventId, agentId, event, request })), heartbeatMs };
  }
  async function decide(eventId, decision) {
    if (!['allowed-once', 'rejected'].includes(decision)) throw error('invalid', 'Invalid decision', 400);
    if (!visible()) { await release(); throw error('stale_interaction', 'Browser heartbeat expired', 409); }
    const entry = pending.get(eventId);
    if (!entry) throw error('stale_interaction', 'Interaction is no longer pending', 409);
    pending.delete(eventId);
    await deliver(entry, { kind: 'result', value: decision });
    return { accepted: true };
  }
  async function establish() {
    const token = getToken();
    if (!token) throw error('dsh_unavailable', 'DSH is not ready', 503);
    let WS = WebSocketImpl;
    if (!WS) { try { WS = require('ws'); } catch { throw error('configuration', 'Install the ws package', 503); } }
    const url = new URL('/connect', base);
    url.searchParams.set('token', token);
    url.searchParams.set('interactions', 'answer');
    let res;
    try { res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(10000) }); }
    catch { throw error('dsh_unavailable', 'Unable to connect to DSH'); }
    if (res.status !== 302) throw error('dsh_auth', 'DSH authentication failed', 502);
    const cookie = res.headers.get('set-cookie')?.split(';', 1)[0];
    if (!cookie) throw error('dsh_protocol', 'DSH did not issue a cookie');
    const wsUrl = new URL('/api/remote.mux', base); wsUrl.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WS(wsUrl, { headers: { cookie }, maxPayload: 4 * 1024 * 1024 });
    const peer = { cookie, ws, streamIds: new Set() };
    ws.on('message', data => {
      if (Buffer.byteLength(data) > 4 * 1024 * 1024) { ws.close(); return; }
      let frame; try { frame = JSON.parse(String(data)); } catch { return; }
      if (frame && peer.streamIds.has(frame.streamId)) streams.get(frame.streamId)?.(null, frame);
    });
    ws.on('close', () => { connectionLost(peer); abandon(peer); for (const streamId of [...peer.streamIds]) streams.get(streamId)?.(error('dsh_unavailable', 'DSH connection closed')); });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.terminate(); reject(error('dsh_timeout', 'DSH connection timed out')); }, 10000);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', () => { clearTimeout(timer); reject(error('dsh_unavailable', 'DSH connection failed')); });
    });
    ws.on('error', () => {});
    if (closed || ws.readyState !== 1) { ws.close(); throw error('dsh_unavailable', 'DSH connection closed'); }
    active = peer;
    events(peer);
    return peer;
  }
  async function connect() {
    if (closed) throw error('dsh_unavailable', 'DSH client closed');
    if (active?.ws.readyState === 1) return active;
    active = undefined;
    if (!connecting) connecting = establish().finally(() => { connecting = undefined; });
    return connecting;
  }
  async function rpc(endpoint, args, peer) {
    const { cookie } = peer ?? await connect();
    const rpcId = randomUUID();
    let res;
    try {
      res = await fetchImpl(new URL(`/api/${endpoint}`, base), { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }), signal: AbortSignal.timeout(30000) });
    } catch { throw error('dsh_unavailable', 'DSH request failed'); }
    if (!res.ok) throw error('dsh_http', `DSH returned HTTP ${res.status}`);
    let body;
    try { body = await res.json(); } catch { throw error('dsh_protocol', 'Invalid DSH response'); }
    if (body.type !== 'server-response' || body.rpcId !== rpcId || !body.result || typeof body.result.ok !== 'boolean') throw error('dsh_protocol', 'Invalid DSH response envelope');
    if (!body.result.ok) throw error(body.result.error?.code ?? 'dsh_error', 'DSH rejected the request');
    return body.result.value;
  }
  async function history(sessionId) {
    const peer = await connect(); const { ws } = peer;
    return await new Promise((resolve, reject) => {
      const streamId = randomUUID(); peer.streamIds.add(streamId);
      let settled = false;
      const timer = setTimeout(() => finish(error('dsh_timeout', 'DSH history timed out')), 15000);
      function finish(err, value) {
        if (settled) return; settled = true; clearTimeout(timer); streams.delete(streamId); peer.streamIds.delete(streamId);
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'cancel', streamId }));
        if (err) reject(err); else resolve(value);
      }
      streams.set(streamId, (err, frame) => {
        if (err) return finish(err);
        if (frame.type === 'error') return finish(error('dsh_error', 'DSH stream failed'));
        if (frame.type === 'end') return finish(error('dsh_protocol', 'DSH stream ended before snapshot'));
        if (frame.type === 'item' && frame.value?.type === 'snapshot') return finish(null, { records: frame.value.records, hasMore: frame.value.hasMore, cursor: frame.value.cursor, ...(frame.value.header ? { header: frame.value.header } : {}), ...(frame.value.projections ? { projections: frame.value.projections } : {}) });
      });
      ws.send(JSON.stringify({ type: 'open', streamId, endpoint: 'session/follow', payload: { args: { request: { address: { kind: 'session', sessionId } } } } }));
    });
  }
  async function follow(sessionId, onFrame, onError = () => {}) {
    const peer = await connect(); const { ws } = peer;
    if (peer.streamIds.size >= 33) throw error('capacity', 'Too many DSH streams', 503);
    if (ws.readyState !== 1) throw error('dsh_unavailable', 'DSH connection closed');
    const streamId = randomUUID(); let stopped = false;
    const timer = setTimeout(() => fail(error('dsh_timeout', 'DSH follow snapshot timed out')), 15000);
    timer.unref?.();
    function cancel() {
      if (stopped) return; stopped = true; clearTimeout(timer);
      streams.delete(streamId); peer.streamIds.delete(streamId);
      if (ws.readyState === 1) { try { ws.send(JSON.stringify({ type: 'cancel', streamId })); } catch {} }
    }
    function fail(err) { if (stopped) return; cancel(); try { onError(err); } catch {} }
    peer.streamIds.add(streamId);
    streams.set(streamId, (err, frame) => {
      if (err) return fail(err);
      if (frame.type === 'error' || frame.type === 'end') return fail(error('dsh_stream', 'DSH follow stream ended'));
      if (frame.type !== 'item' || !['snapshot', 'event', 'assistant-stream'].includes(frame.value?.type)) return;
      if (frame.value.type === 'snapshot') clearTimeout(timer);
      try { onFrame(frame.value); } catch { fail(error('dsh_stream', 'Unable to deliver DSH frame')); }
    });
    try { ws.send(JSON.stringify({ type: 'open', streamId, endpoint: 'session/follow', payload: { args: { request: { address: { kind: 'session', sessionId }, assistantStream: true } } } })); }
    catch { fail(error('dsh_unavailable', 'DSH connection closed')); }
    return cancel;
  }
  async function jobStream(endpoint, request, onFrame, onError = () => {}) {
    const peer = await connect(); const { ws } = peer;
    if (peer.streamIds.size >= 33 || ws.readyState !== 1) throw error('capacity', 'Job stream unavailable', 503);
    const streamId = randomUUID(); let stopped = false;
    const timer = setTimeout(() => fail(error('dsh_timeout', 'Job stream opening timed out')), 15000); timer.unref?.();
    function cancel() {
      if (stopped) return; stopped = true; clearTimeout(timer); streams.delete(streamId); peer.streamIds.delete(streamId);
      if (ws.readyState === 1) { try { ws.send(JSON.stringify({type:'cancel',streamId})); } catch {} }
    }
    function fail(err) { if (stopped) return; cancel(); try { onError(err); } catch {} }
    peer.streamIds.add(streamId);
    streams.set(streamId, (err, frame) => {
      if (err) return fail(err);
      if (frame.type === 'error') return fail(error('dsh_stream', 'Job stream unavailable'));
      if (frame.type === 'end') { if (endpoint === 'job/follow') { try { onFrame({type:'end'}); } catch {} cancel(); } else fail(error('dsh_stream', 'Job list ended')); return; }
      if (frame.type !== 'item') return;
      const allowed = endpoint === 'job/list' ? ['rows'] : ['opened','output','status'];
      if (!allowed.includes(frame.value?.type)) return fail(error('dsh_protocol', 'Invalid job frame'));
      clearTimeout(timer);
      try { onFrame(frame.value); } catch { fail(error('dsh_stream', 'Unable to deliver job frame')); }
    });
    try { ws.send(JSON.stringify({type:'open',streamId,endpoint,payload:{args:{request}}})); }
    catch { fail(error('dsh_unavailable', 'Job stream unavailable')); }
    return cancel;
  }
  async function workspaces() {
    const peer = await connect(); const { ws } = peer;
    if (peer.streamIds.size >= 33 || ws.readyState !== 1) throw error('capacity', 'Workspace catalog unavailable', 503);
    return new Promise((resolve, reject) => {
      const streamId = randomUUID(); let settled = false;
      const timer = setTimeout(() => finish(error('dsh_timeout', 'Workspace catalog timed out')), 10000);
      function finish(err, value) {
        if (settled) return; settled = true; clearTimeout(timer); streams.delete(streamId); peer.streamIds.delete(streamId);
        if (ws.readyState === 1) { try { ws.send(JSON.stringify({ type: 'cancel', streamId })); } catch {} }
        err ? reject(err) : resolve(value);
      }
      peer.streamIds.add(streamId);
      streams.set(streamId, (err, frame) => {
        if (err) return finish(err);
        if (frame.type === 'error' || frame.type === 'end') return finish(error('dsh_stream', 'Workspace catalog unavailable'));
        if (frame.type === 'item' && frame.value?.type === 'baseline') {
          if (!Array.isArray(frame.value.value?.items)) return finish(error('dsh_protocol', 'Invalid workspace catalog'));
          finish(null, frame.value.value);
        }
      });
      try { ws.send(JSON.stringify({type:'open', streamId, endpoint:'workspace/follow', payload:{args:{}}})); }
      catch { finish(error('dsh_unavailable', 'Workspace catalog unavailable')); }
    });
  }
  async function taskBoard() {
    const {cookie}=await connect(); let res;
    try { res=await fetchImpl(new URL('/api/task-board/state',base),{method:'GET',headers:{cookie,origin:base.origin},signal:AbortSignal.timeout(15000)}); }
    catch { throw error('board_unavailable','任务看板暂时无法连接，请稍后刷新。',502); }
    if(res.status===404)throw error('board_not_mounted','当前 DSH 未提供任务看板接口，请在原始界面检查插件状态。',404);
    if(res.status===401||res.status===403)throw error('board_forbidden','任务看板拒绝访问，请检查 DSH 连接和插件访问设置。',403);
    if(!res.ok)throw error('board_unavailable','任务看板读取失败，请在原始界面检查状态。',502);
    let value;
    try {
      const chunks=[];let size=0;
      for await(const chunk of res.body){size+=chunk.length;if(size>4*1024*1024)throw new Error('size');chunks.push(chunk);}
      value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    }catch{throw error('board_protocol','任务看板返回内容无效或超出 4 MiB 限制。',502);}
    if(!Number.isSafeInteger(value?.revision)||value.revision<0||!Array.isArray(value?.tasks)||value.tasks.some(task=>!task||typeof task.id!=='string'||typeof task.title!=='string'||!['backlog','todo','running','done','failed'].includes(task.status)||!Array.isArray(task.executions)))throw error('board_protocol','任务看板返回结构无效。',502);
    return value;
  }
  async function fileReadRpc(endpoint,args) {
    try { return await rpc(endpoint,args); }
    catch(cause) {
      const messages={
        'workspace-file/not-found':'文件或目录已不存在。',
        'workspace-file/outside-workspace':'路径超出当前会话工作区。',
        'workspace-file/too-large':'内容超过 DSH 的预览限制。',
        'workspace-file/not-text':'该文件不是可预览的 UTF-8 文本。',
        'workspace-file/not-regular-file':'该条目不是可预览的普通文件。',
        'workspace-file/not-directory':'该条目不是目录。'
      };
      if(Object.hasOwn(messages,cause.code)) throw error(cause.code,messages[cause.code],cause.code==='workspace-file/not-found'?404:400);
      throw cause;
    }
  }
  async function childControl(endpoint, args) {
    try { return await rpc(endpoint, args); }
    catch (cause) {
      if (['subagent/parent-unavailable','subagent/not-resumable','subagent/unauthorized','subagent/delivery-unavailable'].includes(cause.code)) throw error(cause.code, '子代理未接受操作，请检查父子关系、会话类型和当前可用状态。', 409);
      throw cause;
    }
  }
  return {
    taskBoard,
    directory: (workspaceFileScopeId,path) => fileReadRpc('workspaceFiles/list',{workspaceFileScopeId,path}),
    file: async (workspaceFileScopeId,path,offset) => {
      const parts=path.split('/'), name=parts.pop();
      const listing=await fileReadRpc('workspaceFiles/list',{workspaceFileScopeId,path:parts.join('/')});
      const entry=listing?.entries?.find(entry=>entry.name===name);
      if (!entry) throw error('workspace-file/not-found','该目录中未找到文件；目录可能已变化或列表已截断。',404);
      if (entry.type!=='file') throw error('workspace-file/not-regular-file','该条目不是可预览的普通文件。',400);
      const value=await fileReadRpc('workspaceFiles/read',{workspaceFileScopeId,path,range:{offset,limit:200}});
      if (typeof value?.text!=='string'||value.text.length>1024*1024) throw error('workspace-file/too-large','本页内容超过预览上限。',413);
      return value;
    },
    promptChild: (parentSessionId, childSessionId, text, delivery) => childControl('subagents/prompt', {request:{requestId:randomUUID(),parentSessionId,childSessionId,mode:'continuable',delivery,content:[{type:'text',text}]}}),
    interruptChild: (parentSessionId, childSessionId) => childControl('subagents/interruptByParent', {childSessionId,parentSessionId,mode:'continuable'}),
    jobs: (sessionId, onFrame, onError) => jobStream('job/list', {sessionId}, onFrame, onError),
    jobOutput: (sessionId, jobId, onFrame, onError) => jobStream('job/follow', {sessionId,jobId}, onFrame, onError),
    killJob: (sessionId, jobId) => rpc('job/kill', {request:{sessionId,jobId}}),
    organizeSession: async (sessionId, action) => {
      const endpoint = {pin:'pinSession',unpin:'unpinSession',archive:'archiveSession',restore:'unarchiveSession'}[action];
      validate(['pin','unpin','archive','restore'].includes(action));
      try { return await rpc('workspace/'+endpoint, {request:{sessionId}}); }
      catch (cause) { if (cause.code === 'workspace/session-active') throw error(cause.code, '会话仍有运行中的工作，请先检查会话、后台任务或计划调度。归档未执行。', 409); throw cause; }
    },
    createWorkspace: request => rpc('workspace/create', {request}),
    renameWorkspace: request => rpc('workspace/rename', {request}),
    workspaces, agentPresets: () => rpc('agentPresets/list', {}),
    list: (cursor) => rpc('session/list', { _request: cursor ? { cursor } : {} }), history, follow,
    prompt: (sessionId, text, mode, images) => { textOnlyAttachments(images); return rpc('session/prompt', { request: { requestId: randomUUID(), sessionId, mode, content: [{ type: 'text', text }] } }); },
    attachment: (sessionId, attachmentId) => rpc('session/attachment', { request: { sessionId, attachmentId } }),
    cancel: sessionId => rpc('session/cancel', { request: { sessionId } }),
    create: request => rpc('session/create', { request }),
    rename: (sessionId, title) => rpc('session/rename', { request: { sessionId, title } }),
    fork: (sessionId, options) => rpc('session/fork', { request: { sessionId, ...options } }),
    page: (sessionId, options) => rpc('session/page', { request: { address: { kind: 'session', sessionId }, ...options } }),
    commands: agentId => rpc('commands/list', { agentId }),
    executeCommand: (agentId, line) => rpc('commands/execute', { agentId, line, submittedAttachments: [] }),
    models: async () => terraCatalog(await rpc('session/modelCatalog', {})),
    selectModel: async (sessionId, options) => rpc('session/selectModel', { request: { sessionId, ...terraSelection(options) } }),
    queue: (sessionId, options) => rpc('session/updateQueue', { request: { sessionId, ...options } }),
    permissions: () => rpc('permissionPresets/catalog', {}),
    permission: async (agentId, value) => {
      const catalog = await rpc('permissionPresets/catalog', {});
      if (!/^[\w-]+$/.test(value) || !catalog.options.some(option => option.value === value)) throw error('invalid', 'Unknown permission preset', 400);
      return (await rpc('commands/execute', { agentId, line: `/permission ${value}`, submittedAttachments: [] })) ?? { accepted: true };
    },
    answerQuestions: (agentId, callId, answer) => rpc('userQuestions/answer', { agentId, callId, answer }),
    interactions, decide, release,
    onLifecycle: listener => { lifecycleListeners.add(listener); return () => lifecycleListeners.delete(listener); },
    close: () => { closed = true; clearTimeout(leaseTimer); pending.clear(); active?.ws.close(); }
  };
}

// Deliberately allowlist list-card data: projection values can contain entire histories.
function sessionListSummary(value, activities, childStates = new Map(), knownChildIds = new Set()) {
  if (!Array.isArray(value?.items)) throw error('dsh_protocol', 'Invalid DSH session list');
  const result = { items: value.items.filter(item => !knownChildIds.has(item?.sessionId ?? item?.id)).map(item => {
    const summary = {};
    for (const key of ['sessionId', 'id', 'title', 'name', 'blank', 'cwd', 'updatedAt', 'running', 'agentAvailable', 'formatStatus', 'origin', 'parentSessionId', 'engine']) {
      if (['string', 'number', 'boolean'].includes(typeof item?.[key]) || item?.[key] === null) summary[key] = item[key];
    }
    if (item?.projections && typeof item.projections === 'object') {
      const projection = item.projections;
      summary.projections = {};
      if (['cached', 'sequenced'].includes(projection.kind)) summary.projections.kind = projection.kind;
      if (projection.values && typeof projection.values === 'object') {
        summary.projections.values = typeof projection.values.title === 'string' ? { title: projection.values.title } : {};
      } else if (typeof projection.title === 'string') summary.projections.title = projection.title;
      // No asOfSeq: summaries must neither advance detail watermarks nor churn ETags.
    }
    const activity = activities?.get(item?.sessionId ?? item?.id)?.activity;
    if (activity) { const { detail, ...compact } = activity; summary.activity = compact; }
    return summary;
  }), childStates: [...childStates.values()].map(entry => entry.checkpoint), knownChildIds: [...knownChildIds] };
  if (typeof value.cursor === 'string' || typeof value.cursor === 'number' || value.cursor === null) result.cursor = value.cursor;
  if (typeof value.hasMore === 'boolean') result.hasMore = value.hasMore;
  return result;
}

export function createServer({ client, port = 8787, publicPort = port, csrfToken = randomBytes(32).toString('base64url'), now = Date.now, getManagedDshGeneration, piEnabled = false }) {
  const managedStatus = () => getManagedDshGeneration ? { managedDshGeneration: getManagedDshGeneration() } : {};
  const allowedHosts = new Set([`127.0.0.1:${publicPort}`, `localhost:${publicPort}`]);
  const send = (res, status, data) => { res.writeHead(status, { 'server-timing': `console;dur=${Math.max(0,performance.now()-(res.requestStarted ?? performance.now())).toFixed(2)}`, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(data)); };
  const sessionSummaries = new Map();
  const activities = new Map();
  const mainStatus = createSessionStatus();
  let statusExpiresAt = 0, statusPending;
  const knownChildIds = new Set(), childStates = new Map();
  let stopLifecycle, lifecycleRegistered = false;
  function ensureLifecycle() {
    if (lifecycleRegistered) return;
    lifecycleRegistered = true;
    stopLifecycle = client.onLifecycle?.((event, sessionId, value) => {
      if (event === 'connection/lost') { mainStatus.releaseGlobalPins(); statusExpiresAt = 0; return; }
      if (knownChildIds.has(sessionId)) return;
      if (event === 'api-session/status') mainStatus.observeGlobalStatus(sessionId, value);
      else if (event === 'api-session/error') mainStatus.observeError(sessionId, value);
    });
  }
  let activityRevision = 0, childRevision = 0;
  function discoverChildren(value) {
    if (!Array.isArray(value?.items)) throw error('dsh_protocol', 'Invalid DSH session list');
    function remember(id) {
      if (text(id) && !knownChildIds.has(id)) { knownChildIds.add(id); childRevision++; }
    }
    // Discover the entire page first: catalog parents may follow their children.
    // parentSessionId alone also denotes ordinary fork lineage, not a subagent.
    for (const item of value.items) {
      const values = item?.projections?.values;
      if (item?.origin === 'subagent' || values?.subagent != null) remember(item?.sessionId ?? item?.id);
      if (Array.isArray(values?.subagentCatalog)) for (const child of values.subagentCatalog) remember(child?.id ?? child?.sessionId);
    }
    // A later page can identify an earlier page's unflagged child. Retain only
    // its running flag and stable turn boundary, never the raw projections.
    const candidates = [...sessionSummaries.values()].flatMap(entry => entry.childCandidates ?? []).filter(item => !childStates.has(item.sessionId));
    for (const item of [...candidates, ...value.items]) {
      const sessionId = item?.sessionId ?? item?.id;
      if (!knownChildIds.has(sessionId) || typeof item.running !== 'boolean') continue;
      const values = item.projections?.values;
      const outline = values?.turnOutline;
      const last = Array.isArray(outline) ? outline.at(-1) : undefined;
      const marker = integer(last?.turn) ? `turn:${last.turn}` : integer(last?.seq) ? `seq:${last.seq}` : undefined;
      const previous = childStates.get(sessionId);
      // Overlapping pages can return older cuts. Compare actual numeric turn
      // boundaries, never marker strings (turn:10 follows turn:9). Once a
      // boundary is known, an unversioned cut cannot safely end or restart it.
      const order = integer(last?.turn) && integer(previous?.turn) ? Math.sign(last.turn - previous.turn)
        : integer(last?.seq) && integer(previous?.seq) ? Math.sign(last.seq - previous.seq) : undefined;
      if (previous?.marker && (order === undefined || order < 0)) continue;
      const newTurn = order > 0;
      const restarted = !marker && previous?.checkpoint.state === 'ended' && item.running && !previous.running;
      if (!previous || newTurn || restarted) {
        // Admission is capped, without eviction: polling must never reset a retained
        // run's two-checkpoint budget. Extra IDs remain discoverable but state-less
        // until server restart. No detail/history/follow request is made here.
        if (!previous && childStates.size >= 1024) continue;
        const generation = (previous?.generation ?? 0) + 1;
        const runKey = marker ?? (previous ? `observed:${generation}` : integer(values?.sessionStats?.turns) ? `turns:${values.sessionStats.turns}` : 'observed:1');
        childStates.set(sessionId, { marker, turn: last?.turn, seq: last?.seq, generation, running: item.running, checkpoint: { sessionId, state: item.running ? 'running' : 'ended', runKey } });
        childRevision++;
      } else {
        // A boundary arriving after a fallback identity belongs to the same run.
        if (!previous.marker && marker) previous.marker = marker;
        if (integer(last?.turn)) previous.turn = last.turn;
        if (integer(last?.seq)) previous.seq = last.seq;
        if (previous.checkpoint.state === 'running' && !item.running) {
          previous.checkpoint = { ...previous.checkpoint, state: 'ended' };
          childRevision++;
        }
        previous.running = item.running;
      }
      // A first-seen idle child supplies only an ended historical baseline. It
      // cannot prove a running checkpoint or successful outcome before discovery.
    }
  }
  function observeActivity(sessionId, value) {
    const records = Array.isArray(value?.records) ? value.records : value?.type === 'event' ? [value] : [];
    const events = records.filter(record => record?.type === 'event' && integer(record.event?.seq)).map(record => record.event).sort((a, b) => a.seq - b.seq);
    if (!events.length) return value;
    const previous = activities.get(sessionId);
    let watermark = previous?.watermark ?? -1, activity = previous?.activity;
    for (const event of events) {
      if (event.seq <= watermark) continue;
      watermark = event.seq;
      if (event.type === 'turn/start') activity = { state: 'running', seq: event.seq };
      else if (event.type === 'turn/end') {
        const reason = event.data?.reason?.kind;
        const states = { completed: 'ended', error: 'error', interrupted: 'error', 'max-tokens': 'error', aborted: 'stopped', blocked: 'blocked', forked: 'unknown' };
        const state = Object.hasOwn(states, reason) ? states[reason] : undefined;
        // Unknown plugin reasons must not leave a previously observed turn running.
        const failure = event.data?.reason?.error;
        const detail = reason === 'error' && typeof failure?.message === 'string' ? failure.message.slice(0, 4000) : undefined;
        activity = state ? { state, seq: event.seq, reason, ...(detail ? { detail } : {}) } : { state: 'unknown', seq: event.seq };
      }
    }
    if (previous && watermark === previous.watermark) return value;
    if (activity !== previous?.activity) {
      activityRevision++;
      mainStatus.observe(sessionId, activity, { baseline: value?.type !== 'event' });
      if (mainStatus.running()) statusExpiresAt = Math.min(statusExpiresAt, now() + 5000);
    }
    activities.delete(sessionId);
    activities.set(sessionId, { watermark, activity });
    if (activities.size > 512) {
      const oldest = activities.keys().next().value;
      if (activities.get(oldest).activity) activityRevision++;
      activities.delete(oldest);
    }
    return value;
  }
  // Re-render compact cached rows locally: an observed turn must change the ETag
  // immediately without invalidating the upstream list's three-second lease.
  function renderSummary(entry) {
    if (entry.activityRevision !== activityRevision || entry.childRevision !== childRevision) {
      entry.body = JSON.stringify(sessionListSummary(entry.value, activities, childStates, knownChildIds));
      entry.etag = `"${createHash('sha256').update(entry.body).digest('hex')}"`;
      entry.activityRevision = activityRevision;
      entry.childRevision = childRevision;
    }
    return entry;
  }
  async function observedHistory(sessionId, read) {
    return observeActivity(sessionId, await read());
  }
  function listSummary(cursor, refresh) {
    ensureLifecycle();
    const key = cursor ?? '';
    const cached = sessionSummaries.get(key);
    if (cached?.pending) return cached.pending;
    if (!refresh && cached && now() < cached.expiresAt) return Promise.resolve(renderSummary(cached));
    if (!cached && sessionSummaries.size >= 16) {
      const oldest = [...sessionSummaries].find(([, entry]) => !entry.pending);
      if (!oldest) throw error('capacity', 'Too many session list requests', 503);
      sessionSummaries.delete(oldest[0]);
    }
    const entry = {};
    sessionSummaries.delete(key); sessionSummaries.set(key, entry);
    entry.pending = Promise.resolve().then(() => client.list(cursor)).then(value => {
      discoverChildren(value);
      mainStatus.ingest(value.items, knownChildIds, activities);
      if (mainStatus.running()) statusExpiresAt = Math.min(statusExpiresAt, now() + 5000);
      const childCandidates = value.items.map(item => {
        const values = item?.projections?.values;
        const last = Array.isArray(values?.turnOutline) ? values.turnOutline.at(-1) : undefined;
        return { sessionId: item?.sessionId ?? item?.id, running: item?.running, projections: { values: { turnOutline: last ? [{ turn: last.turn, seq: last.seq }] : [], sessionStats: { turns: values?.sessionStats?.turns } } } };
      });
      const result = renderSummary({ value: sessionListSummary(value, undefined, childStates, knownChildIds), childCandidates, expiresAt: now() + 3000 });
      sessionSummaries.set(key, result);
      return result;
    }).catch(cause => { sessionSummaries.delete(key); throw cause; });
    return entry.pending;
  }
  async function sessionStatus() {
    if (statusPending) await statusPending;
    else if (now() >= statusExpiresAt) {
      statusPending = listSummary(undefined, false).then(() => {
        statusExpiresAt = now() + (mainStatus.running() ? 5000 : 15000);
      }).finally(() => { statusPending = undefined; });
      await statusPending;
    }
    const snapshot = mainStatus.snapshot();
    return { body: JSON.stringify(snapshot), etag: `"${snapshot.revision}"` };
  }
  const replay = createStreamReplay({ follow: (id, frame, failure) => client.follow(id, frame, failure), observe: observeActivity });
  let followers = 0;
  function serveReplay(req, res, sessionId, after) {
    if (followers >= 32) throw error('capacity', 'Too many event streams', 503);
    followers++;
    let stopped = false, detach, heartbeat, drainTimer;
    function cleanup() {
      if (stopped) return; stopped = true;
      clearInterval(heartbeat); clearTimeout(drainTimer);
      detach?.();
    }
    function write(wire) {
      if (stopped) return;
      const bytes = Buffer.byteLength(wire);
      if (bytes > 4 * 1024 * 1024 || res.writableLength + bytes > 4 * 1024 * 1024) { cleanup(); res.destroy(); return; }
      if (!res.write(wire) && !drainTimer) {
        drainTimer = setTimeout(() => { cleanup(); res.destroy(); }, 10000); drainTimer.unref?.();
      }
    }
    req.on('aborted', cleanup);
    res.once('close', () => { followers--; cleanup(); });
    res.on('drain', () => { clearTimeout(drainTimer); drainTimer = undefined; });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no' });
    write(': connected\n\n');
    heartbeat = setInterval(() => write(': heartbeat\n\n'), 15000); heartbeat.unref?.();
    detach = replay.open(sessionId, after, { write, end() { cleanup(); res.end(); } });
    if (stopped) detach();
  }
  function serveEvents(req, res, sessionId, subscribe = (onFrame, onError) => client.follow(sessionId, onFrame, onError), subscribeJobs = false) {
    if (followers >= 32) throw error('capacity', 'Too many event streams', 503);
    followers++;
    let stopped = false, cancel, heartbeat, drainTimer;
    function cleanup() {
      if (stopped) return; stopped = true;
      clearInterval(heartbeat); clearTimeout(drainTimer);
      try { cancel?.(); } catch {}
    }
    function failure(err) {
      if (stopped) return;
      const code = ['capacity', 'dsh_timeout', 'dsh_unavailable', 'dsh_stream'].includes(err?.code) ? err.code : 'dsh_stream';
      cleanup();
      if (!res.destroyed) {
        res.setTimeout(10000, () => res.destroy());
        res.end(`event:failure\ndata:${JSON.stringify({ error: { code, message: 'Session event stream unavailable' } })}\n\n`);
      }
    }
    function write(value) {
      if (stopped) return;
      if (Buffer.byteLength(value) > 4 * 1024 * 1024 || res.writableLength + Buffer.byteLength(value) > 4 * 1024 * 1024) { cleanup(); res.destroy(); return; }
      if (!res.write(value) && !drainTimer) {
        drainTimer = setTimeout(() => { cleanup(); res.destroy(); }, 10000); drainTimer.unref?.();
      }
    }
    res.on('drain', () => { clearTimeout(drainTimer); drainTimer = undefined; });
    // IncomingMessage.close also fires when a normal GET finishes parsing; response.close
    // represents the browser disconnect, while aborted covers interrupted requests.
    req.on('aborted', cleanup); res.once('close', () => { followers--; cleanup(); });
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no' });
    write(': connected\n\n');
    heartbeat = setInterval(() => write(': heartbeat\n\n'), 15000); heartbeat.unref?.();
    Promise.resolve().then(() => stopped ? undefined : subscribe(frame => {
      try { if (!stopped && !subscribeJobs) observeActivity(sessionId, frame); write(`event:frame\ndata:${JSON.stringify(frame)}\n\n`); if (frame.type === 'end') { cleanup(); res.end(); } } catch { failure(); }
    }, failure)).then(stop => {
      cancel = stop;
      if (stopped) { try { cancel?.(); } catch {} }
    }, failure);
  }
  const server = http.createServer(async (req, res) => {
    res.requestStarted=performance.now();
    try {
      const host = req.headers.host;
      if (!allowedHosts.has(host)) throw error('forbidden', 'Invalid Host', 403);
      const origin = req.headers.origin;
      if (origin && origin !== `http://${host}`) throw error('forbidden', 'Invalid Origin', 403);
      if (req.headers['sec-fetch-site'] === 'cross-site') throw error('forbidden', 'Cross-site request denied', 403);
      if (!['GET', 'POST'].includes(req.method)) throw error('method', 'Method not allowed', 405);
      const url = new URL(req.url, `http://${host}`);
      if (req.method === 'POST') {
        if (origin !== `http://${host}`) throw error('forbidden', 'Origin required', 403);
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') throw error('content_type', 'JSON required', 415);
        const actual = Buffer.from(req.headers['x-csrf-token'] ?? ''); const expected = Buffer.from(csrfToken);
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw error('forbidden', 'Invalid CSRF token', 403);
      }
      const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/gsap.min.js': ['gsap.min.js', 'text/javascript; charset=utf-8'] };
      if (req.method === 'GET' && assets[url.pathname]) {
        const [name, type] = assets[url.pathname];
        let data; try { data = await readFile(join(fileURLToPath(new URL('.', import.meta.url)), 'public', name)); } catch { throw error('not_found', 'Asset not found', 404); }
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'", 'x-frame-options': 'DENY' }); return res.end(data);
      }
      if (url.pathname === '/api/ping') {
        if (req.method !== 'GET') throw error('method', 'Method not allowed', 405);
        return send(res, 200, { ok: true, ...managedStatus() });
      }
      if (req.method === 'GET' && url.pathname === '/api/bootstrap') return send(res, 200, { csrfToken, streamReplay: true, sessionStatus: true, lifecycleNotifications: true, ...(piEnabled ? { piEnabled: true } : {}), ...managedStatus() });
      if (url.pathname === '/api/session-status') {
        if (req.method !== 'GET') throw error('method', 'Method not allowed', 405);
        validate([...url.searchParams].length === 0);
        const status = await sessionStatus();
        const headers = { 'server-timing': `console;dur=${Math.max(0,performance.now()-res.requestStarted).toFixed(2)}`, etag: status.etag, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' };
        const validators = req.headers['if-none-match']?.split(',').map(value => value.trim());
        if (validators?.some(value => value === '*' || value.replace(/^W\//, '') === status.etag)) { res.writeHead(304, headers); return res.end(); }
        res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
        return res.end(status.body);
      }
      if(url.pathname==='/api/task-board'){
        if(req.method!=='GET')throw error('method','Method not allowed',405);
        validate([...url.searchParams].length===0);return send(res,200,await client.taskBoard());
      }
      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        const cursor = url.searchParams.get('cursor') || undefined;
        if (url.searchParams.get('summary') !== '1') return send(res, 200, await client.list(cursor));
        const summary = await listSummary(cursor, url.searchParams.get('refresh') === '1');
        const headers = { 'server-timing':`console;dur=${Math.max(0,performance.now()-res.requestStarted).toFixed(2)}`,etag: summary.etag, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' };
        const validators = req.headers['if-none-match']?.split(',').map(value => value.trim());
        if (validators?.some(value => value === '*' || value.replace(/^W\//, '') === summary.etag)) {
          res.writeHead(304, headers); return res.end();
        }
        res.writeHead(200, { ...headers, 'content-type': 'application/json; charset=utf-8' });
        return res.end(summary.body);
      }
      if (req.method === 'GET' && url.pathname === '/api/interactions') {
        const revision = req.headers['x-session-status'];
        validate(revision === undefined || (typeof revision === 'string' && revision.length > 0 && revision.length <= 200));
        ensureLifecycle();
        const interactions = await client.interactions();
        const snapshot = mainStatus.snapshot();
        return send(res, 200, { ...interactions, ...(revision !== undefined && revision !== snapshot.revision ? { sessionStatus: snapshot } : {}) });
      }
      for (const [path, method] of [['/api/workspaces', 'workspaces'], ['/api/agent-presets', 'agentPresets'], ['/api/models', 'models'], ['/api/permissions', 'permissions'], ['/api/interactions', 'interactions']]) if (req.method === 'GET' && url.pathname === path) return send(res, 200, await client[method]());
      const match = /^\/api\/sessions\/([^/]+)\/(history|events|prompt|cancel|organize|directory|file|jobs\/events|jobs\/[^/]+\/(?:events|kill)|commands|rename|fork|page|model|selectModel|queue|permission|questions\/[^/]+|attachments\/[^/]+)$/.exec(url.pathname);
      const interaction = /^\/api\/interactions\/([^/]+)$/.exec(url.pathname);
      const workspaceRoute = /^\/api\/workspaces\/([^/]+)\/rename$/.exec(url.pathname);
      const childRoute = /^\/api\/sessions\/([^/]+)\/children\/([^/]+)\/(prompt|interrupt)$/.exec(url.pathname);
      const workspaceCreate = url.pathname === '/api/workspaces';
      if (!match && !interaction && !workspaceRoute && !workspaceCreate && !childRoute && url.pathname !== '/api/sessions') throw error('not_found', 'Not found', 404);
      let sessionId; try { sessionId = match ? decodeURIComponent(match[1]) : undefined; } catch { throw error('invalid', 'Invalid session ID', 400); }
      if (match && (!sessionId || sessionId.length > 512)) throw error('invalid', 'Invalid session ID', 400);
      if (match?.[2].startsWith('jobs/')) {
        if (req.method === 'GET' && match[2] === 'jobs/events') return serveEvents(req, res, sessionId, (frame, failure) => client.jobs(sessionId, frame, failure), true);
        const jobRoute = /^jobs\/([^/]+)\/(events|kill)$/.exec(match[2]);
        validate(jobRoute);
        let jobId; try { jobId = decodeURIComponent(jobRoute[1]); } catch { validate(false); }
        validate(text(jobId) && jobId.length <= 512 && !/^\.{1,2}$/.test(jobId));
        if (req.method === 'GET' && jobRoute[2] === 'events') return serveEvents(req, res, sessionId, (frame, failure) => client.jobOutput(sessionId, jobId, frame, failure), true);
        if (req.method !== 'POST' || jobRoute[2] !== 'kill') throw error('method', 'Method not allowed', 405);
      }
      if (match?.[2].startsWith('attachments/')) {
        if (req.method !== 'GET') throw error('method', 'Method not allowed', 405);
        let attachmentId; try { attachmentId = decodeURIComponent(match[2].slice(12)); } catch { validate(false); }
        validate(text(attachmentId) && attachmentId.length <= 512 && !/^\.{1,2}$/.test(attachmentId));
        const value = await client.attachment(sessionId, attachmentId);
        let bytes;
        try { bytes = imageData(value?.attachment?.mediaType, value?.data); validate(value.attachment.bytes === bytes.length); }
        catch { throw error('dsh_protocol', 'Invalid image attachment'); }
        res.writeHead(200, { 'content-type': value.attachment.mediaType, 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin' });
        return res.end(bytes);
      }
      if (match && ['directory','file'].includes(match[2])) {
        if (req.method!=='GET') throw error('method','Method not allowed',405);
        const allowed=match[2]==='directory'?['path']:['path','offset'];
        for(const key of url.searchParams.keys()) validate(allowed.includes(key)&&url.searchParams.getAll(key).length===1);
        const path=url.searchParams.get('path')??'';
        validate(path.length<=4096&&!/[\\:\u0000-\u001f]/.test(path)&&!path.startsWith('/')&&!path.endsWith('/')&&(path===''||path.split('/').every(part=>part&&part!=='.'&&part!=='..')));
        if(match[2]==='directory')return send(res,200,await client.directory(sessionId,path));
        validate(path!==''); const rawOffset=url.searchParams.get('offset')??'1';validate(/^[1-9]\d*$/.test(rawOffset));const offset=Number(rawOffset);validate(Number.isSafeInteger(offset)&&offset<=10000000);
        return send(res,200,await client.file(sessionId,path,offset));
      }
      if (req.method === 'GET' && match?.[2] === 'commands') return send(res, 200, await client.commands(sessionId));
      if (req.method === 'GET' && match?.[2] === 'events') {
        if (url.searchParams.get('replay') === '1') return serveReplay(req, res, sessionId, url.searchParams.has('after') ? url.searchParams.get('after') : undefined);
        return serveEvents(req, res, sessionId);
      }
      if (req.method === 'GET' && match?.[2] === 'history') return send(res, 200, await observedHistory(sessionId, () => client.history(sessionId)));
      if (req.method === 'GET' && match?.[2] === 'page') {
        const options = {};
        for (const [key, value] of url.searchParams) { validate(['throughSeq', 'beforeSeq', 'maxMessages'].includes(key) && /^\d+$/.test(value)); options[key] = Number(value); validate(Number.isSafeInteger(options[key])); }
        validate(Number.isSafeInteger(options.throughSeq)); validate(options.maxMessages === undefined || (options.maxMessages > 0 && options.maxMessages <= 1000));
        return send(res, 200, await observedHistory(sessionId, () => client.page(sessionId, options)));
      }
      if (req.method !== 'POST' || ['history', 'events', 'page'].includes(match?.[2])) throw error('method', 'Method not allowed', 405);
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > (match?.[2] === 'prompt' ? 12 * 1024 * 1024 : 65536)) throw error('invalid', 'Request too large', 413); chunks.push(chunk); }
      let body; try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); } catch { throw error('invalid', 'Invalid UTF-8 or JSON', 400); }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw error('invalid', 'Expected an object', 400);
      if (childRoute) {
        let parentId, childId; try { parentId=decodeURIComponent(childRoute[1]); childId=decodeURIComponent(childRoute[2]); } catch { validate(false); }
        validate([parentId,childId].every(id=>text(id)&&id.length<=512&&!/^\.{1,2}$/.test(id)) && parentId!==childId);
        if (childRoute[3] === 'interrupt') { fields(body, []); return send(res,200,await client.interruptChild(parentId,childId)); }
        fields(body,['text','delivery']); validate(text(body.text)&&body.text.length<=16000&&!/\u0000/.test(body.text)&&['queue','steer'].includes(body.delivery));
        return send(res,200,await client.promptChild(parentId,childId,body.text,body.delivery));
      }
      if (match?.[2] === 'organize') {
        fields(body, ['action']); validate(['pin','unpin','archive','restore'].includes(body.action));
        return send(res, 200, await client.organizeSession(sessionId, body.action));
      }
      if (workspaceCreate || workspaceRoute) {
        if (workspaceCreate) {
          fields(body, ['path']); validate(text(body.path) && body.path.length <= 4096 && !/[\u0000\r\n]/.test(body.path));
          return send(res, 200, await client.createWorkspace({path:body.path.trim()}));
        }
        let workspaceId; try { workspaceId = decodeURIComponent(workspaceRoute[1]); } catch { validate(false); }
        validate(text(workspaceId) && workspaceId.length <= 512 && !/^\.{1,2}$/.test(workspaceId));
        fields(body, ['title']); validate(text(body.title) && body.title.length <= 200 && !/[\u0000\r\n]/.test(body.title));
        return send(res, 200, await client.renameWorkspace({workspaceId,title:body.title.trim()}));
      }
      if (interaction) {
        let eventId; try { eventId = decodeURIComponent(interaction[1]); } catch { validate(false); }
        if (eventId === 'heartbeat') { fields(body, ['active']); validate(body.active === false); await client.release(); return send(res, 200, { accepted: true }); }
        fields(body, ['decision']); validate(['allowed-once', 'rejected'].includes(body.decision));
        return send(res, 200, await client.decide(eventId, body.decision));
      }
      if (match?.[2].startsWith('jobs/')) {
        fields(body, []);
        return send(res, 200, await client.killJob(sessionId, decodeURIComponent(match[2].split('/')[1])));
      }
      if (match?.[2] === 'commands') {
        fields(body, ['name', 'input']);
        validate(typeof body.name === 'string' && /^[a-z][a-z0-9_-]*$/.test(body.name) && body.name.length <= 100);
        validate(body.input === undefined || typeof body.input === 'string' && body.input.length <= 16000 && !/[\r\n\u0000]/.test(body.input));
        if (body.name === 'permission') throw error('invalid', 'Use the confirmed permission settings', 400);
        const catalog = await client.commands(sessionId);
        if (!Array.isArray(catalog)) throw error('dsh_protocol', 'Invalid command catalog');
        const command = catalog.find(item => item.name === body.name);
        validate(command && (!body.input?.trim() || command.input));
        const result = await client.executeCommand(sessionId, `/${body.name}${body.input?.trim() ? ` ${body.input.trim()}` : ''}`);
        return send(res, 200, result ?? { unhandled: true });
      }
      if (!match) return send(res, 200, await sessionControl(client, undefined, 'create', body));
      if (!['cancel', 'prompt'].includes(match[2])) return send(res, 200, await sessionControl(client, sessionId, match[2], body));
      if (match[2] === 'cancel') return send(res, 200, await client.cancel(sessionId));
      fields(body, ['text', 'mode', 'images', 'attachments']);
      textOnlyAttachments(body.images); textOnlyAttachments(body.attachments);
      if (!text(body.text) || !['queue', 'steer'].includes(body.mode ?? 'queue')) throw error('invalid', 'Invalid prompt', 400);
      return send(res, 200, await client.prompt(sessionId, body.text, body.mode ?? 'queue'));
    } catch (err) { if (!res.headersSent) send(res, err.status ?? 500, { error: { code: err.code ?? 'internal', message: err.status ? err.message : 'Internal error' } }); else res.destroy(); }
  });
  // Foreground RTT probes arrive every 10 seconds. Keep idle HTTP connections
  // reusable across probes to avoid another TCP handshake through the tunnel.
  server.on('close', () => { stopLifecycle?.(); replay.close(); });
  server.keepAliveTimeout = 30000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8787), publicPort = Number(process.env.PUBLIC_PORT ?? port);
  const dshPort = Number(process.env.DSH_PORT ?? 3080);
  const isPort = n => Number.isInteger(n) && n > 0 && n <= 65535;
  if (![port, publicPort].every(isPort)) throw new Error('Invalid port');
  const managed = process.argv.includes('--managed');
  if (managed && (!isPort(dshPort) || dshPort === port)) throw new Error('Invalid managed DSH port');
  if (!managed && !process.env.DSH_TOKEN) throw new Error('DSH_TOKEN is required; see README.md');
  const supervisor = managed ? createManagedDsh({ entry: resolveDshEntry(), port: dshPort }) : null;
  const dsh = createDshClient(supervisor
    ? { baseUrl: supervisor.origin, getToken: supervisor.getToken }
    : { baseUrl: process.env.DSH_URL ?? 'http://127.0.0.1:3080', token: process.env.DSH_TOKEN });

  let pi = null, piNotice = '';
  const piEntry = ['@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'];
  const bundledPi = fileURLToPath(new URL(`./node_modules/${piEntry.join('/')}`, import.meta.url));
  const piPath = process.env.PI_CLI || (existsSync(bundledPi) ? bundledPi : (process.env.PATH || '').split(delimiter).filter(Boolean).flatMap(directory => [
    join(directory, 'node_modules', ...piEntry),
    join(directory, '..', 'lib', 'node_modules', ...piEntry)
  ]).find(existsSync));
  if (piPath) {
    try {
      if (!existsSync(piPath)) throw new Error('找不到 PI_CLI 指定的文件');
      const index = createSessionIndex({ root: process.env.PI_SESSION_ROOT || undefined });
      pi = createPiClient({ cliPath: piPath, sessionIndex: index, spawnImpl: spawn });
      piNotice = 'pi engine enabled';
    } catch (cause) {
      piNotice = `pi engine unavailable: ${cause.message}`;
    }
  }
  const client = createEngineRouter({ dsh, pi });
  const server = createServer({ client, port, publicPort, getManagedDshGeneration: supervisor?.getGeneration, piEnabled: Boolean(pi) });
  function shutdown() {
    supervisor?.close();
    try { client.close(); } catch {}
    server.close();
    server.closeAllConnections();
  }
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (process.argv.includes('--launcher-stdin')) {
    process.stdin.once('end', shutdown);
    process.stdin.resume();
  }
  server.listen(port, '127.0.0.1', () => {
    console.log(`Backend listening on 127.0.0.1:${port}; DSH connection is checked when requested.`);
    if (piNotice) console.log(piNotice);
    supervisor?.start();
  });
}
