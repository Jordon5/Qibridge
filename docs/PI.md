# pi 引擎接入说明

控制台现在可以同时管理 DSH 会话和 pi 会话。手机与网页只使用控制台的统一协议，不需要理解 pi 的原生协议。

## 启用

pi 随服务端的 npm 依赖安装，当前锁定为 0.84.4。栖桥优先使用项目自带的 pi，也支持 npm 全局安装和 `PI_CLI` 路径覆盖。模型凭据由服务端运行栖桥的系统用户配置。客户端连接后可选择 pi，会话列表和新建操作使用当前引擎。

默认从项目依赖启动 pi，并读取当前系统用户的 `~/.pi/agent/sessions`。如果需要改用 npm 全局安装的 pi，或指定另一个会话目录，可在服务端 PowerShell 中按需设置：

```powershell
$env:PI_CLI = Join-Path (npm root -g) '@earendil-works/pi-coding-agent/dist/bundle/cli.js'
$env:PI_SESSION_ROOT = 'C:\path\to\pi-sessions'
npm run start:managed
```

使用已有 DSH Web 实例时，按[服务端配置](BACKEND.md)设置令牌后运行 `npm start`。终端输出 `pi engine enabled` 表示栖桥已启用 pi 适配器。模型配置可用时，可在客户端的测试会话中验证发送和流式回复。

## 约定

| 项目 | 规则 |
|---|---|
| 会话标识 | pi 会话为 `pi:<pi session id>`，其余一律是 DSH 会话 |
| 路由依据 | 后端按前缀决定引擎，不信任客户端传来的引擎字段或上游地址 |
| 不支持的操作 | 返回 `501 unsupported` |
| 未知 pi 会话 | `404 pi_not_found`，不会新建空会话顶替 |
| 图片与附件 | pi 首版只支持纯文字，带图请求返回 `501` |

## 已映射的能力

列表、历史、发送、流式文本、停止、重命名、模型选择。

## 与 DSH 的行为差异

| 项目 | DSH | pi |
|---|---|---|
| 历史游标 | 数字 `seq`，可翻页 | 映射为连续 `seq`，不分页（`hasMore` 恒为 false） |
| 停止 | 直接取消 | 先 `clear_queue` 再 `abort`，否则残留队列会继续跑 |
| 完成判定 | 会话状态 | 必须等 `agent_settled`；`agent_end` 之后仍可能重试或压缩 |
| 计划、看板、任务、文件、子代理、审批、命令 | 支持 | 不支持，返回 `unsupported` |

## 已验证与未验证

已验证（本机，真实 pi 0.84.4）：

- `switch_session` 能载入已有会话；9.4 MB 会话映射为 1751 条记录，耗时约 1.4 秒。
- 53 个真实 pi 会话能在控制台列表中显示，并带 `pi` 引擎标签。
- 不支持的操作用 501/404 明确拒绝。
- 浏览器（Edge，1280 与 390 宽）渲染历史、Markdown、工具调用与流式文本正常。

未验证：

- 真实发送消息与模型回复的完整链路，需在配置了模型凭据的测试环境中完成。
- pi 的真机（Android）验收。
- pi 的审批类交互（pi 无 DSH 式权限系统，需扩展拦截，尚未实现）。

## 测试

```powershell
node tests/pi-client.test.mjs
node tests/engine-router.test.mjs
node tests/session-index.test.mjs
npm run test:pi-console
npm run verify:pi
```

回归、浏览器用例和 pi 诊断的前置条件见[测试与验收](TESTING.md#自动化验证)。
