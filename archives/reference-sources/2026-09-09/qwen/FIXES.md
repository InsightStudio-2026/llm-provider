# Qwen for GitHub Copilot Provider — Troubleshooting History

> **Document status:** this file is a historical record of past incidents and
> the fixes that addressed them. Some early conclusions were later superseded
> as the extension evolved — those sections are marked ⚠️ SUPERSEDED. For
> current behaviour, feature guides and troubleshooting, see `README.md`.

---

## Incident 1: `mgt.clearMarks is not a function` (v0.1.x)

### Root Cause

The error `mgt.clearMarks is not a function` is a **GitHub Copilot internal error**
that occurs when an extension streams markdown through an incorrect API pattern
inside a chat participant. (`mgt` is VS Code's internal Markdown/Text renderer
component.)

The fix was to stop calling the streaming markdown API directly and route all
requests through the registered `LanguageModelChatProvider` instead, letting VS
Code handle the streaming protocol itself.

### Fixes applied at the time

1. **VS Code API version too old** — the engine targeted 1.90.0 while the
   Copilot APIs required 1.94.0+. Bumped `engines.vscode` and `@types/vscode`.
2. **Inconsistent base URL** — `participant.ts` and `provider.ts` pointed at
   different DashScope endpoints. Unified them.
3. **Missing TypeScript configuration** — added `lib: ["ES2022", "DOM"]`,
   `sourceMap`, `forceConsistentCasingInFileNames`.
4. **Chat participant removed** — ⚠️ SUPERSEDED: the `@qwen` participant was
   removed in v0.1.0 to avoid API conflicts, then **re-added** as a thin
   wrapper that forwards everything through the chat provider via
   `vscode.lm.selectChatModels()` + `model.sendRequest()`. It is non-sticky
   since v0.4.5 so it can never hijack turns it was not explicitly asked for.
5. **Retry logic** — ⚠️ SUPERSEDED: an initial retry was added in v0.1.0,
   since rewritten (v0.4.x) with exponential backoff + jitter, respecting
   cancellation, and honouring `Retry-After` on 429s (v0.7.0).
6. **Tool calling support** — ⚠️ SUPERSEDED: the original entry declared
   `toolCalling: false` "until ready". Tool calling is fully implemented since
   v0.2.0 and declared `true`; the stream handler accumulates `tool_calls`
   deltas and reports `LanguageModelToolCallPart`s.

---

## Incident 2: models vanish from the picker / `customOAIModels` pollution (v0.4.7)

Old versions wrote our model ids into `github.copilot.chat.customOAIModels`
(Copilot's BYOK setting) *in addition* to registering them as a
`LanguageModelChatProvider`. Copilot then routed via BYOK, found no API key,
failed silently and looped on auxiliary model selection.

Fix: removed the secondary write entirely — the provider already publishes
models via `provideLanguageModelChatInformation`. Stale BYOK entries are
cleaned up on startup, foreign entries preserved.

## Incident 3: sticky `@qwen` participant hijacks turns (v0.4.5)

The participant was `isSticky: true`; once used it kept intercepting every
subsequent turn — even after switching back to a built-in Copilot model — and
forwarded empty user messages in agent mode, producing a "what do you need?"
loop with context climbing to ~95%.

Fix: `isSticky: false` plus a guard that bails out with a clear warning
instead of forwarding `User('')`.

## Incident 4: Add Models wizard shows no dialogs (v0.4.8)

VS Code 1.104+ keeps the model-picker webview focused when invoking the
`managementCommand`; synchronous `showInputBox` calls were dismissed
immediately. Fix: 200 ms settle-time before showing native dialogs.

## Incident 5: `maxOutputTokens` capped at 8192 (v0.5.2)

Requests were clamped with `Math.min(model.maxOutputTokens, 8192)`, so the
setting was unreachable above 8192 and reasoning models returned empty content
after burning the whole budget on thinking. Fix: the configured value is sent
as-is; 8192 remains only as a fallback.

## Incident 6: tool-result images never reached multimodal models (v0.5.1)

The provider did not declare `capabilities.imageInput` (VS Code treated every
model as text-only), `toOpenAIMessages()` dropped non-text tool-result parts,
and message-level images were discarded when the same message carried tool
parts. Fixes: per-model `imageInput` capability, a follow-up `user` message
for carried images (the OpenAI `tool` schema only accepts plain text), and
structural part recognition across extension-host boundaries.

---

## Testing Checklist (manual smoke test before a release)

- [ ] Uninstall old extension version
- [ ] Install new `.vsix` package
- [ ] Configure API key via **Qwen Copilot: Manage providers**
- [ ] Test model appears in Copilot model picker
- [ ] Test chat responses work without errors
- [ ] Test cancellation (stop button) works
- [ ] Test error messages display correctly
- [ ] Test `@qwen` participant routing
- [ ] Test tool calls in agent mode

---

## How to Build & Package

```bash
# Install dependencies
npm ci

# Compile TypeScript
npm run compile

# Run unit tests (SSE parsing, think-filter, token estimation)
npm test

# Package extension
npx vsce package

# Install locally
code --install-extension qwen-for-github-copilot-provider-*.vsix
```
