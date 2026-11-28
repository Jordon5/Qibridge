import { artifactPath } from './artifacts.mjs';
import { chromium } from 'playwright-core';
import { createServer } from '../../server/backend.mjs';
import { once } from 'node:events';
import assert from 'node:assert/strict';
const port=18792, followers=new Set();
const inline=String.raw`行内 $E=mc^2$ 与 \(\frac{a_1+b_2}{\sqrt{x}}\) 应与文字对齐。`;
const display=[String.raw`$$\int_0^\infty e^{-x^2}\,dx=\frac{\sqrt{\pi}}{2}$$`,String.raw`\[\begin{pmatrix}1&2\\3&4\end{pmatrix}\]`,String.raw`$$\begin{aligned}a&=b+c\\&=\frac{1}{2}\sum_{i=1}^{n}i\end{aligned}$$`,String.raw`$$\underbrace{a+b+c+${'x+'.repeat(90)}z}_{\text{long formula}}$$`];
const source=['# 本地数学公式',inline,...display, '金额 $5 和 $10，美元价格保持原文。',String.raw`转义 \$x\$ 不作公式。`, '`$code$`','```latex',String.raw`\[\frac{1}{2}\]`,'```'].join('\n\n');
const assistant=(text,seq=1)=>({seq,type:'event',event:{seq,type:'assistant/message',data:{turn:seq,step:1,message:{source:{kind:'model',model:'math'},content:[{type:'text',text}]}}}});
let records=[assistant(source)];const projections={values:{title:'数学公式测试',inbox:{'next-turn':[],'next-step':[]}}};
const snapshot=()=>({records,hasMore:false,cursor:records.at(-1)?.seq||0,projections});
const client={list:async()=>({items:[{sessionId:'math',projections}]}),history:async()=>snapshot(),follow:async(_id,emit)=>{followers.add(emit);emit({type:'snapshot',...snapshot()});return()=>followers.delete(emit);},workspaces:async()=>({items:[],pinnedSessionIds:[],archivedSessionIds:[]}),interactions:async()=>({pending:[],heartbeatMs:15000}),release:async()=>{}};
const server=createServer({client,publicPort:port}).listen(port,'127.0.0.1');await once(server,'listening');let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
 for(const viewport of [{width:1280,height:800},{width:390,height:844},{width:320,height:568}]){
  records=[assistant(source)];const page=await browser.newPage({viewport,hasTouch:viewport.width<600,isMobile:viewport.width<600});const errors=[],requests=[];
  page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(!r.url().startsWith(`http://127.0.0.1:${port}/`))requests.push(r.url());});
  await page.addInitScript(()=>{window.cspViolations=[];document.addEventListener('securitypolicyviolation',e=>window.cspViolations.push(e.violatedDirective+':'+e.blockedURI));});
  await page.goto(`http://127.0.0.1:${port}/`);await page.locator('#recent-sessions button').click();
  await page.locator('.markdown-math-block').first().waitFor();await page.evaluate(async()=>{await ensureMathFonts();await document.fonts.ready;});
  assert.equal(await page.locator('.markdown-math-inline').count(),2);assert.equal(await page.locator('.markdown-math-block').count(),4);
  assert.equal(await page.locator('.katex').count(),6);assert.equal(await page.locator('.katex-mathml math').count(),6);assert.equal(await page.locator('.math-fallback').count(),0);
  assert.match(await page.locator('.message-markdown').textContent(),/金额 \$5 和 \$10/);assert.match(await page.locator('.message-markdown pre code').textContent(),/\\\[\\frac/);
  assert.equal(await page.locator('.message-markdown code .katex').count(),0);
  const layout=await page.evaluate(()=>({page:document.documentElement.scrollWidth<=innerWidth,chat:document.querySelector('#conversation').scrollWidth<=document.querySelector('#conversation').clientWidth+1,scrollable:[...document.querySelectorAll('.markdown-math-block')].some(e=>e.scrollWidth>e.clientWidth),font:[...document.fonts].some(f=>f.family==='KaTeX_Main'&&f.status==='loaded'),height:document.querySelector('.katex .frac-line')?.getBoundingClientRect().height||0}));
  assert.equal(layout.page,true);assert.equal(layout.chat,true);assert.equal(layout.font,true);assert.ok(layout.height>0,'fraction line layout uses CSSOM under CSP');if(viewport.width<600)assert.equal(layout.scrollable,true);
  if(viewport.width<600){
   const long=page.locator('.markdown-math-block').last();await long.scrollIntoViewIfNeeded();const box=await long.boundingBox(),touch=await page.context().newCDPSession(page),x=box.x+box.width*.75,y=box.y+box.height*.5;
   await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});
   for(let i=1;i<=6;i++)await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x-i*12,y}]});
   await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
   await page.waitForFunction(()=>[...document.querySelectorAll('.markdown-math-block')].at(-1).scrollLeft>0);
   assert.equal(await page.locator('.side-swipe-panel').count(),0,'formula horizontal scroll does not drag drawers');
   await page.waitForFunction(()=>{const e=[...document.querySelectorAll('.markdown-math-block')].at(-1),n=performance.now();if(window.mathScrollPosition!==e.scrollLeft){window.mathScrollPosition=e.scrollLeft;window.mathScrollStableAt=n;return false;}return n-window.mathScrollStableAt>180;});

  }
  assert.deepEqual(await page.evaluate(()=>cspViolations),[],'no CSP relaxation or style/font violations');assert.deepEqual(requests,[],'math never contacts external resources');
  await page.evaluate(()=>{window.copied='';Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async s=>window.copied=s}});});
  await page.getByRole('button',{name:'复制公式 LaTeX'}).first().click();assert.equal(await page.evaluate(()=>copied),display[0].slice(2,-2));
  const extra=await page.evaluate(()=>{
   const output={};
   for(const [key,text]of Object.entries({invalid:'$$\\notARealCommand{x}$$',unclosed:'\\[\\frac{1}{2}',danger:'$$\\href{javascript:alert(1)}{X}$$\n\n$$\\includegraphics{https://evil.invalid/a.png}$$',html:'$$\\text{<img src=x onerror=alert(1)>}$$',inlineWide:'$'+('x+'.repeat(200))+'z$'})){
    const node=assistantText(text);document.querySelector('#conversation').append(node);output[key]={fallback:!!node.querySelector('.math-fallback'),text:node.textContent,active:node.querySelectorAll('a[href],img,script,iframe').length};if(key==='inlineWide')output[key].overflow=node.scrollWidth>node.clientWidth+1;node.remove();
   }
   const real=katex.renderToString;let calls=0;katex.renderToString=(...args)=>{calls++;return real(...args);};try{assistantText('$$fresh_{123}=1$$');assistantText('$$fresh_{123}=1$$ trailing');}finally{katex.renderToString=real;}output.calls=calls;return output;
  });
  assert.equal(extra.invalid.fallback,true);assert.match(extra.unclosed.text,/^\\\[/);assert.equal(extra.danger.active,0);assert.equal(extra.html.active,0);assert.equal(extra.inlineWide.overflow,false);assert.equal(extra.calls,1,'complete formulas reused across growing replies');
   const reuse=await page.evaluate(()=>{
    const expected=text=>{const el=document.createElement('div');el.innerHTML=sanitizedMarkdown(text);hydrateAssistantMarkdown(el,'live');return el.innerHTML;};
    let text='prefix\n\n'+Array.from({length:125},(_,i)=>`$$budget_{${i}}=1$$`).join('\n\n');
    let el=assistantText(text,'live');
    if(el.innerHTML!==expected(text))throw Error('initial per-message math mismatch');
    const initial={rendered:el.querySelectorAll('.katex').length,fallback:el.querySelectorAll('.math-fallback').length};
    const first=el.querySelector('.markdown-math-block');
    text=text.replace('prefix','$added$');assistantText(text,'live',el);
    if(el.innerHTML!==expected(text))throw Error('shifted per-message math mismatch');
    const shifted={rendered:el.querySelectorAll('.katex').length,fallback:el.querySelectorAll('.math-fallback').length,replaced:el.querySelector('.markdown-math-block')!==first,firstKey:el.querySelector('.markdown-math-block').dataset.scrollKey};
    const retained=el.querySelector('.markdown-math-block');assistantText(text+'\n\nTail','live',el);
    if(el.innerHTML!==expected(text+'\n\nTail'))throw Error('appended capped math mismatch');
    const stable=retained===el.querySelector('.markdown-math-block');
    text='$$\\notARealCommand{x}$$\n\n'+Array.from({length:121},(_,i)=>`$$invalidBudget_{${i}}=1$$`).join('\n\n');
    assistantText(text,'live',el);
    if(el.innerHTML!==expected(text))throw Error('failed formula must count toward global budget');
    const failed={rendered:el.querySelectorAll('.katex').length,fallback:el.querySelectorAll('.math-fallback').length};
    let growing=null;
    for(const source of ['before\n\n\\[\\frac{1}{','before\n\n\\[\\frac{1}{2}\\]','before\n\n\\[\\frac{1}{2}\\]\n\n$$x$$']){
     growing=assistantText(source,'live',growing);if(growing.innerHTML!==expected(source))throw Error('unfinished incremental math mismatch');
    }
    const keys=[...growing.querySelectorAll('[data-scroll-key]')].map(part=>part.dataset.scrollKey);
    return {initial,shifted,stable,failed,uniqueKeys:new Set(keys).size===keys.length};
   });
   assert.deepEqual(reuse.initial,{rendered:120,fallback:5});assert.deepEqual(reuse.shifted,{rendered:120,fallback:6,replaced:true,firstKey:'live:math:1'});assert.equal(reuse.stable,true);assert.deepEqual(reuse.failed,{rendered:119,fallback:3});assert.equal(reuse.uniqueKeys,true);

  await page.evaluate(()=>{window.retainedHistory=document.querySelector('#conversation>.message');const blocks=document.querySelectorAll('.markdown-math-block');blocks[blocks.length-1].scrollLeft=90;window.formulaScroll=blocks[blocks.length-1].scrollLeft;document.querySelector('#conversation').scrollTop=0;});
  const prefix=String.raw`流式推导：

$$\frac{1}{`;
  for(const emit of followers){emit({type:'assistant-stream',frame:{type:'start',attemptId:'math-live',revision:1,startedAfterSeq:1,turn:2,step:1}});emit({type:'assistant-stream',frame:{type:'chunk',attemptId:'math-live',revision:2,index:0,time:Date.now(),chunk:{type:'text-delta',index:0,text:prefix}}});}
  await page.waitForFunction(()=>document.querySelector('.live-message')?.textContent.includes('frac'));
  assert.equal(await page.locator('.live-message .katex').count(),0,'unfinished formula remains literal');assert.match(await page.locator('.live-message').textContent(),/\$\$\\frac/);
  for(const emit of followers)emit({type:'assistant-stream',frame:{type:'chunk',attemptId:'math-live',revision:3,index:1,time:Date.now(),chunk:{type:'text-delta',index:0,text:'2}$$'}}});
  await page.locator('.live-message .katex').waitFor();
  assert.equal(await page.evaluate(()=>retainedHistory===document.querySelector('#conversation>.message')),true);
  assert.equal(await page.evaluate(()=>document.querySelectorAll('.markdown-math-block')[3].scrollLeft),await page.evaluate(()=>formulaScroll));
  const committed=assistant(prefix+'2}$$',2);records.push(committed);for(const emit of followers){emit(committed);emit({type:'assistant-stream',frame:{type:'end',attemptId:'math-live',revision:4,index:2,outcome:{kind:'committed',seq:2}}});}
  await page.locator('.live-message').waitFor({state:'detached'});assert.equal(await page.locator('.katex').count(),7);
  assert.deepEqual(errors,[]);assert.deepEqual(await page.evaluate(()=>cspViolations),[]);assert.deepEqual(requests,[]);
  await page.screenshot({path:await artifactPath(`browser-math-${viewport.width}.png`),fullPage:true});console.log(`PASS Math ${viewport.width}: delimiters, fractions, matrices, aligned, local fonts/CSP, safe fallback, cache, copying, mobile bounds, streaming settlement`);await page.close();
 }
}finally{await browser?.close();server.close();}
