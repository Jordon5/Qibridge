# pi 引擎接入说明

控制台现在可以同时管理 DSH 会话和 pi 会话。手机与网页只使用控制台的统一协议，不需要理解 pi 的原生协议。

## 启用

pi 随电脑端控制台的 npm 依赖安装，版本锁定为 0.84.4。控制台优先使用项目自带的 pi，也支持 npm 全局安装和 `PI_CLI` 路径覆盖。连接电脑端控制台后，Android 和网页会先显示引擎选择。进入聊天页，在聊天区域一秒内连续左滑两次可切换引擎，也可以点顶部的引擎按钮切换。列表和新建会话使用当前引擎。模型凭据仍由公司电脑上的 pi 配置提供。

```powershell
$env:PI_CLI = Join-Path (npm root -g) '@earendil-works/pi-coding-agent/dist/bundle/cli.js'
# 可选：覆盖 pi 会话目录，默认 %USERPROFILE%\.pi\agent\sessions
$env:PI_SESSION_ROOT = Join-Path $env:USERPROFILE '.pi/agent/sessions'
npm start
```

启动成功后终端会打印 `pi engine enabled`；未启用或加载失败时会打印原因，DSH 部分照常工作。

## 约定

| 项目 | 规则 |
|---|---|
| 会话标识 | pi 会话为 `pi:<pi session id>`，其余一律是 DSH 会话 |
| 路由依据 | 后端按前缀决定引擎，不信任客户端传来的引擎字段或上游地址 |
| 不支持的操作用 `501 unsupported` 明确拒绝，不静默降级 |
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

- 真实发送消息与模型回复的完整链路。当前 `~/.pi/agent/auth.json` 为空 `{}`，pi 侧凭据未配置，无法实跑模型；本条未做过端到端验证。
- pi 的真机（Android）验收。
- pi 的审批类交互（pi 无 DSH 式权限系统，需扩展拦截，尚未实现）。

## 测试

```powershell
node pi-client.test.mjs      # 适配器：帧映射、路由、错误语义
node engine-router.test.mjs  # 引擎路由：前缀分流、不支持能力
node session-index.test.mjs  # 会话索引：离线元数据、异常文件
npm run test:pi-console      # 浏览器：真实 Edge 渲染（合成后端）
npm run verify:pi            # 端到端：真实 pi 子进程读历史（只读）
```
