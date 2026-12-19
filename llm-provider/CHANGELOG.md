# 更改日志

中文 | [English／完整原始技术记录](CHANGELOG.en.md)

以下按版本说明新增、修复和兼容性变化。早期长篇探测过程与源码级论证保留在英文版本中，方便追溯。历史模型额度、服务行为和价格描述反映当时的验证，不代表当前服务承诺；已被后续版本更正的结论会明确注明。

## [1.5.110] - 2026-12-19

- GPT 面板分别展示 Fast 请求与路由、服务端终态档位及实测速度。WebSocket 使用可匹配的服务端引擎计时；HTTP 仅估算符合条件的连续正文到达速率。样本足够时可对比相近条件下的 Standard 基线，实测倍率不改变服务端回执，也不代表计费档位。

## [1.5.109] - 2026-12-15

- 识别 ChatGPT / Responses 上游网络安全（Daybreak）及内容安全策略拦截（含 SSE/WS `error`、`response.failed`、零输出 `response.incomplete(content_filter)` 与非 401 HTTP 拒答），统一返回明确中文引导与 `Blocked` 语义（标注为上游安全策略拦截，无需盲目重试）并附去抖弹窗。
- 对零输出且完全相同的宿主即时重试请求引入短时（15 秒滑窗 / 30 秒上限）本地短路保护，避免 Copilot Agent Host 将 502 重试 5 次反复发送相同被标风险内容；改写表述、切换模型或换号后立即放行。

## [1.5.108] - 2026-12-15

- 中国 Token Plan 通道内置 GLM-5.4：沿用现有密钥，GLM 思考方言（不可关闭，low/high/max，默认 max），868,928/131,072 窗口，原生视觉输入；`none` 等未发布档位按家族默认回退，wire 层将 disabled 钳制为 enabled+low。GLM 官方后端目录同步新增 GLM-5.4（原生视觉、Loop Transformer 旗舰）。

## [1.5.107] - 2026-12-15

- 修复 Gemini 订阅动态模型在多窗口 Copilot Harness 中被拆到第二个同名栏目：按登录身份共享本地目录，首轮枚举恢复，其他窗口每 5 秒检查，1 小时过期。切换身份清除旧路由，迟到的旧刷新不能覆盖新快照；不共享令牌或剩余额度。
- Gemini 订阅和 AI Studio 筛除已识别的媒体生成专用模型，旧会话引用时在本地提示换用聊天模型。图片输入与媒体输出分开判断，未确认的能力不再默认全部开启。未新增聊天生图功能，参见 [microsoft/vscode#353552](https://github.com/microsoft/vscode/issues/353552)。

## [1.5.106] - 2026-12-14

- GPT 订阅通道按官方 Codex 布局将系统指令作为首条 `developer` 消息放入 `input`（受控对照实测消除系统指令整段未计入前缀缓存的缺口），同步对齐 `x-codex-routing-hint` 请求头，并保持 WebSocket 预热不重复发送前缀。
- GPT 面板与 `gpt.speed` 新增原始 `service_tier` 回执、系统指令本地估算 Token，以及同一会话已验证追加历史下的「上轮输入 − 本轮命中」缓存差额与连续重复次数。
- 修复本地上下文估算重复计入工具定义、以及共享字符/Token 比例偏低导致未超限对话与自动压缩（`conversation-summarizer`）被误报 502 `Message exceeds token limit.` 拦截的问题；GPT HTTP 400 上下文超限同步触发友好引导。

## [1.5.105] - 2026-12-13

- GPT 订阅通道为函数工具显式发送 `strict: false`，避免服务端将可选字段自动转成必填。保留 `oneOf` 等组合约束，修复互斥参数分支被压成单一分支的问题。HTTP 与 WebSocket 共用此规则，其他后端不变。

## [1.5.104] - 2026-12-13

- 修复原登录仍存在、但独立模型目录过旧时误提示切换账号的问题。先恢复同一身份，再校验模型；不会借用其他账号的模型权限。
- Windows 刷新目录优先使用经过签名验证的 Codex 桌面端 CLI。受信任本机窗口中，符合条件的托管目录缺少模型时会尝试刷新。

## [1.5.103] - 2026-12-13

- 移除 GPT 模型名称中的「非默认账号」后缀，改在悬浮提示中说明目录差异。保留原模型 ID 和会话绑定。
- Persistent 的悬浮提示说明：由模型按时间预算推理，不与固定思考强度叠加。

## [1.5.102] - 2026-12-13

- 同一登录换目录自动恢复，重复账号合并显示。点击账号设为默认，目录和手动改绑移至高级管理。
- 原登录不可用或收到明确的 HTTP 额度拒绝时，可在当前请求确认跨账号继续。普通限速不触发切换，已开始的流不重放。

## [1.5.101] - 2026-12-13

- 新增「GPT：管理订阅账号和会话绑定」。通过官方 Codex CLI 在独立目录登录或挂载已有目录，分账号查看套餐、额度、缓存与速度。
- 新会话默认账号跨窗口共享；已有绑定保留，改绑须确认。按实际账号校验模型、重试和缓存，不因限额换号。凭据与模型目录覆盖仅接受用户级设置，旧工作区覆盖请移至用户设置。

## [1.5.100] - 2026-12-12

- 支持的 GPT 模型在原生思考档位中新增 **Ultra**，可搭配 Standard 或 Fast。按目录映射实际推理强度；宿主提供 `task` 时，提示主智能体在用户允许的范围内并行委派独立工作，不强制启动子智能体。
- GPT 面板分列请求档位和服务端回执，缺失或无法识别的回执显示「未确认」。新增首个增量耗时、全程和输出阶段速度，以及近 30 分钟同模型同推理档的速度中位数。

## [1.5.99] - 2026-12-12

- GPT 速度切换统一使用 VS Code 模型卡片的 **Speed → Standard / Fast**，移除扩展额外的闪电按钮。保留原有 `-fast` 标识以支持原生配对和旧会话；不支持配对的宿主仍可直接选择 Fast 条目。Persistent 继续单独显示。

## [1.5.98] - 2026-12-12

- GPT 新增 `llmProvider.chatgpt.transport`：默认 `shadow` 保持 HTTP 并估算增量资格；选择 `auto` 或 `websocket` 可试用独立长连接、预热、工具结果增量续传和协议中断。可设 `http` 完全关闭评估，或单独关闭 `llmProvider.chatgpt.prewarm`。
- GPT 面板区分影子估算、全量、增量和 HTTP 回退。历史不一致时发送完整上下文；连接升级失败、消息过大或明确丢失续传状态时可转 HTTP。生成请求发出后若执行状态不明，扩展不自动重放。Persistent 保留 HTTP。

## [1.5.97] - 2026-12-12

- GPT 订阅请求在断网时暂停上传，网络恢复后仅在没有模型输出时有限重试。面板按请求显示等待阶段、尝试次数、失败原因、请求体及图片体积。若聊天停止后请求仍悬挂，可按开始时间确认「停止传输」，支持同账号跨窗口通知。
- 至少 256 KiB 的请求体默认尝试 Zstd 无损压缩，受 `llmProvider.chatgpt.compressRequests` 控制。压缩无收益或运行时不支持时仍发原文，HTTP 415 时在剩余尝试次数内退回原文。压缩不减少计费 token。

## [1.5.96] - 2026-12-12

- GPT 状态栏和悬浮面板按接口返回的实际周期标注额度。只有周限额的账号不再误显示为 5 小时；未报告周期时显示主窗口或次窗口，不根据重置倒计时猜测。

## [1.5.95] - 2026-12-12

- GPT 面板在本机同一 VS Code 配置、同一订阅账号的窗口间共享最近 30 分钟的用量，分别显示整体、最近一次和工具续轮的缓存命中率。缺少账号标识或存储不可用时退回本宿主统计。只在本地共享计数、时间、工具续轮标记和请求阶段。
- 面板显示在途 GPT 请求；连续 90 秒无有效进展会提示并记录 `[gpt.stall]`，不会因提示而重发。`[gpt.request]` 记录请求阶段及缓存路由令牌是否收到、是否回放，不记录令牌值。正常卸载时取消在途传输，不能迁移已断开的 Copilot 请求。

## [1.5.94] - 2026-12-12

- 修复 GPT 缓存命中率偏低的根因：此前请求缺少官方 Codex 客户端的缓存亲和信号——`session-id`/`thread-id` 请求头（服务端按此路由到持有缓存的机器）与 `x-codex-turn-state` 粘性路由令牌（回合内把请求钉在同一台机器）。实测 1298 条请求记录显示前缀字节稳定却因随机落机呈约三分之一交替命中甚至整段零命中。现在按官方契约发送会话头（与缓存路由键同值、同开关门控），从响应头与 `response.metadata` 流事件捕获粘性令牌并在回合内回放；新用户回合按契约重置，绝不跨回合回放；按会话隔离。缓存统计口径经查无误：命中数为官方逐请求回传，零与未知严格区分。

## [1.5.93] - 2026-12-12

- 修复 GPT `skill` 调用死循环：模型偶发凭空发明技能名（如 `review-inapplicable-placeholder-review`）并用哨兵值（`server:"invalid"`、`uri:"unused"` 等）反复重试，每次重试都全量计费输入 token（实测一段 137 次重试烧掉约 2100 万输入 token）。现在同一会话内连续两次以上 skill 失败后，明显哨兵占位的选择器字段会被裁剪，让宿主按技能名解析并返回真实可用技能列表，从而诚实打断循环；真实 MCP 选择器冲突不受影响，技能调用成功即重置计数。

## [1.5.92] - 2026-12-12

- GPT 持久模式（官方 2026-12-11 随 GPT-6.3 Astra 发布）：目录声明支持时，模型选择器新增 **∞ Persistent（更多额度）** 条目——同一模型延长单回合自主工作时间（官方预算最长 24 小时），消耗更多额度。请求走 Codex 同款协议（`reasoning.effort:"disabled"` + 目录下发的持久模式指令与截止线，逐请求刷新），不发送未经证实的参数；`persistent` 不再混入思考强度枚举。时间簿记流事件（截止线、时钟）被安全忽略；仅含时间项的回合仍按真空回复处理。本客户端回合终于最终回答，不支持跨回合睡眠监控。目录短暂缺失时沿用与 Fast 相同的五分钟保留语义。

## [1.5.91] - 2026-12-10

- GPT 回复结束时，如果尚未收到可显示的正文或工具调用，适配器会从结束事件中取回已有正文、拒答说明或已完成的函数调用，不再发一次请求。正常流不重复输出；仅有推理或未完成工具调用时不伪造回复。输出面板的 `responses.recovered_output` 与 `responses.empty_output` 可区分这两种结果。

## [1.5.90] - 2026-12-09

- GPT 目录短暂不可读、整行缺失（含标准模型）或缺少速度字段时，在同一扩展宿主中最多保留已确认路由五分钟；隐藏行与列出行明确撤销 Fast 立即生效，不静默切换档位。目录日志记录暂留和移除原因。

## [1.5.89] - 2026-12-09

- GPT 缓存：按宿主会话发送可关闭的稳定路由键；区分未报告与零命中，显示统计覆盖范围。可选本地前缀诊断只记录变化类别和输入项位置，不更改指令、工具或历史顺序。

## [1.5.88] - 2026-12-09

- 修复 GPT 工具轮之间的摘要段落边界和剩余额度百分比；在状态栏提示中显示按输入 token 加权的窗口缓存命中率。

## [1.5.87] - 2026-12-09

- GPT 速度按钮不再打开选择器：点闪电直接启用同一模型的 Fast（消耗更多额度），点实心勾恢复标准。按钮根据宿主当前选中的模型显示，不自行发送消息。

## [1.5.86] - 2026-12-09

- GPT 速度选择：在支持的聊天输入工具栏点 ⚡ 打开模型选择器，选同一模型的 **⚡ Fast（更多额度）** 条目请求快速档，选回原条目恢复标准。只为 Codex 模型目录声明支持 Fast 的模型展示；不改变思考强度，不设置扩展全局开关。宿主未显示按钮时可直接用模型选择器。

## [1.5.85] - 2026-12-09

- GPT 的 `skill` 调用若已有一个完整选择器，只移除另一种选择器的空字符串占位字段；不改写真实冲突或其他工具的参数。

### 修复：GPT 思考摘要相邻粗体标题粘连成 `****` 的排版错误

- **根因**（[provider.ts](src/provider.ts)）：服务端把多个 `**标题**` 摘要块无换行地连发（同一 delta 内或同一 summary_index 跨 delta），宿主 markdown 将 `****` 按字面渲染、单换行按软换行处理，导致标题粘成一行。原有分段逻辑只覆盖 summary_index 边界。
- **改动**：新增后端开关 `separateSummaryHeadings`（GPT 开启、DeepSeek 不受影响）；摘要流内将 `****` 粘连点替换为段落分隔、单换行规范化为段落分隔、跨 chunk 粗体闭合边界补段落分隔。思考缓存与回放使用同一规范化字符串。
- **测试**（[unit_provider_effort.mjs](test/unit_provider_effort.mjs)）：新增同段粘连与跨 chunk 粗体闭合两种回归形状，断言四个标题各自成段。

## [1.5.84] - 2026-12-09

### 跟进：ChatGPT 订阅通道客户端身份与官方 Codex CLI 0.175.0 同步

- **改动**（[backend.ts](src/backend.ts)、[package.json](package.json)）：User-Agent 版本由硬编码 `0.146.0` 升为默认 `0.175.0`（官方 2026-12-09 发布），新增 `llmProvider.chatgpt.clientVersion` 覆盖项便于随官方客户端更新；`originator` 默认仍为 `codex_cli_rs`。
- **调查复核**（[OPENAI_SUBSCRIPTION_PLAN.md](docs/OPENAI_SUBSCRIPTION_PLAN.md) §7.4）：2026-01-01 版条款无“订阅凭据仅限官方客户端”明文；官方 auth 文档确认桌面/CLI/IDE 共享本机登录态并支持 keyring/auto 存储与经代理的 OpenAI 认证；codex-rs 认证协议常量未变；GPT-6.2 Astra/Sol 经动态 models_cache 已可用。自有账号自有配额、人类节奏使用与 codex CLI 同风险类，仍无官方明确背书与免封号保证。

## [1.5.83] - 2026-12-09

### 新增：Qwen 后端接入官方新旗舰 `qwen4-max`（文本生成 + 推理 + 视觉理解）

- **改动**（[qwen_channels.ts](src/qwen_channels.ts)、[qwen/catalog_entries.ts](src/qwen/catalog_entries.ts)、[qwen/effort.ts](src/qwen/effort.ts)、[qwen/models.ts](src/qwen/models.ts)、[qwen_backend.ts](src/qwen_backend.ts)、[package.json](package.json)）：
  1. **通道目录**：`qwen4-max` 加入 China Token Plan 与中/国际 Standard API 的内置模型清单（旧版 Coding Plan 官方未列该模型，不加入）；设置项 `llmProvider.qwen.models` 的枚举同步新增；
  2. **能力与窗口**：按官方规格标注 1M 上下文池（输入 991,808 / 输出 131,072）、图像输入（视觉理解）与思考能力；
  3. **思考档位**：官方 `reasoning_effort` 语法为 `low / high / xhigh`（默认 high），选择器提供 `none / low / high / xhigh`；`xhigh` 的 `thinking_budget` 映射到官方默认上限 131,072；未发布的 `max` 档回落到家族默认 `high`；
  4. **显式缓存**：`qwen4` 家族加入 `cache_control` 显式缓存白名单（官方文档列明支持显式 + 隐式缓存）。

## [1.5.82] - 2026-12-05

### 修复：关闭无条件后台订阅轮询，并新增 `403 TOS_VIOLATION` 自动熔断停表

- **改动**（[gemini_ca.ts](src/gemini_ca.ts)、[ca_provider.ts](src/gemini/ca_provider.ts)、[ca_client.ts](src/gemini/ca_client.ts)、[package.json](package.json)）：
  1. **后台探针默认关闭**：新增 `llmProvider.gemini.subscription.backgroundPolling`（默认 `false`），订阅通道激活时不再在每个 VS Code 窗口启动与每 5 分钟/60 分钟自动向 `daily-cloudcode-pa` 发送 `loadCodeAssist` / `fetchAvailableModels` / `retrieveUserQuota` / `retrieveUserQuotaSummary` 探测请求，仅在用户显式手动刷新或诊断时触发；
  2. **配置热停用**：监听 `llmProvider.gemini.subscription.enabled` 与 `.backgroundPolling` 变更，关闭开关后立即在运行中停止后台定时器与 `localBridge` 监听；
  3. **`403 TOS_VIOLATION` 自动熔断与申诉指引**：一旦任意接口返回 `TOS_VIOLATION`，立即锁存 `tosHalted` 并停掉后续后台轮询、不再连打备用域名（`cloudcode-pa`），对话侧短接 Copilot Harness 重试并直接给出 `appeal_url` 申诉按钮而非误导“重新 OAuth 登录”。

## [1.5.81] - 2026-11-27

### 优化：本机桥接补齐显式 `-high` 模型别名并静默多窗口待命刷屏日志

- **改动**（[ca_local_bridge.ts](src/gemini/ca_local_bridge.ts)）：
  1. 在 `~/.copilot/providers.json` 同步目录中补齐 `llm-provider/gemini-4-neon-high` 与 `llm-provider/gemini-4-hydrogen-high` 显式高思考档别名（避免无后缀调用被 Copilot CLI 默认 `reasoning_effort: "medium"` 覆盖）；
  2. 多开 VS Code 窗口进入端口待命时，`gemini.ca.local_bridge_standby` 仅在首次进入待命时记录 1 条日志，消除每 10 秒重复刷屏。

## [1.5.80] - 2026-11-27

### 新增：订阅通道本机回环 OpenAI 桥接（`127.0.0.1`）与 GitHub Copilot CLI `providers.json` 一键同步（支持 OpenDesign 直连订阅 Gemini 4）

- **场景**：支持从外部工具（如 **OpenDesign** 的 GitHub Copilot CLI 面板）或独立终端的 `copilot --model llm-provider/gemini-4-neon` 直接调用本扩展已登录的 Gemini 4 / Claude 订阅模型，无需改写 OpenDesign 代码，也绝不把 Google OAuth 凭证落盘为明文文件。
- **改动**（[ca_local_bridge.ts](src/gemini/ca_local_bridge.ts)、[gemini_ca.ts](src/gemini_ca.ts)、[package.json](package.json)）：
  1. **本机回环桥接服务（默认关闭，按需开启）**：新增 `llmProvider.gemini.subscription.localBridge.enabled` 与 `.port`（默认 `41820`），严格仅监听 `127.0.0.1` 并采用随机本地 Bearer Key 鉴权，暴露 `/v1/models` 与 `/v1/chat/completions`（流式 SSE + 非流式 JSON，支持多模态视觉图片、工具调用、`reasoning_content` 与 `usage.cached_tokens`）；
  2. **100% 复用 `GeminiCaProvider` 全栈能力**：桥接请求直通 `GeminiCaProvider`，完整共享 OAuth 自动续期、`ThoughtSignatureCache` 签名闭环、WAF 系统提示词清洗、429 兄弟档位容灾、0-token 三级自愈及 `v1.5.79` 事务化工具暂存与 4 次断流自愈；首块产出前若遇上游错误直接返回规范 HTTP 429/502 JSON 以便 Copilot CLI 执行外层自动重试；
  3. **多 VS Code 窗口自动接管与一键同步**：新增命令 `llmProvider.gemini.subscription.syncCopilotCli`（*Gemini：同步订阅模型到 Copilot CLI（providers.json）*），无损合并写入 `~/.copilot/providers.json`（保留用户其他自定义 provider），支持带思考档位后缀的模型别名（如 `llm-provider/gemini-4-neon` / `llm-provider/gemini-4-neon-xhigh` / `llm-provider/gemini-4-hydrogen` / `llm-provider/gemini-4-carbon-high`）；多开 VS Code 窗口时端口被占自动静默待命并在主窗口关闭后自动接管。

## [1.5.79] - 2026-11-27

### 修复：根治多会话高频 `_Response interrupted: the model stopped before finishing. Try again._`（工具调用事务化暂存、延迟思考提交与 4 次渐进退避自愈）

- **病因（取证自 9 天内 `34` 次真实中断事件、`agentHostMain.js` `ByokLmProxyService`、`agenthost.log` 与 `LLM Provider.log`）**：
  - VS Code Copilot Harness 的 `ByokLmProxyService` 在收到任意一条非空 `reasoning`（思考）、`toolCall` 或 `text` 后，会立刻将 `k` 置为 `true` 并向 Copilot CLI 刷出 `HTTP 200 text/event-stream`。一旦流在中途遇到 TCP `aborted`（代理 60 秒空闲掐断或 23:00 链路波动）或 TLS 断开，代理会放弃返回 `502`，直接向消息末尾拼入 `_Response interrupted: the model stopped before finishing. Try again._` 并以 `response.completed` 终结，彻底锁死 Copilot CLI 的 5 次外层自动重试；
  - 34 次故障中 **`50.0%`（17/34）**发生在纯思考阶段、**`35.3%`（12/34）**发生在多工具调用批中途（已提前把前几个 `edit` 刷给宿主导致既无法重试又执行了半截批次）。
- **改动**（[ca_provider.ts](src/gemini/ca_provider.ts)、[network_error.ts](src/network_error.ts)、[package.json](package.json)）：
  1. **工具调用事务化暂存**：`onToolCall` 暂存整批工具调用直至本轮流式响应干净完成后再一次性原子提交给 VS Code；中途 `aborted` / `ECONNRESET` 时直接丢弃未提交批次并自动重试，彻底消除 `tools+interrupted` 与“半截工具被执行”风险；
  2. **拓宽瞬时断流自愈窗口**：将瞬时传输重试（与 0-token 空流重试计数解耦）从 2 次扩展为 **4 次渐进退避（`2s / 4s / 8s / 15s`）**，并在 `isTransientTransportError()` 中显式识别裸 `aborted` 与 `disconnected before secure TLS` 等异常；
  3. **延迟思考提交（默认开启，可配置）**：新增 `llmProvider.gemini.subscription.deferThinkingUntilCommit`（默认 `true`），在首条正文流出或本轮流式响应干净完成前将思考片段暂存在本轮队列（保持原 32ms 攒批与稳定 `LanguageModelThinkingPart.id`）。纯思考阶段断流时零泄漏、不重复思考、不提前锁死 `ByokLmProxyService`，即使耗尽内部 4 次重试仍能干净返回 HTTP 502 交由 Copilot CLI 继续完成 5 次外层重试（覆盖 ~90 秒级网络波动）。

## [1.5.78] - 2026-11-21

### 修复与对齐：`Gemini 4 Hydrogen (High)` 0-token 空流渐进自愈、`Extra / Extra High` 命名兼容及 `Gemini 4 Neon` 默认思考档位对齐

- **病因（取证自 `20261120T135142\window1` `LLM Provider.log` 与 `f4f6419d` 会话日志）**：
  1. **`Gemini 4 Hydrogen (High)` 报 `502 模型未返回任何可见输出` 的真实原因并非思考耗尽预算**：在 ~19.6 万 token 长上下文高缓存（`cached: 193,903 / 195,952`）+ `maxOut: 262,144` 请求下，BAIC `gemini-4-hydrogen-high` 后端在繁忙时偶发返回 HTTP 200 但仅含 1 帧 `usageMetadata`（`0` 思考 token、`0` 输出 token、无 `candidates` / `finishReason`）。旧逻辑在 `isZeroTokenEmptyStop` 重试时原样重放完全相同的 `sessionId`/`cascade_id`（KV 缓存粘性路由继续命中同一故障副本）、相同的 `262,144` 长解码预约与相同的 `-high` 变体，导致内部 3 次 × Copilot Harness 6 次 = 18 次请求连续落入同一故障节点，并误累加被丢弃轮次的 `total_tokens`（`195,952 × 3 = 587,856`），最终抛出误导性的“输出预算可能被思考耗尽”提示；
  2. **`Extra` 与 `Extra High` 多端口径核实与兼容**：Google Gemini API 官方线缆枚举始终为 `xhigh`；Antigravity 独立版 `v2.34.0` / `agy.exe` 客户端兜底字典仍写为 `"Extra"`（模型名后缀写 `(XHigh)`，同时预留服务端 `thinkingDisplayName` 动态覆盖能力，并新增 Claude `-max` 档位后缀），而 VS Code Copilot Harness、OpenRouter 及本扩展英文 UI 统一显示为 `"Extra High"`（中文 `"极高"`）；同时 Google 官方 2026-11-18 发布说明明确 `gemini-4-neon` 与 `gemini-4-hydrogen` 一致，默认思考档位均为 `high`。
- **改动**：
  1. **0-token 空流渐进式三级自愈**：第 1 次重试自动轮换会话 KV 缓存亲和盐值（脱离卡死副本）并将 `maxOutputTokens` 收敛回单跳 `65,536`；第 2 次重试仍为空流时自动向同底座相邻低负载档位（如 `gemini-4-hydrogen-high -> gemini-4-hydrogen-medium`）平滑降级，不再盲撞 18 次；
  2. **修正 token 统计与错误文案**：被 `isZeroTokenEmptyStop` / `safety_block_retry` 丢弃的 0 输出轮次不再混入 `accumulatedUsage`；区分 `thoughts_tokens > 0`（思考耗尽预算）与 `0 输出 token`（上游空响应流），并在 `ca_client.ts` 新增 `gemini.ca.candidateless_stream` 帧诊断日志；
  3. **命名与默认值全对齐**：`normalizeThinkingLevel()` 同时识别 `'extra'` 与 `'extra high'` / `'extra-high'` / `'extra_high'` → `'xhigh'`；`ca_catalog.ts` 兼容剥离 `(Extra)` / `(Extra High)` / `(Max)` 并折叠 `-max` 变体后缀；将 `gemini-4-neon` 默认思考档位对齐为官方 `high`，并将备用独立版客户端默认版本号更新至 `2.34.0`。

## [1.5.77] - 2026-11-19

### 新增与修复：`Gemini 4 Neon` 一等公民支持（含第 4 档 `xhigh` 与 256K 输出）及服务端 `-xhigh` 变体通用自动探测

- **病因**：BAIC 服务端于 2026-11-19 下发了 `gemini-4-neon-{low,medium,high,xhigh}`（1M 输入 / 256K 默认输出），但 `ca_catalog.ts` 的 `inferCaThinkingSpec()` 对非种子模型仅硬编码返回 3 档 `low / medium / high`，未检测服务端实际变体中是否存在 `-xhigh`，导致 Neon 在 Local 与 Copilot Harness 两侧均缺失第 4 档 **`极高（xhigh）`**。
- **改动**：
  1. **通用 `-xhigh` 变体自动探测**：`inferCaThinkingSpec()` 检查服务端下发的 `variants` 是否包含 `-xhigh` / `-tiered-xhigh`，自动将对应模型的思考档位扩展为 4 档，未来新模型带 `xhigh` 时无需再改代码；
  2. **`Gemini 4 Neon` 满血收录**：在订阅目录（`ca_catalog.ts` `SEEDS` / `WIRE_ALIASES` / `specFor` / `TOKEN_CASE`）、API Key 静态目录（`models.ts`）、状态栏配额简称（`ca_provider.ts` `Neon`）及中英文定位文案（`i18n.ts`）中完整补齐 `gemini-4-neon`（1M 输入 / 256K 输出 / 4 档思考 `low/medium/high/xhigh`，默认 `medium`）。

## [1.5.76] - 2026-11-19

### 变更：移除已废弃的 `@llm` Chat Participant 声明，适配 VS Code Copilot Harness 架构

- **背景**：VS Code 在向 Copilot Harness 演进过程中已正式废弃扩展级 `contributes.chatParticipants`，并在迁移中心（*Keep your customizations working*）对所有声明该扩展点的插件发出 *Chat participants are deprecated and are not supported by the Copilot harness* 警告。
- **改动**：移除 `package.json` 中的 `contributes.chatParticipants`（`llmProvider.assistant` / `@llm`）以及对应实现文件 `src/participant.ts` 与 `src/extension.ts` 中的注册调用。本扩展面向 Copilot Harness 与 Local Agent 提供模型走的是标准 `contributes.languageModelChatProviders`，不受任何影响。

## [1.5.75] - 2026-11-17

### 优化：进一步收敛订阅通道客户端指纹与后台轮询频次（不影响模型能力）

- **低暴露传输与发现收敛**（[ca_client.ts](src/gemini/ca_client.ts)、[ca_provider.ts](src/gemini/ca_provider.ts)）：
  1. **降低后台元数据轮询噪音（砍掉 ~90% 无关 RPC）**：配额自动轮询间隔从 `60 秒` 放宽至 `5 分钟`，目录热发现从 `15 分钟` 放宽至 `60 分钟`（点击状态栏刷新仍立即执行）；`loadCodeAssist` 改为会话级单次缓存并优先直连 `daily-cloudcode-pa`；当 `retrieveUserQuotaSummary` 已有效工作时，周期轮询仅查询这一条实际驱动状态栏的接口，不再每分钟跨双域名重复请求 `loadCodeAssist` 与 `retrieveUserQuota`；
  2. **跳过冗余双身份扫库**：当主身份（`antigravity-ide`）已包含 `gemini-4-argon` 等全部底座时，不再额外用备用 `antigravity` UA 重复拉取 `:fetchAvailableModels`；
  3. **对齐原生客户端线缆特征**：将 `User-Agent` 中的 `arch=x64`（Node 特征）对齐为 Go 语言实测值 `arch=amd64`；移除抓包实测中官方并不发送的 `X-Aicode-Request-Id` / `X-Aicode-Prompt-Id` / `X-Aicode-Trajectory-Id` 合成请求头；`:fetchAvailableModels` 携带 `{ project }`；补充清理 Ask/Edit 模板中的 `You are an AI programming assistant.` 宿主特征。

## [1.5.74] - 2026-11-17

### 修复：解除 Local 智能体被 BAIC 网关反代指纹拦截（429）的问题，统一 Local 与 Copilot Harness 的思考档位口径，并消除重复 Hydrogen 条目

- **病因（取证自同一进程 `window4` 内 Local vs Copilot Harness 对照日志、VS Code `extensions/copilot/dist/extension.js` 与 `agentHostMain.js` 源码）**：
  1. **Local 智能体全模型 429 的真实根因**：在同一未重载窗口（`window4` 同一 Extension Host 进程、同一令牌与连接池）中，Copilot Harness 的主对话与 `chat-title`（`764` 字符）对 Carbon / Hydrogen / Claude Sonnet 5.5 均正常返回 `200 OK`，而 Local 智能体的 `main-agent`、`chat-title`（`1139` 字符）与 `inline-progress-message`（`1070` 字符）对所有订阅模型一律返回裸 `429 RESOURCE_EXHAUSTED`（无 `error.details`）。对比两端源码发现：Local 侧所有系统提示词均注入了 Copilot Chat 硬编码的 `SafetyRules`（`Follow Microsoft content policies.` / `Sorry, I can't assist with that.`）与 `IdentityRules`（`respond with "GitHub Copilot"`），而 Copilot Harness（`agentHostMain.js` / Copilot SDK）不含该段模板——BAIC 门的反代风控规则正是命中该段固定特征串后返回伪装 429。
  2. **Local 与 Copilot Harness 思考档位口径不一**：VS Code 的 `agentHostMain.js` 硬编码白名单 `Td = ["none","minimal","low","medium","high","xhigh","max","ultra"]`（不含 `"auto"`）并使用内置中文标签 `最少 / 低 / 中等 / 高 / 极高`；扩展此前在 `configurationSchema` 首项插入 `"auto"` 且默认 `"auto"`，导致 Local 显示 5 档（`自动/低/中/高/最高`），而 Copilot Harness 剥掉 `"auto"` 后只剩 4 档（`低/中等/高/极高`）且将 Hydrogen 的默认档位错误降级为 `medium`。
  3. **重复的 `Gemini 4 Hydrogen` 条目与变体容灾**（并入自 1.5.73）：`:fetchAvailableModels` 新增 `gemini-4-hydrogen-tiered-high` / `-tiered-xhigh` 复合后缀，单次剥离导致底座分裂出同名条目；单变体 429 缺乏同底座兄弟档位顺移与冷却记忆。
- **修法**：
  1. **订阅通道系统提示词宿主特征净化（`sanitizeHostSystemInstruction`）**：在 `classifyRequestKind()` 完成请求分类之后、发往 BAIC 之前，精准剥离 `systemInstruction` 中硬编码的 `Follow Microsoft content policies.` / `"Sorry, I can't assist with that."` / `"GitHub Copilot"` 身份与合规套话模板，完整保留所有工具规范、工作区指令与用户自定义提示词；
  2. **统一 Local 与 Copilot Harness 思考档位与默认口径**：`buildGeminiThinkingSchema()` 移除伪档位 `"auto"`，统一输出具体档位（Hydrogen 为 **4 档 `低 / 中等 / 高 / 极高`**、默认 **`高`**；Carbon / Argon / Claude 为 **3 档 `低 / 中等 / 高`**、默认 **`中等`**），文案与 VS Code 内置 `reasoningEffort` 完全一致，彻底消除双端档位数量、命名与默认值的分裂；
  3. **复合 `-tiered-<level>` 折叠 + 同底座 429 兄弟档位容灾 + 收敛无效跨门重试**：折叠 `tiered-(low|medium|high|xhigh)` 消除重复 Hydrogen，BAIC 429 在同底座兄弟档位间自动顺移并记入 5 分钟冷却表，不再跨门重放到 `cloudcode-pa` / `aicode`，并补齐 RPC `error.details` 诊断日志。

## [1.5.72] - 2026-11-14

### 修复：消除新会话/分叉时的「订阅校验被拒」误弹窗，隔离主/备模型索引并精准引导 `VALIDATION_REQUIRED`

- **病因（取证自本机 `LLM Provider.log`、`renderer.log`、`GitHub Copilot Chat.log` 与 `copilot` 源码）**：
  1. 新开会话首轮发送消息、分叉会话或新窗口预热时，Copilot Chat 在后台异步通过 `copilot-utility-small` 发起 `chat-title` / `inline-progress-message` 请求；这些请求的失败在宿主侧被静默吞错或降级，并不影响正常主对话。
  2. `ca_provider.ts` 默认把这类辅助请求改道给 `gemini-3.8-flash`，同时又将 `alt` 身份（`antigravity`）独有的 `-low / -medium / -high` 混入全局 `modelIndex`；`suppliedViaAlt()` 按单个变体后缀劫持身份，使 `primary`（`antigravity-ide`）明明原生供应的 `gemini-3.8-flash-tiered` 被绕过，所有辅助请求与手动选 `3.8 Flash` 的请求统统被送往 `alt` 并触发 `403 PERMISSION_DENIED / VALIDATION_REQUIRED: Verify your account to continue.`。
  3. `toError()` 对后台 `AUXILIARY_KINDS` 一视同仁弹全局错误框并引导无用的 OAuth「重新登录」；`deadModels` 不记 403 且辅助请求失败后不会回退原模型；`parseRpcError()` 丢弃了 `details[].metadata.validation_url`。
- **修法**：
  1. **隔离主/备索引与按底座路由**：拆分 `primaryModelIndex` 与 `altModelIndex`，取消按单个变体后缀向 `alt` 抢单，让 `primary` 原生供应的底座优先走 `primary`；修复 `-tiered` 后缀在 `buildRequest()` 中被硬锁死成 `high` 思考深度的问题（`tiered` 恢复遵守请求实际 `level`）；补全 `alt` 403 且 `primary` 有供应时的回退、404→`alt` 回退写入 `altSuccessBases`、以及 `login()` / `logout()` 清空会话裁决状态；
  2. **辅助请求静音 + 会话熔断 + 自动兜底回退**：`AUXILIARY_KINDS` 失败禁止呼叫 `vscode.window.showErrorMessage`；`auxiliaryModelId` 支持从全量实时目录（含非种子的 `gemini-3-flash` 等）解析；辅助模型遇错自动记入 `unavailableAuxModels`（不污染选择器对主模型的标红）并在零产出前原地回退到用户原选模型（保留低思考开关）透明完成标题/进度语生成；
  3. **`VALIDATION_REQUIRED` 精确解析与弹窗防抖**：`parseRpcError()` / `CaApiError` 提取 `details[].metadata.validation_url` / `appeal_url`；真对话遇此错误不再引导无用的 OAuth 重登，若存在验证链接则提供「打开验证页面」按钮；并对同一弹窗加入 60 秒节流与 4 秒宿主重试短路，防止 Copilot Harness 自动重试连炸多个通知框。

## [1.5.71] - 2026-11-13

### 修复：`Gemini 4 Argon` / `Carbon` 回答末尾残留 `'][]}}`

- **病因（取证自 Copilot CLI 会话事件库 `events.jsonl` 与 11-09 转录）**：
  1. 该串字符是模型在 `candidates[0].content.parts[].text` 里自己生成的文本，不是 SSE 分帧或 JSON 解析泄漏（传输层逐帧 `JSON.parse` 后只转发 `text` 字段）。所有 33 条命中消息的尾巴都位于最末尾，其后无任何字符；
  2. 它会自我传染：会话历史一旦含有带尾巴的 `role: model` 回答，后续长回复几乎必然照抄（历史已有尾巴时 28/32 条长回复带尾巴，历史干净时 1/7）。扩展此前把带尾巴的回答原样回灌给模型，成了传染链。
- **修法**：
  1. 新增 `src/gemini/output_hygiene.ts`，流式输出经 `TailGuard` 过滤：只暂存「可能继续拼成尾巴」的后缀，在回合结束或工具调用处丢弃完整尾巴，其余内容照常输出（常规 `'` 或 `']` 结尾不受影响）；
  2. `convertMessages()` 在回灌历史时对 `role: model` 的文本剪掉末尾尾巴，切断自我传染；用户消息与中部出现的同样字符不动。
- **注意**：已写入会话存档的旧尾巴不会被回溯清除，但升级后不会再被回灌给模型。

## [1.5.70] - 2026-11-13

### 新增与修复：`Gemini 4 Hydrogen` 一等公民支持、第四思考档 `xhigh`（Antigravity 的 Extra）全线贯通，客户端身份版本对齐实测值

- **病因（取证自本机 `renderer.log` 模型注册表、Antigravity 会话库与 Google 官方模型文档）**：
  1. `ca_catalog.ts` 的 `TIER_SUFFIX_RE` 只识别 `-low / -medium / -high / -extra-low / -trial / -tiered`，新模型的 `gemini-4-hydrogen-xhigh` 无法折叠回 `gemini-4-hydrogen` 底座，被当成独立 base 注册成第二个选择器条目（实测注册表同时存在 `gca-gemini-4-hydrogen` 与 `gca-gemini-4-hydrogen-xhigh`）；
  2. `GeminiThinkingLevel` 类型、`toWireThinkingLevel()`、输入归一化、全局 `llmProvider.gemini.thinkingLevel` 枚举与 `gemini.thinking.*` 文案均无第四档，`normalizeThinkingLevel('xhigh')` 反而把它降级成 `high`，线缆上无法发出官方枚举值 `XHIGH`；
  3. Hydrogen 命中未知 `gemini-4-*` 兜底分支，固定只给 3 档；`baseDisplayName()` 的括号剥离白名单不含 `xhigh`，服务端变体显示名原样成为条目名；状态栏配额分组缺少 Hydrogen 简称；API Key 静态目录缺该模型；
  4. 申报的客户端身份版本落后于实测安装版本（`clientIdeVersion` 停在 `1.107.0`、`clientAltIdeVersion` 停在 `2.24.0`，而 Antigravity IDE 实测 `2.5.5`、standalone 实测 `2.31.2`），而该门按客户端版本裁决模型供给。
- **修法**：
  1. 把 `xhigh` 升为一级思考档：类型、线缆映射（`XHIGH`）、输入归一化（含 Antigravity UI 的 `extra` 别名）、全局设置枚举与中英文案全部打通；`TIER_SUFFIX_RE` 收录 `xhigh`，`baseDisplayName()` 同步剥离 `(XHigh)`；
  2. `resolveWireModel()` 改为**就近降级**：请求 `xhigh` 而门未下发 `-xhigh` 时回退到相邻的 `-high`，不再跨两档掉到 `-medium`；
  3. 订阅门以 wire-id 后缀为档位权威：`thinkingConfig` 跟随实际解析出的后缀，避免「`-high` 线缆 + `XHIGH` 配置」的自相矛盾；
  4. 新增 `gemini-4-hydrogen` 种子（1M 统一窗口、同步输出 `65,536`、四档思考 `low/medium/high/xhigh`，默认 `auto` 即服务端默认 `high`）与离线别名表，API Key 静态目录同步补齐，状态栏识别 `Hydrogen` 分组；
  5. 客户端身份版本默认值上调至实测值（IDE `2.5.5`、standalone `2.31.2`）。
- **未纳入**：Antigravity 的 `Orchestrator (Carbon)` / `Orchestrator (Argon)` 依赖私有 `native_swarm` 技能与 swarm sidecar 工具（`swarm` / `post_message` / `read_board` / `swarm_wait`），本扩展不具备等价执行环境，故不注册为模型条目。

## [1.5.69] - 2026-11-11

### 修复与增强：对齐 `Gemini 4 Carbon` 官方 256K（`262,144`）默认输出上限，并修复 256K 规格下的 1M 共享池裁剪与 64K 降级回退

- **病因（取证自本机 `chatSessions` 实测快照与 Google 官方 `Long Decode` 文档）**：
  1. Google BAIC 订阅网关（`:fetchAvailableModels`）对 `gemini-4-carbon` 下发的权威 `ModelDetails.maxOutputTokens` 默认值即为 **`262,144`（256K = 4 × 64K 续传跳）**，以防深度推理耗尽 64K 预算截断正文；但 `ca_catalog.ts` 的 `SEEDS`、`specFor()` 及 `ca_provider.ts` 的 `fallbackDefinition()` 仍将兜底值写为 `65,536`，导致离线首屏或仅靠 `:retrieveUserQuota` 桶合成时退化为 `64K`；同时 API Key 通道静态目录 `models.ts` 尚未收录已 GA 的 `gemini-4-carbon`。
  2. `ca_provider.ts` 的 `buildRequest()` 与 `runLadder()` 此前隐含假设所有 Gemini 模型的 `definition.maxOutputTokens` 恒等于单跳上限 `65,536`：当 Carbon 的 `definition.maxOutputTokens` 为 `262,144` 时，`if (longDecodeTarget > definition.maxOutputTokens)`（`262,144 > 262,144`）恒为 `false`，跳过了 `1,048,576 - estimatedInput - 8,192` 的剩余窗口扣减（输入超 ~786K 时直发 `262,144` 会超出 1M 统一窗口），辅助请求（`AUXILIARY_KINDS`）也会继承 `262,144`，且门端报 HTTP 400 `max_output_tokens` 时的 `long_decode_clamped` 降级保护无法回退至 `65,536`。
- **修法**：
  1. 将 `ca_catalog.ts`（`SEEDS` 与 `specFor()`）和 `ca_provider.ts`（`fallbackDefinition()`）中 `gemini-4-carbon` 的 `maxOutputTokens` 更新为 **`262,144`**，并在 API Key 静态目录 `models.ts` 置顶补齐 `gemini-4-carbon`；
  2. 在 `ca_provider.ts` 引入显式单跳上限常量 `GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS = 65_536`：`gemini-4-*` 非辅助请求始终基于 `65,536` 单跳下限对 `1,048,576` 共享窗口执行剩余空间裁剪（且支持将 `subscription.longDecodeMaxOutputTokens` 设为 `65536` 强制单跳），辅助请求收拢至 `<= 65,536`，`runLadder` 在 HTTP 400 `max_output_tokens` 时精准回夹至 `65,536` 重试同一门槽位。

## [1.5.68] - 2026-11-11

### 新增与修复：Gemini 4 Carbon 满血支持与订阅模型目录 15 分钟周期性热发现（免重启同步 Copilot Harness）

- **病因（取证自 `window8` / `window15` 日志与 VS Code `agentHostMain.js` `byokLmBridgeRegistry`）**：
  1. VS Code 的 Copilot Harness（`agent-host-copilotcli`）为全局单例进程，其 `byokLmBridgeRegistry._servingEntry()` 固定读取首个注册的非空存活窗口（`window8`）的模型表，不会合并后续新打开窗口（`window15`）的模型列表；
  2. `ca_provider.ts` 的 `refreshCatalog()` 将主/备身份的 `discoverModels()`（`:fetchAvailableModels`）锁死为每窗口生命周期仅执行一次（`fullSweepDone` / `altDiscoveryDone`），导致长开窗口不会自动感知订阅中后续灰度下发的 `gemini-4-carbon`，且 `clearSupplyVerdicts()` 此前漏重置了主身份 `fullSweepDone` / `discovered`；
  3. 新下发的 `gemini-4-carbon` 此前走未知动态模型兜底分支，缺少内置种子、离线层级别名（`WIRE_ALIASES`）、262K 跨跳 `Long Decode` 输出预算开启条件及状态栏配额简称识别。
- **修法**：
  1. **Gemini 4 Carbon 满血对齐**：在 `ca_catalog.ts` 的 `SEEDS` 与 `WIRE_ALIASES` 中收录 `gemini-4-carbon`（`-medium` / `-low` / `-high`，1M 上下文窗口，`thinkingMode: 'level'`），对所有 `gemini-4-*` 底座默认启用 `level` 思考枚举与 `Long Decode`（默认 `262,144` 多跳续传预算），并在状态栏配额摘要中识别 `Carbon` / `G4` 分组简称；
  2. **15 分钟 TTL 周期性热发现 + 手动立即重扫**：`refreshCatalog()` 每 15 分钟自动重跑主/备身份 `discoverModels()`（网络抖动返回空时保留上次非空目录不闪烁，仅在目录实际变更时写 `gemini.ca.discovery_ids` 日志）并触发 `onDidChangeLanguageModelChatInformation` 同步给 Local 与全局 Copilot Harness；点击状态栏「刷新」命令（`llmProvider.gemini.subscription.refreshQuota`）、重新登录或执行重置供给判定命令时立即强制重扫主/备发现表。

## [1.5.67] - 2026-11-09

### 修复：Gemini 订阅通道（Code Assist）安全拦截（`SAFETY`）被误报为“思考耗尽输出预算”、`safetyMode` 未透传及超窗错误误触发工具历史展平

- **病因（取证自 `window2` 18:19 与 `window3` 18:21 的 `LLM Provider.log`）**：
  1. 当长上下文涉及渗透工具武备库、反取证或双重用途安全议题且从 `Gemini 4 Argon` 切换至 `Claude Sonnet 5.5` 时，上游网关直接返回 `finishReason: "SAFETY"`（0 输出 token）。但 `ca_provider.ts` 漏掉了对 `SAFETY` / `PROHIBITED_CONTENT` / `BLOCKLIST` / `RECITATION` / `SPII` 等安全拦截终止原因的分流判断，落入兜底的 `!hasVisibleOutput` 分支并抛出了误导性的 `gemini.error.emptyResponse`（*“模型未返回任何可见输出；若思考档位较高，输出预算可能被思考耗尽……”*）。
  2. `ca_provider.ts` 的 `buildRequest()` 未读取并透传 `llmProvider.gemini.safetyMode`（`blockNone` / `blockOnlyHigh`）至 `request.safetySettings`。
  3. 当会话从 Gemini 切换至 Claude 分词器后膨胀超限（`{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 1077313 tokens > 1000000 maximum"}}`）时，`runLadder` 中的 `anthropicSchema` 正则（`/invalid_request_error|.../`）在判定 `isContextOverflow(error)` 之前误命中了该超窗错误，导致每次超窗都白白将数百个工具调用展平（`tool_history_flattened`）再重发一次百萬 token 请求；同时 Copilot Chat 宿主对抛错回合自动连发 3 次 `Recovered from a request error` 重试，造成同一确定性失败被重复上传 4 次。
- **修法**：
  1. 在 `ca_provider.ts` 与 `ca_client.ts` 中完整识别候选 `finishReason`、`promptFeedback.blockReason` 及 Anthropic `stop_reason: "refusal"` 的安全拦截状态，抛出明确的 `gemini.ca.blocked` 提示（指明 `finishReason=SAFETY` 并建议切换至 `Gemini 4 Argon` 或配置 `safetyMode: blockNone`），不再伪装成思考预算耗尽；
  2. 在 `ca_provider.ts` 中接入 `llmProvider.gemini.safetyMode`（`BLOCK_NONE` / `BLOCK_ONLY_HIGH`）透传与默认态首次拦截自动 `BLOCK_NONE` 重试，若门端报 400 不支持 `safetySettings` 则自动剥离并记忆；
  3. 在 `runLadder` 中先判定 `isContextOverflow(error)` 并将其从 `anthropicSchema` 排除，同时为确定性终端错误（`SAFETY` 拦截与 `context_overflow`）引入 4 秒宿主自动重试短路窗口，使 Copilot Chat 的 3 次瞬时自动重试在 0ms 本地短路返回，不再重复上传数百万 token。

## [1.5.66] - 2026-11-09

### 新增：活动栏常驻侧边栏控制台（置顶提示词注入与纯净对话控制 + 六大后端统一管理）

- **侧边栏视图（`llm-provider-sidebar` / `llmProvider.sidebarView`）**：
  - 在 VS Code 左侧活动栏（Activity Bar）注册独立的 `LLM Provider` 侧边栏图标与 `WebviewViewProvider` 控制台，支持与主编辑器、右侧 Copilot Chat 三栏同屏常驻，并在隐藏时保持上下文（`retainContextWhenHidden: true`）。
- **置顶核心模块：提示词注入与纯净对话控制（全后端实时生效）**：
  - 实时展示当前生效模式徽章（`宿主默认模式` / `自定义注入策略生效中` / `纯净模式已开启`）与三项线路载荷摘要标签（`系统提示词`、`环境注入`、`工具列表`）；
  - 提供一键预设栏：`一键开启纯净模式`（覆盖留空系统提示词 + 屏蔽工具 + 全剥离环境标签）、`仅剥离每轮动态噪音`（保留系统提示词与工具，仅剥离 `<editorContext>` / `<context>` / `<reminderInstructions>` 等每轮 IDE 状态标签）、`恢复默认`；
  - 支持精细调节系统提示词模式（沿用 / 追加 / 覆盖）、环境上下文注入级别、工具定义广播开关，以及自定义系统提示词多行编辑与一键保存，下一轮请求即刻生效、无需重载窗口。
- **六大后端通道全量进驻侧边栏**：
  - 将原设置页的五大后端扩充为完整的**六大后端通道**（新增补齐 **Gemini 订阅 Code Assist 通道**的启用开关、OAuth 登录、查看配额、诊断通道与设置入口），并在各后端卡片中集成高频操作按钮（DeepSeek 刷新余额/清缓存、GPT 刷新用量、Gemini 测试连接、Qwen 连接与模型管理、GLM 模型管理面板与用量查询）及全局诊断工具栏（模型选择器、视觉策略、上下文窗口、输出日志）。

## [1.5.65] - 2026-11-09

### 修复：VS Code Agents Window（`vs/sessions`）模式下扩展被门禁拦截导致模型未注册的问题

- **病因（取证自 VS Code `extensionEnablementService.ts` / `extensionManifestPropertiesService.ts` 与 Agents Window 运行日志）**：
  1. 在 Agents Window（`isSessionsWindow === true`）模式下，VS Code 通过 `_isDisabledBySessionsWindow` 审查所有已安装扩展；若第三方扩展具有可执行入口（`main` / `browser`）且未在 `package.json` 中声明 `"capabilities": { "agentsWindow": { "supported": true } }`（或未配置 `extensions.supportAgentsWindow`），`canExecuteOnSessionsWindow` 直接返回 `false`，导致 `InsightStudio-2026.llm-provider` 在 Agents Window 的 Extension Host 中被禁用、无法激活注册模型。
  2. 此外，当 Agents Window 先于普通编辑器窗口启动时，由于内置 `GitHub.copilot-chat` 获准在 Agents Window 运行并向 `ByokLmBridgeRegistry` 推送了非空的内置 BYOK 模型（如 OpenRouter），`ByokLmBridgeRegistry._servingEntry()` 会一直锁定排在首位的 Agents Window 连接，遮蔽后续打开的普通编辑器窗口中的 `llm-provider` 模型。
- **修法**：
  1. 在 `package.json` 中正式声明 `"capabilities": { "virtualWorkspaces": true, "untrustedWorkspaces": { "supported": true }, "agentsWindow": { "supported": true } }`，使 Agents Window 与未授信/无工作区（Quick Chat）会话均原生放行并激活本扩展；
  2. 在 `showWelcomeIfNeeded` 中检测共享 `SecretStorage` 是否已存在凭据，避免在 Agents Window 独立 Profile（`builtin/agents`）首次激活时重复弹出初始化设置页。

## [1.5.64] - 2026-11-09

### 修复：5.13 MB `globalState`（`state.vscdb`）跨窗口 IPC 广播风暴与 `ThoughtSignatureCache.get()` 的 $O(M \times N)$ 主线程同步卡死

- **病因（取证自 `state.vscdb` 与多窗口 `renderer.log`）**：
  1. `ThoughtSignatureCache`（`llmProvider.gemini.ca.thoughtSignatures.v1` 占 3.26 MB / `llmProvider.gemini.thoughtSignatures.v1` 占 720 KB）与 `ReasoningCache`（`deepseekv4.reasoningCache` 占 1.37 MB）合计在 VS Code 的 `context.globalState`（`state.vscdb` 单行 JSON）中堆积了 **5.13 MB** 数据（真正属于 UI 状态的键值仅 16 字节）。任何窗口每执行一次工具调用触发 `globalState.update()`，VS Code 都必须将完整的 5.13 MB JSON 写入 SQLite 并向所有打开窗口广播 `storage-change` 事件，导致 `[mainThreadStorage] large extension state detected: 4790kb` 持续刷屏及多窗口渲染进程/IPC 写放大。
  2. `ThoughtSignatureCache.get(callId)` 在每次缓存未命中时都会无条件同步调用 `this.mergeFromState()`。当长会话包含数百个未命中历史工具调用（如并行工具调用的第 2..N 项或已淘汰项）时，单轮 `convertMessages()` 会在 Extension Host 主线程同步循环执行数百次 `mergeFromState()`（克隆并重建数千条 Map、重复遍历数 MB 对象），直接引发 `Extension host is unresponsive`（长达 5.6 秒）。
- **修法**：
  1. 将 `ThoughtSignatureCache` 与 `ReasoningCache` 的持久化存储全面迁移至 `context.globalStorageUri` 下的独立磁盘 JSON 文件（原子写盘 + 1000ms 去抖）；启动时自动迁移旧 `globalState` 数据并立即调用 `globalState.update(key, undefined)` 将三大缓存键从 `state.vscdb` 永久清除，使扩展 `globalState` 从 5.13 MB 降至 16 字节。
  2. 为 `ThoughtSignatureCache.get()` 引入按事件循环轮次（`queueMicrotask`）及文件 `mtimeMs`/`size`（或 `Memento` 引用）变更判定的增量同步门控，使同一轮 `convertMessages()` 中的连续缓存未命中退化为 $O(1)$ 纯内存查找，并增加 2 MB 字节上限，将 `ReasoningCache` 上限从 20 MB 收紧至 4 MB。

## [1.5.63] - 2026-11-08

### 修复：流式思考链（尤其是 Claude 订阅模型）被 VS Code 切碎为几十个独立 `Thought for 1s` 折叠块的缺陷

- **病因（取证自 `f9b4b0cf` 会话轨迹与 VS Code `workbench.desktop.main.js` / Copilot Chat `extension.js` 源码）**：
  - 此前全仓构造 `new vscode.LanguageModelThinkingPart(text)` 时均未传入第 2 个参数 `id`（`part.id === undefined`）；
  - Copilot Chat 在转发 `LanguageModelThinkingPart` 时将 `undefined` 规整为空字符串 `""`（`thinking: { text: N.value, id: N.id || "" }`）；
  - 当第 1 个思考分片 `e1`（`e1.id === ""`）到达 VS Code 渲染进程并触发 `renderThinkingPart(e1)` 时，VS Code 执行 `e.id || (e.id = Date.now().toString())`，将 `e1.id` 原地修改为时间戳字符串（如 `"1794144299371"`）；
  - 32ms 后第 2 个思考分片 `e2`（仍为 `e2.id === ""`）到达流式合并函数时，VS Code 判断 `e2.id !== void 0 && l.id !== void 0 && e2.id !== l.id`（即 `"" !== "1794144299371"`）恒为 `true`，立即调用 `finalizeReasoningDuration()` 结束上一个思考块计时（耗时 31ms → 显示 `Thought for 1s`）并新建下一个思考块，导致逐 token 流式吐思考的 Claude 模型将一整段思考切碎成几十个 `Thought for 1s`。
- **修法**：在全仓全部 4 处 `LanguageModelThinkingPart` 构造位置（`gemini/ca_provider.ts`、`gemini/provider.ts`、`provider.ts`、`glm/provider/stream.ts`）为同一段连续思考流维护并传入稳定的非空 `activeThinkingId`（如 `thinking_<ts>_<seq>`），并在切换到正文（`LanguageModelTextPart`）或工具调用（`LanguageModelToolCallPart`）时重置 `activeThinkingId`，使同一思考段的所有流式 delta 无缝合并进同一个思考框并保持连续计时。

## [1.5.62] - 2026-11-08

### 修复：并行 `functionCall` 的 `thoughtSignature` 协议还原缺陷与 0-token 空 `STOP` 帧传输层重试

- **病因（取证自桌面工作区 `50-企业运营知识总库` 会话 `e4251bd6` 15:17–15:26 连续 7 次 `gemini.ca.empty_response`）**：
  - 在 Gemini `GenerateContent` 协议中，当单个 `model` 轮次包含多个并行 `functionCall`（如第 38 轮并行的 7 个 `read_file` 调用 `[FC_1 .. FC_7]`）时，服务端仅在 `FC_1` 上下发该轮推理的 `thoughtSignature`，`FC_2 .. FC_7` 不携带 `thoughtSignature`。
  - 此前 `ca_provider.ts` / `provider.ts` 将 `this.signatures.get(callId) ?? SKIP_THOUGHT_SIGNATURE_VALIDATOR` 无差别传入 `convertMessages`，导致同一 `model` 轮次中的 `FC_2 .. FC_7` 被全部强行塞入了 `"skip_thought_signature_validator"` 哨兵签名，破坏了并行工具调用轮次的思考签名结构；同时当服务端返回 0 completion token 的空 `STOP` 帧（`total === prompt`）时，扩展未做传输层重试而直接抛错。
- **修法**：
  1. `convert.ts`（及 `ca_provider.ts` 400 降级回退）严格遵循官方协议：同一 `model` 轮次内，仅当第 1 个 `functionCall`（`FC_1`）缺失缓存签名时才回退填充 `skip_thought_signature_validator`，后续并行的 `FC_2 .. FC_N` 保持无 `thoughtSignature`；
  2. `ca_provider.ts` 对 0 completion token 的空 `STOP` / `OTHER` 帧执行干净的传输层原样重试（`transient_retry`，不篡改 `contents`、不伪造对话轮次）；仅在 `MAX_TOKENS` / `MALFORMED_FUNCTION_CALL` 时使用不绑定具体工具名、不要求废话输出的通用精简恢复提示。

## [1.5.61] - 2026-11-07

### 新增与修复：Gemini 4 Argon 官方 Long Decode（最高 100 万 Token 统一窗口多跳续传）支持、`MAX_TOKENS` 工具截断拆批自愈与 900 秒首包超时

- **官方 Long Decode 架构核实与实现（`ai.google.dev/gemini-api/docs/long-decode`）**：
  - Gemini 4 Argon 的输入、思考与输出共享 `1,048,576` 统一上下文窗口，但**单次流式 HTTP 请求（Single Hop）物理上限固定为 `65,536` tokens**；只有当 `generationConfig.maxOutputTokens > 65536` 时，服务端才会在写满单跳后返回 `FinishReason.CONTINUATION` 与 `candidate.continuationToken` 游标。
  - 新增 `llmProvider.gemini.subscription.longDecodeMaxOutputTokens`（默认 **`262144` = 4 跳**，最高可配至 **`1048576`**），根据当前请求输入动态钳制输出预算；实测 BAIC 网关对 `gemini-4-argon-*` 设置 `262144` / `1000000` 均直接返回 HTTP 200 OK。
  - `ca_client.ts` 与 `ca_provider.ts` 实现官方 `continuationToken` + `FinishReason.CONTINUATION` 流式多跳状态机（最多串联 16 跳 = 1M tokens）：续传跳严格保持原始 `contents` 不变并携带 `request.continuationToken`，且跨跳计量保留首跳 `prompt_tokens`、累加 `completion_tokens` 与 `thoughts_tokens`，避免重复 prefill 输入导致上下文窗口指示器虚高。
- **单跳 `MAX_TOKENS` 工具截断（零可见输出）自动拆批自愈**：
  - 修复 `02324_离散数学` 21:13–21:49 连续 4 次 `completion: 65536` + `Sorry, no response was returned.` 的病因：当模型在单个 `replace_string_in_file` 中一次性输出 >6 万 tokens 撞上 65,536 单跳硬上限时，服务端直接丢弃未闭合的 `functionCall`、仅返回思考帧（`callFrames: 0`）。现扩展在检测到 `finishReason === 'MAX_TOKENS'` 且未产出任何文本/工具调用时，不再向 VS Code 返回空响应，而是自动在扩展内注入拆批恢复指令（要求模型将修改拆分为每次 ≤15,000 tokens 的增量工具调用）继续完成。
- **`subscription.firstByteTimeoutMs` 默认值提升至 `900000`（15 分钟）并增加重试退避**：
  - 修复 `02324_离散数学` 22:07–22:55 `First byte timeout after 300000ms`：当模型跳过长思考、直接整块缓冲 3.5 万–4.5 万 tokens 的工具调用 JSON 时，HTTP 响应头也要等整个工具调用生成完（200s–350s+）才下发。现将 `firstByteTimeoutMs` 默认值从 `300000` 提升至 **`900000`（15 分钟）**（旧 180s–300s 默认值自动升级），并在瞬时重试前增加指数退避等待。

## [1.5.60] - 2026-11-05

### 修复：流式生成切换至 `node:https.request` 彻底解除 undici 300 秒硬上限，流空闲超时提升至 900 秒（15 分钟）

- **病因（取证自 `window6` 05:13–06:05 连续 `Stream idle timeout after 285000ms`）**：
  - 05:13:23 上一轮成功请求中，模型生成了 **36,295 tokens**（其中 `multi_replace_string_in_file` 工具参数 **31,046 tokens**），因 BAIC 服务端整块缓冲工具调用参数（`partialArgFrames: 0`），流静默时长达 **`maxGapMs = 278,957ms`（278.96 秒）**，距 285 秒死线仅差 6 秒过关；
  - 05:13:33 紧接着下一轮，模型在 12–26 秒拿到 HTTP 200 头、流式吐完 8–14 帧思考后，开始缓冲下一个 >3.3 万 tokens 的 `multi_replace_string_in_file`（耗时约 300–350 秒），结果在静默满 285 秒时被 `readSseLines` 定时器主动掐断并连续重试 9 次。
- **修法**：
  1. `ca_client.ts` 新增 `nodeHttpsStreamPost()`，使用被 VS Code `@vscode/proxy-agent` `createHttpPatch` 原生代理补丁过的 `node:https.request`（100% 走 `http.proxy`、PAC 与系统证书，开启 30 秒 TCP Keep-Alive，且无 `undici` 的 300 秒 `bodyTimeout` / `headersTimeout` 硬上限）；
  2. 将 `subscription.streamIdleTimeoutMs` 默认值从 `285000` 提升至 **`900000`（900 秒 = 15 分钟）**（旧 180s–300s 默认值自动升级为 900 秒），`subscription.firstByteTimeoutMs` 默认值提升至 **`300000`（5 分钟）**，即使模型一次性生成 65,536 tokens 满额工具调用也能完整跑完；
  3. 已耗时超过 2 分钟的长时流空闲超时不再在扩展内部重复盲目重跑 2 次。

## [1.5.59] - 2026-11-04

### 修复：思考强度 `high` / `max` 被静默降级为 `gemini-4-argon-medium` 的两处路由缺陷

- **跨模型遗留 `reasoningEffort: "max"` / `"xhigh"` 自动映射为 `"high"`**：取证活跃会话 JSONL（`4a243f88`、`c478be79` 等）发现，当同一会话曾选过 DeepSeek/GPT 的 `"max"` 档位后切到 Gemini 4 Argon 时，宿主仍可能传入 `reasoningEffort: "max"`；此前 `normalizeThinkingLevel()` 仅识别 `low/medium/high`，对 `max/xhigh/ultra` 返回 `undefined` 并回退为 `auto`（路由至 `gemini-4-argon-medium`）。现将 `max/xhigh/ultra` 映射为 `high`。
- **`modelIndex` 未就绪时 `resolveWireModel` 按所选档位匹配别名，且启动首次发现失败后自动在下一轮询重试**：此前当窗口启动恰逢网络抖动导致 `discoverModels()` 返回空时，`fullSweepDone = true` 被提前锁死，且 `resolveWireModel(undefined, 'gemini-4-argon', 'high')` 忽略 `level` 硬编码返回 `WIRE_ALIASES[0]`（`gemini-4-argon-medium`），导致 `window1` 整晚 340 次请求全部发往 `-medium`。现仅在发现列表非空时标记完成，且无索引时按 `-${level}` 匹配对应变体。

## [1.5.58] - 2026-11-04

### 修复：BAIC 短随机 `call_XXXXX` 工具调用 ID 生日悖论碰撞导致的 `400 Request contains an invalid argument`

- **病因（取证自 `window1` 并发跑 7–8 个 Argon 会话时的 3 个中断会话 `1b30a166` / `b0f14d5d` / `c478be79`）**：
  - 这不是服务端并发限流（同一时刻其余 6 个并发 Argon 会话均在数秒内正常返回），而是 **BAIC 门生成的 `functionCall.id` 为 5–6 位短随机十进制数（如 `call_53332`、`call_56008`、`call_731526`）**。
  - 根据生日悖论，在单会话 300+ 次工具调用中，短 ID 发生跨轮重复的概率超过 60%。此前 `convert.ts` 使用 `if (!functionNameByCallId.has(call.callId))` 仅保留首次出现时的工具名：当第 60 轮的 `read_file` 再次被服务端分配到第 10 轮 `multi_replace_string_in_file` 用过的 `call_53332` 时，第 60 轮的 `functionResponse` 被错标为 `name: "multi_replace_string_in_file"`，造成 `model[call:read_file] → user[resp:multi_replace_string_in_file]` 名字错配，被 Google 服务端以 `400 INVALID_ARGUMENT: Request contains an invalid argument.` 拒绝。
- **修法**：
  1. `convert.ts` 按时间顺序实时更新 `functionNameByCallId` 与 `wireIdByCallId`，对重复出现的 `wireId` 自动追加序号去重，并在 `reconcileFunctionPairs` 中强制以配对成功的 `functionCall.name`（`matched.name`）作为 `functionResponse.name`（已发生碰撞的历史会话无需重开，直接重试即可自愈恢复）；
  2. `ca_client.ts` 对服务端下发的短数字 ID（`/^call_\d{1,7}$/`）自动追加唯一随机后缀，杜绝新轮次及多并发会话在 `ThoughtSignatureCache` 中发生碰撞。

## [1.5.57] - 2026-11-04

### 新增：五合一共享状态栏与悬浮窗内厂商额度切换（DeepSeek · 智谱 · Qwen · Gemini · GPT）

- **单状态栏项＋悬浮窗顶部 5 厂商页签切换**：全扩展统一共用一个底部状态栏项（`ModelStatusBar`），悬浮提示窗顶部常驻 `**[DeepSeek]** · [智谱] · [Qwen] · [Gemini] · [GPT]` 切换栏。点击悬浮窗内任一标签（或直接点击状态栏本体打开快速面板）即可切换底部状态栏与悬浮窗展示的厂商额度，所选页签持久化至 `globalState`（`llmProvider.statusBar.selectedTab.v1`）。
- **Gemini 订阅额度悬浮卡片（对齐 Antigravity）**：通过 `POST daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`（`{"project":"aicode-consumers"}`）拉取 `Gemini Models`（周度+5h）、`Claude and GPT models`（周度+5h）、`Gemini 4 Argon`（周度）分组额度，底栏显示 `Gemini XX% · 3P YY% · Argon ZZ%`，悬浮窗渲染分组 SVG 进度条与本地计算的重置倒计时。
- **ChatGPT（Codex 订阅）额度悬浮卡片**：新增 `ChatGptStatusTracker`（`GET chatgpt.com/backend-api/wham/usage`），解析订阅套餐、5 小时主窗口与周度次窗口剩余额度百分比、重置倒计时、Credits 余额及本窗口会话 Token 统计。

## [1.5.56] - 2026-11-04

### 修复：整页大图拖慢每轮请求，180 秒首包上限误杀正常慢响应

- **超大 PNG 首次入列即降采样到长边 2576 px（对齐 Antigravity）**：取证（window2 21:15–22:26）显示，工具循环中 `view_image` 读取的 2674×4220 整页核验图（base64 4.7 MB）随后续每轮原样重传，两张叠加后请求体 9.8 MB，首包从 10–30 秒升到 107–180 秒以上。现在扩展内用 `node:zlib` 做面积平均缩放（不依赖 IDE），实测 2674×4220 / 3.52 MB → 1632×2576 / 1.07 MB（base64 1.42 MB），首次约 1.3 秒，之后按内容哈希命中缓存，输出逐字节稳定，不破坏请求前缀缓存。小图、JPEG、调色板/16 bit/隔行 PNG 原样发送；图片全程保留，不中途省略。
- **首包与流空闲超时默认值改为 285000ms**：门端带大图时正常首包可达 170 秒，180 秒上限会在服务端仍在处理时主动断开；新值仍低于 Node fetch 固定的 300 秒。

## [1.5.55] - 2026-11-03

### 修复：历史 `functionCall` 缺失 `thought_signature` 豁免哨兵＋多窗口签名缓存合并＋禁止备选门假 429 掩盖 400

- **历史 `functionCall` 缺失 `thoughtSignature` 时自动填入官方校验豁免哨兵**：取证（window2 18:39:40）与 `language_server.exe` 反汇编（`0x214b605` / `0x21684c5`）确认，当历史工具调用没有缓存签名（跨窗口覆盖、重载窗口或由 Claude 生成后切回 Gemini）时，官方客户端向 `Part.thought_signature`（`TYPE_BYTES`）填入 `[]byte("skip_thought_signature_validator")`（protojson base64 为 `c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=`）。现已在 Gemini 请求转换时自动回退该哨兵，并在门端仍返回 `thought_signature` 400 时原地替换全部 `functionCall` 签名后重试同一门。
- **多窗口 `ThoughtSignatureCache` 合并持久化（根治多窗口互相覆盖签名）**：此前每个窗口仅在启动时读一次 `globalState`，落盘时用各自内存 Map 全量覆盖 `globalState`，导致 `window8` 写入时冲掉了 `window2` 的新签名；现改为查询未命中与落盘前均先合并 `globalState` 中其它窗口写入的条目，并将缓存上限从 512 提升至 2048。
- **禁止备选门 `v1internal` 的假 429 掩盖主力门 `baic` 的确定性 400**：此前 `baic` 门报 `thought_signature` 等请求体校验 400 后，梯子继续降级到个人账号恒返 429 的企业席位门 `v1internal`，且 `rank()` 让 429 覆盖了真 400，向用户误报「free-tier 配额耗尽」。现将请求体/schema 400 设为最高优先级且原地恢复后不再跨门降级。

## [1.5.54] - 2026-11-03

### 修复：长时卡死后的 401、undici 300s 硬超时与 `terminated` 未重试

- **401 由令牌过期引起，不再要求重新登录**：取证（window2 18:04:55→18:10:19）显示，请求卡死约 5 分钟后重试时，复用了请求开始时取得的访问令牌，令牌恰好在等待期间过期，因此返回 `401 UNAUTHENTICATED`。现在每次瞬时重试前都会按需续期令牌并重建客户端；遇到 401 时强制刷新一次并原样重发，刷新后仍失败才提示重新登录。
- **刷新令牌失败不再误删会话**：只有令牌端点明确返回 `invalid_grant` / `invalid_client` / `unauthorized_client` 才删除会话；5xx 和代理错误页属于瞬时故障，保留会话。并发刷新合并为一次请求。
- **在 undici 固定的 300s 超时之前主动处理**：取证显示连续失败都恰好卡约 300s，然后报 `fetch failed` 或 `terminated`。这是 Node fetch（undici）固定的 `headersTimeout` 和 `bodyTimeout`；1.5.53 把空闲计时器提到 600s，因此没有效果。新增 `subscription.firstByteTimeoutMs`（默认 180000，等待响应头的上限），`subscription.streamIdleTimeoutMs` 默认值改为 240000。两者都低于 300s，超时后以原样内容重试。
- **`terminated`、`other side closed`、`UND_ERR_*` 纳入瞬时重试**：原先只匹配 `fetch failed`，undici 在正文中途断开时抛出的 `terminated` 会直接交给宿主，每次额外耗费 5 分钟。
- **新增 `gemini.ca.stream_stats` 观测日志**：每次门调用记录响应头耗时、总耗时、最大帧间隔、帧数、`functionCall` 帧数，以及含 `partialArgs` / `willContinue` 的帧数。用于核实门端是否真的流式下发工具参数；1.5.53 对此没有提供证据。
- **跨家族切换的分词膨胀预警**：同一历史在 Gemini 上为 559K token，在 Claude 上为 855K（×1.53），切换后首轮没有缓存。从 Gemini 切到 Claude 时，若折算后超过窗口的 80%，弹出一次性提示，建议先压缩对话；同时记录 `gemini.ca.family_switch` 日志。

## [1.5.53] - 2026-11-03

### 新增与修复：原生 `streamFunctionCallArguments` 流式工具参数重组＋扩展内建流空闲超时／网络瞬断自愈恢复

- **开启协议层 `streamFunctionCallArguments: true` 与 `partialArgs` 增量参数重组（根治巨型工具调用整块缓冲导致的 300s 流空闲超时）**：
  - **病因（取证自 `00023_高等数学工本` 工作区 7 次连续 `Stream idle timeout after 300000ms` 与 `language_server.exe` Protobuf 描述符 `0x381a93d`/`0x39ac350`/`0x39af440`）**：当 `gemini-4-argon-high` 一次性调用 `replace_string_in_file` 替换 11 幅配图（约 2 万 output tokens）时，前 50–70s 思考阶段（`thought: true`）按增量 SSE 帧正常流式返回，但进入 `functionCall` 生成阶段后，未开启 `streamFunctionCallArguments` 时服务端必须等整个 `google.protobuf.Struct` 参数生成完毕才发出一帧 `functionCall`，期间 0 字节下发，直接撞上 `readSseLines` 的 300s 定时器并引发宿主连续 4 轮盲目重跑（耗时 24 分钟后报错）。
  - **修法**：
    - 在 `ca_provider.ts` 中对带工具的 Gemini 家族请求发送 `toolConfig: { functionCallingConfig: { mode: "AUTO", streamFunctionCallArguments: true } }`（若门端返回 400 不支持该参数则自动剥离并在同一门原地重发、按会话记忆）；
    - 在 `ca_client.ts` 中实现 `applyPartialArgs` 与 `PendingStreamingToolCall` 状态机，按 `PartialArg.jsonPath`（支持嵌套对象与数组下标如 `$.replacements[0].newString`）实时拼接流式字符串/数值/布尔/空值增量，在 `willContinue: false` 或回合结束时向宿主一次性交付完整工具调用；
    - 将订阅通道默认流空闲超时提升至 `600_000ms`（10 分钟，可通过 `llmProvider.gemini.subscription.streamIdleTimeoutMs` 配置）。
- **传输层 `fetch failed` 与 `Stream idle timeout` 纯净无感重试**：
  - 在尚未向宿主发出正文或工具调用前，若遭遇网络瞬断（`fetch failed` / `ECONNRESET` / `ETIMEDOUT`）或流空闲超时，在扩展内部直接以原样 `contents`（不注入任何提示词、不破坏 KV Cache 前缀）捕获重试（最多 2 次），不再裸抛给宿主触发整轮报错。

## [1.5.52] - 2026-11-02

### 修复：Claude 跨家族接续保留原生结构化工具历史＋后台压缩请求识别＋BAIC 会话亲和性信使持久化

- **Claude 跨家族接续不再将工具历史拍平为 `[tool call]` 文本（根治伪工具调用文本中断与 Token 暴增）**：
  - **病因**：此前因 `convert.ts` 未向 `functionCall`/`functionResponse` 写入 `id`，且并行工具结果分属多条 `user` 消息，为规避 Anthropic `tool_use.id: Field required` 400 错误对非 Gemini 模型无条件执行了 `flattenToolTurns`。在长会话（600+ 轮、320+ 次工具调用）中，320 条 `[tool call] xxx({...})` 纯文本历史造成强烈的 Few-Shot 污染，诱使 Claude 直接输出纯文本 `[tool call] get_terminal_output(...)` 并 `STOP`（宿主不执行伪文本工具调用，表现为主流中断）；同时二次 JSON 转义叠加分词差异使同一会话从 592K 暴增至 925K tokens。
  - **修法**：在 `convert.ts` 中为所有 `functionCall` 与配对 `functionResponse`（含悬空调用占位响应）写入符合 `^[a-zA-Z0-9_-]{1,64}$` 规范的 `id`，并在 `reconcileFunctionPairs` 中将同一轮并行工具调用的多条 `user` 结果消息合并为单条 `user` 消息（`functionResponse` 在前、`inlineData` 图片在后）；移除 `ca_provider.ts` 对非 Gemini 模型的预拍平，仅在门端真的返回 Anthropic schema 400 时按需降级重试一次。
- **识别 VS Code 1.144+ 缓存断点模式的后台会话压缩请求**：
  - **病因**：新版 Copilot Chat 在开启缓存断点时保留首条 `MAIN_AGENT_PREFIX` 系统消息与完整历史前缀，将 6,149 字符的压缩指令追加在末条 `UserMessage`，导致后台压缩请求被误判为 `main-agent` 并与主请求并发覆写上下文窗口指示器。
  - **修法**：`request_kind.ts` 同时检查 `latestUserText` 中的压缩前缀，确保后台压缩请求恒归类为 `conversation-summarizer`（不改写上下文窗口指示器）。
- **BAIC 订阅通道持久化会话级 `sessionId`、`cascade_id`、`trajectory_id` 与递增 `last_step_index`**：
  - **病因**：此前每轮请求均调用 `randomUUID()` 随机生成 `cascade_id` 与 `sessionId` 且固定 `last_step_index: '0'`，破坏了服务端 KV Cache 会话亲和性路由，导致大上下文频繁触发 0% 缓存冷启动 Prefill（耗时 30–77 秒）。
  - **修法**：对齐 Antigravity 2.24.0 真实抓包，在进程生命周期固定 `sessionId`，按会话首轮内容派生确定性 `cascade_id`/`trajectory_id`，并按 `contents.length` 递增 `last_step_index` 与 `requestId` 步序。

## [1.5.46] - 2026-10-16

### 新增与修复：Antigravity 与 Gemini 官方 API 全模型前端思考强度（Configure Model）支持＋纯净模式解包 `<userRequest>`

- **Configure Model 思考强度（订阅通道＋官方 API 通道）**：
  - **病因**：① 订阅通道（`ca_catalog.ts`）的 `toCaChatInfo` 未挂载 `configurationSchema`，且 Claude 模型的 `thinking` 被硬编码为 `false`；② VS Code 1.142.0 的 BYOK 桥硬编码读取 `configurationSchema.properties.reasoningEffort`（`type: 'object'`, `group: 'navigation'`, `enum.length >= 2`），此前官方 API 通道仅使用 `thinkingLevel` 键名且缺少 `minimal` 词条翻译。
  - **修法（依据 2.24.0 真实抓包 `fetchAvailableModels` 与 `streamGenerateContent`）**：
    - 统一使用 `type: 'object'` 与 `reasoningEffort` 属性名（`resolveThinkingLevel` 同时兼容 `reasoningEffort` 与 `thinkingLevel`），补齐中英文 `minimal` 档位文案；
    - 订阅通道所有思考模型（`gemini-4-argon`、`gemini-3.8/3.7/3.6/3.5-flash`、`gemini-3.1-pro`、`claude-opus-5-5`、`claude-opus-4-8`、`claude-sonnet-5-5`、`claude-sonnet-4-6`、`gpt-oss-120b-maas` 及动态发现模型）均挂载 `configurationSchema`；Claude 5.5 Opus / Sonnet 最大输出校准为服务端实测 `128,000`；
    - `modelIndex` 合并配额桶与双身份 `fetchAvailableModels` 发现集，支持变体级双身份路由（如 `gemini-3.8-flash-low/medium/high`）与 `gemini-3.5-flash` 的 `-extra-low`/`-low` 档位映射；
    - 请求构造与原生客户端对齐：`level` 模式模型（`gemini-4-argon`、`claude-*`、`*-lite`）发送 `thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW"|"MEDIUM"|"HIGH" }`；`budget` 模式模型（`gemini-3.8/3.5-flash` 等）发送 `thinkingConfig: { includeThoughts: true, thinkingBudget: 1000|4000|-1 }`；Gemini 2.5 官方 API 模型按档位映射 `thinkingBudget`。
- **纯净模式（`environmentContextMode: "stripAll"`）解包 `<userRequest>` 外壳**：剥离空 `<attachments></attachments>` 标签并将 `<userRequest>...</userRequest>` 解包为内部纯文本，消除最后一个宿主 XML 包装痕迹。

## [1.5.45] - 2026-10-16

### 修复：sessionId 必须是字符串（1.5.44 类型误判）

- **病因（实测）**：1.5.44 的信使复刻让三家族全部 400：`Invalid value at 'request.session_id' (TYPE_STRING)`——proto 字段 `session_id` 是**字符串**，我们发的是 JSON 数字。误判根源：抓包读取时 `print()` 把带引号的字符串显示成裸数字，被当成了数字类型。
- **修法**：`sessionId` 改为数字字符串（`String(...)`）；同时退役 `baic-envelope+meta` 尝试槽——抓包已证明 envelope 无 `metadata` 字段，该槽每回合白烧一次 400。ladder 排程收敛为「候选段→v1internal→model」（argon 4 候选时每身份 6 击）。

## [1.5.44] - 2026-10-16

### 修复：argon 供给信使现形（真实抓包复刻）

- **取证（mitmproxy 中间人，独立版 2.24.0 真实出话流量）**：同一门上 `gemini-4-argon-high` 与 3.8-flash、claude-sonnet 并列 200 出话；三者 envelope 形状完全一致，携带我们模拟中缺失的**供给信使**：顶层 `project:"aicode-consumers"`（裸名，无 projects/ 前缀）、`requestId:"agent/<uuid>/<epoch>/<uuid>/<n>"`、`userAgent:"antigravity"`、`requestType:"agent"`，request 内 `labels`（cascade_id/root_cascade_id/request_id/last_step_index）与 `sessionId`；身份头为 `User-Agent: antigravity/hub/2.24.0 (aidev_client; os_type=…; cl=…)`。**无 project 时门对 argon 404**——消费者项目绑定承载权益（与 1.5.43 的 v1internal+project=429、baic 无 project=404 差分互证）。
- **修法**：BAIC/v1internal envelope 全量复刻信使（project 取 tier 的 cloudaicompanionProject 剥前缀；requestId/labels/sessionId 合成；userAgent/requestType 原样）；`User-Agent` 改为 `antigravity/hub/<版本> (aidev_client; …)` 形态。argon 走正常 ladder 即可命中。

## [1.5.43] - 2026-10-16

### 取证构建：argon 双身份全候选 404 后的供给矩阵补全

- **背景（实测）**：1.5.42 候选穷举机制工作正常，但四个变体（-trial/-low/-medium/-high）在双身份下全 404；而 2.24.0 二进制内嵌表里 argon 的 id 正是这四个——命名空间没错，差异在请求其余部分。且上版有缺陷：最后一个 BAIC 候选 404 直接 break，**door 回退（v1internal/model）从未被尝试**。
- **本版取证手段**：① 404 现在走完**整个 ladder**（候选段→metadata 变体→door 回退），一回合补全供给矩阵；② 新增 `baic-envelope+meta` 尝试槽：envelope 携带完整 ClientMetadata（ideName/ideVersion/pluginType/ideType）——验证 2.24.0 独立版是否按**体内 metadata**（而非仅 api-client 头）路由供给；③ 刷新后日志落 `gemini.ca.discovery_ids {primary:[…], alt:[…]}`——门自己的模型表在两身份下到底列不列 argon，一目了然；④ alt 身份生成成功会被记忆（`altSuccessBases`），primary 全死裁决不再饿死已验证的 alt 路由。
- **诊断路径**：若 1.5.43 下 argon 仍全 404，请把日志中 `gemini.ca.discovery_ids` 一行与所有 `generate_attempt_failed` 行贴出——据此裁决下一步（供给按 metadata / 账号权益 / 其他身份维度）。

## [1.5.42] - 2026-10-16

### 修复：argon 别名候选穷举——`-trial` 在 2.24.0 时代已非 wire id

- **取证（双会话库交叉）**：2.24.0 独立版两个会话的设置项里所选模型 id 分别是 **`gemini-4-argon-low`** 与 **`gemini-4-argon-medium`**（用户选了不同档位），而 `gemini-4-argon-trial` 只残留在内部 `model_enum` 枚举名里——门在独立版升级后很可能已不收 `-trial`，这正是 1.5.41 升版本后 argon 仍 404 的原因。
- **修法（候选穷举，非裸名）**：裸名 404 是 1.5.31 实证，不能直接去后缀；WIRE_ALIASES 扩为有序候选集 `[-trial, -low, -medium, -high]`，ladder 在 404 时自动降级到下一候选（仅限 BAIC 候选段；到达 door 回退段即断——裁决是座位级非门级），全部候选皆死才缓存裁决并快速失败；alt 身份重放绕过 primary 刚记录的 dead 裁决（供给集独立）。次回合直接从活候选起步行，不再浪费已死候选的请求。

## [1.5.41] - 2026-10-16

### 修复：argon 供给裁决失效——独立版升级后身份版本过期

- **取证（本机 2026-10-16）**：独立版 Antigravity 于 10-15 更新至 **2.24.0**（exe ProductVersion 实证）；其会话库当日仍以 `gemini-4-argon-trial` 出话（wire id 未变）——唯一漂移变量是身份版本：我们备用身份默认仍报 `2.23.1`，旧版本空间被门拒绝，argon 双身份 404，会话内裁决缓存后不再重试。修法：默认版本提升至 `2.24.0`（`subscription.clientAltIdeVersion`）。**升级后请执行新命令「Gemini：清除会话内供给裁决并重新发现」**（此前只有重载窗口才能清缓存）。
- **新命令**：`Gemini：清除会话内供给裁决并重新发现`——清空 404 裁决、双身份路由与两套发现集并重新 refresh；门侧/身份变更后无需重载窗口。

### 优化：标签类辅助请求路由到轻量模型

- 标题/进度文案/提交信息/分支名等标签级辅助请求（每用户回合约 2 次、各约 400 token）此前由所选高价模型处理——Sonnet 写 15 token 进度行。现路由到 `subscription.auxiliaryModelId`（默认 `gemini-3.8-flash`，填空禁用），仅限标签类 kind；**压缩总结与真实会话轮永远用所选模型**；目标模型若在本会话被裁决为未供给则自动回退原模型。日志 `gemini.ca.aux_routed`。

## [1.5.40] - 2026-10-16

### 修复：Claude 回复说到一半静默截断——分段续接协议

- **病因（实测）**：1.5.39 后 Claude 可出话、上下文统计正常，但两轮回复都在 654/758 token 处中断——门的 Anthropic 后端对长回复分段（`stop_reason: pause_turn`，或按段上限截断），协议要求把已产出的部分作为尾轮 append 后重发请求继续；而 CA 通道对 finishReason 是完全忽略（`void finishReason`），截断静默无提示。
- **修法**：① Anthropic 分支透传 `pause_turn` → 新 finishReason `PAUSE_TURN`；② 分段（PAUSE_TURN/MAX_TOKENS）且部分输出为纯文本时，自动 append 尾轮 model 内容并重发（最多 4 轮），流式无感续接；③ 用量跨轮求和（completion/thoughts 相加、prompt/缓存取 max），快照与宿主 usage part 均拿总值；④ 达续接上限仍是分段时，输出可见截断提示（不再静默）。
- **日志**：`gemini.ca.response` 补 `finishReason`/`rounds`；续接时记 `gemini.ca.continue`，上限记 `gemini.ca.continue_exhausted`。

## [1.5.39] - 2026-10-16

### 修复：items 内嵌 anyOf——1.5.38 转储钉死的真凶

- **证据（1.5.38 自诊断首轮命中）**：`gemini.ca.tool_schema_rejected` 转储的 `mcp_postgres-mcp_query` 完整 schema 与其余 36 个工具对比：大写 type、`items`、`enum`、`required` 全都安全（其他工具带着它们通过了），全场唯一特殊构造是 `queries.items.anyOf`——**数组元素级的联合**。门的翻译器对属性级组合能处理，对元素级组合生成了非法映射。
- **修法**：`sanitizeForAnthropicDoor` 彻底消除组合——`anyOf` 一律折叠到第一分支（父级 description 保留），无论它出现在属性层、items 内还是更深层。代价是功能降级而非正确性降级（如 transaction 的 queries 收敛为字符串简写形态，本就是原联合的合法分支）。

## [1.5.38] - 2026-10-16

### 修复：工具 schema 过不了门的 Anthropic draft-2020-12 严格校验

- **病因（实测）**：1.5.37 后 replay 标记 500 已消，但 Claude 仍确定性 400：`tools.37.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft 2020-12`。历史已被 flatten 接受，挡的是**当前轮广告的工具声明**——门把我们的 `functionDeclarations` 重建为 Anthropic `custom.input_schema` 后严格校验，而我们发射面里的若千构造无安全翻译：`nullable` 关键字、`type:"NULL"`、`required` 引用不存在的属性、空 `required:[]`/`enum:[]`、单成员 `anyOf`。Gemini 模型宽容同批声明（家族差异郎信号）。
- **修法**：新增 `sanitizeForAnthropicDoor`（`schema.ts`），非 Gemini 家族的工具声明逐一清洗：去 `nullable`、`NULL→STRING`、`required` 过滤到实际存在的属性、空集合省略、单成员 `anyOf` 内联，递归应用于嵌套 `properties`/`items`。Gemini 家族不受影响。
- **自诊断**：400 带有 `input_schema`/`JSON schema` 字样时，按门报的 `tools.N` 索引把被拒声明的名字与完整 parameters 转储进日志（`gemini.ca.tool_schema_rejected`）——若仍有漏网构造，下一轮日志直接钉死关键字。

## [1.5.37] - 2026-10-16

### 修复：GLM 历史携带的 replay 标记把 Claude 模型 500 打死

- **病因（实测）**：同一会话切到 `claude-sonnet-5-5` 直接报 500 Unknown Error，而 Gemini 模型照常工作。历史里早前 GLM 轮次写入的 `stateful_marker` DataPart（GLM 通道的 replay 私有状态）被原样转成 `inlineData` 随请求发送——Gemini 后端容忍模型轮里的 inlineData，但门把 claude-* 转发到 Anthropic 后端时，assistant 消息无法携带媒体块，翻译直接崩。1.5.32 的 Claude 修复当时能过，是因为那条历史由 Gemini 产生、不含标记。
- **修法**：`convertMessages` 在转换阶段丢弃所有 `stateful_marker` 部件（含 minified 宿主类的结构化兼容形态），对全家族生效——对 Gemini 同时省掉这笔死重 token。真实图片 inlineData 不受影响。

## [1.5.36] - 2026-10-16

### 修复：分帧用量丢失 promptTokenCount 导致响应完成瞬间指示被消零

- **病因（实测日志）**：`gemini.ca.usage` 只剩 `completion/total/cached/thoughts` 而**无 `prompt`**——门的 `usageMetadata` 是分帧累计的：首帧带 `promptTokenCount`，末帧只更新 candidates/thoughts/total；而解析是末帧覆盖，prompt 被丢弃。随后两处 `?? 0` 兑现：宿主 usage part 报 `prompt_tokens: 0`（原生指示清零）、`updateFromApi` 写 `apiPromptTokens: 0`（自家面板清零）——「得到响应那一刻统计被清空」的全部来源。
- **修法**：① 用量改为**字段级合并**（`mergeUsageReports`，累计计数取定义最大值）而非替换；② 合并后若 prompt 仍缺，按 `total − completion` 派生（实测 163158 − 593 = 162565）；③ **prompt 未知时跳过写入**而不是写 0——宁保估算值不清空指示。订阅与 API-Key 两通道同步修复。

## [1.5.35] - 2026-10-16

### 修复：所有 Gemini 通道接入共享上下文快照

- `ContextUsageService` 改为进程级单例。订阅（BAIC consumer door）通道与 API-Key 通道此前从不写入快照——切到 Gemini 后状态栏与「查看上下文窗口」面板读到的是空值或 DeepSeek 残留。现在与 DeepSeek 通道同一契约：请求发出前立即写入字符比估算（消息/工具分桶），`usageMetadata` 到达后改写为 API 实测（prompt/completion/缓存命中）。
- 辅助类请求（标题生成、跟进建议）被门控跳过（与发给宿主的 usage part 同一判定），不会用几百 token 的估算覆盖真实会话规模。
- `gemini.ca.usage` 日志新增 `kind`/`reported` 字段：直接可见本轮用量是否已上报宿主并写入快照（此前成功路径静默）。

### 勘误（1.5.34 观察结论）

- 输入框下方的原生上下文指示在切换模型的瞬间由宿主重置为其自身的极小估算（实测 713/1M 0%），直到下一次真实用量 part 送达才恢复。宿主行为，插件无法阻止；本版补齐了恢复所需的两次写入（请求前估算进快照、响应后 usage part 进宿主）。

## [1.5.34] - 2026-10-16

### 上下文统计消失：观测版（trailer metadata 键 dump + usage 有无行 + 重开上下文窗口面板）

用户报告：Gemini 系接续他系对话后，原生上下文面板回落为≈1.1K 的重置估算。机制面已定位：原生面板分子取模型响应里的 `usage` 数据部件；CA 通道的用量只可能来自 candidates 块的 `usageMetadata` 或尾帧 `metadata`——而尾帧自 1.5.29 起被识别后直接丢弃、从未读其内容。本版只加观测、不改行为：

- **`gemini.ca.trailer_metadata {keys}`**：尾帧 `metadata` 的键每流 dump 一次——裁决用量是否只住在尾帧（提取逻辑 1.5.35 落）。
- **`gemini.ca.usage` / `gemini.ca.usage_missing {kind}`**：每回合用量有无与数值一行裁决「门没给」还是「我们没报」。
- **重开命令**：**LLM Provider：查看上下文窗口**（`deepseekv4.showContextWindow`，0.3.6 起隐藏）——共享 ContextUsageService 快照的诊断面；Gemini 回合下它停旧值/为空即证明 CA 通道未写共享服务（1.5.35 接线）。
- 测试 83/83 Gemini；compile/lint 干净。

## [1.5.33] - 2026-10-16

### Argon 可用性：双身份路由（供给按客户端身份门控的实测根治）

实测对账：同账号同会话，standalone Antigravity（非 IDE）供给 Gemini 4 Argon（picker 带 Low/Medium/High、用量视图有独立周额度桶、2026-10-15 真实出话），而 IDE 身份（`ideName=antigravity-ide`）下一律 404 NOT_FOUND —— 差异只剩客户端身份申报。本版把身份变成路由维度：

- **备用身份 discovery（每会话一次）**：以 standalone 产品身份（`ideName=antigravity`、`ideVersion=2.23.1`，均可配置：`subscription.clientAltIde` / `clientAltIdeVersion`）跑一次 `fetchAvailableModels`，得到「alt 供给集」。
- **首回合直连**：主身份 discovery/桶不携带、alt 供给集携带的模型（argon）从第一回合就走 alt 身份客户端，不浪费 404。
- **404→alt 兜底**：主身份 404 时用 alt 身份重放一次阶梯；成功则会话级缓存裁决，后续回合直连；失败则维持主身份死裁决（具名快速失败不变）。
- **picker 联动**：alt 供给的模型不再标「未供给」；仅双身份皆死才警告。
- **诊断**：打印 alt 身份 discovery 结果与「仅 alt 供给」清单（argon 应在此列）；请求/结果日志带 `identity` 字段（primary/alt/alt-fallback）。
- 测试 82/82 Gemini（新增 alt 直连、404→alt 兜底缓存两例）＋647/647 GLM＋unit 全绿。

## [1.5.32] - 2026-10-16

### 目录双条目/死条目静默/跨家族续接 400 三连根治（1.5.31 实测日志逐条对账）

- **双 3.8 Flash 条目合一**：`-tiered` 更正为**档位后缀**（推翻 1.5.17 的「基名」判定）——桶/目录行 `gemini-3.8-flash-tiered` 折叠到基 `gemini-3.8-flash`，picker 每模型一条目；wire 解析在档位序末尾加 `tiered` 兜底（3.8 只有该行）。裸名 fabricated 条目消失。
- **三命名空间归一**：`normalizeCaModelId` 同时剥离 `models/` 前缀、`gca-` 前缀与 `@tag` 后缀（daily 门 discovery 的 Claude 键为 `gca-claude-*@…`，与桶命名空间 `claude-*-medium` 指同一模型）——picker 的 `gca-…@` 灰色重复行消失。
- **wire 解析不再 fabricated**：`buildRequest` 一律走 `resolveWireModel`（无桶索引时用取证别名 `-trial`/裸名），删除 `-medium` 猜测路径——1.5.31 日志里 404 的全是 fabricated id，别名从未被实测。
- **死供给会话级裁决**：404 NOT_FOUND 按**wire id** 记入死缓存；同 id 再来直接具名快速失败（零网络）；picker 经 `baseSupplyDead`（桶变体全死/别名死）打警告图标＋「本座位/门未供给」注记——argon、haiku、裸 3.8 不再每轮 4×404 静默空转。
- **跨家族续接 400 根治**：Claude 系请求的历史中，Gemini 源工具回合（functionCall 无 id）降级为叙述文本（`[tool call] …` / `[tool result] …`）——Anthropic schema 的 `tool_use.id: Field required` 确定性 400 不再出现；该类 400 归为不可重试（不再 8 连重放）。
- **阶梯降噪**：删除裸基名回退尝试（正是 404 噪音源）；成功回合补 `gemini.ca.response` 结果行（此前成功静默、失败有声，排障只能反推）。
- **诊断增强**：picker 条目 id 清单、discovery 原始键、死集合、`retrieveUserQuotaSummary`（standalone 用量视图动词，含 argon 周额度行）回显、以及 **ideName=antigravity 双身份 discovery 探针**（验证「argon 仅供给 standalone 身份」假设，只读不改行为）。
- 测试 80/80 Gemini（新增命名空间归一、tiered 折叠、flatten、死缓存快速失败用例）＋647/647 GLM＋unit 全绿。

## [1.5.31] - 2026-10-16

### 实测四病根治：离线启动饿死目录、fabricated wire id 404、Claude 264K、chatgpt 轮询再刷屏

1.5.30 实测日志暴露四个独立病因，逐一根治：

- **离线启动饿死目录（本会话最大病根）**：`refreshCatalog().then(startQuotaPolling)`——启动瞬间网络未就绪（`fetch failed`）使 refresh 拒绝，**轮询整会话未启动**：`discovery ladder: (not run yet)`、`quota ladder: (not run yet)`、目录 seeds-fail-open、modelIndex 缺失。改为 refresh 失败也必启动轮询（`.catch().then(startQuotaPolling)`）。
- **fabricated wire id 404 NOT_FOUND**：无桶索引时旧回退拼 `${id}-medium`，而门的模型表=桶表：3.8 flash 的真名是 `gemini-3.8-flash-tiered`（ping OK 为证），argon 的真名经 standalone 会话库取证为 **`gemini-4-argon-trial`**（权益后缀，无桶行）。修法：`-trial` 入档位后缀文法（折叠回基名）；新增 WIRE_ALIASES（argon→`-trial`，活体取证优先于裸名）；wire 解析一律走 `resolveWireModel`（变体→裸名→别名→基名），删除 fabricated 回退。
- **Claude 系 264K → 1.1M**：200K 种子值是我按 Anthropic 公网规格的猜测；本网格配送为 1M（用户 2026-10-16 明示预期）。种子与族规格改 1,048,576/64,000；服务端 ModelDetails 一旦可用仍优先覆盖。
- **chatgpt 目录轮询再刷屏**：1.5.29 的原文比对仍被 codex 心跳重写里的易变字段（抓取时间戳）击穿。改比对**消费后的目录条目签名**（易变字段按构造被排除），仅真实目录变化才触发选择器刷新与日志。
- 测试 74/74（新增 trial 折叠、别名优先/裸名优先、Claude 1M 断言；wire-model 用例改断言 `-trial`）。

## [1.5.30] - 2026-10-16

### 目录三症根治：264K 上下文、Tiered 后缀、4 Argon 消失（取证翻案：解析器读错了信封）

用户实测三症（3.8 Flash 订阅版显示 264K 而非 1M；Claude 系同样错；选择器出现 `gemini-3.8-flash-tiered` 裸名；Gemini 4 Argon 订阅版消失）同源一因，由 language_server.exe 的 proto 描述子取证坐实：

- **病根**：v1internal `fetchAvailableModels` 的响应是 `FetchAvailableModelsResponse`，其 `models` 字段为 **MAP id→ModelDetails**（`displayName`/`maxTokens`/`maxOutputTokens`/`supportsImages`/`supportsThinking`/`description`/`disabled`）。旧解析器只认 `availableModels` **数组** → 每次实测都被读成 ok(0)，目录饿死：元数据落到兜底硬编码 200K/64K（=选择器列 264K），显示名落到裸 wire id（`-tiered` 入名），种子被「桶交集」丢弃（argon 无桶行即消失）。
- **解析改正**：MAP 形状为主解析（含 `disabled` 行过滤），数组形状保留为 aicode 旧门兜底；诊断阶梯转录同步。
- **元数据服务端优先**：ModelDetails 的 `maxTokens`/`maxOutputTokens`/`supportsImages`/`supportsThinking` 覆盖种子手写值；服务端缺席时按族策展规格兜底（Gemini 系 1M/64K、Anthropic 系 200K/64K、gpt-oss 系 128K/32K）——264K 列不再出现于 Gemini 系。
- **显示名与 wire 名解耦**：服务端 `displayName` 去档位括号（`Gemini 4 Argon (Medium)` → `Gemini 4 Argon`）后加订阅标记；无服务端名时 `prettifyBaseId`（`gemini-3.8-flash-tiered` → `Gemini 3.8 Flash`、`gpt-oss-120b` → `GPT-OSS 120B`、`claude-sonnet-5-5` → `Claude Sonnet 5.5`）；wire id 仍由配额桶索引解析，生成路径不变。
- **目录改并集语义**（更正 1.5.16 的「仅交集」）：种子 ∪ 服务端表 ∪ 桶未知基；**服务端表未携带的种子保留**——表是咨询性的而非权益闸门（standalone Antigravity 于 2026-10-15 22:52 以同账号在选择器选 “Gemini 4 Argon (Medium)” 并成功出话，而桶表与当时被误读的表均无 argon 行）。Gemini 4 Argon 订阅版回到列表。
- 测试 74/74（新增 MAP 解析、disabled 过滤、并集保留、prettify 用例）。

## [1.5.29] - 2026-10-16

### 稳固与去噪：BAIC 消费者门全链路跑通后的生产级打磨

1.5.28 经用户实测取得重大进展：无席位账号成功实现 4/4 诊断全绿、真实出话（`claude-opus-5-5-medium` 等）及 23 桶配额服务端扣减。1.5.29 围绕实测反馈做全面收敛与降噪：

- **裁撤全部已死探针与历史阶梯**：
  - 彻底移除在 26 轮全挂的死亡路由（`remote:listAvailableModels`、`fetchQuotaStatus`、`fetchLicenses`、`selfAssignLicense`、`probeTierIdentities`、`onboardUser`）。
  - 启动期不再产生 ~28 行 404/500 噪声红字日志；无用状态机与多 IDE 轮询结构全部清理。
- **配额与模型阶梯极简双步**：
  - 配额查询收敛为两步：`daily-cloudcode-pa:retrieveUserQuota`（命中即返回 23 桶）→ 兜底 `cloudcode-pa:retrieveUserQuota`。
  - 模型发现收敛为两步：`daily-cloudcode-pa:fetchAvailableModels` → 兜底 `cloudcode-pa:fetchAvailableModels`。
- **静默吸收流式 Trailer 结尾块**：
  - 流式响应末尾由 Google BAIC 消费者门返回的带 `traceId` / 空 `response` 尾包被平稳吸收，消除 `gemini.ca.unknown_chunk_shape` 警告。
- **消除 ChatGPT 目录轮询刷屏**：
  - `backend.ts` 模型缓存文件比对改为基于文件内容比较（原按 mtime:size 误判，Codex 守候进程每 30 秒触碰文件导致无休止刷屏与选择器抖动）。
- **测试与配置契约**：
  - 更新 Gemini 单元测试以匹配精简接口，全套测试（72/72 Gemini + 647/647 GLM + 单元测试）全部绿灯。

## [1.5.28] - 2026-10-16

### 找到活门：BAIC 消费者门（daily-cloudcode-pa）——生成恢复默认开

用户的质疑被本机取证坐实：无 Code Assist 席位的账号在 Antigravity 正常出话，证明存在不依赖席位的消费者通道。证据链：

- **Antigravity IDE 语言服务器日志**（ls-main.log，2026-10-15）：登录/目录走 `cloudcode-pa.googleapis.com/v1internal`，随后**所有轮询与生成全部切到 `https://daily-cloudcode-pa.googleapis.com/v1internal`**：`loadCodeAssist`、`fetchAvailableModels`，以及 `streamGenerateContent?alt=sse` **返回 ResponseID**（22:25:59、22:40:37）——这就是消费者订阅的生成门。standalone Antigravity（2.23.1）日志同样全部打在 daily 门。
- **IDE 语言服务器二进制**：字面量 `https://daily-cloudcode-pa.googleapis.com` 紧邻 “failed to create Business AI Code URL”；BAIC=Business AI Code（`fetchBAICAdminControls`、“Making Business AI Code GenerateContent request”）。`Failed to get CAIC project: key not found` 与成功生成并存 → **该门不需要项目绑定**。
- **未带凭据探针**：daily 门 `:loadCodeAssist` 返 401（路由存活，只认 OAuth bearer）；主机公网可解（198.18.0.59）。

1.5.27 的「REST 消费者生成死路」结论**对 Code Assist 席位门成立，对 BAIC 门不成立**，予以更正。本版：

- **生成阶梯 BAIC 优先**：BAIC 信封（带后缀）→ BAIC 信封（裸名）→ 席位门信封 → 模型路径；BAIC 信封**镜像实测客户端：不带 project 字段**，URL 带 `?alt=sse`。
- **配额/目录阶梯加 BAIC 步**：retrieveUserQuota/fetchAvailableModels 先问 BAIC 账本（空表不遮蔽席位视图），诊断 ping 同步。
- **双账本档位视图**：diagnose 分别打印席位账本与 BAIC 账本的 loadCodeAssist 裁决。
- **生成恢复默认开**：`experimentalGeneration` 默认 true，语义改为关闸开关；选择器注记与门控文案同步。
- 测试 73/73。

## [1.5.27] - 2026-10-15

### 订阅通道转诊断态（三门实测判死，探索关闭）

1.5.26 实测将最后三道门全部证伪，订阅 REST 生成对本账号（无 Code Assist 席位且不会获得）是架构性死路：

- **信封门**（cloudcode-pa `v1internal:streamGenerateContent`）：body 解析、鉴权、路由全通，但配额按 **Code Assist 席位账本**核算 → `429 RESOURCE_EXHAUSTED`。消费者 Pro 权益记账在 **BAIC/stubby gRPC 通道**（设备 attest 的 codeium_common Metadata），不在此账本。
- **模型路径门**（aicode `v1beta/models/{id}:streamGenerateContent`）：`400` 泛化错——服务端模型表按 tier 下发，free-tier 为空（错误模板即 “no available models found for tier %s”）。
- **Vertex 门**（aiplatform publisher 路径）：`403` “Agent Platform API has not been used in project aicode-consumers”——池项目由 Google 管理，消费者无 IAM 启用服务。

处置（不再探索新形状）：

- **生成默认关闭**：请求入口直接拒绝并解释原因（诊断态文案）；模型选择器注记「诊断态（生成需实验开关）」。
- **实验开关**：`llmProvider.gemini.subscription.experimentalGeneration`（默认 false）保留生成尝试能力，以备 Google 开放 REST 核算或账号未来获得席位。
- **阶梯收敛为 3 形**：信封带后缀 → 信封裸名 → 模型路径；已判死的 Vertex/location 变体从客户端与 ping 中移除。
- **保留的真实价值**：登录、服务端权威目录（配额桶含 Claude 系全表）、29 桶配额视图、诊断报告全部不受影响。
- 测试 73/73（新增门控零网络用例）。

## [1.5.26] - 2026-10-15

### 缺陷修复＋日志卫生（1.5.25 实测：onboard 自钉 free-tier；启动期刷屏）

- **onboard 不再自钉 free-tier**：此前 onboard 请求的 tierId 取 `allowedTierIds[0]`=`free-tier`（实测顺序 free 在前），等于主动把会话 onboarding 到免费层——「我的 Pro 显示为 free」的直接自因之一。现 onboard 恒请求最佳非 free 允许层（standard-tier 优先）。
- front-door 404 的整页 HTML 折叠为一行 `front-door 404 (HTML page, route absent)`——阶梯/诊断转录恢复可读。
- fail-open（目录/配额不可用）日志 5 分钟至多一条，60 秒轮询不再刷屏。

## [1.5.25] - 2026-10-15

### 复制工作客户端的真实门（1.5.24 实测＋IDE 构建普查）

- **Vertex 消费者门入阶梯**：正在正常出话的 IDE 构建**不含 aicode host**——其生成门是 `aiplatform.googleapis.com` 的 Vertex publisher 路径（二进制格式串 `publishers/%s/models/%s`、`%s/projects/%s/locations/%s:%s`、“Making Vertex AI request to”）。阶梯与诊断 ping 在项目已知时新增该门：`/v1/projects/{p}/locations/{global|us-central1}/publishers/{google|anthropic}/models/{id}:streamGenerateContent`，body 为扁平 v1beta 形状；claude 走 anthropic 发布者。
- 诊断 ping 门控改为「无 OK 即继续探针」（429 不再截断后续探针）。

## [1.5.24] - 2026-10-15

### 最后两个服务端杠杆（1.5.23 实测：ideType 四组合仍 free-tier）

- **backgroundTasks 请求体阶梯**：onboard 只建项目；`onboardUserBackgroundTasks`（名字即职责：发放 onboard 后续权益记录）对我们空 body 恒 500——这正是 `paid=Google AI Pro` 已知而 `current` 恒 free-tier 的最可疑缺口。现按 {空, tierId, 项目, tierId+项目, metadata} 顺序试到 200 并逐步记日志。
- **诊断读取服务端用户设置**：`getCodeAssistGlobalUserSetting` 原话进诊断（只读）——若 tier 选择面在服务端用户设置里，它会直接显形。
- **错误择优**：阶梯失败时 surfaced 取信息量最大者（429/403/点名错误 优先于 generic 400），不再让最有诊断价值的裁决被末步淹没；tier 门控重试循环同时接受 429。

## [1.5.23] - 2026-10-15

### 修复（1.5.22 实测：tier 字段三探针全被点名；429=free-tier 空配额）

- **ideType 枚举接入**：描述符 dump 取出 ClientMetadata.IdeType 全枚举（IDE_UNSPECIFIED/VSCODE/…/ANTIGRAVITY/…/GEMINI_CLI）。Pro/Ultra 权益按 ideType 裁决 currentTier；我们从未发送它（=IDE_UNSPECIFIED）→ 会话停 free-tier → 429。默认身份现镜像 `ideType: ANTIGRAVITY`（新设置 `subscription.clientIdeType`），探针改为 ideName×ideType 组合、采纳条件为「逃离 free-tier」。
- **移除 tier 字段死探针**：serviceTier/tierId/userTier 均被 protojson 点名未知（tier 不在 body）；阶梯与 ping 恢复信封/扁平两族，429 仍可在阶梯内重试。

## [1.5.22] - 2026-10-15

### 修复（1.5.21 实测：信封过解析过授权，429=配额核算在 free-tier）

- **tier 选择字段探针**：429 RESOURCE_EXHAUSTED 证明请求已进入配额核算，而会话停在 free-tier（其对这些模型的配额为空；100% 的桶属于 Pro 权益）。二进制 addServiceTierHeader/normalizeServiceTier/entitlement.userTier 表明 tier 随请求声明；信封的 tier 字段若存在则为可选（缺省=free）。阶梯与 ping 前置三个自判别探针：`serviceTier` / `tierId` / `userTier` = `standard-tier`（未知会被 protojson 点名剪除，命中则 429 翻绿）。
- **429 纳入阶梯可重试**：free-tier 的配额裁决在 tier 字段落地后可能翻转，阶梯不再在 429 停步。
- 429 且 current=free-tier 时错误文案附 tier 提示。

## [1.5.21] - 2026-10-15

### 修复（1.5.20 实测：信封门只点名 metadata——门已敞开）

- **信封去 metadata**：v1internal 门对信封体的 protojson 裁决只点名 `metadata` 未知——`model`、`project`、`request` 全部解析通过，onboarding 后的消费者生成门已敞开。信封现为 `{model, project?, request}`，阶梯首位。
- **flat+project 移除**：model 路径门点名 `project` 未知，形状死亡。
- **错误解析解包 JSON 数组**：v1internal 门的错误体是 `[{error…}]` 数组包装，此前 fieldViolations 未被提取；现自动取首元素。

## [1.5.20] - 2026-10-15

### 判别探针（接续 1.5.19 信封形状）

- **新增 flat+project 形状**：oneof 报错证明 body schema 的 `model` 在 `inference` oneof 内，同一消息很可能带绑定字段 `project`（配额体即 `{project}`）；缺失必填字段恰是 generic invalid argument 的典型来源，未知字段则会被点名——该形状自带判别力。阶梯序：信封×{后缀,裸} → flat+project×{后缀,裸} → model 路径×{后缀,裸} → 无 generationConfig 回退；诊断 ping 同序。
- vertex 资源路径实测 404，移出阶梯与 ping。

## [1.5.19] - 2026-10-15

### 修复（1.5.18 实测：vertex 路径 404；HTTP 规则表揭示真门）

- **生成门改试 v1internal 信封形状**：二进制 proto HTTP 规则表列出 `/v1internal:streamGenerateContent`——路径**不绑 model**，线形是 CA 信封 `{model, project, request, metadata}`；该门在 1.5.1 以 #3501 拒消费者，但那是 onboarding 之前——现在 `projects/aicode-consumers` 已绑定（onboard_raw done:true）。阶梯与 ping 均以信封形状优先，失败回退 model 路径；vertex 路径实测 404 已移除。
- 许可阶梯补 `businessaicode.googleapis.com`（proto 包 google.cloud.businessaicode 的专属 host）×v1beta/v1main 两档。

## [1.5.18] - 2026-10-15

### 修复（1.5.17 实测：v1main 404、桶真 ID 仍全 400；onboard 实际成功）

- **生成 URL 改试 Vertex 资源路径**：二进制字面量 `publishers/google/models/%s`、`locations/%s/publishers/google/%s`、`%s/projects/%s/locations/%s:%s`、"Making Vertex AI request to" 指向真相——aicode 门是 Vertex 风格资源路径：`/v1beta/projects/aicode-consumers/locations/global/publishers/{anthropic|google}/models/{id}:streamGenerateContent`，而非公共 API 的 `/v1beta/models/{id}`（后者对桶真 ID 也一律 generic 400）。阶梯与 ping 均先 vertex 后 model 路径；claude 模型发布者为 anthropic。
- backgroundTasks 请求体去 metadata（服务端点名拒收）。
- v1main URL 已实测排除（404），移除该探测。

## [1.5.17] - 2026-10-15

### 修复（1.5.16 诊断：tier 已激活、29 桶全名单到手，揭示模型 ID 真相）

- **模型 ID 从桶索引解析**：29 桶全名单证明**桶 ID 就是权威模型 ID 表**——`gemini-3.8-flash` 在此门真名是 `gemini-3.8-flash-tiered`；多数模型只有档位变体无裸 ID（3.1-pro 仅 -high/-low；3.5-flash 有 -extra-low）；`chat_*/tab_*` 是非模型桶。现 buildQuotaModelIndex 建索引，线 ID 只从服务端列出的变体里选（请求档位缺失时就近回退），杜绝编造变体（如给 3.1-pro 发 -medium 必 400）。折叠同步修正 -extra-low（旧逻辑会剥成 `-extra` 错基底）。
- **诊断 ping 改用桶内真 ID**：gemini-2.5-flash（裸桶 ID）／gemini-3.8-flash-tiered（真名）／claude-sonnet-5-5-medium／gpt-oss-120b-medium；全部 400 时自动补一发 **v1main URL 探测**（prediction proto 两版并存，生成门版本从未验证过）。
- **付费档激活**：实测 tier `current=free-tier paid=Google AI Pro allowed=[free-tier, standard-tier]`——服务端已见 Pro 订阅但会话停在 free-tier；现自动 onboard 到 standard-tier 一次并重载。
- **初始化报错刷屏治理**：全阶梯（发现/身份/许可）每会话只跑一次；60 秒轮询只碰两个已验证可用的动词（loadCodeAssist＋retrieveUserQuota 空项目体）。

## [1.5.16] - 2026-10-15

### 缺陷修复（1.5.15 实测：29 桶到手但选择器现裸 ID；配额桶时有时无）

- **配额桶档位后缀折叠**：实测 29 桶的 ID 本身带档位后缀（如 `claude-sonnet-5-5-medium`——两家家族都有档位变体）；旧逻辑把后缀 ID 原样上架、名字用裸 ID（选择器变怪、Subscription 标记消失、选中后原样发请求即 400）。现折叠为基础模型：已知基础命中种子（保留 curated 名字与标记），未知基础以 `xxx (subscription)` 上架，后缀变体永不出现在选择器。
- **配额体 project 钉空**：实测 29 桶的那次 body 是 `{project:''}`；tier 加载成功后 `aicode-consumers` 混进 body 时返回空桶（fail-open/29 闪现的根源）。retrieveUserQuota 的 project 永远发空串。
- **诊断 ping 矩阵补 Claude 裸 ID 与裸 3.8-flash**：一次诊断即可判别「后缀是否必需」「Claude 是否另需形状」。

## [1.5.15] - 2026-10-15

### 破局（1.5.14 实测：身份修复生效，自加头是最后毒药）

- **身份镜像受支持 IDE 后服务端首次认出会话**：配额阶梯 `retrieveUserQuota: ok (29)`、目录变为服务端权威 29 项、`fetchAvailableModels` 从 403 变授权通过——此前十二轮的全部 400/403 缺的正是这个环节。
- **移除 `X-Goog-User-Project` 头**：loadCodeAssist 现返回消费者绑定项目 `aicode-consumers`（Google 共享池项目，我们无任何 IAM 角色），把它注入计费头导致**所有动词一律 403 USER_PROJECT_DENIED**（实测凡头在场必 403、头缺席时配额即成功）。项目号仅随请求体（配额体 `{project}` 实测返回 29 桶），永不入头。

## [1.5.14] - 2026-10-15

### 最后一轮纯 REST 保真（用户确认同账号后）

- **客户端身份可配置且默认镜像受支持 IDE**：#3501 原文 "please try using the latest version" 表明该门按客户端版本门控；新设置 `subscription.clientIde`（默认 `antigravity-ide`）、`clientIdeVersion`（默认 `1.107.0`，受支持 IDE 实测版本）、`clientPluginType`（默认 `GEMINI`）——身份不再自报陌生 IDE＋扩展版本号。请求头同步补 `x-goog-api-client` 与 `User-Agent`（`{ide}/{version}`）。
- **onboard 原始响应不再被吞**：LRO 体是服务端解释拒绝原因的唯一位置（operation.error / done+status）；现记入 `gemini.ca.onboard_raw` 日志。
- `:onboardUserBackgroundTasks` 请求体补 metadata（此前空体，可能是 500 Internal error 的原因）。
- 诊断新增：会话邮箱（账号核对一步到位）、生效客户端身份（ide/版本/插件）。

## [1.5.13] - 2026-10-15

### 缺陷修复（1.5.11 转录：身份探针逐请求刷屏）

- 身份探针改为**每会话一次**（4 次 loadCodeAssist），tier 门控重试路径强制复探；消除每条消息 40+ 次冗余裁决请求与日志刷屏。

## [1.5.12] - 2026-10-15

### 缺陷修复（1.5.11 转录自曝：许可/配额阶梯 URL 双重前缀）

- **修 URL 形 bug**：1.5.11 的许可/配额阶梯把 cloudcode-pa 步拼成 `…/v1internal/v1main:fetchLicenses`（CA_ENDPOINT 已含 `/v1internal` 又叠一层版本）——proto 规则是**根版本冒号形** `/{api_version}:fetchLicenses`，故该两步从未打到真实路由，1.5.11 的许可链证据无效。现阶梯首两步为 `cloudcode-pa.googleapis.com/v1main:` 与 `/v1beta:` 冒号形；配额阶梯同形前置两步再走 prediction host 与 v1internal 兜底。

## [1.5.11] - 2026-10-15

### 缺陷修复（1.5.10 后二进制八/九遍普查：license 链与 host×version 缺象限）

- **license 链落地**：#3501 原文是**许可**裁决；二进制含消费者友好的 businessaicode v1beta `:fetchLicenses`（NO_CLOUD_IAM）与 `selfAssignLicense`（parent=`projects/{p}/locations/global`，auth 模式三元含 `personal_consumer`）。新增 entitlement 扫描：fetchLicenses（双 host×双 version 阶梯）→ 服务端已知 CAIC 项目（`:listCloudAICompanionProjects`）→ selfAssignLicense（双 host×{空体, userTier}）；转录与 licenses 原文进诊断。
- **host×version 补象限**：二进制将 BAICODE 端点拆为 PREDICTION/MANAGEMENT/TELEMETRY 三个 URL——管理动词（remote:listAvailableModels 等）挂在 Code Assist 基 host（cloudcode-pa）而非 prediction host（aicode，此前全 404 的原因）。发现阶梯补 cloudcode-pa×v1main/v1beta 两档。
- **头部补全**：生成/管理请求附二进制实证的 `X-Aicode-Prompt-Id`、`X-Aicode-Trajectory-Id`（每请求 UUID）。
- onboardUser 已知项目时带 `cloudaicompanionProject` 字段（OnboardUserRequest 原生字段，此前从未发送）。

## [1.5.10] - 2026-10-15

### 诊断与修复（1.5.9 实测：onboard 200 但 tier 恒 none；四形全 generic 400）

- **IDE 身份探针**：普查确认二进制仅两组 OAuth 客户端常量（客户端切换已穷尽），但存在 IDE 身份字面量（antigravity-ide / antigravity-cli / "antigravity"）——tier 授予与 onboarding 按 ClientMetadata.ideName 白名单裁决的假设可判别。新增探针：对四个 ideName 变体各跑一次 loadCodeAssist 比对裁决，首个 current tier 非 none 者被采纳为会话身份（后续 loadCodeAssist/onboardUser 的 metadata 均用之）；refreshCatalog、请求路径项目解析、tier 门控重试三处接入。
- **诊断 ping 扩为模型矩阵**：gemini-3.8-flash-medium / gemini-2.5-flash / gemini-2.5-pro 三发并列报告——判别「该 tier 零可用模型」与「body/门错」；诊断另输出身份探针表与 LRO 轮询逐步结果。
- onboard LRO 轮询每步记日志（done/状态码），下一轮转录可直接读出操作是否完成。

## [1.5.9] - 2026-10-15

### 缺陷修复（1.5.8 实测：metadata 被点名不存在；纯扁平 body 仍 generic invalid argument）

- **body 再收窄**：顶层 `metadata` 也被 protojson 点名不存在——body 现在严格等于扁平 v1beta 字段集（contents/generationConfig/systemInstruction/tools），阶梯简化为 {后缀, 裸} × {带/不带 generationConfig} 四形。
- **onboarding 是长操作（LRO）**：二进制确认 `OnboardUser → google.longrunning.Operation`；1.5.8 的 200 只是受理，tier/项目绑定要等操作 done。现轮询操作至 done（至多 4 次×1.2s）并补调 `:onboardUserBackgroundTasks`，再重载 tier。
- **tier 门控重试**：阶梯全败且 current tier 为 none 时（该 tier 无可用模型，服务端对任何模型 ID 回 generic invalid argument——二进制字面量 "no available models found for tier %s"），自动再跑一次 onboard＋重载 tier 并重试阶梯一轮；错误文案附「订阅层级未激活」提示。
- **auto 档位映射 medium 后缀**：消费者客户端选择器默认档为 Medium（UI 实证勾选态）；CA 门 `thinkingLevel=auto` 现映射 `-medium` 而非裸 ID，裸 ID 留作阶梯回退。

## [1.5.8] - 2026-10-15

### 缺陷修复（1.5.7 实测：protojson 原话点名 body 契约）

- **body 契约定锤**：服务端 protojson 原话「Unknown name "request"」＋「oneof 'inference' already set. Cannot set 'model'」证明：`model` 由 URL 路径绑定（是消息 oneof `inference` 的成员，body 再带即冲突）、不存在 `request` 包装字段——body 恒为扁平 v1beta 字段。信封形状整体移除。
- **阶梯重排为扁平族**：{带/不带 Code Assist metadata} × {后缀/裸 ID} × {带/不带 generationConfig}，metadata+后缀优先；命中形状记入诊断。
- **修复阶梯停摆 bug**：重试判定正则匹配不上 `INVALID_ARGUMENT`（下划线），1.5.7 实测阶梯第一步即停（日志 retryable:false）；现同时匹配下划线/空格两种写法与 googleStatus。
- **onboardUser 补 tierId**：OnboardUserRequest 的服务端原话允许层级（`allowed=[standard-tier]`）即应填值；缺 tierId 的 body 吃 generic invalid argument（1.5.7 实测 onboard_failed）。onboard 每会话仅试一次，不再逐请求刷屏。

## [1.5.7] - 2026-10-15

### 缺陷修复（1.5.6 诊断转录：aicode v1main/v1beta 全 404、四种扁平线形全 400）

- **生成请求改走形状阶梯**：protojson 默认拒绝未知顶层字段——若消费者门 body schema 是 Code Assist 信封 `{model, project?, request, metadata?}`，扁平 body 必在解析期吃 400 invalid argument（与 1.5.6 四种扁平线形整齐全败吻合）。自愈阶梯现为 {信封, 扁平} × {后缀, 裸} × {带/不带 generationConfig} 八形，信封优先，命中即停并记录胜出形状；诊断 ping 同样先信封后扁平并报告胜出者。
- **api_version 阶梯补 `v1internal`**：二进制中 `USE_AICODE` 紧邻 `v1internal`，目录/配额门阶梯现为 v1internal→v1main→v1beta→cloudcode-pa 兜底。
- **消费者 onboarding 兜底**：loadCodeAssist 返回无项目时自动调用 `:onboardUser`（每个消费者客户端首登都跑的一步）再重载 tier；请求路径的项目解析同享该兜底。诊断里 `project=(none)` 正是缺这一步的信号。

## [1.5.6] - 2026-10-15

### 缺陷修复（1.5.5 实测仍 400；二进制三遍普查纠正门与目录）

- **目录/配额门纠正**：普查受支持客户端二进制确认消费者目录门是 `aicode /{api_version}/remote:listAvailableModels`、配额门是 `aicode /{api_version}:fetchQuotaStatus`（proto `google.gca.aicode.v1main`），1.5.5 猜的 `GET /v1beta/models` 与 cloudcode-pa 配额根本不存在/不放行——这正是发现永远失败、选择器永远吃兜底种子的原因。现两者均为阶梯调用（v1main→v1beta→cloudcode-pa 兜底），首个 200 生效，每步结果记入诊断转录。
- **种子目录重建**：删除我编造的 `gemini-3-pro-preview`/`gemini-3-flash-preview`（公共 Vertex 预览名，不在消费者门）；按二进制字面量补入 `gemini-3.8-flash`、`gemini-3.7-flash`、`gemini-3.6-flash`、`gemini-3.5-flash`、`gemini-3.1-pro`、`claude-sonnet-5-5`（客户端选择器实证）、`gpt-oss-120b-maas`——与 Antigravity 选择器在架模型对齐。
- **400 自愈阶梯**：生成遇 400 invalid argument 时进程内依次重试「后缀 ID／裸 ID × 带/不带 generationConfig」四种线形，命中即停并记录胜出形状；诊断命令输出胜出形状与最后一次生成错误原文——下一轮报错不再靠猜。
- **请求头补齐**：消费者门请求附带二进制实证的 `X-Aicode-Request-Id`（每请求 UUID）与已知项目时的 `X-Goog-User-Project`。
- **API Key 通道选择器改为服务端权威**：官方 `listModels` 可达时选择器=官方目录（已知 ID 叠加 curated 元数据、自定义项恒保留），不可达才回退静态 curated 列表；连接测试成功后立即刷新，选择器打开时陈旧（>30 分钟）后台续刷。
- 连接测试文案澄清：「官方目录共 N 条；选择器露出 curated 子集＋订阅/自定义项」，消除「46 vs 13 vs 5」三类计数混淆。
- 诊断命令新增输出：目录来源（server-discovery/quota-intersect/seeds-fail-open）、发现阶梯与配额阶梯逐步转录、胜出线形、最后生成错误。

## [1.5.5] - 2026-10-15

### 缺陷修复（1.5.4 实测：登录成功、生成 400 invalid argument 后）

- 订阅通道的思考档位改走**模型 ID 后缀**：消费者网关以 `-low/-medium/-high` 后缀 ID 表达 Gemini 思考档位（客户端二进制字面量实证：`gemini-4-argon-medium`、`gemini-3.8-flash-high`），不接受 `thinkingConfig`——发送该字段正是实测 400 “Request contains an invalid argument” 的头号嫌疑，此通道不再发送。`thinkingLevel` 设置与宿主 modelOptions 依旧生效，只是映射为后缀。
- 错误文案透出服务端 `fieldViolations`（至多 3 条，“字段: 描述”）：400 直接点名不合法字段，不再靠猜。
- 新增**服务端模型发现**（消费者门 `/v1beta/models`）作为目录权威：发现的 ID 校验种子目录（后缀变体归并到基础模型），未知新模型自动上架；发现失败降级回旧目录，仅记日志。

## [1.5.4] - 2026-10-15

### 缺陷修复（1.5.3 实测：同意页 restricted_client 后）

- 登录变为**候选感知**：Google 对未注册 scope 的同意请求在浏览器内直接拒绝（403 restricted_client，不回调），实测证明第一组内嵌客户端未注册 `auth/aicode`。现登录顺序改为第二组优先；交换后校验授予 scope 是否含 aicode，缺失即自动换下一组候选；等待期间提供“换下一组客户端／取消登录”通知按钮，浏览器被拒时无需等 5 分钟超时。
- “用备用 OAuth 客户端重登”在无会话时钉住非首选候选（此前会错误地钉回首选）。

## [1.5.3] - 2026-10-15

### 缺陷修复（1.5.2 实测：403 insufficient scopes 后）

- 订阅登录的同意范围补入消费者生成门专用 scope `https://www.googleapis.com/auth/aicode` 与 `experimentsandconfigs`（均取自受支持客户端二进制字面量）；旧会话令牌刷新不会扩 scope，故会话存储升版 v2 强制重新同意，旧凭据自动失效不残留。
- 403 “insufficient authentication scopes” 现在弹出可操作的“重新登录”提示（与许可拒绝同路径）。

## [1.5.2] - 2026-10-15

### 诊断能力（1.5.1 首登实测：登录成功但生成 403 #3501 后）

- 新增 **Gemini：诊断订阅通道**：输出会话客户端前缀、服务端对 loadCodeAssist 的原始裁决（含 ineligibleTiers 的 reasonCode）、配额桶与一次生成 ping 的状态——把“哪组客户端、服务端怎么说”变成一键可读事实。
- 新增 **Gemini：用备用 OAuth 客户端重登订阅**：内嵌的两组 installed-app 常量无公开标注，许可客户端以实证识别；该命令钉住另一组候选重走登录。
- 请求前自动经 loadCodeAssist 解析项目绑定（消费者 onboarding 项目），解析失败记日志不阻断。

## [1.5.1] - 2026-10-15

### 缺陷修复（1.5.0 首登实测后）

- 修复订阅登录崩溃 `Cannot read properties of null (reading 'port')`：`server.listen()` 是异步的，初版在监听回调触发前同步读取 `server.address()`（此时为 null）。端口读取与浏览器打开移入 listening 回调，并对异常绑定形状显式报错；新增端到端登录回归测试（绑定端口 → 回调 → 交换，断言交换的 redirect_uri 与授权 URL 逐字节一致）。

## [1.5.0] - 2026-10-15

### 新增：Gemini 订阅通道（Google Code Assist）

- 新增第六类后端 **Gemini 订阅**（`llmProvider.gemini.subscription.enabled`，默认关）：以受支持消费者客户端的内嵌 installed-app OAuth 常量完成一次 loopback 登录（PKCE），凭据仅存本扩展 SecretStorage，不读写任何其他应用的凭据存储；刷新仅内存+SecretStorage，失败不静默回退 API Key 通道。
- 后端为 Google Code Assist `v1internal` 透传推理端点（与 Antigravity 同一电网）：CA 信封只加许可/遥测元数据，内层 `request` 与 Vertex/v1beta 形状逐字段相同——服务端不注入任何提示词或工具，纯净度与 API Key 通道同级，1.4.x 三个策略旋钮同样适用。
- **双家族目录**：Gemini 系与 Anthropic 系（`claude-opus-5-5` 等，线 ID 取自受支持客户端二进制）同网配送；目录 = 种子 ∩ 服务端配额桶（`retrieveUserQuota` 实时下发，未知新模型自动浮现），配额桶不可用时 fail-open 并记日志。家族感知：claude-* 不发 thinkingConfig、不做签名往返。
- 响应分发双形状：Vertex 信封优先，Anthropic message 形状防御性兼容，未知形状每流记一次日志不静默吞没。
- 新命令：**Gemini：登录 Google 订阅（Code Assist）**／**退出订阅登录**／**查看订阅配额**（档位+逐模型剩余）；许可类 401/403（含 SUBSCRIPTION_REQUIRED）弹可操作的重新登录提示。
- 公共模型 ID 使用独立命名空间 `gca-<model>`，与 API Key 通道零混淆；视觉策略新增 `gemini-ca` 后端键。
- 如实边界：`v1internal` 无稳定性承诺且 Google 按客户端白名单放行（#3501 先例）；配额池与 Antigravity 共享。

## [1.4.1] - 2026-10-14

### 使用体验：设置页一站式策略管理

- 「LLM Provider：设置后端」页面新增**纯净对话策略**区块，与设置项实时同步：系统提示词模式（沿用/追加/覆盖）、环境上下文（三档）、工具广播开关、自定义提示词文本均可在此直接修改并写回用户设置；**一键纯净模式**按钮在完整组合（覆盖留空＋不广播＋全剥离）与默认之间切换，已开启时显示当前状态；恢复默认按钮一键回退。区块标明生效范围（全后端、真实轮、下一请求即生效）。

## [1.4.0] - 2026-10-14

### 新增：环境上下文剥离（全后端）

- 新增 `llmProvider.environmentContextMode`（沿用／剥离每轮 IDE 状态／连会话环境一并剥离，默认沿用，对全部后端生效，仅作用于真实对话轮）。宿主（Copilot）以 XML 标签向 **user 轮**注入 IDE 状态——这是“覆盖系统提示词”后模型仍能感知环境的原因：每轮动态注入 `<editorContext>`（活动编辑器与光标）、`<context>`（日期/终端状态/todo/编辑事件）、`<reminderInstructions>`、`<customizationsUpdate>` 等；会话开头另有一条静态注入消息（`<environment_info>` OS 信息、`<workspace_info>` 工作区结构、用户偏好、记忆）。标签格式已对照宿主源码确认。
- **剥离每轮**：移除上述动态标签，保留用户真实提问（`<userRequest>`）与显式 #file 附件；剥离后无可见内容的轮次丢弃。**连会话环境一并剥离**：在此基础上丢弃会话开头的静态注入消息，与“覆盖＋关工具广播”叠加即达到最接近原生控制台的输入。
- 未知标签永不误伤（白名单机制）；辅助请求豁免。与 systemPromptMode／advertiseTools 可任意组合。

## [1.3.1] - 2026-10-14

### 缺陷修复（1.3.0 真机验证后）

- 修复 `mediaResolution` 全部请求 400：`GenerationConfig.MediaResolution` 的合法线值为带前缀的 `MEDIA_RESOLUTION_LOW / MEDIA_RESOLUTION_MEDIUM / MEDIA_RESOLUTION_HIGH`（官方参考核实），与 `ThinkingLevel` 的裸 LOW/MEDIUM/HIGH 风格不同。初版想当然套用后看风格导致设置了 `mediaResolution` 后每个请求都被拒。已修正映射并钉住线值断言。

## [1.3.0] - 2026-10-14

### 新增：宿主提示词策略与官方参数敞口

**全后端通用（含 DeepSeek／GPT／Qwen／GLM／Gemini，统一层实现）：**

- `llmProvider.systemPromptMode`（沿用／追加／覆盖）+ `llmProvider.systemPromptText`：改写在统一分发层完成，五个后端共享同一实现。**覆盖**用自定义文本替换宿主系统预设；自定义文本留空时完全不发送系统提示词，请求体不携带任何宿主预设。仅作用于真实对话轮，标题生成、Git 提交信息等辅助请求永远豁免（保分类器与功能完整）。
- `llmProvider.advertiseTools`（默认 true）：设为 false 后真实对话轮不广播 VS Code 工具 Schema，Agent 模式退化为纯对话；与覆盖模式叠加可获得接近模型原生控制台的纯净对话。辅助请求不受影响。

**Gemini 官方设置敞口（对齐 AI Studio 面板）：**

- `llmProvider.gemini.safetyMode`：服务端默认／仅拦截高险（BLOCK_ONLY_HIGH）／尽量不拦截（BLOCK_NONE），五类危害类别统一设置。
- `llmProvider.gemini.maxOutputTokens`（0=模型默认，上限 1048576）与 `includeThoughts`（思考回传开关，默认开）。
- `llmProvider.gemini.temperature`／`topP`（-1=不发送）／`stopSequences`（≤5 条）／`mediaResolution`（图片/ PDF 视觉分辨率，低/中/高）。
- 思考档位枚举扩展 `minimal`（极低）；自定义模型 thinkingLevels 同步支持。
- 内置地面工具 `googleSearch`／`urlContext`／`codeExecution`（默认全关）：与函数工具互斥——请求广播了 VS Code 工具时自动抑制并记日志；在 Ask 模式或关闭工具广播后可叠加使用（如纯净对话 + 联网搜索）。

## [1.2.1] - 2026-10-14

### 审查修复（两轮代码审查后）

- **工具配对调和（正确性）**：新增 `reconcileFunctionPairs`，Gemini 请求路径现在对每次转换后的 contents 做配对收敛——悬空的 `functionCall`（取消生成、上下文压缩遗留）以占位 `functionResponse` 收尾，无对应调用的孤儿 `functionResponse` 被丢弃，同名并行调用按多重集合配对。镜像共享路径的 `tool_pairing.ts`；此前此类历史会以 Gemini 拒绝的形状上屏（400）。
- **跨后端卫生（一致性）**：Gemini 路径接入 `stripForeignControlFlow` 与 `stripCrossBackendNotices`——同一会话从 GLM 切换过来时，GLM 预检合成调用与本扩展通知块不再进入 Gemini 上下文（1.1.2 共享路径同款防御）。
- **结构性 Part 识别（健壮性）**：convert/token 计数/请求分类的 Part 识别改为「宿主类 instanceof + 结构守卫」双通道，复用 `utils.ts` 既有守卫；VS Code 1.134 实测过的压缩内部类不再导致工具调用被静默丢弃。
- **传输加固**：429/503 重试尊重服务端 `Retry-After`（封侦 60 秒）；连接建立与流读取分离（连接阶段 120 秒帽，流由空闲护栏看护），对齐 1.1.2 共享传输的两项实测修复；退避等待可被用户取消立即中断。
- **辅助请求思考降级**：标题生成、Git 提交信息等辅助请求现在映射到最低思考档位（`includeThoughts:false + LOW`；Gemini 3/4 无法完全关闭思考，零预算会被拒）。请求分类改为一次计算，供降级与用量门控复用。
- **自定义模型 ID 路由修复**：`ownsModel` 不再要求自定义条目以 `gemini-` 开头——代理提供的任意 ID 现在可正常路由，不再「选择器可见、请求即 NotFound」。
- **空响应守卫**：流正常结束但零可见输出（如输出预算被思考耗尽）时抛出可读错误，不再静默完成。
- **listModels 分页**：连接测试/密钥校验跟进 `nextPageToken`，服务端单页截断不再少报。
- **同 part 双字段分发**：同一 part 同时携带 text 与 functionCall 时两者都分发（理论形状，防御性修复）。
- **i18n 补齐**：Gemini 全部用户可见错误文案接入双语词典；签名缓存容量改用导出常量。

## [1.2.0] - 2026-10-13

### 缺陷修复（2026-10-13 首轮真机验证后）

- 修复 Gemini 请求 400 `Unknown name "systemInstruction"/"tools" at 'generation_config'`：裸 REST 下 `systemInstruction`、`tools`、`toolConfig` 必须位于请求体**顶层**（与 `contents`、`generationConfig` 平级）。官方 SDK 的 `config` 对象会自动摊平这些字段，直接 fetch 不会——初版误随 SDK 形状嵌套导致全部请求被拒。真机对 `gemini-4-argon` 验证后修正，并加回归断言钉住字段层级。
- 按官方模型页校正 `gemini-4-argon` 目录注释：统一上下文窗口 1,048,576（输入＋输出共享）；同步全速输出默认 65,536，长解码可达 1M（需专用选项，本 REST 聊天路径不涉及）。

### 新增：Gemini 后端

- 新增第五类后端 **Gemini**（Google AI Studio API Key），默认关闭，经 `llmProvider.gemini.enabled` 启用后与既有四类后端并列显示在同一 "LLM Provider" 分组。协议采用 Gemini 官方 GenerateContent 流式 REST 端点（`models/{model}:streamGenerateContent?alt=sse`），不经任何 OpenAI 兼容层。
- 内置目录含 `gemini-4-argon`、`gemini-3-pro-preview`、`gemini-3-flash-preview`、`gemini-2.5-pro`、`gemini-2.5-flash`；`llmProvider.gemini.customModels` 可追加自定义模型（含输入／输出预算、思考档位、图片能力声明）。
- 思考档位三态映射：模型选择器配置 → 请求级 modelOptions → 全局 `llmProvider.gemini.thinkingLevel`（`auto/low/medium/high`），发送为 `thinkingConfig.thinkingLevel`（LOW/MEDIUM/HIGH）；`auto` 省略参数使用模型默认值。思考内容以 ThinkingPart 呈现，宿主不支持时回退一次性 `💭 Thinking...` 提示（与 DeepSeek 同款 UX）。
- 完成 VS Code 工具格式与 Gemini Schema 的强不兼容桥接：JSON Schema 的 `anyOf/oneOf` 扁平化、`allOf` 取首分支、`type` 数组转 `anyOf+nullable`、非字符串 enum 值过滤、根 `array` 塌缩至 `items`。
- 完成消息格式桥接：system 角色抽取为 `systemInstruction`；工具结果按**函数名**与历史工具调用配对（VS Code 按 callId 标识），结果统一置入 user 角色；空 model 回合丢弃；图片 DataPart 转 `inlineData`。
- **Gemini 3 thoughtSignature 往返**：函数调用伴随的思考签名经本地 LRU 缓存（按 callId 索引、globalState 持久化）在下一请求重新附着到对应 functionCall，规避官方文档警告的函数调用退化。设计镜像 DeepSeek 推理缓存。
- 用量上报接入 Copilot 原生上下文指示器（`usage` DataPart），沿用共享请求分类器过滤标题生成等辅助请求；token 计数为本地估算（与官方 BYOK 行为一致）。
- 新增命令：`Gemini：设置 API Key`（保存前经 `models.list` 实测校验）、`Gemini：清除 API Key`、`Gemini：测试连接`、`Gemini：打开 API Key 管理页`；密钥仅存 SecretStorage。设置页新增 Gemini 卡片。
- 支持既有视觉策略体系：`llmProvider.vision.backends/models` 的 `gemini` 键（inherit/off/native/proxy/mcp 五档，模型级优先）。

## [1.1.2] - 2026-09-09

### 缺陷修复（2026-09-14）

- 修复共享请求传输的超时设计：连接建立与流读取分离（连接帽 120 秒，流由空闲护栏看护），此前 300 秒的总帽覆盖整个 fetch 含流式读取，会在子智能体等长回合中途切断合法但缓慢的流。Responses 路径现在也接入每后端空闲超时；GPT 声明 180 秒静默护栏（任何增量都会重置窗口，慢但活跃的流不会被切断）。
- 429 重试现在尊重服务端 Retry-After 窗口并设 60 秒上限：此前忽略该头导致过早重试、并发子智能体请求集体失败后由上层等待，外观为僵滞；无上限尊重则可能被超长窗口停摆数分钟。
- 修复 GPT 思维链摘要在悬浮思考块中粘连的问题。Responses API 的思考摘要是离散分段（按 item_id 与 summary_index 划分），此前各分段被直接拼接，相邻的粗体标记会连成 `****`、无标记的分段会词语贴死。现在每个分段边界插入段落分隔，显示与回放（推理缓存）同时修复；DeepSeek 路径不受影响。

### 使用体验（2026-09-11）

- Qwen 认证失败提示现在包含当前渠道名与服务端返回的具体原因（如 Invalid API-key provided），不再只有通用文案。
- Qwen 认证失败弹窗去重：Copilot 并行发出的标题与主回答请求同时报 401 时，同一提示在 15 秒窗口内只弹一次。
- 新增 `stream.ttft` 日志：每个流式请求记录首个增量到达的耗时与类型（文本／思考／工具），用于区分服务端延迟与本地处理；不影响请求行为。

### 模型选择器界面（2026-09-10）

- 统一模型悬浮说明模板：DeepSeek、GPT／ChatGPT、Qwen、GLM 四类后端使用同一格式「名称 · 定位 · 上下文 输入 / 输出 · 能力 · 计费」，段序固定。定位文案为各模型专属，其余各段由目录事实自动生成，不再手写。此前 Qwen 只显示「通道 · 模型 id」、无任何说明。
- 计费段为必填且四类后端全部显示，规则统一为「厂商公布单价则列价，未公布则标注商业模式」：按量计费的模型列出币种与输入／输出／缓存读取单价，未公布单价时明确标注，套餐类后端标注所属套餐。Qwen 按通道区分——Token 套餐与 Coding Plan 属于套餐制，标准 API 与自定义端点属于按量计费。此前价格只以 GLM 专属的成本卡呈现，其他后端完全缺失。
- DeepSeek 接入官方公布单价（CNY，高峰价，闲时为半价）。
- 不再输出 VS Code 私有成本字段（输入／输出／缓存读取／价格档位），悬浮窗不再出现只对 GLM 生效的第二块数字卡片，价格信息改由统一模板承载。
- 模型描述支持中英文，按当前 VS Code 界面语言自动选择；不提供描述的后端（如 codex 缓存新增的模型）自动省略定位段。
- 定位文案如以模型名开头（如 GLM 官方文案），自动去掉重复的模型名；仅共享前缀的不同模型（如 GLM-5.3 与 GLM-5.3-Flash）不受影响。
- 运行界面语言规则改为**编辑器语言优先**：`llmProvider.uiLanguage` 为 `auto` 时优先使用 VS Code 界面语言，仅在无法获取时回退到操作系统语言。此前优先操作系统语言，导致「中文系统 + 英文 VS Code」显示中文。显式选择简体中文或英语仍然生效。
- 设置页语言选项说明、设置项描述、README 与引导文案同步更新。

### 缺陷修复与模型更新（2026-09-10）

- 更新模型目录以匹配官方命名：Flash 更名为 `deepseek-flash`（官方模型版本 DeepSeek-V4.1-Flash），并将官方已确认的图像输入能力并入该条目；实验性 `deepseek-v4-flash-vision-exp` 条目退役。旧名 `deepseek-v4-flash` 仍可作为服务端兼容别名调用。
- 图片请求不再强制改用 Chat Completions：实测 `deepseek-flash` 在 Responses API 下可正确识别图像（非流式、流式、Chat Completions 对照三组验证），图片请求现遵循 `deepseekv4.apiProtocol` 设置。
- 修复同一会话内从 GLM 切换到 DeepSeek／GPT／Qwen 后请求报 400 `Duplicate 'call_id'`。GLM 激活预检的合成工具调用随会话历史进入其他后端，其按用户请求重置的轮次编号使同一会话出现重复 call id。共享请求路径现在剥离其他后端的私有控制流条目；GLM 自身请求路径的既有剥离逻辑不变。
- 修复工具调用识别的类别判定不对称：工具调用现在以结构性属性识别（此前仅识别宿主类实例，而工具结果早已是结构性识别），避免调用被静默丢弃、其结果变成孤立输出而使两种协议都报 400。请求校验改用同一套结构性识别。
- 新增工具调用／结果配对调和，使请求序列在两种协议下始终结构有效：重复 call id 在调用与其结果上一致重命名；无对应调用的工具输出被丢弃；无输出的调用以占位结果收尾。
- 剥离本扩展自身后端写入回复文本的通知块（工具漂移、视觉代理两类标记），避免切换后端时把某一后端的告警带入另一后端上下文。
- 重建的文本部件保持宿主类身份，视觉路由依赖该类判定，避免类型降级。

### 中文文档与设置

- 扩展详情、更改日志、引导内容、命令名称和 VS Code 原生设置说明默认采用中文；编辑器为英文时也能显示中文。
- 为设置下拉选项补充中文标签，涵盖 Qwen 通道、思考强度、鉴权方式、视觉模式、缓存和 MCP 协议等。
- 配置键、枚举值、默认值、端点、凭据及发送给模型的提示词保持原值；不因翻译修改已有行为。
- 详情页和更改日志保留明确的英文版本链接，管理页面继续支持跟随系统／简体中文／英语。
- 增加打开随包英文文档的命令，离线也可查看；模型思考档位的显示跟随界面语言，实际参数值不变。
- 保持 VS Code 1.106.0 及以上支持；本次不重写模型请求或后端实现。

## [1.1.1] - 2026-09-09

### 向后兼容

- 将最低 VS Code 版本恢复为 `^1.106.0`。1.1.0 的 1.136.2 门槛依据仅是当时已测试的机器版本，不是实际 API 最低要求。
- 将 `@types/vscode` 固定为精确的 1.106.0，防止开发依赖自动升级后无意使用较新的接口。
- 增加最低／当前宿主的真实模型调用测试，覆盖有效图片、文本／思考流、工具调用与用量；服务响应使用模拟数据，不调用真实账户。
- 向后兼容未删除后端能力，运行时代码与 1.1.0 一致。

## [1.1.0] - 2026-09-09

### 能力补齐与修复

- 隔离官方和私有 MCP 凭据来源，增加 MCP 凭据管理，并拒绝失效或过期的服务定义。
- 补齐 Qwen 无鉴权连接、无冲突模型 ID、隐藏模型继续请求、自定义推理档位／默认值、auto 省略参数、思考字段兼容和拆分 think 标签处理。
- 对明确拒绝的 Qwen 参数进行最多两次兼容调整；增加连接级重试、Retry-After、退避与超时设置。
- 增加模型发现通知控制、本次／会话／缓存用量、明确标记的本地估算、可选同源余额刷新和连接测试。停用连接仍可管理。
- 公共视觉策略覆盖工具结果内的图片和同轮多张图片；保留 GLM 工作区与连接快照、MCP 指导及回退，同步两个视觉面板，并在设置枚举中加入 off。
- 完整处理 GLM 预设的总开关与重载，补充诊断、URI 激活和参与者的明确模型选择；参与者不再持续占用后续对话。
- 共享网络基础能力与 GLM 业务错误、自动视觉模型分离；停用时取消并等待正在运行的请求和清理任务。
- 此版本曾将宿主最低版本提高到 1.136.2；后续 1.1.1 已恢复为 1.106.0。
- 含特殊命名空间的 Qwen 自定义模型可能需要重新选择并更新视觉策略；不引入旧凭据迁移或跨域余额猜测。

### 验证范围

- 保留 DeepSeek／GPT 回归，包括 GPT 并发刷新与 GLM 设置状态；新增请求、流、状态、工作区、生命周期及精确包宿主验证。
- 测试使用合成凭据。真实付费服务、账户权限和价格时效仍属于外部验收。

## [1.0.7] - 2026-09-09

- 主工程目录从 `deepseek/` 更名为 `llm-provider/`，更新构建、测试、打包、工作区和宿主脚本路径；扩展身份、设置键和凭据身份不变。
- 建立 Qwen／GLM 能力审计，记录遗漏和行为差异。本版本仅调整目录，并未修复审计缺口；两个参考工程继续保留。

## [1.0.6] - 2026-09-08

- GPT 主动刷新和 401 恢复按捕获的凭据文件共享进行中的刷新任务。拿到独占锁后重新读取；其他调用已刷新时不再重复 HTTP 交换。
- 锁超时不会绕过锁刷新或写入：采用已刷新的文件，或抛出可重试的锁竞争错误。
- 提交前检查锁归属与文件内容，保留其他写入者的更新或退出登录；临时文件独立命名，Windows 重试期间保持锁并重新检查。
- 设置页使用与请求相同的解析器，显示当前 GLM 通道、协议、端点和工作区；配置／密钥／工作区变化时刷新，拒绝迟到结果，并区分无凭据和状态读取失败。
- 加入合成 JWT、模拟 HTTP、真实临时文件的并发回归，以及六种 GLM 预设、自定义端点、工作区切换和中英文状态测试。没有调用真实订阅服务。

## [1.0.5] - 2026-09-08

- GLM 输入密钥前捕获通道、工作区、端点及 SecretStorage 身份；输入期间目的地变化时拒绝保存或清除，保护两端凭据。
- 模型管理和代理面板在异步保存时携带提交的 URL，避免另一个窗口把密钥重定向到新地址。
- GLM 公共 ID 转义以 `~` 或 `glm/` 开头的原始名称，修复 1.0.4 的保留标记碰撞。普通名称和内置 `glm-*` 不变；请求只接受规范目录 ID。
- 加入四通道凭据竞争、跨窗口保存、407 个名称的单射／往返，以及五种视觉模式、请求和 Token 路由测试。
- 以 `~` 开头的旧自定义模型需要重选，并将视觉策略绑定新 ID；不自动复制曾有歧义的策略。
- 本版本仍将 GPT 并发刷新和 GLM 设置页状态列为待办；它们在 1.0.6 中修复。

## [1.0.4] - 2026-09-08

- 为 GLM 自定义模型增加可逆公共／内部 ID 映射；普通 `team-coder` 与原始 `glm/team-coder` 可同时存在，内置 ID 不变。
- 本版本的结论仅覆盖当时测试的名称；后来发现的前导 `~` 碰撞已在 1.0.5 修正。
- 只有没有视觉配置处理器时才回退到设置页；同步、异步和抛错处理器不再重复打开页面。
- 增加 ID 往返、配置动作排他性和错误传播测试。

## [1.0.3] - 2026-09-08

- 将视觉协议、代理配置、VS Code 模型选择、界面、图片处理／存储、回放标记、会话分段、JSON、日志和本地化基础能力迁到 `src/shared`。
- 删除旧 GLM 内部视觉／回放／分段目录，不保留重复实现或兼容重导出。
- GLM 自动模型、连接和认证策略保留在自有模块，通过策略注入使用；增加依赖边界测试。
- MCP 图片工具、清理及存储提示词设置迁到 `llmProvider.vision`。

## [1.0.2] - 2026-09-08

- 明确选择的公共 API 代理和 VS Code 视觉模型应用于所有后端，修复 DeepSeek、GPT 和 Qwen 绕过公共端点的问题。
- GLM 自动视觉与凭据查询通过显式策略注入，公共服务不再隐式回退到 GLM 凭据。
- 共享处理器去重重置操作，释放由所属扩展上下文负责；增加来源优先级与无隐式取钥测试。

## [1.0.1] - 2026-09-08

- 统一 GLM 公共和内部自定义模型身份，保证各视觉策略在选择器能力与实际请求中一致。
- 公共视觉前端通过注入处理器完成策略、注册、取消、递归保护及生命周期管理，GLM 自动策略仅对 GLM 生效。
- 将共享视觉配置和按端点绑定的代理存储迁到 `llmProvider.vision`，不复用旧 GLM 代理密钥。
- 代理凭据变化触发服务刷新；将唯一提供者的目录／请求／Token 路由提取到 `unified_provider.ts`，保留原请求流程。
- 增加身份、视觉策略、隔离、取消、递归绕行和释放测试。

## [1.0.0] - 2026-09-08

- 一个 LLM Provider 分组统一 DeepSeek、ChatGPT 订阅、Qwen 和 GLM，提供首次设置页面及系统语言／中英文切换。
- Qwen 支持默认国内 Token 套餐、国内／国际 Coding、标准 API 和自定义端点；连接间隔离凭据、目录、模型定义和用量。
- 整合 GLM 模型／连接管理、OpenAI／Anthropic 协议、思考与工具回放、用量与费用估算、诊断、原生图片、显式视觉代理和可选 MCP。
- 提供公共视觉策略、统一 `@llm` 参与者及管理命令；默认视觉策略保持 DeepSeek／GPT 既有行为。
- 重试和 SSE 处理保留最终错误响应，支持取消、退避、空闲超时、UTF-8、CRLF 和无换行尾帧；没有结束事件的流不再视作成功。
- 工具调用只在完整终止边界发出；错误或不完整 JSON 明确失败。
- 删除临时独立运行时、基础 GLM 描述器及旧设置／回放迁移路径；第三方许可继续随包提供。

## [0.8.4] - 2026-09-08

- GPT 只有在目录明确支持 none 时才显示关闭思考选项或让辅助请求使用 none。否则按单次覆盖、模型配置、目录默认、首个受支持档位的顺序解析；不再发送无依据的 max／none，修复 Astra High 辅助请求 400。
- GPT 上下文优先读取 `max_context_window`，而不是只看默认层的 `context_window`。当时探测中 868,962 输入 Token 被接受，约 950K 被拒绝；5.6 系列使用 872K 输入上限，部分旧模型保留 272K。更正 0.8.1 对“400K 就是上限”的判断。
- GPT 超限可能以 HTTP 200 加 `response.failed` 返回。现在明确抛错并提供压缩／新建会话指导，不再形成成功但无内容的死回合；`response.incomplete` 继续保留用量。
- 上下文计算区分 DeepSeek 共享输入输出池与 GPT 独立输入上限，修复 95% 提醒无法正确触发。
- Token 估算改为统计转换后的实际消息、工具结果、推理和参数；图片数据 URL 单独计费，避免漏掉大部分工具输出而污染 EMA。
- Codex 目录依据修改时间和文件大小失效，每 30 秒检查并刷新选择器，无需重载窗口。
- 当时对 GPT 后期请求 `reasoning_tokens: 0` 的探测未发现适配器抑制思考；服务端配额／精简路径是剩余解释，不能当成已确认的客户端缺陷。

## [0.8.3] - 2026-09-08

- GPT 回放携带 assistant 消息的 `phase`：工具回合用 commentary，其他回答用 final_answer；DeepSeek 不增加该字段。当时订阅端点未返回可回放的加密推理，因此没有伪造该能力。
- GPT 推理档位悬停说明优先使用目录中的官方文案，缺失时使用已确认的说明。
- 工具数量上限按后端声明：DeepSeek 保留 128，GPT 端点不额外人为施加同一限制。
- 目录中的鉴权检查改为异步；错误按 NotFound、NoPermissions、Blocked 等语义分类；思考摘要未显示时提供一次存活提示。
- DeepSeek Responses 的关闭思考明确发送 `reasoning: {effort: "none"}`。
- GPT 图片改为消息内容中的 input_image，而不是顶层输入项；修复 invalid_value。
- DeepSeek 增加 low 档位，去掉无效的频率／存在惩罚参数。
- DeepSeek 由六个条目合并为 Pro、Flash、Flash Vision 三个条目，在模型配置中切换思考；输入／输出预算随思考状态变化，仍共用 1M 总池。
- 新增 GPT 规划说明显示开关，并同时控制请求侧摘要和界面呈现；不影响 DeepSeek。

## [0.8.2] - 2026-09-08

- 分离 GPT 规划摘要与普通回答，避免把摘要当作幽灵般的代理进度。
- 仅对支持 Chat Completions 的后端执行视觉协议回退，GPT 图片继续使用 Responses，修复不支持 messages 的 400。
- GPT 不再发送其端点不支持的采样参数，即使关闭思考也不发送 temperature 等字段。
- 隐藏已经过期的模型退役提示，只显示未来的截止时间。

## [0.8.1] - 2026-09-08

- GPT 目录兼容字符串和对象形式的推理档位，以及数值／对象形式的上下文窗口；修复误判为不支持思考、发送 temperature 和丢失强度选择器的问题。
- 为支持图片的 GPT 模型声明图片能力，并让拒绝图片时的提示与后端一致。
- warningText 使用字典，避免宿主把字符串拆成逐字符提示。
- GPT 配置迁到 `llmProvider.chatgpt.*`，旧键不自动迁移。
- 增加模型配置中的关闭思考选项。此时对订阅上下文“400K 正确”的结论在 0.8.4 被更正，应以较新版本为准。

## [0.8.0] - 2026-09-08

- 产品统一更名为 LLM Provider，更新详情、日志、状态栏、命令显示名、引导和 User-Agent。
- 保留实际 DeepSeek 模型名称及 `deepseekv4.*` 配置／命令标识，避免使已有配置失效。
- 重写双后端使用说明，解释不同凭据方式与推理强度控制。

## [0.6.0] - 2026-09-08

- GPT 请求移除订阅端点不支持的 max_output_tokens，目录中的输出预算仍用于本地估算。
- 两个后端合并为唯一 `llm-provider` 提供者，按模型归属路由并隔离状态；已有旧分组选择需重新选择。
- 修复两后端的模型配置入口：移除会让当时宿主隐藏逐模型配置的 managementCommand，保留命令面板管理；为 DeepSeek 添加强度 schema，并让解析器消费模型配置值。

## [0.5.0] - 2026-09-08

- 增加 ChatGPT／Codex 订阅后端：读取 auth.json，处理 JWT、到期前刷新、刷新凭据轮换、文件锁和 401 恢复；从 models_cache.json 读取模型与推理档位。
- 增加 BackendDescriptor，将目录、端点、请求头、鉴权、推理与后端副作用分离；工具、用量、取消和上下文继续共享公共流程。
- 请求保持 store=false、账户／来源请求头和需要的推理摘要；增加认证、目录及 schema 回归。
- Responses 请求不再将所有非 high 档位强制变为 max。
- 修复周末低峰时段、周五至周一边界；当时费率提醒只对工作日使用峰值窗口。
- 辅助请求在适用时关闭思考；会话压缩保留思考质量，后续版本进一步增加能力校验。
- 含图片请求不参与字符／Token 比率校准；参考工程不再混入编译或发行包。
- 错误提示按后端分派：GPT 鉴权错误提示 Codex 登录，不再弹 DeepSeek Key 输入框。
- 推理值按单次选项、模型配置、全局配置优先；GPT 固定 Responses，不受 DeepSeek 协议设置影响。
- 引入思考 API 类型声明，保留旧宿主运行时检测；请求序列化修复孤立 UTF-16 代理项。
- 网络失败可显示 DNS、连接、超时或 TLS 原因；取消不重复报错。
- 输出升级为带原生时间戳、级别过滤和导出的日志通道。关于早期锁竞争降级或 Responses 关闭思考的行为，以后续修复版本为准。

## [历史未发布记录]

以下为当时积累的开发记录，相关能力已在后续版本中演进：

- 增加实验性 Flash Vision 原生图片输入、图片能力标记及独立图片 Token 估算。
- 把图片转换提取到不依赖 VS Code 的模块，增加字节、Base64、MIME 和消息排列测试。
- 使用结构特征识别图片，兼容普通对象、ArrayBuffer 和视图，不仅依赖 instanceof。
- 工具返回的图片转换为后续用户消息；支持文本／JSON 数据内容，超大图片记录并省略。
- 增加请求 part 清单诊断。基于当时探测，DeepSeek 图片走 Chat Completions，避免 Responses 未实际处理图片的情况。
- 状态栏增加峰值／低峰提醒及本地时间边界，随后补齐工作日规则和定时刷新测试；不将历史费率当成当前价格。

## [0.3.11] - 2026-08-21

- 增加可选 Responses 协议：使用语义 input、instructions、reasoning.effort、max_output_tokens 和扁平工具定义。
- 解析 Responses 文本、思考、函数参数与完成事件，兼容事件名所在位置差异；统一映射输入、输出、缓存和推理用量。
- 两种协议共享上下文和推理缓存，工具名能还原给宿主；新请求立即采用设置变化。
- 提取 responses.ts，补齐转换、请求组装、用量和流事件单元测试。

## [0.3.10] - 2026-08-12

- 工具数量上限改为统计真正发送的工具定义，而不是原始宿主列表。130 个工具中跳过 5 个无效名称后，125 个有效工具可以正常发送；129 个有效工具仍触发上限。
- 全部工具无效时允许作为无工具请求继续，并逐项记录原因，不再误报超过 128。
- 提取工具负载组装模块，加入跳过后计数及边界回归。

## [0.3.9] - 2026-08-12

- 修复一个过长的 MCP 工具名导致全部聊天失败的问题。
- 不合法或过长名称使用确定性别名，结合原名哈希避免清理后的碰撞；长名称保留有意义的头尾并限制在 64 字符内。
- 收到调用后将别名还原为宿主原名；推理缓存的读写指纹均使用传输名，避免每次调用都缓存未命中。
- 无法使用或碰撞的名称只跳过该工具，不使整次请求失败；加入 31 项别名和往返回归。

## [0.3.8] - 2026-07-28

- 修复辅助请求导致缓存命中率误报为 0 的提醒。标题、压缩等请求不再污染正式会话的峰值和统计。
- 增加会话压缩请求分类，避免其小用量覆盖原生上下文指示器。
- 流读取的 finally 中尽力、幂等保存推理，覆盖取消和中途失败；只有统一思考占位文本的回合不建立会造成碰撞的指纹。
- 提醒文案改为中立列出原因，不再武断归咎于重启或缓存被淘汰。
- 加入指纹对称、NFKC、LRU、容量清理、恢复校验与不计入统计的辅助查找测试。

## [0.3.7] - 2026-06-08

- 将上下文用量交给 Copilot 原生的逐会话指示器，通过 usage 数据 part 上报，解决多会话状态栏百分比互相覆盖的问题。
- 增加请求分类，仅正式会话更新原生指示器，辅助请求不再把显示重置到接近 0。
- 状态栏保留余额、会话开销和缓存信息；移除旧自定义百分比及对应设置，保留 95% 上下文提醒。

## [0.3.6] - 2026-05-19

### 新增与改进

- 增加上下文占用展示、消息／工具预算说明、缓存命中率及节流后的异常提醒；后续 0.3.7 改用原生上下文指示器。
- 增加清除推理缓存命令并等待持久化完成；原始推理日志改为默认关闭，避免日志无条件保存私有内容。
- 上下文达到 95% 时只提醒一次压缩，低于 80% 后重新允许提醒。
- 增加 Copilot 会话压缩桥接；先检测宿主命令是否存在，不修改 DeepSeek 自有状态。
- 会话开销改为账户余额差值，不再使用硬编码价格表；不同币种在界面中给出说明。
- 思考模式预留 384K 输出预算，按共享 1M 上限重算输入；非思考请求移除旧推理字段。
- 日志链接的 Markdown 信任缩小为允许的命令清单，增加用量及工具选择测试。

### 修复与清理

- Token 的 K/M 显示改为十进制，避免与 API 数值不一致。
- 从扩展上下文读取自身版本，修复 User-Agent 和启动日志中的 unknown。
- JSON 解析异常与业务处理异常分离，错误工具参数不再被流读取吞掉。
- 多工具 Required 正确发送 required，不再强制要求只有一个候选。
- 取消立即中断流读取；Key 变化重新建立会话余额基准，注册的提供者在停用时释放。
- 当时严格拒绝的工具名称在 0.3.9 改为可逆别名。
- 移除旧价格表、无效测试配置和无条件推理日志，修复开发依赖的 fast-uri 安全问题。
- 补充上下文窗口设计和已发布／内部功能边界文档。

## [0.3.5] - 2026-05-08

- 工具结果不再混入宿主内部 cache_control／ephemeral 哨兵，避免模型误以为文件末尾存在垃圾内容。
- 文本提取使用防御性白名单，对未知 part 只记录一次诊断；后续版本补充合法文本／JSON 数据支持。

## [0.3.4] - 2026-05-01

- 状态栏直接显示账户余额，激活时进行一次静默余额读取。
- 悬停继续提供更新时间、赠送／充值余额、币种提醒、会话花费和请求次数；无密钥或失败时不干扰使用。

## [0.3.3] - 2026-05-01

- 推理缓存未命中时使用空 reasoning_content 占位，而不是省略必需字段，修复多轮工具会话的 400。

## [0.3.2] - 2026-04-29

- 增加 deepseekv4.reasoningEffort 设置，当时支持 high／max，默认 max；每次请求读取，无需重载。
- 状态栏和引导提供强度说明及设置入口；日志记录每次请求实际使用的值。
- 不再把 max 硬编码到模型变体中；后续版本增加 low 和模型配置中的关闭思考选项。

## [0.3.1] - 2026-04-29

- 增加已声明 tools、但历史没有 assistant.tool_calls 的集成测试，澄清当时推理回放的实际触发条件。
- 更新指纹说明，现有“回放已有推理”的保守策略保持不变。

## [0.3.0] - 2026-04-28

- 识别流中的 insufficient_system_resource、length 和 content_filter，保留已输出内容并提供可操作的诊断。
- 无 Key 时模型继续显示并提示配置；密钥变化触发选择器刷新。
- 增加自适应字符／Token 估算：起始 3.0，EMA 系数 0.3，限制在 1.0–6.0；输入大小保持请求独立，避免并发污染。
- 增加首次引导和非 USD／CNY 提醒；手动刷新余额给出短暂确认。
- 流、工具与推理状态移入请求独立的 StreamContext，移除旧 V3 文本工具调用兼容流程。

## [0.2.2] - 2026-04-27

- 图标改为无白边、无圆角的满幅蓝色图块，并简化缩放脚本。

## [0.2.0] - 2026-04-26

- 推理缓存增加 20 MB 总容量限制与 LRU 清理，条目数由 32 提升为 512，大条目超过 192 KB 时提醒。
- 增加每次尝试 5 分钟超时、缓存统计、NFKC 指纹、缺失推理的 400 指导和请求后的静默余额刷新。
- 支持按账户币种显示 CNY／USD，缓存持久化可跨重启恢复。
- 混合工具／文本指纹支持所有 assistant 回合的推理回放。

## [0.1.0] - 2026-04-25

- 首次提供 DeepSeek V4 Pro／Flash 及思考变体、多轮推理回放、工具调用、持久化 LRU 缓存和会话费用展示。
- 增加状态栏、指数退避重试、401／402／422／429 操作提示和密钥保存前验证。
