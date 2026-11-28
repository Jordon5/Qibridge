import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once,EventEmitter} from 'node:events';
import {createServer,createDshClient} from '../server/backend.mjs';
test('workspace create and rename validate admitted fields and retain browser guards',async()=>{
 const calls=[];const workspace={workspaceId:'w',path:'C:\\project',title:'Project',sessionIds:[]};
 const server=createServer({publicPort:18795,csrfToken:'csrf',client:{createWorkspace:async request=>{calls.push(['create',request]);return {workspace,created:false};},renameWorkspace:async request=>{calls.push(['rename',request]);return {workspace:{...workspace,title:request.title}};}}}).listen(18795,'127.0.0.1');await once(server,'listening');const base='http://127.0.0.1:18795';
 const post=(path,body,headers={})=>fetch(base+path,{method:'POST',headers:{origin:base,'content-type':'application/json','x-csrf-token':'csrf',...headers},body:JSON.stringify(body)});
 try{
  const created=await post('/api/workspaces',{path:' C:\\project '});assert.equal(created.status,200);assert.equal((await created.json()).created,false);
  const renamed=await post('/api/workspaces/w/rename',{title:' New title '});assert.equal(renamed.status,200);assert.equal((await renamed.json()).workspace.title,'New title');
  for(const [path,body] of [['/api/workspaces',{path:''}],['/api/workspaces',{path:'x',mkdir:true}],['/api/workspaces',{path:'x\ninvalid'}],['/api/workspaces/w/rename',{title:' '}],['/api/workspaces/w/rename',{title:'a'.repeat(201)}]])assert.equal((await post(path,body)).status,400);
  assert.equal((await post('/api/workspaces',{path:'x'},{origin:'https://evil.test'})).status,403);assert.equal((await post('/api/workspaces/w/rename',{title:'x'},{'x-csrf-token':'wrong'})).status,403);
  assert.equal((await fetch(base+'/api/workspaces/w/rename')).status,405);assert.equal((await post('/api/workspaces/w/delete',{})).status,404);
  assert.deepEqual(calls,[['create',{path:'C:\\project'}],['rename',{workspaceId:'w',title:'New title'}]]);
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
test('workspace mutation RPCs use installed request schemas',async()=>{
 class FakeWS extends EventEmitter { constructor(){super();this.readyState=1;queueMicrotask(()=>this.emit('open'));}send(){}close(){this.readyState=3;this.emit('close');} }
 const calls=[];const client=createDshClient({WebSocketImpl:FakeWS,baseUrl:'http://127.0.0.1:3080',token:'test',fetchImpl:async(url,opts)=>{if(String(url).includes('/connect'))return new Response(null,{status:302,headers:{'set-cookie':'peer=test'}});const request=JSON.parse(opts.body);calls.push(request);return Response.json({type:'server-response',rpcId:request.rpcId,result:{ok:true,value:{workspace:{workspaceId:'w'}}}});}});
 try{await client.createWorkspace({path:'C:\\project'});await client.renameWorkspace({workspaceId:'w',title:'New'});assert.deepEqual(calls.map(x=>[x.method,x.payload.args]),[['workspace/create',{request:{path:'C:\\project'}}],['workspace/rename',{request:{workspaceId:'w',title:'New'}}]]);}finally{client.close();}
});
