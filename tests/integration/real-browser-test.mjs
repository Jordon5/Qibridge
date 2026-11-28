// Only run with a disposable, isolated DSH instance. Creates a session and sends a prompt.
import { chromium } from 'playwright-core';
import { createServer, createDshClient } from '../../server/backend.mjs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const base = process.env.DSH_TEST_URL, token = process.env.DSH_TEST_TOKEN;
if (process.env.DSH_TEST_ISOLATED !== '1' || !base || !token) throw new Error('Disposable DSH configuration required');
const url = new URL('/connect', base); url.searchParams.set('token', token); url.searchParams.set('interactions', 'none');
const auth = await fetch(url, {redirect:'manual'});
if (auth.status !== 302) throw new Error(`Authentication failed (${auth.status})`);
const cookie = auth.headers.get('set-cookie')?.split(';')[0];
const rpcId = randomUUID();
const result = await (await fetch(new URL('/api/session/create',base), { method:'POST', headers:{'content-type':'application/json',cookie}, body:JSON.stringify({type:'client-request',rpcId,method:'session/create',payload:{args:{request:{}}}}) })).json();
if (!result.result?.ok) throw new Error('Test session creation failed');
const id = result.result.value.sessionId;
const client = createDshClient({baseUrl:base,token});
const port=18789;
const server = createServer({client,publicPort:port}).listen(port,'127.0.0.1');
await once(server,'listening');
let browser;
try {
 browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
 for(const viewport of [{width:1280,height:800},{width:390,height:844}]) {
  const page=await browser.newPage({viewport}); const errors=[]; page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/`);
  await page.waitForFunction(() => document.querySelectorAll('#sessions .session').length > 0);
  if(viewport.width<600) await page.locator('#open-sidebar').click();
  // Verify the isolated session is available through the real API before selecting its row.
  const all=await client.list(); const index=all.items.findIndex(item=>item.sessionId===id); assert.ok(index>=0);
  await page.locator('#sessions .session').nth(index).click();
  const text=`隔离浏览器测试 ${viewport.width}`;
  await page.locator('#prompt').fill(text); await page.locator('#send').click();
  await page.getByText(text,{exact:true}).waitFor({timeout:15000});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
  assert.deepEqual(errors,[]);
  console.log(`PASS real DSH ${viewport.width}x${viewport.height}: list, history, submit and render`);
  await page.close();
 }
} finally { await browser?.close(); client.close(); server.close(); }
