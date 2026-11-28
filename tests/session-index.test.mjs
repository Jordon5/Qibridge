import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSessionIndex } from '../server/session-index.mjs';

// 用合成夹具验证索引逻辑；不读取真实用户会话。
async function fixture(sessions) {
  const root = await mkdtemp(join(tmpdir(), 'pi-index-'));
  for (const session of sessions) {
    const dir = join(root, session.dir ?? '--C--work--');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, session.file), session.body, 'utf8');
  }
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const header = (cwd, name) => JSON.stringify({ type: 'session', version: 1, id: 'x', cwd, ...(name ? { name } : {}) });
const userMessage = (text) => JSON.stringify({ type: 'message', id: 'a', parentId: null, message: { role: 'user', content: [{ type: 'text', text }] } });
const assistantMessage = (text) => JSON.stringify({ type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: [{ type: 'text', text }] } });

test('index reads header cwd, name and first user message from each session file', async () => {
  const { root, cleanup } = await fixture([
    { file: '2026-11-20T05-41-00-698Z_01a1f778-f099-770a-91b3-c12c337163b9.jsonl', body: [header('C:\\work', 'named'), userMessage('第一个问题'), assistantMessage('回答')].join('\n') },
    { file: '2026-11-21T05-41-00-698Z_01a1f779-f099-770a-91b3-c12c337163b9.jsonl', body: [header('D:\\other'), userMessage('second')].join('\n') }
  ]);
  try {
    const index = createSessionIndex({ root });
    const items = await index();
    assert.equal(items.length, 2);
    const first = items.find((item) => item.id === '01a1f778-f099-770a-91b3-c12c337163b9');
    assert.equal(first.cwd, 'C:\\work');
    assert.equal(first.name, 'named');
    assert.equal(first.firstMessage, '第一个问题');
    assert.match(first.path, /01a1f778-f099-770a-91b3-c12c337163b9\.jsonl$/);
    assert.ok(Date.parse(first.modified) > 0);
  } finally { await cleanup(); }
});

test('index ignores non-session files and empty sessions', async () => {
  const { root, cleanup } = await fixture([
    { file: 'notes.txt', body: 'not a session' },
    { file: 'unparseable.jsonl', body: 'garbage' },
    { file: '2026-11-20T00-00-00-000Z_01a1f770-0000-0000-0000-000000000000.jsonl', body: '' }
  ]);
  try {
    const index = createSessionIndex({ root });
    assert.deepEqual(await index(), []);
  } finally { await cleanup(); }
});

test('a session with a broken header still lists, without inventing metadata', async () => {
  const { root, cleanup } = await fixture([
    { file: '2026-11-20T00-00-00-000Z_01a1f771-0000-0000-0000-000000000000.jsonl', body: 'not json\n' + userMessage('still readable') }
  ]);
  try {
    const index = createSessionIndex({ root });
    const items = await index();
    assert.equal(items.length, 1);
    assert.equal(items[0].cwd, undefined);
    assert.equal(items[0].name, undefined);
    assert.equal(items[0].firstMessage, 'still readable');
  } finally { await cleanup(); }
});

test('missing pi root yields an empty list rather than throwing', async () => {
  const index = createSessionIndex({ root: join(tmpdir(), 'pi-index-does-not-exist-xyz') });
  assert.deepEqual(await index(), []);
});

test('index caches within the TTL and refetches when forced', async () => {
  const { root, cleanup } = await fixture([
    { file: '2026-11-20T00-00-00-000Z_01a1f772-0000-0000-0000-000000000000.jsonl', body: [header('C:\\a'), userMessage('one')].join('\n') }
  ]);
  try {
    const index = createSessionIndex({ root });
    const first = await index();
    await writeFile(join(root, '--C--work--', '2026-11-21T00-00-00-000Z_01a1f773-0000-0000-0000-000000000000.jsonl'), [header('C:\\b'), userMessage('two')].join('\n'), 'utf8');
    const cached = await index();
    assert.equal(cached.length, 1, 'TTL keeps the cached result');
    const refreshed = await index({ refresh: true });
    assert.equal(refreshed.length, 2);
    assert.equal(first.length, 1);
  } finally { await cleanup(); }
});

test('sessions are ordered by most recent activity first', async () => {
  const { root, cleanup } = await fixture([
    { file: '2026-01-01T00-00-00-000Z_01a1f774-0000-0000-0000-000000000000.jsonl', body: [header('C:\\a'), userMessage('old')].join('\n') },
    { file: '2026-01-02T00-00-00-000Z_01a1f775-0000-0000-0000-000000000000.jsonl', body: [header('C:\\b'), userMessage('new')].join('\n') }
  ]);
  try {
    const index = createSessionIndex({ root });
    const items = await index();
    const times = items.map((item) => Date.parse(item.modified));
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
  } finally { await cleanup(); }
});

test('maxSessions bounds the scan so a huge store cannot stall the console', async () => {
  const sessions = [];
  for (let i = 0; i < 6; i++) {
    sessions.push({ file: `2026-01-0${i + 1}T00-00-00-000Z_01a1f77${i}-0000-0000-0000-000000000000.jsonl`, body: [header('C:\\a'), userMessage('m' + i)].join('\n') });
  }
  const { root, cleanup } = await fixture(sessions);
  try {
    const index = createSessionIndex({ root, maxSessions: 3 });
    assert.equal((await index()).length, 3);
  } finally { await cleanup(); }
});
