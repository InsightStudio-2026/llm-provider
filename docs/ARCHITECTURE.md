# 当前统一架构

`llm-provider/` 是唯一的扩展、构建和打包入口。原 `deepseek/` 名称已退出；扩展身份、后端配置键和凭据身份不随目录改名。

当前约定的整合目标已完成。早期能力审计的问题已在 1.1.0 及后续版本中补齐；1.1.1 验证了 1.106.0+ 兼容性，1.1.2 完成中文文档与设置。参考工程已归档，见[归档记录](REFERENCE_ARCHIVE_2026-09-09.md)，不作为运行依赖或并行维护入口。

```text
llm-provider/src/extension.ts
├─ 统一设置 + @llm 参与者
├─ 显式视觉策略与共享处理器
└─ UnifiedChatModelProvider（唯一 vendor: llm-provider）
   ├─ DeepSeek 描述器 → 共享 Chat Completions / Responses 流程
   ├─ ChatGPT 描述器 → 共享 Responses 流程与独立 OAuth
   ├─ Qwen 描述器 → 共享 Chat Completions + 独立连接/目录/用量
   └─ GlmAdapter → GLMChatProvider（OpenAI / Anthropic、管理、MCP）
```

统一入口隔离子目录失败，只把请求和 Token 计数交给实际拥有模型的后端。凭据、端点身份、发现缓存、推理回放及用量按后端或连接隔离；请求捕获连接快照，旧请求不能覆盖新账户状态。

Qwen 默认国内 Token 套餐，其他 Coding、标准 API 和自定义连接由用户明确选择；不跨计费通道回退凭据。GLM 默认国内 Coding 套餐，通过版本化 modelManagement 维护连接、模型路由和协议。可选后端未启用时不注册模型，启用开关按现有规则在重载后生效。

视觉处理器通过公共契约注入；默认 inherit 保留后端既有行为。公共模块负责递归工具图片、原生/代理/MCP 处理、存储、回放及面板；GLM 的自动模型选择与取钥保留在自有策略中，携带捕获的 resource/connection。共享网络与类型不依赖 GLM 业务错误目录。

官方 MCP 明确绑定官方凭据目的地；自定义服务只有显式声明来源后才允许注入凭据。停用统一等待活动请求取消和清理，释放定时器、监听与 MCP emitter。

历史参考源码位于 `archives/reference-sources/2026-09-09/`。根脚本只转发到主工程，工作区检查防止原参考根路径重新成为活动项目；归档不参与默认搜索、文件监听、编译、测试或 VSIX 打包。原重复 GLM 描述器和旧独立运行时不在交付包中。
