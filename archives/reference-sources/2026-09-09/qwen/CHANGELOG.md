# Changelog

## v0.7.6 — September 2026

### Model picker

- **Reverted the v0.7.5 seeding change for `*.maas.aliyuncs.com`.** Seeding built-in catalogue entries into Token Plan gateways (`token-plan.*.maas.aliyuncs.com`) turned out to create picker entries the gateway cannot serve: Token Plan only routes its own catalogue (bare aliases like `qwen3.8-max`) and rejects dated snapshot ids with `404: Model not exist`. Seeding is again restricted to `dashscope*.aliyuncs.com` hosts (Coding Plan and standard); Token Plan and dedicated MaaS deployments (`llm-*.*.maas.aliyuncs.com`, which serve exactly the models they were deployed with and report them via `/models`) stay discovery-only — same as OpenRouter, Ollama, LiteLLM and vLLM. `qwen3.8-max-0902` remains in the catalogue for DashScope-hosted providers and can still be pinned manually on any endpoint that accepts it.

## v0.7.4 — September 2026

### Model picker

- **`qwen3.8-max-0902` added to the built-in catalogue.** The dated snapshot of the current flagship (alias `qwen3.8-max-2026-09-02`: vision, deep thinking, 1M context) was not selectable, and gateways are not guaranteed to have re-pointed the bare `qwen3.8-max` alias at it yet — the snapshot id can now be pinned explicitly in the picker or `customLlm.model`. It inherits everything from the existing `qwen3.8` prefix coverage (`KNOWN_LIMITS` 991,808/131,072, thinking-effort spec and `enable_thinking` mapping, explicit cache, vision, non-chat pruning — all prefix matches), so the change is catalogue, Settings dropdown and localization entries plus regression tests for the snapshot id.

## v0.7.3 — August 2026

### Status-bar tooltip honesty

- **"Prompt cache hit 0.0% (0 cached)" on short prompts was not a bug — but it looked like one.** DashScope's implicit cache requires a ≥1024-token common prefix; below that a hit is structurally impossible, and locally-estimated usage (endpoints that never send a usage chunk) has no cache data at all. The tooltip now distinguishes the three states: real hit rate (≥1024 tokens, server-reported usage), "below 1024-token minimum" (short prompt — with the real rate appended if any tokens did hit), and "n/a (usage estimated)". `UsageTurn` carries `usageSource` to make the distinction auditable.

### Explicit context cache (opt-in)

- **New setting `customLlm.explicitCache`** (Off / System prompt only / System + rolling prefix, default **Off**) — switches DashScope requests from the probability-based implicit cache to **deterministic explicit cache blocks** (`cache_control: {"type":"ephemeral"}`, 5-minute TTL reset on every hit). Motivated by the cache-hit-rate investigation (`docs/cache-hit-rate-investigation.md`): the adapter's request bytes are already prefix-stable, and Bailian's implicit cache is documented as non-guaranteed — the explicit mode is the only remaining client-side lever.
    - **System prompt only** marks the stable Copilot instruction block; **System + rolling prefix** additionally marks the end of the conversation prefix each turn, so the next turn's identical prefix hits deterministically (the official "continuous multi-turn conversation" pattern).
    - Safety rails: markers are only sent on DashScope-family hosts, only for models the Model Studio docs list as explicit-cache-capable (qwen3.8/3.7/3.6/3.5, qwen3-coder, qwen3-max, deepseek-v3.2, kimi-k2, glm-5), never on requests carrying images, and only when the prefix reaches the 1024-token minimum. `tool` messages and assistant messages with `tool_calls` never host markers (gateway schema risk). At most 2 of the allowed 4 markers are used.
    - Cost note: cache creation bills at 125% of input price; the gain only pays off in rapid multi-turn chats (turns within the 5-minute window). Hence default Off.
    - Core logic lives in the vscode-free `src/models.ts` (`applyExplicitCacheMarkers`, `supportsExplicitCache`) with 9 new unit tests (34 total).

## v0.7.2 — August 2026

### Non-chat models removed from the picker

- **Image, video, speech-recognition and speech-synthesis models are no longer offered.** Selecting one (e.g. `wan2.7-image-pro`) and sending a message failed with a confusing `400: Input should be 'user': input.messages.0.role`. The reason is architectural, not a missing integration: these models are absent from the DashScope OpenAI-compatible surface (the docs state Qwen-Audio "does not support the OpenAI compatible protocol"; Wan / Qwen-Image live on native task APIs under `/api/v1/services/aigc/...`), so the gateway routes the id to a generation backend that rejects the chat body — and even a correct call could not be used, because `LanguageModelChatProvider` returns only a **text** stream to Copilot Chat, with no channel for a generated image, video or audio clip. Discovery now skips such ids (`isNonChatModel()` in `src/models.ts`, covering `wan*`, `happyhorse-*`, `z-image*`, `qwen-image*`, `qwen-audio*`, `cosyvoice` / `paraformer` / `sensevoice`, third-party `flux` / `cogview` / `kolors` / `stable-diffusion`, and any `-t2i` / `-i2v` / `-t2v` / `-r2v` / `-asr` / `-tts` suffix) and prunes entries an earlier version already imported. Chat models that accept image *input* (`qwen-vl*`, `qwen3-vl*`) and omni chat models (`qwen3-omni*`) are unaffected — they do speak the compatible protocol. Covered by 8 new regression tests in `test/models.test.js`.

### Model picker

- **Built-in defaults now self-heal into the picker (`qwen3.8-max` missing).** The default catalogue used to be written only on a completely fresh setup (no providers AND an empty model list), so any install that predated a catalogue addition — or whose discovery never returned the new id — never saw the new model in the model picker. `seedMissingDefaultModels()` now runs at startup and on every discovery refresh, appending catalogue entries that are missing from `customLlm.models` while leaving existing entries untouched. Targeting follows the catalogue's home: the first DashScope endpoint (host `dashscope*.aliyuncs.com`, Coding Plan and standard) or the built-in default setup when no provider is configured. Non-DashScope gateways (OpenRouter, Ollama, LiteLLM, vLLM) stay discovery-only — seeding ids there would create picker entries the endpoint cannot serve. The settings write re-fires `notifyModelsChanged()`, so new entries appear in the picker without a reload.
- **`qwen3.8-flash` added to the built-in catalogue** — 991,808-token input / 131,072-token output (the Qwen3.8 family envelope, same as `qwen3.8-max`), alongside the built-in defaults, the Settings model dropdown (`customLlm.model`) and both localizations. The `qwen3.8` prefix in `KNOWN_LIMITS`, the thinking-effort spec and the `enable_thinking` parameter mapping already cover the flash variant.

## v0.7.1 — August 2026

### Context window & token usage

- **Root cause of the "144K" display fixed: unreliable endpoint-reported token limits.** Gateways like the DashScope Coding Plan endpoint report qwen3.8-max as 144K/16K, and discovery used to prefer those values over the official specs, so every model showed 144K. Discovery now treats input and output limits differently: the **input window** (what the UI shows) prefers the built-in official spec, while the **output cap** (what is actually sent as `max_tokens`) prefers the endpoint's reported value — Coding Plan gates output at 16K and drops the connection when a larger `max_tokens` is sent. A hand-tuned value wins in both cases. Existing bad entries are auto-corrected on the next refresh.
- **Chain-of-thought is now visible in Copilot Chat.** `reasoning_content` / `reasoning` / `thinking` deltas are forwarded as `LanguageModelThinkingPart` (runtime-probed, same pattern as GLM-for-Copilot), so the thinking UI shows the reasoning instead of silently dropping it.
- **The Copilot Chat context indicator gets real usage data.** Every response reports its API `usage` via a `usage` data part (`prompt_tokens` / `completion_tokens` / `cached_tokens`), reported as soon as the usage chunk arrives and re-reported at every stream-end path (including bare EOF); when the endpoint never sends a usage chunk the values are estimated locally.
- **Status bar hover shows token statistics**: last-turn input / output / reasoning tokens, prompt-cache hit rate and cached tokens, and session totals (requests, input, output). Clickable `Refresh balance` when the endpoint exposes one.
- **Account balance in the tooltip** — provider-aware: OpenRouter (`/api/v1/credits`), Alibaba DashScope (`/api/v1/balance`), generic `/credits` fallback; hidden silently when unsupported. New command **Qwen Copilot: Refresh balance**.

### Thinking

- **In-chat reasoning-effort selector via the Copilot "Configure model" component.** The model info carries a non-public `configurationSchema` (the same field the GLM-for-Copilot provider uses), which the Copilot host renders as a **Reasoning effort** dropdown inside the model picker. Pick `None` / `Low` / `High` / `Max` and it takes effect on the next turn — the choice flows back through `options.modelConfiguration.reasoningEffort` and is mapped onto the endpoint's parameter:
  - GLM-5.3 / GLM-5.2 / GLM-5, DeepSeek-V4 → `reasoning_effort`
        - Qwen3.8 / 3.7 / 3.6 / 3.5 → `enable_thinking` + `thinking_budget` token cap

        No more duplicate model entries — the selector lives on the model itself.

### Settings UX

- **API key shows as stored (solid dots).** After a key is moved into encrypted secret storage the `customLlm.apiKey` field is filled with a `********` sentinel instead of being cleared, so the Settings UI password field displays dots ("a key is stored") rather than an empty box. The real key never persists in settings.json; the sentinel is skipped by migration/sync logic.

### Tooling

- `npm test` now scopes `node --test` to `test/*.test.js` so a sibling checkout (e.g. a reference repo under `参考/`) is not picked up.

## v0.7.0 — August 2026

### Rename & models

- **Extension renamed to Qwen for GitHub Copilot Provider** — package id (`MartinRiha.qwen-for-github-copilot-provider`) follows the Qwen name. All user-visible names (commands `Qwen Copilot: …`, status bar, output channel, settings group) follow.
- **GLM-5.3 and GLM-5.2 added with their real 1M context window** — Alibaba's model page confirms GLM-5.2's ultra-long 1M window (the 198K figure in the catalogue summary table was stale); GLM-5.3 follows the same envelope. Both are in the built-in defaults, the known-limits table and the model dropdown.
- **Localized (i18n)** — the extension follows the VS Code UI language. `package.nls.json` / `package.nls.zh-cn.json` translate all 19 settings, the 5 command titles and the `@qwen` participant description; `l10n/bundle.l10n.zh-cn.json` translates all dialogs, notifications and prompts. English stays the default; the Chinese translation activates automatically on `zh-cn` VS Code.

### Model specs

- **Verified against Alibaba's official model pages (August 2026):** `qwen3.8-max` / `qwen3.7-plus` / `qwen3.7-flash` report their real **131,072-token max output** and the precise **991,808-token input window** (previously estimated at 65536/1000000). `KNOWN_LIMITS` entries for the `qwen3.8` / `qwen3.7` prefixes are updated to match, so discovered models get the correct values even when the endpoint reports nothing.
- `qwen3-max` replaces the dated `qwen3-max-2026-01-23` snapshot in the built-in defaults — the base id is always valid, a snapshot can be retired.
- The built-in defaults for `qwen3.8-max` / `qwen3.7-plus` / `qwen3.7-flash` carry the same verified limits.

### Compatibility

- **`stream_options` fallback:** a 400 response naming `stream_options` / `include_usage` (older Ollama and vLLM builds) now retries once with a body without that field, instead of failing the request.
- **`max_completion_tokens` fallback:** a 400 naming `max_tokens` (reasoning-only endpoints) retries once with `max_completion_tokens`.
- **`Retry-After` honoured:** rate-limit 429s wait for the server's stated delay (seconds or HTTP-date) when it exceeds the backoff curve.
- **Per-model `enableThinking`** (DashScope only): sends `enable_thinking` with the configured value, so deep-thinking mode can be forced on or off instead of inheriting the endpoint default. Declared in the `customLlm.models` schema.

### Same model id on multiple providers

- Model discovery previously keyed the merged list by bare model id, so two providers exposing the same id (e.g. local Ollama and a remote vLLM both serving `qwen2.5-7b-instruct`) silently overwrote each other.
- Discovery now detects the conflict and namespaces both entries: the picker shows `providerId/modelId`, requests are resolved back to the bare id before hitting the API, and hand-tuned limits / names survive the refresh. The discovery notification reports how many ids were namespaced.

### Token estimation

- `provideTokenCount` now uses CJK-aware per-character weighting (ASCII ≈ 0.25, CJK ≈ 1.5 tokens/char) instead of the old `len / 4`, which under-counted Chinese text 4–8×.
- Images are no longer free: each image data part carries a per-payload budget (floor 1024 tokens), so long mixed-modal chats no longer overrun the context window unnoticed.

### Reliability & tooling

- **Unit tests added** (`npm test`): SSE line parsing, the `<think>` filter state machine (including same-chunk think blocks) and token estimation. CI runs them on every push.
- **TypeScript 7** (`^7.0.2`), **`@types/vscode` 1.134** (engine now `^1.134.0`), **`@types/node` 26**; **`@vscode/vsce` pinned** in devDependencies so CI/release packaging is reproducible instead of `npx`-downloading whatever is latest.
- CI and release workflows run on **Node 24.x** (Node 20 reached EOL 2026-04-30).
- `capabilities.untrustedWorkspaces: supported` declared — the provider touches no workspace files.
- `@qwen` participant: fixed the stale command name in the no-models hint (`Qwen Copilot: Add provider`), and it now matches namespaced picker ids by their bare suffix.
- `FIXES.md` rewritten as a troubleshooting history; superseded conclusions (participant removed, `toolCalling: false`) are explicitly marked.
- **Model discovery no longer dies on a hung `/model/info`** — a timeout, network error or malformed JSON there used to abort the whole discovery and skip the `/models` fallback. The two endpoints are now independent, each with its own failure log line.
- **Connection timeout** — a server that accepts the connection but never answers now aborts after 120 s (the 60 s idle timer only guarded the streaming phase), so a hung endpoint can no longer hold a request forever.
- **Hand-written model entries** without `maxInputTokens` / `maxOutputTokens` now fall back to the built-in defaults instead of handing `undefined` to VS Code (those fields are required on `LanguageModelChatInformation`).
- **`enableThinking` and `extraBody` survive model refreshes** — discovery rebuilds entries from scratch and used to drop both hand-set options.
- **Per-model `extraBody`** — arbitrary extra JSON body fields (`temperature`, `top_p`, …) are merged into every request; reserved keys are ignored.
- **Oversized images (> 20 MB) are dropped with a log line** instead of bloating the request body and failing the whole turn.
- **`@qwen` now includes referenced content** — files and strings you point at with `#` are read (capped at 20 K chars each) and sent alongside the prompt, so the participant no longer loses what the user referenced.
- **`Qwen Copilot: Show log`** command opens the output channel.
- **Settings page is now populated** — 11 tunables under `customLlm.*`, all live-reloadable: retry curve (`retry.maxRetries` / `initialDelayMs` / `maxDelayMs`), timeouts (`connectTimeoutMs`, `idleTimeoutMs`, `discoveryTimeoutMs`), startup behaviour (`discoverOnStartup`, `notifyOnDiscovery`), status bar (`statusBar.enabled`), default deep-thinking mode (`defaultThinking`: `auto` / `enabled` / `disabled`, per-model `enableThinking` wins) and usage reporting (`includeUsage`).
- **Main provider settings in the Settings UI** — `customLlm.providerName` (dropdown with presets), `baseUrl`, `apiKey` (moved into secret storage and cleared immediately), `model` (dropdown from the built-in catalogue), `modelName` and `extraBody` (JSON). Edits merge into `customLlm.providers` / `customLlm.models` (first entry); the first provider's values project back into these settings so the UI always mirrors reality. Replaces the earlier form-based webview panel.

---

## v0.6.0 — August 2026

### Features

- **Latest Qwen models with their real 1M-token context windows.** `qwen3.8-max` (the current flagship, recommended by Alibaba Model Studio for coding tools), `qwen3.7-plus` and `qwen3.7-flash` join the built-in defaults and the known-limits table — all at the **1,000,000-token** context they actually ship with. Previously a model without an entry fell back to 128K, so the million-token window was silently unavailable. Also added: `deepseek-v4-pro`, `deepseek-v4-flash` (1M), `glm-5.2` (198K), `kimi-k2.6` (256K).
- **Built-in limits corrected against the official catalogue** (previously wrong, so even matched models reported the wrong context to VS Code):
    - `qwen3-coder-plus`: 131072 → **1M** (its advertised context is 1M, not 128K)
    - `qwen3-coder-next`: 131072 → **256K**
    - `qwen3-max` snapshots: 131072 → **256K**
    - `glm-4.7`: 131072 → **198K** (matches `glm-5`)
    - `MiniMax-M2.5`: 262144 → **192K**
- The known-limits table now matches by **specific prefixes first** (`qwen3-coder-plus` before the `qwen3-coder` fallback), so newer coder variants no longer land on the 128K guess.

### Changes

- `qwen3-coder-plus` / `qwen3-coder-next` output budgets raised to 16384 — both support thinking mode, and a larger `max_tokens` budget keeps them from burning it all on reasoning and returning empty content.

---

## v0.5.3 — August 2026

### Features

- **Models can be hidden from the picker.** Set `"hidden": true` on an entry in `customLlm.models` and it stays out of the Copilot model picker. Provider catalogues list text-to-speech, image, video, embedding and rerank models that cannot serve a chat request, and until now every one of them landed in the picker. Implements [#9](https://github.com/milhaus123/vscode-custom-llm-provider/issues/9).
    - Hiding, not deleting: an entry deleted from `customLlm.models` is added back by the next model refresh, which made curating the list by hand pointless. A hidden entry stays hidden.
    - Only the picker is affected. The model stays in settings and remains resolvable, so a chat already using it keeps working and `"hidden": false` restores it immediately.
    - Endpoints that report `model_info.mode` (LiteLLM) hide non-chat models automatically on first discovery — anything whose mode is not `chat` or `completion`, plus deployments marked `blocked`. An allowlist rather than a list of known-bad modes, so modes nobody has enumerated yet (video generation) are covered too.
    - Automatic hiding applies only to models seen for the first time. Once an entry exists, the flag belongs to the user and no refresh overrides it.
    - Models that report no mode are left visible — most OpenAI-compatible `/models` responses (Alibaba DashScope included) carry no modality information, and guessing there would hide working models. Use the flag by hand for those.
    - The discovery notification reports how many models were hidden.

---

## v0.5.2 — August 2026

### Bug fixes

- **Fixed:** `maxOutputTokens` had no effect above 8192. Every request was clamped with `Math.min(model.maxOutputTokens, 8192)`, so raising the setting changed nothing — reasoning models spent the whole budget thinking and returned empty content, and the extension's own defaults (`qwen3.6-plus` at 65536, `kimi-k2.5` at 32768) were never reachable either. The configured value is now sent as-is; 8192 remains only as a fallback for a missing or invalid one. Fixes [#3](https://github.com/milhaus123/vscode-custom-llm-provider/issues/3).
- **Fixed:** model discovery ignored `max_output_tokens` from LiteLLM's `/model/info` — only `max_tokens` was read — so a correctly configured proxy still landed on the built-in default. `max_output_tokens`, `max_completion_tokens` and OpenRouter's `top_provider` limits are now read as well, and non-positive values are treated as "not reported" instead of being taken literally.
- **Fixed:** the built-in token-limit table was matched against the raw model ID, so namespaced proxy IDs such as `tensorix/z-ai/glm-5.2` never matched `glm-5` and silently fell back to 8192 output tokens. The last path segment is now tried too, case-insensitively.
- **Fixed:** model discovery replaced existing entries wholesale, resetting hand-tuned `maxInputTokens` / `maxOutputTokens` (and a custom `name`) on every refresh. Per field, a value reported by the endpoint wins, then whatever is already in settings, then the built-in guess.
- **Fixed:** the EMPTY CONTENT warning reported the *configured* `maxOutputTokens` while the request had actually sent the clamped 8192, and advised raising a number the user had often already raised. It now reports the value really sent, flags a mismatch with the configured one, and points at the right setting.

### Changes

- The structured `token_usage` log line includes the `max_tokens` sent with the request.

---

## v0.5.1 — August 2026

### Bug fixes

- **Fixed:** images returned by tool calls (e.g. `#browser/screenshotPage`) never reached the model — multimodal models such as Qwen3.7 Plus replied *"Unfortunately, I cannot view this image"*. Three separate defects were involved:
    - The provider never declared `capabilities.imageInput`, so VS Code treated every model as text-only and did not route image content to us at all. It is now declared per model.
    - `toOpenAIMessages()` mapped every non-text part of a tool result to `''`, dropping image data on the floor. Images in a tool result are now forwarded in a follow-up `user` message (the OpenAI schema only accepts a plain string in a `tool` message, so they cannot be sent inline), with the `tool` message carrying a short placeholder so the turn is never empty.
    - Message-level images were discarded whenever the same message also carried tool calls or tool results.
- **Fixed:** the 400-error classifier reported "This model does not support image input" for unrelated failures. Matching bare `unsupported` / `does not support` / `invalid content type` meant errors like *"unsupported parameter: max_tokens"* or *"does not support tool_choice"* were surfaced as vision errors, making capable models look text-only. The check now requires that we actually sent an image **and** that the server's message names an image-ish concept in a rejecting phrase; everything else is reported verbatim.
- **Fixed:** non-image data parts in tool results (`text/*`, `application/json`) were dropped instead of being decoded into the tool message — MCP tools returning JSON blobs lost their payload.
- Data parts are now also recognised structurally, so tool results crossing an extension-host realm boundary (where `instanceof` fails) are handled like native ones.

### Changes

- `customLlm.models` entries accept an optional `imageInput` flag. It is set automatically when the endpoint reports vision support (LiteLLM `/model/info` → `supports_vision`) and preserved across model refreshes; models without the flag are assumed to be vision-capable. Set `"imageInput": false` on a text-only model to stop VS Code sending it images.
- Request log lines now record whether a request carried images.

---

## v0.5.0 — July 2026

### Security

- **API keys are no longer stored in `settings.json`.** They now live in VS Code's encrypted `SecretStorage` (`ExtensionContext.secrets`), backed by the OS credential store. Fixes [#4](https://github.com/milhaus123/vscode-custom-llm-provider/issues/4).
    - Keys are filed under the provider's stable `id` slug, so renaming a provider or changing its endpoint keeps the key attached.
    - On startup, any `apiKey` still present in `customLlm.providers` is moved into secret storage and stripped from the setting — across user, workspace **and** folder settings, so a key in a committed `.vscode/settings.json` is cleaned up too. A one-time notification reports how many keys were moved.
    - The same sweep runs whenever `customLlm.providers` changes, so a hand-edited key does not linger in the file.
    - Writes to `customLlm.providers` now strip `apiKey` unconditionally — the extension can no longer put a key back into settings.
    - The legacy `customLlm.apiKey` / `customLlm.baseUrl` settings are cleared from every scope that defines them, not just user settings.
    - `apiKey` is marked deprecated in the settings schema and removed from the required-fields list.

> **Note:** a key that was previously committed to a repository should be rotated at the provider. Migration removes it locally but cannot un-publish it.

### Changes

- **Custom LLM: Manage providers** and **Test connection** now show `API key set (secure storage)`; clearing the input in *Edit API key* deletes the stored key, and removing a provider deletes its key as well.
- Keys are not carried by Settings Sync any more (secret storage is per-machine) — set them once per machine.

---

## v0.4.8 — May 2026

### Bug fixes

- **Fixed:** Clicking "Add Models" → "Custom LLM" in the Copilot model picker showed no input fields (name / URL / API key dialogs never appeared).
    - Root cause: VS Code 1.104+ keeps the model-picker webview panel in focus when it calls the `managementCommand`. Any `showInputBox` opened synchronously inside that handler was immediately dismissed by the webview stealing focus, causing `cmdAddProvider` to silently exit before the user could type anything.
    - Fix: added a 200 ms settle-time at the start of `cmdAddProvider` so the picker panel fully closes before the first native input dialog opens.

---

## v0.4.7 — May 2026

### Bug fixes

- **Fixed:** Custom models (e.g. `qwen35-397`) could not be invoked from Copilot Chat — Copilot looped on auxiliary `gpt-4o-mini` (`.copilotmd`) requests and the user's actual chat turn never reached our provider.
    - Root cause: previous versions wrote our model IDs into `github.copilot.chat.customOAIModels` (Copilot's BYOK settings) **in addition** to registering them through our `LanguageModelChatProvider`. When Copilot saw the same model ID in both places it sometimes routed via the BYOK path, didn't find an API key in Copilot's own secret storage, failed silently, and kept retrying the auxiliary model selection logic in a loop.
    - Removed the `syncCopilotPickerModels` write entirely — the chat provider already publishes its models to the picker via `provideLanguageModelChatInformation` + `showInModelPicker: true`, no second registration is needed.
    - On startup the extension now also **cleans up** any stale entries that earlier versions left in `customOAIModels` (foreign BYOK entries are preserved).

---

## v0.4.5 — April 2026

### Bug fixes

- **Fixed:** Original GitHub Copilot models (GPT-4, Claude, etc.) appeared to lose the user's prompt and reply with "what do you need?" while context climbed to ~95%, in a loop.
    - Root cause: the `@qwen` chat participant was declared `isSticky: true`, so once invoked it kept hijacking every subsequent turn even after the user switched models in the picker. In agent mode, where the actual content lives in references/tool calls rather than `request.prompt`, the participant forwarded an empty user message → the model asked for input → Copilot resent the (still empty) prompt → infinite loop.
    - Now `isSticky: false` — `@qwen` only routes the turn it explicitly appears in.
    - The participant also bails out with a clear warning instead of forwarding an empty `User('')` message.
- **Fixed:** `syncCopilotPickerModels()` was overwriting the entire `github.copilot.chat.customOAIModels` setting on every config change, wiping any BYOK models the user (or another extension) had configured. The function now **merges** instead — only entries owned by Custom LLM Provider are touched.
- **Fixed:** Write-amplification in the configuration watcher — `discoverAllModels` writes to `customLlm.models`, which fired the watcher, which called `syncCopilotPickerModels` again on every cycle. The watcher now reacts only to `customLlm.providers` and `customLlm.models`, and skips the redundant picker sync.

---

## v0.4.4 — April 2026

### Bug fixes

- **Fixed:** API key field was not visible in Settings UI when adding a new provider
    - Added `required` attribute to provider schema to ensure all fields (name, baseUrl, apiKey) are displayed in the VS Code Settings editor

---

## v0.4.3 — April 2026

### New features

- **Image/vision support** — attach images directly in Copilot Chat
    - The image attachment button is now enabled for all models — VS Code no longer shows images as crossed out
    - Images are converted to base64 `data:image/...` URLs and sent in the standard OpenAI multipart content format
    - If the selected model does not support images, a clear error message is shown: `"This model does not support image input. Use a multimodal model (e.g. qwen-vl-max)..."`
    - Non-image data parts (JSON, binary) are silently ignored

### Improved error messages

- API error responses are now parsed as JSON — users see the human-readable message instead of a raw JSON blob
- 400 errors mentioning "image", "vision", or "unsupported" show a specific helpful message with a suggestion to use a multimodal model
- 401 error message updated to reference the new `Custom LLM: Manage providers` command

---

## v0.4.2 — April 2026

*(superseded by v0.4.3 — do not use)*

---

## v0.4.1 — April 2026

### Bug fixes

- **Fixed:** Adding a second provider via the wizard (`Custom LLM: Add provider`) did not load the new provider's models or update the model picker
- **Fixed:** Adding a provider directly in `settings.json` did not trigger model discovery — models were never fetched for the new provider
- The config watcher now calls `GET /v1/models` when `customLlm.providers` changes (e.g. manual settings edit), preventing a discovery loop when only the model list changes
- `Custom LLM: Add provider` now explicitly notifies VS Code that the model list has changed after discovery completes

---

## v0.4.0 — April 2026

### Multi-provider support

- **New:** Add unlimited providers — each with its own Base URL and API key
- **New command:** `Custom LLM: Add provider` — guided wizard (name → URL → API key → auto-discover models)
- **New command:** `Custom LLM: Manage providers` — list, edit, or remove configured providers
- Each model is now tagged with its `providerUrl` so requests always go to the correct endpoint
- `provider.ts` routes each request to the right API key based on the model selected

### Dynamic model discovery

- On startup the extension calls `GET /v1/models` for every configured provider
- Models from all providers are merged into a single list in the Copilot Chat picker
- **New command:** `Custom LLM: Refresh model list from API` — manually reload at any time
- Falls back to built-in defaults when the endpoint is unreachable or no key is set

### Automatic migration

- Existing `customLlm.baseUrl` + `customLlm.apiKey` settings are migrated to the new `customLlm.providers` array automatically on first start — no manual action needed

### Settings changes

- **New:** `customLlm.providers` — array of `{ name, baseUrl, apiKey }`
- **Deprecated:** `customLlm.baseUrl` and `customLlm.apiKey` (still read for migration)

---

## v0.3.0 — April 2026

### Dynamic model discovery

- Extension fetches available models from `GET /v1/models` on startup
- Falls back to hardcoded defaults if the endpoint is unavailable

### Auto-migration of token limits

- On update, existing model settings are automatically updated with corrected context sizes

### Correct context window sizes

- `qwen3.6-plus`: 1M context, 65K output
- `qwen3.5-plus`: 1M context, 16K output
- `kimi-k2.5`: 256K context, 32K output
- `glm-5`: 200K context, 16K output
- `MiniMax-M2.5`: 256K context

### Better 401 error message

- When API key is invalid or missing, the error now shows a clear instruction to run `Custom LLM: Configure endpoint & API key`

---

## v0.2.0 — April 2026

### New models

All models from Alibaba Cloud Coding Plan added out of the box:

- `qwen3.6-plus` (1M context)
- `glm-5`, `glm-4.7` (Zhipu)
- `kimi-k2.5` (Moonshot)
- `MiniMax-M2.5` (MiniMax)

### Auto-merge of new models

- When updating the extension, any new default models are automatically added to the user's model list without overwriting custom entries

---

## v0.1.0 — March 2026

### `@qwen` chat participant

- Type `@qwen` in Copilot Chat to always route to your custom model
- Supports model selection by name: `@qwen qwen3-coder-plus refactor this`

### Tool calling & agent mode

- Full tool calling support: agent mode, `/fix`, `/edit`, `@workspace` all work

### Retry logic

- Automatic exponential backoff on 429 (rate limit) and 5xx (server errors)
- 3 retries with delays of ~1s, ~2s, ~4s (max 10s), with ±30% jitter
- Cancellation is never retried

### Initial model list

- `qwen3-coder-plus`, `qwen3-coder-next`, `qwen3-max`, `qwen3.5-plus`

---

## v0.0.1 — March 2026

- Initial release
- Basic OpenAI-compatible provider registered in VS Code Copilot Chat
- Model picker integration via `registerLanguageModelChatProvider`
