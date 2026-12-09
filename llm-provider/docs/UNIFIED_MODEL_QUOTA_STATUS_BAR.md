# 五合一共享状态栏与悬浮窗内厂商切换（1.5.57 施工文档）

状态：已定稿，按本文档施工。

## 1. 目标与核心设计

全扩展只创建一个共享 `vscode.StatusBarItem`（优先级 100，右对齐），由所有后端共用同一个状态栏项与同一个悬浮窗（`MarkdownString` Tooltip）：

1. **悬浮窗顶部常驻 5 厂商切换栏**：
   `[DeepSeek] · [智谱] · [Qwen] · [Gemini] · [GPT]`
   - 当前选中的厂商以粗体高亮（如 `**[Gemini]**`），其余 4 个厂商渲染为可点击的 `command:llmProvider.statusBar.selectTab?["<vendor>"]` 链接。
   - 用户在悬浮窗内点击任一厂商标签，立即切换状态栏底栏摘要文字与悬浮窗内容，并将所选厂商持久化到 `globalState`（`llmProvider.statusBar.selectedTab.v1`）。
   - 不再做「当前选择器模型探测」，彻底避开 VS Code 未暴露模型选择器事件的问题。
2. **点击状态栏本体**：
   - 触发 `llmProvider.statusBar.pickTab`：弹出包含 5 个厂商实时额度摘要的 QuickPick（可一键切换厂商，也可直接刷新当前厂商额度或打开详情）。

## 2. 五大厂商的数据源与展示规格

| 标签 ID | 标签名 | 底栏摘要（StatusBar Text） | 悬浮窗主体内容（Tooltip Body） | 数据源 |
|---|---|---|---|---|
| `deepseek` | DeepSeek | `DeepSeek ¥8.54` | 账户余额（赠金+充值）、本会话消耗、峰谷电价倒计时、缓存命中统计、上下文窗口入口 | 复用 `DeepSeekV4ChatModelProvider` 余额接口 |
| `glm` | 智谱 | `$(pulse) GLM 5h 12%` 或 `$(credit-card) GLM ¥0.12` | 5 小时 Token 限额进度条、周限额进度条、MCP 额度进度条、重置时间、按量计费统计 | 复用 `UsageStatus`（不再单独创建 StatusBarItem） |
| `qwen` | Qwen | `Qwen 1200 / 340 · ¥88.00` | 当前连接与模型、末次请求输入/输出/思考/缓存 Token、会话累计、账户余额 | 复用 `QwenRegistry`（不再单独创建 StatusBarItem） |
| `gemini` | Gemini | `Gemini 99% · Argon 100% · 3P 51%` | 对齐 Antigravity 悬浮窗：`Gemini Models`（周+5h）、`Gemini 4 Argon`（周）、`Claude and GPT models`（周+5h）分组进度条、百分比与本地计算的重置倒计时 | `POST daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary`（`{"project":"aicode-consumers"}`），回退 `retrieveUserQuota` |
| `gpt` | GPT | `GPT 5h 88% · 周 74%`（或会话请求数） | ChatGPT 订阅套餐类型、主窗口（5h）/次窗口（周）剩余额度进度条与重置倒计时、Credits 余额、本会话请求统计 | `GET chatgpt.com/backend-api/wham/usage`（复用 `~/.codex/auth.json` 凭证）+ 会话统计 |

## 3. 动工面

| 文件 | 改动 |
|---|---|
| `src/model_status_bar.ts` | 实现 `UnifiedQuotaStatusBar`：管理唯一 `StatusBarItem`、5 个厂商页签注册、顶部切换栏合成、QuickPick 切换命令、`globalState` 持久化。 |
| `src/gemini/ca_client.ts` | `fetchQuotaSummary()` 发送 `{ project }` 并通过 `parseQuotaSummary()` 解析 `groups[] / buckets[]`。 |
| `src/gemini/ca_provider.ts` | 在 `refreshCatalog()` 中拉取 `quotaSummary`（失败不阻断目录），渲染 Gemini 额度悬浮卡片与底栏摘要并上报给 `UnifiedQuotaStatusBar`；注册 `llmProvider.gemini.subscription.refreshQuota` 命令。 |
| `src/chatgpt_usage.ts`（新增） | 解析与拉取 `https://chatgpt.com/backend-api/wham/usage`（`primary_window`、`secondary_window`、`plan_type`、`credits`），渲染 GPT 额度悬浮卡片与底栏摘要。 |
| `src/provider.ts` | DeepSeek 余额悬浮窗与底栏摘要接入 `UnifiedQuotaStatusBar`（`deepseek` 页签）；ChatGPT 实例记录会话用量并驱动 `gpt` 页签。 |
| `src/glm/provider/usage-status.ts` | 通过 `createSourceStatusItem('glm', ...)` 将 GLM 状态栏与 Tooltip 接入 `UnifiedQuotaStatusBar`。 |
| `src/qwen/registry.ts` | 通过 `createSourceStatusItem('qwen', ...)` 将 Qwen 状态栏与 Tooltip 接入 `UnifiedQuotaStatusBar`，并升级为 `MarkdownString` 卡片。 |
| `src/extension.ts` | 初始化 `UnifiedQuotaStatusBar`，注册 `llmProvider.statusBar.selectTab` 与 `llmProvider.statusBar.pickTab` 命令，串联 5 个厂商页签。 |
| `test/gemini/ca.test.ts` | 测试 `parseQuotaSummary`、Gemini 额度卡片渲染、5 厂商页签切换与顶部导航栏合成。 |
