import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const MAX_INSTANCES = 32;
export const instanceKey = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const fail = (code, message, status = 400) => Object.assign(new Error(message), { code, status });
const publicEntry = ({ id, route, name, url }) => ({ id, route, name, url });
const loopback = hostname => hostname === 'localhost' || hostname === 'localhost.' || hostname === '[::1]' || hostname.startsWith('127.');

function dshAddress(input) {
  const value = input.url ?? (Number.isInteger(input.port) && input.port >= 1 && input.port <= 65535 ? `http://127.0.0.1:${input.port}` : '');
  let address;
  try {
    if (typeof value !== 'string' || value.length > 12288 || !/^https?:\/\//i.test(value.trim())) throw new Error();
    address = new URL(value.trim());
    if (address.username || address.password) throw new Error();
  } catch { throw fail('invalid', '请输入完整的 DSH Web URL，以 http:// 或 https:// 开头'); }
  const tokens = address.searchParams.getAll('token');
  if (tokens.length > 1) throw fail('invalid', 'DSH URL 包含多个令牌');
  address.search = '';
  address.hash = '';
  address.pathname = address.pathname.replace(/\/+$/, '').replace(/\/connect$/, '') + '/';
  return { address, url: address.href, embeddedToken: tokens[0] };
}

function assertUpstream(address, excludedPorts, managedPort) {
  if (loopback(address.hostname) && excludedPorts.has(Number(address.port || (address.protocol === 'https:' ? 443 : 80)))) {
    throw fail('invalid', '该地址指向栖桥控制台，请填写 DSH Web URL');
  }
  if (managedPort && address.protocol === 'http:' && loopback(address.hostname) && Number(address.port || 80) === managedPort) {
    throw fail('instance_bound', '该 DSH 已绑定默认工作台，请从默认入口打开', 409);
  }
}

function connectionFields(input, excludedPorts, old, managedPort) {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) throw fail('invalid', '实例名称需要为 1–80 个字符');
  const { address, url, embeddedToken } = dshAddress(input);
  assertUpstream(address, excludedPorts, managedPort);
  const providedToken = input.token ?? embeddedToken;
  if (old && old.url !== url && providedToken === undefined) throw fail('invalid', '更换 DSH URL 时，请同时提供新地址的令牌');
  const token = providedToken ?? old?.token;
  if (typeof token !== 'string' || !token.trim() || token.trim().length > 4096 || /[\u0000-\u0020\u007f]/.test(token.trim())) throw fail('invalid', '请粘贴带 token 的启动 URL，或填写启动令牌');
  return { name, url, token: token.trim() };
}

export async function openDshInstances(file, { excludedPorts = new Set(), managedPort } = {}) {
  const entriesFromDisk = await readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '{"version":1,"entries":[]}';
    throw error;
  });
  let entries;
  try {
    const data = JSON.parse(entriesFromDisk);
    if (![1, 2].includes(data.version) || !Array.isArray(data.entries) || data.entries.length > MAX_INSTANCES) throw new Error();
    const routes = new Set(), urls = new Set();
    entries = new Map();
    for (const entry of data.entries) {
      const values = connectionFields(entry, new Set());
      if (!instanceKey.test(entry.id) || !instanceKey.test(entry.route) || entries.has(entry.id) || routes.has(entry.route) || urls.has(values.url)) throw new Error();
      entries.set(entry.id, { id: entry.id, route: entry.route, ...values });
      routes.add(entry.route);
      urls.add(values.url);
    }
  } catch {
    throw new Error('无法读取 DSH 实例配置，请检查配置文件格式。');
  }

  let pending = Promise.resolve();
  function change(update) {
    const operation = pending.then(async () => {
      const next = new Map(entries);
      const result = update(next);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temp, JSON.stringify({ version: 2, entries: [...next.values()] }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
        await rename(temp, file);
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
      entries = next;
      return result;
    });
    pending = operation.catch(() => {});
    return operation;
  }

  function get(id, route, source = entries) {
    const row = source.get(id);
    if (!row) throw fail('not_found', '找不到该 DSH 实例', 404);
    if (row.route !== route) throw fail('instance_changed', '实例配置已变化，请刷新管理页后重试', 409);
    return row;
  }
  function allowed(row) {
    assertUpstream(new URL(row.url), excludedPorts, managedPort);
    return row;
  }

  return {
    list: () => [...entries.values()].map(publicEntry),
    get: (id, route) => allowed(get(id, route)),
    byRoute(route) {
      const row = [...entries.values()].find(entry => entry.route === route);
      return row && allowed(row);
    },
    save(id, input) {
      return change(next => {
        const old = id ? get(id, input.route, next) : undefined;
        if (!old && next.size >= MAX_INSTANCES) throw fail('capacity', `最多可保存 ${MAX_INSTANCES} 个 DSH 实例`, 409);
        const values = connectionFields(input, excludedPorts, old, managedPort);
        if ([...next.values()].some(row => row.id !== id && row.url === values.url)) throw fail('duplicate', '该 DSH 地址已保存', 409);
        const row = { id: id || randomUUID(), route: randomUUID(), ...values };
        next.set(row.id, row);
        return { entry: publicEntry(row), previousRoute: old?.route };
      });
    },
    remove(id, route) {
      return change(next => {
        const row = get(id, route, next);
        next.delete(id);
        return row.route;
      });
    }
  };
}
