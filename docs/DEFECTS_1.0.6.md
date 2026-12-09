# 1.0.6 GPT refresh and GLM setup-state fixes

Date: 2026-09-08 (America/New_York). The user authorized the two items deferred in 1.0.5. No private credentials or real subscription requests were used; the reference directories remain present.

## GPT concurrent refresh

Before implementation, seven formal tests reproduced stale refresh-token reuse after lock waits, unlocked HTTP/write-back on lock timeout, duplicate proactive/401 refreshes, and overwriting a concurrent external update. They use actual temporary files, synthetic JWTs and an injected refresh transport.

All four public entrypoints now coordinate through an in-flight refresh map keyed by the captured auth-file path. `_refreshLocked` acquires the exclusive sidecar lock before reading the refresh token. A writer that already made the file fresh wins: the waiting request uses its result without sending another refresh. A still-stale file is refreshed using the latest lock-held snapshot, preserving that snapshot's account and metadata.

A lock timeout never permits HTTP refresh or write-back. It may return credentials made fresh by another writer; otherwise it raises `ChatGptAuthBusyError`, which asks the caller to retry rather than log out. Lock identities include a unique owner ID. Cleanup does not delete a replacement owner's lock. Transport failures release the flight and the owned lock so later calls can retry.

The auth path is captured separately for each operation. Changing the configured path while a refresh is pending does not move its lock, tokens or write-back to the new file, nor join a different file's refresh. A changed or removed file observed after HTTP is not overwritten or recreated. Refresh uses a unique private temporary file and atomic rename. On Windows, a brief open-reader conflict can block rename; bounded retries retain the lock and recheck ownership/content before each attempt.

Coordination limits: this sidecar serializes cooperating provider instances. Other applications can use different locks. The pre-commit comparison detects changes observed during HTTP and retries, but compare-then-rename is not an atomic filesystem compare-and-swap against a non-cooperating writer. No stale foreign lock is automatically deleted. This release does not claim complete cross-application OAuth serialization or live OAuth service validation.

The original lock-degradation test deliberately expected an unlocked write. That obsolete assertion has been replaced with retryable contention, zero HTTP calls and unchanged-file assertions. Existing expiry, JSON refresh-body, rotation, 401 recovery and auth-file tests remain.

## GLM setup status

Eight failing-first setup tests established that the old page always described China Coding Plan, read only that channel's key, and did not follow the active workspace.

The page now calls `resolveDefaultConnection` with the active workspace resource and validates/captures the destination through GLM `AuthManager`. It displays the selected billing channel, OpenAI/Anthropic protocol, official/custom URL, and workspace. The credential check uses that exact channel and endpoint, matching request routing and endpoint-hashed storage. The text explains that this is the default connection; per-model routes can differ.

Configuration, credential and active-workspace changes refresh the open page. Existing generation checks prevent a late A-credential result from replacing the already-rendered B connection. Invalid GLM URLs or failed key reads produce an unavailable state and repair guidance without breaking other backend cards. The URL is validated before it is displayed; no secret value is rendered.

Local credential detection remains local: it does not prove that a server accepts the key. GPT setup continues to describe OAuth rather than API-key authentication. The common backend controls and language-selection behavior remain covered by the original compiled setup test.

## Verification

The new tests contain 13 GPT concurrency scenarios and 11 GLM setup scenarios. The full suite has 48 GLM/unified-boundary test files and 587 passing tests, in addition to the existing standalone DeepSeek/GPT/Qwen and loopback checks. The compiled auth test now has 25 passing assertions. Lint and TypeScript compilation pass.

Log: `artifacts/acceptance/1.0.6-full-tests.log`. Exact-package checks and the final artifact hash are in [ACCEPTANCE.md](ACCEPTANCE.md). Host validation runs the packaged GPT manager with synthetic auth files and transport, as well as setup rerenders after GLM international/custom connection changes. It does not validate a real provider account.
