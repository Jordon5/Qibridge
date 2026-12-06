import assert from 'node:assert/strict';
import { request } from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createServer } from '../server/backend.mjs';
import { createOperationReceipts } from '../server/operation-receipts.mjs';
import { createDshHandoff } from '../server/dsh-handoff.mjs';

const generation = 'fd799b2e-64a5-45f0-8a68-bbfc6003ad91';
const id = 'operation-request-01';
async function storage(t) {
  const path = await mkdtemp(join(tmpdir(), 'qibridge-lifecycle-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('concurrent receipts across stores dispatch once, persist uncertainty, and isolate scope', async t => {
  const path = await storage(t);
  const a = createOperationReceipts(path), b = createOperationReceipts(path);
  let writes = 0;
  const body = { text: 'private payload', mode: 'queue' };
  const prepare = async () => async () => { writes++; throw new Error('response dropped after dispatch'); };
  const request = store => store.execute('fixture A', id, ['prompt', 'same-session'], body, prepare);
  await Promise.all([request(a), request(b)]);
  assert.equal(writes, 1);
  const reopened = createOperationReceipts(path);
  assert.equal((await request(reopened)).state, 'unknown');
  assert.equal(writes, 1);
  assert.equal(await reopened.lookup('fixture B', id), null);
  await assert.rejects(reopened.execute('fixture A', id, ['prompt', 'other-session'], body, prepare), { code: 'operation_conflict' });
  for (const file of await readdir(path)) assert.doesNotMatch(await readFile(join(path, file), 'utf8'), /private payload|same-session/);
});

test('a killed bridge leaves a claimed receipt uncertain and prevents redispatch', async t => {
  const path = await storage(t);
  const module = new URL('../server/operation-receipts.mjs', import.meta.url).href;
  const script = `import { createOperationReceipts } from ${JSON.stringify(module)};
    const store = createOperationReceipts(process.argv[1]);
    await store.execute('instance', ${JSON.stringify(id)}, ['prompt', 'a'], {}, async () => () => {
      process.send('upstream received');
      return new Promise(resolve => setTimeout(resolve, 20000));
    });`;
  const bridge = spawn(process.execPath, ['--input-type=module', '-e', script, path], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const closed = once(bridge, 'exit');
  try {
    const [message] = await Promise.race([once(bridge, 'message'), closed]);
    assert.equal(message, 'upstream received');
  } finally {
    if (bridge.exitCode === null && !bridge.signalCode) bridge.kill();
    await closed;
  }
  const restarted = createOperationReceipts(path);
  assert.equal((await restarted.lookup('instance', id)).state, 'unknown');
  assert.equal((await restarted.execute('instance', id, ['prompt', 'a'], {}, () => assert.fail('Duplicate dispatch'))).state, 'unknown');
});

test('handoff releases approval before marking a single successor and fences legacy writes', async t => {
  const path = await storage(t);
  const handoff = createDshHandoff({ file: join(path, 'handoff.json'), scope: path });
  await handoff.publish({ origin: 'http://127.0.0.1:4000', token: 'fixture', generation, pid: process.pid });
  const successor = '90e32dbf-a3c4-4947-ab98-93f5266e630a';
  let released = 0, sent = 0, approvals = 0, pending = 1;
  const client = {
    release: async () => { released++; }, pendingApprovalCount: () => pending,
    interactions: async () => ({ pending: pending ? ['fixture'] : [] }),
    decide: async () => { approvals++; pending--; return { accepted: true }; },
    prompt: async () => { sent++; }
  };
  const markDrained = async value => { assert.ok(released); return handoff.markDrained(generation, value); };
  const old = await consoleServer(t, { client, markDrained });
  assert.equal((await old('/api/handoff/drain', { successor })).body.error.code, 'handoff_pending');
  assert.equal(released, 0);
  assert.deepEqual((await old('/api/interactions')).body.pending, ['fixture']);
  assert.equal((await old('/api/interactions/fixture', { decision: 'allowed-once' })).status, 200);
  assert.equal(approvals, 1);
  assert.equal((await old('/api/handoff/drain', { successor })).status, 200);
  assert.equal((await old('/api/sessions/a/prompt', { text: 'denied' })).status, 409);
  assert.deepEqual((await old('/api/interactions')).body, { pending: [], ownership: 'read_only' });
  assert.equal(await handoff.markDrained(generation, '817c5100-a09b-4045-a200-84c8c1215304'), false);
  assert.equal((await handoff.read()).successor, successor);
  assert.equal(sent, 0);
});

async function consoleServer(t, options) {
  const server = createServer({ ...options, port: 0, publicPort: 0 });
  // Bind an allocated port from the kernel while preserving the production Host guard.
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const address = `http://127.0.0.1:${server.address().port}`;
  const origin = 'http://127.0.0.1:0';
  function call(path, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(address + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { host: '127.0.0.1:0', origin, 'content-type': 'application/json', ...headers }
      }, async response => {
        try {
          const chunks = [];
          for await (const chunk of response) chunks.push(chunk);
          resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) });
        } catch (error) { reject(error); }
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  const boot = (await call('/api/bootstrap')).body;
  assert.ok(boot.csrfToken);
  return (path, body, headers) => call(path, body, { 'x-csrf-token': boot.csrfToken, ...headers });
}

test('HTTP receipts scope the same native session ID and reject a stale connection', async t => {
  const path = await storage(t);
  const receipts = createOperationReceipts(path);
  const delivered = [];
  const make = scope => consoleServer(t, { receipts, executionScope: scope, client: {
    async bindExecution(expected, action) {
      if (expected !== generation) throw Object.assign(new Error('Connection changed'), { status: 409, code: 'execution_changed' });
      return action;
    },
    async prompt(sessionId, text) { delivered.push({ scope, sessionId, text }); }
  } });
  const a = await make('A'), b = await make('B');
  const headers = { 'x-qibridge-operation': id, 'x-qibridge-execution': generation };
  const target = '/api/sessions/shared/prompt';
  assert.equal((await a(target, { text: 'first' }, headers)).body.receipt.state, 'confirmed');
  assert.equal((await b(`/api/operations/${id}`)).status, 404);
  assert.equal((await b(target, { text: 'first' }, headers)).body.error.code, 'operation_conflict');
  assert.equal((await a(target, { text: 'first' }, headers)).body.receipt.state, 'confirmed');
  const stale = { ...headers, 'x-qibridge-operation': 'operation-request-02', 'x-qibridge-execution': '817c5100-a09b-4045-a200-84c8c1215304' };
  assert.equal((await a(target, { text: 'never' }, stale)).body.error.code, 'execution_changed');
  assert.deepEqual(delivered, [{ scope: 'A', sessionId: 'shared', text: 'first' }]);
});

test('lifecycle separates waiting for an answer, lost connection and confirmed cancellation', async t => {
  let offline = false, cancelled = false, later = false;
  const active = { type: 'event', event: { seq: 1, type: 'turn/start', data: {} } };
  const stopped = { type: 'event', event: { seq: 2, type: 'turn/end', data: { reason: { kind: 'aborted' } } } };
  const call = await consoleServer(t, { client: {
    async history() {
      if (offline) throw Object.assign(new Error('fixture disconnect'), { code: 'dsh_unavailable' });
      return { records: later ? [{ ...active, event: { ...active.event, seq: 3 } }, { ...stopped, event: { ...stopped.event, seq: 4 } }] : cancelled ? [active, stopped] : [active], projections: { values: { userQuestions: { active: cancelled ? [] : [{ state: 'open' }] } } } };
    },
    async cancel() { return { accepted: true }; }
  } });
  const path = '/api/sessions/shared/lifecycle';
  assert.equal((await call(path)).body.waiting, 'answer');
  offline = true;
  assert.deepEqual((await call(path)).body, { freshness: 'unavailable', reason: 'dsh_unavailable', lastConfirmed: { state: 'running', seq: 1 } });
  offline = false;
  await call('/api/sessions/shared/cancel', {});
  assert.equal((await call(path)).body.lastConfirmed.cancellation, 'requested');
  cancelled = true;
  assert.equal((await call(path)).body.lastConfirmed.cancellation, 'confirmed');
  later = true;
  assert.deepEqual((await call(path)).body.lastConfirmed, { state: 'stopped', seq: 4, reason: 'aborted' });
});
