import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

export function resolveDshEntry(env = process.env) {
  if (env.DSH_CLI_JS) return resolve(env.DSH_CLI_JS);
  const candidates = [];
  if (env.DSH_INSTALL_DIR) candidates.push(join(env.DSH_INSTALL_DIR, 'lib', 'bin.js'));
  for (const directory of (env.PATH || '').split(delimiter).filter(Boolean)) {
    candidates.push(join(directory, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
    candidates.push(join(directory, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  }
  const entry = candidates.find(existsSync);
  if (!entry) throw new Error('Cannot locate DSH CLI. Set DSH_CLI_JS to the installed lib/bin.js.');
  return resolve(entry);
}

export function managedDshToken(line, origin) {
  const announcement = /^dsh web: (https?:\/\/\S+)$/.exec(line.trim());
  if (!announcement) return undefined;
  try {
    const url = new URL(announcement[1]);
    if (url.origin !== origin || url.pathname !== '/' || url.username || url.password) return undefined;
    const tokens = url.searchParams.getAll('token');
    return tokens.length === 1 && tokens[0] ? tokens[0] : undefined;
  } catch { return undefined; }
}

export function createManagedDsh({ entry, port, spawnImpl = spawn, log = console.log, restartDelayMs = 2000, onReady = () => {} }) {
  const origin = `http://127.0.0.1:${port}`;
  const env = { ...process.env };
  delete env.DSH_TOKEN;
  let child, restartTimer, token, generation = null, stopped = false, delay = restartDelayMs;

  function retry(reason) {
    if (stopped) return;
    log(`DSH stopped (${reason}). Retrying in ${delay / 1000}s.`);
    restartTimer = setTimeout(launch, delay);
    delay = Math.min(delay * 2, 30000);
  }

  function launch() {
    restartTimer = undefined;
    let processRef;
    try {
      processRef = spawnImpl(process.execPath, [entry, '--profile', 'web', '--host', '127.0.0.1', '--port', String(port), '--no-open', '--public-url', `${origin}/`], {
        env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
      });
    } catch (err) {
      retry(err.code === 'EPERM' ? 'spawn EPERM' : 'launch failed');
      return;
    }
    child = processRef;
    const lines = createInterface({ input: processRef.stdout });
    lines.on('line', line => {
      if (stopped || child !== processRef || token) return;
      token = managedDshToken(line, origin);
      if (token) {
        generation = randomUUID();
        delay = restartDelayMs;
        onReady({ origin, token, generation, pid: processRef.pid });
        log(`DSH ready on ${origin}.`);
      }
    });
    // Startup output can contain authenticated URLs. Drain it without forwarding it.
    processRef.stderr.resume();
    processRef.on('error', () => {});
    processRef.once('close', (code, signal) => {
      if (child !== processRef) return;
      child = undefined;
      token = undefined;
      retry(code ?? signal ?? 'launch failed');
    });
  }

  return {
    origin,
    start() { if (!stopped && !child && !restartTimer) launch(); },
    getToken: () => token,
    getGeneration: () => token ? generation : null,
    close() {
      stopped = true;
      token = undefined;
      clearTimeout(restartTimer);
      child?.kill();
    }
  };
}
