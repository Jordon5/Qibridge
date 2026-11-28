import { chromium } from 'playwright-core';
import { createServer } from '../../server/backend.mjs';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const port = 18789;
const messages = [];
const client = {
  list: async () => ({ items: [{sessionId:'test', projections:{values:{title:'测试会话'}},running:false}] }),
  history: async () => ({ records: messages.map((text,i)=>({type:'event',event:{type:'user/message',seq:i+1,data:{content:[{type:'text',text}]}}})), hasMore:false }),
  prompt: async (_id,text) => { messages.push(text); return {accepted:true}; },
  cancel: async () => ({accepted:true})
};
const server = createServer({client, publicPort:port}).listen(port,'127.0.0.1');
await once(server,'listening');
let browser;
try {
  browser = await chromium.launch({headless:true, executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
  for (const viewport of [{width:1280,height:800},{width:390,height:844}]) {
    const page = await browser.newPage({viewport});
    const errors=[]; page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    if (viewport.width < 600) await page.locator('#open-sidebar').click();
    await page.getByRole('button',{name:/测试会话/}).click();
    const text=`测试 ${viewport.width}`;
    await page.locator('#prompt').fill(text);
    await page.locator('#send').click();
    await page.getByText(text,{exact:true}).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),true,'horizontal overflow');
    assert.deepEqual(errors,[]);
    console.log(`PASS ${viewport.width}x${viewport.height}: session, send, display`);
    await page.close();
  }
} finally { await browser?.close(); server.close(); }
