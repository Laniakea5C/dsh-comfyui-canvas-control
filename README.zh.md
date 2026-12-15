# ComfyUI 画布控制 · 2.0.0

**在 DSH 里使用，需要分开安装两份：DSH 装插件，ComfyUI 装节点。** 商店的「安装」按钮只装 DSH 这一份。

1. **DSH 端**：在商店安装或更新到 2.0.0。若商店仍显示旧版，在插件管理器中添加 [DSH 插件包（TGZ）](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/download/v2.0.0/dsh-comfyui-canvas-control-2.0.0.tgz)，不用解压。
2. **ComfyUI 端**：退出 ComfyUI，把 [节点包（ZIP）](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/download/v2.0.0/ComfyUI-DSH-Canvas-2.0.0.zip) 解压到正在使用的 `ComfyUI/custom_nodes/`，确认文件位于 `ComfyUI/custom_nodes/ComfyUI-DSH-Canvas/__init__.py`。重启 ComfyUI，刷新并保持画布打开。

在 DSH「设置 → ComfyUI 画布」填根地址 `http://127.0.0.1:8188`，端口按实际修改。**只用 HTTP MCP 直连的用户只需第 2 步。**

[完整安装与升级说明](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/blob/v2.0.0/docs/INSTALL.zh.md) · [全部下载](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/tag/v2.0.0) · [安全说明](SECURITY.md) · [版本记录](CHANGELOG.md) · [English](README.md)

让助手操作你眼前打开的 ComfyUI 工作流：查看节点和参数、连线、改标题、整理布局、切换标签、运行与批量扫参、保存和取回结果。DSH 里的画布标签与分屏共用一个页面。

## 哪些文件需要下载？

| 使用方式 | 安装内容 | 工具数 |
|---|---|---:|
| 直接填 MCP 地址 | 只装 ComfyUI 节点 ZIP，不需要 DSH 或 Node.js | 34 |
| 在 DSH 对话中分屏操作 | 节点 ZIP ＋ DSH 插件 TGZ | 41 |
| 本地 stdio 客户端 | 节点 ZIP ＋ 解压 TGZ，用 Node.js 运行其中的 stdio 入口，不需要 DSH | 36 |

三种方式选一种，不要重复注册。可选的独立技能 ZIP 用于其他支持技能的助手；DSH 原生插件已经在运行时提供技能，不再自动写入用户技能目录。

## 首次连接

1. 退出 ComfyUI。将 `ComfyUI-DSH-Canvas-2.0.0.zip` 解压到运行实例的 `custom_nodes` 下，旧目录先移出备份。重启并打开画布，强刷页面。它是页面扩展，**无需在工作流里添加新节点**。
2. 检查 `http://127.0.0.1:8188/dsh-bridge/info`，返回 `protocol: 2` 且 `clients` 非空，才能操作画布。
3. HTTP 客户端选择 Streamable HTTP，填写 `http://127.0.0.1:8188/dsh-bridge/mcp`。需要分屏时改用 DSH 插件管理器添加本地 `dsh-comfyui-canvas-control-2.0.0.tgz`，在插件设置中填写根地址 `http://127.0.0.1:8188`。
4. 先调用 `comfyui_clients`。多页时用 `kind`、`activePath`、`tabs` 核实页面并传 `targetClientId`；不要靠重复运行试错。改过节点显示标题请用 `comfyui_save_workflow_snapshot` 保存并重开核对。

HTTP 端不提供本地上传和原生命令透传，产物以 `/view` 相对链接返回。2.0 只支持本机回环，建议配置令牌，不要把 ComfyUI 端口开放到公网。客户端的旧安装命令和 `comfyui_setup_bridge` 不再安装节点。

适配 DSH 0.3.0-rc.2、ComfyUI 0.49.0，覆盖核心配套前端 1.61.21 和独立前端 1.62.2。详见[安装、排错与回退](docs/INSTALL.zh.md)。

MIT 许可，派生自 [dsh-comfyui-canvas](https://cnb.cool/Loxi009/dsh-comfyui-canvas)。见 [LICENSE](LICENSE)、[NOTICE](NOTICE)。
