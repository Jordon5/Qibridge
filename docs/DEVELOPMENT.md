# 开发与构建

在仓库根目录安装依赖、构建网页、运行回归。

```sh
npm ci --ignore-scripts
npm run build:web
npm test
```

Web 的 JavaScript 源码位于 [`web/app.js`](../web/app.js) 和 [`web/request-scheduler.js`](../web/request-scheduler.js)。HTML 和手写样式位于 [`web/public/`](../web/public/)。构建生成 `app.js` 和 `style.css` 末尾的 KaTeX 样式，并同步本地依赖的许可证。Node 服务与 Android 同时使用这些资源。

## Android

详见 [Android 构建说明](../android-app/README.md)。先在仓库根目录构建 Web，再到 `android-app` 运行 `gradle :app:assembleDebug :app:lintDebug`。

## Windows 服务端包

在 Windows x64 上使用 x64 Node.js 和 .NET Framework 的 C# 编译器。从仓库根目录执行以下 PowerShell 命令，`$nodeLicense` 指向所用 Node.js 发行版的 LICENSE 文件。

```powershell
.\scripts\windows\package-windows.ps1 -OutputDirectory .\delivery\windows -NodeLicensePath $nodeLicense
```

打包脚本创建启动器、内置 Node.js 运行时、生产依赖和 ZIP。部署时解压整个 ZIP 后启动其中的 `DSH Remote Console.exe`，服务端仍需预先安装 DSH。

## 验证

`npm test` 使用模拟服务。`npm run test:markdown`、`npm run test:math` 等浏览器验证使用本机 Edge 和模拟服务，输出写入 `artifacts/browser/`。需要真实引擎和专用配置的检查放在 [`tests/integration/`](../tests/integration/)，独立于默认回归。历史能力记录见[能力清单](CAPABILITIES.md)。
