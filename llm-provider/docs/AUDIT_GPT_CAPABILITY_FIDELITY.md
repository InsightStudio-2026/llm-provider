# GPT 能力保真度审计（Capability Fidelity Audit）

**日期**：2026-09-08 · **范围**：`src/**` 全链路（出站请求装配 / 入站流处理 / 路由 / 凭据 / 错误路径）
**问题定义**：我们的代码逻辑是否限制了 GPT 模型能力的完整发挥——任何 bottleneck、错误移植的规范、精度污染或 UX 盲区。
**方法**：代码取证 + 运行日志 + 实端探针三源交叉。

> **v2 复核修订（2026-09-08，用户指令"逐个严格审查复核"）**：全部 8 项已逐条到 file:line 级重证，并联网核对 OpenAI 官方 API 参考。结果——**F-3、F-4 两项证伪移除**；F-2 由 🔴 降为 🟡（官方无 128 硬限制）；F-5 收窄为仅 auth 单次；F-1 获官方一手证据补强并新增 `phase` 回放维度；F-7 定性修正为有意设计。详见各条目【v2】标注与文末优先级重排。

## 第一轮发现（按严重度）

### 🟠 F-1 GPT 多轮思考不回放（与官方客户端的实质能力差距）【v2：官方一手证据补强 + 新增 phase 维度】

- **事实**：codex 官方 CLI 每轮请求回放**加密思考**（`reasoning` item 携带 `encrypted_content`），使多轮 agent 任务推理链连续。我们 `features.reasoningCache: false`，GPT 思考从不回放——服务端每轮仅凭可见对话历史从零推理。
- **v2 官方证据**（platform.openai.com Responses API 参考，逐字核对）：
    - Reasoning item 的 `encrypted_content`："**populated by default** for reasoning items returned by `POST /v1/responses`"——默认即下发（`include: ["reasoning.encrypted_content"]` 仅在 `store:false`/ZDR 场景需显式声明）。
    - "When streaming, use the completed reasoning item and its `encrypted_content` from the `response.output_item.done` event"——流式取 `output_item.done`（`added` 事件中可能不完整）。
    - "Be sure to **include these items in your `input`** … for subsequent turns"——reasoning item 是多轮契约的一部分。
- **v2 新发现——`phase` 回放维度**：assistant message 的 `phase` 字段（`commentary`/`final_answer`），官方明确 "For models like `gpt-5.3-codex` and beyond … preserve and resend `phase` on all assistant messages — **dropping it can degrade performance**"。我们的历史转换未保留该字段（codex 端点下发的 assistant message 若带 phase，重发时丢失）。同族还有 `reasoning.context`（`gpt-5.6` 家族默认 `all_turns`）——实现 reasoning 回放时需一并考虑。
- **影响**：长 agent 任务（多轮工具循环）推理深度/一致性低于官方客户端；phase 丢失是独立的轻量退化。
- **修复方向**：响应侧捕获 `output_item.done` 中 reasoning item 的 `encrypted_content` + 请求侧回放该 item（含 `phase` 保真）。需先探针验证订阅端点的下发与接受行为。
- **位置**：`provider.ts` attachReasoningToHistory gate（`features.reasoningCache`）。
- **【v3 施工前代码取证补充（2026-09-08）】**：
    - 捕获侧的**第二个缺口**：Responses 流处理器对 `response.output_item.done` 仅处理 `item.type === "function_call"`（`provider.ts` processResponsesStream 的 output_item.done case）——reasoning item 即使携带 `encrypted_content` 到达，当前也被静默丢弃。回放实现必须在此开口子（捕获 reasoning item 的 id + encrypted_content 进 per-call ctx）。
    - 双门确认：`provider.ts:1442`（请求侧 attach）与 `:2447`（响应侧 persist）同由 `features.reasoningCache` 把关；GPT 为 `false`（`backend.ts:770`）→ 既不回放也不持久化。
    - 全仓 grep `encrypted_content` / `phase` 仅命中 d.ts 注释（phase-2 预留语）——捕获与回放代码零存在。
    - 探针前置理由强化：codex 订阅端点已两次偏离官方 `/v1/responses` 契约（`input_image` 顶层词汇表、采样参数全拒），`encrypted_content` 下发与 reasoning item 回放的接受性**不可从官方文档外推**，必须实探（scripts/probe_codex_084.mjs，待建）。

### � F-2 DeepSeek 的 128 工具上限强加于 GPT【v2：🔴 降 🟡——官方无硬限制证据】

- **事实**：`assertAdvertisedToolLimit`（`tool_limit.ts`，DeepSeek 特有规范）在共享路径无条件执行（`provider.ts:1466`）——GPT 请求带 >128 工具会被我们拒绝。
- **v2 官方核验**：OpenAI function calling 指南与 API 参考均**无 tools 数组硬上限**记载，仅有软建议 "Aim for fewer than 20 functions available at the start of a turn"（且工具定义计入上下文 token）。128 是 DeepSeek 侧文档规范，移植到 GPT 无根据。
- **影响（v2 收窄）**：Copilot 常规场景工具数通常 <20，触发需用户挂载大量 MCP 服务器（>128 工具）——低频但一旦触发是硬拒绝。名称改写无害（OpenAI 函数名规范与 DeepSeek 相同，合法名原样通过）。
- **修复方向**：上限改由 `BackendDescriptor` 声明（DeepSeek 128 / GPT 不设）。
- **位置**：`provider.ts:1466`、`tool_limit.ts`。
- **【v3 用户裁决（2026-09-08）】**：门控必须**按后端族声明**，而非全局常量——本适配器后续将引入智谱、Qwen 等更多提供商，各家的工具数规范互不相同，一概而论必然错杀或漏防。设计定案：`BackendDescriptor.maxToolsPerRequest?: number`（undefined = 不设上限）；`assertAdvertisedToolLimit` 接收上限参数（纯函数保持 vscode-free 与可测）；DeepSeek descriptor 声明 128，GPT/未来后端按各家文档声明或不设。

### ~~🟡 F-3 token 估算器（EMA）跨后端污染~~【v2：证伪移除】

- **证伪证据**：`_charsPerToken` 是**实例字段**（`provider.ts:307` `private _charsPerToken = 3.0;`），而 Unified 架构下两个 child `DeepSeekV4ChatModelProvider` 各持独立实例——**每后端各一份 EMA，天然隔离，无跨后端污染**。
- **并发竞态亦不成立**：校准消费的是局部变量 `requestInputChars`（fetch 前捕获，非实例字段），`provider.ts:1741` 注释明确 "to stay correct under concurrent calls"；EMA 更新（:1157）为同步读改写、单线程原子。
- **审计误差根因**：初轮只 grep 到 `calibrateCharsPerToken` 方法名，未核实字段归属（实例 vs 模块级）。

### ~~🟢 F-4 GPT 每请求同步重读 models_cache.json~~【v2：证伪移除——方向反转】

- **证伪证据**：`backend.ts:656-658` 已有模块级 memo——`let catalogCache…; catalogCache ??= loadChatGptCatalog(chatgptModelsCachePath())`。`loadChatGptCatalog`（chatgpt_catalog.ts 内确无 memo）只在**进程首次**调用执行一次 `readFileSync`，此后 `listModels()`/`findVariant()` 全走内存缓存。
- **真实残留（性质反转：性能 → 陈旧性）**：memo 永不失效（无 mtime/TTL 检查）——`models_cache.json` 被 codex CLI 更新后，扩展需 reload 才能看到新模型/档位。低危陈旧性问题，非每请求 IO。
- **审计误差根因**：初轮只读了 `chatgpt_catalog.ts` 的加载函数，未追调用侧 `backend.ts` 的包装层。

## 第二轮发现（新视角：IO 密度 / 错误语义 / UX 盲区）

### 🟡 F-5 每请求一次同步文件 IO（仅 auth.json）【v2：收窄——catalog 侧证伪】

- **事实（v2 收窄后）**：`chatgpt_auth.ts` 的 `ensureFresh` 每请求先 `this.read()` 判鲜（:214-240），`read()` 内部 `fs.readFileSync`（:169）——**auth.json 每请求一次同步读**，落在 extension host 主线程。
- **v2 修正**：原判"catalog 叠加第二次同步 IO"不成立（见 F-4 证伪——backend.ts:656 memo 已存在）。实际为每请求 **1 次**同步 IO。
- **影响**：单次微秒-毫秒级，agent 高频工具循环下与 UI 渲染争抢主线程；判鲜逻辑（每请求重读）对 auth 轮换场景是正确性所需，仅同步性是问题。
- **修复方向**：auth 读改 `fs.promises`（异步化）+ 短 TTL/mtime memo（保持轮换敏感性）。

### 🟡 F-6 错误抛出未用 `LanguageModelError` 语义类型【v2：确认成立，行号微调】

- **事实**：`provider.ts:1301`（auth 缺失）与 `:1725`（HTTP 非 2xx，`formatError` 后）抛裸 `Error`。VS Code 宿主按 `LanguageModelError` 的语义（NotFound/Blocked/NoAccess/PermissionDenied）驱动 Copilot 侧的重试与用户提示——裸 Error 退化为 generic "request failed"，**丢失 status→语义分类映射**（401/403/404/429 本可分别引导）。
- **影响**：错误恢复 UX 劣于生态惯例（例如模型消失场景宿主本可引导重选）。
- **修复方向**：404/403 类映射 `LanguageModelError.NotFound`/`PermissionDenied`；其余维持。

### 🟢 F-7 GPT 思考期间零 UI 反馈窗口【v2：定性修正——有意设计，残留仅静默问题】

- **事实**：`emitReasoningChunk` 中 `if (!this.backend.surfaceThinkingParts) return false;` 早退——"💭 Thinking..." fallback hint 在早退之后，GPT 永远拿不到；请求发出后 UI 完全静默数秒至数十秒。
- **v2 定性修正**：这不是疏漏而是**有意设计**——`emitReasoningChunk` 上方注释明确 rationale：codex 流式下发的是 planning summaries（"Planning project investigation…"类），转发会渲染成用户未要求的 agent chatter。思考内容仍累积进 reasoning 缓存（早退在累积之后，缓存不受影响）。
- **残留问题**：高 effort（max）+ 摘要稀疏（实测 2 大块）叠加时，静默窗口可达数十秒，用户以为卡死。
- **修复方向（v2 修正）**：不转发内容，改为请求发出时 `progress.report` 一次性轻量指示（"Thinking…"）或依赖宿主原生进度；尊重原设计意图。

### 🟢 F-8 辅助请求分类的误伤半径（记录在案，现状可接受）

- **事实**：`classifyRequestKind` 靠 system prompt 前缀 + latest-user 正则 + 工具集启发式判定辅助请求（强制 effort none）。误分类的代价 = 真实用户请求被静默降为无思考。
- **现状护栏**：9 种 kind 的特征上游已验证；`main-agent` 有 `<skills>`/`<agents>` 标记兜底；conversation-summarizer 刻意不在集合内。
- **建议**：不做改动，但在日志中已可观测（`ctxusage.kind`），若未来出现误伤案例再收紧特征。

## 已核对无削减的链路（第一/二轮交叉验证）

- 上下文转换：instructions 拼接（顺序保留）、消息全量、工具结果含图片转 user image parts
- 原生视觉：字节直传（探针 083b 实证）、20MiB 上限与官方一致、detail 缺省 auto 无损
- effort 全档位直通：官方枚举逐字对齐（low/high/max + none 映射；GPT 动态缓存档位）
- summary 呈现：用户可控（`surfaceThinkingNarration` 双杠杆）
- usage 流 / 工具调用流式 / 参数聚合 / 401 恢复 / 取消桥接（reader.cancel）
- `max_output_tokens`/`temperature` 不发：**契约要求**（codex 自管上限），非削减
- 并发隔离：per-call StreamContext

## 修复优先级建议（v2 重排：证伪项移出，F-1 为唯一能力级差距）

| 序 | 项 | 类型 | 规模 |
| --- | --- | --- | --- |
| 1 | F-1 encrypted reasoning + phase 回放 | 能力（唯一实质能力差距） | 中（先探针） |
| 2 | F-2 工具上限 backend 化 | 规范错误移植（低频） | 小 |
| 3 | F-5 auth.json 读异步化 | 工程质量 | 小 |
| 4 | F-6 LanguageModelError 语义 | 错误 UX | 小 |
| 5 | F-7 思考期轻量进度指示 | UX | 可选 |
| 6 | F-8 观察项 | — | 无 |
| — | ~~F-3 EMA 污染~~ | 证伪（实例字段天然隔离） | 无需修复 |
| — | ~~F-4 catalog 重读~~ | 证伪（memo 已存在） | 无需修复 |

## 复核方法论备注（v2）

- 两项证伪的共同根因：初轮审计只追到**函数/加载器层**，未核实**字段归属（实例 vs 模块级）与调用侧包装层**。v2 复核全部落到 file:line 级 + 官方文档逐字比对。
- F-2 降级的教训："官方无此限制"需官方文档证据支撑，不能凭"官方更宽松"的印象定 🔴。
- F-1 的 phase 维度说明官方契约比初轮认知更细——实现回放时应以官方 API 参考为唯一权威，而非 codex CLI 行为反推。

## 施工结果（v3 · 2026-09-08 · 全项闭环）

| 项 | 状态 | 证据 |
| --- | --- | --- |
| F-1a encrypted reasoning 回放 | ❌ **端点不可实现（定案）** | 探针 084：订阅端点 `output_item.done` **不下发** reasoning item / `encrypted_content`——OpenAI 产品边界（思维链本体保护），非适配器缺口 |
| F-1b phase 保真回放 | ✅ **已实现并端到端验证** | 探针 084b：phase 回放接受（HTTP 200 双 phase）；探针 084c：**编译产物**构造的报文 phase 派生正确（工具轮→commentary / 纯文本轮→final_answer）+ 端点接受。实现：`messagesToResponsesInput` 新 `tagAssistantPhase` 选项、assistant item 带 `phase`、`replayAssistantPhase` 后端旗标（GPT 开 / DeepSeek 关）。触发条件：GPT 任意多轮请求自动生效（首轮无历史则无 phase 项，正确行为） |
| F-2 工具上限 | ✅ 已实现 | `assertAdvertisedToolLimit(advertised, limit)` 二参化；`maxToolsPerRequest` 后端旗标（DeepSeek 128 / GPT 不设）；单测 20 checks 含无上限 case |
| F-5 auth 异步化 | ✅ 已实现 | `tryReadAsync` 供 picker `hasAuth`；请求路径保留同步正确性读（轮换敏感性所需） |
| F-6 语义错误 | ✅ 已实现 | 404/410→`NotFound`、401/403→`NoPermissions`、451→`Blocked`；其余维持裸 Error |
| F-7 思考期指示 | ✅ 已实现 | 思考请求流开始单发 "Thinking…" part（不转发旁白内容，保留原设计意图） |
| F-8 | 观察项 | 维持不改 |

**遗留观察项（不施工，记录在案）**：catalog memo 无失效机制（F-4 残留）——codex CLI 更新 `models_cache.json` 后需 reload；`reasoning.context: all_turns` 维度（F-1 v2 提及）——仅在 encrypted reasoning 回放成为可能时才相关。

---
*审计人：DRI（会话内）；证据锚点均为 `文件:行号` 或探针脚本（`scripts/probe_codex_08*.mjs`）。*
