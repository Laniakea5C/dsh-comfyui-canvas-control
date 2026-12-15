# 开发者文档

这是 `dsh-comfyui-canvas-control` 的开发者文档入口。安装步骤见随包手册
[中文安装手册](INSTALL.zh.md)；各客户端的配置路径与
证据等级见 [`client-matrix.md`](client-matrix.md)，本页不复述那两份内容。

## 文档地图

| 文档 | 回答什么 |
|---|---|
| [`PROJECT.md`](PROJECT.md) | 这是什么、给谁用、有哪些功能、版本口径 |
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | 三条接入通道的数据流、模块边界、页面定位规则 |
| [`modules/`](modules/README.md) | 每个模块的职责、参数来源、踩坑与技术变更 |
| [`CHANGELOG.md`](CHANGELOG.md) | 产品变更日志：功能增删改和旧形态归档 |
| [`BUGLOG.md`](BUGLOG.md) | 维护日志：缺陷与技术变更的经过 |
| [`BUGS.md`](BUGS.md) | 缺陷当前状态的速查索引 |

顶层文档只做索引；实现细节留在模块文档，避免两处各写一份然后漂移。

## 阅读建议

- 要加工具或改工具行为：先看 [`modules/03-host-tools.md`](modules/03-host-tools.md)、
  [`modules/04-mcp-stdio.md`](modules/04-mcp-stdio.md) 和
  [`modules/05-node-http.md`](modules/05-node-http.md)，再按改动范围对齐技能文档。
- 要改画布定位或多页面派发：先看 [`modules/02-host-client.md`](modules/02-host-client.md)。
- 要出分发包：看 [`modules/09-packaging.md`](modules/09-packaging.md)。
- 要回答「当初为什么不这么做」：查 [`BUGLOG.md`](BUGLOG.md) 的 TECH 区与各模块的
  「技术变更归档」。

## 维护约定

- 功能变更写 [`CHANGELOG.md`](CHANGELOG.md) 第三节，旧形态写第二节；两者都只增不改。
- 缺陷先写 [`BUGLOG.md`](BUGLOG.md)，再在 [`BUGS.md`](BUGS.md) 维护状态。
- 技术方案替换时改模块正文，并把旧方案留在该模块的「技术变更归档」和
  [`BUGLOG.md`](BUGLOG.md) 的 TECH 区；不要直接删掉旧结论。
- 模块里的相对链接按当前文件解析：`modules/` 下的文档引用本目录顶层文件要写 `../`。
- 改完运行：

```bash
node <dsh-projectdev-docs 技能目录>/scripts/validate_docs.mjs docs
```

前三项（断链、BUG ID 重复、模块回指）必须全为 0。
