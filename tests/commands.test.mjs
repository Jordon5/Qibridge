import {test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from '../server/backend.mjs';
test('commands execute only catalog names with explicit admitted arguments and browser guards',async()=>{
 const calls=[];const catalog=[{name:'status',description:'Status'},{name:'echo',description:'Echo',input:{hint:'text'}},{name:'permission',description:'Permission',input:{hint:'preset'}}];
 const server=createServer({publicPort:18792,csrfToken:'csrf',client:{commands:async()=>catalog,executeCommand:async(...args)=>{calls.push(args);return {commandId:'cmd',result:{kind:'error',text:'Expected semantic failure'}};}}}).listen(18792,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:18792';
 const post=(body,headers={})=>fetch(base+'/api/sessions/s/commands',{method:'POST',headers:{origin:base,'content-type':'application/json','x-csrf-token':'csrf',...headers},body:JSON.stringify(body)});
 try {
  assert.deepEqual(await (await fetch(base+'/api/sessions/s/commands')).json(),catalog);
  const res=await post({name:'echo',input:' hello world '});assert.equal(res.status,200);assert.equal((await res.json()).result.kind,'error');assert.deepEqual(calls,[['s','/echo hello world']]);
  for(const body of [{name:'unknown'},{name:'status',input:'not accepted'},{name:'echo',input:'x\n/status'},{name:'permission',input:'danger-full-access'},{name:'/status'},{name:'echo',input:'x',submittedAttachments:[]}])assert.equal((await post(body)).status,400);
  assert.equal((await post({name:'status'},{'x-csrf-token':'wrong'})).status,403);
  assert.equal((await post({name:'status'},{origin:'https://evil.test'})).status,403);
  assert.equal(calls.length,1);
 }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
});
