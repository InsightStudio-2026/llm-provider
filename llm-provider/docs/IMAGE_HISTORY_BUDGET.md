# Gemini 通道大图与首包超时（1.5.56 施工文档）

基线提交：`08a76b4`（1.5.55）。体验不佳时 `git revert` 本次提交即可回退。

## 1. 现场结论（2026-11-03 21:12–22:26，window2，`gemini-4-argon-high`）

| 阶段 | 历史中的图片 | 单轮请求体 | `headersMs` |
|---|---|---|---|
| 21:12–21:15（8 轮） | 2 张用户附图，共 0.20 MB | 0.51 MB | 10–33 s |
| 21:15 `view_image(_verify_batch6.png)` 之后（31 轮） | + 1 张 2674×4220，base64 4.55 MB | 5.09 MB | 58–169 s |
| 22:00 `view_image(_verify_batch6_v2.png)` 之后 | + 1 张 2674×4220，base64 4.70 MB | 9.81 MB | 107–134 s，22:08 起连续 > 180 s |

- 22:08 起每次都被本扩展的 `firstByteTimeoutMs = 180000` 掐断，3 次重试后报错。服务端仍在处理，是客户端先断开。
- 文本前缀缓存命中率全程 99%+，慢在每轮重传的图片字节，不是缓存失效。
- VS Code 宿主在**新的用户消息**到来时把旧 `view_image` 结果替换为 `[Image was previously shown to you …]`；同一条用户消息内部的工具循环中，图片原样随每轮重传。
- Antigravity 对照（会话 `e38d6196…`）：同一张 `_verify_batch6_v2.png` 在其 `steps` 库中被降采样为 1632×2576（1.29 MB，原图的 36.8%）；加载后每轮 142–163 s，其客户端没有 180 s 首包上限，所以没有报错。
- `stream_stats` 全程 `partialArgFrames = 0`：门端接受 `streamFunctionCallArguments` 但不生效。本次不改动。

性质判断：这是无状态请求协议（每轮重传完整历史）与「工具循环中查看整页大图」工作流叠加的结果；本扩展自身的缺陷只有两处——180 s 首包上限低于门端真实耗时，以及未对超大图做尺寸规范化。

## 2. 决策

1. **超大 PNG 首次入列即降采样**：长边 > 2576 px 的 PNG 缩到长边 2576 px（与 Antigravity 实测一致），在扩展内用 `node:zlib` 完成，不依赖 IDE。
2. **图片全程保留，不中途省略**：同一工作流内图片一直留在上下文中，直到宿主在下一条用户消息时自行归档。
3. **超时贴近 undici 上限**：`firstByteTimeoutMs` 180000 → 285000，`streamIdleTimeoutMs` 240000 → 285000。

### 2.1 不采用的方案及理由

| 方案 | 不采用的理由 |
|---|---|
| 按轮数省略历史图片（N 轮后替换为文字） | 服务端无状态：省略后像素即不在上下文中，只剩模型写下的文字结论。N 无法预知——看图后读源码、分多次修改的周期可能超过任何固定值，模型会中途失去参照。图片从历史中部被抽走时，其后全部 KV 缓存前缀失效重算。 |
| 新大图顶替旧大图 | 新旧两版核验图常需对照；仍是猜测模型意图。 |
| VS Code 内部命令 `_chat.resizeImage` | 异步、依赖渲染进程；算法把短边压到 768 px（2674×4220 → 768×1212），整页核验图失去可读性。 |
| 自定义 undici `Agent` 放开 300 s 上限 | 传入 `dispatcher` 会使 VS Code proxy-agent 跳过代理（`http.proxySupport=on` 时），用户经 `127.0.0.1:12450` 代理出网，会直接断网。 |
| 按字节预算丢图 | 与模型是否看过无关，可能丢掉当轮待看的图。 |

### 2.2 预期效果

- 单张整页核验图：base64 4.70 MB → 约 1.7 MB；两张同时在历史中：9.8 MB → 约 3.5 MB 请求体。
- 首包 285 s 上限覆盖门端实测的 169 s 正常慢响应；Antigravity 在同等图片下为 142–163 s。
- 小于阈值的图片（单题裁切图 70–150 KB）与 JPEG 不受影响。

## 3. 规则

### 3.1 PNG 降采样

- 适用：PNG，位深 8，颜色类型 0/2/4/6，非隔行。其它（JPEG、GIF、WebP、调色板、16 bit、隔行）原样发送。
- 触发：长边 > 2576 px，且像素数 ≤ 40 M（内存保护）。
- 算法：解析 IHDR/IDAT → 逐行解滤波 → 面积平均缩放（按源行流式累加，峰值内存约为一行累加缓冲 + 输出图）→ 每行选择 None/Sub/Up/Paeth 中绝对值和最小的滤波 → `deflateSync` → 写 IHDR/IDAT/IEND（含 CRC32）。保持原颜色类型；不保留辅助块。
- 输出确定：同一输入逐字节相同的输出。按输入 sha256 记忆（LRU 32 项），同一张图在后续每轮直接复用，只在首次付出 CPU，且请求前缀稳定。
- 任一步失败或结果不比原图小，回退原图。
- 用户附图与工具结果图一视同仁（都经 `convertMessages` 的 inlineData 出口）。

### 3.2 超时

- `subscription.firstByteTimeoutMs` 默认 285000；`subscription.streamIdleTimeoutMs` 默认 285000。说明文字注明须小于 300000。

### 3.3 日志

- `gemini.image_downscaled`：`{ from: "WxH", to: "WxH", bytesIn, bytesOut }`，每张图首次降采样时记录一次（命中记忆不记）。

## 4. 动工面

| 文件 | 改动 |
|---|---|
| `src/gemini/png_downscale.ts`（新增） | `downscalePng(data, maxEdge, log?)`：解析、解滤波、面积平均、滤波选择、编码、CRC32、LRU 记忆；不适用或失败返回 `undefined`。 |
| `src/gemini/convert.ts` | 新增 `encodeImage(data, mimeType, log)`：PNG 尝试降采样后 base64；工具结果图与 `toInlineData` 两处出口改用它。 |
| `src/gemini/ca_provider.ts` | 两个超时默认值改为 285000。 |
| `package.json` | 两个超时默认值与说明；版本 1.5.56。 |
| `test/fixtures/configuration-contract-1.1.1.json` | 同步两个默认值。 |
| `test/gemini/png_downscale.test.ts`（新增） | 合成 RGB/RGBA/灰度 PNG：输出尺寸、长边、像素均值正确；通道数保留；小图/隔行/16 bit/JPEG 原样返回 `undefined`；同输入输出逐字节相同；损坏输入不抛异常。 |
| `test/gemini/convert.test.ts` | 工具结果中的超大 PNG 被缩小后作为 inlineData 发送；小 PNG 原样。 |
| `CHANGELOG.md` / `CHANGELOG.en.md` | 1.5.56 条目。 |

## 5. 验收

- `npm test` 全绿。
- 安装 1.5.56 后，新的 `view_image` 读取 `_verify_batch6_v2.png` 时日志出现一次 `gemini.image_downscaled`（2674×4220 → 1632×2576），`gemini.ca.request` 中该图 `inline:image/png(…)` 约 1.4 MB（本地实测：1.07 MB PNG，首次 1.3 s，命中缓存 2 ms）。
- 同一工作流内不再出现 `First byte timeout after 180000ms`。
