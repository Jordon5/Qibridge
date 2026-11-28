// Run only against an isolated DSH instance and disposable home.
import { randomUUID } from 'node:crypto';
import { createDshClient } from '../../server/backend.mjs';
const base = process.env.DSH_TEST_URL;
const token = process.env.DSH_TEST_TOKEN;
if (!base || !token || !process.env.DSH_TEST_ISOLATED) throw new Error('isolated DSH test configuration required');
const connectUrl = new URL('/connect', base);
connectUrl.searchParams.set('token', token);
const auth = await fetch(connectUrl, {redirect:'manual'});
if (auth.status !== 302) throw new Error(`connect returned ${auth.status}`);
const cookie = auth.headers.get('set-cookie').split(';')[0];
const rpcId = randomUUID();
const response = await fetch(new URL('/api/session/create', base), {method:'POST', headers:{'content-type':'application/json',cookie}, body:JSON.stringify({type:'client-request',rpcId,method:'session/create',payload:{args:{request:{}}}})});
const result = await response.json();
if (!result.result?.ok) throw new Error(`create failed: ${JSON.stringify(result.result?.error)}`);
const id = result.result.value.sessionId;
const client = createDshClient({baseUrl:base, token});
try {
  const list = await client.list();
  if (!list.items.some(item => item.sessionId === id)) throw new Error('created session missing');
  const history = await client.history(id);
  if (!Array.isArray(history.records)) throw new Error('invalid history');
  const prompt = await client.prompt(id, '集成测试：请回复 OK。', 'queue');
  if (prompt.accepted !== true) throw new Error('prompt not accepted');
  const cancel = await client.cancel(id);
  if (cancel.accepted !== true) throw new Error('cancel not accepted');
  console.log(`PASS isolated real DSH: create, list, history (${history.records.length} records), prompt, cancel`);
} finally { client.close(); }
