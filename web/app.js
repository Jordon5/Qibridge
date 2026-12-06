'use strict';
const $ = id => document.getElementById(id);
const instancePath = /^\/dsh\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?=\/)/.exec(globalThis.location?.pathname || '')?.[0] || '';
const consoleScope = document.documentElement?.getAttribute?.('data-console-scope') || '';
const instanceStorageKey = key => key + (consoleScope ? `:${consoleScope}` : '') + (instancePath ? `:${instancePath}` : '');
const eventSource = path => new EventSource(instancePath + path);
const state = { csrf: null, sessions: [], selected: null, connected: false, loading: false, timer: null, generation: 0, historyRequest: 0, drafts: new Map(), records: [], older: [], cursor: null, beforeSeq: null, hasMore: false, paging: false, queue: [], models: [], permissions: [], dialog: null, interactionsRequest: 0, interactionPending: null, interactionBusy: new Set(), cancelling: new Set(), pollBusy: false, historyAbort: null, interactionAbort: null, feed: null, feedGeneration: 0, feedHealthy: false, feedOpenedAt: 0, assistantRevision: 0, live: null, projectionSeq: -1, projectionValues: {}, sessionsBusy: false, pollTicket: null };
state.navigationTrail = []; state.knownLabels = new Map(); state.navigationPending = false;
state.workspaces = { items: [], request: 0, epoch: 0, drafts: new Map(), operations: new Map(), open: false };
state.commandDialog = null; state.commandDrafts = new Map();
state.childDialog = null; state.childDrafts = new Map(); state.childOperations = new Map();
Object.assign(state.workspaces, { pinnedSessionIds: [], archivedSessionIds: [], groupingReady: false, groupingRequest: 0, groupingEpoch: 0, organization: new Map() });
state.sessionView = 'normal'; state.organizationDialog = null;
state.tunnelOnline = null; state.tunnelRetrying = true; state.connectionEpoch = 0; state.reconnectPending = null;
function nativeShell() { return document.documentElement?.getAttribute('data-native-shell') === 'android'; }
function connectionInterrupted() { const error = new Error('连接状态已变化'); error.name = 'AbortError'; return error; }
state.view = { id:null, generation:0, phase:'idle', scope:'view:0', token:null, snapshots:0, retry:0, retryTimer:null, pending:null, settle:null };
state.diagnostics={samples:[],server:[],longTasks:[],renders:[]};
function diagnosticSample(sample){state.diagnostics.samples.push(sample);if(state.diagnostics.samples.length>100)state.diagnostics.samples.shift();}
const requestScheduler=globalThis.createRequestScheduler({now:()=>latencyNow(),onSample:diagnosticSample});
function requestPolicy(path,options){
  const method=options.method || 'GET',write=method!=='GET', selected=state.selected;
  const control=path==='/api/bootstrap' || path==='/api/interactions' || path.startsWith('/api/interactions/') || path==='/api/ping';
  const scoped=selected && path.startsWith(`/api/sessions/${encodeURIComponent(selected)}/`);
  const priority=options.priority ?? (control || /\/(?:cancel|interrupt)$/.test(path)?0:write?1:path.includes('/page?') || path.includes('/file?') || path.includes('/directory?')?2:1);
  return{priority,write,scope:options.scope ?? (scoped?state.view.scope:'global'),key:options.requestKey,signal:options.signal};
}
function setViewPhase(phase){state.view.phase=phase;renderChatStatus();}
function startView(id){
  const old=state.view;clearTimeout(old.retryTimer);old.settle?.(false);requestScheduler.cancelScope(old.scope);
  const generation=old.generation+1;
  const view={id,generation,phase:id?'loading':'idle',scope:`view:${generation}`,token:null,snapshots:0,retry:0,retryTimer:null};
  view.pending=new Promise(resolve=>{view.settle=value=>{if(!view.settle)return;view.settle=null;resolve(value);};});state.view=view;return view;
}
try{if(typeof PerformanceObserver==='function'){const observer=new PerformanceObserver(list=>{for(const entry of list.getEntries()){state.diagnostics.longTasks.push({durationMs:Math.round(entry.duration),startedMs:Math.round(entry.startTime)});if(state.diagnostics.longTasks.length>50)state.diagnostics.longTasks.shift();}});observer.observe({entryTypes:['longtask']});}}catch{}
globalThis.consoleDiagnostics=()=>({view:{phase:state.view.phase,snapshots:state.view.snapshots,resumeAttempts:state.view.retry},requests:requestScheduler.snapshot(),server:[...state.diagnostics.server],longTasks:[...state.diagnostics.longTasks],renders:[...state.diagnostics.renders]});
const api = {
  request(path, options = {}) {
    const policy=requestPolicy(path,options);
    return requestScheduler.run(signal=>this.performRequest(path,{...options,signal}),policy);
  },
  async performRequest(path, options = {}) {
    const epoch = state.connectionEpoch;
    const { acceptNotModified, captureHeaders, priority, scope, requestKey, ...fetchOptions } = options;
    if (nativeShell() && state.tunnelOnline === false) throw connectionInterrupted();
    const current = () => epoch === state.connectionEpoch;
    let response;
    try { response = await fetch(instancePath + path, { credentials: 'same-origin', cache: 'no-store', ...fetchOptions }); }
    catch (error) { if (!current()) throw connectionInterrupted(); throw error; }
    if (!current()) throw connectionInterrupted();
    const timing=response.headers?.get?.('server-timing')?.match(/(?:^|,)\s*console;dur=([0-9.]+)/);
    if(timing){const serverMs=Number(timing[1]);if(Number.isFinite(serverMs)){state.diagnostics.server.push({serverMs});if(state.diagnostics.server.length>100)state.diagnostics.server.shift();}}
    captureHeaders?.(response.headers);
    if (acceptNotModified && response.status === 304) return null;
    let data;
    try { data = await response.json(); } catch { if (!current()) throw connectionInterrupted(); const error = new Error(`服务器返回了无效数据（${response.status}）`); error.uncertain = true; throw error; }
    if (!current()) throw connectionInterrupted();
    if (!response.ok && instancePath && response.status === 404 && data?.error?.code === 'instance_expired') {
      window.location.replace('/instances/?expired=1');
      throw connectionInterrupted();
    }
    if (!response.ok) { const error = new Error(data?.error?.message || `请求失败（${response.status}）`); error.status = response.status; error.code = data?.error?.code; throw error; }
    return data;
  },
  bootstrap() { return this.request('/api/bootstrap'); },
  sessions(manual = false, background = false) {
    let cache = state.sessionCatalog;
    if (!cache || cache.epoch !== state.connectionEpoch) cache = state.sessionCatalog = {epoch:state.connectionEpoch,etag:null,data:null,pending:null};
    if (cache.pending) {
      if (!manual || cache.pendingManual) return cache.pending;
      return cache.pending.then(()=>this.sessions(true),()=>this.sessions(true));
    }
    const headers = cache.data && cache.etag ? { 'If-None-Match':cache.etag } : {};
    const fetchCatalog = async () => {
      let etag;
      let data = await this.request(`/api/sessions?summary=1${manual ? '&refresh=1' : ''}`, { headers, acceptNotModified:true, captureHeaders:responseHeaders=>{etag=responseHeaders?.get?.('etag');},priority:background?3:1,scope:'catalog',requestKey:manual?undefined:'session-catalog' });
      if (data === null && !cache.data) data = await this.request('/api/sessions?summary=1&refresh=1');
      if (cache.epoch !== state.connectionEpoch) throw connectionInterrupted();
      if (data === null) return cache.data;
      if (!Array.isArray(data?.items)) throw new Error('会话列表格式无效');
      const items=adoptChildCatalog(data);if(items.length!==data.items.length)data={...data,items};
      cache.data = data; cache.etag = etag || null; return data;
    };
    const pending = fetchCatalog();cache.pending = pending;cache.pendingManual = manual;
    pending.then(()=>{if(cache.pending===pending)cache.pending=null;},()=>{if(cache.pending===pending)cache.pending=null;});
    return pending;
  },
  history(id, signal) { return this.request(`/api/sessions/${encodeURIComponent(id)}/history`, { signal }); },
  async post(path, body, { preserveCsrf = false, operationId, executionId } = {}) {
    if (!state.csrf) throw new Error('连接已失效，请先重新连接');
    try { return await this.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrf, ...(operationId ? { 'X-Qibridge-Operation': operationId, 'X-Qibridge-Execution': executionId } : {}) }, body: JSON.stringify(body) }); }
    catch (error) { if (!preserveCsrf && (error.status === 403 || error.status === 401)) { state.csrf = null; } if (!error.status || error.status >= 500) error.uncertain = true; throw error; }
  },
  async write(id, action, body) {
    const result = await submitTrackedWrite(`/api/sessions/${encodeURIComponent(id)}/${action}`, body, id, action);
    if (result?.accepted !== true) { const error = new Error('服务器未确认操作结果'); error.uncertain = true; throw error; }
    return result;
  }
};
function readDeviceState(key) {
  if (!nativeShell() || !consoleScope) return null;
  try { return JSON.parse(localStorage.getItem(instanceStorageKey(key))); } catch { return null; }
}
function writeDeviceState(key, value) {
  if (!nativeShell() || !consoleScope) return;
  try { localStorage.setItem(instanceStorageKey(key), JSON.stringify(value)); } catch {}
}
const savedWrites = readDeviceState('dsh.pendingWrites');
const pendingWrites = new Map((Array.isArray(savedWrites) ? savedWrites : [])
  .filter(row => typeof row?.id === 'string' && typeof row?.session === 'string').map(row => [row.id, row]));
function savePendingWrites() { writeDeviceState('dsh.pendingWrites', [...pendingWrites.values()].slice(-50)); }
function receiptOutcome(receipt) {
  if (receipt?.state === 'confirmed') return 'confirmed';
  if (['not_sent', 'rejected'].includes(receipt?.state)) return 'rejected';
  return 'unknown';
}
async function draftFingerprint(text) {
  if (typeof text !== 'string' || !globalThis.crypto?.subtle) return null;
  const bytes = new TextEncoder().encode(text.trim());
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}
async function clearConfirmedDraft(entry) {
  if (entry.action !== 'prompt' || !entry.draftFingerprint) return;
  const prompt = $('prompt');
  const draft = state.selected === entry.session ? prompt.value : state.drafts.get(entry.session);
  if (await draftFingerprint(draft) !== entry.draftFingerprint) return;
  // Leave edits made while the receipt was being fetched in place.
  if ((state.selected === entry.session ? prompt.value : state.drafts.get(entry.session)) !== draft) return;
  state.drafts.delete(entry.session);
  if (state.selected === entry.session) { prompt.value = ''; resizePrompt(); }
  saveDeviceWorkspace();
}
async function submitTrackedWrite(path, body, session, action) {
  if (!nativeShell() || !consoleScope || !state.operationReceipts || session?.startsWith('pi:') || !globalThis.crypto?.randomUUID) return api.post(path, body);
  const epoch = state.connectionEpoch;
  const fingerprint = action === 'prompt' ? await draftFingerprint(body.text) : null;
  if (fingerprint && [...pendingWrites.values()].some(entry => entry.session === session && entry.draftFingerprint === fingerprint)) {
    throw Object.assign(new Error('同一条消息的发送结果待确认，请先核对会话记录。'), { uncertain: true });
  }
  const execution = await api.request('/api/execution');
  if (epoch !== state.connectionEpoch || execution?.state !== 'authenticated' || !execution.generation) {
    throw new Error('暂时无法确认 DSH 连接，操作未发送。');
  }
  const id = crypto.randomUUID();
  const entry = { id, session: session || '', action, ...(fingerprint ? { draftFingerprint: fingerprint } : {}) };
  pendingWrites.set(id, entry); savePendingWrites();
  let result;
  try { result = await api.post(path, body, { operationId: id, executionId: execution.generation }); }
  catch (error) {
    if (error.status && error.status < 500 && !error.uncertain) { pendingWrites.delete(id); savePendingWrites(); }
    throw error;
  }
  const outcome = receiptOutcome(result?.receipt);
  if (outcome === 'confirmed') await clearConfirmedDraft(entry);
  if (outcome !== 'unknown') { pendingWrites.delete(id); savePendingWrites(); }
  if (outcome === 'confirmed') return { accepted: true };
  if (outcome === 'rejected') throw new Error('服务器回执确认操作未被执行。');
  throw Object.assign(new Error('操作结果待确认，请查看会话记录。'), { uncertain: true });
}
async function restorePendingWrites(epoch = state.connectionEpoch) {
  if (!state.operationReceipts || !state.connected || !pendingWrites.size) return;
  const labels = { prompt: '发送消息', cancel: '停止任务', approval: '审批', answer: '回答' };
  const notices = [];
  for (const entry of [...pendingWrites.values()].reverse().slice(0, 5)) {
    if (epoch !== state.connectionEpoch || document.hidden) return;
    try {
      const value = await api.request(`/api/operations/${encodeURIComponent(entry.id)}`);
      if (epoch !== state.connectionEpoch) return;
      const outcome = receiptOutcome(value?.receipt);
      if (outcome === 'unknown') continue;
      if (outcome === 'confirmed') await clearConfirmedDraft(entry);
      if (epoch !== state.connectionEpoch) return;
      pendingWrites.delete(entry.id);
      const title = entry.session ? `${selectedTitle(entry.session)} · ` : '';
      notices.push(`${title}${labels[entry.action] || '操作'}${outcome === 'confirmed' ? '已确认' : '未执行'}`);
    } catch (error) { if (error.name === 'AbortError') return; }
  }
  savePendingWrites();
  if (epoch !== state.connectionEpoch) return;
  const uncertain = pendingWrites.size ? `还有 ${pendingWrites.size} 项操作结果待确认，请核对会话记录。` : '';
  if (notices.length || uncertain) feedback([...notices, uncertain].filter(Boolean).join('；'), 'operation-recovery');
}
function node(tag, className, text) { const el = document.createElement(tag); if (className) el.className = className; if (text !== undefined) el.textContent = text; return el; }
function button(text, handler, className = '') { const el = node('button', className, text); el.type = 'button'; el.addEventListener('click', handler); return el; }
function readable(value) { if (typeof value === 'string') return value; try { return JSON.stringify(value, null, 2) ?? ''; } catch { return '无法显示此数据'; } }
state.messageHub = { open: false, page: 0, approvals: 0, questions: 0 };
function messageHubTab(page, scroll = true) {
  state.messageHub.page = page === 1 ? 1 : 0;
  for (const [index, name] of ['running', 'messages'].entries()) {
    const active = index === state.messageHub.page, panel = $(`${name}-page`);
    panel.inert = !active; panel.setAttribute('aria-hidden', String(!active));
    $('message-hub-thumb').style.transform = `translateX(${state.messageHub.page * 100}%)`;
  }
  $('message-hub-pages').dataset.page = String(state.messageHub.page);
  if (scroll) { const pages = $('message-hub-pages'), left = state.messageHub.page * pages.clientWidth; if (pages.scrollTo) pages.scrollTo({ left, behavior: reducedMotion() ? 'instant' : 'smooth' }); else pages.scrollLeft = left; }
}
function toggleMessageHub(force) {
  const hub = state.messageHub; hub.open = typeof force === 'boolean' ? force : !hub.open;
  $('message-hub-panel').hidden = !hub.open; $('message-hub-toggle').setAttribute('aria-expanded', String(hub.open));
  if (hub.open) { if (hub.approvals + hub.questions > 0) hub.page = 1; messageHubTab(hub.page, false); const pages = $('message-hub-pages'); pages.scrollLeft = hub.page * pages.clientWidth; }
}
const activityLabels = { running:'运行中', error:'异常', ended:'已结束' };
state.sessionActivity = new Map();
state.activityInbox={pending:new Map(),ack:new Map(),status:new Map(),lastRead:0,etag:null,busy:false,lastAttempt:-Infinity};
try{
  const saved=JSON.parse(localStorage.getItem(instanceStorageKey('dsh.activityInbox')) || '{}');
  for(const row of saved.pending || [])if(typeof row?.id==='string' && ['ended','error'].includes(row.state) && typeof row.key==='string')state.activityInbox.pending.set(row.id,row);
  for(const row of saved.ack || [])if(typeof row?.id==='string' && typeof row.key==='string')state.activityInbox.ack.set(row.id,row);
}catch{}
function saveActivityInbox(){try{localStorage.setItem(instanceStorageKey('dsh.activityInbox'),JSON.stringify({pending:[...state.activityInbox.pending.values()],ack:[...state.activityInbox.ack.values()]}));}catch{}}
function activityIdentity(item,activity){const key=activity?.runKey || item.runKey || (Number.isInteger(activity?.seq)?`seq:${activity.seq}`:typeof item.version==='string'?`version:${item.version}`:null);return key?`${key}:${activity?.state}`:null;}
function rememberTerminal(item,activity){
  const id=sessionId(item);if(!id || isChildSession(id) || !['ended','error'].includes(activity?.state))return;
  const key=activityIdentity(item,activity),runKey=activity.runKey || item.runKey;if(!key)return;
  const inbox=state.activityInbox,ack=inbox.ack.get(id),old=inbox.pending.get(id);
  if(ack && ack.state===activity.state && (ack.key===key || (Number.isInteger(activity.seq) && Number.isInteger(ack.seq) && activity.seq<=ack.seq) || (runKey && runKey===ack.runKey)))return;
  // A later precise observation of the same terminal transition refines the notice.
  const same=old && old.state===activity.state && ((old.key===key) || (runKey && old.runKey===runKey) || (Number.isInteger(activity.seq) && activity.seq===old.seq));
  const next={id,key:same?old.key:key,state:activity.state,seq:activity.seq,runKey,title:item.title || item.name || item.projections?.values?.title || old?.title || selectedTitle(id),updatedAt:item.updatedAt || old?.updatedAt || Date.now()};
  if(JSON.stringify(old)!==JSON.stringify(next)){inbox.pending.set(id,next);saveActivityInbox();}
}
const chatStateLabels={running:'运行中',ended:'已结束',error:'异常',stopped:'已停止',blocked:'等待处理',unknown:'状态未知'};
function turnOutcome(event){
  if(event?.type==='turn/start')return {state:'running',seq:event.seq,turn:event.data?.turn,runKey:Number.isInteger(event.data?.turn)?`turn:${event.data.turn}`:undefined};
  if(event?.type!=='turn/end')return null;
  const reason=event.data?.reason,kind=reason?.kind;
  const states={completed:'ended',error:'error',interrupted:'error','max-tokens':'error',aborted:'stopped',blocked:'blocked',forked:'unknown'};
  return {state:states[kind] || 'unknown',seq:event.seq,turn:event.data?.turn,runKey:Number.isInteger(event.data?.turn)?`turn:${event.data.turn}`:undefined,reason:kind,detail:outcomeReason(reason)};
}
function outcomeReason(reason){
  if(!reason || typeof reason!=='object')return '';
  const message=reason.message || reason.error?.message || (typeof reason.error==='string'?reason.error:'') || reason.detail;
  if(typeof message==='string' && message.trim())return message.slice(0,3000);
  return {error:'执行出现错误，服务端未提供详细原因。',interrupted:'本轮执行被中断。','max-tokens':'本轮达到输出长度上限。',aborted:'本轮执行已停止。',blocked:'本轮执行等待处理。',forked:'本轮已分支到其他会话。'}[reason.kind] || '';
}
function currentChatOutcome(){
  if(!state.selected)return null;
  let latest=null;
  for(const record of mergeRecords(state.older,state.records)){
    const event=record?.type==='event'?record.event:null,outcome=turnOutcome(event);
    if(outcome && Number.isInteger(outcome.seq) && (!latest || outcome.seq>latest.seq))latest=outcome;
  }
  const local=state.sessionActivity?.get(state.selected),remote=state.activityInbox?.status.get(state.selected);
  if(local && Number.isInteger(local.seq) && (!latest || local.seq>=latest.seq))latest={...local,detail:local.detail || outcomeReason({kind:local.reason})};
  if(remote && !preferLocalActivity(latest,remote.activity,remote))latest=remote.activity?{...remote.activity,detail:remote.activity.detail || outcomeReason({kind:remote.activity.reason})}:remote.running?{state:'running'}:null;
  if(!latest && state.live)latest={state:'running'};
  return latest;
}
function renderChatStatus(){
  const badge=$('chat-run-state'),stream=$('chat-stream-state'),panel=$('chat-outcome');
  if(!badge || !stream || !panel)return;
  const outcome=currentChatOutcome();badge.hidden=!outcome;badge.textContent=chatStateLabels[outcome?.state] || '状态未知';badge.dataset.state=outcome?.state || 'unknown';
  const transport=!state.selected?'':!state.connected?'连接中断':{loading:'正在同步',recovering:'正在恢复连接',paused:'实时连接已暂停',suspended:'后台已暂停'}[state.view.phase] || '';
  stream.hidden=!transport;stream.textContent=transport;
  panel.hidden=!outcome || !['error','stopped','blocked'].includes(outcome.state);panel.dataset.state=outcome?.state || '';
  $('chat-outcome-title').textContent=outcome?.state==='error'?'当前轮次异常':outcome?.state==='stopped'?'当前轮次已停止':'当前轮次等待处理';
  $('chat-outcome-reason').textContent=outcome?.detail || outcomeReason({kind:outcome?.reason});
}
function observeSessionActivity(id, records, baseline = false) {
  if (!id) return;
  let changed=false;
  for (const record of records || []) {
    const event=record?.type==='event'?record.event:null, seq=event?.seq ?? record?.seq;
    if (!Number.isInteger(seq) || !['turn/start','turn/end'].includes(event?.type)) continue;
    const previous=state.sessionActivity.get(id);
    if(previous && previous.seq>=seq)continue;
    if(isChildSession(id)){if(Number.isInteger(event.data?.turn))childCheckpoint(id,`turn:${event.data.turn}`,event.type==='turn/start'?'running':'ended');continue;}
    const reason=event.data?.reason?.kind;
    const status=event.type==='turn/start'?'running':reason==='completed'?'ended':['error','interrupted','max-tokens'].includes(reason)?'error':reason==='blocked'?'blocked':reason==='aborted'?'stopped':'unknown';
    const activity={state:status,seq,reason,runKey:Number.isInteger(event.data?.turn)?`turn:${event.data.turn}`:undefined};
    state.sessionActivity.delete(id);state.sessionActivity.set(id,{...activity,baseline,detail:outcomeReason(event.data?.reason),statusVersion:state.activityInbox.status.get(id)?.version});
    if(state.sessionActivity.size>512)state.sessionActivity.delete(state.sessionActivity.keys().next().value);
    const row=state.sessions.find(item=>sessionId(item)===id);if(row)row.running=status==='running';
    rememberTerminal(row || {sessionId:id,title:selectedTitle(id)},activity);changed=true;
  }
  if(changed){renderRunningSessions();renderChatStatus();}
}
function preferLocalActivity(local,remote,status){
  if(!local)return false;
  const localTurn=/^turn:(\d+)$/.exec(local.runKey || ''),remoteTurn=/^turn:(\d+)$/.exec(status?.runKey || remote?.runKey || '');
  if(localTurn && remoteTurn && Number(localTurn[1])!==Number(remoteTurn[1]))return Number(localTurn[1])>Number(remoteTurn[1]);
  if(status?.version && (local.baseline || status.version!==local.statusVersion) && remote?.state==='error' && typeof remote.detail==='string' && !Number.isInteger(remote.seq))return false;
  if(status && !status.running && ['ended','error'].includes(remote?.state) && !Number.isInteger(remote.seq) && local.state==='running')return false;
  if(status?.runKey && local.runKey && status.runKey!==local.runKey && !(localTurn && remoteTurn))return !local.baseline && status.version===local.statusVersion;
  return !Number.isInteger(remote?.seq) || local.seq>=remote.seq;
}
function sessionRunState(row) {
  const id=sessionId(row),local=state.sessionActivity.get(id),status=state.activityInbox.status.get(id),remote=status?.activity || row.activity;
  if(preferLocalActivity(local,remote,status))return activityLabels[local.state]?local.state:null;
  if(status)return status.running?'running':activityLabels[status.activity?.state]?status.activity.state:null;
  if(remote && activityLabels[remote.state])return remote.state;
  return row.running===true?'running':null;
}
function activityRows(){
  const rows=[],listed=new Set(),pushed=new Set(),expired=[];
  for(const row of state.sessions){
    const id=sessionId(row);if(!id || listed.has(id) || isChildSession(id))continue;listed.add(id);
    const status=sessionRunState(row),source=state.activityInbox.status.get(id),local=state.sessionActivity.get(id),remote=source?.activity || row.activity;
    const activity=preferLocalActivity(local,remote,source)?local:remote;
    if(status==='running'){rows.push({row,status,key:null});pushed.add(id);}
    else if(['ended','error'].includes(status))rememberTerminal({...row,version:source?.version,runKey:source?.runKey},activity || {state:status});
  }
  for(const notice of state.activityInbox.pending.values())if(!isChildSession(notice.id)){
    // 同一会话只显示一行。正在运行的会话，其旧结束通知已过期：丢弃并清除持久化，避免它之后复活。
    // 状态未知（会话已不在列表中）的通知仍要保留，否则会丢信息。
    const running=rows.some(item=>item.status==='running' && sessionId(item.row)===notice.id);
    if(running){expired.push(notice.id);continue;}
    if(pushed.has(notice.id))continue;
    const row=state.sessions.find(item=>sessionId(item)===notice.id) || {sessionId:notice.id,title:notice.title,updatedAt:notice.updatedAt};
    pushed.add(notice.id);rows.push({row,status:notice.state,key:notice.key});
  }
  if(expired.length){for(const id of expired)state.activityInbox.pending.delete(id);saveActivityInbox();}
  return rows.sort((a,b)=>sessionActivity(b.row)-sessionActivity(a.row));
}
async function openActivityEntry(id,key){
  toggleMessageHub(false);
  const loaded=await selectSession(id);
  const pending=state.activityInbox.pending.get(id);
  if(loaded===true && state.selected===id && key && pending?.key===key){state.activityInbox.ack.set(id,pending);state.activityInbox.pending.delete(id);saveActivityInbox();renderRunningSessions();}
}
function updateMessageHub() {
  const hub=state.messageHub,rows=activityRows(),counts={running:0,error:0,ended:0};
  for(const row of rows)counts[row.status]++;
  const running=counts.running,plan=!$('plan-status').hidden,information=!$('feedback').hidden;
  const count=hub.approvals+hub.questions+Number(plan)+Number(information);
  $('running-count').textContent=String(rows.length);$('message-count').textContent=String(count);
  $('approval-dot').hidden=hub.approvals+hub.questions===0;$('message-hub-empty').hidden=count>0;
  $('message-hub-summary').textContent=hub.approvals+hub.questions?`${hub.approvals+hub.questions} 条待处理 · ${running} 个运行中`:running?`${running} 个运行中 · ${count} 条消息`:count?`${count} 条会话消息`:'运行与会话消息';
  if(counts.error || counts.ended)$('message-hub-summary').textContent=`${running} 个运行中 · ${counts.error} 个异常 · ${counts.ended} 个已结束待查看 · ${count} 条消息`;
  $('message-hub-toggle').setAttribute('aria-label',hub.approvals+hub.questions?`会话动态，有 ${hub.approvals+hub.questions} 条待处理消息`:'会话动态');
}
function renderRunningSessions() {
  const root=$('running-sessions');root.replaceChildren();const rows=activityRows();
  if(!rows.length)root.append(node('p','message-hub-empty','暂无运行、异常或待查看的结束记录'));
  const seen=new Set();
  for(const {row,status,key} of rows){
    const id=sessionId(row),unique=`${id}:${key || 'running'}`;if(seen.has(unique))continue;seen.add(unique);
    const workspace=state.workspaces.items.find(item=>item.sessionIds.includes(id));
    const entry=button('',()=>openActivityEntry(id,key),'running-session');
    entry.dataset.sessionId=id;if(key)entry.dataset.noticeKey=key;
    const copy=node('span','running-session-copy');copy.append(node('span','running-session-title',sessionTitle(row)),node('span','running-session-meta',`${workspace?.title || workspace?.path || '未归属工作区'}${key?' · 点击查看后归档':''}`));
    const badge=node('span',`running-session-state session-state-${status}`),dot=node('span','session-state-dot');dot.setAttribute('aria-hidden','true');
    const stale=status==='running' && state.sessionStatusSupported && Date.now()-state.activityInbox.lastRead>20000;
    badge.append(dot,node('span','',activityLabels[status]+(stale?' · 待同步':'')));badge.setAttribute('aria-label',`状态：${activityLabels[status]}`);entry.dataset.state=status;
    entry.append(copy,badge);root.append(entry);
  }
  updateMessageHub();
}
function adoptStatusSnapshot(result){
  if(!Array.isArray(result?.items))throw Error('会话状态格式无效');
  const inbox=state.activityInbox,previous=inbox.revision;
  const parse=value=>typeof value==='string'?/^(.*)\.(\d+)$/.exec(value):null;
  const before=parse(previous),after=parse(result.revision);
  if(before && after && before[1]===after[1] && Number(after[2])<Number(before[2]))return false;
  const next=new Map();
  for(const item of result.items){if(typeof item?.sessionId!=='string' || typeof item.running!=='boolean' || isChildSession(item.sessionId))continue;next.set(item.sessionId,item);rememberTerminal(item,item.activity);}
  inbox.status=next;inbox.revision=result.revision;return true;
}
async function refreshSessionStatus(force=false){
  const inbox=state.activityInbox;
  if(!state.sessionStatusSupported || !state.connected || document.hidden || inbox.busy || (!force && latencyNow()-inbox.lastAttempt<5000))return;
  inbox.busy=true;inbox.lastAttempt=latencyNow();const epoch=state.connectionEpoch;
  try{
    let tag;const result=await api.request('/api/session-status',{priority:3,scope:'main-status',requestKey:'main-status',headers:inbox.etag?{'If-None-Match':inbox.etag}:{},acceptNotModified:true,captureHeaders:headers=>{tag=headers?.get?.('etag');}});
    if(epoch!==state.connectionEpoch)return;
    if(result!==null){
      if(adoptStatusSnapshot(result))inbox.etag=tag || null;
    }
    inbox.lastRead=Date.now();renderRunningSessions();renderChatStatus();
  }catch(error){if(error.name!=='AbortError' && epoch===state.connectionEpoch)renderRunningSessions();}
  finally{inbox.busy=false;}
}
function startMessageDrawerDrag(event) {
  if (event.button !== undefined && event.button !== 0) return;
  const hub = state.messageHub;
  hub.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, wasOpen: hub.open, moved: false, delta: 0, target: event.currentTarget };
  hub.suppressClick = false; event.currentTarget?.setPointerCapture?.(event.pointerId);
}
function moveMessageDrawerDrag(event) {
  const hub = state.messageHub, drag = hub.drag; if (!drag || event.pointerId !== drag.id) return;
  const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
  if (!drag.moved && (Math.abs(dy) < 8 || Math.abs(dy) <= Math.abs(dx))) return;
  drag.moved = true; drag.delta = dy;
  if (!hub.open) toggleMessageHub(true);
  const panel = $('message-hub-panel'), distance = Math.max(80, Math.min(panel.getBoundingClientRect().height, 240));
  const progress = Math.max(0, Math.min(1, (drag.wasOpen ? 1 : 0) + dy / distance));
  panel.style.transform = `translateY(${-(1 - progress) * 40}px)`; panel.style.opacity = String(.4 + progress * .6);
  panel.style.clipPath = `inset(0 0 ${(1 - progress) * 100}% 0)`;
  event.preventDefault();
}
function endMessageDrawerDrag(event, cancel = false) {
  const hub = state.messageHub, drag = hub.drag; if (!drag || event.pointerId !== drag.id) return;
  hub.drag = null; hub.suppressClick = drag.moved;
  const panel = $('message-hub-panel'); panel.style.transform = ''; panel.style.opacity = ''; panel.style.clipPath = '';
  if (drag.moved) toggleMessageHub(cancel ? drag.wasOpen : drag.delta >= 32 ? true : drag.delta <= -32 ? false : drag.wasOpen);
  drag.target?.releasePointerCapture?.(event.pointerId);
}
function messageDrawerClick(close = false) {
  if (state.messageHub.suppressClick) { state.messageHub.suppressClick = false; return; }
  toggleMessageHub(close ? false : undefined);
}
function initializeMessageHub() {
  $('message-hub-toggle').addEventListener('click', () => messageDrawerClick());
  $('message-hub-close').addEventListener('click', () => messageDrawerClick(true));
  for (const id of ['message-hub-toggle', 'message-hub-close']) {
    const handle = $(id); handle.addEventListener('pointerdown', startMessageDrawerDrag); handle.addEventListener('pointermove', moveMessageDrawerDrag);
    handle.addEventListener('pointerup', event => endMessageDrawerDrag(event)); handle.addEventListener('pointercancel', event => endMessageDrawerDrag(event, true));
  }
  $('message-hub-pages').addEventListener('keydown', event => {
    if (event.target !== $('message-hub-pages') || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault(); messageHubTab(event.key === 'Home' ? 0 : event.key === 'End' ? 1 : event.key === 'ArrowLeft' ? 0 : 1);
  });
  $('message-hub-pages').addEventListener('scroll', () => { const pages = $('message-hub-pages'); if (pages.clientWidth > 0) messageHubTab(Math.round(pages.scrollLeft / pages.clientWidth), false); });
  document.addEventListener('keydown', event => { if (event.key === 'Escape' && state.messageHub.open) { toggleMessageHub(false); $('message-hub-toggle').focus(); } });
  document.addEventListener('pointerdown', event => { if (state.messageHub.open && !$('message-hub').contains(event.target)) toggleMessageHub(false); });
  window.addEventListener('resize', () => { if (state.messageHub.open) { const pages = $('message-hub-pages'); pages.scrollLeft = state.messageHub.page * pages.clientWidth; } });
  messageHubTab(0, false); toggleMessageHub(false); renderRunningSessions();
}
function feedback(text, source = '') { state.feedbackSource = text ? source : ''; $('feedback').textContent = text; $('feedback').hidden = !text; updateMessageHub(); }
function status(online, message) {
  const background = nativeShell() && state.tunnelOnline !== null;
  if (background && state.tunnelOnline === false) online = false;
  if (!online && !background) closeTools();
  const wasOnline = state.connected; state.connected = online; if (!online) { if (!background) { closeTaskBoard(); closeFiles(); closeChildControls(); } closeFeed(); if (state.jobsDialog) jobsStreamError(state.jobsDialog, false); }
  for (const id of ['status-dot', 'side-status']) $(id).className = `status-dot ${online ? 'online' : 'offline'}`;
  if (!online) { stopLatency(); $('status-text').textContent = background ? (state.tunnelRetrying ? '后台重连中…' : '连接已断开') : '服务不可用'; }
  else if (!wasOnline) { $('status-text').textContent = '测速中…'; probeLatency(); }
  $('side-status-text').textContent = online ? '服务可用' : '服务不可用';
  renderChatStatus();$('notice').hidden = online || background; $('notice-text').textContent = message || '连接已中断，请检查服务后重新连接。'; updateControls();
}
// Measures this device's HTTP round trip to the console (including an SSH tunnel).
state.latency = { generation: 0, pending: null, lastStarted: -Infinity };
function latencyNow() { return typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now(); }
function browserOnline() { return typeof navigator === 'undefined' || navigator.onLine !== false; }
function stopLatency() {
  const latency = state.latency; latency.generation++; latency.lastStarted = -Infinity;
  latency.pending?.cancel(); latency.pending = null;
}
async function probeLatency() {
  const latency = state.latency;
  if (!state.connected || document.hidden || !browserOnline() || latency.pending || latencyNow() - latency.lastStarted < 10000) return;
  const generation = latency.generation, controller = new AbortController(), started = latencyNow();
  latency.lastStarted = started;
  let timeout, cancel;
  const interrupted = new Promise((_, reject) => {
    cancel = () => { controller.abort(); reject(new Error('测速已取消')); };
    timeout = setTimeout(() => { controller.abort(); reject(new Error('测速超时')); }, 5000);
  });
  const ticket = { cancel }; latency.pending = ticket;
  const current = () => generation === latency.generation && latency.pending === ticket && state.connected && !document.hidden && browserOnline();
  try {
    const result = await Promise.race([api.request('/api/ping', { method: 'GET', cache: 'no-store', signal: controller.signal }), interrupted]);
    if (!current()) return;
    if (result?.managedDshGeneration !== undefined && result.managedDshGeneration !== state.managedDshGeneration && !state.reconnectPending) {
      status(false, 'DSH 正在重新连接…');
      void reconnect();
      return;
    }
    $('status-text').textContent = result?.ok === true ? `${Math.round(Math.max(0, latencyNow() - started))} ms` : '测速失败';
  } catch (error) { if (current()) $('status-text').textContent = error.status === 404 ? '需重启控制台' : '测速失败'; }
  finally { clearTimeout(timeout); if (latency.pending === ticket) latency.pending = null; }
}
const motion = { session: null, panel: null };
function reducedMotion() { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
function stopMotion(kind, target) {
  motion[kind]?.kill?.(); motion[kind]?.cancel?.(); motion[kind] = null;
  if (window.gsap) window.gsap.set(target, { clearProps: 'opacity,transform,visibility' });
}
function revealSurface(kind, target, distance = 10) {
  stopMotion(kind, target); if (reducedMotion()) return;
  if (window.gsap) {
    motion[kind] = window.gsap.fromTo(target, { opacity: 0, y: distance, scale: kind === 'panel' ? .975 : 1 }, { opacity: 1, y: 0, scale: 1, duration: kind === 'panel' ? .18 : .24, ease: 'power2.out', clearProps: 'opacity,transform,visibility' });
  } else if (target.animate) {
    motion[kind] = target.animate([{ opacity: 0, transform: `translateY(${distance}px)` }, { opacity: 1, transform: 'translateY(0)' }], { duration: 220, easing: 'cubic-bezier(.2,.7,.3,1)' });
  }
}
function layoutToolButtons() {
  const buttons = [...$('session-tools-panel').querySelectorAll('button')];
  const visible = buttons.filter(button => !button.hidden);
  for (const button of buttons) button.classList.remove('tools-wide');
  if (visible.length % 2) visible.at(-1).classList.add('tools-wide');
}
const floatingTools = { x: null, y: null, composerGap: 60, drag: null, suppressClick: false };
function toolViewport() {
  const width = window.innerWidth || 390, height = window.innerHeight || 844;
  const bounds = window.visualViewport, top = bounds?.offsetTop || 0;
  const bottom = bounds ? top + bounds.height : height;
  const rect = $('composer').getBoundingClientRect();
  const composerTop = Number.isFinite(rect.top) ? rect.top : bottom - 156;
  return { width, top, bottom, composerTop, safeBottom: Math.min(composerTop - 12, bottom - 8) };
}
function positionTools() {
  const { width, top, composerTop, safeBottom } = toolViewport();
  const root = $('floating-tools'); root.hidden = safeBottom - 48 < top + 8;
  floatingTools.x = Math.max(8, Math.min(floatingTools.x ?? width - 68, width - 56));
  floatingTools.y = Math.max(top + 8, Math.min(composerTop - floatingTools.composerGap, safeBottom - 48));
  root.style.setProperty('--tools-x', floatingTools.x + 'px'); root.style.setProperty('--tools-y', floatingTools.y + 'px');
  if (!$('session-tools-panel').hidden) {
    const panel = $('session-tools-panel'); panel.style.maxHeight = Math.max(0, safeBottom - top - 24) + 'px';
    const rect = panel.getBoundingClientRect();
    root.style.setProperty('--tools-panel-x', Math.max(12, Math.min(floatingTools.x - rect.width + 48, width - rect.width - 12)) + 'px');
    root.style.setProperty('--tools-panel-y', Math.max(top + 12, Math.min(floatingTools.y - rect.height - 8, safeBottom - rect.height - 12)) + 'px');
  }
}
function closeTools(restoreFocus = false) {
  stopMotion('panel', $('session-tools-panel'));
  $('session-tools-panel').hidden = true; $('tools-fab').setAttribute('aria-expanded', 'false');
  if (restoreFocus) $('tools-fab').focus();
}
function toggleTools() {
  if (floatingTools.suppressClick) { floatingTools.suppressClick = false; return; }
  const panel = $('session-tools-panel'); panel.hidden = !panel.hidden;
  $('tools-fab').setAttribute('aria-expanded', String(!panel.hidden)); layoutToolButtons(); positionTools();
  if (!panel.hidden) revealSurface('panel', panel, 6);
}
function startToolsDrag(event) {
  if (event.button !== undefined && event.button !== 0) return;
  positionTools(); floatingTools.suppressClick = false;
  floatingTools.drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: floatingTools.x, top: floatingTools.y, composerTop: toolViewport().composerTop, moved: false };
  $('tools-fab').setPointerCapture?.(event.pointerId);
}
function moveToolsDrag(event) {
  const drag = floatingTools.drag; if (!drag || event.pointerId !== drag.id) return;
  const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
  if (!drag.moved && Math.hypot(dx, dy) < 6) return;
  drag.moved = true; closeTools(); floatingTools.x = drag.left + dx;
  floatingTools.composerGap = Math.max(60, drag.composerTop - (drag.top + dy));
  positionTools(); event.preventDefault();
}
function endToolsDrag(event) {
  const drag = floatingTools.drag; if (!drag || drag.id !== event.pointerId) return;
  floatingTools.suppressClick = drag.moved; floatingTools.drag = null;
  $('tools-fab').releasePointerCapture?.(event.pointerId);
}
$('tools-fab').addEventListener('click', toggleTools);
$('tools-fab').addEventListener('pointerdown', startToolsDrag);
$('tools-fab').addEventListener('pointermove', moveToolsDrag);
$('tools-fab').addEventListener('pointerup', endToolsDrag);
$('tools-fab').addEventListener('pointercancel', endToolsDrag);
$('tools-fab').addEventListener('keydown', event => { if (event.key === 'Escape') closeTools(true); });
$('session-tools-panel').addEventListener('click', event => { if (event.target.closest?.('button')) closeTools(); });
document.addEventListener('pointerdown', event => { if (!$('floating-tools').contains(event.target)) closeTools(); });
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !$('session-tools-panel').hidden) { closeTools(true); event.preventDefault(); } });
window.addEventListener('resize', positionTools);
window.visualViewport?.addEventListener('resize', positionTools);
window.visualViewport?.addEventListener('scroll', positionTools);
if (typeof ResizeObserver !== 'undefined') new ResizeObserver(positionTools).observe($('composer'));
positionTools();
function updateControls() {
  const disabled = !state.connected || !state.selected || state.loading;
  $('prompt').disabled = !state.connected || !state.selected;
  $('session-summary').disabled = !state.selected;
  $('open-engine-picker').hidden = !state.piEnabled;
  $('open-engine-picker').disabled = !state.connected;
  for (const id of ['send', 'rename-session', 'fork-session', 'queue-toggle', 'open-commands', 'composer-commands', 'open-jobs', 'open-files']) $(id).disabled = disabled;
  // Cancellation stays available while a prompt submission is awaiting acknowledgement.
  $('stop').disabled = !state.connected || !state.selected || state.cancelling.has(state.selected);
  $('new-session').disabled = !state.connected || state.loading;
  $('open-task-board').disabled = !state.connected;
  $('clear-queue').disabled = disabled || !state.queue.length;
  $('load-older').disabled = state.paging || !state.connected;
  $('children-toggle').disabled = disabled || state.navigationPending;
  $('parent-session').disabled = !state.connected || state.navigationPending || !state.navigationTrail.length;
  for (const row of $('children-list').querySelectorAll('button')) row.disabled = !state.connected || state.loading || state.navigationPending;
  $('organize-session').disabled = disabled || !state.workspaces.groupingReady;
  if (state.organizationDialog) renderOrganization();
  if (state.commandDialog) updateCommandControls();
  if (state.childDialog) updateChildControls();
}
function showError(error) { if (error.name !== 'AbortError') status(false, error.message || '连接失败，请重新连接。'); }
function sessionId(item) { return String(item?.id ?? item?.sessionId ?? ''); }
function sessionEngine(id) { return id?.startsWith('pi:') ? 'pi' : 'dsh'; }
function inCurrentEngine(id) { return !state.engine || sessionEngine(id) === state.engine; }
const engineLabels = { dsh: 'DSH', pi: 'pi' };
const lastEngineSession = new Map();
function openEnginePicker(required = false) {
  const picker = $('engine-picker');
  if (!state.connected) return;
  closeTools();
  setSessionInfoOpen(false);
  picker.dataset.required = String(required);
  $('choose-pi').disabled = !state.piEnabled;
  $('cancel-engine-picker').hidden = required;
  $('console-app').hidden = true;
  picker.hidden = false;
  $('engine-picker-title').focus();
}
function closeEnginePicker(restoreFocus = false) {
  $('engine-picker').hidden = true;
  $('console-app').hidden = false;
  if (restoreFocus) $('tools-fab').focus();
}
function activateEngine(engine) {
  state.engine = engine;
  state.sessionView = 'normal';
  const pickerButton = $('open-engine-picker');
  pickerButton.textContent = `切换会话引擎 · ${engineLabels[engine]}`; pickerButton.hidden = !state.piEnabled;
}
async function chooseEngine(engine, options = {}) {
  if (!state.connected || (engine === 'pi' && !state.piEnabled)) return;
  if (!$('engine-picker').hidden) closeEnginePicker(true);
  if (engine === state.engine) return;
  if (state.selected) lastEngineSession.set(sessionEngine(state.selected), state.selected);
  activateEngine(engine);
  const remembered = lastEngineSession.get(engine);
  const target = remembered && state.sessions.some(item => sessionId(item) === remembered) ? remembered : sessionId(recentSessions()[0]);
  await selectSession(target || null, options);
}
$('open-engine-picker').addEventListener('click', () => openEnginePicker());
$('choose-dsh').addEventListener('click', () => switchEngineCard('dsh', $('engine-picker')));
$('choose-pi').addEventListener('click', () => switchEngineCard('pi', $('engine-picker')));
$('cancel-engine-picker').addEventListener('click', () => closeEnginePicker(true));
function sessionTitle(item) { return String(item?.projections?.values?.title || item?.title || item?.name || (item?.blank ? '新会话' : '未命名会话')); }
state.collapsedWorkspaces = new Set();
try { const saved = JSON.parse(localStorage.getItem(instanceStorageKey('dsh.collapsedWorkspaces')) || '[]'); if (Array.isArray(saved)) state.collapsedWorkspaces = new Set(saved.filter(key => typeof key === 'string')); } catch {}
function sessionActivity(item) {
  const value = item.updatedAt;
  const time = typeof value === 'number' ? value : typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) && time >= 0 ? time : 0;
}
const RECENT_SESSION_STORAGE_KEY = instanceStorageKey('dsh.recentSessions');
function readRecentSessionActivity() {
  const activity = new Map();
  try {
    const saved = JSON.parse(localStorage.getItem(RECENT_SESSION_STORAGE_KEY) || '[]');
    if (Array.isArray(saved)) for (const entry of saved) {
      if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || typeof entry.usedAt !== 'number' || !Number.isFinite(entry.usedAt) || entry.usedAt <= 0) continue;
      activity.set(entry.id, Math.max(activity.get(entry.id) || 0, entry.usedAt));
    }
  } catch {}
  return new Map([...activity].sort((a, b) => b[1] - a[1]).slice(0, 100));
}
state.recentSessionActivity = readRecentSessionActivity();
function rememberSessionActivity(id) {
  if (typeof id !== 'string' || !id.trim()) return;
  const latest = Math.max(0, ...state.recentSessionActivity.values());
  state.recentSessionActivity.set(id, Math.max(Date.now(), latest + 1));
  state.recentSessionActivity = new Map([...state.recentSessionActivity].sort((a, b) => b[1] - a[1]).slice(0, 100));
  try { localStorage.setItem(RECENT_SESSION_STORAGE_KEY, JSON.stringify([...state.recentSessionActivity].map(([id, usedAt]) => ({ id, usedAt })))); } catch {}
}
function recentSessions() {
  const archived = new Set(state.workspaces.archivedSessionIds), available = new Map();
  for (const item of state.sessions) {
    const id = sessionId(item);
    if (!id || !inCurrentEngine(id) || item.origin === 'subagent' || archived.has(id)) continue;
    if (!available.has(id) || sessionActivity(item) > sessionActivity(available.get(id))) available.set(id, item);
  }
  return [...available.values()].sort((a, b) => {
    const aUsed = state.recentSessionActivity.get(sessionId(a)) || 0, bUsed = state.recentSessionActivity.get(sessionId(b)) || 0;
    return bUsed - aUsed || sessionActivity(b) - sessionActivity(a) || sessionId(a).localeCompare(sessionId(b));
  }).slice(0, 3);
}
function renderRecentSessions() {
  if (state.selected) return;
  const root = $('recent-sessions'); if (!root) return;
  root.replaceChildren();
  const items = recentSessions();
  root.hidden = !items.length;
  for (const item of items) {
    const id = sessionId(item), workspace = state.workspaces.items.find(row => row.sessionIds.includes(id));
    const label = workspace ? [workspace.title, workspace.path].filter(Boolean).join(' · ') : item.cwd || '未归属工作区';
    const shortcut = button('', () => selectSession(id), 'recent-session'); shortcut.dataset.sessionId = id;
    shortcut.append(node('span', 'recent-session-title', sessionTitle(item)), node('span', 'recent-session-workspace', label));
    const usedAt = state.recentSessionActivity.get(id), updated = usedAt || sessionActivity(item);
    shortcut.append(node('span', 'recent-session-meta', updated ? `${usedAt ? '上次打开' : '最近更新'} · ${new Date(updated).toLocaleString('zh-CN')}` : '会话'));
    root.append(shortcut);
  }
}
function toggleWorkspaceGroup(key) {
  if (state.collapsedWorkspaces.has(key)) state.collapsedWorkspaces.delete(key); else state.collapsedWorkspaces.add(key);
  try { localStorage.setItem(instanceStorageKey('dsh.collapsedWorkspaces'), JSON.stringify([...state.collapsedWorkspaces])); } catch {}
  renderSessions();
  for (const heading of $('sessions').querySelectorAll('button')) if (heading.dataset.workspaceKey === key) { heading.focus(); break; }
}
function sessionWorkspaceGroups(items, workspaces, pinnedSessionIds) {
  const memberships = new Map(), groups = new Map(), seen = new Set();
  for (const workspace of workspaces) {
    for (const id of workspace.sessionIds) if (!memberships.has(id)) memberships.set(id, workspace);
  }
  const byId = new Map(items.map(item => [sessionId(item), item]));
  const ordered = [...pinnedSessionIds.map(id => byId.get(id)).filter(Boolean), ...items];
  for (const item of ordered) {
    const id = sessionId(item); if (seen.has(id)) continue; seen.add(id);
    const workspace = memberships.get(id), key = workspace?.workspaceId || '';
    if (!groups.has(key)) groups.set(key, { workspace, items: [] });
    groups.get(key).items.push(item);
  }
  const orderedGroups = [];
  for (const workspace of workspaces) {
    if (groups.has(workspace.workspaceId)) { orderedGroups.push(groups.get(workspace.workspaceId)); groups.delete(workspace.workspaceId); }
  }
  if (groups.has('')) orderedGroups.push(groups.get(''));
  const latest = group => group.items.reduce((time, item) => Math.max(time, sessionActivity(item)), 0);
  return orderedGroups.sort((a, b) => latest(b) - latest(a));
}
function renderSessions() {
  const root = $('sessions'); root.replaceChildren();
  const store = state.workspaces, archived = new Set(store.archivedSessionIds), pinned = new Set(store.pinnedSessionIds);
  const showingArchived = state.sessionView === 'archived';
  $('normal-sessions').setAttribute('aria-pressed', String(!showingArchived));
  $('archived-sessions').setAttribute('aria-pressed', String(showingArchived));
  const visible = state.sessions.filter(item => sessionId(item) && inCurrentEngine(sessionId(item)) && item.origin !== 'subagent' && archived.has(sessionId(item)) === showingArchived);
  if (!visible.length) {
    const message = nativeShell() && state.tunnelOnline === false && !state.sessions.length
      ? '连接控制台后加载会话。'
      : showingArchived ? '暂无已归档会话。' : '暂无会话，点击“新建会话”开始。';
    root.append(node('p', 'sidebar-empty', message));
  }
  for (const { workspace, items } of sessionWorkspaceGroups(visible, store.items, store.pinnedSessionIds)) {
    const key = workspace ? `workspace:${workspace.workspaceId}` : 'unassigned';
    const collapsed = state.collapsedWorkspaces.has(key);
    const heading = button('', () => toggleWorkspaceGroup(key), 'session-workspace-heading'); heading.dataset.workspaceId = workspace?.workspaceId || ''; heading.dataset.workspaceKey = key;
    heading.setAttribute('aria-expanded', String(!collapsed));
    heading.append(node('span', 'session-workspace-title', workspace ? workspace.title || workspace.path : '未归属工作区'));
    if (workspace) { const path = node('span', 'session-workspace-path', workspace.path); path.title = workspace.path; heading.title = workspace.path; heading.append(path); }
    heading.append(node('span', 'session-workspace-toggle', `${items.length} · ${collapsed ? '展开' : '收起'}`));
    root.append(heading);
    if (collapsed) continue;
    for (const item of items) {
      const id = sessionId(item);
      const el = button('', () => selectSession(id), `session${id === state.selected ? ' active' : ''}`); el.dataset.sessionId = id; el.dataset.running = String(item.running === true); el.setAttribute('aria-current', id === state.selected ? 'true' : 'false');
      const updated = item.updatedAt ? new Date(item.updatedAt) : null;
      const meta = item.running ? '运行中' : updated && !Number.isNaN(updated.getTime()) ? updated.toLocaleString('zh-CN') : '会话';
      // 引擎标签：只标注非 DSH 会话，避免给原有界面增加噪音
      const engineTag = typeof item.engine === 'string' && item.engine && item.engine !== 'dsh' ? `${item.engine} · ` : '';
      const name=node('span','session-name',`${engineTag}${sessionTitle(item)}`);name.title=`${engineTag}${sessionTitle(item)}`;
      const metadata=node('span','session-meta',`${pinned.has(id) ? '已置顶 · ' : ''}${meta}`);metadata.title=item.running?'运行中':updated && !Number.isNaN(updated.getTime())?`上次活跃：${updated.toLocaleString('zh-CN')}`:'暂无活跃时间';
      el.append(name,metadata);
      root.append(el);
    }
  }
  renderRecentSessions(); renderRunningSessions();
}
function validSessionIds(value) { return Array.isArray(value) && value.every(id => typeof id === 'string' && id.trim().length > 0) && new Set(value).size === value.length; }
function adoptGrouping(data, ticket, epoch, manual = false, catalogEpoch = state.workspaces.epoch) {
  const store = state.workspaces;
  if (ticket !== store.groupingRequest || epoch !== store.groupingEpoch || catalogEpoch !== store.epoch) return false;
  if (!validSessionIds(data?.pinnedSessionIds) || !validSessionIds(data?.archivedSessionIds)) throw new Error('会话分组格式无效');
  if (!Array.isArray(data.items) || !data.items.every(workspaceRow)) throw new Error('工作区列表格式无效');
  store.items = data.items;
  store.pinnedSessionIds = data.pinnedSessionIds; store.archivedSessionIds = data.archivedSessionIds; store.groupingReady = true;
  if (manual) for (const [id, operation] of store.organization) if (operation.uncertain && !operation.busy) store.organization.set(id, { message: '已刷新，请核对会话分组后再操作。' });
  renderSessions(); updateControls(); return true;
}
async function loadGrouping(manual = false, background = false) {
  const store = state.workspaces, ticket = ++store.groupingRequest, epoch = store.groupingEpoch, catalogEpoch = store.epoch;
  try { return adoptGrouping(await api.request('/api/workspaces',{priority:background?3:1,scope:'catalog',requestKey:background?'workspace-catalog':undefined}), ticket, epoch, manual, catalogEpoch); }
  catch (error) {
    if (ticket === store.groupingRequest && epoch === store.groupingEpoch) feedback(`会话分组加载失败：${error.message}。请刷新会话列表检查。`);
    return false;
  }
}
function renderOrganization() {
  const dialog = state.organizationDialog; if (!dialog) return;
  const store = state.workspaces, operation = store.organization.get(dialog.id);
  const archived = store.archivedSessionIds.includes(dialog.id), pinned = store.pinnedSessionIds.includes(dialog.id);
  const locked = !state.connected || !store.groupingReady || [...store.organization.values()].some(item => item.busy) || Boolean(operation?.uncertain);
  $('organization-session-name').textContent = selectedTitle(dialog.id);
  $('pin-session').textContent = pinned ? '取消置顶' : '置顶会话'; $('pin-session').disabled = locked;
  $('archive-session').hidden = archived; $('archive-session').disabled = locked;
  $('restore-session').hidden = !archived; $('restore-session').disabled = locked;
  $('archive-confirmation').hidden = archived || !dialog.confirming;
  $('confirm-archive-session').disabled = locked; $('cancel-archive-session').disabled = Boolean(operation?.busy);
  $('organization-status').textContent = operation?.message || (archived ? '此会话已归档，可显式恢复到会话列表。' : '置顶会话按主机保存的顺序显示。');
}
function openOrganization() {
  if (!state.connected || !state.selected || !state.workspaces.groupingReady) return;
  state.organizationDialog = { id: state.selected, confirming: false }; renderOrganization(); $('organization-dialog').showModal();
}
function closeOrganization() { $('organization-dialog').close(); state.organizationDialog = null; }
async function organizeSession(action) {
  const dialog = state.organizationDialog, store = state.workspaces;
  if (!dialog || !state.connected || !store.groupingReady || !['pin', 'unpin', 'archive', 'restore'].includes(action)) return;
  const id = dialog.id, previous = store.organization.get(id);
  if ([...store.organization.values()].some(item => item.busy) || previous?.uncertain || (action === 'archive' && !dialog.confirming)) return;
  const field = action === 'pin' || action === 'unpin' ? 'pinnedSessionIds' : 'archivedSessionIds';
  const includesTarget = action === 'pin' || action === 'archive';
  const operation = { busy: true, message: '正在保存会话分组…' }; store.organization.set(id, operation); store.groupingEpoch++; renderOrganization();
  try {
    const result = await api.post(`/api/sessions/${encodeURIComponent(id)}/organize`, { action });
    if (!validSessionIds(result?.[field]) || result[field].includes(id) !== includesTarget) { const error = new Error('服务器未确认会话分组结果'); error.uncertain = true; throw error; }
    store.groupingEpoch++; store[field] = result[field];
    operation.message = { pin: '会话已置顶。', unpin: '已取消置顶。', archive: '会话已归档。', restore: '会话已恢复。' }[action];
    dialog.confirming = false; renderSessions();
  } catch (error) {
    store.groupingEpoch++; operation.uncertain = Boolean(error.uncertain || !error.status);
    operation.message = operation.uncertain ? '操作结果无法确认。请刷新会话列表检查结果；不会自动重试，请勿重复提交。' : `操作未被接受：${error.message}`;
  } finally { operation.busy = false; if (state.organizationDialog === dialog) renderOrganization(); updateControls(); }
}
// Every file/directory target owns one abort signal and one request generation.
state.filesDialog = null;
const MAX_FILE_CHARACTERS = 1024 * 1024;
function filesCurrent(dialog, ticket) { return state.filesDialog === dialog && state.selected === dialog.id && state.connected && dialog.request === ticket; }
function closeFiles() {
  const dialog = state.filesDialog; if (!dialog) return;
  dialog.abort?.abort(); dialog.request++; state.filesDialog = null; $('files-dialog').close(); $('open-files').focus();
}
function updateFileControls() {
  const dialog = state.filesDialog; if (!dialog) return;
  const busy = dialog.busy, page = dialog.page;
  $('files-root').disabled = !dialog.path;
  $('files-back').disabled = !dialog.path;
  $('files-refresh').disabled = busy && dialog.kind === 'directory';
  $('files-first').disabled = busy || !dialog.file || !page || page.offset === 1;
  $('files-prev').disabled = busy || !page || page.offset <= 1;
  $('files-next').disabled = busy || !page || page.eof || page.lines <= 0;
  for (const row of $('files-list').querySelectorAll('button')) row.disabled = row.dataset.entryType === 'other' || (busy && dialog.kind === 'directory');
}
function fileError(error) {
  return `无法读取：${error.message || '请稍后重试。'}`;
}
function startFileRequest(dialog, kind) {
  dialog.abort?.abort(); dialog.abort = new AbortController(); dialog.kind = kind; dialog.busy = true;
  const ticket = ++dialog.request; updateFileControls(); return ticket;
}
async function openFileDirectory(path) {
  const dialog = state.filesDialog; if (!dialog || !state.connected) return;
  const ticket = startFileRequest(dialog, 'directory');
  dialog.file = null; dialog.page = null; dialog.version = null;
  $('files-detail').hidden = true; $('files-text').textContent = ''; $('files-directory-status').textContent = '正在加载目录…';
  $('files-truncated').hidden = true; updateFileControls();
  try {
    const data = await api.request(`/api/sessions/${encodeURIComponent(dialog.id)}/directory?${new URLSearchParams({ path })}`, { signal: dialog.abort.signal });
    if (!filesCurrent(dialog, ticket)) return;
    if (typeof data?.path !== 'string' || !Array.isArray(data.entries)) throw new Error('目录数据格式无效');
    dialog.path = data.path; dialog.entries = data.entries;
    $('files-path').textContent = data.path || '（根目录）'; $('files-list').replaceChildren();
    for (const entry of data.entries) {
      if (!entry || typeof entry.name !== 'string' || !['file', 'directory', 'other'].includes(entry.type)) continue;
      const relative = data.path ? data.path + '/' + entry.name : entry.name;
      const row = button('', () => { if (state.filesDialog !== dialog || dialog.path !== data.path || dialog.entries !== data.entries || (dialog.busy && dialog.kind === 'directory')) return; return entry.type === 'directory' ? openFileDirectory(relative) : entry.type === 'file' ? openFileEntry(relative) : undefined; }, 'file-entry');
      row.dataset.entryType = entry.type;
      row.append(node('span', '', entry.name), node('small', '', entry.type === 'directory' ? '目录' : entry.type === 'file' ? `文件${Number.isFinite(entry.size) ? ' · ' + entry.size + ' 字节' : ''}` : '不支持预览'));
      $('files-list').append(row);
    }
    $('files-truncated').hidden = !data.truncated; $('files-directory-status').textContent = data.entries.length ? '' : '此目录为空。';
  } catch (error) { if (filesCurrent(dialog, ticket) && error.name !== 'AbortError') $('files-directory-status').textContent = fileError(error); }
  finally { if (filesCurrent(dialog, ticket)) { dialog.busy = false; updateFileControls(); } }
}
async function openFileEntry(path, offset = 1) {
  const dialog = state.filesDialog; if (!dialog || !state.connected) return;
  // Only callers created from the current directory listing may select a file.
  if (path !== dialog.file && !dialog.entries.some(entry => entry.type === 'file' && (dialog.path ? dialog.path + '/' + entry.name : entry.name) === path)) return;
  const sameFile = path === dialog.file, previousVersion = sameFile ? dialog.version : null;
  const ticket = startFileRequest(dialog, 'file'); dialog.file = path;
  if (!sameFile) { dialog.page = null; dialog.version = null; }
  $('files-detail').hidden = false; $('files-name').textContent = path; $('files-status').textContent = '正在读取文件…';
  $('files-text').textContent = ''; $('files-page').textContent = ''; $('files-version-warning').hidden = true; updateFileControls();
  try {
    const data = await api.request(`/api/sessions/${encodeURIComponent(dialog.id)}/file?${new URLSearchParams({ path, offset: String(offset) })}`, { signal: dialog.abort.signal });
    if (!filesCurrent(dialog, ticket)) return;
    if (typeof data?.text !== 'string' || !Number.isSafeInteger(data.offset) || data.offset !== offset || data.offset < 1 || !Number.isSafeInteger(data.lines) || data.lines < 0 || data.lines > 200 || typeof data.eof !== 'boolean' || typeof data.version !== 'string') throw new Error('文件数据格式无效');
    dialog.page = { offset: data.offset, lines: data.lines, eof: data.eof }; dialog.version = data.version;
    $('files-version-warning').hidden = previousVersion === null || previousVersion === data.version;
    $('files-text').textContent = data.text.slice(0, MAX_FILE_CHARACTERS);
    $('files-status').textContent = data.text.length > MAX_FILE_CHARACTERS ? '本页显示已截断至 1 Mi 字符。' : '只读预览';
    $('files-page').textContent = data.lines ? `第 ${data.offset}–${data.offset + data.lines - 1} 行${data.eof ? ' · 文件结束' : ''}` : '无更多内容 · 文件结束';
  } catch (error) { if (filesCurrent(dialog, ticket) && error.name !== 'AbortError') { dialog.page = null; $('files-status').textContent = fileError(error); } }
  finally { if (filesCurrent(dialog, ticket)) { dialog.busy = false; updateFileControls(); } }
}
function openFiles() {
  if (!state.connected || !state.selected || state.loading) return;
  closeFiles(); state.filesDialog = { id: state.selected, path: '', entries: [], request: 0, busy: false, file: null, page: null, version: null };
  $('files-list').replaceChildren(); $('files-path').textContent = '（根目录）'; $('files-dialog').showModal(); return openFileDirectory('');
}
function selectedTitle(id = state.selected) {
  const item = state.sessions.find(row => sessionId(row) === id);
  return item ? sessionTitle(item) : state.knownLabels.get(id) || '未命名会话';
}
function hideChildren() {
  $('children-panel').hidden = true; $('children-toggle').setAttribute('aria-expanded', 'false');
}
// Child sessions are not catalog cards. Their checkpoints and visited transcript
// cache have a separate lifecycle; one foreground visit owns one snapshot stream.
state.childAccess = { known:new Set(), checkpoints:new Map(), snapshots:new Map(), view:null };
function registerChild(id,label) {
  if(typeof id!=='string' || !id)return;
  state.childAccess.known.add(id);state.sessionActivity.delete(id);
  if(state.sessions.some(row=>sessionId(row)===id)){
    const row=state.sessions.find(row=>sessionId(row)===id);
    if(typeof row.running==='boolean' && !state.childAccess.checkpoints.has(id))state.childAccess.checkpoints.set(id,{runKey:'baseline',state:row.running?'running':'ended',updates:1});
    state.sessions=state.sessions.filter(row=>sessionId(row)!==id);
    if(state.sessionCatalog?.data)state.sessionCatalog.data={...state.sessionCatalog.data,items:state.sessionCatalog.data.items.filter(row=>sessionId(row)!==id)};
    renderSessions();
  }
  if(typeof label==='string' && label)state.knownLabels.set(id,label);
}
function isChildSession(id) {
  return state.childAccess.known.has(id) || state.sessions.some(row=>sessionId(row)===id && (row.origin==='subagent' || row.projections?.values?.subagent));
}
function childCheckpoint(id,runKey,status) {
  registerChild(id);if(!['running','ended'].includes(status))return;
  const previous=state.childAccess.checkpoints.get(id);
  const turnNumber=key=>/^turn:\d+$/.test(key || '')?Number(key.slice(5)):null;
  if(previous && turnNumber(runKey)!==null && turnNumber(previous.runKey)!==null && turnNumber(runKey)<turnNumber(previous.runKey))return;
  // Neither progress nor repeated summary transmissions consume an update.
  if(previous?.runKey===runKey && (previous.state==='ended' || previous.state===status))return;
  const entry=previous?.runKey===runKey?{...previous}:{runKey,updates:0};
  entry.state=status;entry.updates++;state.childAccess.checkpoints.set(id,entry);
}
function adoptChildCatalog(data) {
  for(const id of data.knownChildIds || [])registerChild(id);
  for(const item of data.items || []){
    for(const child of item.projections?.values?.subagentCatalog || [])registerChild(child?.id,child?.label);
    if(item.origin==='subagent' || item.projections?.values?.subagent)registerChild(sessionId(item),sessionTitle(item));
  }
  for(const child of data.childStates || [])if(typeof child?.sessionId==='string' && typeof child.runKey==='string')childCheckpoint(child.sessionId,child.runKey,child.state);
  // Compatibility with an older console: extract only checkpoints, then discard
  // child cards and all their projections from the browser catalog cache.
  for(const row of data.items || [])if(isChildSession(sessionId(row))){
    const turn=row.projections?.values?.turnOutline?.at(-1)?.turn;
    const old=state.childAccess.checkpoints.get(sessionId(row));
    const key=Number.isInteger(turn)?`turn:${turn}`:old?.runKey || 'baseline';
    if(typeof row.running==='boolean')childCheckpoint(sessionId(row),key,row.running?'running':'ended');
  }
  return data.items.filter(row=>!isChildSession(sessionId(row)));
}
function rememberChildSnapshot() {
  const view=state.childAccess.view;
  if(!view || view.id!==state.selected || !Number.isInteger(state.cursor))return;
  const attempt=state.live?{...state.live,stream:[...state.live.blocks].map(([index,text])=>({type:'text-chunks',index,texts:[text]}))}:undefined;
  if(attempt)delete attempt.blocks;
  const snapshot={records:state.records,cursor:state.cursor,hasMore:state.hasMore,projections:{asOfSeq:state.projectionSeq,values:state.projectionValues},assistantStream:{revision:state.assistantRevision,activeAttempt:attempt}};
  state.childAccess.snapshots.delete(view.id);state.childAccess.snapshots.set(view.id,snapshot);
  while(state.childAccess.snapshots.size>6)state.childAccess.snapshots.delete(state.childAccess.snapshots.keys().next().value);
}
function leaveChildView() {
  rememberChildSnapshot();const view=state.childAccess.view;
  view?.settle?.(false);state.childAccess.view=null;
}
function beginChildVisit(id, force = false) {
  const previous=state.childAccess.view;
  if(!force && previous?.id===id && previous.phase==='loading')return previous;
  leaveChildView();
  const view={id,phase:'loading',snapshotStarted:false,snapshots:0};
  view.pending=new Promise(resolve=>{view.settle=value=>{if(!view.settle)return;view.settle=null;resolve(value);};});
  state.childAccess.view=view;return view;
}
async function loadChildVisit(id) {
  const view=state.childAccess.view;
  if(!view || view.id!==id || state.selected!==id)return false;
  if(view.snapshotStarted)return view.pending;
  const cached=state.childAccess.snapshots.get(id);
  if(cached){adoptSnapshot(cached,true);feedback('正在显示本地缓存，等待实时连接…');}
  if(typeof EventSource==='undefined'){
    view.snapshotStarted=true;
    try{const data=await api.history(id);if(state.childAccess.view!==view || state.selected!==id)return false;view.snapshots++;adoptSnapshot(data);view.phase='cached';view.settle?.(true);return true;}
    catch(error){view.phase='error';view.settle?.(false);throw error;}
  }
  openFeed();return view.pending;
}
function childEntries() {
  const catalog = state.projectionValues.subagentCatalog;
  if(Array.isArray(catalog))for(const child of catalog)registerChild(child?.id,child?.label);
  return Array.isArray(catalog) ? catalog.filter(entry => entry && typeof entry.id === 'string' && entry.id && entry.id !== state.selected) : [];
}
function renderChildren() {
  const entries = childEntries(), root = $('children-list'); root.replaceChildren();
  $('children-count').textContent = String(entries.length);
  if (!entries.length) root.append(node('p', 'helper', '当前会话暂无子智能体。'));
  for (const child of entries) {
    const label = typeof child.label === 'string' && child.label ? child.label : child.id;
    const row = button('', () => openChild(child.id), 'child-session'); row.dataset.sessionId = child.id;
    const checkpoint = state.childAccess.checkpoints.get(child.id);
    const mode = new Map([['one-shot', '单次任务'], ['external', '外部代理'], ['continuable', '可继续会话'], ['unknown', '类型未知']]).get(child.mode) || '类型未知';
    row.append(node('strong', '', label), node('span', 'child-meta', mode + ' · ' + (checkpoint?.state === 'running' ? '运行中' : checkpoint?.state === 'ended' ? '已结束' : '状态未知')));
    row.disabled = !state.connected || state.navigationPending;
    const group = node('div', 'child-row'); group.append(row);
    if (child.mode === 'continuable') {
      const parentId = state.selected;
      const controls = button('控制', () => openChildControls(parentId, child.id), 'child-controls');
      controls.dataset.sessionId = child.id; controls.setAttribute('aria-label', `控制子智能体 ${label}`); controls.setAttribute('aria-haspopup', 'dialog');
      controls.disabled = !state.connected || state.loading || state.navigationPending; group.append(controls);
    }
    root.append(group);
  }
  const parent = state.navigationTrail.at(-1);
  $('parent-session').hidden = !parent;
  $('parent-session').textContent = parent ? '← 返回父会话 · ' + (state.knownLabels.get(parent) || selectedTitle(parent)) : '← 返回父会话';
  if (state.childDialog) updateChildControls();
}
function childKey(parentId, childId) { return JSON.stringify([parentId, childId]); }
function currentChildEntry(parentId, childId) {
  return parentId === state.selected && childEntries().find(entry => entry.id === childId && entry.mode === 'continuable');
}
function childDialogCurrent(dialog) { return state.childDialog === dialog && state.selected === dialog.parentId && state.generation === dialog.generation; }
function childDraft(key) { return state.childDrafts.get(key) || { text: '', delivery: 'queue' }; }
function closeChildControls() { $('child-control-dialog').close(); state.childDialog = null; }
function updateChildControls() {
  const dialog = state.childDialog; if (!dialog) return;
  const available = state.connected && !state.loading && currentChildEntry(dialog.parentId, dialog.childId);
  const operations = state.childOperations.get(dialog.key) || {};
  const busy = Boolean(operations.prompt?.busy || operations.interrupt?.busy);
  const promptLocked = !available || busy || operations.prompt?.uncertain;
  $('child-prompt').disabled = Boolean(promptLocked); $('child-delivery').disabled = Boolean(promptLocked);
  $('send-child-prompt').disabled = Boolean(promptLocked);
  $('prepare-child-interrupt').disabled = Boolean(!available || busy || operations.interrupt?.uncertain);
  $('confirm-child-interrupt').disabled = $('prepare-child-interrupt').disabled;
  $('cancel-child-interrupt').disabled = busy;
  $('child-interrupt-confirmation').hidden = !dialog.confirming;
  $('child-control-status').textContent = ['prompt', 'interrupt'].map(action => operations[action]?.message).filter(Boolean).join('\n') || (available ? '仅支持文字。发送与中断均需明确点击；中断被受理不代表子智能体已经停止。' : '当前子智能体不再可控制，请检查父会话的最新列表。');
}
function openChildControls(parentId, childId) {
  const child = currentChildEntry(parentId, childId);
  if (!child || !state.connected || state.loading || state.navigationPending) return;
  const key = childKey(parentId, childId), draft = childDraft(key);
  state.childDialog = { parentId, childId, key, generation: state.generation, confirming: false };
  $('child-control-name').textContent = typeof child.label === 'string' && child.label ? child.label : childId;
  $('child-control-id').textContent = childId;
  $('child-prompt').value = draft.text; $('child-delivery').value = draft.delivery;
  updateChildControls(); $('child-control-dialog').showModal();
}
function saveChildDraft() {
  const dialog = state.childDialog; if (!dialog || !childDialogCurrent(dialog)) return;
  state.childDrafts.set(dialog.key, { text: $('child-prompt').value, delivery: $('child-delivery').value });
}
async function childWrite(action, event) {
  event?.preventDefault(); if (!['prompt', 'interrupt'].includes(action)) return; const dialog = state.childDialog;
  if (!dialog || !childDialogCurrent(dialog) || !state.connected || state.loading || !currentChildEntry(dialog.parentId, dialog.childId)) return;
  const operations = state.childOperations.get(dialog.key) || {};
  if (operations.prompt?.busy || operations.interrupt?.busy || operations[action]?.uncertain || (action === 'interrupt' && !dialog.confirming)) return;
  saveChildDraft(); const draft = childDraft(dialog.key), text = draft.text, delivery = draft.delivery;
  if (action === 'prompt' && (!text.trim() || text.length > 16000 || !['queue', 'steer'].includes(delivery))) {
    $('child-control-status').textContent = '请输入 1–16000 字符的文字，并明确选择排队或引导。'; return;
  }
  const operation = { busy: true, message: action === 'prompt' ? '正在提交文字…' : '正在请求中断…' };
  operations[action] = operation; state.childOperations.set(dialog.key, operations); updateChildControls();
  try {
    const result = await api.post(`/api/sessions/${encodeURIComponent(dialog.parentId)}/children/${encodeURIComponent(dialog.childId)}/${action}`, action === 'prompt' ? { text, delivery } : {});
    if (action === 'prompt' ? typeof result?.messageId !== 'string' || !result.messageId.trim() : result?.accepted !== true) {
      const error = new Error('服务器未确认操作结果'); error.uncertain = true; throw error;
    }
    operation.message = action === 'prompt' ? '文字已受理；请查看子会话历史核对。' : '中断请求已受理；受理不代表已经停止，请检查子会话状态。';
    // Compare the draft object too: an edit followed by reverting the text is still an edit.
    if (action === 'prompt' && state.childDrafts.get(dialog.key) === draft) {
      state.childDrafts.set(dialog.key, { text: '', delivery });
      const visible = state.childDialog;
      if (visible?.key === dialog.key) $('child-prompt').value = '';
    }
    dialog.confirming = false;
  } catch (error) {
    operation.uncertain = Boolean(error.uncertain || !error.status || error.status >= 500);
    operation.message = operation.uncertain ? '结果无法确认，此操作已锁定且不会重试。请先打开子会话历史检查，再重新加载页面；关闭或重新打开此对话框不会解锁。' : `操作未被接受：${error.message}`;
    dialog.confirming = false;
  } finally {
    operation.busy = false;
    if (childDialogCurrent(dialog)) updateChildControls();
    if (!state.connected) closeChildControls();
  }
}
async function openChild(id) {
  if (!state.connected || state.navigationPending || !state.selected) return;
  const child = childEntries().find(entry => entry.id === id); if (!child || state.navigationTrail.includes(id)) return;
  state.knownLabels.set(state.selected, selectedTitle());
  state.knownLabels.set(id, typeof child.label === 'string' && child.label ? child.label : id);
  state.navigationTrail.push(state.selected);
  return selectSession(id, { preserveTrail: true });
}
async function returnToParent() {
  if (!state.connected || state.navigationPending || !state.navigationTrail.length) return;
  return selectSession(state.navigationTrail.pop(), { preserveTrail: true });
}
function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => typeof part === 'string' ? part : (part?.type === 'text' && typeof part.text === 'string' ? part.text : '')).join('');
  return content?.type === 'text' && typeof content.text === 'string' ? content.text : '';
}
function reasoningBlocks(content) {
  if (!Array.isArray(content)) return [];
  return content.map(part => part?.type === 'reasoning' && typeof part.text === 'string' ? part.text.trim() : '').filter(text => text);
}
function recordText(record) {
  const event = record?.type === 'event' ? record.event : null;
  if (!event || !['user/message', 'assistant/message'].includes(event.type)) return '';
  return contentText(event.type === 'user/message' ? event.data?.content : event.data?.message?.content);
}
const markdownCache = new Map(); let markdownCacheSize = 0;
let markdownParser;
function escapeMarkdownHtml(text) { return String(text).replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character])); }
async function copyCodeText(text) {
  try { if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; } } catch {}
  const input = document.createElement('textarea'), focus = document.activeElement;
  input.value = text; input.readOnly = true; input.style.position = 'fixed'; input.style.left = '-10000px'; input.style.top = '0'; input.setAttribute('aria-hidden','true');
  document.body.append(input);
  try { input.select(); if (!document.execCommand('copy')) throw new Error('clipboard unavailable'); }
  finally { input.remove(); focus?.focus?.({ preventScroll:true }); }
}

const formulaCache = new Map(), formulaFailures = new Set(); let formulaCacheSize = 0;
function mathDelimiterToken(source, block = false) {
  const delimiters = block ? [['$$','$$',true],['\\[','\\]',true]] : [['$$','$$',true],['\\[','\\]',true],['\\(','\\)',false],['$','$',false]];
  for (const [open,close,display] of delimiters) {
    if (!source.startsWith(open)) continue;
    if (open === '$' && (/\s/.test(source[1] || '') || source[1] === '$' || !source[1])) return;
    let end = open.length;
    while ((end = source.indexOf(close,end)) >= 0) {
      let slashes = 0; for (let i=end-1;i>=0 && source[i]==='\\';i--) slashes++;
      if (slashes % 2) { end += close.length; continue; }
      const text = source.slice(open.length,end);
      if (open === '$' && (text.includes('\n') || /\s$/.test(text) || /^\d/.test(source.slice(end+1)))) return;
      return { type:block?'mathBlock':'mathInline',raw:source.slice(0,end+close.length),text,display,closed:true };
    }
    // Keep unfinished LaTeX literal while it streams; don't let Markdown eat its slashes.
    if (open !== '$') return {type:block?'mathBlock':'mathInline',raw:source,text:source.slice(open.length),display,closed:false};
  }
}
function mathExtension(name, level) {
  return { name, level, start(source) { const index=source.search(level==='block' ? /(?:^|\n)(?=\$\$|\\\[)/ : /\$|\\[([]/); return index < 0 ? undefined : index; },
    tokenizer(source) {
      if (level === 'block' && !/^(?:\$\$|\\\[)/.test(source)) return;
      return mathDelimiterToken(source,level==='block');
    },
    renderer(token) {
      if (!token.closed) return escapeMarkdownHtml(token.raw);
      const tag = level==='block'?'div':'span';
      return `<${tag} class="math-source">${escapeMarkdownHtml(token.raw)}</${tag}>`;
    }
  };
}
function formulaMarkup(source, display) {
  const key = `${display ? 1 : 0}:${source}`;
  if (formulaCache.has(key)) return formulaCache.get(key);
  if (source.length > 16000) throw Error('formula too long');
  if (formulaFailures.has(key)) throw Error('unsupported formula');
  let html;
  try { html = globalThis.katex.renderToString(source,{displayMode:display,output:'htmlAndMathml',throwOnError:true,trust:false,strict:'ignore',maxExpand:200,maxSize:20,macros:{}}); }
  catch (error) { formulaFailures.add(key); if(formulaFailures.size>120)formulaFailures.delete(formulaFailures.values().next().value);throw error; }
  if (html.length + key.length <= 1000000) {
    formulaCache.set(key,html); formulaCacheSize += key.length+html.length;
    while (formulaCache.size>120 || formulaCacheSize>2000000) { const [old,value]=formulaCache.entries().next().value;formulaCache.delete(old);formulaCacheSize-=old.length+value.length; }
  }
  return html;
}
function renderFormulas(element,key, index=0) {
  if (!globalThis.katex?.renderToString) return;
  for (const placeholder of element.querySelectorAll('.math-source')) {
    const token=mathDelimiterToken(placeholder.textContent);if(!token?.closed)continue;
    const formula=node(token.display?'div':'span',token.display?'markdown-math-block':'markdown-math-inline');
    try {
      if(index>=120)throw Error('formula limit');
      globalThis.ensureMathFonts?.()?.catch?.(()=>{});
      // KaTeX is trusted code with trust:false; model HTML never enters this path.
      // Apply its layout styles through CSSOM after insertion to respect the existing CSP.
      const template=document.createElement('template');template.innerHTML=formulaMarkup(token.text,token.display).replace(/ style="/g,' data-katex-style="');
      const styles=[];
      for(const part of template.content.querySelectorAll('[data-katex-style]')) {styles.push([part,part.getAttribute('data-katex-style')]);part.removeAttribute('data-katex-style');}
      formula.append(template.content);
      placeholder.replaceWith(formula);
      for(const [part,css] of styles) {
        for(const declaration of css.split(';')) {const colon=declaration.indexOf(':');if(colon>0)part.style.setProperty(declaration.slice(0,colon).trim(),declaration.slice(colon+1).trim());}
      }
      if(token.display) {
        formula.dataset.scrollKey=`${key}:math:${index}`;formula.tabIndex=0;formula.setAttribute('role','region');formula.setAttribute('aria-label','数学公式，可左右滚动');
        const copy=button('复制公式',async()=>{try{await copyCodeText(token.text);copy.textContent='已复制';}catch{copy.textContent='复制失败';}},'markdown-math-copy');copy.setAttribute('aria-label','复制公式 LaTeX');
        const frame=node('div','markdown-math-frame');formula.replaceWith(frame);frame.append(copy,formula);
      }
    } catch {
      formula.className='math-fallback';formula.textContent=token.raw;formula.title='公式暂无法排版，已保留原始 LaTeX';placeholder.replaceWith(formula);
    }
    index++;
  }
}
// Parsing and sanitization always see the entire message: references and unfinished
// lists/fences can change earlier blocks as more text arrives.
function sanitizedMarkdown(text) {
  const purifier = globalThis.DOMPurify, marked = globalThis.marked;
  if (!marked?.Marked || purifier?.isSupported !== true || typeof purifier.sanitize !== 'function' || text.length > 500000) return;
  let clean = markdownCache.get(text);
  if (clean === undefined) {
    markdownParser ||= new marked.Marked({ gfm:true, breaks:false, extensions:[mathExtension('mathBlock','block'),mathExtension('mathInline','inline')], renderer:{
      html: token => escapeMarkdownHtml(token.text),
      image: token => escapeMarkdownHtml(token.text || '[图片]'),
      checkbox: token => token.checked ? '☑ ' : '☐ '
    }});
    clean = purifier.sanitize(markdownParser.parse(text), {
      ALLOWED_TAGS:['div','span','p','br','strong','em','del','h1','h2','h3','h4','h5','h6','ul','ol','li','blockquote','pre','code','hr','table','thead','tbody','tfoot','tr','th','td','a'],
      ALLOWED_ATTR:['href','title','start','class','align'], ALLOW_DATA_ATTR:false, ALLOW_ARIA_ATTR:false
    });
    if (text.length + clean.length <= 2000000) {
      markdownCache.set(text, clean); markdownCacheSize += text.length + clean.length;
      while (markdownCache.size > 80 || markdownCacheSize > 2000000) { const [key,value] = markdownCache.entries().next().value; markdownCache.delete(key); markdownCacheSize -= key.length + value.length; }
    }
  }
  return clean;
}
function hydrateAssistantMarkdown(element,key,offsets={math:0,table:0,code:element.querySelectorAll('table').length}) {
  renderFormulas(element,key,offsets.math);
  for (const link of element.querySelectorAll('a')) {
    const href = link.getAttribute('href') || '';
    if (/^https?:\/\//i.test(href) && !/[\u0000-\u0020\u007f]/.test(href)) {
      try { const url = new URL(href); if (url.username || url.password) throw new Error('credentials'); link.setAttribute('href',url.href); link.setAttribute('target',nativeShell() ? '_self' : '_blank'); link.setAttribute('rel','noopener noreferrer'); }
      catch { link.removeAttribute('href'); }
    } else link.removeAttribute('href');
  }
  for (const table of element.querySelectorAll('table')) { const wrapper = node('div','markdown-table'); wrapper.dataset.scrollKey = `${key}:table:${offsets.table++}`; wrapper.tabIndex = 0; wrapper.setAttribute('role','region'); wrapper.setAttribute('aria-label','表格，可左右滚动'); table.replaceWith(wrapper); wrapper.append(table); }
  for (const pre of element.querySelectorAll('pre')) {
    const code = pre.querySelector('code'); if (!code) continue; pre.dataset.scrollKey = `${key}:code:${offsets.code++}`;
    const wrapper = node('div','markdown-code'), bar = node('div','markdown-code-bar');
    const language = [...code.classList].find(value => /^language-[a-z0-9_+#.-]{1,32}$/i.test(value))?.slice(9) || '代码';
    const copy = button('复制', async () => {
      try { await copyCodeText(code.textContent); copy.textContent = '已复制'; }
      catch { copy.textContent = '复制失败'; }
    },'markdown-copy'); copy.setAttribute('aria-label','复制代码');
    bar.append(node('span','',language),copy); pre.replaceWith(wrapper); wrapper.append(bar,pre);
  }
}
const liveMarkdownBlocks = new WeakMap();
function hydrateLiveMarkdown(element,clean,key) {
  const parsed = node('div'); parsed.innerHTML = clean;
  // Minimal/non-browser DOM implementations use the original whole-message path.
  if (!parsed.childNodes || typeof element.insertBefore !== 'function' || typeof element.removeChild !== 'function') return false;
  const previous = liveMarkdownBlocks.get(element) || [], next = [];
  let math = 0, table = 0, code = parsed.querySelectorAll('table').length;
  for (const source of [...parsed.childNodes]) {
    const html = source.nodeType === 1 ? source.outerHTML : source.nodeValue;
    if (typeof html !== 'string') return false;
    const block = node('div'); block.append(source);
    const formulas = [...block.querySelectorAll('.math-source')].filter(part => mathDelimiterToken(part.textContent)?.closed).length;
    const tables = block.querySelectorAll('table').length;
    const codes = [...block.querySelectorAll('pre')].filter(pre => pre.querySelector('code')).length;
    // Reuse only at the same position and with the same message-wide budgets and
    // scroll keys. A later reference definition can invalidate any earlier block.
    const signature = JSON.stringify([source.nodeType,html,formulas ? math : null,tables ? table : null,codes ? code : null,Boolean(globalThis.katex?.renderToString),nativeShell()]);
    const old = previous[next.length];
    if (old?.signature === signature) next.push(old);
    else {
      hydrateAssistantMarkdown(block,key,{math,table,code});
      next.push({signature,nodes:[...block.childNodes]});
    }
    math += formulas; table += tables; code += codes;
  }
  // Insert/remove only changed nodes; retained KaTeX/code DOM stays connected,
  // preserving selection, copy handlers and horizontal scroll positions.
  const retained = new Set(next.flatMap(block => block.nodes));
  for (const child of [...element.childNodes]) if (!retained.has(child)) element.removeChild(child);
  let cursor = element.firstChild;
  for (const block of next) for (const child of block.nodes) {
    if (child === cursor) cursor = cursor.nextSibling;
    else element.insertBefore(child,cursor);
  }
  while (cursor) { const after = cursor.nextSibling; element.removeChild(cursor); cursor = after; }
  liveMarkdownBlocks.set(element,next);
  return true;
}
function assistantText(text, key = '', previous = null) {
  const element = previous || node('div', 'message-text', text);
  try {
    const clean = sanitizedMarkdown(text);
    if (clean === undefined) throw Error('Markdown unavailable');
    if (key !== 'live' || !hydrateLiveMarkdown(element,clean,key)) {
      liveMarkdownBlocks.delete(element);
      element.textContent = ''; element.innerHTML = clean;
      hydrateAssistantMarkdown(element,key);
    }
    element.classList.add('message-markdown');
  } catch {
    liveMarkdownBlocks.delete(element);
    element.replaceChildren(); element.textContent = text; element.classList.remove('message-markdown');
  }
  return element;
}
function assistantModelName(message) {
  const source = message?.source;
  return source?.kind === 'model' && typeof source.model === 'string' && source.model.trim() ? source.model : 'DSH';
}
function messageIdentity(event) {
  if (event?.type === 'assistant/message') return { kind:'assistant', name:assistantModelName(event.data?.message), avatar:'D·', markdown:true };
  const source = event?.data?.source;
  // Old logs can lack source; explicit producer kinds must never be attributed to the human.
  if (!source || source.kind === 'user') return { kind:'user', name:'你', avatar:'你', markdown:false };
  if (source.kind === 'model') return { kind:'assistant', name:assistantModelName({source}), avatar:'D·', markdown:true };
  if (source.kind === 'agent-message' || source.kind === 'team-message') {
    const sender = source.kind === 'team-message' ? source.senderId : source.senderSessionId;
    const catalog = childEntries().find(row => row.id === sender);
    const session = state.sessions.find(row => sessionId(row) === sender);
    const label = (source.kind === 'team-message' && source.senderName) || catalog?.label || state.knownLabels.get(sender) || (session && sessionTitle(session));
    return { kind:'assistant agent-message', name:label ? `智能体 · ${label}` : sender ? `智能体 · ${sender}` : '智能体', avatar:'A', markdown:true };
  }
  const names = { 'subagent-settled':'智能体状态通知', 'tool-jobs':'后台任务', 'compact-checkpoint':'会话摘要', 'agent-instructions':'智能体指令', 'runtime-context':'运行环境', 'skill-catalog':'技能目录', 'skill-invocation':'技能调用', 'session-reference':'会话引用', goal:'目标状态', schedule:'调度消息' };
  return { kind:'context-message', name:Object.hasOwn(names, source.kind) ? names[source.kind] : '系统上下文', avatar:'·', markdown:false };
}
function toolDetail(title, value, key) {
  const el = node('details', 'tool-detail'); if (key) el.dataset.key = key;
  el.append(node('summary', '', title), node('pre', '', readable(value))); return el;
}
// Collapsed by default: reasoning is long (median ~1.4k chars, max 46k) and it is
// the model's draft, not its answer. Markdown is not parsed so raw text stays cheap.
function reasoningDetail(blocks, key) {
  const el = node('details', 'reasoning-detail'); if (key) el.dataset.key = key;
  const total = blocks.reduce((sum, text) => sum + text.length, 0);
  const summary = node('summary', '', `思考过程 · ${blocks.length > 1 ? `${blocks.length} 段 · ` : ''}${total.toLocaleString('zh-CN')} 字符`);
  const body = node('div', 'reasoning-body');
  const single = blocks.length === 1 ? node('div', 'reasoning-text', blocks[0]) : null;
  if (single) body.append(single);
  else blocks.forEach((text, index) => {
    body.append(node('div', 'reasoning-part', `第 ${index + 1} 段`), node('div', 'reasoning-text', text));
  });
  el.append(summary, body); el.summary = summary; el.body = body; el.textNode = single;
  return el;
}
function eventSeq(record) { return record?.seq ?? record?.event?.seq; }
function recordKey(record) { return eventSeq(record) !== undefined ? `seq:${eventSeq(record)}` : JSON.stringify(record); }
function mergeRecords(...groups) { const seen = new Set(); return groups.flat().filter(record => { const key = recordKey(record); if (seen.has(key)) return false; seen.add(key); return true; }); }
function updateJumpLatest() {
  const root = $('conversation'); const control = $('jump-latest');
  control.hidden = !state.selected || !root.dataset.signature || root.scrollHeight - root.scrollTop - root.clientHeight <= 100;
  control.textContent = '回到最新消息';
}
function jumpToLatest() {
  const root = $('conversation'); root.scrollTop = root.scrollHeight; updateJumpLatest();
}
function renderHistory(records, hasMore) {
  const root = $('conversation'); const oldTop = root.scrollTop;
  const nearBottom = !root.dataset.signature || root.scrollHeight - oldTop - root.clientHeight < 100;
  const expanded = new Set([...root.querySelectorAll('details[open]')].map(el => el.dataset.key));
  const horizontal = new Map([...root.querySelectorAll('[data-scroll-key]')].filter(el => el.dataset.scrollKey).map(el => [el.dataset.scrollKey,el.scrollLeft]));
  const liveText = state.live ? [...state.live.blocks].sort(([a], [b]) => a - b).map(([, text]) => text).join('') : '';
  const liveReasoning = liveReasoningText();
  // Reasoning is part of the live row, so it must be part of the rebuild signature.
  const signature = JSON.stringify([records, liveText, liveReasoning, records.filter(record => record.event?.type === 'user/message').map(record => messageIdentity(record.event).name)]);
  $('load-older').hidden = !hasMore; $('history-status').textContent = state.paging ? '正在加载…' : '';
  const liveStamp = `${liveText}\u0000${liveReasoning}`;
  if (root.dataset.signature === signature && root.liveText === liveStamp) { updateJumpLatest(); return; }
  root.liveText = liveStamp;
  root.dataset.signature = signature; root.replaceChildren(); root.liveRow = null; root.liveBody = null; root.liveMarkdown = null; root.liveReasoning = null; let count = 0;
  const commandRuns = new Map(), commandDone = new Map();
  for (const record of records) {
    const event = record?.type === 'event' ? record.event : null;
    if (event?.type === 'command/run') commandRuns.set(event.data?.commandId, event.data);
    if (event?.type === 'command/done') commandDone.set(event.data?.commandId, event.data);
  }
  const renderedCommands = new Set();
  for (const [index, record] of records.entries()) {
    const event = record?.type === 'event' ? record.event : null; if (!event) continue;
    const key = String(eventSeq(record) ?? index); const text = recordText(record); const user = event.type === 'user/message'; const identity = messageIdentity(event);
    const content = user ? event.data?.content : event.data?.message?.content;
    const calls = Array.isArray(content) ? content.filter(part => part?.type === 'tool-call') : [];
    const images = Array.isArray(content) ? content.filter(part => part?.type === 'image') : [];
    const reasoning = user ? [] : reasoningBlocks(content);
    if (text || calls.length || images.length || reasoning.length) {
      if (text || images.length) {
        const row = node('article', `message ${identity.kind}`); const body = node('div', 'message-body');
        body.append(node('div', 'message-heading', identity.name), identity.markdown ? assistantText(text,key) : node('div', 'message-text', text));
        for (const part of images) body.append(node('p', 'helper', '[图片]'));
        if (reasoning.length) body.append(reasoningDetail(reasoning, `${key}:reasoning`));
        row.append(node('div', 'avatar', identity.avatar), body); root.append(row); count++;
      } else if (reasoning.length) {
        // No answer text and no image: keep the reasoning in stream order, before its tool calls.
        root.append(reasoningDetail(reasoning, `${key}:reasoning`)); count++;
      }
      calls.forEach((call, callIndex) => {
        root.append(toolDetail(`工具调用 · ${call.name || '工具'}`, call.arguments ?? call.input ?? call, `${key}:call:${callIndex}`)); count++;
      });
    } else if (event.type === 'command/run' || event.type === 'command/done') {
      const id = event.data?.commandId; if (!id || renderedCommands.has(id)) continue;
      renderedCommands.add(id); const run = commandRuns.get(id), done = commandDone.get(id);
      const card = node('article', 'command-history'); card.dataset.commandId = id;
      card.append(node('strong', '', run ? `/${run.name}` : '命令结果'), node('p', 'helper', done ? (done.kind === 'success' ? '命令执行成功' : '命令执行失败') : '命令执行中…'));
      if (typeof run?.args === 'string' && run.args) card.append(node('pre', '', run.args));
      const richSource = done?.sourceEventSeq != null && records.some(item => eventSeq(item) === done.sourceEventSeq && (recordText(item) || (item.event?.type === 'assistant/message' && Array.isArray(item.event.data?.message?.content) && item.event.data.message.content.some(part => part?.type === 'image' || part?.type === 'tool-call')) || ['tool/result', 'tool/call', 'tool-call/result'].includes(item.event?.type)));
      if (typeof done?.text === 'string' && done.text && !richSource) card.append(node('pre', 'command-result', done.text));
      if (richSource) card.append(node('p', 'helper', '输出见对应会话记录。'));
      root.append(card); count++;
    } else if (event.type === 'tool/result' || event.type === 'tool/call' || event.type === 'tool-call/result') {
      root.append(toolDetail(`${event.type === 'tool/call' ? '工具调用' : '工具结果'} · ${event.data?.name || event.data?.toolName || event.data?.callId || '详细记录'}`, event.data, `${key}:tool`)); count++;
    } else if (event.type === 'user/question' || event.type === 'questions/request') {
      root.append(renderQuestion(event.data, state.selected, `${key}:question`)); count++;
    } else if(event.type==='turn/end'){
      const outcome=turnOutcome(event);
      if(outcome && ['error','stopped','blocked'].includes(outcome.state)){
        const card=node('article',`turn-outcome turn-outcome-${outcome.state}`);card.dataset.seq=String(event.seq);
        card.append(node('strong','',`第 ${Number.isInteger(outcome.turn)?outcome.turn:'当前'} 轮 · ${chatStateLabels[outcome.state]}`),node('p','',outcome.detail));root.append(card);count++;
      }
    } else if (event.type === 'session/error' || event.type === 'turn/error') {
      root.append(node('p', 'event-note', `运行错误：${event.data?.message || readable(event.data)}`)); count++;
    }
  }
  if (liveText || liveReasoning) {
    const row = node('article', 'message assistant live-message'); const body = node('div', 'message-body');
    body.append(node('div', 'message-heading', 'DSH · 正在回复'));
    if (liveText) { root.liveMarkdown = assistantText(liveText,'live'); body.append(root.liveMarkdown); }
    if (liveReasoning) { root.liveReasoning = reasoningDetail([liveReasoning], 'live:reasoning'); body.append(root.liveReasoning); }
    row.append(node('div', 'avatar', 'D·'), body); root.append(row); root.liveRow = row; root.liveBody = body; count++;
  }
  if (!count) { const empty = node('div', 'empty'); empty.append(node('div', 'empty-icon', 'D·'), node('h2', '', records.length ? '暂无文本消息' : '暂无历史记录'), node('p', '', records.length ? '此会话包含系统事件。工具调用与结果将在可用时显示。' : '输入消息，开始这段对话。')); root.append(empty); }
  for (const el of root.querySelectorAll('details')) if (expanded.has(el.dataset.key)) el.open = true;
  for (const el of root.querySelectorAll('[data-scroll-key]')) if (horizontal.has(el.dataset.scrollKey)) el.scrollLeft = horizontal.get(el.dataset.scrollKey);
  root.scrollTop = nearBottom ? root.scrollHeight : oldTop;
  updateJumpLatest();
}
async function loadSessions(manual = false, background = false) {
  const selected = state.selected, generation = state.generation, epoch = state.connectionEpoch;
  const grouping = background ? null : loadGrouping(manual);
  const data = await api.sessions(manual,background); await grouping; if (epoch !== state.connectionEpoch) return;
  if (!Array.isArray(data.items)) throw new Error('会话列表格式无效');
  if (background && data === state.renderedSessionCatalog) return;
  if (background) { await loadGrouping(false,true); if(epoch !== state.connectionEpoch)return; }
  state.renderedSessionCatalog = data; state.sessions = adoptChildCatalog(data); renderSessions(); renderChildren();
  refreshInteractionSources();
  if (state.selected === selected && generation === state.generation && state.selected) { const item = state.sessions.find(s => sessionId(s) === state.selected); if (item) {
    $('session-title').textContent = sessionTitle(item);
    const projections = item.projections;
    if (projections?.kind === 'sequenced' && Number.isInteger(projections.asOfSeq) && projections.asOfSeq >= (state.projectionSeq ?? -1)) updateSessionDetails({ projections: { asOfSeq: projections.asOfSeq, values: { ...state.projectionValues, ...projections.values } } });
  } }
}
function projectionValue(projections, name) { return projections?.values?.[name] ?? projections?.[name]; }
function renderPlanStatus() {
  const plan = state.projectionValues.plan;
  const known = Object.hasOwn(state.projectionValues, 'plan') && typeof plan?.active === 'boolean' && typeof plan?.pending === 'boolean';
  $('plan-status').hidden = !known;
  $('plan-badge').textContent = known ? `计划模式 · ${plan.active ? '已开启' : '已关闭'}${plan.pending ? ' · 待应用' : ''}` : '';
  $('plan-status-help').textContent = known ? (plan.pending ? '模式变更待应用，将在下一个被接受的步骤生效；当前状态以上方显示为准。' : '状态来自会话投影。可通过“命令 /”中的 /plan on 或 /plan off 请求变更。') : '';
  updateMessageHub();
}
function positionSessionInfo() {
  const anchor = $('session-summary').getBoundingClientRect();
  const bubble = $('session-info');
  bubble.style.setProperty('--session-info-top', `${anchor.bottom + 8}px`);
  bubble.style.setProperty('--session-info-right', `${document.documentElement.clientWidth - anchor.right}px`);
}
function setSessionInfoOpen(open) {
  const bubble = $('session-info');
  if (open === Boolean(bubble.open)) return;
  if (open) {
    positionSessionInfo();
    bubble.showModal();
  } else {
    state.sessionSettings = null;
    bubble.close();
  }
  $('session-summary').setAttribute('aria-expanded', String(open));
}
function currentSessionModel(values) {
  const selection = values.modelSelection;
  return selection?.next || selection?.lastUsed || (typeof values.model === 'object' ? values.model : null);
}
function updateSessionDetails(data) {
  const values = data.projections?.values || data.projections || {};
  if (Number.isInteger(data.projections?.asOfSeq) && data.projections.asOfSeq < state.projectionSeq) return;
  state.projectionValues = values; state.projectionSeq = data.projections?.asOfSeq ?? -1;
  const inbox = values.inbox;
  const queue = inbox ? [...(inbox['next-turn'] || []), ...(inbox['next-step'] || [])] : values.queue;
  state.queue = Array.isArray(queue) ? queue : Array.isArray(queue?.items) ? queue.items : [];
  renderQueue(); renderChildren(); renderPlanStatus(); renderUsage();
  if (values.subagentCatalog || values.title) refreshInteractionSources();
  renderQuestions(values.userQuestions?.active || [], state.selected);
  renderSessionInfo(values);
}
function renderSessionInfo(values = {}) {
  const current = currentSessionModel(values);
  const model = current?.model || (typeof values.model === 'string' ? values.model : '');
  const permission = values.permissions?.currentValue ?? values.permissionPreset ?? values.permission;
  const permissionName = typeof permission === 'string' ? permission : permission?.name || permission?.value;
  const isPi = sessionEngine(state.selected) === 'pi';
  const modelLabel = model && current?.provider ? `${current.provider} / ${model}` : model;
  $('session-info-model').textContent = modelLabel || '默认模型';
  $('session-info-effort').textContent = current?.reasoningEffort || (isPi ? '由 pi 管理' : '未指定（使用模型配置）');
  $('session-info-permission').textContent = permissionName || (isPi ? '由 pi 管理' : '使用会话默认权限');
  $('session-summary-model').textContent = model || (state.selected ? '默认模型' : '选择一个会话');
  $('session-summary-model').title = modelLabel;
  $('session-summary-effort').textContent = current?.reasoningEffort || '–';
  $('session-summary-permission').textContent = permissionName || '–';
  $('session-summary-effort').hidden = $('session-summary-permission').hidden = !state.selected;
}
state.streamRenderTimer = null;
function renderLiveHistory() {
  const started=latencyNow();try{return paintLiveHistory();}finally{state.diagnostics.renders.push({durationMs:Math.round((latencyNow()-started)*100)/100});if(state.diagnostics.renders.length>50)state.diagnostics.renders.shift();}
}
function paintLiveHistory() {
  const root = $('conversation');
  if (root.historyRecords !== state.records || root.historyOlder !== state.older || !state.live || !root.dataset.signature) { renderCurrentHistory(); return; }
  const text = [...state.live.blocks].sort(([a], [b]) => a - b).map(([, value]) => value).join('');
  const reasoning = liveReasoningText();
  // Change detection covers both streams: reasoning often arrives long before the answer.
  const stamp = `${text}\u0000${reasoning}`;
  if (root.liveText === stamp) return;
  if ((!text && root.liveMarkdown) || (!reasoning && root.liveReasoning)) { renderCurrentHistory(); return; }
  // Only the active reply changes. Keep historical DOM, selection, expanded
  // tool cards and code/table scrolling untouched while tokens arrive.
  const oldTop = root.scrollTop, nearBottom = root.scrollHeight - oldTop - root.clientHeight < 100;
  if (!root.liveRow) {
    if (!state.records.length && !state.older.length) { renderCurrentHistory(); return; }
    if (!text && !reasoning) return;
    const row = node('article', 'message assistant live-message'), body = node('div', 'message-body');
    body.append(node('div', 'message-heading', 'DSH · 正在回复'));
    row.append(node('div', 'avatar', 'D·'), body); root.append(row); root.liveRow = row; root.liveBody = body;
  }
  const scrolls = new Map([...root.liveBody.querySelectorAll('[data-scroll-key]')].map(el => [el.dataset.scrollKey,el.scrollLeft]));
  if (text) {
    if (root.liveMarkdown) assistantText(text,'live',root.liveMarkdown);
    else { root.liveMarkdown = assistantText(text,'live'); root.liveBody.append(root.liveMarkdown); }
  }
  if (reasoning) {
    if (!root.liveReasoning) {
      root.liveReasoning = reasoningDetail([reasoning], 'live:reasoning');
      root.liveBody.append(root.liveReasoning);
    } else {
      // Update in place so the user's expanded state and scroll survive deltas.
      root.liveReasoning.textNode.textContent = reasoning;
      root.liveReasoning.summary.textContent = `思考过程 · ${reasoning.length.toLocaleString('zh-CN')} 字符`;
    }
  }
  for (const el of root.liveBody.querySelectorAll('[data-scroll-key]')) if (scrolls.has(el.dataset.scrollKey)) el.scrollLeft = scrolls.get(el.dataset.scrollKey);
  root.liveText = stamp; root.scrollTop = nearBottom ? root.scrollHeight : oldTop; updateJumpLatest();
}
function cancelStreamRender() {
  if (state.streamRenderTimer !== null) clearTimeout(state.streamRenderTimer);
  state.streamRenderTimer = null;
}
function scheduleStreamRender() {
  // Non-visual hosts render synchronously. In WebView, coalesce token bursts
  // without changing stream revisions, text ingestion or durable settlement.
  if (typeof window.requestAnimationFrame !== 'function') { renderCurrentHistory(); return; }
  if (state.streamRenderTimer !== null) return;
  state.streamRenderTimer = setTimeout(() => { state.streamRenderTimer = null; renderLiveHistory(); }, 80);
}
function renderCurrentHistory() {
  cancelStreamRender(); renderUsage();renderChatStatus(); renderHistory(mergeRecords(state.older, state.records), state.hasMore || state.olderHasMore);
  const root = $('conversation'); root.historyRecords = state.records; root.historyOlder = state.older;
}
function closeFeed() {
  clearTimeout(state.view.retryTimer);state.view.retryTimer=null;
  cancelStreamRender();
  state.feedGeneration++; state.feed?.close(); state.feed = null; state.feedHealthy = false;
}
function applyTextChunk(chunk) {
  if (!state.live || !Number.isInteger(chunk?.index)) return;
  state.live.reasoning ||= new Map();
  if (chunk.type === 'text-delta' && typeof chunk.text === 'string') state.live.blocks.set(chunk.index, (state.live.blocks.get(chunk.index) || '') + chunk.text);
  else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') state.live.blocks.set(chunk.index, chunk.block.text);
  else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') state.live.reasoning.set(chunk.index, (state.live.reasoning.get(chunk.index) || '') + chunk.text);
  else if (chunk.type === 'block-end' && chunk.block?.type === 'reasoning' && typeof chunk.block.text === 'string') state.live.reasoning.set(chunk.index, chunk.block.text);
}
function liveReasoningText() {
  if (!state.live?.reasoning) return '';
  return [...state.live.reasoning].sort(([a], [b]) => a - b).map(([, text]) => text).join('').trim();
}
function adoptAssistantBaseline(baseline) {
  state.assistantRevision = baseline?.revision ?? 0; state.live = null;
  const attempt = baseline?.activeAttempt; if (!attempt) return;
  state.live = { ...attempt, blocks: new Map(), reasoning: new Map() };
  for (const record of attempt.stream || []) {
    if (record.type === 'text-chunks' && Array.isArray(record.texts)) for (const text of record.texts) applyTextChunk({ type: 'text-delta', index: record.index, text });
    else if (record.type === 'reasoning-chunks' && Array.isArray(record.texts)) for (const text of record.texts) applyTextChunk({ type: 'reasoning-delta', index: record.index, text });
    else if (record.type === 'chunk') applyTextChunk(record.chunk);
  }
}
function adoptSnapshot(data, cached = false) {
  if (!Array.isArray(data.records)) throw new Error('会话消息格式无效');
  state.records = data.records; state.cursor = data.cursor;
  if (!state.older.length) state.hasMore = Boolean(data.hasMore);
  adoptAssistantBaseline(data.assistantStream);if(!cached && !state.streamReplay){setViewPhase('live');state.view.settle?.(true);} if(!cached)observeSessionActivity(state.selected,data.records,true); updateSessionDetails(data); renderCurrentHistory();
}
function openFeed(resume = false) {
  if (state.feed || !state.connected || !state.selected || document.hidden || typeof EventSource === 'undefined') return;
  const childView=isChildSession(state.selected)?state.childAccess.view:null;
  if(isChildSession(state.selected) && (!childView || childView.id!==state.selected || (childView.snapshotStarted && !resume)))return;
  if(childView)childView.snapshotStarted=true;
  const view=state.view;const replay=state.streamReplay===true;
  const id = state.selected, generation = state.generation, feedGeneration = ++state.feedGeneration;
  const current = () => state.feed === source && id === state.selected && generation === state.generation && feedGeneration === state.feedGeneration && !document.hidden && state.connected;
  let source;
  const paused = message => {
    if(childView){rememberChildSnapshot();childView.phase='error';childView.settle?.(false);}
    closeFeed();setViewPhase('paused');view.settle?.(false);feedback(message);renderCurrentHistory();
  };
  const failed = (transport = true) => { if(current()){
    if(replay){
      closeFeed();
      if(transport && view.token && view.retry<3){
        setViewPhase('recovering');const delay=[250,1000,3000][view.retry++];
        view.retryTimer=setTimeout(()=>{view.retryTimer=null;if(state.view===view && id===state.selected && !document.hidden && state.connected)openFeed(true);},delay);
        return;
      }
      paused('实时连接已暂停，缓存已保留。请点重新连接以同步当前会话。');return;
    }
    if(childView){rememberChildSnapshot();childView.phase='error';childView.settle?.(false);feedback('子会话实时连接已断开；缓存已保留，重新进入或重新连接可恢复。');}
    closeFeed();state.live=null;renderCurrentHistory();
  }};
  const query=replay?`?replay=1${resume && view.token?'&after='+encodeURIComponent(view.token):''}`:'';
  try { source = eventSource(`/api/sessions/${encodeURIComponent(id)}/events${query}`); state.feed = source; state.feedOpenedAt = Date.now(); }
  catch {if(replay){setViewPhase('paused');view.settle?.(false);}if(childView){childView.phase='error';childView.settle?.(false);}closeFeed();return;}
  const accept=message=>{if(replay && typeof message.lastEventId==='string' && message.lastEventId)view.token=message.lastEventId;};
  source.addEventListener('resumed', message=>{if(!current() || !replay || !resume)return;try{const data=JSON.parse(message.data);if(data.cursor!==view.token)throw Error('invalid resume');state.feedHealthy=true;setViewPhase('live');if(childView)childView.phase='live';feedback('');}catch{failed(false);}});
  source.addEventListener('reset-required', () => {
    if (!current()) return;
    if (nativeShell() && resume) {
      closeFeed(); view.token = null; view.retry = 0;
      if (childView) childView.snapshotStarted = false;
      setViewPhase('recovering'); openFeed();
      return;
    }
    paused('实时缓存已过期，当前内容仍可阅读。请点重新连接取得一次新快照。');
  });
  source.addEventListener('frame', message => {
    if (!current()) return;
    try {
      const data = JSON.parse(message.data);
      if (data.type === 'snapshot') {
        if (state.feedHealthy || !Number.isInteger(data.cursor)) throw new Error('无效快照');
        if(replay && resume)throw Error('resume returned duplicate snapshot');
        state.historyRequest++; state.historyAbort?.abort(); adoptSnapshot(data); state.feedHealthy = true;if(replay){accept(message);view.snapshots++;setViewPhase('live');view.settle?.(true);} if(childView){childView.snapshots++;childView.phase='live';childView.settle?.(true);feedback('');} return;
      }
      if (!state.feedHealthy) throw new Error('缺少初始快照');
      if (data.type === 'event') {
        const seq = data.event?.seq;
        if (!Number.isInteger(seq)) throw new Error('无效事件游标');
        if (seq <= state.cursor) {accept(message);return;}
        if (seq !== state.cursor + 1) throw new Error('事件不连续');
        state.cursor = seq; state.records = mergeRecords(state.records, [data]); observeSessionActivity(id,[data]);
        const event = data.event;
        if (state.live && ['assistant/message', 'assistant/attempt'].includes(event.type) && event.seq > state.live.startedAfterSeq && event.data?.turn === state.live.turn && event.data?.step === state.live.step) state.live.blocks.clear();
        accept(message);renderCurrentHistory(); return;
      }
      if (data.type !== 'assistant-stream') throw new Error('无效事件');
      const frame = data.frame;
      if (!Number.isInteger(frame?.revision) || frame.revision !== state.assistantRevision + 1) throw new Error('回复版本不连续');
      state.assistantRevision = frame.revision;
      if (frame.type === 'start') {
        if (state.live) throw new Error('回复尝试重叠');
        state.live = { ...frame, nextIndex: 0, blocks: new Map(), reasoning: new Map() };
      } else {
        if (!state.live || state.live.attemptId !== frame.attemptId || frame.index !== state.live.nextIndex) throw new Error('回复片段不连续');
        if (frame.type === 'chunk') { state.live.nextIndex++; applyTextChunk(frame.chunk); }
        else if (frame.type === 'end') {
          if (frame.outcome?.kind === 'committed' && !state.records.some(record => eventSeq(record) === frame.outcome.seq)) throw new Error('缺少回复记录');
          state.live = null;
        } else throw new Error('无效回复片段');
      }
      accept(message);
      if (frame.type === 'chunk') scheduleStreamRender();
      else renderCurrentHistory();
    } catch { failed(false); }
  });
  source.addEventListener('error',()=>failed(true));source.addEventListener('failure',()=>failed(true));
}
async function refreshAfterWrite(id) { if (id === state.selected && !state.feedHealthy) return loadHistory(id); }
async function loadHistory(id = state.selected) {
  if (!id) { renderRecentSessions(); return false; }
  if (id !== state.selected) return false;
  if(isChildSession(id))return loadChildVisit(id);
  if(state.streamReplay && typeof EventSource!=='undefined'){
    if(state.view.id!==id)startView(id);
    if(state.view.phase==='loading' && !state.feed)openFeed();
    return state.view.pending;
  }
  closeFeed();
  const generation = state.generation; const request = ++state.historyRequest; state.historyAbort?.abort(); state.historyAbort = new AbortController();
  const current = () => id === state.selected && generation === state.generation && request === state.historyRequest && !document.hidden;
  let data; try { data = await api.history(id, state.historyAbort.signal); } catch (error) { if (!current() || error.name === 'AbortError') return false; throw error; }
  if (!current()) return false;
  adoptSnapshot(data); openFeed(); return true;
}
async function loadOlder() {
  if (state.paging || !state.selected || state.cursor == null) { if (state.cursor == null) feedback('服务器未返回历史游标，暂时无法分页。'); return; }
  const id = state.selected, generation = state.generation; state.paging = true; updateControls(); $('history-status').textContent = '正在加载…';
  const root = $('conversation'); const oldHeight = root.scrollHeight, oldTop = root.scrollTop;
  const seq = typeof state.cursor === 'object' ? state.cursor.throughSeq ?? state.cursor.seq : state.cursor;
  const before = state.beforeSeq ?? Math.min(...state.records.map(eventSeq).filter(Number.isFinite));
  const params = new URLSearchParams({ throughSeq: String(seq), maxMessages: '50' }); if (Number.isFinite(before)) params.set('beforeSeq', String(before));
  try {
    const data = await api.request(`/api/sessions/${encodeURIComponent(id)}/page?${params}`);
    if (id !== state.selected || generation !== state.generation) return;
    if (!Array.isArray(data.records)) throw new Error('历史分页格式无效');
    state.older = mergeRecords(data.records, state.older); state.olderHasMore = Boolean(data.hasMore); state.hasMore = false;
    const sequences = state.older.map(eventSeq).filter(Number.isFinite); state.beforeSeq = sequences.length ? Math.min(...sequences) : data.beforeSeq;
    renderHistory(mergeRecords(state.older, state.records), state.olderHasMore); root.scrollTop = oldTop + root.scrollHeight - oldHeight; updateJumpLatest();
  } catch (error) { if (id === state.selected && generation === state.generation) feedback(`无法加载更早记录：${error.message}`); }
  finally { if (generation === state.generation) { state.paging = false; $('history-status').textContent = ''; updateControls(); } }
}
const JOB_OUTPUT_LIMIT = 128 * 1024;
const JOB_STATUSES = { running: '运行中', stopping: '正在停止', completed: '已完成', killed: '已停止', failed: '失败' };
state.jobsDialog = null;
function jobsCurrent(dialog) { return state.jobsDialog === dialog && state.selected === dialog.id && state.generation === dialog.generation; }
function closeJobStreams(dialog = state.jobsDialog) {
  if (!dialog) return;
  dialog.listSource?.close(); dialog.detailSource?.close(); dialog.listSource = null; dialog.detailSource = null;
  dialog.listHealthy = false; dialog.detailHealthy = false; dialog.confirming = false; updateJobStop();
}
function closeJobs() { closeJobStreams(); state.jobsDialog = null; $('jobs-dialog').close(); $('open-jobs').focus(); }
function jobTime(value) { const date = new Date(value); return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('zh-CN'); }
function jobMeta(job) {
  return [JOB_STATUSES[job.status] || '未知状态', job.kind, job.owner, job.progress == null ? '' : readable(job.progress), job.detail, job.startedAt ? `开始：${jobTime(job.startedAt)}` : '', job.finishedAt ? `结束：${jobTime(job.finishedAt)}` : '', job.output?.total == null ? '' : `输出：${job.output.total}`, ...(Array.isArray(job.output?.spillPaths) ? job.output.spillPaths : [])].filter(Boolean).join(' · ');
}
function updateJobStop() {
  const dialog = state.jobsDialog;
  const available = dialog && jobsCurrent(dialog) && state.connected && !document.hidden && dialog.detailHealthy && dialog.job?.status === 'running' && !dialog.stopAttempts.has(dialog.job.id);
  $('prepare-job-stop').disabled = !available; $('confirm-job-stop').disabled = !available;
  $('job-stop-confirmation').hidden = !available || !dialog.confirming;
}
function renderJobs(dialog) {
  const root = $('jobs-list'); root.replaceChildren();
  if (!dialog.rows.length) root.append(node('p', 'helper', '暂无后台任务。'));
  for (const job of dialog.rows) {
    const row = button('', () => openJobDetail(dialog, job.id), 'job-row');
    row.setAttribute('aria-pressed', String(dialog.job?.id === job.id));
    row.append(node('strong', '', job.label || job.id), node('span', '', jobMeta(job))); root.append(row);
  }
}
function jobsStreamError(dialog, detail) {
  if (!jobsCurrent(dialog)) return;
  if (detail) { dialog.detailSource?.close(); dialog.detailSource = null; dialog.detailHealthy = false; }
  else { closeJobStreams(dialog); $('jobs-list').replaceChildren(); }
  dialog.confirming = false; $('job-meta').textContent = '';
  $(detail ? 'job-stream-status' : 'jobs-status').textContent = '数据流已中断，状态未确认。请点击“重新打开数据流”。';
  if (!detail) $('job-stream-status').textContent = '实时状态未确认，请重新打开数据流。';
  updateJobStop();
}
function appendJobOutput(dialog, frame) {
  let text = dialog.output;
  if (frame.lossy) { dialog.lossy = true; text += '\n[输出有缺失]\n'; }
  for (const chunk of frame.chunks) {
    if (chunk.gapBefore) { dialog.lossy = true; text += '\n[输出有缺失]\n'; }
    if (typeof chunk.text === 'string') {
      // Slice incoming chunks too: never retain an unbounded output buffer.
      if (chunk.text.length > JOB_OUTPUT_LIMIT) dialog.truncated = true;
      text = (text + chunk.text.slice(-JOB_OUTPUT_LIMIT)).slice(-JOB_OUTPUT_LIMIT);
    }
  }
  if (dialog.output.length + frame.chunks.reduce((n, chunk) => n + (typeof chunk.text === 'string' ? chunk.text.length : 0), 0) > JOB_OUTPUT_LIMIT) dialog.truncated = true;
  dialog.output = text.slice(-JOB_OUTPUT_LIMIT); $('job-output').textContent = dialog.output;
  $('job-output-hint').hidden = !dialog.truncated && !dialog.lossy;
  $('job-output-hint').textContent = [dialog.truncated ? '仅保留最近 128 Ki 字符，较早内容已截断。' : '', dialog.lossy ? '[输出有缺失] 部分输出无法恢复。' : ''].filter(Boolean).join(' '); $('job-output').scrollTop = $('job-output').scrollHeight;
}
function openJobDetail(dialog, jobId) {
  if (!jobsCurrent(dialog) || document.hidden || !state.connected) return;
  dialog.detailSource?.close(); dialog.detailSource = null; dialog.detailHealthy = false; dialog.confirming = false;
  dialog.job = dialog.rows.find(job => job.id === jobId) || { id: jobId }; dialog.output = ''; dialog.truncated = false; dialog.lossy = false;
  $('job-detail').hidden = false; $('job-title').textContent = dialog.job.label || jobId; $('job-meta').textContent = '';
  $('job-output').textContent = ''; $('job-output-hint').hidden = true; $('job-stop-status').textContent = '';
  $('job-stream-status').textContent = '正在连接任务输出…'; updateJobStop(); renderJobs(dialog);
  let source; const current = () => jobsCurrent(dialog) && dialog.detailSource === source && !document.hidden;
  try { source = eventSource(`/api/sessions/${encodeURIComponent(dialog.id)}/jobs/${encodeURIComponent(jobId)}/events`); dialog.detailSource = source; }
  catch { jobsStreamError(dialog, true); return; }
  source.addEventListener('frame', event => {
    if (!current()) return;
    try {
      const frame = JSON.parse(event.data);
      if (frame.type === 'opened') {
        if (dialog.detailHealthy || frame.job?.id !== jobId) throw new Error('无效任务');
        dialog.detailHealthy = true;
        if (frame.from > 0) appendJobOutput(dialog, { chunks: [], lossy: true });
      } else if (!dialog.detailHealthy) throw new Error('缺少任务快照');
      if (frame.type === 'opened' || frame.type === 'status') {
        if (frame.job?.id !== jobId || !JOB_STATUSES[frame.job.status]) throw new Error('无效任务状态');
        dialog.job = frame.job; $('job-title').textContent = frame.job.label || jobId; $('job-meta').textContent = jobMeta(frame.job);
        $('job-stream-status').textContent = '实时输出已连接'; updateJobStop();
      } else if (frame.type === 'output' && Array.isArray(frame.chunks)) appendJobOutput(dialog, frame);
      else if (frame.type === 'end') { source.close(); dialog.detailSource = null; dialog.detailHealthy = false; $('job-stream-status').textContent = '输出流已结束'; updateJobStop(); }
      else throw new Error('无效任务数据');
    } catch { jobsStreamError(dialog, true); }
  });
  const failed = () => { if (current()) jobsStreamError(dialog, true); };
  source.addEventListener('error', failed); source.addEventListener('failure', failed);
}
function reloadJobs() {
  const dialog = state.jobsDialog;
  if (!dialog || !jobsCurrent(dialog) || document.hidden || !state.connected) return;
  const jobId = dialog.job?.id; closeJobStreams(dialog); dialog.rows = []; renderJobs(dialog);
  $('jobs-status').textContent = '正在加载后台任务…';
  let source; const current = () => jobsCurrent(dialog) && dialog.listSource === source && !document.hidden;
  try { source = eventSource(`/api/sessions/${encodeURIComponent(dialog.id)}/jobs/events`); dialog.listSource = source; }
  catch { jobsStreamError(dialog, false); return; }
  source.addEventListener('frame', event => {
    if (!current()) return;
    try {
      const frame = JSON.parse(event.data);
      if (frame.type !== 'rows' || !Array.isArray(frame.jobs) || frame.jobs.some(job => typeof job.id !== 'string' || !JOB_STATUSES[job.status])) throw new Error('无效任务列表');
      dialog.rows = frame.jobs; dialog.listHealthy = true;
      const selected = frame.jobs.find(job => job.id === dialog.job?.id);
      if (selected) { dialog.job = selected; $('job-meta').textContent = jobMeta(selected); updateJobStop(); }
      renderJobs(dialog); $('jobs-status').textContent = `实时任务 · ${frame.jobs.length} 项`;
    } catch { jobsStreamError(dialog, false); }
  });
  const failed = () => { if (current()) jobsStreamError(dialog, false); };
  source.addEventListener('error', failed); source.addEventListener('failure', failed);
  if (jobId) openJobDetail(dialog, jobId);
}
function openJobs() {
  if (!state.connected || !state.selected) return;
  closeJobStreams(); state.jobsDialog = { id: state.selected, generation: state.generation, rows: [], job: null, stopAttempts: new Set() };
  $('job-detail').hidden = true; $('jobs-dialog').showModal(); reloadJobs();
}
async function stopJob() {
  const dialog = state.jobsDialog; updateJobStop();
  if (!dialog?.confirming || $('confirm-job-stop').disabled) return;
  const jobId = dialog.job.id; dialog.stopAttempts.add(jobId); dialog.confirming = false; updateJobStop();
  $('job-stop-status').textContent = '正在提交停止请求…';
  try {
    const result = await api.post(`/api/sessions/${encodeURIComponent(dialog.id)}/jobs/${encodeURIComponent(jobId)}/kill`, {});
    if (!jobsCurrent(dialog) || dialog.job?.id !== jobId) return;
    $('job-stop-status').textContent = result.outcome === 'requested' ? '已请求停止，等待实际任务状态更新。' : result.outcome === 'already-finished' ? '任务已结束，等待状态更新。' : '停止结果无法确认，请重新打开数据流核对状态。';
  } catch (error) { if (jobsCurrent(dialog) && dialog.job?.id === jobId) $('job-stop-status').textContent = `停止结果无法确认：${error.message}。请重新打开数据流核对状态，请勿重复提交。`; }
}
// A board dialog owns its requests; neither polling nor session feeds refresh it.
state.taskBoardDialog = null;
const TASK_BOARD_STATUSES = { backlog: '待规划', todo: '待办', running: '进行中', done: '已完成', failed: '失败' };
const TASK_BOARD_RESULTS = { succeeded: '成功', failed: '失败', cancelled: '已取消' };
function taskBoardTime(value, timeZone) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '未记录';
  try { return new Date(value).toLocaleString('zh-CN', timeZone ? { timeZone } : undefined); } catch { return String(value); }
}
function closeTaskBoard() {
  const dialog = state.taskBoardDialog; if (!dialog) return;
  state.taskBoardDialog = null; dialog.request++; dialog.abort?.abort(); $('task-board-dialog').close();
  (window.matchMedia('(max-width:700px)').matches ? $('open-sidebar') : $('open-task-board')).focus();
}
function openTaskBoard() {
  if (!state.connected || state.taskBoardDialog) return;
  closeSidebar();
  state.taskBoardDialog = { request: 0, selected: null, snapshot: null, busy: false, stale: false, message: '' };
  renderTaskBoard(); $('task-board-dialog').showModal(); return refreshTaskBoard();
}
function taskBoardCurrent(dialog, ticket) { return state.taskBoardDialog === dialog && dialog.request === ticket && state.connected; }
async function refreshTaskBoard() {
  const dialog = state.taskBoardDialog; if (!dialog || !state.connected) return;
  dialog.abort?.abort(); dialog.abort = new AbortController(); const ticket = ++dialog.request;
  dialog.busy = true; dialog.message = ''; renderTaskBoard();
  try {
    const data = await api.request('/api/task-board', { signal: dialog.abort.signal });
    if (!taskBoardCurrent(dialog, ticket)) return;
    if (!data || !Number.isInteger(data.schemaVersion) || !Number.isInteger(data.revision) || !Array.isArray(data.tasks) || !data.scheduler || !data.power || data.tasks.some(task => !task || typeof task.id !== 'string' || typeof task.title !== 'string' || !Array.isArray(task.executions))) throw new Error('任务看板快照格式无效');
    dialog.snapshot = data; dialog.stale = false; dialog.loadedAt = Date.now();
    if (!data.tasks.some(task => task.id === dialog.selected)) dialog.selected = null;
  } catch (error) {
    if (!taskBoardCurrent(dialog, ticket)) return;
    dialog.stale = Boolean(dialog.snapshot);
    dialog.message = error.code === 'board_not_mounted' ? '主机未挂载任务看板。' : error.code === 'board_forbidden' ? '无权读取任务看板。' : '看板刷新失败：' + (error.message || '请稍后重试。');
  } finally {
    if (taskBoardCurrent(dialog, ticket)) { dialog.busy = false; renderTaskBoard(); }
  }
}
function taskBoardField(root, label, value, pre = false) {
  if (value === undefined || value === null || value === '') return;
  const field = node('div', 'task-board-field'); field.append(node('strong', '', label), node(pre ? 'pre' : 'p', '', readable(value))); root.append(field);
}
function renderTaskBoardDetail(dialog) {
  const root = $('task-board-detail'); root.replaceChildren();
  const snapshot = dialog.snapshot, task = snapshot?.tasks.find(item => item.id === dialog.selected);
  if (!task) { root.append(node('p', 'helper', '选择任务查看详情。')); return; }
  root.append(node('h3', '', task.title));
  taskBoardField(root, '任务 ID', task.id);
  taskBoardField(root, '任务状态（看板声明）', TASK_BOARD_STATUSES[task.status] || task.status);
  if (task.archivedAt !== undefined) taskBoardField(root, '已归档', taskBoardTime(task.archivedAt));
  taskBoardField(root, '描述', task.description, true); taskBoardField(root, '任务指令', task.prompt, true);
  for (const [key, label] of [['parentId', '父任务'], ['workspaceId', '工作区'], ['mode', '智能体预设'], ['model', '模型'], ['permission', '权限配置（只读）'], ['reasoningEffort', '推理强度']]) taskBoardField(root, label, task[key]);
  taskBoardField(root, '创建时间', taskBoardTime(task.createdAt)); taskBoardField(root, '更新时间', taskBoardTime(task.updatedAt));
  const schedule = task.schedule;
  if (schedule) {
    const zone = schedule.timeZone || dialog.snapshot.scheduler.timeZone;
    root.append(node('h4', '', '排程（只读）'));
    taskBoardField(root, '模式', schedule.mode === 'once' ? '单次（once）' : schedule.mode === 'cron' ? '循环（cron）' : schedule.mode);
    taskBoardField(root, '启用', schedule.enabled === true ? '是' : schedule.enabled === false ? '否' : '未记录');
    taskBoardField(root, '时区', zone);
    if (schedule.mode === 'cron') taskBoardField(root, 'Cron', schedule.cron);
    for (const [key, label] of [['at', '计划时间'], ['nextRunAt', '下次触发'], ['lastTriggeredAt', '最近触发'], ['endedAt', '停止时间'], ['skippedAt', '最近跳过']]) if (schedule[key] !== undefined) taskBoardField(root, label, taskBoardTime(schedule[key], zone));
    taskBoardField(root, '已启动排程执行次数', schedule.runCount); taskBoardField(root, '排程执行次数上限', schedule.maxRuns);
    taskBoardField(root, '停止原因', schedule.endedReason); taskBoardField(root, '跳过原因', schedule.skippedReason);
  } else root.append(node('p', 'helper', '未配置排程。'));
  root.append(node('h4', '', '执行历史 · 最近优先'));
  if (!task.executions.length) root.append(node('p', 'helper', '暂无执行记录。任务状态仅为看板声明，尚无执行结果记录。'));
  const executions = task.executions.map((execution, index) => ({ execution, index })).sort((a, b) => (b.execution.startedAt - a.execution.startedAt) || b.index - a.index);
  for (const { execution } of executions) {
    const record = node('article', 'task-board-execution'); record.dataset.executionId = execution.id;
    taskBoardField(record, '执行 ID', execution.id);
    taskBoardField(record, '执行结果', TASK_BOARD_RESULTS[execution.result] || execution.result || (execution.endedAt === undefined ? '未结束（尚无最终结果）' : '未记录'));
    taskBoardField(record, '记录来源', execution.external === true ? '外部报告（非主机执行观测）' : '主机执行记录');
    taskBoardField(record, '开始时间', taskBoardTime(execution.startedAt));
    if (execution.endedAt !== undefined) taskBoardField(record, '结束时间', taskBoardTime(execution.endedAt));
    if (execution.ownResult) taskBoardField(record, '本任务会话结果（整体执行以最终结果为准）', TASK_BOARD_RESULTS[execution.ownResult] || execution.ownResult);
    taskBoardField(record, '错误', execution.error, true); taskBoardField(record, '摘要', execution.summary?.text, true);
    if (execution.summary?.seq !== undefined) taskBoardField(record, '摘要事件序号', execution.summary.seq);
    if (typeof execution.sessionId === 'string' && execution.sessionId.trim()) {
      taskBoardField(record, '执行会话', execution.sessionId);
      const open = button('打开执行会话', () => {
        if (state.taskBoardDialog !== dialog || dialog.snapshot !== snapshot || dialog.selected !== task.id || !state.connected) return;
        closeTaskBoard(); return selectSession(execution.sessionId);
      }, 'task-board-open-session'); open.dataset.sessionId = execution.sessionId; record.append(open);
    }
    root.append(record);
  }
}
function renderTaskBoard() {
  const dialog = state.taskBoardDialog; if (!dialog) return;
  const snapshot = dialog.snapshot, root = $('task-board-list'); root.replaceChildren();
  $('refresh-task-board').disabled = !state.connected;
  $('task-board-status').textContent = dialog.busy ? (snapshot ? '正在刷新；以下仍为旧快照。' : '正在加载任务看板…') : dialog.message ? dialog.message + (snapshot ? ' 以下为过期快照，请手动刷新重试。' : ' 点击“刷新看板”重试。') : '快照已加载；仅在打开或手动刷新时更新。';
  $('task-board-status').className = 'helper' + (dialog.stale ? ' task-board-stale' : '');
  $('task-board-dialog').setAttribute('aria-busy', String(dialog.busy));
  $('task-board-meta').textContent = snapshot ? '版本 ' + snapshot.revision + ' · 获取于 ' + taskBoardTime(dialog.loadedAt) + '（本地时间） · 主机时区：' + (snapshot.scheduler.timeZone || '未记录') + (snapshot.scheduler.error ? ' · 调度器错误：' + snapshot.scheduler.error : '') : '';
  const query = $('task-board-query').value.trim().toLocaleLowerCase(), filter = $('task-board-status-filter').value;
  const tasks = (snapshot?.tasks || []).filter(task => ($('task-board-include-archived').checked || task.archivedAt === undefined) && (!filter || task.status === filter) && (!query || [task.title, task.description, task.id].some(value => String(value || '').toLocaleLowerCase().includes(query))));
  $('task-board-count').textContent = snapshot ? '显示 ' + tasks.length + ' / ' + snapshot.tasks.length + ' 项' : '';
  for (const task of tasks) {
    const row = button('', () => { if (state.taskBoardDialog !== dialog) return; dialog.selected = task.id; renderTaskBoard(); }, 'task-board-row');
    row.dataset.taskId = task.id; row.setAttribute('aria-pressed', String(task.id === dialog.selected));
    row.append(node('strong', '', task.title), node('span', '', '任务状态（声明）：' + (TASK_BOARD_STATUSES[task.status] || task.status) + (task.archivedAt !== undefined ? ' · 已归档' : '')), node('span', '', task.id)); root.append(row);
  }
  if (snapshot && !tasks.length) root.append(node('p', 'helper', '没有符合筛选条件的任务。'));
  renderTaskBoardDetail(dialog);
}

// Explicit deep links take precedence over a refresh restore, and are consumed once.
state.resumeIntent = null; state.selectionRevision = 0; state.lastSessionResume = false;
state.locatorWrites = Promise.resolve();
if (globalThis.location?.hash?.startsWith('#resume=')) {
  try { state.resumeIntent = { id: decodeURIComponent(location.hash.slice(8)), revision: 0 }; }
  catch { state.resumeIntent = { id: '', revision: 0 }; }
  history.replaceState(history.state, '', location.pathname + location.search);
}
function topLevelDshSession(id) {
  return typeof id === 'string' && sessionEngine(id) === 'dsh' && !isChildSession(id) && state.sessions.some(row => sessionId(row) === id);
}
function saveLastSession(id, generation) {
  if (!state.lastSessionResume || !topLevelDshSession(id)) return;
  state.locatorWrites = state.locatorWrites.catch(() => {}).then(async () => {
    if (state.selected !== id || state.generation !== generation || !state.lastSessionResume || !topLevelDshSession(id)) return;
    try { await api.post('/api/last-session', { sessionId: id }, { preserveCsrf: true }); }
    catch { if (state.selected === id && state.generation === generation) feedback('会话已打开，但未能保存上次会话入口；重新选择会话可重试。'); }
  });
}
async function resumeExplicitSession(current) {
  const intent = state.resumeIntent;
  if (!intent || intent.revision !== state.selectionRevision) return false;
  if (!state.lastSessionResume) { feedback('当前工作台未启用上次会话恢复。'); return true; }
  if (!topLevelDshSession(intent.id)) { feedback('原会话已不存在或不在当前工作台目录中；可选择其他会话，或重新连接后重试。'); return true; }
  const loaded = await selectSession(intent.id, { resumeIntent: intent });
  if (!current() || state.resumeIntent !== intent) return true;
  if (loaded) state.resumeIntent = null;
  else feedback('无法恢复原会话，请重新连接后重试，或选择其他会话。');
  return true;
}
function resizePrompt() { const prompt = $('prompt'); prompt.style.height = 'auto'; prompt.style.height = `${Math.min(prompt.scrollHeight, 160)}px`; positionTools(); }
async function selectSession(id, options = {}) {
  if (!options.resumeIntent) { state.selectionRevision++; state.resumeIntent = null; }
  if (nativeShell() && state.tunnelOnline === false) {
    if (id === state.selected) closeSidebar();
    else feedback('连接恢复后可打开其他会话。');
    return false;
  }
  if(state.streamReplay && state.selected===id && state.view.phase==='loading')return state.view.pending;
  if (id && state.piEnabled && state.engine !== sessionEngine(id)) {
    if (state.selected) lastEngineSession.set(sessionEngine(state.selected), state.selected);
    activateEngine(sessionEngine(id));
  }
  setSessionInfoOpen(false);
  startView(id);
  if(isChildSession(id) && state.selected===id && state.childAccess.view?.phase==='loading')return state.childAccess.view.pending;
  leaveChildView();
  closeUsage(false);
  rememberSessionActivity(id);
  closeTools(); stopMotion('session', $('conversation'));
  if (!options.preserveTrail) state.navigationTrail = [];
  hideChildren(); state.navigationPending = true;
  if (state.selected) state.drafts.set(state.selected, $('prompt').value);
  if (state.jobsDialog) closeJobs(); closeFiles(); closeChildControls(); closeCommands(); closeFeed(); state.live = null; state.projectionValues = {}; state.projectionSeq = -1; state.historyAbort?.abort(); state.selected = id; state.generation++; state.records = []; state.older = []; state.olderHasMore = false; state.beforeSeq = null; state.cursor = null; state.paging = false; state.queue = [];
  renderSessionInfo();
  $('prompt').value = state.drafts.get(id) || ''; resizePrompt(); $('session-title').textContent = id ? selectedTitle(id) : '选择一个会话';renderChatStatus();
  renderSessions(); renderQueue(); renderChildren(); renderPlanStatus(); renderQuestions([], id); updateControls(); closeSidebar(); feedback('');
  $('conversation').replaceChildren(node('p', 'sidebar-empty', id ? '正在加载会话…' : '暂无会话，点击“新建会话”开始。'));
  delete $('conversation').dataset.signature; updateJumpLatest(); $('load-older').hidden = true;
  if (!id) { state.navigationPending = false; updateControls(); return true; }
  const generation = state.generation;
  if(isChildSession(id))beginChildVisit(id);
  void loadInteractions();
  try { if (await loadHistory(id)) { if (generation === state.generation) {
      if (Number.isFinite(options.scroll)) { $('conversation').scrollTop = Math.max(0, options.scroll); updateJumpLatest(); }
      else jumpToLatest();
      saveDeviceWorkspace(); revealSurface('session', $('conversation'));if (options.rememberLastSession !== false) saveLastSession(id, generation);return true;} }return false; } catch (error) { if (generation === state.generation) showError(error);return false; }
  finally { if (generation === state.generation) { state.navigationPending = false; updateControls(); } }
}
function saveDeviceWorkspace() {
  if (!nativeShell() || !consoleScope || !state.selected) return;
  const root = $('conversation');
  const drafts = [...state.drafts].filter(([, value]) => value).slice(-20).map(([id, value]) => [id, value.slice(0, 32000)]);
  const current = $('prompt').value;
  const otherDrafts = drafts.filter(([id]) => id !== state.selected);
  writeDeviceState('dsh.workspace', {
    id: state.selected,
    drafts: [...otherDrafts, [state.selected, current.slice(0, 32000)]],
    scroll: root.scrollHeight - root.scrollTop - root.clientHeight <= 100 ? null : root.scrollTop
  });
}
function restoreDeviceWorkspace() {
  if (state.deviceWorkspaceRestored) return null;
  state.deviceWorkspaceRestored = true;
  const saved = readDeviceState('dsh.workspace');
  if (typeof saved?.id !== 'string' || !state.sessions.some(row => sessionId(row) === saved.id)) return null;
  for (const row of Array.isArray(saved.drafts) ? saved.drafts : []) {
    if (Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'string' && !state.drafts.has(row[0])) state.drafts.set(row[0], row[1]);
  }
  return saved;
}
function storePageRefresh() {
  if (state.selected) state.drafts.set(state.selected, $('prompt').value);
  sessionStorage.setItem(instanceStorageKey('dsh.pageRefresh'), JSON.stringify({ selected: state.selected, drafts: [...state.drafts], savedAt: Date.now() }));
}
window.addEventListener?.('pagehide', () => {
  if (nativeShell() && (state.selected || state.drafts.size)) {
    try { storePageRefresh(); } catch {}
    saveDeviceWorkspace();
  }
});
function refreshPage() {
  if (state.selected) state.drafts.set(state.selected, $('prompt').value);
  // A tunnel can drop after a successful probe. Keep the native document alive
  // and let its reconnect path refresh the catalog and transcript in place.
  if (nativeShell()) {
    closeTools();
    if (state.tunnelOnline === false) {
      feedback(state.tunnelRetrying ? '正在后台重连，连接恢复后会刷新当前会话。' : '连接已断开，重新连接后会刷新当前会话。', 'refresh');
      return;
    }
    return reconnect();
  }
  try { storePageRefresh(); }
  catch { feedback('无法暂存草稿，请先复制草稿后再刷新。'); closeTools(); return; }
  window.location.reload();
}
function restorePageRefresh() {
  if (state.refreshRestored) return null; state.refreshRestored = true;
  try {
    const raw = sessionStorage.getItem(instanceStorageKey('dsh.pageRefresh')); sessionStorage.removeItem(instanceStorageKey('dsh.pageRefresh'));
    if (!raw) return null; const saved = JSON.parse(raw);
    if (!saved || typeof saved.savedAt !== 'number' || Date.now() - saved.savedAt > 600000 || !Array.isArray(saved.drafts)) return null;
    for (const row of saved.drafts) if (Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'string') state.drafts.set(row[0], row[1]);
    return typeof saved.selected === 'string' && (state.sessions.some(row => sessionId(row) === saved.selected) || isChildSession(saved.selected)) ? saved.selected : null;
  } catch { return null; }
}
async function connect(epoch = state.connectionEpoch) {
  const current = () => epoch === state.connectionEpoch && !(nativeShell() && state.tunnelOnline === false);
  const bootstrap = await api.bootstrap(); if (!current()) return; if (typeof bootstrap.csrfToken !== 'string' || !bootstrap.csrfToken) throw new Error('无法取得连接凭据'); state.csrf = bootstrap.csrfToken;state.streamReplay=bootstrap.streamReplay===true;state.sessionStatusSupported=bootstrap.sessionStatus===true;state.activityInbox.etag=null;state.activityInbox.lastAttempt=-Infinity;
  const instanceLink = $('manage-dsh-instances');
  if (nativeShell() && !instancePath && bootstrap.instancesOnly && bootstrap.dshInstances) {
    window.location.replace('/instances/');
    return;
  }
  if (instanceLink) {
    instanceLink.hidden = !bootstrap.dshInstances && !bootstrap.dshInstanceName && !instancePath;
    if (nativeShell()) instanceLink.removeAttribute('target');
    if (bootstrap.dshInstanceName) {
      instanceLink.textContent = `DSH 实例 · ${bootstrap.dshInstanceName}`;
      instanceLink.removeAttribute('target');
      instanceLink.title = '打开 DSH 实例管理';
      document.title = `${bootstrap.dshInstanceName} · 栖桥`;
    }
  }
  state.lastSessionResume = bootstrap.lastSessionResume === true;
  state.operationReceipts = bootstrap.operationReceipts === 1;
  state.piEnabled = bootstrap.piEnabled === true;
  state.managedDshGeneration = bootstrap.managedDshGeneration;
  if (state.managedDshGeneration === null) { status(false, 'DSH 正在启动…'); return; }
  closeFeed(); status(true);
  // The first event peer replays pending approvals; claim ownership before any session RPC opens it.
  await loadInteractions(); if (!current()) return;
  await loadSessions(); if (!current()) return;void refreshSessionStatus(true);
  if (state.feedbackSource === 'refresh') feedback('');
  const restored = restorePageRefresh();
  if (await resumeExplicitSession(current)) { if (current()) { openFeed(); void restorePendingWrites(epoch); } return; }
  const workspace = restoreDeviceWorkspace();
  const resume = restored || workspace?.id;
  if (!state.selected && resume && (sessionEngine(resume) !== 'pi' || state.piEnabled)) { await selectSession(resume, { rememberLastSession: false, scroll: workspace?.id === resume ? workspace.scroll : null }); if (current()) { openFeed(); void restorePendingWrites(epoch); } return; }
  void restorePendingWrites(epoch);
  if (state.engine === 'pi' && !state.piEnabled) { await chooseEngine('dsh', { rememberLastSession: false }); return; }
  if (!state.engine && state.preferredHarness) {
    const piUnavailable = state.preferredHarness === 'pi' && !state.piEnabled;
    const selecting = chooseEngine(piUnavailable ? 'dsh' : state.preferredHarness, { rememberLastSession: false });
    if (piUnavailable) feedback('当前控制台未启用 pi，已打开 DSH。');
    await selecting;
    return;
  }
  if (state.piEnabled && !state.engine) { openEnginePicker(true); return; }
  if(state.streamReplay && state.selected)startView(state.selected);
  if(isChildSession(state.selected))beginChildVisit(state.selected,true);
  await loadHistory(); if (current()) openFeed();
}
function reconnect() {
  if (nativeShell() && state.tunnelOnline === false) return Promise.resolve();
  if (state.reconnectPending) return state.reconnectPending.promise;
  const ticket = { epoch: state.connectionEpoch }; state.reconnectPending = ticket; $('reconnect').disabled = true;
  ticket.promise = (async () => {
    try { await connect(ticket.epoch); } catch (error) { if (ticket.epoch === state.connectionEpoch) showError(error); }
    finally { if (state.reconnectPending === ticket) { state.reconnectPending = null; $('reconnect').disabled = false; } }
  })();
  return ticket.promise;
}
window.addEventListener?.('dsh-tunnel-state', event => {
  if (!nativeShell() || typeof event.detail?.online !== 'boolean') return;
  const { online, harness } = event.detail;
  if (harness === 'dsh' || harness === 'pi') state.preferredHarness = harness;
  state.tunnelRetrying = event.detail.retrying !== false;
  if (state.tunnelOnline === online) { if (!online) status(false); return; }
  state.tunnelOnline = online;
  if (online) { if (!state.connected || !state.csrf) void reconnect(); return; }
  state.connectionEpoch++; state.csrf = null; state.reconnectPending = null;
  state.historyRequest++; state.interactionsRequest++; state.workspaces.request++; state.workspaces.groupingRequest++;
  state.historyAbort?.abort(); state.interactionAbort?.abort(); state.interactionPending = null;
  state.pollTicket = null; state.pollBusy = false; state.sessionsBusy = false; state.loading = false;
  state.interactionBusy.clear(); state.cancelling.clear();
  if (!$('engine-picker').hidden) closeEnginePicker();
  // Keep the transcript and composer intact; old approvals require a fresh ownership read.
  for (const card of $('questions').children) card.dataset.stale = 'true';
  delete $('questions').dataset.signature; renderInteractions([]); closeJobStreams(); status(false);
});
state.usageOpen = false;
function usageNumber(value) { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null; }
function renderUsage() {
  const values = state.projectionValues || {}, usage = values.tokenUsage || {}, pressure = values.contextPressure || {};
  const format = value => value === null ? '暂无数据' : value.toLocaleString('zh-CN');
  const uncached = usageNumber(usage.uncachedInputTokens), read = usageNumber(usage.cacheReadTokens), write = usageNumber(usage.cacheWriteTokens), output = usageNumber(usage.outputTokens);
  const input = [uncached,read,write].every(value => value !== null) ? uncached + read + write : null;
  const total = input !== null && output !== null ? input + output : null;
  const hit = input !== null && read !== null && input > 0 ? `${(read / input * 100).toFixed(1)}%` : input === 0 ? '暂无请求' : '暂无数据';
  const used = usageNumber(pressure.pressureTokens), limit = usageNumber(pressure.contextWindow);
  const root = $('usage-metrics'); root.replaceChildren();
  const metrics = [
    ['会话轮数', format(state.selected ? usageNumber(values.sessionStats?.turns) : null), '按 DSH 已记录的会话轮次统计'],
    ['累计 Token', format(state.selected ? total : null), `输入 ${format(input)} · 输出 ${format(output)}`],
    ['缓存命中率', state.selected ? hit : '暂无数据', `读取 ${format(read)} · 写入 ${format(write)} Token`],
    ['当前上下文已使用', format(state.selected ? used : null), used !== null && limit !== null && limit > 0 ? `${(used / limit * 100).toFixed(1)}% · 容量 ${format(limit)} Token` : `容量 ${format(limit)} Token`]
  ];
  const ratios = [null,null,state.selected && input !== null && input > 0 ? read / input : null,state.selected && used !== null && limit !== null && limit > 0 ? used / limit : null];
  for (const [index,[label,value,detail]] of metrics.entries()) {
    const row = node('div', `dashboard-card dashboard-card-${index}`), description = node('dd','',value);
    row.append(node('dt','',label));
    if (index >= 2) {
      const ratio = ratios[index], gauge = node('div', 'dashboard-gauge');
      gauge.setAttribute('aria-hidden','true'); gauge.dataset.known = String(ratio !== null);
      gauge.style.setProperty('--gauge-turn', `${ratio === null ? 0 : Math.max(0,Math.min(1,ratio))}turn`);
      if (index === 3 && ratio !== null && ratio >= .85) gauge.classList.add('dashboard-gauge-high');
      const center = node('span','dashboard-gauge-center', ratio === null ? '—' : `${(ratio * 100).toFixed(1)}%`);
      gauge.append(center); row.append(gauge);
    }
    description.append(node('small','',detail)); row.append(description);
    if (index === 1) {
      const bar = node('div','dashboard-token-bar'); bar.setAttribute('aria-hidden','true');
      const inputBar = node('span'); inputBar.style.width = `${total !== null && total > 0 ? input / total * 100 : 0}%`; bar.append(inputBar); row.append(bar);
    }
    root.append(row);
  }
  $('usage-session').textContent = state.selected ? selectedTitle(state.selected) : '选择会话后查看';
  $('usage-note').textContent = 'Token 为本会话累计用量；缓存命中率为缓存读取量占输入 Token 的比例。上下文显示最近一次模型请求的实测用量，压缩后会变化；未返回的数据不作估算。';
}
function closeUsage(restoreFocus = true) {
  if (!state.usageOpen) return;
  state.usageOpen = false; state.usageOpenedBySwipe = false; stopMotion('usage', $('usage-panel')); $('usage-panel').hidden = true; $('usage-scrim').hidden = true; $('main').inert = false; $('open-usage').setAttribute('aria-expanded', 'false');
  if (restoreFocus) $('open-usage').focus();
}
function openUsage(fromSwipe = false) {
  closeSidebar(); toggleMessageHub(false); closeTools(); state.usageOpen = true; state.usageOpenedBySwipe = fromSwipe;
  renderUsage(); $('usage-panel').hidden = false; $('usage-scrim').hidden = false; $('main').inert = true; $('open-usage').setAttribute('aria-expanded', 'true'); $('close-usage').focus(); revealSurface('usage', $('usage-panel'), 0);
  if (!reducedMotion() && window.gsap?.fromTo && !state.sideSwipe?.locked) window.gsap.fromTo([...$('usage-metrics').children], { opacity:0, y:8 }, { opacity:1, y:0, duration:.24, stagger:.035, ease:'power2.out', clearProps:'opacity,transform' });
}
let sideSwipeSettlement = null;
function sideSwipeCleanup(swipe) {
  if (!swipe?.panel) return;
  clearTimeout(swipe.timer);
  for (const [element, styles] of swipe.styles) for (const [name, value] of Object.entries(styles)) element.style[name] = value;
  swipe.panel.classList.remove('side-swipe-panel'); swipe.scrim.classList.remove('side-swipe-scrim');
  if (swipe.kind === 'usage') { swipe.panel.hidden = !state.usageOpen; swipe.scrim.hidden = !state.usageOpen; }
  if (sideSwipeSettlement === swipe) sideSwipeSettlement = null;
}
function sideSwipePaint(swipe, progress) {
  swipe.progress = Math.max(0, Math.min(swipe.width, progress));
  const offset = swipe.kind === 'sidebar' ? swipe.progress - swipe.width : swipe.width - swipe.progress;
  swipe.panel.style.transform = `translate3d(${offset}px,0,0)`;
  swipe.scrim.style.opacity = String(swipe.progress / swipe.width);
}
function sideSwipePrepare(swipe, dx) {
  swipe.kind = swipe.target === $('sidebar') || (swipe.target === $('conversation') && dx > 0) ? 'sidebar' : 'usage';
  // The desktop sidebar is part of the layout, not a sliding surface.
  if (swipe.kind === 'sidebar' && window.matchMedia('(min-width:701px)').matches) return false;
  swipe.panel = $(swipe.kind === 'sidebar' ? 'sidebar' : 'usage-panel');
  swipe.scrim = $(swipe.kind === 'sidebar' ? 'scrim' : 'usage-scrim');
  swipe.wasOpen = swipe.kind === 'sidebar' ? swipe.panel.classList.contains('open') : state.usageOpen;
  swipe.opening = swipe.target === $('conversation');
  if (swipe.opening && swipe.wasOpen) { swipe.panel = null; return false; }
  if (swipe.kind === 'usage') { stopMotion('usage', swipe.panel); if (!swipe.wasOpen) renderUsage(); }
  swipe.styles = [swipe.panel, swipe.scrim].map(element => [element, Object.fromEntries(['transform','transition','opacity','willChange'].map(name => [name, element.style[name] || '']))]);
  swipe.panel.hidden = false; swipe.scrim.hidden = false;
  swipe.panel.classList.add('side-swipe-panel'); swipe.scrim.classList.add('side-swipe-scrim');
  const bounds = swipe.panel.getBoundingClientRect(), inset = swipe.kind === 'usage' && Number.isFinite(bounds.right) ? Math.max(0, (window.innerWidth || bounds.right) - bounds.right) : 0;
  swipe.width = Math.max(1, Math.min((bounds.width || 320) + inset, window.innerWidth || 320));
  swipe.panel.style.transition = 'none'; swipe.scrim.style.transition = 'none';
  swipe.panel.style.willChange = 'transform'; swipe.scrim.style.willChange = 'opacity';
  return true;
}
function sideSwipeStart(event) {
  sideSwipeCancel(); sideSwipeCleanup(sideSwipeSettlement);
  if (event.touches.length !== 1 || engineCardTransition || state.messageHub.open || floatingTools.drag || String(window.getSelection?.() || '')) return;
  const target = event.target;
  const sidebarRow = event.currentTarget === $('sidebar') && target.closest?.('button.session,button.session-workspace-heading');
  if (target.closest?.('input,textarea,select,summary,dialog,#message-hub,#floating-tools,[contenteditable]:not([contenteditable="false"])') || (!sidebarRow && target.closest?.('button,a'))) return;
  let node = target;
  while (node) { if (node.scrollWidth > node.clientWidth + 2) return; if (node === event.currentTarget) break; node = node.parentElement; }
  const touch = event.touches[0];
  state.sideSwipe = { x: touch.clientX, y: touch.clientY, id: touch.identifier, target: event.currentTarget, origin: target, time: performance.now(), lastX: touch.clientX, velocity: 0, moved: false, locked: false };
}
function sideSwipeMove(event) {
  const swipe = state.sideSwipe; if (!swipe) return;
  swipe.moved = true;
  if (event.touches.length !== 1 || String(window.getSelection?.() || '')) { sideSwipeCancel(); return; }
  const touch = event.touches[0];
  if (touch.identifier !== swipe.id) { sideSwipeCancel(); return; }
  const dx = touch.clientX - swipe.x, dy = touch.clientY - swipe.y, now = performance.now();
  if (!swipe.locked) {
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 2) return;
    // Do not discard a slightly diagonal start. Lock only a clear direction.
    if (Math.abs(dy) >= 10 && Math.abs(dy) > Math.abs(dx) * 1.35) { sideSwipeCancel(); return; }
    if (Math.abs(dx) < 2 || Math.abs(dx) <= Math.abs(dy)) return;
    if ((swipe.target === $('sidebar') && dx >= 0) || event.cancelable === false) { sideSwipeCancel(); return; }
    swipe.advanceUsage = swipe.target === $('usage-panel') && state.usageOpen && dx < 0;
    if (!swipe.advanceUsage && !sideSwipePrepare(swipe, dx)) { sideSwipeCancel(); return; }
    swipe.locked = true;
  }
  if (event.cancelable === false) { sideSwipeCancel(); return; }
  event.preventDefault?.();
  const elapsed = now - swipe.time;
  if (elapsed > 0) swipe.velocity = (touch.clientX - swipe.lastX) / elapsed;
  swipe.time = now; swipe.lastX = touch.clientX;
  if (swipe.advanceUsage) { previewEngineCard(swipe, dx); return; }
  const travel = swipe.kind === 'sidebar' ? dx : -dx;
  sideSwipePaint(swipe, (swipe.wasOpen ? swipe.width : 0) + travel);
}
function sideSwipeSettle(swipe, open) {
  // Commit semantics at release; the temporary surface stays visible only for its settling motion.
  if (open !== swipe.wasOpen) {
    if (swipe.kind === 'sidebar') { if (open) openSidebar(); else closeSidebar(); }
    else if (open) { openUsage(true); stopMotion('usage', swipe.panel); } else closeUsage();
  }
  swipe.panel.hidden = false; swipe.scrim.hidden = false;
  sideSwipePaint(swipe, swipe.progress);
  if (reducedMotion()) { sideSwipeCleanup(swipe); return; }
  // Flush the finger position before enabling the release transition.
  swipe.panel.getBoundingClientRect();
  swipe.panel.style.transition = 'transform 180ms cubic-bezier(.2,.7,.3,1)'; swipe.scrim.style.transition = 'opacity 180ms ease';
  sideSwipePaint(swipe, open ? swipe.width : 0);
  sideSwipeSettlement = swipe; swipe.timer = setTimeout(() => sideSwipeCleanup(swipe), 200);
}
function sideSwipeCancel() {
  const swipe = state.sideSwipe; state.sideSwipe = null;
  if (swipe?.panel) sideSwipeSettle(swipe, swipe.wasOpen);
  releaseEnginePreview(swipe);
}
let engineCardTransition = null;
function canAdvanceEngine() {
  return state.usageOpenedBySwipe && state.piEnabled && state.engine && state.connected && $('engine-picker').hidden;
}
function engineCardPose(progress) {
  return { transform: `translateX(${-18 * progress}%) scale(${1 - .16 * progress})`, borderRadius: `${24 * progress}px` };
}
function previewEngineCard(swipe, dx) {
  const panel = $('usage-panel');
  if (!canAdvanceEngine() || reducedMotion() || !panel.animate) return;
  if (!swipe.enginePreview) {
    stopMotion('usage', panel);
    swipe.enginePreview = panel.animate([engineCardPose(0), engineCardPose(1)], { duration: 100, fill: 'both' });
    swipe.enginePreview.pause();
  }
  swipe.engineProgress = Math.min(1, Math.max(0, -dx / Math.max(110, (window.innerWidth || 390) * .43)));
  swipe.enginePreview.currentTime = swipe.engineProgress * 100;
}
function releaseEnginePreview(swipe) {
  if (!swipe?.enginePreview) return;
  const preview = swipe.enginePreview;
  swipe.enginePreview = null;
  if (reducedMotion() || !$('usage-panel').getClientRects().length) { preview.cancel(); return; }
  const rollback = $('usage-panel').animate([engineCardPose(swipe.engineProgress), engineCardPose(0)], { duration: 170, easing: 'cubic-bezier(.2,.8,.3,1)' });
  preview.cancel();
  return rollback;
}
async function switchEngineCard(engine, outgoing, swipe) {
  const previous = state.engine;
  if (engineCardTransition || !state.connected || (engine === 'pi' && !state.piEnabled)) { releaseEnginePreview(swipe); return; }
  if (!previous || previous === engine || reducedMotion() || !outgoing.animate || !$('main').animate) {
    swipe?.enginePreview?.cancel();
    if (outgoing === $('usage-panel')) closeUsage(false);
    return chooseEngine(engine);
  }
  const selection = state.selected;
  const transition = outgoing.animate([engineCardPose(swipe?.engineProgress || 0), { ...engineCardPose(1), opacity: .65, transform: 'translateX(-38%) scale(.82)' }], { duration: 155, easing: 'cubic-bezier(.25,.7,.32,1)', fill: 'forwards' });
  engineCardTransition = transition;
  swipe?.enginePreview?.cancel();
  try {
    await transition.finished;
    if (outgoing.hidden || !state.connected || state.engine !== previous || state.selected !== selection) return;
    if (outgoing === $('usage-panel')) closeUsage(false);
    const selecting = chooseEngine(engine);
    const main = $('main');
    if (outgoing === $('usage-panel')) $('conversation').focus({ preventScroll: true });
    const entry = main.animate([
      { transform: 'translateX(24%) scale(.9)', clipPath: 'inset(0 round 22px)', opacity: .75 },
      { transform: 'translateX(0) scale(1)', clipPath: 'inset(0 round 0px)', opacity: 1 }
    ], { duration: 280, easing: 'cubic-bezier(.18,.84,.26,1)' });
    await entry.finished;
    return selecting;
  } catch (error) {
    if (error.name !== 'AbortError') throw error;
  } finally {
    transition.cancel();
    engineCardTransition = null;
  }
}
function advanceFromUsage(swipe) {
  if (!state.usageOpen) return;
  state.sideSwipeClickUntil = performance.now() + 400;
  state.sideSwipeClickTarget = swipe.origin;
  if (canAdvanceEngine()) return switchEngineCard(state.engine === 'dsh' ? 'pi' : 'dsh', $('usage-panel'), swipe);
  releaseEnginePreview(swipe);
  closeUsage(false);
  $('conversation').focus({ preventScroll: true });
}
function sideSwipeEnd(event) {
  const swipe = state.sideSwipe; state.sideSwipe = null; if (!swipe) return;
  const touch = event.changedTouches[0];
  if (event.changedTouches.length !== 1 || touch.identifier !== swipe.id || String(window.getSelection?.() || '')) {
    if (swipe.panel) sideSwipeSettle(swipe, swipe.wasOpen);
    releaseEnginePreview(swipe);
    return;
  }
  const dx = touch.clientX - swipe.x, dy = touch.clientY - swipe.y;
  if (swipe.advanceUsage || (!swipe.moved && swipe.target === $('usage-panel') && dx < 0)) {
    if (dx <= -56 && -dx >= Math.abs(dy) * 1.6) return advanceFromUsage(swipe);
    return releaseEnginePreview(swipe);
  }
  if (swipe.locked) {
    const direction = swipe.kind === 'sidebar' ? 1 : -1;
    const travel = (swipe.opening ? 1 : -1) * direction * dx;
    const velocity = performance.now() - swipe.time <= 100 ? (swipe.opening ? 1 : -1) * direction * swipe.velocity : 0;
    const commit = travel >= Math.min(56, swipe.width * .18) || (travel >= 18 && velocity >= .35);
    state.sideSwipeClickUntil = performance.now() + 400; state.sideSwipeClickTarget = swipe.origin;
    sideSwipeSettle(swipe, commit ? swipe.opening : swipe.wasOpen); return;
  }
  // Preserve synthetic/older clients that report only a start and end, but never reinterpret a vertical move.
  if (swipe.moved || Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
  if (swipe.target === $('usage-panel')) { if (dx > 0) closeUsage(); return; }
  if (swipe.target === $('sidebar')) { if (dx < 0) closeSidebar(); return; }
  if (dx > 0) { closeUsage(false); openSidebar(); } else openUsage(true);
}
function initializeSidePanels() {
  $('open-usage').addEventListener('click', () => openUsage()); $('close-usage').addEventListener('click', () => closeUsage()); $('usage-scrim').addEventListener('click', () => closeUsage());
  for (const id of ['conversation','sidebar','usage-panel']) { const area = $(id); area.addEventListener('touchstart', sideSwipeStart, { passive:true }); area.addEventListener('touchmove', sideSwipeMove, { passive:false }); area.addEventListener('touchend', sideSwipeEnd, { passive:true }); area.addEventListener('touchcancel', sideSwipeCancel, { passive:true });
    area.addEventListener('click', event => { if (performance.now() < (state.sideSwipeClickUntil || 0) && (event.target === state.sideSwipeClickTarget || state.sideSwipeClickTarget?.contains?.(event.target))) { event.preventDefault(); event.stopImmediatePropagation(); } }, true); }
  $('usage-panel').addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); closeUsage(); } else if (event.key === 'Tab') { event.preventDefault(); $('close-usage').focus(); } });
}
function closeSidebar() {
  const wasOpen = $('sidebar').classList.contains('open'); $('sidebar').classList.remove('open'); $('scrim').classList.remove('open'); $('open-sidebar').setAttribute('aria-expanded', 'false'); $('sidebar').removeAttribute('aria-modal'); $('sidebar').removeAttribute('role'); $('main').inert = false;
  if (wasOpen) $('open-sidebar').focus();
}
function openSidebar() { closeUsage(false); $('sidebar').classList.add('open'); $('scrim').classList.add('open'); $('open-sidebar').setAttribute('aria-expanded', 'true'); $('sidebar').setAttribute('role', 'dialog'); $('sidebar').setAttribute('aria-modal', 'true'); $('main').inert = true; $('close-sidebar').focus(); }
function trapSidebar(event) {
  if (!$('sidebar').classList.contains('open')) return;
  if (event.key === 'Escape') { event.preventDefault(); closeSidebar(); return; }
  if (event.key !== 'Tab') return;
  const targets = [...$('sidebar').querySelectorAll('button:not([disabled]), summary, [tabindex="0"]')].filter(el => el.getClientRects().length);
  if (!targets.length) return;
  if (event.shiftKey && document.activeElement === targets[0]) { event.preventDefault(); targets.at(-1).focus(); }
  if (!event.shiftKey && document.activeElement === targets.at(-1)) { event.preventDefault(); targets[0].focus(); }
}
function renderQueue() {
  $('queue-count').textContent = String(state.queue.length); const root = $('queue-items');
  const signature = JSON.stringify([state.selected, state.queue]); if (root.dataset.signature === signature) { updateControls(); return; }
  root.dataset.signature = signature; root.replaceChildren();
  if (!state.queue.length) root.append(node('p', 'helper', '队列为空。运行中的会话可继续排队发送消息。'));
  for (const item of state.queue) {
    const id = item.id ?? item.itemId; const row = node('div', 'queue-item'); row.append(node('div', 'queue-text', contentText(item.content) || item.text || '待处理消息'));
    if (id) row.append(button('编辑', () => {
      const original = contentText(item.content) || item.text || ''; const editor = node('textarea'); editor.value = original; editor.setAttribute('aria-label', '编辑队列消息');
      const actions = node('div', 'interaction-actions'); actions.append(button('保存', () => { if (editor.value.trim()) queueAction(id, { kind: 'edit', content: [{ type: 'text', text: editor.value.trim() }] }); }), button('取消', () => { delete root.dataset.signature; renderQueue(); }));
      row.replaceChildren(editor, actions); editor.focus();
    }), button('立即引导', () => queueAction(id, { kind: 'steer' })), button('移除', () => queueAction(id, { kind: 'remove' })));
    root.append(row);
  }
  updateControls();
}
async function queueAction(itemId, action) {
  const id = state.selected; if (!id || state.loading) return;
  state.loading = true; updateControls();
  try { await api.post(`/api/sessions/${encodeURIComponent(id)}/queue`, { itemId, action }); await loadHistory(id); }
  catch (error) { feedback(error.uncertain ? '队列操作结果无法确认，请刷新后检查。' : `队列操作失败：${error.message}`); }
  finally { state.loading = false; updateControls(); }
}
async function clearQueue() {
  const id = state.selected; if (!id || state.loading || !state.queue.length) return;
  state.loading = true; updateControls(); const items = [...state.queue];
  try { for (const item of items) { if (id !== state.selected) break; await api.post(`/api/sessions/${encodeURIComponent(id)}/queue`, { itemId: item.id ?? item.itemId, action: { kind: 'remove' } }); } await loadHistory(id); }
  catch (error) { feedback(`清空队列未完成：${error.message}。请刷新后检查。`); }
  finally { state.loading = false; updateControls(); }
}
function commandCurrent(dialog) { return state.commandDialog === dialog && dialog.id === state.selected && dialog.generation === state.generation && dialog.epoch === state.connectionEpoch; }
function commandStatus(kind, text, result) {
  $('command-status').className = kind === 'error' ? 'form-error' : `helper command-${kind}`;
  $('command-status').textContent = text; $('command-result').textContent = result || ''; $('command-result').hidden = !result;
}
function closeCommands() { $('command-dialog').close(); state.commandDialog = null; }
function updateCommandControls(dialog = state.commandDialog) {
  const locked = !dialog || dialog.tab !== 'commands' || dialog.loading || dialog.busy || dialog.locked;
  $('execute-command').disabled = Boolean(locked || !dialog.command || !state.connected || !commandCurrent(dialog));
  $('command-input').disabled = Boolean(locked);
  for (const item of $('command-list').querySelectorAll('button')) item.disabled = Boolean(dialog?.busy || dialog?.uncertain);
  $('skill-tab').disabled = Boolean(dialog?.busy);
}
function chooseCommand(dialog, command) {
  if (!commandCurrent(dialog) || dialog.busy || dialog.uncertain) return;
  dialog.command = command; dialog.locked = false; $('command-input').value = '';
  $('command-input-field').hidden = !command.input; $('command-input-hint').textContent = command.input?.hint || '';
  $('command-input').placeholder = command.input?.hint || '';
  for (const item of $('command-list').querySelectorAll('button')) item.setAttribute('aria-pressed', String(item.dataset.name === command.name));
  commandStatus('ready', `已选择 /${command.name}，点击“执行命令”才会执行。`); updateCommandControls(dialog);
  state.commandDrafts.set(dialog.id, { name: command.name, input: '' });
  if (command.input && dialog.tab === 'commands') $('command-input').focus();
}
function filterCommandCatalog() {
  const words = $('command-search').value.toLowerCase().replace(/^\s*\//, '').trim().split(/\s+/);
  for (const list of ['command-list', 'skill-list']) {
    for (const item of $(list).children) {
      item.hidden = !words.every(word => item.dataset.search.includes(word));
    }
  }
}
function catalogChoice(list, entry, choose) {
  const item = button('', choose, 'command-choice');
  item.dataset.name = entry.name;
  item.dataset.search = `${entry.name} ${entry.description}`.toLowerCase();
  item.append(node('strong', '', `/${entry.name}`), node('span', '', entry.description));
  $(list).append(item);
  return item;
}
function insertSkill(dialog, skill) {
  if (!commandCurrent(dialog) || !state.connected || state.loading) return;
  const prompt = $('prompt');
  const draft = prompt.value.trim() === '/' ? '' : prompt.value;
  const separator = draft && !/\s$/.test(draft) ? ' ' : '';
  prompt.value = `${draft}${separator}/${skill.name} `;
  state.drafts.set(dialog.id, prompt.value);
  closeCommands(); resizePrompt(); saveDeviceWorkspace(); prompt.focus();
}
async function showCommandCatalog(tab) {
  const dialog = state.commandDialog;
  if (!dialog || !commandCurrent(dialog) || dialog.busy) return;
  dialog.tab = tab;
  const skills = tab === 'skills';
  $('command-panel').hidden = skills;
  $('skill-panel').hidden = !skills;
  $('command-tab').setAttribute('aria-pressed', String(!skills));
  $('skill-tab').setAttribute('aria-pressed', String(skills));
  updateCommandControls(dialog);
  if (!skills || dialog.skillsLoading || dialog.skillsLoaded) return;
  dialog.skillsLoading = true;
  $('skill-status').textContent = '正在加载技能…';
  try {
    const catalog = await api.request(`/api/sessions/${encodeURIComponent(dialog.id)}/skills`);
    if (!commandCurrent(dialog)) return;
    if (!Array.isArray(catalog)) throw new Error('技能列表格式无效');
    const entries = catalog.filter(item => typeof item?.name === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(item.name) && typeof item.description === 'string');
    for (const entry of entries) catalogChoice('skill-list', entry, () => insertSkill(dialog, entry));
    filterCommandCatalog();
    dialog.skillsLoaded = true;
    $('skill-status').textContent = entries.length ? '选择技能可插入消息草稿。' : '此会话暂无可用技能。';
  } catch (error) {
    if (commandCurrent(dialog)) $('skill-status').textContent = `无法加载技能：${error.message}。点击「技能」重试。`;
  } finally { dialog.skillsLoading = false; }
}
async function openCommands() {
  if (!state.connected || !state.selected || state.loading || state.commandDialog) return;
  const dialog = { id: state.selected, generation: state.generation, epoch: state.connectionEpoch, loading: true, command: null };
  state.commandDialog = dialog; $('command-list').replaceChildren(); $('command-input-field').hidden = true;
  $('skill-list').replaceChildren(); $('skill-status').textContent = ''; $('command-search').value = '';
  $('command-input').value = ''; commandStatus('loading', '正在加载命令…');
  void showCommandCatalog('commands'); $('command-dialog').showModal();
  try {
    const catalog = await api.request(`/api/sessions/${encodeURIComponent(dialog.id)}/commands`);
    if (!commandCurrent(dialog)) return;
    if (!Array.isArray(catalog)) throw new Error('命令列表格式无效');
    const commands = catalog.filter(item => typeof item?.name === 'string' && item.name && typeof item.description === 'string');
    dialog.loading = false;
    for (const command of commands) {
      const item = catalogChoice('command-list', command, () => chooseCommand(dialog, command));
      item.setAttribute('aria-pressed', 'false');
    }
    filterCommandCatalog();
    const draft = state.commandDrafts.get(dialog.id); const restored = commands.find(item => item.name === draft?.name);
    if (restored) { chooseCommand(dialog, restored); $('command-input').value = draft.input || ''; state.commandDrafts.set(dialog.id, draft); }
    if (draft?.locked) {
      dialog.locked = true; dialog.uncertain = true;
      commandStatus('uncertain', '上次命令已提交，结果需要在会话历史中核对。不会重试；已保留命令和参数。');
    } else if (!restored) commandStatus('ready', commands.length ? '请选择命令。' : '此会话暂无可用命令。');
    updateCommandControls(dialog);
  } catch (error) { if (commandCurrent(dialog)) { dialog.loading = false; commandStatus('error', `无法加载命令：${error.message}`); updateCommandControls(dialog); } }
}
async function executeCommand(event) {
  event.preventDefault(); const dialog = state.commandDialog;
  if (!dialog || !commandCurrent(dialog) || $('execute-command').disabled || dialog.busy || dialog.locked || !dialog.command || !state.connected) return;
  const command = dialog.command, input = $('command-input').value;
  if (command.input && (input.length > 16000 || /[\r\n\0]/.test(input))) { commandStatus('error', '参数最多 16000 字符，且不能包含换行或空字符。'); return; }
  dialog.busy = true; dialog.locked = true;
  const draft = { name: command.name, input: command.input ? input : '', locked: true }; state.commandDrafts.set(dialog.id, draft);
  updateCommandControls(dialog); commandStatus('loading', `正在执行 /${command.name}…`);
  let accepted = false;
  try {
    const data = await api.post(`/api/sessions/${encodeURIComponent(dialog.id)}/commands`, { name: command.name, ...(command.input ? { input } : {}) });
    if (!commandCurrent(dialog)) return;
    accepted = true;
    if (data?.unhandled === true) commandStatus('unhandled', '命令未被处理。请在原始 DSH 中检查此命令。');
    else if (typeof data?.commandId === 'string' && ['success', 'error'].includes(data.result?.kind)) {
      commandStatus(data.result.kind, data.result.kind === 'success' ? '命令执行成功。' : '命令执行失败。', typeof data.result.text === 'string' ? data.result.text : '');
    } else { accepted = false; dialog.uncertain = true; commandStatus('uncertain', '执行结果无法确认。请查看会话历史核对，不要重复执行；已保留命令和参数。'); }
    if (accepted) {
      draft.locked = false;
      try { await loadHistory(dialog.id); } catch { if (commandCurrent(dialog)) $('command-status').textContent += ' 历史刷新失败，请重新连接后核对；不要重复执行。'; }
    }
  } catch (error) {
    if (!commandCurrent(dialog)) return;
    if (error.uncertain || !error.status) { dialog.uncertain = true; commandStatus('uncertain', '执行结果无法确认。请查看会话历史核对，不要重复执行；已保留命令和参数。'); }
    else { dialog.locked = false; draft.locked = false; commandStatus('error', `命令未被接受：${error.message}`); }
  } finally { if (commandCurrent(dialog)) { dialog.busy = false; updateCommandControls(dialog); } }
}
function option(value, label) { const el = node('option', '', label); el.value = value; return el; }
const settingsCollator = new Intl.Collator('zh-Hans', { numeric: true, sensitivity: 'base' });
const standardEfforts = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function compareSettings(a, b) { return settingsCollator.compare(a, b); }
async function loadOptions(settings = state.sessionSettings) {
  const [models, permissions] = await Promise.allSettled([api.request('/api/models'), api.request('/api/permissions')]);
  if (state.sessionSettings !== settings) return;
  state.models = (models.status === 'fulfilled' ? models.value.groups || [] : []).flatMap(group =>
    (group.models || []).map(model => ({ provider: group.id, model: model.id, label: `${group.name || group.id} / ${model.name || model.id}`, reasoning: model.reasoning }))
  ).sort((a, b) => compareSettings(a.label, b.label) || compareSettings(a.provider, b.provider) || compareSettings(a.model, b.model));
  const current = currentSessionModel(state.projectionValues);
  const currentModelLabel = current?.model || (typeof state.projectionValues.model === 'string' ? state.projectionValues.model : '');
  $('model-select').replaceChildren(option('', currentModelLabel ? `保留 ${currentModelLabel}` : '保留默认模型'));
  state.models.forEach((model, index) => $('model-select').append(option(String(index), model.label)));
  const candidates = state.models.filter(model => model.model === currentModelLabel && (!current?.provider || model.provider === current.provider));
  const currentIndex = candidates.length === 1 ? state.models.indexOf(candidates[0]) : -1;
  $('model-select').value = currentIndex < 0 ? '' : String(currentIndex);
  modelChanged();
  if (modelEfforts().some(effort => effort.id === current?.reasoningEffort)) $('reasoning-select').value = current.reasoningEffort;
  reasoningChanged();
  const permission = state.projectionValues.permissions?.currentValue ?? state.projectionValues.permissionPreset ?? state.projectionValues.permission;
  const currentPermission = typeof permission === 'string' ? permission : permission?.value;
  state.permissions = [...(permissions.status === 'fulfilled' ? permissions.value.options || [] : [])]
    .filter(preset => preset.value !== currentPermission)
    .sort((a, b) => compareSettings(a.name || a.value, b.name || b.value) || compareSettings(a.value, b.value));
  $('permission-select').replaceChildren(option('', currentPermission || '保留当前权限'));
  state.permissions.forEach((preset, index) => $('permission-select').append(option(String(index), preset.name || preset.value)));
  $('permission-select').value = '';
  permissionChanged();
  const unavailable = [models.status === 'rejected' && '模型', permissions.status === 'rejected' && '会话权限'].filter(Boolean);
  return { modelsUnavailable: models.status === 'rejected', permissionsUnavailable: permissions.status === 'rejected', unavailable };
}
async function loadCreateOptions(dialog = state.dialog) {
  $('workspace-select').replaceChildren(option('', '使用默认工作目录'));
  $('agent-preset-select').replaceChildren(option('', '使用 DSH 默认预设'));
  const preferred = state.workspaces.items.find(row => row.workspaceId === dialog?.workspaceId);
  if (preferred) { $('workspace-select').append(option(preferred.workspaceId, `${preferred.title} · ${preferred.path}`)); $('workspace-select').value = preferred.workspaceId; workspaceChanged(false); }
  const results = await Promise.allSettled([api.request('/api/workspaces'), api.request('/api/agent-presets')]);
  if (state.dialog !== dialog) return 0;
  if (results[0].status === 'fulfilled' && Array.isArray(results[0].value.items)) {
    for (const workspace of results[0].value.items) {
      if (typeof workspace.workspaceId !== 'string' || !workspace.workspaceId || workspace.workspaceId === preferred?.workspaceId) continue;
      const label = workspace.title && workspace.path ? `${workspace.title} · ${workspace.path}` : workspace.title || workspace.path || workspace.workspaceId;
      $('workspace-select').append(option(workspace.workspaceId, label));
    }
  } else if (results[0].status === 'fulfilled') results[0] = { status: 'rejected' };
  if (results[1].status === 'fulfilled' && Array.isArray(results[1].value.presets)) {
    for (const preset of results[1].value.presets) {
      if (typeof preset.id !== 'string' || !preset.id || preset.broken) continue;
      const item = option(preset.id, `${preset.name || preset.id}${preset.isDefault ? '（DSH 默认）' : ''}`);
      if (preset.description) item.title = preset.description;
      $('agent-preset-select').append(item);
    }
  } else if (results[1].status === 'fulfilled') results[1] = { status: 'rejected' };
  if (dialog.workspaceId && !$('session-cwd').value.trim() && !dialog.workspaceEdited) { $('workspace-select').value = [...$('workspace-select').children].some(item => item.value === dialog.workspaceId) ? dialog.workspaceId : ''; workspaceChanged(false); }
  return results.filter(result => result.status === 'rejected').length;
}
function workspaceChanged(edited = true) {
  if (edited && state.dialog) state.dialog.workspaceEdited = true;
  if ($('workspace-select').value) $('session-cwd').value = '';
  $('session-cwd').disabled = Boolean($('workspace-select').value);
}
function cwdChanged() {
  if (state.dialog) state.dialog.workspaceEdited = true;
  if ($('session-cwd').value.trim()) $('workspace-select').value = '';
  $('workspace-select').disabled = Boolean($('session-cwd').value.trim());
}
function selectedModel() {
  const value = $('model-select').value;
  return value === '' ? null : state.models[Number(value)];
}
function modelEfforts(model = selectedModel()) {
  if (!Array.isArray(model?.reasoning?.efforts)) return [];
  const rank = effort => { const index = standardEfforts.indexOf(effort.id); return index < 0 ? standardEfforts.length : index; };
  return model.reasoning.efforts.filter(effort => typeof effort?.id === 'string' && effort.id && typeof effort.name === 'string')
    .sort((a, b) => rank(a) - rank(b) || compareSettings(a.name, b.name));
}
function modelChanged() {
  const efforts = modelEfforts(), defaultEffort = selectedModel()?.reasoning?.defaultEffort;
  const defaultName = efforts.find(effort => effort.id === defaultEffort)?.name;
  const model = selectedModel();
  const placeholder = defaultName ? `默认（${defaultName}）` : !model ? '随当前模型' : efforts.length ? '使用模型配置' : '此模型无可选档位';
  $('reasoning-select').replaceChildren(option('', placeholder));
  for (const effort of efforts) $('reasoning-select').append(option(effort.id, effort.name));
  $('reasoning-select').value = '';
  $('reasoning-select').disabled = !efforts.length;
  reasoningChanged();
}
function reasoningChanged() {
  const effort = modelEfforts().find(item => item.id === $('reasoning-select').value);
  $('reasoning-description').textContent = effort?.description || (effort ? `推理强度：${effort.name}` : '使用模型默认强度。');
}
function permissionChanged() {
  const value = $('permission-select').value, preset = value === '' ? null : state.permissions[Number(value)];
  $('permission-confirm').checked = false;
  $('permission-confirmation').hidden = $('permission-description').hidden = !preset;
  $('permission-description').textContent = preset?.description || (preset ? `将应用：${preset.name || preset.value}。操作范围由 DSH 此预设决定。` : '保留当前权限。选择其他预设后，需要由你明确确认。');
}
function workspaceRow(value) {
  return value && typeof value.workspaceId === 'string' && value.workspaceId.trim() && typeof value.title === 'string' && typeof value.path === 'string' && value.path.trim() && Array.isArray(value.sessionIds) && value.sessionIds.every(id => typeof id === 'string') && value.createdAt != null && value.updatedAt != null;
}
function workspaceOperation(key) { return state.workspaces.operations.get(key); }
function renderWorkspaces() {
  const store = state.workspaces, root = $('workspace-list'); root.replaceChildren();
  const create = workspaceOperation('create');
  $('register-workspace').disabled = !state.connected || Boolean(create?.busy || create?.uncertain);
  $('workspace-path').disabled = Boolean(create?.busy);
  $('workspace-create-status').textContent = create?.message || '';
  if (!store.items.length) root.append(node('p', 'helper', '暂无工作区。可注册主机上已有的目录。'));
  for (const workspace of store.items) {
    const id = workspace.workspaceId, key = `rename:${id}`, operation = workspaceOperation(key);
    const row = node('section', 'workspace-row'); row.dataset.workspaceId = id;
    row.append(node('h3', '', workspace.title || id), node('p', 'workspace-directory', workspace.path));
    const form = node('form', 'workspace-rename'), label = node('label', '', '工作区名称'), input = node('input');
    input.type = 'text'; input.value = store.drafts.has(id) ? store.drafts.get(id) : workspace.title;
    input.maxLength = 200; input.setAttribute('aria-label', `工作区名称：${workspace.title || id}`);
    input.addEventListener('input', () => store.drafts.set(id, input.value)); label.append(input);
    const save = node('button', '', '保存名称'); save.type = 'submit';
    save.disabled = !state.connected || Boolean(operation?.busy || operation?.uncertain); input.disabled = Boolean(operation?.busy);
    form.addEventListener('submit', event => { event.preventDefault(); return renameWorkspace(id, input.value); });
    form.append(label, save);
    const message = node('p', 'helper', operation?.message || ''); message.setAttribute('role', 'status');
    const choose = button('在此新建会话', () => { if (!state.connected) return; closeWorkspaces(); return openSessionDialog('create', id); });
    choose.disabled = !state.connected; row.append(form, message, choose); root.append(row);
  }
}
function openWorkspaces() {
  closeSidebar(); state.workspaces.open = true; $('workspace-dialog').showModal(); renderWorkspaces(); return refreshWorkspaces();
}
function closeWorkspaces() { state.workspaces.open = false; $('workspace-dialog').close(); }
async function refreshWorkspaces(manual = false) {
  const store = state.workspaces, ticket = ++store.request, epoch = store.epoch;
  const groupingTicket = ++store.groupingRequest, groupingEpoch = store.groupingEpoch;
  $('workspace-status').textContent = '正在加载工作区…';
  try {
    const data = await api.request('/api/workspaces');
    if (ticket !== store.request || epoch !== store.epoch || groupingTicket !== store.groupingRequest || groupingEpoch !== store.groupingEpoch) return false;
    if (!Array.isArray(data?.items) || !data.items.every(workspaceRow)) throw new Error('工作区列表格式无效');
    store.items = data.items;
    if (validSessionIds(data.pinnedSessionIds) && validSessionIds(data.archivedSessionIds)) adoptGrouping(data, groupingTicket, groupingEpoch, manual);
    if (manual) for (const [key, operation] of store.operations) if (operation.uncertain && !operation.busy) store.operations.set(key, { message: '已刷新目录，请核对结果后再操作。' });
    $('workspace-status').textContent = '工作区目录已更新。'; renderWorkspaces(); return true;
  } catch (error) {
    if (ticket === store.request && epoch === store.epoch && groupingTicket === store.groupingRequest && groupingEpoch === store.groupingEpoch) $('workspace-status').textContent = `加载失败：${error.message}。可点击刷新检查。`;
    return false;
  }
}
async function writeWorkspace(key, path, body, validReceipt) {
  const store = state.workspaces, previous = workspaceOperation(key);
  if (!state.connected || previous?.busy || previous?.uncertain) return;
  const operation = { busy: true, message: '正在保存…' }; store.operations.set(key, operation); store.epoch++; renderWorkspaces();
  try {
    const result = await api.post(path, body);
    if (!validReceipt(result)) { const error = new Error('服务器未确认工作区操作结果'); error.uncertain = true; throw error; }
    operation.message = key === 'create' ? (result.created ? '工作区已注册。' : '该目录已注册，已使用已有工作区。') : '工作区名称已保存。';
    store.epoch++;
    store.items = [...store.items.filter(row => row.workspaceId !== result.workspace.workspaceId), result.workspace];
    if (key !== 'create') store.drafts.delete(result.workspace.workspaceId);
    // Catalog failure after an accepted receipt must never turn the accepted write into a retry.
    await refreshWorkspaces();
  } catch (error) {
    store.epoch++; operation.uncertain = Boolean(error.uncertain);
    operation.message = operation.uncertain ? '操作结果无法确认。请点击“刷新 / 检查结果”核对后再操作；不会自动重试。' : `保存失败：${error.message}`;
  } finally { operation.busy = false; renderWorkspaces(); }
}
function registerWorkspace(event) {
  event.preventDefault(); const path = $('workspace-path').value.trim();
  if (!path) { $('workspace-create-status').textContent = '请输入主机上已存在的目录路径。'; return; }
  return writeWorkspace('create', '/api/workspaces', { path }, result => workspaceRow(result?.workspace) && typeof result.created === 'boolean');
}
function renameWorkspace(id, enteredTitle) {
  const operation = workspaceOperation(`rename:${id}`); if (operation?.busy || operation?.uncertain) return;
  state.workspaces.drafts.set(id, enteredTitle); const title = enteredTitle.trim();
  if (!title) { state.workspaces.operations.set(`rename:${id}`, { message: '请输入工作区名称。' }); renderWorkspaces(); return; }
  return writeWorkspace(`rename:${id}`, `/api/workspaces/${encodeURIComponent(id)}/rename`, { title }, result => workspaceRow(result?.workspace) && result.workspace.workspaceId === id && result.workspace.title === title);
}
function configureCreateFields(pi) {
  $('create-workspace-field').hidden = $('create-agent-field').hidden = Boolean(pi);
  if (pi) { $('workspace-select').value = ''; $('agent-preset-select').value = ''; }
  $('session-cwd').disabled = !pi && Boolean($('workspace-select').value);
  $('workspace-help').textContent = pi ? '留空则使用控制台所在目录。' : '已有工作空间与工作目录只能选择一项。留空则使用 DSH 默认值。';
}
async function openSessionDialog(mode, workspaceId = '') {
  if (state.loading || !state.connected) return;
  const id = state.selected; closeSidebar(); state.dialog = { mode, id, generation: state.generation, workspaceId, engine: state.engine || 'dsh' }; $('dialog-error').hidden = true;
  $('dialog-title').textContent = { create: '新建会话', rename: '重命名会话', fork: '创建分支' }[mode];
  $('save-session').textContent = { create: '创建会话', rename: '保存名称', fork: '创建分支' }[mode];
  $('name-field').hidden = mode !== 'rename'; $('create-fields').hidden = mode !== 'create';
  if (mode === 'create') {
    $('session-cwd').value = ''; $('workspace-select').value = ''; $('agent-preset-select').value = '';
    $('workspace-select').disabled = false;
    configureCreateFields(state.dialog.engine === 'pi');
  }
  $('session-name').value = mode === 'rename' ? $('session-title').textContent : '';
  $('session-dialog').showModal(); $('save-session').disabled = false;
  if (mode === 'create' && state.dialog.engine !== 'pi') {
    $('save-session').disabled = true;
    const dialog = state.dialog;
    const failed = await loadCreateOptions(dialog);
    if (state.dialog !== dialog) return;
    $('save-session').disabled = false;
    if (failed) { $('dialog-error').textContent = '部分工作空间或智能体预设暂时不可用。仍可使用默认值或填写工作目录创建会话。'; $('dialog-error').hidden = false; }
  } else if (mode === 'rename') $('session-name').focus();
}
async function openSessionSettings() {
  if (!state.selected || $('session-info').open) return;
  const isPi = sessionEngine(state.selected) === 'pi';
  $('session-info-values').hidden = !isPi;
  $('session-settings-form').hidden = isPi;
  if (isPi) return setSessionInfoOpen(true);
  const settings = { id: state.selected };
  state.sessionSettings = settings;
  const status = $('session-settings-status');
  status.textContent = '正在加载可选配置…';
  status.hidden = false;
  $('session-settings-error').hidden = true;
  $('permission-confirmation').hidden = $('permission-description').hidden = true;
  $('close-session-info').disabled = false;
  for (const [id, value] of [['model-select', 'model'], ['reasoning-select', 'effort'], ['permission-select', 'permission']]) {
    $(id).replaceChildren(option('', $(`session-info-${value}`).textContent));
    $(id).disabled = true;
  }
  $('save-session-settings').disabled = true;
  setSessionInfoOpen(true);
  const loaded = await loadOptions(settings);
  if (state.sessionSettings !== settings) return;
  settings.initialModel = $('model-select').value;
  settings.initialEffort = $('reasoning-select').value;
  $('model-select').disabled = loaded.modelsUnavailable;
  $('permission-select').disabled = loaded.permissionsUnavailable;
  $('save-session-settings').disabled = loaded.modelsUnavailable && loaded.permissionsUnavailable;
  status.hidden = !loaded.unavailable.length;
  status.textContent = loaded.unavailable.length ? `${loaded.unavailable.join('、')}列表暂时不可用` : '';
}
async function saveSessionSettings(event) {
  event.preventDefault();
  const settings = state.sessionSettings;
  const save = $('save-session-settings');
  if (!settings || settings.id !== state.selected || save.disabled || !state.connected) return;
  const message = $('session-settings-error');
  const fail = text => { message.textContent = text; message.hidden = false; };
  const modelValue = $('model-select').value;
  const effortValue = $('reasoning-select').value;
  const model = selectedModel();
  const modelEdited = model && (modelValue !== settings.initialModel || effortValue !== settings.initialEffort);
  const permissionValue = $('permission-select').value;
  const preset = permissionValue === '' ? null : state.permissions[Number(permissionValue)];
  if (preset && !$('permission-confirm').checked) return fail('请确认应用所选会话权限。');
  if (!modelEdited && !preset) return setSessionInfoOpen(false);
  const inputs = ['model-select', 'reasoning-select', 'permission-select', 'permission-confirm'].map($);
  const disabled = inputs.map(input => input.disabled);
  inputs.forEach(input => { input.disabled = true; });
  message.hidden = true;
  settings.submitting = save.disabled = $('close-session-info').disabled = true;
  const path = `/api/sessions/${encodeURIComponent(settings.id)}`;
  let modelSaved = false;
  try {
    if (modelEdited) {
      const efforts = modelEfforts(model);
      const selected = efforts.find(effort => effort.id === effortValue) || efforts.find(effort => effort.id === model.reasoning?.defaultEffort);
      const requested = { provider: model.provider, model: model.model, ...(selected ? { reasoningEffort: selected.id } : {}) };
      const matches = selection => selection?.provider === requested.provider && selection?.model === requested.model
        && (!requested.reasoningEffort || selection.reasoningEffort === requested.reasoningEffort);
      const receipt = await api.post(`${path}/model`, requested);
      if (state.sessionSettings !== settings) return;
      // The replay view can settle without rereading DSH. Read the projection
      // directly so the model header updates without interrupting the stream.
      let snapshot;
      try { snapshot = await api.history(settings.id); }
      catch {
        if (state.sessionSettings === settings) fail(matches(receipt?.selected)
          ? 'DSH 已确认模型选择，暂时无法读回当前模型。请重新打开会话核对。'
          : '无法确认模型切换结果。请重新打开会话核对。');
        return;
      }
      if (state.sessionSettings !== settings) return;
      const values = snapshot?.projections?.values || snapshot?.projections;
      if (values) updateSessionDetails(snapshot);
      if (!values || !matches(currentSessionModel(state.projectionValues))) return fail('DSH 当前模型未确认与所选设置一致，请核对后再保存。');
      settings.initialModel = modelValue;
      settings.initialEffort = effortValue;
      modelSaved = true;
    }
    if (preset && state.sessionSettings === settings) {
      const result = await api.post(`${path}/permission`, { value: preset.value });
      if (result?.result?.kind === 'error') throw new Error(result.result.text || 'DSH 未应用此权限预设');
    }
  } catch (error) {
    if (state.sessionSettings === settings) fail(`${modelSaved ? '模型设置已应用。' : ''}${error.uncertain ? '结果无法确认，请刷新后检查。' : error.message}`);
    return;
  } finally {
    if (state.sessionSettings === settings) {
      settings.submitting = save.disabled = $('close-session-info').disabled = false;
      inputs.forEach((input, index) => { input.disabled = disabled[index]; });
    }
  }
  if (state.sessionSettings !== settings) return;
  setSessionInfoOpen(false);
  feedback('会话设置已应用。');
  if (!preset) return;
  try { await loadHistory(settings.id); }
  catch { if (state.selected === settings.id) feedback('会话设置已应用，刷新会话后可查看。'); }
}
function closeDialog() { if ($('save-session').disabled && state.dialog?.submitting) return; $('session-dialog').close(); state.dialog = null; }
async function saveSession(event) {
  event.preventDefault(); const dialog = state.dialog; if (!dialog || $('save-session').disabled) return;
  const { mode, id } = dialog;
  const fail = text => { $('dialog-error').textContent = text; $('dialog-error').hidden = false; };
  const title = $('session-name').value.trim();
  const cwd = $('session-cwd').value.trim(), workspaceId = $('workspace-select').value, agentPreset = $('agent-preset-select').value;
  if (mode === 'create' && cwd && workspaceId) return fail('请选择已有工作空间，或填写工作目录，不能同时使用。');
  if (mode === 'rename' && !title) return fail('请输入会话名称。');
  $('save-session').disabled = true; dialog.submitting = true; let changed = false;
  try {
    let result;
    if (mode === 'create') {
      const engine = dialog.engine || 'dsh';
      const request = cwd ? { cwd } : {};
      if (engine === 'pi') request.engine = engine;
      else {
        if (workspaceId) request.workspaceId = workspaceId;
        if (agentPreset) request.agentPreset = agentPreset;
      }
      result = await api.post('/api/sessions', request);
    }
    if (mode === 'rename') { result = await api.post(`/api/sessions/${encodeURIComponent(id)}/rename`, { title }); changed = true; }
    if (mode === 'fork') result = await api.post(`/api/sessions/${encodeURIComponent(id)}/fork`, {});
    dialog.submitting = false; if (state.dialog === dialog) closeDialog(); await loadSessions(true);
    const createdId = sessionId(result?.session || result?.header || result || {});
    if ((mode === 'create' || mode === 'fork') && createdId) await selectSession(createdId);
    else if (id === state.selected) await loadHistory(id);
    feedback(mode === 'create' || mode === 'fork' ? (createdId ? '会话已准备好。' : '操作已完成，请从会话列表选择新会话。') : '会话已更新。');
  } catch (error) { if (state.dialog === dialog) fail(`${changed ? '部分设置已应用。' : ''}${error.uncertain ? '操作结果无法确认，请刷新后检查，避免重复提交。' : error.message}`); }
  finally { dialog.submitting = false; if (state.dialog === dialog) $('save-session').disabled = false; }
}
function approvalDescription(request) {
  const localized = request?.displayReason;
  return (typeof localized === 'string' ? localized : localized?.['zh-CN'] || localized?.zh || localized?.en) || request?.description || request?.message || request?.reason || request?.title || '此操作需要你明确授权。';
}
async function resolveInteraction(item, decision, card) {
  if ((nativeShell() && (!state.connected || state.tunnelOnline === false)) || card.dataset.connectionEpoch !== String(state.connectionEpoch) || !['allowed-once', 'rejected'].includes(decision) || state.interactionBusy.has(item.eventId)) return;
  const epoch = state.connectionEpoch;
  state.interactionBusy.add(item.eventId); for (const el of card.querySelectorAll('button')) el.disabled = true;
  try { await submitTrackedWrite(`/api/interactions/${encodeURIComponent(item.eventId)}`, { decision }, item.agentId, 'approval'); if (epoch !== state.connectionEpoch) return; card.replaceChildren(node('p', 'helper', decision === 'allowed-once' ? '已允许本次操作，等待 DSH 确认。' : '已拒绝，等待 DSH 确认。')); await loadInteractions(); }
  catch (error) { if (epoch === state.connectionEpoch) card.append(node('p', 'form-error', error.uncertain ? '处理结果无法确认，请刷新检查。不会自动重试授权。' : `处理失败：${error.message}`)); }
  finally { if (epoch === state.connectionEpoch) { state.interactionBusy.delete(item.eventId); for (const el of card.querySelectorAll('button')) el.disabled = false; } }
}
const interactionSources = new Map();
function updateInteractionSource(label, id) {
  const title = id === state.selected ? state.projectionValues.title : null;
  const name = (typeof title === 'string' && title.trim()) || selectedTitle(id).trim();
  const source = !id ? 'DSH' : name && name !== id ? name : '未命名会话';
  const text = `会话：${source}`;
  if (label.textContent !== text) label.textContent = text;
}
function refreshInteractionSources() {
  for (const [label, id] of interactionSources) updateInteractionSource(label, id);
}
let liveQuestionCalls = new Set(), liveQuestionCount = 0;
function renderInteractions(items) {
  const liveQuestions = items.filter(item => item.event === 'user-questions/request');
  liveQuestionCount = liveQuestions.length;
  liveQuestionCalls = new Set(liveQuestions.filter(item => item.request?.wait?.callId).map(item => JSON.stringify([item.agentId, item.request.wait.callId])));
  state.messageHub.approvals = items.length - liveQuestions.length;
  renderQuestions(state.projectionValues.userQuestions?.active || [], state.selected);
  const root = $('interactions');
  const signature = JSON.stringify(items); if (root.dataset.signature === signature) return;
  const previous = new Map([...root.children].map(card => [card.dataset.interactionSignature, card]));
  root.dataset.signature = signature; root.hidden = !items.length;
  interactionSources.clear();
  const cards = items.map(item => {
    const identity = JSON.stringify([state.connectionEpoch, item]);
    const existing = previous.get(identity);
    if (existing) {
      previous.delete(identity);
      const source = existing.firstChild || existing.children[0];
      interactionSources.set(source, item.agentId);
      updateInteractionSource(source, item.agentId);
      return existing;
    }
    const request = item.request || {};
    const liveQuestion = item.event === 'user-questions/request';
    const card = liveQuestion ? renderQuestion({ ...request, callId: item.eventId }, item.agentId, `live-question:${item.eventId}`, `/api/interactions/${encodeURIComponent(item.eventId)}`) : node('article', 'interaction-card');
    card.dataset.interactionSignature = identity;
    card.dataset.connectionEpoch = String(state.connectionEpoch);
    const source = node('div', 'interaction-session');
    interactionSources.set(source, item.agentId);
    updateInteractionSource(source, item.agentId);
    card.replaceChildren(source, ...card.children);
    if (item.event === 'approval/request') {
      card.append(node('h3', '', `等待你的审批 · ${request.toolName || '工具操作'}`), node('p', '', approvalDescription(request)), toolDetail('查看审批请求详情', request, `approval:${item.eventId}`));
      const toolCall = item.agentId === state.selected && request.callId ? [...state.records].reverse().find(record => record?.event?.type === 'tool/call' && record.event.data?.callId === request.callId) : null;
      if (toolCall) card.append(toolDetail('查看对应工具参数', toolCall.event.data.arguments, `approval-call:${item.eventId}`));
      else card.append(node('p', 'helper', '审批请求未包含完整工具参数；可在对应会话的工具记录中核对。'));
      const actions = node('div', 'interaction-actions'); actions.append(button('仅允许本次', () => resolveInteraction(item, 'allowed-once', card), 'primary'), button('拒绝', () => resolveInteraction(item, 'rejected', card))); card.append(actions);
    } else if (!liveQuestion) { card.append(node('h3', '', '等待你的处理'), toolDetail('查看请求', request, item.eventId), node('p', 'helper', '此请求类型尚不支持，请在原始 DSH 界面处理。')); }
    return card;
  });
  for (const card of previous.values()) card.dataset.stale = 'true';
  root.replaceChildren(...cards);
}

async function loadInteractions() {
  if (document.hidden || !state.connected) return false;
  // Share slow reads instead of aborting them every poll; never let one outlive the ownership lease.
  if (state.interactionPending) return state.interactionPending.promise;
  const request = ++state.interactionsRequest, controller = new AbortController(), ticket = {};
  state.interactionAbort = controller; state.interactionPending = ticket;
  ticket.promise = (async () => {
    let timeout;
    const deadline = new Promise((_, reject) => { timeout = setTimeout(() => { controller.abort(); reject(new Error('请求超时')); }, 10000); });
    try { const data = await Promise.race([api.request('/api/interactions', { signal: controller.signal,headers:{'X-Qibridge-Questions':'1',...(state.sessionStatusSupported?{'X-Session-Status':state.activityInbox.revision || 'initial'}:{})} }), deadline]); if (request !== state.interactionsRequest || document.hidden) return false; renderInteractions(Array.isArray(data.pending) ? data.pending : []);if(data.sessionStatus){adoptStatusSnapshot(data.sessionStatus);state.activityInbox.lastRead=Date.now();renderRunningSessions();renderChatStatus();} if (state.feedbackSource === 'interactions') feedback(''); return true; }
    catch (error) { if (error.name === 'AbortError' || request !== state.interactionsRequest || document.hidden) return false; feedback(`本次审批检查失败：${error.message}。正在自动重试；恢复后此提醒会消失。急需处理时可查看原始 DSH。`, 'interactions'); return false; }
    finally { clearTimeout(timeout); if (state.interactionPending === ticket) { state.interactionPending = null; state.interactionAbort = null; } }
  })();
  return ticket.promise;
}
function renderQuestions(items, id) {
  const root = $('questions'); const active = items.filter(item => ['open', 'continued'].includes(item.state) && !liveQuestionCalls.has(JSON.stringify([id, item.callId])));
  state.messageHub.questions = active.length + liveQuestionCount; updateMessageHub();
  const signature = JSON.stringify([id, active]); if (root.dataset.signature === signature) return;
  const previous = new Map([...root.children].filter(card => card.dataset.stale !== 'true').map(card => [card.dataset.questionSignature, card]));
  const cards = active.map(item => {
    const questionSignature = JSON.stringify([id, item]);
    const card = previous.get(questionSignature) || renderQuestion(item, id, `question:${item.callId}`);
    previous.delete(questionSignature); card.dataset.questionSignature = questionSignature; return card;
  });
  // Removed or changed questions must not accept an answer from an obsolete card.
  for (const card of previous.values()) card.dataset.stale = 'true';
  root.dataset.signature = signature; root.replaceChildren(...cards); root.hidden = !active.length;
}
function renderQuestion(data, id, key, endpoint) {
  const questions = Array.isArray(data?.questions) ? data.questions : []; const callId = data?.callId ?? data?.id;
  const planReview = questions.some(question => question.intent?.kind === 'plan-review');
  const card = node('article', `interaction-card${planReview ? ' plan-review' : ''}`); card.append(node('h3', '', planReview ? '计划评审' : 'DSH 需要你的回答'));
  if (planReview) card.append(node('p', 'helper plan-review-help', '请阅读计划，明确选择一个原始选项后提交。只有提交的明确选择才会用于评审；提交后等待 DSH 确认。选择批准时请将补充回答留空；如需反馈，请选择继续规划并填写补充回答。'));
  if (!questions.length || !callId) { card.append(toolDetail('查看问题详情', data, key), node('p', 'helper', '请在原始 DSH 中回答此问题。')); return card; }
  const fields = [];
  for (const question of questions) {
    const field = node('div', 'field question-field');
    if (typeof question.header === 'string' && question.header) field.append(node('h4', 'question-header', question.header));
    field.append(node('p', 'question-label', question.question || question.header || '问题')); const inputs = [];
    if (typeof question.detail === 'string') {
      const detail = node('pre', 'question-detail', question.detail); detail.tabIndex = 0;
      detail.setAttribute('aria-label', question.intent?.kind === 'plan-review' ? '计划内容（Markdown 原文）' : '问题详情'); field.append(detail);
    }
    for (const [index, choice] of (question.options || []).entries()) {
      const label = node('label', 'choice'); const input = node('input'); input.type = question.multi_select || question.multiSelect ? 'checkbox' : 'radio'; input.name = `${key}:${question.id}`; input.value = typeof choice === 'string' ? choice : choice.label; input.id = `${key}:${question.id}:${index}`;
      label.append(input, node('span', '', `${input.value}${choice.description ? `：${choice.description}` : ''}`)); field.append(label); inputs.push(input);
    }
    const custom = node('input'); custom.type = 'text'; custom.placeholder = '补充回答（可选）'; custom.setAttribute('aria-label', `${question.question || question.id}：补充回答`); if (question.intent?.kind !== 'approval') field.append(custom); card.append(field); fields.push({ question, inputs, custom });
  }
  const send = button('提交回答', async () => {
    if (card.dataset.stale === 'true' || (endpoint && card.dataset.connectionEpoch !== String(state.connectionEpoch))) { feedback('问题或计划已更新，请阅读最新内容并重新选择后提交。'); return; }
    const answers = fields.map(({ question, inputs, custom }) => ({ id: question.id, selected: inputs.filter(input => input.checked).map(input => input.value), ...(custom.value.trim() ? { custom: custom.value.trim() } : {}) }));
    if (fields.some(({ question }, index) => question.intent?.kind === 'plan-review' && !answers[index].selected.length)) { feedback('计划评审需要明确选择一个选项后提交。'); return; }
    if (fields.some(({ question }, index) => question.intent?.kind === 'plan-review' && answers[index].selected.includes(question.intent.approve) && answers[index].custom)) { feedback('批准计划时请清空补充回答；如需附加反馈，请选择继续规划后提交。'); return; }
    if (answers.some(answer => !answer.selected.length && !answer.custom)) { feedback('请回答每个问题后提交。'); return; }
    if (nativeShell() && (!state.connected || state.tunnelOnline === false)) return;
    const epoch = state.connectionEpoch; send.disabled = true;
    try { await submitTrackedWrite(endpoint ?? `/api/sessions/${encodeURIComponent(id)}/questions/${encodeURIComponent(callId)}`, { answers }, id, 'answer'); if (epoch === state.connectionEpoch && card.dataset.stale !== 'true') card.replaceChildren(node('p', 'helper', '回答已提交。')); }
    catch (error) { if (epoch === state.connectionEpoch) { card.append(node('p', 'form-error', error.uncertain ? '提交结果无法确认，请刷新检查。' : error.message)); send.disabled = false; } }
  }, 'primary'); card.append(send); return card;
}
state.lastSessionPollAt = -Infinity;
async function poll() {
  if (document.hidden) return;
  if (!state.connected) {
    if (state.managedDshGeneration !== undefined && browserOnline()) await reconnect();
    return;
  }
  probeLatency();void refreshSessionStatus();
  // The ownership heartbeat must not wait for a slow history snapshot.
  const interactions = loadInteractions();
  if (state.feed && !state.feedHealthy && Date.now() - state.feedOpenedAt > 10000) { const view=state.childAccess.view;if(view){view.phase='error';view.settle?.(false);feedback('子会话连接超时，已保留本地缓存；重新进入可重试。');}if(state.streamReplay){setViewPhase('paused');state.view.settle?.(false);feedback('实时连接超时，已保留本地内容。请重新连接。');}closeFeed(); }
  if (state.feedHealthy && !state.sessionsBusy && latencyNow() - state.lastSessionPollAt >= 60000) {
    // Streaming already carries the selected conversation. Avoid repeatedly
    // pulling the full session and workspace catalogs through the same tunnel.
    state.lastSessionPollAt = latencyNow();
    state.sessionsBusy = true;
    loadSessions(false, true).catch(error => feedback(`会话状态暂时无法刷新：${error.message}`)).finally(() => { state.sessionsBusy = false; });
  }
  if(isChildSession(state.selected) || (state.streamReplay && state.selected)){await interactions;return;}
  if (state.pollBusy || state.loading || state.feedHealthy || state.feed) { await interactions; return; }
  state.pollBusy = true; const ticket = state.pollTicket = {};
  try { await Promise.all([interactions, loadHistory()]); }
  catch (error) { if (state.pollTicket === ticket) showError(error); }
  finally { if (state.pollTicket === ticket) state.pollBusy = false; }
}
$('open-task-board').addEventListener('click', openTaskBoard);
$('close-task-board').addEventListener('click', closeTaskBoard); $('cancel-task-board').addEventListener('click', closeTaskBoard);
$('task-board-dialog').addEventListener('cancel', event => { event.preventDefault(); closeTaskBoard(); });
$('task-board-dialog').addEventListener('close', closeTaskBoard);
$('refresh-task-board').addEventListener('click', refreshTaskBoard);
$('task-board-status-filter').addEventListener('change', renderTaskBoard);
$('task-board-query').addEventListener('input', renderTaskBoard);
$('task-board-include-archived').addEventListener('change', renderTaskBoard);
$('normal-sessions').addEventListener('click', () => { state.sessionView = 'normal'; renderSessions(); });
$('archived-sessions').addEventListener('click', () => { state.sessionView = 'archived'; renderSessions(); });
$('organize-session').addEventListener('click', openOrganization);
$('close-organization').addEventListener('click', closeOrganization); $('cancel-organization').addEventListener('click', closeOrganization);
$('organization-dialog').addEventListener('cancel', () => { state.organizationDialog = null; });
$('pin-session').addEventListener('click', () => organizeSession(state.workspaces.pinnedSessionIds.includes(state.organizationDialog?.id) ? 'unpin' : 'pin'));
$('archive-session').addEventListener('click', () => { const dialog = state.organizationDialog; if (!dialog || $('archive-session').disabled) return; dialog.confirming = true; renderOrganization(); $('confirm-archive-session').focus(); });
$('cancel-archive-session').addEventListener('click', () => { if (state.organizationDialog) state.organizationDialog.confirming = false; renderOrganization(); });
$('confirm-archive-session').addEventListener('click', () => organizeSession('archive'));
$('restore-session').addEventListener('click', () => organizeSession('restore'));
$('children-toggle').addEventListener('click', () => { if ($('children-toggle').disabled) return; $('children-panel').hidden = !$('children-panel').hidden; $('children-toggle').setAttribute('aria-expanded', String(!$('children-panel').hidden)); });
$('close-children').addEventListener('click', () => { hideChildren(); $('children-toggle').focus(); });
$('parent-session').addEventListener('click', returnToParent);
$('open-files').addEventListener('click', openFiles);
$('close-files').addEventListener('click', closeFiles); $('cancel-files').addEventListener('click', closeFiles);
$('files-dialog').addEventListener('cancel', event => { event.preventDefault(); closeFiles(); });
$('files-dialog').addEventListener('close', closeFiles);
$('files-root').addEventListener('click', () => openFileDirectory(''));
$('files-back').addEventListener('click', () => { const d = state.filesDialog; if (d) openFileDirectory(d.path.split('/').slice(0, -1).join('/')); });
$('files-refresh').addEventListener('click', () => { const d = state.filesDialog; if (d) openFileDirectory(d.path); });
$('files-first').addEventListener('click', () => { const d = state.filesDialog; if (d?.file && !d.busy) return openFileEntry(d.file, 1); });
$('files-prev').addEventListener('click', () => { const d = state.filesDialog; if (d?.page && !d.busy) return openFileEntry(d.file, Math.max(1, d.page.offset - 200)); });
$('files-next').addEventListener('click', () => { const d = state.filesDialog; if (d?.page && !d.busy && !d.page.eof) return openFileEntry(d.file, d.page.offset + (d.page.lines || 200)); });
$('open-jobs').addEventListener('click', openJobs);
$('close-jobs').addEventListener('click', closeJobs); $('cancel-jobs').addEventListener('click', closeJobs);
$('jobs-dialog').addEventListener('cancel', event => { event.preventDefault(); closeJobs(); });
$('jobs-dialog').addEventListener('close', () => { if (!$('jobs-dialog').open) { closeJobStreams(); state.jobsDialog = null; } });
$('reload-jobs').addEventListener('click', reloadJobs);
$('prepare-job-stop').addEventListener('click', () => { updateJobStop(); if (!$('prepare-job-stop').disabled) { state.jobsDialog.confirming = true; updateJobStop(); $('confirm-job-stop').focus(); } });
$('cancel-job-stop').addEventListener('click', () => { if (state.jobsDialog) state.jobsDialog.confirming = false; updateJobStop(); });
$('confirm-job-stop').addEventListener('click', stopJob);
$('close-child-controls').addEventListener('click', closeChildControls); $('cancel-child-controls').addEventListener('click', closeChildControls);
$('child-control-dialog').addEventListener('cancel', () => { state.childDialog = null; });
$('child-prompt-form').addEventListener('submit', event => childWrite('prompt', event));
$('child-prompt').addEventListener('input', saveChildDraft); $('child-delivery').addEventListener('change', saveChildDraft);
$('prepare-child-interrupt').addEventListener('click', () => { const dialog = state.childDialog; if (dialog && !$('prepare-child-interrupt').disabled) { dialog.confirming = true; updateChildControls(); } });
$('cancel-child-interrupt').addEventListener('click', () => { if (state.childDialog) { state.childDialog.confirming = false; updateChildControls(); } });
$('confirm-child-interrupt').addEventListener('click', () => childWrite('interrupt'));
for (const id of ['open-commands', 'composer-commands']) $(id).addEventListener('click', openCommands);
$('command-tab').addEventListener('click', () => showCommandCatalog('commands'));
$('skill-tab').addEventListener('click', () => showCommandCatalog('skills'));
$('command-search').addEventListener('input', filterCommandCatalog);
$('command-search').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.isComposing) event.preventDefault(); });
$('close-commands').addEventListener('click', closeCommands);
$('command-dialog').addEventListener('cancel', () => { state.commandDialog = null; });
$('command-form').addEventListener('submit', executeCommand);
$('command-input').addEventListener('input', () => { const dialog = state.commandDialog; if (dialog && commandCurrent(dialog) && !dialog.locked && dialog.command) state.commandDrafts.set(dialog.id, { name: dialog.command.name, input: $('command-input').value }); });
$('open-sidebar').addEventListener('click', openSidebar); $('close-sidebar').addEventListener('click', closeSidebar); $('scrim').addEventListener('click', closeSidebar); document.addEventListener('keydown', trapSidebar);
$('reconnect').addEventListener('click', reconnect); $('refresh-sessions').addEventListener('click', async () => { try { await loadSessions(true); } catch (error) { showError(error); } });
$('open-workspaces').addEventListener('click', openWorkspaces);
$('close-workspaces').addEventListener('click', closeWorkspaces); $('cancel-workspaces').addEventListener('click', closeWorkspaces);
$('workspace-dialog').addEventListener('cancel', () => { state.workspaces.open = false; });
$('workspace-form').addEventListener('submit', registerWorkspace); $('refresh-workspaces').addEventListener('click', () => refreshWorkspaces(true));
$('new-session').addEventListener('click', () => openSessionDialog('create')); $('rename-session').addEventListener('click', () => openSessionDialog('rename')); $('fork-session').addEventListener('click', () => openSessionDialog('fork'));
$('session-summary').addEventListener('click', openSessionSettings);
$('session-settings-form').addEventListener('submit', saveSessionSettings);
$('close-session-info').addEventListener('click', () => { if (!state.sessionSettings?.submitting) setSessionInfoOpen(false); });
$('session-info').addEventListener('cancel', event => { event.preventDefault(); if (!state.sessionSettings?.submitting) setSessionInfoOpen(false); });
$('session-info').addEventListener('click', event => {
  if (event.target !== $('session-info') || state.sessionSettings?.submitting) return;
  const bounds = event.target.getBoundingClientRect();
  if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) setSessionInfoOpen(false);
});
window.addEventListener('resize', () => { if ($('session-info').open) positionSessionInfo(); });
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('engine-picker').hidden && $('engine-picker').dataset.required !== 'true') closeEnginePicker(true);
});
$('close-dialog').addEventListener('click', closeDialog); $('cancel-dialog').addEventListener('click', closeDialog); $('session-dialog').addEventListener('cancel', event => { if (state.dialog?.submitting) event.preventDefault(); else state.dialog = null; }); $('session-form').addEventListener('submit', saveSession); $('permission-select').addEventListener('change', permissionChanged); $('model-select').addEventListener('change', modelChanged); $('reasoning-select').addEventListener('change', reasoningChanged); $('workspace-select').addEventListener('change', workspaceChanged); $('session-cwd').addEventListener('input', cwdChanged);
$('conversation').addEventListener('scroll', updateJumpLatest, { passive: true }); $('jump-latest').addEventListener('click', jumpToLatest);
$('queue-toggle').addEventListener('click', () => { $('queue-panel').hidden = !$('queue-panel').hidden; $('queue-toggle').setAttribute('aria-expanded', String(!$('queue-panel').hidden)); }); $('clear-queue').addEventListener('click', clearQueue); $('load-older').addEventListener('click', loadOlder);
$('composer').addEventListener('submit', async event => {
  event.preventDefault(); const draft = $('prompt').value; const text = draft.trim();
  if (!text || !state.selected || state.loading || !state.connected) return;
  const id = state.selected, epoch = state.connectionEpoch; state.drafts.set(id, draft); state.loading = true; updateControls();
  try {
    await api.write(id, 'prompt', { text, mode: $('send-mode').value || 'queue' });
    if (epoch !== state.connectionEpoch) return;
    if (state.drafts.get(id) === draft && (state.selected !== id || $('prompt').value === draft)) {
      state.drafts.delete(id);
      if (state.selected === id) { $('prompt').value = ''; resizePrompt(); saveDeviceWorkspace(); }
    }
    try { await refreshAfterWrite(id); } catch { status(false, '消息已由服务器接受，但刷新历史失败。重新连接并查看会话，请勿重复发送。'); }
  } catch (error) { if (epoch === state.connectionEpoch) {
    if (error.uncertain && state.operationReceipts) { feedback(error.message, 'operation-recovery'); void restorePendingWrites(epoch); }
    else status(false, error.uncertain ? '发送结果无法确认。请重新连接并查看会话记录，确认后再决定是否重发。' : `发送未被接受：${error.message}`);
  } }
  finally { if (epoch === state.connectionEpoch) { state.loading = false; updateControls(); } }
});
$('stop').addEventListener('click', async () => {
  if (!state.selected || !state.connected || state.cancelling.has(state.selected)) return; const id = state.selected, epoch = state.connectionEpoch; state.cancelling.add(id); updateControls();
  try { await api.write(id, 'cancel', {}); if (epoch !== state.connectionEpoch) return; try { await refreshAfterWrite(id); } catch { status(false, '停止请求已由服务器接受，但刷新历史失败。请重新连接并查看会话状态。'); } }
  catch (error) { if (epoch === state.connectionEpoch) status(false, error.uncertain ? '停止请求的结果无法确认。请重新连接并查看会话状态。' : `停止请求未被接受：${error.message}`); }
  finally { if (epoch === state.connectionEpoch) { state.cancelling.delete(id); updateControls(); } }
});
$('prompt').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && !window.matchMedia('(pointer: coarse)').matches) { event.preventDefault(); $('composer').requestSubmit(); } });
$('prompt').addEventListener('input', event => {
  if (state.selected) state.drafts.set(state.selected, event.target.value);
  resizePrompt(); saveDeviceWorkspace();
  if (!event.isComposing && event.target.value === '/') void openCommands();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { saveDeviceWorkspace(); if(state.streamReplay){rememberChildSnapshot();setViewPhase('suspended');requestScheduler.cancelScope(state.view.scope);}else leaveChildView();stopLatency(); if (state.connected) $('status-text').textContent = '延迟未知'; closeJobStreams(); if (state.jobsDialog) { $('jobs-status').textContent = '已暂停，返回页面后重新加载。'; $('job-stream-status').textContent = '实时状态已暂停'; } closeFeed(); state.historyRequest++; state.interactionsRequest++; state.interactionAbort?.abort(); state.interactionPending = null; state.historyAbort?.abort(); if (state.csrf) api.post('/api/interactions/heartbeat', { active: false }).catch(() => {}); }
  else { if(state.streamReplay && state.selected){if(state.view.token){setViewPhase('recovering');openFeed(true);}else{const child=state.childAccess.view;if(child)child.snapshotStarted=false;setViewPhase('recovering');openFeed();}}else if(state.selected && isChildSession(state.selected)){beginChildVisit(state.selected,true);loadHistory().catch(showError);}state.lastSessionPollAt = -Infinity; state.pollBusy = false; if (state.jobsDialog) reloadJobs(); void restorePendingWrites(); poll(); }
});
window.addEventListener?.('offline', () => { stopLatency(); $('status-text').textContent = state.connected ? '延迟未知' : '服务不可用'; });
window.addEventListener?.('online', () => { probeLatency(); });
$('refresh-page').addEventListener('click', refreshPage);
initializeMessageHub(); initializeSidePanels();
if (nativeShell()) {
  // The packaged document may be opened without an SSH tunnel. Wait for Android's state event.
  state.tunnelOnline = false;
  state.tunnelRetrying = false;
  status(false);
  renderSessions();
} else reconnect();
state.timer = setInterval(poll, 3000);
