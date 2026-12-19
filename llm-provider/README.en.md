[中文](README.md) | English

# LLM Provider

One VS Code language-model provider for DeepSeek, ChatGPT subscription models, Qwen, GLM, and Gemini. Open **LLM Provider：设置后端** (`llmProvider.setup`) after installation; the bilingual page follows the VS Code display language by default and lets you switch language manually.

> **Community and service-policy notice:** Our own code and MIT-derived adapter code use MIT. Forks, modifications, redistribution and contributions are welcome; review, merging and maintenance have no guaranteed turnaround. This product targets VS Code. The existing Gemini subscription OAuth/BAIC channel and local bridge are high-risk experimental implementations, **not official `agy` CLI/ACP integrations**, and are not recommended for use. We do not guarantee compliance, freedom from suspension or lossless model capabilities. Google's [terms, section 6](https://antigravity.google/terms/) distinguish supported official-agent frontends/delegation from prohibited credential reuse, raw model proxies and sharing individual entitlements. Check applicable terms and leave `llmProvider.gemini.subscription.enabled` and `llmProvider.gemini.subscription.localBridge.enabled` off when not using that experimental channel. API access is separate from subscription access.

The experimental channel no longer bundles OAuth client credentials. If you are authorized and still choose to enable it, set `LLM_PROVIDER_GEMINI_OAUTH_CLIENT_ID` and `LLM_PROVIDER_GEMINI_OAUTH_CLIENT_SECRET` before launching VS Code. An optional second client uses `LLM_PROVIDER_GEMINI_OAUTH_ALT_CLIENT_ID` and `LLM_PROVIDER_GEMINI_OAUTH_ALT_CLIENT_SECRET`. This only configures a client; it does not grant Google's authorization or override service terms.

Command titles and native settings descriptions are Chinese by default, including in an English editor. Search the Command Palette for LLM Provider, Qwen or GLM. Management pages and model effort labels still support `llmProvider.uiLanguage: en`. To open this bundled document offline, run `llmProvider.openEnglishReadme`; the release notes command is `llmProvider.openEnglishChangelog`.

## Backends

- **DeepSeek** keeps the established API-key, balance, reasoning-cache, Chat Completions/Responses, tool, image, and usage behavior.
- **ChatGPT** reads the Codex OAuth account and model catalog. It never asks for an API key and keeps its Responses protocol and refresh lifecycle isolated from DeepSeek.
- **Qwen** is opt-in and defaults to China Token Plan. China/international Coding Plan, China/international standard API, and custom OpenAI-compatible connections remain available. Every connection/endpoint owns its credential, discovery cache, user model definitions, overrides, and usage state; there is no automatic billing-channel fallback.
- **GLM** is opt-in and defaults to China Coding Plan. Model Management configures China/international Coding and standard endpoints, custom URLs, OpenAI/Anthropic protocols, model IDs, reasoning, vision, and custom models. Account usage, price estimates, diagnostics, replay, and optional MCP definitions are included.
- **Gemini** is opt-in and uses a Google AI Studio API key. It speaks the official GenerateContent streaming REST endpoint directly (no OpenAI-compatibility layer), ships a built-in catalogue of current-generation models, and supports custom model entries and thinking levels. **Gemini: Set API Key** validates against `models.list` before saving; **Gemini: Test Connection** lists the models your key can reach.
- **Gemini subscription** (`llmProvider.gemini.subscription.enabled`) is opt-in: Google-account login (Code Assist), a union catalogue (curated seeds ∪ the server picker table from `fetchAvailableModels` ModelDetails — display names, context windows, capabilities — ∪ live quota buckets for quota notes and wire variants, including Claude-class models), the quota view and the diagnostics report. **Generation rides the BAIC consumer door** (`daily-cloudcode-pa.googleapis.com/v1internal`) — the host the local Antigravity language server was verified streaming on for a seatless consumer account (2026-10-16 logs: streamGenerateContent answered with ResponseIDs); the Code Assist seat door and the flat model path remain recorded fallbacks. `llmProvider.gemini.subscription.experimentalGeneration` (default on) can gate generation back to diagnostics-only.

Qwen, GLM and Gemini switches require a window reload because they change the registered picker catalog. Their management commands remain available while disabled.

## GPT accounts and conversation bindings

Open **GPT：管理订阅账号和会话绑定** in the Command Palette or use the account link in the GPT quota tab. The built-in profile follows `CODEX_HOME` or the user-level auth and catalog paths, never repository settings. Add a login through the official Codex CLI in a trusted local window, or mount an existing trusted Codex home with file-based subscription auth. Keyring-only logins are not readable. On Windows, new profiles live under `%LOCALAPPDATA%\llm-provider\codex-homes`. Treat these directories like passwords.

Changing the default affects new conversations across windows in the same VS Code profile. Viewing another profile's quota does not switch routing. Send a request on the original account before switching to bind an older chat. Stop the agent before rebinding; check the timestamp, model and `[gpt.account] session=` short code. Rebinding can send the entire history and attachments to the target account. With multiple profiles, requests without a conversation ID fail closed. A missing entitlement or exhausted quota never triggers account rotation. The same identity can be recovered from another mounted directory. Select an account directly to change the default; Advanced management retains directory and binding actions. For an unavailable identity or a confirmed pre-generation HTTP quota rejection, explicitly choose a destination to continue. No automatic rotation or stream replay. Unmounting retains the login. Only separately managed logins offer confirmed logout.

Quota and model availability are separate. The adapter restores the original login before checking that account's catalog. On Windows, a trusted local workspace can refresh a missing model via the signed Codex desktop CLI for extension-created homes without custom configuration. For other mounted homes, use Advanced management to refresh the catalog manually.

## GPT transport

**1.5.109 — Clear upstream safety-policy errors.** OpenAI cybersecurity (Daybreak) and content-policy refusals are surfaced as explicit `Blocked` policy errors with actionable guidance rather than generic mid-stream failures, and immediate identical host retries after a zero-output refusal are short-circuited (15s sliding / 30s max) while rephrased turns, model changes, or account switches proceed immediately.

GPT function tools allow omitted optional arguments. For example, `create_session` need not specify a workspace or context tier, and `write_agent` should use only one recipient selector. The host still validates arguments, model access and supported context tiers.

Choose **Ultra** in the reasoning picker on models that advertise it. Ultra maps to the catalog's multi-agent effort and encourages the main agent to delegate independent work when permitted and supported by the host. It does not force delegation, select a child model, or imply Fast speed. Parallel work can consume additional quota.

The GPT tab separates the request and routing hint, terminal `service_tier`, and observed throughput for the last conversation call across windows on the same account. `priority` / `fast` report Fast, `default` / `standard` report Standard, `flex` reports Flex, and missing or `auto` is inconclusive. Observed speed never changes a receipt or establishes billing. The tab also shows a local estimate for system instructions and the per-lane `previous input − cached` gap across verified append-only continuations.

To compare speeds, alternate Standard and Fast on similar tasks within 30 minutes. Choose `llmProvider.chatgpt.transport: websocket` for optional server timing and check the actual transport. WS divides total output tokens (including reasoning and tools) by validated engine generation time. HTTP estimates sustained text arrival only when reasoning tokens can be subtracted and no tools were emitted. End-to-end rates include waiting. No benchmark requests are sent automatically.

The baseline needs three comparable Standard requests with Standard receipts. Three comparable Fast requests also enable a group median ratio. Matching requires the same model, effort, transport and output types, similar input and measured output lengths and cache fractions, and no retries.

GPT subscription requests (HTTP and WebSocket) place system instructions as the leading `developer` message inside `input`—matching Codex—and send `x-codex-routing-hint`, keeping system instructions eligible for prefix caching. Local token estimation no longer double-counts tool schemas or blocks near-limit turns and compaction based on a skewed cross-session char ratio.

For GPT models with Fast support, choose **Standard** or **Fast** (higher usage) under **Speed** on the model card. VS Code pairs the standard and `-fast` entries from the same vendor when both are visible. Older hosts may list them separately.

**∞ Persistent** uses a time budget instead of a fixed reasoning effort. Choose the regular entry for High, Max or Ultra. The subscription adapter applies the Codex catalog instructions and renders a deadline per request. This does not guarantee 24 hours of execution or background work after the window closes.

The picker lists each model ID once. A tooltip, not a suffix, indicates when the default account’s catalog lacks an option. Selection never switches accounts: the conversation’s bound account must support the requested option.

`llmProvider.chatgpt.transport` defaults to `shadow`: use HTTP and locally estimate eligible tool continuations and WebSocket payload sizes. `http` disables comparison, `auto` tries WebSocket for tool workflows (preferring HTTP for full frames over 4 MiB), and `websocket` prefers WebSocket subject to safety and size limits. `llmProvider.chatgpt.prewarm` controls non-generating warmup. Persistent and requests without a conversation ID stay on HTTP.

Try `auto` in a new chat with several file reads. The GPT tooltip distinguishes full and incremental WS requests from HTTP fallbacks. Continuation requires a matching completed tool response on the same connection. It does not resume partial output after disconnection. Check completed tool actions before retrying.

## Qwen connections and request controls

**1.5.108 — GLM-5.4 on the Token Plan.** The China Token Plan channel now ships built-in **GLM-5.4** (Zhipu's Loop Transformer flagship, native vision, 1M shared context / 128K output) behind the existing Token Plan key — no separate GLM account needed. Thinking rides the official GLM dialect (enabled-only, low/high/max, default max); the picker shows **GLM-5.4 (China Token Plan)**. The official GLM backend catalogue gains GLM-5.4 as well.

**Qwen: Add Connection** offers API-key or explicit no-authentication mode. Disabled connections remain available under **Qwen: Manage Connections**. Model definitions and overrides support `thinkingEffort.levels/default`, `enableThinking`, `reasoningProtocol`, `includeUsage`, and `outputParameter`. An explicit `reasoningEffort: auto` leaves thinking parameters to the service.

`llmProvider.qwen.transport` and each connection's `transport` control retry count, capped backoff, response-header timeout and stream idle timeout. Only Qwen requests adapt explicitly rejected stream-options/output-token parameters, at most twice. Discovery notifications are controlled by `notifyOnDiscovery`.

The optional usage status bar shows input/output for the last real turn; `~` denotes estimates when the service omits usage. **Qwen: Show Usage** includes session and cache totals. Automatic balance refresh defaults off, uses configured same-origin APIs, and requires a separate OpenRouter management credential. **Qwen: Test Connection** runs a short user-requested model test and consumes service quota.

Namespaced raw model IDs containing slashes now use an unambiguous public ID. Reselect affected custom models and update their per-model vision policies; common built-in IDs remain unchanged.

## Gemini models and thinking levels

**1.5.107 — Multi-window catalogue and media models.** Windows using the same VS Code profile and subscription identity restore a local catalogue on first enumeration and check for updates every five seconds. Snapshots expire after one hour and contain picker metadata and quota model IDs, not tokens, prompts or remaining balances. Without a snapshot, the built-in list is used. Network polling remains off by default; select **Gemini** in the bottom usage menu to refresh. Reload all windows after active work finishes when upgrading.

The subscription and API channels exclude recognized dedicated media generators (e.g. Nano Banana, Imagen and Veo) from chat. This is separate from image inputs on vision-capable chat models and from host-provided image generation tools. Direct media output through Agent Host BYOK is tracked in [microsoft/vscode#353552](https://github.com/microsoft/vscode/issues/353552).

The Gemini backend converts VS Code chat messages and tool schemas into Gemini's own format (contents/parts, systemInstruction, Gemini Schema with flattened unions) and streams `streamGenerateContent` over SSE. Built-in entries cover `gemini-4-argon`, `gemini-3-pro-preview`, `gemini-3-flash-preview`, `gemini-2.5-pro` and `gemini-2.5-flash`; `llmProvider.gemini.customModels` appends entries with explicit budgets, thinking levels and image capability.

Thinking resolves through picker model configuration, then request-level options, then the global `llmProvider.gemini.thinkingLevel` (`auto`/`low`/`medium`/`high`/`xhigh`). `auto` sends no thinking parameter so the model default applies; the rest map to the official LOW/MEDIUM/HIGH/XHIGH levels, honouring what each model supports (`xhigh` is the fourth tier and is available on `Gemini 4 Hydrogen`). Thoughts surface as ThinkingPart with the one-shot `💭 Thinking...` fallback on hosts without the proposed part.

Tool results pair with their historical calls by function name inside user-role contents; images travel as `inlineData`. Gemini 3 thought signatures accompanying function calls are cached locally (keyed by callId) and re-attached on later requests, preventing the function-calling degradation the official docs warn about. Usage feeds Copilot's native context indicator for real turns only; token counts are local estimates. `llmProvider.gemini.baseUrl` overrides the official endpoint for compatible proxies. The official parameter surface mirrors the AI Studio panel: `safetyMode`, `maxOutputTokens` (cap 1048576), `includeThoughts`, `temperature`/`topP` (-1 = do not send), `stopSequences` (max 5), `mediaResolution`, and the built-in grounding tools `googleSearch`/`urlContext`/`codeExecution` (mutually exclusive with function tools; auto-suppressed when VS Code tools are advertised).

## Host-prompt policy and near-raw chat (all backends)

`llmProvider.systemPromptMode` (inherit/append/override) with `llmProvider.systemPromptText` rewrites the host system prompt in the unified dispatch layer, identically for all five backends, real conversation turns only (auxiliary requests are exempt). Override with an empty custom text sends NO system prompt at all. `llmProvider.advertiseTools: false` stops advertising tool schemas on real turns. Override + no tools + a fresh session approaches the vendor console's raw behaviour; the cost is degraded agent capabilities, so everything defaults to off (inherit + advertise).

## Vision

`llmProvider.vision.backends` and `llmProvider.vision.models` select `inherit`, `off`, `native`, `proxy`, or `mcp`. Empty/default policy preserves the backend's existing behavior, including DeepSeek/GPT. Proxy and MCP preprocessing only runs when explicitly selected. Use **LLM Provider: Configure Vision Proxy** to select a VS Code vision model or a dedicated OpenAI/Anthropic-compatible endpoint; endpoint credentials are bound to the endpoint URL.

GLM also exposes native per-model vision and optional MCP image tools. The Coding Plan preset includes the MCP master switch and offers a reload action. **GLM: Configure MCP Credential Source** manages an explicit official or private credential source; a custom MCP server must declare its credential channel before automatic injection, and never borrows the current private chat key. `llmProvider.glm.mcp.enabled` is false by default and requires reload before it registers MCP server definitions.

## Development

```powershell
npm ci
npm test
npm run lint
npm run compile
npm run package
```

The suite includes the shared DeepSeek/GPT/Qwen regressions, local loopback transport, GLM behavior tests, Gemini bridging tests (schema conversion, message pairing, signature round-trip, stream dispatch), credential-race tests and public model-ID integration. Tests do not read personal credentials or contact paid model services.

The 1.1.2 candidate preserves the 1.1.0 capability fixes and supports VS Code 1.106.0 or newer. Its minimum API typings are pinned to 1.106.0, and isolated host validation covers both the minimum and current host. The previous 1.136.2 lower bound was a conservative test-version restriction, not a required API dependency. The workspace completion record maps every fix to regression evidence; service entitlement and real-account behavior still require external acceptance. License notices are included as `LICENSE-qwen.txt` and `LICENSE-glm.txt`.

GLM key prompts display their destination URL. If the connection changes while a prompt is open, the operation is rejected; reopen it after confirming the endpoint. Custom model names beginning with `~` have newly escaped public IDs in 1.0.5: reselect those models and update their per-model vision policy. Built-in and ordinary custom names keep their IDs; ambiguous old policies are not reassigned automatically.

Setup reports the active GLM default connection rather than assuming China Coding Plan. Model-specific routes can differ; local credential detection is not online validation. GPT refreshes are serialized by auth-file path and reread credentials after acquiring the lock. If the lock stays busy, retry once the other refresh finishes; the extension does not refresh or write without that lock. Other applications may use different locking protocols, so their independently managed OAuth writes cannot be made fully atomic with this extension by the sidecar lock alone.

The GPT status bar tooltip shows remaining subscription quota and usage for the current VS Code window. Its cache hit rate includes only requests with reported cache usage; unknowns are counted separately. GPT sends a stable routing key when the host supplies a conversation ID. Toggle `llmProvider.chatgpt.usePromptCacheKey` for controlled comparisons. Enable `llmProvider.chatgpt.diagnoseCachePrefix` to log structural changes without prompt text, hashes or session IDs. Neither option reorders tools or rewrites history.
