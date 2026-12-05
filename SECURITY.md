# 安全说明

## 这个包会访问网络吗？

会，但只有两类，且都是**本机回环**或**用户主动触发**。

| 目的地 | 何时发生 | 内容 | 能否关闭 |
|---|---|---|---|
| `http://127.0.0.1:8188`（本机 ComfyUI） | 每次调用工具时 | 画布状态读取、命令下发、工作流落盘 | 不能关，这是插件的工作本体 |
| `https://registry.npmjs.org/dsh-comfyui-canvas-control/latest` | **只有**你在插件设置页点「检查更新」时 | 一次匿名 GET，不带任何标识 | 不点就不发 |

**没有静默自动更新。** 本插件不会在后台自己下载或替换自己的代码；「检查更新」只查版本号并显示结果，升级动作必须由你手动执行。

除以上两项外，插件不会向任何第三方发起请求，不上报使用数据，不做遥测。

## 这个包会读密钥吗？

不会。桥接支持一个可选的共享密钥（`DSH_BRIDGE_TOKEN` / ComfyUI 侧的 `dsh-bridge-token`），用于给 `/dsh-bridge/*` 路由加一层本机校验。插件只把这个值放进本机请求的 `Authorization` 头里做等值比较，**不读取、不转发、不持久化到任何日志或配置**。没配就完全不加这个头。

## 这个包会执行安装脚本吗？

不会。`package.json` 里没有 `preinstall` / `install` / `postinstall` / `prepare` 任何一个。装包不会执行任何代码。

对 ComfyUI 侧的那个自定义节点包（`comfyui-bridge/ComfyUI-DSH-Canvas/`），它只做两件事：注册几条 HTTP 路由，以及向 ComfyUI 页面注入一段前端脚本。它不改 ComfyUI 源码、不装 pip 依赖、不下载任何外部资源。

## 它会写我磁盘上的什么？

| 位置 | 内容 |
|---|---|
| `~/.dsh/skills/comfyui-canvas-control/` | 随包技能（SKILL.md + references + scripts），覆盖前会备份旧 `SKILL.md` |
| `<ComfyUI>/user/<user>/workflows/` | 仅在你调用保存类工具时写入工作流 JSON；服务端强制拒绝 `..` 与绝对路径，只接受 `.json` |
| DSH profile 的 `cordis.patch.yml` | 只在你从设置页改动本插件配置时写入 |

不会写系统目录、不会写注册表、不会创建计划任务或服务。

## 本地暴露面的边界

桥接的 `/dsh-bridge/*` 默认只监听 ComfyUI 自己的绑定地址（本机 `127.0.0.1`）。**它没有鉴权**除非你配上共享密钥。这意味着：

- 单机自用无风险；
- 如果你把 ComfyUI 暴露到局域网（`--listen 0.0.0.0`），**请务必配置桥接密钥**，否则同网段任何人都能驱动你的画布。

## 报告漏洞

请**不要**开公开 issue。用 GitHub 仓库的「Security → Report a vulnerability」私密上报，或直接联系维护者。请在报告里包含：受影响版本、复现步骤、实际影响面。我们会在确认后尽快修复并在 CHANGELOG 里致谢（除非你要求匿名）。
