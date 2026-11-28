import { artifactPath } from './artifacts.mjs';
import { chromium } from 'playwright-core';
import { createServer } from '../../server/backend.mjs';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const port=18791, followers=new Set();
const markdown = [
 '# Markdown 回复', '', '## 可读的结构', '', '**粗体**、*斜体*、~~删除~~ 和 `inline()`。', '',
 '- 第一项', '  - 子项', '- 第二项', '', '1. 有序一', '2. 有序二', '', '- [x] 已完成', '- [ ] 待处理', '',
 '> 引用说明', '', '```javascript', 'const example = "<img src=x onerror=alert(1)>";', 'const longLine = "'+ 'x'.repeat(600) +'";', '```', '',
 '| 字段 | 内容 | 数值 |', '| :--- | :--- | ---: |', '| 示例 | '+ 'long-table-cell-'.repeat(60) +' | 42 |', '',
 '[安全链接](https://example.com/docs?q=1&b=2)', '', '[危险链接](javascript:alert%281%29) [数据链接](data:text/html,evil) [本地路径](file:///C:/secret) [相对链接](/api/sessions)', '',
 '<script>window.MARKDOWN_XSS=1</script>', '<img src="https://evil.invalid/track" onerror="window.MARKDOWN_XSS=2">', '<svg onload="window.MARKDOWN_XSS=3"></svg>', '',
 '![图片说明](https://evil.invalid/image.png)', '', '---'
].join('\n');
let records=[];
const user={seq:1,type:'event',event:{seq:1,type:'user/message',data:{content:'# 用户输入保持纯文本\n<script>literal</script>'}}};
const assistant=(text,seq=2)=>({seq,type:'event',event:{seq,type:'assistant/message',data:{turn:1,step:1,message:{source:{kind:'model',model:'markdown-model'},content:[{type:'text',text},{type:'reasoning',text:'SECRET_REASONING'},{type:'tool-call',name:'read',arguments:'<script>tool literal</script>'}]}}}});
const projections={values:{title:'Markdown 测试',inbox:{'next-turn':[],'next-step':[]}}};
const snapshot=()=>({records,hasMore:false,cursor:records.at(-1)?.seq||0,projections});
const client={list:async()=>({items:[{sessionId:'markdown',projections}]}),history:async()=>snapshot(),follow:async(_id,emit)=>{followers.add(emit);emit({type:'snapshot',...snapshot()});return()=>followers.delete(emit);},workspaces:async()=>({items:[],pinnedSessionIds:[],archivedSessionIds:[]}),interactions:async()=>({pending:[],heartbeatMs:15000}),release:async()=>{}};
const server=createServer({client,publicPort:port}).listen(port,'127.0.0.1');await once(server,'listening');let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
 for(const viewport of [{width:1280,height:800},{width:390,height:844},{width:320,height:568}]){
  records=[user,assistant(markdown)];const page=await browser.newPage({viewport});const errors=[],remote=[];page.on('pageerror',error=>errors.push(error.message));page.on('request',request=>{if(!request.url().startsWith(`http://127.0.0.1:${port}/`))remote.push(request.url());});
  await page.goto(`http://127.0.0.1:${port}/`);
   await page.evaluate(()=>document.fonts.ready);assert.equal(await page.evaluate(()=>[...document.fonts].some(font=>font.family==='Outfit'&&font.status==='loaded')),true,'bundled Outfit font loads under existing CSP');await page.locator('#recent-sessions button').click();
  const md=page.locator('.assistant .message-markdown').first();await md.locator('h1').waitFor();
  assert.equal(await md.locator('h1').textContent(),'Markdown 回复');assert.equal(await md.locator('h2').count(),1);assert.equal(await md.locator('strong').textContent(),'粗体');assert.equal(await md.locator('em').textContent(),'斜体');assert.equal(await md.locator('del').textContent(),'删除');assert.equal(await md.locator('blockquote').count(),1);assert.ok(await md.locator('ul li').count()>=4);assert.equal(await md.locator('ol li').count(),2);
  assert.equal(await md.locator('table').count(),1);assert.equal(await md.locator('pre code').count(),1);assert.match(await md.locator('pre code').textContent(),/<img src=x onerror=alert\(1\)>/);
  assert.equal(await md.locator('img,svg,script,iframe,input,style').count(),0);assert.equal(await page.evaluate(()=>window.MARKDOWN_XSS),undefined);assert.deepEqual(remote,[],'Markdown must never request model-supplied image URLs');
  assert.match(await md.textContent(),/☑ 已完成/);assert.match(await md.textContent(),/图片说明/);assert.match(await md.textContent(),/<script>window.MARKDOWN_XSS=1<\/script>/);assert.doesNotMatch(await page.locator('#conversation').textContent(),/SECRET_REASONING/);
  const safe=md.getByRole('link',{name:'安全链接'});assert.equal(await safe.getAttribute('href'),'https://example.com/docs?q=1&b=2');assert.equal(await safe.getAttribute('rel'),'noopener noreferrer');assert.equal(await safe.getAttribute('target'),'_blank');
  assert.equal(await page.evaluate(()=>{document.documentElement.setAttribute('data-native-shell','android');try{return assistantText('[网页](https://example.com/)').querySelector('a').getAttribute('target');}finally{document.documentElement.removeAttribute('data-native-shell');}}),'_self','Android user links go through native main-frame navigation policy');

  assert.equal(await md.locator('a[href]').count(),1);assert.equal(await page.locator('.user .message-markdown').count(),0);assert.match(await page.locator('.user .message-text').textContent(),/# 用户输入保持纯文本/);
  await page.evaluate(()=>{window.copied='';Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>window.copied=text}});});await md.getByRole('button',{name:'复制代码'}).click();assert.match(await page.evaluate(()=>window.copied),/const example/);
  await page.evaluate(()=>{navigator.clipboard.writeText=async()=>{throw Error('webview clipboard API unavailable');};document.execCommand=command=>{window.legacyCopied=command==='copy'?document.activeElement.value:'';return command==='copy';};});await md.getByRole('button',{name:'复制代码'}).click();assert.match(await page.evaluate(()=>window.legacyCopied),/const example/);assert.equal(await page.locator('textarea[aria-hidden=true]').count(),0,'legacy clipboard fallback cleans up temporary input');

   const incremental=await page.evaluate(()=>{
    const expected=text=>{const el=document.createElement('div');el.innerHTML=sanitizedMarkdown(text);hydrateAssistantMarkdown(el,'live');return el.innerHTML;};
    const fixtures=[
     ['[late][target]\n\n```js\nretained()\n```\n\nTail','\n\n[target]: https://example.com/resolved'],
     ['Title\n','---\n\n- first\n  - nested\n','- next\n\n> quote\n> continuation'],
     ['| col | value |\n','| --- | --- |\n','| **one** | two |\n'],
     ['```java','script\nconst text = "<script>literal</script>";\n','```\n\n[safe][id]\n\n[id]: javascript:alert%281%29'],
     ['before\n\n```js\nx\n```\n','\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n```js\ny\n```']
    ];
    let comparisons=0,stableCode=false,connectedCode=false,copyRetained=false;
    for(const [fixtureIndex,chunks]of fixtures.entries()){
     let text='',el=null,retained=null,observer=null;
     for(const chunk of chunks){
      text+=chunk;el=assistantText(text,'live',el);
      if(fixtureIndex===0&&retained){copyRetained=retained.querySelector('button').textContent==='retained copy';retained.querySelector('button').textContent='复制';}
      if(el.innerHTML!==expected(text))throw Error('incremental/full Markdown mismatch: '+fixtureIndex);
      comparisons++;
      if(fixtureIndex===0&&!retained){
       document.querySelector('#conversation').append(el);retained=el.querySelector('.markdown-code');
       retained.querySelector('button').textContent='retained copy';
       observer=new MutationObserver(()=>{});observer.observe(el,{childList:true,subtree:true});
      }else if(fixtureIndex===0){
       stableCode=retained===el.querySelector('.markdown-code');
       connectedCode=!observer.takeRecords().some(record=>[...record.removedNodes].some(node=>node===retained||node.contains?.(retained)));
      }
     }
     observer?.disconnect();el.remove();
    }
    const el=assistantText('**safe**','live'),real=DOMPurify.sanitize;
    try{DOMPurify.sanitize=()=>{throw Error('test sanitizer failure');};assistantText('<img src=x onerror=alert(1)>','live',el);}finally{DOMPurify.sanitize=real;}
    return {comparisons,stableCode,connectedCode,copyRetained,failClosed:el.textContent==='<img src=x onerror=alert(1)>'&&!el.querySelector('img')&&!el.classList.contains('message-markdown')};
   });
   assert.equal(incremental.comparisons,13);assert.equal(incremental.stableCode,true);assert.equal(incremental.connectedCode,true);assert.equal(incremental.copyRetained,true);assert.equal(incremental.failClosed,true);

  const geometry=await page.locator('#conversation').evaluate(el=>({page:document.documentElement.scrollWidth<=innerWidth,chat:el.scrollWidth<=el.clientWidth+1,tables:[...el.querySelectorAll('.markdown-table')].every(table=>table.clientWidth<=el.clientWidth),codes:[...el.querySelectorAll('.markdown-code')].every(code=>code.clientWidth<=el.clientWidth)}));assert.ok(Object.values(geometry).every(Boolean),'Markdown stays within chat width');
  await page.locator('.tool-detail summary').click();
  await page.evaluate(()=>{const pre=document.querySelector('.message-markdown pre');pre.scrollLeft=140;window.codeScroll=pre.scrollLeft;document.querySelector('#conversation').scrollTop=0;});
  for(const emit of followers){emit({type:'assistant-stream',frame:{type:'start',attemptId:'markdown-live',revision:1,startedAfterSeq:2,turn:2,step:1}});emit({type:'assistant-stream',frame:{type:'chunk',attemptId:'markdown-live',revision:2,index:0,time:Date.now(),chunk:{type:'text-delta',index:0,text:'### 流式标题\n\n```python\nprint("流式'}}});}
  await page.locator('.live-message h3').waitFor();assert.match(await page.locator('.live-message pre code').textContent(),/print/);assert.equal(await page.locator('.tool-detail').first().getAttribute('open'),'');assert.equal(await page.locator('.message-markdown pre').first().evaluate(el=>el.scrollLeft),await page.evaluate(()=>window.codeScroll));assert.equal(await page.locator('#conversation').evaluate(el=>el.scrollTop),0);
  const finish='代码")\n```\n\n**完成**';for(const emit of followers)emit({type:'assistant-stream',frame:{type:'chunk',attemptId:'markdown-live',revision:3,index:1,time:Date.now(),chunk:{type:'text-delta',index:0,text:finish}}});await page.locator('.live-message strong').waitFor();
  const committed=assistant('### 流式标题\n\n```python\nprint("流式代码")\n```\n\n**完成**',3);committed.event.data.turn=2;records.push(committed);for(const emit of followers){emit(committed);emit({type:'assistant-stream',frame:{type:'end',attemptId:'markdown-live',revision:4,index:2,outcome:{kind:'committed',seq:3}}});}
  await page.locator('.live-message').waitFor({state:'detached'});assert.equal(await page.getByRole('heading',{name:'流式标题'}).count(),1);assert.equal(await page.locator('.assistant .message-markdown').count(),2);
  const identity=await page.evaluate(()=>{
    const sources=[{kind:'user'},{kind:'agent-message',senderSessionId:'relay-sender'},{kind:'team-message',senderId:'team-sender',senderName:'审查智能体 <safe>'},{kind:'tool-jobs'},{kind:'runtime-context'},{kind:'subagent-settled',senderSessionId:'relay-sender'},{kind:'future-plugin'}];
    renderHistory(sources.map((source,index)=>({type:'event',seq:100+index,event:{type:'user/message',data:{source,content:'**消息正文**'}}})),false);
    const rows=[...document.querySelectorAll('#conversation>.message')].map(row=>({heading:row.querySelector('.message-heading').textContent,avatar:row.querySelector('.avatar').textContent,markdown:!!row.querySelector('.message-markdown'),user:row.classList.contains('user')}));
    renderHistory(state.records,false);return rows;
  });
  assert.deepEqual(identity.map(row=>row.heading),['你','智能体 · relay-sender','智能体 · 审查智能体 <safe>','后台任务','运行环境','智能体状态通知','系统上下文']);assert.deepEqual(identity.map(row=>row.avatar),['你','A','A','·','·','·','·']);assert.equal(identity.filter(row=>row.user).length,1);assert.deepEqual(identity.map(row=>row.markdown),[false,true,true,false,false,false,false]);
  await page.screenshot({path:await artifactPath(`browser-markdown-${viewport.width}.png`),fullPage:true});assert.deepEqual(errors,[]);console.log(`PASS Markdown ${viewport.width}: formatting, XSS/URL/image safety, copy, mobile bounds, streaming settlement and reading position`);await page.close();
 }
}finally{await browser?.close();server.close();}
