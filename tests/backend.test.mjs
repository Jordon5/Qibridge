import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import { createServer, createDshClient } from '../server/backend.mjs';
import { createEngineRouter } from '../server/engine-router.mjs';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { createManagedDsh } from '../server/managed-dsh.mjs';

// Bind an ephemeral listener with a fixed admitted Host, isolated from the live console.
async function summaryFixture(client, options = {}) {
  const server = createServer({ client, publicPort: 18786, ...options }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const get = (path = '/api/sessions?summary=1', headers = {}) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: server.address().port, path, headers: { host: '127.0.0.1:18786', ...headers } }, res => {
      let body = ''; res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
  const events = (id = 'one') => new Promise((resolve, reject) => {
    const request = http.get({ host: '127.0.0.1', port: server.address().port, path: `/api/sessions/${id}/events`, headers: { host: '127.0.0.1:18786' } }, response => { response.resume(); resolve(response); });
    request.on('error', reject);
  });
  return { get, events, close: () => new Promise(resolve => server.close(resolve)) };
}

test('session creation accepts pi and rejects unsupported pi fields', async () => {
  const calls = [];
  const client = { async create(body) { calls.push(body); return { sessionId: 'pi:new' }; } };
  const server = createServer({ client, csrfToken: 'test-csrf', piEnabled: true, publicPort: 18786 }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const host = '127.0.0.1:18786';
  const request = body => new Promise((resolve, reject) => {
    const req = http.request(`${origin}/api/sessions`, { method: 'POST', headers: { host, origin: `http://${host}`, 'content-type': 'application/json', 'x-csrf-token': 'test-csrf' } }, res => {
      res.resume(); res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  try {
    assert.equal(await request({ engine: 'pi', cwd: 'C:\\project' }), 200);
    assert.equal(await request({ engine: 'pi', workspaceId: 'dsh-space' }), 400);
    assert.equal(await request({ engine: 'unknown' }), 400);
    assert.equal(await request({ engine: 'dsh', workspaceId: 'dsh-space' }), 200);
    assert.deepEqual(calls, [{ engine: 'pi', cwd: 'C:\\project' }, { workspaceId: 'dsh-space' }]);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('summary list allowlists card data, preserves full contract and keeps history-only changes out of ETags', async () => {
  let clock = 100, calls = 0;
  const item = { sessionId: 'one', id: 'legacy', title: 'Fallback', name: 'Name', blank: false, cwd: 'C:\\work', updatedAt: 123, running: true, agentAvailable: true, formatStatus: 'current', origin: 'interactive', secret: 'never-expose', projections: { kind: 'sequenced', asOfSeq: 1, values: { title: 'Title', turnOutline: 'x'.repeat(3 * 1024 * 1024), secret: 'private' } } };
  const full = { items: [item], cursor: 'next', hasMore: true, secret: 'top-secret' };
  const fixture = await summaryFixture({ list: async () => { calls++; return full; } }, { now: () => clock });
  try {
    const first = await fixture.get();
    assert.equal(first.status, 200);
    assert.match(first.headers['content-type'], /application\/json/);
    assert.equal(first.headers['cache-control'], 'private, no-cache');
    assert.equal(first.headers['x-content-type-options'], 'nosniff');
    const { secret, projections, ...card } = item;
    assert.deepEqual(JSON.parse(first.body), { items: [{ ...card, projections: { kind: 'sequenced', values: { title: 'Title' } } }], childStates: [], knownChildIds: [], cursor: 'next', hasMore: true });
    assert.ok(Buffer.byteLength(first.body) < 1024);
    assert.ok(!first.body.includes('secret') && !first.body.includes('turnOutline') && !first.body.includes('asOfSeq'));
    const unchanged = await fixture.get(undefined, { 'if-none-match': first.headers.etag });
    assert.equal(unchanged.status, 304); assert.equal(unchanged.body, ''); assert.equal(calls, 1);
    assert.equal(unchanged.headers.etag, first.headers.etag);
    assert.equal(unchanged.headers['cache-control'], 'private, no-cache');
    assert.deepEqual(JSON.parse((await fixture.get('/api/sessions')).body), full); assert.equal(calls, 2);
    item.projections.asOfSeq = 1000; item.projections.values.turnOutline = 'new history';
    const sequenceOnly = await fixture.get('/api/sessions?summary=1&refresh=1', { 'if-none-match': `"other", W/${first.headers.etag}` });
    assert.equal(sequenceOnly.status, 304); assert.equal(sequenceOnly.body, ''); assert.equal(calls, 3);
    item.running = false; item.projections.values.title = 'Renamed';
    const changed = await fixture.get('/api/sessions?summary=1&refresh=1', { 'if-none-match': first.headers.etag });
    assert.equal(changed.status, 200); assert.notEqual(changed.headers.etag, first.headers.etag);
    assert.equal(JSON.parse(changed.body).items[0].running, false);
    assert.equal(JSON.parse(changed.body).items[0].projections.values.title, 'Renamed');
    clock += 3001;
    await fixture.get(); assert.equal(calls, 5);
    const denied = await fixture.get(undefined, { origin: 'http://evil.test', 'if-none-match': changed.headers.etag });
    assert.equal(denied.status, 403); assert.equal(calls, 5);
    assert.equal(item.projections.asOfSeq, 1000); assert.equal(item.secret, 'never-expose');
  } finally { await fixture.close(); }
});

test('summary singleflight shares pending forced refreshes and never caches failures', async () => {
  let calls = 0, release;
  const fixture = await summaryFixture({ list: () => { calls++; return new Promise((resolve, reject) => { release = { resolve, reject }; }); } });
  try {
    const first = fixture.get();
    while (!release) await flush();
    const second = fixture.get('/api/sessions?summary=1&refresh=1');
    // A different cursor completing proves the listener has admitted concurrent requests.
    const admitted = await fixture.get('/api/ping'); assert.equal(admitted.status, 200);
    await flush();
    assert.equal(calls, 1);
    release.resolve({ items: [{ sessionId: 'one' }] });
    const replies = await Promise.all([first, second]);
    assert.equal(calls, 1); assert.equal(replies[0].body, replies[1].body);
    release = undefined;
    const failure = fixture.get('/api/sessions?summary=1&refresh=1');
    while (!release) await flush();
    release.reject(Object.assign(new Error('upstream failed'), { code: 'dsh_unavailable', status: 502 }));
    assert.equal((await failure).status, 502);
    release = undefined;
    const retry = fixture.get();
    while (!release) await flush();
    assert.equal(calls, 3); release.resolve({ items: [{ sessionId: 'recovered' }] });
    assert.equal(JSON.parse((await retry).body).items[0].sessionId, 'recovered');
  } finally { await fixture.close(); }
});

test('summary cache isolates cursor pages and bounds retained entries', async () => {
  const calls = [];
  const fixture = await summaryFixture({ list: async cursor => { calls.push(cursor); return { items: [{ sessionId: cursor ?? 'first' }], cursor: null, hasMore: false }; } });
  try {
    const first = await fixture.get();
    const page = await fixture.get('/api/sessions?summary=1&cursor=page%2Btwo', { 'if-none-match': first.headers.etag });
    assert.equal(page.status, 200); assert.equal(JSON.parse(page.body).items[0].sessionId, 'page+two');
    await fixture.get(); await fixture.get('/api/sessions?summary=1&cursor=page%2Btwo');
    assert.deepEqual(calls, [undefined, 'page+two']);
    for (let index = 0; index < 15; index++) await fixture.get(`/api/sessions?summary=1&cursor=${index}`);
    await fixture.get(); assert.equal(calls.length, 18); assert.equal(calls.at(-1), undefined);
    assert.equal((await fixture.get('/api/sessions?summary=0')).status, 200); assert.equal(calls.length, 19);
  } finally { await fixture.close(); }
});

test('rejects insecure non-loopback DSH endpoints', () => {
  assert.throws(() => createDshClient({ baseUrl: 'http://192.168.1.10:3080', token: 'secret' }), /loopback/);
  assert.doesNotThrow(() => createDshClient({ baseUrl: 'http://127.0.0.1:3080', token: 'secret' }));
  assert.doesNotThrow(() => createDshClient({ baseUrl: 'https://example.test', token: 'secret' }));
});

test('guards browser requests and forwards admitted operations', async () => {
  const calls = [];
  const client = { list: async () => ({ items: [{ sessionId: 'one' }] }), history: async id => ({ records: [], hasMore: false, cursor: 0, id }), prompt: async (...args) => { calls.push(args); return { accepted: true }; }, cancel: async () => ({ accepted: true }) };
  const port = 18787;
  const server = createServer({ client, publicPort: port, csrfToken: 'test-secret' }).listen(port, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${port}`;
  const fetchWith = (path, opts = {}) => fetch(base + path, opts);
  try {
    assert.equal((await fetchWith('/api/sessions', { headers: { origin: 'http://evil.test' } })).status, 403);
    assert.deepEqual(await (await fetchWith('/api/sessions')).json(), { items: [{ sessionId: 'one' }] });
    assert.equal((await fetchWith('/api/bootstrap', { headers: { origin: 'http://evil.test' } })).status, 403);
    assert.equal((await fetchWith('/api/sessions/one/prompt', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' }, body: '{}' })).status, 403);
    const reply = await fetchWith('/api/sessions/one/prompt', { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-csrf-token': 'test-secret' }, body: JSON.stringify({ text: 'hi' }) });
    assert.deepEqual(await reply.json(), { accepted: true }); assert.deepEqual(calls, [['one', 'hi', 'queue']]);
  } finally { server.close(); }
});

test('preserves UTF-8 characters split across HTTP chunks', async () => {
  let received;
  const client = { prompt: async (_id, text) => { received = text; return { accepted: true }; } };
  const port = 18788;
  const server = createServer({ client, publicPort: port, csrfToken: 'secret' }).listen(port, '127.0.0.1');
  await once(server, 'listening');
  try {
    const body = Buffer.from(JSON.stringify({ text: '中文消息' }));
    const split = body.indexOf(Buffer.from('中')) + 1;
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/api/sessions/one/prompt', method: 'POST', headers: { origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json', 'x-csrf-token': 'secret' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.write(body.subarray(0, split));
      setTimeout(() => req.end(body.subarray(split)), 10);
    });
    assert.equal(status, 200);
    assert.equal(received, '中文消息');
  } finally { server.close(); }
});

test('DSH RPC exchanges token once and opens a follow snapshot', async () => {
  const requests = [], frames = [];
  class MockWS extends EventEmitter {
    constructor() { super(); this.readyState = 1; queueMicrotask(() => this.emit('open')); }
    send(data) { const frame = JSON.parse(data); frames.push(frame); if (frame.type === 'open') queueMicrotask(() => this.emit('message', JSON.stringify({ type: 'item', streamId: frame.streamId, value: frame.endpoint === '$events' ? { type: 'ready', clientId: 'client', host: { home: 'test' } } : { type: 'snapshot', records: [], hasMore: false, cursor: 5 } }))); }
    close() { this.readyState = 3; this.emit('close'); }
  }
  const client = createDshClient({ baseUrl: 'http://127.0.0.1:3080', token: 'secret', WebSocketImpl: MockWS, fetchImpl: async (url, options) => {
    requests.push({ url: String(url), options });
    if (String(url).includes('/connect?')) return new Response(null, { status: 302, headers: { 'set-cookie': 'dsh=value; HttpOnly' } });
    const body = JSON.parse(options.body);
    return Response.json({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { items: [] } } });
  } });
  assert.deepEqual(await client.list(), { items: [] });
  assert.equal(requests[1].options.headers.cookie, 'dsh=value');
  assert.deepEqual(JSON.parse(requests[1].options.body).payload, { args: { _request: {} } });
  assert.ok(!requests[1].url.includes('secret'));
  assert.deepEqual(await client.history('one'), { records: [], hasMore: false, cursor: 5 });
  assert.equal(requests.length, 2);
  assert.ok(requests[0].url.includes('interactions=answer'));
  assert.equal(frames[0].endpoint, '$events');
  assert.deepEqual(frames[0].payload, { args: {} });
  assert.deepEqual(frames[1].payload, { args: { request: { address: { kind: 'session', sessionId: 'one' } } } });
  assert.equal(frames[2].type, 'cancel');
  client.close();
});

function protocolClient({ rpcValues = {}, ...options } = {}) {
  const calls = [], frames = [], sockets = [];
  let failResult = false, eventOwners = 0;
  class WS extends EventEmitter {
    constructor(_url, config) { super(); this.cookie = config.headers.cookie; this.readyState = 1; sockets.push(this); queueMicrotask(() => this.emit('open')); }
    send(data) { const frame = JSON.parse(data); frames.push(frame); if (frame.endpoint === '$events') { this.eventStream = frame.streamId; const clientId = `client-${++eventOwners}`; queueMicrotask(() => this.item({ type: 'ready', clientId, host: { home: 'home' } })); } }
    item(value) { this.emit('message', JSON.stringify({ type: 'item', streamId: this.eventStream, value })); }
    close() { this.readyState = 3; this.emit('close'); }
  }
  const client = createDshClient({ baseUrl: 'http://127.0.0.1:3080', token: 'never-expose-this', WebSocketImpl: WS, ...options, fetchImpl: async (url, options) => {
    if (String(url).includes('/connect?')) return new Response(null, { status: 302, headers: { 'set-cookie': `dsh=peer-${sockets.length + 1}; HttpOnly` } });
    const body = JSON.parse(options.body); calls.push({ endpoint: body.method, args: body.payload.args, cookie: options.headers.cookie, url: String(url) });
    if (failResult && body.method === '$events/result') return new Response(null, { status: 503 });
    return Response.json({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: Object.hasOwn(rpcValues, body.method) ? rpcValues[body.method] : body.method === 'permissionPresets/catalog' ? { options: [{ value: 'workspace-write' }] } : { accepted: true } } });
  } });
  const event = (id, name = 'approval/request') => sockets.at(-1).item({ type: 'waterfall', eventId: id, agentId: 'agent-one', event: name, request: { title: 'Run command?', command: 'echo test' } });
  return { client, calls, frames, sockets, event, failResults: () => { failResult = true; } };
}
const flush = () => new Promise(resolve => setImmediate(resolve));

test('managed DSH replaces the startup token and reconnects the same backend after restart', async () => {
  const children = [], logs = [], tokens = [];
  const started = new EventEmitter();
  const supervisor = createManagedDsh({ entry: 'dsh.js', port: 13080, restartDelayMs: 1, log: line => logs.push(line), spawnImpl(_node, args, options) {
    assert.ok(args.includes('--no-open'));
    assert.equal(options.env.DSH_TOKEN, undefined);
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), kill() { this.emit('close', null, 'SIGTERM'); }
    });
    children.push(child);
    started.emit('child', child);
    return child;
  } });
  const { client, sockets } = protocolClient({ baseUrl: supervisor.origin, getToken() {
    const token = supervisor.getToken();
    if (token) tokens.push(token);
    return token;
  } });
  try {
    supervisor.start();
    await assert.rejects(client.list(), { code: 'dsh_unavailable', status: 503 });
    children[0].stdout.write('dsh web: http://127.0.0.1:3080/?token=wrong-origin\r\n');
    assert.equal(supervisor.getToken(), undefined);
    children[0].stdout.write('dsh web: http://127.0.0.1:13080/?to');
    children[0].stdout.write('ken=first-token\r\n');
    await client.list();
    const firstGeneration = supervisor.getGeneration();
    assert.ok(firstGeneration);
    assert.notEqual(firstGeneration, supervisor.getToken());
    const restarted = once(started, 'child');
    sockets[0].close();
    children[0].kill();
    assert.equal(supervisor.getGeneration(), null);
    await assert.rejects(client.list(), { code: 'dsh_unavailable', status: 503 });
    const [next] = await restarted;
    next.stdout.write('dsh web: http://127.0.0.1:13080/?token=second-token\n');
    await client.list();
    assert.equal(sockets.length, 2);
    assert.deepEqual(tokens, ['first-token', 'second-token']);
    assert.notEqual(supervisor.getGeneration(), firstGeneration);
    assert.doesNotMatch(logs.join('\n'), /first-token|second-token|wrong-origin/);
  } finally { supervisor.close(); client.close(); }
  assert.equal(supervisor.getToken(), undefined);
});

test('approval transport delegates invisible/unrelated requests and replies only by explicit decision on same peer', async () => {
  const { client, calls, sockets, event } = protocolClient();
  try {
    await client.list(); await flush();
    event('invisible'); await flush();
    assert.deepEqual(calls.at(-1).args, { clientId: 'client-1', eventId: 'invisible', outcome: { kind: 'next' } });
    await client.interactions();
    event('other', 'userQuestions/ask'); await flush();
    assert.deepEqual(calls.at(-1).args.outcome, { kind: 'next' });
    event('approve');
    assert.deepEqual((await client.interactions()).pending.map(p => p.eventId), ['approve']);
    const before = calls.length;
    await assert.rejects(client.decide('approve', 'allowed'), { status: 400 });
    assert.equal(calls.length, before);
    await client.decide('approve', 'allowed-once');
    assert.deepEqual(calls.at(-1).args, { clientId: 'client-2', eventId: 'approve', outcome: { kind: 'result', value: 'allowed-once' } });
    assert.equal(calls.at(-1).cookie, sockets[0].cookie);
    assert.ok(calls.every(call => !call.url.includes('never-expose-this')));
    await assert.rejects(client.decide('approve', 'rejected'), { status: 409 });
    event('cancelled'); sockets[0].item({ type: 'cancel', eventId: 'cancelled' });
    assert.deepEqual((await client.interactions()).pending, []);
    await assert.rejects(client.decide('cancelled', 'allowed-once'), { status: 409 });
    event('reject'); await client.decide('reject', 'rejected');
    assert.deepEqual(calls.at(-1).args.outcome, { kind: 'result', value: 'rejected' });
  } finally { client.close(); }
});

test('live user questions require opt-in and accept one answer on their original peer', async () => {
  const { client, calls, sockets } = protocolClient();
  const question = eventId => ({ type: 'waterfall', event: 'user-questions/request', eventId, agentId: 'a', request: {
    questions: [{ id: 'q', question: 'Choose', options: [{ label: 'A' }, { label: 'B' }] }]
  } });
  try {
    await client.interactions(); await flush();
    sockets[0].item(question('old-client')); await flush();
    assert.equal(calls.at(-1).args.outcome.kind, 'next');
    await client.interactions({ questions: true }); await flush();
    sockets[0].item(question('live'));
    assert.deepEqual((await client.interactions()).pending, []);
    assert.equal((await client.interactions({ questions: true })).pending[0]?.eventId, 'live');
    await assert.rejects(client.decide('live', 'allowed-once'), { status: 409 });
    await assert.rejects(client.answerInteraction('live', { answers: [{ id: 'q', selected: ['other'] }] }), { status: 400 });
    const answer = { answers: [{ id: 'q', selected: ['B'] }] };
    await client.answerInteraction('live', answer);
    assert.deepEqual(calls.at(-1).args.outcome, { kind: 'result', value: answer });
    await assert.rejects(client.answerInteraction('live', answer), { status: 409 });
    sockets[0].item(question('expired'));
    sockets[0].item({ type: 'cancel', eventId: 'expired' });
    await assert.rejects(client.answerInteraction('expired', answer), { status: 409 });
  } finally { client.close(); }
});

test('heartbeat expiration delegates pending requests and disconnect invalidates generation', async () => {
  const fixture = protocolClient({ heartbeatMs: 25 });
  const { client, event, calls, sockets } = fixture;
  try {
    await client.interactions(); await flush(); event('expires');
    await new Promise(resolve => setTimeout(resolve, 45));
    assert.deepEqual(calls.at(-1).args, { clientId: 'client-1', eventId: 'expires', outcome: { kind: 'next' } });
    await assert.rejects(client.decide('expires', 'allowed-once'), { status: 409 });
    await client.interactions(); event('disconnect'); sockets[0].close();
    assert.deepEqual((await client.interactions()).pending, []);
    await assert.rejects(client.decide('disconnect', 'allowed-once'), { status: 409 });
    event('hidden'); await client.release();
    assert.deepEqual(calls.at(-1).args.outcome, { kind: 'next' });
  } finally { client.close(); }
});

test('failed result delivery closes its peer and never retries an approval on a replacement peer', async () => {
  const { client, event, sockets, calls, failResults } = protocolClient();
  try {
    await client.interactions(); await flush(); event('failure'); failResults();
    await assert.rejects(client.decide('failure', 'allowed-once'), { code: 'dsh_http' });
    assert.equal(sockets[0].readyState, 3);
    await client.interactions(); await flush();
    await assert.rejects(client.decide('failure', 'allowed-once'), { status: 409 });
    assert.equal(calls.filter(call => call.endpoint === '$events/result').length, 1);
  } finally { client.close(); }
});

test('allowlisted client methods use installed DSH argument schemas', async () => {
  const { client, calls } = protocolClient();
  try {
    await client.create({ cwd: 'C:\\project' }); assert.deepEqual(calls.at(-1).args, { request: { cwd: 'C:\\project' } });
    await client.rename('one', 'Title'); assert.deepEqual(calls.at(-1).args, { request: { sessionId: 'one', title: 'Title' } });
    await client.fork('one', { atSeq: 3 }); assert.deepEqual(calls.at(-1).args, { request: { sessionId: 'one', atSeq: 3 } });
    await client.page('one', { throughSeq: 8, beforeSeq: 4 }); assert.deepEqual(calls.at(-1).args, { request: { address: { kind: 'session', sessionId: 'one' }, throughSeq: 8, beforeSeq: 4 } });
    await client.models(); assert.equal(calls.at(-1).endpoint, 'session/modelCatalog'); assert.deepEqual(calls.at(-1).args, {});
    await client.selectModel('one', { provider: 'p', model: 'm' }); assert.deepEqual(calls.at(-1).args, { request: { sessionId: 'one', provider: 'p', model: 'm' } });
    await client.queue('one', { itemId: 'i', action: { kind: 'remove' } }); assert.equal(calls.at(-1).endpoint, 'session/updateQueue');
    await client.permission('one', 'workspace-write'); assert.deepEqual(calls.at(-1).args, { agentId: 'one', line: '/permission workspace-write', submittedAttachments: [] });
    await assert.rejects(client.permission('one', 'workspace-write\n/cwd evil'), { status: 400 });
    await assert.rejects(client.permission('one', 'unknown'), { status: 400 });
    await client.answerQuestions('one', 'call', { answers: [{ id: 'q', selected: ['Yes'] }] }); assert.deepEqual(calls.at(-1).args, { agentId: 'one', callId: 'call', answer: { answers: [{ id: 'q', selected: ['Yes'] }] } });
  } finally { client.close(); }
});

test('terra catalog filters only target efforts and advertises the same medium default as selection', async () => {
  const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(id => ({ id, name: `Effort ${id}`, description: `${id} detail` }));
  const otherModel = { id: 'other', reasoning: { efforts, defaultEffort: 'none' } };
  const otherProvider = { id: 'other', models: [{ id: 'gpt-6.1-terra', reasoning: { efforts, defaultEffort: 'minimal' } }] };
  for (const defaultEffort of [undefined, 'none', 'high', 'low', 'max']) {
    const reasoning = { efforts, description: 'Retain metadata', ...(defaultEffort === undefined ? {} : { defaultEffort }) };
    const catalog = { groups: [{ id: 'iottepagpt', name: 'Provider', models: [{ id: 'gpt-6.1-terra', name: 'Terra', reasoning }, otherModel] }, otherProvider], revision: 9 };
    const before = structuredClone(catalog);
    const { client, calls } = protocolClient({ rpcValues: { 'session/modelCatalog': catalog } });
    try {
      const result = await client.models();
      const target = result.groups[0].models[0];
      assert.deepEqual(target.reasoning.efforts, efforts.filter(effort => ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort.id)));
      assert.equal(target.reasoning.defaultEffort, 'medium');
      assert.equal(target.reasoning.description, 'Retain metadata');
      assert.equal(target.name, 'Terra'); assert.equal(result.groups[0].name, 'Provider'); assert.equal(result.revision, 9);
      assert.deepEqual(result.groups[0].models[1], otherModel); assert.deepEqual(result.groups[1], otherProvider);
      assert.deepEqual(catalog, before, 'upstream catalog must not be mutated');
      assert.deepEqual(calls.map(call => call.endpoint), ['session/modelCatalog']);
    } finally { client.close(); }
  }
});

test('terra selection defaults without fetching a catalog and rejects explicit illegal efforts before RPC', async () => {
  const { client, calls } = protocolClient();
  const target = { provider: 'iottepagpt', model: 'gpt-6.1-terra' };
  try {
    await client.selectModel('one', target);
    assert.deepEqual(calls[0].args, { request: { sessionId: 'one', ...target, reasoningEffort: 'medium' } });
    assert.deepEqual(target, { provider: 'iottepagpt', model: 'gpt-6.1-terra' });
    for (const reasoningEffort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      await client.selectModel('one', { ...target, reasoningEffort });
      assert.equal(calls.at(-1).args.request.reasoningEffort, reasoningEffort);
    }
    const count = calls.length;
    for (const reasoningEffort of ['off', 'none', 'minimal', 'ultra', 'HIGH', '', ' high ', null, false, 0, [], {}]) {
      await assert.rejects(client.selectModel('one', { ...target, reasoningEffort }), err => {
        assert.equal(err.code, 'invalid'); assert.equal(err.status, 400);
        assert.match(err.message, /reasoningEffort.*iottepagpt\/gpt-6\.1-terra.*low, medium, high, xhigh, max/);
        return true;
      });
    }
    assert.equal(calls.length, count, 'invalid selections must not issue an RPC');
    for (const options of [{ provider: 'other', model: target.model, reasoningEffort: 'none' }, { provider: target.provider, model: 'other', reasoningEffort: 'minimal' }, { provider: 'other', model: 'other' }]) {
      await client.selectModel('one', options);
      assert.deepEqual(calls.at(-1).args, { request: { sessionId: 'one', ...options } });
    }
    const promptStart = calls.length;
    await client.prompt('unknown-existing-session', 'hello', 'queue');
    assert.deepEqual(calls.slice(promptStart).map(call => call.endpoint), ['session/prompt']);
    assert.deepEqual(calls.at(-1).args.request.content, [{ type: 'text', text: 'hello' }]);
    assert.equal(Object.hasOwn(calls.at(-1).args.request, 'reasoningEffort'), false);
    assert.equal(calls.some(call => call.endpoint === 'session/modelCatalog'), false);
  } finally { client.close(); }
});

test('terra REST model aliases use client validation and leave pi selections and catalog untouched', async () => {
  const target = { provider: 'iottepagpt', model: 'gpt-6.1-terra' };
  const catalog = { groups: [{ id: target.provider, models: [{ id: target.model, reasoning: { efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'].map(id => ({ id, name: id })) } }] }] };
  const { client: dsh, calls } = protocolClient({ rpcValues: { 'session/modelCatalog': catalog } });
  const piCalls = [];
  const piModel = { provider: target.provider, id: target.model, reasoning: { efforts: [{ id: 'none' }], defaultEffort: 'none' } };
  const client = createEngineRouter({ dsh, pi: {
    models: async () => ({ models: [piModel] }),
    selectModel: async (id, options) => { piCalls.push({ id, options }); return { accepted: true }; }
  } });
  const server = createServer({ client, csrfToken: 'terra-csrf', publicPort: 18786 }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = (path, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path, method: body === undefined ? 'GET' : 'POST', headers: { host: '127.0.0.1:18786', origin: 'http://127.0.0.1:18786', 'content-type': 'application/json', 'x-csrf-token': 'terra-csrf' } }, res => {
      let value = ''; res.setEncoding('utf8'); res.on('data', chunk => { value += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(value) }));
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  try {
    // Select first: the omitted-effort path must work before any directory request.
    for (const action of ['model', 'selectModel']) {
      assert.equal((await request(`/api/sessions/one/${action}`, target)).status, 200);
      assert.deepEqual(calls.at(-1).args, { request: { sessionId: 'one', ...target, reasoningEffort: 'medium' } });
      const count = calls.length;
      for (const reasoningEffort of ['off', 'none', 'minimal', '', null, 0]) {
        const reply = await request(`/api/sessions/one/${action}`, { ...target, reasoningEffort });
        assert.equal(reply.status, 400); assert.equal(reply.body.error.code, 'invalid');
        assert.match(reply.body.error.message, /reasoningEffort.*low, medium, high, xhigh, max/);
      }
      assert.equal(calls.length, count);
    }
    assert.deepEqual(calls.map(call => call.endpoint), ['session/selectModel', 'session/selectModel']);
    const response = await request('/api/models');
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.groups[0].models[0].reasoning.efforts.map(effort => effort.id), ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(response.body.groups[0].models[0].reasoning.defaultEffort, 'medium');
    assert.deepEqual(response.body.models, [{ ...piModel, engine: 'pi' }]);
    for (const action of ['model', 'selectModel']) {
      assert.equal((await request(`/api/sessions/pi%3Aone/${action}`, target)).status, 200);
      assert.equal((await request(`/api/sessions/pi%3Aone/${action}`, { ...target, reasoningEffort: 'none' })).status, 200);
    }
    assert.deepEqual(piCalls, [0, 1].flatMap(() => [{ id: 'one', options: target }, { id: 'one', options: { ...target, reasoningEffort: 'none' } }]));
  } finally { await new Promise(resolve => server.close(resolve)); client.close(); }
});

test('REST controls validate payloads and enforce Origin/CSRF on interaction decisions', async () => {
  const calls = [];
  const client = Object.fromEntries(['create', 'rename', 'fork', 'page', 'models', 'selectModel', 'queue', 'permissions', 'permission', 'answerQuestions', 'interactions', 'decide', 'release'].map(name => [name, async (...args) => { calls.push([name, ...args]); return { accepted: true }; }]));
  const port = 18789;
  const server = createServer({ client, publicPort: port, csrfToken: 'csrf' }).listen(port, '127.0.0.1'); await once(server, 'listening');
  const base = `http://127.0.0.1:${port}`;
  const post = (path, body, headers = {}) => fetch(base + path, { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-csrf-token': 'csrf', ...headers }, body: JSON.stringify(body) });
  try {
    for (const [path, body, method] of [
      ['/api/sessions', { cwd: 'C:\\project' }, 'create'],
      ['/api/sessions/a/rename', { title: 'New' }, 'rename'],
      ['/api/sessions/a/fork', { atSeq: 4 }, 'fork'],
      ['/api/sessions/a/model', { provider: 'p', model: 'm' }, 'selectModel'],
      ['/api/sessions/a/permission', { value: 'workspace-write' }, 'permission'],
      ['/api/sessions/a/queue', { itemId: 'q', action: { kind: 'edit', content: [{ type: 'text', text: 'new' }] } }, 'queue'],
      ['/api/sessions/a/questions/c', { answers: [{ id: 'q', selected: [], custom: 'answer' }] }, 'answerQuestions'],
      ['/api/interactions/e', { decision: 'rejected' }, 'decide'],
      ['/api/interactions/heartbeat', { active: false }, 'release']
    ]) { assert.equal((await post(path, body)).status, 200, path); assert.equal(calls.at(-1)[0], method); }
    assert.equal((await fetch(base + '/api/sessions/a/page?throughSeq=10&beforeSeq=5&maxMessages=20')).status, 200);
    assert.deepEqual(calls.at(-1), ['page', 'a', { throughSeq: 10, beforeSeq: 5, maxMessages: 20 }]);
    for (const path of ['/api/models', '/api/permissions', '/api/interactions']) assert.equal((await fetch(base + path)).status, 200);
    const before = calls.length;
    for (const [path, body] of [
      ['/api/sessions', { cwd: 'x', workspaceId: 'y' }],
      ['/api/sessions/a/model', { provider: 'p', model: 'm', endpoint: 'evil' }],
      ['/api/sessions/a/queue', { itemId: 'i', action: { kind: 'edit', content: [{ type: 'image', data: 'abc' }] } }],
      ['/api/sessions/a/permission', { value: 'auto\n/cwd evil' }],
      ['/api/interactions/e', { decision: 'allowed-always' }],
      ['/api/interactions/e', { decision: 'allowed-once', clientId: 'spoofed' }]
    ]) assert.equal((await post(path, body)).status, 400, path);
    assert.equal((await post('/api/interactions/e', { decision: 'allowed-once' }, { origin: 'http://evil.test' })).status, 403);
    assert.equal((await post('/api/interactions/e', { decision: 'allowed-once' }, { 'x-csrf-token': 'wrong' })).status, 403);
    assert.equal((await fetch(base + '/api/interactions', { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
    assert.equal((await fetch(base + '/api/sessions/a/page?throughSeq=NaN')).status, 400);
    assert.equal((await post('/api/rpc', { endpoint: 'commands/execute' })).status, 404);
    assert.equal(calls.length, before);
  } finally { server.close(); }
});


test('continuous follow preserves schema frames, isolates cancellation, and replaces closed peers', async () => {
  const { client, frames, sockets } = protocolClient();
  const received = [], failures = [];
  try {
    const cancel = await client.follow('one', frame => received.push(frame), err => failures.push(err.code));
    const open = frames.at(-1), peer = sockets[0];
    assert.deepEqual(open.payload, { args: { request: { address: { kind: 'session', sessionId: 'one' }, assistantStream: true } } });
    const values = [
      { type: 'snapshot', header: { id: 'one' }, records: [], cursor: 8, hasMore: false, projections: {}, assistantStream: { revision: 1 } },
      { type: 'event', event: { type: 'user/message', seq: 9, time: 1, data: { text: 'hi' } } },
      { type: 'assistant-stream', frame: { type: 'start', attemptId: 'attempt', revision: 2, startedAfterSeq: 9, turn: 1, step: 1 } },
      { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt', revision: 3, index: 0, time: 2, chunk: ['text', 'hello'] } },
      { type: 'assistant-stream', frame: { type: 'end', attemptId: 'attempt', revision: 4, index: 1, outcome: { kind: 'committed', eventType: 'assistant/message', seq: 10 } } }
    ];
    for (const value of values) peer.emit('message', JSON.stringify({ type: 'item', streamId: open.streamId, value }));
    assert.deepEqual(received, values);
    assert.equal(frames.filter(f => f.type === 'cancel').length, 0);
    const other = []; const cancelOther = await client.follow('two', f => other.push(f), err => failures.push(err.code));
    const otherId = frames.at(-1).streamId;
    cancel(); cancel();
    assert.deepEqual(frames.at(-1), { type: 'cancel', streamId: open.streamId });
    assert.equal(frames.filter(f => f.type === 'cancel').length, 1);
    peer.emit('message', JSON.stringify({ type: 'item', streamId: open.streamId, value: values[1] }));
    peer.emit('message', JSON.stringify({ type: 'item', streamId: otherId, value: values[0] }));
    assert.equal(received.length, values.length); assert.equal(other.length, 1);
    assert.equal(peer.readyState, 1);
    peer.close(); assert.deepEqual(failures, ['dsh_unavailable']); cancelOther();
    const stop = await client.follow('three', () => {}); assert.equal(sockets.length, 2); stop();
    // CLOSING peers must not be reused even before their close callback arrives.
    sockets[1].readyState = 2;
    const stopFresh = await client.follow('four', () => {}); assert.equal(sockets.length, 3); stopFresh();
  } finally { client.close(); }
});

test('SSE sends safe named frames and cancels an asynchronously opened stream on browser disconnect', async () => {
  let onFrame, onError, resolveCancel, cancelCount = 0, followCount = 0;
  const client = { follow: (id, frame, failure) => {
    assert.equal(id, 'one'); followCount++; onFrame = frame; onError = failure;
    return new Promise(resolve => { resolveCancel = resolve; });
  } };
  const server = createServer({ client, publicPort: 18790 }).listen(18790, '127.0.0.1'); await once(server, 'listening');
  const base = 'http://127.0.0.1:18790';
  let request, response;
  try {
    for (const headers of [{ origin: 'http://evil.test' }, { host: 'evil.test' }, { 'sec-fetch-site': 'cross-site' }]) {
      const status = await new Promise((resolve, reject) => {
        const denied = http.get(base + '/api/sessions/one/events', { headers }, reply => { resolve(reply.statusCode); reply.resume(); });
        denied.on('error', reject);
      });
      assert.equal(status, 403);
    }
    assert.equal(followCount, 0);
    response = await new Promise((resolve, reject) => { request = http.get(base + '/api/sessions/one/events', resolve); request.on('error', reject); });
    assert.equal(response.statusCode, 200); assert.match(response.headers['content-type'], /^text\/event-stream/);
    assert.equal(response.headers['cache-control'], 'no-store');
    let output = ''; response.setEncoding('utf8'); response.on('data', data => { output += data; });
    await flush();
    const value = { type: 'event', event: { data: 'hello\n\nevent:failure\ndata:injected' } };
    onFrame(value); await flush(); await flush();
    assert.ok(output.startsWith(': connected\n\n'));
    assert.ok(output.includes(`event:frame\ndata:${JSON.stringify(value)}\n\n`));
    response.destroy(); await once(response, 'close'); await flush();
    resolveCancel(() => { cancelCount++; }); await flush(); assert.equal(cancelCount, 1);
    onFrame(value); onError(new Error('secret cookie')); assert.equal(cancelCount, 1);
  } finally { response?.destroy(); request?.destroy(); server.close(); }
});

test('SSE reports sanitized failures and releases upstream streams', async () => {
  let emitError, cancels = 0;
  const client = { follow: async (_id, _frame, failure) => { emitError = failure; return () => { cancels++; }; } };
  const server = createServer({ client, publicPort: 18791 }).listen(18791, '127.0.0.1'); await once(server, 'listening');
  try {
    const res = await fetch('http://127.0.0.1:18791/api/sessions/one/events');
    emitError(Object.assign(new Error('never-expose-this cookie=secret'), { code: 'secret' }));
    const output = await res.text(); assert.ok(output.includes('event:failure\n')); assert.ok(!output.includes('secret'));
    assert.equal(cancels, 1);
  } finally { server.close(); }
});

test('follow bounds concurrent streams and rejects oversized mux messages without exposing upstream errors', async () => {
  const { client, sockets, frames } = protocolClient();
  const stops = [], failures = [];
  try {
    for (let i = 0; i < 32; i++) stops.push(await client.follow(`session-${i}`, () => {}, err => failures.push(err.code)));
    await assert.rejects(client.follow('overflow', () => {}), { code: 'capacity' });
    stops[0]();
    stops.push(await client.follow('replacement', () => {}, err => failures.push(err.code)));
    const id = frames.at(-1).streamId;
    sockets[0].emit('message', JSON.stringify({ type: 'error', streamId: id, error: { message: 'token=secret' } }));
    assert.deepEqual(failures, ['dsh_stream']);
    assert.equal(sockets[0].readyState, 1);
    sockets[0].emit('message', 'x'.repeat(4 * 1024 * 1024 + 1));
    assert.equal(sockets[0].readyState, 3);
    assert.equal(failures.length, 32);
    assert.ok(failures.every(code => ['dsh_stream', 'dsh_unavailable'].includes(code)));
  } finally { for (const stop of stops) stop(); client.close(); }
});

test('SSE bounds frame buffers and cancels the corresponding upstream stream', async () => {
  let emitFrame, cancels = 0;
  const client = { follow: async (_id, frame) => { emitFrame = frame; return () => { cancels++; }; } };
  const server = createServer({ client, publicPort: 18792 }).listen(18792, '127.0.0.1'); await once(server, 'listening');
  let response;
  try {
    response = await new Promise((resolve, reject) => { const request = http.get('http://127.0.0.1:18792/api/sessions/one/events', resolve); request.on('error', reject); });
    response.on('error', () => {}); response.resume();
    const closed = new Promise(resolve => response.once('close', resolve));
    emitFrame({ type: 'snapshot', records: ['x'.repeat(4 * 1024 * 1024)] });
    await closed; assert.equal(cancels, 1);
  } finally { response?.destroy(); server.close(); }
});


test('ping measures console reachability without accessing DSH or mutating state', async () => {
  let clientAccesses = 0;
  const client = new Proxy({}, { get() { clientAccesses++; throw new Error('Ping must not access DSH'); } });
  const port = 18792, base = `http://127.0.0.1:${port}`;
  const server = createServer({ client, publicPort: port, csrfToken: 'ping-secret' }).listen(port, '127.0.0.1'); await once(server, 'listening');
  try {
    for (const headers of [{}, { origin: base }]) {
      const reply = await fetch(base + '/api/ping', { headers });
      assert.equal(reply.status, 200);
      assert.deepEqual(await reply.json(), { ok: true });
      assert.equal(reply.headers.get('cache-control'), 'no-store');
      assert.match(reply.headers.get('content-type'), /application\/json/);
    }
    assert.equal(clientAccesses, 0);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('ping uses existing Host and browser origin guards and rejects mutation methods', async () => {
  let clientAccesses = 0;
  const client = new Proxy({}, { get() { clientAccesses++; throw new Error('Unexpected DSH access'); } });
  const port = 18793, base = `http://127.0.0.1:${port}`;
  const server = createServer({ client, publicPort: port, csrfToken: 'ping-secret' }).listen(port, '127.0.0.1'); await once(server, 'listening');
  try {
    for (const headers of [{ origin: 'https://evil.test' }, { 'sec-fetch-site': 'cross-site' }]) {
      assert.equal((await fetch(base + '/api/ping', { headers })).status, 403);
    }
    const invalidHost = await new Promise((resolve, reject) => {
      const req = http.get(base + '/api/ping', { headers: { host: 'evil.test' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
    });
    assert.equal(invalidHost, 403);
    assert.equal((await fetch(base + '/api/ping', { method: 'POST', headers: { origin: base, 'content-type': 'application/json', 'x-csrf-token': 'ping-secret' }, body: '{}' })).status, 405);
    assert.equal((await fetch(base + '/api/ping', { method: 'DELETE' })).status, 405);
    assert.equal(clientAccesses, 0);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});


test('foreground reclaim renews event subscription for pending host replay without reconnecting history or approving', async () => {
 const {client,frames,sockets,calls,event}=protocolClient();
 try {
  await client.list();await flush();event('already-waiting');await flush();
  assert.equal(calls.at(-1).args.outcome.kind,'next');
  const first=frames.find(frame=>frame.endpoint==='$events').streamId;
  await client.interactions();await flush();
  assert.equal(sockets.length,1,'same connection remains available to history');
  assert.ok(frames.some(frame=>frame.type==='cancel'&&frame.streamId===first));
  assert.equal(frames.filter(frame=>frame.endpoint==='$events').length,2);
  event('already-waiting');assert.deepEqual((await client.interactions()).pending.map(item=>item.eventId),['already-waiting']);
  assert.equal(frames.filter(frame=>frame.endpoint==='$events').length,2,'ordinary heartbeats preserve answering ownership');
  assert.equal(calls.filter(call=>call.endpoint==='$events/result'&&call.args.outcome.kind==='result').length,0);
  await client.release();await client.interactions();await flush();
  assert.equal(frames.filter(frame=>frame.endpoint==='$events').length,3,'return from background requests pending replay');
  event('already-waiting');assert.equal((await client.interactions()).pending.length,1);
  await client.decide('already-waiting','rejected');assert.equal(calls.at(-1).args.outcome.value,'rejected');assert.equal(calls.at(-1).args.clientId,'client-3','replayed decisions use the fresh answering identity');
 }finally{client.close();}
});


test('reuses the HTTP socket across a foreground RTT probe interval', async () => {
  const server = createServer({ client: {} });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const port = server.address().port;
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  let connections = 0; server.on('connection', () => connections++);
  const ping = () => new Promise((resolve, reject) => {
    const request = http.get({ hostname: '127.0.0.1', port, path: '/api/ping', agent, headers: { host: '127.0.0.1:8787' } }, response => {
      let body = ''; response.setEncoding('utf8'); response.on('data', chunk => body += chunk);
      response.on('end', () => resolve({ status: response.statusCode, body, reused: request.reusedSocket, keepAlive: response.headers['keep-alive'] }));
    }); request.on('error', reject);
  });
  try {
    const first = await ping(); assert.equal(first.status, 200); assert.deepEqual(JSON.parse(first.body), { ok: true });
    assert.match(first.keepAlive, /timeout=30/);
    await new Promise(resolve => setTimeout(resolve, 10200));
    const next = await ping(); assert.equal(next.status, 200); assert.equal(next.reused, true); assert.equal(connections, 1);
  } finally { agent.destroy(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});


const activityEvent = (seq, type, kind) => ({ type: 'event', event: { seq, type, data: kind ? { reason: { kind, error: { message: 'private failure' } } } : {} } });

test('observed follow lifecycle updates summary activity and ETags inside the list cache lease', async () => {
  let emit, listCalls = 0, historyCalls = 0;
  const fixture = await summaryFixture({
    list: async () => { listCalls++; return { items: [{ sessionId: 'one', running: false }, { sessionId: 'unseen', running: false }] }; },
    history: async () => { historyCalls++; return { records: [] }; },
    follow: async (_id, frame) => { emit = frame; return () => {}; }
  }, { now: () => 100 });
  let stream;
  try {
    let reply = await fixture.get();
    assert.equal(JSON.parse(reply.body).items[0].activity, undefined);
    stream = await fixture.events();
    emit({ type: 'snapshot', records: [activityEvent(1, 'turn/start')], cursor: 1 });
    reply = await fixture.get(undefined, { 'if-none-match': reply.headers.etag });
    assert.equal(reply.status, 200);
    assert.deepEqual(JSON.parse(reply.body).items[0].activity, { state: 'running', seq: 1 });
    let seq = 1;
    for (const [reason, state] of [['completed', 'ended'], ['error', 'error'], ['interrupted', 'error'], ['max-tokens', 'error'], ['aborted', 'stopped'], ['blocked', 'blocked'], ['forked', 'unknown']]) {
      emit(activityEvent(++seq, 'turn/start'));
      emit(activityEvent(++seq, 'turn/end', reason));
      const changed = await fixture.get(undefined, { 'if-none-match': reply.headers.etag });
      assert.equal(changed.status, 200);
      assert.notEqual(changed.headers.etag, reply.headers.etag);
      assert.deepEqual(JSON.parse(changed.body).items[0].activity, { state, seq, reason });
      assert.equal(JSON.parse(changed.body).items[1].activity, undefined);
      assert.ok(!changed.body.includes('private failure'));
      reply = changed;
    }
    emit({ type: 'assistant-stream', revision: 50 });
    assert.equal((await fixture.get(undefined, { 'if-none-match': reply.headers.etag })).status, 304);
    assert.equal(listCalls, 1); assert.equal(historyCalls, 0);
  } finally { stream?.destroy(); await fixture.close(); }
});

test('history and page observations share a highest-event watermark and leave full responses untouched', async () => {
  let listCalls = 0, historyCalls = 0, pageCalls = 0;
  let history = { records: [activityEvent(20, 'turn/start'), activityEvent(22, 'step/start')], hasMore: true, cursor: 22 };
  let page = { records: [activityEvent(21, 'turn/end', 'completed')] };
  const list = { items: [{ sessionId: 'one', running: false }] };
  const fixture = await summaryFixture({
    list: async () => { listCalls++; return list; },
    history: async () => { historyCalls++; return history; },
    page: async () => { pageCalls++; return page; }
  }, { now: () => 100 });
  try {
    await fixture.get();
    assert.deepEqual(JSON.parse((await fixture.get('/api/sessions/one/history')).body), history);
    let reply = await fixture.get();
    assert.deepEqual(JSON.parse(reply.body).items[0].activity, { state: 'running', seq: 20 });
    assert.deepEqual(JSON.parse((await fixture.get('/api/sessions/one/page?throughSeq=22')).body), page);
    assert.equal((await fixture.get(undefined, { 'if-none-match': reply.headers.etag })).status, 304);
    history = { records: [activityEvent(23, 'turn/end', 'completed'), activityEvent(20, 'turn/start')], cursor: 23 };
    await fixture.get('/api/sessions/one/history');
    reply = await fixture.get();
    assert.deepEqual(JSON.parse(reply.body).items[0].activity, { state: 'ended', seq: 23, reason: 'completed' });
    history = { records: [activityEvent(23, 'turn/end', 'error')] };
    await fixture.get('/api/sessions/one/history');
    assert.equal((await fixture.get(undefined, { 'if-none-match': reply.headers.etag })).status, 304);
    assert.equal(listCalls, 1); assert.equal(historyCalls, 3); assert.equal(pageCalls, 1);
    assert.deepEqual(JSON.parse((await fixture.get('/api/sessions')).body), list);
    assert.equal(listCalls, 2);
  } finally { await fixture.close(); }
});

test('incomplete histories and nonrunning list rows never imply a completed turn', async () => {
  const histories = {
    one: { records: [activityEvent(90, 'assistant/message')], hasMore: true, cursor: 90 },
    empty: { records: [], hasMore: false, cursor: 0 },
    invalid: { records: [activityEvent(-1, 'turn/end', 'completed'), activityEvent(undefined, 'turn/end', 'completed')] }
  };
  let historyCalls = 0, listCalls = 0;
  const fixture = await summaryFixture({
    list: async () => { listCalls++; return { items: Object.keys(histories).map(sessionId => ({ sessionId, running: false })) }; },
    history: async id => { historyCalls++; return histories[id]; }
  });
  try {
    for (const id of Object.keys(histories)) await fixture.get(`/api/sessions/${id}/history`);
    const reply = JSON.parse((await fixture.get()).body);
    assert.ok(reply.items.every(item => !Object.hasOwn(item, 'activity')));
    assert.equal(historyCalls, 3); assert.equal(listCalls, 1);
  } finally { await fixture.close(); }
});

test('activity retention is bounded and cached summary rows drop evicted outcomes without refetching', async () => {
  let listCalls = 0;
  const fixture = await summaryFixture({
    list: async () => { listCalls++; return { items: [{ sessionId: 's0' }, { sessionId: 's512' }] }; },
    history: async () => ({ records: [activityEvent(1, 'turn/end', 'completed')] })
  }, { now: () => 100 });
  try {
    await fixture.get('/api/sessions/s0/history');
    const first = await fixture.get();
    assert.equal(JSON.parse(first.body).items[0].activity.state, 'ended');
    for (let index = 1; index <= 512; index++) await fixture.get(`/api/sessions/s${index}/history`);
    const changed = await fixture.get(undefined, { 'if-none-match': first.headers.etag });
    assert.equal(changed.status, 200);
    assert.equal(JSON.parse(changed.body).items[0].activity, undefined);
    assert.deepEqual(JSON.parse(changed.body).items[1].activity, { state: 'ended', seq: 1, reason: 'completed' });
    assert.equal(listCalls, 1);
  } finally { await fixture.close(); }
});


test('summary discovers child identities before stripping projections without child detail requests', async () => {
  const calls = [];
  const full = { items: [
    { sessionId: 'main', running: false, projections: { values: { subagent: null } } },
    { sessionId: 'projection-child', running: true, title: 'Private child', projections: { values: { subagent: { mode: 'continuable', label: 'Private', seq: 1 }, turnOutline: [{ turn: 7, seq: 40 }] } } },
    { sessionId: 'origin-child', origin: 'subagent', running: false },
    { sessionId: 'parent-child', origin: 'subagent', parentSessionId: 'main', running: false },
    { sessionId: 'catalog-child', running: true },
    { sessionId: 'parent', projections: { values: { subagentCatalog: [{ id: 'catalog-child', label: 'Hidden metadata' }, { id: 'not-listed' }] } } },
    { sessionId: 'unknown-child', projections: { values: { subagent: { mode: 'one-shot', seq: 2 } } } }
  ] };
  const unexpected = () => { assert.fail('summary must not request child details'); };
  const fixture = await summaryFixture({ list: async () => { calls.push('list'); return full; }, history: unexpected, page: unexpected, follow: unexpected });
  try {
    const summary = JSON.parse((await fixture.get()).body);
    assert.deepEqual(summary.items.map(item => item.sessionId), ['main', 'parent']);
    assert.deepEqual(summary.knownChildIds, ['projection-child', 'origin-child', 'parent-child', 'catalog-child', 'not-listed', 'unknown-child']);
    assert.deepEqual(summary.childStates, [
      { sessionId: 'projection-child', state: 'running', runKey: 'turn:7' },
      { sessionId: 'origin-child', state: 'ended', runKey: 'observed:1' },
      { sessionId: 'parent-child', state: 'ended', runKey: 'observed:1' },
      { sessionId: 'catalog-child', state: 'running', runKey: 'observed:1' }
    ]);
    assert.ok(!JSON.stringify(summary).includes('Private') && !JSON.stringify(summary).includes('Hidden metadata'));
    assert.deepEqual(calls, ['list']);
    assert.deepEqual(JSON.parse((await fixture.get('/api/sessions')).body), full);
    assert.deepEqual(calls, ['list', 'list']);
  } finally { await fixture.close(); }
});

test('child checkpoints ignore progress metadata and emit running then ended once per stable turn', async () => {
  const child = { sessionId: 'child', running: true, title: 'First', updatedAt: 1, projections: { kind: 'sequenced', asOfSeq: 10, values: { subagent: { mode: 'continuable', label: 'First', seq: 1 }, turnOutline: [{ turn: 1, seq: 2, response: '' }], sessionStats: { turns: 0, steps: 0 } } } };
  const fixture = await summaryFixture({ list: async () => ({ items: [child] }) });
  const refresh = etag => fixture.get('/api/sessions?summary=1&refresh=1', etag ? { 'if-none-match': etag } : {});
  try {
    const first = await fixture.get();
    assert.deepEqual(JSON.parse(first.body).childStates, [{ sessionId: 'child', state: 'running', runKey: 'turn:1' }]);
    child.updatedAt++; child.title = 'Changed'; child.projections.asOfSeq = 100;
    child.projections.values.subagent.label = 'Changed'; child.projections.values.turnOutline[0].response = 'Progress';
    child.projections.values.sessionStats = { turns: 1, steps: 12 };
    assert.equal((await refresh(first.headers.etag)).status, 304);
    child.running = false;
    const ended = await refresh(first.headers.etag);
    assert.equal(ended.status, 200);
    assert.deepEqual(JSON.parse(ended.body).childStates, [{ sessionId: 'child', state: 'ended', runKey: 'turn:1' }]);
    child.updatedAt++; child.projections.values.turnOutline[0].response = 'Final';
    assert.equal((await refresh(ended.headers.etag)).status, 304);
    // A stale running flag at the same boundary cannot reopen a terminal run.
    child.running = true;
    assert.equal((await refresh(ended.headers.etag)).status, 304);
    child.projections.values.turnOutline.push({ turn: 2, seq: 200 });
    const restarted = await refresh(ended.headers.etag);
    assert.deepEqual(JSON.parse(restarted.body).childStates, [{ sessionId: 'child', state: 'running', runKey: 'turn:2' }]);
    child.running = false;
    const endedAgain = await refresh(restarted.headers.etag);
    assert.deepEqual(JSON.parse(endedAgain.body).childStates, [{ sessionId: 'child', state: 'ended', runKey: 'turn:2' }]);
    assert.equal((await refresh(endedAgain.headers.etag)).status, 304);
  } finally { await fixture.close(); }
});

test('historical children have only a terminal baseline and stats fallback does not churn mid-run', async () => {
  const children = [
    { sessionId: 'history', origin: 'subagent', running: false, projections: { values: { turnOutline: [{ seq: 15 }] } } },
    { sessionId: 'fallback', origin: 'subagent', running: true, projections: { values: { sessionStats: { turns: 3 } } } }
  ];
  const fixture = await summaryFixture({ list: async () => ({ items: children }) });
  try {
    const first = await fixture.get();
    assert.deepEqual(JSON.parse(first.body).childStates, [
      { sessionId: 'history', state: 'ended', runKey: 'seq:15' },
      { sessionId: 'fallback', state: 'running', runKey: 'turns:3' }
    ]);
    children[1].projections.values.sessionStats.turns = 4;
    const refresh = '/api/sessions?summary=1&refresh=1';
    assert.equal((await fixture.get(refresh, { 'if-none-match': first.headers.etag })).status, 304);
    children[1].running = false;
    const ended = JSON.parse((await fixture.get(refresh)).body);
    assert.deepEqual(ended.childStates[1], { sessionId: 'fallback', state: 'ended', runKey: 'turns:3' });
    children[1].running = true;
    const restarted = JSON.parse((await fixture.get(refresh)).body);
    assert.deepEqual(restarted.childStates[1], { sessionId: 'fallback', state: 'running', runKey: 'observed:2' });
  } finally { await fixture.close(); }
});

test('catalog discovery across pages filters cached root cards and retains child checkpoints', async () => {
  const calls = [];
  const child = { sessionId: 'unflagged', running: true, updatedAt: 1, projections: { values: { turnOutline: [{ turn: 2, seq: 15 }] } } };
  const pages = {
    first: { items: [child], cursor: 'parents', hasMore: true },
    parents: { items: [{ sessionId: 'parent', projections: { values: { subagentCatalog: [{ id: 'unflagged' }, { id: 'future-child' }] } } }], cursor: 'children', hasMore: true },
    children: { items: [{ sessionId: 'future-child', running: false, projections: { values: { turnOutline: [{ turn: 1, seq: 2 }] } } }], cursor: null, hasMore: false }
  };
  const fixture = await summaryFixture({ list: async cursor => { calls.push(cursor); return pages[cursor ?? 'first']; } });
  try {
    const first = await fixture.get(); assert.equal(JSON.parse(first.body).items.length, 1);
    const parents = JSON.parse((await fixture.get('/api/sessions?summary=1&cursor=parents')).body);
    assert.deepEqual(parents.knownChildIds, ['unflagged', 'future-child']);
    assert.deepEqual(parents.childStates, [{ sessionId: 'unflagged', state: 'running', runKey: 'turn:2' }]);
    const filtered = await fixture.get(undefined, { 'if-none-match': first.headers.etag });
    assert.equal(filtered.status, 200); assert.deepEqual(JSON.parse(filtered.body).items, []);
    assert.equal(JSON.parse(filtered.body).cursor, 'parents');
    const final = JSON.parse((await fixture.get('/api/sessions?summary=1&cursor=children')).body);
    assert.deepEqual(final.items, []); assert.equal(final.hasMore, false); assert.equal(final.cursor, null);
    assert.deepEqual(final.childStates, [
      { sessionId: 'unflagged', state: 'running', runKey: 'turn:2' },
      { sessionId: 'future-child', state: 'ended', runKey: 'turn:1' }
    ]);
    // Child state remains on the first cached page after other pages complete.
    assert.deepEqual(JSON.parse((await fixture.get()).body).childStates, final.childStates);
    assert.deepEqual(calls, [undefined, 'parents', 'children']);
  } finally { await fixture.close(); }
});

test('child lifecycle capacity does not evict and reset earlier two-checkpoint budgets', async () => {
  let items = Array.from({ length: 1025 }, (_, index) => ({ sessionId: `child-${index}`, origin: 'subagent', running: false, projections: { values: { turnOutline: [{ turn: 1, seq: 2 }] } } }));
  const fixture = await summaryFixture({ list: async () => ({ items }) });
  try {
    const first = JSON.parse((await fixture.get()).body);
    assert.equal(first.childStates.length, 1024); assert.equal(first.knownChildIds.length, 1025);
    items = [items[1024], { ...items[0], running: true }];
    const next = JSON.parse((await fixture.get('/api/sessions?summary=1&refresh=1')).body);
    assert.deepEqual(next.childStates, first.childStates);
    assert.deepEqual(next.knownChildIds, first.knownChildIds);
  } finally { await fixture.close(); }
});


test('explicit child history observations do not rewrite a terminal automatic checkpoint', async () => {
  let reads = 0;
  const child = { sessionId: 'child', origin: 'subagent', running: false, projections: { values: { turnOutline: [{ turn: 1, seq: 2 }] } } };
  const history = { records: [{ type: 'event', event: { type: 'turn/end', seq: 50, data: { turn: 1, reason: { kind: 'error' } } } }], hasMore: false, cursor: 0 };
  const fixture = await summaryFixture({ list: async () => ({ items: [child] }), history: async () => { reads++; return history; } });
  try {
    const first = await fixture.get(); assert.equal(reads, 0);
    const explicit = await fixture.get('/api/sessions/child/history');
    assert.deepEqual(JSON.parse(explicit.body), history); assert.equal(reads, 1);
    assert.equal((await fixture.get(undefined, { 'if-none-match': first.headers.etag })).status, 304);
    const after = JSON.parse((await fixture.get()).body);
    assert.deepEqual(after.childStates, [{ sessionId: 'child', state: 'ended', runKey: 'turn:1' }]);
    assert.ok(!JSON.stringify(after).includes('error'));
  } finally { await fixture.close(); }
});


for (const kind of ['turn', 'seq']) test(`stale overlapping child pages cannot reset ${kind} checkpoint budgets`, async () => {
  const boundary = number => kind === 'turn' ? { turn: number, seq: number * 10 } : { seq: number };
  let current = { sessionId: 'child', origin: 'subagent', running: false, projections: { values: { turnOutline: [boundary(9)] } } };
  const oldPage = structuredClone(current);
  const calls = [];
  const fixture = await summaryFixture({ list: async cursor => { calls.push(cursor); return { items: [cursor === 'old' ? oldPage : current] }; } });
  const refresh = '/api/sessions?summary=1&refresh=1';
  try {
    const first = await fixture.get();
    assert.deepEqual(JSON.parse(first.body).childStates, [{ sessionId: 'child', state: 'ended', runKey: `${kind}:9` }]);
    current = { ...current, running: true, projections: { values: { turnOutline: [boundary(10)] } } };
    const running = await fixture.get(refresh);
    assert.deepEqual(JSON.parse(running.body).childStates, [{ sessionId: 'child', state: 'running', runKey: `${kind}:10` }]);
    const stale = await fixture.get('/api/sessions?summary=1&cursor=old', { 'if-none-match': running.headers.etag });
    assert.equal(stale.status, 304);
    assert.equal((await fixture.get(undefined, { 'if-none-match': running.headers.etag })).status, 304);
    // Neither progress metadata nor a missing boundary can create a new budget.
    current.updatedAt = 999; current.title = 'Progress';
    current.projections.values.sessionStats = { turns: 30, steps: 100 };
    assert.equal((await fixture.get(refresh, { 'if-none-match': running.headers.etag })).status, 304);
    const savedOutline = current.projections.values.turnOutline;
    current.projections.values.turnOutline = [];
    current.running = false;
    assert.equal((await fixture.get(refresh, { 'if-none-match': running.headers.etag })).status, 304);
    current.projections.values.turnOutline = savedOutline;
    const ended = await fixture.get(refresh);
    assert.deepEqual(JSON.parse(ended.body).childStates, [{ sessionId: 'child', state: 'ended', runKey: `${kind}:10` }]);
    oldPage.running = true;
    assert.equal((await fixture.get('/api/sessions?summary=1&cursor=old&refresh=1', { 'if-none-match': ended.headers.etag })).status, 304);
    assert.equal((await fixture.get(refresh, { 'if-none-match': ended.headers.etag })).status, 304);
    current.running = true; current.projections.values.turnOutline = [boundary(11)];
    const next = JSON.parse((await fixture.get(refresh)).body);
    assert.deepEqual(next.childStates, [{ sessionId: 'child', state: 'running', runKey: `${kind}:11` }]);
    assert.ok(calls.includes('old'));
  } finally { await fixture.close(); }
});


test('opt-in replay resumes partial frames without snapshot/history requests and guards first', async () => {
  let emit, fail, follows = 0, cancels = 0, historyCalls = 0;
  const server = createServer({ publicPort: 18786, client: {
    follow(id, onFrame, onError) { follows++; emit = onFrame; fail = onError; onFrame({ type: 'snapshot', records: [] }); return () => cancels++; },
    history() { historyCalls++; throw new Error('unexpected history'); }
  } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sockets = [];
  const connect = (suffix = '?replay=1', headers = {}) => new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: server.address().port, path: `/api/sessions/one/events${suffix}`, headers: { host: '127.0.0.1:18786', ...headers } }, res => {
      const state = { res, text: '', ended: false };
      res.setEncoding('utf8'); res.on('data', chunk => { state.text += chunk; }); res.on('end', () => { state.ended = true; }); sockets.push(res); resolve(state);
    }); req.on('error', reject);
  });
  const until = async predicate => { for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)); } assert.fail('SSE condition timed out'); };
  try {
    const denied = await connect('?replay=1&after=invalid', { origin: 'http://evil.test' });
    await until(() => denied.ended); assert.equal(denied.res.statusCode, 403); assert.equal(follows, 0);
    const first = await connect(); await until(() => first.text.includes('snapshot'));
    const cursor = /^id:(.+)$/m.exec(first.text)[1];
    emit({ type: 'assistant-stream', text: 'unfinished' }); await until(() => first.text.includes('unfinished'));
    const secondCursor = [...first.text.matchAll(/^id:(.+)$/gm)].at(-1)[1];
    first.res.destroy(); await flush();
    emit({ type: 'assistant-stream', text: '-continued' });
    const resumed = await connect(`?replay=1&after=${encodeURIComponent(cursor)}`);
    await until(() => resumed.text.includes('-continued'));
    assert.match(resumed.text, /event:resumed/); assert.ok(!resumed.text.includes('snapshot')); assert.ok(resumed.text.includes('unfinished')); assert.ok(resumed.text.includes(`id:${secondCursor}`));
    assert.equal(follows, 1); assert.equal(historyCalls, 0);
    const invalid = await connect('?replay=1&after=invalid'); await until(() => invalid.ended); assert.match(invalid.text, /reset-required/); assert.equal(follows, 1);
    fail(new Error('private')); await until(() => resumed.ended); assert.ok(!resumed.text.includes('private')); assert.equal(cancels, 1);
    const expired = await connect(`?replay=1&after=${encodeURIComponent(cursor)}`); await until(() => expired.ended); assert.match(expired.text, /reset-required/); assert.equal(follows, 1);
  } finally { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); }
});

test('server close cancels replay upstream retained during disconnect grace', async () => {
  let cancels = 0;
  const server = createServer({ publicPort: 18786, client: { follow(id, emit) { emit({ type: 'snapshot', records: [] }); return () => cancels++; } } }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const response = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/sessions/one/events?replay=1', headers: { host: '127.0.0.1:18786' } }, resolve); req.on('error', reject);
  });
  await once(response, 'data');
  response.destroy(); await flush();
  assert.equal(cancels, 0);
  await new Promise(resolve => server.close(resolve));
  assert.equal(cancels, 1);
});

test('summary preserves ordinary forks whose only lineage signal is parentSessionId', async () => {
  const fork = { sessionId: 'fork', parentSessionId: 'main', title: 'Ordinary fork', running: false };
  const fixture = await summaryFixture({ list: async () => ({ items: [fork] }) });
  try {
    const result = JSON.parse((await fixture.get()).body);
    assert.deepEqual(result.items, [fork]);
    assert.deepEqual(result.childStates, []);
    assert.deepEqual(result.knownChildIds, []);
  } finally { await fixture.close(); }
});


test('main status uses shared summary lease, conditional revisions, guards and 5s/15s refresh', async () => {
  let clock = 100, calls = 0;
  const row = { sessionId: 'root', running: true, title: 'secret', updatedAt: 1, projections: { values: { turnOutline: [{ turn: 1, seq: 1 }] } } };
  const fixture = await summaryFixture({ list: async () => { calls++; return { items: [row,
    { sessionId: 'projection-child', running: true, projections: { values: { subagent: {} } } },
    { sessionId: 'origin-child', origin: 'subagent', running: true },
    { sessionId: 'catalog-child', running: true },
    { sessionId: 'catalog', running: false, projections: { values: { subagentCatalog: [{ id: 'catalog-child' }] } } }
  ] }; } }, { now: () => clock });
  const path = '/api/session-status';
  try {
    assert.equal(JSON.parse((await fixture.get('/api/bootstrap')).body).sessionStatus, true);
    await fixture.get();
    const first = await fixture.get(path);
    const payload = JSON.parse(first.body);
    assert.equal(calls, 1);
    assert.deepEqual(payload.items.map(item => item.sessionId), ['root', 'catalog']);
    assert.match(payload.revision, /^[\w-]+\.\d+$/);
    assert.equal(payload.items[0].runKey, 'turn:1');
    assert.ok(!first.body.includes('updatedAt') && !first.body.includes('secret') && !first.body.includes('child'));
    assert.equal(first.headers.etag, `"${payload.revision}"`);
    assert.match(first.headers['server-timing'], /console;dur=/);
    clock += 4999;
    assert.equal((await fixture.get(path, { 'if-none-match': `"other", W/${first.headers.etag}` })).status, 304);
    assert.equal(calls, 1);
    row.running = false; clock++;
    const ended = await fixture.get(path);
    assert.equal(calls, 2);
    const terminal = JSON.parse(ended.body).items[0];
    assert.deepEqual(terminal.activity, { state: 'ended' });
    assert.notEqual(terminal.version, payload.items[0].version);
    row.updatedAt++; row.title = 'new secret'; clock += 14999;
    assert.equal((await fixture.get(path, { 'if-none-match': ended.headers.etag })).status, 304);
    assert.equal(calls, 2);
    clock++;
    assert.equal((await fixture.get(path, { 'if-none-match': ended.headers.etag })).status, 304);
    assert.equal(calls, 3);
    for (const headers of [{ host: 'evil.test' }, { origin: 'http://evil.test' }, { 'sec-fetch-site': 'cross-site' }]) {
      assert.equal((await fixture.get(path, { ...headers, 'if-none-match': '*' })).status, 403);
    }
    assert.equal((await fixture.get(path + '?refresh=1')).status, 400);
    assert.equal(calls, 3);
  } finally { await fixture.close(); }
});

test('precise main lifecycle immediately overrides stale list rows and later turns get new versions', async () => {
  let clock = 100, calls = 0, record = activityEvent(2, 'turn/end', 'completed');
  const row = { sessionId: 'root', running: true, updatedAt: 1, projections: { values: { turnOutline: [{ turn: 1, seq: 1 }] } } };
  const fixture = await summaryFixture({ list: async () => { calls++; return { items: [row] }; }, history: async () => ({ records: [record] }) }, { now: () => clock });
  const status = async () => JSON.parse((await fixture.get('/api/session-status')).body);
  try {
    const initial = await status();
    await fixture.get('/api/sessions/root/history');
    const ended = await status();
    assert.equal(calls, 1);
    assert.equal(ended.items[0].running, false);
    assert.deepEqual(ended.items[0].activity, { state: 'ended', seq: 2, reason: 'completed' });
    assert.notEqual(ended.revision, initial.revision);
    clock += 5000;
    const stale = await status();
    assert.equal(stale.revision, ended.revision);
    assert.equal(stale.items[0].running, false);
    row.updatedAt++; // timestamp alone with an unchanged outline is not a new lifecycle
    await fixture.get('/api/sessions?summary=1&refresh=1');
    assert.equal((await status()).revision, ended.revision);
    record = activityEvent(3, 'turn/start');
    await fixture.get('/api/sessions/root/history');
    const restarted = await status();
    assert.equal(restarted.items[0].running, true);
    assert.equal(restarted.items[0].activity, undefined);
    record = activityEvent(4, 'turn/end', 'error');
    await fixture.get('/api/sessions/root/history');
    const failed = await status();
    assert.equal(failed.items[0].activity.reason, 'error');
    assert.notEqual(failed.items[0].version, ended.items[0].version);
    assert.notEqual(failed.items[0].runKey, ended.items[0].runKey);
    const stable = failed.revision;
    record = activityEvent(5, 'turn/end', 'error');
    await fixture.get('/api/sessions/root/history');
    assert.equal((await status()).revision, stable);
  } finally { await fixture.close(); }
});

test('status list failures never infer completion and retry without caching failure', async () => {
  let clock = 100, fail = false, calls = 0;
  const fixture = await summaryFixture({ list: async () => { calls++; if (fail) throw Object.assign(new Error('DSH request failed'), { code: 'dsh_unavailable', status: 502 }); return { items: [{ sessionId: 'root', running: true }] }; } }, { now: () => clock });
  try {
    const first = await fixture.get('/api/session-status');
    clock += 5000; fail = true;
    const failure = await fixture.get('/api/session-status', { 'if-none-match': first.headers.etag });
    assert.equal(failure.status, 502);
    assert.ok(!failure.body.includes('private upstream'));
    fail = false;
    const recovered = await fixture.get('/api/session-status');
    assert.equal(recovered.headers.etag, first.headers.etag);
    assert.equal(JSON.parse(recovered.body).items[0].running, true);
    assert.equal(calls, 3);
  } finally { await fixture.close(); }
});


test('status and summary share in-flight local list reads without extra subscriptions', async () => {
  let calls = 0, release;
  const unexpected = () => assert.fail('status must not request session details or follow');
  const fixture = await summaryFixture({ list: () => { calls++; return new Promise(resolve => { release = resolve; }); }, history: unexpected, page: unexpected, follow: unexpected });
  try {
    const first = fixture.get('/api/session-status');
    while (!release) await flush();
    const second = fixture.get('/api/session-status');
    const summary = fixture.get();
    await fixture.get('/api/ping'); await flush();
    assert.equal(calls, 1);
    release({ items: [{ sessionId: 'root', running: true }] });
    const replies = await Promise.all([first, second, summary]);
    assert.equal(calls, 1);
    assert.equal(replies[0].body, replies[1].body);
    assert.equal(replies[2].status, 200);
  } finally { await fixture.close(); }
});


test('existing event stream forwards only valid lifecycle emits without changing approval handling', async () => {
  const { client, sockets, calls, event } = protocolClient();
  const received = [];
  const stop = client.onLifecycle((...args) => received.push(args));
  try {
    await client.interactions(); await flush();
    const emit = (event, args) => sockets[0].item({ type: 'emit', event, args });
    emit('api-session/status', ['root', true]);
    emit('api-session/error', ['root', 'provider failed']);
    emit('api-session/status', ['root', 'yes']);
    emit('api-session/error', ['root', {}]);
    emit('api-session/status', ['root', false, 'extra']);
    emit('api-session/activity', ['root', 100]);
    assert.deepEqual(received, [['api-session/status', 'root', true], ['api-session/error', 'root', 'provider failed']]);
    event('approve');
    assert.equal((await client.interactions()).pending[0].eventId, 'approve');
    await client.decide('approve', 'rejected');
    assert.equal(calls.at(-1).args.outcome.value, 'rejected');
    stop(); emit('api-session/status', ['root', false]);
    assert.equal(received.length, 2);
  } finally { client.close(); }
});

test('global root lifecycle piggybacks interaction checks without list or detail reads', async () => {
  let listener, lists = 0, stopped = 0;
  const fixture = await summaryFixture({
    onLifecycle: callback => { listener = callback; return () => stopped++; },
    list: async () => { lists++; return { items: [{ sessionId: 'root', running: false, projections: { values: { turnOutline: [{ turn: 1, seq: 1 }] } } }, { sessionId: 'child', origin: 'subagent', running: true }] }; },
    interactions: async () => ({ pending: [], heartbeatMs: 15000 }),
    history: () => assert.fail('no history'), follow: () => assert.fail('no follow')
  }, { now: () => 100 });
  try {
    const bootstrap = JSON.parse((await fixture.get('/api/bootstrap')).body);
    assert.equal(bootstrap.lifecycleNotifications, true);
    const first = JSON.parse((await fixture.get('/api/session-status')).body);
    listener('api-session/status', 'root', true);
    listener('api-session/error', 'root', 'fatal provider error');
    listener('api-session/status', 'root', false);
    listener('api-session/error', 'child', 'must stay excluded');
    listener('api-session/status', 'unadmitted', true);
    const reply = JSON.parse((await fixture.get('/api/interactions', { 'x-session-status': first.revision })).body);
    assert.deepEqual(reply.pending, []);
    assert.equal(reply.sessionStatus.items.length, 1);
    assert.equal(reply.sessionStatus.items[0].activity.detail, 'fatal provider error');
    assert.equal(reply.sessionStatus.items[0].running, false);
    assert.equal(lists, 1);
    const unchanged = JSON.parse((await fixture.get('/api/interactions', { 'x-session-status': reply.sessionStatus.revision })).body);
    assert.equal(unchanged.sessionStatus, undefined);
    assert.equal(JSON.parse((await fixture.get('/api/interactions')).body).sessionStatus, undefined);
    assert.equal((await fixture.get('/api/interactions', { 'x-session-status': 'x'.repeat(201) })).status, 400);
    const status = JSON.parse((await fixture.get('/api/session-status')).body);
    assert.deepEqual(status, reply.sessionStatus);
    assert.equal(lists, 1);
  } finally { await fixture.close(); }
  assert.equal(stopped, 1);
});


test('event stream failure publishes connection loss before clearing the active peer', async () => {
  const { client, sockets } = protocolClient();
  const received = [];
  client.onLifecycle((...args) => received.push(args));
  try {
    await client.interactions(); await flush();
    sockets[0].emit('message', JSON.stringify({ type: 'error', streamId: sockets[0].eventStream }));
    assert.deepEqual(received, [['connection/lost']]);
    assert.equal(sockets[0].readyState, 3);
  } finally { client.close(); }
});


test('an explicit history baseline preserves a newer global failure outside durable turns', async () => {
  let listener;
  const fixture = await summaryFixture({
    onLifecycle: callback => { listener = callback; return () => {}; },
    list: async () => ({ items: [{ sessionId: 'root', running: false, projections: { values: { turnOutline: [{ turn: 4, seq: 10 }] } } }] }),
    history: async () => ({ records: [activityEvent(10, 'turn/start'), activityEvent(15, 'turn/end', 'completed')] })
  }, { now: () => 100 });
  try {
    await fixture.get('/api/session-status');
    listener('api-session/error', 'root', 'activation failed');
    const failed = JSON.parse((await fixture.get('/api/session-status')).body);
    assert.equal((await fixture.get('/api/sessions/root/history')).status, 200);
    assert.deepEqual(JSON.parse((await fixture.get('/api/session-status')).body), failed);
    assert.equal(failed.items[0].activity.detail, 'activation failed');
  } finally { await fixture.close(); }
});
