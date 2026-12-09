# 配置 DeepSeek API 密钥

密钥通过 VS Code 的 SecretStorage 安全保存，不写入 settings.json 或项目文件。

1. 在 [DeepSeek 控制台](https://platform.deepseek.com/api_keys)创建 API 密钥。
2. 按 Ctrl+Shift+P（macOS 为 Cmd+Shift+P），执行 **LLM Provider：管理 DeepSeek API 密钥**。
3. 输入密钥，按提示完成校验和保存。

Qwen 和 GLM 使用各自通道的独立 Key。执行 **LLM Provider：设置后端** 可重新打开统一设置；先启用相应后端，配置 Key 后按页面提示重新加载窗口。
