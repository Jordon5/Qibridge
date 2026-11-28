import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../web/request-scheduler.js', import.meta.url), 'utf8');
function setup(options = {}) {
  let time = 0, timerId = 0;
  const timers = new Map();
  const context = vm.createContext({ AbortController, performance: { now: () => time },
    setTimeout: (fn, delay) => { const id = ++timerId; timers.set(id, { fn, at: time + delay }); return id; },
    clearTimeout: id => timers.delete(id) });
  vm.runInContext(source, context);
  return { scheduler: context.createRequestScheduler(options), timers, advance(ms) {
    time += ms;
    for (const [id, timer] of Array.from(timers)) if (timer.at <= time) { timers.delete(id); timer.fn(); }
  } };
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const hold = (scheduler, options) => {
  const d = deferred(); let signal, calls = 0;
  const result = scheduler.run(value => { signal = value; calls++; return d.promise; }, options);
  return { ...d, result, get signal() { return signal; }, get calls() { return calls; } };
};
const isAbort = cause => cause.name === 'AbortError';

test('classic script exposes exact defaults and synchronously bypasses saturation for safety and writes', async () => {
  const { scheduler: s } = setup();
  const bg = hold(s, { priority: 3 }), fg = hold(s);
  const queued = hold(s, { priority: 3 });
  const safety = hold(s, { priority: 0 }), write = hold(s, { write: true, priority: 3 });
  assert.equal(bg.calls, 1); assert.equal(fg.calls, 1); assert.equal(queued.calls, 0);
  assert.equal(safety.calls, 1); assert.equal(write.calls, 1);
  assert.equal(s.snapshot().activeReads, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(s.snapshot().limits)), {
    maxReads: 2, maxBackground: 1, maxHeavy: 1, maxQueue: 64, starvationMs: 30000, maxSamples: 100
  });
  for (const item of [bg, fg, queued, safety, write]) item.resolve();
  await Promise.all([bg.result, fg.result, queued.result, safety.result, write.result]);
});

test('read, heavy and background limits hold while eligible foreground uses the remaining slot', async () => {
  const { scheduler: s } = setup();
  const h1 = hold(s, { priority: 2 }), h2 = hold(s, { priority: 2 });
  const b1 = hold(s, { priority: 3 }), b2 = hold(s, { priority: 3 }), f = hold(s);
  assert.equal(h2.calls, 0); assert.equal(b1.calls, 1); assert.equal(b2.calls, 0); assert.equal(f.calls, 0);
  b1.resolve(); await flush();
  assert.equal(f.calls, 1); assert.equal(h2.calls, 0);
  h1.resolve(); await flush();
  assert.equal(h2.calls, 1); assert.equal(s.snapshot().activeReads, 2);
  f.resolve(); await flush(); assert.equal(b2.calls, 1);
  h2.resolve(); b2.resolve();
  await Promise.all([h1.result, h2.result, b1.result, b2.result, f.result]);
});

test('dedup includes active and queued reads and requires key, scope, priority and identical signal', async () => {
  const { scheduler: s } = setup({ maxReads: 1 });
  const first = hold(s, { key: 'list', scope: 'view' });
  assert.equal(s.run(() => assert.fail('duplicate ran'), { key: 'list', scope: 'view' }), first.result);
  const controller = new AbortController();
  const a = hold(s, { key: 'list', scope: 'view', signal: controller.signal });
  assert.equal(s.run(() => assert.fail('queued duplicate ran'), { key: 'list', scope: 'view', signal: controller.signal }), a.result);
  const otherScope = hold(s, { key: 'list', scope: 'global' });
  const otherPriority = hold(s, { key: 'list', scope: 'view', priority: 2 });
  const otherSignal = hold(s, { key: 'list', scope: 'view', signal: new AbortController().signal });
  assert.equal(s.snapshot().queued, 4);
  const aborted = assert.rejects(a.result, isAbort); controller.abort(); await aborted;
  assert.equal(first.signal.aborted, false);
  for (const item of [first, a, otherScope, otherPriority, otherSignal]) item.resolve();
  await Promise.all([first.result, otherScope.result, otherPriority.result, otherSignal.result]);
  const w1 = hold(s, { key: 'write', write: true }), w2 = hold(s, { key: 'write', write: true });
  assert.equal(w1.calls + w2.calls, 2); w1.resolve(); w2.resolve(); await Promise.all([w1.result, w2.result]);
});

test('external cancellation removes queued work and aborts active read without prematurely releasing its slot', async () => {
  const { scheduler: s, timers } = setup({ maxReads: 1 });
  const c1 = new AbortController(), c2 = new AbortController();
  const running = hold(s, { signal: c1.signal }), queued = hold(s, { signal: c2.signal });
  const queuedRejected = assert.rejects(queued.result, isAbort); c2.abort(); await queuedRejected;
  assert.equal(queued.calls, 0); assert.equal(s.snapshot().queued, 0); assert.equal(timers.size, 0);
  const runningRejected = assert.rejects(running.result, isAbort); c1.abort(); await runningRejected;
  assert.equal(running.signal.aborted, true);
  const next = hold(s); assert.equal(next.calls, 0); assert.equal(s.snapshot().activeReads, 1);
  running.resolve(); await flush(); assert.equal(next.calls, 1);
  next.resolve(); await next.result;
  assert.equal(s.snapshot().samples.filter(sample => sample.outcome === 'aborted').length, 2);
});

test('scope cancellation isolates global background and never cancels or replays in-flight writes', async () => {
  const { scheduler: s } = setup(); const c = new AbortController();
  const read = hold(s, { scope: 'view' }), queued = hold(s, { scope: 'view', priority: 2 });
  const waiting = hold(s, { scope: 'view' }), global = hold(s, { scope: 'global', priority: 3 });
  const write = hold(s, { scope: 'view', signal: c.signal, write: true });
  const rejected = [read, queued, waiting].map(item => assert.rejects(item.result, isAbort));
  s.cancelScope('view'); c.abort(); await Promise.all(rejected);
  assert.equal(write.signal.aborted, false); assert.equal(write.calls, 1);
  read.resolve(); queued.resolve(); await flush(); assert.equal(global.calls, 1);
  write.resolve('committed'); global.resolve();
  assert.equal(await write.result, 'committed'); await global.result;
  assert.equal(write.calls, 1);
});

test('priority ordering promotes reads waiting 30 seconds ahead of fresh foreground work', async () => {
  const { scheduler: s, advance, timers } = setup({ maxReads: 1 });
  const blocker = hold(s), order = [];
  const old = s.run(() => { order.push('aged background'); }, { priority: 3 });
  advance(29999);
  const heavy = s.run(() => { order.push('heavy'); }, { priority: 2 });
  const foreground = s.run(() => { order.push('foreground'); });
  advance(1); blocker.resolve(); await Promise.all([blocker.result, old, heavy, foreground]);
  assert.deepEqual(order, ['aged background', 'foreground', 'heavy']); assert.equal(timers.size, 0);
});

test('capacity evicts oldest queued background and rejects foreground explicitly when no background remains', async () => {
  const { scheduler: s } = setup({ maxReads: 1, maxQueue: 2 });
  const blocker = hold(s), old = hold(s, { priority: 3 }), newer = hold(s, { priority: 3 });
  const oldRejected = assert.rejects(old.result, isAbort);
  const foreground = hold(s); await oldRejected; assert.equal(old.calls, 0);
  const newerRejected = assert.rejects(newer.result, isAbort);
  const second = hold(s); await newerRejected;
  await assert.rejects(s.run(() => assert.fail('overloaded foreground invoked')), { name: 'CapacityError' });
  await assert.rejects(s.run(() => assert.fail('overloaded background invoked'), { priority: 3 }), isAbort);
  assert.equal(s.snapshot().queued, 2);
  blocker.resolve(); foreground.resolve(); second.resolve();
  await Promise.all([blocker.result, foreground.result, second.result]);
});

test('diagnostics contain only bounded timings, priority and outcome and isolate callback/snapshot mutation', async () => {
  let callbacks = 0;
  const { scheduler: s, advance } = setup({ maxReads: 1, onSample(value) {
    callbacks++; value.priority = 900; throw new Error('callback failure with secret');
  } });
  const blocker = hold(s); advance(12);
  const queued = s.run(() => { advance(7); return 'secret response'; }, { key: '/secret?token=abc', scope: 'private' });
  advance(8); blocker.resolve(); await Promise.all([blocker.result, queued]);
  const value = s.snapshot().samples[1];
  assert.deepEqual(JSON.parse(JSON.stringify(value)), { queueMs: 8, serviceMs: 7, priority: 1, outcome: 'fulfilled' });
  for (let i = 0; i < 105; i++) await s.run(() => i);
  assert.equal(callbacks, 107); assert.equal(s.snapshot().samples.length, 100);
  assert.doesNotMatch(JSON.stringify(s.snapshot()), /secret|private|token|abc/);
  for (const sample of s.snapshot().samples) assert.deepEqual(Object.keys(sample).sort(), ['outcome', 'priority', 'queueMs', 'serviceMs']);
  s.snapshot().samples[0].priority = 999; assert.equal(s.snapshot().samples[0].priority, 1);
});

test('synchronous throws, rejected tasks and pre-aborted signals do not retry and release capacity', async () => {
  const { scheduler: s } = setup({ maxQueue: 0 }); let calls = 0;
  await assert.rejects(s.run(() => { calls++; throw new Error('failed'); }), /failed/);
  await assert.rejects(s.run(() => { calls++; return Promise.reject(new Error('async failed')); }), /async failed/);
  const c = new AbortController(); c.abort();
  await assert.rejects(s.run(() => assert.fail('pre-aborted task invoked'), { signal: c.signal }), isAbort);
  assert.equal(calls, 2); assert.equal(s.snapshot().activeReads, 0);
  assert.equal(await s.run(() => 42), 42);
  const blocker = hold(s), second = hold(s);
  await assert.rejects(s.run(() => {}), { name: 'CapacityError' });
  blocker.resolve(); second.resolve(); await Promise.all([blocker.result, second.result]);
});

test('completed requests detach external abort listeners and configurable limits are enforced', async () => {
  const { scheduler: s } = setup({ maxReads: 3, maxHeavy: 2, maxBackground: 2 });
  const c = new AbortController(); let listeners = 0;
  const signal = { get aborted() { return c.signal.aborted; },
    addEventListener(...args) { listeners++; c.signal.addEventListener(...args); },
    removeEventListener(...args) { listeners--; c.signal.removeEventListener(...args); } };
  const a = hold(s, { priority: 2, signal }), b = hold(s, { priority: 2 }), d = hold(s, { priority: 2 });
  const bg = hold(s, { priority: 3 });
  assert.equal(a.calls, 1); assert.equal(b.calls, 1); assert.equal(d.calls, 0); assert.equal(bg.calls, 1);
  a.resolve(); await a.result; assert.equal(listeners, 0); assert.equal(d.calls, 1);
  for (const item of [b, d, bg]) item.resolve(); await Promise.all([b.result, d.result, bg.result]);
  for (const option of [{ maxReads: 0 }, { maxBackground: -1 }, { maxHeavy: 1.5 }, { maxQueue: -1 }]) {
    assert.throws(() => setup(option), { name: 'RangeError' });
  }
});

test('an abort-aware task observes the internal signal and active safety reads can be scope-cancelled', async () => {
  const { scheduler: s } = setup(); let signal;
  const result = s.run(value => { signal = value; return new Promise((resolve, reject) => {
    value.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { name: 'AbortError' })));
  }); }, { priority: 0, scope: 'safety-view' });
  const rejected = assert.rejects(result, isAbort); s.cancelScope('safety-view'); await rejected; await flush();
  assert.equal(signal.aborted, true); assert.equal(s.snapshot().activeSafetyReads, 0);
});

test('an eligible read uses a free slot even when the waiting heavy queue is full', async () => {
  const { scheduler: s } = setup({ maxQueue: 1 });
  const heavy = hold(s, { priority: 2 }), queued = hold(s, { priority: 2 });
  const foreground = hold(s);
  assert.equal(queued.calls, 0); assert.equal(foreground.calls, 1); assert.equal(s.snapshot().queued, 1);
  heavy.resolve(); foreground.resolve(); queued.resolve();
  await Promise.all([heavy.result, foreground.result, queued.result]);
});

test('async diagnostics failures are ignored', async () => {
  const { scheduler: s } = setup({ onSample: async () => { throw new Error('diagnostics failed'); } });
  assert.equal(await s.run(() => 42), 42);
  await flush();
});

test('classic script concatenates safely after a preceding expression', () => {
  const context = vm.createContext({ AbortController });
  vm.runInContext('globalThis.previous = 1\n' + source + '\nglobalThis.after = 2;', context);
  assert.equal(typeof context.createRequestScheduler, 'function'); assert.equal(context.after, 2);
});
