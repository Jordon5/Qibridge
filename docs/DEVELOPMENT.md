# 开发手册

## 环境准备

| 用途 | 所需环境 |
| --- | --- |
| Web、服务端和自动化测试 | Git、Node.js 22.19 或更高版本（推荐 Node.js 24）、随 Node.js 安装的 npm |
| 本地接入 DSH | 已安装的 DSH CLI，或一个已启动的 DSH Web 实例及其启动令牌 |
| 浏览器回归 | Windows 和本机 Microsoft Edge，脚本使用 `playwright-core` 启动浏览器 |
| Android | JDK 17、Gradle 8.9、Android SDK 35，见 [Android 构建](ANDROID.md) |
| Windows ZIP | Windows x64、x64 Node.js、.NET Framework 的 64 位 C# 编译器和 `tar.exe` |

## 从源码到本地运行

```sh
git clone https://github.com/Jordon5/Qibridge.git
cd Qibridge
npm ci --ignore-scripts
npm run build:web
npm test
npm run start:managed
```

打开 `http://127.0.0.1:8787`。托管模式启动栖桥与 DSH Web，按 `Ctrl+C` 停止。若 DSH Web 已经运行，按[服务端配置](BACKEND.md)后改用 `npm start`。pi 随依赖安装，模型配置见 [pi 接入](PI.md)。

## 源码入口

| 要改的部分 | 从哪里开始 | 如何验证 |
| --- | --- | --- |
| 服务端路由、静态资源和引擎接入 | [`server/backend.mjs`](../server/backend.mjs)、[`server/engine-router.mjs`](../server/engine-router.mjs) | `npm test`，再重启本地服务 |
| Web 交互和请求调度 | [`web/app.js`](../web/app.js)、[`web/request-scheduler.js`](../web/request-scheduler.js) | `npm run build:web`、`npm test`，刷新浏览器 |
| HTML 和样式 | [`web/public/index.html`](../web/public/index.html)、[`web/public/style.css`](../web/public/style.css) | `npm run build:web`、`npm test`，并运行相关浏览器用例 |
| Android WebView、SSH 隧道和打包 | [`android-app/app/`](../android-app/app/) | `gradle :app:assembleDebug :app:lintDebug` 和真机验收 |
| Windows 启动器和打包 | [`scripts/windows/`](../scripts/windows/) | 生成 ZIP、重新解压并检查包内服务 |

[`scripts/build-web.mjs`](../scripts/build-web.mjs) 生成 `web/public/app.js`、更新 `web/public/style.css` 末尾的 KaTeX 样式，并同步第三方许可证。修改 JavaScript 时编辑 Web 源码后重新构建。服务端与 Android 使用同一套静态资源，网页改动要在 Android 上生效时需重新构建并安装 APK。

## GitHub Actions

发往 `main` 的提交、以 `main` 为目标的 PR，以及在 Actions 页面手动运行 **CI and delivery packages**，均从锁文件安装依赖并运行 `npm test`。测试通过后，流水线执行 Android lint 和构建，验签并比对 APK 内的 Web 资源，再从解包后的后端归档启动服务并检查实例管理入口。

在成功运行的 Artifacts 区域可下载配套 APK、后端归档和 SHA-256 校验文件，保留 14 天。CI APK 使用运行环境的调试签名，适合测试安装。升级已有安装需使用其原签名构建的包。流程将产物保存到 Actions，正式发布和设备部署仍按各自流程进行。

## Windows 服务端包

从仓库根目录运行下列 PowerShell 命令。将 `$nodeLicense` 指向用于打包的 Node.js 发行版的 `LICENSE` 文件。输出目录应没有同版本产物。

```powershell
npm ci --ignore-scripts
npm run build:web
npm test
$nodeLicense = 'C:\path\to\node\LICENSE'
.\scripts\windows\package-windows.ps1 -OutputDirectory .\delivery\windows -NodeLicensePath $nodeLicense
Get-FileHash .\delivery\windows\*.zip -Algorithm SHA256
```

产物文件名为 `DSH-Remote-Console-<package.json 中的 version>-win-x64.zip`。ZIP 含 Node.js、栖桥、pi 和启动器。部署时解压整个 ZIP 后启动 `DSH Remote Console.exe`，服务端设备需预先安装 DSH。详细验收见[测试与验收](TESTING.md#产物检查)。
