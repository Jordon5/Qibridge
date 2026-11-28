import { artifactPath } from './artifacts.mjs';
import {chromium} from 'playwright-core';
import {createServer} from '../../server/backend.mjs';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const port=18794,followers=new Map();let epoch=0;
const event=(seq,type,reason)=>({type:'event',event:{seq,type,time:seq,data:{turn:1,...(reason?{reason:{kind:reason}}:{})}}});
const records=new Map([['done',[event(1,'turn/start'),event(2,'turn/end','completed')]],['failed',[event(1,'turn/start'),event(2,'turn/end','error')]]]);
const rows=[{sessionId:'running',title:'正在执行',running:true,updatedAt:4},{sessionId:'done',title:'正常完成',running:false,updatedAt:3},{sessionId:'failed',title:'异常会话',running:false,updatedAt:2},{sessionId:'idle',title:'未运行空会话',running:false,updatedAt:1}];
const snapshot=id=>({records:records.get(id)||[],cursor:records.get(id)?.at(-1)?.event.seq||0,hasMore:false,projections:{values:{title:rows.find(row=>row.sessionId===id)?.title,inbox:{'next-turn':[],'next-step':[]}}}});
const client={list:async()=>({items:rows}),history:async id=>snapshot(id),follow:async(id,emit)=>{followers.set(id,emit);emit({type:'snapshot',...snapshot(id)});return()=>followers.delete(id);},workspaces:async()=>({items:[],pinnedSessionIds:[],archivedSessionIds:[]}),interactions:async()=>({pending:[],heartbeatMs:15000}),release:async()=>{}};
const server=createServer({client,publicPort:port}).listen(port,'127.0.0.1');await once(server,'listening');let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
 for(const viewport of [{width:1280,height:800},{width:390,height:844},{width:320,height:568}]){
  const base=++epoch*10;records.set('failed',[event(base+1,'turn/start'),event(base+2,'turn/end','error')]);
  const page=await browser.newPage({viewport});const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/`);await page.locator('#recent-sessions button').first().waitFor();
  await page.evaluate(async()=>{await selectSession('done');await selectSession('failed');});
  await page.locator('#message-hub-toggle').click();
  await page.locator('.running-session[data-state=error]').waitFor();
  assert.equal(await page.locator('#running-sessions>.running-session').count(),3);
  assert.equal(await page.locator('.session-state-ended').textContent(),'已结束');assert.equal(await page.locator('.session-state-error').textContent(),'异常');
  const colors=await page.evaluate(()=>Object.fromEntries(['running','error','ended'].map(state=>{const badge=document.querySelector('.session-state-'+state);return[state,{color:getComputedStyle(badge).color,dot:getComputedStyle(badge.querySelector('.session-state-dot')).backgroundColor,aria:badge.getAttribute('aria-label')}]})));
  assert.equal(colors.error.color,'rgb(188, 69, 84)');assert.equal(colors.ended.color,'rgb(37, 132, 91)');assert.equal(colors.error.dot,colors.error.color);assert.equal(colors.ended.aria,'状态：已结束');
  const emit=followers.get('failed');assert.ok(emit);const first=event(base+3,'turn/start');records.get('failed').push(first);emit(first);
  await page.waitForFunction(()=>[...document.querySelectorAll('.running-session')].some(row=>row.textContent.includes('异常会话')&&row.dataset.state==='running'));
  const error=event(base+4,'turn/end','interrupted');records.get('failed').push(error);emit(error);
  await page.waitForFunction(()=>[...document.querySelectorAll('.running-session')].some(row=>row.textContent.includes('异常会话')&&row.dataset.state==='error'));
  const start=event(base+5,'turn/start'),end=event(base+6,'turn/end','completed');records.get('failed').push(start,end);emit(start);emit(end);
  await page.waitForFunction(()=>document.querySelectorAll('.session-state-ended').length===2);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  await page.screenshot({path:await artifactPath(`browser-activity-${viewport.width}.png`),fullPage:true});
  await page.locator('.running-session').filter({hasText:'正常完成'}).click();await page.waitForFunction(()=>state.selected==='done'&&!state.messageHub.open);
  assert.deepEqual(errors,[]);console.log(`PASS Activity ${viewport.width}: red/green lamps, explicit outcomes, idle exclusion, realtime lifecycle, navigation, bounds`);await page.close();
 }
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
