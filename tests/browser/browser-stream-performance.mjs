import { artifactPath } from './artifacts.mjs';
import {chromium} from 'playwright-core';
import {createServer} from '../../server/backend.mjs';
import {once} from 'node:events';
import {writeFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const port=18797,label=process.env.PERF_LABEL || 'after';
const server=createServer({publicPort:port,client:{list:async()=>({items:[]}),interactions:async()=>({pending:[],heartbeatMs:15000}),release:async()=>{},workspaces:async()=>({items:[],pinnedSessionIds:[],archivedSessionIds:[]})}}).listen(port,'127.0.0.1');await once(server,'listening');let browser;
try{
 browser=await chromium.launch({headless:true,executablePath:'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'});
 const page=await browser.newPage({viewport:{width:390,height:844}});await page.goto(`http://127.0.0.1:${port}/`);await page.waitForFunction(()=>state.connected);
 await page.evaluate(async()=>{await globalThis.ensureMathFonts?.();});
 const cdp=await page.context().newCDPSession(page);await cdp.send('Emulation.setCPUThrottlingRate',{rate:4});
 const result=await page.evaluate(async()=>{
  const prefix=Array.from({length:80},(_,i)=>`### 段落 ${i+1}\n\n这是已经显示完整的稳定内容 ${i+1}，包含 **加粗文本** 与公式 \\( \\frac{a_${i}+b}{c} \\)。\n\n${i%5===0?'```js\nconst sample = '+i+';\nconsole.log(sample);\n```\n\n':''}`).join('');
  state.records=[{type:'event',event:{seq:1,type:'assistant/message',data:{message:{content:[{type:'text',text:'历史记录保持不变'}]}}}}];state.older=[];state.cursor=1;state.hasMore=false;state.live={turn:1,step:1,attemptId:'bench',blocks:new Map([[0,prefix+'持续输出：']])};renderCurrentHistory();
  const history=document.querySelector('#conversation>.message'),firstCode=document.querySelector('.live-message pre'),firstMath=document.querySelector('.live-message .katex');
  const durations=[],delays=[];
  for(let i=0;i<16;i++){
   await new Promise(resolve=>setTimeout(resolve,20));
   const scheduled=performance.now(),timer=new Promise(resolve=>setTimeout(()=>resolve(performance.now()-scheduled),0));
   state.live.blocks.set(0,prefix+'持续输出：'+Array(i+1).fill('新增片段 ').join(''));
   const start=performance.now();renderLiveHistory();durations.push(performance.now()-start);delays.push(await timer);
  }
  const sorted=[...durations].sort((a,b)=>a-b),median=sorted[Math.floor(sorted.length/2)];
  return{viewport:390,cpuThrottle:4,stableParagraphs:80,samples:durations.length,characters:state.live.blocks.get(0).length,medianRenderMs:+median.toFixed(2),maxRenderMs:+Math.max(...durations).toFixed(2),totalRenderMs:+durations.reduce((a,b)=>a+b,0).toFixed(2),maxTimerDelayMs:+Math.max(...delays).toFixed(2),historicalDomRetained:history===document.querySelector('#conversation>.message'),stableCodeDomRetained:firstCode===document.querySelector('.live-message pre'),stableFormulaDomRetained:firstMath===document.querySelector('.live-message .katex'),finalTailComplete:document.querySelector('.live-message').textContent.includes(Array(16).fill('新增片段 ').join('')),formulaCount:document.querySelectorAll('.live-message .katex').length};
 });
 assert.equal(result.historicalDomRetained,true);assert.equal(result.finalTailComplete,true);assert.equal(result.formulaCount,80);
 if(label==='after'){assert.equal(result.stableCodeDomRetained,true);assert.equal(result.stableFormulaDomRetained,true);}
 const output={label,environment:'synthetic long streamed reply on real local HTTP/Edge390 with 4x CPU throttling; not Android or VPN latency',checkedAt:new Date().toISOString(),...result};await writeFile(await artifactPath(`stream-render-${label}.json`),JSON.stringify(output,null,2)+'\n');console.log(JSON.stringify(output,null,2));await page.close();
}finally{await browser?.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
