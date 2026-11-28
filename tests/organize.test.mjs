import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once,EventEmitter} from 'node:events';
import {createServer,createDshClient} from '../server/backend.mjs';
test('session organization forwards only explicit allowed actions behind browser guards',async()=>{
 const calls=[];const server=createServer({publicPort:18796,csrfToken:'csrf',client:{organizeSession:async(id,action)=>{calls.push([id,action]);return action==='archive'||action==='restore'?{archivedSessionIds:[]}:{pinnedSessionIds:[]};}}}).listen(18796,'127.0.0.1');await once(server,'listening');const base='http://127.0.0.1:18796';
 const post=(body,headers={})=>fetch(base+'/api/sessions/child%3Aid/organize',{method:'POST',headers:{origin:base,'content-type':'application/json','x-csrf-token':'csrf',...headers},body:JSON.stringify(body)});
 try{for(const action of ['pin','unpin','archive','restore'])assert.equal((await post({action})).status,200);
  for(const body of [{action:'delete'},{action:'archive',stopActivity:true},{action:'archive',sessionId:'other'},{}])assert.equal((await post(body)).status,400);
  assert.equal((await post({action:'archive'},{origin:'https://evil.test'})).status,403);assert.equal((await post({action:'pin'},{'x-csrf-token':'bad'})).status,403);
  assert.equal((await fetch(base+'/api/sessions/child%3Aid/organize')).status,405);assert.deepEqual(calls,['pin','unpin','archive','restore'].map(a=>['child:id',a]));
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
test('organization RPC uses installed schemas without stopActivity and maps active refusal to definite conflict',async()=>{
 class FakeWS extends EventEmitter{constructor(){super();this.readyState=1;queueMicrotask(()=>this.emit('open'));}send(){}close(){this.readyState=3;this.emit('close');}}
 const calls=[];let rejectArchive=false;const client=createDshClient({baseUrl:'http://127.0.0.1:3080',token:'fake',WebSocketImpl:FakeWS,fetchImpl:async(url,opts)=>{if(String(url).includes('/connect'))return new Response(null,{status:302,headers:{'set-cookie':'peer=fake'}});const request=JSON.parse(opts.body);calls.push(request);return Response.json({type:'server-response',rpcId:request.rpcId,result:rejectArchive?{ok:false,error:{code:'workspace/session-active',message:'secret'}}:{ok:true,value:{pinnedSessionIds:[],archivedSessionIds:[]}}});}});
 try{for(const action of ['pin','unpin','archive','restore'])await client.organizeSession('s',action);
 assert.deepEqual(calls.map(r=>[r.method,r.payload.args]),['pinSession','unpinSession','archiveSession','unarchiveSession'].map(name=>['workspace/'+name,{request:{sessionId:'s'}}]));
 rejectArchive=true;await assert.rejects(client.organizeSession('s','archive'),e=>e.status===409&&e.code==='workspace/session-active'&&!e.message.includes('secret'));assert.equal(Object.hasOwn(calls.at(-1).payload.args.request,'stopActivity'),false);
 }finally{client.close();}
});
