# Architecture review record

Current-state update: internal audit gaps were completed in 1.1.0 and later releases. The user authorized reference archival on 2026-09-09 after successful use; see [REFERENCE_ARCHIVE_2026-09-09.md](REFERENCE_ARCHIVE_2026-09-09.md). Historical retention decisions below are preserved as history, not current blockers.

Historical source paths below use `deepseek/`; after the authorized 2026-09-09 rename, their current prefix is `llm-provider/`. The newer [capability audit](CAPABILITY_PARITY_AUDIT.md) records additional gaps and supersedes any unconditional completeness claim in this history.

Review date: 2026-09-08  
Reviewed state: the current worktree and the locally built `artifacts/packages/llm-provider-1.0.0.vsix` candidate  
Status: historical findings and release follow-ups retained below. Latest fixes: [DEFECTS_1.0.6.md](DEFECTS_1.0.6.md) resolves the GPT refresh and GLM setup items that were deferred in [1.0.5](DEFECTS_1.0.5.md).

This review was read-only with respect to runtime code. No runtime implementation, test, package, or reference-project directory was changed or removed as part of the review. The existing 1.0.0 candidate and its earlier test/host evidence remain available, but that evidence does not establish the untested behavior described below. The user's earlier successful model-call report retains its original scope and is not expanded by this review.

The architectural conclusion is narrower than the previous delivery wording: a single extension entry and vendor are in place, but shared-capability ownership, model-identifier consistency, and tests for the new adapter layer have not converged. The current state should not be described as architecturally clean or wholly complete.

## AR-001: shared vision has a GLM-owned implementation boundary

Status: pending. Evidence: `deepseek/src/vision_plugin.ts:2-8` imports GLM vision service, auth, resolution, image-store, segment, and replay modules directly; line 21 constructs the shared service with GLM `AuthManager`. The shared policy surface itself reads `llmProvider.vision` at lines 26-28.

The implementation behind that shared surface remains GLM-owned. `deepseek/src/glm/provider/vision/service.ts:90-91` chooses the automatic GLM vision model and resolves a GLM connection, including that connection's credential. `deepseek/src/glm/provider/vision/sources/endpoint/config.ts:14-16` persists the proxy source/configuration under `llmProvider.glm.visionProxy.*`. `deepseek/src/glm/provider/vision/sources/vscode/index.ts:118`, `:125`, and `:139` read or update `llmProvider.glm` settings.

Impact: other backends can call a nominally shared module whose service selection, storage namespace, automatic defaults, and credentials are still governed by GLM. The default `inherit` path is intended to preserve DeepSeek/GPT behavior, but the ownership boundary makes that invariant harder to reason about and test independently.

Recommended direction: define a backend-neutral vision configuration and injected service contract. Keep GLM automatic model/credential resolution as a GLM implementation supplied through that contract. Verify that importing and registering the shared capability alone performs no preprocessing, network request, credential lookup, or route change for DeepSeek/GPT.

Verification state: source path confirmed. No new runtime test or UI reproduction was performed in this review.

## AR-002: custom GLM public and internal model IDs can select different vision policies

Status: reproduced; remediation pending. Evidence: `deepseek/src/glm_adapter.ts:19` removes a `glm/` namespace for internal lookup. During catalog construction, line 25 prefixes a custom model such as `team-coder` as public ID `glm/team-coder`, but calls `vision.acceptsImages("glm", model.id, ...)` with the unprefixed internal ID. The vision manager stores the selected public model ID at `deepseek/src/vision_plugin.ts:74-80`. Request processing then calls `vision.mode` and `vision.prepare` with the public ID at `deepseek/src/glm_adapter.ts:32` and `:35`.

Impact: a policy saved for `glm/team-coder` can be used during request preparation while the catalog capability calculation looked up `team-coder`. A custom model configured for `proxy` or `mcp` may therefore still advertise `imageInput: false`, which can prevent the UI from accepting an image before the request path gets a chance to apply that policy.

Recommended direction: establish one explicit public/internal model identity mapping and use it at every catalog, policy, request, and persistence boundary. Add tests for a custom GLM model from manager state through public catalog ID, vision-policy save, refreshed image capability, and request preprocessing.

Verification state: reproduced against the actual compiled `deepseek/out/glm_adapter.js` and `deepseek/out/vision_plugin.js` with a simulated VS Code host and GLM provider. The policy map was `{"glm/team-coder":"proxy"}` and the mock provider returned `{id:"team-coder", capabilities:{imageInput:false}}`. The actual adapter returned public ID `glm/team-coder` with `imageInput:false`, while the actual vision processor returned `mode("glm", "glm/team-coder") === "proxy"` and `acceptsImages("glm", "glm/team-coder", false) === true`. All assertions passed, the result recorded `reproduced:true`, and `networkCalls:0`. This confirms the adapter-layer behavior without contacting a service. A real UI reproduction has not been performed, and no fix is included.

## AR-003: the new adapter and shared-vision connection layer lacks direct tests

Status: pending. A search under `deepseek/test` found no direct test named for or importing `GlmAdapter`, `glm_adapter`, `vision_plugin`, or `VisionProcessor`. The 520 GLM behavior tests validate the migrated GLM subsystem and remain valuable; they do not substitute for tests across the new unified adapter boundary.

The isolated host test at `deepseek/test/host/index.cjs:25-33` verifies built-in catalog membership and optional enablement. Lines 39-53 cover a Qwen missing-credential request and preservation of the built-in `glm-5.3` catalog entry; lines 55-63 cover Qwen channel refresh. It does not exercise a custom namespaced GLM model or the shared vision policy from UI persistence through catalog capability and request preparation.

Recommended direction: add focused adapter tests plus one isolated-host case for a custom GLM model and explicit proxy/MCP policy. Preserve the existing 520 subsystem tests rather than treating new connection-layer coverage as their replacement.

Verification state: test inventory and host assertions inspected. No new tests were run during this review.

## AR-004: the shared provider remains highly concentrated

Status: pending maintenance work. `deepseek/src/provider.ts` currently contains 2,663 physical lines. It includes the shared request provider, conversion and streaming coordination, tool handling, cache/usage/status behavior, and the unified routing types/classes at lines 2597-2663.

Line count alone is not a defect. The risk comes from several independently changing responsibilities sharing one large module, increasing review cost and the chance that a backend-specific change affects established DeepSeek/GPT behavior.

Recommended direction: extract responsibilities incrementally behind existing behavior contracts, beginning with seams already covered by tests. Avoid a broad rewrite; each extraction should keep request bodies, streaming boundaries, tool events, cancellation, cache isolation, and picker behavior unchanged.

Verification state: source responsibility and physical line count confirmed. No maintainability refactor is included in this review.

## Confirmed positive structure

- `deepseek/src/extension.ts:101-130` constructs child providers and registers one `llm-provider` vendor through one `UnifiedChatModelProvider`.
- `deepseek/src/provider.ts:2597-2663` defines the common runtime provider contract and isolates child catalog failures/model ownership during unified catalog and request routing.
- Qwen binds requests to connection identity/configuration snapshots in `deepseek/src/qwen_backend.ts:91-112`; Qwen channel credentials are endpoint-specific in `deepseek/src/qwen_channels.ts:47-81`.
- GLM credentials use SecretStorage with endpoint-specific identity, documented at `deepseek/src/glm/auth.ts:11-24`.
- Shared transport retry behavior starts at `deepseek/src/transport.ts:23`; shared cancellable SSE line decoding starts at `deepseek/src/sse.ts:4`.

These are real consolidation gains. They support the statement that the unified entry exists; they do not resolve AR-001 through AR-004.

## Second independent verification

The second review pass combined another source/test inventory with a read-only Node `vm` harness around the compiled adapter and vision modules. It made no file writes and no network calls. Results:

- AR-001 was reconfirmed from the direct GLM imports, GLM automatic model/credential resolution, and `llmProvider.glm.visionProxy.*` storage/configuration paths. It remains a boundary/ownership finding; no new behavioral claim was added.
- AR-002 was dynamically reproduced as described above and is no longer only a static inference.
- AR-003 was reconfirmed: no direct `GlmAdapter`/`glm_adapter`/`vision_plugin`/`VisionProcessor` test was found, and the existing host test remains limited to its documented catalog, missing-key, and Qwen refresh assertions.
- AR-004 was reconfirmed at 2,663 physical lines. The finding remains based on the combination of concentrated responsibilities and size; line count alone is not treated as a defect.

Two candidates were explicitly excluded from the finding list. GLM MCP enablement is read during registration, but the manifest tells users that changing the switch requires a reload, so that behavior is consistent with its declared contract. `VisionMode: "off"` is explicitly rejected when image input reaches `glm/provider/vision/resolve.ts`, so it is not recorded as an unimplemented mode.

This verification changed only the confidence/status of the recorded findings. It did not modify runtime code, run a package build, delete reference directories, or authorize remediation.

## Scope decision on reference projects

The user explicitly directed that `qwen/` and `GLM-for-copilot-main/` remain for now. Their deletion is no longer an outstanding approval request or a completion criterion for this review. Keeping them temporarily must not be described as proof that the unified architecture is complete.

## 1.0.3 remediation result

- **AR-001 resolved:** `vision_plugin.ts` owns backend-neutral policy, cancellation, recursion protection, injected processor registration and lifecycle. `shared_vision_service.ts` supplies the same explicit API-endpoint or VS Code-LM proxy source to every backend. GLM automatic model/credential selection is a separately injected `glm` strategy and is unavailable when that strategy is absent. Model/prompt configuration and endpoint-bound proxy state use `llmProvider.vision`, without reading or migrating old GLM proxy keys or credentials.
- The implementation now physically lives under `src/shared/vision`, `src/shared/replay`, and `src/shared/segment.ts`; the former GLM provider subtrees are absent and no compatibility re-export remains. A source-boundary test enforces that shared code cannot import GLM auth, configuration, endpoints, provider internals, or the automatic service.
- **AR-002 resolved:** `GlmAdapter` computes the public model ID once and uses it for capability and request policy. Built-in and custom IDs are covered across inherit/off/native/proxy/MCP.
- **AR-003 resolved:** direct adapter/public-vision tests cover backend isolation, cancellation before delegation, error paths, recursive bypass, duplicate registration, disposal, custom-model capability consistency, explicit endpoint precedence, injected automatic strategy and physical dependency ownership. The GLM/unified suite now has 45 files and 537 passing tests.
- **AR-004 resolved to the justified boundary:** `RuntimeModelProvider` and the sole-vendor catalog/request/token router moved to `unified_provider.ts`. The remaining provider keeps the coupled DeepSeek/GPT protocol, stream, tool, cache and usage behavior; it was not fragmented merely to reduce its line count.

The original finding sections remain as the audit trail. Their “pending” statements describe the reviewed 1.0.0 state; this result section is the current 1.0.4 status.

## 1.0.4 independent defect follow-up

Two P2 issues reproduced against compiled 1.0.3 were addressed together. A literal custom upstream ID beginning with `glm/` could not round-trip because the public namespace prefix was removed unconditionally; 1.0.4 escaped that case while preserving ordinary and built-in IDs. Its mapping was incorrectly described as collision-free: a leading-`~` counterexample was later reproduced and corrected in 1.0.5. The vision configuration command also treated a handler's `void` result as evidence that no handler existed, opening both the proxy panel and fallback settings; it now branches on handler presence and propagates errors without opening the fallback.

The 1.0.4 regression set covered built-in IDs, ordinary custom IDs, slash-containing IDs, literal `glm/` IDs, those coexistence examples, synchronous handlers, asynchronous handlers, absent handlers and thrown errors. That release's suite had 45 files and 542 tests. The new reserved-marker combinations, credential races and current validation results are in [DEFECTS_1.0.5.md](DEFECTS_1.0.5.md); its deferred items remain open.
