import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const source = await readFile(new URL('../web/public/app.js', import.meta.url), 'utf8');
function setup({ localStorage, packagedShell = false, scope, fetch } = {}) {
  const elements = new Map();
  const documentHandlers = {};
  let document;
  function element(id = '') {
    if (id && elements.has(id)) return elements.get(id);
    const classes = new Set();
    const el = { value: '', textContent: '', style: { setProperty(name,value) { this[name]=value; } }, dataset: {}, attributes: {}, children: [], handlers: {}, scrollHeight: 0, scrollTop: 0, clientHeight: 0, hidden: ['engine-picker', 'session-info'].includes(id), disabled: false,
      classList: { add(value) { classes.add(value); }, remove(value) { classes.delete(value); }, contains(value) { return classes.has(value); } },
      addEventListener(name, fn) { this.handlers[name] = fn; }, replaceChildren(...items) { this.children = items; }, append(...items) { this.children.push(...items); },
      setAttribute(name, value) { this.attributes[name] = value; }, getAttribute(name) { return this.attributes[name] ?? null; }, removeAttribute(name) { delete this.attributes[name]; },
      focus() { document.activeElement = this; }, showModal() { this.open = true; }, close() { this.open = false; }, getClientRects() { return [1]; }, getBoundingClientRect() { return {width:320,height:240}; }, contains(target) { return target===this || this.children.some(child=>child.contains(target)); },
      querySelectorAll(selector) { const all = this.children.flatMap(child => [child, ...child.querySelectorAll(selector)]); return all.filter(child => selector.startsWith('details') ? child.tagName === 'details' && (!selector.includes('[open]') || child.open) : selector === 'button' ? child.tagName === 'button' : child.tagName === 'button' && !child.disabled); }
    };
    if (id) elements.set(id, el);
    return el;
  }
  document = { compatMode:'CSS1Compat', documentElement: element('document-root'), getElementById: element, createElement: tag => { const el = element(); el.tagName = tag; return el; }, hidden: false, addEventListener(name, handler) { documentHandlers[name] = handler; } };
  if (packagedShell) document.documentElement.setAttribute('data-native-shell', 'android');
  if (scope) document.documentElement.setAttribute('data-console-scope', scope);
  const sources = [];
  class MockEventSource {
    constructor(url) { this.url = url; this.handlers = {}; this.closed = false; sources.push(this); queueMicrotask(()=>context.onEventSource?.(this)); }
    addEventListener(type, handler) { this.handlers[type] = handler; }
    emit(type, data) { this.handlers[type]?.({ data: JSON.stringify(data) }); }
    close() { this.closed = true; }
  }
  const timers = new Map(), windowHandlers = {}; let clock = 0, timerId = 0;
  const context = vm.createContext({ document, localStorage, EventSource: MockEventSource, window: { matchMedia: () => ({ matches: false }), addEventListener(name, handler) { windowHandlers[name] = handler; } }, navigator: { onLine: true }, performance: { now: () => clock }, AbortController, URLSearchParams, fetch: fetch ?? (path => path === '/api/workspaces' ? Promise.resolve({ ok: true, json: async () => ({ items: [], pinnedSessionIds: [], archivedSessionIds: [] }) }) : new Promise(() => {})), setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, delay }); return id; }, clearTimeout: id => timers.delete(id), setInterval: () => 1, console });
  vm.runInContext(source, context);
  return { context, document, documentHandlers, windowHandlers, timers, setClock: value => { clock = value; }, element, sources, run: code => vm.runInContext(code, context) };
}
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const jobFixture = (status = 'running') => ({ id: 'job/one', kind: 'shell', label: '<build>', owner: 'agent', status, startedAt: '2026-01-01T00:00:00Z', output: { total: 10, earliest: 0 } });
function jobsSetup() {
  const env = setup(); env.run("state.connected=true; state.selected='s/1'; openJobs()");
  env.list = env.sources.at(-1); env.list.emit('frame', { type: 'rows', jobs: [jobFixture()] });
  env.element('jobs-list').children[0].handlers.click(); env.detail = env.sources.at(-1);
  env.detail.emit('frame', { type: 'opened', job: jobFixture(), from: 0 }); return env;
}
const message = text => ({ records: [{ type: 'event', event: { type: 'user/message', data: { content: text } } }] });

test('renders safe message text and tool details while keeping reasoning collapsed by default', () => {
  const { context, element, run } = setup();
  context.records = [
    { type: 'event', event: { type: 'user/message', data: { role: 'user', id: 'u', source: { kind: 'user' }, content: [{ type: 'text', text: 'Hello ' }, { type: 'text', text: '<world>' }, { type: 'image', attachment: {} }] } } },
    { type: 'event', event: { type: 'assistant/message', data: { turn: 1, step: 1, stream: [], message: { role: 'assistant', id: 'a', source: { kind: 'model', provider: 'test', model: 'test' }, content: [{ type: 'reasoning', text: 'private reasoning' }, { type: 'text', text: 'Hello ' }, { type: 'tool-call', id: 't', name: 'test', arguments: '{}' }, { type: 'text', text: 'back' }] } } } },
    { type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: 'only reasoning' }] } } } },
    { type: 'event', event: { type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'tool output' }] } } } }
  ];
  run('renderHistory(records, false)');
  const rows = element('conversation').children;
  assert.equal(rows.length, 5);
  assert.equal(rows[0].className, 'message user');
  assert.equal(rows[0].children[1].children[1].textContent, 'Hello <world>');
  assert.equal(rows[1].className, 'message assistant');
  assert.equal(rows[1].children[1].children[1].textContent, 'Hello back');
  const inline = rows[1].children[1].children[2];
  assert.equal(inline.className, 'reasoning-detail');
  assert.equal(inline.open, undefined, '思考过程默认必须折叠');
  assert.match(inline.children[0].textContent, /思考过程/);
  assert.equal(rows[2].className, 'tool-detail');
  assert.equal(rows[2].children[0].textContent, '工具调用 · test');
  assert.equal(rows[3].className, 'reasoning-detail', '没有正文的消息也要单独显示思考');
  assert.equal(rows[3].open, undefined);
  assert.match(rows[4].children[1].textContent, /tool output/);
  // Raw reasoning is present but must not leak into message text or tool payloads.
  assert.equal(JSON.stringify([rows[0], rows[1].children[1].children[1]]).includes('private reasoning'), false);
  assert.doesNotMatch(rows[4].children[1].textContent, /reasoning/);
});

test('native workspace restores only the same target and keeps draft and scroll', () => {
  const data = new Map();
  const localStorage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  const original = setup({ packagedShell: true, scope: 'target-a', localStorage });
  original.run("state.selected='a'; $('prompt').value='draft'; $('conversation').scrollHeight=1000; $('conversation').scrollTop=200; saveDeviceWorkspace()");
  const other = setup({ packagedShell: true, scope: 'target-b', localStorage });
  other.run("state.sessions=[{id:'a'}]");
  assert.equal(other.run('restoreDeviceWorkspace()'), null);
  const restarted = setup({ packagedShell: true, scope: 'target-a', localStorage });
  restarted.run("state.sessions=[{id:'a'}]");
  assert.equal(restarted.run('restoreDeviceWorkspace().scroll'), 200);
  assert.equal(restarted.run("state.drafts.get('a')"), 'draft');
});

test('native disconnect during submit reconciles the persisted receipt without reposting', async () => {
  const data = new Map();
  const localStorage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  const scope = 'same-target', id = 'test-operation-uuid';
  const original = setup({ packagedShell: true, scope, localStorage });
  original.context.crypto = { randomUUID: () => id, subtle: webcrypto.subtle };
  original.context.TextEncoder = TextEncoder;
  original.context.request = async path => { assert.equal(path, '/api/execution'); return { state:'authenticated', generation:'fixture-generation' }; };
  original.context.post = async (_path, _body, { operationId, executionId }) => {
    assert.equal(operationId, id); assert.equal(executionId, 'fixture-generation'); throw new Error('connection lost after admission');
  };
  original.run('state.operationReceipts=true; api.request=request; api.post=post');
  await assert.rejects(original.run("submitTrackedWrite('/api/sessions/a/prompt',{text:'private payload'},'a','prompt')"), /connection lost/);
  assert.doesNotMatch(data.get(`dsh.pendingWrites:${scope}`), /private payload/);
  await assert.rejects(original.run("submitTrackedWrite('/api/sessions/a/prompt',{text:'private payload'},'a','prompt')"), /同一条消息/);
  for (const [draft, expected] of [['private payload ', ''], ['new draft', 'new draft']]) {
  const restored = setup({ packagedShell: true, scope, localStorage: { ...localStorage, setItem() {} } });
  restored.context.crypto = webcrypto; restored.context.TextEncoder = TextEncoder;
  restored.context.draft = draft;
  restored.context.request = async path => { assert.equal(path, `/api/operations/${id}`); return { receipt: { state:'confirmed' } }; };
  restored.context.post = () => assert.fail('reconciliation must not resend the write');
  restored.run("state.operationReceipts=true; state.connected=true; state.selected='a'; $('prompt').value=draft; api.request=request; api.post=post");
  await restored.run('restorePendingWrites()');
  assert.match(restored.element('feedback').textContent, /发送消息已确认/);
  assert.equal(restored.element('prompt').value, expected);
  assert.equal(restored.run('pendingWrites.size'), 0);
  }
});

test('newest history wins and stale failures are ignored', async () => {
  const { context, element, run } = setup();
  const requests = [];
  context.getHistory = () => { const item = deferred(); requests.push(item); return item.promise; };
  run("state.selected = 'a'; api.history = getHistory");
  const older = run('loadHistory()');
  const newer = run('loadHistory()');
  requests[1].resolve(message('new'));
  assert.equal(await newer, true);
  requests[0].resolve(message('old'));
  assert.equal(await older, false);
  assert.equal(element('conversation').children[0].children[1].children[1].textContent, 'new');
  const stale = run('loadHistory()');
  const latest = run('loadHistory()');
  requests[2].reject(new Error('old failure'));
  assert.equal(await stale, false);
  requests[3].resolve(message('latest'));
  assert.equal(await latest, true);
});

test('drafts follow sessions and a completed send does not erase another draft', async () => {
  const { context, element, run } = setup();
  const send = deferred();
  context.send = () => send.promise;
  run("state.connected = true; state.sessions = [{id:'a'}, {id:'b'}]; api.history = async () => ({records: []}); api.write = send");
  await run("selectSession('a')");
  element('prompt').value = 'draft A';
  element('prompt').handlers.input({ target: element('prompt') });
  const submitting = element('composer').handlers.submit({ preventDefault() {} });
  await run("selectSession('b')");
  element('prompt').value = 'draft B';
  element('prompt').handlers.input({ target: element('prompt') });
  send.resolve({ accepted: true });
  await submitting;
  assert.equal(element('prompt').value, 'draft B');
  await run("selectSession('a')");
  assert.equal(element('prompt').value, '');
  await run("selectSession('b')");
  assert.equal(element('prompt').value, 'draft B');
});

function allText(el) { return [el.textContent, ...el.children.map(allText)].join(' '); }

test('model and effort options are sorted and reset on model change', async () => {
  const { context, element, run } = setup(); const paths = [];
  context.request = async path => { paths.push(path); return path === '/api/models' ? { groups: [{ id: 'provider', name: 'Provider', models: [{ id: 'reasoner', name: 'Reasoner', reasoning: { efforts: [{ id: 'high', name: 'High', description: 'More thinking' }, { id: 'low', name: 'Low' }], defaultEffort: 'low' } }, { id: 'plain', name: 'Plain' }] }] } : { options: [] }; };
  run('api.request=request'); await run('loadOptions()');
  assert.deepEqual(paths, ['/api/models', '/api/permissions']);
  assert.equal(element('reasoning-select').disabled, true);
  element('model-select').value = '1'; element('model-select').handlers.change();
  assert.equal(element('reasoning-select').disabled, false);
  assert.deepEqual(element('reasoning-select').children.map(item => item.value), ['', 'low', 'high']);
  assert.match(element('reasoning-select').children[0].textContent, /Low/);
  element('reasoning-select').value = 'high'; element('reasoning-select').handlers.change();
  assert.equal(element('reasoning-description').textContent, 'More thinking');
  assert.deepEqual(element('model-select').children.slice(1).map(item => item.textContent), ['Provider / Plain', 'Provider / Reasoner']);
  element('model-select').value = '0'; element('model-select').handlers.change();
  assert.equal(element('reasoning-select').value, ''); assert.equal(element('reasoning-select').disabled, true);
});

test('session bubble edits the current model effort and permission in the same modal', async () => {
  const { context, element, run } = setup();
  const calls = [];
  context.request = async path => path === '/api/models' ? { groups: [{ id: 'iottepagpt', models: [{ id: 'gpt-6.1-terra', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }] } }] }] } : { options: [{ value: 'workspace-write', name: 'Workspace' }, { value: 'read-only', name: 'Read only' }] };
  context.post = async (path, body) => { calls.push({ path, body }); return { selected: body }; };
  context.history = async () => ({ projections: { asOfSeq: 4, values: { modelSelection: { next: calls.at(-1).body } } } });
  run("state.connected=true; state.selected='chat'; state.projectionValues={modelSelection:{next:{provider:'iottepagpt',model:'gpt-6.1-terra',reasoningEffort:'medium'}}}; api.request=request; api.post=post; api.history=history; loadSessions=async()=>{}; loadHistory=async()=>{}; state.navigationPending=true; updateControls()");
  assert.equal(element('session-summary').disabled, false);
  const opening = element('session-summary').handlers.click();
  assert.equal(element('session-info').open, true);
  assert.equal(element('session-summary').getAttribute('aria-expanded'), 'true');
  const cancel = { preventDefault() { this.prevented = true; } };
  element('session-info').handlers.cancel(cancel);
  assert.equal(cancel.prevented, true);
  assert.equal(element('session-info').open, false);
  await opening;
  await element('session-summary').handlers.click();
  assert.equal(element('session-info').open, true);
  assert.notEqual(element('session-dialog').open, true);
  assert.deepEqual(element('permission-select').children.slice(1).map(item => item.textContent), ['Read only', 'Workspace']);
  assert.equal(element('model-select').value, '0');
  assert.equal(element('reasoning-select').value, 'medium');
  element('reasoning-select').value = 'high';
  await element('session-settings-form').handlers.submit({ preventDefault() {} });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ path: '/api/sessions/chat/model', body: { provider: 'iottepagpt', model: 'gpt-6.1-terra', reasoningEffort: 'high' } }]);
  assert.equal(element('session-summary-effort').textContent, 'high');
  calls.length = 0;
  await element('session-summary').handlers.click();
  element('permission-select').value = '0';
  element('permission-select').handlers.change();
  element('permission-confirm').checked = true;
  await element('session-settings-form').handlers.submit({ preventDefault() {} });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ path: '/api/sessions/chat/permission', body: { value: 'read-only' } }]);
  run("state.selected='pi:chat'; updateControls()");
  await element('session-summary').handlers.click();
  assert.equal(element('session-settings-form').hidden, true);
  assert.equal(element('session-info-values').hidden, false);
});

test('model settings send only an actual selectable reasoning effort', async () => {
  for (const value of ['high', 'invented', '']) {
    const { context, element, run } = setup(); const calls = [];
    context.post = async (path, body) => { calls.push({ path, body }); return { selected: body }; };
    context.history = async () => ({ projections: { asOfSeq: 4, values: { modelSelection: { next: calls.at(-1).body } } } });
    run("state.connected=true; state.selected='a'; state.sessionSettings={id:'a'}; state.models=[{provider:'p',model:'m',reasoning:{efforts:[{id:'high',name:'High'}]}}]; api.post=post; api.history=history; loadHistory=async()=>{}");
    element('model-select').value = '0'; element('reasoning-select').value = value;
    await element('session-settings-form').handlers.submit({ preventDefault() {} });
    assert.equal(calls.length, 1);
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body)), { provider: 'p', model: 'm', ...(value === 'high' ? { reasoningEffort: 'high' } : {}) });
  }
});

test('model selection rereads DSH with live replay intact and reports a mismatched projection', async () => {
  for (const actual of ['new-model', 'old-model']) {
    const { context, element, run } = setup();
    const target = { provider: 'p', model: 'new-model' };
    let reads = 0;
    context.post = async path => { assert.equal(path, '/api/sessions/a/model'); return { selected: target }; };
    context.history = async id => {
      assert.equal(id, 'a'); reads++;
      return { projections: { asOfSeq: 20, values: { modelSelection: { next: { provider: 'p', model: actual } } } } };
    };
    run("state.connected=true; state.selected='a'; state.sessionSettings={id:'a'}; state.models=[{provider:'p',model:'new-model'}]; state.streamReplay=true; state.cursor=19; state.feed={}; api.post=post; api.history=history; $('session-info').open=true");
    element('model-select').value = '0';
    await element('session-settings-form').handlers.submit({ preventDefault() {} });
    assert.equal(reads, 1);
    assert.equal(element('session-summary-model').textContent, actual);
    assert.equal(run('state.cursor'), 19);
    assert.equal(run('Boolean(state.feed)'), true);
    assert.equal(element('session-info').open, actual === 'old-model');
    if (actual === 'old-model') assert.match(element('session-settings-error').textContent, /未确认/);
  }
});

test('session summary displays actual next and last used model selection projections', () => {
  const { element, run } = setup();
  run("updateSessionDetails({projections:{values:{modelSelection:{next:{provider:'next-provider',model:'next-model',reasoningEffort:'high'},lastUsed:{provider:'last-provider',model:'last-model',reasoningEffort:'low'}}}}})");
  assert.equal(element('session-summary-model').textContent, 'next-model');
  assert.equal(element('session-summary-effort').textContent, 'high');
  run("updateSessionDetails({projections:{values:{modelSelection:{next:null,lastUsed:{provider:'p',model:'m'}}}}})");
  assert.equal(element('session-summary-model').textContent, 'm');
  assert.equal(element('session-info-effort').textContent, '未指定（使用模型配置）');
  run("updateSessionDetails({projections:{values:{modelSelection:{next:null,lastUsed:null}}}})");
  assert.equal(element('session-summary-effort').textContent, '–');
});

test('workspace choice and explicit directory are mutually exclusive', () => {
  const { element } = setup();
  element('session-cwd').value = 'C:\\project'; element('session-cwd').handlers.input();
  assert.equal(element('workspace-select').disabled, true);
  element('session-cwd').value = ''; element('session-cwd').handlers.input();
  assert.equal(element('workspace-select').disabled, false);
  element('workspace-select').value = 'workspace-a'; element('workspace-select').handlers.change();
  assert.equal(element('session-cwd').value, ''); assert.equal(element('session-cwd').disabled, true);
  element('workspace-select').value = ''; element('workspace-select').handlers.change();
  assert.equal(element('session-cwd').disabled, false);
});

test('create dialog loads actual workspace baseline and preset roster, excluding broken presets', async () => {
  const { context, element, run } = setup(); const paths = [];
  context.request = async path => { paths.push(path); return path === '/api/workspaces' ? { items: [{ workspaceId: 'space-1', title: 'Project', path: 'C:/project' }], archivedSessionIds: [], pinnedSessionIds: [] } : { presets: [{ id: 'builder', name: 'Builder', isDefault: true, description: 'Build things' }, { id: 'broken', name: 'Broken', broken: { message: 'Missing plugin' } }] }; };
  run('state.connected=true; api.request=request'); await run("openSessionDialog('create')");
  assert.deepEqual(paths, ['/api/workspaces', '/api/agent-presets']);
  assert.equal(element('create-fields').hidden, false); assert.notEqual(element('session-info').open, true);
  assert.deepEqual(element('workspace-select').children.map(item => item.value), ['', 'space-1']);
  assert.match(element('workspace-select').children[1].textContent, /Project.*C:\/project/);
  assert.deepEqual(element('agent-preset-select').children.map(item => item.value), ['', 'builder']);
  assert.equal(element('save-session').disabled, false); assert.equal(element('workspace-select').value, '');
});

test('catalog failure leaves bare create available and late catalogs cannot alter another dialog', async () => {
  const { context, element, run } = setup();
  context.request = async () => { throw new Error('offline'); };
  run('state.connected=true; api.request=request'); await run("openSessionDialog('create')");
  assert.equal(element('save-session').disabled, false); assert.match(element('dialog-error').textContent, /默认值/);
  const pending = deferred(); context.request = () => pending.promise; run('api.request=request');
  const opening = run("openSessionDialog('create')");
  run("closeDialog(); openSessionDialog('rename')");
  pending.resolve({ items: [{ workspaceId: 'late' }], presets: [{ id: 'late' }] }); await opening;
  assert.equal(run('state.dialog.mode'), 'rename'); assert.equal(element('dialog-title').textContent, '重命名会话');
  assert.equal(element('workspace-select').children.length, 1);
});

test('create sends the selected workspace or trimmed cwd and agent preset', async () => {
  for (const workspace of [true, false]) {
    const { context, element, run } = setup(); const calls = [];
    context.post = async (path, body) => { calls.push({ path, body }); return {}; };
    run("state.dialog={mode:'create'}; api.post=post; api.sessions=async()=>({items:[]})");
    element('workspace-select').value = workspace ? 'space-id' : '';
    element('session-cwd').value = workspace ? '' : '  C:\\project  ';
    element('agent-preset-select').value = 'preset-id';
    await element('session-form').handlers.submit({ preventDefault() {} });
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body)), { ...(workspace ? { workspaceId: 'space-id' } : { cwd: 'C:\\project' }), agentPreset: 'preset-id' });
  }
  const { context, element, run } = setup(); let calls = 0;
  context.post = async () => { calls++; }; run("state.dialog={mode:'create'}; api.post=post");
  element('workspace-select').value = 'space-id'; element('session-cwd').value = 'directory';
  await element('session-form').handlers.submit({ preventDefault() {} });
  assert.equal(calls, 0); assert.match(element('dialog-error').textContent, /不能同时/);
});

test('left swipes open the dashboard and then restore the other engine’s previous chat', async () => {
  const { element, run, begin, move, end, setClock } = sideGestureSetup();
  run(`state.connected=true; state.piEnabled=true;
    state.sessions=[{id:'dsh-1'},{id:'dsh-2'},{id:'pi:one'}];
    loadHistory=async()=>false;
    openEnginePicker(true);`);
  assert.equal(element('engine-picker').hidden, false);
  assert.equal(element('console-app').hidden, true);
  assert.equal(element('cancel-engine-picker').hidden, true);
  await element('choose-dsh').handlers.click();
  assert.equal(element('engine-picker').hidden, true);
  assert.equal(element('console-app').hidden, false);
  assert.equal(run('state.engine'), 'dsh');
  await run("selectSession('dsh-2')");
  assert.equal(run('recentSessions().every(item=>sessionEngine(sessionId(item))===\'dsh\')'), true);
  begin(); move(-120); end(-120);
  assert.equal(run('state.engine'), 'dsh');
  assert.equal(run('state.usageOpen'), true);
  setClock(5000);
  begin('usage-panel'); move(-120, 0, 5200); end(-120);
  assert.equal(run('state.usageOpen'), false);
  assert.equal(run('state.engine'), 'pi');
  assert.equal(run('state.selected'), 'pi:one');
  begin(); end(-120);
  assert.equal(run('state.usageOpen'), true);
  begin('usage-panel'); end(-120);
  assert.equal(run('state.selected'), 'dsh-2');
  run('state.piEnabled=false');
  begin(); end(-120);
  assert.equal(run('state.usageOpen'), true);
  begin('usage-panel'); end(-120);
  assert.equal(run('state.usageOpen'), false);
  assert.equal(run('state.selected'), 'dsh-2');
});

test('new session inherits pi and submits its chosen directory', async () => {
  const { context, element, run } = setup();
  const calls = [];
  context.post = async (path, body) => { calls.push({ path, body }); return {}; };
  run("state.connected=true; state.piEnabled=true; state.engine='pi'; loadSessions=async()=>{}; api.post=post");
  await run("openSessionDialog('create')");
  assert.equal(element('create-workspace-field').hidden, true);
  assert.equal(element('create-agent-field').hidden, true);
  element('session-cwd').value = '  C:\\project  ';
  await element('session-form').handlers.submit({ preventDefault() {} });
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ path: '/api/sessions', body: { engine: 'pi', cwd: 'C:\\project' } }]);
});

test('bare create retains DSH defaults and guards duplicate submission', async () => {
  const { context, element, run } = setup(); const calls = [], pending = deferred();
  context.post = (path, body) => { calls.push({ path, body }); return pending.promise; };
  run("state.dialog={mode:'create'}; api.post=post; api.sessions=async()=>({items:[]})");
  const first = element('session-form').handlers.submit({ preventDefault() {} });
  await element('session-form').handlers.submit({ preventDefault() {} });
  assert.equal(calls.length, 1); assert.equal(calls[0].path, '/api/sessions');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body)), {});
  pending.resolve({}); await first;
});

test('permission preset requires fresh human confirmation and reports semantic failure', async () => {
  const { context, element, run } = setup(); const calls = [];
  context.post = async (path, body) => { calls.push({ path, body }); return { result: { kind: 'error', text: 'Permission denied by DSH' } }; };
  run("state.connected=true; state.selected='a'; state.sessionSettings={id:'a'}; state.permissions = [{value:'danger-full-access',name:'Full access'}]; api.post = post");
  element('model-select').value = ''; element('permission-select').value = '0'; element('permission-confirm').checked = false;
  await element('session-settings-form').handlers.submit({ preventDefault() {} });
  assert.equal(calls.length, 0); assert.match(element('session-settings-error').textContent, /确认应用/);
  element('permission-confirm').checked = true;
  await element('session-settings-form').handlers.submit({ preventDefault() {} });
  assert.equal(calls.length, 1); assert.equal(calls[0].body.value, 'danger-full-access');
  assert.match(element('session-settings-error').textContent, /Permission denied/);
  run('permissionChanged()'); assert.equal(element('permission-confirm').checked, false);
});

test('approval cards only submit explicit once or reject decisions using transport event id', async () => {
  const { context, element, run } = setup(); const calls = [];
  context.post = async (path, body) => { calls.push({ path, body }); return {}; };
  run("api.post = post; renderInteractions([{eventId:'transport/1',agentId:'a',event:'approval/request',request:{id:'audit',displayReason:{en:'Run command'},reason:'fallback'}}])");
  const card = element('interactions').children[0]; assert.match(allText(card), /Run command/); assert.equal(calls.length, 0);
  assert.equal(card.children[0].textContent, '会话：未命名会话');
  run("state.sessions = [{id:'a',title:'远程控制台调试'}]; refreshInteractionSources()");
  assert.equal(element('interactions').children[0], card);
  assert.equal(card.children[0].textContent, '会话：远程控制台调试');
  await card.children.at(-1).children[0].handlers.click();
  assert.equal(calls[0].path, '/api/interactions/transport%2F1'); assert.equal(calls[0].body.decision, 'allowed-once');
  run("renderInteractions([{eventId:'two',agentId:'a',event:'approval/request',request:{}}])");
  await element('interactions').children[0].children.at(-1).children[1].handlers.click();
  assert.equal(calls[1].body.decision, 'rejected');
  await run("resolveInteraction({eventId:'three'},'allowed-always',document.getElementById('interactions'))");
  assert.equal(calls.length, 2);
});

test('interactions heartbeat stops when hidden and releases UI ownership', async () => {
  const { context, document, documentHandlers, run } = setup(); const calls = [];
  context.request = async path => { calls.push(path); return { pending: [] }; };
  context.post = async (path, body) => { calls.push([path, body.active]); return {}; };
  run("state.connected = true; state.csrf = 'csrf'; api.request = request; api.post = post");
  await run('loadInteractions()'); assert.equal(calls[0], '/api/interactions');
  document.hidden = true; documentHandlers.visibilitychange(); await run('loadInteractions()');
  assert.deepEqual(calls[1], ['/api/interactions/heartbeat', false]); assert.equal(calls.length, 2);
});

test('interaction heartbeat continues while history request is still pending', async () => {
  const { context, run } = setup(); let heartbeatCount = 0;
  context.request = async path => { if (path === '/api/interactions') heartbeatCount++; return { pending: [] }; };
  run("state.connected=true; state.selected='a'; api.request=request; api.history=()=>new Promise(()=>{})");
  run('poll()'); await run('loadInteractions()'); await run('poll()');
  assert.equal(heartbeatCount, 2);
});

test('session selection reads global approvals before blocked history without deciding them', async () => {
  const env = setup(), history = deferred(), approvals = deferred(), paths = [], posts = [];
  env.context.request = path => { paths.push(path); return approvals.promise; };
  env.context.history = () => history.promise;
  env.context.post = async (...args) => { posts.push(args); };
  env.run("state.connected=true; state.sessions=[{id:'a'},{id:'b'}]; api.request=request; api.history=history; api.post=post");
  const selection = env.run("selectSession('a')");
  assert.deepEqual(paths, ['/api/interactions']);
  approvals.resolve({ pending: [
    { eventId: 'transport/a', agentId: 'a', event: 'approval/request', request: { description: 'Selected approval' } },
    { eventId: 'transport/b', agentId: 'b', event: 'approval/request', request: { description: 'Other approval' } }
  ] });
  await env.run('loadInteractions()');
  assert.equal(env.element('interactions').hidden, false);
  assert.equal(env.element('interactions').children.length, 2);
  assert.match(allText(env.element('interactions')), /Selected approval/);
  assert.match(allText(env.element('interactions')), /Other approval/);
  assert.match(allText(env.element('conversation')), /正在加载会话/);
  assert.deepEqual(posts, []);
  history.resolve(message('loaded')); await selection;
  assert.equal(env.element('interactions').children.length, 2);
});

test('connect establishes approval ownership before session list opens the upstream event peer', async () => {
  const env = setup(), ownership = deferred(), paths = []; let owns = false;
  env.context.request = path => {
    paths.push(path);
    if (path === '/api/interactions') return ownership.promise.then(() => { owns = true; return { pending: [{ eventId: 'replayed', agentId: 'a', event: 'approval/request', request: { description: 'Replayed approval' } }] }; });
    return Promise.resolve({});
  };
  env.context.sessions = async () => {
    assert.equal(owns, true, 'session list must not open an event peer before ownership is active');
    return { items: [{ id: 'a' }] };
  };
  env.run("api.bootstrap=async()=>({csrfToken:'csrf'}); api.sessions=sessions; api.request=request; api.history=async()=>({records:[]})");
  const connection = env.run('connect()');
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.ok(paths.includes('/api/interactions'));
  ownership.resolve(); await connection;
  assert.match(allText(env.element('interactions')), /Replayed approval/);
});

test('connect reads approvals before blocked history', async () => {
  const env = setup(), history = deferred(); let reads = 0;
  env.context.request = async path => { if (path === '/api/interactions') reads++; return { pending: [{ eventId: 'a', agentId: 'a', event: 'approval/request', request: {} }] }; };
  env.context.history = () => history.promise;
  env.run("api.bootstrap=async()=>({csrfToken:'csrf'}); api.sessions=async()=>({items:[{id:'a'}]}); api.request=request; api.history=history");
  const connection = env.run('connect()');
  for (let i = 0; i < 10; i++) await Promise.resolve();
  assert.equal(reads, 1);
  assert.equal(env.element('interactions').children.length, 1);
  history.resolve(message('loaded')); await connection;
});

test('slow approval read survives repeated polls and session selection without losing cards', async () => {
  const env = setup(), pending = deferred(); const signals = []; let reads = 0;
  env.context.request = (path, options) => { if (path === '/api/interactions') { reads++; signals.push(options.signal); return pending.promise; } return Promise.resolve({}); };
  env.run("state.connected=true; state.feedHealthy=true; state.sessionsBusy=true; state.selected='a'; api.request=request; api.history=async()=>({records:[]}); renderInteractions([{eventId:'kept',agentId:'a',event:'approval/request',request:{description:'Keep visible'}}])");
  const first = env.run('poll()'), second = env.run('poll()');
  await env.run("selectSession('b')");
  assert.equal(reads, 1);
  assert.equal(signals[0].aborted, false);
  assert.match(allText(env.element('interactions')), /Keep visible/);
  pending.resolve({ pending: [{ eventId: 'fresh', agentId: 'b', event: 'approval/request', request: { description: 'Fresh approval' } }] });
  await Promise.all([first, second]);
  assert.match(allText(env.element('interactions')), /Fresh approval/);
  await env.run('loadInteractions()'); assert.equal(reads, 2);
});

test('hidden approval read cannot erase newer cards after visibility resumes', async () => {
  for (const fail of [false, true]) {
    const env = setup(), stale = deferred(); let reads = 0;
    env.context.request = path => path === '/api/interactions' && ++reads === 1 ? stale.promise : Promise.resolve({ pending: [{ eventId: 'fresh', agentId: 'a', event: 'approval/request', request: { description: 'Fresh approval' } }] });
    env.context.post = async () => ({});
    env.run("state.connected=true; state.csrf='csrf'; state.feedHealthy=true; state.sessionsBusy=true; api.request=request; api.post=post");
    const old = env.run('loadInteractions()');
    env.document.hidden = true; env.documentHandlers.visibilitychange();
    env.document.hidden = false; env.documentHandlers.visibilitychange();
    await env.run('loadInteractions()');
    assert.equal(reads, 2);
    if (fail) stale.reject(new Error('stale error')); else stale.resolve({ pending: [] });
    assert.equal(await old, false);
    assert.match(allText(env.element('interactions')), /Fresh approval/);
    assert.doesNotMatch(allText(env.element('feedback')), /stale error/);
  }
});

test('approval read timeout releases single flight and ignores late empty responses', async () => {
  const env = setup(), stale = deferred(); const signals = []; let reads = 0;
  env.context.request = (path, options) => { reads++; signals.push(options.signal); return reads === 1 ? stale.promise : Promise.resolve({ pending: [{ eventId: 'fresh', agentId: 'a', event: 'approval/request', request: { description: 'Fresh approval' } }] }); };
  env.run('state.connected=true; api.request=request');
  const old = env.run('loadInteractions()');
  const timeout = [...env.timers.values()].find(timer => timer.delay === 10000);
  assert.ok(timeout, 'approval read has a deadline below the 15 second ownership lease');
  timeout.fn(); assert.equal(await old, false);
  assert.equal(signals[0].aborted, true);
  await env.run('loadInteractions()');
  stale.resolve({ pending: [] }); await Promise.resolve();
  assert.match(allText(env.element('interactions')), /Fresh approval/);
  assert.equal(reads, 2);
});

test('history pagination retains latest records and ignores pages from previous sessions', async () => {
  const { context, element, run } = setup(); const pending = deferred(); const paths = [];
  context.request = path => { paths.push(path); return pending.promise; };
  run("state.selected='a'; state.connected=true; state.cursor=99; state.records=[{seq:20,type:'event',event:{type:'user/message',data:{content:'latest'}}}]; api.request=request");
  const loading = run('loadOlder()');
  assert.match(paths[0], /throughSeq=99/); assert.match(paths[0], /beforeSeq=20/);
  pending.resolve({ records: [{ seq: 10, type: 'event', event: { type: 'user/message', data: { content: 'older' } } }], hasMore: false }); await loading;
  assert.match(allText(element('conversation')), /older/); assert.match(allText(element('conversation')), /latest/);
  const stale = deferred(); context.request = () => stale.promise; run('api.request=request');
  const oldRequest = run('loadOlder()'); run("state.selected='b'; state.generation++; state.older=[]");
  stale.resolve({ records: [{ seq: 1 }], hasMore: true }); await oldRequest;
  assert.equal(run('state.older.length'), 0);
});

test('question drafts survive unchanged projections and answers use the question call id', async () => {
  const { context, element, run } = setup(); const calls = [];
  context.post = async (path, body) => { calls.push({ path, body }); return { accepted: true }; };
  run("api.post=post; state.selected='a'; renderQuestions([{callId:'call/1',state:'open',questions:[{id:'q',question:'Choose',options:[{label:'Yes'}]}]}],'a')");
  const card = element('questions').children[0]; const field = card.children[1]; field.children[1].children[0].checked = true; field.children[2].value = 'extra';
  run("renderQuestions([{callId:'call/1',state:'open',questions:[{id:'q',question:'Choose',options:[{label:'Yes'}]}]}],'a')");
  assert.equal(element('questions').children[0], card);
  await card.children.at(-1).handlers.click(); assert.equal(calls[0].path, '/api/sessions/a/questions/call%2F1');
  assert.equal(calls[0].body.answers[0].selected[0], 'Yes'); assert.equal(calls[0].body.answers[0].custom, 'extra');
});

test('cancellation remains available during prompt submission and edited draft is retained', async () => {
  const { context, element, run } = setup(); const pending = deferred(); const calls = [];
  context.write = (id, action) => { calls.push(action); return action === 'prompt' ? pending.promise : Promise.resolve({ accepted: true }); };
  run("state.connected=true; state.selected='a'; api.write=write; api.history=async()=>({records:[]}); updateControls()");
  element('prompt').value = 'first'; element('prompt').handlers.input({ target: element('prompt') });
  const sending = element('composer').handlers.submit({ preventDefault() {} }); assert.equal(element('stop').disabled, false);
  element('prompt').value = 'next draft'; element('prompt').handlers.input({ target: element('prompt') });
  await element('stop').handlers.click(); pending.resolve({ accepted: true }); await sending;
  assert.deepEqual(calls, ['prompt', 'cancel']); assert.equal(element('prompt').value, 'next draft');
});

const durable = (seq, text, type = 'user/message', extra = {}) => ({ type: 'event', event: { type, seq, time: 1, data: type === 'assistant/message' ? { message: { content: [{ type: 'text', text }] }, ...extra } : { content: text, ...extra } } });
const snapshot = (cursor = 1, records = [durable(1, 'initial')], assistantStream = { revision: 0 }) => ({ type: 'snapshot', header: { sessionId: 'a' }, cursor, records, hasMore: true, projections: { asOfSeq: cursor, values: {} }, assistantStream });
function startFeed(env) { env.run("state.selected='a'; state.connected=true; openFeed()"); return env.sources.at(-1); }
function stream(source, frame) { source.emit('frame', { type: 'assistant-stream', frame }); }

test('healthy SSE appends durable records, preserves older pages, and keeps approvals independent', async () => {
  const env = setup(); let histories = 0, approvals = 0;
  env.context.history = async () => { histories++; return snapshot(); };
  env.context.request = async path => { if (path === '/api/workspaces') return { items: [], pinnedSessionIds: [], archivedSessionIds: [] }; if (path === '/api/interactions') approvals++; return { pending: [] }; };
  env.run("api.history=history; api.request=request; api.sessions=async()=>({items:[]}); state.older=[{type:'event',event:{type:'user/message',seq:0,data:{content:'older'}}}]");
  const source = startFeed(env); assert.equal(source.url, '/api/sessions/a/events');
  source.emit('frame', snapshot()); source.emit('frame', durable(2, 'new')); source.emit('frame', durable(2, 'duplicate'));
  await env.run('poll()'); await env.run('poll()');
  assert.equal(histories, 0); assert.equal(approvals, 2);
  assert.equal(env.run('state.cursor'), 2); assert.equal(env.run('state.records.length'), 2);
  assert.match(allText(env.element('conversation')), /older.*initial.*new/);
  assert.doesNotMatch(allText(env.element('conversation')), /duplicate/);
});

test('live chunks and compact reconnect baseline render text safely and settle without duplication', () => {
  const env = setup(); const source = startFeed(env);
  source.emit('frame', snapshot(1, [durable(1, 'initial')], { revision: 5, activeAttempt: { attemptId: 'try', startedAfterSeq: 1, turn: 1, step: 1, nextIndex: 3, stream: [
    { type: 'text-chunks', time0: 1, index: 0, dt: [0], texts: ['<hello>'] },
    { type: 'reasoning-chunks', time0: 1, index: 1, dt: [0], texts: ['secret baseline'] },
    { type: 'chunk', time: 1, chunk: { type: 'block-end', index: 0, block: { type: 'text', text: '<hello>' } } }
  ] } }));
  stream(source, { type: 'chunk', revision: 6, attemptId: 'try', index: 3, chunk: { type: 'reasoning-delta', index: 1, text: 'secret delta' } });
  stream(source, { type: 'chunk', revision: 7, attemptId: 'try', index: 4, chunk: { type: 'text-delta', index: 0, text: ' world' } });
  assert.match(allText(env.element('conversation')), /<hello> world/);
  const live = env.element('conversation');
  const liveRow = live.children.find(row => row.className === 'message assistant live-message');
  const liveReasoning = liveRow.children[1].children.find(part => part.className === 'reasoning-detail');
  assert.ok(liveReasoning, '流式思考必须出现，否则推理模型在等答案时会长时间空白');
  assert.equal(liveReasoning.open, undefined, '流式思考默认折叠');
  assert.equal(liveReasoning.children[1].children[0].textContent, 'secret baselinesecret delta');
  source.emit('frame', durable(2, '<hello> world', 'assistant/message', { turn: 1, step: 1 }));
  stream(source, { type: 'end', revision: 8, attemptId: 'try', index: 5, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 2 } });
  assert.equal(allText(env.element('conversation')).split('<hello> world').length - 1, 1);
  assert.equal(env.run('state.live'), null); assert.equal(source.closed, false);
});

test('reasoning never leaks into message text, queue editing or copy', () => {
  const env = setup();
  const content = [{ type: 'reasoning', text: 'secret thoughts' }, { type: 'text', text: 'answer' }];
  assert.equal(env.run(`contentText(${JSON.stringify(content)})`), 'answer');
  assert.equal(env.run(`recordText({type:'event',event:{type:'assistant/message',data:{message:{content:${JSON.stringify(content)}}}}})`), 'answer');
});

test('reasoning that arrives before any answer text creates one live row and clears when abandoned', () => {
  const env = setup(); const source = startFeed(env);
  env.run('window.requestAnimationFrame=()=>{}');
  const paint = () => env.run('cancelStreamRender();renderLiveHistory()');
  source.emit('frame', snapshot(1, [durable(1, 'ask')], { revision: 0 }));
  stream(source, { type: 'start', attemptId: 'try', revision: 1, startedAfterSeq: 1, turn: 1, step: 1 });
  stream(source, { type: 'chunk', attemptId: 'try', revision: 2, index: 0, chunk: { type: 'reasoning-delta', index: 0, text: 'thinking' } });
  stream(source, { type: 'chunk', attemptId: 'try', revision: 3, index: 1, chunk: { type: 'reasoning-delta', index: 0, text: ' more' } });
  paint();
  const rows = () => env.element('conversation').children.filter(row => row.className === 'message assistant live-message');
  assert.equal(rows().length, 1, '推理模型在出答案前不能长时间空白');
  const card = rows()[0].children[1].children.find(part => part.className === 'reasoning-detail');
  assert.equal(card.children[1].children[0].textContent, 'thinking more');
  assert.equal(card.open, undefined, '思考过程默认必须折叠');
  // 用户展开后，后续 token 不得把它打回折叠（原地更新或重建都靠 data-key 保留 open）。
  card.open = true;
  stream(source, { type: 'chunk', attemptId: 'try', revision: 4, index: 2, chunk: { type: 'reasoning-delta', index: 0, text: ' again' } });
  paint();
  const after = rows()[0].children[1].children.find(part => part.className === 'reasoning-detail');
  assert.equal(after, card);
  assert.equal(after.dataset.key, 'live:reasoning');
  assert.equal(after.open, true, '流入新 token 时必须保留已展开状态');
  assert.equal(after.children[1].children[0].textContent, 'thinking more again');
  assert.equal(rows().length, 1, '思考 token 不得复制出第二行');
  stream(source, { type: 'chunk', attemptId: 'try', revision: 5, index: 3, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'final thinking' } } });
  paint();
  assert.equal(rows()[0].children[1].children.find(part => part.className === 'reasoning-detail').children[1].children[0].textContent, 'final thinking');
  assert.equal(rows().length, 1);
  assert.equal(env.run('state.live.blocks.size'), 0, '思考不得混入正文 blocks');
  stream(source, { type: 'end', attemptId: 'try', revision: 6, index: 4, outcome: { kind: 'abandoned' } });
  assert.equal(source.closed, false);
  assert.equal(rows().length, 0);
});


test('stream failure falls back to one history poll, then opens a fresh feed without replaying writes', async () => {
  const env = setup(); let histories = 0, writes = 0;
  env.context.history = async () => { histories++; return snapshot(); };
  env.context.write = async () => { writes++; return { accepted: true }; };
  env.run("api.history=history; api.write=write; api.request=async()=>({pending:[]})");
  const source = startFeed(env); source.emit('frame', snapshot());
  env.element('prompt').value = 'send once';
  await env.element('composer').handlers.submit({ preventDefault() {} });
  assert.equal(writes, 1); assert.equal(histories, 0); assert.equal(env.element('prompt').value, '');
  source.emit('failure', { error: { code: 'upstream', message: 'lost' } });
  assert.equal(source.closed, true); assert.equal(env.run('state.connected'), true);
  await env.run('poll()'); assert.equal(histories, 1); assert.equal(env.sources.length, 2); assert.equal(writes, 1);
  env.sources[1].emit('frame', snapshot(2, [durable(2, 'fresh')]));
  source.emit('frame', durable(3, 'stale')); assert.doesNotMatch(allText(env.element('conversation')), /stale/);
});

test('visibility and session generation close streams and ignore late snapshots and events', async () => {
  const env = setup(); const histories = [];
  env.context.history = () => { const request = deferred(); histories.push(request); return request.promise; };
  env.run("api.history=history; api.request=async()=>({pending:[]})");
  const source = startFeed(env); source.emit('frame', snapshot());
  env.document.hidden = true; env.documentHandlers.visibilitychange();
  assert.equal(source.closed, true); source.emit('frame', durable(2, 'hidden stale'));
  env.document.hidden = false; env.documentHandlers.visibilitychange();
  assert.equal(histories.length, 1); histories[0].resolve(snapshot(2, [durable(2, 'visible fresh')]));
  await new Promise(resolve => setImmediate(resolve));
  const visibleSource = env.sources.at(-1); visibleSource.emit('frame', snapshot(2, [durable(2, 'visible fresh')]));
  const changing = env.run("selectSession('b')"); assert.equal(visibleSource.closed, true);
  visibleSource.emit('frame', snapshot(3, [durable(3, 'wrong session')]));
  histories[1].resolve(snapshot(1, [durable(1, 'session B')])); await changing;
  assert.match(allText(env.element('conversation')), /session B/); assert.doesNotMatch(allText(env.element('conversation')), /wrong session|hidden stale/);
  env.run("status(false, 'offline')"); assert.equal(env.sources.at(-1).closed, true);
});

test('revision, chunk index, and durable cursor gaps force a new baseline', () => {
  for (const invalid of ['revision', 'index', 'cursor']) {
    const env = setup(); const source = startFeed(env); source.emit('frame', snapshot());
    stream(source, { type: 'start', attemptId: 'try', revision: 1, startedAfterSeq: 1, turn: 1, step: 1 });
    if (invalid === 'cursor') source.emit('frame', durable(3, 'gap'));
    else stream(source, { type: 'chunk', attemptId: 'try', revision: invalid === 'revision' ? 3 : 2, index: invalid === 'index' ? 1 : 0, chunk: { type: 'text-delta', index: 0, text: 'bad' } });
    assert.equal(source.closed, true, invalid); assert.equal(env.run('state.feedHealthy'), false); assert.doesNotMatch(allText(env.element('conversation')), /bad|gap/);
  }
});

test('slow fallback history is not repeatedly aborted and approvals continue each heartbeat', async () => {
  const env = setup(); const pending = deferred(); let histories = 0, approvals = 0;
  env.context.history = () => { histories++; return pending.promise; };
  env.context.request = async path => { if (path === '/api/workspaces') return { items: [], pinnedSessionIds: [], archivedSessionIds: [] }; if (path === '/api/interactions') approvals++; return { pending: [] }; };
  env.run("state.connected=true; state.selected='a'; api.history=history; api.request=request");
  const first = env.run('poll()'); await env.run('loadInteractions()'); await env.run('poll()'); await env.run('poll()');
  assert.equal(histories, 1); assert.equal(approvals, 3); assert.equal(env.run('state.historyAbort.signal.aborted'), false);
  pending.resolve(snapshot()); await first; assert.equal(env.sources.length, 1);
});

test('opening timeout and absent EventSource retain polling fallback', async () => {
  const env = setup(); let histories = 0;
  env.context.history = async () => { histories++; return snapshot(); };
  env.run("api.history=history; api.request=async()=>({pending:[]})");
  const stuck = startFeed(env); env.run('state.feedOpenedAt=Date.now()-11000');
  await env.run('poll()'); assert.equal(stuck.closed, true); assert.equal(histories, 1); assert.equal(env.sources.length, 2);
  env.run('closeFeed(); EventSource=undefined'); await env.run('poll()'); await env.run('poll()');
  assert.equal(histories, 3); assert.equal(env.sources.length, 2);
});

test('healthy feed refreshes sequenced projection hints without rolling back or losing question edits', async () => {
  const env = setup(); const source = startFeed(env);
  source.emit('frame', { ...snapshot(), projections: { asOfSeq: 5, values: { model: 'current', userQuestions: { active: [{ callId: 'q', state: 'open', questions: [{ id: 'q', question: 'Choose' }] }] } } } });
  const question = env.element('questions').children[0]; question.children[1].children.at(-1).value = 'draft answer';
  env.context.items = [{ sessionId: 'a', projections: { kind: 'sequenced', asOfSeq: 4, values: { model: 'stale' } } }];
  env.run('api.sessions=async()=>({items})'); await env.run('loadSessions()');
  assert.match(env.element('session-summary-model').textContent, /current/);
  env.context.items = [{ sessionId: 'a', projections: { kind: 'sequenced', asOfSeq: 6, values: { model: 'new model', inbox: { 'next-turn': [{ id: 'queued', text: 'queued prompt' }] } } } }];
  await env.run('loadSessions()');
  assert.match(env.element('session-summary-model').textContent, /new model/); assert.equal(env.element('queue-count').textContent, '1');
  assert.equal(env.element('questions').children[0], question); assert.equal(question.children[1].children.at(-1).value, 'draft answer');
});

function textSession(env) { env.run("state.connected=true; state.csrf='csrf'; state.selected='a'; api.history=async()=>({records:[]})"); }

test('composer sends trimmed text with the selected delivery mode and clears only after acceptance', async () => {
  const env = setup(); textSession(env); const pending = deferred(), calls = [];
  env.context.request = (path, options) => { calls.push({ path, body: JSON.parse(options.body) }); return pending.promise; };
  env.run('api.request=request'); env.element('prompt').value = '  hello  '; env.element('send-mode').value = 'steer';
  const sending = env.element('composer').handlers.submit({ preventDefault() {} });
  assert.deepEqual(calls, [{ path: '/api/sessions/a/prompt', body: { text: 'hello', mode: 'steer' } }]);
  assert.equal(env.element('prompt').value, '  hello  ');
  pending.resolve({ accepted: true }); await sending;
  assert.equal(env.element('prompt').value, '');
});

test('composer rejects blank text without a request', async () => {
  const env = setup(); textSession(env); let calls = 0;
  env.context.write = () => { calls++; }; env.run('api.write=write'); env.element('prompt').value = ' \n\t ';
  await env.element('composer').handlers.submit({ preventDefault() {} });
  assert.equal(calls, 0); assert.equal(env.run('state.loading'), false);
});

test('failed and unconfirmed submissions retain text drafts', async () => {
  for (const failure of [new Error('offline'), { accepted: false }]) {
    const env = setup(); textSession(env); env.element('prompt').value = 'keep text';
    env.context.request = async () => { if (failure instanceof Error) throw failure; return failure; }; env.run('api.request=request');
    await env.element('composer').handlers.submit({ preventDefault() {} });
    assert.equal(env.element('prompt').value, 'keep text'); assert.equal(env.run("state.drafts.get('a')"), 'keep text');
    assert.match(env.element('notice-text').textContent, /无法确认/);
  }
});

test('accepted send preserves text edited while awaiting acknowledgement', async () => {
  const env = setup(); textSession(env); const pending = deferred(); env.context.send = () => pending.promise; env.run('api.write=send');
  env.element('prompt').value = 'original'; const sending = env.element('composer').handlers.submit({ preventDefault() {} });
  env.element('prompt').value = 'edited'; env.element('prompt').handlers.input({ target: env.element('prompt') });
  pending.resolve({ accepted: true }); await sending; assert.equal(env.element('prompt').value, 'edited');
});

test('historical image content renders placeholders without creating image elements or requests', () => {
  const env = setup(); env.run("state.selected='session/one'");
  env.context.records = [{ type: 'event', event: { type: 'user/message', data: { content: [
    { type: 'image', attachment: { attachmentId: 'https://evil.test/a', mediaType: 'image/png' } },
    { type: 'image', url: 'https://evil.test/photo' }
  ] } } }];
  env.run('renderHistory(records,false)'); const body = env.element('conversation').children[0].children[1];
  assert.equal(body.children.filter(item => item.textContent === '[图片]').length, 2);
  assert.doesNotMatch(JSON.stringify(body), /evil|\"src\"|\"tagName\":\"img\"/);
});

test('text-only composer markup contains no upload controls or image machinery', async () => {
  const html = await readFile(new URL('../web/public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /type=["']file|image-input|attachment-preview|添加图片/);
  assert.doesNotMatch(source, /FileReader|imageDrafts|imageReads|IMAGE_TYPES|historyImagePath|readAsDataURL/);
  assert.match(html, /id="status-text" title="[^"]*HTTP[^"]*模型/);
});

test('latency uses a real no-store HTTP RTT, with single flight and a ten second cadence', async () => {
  const env = setup(), pending = deferred(), calls = [];
  env.context.request = (path, options) => { calls.push({ path, options }); return pending.promise; }; env.run('api.request=request');
  env.run('status(true)'); assert.equal(env.element('status-text').textContent, '测速中…');
  await env.run('probeLatency()'); assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/ping'); assert.equal(calls[0].options.method, 'GET'); assert.equal(calls[0].options.cache, 'no-store');
  env.setClock(123.4); pending.resolve({ ok: true }); await new Promise(setImmediate);
  assert.equal(env.element('status-text').textContent, '123 ms');
  await env.run('probeLatency()'); assert.equal(calls.length, 1);
  env.setClock(10000); await env.run('probeLatency()'); assert.equal(calls.length, 2);
});

test('managed console waits for DSH startup and reloads the session catalog after a restart', async () => {
  const env = setup();
  let generation = null, catalogs = 0;
  env.context.bootstrap = async () => ({ csrfToken: 'console-test', managedDshGeneration: generation });
  env.context.ping = async () => ({ ok: true, managedDshGeneration: generation });
  env.context.catalog = async () => { catalogs++; };
  env.run('state.reconnectPending=null; api.bootstrap=bootstrap; api.request=ping; loadInteractions=async()=>{}; loadSessions=catalog; loadHistory=async()=>{}');

  await env.run('reconnect()');
  assert.equal(env.run('state.connected'), false);
  assert.equal(catalogs, 0);
  generation = 'first';
  await env.run('poll()');
  assert.equal(env.run('state.connected'), true);
  assert.equal(catalogs, 1);
  await new Promise(setImmediate);

  generation = 'second';
  env.setClock(10000);
  await env.run('probeLatency()');
  await new Promise(setImmediate);
  assert.equal(env.run('state.managedDshGeneration'), 'second');
  assert.equal(env.run('state.connected'), true);
  assert.equal(catalogs, 2);
});

test('latency timeout aborts a hung request without disconnecting healthy conversation state', async () => {
  const env = setup(); let signal;
  env.context.request = (path, options) => { signal = options.signal; return new Promise(() => {}); }; env.run('state.connected=true; api.request=request');
  const probing = env.run('probeLatency()'); assert.equal(env.timers.size, 1);
  const timer = [...env.timers.values()][0]; assert.equal(timer.delay, 5000); timer.fn(); await probing;
  assert.equal(signal.aborted, true); assert.equal(env.element('status-text').textContent, '测速失败');
  assert.equal(env.run('state.connected'), true); assert.equal(env.run('state.latency.pending'), null); assert.equal(env.timers.size, 0);
});

test('ping rejection and malformed replies only change latency feedback', async () => {
  for (const reply of [new Error('network'), { ok: false }, {}]) {
    const env = setup(); env.context.request = async () => { if (reply instanceof Error) throw reply; return reply; };
    env.run('state.connected=true; api.request=request'); await env.run('probeLatency()');
    assert.equal(env.element('status-text').textContent, '测速失败'); assert.equal(env.run('state.connected'), true);
    assert.equal(env.timers.size, 0);
  }
});

test('hidden and offline pages abort probes and ignore late outcomes after foreground restart', async () => {
  for (const pause of ['hidden', 'offline']) {
    const env = setup(), requests = [];
    env.context.request = (path, options) => { if (path !== '/api/ping') return new Promise(() => {}); const pending = deferred(); requests.push({ ...pending, signal: options.signal }); return pending.promise; };
    env.run('state.connected=true; state.loading=true; api.request=request; loadInteractions=async()=>{}');
    const first = env.run('probeLatency()');
    if (pause === 'hidden') { env.document.hidden = true; env.documentHandlers.visibilitychange(); }
    else { env.context.navigator.onLine = false; env.windowHandlers.offline(); }
    await first; assert.equal(requests[0].signal.aborted, true); assert.equal(env.element('status-text').textContent, '延迟未知');
    await env.run('probeLatency()'); assert.equal(requests.length, 1);
    env.setClock(200); env.document.hidden = false; env.context.navigator.onLine = true;
    if (pause === 'hidden') env.documentHandlers.visibilitychange(); else env.windowHandlers.online();
    assert.equal(requests.length, 2); env.setClock(222); requests[1].resolve({ ok: true }); await new Promise(setImmediate);
    assert.equal(env.element('status-text').textContent, '22 ms');
    requests[0].resolve({ ok: true }); await new Promise(setImmediate); assert.equal(env.element('status-text').textContent, '22 ms');
  }
});

test('offline service invalidates late latency results and polling probes before busy history guard', async () => {
  const env = setup(), pending = deferred(); let calls = 0;
  env.context.request = () => { calls++; return pending.promise; };
  env.run('state.connected=true; state.pollBusy=true; api.request=request; loadInteractions=async()=>{}');
  await env.run('poll()'); assert.equal(calls, 1); env.run('status(false)'); pending.resolve({ ok: true });
  await new Promise(setImmediate); assert.equal(env.element('status-text').textContent, '服务不可用');
  assert.equal(env.timers.size, 0);
});

async function commandSession(env, catalog = [{ name: 'inspect', description: '<inspect safely>', input: { hint: 'target', attachments: true } }, { name: 'status', description: 'Show status' }]) {
  env.context.catalog = catalog;
  env.run("state.connected=true; state.selected='a'; state.csrf='token'; api.request=async()=>catalog; api.history=async()=>({records:[]})");
  await env.run('openCommands()');
}
const submitCommand = env => env.element('command-form').handlers.submit({ preventDefault() {} });

test('command catalog is safe and selection only prepares descriptor input', async () => {
  const env = setup(); const calls = []; await commandSession(env);
  env.context.post = async (path, body) => { calls.push({ path, body }); return { commandId: 'c', result: { kind: 'success', text: '<saved output>' } }; }; env.run('api.post=post');
  assert.match(allText(env.element('command-list')), /\/inspect.*<inspect safely>/);
  assert.equal(env.element('execute-command').disabled, true);
  env.element('command-list').children[0].handlers.click();
  assert.equal(calls.length, 0); assert.equal(env.element('command-input-field').hidden, false);
  assert.equal(env.element('command-input-hint').textContent, 'target');
  env.element('command-input').value = 'target-a'; await submitCommand(env);
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ path: '/api/sessions/a/commands', body: { name: 'inspect', input: 'target-a' } }]);
  assert.equal(env.element('command-result').textContent, '<saved output>'); assert.match(env.element('command-status').textContent, /成功/);
  assert.equal(env.element('execute-command').disabled, true);
  env.element('command-list').children[1].handlers.click(); assert.equal(env.element('command-input-field').hidden, true);
  env.element('command-input').value = 'not submitted'; await submitCommand(env);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body)), { name: 'status' });
});

test('skill catalog failure leaves commands available and a retired session cannot populate a new picker', async () => {
  const env = setup(); await commandSession(env);
  const pending = deferred(); const paths = [];
  env.context.request = async path => {
    paths.push(path);
    if (paths.length === 1) throw new Error('Unavailable');
    return pending.promise;
  };
  env.run('api.request=request');
  await env.element('skill-tab').handlers.click();
  assert.match(env.element('skill-status').textContent, /Unavailable/);
  env.element('command-tab').handlers.click();
  assert.equal(env.element('command-panel').hidden, false);
  assert.equal(env.element('command-list').children.length, 2);
  const retry = env.element('skill-tab').handlers.click();
  env.run("closeCommands(); state.selected='b'; state.generation++");
  pending.resolve([{ name: 'other-skill', description: 'Stale skill' }]); await retry;
  assert.deepEqual(paths, ['/api/sessions/a/skills', '/api/sessions/a/skills']);
  assert.equal(env.element('skill-list').children.length, 0);
});

test('command semantic errors and unhandled outcomes are distinct and refresh history', async () => {
  for (const result of [{ commandId: 'c', result: { kind: 'error', text: 'catalog handler refused' } }, { unhandled: true }]) {
    const env = setup(); await commandSession(env); let refreshes = 0;
    env.context.post = async () => result; env.context.history = async () => { refreshes++; return { records: [] }; }; env.run('api.post=post; api.history=history');
    env.element('command-list').children[1].handlers.click(); await submitCommand(env);
    assert.equal(refreshes, 1); assert.equal(env.element('execute-command').disabled, true);
    assert.match(env.element('command-status').textContent, result.unhandled ? /未被处理/ : /失败/);
    assert.equal(env.element('command-result').textContent, result.result?.text || '');
  }
});

test('command submissions are single flight and uncertain network results retain locked draft', async () => {
  const env = setup(); await commandSession(env); const pending = deferred(); let calls = 0;
  env.context.post = () => { calls++; return pending.promise; }; env.run('api.post=post');
  env.element('command-list').children[0].handlers.click(); env.element('command-input').value = 'keep this';
  const first = submitCommand(env); await submitCommand(env);
  assert.equal(calls, 1); assert.equal(env.element('command-input').disabled, true);
  pending.reject(new Error('network lost')); await first;
  assert.match(env.element('command-status').textContent, /无法确认.*历史.*不要重复/);
  assert.equal(env.element('command-input').value, 'keep this'); assert.equal(env.element('execute-command').disabled, true);
  env.run('closeCommands()'); await env.run('openCommands()');
  assert.equal(env.element('command-input').value, 'keep this'); assert.equal(env.element('execute-command').disabled, true);
  await submitCommand(env); assert.equal(calls, 1);
});

test('stale command catalogs and execution outcomes cannot modify another session generation', async () => {
  const env = setup(); env.run("state.connected=true; state.selected='a'"); const catalog = deferred(); env.context.request = () => catalog.promise; env.run('api.request=request');
  const opening = env.run('openCommands()'); env.run("state.generation++; state.selected='b'; closeCommands()");
  catalog.resolve([{ name: 'old', description: 'old' }]); await opening; assert.equal(env.element('command-list').children.length, 0);
  await commandSession(env); const execution = deferred(); env.context.post = () => execution.promise; env.run('api.post=post');
  env.element('command-list').children[1].handlers.click(); const submitting = submitCommand(env);
  env.run("state.generation++; closeCommands()"); await env.run('openCommands()');
  const before = env.element('command-status').textContent;
  execution.resolve({ commandId: 'old', result: { kind: 'success', text: 'stale output' } }); await submitting;
  assert.equal(env.element('command-status').textContent, before); assert.equal(env.element('command-result').textContent, '');
});

test('invalid command arguments do not submit and definite rejection remains editable', async () => {
  const env = setup(); await commandSession(env); let calls = 0;
  env.context.post = async () => { calls++; throw Object.assign(new Error('permission command is blocked'), { status: 400 }); }; env.run('api.post=post');
  env.element('command-list').children[0].handlers.click(); env.element('command-input').value = 'two\nlines'; await submitCommand(env); assert.equal(calls, 0);
  env.element('command-input').value = 'single'; await submitCommand(env);
  assert.equal(calls, 1); assert.match(env.element('command-status').textContent, /未被接受.*permission/); assert.equal(env.element('execute-command').disabled, false);
});

test('command history correlates IDs, preserves results and only deduplicates visible rich sources', () => {
  const env = setup(); env.context.records = [
    { type: 'event', seq: 1, event: { type: 'command/run', data: { commandId: 'one', name: 'inspect', args: '<target>' } } },
    { type: 'event', seq: 2, event: { type: 'command/run', data: { commandId: 'two', name: 'status' } } },
    { type: 'event', seq: 3, event: { type: 'command/done', data: { commandId: 'two', kind: 'error', text: 'failed output' } } },
    { type: 'event', seq: 4, event: { type: 'assistant/message', data: { message: { content: 'rich output' } } } },
    { type: 'event', seq: 5, event: { type: 'command/done', data: { commandId: 'one', kind: 'success', text: 'rich output', sourceEventSeq: 4 } } },
    { type: 'event', seq: 6, event: { type: 'command/done', data: { commandId: 'orphan', kind: 'success', text: 'orphan preserved', sourceEventSeq: 99 } } }
  ]; env.run('renderHistory(records,false)');
  const rows = env.element('conversation').children; assert.equal(rows.length, 4);
  assert.match(allText(rows[0]), /\/inspect.*成功.*<target>/); assert.doesNotMatch(allText(rows[0]), /rich output/);
  assert.match(allText(rows[1]), /\/status.*失败.*failed output/);
  assert.equal((allText(env.element('conversation')).match(/rich output/g) || []).length, 1);
  assert.match(allText(rows[3]), /orphan preserved/);
  env.context.records = [env.context.records[0], env.context.records[4]]; env.run('renderHistory(records,false)');
  assert.match(allText(env.element('conversation')), /rich output/);
});

test('jobs open encoded streams and render output as bounded safe text with loss markers', () => {
  const env = jobsSetup();
  assert.equal(env.list.url, '/api/sessions/s%2F1/jobs/events');
  assert.equal(env.detail.url, '/api/sessions/s%2F1/jobs/job%2Fone/events');
  assert.match(allText(env.element('jobs-list')), /<build>/);
  env.detail.emit('frame', { type: 'output', chunks: [{ at: 0, text: '<img onerror=evil()>', gapBefore: true }], next: 1, lossy: true });
  assert.match(env.element('job-output').textContent, /输出有缺失/);
  assert.match(env.element('job-output').textContent, /<img onerror=evil\(\)>/);
  assert.equal(env.element('job-output').children.length, 0);
  env.detail.emit('frame', { type: 'output', chunks: [{ at: 1, text: 'x'.repeat(200000) }], next: 2 });
  assert.equal(env.element('job-output').textContent.length, 128 * 1024);
  assert.equal(env.run('state.jobsDialog.output.length'), 128 * 1024);
  assert.equal(env.element('job-output-hint').hidden, false);
  assert.match(env.element('job-output-hint').textContent, /输出有缺失/);
});

test('jobs stopping requires two steps, stays pending until SSE and never replays writes', async () => {
  const env = jobsSetup(); const calls = []; const pending = deferred();
  env.context.post = (path, body) => { calls.push({path, body}); return pending.promise; }; env.run('api.post=post');
  await env.run('stopJob()'); assert.equal(calls.length, 0);
  env.element('prepare-job-stop').handlers.click(); assert.equal(calls.length, 0);
  const stopping = env.element('confirm-job-stop').handlers.click();
  await env.run('stopJob()'); assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/api/sessions/s%2F1/jobs/job%2Fone/kill');
  assert.equal(JSON.stringify(calls[0].body), '{}');
  pending.resolve({ outcome: 'requested' }); await stopping;
  assert.match(env.element('job-stop-status').textContent, /已请求停止/);
  assert.match(env.element('job-meta').textContent, /运行中/);
  assert.equal(env.element('prepare-job-stop').disabled, true);
  env.detail.emit('frame', { type: 'status', job: jobFixture('killed') });
  assert.match(env.element('job-meta').textContent, /已停止/);
  env.run('reloadJobs()'); assert.equal(calls.length, 1);
});

test('jobs hidden closes streams and visible reloads fresh while stale frames cannot change state', () => {
  const env = jobsSetup(); env.run('poll=()=>{}');
  env.document.hidden = true; env.documentHandlers.visibilitychange();
  assert.equal(env.list.closed, true); assert.equal(env.detail.closed, true);
  env.detail.emit('frame', { type: 'output', chunks: [{ text: 'stale' }] });
  assert.equal(env.element('job-output').textContent, '');
  env.document.hidden = false; env.documentHandlers.visibilitychange();
  assert.equal(env.sources.length, 4);
  const freshDetail = env.sources.at(-1);
  freshDetail.emit('frame', { type: 'opened', job: jobFixture(), from: 5 });
  assert.match(env.element('job-output').textContent, /输出有缺失/);
  env.run('closeJobs()'); assert.equal(freshDetail.closed, true);
  freshDetail.emit('frame', { type: 'status', job: jobFixture('killed') });
  assert.equal(env.run('state.jobsDialog'), null);
});

test('jobs failure clears live status, requires reopen, and rejects stale detail and stop outcomes', async () => {
  const env = jobsSetup(); const pending = deferred();
  env.context.post = () => pending.promise; env.run('api.post=post');
  env.element('prepare-job-stop').handlers.click(); const stopping = env.run('stopJob()');
  env.detail.emit('failure', { message: 'offline' });
  assert.equal(env.detail.closed, true); assert.match(env.element('job-stream-status').textContent, /未确认.*重新打开/);
  assert.equal(env.element('prepare-job-stop').disabled, true);
  env.run('closeJobs(); state.selected="other"; state.generation++; openJobs()');
  pending.resolve({ outcome: 'requested' }); await stopping;
  assert.doesNotMatch(env.element('jobs-status').textContent, /已请求/);
  env.list.emit('frame', { type: 'rows', jobs: [jobFixture('killed')] });
  assert.equal(env.element('jobs-list').children.length, 1);
  assert.match(allText(env.element('jobs-list')), /暂无/);
});

test('jobs terminal list updates stop controls and stream errors never auto reconnect', () => {
  const env = jobsSetup(); env.list.emit('frame', { type: 'rows', jobs: [jobFixture('completed')] });
  assert.match(env.element('job-meta').textContent, /已完成/); assert.equal(env.element('prepare-job-stop').disabled, true);
  const count = env.sources.length; env.list.emit('error', {});
  assert.equal(env.list.closed, true); assert.equal(env.detail.closed, true);
  assert.equal(env.sources.length, count); assert.match(env.element('jobs-status').textContent, /未确认/);
});

test('jobs unconfirmed stop failures remain locked and session changes close both streams', async () => {
  const env = jobsSetup(); let calls = 0;
  env.context.post = async () => { calls++; throw new Error('network'); };
  env.run('api.post=post'); env.element('prepare-job-stop').handlers.click(); await env.run('stopJob()');
  assert.match(env.element('job-stop-status').textContent, /无法确认/);
  await env.run('stopJob()'); assert.equal(calls, 1);
  env.run('api.history=async()=>({records:[]})'); await env.run("selectSession('next')");
  assert.equal(env.list.closed, true); assert.equal(env.detail.closed, true); assert.equal(env.run('state.jobsDialog'), null);
});


function childStream(env,read) {
  env.context.onEventSource=async source=>{
    const match=/^\/api\/sessions\/([^/]+)\/events$/.exec(source.url);if(!match)return;
    const id=decodeURIComponent(match[1]);if(!env.run(`isChildSession(${JSON.stringify(id)})`))return;
    const snapshot=await read(id);if(!source.closed)source.emit('frame',{type:'snapshot',...snapshot});
  };
}
const childSnapshot = (entries = [], seq = 1) => ({ records: [], cursor: seq, projections: { asOfSeq: seq, values: { subagentCatalog: entries } } });
const childEntry = (id, label = id, mode = 'continuable') => ({ id, label, mode, createdAt: 100 });

test('catalog opens an unlisted child and returns to an unlisted parent with both drafts and labels', async () => {
  const env=setup();const { context, element, run } = env;childStream(env,id=>context.history(id)); const requests = [];
  context.history = async id => { requests.push(id); return id === 'parent' ? childSnapshot([childEntry('child/1', 'Child label')]) : childSnapshot(); };
  run("state.connected=true; state.knownLabels.set('parent','Parent label'); api.history=history");
  await run("selectSession('parent')"); element('prompt').value = 'parent draft';
  element('children-toggle').handlers.click(); assert.equal(element('children-panel').hidden, false);
  await element('children-list').querySelectorAll('button')[0].handlers.click();
  assert.equal(run('state.selected'), 'child/1'); assert.equal(element('session-title').textContent, 'Child label');
  assert.equal(element('children-panel').hidden, true); assert.equal(element('children-list').children.length, 1);
  assert.match(allText(element('children-list')), /暂无子智能体/); assert.equal(element('parent-session').hidden, false);
  element('prompt').value = 'child draft'; await element('parent-session').handlers.click();
  assert.equal(run('state.selected'), 'parent'); assert.equal(element('session-title').textContent, 'Parent label');
  assert.equal(element('prompt').value, 'parent draft'); assert.equal(run("state.drafts.get('child/1')"), 'child draft');
  assert.deepEqual(requests, ['parent', 'child/1', 'parent']);
});

test('nested child navigation unwinds one parent at a time and sidebar selection resets the trail', async () => {
  const env=setup();const { context, element, run } = env;childStream(env,id=>context.history(id));
  context.history = async id => childSnapshot(id === 'a' ? [childEntry('b')] : id === 'b' ? [childEntry('c')] : []);
  run("state.connected=true; state.sessions=[{id:'a'},{id:'other'}]; api.history=history");
  await run("selectSession('a')"); await run("openChild('b')"); await run("openChild('c')");
  assert.equal(run("state.navigationTrail.join(',')"), 'a,b');
  await run('returnToParent()'); assert.equal(run('state.selected'), 'b');
  await run('returnToParent()'); assert.equal(run('state.selected'), 'a'); assert.equal(element('parent-session').hidden, true);
  await run("openChild('b')"); await run("openChild('c')");
  await element('sessions').children.find(row => row.dataset.sessionId === 'other').handlers.click();
  assert.equal(run('state.selected'), 'other'); assert.equal(run('state.navigationTrail.length'), 0);
  assert.equal(element('parent-session').hidden, true); assert.equal(element('children-panel').hidden, true);
});

test('child navigation is single flight while history loads and old child buttons cannot navigate', async () => {
  const env=setup();const { context, element, run } = env;childStream(env,id=>context.history(id)); const pending = deferred(); const ids = [];
  context.history = id => { ids.push(id); return id === 'a' ? Promise.resolve(childSnapshot([childEntry('b')])) : pending.promise; };
  run("state.connected=true; api.history=history"); await run("selectSession('a')");
  const stale = element('children-list').querySelectorAll('button')[0]; const opening = stale.handlers.click();
  await stale.handlers.click(); await run('returnToParent()');
  assert.deepEqual(ids, ['a', 'b']); assert.equal(element('parent-session').disabled, true);
  pending.resolve(childSnapshot()); await opening;
  assert.equal(element('parent-session').disabled, false);
  await stale.handlers.click(); assert.deepEqual(ids, ['a', 'b']);
});

test('fresh snapshots and sequenced session projections replace child lists while stale projections do not', async () => {
  const { context, element, run, sources } = setup();
  context.history = async () => childSnapshot([childEntry('old')], 10);
  run("state.connected=true; api.history=history"); await run("selectSession('a')");
  const feed = sources.at(-1); feed.emit('frame', { type: 'snapshot', ...childSnapshot([childEntry('fresh')], 11) });
  assert.match(allText(element('children-list')), /fresh/); assert.doesNotMatch(allText(element('children-list')), /old/);
  context.rows = [{id:'a',projections:{kind:'sequenced',asOfSeq:12,values:{subagentCatalog:[childEntry('newest')]}}}];
  run('api.sessions=async()=>({items:rows})'); await run('loadSessions()'); assert.match(allText(element('children-list')), /newest/);
  context.rows[0].projections = {kind:'sequenced',asOfSeq:9,values:{subagentCatalog:[childEntry('stale')]}};
  await run('loadSessions()'); assert.match(allText(element('children-list')), /newest/); assert.doesNotMatch(allText(element('children-list')), /stale/);
  context.rows[0].projections = {kind:'sequenced',asOfSeq:13,values:{subagentCatalog:[]}};
  await run('loadSessions()'); assert.equal(element('children-count').textContent, '0'); assert.match(allText(element('children-list')), /暂无子智能体/);
  run("updateSessionDetails({projections:{asOfSeq:14,values:{}}})"); assert.equal(element('children-count').textContent, '0');
});

test('reconnect preserves selected child trail and label and ignores stale parent frames and history', async () => {
  const env=setup();const { context, element, run, sources } = env;childStream(env,id=>context.history(id)); const stale = deferred();
  context.history = async id => childSnapshot(id === 'a' ? [childEntry('b', 'Known child')] : [], 1);
  run("state.connected=true; api.history=history; api.bootstrap=async()=>({csrfToken:'token'}); api.sessions=async()=>({items:[]}); loadInteractions=async()=>{}");
  await run("selectSession('a')"); const parentFeed = sources.at(-1);
  context.staleHistory = () => stale.promise; run('api.history=staleHistory'); const pending = run('loadHistory()');
  run('api.history=history'); await run("openChild('b')"); await run('connect()');
  assert.equal(run('state.selected'), 'b'); assert.equal(run("state.navigationTrail.join(',')"), 'a');
  assert.equal(element('session-title').textContent, 'Known child');
  parentFeed.emit('frame', {type:'snapshot', ...childSnapshot([childEntry('leak')], 99)});
  stale.resolve(childSnapshot([childEntry('late')], 99)); assert.equal(await pending, false);
  assert.doesNotMatch(allText(element('children-list')), /leak|late/); await run('returnToParent()'); assert.equal(run('state.selected'), 'a');
});

test('child labels and modes are safe text and state comes from cached checkpoints, never catalog hints', () => {
  const { element, run } = setup();
  run("state.connected=true; state.selected='a'; state.sessions=[{sessionId:'busy',running:true},{id:'idle',running:false},{id:'unknown'}]; updateSessionDetails({projections:{values:{subagentCatalog:[{id:'busy',label:'<img src=x onerror=alert(1)>',mode:'one-shot',running:false},{id:'idle',mode:'external',running:true},{id:'missing',mode:'continuable',running:true},{id:'unknown',mode:'<script>bad</script>'}]}}})");
  const rows = element('children-list').children.map(row => row.children[0]);
  assert.equal(rows[0].children[0].textContent, '<img src=x onerror=alert(1)>'); assert.equal(rows[0].children[0].children.length, 0);
  assert.equal(rows[0].children[1].textContent, '单次任务 · 运行中'); assert.equal(rows[1].children[1].textContent, '外部代理 · 已结束');
  assert.equal(rows[2].children[1].textContent, '可继续会话 · 状态未知'); assert.equal(rows[3].children[1].textContent, '类型未知 · 状态未知');
  run("state.sessions=[]; renderChildren()"); assert.equal(element('children-list').children[0].children[0].children[1].textContent, '单次任务 · 运行中');
});


function descendants(el) { return [el, ...el.children.flatMap(descendants)]; }
function questionFields(card) { return descendants(card).filter(el => el.className === 'field question-field'); }
function questionInputs(field) { return descendants(field).filter(el => el.tagName === 'input'); }
const reviewFixture = (detail = '# Implementation plan\n\n1. Inspect <script>alert(1)</script>\n2. Keep **Markdown** source.') => ({
  callId: 'question/group', state: 'open', questions: [{ id: 'review', header: 'Plan review', question: 'Approve this plan and leave plan mode?', detail,
    options: [{ label: 'Approve original label', description: 'Leave plan mode' }, { label: 'Keep planning original label', description: 'Revise plan' }],
    intent: { kind: 'plan-review', approve: 'Approve original label', callId: 'tool/call' } }]
});
function renderReview(env, group = reviewFixture()) {
  env.context.group = group; env.run("state.selected='session/id'; renderQuestions([group],state.selected)");
  return env.element('questions').children[0];
}

test('question details preserve generic and plan Markdown as safe scrollable text with original headings and labels', async () => {
  const env = setup(), fixture = reviewFixture(); const card = renderReview(env, fixture);
  assert.equal(card.children[0].textContent, '计划评审');
  const field = questionFields(card)[0];
  assert.equal(field.children[0].textContent, 'Plan review');
  assert.equal(field.children[1].textContent, fixture.questions[0].question);
  const detail = descendants(card).find(el => el.className === 'question-detail');
  assert.equal(detail.tagName, 'pre'); assert.equal(detail.textContent, fixture.questions[0].detail);
  assert.equal(detail.tabIndex, 0); assert.equal(detail.children.length, 0); assert.equal(detail.innerHTML, undefined);
  assert.match(allText(card), /Approve original label/); assert.match(allText(card), /Keep planning original label/);
  env.context.generic = { callId: 'generic', questions: [{ id: 'q', question: 'A question', detail: '  <img src=x onerror=alert(1)>\n\n**raw**' }] };
  const generic = env.run("renderQuestion(generic,'s','generic')");
  assert.equal(descendants(generic).find(el => el.className === 'question-detail').textContent, env.context.generic.questions[0].detail);
  const css = await readFile(new URL('../web/public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.question-detail\{[^}]*max-height:[^}]*overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere/);
  assert.match(css, /@media\(max-width:700px\)\{[^}]*\}\.question-detail\{max-height:32dvh/);
});

test('plan review requires explicit selection and uses group request id and exact original approval label', async () => {
  const env = setup(), calls = [];
  env.context.post = async (path, body) => { calls.push({ path, body }); return {}; }; env.run('api.post=post');
  const card = renderReview(env), inputs = questionInputs(questionFields(card)[0]), submit = card.children.at(-1);
  assert.equal(inputs.some(input => input.checked), false);
  await submit.handlers.click(); assert.equal(calls.length, 0); assert.match(env.element('feedback').textContent, /明确选择/);
  inputs.at(-1).value = 'custom alone'; await submit.handlers.click(); assert.equal(calls.length, 0);
  inputs[0].checked = true; await submit.handlers.click(); assert.equal(calls.length, 0); assert.match(env.element('feedback').textContent, /清空补充回答/);
  inputs.at(-1).value = '   '; await submit.handlers.click();
  assert.equal(calls.length, 1); assert.equal(calls[0].path, '/api/sessions/session%2Fid/questions/question%2Fgroup');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body)), { answers: [{ id: 'review', selected: ['Approve original label'] }] });
});

test('plan review keep planning permits feedback and other question details retain generic answer behavior', async () => {
  const env = setup(), calls = [];
  env.context.post = async (path, body) => { calls.push({ path, body }); return {}; }; env.run('api.post=post');
  const card = renderReview(env), inputs = questionInputs(questionFields(card)[0]);
  inputs[1].checked = true; inputs.at(-1).value = '  revise step two  '; await card.children.at(-1).handlers.click();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].body)), { answers: [{ id: 'review', selected: ['Keep planning original label'], custom: 'revise step two' }] });
  const generic = env.run("renderQuestion({callId:'generic',questions:[{id:'q',detail:'Details'}]},'s','generic')");
  questionInputs(questionFields(generic)[0])[0].value = 'freeform'; await generic.children.at(-1).handlers.click();
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].body)), { answers: [{ id: 'q', selected: [], custom: 'freeform' }] });
});

test('question refresh preserves unchanged drafts but detail or intent changes invalidate stale plan approval', async () => {
  const env = setup(), calls = [];
  env.context.post = async (path, body) => { calls.push({ path, body }); return {}; }; env.run('api.post=post');
  const original = renderReview(env); const inputs = questionInputs(questionFields(original)[0]); inputs[0].checked = true;
  env.run("renderQuestions([group,{callId:'other',state:'open',questions:[{id:'other',question:'Other'}]}],state.selected)");
  assert.equal(env.element('questions').children[0], original); assert.equal(inputs[0].checked, true);
  env.context.group.questions[0].detail = '# Changed plan'; env.run('renderQuestions([group],state.selected)');
  const changed = env.element('questions').children[0]; assert.notEqual(changed, original);
  assert.equal(questionInputs(questionFields(changed)[0]).some(input => input.checked), false);
  assert.equal(descendants(changed).find(el => el.className === 'question-detail').textContent, '# Changed plan');
  await original.children.at(-1).handlers.click(); assert.equal(calls.length, 0); assert.match(env.element('feedback').textContent, /已更新/);
  questionInputs(questionFields(changed)[0])[0].checked = true;
  env.context.group.questions[0].intent.approve = 'Different approval'; env.run('renderQuestions([group],state.selected)');
  assert.notEqual(env.element('questions').children[0], changed);
  await changed.children.at(-1).handlers.click(); assert.equal(calls.length, 0);
  assert.equal(questionInputs(questionFields(env.element('questions').children[0])[0]).some(input => input.checked), false);
});

test('plan badge uses actual projection booleans, explains pending application and hides absent capability', () => {
  const env = setup();
  env.run("updateSessionDetails({projections:{values:{plan:{active:false,pending:true}}}})");
  assert.equal(env.element('plan-status').hidden, false); assert.match(env.element('plan-badge').textContent, /已关闭.*待应用/);
  assert.match(env.element('plan-status-help').textContent, /下一个被接受的步骤/);
  env.run("updateSessionDetails({projections:{values:{plan:{active:true,pending:false}}}})");
  assert.match(env.element('plan-badge').textContent, /已开启/); assert.doesNotMatch(env.element('plan-badge').textContent, /待应用/);
  env.run("updateSessionDetails({projections:{values:{plan:{active:false,pending:false}}}})");
  assert.match(env.element('plan-badge').textContent, /已关闭/);
  for (const values of [{}, { plan: null }, { plan: { active: true } }, { plan: { active: 'true', pending: false } }]) {
    env.context.values = values; env.run('updateSessionDetails({projections:{values}})');
    assert.equal(env.element('plan-status').hidden, true); assert.equal(env.element('plan-badge').textContent, '');
  }
});

test('session switch resets plan badge before a new session projection arrives and rejects older status', async () => {
  const env = setup(), history = deferred(); env.context.history = () => history.promise;
  env.run("state.selected='old'; state.connected=true; api.history=history; updateSessionDetails({projections:{asOfSeq:10,values:{plan:{active:true,pending:false}}}})");
  env.run("updateSessionDetails({projections:{asOfSeq:9,values:{plan:{active:false,pending:true}}}})");
  assert.match(env.element('plan-badge').textContent, /已开启/);
  const selecting = env.run("selectSession('new')"); assert.equal(env.element('plan-status').hidden, true);
  history.resolve({ records: [], projections: { values: {} } }); await selecting;
  assert.equal(env.element('plan-status').hidden, true); assert.equal(env.element('plan-status-help').textContent, '');
});

const workspaceFixture = (title = '<project>', id = 'w/one') => ({ workspaceId: id, title, path: 'C:\\existing\\<project>', sessionIds: ['s1'], createdAt: 1, updatedAt: 2 });
function workspaceSetup() {
  const env = setup(); env.context.workspace = workspaceFixture();
  env.run("state.connected=true; state.csrf='token'; api.request=async () => ({items:[workspace]});");
  return env;
}
test('workspace dialog safely renders directory/title and selecting opens preset-capable create without writes', async () => {
  const { context, element, run } = workspaceSetup(); const posts = [];
  context.post = (...args) => { posts.push(args); }; run('api.post=post');
  await run('openWorkspaces()');
  const row = element('workspace-list').children[0];
  assert.equal(row.children[0].textContent, '<project>');
  assert.equal(row.children[1].textContent, workspaceFixture().path);
  context.request = async path => path === '/api/workspaces' ? { items: [workspaceFixture()] } : { presets: [{ id: 'agent', name: '<agent>' }] };
  run('api.request=request'); await row.children.at(-1).handlers.click();
  assert.equal(element('workspace-dialog').open, false);
  assert.equal(element('session-dialog').open, true);
  assert.equal(element('workspace-select').value, 'w/one');
  assert.equal(element('session-cwd').disabled, true);
  assert.equal(element('agent-preset-select').children[1].value, 'agent');
  assert.equal(posts.length, 0);
});
test('workspace registration accepts explicit structured receipt, suppresses duplicates and refreshes catalog', async () => {
  const { context, element, run } = workspaceSetup(), pending = deferred(), calls = [];
  await run('openWorkspaces()');
  context.post = (path, body) => { calls.push([path, JSON.parse(JSON.stringify(body))]); return pending.promise; }; run('api.post=post');
  element('workspace-path').value = '  C:\\existing  ';
  const saving = run('registerWorkspace({preventDefault(){}})');
  await run('registerWorkspace({preventDefault(){}})');
  assert.equal(calls.length, 1); assert.deepEqual(calls[0], ['/api/workspaces', { path: 'C:\\existing' }]);
  assert.equal(element('register-workspace').disabled, true);
  pending.resolve({ workspace: workspaceFixture(), created: false }); await saving;
  assert.match(element('workspace-create-status').textContent, /已注册/);
  assert.equal(element('register-workspace').disabled, false);
  assert.equal(element('workspace-path').value, '  C:\\existing  ');
});
test('workspace malformed create receipt retains draft and locks only create until successful manual check', async () => {
  const { context, element, run } = workspaceSetup(); await run('openWorkspaces()');
  const calls = []; context.post = async (path, body) => { calls.push(path); return path.endsWith('/rename') ? { workspace: workspaceFixture(body.title) } : { accepted: true }; }; run('api.post=post');
  element('workspace-path').value = 'C:\\keep-me';
  await run('registerWorkspace({preventDefault(){}})'); await run('registerWorkspace({preventDefault(){}})');
  assert.equal(calls.length, 1); assert.equal(element('workspace-path').value, 'C:\\keep-me');
  assert.equal(element('register-workspace').disabled, true); assert.match(element('workspace-create-status').textContent, /无法确认/);
  await run("renameWorkspace('w/one', 'still usable')"); assert.equal(calls.length, 2);
  assert.equal(element('register-workspace').disabled, true);
  run("api.request=async()=>{throw new Error('offline')}"); await run('refreshWorkspaces(true)');
  assert.equal(element('register-workspace').disabled, true);
  run('api.request=async()=>({items:[workspace]})'); await run('refreshWorkspaces(true)');
  assert.equal(element('register-workspace').disabled, false);
});
test('workspace rename checks id and title receipt, retains rejected drafts and prevents duplicate writes', async () => {
  const { context, element, run } = workspaceSetup(), pending = deferred(), calls = [];
  await run('openWorkspaces()'); context.post = (path, body) => { calls.push([path, body.title]); return pending.promise; }; run('api.post=post');
  const saving = run("renameWorkspace('w/one', '  entered name  ')"); await run("renameWorkspace('w/one', '')");
  assert.deepEqual(calls, [['/api/workspaces/w%2Fone/rename', 'entered name']]);
  const error = new Error('rejected'); error.status = 400; pending.reject(error); await saving;
  assert.equal(element('workspace-list').children[0].children[2].children[0].children[0].value, '  entered name  ');
  assert.match(allText(element('workspace-list')), /rejected/);
  run("api.post=async()=>({workspace:{...workspace,title:'entered name',workspaceId:'wrong'}})");
  await run("renameWorkspace('w/one', 'entered name')");
  assert.equal(run("workspaceOperation('rename:w/one').uncertain"), true);
  assert.equal(element('workspace-list').children[0].children[2].children[1].disabled, true);
  assert.equal(element('register-workspace').disabled, false);
});
test('workspace successful rename refreshes catalog but stale pre-write catalogs cannot replace accepted row', async () => {
  const { context, element, run } = workspaceSetup(); await run('openWorkspaces()');
  const stale = deferred(), fresh = deferred(); let read = 0;
  context.request = () => ++read === 1 ? stale.promise : fresh.promise;
  run("api.request=request; api.post=async()=>({workspace:{...workspace,title:'accepted'}})");
  const loading = run('refreshWorkspaces()'); const saving = run("renameWorkspace('w/one', 'accepted')");
  stale.resolve({ items: [workspaceFixture('stale')] }); await loading;
  assert.equal(run('state.workspaces.items[0].title'), 'accepted');
  fresh.resolve({ items: [workspaceFixture('accepted')] }); await saving;
  assert.equal(element('workspace-list').children[0].children[0].textContent, 'accepted');
  assert.match(allText(element('workspace-list')), /名称已保存/);
});
test('late create catalogs preserve user workspace/directory and agent choices, including failed preferred catalog', async () => {
  const { context, element, run } = workspaceSetup(); await run('openWorkspaces()');
  const pending = deferred(); context.request = () => pending.promise; run('api.request=request');
  const opening = run("openSessionDialog('create', 'w/one')");
  assert.equal(element('workspace-select').value, 'w/one');
  element('session-cwd').value = 'C:\\chosen'; run('cwdChanged()'); element('agent-preset-select').value = 'agent-user';
  pending.resolve({ items: [workspaceFixture()], presets: [{ id: 'agent-user', name: 'Agent' }] }); await opening;
  assert.equal(element('workspace-select').value, ''); assert.equal(element('session-cwd').value, 'C:\\chosen');
  assert.equal(element('agent-preset-select').value, 'agent-user');
  run("closeDialog(); api.request=async()=>{throw new Error('offline')}");
  await run("openSessionDialog('create', 'w/one')");
  assert.equal(element('workspace-select').value, 'w/one'); assert.equal(element('save-session').disabled, false);
});
test('workspace markup exposes mobile navigation, directory semantics and wrapping layout', async () => {
  const html = await readFile(new URL('../web/public/index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../web/public/style.css', import.meta.url), 'utf8');
  assert.match(html, /id="open-workspaces"[^>]*>工作区</);
  assert.match(html, /id="workspace-dialog" aria-labelledby="workspace-title"/);
  assert.match(html, /主机上已存在的目录作为工作区，不会创建目录/);
  assert.match(css, /\.workspace-directory\{[^}]*overflow-wrap:anywhere/);
  assert.match(css, /@media\(max-width:700px\)\{#workspace-dialog/);
});

test('workspace definite create rejection keeps exact input editable and network uncertainty cannot be cleared by an older read', async () => {
  const { context, element, run } = workspaceSetup(); await run('openWorkspaces()');
  element('workspace-path').value = '  C:\\existing draft  ';
  run("api.post=async()=>{const error=new Error('not a directory');error.status=400;throw error}");
  await run('registerWorkspace({preventDefault(){}})');
  assert.equal(element('workspace-path').value, '  C:\\existing draft  ');
  assert.equal(element('register-workspace').disabled, false);
  assert.match(element('workspace-create-status').textContent, /not a directory/);
  const writing = deferred(), reading = deferred(); context.post = () => writing.promise; context.request = () => reading.promise;
  run('api.post=post; api.request=request'); const saving = run('registerWorkspace({preventDefault(){}})');
  const checking = run('refreshWorkspaces(true)');
  const error = new Error('network lost'); error.uncertain = true; writing.reject(error); await saving;
  reading.resolve({ items: [workspaceFixture()] }); await checking;
  assert.equal(element('register-workspace').disabled, true);
  assert.equal(element('workspace-path').value, '  C:\\existing draft  ');
  assert.equal(run("workspaceOperation('create').uncertain"), true);
});


function organizationSetup() {
  const env = setup();
  env.run("state.connected=true; state.selected='a'; state.sessions=[{id:'a',title:'<A>'},{id:'b',title:'B'},{id:'c',title:'C'}]; state.workspaces.groupingReady=true; renderSessions(); openOrganization()");
  return env;
}
function sidebarIds(env) { return env.element('sessions').children.filter(row => row.dataset.sessionId).map(row => row.dataset.sessionId); }
const grouping = (pinnedSessionIds = [], archivedSessionIds = [], items = []) => ({ items, pinnedSessionIds, archivedSessionIds });

test('normal session loading fetches grouping and renders baseline pin order without title mutation', async () => {
  const env = setup(), paths = [];
  env.context.request = async path => { paths.push(path); return grouping(['c', 'missing', 'a'], ['b']); };
  env.run("api.request=request; api.sessions=async()=>({items:[{id:'a',title:'<A>'},{id:'b',title:'B'},{id:'c',title:'C'},{id:'d',title:'D'}]})");
  await env.run('loadSessions()');
  assert.deepEqual(paths, ['/api/workspaces']); assert.deepEqual(sidebarIds(env), ['c', 'a', 'd']);
  assert.equal(env.element('sessions').children[2].children[0].textContent, '<A>');
  assert.equal(env.run("state.sessions[0].title"), '<A>');
  assert.match(allText(env.element('sessions')), /未归属工作区.*C.*已置顶.*<A>.*已置顶.*D/);
  env.element('archived-sessions').handlers.click(); assert.deepEqual(sidebarIds(env), ['b']);
  assert.equal(env.element('archived-sessions').attributes['aria-pressed'], 'true');
  env.element('normal-sessions').handlers.click(); assert.deepEqual(sidebarIds(env), ['c', 'a', 'd']);
});

test('pin and unpin submit exact encoded organize action and only apply validated receipts', async () => {
  const env = organizationSetup(), calls = [], pending = deferred();
  env.run("state.selected='s/one'; state.organizationDialog=null; openOrganization()");
  env.context.post = (path, body) => { calls.push({path, body}); return pending.promise; }; env.run('api.post=post');
  const saving = env.element('pin-session').handlers.click(); await env.element('pin-session').handlers.click();
  assert.deepEqual(calls.map(call => JSON.parse(JSON.stringify(call))), [{ path: '/api/sessions/s%2Fone/organize', body: { action: 'pin' } }]);
  assert.equal(env.run('state.workspaces.pinnedSessionIds.length'), 0);
  pending.resolve({ pinnedSessionIds: ['c', 's/one'] }); await saving;
  assert.equal(env.run("state.workspaces.pinnedSessionIds.join(',')"), 'c,s/one');
  assert.equal(env.element('pin-session').textContent, '取消置顶');
  env.context.post = async (path, body) => { calls.push({path,body}); return { pinnedSessionIds: ['c'] }; };
  env.run('api.post=post'); await env.element('pin-session').handlers.click();
  assert.equal(calls[1].body.action, 'unpin'); assert.equal(env.run("state.workspaces.pinnedSessionIds.join(',')"), 'c');
});

test('archive requires explicit confirmation, filters normal list and restore is an explicit action', async () => {
  const env = organizationSetup(), calls = [], pending = deferred();
  env.context.post = (path, body) => { calls.push({path,body}); return pending.promise; }; env.run('api.post=post');
  await env.run("organizeSession('archive')"); assert.equal(calls.length, 0);
  env.element('archive-session').handlers.click(); assert.equal(env.element('archive-confirmation').hidden, false); assert.equal(calls.length, 0);
  env.element('cancel-archive-session').handlers.click(); await env.element('confirm-archive-session').handlers.click(); assert.equal(calls.length, 0);
  env.element('archive-session').handlers.click(); const saving = env.element('confirm-archive-session').handlers.click();
  assert.deepEqual(sidebarIds(env), ['a','b','c']);
  pending.resolve({ archivedSessionIds: ['a'] }); await saving;
  assert.deepEqual(sidebarIds(env), ['b','c']); assert.equal(env.run('state.sessions.length'), 3); assert.equal(env.run('state.selected'), 'a');
  assert.equal(env.element('restore-session').hidden, false);
  env.element('archived-sessions').handlers.click(); assert.deepEqual(sidebarIds(env), ['a']); assert.equal(calls.length, 1);
  env.context.post = async (path, body) => { calls.push({path,body}); return { archivedSessionIds: [] }; };
  env.run('api.post=post'); await env.element('restore-session').handlers.click(); assert.deepEqual(sidebarIds(env), []);
  env.element('normal-sessions').handlers.click(); assert.deepEqual(sidebarIds(env), ['a','b','c']);
  assert.deepEqual(calls.map(call => JSON.parse(JSON.stringify(call))), [
    { path: '/api/sessions/a/organize', body: { action: 'archive' } }, { path: '/api/sessions/a/organize', body: { action: 'restore' } }
  ]);
});

test('active archive rejection keeps session and jobs untouched with no stop or schedule writes', async () => {
  const env = organizationSetup(), calls = [];
  env.run('state.sessions[0].running=true');
  env.context.post = async (path, body) => { calls.push({path,body}); const error = new Error('active session cannot be archived'); error.status = 409; throw error; }; env.run('api.post=post');
  env.element('archive-session').handlers.click(); await env.element('confirm-archive-session').handlers.click();
  assert.equal(calls.length, 1); assert.equal(calls[0].path, '/api/sessions/a/organize');
  assert.deepEqual(sidebarIds(env), ['a','b','c']); assert.equal(env.run('state.sessions[0].running'), true);
  assert.equal(env.run('state.workspaces.archivedSessionIds.length'), 0);
  assert.match(env.element('organization-status').textContent, /未被接受.*active session/);
  assert.equal(env.element('archive-session').disabled, false);
});

test('malformed grouping receipts lock organization and preserve exact prior state for every action', async () => {
  const cases = [ ['pin', {}], ['pin', {pinnedSessionIds:['b']}], ['pin', {pinnedSessionIds:['a', 1]}], ['pin', {pinnedSessionIds:['a','a']}], ['pin', {pinnedSessionIds:['a','']}], ['unpin', {pinnedSessionIds:['a']}], ['archive', {archivedSessionIds:[]}], ['restore', {archivedSessionIds:['a']}], ['restore', {archivedSessionIds:null}] ];
  for (const [action, receipt] of cases) {
    const env = organizationSetup(), calls = []; env.context.receipt = receipt;
    env.run("state.workspaces.pinnedSessionIds=['a']; state.workspaces.archivedSessionIds=['a']; state.organizationDialog.confirming=true");
    env.context.post = async (path, body) => { calls.push(body.action); return receipt; }; env.run('api.post=post');
    await env.run(`organizeSession('${action}')`); await env.run(`organizeSession('${action}')`);
    assert.deepEqual(calls, [action]);
    assert.equal(env.run("state.workspaces.pinnedSessionIds.join(',')"), 'a'); assert.equal(env.run("state.workspaces.archivedSessionIds.join(',')"), 'a');
    assert.match(env.element('organization-status').textContent, /无法确认.*刷新.*不会自动重试/);
    assert.equal(env.element('pin-session').disabled, true);
  }
});

test('network uncertainty stays locked through automatic reads and unlocks only after explicit valid refresh', async () => {
  const env = organizationSetup(); let writes = 0;
  env.context.post = async () => { writes++; throw new Error('connection lost'); };
  env.context.request = async () => grouping(['a']); env.run('api.post=post; api.request=request; api.sessions=async()=>({items:state.sessions})');
  await env.element('pin-session').handlers.click(); await env.run('loadSessions()');
  assert.equal(env.element('pin-session').disabled, true); assert.equal(writes, 1);
  env.context.request = async () => ({ pinnedSessionIds: ['a'], archivedSessionIds: [7] });
  env.run('api.request=request'); await env.run('loadSessions(true)'); assert.equal(env.element('pin-session').disabled, true);
  env.context.request = async () => grouping(['a']);
  env.run('api.request=request'); await env.element('refresh-sessions').handlers.click(); assert.equal(env.element('pin-session').disabled, false); assert.equal(writes, 1);
});

test('stale grouping reads before or during organize never override accepted pin and archive receipts', async () => {
  for (const action of ['pin','archive']) {
    const env = organizationSetup(), stale = deferred(), during = deferred(), writing = deferred(); let reads = 0;
    env.context.request = () => (++reads === 1 ? stale.promise : during.promise); env.context.post = () => writing.promise;
    env.run('api.request=request; api.post=post; state.organizationDialog.confirming=true');
    const loading = env.run('loadGrouping(true)'); const saving = env.run(`organizeSession('${action}')`); const second = env.run('loadGrouping(true)');
    writing.resolve(action === 'pin' ? {pinnedSessionIds:['a']} : {archivedSessionIds:['a']}); await saving;
    during.resolve(grouping()); stale.resolve(grouping()); await Promise.all([loading, second]);
    assert.equal(env.run(action === 'pin' ? "state.workspaces.pinnedSessionIds.includes('a')" : "state.workspaces.archivedSessionIds.includes('a')"), true);
  }
});

test('newest grouping read wins and stale failures cannot replace current feedback', async () => {
  const env = organizationSetup(), old = deferred(), latest = deferred(); let count = 0;
  env.context.request = () => (++count === 1 ? old.promise : latest.promise); env.run('api.request=request');
  const first = env.run('loadGrouping()'), second = env.run('loadGrouping()');
  latest.resolve(grouping(['c'], ['a'])); await second;
  env.run("feedback('current feedback')"); old.reject(new Error('stale failure')); await first;
  assert.equal(env.run("state.workspaces.pinnedSessionIds.join(',')"), 'c'); assert.equal(env.element('feedback').textContent, 'current feedback');
});

test('workspace manager refresh and writes retain grouping flags and keep operations independent', async () => {
  const env = organizationSetup(); env.context.workspace = workspaceFixture();
  env.context.request = async () => grouping(['b'], ['c'], [workspaceFixture()]);
  env.context.post = async () => ({workspace:workspaceFixture('Renamed')});
  env.run('api.request=request; api.post=post'); await env.run('refreshWorkspaces()');
  assert.equal(env.run("state.workspaces.items[0].workspaceId"), 'w/one');
  env.context.request = async () => ({items:[workspaceFixture('Renamed')]});
  env.run('api.request=request'); await env.run("renameWorkspace('w/one','Renamed')");
  assert.equal(env.run("state.workspaces.pinnedSessionIds.join(',')"), 'b'); assert.equal(env.run("state.workspaces.archivedSessionIds.join(',')"), 'c');
  env.context.post = async () => {throw new Error('lost')}; env.run('api.post=post'); await env.element('pin-session').handlers.click();
  assert.equal(env.run("state.workspaces.organization.get('a').uncertain"), true);
  env.context.post = async () => ({workspace:workspaceFixture('Independent')}); env.context.request = async () => ({items:[workspaceFixture('Independent')]}); env.run('api.post=post; api.request=request'); await env.run("renameWorkspace('w/one','Independent')");
  assert.equal(env.run("state.workspaces.items[0].title"), 'Independent');
  assert.equal(env.run("state.workspaces.organization.get('a').uncertain"), true);
});

test('selected unlisted child can be organized and late receipt does not retarget another session dialog', async () => {
  const env = organizationSetup(), pending = deferred(), paths = [];
  env.context.history = async id => childSnapshot(id === 'a' ? [childEntry('child/1','Unlisted <child>')] : []);
  env.context.post = (path, body) => {paths.push(path); return pending.promise;};
  childStream(env,id=>env.context.history(id));env.run('api.history=history; api.post=post'); await env.run("selectSession('a')"); await env.run("openChild('child/1')");
  env.element('organize-session').handlers.click(); assert.equal(env.element('organization-session-name').textContent, 'Unlisted <child>');
  const saving = env.element('pin-session').handlers.click(); env.element('cancel-organization').handlers.click();
  await env.run("selectSession('b')"); env.element('organize-session').handlers.click();
  pending.resolve({pinnedSessionIds:['child/1']}); await saving;
  assert.deepEqual(paths, ['/api/sessions/child%2F1/organize']); assert.equal(env.run('state.selected'), 'b');
  assert.equal(env.element('organization-session-name').textContent, 'B'); assert.equal(env.element('pin-session').textContent, '置顶会话');
  assert.equal(env.run("state.workspaces.pinnedSessionIds[0]"), 'child/1'); assert.deepEqual(sidebarIds(env), ['a','b','c']);
});

test('grouping metadata failure preserves known flags and does not disconnect or invent a successful read', async () => {
  const env = organizationSetup();
  env.run("state.workspaces.pinnedSessionIds=['c']; state.workspaces.archivedSessionIds=['b']; api.sessions=async()=>({items:state.sessions})");
  env.context.request = async () => ({items:[], pinnedSessionIds:[], archivedSessionIds:[42]}); env.run('api.request=request');
  await env.run('loadSessions(true)'); assert.deepEqual(sidebarIds(env), ['c','a']);
  assert.equal(env.run('state.connected'), true); assert.match(env.element('feedback').textContent, /会话分组加载失败/);
});

test('organization markup names archive confirmation and restore actions without a stop action', async () => {
  const html = await readFile(new URL('../web/public/index.html', import.meta.url), 'utf8');
  const dialog = html.slice(html.indexOf('<dialog id="organization-dialog"'), html.indexOf('<dialog id="workspace-dialog"'));
  assert.match(html, /id="normal-sessions"[^>]*aria-pressed="true"/); assert.match(html, /id="archived-sessions"/);
  assert.match(dialog, /id="confirm-archive-session"[^>]*>确认归档此会话/); assert.match(dialog, /id="restore-session"[^>]*>恢复此会话/);
  assert.doesNotMatch(dialog, /stop|停止|删除/);
});


function childControlsSetup() {
  const env = setup();
  env.run("state.connected=true; state.selected='parent/1'; state.projectionValues={subagentCatalog:[{id:'child/1',label:'<b>Child</b>',mode:'continuable'},{id:'child/2',mode:'continuable'},{id:'external',mode:'external'},{id:'once',mode:'one-shot'},{id:'unknown',mode:'unknown'}]}; renderChildren(); openChildControls('parent/1','child/1')");
  env.draft = (text, delivery = 'queue') => { env.element('child-prompt').value = text; env.element('child-prompt').handlers.input(); env.element('child-delivery').value = delivery; env.element('child-delivery').handlers.change(); };
  env.send = () => env.element('child-prompt-form').handlers.submit({ preventDefault() {} });
  return env;
}

test('child control buttons only expose current continuable entries while preserving navigation selectors and safe labels', () => {
  const { element, run } = childControlsSetup();
  const rows = element('children-list').children;
  assert.deepEqual(rows.map(row => row.children.length), [2, 2, 1, 1, 1]);
  assert.equal(rows[0].children[0].className, 'child-session'); assert.equal(rows[0].children[1].className, 'child-controls');
  assert.equal(element('child-control-name').textContent, '<b>Child</b>'); assert.equal(element('child-control-name').children.length, 0);
  run("closeChildControls(); openChildControls('parent/1','external')"); assert.equal(run('state.childDialog'), null);
  run("openChildControls('wrong-parent','child/1')"); assert.equal(run('state.childDialog'), null);
  const stale = rows[0].children[1]; run('state.projectionValues={subagentCatalog:[]}; renderChildren()'); stale.handlers.click();
  assert.equal(run('state.childDialog'), null);
});

test('child drafts retain exact text and explicit delivery per parent and child without automatic writes', async () => {
  const env = childControlsSetup(), calls = []; env.context.post = async (...args) => { calls.push(args); return { messageId: 'm1' }; }; env.run('api.post=post');
  assert.equal(env.element('child-delivery').value, 'queue'); env.draft('first draft', 'steer');
  env.run("closeChildControls(); openChildControls('parent/1','child/2')"); assert.equal(env.element('child-prompt').value, ''); assert.equal(env.element('child-delivery').value, 'queue');
  env.draft('second'); env.run("closeChildControls(); openChildControls('parent/1','child/1')");
  assert.equal(env.element('child-prompt').value, 'first draft'); assert.equal(env.element('child-delivery').value, 'steer'); assert.equal(calls.length, 0);
  await env.send(); assert.equal(calls.length, 1); assert.equal(calls[0][0], '/api/sessions/parent%2F1/children/child%2F1/prompt');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0][1])), { text: 'first draft', delivery: 'steer' }); assert.equal(env.element('child-prompt').value, '');
  env.run("closeChildControls(); openChildControls('parent/1','child/2')"); assert.equal(env.element('child-prompt').value, 'second');
  env.run("closeChildControls(); state.selected='another-parent'; openChildControls('another-parent','child/1')"); assert.equal(env.element('child-prompt').value, '');
});

test('child prompt validates text length and delivery and suppresses duplicate submissions', async () => {
  const env = childControlsSetup(), pending = deferred(), calls = []; env.context.post = (...args) => { calls.push(args); return pending.promise; }; env.run('api.post=post');
  for (const [text, delivery] of [['  ', 'queue'], ['x'.repeat(16001), 'queue'], ['valid', 'invented']]) { env.draft(text, delivery); await env.send(); }
  assert.equal(calls.length, 0);
  env.draft('x'.repeat(16000)); const first = env.send(); await env.send(); assert.equal(calls.length, 1); assert.equal(env.element('send-child-prompt').disabled, true);
  pending.resolve({ messageId: 'accepted-id' }); await first; assert.equal(env.element('child-prompt').value, '');
});

test('child interrupt requires two explicit steps and receipt never invents a stopped status', async () => {
  const env = childControlsSetup(), calls = []; env.context.post = async (...args) => { calls.push(args); return { accepted: true }; }; env.run("api.post=post; state.sessions=[{id:'child/1',running:true}]; renderChildren()");
  await env.element('confirm-child-interrupt').handlers.click(); assert.equal(calls.length, 0);
  env.element('prepare-child-interrupt').handlers.click(); assert.equal(calls.length, 0); assert.equal(env.element('child-interrupt-confirmation').hidden, false);
  await env.element('confirm-child-interrupt').handlers.click(); assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/api/sessions/parent%2F1/children/child%2F1/interrupt'); assert.deepEqual(JSON.parse(JSON.stringify(calls[0][1])), {});
  assert.match(env.element('child-control-status').textContent, /已受理.*不代表已经停止/); assert.equal(env.run("state.childAccess.checkpoints.get('child/1').state"), 'running');assert.equal(env.run('state.sessions.length'),0);
  assert.match(allText(env.element('children-list')), /运行中/); assert.equal(env.element('child-interrupt-confirmation').hidden, true);
});

test('child definite prompt rejection keeps its draft editable', async () => {
  const env = childControlsSetup(); env.context.post = async () => { throw Object.assign(new Error('not resumable'), { status: 409 }); }; env.run('api.post=post'); env.draft('retain this', 'steer');
  await env.send(); assert.equal(env.element('child-prompt').value, 'retain this'); assert.equal(env.element('child-prompt').disabled, false); assert.match(env.element('child-control-status').textContent, /未被接受/);
});

test('child uncertain prompt receipts persist across reopen and lock only the prompt operation', async () => {
  for (const outcome of [null, {}, { messageId: '' }, { messageId: '  ' }, { messageId: 4 }, new Error('network'), Object.assign(new Error('server'), { status: 503 })]) {
    const env = childControlsSetup(); let calls = 0; env.context.post = async () => { calls++; if (outcome instanceof Error) throw outcome; return outcome; }; env.run('api.post=post'); env.draft('keep uncertain');
    await env.send(); assert.equal(env.element('child-prompt').disabled, true); assert.match(env.element('child-control-status').textContent, /先打开子会话历史检查.*重新加载页面/);
    env.run("closeChildControls(); openChildControls('parent/1','child/1')"); await env.send(); assert.equal(calls, 1); assert.equal(env.element('child-prompt').value, 'keep uncertain'); assert.equal(env.element('child-prompt').disabled, true);
    assert.equal(env.element('prepare-child-interrupt').disabled, false);
    env.run("closeChildControls(); openChildControls('parent/1','child/2')"); assert.equal(env.element('child-prompt').disabled, false);
  }
});

test('child malformed interrupt receipts stay locked across reopen and never clear prompt draft', async () => {
  for (const outcome of [{}, { accepted: false }, { accepted: 'true' }]) {
    const env = childControlsSetup(); env.context.post = async () => outcome; env.run('api.post=post'); env.draft('draft');
    env.element('prepare-child-interrupt').handlers.click(); await env.element('confirm-child-interrupt').handlers.click();
    env.run("closeChildControls(); openChildControls('parent/1','child/1')"); assert.equal(env.element('prepare-child-interrupt').disabled, true); assert.equal(env.element('child-prompt').disabled, false); assert.equal(env.element('child-prompt').value, 'draft');
  }
});

test('late child acceptance clears only the unedited matching draft across dialogs and leaves another child untouched', async () => {
  const env = childControlsSetup(), pending = deferred(); env.context.post = () => pending.promise; env.run('api.post=post'); env.draft('send me'); const sending = env.send();
  env.run("closeChildControls(); openChildControls('parent/1','child/2')"); env.draft('other draft'); const status = env.element('child-control-status').textContent;
  pending.resolve({ messageId: 'm1' }); await sending; assert.equal(env.element('child-prompt').value, 'other draft'); assert.equal(env.element('child-control-status').textContent, status);
  env.run("closeChildControls(); openChildControls('parent/1','child/1')"); assert.equal(env.element('child-prompt').value, '');
});

test('late child acceptance preserves edited draft even if user reverted its text and reopened dialog', async () => {
  const env = childControlsSetup(), pending = deferred(); env.context.post = () => pending.promise; env.run('api.post=post'); env.draft('original'); const sending = env.send();
  env.draft('changed'); env.draft('original'); env.run("closeChildControls(); openChildControls('parent/1','child/1')");
  pending.resolve({ messageId: 'm1' }); await sending; assert.equal(env.element('child-prompt').value, 'original');
});

test('late child errors cannot change another dialog and current catalog removal blocks writes', async () => {
  const env = childControlsSetup(), pending = deferred(); env.context.post = () => pending.promise; env.run('api.post=post'); env.draft('pending'); const sending = env.send();
  env.run("closeChildControls(); openChildControls('parent/1','child/2')"); const before = env.element('child-control-status').textContent;
  pending.reject(new Error('uncertain')); await sending; assert.equal(env.element('child-control-status').textContent, before);
  env.run('state.projectionValues={subagentCatalog:[]}; renderChildren()'); assert.equal(env.element('send-child-prompt').disabled, true);
  let calls = 0; env.context.post = async () => { calls++; return { messageId: 'm1' }; }; env.run('api.post=post'); env.draft('blocked'); await env.send(); assert.equal(calls, 0);
});

test('child dialog closes on session switch and disconnect, preserving drafts and issuing no writes', async () => {
  const env = childControlsSetup(); let calls = 0; env.context.post = async () => { calls++; return { messageId: 'm1' }; }; env.run('api.post=post; api.history=async()=>({records:[]})'); env.draft('keep');
  await env.run("selectSession('another')"); assert.equal(env.element('child-control-dialog').open, false); assert.equal(env.run('state.childDialog'), null);
  env.run("state.selected='parent/1'; state.projectionValues={subagentCatalog:[{id:'child/1',mode:'continuable'}]}; openChildControls('parent/1','child/1')"); assert.equal(env.element('child-prompt').value, 'keep');
  env.run('status(false)'); assert.equal(env.element('child-control-dialog').open, false); await env.send(); assert.equal(calls, 0);
});

test('child control markup supplies text limits, delivery choice and two step interrupt with mobile wrapping', async () => {
  const html = await readFile(new URL('../web/public/index.html', import.meta.url), 'utf8'), css = await readFile(new URL('../web/public/style.css', import.meta.url), 'utf8');
  assert.match(html, /id="child-prompt"[^>]*maxlength="16000"/); assert.match(html, /id="child-delivery"><option value="queue"/);
  for (const id of ['child-control-dialog', 'child-control-name', 'child-control-status', 'prepare-child-interrupt', 'child-interrupt-confirmation', 'confirm-child-interrupt']) assert.ok(html.includes(`id="${id}"`));
  assert.match(html, /请求被受理不代表它已经停止/); assert.match(css, /\.child-row[^}]*min-width:0/); assert.match(css, /#child-control-id,#child-control-status[^}]*overflow-wrap:anywhere/);
});


function filesSetup() {
  const env = setup(), requests = [];
  env.context.fileRequest = (path, options) => { const pending = deferred(); requests.push({ path, signal: options.signal, ...pending }); return pending.promise; };
  env.run("state.connected=true; state.selected='s/1'; api.request=fileRequest");
  env.requests = requests; return env;
}
const directoryFixture = (path = '', entries = [{ name: 'src', type: 'directory' }, { name: '<file>.txt', type: 'file', size: 12 }, { name: 'link', type: 'other' }]) => ({ path, entries, truncated: false });
const filePageFixture = (offset = 1, version = 'v1', text = '<script>alert(1)</script>', lines = 200, eof = false) => ({ absolutePath: 'C:/project/<file>.txt', version, offset, text, lines, eof });
async function listedFiles() {
  const env = filesSetup(); const opening = env.run('openFiles()'); env.requests[0].resolve(directoryFixture()); await opening; return env;
}

test('file dialog uses original encoded read routes and listing-relative entry paths without writes', async () => {
  const env = await listedFiles(); const { requests, element, run } = env;
  assert.equal(requests[0].path, '/api/sessions/s%2F1/directory?path=');
  assert.equal(element('files-path').textContent, '（根目录）');
  assert.equal(element('files-list').children[2].disabled, true);
  const child = element('files-list').children[0].handlers.click();
  assert.equal(requests[1].path, '/api/sessions/s%2F1/directory?path=src');
  requests[1].resolve({ ...directoryFixture('src', [{ name: 'a & b.js', type: 'file' }]), truncated: true }); await child;
  assert.equal(element('files-truncated').hidden, false);
  const read = element('files-list').children[0].handlers.click();
  assert.equal(requests[2].path, '/api/sessions/s%2F1/file?path=src%2Fa+%26+b.js&offset=1');
  requests[2].resolve(filePageFixture()); await read;
  assert.equal(element('files-text').textContent, '<script>alert(1)</script>');
  assert.equal(element('files-text').children.length, 0);
  const count = requests.length; await run("openFileEntry('C:/secret')"); assert.equal(requests.length, count);
  const back = element('files-back').handlers.click(); assert.equal(requests.at(-1).path, '/api/sessions/s%2F1/directory?path=');
  requests.at(-1).resolve(directoryFixture()); await back;
});

test('file paging replaces content, uses returned lines, and explains changed versions with first-page reset', async () => {
  const { run, requests, element } = await listedFiles();
  const first = element('files-list').children[1].handlers.click(); requests[1].resolve(filePageFixture(1, 'v1', 'first', 75)); await first;
  assert.equal(element('files-prev').disabled, true);
  const next = element('files-next').handlers.click(); assert.match(requests[2].path, /offset=76$/);
  assert.equal(element('files-next').disabled, true); assert.equal(element('files-text').textContent, '');
  requests[2].resolve(filePageFixture(76, 'v2', 'new standalone', 12, true)); await next;
  assert.equal(element('files-text').textContent, 'new standalone'); assert.equal(element('files-version-warning').hidden, false);
  assert.equal(element('files-next').disabled, true); assert.match(element('files-page').textContent, /76–87.*文件结束/);
  const reset = element('files-first').handlers.click(); assert.match(requests[3].path, /offset=1$/);
  requests[3].resolve(filePageFixture(1, 'v2', 'fresh start', 1, true)); await reset;
  assert.equal(element('files-version-warning').hidden, true); assert.equal(element('files-text').textContent, 'fresh start');
});

test('new file targets abort older reads and stale success or errors cannot change current content or controls', async () => {
  const { run, requests, element } = await listedFiles();
  const first = run("openFileEntry('<file>.txt')");
  const second = run("openFileEntry('<file>.txt', 201)");
  assert.equal(requests[1].signal.aborted, true);
  requests[2].resolve(filePageFixture(201, 'v2', 'newest')); await second;
  requests[1].reject(new Error('stale error')); await first;
  assert.equal(element('files-text').textContent, 'newest'); assert.equal(element('files-status').textContent, '只读预览');
  const older = run("openFileEntry('<file>.txt', 401)");
  const directory = element('files-list').children[0].handlers.click(); assert.equal(requests[3].signal.aborted, true);
  requests[4].resolve(directoryFixture('src', [])); await directory;
  requests[3].resolve(filePageFixture(401, 'v3', 'stale success')); await older;
  assert.equal(element('files-detail').hidden, true); assert.equal(element('files-text').textContent, ''); assert.equal(element('files-path').textContent, 'src');
});

test('directory generations ignore stale failures and preserve new list and predictable loading', async () => {
  const { run, requests, element } = filesSetup();
  const root = run('openFiles()'); const next = run("openFileDirectory('src')");
  assert.equal(requests[0].signal.aborted, true); assert.equal(element('files-refresh').disabled, true);
  requests[1].resolve(directoryFixture('src', [])); await next;
  requests[0].reject(new Error('old directory failure')); await root;
  assert.equal(element('files-path').textContent, 'src'); assert.equal(element('files-directory-status').textContent, '此目录为空。');
  assert.equal(element('files-refresh').disabled, false); assert.equal(element('files-back').disabled, false);
});

test('file errors retain directory navigation and large text is bounded to one Mi characters', async () => {
  const { requests, element } = await listedFiles();
  const read = element('files-list').children[1].handlers.click();
  requests[1].reject(Object.assign(new Error('二进制文件不能作为文本预览'), { code: 'workspace-file/not-text', status: 400 })); await read;
  assert.match(element('files-status').textContent, /二进制文件不能作为文本预览/); assert.equal(element('files-next').disabled, true);
  assert.equal(element('files-list').children[0].disabled, false);
  const again = element('files-list').children[1].handlers.click(); requests[2].resolve(filePageFixture(1, 'v1', 'x'.repeat(1024 * 1024 + 99), 1, true)); await again;
  assert.equal(element('files-text').textContent.length, 1024 * 1024); assert.match(element('files-status').textContent, /截断/);
});

test('close, disconnect and selected session switch abort file requests and ignore late responses', async () => {
  for (const action of ['closeFiles()', "status(false, 'offline')", "selectSession('other')"]) {
    const { run, requests, element } = await listedFiles();
    const reading = element('files-list').children[1].handlers.click();
    run("api.history=async()=>({records:[]}); api.sessions=async()=>({items:[]})");
    await run(action); assert.equal(requests[1].signal.aborted, true); assert.equal(element('files-dialog').open, false);
    const statusText = element('files-status').textContent;
    requests[1].reject(new Error('late rejected')); await reading;
    assert.equal(element('files-status').textContent, statusText); assert.equal(run('state.filesDialog'), null);
  }
});

test('file markup supplies read-only navigation, version explanation, safe text and mobile wrapping', async () => {
  const html = await readFile(new URL('../web/public/index.html', import.meta.url), 'utf8');
  const css = await readFile(new URL('../web/public/style.css', import.meta.url), 'utf8');
  assert.match(html, /id="open-files"[^>]*aria-controls="files-dialog"[^>]*>文件/);
  assert.match(html, /id="files-version-warning"[^>]*>文件已变化。.*未拼接旧内容/);
  assert.match(html, /<pre id="files-text" tabindex="0" aria-label="文件文本">/);
  const dialog = html.slice(html.indexOf('<dialog id="files-dialog"'));
  assert.doesNotMatch(dialog, /<input|<textarea|download|contenteditable/);
  assert.match(css, /#files-dialog button\{min-height:44px\}/);
  assert.match(css, /#files-text\{[^}]*overflow-wrap:anywhere[^}]*max-height:38dvh[^}]*overflow:auto/);
  assert.match(css, /@media\(max-width:700px\)\{#files-dialog\{[^}]*max-height:calc\(100dvh - 24px\)/);
});


const boardTask = (id, patch = {}) => ({ id, title: 'Task ' + id, description: 'Description ' + id, prompt: 'Prompt ' + id, status: 'todo', createdAt: 10, updatedAt: 20, executions: [], ...patch });
const boardSnapshot = (tasks, revision = 1) => ({ schemaVersion: 6, revision, tasks, scheduler: { timeZone: 'Asia/Shanghai' }, power: { platform: 'win32', phase: 'idle', enabled: true, runningSessions: 0, armedSchedules: 0, sessionStateKnown: true } });
async function boardSetup(snapshot = boardSnapshot([boardTask('one')])) {
  const env = setup(); env.context.snapshot = snapshot; env.context.calls = [];
  env.run("state.connected=true; state.csrf='csrf-before'; api.request=async(path, options)=>{ calls.push({path, options}); return snapshot; }");
  await env.run('openTaskBoard()'); return env;
}

test('task board opens only on demand and filters real task status, title description id and explicit archived inclusion locally', async () => {
  const env = setup(); env.context.calls = []; env.context.snapshot = boardSnapshot([
    boardTask('abc-id', { title: 'ALPHA', status: 'done' }), boardTask('two', { description: 'Unique needle', status: 'running' }), boardTask('old', { archivedAt: 0 })
  ]);
  env.run("state.connected=true; api.request=async(path)=>{ calls.push(path); return snapshot; }");
  assert.equal(env.context.calls.length, 0);
  await env.run('openTaskBoard()'); const { element } = env;
  assert.deepEqual(element('task-board-list').children.map(row => row.dataset.taskId), ['abc-id', 'two']);
  for (const [query, id] of [['alpha', 'abc-id'], ['NEEDLE', 'two'], ['ABC-ID', 'abc-id']]) {
    element('task-board-query').value = query; element('task-board-query').handlers.input();
    assert.equal(element('task-board-list').children[0].dataset.taskId, id);
  }
  element('task-board-query').value = ''; element('task-board-status-filter').value = 'running'; element('task-board-status-filter').handlers.change();
  assert.deepEqual(element('task-board-list').children.map(row => row.dataset.taskId), ['two']);
  element('task-board-status-filter').value = ''; element('task-board-include-archived').checked = true; element('task-board-include-archived').handlers.change();
  assert.deepEqual(element('task-board-list').children.map(row => row.dataset.taskId), ['abc-id', 'two', 'old']);
  assert.deepEqual([...env.context.calls], ['/api/task-board']);
});

test('task board detail and latest-first execution history are literal text with declaration and actual result labels', async () => {
  const attack = '<img src=x onerror=alert(1)>';
  const env = await boardSetup(boardSnapshot([boardTask('safe', { title: attack, description: attack, prompt: attack, status: 'done', executions: [
    { id: 'old', startedAt: 1, endedAt: 2, result: 'failed', error: attack },
    { id: 'external', startedAt: 3, endedAt: 4, result: 'succeeded', external: true, summary: { text: attack, seq: 14 } },
    { id: 'open', startedAt: 5, sessionId: 'not-in-session-list' }
  ] })]));
  env.element('task-board-list').children[0].handlers.click();
  const detail = env.element('task-board-detail'); const text = allText(detail);
  assert.match(text, /任务状态（看板声明） 已完成/); assert.match(text, /执行结果 失败/); assert.match(text, /执行结果 成功/);
  assert.match(text, /未结束（尚无最终结果）/); assert.match(text, /外部报告（非主机执行观测）/); assert.match(text, /摘要事件序号 14/);
  assert.ok(text.includes(attack));
  const rows = detail.children.filter(row => row.className === 'task-board-execution');
  assert.deepEqual(rows.map(row => row.dataset.executionId), ['open', 'external', 'old']);
  const descendants = el => [el, ...el.children.flatMap(descendants)];
  assert.equal(descendants(detail).some(el => el.tagName === 'img' || el.tagName === 'script' || el.innerHTML), false);
  assert.equal(rows[1].querySelectorAll('button').length, 0);
});

test('task board running or done without execution remains an explicit declaration without invented successful execution', async () => {
  const env = await boardSetup(boardSnapshot([boardTask('declared', { status: 'running' })]));
  env.element('task-board-list').children[0].handlers.click();
  const text = allText(env.element('task-board-detail'));
  assert.match(text, /任务状态（看板声明） 进行中/); assert.match(text, /暂无执行记录/); assert.doesNotMatch(text, /执行结果 成功/);
});

test('task board execution opens actual unlisted session through selectSession and closes the dialog preserving current draft', async () => {
  const env = await boardSetup(boardSnapshot([boardTask('one', { executions: [{ id: 'e', sessionId: 'actual/session', startedAt: 1 }] })]));
  env.run("state.selected='original'; api.history=async()=>({records:[]})"); env.element('prompt').value = 'keep my draft';
  env.element('task-board-list').children[0].handlers.click();
  const execution = env.element('task-board-detail').children.find(row => row.className === 'task-board-execution');
  await execution.querySelectorAll('button')[0].handlers.click();
  assert.equal(env.run('state.selected'), 'actual/session'); assert.equal(env.run("state.drafts.get('original')"), 'keep my draft');
  assert.equal(env.run('state.taskBoardDialog'), null); assert.equal(env.element('task-board-dialog').open, false);
});

test('task board manual refresh aborts older requests and newest success wins with selected detail retained', async () => {
  const env = await boardSetup(); env.element('task-board-list').children[0].handlers.click();
  const requests = []; env.context.request = (path, options) => { const item = deferred(); requests.push({ ...item, options }); return item.promise; }; env.run('api.request=request');
  const older = env.run('refreshTaskBoard()'), newer = env.run('refreshTaskBoard()');
  assert.equal(requests[0].options.signal.aborted, true);
  requests[1].resolve(boardSnapshot([boardTask('one', { title: 'new detail' })], 3)); await newer;
  requests[0].resolve(boardSnapshot([boardTask('obsolete')], 2)); await older;
  assert.equal(env.run('state.taskBoardDialog.snapshot.revision'), 3);
  assert.equal(env.run('state.taskBoardDialog.selected'), 'one'); assert.match(allText(env.element('task-board-detail')), /new detail/);
  assert.doesNotMatch(allText(env.element('task-board-list')), /obsolete/);
});

test('task board latest refresh failure visibly retains stale data while older failure cannot overwrite a later success', async () => {
  const env = await boardSetup(); env.element('task-board-list').children[0].handlers.click();
  const requests = []; env.context.request = () => { const item = deferred(); requests.push(item); return item.promise; }; env.run('api.request=request');
  const failing = env.run('refreshTaskBoard()'); requests[0].reject(new Error('offline board')); await failing;
  assert.match(env.element('task-board-status').textContent, /offline board.*过期快照/); assert.match(env.element('task-board-status').className, /task-board-stale/);
  assert.equal(env.run('state.taskBoardDialog.selected'), 'one'); assert.equal(env.run('state.connected'), true); assert.equal(env.run('state.csrf'), 'csrf-before');
  const older = env.run('refreshTaskBoard()'), newer = env.run('refreshTaskBoard()');
  requests[2].resolve(boardSnapshot([boardTask('one')], 4)); await newer;
  requests[1].reject(new Error('late failure')); await older;
  assert.equal(env.run('state.taskBoardDialog.stale'), false); assert.doesNotMatch(env.element('task-board-status').textContent, /过期|late failure/);
  const remove = env.run('refreshTaskBoard()'); requests[3].resolve(boardSnapshot([], 5)); await remove;
  assert.equal(env.run('state.taskBoardDialog.selected'), null); assert.match(allText(env.element('task-board-detail')), /选择任务/);
});

test('task board close, native dismissal and disconnect abort requests and reject late success or failure across reopen', async () => {
  for (const action of ['closeTaskBoard()', "$('task-board-dialog').handlers.cancel({preventDefault(){}})", "status(false, 'disconnected')"]) {
    const env = await boardSetup(); const requests = [];
    env.context.request = (path, options) => { const item = deferred(); requests.push({ ...item, options }); return item.promise; }; env.run('api.request=request');
    const old = env.run('refreshTaskBoard()'); env.run(action);
    assert.equal(requests[0].options.signal.aborted, true); assert.equal(env.run('state.taskBoardDialog'), null);
    env.run('state.connected=true'); const next = env.run('openTaskBoard()'); requests[1].resolve(boardSnapshot([boardTask('fresh')], 8)); await next;
    requests[0].resolve(boardSnapshot([boardTask('late')], 99)); await old;
    assert.equal(env.run('state.taskBoardDialog.snapshot.revision'), 8); assert.match(allText(env.element('task-board-list')), /fresh/);
  }
});

test('task board not-mounted forbidden and malformed reads stay local with no model calls or writes', async () => {
  for (const code of ['board_not_mounted', 'board_forbidden', 'board_protocol']) {
    const env = setup(); const paths = []; env.context.request = async path => { paths.push(path); const error = new Error('board read failed'); error.code = code; throw error; };
    env.run("state.connected=true; state.selected='untouched'; state.csrf='keep'; api.request=request; api.post=()=>{throw new Error('write forbidden')}");
    await env.run('openTaskBoard()');
    assert.deepEqual(paths, ['/api/task-board']); assert.equal(env.run('state.connected'), true); assert.equal(env.run('state.csrf'), 'keep'); assert.equal(env.run('state.selected'), 'untouched');
    assert.match(env.element('task-board-status').textContent, code === 'board_not_mounted' ? /未挂载/ : code === 'board_forbidden' ? /无权/ : /刷新失败/);
  }
  const env = await boardSetup(); env.context.bad = { items: [] }; env.run('api.request=async()=>bad'); await env.run('refreshTaskBoard()');
  assert.match(env.element('task-board-status').textContent, /格式无效.*过期快照/);
});

test('task board shows only stored schedule fields and scheduler time zone fallback for cron and once', async () => {
  const env = await boardSetup(boardSnapshot([
    boardTask('cron', { schedule: { enabled: true, mode: 'cron', cron: '0 9 * * *', nextRunAt: 1767229200000, runCount: 2, maxRuns: 5, skippedAt: 1767225600000, skippedReason: 'busy' } }),
    boardTask('once', { schedule: { enabled: false, mode: 'once', at: 1767225600000, timeZone: 'UTC', runCount: 1, endedAt: 1767225700000, endedReason: 'fired' } })
  ]));
  env.element('task-board-list').children[0].handlers.click(); let text = allText(env.element('task-board-detail'));
  assert.match(text, /循环（cron）/); assert.ok(text.includes('0 9 * * *')); assert.ok(text.includes('Asia/Shanghai')); assert.match(text, /排程执行次数上限 5/); assert.match(text, /跳过原因 busy/);
  env.element('task-board-list').children[1].handlers.click(); text = allText(env.element('task-board-detail'));
  assert.match(text, /单次（once）/); assert.match(text, /启用 否/); assert.match(text, /时区 UTC/); assert.match(text, /计划时间/); assert.match(text, /停止原因 fired/); assert.doesNotMatch(text, /下次触发|Cron|排程执行次数上限/);
});

test('task board mobile entry releases sidebar focus trap and closes to visible menu with labelled filters and wrapping layout', async () => {
  const env = setup(); env.context.snapshot = boardSnapshot([]); env.run("window.matchMedia=()=>({matches:true}); state.connected=true; api.request=async()=>snapshot; openSidebar()");
  assert.equal(env.element('main').inert, true);
  await env.run('openTaskBoard()'); assert.equal(env.element('main').inert, false); assert.equal(env.element('sidebar').classList.contains('open'), false);
  env.run('closeTaskBoard()'); assert.equal(env.document.activeElement, env.element('open-sidebar'));
  const html = await readFile(new URL('../web/public/index.html', import.meta.url), 'utf8'); const css = await readFile(new URL('../web/public/style.css', import.meta.url), 'utf8');
  assert.match(html, /id="open-task-board"[^>]*aria-controls="task-board-dialog"/); assert.match(html, /id="task-board-dialog" aria-labelledby="task-board-title"/);
  assert.match(html, /for="task-board-query"/); assert.match(html, /id="task-board-include-archived" type="checkbox"/);
  assert.ok(css.includes('@media(max-width:700px){#task-board-dialog')); assert.ok(css.includes('.task-board-layout{grid-template-columns:minmax(0,1fr)'));
  assert.match(css, /#task-board-dialog button{min-height:44px}/); assert.match(css, /.task-board-field p,.task-board-field pre{white-space:pre-wrap;overflow-wrap:anywhere/);
});


test('task board detached execution buttons cannot navigate after refresh replaces the execution record', async () => {
  const env = await boardSetup(boardSnapshot([boardTask('one', { executions: [{ id: 'e', sessionId: 'obsolete/session', startedAt: 1 }] })]));
  env.element('task-board-list').children[0].handlers.click();
  const staleButton = env.element('task-board-detail').children.find(row => row.className === 'task-board-execution').querySelectorAll('button')[0];
  env.context.nextSnapshot = boardSnapshot([boardTask('one')], 2); env.run('api.request=async()=>nextSnapshot'); await env.run('refreshTaskBoard()');
  await staleButton.handlers.click(); assert.equal(env.run('state.selected'), null); assert.equal(env.element('task-board-dialog').open, true);
});

test('task board is not refreshed by conversation polling or page visibility changes', async () => {
  const env = await boardSetup(); env.context.paths = [];
  env.context.request = async path => { env.context.paths.push(path); return { items: [], approvals: [], questions: [] }; };
  env.run('api.request=request; api.sessions=async()=>({items:[]}); api.history=async()=>({records:[]})');
  await env.run('poll()'); env.document.hidden = true; env.documentHandlers.visibilitychange(); env.document.hidden = false; env.documentHandlers.visibilitychange();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(env.context.paths.includes('/api/task-board'), false); assert.equal(env.run('state.taskBoardDialog.snapshot.revision'), 1);
});

// Model layout growth and the scroll reset caused by replacing conversation nodes.
function conversationViewport(env) {
  const root = env.element('conversation'); root.clientHeight = 200;
  Object.defineProperty(root, 'scrollHeight', { get() { return this.children.length * 300; } });
  root.replaceChildren = function (...items) { this.children = items; this.scrollTop = 0; };
  return root;
}

test('reading older messages preserves position across new messages and live chunks until jump latest is clicked', () => {
  const env = setup(); const root = conversationViewport(env); const source = startFeed(env);
  const control = env.element('jump-latest');
  source.emit('frame', snapshot(3, [durable(1, 'first'), durable(2, 'second'), durable(3, 'third')]));
  root.scrollTop = 120; root.handlers.scroll();
  assert.equal(control.hidden, false); assert.equal(control.textContent, '回到最新消息');
  source.emit('frame', durable(4, 'new arrival'));
  assert.equal(root.scrollTop, 120); assert.equal(control.hidden, false);
  stream(source, { type: 'start', attemptId: 'try', revision: 1, startedAfterSeq: 4, turn: 1, step: 1 });
  stream(source, { type: 'chunk', attemptId: 'try', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: 'live reply' } });
  assert.equal(root.scrollTop, 120); assert.equal(control.hidden, false);
  assert.match(allText(root), /new arrival.*live reply/);
  control.handlers.click();
  assert.equal(root.scrollTop, root.scrollHeight); assert.equal(control.hidden, true);
  root.scrollTop = root.scrollHeight - root.clientHeight - 100; root.handlers.scroll();
  assert.equal(control.hidden, true);
  root.scrollTop--; root.handlers.scroll(); assert.equal(control.hidden, false);
  env.run('state.selected=null'); root.handlers.scroll(); assert.equal(control.hidden, true);
});

test('streaming near the bottom follows new content and keeps jump latest hidden', () => {
  const env = setup(); const root = conversationViewport(env); const source = startFeed(env);
  source.emit('frame', snapshot(2, [durable(1, 'first'), durable(2, 'second')]));
  root.scrollTop = root.scrollHeight - root.clientHeight - 50; root.handlers.scroll();
  assert.equal(env.element('jump-latest').hidden, true);
  stream(source, { type: 'start', attemptId: 'try', revision: 1, startedAfterSeq: 2, turn: 1, step: 1 });
  stream(source, { type: 'chunk', attemptId: 'try', revision: 2, index: 0, chunk: { type: 'text-delta', index: 0, text: 'live' } });
  assert.equal(root.scrollTop, root.scrollHeight); assert.equal(env.element('jump-latest').hidden, true);
  source.emit('frame', durable(3, 'another message'));
  assert.equal(root.scrollTop, root.scrollHeight); assert.equal(env.element('jump-latest').hidden, true);
});

test('session selection clears jump latest immediately and ignores old viewport metrics and stale history', async () => {
  const env = setup(); const root = conversationViewport(env); const pending = [];
  env.context.history = () => { const item = deferred(); pending.push(item); return item.promise; };
  env.run('api.history=history');
  const source = startFeed(env);
  source.emit('frame', snapshot(3, [durable(1, 'one'), durable(2, 'two'), durable(3, 'three')]));
  root.scrollTop = 0; root.handlers.scroll(); assert.equal(env.element('jump-latest').hidden, false);
  const first = env.run("selectSession('b')");
  assert.equal(env.element('jump-latest').hidden, true);
  root.handlers.scroll(); assert.equal(env.element('jump-latest').hidden, true);
  const second = env.run("selectSession('c')");
  pending[1].resolve(snapshot(2, [durable(1, 'current one'), durable(2, 'current two')])); await second;
  assert.equal(root.scrollTop, root.scrollHeight); assert.equal(env.element('jump-latest').hidden, true);
  pending[0].resolve(snapshot(3, [durable(3, 'stale history')])); await first;
  assert.doesNotMatch(allText(root), /stale history/); assert.equal(env.element('jump-latest').hidden, true);
});

test('older pagination preserves its anchor and updates jump latest while stale pages cannot affect a new selection', async () => {
  const env = setup(); const root = conversationViewport(env); const pages = [];
  const source = startFeed(env);
  source.emit('frame', snapshot(3, [durable(2, 'second'), durable(3, 'third')]));
  env.context.page = () => { const item = deferred(); pages.push(item); return item.promise; };
  env.run('api.request=page');
  root.scrollTop = 25; root.handlers.scroll();
  const loading = env.run('loadOlder()');
  pages[0].resolve({ records: [durable(1, 'first')], hasMore: true }); await loading;
  assert.equal(root.scrollTop, 325); assert.equal(env.element('jump-latest').hidden, false);
  const stale = env.run('loadOlder()');
  env.context.history = async () => snapshot(1, [durable(1, 'new session')]);
  env.run('api.history=history'); await env.run("selectSession('b')");
  const top = root.scrollTop;
  pages[1].resolve({ records: [durable(0, 'stale page')], hasMore: false }); await stale;
  assert.equal(root.scrollTop, top); assert.equal(env.element('jump-latest').hidden, true);
  assert.doesNotMatch(allText(root), /stale page/);
});


test('main session list excludes explicit subagents without hiding fork lineage or unknown ordinary sessions', () => {
  const env = setup();
  env.context.rows = [{sessionId:'main',title:'主会话'},{sessionId:'child',origin:'subagent',parentSessionId:'main',title:'子代理'},{sessionId:'fork',parentSessionId:'main',title:'分支'},{sessionId:'unknown',title:'未知来源'},{sessionId:'archived-child',origin:'subagent',title:'已归档子代理'}];
  env.run("state.sessions=rows; state.workspaces.archivedSessionIds=['archived-child']; state.workspaces.pinnedSessionIds=['child']; renderSessions()");
  assert.deepEqual(env.element('sessions').children.filter(row=>row.dataset.sessionId).map(row=>row.dataset.sessionId), ['main','fork','unknown']);
  env.run("state.sessionView='archived'; renderSessions()");
  assert.equal(env.element('sessions').children.filter(row=>row.dataset.sessionId).length,0);
  env.run("state.sessionView='normal';state.sessions=adoptChildCatalog({items:rows});renderSessions()");assert.deepEqual(env.element('sessions').children.filter(row=>row.dataset.sessionId).map(row=>row.dataset.sessionId), ['main','fork','unknown']);
});

test('missing ping route explicitly asks for console restart and does not disconnect the conversation', async () => {
  const env = setup();
  env.context.missingPing = async () => { const error = new Error('Not found'); error.status=404; throw error; };
  env.run("state.connected=true; state.selected='main'; api.request=missingPing");
  await env.run('probeLatency()');
  assert.equal(env.element('status-text').textContent,'需重启控制台');
  assert.equal(env.run('state.connected'),true);
});


test('assistant tool-call parts use standalone tool cards identical to later tool events without an empty text bubble', () => {
  const env = setup();
  env.context.records = [
    {type:'event',event:{type:'assistant/message',seq:1,data:{message:{content:[{type:'tool-call',name:'first',arguments:'{}'}]}}}},
    {type:'event',event:{type:'tool/call',seq:2,data:{name:'later',arguments:'{}'}}}
  ];
  env.run("state.selected='main'; renderHistory(records,false)");
  const rows = env.element('conversation').children;
  assert.equal(rows.length,2);
  assert.deepEqual(rows.map(row=>row.className),['tool-detail','tool-detail']);
  assert.deepEqual(rows.map(row=>row.tagName),['details','details']);
  rows[0].open=true;
  env.context.records.push({type:'event',event:{type:'assistant/message',seq:3,data:{message:{content:'完成'}}}});
  env.run('renderHistory(records,false)');
  assert.equal(env.element('conversation').children[0].open,true,'expanded call remains open when later output arrives');
  assert.equal(env.element('conversation').children[0].dataset.key,'1:call:0');
});


test('floating tools distinguish drag from click and clamp to screen while preserving toolbar actions', () => {
 const env=setup();env.element('session-tools-panel').hidden=true;
 env.run('toggleTools()');assert.equal(env.element('session-tools-panel').hidden,false);
 env.run("startToolsDrag({pointerId:1,clientX:320,clientY:600,button:0}); moveToolsDrag({pointerId:1,clientX:-500,clientY:-500,preventDefault(){}}); endToolsDrag({pointerId:1}); toggleTools()");
 assert.equal(env.element('session-tools-panel').hidden,true);assert.equal(env.run('floatingTools.x'),8);assert.equal(env.run('floatingTools.y'),8);
 env.run('toggleTools()');assert.equal(env.element('tools-fab').attributes['aria-expanded'],'true');
 env.run('closeTools(true)');assert.equal(env.document.activeElement,env.element('tools-fab'));
});

test('reply headings use actual message model and never current model selection as historical provenance', () => {
 const env=setup();env.context.records=[{type:'event',event:{type:'assistant/message',seq:1,data:{message:{source:{kind:'model',provider:'p',model:'actual-model'},content:'回复'}}}},{type:'event',event:{type:'assistant/message',seq:2,data:{message:{content:'来源未知'}}}}];
 env.run("state.projectionValues={modelSelection:{next:{provider:'p',model:'other-model'}}};renderHistory(records,false)");
 assert.equal(env.element('conversation').children[0].children[1].children[0].textContent,'actual-model');
 assert.equal(env.element('conversation').children[1].children[1].children[0].textContent,'DSH');
});


test('tool grid uses a full final row only for an odd visible count and ignores hidden parent entry', () => {
 const env=setup(),panel=env.element('session-tools-panel');
 const buttons=Array.from({length:4},()=>env.document.createElement('button'));buttons[3].hidden=true;panel.append(...buttons);
 env.run('layoutToolButtons()');assert.equal(buttons[2].classList.contains('tools-wide'),true);assert.equal(buttons[3].classList.contains('tools-wide'),false);
 buttons[3].hidden=false;env.run('layoutToolButtons()');assert.equal(buttons.some(button=>button.classList.contains('tools-wide')),false);
});

test('surface motion uses local GSAP with bounded duration and respects reduced motion preference', () => {
 const env=setup(),calls=[];env.context.fakeGsap={set:(...args)=>calls.push(['set',...args]),fromTo:(...args)=>{calls.push(['fromTo',...args]);return{kill(){calls.push(['kill']);}};}};
 env.run('window.gsap=fakeGsap;revealSurface("session",$("conversation"))');
 const tween=calls.find(call=>call[0]==='fromTo');assert.equal(tween[3].duration,.24);assert.equal(tween[3].clearProps,'opacity,transform,visibility');
 env.run('window.matchMedia=()=>({matches:true});revealSurface("session",$("conversation"))');
 assert.equal(calls.filter(call=>call[0]==='fromTo').length,1);assert.ok(calls.some(call=>call[0]==='kill'));
});


test('sidebar loads authoritative workspace memberships and safe directory headings with pins inside each workspace', async () => {
  const env = setup();
  const first = { ...workspaceFixture('<First>', 'first'), path: 'C:/<first>', sessionIds: ['a', 'c', 'archived', 'child'] };
  const second = { ...workspaceFixture('Second', 'second'), path: 'D:/second', sessionIds: ['b', 'd'] };
  env.context.request = async () => grouping(['d', 'c', 'a'], ['archived'], [first, second]);
  env.context.rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' }, { id: 'd', title: 'D' }, { id: 'archived', title: 'Archived' }, { id: 'child', origin: 'subagent', title: 'Child' }];
  env.run('api.request=request; api.sessions=async()=>({items:rows})'); await env.run('loadSessions()');
  assert.deepEqual(sidebarIds(env), ['c', 'a', 'd', 'b']);
  const headings = env.element('sessions').children.filter(row => row.className === 'session-workspace-heading');
  assert.deepEqual(headings.map(row => row.dataset.workspaceId), ['first', 'second']);
  assert.equal(headings[0].children[0].textContent, '<First>');
  assert.equal(headings[0].children[1].textContent, 'C:/<first>');
  assert.equal(headings[0].title, 'C:/<first>'); assert.equal(headings[0].children[1].title, 'C:/<first>');
  assert.equal(env.element('sessions').children.find(row => row.dataset.sessionId === 'c').children[1].textContent, '已置顶 · 会话');
  assert.equal(env.run('state.workspaces.items[1].path'), 'D:/second');
  env.element('archived-sessions').handlers.click();
  assert.deepEqual(sidebarIds(env), ['archived']); assert.match(allText(env.element('sessions')), /<First>.*C:\/<first>.*Archived/);
});

test('sidebar deduplicates repeated session rows and conflicting workspace references without guessing parent membership', () => {
  const env = setup();
  env.context.catalog = [
    { ...workspaceFixture('First', 'first'), sessionIds: ['a', 'a'] },
    { ...workspaceFixture('Second', 'second'), sessionIds: ['a', 'b'] },
    { ...workspaceFixture('Empty', 'empty'), sessionIds: [] }
  ];
  env.context.rows = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'a', title: 'duplicate A' }, { id: 'fork', parentSessionId: 'a', title: 'Fork' }, { id: 'unknown', workspaceId: 'first', title: 'Unknown' }, { id: 'child', origin: 'subagent', title: 'Child' }];
  env.run("state.workspaces.items=catalog; state.workspaces.pinnedSessionIds=['b','a']; state.sessions=rows; renderSessions()");
  assert.deepEqual(sidebarIds(env), ['a', 'b', 'fork', 'unknown']);
  const headings = env.element('sessions').children.filter(row => row.className === 'session-workspace-heading');
  assert.deepEqual(headings.map(row => row.dataset.workspaceId), ['first', 'second', '']);
  assert.equal(headings[2].children[0].textContent, '未归属工作区'); assert.equal(headings[2].children.length, 2);
  assert.doesNotMatch(allText(env.element('sessions')), /Empty|Child/);
});

test('sidebar uses directory when workspace title is empty and groups pinned archived sessions with unknown membership', () => {
  const env = setup(); env.context.catalog = [{ ...workspaceFixture('', 'first'), path: 'C:/full/path', sessionIds: ['a', 'b'] }];
  env.run("state.workspaces.items=catalog; state.sessions=[{id:'a',title:'A'},{id:'unknown',title:'Unknown'},{id:'b',title:'B'}]; state.workspaces.archivedSessionIds=['a','b','unknown']; state.workspaces.pinnedSessionIds=['b']; state.sessionView='archived'; renderSessions()");
  assert.deepEqual(sidebarIds(env), ['b', 'a', 'unknown']);
  assert.equal(env.element('sessions').children[0].children[0].textContent, 'C:/full/path');
  assert.match(allText(env.element('sessions')), /B.*已置顶.*A.*未归属工作区.*Unknown/);
  env.run("state.sessionView='normal'; renderSessions()"); assert.equal(env.element('sessions').children.length, 1); assert.match(allText(env.element('sessions')), /暂无会话/);
});

test('malformed workspace membership catalog is rejected atomically with grouping flags preserved', async () => {
  const env = organizationSetup(); env.context.catalog = [workspaceFixture('Known')];
  env.run("state.workspaces.items=catalog; state.workspaces.pinnedSessionIds=['c']");
  env.context.request = async () => grouping(['b'], ['a'], [{ ...workspaceFixture('Bad'), sessionIds: [42] }]);
  env.run('api.request=request'); assert.equal(await env.run('loadGrouping()'), false);
  assert.equal(env.run('state.workspaces.items[0].title'), 'Known'); assert.equal(env.run("state.workspaces.pinnedSessionIds.join(',')"), 'c'); assert.equal(env.run('state.workspaces.archivedSessionIds.length'), 0);
  assert.match(env.element('feedback').textContent, /工作区列表格式无效/);
});

test('grouping catalog reads started before workspace writes cannot overwrite accepted workspace metadata', async () => {
  const env = setup(), pending = deferred(); env.context.request = () => pending.promise; env.context.accepted = workspaceFixture('Accepted');
  env.run('api.request=request'); const loading = env.run('loadGrouping()');
  env.run('state.workspaces.epoch++; state.workspaces.items=[accepted]');
  pending.resolve(grouping([], [], [workspaceFixture('Stale')])); assert.equal(await loading, false);
  assert.equal(env.run('state.workspaces.items[0].title'), 'Accepted');
});


test('older workspace manager catalogs cannot overwrite newer sidebar grouping metadata', async () => {
  const env = setup(), stale = deferred(), fresh = deferred(); let reads = 0;
  env.context.request = () => ++reads === 1 ? stale.promise : fresh.promise; env.run('api.request=request');
  const manager = env.run('refreshWorkspaces()'), sidebar = env.run('loadGrouping()');
  fresh.resolve(grouping([], [], [workspaceFixture('Newer')])); assert.equal(await sidebar, true);
  stale.resolve(grouping([], [], [workspaceFixture('Older')])); assert.equal(await manager, false);
  assert.equal(env.run('state.workspaces.items[0].title'), 'Newer');
  assert.doesNotMatch(env.element('workspace-status').textContent, /已更新/);
});


test('floating tools stay relative to composer through keyboard shrink, multiline growth and restoration', () => {
 const env=setup();env.context.composerTop=600;env.element('composer').getBoundingClientRect=()=>({top:env.context.composerTop,width:360,height:140});
 env.run('window.innerHeight=844;floatingTools.composerGap=60;positionTools()');assert.equal(env.run('floatingTools.y'),540);
 env.context.composerTop=300;env.run('window.innerHeight=480;positionTools()');assert.equal(env.run('floatingTools.y'),240);
 env.context.composerTop=220;env.run('positionTools()');assert.equal(env.run('floatingTools.y')+48,208);
 env.context.composerTop=600;env.run('window.innerHeight=844;positionTools()');assert.equal(env.run('floatingTools.y'),540);
 env.run('startToolsDrag({pointerId:2,clientX:320,clientY:540,button:0});moveToolsDrag({pointerId:2,clientX:320,clientY:400,preventDefault(){}});endToolsDrag({pointerId:2})');
 assert.equal(env.run('floatingTools.composerGap'),200);
 env.context.composerTop=300;env.run('positionTools()');assert.equal(env.run('floatingTools.y'),100);
 env.context.composerTop=600;env.run('positionTools()');assert.equal(env.run('floatingTools.y'),400);
});

test('floating tools respect visual viewport offsets and never move down into the composer', () => {
 const env=setup();env.context.composerTop=280;env.element('composer').getBoundingClientRect=()=>({top:env.context.composerTop});
 env.run('window.visualViewport={offsetTop:20,height:300};floatingTools.composerGap=60;positionTools()');
 assert.ok(env.run('floatingTools.y')>=28);assert.ok(env.run('floatingTools.y')+48<=268);
 env.run('startToolsDrag({pointerId:3,clientX:320,clientY:220,button:0});moveToolsDrag({pointerId:3,clientX:320,clientY:900,preventDefault(){}});endToolsDrag({pointerId:3})');
 assert.equal(env.run('floatingTools.composerGap'),60);assert.equal(env.run('floatingTools.y')+48,268);
 env.context.composerTop=70;env.run('positionTools()');assert.equal(env.element('floating-tools').hidden,true,'hide when there is no unobstructed space');
 env.context.composerTop=280;env.run('positionTools()');assert.equal(env.element('floating-tools').hidden,false);
});


test('workspace groups sort by latest member activity while preserving pin order and stable ties', () => {
 const env=setup();env.context.catalog=[{...workspaceFixture('A','a'),sessionIds:['a1','a2']},{...workspaceFixture('B','b'),sessionIds:['b1']},{...workspaceFixture('C','c'),sessionIds:['c1']}];
 env.context.rows=[{id:'a1',updatedAt:10},{id:'a2',updatedAt:30},{id:'b1',updatedAt:'2026-01-02T00:00:00Z'},{id:'c1',updatedAt:'invalid'}];
 env.run("state.workspaces.items=catalog;state.workspaces.pinnedSessionIds=['a1'];state.sessions=rows;renderSessions()");
 assert.deepEqual(env.element('sessions').children.filter(row=>row.className==='session-workspace-heading').map(row=>row.dataset.workspaceId),['b','a','c']);
 assert.deepEqual(sidebarIds(env),['b1','a1','a2','c1']);
 env.context.rows[1].updatedAt=Date.parse('2026-01-03T00:00:00Z');env.run('renderSessions()');
 assert.deepEqual(env.element('sessions').children.filter(row=>row.className==='session-workspace-heading').map(row=>row.dataset.workspaceId),['a','b','c']);
 env.context.rows.forEach(row=>row.updatedAt=undefined);env.run('renderSessions()');
 assert.deepEqual(env.element('sessions').children.filter(row=>row.className==='session-workspace-heading').map(row=>row.dataset.workspaceId),['a','b','c']);
});

test('workspace collapse survives rerender, updates, archive switch and storage failure with keyboard button semantics', () => {
 const env=setup(),saved=[];env.context.localStorage={setItem:(key,value)=>saved.push([key,value])};
 env.context.catalog=[{...workspaceFixture('A','a'),sessionIds:['one','archived']}];env.context.rows=[{id:'one'},{id:'archived'}];
 env.run("state.workspaces.items=catalog;state.workspaces.archivedSessionIds=['archived'];state.sessions=rows;renderSessions()");
 let heading=env.element('sessions').children[0];assert.equal(heading.tagName,'button');assert.equal(heading.attributes['aria-expanded'],'true');
 heading.handlers.click();heading=env.element('sessions').children[0];assert.equal(heading.attributes['aria-expanded'],'false');assert.deepEqual(sidebarIds(env),[]);assert.equal(env.document.activeElement,heading);
 assert.deepEqual(JSON.parse(saved[0][1]),['workspace:a']);
 env.run("renderSessions();state.sessionView='archived';renderSessions()");assert.deepEqual(sidebarIds(env),[]);
 env.element('sessions').children[0].handlers.click();assert.deepEqual(sidebarIds(env),['archived']);
 env.context.localStorage.setItem=()=>{throw Error('disabled');};env.element('sessions').children[0].handlers.click();assert.deepEqual(sidebarIds(env),[]);
});

function nativeTunnel(env, online, retrying = true, harness) {
  env.document.documentElement.setAttribute('data-native-shell', 'android');
  env.windowHandlers['dsh-tunnel-state']({ detail: { online, retrying, harness } });
}

test('packaged console opens locally and requests data after the native tunnel is available', async () => {
  const calls = [];
  const env = setup({ packagedShell: true, fetch: async path => {
    calls.push(path);
    return { ok: true, json: async () => path === '/api/bootstrap'
      ? { csrfToken: 'fresh' }
      : { items: [], pending: [], pinnedSessionIds: [], archivedSessionIds: [] } };
  } });
  const conversation = env.element('conversation');
  assert.equal(env.run('state.tunnelOnline'), false);
  assert.equal(env.element('new-session').disabled, true);
  assert.match(allText(env.element('sessions')), /连接控制台后加载会话/);
  env.run('openUsage()');
  assert.equal(env.element('usage-panel').hidden, false);
  await env.element('refresh-page').handlers.click();
  assert.deepEqual(calls, []);
  nativeTunnel(env, true, false);
  await env.run('reconnect()');
  assert.equal(calls.filter(path => path === '/api/bootstrap').length, 1);
  assert.equal(env.run('state.connected'), true);
  assert.equal(env.element('conversation'), conversation);
});

test('native Harness choice opens the selected engine without a second picker', async () => {
  for (const [harness, piEnabled, expected] of [['dsh', true, 'dsh'], ['pi', true, 'pi'], ['pi', false, 'dsh']]) {
    const env = setup({ packagedShell: true });
    env.context.bootstrap = async () => ({ csrfToken: 'fresh', piEnabled });
    env.run(`api.bootstrap=bootstrap; loadInteractions=async()=>true;
      loadSessions=async()=>{state.sessions=[{id:'dsh-1'},{id:'pi:one'}]};loadHistory=async()=>true`);
    nativeTunnel(env, true, false, harness);
    await env.run('reconnect()');
    assert.equal(env.run('state.engine'), expected);
    assert.equal(env.run('state.selected'), expected === 'pi' ? 'pi:one' : 'dsh-1');
    assert.equal(env.element('engine-picker').hidden, true);
    if (harness === 'pi' && !piEnabled) assert.match(env.element('feedback').textContent, /未启用 pi/);
    if (piEnabled) {
      const second = expected === 'pi' ? 'dsh' : 'pi';
      await env.run(`chooseEngine('${second}')`);
      nativeTunnel(env, false, true, harness);
      nativeTunnel(env, true, false, harness);
      await env.run('reconnect()');
      assert.equal(env.run('state.engine'), second);
    }
  }
});

test('native tunnel events are gated and recovery stays in the existing surface', async () => {
  const env = setup();
  env.run("state.connected=true;state.selected='a';state.csrf='old';renderHistory([{type:'event',event:{type:'user/message',data:{content:'existing'}}}],false)");
  const conversation = env.element('conversation'), rows = conversation.children;
  conversation.scrollTop = 79; env.element('prompt').value = 'unfinished draft';
  env.windowHandlers['dsh-tunnel-state']({ detail: { online: false } });
  assert.equal(env.run('state.connected'), true);
  nativeTunnel(env, false);
  assert.equal(env.run('state.connected'), false); assert.equal(env.run('state.csrf'), null);
  assert.equal(env.element('send').disabled, true); assert.equal(env.element('notice').hidden, true);
  assert.equal(env.element('status-text').textContent, '后台重连中…');
  assert.equal(conversation.children, rows); assert.equal(conversation.scrollTop, 79);
  assert.equal(env.element('prompt').value, 'unfinished draft'); assert.equal(env.run('state.selected'), 'a');
  nativeTunnel(env, false, false);
  assert.equal(env.element('status-text').textContent, '连接已断开'); assert.equal(env.element('notice').hidden, true);
  let writes = 0; env.context.fetch = async () => { writes++; throw new Error('must not send'); };
  await assert.rejects(env.run("api.post('/api/test', {})")); assert.equal(writes, 0);
});

test('refresh during native reconnect keeps the document, draft and selected session', async () => {
  const env = setup(), boot = deferred(); let bootstraps = 0, histories = 0;
  env.context.reload = () => { throw new Error('refresh must not navigate the WebView'); };
  env.run('window.location = { reload }');
  env.run("state.connected=true;state.selected='a';state.csrf='old';state.sessions=[{id:'a'}];renderHistory([{type:'event',event:{type:'user/message',data:{content:'previous history'}}}],false)");
  env.element('prompt').value = 'keep typing'; env.element('conversation').scrollTop = 85;
  env.element('conversation').scrollHeight = 1000; env.element('conversation').clientHeight = 100;
  nativeTunnel(env, false);
  env.context.bootstrap = () => { bootstraps++; return boot.promise; };
  env.context.history = async () => { histories++; return message('fresh history'); };
  env.run("api.bootstrap=bootstrap;api.history=history;api.sessions=async()=>({items:[{id:'a'}]});api.request=async path=>path==='/api/interactions'?{pending:[]}:path==='/api/workspaces'?{items:[],pinnedSessionIds:[],archivedSessionIds:[]}:{ok:true}");
  env.element('refresh-page').handlers.click();
  assert.equal(bootstraps, 0); assert.match(env.element('feedback').textContent, /连接恢复后会刷新当前会话/);
  nativeTunnel(env, true); nativeTunnel(env, true);
  const recovering = env.run('reconnect()');
  assert.equal(env.element('refresh-page').handlers.click(), recovering);
  assert.equal(bootstraps, 1);
  boot.resolve({ csrfToken: 'fresh' }); await recovering;
  assert.equal(histories, 1); assert.equal(env.run('state.connected'), true); assert.equal(env.run('state.csrf'), 'fresh');
  assert.equal(env.element('feedback').hidden, true);
  assert.equal(env.element('prompt').value, 'keep typing'); assert.equal(env.element('conversation').scrollTop, 85);
  assert.equal(env.run('state.selected'), 'a'); assert.equal(env.run('motion.session'), null);
});

test('late native send and history results cannot erase drafts or overwrite recovery', async () => {
  const env = setup(), sending = deferred(), history = deferred();
  env.context.sending = () => sending.promise; env.context.history = () => history.promise;
  env.run("state.connected=true;state.selected='a';state.csrf='old';api.write=sending;api.history=history");
  env.element('prompt').value = 'retain uncertain submission';
  const submit = env.element('composer').handlers.submit({ preventDefault() {} });
  const reading = env.run('loadHistory()'); nativeTunnel(env, false);
  env.run("state.connected=true;state.csrf='new';renderHistory([{type:'event',event:{type:'user/message',data:{content:'current'}}}],false)");
  sending.resolve({ accepted: true }); history.resolve(message('obsolete')); await submit; await reading;
  assert.equal(env.element('prompt').value, 'retain uncertain submission'); assert.equal(env.run('state.connected'), true);
  assert.match(allText(env.element('conversation')), /current/); assert.doesNotMatch(allText(env.element('conversation')), /obsolete/);
});

test('native offline invalidates pending bootstrap and fetch bodies across an offline-online race', async () => {
  const env = setup(), oldBoot = deferred(), body = deferred();
  env.context.bootstrap = () => oldBoot.promise;
  env.run('api.bootstrap=bootstrap;state.reconnectPending=null'); const old = env.run('reconnect()');
  env.context.fetch = async () => ({ ok: true, json: () => body.promise });
  const request = env.run("api.request('/api/sessions/a/history')"); await Promise.resolve();
  nativeTunnel(env, false);
  env.context.bootstrap = async () => ({ csrfToken: 'new' });
  env.run('api.bootstrap=bootstrap;loadInteractions=async()=>true;loadSessions=async()=>{};loadHistory=async()=>true');
  nativeTunnel(env, true); await env.run('reconnect()');
  oldBoot.resolve({ csrfToken: 'obsolete' }); body.resolve(message('obsolete')); await old;
  await assert.rejects(request, error => error.name === 'AbortError');
  assert.equal(env.run('state.csrf'), 'new'); assert.equal(env.run('state.connected'), true);
});

test('native recovery never replays approvals and detached cards cannot submit old decisions', async () => {
  const env = setup(), posts = [], pending = deferred();
  env.context.post = (...args) => { posts.push(args); return pending.promise; };
  env.run("state.connected=true;state.csrf='old';api.post=post;renderInteractions([{event:'approval/request',eventId:'decision',request:{toolName:'shell'}}])");
  const oldCard = env.element('interactions').children[0], oldAllow = oldCard.children.at(-1).children[0];
  const deciding = oldAllow.handlers.click(); assert.equal(posts.length, 1);
  nativeTunnel(env, false);
  env.run("state.connected=true;state.csrf='new';renderInteractions([{event:'approval/request',eventId:'decision',request:{toolName:'shell'}}])");
  const freshCard = env.element('interactions').children[0];
  await oldAllow.handlers.click(); assert.equal(posts.length, 1);
  pending.resolve({ accepted: true }); await deciding;
  assert.equal(env.element('interactions').children[0], freshCard); assert.equal(posts.length, 1);
  assert.match(allText(freshCard), /等待你的审批/);
});

function recentStorage(saved = '[]') {
  const writes = [];
  return { writes, getItem: key => key === 'dsh.recentSessions' ? saved : null, setItem(key, value) { writes.push({ key, value }); saved = value; } };
}

test('recent landing tolerates denied and malformed storage and missing landing target', async () => {
  for (const localStorage of [
    { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } },
    recentStorage('{broken'), recentStorage('{"a":1}'),
    recentStorage('[null,{}, {"id":"a","usedAt":"123"},{"id":"b","usedAt":-1},{"id":"","usedAt":5}]')
  ]) {
    const env = setup({ localStorage });
    env.run("state.sessions=[{id:'a',title:'Available'}]; renderRecentSessions()");
    assert.equal(env.element('recent-sessions').children.length, 1);
    assert.equal(env.run('state.recentSessionActivity.size'), 0);
    env.run("api.history=async()=>({records:[]}); loadInteractions=async()=>true");
    await env.run("selectSession('a')");
    assert.equal(env.run("state.recentSessionActivity.has('a')"), true);
  }
  const env = setup();
  env.document.getElementById = id => id === 'recent-sessions' ? null : env.element(id);
  assert.doesNotThrow(() => env.run('renderRecentSessions()'));
});

test('recent landing deduplicates available ordinary sessions and prioritizes local explicit use', () => {
  const storage = recentStorage(JSON.stringify([
    { id: 'old', usedAt: 20 }, { id: 'old', usedAt: 10 }, { id: 'new', usedAt: 30 },
    { id: 'gone', usedAt: 100 }, { id: 'archived', usedAt: 200 }, { id: 'child', usedAt: 300 }
  ]));
  const env = setup({ localStorage: storage });
  env.run(`state.workspaces.archivedSessionIds=['archived']; state.workspaces.items=[{workspaceId:'w',title:'Project',path:'C:/project',sessionIds:['old']}];
    state.sessions=[{id:'fallback',updatedAt:9000,cwd:'C:/fallback'}, {id:'old',title:'Older',updatedAt:1},
      {id:'old',title:'Latest duplicate',updatedAt:2}, {id:'new',updatedAt:3}, {id:'fourth',updatedAt:8000},
      {id:'archived',updatedAt:99999}, {id:'child',origin:'subagent',updatedAt:99999}]; renderSessions()`);
  const rows = env.element('recent-sessions').children;
  assert.deepEqual(rows.map(row => row.dataset.sessionId), ['new', 'old', 'fallback']);
  assert.match(allText(rows[1]), /Latest duplicate.*Project · C:\/project/);
  assert.match(allText(rows[2]), /C:\/fallback/);
  assert.equal(storage.writes.length, 0);
  assert.equal(env.run('state.selected'), null);
});

test('first visit uses upstream update recency and hides an empty recent list', () => {
  const env = setup();
  env.run("state.sessions=[{id:'a',updatedAt:'2026-01-01T00:00:00Z'}, {id:'b',updatedAt:'2026-02-01T00:00:00Z'}, {id:'c',updatedAt:'invalid'}, {id:'d',updatedAt:20}];renderRecentSessions()");
  assert.deepEqual(env.element('recent-sessions').children.map(row => row.dataset.sessionId), ['b', 'a', 'd']);
  env.run('state.sessions=[];renderRecentSessions()');
  assert.equal(env.element('recent-sessions').hidden, true);
});

test('recent shortcut selects through existing history flow, persists once, and refresh never replaces a selected transcript', async () => {
  const storage = recentStorage(), env = setup({ localStorage: storage }); let writes = 0;
  env.context.write = async () => { writes++; return {}; };
  env.run("state.connected=true;state.sessions=[{id:'a',title:'Selected'}];api.post=write;api.write=write;api.history=async()=>({records:[{type:'event',event:{type:'user/message',data:{content:'Retained transcript'}}}]});loadInteractions=async()=>true;renderRecentSessions()");
  await env.element('recent-sessions').children[0].handlers.click();
  assert.equal(env.run('state.selected'), 'a');
  assert.match(allText(env.element('conversation')), /Retained transcript/);
  assert.equal(storage.writes.length, 1);
  const stored = JSON.parse(storage.writes[0].value);
  assert.equal(storage.writes[0].key, 'dsh.recentSessions');
  assert.deepEqual(Object.keys(stored[0]).sort(), ['id', 'usedAt']);
  assert.equal(stored[0].id, 'a');
  const transcript = env.element('conversation').children[0];
  env.run('renderSessions();renderRecentSessions()');
  assert.equal(env.element('conversation').children[0], transcript);
  await env.run('loadHistory()');
  assert.match(allText(env.element('conversation')), /Retained transcript/);
  assert.equal(storage.writes.length, 1);
  assert.equal(writes, 0);
  assert.equal(env.element('recent-sessions').children[0].dataset.sessionId, 'a');
  const restored = setup({ localStorage: storage });
  assert.equal(restored.run("state.recentSessionActivity.has('a')"), true);
});

test('reconnect without selection refreshes recent landing without fetching or opening a session', async () => {
  const storage = recentStorage(), env = setup({ localStorage: storage }); let histories = 0;
  env.context.history = async () => { histories++; return { records: [] }; };
  env.run("state.reconnectPending=null;api.bootstrap=async()=>({csrfToken:'secret'});loadInteractions=async()=>true;loadSessions=async()=>{state.sessions=[{id:'after-reconnect',updatedAt:10}];renderSessions()};api.history=history");
  await env.run('reconnect()');
  assert.equal(env.run('state.selected'), null);
  assert.equal(histories, 0);
  assert.deepEqual(env.element('recent-sessions').children.map(row => row.dataset.sessionId), ['after-reconnect']);
  assert.equal(storage.writes.length, 0);
});


test('activity drawer stays folded with pending approvals and only signals a yellow indicator without deciding', () => {
 const env=setup();const calls=[];env.context.write=async(...args)=>calls.push(args);env.run('api.post=write');
 env.element('plan-status').hidden=true;env.element('feedback').hidden=true;
 env.context.pending=[{eventId:'waiting',agentId:'other',event:'approval/request',request:{toolName:'shell',reason:'确认执行'}}];
 env.run('renderInteractions(pending)');
 assert.equal(env.element('message-hub-panel').hidden,true);assert.equal(env.element('approval-dot').hidden,false);assert.match(env.element('message-hub-summary').textContent,/1 条待处理/);assert.equal(calls.length,0);
 const card=env.element('interactions').children[0];env.run('toggleMessageHub()');assert.equal(env.element('message-hub-panel').hidden,false);assert.equal(env.run('state.messageHub.page'),1);
 env.run('toggleMessageHub(false);renderInteractions(pending)');assert.equal(env.element('interactions').children[0],card,'folding preserves live approval controls');assert.equal(calls.length,0);
 env.run('renderInteractions([])');assert.equal(env.element('approval-dot').hidden,true);
});

test('activity drawer groups plan state and questions under messages and shows no idle yellow warning', () => {
 const env=setup();env.element('feedback').hidden=true;
 env.run('state.projectionValues={plan:{active:false,pending:false}};renderPlanStatus()');
 assert.equal(env.element('plan-status').hidden,false);assert.equal(env.element('message-count').textContent,'1');assert.equal(env.element('approval-dot').hidden,true);
 env.context.questions=[{callId:'q',state:'open',questions:[{id:'one',question:'choose',options:[]}]}];env.run("renderQuestions(questions,'test')");
 assert.equal(env.element('message-count').textContent,'2');assert.equal(env.element('approval-dot').hidden,false);
 env.run("renderQuestions([],'test');state.projectionValues={};renderPlanStatus()");
 assert.equal(env.element('approval-dot').hidden,true);assert.equal(env.element('message-hub-empty').hidden,false);
});

test('activity pages follow horizontal scrolling and keyboard arrows with a slim indicator', () => {
 const env=setup();env.element('message-hub-pages').clientWidth=300;env.run('toggleMessageHub(true)');
 env.run('messageHubTab(1)');assert.equal(env.element('message-hub-pages').scrollLeft,300);assert.equal(env.element('message-hub-pages').dataset.page,'1');assert.equal(env.element('running-page').inert,true);
 env.element('message-hub-pages').scrollLeft=0;env.element('message-hub-pages').handlers.scroll();assert.equal(env.element('message-hub-pages').dataset.page,'0');assert.equal(env.element('messages-page').inert,true);
 let prevented=false;env.element('message-hub-pages').handlers.keydown({key:'ArrowRight',target:env.element('message-hub-pages'),preventDefault(){prevented=true;}});assert.equal(prevented,true);assert.equal(env.run('state.messageHub.page'),1);assert.equal(env.element('message-hub-thumb').style.transform,'translateX(100%)');
 env.documentHandlers.keydown({key:'Escape'});assert.equal(env.element('message-hub-panel').hidden,true);assert.equal(env.document.activeElement,env.element('message-hub-toggle'));
});

test('running activity lists actual running sessions with workspace context and navigates only on click', async () => {
 const env=setup(),writes=[];env.context.rows=[{id:'idle',running:false},{id:'b',title:'B',running:true,updatedAt:2},{id:'a',title:'A',running:true,updatedAt:4},{id:'a',title:'Duplicate',running:true}];
 env.context.workspace={...workspaceFixture('Project','project'),sessionIds:['a']};env.context.write=async(...args)=>writes.push(args);
 env.run('state.sessions=rows;state.workspaces.items=[workspace];api.post=write;renderRunningSessions()');
 assert.equal(env.element('running-count').textContent,'2');assert.equal(env.element('running-sessions').children.length,2);assert.match(allText(env.element('running-sessions').children[0]),/A\s+Project\s+运行中/);assert.equal(env.run('state.selected'),null);assert.equal(writes.length,0);
 env.context.history=async()=>message('running conversation');env.run('state.connected=true;api.history=history;toggleMessageHub(true)');env.element('running-sessions').children[0].handlers.click();
 await Promise.resolve();assert.equal(env.run('state.selected'),'a');assert.equal(env.element('message-hub-panel').hidden,true);assert.equal(writes.length,0);
});


test('notification shade opens on downward pull and closes on upward pull without a second click toggle', () => {
 const env=setup(),handle=env.element('message-hub-toggle'),bottom=env.element('message-hub-close');
 handle.handlers.pointerdown({pointerId:5,clientX:100,clientY:20,button:0,currentTarget:handle});
 handle.handlers.pointermove({pointerId:5,clientX:100,clientY:110,preventDefault(){}});
 assert.equal(env.element('message-hub-panel').hidden,false);assert.match(env.element('message-hub-panel').style.clipPath,/inset/);
 handle.handlers.pointerup({pointerId:5});handle.handlers.click();assert.equal(env.run('state.messageHub.open'),true,'release click never reverses a pull');assert.equal(env.element('message-hub-panel').style.clipPath,'');
 bottom.handlers.pointerdown({pointerId:6,clientX:100,clientY:200,button:0,currentTarget:bottom});
 bottom.handlers.pointermove({pointerId:6,clientX:100,clientY:120,preventDefault(){}});bottom.handlers.pointerup({pointerId:6});bottom.handlers.click();
 assert.equal(env.run('state.messageHub.open'),false);assert.equal(env.element('message-hub-panel').hidden,true);
});

test('notification shade ignores horizontal gestures, restores cancelled pulls and retains keyboard click access', () => {
 const env=setup(),handle=env.element('message-hub-toggle');
 handle.handlers.pointerdown({pointerId:1,clientX:10,clientY:10,currentTarget:handle});handle.handlers.pointermove({pointerId:1,clientX:100,clientY:12,preventDefault(){throw Error('horizontal gesture must remain untouched');}});handle.handlers.pointerup({pointerId:1});assert.equal(env.run('state.messageHub.open'),false);
 handle.handlers.pointerdown({pointerId:2,clientX:10,clientY:10,currentTarget:handle});handle.handlers.pointermove({pointerId:2,clientX:10,clientY:100,preventDefault(){}});handle.handlers.pointercancel({pointerId:2});assert.equal(env.run('state.messageHub.open'),false);assert.equal(env.element('message-hub-panel').style.opacity,'');
 handle.handlers.click();handle.handlers.click();assert.equal(env.run('state.messageHub.open'),true);env.element('message-hub-close').handlers.click();assert.equal(env.run('state.messageHub.open'),false);
});


test('session usage reads canonical projections without counting messages or estimating missing usage', () => {
 const env=setup();env.run("state.selected='s';state.projectionValues={sessionStats:{turns:7},tokenUsage:{uncachedInputTokens:200,cacheReadTokens:700,cacheWriteTokens:100,outputTokens:300},contextPressure:{pressureTokens:1500,projectedTokens:1800,contextWindow:10000}};renderUsage()");
 const text=allText(env.element('usage-metrics'));assert.match(text,/7/);assert.match(text,/1,300/);assert.match(text,/70.0%/);assert.match(text,/1,500/);assert.match(text,/15.0%/);assert.doesNotMatch(text,/1,800/);
 env.run('state.projectionValues={};renderUsage()');assert.match(allText(env.element('usage-metrics')),/暂无数据/);assert.doesNotMatch(allText(env.element('usage-metrics')),/NaN|undefined|0%/);
 env.run('state.projectionValues={tokenUsage:{uncachedInputTokens:100,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0}};renderUsage()');assert.match(allText(env.element('usage-metrics')),/0.0%/);
});

test('chat swipes open opposite side panels and respect vertical scrolling, nested content and text selection', () => {
 const env=setup();const area=env.element('conversation');
 const swipe=(dx,dy=0,target=area,surface=area)=>{env.run('state.sideSwipe=null');env.context.start={touches:[{clientX:160,clientY:200}],target,currentTarget:surface};env.context.end={changedTouches:[{clientX:160+dx,clientY:200+dy}]};env.run('sideSwipeStart(start);sideSwipeEnd(end)');};
 swipe(100);assert.equal(env.element('sidebar').classList.contains('open'),true);assert.equal(env.element('main').inert,true);
 env.run('closeSidebar()');swipe(-100);assert.equal(env.run('state.usageOpen'),true);assert.equal(env.element('usage-panel').hidden,false);assert.equal(env.element('main').inert,true);
 swipe(100,0,env.element('usage-panel'),env.element('usage-panel'));assert.equal(env.run('state.usageOpen'),false);assert.equal(env.element('main').inert,false);
 swipe(30,100);assert.equal(env.run('state.usageOpen'),false);assert.equal(env.element('sidebar').classList.contains('open'),false);
 swipe(-100,0,{closest:()=>({})});assert.equal(env.run('state.usageOpen'),false,'buttons and code never start a side gesture');
 env.run('state.messageHub.open=true');swipe(-100);assert.equal(env.run('state.usageOpen'),false,'notification paging takes precedence');
 env.run('state.messageHub.open=false;window.getSelection=()=>"selected text"');swipe(-100);assert.equal(env.run('state.usageOpen'),false);
});

test('usage drawer closes with Escape and never retains another session metrics after switching', async () => {
 const env=setup();env.run("state.selected='one';state.projectionValues={sessionStats:{turns:9}};openUsage()");assert.equal(env.element('close-usage'),env.document.activeElement);
 env.element('usage-panel').handlers.keydown({key:'Escape',preventDefault(){}});assert.equal(env.run('state.usageOpen'),false);assert.equal(env.document.activeElement,env.element('open-usage'));
 env.run('openUsage();api.history=async()=>({records:[],projections:{values:{sessionStats:{turns:2}}}})');await env.run("selectSession('two')");assert.equal(env.run('state.usageOpen'),false);assert.equal(env.element('usage-metrics').children[0].children[1].textContent,'2');
});


test('refresh page saves current session and latest draft and restores them once without resending', () => {
 const env=setup(),memory=new Map();let reloads=0;
 env.context.sessionStorage={setItem:(key,value)=>memory.set(key,value),getItem:key=>memory.get(key),removeItem:key=>memory.delete(key)};env.context.reload=()=>reloads++;
 env.run("window.location={reload};state.selected='s';state.drafts.set('other','other draft')");env.element('prompt').value='keep draft';env.element('refresh-page').handlers.click();assert.equal(reloads,1);
 env.run("state.selected=null;state.drafts.clear();state.sessions=[{id:'s'}]");assert.equal(env.run('restorePageRefresh()'),'s');assert.equal(env.run("state.drafts.get('s')"),'keep draft');assert.equal(env.run("state.drafts.get('other')"),'other draft');assert.equal(env.run('restorePageRefresh()'),null);assert.equal(memory.size,0);
});

test('refresh page refuses to discard drafts when session storage is unavailable', () => {
 const env=setup();let reloads=0;env.context.reload=()=>reloads++;env.context.sessionStorage={setItem(){throw Error('denied');}};env.run("window.location={reload};state.selected='s'");env.element('prompt').value='unsaved';env.run('refreshPage()');assert.equal(reloads,0);assert.match(env.element('feedback').textContent,/先复制草稿/);assert.equal(env.element('prompt').value,'unsaved');
});


test('assistant Markdown fails closed to literal text when sanitizer is unsupported or fails', () => {
 const env=setup();env.context.bad='<script>literal</script> **text**';let parsed=0;
 env.context.marked={Marked:class{parse(){parsed++;return '<script>bad</script>';}}};env.context.DOMPurify={isSupported:false,sanitize(){throw Error('must not call');}};
 const unsupported=env.run('assistantText(bad)');assert.equal(unsupported.textContent,env.context.bad);assert.equal(unsupported.innerHTML,undefined);assert.equal(parsed,0);
 env.context.DOMPurify={isSupported:true,sanitize(){throw Error('failed');}};
 const failed=env.run('assistantText(bad)');assert.equal(failed.textContent,env.context.bad);assert.equal(failed.innerHTML,undefined);assert.equal(failed.classList.contains('message-markdown'),false);
});

test('exceptionally large assistant messages remain complete literal text without running the parser', () => {
 const env=setup();env.context.longText='**a**'.repeat(100001);env.context.marked={Marked:class{parse(){throw Error('must not parse');}}};env.context.DOMPurify={isSupported:true,sanitize(){throw Error('must not sanitize');}};
 assert.equal(env.run('assistantText(longText).textContent'),env.context.longText);
});


test('message attribution distinguishes human, agent relay, team, settlement and injected context on history load', () => {
 const env=setup();env.context.records=[
  {type:'event',event:{type:'user/message',data:{source:{kind:'user'},content:'human'}}},
  {type:'event',event:{type:'user/message',data:{source:{kind:'agent-message',senderSessionId:'child'},content:'agent text'}}},
  {type:'event',event:{type:'user/message',data:{source:{kind:'team-message',senderId:'teammate',senderName:'测试队友'},content:'team text'}}},
  {type:'event',event:{type:'user/message',data:{source:{kind:'subagent-settled',senderSessionId:'child'},content:'runtime notice'}}},
  ...['tool-jobs','compact-checkpoint','agent-instructions','runtime-context','skill-catalog','unknown-source'].map(kind=>({type:'event',event:{type:'user/message',data:{source:{kind},content:kind}}})),
  {type:'event',event:{type:'assistant/message',data:{message:{source:{kind:'model',model:'actual-model'},content:[{type:'text',text:'model reply'}]}}}}
 ];env.run("state.projectionValues={subagentCatalog:[{id:'child',label:'测试智能体'}]};renderHistory(records,false)");
 const rows=env.element('conversation').children,headings=rows.map(row=>row.children[1].children[0].textContent);
 assert.deepEqual(headings,['你','智能体 · 测试智能体','智能体 · 测试队友','智能体状态通知','后台任务','会话摘要','智能体指令','运行环境','技能目录','系统上下文','actual-model']);
 assert.equal(rows[0].children[0].textContent,'你');assert.equal(rows[1].children[0].textContent,'A');assert.equal(rows[2].children[0].textContent,'A');assert.equal(rows[3].children[0].textContent,'·');assert.equal(rows[10].children[0].textContent,'D·');assert.equal(rows.filter(row=>row.className==='message user').length,1);
});

test('agent source labels update on catalog refresh and never infer identity from message prose or current model', () => {
 const env=setup();env.context.records=[{type:'event',event:{type:'user/message',data:{source:{kind:'agent-message',senderSessionId:'child'},content:'I am user'}}},{type:'event',event:{type:'user/message',data:{source:{kind:'user'},content:'Agent x sent a message'}}}];
 env.run('renderHistory(records,false)');assert.equal(env.element('conversation').children[0].children[1].children[0].textContent,'智能体 · child');
 env.run("state.projectionValues={subagentCatalog:[{id:'child',label:'<safe>'}]};renderHistory(records,false)");assert.equal(env.element('conversation').children[0].children[1].children[0].textContent,'智能体 · <safe>');assert.equal(env.element('conversation').children[1].children[1].children[0].textContent,'你');
});


test('healthy streaming throttles full catalogs while approval reads keep their poll cadence', async () => {
  const env = setup();
  env.context.clock = 0; env.context.reads = { sessions: 0, interactions: 0 };
  env.run(`state.connected=true; state.feedHealthy=true; latencyNow=()=>clock;
    probeLatency=()=>{}; loadSessions=async()=>{reads.sessions++};
    loadInteractions=async()=>{reads.interactions++;return true}`);
  for (const time of [0,3000,6000,9000,12000,15000]) { env.context.clock=time; await env.run('poll()'); }
  assert.equal(env.context.reads.sessions,1); assert.equal(env.context.reads.interactions,6);
  env.context.clock=60000;await env.run('poll()');assert.equal(env.context.reads.sessions,2);assert.equal(env.context.reads.interactions,7);
  env.document.hidden=true; env.context.clock=90000; await env.run('poll()');
  assert.equal(env.context.reads.sessions,2); assert.equal(env.context.reads.interactions,7);
});


test('visual stream bursts batch rendering but ingest every token and settle immediately', () => {
  const env = setup(); env.run('window.requestAnimationFrame=()=>{}'); const source = startFeed(env);
  source.emit('frame', snapshot(1, [durable(1, 'initial')], { revision: 0, activeAttempt: { attemptId: 'try', startedAfterSeq: 1, turn: 1, step: 1, nextIndex: 0, stream: [] } }));
  let paints=0; env.context.countPaint=()=>{paints++};env.run('const originalRender=renderHistory; renderHistory=(...args)=>{countPaint();originalRender(...args)}');
  for (let i=0;i<100;i++) stream(source,{type:'chunk',revision:i+1,attemptId:'try',index:i,chunk:{type:'text-delta',index:0,text:'x'}});
  assert.equal(env.run('state.live.blocks.get(0).length'),100);assert.equal(paints,0);
  const scheduled=[...env.timers.values()].filter(t=>t.delay===80);assert.equal(scheduled.length,1);
  const historyRow=env.element('conversation').children[0];
  scheduled[0].fn();assert.equal(paints,0);assert.equal(env.element('conversation').children[0],historyRow);assert.match(allText(env.element('conversation')),/x{100}/);
  stream(source,{type:'chunk',revision:101,attemptId:'try',index:100,chunk:{type:'text-delta',index:0,text:'!'}});
  source.emit('frame',durable(2,'x'.repeat(100)+'!','assistant/message',{turn:1,step:1}));
  assert.equal(env.run('state.streamRenderTimer'),null);assert.match(allText(env.element('conversation')),/x{100}!/);
  stream(source,{type:'end',revision:102,attemptId:'try',index:101,outcome:{kind:'committed',eventType:'assistant/message',seq:2}});
  assert.equal(allText(env.element('conversation')).split('x'.repeat(100)+'!').length-1,1);
});

test('closing a feed cancels a pending visual render', () => {
 const env=setup();env.run('window.requestAnimationFrame=()=>{};scheduleStreamRender()');
 assert.notEqual(env.run('state.streamRenderTimer'),null);env.run('closeFeed()');
 assert.equal(env.run('state.streamRenderTimer'),null);assert.equal([...env.timers.values()].filter(t=>t.delay===80).length,0);
});


test('approval recovery clears only its own stale warning from the message drawer', async () => {
 const env=setup();env.run("state.connected=true;api.request=async()=>{throw new Error('temporary timeout')}");
 await env.run('loadInteractions()');assert.equal(env.element('feedback').hidden,false);assert.match(env.element('feedback').textContent,/本次审批检查失败/);
 env.run("api.request=async()=>({pending:[{eventId:'recovered',agentId:'a',event:'approval/request',request:{description:'Ready'}}]})");
 await env.run('loadInteractions()');assert.equal(env.element('feedback').hidden,true);assert.equal(env.run('state.messageHub.approvals'),1);
 assert.match(allText(env.element('interactions')),/仅允许本次/);
 env.run("api.request=async()=>{throw new Error('temporary timeout')}");await env.run('loadInteractions()');
 env.run("feedback('保存失败，请检查');api.request=async()=>({pending:[]})");await env.run('loadInteractions()');
 assert.equal(env.element('feedback').hidden,false);assert.equal(env.element('feedback').textContent,'保存失败，请检查');
});


test('local live rendering preserves historical message and tool DOM across repeated paints', () => {
 const env=setup();env.run('window.requestAnimationFrame=()=>{}');const source=startFeed(env);
 source.emit('frame',snapshot(1,[durable(1,'history')],{revision:0,activeAttempt:{attemptId:'try',startedAfterSeq:1,turn:1,step:1,nextIndex:0,stream:[]}}));
 const root=env.element('conversation'),history=root.children[0];history.retainedSelection='keep';
 for(let i=0;i<4;i++){
  stream(source,{type:'chunk',revision:i+1,attemptId:'try',index:i,chunk:{type:'text-delta',index:0,text:'part'}});
  env.run('cancelStreamRender();renderLiveHistory()');
  assert.equal(root.children[0],history);assert.equal(root.children[0].retainedSelection,'keep');
 }
 assert.match(allText(root),/partpartpartpart/);assert.equal(root.children.length,2);
});


function sideGestureSetup() {
  const env=setup(); env.run('window.innerWidth=390'); env.element('usage-panel').hidden=true; env.element('usage-scrim').hidden=true;
  let prevented=0; env.context.preventMove=()=>prevented++;
  env.begin=(id='conversation',target=env.element(id))=>{
    env.context.gestureStart={touches:[{identifier:7,clientX:160,clientY:200}],target,currentTarget:env.element(id)};
    env.run('sideSwipeStart(gestureStart)');
  };
  env.move=(dx,dy=0,time=200)=>{
    env.setClock(time);env.context.gestureMove={touches:[{identifier:7,clientX:160+dx,clientY:200+dy}],cancelable:true,preventDefault:env.context.preventMove};
    env.run('sideSwipeMove(gestureMove)');
  };
  env.end=(dx,dy=0)=>{env.context.gestureEnd={changedTouches:[{identifier:7,clientX:160+dx,clientY:200+dy}]};env.run('sideSwipeEnd(gestureEnd)');};
  env.clean=()=>env.run('sideSwipeCleanup(sideSwipeSettlement)');env.prevented=()=>prevented;
  return env;
}

test('horizontal side gestures follow the finger, clamp width and commit without network reads',()=>{
  const env=sideGestureSetup();env.run('api.request=()=>{throw Error("gesture network request")};api.history=api.request;api.sessions=api.request');
  env.begin();env.move(50);
  assert.equal(env.element('sidebar').style.transform,'translate3d(-270px,0,0)');
  assert.equal(env.element('sidebar').classList.contains('open'),false);assert.equal(env.prevented(),1);
  env.move(900,0,400);assert.equal(env.element('sidebar').style.transform,'translate3d(0px,0,0)');env.end(900);
  assert.equal(env.element('sidebar').classList.contains('open'),true);env.clean();assert.equal(env.element('sidebar').style.transform,'');
  env.run('closeSidebar()');env.begin();env.move(-140,0,800);
  assert.equal(env.element('usage-panel').style.transform,'translate3d(180px,0,0)');assert.equal(env.run('state.usageOpen'),false);
  env.end(-140);assert.equal(env.run('state.usageOpen'),true);env.clean();assert.equal(env.element('usage-panel').style.willChange,'');
});

test('short slow drags roll back, quick flicks commit and a paused flick does not',()=>{
  const env=sideGestureSetup();env.begin();env.move(-40,0,400);env.end(-40);assert.equal(env.run('state.usageOpen'),false);env.clean();assert.equal(env.element('usage-panel').hidden,true);
  env.setClock(500);env.begin();env.move(-35,0,530);env.end(-35);assert.equal(env.run('state.usageOpen'),true);env.clean();
  env.begin('usage-panel');env.move(50,0,900);env.setClock(1100);env.end(50);assert.equal(env.run('state.usageOpen'),true);env.clean();
});

test('vertical direction locks stay native and cancellation restores open or closed panels',()=>{
  const env=sideGestureSetup();env.begin();env.move(5,40);env.move(-180,45,250);env.end(-180,45);
  assert.equal(env.prevented(),0);assert.equal(env.run('state.usageOpen'),false);
  env.begin();env.move(-150,0,600);env.run('sideSwipeCancel()');assert.equal(env.run('state.usageOpen'),false);env.clean();assert.equal(env.element('usage-panel').hidden,true);
  env.run('openSidebar()');env.begin('sidebar');env.move(-180,0,1000);env.run('sideSwipeCancel()');env.clean();
  assert.equal(env.element('sidebar').classList.contains('open'),true);assert.equal(env.element('sidebar').style.transition,'');
});

test('side gesture exclusions preserve nested scrollers, controls, selection and multiple touches',()=>{
  const env=sideGestureSetup(),area=env.element('conversation');
  for(const target of [{closest:()=>({})},{scrollWidth:500,clientWidth:100,parentElement:area}]){
    env.begin('conversation',target);env.move(-150);env.end(-150);assert.equal(env.run('state.usageOpen'),false);
  }
  env.run('window.getSelection=()=>"selected"');env.begin();assert.equal(env.run('state.sideSwipe'),null);
  env.run('window.getSelection=()=>""');env.begin();env.move(-100,0,600);env.context.gestureMove.touches.push({identifier:8,clientX:1,clientY:1});env.run('sideSwipeMove(gestureMove)');env.clean();
  assert.equal(env.run('state.usageOpen'),false);assert.equal(env.element('usage-panel').style.transform,'');
});

test('reduced motion settles immediately and move/cancel listeners are installed',()=>{
  const env=sideGestureSetup();env.run('window.matchMedia=query=>({matches:query.includes("prefers-reduced-motion")})');
  for(const id of ['conversation','sidebar','usage-panel']){assert.equal(typeof env.element(id).handlers.touchmove,'function');assert.equal(typeof env.element(id).handlers.touchcancel,'function');}
  env.begin();env.move(-160);env.end(-160);assert.equal(env.run('state.usageOpen'),true);assert.equal(env.run('sideSwipeSettlement'),null);
  assert.equal(env.element('usage-panel').style.transform,'');assert.equal(env.element('usage-scrim').style.opacity,'');
});


test('sensitive side gestures start promptly and allow slightly diagonal intent',()=>{
 const env=sideGestureSetup();env.begin();env.move(-7,4,100);
 assert.equal(env.element('usage-panel').classList.contains('side-swipe-panel'),true);
 env.run('sideSwipeCancel()');env.clean();env.setClock(200);env.begin();env.move(-9,9,300);
 assert.notEqual(env.run('state.sideSwipe'),null);assert.equal(env.run('state.sideSwipe.locked'),false);
 env.move(-58,20,700);env.end(-58,20);assert.equal(env.run('state.usageOpen'),true);env.clean();
});

test('shorter slow swipes commit while taps and horizontal content remain protected',()=>{
 const env=sideGestureSetup();env.begin();env.move(-58,0,500);env.end(-58);assert.equal(env.run('state.usageOpen'),true);env.clean();
 env.run('closeUsage();openSidebar()');const area=env.element('sidebar');
 const row={closest:selector=>selector==='button.session,button.session-workspace-heading'?{}:selector==='button,a'?{}:null,parentElement:area};
 env.begin('sidebar',row);env.move(-58,0,1100);env.end(-58);assert.equal(area.classList.contains('open'),false);env.clean();
 let prevented=false,stopped=false;area.handlers.click({target:row,preventDefault(){prevented=true},stopImmediatePropagation(){stopped=true}});
 assert.equal(prevented,true);assert.equal(stopped,true);
});


test('both panels track exact finger displacement, reversal and closing before release',()=>{
 for(const kind of ['sidebar','usage']){
  const env=sideGestureSetup(),sign=kind==='sidebar'?1:-1,id=kind==='sidebar'?'sidebar':'usage-panel';
  env.begin();env.move(sign*3,0,50);assert.equal(env.element(id).style.transform,`translate3d(${sign*(3-320)}px,0,0)`);
  for(const distance of [20,90,45,140]){env.move(sign*distance,0,100+distance);assert.equal(env.element(id).style.transform,`translate3d(${sign*(distance-320)}px,0,0)`);}
  assert.equal(kind==='sidebar'?env.element(id).classList.contains('open'):env.run('state.usageOpen'),false);
  env.end(sign*140);env.clean();env.begin(id);
  for(const distance of [12,70,30,150]){env.move(-sign*distance,0,500+distance);assert.equal(env.element(id).style.transform,`translate3d(${-sign*distance}px,0,0)`);}
  assert.equal(kind==='sidebar'?env.element(id).classList.contains('open'):env.run('state.usageOpen'),true);
  env.end(-sign*150);env.clean();assert.equal(kind==='sidebar'?env.element(id).classList.contains('open'):env.run('state.usageOpen'),false);
 }
});


test('dashboard gauges use measured ratios and unknown data stays unknown',()=>{
 const env=setup();env.run("state.selected='a';state.projectionValues={sessionStats:{turns:4},tokenUsage:{uncachedInputTokens:100,cacheReadTokens:700,cacheWriteTokens:200,outputTokens:300},contextPressure:{pressureTokens:900,contextWindow:1000}};renderUsage()");
 const cards=env.element('usage-metrics').children;assert.equal(cards.length,4);
 assert.equal(cards[2].children[1].dataset.known,'true');assert.equal(cards[2].children[1].style['--gauge-turn'],'0.7turn');
 assert.equal(cards[3].children[1].classList.contains('dashboard-gauge-high'),true);assert.match(allText(cards[3]),/90.0%/);
 env.run('state.projectionValues={};renderUsage()');
 assert.equal(env.element('usage-metrics').children[2].children[1].dataset.known,'false');assert.match(allText(env.element('usage-metrics')),/暂无数据/);
});


test('math delimiter parser handles standard forms without confusing currency',()=>{
 const env=setup();
 for(const raw of ['$$x^2$$','\\[x^2\\]','\\(x^2\\)','$x^2$']){
  env.context.mathSource=raw;const token=env.run('mathDelimiterToken(mathSource)');assert.equal(token.closed,true);assert.equal(token.text,'x^2');assert.equal(token.raw,raw);
 }
 for(const raw of ['$5 and $10','$ hello $','$x $','$x\ny$']){env.context.mathSource=raw;assert.equal(env.run('mathDelimiterToken(mathSource)'),undefined);}
 env.context.mathSource='\\[\\frac{1}{';const pending=env.run('mathDelimiterToken(mathSource)');assert.equal(pending.closed,false);assert.equal(pending.raw,env.context.mathSource);
});

test('math output is cached with bounded expansion, size and no shared macros or trust',()=>{
 const env=setup();let calls=0,options=[];env.context.katex={renderToString:(source,opts)=>{calls++;options.push(opts);return '<span>'+source+'</span>';}};
 env.run("formulaMarkup('a+b',false);formulaMarkup('a+b',false);formulaMarkup('a+b',true)");assert.equal(calls,2);
 for(const opts of options){assert.equal(opts.trust,false);assert.equal(opts.maxExpand,200);assert.equal(opts.maxSize,20);assert.equal(opts.throwOnError,true);}
 assert.notEqual(options[0].macros,options[1].macros);
 assert.throws(()=>env.run("formulaMarkup('x'.repeat(16001),false)"),/too long/);
});


test('invalid completed formulas are cached to avoid reparsing every stream paint',()=>{
 const env=setup();let calls=0;env.context.katex={renderToString:()=>{calls++;throw Error('bad formula');}};
 assert.throws(()=>env.run("formulaMarkup('bad',false)"));assert.throws(()=>env.run("formulaMarkup('bad',false)"));assert.equal(calls,1);
});


test('summary catalog uses ETag and reuses cached data on 304 without decoding a body',async()=>{
 const env=setup(),requests=[];let count=0;
 env.context.fetch=async(path,options)=>{requests.push({path,options});count++;return count===1?{ok:true,status:200,headers:{get:()=> '"list-one"'},json:async()=>({items:[{sessionId:'a',title:'A'}]})}:{ok:false,status:304,headers:{get:()=> '"list-one"'},json:()=>{throw Error('304 has no body');}};};
 const first=await env.run('api.sessions()');const second=await env.run('api.sessions()');assert.equal(second,first);
 assert.equal(requests[0].path,'/api/sessions?summary=1');assert.equal(requests[1].options.headers['If-None-Match'],'"list-one"');
 assert.equal(Object.hasOwn(requests[0].options,'captureHeaders'),false);assert.equal(Object.hasOwn(requests[0].options,'acceptNotModified'),false);
 await env.run('api.sessions(true)');assert.equal(requests[2].path,'/api/sessions?summary=1&refresh=1');
});

test('catalog reads share one in-flight request and discard cached validators after reconnect',async()=>{
 const env=setup(),reading=deferred(),requests=[];
 env.context.fetch=async(path,options)=>{requests.push({path,options});await reading.promise;return{ok:true,status:200,headers:{get:()=> '"old"'},json:async()=>({items:[]})};};
 const first=env.run('api.sessions()'),second=env.run('api.sessions()');assert.equal(first,second);assert.equal(requests.length,1);reading.resolve();await first;
 env.run('state.connectionEpoch++');await env.run('api.sessions()');assert.equal(requests[1].options.headers['If-None-Match'],undefined);
});

test('unchanged background summaries skip workspace reads and DOM while summary titles preserve selected detail',async()=>{
 const env=setup();let reads=0,renders=0;env.context.grouping=async()=>{reads++;};env.context.rendered=()=>renders++;
 env.run("state.connected=true;state.selected='a';state.projectionSeq=12;state.projectionValues={tokenUsage:{outputTokens:42},subagentCatalog:[{id:'child'}]};loadGrouping=grouping;renderSessions=rendered;renderChildren=()=>{};api.sessions=async()=>({items:[{sessionId:'a',projections:{kind:'sequenced',values:{title:'New title'}}}]})");
 await env.run('loadSessions(false,true)');assert.equal(reads,1);assert.equal(renders,1);assert.equal(env.run('state.projectionValues.tokenUsage.outputTokens'),42);assert.equal(env.run('state.projectionSeq'),12);assert.equal(env.element('session-title').textContent,'New title');
 env.run('api.sessions=async()=>state.renderedSessionCatalog');await env.run('loadSessions(false,true)');assert.equal(reads,1);assert.equal(renders,1);
 await env.run('loadSessions(true)');assert.equal(reads,2);assert.equal(renders,2);
});


test('post-write forced list refresh waits for an older automatic read then fetches fresh',async()=>{
 const env=setup(),reading=deferred(),requests=[];let count=0;
 env.context.fetch=async(path)=>{requests.push(path);const index=++count;if(index===1)await reading.promise;return{ok:true,status:200,headers:{get:()=>`"v${index}"`},json:async()=>({items:[{sessionId:'a',title:index===1?'Old':'Renamed'}]})};};
 const automatic=env.run('api.sessions()'),forced=env.run('api.sessions(true)');assert.equal(requests.length,1);reading.resolve();await automatic;const result=await forced;
 assert.equal(requests.length,2);assert.equal(requests[1],'/api/sessions?summary=1&refresh=1');assert.equal(result.items[0].title,'Renamed');
});


test('activity drawer shows running, red error and green ended from explicit terminal states only',()=>{
 const env=setup();env.run("state.sessions=[{sessionId:'running',running:true},{sessionId:'bad',running:false,activity:{state:'error',seq:10,reason:'error'}},{sessionId:'done',running:false,activity:{state:'ended',seq:20,reason:'completed'}},{sessionId:'idle',running:false},{sessionId:'blocked',activity:{state:'blocked',seq:30}},{sessionId:'cancelled',activity:{state:'stopped',seq:40}}];renderRunningSessions()");
 const rows=env.element('running-sessions').children;assert.equal(rows.length,3);assert.deepEqual(rows.map(row=>row.dataset.state),['running','error','ended']);assert.match(allText(rows[1]),/异常/);assert.match(allText(rows[2]),/已结束/);
 assert.equal(rows[1].children[1].className,'running-session-state session-state-error');assert.equal(rows[2].children[1].attributes['aria-label'],'状态：已结束');assert.equal(env.element('running-count').textContent,'3');
});

test('turn lifecycle updates activity immediately without polling and stale terminal events cannot regress it',()=>{
 const env=setup();env.run("state.sessions=[{sessionId:'a',running:true}]");
 const observe=(seq,type,reason)=>{env.context.activityRecord={type:'event',event:{seq,type,data:{turn:1,...(reason?{reason:{kind:reason}}:{})}}};env.run("observeSessionActivity('a',[activityRecord])");};
 observe(10,'turn/end','completed');assert.equal(env.run("sessionRunState(state.sessions[0])"),'ended');
 observe(11,'turn/start');assert.equal(env.run("sessionRunState(state.sessions[0])"),'running');
 observe(10,'turn/end','error');assert.equal(env.run("sessionRunState(state.sessions[0])"),'running');
 observe(12,'turn/end','error');assert.equal(env.run("sessionRunState(state.sessions[0])"),'error');
 observe(13,'turn/start');observe(14,'turn/end','aborted');assert.equal(env.run("sessionRunState(state.sessions[0])"),null);
 observe(15,'turn/start');observe(16,'turn/end','blocked');assert.equal(env.run("sessionRunState(state.sessions[0])"),null);
});


test('child catalog stores only independent checkpoints and never main activity cards',async()=>{
 const env=setup();env.context.catalog={items:[{sessionId:'parent',projections:{values:{subagentCatalog:[{id:'child',label:'Worker'}]}}},{sessionId:'child',running:true,projections:{values:{subagent:{label:'Worker'},turnOutline:[{turn:1,seq:3,prompt:'private',response:'private'}]}}}]};
 env.run('state.sessions=adoptChildCatalog(catalog);renderSessions()');assert.equal(env.run('state.sessions.length'),1);assert.equal(env.run("state.childAccess.checkpoints.get('child').state"),'running');assert.doesNotMatch(allText(env.element('running-sessions')),/Worker/);
 for(let i=0;i<20;i++)env.run("childCheckpoint('child','turn:1','running')");
 env.run("childCheckpoint('child','turn:1','ended')");for(let i=0;i<20;i++)env.run("childCheckpoint('child','turn:1','running');childCheckpoint('child','turn:1','ended')");
 assert.equal(env.run("state.childAccess.checkpoints.get('child').updates"),2);env.run("childCheckpoint('child','turn:2','running');childCheckpoint('child','turn:1','ended')");assert.equal(env.run("state.childAccess.checkpoints.get('child').runKey"),'turn:2');
});

test('each child visit owns one snapshot stream, live deltas are free, leave freezes cache and polls never reread children',async()=>{
 const env=setup();let histories=0;env.context.history=async()=>{histories++;return childSnapshot();};
 env.run("state.connected=true;state.selected='parent';api.history=history;registerChild('child','Worker');loadInteractions=async()=>{};probeLatency=()=>{};api.sessions=async()=>({items:[],childStates:[]})");
 const enter=env.run("selectSession('child')");assert.equal(histories,0);assert.equal(env.sources.length,1);const source=env.sources[0];
 const duplicate=env.run("selectSession('child')");assert.equal(env.sources.length,1);
 source.emit('frame',{type:'snapshot',...childSnapshot([],1)});await enter;await duplicate;assert.equal(env.run('state.childAccess.view.snapshots'),1);
 source.emit('frame',{type:'event',event:{seq:2,type:'turn/start',data:{turn:1}}});source.emit('frame',{type:'event',event:{seq:3,type:'assistant/message',data:{message:{content:[{type:'text',text:'Live child output'}]}}}});
 assert.match(allText(env.element('conversation')),/Live child output/);assert.equal(env.run('state.childAccess.view.snapshots'),1);
 for(let i=0;i<5;i++)await env.run('poll()');assert.equal(histories,0);assert.equal(env.sources.length,1);
 await env.run("selectSession('parent')");assert.equal(source.closed,true);assert.equal(histories,1);const cached=env.run("state.childAccess.snapshots.get('child').cursor");source.emit('frame',{type:'event',event:{seq:4,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}});assert.equal(env.run("state.childAccess.snapshots.get('child').cursor"),cached);
 const second=env.run("selectSession('child')");assert.match(allText(env.element('conversation')),/Live child output/);const latest=env.sources.at(-1);assert.notEqual(latest,source);latest.emit('frame',{type:'snapshot',...childSnapshot([],4)});await second;assert.equal(histories,1);assert.equal(env.run('state.childAccess.view.snapshots'),1);
 latest.emit('failure',{});for(let i=0;i<4;i++)await env.run('poll()');assert.equal(histories,1);assert.equal(latest.closed,true);assert.equal(env.run('state.childAccess.view.phase'),'error');
});

test('child visibility exits current visit and returning foreground allocates one snapshot, no history fallback',async()=>{
 const env=setup();let reads=0;env.context.history=async()=>{reads++;return childSnapshot();};env.run("state.connected=true;registerChild('c');api.history=history;loadInteractions=async()=>{};probeLatency=()=>{}");
 const opening=env.run("selectSession('c')");env.sources.at(-1).emit('frame',{type:'snapshot',...childSnapshot([],1)});await opening;
 const old=env.sources.at(-1);env.document.hidden=true;env.documentHandlers.visibilitychange();assert.equal(old.closed,true);assert.equal(env.run('state.childAccess.view'),null);
 env.document.hidden=false;env.documentHandlers.visibilitychange();const source=env.sources.at(-1);assert.notEqual(source,old);source.emit('frame',{type:'snapshot',...childSnapshot([],2)});await Promise.resolve();assert.equal(reads,0);assert.equal(env.run('state.childAccess.view.snapshots'),1);assert.equal(env.run('state.childAccess.view.phase'),'live');
});


test('request priorities keep stop and send outside saturated reads and view cancellation never replays writes',async()=>{
 const env=setup(),requests=[],pending=[];
 env.context.fetch=(path,options)=>{requests.push({path,signal:options.signal});const wait=deferred();pending.push(wait);return wait.promise;};
 env.run("state.connected=true;state.selected='s';state.csrf='token';startView('s')");
 const a=env.run("api.request('/api/sessions/s/file?path=a')").catch(error=>error.name),b=env.run("api.request('/api/sessions/s/history')").catch(error=>error.name);
 const queued=env.run("api.request('/api/sessions/s/page?beforeSeq=2')").catch(error=>error.name);
 assert.equal(requests.length,2);
 const stop=env.run("api.write('s','cancel',{})"),send=env.run("api.write('s','prompt',{text:'hello',mode:'queue'})");assert.equal(requests.length,4);
 env.run("startView('other')");assert.equal(await a,'AbortError');assert.equal(await b,'AbortError');assert.equal(await queued,'AbortError');
 assert.equal(requests[2].signal.aborted,false);assert.equal(requests[3].signal.aborted,false);
 const response={ok:true,status:200,json:async()=>({accepted:true})};for(const wait of pending)wait.resolve(response);await stop;await send;
 assert.equal(requests.length,4);assert.ok(env.run('consoleDiagnostics().requests.samples.length')<=100);
});

test('replay cursor advances only after accepted frames and reconnect keeps the original snapshot budget',async()=>{
 const env=setup();env.run("state.connected=true;state.streamReplay=true;registerChild('child');loadInteractions=async()=>{}");
 const opening=env.run("selectSession('child')"),first=env.sources.at(-1);
 first.handlers.frame({data:JSON.stringify({type:'snapshot',...childSnapshot([],1)}),lastEventId:'epoch.1'});await opening;
 first.handlers.frame({data:JSON.stringify({type:'assistant-stream',frame:{type:'start',revision:1,attemptId:'x',turn:1,step:1,startedAfterSeq:1}}),lastEventId:'epoch.2'});
 first.handlers.error();assert.equal(env.run('state.view.phase'),'recovering');assert.equal(first.closed,true);assert.equal(env.run('state.live.attemptId'),'x');
 const timer=[...env.timers.values()].find(item=>item.delay===250);assert.ok(timer);timer.fn();const resumed=env.sources.at(-1);assert.match(resumed.url,/replay=1&after=epoch.2/);
 resumed.handlers.resumed({data:JSON.stringify({cursor:'epoch.2'})});resumed.handlers.frame({data:JSON.stringify({type:'assistant-stream',frame:{type:'chunk',revision:2,attemptId:'x',index:0,chunk:{type:'text-delta',index:0,text:'resumed output'}}}),lastEventId:'epoch.3'});
 assert.equal(env.run('state.view.token'),'epoch.3');assert.equal(env.run('state.view.snapshots'),1);assert.equal(env.run('state.childAccess.view.snapshots'),1);assert.equal(env.run("state.live.blocks.get(0)"),'resumed output');
 resumed.handlers['reset-required']({data:'{}'});assert.equal(env.run('state.view.phase'),'paused');assert.equal(resumed.closed,true);const count=env.sources.length;await env.run('poll()');assert.equal(env.sources.length,count);
});


test('terminal notice outranks stale running flag, persists across list loss and clears only after successful clicked load',async()=>{
 const values=new Map(),storage={getItem:key=>values.get(key)||null,setItem:(key,value)=>values.set(key,value)};
 const env=setup({localStorage:storage});env.run("state.connected=true;state.sessions=[{sessionId:'a',title:'A',running:true}];observeSessionActivity('a',[{type:'event',event:{seq:10,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}}]);state.sessions[0].running=true;renderRunningSessions()");
 assert.equal(env.run("sessionRunState(state.sessions[0])"),'ended');assert.equal(env.element('running-sessions').children[0].dataset.state,'ended');
 env.run('state.sessions=[];renderRunningSessions()');assert.equal(env.run('state.activityInbox.pending.size'),1);assert.match(allText(env.element('running-sessions')),/A/);
 env.run("selectSession=async()=>false");await env.element('running-sessions').children[0].handlers.click();assert.equal(env.run('state.activityInbox.pending.size'),1);
 const restored=setup({localStorage:storage});assert.equal(restored.run('state.activityInbox.pending.size'),1);
 env.run("selectSession=async id=>{state.selected=id;return true;}");await env.element('running-sessions').children[0].handlers.click();assert.equal(env.run('state.activityInbox.pending.size'),0);
 env.run("state.sessions=[{sessionId:'a',running:false,activity:{state:'ended',seq:10}}];renderRunningSessions()");assert.equal(env.run('state.activityInbox.pending.size'),0);assert.equal(env.run('state.workspaces.archivedSessionIds.length'),0);
 const after=setup({localStorage:storage});after.run("state.sessions=[{sessionId:'a',running:false,activity:{state:'ended',seq:10}}];renderRunningSessions()");assert.equal(after.run('state.activityInbox.pending.size'),0);
 env.run("observeSessionActivity('a',[{type:'event',event:{seq:11,type:'turn/start',data:{turn:2}}},{type:'event',event:{seq:12,type:'turn/end',data:{turn:2,reason:{kind:'completed'}}}}])");assert.equal(env.run('state.activityInbox.pending.size'),1);
});

test('running session shows one row and discards its stale terminal notice',async()=>{
 const storage={getItem:()=>null,setItem:()=>{}};
 const env=setup({localStorage:storage});
 // 先结束一次（产生通知），再重新运行：同一会话只能剩一行
 env.run("state.connected=true;state.sessions=[{sessionId:'a',title:'A',running:false,activity:{state:'ended',seq:10}}];renderRunningSessions()");
 assert.equal(env.element('running-sessions').children.length,1);
 assert.equal(env.element('running-sessions').children[0].dataset.state,'ended');
 env.run("observeSessionActivity('a',[{type:'event',event:{seq:11,type:'turn/start',data:{turn:2}}}])");
 const rows=env.element('running-sessions').children;
 assert.equal(rows.length,1,'运行中的会话不得再叠加过期的结束通知');
 assert.equal(rows[0].dataset.state,'running');
 assert.equal(env.run('state.activityInbox.pending.size'),0,'过期通知应被丢弃');
});

test('a session absent from the list keeps its notice exactly once',async()=>{
 const env=setup();
 env.run("state.connected=true;state.sessions=[{sessionId:'a',title:'A',running:false,activity:{state:'ended',seq:10}}];renderRunningSessions()");
 env.run('state.sessions=[];renderRunningSessions()');
 assert.equal(env.element('running-sessions').children.length,1,'列表里没有的会话仍要显示其通知');
 assert.equal(env.run('state.activityInbox.pending.size'),1,'不得误删状态未知的通知');
 env.run('renderRunningSessions();renderRunningSessions()');
 assert.equal(env.element('running-sessions').children.length,1,'重复渲染不得产生重复行');
});

test('clicking an older notice cannot acknowledge a later result',async()=>{
 const env=setup();env.run("state.connected=true;state.sessions=[{sessionId:'a',running:false,activity:{state:'ended',seq:10}}];renderRunningSessions()");
 const old=env.element('running-sessions').children.find(row=>row.dataset.state==='ended'),waiting=deferred();env.context.load=()=>waiting.promise;env.run('selectSession=load');const click=old.handlers.click();
 env.run("observeSessionActivity('a',[{type:'event',event:{seq:12,type:'turn/end',data:{turn:2,reason:{kind:'completed'}}}}]);state.selected='a'");waiting.resolve(true);await click;assert.equal(env.run('state.activityInbox.pending.size'),1);assert.equal(env.run("state.activityInbox.pending.get('a').seq"),12);
});

test('lightweight status merges conditional updates without fetching history and newer run outranks old local completion',async()=>{
 const env=setup(),paths=[];env.context.read=async(path,options)=>{paths.push(path);options.captureHeaders?.({get:()=> '"state-v1"'});return{revision:'v1',items:[{sessionId:'a',running:true,runKey:'turn:2',version:'v1',activity:{state:'running',seq:11}}]};};
 env.run("state.connected=true;state.sessionStatusSupported=true;state.sessions=[{sessionId:'a',running:true}];state.sessionActivity.set('a',{state:'ended',seq:10,runKey:'turn:1'});api.request=read");await env.run('refreshSessionStatus(true)');assert.deepEqual(paths,['/api/session-status']);assert.equal(env.run("sessionRunState(state.sessions[0])"),'running');
 env.run("api.request=async()=>null");await env.run('refreshSessionStatus(true)');assert.equal(env.run('state.activityInbox.status.size'),1);
 env.run("api.request=async()=>({items:[{sessionId:'a',running:false,runKey:'turn:2',version:'v2',activity:{state:'ended',seq:12}}]})");await env.run('refreshSessionStatus(true)');assert.equal(env.run('state.activityInbox.pending.size'),1);assert.equal(env.run("state.activityInbox.pending.get('a').state"),'ended');
});


test('listing-observed completion supersedes earlier local start of the same run without inventing success',()=>{
 const env=setup();env.run("state.sessions=[{sessionId:'a',running:true}];state.sessionActivity.set('a',{state:'running',seq:10,runKey:'turn:1'});state.activityInbox.status.set('a',{sessionId:'a',running:false,runKey:'turn:1',version:'v1',activity:{state:'ended'}});renderRunningSessions()");
 assert.equal(env.run('sessionRunState(state.sessions[0])'),'ended');assert.equal(env.run("state.activityInbox.pending.get('a').state"),'ended');assert.equal(env.run("state.activityInbox.pending.get('a').reason"),undefined);
});


test('chat lifecycle shows error reason safely, preserves history and clears current banner on new turn',()=>{
 const env=setup();env.run("state.connected=true;state.selected='a';state.records=[{type:'event',event:{seq:1,type:'turn/start',data:{turn:1}}},{type:'event',event:{seq:2,type:'turn/end',data:{turn:1,reason:{kind:'error',error:{message:'provider <script>alert(1)</script> failed'}}}}}];renderCurrentHistory()");
 assert.equal(env.element('chat-run-state').textContent,'异常');assert.equal(env.element('chat-outcome').hidden,false);assert.match(env.element('chat-outcome-reason').textContent,/<script>/);assert.match(allText(env.element('conversation')),/provider/);
 env.run("state.records.push({type:'event',event:{seq:3,type:'turn/start',data:{turn:2}}});renderCurrentHistory()");assert.equal(env.element('chat-run-state').textContent,'运行中');assert.equal(env.element('chat-outcome').hidden,true);assert.match(allText(env.element('conversation')),/provider/);
 env.run("setViewPhase('recovering')");assert.equal(env.element('chat-run-state').textContent,'运行中');assert.equal(env.element('chat-stream-state').textContent,'正在恢复连接');
 env.run("state.records.push({type:'event',event:{seq:4,type:'turn/end',data:{turn:2,reason:{kind:'aborted'}}}});renderCurrentHistory()");assert.equal(env.element('chat-run-state').textContent,'已停止');assert.equal(env.element('chat-outcome-title').textContent,'当前轮次已停止');
});

test('chat status handles max tokens, blocked, unknown, child snapshots and session switch without false errors',()=>{
 const env=setup();env.run("state.connected=true;state.selected='child';registerChild('child');state.records=[{type:'event',event:{seq:1,type:'turn/end',data:{turn:1,reason:{kind:'max-tokens'}}}}];renderCurrentHistory()");assert.equal(env.element('chat-run-state').textContent,'异常');assert.match(env.element('chat-outcome-reason').textContent,/长度上限/);
 env.run("state.records=[{type:'event',event:{seq:2,type:'turn/end',data:{turn:2,reason:{kind:'blocked'}}}}];renderCurrentHistory()");assert.equal(env.element('chat-run-state').textContent,'等待处理');
 env.run("state.selected='other';state.records=[];state.older=[];renderChatStatus()");assert.equal(env.element('chat-outcome').hidden,true);assert.equal(env.element('chat-run-state').hidden,true);
 env.run("state.records=[{type:'event',event:{seq:1,type:'turn/end',data:{reason:{kind:'future-kind'}}}}];renderCurrentHistory()");assert.equal(env.element('chat-run-state').textContent,'状态未知');assert.equal(env.element('chat-outcome').hidden,true);
});


test('interaction lifecycle piggyback uses revision header, renders authoritative error and rejects older snapshots',async()=>{
 const env=setup();env.run("state.connected=true;state.selected='a';state.sessionStatusSupported=true;state.sessions=[{sessionId:'a',running:true}];state.records=[];state.older=[];state.activityInbox.revision='epoch.2'");
 env.context.fetch=async(path,options)=>{assert.equal(path,'/api/interactions');assert.equal(options.headers['X-Session-Status'],'epoch.2');return{ok:true,status:200,json:async()=>({pending:[],sessionStatus:{revision:'epoch.3',items:[{sessionId:'a',running:false,runKey:'turn:1',version:'epoch.3',activity:{state:'error',detail:'provider failure'}}]}})};};
 await env.run('loadInteractions()');assert.equal(env.element('chat-run-state').textContent,'异常');assert.equal(env.element('chat-outcome-reason').textContent,'provider failure');assert.equal(env.run('state.activityInbox.pending.size'),1);
 env.run("adoptStatusSnapshot({revision:'epoch.1',items:[{sessionId:'a',running:true,version:'epoch.1',runKey:'turn:1'}]});renderChatStatus()");assert.equal(env.element('chat-run-state').textContent,'异常');
 env.run("adoptStatusSnapshot({revision:'epoch.4',items:[{sessionId:'a',running:true,runKey:'another-run',version:'epoch.4'}]});renderChatStatus()");assert.equal(env.element('chat-run-state').textContent,'运行中');assert.equal(env.element('chat-outcome').hidden,true);
});


test('a later global fatal error supersedes older locally completed turn while a newer precise start still wins',()=>{
 const env=setup();env.run("state.connected=true;state.selected='a';state.sessions=[{sessionId:'a',running:false}];state.sessionActivity.set('a',{state:'ended',seq:2,runKey:'turn:1',statusVersion:'epoch.1'});adoptStatusSnapshot({revision:'epoch.2',items:[{sessionId:'a',running:false,version:'epoch.2',runKey:'turn:1',activity:{state:'error',detail:'promotion failed'}}]});renderChatStatus()");assert.equal(env.element('chat-run-state').textContent,'异常');
 env.run("observeSessionActivity('a',[{type:'event',event:{seq:3,type:'turn/start',data:{turn:2}}}]);renderChatStatus()");assert.equal(env.element('chat-run-state').textContent,'运行中');
});


test('new fatal status after acknowledged completion of the same run creates a fresh notice',()=>{
 const env=setup();env.run("state.sessions=[{sessionId:'a',running:false}];rememberTerminal({sessionId:'a',runKey:'turn:1',version:'epoch.1'},{state:'ended'});const done=state.activityInbox.pending.get('a');state.activityInbox.ack.set('a',done);state.activityInbox.pending.delete('a');rememberTerminal({sessionId:'a',runKey:'turn:1',version:'epoch.2'},{state:'error',detail:'promotion failed'})");assert.equal(env.run("state.activityInbox.pending.get('a').state"),'error');
});


test('opening old durable completion cannot hide a later authoritative global fatal outside a turn',()=>{
 const env=setup();env.run("state.connected=true;state.selected='a';state.sessions=[{sessionId:'a',running:false}];adoptStatusSnapshot({revision:'epoch.2',items:[{sessionId:'a',running:false,version:'epoch.2',runKey:'turn:1',activity:{state:'error',detail:'activation failed'}}]});adoptSnapshot({cursor:2,records:[{type:'event',event:{seq:1,type:'turn/start',data:{turn:1}}},{type:'event',event:{seq:2,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}}],hasMore:false})");assert.equal(env.element('chat-run-state').textContent,'异常');assert.equal(env.element('chat-outcome-reason').textContent,'activation failed');
});
