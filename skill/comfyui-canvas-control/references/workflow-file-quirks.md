# 本机工作流文件的三处「类型信息缺失」

真机实测（2026-12-02，`01 ★ 文生视频终稿` 工作流，16 条连线）：

ComfyUI **自己存盘**写出来的工作流 JSON，类型信息是**大面积缺失**的。三个地方都可能拿到 `"?"`：

```jsonc
// ① 连线的类型字段：字面量 "?"，等于没写
"links": [[1, 3, 0, 9, 0, "?"], ...]

// ② 上游节点的输出槽：type 也是 "?"
"outputs": [{"name":"CLIP","type":"?","links":[1],"slot_index":0}]

// ③ 只有下游节点的输入槽还留着真类型
"inputs": [{"name":"clip","type":"CLIP","link":1}, ...]
```

实测统计：该文件 **16 个输出槽的 type 全是 `"?"`**（`? x16`）。

## 这意味着什么

**不能靠 `outputs[].type` 判断数据流类型**，那条路全断。唯一可靠的来源是**下游的 `inputs[].type`**。

正确的回退顺序（`scripts/pick-node.mjs --links` 就是这么做的）：

```
连线自带 type  →  上游 outputs[i].type  →  下游 inputs[i].type  →  "?"
```

走完三级后，上面那个文件的 16 条连线全部还原出真类型：
`CLIP / MODEL / CONDITIONING / NOISE / GUIDER / SAMPLER / SIGMAS / LATENT / IMAGE / AUDIO / VIDEO`。

## 为什么这件事重要

`connect` 时如果类型不匹配，LiteGraph 会静默拒绝或连错。判断两个槽能不能连、判断这条线该接哪，都需要知道类型——而文件里读不到，只能反查。

**推论**：写任何解析工作流文件的脚本（做审计、做重排、做迁移），都不能假设 `outputs[].type` 有值。要按上面三级回退。这条踩过，别重踩。

## 另一个坑：`--type` 的子串匹配会骗人

`--type KSampler` 在一个只有 `KSamplerSelect` 的工作流里，**子串匹配会给回 KSamplerSelect** —— 两者名字像但参数完全不同（前者有 `seed/steps/cfg/sampler_name/scheduler/denoise`，后者只有 `sampler_name`）。照着错误结果去 `set_param` 会改错节点或直接报 key 不存在。

`pick-node.mjs` 的处理：**先精确匹配，没有才退化为子串**，而且退化时打一行 `⚠` 明确告诉你"类型不同，参数也不同"。看到这行警告就要重新确认节点。
