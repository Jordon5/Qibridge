import {chromium} from 'playwright-core';
import {createServer} from '../../server/backend.mjs';
import {once} from 'node:events';
import assert from 'node:assert/strict';
const port=18795,followers=new Map(),counts={list:0,childHistory:0,childFollow:0,childClosed:0};
let workerRunning=true,progress=1,delayChild=false,releaseChild;
const childRecord=(seq,type,data)=>({type:'event',event:{seq,type,time:seq,data}});
let workerRecords=[childRecord(1,'turn/start',{turn:1})];
const parentProjections={values:{title:'父会话',subagentCatalog:[{id:'worker',label:'缓存工作者',mode:'continuable'}],inbox:{'next-turn':[],'next-step':[]}}};
const snapshot=id=>id==='worker'?{records:workerRecords,cursor:workerRecords.at(-1).event.seq,hasMore:false,projections:{values:{title:'缓存工作者',subagentCatalog:[],inbox:{'next-turn':[],'next-step':[]}}}}:{records:[],cursor:0,hasMore:false,projections:parentProjections};
const client={
 list:async()=>{counts.list++;return{items:[{sessionId:'parent',running:false,updatedAt:1,projections:parentProjections},{sessionId:'worker',running:workerRunning,updatedAt:progress++,projections:{values:{title:'缓存工作者',subagent:{mode:'continuable'},turnOutline:[{turn:1,seq:1,prompt:'not in main list',response:'not in main list'}]}}}]};},
 history:async id=>{if(id==='worker'){counts.childHistory++;throw Error('child history is forbidden: use the single visit stream snapshot');}return snapshot(id);},
 follow:async(id,emit)=>{if(id==='worker'){counts.childFollow++;if(delayChild)await new Promise(resolve=>{releaseChild=resolve;});}followers.set(id,emit);emit({type:'snapshot',...snapshot(id)});return()=>{if(id==='worker')counts.childClosed++;if(followers.get(id)===emit)followers.delete(id);};},
 interactions:async()=>({pending:[],heartbeatMs:15000}),release:async()=>{},workspaces:async()=>({items:[],pinnedSessionIds:[],archivedSessionIds:[]})
};
const server=createServer({client,publicPort:port}).listen(port,'127.0.0.1');await once(server,'listening');let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
 const page=await browser.newPage({viewport:{width:390,height:844}}),errors=[],requests=[];page.on('pageerror',e=>errors.push(e.message));page.on('request',request=>requests.push(request.url()));
 await page.goto(`http://127.0.0.1:${port}/`);await page.locator('#recent-sessions button').first().waitFor();await page.evaluate(()=>selectSession('parent'));
 assert.equal(await page.evaluate(()=>state.sessions.some(row=>sessionId(row)==='worker')),false);
 for(let i=0;i<4;i++)await page.evaluate(()=>loadSessions(true));
 assert.equal(counts.childHistory,0);assert.equal(counts.childFollow,0);assert.equal(await page.evaluate(()=>state.childAccess.checkpoints.get('worker').updates),1);
 await page.evaluate(()=>openChild('worker'));assert.equal(counts.childFollow,1);assert.equal(counts.childHistory,0);assert.equal(await page.evaluate(()=>state.childAccess.view.snapshots),1);
 const emit=followers.get('worker');assert.ok(emit);
 emit({type:'assistant-stream',frame:{type:'start',revision:1,attemptId:'attempt',turn:1,step:1,startedAfterSeq:1}});
 emit({type:'assistant-stream',frame:{type:'chunk',revision:2,attemptId:'attempt',index:0,chunk:{type:'text-delta',index:0,text:'实时子会话输出'}}});
 await page.locator('#conversation').getByText('实时子会话输出',{exact:true}).waitFor();
 for(let i=0;i<5;i++)await page.evaluate(()=>poll());assert.equal(counts.childHistory,0);assert.equal(counts.childFollow,1);
 await page.evaluate(()=>{const source=state.feed,close=source.close.bind(source);window.workerStreamClosed=false;source.close=()=>{window.workerStreamClosed=true;close();};});
 await page.evaluate(()=>returnToParent());await page.waitForFunction(()=>state.childAccess.view===null&&window.workerStreamClosed);
 assert.equal(counts.childClosed,0,'backend alone retains the upstream during the bounded replay grace');assert.equal(followers.has('worker'),true);
 const cacheCursor=await page.evaluate(()=>state.childAccess.snapshots.get('worker').cursor);
 emit({type:'assistant-stream',frame:{type:'chunk',revision:3,attemptId:'attempt',index:1,chunk:{type:'text-delta',index:0,text:'后台缓冲'}}});
 assert.equal(await page.evaluate(()=>state.childAccess.snapshots.get('worker').cursor),cacheCursor);assert.equal(await page.evaluate(()=>state.records.some(record=>recordText(record).includes('后台缓冲'))),false);
 delayChild=true;const secondVisit=page.evaluate(()=>openChild('worker'));
 await page.locator('#conversation').getByText('实时子会话输出',{exact:true}).waitFor();assert.equal(counts.childHistory,0);
 while(!releaseChild)await new Promise(resolve=>setTimeout(resolve,10));releaseChild();await secondVisit;assert.equal(counts.childFollow,2);assert.equal(counts.childClosed,1,'new explicit visit replaces the previous grace follow');
 const active=followers.get('worker');workerRecords.push(childRecord(2,'turn/end',{turn:1,reason:{kind:'completed'}}));active(workerRecords.at(-1));
 await page.waitForFunction(()=>state.childAccess.checkpoints.get('worker').state==='ended');
 await page.evaluate(()=>returnToParent());workerRunning=false;for(let i=0;i<5;i++)await page.evaluate(()=>loadSessions(true));
 assert.equal(await page.evaluate(()=>state.childAccess.checkpoints.get('worker').updates),2);assert.equal(counts.childFollow,2);assert.equal(counts.childHistory,0);
 await page.evaluate(()=>toggleMessageHub(true));assert.equal(await page.locator('#running-sessions').getByText('缓存工作者',{exact:true}).count(),0);
 assert.equal(requests.filter(url=>url.includes('/worker/history')).length,0);assert.equal(requests.filter(url=>url.includes('/worker/events')).length,2);
 assert.deepEqual(errors,[]);console.log('PASS Child access 390: automatic checkpoints=2; explicit visits=2, child snapshot streams=2, child history=0; realtime chunks, leave cancellation, frozen cache, main-list exclusion, no idle/detail fallback');
 console.log(JSON.stringify({fixture:'synthetic state, real local HTTP and Edge browser',...counts,visits:2,automaticCheckpoints:2,childSnapshotRequests:2}));await page.close();
}finally{releaseChild?.();await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
