# OpenAI 订阅接入方案（综合模型适配器）

- Status：**计划（调查穷尽，待开工）**（2026-09-07 立项，2026-09-08 定稿）
- 载体：本扩展（deepseek-v4-vscode-chat）演进为多 backend 综合模型
    适配器；GPT 订阅（ChatGPT Backend）作为第二个 backend 并入
- 裁决链：InsightOS 会话 2026-09-07——纯订阅直连路径裁决 → 综合
    适配器载体采纳；vendor `insight-codex` 保持（已存会话零中断）；
    InsightOS 内置 `extensions/chatgpt-provider/` 于本方案 E2E 通过
    后删除（已 git add 快照，AuthManager 与思考块修复是移植源）
- 文档合并：`docs/纯订阅直连路径.md`（Tech-Spec，307 行）已于
    2026-09-08 溶解并入（合规边界→§7、验证矩阵→§6、错误语义→
    §3.2、回退预案→§7.3）；历史原件存档于 InsightOS
    `docs/specs/active/10.纯订阅直连路径`
- 证据来源：probe 实证（InsightOS spec 10）+ 官方文档（Context7
    库 `/websites/developers_openai_api`、developers.openai.com/codex/
    auth、learn.chatgpt.com/docs/models）+ openai/codex 源码检索；
    另含 **fork 宿主机制一手核实**（configurationSchema 回传通道/
    proposal 门/ThinkingPart 签名，§2.8）；逐条锚点见 §2 与 §9。
    官方文档站支持 URL 追加 `.md` 获取纯 Markdown（llms.txt 索引）
- 调查覆盖：src/ 17 文件 100% 精读至末行（provider 2694 行全文），
    以及 package.json 与 ARCHITECTURE.md 全貌；正文不再逐条标注发现
    时间，所有内容均经上述通道核实

---

## 1. 目标与裁决

1. **能力完整发挥**：GPT 系列模型经本扩展注册后，工具气泡、
   可折叠思考块、effort 档位、用量上报与 DeepSeek 系列同等级 UX。
2. **协议保真度**：OpenAI 官方 Responses 语义不得被 DeepSeek
   变体削足适履；发现缺口即在共享层/官方分支补强。
3. **双向兼容铁律**：GPT 补强不得影响或破坏现有 DeepSeek
   Harness；经本扩展注册的**任何模型**选择即全能力可用。
4. **单一维护源**：一个扩展、一套工具桥与 UX 管线，多 backend
   共享核心。

## 2. 官方协议契约（外部事实）

### 2.1 端点与请求头

- 端点：`POST https://chatgpt.com/backend-api/codex/responses`
  （probe 实证；codex-rs 源码钉死拼合——chatgpt_base_url 默认
  `https://chatgpt.com/backend-api` + `ResponsesEndpoint::path() =
  "/responses"`，`codex-api/src/endpoint/responses.rs`）。
- 头：`Authorization: Bearer <access_token>`；
  `ChatGPT-Account-Id`（HTTP 头大小写不敏感）；`originator:
  codex_cli_rs`（源码默认值 `default_client.rs:40`；一方白名单
  `codex_atlas`/`codex_chatgpt_desktop` 不采用——低调原则）；
  UA 官方模板 `{originator}/{version} ({os_type} {os_version};
  {arch}) {terminal_ua}`。覆盖类环境变量（
  `CODEX_INTERNAL_ORIGINATOR_OVERRIDE` 等）存在但不消费。

### 2.2 请求体与 reasoning 参数

- 体：`{model, store:false(强制), stream:true, instructions?,
  reasoning:{effort, summary:'auto'}, input[]}`。
- `store:false` 缺失 → 400 `"Store must be set to false"`（probe）。
- `reasoning.summary:'auto'` 缺失 → 服务端零思考事件（probe；
  effort 再高也无块）。summary 官方值 `auto/concise/detailed`，
  `auto` = 模型可用的最详细 summarizer。
- effort 官方枚举超集：`none/minimal/low/medium/high/xhigh/max`
  （支持因模型而异）。**Ultra 是选择器模式，不是线上 effort**。从 1.5.100 起，仅当目录列出 `ultra` 时才加入普通及 Fast 模型的选择器。按 Codex 的 `resolve_reasoning_effort` 先取有效的 `multi_agent_reasoning_effort`，否则依次取 `max`、最后一个普通档、`medium`。只对有 `task` 的主会话候选追加委派提示；排除已识别的子任务、标题、摘要和 Persistent。宿主未传子任务标识时，依赖提示中的主代理限制和宿主权限，不能保证实际调度。
- system 通道（1.5.106 修订）：与 Codex 0.177.4 `BaseInstructionsFragment` 一致，GPT 订阅请求把提取后的系统指令作为首条 `developer` 消息放入 `input` 并移除顶层 `instructions`，HTTP 与 WS 预热共用同一缓存前缀，同时附带 `x-codex-routing-hint` 头（2026-12-14 合成对照证实顶层 `instructions` 导致整段系统指令未计入 `cached_tokens`，移入首条 `developer` 后缺口由 2,070 降至 3）。DeepSeek Responses 保持顶层 `instructions` 不变。

### 2.3 SSE 流事件与 usage

| 事件 | 载荷字段 | 语义 |
| --- | --- | --- |
| `response.reasoning_summary_text.delta` | `item_id, output_index, summary_index, delta, sequence_number` | 思考摘要增量（GPT 思考块来源） |
| `response.reasoning_text.delta` | `item_id, output_index, content_index, delta, sequence_number` | 原始思考文本增量（同为官方事件；DeepSeek 后端只发此事件） |
| `response.output_text.delta` | `item_id, output_index, content_index, delta, sequence_number` | 正文增量 |
| `response.completed` | `response.usage`（四字段，见下） | 终态含用量 |

- 两者**都是官方事件、语义不同**（摘要 vs 原始思考）——共享层
  双 case 同 dispatch 是官方正确姿势，非 DeepSeek 变体兼容。
- usage 官方形状：`{input_tokens, output_tokens,
  output_tokens_details:{reasoning_tokens}, total_tokens}`。
- failed/incomplete 事件为容错终态（现状共享层已 log 不抛）。

### 2.4 工具调用流模式

1.5.105 起，GPT 订阅请求按 [Codex 的函数定义](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/tools/src/responses_api.rs#L169)在每个函数工具上显式发送 `strict: false`，不放在 `parameters`、`tool_choice` 或请求根节点。[Responses 指南](https://developers.openai.com/api/docs/guides/function-calling#strict-mode)说明，省略该字段时服务端会尝试严格化兼容的 schema，而不是无条件对所有工具启用严格模式。非严格模式允许按声明省略可选字段，不保证模型每次都省略，也不改变宿主的参数校验、上下文档位或授权。

官方三段式（function-calling 指南）：`response.output_item.added`
（`item.type==='function_call'`，含 `id`/`call_id`/`name`/
`arguments`）→ `response.function_call_arguments.delta`（按
output_index 累积）→ 回传 `function_call_output` 以 **`call_id`**
配对。本仓库共享桥已满足：流侧 provider.ts:2267/:2277、回传侧
responses.ts:194/:220——GPT 分支天然对齐。

**reasoning item 回传（官方要求 vs 现状缺口）**：工具循环中
assistant 轮 reasoning item（含 `id` + `encrypted_content`，
store:false 下服务端返回密文）按官方协议需原样回传以延续思考
上下文。现状两条路都不覆盖：流侧 `output_item.done` 只处理
function_call（reasoning item 丢弃）；回传侧
`messagesToResponsesInput` 生成 DeepSeek 形状（summary_text，
无 id）。

**缺口定位已精确化（§2.8 宿主核实）**：缺的不是"存储"——core 已
内建 thinking 跨轮闭环并把 id/metadata 原样送回 provider；断点在
我们自己：`emitReasoningChunk`（provider.ts:2144）只
`new ThinkingCtor(chunk)` **单参数上报**，id 与 encrypted_content
从未进入 core。故方案从"自建实例级 Map（~80 行）"下修为：流侧
三分支构造上报（15-25 行）+ 回传侧注入（`messagesToResponsesInput`
加**可选参数**，DeepSeek 传 undefined 字节零变化；约 20-30 行，
注意 reasoning item 须位于其所属 assistant 轮的 function_call items
之前）——合计 **40-55 行**。**一期仍不透传**（与旧 chatgpt-provider
同水位，纯文本多轮已 probe 验证 OK），步骤 4 工具循环 E2E 观察
降智/400；一旦触发即按上述已知成本补，无需再调查（§8 问题 7）。

### 2.5 认证协议（codex-rs 源码钉死）

| 事实 | 锚点 |
| --- | --- |
| `CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann"` | `login/src/auth/manager.rs` 常量（与 probe 一致） |
| 刷新请求 POST JSON `{client_id, grant_type:"refresh_token", refresh_token}` | `RefreshRequest`（JSON 非 form） |
| 刷新响应 `{id_token?, access_token?, refresh_token?}` 三字段皆可空 | `RefreshResponse`；refresh_token 轮换即持久化 |
| 官方刷新节奏：每 8 分钟检查 + 过期前 5 分钟窗口 | `TOKEN_REFRESH_INTERVAL=8`、`CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_MINUTES=5` |
| 401 恢复状态机：Reload（重读磁盘容忍他进程刷新）→ RefreshToken → ExternalRefresh → Done | `UnauthorizedRecoveryStep`（ExternalRefresh 不适用我们，取前两步） |
| refresh token 过期官方文案："Your access token could not be refreshed because your refresh token has expired. Please log out and sign in again." | `REFRESH_TOKEN_EXPIRED_MESSAGE` |
| auth.json 形状 `{OPENAI_API_KEY?, tokens?:{id_token, access_token, refresh_token, account_id?}, last_refresh?, auth_mode?}` | `AuthDotJson` 及测试 fixture |
| account_id 双来源：`tokens.account_id` 优先，缺失回退 id_token JWT claims | `get_account_id()` |
| JWT claims 命名空间 `https://api.openai.com/auth` → `chatgpt_plan_type/chatgpt_user_id/chatgpt_account_id` | 测试 fixture JWT |
| 凭据三模式 `cli_auth_credentials_store = file\|keyring\|auto`（keyring 下 auth.json 不存在） | Codex auth 官方文档 |
| `CODEX_HOME` 控制主目录（默认 `~/.codex`）；CLI 与 IDE 扩展共享登录 | Codex auth 官方文档 |
| token 寿命 ≈237h（~10 天，probe 实测） | probe |

### 2.6 模型 lineup（2026-09 官方）

- 推荐：`gpt-6-astra`（最强，含 computer use）、`gpt-5.6-sol`/
  `gpt-5.6-terra`/`gpt-5.6-luna`；Pro 专属 `gpt-5.3-codex-spark`
  （research preview，纯文本近即时）。
- 其他：`gpt-5.5`；`gpt-5.4`/`gpt-5.4-mini` 于 2026-08-31 从
  Codex 退役。
- **已弃用：`gpt-5.2`/`gpt-5.3-codex`**（ChatGPT 登录下）——旧
  probe slug 属弃用代际；静态 fallback 以 5.6 家族+gpt-5.5 为准。
- Codex 对 Chat Completions 支持已弃用将移除——**Responses 是
  唯一官方长存路径**（本方案只做 Responses 与官方方向一致）。

### 2.7 Prompt Caching 全景

来源：官方 prompt-caching 指南（developers.openai.com/api/docs/
guides/prompt-caching）。

| 维度 | GPT-5.6 及以后 | 更早模型 |
| --- | --- | --- |
| 断点 | implicit（最新 eligible 消息尾）/ explicit（`prompt_cache_breakpoint`，每请求最多 4 write 槽，读侧回溯最近 50 断点取最长匹配） | 仅 implicit，2048 token 间隔 |
| 最小可缓存前缀 | 1024 可见 tokens（hidden 系统内容不计入） | 2048（部分模型可更短） |
| 读计费 | **0.1x 未缓存价（90% 折扣）** | 模型各自 cached 价 |
| 写计费 | **1.25x（总成本非附加）** | 无附加 |
| TTL | 30 分钟（读或写均刷新） | in_memory 5-10 分钟 / 24h |
| 观测 | `input_tokens_details.cached_tokens` + `cache_write_tokens` | `prompt_tokens_details.cached_tokens`（128 向下取整） |

- 官方成本算术：写一次+读一次 = 1.35x（不缓存两次 = 2x）；
  一写九读 = 2.15x（不缓存 = 10x）。
- 命中率官方参照（示例值非承诺）：**多轮 agent >90%**（与
  VS Code chat 会话同构——append-only 历史+工具循环）；单轮
  judge ~70%。口径 = cached_tokens/input_tokens；命中率杀手 =
  前缀任何变化（effort/tools/format/verbosity/模型切换）、TTL
  过期、同 key >15 req/min 溢出路由、compaction、跨组织/区域。
- **对本方案的映射**：①订阅后端 KV 缓存透明生效（后端自路由，
  无需传 `prompt_cache_key`），收益=额度消耗更慢+TTFT 更低；
  ②GPT 跳过 DeepSeek reasoning cache 获官方佐证（两边缓存语义
  完全不同：KV 前缀缓存 vs reasoning 硬盘缓存），零损失；
  ③未来 API key 直连模式 implicit 默认开启，append-only 会话
  参照 >90%。
- 官方坑：implicit-only 下"共享前缀 ≠ 可缓存前缀"（首请求写穿
  动态内容后次请求不匹配——需静态 developer 内容后放 explicit
  断点）；顶层 `instructions` 不能含断点（须放 developer message
  的 `input_text` 块内）；cached tokens 仍计入 rate limit。

**缓存亲和契约（2026-12-12 严查补全，codex-rs main 源码钉死）**：

- **`session-id` / `thread-id` 请求头**：`codex-api/src/requests/
  headers.rs build_session_headers`；client.rs 注释明文
  *"ChatGPT derives cache affinity from the Responses session-id
  header"*。值 = session 派生 cache key（与 body `prompt_cache_key`
  同源）。历史样本混合了 Copilot 原生和 BYOK 两条不同路径，不能
  用原生通道的命中率推断订阅后端的保证值。亲和信号参与路由，
  但使用量日志不能证明前缀逐字节相同、请求落在哪台机器或某次
  未命中的原因。
- **`x-codex-turn-state` 粘性路由令牌**：服务端在回合首个响应
  下发（HTTP 响应头，或 `response.metadata` SSE 事件的 headers
  字典，`sse/responses.rs`）；客户端 **set-once** 捕获，回合内
  所有后续请求（重试/增量/续传）原样回放，**跨回合禁止回放**
  （`ModelClientSession` 每回合新建；auth 变更清空）。
- **本扩展适配（1.5.94）**：`buildHeaders` 接受请求上下文——
  `session-id`/`thread-id` = conversationCacheKey（与 body 键同
  值，受 usePromptCacheKey 开关门控）；`noteResponseHeaders` +
  `noteResponsesEvent` 捕获令牌（首值 wins，按会话隔离，LRU 32）；
  历史尾消息为纯 user 消息 = 新回合 → 清令牌；尾带 tool result
  = agent 循环续传 → 回放。`response.metadata` 帧被 descriptor
  消费，不进 provider switch。
- **统计口径澄清**：`cached_tokens` 为官方 `response.completed`
  原样回传（0 与缺失严格区分，1.5.89），状态栏按输入加权、剔除
  未知覆盖——口径无误；`cache_write_tokens` BYOK 桥恒报 0 属桥
  侧未映射，非上游未写入（勿据此判断缓存失效）。

**跨窗口观测（1.5.95）**：Agent Host 可以把多个窗口的请求分派给同一
扩展宿主。GPT 页合并共享同一 `globalStorageUri`、同一 ChatGPT 账号的
宿主最近 30 分钟已报告用量，按完成时间归窗；不含其他配置、其他机器、
Copilot 原生请求及未报告用量的请求。整体、工具续轮均按已报告缓存的
输入加权，续轮指历史末条含工具结果；最近一次缺缓存数据时显示未知。
各宿主独立写临时文件并原子替换本地快照，每 5 秒轮询，异常退出的
活动标记 20 秒失效。过期快照在同账号轮询时尽力清理。只保存时间、
阶段、计数和续轮标记，账号标识哈希分目录；缺标识时不共享。

`[gpt.request]` 可按本进程临时编号追踪连接、响应头、首个增量、结束、
取消及亲和状态的接收/回放，不打印令牌。`[gpt.stall]` 表示同阶段 90 秒
没有有效增量，`lastLineMs` 可帮助区分 SSE 心跳与完全静默。仅提示，
不新增重试或超时；扩展只观测自身网络请求，无法看到工具执行、宿主
排队或恢复已丢失的桥接连接。重载前请先等待各窗口的任务结束。

**订阅 HTTP 韧性（1.5.97）**：仅限 ChatGPT Codex Responses。每次扩展调用
最多 3 次 POST（含鉴权重试和 415 回退），连接至响应头超时 120 秒；
断网、连接重置等异常后先等待可用网卡并向同一端点发送无凭证、无正文的
HEAD 探测，同宿主并发共享进行中的探测；每次等待最多 90 秒。HTTP 可达
不等于模型一定可用。仅在未收到模型正文、推理增量或工具输出时允许对
传输错误重试，已输出的请求不自动重放。服务端可能已经处理了断开的
请求；扩展无法保证零重复计费，也无法限制宿主另行发起的调用。

`[gpt.retry]`、`[gpt.offline]`、`[gpt.http]` 分别记录重试、网络等待和
每次尝试的请求体字节数（非实际 TCP 流量）。图片按编码后的 URL 统计。
按官方 codex-rs `ResponsesHttpExecutor::responses_request_compression`
采用 `Content-Encoding: zstd`；设置 `llmProvider.chatgpt.compressRequests`
可关。只对至少 256 KiB、压缩后更小的请求启用，415 后本宿主禁用压缩。

本机 VS Code 的 BYOK 桥可能不转交聊天取消信号。请先停止聊天，再按开始
时间在 GPT 面板确认停止残留传输；跨窗口通过同账号目录中的一次性随机
请求标识和空停止标记通知，通常在下一次 5 秒轮询生效。活动快照还包含
重试码、尝试次数和体积，不含消息、图片、凭据或会话标识。

**WebSocket v2（1.5.98，实验）**：参考 [Codex 客户端](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/core/src/client.rs) 与 [WS 端点](https://github.com/openai/codex/blob/rust-v0.177.3/codex-rs/codex-api/src/endpoint/responses_websocket.rs)。默认 `shadow` 只用 HTTP；面板按已报告用量的样本比较 HTTP 请求体（含尝试）与未压缩 WS 估算（不含预热、重试和协议开销），不代表节省的 Token 或实际网络流量。

- `auto` / `websocket` 使用固定订阅端点和 `store:false`。新连接可用 `generate:false` 预热指令和工具，再引用其响应 ID 发送用户输入。全量帧和增量帧都保留推理参数、工具和速度档位。缺会话标识、辅助请求及 Persistent 不参与；同会话并发走 HTTP。
- 只在同一用户回合内续传。内存中用完整历史摘要、工具 ID 与真实响应 ID 校验，拒绝宿主合成 ID、未完成回复、缺失工具结果和参数改写。账号、登录凭据、模型、模式或连接变更不沿用旧链。最多 16 个会话槽，闲置 10 分钟释放，连接满 55 分钟不再复用。
- 预发送失败、尺寸超限或上游明确拒绝旧响应 ID 时可用 HTTP 完整重建。无协商上限时限 8 MiB，有上限时本地另限 32 MiB。生成帧发送后遇到状态不明的断线不自动重放。取消时如已有上游 ID 则尽力发 `response.interrupt` 再关闭连接，不保证服务端确认。

#### 速度回执与实测

- `gpt.speed` 和同账号 30 分钟快照区分请求、路由头匹配、创建帧与终态档位。只有 `response.completed` / `response.incomplete` 的 `response.service_tier` 决定回报：`priority` / `fast` 为 Fast，`default` / `standard` 为 Standard，`flex` 为 Flex，其余未明确。没有用量也保留回执。计费元数据只记 `usage_metadata.amount` 是否有字符串值，不记录金额、响应 ID、原始帧、头或正文。
- WS 仅接受同一次尝试内唯一 `response.created`、唯一 `responsesapi.websocket_timing` 与完整终态 ID 一致的 `timing_metrics.critical_path`。要求 `scope=response`、`num_engine_calls=1`、有限且 `0 ≤ sampling_and_stream_total_ms ≤ engine_iapi_total_ms`。两者之差为引擎首 Token 时间；生成至少 100 ms 才计算总输出吞吐。参见 [Codex 引擎计时](https://github.com/openai/codex/blob/07dbaa63b2fbff7a0e8540b8ac07541613435d9f/codex-rs/codex-api/src/engine_timing.rs)。
- HTTP 只估算正文到达速率：完整、无工具、推理量明确，至少 64 个非推理输出 Token；首末正文增量相距至少 1 秒，至少 32 个非空增量、8 个不同毫秒时间点，间隔不超过 500 ms。集中交付和推理摘要不能作为引擎耗时。
- 相对最近样本，限同模型、推理档、实际传输（HTTP、WS 全量、WS 增量分开）、输出类型组合；输入和测速用 Token 量各相差不超过两倍，缓存命中比例差不超过 20 个百分点。排除重试、路由不匹配、Flex、未知缓存及不足 64 个测速 Token。Standard 基线取至少 3 次请求和回报均为 Standard 的中位数；Fast 组按请求分组（含回报 Standard），满 3 次才算组间倍率。倍率是观察值，不能确认计费或解释调度原因。全程中位数仅按模型、推理档、传输和请求分组，包含等待。

### 2.8 宿主机制（fork 侧一手核实）

> 路径相对 `InsightOS/shells/Investment/vscode`。全部 HIGH 置信
> （源码一手 + 全仓穷尽反证搜索）。

**per-model effort 回传通道 = `options.modelConfiguration`**（**不是**
`options.modelOptions`，**也不是** VS Code settings）：

```text
picker 点击 → modelPickerConfiguration.ts:227 { [config.key]: value }
  → chatModelConfigurationStore.ts:122（镜像到全局服务）
  → languageModels.ts:1468-1556 setModelConfiguration
  → 落盘 profile 的 chatLanguageModels.json（userDataProfile.ts:204）
请求时 → languageModels.ts:1354-1366 合并 schema defaults ⊕ 用户选择
  → extHostLanguageModels.ts:347 → options.modelConfiguration
```

- 键名 = schema property 名**直通无映射无前缀**
  （`configurationSchema.properties.reasoningEffort` ⇔
  `options.modelConfiguration.reasoningEffort`）。
- 内置参照实现：`anthropicProvider.ts:259`
  `options.modelConfiguration?.reasoningEffort`；schema 构造参照
  `abstractLanguageModelChatProvider.ts:75-83`。
- **default 自动合并**（`_resolveModelConfigurationWithDefaults`
  :1425-1449）：用户从未点过 picker 也会收到含 default 的完整配置
  ——但仍应做 `?? fallback` + enum 合法性校验（参照
  `anthropicProvider.ts:260-263`）。
- 多模型独立：`settings[metadata.id]` 分键（sol/luna 各一条）；
  identifier = `vendor/modelId`。
- 渲染条件：`group:'navigation'` **且** 非空 `enum`（
  `modelPickerConfiguration.ts:175-181` 过滤）；"Thinking Effort"
  标题是硬编码组名映射（:236-251）。带 enum 无 group 只出现在
  Models 管理视图；`'tokens'` 组被硬编码渲染为 "Context Size"，
  effort 勿用。
- 可选字段：`title` / `enumItemLabels` / `enumDescriptions` /
  `default`（models_cache 提供 efforts 描述，应填 labels+descriptions）。

**proposal 门与红线**：

- `configurationSchema`（`extHostLanguageModels.ts:246`）与
  `modelConfiguration`（:347）**均不受门，纯透传**。全仓
  `'chatProvider'` 字面量仅 3 处受门字段：:190
  `requiresAuthorization`（未声明静默丢弃）、:197
  `capabilities.editTools`（**未声明硬抛错，整个模型列表请求失败**）、
  :201 `isDefault`（静默忽略）。
- **红线：未声明 proposal 时绝不设置 `capabilities.editTools`**。
  本方案与现状均只设 `toolCalling`/`imageInput`，安全。
- 侧载 VSIX **无需**声明 `enabledApiProposals`：非内置扩展的声明在
  built+stable 下被 `extensionsProposedApi.ts:112` 清空（无效动作）；
  本 fork `product.json` 无 `extensionEnabledApiProposals` 白名单；
  dev 模式只"不清空"不"凭空授予"。
- 唯一障碍是**编译期类型**（`@types/vscode ^1.106` 无这两字段，
  对象字面量报 excess property）→ 扩展 repo 内放本地
  `vscode.proposed.chatProvider.d.ts`（照抄 fork `src/vscode-dts/`）
  加入 tsconfig include，**不改 package.json**。
- 风险（MEDIUM）：无门透传是本 fork 当前实现特性而非承诺；若
  未来补门，需 `--enable-proposed-api` 或写入 fork product.json
  白名单。

**ThinkingPart 与加密思考闭环**：

- `LanguageModelThinkingPart` 构造签名 **`(value, id?, metadata?)`**
  （`vscode.proposed.languageModelThinkingPart.d.ts:13-38`）；
  `LanguageModelChatMessage2` content 允许 ThinkingPart（请求方向
  可携带）。加密约定 = `metadata.encrypted_content`（
  `thinking.ts:57-73`）。
- `includeEncryptedThinking`（proposed options 字段）唯一自动开启方
  是 Agent Host BYOK 桥（`agentHostByokLmHandler.ts:82` 硬编码
  true）；聊天视图主路径（`extChatEndpoint.ts:189-205`）**不设置**
  （恒 undefined）→ provider 应**无条件消费** ThinkingPart 的
  id/metadata（anthropic 参照实现即无条件）。
- core 已内建闭环（聊天视图路径）：上报 →
  `extChatEndpoint.ts:263-273` → `toolCallRound.ts:90-122`（保留 id/
  累积 text/存 metadata）→ 下轮 `toolCalling.tsx:139` →
  `extChatEndpoint.ts:376-377` 还原为
  `new LanguageModelThinkingPart(text, id, metadata)` 交回 provider。
- **该闭环的既有限制**：`toolCalling.tsx:133-138` 门控——
  `ExtensionContributedChatEndpoint` 无 `apiType` getter →
  `isHistorical=true` 的**跨用户轮次**历史中 thinking 被丢弃；
  **同一请求内的工具循环轮次会携带**（`agentPrompt.tsx:191` 不传
  isHistorical）。store:false 的 reasoning item 回传要求发生地正是
  工具循环链 → 轮内已覆盖；若实测跨轮降智，修法是给 fork 的
  endpoint 暴露 `apiType`（core 侧补丁），**不是回到自建 Map**。

**可移植性核验（fork vs 上游，2026-09-08）**：

> 本节结论全部取自 fork（`insight-1.132.0`），而本适配器发布目标
> 含官方 VS Code（Open VSX / Marketplace）——故逐文件核验「结论是
> fork 特有行为还是上游行为」。方法：`git diff main...HEAD -- <file>`
> （fork 仅 39 commits ahead；main 为上游 microsoft/vscode 同步点，
> commit message 带上游 PR 号）。

| 承载结论的文件 | fork 是否改动 | 结论归属 |
| --- | --- | --- |
| `extHostLanguageModels.ts`（:246 configurationSchema 透传 / :347 modelConfiguration+includeEncryptedThinking / :190/:197/:201 三处受门） | **未改动** | 上游行为 ✅ |
| `languageModels.ts`（:1354-1366 合并 / :1425-1449 defaults / :1468-1556 setModelConfiguration） | **未改动** | 上游行为 ✅ |
| `extensionsProposedApi.ts`（:36/:104/:112 剥离规则） | **未改动** | 上游行为 ✅ |
| `extensions.ts`（:326/:466 isProposedApiEnabled） | **未改动** | 上游行为 ✅ |
| `vscode.proposed.chatProvider.d.ts` / `vscode.proposed.languageModelThinkingPart.d.ts` | **未改动** | 上游行为 ✅ |
| `chatModelConfigurationStore.ts` / `chatInputPart.ts` / `toolCallRound.ts` / `toolCalling.tsx` / `userDataProfile.ts`（thinking 闭环 + 落盘） | **未改动** | 上游行为 ✅ |
| `agentHostByokLmHandler.ts` | 改动 39 行，**全为图片/多模态**（新增 `_toChatMessageParts`）；未触及 `includeEncryptedThinking: true`（:82）与 `case 'reasoning'`（:210） | 上游行为 ✅ |
| `product.json` | 改动 39 行，**不含** `extensionEnabledApiProposals` | 「零白名单」是上游原貌 ✅ |
| `extHost.api.impl.ts` / `vscode.d.ts` | 新增 `insight.messageBus` 命名空间 / `InsightMessage` 接口 | fork 特有，**本方案不使用** |
| `modelPickerConfiguration.ts` | 改动 11+/2-，见下 | **fork 特有补丁** ⚠️ |

**三项移植风险（已评估，均不阻塞）**：

1. ⚠️ **picker 按钮标签兜底是 fork 补丁**：fork 给
   `modelPickerConfiguration.ts` 加了「labelParts 为空时用
   `schema.title` 兜底」的分支，注释明说是为第三方扩展（LM API
   来源的 schema）而打。上游无此兜底 → 若 `value === undefined`
   则 labelParts 为空、按钮文本空白。**规避方式已内建于我们的
   schema**：`default` 必填（上游 `_resolveModelConfigurationWith
   Defaults` 会用它填 value，故 value 恒有定义）+ `title`
   已填——两侧宿主都安全。**结论：default 从「建议」升为「必填」**。
2. ⚠️ **`canExecuteOnSessionsWindow` 是 fork 定制**
   （`extensionManifestPropertiesService.ts` +10 行，放行含
   `languageModelChatProviders` 的扩展在 IIOS Agents 窗口运行）——
   官方 VS Code 无此定制。影响面仅限 IIOS 的 agentSessions 窗口
   （标准 chat 窗口不受影响）；对本方案是「IIOS 上的额外收益」，
   非依赖项。**发布到官方 VS Code 时该能力自然缺失，不构成功能
   退化**。
3. ⚠️ **版本演进风险（推断，MEDIUM）**：本次核验证明「fork 基线
   = 上游同版本」，不证明「上游未来版本不变」。`configurationSchema`
   / `modelConfiguration` 目前仍在 proposed（未毕业），上游若为
   其补 proposal 门，未声明的侧载 VSIX 会失效——届时需
   `--enable-proposed-api` 或 product.json 白名单。**缓解**：
   §5.4 单测 + §6 DoD 的 effort 档位「选择真实生效」验证项即是
   该风险的探针（每次升级宿主后跑一遍即知）。

**反向确认（不构成风险的 fork 特有项）**：`insight.messageBus` /
`InsightMessage` / insight 服务目录均为 fork 新增 API，本方案
零使用；fork 的 `telemetryService` 改动与 LM provider 无关。

### 2.9 Persistent mode（持久模式，2026-12-11 官方发布，beta）

**外部事实**（官方公告 introducing-gpt-6-3-astra + developers.openai.com
persistent-reasoning 指南 + openai/codex 源码 + 本机 codex 0.175.0
二进制/models_cache 实测，2026-12-12 三通道核对）：

- 语义：**推理时间预算**，非状态持久化。[公开 API 指南](https://developers.openai.com/api/docs/guides/persistent-reasoning#persistent-reasoning-versus-reasoning-effort)明确说明不能同时指定固定 effort。24h 是预算，不是保证运行时长。订阅端按目录声明判定支持，不从模型名推断。
- **公开 API**（api.openai.com，key 计费）：
  `reasoning.experimental.persistent.deadline:"24h"` + 宿主工具
  `{"type":"clock"}` + **不得**同发 `reasoning.effort`；推荐
  `background:true`；续期用 input 项 `configuration_update`。
- **订阅通道**（我们走的 codex endpoint）形状不同：codex 发
  `reasoning.effort:"disabled"`（[Codex 0.177.4 的映射](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/protocol/src/openai_models/reasoning_effort.rs#L36)，不是 `none`），`store:false` 不变；由
  [客户端](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/context/world_state/persistent_mode.rs)注入 `<persistent_mode>` 开发者指令 + 截止线文本。`gpt.speed` 的 `effort` 记录本地所选模式，`usage.reasoning` 来自上游用量，二者都不是服务端时限回执。
- **目录契约**（本机 models_cache.json 实测）：支持模型的
  `supported_reasoning_levels` 含 `{effort:"persistent"}`；
  `model_messages.persistent_instructions`（行为指令全文）与
  `model_messages.persistent_turn_budget`
  （`{instructions, deadline_template:"The task deadline is
  {{ deadline }}.", budget_seconds:86400,
  refresh_interval_seconds:43200}`）。旧模型（6.1/6.0）只带指令
  模板、levels 无 persistent——**level+instructions 同时在场才算
  支持**。
- 流侧可能出现时间簿记项：`reasoning_deadline` /
  `current_time_reminder` / `clock_call` / `clock_call_output`。
  clock 是**服务端宿主工具**，客户端不回结果。

**本扩展适配**（1.5.92，Fast 同款目录驱动范式）：

- 目录：`persistent` 保持独立，不进入思考强度选择器；
  level+instructions 齐备且无 slug 碰撞时合成
  `<slug>-persistent` 本地别名（apiModel 不变，无 effort 选择器，
  显示 `∞ Persistent（更多额度）`）。grace 保留语义与 Fast 一致：
  整行缺失/字段缺失为不可判定→保留 300s；列出但 levels 明确无
  persistent→立即停。
- 线上：别名请求 `reasoning:{effort:"disabled", summary:"auto"}`，
  不发 service_tier；`applyPersistentMode`（responses.ts，纯函数）
  把目录指令包 `<persistent_mode>` 标签 + turn_budget 指令 + 渲染
  截止线（now+budget_seconds，ISO UTC）作为 **input 尾部追加的
  developer message**。文本来自目录随官方更新；追加位保持前缀
  append-only（§2.7）；每次请求（包括工具续轮）都按当前时间重新计算截止线，不等同于 Codex 在同一回合内按 `refresh_interval_seconds` 更新预算。
- 本地裁剪（BYOK 回合无 codex 宿主工具）：指令中
  `update_up_next`/`send_message_to_user_async`/
  `request_user_input_async`/`sleep` 就地标注"本客户端不可用勿
  调用"，并附宿主说明（回合终于 final answer；无睡眠/目标/后台
  监控工具）。**长自主改进循环可用；跨回合"睡眠监控数天"场景不
  承诺**——这是宿主回合生命周期边界，不是协议缺口。
- 流：时间簿记项全部忽略（含终态恢复扫描），clock_call 绝不作为
  宿主工具调用 surfaced；仅含时间项的回合仍判真空回复
  （`responses.empty_output`），不伪造。
- 成本：官方明示 token 消耗数倍、更快触达订阅额度——别名显示
  「更多额度」警示，默认不选不生效。
- 未证实边界：订阅后端是否接受公开 API 的
  `reasoning.experimental.persistent`/`clock` 工具**未探测**——
  本适配完全走 codex 已证实的 `disabled`+客户端注入路径，不发
  未证实参数（§2.2 原则）。Agents API（api.openai.com/v1/agents/
  sessions）为平台 key 托管 harness 产品，与订阅通道无关，不适配。

## 3. 现状盘点（内部事实）

### 3.1 复用判定表（共享层零改动清单）

| 能力 | 锚点 | 判定 |
| --- | --- | --- |
| 协议层全套 | responses.ts：messagesToResponsesInput :149（system→instructions 已内置）/convertToolsToResponses :242/buildRequestBody :304/mapResponsesUsage :347/parseEventLine :380 | 直接复用 |
| usage 映射 | mapResponsesUsage 本就是 OpenAI 四字段→CC 翻译器（DeepSeek Responses 端点即返 OpenAI 形状） | 直接复用 |
| 流解析骨架 | processResponsesStream :2199+：reasoning_text.delta→思考管线 :2252/output_text.delta/function_call_arguments 累积/output_item.done→ToolCallPart/failed/incomplete 容错 | 直接复用（仅加一个新 case，§4.3） |
| SSE 双约定 | `type ?? event ?? currentEvent` :2246 | 直接复用 |
| 工具桥全链 | options.tools 下发 :1296；ToolCallPart 上报 :2300；结果回传 :1428/:1467；wire name 映射与 echo 指纹 :480/:1585 | 直接复用 |
| 思考块管线 | emitReasoningChunk + ThinkingCtor 反射 :2115-2149 + TextPart 降级锚 | 直接复用 |
| 模型信息骨架 | prepareLanguageModelChatInformation :1329（non-public isUserSelectable/statusIcon 缺态模式） | GPT 目录套此形状 |
| convertMessages 全套 | utils.ts（role 映射/工具结果提取/文本 data part 解码） | 直接复用 |
| validateRequest | utils.ts 工具配对校验 | 直接复用 |
| cache_control 哨兵丢弃 | utils.ts collectToolResult（VS Code 1.118+ 内部哨兵不进请求体） | 直接复用 |
| 工具名 wire aliasing | tool_names.ts（FNV-1a/64 字符压缩/first-wins 碰撞跳过）——OpenAI function name 规则与 DeepSeek 同为 `^[A-Za-z0-9_-]{1,64}$`，MCP 长名 GPT 端同样被拒，别名层有益无害 | 直接复用 |
| schema 清洗 | `tool_payload.ts` 保留 GPT 的 `oneOf`、`anyOf`、`allOf` 分支及同级属性，继续过滤未知关键字；其他后端保持原有分支处理 | 按通道区分 |
| tool_choice 语义 | tool_choice.ts（Required+单工具→named force；多工具→"required"）——OpenAI 同语义，convertToolChoiceToResponses 已拍平 | 直接复用 |
| 128 工具上限 | tool_limit.ts（按 advertised 集计数）——OpenAI 官方上限同为 128 | 直接复用 |
| ToolCallPart 双发射 | tryEmitBufferedToolCall(CC)/output_item.done(Responses)——均带 wire→host 反映射 | 直接复用 |
| request_kind 分类 | classifyRequest :1290——输入是宿主侧 system prompt 前缀，与 backend 无关 | 直接复用 |
| 取消桥 | reader.cancel :2204 | 直接复用 |
| fetchWithRetry | :172（3 次/指数退避/5min per-attempt 超时；429+5xx 重试，4xx 立即返回——401 不被重试，状态机在 !ok 后接手） | 直接复用 |
| chars/token EMA | calibrateCharsPerToken :1310 | 直接复用 |
| context 快照 | context_usage.ts（estimate 不覆写 API 值/模型切换失效）+ ContextUsageService | 直接复用 |
| vision 生成层 | vision.ts（isImagePayload 结构检测/input_image data URL 生成/工具产图转发）——OpenAI 官方同形，detail 省略安全 | 二期多模态复用 |
| 双协议骨架 | getApiProtocol :50 运行时读取（配置节硬编码 deepseekv4——GPT 绕开，hooks 层固定 responses） | DeepSeek 专用，GPT 绕开 |

### 3.2 必须改造点（按主题分组）

**协议差异（GPT hooks 补强，§4.2 transformRequestBody 落点）**：

- 思考事件：加 `response.reasoning_summary_text.delta` case（加法
  dispatch，与 reasoning_text 同管线）——漏掉则思考块静默缺失。
- `store:false` / `reasoning.summary:'auto'` 注入（§2.2）。
- **effort 读取通道（两 backend 不同源，§2.8 钉死）**：DeepSeek
  现状读全局设置 `deepseekv4.reasoningEffort`（:1727）并 coerce
  为 `"high"|"max"` 二值；GPT 必须读
  **`options.modelConfiguration?.reasoningEffort`**（picker 组件
  的唯一回传通道，per-model 独立、含 default 自动合并）——两者
  不可共用一个读取点，故抽为 descriptor 方法（§4.2）；
  `buildResponsesRequestBody` 的 `effort` 参数类型放宽为
  `string`，DeepSeek 侧逻辑等价搬移（字节零变化）。

**构造与生命周期（GPT 实例必须跳过）**：

- 构造副作用群：reasoning cache restore+持久化挂钩、
  `secrets.onDidChange` 监听、`refreshBalance(true)`（构造即调
  DeepSeek API）、峰谷定时器、`refreshStatusBar()`——后者硬编码
  `this.statusBar.text` 赋值**不判空，undefined 直接 NPE 崩构造**。
  按 `features` 分派跳过 + statusBar 可选守卫双保险。
- reasoning 缓存污染：`persistReasoningForTurn` 被 Responses 流
  finally **无条件调用**——GPT 流会把思考摘要写进 DeepSeek 的
  globalState 缓存（语义污染+内存浪费）；`attachReasoningToHistory`
  按 `variant.thinking` 触发——GPT thinking=true 会被 attach。
  两处均需 `features.reasoningCache` 守卫。
- statusBar/balance/命令面：GPT 实例不注册任何命令、不接
  statusBar——构造参数可选化（传 undefined 即禁用），不复制
  activate。

**错误 UX（三函数硬编码 DeepSeek，需 backend 化）**：

- `notifyApiError`（:340）：401→"Update API Key"→
  `deepseekv4.manage`（**GPT 绝不能弹 API key 输入框**）、
  402→DeepSeek Billing、400→reasoning/溢出引导。
- `formatApiError` 前缀 "DeepSeek API error"；
  `showContextOverflowGuidance` 文案+`deepseekv4.showLog`。
- 参数化为 `backend.errorUx`：文案前缀 + 401 动作分派（DeepSeek
  →manage 命令；GPT→"Codex 桌面端或 codex login 重登"提示）+
  429 文案（GPT→5 小时窗口配额语义；错误体形状未实测，实施
  首步用真实撞墙样本补齐）。

**错误语义总则（自纯订阅直连路径吸收）**：

- 全部 fail-fast，**永不挂起 turn**：401→重登提示；400 Store
  断言自检；429/配额耗尽→人类可读限速信息；网络错误有限重试
  （fetchWithRetry 落点）；取消即时断流。
- **上下文溢出不静默截断**：input 超服务端上限按错误报出——
  历史裁剪是宿主 harness 职责，传输层不改写历史。

**类型**：

- `types.ts` 的 `apiModel` 是字面量联合（`"deepseek-v4-pro"|"deepseek-v4-flash"|"deepseek-v4-flash-vision-exp"`）
  ——GPT slug 编译不过，放宽为 `string`。

**其他坑**：

- models_cache.json 多写者（桌面版/CLI/agent host 同写，官方
  设计）——读取容错，解析失败走 fallback。
- keyring 模式下 auth.json 不存在——缺态 UX 区分"未登录"与
  "keyring 模式"（tooltip 指引切 file 模式或 codex login）。
- 刷新响应 refresh_token 轮换：不持久化新值则旧值失效后无法
  再刷新。
- GPT 工具调用指纹：`fingerprintAssistantTurn`（:473/:1759）
  依赖 tool_calls 形状——不匹配则 GPT 分支跳过 reasoning cache
  （DeepSeek 专属优化，跳过无害；§2.7 已获官方佐证）。
- **`capabilities.editTools` 红线**：未声明 proposal 时设置它会
  硬抛错并使整个模型列表请求失败（§2.8）——两 backend 均只设
  `toolCalling`/`imageInput`。
- **宿主可移植性**：§2.8 结论已逐文件核验为上游行为（非 fork
  特有），但 `configurationSchema`/`modelConfiguration` 仍属
  proposed 未毕业——升级宿主后必跑 §6 的 effort「选择真实生效」
  验证项作为探针（§2.8 风险 3）。
- **硬编码 DeepSeek 文案（共享层 UX 文案，非错误路径）**：
  `showContextOverflowGuidance` 前缀 "DeepSeek context window
  exceeded"；`warnCacheBreakdown`（GPT misses 恒 0 自然不触发）；
  `nudgeContextNearLimit` "approaching the 1M limit"（GPT 窗口是
  272k 级）；`buildTooltip` 全 DeepSeek 语义（GPT 无 statusBar
  故不渲染）。前三者文案参数化入 `errorUx`（溢出/nudge 用实际
  maxInputTokens 插值），后者随 features.balance 跳过。

## 4. 架构设计

### 4.1 Backend 抽象与双实例注册

```text
vscode.lm.registerLanguageModelChatProvider
  ├─ vendor "deepseek-v4"   → DeepSeekBackend（现状，不动）
  └─ vendor "insight-codex" → ChatGptBackend（本方案新增）

Provider 核心（共享，现状代码参数化）
  ├─ 工具桥 / 流解析骨架 / ThinkingPart 管线 / usage 上报
  └─ BackendDescriptor 注入（构造参数）
```

extension.ts 双实例（命令/欢迎页/walkthrough 仅 deepseek 实例
接线——GPT 无命令面）：

```text
const deepseek = new DeepSeekV4ChatModelProvider(
    deepseekDescriptor, secrets, ua, channel, globalState, statusBar);
const chatgpt  = new DeepSeekV4ChatModelProvider(
    chatgptDescriptor,  secrets, ua, channel, globalState, undefined);
registerLanguageModelChatProvider("deepseek-v4",   deepseek);
registerLanguageModelChatProvider("insight-codex", chatgpt);
```

package.json `languageModelChatProviders` 加第二项
`{vendor:"insight-codex", displayName:"ChatGPT Provider"}`——
⚠️ **不带 managementCommand**（它指向 API key 输入命令，违反
缺态铁律）。Provider 类按 descriptor 参数化，不复制类；DeepSeek
描述符 = 现状常量的原样封装。

### 4.2 BackendDescriptor 接口（src/backend.ts）

```ts
/** 认证材料：两 backend 的最小公共面。*/
interface AuthMaterial {
    token: string;              // Bearer 值（API key 或 access_token）
    accountId?: string;         // GPT：ChatGPT-Account-Id 头
}

/** 目录条目：DeepSeekModelVariant 的超集。*/
interface CatalogEntry {
    id: string;                 // picker 模型 id
    displayName: string;
    tooltip: string;
    apiModel: string;           // 发给后端的 slug
    thinking: boolean;
    imageInput: boolean;
    maxInputTokens: number;
    maxOutputTokens: number;
    // —— GPT 扩展（DeepSeek 不填）——
    reasoningLevels?: readonly string[];   // effort enum（models_cache）
    defaultReasoningLevel?: string;
    retirementAt?: string;                 // → warningText
}

interface BackendDescriptor {
    readonly vendor: string;         // "deepseek-v4" | "insight-codex"
    readonly displayName: string;
    readonly logPrefix: string;      // "" | "[chatgpt] "

    // —— 目录 ——
    listModels(): Promise<CatalogEntry[]>;
    findVariant(id: string): Promise<CatalogEntry | undefined>;
    missingAuthTooltip: string;      // 缺态文案（per-backend）

    // —— 认证 ——
    getAuth(silent: boolean): Promise<AuthMaterial | undefined>;
    /** 401 回调：GPT 重读磁盘→刷新→返回新材料；DeepSeek 返回
     * undefined（现状即抛错）。 */
    onAuthFailure?(): Promise<AuthMaterial | undefined>;

    // —— 请求 ——
    readonly responsesEndpoint: string;
    buildHeaders(auth: AuthMaterial, userAgent: string):
        Record<string, string>;
    /** effort 解析（两 backend 不同源，§2.8）：DeepSeek 读全局设置
     * 并 coerce high|max；GPT 读 options.modelConfiguration 并按
     * variant.reasoningLevels 校验、fallback defaultReasoningLevel。 */
    resolveReasoningEffort(
        variant: CatalogEntry,
        options: { modelConfiguration?: Record<string, unknown> },
    ): string | undefined;
    /** 请求体后处理：GPT 注入 store:false / reasoning.summary；
     * DeepSeek 原样返回（字节零变化）。 */
    transformRequestBody(
        body: Record<string, unknown>,
        variant: CatalogEntry,
    ): Record<string, unknown>;

    // —— DeepSeek 专属副作用开关（false = 主流程跳过）——
    readonly features: {
        reasoningCache: boolean;   // attach+指纹+persistReasoningForTurn
        balance: boolean;          // scheduleBalanceRefresh/statusBar/峰谷
    };

    // —— 错误 UX（§3.2 三函数 backend 化的落点）——
    notifyApiError(status: number, summary: string): void;
    /** getAuth 返回 undefined 时的报错文案（入口抛错用）。 */
    authMissingError: string;
}
```

**设计取舍**：

- **中等接口而非全分派**：主流程仅四处分派点（认证/目录/头+体/
  副作用开关），其余全部共享——避免把 provideLanguageModelChat
  Response 拆成两套模板方法（那会让 DeepSeek 回归面不可控）。
- **transformRequestBody 后处理而非重建**：buildResponses
  RequestBody 产出的 body 已含 GPT 需要的 instructions/input/
  tools/reasoning.effort 骨架（effort 由 `resolveReasoningEffort`
  解析后经参数传入），GPT 只注入 `store:false` 与
  `reasoning.summary` 两个字段——`identity` 即 DeepSeek 零字节
  变化的最小证明面。
- **事件 dispatch 不入 descriptor**：switch 加 case 是铁律的最
  直白形态；数据表驱动反而绕且扩大 DeepSeek 回归面。
- **日志通道**：GPT 实例日志行带 `[chatgpt]` 前缀写入同一
  OutputChannel（轻量，避免双通道切换成本）。

**兼容性铁律（实施守则）**：

1. GPT 专属注入（store/summary/账号头）只存在于 chatgpt
   backend 的 hooks——**DeepSeek 请求体字节零变化**。
2. 共享层若为 GPT 补强而改动，必须带 DeepSeek 回归（暗语 E2E +
   工具气泡 + 思考块三对齐）才可合入。
3. 事件 dispatch 用**加法**：新 case 并列，不改旧 case 语义。
4. 工具名 wire 映射按 name 双向与模型无关；GPT 档位 enum 超集
   （xhigh/max）不裁剪。

### 4.3 GPT 请求全链路（数据流）

```text
provideLanguageModelChatResponse(model, messages, options, …)
  │ 1. getAuth(silent=true)          ← ChatGptAuthManager
  │    access_token 有效（JWT exp -5min 窗口内则先刷新）
  │ 2. findVariant(model.id)         ← chatgpt_catalog（内存缓存）
  │ 3. convertMessages / convertTools / validateRequest（共享，零改）
  │ 4. attachReasoningToHistory？    ← features.reasoningCache=false 跳过
  │ 5. requestKind 分类（共享）       ← 照搬（§8 问题 4 已关闭）
  │ 6. resolveReasoningEffort（GPT）
  │    ← options.modelConfiguration.reasoningEffort（§2.8 通道）
  │      校验 ∈ variant.reasoningLevels，否则 defaultReasoningLevel
  │ 7. buildResponsesRequestBody（共享）
  │    → instructions ✓ / input ✓ / flat tools ✓ / reasoning.effort ✓
  │ 8. transformRequestBody（GPT）：+ store:false + summary:'auto'
  │ 9. buildHeaders（GPT）
  │    Bearer + ChatGPT-Account-Id + originator + UA
  │10. fetchWithRetry → chatgpt.com/backend-api/codex/responses
  │11. !ok 且 401 → onAuthFailure()（重读磁盘→刷新→新材料）
  │    → 重放一次；再 401 → 提示重登（fail-fast）
  │12. processResponsesStream（共享 + 一个新 case）
  │    response.reasoning_summary_text.delta → emitReasoningChunk
  │    （与 reasoning_text.delta 同 dispatch，加法）
  │13. mapResponsesUsage（共享，零改）：OpenAI 四字段 → CC 形状
  │14. usage 后处理（共享，两处按 features 跳过）
  │    calibrateCharsPerToken ✓ / updateFromApi ✓ / DataPart ✓
  │    cache breakdown 警告：GPT misses 恒 0 → 自然不触发，无需特判
  │    scheduleBalanceRefresh？      ← features.balance=false 跳过
```

（步骤 7-8 的关系即 hooks 后处理的落点——共享组装在前，backend
注入在后。）

### 4.4 DeepSeek 行为零变化的机械化证明链

1. `transformRequestBody === identity`（DeepSeek descriptor）；
2. `features` 两开关全 true（现状行为）；
3. `listModels` 返回现 MODEL_VARIANTS 原样；
4. `buildHeaders` 产出与现硬编码头逐字节一致；
5. 新 case（reasoning_summary_text）在 DeepSeek 流上永不触发
   （后端不发此事件）。

→ 回归背书：现有 11 条单测零修改 + `unit_responses` 新增
DeepSeek 路径断言（请求体不含 store/summary）双保险。

## 5. 施工设计

### 5.1 文件级 delta

**src/ 新建三个文件**（遵循 ARCHITECTURE.md 的 vscode-free 提取
先例——逻辑与 vscode API 解耦，单测直接执行真实路径）：

| 文件 | 职责 | 规模 |
| --- | --- | --- |
| `src/backend.ts` | BackendDescriptor 接口 + 两份描述符（纯数据） | ~120 行 |
| `src/chatgpt_auth.ts` | AuthManager 移植：auth.json 读取/JWT exp 解码/OAuth 刷新（JSON body）/文件锁/原子写回；路径与时钟可注入（单测友好） | ~200 行 |
| `src/chatgpt_catalog.ts` | models_cache 读取/校验/visibility 过滤/fallback 目录/effort enum 组装（含 `group:'navigation'` 组件 schema） | ~150 行 |

**src/ 修改四个文件**：

| 文件 | 接缝 | 改法 |
| --- | --- | --- |
| `provider.ts` | 构造加 descriptor；`:1767` 端点分派、fetch 头、`:1333` 目录上报、`:1976` 认证、usage 后处理、构造副作用群、persistReasoning/attach 守卫、错误 UX 三函数 | 参数化+守卫，不改共享语义 |
| `extension.ts` | activate 双实例注册（§4.1 代码块） | ~40 行 |
| `responses.ts` | `buildResponsesRequestBody`（:304）加 hooks 后处理位；`ResponsesInputItem` reasoning 分支预留二期扩展（:55-58） | ~60 行 |
| `types.ts` | GPT 变体扩展字段 + `apiModel` 放宽为 `string` | ~20 行 |

**src/ 零触碰**：utils / tool_names / tool_choice / tool_payload /
tool_limit / reasoning_cache / cache_breakdown / off_peak / vision /
context_usage_service / context_usage / context_usage_webview /
request_kind（§3.1 已逐个判定复用或旁路）。

**src/ 之外**：

| 位置 | 改不改 | 理由 |
| --- | --- | --- |
| `package.json`（根） | **必须** | 双 vendor 贡献（不带 managementCommand）；`deepseekv4.chatgpt.*` 配置键（enabled/autoRefreshToken/authFilePath/modelsCachePath/originator/requestTimeoutSec 自 chatgpt-provider 移植；综合化改名时统一迁移，现有 `deepseekv4.*` 键不动）；test:unit 串联追加 |
| `test/` | **应** | 新增 unit_chatgpt_auth / unit_chatgpt_catalog，扩展 unit_responses（§5.4） |
| `CHANGELOG.md` | 发布时 | 一条版本记录 |
| `resources/` `scripts/` `assets/` | 不动 | 图标/walkthrough/prepare-icon 与 vendor 无关 |
| `.vscodeignore` `eslint.config.mjs` | 不动 | 新 src 文件自动纳入 eslint；施工时核对 test 打包排除 |
| `tsconfig.json` | **必须** | include 本地 `vscode.proposed.chatProvider.d.ts`（照抄 fork `src/vscode-dts/`）——`@types/vscode ^1.106` 无 `configurationSchema`/`modelConfiguration` 两字段，不补则对象字面量 excess property 编译失败（§2.8） |
| `README.md` `docs/` | 不动 | 本文档即 SSOT；品牌文案随改名周期统一做 |

### 5.2 模块实现要点

**认证（chatgpt_auth.ts）**：构造注入 `{authPath?, now?}`；getAuth
流程：读 auth.json → 解 access_token JWT exp → 剩余寿命 <5min 且
autoRefreshToken 开 → 刷新（JSON body，§2.5）→ 文件锁
（`auth.json.lock` 独占创建，5s 超时降级只读）→ 原子写回
（tmp+rename，refresh_token 轮换必持久化）。onAuthFailure：重读
磁盘（他进程可能已刷新）→ 仍过期 → 刷新一次。UA 沿用
`deepseek-v4-vscode-chat` 壳名（低调，与 originator 分工——后者
才是客户端身份）。

**目录（chatgpt_catalog.ts）**：启动读 `$CODEX_HOME/models_cache.
json` → `visibility==='list'` 过滤 → CatalogEntry[]
（context_window/2 为 maxInputTokens，output 保守 64K）；坏 JSON/
缺文件 → fallback 静态目录（§2.6 lineup）；每模型
`configurationSchema` 组装（§2.8 渲染条件全满足）：

```ts
configurationSchema: {
    properties: {
        reasoningEffort: {
            type: "string",
            title: "Reasoning effort",
            enum: entry.reasoningLevels,             // models_cache
            enumItemLabels: …首字母大写…,
            enumDescriptions: …models_cache efforts 描述…,
            default: entry.defaultReasoningLevel,
            group: "navigation",                     // 必填，否则不渲染
        },
    },
}
```

机制移植 InsightOS extension.js:469-482 已验证实现（vendor 不变，
渲染路径一致）。**`default` 必填**（非建议）：上游
`_resolveModelConfigurationWithDefaults` 靠它填 value，且 fork 的
picker label 兜底补丁在官方 VS Code 不存在——缺 default 会导致
按钮文本空白（§2.8 可移植性风险 1）。**effort 读取不走配置系统**：
picker 选择由 core 经 `options.modelConfiguration.reasoningEffort`
回传（§2.8 完整链路），`resolveReasoningEffort` 读它、校验属于
enum、失败则 fallback 到 default（参照 `anthropicProvider.ts:259-263`
的防御式写法）——**不得**用 `getConfiguration().get()` 读（读不到，
非 settings 体系）；retirement → `warningText`。

**transformRequestBody（GPT）**：

```ts
(body, variant) => {
    body.store = false;
    if (variant.thinking && body.reasoning) {
        (body.reasoning as Record<string, unknown>).summary = "auto";
    }
    return body;
}
```

（effort 不在本 hook 内注入——它由主流程调
`resolveReasoningEffort(variant, options)` 解析（GPT 读
`options.modelConfiguration`，§2.8；DeepSeek 读全局设置并 coerce）
后作为 `effort` 参数传入 buildResponsesRequestBody，参数类型从
`"high"|"max"` 放宽为 `string`，DeepSeek 侧逻辑等价搬移。）

**缺态 UX**：无/坏 auth.json → 模型列表仍显示（复用 statusIcon
warning 模式），tooltip 指引"Codex 桌面端或 codex login 登录"，
**绝不弹 API key 输入框**（认证语义不同；keyring 模式分文案）。

**与 fetchWithRetry 的交互**：401 属 4xx 非 429，不被重试直接
返回——onAuthFailure 干净接入；429/5xx 自动重试 3 次（1s/2s
退避）订阅限速下无害；per-attempt 5min 超时覆盖 xhigh/max 长思考
——**GPT 不再单设 requestTimeoutSec**，复用共享默认（设置面
简化）。

### 5.3 实施步骤（步骤 × 接缝 × 验证）

| # | 步骤 | 接缝 | 验证 |
| --- | --- | --- | --- |
| 1 | Backend 参数化 | 常量引用点改 `this.backend.*`；DeepSeek 描述符=现状封装 | 现有 11 条单测零修改 + DeepSeek E2E 全绿（字节等价） |
| 2 | ChatGptBackend 骨架 | 双注册；认证只读；hooks 注入 store/summary/instructions | picker 出现 GPT 模型、纯文本对话通、日志 effort 生效 |
| 3 | 思考块 | `reasoning_summary_text.delta` case → 共享管线 | 可折叠思考块（差异报告现象二消除） |
| 4 | 工具桥接线 | 零改动复用（call_id 已对齐，flat tools 同形） | 真实工具气泡往返（现象一消除）；观察 reasoning item 降智/400（§8 问题 7） |
| 5 | 动态目录+effort 组件 | chatgpt_catalog + configurationSchema + `resolveReasoningEffort` | xhigh/max 档可见可切且**选择经 `options.modelConfiguration` 真实生效**（日志 effort= 与 UI 选择一致）；目录回退生效 |
| 6 | 刷新与缺态 | AuthManager 完整移植+锁+401 状态机+缺态分文案 | 过期懒刷新演练、双写共存、keyring 分文案 |
| 7 | 双方回归+交付 | — | §6 DoD 全绿 → IIOS 重启验证 GPT 仍可用（vendor 未变，会话零中断）。**内置 chatgpt-provider 已于 2026-09-08 提前删除**（用户裁决"不做冗余"：综合适配器已完整移植其全部能力，同 vendor `insight-codex` 双注册冲突，且未 commit 过 → git 零残留） |

### 5.4 测试补强

- `unit_chatgpt_auth.mjs`：JWT exp 解码（base64url 变体）、过期
  判定边界（5 分钟窗口）、刷新请求体形状（JSON 非 form）、
  RefreshResponse 三字段可空容错、refresh_token 轮换持久化、
  锁竞争降级只读。
- `unit_chatgpt_catalog.mjs`：models_cache 解析容错（坏 JSON/
  半写/缺字段）、visibility 过滤、fallback 触发、effort enum
  组装（含 retirement warningText）。
- `unit_responses.mjs` 扩展：GPT hooks 下请求体含
  `store:false`/`reasoning.summary:'auto'`/`instructions` 断言；
  **DeepSeek 路径请求体字节不含上述字段**（双向兼容回归）。
- 现有 11 条单测零修改通过（共享层零语义变化的证明）。

## 6. 验收（DoD）

- **GPT 三对齐**：工具气泡（真实往返非文本表演）、可折叠思考块、
  effort 档位（minimal→xhigh/max）可配可感、暗语双侧对齐、用量
  上报（OpenAI 形状四字段→native context indicator）。
- **角色保真回归**：多轮召回——三轮会话模型从早期 assistant 轮
  召回暗语；system 权威——排他指令被遵守（验证 instructions
  生效而非拍平淹没）。
- **稳定性矩阵**：3 会话并发流式互不串扰；50 轮长跑无 SSE 句柄/
  定时器泄漏；目录回退——models_cache.json 改名后 fallback 生效
  且 picker 标注 stale。
- **凭据卫生**：401/刷新演练（篡改 token→提示重登不挂起；置过期
  JWT→自动刷新且桌面端不受影响）；日志永不打印 token 明文（只打
  exp/前 8 字符）；auth.json 损坏只读不写；文件锁覆盖多 IIOS
  窗口多宿主竞争。
- **DeepSeek 零退化**：现有全部行为回归全绿（含 reasoning cache、
  vision、balance、context indicator）。
- **共存**：同一 picker 内两系模型自由切换，各自全能力。
- **删除后完好**：内置 chatgpt-provider 删除后 GPT 链路完好
  （vendor 未变，会话零中断）。

## 7. 边界与非目标

### 7.1 工程边界

- 多模态 `input_image`（GPT 视觉）二期；本期纯文本+工具。
- 综合适配器改名/配置命名空间统一：后续品牌动作，不阻塞。
- DeepSeek reasoning cache 不为 GPT 强行启用（语义不同，跳过；
  §2.7 官方佐证）。
- 不改 InsightOS fork 源码（防御修复与 enabler 保留，服务所有
  适配器）。

### 7.2 技术边界

- **配额不开放**：5 小时窗口/周限额/plan 模型门在服务端，撞墙
  即 fail-fast 报错，不做绕限速设计。
- **无 codex agentic 能力**：shell/review/compaction/memories 不
  存在——设计意图（宿主有自己的工具/MCP/技能），非缺陷。
- **模型退役动态**：目录不硬假设模型名（retirement→warningText）。

### 7.3 合规与风险边界（维持原裁决）

- **性质**：自有订阅、自有凭据、官方开源客户端同款协议、消耗
  自己配额——与 codex CLI 同风险类；但非官方客户端消费 ChatGPT
  订阅 token 未被官方明确背书，合约姿态灰。
- **服务端可感知度**：低（originator/UA 仿 CLI、store:false、
  默认无 attestation 均在 CLI 正常行为包络内）。
- **红线（永不触碰）**：转售/共享 token、多账号轮换绕限速、伪造
  attestation、大规模自动化体量、伪装官方客户端更新通道。
- **账号边界（1.5.101）**：允许挂载本人控制的独立 Codex 目录；一次请求只用一个账号，手动选择默认值，已绑定会话须确认改绑。严禁共享凭据、合并额度或按限额自动轮换。认证与模型目录覆盖只取用户级配置。详见[多账号规格与验收台账](./GPT_MULTI_ACCOUNT.md)。
- **回退退路**：官方桌面/CLI 永远是无风险退路——纯路径故障时
  人工切 Codex 扩展窗口（openai.chatgpt 官方 UI）或终端 `codex`
  （同凭据）；`codex login` 重登后本适配器自动恢复；**不在代码内
  保留自动兜底开关**。

### 7.4 复核（2026-12-09，官方文档 / 源码 / changelog 三通道）

- **条款**：2026-01-01 生效版 Terms of Use 红线为凭据共享、绕限速/
  保护措施、逆向、自动提取数据、转售分发服务；**无**“订阅凭据仅限
  官方客户端”或“禁止第三方客户端”明文。自有账号、自有本机凭据、
  官方开源客户端同款协议、消耗自己配额 → 与 codex CLI 同风险类；
  “非官方客户端消费订阅”仍无明确背书，灰区维持 §7.3 原裁决。
- **官方文档姿态**：learn.chatgpt.com/docs/auth 明确桌面/CLI/IDE
  共享缓存登录态（`~/.codex/auth.json` 或 OS keyring），新增
  `cli_auth_credentials_store`（file/keyring/auto/ephemeral）与
  `requires_openai_auth`（官方支持经 LLM 代理使用 OpenAI 认证）。
  本机实测为 file 存储且桌面端持续刷新 auth.json（2026-12-09）。
- **协议未变**：codex-rs main 的 CLIENT_ID、refresh JSON 体、
  `auth.openai.com/oauth/token`、8min/5min 刷新窗口、
  `DEFAULT_ORIGINATOR=codex_cli_rs` 均与 §2 一致。新增 agent
  identity / workload identity 为企业/managed 可选层，个人订阅
  文件凭据路径不受影响。
- **客户端跟进**：官方 CLI 0.175.0（2026-12-09）。本扩展 UA 版本
  由硬编码 0.146.0 升为默认 0.175.0，并新增
  `llmProvider.chatgpt.clientVersion` 覆盖项以便随官方更新。
- **模型供给**：GPT-6.2 Astra/Sol（2026-11-17 发布）已在本机
  models_cache.json（2026-12-09 刷新）中，动态目录直接可用；
  gpt-5.6/5.5 进入退役流程（retirement_at → 警告文案）。
- **封号信号**：openai/codex issues 近期 403 多为 Cloud/Work/
  WebSocket/Cloudflare 功能故障，未见“复用本机登录态即封号”的
  集中报告；与 AGY 社区 12 月初封号潮不同类。无免封号保证。

## 8. 开放问题

1. ~~instructions 注入点位置~~ **已关闭（2026-09-08）**：
   `messagesToResponsesInput` 已提取 system→顶层 instructions
   （responses.ts:324），DeepSeek Responses 路径与 GPT 同形，零
   改动复用。
2. GPT 的 `tool_choice` 语义：`convertToolChoiceToResponses`
   （:262）直接复用（§3.1 已判定同语义——实施时 E2E 确认即闭）。
3. parallel function calls（一轮多工具调用）的 ToolCallPart 连发
   与 DeepSeek echo 指纹的交互（call_id 配对已核对无误；剩余
   仅指纹形状匹配——GPT 跳过指纹后此问题实际消失，实施时确认）。
4. ~~request_kind 用量上报分类是否照搬~~ **已关闭（2026-09-08）**：
   分类器输入是 Copilot 宿主的 system prompt 前缀与工具名单——
   与 backend 完全无关，零改动照搬。
5. Open VSX/Marketplace 发布节奏：GPT backend 默认启用还是
   preview 开关（auth.json 属个人订阅凭据，对外分发文案需中性；
   与 §7.3 低调原则联动）。
6. 长上下文行为：272k 为目录宣称值，订阅后端实际截断策略未实测
   （§6 长跑矩阵覆盖）。
7. GPT reasoning item 回传透传（二期，**成本已下修**）：官方协议
   要求回传（含 encrypted_content），服务端宽容度未知；一期不
   透传，步骤 4 E2E 观察降智/400 信号。**若需补，方案已定且无需
   再调查**（§2.8）：流侧 `output_item.done` 的 reasoning 分支改
   三分支构造 `new ThinkingCtor(summaryText, item.id, {encrypted_content})`
   （15-25 行，参照 `languageModelAccess.ts:844-848`）+ 回传侧
   `messagesToResponsesInput` 加**可选参数**注入 reasoning item
   （20-30 行，参照 `anthropicMessageConverter.ts:16-32` 的
   instanceof 分支模式；DeepSeek 传 undefined 字节零变化；item 须
   位于所属 assistant 轮的 function_call items 之前）——合计
   **40-55 行**，不需自建 Map（core 已内建跨轮闭环）。残留风险：
   聊天视图跨用户轮次 thinking 被 `toolCalling.tsx:133-138` 门控
   丢弃（轮内工具循环不受影响）；若实测跨轮降智，修法是给 fork
   endpoint 暴露 `apiType`（core 侧补丁）。

## 9. 附录：证据索引

- **probe 实证**（InsightOS `docs/specs/active/10.纯订阅直连路径`
  冻结契约）：端点/头/store:false/summary 缺失零事件/token 寿命
  237h/多轮角色保真/effort low-high 对照。
- **官方 API 参考**（Context7 `/websites/developers_openai_api`）：
  streaming-events 形状/reasoning 指南/function-calling 指南/
  prompt-caching 指南/pricing。
- **Codex 官方文档**：developers.openai.com/codex/auth（凭据三
  模式/CODEX_HOME/共享登录）；learn.chatgpt.com/docs/models
  （lineup；URL 加 `.md` 得纯 Markdown）。
- **openai/codex 源码**：codex-rs/login/src/auth/manager.rs（CLIENT_ID
  /RefreshRequest/RefreshResponse/401 状态机/刷新节奏）、
  default_client.rs:40（originator）、codex-api/src/endpoint/
  responses.rs（端点拼合）。
- **本仓库精读**（2026-09-08，17/17 文件至末行）：§3.1 锚点表
  全部出自本次全文精读。
- **fork 宿主一手核实**（§2.8，两轮独立调查 + 已验证实现交叉
  互证）：configurationSchema 回传链路（modelPickerConfiguration.ts
  /chatModelConfigurationStore.ts/languageModels.ts/extHost
  LanguageModels.ts）、proposal 门（extensions.ts:326/:466、
  extensionsProposedApi.ts:36/:104/:112、product.json 零白名单）、
  ThinkingPart 签名与 includeEncryptedThinking 闭环（agentHostByok
  LmHandler.ts:82/:215-227/:306-330、toolCallRound.ts:90-122、
  toolCalling.tsx:133-138、languageModelAccess.ts:842-849）；参照
  实现 anthropicProvider.ts:259-263/:763-769、
  anthropicMessageConverter.ts:16-32、byokModelInfo.ts:22-26。
- **可移植性核验**（§2.8 末节，2026-09-08）：`git diff
  main...HEAD -- <file>` 逐文件比对 fork 与上游（fork 39 commits
  ahead，main = 上游 microsoft/vscode 同步点）——承载 §2.8 结论的
  10 个文件中 9 个 fork 未改动（结论 = 上游行为）；唯一 fork 特有
  补丁为 modelPickerConfiguration.ts 的 label 兜底（规避方式已内建：
  schema `default` 必填）。
