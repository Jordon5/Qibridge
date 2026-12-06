import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

export const operationIdPattern = /^[A-Za-z0-9_-]{16,128}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reject = (code, message, status) => Object.assign(new Error(message), { code, status });

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}

export function createOperationReceipts(directory) {
  const pending = new Map();
  const filename = id => join(directory, `${digest(id)}.json`);
  async function read(file) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (cause) { if (cause.code === 'ENOENT') return null; throw cause; }
  }
  async function persist(file, record, claim) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `${randomUUID()}.tmp`);
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify(record)); await handle.sync(); }
      finally { await handle.close(); }
      if (claim) await link(temporary, file);
      else await rename(temporary, file);
      if (process.platform !== 'win32') {
        const parent = await open(directory, 'r');
        try { await parent.sync(); } finally { await parent.close(); }
      }
    } finally { await rm(temporary, { force: true }).catch(() => {}); }
  }
  function receipt(record, file) {
    if (!record) return null;
    const { id, state, updatedAt } = record;
    return { id, state: state === 'dispatching' ? (pending.has(file) ? 'dispatching' : 'unknown') : state, updatedAt };
  }
  async function lookup(scope, id) {
    const file = filename(id);
    const record = await read(file);
    return record?.scope === digest(scope) ? receipt(record, file) : null;
  }
  async function execute(scope, id, target, payload, prepare) {
    const file = filename(id);
    const scopeHash = digest(scope);
    const fingerprint = digest([target, canonical(payload)]);
    const existing = record => {
      if (record?.scope !== scopeHash || record.fingerprint !== fingerprint) throw reject('operation_conflict', 'Operation ID already binds a different request', 409);
      return receipt(record, file);
    };
    const previous = await read(file);
    if (previous) return existing(previous);
    // Authenticate and bind a connection before claiming; failure here cannot send a write.
    const perform = await prepare();
    const record = { id, scope: scopeHash, fingerprint, state: 'dispatching', updatedAt: new Date().toISOString() };
    try { await persist(file, record, true); }
    catch (cause) {
      if (cause.code === 'EEXIST') return existing(await read(file));
      throw cause;
    }
    pending.set(file, scope);
    try {
      try { await perform(); record.state = 'confirmed'; }
      catch (cause) { record.state = cause.notSent ? 'not_sent' : cause.rejected ? 'rejected' : 'unknown'; }
      record.updatedAt = new Date().toISOString();
      try { await persist(file, record, false); }
      catch { record.state = 'unknown'; }
      return receipt(record, file);
    } finally { pending.delete(file); }
  }
  return { execute, lookup, inFlight: scope => [...pending.values()].filter(item => item === scope).length };
}
