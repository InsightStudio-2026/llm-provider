# 结构整理验证记录

历史 `deepseek/` 工程路径现为 `llm-provider/`。下文旧命令是当时记录，当前根入口使用 `build:extension`、`test:extension`、`package:extension`；最新能力结论见 [CAPABILITY_PARITY_AUDIT.md](CAPABILITY_PARITY_AUDIT.md)。

本文件保留结构整理阶段的历史结果；随后 Qwen 接入的改动与验证见 [QWEN_STAGE1.md](QWEN_STAGE1.md)。

日期：2026-09-08。起点提交：`54d74299526e381d2e1351bd10072b2bd865fc80`，开始时 `git status --short` 为空。

在独立工作副本中验证；当时未提交、未发布、未修改主 checkout。

## 本次直接验证

- 未发现适用的 AGENTS.md；三个子目录没有 `.git` 文件/目录，也没有 mode 160000 的 submodule。
- `npm run check:workspace` 通过：根命令指向实际独立项目、workspace 路径存在、子工程入口/锁文件/打包规则齐全；依赖、输出和 `.env` 被忽略，源代码和脚本可追踪。
- Qwen 编译后运行其本地 `vsce ls --no-dependencies`，清单包含 `out/extension.js` 等编译 JS、manifest、本地化文件、图标、LICENSE、README、CHANGELOG；未包含源码、测试、开发文档、源映射、清理脚本或 node_modules。
- Git 差异确认：DeepSeek 和 GLM 原有跟踪文件均未变化；Qwen 仅增加 `.vscodeignore`；三个锁文件、扩展 manifest 和所有运行时代码未变化。
- `git diff --check` 通过。根 `.gitignore` 有 Git 的 LF→CRLF 提示，不是空白错误。

## 已经完成的独立工程检查

用户后续明确：Qwen/GLM 已知可独立正常工作，本次无需将完整测试作为完成条件。以下是调整范围前已启动并完成的结果，不扩大当前任务范围：

| 检查 | 结果 |
| --- | --- |
| 根 `npm test` | 结构检查、主工程编译及现有测试链全部通过，包含 DeepSeek 和 GPT 鉴权/目录等用例 |
| `npm run test:qwen` | 编译通过，34/34 测试通过 |
| `npm run build:glm` | 构建通过 |
| `npm run test:glm` | 39 个测试文件、530/530 测试通过 |

环境为 Node 22.23.2、npm 10.9.8，GLM 由 pnpm 自动选择项目声明的 11.7.0。GLM 给出 Node >=24.11.0 的 engine 警告，因此这里的通过不代表已验证其声明支持的 Node 环境。

使用锁文件安装开发依赖时禁用了安装脚本。首次沙箱内安装受到离线缓存缺项限制，Node 子进程受到 EPERM 限制；允许联网和子进程后上述命令完成。没有修改锁文件、升级依赖或更改系统 Node。生成的 node_modules/out 均由忽略规则排除。

## 尚未验证及搬入工程已有缺口

- 未进行 VS Code 扩展宿主、真实 DeepSeek/GPT 请求、OAuth 实际登录、GLM/Qwen 网络集成、完整 VSIX 安装或发布验证；未使用个人认证材料。
- `deepseek/package.json` 的 `prepare-icon` 指向缺失的 `scripts/prepare-icon.mjs`。已有图标保留；正常 compile/test 不依赖该脚本。本次取消 scripts 泛忽略，但不猜测重建原脚本。
- `GLM-for-copilot-main/vite.config.mts` 的 VSIX 任务依赖缺失的 `.github/scripts/prepare-marketplace-readme.sh`。compile/test 与该发布准备步骤无关；没有把 GLM 打包加入根默认命令。
- `qwen/prepare-for-github.sh` 是搬入前的清理/提交脚本，包含 `git rm --cached`、`git add`、`git commit`，且引用现目录缺失的 `images/`。保留为历史文件，不属于工作区构建流程，本次未运行；已从 Qwen 包排除。
- 原有临时探测数据和实验记录原样保留。是否归档或清理应另行确定，不属于本次结构整理。

下一阶段先在主工程既有后端描述器上建立行为契约，再渐进提炼核心并接入 GLM/Qwen。视觉代理的模块存在与启用必须分离，关闭时保持当前 DeepSeek/GPT 行为。
