# 1.1.0 能力补齐与验证记录

本版本在 `llm-provider/` 中补齐能力审计的 F01–F13 及关联入口、停用流程缺口。原始审计保留为 1.0.6/1.0.7 的历史快照。本记录描述当前实现、测试范围和仍需真实服务验收的边界；测试数量本身不作为功能等价证明。

## 修复与回归映射

| 项目 | 现在的行为 | 主要回归证据（均位于 llm-provider/test） |
| --- | --- | --- |
| F01 MCP 凭据来源 | 内置 MCP 固定官方凭据目的地；自定义注入必须声明 credentialChannel，可用 credentialBaseUrl 绑定私有来源。取消、定义失效或配置变化时不启动旧定义。新增 Configure MCP Credential Source 管理入口。 | glm/mcp/credential-isolation.test.ts、provider.test.ts、resolve.test.ts、auth.test.ts |
| F02 无鉴权连接 | 每连接 authMode=none；聊天及模型发现不读取 key、不发送 Authorization。默认仍为 apiKey。 | glm/qwen-parity.test.ts、qwen-state-parity.test.ts |
| F03 公共 ID | 保留常见 Qwen ID，保留独立 custom/附加连接命名空间；含斜杠或保留前缀的 raw ID 使用规范转义，解析只接受规范形式。 | glm/qwen-parity.test.ts、qwen-state-parity.test.ts；精确包宿主 |
| F04 隐藏模型 | picker 过滤隐藏项；请求所有权与 token 计数通过完整目录解析，已有会话可继续。 | glm/qwen-parity.test.ts；unit_qwen_backend.mjs |
| F05 工具图片 | 递归检测与规范化工具结果中的图片；保留工具 ID/文本，同一轮多个工具结果的图片合并处理。off 拒绝；native/inherit 保持原消息；proxy/MCP 执行显式策略并传播取消。 | glm/vision-parity.test.ts；原 vision.resolve、MCP、原生图片回归 |
| F06 推理与参数 | thinkingEffort.levels/default、enableThinking、auto、省略参数和可选 reasoningProtocol；GLM/DeepSeek 等已知模型使用各自档位。Qwen 的明确参数拒绝最多调整两次：去 stream_options、max_tokens 改 max_completion_tokens。 | glm/qwen-state-parity.test.ts、qwen-stream-transport.test.ts；unit_qwen_backend.mjs |
| F07 思考流 | 请求独立的解码状态接受 reasoning_content/reasoning/thinking，处理拆分 think 标签及工具边界，避免重复显示标签内思考。 | glm/qwen-stream-transport.test.ts；精确包宿主 |
| F08 控制与展示 | 连接级重试、退避上限、Retry-After、响应头超时与流空闲超时；发现通知开关；本次/会话/缓存用量，缺 API usage 时明确标记估算；可选同源余额自动刷新及独立 Test Connection 命令。 | glm/qwen-state-parity.test.ts、qwen-stream-transport.test.ts；unit_transport.mjs、unit_qwen_catalog.mjs |
| F09 MCP 预设 | 应用与恢复覆盖 MCP 总开关、四个子开关、模型路由/视觉与工具稳定化，共 7 项；成功提示提供重新加载入口，保留部分失败报告和用户修改保护。 | glm/runtime/commands.test.ts |
| F10 工作区身份 | GLM 公共视觉请求携带模型选择时的 resource 和连接快照；自动策略消费 resource，焦点变化不改变目的地，准备期间连接变化阻止发送。 | glm/vision-resource-parity.test.ts、provider/vision.service.test.ts |
| F11 设置页状态 | 两个视觉入口监听公共配置、按端点散列的 SecretStorage key 和共享 store 更新；渲染使用代次检查，关闭后不提交迟到结果；重新显示面板时刷新。 | glm/vision-ui-parity.test.ts、manager/panel.test.ts、credential-target.test.ts |
| F12 off schema | GLM modelManagement 的 visionMode 枚举包含 off，和 runtime/管理页一致。 | glm/mcp/schema-sync.test.ts、config.test.ts |
| F13 公共边界 | 共享网络分类和限额不再导入 GLM；GLM 业务错误目录、自动视觉模型 ID 归 GLM 自有模块。 | glm/shared-vision-boundary.test.ts 递归遍历 TypeScript import/export 图；client/error.test.ts |

关联入口也已补齐：Qwen 新连接支持选择鉴权方式、设置对应连接密钥并进入模型发现；停用连接仍可管理和重新启用；`@llm` 不再 sticky，显示选中模型，歧义名称要求完整 ID，多模型时不静默选择第一项；GLM 提供启动环境与 debugMode 变更日志，global reasoningEffort 设置和 URI 冷启动事件有贡献入口。图像请求不附加 Qwen 显式缓存标记。

## 停用与配置隔离

统一 deactivate 等待注册的异步停用处理。聊天请求、Qwen 模型发现/余额任务、视觉连接测试收到取消，随后等待清理；停用不再只用 void 调用 GLM prepareForDeactivate。定时器、事件订阅、MCP emitter、视觉面板与状态栏均有所属生命周期。已有 DeepSeek/GPT 请求格式、原生视觉默认和 GPT 刷新锁契约由原有回归继续保护。

Qwen 状态栏的 `~` 明确表示本地估算；估算不冒充服务端缓存命中，不进入服务端 usage 校准。余额自动刷新默认 false，只使用配置的同源 API，OpenRouter 使用独立管理凭据；一次请求完成后延迟触发，每连接凭据至多每分钟尝试一次，停用/配置变化会阻止过期查询和结果写入。

## 兼容与升级

- 1.1.0 曾将最低 VS Code 设为 **1.136.2**，依据仅是当时验证过的机器版本，而非技术最低要求。按用户的向后兼容要求，**1.1.1 已恢复为 1.106.0 及以上**，固定最低 API 类型并增加旧版宿主验证。当前依据见 [COMPATIBILITY_1.1.1.md](COMPATIBILITY_1.1.1.md)。
- 常见内置 Qwen ID 保持不变。包含 `/` 的旧自定义/代理 raw ID 可能得到新的公共 ID；应重新选择模型，并用新 ID 更新 `llmProvider.vision.models`。不自动重分配曾有歧义的旧策略。
- custom MCP 若使用自动注入，需要显式 credentialChannel；credentialBaseUrl 缺省绑定该通道的官方目的地。管理命令可单独配置该凭据，私有聊天端点的 key 不会被借用。
- 保留 `qwen/` 和 `GLM-for-copilot-main/` 参考目录，不恢复旧明文密钥、旧配置迁移、独立扩展运行时或跨域余额猜测。

## 交付证据

最终根目录回归、lint、清理后编译、精确 VSIX 内容/哈希以及 enabled/disabled 隔离宿主结果记录在 [ACCEPTANCE.md](ACCEPTANCE.md)。日志与包位于 `artifacts/acceptance/`、`artifacts/packages/`，宿主结果位于 `artifacts/host/`。

## 外部验收范围

本轮没有读取个人凭据、调用真实 OAuth/付费模型、启动真实外部 MCP 服务或查询真实账户余额。内部证据覆盖源码执行、合成凭据、回环/模拟网络、真实 VS Code API 和精确包加载。账户权限、服务端配额、实际价格与长期多应用 OAuth 并发仍是外部验收，不应据本记录推断已通过。
