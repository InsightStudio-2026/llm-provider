# Agy-chat-bot 与 Copilot 接入评估

调查日期：2026-12-09（UTC）。这是公开源码和官方文档的静态调查，不是账户实测、法律意见或免封号保证。本文未实现任何 CLI 适配器。

## 结论

[Agy-chat-bot](https://github.com/Absurberpoetry/Agy-chat-bot) 确实使用官方 `agy` CLI 的常驻 `stream-json` 进程：可以参考其进程池、会话 ID、流事件和重启思路，但不能证明其所有部署方式都合规或不封号，也不能据此声称能无损替换 Copilot 的模型后端。

官方 agent 作为独立 worker 被 Copilot 委托，有明确的条款依据。把同一 CLI 包装成原始推理服务、让 Copilot 接管每一步模型工具循环，则仍落在条款禁止的模型代理边界。ACP 是 agent 协议，不是原始模型推理 API。

## 源码证据

已阅读项目 README、LICENSE、NOTICE、`runner/agy_stream.py`、`proxy_guard.py` 和 CLI 设置模板。对应公开来源：

- 调查时上游版本：[9a01a812ea800fa1becbedbc44b78cc692e4b26f](https://github.com/Absurberpoetry/Agy-chat-bot/tree/9a01a812ea800fa1becbedbc44b78cc692e4b26f)（提交日期 2026-12-07）。
- [runner/agy_stream.py](https://github.com/Absurberpoetry/Agy-chat-bot/blob/main/src/agy_chat_bot/runner/agy_stream.py)
- [proxy_guard.py](https://github.com/Absurberpoetry/Agy-chat-bot/blob/main/src/agy_chat_bot/proxy_guard.py)
- [CLI 设置模板](https://github.com/Absurberpoetry/Agy-chat-bot/blob/main/templates/settings.antigravity-cli.example.json)
- [LICENSE](https://github.com/Absurberpoetry/Agy-chat-bot/blob/main/LICENSE) / [NOTICE](https://github.com/Absurberpoetry/Agy-chat-bot/blob/main/NOTICE)

`main` 链接会随上游变更，以下描述仅针对调查时读取的版本。

### 调用方式

`resolve_agy_command` 寻找官方 CLI；`_spawn_process` 通过 `asyncio.create_subprocess_exec` 创建带 stdin / stdout / stderr 管道的进程。命令构造包含：

- `--input-format stream-json --output-format stream-json`
- 按配置选择 `--model`、`--effort`、`--agent`、`--mode`
- `--settings` 指向生成的 CLI 配置
- `--conversation <id>` 恢复指定会话

它向 stdin 写入 `event: user`、`message.content` 格式的 JSON 行，由 agy 自己完成一轮 agent 工作，再读取结果。进程池和会话 cursor 用于复用热会话、增量上下文与重启恢复。这和直接读取 OAuth 后自行请求私有模型端点不同。

### 不等于“不封号”的证据

runner 自身识别 `403`、`permission_denied`、`terms of service`、`suspended` 等致命错误，并有额度 / 熔断处理；这些只是错误处理，不是发生率或不会封号的证明。

README 面向 QQ、微信、Telegram 等聊天场景。个人使用的前端包装与把一个个人订阅开放给多个用户是不同的部署方式；后者需要单独检查额度授权，不能从“官方 CLI”推导出允许共享。没有通过本次调查取得 Google 对该项目的书面认可。

`proxy_guard.py` 处理网络 / 地理 / 认证错误，与“私有模型协议反代”不是同一个概念。我们不将这类逻辑作为合规证明或复制进适配器。

### 许可限制

该项目采用 **PolyForm Noncommercial 1.0.0**，NOTICE 明确非商业限制。它是公开可读的源码，但不是允许商业使用的 MIT 项目。不能直接复制其实现后仅附我们的 MIT 许可。

建议依据 Google 官方 CLI / ACP 文档独立实现；如需复用其代码，先取得允许目标使用与分发方式的授权。本次只调查，没有复制其代码。

## 官方依据

### Google Antigravity 条款第 6 条

[官方条款](https://antigravity.google/terms/)允许未修改 harness 通过受支持接口运行，包括第三方 ACP UI、工具 / 子 agent 调用、headless CLI，以及支持的自定义 agent、MCP、skills、hooks 和 plugins。

同条款禁止：

1. 在官方 Antigravity 运行时外直接使用其订阅权益或凭据。
2. 修改 / 绕过运行时，或将 harness 改作外部 agent 循环的原始模型代理 / 推理后端。
3. 多人共享、池化或转售个人额度。

违规可能导致 Antigravity 访问暂停。允许某种接口不是对所有使用目的的无限授权；企业合同、模型供应商条款和后续条款变更还需另行确认。

### 支持的协议与限制

- [Headless 官方文档](https://antigravity.google/docs/cli/headless/)：
  - `agy -p` 支持 text / json / stream-json。
  - 常驻 stream-json 输入支持多轮；每轮返回 result，usage / duration / num_turns 是累计值，不能逐轮直接相加。
  - 流式输入只接受文本块；非文本块会报错，不是通用无损多模态入口。
  - `control_request` / `control_response` 不受支持，不能假定能在此通道交互批准工具。
- [ACP 官方文档](https://antigravity.google/docs/ide/extensions/acp/)：
  - 支持工具、diff、权限请求、会话恢复、取消、steering、图片及嵌入资源。
  - 有模型与思考档选择器；可用档位以账户和服务器实际能力为准。
  - 文档称 Gemini 在所有客户端可用，第三方模型只向指定客户端提供；不能伪装成受支持编辑器来保证自建客户端获得 Claude。
  - VS Code 的官方指南使用社区 ACP Client 扩展，不是将 agy 注册成 Copilot 主模型。
- [GitHub Copilot CLI ACP 文档](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)描述的是 Copilot 作为 ACP **服务端**，不能据此推出 Copilot 已能原生作为 agy 的 ACP 客户端。
- [Antigravity SDK 认证文档](https://antigravity.google/docs/sdk/authentication/)列出 API Key、企业 / Vertex ADC 和本地模型；未提供把个人 CLI 订阅 token 挪给 SDK 的支持路径。

## 能否“完美接入 Copilot，不损失任何能力”

目前不能作此承诺。之前评估中“模型性能无损”的表述过强：同一模型名与思考档位，只证明可选择相同标签，不证明同一权重版本、路由、提示、工具集、上下文预算、时延或任务效果。

| 方案 | 条款方向 | 能力与代价 |
| --- | --- | --- |
| VS Code 的 ACP 前端 → `agy acp` | 官方允许的第三方 UI 方向 | 保留 AGY 自己的循环和工具，但不是 Copilot harness；客户端显示与模型供给仍有限制 |
| Copilot → MCP 委托工具 → 官方 agy | 官方允许的工具 / 子 agent 方向 | Copilot 编排、AGY 完成任务；两个上下文、权限与会话体系，需要显式传任务和结果 |
| Copilot BYOK → CLI 包装的原始模型代理 | 与第 6 条禁止用途冲突 | 不能把“用了官方 CLI”当作外部推理后端的许可 |
| Copilot BYOK → 获准的 Gemini API | 正式 API 路径，仍须遵守相应条款 | 保留 Copilot 循环；独立计费和模型目录，不自动等于 AGY 订阅全部模型能力 |

具体差异：

- **纯净度**：AGY 加入自身系统提示、工具及压缩策略；不能声称只有 Copilot 提示，也不能以拆掉官方 harness 来弥补。
- **循环**：AGY 内部自主循环可以保留，但把其工具结果转交 Copilot 主循环逐步续算不是同一种架构。
- **工具**：已有 MCP 可以另行配置给 AGY；VS Code 窗口专有工具、Canvas、会话工具不一定能导出。
- **多模态**：headless 文本协议不是完整图片 / 音视频接口；ACP 的图片支持也不能推广为所有模型模态无损。
- **思考**：thinking token 统计不是完整思考文本或签名透传；官方协议未承诺暴露全部底层状态。
- **性能**：额外进程、编排与结果封装可能增加时延和 token；热会话可减启动成本，但需测量。
- **会话**：要绑定 Copilot chat 与 AGY conversation，处理串行化、取消、重连、分叉与累计用量，不能直接共用两边历史。
- **第三方模型**：以官方对实际客户端及账户开放的模型列表为准，不能承诺所有 Claude / GPT 都可用。

## 推荐实施与验收计划

本轮只准备文档，不自动更改现有后端或执行真实账户模型请求。

1. 优先做独立的 **AGY 委托 MCP 工具**，输入任务、工作区、官方模型 / effort 和可选 conversation ID；返回真实状态、结果、用量与可恢复 ID。
2. 优先使用 ACP 处理图片、取消和权限；文本批处理可用常驻 stream-json。由官方 CLI 管理登录，不读取 / 复制其 token，不修改二进制。
3. 不把委托工具伪装成语言模型 provider，不把每次 tool call 拆成外部推理循环；不默认自动批准所有操作。
4. 为每个会话做独立映射和并发控制，避免多人共享个人额度；权限和 token 使用遵循各自账户授权。
5. 测试：文本 / 图片、指定档位、工具失败与恢复、多轮记忆、取消、进程退出、重连、并行会话隔离、长上下文压缩、用量累计差分、服务拒绝时停止。
6. 同一任务集对比原生 AGY 与委托模式：成功率、工具正确率、首字延迟、总耗时、token、上下文保留和用户可控性。无实测前不写“零损失”。
7. 上线前确认服务条款与实际模型供给；存在边界疑问时向 Google 获取明确解释，而不是以一个第三方项目仍能运行作为凭证。

现有订阅 OAuth / BAIC 直连和本机 OpenAI 桥接没有因本文而被移除。它们不等价于上述受支持的 CLI 集成，公开发行说明应显著提示该区别。
