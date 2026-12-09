本文件保留 GLM 基础阶段结果；后续质量修复与最终状态见 [ACCEPTANCE.md](ACCEPTANCE.md)。

历史 `deepseek/` 路径现已更名为 `llm-provider/`；完整性以 [CAPABILITY_PARITY_AUDIT.md](CAPABILITY_PARITY_AUDIT.md) 为准。

# GLM 基础后端接入

日期：2026-09-08。在独立工作副本中验证。保留工作区结构整理及 Qwen 第一阶段全部未提交成果；当时未提交、推送、发布、安装或合入原 checkout。

## 范围与依据

本轮沿用 `GLM-for-copilot-main/src/endpoint.ts` 的默认 `china-coding` 通道：`https://open.bigmodel.cn/api/coding/paas/v4/chat/completions`。只接受中国区智谱 Coding Plan 密钥，国际 Z.ai 与标准按量 API 凭据不可混用，不做自动端点切换。

模型选择来自参考 `src/consts.ts`：GLM-5.3、GLM-5.3-Flash，输入 868928、输出 131072，共享 1000000 上下文。只开放文本、工具和思考；本地参考的图片/代理能力未一并启用。参考 `provider/models.ts` / `provider/request.ts` 要求这两个模型始终开启思考：默认 Max，可选 Low/High/Max；辅助请求与 None 请求降为 Low。

## 实现

- `deepseek/src/glm_backend.ts` 提供固定模型表、Bearer 鉴权、强制 Chat Completions、`thinking: {type: "enabled", clear_thinking: false}`、`reasoning_effort` 及有工具时的 `tool_stream: true`。工具上限 128 沿用参考 `provider/tools/consts.ts`。不发送 Qwen thinking budget 或 GPT 特有字段。
- `glm.ts` 注册设置/清除密钥命令，默认关闭；显式开启 `llmProvider.glm.enabled` 并 reload 后，作为第四个子 provider 加入既有 `llm-provider` 路由。模型列表和默认 effort 的变化刷新目录。
- 专用 SecretStorage key：`llmProvider.glm.codingChina.apiKey`。不存明文到设置、不打印密钥、不读取其他后端或参考扩展凭据；保存不触发在线验证。
- 复用成熟消息转换、工具名映射、流/取消、usage 通道。GLM usage 接受参考中的 `prompt_cache_hit_tokens`，其次接受 `prompt_tokens_details.cached_tokens`，不推断套餐剩余额度或货币价格。
- GLM 多轮工具调用需要 reasoning 回传。复用主工程的缓存/指纹机制，新增可选 `BackendDescriptor.reasoningCacheStateKey`，GLM 使用 `llmProvider.glm.codingChina.reasoningCache`；旧描述器仍使用原 DeepSeek key 或不启用缓存。换钥时清空 GLM 缓存并递增凭据代次，旧在途响应不得重新填入新凭据的缓存。其他后端行为不走这一可选分支。
- 原 Qwen 实现及测试保持不变。DeepSeek/GPT 描述器策略、原配置项和命令、扩展身份、依赖及锁文件不变；共享 provider 的本轮变更限于可选缓存命名空间与账号代次保护。
- 参考 MIT 许可证保存在 `deepseek/LICENSE-glm.txt`。

## 验证

- 根 `npm test` 通过，包含结构检查、编译、DeepSeek/GPT 既有测试、Qwen 集成测试及新 `unit_glm_backend.mjs`。
- 新源文件经项目 ESLint/Prettier 整理；接入前后 manifest 的原身份、设置、命令及 vendor 对比无变化，Qwen 源码/测试和锁文件 SHA256 一致，参考源码零差异，`git diff --check` 通过。只读 `vsce ls --no-dependencies` 确认主包包含 GLM/Qwen 编译模块和两份参考许可证。
- 新 GLM 测试执行真实编译的注册、描述器、统一路由、流/工具/usage 和 reasoning 缓存，仅 mock VS Code、认证/目录、网络及 memento。覆盖默认关闭无读取/请求、四后端路由与凭据隔离、三档/None/辅助思考、17 字节分片工具组装、工具结果回传、持久化后恢复、换钥清空及在途旧响应隔离、usage、图片拒绝、工具上限、空/非法模型列表、401/流错误/取消。
- 未跑参考工程完整测试，未索取真实密钥或发付费请求；未验证真实服务套餐权限、VS Code 宿主、VSIX 安装或发布。

## 限制与下一步边界

静态模型可用性和限额来自本地参考，不代表已在线核实当前账户。完整推理重放依赖本扩展的本地缓存；来自参考扩展或其他安装的对话不自动迁移缓存，缺失时沿用空 reasoning 回退，真实服务多轮行为仍需后续宿主验收。

本轮没有引入连接管理、用量套餐面板、模型发现、多端点、视觉代理或原生 GLM 图片接入。后续增强仍需独立、显式开关，不得通过模块安装改变 DeepSeek/GPT/Qwen/GLM 的默认行为。
