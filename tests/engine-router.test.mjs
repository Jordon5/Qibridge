import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngineRouter, engineOf, piSessionId } from '../server/engine-router.mjs';

// 记录调用的假 DSH 客户端；未实现的方法按需补齐，避免测试因缺方法而误判
function fakeDsh(overrides = {}) {
  const calls = [];
  const base = {
    async list(cursor) { calls.push(['list', cursor]); return { items: [{ sessionId: 'dsh-1', title: 'DSH 会话' }], cursor: null }; },
    async history(id) { calls.push(['history', id]); return { records: [{ seq: 1, type: 'event', event: { type: 'user/message', seq: 1, data: { content: 'x' } } }], hasMore: false, cursor: 1 }; },
    async follow(id, onFrame) { calls.push(['follow', id]); return () => {}; },
    async prompt(id, text, mode, images) { calls.push(['prompt', id, text, mode, images]); return { accepted: true }; },
    async cancel(id) { calls.push(['cancel', id]); return { accepted: true }; },
    async rename(id, title) { calls.push(['rename', id, title]); return { accepted: true }; },
    async selectModel(id, options) { calls.push(['selectModel', id, options]); return { ok: true }; },
    async create(request) { calls.push(['create', request]); return { sessionId: 'dsh-new' }; },
    async models() { calls.push(['models']); return { models: [{ id: 'dsh-model' }] }; },
    async page(id) { calls.push(['page', id]); return { records: [] }; },
    async queue(id) { calls.push(['queue', id]); return { accepted: true }; },
    async interactions() { calls.push(['interactions']); return { pending: [] }; },
    onLifecycle(listener) { calls.push(['onLifecycle']); return () => {}; },
    close() { calls.push(['close']); }
  };
  return { client: { ...base, ...overrides }, calls };
}

function fakePi(overrides = {}) {
  const calls = [];
  const base = {
    async list() { calls.push(['list']); return { items: [{ sessionId: 'pi:abc', title: 'pi 会话', engine: 'pi' }] }; },
    async history(id) { calls.push(['history', id]); return { records: [{ seq: 1, type: 'event', event: { type: 'user/message', seq: 1, data: { content: 'p' } } }], hasMore: false, cursor: 1 }; },
    async follow(id, onFrame) { calls.push(['follow', id]); return () => {}; },
    async prompt(id, text, mode) { calls.push(['prompt', id, text, mode]); return { accepted: true, delivery: 'start' }; },
    async cancel(id) { calls.push(['cancel', id]); return { accepted: true }; },
    async rename(id, title) { calls.push(['rename', id, title]); return { accepted: true }; },
    async selectModel(id, options) { calls.push(['selectModel', id, options]); return { ok: true }; },
    async create() { calls.push(['create']); return { sessionId: 'pi:new', id: 'pi:new' }; },
    async models() { calls.push(['models']); return { models: [{ id: 'pi-model' }] }; },
    close() { calls.push(['close']); }
  };
  return { client: { ...base, ...overrides }, calls };
}

test('engineOf and piSessionId split routing keys without touching DSH ids', () => {
  assert.equal(engineOf('pi:abc'), 'pi');
  assert.equal(engineOf('session-123'), 'dsh');
  assert.equal(engineOf(undefined), 'dsh');
  assert.equal(piSessionId('pi:abc'), 'abc');
});

test('session list merges both engines and keeps DSH items first', async () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  const value = await router.list();
  assert.deepEqual(value.items.map((item) => item.sessionId), ['dsh-1', 'pi:abc']);
});

test('a failing pi list does not take down the DSH list', async () => {
  const dsh = fakeDsh();
  const pi = fakePi({ list: async () => { throw new Error('pi down'); } });
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  const value = await router.list();
  assert.deepEqual(value.items.map((item) => item.sessionId), ['dsh-1']);
});

test('pi-prefixed sessions route to pi, everything else to DSH', async () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  await router.history('pi:abc');
  await router.history('dsh-1');
  assert.deepEqual(pi.calls.filter(([name]) => name === 'history'), [['history', 'abc']]);
  assert.deepEqual(dsh.calls.filter(([name]) => name === 'history'), [['history', 'dsh-1']]);
});

test('prompt forwards images for DSH but rejects them for pi explicitly', async () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  await router.prompt('dsh-1', 'hi', 'queue', [{ type: 'image' }]);
  assert.equal(dsh.calls.find(([name]) => name === 'prompt')[4].length, 1);
  await assert.rejects(() => router.prompt('pi:abc', 'hi', 'queue', [{ type: 'image' }]), (error) => error.code === 'unsupported' && error.status === 501);
  // 无图片时正常转发
  await router.prompt('pi:abc', 'hi', 'queue');
  assert.deepEqual(pi.calls.filter(([name]) => name === 'prompt'), [['prompt', 'abc', 'hi', 'queue']]);
});

test('DSH-only capabilities return unsupported for pi sessions instead of pretending', async () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  for (const name of ['page', 'queue', 'jobs', 'taskBoard', 'interactions']) {
    await assert.rejects(
      async () => { const result = await router[name]('pi:abc'); return result; },
      (error) => error.code === 'unsupported',
      name + ' must be unsupported for pi'
    );
  }
  // DSH 侧照旧可用
  assert.deepEqual(await router.page('dsh-1'), { records: [] });
});

test('create defaults to DSH and only uses pi when explicitly requested', async () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  assert.equal((await router.create({ cwd: 'C:\\w' })).sessionId, 'dsh-new');
  assert.equal((await router.create({ engine: 'pi' })).sessionId, 'pi:new');
  assert.deepEqual(dsh.calls.filter(([name]) => name === 'create'), [['create', { cwd: 'C:\\w' }]]);
});

test('models are merged and tagged so the UI can tell them apart', async () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  const value = await router.models();
  assert.deepEqual(value.models.map((model) => model.id), ['dsh-model', 'pi-model']);
  assert.equal(value.models[1].engine, 'pi');
});

test('pi operations report engine_disabled when pi is not configured', async () => {
  const dsh = fakeDsh();
  const router = createEngineRouter({ dsh: dsh.client, pi: null });
  await assert.rejects(() => router.history('pi:abc'), (error) => error.code === 'engine_disabled' && error.status === 503);
  // DSH 仍可用
  assert.ok(await router.history('dsh-1'));
  // 列表不因 pi 缺失而失败
  assert.deepEqual((await router.list()).items.map((item) => item.sessionId), ['dsh-1']);
});

test('missing session id is rejected before reaching any engine', async () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  await assert.rejects(() => router.history(''), (error) => error.code === 'invalid' && error.status === 400);
  assert.equal(dsh.calls.filter(([name]) => name === 'history').length, 0);
});

test('lifecycle listener comes from DSH only', async () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  const off = router.onLifecycle(() => {});
  assert.deepEqual(dsh.calls.filter(([name]) => name === 'onLifecycle').length, 1);
  assert.equal(typeof off, 'function');
});

test('close releases both engines', () => {
  const dsh = fakeDsh(); const pi = fakePi();
  const router = createEngineRouter({ dsh: dsh.client, pi: pi.client });
  router.close();
  assert.equal(dsh.calls.filter(([name]) => name === 'close').length, 1);
  assert.equal(pi.calls.filter(([name]) => name === 'close').length, 1);
});
