import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function processExists(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 2147483647) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

export function createDshHandoff({ file, scope, warn = console.warn }) {
  const owner = randomUUID();
  const live = value => processExists(value.pid) || processExists(value.supervisorPid);
  let lastWrite = Promise.resolve();

  async function read() {
    let value;
    try { value = JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') warn('无法读取 DSH 交接记录，本次跳过。');
      return null;
    }
    if (value?.version !== 1 || value.scope !== scope || typeof value.owner !== 'string' || !live(value) ||
        typeof value.origin !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(value.origin) ||
        typeof value.token !== 'string' || !value.token || typeof value.generation !== 'string' || !value.generation) return null;
    try { new URL(value.origin); } catch { return null; }
    return { ...value, dshRunning: processExists(value.pid) };
  }

  function writeState(getState) {
    lastWrite = lastWrite.catch(() => {}).then(async () => {
      const state = await getState();
      if (!state) return false;
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temp, file);
        return true;
      } catch {
        warn('无法保存 DSH 交接记录，本次服务仍可正常使用。');
        throw new Error('Unable to persist handoff state');
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    });
    return lastWrite;
  }

  function publish({ origin, token, generation, pid }) {
    return writeState(() => ({ version: 1, scope, owner, supervisorPid: process.pid, pid, origin, token, generation, updatedAt: new Date().toISOString() })).catch(() => {});
  }

  function markDrained(generation, successor) {
    return writeState(async () => {
      const current = await read();
      if (!current?.dshRunning || current.owner !== owner || current.generation !== generation || (current.successor && current.successor !== successor)) return null;
      const { dshRunning, ...state } = current;
      return { ...state, drainedGeneration: generation, successor };
    });
  }

  return { read, publish, markDrained };
}
