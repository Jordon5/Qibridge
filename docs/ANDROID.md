# Android 客户端

## 从源码构建

安装 JDK 17、Gradle 8.9、Android SDK Platform 35 及其构建工具。客户端支持 Android 8.0（API 26）及以上。将 SDK 路径配置到 `ANDROID_HOME`，或在 `android-app/local.properties` 中设置 `sdk.dir`。

在仓库根目录执行：

```sh
npm ci --ignore-scripts
npm run build:web
cd android-app
gradle :app:assembleDebug :app:lintDebug
```

也可以在 Android Studio 中打开 [`android-app/`](../android-app/) 构建。调试 APK 输出到 `android-app/app/build/outputs/apk/debug/app-debug.apk`。可以在客户端设备上打开 APK 安装，或在仓库根目录执行以下命令安装到已连接并授权调试的设备：

```sh
adb install -r android-app/app/build/outputs/apk/debug/app-debug.apk
```

覆盖安装需要沿用原签名，签名密钥和本机 SDK 路径保存在 Git 之外。

Android 构建从 [`web/public/`](../web/public/) 复制网页资源，在 APK 内的 HTML 上增加原生壳标记。网页资源随包分发，更新 Web 代码后需要重新生成 APK 才能让 Android 客户端使用新页面。

## SSH 连接

1. 按[两设备部署指南](../README.md)启动服务端，并确认客户端能访问服务端 SSH，且 SSH 允许 TCP 转发。
2. 在 app 中填写 SSH 主机、端口（默认 `22`）、用户名、密码和控制台端口（默认 `8787`），点击「连接工作空间」。
3. 首次连接时，通过可信渠道核对 SSH 主机密钥的 SHA-256 指纹后再确认。应用按主机与端口保存指纹。
4. 隧道建立后选择 DSH 或 pi，打开聊天。页面来自 APK，会话数据通过 SSH 隧道加载。
5. 在会话侧栏点击「DSH 实例管理」，打开同一台电脑上已配置的其他实例。只提供实例管理的端口会直接进入实例列表。旧版控制台可继续打开默认工作台。

SSH 恢复后，已打开的实例会重新同步当前会话。返回列表再打开同一实例时，可恢复十分钟内的选中会话和草稿。草稿按 SSH 连接目标和实例路由隔离。实例配置变更导致原路由失效时，App 会回到列表。

从侧栏底部的「连接设置」可返回登录页，「返回会话」可回到已经打开的页面。同一目标恢复连接后会同步数据并保留草稿。已建立的连接断开后，应用最多重试五次。

栖桥 1.20 可勾选「记住 SSH 凭据并自动重连」。SSH 连接和端口转发成功后，应用使用 Android Keystore 保护本机凭据。进程被系统回收后，重新打开应用会在主机指纹匹配时尝试自动连接。用应用或通知栏断开会暂停自动重连，取消勾选会移除已保存的凭据。启用回执的 DSH 后端可在恢复后核对发送、审批和答题的结果。核对期间会保留后来编辑的草稿。

Android 13 及以上可授予通知权限，在通知栏查看隧道状态或断开连接。转发端口绑定客户端的 `127.0.0.1`，可访问该端口的本地进程也能访问控制台。

## 命令与技能

在 DSH 会话的输入区点 `/`，或在空白输入框输入 `/`，打开当前会话的目录。搜索可按名称或描述筛选。选择命令后可以填写参数，再点「执行命令」。选择技能会把 `/技能名` 插入草稿，可以继续编辑后发送，由当前 DSH 加载技能。技能目录需要配套的 1.19 后端以及上游 DSH 对 `skills/list` 的支持。

生成 APK 后，按[产物检查和两设备验收](TESTING.md#产物检查)验证资源、连接和恢复。
