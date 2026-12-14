# SoL-Pi → dsh-sol-pi migration

Target: dsh `0.3.0-rc.2`. Source: SoL-Pi `src/sol-pi` (MIT). This document separates exact parity, dsh adaptation, and known gaps. No core dsh code was modified.

## Parity and adaptation matrix

| Mechanism / piece | Status | Notes |
|---|---|---|
| Config loader + validation (`version: 1`, feature flags, reducer route strings, `cacheWriteReadRatio`) | **At parity** | Same error messages/validation; loader checks `$DSH_HOME/agent/sol-pi.json`, `$DSH_HOME/sol-pi.json`, and falls back to legacy `~/.pi/agent/sol-pi.json` when `DSH_HOME` is unset. Project `.dsh/sol-pi.json` or `.pi/sol-pi.json` is opt-in via row `projectConfig: true` because dsh has no project-trust flag. Explicit row `enabled` overrides file flags. |
| Action Fusion file queue, path normalization, `resolveToolPath`, then_run markers (`succeeded/failed/skipped`) | **At parity (pure logic)** | Ported `file-queue.ts` and then_run semantics; marker strings identical. |
| Action Fusion tool definitions | **Adapted** | Registered per agent through `agent/created` (and existing `ctx.agents.list()` agents) on `agent.ctx`, so the agent scope shadows both host-global and preset-scoped `tool-fs` definitions (Web presets work without patching `tool-fs`). Schemas use dsh argument names (`file_path`, `old_string`, `new_string`, `replace_all`) and canonical outputs/presenters. Mutation uses `ctx.fs` + `fs/write-intent`/`fs/edit-intent` + `fs/observed`. Follow-up uses `ctx.shell.resolve/execute` in session cwd with sandbox policy. Success/failure content is applied through `projectContent` + `tools/post-execute`. |
| AF sandbox escalation | **Adapted (structural)** | Advertises `sandbox_permissions` / `justification` when `ctx.fs.sandboxMode` is set, resolves `ctx.sandboxPolicy` and asks `ctx.approval` with the same widening ladder; localized approval `displayReason` and dsh-sandbox error class identities are not imported (plain `HarnessError` codes used). |
| AF disabled behavior | **At parity** | No tools, listeners, or agents attach when disabled; built-in `tool-fs` definitions remain active. |
| Observation Pack hash/id, threshold, full-send count, placeholder, store safety, paging, ledger | **At parity (pure logic)** | Same `obs_` id formula, `O_EXCL/O_NOFOLLOW/0600` store, symlink/hash checks, 16 KiB/400-line recall paging with 2-line header, JSONL ledger. |
| Observation Pack hook/projection | **Adapted** | Pi `context` clone rewrite replaced by durable `sol-pi/observation-pack` `@messageProjection` event appended from `agent/pre-step`; pure projection validates by seq/content hash/id/sizes and replays deterministic placeholders. Storage root is `$DSH_HOME/sol-pi/<sessionId>/observation-pack`. |
| Observation Pack disabled | **At parity** | No tool, projection registration, listener, or I/O. |
| EPR archive, receipt schema/prefix, quote validation, regexes, config defaults | **At parity (pure logic)** | Identical receipt prefix `sol_pi_evidence_receipt_v1`, schema `sol-pi-evidence-receipt/1`, evidence kinds/limits, failure-evidence requirement, likely-secret/diagnostic regexes. |
| EPR integration | **Adapted** | Pi `tool_result` handler replaced by `tools/post-execute` waterfall around `next()` so it composes with AF blocking/accept decisions and failures keep original content. Provider call uses `ctx.llm.stream` instead of Pi model registry; journal is JSONL under the session reducer root instead of non-context Pi session entries. Fused `then_run` output is extracted from the rendered marker block and projected back preserving confirmation/marker. |
| EPR status/exit handling | **Adapted** | dsh bash reports non-zero exits as non-error tool results with structured `value.exitCode`; EPR treats `result.isError || exitCode !== 0 || timedOut/aborted` as failure status and validates receipts against that status. |
| OCC economics/plan/state/projection pure logic | **At parity (ported)** | `economics.ts` copied verbatim; `plan.ts` copied verbatim; `state.ts` ports all transitions/validation (entry shape generalized for dsh); `projection.ts` ports identity-based token pricing/dropped/ambiguous handling and a tail-cut estimator. |
| OCC runtime integration | **Adapted** | Registers `update_plan` tool. State persisted as plugin-owned JSON file. Boundary evaluated on next `agent/pre-step`; compaction delegated to preset compaction via `agentPresets.serviceFor(agent, "compaction")` (host `ctx.compaction` fallback) calling `compactIfNeeded({session, options:{provider,model}}, "pressure", signal)` only when the decision says compact; continuation reminder appended to next step messages (no abort/restart/agent_settled cycle). |
| OCC disabled | **At parity** | No tool/listener/state writes. |

## Gaps and deliberate degradations

### Action Fusion

- **No exec-host routing.** Replacement tools always use local `ctx.fs`; non-local `exec.host` calls are not routed through `ctx.execHosts` like dsh tool-fs. `then_run` also uses local `ctx.shell`.
- **Assert-unchanged hash is local.** `assertUnchangedBeforeCommand` reads the resolved local path with Node `fs`; remote execution worlds are not covered.
- **Diff presentation is simplified.** `computeHunkDiffs` emits one whole-file before/after diff instead of dsh tool-fs contextual 3-line hunks; model-facing output is identical.
- **No TUI savings banner/status.** dsh has no Pi `ui.notify` equivalent in this bundle; no notification is emitted.
- **Sandbox approval audit text** omits dsh's localized `displayReason`; codes are carried via `HarnessError.code` rather than `SandboxEscalationError` (not a declared dependency).
- **Nested codemode call ids** are not suppressed from notifications because no notification exists; behavior markers still work.

### Observation Pack

- **Projection event vs Pi context clone.** Replacement is durable and only applies at session surface derivation; the stored original `tool/result` event is kept. No mid-conversation structured clone occurs.
- **Event type registration workaround.** dsh `0.3.0-rc.2` has a module-static known-event set checked by detached format restoration. While enabled, the plugin adds `sol-pi/observation-pack` to `KNOWN_SESSION_EVENT_TYPES` at `apply` so live persistence restore accepts it. Offline/detached readers that do not load this plugin (or register the same projection/type) cannot replay the event; fail-closed is intentional.
- **Tool name resolution** uses preceding `tool/call` events; if a result has no matching `tool/call` the archive tool name falls back to `"tool"` (affects placeholder/archive id only).
- **Trigger point.** Packing runs on `agent/pre-step` before the next request and verifies target seq is a current surface node; there is no per-request context hook beyond that. Eager truncation runs earlier: host `dsh-spill-policy` on `tools/post-execute`, and Web presets' `dsh-compaction-tool-result-pruner` (8192-char threshold) which trims large results before the first full sends. Use a preset without the pruner or raise its threshold, and raise/disable `spill-policy.maxInlineTokens`, for full deferred-pack parity.
- **Nested program results** are handled as ordinary surface tool results if they appear as `tool/result` events; there is no Pi codemode special case.
- **No TUI savings notification** (same reason as AF).

### Evidence-Preserving Reducer

- **Model availability check.** `ctx.llm.listProviders()` is checked for the configured provider; dsh has no synchronous `modelRegistry.find`, so an unlisted model id under a live provider surfaces as a provider response error/stream failure and fails open (`model-response-error` / `model-call-exception`) rather than `reducer-model-unavailable`.
- **Request options.** dsh `GenerateOptions` has no `cacheRetention` or `timeoutMs` field; timeout is enforced locally via AbortSignal. Session id is not forced into the auxiliary call (run id remains in journal/receipt/archive identity).
- **Body source.** EPR archives the model-facing result text (including dsh truncation notices) rather than reading a spill/full-output file; quotes therefore validate against exactly what the model saw.
- **Journal format.** Pi non-context custom session entries become append-only JSONL lines at `$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/journal.jsonl`; they do not enter the dsh session log.
- **Metadata/details.** dsh post-execute decisions can replace content (and block/accept) but not the persisted `meta` blob; reducer evidence metadata lives in the receipt/journal, and original meta is preserved.
- **Savings notification** is absent (no TUI).
- **No full-output file path allowlisting.** `detailsFullOutputPath` is exported for compatibility but dsh bash result details do not carry Pi's `pi-bash-*.log` path; only inline/spill text is used.
- **Fail-open paths** are tested: missing/down provider, stream error, timeout/exception, invented quote, schema mismatch, missing failure evidence, oversized source, likely secret, non-smaller receipt.

### Online Context Compact

- **State durability.** State lives in a plugin-owned JSON file, not the session log; forks do not inherit it and deleting the file resets state. It does survive process restart for the same session id/home.
- **No turn abort/restart.** Pi OCC aborts the run at the boundary, compacts at `agent_settled`, and resumes with a follow-up turn. dsh integration evaluates at the next `agent/pre-step`, asks `ctx.compaction.compactIfNeeded` before the next request, and appends the continuation reminder to that step's admitted messages. No `session_before_compact` threshold cancellation or agent_settled barrier exists in this integration.
- **Backend owns the actual cut.** OCC only gates whether compaction is requested; `ctx.compaction` (`dsh-compaction-basic`) applies its own threshold/retention/range rules and may return `null`. There is no OCC-specific summary instruction (`BOUNDARY_COMPACTION_INSTRUCTIONS` is exported/ported but the dsh compaction seam exposes no custom-instructions parameter), and `compactNow` is not called (it requires an idle maintenance turn).
- **Projection estimator approximation.** dsh has no Pi `findCutPoint`/`buildSessionProjection`; `projection.ts` provides identity-keyed token matching and a tail-cut estimator used for pricing. Actual removal tokens are estimated from the dsh session surface rather than Pi entry types/context edits.
- **Compaction failure/skip reminders.** On compaction backend failure/skip the original step proceeds unchanged with a warning log; `SKIPPED_COMPACTION_REMINDER` / `COMPACTION_FAILED_RESUME_REMINDER` are exported constants for compatibility but not injected in this release.
- **No plan-only-attempt suppression/cooldown beyond state economics** and no custom session skipped event; cooldown uses the ported `requestsSinceLastCompaction` field and persisted state.
- **Progress/handoff/correction helpers** (`recordCompletedPlanHandoff`, `recordCorrection`) are ported and tested but only `recordBoundary`, `recordProviderRequest`, `recordCompaction` are wired to live dsh hooks (no Pi `input`/correction event equivalent used).

## Bundle and configuration notes

- `cordis.patch.yml` only inserts the four `sol-pi-*` rows; it does not patch `tool-fs` or any preset row. Action Fusion shadows `edit`/`write` at the agent scope on `agent/created`, covering both global and preset-scoped `tool-fs` registrations.
- Rows have no `enabled` default in the patch, so omitting `enabled` consults the SoL-Pi JSON config (row `enabled: true/false` overrides it).
- Verification performed: `pnpm typecheck`, `pnpm test` (71 tests), `pnpm build`, dry `dsh --profile <temp> --dump-config` with the bundle installed, and a Web-profile boot (`dsh --profile <temp> web --no-open`) that started cleanly with the plugin loaded.
