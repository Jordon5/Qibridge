# Backend

Node.js 20+ is required. Install the WebSocket dependency from this directory:

```sh
npm install ws
```

Set `DSH_URL` to the DSH Web origin (default `http://127.0.0.1:3080`) and `DSH_TOKEN` to the launch token printed by that DSH process. Treat the token as a secret; it is only sent from the backend to DSH. For example, in PowerShell:

```powershell
$env:DSH_URL = 'http://127.0.0.1:3080'
$env:DSH_TOKEN = '<launch token>'
node backend.mjs
```

The console has no independent user login: any local process able to reach the listener (or a forwarded listener on the client device) can control the DSH session. Use only on devices whose local users and processes you trust. Plain HTTP DSH_URL is restricted to loopback; HTTPS is required for other hosts.

The server listens on `127.0.0.1:8787`. Set `PORT` to change its listening port. For SSH forwarding to a different local port set `PUBLIC_PORT` to the port in the browser URL, and forward that local port to the server's `PORT`. Only `localhost` and `127.0.0.1` with `PUBLIC_PORT` are accepted in Host. Do not expose this service directly to a network. Static assets are limited to `public/index.html`, `public/style.css`, and `public/app.js`.

The browser calls `GET /api/bootstrap` for `{csrfToken}`. Writes require matching `Origin`, `Content-Type: application/json` and `X-CSRF-Token`. `GET /api/sessions` returns DSH `{items}`; `GET /api/sessions/:id/history` returns `{records,hasMore,cursor}` from the opening follow snapshot; `POST /api/sessions/:id/prompt` accepts `{text,mode?:'queue'|'steer'}`; `POST /api/sessions/:id/cancel` accepts `{}`. Accepted writes return `{accepted:true}`; errors return `{error:{code,message}}`. There is no automatic retry of writes. History is the initial window only; pagination and continuous streaming are not exposed.

Run mocked tests with `node backend.test.mjs`. The adapter was also tested against an isolated DSH 0.2.1-rc.2 instance for create, list, follow snapshot, prompt and cancel. Browser, actual VPN and phone end-to-end remain unverified. Never use an existing session for prompt or cancel tests.
