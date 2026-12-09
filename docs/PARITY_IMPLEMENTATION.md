# Capability completion checklist

User-authorized completion of the gaps in CAPABILITY_PARITY_AUDIT.md. Main project: `llm-provider/`; reference projects are read-only baselines. This checklist tracks implementation and verification, not just file presence.

| Item | Completion gate | Status |
| --- | --- | --- |
| F01 | Explicit MCP credential source; official/private separation; resolve/change/missing-key tests | Complete; credential isolation regressions passed |
| F02 | Explicit per-connection unauthenticated mode; no implicit credential fallback | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F03 | Qwen public/internal identity injective across all connections; routing/token/policy properties | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F04 | Hidden picker entries remain request-routable | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F05 | Recursive tool image normalization across proxy/MCP/off/native, multi-image and cancel tests | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F06 | Per-model effort/default/auto semantics and bounded Qwen-only parameter compatibility retries | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F07 | Three reasoning field dialects, split think tags, tool/text boundaries | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F08 | Connection transport controls, usage fallback/status, safe optional balance refresh, test connection | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F09 | MCP recommended preset enables master/children with reload flow | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F10 | Captured resource/connection reaches GLM automatic vision strategy | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F11 | Both vision UIs react to configuration and hashed credentials; discard late/closed updates | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F12 | Off is consistent in schema/runtime/UI | Complete; see 1.1.0 completion matrix and acceptance evidence |
| F13 | Shared dependency graph has no backend dependency; GLM errors owned by GLM | Complete; see 1.1.0 completion matrix and acceptance evidence |
| UX | Secondary credentials, disabled connection management, nonsticky participant, diagnostics | Complete; see 1.1.0 completion matrix and acceptance evidence |
| Lifecycle | Await shutdown, cancel active work, dispose MCP/provider/vision emitters | Complete; see 1.1.0 completion matrix and acceptance evidence |
| Compatibility | Explicit-cache image guard; evidence-based host minimum; all commands/settings reachable | Complete; see 1.1.0 completion matrix and acceptance evidence |
| Delivery | Full preserved regressions/lint/build, clean VSIX, exact-package hosts and parity matrix | Complete; 1.1.0 exact-package hosts both passed |

External account/model permissions, current price validity and live paid-service behavior remain explicitly external acceptance. No private credential reads, paid requests, installation, publication, commit, push or merge is authorized by this implementation task.

Final record: [PARITY_COMPLETION_1.1.0.md](PARITY_COMPLETION_1.1.0.md), [ACCEPTANCE.md](ACCEPTANCE.md). Internal completion does not assert paid-service or real-account acceptance.

Compatibility follow-up: **1.1.1 supports VS Code 1.106.0+** with pinned 1.106.0 API typings. All four minimum/current enabled/disabled exact-package host checks passed; the 152 runtime JS modules remain identical to 1.1.0. See [COMPATIBILITY_1.1.1.md](COMPATIBILITY_1.1.1.md).
