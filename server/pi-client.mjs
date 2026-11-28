// pi 引擎适配器：把 pi 的 RPC（JSONL over stdin/stdout）映射成控制台统一的记录格式。
//
// 关键事实（已核对 pi 0.84.4 docs/rpc.md）：
// - `pi --mode rpc` 启动的是一个新会话；要读已有会话必须先 `switch_session` 传 sessionPath。
// - pi 的 session entry 是 append-only 树，id 是持久游标；控制台需要连续整数 seq。
//   这里以「可渲染记录在 entry 序列中的位置」为 seq，所以同一会话重连后 seq 稳定。
// - 记录始终由 `get_entries` 派生，事件只负责「有新内容」与流式文本；
//   这样事件丢失不会造成历史缺口。
// - 停止必须先 `clear_queue` 再 `abort`，否则残留队列会继续运行。
// - 完成后必须等 `agent_settled`，`agent_end` 之后仍可能有重试、压缩或队列。
//
// spawnImpl / sessionIndex 可注入，测试不需要真实子进程，也不调用模型。

const FRAME_SPLIT = '\n';
const DEFAULT_REQUEST_TIMEOUT = 30000;

function asArguments(value) {
  if (value === undefined) return '{}';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return '{}'; }
}

// pi 的 assistant content part → 控制台 part
function mapAssistantContent(content) {
  if (!Array.isArray(content)) return [];
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') parts.push({ type: 'text', text: part.text });
    else if (part.type === 'thinking' && typeof part.thinking === 'string') parts.push({ type: 'reasoning', text: part.thinking });
    else if (part.type === 'toolCall' && typeof part.name === 'string') {
      parts.push({ type: 'tool-call', id: String(part.id ?? ''), name: part.name, arguments: asArguments(part.arguments) });
    }
  }
  return parts;
}

function toolResultText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('');
}

// 单条 pi entry → 控制台 event；不可渲染的返回 null
function entryToEvent(entry) {
  const message = entry?.message;
  if (!message || typeof message !== 'object') return null;
  if (message.role === 'user') {
    const parts = Array.isArray(message.content)
      ? message.content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => ({ type: 'text', text: part.text }))
      : [];
    if (!parts.length) return null;
    return { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: parts } };
  }
  if (message.role === 'assistant') {
    const parts = mapAssistantContent(message.content);
    if (!parts.length) return null;
    return {
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          content: parts,
          source: { kind: 'model', provider: String(message.provider ?? 'pi'), model: String(message.model ?? 'pi') }
        }
      }
    };
  }
  if (message.role === 'toolResult') {
    const text = toolResultText(message);
    if (!text) return null;
    return { type: 'tool/result', data: { message: { content: [{ type: 'text', text }] } } };
  }
  return null;
}

// 整条 entry 序列 → 带连续 seq 的记录数组
export function entriesToRecords(entries) {
  const records = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const event = entryToEvent(entry);
    if (!event) continue;
    const seq = records.length + 1;
    records.push({ seq, type: 'event', event: { ...event, seq } });
  }
  return records;
}

// 引擎侧错误统一带上显式状态码：否则后端会当成 500「内部错误」，用户看不到真实原因。
function piError(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

// 一个 pi 子进程：命令/响应按 id 关联，其余都是事件。
function createRpcProcess({ spawnImpl, command, args, cwd, env, requestTimeout = DEFAULT_REQUEST_TIMEOUT }) {
  if (typeof spawnImpl !== 'function') throw piError('pi_spawn_unavailable', 'spawnImpl is required', 503);
  let child;
  try { child = spawnImpl(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
  catch (cause) { throw piError('pi_unavailable', `pi 进程启动失败（${cause.code || '未知错误'}）。`, 503); }
  let buffer = '';
  let counter = 0;
  let closed = false;
  const waiters = new Map();
  const eventListeners = new Set();
  const exitListeners = new Set();

  function emitEvent(message) {
    for (const listener of [...eventListeners]) { try { listener(message); } catch {} }
  }
  function failAll(cause) {
    for (const [, waiter] of [...waiters]) { clearTimeout(waiter.timer); waiter.reject(cause); }
    waiters.clear();
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf(FRAME_SPLIT)) >= 0) {
      let line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (!message || typeof message !== 'object') continue;
      const waiter = message.type === 'response' && typeof message.id === 'string' ? waiters.get(message.id) : undefined;
      if (waiter) {
        waiters.delete(message.id);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else emitEvent(message);
    }
  });
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  child.stderr.setEncoding('utf8');
  let stderr = '';
  child.stderr.on('data', (chunk) => { if (stderr.length < 8192) stderr += chunk; });

  function terminated(cause) {
    if (closed) return;
    closed = true;
    failAll(cause);
    for (const listener of [...exitListeners]) { try { listener(cause); } catch {} }
  }
  child.on('error', (cause) => terminated(piError('pi_unavailable', `pi 进程启动失败：${cause?.message ?? cause}`, 503)));
  child.on('exit', (code) => terminated(piError('pi_exited', `pi 进程已退出（${code}）。`, 503)));

  function send(message) {
    if (closed) return Promise.reject(piError('pi_closed', 'pi 进程已关闭。', 503));
    const id = `c${++counter}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(piError('pi_timeout', 'pi 未在预期时间内响应。', 504));
      }, requestTimeout);
      timer.unref?.();
      waiters.set(id, { resolve, reject, timer });
      try { child.stdin.write(JSON.stringify({ id, ...message }) + '\n'); }
      catch (cause) { waiters.delete(id); clearTimeout(timer); reject(cause); }
    });
  }

  return {
    send,
    onEvent(listener) { eventListeners.add(listener); return () => eventListeners.delete(listener); },
    onExit(listener) { exitListeners.add(listener); return () => exitListeners.delete(listener); },
    get closed() { return closed; },
    stderr: () => stderr,
    close() {
      if (closed) { try { child.kill(); } catch {} return; }
      closed = true;
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      failAll(piError('pi_closed', 'pi 进程已关闭。', 503));
    }
  };
}

export function createPiClient({
  cliPath,
  nodePath = process.execPath,
  cwd = process.cwd(),
  env = process.env,
  spawnImpl,
  sessionIndex,
  requestTimeout,
  maxProcesses = 4,
  idleGraceMs = 30000
} = {}) {
  if (!cliPath) throw new Error('pi cliPath is required');
  const processes = new Map(); // piSessionId → entry

  // pi 会话元数据索引：id → { path, cwd, modified, firstMessage, name }
  async function index() {
    if (typeof sessionIndex !== 'function') return new Map();
    let sessions;
    try { sessions = await sessionIndex(); } catch { return new Map(); }
    const map = new Map();
    for (const session of Array.isArray(sessions) ? sessions : []) {
      const id = typeof session?.id === 'string' ? session.id : '';
      if (!id) continue;
      map.set(id, session);
    }
    return map;
  }

  function evict(piSessionId) {
    const entry = processes.get(piSessionId);
    if (!entry) return;
    processes.delete(piSessionId);
    try { entry.rpc.close(); } catch {}
  }

  function makeEntry(piSessionId, sessionPath) {
    const rpc = createRpcProcess({
      spawnImpl,
      command: nodePath,
      args: [cliPath, '--mode', 'rpc'],
      cwd: sessionPath ? undefined : cwd,
      env
    });
    const entry = { piSessionId, sessionPath, rpc, records: [], streams: new Set(), busy: false, ready: null, idleTimer: undefined };
    processes.set(piSessionId, entry);
    rpc.onExit((cause) => {
      if (processes.get(piSessionId) === entry) processes.delete(piSessionId);
      for (const stream of [...entry.streams]) { try { stream.fail(cause); } catch {} }
    });
    rpc.onEvent((message) => {
      for (const stream of [...entry.streams]) { try { stream.onEvent(message); } catch {} }
    });
    return entry;
  }

  // 新会话进程必须 switch_session 才能读到目标会话；否则读到的是全新空会话。
  async function ensureLoaded(entry) {
    if (entry.ready) return entry.ready;
    entry.ready = (async () => {
      if (!entry.sessionPath) return;
      const response = await entry.rpc.send({ type: 'switch_session', sessionPath: entry.sessionPath });
      if (!response?.success) throw piError('pi_protocol', 'pi 无法载入该会话', 502);
      if (response.data?.cancelled) throw piError('pi_switch_cancelled', 'pi 取消了切换会话', 409);
    })();
    entry.ready.catch(() => { entry.ready = undefined; });
    return entry.ready;
  }

  async function acquire(piSessionId) {
    let entry = processes.get(piSessionId);
    if (entry && !entry.rpc.closed) { clearTimeout(entry.idleTimer); entry.idleTimer = undefined; return entry; }
    if (entry) processes.delete(piSessionId);
    if (processes.size >= maxProcesses) {
      const idle = [...processes].find(([, value]) => !value.streams.size && !value.busy);
      if (idle) evict(idle[0]);
      else throw piError('capacity', '同时打开的 pi 会话过多，请先关闭其他会话。', 503);
    }
    const meta = (await index()).get(piSessionId);
    if (!meta) throw piError('pi_not_found', '未找到该 pi 会话。', 404);
    if (typeof meta.path !== 'string' || !meta.path) throw piError('pi_not_found', '该 pi 会话没有可读取的存储文件。', 404);
    return makeEntry(piSessionId, meta.path);
  }

  async function readRecords(entry) {
    const response = await entry.rpc.send({ type: 'get_entries' });
    if (!response?.success) throw piError('pi_protocol', 'pi 未能返回会话历史。', 502);
    return entriesToRecords(response.data?.entries);
  }

  function scheduleIdle(entry) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (processes.get(entry.piSessionId) === entry && !entry.streams.size && !entry.busy) evict(entry.piSessionId);
    }, idleGraceMs);
    entry.idleTimer.unref?.();
  }

  async function list() {
    const sessions = await index();
    const items = [];
    for (const [id, meta] of sessions) {
      const entry = processes.get(id);
      items.push({
        sessionId: `pi:${id}`,
        id: `pi:${id}`,
        title: (typeof meta.name === 'string' && meta.name.trim()) || (typeof meta.firstMessage === 'string' && meta.firstMessage.trim().slice(0, 120)) || '未命名 pi 会话',
        ...(typeof meta.cwd === 'string' ? { cwd: meta.cwd } : {}),
        ...(Number.isFinite(Date.parse(meta.modified ?? '')) ? { updatedAt: Date.parse(meta.modified) } : {}),
        running: Boolean(entry?.busy),
        agentAvailable: true,
        engine: 'pi'
      });
    }
    items.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return { items };
  }

  async function history(piSessionId) {
    const entry = await acquire(piSessionId);
    await ensureLoaded(entry);
    const records = await readRecords(entry);
    entry.records = records;
    scheduleIdle(entry);
    return { records, hasMore: false, cursor: records.at(-1)?.seq ?? 0 };
  }

  async function follow(piSessionId, onFrame, onError = () => {}) {
    const entry = await acquire(piSessionId);
    await ensureLoaded(entry);
    const records = await readRecords(entry);
    entry.records = records;

    let stopped = false;
    let pending = [];
    let scheduled = false;
    // 前端要求 assistant-stream 帧严格按 revision 递增，且必须有 start 才能 chunk、以 end 收尾。
    // pi 的 message_update 不给 revision/attemptId，这里自己维护这条序列。
    let revision = 0;
    let attemptId = null;
    let attemptIndex = 0;

    function emit(frame) {
      if (stopped) return;
      revision += 1;
      try { onFrame({ type: 'assistant-stream', frame: { ...frame, revision } }); } catch {}
    }
    function startAttempt() {
      if (attemptId) return;
      attemptId = `pi-${entry.piSessionId}-${++attemptIndex}`;
      emit({ type: 'start', attemptId, turn: attemptIndex, step: 1, startedAfterSeq: entry.records.at(-1)?.seq ?? 0 });
      currentChunk = 0;
    }
    // 前端规定：committed 的 end 帧必须指向一条已落库的回复记录（outcome.seq），
    // 否则会判定“缺少回复记录”并断开。这里取最近一条 assistant 记录；
    // 找不到任何回复时不能声称 committed，只能如实表示未提交。
    // 另外 end 帧同样要带连续 index，否则前端判定“回复片段不连续”。
    function endAttempt() {
      if (!attemptId) return;
      const last = [...entry.records].reverse().find((record) => record.event?.type === 'assistant/message');
      const outcome = last
        ? { kind: 'committed', eventType: 'assistant/message', seq: last.seq }
        : { kind: 'uncommitted' };
      emit({ type: 'end', attemptId, index: currentChunk, outcome });
      attemptId = null;
    }
    let currentChunk = 0;

    function flush() {
      scheduled = false;
      if (stopped) return;
      const types = pending; pending = [];
      if (!types.length) return;
      readRecords(entry).then((next) => {
        if (stopped) return;
        const known = entry.records.length;
        let appended = 0;
        for (const record of next) {
          if (record.seq <= known) continue;
          appended++;
          try { onFrame({ type: 'event', event: record.event }); } catch { return; }
        }
        entry.records = next;
        if (types.includes('agent_start')) entry.busy = true;
        if (types.includes('agent_settled')) {
          // 会话级收尾：此时不会再有重试、压缩或队列
          endAttempt();
          entry.busy = false;
          scheduleIdle(entry);
        } else if (appended && types.includes('turn_end')) {
          // 一轮结束但会话未 settled：仍有后续，先收掉当前流式段
          endAttempt();
        }
      }).catch((cause) => stream.fail(cause));
    }

    const stream = {
      fail(cause) { if (stopped) return; stopped = true; entry.streams.delete(stream); try { onError(cause); } catch {} },
      onEvent(message) {
        if (stopped) return;
        if (message?.type === 'message_update') {
          const event = message.assistantMessageEvent;
          if (event?.type === 'text_start') { startAttempt(); return; }
          if (event?.type === 'text_delta' && typeof event.delta === 'string') {
            if (!attemptId) startAttempt();
            emit({ type: 'chunk', attemptId, index: currentChunk++, chunk: { type: 'text-delta', index: 0, text: event.delta } });
          }
          return;
        }
        if (['agent_start', 'agent_end', 'agent_settled', 'turn_end', 'message_end'].includes(message?.type)) {
          pending.push(message.type);
          if (!scheduled) { scheduled = true; Promise.resolve().then(flush).catch(() => {}); }
        }
      }
    };

    entry.streams.add(stream);
    clearTimeout(entry.idleTimer); entry.idleTimer = undefined;
    try { onFrame({ type: 'snapshot', records, hasMore: false, cursor: records.at(-1)?.seq ?? 0 }); }
    catch (cause) { stream.fail(cause); }

    return () => {
      if (stopped) return;
      stopped = true;
      entry.streams.delete(stream);
      scheduleIdle(entry);
    };
  }

  // 用 get_state 的 isStreaming 判定，而不是靠本地推断
  async function isStreaming(entry) {
    const response = await entry.rpc.send({ type: 'get_state' });
    if (!response?.success) return entry.busy;
    return Boolean(response.data?.isStreaming);
  }

  async function prompt(piSessionId, text, mode = 'queue') {
    const entry = await acquire(piSessionId);
    await ensureLoaded(entry);
    const streaming = await isStreaming(entry);
    const delivery = mode === 'steer' ? 'steer' : 'followUp';
    const command = { type: 'prompt', message: text };
    // pi 要求：正在流式时必须显式指定 streamingBehavior，否则直接报错
    if (streaming) command.streamingBehavior = delivery;
    const response = await entry.rpc.send(command);
    if (!response?.success) throw piError('pi_rejected', 'pi 未接受这条消息。', 409);
    entry.busy = true;
    return { accepted: true, delivery: streaming ? delivery : 'start' };
  }

  async function cancel(piSessionId) {
    const entry = await acquire(piSessionId);
    await ensureLoaded(entry);
    // 顺序不可颠倒：残留队列会让 abort 之后继续跑
    await entry.rpc.send({ type: 'clear_queue' });
    const response = await entry.rpc.send({ type: 'abort' });
    if (!response?.success) throw piError('pi_rejected', 'pi 未接受停止请求。', 409);
    return { accepted: true };
  }

  async function create(workdir = cwd) {
    if (processes.size >= maxProcesses) {
      const idle = [...processes].find(([, value]) => !value.streams.size && !value.busy);
      if (idle) evict(idle[0]);
      else throw piError('capacity', '同时打开的 pi 会话过多，请先关闭其他会话。', 503);
    }
    const rpc = createRpcProcess({ spawnImpl, command: nodePath, args: [cliPath, '--mode', 'rpc'], cwd: workdir, env });
    const state = await rpc.send({ type: 'get_state' }).catch(cause => { rpc.close(); throw cause; });
    const piSessionId = state?.data?.sessionId;
    if (typeof piSessionId !== 'string' || !piSessionId) {
      rpc.close();
      throw piError('pi_protocol', 'pi 未返回会话标识。', 502);
    }
    const entry = { piSessionId, sessionPath: typeof state.data.sessionFile === 'string' ? state.data.sessionFile : undefined, rpc, records: [], streams: new Set(), busy: false, ready: Promise.resolve(), idleTimer: undefined };
    processes.set(piSessionId, entry);
    rpc.onExit((cause) => {
      if (processes.get(piSessionId) === entry) processes.delete(piSessionId);
      for (const stream of [...entry.streams]) { try { stream.fail(cause); } catch {} }
    });
    rpc.onEvent((message) => {
      for (const stream of [...entry.streams]) { try { stream.onEvent(message); } catch {} }
    });
    scheduleIdle(entry);
    return { sessionId: `pi:${piSessionId}`, id: `pi:${piSessionId}` };
  }

  async function rename(piSessionId, title) {
    const entry = await acquire(piSessionId);
    await ensureLoaded(entry);
    const response = await entry.rpc.send({ type: 'set_session_name', name: title });
    if (!response?.success) throw piError('pi_rejected', 'pi 未接受重命名。', 409);
    return { accepted: true };
  }

  async function models() {
    const entry = [...processes.values()].find((value) => !value.rpc.closed);
    if (!entry) return { models: [] };
    const response = await entry.rpc.send({ type: 'get_available_models' });
    return { models: Array.isArray(response?.data?.models) ? response.data.models : [] };
  }

  async function selectModel(piSessionId, options) {
    const entry = await acquire(piSessionId);
    await ensureLoaded(entry);
    const response = await entry.rpc.send({ type: 'set_model', provider: options.provider, modelId: options.model });
    if (!response?.success) throw piError('pi_rejected', 'pi 未接受模型切换。', 409);
    return response.data;
  }

  function close() { for (const id of [...processes.keys()]) evict(id); }

  return { list, history, follow, prompt, cancel, create, rename, models, selectModel, close, entriesToRecords };
}
