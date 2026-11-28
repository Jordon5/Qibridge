// 端到端验证：真实 HTTP 服务 + 真实 pi 子进程。
// 只读：列表 / 历史 / 不支持能力的错误语义。不发送 prompt，不调用模型。
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { createServer } from '../../server/backend.mjs';
import { createEngineRouter } from '../../server/engine-router.mjs';
import { createPiClient } from '../../server/pi-client.mjs';
import { createSessionIndex } from '../../server/session-index.mjs';

const CLI = process.env.PI_CLI || fileURLToPath(new URL('../../node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js', import.meta.url));
const PORT = 18899;

// DSH 用桩：这里只验证路由，不连接真实 DSH
const dshStub = {
  async list() { return { items: [{ sessionId: 'dsh-a', title: 'DSH 会话', updatedAt: 1 }] }; },
  async history(id) { return { records: [], hasMore: false, cursor: 0 }; },
  async follow() { return () => {}; },
  async prompt() { return { accepted: true }; },
  async cancel() { return { accepted: true }; },
  async rename() { return { accepted: true }; },
  async selectModel() { return {}; },
  async create() { return { sessionId: 'dsh-new' }; },
  async models() { return { models: [] }; },
  async page() { return { records: [] }; },
  async interactions() { return { pending: [] }; },
  onLifecycle() { return () => {}; },
  close() {}
};

const index = createSessionIndex();
const piSessions = await index();
const target = piSessions.at(-1);
console.log('pi sessions found:', piSessions.length, '| using:', target.id, target.size + 'B');

const pi = createPiClient({ cliPath: CLI, spawnImpl: spawn, sessionIndex: () => index() });
const client = createEngineRouter({ dsh: dshStub, pi });
const server = createServer({ client, publicPort: PORT }).listen(PORT, '127.0.0.1');
await once(server, 'listening');

function get(path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path, headers: { host: `127.0.0.1:${PORT}`, ...headers } }, (res) => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
  });
}

function post(path, body, csrf) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method: 'POST', headers: { host: `127.0.0.1:${PORT}`, origin: `http://127.0.0.1:${PORT}`, 'content-type': 'application/json', 'x-csrf-token': csrf, 'content-length': data.length } }, (res) => {
      let text = ''; res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

try {
  const boot = await get('/api/bootstrap');
  const csrf = JSON.parse(boot.body).csrfToken;

  console.log('\n=== 1. 会话列表合并两引擎 ===');
  const list = JSON.parse((await get('/api/sessions?summary=1')).body);
  const engines = new Map();
  for (const item of list.items) engines.set(item.engine ?? 'dsh', (engines.get(item.engine ?? 'dsh') ?? 0) + 1);
  console.log('items:', list.items.length, '| by engine:', JSON.stringify([...engines]));
  const piCards = list.items.filter((item) => String(item.sessionId).startsWith('pi:'));
  console.log('pi card sample:', JSON.stringify(piCards[0]).slice(0, 220));

  console.log('\n=== 2. 读 pi 会话历史（真实 pi 子进程）===');
  const started = Date.now();
  const hist = await get(`/api/sessions/${encodeURIComponent('pi:' + target.id)}/history`);
  const h = JSON.parse(hist.body);
  console.log('status:', hist.status, '| records:', h.records?.length, '| cursor:', h.cursor, '| ms:', Date.now() - started);
  console.log('last record type:', h.records?.at(-1)?.event?.type);

  console.log('\n=== 3. pi 不支持的能力必须明确拒绝 ===');
  for (const action of ['page?throughSeq=1', 'queue']) {
    const path = `/api/sessions/${encodeURIComponent('pi:' + target.id)}/${action}`;
    const r = action === 'queue' ? await post(path, { itemId: 'x', action: { kind: 'remove' } }, csrf) : await get(path);
    console.log(action.split('?')[0], '→', r.status, r.body.slice(0, 110));
  }

  console.log('\n=== 4. 未知 pi 会话必须报错，而不是造一个空会话 ===');
  const missing = await get(`/api/sessions/${encodeURIComponent('pi:does-not-exist')}/history`);
  console.log('status:', missing.status, missing.body.slice(0, 140));

  console.log('\n=== 5. DSH 会话仍走原路径 ===');
  const dshHist = await get('/api/sessions/dsh-a/history');
  console.log('status:', dshHist.status, dshHist.body.slice(0, 120));
} catch (e) {
  console.log('FAILED:', e.message);
} finally {
  server.close();
  client.close();
  process.exit(0);
}
