import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
export const validLastSessionId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(value);
export const lastSessionHash = value => createHash('sha256').update(value).digest('hex');
export function lastSessionUrlHash(value) {
  const url = new URL(value);
  url.username = ''; url.password = ''; url.search = ''; url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/connect$/, '') + '/';
  return lastSessionHash(url.href);
}
export function defaultLastSessionSource(scope, generation) {
  return typeof generation === 'string' && generation.length > 0 ? { kind: 'default', scope: lastSessionHash(process.platform === 'win32' ? resolve(scope).replaceAll('\\', '/').toLowerCase() : resolve(scope)), generation } : null;
}
export const savedLastSessionSource = entry => ({ kind: 'saved', id: entry.id, urlHash: lastSessionUrlHash(entry.url) });
function validSource(source) {
  const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  if (!source || typeof source !== 'object' || Array.isArray(source)) return false;
  if (source.kind === 'saved') return Object.keys(source).length === 3 && /^[a-f0-9-]{36}$/.test(source.id) && hash(source.urlHash);
  if (source.kind === 'url') return Object.keys(source).length === 2 && hash(source.urlHash);
  return source.kind === 'default' && Object.keys(source).length === 3 && hash(source.scope) && typeof source.generation === 'string' && source.generation.length > 0 && source.generation.length <= 256;
}
export const sameLastSessionSource = (a, b) => validSource(a) && validSource(b) && a.kind === b.kind && (a.kind === 'default' ? a.scope === b.scope && a.generation === b.generation : a.urlHash === b.urlHash && (a.kind !== 'saved' || a.id === b.id));

// The queue is shared by stores in this process. Admission rejects older slow
// probes when a newer request has already committed. Across processes the last
// successful atomic rename wins for overlapping commits; no persistent lock can
// strand future writes after a crash. Browser clocks never determine ordering.
const writes = new Map();
export function createLastSession({ file, now = Date.now }) {
  file = resolve(file);
  async function read() {
    try {
      const info = await stat(file);
      if (info.size > 4096) return null;
      const value = JSON.parse(await readFile(file, 'utf8'));
      return value?.version === 1 && validSource(value.source) && validLastSessionId(value.sessionId) && Number.isSafeInteger(value.updatedAt) && value.updatedAt >= 0 && Number.isSafeInteger(value.admittedAt) ? value : null;
    } catch (cause) { if (cause.code === 'ENOENT' || cause instanceof SyntaxError) return null; throw cause; }
  }
  async function commit({ source, sessionId, admittedAt = now(), guard = async () => true }) {
    if (!validSource(source) || !validLastSessionId(sessionId) || !Number.isSafeInteger(admittedAt) || admittedAt < 0) throw fail('invalid', 'Invalid last session', 400);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      if (!await guard()) throw fail('instance_changed', 'DSH source changed; refresh before retrying');
      const previous = await read();
      if (previous && previous.admittedAt > admittedAt) throw fail('last_session_stale', 'A newer session has already been recorded');
      const value = { version: 1, source, sessionId, updatedAt: now(), admittedAt };
      const handle = await open(temp, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(value) + '\n', 'utf8'); await handle.sync(); } finally { await handle.close(); }
      for (let attempt = 0; ; attempt++) {
        if (!await guard()) throw fail('instance_changed', 'DSH source changed; refresh before retrying');
        const current = await read();
        if (current && current.admittedAt > admittedAt) throw fail('last_session_stale', 'A newer session has already been recorded');
        try { await rename(temp, file); break; }
        catch (cause) {
          // Windows readers and other atomic writers can momentarily hold a
          // destination handle. Keep replacement atomic: never unlink it first.
          if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(cause.code) || attempt >= 12) throw cause;
          await new Promise(done => setTimeout(done, Math.min(40, 5 * (attempt + 1))));
        }
      }
    } finally {
      await rm(temp, { force: true }).catch(() => {});
    }
  }
  function write(request) {
    const operation = (writes.get(file) ?? Promise.resolve()).then(() => commit(request));
    const pending = operation.catch(() => {});
    writes.set(file, pending);
    void pending.then(() => { if (writes.get(file) === pending) writes.delete(file); });
    return operation;
  }
  return { read, write };
}

// Installed DSH session/list returns the complete items array. Optional future
// pagination is accepted only with an explicit cursor and a bounded page count.
export async function probeLastSession(makeClient, sessionId, { timeoutMs = 2500 } = {}) {
  let client, timer;
  try {
    client = makeClient();
    return await Promise.race([
      (async () => {
        let cursor; const cursors = new Set(), children = new Set(); let target;
        for (let page = 0; page < 32; page++) {
          const value = await client.list(cursor);
          if (!Array.isArray(value?.items)) throw fail('dsh_protocol', 'Invalid session catalog', 502);
          for (const item of value.items) {
            const id = item?.sessionId ?? item?.id, values = item?.projections?.values;
            if (item?.origin === 'subagent' || values?.subagent != null) children.add(id);
            for (const child of Array.isArray(values?.subagentCatalog) ? values.subagentCatalog : []) children.add(child?.id ?? child?.sessionId);
            if (id === sessionId) target = item;
          }
          if (value.hasMore !== true) {
            if (!target || children.has(sessionId) || target.engine === 'pi' || target.origin && target.origin !== 'main' || target.formatStatus === 'migration-required') return 'missing';
            return target.agentAvailable === true || target.formatStatus === 'current' ? 'ready' : 'missing';
          }
          if (typeof value.cursor !== 'string' || !value.cursor || cursors.has(value.cursor)) throw fail('dsh_protocol', 'Invalid session catalog continuation', 502);
          cursors.add(value.cursor); cursor = value.cursor;
        }
        throw fail('dsh_protocol', 'Session catalog exceeds probe budget', 502);
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(fail('dsh_timeout', 'Session probe timed out', 502)), timeoutMs); })
    ]);
  } finally { clearTimeout(timer); client?.close(); }
}
