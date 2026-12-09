# 1.0.5 credential and model-identity fixes

Historical paths use `deepseek/`; the current project directory is `llm-provider/`. This release record remains historical; current capability status is in [CAPABILITY_PARITY_AUDIT.md](CAPABILITY_PARITY_AUDIT.md).

Date: 2026-09-08. Reviewed baseline: candidate 1.0.4 in the existing isolated worktree. This release is limited to the two user-authorized fixes and adjacent credential writes with the same asynchronous destination-reselection cause. Reference projects remain present. No real credentials or paid service calls were used.

## P1: GLM credential destination changes during input

The originating review reproduced the failure with actual 1.0.4 compiled modules and a simulated host: open the key prompt for endpoint A, change the same channel to endpoint B, submit A's fixture key, and observe storage under B's endpoint hash. New formal tests reproduced this in all four credential channels, plus the model manager's set and clear dialogs, before implementation changes.

`deepseek/src/glm/auth.ts:27` now captures an immutable channel/resource/base-URL/secret-key target. `assertCurrentTarget` validates that identity before opening a captured target and again immediately before storage. There is no asynchronous gap between that last check and invoking storage with the captured key. A changed destination raises a localized error and leaves both endpoints' credentials untouched; the user reopens the action after confirming the connection. The prompt title displays its destination URL. A configuration change after SecretStorage has accepted a write cannot retarget that already-captured key.

The GLM command picker (`deepseek/src/glm/provider/index.ts:224`) captures targets before loading their credential states. Model-manager set/clear dialogs (`deepseek/src/glm/manager/panel.ts:266`) also capture before waiting; they ignore submissions after closing and reject a changed resource. Reads for an explicit destination do not need to consult the current default connection. Existing official OpenAI/Anthropic credential sharing and all four billing channels remain intact.

Adjacent inspection found the same cause in the two vision proxy save entrypoints: after awaiting configuration writes, `setApiKey` used to resolve a newly current URL. Failing-first tests reproduce a concurrent window changing A to B during the save. `ManagerVisionController.save` and the proxy panel now pass their submitted configuration to the required `VisionProxyConfigStore.setApiKey` parameter. This contract saves that key only to the submitted URL, irrespective of subsequent configuration writes; it does not copy an existing credential or fall back to another channel.

Validation: deferred prompts, all four channels, unrelated setting changes, billing-channel changes, workspace-scoped destinations, delayed storage, prompt cancellation, SecretStorage failure, manager close, picker set/clear, and both proxy entrypoints. The tests use in-memory secrets and synthetic `*.example` URLs.

## P2: reserved escape marker collides with legal model names

The earlier “collision-free” statement for 1.0.4 was incorrect. Both raw `glm/team-coder` and raw `~glm%2Fteam-coder` produced `glm/~glm%2Fteam-coder`. The new combination regression failed before the fix: 407 distinct names produced only 403 public IDs.

`deepseek/src/glm_adapter.ts:133` now assigns three disjoint public-ID ranges:

| Raw name class | Public form | Decode |
| --- | --- | --- |
| Begins `glm-` | unchanged | unchanged |
| Begins `glm/` or `~` | `glm/~` + `encodeURIComponent(raw)` | decode once after the marker |
| Every other name | `glm/` + raw | strip only the namespace |

Escaping every leading `~` reserves the complete escape range, including names that already contain percent escapes or multiple markers. Percent encoding is applied only in that range; ordinary percent-containing names stay literal. No Unicode normalization or repeated decoding occurs. For valid Unicode model names, each branch is injective and the three output ranges do not overlap. `ownsModel` matches canonical public catalog IDs rather than accepting alternative encodings of a decoded name.

Examples: `team-coder` stays `glm/team-coder`; raw `glm/team-coder` stays `glm/~glm%2Fteam-coder`; raw `~glm%2Fteam-coder` becomes `glm/~~glm%252Fteam-coder`. Users of leading-`~` names must reselect their model and use its new public ID for vision policy. Old ambiguous policies are not copied or guessed. Built-in names, ordinary names and the existing escaped `glm/` form remain stable.

Validation: the 407-name deterministic combination property covers reserved markers, percent signs, encoded slashes, nested prefixes, slash paths, CJK, supplementary Unicode and combining characters. Adapter integration tests create formerly colliding models together, then verify catalog ownership, per-model vision keys, request IDs and token-count IDs for inherit/native/proxy/MCP/off. Foreign backend IDs and noncanonical encoded aliases are rejected. The exact-package isolated host additionally lists the collision fixtures together and routes token counts and missing-key requests for each.

## Deferred by the user — unchanged

Historical status at the 1.0.5 release. The user subsequently authorized both fixes; their implementation and verification are recorded in [DEFECTS_1.0.6.md](DEFECTS_1.0.6.md).

- GPT OAuth refresh: `deepseek/src/chatgpt_auth.ts` reads its snapshot before acquiring the lock; a concurrent rotation can leave a waiter using the earlier snapshot, and the lock-timeout path permits an unlocked write. This is an existing baseline issue, reported by the originating review. No fix or new live verification was performed here.
- GLM setup status: `deepseek/src/setup.ts` still uses the China Coding Plan secret and explanation rather than reflecting the selected GLM connection. This remains a recorded UI issue; the setup implementation was not changed.

Both deferred source files have the same SHA-256 before and after this release's work. Previous user-reported successful model calls retain their original scope and do not prove these deferred paths safe.

## Release verification

Full local suite: 46 GLM/unified-boundary files, 563 tests, plus all existing DeepSeek/GPT/Qwen and loopback transport checks. No previous tests were removed. Lint and TypeScript compilation pass. The detailed log is `artifacts/acceptance/1.0.5-full-tests.log`. Final package hash and exact-package host evidence are recorded in [ACCEPTANCE.md](ACCEPTANCE.md).
