# 验收记录

## 原工作区本地合并验证

验收源码已合回主工作区，以独立依赖重新通过完整回归（631 项 Vitest 加原有脚本）、编译、lint 和打包。152 个 JS 与用户验收包完全一致；该包的同字节副本已放入原目录 artifacts/packages。新增本地宿主启用／停用验证均通过。完整提交、路径、原文件保全和日志索引见 [LOCAL_MERGE_2026-09-09.md](LOCAL_MERGE_2026-09-09.md)。下方保留各历史阶段的原始记录，不能将旧的“未合并”说明当成当前状态。

当前候选：**1.1.2**，支持 VS Code **1.106.0+**。本轮中文化说明见 [LOCALIZATION_1.1.2.md](LOCALIZATION_1.1.2.md)；下方保留各历史版本的原始验收记录。

## 参考工程退出活动目录 — 2026-09-09

用户确认当前功能体验正常，并授权在确认整合完成后归档参考项目。两个目录已原样迁入 `archives/reference-sources/2026-09-09/`。移动前后 28,456 个普通文件和 938 个链接记录逐项一致；原路径不存在时，57 个测试文件／631 项测试及原有脚本仍通过。重新打包成功，全部 169 个包条目内容与现有 1.1.2 一致。未修改或覆盖当前交付包。

见 [REFERENCE_ARCHIVE_2026-09-09.md](REFERENCE_ARCHIVE_2026-09-09.md) 和 `artifacts/acceptance/reference-archive-20260909/`。下方历史记录中“暂时保留根目录”的指令已被本次用户归档授权取代，原记录保留用于追溯。

## 1.1.2 中文化验收 — 2026-09-09

- 安装包：`artifacts/packages/llm-provider-1.1.2.vsix`，**499,602 字节**，169 个条目。
- SHA-256：`A97E72B63865884E04E4FBCD83D026BC0D340856AE411C1CAC76AD517A793A51`。
- 完整回归：57 个 Vitest 文件、631 项测试，以及原有脚本、工作区检查、编译和 lint，均通过。日志位于 `artifacts/acceptance/1.1.2-*.log`。
- 配置契约与 1.1.1 逐项比对，除展示字段外一致。中文 NLS 覆盖、枚举标签、文档历史版本及思考显示元数据的非修改性均有回归。
- 152 个运行时 JavaScript 文件与独立干净编译目录匹配，英文文档确实随包提供。见 `1.1.2-vsix.json` 和 `1.1.2-clean-build.json`。
- 精确包解压至 `artifacts/packages/1.1.2-unpacked/extension`。四组实际宿主均为英文编辑器，均成功加载中文的 38 个命令与 51 个设置说明：

| 宿主 | 后端状态 | 结果文件 |
| --- | --- | --- |
| 1.106.0 | 启用 | `artifacts/host/enabled-vscode-1.106.0-20260909-083602/result.json` |
| 1.106.0 | 停用 | `artifacts/host/disabled-vscode-1.106.0-20260909-083603/result.json` |
| 1.136.2 | 启用 | `artifacts/host/enabled-vscode-1.136.2-20260909-083603/result.json` |
| 1.136.2 | 停用 | `artifacts/host/disabled-vscode-1.136.2-20260909-083603/result.json` |

四组均 passed。英文文档本地预览命令通过；启用组继续通过图片、文本／思考、工具、usage 的模拟请求，以及 GPT 并发刷新、GLM 状态与 MCP 等检查。没有访问个人 Key 或付费服务。

## 1.1.1 backward-compatibility verification — 2026-09-09

- VSIX: `artifacts/packages/llm-provider-1.1.1.vsix`, **480,018 bytes**, 167 entries.
- SHA-256: `6730E528B3BA552C784A3A5DAD121645B6C021225B49D6C1835EB947118BAC24`.
- `engines.vscode: ^1.106.0`; `@types/vscode: 1.106.0` pinned exactly in manifest and lockfile. Compilation with the official 1.106.0 declarations and the installed minimum typings succeeds.
- Root full regression passed, including **56 Vitest files / 625 tests**, prior DeepSeek/GPT/Qwen script suites, and workspace boundaries: `artifacts/acceptance/1.1.1-tests.log`.
- Lint passed: `artifacts/acceptance/1.1.1-lint.log`.
- Build used a new, non-destructive output directory `artifacts/compatibility/1.1.1-clean-out`. Package checks found **152 JavaScript modules byte-identical both to this clean output and to 1.1.0**. No runtime behavior was removed or rewritten to lower the version gate. Evidence: `artifacts/acceptance/1.1.1-runtime-match.json` and `1.1.1-vsix.json`.
- Exact VSIX extracted to `artifacts/packages/1.1.1-unpacked/extension`. The same package passed all four isolated host combinations below. Matrix: `artifacts/acceptance/1.1.1-host-matrix.json`.

| VS Code | Optional backends | Host Node.js | Result | Evidence |
| --- | --- | --- | --- | --- |
| 1.106.0 | enabled | 22.20.0 | Passed | `artifacts/host/enabled-vscode-1.106.0-20260909-071339/result.json` |
| 1.106.0 | disabled | 22.20.0 | Passed | `artifacts/host/disabled-vscode-1.106.0-20260909-071148/result.json` |
| 1.136.2 | enabled | 24.18.1 | Passed | `artifacts/host/enabled-vscode-1.136.2-20260909-071339/result.json` |
| 1.136.2 | disabled | 24.18.1 | Passed | `artifacts/host/disabled-vscode-1.136.2-20260909-071148/result.json` |

Both enabled hosts passed a real LM API request with valid image input, text/thinking/tool streaming and usage, using one in-memory synthetic endpoint response. Assertions verify a native thinking part and a usage data part were received on both 1.106.0 and 1.136.2. This extends the earlier activation-only evidence. GPT coordinated refresh, GLM setup/identity/token paths, MCP definition APIs, all contributed commands and awaited deactivate also pass.

The portable old host is the official Microsoft-signed 1.106.0 binary and was run with independent user/extension directories. No installed VS Code was downgraded and no active extension was overwritten. Host API tests made zero external provider requests; real-account entitlement is still outside this compatibility test.

## 1.1.0 final verification — 2026-09-09

- VSIX: `artifacts/packages/llm-provider-1.1.0.vsix`, **479,683 bytes**, 167 entries.
- SHA-256: `1DB98AA41B1984584A317B8C506EE753B9AF2F92A84E02C530593C7A40D6C445`.
- Minimum supported host: `^1.136.2`, matching the verified installed VS Code version. No older host compatibility claim is made.
- Root `npm test` passed: workspace boundary/Git-ignore checks, all existing script suites, and **56 Vitest files / 625 tests**. Log: `artifacts/acceptance/1.1.0-tests.log`.
- Full lint passed: `artifacts/acceptance/1.1.0-lint.log`.
- Final setup-only correction distinguishes Qwen no-auth from stored credentials and routes its configure action to connection management. After that change, compile and `unit_setup.mjs` passed; GPT-concurrency + GLM-setup tests passed **24/24**, and setup-file lint passed. Logs: `1.1.0-final-setup-unit.log`, `1.1.0-final-setup.log`, `1.1.0-final-setup-lint.log` under `artifacts/acceptance/`.
- Cleaned only the verified `llm-provider/out` target, rebuilt, and packaged. The final package was regenerated after the setup correction. Log: `artifacts/acceptance/1.1.0-package.log`.
- Package inspection: `artifacts/acceptance/1.1.0-vsix.json`. All **152 packaged JavaScript modules** match current clean output by SHA-256; no missing/extra JS, source/test/dependency/source-map/private files or retired GLM vision output was included. Existing third-party license notices remain.
- Exact package extracted to `artifacts/packages/1.1.0-unpacked/extension` and loaded directly in real isolated VS Code profiles:
  - Enabled: `artifacts/host/enabled-20260909-053524/result.json` — passed.
  - Disabled: `artifacts/host/disabled-20260909-053527/result.json` — passed.
- Both hosts executed the packaged GPT proactive/401 concurrency fixture with **one synthetic HTTP refresh** and released lock; all contributed commands registered; setup opened; model enable/disable boundaries held; new Qwen identity/think decoder and real-host MCP definition APIs passed; awaited deactivate completed. The enabled host also covered GLM reserved/Unicode IDs, token/missing-key routing, channel changes and setup rerenders for an international/custom GLM connection.
- Provider networking was denied throughout both host runs, including shutdown, with **zero provider requests**. Credentials and OAuth transports were synthetic.

No personal credentials, paid-service calls, real external MCP sessions, active extension installation, publication, commit, push or merge were used. The remaining acceptance scope is explicitly external: service/account entitlement, current provider prices and long-running interaction with applications that do not honor this extension's OAuth sidecar lock.

## Historical acceptance baseline

Date: 2026-09-08. Baseline commit: `54d74299526e381d2e1351bd10072b2bd865fc80`. Work was performed in the isolated worktree only; no commit, push, publication, installation over the user's active extension, or merge into the original checkout was performed.

## User-provided evidence

The user reported that all models exercised with the earlier installed audit build worked and showed no regression. This is valid end-to-end evidence for those exercised calls. It is not agent-run proof for every paid channel, account entitlement, OAuth refresh, quota boundary, or million-token request.

The subsequent UAT findings were implemented in 1.0.0: the first-run page now covers all four backends, explains GPT OAuth separately from API-key flows, follows the OS locale rather than the editor locale, supports manual Chinese/English switching, and exposes Qwen/GLM enable, credential, configuration, reload, and model-picker actions.

## Automated evidence

The unified default suite runs:

- setup and OS/editor locale separation;
- Qwen connection discovery, model merge/overrides, explicit cache, token/image estimates, auth/endpoint isolation, tool round trips, usage, errors, cancellation, and loopback transport;
- existing DeepSeek and ChatGPT request, reasoning, cache, Responses, auth/catalog, vision, tool, context, and lifecycle contracts;
- 587 GLM and unified-boundary tests in 48 files, retaining credential-target, identity, vision and routing regressions and adding 13 GPT concurrency plus 11 live GLM setup-state scenarios;
- abrupt OpenAI/Anthropic EOF rejection, including suppression of incomplete tool calls and uncommitted usage.

The suite count is 587 after adding 24 regressions. Full output: `artifacts/acceptance/1.0.6-full-tests.log`. The compiled GPT auth test has 25 passing assertions; its former unlocked-write expectation is replaced by a no-refresh/no-write-on-timeout contract. Lint and compilation also pass. The original retired standalone migration contracts remain listed in `docs/migration/retired-glm-test-contracts.json`.

## Security and isolation boundaries

- Qwen China Token Plan is the default. All other channels are explicit, credentials are per channel/endpoint, and discovery never falls through to another billing channel.
- GLM credentials are held in SecretStorage and custom endpoint keys include an endpoint hash. There is no plaintext setting or standalone-extension fallback.
- GLM credential interactions capture the destination before waiting and reject changed destinations before storing/deleting. Proxy configuration submissions carry their own URL through asynchronous saves. Both contracts prevent an A credential from being stored as B's key.
- The vision module defaults to `inherit`, so its presence does not preprocess DeepSeek/GPT messages or issue proxy traffic. Proxy/MCP modes are explicit; endpoint keys are URL-bound and recursive VS Code-LM requests carry an internal bypass marker.
- Optional GLM MCP registration is disabled by default. Built-in key injection is removed when a user changes a built-in server's target unless they explicitly re-enable injection.
- A child catalog failure does not remove other backends. Unknown model IDs do not fall back into DeepSeek or read its credential.

## Remaining external boundary

Both formerly deferred issues are fixed within the scope documented in [DEFECTS_1.0.6.md](DEFECTS_1.0.6.md). The GPT sidecar lock serializes cooperating provider instances; a content check cannot provide an atomic compare-and-swap against other applications that ignore that lock. Real OAuth endpoints, long-term multi-application operation and account permissions have not been tested in this run.

Automated and isolated-host tests cannot prove service-side subscription entitlement or future provider behavior. Final validation may use the user's configured accounts in an isolated profile for a small text, thinking, tool, image, cancellation, and usage sample per desired channel. Secrets should be entered through the extension UI, never copied into logs or chat. This external boundary does not leave a second runtime or compatibility implementation in the delivered extension.

## Historical 1.0.6 candidate

- VSIX: `artifacts/packages/llm-provider-1.0.6.vsix`
- Contents: 159 entries; compiled runtime, resources, user docs, and MIT/Qwen/GLM license notices; no source, tests, dependencies, source maps, private files, test config, or stale `out/glm/provider/vision` output.
- SHA-256: `D65DA10C9AC58B700FEFC6A5634BF2912E7CFC7BBC9990ED918C6F0560F957DF`
- Exact-package host evidence: `artifacts/host/disabled-20260909-034915/result.json` and `artifacts/host/enabled-20260909-034854/result.json`, both `passed:true` on VS Code 1.136.2. Both execute the packaged GPT auth manager with synthetic files and transport to verify one coordinated proactive/401 exchange and lock cleanup. The enabled run also checks GLM identity/token/request routing and setup rerenders after an international/custom connection change and restoration. GLM description/state assertions are covered by the direct setup tests; the host check proves those real-API rerenders complete without provider requests. Host locale was zh-cn while editor locale was en.
- All provider networking was denied in the host test; activation and missing-credential paths made zero provider requests.

The first packaged-host attempt exposed a real JavaScript Proxy invariant violation around the read-only `ExtensionContext.subscriptions` property. The final implementation uses an independent descriptor-preserving context facade, and both exact-package host modes pass after the fix. Earlier `llm-provider-audit.vsix` belongs to the pre-1.0.0 build and is not the final artifact.

The user directed that the `qwen/` and `GLM-for-copilot-main/` reference directories remain for now; their deletion is not an open approval item.

## 1.0.7 directory rename — verified separately from capability parity

The main project is now `llm-provider/`; there is no old `deepseek/` compatibility directory. Root build/test/package scripts, workspace configuration, isolated-host runner and active documentation use the new path. History retains original paths with explicit notes. Backend identities, configuration keys and credentials are unchanged.

- Candidate: `artifacts/packages/llm-provider-1.0.7.vsix`, 159 entries.
- SHA-256: `F23B33A649E08BC8D581E0A428CECCADA4AB486D8C33F98EC28428FB5DBC140D`.
- 144 runtime JS files match 1.0.6 and current output byte-for-byte. The package manifest differs from 1.0.6 only by version. Normalized source/test content digests also match before/after the move.
- Root full regression and build, extension lint, and workspace check pass. The unchanged suite contains48 files/587 tests; log: `artifacts/acceptance/1.0.7-rename-tests.log`.
- Exact-package host: `artifacts/host/enabled-20260909-043101/result.json` and `artifacts/host/disabled-20260909-043141/result.json`, both passed on VS Code1.136.2 with synthetic OAuth/blocked provider networking.

The [capability matrix](CAPABILITY_PARITY_AUDIT.md) remains a failed full-parity audit. In particular, it records the MCP/private-key destination issue and Qwen/vision gaps despite the passing existing tests. No functional audit fix, installation, publication, commit, push or merge was performed in this directory-only release.
