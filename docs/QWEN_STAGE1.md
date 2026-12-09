# Qwen 接入状态（经全面验收修正）

本文件是阶段历史。主工程现为 `llm-provider/`；最新能力完整性结论和缺口见 [CAPABILITY_PARITY_AUDIT.md](CAPABILITY_PARITY_AUDIT.md)。

最初固定为国际 Coding Plan 是实现假设，不是用户实际使用环境。用户已明确：**当前使用国内 Token Plan，同时保留其他通道**。本文件取代之前错误的固定通道说明。

默认 tokenPlanChina，端点 https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1，默认 Qwen3.8 Max/Flash；另提供国内/国际 Coding Plan、国内/国际标准 API 与显式自定义 OpenAI-compatible 通道。目录按通道匹配，不自动跨计费通道重试。标准 API 可以填写控制台给出的 workspace 专属端点。

默认密钥键 llmProvider.qwen.tokenPlanChina.apiKey；其他通道各自独立，覆盖 base URL 的凭据键包含端点哈希。不迁移或自动复用旧工程/其他通道秘密。生产请求捕获目的地址，在准备期间配置发生变化时拒绝继续。

统一实现已经贯通基础配置、SecretStorage、思考映射、流、工具、多轮回传、token usage 和错误处理。Low/High/Max 映射思考预算 2048/16384/32768，None 关闭；这些预算是应用的档位选择，不宣称是官方命名档位。

Qwen/GLM 独立工程只是临时能力来源。唯一最终产品是主工程演进的统一扩展；全部有效能力迁入并验收后退役独立工程，不保留双轨实现或旧配置迁移层。

初始 mock 与构建不足以证明完整集成。全面审查中进一步发现并修复了共享传输、生命周期和通道契约问题。当前测试、真实隔离宿主、产物及实际账户缺口，以 [验收报告](ACCEPTANCE.md) 为准；退役门槛见报告中的能力矩阵。
