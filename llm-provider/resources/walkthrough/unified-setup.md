# 统一模型设置

[打开统一设置](command:llmProvider.setup)

选择需要使用的 DeepSeek、GPT／ChatGPT、Qwen 或 GLM，并按各自方式配置认证。GPT 使用 Codex OAuth；其他后端使用对应服务的独立凭据。Qwen 默认国内 Token 套餐，其他通道可以明确选择。

Qwen 和 GLM 默认关闭。启用后端、配置认证并重新加载窗口后，即可在 LLM Provider 分组中选择相应模型。未配置 Key 与未启用是不同状态：未启用时不注册模型；已启用但缺少 Key 时，发送请求会提示配置。

关闭或跳过引导不会删除配置入口。随时按 Ctrl+Shift+P 搜索 **LLM Provider：设置后端**，即可再次打开。

管理页面和思考选项支持跟随编辑器语言／简体中文／英语。详情、更改日志和原生设置说明默认中文；英文文档可从命令面板打开。
