import { artifactPath } from './artifacts.mjs';
import { chromium } from 'playwright-core';
import { createServer } from '../../server/backend.mjs';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const port = 18790;
const decisions = [];
const messages = [];
const followers = new Set();
const workspaceRows=[{workspaceId:'workspace-test',path:'C:\\test',title:'测试工作区',sessionIds:['test','running-test'],createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'}];const workspaceWrites=[];workspaceRows.push({workspaceId:'workspace-other',path:'C:\\second-project',title:'另一个项目',sessionIds:['session-other'],createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'});
let archivedSessionIds=[],pinnedSessionIds=[];const organizeWrites=[];const childWrites=[];const fileReads=[];
let jobCancels=0;const jobStreams=new Set();const planAnswers=[];
const planQuestion=()=>({callId:'question-plan-group',state:'open',questions:[{id:'plan-review',header:'Plan review',question:'Approve this plan and leave plan mode?',detail:'# 浏览器计划验证\n\n1. 检查手机布局\n2. 执行验证',options:[{label:'Approve',description:'Leave plan mode'},{label:'Keep planning',description:'Revise the plan'}],intent:{kind:'plan-review',approve:'Approve',callId:'tool-exit-plan-id'}}]});
const jobRow=()=>({id:'job-browser',kind:'test',label:'浏览器后台任务',owner:'test',status:'running',startedAt:Date.now(),output:{total:16,earliest:0}});
const records = () => [{type:'event',event:{type:'assistant/message',seq:0,time:0,data:{message:{content:[{type:'text',text:'先检查一下。'},{type:'tool-call',name:'first-tool',arguments:'{}'}]}}}},{type:'event',event:{type:'tool/call',seq:1,time:1,data:{callId:'call-test',name:'read',arguments:'{"path":"example.txt"}'}}},...messages.map((text,i)=>({type:'event',event:{type:'user/message',seq:i+2,time:i+2,data:{content:[{type:'text',text}]}}}))];
let pending = [{eventId:'approval-test',agentId:'test',event:'approval/request',request:{toolName:'pwsh',reason:'验证工作区文件操作',displayReason:'验证工作区文件操作'}}];
const projections = {values:{sessionStats:{turns:7},tokenUsage:{uncachedInputTokens:200,cacheReadTokens:700,cacheWriteTokens:100,outputTokens:300},contextPressure:{pressureTokens:1500,contextWindow:10000},title:'测试会话',inbox:{'next-turn':[], 'next-step':[]},userQuestions:{active:[],settled:[]},subagentCatalog:[{id:'child-unlisted',createdAt:1,mode:'continuable',label:'测试子代理'}]}};
const sessionSnapshot=id=>id==='child-unlisted'?{records:[{type:'event',event:{type:'assistant/message',seq:1,time:1,data:{message:{content:[{type:'text',text:'子会话内容验证'}]}}}}],hasMore:false,cursor:1,projections:{values:{title:'测试子代理',subagentCatalog:[],inbox:{'next-turn':[],'next-step':[]},userQuestions:{active:[],settled:[]}}}}:{records:records(),hasMore:false,cursor:messages.length+1,projections};
const client = {
  list: async () => ({items:[{sessionId:'test',projections,running:false,updatedAt:100},{sessionId:'session-other',title:'其他项目会话',running:false,updatedAt:200},{sessionId:'running-test',title:'后台运行会话',running:true,updatedAt:150},{sessionId:'older-test',title:'旧会话',running:false,updatedAt:10}]}),
  history: async id => sessionSnapshot(id),
  follow: async (_id,onFrame) => { followers.add(onFrame); onFrame({type:'snapshot',...sessionSnapshot(_id)}); return ()=>followers.delete(onFrame); },
  prompt: async (_id,text,_mode,...extra) => {assert.ok(!extra.length || extra.every(value=>!value || Array.isArray(value)&&!value.length),'text only upstream');messages.push(text);for(const emit of followers)emit(records().at(-1));return {accepted:true};},
  cancel:async()=>({accepted:true}),
  interactions: async () => ({pending,heartbeatMs:15000}),
  decide: async (id,decision) => {decisions.push({id,decision});pending=[];return {accepted:true};},
  release: async()=>{}, models:async()=>({groups:[{id:'test-provider',name:'测试提供商',models:[{id:'test-model',name:'测试模型',reasoning:{efforts:[{id:'low',name:'低'},{id:'high',name:'高'}],defaultEffort:'low'}}]}]}),permissions:async()=>({options:[]}),
  jobs:async(_id,emit)=>{jobStreams.add(emit);emit({type:'rows',jobs:[jobRow()]});return()=>jobStreams.delete(emit);},
  jobOutput:async(_id,_jobId,emit)=>{emit({type:'opened',job:jobRow(),from:0});emit({type:'output',chunks:[{at:0,text:'任务输出 <safe>',channel:'stdout'}],next:19});return()=>{};},
  killJob:async()=>{jobCancels++;for(const emit of jobStreams)emit({type:'rows',jobs:[{...jobRow(),status:'killed',detail:'人工停止'}]});return{outcome:'requested'};},
  answerQuestions:async(_sessionId,callId,answer)=>{planAnswers.push({callId,answer});return true;},
  taskBoard:async()=>({schemaVersion:2,revision:4,scheduler:{timeZone:'Asia/Shanghai'},power:{platform:'win32',phase:'idle',enabled:false,runningSessions:0,armedSchedules:0,sessionStateKnown:true},tasks:[{id:'task-browser',title:'浏览器任务验证',description:'任务说明 <safe>',prompt:'检查执行结果',status:'done',createdAt:1,updatedAt:2,schedule:{enabled:false,mode:'once',at:1795000000000,runCount:1,endedReason:'fired'},executions:[{id:'exec-browser',sessionId:'child-unlisted',startedAt:1,endedAt:2,result:'succeeded',summary:{text:'执行结果 <script>literal</script>',seq:1}}]},{id:'task-archived',title:'已归档任务验证',description:'',prompt:'',status:'backlog',archivedAt:1,executions:[],createdAt:1,updatedAt:1}]}),
  directory:async(_id,path)=>({path,entries:path===''?[{name:'src',type:'directory'},{name:'binary.bin',type:'file',size:10}]:[{name:'app.js',type:'file',size:2000}],truncated:false}),
  file:async(id,path,offset)=>{fileReads.push([id,path,offset]);if(path==='binary.bin')throw Object.assign(new Error('该文件不是可预览的 UTF-8 文本。'),{status:400,code:'workspace-file/not-text'});return{absolutePath:'C:\\test\\'+path,version:offset===1?'v1':'v2',bytes:2000,offset,text:offset===1?'代码预览 <script>literal</script>':'后续代码版本已更新',lines:offset===1?200:1,eof:offset!==1};},
  promptChild:async(parent,child,text,delivery)=>{childWrites.push(['prompt',parent,child,text,delivery]);return{messageId:'child-message-'+childWrites.length};},
  interruptChild:async(parent,child)=>{childWrites.push(['interrupt',parent,child]);return{accepted:true};},
  organizeSession:async(id,action)=>{organizeWrites.push([id,action]);if(action==='pin'){pinnedSessionIds=[id,...pinnedSessionIds.filter(x=>x!==id)];return{pinnedSessionIds};}if(action==='unpin'){pinnedSessionIds=pinnedSessionIds.filter(x=>x!==id);return{pinnedSessionIds};}if(action==='archive'){archivedSessionIds=[...new Set([...archivedSessionIds,id])];return{archivedSessionIds};}archivedSessionIds=archivedSessionIds.filter(x=>x!==id);return{archivedSessionIds};},
  createWorkspace:async request=>{workspaceWrites.push(['create',request]);const old=workspaceRows.find(row=>row.path===request.path);if(old)return{workspace:old,created:false};const workspace={workspaceId:'w-'+workspaceRows.length,path:request.path,title:'新工作区',sessionIds:[],createdAt:'2026-01-01T00:00:00.000Z',updatedAt:'2026-01-01T00:00:00.000Z'};workspaceRows.push(workspace);return{workspace,created:true};},
  renameWorkspace:async request=>{workspaceWrites.push(['rename',request]);const workspace=workspaceRows.find(row=>row.workspaceId===request.workspaceId);workspace.title=request.title;return{workspace};},
  commands:async()=>[{name:'status',description:'显示当前状态'}],executeCommand:async()=>({commandId:'command-test',result:{kind:'success',text:'命令测试成功'}}),
  workspaces:async()=>({items:workspaceRows,archivedSessionIds,pinnedSessionIds}),agentPresets:async()=>({presets:[{id:'default',name:'默认代理',isDefault:true}]}),selectModel:async(_id,value)=>({selected:value}),
};
const server=createServer({client,publicPort:port}).listen(port,'127.0.0.1'); await once(server,'listening');
let browser;
try {
 browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
 for(const viewport of [{width:1280,height:800},{width:390,height:844}]) {
  projections.values.plan={active:true,pending:false};projections.values.userQuestions.active=[planQuestion()];
  pending=[{eventId:'approval-test',agentId:'test',event:'approval/request',request:{toolName:'pwsh',reason:'验证工作区文件操作'}}];
  const page=await browser.newPage({viewport,hasTouch:viewport.width<600,isMobile:viewport.width<600}); const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/`);
   await page.evaluate(()=>document.fonts.ready);assert.equal(await page.evaluate(()=>[...document.fonts].some(font=>font.family==='Outfit'&&font.status==='loaded')),true,'bundled Outfit font loads under existing CSP');
   await page.waitForFunction(()=>document.querySelectorAll('#recent-sessions .recent-session').length===3);
   assert.equal(await page.locator('#recent-sessions .recent-session').count(),3);
    const alignment=await page.evaluate(()=>{const rows=[...document.querySelectorAll('#sessions .session')];return rows.map(row=>{const title=row.querySelector('.session-name'),meta=row.querySelector('.session-meta'),a=title.getBoundingClientRect(),b=meta.getBoundingClientRect(),r=row.getBoundingClientRect();return{columns:getComputedStyle(row).gridTemplateColumns,titleLeft:a.left,metaLeft:b.left,metaRight:b.right,rowRight:r.right,align:getComputedStyle(meta).textAlign,overflow:row.scrollWidth>row.clientWidth};});});
    assert.ok(alignment.length>0);for(const row of alignment){assert.equal(row.align,'right');assert.ok(row.metaLeft>row.titleLeft);assert.ok(row.metaRight<=row.rowRight);assert.equal(row.overflow,false);}

    const conditional=await page.evaluate(async()=>{const first=await api.sessions();const original=window.fetch;let status=null,conditionalHeader=null;window.fetch=async(...args)=>{const response=await original(...args);if(String(args[0]).includes('/api/sessions?summary=1')){status=response.status;conditionalHeader=args[1]?.headers?.['If-None-Match'];}return response;};try{const second=await api.sessions();return{same:first===second,status,conditionalHeader,detailLeak:second.items.some(row=>row.projections?.values?.turnOutline!==undefined)};}finally{window.fetch=original;}});
    assert.equal(conditional.status,304,'real browser receives no-body unchanged summary');assert.equal(conditional.same,true);assert.ok(conditional.conditionalHeader);assert.equal(conditional.detailLeak,false);

   assert.equal(await page.locator('#recent-sessions').getByText('旧会话',{exact:true}).count(),0);
   assert.match(await page.locator('#recent-sessions').textContent(),/测试工作区/);
   await page.screenshot({path:await artifactPath(`browser-recent-${viewport.width}.png`),fullPage:true});
   for(const small of [{width:320,height:480},{width:390,height:480},{width:844,height:390},{width:390,height:360}]){
    await page.setViewportSize(small);
    await page.locator('#recent-sessions .recent-session-title').first().evaluate(el=>el.textContent='很长的会话名称'.repeat(30));
    await page.locator('#recent-sessions .recent-session-workspace').first().evaluate(el=>el.textContent='C:/very-long-workspace-directory/'.repeat(30));
    const fit=await page.locator('#conversation').evaluate(el=>{
      const r=el.getBoundingClientRect(),cards=[...el.querySelectorAll('.recent-session')].map(card=>card.getBoundingClientRect());
      return {width:el.clientWidth,scrollWidth:el.scrollWidth,chat:r.toJSON(),cards:cards.map(card=>card.toJSON()),pageFits:document.documentElement.scrollWidth<=innerWidth};
    });
    assert.ok(fit.scrollWidth<=fit.width+1&&fit.pageFits,`recent shortcuts have no horizontal overflow at ${small.width}x${small.height}`);
    assert.ok(fit.cards.every(card=>card.left>=fit.chat.left-1&&card.right<=fit.chat.right+1),'cards fit available chat width with long labels');
    await page.locator('#conversation').evaluate(el=>el.scrollTop=0);
    const topCard=await page.locator('#recent-sessions .recent-session').first().boundingBox();
    assert.ok(topCard.y>=fit.chat.y-1,'short chat never clips the first shortcut above its scroll origin');
    await page.locator('#recent-sessions .recent-session').last().scrollIntoViewIfNeeded();
    const last=await page.locator('#recent-sessions .recent-session').last().boundingBox();
    assert.ok(last.y>=fit.chat.y-1&&last.y+last.height<=fit.chat.bottom+1,'last shortcut stays reachable inside chat scroll area');
   }
   await page.setViewportSize(viewport);await page.reload();
   await page.waitForFunction(()=>document.querySelectorAll('#recent-sessions .recent-session').length===3);

  if(viewport.width<600)await page.locator('#open-sidebar').click();
   await page.locator('.session-workspace-heading').filter({hasText:'测试工作区'}).waitFor();
   await page.locator('.session-workspace-heading').filter({hasText:'另一个项目'}).waitFor();
   assert.match(await page.locator('.session-workspace-heading').filter({hasText:'测试工作区'}).textContent(),/C:\\test/);
   assert.equal(await page.locator('#connection-settings').isVisible(),false,'browser does not expose native settings');
   await page.evaluate(()=>document.documentElement.setAttribute('data-native-shell','android'));
   await page.locator('#connection-settings').waitFor({state:'visible'});
   const settingsRect=await page.locator('#connection-settings').boundingBox(),sidebarRect=await page.locator('#sidebar').boundingBox();
   assert.ok(settingsRect.height>=44,'settings touch target');
   assert.ok(settingsRect.x+settingsRect.width<=sidebarRect.x+sidebarRect.width,'settings inside sidebar');
   assert.ok(settingsRect.y>sidebarRect.y+sidebarRect.height-100,'settings at bottom of session list');
   assert.equal(await page.locator('#connection-settings').getAttribute('href'),'/__app/connection-settings');
  if(viewport.width<600)await page.locator('#close-sidebar').click();
   await page.locator('#recent-sessions').getByRole('button',{name:/测试会话/}).click();
  assert.equal(await page.locator('#message-hub-panel').isVisible(),false,'activity drawer starts folded');
   await page.locator('#approval-dot').waitFor({state:'visible'});
   const pull=await page.locator('#message-hub-toggle').boundingBox();
   await page.mouse.move(pull.x+pull.width/2,pull.y+pull.height/2);await page.mouse.down();await page.mouse.move(pull.x+pull.width/2,pull.y+pull.height/2+100,{steps:10});await page.mouse.up();
   assert.equal(await page.locator('#message-hub-toggle').getAttribute('aria-expanded'),'true','pull down opens notification shade');
   const push=await page.locator('#message-hub-close').boundingBox();
   await page.mouse.move(push.x+push.width/2,push.y+push.height/2);await page.mouse.down();await page.mouse.move(push.x+push.width/2,push.y+push.height/2-100,{steps:10});await page.mouse.up();
   assert.equal(await page.locator('#message-hub-panel').isVisible(),false,'push up closes notification shade');

   await page.locator('#message-hub-toggle').click();
   await page.locator('#message-hub-pages').evaluate(el=>el.scrollTo({left:el.clientWidth,behavior:'instant'}));
   await page.waitForFunction(()=>document.querySelector('#message-hub-pages').dataset.page==='1');
   assert.equal(await page.locator('#running-count').textContent(),'1');
   await page.locator('#message-hub-pages').evaluate(el=>el.scrollTo({left:0,behavior:'instant'}));
   await page.waitForFunction(()=>document.querySelector('#message-hub-pages').dataset.page==='0');
   await page.locator('#running-sessions').getByText('后台运行会话',{exact:true}).waitFor();
   await page.locator('#message-hub-pages').evaluate(el=>el.scrollTo({left:el.clientWidth,behavior:'instant'}));
   await page.waitForFunction(()=>document.querySelector('#message-hub-pages').dataset.page==='1');
   await page.screenshot({path:await artifactPath(`browser-activity-${viewport.width}.png`),fullPage:true});

   await page.locator('#interactions').waitFor({state:'visible'});
   await page.locator('#conversation > .tool-detail').nth(1).waitFor();
   const toolWidths=await page.locator('#conversation > .tool-detail').evaluateAll(cards=>cards.slice(0,2).map(card=>({width:card.getBoundingClientRect().width,left:card.getBoundingClientRect().left})));
   assert.ok(Math.abs(toolWidths[0].width-toolWidths[1].width)<1,'first and later tool cards share width');
   assert.ok(Math.abs(toolWidths[0].left-toolWidths[1].left)<1,'first and later tool cards align');
   assert.equal(await page.locator('#conversation .message-body .tool-detail').count(),0,'no tool card nested in text');
   await page.locator('#conversation > .tool-detail').first().evaluate(el=>el.open=true);
   const expandedWidths=await page.locator('#conversation > .tool-detail').evaluateAll(cards=>cards.slice(0,2).map(card=>card.getBoundingClientRect().width));
   assert.ok(Math.abs(expandedWidths[0]-expandedWidths[1])<1,'expanding first tool preserves matching width');
  assert.equal(decisions.length,viewport.width===1280?0:1,'approval must wait for human click');
  await page.locator('#interactions').getByRole('button',{name:/拒绝/}).click();
  await page.waitForFunction(()=>document.querySelector('#interactions').hidden);
  await page.locator('.question-detail').filter({hasText:'# 浏览器计划验证'}).waitFor();
   assert.equal(planAnswers.length,viewport.width===1280?0:1,'plan review must wait for explicit choice');
   const review=page.locator('#questions');
   const reviewChoice=viewport.width===1280?'Approve':'Keep planning';
   await review.getByRole('radio',{name:new RegExp('^'+reviewChoice)}).check();
   await review.getByRole('button',{name:'提交回答'}).click();
   await review.getByText('回答已提交。',{exact:true}).waitFor();
   assert.equal(planAnswers.at(-1).callId,'question-plan-group','answer uses question group rather than tool call id');
   assert.deepEqual(planAnswers.at(-1).answer.answers[0].selected,[reviewChoice]);
   await page.locator('#message-hub-toggle').click();
   projections.values.userQuestions.active=[];
   const touch=await page.context().newCDPSession(page);
   async function swipeChat(dx){const box=await page.locator('#conversation').boundingBox(),x=box.x+box.width/2,y=box.y+Math.min(box.height-15,box.height*.7);await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});for(let step=1;step<=5;step++){
 const fraction=[.15,.6,.3,.8,1][step-1];
 await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+dx*fraction,y}]});
 if(step>=2 && viewport.width<600){const moving=await page.evaluate(kind=>{const p=document.querySelector(kind==='sidebar'?'#sidebar':'#usage-panel'),r=p.getBoundingClientRect();return{transform:getComputedStyle(p).transform,left:r.left,right:r.right,width:r.width,preview:p.classList.contains('side-swipe-panel'),open:kind==='sidebar'?p.classList.contains('open'):p.getAttribute('aria-modal')==='true'}},dx>0?'sidebar':'usage');assert.equal(moving.preview,true,'panel follows before touchEnd');assert.notEqual(moving.transform,'none');assert.ok(Math.abs((dx>0?moving.right:viewport.width-moving.left)-Math.abs(dx*fraction))<3,'panel displacement matches finger including reversal');if(dx>0)assert.ok(moving.right>0&&moving.right<moving.width);else assert.ok(moving.left>viewport.width-moving.width&&moving.left<viewport.width);}
 }await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
   async function dragClose(id,dx){
    await page.waitForFunction(selector=>!document.querySelector(selector).classList.contains('side-swipe-panel'),id);
    const surface=id==='#sidebar'?'#sidebar .brand':'#usage-panel .usage-heading',box=await page.locator(surface).boundingBox();
    const x=box.x+box.width*.5,y=box.y+box.height*.5;
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
    for(const distance of [20,70,35,120]){await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+Math.sign(dx)*distance,y}]});
     const offset=await page.locator(id).evaluate(p=>new DOMMatrixReadOnly(getComputedStyle(p).transform).m41);
     assert.ok(Math.abs(offset-Math.sign(dx)*distance)<3,`closing ${id} distance=${distance} offset=${offset}`);}
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    if(id==='#sidebar')await page.waitForFunction(()=>!document.querySelector('#sidebar').classList.contains('open'));else await page.locator(id).waitFor({state:'hidden'});
   }
   await swipeChat(-70);await page.locator('#usage-panel').waitFor({state:'visible'});
   assert.match(await page.locator('#usage-metrics').textContent(),/70.0%/);assert.match(await page.locator('#usage-metrics').textContent(),/1,300/);
    assert.equal(await page.locator('#usage-heading').textContent(),'仪表盘');
    assert.equal(await page.locator('.dashboard-gauge').count(),2);
    await page.waitForFunction(()=>!document.querySelector('#usage-panel').classList.contains('side-swipe-panel'));
    for(const width of [viewport.width,320]){
     await page.setViewportSize({width,height:844});
     const bounds=await page.locator('#usage-panel').evaluate(p=>{const r=p.getBoundingClientRect(),s=getComputedStyle(p);return{left:r.left,right:r.right,top:r.top,bottom:r.bottom,radius:parseFloat(s.borderTopRightRadius),scroll:p.scrollWidth,client:p.clientWidth,columns:getComputedStyle(document.querySelector('#usage-metrics')).gridTemplateColumns}});
     assert.equal(bounds.radius,0,'dashboard edge-attached frame');assert.equal(bounds.right,width,'dashboard flush right');assert.equal(bounds.top,0,'dashboard flush top');assert.equal(bounds.bottom,844,'dashboard full height');assert.ok(bounds.left>=0&&bounds.right<=width&&bounds.top>=0&&bounds.bottom<=844,'dashboard viewport bounds');assert.ok(bounds.scroll<=bounds.client,'dashboard no horizontal overflow');
    }
    await page.setViewportSize(viewport);
    await page.screenshot({path:await artifactPath(`browser-dashboard-${viewport.width}.png`),fullPage:true});

   if(viewport.width<600)await dragClose('#usage-panel',120);else await page.locator('#close-usage').click();
    if(viewport.width<600){await swipeChat(70);await page.waitForFunction(()=>document.querySelector('#sidebar').classList.contains('open'));await dragClose('#sidebar',-120);}


   const text=`浏览器验证 ${viewport.width}`;await page.locator('#prompt').fill(text);await page.locator('#send').click();await page.getByText(text,{exact:true}).waitFor();
  assert.ok(followers.size > 0, 'browser must open persistent session feed');
  for (const emit of followers) {
    emit({type:'assistant-stream',frame:{type:'start',attemptId:'live-test',revision:1,startedAfterSeq:messages.length+1,turn:1,step:1}});
    emit({type:'assistant-stream',frame:{type:'chunk',attemptId:'live-test',revision:2,index:0,time:Date.now(),chunk:{type:'text-delta',index:0,text:'实时输出 '}}});
    emit({type:'assistant-stream',frame:{type:'chunk',attemptId:'live-test',revision:3,index:1,time:Date.now(),chunk:{type:'reasoning-delta',index:1,text:'PRIVATE_REASONING_SENTINEL'}}});
    emit({type:'assistant-stream',frame:{type:'chunk',attemptId:'live-test',revision:4,index:2,time:Date.now(),chunk:{type:'text-delta',index:0,text:'验证成功'}}});
  }
  await page.getByText('实时输出 验证成功',{exact:true}).waitFor();
   await page.evaluate(()=>{window.retainedHistoryRow=document.querySelector('#conversation .message:not(.live-message)');window.retainedLiveRow=document.querySelector('.live-message');});
   for(const emit of followers)emit({type:'assistant-stream',frame:{type:'chunk',attemptId:'live-test',revision:5,index:3,time:Date.now(),chunk:{type:'text-delta',index:0,text:' · 局部更新'}}});
   await page.getByText('实时输出 验证成功 · 局部更新',{exact:true}).waitFor();
   assert.equal(await page.evaluate(()=>window.retainedHistoryRow===document.querySelector('#conversation .message:not(.live-message)')),true,'token update retains historical DOM');
   assert.equal(await page.evaluate(()=>window.retainedLiveRow===document.querySelector('.live-message')),true,'token update retains live row');

  assert.equal(await page.getByText('PRIVATE_REASONING_SENTINEL',{exact:false}).count(),0,'reasoning must not render');
   assert.equal(await page.locator('input[type=file]').count(),0,'no attachment upload input');
   await page.waitForFunction(()=>/^\d+ ms$/.test(document.querySelector('#status-text').textContent));
   assert.match(await page.locator('#status-text').getAttribute('title'),/console|控制台|往返/);
  await page.locator('#session-summary').click();
  await page.locator('#session-info:modal').waitFor();
  assert.equal(await page.locator('#session-dialog[open]').count(), 0);
  await page.locator('#model-select').selectOption('0');
  await page.locator('#reasoning-select').selectOption('high');
  await page.locator('#save-session-settings').click();
  await page.locator('#session-info').waitFor({state:'hidden'});
  await page.locator('#tools-fab').click(); await page.locator('#open-commands').click();
  await page.locator('#command-list button').first().click();
  await page.locator('#execute-command').click();
  await page.locator('#command-result').filter({hasText:'命令测试成功'}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'command dialog horizontal overflow');
  await page.locator('#cancel-commands').click();
  await page.locator('#prompt').fill('父会话保留草稿');
  await page.locator('#tools-fab').click(); await page.locator('#children-toggle').click();
  await page.locator('#children-list .child-session').first().click();
  await page.getByText('子会话内容验证',{exact:true}).waitFor();
  await page.locator('#prompt').fill('子会话保留草稿');
  await page.locator('#tools-fab').click(); await page.locator('#parent-session').click();
  await page.waitForFunction(()=>document.querySelector('#prompt').value==='父会话保留草稿');
  await page.locator('#tools-fab').click(); await page.locator('#children-toggle').click();
  await page.locator('#children-list .child-session').first().click();
  await page.waitForFunction(()=>document.querySelector('#prompt').value==='子会话保留草稿');
  await page.locator('#tools-fab').click(); await page.locator('#parent-session').click();
  await page.waitForFunction(()=>document.querySelector('#prompt').value==='父会话保留草稿');
  await page.locator('#prompt').fill('');
  if(viewport.width<600)await page.locator('#open-sidebar').click();
  await page.locator('#open-workspaces').click();
  const writesBefore=workspaceWrites.length;
  const path='C:\\browser-project-'+viewport.width;
  await page.locator('#workspace-path').fill(path);
  await page.locator('#register-workspace').click();
  const workspaceRow=page.locator('#workspace-list .workspace-row').filter({hasText:path});
  await workspaceRow.waitFor();
  await workspaceRow.locator('input').fill('浏览器项目 '+viewport.width);
  await workspaceRow.getByRole('button',{name:'保存名称'}).click();
  await page.waitForFunction(()=>document.querySelector('#workspace-list').textContent.includes('浏览器项目 '+innerWidth));
  assert.equal(workspaceWrites.length,writesBefore+2);
  await workspaceRow.getByRole('button',{name:'在此新建会话'}).click();
  await page.locator('#session-dialog').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#workspace-select').value!=='');
  const selectedWorkspace=await page.locator('#workspace-select').inputValue();
  assert.equal(selectedWorkspace,workspaceRows.find(row=>row.path===path).workspaceId);
  await page.locator('#cancel-dialog').click();
  await page.locator('#tools-fab').click(); await page.locator('#open-files').click();
  await page.locator('#files-list').getByRole('button',{name:/src/}).click();
  await page.locator('#files-list').getByRole('button',{name:/app.js/}).click();
  await page.locator('#files-text').filter({hasText:'代码预览 <script>literal</script>'}).waitFor();
  assert.equal(await page.locator('#files-text script').count(),0,'file content is inert text');
  await page.locator('#files-next').click();
  await page.locator('#files-text').filter({hasText:'后续代码版本已更新'}).waitFor();
  await page.locator('#files-version-warning').waitFor({state:'visible'});
  assert.deepEqual(fileReads.at(-1),['test','src/app.js',201]);
  await page.locator('#files-root').click();
  await page.locator('#files-list').getByRole('button',{name:/binary.bin/}).click();
  await page.locator('#files-status').filter({hasText:'不是可预览的 UTF-8 文本'}).waitFor();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'file dialog horizontal overflow');
  await page.locator('#close-files').click();
  const killsBefore=jobCancels;
  await page.locator('#tools-fab').click(); await page.locator('#open-jobs').click();
  await page.locator('#jobs-list .job-row').first().click();
  await page.locator('#job-output').filter({hasText:'任务输出 <safe>'}).waitFor();
  assert.equal(jobCancels,killsBefore,'opening jobs never cancels');
  await page.locator('#prepare-job-stop').click();
  assert.equal(jobCancels,killsBefore,'stop confirmation must wait');
  await page.locator('#confirm-job-stop').click();
  await page.waitForFunction(()=>document.querySelector('#jobs-list').textContent.includes('已停止')||document.querySelector('#jobs-list').textContent.includes('killed')).catch(async error=>{console.log(JSON.stringify({jobCancels,jobs:await page.locator('#jobs-list').textContent(),status:await page.locator('#job-stop-status').textContent(),errors}));throw error;});
  assert.equal(jobCancels,killsBefore+1);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'jobs dialog horizontal overflow');
  await page.locator('#close-jobs').click();
  const organizedBefore=organizeWrites.length;
  await page.locator('#tools-fab').click(); await page.locator('#organize-session').click();
  await page.locator('#pin-session').click();
  await page.waitForFunction(()=>document.querySelector('#pin-session').textContent.includes('取消置顶'));
  assert.equal(organizeWrites.length,organizedBefore+1);
  await page.locator('#pin-session').click();
  await page.waitForFunction(()=>document.querySelector('#pin-session').textContent.includes('置顶')&&!document.querySelector('#pin-session').textContent.includes('取消'));
  await page.locator('#archive-session').click();
  assert.equal(organizeWrites.length,organizedBefore+2,'archive preparation never writes');
  await page.locator('#confirm-archive-session').click();
  await page.locator('#restore-session').waitFor({state:'visible'});
  assert.equal(organizeWrites.length,organizedBefore+3);
  await page.locator('#cancel-organization').click();
  if(viewport.width<600)await page.locator('#open-sidebar').click();
  await page.locator('#archived-sessions').click();
  await page.locator('#sessions').getByRole('button',{name:/测试会话/}).waitFor();
  await page.locator('#sessions').getByRole('button',{name:/测试会话/}).click();
  await page.locator('#tools-fab').click(); await page.locator('#organize-session').click();
  await page.locator('#restore-session').click();
  await page.locator('#archive-session').waitFor({state:'visible'});
  await page.locator('#cancel-organization').click();
  assert.equal(organizeWrites.length,organizedBefore+4);
  if(viewport.width<600)await page.locator('#open-sidebar').click();
  await page.locator('#normal-sessions').click();
  await page.locator('#sessions').getByRole('button',{name:/测试会话/}).click();
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'horizontal overflow');
   await page.locator('#prompt').fill('阅读定位验证\n'+'正文\n'.repeat(35));await page.locator('#send').click();
   await page.waitForFunction(()=>document.querySelector('#conversation').scrollHeight>document.querySelector('#conversation').clientHeight+100);
   await page.locator('#conversation').evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'));});
   await page.locator('#jump-latest').waitFor({state:'visible'});
   await page.locator('#prompt').fill('新消息不打断旧记录阅读 '+viewport.width);await page.locator('#send').click();
   await page.getByText('新消息不打断旧记录阅读 '+viewport.width,{exact:true}).waitFor({state:'attached'});
   assert.ok(await page.locator('#conversation').evaluate(el=>el.scrollTop<20),'new messages preserve reading position');
   await page.locator('#jump-latest').click();
   await page.waitForFunction(()=>{const el=document.querySelector('#conversation');return el.scrollHeight-el.scrollTop-el.clientHeight<100;});
   await page.locator('#jump-latest').waitFor({state:'hidden'});
   if(viewport.width<600)await page.locator('#open-sidebar').click();
   await page.locator('#open-task-board').click();
   await page.locator('#task-board-list .task-board-row').filter({hasText:'浏览器任务验证'}).waitFor();
   assert.equal(await page.locator('#task-board-list .task-board-row').count(),1,'archived task hidden by default');
   await page.locator('#task-board-include-archived').check();
   assert.equal(await page.locator('#task-board-list .task-board-row').count(),2);
   await page.locator('#task-board-status-filter').selectOption('done');
   await page.locator('#task-board-query').fill('任务验证');
   assert.equal(await page.locator('#task-board-list .task-board-row').count(),1);
   await page.locator('#task-board-list .task-board-row').first().click();
   await page.locator('#task-board-detail').filter({hasText:'执行结果 <script>literal</script>'}).waitFor();
   assert.equal(await page.locator('#task-board-detail script').count(),0);
   assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'task board horizontal overflow');
   await page.locator('#task-board-detail .task-board-open-session').click();
   await page.getByText('子会话内容验证',{exact:true}).waitFor();
   await page.locator('#task-board-dialog').waitFor({state:'hidden'});
   assert.equal(await page.locator('.composer-area #session-summary').count(),0,'model moved out of composer');
   assert.equal(await page.locator('.connection #session-summary').count(),1,'model under latency');
   assert.equal(await page.locator('#session-summary > span').count(), 3, 'summary has three value lines');
   assert.equal(await page.locator('#session-tools-panel').isVisible(),false);
   const fab=await page.locator('#tools-fab').boundingBox();
   await page.mouse.move(fab.x+24,fab.y+24);await page.mouse.down();await page.mouse.move(28,180,{steps:12});await page.mouse.up();
   assert.equal(await page.locator('#session-tools-panel').isVisible(),false,'drag does not open tools');
   const moved=await page.locator('#tools-fab').boundingBox();assert.ok(moved.x<fab.x-20,'fab can move');
   await page.locator('#tools-fab').click();
   await page.waitForFunction(()=>typeof window.gsap?.fromTo==='function');
   await page.waitForTimeout(260);
   const toolGeometry=await page.locator('#session-tools-panel button:visible').evaluateAll(buttons=>buttons.map(button=>{const r=button.getBoundingClientRect();return {width:r.width,height:r.height,wide:button.classList.contains('tools-wide'),margin:getComputedStyle(button).marginLeft};}));
   const regular=toolGeometry.filter(item=>!item.wide);
   assert.ok(regular.length>4);assert.ok(regular.every(item=>Math.abs(item.width-regular[0].width)<1&&Math.abs(item.height-52)<1&&item.margin==='0px'),'tool buttons uniformly fill equal cells');
   assert.ok(toolGeometry.filter(item=>item.wide).length<=1,'no irregular gaps');
   const panel=await page.locator('#session-tools-panel').boundingBox();assert.ok(panel.x>=0&&panel.x+panel.width<=viewport.width&&panel.y>=0&&panel.y+panel.height<=viewport.height,'panel fits viewport after drag');
   await page.screenshot({path:await artifactPath(`browser-tools-${viewport.width}.png`),fullPage:true});
   await page.keyboard.press('Escape');
   await page.locator('#session-tools-panel').waitFor({state:'hidden'});
   const originalViewport={...viewport};
   await page.setViewportSize({width:viewport.width,height:Math.min(viewport.height,480)});
   await page.locator('#prompt').fill('多行输入测试\n'.repeat(12));
   await page.waitForFunction(()=>{const fab=document.querySelector('#tools-fab').getBoundingClientRect(),composer=document.querySelector('#composer').getBoundingClientRect();return fab.bottom<=composer.top-11&&fab.top>=0;});
   const keyboardFab=await page.locator('#tools-fab').boundingBox(),keyboardComposer=await page.locator('#composer').boundingBox();
   assert.ok(keyboardFab.y+keyboardFab.height<=keyboardComposer.y-11,'fab avoids composer after viewport shrink and multiline input');
   await page.locator('#tools-fab').click();
   await page.waitForTimeout(220);
   const keyboardPanel=await page.locator('#session-tools-panel').boundingBox();
   assert.ok(keyboardPanel.y+keyboardPanel.height<=keyboardComposer.y-11,'tools panel also avoids composer');
   await page.keyboard.press('Escape');
   await page.locator('#prompt').fill('');await page.setViewportSize(originalViewport);
   await page.waitForFunction(()=>document.querySelector('#tools-fab').getBoundingClientRect().bottom<=document.querySelector('#composer').getBoundingClientRect().top-11);
   await page.locator('#prompt').fill('重连时保留这条草稿');
   const beforeReconnect=await page.locator('#session-title').textContent();
   await page.evaluate(()=>{window.retainedConversation=document.querySelector('#conversation');document.documentElement.setAttribute('data-native-shell','android');window.dispatchEvent(new CustomEvent('dsh-tunnel-state',{detail:{online:false,retrying:true}}));});
   assert.equal(await page.locator('#notice').isVisible(),false,'native recovery has no takeover banner');
   assert.equal(await page.locator('#prompt').inputValue(),'重连时保留这条草稿');
   assert.equal(await page.locator('#send').isDisabled(),true,'offline writes paused');
   assert.equal(await page.locator('#status-text').textContent(),'后台重连中…');
    await page.locator('#tools-fab').click();
    await page.locator('#refresh-page').click();
    assert.match(await page.locator('#feedback').textContent(),/连接恢复后会刷新当前会话/);
    assert.equal(await page.evaluate(()=>window.retainedConversation===document.querySelector('#conversation')),true,'refresh during reconnect keeps the current document');
   await page.evaluate(()=>window.dispatchEvent(new CustomEvent('dsh-tunnel-state',{detail:{online:true,retrying:false}})));
   await page.waitForFunction(()=>!document.querySelector('#prompt').disabled);
   assert.equal(await page.locator('#session-title').textContent(),beforeReconnect);
   assert.equal(await page.locator('#prompt').inputValue(),'重连时保留这条草稿');
   assert.equal(await page.evaluate(()=>window.retainedConversation===document.querySelector('#conversation')),true,'same page survives native recovery');
   await page.locator('#prompt').fill('');
   assert.deepEqual(errors,[]);
  await page.screenshot({path:await artifactPath(`browser-workspace-${viewport.width}.png`),fullPage:true});
  console.log(`PASS ${viewport.width}: session, tool details, reject approval, send, no overflow`);await page.close();
 }
 assert.equal(decisions.length,2); assert.ok(decisions.every(x=>x.decision==='rejected'));
}finally{await browser?.close();server.close();}
