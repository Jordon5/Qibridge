import { artifactPath } from './artifacts.mjs';
// 真实浏览器验证 pi 会话的展示与交互。
// 环境：真实 Edge + 真实 localhost HTTP；DSH 与 pi 均为合成后端，不调用模型。
import { chromium } from 'playwright-core';
import { createServer } from '../../server/backend.mjs';
import { createEngineRouter } from '../../server/engine-router.mjs';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

const port = 18803;
let seq = 0;
const subscribers = new Map();
const piRecords = [];

// 合成的 pi 客户端：事件形状与真实适配器保持一致
const piClient = {
  async list() {
    return { items: [
      { sessionId: 'pi:abc', id: 'pi:abc', title: '检查这个项目', cwd: 'C:\\work', updatedAt: Date.now(), running: false, agentAvailable: true, engine: 'pi' }
    ] };
  },
  async history(id) {
    assert.equal(id, 'abc');
    return { records: piRecords, hasMore: false, cursor: piRecords.length };
  },
  async follow(id, onFrame) {
    assert.equal(id, 'abc');
    subscribers.set(id, onFrame);
    onFrame({ type: 'snapshot', records: piRecords, hasMore: false, cursor: piRecords.length });
    return () => subscribers.delete(id);
  },
  async prompt(id, text) { return { accepted: true, delivery: 'start' }; },
  async cancel() { return { accepted: true }; },
  async rename() { return { accepted: true }; },
  async selectModel() { return {}; },
  async create() { return { sessionId: 'pi:new' }; },
  async models() { return { models: [] }; },
  close() {}
};

// 最小 DSH 桩，保证列表合并路径真实
const dsh = {
  async list() { return { items: [{ sessionId: 'dsh-1', title: 'DSH 会话', updatedAt: Date.now() }] }; },
  async history() { return { records: [], hasMore: false, cursor: 0 }; },
  async follow(id, onFrame) { onFrame({ type: 'snapshot', records: [], hasMore: false, cursor: 0 }); return () => {}; },
  async prompt() { return { accepted: true }; },
  async cancel() { return { accepted: true }; },
  async rename() { return { accepted: true }; },
  async selectModel() { return {}; },
  async create() { return { sessionId: 'dsh-new' }; },
  async models() { return { models: [] }; },
  async page() { return { records: [] }; },
  async interactions() { return { pending: [], heartbeatMs: 15000 }; },
  async release() {},
  async workspaces() { return { items: [], archivedSessionIds: [], pinnedSessionIds: [] }; },
  onLifecycle() { return () => {}; },
  close() {}
};

const client = createEngineRouter({ dsh, pi: piClient });
const server = createServer({ client, publicPort: port, piEnabled: true }).listen(port, '127.0.0.1');
await once(server, 'listening');

const push = (event) => {
  const record = { seq: ++seq, type: 'event', event: { seq, ...event } };
  piRecords.push(record);
  subscribers.get('abc')?.({ type: 'event', event: record.event });
};

const results = [];
let browser;
try {
  browser = await chromium.launch({ headless: true, executablePath: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' });
  for (const width of [1280, 390]) {
    piRecords.length = 0; seq = 0; subscribers.clear();
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    const errors = [];
    page.on('pageerror', (error) => { errors.push(error.message); console.error('PAGEERROR', error.message); });
    await page.goto(`http://127.0.0.1:${port}/`);
    await page.waitForFunction(() => state.connected);

    await page.locator('#engine-picker:not([hidden])').waitFor();
    await page.locator('#choose-dsh').click();
    await page.waitForFunction(() => state.selected === 'dsh-1' && state.feedHealthy);
    assert.equal(await page.locator('#sessions [data-session-id="pi:abc"]').count(), 0);
    const swipeLeft = selector => page.evaluate(target => {
      const chat = document.querySelector(target);
      const touch = clientX => new Touch({ identifier: 1, target: chat, clientX, clientY: 200 });
      chat.dispatchEvent(new TouchEvent('touchstart', { touches: [touch(260)], cancelable: true }));
      chat.dispatchEvent(new TouchEvent('touchmove', { touches: [touch(140)], cancelable: true }));
      chat.dispatchEvent(new TouchEvent('touchend', { changedTouches: [touch(100)] }));
    }, selector);
    await swipeLeft('#conversation');
    await page.locator('#usage-panel:not([hidden])').waitFor();
    assert.equal(await page.evaluate(() => state.engine), 'dsh');
    await swipeLeft('#usage-panel');
    await page.locator('#usage-panel').waitFor({ state: 'hidden' });
    await page.waitForFunction(() => state.selected === 'pi:abc' && state.feedHealthy);
    assert.equal(await page.locator('#sessions [data-session-id="dsh-1"]').count(), 0);

    // 2. 打开 pi 会话，历史正常渲染
    push({ type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '检查这个项目' }] } });
    push({ type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model', provider: 'iottepa-domestic', model: 'deepseek-v4.1-flash' }, content: [{ type: 'text', text: '**结论**：可以接入。' }] } } });
    await page.evaluate(() => selectSession('pi:abc'));
    await page.waitForFunction(() => state.feedHealthy);
    await page.locator('#conversation').getByText('检查这个项目').waitFor();
    // Markdown 必须真的渲染，而不是原文
    assert.equal(await page.locator('#conversation strong').first().textContent(), '结论');
    // 助手消息署名使用 pi 上游模型名
    const modelName = await page.locator('#conversation .message.assistant .message-model, #conversation .message.assistant').first().textContent();
    assert.match(modelName, /deepseek-v4\.1-flash|D·/, 'assistant 消息应有署名');

    // 3. 工具调用与结果能显示
    push({ type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'tool-call', id: 't1', name: 'bash', arguments: '{"command":"ls"}' }] } } });
    push({ type: 'tool/result', data: { message: { content: [{ type: 'text', text: 'file-a\nfile-b' }] } } });
    await page.locator('#conversation').getByText('bash', { exact: false }).first().waitFor();

    // 4. 流式文本：start/chunk 序列必须被接受，不触发断线
    const sendStream = (frame) => page.evaluate(
      ([frame]) => {
        state.feed.dispatchEvent(new MessageEvent('frame', { data: JSON.stringify({ type: 'assistant-stream', frame }) }));
      },
      [frame]
    );
    const beforeLive = await page.evaluate(() => state.view.phase);
    // 注意：快照里的记录带顶级 seq，SSE 追加的记录只有 event.seq；两者都要兼容。
    const replySeq = await page.evaluate(() => {
      const record = [...state.records].reverse().find((item) => item.event?.type === 'assistant/message');
      return record ? (record.seq ?? record.event?.seq) : undefined;
    });
    assert.ok(Number.isInteger(replySeq), '测试前置：必须已有助手回复记录');
    await sendStream({ type: 'start', revision: 1, attemptId: 'a1', turn: 1, step: 1, startedAfterSeq: 0 });
    await sendStream({ type: 'chunk', revision: 2, attemptId: 'a1', index: 0, chunk: { type: 'text-delta', index: 0, text: '正在' } });
    await sendStream({ type: 'chunk', revision: 3, attemptId: 'a1', index: 1, chunk: { type: 'text-delta', index: 0, text: '检查' } });
    await page.waitForFunction(() => state.live && state.live.blocks.get(0) === '正在检查');
    // committed 的 end 必须指向已落库回复记录，且 end 帧本身也要带连续 index
    await sendStream({ type: 'end', revision: 4, attemptId: 'a1', index: 2, outcome: { kind: 'committed', eventType: 'assistant/message', seq: replySeq } });
    assert.equal(await page.evaluate(() => state.view.phase), beforeLive, '流式帧不得把连接打入异常');

    // 5. 不支持的能力在界面上必须给出可读提示，而不是静默
    //    page 是 GET 接口，queue 是 POST；两者都必须明确报 unsupported
    const unsupported = await page.evaluate(async () => {
      const out = [];
      for (const call of [
        () => api.request(`/api/sessions/${encodeURIComponent('pi:abc')}/page?throughSeq=1`, {}),
        () => api.write('pi:abc', 'queue', { itemId: 'x', action: { kind: 'remove' } })
      ]) {
        try { await call(); out.push({ code: 'no-error' }); }
        catch (error) { out.push({ code: error.code, message: error.message }); }
      }
      return out;
    });
    for (const result of unsupported) {
      assert.equal(result.code, 'unsupported');
      assert.match(result.message, /不支持/);
    }

    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
    results.push({ width, enginePicker: true, doubleSwipe: true, engineSessionFiltering: true, historyRendered: true, markdownRendered: true, toolRendered: true, streamAccepted: true, unsupportedReadable: true, noHorizontalOverflow: true });
    await page.close();
  }
  const result = { checkedAt: new Date().toISOString(), environment: 'real Edge + real localhost HTTP; DSH and pi engines are synthetic, no model calls', results };
  await writeFile(await artifactPath('pi-console-browser.json'), JSON.stringify(result, null, 2) + '\n');
  console.log(JSON.stringify(result, null, 2));
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
