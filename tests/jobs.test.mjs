import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once,EventEmitter} from 'node:events';
import {createServer,createDshClient} from '../server/backend.mjs';
test('job streams preserve frames, fence session IDs, close on terminal and guard stops',async()=>{
 const calls=[];let cancelled=0;
 const client={jobs:async(id,emit)=>{calls.push(['jobs',id]);emit({type:'rows',jobs:[]});return()=>cancelled++;},jobOutput:async(id,jobId,emit)=>{calls.push(['output',id,jobId]);emit({type:'opened',job:{id:jobId,status:'completed'},from:0});emit({type:'output',chunks:[{at:0,text:'<script>safe text</script>',channel:'stdout'}],next:26});emit({type:'status',job:{id:jobId,status:'completed'}});emit({type:'end'});return()=>cancelled++;},killJob:async(...args)=>{calls.push(['kill',...args]);return {outcome:'requested'};}};
 const server=createServer({client,publicPort:18793,csrfToken:'csrf'}).listen(18793,'127.0.0.1');await once(server,'listening');const base='http://127.0.0.1:18793';
 try{
  const abort=new AbortController();const list=await fetch(base+'/api/sessions/s/jobs/events',{signal:abort.signal});const reader=list.body.getReader();const chunk=await reader.read();assert.match(new TextDecoder().decode(chunk.value),/"rows"/);abort.abort();await reader.cancel().catch(()=>{});
  const output=await (await fetch(base+'/api/sessions/s/jobs/job-1/events')).text();assert.match(output,/"opened"/);assert.match(output,/"output"/);assert.match(output,/"status"/);assert.match(output,/"end"/);assert.match(output,/<script>safe text<\/script>/);
  const post=(headers={},body={})=>fetch(base+'/api/sessions/s/jobs/job-1/kill',{method:'POST',headers:{origin:base,'content-type':'application/json','x-csrf-token':'csrf',...headers},body:JSON.stringify(body)});
  assert.equal((await post({'x-csrf-token':'bad'})).status,403);assert.equal((await post({origin:'https://evil.test'})).status,403);assert.equal((await post({}, {auto:true})).status,400);
  assert.deepEqual(await (await post()).json(),{outcome:'requested'});assert.deepEqual(calls,[['jobs','s'],['output','s','job-1'],['kill','s','job-1']]);
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}assert.ok(cancelled>=1);
});
test('job RPC streams use installed schemas and normal completion cleans subscriptions',async()=>{
 let socket;const sent=[];const frames=[];
 class WS extends EventEmitter{constructor(){super();socket=this;this.readyState=1;queueMicrotask(()=>this.emit('open'));}send(raw){const value=JSON.parse(raw);sent.push(value);if(value.type==='open'&&value.endpoint==='job/follow')queueMicrotask(()=>{this.emit('message',JSON.stringify({type:'item',streamId:value.streamId,value:{type:'opened',job:{id:'job-1'},from:0}}));this.emit('message',JSON.stringify({type:'end',streamId:value.streamId}));});}close(){this.readyState=3;this.emit('close');}}
 const client=createDshClient({baseUrl:'http://127.0.0.1:3080',token:'test',WebSocketImpl:WS,fetchImpl:async(url,opts)=>{if(String(url).includes('/connect'))return new Response(null,{status:302,headers:{'set-cookie':'peer=test'}});const req=JSON.parse(opts.body);sent.push(req);return Response.json({type:'server-response',rpcId:req.rpcId,result:{ok:true,value:{outcome:'already-finished'}}});}});
 try{
  const stop=await client.jobOutput('s','job-1',frame=>frames.push(frame),()=>assert.fail('normal end is not failure'));await new Promise(r=>setImmediate(r));stop();assert.deepEqual(frames.map(frame=>frame.type),['opened','end']);
  const open=sent.find(x=>x.endpoint==='job/follow');assert.deepEqual(open.payload.args,{request:{sessionId:'s',jobId:'job-1'}});assert.ok(sent.some(x=>x.type==='cancel'&&x.streamId===open.streamId));
  assert.deepEqual(await client.killJob('s','job-1'),{outcome:'already-finished'});assert.deepEqual(sent.find(x=>x.method==='job/kill').payload.args,{request:{sessionId:'s',jobId:'job-1'}});
 }finally{client.close();}
});

test('job transport error is sanitized and delayed cleanup runs once',async()=>{
 let cancels=0;const server=createServer({publicPort:18794,client:{jobs:async(_id,_emit,fail)=>{fail(new Error('SECRET_UPSTREAM_ERROR'));return()=>cancels++;}}}).listen(18794,'127.0.0.1');await once(server,'listening');
 try{const response=await fetch('http://127.0.0.1:18794/api/sessions/s/jobs/events');const body=await response.text();assert.match(body,/event:failure/);assert.doesNotMatch(body,/SECRET_UPSTREAM_ERROR/);await new Promise(r=>setImmediate(r));assert.equal(cancels,1);}finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
