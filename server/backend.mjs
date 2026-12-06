import http from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createOperationReceipts, operationIdPattern } from './operation-receipts.mjs';
import { spawn } from 'node:child_process';
import { createStreamReplay } from './stream-replay.mjs';
import { createSessionStatus } from './session-status.mjs';
import { createEngineRouter } from './engine-router.mjs';
import { createPiClient } from './pi-client.mjs';
import { createSessionIndex } from './session-index.mjs';
import { createManagedDsh, resolveDshEntry } from './managed-dsh.mjs';
import { instanceKey, openDshInstances } from './dsh-instances.mjs';
import { createDshHandoff } from './dsh-handoff.mjs';
import { createLastSession, defaultLastSessionSource, lastSessionUrlHash, savedLastSessionSource, sameLastSessionSource, validLastSessionId, probeLastSession } from './last-session.mjs';
import { homedir } from 'node:os';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { delimiter, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const error = (code, message, status = 502) => Object.assign(new Error(message), { code, status });
const validate = condition => { if (!condition) throw error('invalid', 'Invalid request fields', 400); };
const text = value => typeof value === 'string' && value.trim().length > 0;
const integer = value => Number.isSafeInteger(value) && value >= 0;
function stableUuid(parts) {
  const key = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
}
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

function validateAnswers(body) {
  fields(body, ['answers']); validate(Array.isArray(body.answers));
  for (const answer of body.answers) {
    fields(answer, ['id', 'selected', 'custom']);
    validate(text(answer.id) && Array.isArray(answer.selected) && answer.selected.every(text));
    validate(answer.custom === undefined || typeof answer.custom === 'string');
  }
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
    validateAnswers(body);
    let callId; try { callId = decodeURIComponent(action.slice(10)); } catch { validate(false); } validate(text(callId) && callId.length <= 512);
    return client.answerQuestions(sessionId, callId, body);
  }
  throw error('not_found', 'Not found', 404);
}

export function createDshClient({ baseUrl, token, getToken = () => token, interactionMode = 'answer', allowRemoteHttp = false, WebSocketImpl, fetchImpl = fetch, heartbeatMs = 15000, connectTimeoutMs = 10000, rpcTimeoutMs = 30000, now = Date.now }) {
  const base = new URL(baseUrl);
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) throw error('configuration', 'Invalid DSH_URL', 500);
  if (!allowRemoteHttp && base.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) throw error('configuration', 'Plain HTTP DSH_URL must use loopback', 500);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  const upstreamUrl = path => new URL(path, base);
  let active, connecting;
  const execution = new AsyncLocalStorage();
  const executionId = () => active?.ws.readyState === 1 ? active.generation : null;
  const stale = () => Object.assign(error('execution_changed', 'Execution connection changed; verify the session again', 409), { notSent: true });
  async function bindExecution(expected, operation, requestId) {
    if (executionId() !== expected) throw stale();
    const peer = active;
    if (peer?.generation !== expected) throw stale();
    return () => execution.run({ peer, requestId }, operation);
  }
  const streams = new Map();
  const lifecycleListeners = new Set();
  const pending = new Map();
  let leaseUntil = 0, leaseTimer, closed = false, questionLeaseUntil = 0, releasing = Promise.resolve();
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
    if (entry.peer !== active || entry.peer.ws.readyState !== 1) throw Object.assign(error('stale_interaction', 'Interaction connection expired', 409), { notSent: true });
    try { return await rpc('$events/result', { clientId: entry.clientId, eventId: entry.eventId, outcome }, entry.peer); }
    catch (err) { abandon(entry.peer); entry.peer.ws.close(); throw err; }
  }
  async function release(strict = false) {
    leaseUntil = questionLeaseUntil = 0; clearTimeout(leaseTimer);
    const entries = [...pending.values()]; pending.clear();
    const previous = releasing;
    releasing = Promise.allSettled([previous, ...entries.map(entry => deliver(entry, { kind: 'next' }))]);
    const outcomes = await releasing;
    if (strict && outcomes.slice(1).some(outcome => outcome.status === 'rejected')) throw error('handoff_pending', 'Could not verify release of all admitted approvals', 409);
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
      const answerable = value.event === 'approval/request' || value.event === 'user-questions/request' && now() < questionLeaseUntil && Array.isArray(value.request?.questions) && value.request.questions.length;
      if (answerable && typeof value.agentId === 'string' && value.request && typeof value.request === 'object' && visible()) pending.set(value.eventId, entry);
      else void deliver(entry, { kind: 'next' }).catch(() => {});
    });
    peer.ws.send(JSON.stringify({ type: 'open', streamId, endpoint: '$events', payload: { args: {} } }));
  }
  async function interactions(options) {
    const reclaim = !visible(), questions = options?.questions === true;
    const refreshQuestions = questions && now() >= questionLeaseUntil;
    const previousStream = active?.eventStreamId;
    if (reclaim && pending.size) await release();
    await releasing;
    leaseUntil = now() + heartbeatMs;
    if (questions) questionLeaseUntil = leaseUntil;
    clearTimeout(leaseTimer);
    leaseTimer = setTimeout(() => { void release(); }, heartbeatMs); leaseTimer.unref?.();
    const peer = await connect();
    // A new answering subscription receives the host's still-pending waterfalls again.
    // Reclaim the stream on foreground resume or when a capable question UI joins.
    if ((reclaim || refreshQuestions && !pending.size) && previousStream && peer.eventStreamId === previousStream) {
      streams.delete(previousStream); peer.streamIds.delete(previousStream);
      peer.ws.send(JSON.stringify({ type: 'cancel', streamId: previousStream }));
      peer.clientId = undefined;
      events(peer);
    }
    return { pending: [...pending.values()].filter(entry => questions || entry.event !== 'user-questions/request').map(({ eventId, agentId, event, request }) => ({ eventId, agentId, event, request })), heartbeatMs };
  }
  async function decide(eventId, decision) {
    if (!['allowed-once', 'rejected'].includes(decision)) throw error('invalid', 'Invalid decision', 400);
    return resolveInteraction(eventId, 'approval/request', decision);
  }
  async function resolveInteraction(eventId, kind, value) {
    if (!visible()) { await release(); throw Object.assign(error('stale_interaction', 'Browser heartbeat expired', 409), { notSent: true }); }
    const entry = pending.get(eventId);
    if (entry?.event !== kind) throw Object.assign(error('stale_interaction', 'Interaction is no longer pending', 409), { notSent: true });
    if (execution.getStore() && execution.getStore().peer !== entry.peer) throw stale();
    if (kind === 'user-questions/request') {
      const questions = entry.request.questions;
      const answers = new Map(value.answers.map(answer => [answer.id, answer]));
      validate(questions.length === value.answers.length && answers.size === questions.length);
      for (const question of questions) {
        const answer = answers.get(question.id);
        const offered = new Set(question.options?.map(choice => choice.label));
        validate(answer && (answer.selected.length || answer.custom?.trim()) &&
          new Set(answer.selected).size === answer.selected.length && answer.selected.every(label => offered.has(label)) &&
          (question.multiSelect || answer.selected.length <= 1));
        if (question.intent?.kind === 'approval') validate(answer.selected.length === 1 && !answer.custom);
        if (question.intent?.kind === 'plan-review') validate(answer.selected.length === 1 && !(answer.selected.includes(question.intent.approve) && answer.custom));
      }
    }
    pending.delete(eventId);
    await deliver(entry, { kind: 'result', value });
    return { accepted: true };
  }
  async function establish() {
    const token = await getToken();
    if (!token) throw error('dsh_unavailable', 'DSH is not ready', 503);
    let WS = WebSocketImpl;
    if (!WS) { try { WS = require('ws'); } catch { throw error('configuration', 'Install the ws package', 503); } }
    const url = upstreamUrl('connect');
    url.searchParams.set('token', token);
    url.searchParams.set('interactions', interactionMode);
    let res;
    try { res = await fetchImpl(url, { redirect: 'manual', signal: AbortSignal.timeout(connectTimeoutMs) }); }
    catch (cause) {
      const code = cause.cause?.code;
      if (typeof code === 'string' && /^(?:CERT_|ERR_TLS_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_VERIFY_|UNABLE_TO_GET_ISSUER_)/.test(code)) throw error('dsh_tls', 'DSH TLS verification failed');
      throw error('dsh_unavailable', 'Unable to connect to DSH');
    }
    if (res.status !== 302) throw error('dsh_auth', 'DSH authentication failed', 502);
    const cookie = res.headers.get('set-cookie')?.split(';', 1)[0];
    if (!cookie) throw error('dsh_protocol', 'DSH did not issue a cookie');
    const wsUrl = upstreamUrl('api/remote.mux'); wsUrl.protocol = base.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WS(wsUrl, { headers: { cookie }, maxPayload: 4 * 1024 * 1024 });
    const peer = { cookie, ws, generation: randomUUID(), streamIds: new Set() };
    ws.on('message', data => {
      if (Buffer.byteLength(data) > 4 * 1024 * 1024) { ws.close(); return; }
      let frame; try { frame = JSON.parse(String(data)); } catch { return; }
      if (frame && peer.streamIds.has(frame.streamId)) streams.get(frame.streamId)?.(null, frame);
    });
    ws.on('close', () => { connectionLost(peer); abandon(peer); for (const streamId of [...peer.streamIds]) streams.get(streamId)?.(error('dsh_unavailable', 'DSH connection closed')); });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { ws.terminate(); reject(error('dsh_timeout', 'DSH connection timed out')); }, connectTimeoutMs);
      ws.once('open', () => { clearTimeout(timer); resolve(); });
      ws.once('error', () => { clearTimeout(timer); reject(error('dsh_unavailable', 'DSH connection failed')); });
    });
    ws.on('error', () => {});
    if (closed || ws.readyState !== 1) { ws.close(); throw error('dsh_unavailable', 'DSH connection closed'); }
    active = peer;
    if (interactionMode === 'answer') events(peer);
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
    const bound = execution.getStore()?.peer;
    if (bound && (bound !== active || bound.ws.readyState !== 1 || (peer && bound !== peer))) throw stale();
    const { cookie } = bound ?? peer ?? await connect();
    const rpcId = randomUUID();
    let res;
    try {
      res = await fetchImpl(upstreamUrl(`api/${endpoint}`), { redirect: 'error', method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }), signal: AbortSignal.timeout(rpcTimeoutMs) });
    } catch { throw error('dsh_unavailable', 'DSH request failed'); }
    if (!res.ok) throw error('dsh_http', `DSH returned HTTP ${res.status}`);
    let body;
    try { body = await res.json(); } catch { throw error('dsh_protocol', 'Invalid DSH response'); }
    if (body.type !== 'server-response' || body.rpcId !== rpcId || !body.result || typeof body.result.ok !== 'boolean') throw error('dsh_protocol', 'Invalid DSH response envelope');
    if (!body.result.ok) throw Object.assign(error(body.result.error?.code ?? 'dsh_error', 'DSH rejected the request'), { rejected: true });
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
    try { res=await fetchImpl(upstreamUrl('api/task-board/state'),{redirect:'error',method:'GET',headers:{cookie,origin:base.origin},signal:AbortSignal.timeout(15000)}); }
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
    promptChild: (parentSessionId, childSessionId, text, delivery) => childControl('subagents/prompt', {request:{requestId:execution.getStore()?.requestId ?? randomUUID(),parentSessionId,childSessionId,mode:'continuable',delivery,content:[{type:'text',text}]}}),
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
    prompt: (sessionId, text, mode, images) => { textOnlyAttachments(images); return rpc('session/prompt', { request: { requestId: execution.getStore()?.requestId ?? randomUUID(), sessionId, mode, content: [{ type: 'text', text }] } }); },
    attachment: (sessionId, attachmentId) => rpc('session/attachment', { request: { sessionId, attachmentId } }),
    cancel: sessionId => rpc('session/cancel', { request: { sessionId } }),
    create: request => rpc('session/create', { request }),
    rename: (sessionId, title) => rpc('session/rename', { request: { sessionId, title } }),
    fork: (sessionId, options) => rpc('session/fork', { request: { sessionId, ...options } }),
    page: (sessionId, options) => rpc('session/page', { request: { address: { kind: 'session', sessionId }, ...options } }),
    commands: agentId => rpc('commands/list', { agentId }),
    async skills(sessionId) {
      const catalog = await rpc('skills/list', { request: { sessionId } });
      if (!Array.isArray(catalog?.skills)) throw error('dsh_protocol', 'Invalid skill catalog', 502);
      return catalog.skills.map(({ name, description }) => ({ name, description }));
    },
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
    interactions, decide, release, bindExecution, executionId,
    answerInteraction: (eventId, answer) => resolveInteraction(eventId, 'user-questions/request', answer),
    async checkExecution() { return (await connect()).generation; },
    hasPendingApproval: id => visible() && [...pending.values()].some(entry => entry.agentId === id && entry.event === 'approval/request'),
    hasPendingQuestion: id => visible() && [...pending.values()].some(entry => entry.agentId === id && entry.event === 'user-questions/request'),
    pendingApprovalCount: () => pending.size,
    onLifecycle: listener => { lifecycleListeners.add(listener); return () => lifecycleListeners.delete(listener); },
    close: () => { closed = true; clearTimeout(leaseTimer); pending.clear(); active?.ws.close(); }
  };
}

async function verifyDsh(client) {
  try {
    const result = await client.list();
    if (!Array.isArray(result?.items)) throw error('dsh_protocol', 'DSH 会话列表响应无效');
  } finally { client.close(); }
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

export function createServer({ client, port = 8787, publicPort = port, csrfToken = randomBytes(32).toString('base64url'), now = Date.now, getManagedDshGeneration, piEnabled = false, instances, instancesOnly = false, legacyConsole = false, buildId, instance, basePath = '', lastSession, lastSessionSource, lastSessionProbe, receipts, executionScope, inspectHandoff, allowWrites, markDrained, instanceClient = (entry, interactionMode) => createDshClient({ baseUrl: entry.url, token: entry.token, interactionMode, allowRemoteHttp: true, ...(interactionMode === 'none' ? { connectTimeoutMs: 1200, rpcTimeoutMs: 1200 } : {}) }) }) {
  const managedStatus = async () => getManagedDshGeneration ? { managedDshGeneration: await getManagedDshGeneration() } : {};
  const allowedHosts = new Set([`127.0.0.1:${publicPort}`, `localhost:${publicPort}`]);
  const send = (res, status, data) => { res.writeHead(status, { 'server-timing': `console;dur=${Math.max(0,performance.now()-(res.requestStarted ?? performance.now())).toFixed(2)}`, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }); res.end(JSON.stringify(data)); };
  const operationScope = typeof executionScope === 'function' ? executionScope : () => executionScope;
  let draining = false, writesPending = 0, interactionsPending = 0, drainTask;
  const cancellationRequests = new Map();
  const supportsOperations = Boolean(receipts && executionScope && client?.bindExecution);
  async function writeOperation(req, res, target, payload, perform) {
    const id = req.headers['x-qibridge-operation'];
    if (id === undefined) return send(res, 200, await perform());
    if (!supportsOperations || target.some(value => typeof value === 'string' && value.startsWith('pi:'))) throw error('unsupported', 'Operation receipts require a bound DSH session', 501);
    const executionId = req.headers['x-qibridge-execution'];
    validate(typeof id === 'string' && operationIdPattern.test(id));
    const scope = await operationScope();
    if (!scope) throw error('execution_unknown', 'Execution scope is unavailable', 409);
    const receipt = await receipts.execute(scope, id, target, payload, async () => {
      validate(typeof executionId === 'string' && instanceKey.test(executionId));
      return client.bindExecution(executionId, perform, stableUuid([scope, id]));
    });
    return send(res, receipt.state === 'dispatching' ? 202 : 200, { receipt });
  }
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
    const executionGeneration = client.executionId?.() ?? null;
    const retained = activities.get(sessionId);
    const previous = retained?.executionGeneration === executionGeneration ? retained : undefined;
    let watermark = previous?.watermark ?? -1, activity = previous?.activity, turnStart = previous?.turnStart;
    for (const event of events) {
      if (event.seq <= watermark) continue;
      watermark = event.seq;
      if (event.type === 'turn/start') {
        turnStart = event.seq;
        activity = { state: 'running', seq: event.seq };
      } else if (event.type === 'turn/end') {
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
    activities.set(sessionId, { watermark, activity, turnStart, executionGeneration });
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
  const instanceServers = new Map();
  function retireInstance(route) {
    const scoped = instanceServers.get(route);
    if (!scoped) return;
    instanceServers.delete(route);
    for (const response of scoped.responses) response.destroy();
    scoped.server.emit('close');
    scoped.client.close();
  }
  function dispatchInstance(req, res, entry) {
    let scoped = instanceServers.get(entry.route);
    if (!scoped) {
      const client = instanceClient(entry, 'answer');
      const source = savedLastSessionSource(entry);
      const server = createServer({ client, port, publicPort, instance: entry.name, basePath: `/dsh/${entry.route}`, lastSession, receipts, executionScope: `saved:${entry.id}:${lastSessionUrlHash(entry.url)}`,
        lastSessionSource: async () => {
          const current = instances.byRoute(entry.route);
          return current && sameLastSessionSource(source, savedLastSessionSource(current)) ? source : null;
        }, lastSessionProbe: () => instanceClient(instances.get(entry.id, entry.route), 'none') });
      scoped = { client, server, responses: new Set() };
      instanceServers.set(entry.route, scoped);
    }
    scoped.responses.add(res);
    res.once('close', () => scoped.responses.delete(res));
    scoped.server.emit('request', req, res);
  }
  async function readJson(req, limit = 65536) {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw error('invalid', 'Request too large', 413);
      chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { throw error('invalid', 'Invalid UTF-8 or JSON', 400); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw error('invalid', 'Expected an object', 400);
    return body;
  }
  async function getLastSession() {
    const record = await lastSession.read();
    if (!record) return { status: 'none' };
    let workbench, instanceName, source, makeProbe;
    if (record.source.kind === 'saved') {
      const row = instances.list().find(row => sameLastSessionSource(record.source, savedLastSessionSource(row)));
      if (!row) return { status: 'missing' };
      workbench = `/dsh/${row.route}/`; instanceName = row.name; source = savedLastSessionSource(row);
      makeProbe = () => instanceClient(instances.get(row.id, row.route), 'none');
    } else {
      if (!client || !lastSessionSource || !sameLastSessionSource(record.source, await lastSessionSource())) return { status: 'missing' };
      workbench = '/'; instanceName = '默认 DSH'; source = record.source; makeProbe = lastSessionProbe;
    }
    const destination = { instanceName, workbench };
    if (!makeProbe) return { status: 'offline', ...destination };
    let status;
    try { status = await probeLastSession(makeProbe, record.sessionId); }
    catch { status = 'offline'; }
    // Configuration can change even during a failed probe. Never issue a route
    // for a removed or replaced source, and follow harmless name/token rotation.
    if (source.kind === 'saved') {
      const current = instances.list().find(row => sameLastSessionSource(source, savedLastSessionSource(row)));
      if (!current) return { status: 'missing' };
      destination.workbench = `/dsh/${current.route}/`; destination.instanceName = current.name;
    } else if (!sameLastSessionSource(source, await lastSessionSource())) return { status: 'missing' };
    return { status, ...destination, ...(status === 'ready' ? { href: `${destination.workbench}#resume=${encodeURIComponent(record.sessionId)}` } : {}) };
  }
  async function manageInstances(req, res, path) {
    if (req.method === 'GET' && path === '/api/dsh-instances') return send(res, 200, { entries: instances.list(), csrfToken, defaultConsole: !instancesOnly, ...(legacyConsole ? { legacyConsole: true } : {}) });
    if (req.method !== 'POST') throw error('method', 'Method not allowed', 405);
    const match = /^\/api\/dsh-instances\/([^/]+)(?:\/(test|remove))?$/.exec(path);
    if (path !== '/api/dsh-instances' && !match) throw error('not_found', '找不到该操作', 404);
    const id = match?.[1], action = match?.[2];
    if (id && !instanceKey.test(id)) throw error('not_found', '找不到该 DSH 实例', 404);
    const body = await readJson(req, 24576);
    if (id) validate(typeof body.route === 'string' && instanceKey.test(body.route));
    if (action === 'test') {
      fields(body, ['route']);
      const probe = instanceClient(instances.get(id, body.route), 'none');
      try { await verifyDsh(probe); }
      catch (cause) {
        const message = cause.code === 'dsh_auth' ? 'DSH 认证失败，请核对 URL 和启动令牌' : '无法读取 DSH 会话，请检查 URL 与服务状态';
        throw error('instance_unavailable', message, 502);
      }
      return send(res, 200, { ok: true });
    }
    if (action === 'remove') {
      fields(body, ['route']);
      retireInstance(await instances.remove(id, body.route));
      return send(res, 200, { ok: true });
    }
    fields(body, id ? ['name', 'url', 'port', 'token', 'route'] : ['name', 'url', 'port', 'token']);
    const saved = await instances.save(id, body);
    retireInstance(saved.previousRoute);
    return send(res, id ? 200 : 201, saved.entry);
  }
  const server = http.createServer(async (req, res) => {
    res.requestStarted=performance.now();
    const lastSessionAdmittedAt = now();
    let writeAdmitted = false;
    try {
      const host = req.headers.host;
      if (!allowedHosts.has(host)) throw error('forbidden', 'Invalid Host', 403);
      const origin = req.headers.origin;
      if (origin && origin !== `http://${host}`) throw error('forbidden', 'Invalid Origin', 403);
      if (req.headers['sec-fetch-site'] === 'cross-site') throw error('forbidden', 'Cross-site request denied', 403);
      if (!['GET', 'POST'].includes(req.method)) throw error('method', 'Method not allowed', 405);
      const url = new URL(req.url, `http://${host}`);
      if (instances && url.pathname.startsWith('/dsh/')) {
        const route = url.pathname.split('/')[2];
        const entry = instanceKey.test(route) && instances.byRoute(route);
        if (!entry) {
          if (req.method === 'GET' && url.pathname === `/dsh/${route}/`) {
            res.writeHead(303, { location: '/instances/?expired=1', 'cache-control': 'no-store' });
            return res.end();
          }
          throw error('instance_expired', 'DSH 实例配置已变化，请从管理页重新打开', 404);
        }
        if (req.method === 'GET' && url.pathname === `/dsh/${route}`) {
          res.writeHead(308, { location: `/dsh/${route}/`, 'cache-control': 'no-store' });
          return res.end();
        }
        return dispatchInstance(req, res, entry);
      }
      if (basePath) url.pathname = url.pathname.slice(basePath.length);
      if (req.method === 'POST') {
        if (origin !== `http://${host}`) throw error('forbidden', 'Origin required', 403);
        if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') throw error('content_type', 'JSON required', 415);
        const actual = Buffer.from(req.headers['x-csrf-token'] ?? ''); const expected = Buffer.from(csrfToken);
        if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw error('forbidden', 'Invalid CSRF token', 403);
      }
      if (client && !basePath && markDrained && req.method === 'POST' && url.pathname === '/api/handoff/drain') {
        const body = await readJson(req, 1024); fields(body, ['successor']);
        validate(typeof body.successor === 'string' && instanceKey.test(body.successor));
        if (writesPending || interactionsPending || client.pendingApprovalCount?.()) {
          throw error('handoff_pending', 'Wait for admitted writes and pending approvals on this console before retrying', 409);
        }
        draining = true;
        if (drainTask && drainTask.successor !== body.successor) throw error('handoff_conflict', 'Another successor is awaiting handoff', 409);
        if (!drainTask) {
          const task = { successor: body.successor };
          drainTask = task;
          task.promise = (async () => {
            await client.release?.(true);
            if (!await markDrained(task.successor)) throw error('handoff_pending', 'Harness generation or successor unavailable', 409);
          })().finally(() => { drainTask = undefined; });
        }
        await drainTask.promise;
        return send(res, 200, { drained: true });
      }
      if (client && req.method === 'POST' && url.pathname.startsWith('/api/') && !url.pathname.startsWith('/api/dsh-instances') && url.pathname !== '/api/last-session') {
        if (draining) throw error('handoff_read_only', 'This console has stopped accepting writes', 409);
        writesPending++; writeAdmitted = true;
        if (allowWrites && !await allowWrites()) throw error('handoff_read_only', 'Previous console has not released write ownership', 409);
      }
      if (url.pathname === '/api/last-session') {
        validate([...url.searchParams].length === 0);
        if (req.method === 'GET') {
          if (!instances || basePath || !lastSession) throw error('not_found', 'Not found', 404);
          return send(res, 200, await getLastSession());
        }
        if (!client || !lastSession || !lastSessionSource || !lastSessionProbe) throw error('not_found', 'Not found', 404);
        const admittedAt = lastSessionAdmittedAt, body = await readJson(req, 1024);
        fields(body, ['sessionId']); validate(validLastSessionId(body.sessionId));
        const source = await lastSessionSource();
        if (!source) throw error('instance_changed', 'DSH source is unavailable', 409);
        const status = await probeLastSession(lastSessionProbe, body.sessionId);
        if (status !== 'ready') throw error('invalid_session', 'Session is not a resumable main DSH session', 400);
        await lastSession.write({ source, sessionId: body.sessionId, admittedAt, guard: async () => sameLastSessionSource(source, await lastSessionSource()) });
        return send(res, 200, { ok: true });
      }
      if (instances && /^\/api\/dsh-instances(?:\/|$)/.test(url.pathname)) return await manageInstances(req, res, url.pathname);
      if (instances && req.method === 'GET' && (url.pathname === '/instances' || (instancesOnly && ['/', '/index.html'].includes(url.pathname)))) {
        res.writeHead(303, { location: '/instances/', 'cache-control': 'no-store' });
        return res.end();
      }
      const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/index.html': ['index.html', 'text/html; charset=utf-8'], '/style.css': ['style.css', 'text/css; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'], '/gsap.min.js': ['gsap.min.js', 'text/javascript; charset=utf-8'] };
      if (instances) Object.assign(assets, {
        '/instances/': ['instances.html', 'text/html; charset=utf-8'],
        '/instances/manager.css': ['instances.css', 'text/css; charset=utf-8'],
        '/instances/manager.js': ['instances.js', 'text/javascript; charset=utf-8']
      });
      if (req.method === 'GET' && assets[url.pathname]) {
        const [name, type] = assets[url.pathname];
        let data; try { data = await readFile(new URL(`../web/public/${name}`, import.meta.url)); } catch { throw error('not_found', 'Asset not found', 404); }
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'", 'x-frame-options': 'DENY' }); return res.end(data);
      }
      if (url.pathname === '/api/ping') {
        if (req.method !== 'GET') throw error('method', 'Method not allowed', 405);
        return send(res, 200, { ok: true, ...(instances ? { dshInstances: true } : {}), ...(buildId ? { buildId } : {}), ...(instancesOnly ? { instancesOnly: true } : {}), ...await managedStatus() });
      }
      const operationRoute = /^\/api\/operations\/([A-Za-z0-9_-]{16,128})$/.exec(url.pathname);
      if (supportsOperations && req.method === 'GET' && operationRoute) {
        const scope = await operationScope();
        const receipt = scope && await receipts.lookup(scope, operationRoute[1]);
        if (!receipt) throw error('operation_not_found', 'Operation not found in this execution scope', 404);
        return send(res, 200, { receipt });
      }
      if (req.method === 'GET' && url.pathname === '/api/execution' && client?.checkExecution) {
        ensureLifecycle();
        try { return send(res, 200, { state: 'authenticated', generation: await client.checkExecution(), ...(supportsOperations ? { scope: createHash('sha256').update(await operationScope()).digest('hex') } : {}) }); }
        catch (cause) { return send(res, 200, { state: 'unavailable', reason: cause.code ?? 'dsh_unavailable' }); }
      }
      if (req.method === 'GET' && url.pathname === '/api/handoff' && inspectHandoff) {
        return send(res, 200, { ...await inspectHandoff(writesPending), draining, pendingApprovals: client?.pendingApprovalCount?.() ?? 0 });
      }
      if (req.method === 'GET' && url.pathname === '/api/bootstrap') return send(res, 200, { csrfToken, ...(client && lastSession && lastSessionSource && lastSessionProbe ? { lastSessionResume: true } : {}), streamReplay: true, sessionStatus: true, lifecycleNotifications: true, ...(supportsOperations ? { operationReceipts: 1 } : {}), ...(piEnabled ? { piEnabled: true } : {}), ...(instances ? { dshInstances: true } : {}), ...(buildId ? { buildId } : {}), ...(instancesOnly ? { instancesOnly: true } : {}), ...(instance ? { dshInstanceName: instance } : {}), ...await managedStatus() });
      if (!client) throw error('no_default_instance', '请从电脑端的 DSH 实例管理页选择实例', 503);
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
        if (draining || allowWrites && !await allowWrites()) return send(res, 200, { pending: [], ownership: 'read_only' });
        interactionsPending++;
        try {
          const interactions = await client.interactions(req.headers['x-qibridge-questions'] === '1' ? { questions: true } : undefined);
          const snapshot = mainStatus.snapshot();
          return send(res, 200, { ...interactions, ...(revision !== undefined && revision !== snapshot.revision ? { sessionStatus: snapshot } : {}) });
        } finally { interactionsPending--; }
      }
      const taskRoute = /^\/api\/sessions\/([^/]+)\/lifecycle$/.exec(url.pathname);
      if (req.method === 'GET' && taskRoute) {
        let id; try { id = decodeURIComponent(taskRoute[1]); } catch { validate(false); }
        validate(text(id) && id.length <= 512);
        const cancel = cancellationRequests.get(id);
        const project = entry => {
          const activity = entry?.activity;
          if (!activity) return null;
          if (!cancel || cancel.generation !== entry.executionGeneration || cancel.turnStart !== entry.turnStart) return activity;
          if (activity.state === 'stopped') return { ...activity, cancellation: 'confirmed' };
          if (activity.state === 'running') return { ...activity, cancellation: 'requested' };
          return activity;
        };
        try {
          const detail = observeActivity(id, await client.history(id));
          const values = detail.projections?.values ?? detail.projections;
          const waiting = client.hasPendingQuestion?.(id) || values?.userQuestions?.active?.some(item => ['open', 'continued'].includes(item?.state)) ? 'answer' : client.hasPendingApproval?.(id) ? 'approval' : undefined;
          const confirmed = activities.get(id);
          const sameConnection = confirmed?.executionGeneration === (client.executionId?.() ?? null);
          return send(res, 200, { freshness: 'current', lastConfirmed: project(sameConnection ? confirmed : undefined), ...(waiting ? { waiting } : {}) });
        } catch (cause) {
          return send(res, 200, { freshness: 'unavailable', reason: cause.code ?? 'dsh_unavailable', lastConfirmed: project(activities.get(id)) });
        }
      }
      for (const [path, method] of [['/api/workspaces', 'workspaces'], ['/api/agent-presets', 'agentPresets'], ['/api/models', 'models'], ['/api/permissions', 'permissions'], ['/api/interactions', 'interactions']]) if (req.method === 'GET' && url.pathname === path) return send(res, 200, await client[method]());
      const match = /^\/api\/sessions\/([^/]+)\/(history|events|prompt|cancel|organize|directory|file|jobs\/events|jobs\/[^/]+\/(?:events|kill)|commands|skills|rename|fork|page|model|selectModel|queue|permission|questions\/[^/]+|attachments\/[^/]+)$/.exec(url.pathname);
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
      if (match?.[2] === 'skills') {
        if (req.method !== 'GET') return send(res, 405, { error: { code: 'method', message: 'Method not allowed' } });
        return send(res, 200, await client.skills(sessionId));
      }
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
      const body = await readJson(req, match?.[2] === 'prompt' ? 12 * 1024 * 1024 : 65536);
      if (childRoute) {
        let parentId, childId; try { parentId=decodeURIComponent(childRoute[1]); childId=decodeURIComponent(childRoute[2]); } catch { validate(false); }
        validate([parentId,childId].every(id=>text(id)&&id.length<=512&&!/^\.{1,2}$/.test(id)) && parentId!==childId);
        if (childRoute[3] === 'interrupt') { fields(body, []); return await writeOperation(req, res, ['child-interrupt', parentId, childId], body, () => client.interruptChild(parentId, childId)); }
        fields(body,['text','delivery']); validate(text(body.text)&&body.text.length<=16000&&!/\u0000/.test(body.text)&&['queue','steer'].includes(body.delivery));
        return await writeOperation(req, res, ['child-prompt', parentId, childId], body, () => client.promptChild(parentId, childId, body.text, body.delivery));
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
        if (Object.hasOwn(body, 'answers')) {
          validate(eventId.length <= 512 && typeof client.answerInteraction === 'function');
          validateAnswers(body);
          return await writeOperation(req, res, ['live-answer', eventId], body, () => client.answerInteraction(eventId, body));
        }
        fields(body, ['decision']); validate(['allowed-once', 'rejected'].includes(body.decision));
        return await writeOperation(req, res, ['approval', eventId], body, () => client.decide(eventId, body.decision));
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
      if (match[2].startsWith('questions/') && req.headers['x-qibridge-operation'] !== undefined) {
        const prepareAnswer = (...args) => writeOperation(req, res, ['answer', sessionId, args[1]], body, () => client.answerQuestions(...args));
        return await sessionControl({ answerQuestions: prepareAnswer }, sessionId, match[2], body);
      }
      if (!['cancel', 'prompt'].includes(match[2])) return send(res, 200, await sessionControl(client, sessionId, match[2], body));
      if (match[2] === 'cancel') return await writeOperation(req, res, ['cancel', sessionId], body, async () => {
        const observed = activities.get(sessionId);
        const result = await client.cancel(sessionId);
        if (observed?.activity?.state !== 'running' || observed.turnStart === undefined) return result;
        cancellationRequests.delete(sessionId);
        if (cancellationRequests.size >= 1024) cancellationRequests.delete(cancellationRequests.keys().next().value);
        cancellationRequests.set(sessionId, { turnStart: observed.turnStart, generation: observed.executionGeneration });
        return result;
      });
      fields(body, ['text', 'mode', 'images', 'attachments']);
      textOnlyAttachments(body.images); textOnlyAttachments(body.attachments);
      if (!text(body.text) || !['queue', 'steer'].includes(body.mode ?? 'queue')) throw error('invalid', 'Invalid prompt', 400);
      return await writeOperation(req, res, ['prompt', sessionId], { text: body.text, mode: body.mode ?? 'queue' }, () => client.prompt(sessionId, body.text, body.mode ?? 'queue'));
    } catch (err) { if (!res.headersSent) send(res, err.status ?? 500, { error: { code: err.status ? err.code ?? 'internal' : 'internal', message: err.status ? err.message : 'Internal error' } }); else res.destroy(); }
    finally { if (writeAdmitted) writesPending--; }
  });
  // Foreground RTT probes arrive every 10 seconds. Keep idle HTTP connections
  // reusable across probes to avoid another TCP handshake through the tunnel.
  server.on('close', () => {
    stopLifecycle?.();
    replay.close();
    for (const route of instanceServers.keys()) retireInstance(route);
  });
  server.keepAliveTimeout = 30000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const buildId = createHash('sha256').update(await readFile(new URL(import.meta.url))).digest('hex');
  const port = Number(process.env.PORT ?? 8787), publicPort = Number(process.env.PUBLIC_PORT ?? port);
  const dshPort = Number(process.env.DSH_PORT ?? 3080);
  const isPort = n => Number.isInteger(n) && n > 0 && n <= 65535;
  if (![port, publicPort].every(isPort)) throw new Error('Invalid port');
  const instancesOnly = process.argv.includes('--instances-only');
  const managed = !instancesOnly && process.argv.includes('--managed');
  if (managed && (!isPort(dshPort) || dshPort === port)) throw new Error('Invalid managed DSH port');
  const configDir = join(process.env.LOCALAPPDATA || join(homedir(), '.config'), 'Qibridge');
  const handoff = createDshHandoff({
    file: process.env.QIBRIDGE_DSH_HANDOFF_FILE || join(configDir, 'dsh-handoff.json'),
    scope: resolve(process.env.DSH_HOME || join(homedir(), '.dsh'))
  });
  const canResume = process.argv.includes('--resume-only') || (!instancesOnly && (managed || !process.env.DSH_TOKEN));
  const recorded = canResume ? await handoff.read() : null;
  const inherited = recorded && ![port, publicPort].includes(Number(new URL(recorded.origin).port)) ? recorded : null;
  let validatedGeneration = null, probePending, nextProbe = 0;
  async function latestHandoff() {
    const current = await handoff.read();
    return current?.dshRunning && current.owner === inherited.owner && current.origin === inherited.origin && current.generation === inherited.generation ? current : null;
  }
  async function recoveredGeneration() {
    const current = await latestHandoff();
    if (!current) return null;
    if (current.generation === validatedGeneration) return validatedGeneration;
    if (probePending) return probePending;
    if (Date.now() < nextProbe) return null;
    probePending = (async () => {
      try {
        await verifyDsh(createDshClient({ baseUrl: current.origin, token: current.token, interactionMode: 'none', connectTimeoutMs: 1200, rpcTimeoutMs: 1200 }));
        validatedGeneration = current.generation;
        console.log(`已通过交接记录连接运行中的 DSH（${current.origin}）。`);
        return validatedGeneration;
      } catch {
        nextProbe = Date.now() + 2500;
        return null;
      }
    })().finally(() => { probePending = undefined; });
    return probePending;
  }
  let supervisor = null;
  if (managed && !recorded) {
    try { supervisor = createManagedDsh({ entry: resolveDshEntry(), port: dshPort, onReady: handoff.publish }); }
    catch { console.warn('未找到 DSH CLI，已启动实例管理，可以接入正在运行的 DSH。'); }
  }
  const dsh = inherited ? createDshClient({ baseUrl: inherited.origin, getToken: async () => (await latestHandoff())?.token })
    : supervisor ? createDshClient({ baseUrl: supervisor.origin, getToken: supervisor.getToken })
    : !instancesOnly && !managed && process.env.DSH_TOKEN ? createDshClient({ baseUrl: process.env.DSH_URL ?? 'http://127.0.0.1:3080', token: process.env.DSH_TOKEN }) : null;
  const managedOrigin = inherited?.origin ?? supervisor?.origin;
  const instances = await openDshInstances(process.env.QIBRIDGE_DSH_INSTANCES_FILE || join(configDir, 'dsh-instances.json'), {
    excludedPorts: new Set([port, publicPort]),
    ...(managedOrigin ? { managedPort: Number(new URL(managedOrigin).port) } : {})
  });

  let pi = null, piNotice = '';
  const piEntry = ['@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'];
  const bundledPi = fileURLToPath(new URL(`../node_modules/${piEntry.join('/')}`, import.meta.url));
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
  const client = dsh ? createEngineRouter({ dsh, pi }) : null;
  const lastSession = createLastSession({ file: process.env.QIBRIDGE_LAST_SESSION_FILE || join(configDir, 'last-session.json') });
  const dshScope = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
  let managedLastSessionSource;
  const lastSessionSource = async () => {
    if (inherited) {
      const current = await handoff.read();
      if (current && (current.owner !== inherited.owner || current.origin !== inherited.origin)) return null;
      // A stopped child still belongs to this inherited source. Authentication
      // remains gated by latestHandoff(), so only the probe can establish ready.
      return defaultLastSessionSource(dshScope, current?.generation ?? inherited.generation);
    }
    if (supervisor) {
      const current = defaultLastSessionSource(dshScope, supervisor.getGeneration());
      if (current) managedLastSessionSource = current;
      return managedLastSessionSource ?? null;
    }
    return dsh ? { kind: 'url', urlHash: lastSessionUrlHash(process.env.DSH_URL ?? 'http://127.0.0.1:3080') } : null;
  };
  const lastSessionProbe = () => createDshClient({
    baseUrl: inherited ? inherited.origin : supervisor ? supervisor.origin : process.env.DSH_URL ?? 'http://127.0.0.1:3080',
    getToken: inherited ? async () => (await latestHandoff())?.token : supervisor ? supervisor.getToken : () => process.env.DSH_TOKEN,
    interactionMode: 'none', connectTimeoutMs: 1200, rpcTimeoutMs: 1200
  });
  const receipts = createOperationReceipts(process.env.QIBRIDGE_OPERATION_DIRECTORY || join(configDir, 'operations'));
  const executionScope = dsh ? `default:${lastSessionUrlHash(inherited?.origin ?? supervisor?.origin ?? process.env.DSH_URL ?? 'http://127.0.0.1:3080')}` : null;
  // Only one listener can own this local port. The same successor can restart
  // on its granted port without reopening ownership or changing receipt scope.
  const consoleId = inherited ? stableUuid([inherited.owner, inherited.generation, port]) : null;
  const allowWrites = inherited ? async () => {
    const current = await latestHandoff();
    if (!current || current.drainedGeneration !== current.generation || current.successor !== consoleId) return false;
    return await recoveredGeneration() === current.generation;
  } : undefined;
  const markDrained = supervisor ? successor => handoff.markDrained(supervisor.getGeneration(), successor) : undefined;
  const inspectHandoff = async inFlight => {
    if (supervisor) return { role: 'supervisor', exit: 'blocked', reason: 'owns_harness', inFlight: inFlight || 0 };
    if (inFlight) return { role: inherited ? 'attached' : 'external', exit: 'blocked', reason: 'writes_in_flight', inFlight };
    if (inherited) {
      const generation = await recoveredGeneration();
      const current = await latestHandoff();
      const verified = generation && current?.generation === generation;
      return { role: 'attached', consoleId, generation, writes: verified && current.drainedGeneration === generation && current.successor === consoleId ? 'enabled' : 'read_only', originalExit: verified ? 'blocked' : 'unknown', reason: verified ? 'owns_harness' : 'upstream_unverified' };
    }
    return { role: dsh ? 'external' : 'manager', exit: 'unknown', reason: 'drain_not_verified' };
  };
  const server = createServer({ client, port, publicPort, receipts, executionScope, inspectHandoff, allowWrites, markDrained, lastSession, lastSessionSource, lastSessionProbe, getManagedDshGeneration: inherited ? recoveredGeneration : supervisor?.getGeneration, piEnabled: Boolean(client && pi), instances, instancesOnly: !client, legacyConsole: !client && process.env.QIBRIDGE_LEGACY_CONSOLE === '1', buildId });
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
    if (inherited) void recoveredGeneration();
    else supervisor?.start();
  });
}
