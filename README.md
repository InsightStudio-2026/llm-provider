# LLM Adapter · LLM Provider for VS Code

为 **VS Code / GitHub Copilot Chat** 提供统一的第三方模型适配器。通过一个 **LLM Provider** 模型分组连接 DeepSeek、ChatGPT、Qwen、GLM 和 Gemini，支持流式回复、工具调用、思考档位、视觉策略和用量显示。

**社区共建 · MIT · 欢迎自由 fork、修改、分发和提交贡献。**

这不是独立聊天服务器或通用推理网关。当前产品是 VS Code 扩展；其他编辑器、其他 harness 或兼容分支不在保证范围内。本项目与 Microsoft、GitHub、Google 及模型厂商没有官方隶属关系。

## 当前状态

- 当前源码版本：**1.5.107**（[扩展清单](llm-provider/package.json) · [更新日志](llm-provider/CHANGELOG.md)）。更新源码不会自动升级已安装的扩展，请安装对应版本的 VSIX。
- 最低 VS Code 版本：**1.106.0**；具体功能还依赖宿主 API、Copilot 版本、账户和组织策略。历史隔离宿主验证不代表所有新版宿主都已验收。
- 日常构建只有一个入口：[`llm-provider/`](llm-provider/)。
- AGY 官方 CLI / ACP 集成目前**尚未实现**，不是已发布功能。
- 不承诺所有模型、所有参数、所有客户端能力都能无损透传，也不承诺任何订阅通道“合规免封号”。

## 后端与访问方式

| 后端 | 当前实现 | 使用前须知 |
| --- | --- | --- |
| DeepSeek | API Key；Chat Completions / Responses | 工具、思考、视觉和用量取决于模型及端点支持 |
| ChatGPT | Codex 文件型登录、多账号会话绑定；Responses 支持 HTTP 和可选 WebSocket | 订阅访问不等于获准在任意第三方软件使用；自行核对服务条款 |
| Qwen | API Key 或明确选择无需鉴权的兼容服务 | 国内 / 国际 Coding、Token 套餐、标准 API 和自定义连接按配置路由 |
| GLM | API Key；OpenAI / Anthropic 协议 | 支持独立连接、模型管理、用量及可选 MCP |
| Gemini API | Google AI Studio API Key；GenerateContent | 与订阅额度分开；模型和参数以账户实际返回为准 |
| Gemini / Antigravity 订阅 | 实验性 OAuth / BAIC 直连 | **高风险历史实现，不是官方 CLI 集成；不推荐启用或公开部署；不再捆绑 OAuth 客户端凭据** |

不同计费通道的凭据互不通用，扩展不会静默切换到其他计费通道。详细操作见[扩展中文说明](llm-provider/README.md)和[英文说明](llm-provider/README.en.md)。

Gemini 订阅实验通道不再内置 OAuth 客户端凭据；具备授权且仍选择启用的用户，必须在启动 VS Code 前自行配置 `LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID` 与 `LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET`。这只提供客户端配置，不代表 Google 授权或服务条款许可。

### Antigravity 的重要边界

[Google Antigravity 条款第 6 条](https://antigravity.google/terms/)允许通过受支持接口运行未修改的官方 harness，例如 ACP 前端、headless CLI、工具 / 子 agent 委托及支持的 MCP、skills、hooks 扩展。它同时禁止在官方运行时外直接使用其凭据、把 harness 改作外部 agent 循环的原始模型代理，以及多人共享、池化或转售个人额度。

因此：

- `agy acp` 或官方 `agy` 无头模式是值得研究的方向，但仅仅“用了 CLI”不构成合规或不封号保证。
- 不能把 CLI 包装成 chat-completions 后端，就称为合规的 Copilot 主模型替代。
- 官方 agent 可以作为独立 worker 被 Copilot 委托；这不等于共享 Copilot 的系统提示、上下文、工具循环和所有模型参数。
- 目前仓库里的订阅直连及本机桥接仍然存在；本文没有改变运行时。若不用这条实验通道，请保持以下开关关闭：

```json
{
  "llmProvider.gemini.subscription.enabled": false,
  "llmProvider.gemini.subscription.localBridge.enabled": false
}
```

完整调查、能力差异及验证计划见[AGY CLI / Copilot 接入评估](docs/AGY_CLI_ASSESSMENT.md)。欢迎讨论新的协议与适配方案，但不要把规避访问限制、账户共享或免封号宣称当作社区路线。

## 安装与首次配置

### 从 VSIX 安装

取得可信来源的 VSIX 后，在 VS Code 扩展视图执行 **从 VSIX 安装…**。也可在命令行使用：

```powershell
code --install-extension .\llm-provider\llm-provider-<version>.vsix
```

文件名中的 `<version>` 替换为实际包版本。公开发行包的提供与更新时间不作保证；没有可用发行包时可自行构建。

### 首次使用

1. 安装并启用 GitHub Copilot Chat，完成其所需账户设置。
2. 打开命令面板，执行 **LLM Provider：设置后端**。
3. 只启用自己需要且有权限使用的后端，设置对应凭据或连接。
4. 修改后端启用开关后重新加载窗口。
5. 在 Copilot 聊天的模型选择器中选择 **LLM Provider** 下的模型。

模型显示在选择器中不代表凭据有效，也不代表服务端有供给。API Key 通常保存在 VS Code SecretStorage；ChatGPT 通道还使用本地 Codex 凭据文件。不要将凭据放进项目或提交到 Git。

### GPT 多账号与模型配置

在命令面板执行 **GPT：管理订阅账号和会话绑定**，或点击 GPT 额度面板中的「管理账号与会话」。

1. **添加账号**：保留「本机 Codex」的登录，在受信任的本机窗口通过官方 Codex CLI 打开浏览器，登录另一个账号。也可挂载本人控制的已有 Codex 目录。仅存于系统钥匙串的凭据不能直接挂载。
2. **切换默认账号**：同一 VS Code 配置下的窗口共享新会话默认账号，已绑定的对话继续使用原账号。查看其他账号的统计不会切号，额度不足也不会自动换号。
3. **继续旧对话**：先按原登录身份恢复，再核对该账号自己的模型目录。目录缺少模型不代表账号已退出；支持自动刷新的独立目录会先尝试更新。若确实需要换账号，在弹窗点击「使用…继续」会将历史、附件及工具结果发给所选账号。手动改绑和目录挂载在「高级管理」。多账号模式下没有会话标识时不会猜测归属。

支持的模型可在 **Speed** 中切换 Standard / Fast，并在思考强度中选择 **Ultra**，让主智能体按需委派独立任务。**Persistent** 是独立的时间预算推理模式，不能叠加固定思考强度。若模型只出现在其他已挂载账号的目录中，说明会显示在悬浮提示里，不改变模型名称或对话绑定。

GPT 面板按账号汇总各窗口近 30 分钟的缓存命中率、速度与传输情况，并展示系统指令本地估算、续轮缓存差额及原始 `service_tier` 回执；Fast 回执缺失或回报 `default` 时不视作已确认加速。GPT 请求与官方 Codex 对齐，将系统指令作为首条 `developer` 消息放进 `input` 以纳入前缀缓存，同时发送 `x-codex-routing-hint`。

`llmProvider.chatgpt.transport` 默认 `shadow`，实际仍走 HTTP，只在本地评估增量传输。选择 `auto` 或 `websocket` 可尝试长连接和工具续轮增量传输，不支持断线后续写已中断的回答。详见[扩展使用说明](llm-provider/README.md)和[多账号规格与验收步骤](llm-provider/docs/GPT_MULTI_ACCOUNT.md)。

## 从源码构建

需要 Git、VS Code、Node.js **22 或更新的受支持 LTS**、npm。在仓库根目录执行：

```powershell
npm --prefix llm-provider ci
npm run build
npm test
npm --prefix llm-provider run lint
npm run package:extension
```

VSIX 生成在 `llm-provider/` 下。根目录的 `package.json` 只是命令转发器，`private: true` 防止误发布到 npm，**不限制 GitHub 开源或 MIT 使用权**。

调试时在 VS Code 中打开扩展工程，使用自己的扩展调试配置启动 Extension Development Host。单独改动可运行相应测试；发布前运行完整检查。测试主要使用合成凭据、模拟服务或本机回环网络，不把单元测试通过等同于真实账户验收。

## 能力与限制

- **流式与循环**：模型工具请求可返回给宿主继续循环。GPT 通道允许省略工具的可选参数，保留互斥参数声明；具体校验、执行、权限、并发与会话恢复由宿主控制。
- **思考与上下文**：模型档位、思考展示、签名和预算按后端协议处理，服务端及宿主上限仍生效。
- **视觉**：可选择原生视觉、关闭、视觉代理或 MCP；代理生成文字描述并非无损图片透传。
- **提示词策略**：可配置沿用 / 追加 / 覆盖系统提示和环境上下文处理。关闭工具或去掉环境会削弱 agent 能力，不存在通用“零损失纯净模式”。
- **用量**：优先使用服务端数据；估算值与缓存统计不等于实际账单或剩余额度。
- **隐私**：模型、代理、MCP 或 CLI 可能读取和发送任务上下文。MIT 不改变任何服务的数据处理政策。

## 常见问题

**模型不出现？** 检查后端是否启用、模型列表是否为空，以及是否已重载窗口。组织策略也可能禁用 BYOK。

**旧会话报模型不再注册？** 会话可能保存了旧 provider/model ID。优先使用宿主提供的模型切换或会话迁移；不要无备份批量改写会话文件。

**多个窗口出现同名 LLM Provider 栏目？** 先让所有窗口加载同一版本。Gemini 订阅按本机配置和登录身份共享模型目录，首次枚举即读取，已打开的窗口每 5 秒检查一次本地更新，1 小时后过期。底部额度菜单选择 Gemini 可手动刷新；不会因此启用后台联网轮询。目录不等于实时额度。Nano Banana、Imagen、Veo 等专用媒体生成模型不再列入 Gemini 聊天列表；普通聊天模型的图片输入不受此筛选影响。

**错误或断流？** 使用 **LLM Provider：显示日志**，附上扩展 / VS Code 版本、后端、可复现步骤和脱敏错误。不要提交完整私人会话、OAuth token、Cookie、API Key 或未经脱敏的日志。

## 社区共建

任何人都可以 fork、改代码、分发自己的构建并发起 Pull Request；无需预先申请或签署额外 CLA。欢迎新后端、官方 CLI / ACP、协议兼容、修复、测试、文档、翻译和可访问性贡献。

这是低维护负担的社区项目：**不保证 PR 审查、合并、发行、答疑或指定响应时间**。不需要等原作者合并才能继续你的 fork，也欢迎社区维护自己的版本。

GitHub 公共仓库并不允许陌生人直接写主分支；MIT 也不会授予仓库管理员权限。本项目不会以“开放贡献”为由给所有人发布令牌或自动执行不可信贡献。具体流程见[贡献指南](CONTRIBUTING.md)。

## 目录导航

| 路径 | 用途 |
| --- | --- |
| [`llm-provider/`](llm-provider/) | 唯一活动扩展：源码、测试、资源、发行说明 |
| [`docs/`](docs/) | 架构、兼容性、历史验证和接入评估 |
| [`scripts/`](scripts/) | 工作区检查、打包和历史诊断工具 |
| [`archives/`](archives/) | 历史参考源码；不是当前运行时或构建依赖 |

历史文档中的本机路径、版本、配额和实测结果仅供追溯，不是当前功能承诺。

## 许可与发布状态

本项目自有代码及已有 MIT 来源的适配代码采用 [MIT License](LICENSE)，允许商业使用、修改、合并、再分发和独立维护，须保留版权与许可声明。第三方归档和依赖保留各自许可证；例如 Antigravity SDK 参考工程为 Apache-2.0，**不能用根目录 MIT 覆盖其他许可证**。扩展随包保留原始 MIT 及 Qwen / GLM 版权声明。

源码仓库已公开在 [InsightStudio-2026/llm-provider](https://github.com/InsightStudio-2026/llm-provider)。为避免公开本机路径和占位提交邮箱，GitHub 仓库以审阅后的当前源码快照初始化，不包含本地旧提交历史。仓库快照也不包含本机诊断记录和生成缓存。

这不表示扩展已在 Marketplace 发布或有官方背书。本项目没有“永不封号”“官方认可”或“所有模型能力无损”的保证；软件按 MIT 的 **AS IS** 条款提供。
