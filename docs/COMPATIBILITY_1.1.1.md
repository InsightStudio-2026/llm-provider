# VS Code 向后兼容：1.1.1

用户确认的目标是 **VS Code 1.106.0 及以上**。1.1.0 的 `^1.136.2` 门槛仅代表当时验证过的宿主，不是已确认的 API 硬性要求；不应把测试环境版本直接等同于最低支持版本。

## 判断依据

- `engines.vscode` 是扩展声明的兼容版本范围。VS Code 根据它检查是否允许安装/运行，它本身不能证明某功能要求某个版本。[官方 manifest 说明](https://code.visualstudio.com/api/references/extension-manifest#fields)
- Language Model Chat Provider API 在 VS Code 1.104 已正式开放。[1.104 发布说明](https://code.visualstudio.com/updates/v1_104#_language-model-chat-provider-api)
- 1.106.0 的官方 `vscode.d.ts` 已包含本扩展使用的模型提供者、`LanguageModelDataPart` 图片/JSON 数据以及 MCP 定义注册接口。对全部源码使用该版本声明进行独立类型检查，结果为 0 错误。[1.106.0 官方接口定义](https://github.com/microsoft/vscode/blob/1.106.0/src/vscode-dts/vscode.d.ts)
- 原 `@types/vscode: ^1.106.0` 在当前 lockfile 中实际解析为 1.116.0。1.1.1 改成精确的 `1.106.0`，并更新 lockfile，使日常 compile 也按最低 API 版本检查。

## 本次变更

`engines.vscode` 从 `^1.136.2` 恢复为 `^1.106.0`，版本升为 1.1.1。没有删除后端、工具、图片、MCP、用量或管理页面功能，也没有增加第二套旧版运行时。已有可选思考 API 检测保持原样。

VS Code 1.106.0 官方 Windows x64 ZIP 下载到工作区 `artifacts/compatibility/`；解压后的 Code.exe 为 Microsoft Corporation 有效签名，版本 1.106.0，实际扩展宿主 Node.js 22.20.0。测试使用独立用户目录和扩展目录，没有替换用户当前 VS Code 或扩展安装。

## 验证层次

1. 最低 API 类型：使用官方 1.106.0 声明独立检查，以及安装精确 @types/vscode 1.106.0 后正常 compile，均通过。
2. 完整回归：根 npm test 通过，包含原有脚本测试以及 56 个 Vitest 文件、625 项测试。
3. 真实最低宿主：1.106.0 下模型注册、设置页、配置切换、GLM 特殊 ID/token 路由、GPT 并发刷新、MCP 定义及异步停用通过。
4. 请求链路：通过真实 `LanguageModelChat.sendRequest` 发送有效图片、工具定义，接收流式文本/思考/工具调用/usage。HTTP 被替换为只接受 `.invalid` 测试地址的响应，没有网络流量或个人凭据。
5. 最终精确包：最低/当前 VS Code 的 enabled/disabled 四种组合结果、包哈希和运行时代码一致性记录在 [ACCEPTANCE.md](ACCEPTANCE.md)。

最初新增的宿主请求测试使用了无效的 PNG 字节，被宿主图片解码拒绝；改用包内有效图标后通过。该失败属于测试输入缺陷，不是旧版兼容失败，未因此更改生产代码或跳过图片测试。

这次确认的是扩展对 VS Code 1.106.0 及以上的支持；不是逐个测试过所有中间版本，也不代表真实付费服务、账户权限或任意第三方 VS Code 分支已经验收。模型下拉、思考折叠和原生用量指示器的具体 UI 仍由宿主/Copilot 版本呈现。

最终包：`artifacts/packages/llm-provider-1.1.1.vsix`，480,018 字节，SHA-256 `6730E528B3BA552C784A3A5DAD121645B6C021225B49D6C1835EB947118BAC24`。167 个条目中的 152 个运行时 JS 与 1.1.0 及独立干净输出逐字节一致。四组精确包宿主结果全部 passed；两个启用模式均实际接收到思考与 usage 数据 part。完整路径见验收记录。
