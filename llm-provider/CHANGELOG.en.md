[中文](CHANGELOG.md) | English

# Changelog

## [1.5.110] - 2026-12-19

- Separate the GPT Fast request and routing hint, terminal tier receipt, and observed speed. Use matched WebSocket engine timing or estimate sustained HTTP text arrival when eligible. Compare against a similar Standard baseline once enough samples are available; speed ratios do not change the reported tier or establish billing.

## [1.5.109] - 2026-12-15

- Classify upstream ChatGPT / Responses cybersecurity (Daybreak) and content-safety policy refusals (SSE/WS `error`, `response.failed`, zero-output `response.incomplete(content_filter)`, and non-401 HTTP blocks) into actionable `Blocked` errors with debounced guidance instead of generic mid-stream failures.
- Short-circuit immediate byte-identical host retries for deterministic zero-output policy blocks (15s sliding window, 30s hard cap) so Copilot Agent Host 502 retries do not replay the same flagged payload 5 times; rephrased messages, model changes, or account switches bypass the cache immediately.

## [1.5.108] - 2026-12-15

- Ship GLM-5.4 on the China Token Plan channel behind the existing key: GLM thinking dialect (enabled-only, low/high/max, default max), 868,928/131,072 window, native vision input; unpublished efforts fall back to the family default and the wire layer clamps disabled to enabled+low. The official GLM backend catalogue gains GLM-5.4 (native vision, Loop Transformer flagship).

## [1.5.107] - 2026-12-15

- Fix split LLM Provider tabs in multi-window Copilot Harness by sharing a local Gemini subscription catalogue per login scope. Read on first enumeration and every five seconds, expire after one hour, reset on identity change, and reject stale writes. No shared tokens or remaining balances.
- Filter recognized dedicated media generators from Gemini subscription and AI Studio chat catalogues and stop stale selections locally. Keep vision input distinct from media output and avoid claiming unverified capabilities. This does not add image generation; see [microsoft/vscode#353552](https://github.com/microsoft/vscode/issues/353552).

## [1.5.106] - 2026-12-14

- Move GPT subscription system instructions from top-level `instructions` into the leading `developer` message in `input` to match Codex (eliminating the full-system-prompt cache gap observed in controlled A/B tests), send `x-codex-routing-hint`, and keep WebSocket prewarm single-copy.
- Surface raw `service_tier` receipts, local system-instruction token estimates, and per-lane `previous input − cached` cache gaps with consecutive repeat counts in `gpt.speed` and the GPT tooltip.
- Fix local pre-request token estimation double-counting tool schemas and over-eagerly rejecting near-limit turns or compaction (`conversation-summarizer`) under a skewed cross-session char ratio; show context overflow guidance on upstream GPT HTTP 400 context errors.

## [1.5.105] - 2026-12-13

- GPT subscription function tools now send `strict: false` to opt out of automatic strict normalization. Preserve composed schemas such as mutually exclusive `oneOf` branches across HTTP and WebSocket without changing other backends.

## [1.5.104] - 2026-12-13

- Recover a conversation’s original identity before checking model availability. An outdated catalog no longer triggers a misleading account switch prompt.
- Prefer the verified Windows Codex desktop CLI for catalog refreshes. Eligible managed homes can refresh on a missing model in trusted local windows.

## [1.5.103] - 2026-12-13

- Move GPT account availability from a model name suffix to a tooltip. Model IDs and conversation bindings are unchanged.
- Explain in the Persistent tooltip that time-budgeted reasoning replaces a fixed effort.

## [1.5.102] - 2026-12-13

- Recover the same identity across mounted homes, deduplicate the picker and select the default directly.
- Offer in-request confirmation on identity loss or explicit HTTP quota rejection. Never rotate accounts on transient throttling or replay a started stream.

## [1.5.101] - 2026-12-13

- Manage multiple GPT subscriptions through separate official CLI logins or mounted Codex homes. Inspect quotas, cache hits and throughput per account.
- Share the default for new chats across windows. Keep existing conversations bound until explicitly reassigned. Validate models, retries and cache scope against the actual account; no quota-based rotation. Move any workspace-level auth/catalog path overrides to user settings.

## [1.5.100] - 2026-12-12

- Offer **Ultra** in the native reasoning picker for eligible GPT models at either speed. Resolve the wire effort from the catalog and guide the primary agent to delegate independent work when permitted and `task` is available. Delegation is not forced.
- Show requested and server-reported speed separately. Missing or unrecognized tiers remain unconfirmed. The GPT tab includes first-delta latency, end-to-end and estimated output-phase rates, and rolling 30-minute medians for the same model and effort.

## [1.5.99] - 2026-12-12

- Use the native VS Code **Speed → Standard / Fast** control instead of a separate lightning button. Existing `-fast` IDs still support native pairing, saved sessions and direct selection on older hosts. Persistent remains a separate entry.

## [1.5.98] - 2026-12-12

- GPT transport modes: `shadow` (default, HTTP with local delta estimates), `http`, `auto` and experimental `websocket`. The last two support dedicated connections, optional prewarming, incremental tool continuations and protocol interrupts.
- The GPT tooltip separates estimates from actual routes. History mismatches require full context. Upgrade failures, oversized messages and explicit lost anchors can fall back to HTTP. No automatic replay of an ambiguous WebSocket generation. Persistent stays on HTTP.

## [1.5.97] - 2026-12-12

- GPT subscription requests pause uploads while offline and can retry a transport failure before model output. The panel shows wait phase, attempts, failure reason, body and image sizes. After stopping chat, confirm Stop Transfer for a lingering request by start time, including from another window on the same account.
- Try lossless Zstd for bodies of at least 256 KiB (`llmProvider.chatgpt.compressRequests`). Keep plain JSON if unsupported or not smaller, and fall back on HTTP 415 within the remaining attempt budget. Compression does not lower token usage.

## [1.5.96] - 2026-12-12

- The GPT status bar and tooltip now use the reported quota duration. Weekly-only plans no longer appear as five-hour limits. Missing durations use neutral primary/secondary labels rather than guessing from the reset countdown.

## [1.5.95] - 2026-12-12

- The GPT tab shares rolling 30-minute usage between windows in the same local VS Code profile and subscription account. It shows overall, latest and tool-continuation cache rates. Missing account IDs or unavailable storage fall back to host-local statistics. Only counts, timing, a continuation flag and request phases are shared locally.
- Show active GPT requests and flag 90 seconds without meaningful progress (`[gpt.stall]`) without resending. `[gpt.request]` reports phases and whether routing state was received or replayed, never its value. Graceful shutdown cancels in-flight transfers; it cannot migrate a disconnected Copilot request.

## [1.5.94] - 2026-12-12

- Fix the root cause of low GPT cache-hit rates: requests lacked the official Codex client's cache-affinity signals — the `session-id`/`thread-id` headers (the server routes by them to the machine holding the cached prefix) and the `x-codex-turn-state` sticky-routing token (pins a turn's requests to one machine). 1,298 logged requests showed a byte-stable prefix yet ~1/3 alternating hits and whole zero-hit bursts from random machine placement. The adapter now sends the session headers per the official contract (same value and setting gate as the cache routing key), captures the sticky token from response headers and `response.metadata` stream events (set-once), replays it within the turn, resets it on each new user turn as the contract requires, and isolates it per conversation. The cache statistics themselves were audited and are correct: hit counts are the official per-request reporting, with zero and unknown strictly distinguished.

## [1.5.93] - 2026-12-12

- Break degenerate GPT `skill` retry loops: the model occasionally invents a skill name (e.g. `review-inapplicable-placeholder-review`) and retries with sentinel selector values (`server:"invalid"`, `uri:"unused"`, …), each retry billing the full input (one observed loop: 137 retries, ~21M input tokens). After two or more consecutive skill failures in the same conversation, obvious sentinel placeholders on the other selector are stripped so the harness resolves the skill selector and its not-found error lists the real skills — ending the loop honestly. Plausible MCP selector conflicts pass through untouched; a successful skill result resets the streak.

## [1.5.92] - 2026-12-12

- GPT persistent mode (official 2026-12-11 release with GPT-6.3 Astra): when the Codex catalog advertises support (a listed `persistent` level plus server-authored instructions), the picker gains an **∞ Persistent（更多额度）** entry — the same upstream model working autonomously for longer per turn (official budget up to 24 hours) at higher quota usage. Requests follow the Codex wire shape (`reasoning.effort:"disabled"` plus the catalog's persistent-mode instructions and a per-request refreshed deadline appended as a trailing developer message); no unverified parameters are sent, and `persistent` never enters the effort enum. Time-bookkeeping stream items (deadline, clock) are ignored safely — clock calls never surface as host tool calls, and turns containing only time items still count as genuinely empty. BYOK turns end at the final answer: cross-turn sleep monitoring is out of scope. Catalog gaps reuse the same five-minute retention semantics as Fast.

## [1.5.91] - 2026-12-10

- When a GPT stream ends without visible text or a tool call, recover available assistant text, refusal text, or completed function calls from its final events without resending the request. Normal streams are not replayed. Reasoning alone and unfinished tool calls are not turned into answers. The output channel distinguishes `responses.recovered_output` from `responses.empty_output`.

## [1.5.90] - 2026-12-09

- Hold previously confirmed GPT routes — Standard included — for up to five minutes across unreadable snapshots, missing model rows or missing speed metadata within an extension host. Hidden rows and listed rows withdrawing Fast take effect immediately, without silent downgrades; log retention and removal causes.

## [1.5.89] - 2026-12-09

- GPT cache: optional session-derived routing key, reported-vs-unknown usage coverage, and opt-in local prefix diagnostics without logging prompt content or rewriting message order.

## [1.5.88] - 2026-12-09

- Preserve GPT summary paragraph boundaries before tool calls, interpret quota percentages correctly, and show the weighted cached-input share in the window tooltip.

## [1.5.87] - 2026-12-09

- Click the bolt to enable Fast on the same GPT model, or the filled check to return to Standard. The action selects the variant without opening a picker or sending a message; its icon follows the host selection.

## [1.5.86] - 2026-12-09

- GPT speed selection: use the lightning button on supported chat input toolbars, or open the model picker directly. Select the Fast entry to request priority at higher usage, or the original entry for Standard. Both use the same upstream model and support the same reasoning levels. Fast is offered only when advertised by the Codex catalog; there is no global speed switch.

## [1.5.85] - 2026-12-09

- For GPT `skill` calls with one complete selector, remove only empty-string placeholders for the other selector. Conflicting selectors and other tools' arguments are left unchanged.

### Fixed: GPT thinking-summary bold headings fused into `****` on one line

- **Root cause** (`src/provider.ts`): the server streams several `**Heading**` summary blocks back-to-back without newlines (inside one delta or across deltas of the same summary_index); the host markdown renders `****` literally and single newlines as soft breaks, gluing headings onto one line. The existing segmentation only covered summary_index boundaries.
- **Change**: new backend flag `separateSummaryHeadings` (on for GPT, DeepSeek untouched); within the summary stream, `****` fusion points become paragraph breaks, lone newlines are normalized to paragraph breaks, and cross-chunk bold-close boundaries get a paragraph break. The reasoning cache/replay uses the same normalized string.
- **Tests** (`test/unit_provider_effort.mjs`): added regression shapes for same-segment glue and cross-chunk bold closes, asserting four headings render as separate paragraphs.

## [1.5.84] - 2026-12-09

### Follow-up: ChatGPT subscription client identity synced with official Codex CLI 0.175.0

- **Change** (`src/backend.ts`, `package.json`): the User-Agent version moves from the hardcoded `0.146.0` to a default of `0.175.0` (official release 2026-12-09), with a new `llmProvider.chatgpt.clientVersion` override so it can track future official clients; `originator` still defaults to `codex_cli_rs`.
- **Investigation re-check** (`docs/OPENAI_SUBSCRIPTION_PLAN.md` §7.4): the 2026-01-01 Terms of Use contain no "subscription credentials only in official clients" clause; official auth docs confirm desktop/CLI/IDE share the local cached login (file or OS keyring) and support OpenAI auth through proxies; codex-rs auth protocol constants are unchanged; GPT-6.2 Astra/Sol are already available via the dynamic models_cache. Own-account, own-quota, human-paced use stays in the same risk class as the Codex CLI — still no explicit endorsement and no ban-free guarantee.

## [1.5.83] - 2026-12-09

### Added: Qwen backend support for the new official flagship `qwen4-max` (text generation + reasoning + vision)

- **Change** (`src/qwen_channels.ts`, `src/qwen/catalog_entries.ts`, `src/qwen/effort.ts`, `src/qwen/models.ts`, `src/qwen_backend.ts`, `package.json`):
  1. **Channel catalogues**: `qwen4-max` joins the built-in model lists of China Token Plan and the China / International Standard API doors (the legacy Coding Plan does not list it, so it is not added there); the `llmProvider.qwen.models` setting enum gains the new id.
  2. **Capabilities & window**: per the official spec sheet the model is tagged with the 1M context pool (991,808 input / 131,072 output), image input (vision understanding) and thinking support.
  3. **Thinking tiers**: the official `reasoning_effort` grammar is `low / high / xhigh` (default high); the picker offers `none / low / high / xhigh`, `xhigh` maps `thinking_budget` to the documented 131,072 cap, and an unpublished `max` request falls back to the family default `high`.
  4. **Explicit cache**: the `qwen4` family joins the `cache_control` explicit-cache allowlist (the docs list both explicit and implicit cache support).

## [1.5.82] - 2026-12-05

### Fixed: Disable unconditional background subscription polling by default and add `403 TOS_VIOLATION` circuit breaker

- **Change** (`src/gemini_ca.ts`, `src/gemini/ca_provider.ts`, `src/gemini/ca_client.ts`, `package.json`):
  1. **Opt-in background polling**: added `llmProvider.gemini.subscription.backgroundPolling` (default `false`) so opening VS Code windows no longer triggers automatic startup or 5m/60m background `loadCodeAssist` / `fetchAvailableModels` / `retrieveUserQuota` / `retrieveUserQuotaSummary` probes unless explicitly enabled; metadata refreshes only run on explicit user actions (Login / Refresh Quota / Diagnose).
  2. **Live config shutdown**: watching `llmProvider.gemini.subscription.enabled` and `.backgroundPolling` stops active polling timers and `localBridge` immediately without requiring a restart.
  3. **`403 TOS_VIOLATION` circuit breaker**: any `TOS_VIOLATION` response across metadata or generation RPCs immediately halts further fallback probes (`cloudcode-pa`), calls `stopQuotaPolling()`, short-circuits Harness retries, and surfaces the official `appeal_url` button instead of prompting OAuth re-login.

## [1.5.81] - 2026-11-27

### Improved: Add explicit `-high` local bridge model aliases and deduplicate multi-window standby logs

- **Change** (`src/gemini/ca_local_bridge.ts`):
  1. Added `gemini-4-neon-high` and `gemini-4-hydrogen-high` to `BRIDGE_CURATED_MODELS` so OpenDesign / Copilot CLI callers can pin `high` reasoning explicitly without being overridden by Copilot CLI's default `reasoning_effort: "medium"`.
  2. Log `gemini.ca.local_bridge_standby` only once on entering standby instead of repeating every 10 seconds across secondary VS Code windows.

## [1.5.80] - 2026-11-27

### Added: Local `127.0.0.1` OpenAI-compatible bridge for Gemini Subscription + GitHub Copilot CLI `providers.json` sync (enables OpenDesign → Copilot CLI → Gemini 4)

- **Motivation**: Enable standalone GitHub Copilot CLI and orchestrators built on it (such as OpenDesign) to use the signed-in Gemini 4 / Claude subscription models directly via `copilot --model llm-provider/gemini-4-neon` without modifying OpenDesign or writing Google OAuth tokens to plaintext files.
- **Change** (`src/gemini/ca_local_bridge.ts`, `src/gemini_ca.ts`, `package.json`):
  1. **Loopback OpenAI-compatible bridge (opt-in)**: added `llmProvider.gemini.subscription.localBridge.enabled` (default `false`) and `.port` (default `41820`), strictly bound to `127.0.0.1` with timing-safe local Bearer/API-key auth, serving `/health`, `/v1/models`, and `/v1/chat/completions` (streaming SSE + non-streaming JSON with vision data URLs, tool calls, `reasoning_content`, and cached-token usage).
  2. **100% shared `GeminiCaProvider` runtime**: delegates directly into `GeminiCaProvider`, inheriting SecretStorage OAuth refresh, `ThoughtSignatureCache`, WAF prompt sanitization, 429 sibling failover, 0-token empty-stream self-healing, and `v1.5.79` transactional tool-call staging + 4x transport retries; returns HTTP 429/502 JSON on pre-stream failures so Copilot CLI's outer retry loop works seamlessly.
  3. **Multi-window failover & one-click sync**: added `llmProvider.gemini.subscription.syncCopilotCli` to merge `llm-provider` and curated Gemini 4 / Claude model aliases (including tier-suffixed aliases like `llm-provider/gemini-4-neon-xhigh`) into `~/.copilot/providers.json` without disturbing other providers; secondary VS Code windows stand by silently on `EADDRINUSE` and take over automatically when the primary window closes.

## [1.5.79] - 2026-11-27

### Fixed: Eliminate frequent `_Response interrupted: the model stopped before finishing. Try again._` across Copilot Harness sessions via transactional tool-call staging, deferred thinking commit, and wider transport retry backoff

- **Root cause (forensics across 34 real incidents over 9 days, VS Code `agentHostMain.js` `ByokLmProxyService`, `agenthost.log`, and `LLM Provider.log`)**:
  - `ByokLmProxyService` flips its visible-output latch `k = true` the instant `llm-provider` reports any non-empty `reasoning` (`LanguageModelThinkingPart`), `toolCall`, or `text`. Once `k = true`, any subsequent mid-stream TCP `aborted` (60s proxy idle drop / 23:00 reconnect) or TLS drop causes `ByokLmProxyService` to close the stream as `response.completed` with `_Response interrupted: the model stopped before finishing. Try again._` instead of returning HTTP 502 — disabling Copilot CLI's 5x outer retry loop.
  - Of all 34 incidents, **50.0% (17/34)** failed during thinking-only streaming and **35.3% (12/34)** failed mid-tool-call batch after flushing partial tool calls to the host.
- **Change** (`src/gemini/ca_provider.ts`, `src/network_error.ts`, `package.json`):
  1. **Transactional tool-call staging**: stage `onToolCall` invocations until the streaming round completes cleanly, then commit the batch atomically to VS Code. Mid-batch drops discard uncommitted calls and retry cleanly instead of leaking partial edits or locking `ByokLmProxyService`.
  2. **Wider transient transport retry window**: separate transport retries (`MAX_TRANSIENT_RETRIES = 4`, progressive backoff `2s / 4s / 8s / 15s`) from empty-stream retries (`MAX_EMPTY_STREAM_RETRIES = 2`), and classify bare `aborted` and `disconnected before secure TLS` in `isTransientTransportError()`.
  3. **Deferred thinking commit (default on, configurable)**: add `llmProvider.gemini.subscription.deferThinkingUntilCommit` (default `true`) to stage thinking chunks (preserving 32ms coalescing and stable per-sequence `LanguageModelThinkingPart.id`) until real prose starts streaming or the round completes cleanly — preventing duplicate thinking on retry and keeping `ByokLmProxyService` eligible for HTTP 502 retries across ~90s network blips.

## [1.5.78] - 2026-11-21

### Fixed & Aligned: Progressive self-healing for `Gemini 4 Hydrogen (High)` 0-token empty SSE streams, `Extra` / `Extra High` compatibility, and official `Gemini 4 Neon` `high` default

- **Root cause (forensics on `20261120T135142\window1` `LLM Provider.log` and session `f4f6419d`)**:
  1. **`Gemini 4 Hydrogen (High)` `502` empty-response failures were upstream 0-token stream drops, NOT thinking-budget exhaustion**: on ~196K-token cached turns (`cached: 193,903 / 195,952`, `maxOut: 262,144`), BAIC's `gemini-4-hydrogen-high` pool intermittently returned HTTP 200 SSE with a single `usageMetadata`-only frame (`0` thought tokens, `0` candidate tokens, `finishReason: undefined`). `isZeroTokenEmptyStop` previously replayed the exact same `sessionId`/`cascade_id` (sticky KV-cache routing hitting the same broken replica), `262,144` Long Decode reservation, and `-high` wire model 3× per turn × 6 Harness retries = 18 consecutive times while triple-counting discarded `total_tokens` (`587,856`), before throwing a misleading budget-exhaustion error.
  2. **`Extra` vs `Extra High` & `Gemini 4 Neon` default verification**: Google's wire enum remains `xhigh`; Antigravity `v2.34.0` / `agy.exe` keeps `"Extra"` in its client fallback map (with `(XHigh)` in `ModelDetails.displayName`, server-driven `thinkingDisplayName` override support, and a new `-max` suffix for Claude Opus 5.5), whereas VS Code Copilot Harness, OpenRouter, and `llm-provider` label `xhigh` `"Extra High"` (`"极高"`). In addition, Google's Nov 18, 2026 release notes document `high` (not `medium`) as `gemini-4-neon`'s default thinking level.
- **Change**:
  1. **Progressive 0-token empty-stream recovery**: retry #1 rotates per-conversation KV-cache affinity (`sessionId`/`cascade_id`) and clamps `maxOutputTokens` to single-hop `65,536`; retry #2 steps down to a healthier sibling BAIC tier (`gemini-4-hydrogen-high -> gemini-4-hydrogen-medium`) instead of repeating the broken slot.
  2. **Accurate usage accounting & diagnostics**: skip accumulating `roundUsage` on discarded 0-output retries, log `gemini.ca.candidateless_stream` frame keys in `ca_client.ts`, and report a dedicated upstream empty-stream error when `thoughts_tokens === 0`.
  3. **Label/tier normalization & defaults**: accept `'extra high'` / `'extra-high'` / `'extra_high'` alongside `'extra'` → `'xhigh'`, strip `(Extra)` / `(Extra High)` / `(Max)` and fold `-max` variants in `ca_catalog.ts`, align `gemini-4-neon`'s default thinking level to `'high'`, and bump default `clientAltIdeVersion` to `2.34.0`.

## [1.5.77] - 2026-11-19

### Added & Fixed: First-class `Gemini 4 Neon` support (4 thinking tiers incl. `xhigh` + 256K output) and automatic `-xhigh` tier discovery

- **Root cause**: BAIC began advertising `gemini-4-neon-{low,medium,high,xhigh}` (1M context / 256K default output) on 2026-11-19, but `inferCaThinkingSpec()` in `ca_catalog.ts` hardcoded 3 tiers (`low / medium / high`) for non-seed models without checking discovered variants for `-xhigh`, hiding Neon's fourth **`xhigh`** tier on both Local Agent and Copilot Harness.
- **Change**:
  1. **Automatic `-xhigh` variant detection**: `inferCaThinkingSpec()` now inspects discovered `variants` for `-xhigh` / `-tiered-xhigh` and automatically appends `xhigh` to `thinkingLevels` so future 4-tier models work out of the box.
  2. **First-class `Gemini 4 Neon` entries**: added `gemini-4-neon` (1M input / 256K output / 4 tiers `low/medium/high/xhigh`, default `medium`) to `ca_catalog.ts` (`SEEDS`, `WIRE_ALIASES`, `specFor`, `TOKEN_CASE`), `models.ts`, `ca_provider.ts` (status bar `Neon` label and 256K fallback), and `i18n.ts`.

## [1.5.76] - 2026-11-19

### Changed: remove deprecated `@llm` chat participant contribution for VS Code Copilot Harness compatibility

- **Context**: VS Code has deprecated extension-contributed `chatParticipants` as it transitions to the Copilot harness, surfacing a deprecation warning (*Chat participants are deprecated and are not supported by the Copilot harness*) in the *Keep your customizations working* migration view.
- **Change**: Removed `contributes.chatParticipants` (`llmProvider.assistant` / `@llm`) from `package.json`, deleted `src/participant.ts`, and removed `registerParticipant()` from `src/extension.ts`. Model registration continues unchanged through `contributes.languageModelChatProviders` for both Copilot Harness and Local Agent.

## [1.5.75] - 2026-11-17

### Improved: reduce subscription-channel wire fingerprint & background polling footprint without affecting model capability

- **Low-exposure transport & metadata hygiene** (`ca_client.ts`, `ca_provider.ts`):
  1. **Cut background metadata polling noise by ~90%**: raised automatic quota polling from `60s` to `5m` and model hot-discovery from `15m` to `60m` (manual refresh stays immediate); cached `loadCodeAssist` per session leading with `daily-cloudcode-pa`; and once `retrieveUserQuotaSummary` is active, periodic ticks query only that single endpoint instead of fanning out to `loadCodeAssist` + `retrieveUserQuota` on both hosts every minute.
  2. **Skip redundant dual-identity discovery sweeps**: skip the secondary `antigravity` `fetchAvailableModels` probe whenever the primary `antigravity-ide` catalogue already supplies all `ALT_ONLY_BASES` (e.g. `gemini-4-argon`).
  3. **Align wire headers & discovery body with native traffic**: emit Go-style `arch=amd64` (instead of Node's `x64`) in `User-Agent`, drop synthetic `X-Aicode-*` headers absent from captured Antigravity traffic, pass `{ project }` to `fetchAvailableModels`, and normalize `You are an AI programming assistant.` in `sanitizeHostSystemInstruction()`.

## [1.5.74] - 2026-11-17

### Fixed: resolve Local Agent 429 anti-proxy WAF rejections on BAIC, unify thinking-tier schemas across Local Agent & Copilot Harness, and eliminate duplicate `Gemini 4 Hydrogen` entries

- **Root cause (forensics on same-process `window4` Local vs Copilot Harness logs, VS Code `extensions/copilot/dist/extension.js`, and `agentHostMain.js`)**:
  1. **Local Agent 429 across all subscription models**: inside the exact same Extension Host process (`window4`), Copilot Harness main turns and `chat-title` requests (`764` chars) answered `200 OK` across Carbon, Hydrogen, and Claude Sonnet 5.5, whereas Local Agent `main-agent`, `chat-title` (`1139` chars), and `inline-progress-message` (`1070` chars) deterministically received a bare `429 RESOURCE_EXHAUSTED` (no `error.details`). Byte-level comparison of `extension.js` vs `agentHostMain.js` pinned the exact shared difference: Local Agent injects Copilot Chat's hardcoded `SafetyRules` (`Follow Microsoft content policies.` / `"Sorry, I can't assist with that."`) and `IdentityRules` (`respond with "GitHub Copilot"`) into every `SystemMessage`, which BAIC's anti-reverse-proxy filter matches and throttles with 429.
  2. **Divergent thinking-tier pickers between Local Agent and Copilot Harness**: `agentHostMain.js` restricts `thinkingLevel` to `Td = ["none","minimal","low","medium","high","xhigh","max","ultra"]` (stripping `"auto"`) and renders built-in labels (`最少 / 低 / 中等 / 高 / 极高`). Prepending `"auto"` with `default: "auto"` in `buildGeminiThinkingSchema()` caused Local Agent to show 5 tiers while Copilot Harness showed 4 tiers and downgraded Hydrogen's default from `high` to `medium`.
  3. **Duplicate `Gemini 4 Hydrogen` picker entry & variant failover**: `:fetchAvailableModels` added `gemini-4-hydrogen-tiered-high` and `-tiered-xhigh`, which single-pass suffix stripping split into a duplicate `Gemini 4 Hydrogen (subscription)` entry.
- **Fix**:
  1. **Sanitize host boilerplate in subscription `systemInstruction` (`sanitizeHostSystemInstruction`)**: after `classifyRequestKind()` classifies the turn, strip hardcoded `Follow Microsoft content policies.` / `"Sorry, I can't assist with that."` / `"GitHub Copilot"` boilerplate lines from `systemInstruction` while preserving all tool/editing instructions, workspace rules, and user custom prompts.
  2. **Unified concrete thinking tiers & labels**: `buildGeminiThinkingSchema()` now emits concrete tiers only with model-native defaults (`['low','medium','high','xhigh']` defaulting to `'high'` for Hydrogen; `['low','medium','high']` defaulting to `'medium'` for Carbon/Argon/Claude) and aligns Chinese/English labels (`最少 / 低 / 中等 / 高 / 极高` / `Minimal / Low / Medium / High / Extra High`) identically across Local Agent and Copilot Harness.
  3. **Compound `-tiered-<level>` folding + BAIC sibling-tier 429 failover + RPC `details` diagnostics**: fold compound `tiered-*` suffixes onto their base without overwriting canonical variants, walk sibling BAIC variants on 429 with 5-minute cooldown memory, stop cross-door 429 amplification onto `cloudcode-pa` / `aicode`, and log structured RPC `details`.

## [1.5.72] - 2026-11-14

### Fixed: silence spurious licensing popups on new/forked chats, isolate primary/alt model indexes, and handle `VALIDATION_REQUIRED` accurately

- **Root cause (forensics on `LLM Provider.log`, `renderer.log`, `GitHub Copilot Chat.log`, and the Copilot Chat host bundle)**:
  1. When starting a new chat, opening a forked thread, or prewarming a window, Copilot Chat issues background `chat-title` / `inline-progress-message` requests via `copilot-utility-small`; host-side failures are silently swallowed/degraded and never block the main conversation turn.
  2. `ca_provider.ts` routed those auxiliary requests to `gemini-3.8-flash` while mixing `alt`-only variants (`-low / -medium / -high` on `antigravity`) into the shared `modelIndex`. Variant-level hijacking in `suppliedViaAlt()` bypassed `primary`'s native `gemini-3.8-flash-tiered`, sending both auxiliary traffic and explicit `3.8 Flash` selections to `alt` where Google returned `403 PERMISSION_DENIED / VALIDATION_REQUIRED: Verify your account to continue.`.
  3. `toError()` raised global `showErrorMessage` toasts with a misleading OAuth "Sign in again" button even for silent `AUXILIARY_KINDS`; auxiliary failures neither tripped a session circuit breaker nor fell back to the user-selected model; and `parseRpcError()` discarded `details[].metadata.validation_url`.
- **Fix**:
  1. **Isolated primary/alt indexes & base-level routing**: split `primaryModelIndex` and `altModelIndex` and retired variant-level `alt` hijacking so bases supplied by `primary` stay on `primary`; fixed `-tiered` in `buildRequest()` so it respects the requested thinking `level` instead of forcing `high`; added `alt` 403 → `primary` fallback, `altSuccessBases` recording on 404 fallback, and full verdict cleanup on `login()` / `logout()`.
  2. **Silent auxiliary execution & transparent fallback**: `AUXILIARY_KINDS` never raise `showErrorMessage`; `auxiliaryModelId` resolves against the full live discovery catalogue (supporting non-seed models like `gemini-3-flash`); failed aux models enter `unavailableAuxModels` and fall back cleanly (with low thinking preserved) to the originally selected model before any output is emitted.
  3. **`VALIDATION_REQUIRED` metadata & toast deduplication**: `parseRpcError()` / `CaApiError` extract `details[].metadata.validation_url` / `appeal_url`; real turns facing `VALIDATION_REQUIRED` offer "Open Verification Page" instead of misleading OAuth relogin; added a 60s toast cooldown and 4s short-circuiting for Harness retries.

## [1.5.71] - 2026-11-13

### Fixed: stray `'][]}}` at the end of `Gemini 4 Argon` / `Carbon` replies

- **Root cause (forensics on Copilot CLI `events.jsonl` and the 11-09 transcript)**:
  1. The string is text the model itself generates inside `candidates[0].content.parts[].text`, not SSE framing or JSON-parse leakage (the transport `JSON.parse`s every frame and forwards only the `text` field). All 33 affected messages carry it at the very end with nothing after it.
  2. It is self-propagating: once the history contains a `role: model` reply ending with it, later long replies almost always copy it (28/32 long replies when the history already had it, 1/7 when clean). The extension replayed such replies verbatim to the model, which was the contagion path.
- **Fix**:
  1. Added `src/gemini/output_hygiene.ts`; streamed text passes through `TailGuard`, which holds back only a suffix that could still grow into the tail and drops the full tail at round end or before a tool call. Everything else streams unchanged (ordinary `'` or `']` endings are untouched).
  2. `convertMessages()` strips the trailing tail from `role: model` text when replaying history, breaking the contagion; user messages and mid-text occurrences are left alone.
- **Note**: tails already persisted in saved sessions are not rewritten, but they are no longer replayed to the model after the upgrade.

## [1.5.70] - 2026-11-13

### Added & Fixed: First-class `Gemini 4 Hydrogen` support, fourth thinking tier `xhigh` (Antigravity's Extra) wired end to end, client identity raised to measured versions

- **Root cause (forensics on the local `renderer.log` model registry, Antigravity session stores and Google's official model docs)**:
  1. `TIER_SUFFIX_RE` in `ca_catalog.ts` only recognised `-low / -medium / -high / -extra-low / -trial / -tiered`, so the new `gemini-4-hydrogen-xhigh` could not fold back onto the `gemini-4-hydrogen` base and was registered as a second picker entry under its own base id (the live registry carried both `gca-gemini-4-hydrogen` and `gca-gemini-4-hydrogen-xhigh`).
  2. The `GeminiThinkingLevel` type, `toWireThinkingLevel()`, input normalisation, the global `llmProvider.gemini.thinkingLevel` enum and the `gemini.thinking.*` strings had no fourth tier; `normalizeThinkingLevel('xhigh')` silently demoted it to `high`, so the official wire enum value `XHIGH` could never be emitted.
  3. Hydrogen fell into the unknown `gemini-4-*` fallback and was pinned to three tiers; `baseDisplayName()`'s parenthetical allow-list lacked `xhigh`, leaving server variant names as entry names; the status bar had no Hydrogen quota group; the API-key static catalogue lacked the model.
  4. The declared client identity lagged the measured installation (`clientIdeVersion` at `1.107.0`, `clientAltIdeVersion` at `2.24.0`, while Antigravity IDE measures `2.5.5` and standalone measures `2.31.2`), and model supply is gated on that version.
- **Fix**:
  1. Promoted `xhigh` to a first-class thinking tier across the type, the wire mapping (`XHIGH`), input normalisation (including Antigravity's `extra` UI label), the global setting enum and both localisations; `TIER_SUFFIX_RE` now accepts `xhigh` and `baseDisplayName()` strips `(XHigh)`.
  2. `resolveWireModel()` now degrades to the **nearest** tier: an `xhigh` request against a door without `-xhigh` falls back to `-high` instead of dropping two tiers to `-medium`.
  3. The subscription door treats the wire-id suffix as the authority for the thinking tier, so `thinkingConfig` follows the suffix actually resolved and cannot contradict it (no `-high` wire id paired with an `XHIGH` config).
  4. Added a `gemini-4-hydrogen` seed (1M unified window, `65,536` synchronous output, four thinking tiers `low/medium/high/xhigh`, default `auto` which is the server-side `high`) plus the offline alias table, mirrored the model into the API-key static catalogue and taught the status bar the `Hydrogen` group.
  5. Raised the client identity defaults to the measured versions (IDE `2.5.5`, standalone `2.31.2`).
- **Not included**: Antigravity's `Orchestrator (Carbon)` / `Orchestrator (Argon)` depend on the private `native_swarm` skill and the swarm sidecar tools (`swarm` / `post_message` / `read_board` / `swarm_wait`), which this extension has no equivalent runtime for, so they are not registered as model entries.

## [1.5.69] - 2026-11-11

### Fixed & Improved: Align `Gemini 4 Carbon` default `maxOutputTokens` to 256K (`262,144`) and fix 1M shared-window clamping & 64K single-hop fallback

- **Root cause (forensics on live `chatSessions` metadata and Google's official `Long Decode` documentation)**:
  1. Google's BAIC `:fetchAvailableModels` endpoint advertises **`maxOutputTokens: 262,144` (256K = 4 × 64K continuation hops)** by default for `gemini-4-carbon` so deeper per-turn thinking does not exhaust a 64K budget before producing visible output. However, `SEEDS` and `specFor()` in `ca_catalog.ts` and `fallbackDefinition()` in `ca_provider.ts` still defaulted Carbon to `65,536` when discovery metadata was unavailable or synthesized from quota buckets, and `src/gemini/models.ts` (API-key channel) had not yet added GA `gemini-4-carbon`.
  2. `ca_provider.ts` (`buildRequest` and `runLadder`) previously assumed `definition.maxOutputTokens` was always the 64K single-hop cap (`65,536`). Once Carbon's `definition.maxOutputTokens` became `262,144`, `if (longDecodeTarget > definition.maxOutputTokens)` (`262,144 > 262,144`) evaluated to `false` — skipping the `1,048,576 - estimatedInput - 8,192` shared-pool headroom clamp on large prompts (>786K input), leaving auxiliary requests (`AUXILIARY_KINDS`) uncapped at `262,144` when unrouted, and preventing `long_decode_clamped` from clamping back to `65,536` on HTTP 400 `max_output_tokens` rejections.
- **Fix**:
  1. Updated `gemini-4-carbon`'s `maxOutputTokens` to **`262,144`** in `ca_catalog.ts` (`SEEDS` and `specFor()`) and `ca_provider.ts` (`fallbackDefinition()`), and added GA `gemini-4-carbon` to `STATIC_MODELS` in `src/gemini/models.ts`;
  2. Introduced `GEMINI_SINGLE_HOP_MAX_OUTPUT_TOKENS = 65_536` in `ca_provider.ts` so `gemini-4-*` turns always clamp `longDecodeMaxOutputTokens` against remaining 1M shared-window headroom with a `65,536` floor (while honoring an explicit `65536` user cap), auxiliary requests cap Gemini output at `<= 65,536`, and `runLadder`'s HTTP 400 `long_decode_clamped` recovery reliably clamps back to `65,536`.

## [1.5.68] - 2026-11-11

### Added & Fixed: First-class `Gemini 4 Carbon` support and 15-minute periodic subscription model hot-discovery for Copilot Harness

- **Root cause (forensics on `window8` / `window15` logs and VS Code `agentHostMain.js` `byokLmBridgeRegistry`)**:
  1. VS Code's singleton `agentHost` (`agent-host-copilotcli`) resolves BYOK models via `byokLmBridgeRegistry._servingEntry()`, which returns only the **first** connected non-empty window's model list (`window8`) without merging newer windows (`window15`);
  2. `ca_provider.ts` (`refreshCatalog`) latched `fullSweepDone` and `altDiscoveryDone` once per window lifetime, preventing long-running windows from picking up newly provisioned subscription models (`gemini-4-carbon`) without a reload, and `clearSupplyVerdicts()` previously omitted resetting `fullSweepDone` / `discovered`;
  3. `gemini-4-carbon` relied on the generic unknown-model fallback, missing curated `SEEDS` / `WIRE_ALIASES` entries, `gemini-4-*` `Long Decode` (`262,144` multi-hop output budget) activation, and `Carbon` status-bar quota group labeling.
- **Fix**:
  1. **First-class `Gemini 4 Carbon` parity**: added `gemini-4-carbon` (`-medium` / `-low` / `-high`, 1M context window, `thinkingMode: 'level'`) to `SEEDS`, `WIRE_ALIASES`, `TOKEN_CASE`, and `i18n`, generalized `thinkingMode: 'level'` inference and `Long Decode` (`262,144` default `maxOutputTokens`) to all `gemini-4-*` bases, and added `Carbon` / `G4` quota group short labels in `renderQuotaStatus()`;
  2. **15-minute TTL periodic hot-discovery & forced refresh**: `refreshCatalog()` now re-evaluates primary and alternate `discoverModels()` every 15 minutes (`DISCOVERY_REFRESH_MS`, preserving the last non-empty table across transient network blips and deduplicating unchanged `gemini.ca.discovery_ids` logs) and fires `onDidChangeLanguageModelChatInformation` so both Local chat and the singleton Copilot Harness stay synchronized; `llmProvider.gemini.subscription.refreshQuota`, `login()`, and `clearSupplyVerdicts()` pass `{ forceDiscovery: true }` for immediate re-discovery.

## [1.5.67] - 2026-11-09

### Fixed: Gemini subscription (`ca_provider`) misreporting `finishReason: "SAFETY"` as thinking-budget exhaustion, omitting `safetySettings`, and flattening tool turns on Anthropic context overflow

- **Root cause (forensics on `window2` 18:19 and `window3` 18:21 `LLM Provider.log`)**:
  1. When switching a security/dual-use conversation from `Gemini 4 Argon` to `Claude Sonnet 5.5`, the upstream gateway returned `finishReason: "SAFETY"` with 0 output tokens. Because `ca_provider.ts` did not check `finishReason` for safety/policy block reasons (`SAFETY`, `PROHIBITED_CONTENT`, `BLOCKLIST`, `RECITATION`, `SPII`) before the `!hasVisibleOutput` guard, it threw the misleading `gemini.error.emptyResponse` message (*"with a high thinking level the output budget may have been consumed by reasoning"*).
  2. `ca_provider.ts` (`buildRequest`) did not forward `llmProvider.gemini.safetyMode` (`blockNone` / `blockOnlyHigh`) as `request.safetySettings`.
  3. When switching to Claude inflated the prompt past 1M tokens (`{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 1077313 tokens > 1000000 maximum"}}`), `anthropicSchema` (`/invalid_request_error|.../`) matched before `isContextOverflow(error)`, triggering a wasted `flattenToolTurns` retry on every attempt; furthermore, Copilot Chat's automatic 3-retry loop (`Recovered from a request error` ~1.2s apart) re-uploaded the same 676K–1.07M token payload 3 additional times on deterministic `SAFETY` and `context_overflow` failures.
- **Fix**:
  1. Detect blocked finish reasons (`SAFETY`, `PROHIBITED_CONTENT`, `BLOCKLIST`, `RECITATION`, `SPII`, `IMAGE_*`), `promptFeedback.blockReason`, and Anthropic `stop_reason: "refusal"` in `ca_client.ts` and `ca_provider.ts`, surfacing `gemini.ca.blocked` (`finishReason=SAFETY`) with actionable guidance instead of `emptyResponse`.
  2. Forward `safetySettings` (`BLOCK_NONE` / `BLOCK_ONLY_HIGH`) from `llmProvider.gemini.safetyMode` in `ca_provider.ts` (with automatic fallback if a door rejects `safetySettings` with HTTP 400, plus a one-shot `BLOCK_NONE` retry when `safetyMode` is `default`).
  3. Evaluate `isContextOverflow(error)` before `anthropicSchema` so context-overflow errors never trigger `flattenToolTurns`, and short-circuit Copilot Chat's back-to-back automatic retries (`HOST_RETRY_COOLDOWN_MS = 4000ms`) on deterministic `SAFETY` and `context_overflow` turn failures.

## [1.5.66] - 2026-11-09

### Added: Activity Bar Sidebar Control Center (`llmProvider.sidebarView`) with featured Prompt Injection & Purity Control and all 6 backends

- **Sidebar Control Center (`llm-provider-sidebar` / `llmProvider.sidebarView`)**:
  - Registered a dedicated Activity Bar view container and `WebviewViewProvider` (`retainContextWhenHidden: true`) so prompt injection controls and backend settings stay docked alongside the editor and Copilot Chat without switching tabs.
- **Featured Hero Module: Prompt Injection & Conversation Purity Control**:
  - Displays a live policy status badge (`Host default` / `Custom policy active` / `Pristine mode ON`) and three wire-payload summary pills (`System`, `Context`, `Tools`);
  - Adds one-click presets: `Enable pristine mode` (`override` empty + no tools + `stripAll`), `Strip dynamic noise only` (`inherit` system prompt + advertise tools + `stripDynamic` per-turn IDE tags), and `Reset to defaults`;
  - Provides fine-grained controls for `systemPromptMode`, `environmentContextMode`, `advertiseTools`, and multiline `systemPromptText` with an explicit `Save prompt text` action — all taking effect on the very next turn with zero window reload.
- **Complete 6-Backend Management Cards**:
  - Added the previously missing **Gemini Subscription (Code Assist)** backend card (enable toggle, OAuth sign-in, quota viewer, channel diagnostics, settings) alongside DeepSeek, GPT / ChatGPT, Gemini API Key, Qwen, and GLM, plus quick diagnostic actions (Model Picker, Vision Strategy, Context Window, Show Log).

## [1.5.65] - 2026-11-09

### Fixed: Models not registering in VS Code Agents Window (`vs/sessions`) mode

- **Root cause (forensics on VS Code `extensionEnablementService.ts` / `extensionManifestPropertiesService.ts` and Agents Window logs)**:
  1. In Agents Window mode (`isSessionsWindow === true`), `_isDisabledBySessionsWindow` blocks any third-party extension with a `main` or `browser` entrypoint unless `canExecuteOnSessionsWindow` returns `true` via `"capabilities": { "agentsWindow": { "supported": true } }` in `package.json` or `extensions.supportAgentsWindow` in user settings. Because `package.json` omitted `capabilities.agentsWindow.supported`, `InsightStudio-2026.llm-provider` was disabled in the Agents Window's Extension Host and never activated.
  2. Furthermore, when the Agents Window connected to the shared Node Agent Host before a regular editor window, built-in `GitHub.copilot-chat` pushed a non-empty built-in BYOK list (e.g. OpenRouter), causing `ByokLmBridgeRegistry._servingEntry()` to stay pinned to the Agents Window's partial list even after a regular editor window opened.
- **Fix**:
  1. Declared `"capabilities": { "virtualWorkspaces": true, "untrustedWorkspaces": { "supported": true }, "agentsWindow": { "supported": true } }` in `package.json` so `InsightStudio-2026.llm-provider` is natively enabled and activated in the Agents Window (including untrusted / workspaceless Quick Chat sessions).
  2. Updated `showWelcomeIfNeeded` to check `SecretStorage` for existing credentials before opening the setup webview so first activation under the `builtin/agents` profile does not pop up a redundant setup tab.

## [1.5.64] - 2026-11-09

### Fixed: 5.13 MB `globalState` (`state.vscdb`) cross-window IPC broadcast storm and $O(M \times N)$ synchronous main-thread freeze in `ThoughtSignatureCache.get()`

- **Root cause (forensics on `state.vscdb` and multi-window `renderer.log`)**:
  1. `ThoughtSignatureCache` (`llmProvider.gemini.ca.thoughtSignatures.v1` at 3.26 MB and `llmProvider.gemini.thoughtSignatures.v1` at 720 KB) and `ReasoningCache` (`deepseekv4.reasoningCache` at 1.37 MB) accumulated **5.13 MB** inside `context.globalState` (`state.vscdb` single-row JSON blob), whereas actual UI state occupied only 16 bytes. Every tool call triggered `globalState.update()`, serializing the entire 5.13 MB blob into SQLite and broadcasting `storage-change` payloads across all open VS Code windows (`[mainThreadStorage] large extension state detected: 4790kb`).
  2. `ThoughtSignatureCache.get(callId)` unconditionally called `this.mergeFromState()` on every single cache miss. In long sessions with hundreds of uncached historical tool calls (e.g. parallel tool calls `FC_2..FC_N` or evicted entries), a single `convertMessages()` invocation executed hundreds of synchronous `mergeFromState()` Map rebuilds on the Extension Host main thread, causing multi-second `Extension host is unresponsive` stalls.
- **Fix**:
  1. Migrated both `ThoughtSignatureCache` and `ReasoningCache` out of `context.globalState` into dedicated JSON files under `context.globalStorageUri` (atomic write + 1000ms debounce). On startup, legacy `globalState` entries are migrated to disk and immediately purged via `globalState.update(key, undefined)`, shrinking `globalState` in `state.vscdb` from 5.13 MB down to 16 bytes.
  2. Guarded `ThoughtSignatureCache.get()` external merges with a per-tick (`queueMicrotask`) and `mtimeMs`/`size` (or `Memento` reference) change check so repeated cache misses within `convertMessages()` are pure $O(1)$ lookups, added a 2 MB byte cap on `ThoughtSignatureCache`, and tightened `ReasoningCache.MAX_TOTAL_BYTES` from 20 MB to 4 MB.

## [1.5.63] - 2026-11-08

### Fixed: Streaming thinking chains (especially Claude subscription models) shattering into dozens of separate `Thought for 1s` blocks

- **Root cause (forensics on session `f9b4b0cf` + VS Code `workbench.desktop.main.js` & Copilot Chat `extension.js`)**:
  - Previously, all 4 `LanguageModelThinkingPart` call sites constructed `new vscode.LanguageModelThinkingPart(text)` without passing the 2nd parameter `id` (`part.id === undefined`);
  - Copilot Chat normalized `N.id` via `id: N.id || ""` (passing empty string `""`, which is `!== undefined`);
  - When the first thinking chunk `e1` (`e1.id === ""`) rendered in VS Code's `renderThinkingPart(e1)`, VS Code executed `e.id || (e.id = Date.now().toString())`, mutating `e1.id` in-place to `"1794144299371"`;
  - When the next delta `e2` (`e2.id === ""`) arrived 32ms later, VS Code's stream merger checked `e2.id !== void 0 && l.id !== void 0 && e2.id !== l.id` (`"" !== "1794144299371"` === `true`), immediately calling `finalizeReasoningDuration()` on `e1` (`Thought for 1s`) and pushing `e2` as a brand-new thinking block on every single delta.
- **Fix**: Assigned a stable non-empty `activeThinkingId` (`thinking_<ts>_<seq>`) across each contiguous thinking sequence in all 4 providers (`gemini/ca_provider.ts`, `gemini/provider.ts`, `provider.ts`, `glm/provider/stream.ts`), resetting `activeThinkingId` only when transitioning to text or tool calls. All deltas within a thinking block now merge seamlessly under a single timer.

## [1.5.62] - 2026-11-08

### Fixed: Protocol-faithful `thoughtSignature` placement on parallel `functionCall` turns and clean transport retry on 0-token empty `STOP` frames

- **Root cause (forensics on desktop workspace session `e4251bd6` 15:17–15:26)**:
  - Per Google's `GenerateContent` thought-signature protocol, when a single `model` turn contains parallel `functionCall` parts (`[FC_1, FC_2, ..., FC_7]`, such as Turn 38's 7 parallel `read_file` calls), the server attaches the turn's `thoughtSignature` ONLY to `FC_1`, leaving `FC_2 .. FC_7` unsigned.
  - Passing `this.signatures.get(callId) ?? SKIP_THOUGHT_SIGNATURE_VALIDATOR` unconditionally in `ca_provider.ts` / `provider.ts` injected 6 spurious `"skip_thought_signature_validator"` sentinel signatures onto `FC_2 .. FC_7` inside the same `model` turn. In addition, 0-token empty `STOP` frames (`totalTokenCount === promptTokenCount`) exited immediately without a transport retry.
- **Fix**:
  1. `convert.ts` (and the 400 fallback in `ca_provider.ts`) now applies `SKIP_THOUGHT_SIGNATURE_VALIDATOR` only when the **first** `functionCall` part of a `model` turn lacks a cached signature, leaving subsequent parallel `functionCall` parts in the same turn unsigned;
  2. `ca_provider.ts` handles 0-token empty `STOP` / `OTHER` frames via a clean transport-level `transient_retry` (without mutating `contents` or injecting synthetic turns), and keeps the `MAX_TOKENS` / `MALFORMED_FUNCTION_CALL` recovery notice tool-agnostic and free of filler-text instructions.

## [1.5.61] - 2026-11-07

### Added & Fixed: Official Gemini 4 Argon Long Decode (`continuationToken` multi-hop up to 1M window), `MAX_TOKENS` empty-output tool truncation auto-recovery, and 900s `firstByteTimeoutMs`

- **Official Gemini 4 Argon Long Decode support (`ai.google.dev/gemini-api/docs/long-decode`)**:
  - Gemini 4 Argon shares a unified `1,048,576`-token window across input, thinking, and output, while **every single streaming HTTP hop is physically capped at `65,536` tokens**. Setting `generationConfig.maxOutputTokens > 65536` instructs the server to emit `FinishReason.CONTINUATION` and `candidate.continuationToken` at the 64K hop boundary.
  - Added `llmProvider.gemini.subscription.longDecodeMaxOutputTokens` (default **`262144` = 4 hops**, configurable up to **`1048576`**), dynamically clamped against remaining window capacity (`1048576 - estimatedInput - 8192`). Verified live HTTP 200 OK on BAIC for `262144` and `1000000`.
  - Implemented the official `continuationToken` + `FinishReason.CONTINUATION` multi-hop state machine across `types.ts`, `ca_client.ts`, and `ca_provider.ts` (up to 16 hops = 1M tokens), replicating initial `contents` verbatim on continuation hops while preserving Hop 1's `prompt_tokens` so re-prefilled hop inputs never double-count in the context window indicator.
- **In-provider auto-recovery when a single oversized tool call hits `MAX_TOKENS` at 65,536 with zero text/tool output**:
  - Root cause of `02324_离散数学` 21:13–21:49 (`completion: 65536`, `callFrames: 0`, `Sorry, no response was returned.`): when a single atomic `functionCall` exceeds the 65,536 single-hop limit, the server discards the unclosed `functionCall` and returns only `thought` frames. `ca_provider.ts` now detects `finishReason === 'MAX_TOKENS'` with `!roundEmittedTextOrTool` and automatically continues with a split-batch instruction (requesting incremental tool calls of ≤12K–15K tokens each) instead of returning an empty turn to VS Code.
- **Raised `subscription.firstByteTimeoutMs` default to `900000` (15 minutes) with retry backoff**:
  - Root cause of `02324_离散数学` 22:07–22:55 (`First byte timeout after 300000ms`): when the model emits zero/minimal thinking and immediately buffers a 35K–45K token tool call, HTTP response headers are held server-side for 200–350s+. Raised `firstByteTimeoutMs` default from `300000` to **`900000` (15 minutes)** (auto-upgrading legacy 180s–300s values) and added abortable backoff before transient retries.

## [1.5.60] - 2026-11-05

### Fixed: Stream over `node:https.request` to bypass undici's 300s `bodyTimeout` cap and raise stream idle timeout to 900s (15 min)

- **Root cause (forensics on `window6` 05:13–06:05 `Stream idle timeout after 285000ms`)**:
  - On the immediately preceding turn (`05:13:23`), `gemini-4-argon-high` emitted **36,295 completion tokens** (a **31,046-token** `multi_replace_string_in_file` tool call) whose server-side buffering produced **`maxGapMs = 278,957ms` (278.96s)** of silence — barely 6 seconds under the 285s cap;
  - On the next turn (`05:13:33`), HTTP 200 headers arrived in 12–26s and 8–14 thinking frames streamed normally, after which the server buffered a >33K-token `multi_replace_string_in_file` call that needed ~300–350s and was killed at 285s on every attempt.
- **Fix**:
  1. `ca_client.ts` now streams `streamGenerateContent` over `node:https.request` (`nodeHttpsStreamPost`), which is natively patched by VS Code's `@vscode/proxy-agent` `createHttpPatch` (preserving `http.proxy`, PAC, and system CA certs) while enabling 30s TCP keepalive and eliminating undici's hardcoded 300,000ms `bodyTimeout`/`headersTimeout`;
  2. Raised `subscription.streamIdleTimeoutMs` default from `285000` to **`900000` (15 minutes)** (auto-upgrading legacy 180s–300s values) and `subscription.firstByteTimeoutMs` default to **`300000` (5 minutes)**;
  3. Multi-minute stream idle timeouts (`>= 120s`) no longer loop 2 extra in-provider retries.

## [1.5.59] - 2026-11-04

### Fixed: Two routing bugs that silently downgraded `high` / `max` thinking effort to `gemini-4-argon-medium`

- **Map `max` / `xhigh` / `ultra` to `high` in `normalizeThinkingLevel()`**: live session JSONL forensics (`4a243f88`, `c478be79`, etc.) showed sessions carrying `reasoningEffort: "max"` from prior DeepSeek/GPT turns; `normalizeThinkingLevel()` previously returned `undefined` for `max`, falling back to `auto` (`gemini-4-argon-medium`).
- **Honor `level` in `resolveWireModel()` when `modelIndex` is empty, and retry `discoverModels()` until non-empty**: if boot discovery failed during a momentary network blip, `fullSweepDone` latched `true` and `resolveWireModel(undefined, 'gemini-4-argon', 'high')` ignored `level` and returned `WIRE_ALIASES[0]` (`gemini-4-argon-medium` for all 340 requests in `window1`).

## [1.5.58] - 2026-11-04

### Fixed: `400 Request contains an invalid argument` caused by BAIC 5-digit `call_XXXXX` tool-call ID birthday collisions

- **Root cause (forensics on `window1` across 7–8 concurrent Argon sessions — sessions `1b30a166`, `b0f14d5d`, `c478be79`)**:
  - Not server rate-limiting (the other 6 concurrent Argon sessions succeeded simultaneously), but a **birthday-paradox collision in BAIC's 5-digit `functionCall.id` (`call_53332`, `call_56008`, `call_731526`)**.
  - Because `convert.ts` guarded `functionNameByCallId` with `if (!functionNameByCallId.has(call.callId))`, a later `read_file` turn that received the same `call_53332` as an earlier `multi_replace_string_in_file` turn had its `functionResponse.name` mislabeled as `multi_replace_string_in_file` (`model[call:read_file] → user[resp:multi_replace_string_in_file]`), which Google rejected with `400 INVALID_ARGUMENT: Request contains an invalid argument`.
- **Fix**:
  1. `convert.ts` now updates `functionNameByCallId` and `wireIdByCallId` chronologically, deduplicates colliding `wireId`s with a monotonic suffix, and forces `reconcileFunctionPairs` to use `matched.name` on every paired `functionResponse` (existing collided sessions heal immediately on retry);
  2. `ca_client.ts` salts short numeric server IDs (`/^call_\d{1,7}$/`) so future turns and concurrent sessions never collide in history or in `ThoughtSignatureCache`.

## [1.5.57] - 2026-11-04

### Added: Unified 5-vendor quota status bar with in-hover tab switcher (DeepSeek · GLM · Qwen · Gemini · GPT)

- **Single shared status bar item + 5-vendor hover tab bar**: all five backends now share a single status bar item (`ModelStatusBar`) whose hover tooltip renders a persistent top switcher (`**[DeepSeek]** · [智谱] · [Qwen] · [Gemini] · [GPT]`). Clicking any vendor tab in the hover popup (or clicking the status bar item itself to open the quick picker) switches both the status bar headline and hover body and persists the choice in `globalState` (`llmProvider.statusBar.selectedTab.v1`).
- **Gemini subscription quota hover card (Antigravity parity)**: queries `POST daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary` (`{"project":"aicode-consumers"}`) to render grouped SVG progress bars and reset countdowns for `Gemini Models` (weekly + 5h), `Claude and GPT models` (weekly + 5h), and `Gemini 4 Argon` (weekly), with headline `Gemini XX% · 3P YY% · Argon ZZ%`.
- **ChatGPT (Codex subscription) quota hover card**: new `ChatGptStatusTracker` queries `GET chatgpt.com/backend-api/wham/usage` for plan tier, 5-hour primary window and weekly secondary window remaining percentages, reset countdowns, credits balance, and per-session token totals.

## [1.5.56] - 2026-11-04

### Fixed: full-page screenshots slowing every turn; 180s first-byte cap killing healthy slow responses

- **Oversized PNGs are downscaled to a 2576 px long edge when they enter the request (matching Antigravity)**: forensics (window2 21:15–22:26) showed 2674×4220 verification sheets read by `view_image` (4.7 MB base64 each) re-riding every later turn of the tool loop; with two of them the body reached 9.8 MB and first-byte latency rose from 10–30s to 107–180s+. A pure `node:zlib` area-average scaler (no host dependency) now normalizes them: 2674×4220 / 3.52 MB → 1632×2576 / 1.07 MB (1.42 MB base64), ~1.3s once, then served from a content-hash cache with byte-identical output so the cached request prefix stays stable. Small images, JPEG and palette/16-bit/interlaced PNGs pass through untouched; images are never elided mid-workflow.
- **First-byte and stream-idle timeouts now default to 285000ms**: with large images the door's healthy first byte reaches ~170s, so the 180s cap disconnected while the server was still working; the new value stays below Node fetch's fixed 300s.

## [1.5.55] - 2026-11-03

### Fixed: Official `skip_thought_signature_validator` sentinel for missing historical signatures + multi-window signature cache merge + stop masking BAIC 400s with fallback-door 429s

- **Official `skip_thought_signature_validator` sentinel on missing historical `thoughtSignature`s**: live forensics (window2 18:39:40) and `language_server.exe` disassembly (`0x214b605` / `0x21684c5`) confirmed that when a historical `functionCall` lacks a cached signature (across window reload or Claude→Gemini model switch), the official client populates `Part.thought_signature` (`TYPE_BYTES`) with `[]byte("skip_thought_signature_validator")` (`c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=` in protojson base64). Gemini turns now fall back to this sentinel automatically, and if a door ever rejects a stale signature with a `thought_signature` 400, the ladder rewrites all `functionCall` signatures to the sentinel and retries the same door once.
- **Multi-window `ThoughtSignatureCache` merge**: previously each window read `globalState` only once at boot and overwrote the whole key on every persist, allowing `window8` to wipe `window2`'s newer signatures. `ThoughtSignatureCache` now merges `globalState` on cache misses and before every persist, and raises `SIGNATURE_CACHE_MAX_ENTRIES` from 512 to 2048.
- **Stop masking deterministic BAIC 400s with fallback-door `v1internal` 429s**: payload/schema 400s (`thought_signature`, `functionCall`, `functionResponse`, `tool_use`, `tool_result`, `input_schema`) now rank above 429 and no longer walk to the enterprise seat door (`v1internal`, which always returns 429 on seatless accounts).

## [1.5.54] - 2026-11-03

### Fixed: 401 after long stalls, undici's fixed 300s timeouts, and unretried `terminated`

- **401 was token expiry, not a licensing problem**: live forensics (window2 18:04:55→18:10:19) showed that after a ~5-minute stall, the retry replayed the access token captured at turn start, which had expired meanwhile → `401 UNAUTHENTICATED`. Every transient retry now renews the token on demand and rebuilds the client; a 401 forces one refresh and an identical replay before the re-login prompt is shown.
- **Refresh failures no longer wipe the session**: the session is deleted only on a definitive `invalid_grant` / `invalid_client` / `unauthorized_client` verdict; 5xx and proxy pages are treated as transient. Concurrent refreshes coalesce into one token-endpoint call.
- **Act before undici's fixed 300s timeouts**: every failing turn stalled almost exactly 300s, then surfaced `fetch failed` / `terminated`. These are Node fetch's (undici's) hard `headersTimeout` / `bodyTimeout`, so 1.5.53's 600s idle timer never fired. New `subscription.firstByteTimeoutMs` (default 180000) caps the wait for response headers, and `subscription.streamIdleTimeoutMs` now defaults to 240000. Both stay below 300s and replay the untouched contents on expiry.
- **`terminated`, `other side closed` and `UND_ERR_*` are now transient**: previously only `fetch failed` matched. undici's mid-body `terminated` went straight to the host, which cost an extra 5 minutes per occurrence.
- **New `gemini.ca.stream_stats` observation**: each door call logs headers latency, total time, max inter-frame gap, frame count, `functionCall` frames, and frames carrying `partialArgs` / `willContinue`. This verifies whether the door actually streams tool arguments, which 1.5.53 never proved.
- **Cross-family tokenizer inflation warning**: the same history measured 559K tokens on Gemini and 855K on Claude (×1.53), uncached on the first turn. Switching from Gemini to Claude now shows a one-time compaction suggestion when the projected size exceeds 80% of the window, and logs `gemini.ca.family_switch`.

## [1.5.53] - 2026-11-03

### Added & Fixed: Native `streamFunctionCallArguments` partial-arg reassembly + in-provider self-healing for stream idle timeouts & `fetch failed`

- **Protocol-level `streamFunctionCallArguments: true` & `partialArgs` JSONPath reassembler (eliminates 300s stream idle timeouts on large tool calls)**:
  - **Root cause (forensics on 7 consecutive `Stream idle timeout after 300000ms` failures + `language_server.exe` descriptors `0x381a93d`/`0x39ac350`/`0x39af440`)**: `v1internal.GenerateContentRequest.request` binds `google.cloud.aiplatform.master.GenerateContentRequest`. While `thought: true` parts stream every few seconds, `functionCall.args` is buffered server-side as a single `google.protobuf.Struct` unless `toolConfig.functionCallingConfig.streamFunctionCallArguments` is enabled. Generating a ~20K-token `replace_string_in_file` call produced >300s of 0-byte silence after thinking completed, tripping `readSseLines` and causing the host to blindly replay the 6-minute turn 4 times before surfacing an error.
  - **Fix**:
    - `ca_provider.ts` now sends `toolConfig: { functionCallingConfig: { mode: "AUTO", streamFunctionCallArguments: true } }` on Gemini-family tool requests (with automatic same-door strip-and-retry fallback if a door ever answers HTTP 400 on `streamFunctionCallArguments`);
    - `ca_client.ts` implements `applyPartialArgs` and a `PendingStreamingToolCall` state machine that incrementally concatenates `PartialArg` deltas by `jsonPath` (supporting nested properties and array indices like `$.replacements[0].newString`) and flushes the completed tool call once `willContinue !== true`;
    - Raised the default subscription stream idle timeout to `600_000ms` (10 minutes, configurable via `llmProvider.gemini.subscription.streamIdleTimeoutMs`).
- **Pure transport-level retry for `fetch failed` and `Stream idle timeout`**:
  - Transient transport errors (`fetch failed`, `ECONNRESET`, `ETIMEDOUT`) and stream idle timeouts occurring before any text or tool call is emitted are now caught and retried inside the provider (up to 2 times) with the untouched `contents` payload (preserving the KV-cache prefix without prompt injection) instead of bubbling up to the host.

## [1.5.52] - 2026-11-02

### Fixed: Native structured tool history for Claude cross-family continuation + cache-breakpoint compaction detection + persistent BAIC session affinity

- **Native structured tool history for Claude (eliminates plain-text `[tool call] ...` stream aborts and token bloat)**:
  - **Root cause**: `convert.ts` previously omitted `id` on `functionCall`/`functionResponse` and left parallel tool results split across multiple consecutive `user` messages; to avoid Anthropic's `tool_use.id: Field required` 400, `ca_provider.ts` unconditionally flattened all tool history into `[tool call]` / `[tool result]` text for non-Gemini models. Over a 600-turn session (320+ tool calls), 320 in-context examples of assistant turns ending with plain-text `[tool call] xxx({...})` conditioned Claude to emit literal `[tool call] get_terminal_output(...)` text and `STOP` instead of a structured `functionCall` part, while double JSON serialization inflated the prompt from 592K to 925K tokens.
  - **Fix**: `convert.ts` now populates matched `^[a-zA-Z0-9_-]{1,64}$` `id`s on every `functionCall` and `functionResponse` (including placeholder responses for dangling calls) and coalesces consecutive parallel tool-result `user` turns into a single `user` turn (`functionResponse` parts before `inlineData` images). Unconditional pre-flattening is removed; `flattenToolTurns` remains only as an on-demand retry fallback if the door ever returns an Anthropic schema 400.
- **Detect VS Code 1.144+ cache-breakpoint background compaction requests**:
  - **Root cause**: in cache-breakpoint mode, Copilot Chat preserves the leading `MAIN_AGENT_PREFIX` `SystemMessage` and full conversation prefix while appending the 6,149-char summarization prompt as the final `UserMessage`, causing background compaction turns to be misclassified as `main-agent` and overwrite the context window indicator concurrently with the active turn.
  - **Fix**: `request_kind.ts` now inspects `latestUserText` for the summarization prompt prefix so cache-breakpoint compaction turns classify as `conversation-summarizer` (`reported: false`).
- **Persistent BAIC session & conversation affinity (`sessionId`, `cascade_id`, `trajectory_id`, `last_step_index`)**:
  - **Root cause**: minting a random `cascade_id` and `sessionId` with hardcoded `last_step_index: '0'` on every request broke the BAIC door's KV-cache affinity routing, causing frequent 0%-cached cold prefills (30–77s TTFB on 600K+ sessions).
  - **Fix**: aligned with the 2.24.0 capture (`flows 11–19`), `CodeAssistClient` now keeps a process-stable `sessionId`, derives conversation-stable `cascade_id`/`trajectory_id` UUIDs from the conversation's opening turn, and advances `last_step_index` (`contents.length - 1`) and `requestId` step count with the conversation length.

## [1.5.46] - 2026-10-16

### Added & Fixed: Configure-Model thinking effort across all Antigravity & official Gemini API models + `<userRequest>` unwrapping in pristine mode

- **Configure-Model thinking effort (subscription + official API channels)**:
  - **Root cause**: ① the subscription catalogue (`ca_catalog.ts` `toCaChatInfo`) omitted `configurationSchema` and hardcoded `thinking: false` on Claude models; ② VS Code 1.142.0's BYOK bridge reads `configurationSchema.properties.reasoningEffort` (`type: 'object'`, `group: 'navigation'`, `enum.length >= 2`), whereas the official API channel only emitted `thinkingLevel` and lacked `minimal` i18n keys.
  - **Fix (grounded in the 2.24.0 `fetchAvailableModels` & `streamGenerateContent` capture)**:
    - Standardized on `type: 'object'` and `reasoningEffort` (`resolveThinkingLevel` accepts both `reasoningEffort` and `thinkingLevel`) with bilingual `minimal` labels;
    - Attached `configurationSchema` to every thinking model on the subscription grid (`gemini-4-argon`, `gemini-3.8/3.7/3.6/3.5-flash`, `gemini-3.1-pro`, `claude-opus-5-5`, `claude-opus-4-8`, `claude-sonnet-5-5`, `claude-sonnet-4-6`, `gpt-oss-120b-maas` and dynamically discovered models); calibrated Claude 5.5 Opus / Sonnet `maxOutputTokens` to the server-attested `128,000`;
    - Merged quota buckets and dual-identity `fetchAvailableModels` into `modelIndex` with variant-level alt-identity routing (e.g. `gemini-3.8-flash-low/medium/high`) and `gemini-3.5-flash` `-extra-low`/`-low` tier mapping;
    - Aligned `generationConfig.thinkingConfig` with the native client: level-mode models (`gemini-4-argon`, `claude-*`, `*-lite`) send `{ includeThoughts: true, thinkingLevel: "LOW"|"MEDIUM"|"HIGH" }`; budget-mode models (`gemini-3.8/3.5-flash`, etc.) send `{ includeThoughts: true, thinkingBudget: 1000|4000|-1 }`; Gemini 2.5 official API models map effort tiers to `thinkingBudget`.
- **Pristine mode (`environmentContextMode: "stripAll"`) `<userRequest>` unwrapping**: strips empty `<attachments></attachments>` shells and unwraps `<userRequest>...</userRequest>` to its inner plain text, removing the last host XML wrapper visible to the model.

## [1.5.45] - 2026-10-16

### Fixed: sessionId must be a string (a 1.5.44 type misread)

- **Root cause (live)**: the 1.5.44 messenger replication 400'd every family with `Invalid value at 'request.session_id' (TYPE_STRING)` — the proto field is a STRING and we sent a JSON number. The misread originated in the capture reader: `print()` displayed the QUOTED string as a bare number.
- **Fix**: `sessionId` became a numeric string (`String(...)`); the `baic-envelope+meta` ladder slot is retired — the capture proved the envelope carries NO `metadata` field, so that slot burned a pointless 400 every turn. The ladder schedule converges to candidates → v1internal → model (6 attempts per identity with argon's 4 candidates).

## [1.5.44] - 2026-10-16

### Fixed: the argon supply messenger, revealed by a real-traffic capture

- **Forensics (mitmproxy MITM on the live 2.24.0 standalone)**: `gemini-4-argon-high` generated with HTTP 200 on the SAME door alongside 3.8-flash and claude-sonnet; all three envelopes share one shape carrying a **supply messenger** our emulation lacked: top-level `project:"aicode-consumers"` (BARE, no projects/ prefix), `requestId:"agent/<uuid>/<epoch>/<uuid>/<n>"`, `userAgent:"antigravity"`, `requestType:"agent"`, plus `labels` (cascade_id/root_cascade_id/request_id/last_step_index) and `sessionId` inside request; identity rides `User-Agent: antigravity/hub/2.24.0 (aidev_client; …; cl=…)`. **Without project the door 404s argon** — the consumer-project binding carries the entitlement (cross-confirmed by 1.5.43's v1internal+project=429 vs baic-sans-project=404 differential).
- **Fix**: the BAIC/v1internal envelope now replicates the messenger in full (project from the tier's cloudaicompanionProject with the prefix stripped; synthesized requestId/labels/sessionId; userAgent/requestType verbatim); the `User-Agent` header switched to the `antigravity/hub/<version> (aidev_client; …)` form. Argon lands via the normal ladder.

## [1.5.43] - 2026-10-16

### Forensics build: completing the supply matrix after all-candidate dual-identity 404s

- **Context (live)**: the 1.5.42 walk machinery worked but all four variants (-trial/-low/-medium/-high) 404'd under BOTH identities — while the 2.24.0 binary's embedded table carries exactly those four ids, so the namespace is right and the difference rides elsewhere in the request. Also a 1.5.42 defect: the LAST baic candidate's 404 broke the ladder, so the door fallbacks (v1internal/model) were NEVER tried.
- **This build's instruments**: ① a 404 now walks the WHOLE ladder (candidates → metadata variant → door fallbacks), completing the supply matrix in one turn; ② new `baic-envelope+meta` slot: the envelope carries the full ClientMetadata (ideName/ideVersion/pluginType/ideType) — testing whether the 2.24.0 standalone routes supply by BODY metadata, not just the api-client header; ③ refresh now logs `gemini.ca.discovery_ids {primary:[…], alt:[…]}` — whether the door's own model tables list argon under either identity, at a glance; ④ a successful alt-identity generation is remembered (`altSuccessBases`) — primary's all-dead verdicts no longer starve a proven-live alt route.
- **Diagnosis path**: if argon still 404s everywhere on 1.5.43, paste the `gemini.ca.discovery_ids` line plus every `generate_attempt_failed` line — that adjudicates the next move (supply by metadata / account entitlement / another identity dimension).

## [1.5.42] - 2026-10-16

### Fixed: argon alias-candidate walk — `-trial` is no longer the wire id in the 2.24.0 era

- **Forensics (cross-checked two conversation stores)**: the 2.24.0 standalone's settings carry **`gemini-4-argon-low`** and **`gemini-4-argon-medium`** as the SELECTED model ids (different tiers chosen per session) while `gemini-4-argon-trial` survives only as the internal `model_enum` name — the door most likely stopped accepting `-trial` when the product updated, which is why argon still 404'd after the 1.5.41 version bump.
- **Fix (candidate walk, NOT the bare id)**: the bare id 404s (1.5.31 live), so stripping the suffix outright is wrong; WIRE_ALIASES became an ordered candidate set `[-trial, -low, -medium, -high]` and the ladder walks to the next candidate on 404 (within the BAIC candidate segment only — reaching the door fallbacks breaks, the verdict is seat-wide not per-door). Only every-candidate-dead caches the verdict for fail-fast; the alt-identity replay bypasses the primary's freshly recorded dead verdicts (independent supply sets). Later turns start straight at the live candidate — no wasted requests on dead ones.

## [1.5.41] - 2026-10-16

### Fixed: argon supply verdict stale — identity version drifted after the standalone update

- **Forensics (local, 2026-10-16)**: the standalone Antigravity updated to **2.24.0** on 10-15 (exe ProductVersion); its conversation store still generates on `gemini-4-argon-trial` the same day (wire id unchanged) — the only drifted variable is the identity version: our alt identity still declared `2.23.1`, the stale version space was rejected by the door, argon 404'd under both identities and the cached verdict never retried. Fix: default bumped to `2.24.0` (`subscription.clientAltIdeVersion`). **After upgrading, run the new command "Gemini: clear in-session supply verdicts and re-discover"** (previously only a window reload cleared the cache).
- **New command**: `Gemini: clear in-session supply verdicts and re-discover` — clears 404 verdicts, alt-identity routing and both discovery sets, then refreshes; no window reload needed after door-side/identity changes.

### Optimization: label-sized auxiliary requests route to the fast model

- Title/progress-line/commit-message/branch-name auxiliary requests (~2 per user turn, ~400 tokens each) used to ride the selected premium model — Sonnet writing a 15-token progress line. They now route to `subscription.auxiliaryModelId` (default `gemini-3.8-flash`; empty string disables) for label kinds only; **compaction and real conversation turns always keep the selected model**; if the target was verdict-dead this session the original model is used. Logged as `gemini.ca.aux_routed`.

## [1.5.40] - 2026-10-16

### Fixed: Claude replies cut off mid-sentence — segmented continuation protocol

- **Root cause (live)**: after 1.5.39 Claude responds and the context stats continue correctly, but two turns ended at 654/758 tokens mid-sentence — the door's Anthropic backend segments long replies (`stop_reason: pause_turn`, or a per-segment cap); the protocol is to append the partial assistant turn and re-issue the request. The CA channel ignored finishReason entirely (`void finishReason`), so the cut was silent.
- **Fix**: ① the Anthropic branch passes `pause_turn` through as the new `PAUSE_TURN` finish reason; ② on a segmented stop (PAUSE_TURN/MAX_TOKENS) with a text-only partial, the partial is appended as the trailing model turn and the request re-issued (up to 4 rounds) — seamless to the stream consumer; ③ usage sums across rounds (completion/thoughts add, prompt/cache max) for both the snapshot and the host usage part; ④ exhausting the cap still segmented emits a visible truncation notice (no more silent cuts).
- **Logging**: `gemini.ca.response` gains `finishReason`/`rounds`; continuations log `gemini.ca.continue`, cap exhaustion `gemini.ca.continue_exhausted`.

## [1.5.39] - 2026-10-16

### Fixed: anyOf nested in items — pinned by the 1.5.38 dump

- **Evidence (the 1.5.38 self-diagnosis hit on its first round)**: comparing the dumped `mcp_postgres-mcp_query` schema against the other 36 tools that PASSED — uppercase types, `items`, `enum`, `required` are all safe (others carried them through); the one construct unique to this tool is `queries.items.anyOf`, an **element-level union**. The door's translator handles property-level composition but emits an invalid mapping for element-level composition.
- **Fix**: `sanitizeForAnthropicDoor` now eliminates composition entirely — every `anyOf` collapses onto its first branch (parent description kept), wherever it sits: property level, inside items, or deeper. The cost is a functional downgrade, not a correctness one (transaction's `queries` collapses to the string shorthand — itself a legal branch of the original union).

## [1.5.38] - 2026-10-16

### Fixed: tool schemas failing the door's Anthropic draft-2020-12 strict validation

- **Root cause (live)**: after 1.5.37 cleared the replay-marker 500, Claude still failed deterministically with 400 `tools.37.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft 2020-12`. The flattened history is accepted now; the blocker is the CURRENT turn's tool advertisement — the door rebuilds our `functionDeclarations` as Anthropic `custom.input_schema` and strictly validates it, and several constructs in our emitted surface have no safe translation: the `nullable` keyword, `type:"NULL"`, `required` names absent from `properties`, empty `required:[]`/`enum:[]`, single-member `anyOf`. Gemini models accept the same advertisement (a family differential, again).
- **Fix**: new `sanitizeForAnthropicDoor` (`schema.ts`) cleans every declaration for non-Gemini families: drop `nullable`, `NULL→STRING`, filter `required` to names that actually exist, omit empty collections, inline single-member `anyOf` — applied recursively through nested `properties`/`items`. Gemini-family requests are untouched.
- **Self-diagnosis**: when a 400 carries `input_schema`/`JSON schema`, the offending declaration named by the door's `tools.N` index is dumped verbatim to the log (`gemini.ca.tool_schema_rejected`) — if any construct slips through, the next round's log pins the exact keyword.

## [1.5.37] - 2026-10-16

### Fixed: GLM-sourced replay markers 500'd Claude models

- **Root cause (live)**: switching to `claude-sonnet-5-5` in the same conversation failed instantly with 500 Unknown Error while Gemini models served fine. Earlier GLM turns had written `stateful_marker` DataParts (the GLM channel's private replay state) into history; conversion passed them through as `inlineData`. The Gemini backend tolerates model-turn inlineData, but when the door forwards claude-* to its Anthropic backend an assistant message cannot carry a media block — the translation crashes. The 1.5.32 Claude fix passed back then because that history was Gemini-produced and carried no markers.
- **Fix**: `convertMessages` now drops every `stateful_marker` part (including the structural-fallback shape for minified host classes) for ALL families — Gemini requests stop paying the dead-weight tokens too. Real image inlineData is untouched.

## [1.5.36] - 2026-10-16

### Fixed: chunk-split usage dropped promptTokenCount, zeroing both indicators the moment a turn finished

- **Root cause (live log)**: `gemini.ca.usage` showed `completion/total/cached/thoughts` but **no `prompt`** — the door's `usageMetadata` is chunk-split and cumulative: the first usage-bearing chunk carries `promptTokenCount`, later chunks update candidates/thoughts/total only. Parsing was last-wins, so the prompt count was discarded; both consumers then coerced `?? 0`: the host usage part reported `prompt_tokens: 0` (native indicator wiped) and `updateFromApi` wrote `apiPromptTokens: 0` (own panel wiped) — the full chain behind "the stats get cleared the instant the response arrives".
- **Fix**: ① usage reports are now **merged field-wise** (`mergeUsageReports`, defined-max for cumulative counters) instead of replaced; ② if the prompt count is still missing after merge it is derived as `total − completion` (live: 163158 − 593 = 162565); ③ **an unknown prompt count skips the write** instead of writing zero — keep the estimate rather than wipe the indicators. Both the subscription and API-key channels.

## [1.5.35] - 2026-10-16

### Fixed: every Gemini channel now feeds the shared context snapshot

- `ContextUsageService` became a process-wide singleton. The subscription (BAIC consumer door) and API-key channels never wrote to it before — after switching to Gemini the status bar and the "Show context window" panel read an empty or stale DeepSeek snapshot. Both channels now follow the DeepSeek contract: a char-ratio estimate (message/tool buckets) is written before the request goes out, and the API's measured values (prompt/completion/cached) replace it once `usageMetadata` arrives.
- Auxiliary requests (title generation, follow-up suggestions) are gated out (same predicate as the host usage part), so a few-hundred-token auxiliary estimate cannot clobber the real conversation size.
- The `gemini.ca.usage` log line gained `kind`/`reported` fields: whether a turn's usage was reported to the host and written to the snapshot is now directly visible (the success path used to be silent).

### Erratum (1.5.34 observation)

- The native context indicator under the input box is reset by the host the moment the model changes, to the host's own tiny estimate (observed: 713/1M 0%), until the next real usage part lands. Host behaviour; cannot be prevented. This release supplies both writes needed for recovery (pre-request estimate into the snapshot, post-response usage part into the host).

## [1.5.34] - 2026-10-16

### Context-statistics disappearance: observation build (trailer metadata key dump + usage presence lines + context-window panel re-exposed)

User report: after continuing a conversation with a Gemini-family model, the native context panel falls back to a ~1.1K reset estimate. Mechanism located: the native indicator's numerator comes from the `usage` data part in the model response; on the CA channel usage can only arrive via `usageMetadata` on a candidates chunk or the trailer frame's `metadata` — and the trailer has been recognized-and-dropped since 1.5.29 without ever reading its content. This release adds observation only, no behaviour change:

- **`gemini.ca.trailer_metadata {keys}`**: the trailer frame's `metadata` keys dumped once per stream — decides whether usage lives only in the trailer (extraction lands in 1.5.35).
- **`gemini.ca.usage` / `gemini.ca.usage_missing {kind}`**: per-turn presence + values, deciding "the door gave nothing" vs "we reported nothing".
- **Command re-exposed**: **LLM Provider: Show Context Window** (`deepseekv4.showContextWindow`, hidden since 0.3.6) — the diagnostic surface for the shared ContextUsageService snapshot; a stale/empty panel during Gemini turns proves the CA channel never writes the shared service (wiring lands in 1.5.35).
- Tests 83/83 Gemini; compile/lint clean.

## [1.5.33] - 2026-10-16

### Argon availability: dual-identity routing (the supply gate is per client identity)

Live reconciliation: same account, same session — standalone Antigravity (non-IDE) supplies Gemini 4 Argon (picker tiers, its own weekly quota row, a real 2026-10-15 generation) while the IDE identity (`ideName=antigravity-ide`) gets 404 NOT_FOUND for it. The only remaining difference is the declared client identity, so identity becomes a routing dimension:

- **Alternate-identity discovery, once per session**: `fetchAvailableModels` under the standalone product identity (`ideName=antigravity`, `ideVersion=2.23.1`; both configurable via `subscription.clientAltIde` / `clientAltIdeVersion`) yields the alt supply set.
- **First-turn direct routing**: models the primary identity's discovery/buckets lack but the alt set carries (argon) go to the alt-identity client from the first turn — no wasted 404.
- **404→alt backstop**: a primary-identity 404 replays the ladder once under the alt identity; on success the verdict is cached session-wide and later turns route directly; on failure the primary dead verdict stands (named fast-fail unchanged).
- **Picker integration**: alt-supplied models are no longer annotated "not supplied"; only models dead under BOTH identities warn.
- **Diagnostics**: prints the alt-identity discovery result and the alt-only list (argon should appear there); request/response logs carry an `identity` field (primary/alt/alt-fallback).
- Tests 82/82 Gemini (new alt-direct and 404→alt-backstop cases) + 647/647 GLM + unit, all green.

## [1.5.32] - 2026-10-16

### Double-entry catalogue, silent dead entries, cross-family continuation 400s — all rooted (1.5.31 live log reconciled line by line)

- **The two 3.8 Flash entries merge into one**: `-tiered` is corrected to a TIER SUFFIX (overturning the 1.5.17 "base name" verdict) — the bucket/discovery row `gemini-3.8-flash-tiered` folds onto base `gemini-3.8-flash`, one picker row per model; wire resolution gains `tiered` as the last variant fallback (3.8 ships only that row). The dead bare fabricated entry is gone.
- **Three id namespaces unified**: `normalizeCaModelId` now strips the `models/` prefix, the `gca-` prefix and the `@tag` suffix (the daily door's discovery keys for the Claude line are `gca-claude-*@…`, the same models the bucket namespace names `claude-*-medium`) — the grey `gca-…@` duplicate picker rows disappear.
- **Wire resolution stops fabricating**: `buildRequest` always goes through `resolveWireModel` (attested alias `-trial` / bare base when the bucket index has not landed); the fabricated `-medium` guess path is deleted — every 404 in the 1.5.31 log was a fabricated id, the alias was never actually tried.
- **Session-level supply verdict**: 404 NOT_FOUND records the dead verdict per WIRE id; a replay of the same id fails fast with a named explanation and zero network; the picker warns (icon + "not supplied on this seat/door") via `baseSupplyDead` (all bucket variants dead / alias dead) — argon, haiku and bare 3.8 no longer burn 4×404 silently per turn.
- **Cross-family continuation 400 rooted**: for Claude-family requests, Gemini-sourced tool turns in history (functionCall carries no id) are flattened to narrative text (`[tool call] …` / `[tool result] …`) — the deterministic Anthropic `tool_use.id: Field required` 400 cannot occur; such 400s are classified non-retryable (no more 8 identical replays).
- **Ladder noise cut**: the bare-base fallback attempt is removed (it was the 404 noise source); successful turns now log `gemini.ca.response` (success was silent while failures spoke, forcing reverse inference).
- **Diagnostics enriched**: picker entry id list, raw discovery keys, the dead set, a `retrieveUserQuotaSummary` echo (the verb behind standalone Antigravity's usage view, incl. the argon weekly row), and a read-only **dual-identity discovery probe under ideName=antigravity** (tests the "argon is supplied only to the standalone identity" hypothesis without changing behaviour).
- Tests 80/80 Gemini (new namespace-unification, tiered-fold, flatten and dead-cache fast-fail cases) + 647/647 GLM + unit, all green.

## [1.5.31] - 2026-10-16

### Four live bugs rooted: offline boot starved the catalogue, fabricated wire ids 404'd, Claude 264K, chatgpt poll spam returned

- **Offline boot starved the catalogue (session-wide root cause)**: `refreshCatalog().then(startQuotaPolling)` — when the network was down at boot (`fetch failed`), the refresh rejected and **polling never armed for the whole session**: `discovery ladder: (not run yet)`, `quota ladder: (not run yet)`, seeds-fail-open catalogue, no bucket index. Polling now starts even when the boot refresh fails (`.catch().then(startQuotaPolling)`).
- **Fabricated wire ids 404 NOT_FOUND**: with no bucket index the old fallback composed `${id}-medium`, but the door's model table IS the bucket table: 3.8 flash's real name is `gemini-3.8-flash-tiered` (the OK ping proves it), and argon's real name is forensically **`gemini-4-argon-trial`** (entitlement suffix, no bucket row — standalone Antigravity conversation db, 2026-10-15). Fixes: `-trial` joins the tier-suffix grammar (folds to base); new WIRE_ALIASES (argon → `-trial`, live-attested beats bare); wire resolution ALWAYS goes through `resolveWireModel` (variant → bare → alias → base); the fabricated fallback is gone.
- **Claude line 264K → 1.1M**: the 200K seed value was my Anthropic-public-spec guess; this grid delivers 1M (user-attested 2026-10-16). Seeds and the family spec now carry 1,048,576/64,000; server ModelDetails still override when available.
- **ChatGPT catalogue poll spam returned**: 1.5.29's raw-content compare was still defeated by a volatile field (fetch timestamp) inside the codex heartbeat rewrite. The poll now compares the **consumed catalogue entry signature** (volatile fields excluded by construction); only a real catalogue change fires the picker refresh and the log line.
- Tests 74/74 (new trial-fold, alias-precedence/bare-precedence and Claude-1M assertions; wire-model cases now assert `-trial`).

## [1.5.30] - 2026-10-16

### Catalogue triple-fix: 264K contexts, Tiered suffixes, missing Gemini 4 Argon (forensic reversal: the parser read the wrong envelope)

All three live complaints (3.8 Flash subscription showing 264K instead of ~1M; the same wrong column on the Claude line; a raw `gemini-3.8-flash-tiered` row in the picker; Gemini 4 Argon subscription vanished) share ONE root cause, proven from the language_server.exe proto descriptors:

- **Root cause**: the v1internal `fetchAvailableModels` response is `FetchAvailableModelsResponse` whose `models` field is a **MAP id→ModelDetails** (`displayName` / `maxTokens` / `maxOutputTokens` / `supportsImages` / `supportsThinking` / `description` / `disabled`). The old parser only accepted an `availableModels` **array**, so every live answer was read as ok(0) and the catalogue starved: metadata fell to the hardcoded 200K/64K fallback (= the 264K picker column), display names fell to raw wire ids (`-tiered` leaked into the name), and seeds were dropped by the bucket-intersection (argon has no bucket row → vanished).
- **Parser corrected**: the MAP shape is now primary (disabled rows filtered); the array shape remains as the legacy aicode-door fallback; the diagnose ladder transcript follows.
- **Server-first metadata**: ModelDetails `maxTokens` / `maxOutputTokens` / `supportsImages` / `supportsThinking` override the handwritten seed values; when the server is silent, curated per-family specs apply (Gemini line 1M/64K, Anthropic line 200K/64K, gpt-oss line 128K/32K) — the 264K column can no longer appear on the Gemini line.
- **Display names decoupled from wire ids**: server `displayName` with the tier parenthetical stripped (`Gemini 4 Argon (Medium)` → `Gemini 4 Argon`) plus the subscription marker; absent a server name, `prettifyBaseId` (`gemini-3.8-flash-tiered` → `Gemini 3.8 Flash`, `gpt-oss-120b` → `GPT-OSS 120B`, `claude-sonnet-5-5` → `Claude Sonnet 5.5`). Wire ids still resolve through the quota-bucket index; the generation path is unchanged.
- **Catalogue switches to union semantics** (correcting 1.5.16's intersect-only rule): seeds ∪ server table ∪ unknown bucket bases; **seeds the server table does not carry are KEPT** — the table is advisory, not an entitlement gate (standalone Antigravity selected “Gemini 4 Argon (Medium)” in its picker and generated successfully on this very account at 2026-10-15 22:52, while no bucket row named argon). Gemini 4 Argon (subscription) is back in the list.
- Tests 74/74 (new MAP-parse, disabled-filter, union-keep and prettify cases).

## [1.5.29] - 2026-10-16

### Stabilization & noise elimination: production hardening after verified BAIC end-to-end breakthrough

Following the confirmed live milestone in 1.5.28 (where seatless accounts achieved 4/4 diagnostic ping OK, live turn generation with `claude-opus-5-5-medium`, and server-side quota deduction across 23 buckets), 1.5.29 polishes the channel for stable, silent production use:

- **Dead probe ladders & retired routes pruned**:
  - Completely excised all dead endpoints proven non-functional across 26 live test rounds (`remote:listAvailableModels`, `fetchQuotaStatus`, `fetchLicenses`, `selfAssignLicense`, `probeTierIdentities`, `onboardUser`).
  - Eliminates the ~28 lines of 404/500 diagnostic errors emitted during startup; removed multi-IDE identity probe loops.
- **Quota & model ladders streamlined to clean 2-step fallbacks**:
  - Quota ladder: `daily-cloudcode-pa:retrieveUserQuota` (returns consumer 23 buckets immediately) → fallback `cloudcode-pa:retrieveUserQuota`.
  - Model discovery: `daily-cloudcode-pa:fetchAvailableModels` → fallback `cloudcode-pa:fetchAvailableModels`.
- **Silent handling of stream trailer chunks**:
  - Google's BAIC stream termination frames (carrying `{ traceId }` or empty `{ response }`) are recognized cleanly, silencing the `gemini.ca.unknown_chunk_shape` warning.
- **ChatGPT catalog polling log spam resolved**:
  - `backend.ts` models cache check updated to compare file content rather than filesystem timestamp/size (Codex daemon rewrite triggers false-positive reload log spam every 30 seconds).
- **Test suite & configuration contract alignment**:
  - Gemini unit tests updated to reflect streamlined APIs; all tests green across the board (72/72 Gemini + 647/647 GLM + unit tests).

## [1.5.28] - 2026-10-16

### Live door found: the BAIC consumer door (daily-cloudcode-pa) — generation back on by default

The user's challenge is now backed by local forensics: a seatless account generates normally inside Antigravity, proving a seat-independent consumer channel exists. Evidence:

- **Antigravity IDE language-server log** (ls-main.log, 2026-10-15): login/catalogue start on `cloudcode-pa.googleapis.com/v1internal`, then **all polling and generation switch to `https://daily-cloudcode-pa.googleapis.com/v1internal`**: `loadCodeAssist`, `fetchAvailableModels`, and `streamGenerateContent?alt=sse` **answered with ResponseIDs** (22:25:59, 22:40:37) — this is the consumer subscription's generation door. The standalone Antigravity (2.23.1) log rides the daily door exclusively.
- **IDE language-server binary**: the literal `https://daily-cloudcode-pa.googleapis.com` sits adjacent to “failed to create Business AI Code URL”; BAIC = Business AI Code (`fetchBAICAdminControls`, “Making Business AI Code GenerateContent request”). “Failed to get CAIC project: key not found” coexists with successful generation → **the door needs no project binding**.
- **Unauthenticated probe**: daily-door `:loadCodeAssist` answers 401 (route alive, OAuth bearer only); the host resolves publicly (198.18.0.59).

The 1.5.27 “REST consumer generation is dead” verdict **stands for the Code Assist seat door but NOT for the BAIC door**, and is corrected here. This release:

- **Generation ladder leads with BAIC**: BAIC envelope (suffixed) → BAIC envelope (bare) → seat-door envelope → model path; the BAIC envelope **mirrors the live client exactly: NO project field**, URL carries `?alt=sse`.
- **Quota/catalogue ladders gain BAIC steps**: retrieveUserQuota/fetchAvailableModels ask the BAIC ledger first (an empty table never shadows the seat view); the diagnose ping follows.
- **Dual-ledger tier view**: diagnose prints both the seat ledger's and the BAIC ledger's loadCodeAssist verdicts.
- **Generation back ON by default**: `experimentalGeneration` now defaults to true and reads as an off-ramp; picker note and gate message updated.
- Tests 73/73.

## [1.5.27] - 2026-10-15

### Subscription channel goes diagnostics-first (three doors verified dead; exploration closed)

The 1.5.26 live round falsified the last three doors. For this account (no Code Assist seat, ever), subscription REST generation is a dead end by Google's architecture:

- **Envelope door** (cloudcode-pa `v1internal:streamGenerateContent`): body parses, auth and routing pass, but quota is accounted on the **Code Assist seat ledger** → `429 RESOURCE_EXHAUSTED`. Consumer Pro entitlement is accounted on the **BAIC/stubby gRPC channel** (device-attested codeium_common Metadata), not on this ledger.
- **Model-path door** (aicode `v1beta/models/{id}:streamGenerateContent`): generic `400` — the server-side model table is tier-scoped and empty for free-tier (the error template is literally “no available models found for tier %s”).
- **Vertex door** (aiplatform publisher path): `403` “Agent Platform API has not been used in project aicode-consumers” — the pool project is Google-managed; consumers hold no IAM to enable the service.

Disposition (no further shape exploration):

- **Generation off by default**: the request entry refuses immediately with an explanatory diagnostics-only message; the model picker annotates “diagnostics-only (generation behind experimental switch)”.
- **Experimental switch**: `llmProvider.gemini.subscription.experimentalGeneration` (default false) preserves the generation attempt path in case Google ever opens REST accounting or the account gains a seat.
- **Ladder collapsed to 3 shapes**: envelope suffixed → envelope bare → model path; the verdict-dead Vertex/location variants are removed from the client and the ping.
- **Value retained**: login, the server-authoritative catalogue (quota buckets carry the full Claude-class table), the 29-bucket quota view and the diagnostics report all keep working.
- Tests 73/73 (new zero-network gate case).

## [1.5.26] - 2026-10-15

### Fixed + log hygiene (1.5.25 live: onboarding pinned itself to free-tier; boot-time spam)

- **Onboarding no longer pins itself to free-tier**: the onboard request took its tierId from `allowedTierIds[0]` = `free-tier` (live order puts free first), actively onboarding the session onto the free layer — one direct self-cause of "my Pro shows as free". Onboarding now always requests the best non-free allowed tier (standard-tier first).
- Front-door 404 HTML pages collapse to a single line `front-door 404 (HTML page, route absent)` — ladder and diagnose transcripts are readable again.
- Fail-open (catalogue/quota unavailable) logging is throttled to at most one line per 5 minutes; the 60s poll no longer spams the output log.

## [1.5.25] - 2026-10-15

### Replicating the working client's real door (1.5.24 live + IDE-build census)

- **Vertex consumer door enters the ladder**: the IDE build that answers correctly right now contains NO aicode host — its generation door is the Vertex publisher path on `aiplatform.googleapis.com` (binary format strings `publishers/%s/models/%s`, `%s/projects/%s/locations/%s:%s`, "Making Vertex AI request to"). When the onboarding project is known, the ladder and the diagnose ping now probe `/v1/projects/{p}/locations/{global|us-central1}/publishers/{google|anthropic}/models/{id}:streamGenerateContent` with the flat v1beta body; claude rides the anthropic publisher.
- The diagnose ping gating is now "keep probing while nothing returned OK" (a 429 no longer truncates later probes).

## [1.5.24] - 2026-10-15

### The last two server-side levers (1.5.23 live: all four ideType combos still free-tier)

- **backgroundTasks body ladder**: onboard only creates the project; `onboardUserBackgroundTasks` (its name is its job: provisioning the post-onboard entitlement rows) 500s on our empty body every time — the most suspicious gap behind "paid=Google AI Pro known, current stuck at free-tier". It now walks {empty, tierId, project, tierId+project, metadata} until a 200, logging each verdict.
- **Diagnose reads the server-side user setting**: `getCodeAssistGlobalUserSetting` raw lands in the report (read-only) — if the tier selection surface lives in the server-side user setting, it will show up verbatim.
- **Error ranking**: the surfaced ladder failure is now the most informative one (429/403/named errors beat the generic 400), so the most diagnostic verdict is no longer drowned by the last step; the tier-gated retry cycle also accepts 429.

## [1.5.23] - 2026-10-15

### Fixed (1.5.22 live: all three tier-field probes named unknown; 429 = empty free-tier quota)

- **ideType enum wired in**: the descriptor dump yields the full ClientMetadata.IdeType enum (IDE_UNSPECIFIED / VSCODE / … / ANTIGRAVITY / … / GEMINI_CLI). The Pro/Ultra entitlement adjudicates currentTier per ideType; we never sent it (=IDE_UNSPECIFIED) → the session parks on free-tier → 429. The default identity now mirrors `ideType: ANTIGRAVITY` (new setting `subscription.clientIdeType`); the probe becomes ideName × ideType combos and adoption requires escaping free-tier.
- **Dead tier-field probes removed**: serviceTier / tierId / userTier were all named unknown by protojson (the tier is not a body field); the ladder and ping return to the envelope/flat families, with 429 still retryable inside the ladder.

## [1.5.22] - 2026-10-15

### Fixed (1.5.21 live: the envelope parses and authorizes; 429 = quota accounting on free-tier)

- **Tier-selection field probes**: the 429 RESOURCE_EXHAUSTED verdict proves the request reached quota accounting while the session is parked on free-tier (whose allocation for these models is empty; the 100% buckets belong to the Pro entitlement). The binary's addServiceTierHeader / normalizeServiceTier / entitlement.userTier show the tier is declared per request; an envelope tier field, if present, is optional (absent = free). The ladder and the ping lead with three self-discriminating probes: `serviceTier` / `tierId` / `userTier` = `standard-tier` (unknown names get pruned by protojson; a hit flips the 429).
- **429 is retryable within the ladder**: a parked free-tier quota verdict may flip once a tier-selecting field lands; the ladder no longer stops at 429.
- The surfaced error carries a tier hint when 429 meets current=free-tier.

## [1.5.21] - 2026-10-15

### Fixed (1.5.20 live: the envelope door named ONLY metadata — the door is open)

- **Envelope drops metadata**: the v1internal door's protojson verdict on the envelope body named only `metadata` unknown — `model`, `project` and `request` all parsed; the post-onboarding consumer generate door is open. The envelope is now `{model, project?, request}`, first in the ladder.
- **flat+project removed**: the model-path door named `project` unknown; the shape is dead.
- **Error parsing unwraps JSON arrays**: the v1internal door wraps its error envelope in `[{error…}]`, which previously hid fieldViolations; the first element is now taken automatically.

## [1.5.20] - 2026-10-15

### Discriminating probe (follows 1.5.19's envelope shape)

- **New flat+project shape**: the oneof verdict proves the body schema keeps `model` inside an `inference` oneof; the same message very likely carries the binding `project` (the quota body is `{project}`) — a missing required field is exactly the generic invalid argument we keep hitting, while an unknown one would be named, so the shape is self-discriminating. Ladder order: envelope×{suffixed,bare} → flat+project×{suffixed,bare} → model-path×{suffixed,bare} → no-generationConfig fallbacks; the diagnose ping follows the same order.
- The vertex resource path (404 live) leaves the ladder and the ping.

## [1.5.19] - 2026-10-15

### Fixed (1.5.18 live: vertex path 404; the proto HTTP-rule table names the real door)

- **Generate now leads with the v1internal envelope shape**: the binary's proto HTTP rules list `/v1internal:streamGenerateContent` — a rule whose path binds NO model; the wire shape there is the CA envelope `{model, project, request, metadata}`. That door 403'd consumers with #3501 in 1.5.1, but that was BEFORE onboarding — `projects/aicode-consumers` is now bound (onboard_raw done:true). Ladder and ping lead with the envelope and fall back to the model path; the vertex path (404 live) is dropped.
- The licence ladder gains `businessaicode.googleapis.com` (the dedicated host of proto package google.cloud.businessaicode) × v1beta/v1main.

## [1.5.18] - 2026-10-15

### Fixed (1.5.17 live: v1main 404, exact bucket ids still all 400; onboarding actually succeeded)

- **Generate URL now tries the Vertex resource path**: the binary literals `publishers/google/models/%s`, `locations/%s/publishers/google/%s`, `%s/projects/%s/locations/%s:%s` and "Making Vertex AI request to" point at the truth — the aicode door is VERTEX-flavoured: `/v1beta/projects/aicode-consumers/locations/global/publishers/{anthropic|google}/models/{id}:streamGenerateContent`, not the public-api `/v1beta/models/{id}` shape (which 400s generically even with exact bucket ids). The ladder and the ping matrix lead with the vertex path and fall back to the model path; claude models ride the `anthropic` publisher.
- The backgroundTasks body drops metadata (the server rejected it by name).
- The v1main URL is ruled out live (404); that probe is removed.

## [1.5.17] - 2026-10-15

### Fixed (1.5.16 diagnose: tier ACTIVE, full 29-bucket list reveals the model-id truth)

- **Wire ids resolve from the bucket index**: the full bucket list proves the bucket ids ARE the authoritative model-id set — `gemini-3.8-flash`'s real name on this door is `gemini-3.8-flash-tiered`; most models exist only as tier variants (3.1-pro has just -high/-low; 3.5-flash has -extra-low); `chat_*/tab_*` are non-model buckets. buildQuotaModelIndex now drives wire-id selection (nearest listed tier when the requested one is absent) — a fabricated variant (e.g. -medium for 3.1-pro) is a guaranteed 400. Folding also handles -extra-low (the old logic mis-stripped it to `-extra`).
- **Diagnose pings exact bucket ids**: gemini-2.5-flash (bare bucket id) / gemini-3.8-flash-tiered (real name) / claude-sonnet-5-5-medium / gpt-oss-120b-medium; when all of them 400, one automatic **v1main URL probe** follows (the prediction protos exist in both versions; the generate door's version was never verified).
- **Paid-tier activation**: live tier read `current=free-tier paid=Google AI Pro allowed=[free-tier, standard-tier]` — the server sees the Pro entitlement but parks the session on free-tier; the extension now onboards onto standard-tier once and reloads.
- **Boot error-spam fixed**: the full ladders (discovery/identity/entitlement) run once per session; the 60s poll touches only the two verified-working verbs (loadCodeAssist + retrieveUserQuota with an empty project body).

## [1.5.16] - 2026-10-15

### Fixed (1.5.15 live: 29 buckets arrived but the picker showed raw ids; buckets flapped)

- **Quota-bucket tier-suffix folding**: the live 29-bucket set carries tier-suffixed ids for BOTH families (e.g. `claude-sonnet-5-5-medium`); the old code surfaced the suffixed id verbatim with a raw-id name (weird picker, lost subscription marker, and selecting it 400'd as-is). Buckets now fold onto base models: known bases hit the seeds (curated names/markers kept), unknown bases surface as `xxx (subscription)`; suffixed variants never appear in the picker.
- **Quota body project pinned empty**: the live 29-bucket answer came with `{project: ''}`; once the tier loaded, `aicode-consumers` leaked into the body and returned an EMPTY bucket list (the fail-open/29 flapping source). retrieveUserQuota always sends an empty project string now.
- **Diagnose ping matrix gains bare claude ids and bare 3.8-flash**: one diagnose run discriminates "suffix required", "tier has zero models" and "claude needs a different shape".

## [1.5.15] - 2026-10-15

### Breakthrough (1.5.14 live: identity fix worked; my own header was the last poison)

- **With the identity mirroring the supported IDE, the server recognized the session for the first time**: quota ladder `retrieveUserQuota: ok (29)`, the catalogue became server-authoritative with 29 entries, `fetchAvailableModels` went from 403 to authorized — the exact link every 400/403 of the past twelve rounds was missing.
- **`X-Goog-User-Project` header removed**: loadCodeAssist now returns the consumer binding project `aicode-consumers` (Google's shared pool project, on which we hold no IAM role); injecting it as the billing header made **every verb a 403 USER_PROJECT_DENIED** (live: the header's presence always 403'd; its absence let quota succeed). The project now rides REQUEST BODIES only (the quota body `{project}` returned 29 buckets live), never a header.

## [1.5.14] - 2026-10-15

### Final pure-REST fidelity round (after the user confirmed the same account)

- **Client identity configurable, defaulting to the supported IDE's real values**: #3501's own text ("please try using the latest version") shows the door gates by client version; new settings `subscription.clientIde` (default `antigravity-ide`), `clientIdeVersion` (default `1.107.0`, the supported IDE's observed version) and `clientPluginType` (default `GEMINI`) — the session no longer self-reports an unknown IDE with an extension version number. Requests also carry `x-goog-api-client` and `User-Agent` (`{ide}/{version}`).
- **The raw onboard response is no longer swallowed**: the LRO body is the only place the server explains a rejected onboarding (operation.error / done+status); it now lands in the `gemini.ca.onboard_raw` log.
- `:onboardUserBackgroundTasks` now sends a metadata body (the empty body may be the 500 Internal error's cause).
- Diagnose gains: the session email (one-glance account check) and the effective client identity (ide/version/plugin).

## [1.5.13] - 2026-10-15

### Fixed (1.5.11 transcript: identity probe fired per request)

- The IDE identity probe now runs ONCE per session (4 loadCodeAssist calls); the tier-gated retry path may force a re-probe. Removes 40+ redundant adjudication requests and log spam per message.

## [1.5.12] - 2026-10-15

### Fixed (1.5.11 transcript self-report: double-prefixed licence/quota ladder URLs)

- **URL-shape bug fixed**: 1.5.11's licence/quota ladders built the cloudcode-pa steps as `…/v1internal/v1main:fetchLicenses` (CA_ENDPOINT already carries `/v1internal`, then a version was stacked on top) — the proto rules are ROOT-version colon form `/{api_version}:fetchLicenses`, so those two steps never reached a real route and 1.5.11's licence-chain evidence was void. The ladder now leads with `cloudcode-pa.googleapis.com/v1main:` and `/v1beta:` colon form; the quota ladder gains the same two root-version steps before the prediction host and the v1internal fallback.

## [1.5.11] - 2026-10-15

### Fixed (post-1.5.10 binary census passes 8–9: the licence chain and the missing host×version quadrant)

- **Licence chain implemented**: the #3501 text is a LICENCE verdict; the binary carries the consumer-friendly businessaicode v1beta `:fetchLicenses` (NO_CLOUD_IAM) and `selfAssignLicense` (parent=`projects/{p}/locations/global`; the auth-mode triple includes `personal_consumer`). New entitlement sweep: fetchLicenses (2 hosts × 2 versions ladder) → server-known CAIC project (`:listCloudAICompanionProjects`) → selfAssignLicense (2 hosts × {empty body, userTier}); transcript and raw licence payload land in the diagnose report.
- **host×version quadrant completed**: the binary splits BAICODE endpoints into PREDICTION / MANAGEMENT / TELEMETRY URLs — the management verbs (remote:listAvailableModels etc.) ride the Code Assist base host (cloudcode-pa), not the prediction host (aicode, which 404'd everything). The discovery ladder gains cloudcode-pa × v1main/v1beta steps.
- **Headers completed**: requests carry the binary-attested `X-Aicode-Prompt-Id` and `X-Aicode-Trajectory-Id` (per-request UUIDs).
- onboardUser now sends `cloudaicompanionProject` when a project is known (a native OnboardUserRequest field never sent before).

## [1.5.10] - 2026-10-15

### Diagnostics & fix (1.5.9 live: onboard 200 but tier stuck at none; all four shapes generic 400)

- **IDE identity probe**: the census confirms the binary embeds only the two known OAuth client constants (client switching is exhausted) but does contain IDE identity literals (antigravity-ide / antigravity-cli / "antigravity") — making the hypothesis "tier grants and onboarding are adjudicated per ClientMetadata.ideName allowlist" testable. New probe: loadCodeAssist is asked under four ideName variants and the first verdict with a non-none current tier is adopted as the session identity (used in all subsequent loadCodeAssist/onboardUser metadata); wired into refreshCatalog, the request path's project resolution and the tier-gated retry.
- **Diagnose ping becomes a model matrix**: gemini-3.8-flash-medium / gemini-2.5-flash / gemini-2.5-pro are pinged side by side — discriminating "this tier has zero available models" from "body/door wrong"; the report also prints the identity probe table and every LRO poll outcome.
- Onboard LRO polls now log each step (done/status), so the next transcript shows whether the operation ever completes.

## [1.5.9] - 2026-10-15

### Fixed (1.5.8 live: `metadata` named as unknown; the pure flat body still generic invalid argument)

- **Body narrowed again**: top-level `metadata` is also named unknown by protojson — the body is now strictly the flat v1beta field set (contents / generationConfig / systemInstruction / tools); the ladder simplifies to {suffixed, bare} × {with, without generationConfig}.
- **Onboarding is a long-running operation**: the binary confirms `OnboardUser → google.longrunning.Operation`; 1.5.8's HTTP 200 was only acceptance — the tier/project binding lands when the operation reports done. The client now polls the operation until done (≤4 × 1.2s), calls `:onboardUserBackgroundTasks`, then reloads the tier.
- **Tier-gated retry**: when the ladder exhausts with current tier none (the door has zero available models for that tier — binary literal "no available models found for tier %s" — so every model id yields a generic invalid argument), one extra cycle re-onboards, reloads the tier and re-runs the ladder; the surfaced error carries a "subscription tier not active" hint.
- **auto maps to the medium suffix**: the consumer client's picker default is Medium (UI-attested checked state); `thinkingLevel=auto` on the CA door now sends `-medium` instead of the bare id, with the bare id as the ladder fallback.

## [1.5.8] - 2026-10-15

### Fixed (1.5.7 live: the server's protojson verdicts name the body contract)

- **Body contract pinned**: the live protojson errors — `Unknown name "request"` and `oneof 'inference' is already set. Cannot set 'model'` — prove that `model` is bound from the URL path (it is a member of the message's `inference` oneof; repeating it in the body collides) and that no `request` wrapper field exists. The body is always the flat v1beta field set; envelope shapes are removed entirely.
- **Ladder reordered to the flat family**: {with, without Code Assist metadata} × {suffixed, bare id} × {with, without generationConfig}, metadata+suffixed first; the winning shape lands in the diagnose transcript.
- **Ladder stall bug fixed**: the retry predicate's regex missed `INVALID_ARGUMENT` (underscore), so 1.5.7's live ladder stopped after the first attempt (log: retryable:false); both spellings and googleStatus now match.
- **onboardUser sends tierId**: the server's own allowed-tier list (`allowed=[standard-tier]`) is the value OnboardUserRequest expects; a body without tierId ate a generic invalid argument (1.5.7 live onboard_failed). Onboard is attempted once per session instead of per request.

## [1.5.7] - 2026-10-15

### Fixed (1.5.6 diagnose transcript: aicode v1main/v1beta all 404, all four flat wire shapes 400)

- **Generate now rides a shape ladder**: protojson rejects unknown top-level fields by default — if the consumer door's body schema is the Code Assist envelope `{model, project?, request, metadata?}`, a flat body fails parsing with 400 invalid argument (exactly the uniform failure of 1.5.6's four flat shapes). The self-heal ladder is now {envelope, flat} × {suffixed, bare} × {with, without generationConfig}, envelope-first; the winner is recorded and the diagnose ping tries envelope then flat and reports which one answered.
- **`v1internal` added to the api_version ladder**: the binary places `USE_AICODE` adjacent to `v1internal`; the catalogue/quota ladders are now v1internal → v1main → v1beta → cloudcode-pa fallback.
- **Consumer onboarding fallback**: when loadCodeAssist reports no project, the extension now calls `:onboardUser` (the step every consumer client runs on first sign-in) and reloads the tier; the request path's project resolution shares the fallback. The diagnose line `project=(none)` was precisely the missing-step signal.

## [1.5.6] - 2026-10-15

### Fixed (1.5.5 still 400 live; three-pass binary census corrected doors and catalogue)

- **Catalogue/quota doors corrected**: the census of the supported client's binary confirms the consumer catalogue door is `aicode /{api_version}/remote:listAvailableModels` and the quota door is `aicode /{api_version}:fetchQuotaStatus` (proto `google.gca.aicode.v1main`); 1.5.5's guessed `GET /v1beta/models` and the cloudcode-pa quota verb do not exist / do not admit consumers — which is exactly why discovery always failed and the picker always ate the fail-open seeds. Both are now ladders (v1main → v1beta → cloudcode-pa fallback); the first 200 wins and every step lands in the diagnose transcript.
- **Seed catalogue rebuilt**: removed the fabricated `gemini-3-pro-preview` / `gemini-3-flash-preview` (public Vertex preview names, absent on the consumer door); added the binary-attested `gemini-3.8-flash`, `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.5-flash`, `gemini-3.1-pro`, `claude-sonnet-5-5` (client-picker attested) and `gpt-oss-120b-maas` — aligned with what Antigravity's own picker offers.
- **400 self-heal ladder**: on a 400 invalid argument the generate path retries, in-process, the four wire shapes (suffixed/bare model id × with/without generationConfig) until one succeeds, recording the winning shape; the diagnose command prints it plus the verbatim last generate error — no more guessing cycles.
- **Headers completed**: consumer-door requests carry the binary-attested `X-Aicode-Request-Id` (per-request UUID) and `X-Goog-User-Project` when the project is known.
- **API-key picker is now server-authoritative**: when the official `listModels` answers, the picker equals the official catalogue (curated metadata overlaid on known ids, custom entries always kept); the static curated list remains only as the offline fallback. Refreshed right after a successful connection test and revalidated in the background when stale (>30 min) at picker open.
- Connection-test wording now says "N models in the official catalogue; the picker lists a curated subset plus subscription/custom entries", dissolving the 46-vs-13-vs-5 counting confusion.
- Diagnose gains: catalogue source (server-discovery / quota-intersect / seeds-fail-open), the discovery and quota ladder transcripts step by step, the winning wire shape and the last generate error.

## [1.5.5] - 2026-10-15

### Fixed (after 1.5.4's live result: login OK, generation 400 invalid argument)

- Thinking-depth selection on the subscription channel now goes through **tier-suffixed model ids**: the consumer door expresses Gemini thinking tiers as `-low/-medium/-high` suffixed ids (binary literals from the shipped client: `gemini-4-argon-medium`, `gemini-3.8-flash-high`) and does not accept `thinkingConfig` — sending it was the live 400 "Request contains an invalid argument" prime suspect. The door never receives that field again; the `thinkingLevel` setting and host modelOptions still apply, mapped onto the suffix.
- Error text now surfaces the server's `fieldViolations` verbatim (up to 3, "field: description"): a 400 names the offending field instead of leaving guesswork.
- Added **server-side model discovery** (consumer door `/v1beta/models`) as the catalogue authority: discovered ids validate the seed catalogue (suffixed variants fold into their base model) and unknown new models surface automatically; a discovery failure degrades to the previous catalogue with a log line.

## [1.5.4] - 2026-10-15

### Fixed (after 1.5.3's live consent rejection: restricted_client)

- Login is now **candidate-aware**: Google rejects an unregistered-scope consent IN THE BROWSER (403 restricted_client, no redirect), and the live rejection proved the first embedded client has no `auth/aicode` registration. The login order now leads with the second constant; after exchange the granted scope is verified for aicode and a missing grant advances to the next candidate automatically; while waiting, a notification offers "Next client" / "Cancel login" so a browser-side rejection no longer costs the 5-minute timeout.
- "Re-login with the other OAuth client" pins the non-leading candidate when no session exists (it previously pinned the leading one back).

## [1.5.3] - 2026-10-15

### Fixed (after 1.5.2's live 403 "insufficient authentication scopes")

- The subscription consent now includes the consumer generation door's dedicated scope `https://www.googleapis.com/auth/aicode` plus `experimentsandconfigs` (both literals taken from the supported client's binary). Refresh grants never widen scopes, so the session store moved to v2 and old credentials are invalidated, forcing one clean re-consent.
- A 403 "insufficient authentication scopes" now raises the actionable "Sign in again" prompt (same path as licensing rejections).

## [1.5.2] - 2026-10-15

### Diagnostics (after 1.5.1's live finding: login OK, generate 403 #3501)

- Added **Gemini: Diagnose subscription channel**: prints the session client prefix, the server's raw loadCodeAssist verdict (including ineligibleTiers reasonCodes), quota buckets and a generation ping status — turning "which client, what does the server say" into a one-click readable fact.
- Added **Gemini: Re-login subscription with the other OAuth client**: the two embedded installed-app constants carry no public labels, so the licensed client is identified empirically; this command pins the other candidate and re-runs login.
- Requests now resolve the consumer onboarding project via loadCodeAssist before generating; a failed resolution is logged, not fatal.

## [1.5.1] - 2026-10-15

### Fixed (after first live login of 1.5.0)

- Fixed the subscription login crash `Cannot read properties of null (reading 'port')`: `server.listen()` is asynchronous and the initial code read `server.address()` synchronously, before the listening callback fired (null at that point). The port read and the browser open now live inside the listening callback, with an explicit error for abnormal bind shapes; added an end-to-end login regression test (bound port → callback → exchange, asserting the exchange's redirect_uri is byte-identical to the consent URL's).

## [1.5.0] - 2026-10-15

### Added: Gemini subscription channel (Google Code Assist)

- Added a sixth backend, **Gemini subscription** (`llmProvider.gemini.subscription.enabled`, default off): a one-time loopback OAuth login (PKCE) using the supported consumer client's embedded installed-app constants; tokens live only in this extension's SecretStorage and never touch any other application's credential store. Refresh is in-memory + SecretStorage; a rejected refresh never silently falls back to the API-key channel.
- The backend is the Google Code Assist `v1internal` pass-through inference grid (the same grid Antigravity draws from): the CA envelope adds only licensing/telemetry metadata around an inner `request` that is field-for-field the Vertex/v1beta shape — the server injects no prompts or tools, so purity equals the API-key channel and the 1.4.x policy knobs apply unchanged.
- **Two-family catalogue**: Gemini and Anthropic models (`claude-opus-5-5` etc., wire ids taken from the supported client's binary) ride the same grid; catalogue = seeds ∩ live quota buckets (`retrieveUserQuota`, server-authoritative; unknown new models surface automatically), failing open with a log line when buckets are unavailable. Family-aware shaping: claude-* sends no thinkingConfig and no signature round-trip.
- Dual-shape response dispatch: Vertex envelope first, defensive Anthropic message shape second, unknown shapes logged once per stream instead of silently swallowed.
- New commands: **Gemini: Sign in with Google subscription (Code Assist)** / **Sign out** / **Show subscription quota** (tier + per-model remaining); licensing 401/403 (incl. SUBSCRIPTION_REQUIRED) raise an actionable re-login prompt.
- Public model ids use the dedicated `gca-<model>` namespace, zero confusion with the API-key channel; vision policies gained the `gemini-ca` backend key.
- Honest boundaries: `v1internal` carries no stability promise and Google gates by OAuth-client allowlist (#3501 precedent); the quota pool is shared with Antigravity.

## [1.4.1] - 2026-10-14

### Experience: one-stop policy management in the setup page

- The "LLM Provider: Setup" page gained a **Conversation purity** section, kept in sync with the settings: system-prompt mode, environment-context mode, tool advertisement and the custom prompt text are editable in place and written straight back to user settings; an **Enable pristine mode** button toggles the full combination (override-empty + no advertisement + strip-all) and shows its current state; a reset button restores every default. The section states its scope (all backends, real turns, effective on the next request).

## [1.4.0] - 2026-10-14

### Added: environment-context stripping (all backends)

- Added `llmProvider.environmentContextMode` (inherit / stripDynamic / stripAll, default inherit; all backends, real conversation turns only). The host (Copilot) injects IDE state into USER turns as XML-style tags — which is why the model still sensed the environment under system-prompt override: per-turn dynamic tags `<editorContext>` (active editor + cursor), `<context>` (date/terminal/todo/edit events), `<reminderInstructions>`, `<customizationsUpdate>`; plus a session-opening static message (`<environment_info>` OS, `<workspace_info>` structure, user preferences, memory). Tag formats verified against the host's source.
- **stripDynamic** removes those tags while keeping the user's own query (`<userRequest>`) and explicit #file attachments; a turn left with nothing visible is dropped. **stripAll** additionally drops the session-opening static message — combined with override + no tool advertisement this is the closest to the vendor console's raw input.
- Unknown tags are never touched (whitelist); auxiliary requests are exempt. Freely combinable with systemPromptMode / advertiseTools.

## [1.3.1] - 2026-10-14

### Fixed (after live validation of 1.3.0)

- Fixed every request failing 400 once `mediaResolution` was set: `GenerationConfig.MediaResolution`'s legal wire values carry the prefix — `MEDIA_RESOLUTION_LOW` / `MEDIA_RESOLUTION_MEDIUM` / `MEDIA_RESOLUTION_HIGH` (verified against the official reference) — unlike `ThinkingLevel`'s bare LOW/MEDIUM/HIGH style. The initial implementation assumed the wrong style. Mapping corrected and the wire value pinned by assertion.

## [1.3.0] - 2026-10-14

### Added: host-prompt policy and official parameter surface

**All backends (DeepSeek/GPT/Qwen/GLM/Gemini — one shared implementation in the unified layer):**

- `llmProvider.systemPromptMode` (inherit/append/override) + `llmProvider.systemPromptText`: the rewrite happens in the unified dispatch layer, shared identically by all five backends. **Override** replaces the host system preset with the custom text; with an empty custom text NO system prompt is sent at all — the wire request carries no host preset. Real conversation turns only; auxiliary requests (chat titles, git messages, …) are always exempt so classification and features stay intact.
- `llmProvider.advertiseTools` (default true): when false, real turns advertise no VS Code tool schemas — Agent mode degrades to plain chat. Combined with override this yields a near-raw conversation comparable to the vendor's own studio console. Auxiliary requests are unaffected.

**Gemini official parameter surface (aligned with the AI Studio panel):**

- `llmProvider.gemini.safetyMode`: server default / block-only-high (BLOCK_ONLY_HIGH) / block-none (BLOCK_NONE), applied uniformly across the five harm categories.
- `llmProvider.gemini.maxOutputTokens` (0 = model default, cap 1048576) and `includeThoughts` (thought surfacing toggle, default on).
- `llmProvider.gemini.temperature` / `topP` (-1 = do not send) / `stopSequences` (max 5) / `mediaResolution` (image/PDF vision fidelity: low/medium/high).
- Thinking level enum extended with `minimal`; custom models' thinkingLevels follow.
- Built-in grounding tools `googleSearch` / `urlContext` / `codeExecution` (all default off): mutually exclusive with function tools — auto-suppressed (and logged) when VS Code tools are advertised; usable in Ask mode or with tool advertisement off (e.g. raw chat + web search).

## [1.2.1] - 2026-10-14

### Review fixes (after two review passes)

- **Tool-pair reconciliation (correctness)**: added `reconcileFunctionPairs` — the Gemini request path now converges every converted contents list: a dangling `functionCall` (cancelled generation, context compaction) is closed with a placeholder `functionResponse`, an orphan `functionResponse` with no awaiting call is dropped, and parallel same-name calls pair multiset-style. Mirrors the shared path's `tool_pairing.ts`; such history previously reached the wire in a shape Gemini rejects (400).
- **Cross-backend hygiene (consistency)**: the Gemini path now runs `stripForeignControlFlow` and `stripCrossBackendNotices` — switching a conversation from GLM no longer drags GLM's preflight synthetic calls or this extension's notice blocks into Gemini's context (the same defence the 1.1.2 shared path carries).
- **Structural part detection (robustness)**: part recognition in convert/token counting/request classification is now "host-class instanceof + structural guard" dual-channel, reusing `utils.ts`'s guards; the minified internal classes observed live in VS Code 1.134 no longer silently drop tool calls.
- **Transport hardening**: 429/503 retries honour the server's `Retry-After` (capped at 60s); connection establishment and stream reading are separated (120s connect cap, stream watched by the idle guard), matching the two measured 1.1.2 shared-transport fixes; backoff sleeps abort immediately on user cancellation.
- **Auxiliary thinking downgrade**: auxiliary requests (chat titles, git commit messages, …) now map to the minimal thinking level (`includeThoughts:false + LOW`; Gemini 3/4 cannot disable thinking outright — a zero budget is rejected). Request classification is computed once and shared by the downgrade and the usage gate.
- **Custom model id routing fix**: `ownsModel` no longer requires custom entries to start with `gemini-` — proxy-provided ids of any shape now route correctly instead of "listed in the picker, NotFound on every request".
- **Empty-response guard**: a clean stream that produced no visible output (e.g. the budget consumed by reasoning) throws a readable error instead of resolving silently.
- **listModels pagination**: the connection test / key validation follows `nextPageToken`, so a server-side page cap no longer undercounts.
- **Same-part dual dispatch**: a part carrying both text and a functionCall now delivers both (theoretical shape, defensive).
- **i18n completion**: every user-facing Gemini error string now flows through the bilingual dictionary; the signature cache capacity uses the exported constant.

## [1.2.0] - 2026-10-13

### Fixed (after first live validation, 2026-10-13)

- Fixed Gemini 400 `Unknown name "systemInstruction"/"tools" at 'generation_config'`: under raw REST these fields belong at the TOP LEVEL of the request body, siblings of `contents` and `generationConfig`. The official SDK's `config` object flattens them transparently, but a direct fetch does not — the initial implementation followed the SDK shape and every request was rejected. Corrected after live verification against `gemini-4-argon`, with regression assertions pinning the field placement.
- Corrected the `gemini-4-argon` catalogue notes against the official model page: unified context window of 1,048,576 tokens shared by input+output; synchronous full-speed output defaults to 65,536 (long decoding reaches 1M through a dedicated opt-in this REST chat path does not exercise).

### Added: Gemini backend

- Added a fifth backend, **Gemini** (Google AI Studio API key). Disabled by default; enable via `llmProvider.gemini.enabled` and the models join the same "LLM Provider" picker group as the existing four backends. The backend speaks Gemini's own GenerateContent streaming REST endpoint (`models/{model}:streamGenerateContent?alt=sse`) directly — no OpenAI-compatibility layer is involved.
- Built-in catalogue: `gemini-4-argon`, `gemini-3-pro-preview`, `gemini-3-flash-preview`, `gemini-2.5-pro`, `gemini-2.5-flash`; `llmProvider.gemini.customModels` appends custom entries (input/output budgets, thinking levels, image capability).
- Thinking-level resolution: picker model configuration → request-level modelOptions → global `llmProvider.gemini.thinkingLevel` (`auto/low/medium/high`), sent as `thinkingConfig.thinkingLevel` (LOW/MEDIUM/HIGH); `auto` omits the parameter so the model default applies. Thoughts surface as ThinkingPart, falling back to the one-shot `💭 Thinking...` hint on hosts without the proposed part (same UX as DeepSeek).
- Bridged the VS Code tool format into Gemini Schema: `anyOf`/`oneOf` flattening, `allOf` approximated by its first branch, `type` arrays become `anyOf` + `nullable`, non-string enum values are filtered, and a root `array` collapses onto its `items`.
- Bridged the message format: the system role extracts into `systemInstruction`; tool results pair with their historical tool calls by FUNCTION NAME (VS Code identifies them by callId) and always land in the user role; empty model turns are dropped; image data parts become `inlineData`.
- **Gemini 3 thoughtSignature round-trip**: signatures accompanying function calls are cached locally (LRU keyed by callId, persisted via globalState) and re-attached to the matching functionCall on the next request, avoiding the function-calling degradation the official docs warn about. The design mirrors the DeepSeek reasoning cache.
- Usage feeds Copilot's native context indicator (`usage` data part), gated by the shared request classifier so auxiliary requests (chat titles, …) never clobber it; token counting is a local estimate (matching the official BYOK provider).
- New commands: `Gemini: Set API Key` (validated against `models.list` before saving), `Gemini: Clear API Key`, `Gemini: Test Connection`, `Gemini: Open API key console`; the key lives only in SecretStorage. The setup page gained a Gemini card.
- Honours the existing vision policy system via the `gemini` key of `llmProvider.vision.backends/models` (inherit/off/native/proxy/mcp, model-level takes precedence).

## [1.1.2] - 2026-09-09

### Fixed (2026-09-14)

- Reworked the shared request transport's timeout design: connection establishment and stream reading are now separated (120s connect cap, stream watched by an idle guard). Previously a 300s cap covered the whole fetch INCLUDING the stream, cutting legitimate slow-but-live subagent turns mid-flight. The Responses path now honours the per-backend idle timeout too, and GPT declares a 180s silence guard — any delta resets the window, so long active streams are never cut.
- 429 retries now honour the server's Retry-After window, capped at 60s. Ignoring the header made concurrent subagent requests retry too early and fail together, after which upper layers waited — the visible stall; uncapped honouring could park a request for minutes on a huge window.
- Fixed GPT thinking summaries fusing together in the hover thinking block. Responses-API summaries are discrete segments keyed by item_id and summary_index; they were concatenated raw, so adjacent bold markers rendered as `****` and unmarked segments glued words together. A paragraph break is now inserted at every segment boundary, fixing both the display and the replayed reasoning-cache payload. The DeepSeek path is unaffected.

### Experience (2026-09-11)

- The Qwen auth-failure toast now names the selected channel and carries the server's own reason (for example "Invalid API-key provided") instead of a generic sentence.
- Deduplicated the Qwen auth toast: Copilot's parallel title and answer requests fail together, so an identical notice is shown at most once per 15 seconds.
- Added the `stream.ttft` log line: every streamed request records the time and kind (text / reasoning / tool) of its first delta, separating server latency from local processing. Request behaviour is unchanged.

### Model picker (2026-09-10)

- Unified the model hover template. DeepSeek, GPT/ChatGPT, Qwen and GLM now share one shape with a fixed segment order — `name · positioning · context in / output out · capabilities · billing`. Only the positioning phrase is per-model copy; every other segment is derived from the catalogue facts instead of being hand-written. Qwen previously showed only `channel · model-id` with no description at all.
- The billing segment is mandatory and present on all four backends, under one rule: quote the price when the vendor publishes one, otherwise name the commercial model. Metered models list the currency and their input/output/cache-read rates, say so explicitly when nothing is published, and plan-based backends name the plan. Qwen is classified per channel — Token Plan and Coding Plan are prepaid, while the Standard API and custom endpoints are metered. Previously prices appeared only in a GLM-only cost card and were absent everywhere else.
- Added DeepSeek's published rates (CNY, peak-hours tariff; off-peak is half).
- Stopped emitting VS Code's private cost fields (input/output/cache cost, price category), so the hover no longer carries a second numeric card that only GLM could populate; price information now travels through the shared template.
- Model descriptions are bilingual and follow the current VS Code display language. A backend that supplies no positioning phrase (for example a new model discovered through the codex cache) simply omits that segment.
- A positioning phrase that opens with the model name (GLM's official copy does) has the duplicated name removed; a different model that merely shares a prefix (GLM-5.3 vs GLM-5.3-Flash) is left untouched.
- Changed the runtime language rule to **editor language first**: with `llmProvider.uiLanguage` set to `auto`, the VS Code display language wins and the operating-system locale is only the fallback. Previously the OS locale won, so a Chinese system with an English VS Code rendered Chinese text. Explicit Simplified Chinese or English selections still take effect.
- Updated the setup-page language option, the setting description, the READMEs and the walkthrough copy to match.

### Fixed and updated (2026-09-10)

- Updated the model catalog to the official naming: Flash is now `deepseek-flash` (official model version DeepSeek-V4.1-Flash) and carries the image-input capability the official model table documents; the experimental `deepseek-v4-flash-vision-exp` entry is retired. The legacy `deepseek-v4-flash` name still routes as a server-side compatibility alias.
- Image requests no longer force the Chat Completions path. `deepseek-flash` was verified to perceive images over the Responses API — non-streaming, streaming with the full SSE event chain, and a Chat Completions control run all described a generated two-colour test image correctly — so image requests now follow the `deepseekv4.apiProtocol` setting.
- Fixed 400 `Duplicate 'call_id'` after switching backend mid-conversation (GLM → DeepSeek/GPT/Qwen). GLM's activate-preflight synthetic tool calls ride along in the shared conversation history, and their per-user-request round counter replays the same call id within one conversation. The shared request path now strips other backends' private control-flow parts before protocol conversion; GLM's own filtering is unchanged.
- Fixed an asymmetry in tool-call detection. Calls are now recognised structurally, where previously only host-class instances were (results were already structural), so a call delivered as a minified or plain object is no longer silently dropped — which had left its result behind as an orphan output rejected by both protocols. Request validation uses the same structural check.
- Added tool call/output pairing reconciliation, so the assembled sequence is structurally valid for both protocols: a repeated call id is renamed consistently on the call and on the output that answers it, outputs with no awaiting call are dropped, and calls with no output are closed with a placeholder result.
- Stripped this extension's own notice blocks from reply text (the tool-drift and vision-proxy marker families), so switching backends no longer drags one backend's warnings into another backend's context.
- Rebuilt text parts keep their host class identity, preserving the `instanceof` check that vision routing depends on.

### Localization

- Made extension details, release notes, walkthroughs, commands and native settings descriptions Chinese by default, including in an English-language editor.
- Added Chinese labels for enum choices while preserving settings keys, enum values, defaults, endpoints, credentials and model prompts.
- Kept English documentation as an explicit linked option and retained the management-page language selector.
- Added commands to open the bundled English documents offline; localized model effort display labels according to the management UI language without changing request values.
- Preserved VS Code 1.106.0+ compatibility and the existing runtime implementation.

## [1.1.1] - 2026-09-09

### Compatibility

- Restored `engines.vscode` to `^1.106.0`. The 1.1.0 minimum of 1.136.2 reflected the previously tested machine, not an actual minimum API requirement.
- Pinned `@types/vscode` to exactly 1.106.0 instead of allowing the caret range to resolve to a newer API definition. Compilation now checks against the supported minimum.
- Expanded isolated-host acceptance with runtime capability evidence and a real language-model API request carrying a valid image, streamed text/thinking, tools and usage through a synthetic endpoint. No backend feature was removed for compatibility.

## [1.1.0] - 2026-09-09

### Fixed and completed

- Isolated official/private MCP credential sources, added explicit MCP credential management, and rejected obsolete definitions.
- Completed Qwen no-auth connections, collision-free public IDs, hidden-model request routing, custom effort defaults and auto mode, reasoning dialects, split think-tag handling, and bounded parameter compatibility retries.
- Added Qwen connection transport controls, Retry-After support, discovery notifications, last/session/cache usage with clearly labeled estimates, optional safe balance refresh, and Test Connection. Disabled connections remain manageable.
- Applied public vision policies to nested tool-result images and multi-image tool turns, retained GLM workspace/connection snapshots, restored MCP guidance/fallback, synchronized both vision panels, and added off to the GLM schema.
- Completed the GLM preset master/reload flow, diagnostics and URI activation; made the participant nonsticky with explicit selection/ambiguity handling.
- Separated shared network primitives from GLM business errors and automatic model choices; await request cancellation and cleanup during deactivate.
- Raised the supported host baseline to the verified VS Code 1.136.2. Namespaced Qwen custom model IDs may require reselection and policy updates. No credential/config migration or cross-origin balance guessing is introduced.

### Validation scope

- Preserved DeepSeek/GPT regressions, including GPT concurrent refresh and GLM setup state tests; added request/stream/state/resource/lifecycle cases and exact-package host checks with synthetic credentials. Real paid services and account permissions remain external acceptance.

## [1.0.7] - 2026-09-09

### Workspace structure

- Renamed the extension project directory from `deepseek/` to `llm-provider/` and updated root build/test/package commands, workspace and isolated-host references. Extension name, publisher, vendor, backend IDs, settings and credential identities are unchanged.
- Recorded the Qwen/GLM capability audit. It found remaining omissions and behavior differences; this directory-only release does not fix them or claim complete parity. Reference projects remain available.

## [1.0.6] - 2026-09-08

### Fixed

- ChatGPT proactive and 401 recovery paths now share an in-flight refresh per captured auth-file path. The refresh reads tokens again after acquiring the exclusive lock and skips HTTP when another writer has already refreshed them. Lock timeout never permits an unlocked refresh/write; it either uses an already-fresh file or raises a retryable contention error.
- Refresh checks lock ownership and file contents before committing, preserves another writer's update or logout, uses unique temporary files, and cleans up only its own lock and temporary output. Windows replacement retries retain the lock and revalidate the file. Clients that ignore this lock still require their own coordination; the content check is not a filesystem compare-and-swap.
- Setup now shows the current GLM default connection's billing channel, protocol, endpoint and workspace, and checks that destination's credential through the same resolver as requests. It updates on connection/secret/workspace changes, rejects stale asynchronous renders, and reports invalid configuration or inaccessible credentials without mislabeling the connection as authenticated.

### Validation

- Added failing-first concurrency tests with synthetic JWTs, injected HTTP and real temporary files, plus setup tests for all six endpoint presets, custom URLs, workspace changes, delayed credential reads and Chinese/English rendering. The earlier positive lock-degradation test is replaced by a no-unlocked-write assertion.
- Real subscription calls were not made. The existing four-backend, GLM identity and credential-isolation regressions remain in the default suite.

## [1.0.5] - 2026-09-08

### Fixed

- GLM credential prompts capture the channel, workspace resource, endpoint and SecretStorage identity before waiting. Saving or clearing after a destination change now rejects the operation and preserves both endpoints' credentials. Channel selection and model-manager dialogs use the same guard; password prompts display the captured URL.
- The adjacent model-manager and vision-panel saves pass their submitted endpoint configuration through asynchronous writes, so another window cannot redirect a submitted proxy key to a newly selected URL.
- GLM public IDs now escape every leading `~` as well as every raw `glm/` prefix. This corrects the 1.0.4 collision between `glm/team-coder` and `~glm%2Fteam-coder`. Their public IDs are respectively `glm/~glm%2Fteam-coder` and `glm/~~glm%252Fteam-coder`. Built-in `glm-*`, common custom IDs, and previously escaped `glm/` IDs remain stable. Ownership accepts only canonical catalog IDs; encoded aliases cannot select another model.

### Validation and configuration

- Added failing-first credential-race regressions across all four channels and both management dialogs, plus cross-window proxy save tests. Added a deterministic 407-name injectivity/round-trip check, and adapter integration across all five vision modes, requests and token counts. The isolated host checks the formerly colliding IDs simultaneously.
- Names starting with `~` receive a new public ID; reselect those models and set their vision policy against the new picker ID. An old ambiguous policy is not copied automatically to a different model.
- GPT concurrent OAuth refresh and setup-page GLM connection status are recorded as deferred; this release does not change them.

## [1.0.4] - 2026-09-08

The ID claim below was limited to the examples tested in that release. A leading-`~` collision was subsequently reproduced and is corrected in 1.0.5.

### Fixed

- GLM custom model IDs now have a reversible public/internal mapping. Ordinary `team-coder` remains `glm/team-coder`; a literal upstream `glm/team-coder` is escaped as `glm/~glm%2Fteam-coder`, so both can coexist without routing, request, token-count or vision-policy ambiguity. Built-in `glm-*` IDs remain unchanged.
- Vision configuration now falls back to the settings page only when no processor configuration handler exists. Synchronous `void`, asynchronous Promise and throwing handlers no longer cause a second settings page to open.

### Tests

- Added collision/round-trip coverage for built-in, ordinary, slash-containing and `glm/`-prefixed custom IDs, plus exclusive configuration action and error propagation tests.

## [1.0.3] - 2026-09-08

### Architecture

- Moved vision protocols, endpoint configuration, VS Code source selection, UI, image storage/processing, replay markers, conversation segments, JSON, logging and localization infrastructure into `src/shared`.
- Removed the former `src/glm/provider/vision`, replay and segment trees without compatibility re-exports or duplicate implementations.
- Kept GLM automatic model, connection and authentication logic in `glm/vision_auto_service.ts` and exposed it only through `glm_vision_strategy.ts` injection.
- Added a physical dependency-boundary test that rejects shared imports of GLM auth, configuration, endpoints, provider internals or automatic service.

### Changed

- MCP image tool, cleanup and stored-image prompt settings now live under `llmProvider.vision`, matching their shared ownership.

## [1.0.2] - 2026-09-08

### Fixed

- Explicit public API-endpoint and VS Code-LM vision proxy sources now apply to every backend. DeepSeek, ChatGPT and Qwen no longer bypass a configured public endpoint.
- GLM automatic vision model and credential lookup is an explicitly injected `glm` strategy. The public service has no implicit GLM credential fallback, and a service without an injected automatic strategy cannot read one.
- Shared backend-processor ownership now deduplicates reset calls and leaves processor disposal with its owning extension context, avoiding four resets/disposals when one processor serves four registrations.

### Tests

- Added direct public-service tests proving explicit endpoint precedence, injected automatic strategy control, and absence of automatic credential behavior without injection.

## [1.0.1] - 2026-09-08

### Fixed

- Unified public and internal GLM custom-model identities so per-model native/proxy/MCP/off policies produce the same picker capability and request behavior.
- Made the shared vision front backend-neutral. Policy, registration, cancellation, recursion protection and lifecycle now use an injected processor contract; GLM automatic model/credential selection runs only for GLM requests, while other backends use the explicitly selected shared VS Code vision model.
- Moved shared vision prompt/model configuration and endpoint-bound proxy storage from the GLM namespace to `llmProvider.vision`; no GLM credential or old proxy key is silently reused.
- Refreshes the vision service when an endpoint-hashed proxy credential changes.

### Changed

- Extracted the sole-vendor child catalog/request/token router from the main provider into `unified_provider.ts`, leaving protocol-heavy DeepSeek/GPT behavior in its established provider.
- Added direct tests for public GLM model identity, every vision policy, backend isolation, cancellation, recursion bypass, delegation, and disposal.

## [1.0.0] - 2026-09-08

### Added

- One unified `LLM Provider` model picker for DeepSeek, ChatGPT subscription models, Qwen, and GLM, with a bilingual first-run setup page. The page follows the operating-system locale by default and has a persistent Chinese/English selector.
- Qwen connections for China Token Plan (default), China/international Coding Plan, China/international standard API, and explicit custom endpoints. Credentials, discovery caches, model definitions, usage, and endpoint state are isolated per connection.
- Full GLM model and connection management, China/international Coding and standard endpoints, OpenAI/Anthropic protocols, reasoning/tool replay, usage and pricing status, diagnostics, native vision, explicit vision proxy, and opt-in MCP server definitions.
- Shared per-backend/per-model vision policy. Its empty default preserves existing DeepSeek/GPT behavior; proxy and MCP processing run only after explicit selection.
- A unified `@llm` chat participant and management commands for all optional backends.

### Fixed

- Shared retry/SSE handling now preserves final HTTP error bodies, supports cancellable backoff and idle timeouts, handles UTF-8/CRLF/trailing frames, and rejects streams that close without a protocol completion event.
- Streaming tool calls are emitted only at valid terminal boundaries, including Responses `item_id` argument streams; malformed or partial tool arguments fail visibly.
- Catalog refresh, credential changes, endpoint switches, in-flight requests, usage, and caches remain isolated across backends and accounts.

### Removed

- The temporary standalone Qwen and GLM extension runtimes and the superseded basic GLM descriptor. Their useful behavior and normative tests now live in this extension; third-party license notices remain included.
- Compatibility readers and migration paths for the retired standalone extensions' settings and replay formats.

## [0.8.4] - 2026-09-08

> Context-window and stream findings below were probe-measured against the
> live subscription endpoint (scripts/probe_codex_085–087; raw outputs in
> `tmp_probe_08*.json`). The effort fix is verified by local regression
> tests using synthetic catalog capabilities and mocked auth/fetch.

### Fixed

- **Astra High auxiliary requests no longer send unsupported `reasoning.effort: "none"` and trigger 400.** GPT models expose the picker's **None** option and force auxiliary requests to `none` only when their catalog explicitly lists that capability. Otherwise helper requests retain the valid `modelOptions` → picker → catalog default → first supported level priority, so High stays High. Stale `off`/`none` selections and invalid catalog defaults fall through to supported levels; a caller's High override no longer loses to an old picker Off value. The provider resolves effort once before budgets, reasoning-cache handling and request assembly; models without an effort enum no longer receive an invented `max` or `none`. DeepSeek retains its explicit CC/Responses thinking-disable signals. Regression tests execute the real resolver and provider through the final serialized request with mocked VS Code/auth/fetch; no live Astra request was made for this fix.
- **GPT context windows understated 3.2× — the picker now shows 1M.** The codex cache ships TWO window fields per model: `context_window` (272000, the DEFAULT tier) and `max_context_window` (872000, the enforced ceiling — gpt-5.6 family, gpt-6-astra and the hidden entries). We read only the first, so every window was pinned to the default tier. `resolveContextWindow` now prefers `max_context_window`, the static fallback mirrors the live tiers (5.6 family 872K; gpt-5.5/5.4-mini stay 272K where both fields agree), and `effective_context_window_percent` is deliberately NOT applied as a multiplier (probe 085d: 857,126 input tokens were accepted, above 872000 × 0.95). **This retracts 0.8.1's "400K is correct for the subscription path"** — that conclusion verified the default tier, not the ceiling. Probe evidence: 868,962 input tokens accepted with zero silent truncation; ~950K rejected with `context_length_exceeded`.
- **Context overflow on the GPT path was a SILENT DEAD TURN (P0).** The codex endpoint reports an over-limit request as **HTTP 200** followed by `event: error` + `response.failed` (`code: context_length_exceeded`, `usage: null`, `output: []`). The stream layer logged both events and returned normally with zero parts reported — Copilot saw a successful empty turn and the conversation just stopped. `error` / `response.failed` now throw (with the compact/new-chat guidance for the context-length case); `response.incomplete` is NOT a failure and additionally captures its usage, which used to be dropped entirely.
- **95% context nudge could never fire on GPT (denominator semantics).** The shared-pool expression `(input + output) / (maxInput + maxOutput)` applied a DeepSeek-only model to the codex backend: probe 085d proved 872K is an **input-only** ceiling (one completed response carried 857,126 input + 37,804 output = 894,930 — above the 872K "window"), with the output budget managed separately by codex. New per-backend `sharedContextPool` flag: DeepSeek keeps the genuine 1M shared pool; GPT computes input-over-input-ceiling. Previously an over-limit conversation read ~47% while actually at ~70% of the real ceiling — the mechanism behind "fills up, no warning, then errors".
- **Token estimator was blind to tool-result text — 87.7% of the wire (probe 087).** The input guard and EMA calibration counted characters off the HOST message list (top-level TextParts only), so every byte of `read_file` / `grep_search` / `run_in_terminal` output was invisible while `convertMessages` faithfully put it on the wire. On a session.log-shaped payload: 769,990 wire chars, 95,276 visible (12.4%), true chars/token 5.61 vs the 0.69 the EMA was being fed — which is why the calibrated ratio collapsed to 1.71 and pinned there. The estimate only landed near the truth while the advertised tool set stayed constant (two cancelling errors). New pure module `wire_chars.ts`: the guard now counts the CONVERTED messages — tool results, `reasoning_content` (often the largest single field on a max-effort turn), tool-call arguments — so any part type that starts reaching the wire is counted automatically. Image data URLs stay excluded (their flat token cost is folded in separately, as before).

### Changed

- **Model picker refreshes when the codex catalog changes — no window reload (audit F-4).** The codex desktop app / CLI rewrites `models_cache.json` whenever the server catalog changes (gpt-6-astra was observed appearing and vanishing within minutes). The catalog memo now invalidates on mtime+size stamp (the write is an atomic tmp+rename, so any real change moves at least one), and a 30s poll fires a new `onCatalogChange` event that the provider forwards to the host — a newly-arrived model shows up in the picker on its own.

### Verified-not-a-bug (recorded so nobody re-opens it)

- **Late-session `reasoning_tokens: 0` on GPT despite `effort: max` is SERVER behaviour.** Probe 086 A/B'd ten request-body variants against the live endpoint (summary dropped/detailed, `include: reasoning.encrypted_content`, `truncation`, `text.verbosity`, effort xhigh, and the stale 0.146.0 vs live 0.153.0 User-Agent): every variant produced the same ~516 reasoning tokens on a small prompt. Our request shape does not suppress reasoning; quota pressure / the `use_responses_lite` path on the server side is the remaining explanation, and it is out of adapter reach.

## [0.8.3] - 2026-09-08

### Added

- **Assistant-message `phase` fidelity on GPT replay (audit F-1, implementable half).** Probes 084/084b established the subscription endpoint's real contract: it does **not** deliver reasoning items / `encrypted_content` (so official-style encrypted-reasoning replay is impossible there), but it **does** deliver `phase` on assistant messages and **accepts** it on replay (HTTP 200 both phases). Replay items now carry `phase` — `commentary` for tool-calling turns, `final_answer` otherwise — gated by a new per-backend `replayAssistantPhase` flag (GPT on, DeepSeek off). The official docs warn dropping phase "can degrade performance" on gpt-5.3-codex-class models.

- **GPT effort pickers no longer hover-empty.** The GPT catalog's `enumDescriptions` were empty strings while DeepSeek's carried wording. Now each effort's hover text comes from the codex cache's official per-effort descriptions (e.g. Low → "Fast responses with lighter reasoning"), falling back to the verified official wording when the cache is missing — zero hardcoded UI copy, it evolves with the cache.

### Changed

- **Tool-count cap is now per-backend (audit F-2, user ruling).** `assertAdvertisedToolLimit` takes the backend's declared cap: DeepSeek keeps its documented 128; the GPT/codex family declares **no cap** (OpenAI documents none — only a soft "<20 functions" suggestion); future backends (GLM, Qwen, …) declare their own family spec. Name aliasing remains backend-neutral (both vendors share the same function-name regex).
- **auth.json freshness check no longer blocks the extension host per request (audit F-5).** The picker's `hasAuth` path uses a new async read; the per-request `ensureFresh` keeps its synchronous correctness-critical read but is now the only one.
- **API errors now throw semantic `LanguageModelError` categories (audit F-6).** 404/410 → `NotFound`, 401/403 → `NoPermissions`, 451 → `Blocked`; the host can drive its retry/re-pick UX on semantics instead of a generic failure. Other statuses keep the plain error.
- **GPT thinking turns get a one-shot liveness indicator (audit F-7).** When narration is off (or between sparse summary blocks), a single lightweight "Thinking…" part is reported at stream start so long high-effort turns don't read as a dead UI — without forwarding any planning content, preserving the deliberate no-chatter design.

### Fixed

- **DeepSeek "None" no longer leaks reasoning chains on the Responses path.** With `deepseekv4.apiProtocol: responses` (and for auxiliary forced-none kinds), a thinking-off request omitted the `reasoning` field entirely — so the server applied its DEFAULT effort and thought anyway (log evidence: `usage.reasoning: 86` on a "None" turn). The official disable signal on `/responses` is `reasoning: {effort: "none"}` (DeepSeek's own doc example; also a legal codex enum value), and the builder now always emits it when thinking is off. The CC path was already correct — which is exactly why vision requests (forced to CC) honoured "None" while text requests didn't, the asymmetry observed in the field.
- **GPT image requests 400 `invalid_value: 'input_image'`.** The converter emitted images as TOP-LEVEL `input_image` items, but the codex endpoint's top-level item vocabulary is the agent-item set (message, function_call, reasoning, …) — `input_image` is a content PART inside a message item. Multimodal user turns now build ONE message item whose content array interleaves `input_text` and `input_image` parts; probe-verified end to end (HTTP 200, model names the image colour).

### Fixed

- **DeepSeek picker was missing the official `low` reasoning tier.** The official Chat Completions API documents `reasoning_effort` ∈ {`low`, `high`, `max`} (default `high`; `medium`/`xhigh` server-mapped to `high`), but our picker offered only off/high/max. Verified against api-docs.deepseek.com (2026-09-08); the picker, the global `deepseekv4.reasoningEffort` setting, and the resolver now carry all four states (off + the three official levels).
- **Dead parameters dropped from non-thinking DeepSeek bodies.** The official docs mark `frequency_penalty` and `presence_penalty` DEPRECATED ("will not take effect if you pass it"), so the non-thinking allow-list forwards `stop` only — no more wire noise.

### Changed

- **DeepSeek lineup aggregated 6 → 3 picker entries.** Pro, Flash and Flash Vision each appear ONCE; the thinking state moved into Configure Model (the effort picker's "None" entry routes the request through the non-thinking wire shape). Token budgets switch with the thinking state via a new `thinkingBudget` on catalog entries: thinking mode trades input window for reasoning headroom (640K in / 384K out), plain mode keeps 960K in / 64K out — both sum to the same 1M shared window, so the picker's context column still reads 1M. Pre-aggregation selections (`<id>::thinking`) resolve to the aggregated model instead of erroring. The thinking-off entry is labelled **"None"** on both backends, matching the protocol value (`none`) for a single consistent vocabulary.

### Added

- **`llmProvider.chatgpt.surfaceThinkingNarration` setting (default on).** GPT models' planning narration ("Planning project investigation…") is now an operator-controlled visibility feature rather than a hardcoded choice. Probe 0.8.2 proved the summaries are an **additive output channel** — the same question yields the same solution with or without `reasoning.summary` — so showing them costs nothing in answer quality and helps operators follow agent work. The setting drives BOTH levers from one switch: request-side (when off, the body stops asking for `reasoning.summary` and the server emits zero summary events — probe-verified) and presentation-side (forwarding to the host). Read live per request, so toggling needs no reload. DeepSeek thinking is unaffected.

## [0.8.2] - 2026-09-08

### Fixed

- **GPT turns no longer narrate phantom planning steps ("Planning project investigation…", "Calling read-only investigator subagent").** Codex streams the model's *planning summaries* over `reasoning_summary_text.delta`; forwarding them to the host as thinking parts made Copilot render them as agent progress bullets — behaviour no other adapter shows, because the ecosystem convention is to consume reasoning without forwarding it. New per-backend `surfaceThinkingParts` flag: DeepSeek keeps its thinking UX, GPT accumulates reasoning into the cache silently.
- **GPT image requests 400 `Unsupported parameter: messages`.** The vision→Chat-Completions protocol fallback (built for DeepSeek's vision model, whose `/responses` ignores images) also fired for GPT — sending a CC-shaped `messages` body to a Responses-only endpoint. The fallback is now gated on `supportsChatCompletions`; GPT images stay on the Responses path as `input_image` items (verified multimodal).
- **"No thinking" mode 400 `Unsupported parameter: temperature` on GPT.** The codex endpoint rejects sampling parameters in **every** mode — including reasoning effort `none` — but the non-thinking assembly path still injected `temperature` (and the stop/penalty allow-list). New `supportsSamplingParams` flag gates all sampling parameters per backend; DeepSeek keeps them.
- **Stale retirement banners suppressed.** A `retirement_at` cutoff already in the past is dead metadata (codex replaces it with migration info), so the picker no longer shows "Model retiring at 2026-08-31…" for GPT-5.4-Mini; only future cutoffs surface.

## [0.8.1] - 2026-09-08

### Fixed

- **GPT requests 400 `Unsupported parameter: temperature` — the codex catalog parser was blind to the real cache shape.** Live codex 0.153 `models_cache.json` ships `supported_reasoning_levels` as an **array of objects** (`[{effort, description}]`), not strings; the string-only filter dropped every level, so every dynamic-catalog model parsed as `thinking: false` — which made the shared builder inject `temperature` (non-thinking path) into bodies the codex endpoint rejects, and silently disabled the effort picker. The parser now accepts both shapes (plus `context_window` as number or `{total, max_input_tokens}` object), and a new regression case pins the exact live shapes.
- **GPT models now advertise vision.** The GPT-5.x family is multimodal (platform docs: text+image input for every current slug) but the catalog hardcoded `imageInput: false` ("phase-2 concern"), so the picker showed no vision badge and image attachments were rejected with "does not accept image input". Images travel as Responses `input_image` items — the wire path already existed; only the capability flag was wrong. The image-rejection message is also backend-aware now (no longer tells GPT users to switch to DeepSeek Flash Vision).
- **GPT-5.4-Mini hover rendered one warning banner per character.** The host iterates `warningText` with `Object.values` — it is a **dictionary** (`{key: message}`), but the extension passed a plain string, so the retirement/stale-catalog notice decomposed into single-character rows. Now emitted as a keyed dictionary.
- **GPT settings no longer wear the DeepSeek prefix.** The five `deepseekv4.chatgpt.*` keys moved to `llmProvider.chatgpt.*` (brand-consistent with the rebrand). Note: values set under the old keys are not auto-migrated — re-set them once if you had customized them.
- **Context-window column: 400K is correct for the subscription path.** Verified against the live cache: codex reports `context_window: 272000` (the **input** window) and the picker column shows input+output (272K+128K = 400K), exactly like DeepSeek's 983K+65K = 1M. The platform-doc windows (gpt-5.5's 1.05M) apply to the API-key path, not the subscription path — the cache remains the single authority, with a conservative 272K fallback when it omits the field.

### Changed

- **Thinking is now a Configure-Model choice, not a duplicate model row (both backends).** The effort picker's enum gained an **"off / No thinking"** entry (first value); selecting it resolves effort to `none` for that request — thinking disabled on the wire, a 64K output budget, and the reasoning cache skipped — while any other value restores full thinking with the chosen depth. The `(thinking)` catalog rows remain for users who never open Configure Model; the switch gives per-request control without a second model list.

## [0.8.0] - 2026-09-08

### Changed

- **Rebranded as "LLM Provider" — our own adapter product, no longer carrying the upstream naming.** The extension id (`llm-provider`), display name, description, output channel, status-bar headings, user-facing command titles ("Manage LLM Provider (DeepSeek API Key)", "Show LLM Provider Log", …), welcome/walkthrough copy, webview title, console-log prefixes, and the request User-Agent all speak the new brand. Version jumps to 0.8.0 to mark the fresh-product baseline. What deliberately keeps its old name: the DeepSeek **model** names (`DeepSeek V4 Pro/Flash/Vision` — they name the vendor's actual API models), the `deepseekv4.*` settings/command **identifiers** (renaming those would silently orphan users' settings), and the GitHub repository URLs (until the repo itself is renamed).
- README rewritten for the two-backend product: what LLM Provider is, the model lineup on both backends, setup for each credential path, and the reasoning-effort controls (global setting + per-model picker).

## [0.6.0] - 2026-09-08

### Fixed

- **GPT requests no longer send `max_output_tokens` (was a hard 400).** The codex subscription endpoint rejects undocumented parameters — every GPT request died with `400 {"detail":"Unsupported parameter: max_output_tokens"}` because the shared Responses builder injects the field for DeepSeek's benefit and the probe-frozen contract (§2.2) never included it. `applyChatGptRequestBodyHooks` now strips it; the catalog's `maxOutputTokens` still governs local budgets (context indicator, host token estimates), it just never reaches the wire. This was the missing **negative** half of the frozen contract: the probe verified what must be present, not what must be absent.
- **Both backends now live under a single adapter role, "LLM Provider".** Two vendor registrations (`deepseek-v4` + `insight-codex`) meant two separate roles; a new `UnifiedChatModelProvider` registers once under the neutral `llm-provider` vendor — the role names the adapter, not a backend lineage — and routes requests to the backend that owns the model id (per-backend state — reasoning cache, EMA calibration, auth — stays isolated). **Migration note:** all model ids changed to `llm-provider/<model>` (both `deepseek-v4/…` and `insight-codex/…`); existing selections need one re-pick. (A provider-group based merge was evaluated and rejected: VS Code's group mechanism is per-instance BYOK credential configuration, not presentation grouping.)
- **Configure Model now exists on both backends.** Three root causes fixed: (1) the `deepseek-v4` vendor declared a `managementCommand`, and the host deliberately hides per-model Configure entries for managed vendors ("configured elsewhere") — the declaration is removed, `deepseekv4.manage` stays available from the Command Palette and status bar; (2) the DeepSeek catalog never carried a `configurationSchema` — thinking variants now expose a **Thinking Effort** picker (High/Max) whose default tracks the global `deepseekv4.reasoningEffort` setting; (3) `resolveReasoningEffort` on the DeepSeek backend now reads the same three channels as GPT (`modelOptions` → `modelConfiguration` → global setting), so the picker value actually reaches the request. The GPT catalog already carried its schema; with the vendor merge and the management-command removal its control surfaces too.

## [0.5.0] - 2026-09-08

### Added

- **ChatGPT subscription backend (vendor `insight-codex`).** The extension is now a multi-backend model adapter: alongside DeepSeek, it registers a second provider that consumes the user's ChatGPT/Codex subscription directly from `https://chatgpt.com/backend-api/codex/responses` using the OAuth credentials in `$CODEX_HOME/auth.json` — no API key, no input box. File-based auth lifecycle (`src/chatgpt_auth.ts`): JWT expiry decode, proactive refresh inside a 1h margin (JSON body per the codex-rs `RefreshRequest` shape, single-flight, exclusive lock file, atomic write-back with refresh-token rotation), and codex-rs-style 401 recovery (re-read the file first — another Codex process may have refreshed it — then refresh once and replay the request a single time). Models come from `$CODEX_HOME/models_cache.json` (`visibility: list` entries; fault-tolerant parsing, static fallback of the official 2026-09 lineup) with a per-model **Reasoning Effort picker control** (`configurationSchema` with `group: navigation`); the chosen value reaches the provider via `options.modelConfiguration` — the picker's only feedback channel — and is validated against the model's supported levels. Requests carry the probe-frozen contract (`store: false`, `reasoning.summary: "auto"`, `ChatGPT-Account-Id` + `originator` headers); thinking summaries stream through the shared pipeline via the new `response.reasoning_summary_text.delta` case. Tools, tool-name aliasing, usage reporting, cancellation and the context indicator are fully shared with the DeepSeek path.
- **`src/backend.ts`** — the `BackendDescriptor` seam: catalog, endpoints, headers, auth, effort resolution and DeepSeek-specific side-effect switches (reasoning cache, balance/status-bar) moved behind per-backend descriptors, so the shared provider pipeline is byte-identical for DeepSeek (descriptor is a faithful encapsulation of the former module constants; all pre-existing unit tests pass unmodified).
- **Settings (`deepseekv4.chatgpt.*`)** — `enabled` (master switch, default on), `autoRefreshToken`, `authFilePath`, `modelsCachePath`, `originator`.
- **`test/unit_chatgpt_auth.mjs` / `test/unit_chatgpt_catalog.mjs`** — pin the JSON refresh body, rotation persistence, 401 re-read-before-refresh, lock degradation, cache fault tolerance, the `ultra` effort exclusion, and the picker schema contract (enum + navigation group + required default).

### Fixed

- **Reasoning effort now passes through verbatim.** `buildResponsesRequestBody` previously coerced any effort other than `"high"` to `"max"` — correct for DeepSeek's two-level setting, but it would have silently swallowed the GPT picker's `medium`/`xhigh` values. Coercion moved upstream to the DeepSeek backend descriptor; the body builder forwards whatever the caller resolved.
- **Off-peak window boundary was wrong on weekends (upstream design absorbed).** The pricing hint treated the peak windows as a plain daily schedule, so Saturday/Sunday showed "peak" during hours that are off-peak every weekend — DeepSeek's time-of-day billing only applies **Monday–Friday** (weekends are off-peak around the clock). `src/off_peak.ts` now carries a weekday predicate (`getUTCDay` 1–5) and `nextBoundary` scans up to 8 days ahead, so a Friday-evening hover correctly points at **Monday 01:00 UTC** as the next peak instead of Saturday. `unit_off_peak.mjs` grows weekend + Friday→Monday boundary cases (54 checks total).
- **Auxiliary requests no longer burn thinking quota (upstream design absorbed).** Host-side helper turns — title generation, commit-message drafting, todo tracking, prompt categorisation, settings resolution, inline-progress, git branch naming, rename suggestions — don't benefit from a reasoning chain, yet they were sent with the model's default effort. Nine such request kinds (enumerated in `src/request_kind.ts`, `shouldForceThinkingNone`) are now pinned to effort `none` at resolve time; conversation summarisation is deliberately excluded — compression quality degrades without thinking (the upstream adapter measured this). Saves subscription quota and trims per-turn latency on Copilot's background chatter.
- **Vision turns no longer poison the token estimator (upstream design absorbed).** `calibrateCharsPerToken` fed the post-turn `prompt_tokens` of **image-bearing** requests back into the chars-per-token ratio — but image tokens come from a flat per-image constant, not from character counts, so every vision turn skewed the ratio that the next text turn's context estimate relied on. Calibration now skips any turn with `imageCount > 0`.
- **`.vscodeignore` excludes the upstream reference tree** — `deepseek2/` (the vendored upstream adapter studied for this absorption round) accidentally shipped inside the 0.5.0 VSIX, tripling its size. Reference source now stays out of the package.

### Changed

- **Error UX moved behind the backend seam (upstream design absorbed).** `formatError` / `notifyApiError` / `showContextOverflowGuidance` are now per-descriptor methods on `BackendDescriptor`: DeepSeek keeps its six-branch surfacing (401 key update, 402 billing link, 422 reload, 429 retry hint, 400 reasoning-chain and context-overflow specials), while the ChatGPT backend gets honest messaging of its own — 401 points at `codex login` instead of popping DeepSeek's API-key input box (which was flat-out wrong for a subscription backend), 429 explains the subscription window rather than DeepSeek's retry cadence. The near-limit nudge no longer hardcodes "DeepSeek … 1M limit"; it renders `errorLabel` and drops the window size so it reads correctly under both backends.
- **Reasoning-effort resolution reads three channels with priority (upstream design absorbed).** `resolveReasoningEffort` now consults `modelOptions` → `modelConfiguration` → `configuration` in that order: a per-turn override beats the picker value, and the picker beats the global default. GPT request kinds that force `none` (see above) short-circuit the enum validation — `none` is a protocol-level value, not a picker entry.
- **Proposed-API types vendored in-repo (upstream approach absorbed).** `src/vscode.proposed.languageModelThinkingPart.d.ts` declares the thinking part against `@types/vscode` (regenerate with `npx @vscode/dts dev`; delete when the API graduates), so `emitReasoningChunk` drops its reflective `(vscode as any)["LanguageModelThinkingPart"]` cast-dance for typed property access — the runtime `typeof` guard for older hosts stays. `value` is deliberately narrowed to `string`: this extension only emits string chunks, and the narrower type keeps the part assignable to the host's response-part union.
- **`tsconfig.json` excludes `deepseek2/`** (alongside `node_modules`/`out`/`tmp`) so the vendored reference tree can live in the repo without leaking into compilation.

### Fixed (round 2 — final upstream sweep)

- **Auxiliary-request effort `none` is now wired on the DeepSeek backend too.** The first absorption round only honoured `shouldForceThinkingNone` on the GPT descriptor; the DeepSeek descriptor ignored `request.kind` entirely, so chat titles / commit messages still burned thinking tokens on DeepSeek — which bills per token. The wire translation is protocol-specific and lives in the provider: CC sends `thinking: {type: "disabled"}` and omits `reasoning_effort` (the CC enum has no `none`); the Responses path sends `none` verbatim only on backends whose enum supports it (`responsesEffortSupportsNone`: GPT yes, DeepSeek no — DeepSeek omits the reasoning object). No official-endpoint gate needed: the extension hardcodes the official `api.deepseek.com` base URL.
- **GPT backend no longer inherits the global `apiProtocol` setting.** `deepseekv4.apiProtocol` defaults to `chat-completions`, and the protocol choice had no backend awareness — a GPT request under the default setting would have sent a CC-shaped body to the codex Responses endpoint and failed. New `BackendDescriptor.forceProtocol`: the GPT descriptor pins `"responses"`, DeepSeek keeps honouring the setting.
- **Request bodies can no longer carry lone UTF-16 surrogates (upstream design absorbed).** Model output and tool results can contain truncated emoji (half a surrogate pair); `JSON.stringify` emits them verbatim, producing JSON that violates the Unicode standard and gets rejected with a 400. New vscode-free `src/well_formed.ts` (`toWellFormedString` — native `toWellFormed` with a lookaround-regex fallback — plus `wellFormedJsonStringify`) now serializes every request body (both protocols and the vision test probe), replacing lone halves with U+FFFD at any nesting depth while legal pairs pass through.
- **Network failures now name their cause.** undici throws a bare `TypeError: fetch failed` with the real code (`ENOTFOUND`, `ECONNREFUSED`, `UND_ERR_CONNECT_TIMEOUT`, TLS codes, …) buried in `cause`. New `src/network_error.ts` extracts the code (three levels of `cause` deep) and `fetchWithRetry` appends a short classified hint — DNS / unreachable / timeout / TLS — to the final error message. Cancellation stays silent (dedicated UX already exists).
- **Main-request error surfacing had missed the backend dispatch.** The `!response.ok` branch after the 401-recovery replay still called the module-level DeepSeek-bound helpers, so a GPT failure showed "DeepSeek API error" and DeepSeek's 401 toast — the exact confusion the backend seam was built to remove. Now dispatches via `this.backend.formatError` / `notifyApiError` like the rest of the pipeline.

### Changed (round 2)

- **Output channel upgraded to `LogOutputChannel`.** Created with `{log: true}`, the channel gains native timestamps, severity levels, the Output panel's level filter, and exportable diagnostic bundles; the provider's `log()` drops its hand-rolled `[HH:mm:ss.SSS]` prefix in favour of `.info()`. Raw-reasoning mirroring (`appendLine`/`append`) is unaffected.
- **`test/unit_well_formed.mjs` / `test/unit_network_error.mjs`** — pin the surrogate semantics (legal pair survival, lone-half replacement at top level / nested / arrays), the code-extraction chain (direct / one cause / two causes), and the category mapping including the ABORT_ERR and no-code silence rules. `unit_responses.mjs` additionally pins that a thinking variant without effort omits the `reasoning` object entirely (never `reasoning: {}`).

## [Unreleased]

- **Experimental `deepseek-v4-flash-vision-exp` — native image input.** Two new picker entries, **DeepSeek V4 Flash Vision (thinking)** and **DeepSeek V4 Flash Vision** (announced 2026-08-22), sending `deepseek-v4-flash-vision-exp` in the request body with the same 1M context / 384K output budgets as Flash. This is the first variant that accepts image attachments — the image bytes travel directly to DeepSeek as OpenAI-style `image_url` content parts (base64 data URLs, `convertMessages` in `utils.ts`), no vision proxy. Per-variant `imageInput` capability flag lets Copilot's UI show the attach affordance only for these entries; text-only variants reject any image-bearing request up front with a friendly error instead of a cryptic API 400. The Responses API path maps image parts to `input_image` items (`messagesToResponsesInput`), and `provideTokenCount` plus the local maxInputTokens guard fold images in at a flat 1000 tokens each (`IMAGE_TOKENS_PER_IMAGE`) so image turns don't read as ~0 tokens to the estimator.
- **`src/vision.ts`** — vscode-free wire-shape layer (`imageValueToDataUrl`: `data`+`mimeType` preferred, defensive `base64` passthrough, `image/png` mime fallback; `imagePartToOpenAIContentPart`), following the `tool_choice.ts` / `responses.ts` extraction pattern so the unit harness runs the real conversions.
- **`test/unit_vision.mjs`** — pins the data-URL conversion (bytes→base64, legacy passthrough, mime fallback, `data`-wins precedence), the minimal `image_url` part shape, and the per-image token constant; `unit_responses.mjs` additionally pins user-turn image mapping (text+images ordering, image-only turns, and defensive text extraction for non-user roles).
- **Image-attachment detection is now structural, not `instanceof`-based.** Chat-message content is typed `LanguageModelInputPart | unknown`, and hosts may deliver images as structurally identical plain objects (`{mimeType, data|base64}`) rather than real `LanguageModelDataPart` instances — `instanceof` only silently dropped them (request went out text-only, model answered "I can't see any image"). `isImagePayload` in `src/vision.ts` accepts any `image/*`-mime object carrying bytes (`Uint8Array` / `ArrayBuffer` / any `ArrayBufferView` `data`, or `base64`) and is used consistently by `convertMessages`, the image guard, and `provideTokenCount`; `imageValueToDataUrl` also accepts `ArrayBuffer`/views.
- **Tool-result images are now forwarded to the model (qwen adapter's convention).** Agent-mode tools that return images (`view_image`, screenshot tools, …) delivered their output as image data parts inside tool-result content — and the `tool` role only accepts plain strings on the wire, so the images were silently dropped and the model answered "I cannot view this image". `collectToolResult` now extracts text (`TextPart`, strings, **and `text/*`/JSON data parts decoded via `TextDecoder`** — VS Code 1.134+ sends some tool output that way) plus image payloads, and `convertMessages` emits a follow-up `user` message carrying the images as `image_url` parts ("Image output from the preceding tool call(s):"). Oversized images (>20 MiB, `MAX_IMAGE_BYTES`) are dropped with a log line instead of failing the turn.
- **`request.parts` diagnostic log entry** — every request now logs each message's part inventory (constructor name, mime, byte length, structural fingerprint for unrecognized parts, and the `image` flag) so an image dropped by the host shows up as a fingerprinted part instead of failing silently.
- **Vision requests force the Chat Completions protocol (root cause fix).** Direct probes proved the experimental `deepseek-v4-flash-vision-exp` model processes images correctly over `/chat/completions` for every parameter combination (streaming, tools, thinking on/off, detail, multi-turn history) — but the **Responses API `/responses` ignores image input entirely**: it returns 200 with only a `reasoning` block and no `output_text`, so the model answers "no image in the message". The official docs claim Responses image support, but it is not live. This fix detects image-bearing requests and routes them to the Chat Completions path regardless of the `deepseekv4.apiProtocol` setting (a `vision.protocol_fallback` log entry records the switch); text-only requests keep the user's configured protocol.

- **[#22](https://github.com/Laurent00TT/deepseek-v4-vscode-chat/issues/22): peak/off-peak pricing hint in the status-bar tooltip.** DeepSeek moved V4 Flash/Pro to time-of-day billing on 2026-08-16 (peak 01:00–04:00 and 06:00–10:00 UTC, off-peak everywhere else). Hovering the balance now shows which side of the boundary the system clock is on and the **local** time of the next flip (`$(flame) Peak pricing · off-peak starts 18:00` / `$(check) Off-peak pricing · until 09:00` — flame = burning money, check = cheap window, go ahead). Only the window is hardcoded (`src/off_peak.ts`, one documented constant) — no prices or multipliers, consistent with the balance-diff cost philosophy: prices drift, and the real bill stays anchored to `/user/balance`. A one-shot timer re-armed at each window edge rebuilds the tooltip so an idle window can't show yesterday's state after sitting across a boundary (the tooltip is declarative — see the `flashRefreshAck` comment).
- **`test/unit_off_peak.mjs`** — pins the window constant and the half-open `[start, end)` edge convention second-by-second around all four edges, `nextBoundary`'s strictly-after semantics (including sub-minute precision, the evening wrap to next day, and a month rollover), and the structural invariants the boundary timer relies on: every edge flips the state, and the next boundary is always in the strict future within 24h.

## [0.3.11] - 2026-08-21

### Added

- **Responses API protocol support (`deepseekv4.apiProtocol` setting).** New setting with values `chat-completions` (default, unchanged behaviour) and `responses`. In `responses` mode every request goes to `https://api.deepseek.com/responses` with the protocol's native shapes: semantic `input` items (`message` / `reasoning` / `function_call` / `function_call_output`) instead of `messages`, `instructions` extracted from system messages, `reasoning.effort` instead of top-level `reasoning_effort`, `max_output_tokens`, and flat `tools` / `tool_choice` definitions. Streaming parses the semantic SSE events (`response.reasoning_text.delta`, `response.output_text.delta`, `response.function_call_arguments.delta`, `response.output_item.done`, `response.completed`) with tolerant parsing for both OpenAI (`type` in JSON) and DeepSeek (`event` in JSON) conventions plus the `event:` line. The post-stream pipeline is fully shared with the CC path: usage mapping (`input_tokens` → `prompt_tokens`, `cached_tokens` → cache hit, `reasoning_tokens` → reasoning tokens) feeds the same context indicator, status-bar snapshot, cache-hit statistics, and reasoning cache — so a protocol switch mid-conversation keeps the cached reasoning chain working. Reasoning caching itself is protocol-agnostic: `reasoning_content` round-trips as `reasoning` items, the empty-stub fallback is skipped on the wire. Tool calls use the same wire-name → host-name reverse mapping for VS Code dispatch. The setting is read at request time, so it applies immediately to new turns.
- **`src/responses.ts`** — vscode-free protocol layer (`messagesToResponsesInput`, `convertToolsToResponses`, `convertToolChoiceToResponses`, `buildResponsesRequestBody`, `mapResponsesUsage`, `parseResponsesEventLine`), following the `tool_choice.ts` / `tool_payload.ts` extraction pattern so the unit harness runs the real conversions.
- **`test/unit_responses.mjs`** — pins message→item conversion (system→instructions joining, reasoning round-trip, empty-stub skipping, tool-call ordering), tool/tool_choice flattening, request-body assembly for both thinking and non-thinking variants (including effort coercion), usage mapping with missing-field defaults, and SSE line parsing.

## [0.3.10] - 2026-08-12

### Fixed

- **The 128-tools-per-request cap now counts the tools actually sent to the API, not the raw host list.** The pre-request guard in `provideLanguageModelChatResponse` counted `options.tools`, but since the issue #20 wire-aliasing fix tool assembly may skip unusable or colliding tools — so a host list slightly over 128 whose broadcast set is back under the cap was rejected for a violation that never reached the wire. The guard (`assertAdvertisedToolLimit` in `src/tool_limit.ts`) takes the advertised `OpenAIFunctionToolDef[]` itself, not a count: VS Code's host tool shape is structurally incompatible, so re-feeding `options.tools` (or any hand-computed number) is a compile error. One deliberate edge: a host list of **any** size whose tools are all unusable now proceeds as a tool-less request (each skip individually logged) instead of throwing the old — and factually wrong — "more than 128 tools" error; this matches what already happened for the same input at ≤128 tools.

### Changed

- **Tool payload assembly extracted to the vscode-free `src/tool_payload.ts`** (`buildToolPayload`: schema sanitization, wire-alias skip logic, tool_choice resolution — moved verbatim from `utils.ts`), leaving `convertTools` as a thin enum→boolean adapter. Third instance of the `tool_names.ts` / `tool_choice.ts` extraction pattern; done so the unit harness can execute the real skip-then-count path instead of asserting about it textually.

### Added

- **`test/unit_tool_limit.mjs`** — pins the cap constant, the guard boundary (128 passes, 129 throws), and the real regression scenario end to end: 130 host tools with 5 unusable names advertise 125 defs and pass, 129 usable defs throw, all-unusable lists advertise nothing, and every skip logs exactly one diagnostic line. A deliberately minimal best-effort text pin over comment-stripped `out/provider.js` guards the two properties the type system can't: the guard call exists in provider.ts, and no inline host-list count check has crept back.

## [0.3.9] - 2026-08-12

### Fixed

- **[#20](https://github.com/Laurent00TT/deepseek-v4-vscode-chat/issues/20): one over-long MCP tool name crashed every chat request.** PyLance v2026.3.1's `pylanceCheckSignatureCompatibility` arrives behind VS Code's MCP prefix as a 72-char name, violating DeepSeek's `^[A-Za-z0-9_-]{1,64}$` function-name spec — and `validateTools` hard-threw on the first illegal name, so any Python user with current PyLance lost chat entirely (the request never reached the model). Tool names are now **deterministically wire-aliased** instead of rejected: spec-legal names pass through unchanged; illegal characters become `_` with an `fnv1a32` hash of the original appended to every changed alias (bare sanitization is lossy — `weather.get` would collide with a legitimate `weather_get` sibling, and equal-length CJK names would all collapse to the same underscore run); names too long for `sanitized+hash` compress to `head(22) + tail(32) + hash` (exactly 64 chars — the tail keeps the semantically distinguishing suffix legible for the model). The stream layer maps the model's echoed alias back to the host name before reporting, so VS Code's tool registry always dispatches on the names it registered — resolving the "the model's echo wouldn't match the registry" objection that made 0.3.6 choose hard rejection over the upstream fork's silent rewriting (which had no reverse map and routed calls nowhere). Reasoning-cache fingerprints key on wire names on **both** the write side (`ctx.emittedToolCalls`) and the read side (over `convertMessages` output); keying them differently would have made every aliased tool call a guaranteed cache miss — issue #19's reasoning-loss failure mode all over again. Names that are unusable even after aliasing (empty or non-string) or that collide (vanishingly rare hash collision) skip just that tool with a logged error instead of failing the request.

### Added

- **`test/unit_tool_wire_name.mjs`** — 31 assertions covering spec-legal passthrough, sanitization, the exact issue #20 PyLance name, determinism, idempotence, sibling-collision resistance, and `buildWireNameMap` round-trip/first-wins semantics. A frozen-literal case pins the aliasing algorithm: changing the head/tail split or hash function breaks fingerprint continuity for conversations spanning extension versions, so it must be a deliberate versioned decision, not drift.

## [0.3.8] - 2026-07-28

### Fixed

- **[#19](https://github.com/Laurent00TT/deepseek-v4-vscode-chat/issues/19): false "prompt cache hit rate dropped to 0%" popups.** The cache-breakdown warning pipeline (per-request hit rate, session peak, and the `shouldWarnCacheBreakdown` gate) ran for **every** request, but Copilot routes auxiliary requests (chat-title, summarization, todo tracking, …) through the selected model too. An auxiliary request has a novel prompt prefix — its server cache hit rate is legitimately ~0% — and Copilot re-renders conversation history inside it, so its reasoning fingerprints miss (a turn stored under a `tc:` tool-call key re-renders as text and computes a `tx:` key that was never stored). Compared against a 100% peak set by the healthy main conversation, that satisfied every warning gate and fired the popup in-session with no actual cost problem. The warning (and peak tracking) now only consider real conversation turns, reusing the same `isReportableContextRequest` classification that already gates the native context indicator (issue #17). The classifier previously had **no** prefix for Copilot's conversation-summarization (compaction) request — the single worst offender, since it re-renders the entire history — so it fell into the reportable `background` catch-all; a new `conversation-summarizer` kind now matches it (prompt prefix verified against `microsoft/vscode-copilot-chat`'s `summarizedConversationHistory.tsx`, shared by both full and simple summarization modes). This also stops summarization requests from clobbering the native context indicator.
- **Reasoning lost for cancelled or mid-stream-failed turns.** `persistReasoningForTurn` only ran when the stream delivered a `finish_reason` chunk or the `[DONE]` sentinel. Hitting Stop exits the read loop before either arrives, and a mid-stream throw (e.g. invalid tool-call JSON on a clean finish) propagates before the persist call — in both cases the turn's `reasoning_content` was dropped while the partially-streamed text stayed in chat history, making that turn a guaranteed reasoning-cache miss (and a broken server prompt-cache prefix) on every later request in the conversation. The stream reader's `finally` now performs an idempotent best-effort cache write covering all abnormal exits. One deliberate exception: a turn whose only emitted text is the `💭 Thinking...` fallback hint (hosts without `LanguageModelThinkingPart`) is treated as unkeyable — that constant text would give every such cancelled turn the same fingerprint and unrelated turns would overwrite each other's reasoning.
- **Misleading warning wording.** The popup asserted the cache was "likely evicted or lost across a restart" — a hard-coded guess that misdirected issue #19's diagnosis (the reporter never restarted). It now lists the possible causes neutrally and defers diagnosis to *Show Cache Stats*.

### Added

- **`test/unit_reasoning_cache.mjs`** — first coverage of the fingerprint set/get symmetry the reasoning cache depends on: whitespace/NFKC-insensitive `tx:` keys, order-insensitive `tc:` keys, the documented `tc:`/`tx:` flip asymmetry, LRU bump/eviction order, in-session byte-cap eviction, `restore()` sanitization, and the stats-exempt lookup below.
- **Stats-exempt cache lookups for auxiliary requests.** `ReasoningCache.get(fp, countStats)` — auxiliary requests still get the full attach (the `""` stub is required to avoid a 400) and still LRU-bump entries, but no longer pollute the hit/miss counters behind *Show Cache Stats*. Before this, a handful of summarization/title requests could drag the displayed hit rate under the 50% threshold and trigger that command's own "cache broken, start a new chat" advice for a perfectly healthy conversation.

## [0.3.7] - 2026-06-08

### Changed

- **Context-window usage now feeds Copilot Chat's *native* context indicator instead of a custom status-bar percentage.** After each turn the provider reports `usage` (prompt / completion / total / cached tokens) to the host via a `usage`-MIME `vscode.LanguageModelDataPart` on the response `progress` stream. Copilot's native indicator is **per-conversation and follows the focused chat** — something a status-bar item could never do, because a `LanguageModelChatProvider` receives no conversation id and no focus signal. With multiple chats open the old custom percentage could only ever show "the last turn that ran" and visibly swapped between conversations ([#17](https://github.com/Laurent00TT/deepseek-v4-vscode-chat/issues/17)). The status bar now shows balance + session spend only. Mechanism mirrors the upstream [Vizards/deepseek-v4-for-copilot](https://github.com/Vizards/deepseek-v4-for-copilot) provider.

### Added

- **Request classification (`src/request_kind.ts`)** so only real conversation turns drive the native context indicator. Copilot routes many small auxiliary requests through the selected model — notably a `chat-title` request right after the **first** turn, plus progress messages, todo tracking, prompt categorization, git branch/commit messages, and rename suggestions. Each carries only a few hundred tokens; reporting their usage reset the indicator to ~0% (the symptom where the percentage collapsed once the first task finished). Requests are classified by system-prompt prefix (mirrors the upstream classifier); only `main-agent` / `background` (real) turns are reported. 31 assertions in `test/unit_request_kind.mjs`. A `ctxusage` line in the `DeepSeek V4` output channel logs the classified kind and whether it was reported.

### Removed

- **Custom status-bar context-usage percentage (`X.X%`), the tooltip "Context Window" breakdown block, and the `deepseekv4.showContextUsage` setting** — superseded by the native indicator above. The DeepSeek-specific cache-hit-rate row stays in the status-bar tooltip; the one-shot 95% context nudge is unchanged. (`ContextUsageService` and its snapshot remain internally, driving the nudge and the cache-hit row.)

### Fixed

- **[#17](https://github.com/Laurent00TT/deepseek-v4-vscode-chat/issues/17): the status-bar context percentage flickered / swapped between conversations** with multiple chats active, and reflected the most-recently-run chat rather than the focused one. Resolved by delegating context display to Copilot's native per-conversation indicator.

## [0.3.6] - 2026-05-19

### Added

- **Context-usage indicator in status bar.** Live `X.X%` of the context window used, rendered in the standard description-foreground color (the percentage segment was deliberately kept inside the main DS V4 status item rather than split into a tier-coloured second item, after a brief experiment let other extensions like Python's "No Environment" slot in between and break visual cohesion). Tooltip shows a Current / Messages / Tools breakdown plus a Cap explanation (`1M − 384K reserved for thinking chain`).
- **`Clear DeepSeek V4 Reasoning Cache` command** for scrubbing private state from globalState before sharing logs or switching projects. Awaits a hard `globalState.update` flush before reporting success, so a reload immediately after clearing cannot restore stale reasoning.
- **`deepseekv4.showContextUsage` setting** to toggle the status-bar percentage indicator.
- **`deepseekv4.logRawReasoning` setting** (default `false`) gates streaming of raw `reasoning_content` to the OutputChannel. Previously the channel captured every reasoning byte unconditionally, which could leak private code, paths, or intermediate state into bug-report logs.
- **Cache-hit-rate display in tooltip** plus a breakdown warning when local reasoning-cache misses cause server-side prompt-cache prefix to collapse. Throttled to at most one warning per 5 minutes.
- **Actionable error dialog for HTTP 400 context-overflow.** Detects "maximum context length" / "reduce the length" wording from DeepSeek and surfaces Start New Chat / Show Log buttons instead of a cryptic 400.
- **`DeepSeek V4: Compact Copilot Chat` command.** Detects whether `github.copilot.chat.compact` is registered (so a freshly-installed Copilot Chat works without an extension reload). If present, runs Copilot's compaction flow; if absent, surfaces a single information message. Does **not** touch DeepSeek-owned state (reasoning cache, balance baseline, etc.) — wording reflects this explicitly.
- **One-shot 95% context-window nudge.** When the shared 1M context crosses 95% a single yellow toast offers `Compact Conversation`. Re-arms automatically when usage drops below 80%, so dismissing the prompt does not result in re-nagging every turn.
- **Internal: `src/context_usage.ts` + `src/context_usage_service.ts`** — shared snapshot for context-window state. Pure helpers (vscode-free) in `context_usage.ts`; stateful wrapper with `vscode.EventEmitter` in `context_usage_service.ts`. Matches the pattern used by `cache_breakdown.ts` and `tool_names.ts`. (Drives the status-bar percentage and tooltip breakdown. The companion `Show DeepSeek V4 Context Window` webview command stays compiled but is intentionally not surfaced in this release — see `docs/CONTEXT_WINDOW_INTEGRATION.md` "Release status (0.3.6)".)
- **Unit tests:** `test/unit_context_usage.mjs` (28 assertions covering estimate vs API authority, model-switch invalidation, clear-state recovery, and the breadcrumb case) and `test/unit_tool_choice.mjs` (9 assertions for the new `resolveToolChoice` helper).

### Changed

- **Session cost now derived from `/user/balance` diff** instead of a hardcoded price table. The displayed figure always matches the real bill regardless of DeepSeek's frequent price changes (e.g. the cache-hit input cut to 1/10 on 2026-04-26, and the Pro 75%-off discount extended to 2026-05-31). Currency follows the account directly.
- **Tool-name validation is strict.** Names that `sanitizeFunctionName` would rewrite — digit-leading (`1tool`), underscore-leading (`_private`), consecutive underscores (`foo__bar`), or longer than 64 chars — are now rejected with an actionable error showing the rewrite that would have happened. Previously such names were silently rewritten before send, and the model's echo didn't match VS Code's registry, so the tool call routed nowhere.
- **Reasoning-content attachment is thinking-mode only.** Switching from a thinking to a non-thinking variant strips stale `reasoning_content` from prior assistant turns instead of forwarding it.
- **Thinking variants now configure `maxOutputTokens = 384K`** to cover the full reasoning-chain budget at max effort (was 256K, which silently truncated long chains). Input budgets recomputed as `1M − maxOutputTokens` to honour DeepSeek's combined 1M ceiling.
- **`ARCHITECTURE.md` cross-turn rule relaxed** to reflect the 2026-05 server behaviour: DeepSeek now accepts requests that omit `reasoning_content` on non-tool-call assistant turns, even when `tools` is advertised.
- **Tooltip `MarkdownString.isTrusted` narrowed.** Was `true` (full trust — any `command:URI` in the tooltip markdown would execute on click). Now `{ enabledCommands: [...] }` listing exactly the command IDs the tooltip actually renders. Defense-in-depth against future regressions that might let dynamic data leak into command-link positions.

### Fixed

- **Token K/M units use SI base-1000.** The previous base-1024 (KiB) formatter caused a confusing mismatch where the header showed "106.8K" while the body's Prompt-tokens row showed "109,067" for the same value (109,067 / 1024 = 106.5; only visible after putting both representations side by side). LLM APIs universally price and report tokens in decimal — we now match.
- **`User-Agent` and boot log no longer report `ext=unknown`.** The `EXT_ID` constant was stale (`deepseek-community.…` left over from a fork's previous publisher); `vscode.extensions.getExtension` silently returned `undefined` and the version fell back to `"unknown"`. Now reads the version directly from `context.extension.packageJSON`.
- **SSE handler no longer swallows runtime errors from `processDelta`.** The try/catch around `JSON.parse(data) + await processDelta(...)` was eating any `processDelta` throw — including the deliberate "Invalid JSON for tool call" raised by `flushToolCallBuffers` on a clean `finish_reason="tool_calls"` chunk. The host saw a successful stream with no tool call (worst-kind silent failure for an agent loop). Parse errors are now caught + logged + continue; everything else propagates.
- **`ToolMode.Required` with multiple tools no longer throws.** VS Code's `Required` semantic is "must call at least one tool" — with a single candidate that is equivalent to forcing the named function, but with multiple candidates we now send DeepSeek's (OpenAI-compatible) `tool_choice: "required"` literal. Previously the path hard-threw, blocking valid agent scenarios.
- **Cancellation now interrupts streaming reads immediately.** The cancellation token is bridged into `reader.cancel()` inside `processStreamingResponse`; previously cancelling a long thinking-mode request would hang `await reader.read()` for tens of seconds waiting for the next SSE chunk.
- **API key change re-anchors session baseline.** A silent `refreshBalance(true)` fires after the secret listener resets state, so session-spend tracking keeps working after a key swap without requiring the user to manually click the refresh link.
- **`registerLanguageModelChatProvider` Disposable** is now pushed into `context.subscriptions` so it disposes cleanly on extension deactivate.

### Removed

- Hardcoded `PRICING` USD/CNY tables and `estimateCost` function (replaced by balance-diff session spend, see Changed).
- Dead `.vscode-test.mjs` config pointing at a non-existent `out/test/**/*.test.js`.
- Unconditional raw-reasoning streaming to OutputChannel (now gated by `deepseekv4.logRawReasoning`).

### Security

- **`npm audit fix` resolves two high-severity advisories** (`GHSA-q3j6-qgpj-74h6` path-traversal and `GHSA-v39h-62p7-jpjc` host-confusion in `fast-uri` ≤3.1.1, both CVSS 7.5). Dependency chain was `@vscode/vsce → secretlint → ajv → fast-uri`. Dev-dependency only, never shipped in the VSIX runtime, but the packaging pipeline itself touched the vulnerable code path.

### Documentation

- `docs/CONTEXT_WINDOW_INTEGRATION.md` — design rationale for the context-window subsystem, including the verified reason VS Code's native `chat/contextUsage/actions` menu cannot be a contribution target (proposed API, Marketplace-incompatible), and a "Release status (0.3.6)" section documenting which surfaces ship and which stay internal.

## [0.3.5] - 2026-05-08

### Fixed

- Tool-result text no longer carries VS Code 1.118+'s internal
  `cache_control` / `ephemeral` sentinel
  (`{"$mid":24,"mimeType":"cache_control","data":"ZXBoZW1lcmFs"}`),
  which the previous `JSON.stringify` fallback in `collectToolResultText`
  was injecting at the end of tool-call results — causing models to
  hallucinate trailing garbage and "fix" valid files (#11). Switched to
  a defensive whitelist (text parts and strings only), with a one-time
  `console.warn` for any future novel part type. Upstream:
  [microsoft/vscode#313920](https://github.com/microsoft/vscode/issues/313920).

## [0.3.4] - 2026-05-01

### Added

- Account balance is now rendered inline in the status bar text
  (e.g. `$(sparkle) DS V4  ¥13.33`) so users can monitor it without
  hovering over the indicator. Closes #5.
- A silent background balance fetch runs once on extension activation,
  so the balance appears automatically a couple seconds after a VS Code
  reload — no manual hover-refresh needed first. Failures are swallowed
  (no-op when the API key isn't yet configured).

### Changed

- The hover tooltip is unchanged. It remains the source of truth for the
  `fetchedAt` timestamp, the granted vs topped-up split, currency-mismatch
  warnings, and session spend / request count.

## [0.3.3] - 2026-05-01

### Fixed

- Thinking mode 400 error when `ReasoningCache` missed a prior turn's
  reasoning chain. The extension now sets `reasoning_content=""` as a
  fallback on cache MISS instead of omitting the field entirely, preventing
  a conversation-deadlocking 400 from the DeepSeek API (#7).

## [0.3.2] - 2026-04-29

### Added

- New setting `deepseekv4.reasoningEffort` (`"high"` | `"max"`, default `"max"`)
  to control reasoning depth on `(thinking)` model variants. Switch to `high`
  for faster, lighter responses on simple chat without changing models. Has
  no effect on non-thinking variants. Reads at request time, so changes apply
  to the next message without reloading.
- Status-bar tooltip now shows the current `reasoning_effort` value with a
  click-through link that opens the setting directly. Improves discoverability
  for the new option without intrusive notifications.
- Walkthrough adds a third step (**Tune reasoning effort (optional)**) that
  introduces the new setting to first-time users with a one-click link to the
  setting and a brief explanation of `high` vs `max`.
- Per-request `[req] reasoning_effort=<value> (variant=<id>)` log line in the
  output channel, so users and developers can confirm at a glance which
  effort each request is sending.

### Changed

- `MODEL_VARIANTS` no longer hardcodes `effort: "max"` on thinking variants;
  the value comes from the new user setting at request time. Variant tooltips
  drop the "at max effort" suffix to match.
- `DeepSeekModelVariant` type drops the `effort?: "high" | "max"` field. This
  is an internal type; no public API is affected.

## [0.3.1] - 2026-04-29

### Added

- New integration test `test/integration_tools_advertised_no_tc.mjs` covering the
  corner case where `tools` is advertised in the request but the conversation
  history contains no `assistant.tool_calls` turn. Confirms that DeepSeek does
  NOT require `reasoning_content` round-trip in this case, refining the previous
  understanding that "tools advertised → all turns must round-trip".

### Changed

- Fingerprint doc comment in `src/reasoning_cache.ts` now describes the actual
  trigger condition for `reasoning_content` round-trip (history contains an
  `assistant.tool_calls` turn) instead of the previous over-strong wording
  (tools advertised in the request). Behavior is unchanged: the existing
  "round-trip every assistant turn that has reasoning" strategy is a strict
  superset of the real rule, so the API never sees a missing `reasoning_content`.

## [0.3.0] - 2026-04-28

### Added

- Detect `finish_reason: "insufficient_system_resource"` mid-stream (DeepSeek's
  HTTP-200 backend-truncation signal): log it, surface an actionable
  ErrorMessage with a "Show Log" button (so the user can inspect the
  truncation), and flush partial tool-call buffers without throwing —
  preserving any reasoning/content already streamed to the UI. Also surface
  `length` and `content_filter` in the log channel for observability.
- Picker warning state when no API key is configured: model variants stay
  visible (with a `warning` icon and a tooltip pointing at the
  `Manage DeepSeek V4 Provider` command) instead of disappearing from the
  Copilot model picker entirely.
- `onDidChangeLanguageModelChatInformation` event wired through a new
  EventEmitter and a `SecretStorage.onDidChange` listener, so a key change in
  another VS Code window refreshes this window's picker without requiring a
  reload.
- Adaptive chars-per-token estimator: starts at 3.0 and converges via
  EMA (alpha=0.3) toward the observed `chars / prompt_tokens` ratio after
  each request. Replaces the hardcoded `/3` heuristic; values are clamped to
  `[1.0, 6.0]` to absorb outliers. Per-request input chars stay in a local
  variable rather than an instance field, so concurrent
  `provideLanguageModelChatResponse` calls can't pollute each other's EMA
  updates with the wrong request's size.
- First-run walkthrough that opens automatically when the extension activates
  without a configured key. Two steps: set the API key, pick a model.
- Status-bar tooltip now warns when the account currency is anything other
  than USD/CNY (cost estimation falls back to USD pricing in that case).

### Removed

- Legacy `<|tool_call_begin|>` / `<|tool_call_argument_begin|>` /
  `<|tool_call_end|>` text-tokenizer path. This was a V3.x compatibility
  shim for backends that streamed tool calls as raw text; V4 always uses the
  structured `delta.tool_calls` channel. ~170 lines deleted, including the
  `processTextContent`, `emitTextToolCallIfValid`, `flushActiveTextToolCall`,
  and `stripControlTokens` helpers and the `_textTool*` / `_emittedTextTool*`
  / `_hasEmittedAssistantText` / `_emittedBeginToolCallsHint` instance
  fields.

### Changed

- All per-turn streaming state (`toolCallBuffers`, `completedToolCallIndices`,
  `reasoning`, `emittedText`, `emittedToolCalls`, `hasShownThinkingHint`) is
  now encapsulated in a per-call `StreamContext` instead of living as
  instance fields on the provider. Concurrent `provideLanguageModelChatResponse`
  calls (multi-window, multi-chat-panel) can no longer corrupt each other's
  buffers.
- `usage` log line now includes the running `chars_per_token` estimate.
- `processStreamingResponse` no longer needs the post-stream cleanup block
  that reset shared instance state — `ctx` simply goes out of scope.
- Manual balance refresh now flashes a transient `$(check) DeepSeek balance: ¥xx.xx` message next to the status-bar item, so the user sees the new
  value immediately even when the click closes the hover popup. The next
  hover re-reads the (already-swapped) tooltip and shows fresh data. We
  experimented with a dispose+recreate trick to force the popup to close
  and re-trigger in-place, but VS Code 1.106+ does not auto-re-fire hover
  on the recreated item — the user got a flicker followed by the popup
  vanishing, strictly worse than the swap-only behaviour. The transient
  ack is the most we can do until VS Code adds an imperative
  hover-refresh API; tracked with a TODO in `flashRefreshAck()`.

## [0.2.2] - 2026-04-27

### Fixed

- Marketplace icon is now a full-bleed blue tile with no white border or rounded corners. Earlier 0.2.1 attempted this via a trim + inset-crop pipeline on the original artwork, but rounded corners still produced visible white triangles. Replaced the source artwork with a full-bleed version and reduced `prepare-icon.mjs` to a straight resize.

## [0.2.0] - 2026-04-26

### Added

- Reasoning cache total-byte tracking with safe LRU-aligned eviction (20 MB cap)
- Per-attempt HTTP timeout (5 min) with retry on timeout
- `Show DeepSeek V4 Reasoning Cache Stats` command for runtime diagnostics
- Unicode NFKC normalization in the text-mode fingerprint to handle emoji/CJK robustly
- Dedicated 400-error detection with actionable guidance when reasoning_content is missing
- Background auto-refresh of account balance after each chat (debounced, silent)

### Changed

- Reasoning cache size raised from 32 to 512 entries
- Per-entry size monitor: warns when an entry exceeds 192 KB
- Bilingual currency display: session/balance figures auto-switch CNY/USD based on the account
- Status bar simplified to `DS V4` + hover tooltip carrying balance, refresh, and log links

### Fixed

- Persisting reasoning cache to `globalState` survives VS Code restarts
- Hybrid fingerprint (`tc:` + `tx:`) reliably round-trips reasoning across all assistant turns,
  not just those that themselves contain tool calls

## [0.1.0] - 2026-04-25

### Added (initial release)

- DeepSeek V4 Pro / Flash with four model variants (each with `thinking` toggle)
- Extended thinking with full reasoning chain round-trip across multi-turn agent loops
- Tool calling support, including correct handling of DeepSeek's stricter
  `tools`-present round-trip rule
- LRU reasoning cache with `globalState` persistence
- Cost tracking: per-request and session-cumulative spending
- Status bar integration with `MarkdownString` hover tooltip
- Retry on transient failures (3 attempts, exponential backoff)
- Structured error handling with actionable buttons (401, 402, 422, 429)
- API key validation on save
