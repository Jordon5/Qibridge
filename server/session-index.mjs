// pi 离线会话索引：只读读取 pi 的会话存储，供控制台列表与适配器定位会话文件。
//
// 这里不 import pi 包：pi 是可选依赖，未安装时控制台必须照常工作，仅 pi 功能不可用。
// 会话目录布局（pi 0.84.4 实测）：
//   <root>/<cwd 编码目录>/<时间戳>_<sessionId>.jsonl
// 首行是 session header，含 cwd；文件时间是最后活动时间。
import { readdir, open, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

export function defaultSessionRoot() {
  return join(homedir(), '.pi', 'agent', 'sessions');
}

// sessionId 从文件名尾部取，避免依赖目录名
function idFromFilename(name) {
  const match = /^(.+)_([0-9a-f-]{36})\.jsonl$/i.exec(name);
  return match ? { id: match[2], created: match[1] } : null;
}

function firstTextFromEntry(entry) {
  const content = entry?.message?.content;
  if (!Array.isArray(content)) return '';
  const part = content.find((value) => value?.type === 'text' && typeof value.text === 'string' && value.text.trim());
  return part ? part.text.trim() : '';
}

// 只读文件头部：header 在第一行，首条用户消息通常也在前部。
// 大会话（实测最大 9.4 MB）整文件读入既慢又浪费，这里限制读取上限。
const HEAD_BYTES = 256 * 1024;

async function readPrefix(path, bytes = HEAD_BYTES) {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await handle.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } finally { await handle.close(); }
}

async function readMeta(path) {
  const text = await readPrefix(path);
  const lines = text.split('\n');
  let header = null;
  try { header = JSON.parse(lines[0]); } catch {}
  let firstMessage = '';
  for (const line of lines) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry?.type === 'message' && entry.message?.role === 'user') {
      const value = firstTextFromEntry(entry);
      if (value) { firstMessage = value; break; }
    }
  }
  return { header, firstMessage };
}

export function createSessionIndex({ root = defaultSessionRoot(), maxSessions = 500 } = {}) {
  let cache = null;
  let cacheAt = 0;

  async function scan() {
    const sessions = [];
    let directories;
    try { directories = await readdir(root, { withFileTypes: true }); } catch { return sessions; }
    for (const directory of directories) {
      if (!directory.isDirectory()) continue;
      const dir = join(root, directory.name);
      let files;
      try { files = await readdir(dir, { withFileTypes: true }); } catch { continue; }
      for (const file of files) {
        if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
        const parsed = idFromFilename(file.name);
        if (!parsed) continue;
        const path = join(dir, file.name);
        let info;
        try { info = await stat(path); } catch { continue; }
        if (!info.isFile() || info.size === 0) continue;
        sessions.push({ id: parsed.id, path, size: info.size, modified: info.mtime.toISOString(), dir: directory.name });
        if (sessions.length >= maxSessions) break;
      }
      if (sessions.length >= maxSessions) break;
    }
    return sessions;
  }

  // 读取单个会话的 header 与首条用户消息；失败只影响该条，不影响整体列表
  async function enrich(session) {
    try {
      const { header, firstMessage } = await readMeta(session.path);
      return {
        id: session.id,
        path: session.path,
        cwd: typeof header?.cwd === 'string' ? header.cwd : undefined,
        modified: session.modified,
        size: session.size,
        firstMessage: firstMessage || undefined,
        name: typeof header?.name === 'string' ? header.name : undefined
      };
    } catch {
      return { id: session.id, path: session.path, modified: session.modified, size: session.size };
    }
  }

  return async function index({ refresh = false, ttlMs = 5000 } = {}) {
    if (!refresh && cache && Date.now() - cacheAt < ttlMs) return cache;
    const scanned = await scan();
    const items = await Promise.all(scanned.map(enrich));
    items.sort((a, b) => Date.parse(b.modified ?? '') - Date.parse(a.modified ?? ''));
    cache = items; cacheAt = Date.now();
    return items;
  };
}
