import { artifactPath } from './artifacts.mjs';
import {chromium} from 'playwright-core';
import {createServer} from '../../server/backend.mjs';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
const port=18801,subscribers=new Map();let records=[],seq=0;
const client={list:async()=>({items:[{sessionId:'root',title:'当前会话状态',running:true},{sessionId:'other',title:'另一会话',running:false}]}),follow:async(id,emit)=>{subscribers.set(id,emit);emit({type:'snapshot',records:id==='root'?records:[],cursor:id==='root'?seq:0,hasMore:false,projections:{values:{inbox:{'next-turn':[],'next-step':[]}}}});return()=>{if(subscribers.get(id)===emit)subscribers.delete(id);};},interactions:async()=>({pending:[],heartbeatMs:15000}),release:async()=>{},workspaces:async()=>({items:[],archivedSessionIds:[],pinnedSessionIds:[]})};
const server=createServer({client,publicPort:port}).listen(port,'127.0.0.1');await once(server,'listening');let browser;const results=[];
const event=(type,data)=>{const frame={type:'event',event:{seq:++seq,type,data}};records.push(frame);subscribers.get('root')?.(frame);};
try{
 browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
 for(const width of [1280,390,320]){
  records=[];seq=0;const page=await browser.newPage({viewport:{width,height:844}}),errors=[];page.on('pageerror',error=>{errors.push(error.message);console.error('PAGEERROR',error.message);});
  await page.goto(`http://127.0.0.1:${port}/`);await page.waitForFunction(()=>state.connected);await page.evaluate(()=>selectSession('root'));
  event('turn/start',{turn:1});await page.waitForFunction(()=>document.getElementById('chat-run-state').textContent==='运行中');
  event('turn/end',{turn:1,reason:{kind:'error',error:{message:'上游请求失败 <img src=x onerror=alert(1)>'}}});await page.locator('#chat-run-state').getByText('异常',{exact:true}).waitFor();await page.locator('#chat-outcome').getByText(/上游请求失败/).waitFor();assert.equal(await page.locator('#chat-outcome img').count(),0);assert.equal(await page.locator('.turn-outcome-error').count(),1);
  const color=await page.locator('#chat-run-state').evaluate(el=>getComputedStyle(el).color);assert.equal(color,'rgb(178, 47, 70)');
  event('turn/start',{turn:2});await page.waitForFunction(()=>document.getElementById('chat-outcome').hidden);assert.equal(await page.locator('.turn-outcome-error').count(),1);
  await page.evaluate(()=>state.feed.dispatchEvent(new Event('error')));await page.locator('#chat-stream-state').getByText('正在恢复连接',{exact:true}).waitFor();assert.equal(await page.locator('#chat-run-state').textContent(),'运行中');await page.waitForFunction(()=>state.view.phase==='live');
  event('turn/end',{turn:2,reason:{kind:'aborted'}});await page.locator('#chat-run-state').getByText('已停止',{exact:true}).waitFor();
  event('turn/start',{turn:3});event('turn/end',{turn:3,reason:{kind:'max-tokens'}});await page.locator('#chat-outcome-reason').getByText('本轮达到输出长度上限。',{exact:true}).waitFor();
  event('turn/start',{turn:4});event('turn/end',{turn:4,reason:{kind:'completed'}});await page.locator('#chat-run-state').getByText('已结束',{exact:true}).waitFor();assert.equal(await page.locator('#chat-outcome').isVisible(),false);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);assert.deepEqual(errors,[]);
  await page.evaluate(()=>selectSession('other'));assert.equal(await page.locator('#chat-outcome').isVisible(),false);assert.notEqual(await page.locator('#chat-run-state').textContent(),'异常');
  results.push({width,errorBadgeAndReason:true,safeText:true,historyPreserved:true,newTurnClearsBanner:true,transportNotExecutionError:true,stoppedDistinct:true,maxTokensExplained:true,completedDistinct:true,noHorizontalOverflow:true});await page.close();
 }
 const result={checkedAt:new Date().toISOString(),environment:'synthetic turn events, real localhost HTTP + headless Edge',results};await writeFile(await artifactPath('chat-status-browser.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result,null,2));
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
