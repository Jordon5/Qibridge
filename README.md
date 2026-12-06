# 栖桥 · Qibridge

栖桥通过 SSH 隧道连接两台设备，让客户端访问服务端的 DSH 和 pi 会话。

```text
客户端设备（浏览器或 Android）
    │ SSH 本地端口转发
    ▼
服务端设备（栖桥 127.0.0.1:8787 → DSH / pi）
```

## 1. 部署服务端设备

准备 Node.js 22.19 或更高版本（推荐 Node.js 24）、Git 和已安装的 DSH。服务端需要运行 SSH 服务，并允许本地端口转发。启动栖桥的系统用户应能访问要接入的 DSH 和 pi 配置。

```sh
git clone https://github.com/Jordon5/Qibridge.git
cd Qibridge
npm ci --ignore-scripts
npm run build:web
npm run start:managed
```

托管模式默认在 `127.0.0.1:3080` 启动 DSH Web，并在 `127.0.0.1:8787` 启动栖桥。Windows 上安装依赖并构建后，也可以双击 [`start-console.cmd`](start-console.cmd) 启动。电脑端也可运行 `npm start -- --instances-only`，在「DSH 实例管理」中保存多个已运行实例。需要配置一个供 Android 和浏览器共用的默认实例时，按[服务端配置](docs/BACKEND.md)设置 `DSH_URL` 和 `DSH_TOKEN` 后运行 `npm start`。

在服务端打开 `http://127.0.0.1:8787`。页面出现会话列表或空列表，说明栖桥已能读取会话。托管模式的终端会在 DSH 启动就绪后输出 `DSH ready`。pi 随 npm 依赖安装，模型配置见 [pi 接入说明](docs/PI.md)。

## 2. 连接客户端设备

客户端需要能访问服务端的 SSH 地址和端口。以下命令和表单中的 `server.example.com`、`user` 必须换成实际的服务端地址和 SSH 用户名。首次连接时，通过可信渠道核对 SSH 主机密钥指纹。

### 浏览器客户端

在客户端终端运行以下命令，保持 SSH 进程运行：

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8787:127.0.0.1:8787 user@server.example.com
```

然后在客户端浏览器打开 `http://127.0.0.1:8787`。SSH 使用非默认端口时，在命令中加 `-p <端口>`。

### Android 客户端

按 [Android 构建说明](docs/ANDROID.md) 生成 APK 并安装到客户端设备。打开栖桥，填写 SSH 主机、端口（默认 `22`）、用户名、密码和控制台端口（默认 `8787`）。登录成功后选择 DSH 或 pi，即可打开聊天页。Android 的页面随 APK 安装，会话数据通过 SSH 隧道加载。

## 端口与排查

| 现象 | 检查项 |
| --- | --- |
| 栖桥启动失败 | 确认服务端 `8787` 可用。若托管的 DSH 无法启动，检查 `3080` 及 DSH 安装路径。 |
| SSH 连接失败 | 检查客户端到服务端的网络、SSH 端口、账号和主机指纹。 |
| SSH 已连接，但页面打不开 | 在服务端先访问 `http://127.0.0.1:8787`，再检查 SSH 是否允许转发和客户端 `8787` 是否被占用。 |
| 页面可打开，但会话加载失败 | 检查 DSH 是否就绪。使用已有 DSH 实例时，确认 `DSH_URL` 和本次启动的 `DSH_TOKEN`。 |

如果需要改用 `18787`，在服务端设置 `PORT=18787` 后启动栖桥，浏览器转发命令中的两个 `8787` 和 Android 表单的控制台端口也都改为 `18787`。栖桥的 HTTP 服务绑定在回环地址。通过 SSH 暴露给客户端时，信任两台设备的本地用户和进程，因为可访问转发端口的本地进程也能访问控制台。

## 目录与验证

| 目录 | 内容 |
| --- | --- |
| [`server/`](server/) | Node.js 服务、DSH 与 pi 适配器 |
| [`web/`](web/) | 浏览器源码和服务端、Android 共用的静态资源 |
| [`android-app/`](android-app/) | Android 客户端 |
| [`tests/`](tests/) | 自动化、浏览器及集成验证 |
| [`scripts/`](scripts/) | Web 构建与 Windows 打包 |
| [`docs/`](docs/) | 配置、部署补充和能力说明 |
| [`vendor-licenses/`](vendor-licenses/) | 随 Web 和 Android 资源分发的第三方许可证 |

在仓库根目录运行 `npm test`，它会校验生成的网页资源并运行模拟服务回归。环境准备、开发、构建、打包和两设备验收见[开发文档目录](docs/README.md)。

通过 [GitHub Issues](https://github.com/Jordon5/Qibridge/issues) 提交问题，或在 [项目看板](https://github.com/users/Jordon5/projects/3) 查看进度。
