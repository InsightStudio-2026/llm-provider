# LLM Provider

中文 | [English](README.en.md)

在 GitHub Copilot Chat 中，通过一个 **LLM Provider** 分组使用 **DeepSeek、GPT／ChatGPT 订阅、Qwen、GLM 和 Gemini**。支持 **VS Code 1.106.0 及以上**，也适用于具备对应扩展 API 的兼容分支；当前已在官方 1.106.0 和 1.136.2 中完成隔离宿主验证。

> **社区共建与风险提示**：本扩展自有及 MIT 来源代码采用 MIT，欢迎 fork、修改、分发和贡献；不保证合并或维护时效。产品面向 VS Code，兼容分支与历史验证不是当前全功能保证。现有 Gemini 订阅 OAuth / BAIC 直连及本机桥接属于高风险实验性实现，**不是官方 `agy` CLI / ACP 接入**，不推荐启用，也不承诺合规、免封号或全模型能力无损。Google [条款第 6 条](https://antigravity.google/terms/)区分受支持的官方 agent 前端 / 委托与禁止的凭据复用、原始模型代理及个人额度共享。使用前核对条款；不需要订阅实验通道时关闭 `llmProvider.gemini.subscription.enabled` 和 `llmProvider.gemini.subscription.localBridge.enabled`。API 通道不等于订阅通道。

该实验通道不再捆绑 OAuth 客户端凭据。具备授权且仍选择启用的用户，须在启动 VS Code 前设置 `LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID` 与 `LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET`；可选的第二组凭据使用 `LLM_PROVIDER_GEMINI_OAUTH_ALT_CLIENT_ID` 与 `LLM_PROVIDER_GEMINI_OAUTH_ALT_CLIENT_SECRET`。这只是客户端配置，不代表 Google 授权或服务条款许可。

## 开始使用与重新打开设置

1. 按 **Ctrl+Shift+P**（macOS 为 **Cmd+Shift+P**）打开命令面板。
2. 搜索并执行 **LLM Provider：设置后端**。即使之前关闭或跳过了引导，也可以随时用这个命令重新打开。
3. 配置所需后端。**Qwen、GLM 和 Gemini 默认未启用**：分别打开它们的启用开关，再配置对应通道的 API 密钥。
4. 更改后端启用开关后，点击设置页的 **重新加载窗口**。
5. 在聊天的模型选择器中展开 **LLM Provider**，选择具体模型。

**模型是否显示与 Key 是否正确是两件事。** 后端未启用时不会注册模型；启用并重新加载后，内置模型即使尚未配置 Key 也可以出现在列表中，但发送请求前仍需完成鉴权。设置中的空模型列表也会隐藏相应模型。

## 五类后端

| 后端 | 配置方式 | 说明 |
| --- | --- | --- |
| **DeepSeek** | API 密钥 | 保留推理缓存、工具调用、图片、用量和余额功能，支持 Chat Completions 与 Responses。 |
| **GPT／ChatGPT** | Codex OAuth 登录 | 读取 Codex 凭据与模型目录，不使用普通 API Key；采用独立的 Responses 请求和刷新流程。 |
| **Qwen** | 独立通道的 API 密钥，或明确选择无需鉴权 | 默认国内 Token 套餐；保留国内／国际 Coding 套餐、国内／国际标准 API 和自定义兼容服务。 |
| **GLM** | 独立通道的 API 密钥 | 默认国内 Coding 套餐；支持国内／国际 Coding、标准 API、自定义 URL，以及 OpenAI／Anthropic 协议。 |
| **Gemini** | Google AI Studio 的 API 密钥 | 直接对接官方 GenerateContent 流式端点；内置当前世代模型目录，支持自定义模型与思考档位。 |
| **Gemini 订阅** | Google 账号订阅登录（BAIC 消费者电网） | 与 Antigravity 同一电网：生成走 BAIC 消费者门（daily-cloudcode-pa，实测即 Antigravity 语言服务器出话的门）；Gemini 系与 Claude 系模型共用订阅配额池；目录为策展种子 ∪ 服务端选择器表（fetchAvailableModels 的 ModelDetails：显示名/上下文/能力）∪ 配额桶（额度注记与 wire 变体）。 |

Qwen 国内 Token 套餐和 GLM 国内 Coding 套餐已有默认服务地址，通常不需要另外填写端口。Qwen 标准 API 或自定义服务需要填写控制台提供的基础 URL。不同通道、端点的密钥互不通用，扩展不会静默回退到其他计费通道。

## 配置密钥与管理模型

可以从设置页操作，也可以直接在命令面板执行：

- **LLM Provider：管理 DeepSeek API 密钥**
- **Qwen：设置当前通道的 API 密钥**
- **Qwen：管理连接与密钥**
- **GLM: 设置 API Key**
- **GLM: 管理模型与连接**
- **Gemini：设置 API Key**（保存前经官方 `models.list` 实测校验，可选仍然保存）

密钥保存在 VS Code 的 SecretStorage 中，不写入项目文件或 settings.json。GLM 的密码输入框会显示凭据对应的端点；如果等待输入期间连接发生变化，保存会被拒绝，以免把某个服务的 Key 写到另一个服务。

本地检测到凭据只代表已经保存，不代表服务端已验证其有效性。需要主动测试时，请使用对应测试或查询命令；真实模型测试会消耗服务配额。

## Qwen 连接、思考与用量

**1.5.108 · Token Plan 接入 GLM-5.4**：中国 Token Plan 通道新增内置 **GLM-5.4**（智谱 Loop Transformer 旗舰，原生视觉，1M 共享上下文 / 128K 输出）。使用现有 Token Plan 密钥即可，无需另配 GLM 账号；思考按官方 GLM 方言发送（不可关闭，low/high/max，默认 max），选择器显示为 **GLM-5.4 (China Token Plan)**。GLM 官方后端目录也同步新增 GLM-5.4。

**Qwen：添加连接**可以选择 API 密钥或无需鉴权模式，适用于本地或明确公开的兼容服务。停用的连接仍能在连接管理中找到并重新启用。

模型定义和覆写支持：

- `thinkingEffort.levels/default`：可选推理档位及默认值。
- `enableThinking`：没有强度覆盖时使用的模型级思考开关。
- `reasoningProtocol`：明确选择 Qwen、GLM 或 reasoning_effort 参数格式。
- `includeUsage`、`outputParameter`：控制用量请求与输出上限参数。
- `reasoningEffort: auto`：不发送显式思考参数，由服务端决定。

`llmProvider.qwen.transport` 和每个连接的 `transport` 可设置重试次数、退避上限、响应头超时及流空闲超时，并遵循服务端 Retry-After。只有 Qwen 请求会在明确的参数拒绝响应下尝试受控兼容调整，最多调整两次。

用量状态栏显示最近一次正式会话的输入／输出 Token；**~ 表示本地估算**，不会冒充服务端数据。**Qwen：查看用量**提供本次、会话累计和缓存命中信息。自动余额刷新默认关闭，只使用已配置的同源接口；OpenRouter 需要独立的管理凭据。**Qwen：测试连接**会主动发送短请求。

含斜杠等特殊形式的原始模型 ID 使用无歧义的公共 ID。升级旧配置时，必要时重新选择这些自定义模型，并更新对应视觉策略；常见内置模型 ID 保持不变。

## Gemini 模型与思考档位

**1.5.107 · 多窗口目录与媒体模型**：同一 VS Code 配置、同一订阅身份的窗口在首次枚举时恢复本地目录，每 5 秒检查一次更新，快照有效期 1 小时。只保存模型元数据和配额桶的模型 ID，不保存登录令牌、提示词或剩余额度。无快照时使用内置目录；后台联网仍默认关闭，可点击底部额度菜单的 **Gemini** 刷新。升级时请在活动任务结束后重载所有窗口。

订阅与 API 通道均将已识别的专用媒体生成模型（例如 Nano Banana、Imagen、Veo）排除在聊天列表之外。能看图不代表能返回图片。普通视觉模型仍可接收图片；这不禁用宿主单独提供的生图工具。第三方模型直接返回媒体的上游限制见 [microsoft/vscode#353552](https://github.com/microsoft/vscode/issues/353552)。

Gemini 后端直接对接官方 GenerateContent 流式 REST 端点，不经任何 OpenAI 兼容层。内置目录覆盖当前世代模型（`gemini-4-argon`、`gemini-3-pro-preview`、`gemini-3-flash-preview`、`gemini-2.5-pro`、`gemini-2.5-flash`）；`llmProvider.gemini.customModels` 可追加自定义条目，声明输入／输出预算、思考档位与图片能力。

思考档位按三级解析：模型选择器配置 → 请求级参数 → 全局 `llmProvider.gemini.thinkingLevel`（`auto`／`low`／`medium`／`high`／`xhigh`）。`auto` 不发送思考参数，由模型使用默认值；其余映射为官方 `thinkingLevel`（LOW／MEDIUM／HIGH／XHIGH），仅对当前模型支持的档位生效（`xhigh` 为第四档，`Gemini 4 Hydrogen` 支持）。思考过程以 ThinkingPart 呈现，宿主不支持该部件时回退一次性 `💭 Thinking...` 提示。

工具与消息格式由扩展完成双向桥接：VS Code 工具 schema 转换为 Gemini Schema（联合类型扁平化、可空标注、枚举过滤）；工具结果按函数名与历史调用配对并置入 user 角色；图片以 `inlineData` 传递。Gemini 3 函数调用伴随的 thoughtSignature 由扩展本地缓存并在后续请求回传，避免官方文档警告的函数调用退化。

用量接入 Copilot 原生上下文指示器，标题生成等辅助请求不计入；token 计数为本地估算。**Gemini：测试连接** 会主动调用 `models.list`；`llmProvider.gemini.baseUrl` 可在兼容代理场景覆盖官方端点。

**订阅通道**（`llmProvider.gemini.subscription.enabled`）：执行 **Gemini：登录 Google 订阅（Code Assist）** 完成一次浏览器 loopback 登录（凭据仅存本扩展 SecretStorage）。登录后可用 Gemini 系与 Claude 系模型（如 `claude-opus-5-5`），额度为你的 Google 订阅池（与 Antigravity 共享）；目录取「策展种子 ∪ 服务端选择器表 ∪ 配额桶」并集：显示名与上下文窗口优先采用服务端 ModelDetails（`displayName`/`maxTokens`/`maxOutputTokens`），配额桶提供逐模型剩余额度与生成 wire 变体，**Gemini：查看订阅配额** 显示档位与逐模型剩余。**生成走 BAIC 消费者门**（`daily-cloudcode-pa.googleapis.com/v1internal`）：本机 Antigravity 语言服务器日志实测，无 Code Assist 席位的消费者账号在此门正常出话（streamGenerateContent 返回 ResponseID）；Code Assist 席位门与模型路径仅作后备并记录进诊断。`llmProvider.gemini.subscription.experimentalGeneration`（默认开）可关闸回到诊断态。该通道为透传推理端点，服务端不注入提示词或工具，1.4.x 的纯净对话旋钮同样适用。

官方参数敞口对齐 AI Studio 面板：`safetyMode`（安全拦截三档）、`maxOutputTokens`（上限 1048576）、`includeThoughts`、`temperature`／`topP`（-1 = 不发送）、`stopSequences`（≤5）、`mediaResolution`（图片/PDF 视觉分辨率）与内置地面工具 `googleSearch`／`urlContext`／`codeExecution`（与函数工具互斥，广播函数工具时自动抑制）。

## 宿主提示词策略与纯净对话（全后端）

`llmProvider.systemPromptMode`（沿用／追加／覆盖）与 `llmProvider.systemPromptText` 在统一分发层改写宿主系统提示词，对五类后端一致生效，仅作用于真实对话轮（辅助请求豁免）。覆盖模式留空自定义文本 = 完全不发送系统提示词。`llmProvider.advertiseTools` 设为 false 后真实对话轮不广播工具 Schema。

宿主还会以 XML 标签向 **user 轮**注入 IDE 状态（活动编辑器、日期/终端/todo、会话开头的工作区结构与 OS 信息）——这是覆盖系统提示词后模型仍能感知环境的原因。`llmProvider.environmentContextMode`（沿用／剥离每轮 IDE 状态／连会话环境一并剥离）按白名单移除这些注入，保留你的真实提问与显式 #file 附件，未知标签不误伤。叠加“覆盖 + 关闭工具广播 + 连会话环境一并剥离 + 新会话”可获得最接近模型原生控制台的纯净对话；代价是 Agent 能力退化与环境感知缺失，故默认全部关闭。

## 图片与视觉代理

`llmProvider.vision.backends` 设置后端策略，`llmProvider.vision.models` 设置模型级策略；模型级设置优先。

| 值 | 含义 |
| --- | --- |
| `inherit` | 沿用后端既有行为，默认值。 |
| `off` | 关闭图片处理。 |
| `native` | 直接使用模型原生图片能力。 |
| `proxy` | 先由视觉代理生成文字描述，再交给聊天模型。 |
| `mcp` | 保存图片并交由支持图片的 MCP 工具读取。 |

只有明确选择代理或 MCP 后才执行相应预处理；默认策略保留 DeepSeek／GPT 的既有行为。执行 **LLM Provider：配置视觉代理**，可选择 VS Code 中的视觉模型，或独立的 OpenAI／Anthropic 兼容端点。代理凭据按端点 URL 隔离。

GLM 的 MCP 总开关 `llmProvider.glm.mcp.enabled` 默认关闭，启用后需要重新加载。Coding 套餐推荐预设包含总开关，并提供重载入口。**GLM：配置 MCP 凭据来源**可独立管理官方或私有凭据；自定义服务需要声明凭据通道，不能自动借用私有聊天端点的 Key。

## 语言

扩展详情、更改日志、命令名称及 VS Code 原生设置说明默认使用中文，**不要求将整个编辑器切换为中文**。本页和[更改日志](CHANGELOG.md)均保留英文版本链接。

也可以在命令面板执行 **LLM Provider：查看英文说明** 或 **LLM Provider：查看英文更改日志**，直接打开随扩展安装的本地英文文件，无需访问网站。

运行中的管理页面和模型思考选项可在 **LLM Provider：设置后端** 中切换语言，也可设置 `llmProvider.uiLanguage`：

- `auto`：优先跟随 VS Code 界面语言，无法获取时回退到操作系统语言。
- `zh-CN`：简体中文。
- `en`：英语。

此选项控制运行界面，不会动态切换 VS Code 加载的静态详情、日志和设置文案。配置键、模型 ID、协议名称和发送给模型的默认提示词保留原值，翻译不会重写现有配置或改变请求。

VS Code 会根据配置键自动生成部分字段名，例如 Auth Mode、Reasoning Effort；这些标识以及编辑器自身的通用按钮不由扩展文案替换。对应的设置说明和可选项均提供中文。

## GPT 多账号与会话绑定

通过命令面板 **GPT：管理订阅账号和会话绑定**，或在 GPT 额度页点击「管理账号与会话」。原「本机 Codex」继续读取 `CODEX_HOME` 或用户级 `authFilePath`、`modelsCachePath`，不读取项目提供的凭据路径。

1. 在受信任的本机窗口选择「添加账号」，输入别名，在官方浏览器页面选择自己的另一个账号。需要 PATH 可用的官方 Codex CLI 和文件型订阅登录。Windows 独立目录在 `%LOCALAPPDATA%\llm-provider\codex-homes`。也可选择「挂载已有 Codex 目录」，只挂载本人控制的可信目录，不复制凭据。目录缺失时用账号菜单的「刷新 Codex 模型目录」。仅系统钥匙串的登录不能直接挂载。
2. 点击账号直接设为新会话默认账号。同一 VS Code 配置的各窗口共享此选择。选「查看此账号的额度与请求统计」只改变当前窗口的视图；用「刷新所有账号额度」查询各套餐的实际窗口。不会因额度不足或请求失败自动切号。
3. 已绑定的 GPT 对话继续使用原账号。请在切换前先让希望保留的旧会话用原账号发起一次请求。原登录移到其他目录时自动恢复，重复身份只展示一次。需换账号时可在弹窗直接确认；主动改绑请先停下 Agent，在「高级管理 → 查看或改绑最近会话」核对模型、时间和会话代号。确认后历史和附件可能重新发送到目标账号。多账号下宿主缺少会话标识时拒绝请求；不根据 IDE 窗口猜测归属。
4. 移除非默认挂载不会删除凭据，原会话不会自动改用其他账号。「退出此独立 Codex 登录」仅供扩展新建的独立登录使用，需额外确认。不要分享或提交登录目录。

普通 429 按有限退避处理。明确的订阅额度耗尽在生成前被 HTTP 拒绝时，可确认换账号并继续一次；不自动轮换，不重放已开始的流，也不保证宿主跨额度周期保持运行。

**有额度但找不到模型？** 额度和模型目录分别更新。扩展先找回原登录身份，再校验该账号自己的模型目录。受信任的 Windows 本机窗口可通过签名验证的 Codex 桌面端 CLI，为扩展创建且未自定义配置的独立目录按需刷新。若仍缺模型，请在「高级管理 → 选择账号 → 刷新 Codex 模型目录」重试或选择该账号支持的模型。无需为了刷新目录而重新登录。

## GPT 刷新与配置状态

**1.5.109 · 上游安全策略拦截清晰提示**：识别 OpenAI 网络安全（Daybreak）与内容安全策略拒答，直接标明非网络或扩展故障并给出改写、换模型或新开会话建议；同时对宿主即时重放的完全相同请求做 15 秒滑窗／30 秒上限短路，避免重复触发 5 次无效上游重试（改写消息、换模型或换号不受影响）。

GPT 函数工具允许省略可选参数。例如 `create_session` 不必为了补齐字段而指定 `workspace` 或 `contextTier`；`write_agent` 应只选一种收件方式。宿主仍负责校验参数、模型权限和可用上下文档位。

目录明确支持的模型可在「思考强度」选 **Ultra**。它使用目录指定的多智能体推理强度，在宿主提供 `task` 时提示主智能体并行委派适合拆分的工作。是否实际委派由模型和宿主决定；简单任务或没有委派工具时可以单独完成。并行工作可能消耗更多额度。Ultra 不等于 Fast，也不改变子智能体的模型设置。

GPT 面板的「最近请求」是同账号各窗口最近结束的一次对话调用，不是当前选中项。面板分别显示请求与路由提示是否一致、终态 `service_tier` 和实测速度。`priority` / `fast` 表示回报 Fast，`default` / `standard` 表示回报 Standard，`flex` 单列；缺失或 `auto` 才是未明确档位。即使实测更快也不会改写回执，倍率不代表计费。面板保留系统指令 Token 估算及已验证追加历史下的「上轮输入 − 本轮命中」差额与连续重复次数。

要观察生成速度，可选择「优先 WebSocket（实验）」并确认最近请求实际为 WS。有效引擎计时按总输出 Token（含推理和工具）除以服务端生成耗时；HTTP 只在正文持续到达、无工具且能扣除推理 Token 时估算正文到达速度。全程速度另计，包含等待。插件不自动发送测速请求。

对照时，在 30 分钟内用同一账号、模型、推理档、传输方式和相似长度的任务交替选择 Standard 与 Fast。可比样本需输出类型一致、输入和测量的输出量相近、缓存命中比例相近且未重试。至少 3 次请求并回报 Standard 才显示基线及本次 Fast 倍率；另有至少 3 次可比 Fast 请求才显示两组中位数之比。详见[判定条件](./docs/OPENAI_SUBSCRIPTION_PLAN.md#速度回执与实测)。

GPT 订阅请求（HTTP 与 WebSocket）统一按 Codex 方式把系统指令作为首条 `developer` 消息放入 `input`，并附带 `x-codex-routing-hint` 头，避免顶层 `instructions` 长期不计入前缀缓存。本地 Token 估算不再重复计入工具定义，也不再因共享字符比例偏低而误拦截接近上限的对话或自动压缩。

对目录声明支持快速档的 GPT 模型，在模型配置卡片的 **Speed** 中选 **Standard** 或 **Fast**（消耗更多额度）。VS Code 通过同一供应商下的标准条目与 `-fast` 条目配对显示此控件，两者都需可见。旧版宿主可能直接列出两个条目。

**∞ Persistent** 让模型按时间预算自主推理，不提供固定思考强度。需要指定 High、Max 或 Ultra 时请选择普通条目。订阅适配器按 Codex 方式使用模型目录中的指令和截止时间；当前每次请求重新生成截止时间，不保证宿主能连续运行 24 小时或在关闭窗口后继续执行。

模型列表合并各账号的目录，同一 ID 只显示一次。若新会话默认账号的目录没有该选项，悬浮提示会说明。选择条目不会自动切换账号；请求仍以对话绑定账号的目录为准。

GPT 的主动刷新和 401 恢复按凭据文件协调。取得锁后重新读取凭据，避免重复刷新和过期结果覆盖；锁繁忙时提示重试，不会绕过锁写入。其他应用可能使用不同锁协议，因此不能仅靠本扩展完全协调所有外部 OAuth 写入。

GPT 状态栏悬浮窗显示订阅剩余额度和同一配置、同一账号各窗口最近 30 分钟的用量。缓存命中率只统计服务端报告了缓存用量的请求：累计缓存输入除以这些请求的累计输入；未报告不算零命中，另列覆盖范围。

`llmProvider.chatgpt.transport` 默认 `shadow`：实际仍用 HTTP，在本地比较请求历史，估算工具续轮的增量资格和 WS 请求体大小。选择 `auto` 尝试长连接（无工具或全量帧超过 4 MiB 时优先 HTTP）；`websocket` 优先尝试 WS；`http` 关闭评估。`llmProvider.chatgpt.prewarm` 控制新连接的非生成预热。仅在有会话标识的普通和 Fast 对话中启用，Persistent 仍走 HTTP。

首次试用建议选择 `auto`，新建对话并让 Agent 连续读取多个文件，查看 GPT 面板的全量、增量和转 HTTP 次数。增量只复用同一连接内已完成且历史匹配的工具轮，不是断线后续写半截回答。若输出中断，先确认工具是否执行，再决定是否继续。

GPT 在宿主提供会话标识时默认发送稳定缓存键。对照测试可切换 `llmProvider.chatgpt.usePromptCacheKey`，在同模型、同速度档、固定合成前缀下比较多轮请求，首轮冷启动单列。可临时打开 `llmProvider.chatgpt.diagnoseCachePrefix`，在输出中查看 `[cache.prefix]`，区别指令、工具变化与历史追加或改写；不记录正文、哈希或会话标识。不保证命中，也不改变工具顺序或消息语义。

设置页显示当前工作区的 GLM 默认连接，而不是假定始终使用国内 Coding 套餐。单个模型可有独立路由；配置、凭据和工作区变化会刷新状态，迟到的读取结果不会覆盖当前页面。

## 开发与验证

```powershell
npm ci
npm test
npm run lint
npm run compile
npm run package
```

测试覆盖 DeepSeek／GPT／Qwen 回归、回环网络传输、GLM 行为、Gemini 桥接（schema 转换、消息配对、签名往返、流分发）、凭据竞争、模型 ID、视觉处理及停用流程。隔离宿主使用合成凭据和模拟服务响应，不读取个人密钥、不调用付费模型。

1.1.2 保留 1.1.0 的能力补齐和 1.1.1 的向后兼容结果。真实账户权限、服务端配额与当前价格仍需实际使用验收。发行包包含 `LICENSE-qwen.txt`、`LICENSE-glm.txt` 等许可说明。

查看[更改日志](CHANGELOG.md)了解每个版本的变更。
