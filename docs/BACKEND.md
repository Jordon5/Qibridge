# 服务端配置

安装依赖并构建的步骤见[部署指南](../README.md#1-部署服务端设备)。默认使用 `npm run start:managed`。若已有 DSH Web 实例，在它的启动终端中找到带 `?token=` 的 URL，取 `token` 参数的值。在启动栖桥的终端中设置 DSH Web 地址和该令牌。

```sh
DSH_URL=http://127.0.0.1:3080 DSH_TOKEN='<DSH 启动令牌>' npm start
```

PowerShell 中使用以下命令：

```powershell
$env:DSH_URL = 'http://127.0.0.1:3080'
$env:DSH_TOKEN = '<DSH 启动令牌>'
npm start
```

DSH 重启后，用新的令牌重启栖桥。令牌只配置在服务端设备。非回环地址的 DSH Web 必须使用 HTTPS。

| 变量 | 用途 | 默认值 |
| --- | --- | --- |
| `PORT` | 栖桥监听端口，地址固定为 `127.0.0.1` | `8787` |
| `PUBLIC_PORT` | 客户端回环访问端口，用于 HTTP Host 和 Origin 校验 | `PORT` |
| `DSH_PORT` | 托管模式的 DSH Web 监听端口 | `3080` |
| `DSH_CLI_JS` | 托管模式下覆盖 DSH JavaScript CLI 入口 | 从安装路径查找 |
| `DSH_URL` | 接入已有 DSH Web 时使用的地址 | `http://127.0.0.1:3080` |
| `DSH_TOKEN` | 接入已有 DSH Web 时必填的启动令牌 | 无 |

浏览器可以转发到不同的本地端口。例如服务端监听 `8787`、客户端使用 `18787`，需在服务端设置 `PUBLIC_PORT=18787`，客户端使用 `-L 127.0.0.1:18787:127.0.0.1:8787`，再打开 `http://127.0.0.1:18787`。Android 使用同一个端口作为本地端和服务端端口，因此请保持 `PUBLIC_PORT` 与 `PORT` 一致。

## 接口与静态资源

`GET /api/ping` 检查栖桥 HTTP 服务是否可达。`GET /api/bootstrap` 提供 CSRF 令牌及能力标记。写操作要求匹配的 `Origin`、JSON 请求体和 `X-CSRF-Token`，并由用户操作发起。会话和历史通过 HTTP 与 SSE 获取。静态资源从 [`web/public/`](../web/public/) 提供，Android 打包时复用同一目录。

SSH 认证保护设备间的连接。栖桥的回环 HTTP 端口没有独立账号验证，因此应部署在信任本地用户和进程的设备上。
