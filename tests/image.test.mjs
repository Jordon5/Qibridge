import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once,EventEmitter} from 'node:events';
import {createServer,createDshClient} from '../server/backend.mjs';

let nextPort=18794;
async function withConsole(client, run) {
 const port=nextPort++,base=`http://127.0.0.1:${port}`;
 const server=createServer({client,publicPort:port,csrfToken:'csrf'}).listen(port,'127.0.0.1');await once(server,'listening');
 const post=(body,extra={})=>fetch(base+'/api/sessions/s/prompt',{method:'POST',headers:{origin:base,'content-type':'application/json','x-csrf-token':'csrf',...extra},body:JSON.stringify(body)});
 try { await run({base,post}); }
 finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}

test('text-only prompt admission rejects images and attachments without calling DSH',async()=>{
 const calls=[];
 await withConsole({prompt:async(...args)=>{calls.push(args);return {accepted:true};}},async({post})=>{
  for(const key of ['images','attachments']) {
   for(const value of [[{mediaType:'image/png',data:'unused'}],['file.txt'],{},'file',null]) {
    const reply=await post({text:'hello',[key]:value});assert.equal(reply.status,400);
    assert.match((await reply.json()).error.message,/text-only.*images or attachments/i);
   }
   assert.equal((await post({text:'',[key]:[{}]})).status,400);
  }
  assert.deepEqual(calls,[]);
 });
});

test('text-only prompts preserve text and mode while empty legacy attachment arrays are ignored',async()=>{
 const calls=[];
 await withConsole({prompt:async(...args)=>{calls.push(args);return {accepted:true};}},async({post})=>{
  assert.equal((await post({text:'  中文 message  '})).status,200);
  assert.equal((await post({text:'steer this',mode:'steer',images:[],attachments:[]})).status,200);
  assert.deepEqual(calls,[['s','  中文 message  ','queue'],['s','steer this','steer']]);
  for(const body of [{text:''},{text:'   ',images:[]},{images:[]},{text:'hello',mode:'invalid'}])assert.equal((await post(body)).status,400);
  assert.equal((await post({text:'hello'},{'x-csrf-token':'bad'})).status,403);
  assert.equal(calls.length,2);
 });
});

test('prompt RPC emits text only and rejects legacy nonempty image arguments before RPC',async()=>{
 const requests=[];
 class WS extends EventEmitter{constructor(){super();this.readyState=1;queueMicrotask(()=>this.emit('open'));}send(){}close(){this.readyState=3;this.emit('close');}}
 const client=createDshClient({baseUrl:'http://127.0.0.1:3080',token:'test-token',WebSocketImpl:WS,fetchImpl:async(url,options)=>{
  if(String(url).includes('/connect'))return new Response(null,{status:302,headers:{'set-cookie':'peer=test'}});
  const request=JSON.parse(options.body);requests.push(request);return Response.json({type:'server-response',rpcId:request.rpcId,result:{ok:true,value:{accepted:true}}});
 }});
 try{
  assert.throws(()=>client.prompt('s','hello','queue',[{}]),/text-only/i);assert.equal(requests.length,0);
  await client.prompt('s','hello','queue');assert.equal(requests.length,1);
  assert.equal(requests[0].method,'session/prompt');
  assert.deepEqual(requests[0].payload.args.request.content,[{type:'text',text:'hello'}]);
 }finally{client.close();}
});

test('historical attachment retrieval remains read-only and guarded',async()=>{
 const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ9kAAAAASUVORK5CYII=';
 const bytes=Buffer.from(data,'base64'),calls=[];
 await withConsole({attachment:async(...args)=>{calls.push(args);return {attachment:{mediaType:'image/png',bytes:bytes.length},data};}},async({base})=>{
  const path=base+'/api/sessions/s/attachments/a';
  const res=await fetch(path);assert.equal(res.status,200);assert.equal(res.headers.get('content-type'),'image/png');assert.deepEqual(Buffer.from(await res.arrayBuffer()),bytes);
  assert.equal((await fetch(path,{headers:{origin:'https://evil.test'}})).status,403);
  assert.equal((await fetch(path,{method:'POST',headers:{origin:base,'content-type':'application/json','x-csrf-token':'csrf'},body:'{}'})).status,405);
  assert.deepEqual(calls,[['s','a']]);
 });
});
