// Test preload for loopback-only disposable DSH processes. Records endpoint names only.
import { Server } from 'node:http';
import { appendFileSync } from 'node:fs';

const audit = process.env.QIBRIDGE_FIXTURE_RPC_AUDIT;
const port = Number(process.env.DSH_PORT);
if (audit && port) {
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, request, ...args) {
    if (event === 'request' && request.socket.localPort === port && request.method === 'POST') {
      const endpoint = request.url.split('?')[0];
      if (endpoint.startsWith('/api/')) appendFileSync(audit, `${endpoint.slice(5)}\n`);
    }
    return emit.call(this, event, request, ...args);
  };
}
