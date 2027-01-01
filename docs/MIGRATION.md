# SoL-Pi → dsh-sol-pi migration and parity audit

> **Draft / merge-blocked — do not use as a production drop-in yet.**
> This port tracks Draft PR #1. PR #2 fixed several runtime defects, but five merge blockers remain (listed under [Remaining merge blockers](#remaining-merge-blockers)) and no v2 flow has been verified end-to-end against a real DSH host or official provider APIs after PR #2. Throughout this document, **"At parity (pure logic)" means only that pure functions/ports match upstream behavior in Vitest unit tests using fake contexts** — it is **not** a claim of full plugin parity, real-host verification, or production readiness.

## Scope, upstream provenance, and license

- **Target runtime:** DSH `0.3.0-rc.2` for development/typechecking; `package.json` `engines.dsh` declares `>=0.3.0-rc.2 <0.4.0`, Node `>=22.19.0`.
- **Upstream repository:** [NVlabs/SoL-Pi](https://github.com/NVlabs/SoL-Pi), official `main` at `9f54964`. Official SoL-Pi V2 merged on 2026-12-17 via PR #138.
- **Current upstream paths (verified at `9f54964`):**
  - **V1:** `src/sol-pi/` — entry `src/sol-pi/index.ts` plus `config.ts`, `runtime-paths.ts`, `shell-options.ts`, `tui.ts`, and:
    - `src/sol-pi/extensions/action-fusion/` (`index.ts`, `file-queue.ts`, `then-run.ts`)
    - `src/sol-pi/extensions/observation-pack/` (`index.ts`, `ledger.ts`, `observation.ts`)
    - `src/sol-pi/extensions/evidence-preserving-reducer/` (`index.ts`, `archive.ts`, `candidate.ts`, `config.ts`, `journal.ts`, `provider.ts`, `receipt.ts`)
    - `src/sol-pi/extensions/online-context-compact/` (`index.ts`, `extension.ts`, `tools.ts`, `economics.ts`, `plan.ts`, `projection.ts`, `state.ts`)
  - **V2 Model Switch (Pi):** `src/model-switch/pi/` — `extension.js`, `pi-entry.ts`, `lib/{jobs,policy,savings,session,summarizer}.js`, `test/*.test.js`.
  - **Historical path note:** `v2/pi` is only the path at commit `79550de` (and earlier). Upstream commit `6d1fa64` moved it under `src/` to `src/model-switch/pi` (at `79550de`, V1 was already at `src/sol-pi`; there was no `src/extensions` root at `79550de`). Between `79550de` and `9f54964`, all V2 Pi `.js` files are byte-identical (only the directory rename and a single link line in `README.md` changed), and V1 `src/sol-pi` has zero diff. `79550de` and `9f54964` therefore share the same V1/V2 Pi logic.
  - **Upstream symbols checked at `9f54964`:**
    - `src/model-switch/pi/extension.js` exports `createController`, `installWith`, `piPackage`, `parseDecision`, `JUDGE_INSTRUCTIONS`, `RETURN_INSTRUCTIONS`, `CLAUDE_RETURN_INSTRUCTIONS`, `HANDBACK_NOTE_SYSTEM`, `NO_NOTE`, `NOTE_HEAD`, `CHEAP_NOTE`, `REVIEW_NOTE`, `MEASURED_CHEAP_NOTE`, `QUALITY_RULE`, `yieldMsFor`, `yieldNote`, `yieldText`, `CLAUDE_CODE_BASH_TIMEOUT_MS`, `GPU_CLAUDE_BASH_TIMEOUT_MS`, `hasGpu`. Its Pi hooks are `turn_end`, `agent_end`, `before_provider_request`, `context`, `session_before_compact`, `model_select`, `session_start`, `session_tree`, `before_agent_start`, and `tool_result` (only when wrapping bash).
    - `src/model-switch/pi/lib/jobs.js` exports `backgroundJobs` (`lib/policy.js` and `lib/savings.js` export pure policy/savings helpers; `lib/session.js` exports hand-off span/entry helpers).
    - `src/model-switch/pi/lib/summarizer.js` exports `resolveCheapModel`, `resolveHandoffModel`, `resolveJudgeModel`, `callCheap`, `parseReply`.
- **Out of scope (present upstream, not ported):** Codex and Claude Code Model Switch HTTP proxies, Agent Swarm (Ultra, `src/swarm/`), SoL-Studio (`src/studio/`), Voxt Fast, and non-Pi Model Switch clients.
- **License and attribution:** upstream is MIT, with `Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.` and `SPDX-License-Identifier: MIT` headers in upstream source files. This package is MIT (`package.json` `"license": "MIT"`) and its root `LICENSE` retains NVIDIA's exact copyright line and MIT text, satisfying MIT's notice-preservation condition for substantial portions. Accuracy note: most ported `.ts` files in this repository **do not** repeat the per-file SPDX banner — some carry a short provenance comment (e.g. `src/v2-handoff/summarizer.ts` still cites the historical `v2/pi/lib/summarizer.js` path in a comment) and most carry none — so do not strip root `LICENSE` from distributions. No upstream or DSH core code was modified in place; adaptation happens in this package's wrappers and ports.

## Version compatibility

DSH evaluates `engines.dsh` via `semver.satisfies(runtimeVersion, range, { includePrerelease: true })` (`app-boot/src/plugin-compatibility.ts`) and blocks plugin installation/activation on unmet ranges unless a version exemption is granted.

- `0.3.0-rc.2` satisfies the range and is the only verified build target (types/tests).
- `0.4.0-rc.2` also satisfies `>=0.3.0-rc.2 <0.4.0` because `includePrerelease: true` admits `0.4.0` prereleases below `<0.4.0`; it is **not** a verified support target.
- `0.4.1-alpha.x` (checked against upstream DSH `dsh-v0.4.1-alpha.2` source) fails `<0.4.0` and is **not** admitted without exemption. Even with an exemption, Action Fusion `write` fails on `0.4.1` because `ctx.fs.writeText` now takes `FsWriteOptions` (`{ createMode, expected? }`) as its third argument instead of positional `FsWriteIntent` and its backend validation throws `FS_INVALID_ARGUMENT` (blocker e).

## Local build, installation, and manual configuration migration

The package is **not on npm** (`dsh-sol-pi` returns 404); install from a local checkout build:

```sh
git clone <this-repository-url> dsh-sol-pi
cd dsh-sol-pi
pnpm install
pnpm build
dsh plugin --profile web add /absolute/path/to/dsh-sol-pi
dsh --profile web --dump-config
```

`pnpm build` compiles host plugins to `lib/` and generates the prebuilt Web client bundle `lib/client.js`. After `--dump-config`, verify that the bare row `sol-pi-bundle` and the six `sol-pi-*` mechanism rows are present. Use DSH `0.3.0-rc.2` (without version exemptions) to match `engines.dsh`.

### There is no automatic `sol-pi.json` migration

Mounted rows never read `sol-pi.json` feature flags and never read `projectConfig`. Row `disabled` is the **only** activation switch; there is no `config.enabled`. To migrate from a Pi/SoL-Pi `sol-pi.json`:

1. Set each row's `disabled` explicitly. **Watch the default mismatch:** `DEFAULT_CONFIG` in `src/config.ts` defaults every JSON flag to `false` (including when no JSON file exists), whereas the bundle `cordis.patch.yml` enables Action Fusion and Observation Pack (`disabled: false`) and disables the other four (`disabled: true`).
2. Copy tuning values into row `config` (all tuning fields are volatile and editable live via the Web Plugins page once the row is enabled, or via profile `cordis.patch.yml` overrides).

| Old `sol-pi.json` / Pi env | New row and setting | Notes |
|---|---|---|
| `actionFusion` (bool) | `sol-pi-action-fusion` `disabled` (`false` when enabled) + `config.thenRunDefaultTimeoutSeconds` | `thenRunDefaultTimeoutSeconds` has no JSON equivalent; default `0`. |
| `observationPack` (bool) | `sol-pi-observation-pack` `disabled` | Optional `config.thresholdBytes` (`10240`), `config.fullSends` (`2`). |
| `evidencePreservingReducer` (bool), `evidencePreservingReducerModel`, `evidencePreservingReducerProvider` | `sol-pi-evidence-preserving-reducer` `disabled` + `config.reducerModel`, `config.reducerProvider` | Optional `config.minBytes` (`4096`), `config.timeoutMs` (`90000`). Old model defaults remain `gpt-5.6-luna` / `openai-codex`. |
| `onlineContextCompact` (bool), `cacheWriteReadRatio` | `sol-pi-online-context-compact` `disabled` + `config.cacheWriteReadRatio` | Optional `config.keepRecentTokens` (`20000`). |
| `v2Handoff` (bool) | `sol-pi-v2-handoff` `disabled` | `v2Handoff` JSON key and `SOLPI_V2_HANDOFF` are ignored by the row. Configure `config.handoffModel`, `judgeModel`, `summaryModel` (`provider/model-id`, `""` falls back to `SOLPI_HANDOFF_MODEL` / `SOLPI_JUDGE_MODEL` / `SOLPI_SUMMARY_MODEL` or built-in measured pairs). Keep `pricedCompaction: false` unless deliberately testing non-atomic cuts. |
| `v2BashYield` (bool), `SOLPI_V2_BASH_YIELD` | `sol-pi-v2-bash-yield` `disabled` | `v2BashYield` JSON key and `SOLPI_V2_BASH_YIELD` are ignored by the row. Optional `config.yieldMs` (`0`), `config.gpu` (`false`), `config.maxJobs` (`64`). |

Example profile `cordis.patch.yml` overrides (appended/merged by row `id`):

```yaml
- id: sol-pi-action-fusion
  disabled: false

- id: sol-pi-evidence-preserving-reducer
  disabled: false
  config:
    reducerProvider: openai-codex
    reducerModel: gpt-5.6-luna
    minBytes: 4096
    timeoutMs: 90000

- id: sol-pi-v2-handoff
  disabled: false
  config:
    handoffModel: '' # or 'provider/model-id' known to your DSH llm catalog
    judgeModel: ''   # or SOLPI_JUDGE_MODEL fallback
    summaryModel: '' # or SOLPI_SUMMARY_MODEL fallback
    pricedCompaction: false

- id: sol-pi-v2-bash-yield
  disabled: false
  config:
    yieldMs: 0
    gpu: false
    maxJobs: 64
```

Hand-off ↔ bash-yield job hand-over additionally requires **both** `sol-pi-v2-handoff` and `sol-pi-v2-bash-yield` enabled and attached to the same agent; with hand-off alone, `bashDisabled` stays `true` for job takeover.

## Parity and adaptation matrix

Legend for **Status**:
- **Pure logic at parity (mock-tested):** pure functions/prompts/parsers ported and unit-tested; runtime integration may still differ.
- **Adapted (mock-tested only):** wired to DSH services/hooks and covered by fake-context Vitest tests, **not** verified E2E in a real DSH host.
- **Degraded:** intentional missing capability relative to Pi.
- **Merge blocker:** unresolved defect/risk listed in [Remaining merge blockers](#remaining-merge-blockers).

| Mechanism / piece | Status | Verified notes (code-checked) |
|---|---|---|
| Config loader + validation (`src/config.ts`, `version: 1`) | **Migration/reference only** | Same error messages and search paths (`.dsh` then `.pi` under cwd only when `allowProjectConfig = true`; `<agentDir>/sol-pi.json`; `$DSH_HOME/sol-pi.json`; `~/.pi/agent/sol-pi.json` via `PI_CODING_AGENT_DIR`/`~/.pi` only when `DSH_HOME` unset and `agentDir` default). Feature flags do not gate bundle rows; `registerConfiguredFeatures` is a deprecated programmatic helper. `projectConfig` is absent from mechanism row configs. |
| AF file queue, path normalization, `resolveToolPath`, `then_run` markers | **Pure logic at parity (mock-tested)** | `file-queue.ts` and `then-run.ts` port queue/hash-guard and `[then_run:succeeded\|failed\|skipped]` semantics (Windows shell path normalization preserved; formatting/comments differ from upstream). |
| AF tool definitions and execution | **Adapted (mock-tested only)** — plus 0.4.1 **merge blocker e** | Shadow `edit`/`write` registered per agent via `agent.ctx.inject(["tools"], ...)` on `agent/created` and existing `agents.list()`, falling back to root `ctx.tools.register` if `agents` service is missing. Uses dsh argument names (`file_path`, `old_string`, `new_string`, `replace_all`). Mutations use local `ctx.fs.resolve`/`writeText`/`editText` with `ctx.waterfall("fs/write-intent" \| "fs/edit-intent", ...)` and `ctx.emit("fs/observed", ...)`; `then_run` uses local `ctx.shell.resolve`/`execute`. Failed `then_run` outcomes become `tools/post-execute` block feedback. On DSH 0.4.1 `writeText` third arg causes `FS_INVALID_ARGUMENT` write failures (blocker e). |
| AF sandbox escalation | **Adapted (structural)** | Advertises `sandbox_permissions`/`justification` when `ctx.fs.sandboxMode` is set; resolves `sandboxPolicy` and calls `approval` via `ctx.get` (`ctx.approval` not in `inject`) with the widening ladder. Omits localized `displayReason` and `SandboxEscalationError` class (plain `HarnessError` codes). Not E2E-tested against real sandbox/approval prompts. |
| AF disabled behavior | **At parity (mock-tested)** | Row `disabled: true` prevents `apply` from running, so no tools, listeners, or agent fibers attach and built-in `tool-fs` tools stay untouched. |
| AF exec-host routing | **Deliberately degraded** | Replacement tools always use local `ctx.fs` and local `ctx.shell`; non-local `exec.host` execution worlds are not routed through `ctx.execHosts` like dsh `tool-fs`. |
| Observation Pack hash/id, threshold, full-send count, placeholder, store safety, paging, ledger | **Pure logic at parity (mock-tested)** | `obs_` + first 24 hex chars of `sha256(toolName\0toolCallId\0contentHash)`, `O_EXCL \| O_NOFOLLOW \| 0600` store with symlink/hash checks, 16 KiB / 400-line recall paging with 2-line header, JSONL ledger. |
| Observation Pack hook/projection | **Adapted (mock-tested only)** + cross-process persistence **blocker a** | Pi `context` clone rewrite replaced by durable `sol-pi/observation-pack` (`@messageProjection` in local `SessionEventMap`) appended on `agent/pre-step` (fail-open catch) and applied by `observationPackProjection` registered with `ctx.sessions.registerMessageProjection`. `obs_recall` registered globally on root `ctx.tools`. Storage root `$DSH_HOME/sol-pi/<sessionId>/observation-pack`. Session type is only added to in-process `KNOWN_SESSION_EVENT_TYPES` at `apply` and events are not `ignorable` (blocker a). |
| Observation Pack disabled / eager truncation | **At parity when row disabled; degraded under default host policies** | Disabled row performs zero registration or I/O. When enabled, host `dsh-spill-policy` (`tools/post-execute`) and preset `dsh-compaction-tool-result-pruner` (8192-char threshold) run before ObsPack's next `agent/pre-step` and can shrink results before packing. |
| EPR archive, receipt schema/prefix, quote validation, regexes, config defaults | **Pure logic at parity (mock-tested)** | Receipt prefix `sol_pi_evidence_receipt_v1`, schema `sol-pi-evidence-receipt/1`, evidence kinds/limits (max 12 items, 600 quote chars), failure-evidence requirement, likely-secret and `DIAGNOSTIC_COMMAND` regexes. |
| EPR integration | **Adapted (mock-tested only)** | Hooks **only** `tools/post-execute` around `next()` (skips nested `exec.parent !== undefined`). Composes with upstream block/accept decisions (`decision.kind === "block"` sets failure and uses `decision.feedback`; replacement returns block feedback or accept content). Provider call via `ctx.get("llm").stream` with local AbortSignal timeout; no `purpose` field passed. Fused `then_run` output extracted from marker block and receipt projected back preserving confirmation/marker. Journal is JSONL under `$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/journal.jsonl`. |
| EPR / v2 tool failure & exit classification | **Aligned after PR #2 (mock-tested)** | EPR `failed = isError \|\| exitFailed`, where `exitFailed` checks `value.exitCode !== 0` and `timedOut`/`aborted` (only when `!result.isError`) falling back to trailing `[exit code: N]` or `Command exited with code N` in inline text. In v2 hand-off, `toolResultIsError` in `dsh-adapter.ts` derives Pi `isError` from message `isError` or `value.exitCode` non-zero / `timedOut` / `aborted`, and `policy.ts` recognizes non-zero `[exit code: N]` while ignoring `[exit code: 0]` and bare `Error` words. Unit-tested in `evidence-preserving-reducer.test.ts`, `v2-handoff-policy.test.ts`, `v2-bash-yield.test.ts`. |
| OCC economics/plan/state/projection pure logic | **Pure logic ported (mock-tested)** | `economics.ts` and `plan.ts` logic match upstream `src/sol-pi/extensions/online-context-compact/` (per-file SPDX header omitted locally); `state.ts` ports transitions/validation with generalized entry shape; `projection.ts` uses dsh identity-keyed token pricing and tail-cut estimation instead of Pi `findCutPoint`/`buildSessionProjection`. |
| OCC runtime integration | **Adapted (mock-tested only)** | Registers `update_plan` on `ctx.tools`. State persisted to plugin-owned JSON file (not session log; survives same-session process restart, not fork inheritance). Boundary evaluated on a later `agent/pre-step` after `next()`; compaction delegated to `agentPresets.serviceFor(agent, "compaction")` (host `ctx.compaction` fallback via `ctx.get`) `compactIfNeeded({ session, options: { provider, model } }, "pressure", signal)`. Continuation `POST_COMPACTION_PLAN_REMINDER` appended to next `decision.messages` only when compaction returns non-null. No abort/restart, no `agent_settled` barrier, no custom summary instructions. |
| OCC disabled | **At parity (mock-tested)** | No tool, listener, or state writes when row disabled. |
| v2 policy/session/savings/summarizer/instructions pure logic | **Pure logic at parity (mock-tested)** | `policy.ts`, `session.ts`, `savings.ts`, `instructions.ts`, and parsing/model-resolution parts of `summarizer.ts` port `lib/policy.js`, `lib/session.js`, `lib/savings.js`, `lib/summarizer.js` and constants from `extension.js` (checked at `9f54964`). |
| v2 stream merging and `purpose` (PR #2 fix) | **Fixed and mock-tested; official API E2E unverified (part of blocker d)** | `callCheap` in `summarizer.ts` merges `text-delta` and `block-end` per block `index` into `blocks`/`deltas` maps, prefers `block-end` full text over deltas for the same index, sorts indices numerically, and ignores non-text blocks (no duplicate judge JSON). Passes `purpose` in `GenerateOptions` for `sol-pi-judge`, `sol-pi-summary`, `sol-pi-note` via `LlmRequestPurposeMap` augmentation of `@deepseek-ai/dsh-llm/types`. `callCheap` still supports the legacy `modelRegistry.complete` path for ported tests; `dsh` path uses `ctx.llm.stream` (usage normalized to Pi token fields, 5s-doubling transient retries on 429/5xx/overload within cache lifetime, 16k default maxTokens). Not run against live provider adapters. |
| v2 plugin wiring (`sol-pi-v2-handoff`) | **Adapted (mock-tested only)** — subject to blockers **a, b, c, d** | `name: "sol-pi-v2-handoff"`, `inject: ["llm"]`, `Config`, `apply`, no default export; mounts whenever row enabled (no legacy flag gate). Hooks: `agent/created`, `session/event` (`assistant/message`, `model/selection`), `agent/pre-step`, `agent/turn-stopping`, `agent/status` (`idle`). Cheap note is dynamic `systemPrompt.section` (`sol-pi:v2-handoff`, order 450). Model choice via `agent.model.select()`. Hand-back notes commit durable `user/message` `surfaceOp` replacements. `pricedCompaction` volatile and `false` by default. |
| v2 model/provider resolution and pricing metadata | **Adapted (degraded without overrides)** | `SOLPI_HANDOFF_MODEL`, `SOLPI_JUDGE_MODEL`, `SOLPI_SUMMARY_MODEL` (`provider/model-id`) env fallbacks preserved when row overrides are empty. No synchronous priced registry/cost field in DSH: adapter synthesizes only known measured pairs (`gpt-6.1-sol`/`gpt-6.2-sol` → `gpt-6-luna`, `claude-opus-5-5` → `claude-haiku-5-5`) with measured rates and fills catalog/context metadata from `llm.listProviders`/`listModels`/`resolveModelInfo` without catalog prices. DeepSeek and other default models require explicit `handoffModel`/`judgeModel` (and `summaryModel` for summaries) overrides. Hand-back notes always use the recorded cheap model, not `summaryModel`. |
| v2 durable state and `KNOWN_SESSION_EVENT_TYPES` | **Adapted — merge blocker a** | Pi `custom` entries become `sol-pi/v2` and `sol-pi/v2-retry` session events; `sol-pi/v2-bash-yield` records are mapped by `piEntriesFromSession` into Pi `custom`/`sol-pi-v2` view so hand-off spans see job records; Pi `model_change` becomes `model/selection`. All three custom types are only compile-time `SessionEventMap` members and runtime `.add()`ed into `KNOWN_SESSION_EVENT_TYPES` (never `ignorable: true`) (blocker a). |
| v2 hand-back notes and `handBackView` | **Partially adapted — merge blocker d** | Note writer uses recorded cheap model, 3 outer durable attempts with inner transient retries, range/step validation and `NO_NOTE` handling (Claude `NO_NOTE` only after attempt cap; GPT keeps cheap steps visible until a note exists). Durable replacement via `user/message` `surfaceOp: { op: "replace" }` + `sourceEventSeqs` over finished-stint assistant/tool-result surface nodes; interleaved `system/message`/`developer/message` nodes or already-replaced ranges cause skip + warning. Separately, `maybeGenerateNotes` calls `handBackView(..., false)` and discards the returned `{ messages }`, so carried job-delivery messages in that return value are never delivered to the live session (only the false-handover guard is active). |
| v2 measured work | **Pure signals at parity (mock-tested) / timing adapted** | Durable image flag and `/dev/nvidia0`, `/dev/nvidiactl`, `/dev/kfd` GPU probe; judges get last four images + quality rule; normal cheap stop on measured work returns to strong, restores thinking effort via `model/selection` `reasoningEffort`, and sends follow-up `REVIEW_NOTE` via `agent.followup()`. Yield text/timing pure helpers ported; bash wrapper lives in sibling plugin. |
| v2 priced compaction and summary prompts | **Opt-in off by default — merge blocker c when enabled** | `SUMMARY_SYSTEM` and `SUMMARY_ONLY_SYSTEM` prompts and `compactionText` ported. Live plugin-owned priced cuts run in `agent/pre-step` only when `pricedCompaction: true` and `api !== "openai-responses"`, using `controller.onTurnEnd` which prompts with **`SUMMARY_SYSTEM`** (then fallback `compactIfNeeded` via preset/host `ctx.compaction` only if no translated cut). The commit writes four non-atomic session appends and ignores `context_edit` (blocker c). `onBeforeCompact` (the only caller of `SUMMARY_ONLY_SYSTEM`) is **ported and unit-tested but never called by `src/v2-handoff/index.ts`**, so backend `compaction-basic` summaries always keep their own backend prompt/model. |
| v2 UI/status/savings display | **Degraded** | No Pi TUI `ui.notify`/`setStatus` in DSH bundle; status/notify are log-only/no-op. Savings totals remain computable via `savingsOf` over durable records. |
| v2 bash-yield pure job registry (`jobs.ts`, `constants.ts`) | **Pure logic at parity (mock-tested)** | Ported from `lib/jobs.js` and yield helpers in `extension.js` (plus `CACHE_TTL_MS` from `policy.js`): 5/2/10-minute budgets, `isClaudeModel`, `yieldMsFor`/`yieldNote`/`yieldText`, output clipping, `jobText`, durable bash-yield/result/end/handover records, notice coalescing/retry, missing-result recovery, active job limit, `list`/`stop`/`dispose`. |
| v2 bash-yield plugin wiring (PR #2 job controller fix) | **Adapted (mock-tested only)** — event persistence **blocker a** | `name: "sol-pi-v2-bash-yield"`, `inject: ["tools", "shell", "workingDirectory"]`, `Config`, `apply`, no default export. Shadow `bash` per agent on `agent.ctx` (or root fallback) using `ctx.shell.resolve`/`execute`. **Uses only plugin-owned `BackgroundJobsController`** — the defective host `ctx.jobs` bridge is removed (no fake foreground `attached` jobs, no `JobOutcome` shape violations or `JOB_CONTROLLER_UNAVAILABLE` throws; `v2-bash-yield.test.ts` verifies operation both with and without `ctx.jobs`). Host `job_list`/`job_kill` therefore do not manage these jobs. Job context model is `{ provider, id, model, api }` from `agent.model.current()` (fixing stint attribution). `endBatch` is wired to `session/event` `event.type === "step/end"` for the owning session (`session === agent.session`), not Pi `turn_end` or `agent/turn-stopping`, and the listener is removed on `agent/disposed`/teardown. `sol-pi/v2-bash-yield` added to in-process `KNOWN_SESSION_EVENT_TYPES` at `apply` (blocker a). |
| v2 bash-yield config/enablement | **Adapted (mock-tested)** | Row ships `disabled: true`; row switch is sole activation control. Volatile `yieldMs` (`0`), `gpu` (`false`), `maxJobs` (`64`). Legacy `v2BashYield` key and `bashYieldEnabled()` do not gate the row. |
| v2 hand-off ↔ bash-yield integration | **Adapted (mock-tested in `v2-integration.test.ts`)** | `solPiV2BashYield` service (`enabled`, `jobsFor(agent)`); hand-off dynamically adapts `jobsFor(agent)` to `JobsPort` (`execute`, `notices`, `deliveries`, `outstanding`, `handOver`, `restore`, `endBatch`) and evaluates `bashDisabled` per call (true when wrapper absent/disabled/unattached for that agent). `piEntriesFromSession` maps `sol-pi/v2-bash-yield` events into Pi `custom`/`sol-pi-v2` entries; `jobs.ts` closes hand-off spans on v2 `momentum-switch` records. Cross-model hand-over of job deliveries is still limited by blocker d (`handBackView` return dropped). |

## Remaining merge blockers

These items remain open on baseline `b82c2d3` (origin/sol-pi-v2 with PR #2 merged) and align with Draft PR #1's merge-gate rationale. Do not treat passing unit tests as clearing them.

### (a) Custom `SessionEventMap` events are not in the host's built-in `KNOWN_SESSION_EVENT_TYPES`; cross-process resume/persistence is unsafe

- Affected custom session event types: `sol-pi/observation-pack` (Observation Pack, **enabled by default**), `sol-pi/v2` and `sol-pi/v2-retry` (hand-off durable state), and `sol-pi/v2-bash-yield` (bash-yield job records).
- They are declared only through TypeScript `declare module "@deepseek-ai/dsh-session/types" { interface SessionEventMap { ... } }` — compile-time only. They are **not** in DSH's generated static `KNOWN_SESSION_EVENT_TYPES` set (`packages/core/session/src/known-event-types.ts`, marked `GENERATED by scripts/gen-persistence-catalog.ts`).
- What the code currently does: at `apply`, each plugin mutates that set in place (`(KNOWN_SESSION_EVENT_TYPES as unknown as Set<string>).add(...)`) and never removes entries on dispose. DSH appends them with plain `session.append(type, data)` — **`ignorable` is not set to `true`** (note `Session.append`'s third argument is `SurfaceIntent` for `surfaceOp`/`sourceEventSeqs`, not an `ignorable` flag).
- Why this fails in real life: DSH's persistence validator (`storage-contract.ts`) throws `SessionFormatUnsupportedError` for any stored event with `!KNOWN_SESSION_EVENT_TYPES.has(event.type) && event.ignorable !== true`, refusing to interpret the log. In-memory Set mutation only helps readers in the **same process, using the same `@deepseek-ai/dsh-session` module instance, after this plugin's `apply` has already run**. It does not protect:
  - offline/detached readers, session search/query tools, CLI inspection, or another process restoring the session without loading this plugin (or before `apply` runs during startup restore);
  - logs where the plugin was later disabled or uninstalled, or where `KNOWN_SESSION_EVENT_TYPES` differs across bundled module copies.
  DSH's own file header explicitly rejects event-name registration/mutation for external events because it makes reads composition-dependent without classifying omission safety; upstream expects `ignorable: true` on the persisted envelope when safe to omit. Here omission is *not* always semantically safe either (ObsPack projections and hand-off stint/job ledgers change derived context/state).
- Additional ObsPack projection risk: `observationPackProjection` is registered into an in-memory `projections` array on `ctx.sessions` via `registerMessageProjection` (removed on plugin dispose) and `sol-pi/observation-pack` is not in host `MESSAGE_PROJECTION_EVENT_TYPES` (which contains only `'image/offload'`). A reader that does not have the plugin active cannot apply the model-visible replacements even if it accepted the log.

### (b) Model switching takes effect at `pre-step` (one step late), not `agent/request` routing, and skips `llm.resolveCallConfig` pre-validation

- Hand-off switches call `agent.model.select({ provider, model })` (and thinking-level changes append `model/selection` with `reasoningEffort`) from `session/event` / `agent/pre-step` / `agent/turn-stopping`. `agent.model.select()` in DSH only appends a `model/selection` event to update the session's `modelSelection` projection.
- DSH's agent loop (`packages/core/agent-loop/src/agent.ts`, `preStep`) reads `const selection = this.model.current()` **before** dispatching the `agent/pre-step` waterfall and keeps that captured selection for the step. Therefore a switch triggered inside `agent/pre-step` (or late turn-stopping events) cannot change the already-prepared request and takes effect on a subsequent step. `setModel` also passes `{ provider, model }` without `reasoningEffort` (effort restoration is a separate append path).
- `agent/request` is not used by this plugin. Note for any future fix: in DSH `0.4.1-alpha.2` source, `agent/request` (`agent.ts:635-644`) explicitly throws if the proposed config's `provider` or `model` differs from the step's captured `selection` (and likewise for `reasoningEffort`), telling callers to `use agent.model.select() before step preparation`. So rewriting the route inside `agent/request` (as originally floated in PR #1 wording) is **not** accepted by current DSH; switching must happen through official selection before step preparation captures `model.current()`, with any cross-API payload differences handled by adapters.
- Cross-API validation gap: `agent.model.select()` never calls `ctx.llm.resolveCallConfig(config, signal)`. Cross-API model/adapter differences — especially reasoning-effort support (`UNSUPPORTED_REASONING_EFFORT` thrown by `LlmRuntime.resolveCallConfig` when an effort is unsupported by the target model) and adapter call controls — are only resolved later by `llm.prepareCall` when issuing the request, so an incompatible target model/effort can fail mid-turn instead of being rejected or adjusted at switch time.

### (c) `applyPricedCompaction` hand-rolls non-atomic `compaction/*` appends and ignores `context_edit`

- Code path: `src/v2-handoff/index.ts` `applyPricedCompaction` → `translatePricedCompaction` (only reached when volatile `pricedCompaction` is `true` and `api !== "openai-responses"`).
- It performs four independent `session.append` calls (`compaction/start`, `compaction/summary`, `user/message` with surface `replace`, `compaction/end`) plus a separate `sol-pi/v2` record append, without the compaction subsystem's transactional lock/session coordination and without `context_edit` handling.
- If an append throws partway, its `catch` logs and returns `false` **without** appending `compaction/end`, potentially leaving an unclosed compaction start in the log; back in `applyPricedCompaction`, `!replacement` then falls into `resolveCompactionService(...).compactIfNeeded(...)` on top of that partially written sequence.
- It is **not** connected to `ctx.compaction` as a transaction provider (the `ctx.compaction` / preset compaction service is only used via `compactIfNeeded` fallback or by OCC, not to commit this plugin's cut atomically).
- Current mitigation only: `pricedCompaction` defaults to `false`, and `v2-handoff-plugin.test.ts` verifies that default gating in a mock context. Turning the option on remains unsupported/experimental and merge-blocking until replaced by a real compaction transaction API or removed.

### (d) `handBackView` returned message delivery is incomplete; judge/note official API E2E unverified

- In `src/v2-handoff/index.ts`, `maybeGenerateNotes` runs:
  `await state.controller.handBackView({ messages: surface.messages }, state.ctx, false);` and ignores the resolved return value.
- In upstream `controller.ts` (`handBackView(event, ctx, outgoing = true)`), `outgoing = true` is what marks job deliveries handed over (`jobs.handOver`). Passing `false` here is only a protective guard added after audit so jobs are not falsely marked handed over while their carried user messages are dropped. It prevents silent job loss attribution, but **does not deliver** the projection's appended carried job-delivery `user` messages into live DSH requests.
- What *does* reach the model today: ordinary bash-yield completion notices appended by bash-yield's own `tools/post-execute` hook on later tool results, and durable hand-back note surface replacements. What does **not**: cross-model delivery of `handBackView`'s constructed message array (DSh has no per-request Pi `context` clone hook, and no adapter was written to carry that return value into `agent/pre-step` `decision.messages` or a durable surface update).
- Official provider API E2E is also unverified: judge (`purpose: "sol-pi-judge"`), compaction summary (`"sol-pi-summary"`), and cheap hand-back note writer (`"sol-pi-note"`) flows are tested against fake `ctx.llm.stream` async generators in Vitest. Real DSH `LlmRuntime.stream` routing to Anthropic Messages, OpenAI Responses, etc., with `GenerateOptions.system` + single user message + image content blocks and provider-specific `purpose` transport metadata handling, has not been exercised end-to-end.

### (e) DSH `0.4.1` `fs.writeText` `FsWriteOptions` signature breaks AF conflict protection; `engines.dsh` still `<0.4.0`

- In DSH `0.4.1-alpha.2` (`packages/fs/fs/src/write-options.ts`, `fs/src/index.ts`), `FileSystem.writeText` is `(target, content, options: FsWriteOptions, signal?, sandboxPolicy?)` where `FsWriteOptions` is `{ readonly createMode: FsCreateMode; readonly expected?: FsWriteIntent }` (`FsWriteIntent = { kind: 'createIfAbsent' } | { kind: 'replaceIfVersion', version }`).
- Action Fusion (`src/action-fusion/index.ts`) passes `(target, input.content, intent, exec.signal, policy as never)`, where `intent` is the `FsWriteIntent` returned by the `fs/write-intent` waterfall. On 0.4.1 that intent object (or `undefined`) lands in the `options` slot. The local backend's `requireWriteOptions` (`packages/util/file-operations/src/index.ts:302`) requires `'createMode' in options` as an octal mode integer, rejects unknown keys such as `kind`, and otherwise reads the guard only from `options.expected` — so AF `write` fails closed by throwing `FS_INVALID_ARGUMENT` (`cannot write ...: set createMode ... and put the write guard in options.expected`), and the conflict guard is never read from `options.expected`. `editText` is unaffected on 0.4.1 because its third parameter remains `expected?: { version: FsVersion }`. The fix is passing `{ createMode, expected: intent }` (matching `tool-fs`) plus a real 0.4.1 test run.
- `package.json` `engines.dsh` remains `>=0.3.0-rc.2 <0.4.0` and has not been relaxed or updated for 0.4.1; DSH's `includePrerelease: true` semver check rejects `0.4.1-alpha.x`, blocking install/activation unless an explicit version exemption is granted.

## What PR #2 already fixed (do not re-report as open defects)

Draft PR #1's original audit listed six blockers. Items 1, 2, and 6 are fixed in code and covered by mock unit tests; part of 3 and 5 were mitigated (not fully fixed, see blockers c/d/e above). Item 4 was only partially mitigated by the runtime Set mutation and remains open (blocker a).

1. ~~Judge stream double-concatenating `text-delta` and `block-end`~~ → **Fixed.** `callCheap` merges per block index and prefers `block-end` text, ignores non-text blocks, and passes `purpose` (`v2-handoff-policy.test.ts`).
2. ~~Bash-yield passing `agent.model` controller as model descriptor, missing `endBatch` wiring, broken host `ctx.jobs` bridge~~ → **Fixed.** Uses `agent.model.current()` (`{ provider, id, model, api }`), `endBatch` on session `step/end` with listener cleanup on `agent/disposed`/teardown, and plugin-owned background job controller with zero host `ctx.jobs` producer registration (`v2-bash-yield.test.ts`).
3. Partial mitigations only: `pricedCompaction` now defaults `false` (gated, non-atomic code still present — blocker c); `handBackView` now called with `outgoing = false` to avoid falsely marking jobs handed over (delivery still missing — blocker d). Model switch timing / `resolveCallConfig` item remains open (blocker b).
4. Partial mitigation only: plugins now `.add()` their custom types to `KNOWN_SESSION_EVENT_TYPES` in-process at `apply` — cross-process/detached/non-`ignorable` persistence risk remains open (blocker a).
5. Partial mitigation only: `engines.dsh` `<0.4.0` now explicitly rejects 0.4.1 prereleases by semver, and docs warn against 0.4.1 — 0.4.1 `FsWriteOptions` incompatibility and lack of real-host E2E remain (blocker e).
6. ~~Failure classification relying only on `isError`~~ → **Fixed.** `value.exitCode`, `timedOut`/`aborted`, and `[exit code: N]` / `Command exited with code N` are recognized in EPR and hand-off (`v2-handoff-policy.test.ts`).

## Additional mechanism-specific gaps and deliberate degradations (non-blocking unless noted)

### Action Fusion

- **No exec-host routing:** always local `ctx.fs` and local `ctx.shell`, even when `exec.host` targets a remote execution world.
- **Assert-unchanged hash is local:** `assertUnchangedBeforeCommand` reads via Node `fs` on the resolved local path.
- **Diff presentation simplified:** `computeHunkDiffs` emits one whole-file before/after diff rather than dsh `tool-fs` contextual 3-line hunks; model-facing content is unchanged.
- **Sandbox audit text:** plain `HarnessError` codes rather than `SandboxEscalationError` (not a declared dependency) and no localized `displayReason`.
- **No TUI notification / savings banner**, and root fallback registration when `agents` is absent (non-agent scopes could see global shadow tools).

### Observation Pack

- **Durable projection vs in-memory clone:** original `tool/result` events stay in the log; replacement applies when deriving surface messages with the registered projection.
- **Event type and projection registration:** see blocker (a) — cross-process/detached replay and admission are not safe by default.
- **Tool name resolution:** looks up preceding `tool/call` events; unmatched results use `"tool"` as archive/placeholder tool name.
- **Trigger point & eager truncation:** packs on `agent/pre-step`; `dsh-spill-policy` (`tools/post-execute`) and preset `dsh-compaction-tool-result-pruner` (8192 chars) can truncate results before they reach full-send packing unless reconfigured.
- **Nested program results** are treated as ordinary `tool/result` surface entries (no Pi codemode special case), and no TUI savings notice is emitted.

### Evidence-Preserving Reducer

- **Model availability check:** checks `ctx.llm.listProviders()` for `reducerProvider`; no synchronous `modelRegistry.find` exists, so an unlisted model id under a listed provider surfaces as provider/stream error and fails open (`model-response-error` / `model-call-exception`) rather than `reducer-model-unavailable`.
- **Request options:** no `cacheRetention` or `timeoutMs` in DSH `GenerateOptions` (timeout via local `AbortSignal`); `purpose` not passed; `sessionId` not forced into the auxiliary call (run id stays in journal/receipt/archive identity).
- **Body source:** archives model-facing result text (including dsh truncation/spill notices), not an external full-output file; quotes validate against exactly what the model saw. `detailsFullOutputPath` is exported for API compatibility only and `pi-bash-*.log` paths are not used.
- **Journal & metadata:** JSONL journal outside the session log (not non-context Pi custom session entries); post-execute decisions replace content only, leaving original `meta` untouched (reducer evidence metadata lives in receipt/journal).
- **Fail-open behavior** is unit-tested for missing/down provider, stream error, timeout/exception, invented quote, schema mismatch, missing failure evidence, oversized source, likely secret, and non-smaller receipts. Savings notification is absent (no TUI).

### Online Context Compact

- **State durability:** plugin-owned JSON file, not session events; forks do not inherit state, deleting the file resets it.
- **No turn abort/restart or `agent_settled` barrier:** evaluates on next `agent/pre-step`, calls `compactIfNeeded` before that step's request, appends reminder to admitted `decision.messages` only on non-null compaction result.
- **Backend owns the cut and summary:** `compactIfNeeded` applies `dsh-compaction-basic`'s own threshold/retention/range rules and may return `null`. No OCC-specific summary instructions (`BOUNDARY_COMPACTION_INSTRUCTIONS` is exported but not passed because the seam has no custom-instructions parameter), and `compactNow` is not called (requires idle maintenance turn).
- **Projection estimator approximation:** `projection.ts` identity-keyed token matching and tail-cut estimator approximate removal tokens on dsh surface messages rather than Pi entry types/`findCutPoint`.
- **Skipped/failed compaction reminders not injected:** on backend failure or null result, original step proceeds with warning log; `SKIPPED_COMPACTION_REMINDER` / `COMPACTION_FAILED_RESUME_REMINDER` are exported constants only.
- **Unwired ported helpers:** `recordCompletedPlanHandoff` and `recordCorrection` are ported/tested but not connected to DSH hooks (no Pi `input`/correction hook wired); cooldown uses ported `requestsSinceLastCompaction` and persisted state.

## Bundle metadata and Web UI notes

- `cordis.patch.yml` inserts 7 rows (bare `sol-pi-bundle` + 6 mechanism rows); it never patches `tool-fs` or preset rows. AF shadows `edit`/`write` and bash-yield shadows `bash` at agent scope via `agent.ctx.inject(["tools"], ...)`.
- Row `disabled` is the sole activation switch. All row tuning fields are `.volatile()` Schemastery fields with English `.description()` strings and range defaults. The Web browser half registers `plugins.bundle.config` (`dsh-sol-pi`) and `plugins.row.config` (`dsh-sol-pi#<rowId>`) using `ctx.configForms` / `ConfigPageForm` and persists through revision-fenced `settings.mutate` to the profile `cordis.patch.yml` (or Harness home patch override), refreshing effective values. Disabled rows are inactive namespaces, so their config pages show an enable-first notice until the row switch is turned on. Bundle/row display metadata (`icon` in `package.json`, per-row SVG icons under `assets/icons/`, `en`/`zh` locale JSON under `locale/`, and `README.md`/`README.zh.md` detail docs) is exposed through `exports` and `files`.

## Test coverage vs real DSH host verification

| Verification layer | What is covered | Status on `b82c2d3` |
|---|---|---|
| Pure-logic unit tests (Vitest) | Ported V1/V2 policy, economics, plan/state/projection, receipts/quotes, jobs, pricing, session spans, savings, `callCheap` block-index merge + `purpose` | Passing in mock suites |
| Plugin wiring tests with `FakeContext` / `FakeSession` / fake `llm.stream` / fake `shell` | Row `disabled` behavior, per-agent tool registration/shadowing, `tools/post-execute` waterfalls, `agent/pre-step`/`session/event`/`step/end`/`agent/turn-stopping` handlers, `pricedCompaction` default-off gate, `handBackView(..., false)` no-false-handover guard, own job controller without host `ctx.jobs`, cross-plugin `solPiV2BashYield` service, config UX volatile schema and lazy-CJS client artifact shape, icon/locale/exports metadata | Passing in mock suites (`pnpm test`, 143 tests at baseline; `pnpm typecheck`, `pnpm build` recorded passing) |
| Real DSH host boot + profile patch | Earlier V1-only dry `dsh --profile <temp> --dump-config` and a clean Web-profile boot | **Not re-run for v2 after PR #2** |
| Real DSH session persistence & cross-process resume with custom `sol-pi/*` events | Blocker (a) scenarios (fresh process, offline reader, plugin disabled) | **Unverified / known blocker** |
| Real provider official API E2E for `llm.stream` judge/summary/note (`purpose`, images, OpenAI Responses vs Anthropic Messages) | Blocker (d) scenarios | **Unverified** |
| Real DSH compaction transaction, `agent.model.select()` cross-API switch with `resolveCallConfig`, AF conflict guard on 0.4.1 | Blockers (b), (c), (e) scenarios | **Unverified / known blockers** |
