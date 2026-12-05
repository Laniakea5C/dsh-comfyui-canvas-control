# 布局配方

实测数字都来自本机 RTX 5080 那台机器的真机验证，不是估的。

---

## 先想清楚要哪一种"整齐"

这是最容易用错工具的地方。三种目标，三套做法：

| 用户说的话 | 真实诉求 | 用哪个 |
|---|---|---|
| 「排一下」「按流程排」 | 图要能读懂，连线别乱 | `comfyui_layout_graph` |
| 「太乱了」「弄整齐」 | 只要不重叠、不压着 | `comfyui_tidy_nodes` |
| 「这两个拉开 200 像素」 | 精确间距 | `comfyui_space_nodes` |
| 「都左对齐」「水平居中」 | 边缘对齐 | `comfyui_align_nodes mode=align` |

**`layout_graph` 与 `tidy` 不是替代关系**，实测差别：

- 人造打乱一张 10 节点图（26 对重叠）→ `tidy` 后重叠 **0**，但**连线会交叉**（它不知道谁连谁）
- 同一张图 → `layout_graph` 后重叠 **0**，连线**不交叉**（按依赖分层）

所以：**"整齐"用 tidy，"好读"用 layout_graph，两者都要就 layout_graph。**

---

## 配方 1：标准出图流（最常用）

目标：加载器在左、采样在中间、解码在右、保存在最右。

```
comfyui_layout_graph({ dir: "LR", gapX: 120, gapY: 60 })
comfyui_inspect_canvas()   ← 确认 overlaps = 0
```

实测一张 10 节点 / 10 连线的图 → **5 层**，bbox 宽 2110，重叠 0。
所有连线都满足「上游 x < 下游 x」，0 条违规。

**默认参数就够用，不要瞎调。** 只有节点特别宽（比如带长提示词框的 CLIPTextEncode）时把 `gapX` 加到 160。

---

## 配方 2：图被改乱了，先恢复整洁

```
comfyui_tidy_nodes({ gap: 60 })
comfyui_inspect_canvas()
```

实测：26 对重叠 → **0**。

**注意**：tidy 之后节点顺序会变（按当前阅读顺序重排），用户的视觉记忆会失效。如果用户刚才手动排过位置，**先问一句**再动。

---

## 配方 3：精确控制间距

用户说「这两列拉开一点」「别挤在一起」：

```
comfyui_space_nodes({ nodeIds: [66, 62], axis: "x", gap: 120 })
```

`gap` 是**边缘到边缘的真实空白**，不是中心距。
实测三节点 `gap=80` → 间隙精确 `[80, 80]`。

负数收紧：`gap: -20` 会让两个节点轻微重叠（有时用户就是想要紧凑）。

**与 `align_nodes mode=distribute` 的对照组**：同样三节点，旧 distribute 给的是 `[145, 15]`——差近 10 倍，因为节点宽度不同而它均分中心点。

---

## 配方 4：对齐一批节点

```
// 左边缘对齐成一条线
comfyui_align_nodes({ nodeIds: [62,66,63], mode: "align", edge: "left" })

// 水平方向等距分布
comfyui_align_nodes({ nodeIds: [a,b,c,d], mode: "distribute", axis: "horizontal" })

// 重排成 3 列网格
comfyui_align_nodes({ nodeIds: [...], mode: "grid", cols: 3, gap: 60 })
```

**`distribute` 在只有 2 个节点时**是个特例：
- 原本不重叠 → 保持原样（不打扰用户手调的位置）
- 原本重叠 → 按 40px 推开

实测：重叠 -195px → +40px。

---

## 配方 5：大工作流分区

节点超过 30 个时，纯靠布局算法不够，要配分组框：

```
1. comfyui_group({ action: "list" })                     ← 看现有组
2. comfyui_group({ action: "add", title: "采样", nodeIds: [...] })
3. comfyui_layout_graph({ dir: "LR" })                   ← 组框自动跟节点重新贴合
```

组框的边距不用自己算——桥接会自动 fit。参考值（实测官方样板反推）：左距 20、标题栏高 60、框宽 = 20 + 节点宽 + 20。

**布局算法会重排被分组的节点，但组框会自动跟着动**，不需要手动改 `bounding`。

---

## 配方 6：只排一部分

用户说「把这块弄整齐」但不想动其他：

```
comfyui_layout_graph({ nodeIds: [62,66,63,67,70], dir: "LR" })
```

传 `nodeIds` 就只排这些。**注意**：只排子集时，分层依据是**子集内部的连线**；跨子集的连线不参与计算，所以可能和外部节点位置不协调。要整体协调就排全部。

---

## 判据：怎么确认真的排好了

**不要看命令回执说 `ok:true` 就宣布完成。** 回执只代表投递成功。

三个机器可读的判据：

1. `comfyui_inspect_canvas().overlaps === 0` —— 没有节点互相压着
2. `overlapsAfter === 0` 且 `overlapsBefore > 0` —— 确实改善了（如果 before 也是 0，说明本来就没问题）
3. `layout_graph` 之后手算一遍「对于每条连线，上游节点的 `pos[0]` < 下游节点的 `pos[0]`」—— 这是"按依赖排"区别于"堆平"的唯一硬证据

第 3 条要自己算，工具不直接给。做法：`comfyui_read_workflow` 拿 `links` 数组（每条形如 `[id, 上游id, 上游槽, 下游id, 下游槽, 类型]`），把每个上游的 `pos[0]` 和下游比。

`inspect_canvas` 里的 `duplicateTitles` 不算错误——多个 `CLIPTextEncode` 都叫「CLIP文本编码」是正常的。

---

## 什么时候**不要**自动布局

- 用户手动排过位置且正在用 → 先问
- 工作流含**子图**（subgraph）→ 外层能排，子图内部坐标独立，不影响
- 正在运行中 → 排布不影响运行（布局只改坐标），但会让用户看不清进度

布局只改 `pos`，不改连线、不改参数，**不会破坏工作流的可运行性**。这是可以放心的。
