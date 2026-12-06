# 栖桥开发文档

从[开发手册](DEVELOPMENT.md)开始，可以依次完成环境准备、依赖安装、Web 构建、回归测试和本地启动。需要交付产物时，按各平台的构建说明打包，再按[两设备验收](TESTING.md#两设备验收)验证部署。

| 文档 | 内容 |
| --- | --- |
| [DEVELOPMENT.md](DEVELOPMENT.md) | 环境、源码入口、开发循环、Windows 打包和产物校验 |
| [ANDROID.md](ANDROID.md) | Android 构建、安装、SSH 连接和断线恢复 |
| [BACKEND.md](BACKEND.md) | 托管 DSH、接入已有 DSH Web、环境变量和端口映射 |
| [PI.md](PI.md) | pi 配置、引擎路由、能力差异和集成验证 |
| [TESTING.md](TESTING.md) | 自动化测试、真实产物检查、两设备验收和当前验证状态 |
| [ARCHITECTURE-HISTORY.md](ARCHITECTURE-HISTORY.md) | App 与控制台的架构变化、当时的问题、决策理由和可复用经验 |
| [CAPABILITIES.md](CAPABILITIES.md) | 历史能力与验证记录，供追溯 |

部署现有版本时，直接使用仓库首页的[两设备部署指南](../README.md)。Windows ZIP 随包附带[启动说明](../scripts/windows/WindowsPackage.md)。
