# 1.1.2 中文文档与设置验收

本次将扩展提供的静态文案默认设为中文，避免英文 FROK／VS Code 界面自动选用旧英文资源。运行页面与模型思考选项继续使用 llmProvider.uiLanguage，支持跟随编辑器语言／简体中文／英语。

## 修改范围

- 默认详情 README.md、全部历史版本的中文更改记录 CHANGELOG.md，以及四份引导文档。
- 38 个贡献命令的名称、51 个原生设置项的说明及下拉选项标签；默认 NLS 与 zh-cn NLS 均为中文。
- DeepSeek、GPT、Qwen 的思考配置显示元数据可切换中文／英文；GLM 继续使用既有本地化。语言变化通知选择器刷新。
- README.en.md 与 CHANGELOG.en.md 随包保留。新增“LLM Provider：查看英文说明”和“LLM Provider：查看英文更改日志”，可离线预览。
- 更改日志按历史版本整理中文说明，较长的原始探测过程和源码论证保留在完整英文记录中；不将历史限额或服务行为当成当前承诺。

## 不改变配置含义

以 1.1.1 的完整设置 schema 为基准，排除标题、说明与选项标签等展示字段后进行深比较。配置键、默认值、枚举值、作用域、限制和必填条件一致。模型推理翻译只更改标题、显示标签和说明，不改变 enum/default/group 等实际配置值，也不修改源目录对象。

模型 ID、API 字段、密钥身份与模型提示词保留原值。VS Code 自动由键名生成的部分字段名称，以及编辑器自身的通用按钮不属于扩展可替换的文案，可能仍显示英文；对应设置说明与选项已有中文。不通过改名或复制设置键来实现翻译，避免破坏现有配置。

## 验证

- 根 npm test 通过：57 个 Vitest 文件、631 项测试，及原有 DeepSeek/GPT/Qwen 脚本回归与工作区检查。日志：artifacts/acceptance/1.1.2-tests.log。
- 编译与 lint 通过；lint 日志：artifacts/acceptance/1.1.2-lint.log。
- 新增 localization.test.ts 检查两个资源字典的中文覆盖、全部设置的语义等价、枚举标签长度、历史版本完整性、英文文档链接和推理显示翻译的非修改性。
- 独立目录产生干净编译输出；包内 152 个 JavaScript 文件与之逐一匹配。证据：artifacts/acceptance/1.1.2-clean-build.json、1.1.2-vsix.json。
- 同一精确 VSIX 在 1.106.0 与 1.136.2、Qwen/GLM enabled 与 disabled 四种组合全部通过。编辑器语言均为 en，实际加载的 38 个命令和 51 个设置说明均为中文。
- 宿主调用本地英文文档预览命令成功，并保留模型注册、GPT 并发刷新、GLM 设置状态、MCP、图片／思考／工具／用量流和停用检查。网络使用合成响应，未读取个人凭据或调用付费服务。

精确结果路径见 artifacts/acceptance/1.1.2-host-matrix.json。测试确认文本资源和真实 API 行为，不声称逐像素检查了所有设置布局。

## 候选包

- artifacts/packages/llm-provider-1.1.2.vsix
- 499,602 字节；169 个条目；仍支持 VS Code 1.106.0 及以上。
- SHA-256：A97E72B63865884E04E4FBCD83D026BC0D340856AE411C1CAC76AD517A793A51

没有覆盖安装用户正在使用的扩展或修改 FROK 的现用配置；没有提交、推送、发布或合并。
