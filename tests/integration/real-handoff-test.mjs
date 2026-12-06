// Runs only disposable Qibridge processes and a fresh DSH profile. The optional model runs on loopback.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { createApprovalModel } from './approval-model-fixture.mjs';
import { resolveDshEntry } from '../../server/managed-dsh.mjs';

const root = await mkdtemp(join(tmpdir(), 'qibridge-real-handoff-'));
const profile = join(root, 'profile');
const config = join(root, 'config');
await Promise.all([profile, config].map(path => mkdir(path)));
const dual = process.env.QIBRIDGE_TEST_DUAL === '1';
const portCount = dual ? 5 : 3;
const ports = [];
for (let n = 0; n < portCount; n++) {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  ports.push(listener.address().port);
  await new Promise(resolve => listener.close(resolve));
}
assert.equal(new Set(ports).size, portCount);
assert.ok(ports.every(port => ![3080, 8787, 8788].includes(port)));
const [dshPort, oldPort, newPort, otherDshPort, otherConsolePort] = ports;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|pathext|temp|tmp|appdata|programfiles.*)$/i.test(key)));
Object.assign(env, {
  HOME: root, USERPROFILE: root, LOCALAPPDATA: config, DSH_HOME: profile,
  DSH_AGENTS_HOME: join(root, 'agents'), DSH_PORT: String(dshPort), DSH_CLI_JS: resolveDshEntry(),
  DSH_TELEMETRY_DISABLED: '1', QIBRIDGE_DSH_HANDOFF_FILE: join(config, 'handoff.json')
});
const children = [];
const legacy = process.env.QIBRIDGE_LEGACY_BACKEND;
const predecessor = process.env.QIBRIDGE_PREDECESSOR_BACKEND;
assert.ok(!legacy || !predecessor);
const question = process.env.QIBRIDGE_TEST_QUESTION === '1';
const fixtureEnabled = process.env.QIBRIDGE_TEST_APPROVAL === '1' || question;
assert.ok(!legacy || !fixtureEnabled, 'Approval handoff requires a predecessor with a drain interface');
assert.ok(!dual || fixtureEnabled && !question, 'Dual DSH validation requires the approval fixture');
const marker = join(root, 'approval-marker.txt');
const model = fixtureEnabled ? await createApprovalModel(profile, marker, { question }) : null;
if (model) env.QIBRIDGE_FIXTURE_MODEL_KEY = 'local-fixture-only';
const primaryAudit = join(root, 'primary-rpc.txt');
if (dual) {
  const preload = new URL('./dsh-rpc-audit-fixture.mjs', import.meta.url);
  env.NODE_OPTIONS = `--import=${preload.href}`;
  env.QIBRIDGE_FIXTURE_RPC_AUDIT = primaryAudit;
}
async function rpcNames(path) {
  return (await readFile(path, 'utf8')).trim().split(/\r?\n/);
}
const candidate = fileURLToPath(new URL('../../server/backend.mjs', import.meta.url));
function launch(port, mode, backend = candidate, settings = env) {
  const child = spawn(process.execPath, [backend, mode, '--launcher-stdin'], { env: { ...settings, PORT: String(port) }, cwd: root, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
  children.push(child);
  return child;
}
async function waitUntil(label, check) {
  for (let n = 0; n < 100; n++) {
    try { const value = await check(); if (value) return value; } catch {}
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
function caller(port, prefix = '') {
  const origin = `http://127.0.0.1:${port}`;
  let csrf;
  return async (path, body, headers) => {
    const response = await fetch(origin + prefix + path, {
      method: body === undefined ? 'GET' : 'POST', signal: AbortSignal.timeout(4000),
      headers: { origin, 'content-type': 'application/json', 'x-csrf-token': csrf ?? '', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    const data = await response.json();
    if (path === '/api/bootstrap') csrf = data.csrfToken;
    return { status: response.status, data };
  };
}
const standbyCleanup = [];
async function verifyMobileQuestion(port, session, call) {
  const browser = await chromium.launch({ executablePath: process.env.QIBRIDGE_TEST_CHROMIUM || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  try {
    const origin = `http://127.0.0.1:${port}`;
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    // Emulate Android's packaged document marker and native SSH state signal.
    await context.route(`${origin}/`, async route => {
      const response = await route.fetch();
      const body = (await response.text()).replace('<html lang="zh-CN">', '<html lang="zh-CN" data-native-shell="android" data-console-scope="fixture">');
      await route.fulfill({ response, body });
    });
    await context.addInitScript(() => window.addEventListener('load', () => {
      window.dispatchEvent(new CustomEvent('dsh-tunnel-state', { detail: { online: true, retrying: false, harness: 'dsh' } }));
    }));
    let page = await context.newPage();
    await page.goto(`${origin}/#resume=${encodeURIComponent(session)}`);
    const path = `/api/sessions/${encodeURIComponent(session)}`;
    const selected = await call(`${path}/selectModel`, { provider: 'qibridge-fixture', model: 'approval-fixture' });
    assert.equal(selected.status, 200, JSON.stringify(selected));
    await page.locator('#prompt').fill('/');
    const dialog = page.getByRole('dialog', { name: '命令与技能' });
    await dialog.locator('[data-name="plan"]').click();
    await dialog.locator('#command-input').fill('off');
    await dialog.getByRole('button', { name: '执行命令' }).click();
    await dialog.getByText('命令执行成功。').waitFor();
    await dialog.getByRole('button', { name: '技能', exact: true }).click();
    await dialog.getByRole('searchbox').fill('qibridge-fixture');
    await dialog.locator('[data-name="qibridge-fixture"]').click({ timeout: 15000 });
    assert.equal(await page.locator('#prompt').inputValue(), '/qibridge-fixture ');
    assert.equal(model.toolCalls, 0);
    // Recreate the document while retaining only the native WebView's origin storage.
    await page.close();
    page = await context.newPage();
    await page.goto(`${origin}/`);
    await page.waitForFunction(() => document.querySelector('#prompt').value === '/qibridge-fixture ');
    const sent = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/prompt'));
    await page.locator('#send').click();
    const promptResponse = await sent;
    const promptResult = await promptResponse.json();
    assert.equal(promptResult.receipt?.state, 'confirmed', JSON.stringify({ body: promptResult, headers: (await promptResponse.request().allHeaders())['x-qibridge-operation'], capabilities: await page.evaluate(() => ({ native: nativeShell(), receipts: state.operationReceipts, scope: consoleScope, uuid: typeof crypto.randomUUID })) }));
    await page.getByRole('button', { name: /会话动态，有 1 条待处理消息/ }).click({ timeout: 15000 });
    const card = page.locator('#interactions .interaction-card').filter({ hasText: 'Choose a fixture option' });
    await card.getByRole('radio', { name: /Beta/ }).check({ timeout: 15000 });
    const answered = page.waitForResponse(response => response.request().method() === 'POST' && new URL(response.url()).pathname.startsWith('/api/interactions/'));
    await card.getByRole('button', { name: '提交回答' }).click();
    const response = await answered;
    assert.ok(response.ok(), await response.text().catch(() => 'question response unavailable'));
    assert.equal((await response.json()).receipt.state, 'confirmed');
    await waitUntil('DSH model receiving the chosen answer', () => model.results === 1);
    assert.match(JSON.stringify(model.toolResult), /Beta/);
    assert.doesNotMatch(JSON.stringify(model.toolResult), /Alpha|NO_PROVIDER|ASK_ABORTED/);
    model.resume();
    await waitUntil('question turn completion', async () => (await call(`${path}/history`)).data.records?.some(record => record.event?.type === 'turn/end' && record.event.data?.reason?.kind === 'completed'));
    assert.equal(model.toolCalls, 1);
    assert.equal(model.skillDelivered, true);
    console.log('PASS recreated Android-marked document restored its original DSH session and draft; prompt and live answer returned receipts.');
    console.log('PASS slash picker, real /plan command, session skill insertion and native DSH skill instruction injection.');
    console.log('PASS mobile Edge 390px → real Qibridge → real DSH: live blocking question, selected option returned to model, turn completed.');
  } finally { await browser.close(); }
}
try {
  if (question) {
    const skillDir = join(profile, 'skills', 'qibridge-fixture');
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: qibridge-fixture\ndescription: Qibridge integration fixture skill\n---\nQIBRIDGE_SKILL_FIXTURE_INSTRUCTIONS\n');
  }
  launch(oldPort, '--managed', legacy || predecessor ? resolve(legacy ?? predecessor) : undefined);
  const old = caller(oldPort), next = caller(newPort);
  await waitUntil('the original managed DSH', async () => (await old('/api/bootstrap')).data.managedDshGeneration);
  const created = await old('/api/sessions', { cwd: root });
  assert.equal(created.status, 200);
  const session = created.data.sessionId;
  assert.ok(session);
  const path = `/api/sessions/${encodeURIComponent(session)}`;
  let other, otherModel, otherConfigEntry, otherBaseline, standbyAudit;
  if (dual) {
    const standbyRoot = join(root, 'standby');
    const standbyProfile = join(standbyRoot, 'profile');
    await mkdir(standbyProfile, { recursive: true });
    assert.equal((await old(`${path}/rename`, { title: 'Shared fixture seed' })).status, 200);
    const sessionRoot = join(profile, 'sessions');
    const committedLog = await waitUntil('the committed v4 session file', async () => {
      const files = await readdir(sessionRoot, { recursive: true });
      return files.find(file => /(?:^|[\\/])session\.v4\.jsonl\.zstd$/.test(file));
    });
    const standbyLog = join(standbyProfile, 'sessions', committedLog);
    await mkdir(dirname(standbyLog), { recursive: true });
    await cp(join(sessionRoot, committedLog), standbyLog);
    const standbyMarker = join(standbyRoot, 'unexpected-write.txt');
    otherModel = await createApprovalModel(standbyProfile, standbyMarker);
    standbyCleanup.push(otherModel.close);
    const otherConfig = join(standbyRoot, 'config');
    const otherHandoff = join(otherConfig, 'handoff.json');
    standbyAudit = join(standbyRoot, 'standby-rpc.txt');
    launch(otherConsolePort, '--managed', undefined, {
      ...env, HOME: standbyRoot, USERPROFILE: standbyRoot, LOCALAPPDATA: otherConfig,
      DSH_HOME: standbyProfile, DSH_AGENTS_HOME: join(standbyRoot, 'agents'),
      DSH_PORT: String(otherDshPort), QIBRIDGE_DSH_HANDOFF_FILE: otherHandoff, QIBRIDGE_FIXTURE_RPC_AUDIT: standbyAudit
    });
    other = caller(otherConsolePort);
    await waitUntil('the second isolated DSH', async () => (await other('/api/bootstrap')).data.managedDshGeneration);
    const standbyCatalog = await other('/api/sessions');
    assert.ok(standbyCatalog.data.items?.some(item => item.sessionId === session));
    otherBaseline = (await other(`${path}/history`)).data;
    assert.equal(otherBaseline.header?.id, session);
    assert.ok(Array.isArray(otherBaseline.records));
    const startup = JSON.parse(await readFile(otherHandoff, 'utf8'));
    const primary = JSON.parse(await readFile(env.QIBRIDGE_DSH_HANDOFF_FILE, 'utf8'));
    assert.notEqual(startup.pid, primary.pid);
    assert.notEqual(startup.generation, primary.generation);
    assert.notEqual(startup.origin, primary.origin);
    otherConfigEntry = { name: 'Standby DSH fixture', url: startup.origin, token: startup.token };
    standbyCleanup.push(async () => {
      if (otherModel.toolCalls || otherModel.results) throw new Error('Unexpected model execution in standby');
      await assert.rejects(stat(standbyMarker), { code: 'ENOENT' });
    });
  }
  if (question) await verifyMobileQuestion(oldPort, session, old);
  const attached = question ? null : launch(newPort, '--resume-only');
  if (question) {
    assert.equal(model.results, 1);
  } else if (legacy) {
    const boot = await waitUntil('the new console without legacy membership proof', async () => (await next('/api/bootstrap')).data);
    assert.equal(boot.instancesOnly, true);
    assert.equal((await next('/api/handoff')).data.exit, 'unknown');
    assert.equal((await next(`/api/sessions/${encodeURIComponent(session)}/history`)).status, 503);
    assert.equal((await next(`/api/sessions/${encodeURIComponent(session)}/rename`, { title: 'unverified legacy route' })).status, 503);
    assert.equal((await old(`/api/sessions/${encodeURIComponent(session)}/history`)).status, 200);
    assert.equal((await old('/api/handoff/drain', { successor: randomUUID() })).status, 404);
    console.log('PASS archived Qibridge and candidate on real isolated DSH: legacy session stays reachable on its owner, candidate has no automatic route without a handoff record.');
  } else {
    await waitUntil('the attached console', async () => (await next('/api/bootstrap')).data.managedDshGeneration);
    assert.equal((await next(`${path}/history`)).status, 200);
    assert.equal((await next(`${path}/rename`, { title: 'blocked before handoff' })).status, 409);
    const statusBefore = (await next('/api/handoff')).data;
    assert.equal(statusBefore.writes, 'read_only');
    const primary = JSON.parse(await readFile(env.QIBRIDGE_DSH_HANDOFF_FILE, 'utf8'));
    const duplicate = await next('/api/dsh-instances', { name: 'Default alias', url: `http://localhost:${dshPort}`, token: primary.token });
    assert.equal(duplicate.data.error?.code, 'instance_bound');
    let standby, standbyExecution;
    if (other) {
      const registered = await next('/api/dsh-instances', otherConfigEntry);
      assert.equal(registered.status, 201);
      standby = caller(newPort, `/dsh/${registered.data.route}`);
      assert.equal((await standby('/api/bootstrap')).status, 200);
      assert.deepEqual((await standby(`${path}/history`)).data.records, otherBaseline.records);
      standbyExecution = (await standby('/api/execution')).data.generation;
      assert.ok(standbyExecution);
    }
    if (model) {
      const selected = await old(`${path}/selectModel`, { provider: 'qibridge-fixture', model: 'approval-fixture' });
      assert.equal(selected.status, 200, JSON.stringify(selected.data));
      await old('/api/interactions');
      const execution = (await old('/api/execution')).data.generation;
      const promptHeaders = { 'x-qibridge-operation': randomUUID(), 'x-qibridge-execution': execution };
      const body = { text: 'Run the isolated approval test fixture once.' };
      for (let n = 0; n < 2; n++) {
        const prompted = await old(`${path}/prompt`, body, promptHeaders);
        assert.equal(prompted.data.receipt?.state, 'confirmed', JSON.stringify(prompted));
      }
      if (standby) {
        const switched = await standby(`${path}/prompt`, body, { ...promptHeaders, 'x-qibridge-execution': standbyExecution });
        assert.equal(switched.data.error?.code, 'operation_conflict');
        const stale = await standby(`${path}/prompt`, body, { ...promptHeaders, 'x-qibridge-operation': randomUUID() });
        assert.equal(stale.data.error?.code, 'execution_changed');
      }
      const pending = await waitUntil('a real DSH approval', async () => {
        const result = await old('/api/interactions');
        return result.data.pending?.find(item => item.agentId === session);
      }).catch(async error => {
        const history = (await old(`${path}/history`)).data;
        throw new Error(`${error.message} | model: ${JSON.stringify(model)} | final records: ${JSON.stringify(history.records?.slice(-5))}`);
      });
      assert.equal((await old('/api/handoff/drain', { successor: statusBefore.consoleId })).data.error?.code, 'handoff_pending');
      const headers = { 'x-qibridge-operation': randomUUID(), 'x-qibridge-execution': execution };
      for (let n = 0; n < 2; n++) {
        const approval = await old(`/api/interactions/${pending.eventId}`, { decision: 'allowed-once' }, headers);
        assert.equal(approval.data.receipt?.state, 'confirmed', JSON.stringify(approval));
      }
      if (standby) {
        const switched = await standby(`/api/interactions/${pending.eventId}`, { decision: 'allowed-once' }, { ...headers, 'x-qibridge-execution': standbyExecution });
        assert.equal(switched.data.error?.code, 'operation_conflict');
      }
      await waitUntil('one real DSH approved tool execution', async () => (await readFile(marker, 'utf8')).trim() === 'approved-once');
    }
    assert.equal((await old('/api/handoff/drain', { successor: statusBefore.consoleId })).status, 200);
    assert.equal((await old('/api/handoff')).data.reason, 'owns_harness');
    assert.equal((await next('/api/handoff')).data.writes, 'enabled');
    assert.equal((await old(`${path}/rename`, { title: 'blocked after handoff' })).status, 409);
    assert.equal((await next(`${path}/rename`, { title: 'continued by successor' })).status, 200);
    if (model) {
      await waitUntil('DSH receiving its tool result', () => model.results === 1);
      const active = (await next(`${path}/lifecycle`)).data;
      assert.equal(active.lastConfirmed?.state, 'running', JSON.stringify(active));
      model.resume();
      const history = await waitUntil('the successor reading the terminal result', async () => {
        const snapshot = (await next(`${path}/history`)).data;
        return snapshot.records?.some(item => item.event?.type === 'turn/end' && item.event.data?.reason?.kind === 'completed') ? snapshot : null;
      });
      assert.match(JSON.stringify(history), /QIBRIDGE_APPROVAL_FIXTURE_FINISHED/);
      const events = history.records.map(record => record.event).filter(Boolean);
      assert.equal(events.filter(event => event.type === 'turn/start').length, 1);
      assert.equal(events.filter(event => event.type === 'approval/decided' && event.data?.outcome === 'allowed-once').length, 1);
      assert.equal(model.toolCalls, 1);
      assert.equal(model.results, 1);
      assert.deepEqual((await readFile(marker, 'utf8')).trim().split(/\r?\n/), ['approved-once']);
    }
    const execution = (await next('/api/execution')).data;
    const operation = randomUUID();
    const headers = { 'x-qibridge-operation': operation, 'x-qibridge-execution': execution.generation };
    for (let n = 0; n < 2; n++) assert.equal((await next(`${path}/cancel`, {}, headers)).data.receipt?.state, 'confirmed');
    assert.equal((await next(`/api/operations/${operation}`)).data.receipt?.state, 'confirmed');
    const sessions = (await old('/api/sessions')).data.items;
    assert.equal(sessions.find(item => item.sessionId === session)?.projections?.values?.title, 'continued by successor');
    const detached = once(attached, 'exit');
    attached.stdin.end();
    await detached;
    launch(newPort, '--resume-only');
    await waitUntil('successor restart', async () => (await next('/api/bootstrap')).data.managedDshGeneration);
    assert.equal((await next('/api/handoff')).data.writes, 'enabled');
    assert.equal((await next(`/api/operations/${operation}`)).data.receipt?.state, 'confirmed');
    assert.equal((await next(`${path}/cancel`, {}, { ...headers, 'x-qibridge-operation': randomUUID() })).data.error?.code, 'execution_changed');
    console.log(`PASS real isolated DSH, ${predecessor ? 'archived predecessor and current candidate' : 'two Qibridge processes'}: session continuity, write fencing, handoff, and receipt after successor restart.`);
    if (model) console.log('PASS one real turn, one effective approval, one isolated tool side effect, terminal result read by successor.');
    if (other) {
      assert.deepEqual((await other(`${path}/history`)).data.records, otherBaseline.records);
      assert.equal(otherModel.toolCalls + otherModel.results, 0);
      const primaryNames = await rpcNames(primaryAudit);
      assert.equal(primaryNames.filter(name => name === 'session/prompt').length, 1);
      // Multiple delivery clients can delegate an approval with kind 'next'.
      // The authoritative approval/decided event above counts effective decisions.
      assert.ok(primaryNames.includes('$events/result'));
      const standbyNames = await rpcNames(standbyAudit);
      assert.ok(standbyNames.length);
      assert.deepEqual([...new Set(standbyNames)].filter(name => !['session/list', 'session/page'].includes(name)), []);
      console.log('PASS second real DSH with identical session ID: cross-route attempts rejected, zero write RPCs, authoritative history unchanged.');
    }
  }
} finally {
  model?.close();
  for (const child of children.reverse()) {
    if (child.exitCode !== null || child.signalCode) continue;
    const closed = once(child, 'exit');
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 8000);
    try { await closed; } finally { clearTimeout(timer); }
  }
  for (const cleanup of standbyCleanup) await cleanup();
  const handoff = await readFile(env.QIBRIDGE_DSH_HANDOFF_FILE, 'utf8').catch(() => null);
  if (handoff && !JSON.parse(handoff).pid) throw new Error('Missing owned DSH PID in isolated fixture');
}
