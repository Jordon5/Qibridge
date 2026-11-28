// Disposable installed-DSH integration check. Never sends model prompts or reads production config.
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { openSync, closeSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createServer as netServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createDshClient, createServer } from './backend.mjs';
const require = createRequire(import.meta.url);
const WS = require('ws');
const installed = 'C:\\Users\\Administrator\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh';
const scratch = resolve('artifacts', `isolated-dsh-${Date.now()}`);
const report = { installed, scratch, startedAt: new Date().toISOString(), checks: [], promptsSent: 0 };
await mkdir(scratch, {recursive:true});
const wait = ms => new Promise(r=>setTimeout(r,ms));
async function freePort() { const s = netServer(); await new Promise((r,j)=>s.once('error',j).listen(0,'127.0.0.1',r)); const p=s.address().port; await new Promise(r=>s.close(r)); return p; }
const dshPort = await freePort(), backendPort = await freePort();
if ([3080,8787].includes(dshPort) || [3080,8787].includes(backendPort)) throw new Error('Production port selected');
report.dshPort=dshPort; report.backendPort=backendPort;
const env={};
for (const key of ['PATH','Path','SystemRoot','WINDIR','COMSPEC','PATHEXT','TEMP','TMP','APPDATA','LOCALAPPDATA','PROGRAMFILES','PROGRAMFILES(X86)']) if (process.env[key]) env[key]=process.env[key];
Object.assign(env,{DSH_HOME:join(scratch,'dsh-home'),DSH_AGENTS_HOME:join(scratch,'agents-home'),USERPROFILE:join(scratch,'user-home'),HOME:join(scratch,'user-home'),DSH_TELEMETRY_DISABLED:'1',NO_COLOR:'1'});
await Promise.all(['dsh-home','agents-home','user-home'].map(x=>mkdir(join(scratch,x),{recursive:true})));
const logPath=join(scratch,'startup-private.log');
const fd=openSync(logPath,'w');
let child, client, server, eventSocket, liveReader;
try {
  child=spawn(process.execPath,[join(installed,'lib','bin.js'),'--profile','web','--host','127.0.0.1','--port',String(dshPort),'--no-open'],{env,cwd:scratch,stdio:['ignore',fd,fd],windowsHide:true});
  closeSync(fd); report.pid=child.pid;
  let childError; child.on('error',e=>{childError=e.code||e.message;});
  const base=`http://127.0.0.1:${dshPort}`;
  let token;
  for(let i=0;i<160;i++) {
    if(childError) throw new Error(`Disposable spawn failed: ${childError}`);
    const log=await readFile(logPath,'utf8');
    const match=log.match(/https?:\/\/[^\s\u001b]+\/[^\s\u001b]*\?[^\s\u001b]*token=([^&\s\u001b]+)/);
    if(match) {token=decodeURIComponent(match[1]); break;}
    if(child.exitCode!==null) throw new Error(`Disposable DSH exited ${child.exitCode}; inspect redacted startup artifact`);
    await wait(250);
  }
  if(!token) throw new Error('Disposable DSH did not publish connect URL within 40s');
  report.checks.push({name:'isolated startup',pass:true});
  client=createDshClient({baseUrl:base,token});
  server=createServer({client,port:backendPort});
  await new Promise((r,j)=>server.once('error',j).listen(backendPort,'127.0.0.1',r));
  const remote=`http://127.0.0.1:${backendPort}`;
  const boot=await (await fetch(`${remote}/api/bootstrap`)).json();
  async function api(path, body) {const response=await fetch(remote+path,body===undefined?{}:{method:'POST',headers:{origin:remote,'content-type':'application/json','x-csrf-token':boot.csrfToken},body:JSON.stringify(body)});const data=await response.json(); if(!response.ok) throw new Error(`${path}: HTTP ${response.status}, code=${data.error?.code}`); return data;}
  const created=await api('/api/sessions',{cwd:scratch});
  const id=created.sessionId; if(!id) throw new Error('Create response lacks sessionId');
  report.sessionId=id; report.checks.push({name:'create via backend HTTP',pass:true});
  const list=await api('/api/sessions'); if(!list.items?.some(x=>x.sessionId===id)) throw new Error('Created session missing in list');
  report.checks.push({name:'list contains created session',pass:true,count:list.items.length});
  const history=await api(`/api/sessions/${id}/history`); if(!Array.isArray(history.records)) throw new Error('History missing records');
  report.checks.push({name:'history snapshot',pass:true,records:history.records.length});
  const liveResponse = await fetch(`${remote}/api/sessions/${id}/events`, {signal:AbortSignal.timeout(15000)});
  if (!liveResponse.ok || !liveResponse.headers.get('content-type')?.startsWith('text/event-stream')) throw new Error('Live SSE response invalid');
  liveReader = liveResponse.body.getReader();
  let liveBuffer = ''; const decoder = new TextDecoder();
  async function untilLive(predicate) {
    while (true) {
      const boundary = liveBuffer.indexOf('\n\n');
      if (boundary >= 0) {
        const packet = liveBuffer.slice(0,boundary); liveBuffer = liveBuffer.slice(boundary+2);
        const data = packet.split('\n').filter(line=>line.startsWith('data:')).map(line=>line.slice(5).trimStart()).join('\n');
        if (data) { const frame=JSON.parse(data); if(predicate(frame)) return frame; }
        continue;
      }
      const next=await liveReader.read(); if(next.done) throw new Error('Live SSE ended before required frame');
      liveBuffer += decoder.decode(next.value,{stream:true}).replaceAll('\r\n','\n');
    }
  }
  const liveSnapshot=await untilLive(frame=>frame.type==='snapshot');
  report.checks.push({name:'real SSE opening snapshot',pass:Array.isArray(liveSnapshot.records)});
  const title='Disposable metadata integration';
  await api(`/api/sessions/${id}/rename`,{title});
  const titleFrame=await untilLive(frame=>frame.type==='event'&&frame.event?.type==='session/title');
  report.checks.push({name:'real SSE durable rename event',pass:titleFrame.event.data.title===title||titleFrame.event.data.text===title});
  await liveReader.cancel(); liveReader=null;
  const renamed=await api('/api/sessions'); const item=renamed.items.find(x=>x.sessionId===id);
  report.checks.push({name:'rename persisted in list',pass:item?.projections?.values?.title===title});
  const workspaces=await api('/api/workspaces');
  report.checks.push({name:'workspaces catalog via follow baseline',pass:Array.isArray(workspaces.items),count:workspaces.items?.length});
  const presets=await api('/api/agent-presets');
  report.checks.push({name:'agent preset roster',pass:Array.isArray(presets.presets),count:presets.presets?.length});
  const availablePreset=presets.presets?.find(preset=>!preset.broken);
  if(availablePreset) {
    const configured=await api('/api/sessions',{cwd:scratch,agentPreset:availablePreset.id});
    const configuredHistory=await api(`/api/sessions/${configured.sessionId}/history`);
    report.checks.push({name:'session with explicit directory and agent preset',pass:configuredHistory.header?.agentPreset===availablePreset.id});
  }
  const models=await api('/api/models');
  report.checks.push({name:'models catalog',pass:true,keys:Object.keys(models),groupCount:models.groups?.length,routableProviderCount:models.routableProviders?.length});
  const perms=await api('/api/permissions'); if(!Array.isArray(perms.options)||!perms.options.length) throw new Error('Permissions catalog empty');
  report.checks.push({name:'permissions catalog',pass:true,values:perms.options.map(x=>x.value)});
  const readOnly=perms.options.find(x=>x.value==='read-only');
  if(readOnly) { await api(`/api/sessions/${id}/permission`,{value:readOnly.value}); const changed=await api(`/api/sessions/${id}/history`); report.checks.push({name:'set permission read-only and verify snapshot',pass:changed.projections?.values?.permissions?.currentValue==='read-only'}); }
  const commands=await api(`/api/sessions/${id}/commands`);
  report.checks.push({name:'real per-session command catalog',pass:Array.isArray(commands),count:commands.length});
  if(commands.some(command=>command.name==='permission')) {
    const command=await api(`/api/sessions/${id}/commands`,{name:'permission',input:'read-only'}).catch(error=>({blocked:true}));
    report.checks.push({name:'generic command preserves dedicated permission confirmation',pass:command.blocked===true});
  }
  {
    const controller=new AbortController();
    try {
      const jobs=await fetch(`http://127.0.0.1:${backendPort}/api/sessions/${id}/jobs/events`,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])});
      const reader=jobs.body.getReader(); let text='';const decode=new TextDecoder();
      while(!text.includes('event:frame')) {const value=await reader.read();if(value.done)throw new Error('Jobs ended before rows');text+=decode.decode(value.value,{stream:true});}
      const line=text.split('\n').find(line=>line.startsWith('data:'));const frame=JSON.parse(line.slice(5));
      report.checks.push({name:'real background job roster stream',pass:frame.type==='rows'&&Array.isArray(frame.jobs),count:frame.jobs?.length});
      controller.abort();await reader.cancel().catch(()=>{});
    }finally{controller.abort();}
  }
  const interactions=await api('/api/interactions'); if(!Array.isArray(interactions.pending)) throw new Error('Interactions missing pending');
  report.checks.push({name:'interactions heartbeat',pass:true,pending:interactions.pending.length});
  const connect=new URL('/connect',base); connect.searchParams.set('token',token); connect.searchParams.set('interactions','answer');
  const auth=await fetch(connect,{redirect:'manual'}); const cookie=auth.headers.get('set-cookie')?.split(';')[0];
  if(auth.status!==302||!cookie) throw new Error('Events authentication failed');
  eventSocket=new WS(`ws://127.0.0.1:${dshPort}/api/remote.mux`,{headers:{cookie}});
  await new Promise((r,j)=>{const t=setTimeout(()=>j(new Error('$events ready timeout')),10000);eventSocket.once('error',j);eventSocket.once('open',()=>eventSocket.send(JSON.stringify({type:'open',streamId:randomUUID(),endpoint:'$events',payload:{args:{}}})));eventSocket.on('message',raw=>{const f=JSON.parse(String(raw));if(f.type==='item'&&f.value?.type==='ready'&&f.value.clientId){clearTimeout(t);r();}});});
  report.checks.push({name:'$events ready with clientId',pass:true});
  report.pass=report.checks.every(check=>check.pass);
} catch(e) {report.pass=false; report.error=e.message.replace(/token=[^\s&]+/g,'token=[REDACTED]');}
finally {
  await liveReader?.cancel().catch(()=>{});
  eventSocket?.terminate(); client?.close();
  if(server) await new Promise(r=>server.close(r));
  if(child?.pid && child.exitCode===null) {spawnSync('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true}); child.kill();}
  if(child?.pid) await Promise.race([new Promise(r=>child.once('exit',r)),wait(1000)]);
  try {let log=await readFile(logPath,'utf8'); log=log.replace(/(token=)[^\s&\u001b]+/g,'$1[REDACTED]').replace(/(Bearer\s+)[^\s]+/gi,'$1[REDACTED]'); await writeFile(join(scratch,'startup-redacted.log'),log); await writeFile(logPath,'Redacted: see startup-redacted.log\n');} catch {}
  report.finishedAt=new Date().toISOString();
  report.cleanup={dshExited:child?.exitCode!==null || child?.signalCode!==null};
  for (const [name,port] of [['dsh',dshPort],['backend',backendPort]]) {try {await fetch(`http://127.0.0.1:${port}/`,{signal:AbortSignal.timeout(1000)});report.cleanup[name+'PortClosed']=false;} catch {report.cleanup[name+'PortClosed']=true;}}
  await writeFile(join(scratch,'report.json'),JSON.stringify(report,null,2));
  console.log(JSON.stringify(report,null,2));
}
process.exitCode=report.pass?0:1;
