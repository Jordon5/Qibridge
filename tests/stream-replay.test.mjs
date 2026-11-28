import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStreamReplay } from '../server/stream-replay.mjs';

const flush = () => new Promise(resolve => setImmediate(resolve));
function fixture(options = {}) {
  const follows = [], observed = [];
  const replay = createStreamReplay({ follow(id, frame, failure) { const call = { id, frame, failure, cancels: 0 }; follows.push(call); return () => call.cancels++; }, observe: (id, frame) => observed.push({ id, frame }), ...options });
  function connect(id = 'one', after) {
    const sink = { wires: [], ended: false, write(wire) { this.wires.push(wire); }, end() { this.ended = true; } };
    const detach = replay.open(id, after, sink);
    return { ...sink, sink, detach, get wires() { return sink.wires; }, get ended() { return sink.ended; } };
  }
  return { replay, follows, observed, connect };
}
const token = (connection, index = -1) => connection.wires.filter(wire => wire.startsWith('id:')).at(index)?.split('\n')[0].slice(3);
const frame = index => ({ type: 'assistant-stream', text: `partial-${index}` });

test('replay shares upstream, numbers snapshot and partial text, resumes missing only, observes once', async () => {
  const f = fixture();
  try {
    const a = f.connect(); await flush();
    f.follows[0].frame({ type: 'snapshot', records: [] });
    const first = token(a);
    f.follows[0].frame(frame(1));
    const b = f.connect();
    assert.deepEqual(b.wires, a.wires);
    a.detach(); b.detach();
    f.follows[0].frame(frame(2));
    const c = f.connect('one', first);
    assert.match(c.wires[0], /event:resumed/);
    assert.equal(c.wires.length, 3);
    assert.ok(!c.wires.join('').includes('snapshot'));
    assert.ok(c.wires[1].includes('partial-1') && c.wires[2].includes('partial-2'));
    assert.equal(f.follows.length, 1); assert.equal(f.observed.length, 3);
    assert.deepEqual(c.wires.slice(1).map(wire => Number(wire.split('\n')[0].split('.').at(-1))), [2, 3]);
  } finally { f.replay.close(); }
  assert.equal(f.follows[0].cancels, 1);
});

test('invalid, foreign, future and empty cursors reset without follow; old epoch rejected', async () => {
  const f = fixture();
  try {
    const a = f.connect(); await flush(); f.follows[0].frame({ type: 'snapshot' });
    const cursor = token(a);
    for (const [id, after] of [['one', ''], ['one', 'secret\nraw'], ['other', cursor], ['one', cursor.replace(/\.1$/, '.999')]]) {
      const c = f.connect(id, after); assert.equal(c.ended, true); assert.match(c.wires.join(''), /reset-required/); assert.ok(!c.wires.join('').includes('secret'));
    }
    assert.equal(f.follows.length, 1);
    a.detach();
    const b = f.connect(); await flush(); f.follows[1].frame({ type: 'snapshot' });
    assert.notEqual(token(b), cursor); assert.equal(f.follows[0].cancels, 1);
    assert.equal(f.connect('one', cursor).ended, true);
  } finally { f.replay.close(); }
});

test('count overflow retains earliest minus one boundary and rejects stale initial join', async () => {
  const f = fixture({ maxFrames: 2 });
  try {
    const a = f.connect(); await flush(); const upstream = f.follows[0];
    upstream.frame({ type: 'snapshot' }); const first = token(a);
    upstream.frame(frame(2)); const second = token(a);
    upstream.frame(frame(3)); upstream.frame(frame(4));
    assert.equal(f.connect('one', first).ended, true);
    const c = f.connect('one', second); assert.equal(c.wires.length, 3);
    assert.equal(f.connect().ended, true);
    assert.equal(f.follows.length, 1);
  } finally { f.replay.close(); }
});

test('byte and aggregate bounds drop old frames, including oversized frames', async () => {
  for (const limits of [{ maxBytes: 220 }, { maxTotalBytes: 220 }]) {
    const f = fixture(limits);
    try {
      const a = f.connect(); await flush();
      f.follows[0].frame({ type: 'snapshot' }); const first = token(a);
      f.follows[0].frame({ type: 'assistant-stream', text: 'x'.repeat(300) });
      assert.equal(f.connect('one', first).ended, true);
      const c = f.connect('one', token(a)); assert.match(c.wires[0], /resumed/); assert.equal(c.wires.length, 1);
    } finally { f.replay.close(); }
  }
});

test('session admission evicts idle, rejects when active, and never exceeds eight follows', async () => {
  const f = fixture();
  try {
    const clients = [];
    for (let i = 0; i < 8; i++) { clients.push(f.connect(`s${i}`)); await flush(); f.follows[i].frame({ type: 'snapshot' }); }
    assert.equal(f.connect('ninth').ended, true); await flush(); assert.equal(f.follows.length, 8);
    clients[0].detach(); const next = f.connect('ninth'); await flush();
    assert.equal(next.ended, false); assert.equal(f.follows[0].cancels, 1); assert.equal(f.follows.length, 9);
    assert.equal(f.connect('s0', token(clients[0])).ended, true);
  } finally { f.replay.close(); }
});

test('grace expires, transport failure evicts, and delayed cancel runs after close', async () => {
  const f = fixture({ graceMs: 5 });
  const a = f.connect(); await flush(); f.follows[0].frame({ type: 'snapshot' }); const cursor = token(a);
  a.detach(); await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(f.follows[0].cancels, 1); assert.equal(f.connect('one', cursor).ended, true);
  const b = f.connect(); await flush(); f.follows[1].frame({ type: 'snapshot' }); const next = token(b);
  f.follows[1].failure(new Error('private transport detail')); assert.equal(b.ended, true);
  assert.ok(!b.wires.join('').includes('private')); assert.equal(f.connect('one', next).ended, true);
  f.replay.close();
  let resolve, cancels = 0;
  const delayed = fixture({ follow: () => new Promise(done => { resolve = done; }) });
  delayed.connect(); await flush(); delayed.replay.close(); resolve(() => cancels++); await flush(); assert.equal(cancels, 1);
});

test('synchronous snapshot delivery and cancellation while follow is opening are safe', async () => {
  let cancels = 0, calls = 0;
  const f = fixture({ follow(id, emit) { calls++; emit({ type: 'snapshot', records: [] }); return () => cancels++; } });
  const a = f.connect(); const b = f.connect(); await flush();
  assert.equal(calls, 1); assert.equal(a.wires.length, 1); assert.deepEqual(a.wires, b.wires);
  f.replay.close(); assert.equal(cancels, 1);
});
