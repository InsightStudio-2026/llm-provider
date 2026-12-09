# Qwen / GLM 能力完整性审计

> 路径更新：用户于 2026-09-09 授权归档，本文中的参考路径 `qwen/`、`GLM-for-copilot-main/` 现对应 `archives/reference-sources/2026-09-09/` 下的同名目录。原源码及当时改动原样保留，见 [归档记录](REFERENCE_ARCHIVE_2026-09-09.md)。

> 历史快照：以下结论对应 1.0.6/1.0.7。1.1.0 已补齐内部实现缺口，当前修复与验证映射见 [PARITY_COMPLETION_1.1.0.md](PARITY_COMPLETION_1.1.0.md)；精确包验收见 [ACCEPTANCE.md](ACCEPTANCE.md)。原问题和复现保留用于追踪。

审计日期：2026-09-09。**结论：目前不能称为“完整吸收”。** 主入口统一、GLM 大部分功能和 Qwen 的主要请求能力已经迁入，但存在实际不可达能力、行为退化和凭据边界缺口。587 项测试与隔离宿主通过证明所覆盖场景可运行，不能证明全部参考能力等价。

本次以 `qwen/` 0.7.6、`GLM-for-copilot-main/` 0.13.1 的实际源码、manifest、README 和测试契约为基准。被审计包为 **1.0.6**，SHA-256 `D65DA10C9AC58B700FEFC6A5634BF2912E7CFC7BBC9990ED918C6F0560F957DF`，159 个条目；144 个包内 JavaScript 与审计时 `out` 逐字节一致。GPT 并发刷新和设置页 GLM 当前连接状态在 1.0.6 中已修复，**不再列为暂缓项**。

审计进行中用户另外授权主工程目录由 `deepseek/` 更名为 `llm-provider/`。下文统一实现使用最终目录名；所列源码行号对应同一份运行时代码。更名只改变工程路径和相关引用，不修复本报告功能缺口；更名验证与能力完整性结论分别记录。两个参考目录保留。历史 1.0.6 证据中的 `deepseek/` 是当时真实路径。

## 方法与证据等级

- **等价覆盖**：入口、配置消费、路由与实现均有对应证据；不等于真实账户验收。
- **行为改变**：能力有替代实现，但默认、控制粒度、错误/交互或运行条件改变；不能无条件称等价。
- **遗漏**：参考中有效的行为或当前承诺的入口没有可达的等价实现。
- **未证实**：静态路径存在，但组合行为、特定宿主或外部服务尚无足够证据。

检查不是文件名对照：沿 commands → configuration → provider / service 追踪，并读实际请求/结果转换。GLM 源码按迁移位置映射，105 个来源模块中 98 个有对应模块，7 个独立 runtime/迁移入口被替代或退役；其中 44 个在仅忽略 import 路径、注释/空白及命名空间改名后 token 一致。这只是定位辅助，不是行为等价证明。

测试证据简称：**Q-test** = `llm-provider/test/unit_qwen_backend.mjs`、`unit_qwen_catalog.mjs`、`test/qwen/{models,tokens}.test.js`；**G-test** = `llm-provider/test/glm/` 对应子目录；**Core-test** = 原 DeepSeek/GPT 单测与 `unit_transport.mjs`；**Host-1.0.6** = `artifacts/host/{enabled-20260909-034854,disabled-20260909-034915}/result.json`。参考 Qwen 另有 `qwen/test/sse.test.js`，其 ThinkFilter 契约没有被同等迁入。下面 `out/…` 均指 VSIX 的 `extension/out/…`，源码对应实现已确认在精确包中。

## 关键缺口与最小后续建议

| 编号/优先级 | 已确认事实、影响与证据 | 最小后续建议 |
| --- | --- | --- |
| F01 / P1 | **GLM 私有端点密钥可被注入官方 MCP。** `llm-provider/src/glm/mcp/resolve.ts:51` 只传 channel/resource 调 `getApiKey`；`glm/auth.ts:27` 在相同 channel 下选择当前默认自定义 URL 的密钥。内置 MCP 固定官方 URL 与 china-coding（`mcp/builtin.ts:26`），未固定凭据目的地。只读 R5 已用假密钥复现注入错误。需要用户启用 MCP 才可达，默认关闭不消除此缺口。 | MCP 定义携带明确凭据来源/端点身份；官方服务只取对应官方凭据，自定义服务显式绑定。补主聊天私有端点与官方 MCP 同时使用的回归。 |
| F02 / P2 | **Qwen 无密钥本地服务能力丢失。** 参考 `qwen/src/provider.ts:1143` 明确允许无 key 请求，`1291` 仅有 key 才发 Authorization；统一 `qwen_backend.ts:99-114` 无 key 返回 undefined，公共 provider 拒绝请求。R1 确认。Ollama/vLLM 等无需鉴权的服务被迫填写假 key，不能视作等价。 | 增加显式无鉴权连接模式，只作用于该连接；不要隐式跨通道取钥。 |
| F03 / P2 | **Qwen 公共模型 ID 仍可跨连接碰撞。** `qwen/catalog_entries.ts:53` 默认通道保留以 qwen 开头的 raw ID，附加连接产生 `qwen/<connection>/<id>`。R3 中默认 raw `qwen/team/model` 与 team 连接 raw `model` 产生同一 ID。`qwen_backend.ts:96` 取第一个匹配，可能路由至错误连接。 | 用单射 public/internal identity 映射，覆盖默认、custom、附加连接以及前缀/斜杠组合。GLM 的 ID 修复不能替代 Qwen 的契约。 |
| F04 / P2 | **隐藏 Qwen 模型会切断已有会话。** 参考 `qwen/src/provider.ts:1003` 仅过滤 picker，响应仍查完整配置；统一 `findVariant` 使用默认过滤后的 catalog。R2：隐藏后目录 0、lookup false。 | 所有权/请求查完整目录，picker 单独过滤，验证隐藏前已建立会话。 |
| F05 / P2 | **公共视觉跳过工具结果内的图片。** `vision_plugin.ts:78` 只扫描顶层 parts；`vision.ts:127` 不递归 ToolResult。真正搬运工具图片的 `shared/vision/processor.ts:35` 因此前置检查根本没运行。R4：proxy 已选而 prepare 调用 0。MCP/off 同一检查也受影响。 | 共用一次递归图片检测/规范化；覆盖只有 ToolResult image 的 proxy/MCP/off 路径，保护原生工具图片。 |
| F06 / P2 | **Qwen 参数兼容面缩减。** 参考接受每模型 `thinkingEffort.levels/default`（`provider.ts:1034`），全局 thinking=auto 可以省略显式选择；统一 `QwenModel` 无此字段，`catalog_entries.ts:50-51` 固定档位；R1 传入仅 high 的 spec 后实际仍为 none/low/high/max。参考 400 参数拒绝自动移除 stream_options / 切 max_completion_tokens（`provider.ts:1354`），统一仅提供手动 `includeUsage/outputParameter`。 | 迁入显式 effort spec 与协议适配；至少说明手动替代和失败条件，并补序列化请求测试。 |
| F07 / P2 | **Qwen 思考流方言缺失。** 参考 `provider.ts:1458` 接受 reasoning_content/reasoning/thinking，`sse.ts:30` ThinkFilter 处理分片 think 标签；统一 `provider.ts:2289` 仅读 reasoning_content，`qwen_backend.ts:64` 只规范 usage/error，无 ThinkFilter。相关来源测试存在但未同等覆盖。 | 在 Qwen 方言层迁入其他字段和分片标签处理，不能全局改变 DeepSeek/GPT 输出。 |
| F08 / P2 | **部分 Qwen 控制/展示能力没有入口。** retry 最大次数、初始/上限退避、connect/idle timeout、notifyOnDiscovery、statusBar.enabled 没有新设置；`transport.ts:23` / `sse.ts:4` 固定默认值且不消费 Retry-After。原逐轮 usage/缓存命中/自动余额状态栏被累计 QuickPick 替代，无 usage 时的估计上报没有对应分支（`provider.ts:1724`）。独立 testConnection 命令也无等价入口。 | 分别迁入连接级调节、无 usage 估计、可选状态展示、只读测试连接入口；避免恢复不安全余额猜测。 |
| F09 / P2 | **GLM“推荐配置”不能独立启用其 MCP 流。** `glm/runtime/commands.ts:398-429` 写四个子开关和 mcp 视觉，但不写新增 master；`glm.ts:20` 必须 master=true 才注册。R7 子开关全 true、master 仍 false。 | 推荐配置明确包含 master 与 reload 步骤，或清楚指出未完成的启用步骤；master 本身要求 reload 是已声明行为，不单独算 bug。 |
| F10 / P2 | **公共 GLM 自动视觉丢失 workspace resource。** 原/当前 GLM 继承路径 `glm/provider/index.ts:402` 调 `vision.get(configurationResource)`；公共覆写路径的 `glm_vision_strategy.ts:9` 调 `service.get()`，`VisionRequest` 不传 resource。全局与工作区端点不同时可能选择不同自动模型/密钥。静态路径已确认，未实服务复验。 | 在策略契约传入捕获的连接/resource，并验证 workspace 标准通道与全局 Coding 通道不同的组合。 |
| F11 / P2 | **公开视觉配置与管理器刷新不一致。** 设置已迁到 `llmProvider.vision.visionModel`，但 `glm/manager/panel.ts:61` 仍监听 `${CONFIG_SECTION}.visionModel`；secret 监听 `:70` 与 endpoint-hashed secret 只做基础 key 相等。公共代理面板更改后原 GLM manager 可能显示旧状态。 | 更新实际配置/凭据身份的事件订阅，补跨两个管理入口的状态刷新测试。 |
| F12 / P2 | **GLM off schema 漏项。** runtime 默认文本模型 off（`glm/config.ts:402`）、管理器有 off，manifest `llmProvider.glm.modelManagement.models.*.visionMode` 枚举却只有 proxy/native/mcp（`package.json:714`）。R6 已确认。 | 使 schema 与实际配置契约一致；保留显式关闭能力。 |
| F13 / P2 | **公共依赖边界仍不完整。** `shared/vision/protocols/errors.ts:1` → `shared/limits.ts:1` → `glm/consts`；`shared/network.ts:4` 还引用 GLM client type。共享 limits 也包含整份 GLM business errors。现有边界测试仅扫描 shared/vision、shared/replay 和根 service，未检查传递依赖。 | 将通用网络限制/类型与 GLM 错误目录分离，边界检查遍历依赖；这是静态归属问题，不等于运行时必然失败。 |

另外：Qwen 次连接缺钥时 `getAuth(false)` 仍调用为当前主通道设置 key 的 `storeQwenKey`（`qwen_backend.ts:107-109`）；次连接可从 manageConnections 正确配置，但请求内提示路径不等价。Qwen 已禁用连接被 `qwenConnections` 过滤，管理 QuickPick 不显示它，重新启用须到 settings JSON。公共 `@llm` 变成 sticky 且默认可选择 DeepSeek/GPT（`participant.ts:9-11`、manifest `:1114`），不同于原 `@qwen` 单次/非 sticky 行为。这些属于需说明或补齐的交互差异。

## Qwen 逐项能力矩阵

统一路径前缀 `U/` = `llm-provider/src/`；参考路径不缩写。证据中的测试只说明已覆盖部分，不把通道实账号能力视作通过。

| 能力与参考来源 | 统一入口/实现 | 测试与包证据 | 状态及影响 |
| --- | --- | --- | --- |
| 多服务、任意兼容 URL；`qwen/README.md:164`、`src/extension.ts:155` | `llmProvider.qwen.addConnection/manageConnections` → `U/qwen/management.ts:24` → `U/qwen_channels.ts:71` | Q-test；out/qwen_channels、qwen/management | 行为改变：显式六通道扩展，默认国内 Token Plan；标准通道要求控制台 URL 是既定安全策略。无 key 服务见 F02。 |
| 连接增删/改名/改 URL/换钥；`qwen/src/extension.ts:833,898` | `U/qwen/management.ts:24-41`：添加、移除、密钥操作，编辑跳设置 | 注册有入口；host 检查注册，不证明全部 UI CRUD | 行为改变：加连接后不自动配置 key/发现；禁用连接不在管理列表。 |
| SecretStorage；`qwen/src/secrets.ts`、`extension.ts:822` | `U/qwen_channels.ts:35-81`、`qwen_backend.ts:38`、management:18 | Q-test；out/qwen_backend、qwen_channels | 等价覆盖基础存取且加强端点隔离；次连接交互提示仍需补齐。明文迁移不要求恢复。 |
| `/model/info` → `/models` 回退；`qwen/src/extension.ts:459-570` | refreshModels → `U/qwen/registry.ts:38` → catalog:43 | unit_qwen_catalog；out/qwen/catalog | 等价覆盖主要发现与错误回退；都未证明真实订阅可访问发现接口。 |
| 发现超时、启动发现、通知；`extension.ts:466,780,1168` | discoveryTimeoutMs；discoverOnStartup=false；management:67 | Q-test；manifest:578-584 | 行为改变：启动发现改为显式开启，通知不能关闭。取消可传入。 |
| 非聊天过滤、metadata hidden；`extension.ts:446,620`、`models.ts` | `U/qwen/models.ts`、catalog:24-37 | 迁入 models.test.js；out/qwen/models | 等价覆盖过滤机制；具体模型清单与上游新模型仍需持续核实。 |
| 限额/name/vision 合并与手工覆写；`extension.ts:626-747` | `modelDefinitions/modelOverrides` → catalog:58、catalog_entries:31 | unit_qwen_catalog；out/qwen/catalog_entries | 行为改变：显式 override 优先，发现可压过默认 input limit；已知 vision 表可能压过 modelDefinitions.imageInput，用户须用 modelOverrides。 |
| 缓存/刷新失败保留；`extension.ts:620,774` | `QwenRegistry.cached/refresh` key=connection identity+key hash | out/qwen/registry；Q-test 有发现契约 | 等价覆盖缓存意图；缓存格式/位置变更，没有旧设置迁移。 |
| 同名模型跨 provider；`extension.ts:755-767` | `U/qwen/catalog_entries.ts:53` | 小复现 R3；out 字节相同 | 遗漏正确身份边界：F03。 |
| hidden 不打断旧会话；`provider.ts:1003,1093` | selection/hidden过滤，findVariant同一列表 | R2 | 遗漏：F04。 |
| 每模型 thinking/effort/default；`provider.ts:140,1034,1214` | `U/qwen_backend.ts:27,129`；catalog_entries:24,48 | Q-test覆盖Qwen预算与GLM始终思考；R1 custom spec | 行为改变/部分遗漏：F06；标准 Qwen none/low/high/max 预算已迁入。 |
| extraBody 安全合并；`provider.ts:1268` | `U/qwen_backend.ts:134-145` | Q-test；manifest modelDefinitions/Overrides | 等价覆盖一般额外参数，保留请求字段禁止覆写。 |
| includeUsage/output 参数兼容重试；`provider.ts:1282,1354` | per-model includeUsage/outputParameter → `U/qwen_backend.ts:132-133` | catalog test；out/qwen_backend | 行为改变：手动配置替代自动 400 方言回退。 |
| retry/backoff/Retry-After/连接idle超时；`provider.ts:229,673,1304,1384` | `U/transport.ts:23`、`sse.ts:4` | unit_transport、Qwen错误/取消回归 | 部分覆盖；调节和Retry-After遗漏，F08。取消/尾行处理较来源增强。 |
| 文本、工具定义/多轮/严格参数；`provider.ts:398,1150,1480` | `U/utils.ts:27,124,142`、provider:1930,2270 | unit_qwen_backend、tool_*；out/utils | 等价覆盖主要工具流；错误参数拒绝替代参考 `{}` 伪造调用是合理强化。 |
| 思考多字段/think标签过滤；`provider.ts:1458`、`sse.ts:30` | main provider只读 reasoning_content | qwen/test/sse.test.js有来源契约；当前无同等过滤 | 遗漏：F07。 |
| 原生用户/工具图片、20MiB、text/json数据；`provider.ts:398-520` | `U/utils.ts:27,215`、vision:103,127；Qwen imageInput目录 | unit_vision、Q-test；out/utils、vision | 等价覆盖原生搬运与文本数据；未知model默认image=false属于更保守行为。公共代理工具图遗漏F05。 |
| API usage及无usage估计、last/session/cache展示；`provider.ts:919-989`、`usage.ts:34` | `U/provider.ts:1724` → registry:25；showUsage → management:73 | 部分usage回归；out/qwen/registry/accounts | 部分遗漏：无usage估计、逐轮状态栏和缓存解释没有等价展示。 |
| 余额服务/定时刷新；`balance.ts:67`、provider:882 | refreshBalance → `U/qwen/accounts.ts:8` | unit_qwen_catalog余额契约；out/qwen/accounts | 行为改变：手动、同源显式API与独立OpenRouter管理key；跨服务猜余额/转发key不应恢复。自动展示能力仍未等价。 |
| `@qwen`单次选择/文本引用/历史；`participant.ts:9,30,49` | `@llm` → `U/participant.ts:4` | 包内有participant；无直接participant专项测试 | 行为改变：sticky=true、默认选当前模型/第一模型、只匹配完整ID；参考suffix匹配与模型提示未保留。两者都不是完整Agent工具循环。 |
| testConnection/诊断；`extension.ts:1003`、provider:250 | 共享 deepseekv4.showLog；无对应testConnection | command inventory / host | 遗漏测试连接入口；发现模型不等同发送小型连接验证请求。 |

## GLM 逐项能力矩阵

| 能力与参考来源（前缀 `GLM-for-copilot-main/src/`） | 统一入口/实现（U/） | 测试/包证据 | 状态及影响 |
| --- | --- | --- | --- |
| 国内/国际 Coding/standard/Anthropic 六预设；endpoint.ts:1,55 | `glm.manageModels` → glm/config:295,330 + endpoint:55 | G-test endpoint/config/request；out/glm/endpoint | 等价覆盖。参考本来就是一个可继承默认自定义URL加逐模型官方路由，并非任意多自定义URL数组；统一没有把来源多连接降成固定国内连接。 |
| 四凭据通道/官方双协议共享；auth.ts | glm/auth:27-103 + provider/index:124 + manager/panel:264 | G-test auth、credential-target、provider/index | 等价覆盖且增强私有端点隔离和异步捕获；MCP消费者不兼容新身份见F01。 |
| Models/Connections/Vision管理；manager/panel.ts:49,manager/state.ts | glm/manager/panel/state/ui、glm.ts:29-31 | G-test manager；包内完整webview源码 | 等价覆盖主CRUD/继承/墓碑/校验；公共配置变更刷新见F11。 |
| maxTokens / 模型限额；config.ts、provider/request.ts | glm/config:462、provider/request:105 | G-test request/models/config | 等价覆盖预算规则；实际服务最大额度未验证。 |
| None/Low/High/Max和helper策略；provider/models.ts、request.ts | glm/provider/models:86,138、request:219-259 | G-test models/request/routing | 等价覆盖主要策略；旧别名/配置迁移主动退役；global reasoningEffort读取存在但未贡献设置，不应宣称管理UI可编辑该项。 |
| reasoning/vision历史marker与segment；provider/replay、segment | shared/replay、shared/segment；glm/provider/convert/stream | G-test replay/segment/convert/stream | 等价覆盖当前格式；旧UUID/旧writer被拒绝是已授权退役。 |
| tool preflight、128上限、稳定tool表、错误过滤；provider/tools | glm/provider/tools/flow,preflight,request；request:168 | G-test tools/request/stream，多个模块token相同 | 等价覆盖主要Agent工具契约；真实Copilot Agent执行仍外部验收。 |
| OpenAI与Anthropic请求/流/取消；client/core.ts、anthropic | glm/client/core、anthropic + adapter token桥接 | G-test client/stream，包内存在 | 等价覆盖两协议；终止信号要求更严格，EOF不再伪装完成。GLM来源本身没有Qwen式retry配置，不能算迁入遗漏。 |
| API usage/上下文校准/缓存率；provider/context-usage,stream | glm/provider/context-usage,stream | G-test context-usage/stream/usage | 等价覆盖。 |
| CNY/USD、区间价格、每轮/会话费用；provider/pricing | glm/provider/pricing + usage-status | G-test pricing/usage-status；token相同 | 等价覆盖估算，不是真实账单证明；价格时效未在线审计。 |
| Coding套餐/5h、7d、MCP配额与手动查询；provider/usage.ts:38 | glm.queryUsage → provider/index:171 → usage | G-test usage/provider/index；来源逻辑保留 | 等价覆盖查询能力；API和账户结果未证实。 |
| quota自动刷新；provider/index.ts:121,425 | 现在 gated `glm.usageAutoRefresh` false；:121,428；换配置仍可触发force刷新 | manifest:1087；G-test局部 | 行为改变：启动/响应后自动刷新默认关闭，手动查询保留。 |
| minimal/metadata/verbose、请求dump/segment trace；runtime/diagnostics、provider/debug | glm/config:468 + provider/debug，openRequestDumpsFolder | G-test debug-dump/segment-trace；包内debug模块 | 等价覆盖主要诊断能力；原启动环境详情/模式变更日志监听未完整迁入（runtime/diagnostics删除），无旧迁移需要恢复。 |
| 原生图像resize、预算与取消；provider/vision/native | shared/vision/native/shared/resize + GLM native模式 | G-test vision.resolve/native请求 | 等价覆盖；两款原生视觉模型默认保持native。 |
| GLM文本模型默认透明proxy；README:33,provider/config | glm/config:402 当前default off；可在modelManagement显式proxy | G-test off/native；R6 | 行为改变且符合“代理显式开启”；不是能力彻底删除。manifest off漏项F12。 |
| 自动GLM代理模型/区域与fallback；provider/vision/service | glm/vision_auto_service + glm_vision_strategy → shared processor | G-test vision.service；out/glm/vision_auto_service | 继承GLM路径主要等价；公共覆写路径resource遗漏F10。 |
| 显式API代理（OpenAI Chat/Responses、Anthropic）与VS Code LM选择；vision/sources/protocols/ui | vision.configure / glm.setVisionModel → shared service/sources/protocols/ui | G-test shared-vision-service、vision.service；out/shared | 等价覆盖显式源主路径，未知真实端点仍未证实；GLM专属自动策略不由非GLM默认调用。 |
| MCP图片存储/hash/TTL/清理和每轮系统指导；vision/image-store、provider/request | shared/image-store、glm/provider/request:211；cleanupStoredImages | G-test image-store/resolve.mcp/request | GLM继承模式主要等价；公共覆写mcp后adapter强制visionPass→native，绕过GLM的MCP指导注入及无tool代理fallback，行为改变；工具图片前置遗漏F05。 |
| 官方4服务器、自定义stdio/http、覆写信任重置；mcp/builtin/merge/build/resolve | glm.mcp.enabled显式master → glm/runtime/mcp → mcp模块 | G-test mcp、schema-sync；包内definitions | 基本定义/merge等价；master新增，推荐预设闭环F09，凭据目的地F01。 |
| BYOK utility说明、设置跳转；host-settings/runtime/commands | glm.openByokUtilitySettings、manager状态 | G-test host-settings/commands | 等价覆盖；不修改宿主公共utility策略。 |
| 13个命令、错误URL跳转与欢迎；runtime/provider/commands/actions/welcome | glm.ts + glm/runtime/commands/actions + setup | host验证贡献命令注册；out/glm/runtime | 命令都注册；URI cold activation与旧版本宿主未证实，原显式onUri/onStartupFinished未贡献。 |
| 注册/销毁/状态清理；runtime/lifecycle/provider | extension.ts + GlmAdapter.dispose + GLM prepareForDeactivate | host退出/adapter tests；out/glm_adapter | 行为改变：原deactivate await改为同步dispose中void调用；完整停机时序与MCP emitter释放未证实。 |

## 全部 manifest 入口/设置映射

参考没有独立 contributes.views/viewsContainers；GLM三个视图是同一命令创建的 webview。不得把不存在的sidebar视图误列为丢失。

### Qwen：6 个命令

参考 `qwen/package.json:60-80`：addProvider → `llmProvider.qwen.addConnection`；manageProviders → manageConnections/manage；refreshModels → refreshModels；testConnection → **无等价命令**；refreshBalance → refreshBalance（改手动显式同源API）；showLog → `deepseekv4.showLog` 共享日志。统一注册位置 `U/qwen/management.ts:66-101`、`qwen.ts:25`、`extension.ts`。

### Qwen：20 个顶层设置

| 参考设置（`customLlm.`，manifest行） | 最终设置/替代 | 状态 |
| --- | --- | --- |
| providers (87) | llmProvider.qwen.channel/baseUrls/connections (243/265/415) | 行为改变；主连接+附加连接、固定ID，字段无明文key |
| models (118) | modelDefinitions/modelOverrides/customModels (456/513/284) | 部分覆盖；thinkingEffort和任意pickerId未保留 |
| providerName (208)、baseUrl (235) | connections.name/baseUrl及主channel/baseUrls | 有替代，不保留老单连接投影同步 |
| apiKey (240) | SecretStorage命令 | 主动退役明文/星号占位设置，不需恢复 |
| model (245)、modelName (294)、extraBody (299) | modelDefinitions/Overrides的id/name/extraBody | 等价表达；原单模型Settings UI投影不保留 |
| retry.maxRetries (305)、retry.initialDelayMs (312)、retry.maxDelayMs (318) | transport.ts固定默认 | 遗漏可调节部分 |
| connectTimeoutMs (324)、idleTimeoutMs (330) | transport/sse固定300s | 遗漏可调节部分，默认也不同 |
| discoveryTimeoutMs (336) | llmProvider.qwen.discoveryTimeoutMs (584) | 等价覆盖 |
| discoverOnStartup (342) | 同后缀(578)，默认false | 有意显式启用行为改变 |
| notifyOnDiscovery (347) | 无；管理命令总显示结果 | 遗漏控制 |
| statusBar.enabled (352) | 无Qwen status bar；showUsage QuickPick | 展示能力部分遗漏 |
| defaultThinking (357) | reasoningEffort + 每模型thinking | auto/省略模式不等价，见F06 |
| includeUsage (372) | 每模型includeUsage | 粒度改变且无自动兼容重试 |
| explicitCache (377) | llmProvider.qwen.explicitCache (567) | 等价覆盖off/system/auto；图像场景源代码原来禁用，统一未保留该显式guard，需组合验收 |

### GLM：13 个命令

参考 `GLM-for-copilot-main/package.json:62-110` 的 setApiKey、getApiKey、queryUsage、clearApiKey、manageModels、setVisionModel、openSettings、openByokUtilitySettings、showLogs、openRequestDumpsFolder、resetCodingPlanPreset、applyCodingPlanPreset、cleanupStoredImages，均有 `llmProvider.glm.<同后缀>` 贡献（统一manifest:140-188）。注册在 `U/glm.ts:24-34` 与 `glm/runtime/commands.ts:20`；深层功能见 GLM 矩阵。推荐预设虽注册且可执行，但有F09，不是“命令存在即等价”。

### GLM：15 个顶层设置

| 参考 `glm-copilot.`（manifest行） | 统一设置（manifest行） | 状态 |
| --- | --- | --- |
| modelManagement (154) | llmProvider.glm.modelManagement (620) | 版本、defaultConnection、models、customModels覆盖；visionMode off schema F12 |
| maxTokens (318) | llmProvider.glm.maxTokens (784) | 等价覆盖 |
| experimental.stabilizeToolList (324) | 同后缀 (790) | 等价覆盖 |
| visionModel (332)、visionPrompt (340) | llmProvider.vision.visionModel/visionPrompt (798/806) | 公共归属改变，主要读写可达；manager事件遗漏F11 |
| imageHandlingPrompt (346) | llmProvider.glm.imageHandlingPrompt (812) | GLM继承mcp路径消费；公共mcp路径不等价 |
| imageStoredPrompt (352) | llmProvider.vision.imageStoredPrompt (818) | 等价覆盖模板，公共归属 |
| mcp.{zai-mcp-server,web-search-prime,web-reader,zread}.enabled (358-376) | llmProvider.glm同后缀 (824-842) | 定义覆盖；还须新master=true/reload |
| mcp.imageCleanupMode (382) | llmProvider.vision.mcp.imageCleanupMode (848) | manual/ttl-7d实现保留，初始化时机变为GLM启用/首次MCP处理 |
| mcp.imageCapableTools (395) | llmProvider.vision.mcp.imageCapableTools (861) | exactID/schema检测保留 |
| mcp.servers (405) | llmProvider.glm.mcp.servers (871) | 自定义/覆写schema和runtime保留；F01 |
| debugMode (595) | llmProvider.glm.debugMode (1061) | 主日志/dump等级覆盖；启动诊断监听未全迁 |

新增 `glm.enabled`、`glm.mcp.enabled`、`glm.usageAutoRefresh` 和公共 vision.backends/models 是统一产品开关，不来自来源契约；默认off/inherit体现授权策略，但必须验证开关组合。

## 主动退役、非遗漏项与外部边界

- 旧独立配置读取/迁移、明文key兼容、Qwen单provider投影/URL别名与GLM旧tuple/旧marker不恢复；用户明确拒绝这些旧实践。
- `runtime/chat-language-models.ts` 直接改宿主文件、将旧high写成max的迁移不恢复；现在model schema提供默认。独立vendor/runtime/welcome由统一入口替代，不要求双runtime。
- 来源余额猜测会把Coding key发往另外域名或猜 `/credits`，统一改为显式同源接口和独立管理凭据是安全收敛；**但**自动余额/逐轮可视能力是否重建仍有F08。
- 未把“GLM任意多私有连接”作为遗漏：来源本身只提供一个按scope继承的default custom URL和逐模型官方route。
- 未把MCP master必须reload、文本GLM默认off、未知Qwen默认无vision等显式保守策略直接定为bug；已指出关联入口不完整或缺少UI/schema时的具体问题。
- 未发现生产路径有网络mock/stub或空实现代替来源provider。检索出的“placeholder”多是UI输入提示、协议占位和日志文字，不能据关键词认定缺失。测试fixture不随VSIX发布。
- manifest最低VS Code仍为1.106，来源Qwen要求1.134、GLM要求1.116；实际已测1.136.2。最低版本及非公共API兼容性**未证实**。没有在线验证价格、模型授权、百万token、真实Agent/MCP启动或每个区域账户。
- DeepSeek/GPT的原回归和用户此前实测保留；本审计没发付费请求，也不能据此宣称所有场景无回归。1.0.6的两项修复记录仍有效，本报告不沿用旧记忆中的暂缓状态。

## 只读复现摘要（精确1.0.6编译模块）

| 复现 | 输入 | 输出 |
| --- | --- | --- |
| R1 | custom=http://localhost:11434/v1、无key、模型thinkingEffort只含high | auth=false；实际picker efforts仍none/low/high/max |
| R2 | 当前Qwen模型hidden=true | visible=0，findVariant=false |
| R3 | 默认raw=qwen/team/model；附加connection=team、raw=model | 两个目录项的public id均qwen/team/model，connection不同 |
| R4 | qwen/text策略proxy；只有ToolResult(image/png) | injected prepare调用0 |
| R5 | GLM china-coding defaultURL=private.example，只有其假key；解析官方web-reader | privateKeyInjectedIntoOfficialServer=true |
| R6 | GLM文本默认visionMode与manifest enum | runtime=off；schema=proxy/native/mcp |
| R7 | 执行编译版applyCodingPlanPreset（mock确认） | 四子开关=true，模型mcp，master=false |

所有复现仅在内存中模拟配置/凭据与宿主，`networkCalls=0`，没有修改实现、测试或现用设置。源码与精确包对照、每项入口检查形成上述结论；没有为了“全覆盖”而运行/删改测试来改变结果。

## 目录更名验收（与功能审计分开）

用户批准 `deepseek/` → `llm-provider/`。移动前确认两者绝对路径均为当前 worktree 的直接子目录、目标不存在；移动完成后旧目录不存在，没有兼容入口。只更新工程路径、根命令、workspace/构建/宿主引用、活跃文档及版本标识。没有修改上述功能缺口。

- 主工程 `src`、`test` 的内容/相对路径摘要在将目录前缀规范化后与审计前相同：src=`2ce84c799b5cb7f976a484da712e7c8441508cbae50f6b81c76c3c4a4d270afa`，test=`e93be028ae54d4d7ef47548d29e584d16186eb0a443e7a5000497f0041f56eb8`。两个参考工程 src/test 摘要亦保持不变。
- 根 `npm test`、`npm run build`、新目录 `npm run lint` 和 `npm run check:workspace` 通过。现有套件仍为48文件/587项；日志 `artifacts/acceptance/1.0.7-rename-tests.log`。这轮重跑的理由是验证用户授权的工程移动，不是为审计增加“全绿”结论。
- 根 `npm run package:extension -- --out ../artifacts/packages/llm-provider-1.0.7.vsix` 成功。产物159项；SHA-256=`F23B33A649E08BC8D581E0A428CECCADA4AB486D8C33F98EC28428FB5DBC140D`。
- 1.0.7与1.0.6包内144个JS及当前out逐字节相同；manifest解析后除version外全部相同，包含name/publisher/vendor、commands/configuration与凭据相关身份。未改后端ID或密钥设置。
- 精确1.0.7包在VS Code1.136.2隔离宿主通过：`artifacts/host/enabled-20260909-043101/result.json`、`disabled-20260909-043141/result.json`。已有GPT合成刷新、GLM身份和setup刷新检查保持通过；没有真实账户/MCP服务调用。

**结构更名已验证；Qwen/GLM完整吸收审计未通过。1.0.7保留本报告F01–F13及交互差异，不应被表述为已修复它们的最终整合版本。**
