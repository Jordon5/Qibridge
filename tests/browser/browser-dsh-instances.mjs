import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { WebSocketServer } from 'ws';
import { createServer } from '../../server/backend.mjs';
import { openDshInstances } from '../../server/dsh-instances.mjs';
import { createLastSession } from '../../server/last-session.mjs';

const sessionId = 'shared-session-id';
const port = 18828;
const origin = `http://127.0.0.1:${port}`;
const config = await mkdtemp(join(tmpdir(), 'qibridge-instances-'));
const file = join(config, 'dsh-instances.json');
const locatorFile = join(config, 'last-session.json');
const instances = await openDshInstances(file, { excludedPorts: new Set([port]) });

async function upstream(label, token, prefix = '') {
  const prompts = [], logins = [], streams = [], decisions = [], follows = new Map();
  const state = { online: true, hasSession: true };
  const server = createHttpServer(async (req, res) => {
    const url = new URL(req.url, origin);
    if (prefix && !url.pathname.startsWith(`${prefix}/`)) { res.writeHead(404).end(); return; }
    if (prefix) url.pathname = url.pathname.slice(prefix.length);
    if (url.pathname === '/connect') {
      if (!state.online) { res.writeHead(503).end(); return; }
      logins.push(url.searchParams.get('interactions'));
      if (url.searchParams.get('token') !== token) { res.writeHead(401).end(); return; }
      res.writeHead(302, { location: '/', 'set-cookie': 'mock=ok' }).end();
      return;
    }
    if (req.headers.cookie !== 'mock=ok') { res.writeHead(401).end(); return; }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const { rpcId, payload } = JSON.parse(Buffer.concat(chunks));
    let value = {};
    if (url.pathname === '/api/session/list') value = { items: state.hasSession ? [{ sessionId, title: `${label} 的会话`, agentAvailable: true, running: true, updatedAt: Date.now() }] : [] };
    if (url.pathname === '/api/session/prompt') {
      prompts.push(payload.args);
      value = { accepted: true };
    }
    if (url.pathname === '/api/$events/result') decisions.push(payload.args);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } }));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sockets = new WebSocketServer({ server, path: `${prefix}/api/remote.mux` });
  sockets.on('connection', socket => {
    socket.on('message', raw => {
      const { type, endpoint, streamId } = JSON.parse(raw);
      if (type !== 'open') return;
      streams.push(endpoint);
      if (endpoint === 'session/follow') follows.set(socket, streamId);
      const value = endpoint === '$events' ? { type: 'ready', clientId: label } : {
        type: 'snapshot', cursor: 1, hasMore: false,
        records: [{ type: 'event', seq: 1, event: { type: 'user/message', seq: 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `${label} 的历史` }] } } }]
      };
      socket.send(JSON.stringify({ streamId, type: 'item', value }));
      if (endpoint === '$events') socket.send(JSON.stringify({ streamId, type: 'item', value: {
        type: 'waterfall', event: 'approval/request', eventId: 'shared-approval-id', agentId: sessionId, request: { toolName: label }
      } }));
    });
  });
  return {
    port: server.address().port, url: `http://127.0.0.1:${server.address().port}${prefix}/`, label, token, prompts, logins, streams, decisions, state,
    emitText(text) {
      const value = { type: 'event', event: { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } } };
      for (const [socket, streamId] of follows) if (socket.readyState === 1) socket.send(JSON.stringify({ streamId, type: 'item', value }));
    },
    close() {
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      server.closeAllConnections();
      server.close();
    }
  };
}

const a = await upstream('甲', 'fixture-a');
const b = await upstream('乙', 'fixture-b&%', '/proxy/dsh');
const server = createServer({ port, instances, instancesOnly: true, legacyConsole: true, lastSession: createLastSession({ file: locatorFile }) }).listen(port, '127.0.0.1');
await once(server, 'listening');
let browser, upgraded;
try {
  browser = await chromium.launch({ executablePath: process.env.EDGE_PATH || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const errors = [];
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  const manager = await context.newPage();
  await manager.goto(origin);
  assert.equal(manager.url(), `${origin}/instances/`);
  const openRow = label => manager.locator('#instance-list .row').filter({ hasText: label });
  const defaultConsole = openRow('默认实例').getByRole('link', { name: /默认工作台/ });
  await defaultConsole.waitFor();
  assert.equal(await defaultConsole.getAttribute('href'), 'http://127.0.0.1:8787/');
  assert.equal(await manager.locator('#instance-count').textContent(), '1 个实例');
  assert.equal(await manager.locator('#page-status').textContent(), '');
  async function add({ label, url, token, embedded = false }) {
    await manager.getByRole('button', { name: '添加实例' }).click();
    await manager.getByLabel('实例名称').fill(label);
    await manager.getByLabel('DSH Web URL').fill(embedded ? `${url}connect?token=${encodeURIComponent(token)}` : url);
    if (!embedded) await manager.getByLabel('启动令牌').fill(token);
    await manager.getByRole('button', { name: '保存', exact: true }).click();
    await openRow(label).getByRole('button', { name: '测试连接' }).waitFor();
  }
  await add(a);
  await add({ ...b, token: 'incorrect-fixture', embedded: true });
  await openRow('甲').getByRole('button', { name: '测试连接' }).click();
  await openRow('甲').getByText('连接正常，已读取会话列表').waitFor();
  assert.deepEqual(a.logins, ['none']);
  assert.deepEqual(a.streams, []);
  await openRow('乙').getByRole('button', { name: '测试连接' }).click();
  await openRow('乙').getByText(/认证失败/).waitFor();
  await openRow('乙').getByRole('button', { name: '编辑' }).click();
  assert.equal(await manager.getByLabel('启动令牌').inputValue(), '');
  assert.equal(await manager.getByLabel('DSH Web URL').inputValue(), b.url);
  await manager.getByLabel('DSH Web URL').fill(`${b.url}?token=${encodeURIComponent(b.token)}`);
  await manager.getByRole('button', { name: '保存', exact: true }).click();
  await manager.getByRole('dialog', { name: '编辑实例' }).waitFor({ state: 'hidden' });
  await openRow('乙').getByRole('button', { name: '测试连接' }).click();
  await openRow('乙').getByText('连接正常，已读取会话列表').waitFor();

  const list = await (await fetch(`${origin}/api/dsh-instances`)).json();
  assert.equal(list.entries.length, 2);
  assert.deepEqual(list.entries.map(entry => Object.keys(entry).sort()), Array(2).fill(['id', 'name', 'route', 'url']));
  assert.deepEqual(list.entries.map(entry => entry.url), [a.url, b.url]);
  assert.deepEqual((await openDshInstances(file)).list(), list.entries);
  const legacyFile = join(config, 'legacy.json');
  const { id, route, name } = list.entries[0];
  await writeFile(legacyFile, JSON.stringify({ version: 1, entries: [{ id, route, name, port: a.port, token: a.token }] }));
  assert.deepEqual((await openDshInstances(legacyFile)).list(), [list.entries[0]]);
  const [entryA, entryB] = list.entries;
  assert.equal((await fetch(`${origin}/api/dsh-instances`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: '{}' })).status, 403);

  const pages = [];
  for (const entry of [entryA, entryB]) {
    const [page] = await Promise.all([manager.waitForEvent('popup'), openRow(entry.name).getByRole('link', { name: `打开 ${entry.name} 工作台` }).click()]);
    await page.getByRole('link', { name: `DSH 实例 · ${entry.name}` }).waitFor();
    await page.locator('#sessions').getByText(`${entry.name} 的会话`).waitFor();
    const saved = page.waitForResponse(response => response.request().method() === 'POST' && response.url().endsWith('/api/last-session'));
    await page.evaluate(id => selectSession(id), sessionId);
    await page.locator('#conversation').getByText(`${entry.name} 的历史`).waitFor();
    assert.ok((await saved).ok());
    await page.waitForFunction(() => state.feedHealthy);
    const response = await page.evaluate(([id, name]) => api.post(`/api/sessions/${id}/prompt`, { text: `仅给 ${name}` }), [sessionId, entry.name]);
    assert.equal(response.accepted, true);
    await page.waitForFunction(async name => {
      const result = await api.request('/api/interactions');
      return result.pending.some(item => item.eventId === 'shared-approval-id' && item.request.toolName === name);
    }, entry.name);
    const decision = entry === entryA ? 'allowed-once' : 'rejected';
    assert.deepEqual(await page.evaluate(decision => api.post('/api/interactions/shared-approval-id', { decision }), decision), { accepted: true });
    pages.push(page);
  }
  for (const target of [a, b]) {
    assert.equal(target.prompts.length, 1);
    assert.match(JSON.stringify(target.prompts), new RegExp(`仅给 ${target.label}`));
    assert.ok(target.streams.includes('session/follow'));
    const resolved = target.decisions.filter(decision => decision.outcome.kind === 'result');
    assert.deepEqual(resolved, [{ clientId: target.label, eventId: 'shared-approval-id', outcome: { kind: 'result', value: target === a ? 'allowed-once' : 'rejected' } }]);
  }
  const locator = await readFile(locatorFile, 'utf8');
  assert.match(locator, /shared-session-id/);
  assert.ok(!locator.includes(b.token) && !locator.includes('乙 的历史'));
  const upgradePort = 18838;
  const upgradeOrigin = `http://127.0.0.1:${upgradePort}`;
  const upgradeConfig = join(config, 'upgraded-instances.json');
  await writeFile(upgradeConfig, await readFile(file));
  const upgradeInstances = await openDshInstances(upgradeConfig, { excludedPorts: new Set([upgradePort]) });
  upgraded = createServer({ port: upgradePort, instances: upgradeInstances, instancesOnly: true, lastSession: createLastSession({ file: locatorFile }) }).listen(upgradePort, '127.0.0.1');
  await once(upgraded, 'listening');
  const upgradedManager = await context.newPage();
  const probeTraffic = { approvals: b.decisions.filter(row => row.outcome.kind === 'result').length, prompts: b.prompts.length };
  const streamCount = b.streams.length;
  await upgradedManager.goto(`${upgradeOrigin}/instances/`);
  const resume = upgradedManager.getByRole('link', { name: '继续上次会话' });
  await resume.waitFor();
  assert.equal(b.logins.at(-1), 'none');
  assert.equal(b.streams.length, streamCount);
  const [resumed] = await Promise.all([upgradedManager.waitForEvent('popup'), resume.click()]);
  assert.equal(new URL(resumed.url()).origin, upgradeOrigin);
  await resumed.locator('#conversation').getByText('乙 的历史').waitFor();
  assert.equal(new URL(resumed.url()).hash, '');
  b.emitText('乙 · 新工作台接到实时事件');
  await resumed.locator('#conversation').getByText('乙 · 新工作台接到实时事件').waitFor();
  assert.equal(b.prompts.length, probeTraffic.prompts);
  assert.equal(b.decisions.filter(row => row.outcome.kind === 'result').length, probeTraffic.approvals);
  await resumed.close();

  b.state.hasSession = false;
  await upgradedManager.reload();
  const fallback = upgradedManager.locator('#last-session-link');
  await fallback.waitFor();
  assert.equal(new URL(await fallback.getAttribute('href'), upgradeOrigin).href, `${upgradeOrigin}/dsh/${entryB.route}/`);
  assert.equal(await resume.count(), 0);
  b.state.hasSession = true;
  b.state.online = false;
  await upgradedManager.reload();
  const retry = upgradedManager.locator('#last-session-retry');
  await retry.waitFor();
  assert.equal(await resume.count(), 0);
  b.state.online = true;
  await retry.click();
  await resume.waitFor();

  const beforeEdit = await upgradeInstances.get(entryB.id, entryB.route);
  const renamed = await upgradeInstances.save(entryB.id, { ...beforeEdit, name: '乙改名' });
  await upgradedManager.reload();
  await resume.waitFor();
  assert.equal(new URL(await resume.getAttribute('href'), upgradeOrigin).pathname, `/dsh/${renamed.entry.route}/`);
  await upgradeInstances.save(entryB.id, {
    ...beforeEdit, route: renamed.entry.route, url: `${b.url}other-instance/`
  });
  const changed = await fetch(`${upgradeOrigin}/api/last-session`).then(response => response.json());
  assert.deepEqual(changed, { status: 'missing' });
  await upgradedManager.close();

  await openRow('甲').getByRole('button', { name: '编辑' }).click();
  await manager.getByLabel('实例名称').fill('甲更新');
  await manager.getByRole('button', { name: '保存', exact: true }).click();
  await openRow('甲更新').getByRole('button', { name: '测试连接' }).waitFor();
  await openRow('甲更新').getByRole('button', { name: '测试连接' }).click();
  await openRow('甲更新').getByText('连接正常，已读取会话列表').waitFor();
  const oldPath = `${origin}/dsh/${entryA.route}/api/sessions`;
  assert.equal((await fetch(oldPath)).status, 404);
  const staleEdit = await fetch(`${origin}/api/dsh-instances/${entryA.id}/remove`, { method: 'POST', headers: { origin, 'x-csrf-token': list.csrfToken, 'content-type': 'application/json' }, body: JSON.stringify({ route: entryA.route }) });
  assert.equal(staleEdit.status, 409);
  assert.equal((await fetch(`${origin}/dsh/${entryB.route}/api/sessions`)).status, 200);
  await openRow('乙').getByRole('button', { name: '移除' }).click();
  await manager.getByRole('dialog', { name: '移除实例' }).getByRole('button', { name: '移除' }).click();
  await openRow('乙').waitFor({ state: 'detached' });
  assert.equal(await manager.locator('#instance-count').textContent(), '2 个实例');
  assert.equal(await defaultConsole.isVisible(), true);
  await pages[1].reload();
  await pages[1].getByText(/连接配置已更新或移除/).waitFor();
  const android = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  let scope = 'fixture-host-one';
  const workbenchHtml = await readFile('web/public/index.html', 'utf8');
  const managerHtml = await readFile('web/public/instances.html', 'utf8');
  await android.route('**/*', async route => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (route.request().resourceType() !== 'document' || url.origin !== origin) return route.continue();
    const html = path === '/instances/' ? managerHtml : workbenchHtml;
    await route.fulfill({ contentType: 'text/html', body: html.replace('<html lang="zh-CN">', `<html lang="zh-CN" data-native-shell="android" data-console-scope="${scope}">`) });
  });
  const androidPage = await android.newPage();
  const androidRequests = new Map();
  androidPage.on('request', request => androidRequests.set(request, new URL(request.url()).pathname));
  for (const event of ['requestfinished', 'requestfailed']) androidPage.on(event, request => androidRequests.delete(request));
  androidPage.on('pageerror', error => errors.push(error.message));
  const signal = (online, retrying = false) => androidPage.evaluate(detail => window.dispatchEvent(new CustomEvent('dsh-tunnel-state', { detail })), { online, retrying, harness: 'dsh' });
  await androidPage.goto(origin);
  await signal(true);
  await androidPage.waitForURL('**/instances/');
  await androidPage.waitForLoadState();
  assert.equal(await androidPage.locator('#add-instance').isEnabled(), false);
  await signal(true);
  const androidRow = androidPage.locator('#instance-list .row').filter({ hasText: '甲更新' });
  const androidOpen = androidRow.getByRole('link', { name: '打开 甲更新 工作台' });
  await androidOpen.waitFor();
  assert.equal(await androidOpen.getAttribute('target'), null);
  const connectedRoute = await androidOpen.getAttribute('href');
  await signal(false, true);
  await androidPage.getByText('正在恢复 SSH 连接…').waitFor();
  assert.equal(await androidPage.locator('#instance-list').evaluate(node => node.inert), true);
  await signal(true);
  await androidPage.locator('#instance-list:not([inert])').waitFor({ timeout: 8000 }).catch(async error => {
    console.error('Android manager recovery', await androidPage.locator('#page-status').textContent(), errors);
    throw error;
  });
  await androidOpen.click();
  await androidPage.waitForLoadState();
  await signal(true);
  await androidPage.waitForFunction(() => state.engine === 'dsh' && !state.navigationPending, null, { polling: 100 });
  if (!(await androidPage.evaluate(() => state.selected))) {
    await androidPage.locator('#open-sidebar').click();
    await androidPage.locator('#sessions').getByText('甲 的会话').click();
  }
  await androidPage.locator('#conversation').getByText('甲 的历史').waitFor();
  await androidPage.locator('#prompt').fill('安卓未发送草稿');
  await signal(false, true);
  await signal(true);
  await androidPage.waitForFunction(() => state.connected && state.selected && state.feedHealthy, null, { polling: 100, timeout: 15000 }).catch(async error => {
    console.error('Android workbench recovery', await androidPage.evaluate(() => ({ connected: state.connected, selected: state.selected, online: state.tunnelOnline, feed: !!state.feed, phase: state.view.phase, visible: !document.hidden, reconnect: !!state.reconnectPending, interactions: !!state.interactionPending, catalog: !!state.sessionCatalog?.pending, feedback: document.getElementById('notice-text').textContent, samples: state.diagnostics.samples.slice(-8) })), [...androidRequests.values()], errors);
    throw error;
  });
  assert.equal(await androidPage.locator('#prompt').inputValue(), '安卓未发送草稿');
  const switchInstance = androidPage.locator('#manage-dsh-instances');
  assert.equal(await switchInstance.getAttribute('target'), null);
  await androidPage.locator('#open-sidebar').click();
  await switchInstance.click();
  await androidPage.waitForLoadState();
  await signal(true);
  await androidOpen.click();
  await androidPage.waitForLoadState();
  await signal(true);
  await androidPage.locator('#conversation').getByText('甲 的历史').waitFor();
  assert.equal(await androidPage.locator('#prompt').inputValue(), '安卓未发送草稿');
  scope = 'fixture-host-two';
  await androidPage.goto(`${origin}${connectedRoute}`);
  await signal(true);
  await androidPage.waitForFunction(() => state.engine === 'dsh' && !state.navigationPending, null, { polling: 100 });
  if (!(await androidPage.evaluate(() => state.selected))) {
    await androidPage.locator('#open-sidebar').click();
    await androidPage.locator('#sessions').getByText('甲 的会话').click();
  }
  await androidPage.locator('#conversation').getByText('甲 的历史').waitFor();
  assert.equal(await androidPage.locator('#prompt').inputValue(), '');
  const currentEntry = instances.list().find(entry => entry.id === entryA.id);
  await instances.remove(currentEntry.id, currentEntry.route);
  await signal(false, true);
  await signal(true);
  await androidPage.waitForURL('**/instances/?expired=1');
  await androidPage.waitForLoadState();
  await signal(true);
  await androidPage.getByText('该连接配置已更新或移除，请重新选择实例。').waitFor();
  await android.close();
  console.log('Android WebView contract in Edge: scoped navigation, tunnel recovery, draft restore, host isolation, expired route');
  assert.deepEqual(errors, []);
  console.log('Edge: cross-port session resume, live SSE, offline retry, missing-session fallback, isolated writes and approvals, stale edit and removed route passed');
} finally {
  await browser?.close();
  upgraded?.close();
  upgraded?.closeAllConnections();
  server.close();
  server.closeAllConnections();
  a.close();
  b.close();
  await rm(config, { force: true, recursive: true });
}
