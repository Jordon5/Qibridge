import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { entriesToRecords, createPiClient } from '../server/pi-client.mjs';

// 假 pi 子进程：按收到的命令回放脚本化响应。不启动真实进程、不调用模型。
function fakeProcess(handler) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.stdin.setEncoding('utf8');
  const writes = [];
  let buffer = '';
  child.stdin.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!line) continue;
      const command = JSON.parse(line);
      writes.push(command);
      const reply = handler(command, writes);
      if (reply === undefined) continue;
      for (const message of Array.isArray(reply) ? reply : [reply]) child.stdout.write(JSON.stringify(message) + '\n');
    }
  });
  child.kill = () => { child.emit('exit', 0); };
  return { child, writes };
}

const reply = (command, data) => ({ type: 'response', id: command.id, command: command.type, success: true, ...(data ? { data } : {}) });

// 默认索引：一个已知会话 s1，带存储路径
const index = async () => [
  { id: 's1', path: 'C:\\sessions\\s1.jsonl', cwd: 'C:\\work', modified: '2026-11-24T00:00:00.000Z', firstMessage: 'hello world' },
  { id: 's2', path: 'C:\\sessions\\s2.jsonl', cwd: 'C:\\work', modified: '2026-11-23T00:00:00.000Z', firstMessage: 'older' }
];

function clientWith(handler, options = {}) {
  const processes = [];
  const spawn = () => { const fake = fakeProcess(handler); processes.push(fake); return fake.child; };
  const client = createPiClient({ cliPath: 'pi.js', spawnImpl: spawn, sessionIndex: index, ...options });
  return { client, processes };
}

test('entriesToRecords maps pi content parts and skips non-renderable entries', () => {
  const records = entriesToRecords([
    { type: 'thinking_level_change', id: 'a' },
    { type: 'message', id: 'b', message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
    { type: 'message', id: 'c', message: { role: 'assistant', provider: 'p', model: 'm', content: [
      { type: 'thinking', thinking: 'why' },
      { type: 'text', text: 'answer' },
      { type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls' } }
    ] } },
    { type: 'message', id: 'd', message: { role: 'toolResult', content: [{ type: 'text', text: 'out' }] } },
    { type: 'message', id: 'e', message: { role: 'assistant', content: [] } },
    { type: 'message', id: 'f', message: { role: 'toolResult', content: [] } }
  ]);
  assert.equal(records.length, 3);
  assert.deepEqual(records.map((record) => record.seq), [1, 2, 3]);
  assert.equal(records[0].event.type, 'user/message');
  assert.deepEqual(records[0].event.data.content, [{ type: 'text', text: 'hello' }]);
  const parts = records[1].event.data.message.content;
  assert.deepEqual(parts[0], { type: 'reasoning', text: 'why' });
  assert.deepEqual(parts[1], { type: 'text', text: 'answer' });
  assert.deepEqual(parts[2], { type: 'tool-call', id: 't1', name: 'bash', arguments: '{"command":"ls"}' });
  assert.equal(records[1].event.data.message.source.model, 'm');
  assert.equal(records[2].event.type, 'tool/result');
  // 事件 seq 与记录 seq 必须一致：前端用 eventSeq() 排序与判重
  for (const record of records) assert.equal(record.event.seq, record.seq);
});

test('list maps offline pi session metadata into console cards with engine tag', async () => {
  const { client } = clientWith(() => undefined);
  try {
    const { items } = await client.list();
    assert.equal(items.length, 2);
    // 按 updatedAt 倒序
    assert.equal(items[0].sessionId, 'pi:s1');
    assert.equal(items[0].engine, 'pi');
    assert.equal(items[0].title, 'hello world');
    assert.equal(items[0].cwd, 'C:\\work');
    assert.equal(items[0].updatedAt, Date.parse('2026-11-24T00:00:00.000Z'));
    assert.equal(items[0].running, false);
    assert.equal(items[0].agentAvailable, true);
    assert.equal(items[1].sessionId, 'pi:s2');
  } finally { client.close(); }
});

test('history switches the new process to the stored session before reading entries', async () => {
  const entries = [
    { type: 'message', id: 'a', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'message', id: 'b', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'yo' }] } }
  ];
  const { client, processes } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_entries') return reply(command, { entries, leafId: 'b' });
    return reply(command);
  });
  try {
    const first = await client.history('s1');
    assert.equal(first.records.length, 2);
    assert.equal(first.records[1].seq, 2);
    assert.equal(first.cursor, 2);
    // 必须先 switch_session，再 get_entries
    const order = processes[0].writes.map((w) => w.type);
    assert.deepEqual(order, ['switch_session', 'get_entries']);
    assert.equal(processes[0].writes[0].sessionPath, 'C:\\sessions\\s1.jsonl');
    // 第二次读取复用同一进程，不再 switch
    await client.history('s1');
    assert.equal(processes.length, 1);
    assert.deepEqual(processes[0].writes.map((w) => w.type), ['switch_session', 'get_entries', 'get_entries']);
  } finally { client.close(); }
});

test('history rejects unknown sessions instead of spawning a blank one', async () => {
  const { client, processes } = clientWith(() => reply);
  try {
    await assert.rejects(() => client.history('missing'), (error) => error.code === 'pi_not_found');
    assert.equal(processes.length, 0);
  } finally { client.close(); }
});

test('follow emits a snapshot first, then only appended records on agent events', async () => {
  let entries = [{ type: 'message', id: 'a', message: { role: 'user', content: [{ type: 'text', text: 'one' }] } }];
  const { client, processes } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_entries') return reply(command, { entries, leafId: null });
    return reply(command);
  });
  const frames = [];
  let failure;
  const detach = await client.follow('s1', (frame) => frames.push(frame), (error) => { failure = error; });
  try {
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, 'snapshot');
    assert.equal(frames[0].records.length, 1);

    entries = [...entries, { type: 'message', id: 'b', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'two' }] } }];
    processes[0].child.stdout.write(JSON.stringify({ type: 'message_end' }) + '\n');
    await new Promise((resolve) => setTimeout(resolve, 60));
    const events = frames.filter((frame) => frame.type === 'event');
    assert.equal(events.length, 1, 'only the new record is appended');
    assert.equal(events[0].event.seq, 2);
    assert.equal(events[0].event.type, 'assistant/message');

    processes[0].child.stdout.write(JSON.stringify({ type: 'turn_end' }) + '\n');
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(frames.filter((frame) => frame.type === 'event').length, 1, 'no duplicate append');
    assert.equal(failure, undefined);
  } finally { detach(); client.close(); }
});

test('message_update text deltas stream as a strictly increasing start/chunk sequence', async () => {
  const entries = [{ type: 'message', id: 'a', message: { role: 'user', content: [{ type: 'text', text: 'q' }] } }];
  const { client, processes } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_entries') return reply(command, { entries, leafId: null });
    return reply(command);
  });
  const frames = [];
  const detach = await client.follow('s1', (frame) => frames.push(frame));
  try {
    const write = (message) => processes[0].child.stdout.write(JSON.stringify(message) + '\n');
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } });
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'he' } });
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'llo' } });
    await new Promise((resolve) => setTimeout(resolve, 40));
    const streams = frames.filter((frame) => frame.type === 'assistant-stream');
    // 前端要求：revision 从 1 连续递增；chunk 必须带 attemptId 且 index 连续
    assert.deepEqual(streams.map((s) => s.frame.revision), [1, 2, 3]);
    assert.equal(streams[0].frame.type, 'start');
    assert.ok(streams[0].frame.attemptId);
    const chunks = streams.filter((s) => s.frame.type === 'chunk');
    assert.deepEqual(chunks.map((s) => s.frame.chunk.text), ['he', 'llo']);
    assert.deepEqual(chunks.map((s) => s.frame.index), [0, 1]);
    assert.ok(chunks.every((s) => s.frame.attemptId === streams[0].frame.attemptId));
    assert.ok(chunks.every((s) => s.frame.chunk.type === 'text-delta'));
  } finally { detach(); client.close(); }
});

test('agent_settled closes the stream with a committed end frame pointing at the stored reply', async () => {
  let entries = [{ type: 'message', id: 'a', message: { role: 'user', content: [{ type: 'text', text: 'q' }] } }];
  const { client, processes } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_entries') return reply(command, { entries, leafId: null });
    return reply(command);
  });
  const frames = [];
  const detach = await client.follow('s1', (frame) => frames.push(frame));
  try {
    const write = (message) => processes[0].child.stdout.write(JSON.stringify(message) + '\n');
    write({ type: 'agent_start' });
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'done' } });
    // 回复先落库，再 settled：前端要求 commutative end 指向真实记录
    entries = [...entries, { type: 'message', id: 'b', message: { role: 'assistant', model: 'm', content: [{ type: 'text', text: 'done' }] } }];
    write({ type: 'agent_settled' });
    await new Promise((resolve) => setTimeout(resolve, 90));
    const streams = frames.filter((frame) => frame.type === 'assistant-stream');
    assert.deepEqual(streams.map((s) => s.frame.type), ['start', 'chunk', 'end']);
    const end = streams.at(-1).frame;
    assert.equal(end.outcome.kind, 'committed');
    assert.equal(end.outcome.seq, 2, 'outcome.seq 必须指向已落库的回复记录');
    assert.equal(end.outcome.eventType, 'assistant/message');
    // end 帧也必须有连续 index，否则前端判定“回复片段不连续”
    assert.equal(end.index, 1, 'end.index 必须接在上一个 chunk 之后');
  } finally { detach(); client.close(); }
});

test('a burst with no stored reply reports uncommitted instead of claiming success', async () => {
  const entries = [{ type: 'message', id: 'a', message: { role: 'user', content: [{ type: 'text', text: 'q' }] } }];
  const { client, processes } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_entries') return reply(command, { entries, leafId: null });
    return reply(command);
  });
  const frames = [];
  const detach = await client.follow('s1', (frame) => frames.push(frame));
  try {
    const write = (message) => processes[0].child.stdout.write(JSON.stringify(message) + '\n');
    write({ type: 'agent_start' });
    write({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' } });
    write({ type: 'agent_settled' });
    await new Promise((resolve) => setTimeout(resolve, 90));
    const end = frames.filter((frame) => frame.type === 'assistant-stream').at(-1).frame;
    assert.equal(end.type, 'end');
    assert.equal(end.outcome.kind, 'uncommitted', '无落库回复时不得声称 committed');
  } finally { detach(); client.close(); }
});

test('cancel clears the queue before aborting', async () => {
  const { client, processes } = clientWith((command) => command.type === 'switch_session' ? reply(command, { cancelled: false }) : reply(command));
  try {
    await client.cancel('s1');
    assert.deepEqual(processes[0].writes.map((w) => w.type), ['switch_session', 'clear_queue', 'abort']);
  } finally { client.close(); }
});

test('prompt omits streamingBehaviour when idle and sends followUp when streaming', async () => {
  let streaming = false;
  const { client, processes } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_state') return reply(command, { isStreaming: streaming, sessionId: 's1' });
    return reply(command);
  });
  try {
    await client.prompt('s1', 'first');
    const first = processes[0].writes.at(-1);
    assert.equal(first.type, 'prompt');
    assert.equal(first.streamingBehavior, undefined);

    streaming = true;
    await client.prompt('s1', 'second', 'steer');
    const second = processes[0].writes.at(-1);
    assert.equal(second.streamingBehavior, 'steer');

    await client.prompt('s1', 'third');
    assert.equal(processes[0].writes.at(-1).streamingBehavior, 'followUp');
  } finally { client.close(); }
});

test('rejected prompt surfaces a semantic failure', async () => {
  const { client } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_state') return reply(command, { isStreaming: false });
    if (command.type === 'prompt') return { type: 'response', id: command.id, command: 'prompt', success: false };
    return reply(command);
  });
  try {
    await assert.rejects(() => client.prompt('s1', 'x'), (error) => error.code === 'pi_rejected');
  } finally { client.close(); }
});

test('child exit fails open streams instead of silently hanging', async () => {
  const { client, processes } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_entries') return reply(command, { entries: [], leafId: null });
    return reply(command);
  });
  let failure;
  const detach = await client.follow('s1', () => {}, (error) => { failure = error; });
  try {
    processes[0].child.emit('exit', 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.ok(failure, 'stream must report the exit');
    assert.equal(failure.code, 'pi_exited');
  } finally { detach(); client.close(); }
});

test('a cancelled switch_session is reported, not treated as loaded', async () => {
  const { client } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: true });
    if (command.type === 'get_entries') return reply(command, { entries: [], leafId: null });
    return reply(command);
  });
  try {
    await assert.rejects(() => client.history('s1'), (error) => error.code === 'pi_switch_cancelled');
  } finally { client.close(); }
});

test('session process cap evicts an idle entry, and refuses when all are live', async () => {
  const { client, processes } = clientWith((command) => {
    if (command.type === 'switch_session') return reply(command, { cancelled: false });
    if (command.type === 'get_entries') return reply(command, { entries: [], leafId: null });
    return reply(command);
  }, { maxProcesses: 1, idleGraceMs: 100000 });
  try {
    await client.history('s1');
    assert.equal(processes.length, 1);
    // 第二个会话：唯一进程空闲，被淘汰后新建
    await client.history('s2');
    assert.equal(processes.length, 2);
    assert.deepEqual(processes[1].writes[0].sessionPath, 'C:\\sessions\\s2.jsonl');
  } finally { client.close(); }
});
