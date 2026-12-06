# 测试与验收

## 自动化验证

从仓库根目录运行。默认测试使用合成数据和模拟引擎。

```sh
npm ci --ignore-scripts
npm run build:web
npm test
```

`npm test` 先检查 Web 产物和许可证，再运行 [`tests/`](../tests/) 下的回归。Windows 上还可用本机 Edge 运行以下浏览器用例：

| 命令 | 覆盖 |
| --- | --- |
| `npm run test:pi-console` | 引擎选择、会话列表、历史和流式渲染 |
| `npm run test:markdown` | Markdown 渲染、复制、折叠状态和移动宽度 |
| `npm run test:math` | 数学公式、字体加载、复制和流式排版 |
| `npm run test:resume` | 模拟断流恢复、事件游标和请求调度 |

浏览器脚本写出的报告和截图位于 `artifacts/browser/`。其他浏览器用例见 [`package.json`](../package.json) 和 [`tests/browser/`](../tests/browser/)。

[`tests/integration/`](../tests/integration/) 存放真实引擎的独立验证。`node tests/integration/isolated-metadata-test.mjs` 会使用当前安装的 DSH CLI 和临时配置验证元数据。`node tests/integration/integration-test.mjs` 需显式提供隔离实例的 `DSH_TEST_URL`、`DSH_TEST_TOKEN`、`DSH_TEST_ISOLATED=1`，会创建会话并发送、取消测试消息。`npm run verify:pi` 读取当前用户默认会话目录 `~/.pi/agent/sessions` 下的已有 pi 会话并打印结果，使用前准备至少一个测试会话。该诊断脚本应核对输出中的 HTTP 状态和记录数，退出码本身不足以判定成功。

## 产物检查

| 产物 | 验证方法 |
| --- | --- |
| Web | 运行 `npm run check:web`。启动本地服务，检查首页、`/api/ping`、脚本和样式能加载。`/api/ping` 仅说明 HTTP 服务可达，再打开引擎会话列表验证上游连接。 |
| Android APK | `:app:assembleDebug` 和 `:app:lintDebug` 成功后，以 ZIP 查看 `assets/console/`，对照 `web/public/` 中的 HTML、JS、CSS 及 GSAP。APK 内 HTML 多一个 `data-native-shell="android"` 标记。 |
| Windows ZIP | 重新解压整个包，用包内启动器启动并检查服务就绪、首页和会话列表。核对 `app/server/`、`app/web/public/`、`runtime/` 和生产依赖。 |

## 两设备验收

1. 按[部署指南](../README.md)启动服务端，先从服务端本地确认 DSH 会话列表可读取，并确认所测引擎已配置模型凭据。
2. 在客户端通过 SSH 登录并核对主机指纹。浏览器经本地转发打开控制台，Android 用 APK 内置登录页打开控制台。
3. 在要交付的客户端上，针对每个已启用引擎打开专用测试会话，验证历史、发送、流式回复和停止操作。
4. 在存在草稿时中断并恢复客户端网络，核对会话、草稿和断开状态。Android 还需验证退到后台再返回，以及主动断开后停止重试。
5. 记录源码提交、产物 SHA-256、两台设备的系统版本和各项通过情况。

## 当前验证状态

最近一次目录重构验证基线为 `fb90e92`。本机 Web 构建和 344 项回归通过，Edge 双引擎用例使用模拟引擎通过。Android 构建和 Lint 通过，并核对了 APK 内四份网页资源。Windows ZIP 已生成，包内 Node.js 实际启动后验证了首页、静态资源和 pi 入口。

Markdown 浏览器用例的折叠状态断言在重构前已可复现。Windows 图形启动器、两设备 SSH、Android 真机和真实模型交互仍需按上述步骤完成验收。历史能力和测试记录见[能力清单](CAPABILITIES.md)。
