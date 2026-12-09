# 原工作区本地合并记录

## 结果与维护入口

已经将用户验收的统一适配器合回主工作区，继续使用 `main`。日常开发入口为 `llm-provider/`；工作区文件为 `LLM-adapter.code-workspace`。

原工作树保留，不删除。它使用 `codex/unified-adapter-1.1.2` 分支，完成后与 `main` 同步到本记录所在的后续提交。最终完整 HEAD 和状态写入两边 `artifacts/integration/20260909/final-state.json`，避免在版本化文件内自引用尚未产生的提交哈希。

## Git 基线与合并方式

| 项目 | 合并前 | 代码合入后 |
| --- | --- | --- |
| 源工作树 | detached HEAD，`54d74299526e381d2e1351bd10072b2bd865fc80`，成果尚未提交 | 建立 `codex/unified-adapter-1.1.2` 并形成源码提交 |
| 原工作区 | `main`，`54d74299526e381d2e1351bd10072b2bd865fc80` | 正常快进至 `b4aacb547ce3153b250a097dcb298cf667b76198` |
| 共同基线 | `54d74299526e381d2e1351bd10072b2bd865fc80` | 无分叉、无三方内容冲突 |

源码提交：`b4aacb547ce3153b250a097dcb298cf667b76198`，标题“整合 LLM Provider 1.1.2 并归档参考工程”。使用正常 `merge --ff-only --no-overwrite-ignore`，保留原有提交历史。本记录及 Windows 行尾修正另作本地跟进提交，再同步源分支。

纳入唯一主工程、根脚本／工作区／忽略规则、版本与锁文件、中文文档、测试、许可证、参考源码归档及清单。没有提交 node_modules、out、dist、VSIX、密钥或临时诊断文件。历史上被跟踪的 5 个 tmp／probe 产物从当前版本树退出，但其原始 Git 历史与源工作树本地副本保留。

## 原目录内容保全

合并前实际检查显示：原目录没有暂存、未暂存或未跟踪的用户改动；但存在被忽略的旧依赖、编译输出、脚本、日志和 0.8.4 VSIX。

Git 快进只更新受版本控制文件。遗留本地目录随后移至：

`artifacts/local-preservation/pre-merge-20260909/`

该目录保留 `deepseek/` 和 `qwen/` 的本地残留。**18,269 个文件／147,064,905 字节**全部按移动前清单校验，内容一致。没有 reset --hard、clean、镜像覆盖或删除这些文件。

`archives/reference-sources/2026-09-09/` 中的 **202 个源码、测试、文档、锁文件及许可文件**已在目标逐项核对归档清单 SHA-256，全部一致。归档形态保持不变，未恢复旧根目录。

源归档中被忽略的 node_modules、out、dist 等完整本地快照仍只保留在源工作树；目标通过 Git 接收的是版本控制的源码归档及清单。目标自己原有的忽略内容在上述 local-preservation 中，未与源码归档混合。更多历史宿主配置目录、旧包和归档完整清单仍以源工作树的 artifacts 为原始位置。

## 独立安装与行尾修正

- 在目标 `llm-provider/` 按已提交锁文件执行 `npm ci`，独立安装 436 个包。TypeScript、VS Code 类型、Vitest、Sharp 的实际解析路径均在目标自己的 node_modules 中，不借用源工作树。
- Git 的现有 Windows CRLF 检出规则暴露了文档测试的行分割问题。测试改用 CRLF／LF 兼容分割，没有降低中文或历史版本断言。
- 六个包含多行界面模板的文件在 CRLF 检出后导致编译字节不同，但差异仅为行尾。为其中五个固定 LF；另一个保留验收时混合行尾的原始字节并禁用 Git 文本转换。没有改动模型请求或功能逻辑，也没有因此提高产品版本。
- 修正后，目标编译的 **152 个 JavaScript 文件与用户验收的 1.1.2 包逐字节相同**。

## 验证与交付包

| 验证 | 结果／证据 |
| --- | --- |
| 完整根回归 | 57 个 Vitest 文件／631 项测试及原有脚本、workspace 检查通过；`target-tests-final.log` |
| 编译 | 根 `npm run build` 通过；`target-build.log` |
| lint | 通过；`target-lint-final.log` |
| 目标独立打包 | 通过；`target-package.log`、`local-package-check.json` |
| 验收包与目标编译 | 169 个条目有效，152 个 JS 匹配；`accepted-package-check-final.json` |
| 目标实际宿主 | VS Code 1.136.2 启用／停用都通过；见下方结果路径 |
| 原数据保全 | `preservation-verification.json`、`target-local-before.json` |

表中未写前缀的文件均位于目标 `artifacts/integration/20260909/`。首次 CRLF 测试失败和行尾分析也保留，最终日志明确通过。

目标新增宿主结果：

- `artifacts/host/enabled-vscode-1.136.2-20260909-093711/result.json`
- `artifacts/host/disabled-vscode-1.136.2-20260909-093711/result.json`

均加载目标本地解压的验收包，通过中文、目录／命令、GPT 并发刷新、GLM 路由与设置、MCP、停用检查；启用组还通过图片／思考／工具／用量的模拟请求。原 1.106.0／1.136.2 四组验收的 result.json 与 1.1.2 小型验收日志也已复制到目标，历史记录仍保留实际来源信息。

**供用户使用的包**：

`artifacts/packages/llm-provider-1.1.2.vsix`

SHA-256：`A97E72B63865884E04E4FBCD83D026BC0D340856AE411C1CAC76AD517A793A51`。

该文件与用户验收的源包是同一字节副本；复制前后都校验，未覆盖任何不同内容的同名文件。本地重建包只用于验证，位于 integration 目录，其部分文档／JSON 的 CRLF 封装不同，不替换上述验收包。

## 边界

本次只做本地提交、快进、内容保全和验证，没有推送、远程 PR、发布、安装覆盖、用户配置修改或工作树移除。作者沿用仓库现有 Git 配置，未改动全局 Git 配置。

没有需要用户处理的代码冲突。用户可以直接在原工作区继续维护；后续远程发布或分支策略另行决定。自动测试使用合成凭据和模拟服务，不扩张用户实际验收范围为所有账户／服务均已验证。
