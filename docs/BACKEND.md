# 服务端配置

安装依赖并构建的步骤见[部署指南](../README.md#1-部署服务端设备)。

## 电脑端管理已有实例

Windows 启动器中的「打开栖桥」进入实例管理页。同一张「实例列表」显示默认实例和手动添加的连接。点击「默认工作台」即可打开当前控制台使用的 DSH。另行启动的 DSH Web 可用「添加实例」接入。已有默认工作台时，也可从它的侧边栏进入。通过命令行只管理已有实例时，运行 `npm start -- --instances-only` 并打开 `http://127.0.0.1:8787/instances/`。

可粘贴含 `token` 的完整 DSH Web 启动链接，或分别填写 URL 和令牌。栖桥服务端必须能访问该 URL。可使用主机名、IP 和反向代理地址，跨设备连接建议用 HTTPS。保存后可测试连接，或在独立标签页打开工作台。DSH 重启后可更新对应实例的令牌。编辑或移除连接会使该实例已打开的工作台失效，可从管理页重新打开。旧端口配置会作为原来的本机 URL 读取。访问栖桥的 SSH 用户也能访问管理页，只向受信任的用户开放栖桥端口。

配置保存在启动用户的 `%LOCALAPPDATA%/Qibridge/dsh-instances.json` 或 `~/.config/Qibridge/dsh-instances.json`，可通过 `QIBRIDGE_DSH_INSTANCES_FILE` 指定路径。文件包含启动令牌，应放在当前用户的私有目录。Android 1.12 起也可通过同一个 SSH 隧道打开实例列表和各实例工作台。

## 版本交接

托管 DSH 就绪后，栖桥原子更新用户配置目录中的 `dsh-handoff.json`。这份交接记录保存 DSH 地址、当前进程和连接代际，并包含用于复接的启动令牌。它应留在用户私有目录，可用 `QIBRIDGE_DSH_HANDOFF_FILE` 指定路径。网页和普通运行日志不会返回令牌。

新版启动时会检查这份记录，并以无审批接管的方式认证、读取会话列表。验证成功后，默认工作台接回原 DSH，正在运行的任务继续由原 DSH 执行。Windows 启动器遇到仍在运行的旧控制台时可在备用端口复接。对尚未写交接记录的旧版，管理页仍可打开它原来的默认工作台。

升级时应保留正在托管 DSH 的旧服务。交接记录保存的是连接信息，主动停止原 DSH 仍会终止其中正在执行的任务。独立运行的 DSH 实例使用实例管理中已保存的 URL 和令牌。

### 写入与审批交接

1. 保留托管 DSH 的栖桥，使用同一个用户配置目录、不同端口启动新版（`node server/backend.mjs --resume-only`）。此时新版可以读取原会话。`GET /api/handoff` 返回新版的 `consoleId`、当前连接代际和写入权限。
2. 在原端口用现有 JSON、Origin 和 CSRF 规则提交 `POST /api/handoff/drain`，请求体为 `{"successor":"<新版 consoleId>"}`。若返回 `handoff_pending`，在原控制台处理已送达的审批，等已接收的写入结束后，用同一个 `successor` 重试。交接成功后原控制台进入只读，指定的新版端口开放写入。原连接是最后一个审批订阅时，主动放弃审批可能结束该请求，因此交接前会保护已送达的待审批项。
3. 确认新版报告 `writes: "enabled"`。原控制台报告 `exit: "blocked"`、`reason: "owns_harness"` 时，继续保留它。新版在获授权的相同监听端口重启后可恢复该授权，但客户端需要重新取得连接代际。

没有 `/api/handoff/drain` 的旧构建可以继续服务原会话。新版对这类交接只开放读取，等托管侧具备可验证的交接证据。交接记录对应的 Harness 代际变化时，新版需要重新启动并单独交接。

## 继续上次会话

电脑浏览器成功打开一个 DSH 主会话后，栖桥在用户配置目录的 `last-session.json` 保存会话 ID、来源标识和时间。通过 `QIBRIDGE_LAST_SESSION_FILE` 可指定路径。记录由同一用户配置目录下的各代栖桥共用，即使浏览器入口端口有变化也能读取。记录不含令牌、消息、草稿或审批。

管理页确认原实例和会话仍可访问后，显示「继续上次会话」。点击后从 DSH 读取新快照，再接实时输出。会话不存在时可回到原实例的工作台，离线时可重试。移除实例或更换 URL 后，原记录不会转到其他实例。

## 默认实例

使用 `npm run start:managed` 启动默认 DSH。也可从已有 DSH Web 实例的启动终端取得带 `?token=` 的 URL，在启动栖桥的终端中设置 DSH Web 地址和该令牌。

```sh
DSH_URL=http://127.0.0.1:3080 DSH_TOKEN='<DSH 启动令牌>' npm start
```

PowerShell 中使用以下命令：

```powershell
$env:DSH_URL = 'http://127.0.0.1:3080'
$env:DSH_TOKEN = '<DSH 启动令牌>'
npm start
```

DSH 重启后，用新的令牌重启栖桥。令牌只配置在服务端设备。通过环境变量配置的非回环 `DSH_URL` 须使用 HTTPS。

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

## 关键操作回执与任务状态

`GET /api/bootstrap` 中 `operationReceipts: 1` 表示当前工作台支持回执。先从当前工作台 `GET /api/execution` 获取已认证连接的 `generation`，再在现有发消息、子会话发指令或中断、审批、回答提问和会话取消接口上附加 `X-Qibridge-Operation` 与 `X-Qibridge-Execution`。操作编号由客户端为每次用户确认生成，建议使用 UUID。实例专属工作台上的这些请求都使用 `/dsh/<route>/` 前缀。Pi 和现有无操作编号的客户端沿用原接口。

| 回执状态 | 含义 |
| --- | --- |
| `dispatching` | 本进程正在处理。可用 `GET /api/operations/<id>` 查询。 |
| `confirmed` | 上游确认本次请求。取消回执确认的是请求，任务终态以任务状态为准。 |
| `rejected` | 上游明确拒绝。 |
| `not_sent` | 已登记，但实际投递前绑定失效。 |
| `unknown` | 无法确认是否生效。保留原编号核对，不会自动补发。 |

同号同请求返回原回执，同号换实例、会话、动作或参数返回 `409 operation_conflict`。旧连接代际不能发起新写入。认证连接用来约束本次投递，外部 Harness 暂无可跨进程证明逻辑身份的标准凭据。重连后应由调用方重新核对会话，再取得新连接代际。旧回执可以在原工作台查询。托管 DSH 的回环端口由默认工作台管理。将同一端口另存为实例，或访问已存在的同端口别名时，返回 `instance_bound`，避免别名形成第二个写入入口。

回执保存在用户私有配置目录的 `operations/`，可用 `QIBRIDGE_OPERATION_DIRECTORY` 指定。目录须在支持原子硬链接和重命名的本地文件系统上。保存的是编号、请求指纹、状态与时间。文件未自动过期，以免已用编号失去防重约束。查询在其他实例看不到回执。

`GET /api/sessions/<id>/lifecycle` 返回 `freshness`、`lastConfirmed` 和可核实的等待状态。上游不可用时保留本进程最后一次确认的状态。等待回答来自会话快照，等待审批仅在当前栖桥持有审批时可见。已有 SSE 接口在短断线时支持 `resumed`，游标失效返回 `reset-required`，上游事件源失败返回 `failure`，随后客户端可重取快照。

本地回归运行 `npm test`。`node tests/integration/real-handoff-test.mjs` 使用临时配置和本机真实 DSH，验证接管、写入围栏和新版重启后的回执。设置 `QIBRIDGE_LEGACY_BACKEND` 指向完整解包的旧版 `app/server/backend.mjs` 后，同一脚本验证缺少交接记录的旧版路径。已发布 Windows `0.1.0` 归档实测继续持有其会话，新端没有自动取得会话或写入权限。设置 `QIBRIDGE_TEST_APPROVAL=1` 可启用回环模型夹具。设置 `QIBRIDGE_PREDECESSOR_BACKEND` 指向含交接接口的前版后端可对照两个不同构建。真实 DSH 对照已验证同一提示重试只启动一轮、待审批时继续由旧端处理、审批重试只出现一条 `allowed-once` 审计记录、工具只写入一个临时标记，以及仍在运行的会话交接后由新版读到完成终态。回环模型仅提供固定响应，执行及审批来自真实 DSH。

### 发布验收记录

- Windows 本机，Node.js 24.18.0，DSH 0.2.2-rc.5。使用一次性配置、随机回环端口和确定性回环模型。原始用户会话及配置目录未参与。
- 前版为上一轮已归档且支持交接的候选构建，后端 SHA-256 为 `9a9d4be1ce66504871a216db201763e03e6cdb07d4a10b52d7ef46ade6f19900`。Windows 已发布的 `0.1.0` ZIP 另行验证，原端保留会话，候选端因缺少交接记录保持实例管理模式。
- 同时设置 `QIBRIDGE_TEST_DUAL=1`、`QIBRIDGE_TEST_APPROVAL=1` 和 `QIBRIDGE_PREDECESSOR_BACKEND`，运行 `node tests/integration/real-handoff-test.mjs`。脚本复制原隔离实例的已提交会话文件到第二套 profile，确认两边会话 ID 相同、DSH 进程和连接代际不同。两个 Harness 的上游入口只记录 HTTP RPC 端点名，不包含令牌或请求体。
- 向第二实例重试原提示或审批得到 `operation_conflict`，携带 A 的旧连接代际发新操作得到 `execution_changed`。A 的上游只收到一个 `session/prompt`，会话日志只有一条 `allowed-once`，临时标记只写了一次。B 上游收到零条写入 RPC，历史记录保持一致。交接后由候选端读取 A 的完成结果，重启后仍可查同一回执。
- `npm test` 覆盖并发、结果不确定时不重发、栖桥进程中断、任务状态和事件恢复。`npm run test:dsh-instances` 用 Edge 检查跨端口恢复、隔离写入及审批、失效路由和移动 WebView 兼容。
- A 方案保留原托管进程。审批等待期间由旧端处理该审批，任务可在仍运行时完成写入交接。外部 Harness 跨进程身份仍靠调用方重新核对当前绑定。移动 APK 独立发布。
