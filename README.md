# dsh-sol-pi

Native DeepSeek Harness (dsh) bundle porting the four [SoL-Pi](https://github.com/NVlabs/SoL-Pi) v1 efficiency mechanisms plus two opt-in SoL-Pi v2 mechanisms (strong→cheap hand-off controller and bash-yield background wrapper; SoL-Pi fork branch `sol-pi-v2-exp` synced at commit `79550de`):

- **Action Fusion** — `edit`/`write` accept an optional `then_run` follow-up command.
- **Observation Pack** — large pure-text tool results are archived and replaced by stable handles after two full sends; `obs_recall` pages exact bytes back.
- **Evidence-Preserving Reducer** — long diagnostic logs become compact receipts only when every quoted line matches the archive.
- **Online Context Compact** — completed plan steps become compaction candidates under economic/window-pressure checks.
- **SoL-Pi v2 Hand-off** — opt-in judge-driven strong→cheap model hand-off, return decisions, hand-back notes and priced compaction (disabled by default).
- **SoL-Pi v2 Bash Yield** — opt-in shadow `bash` tool wrapper that yields long-running commands to background jobs and delivers completion notices on later tool results (disabled by default).

Target dsh release: `0.3.0-rc.2`. See [docs/DESIGN.md](docs/DESIGN.md) and [docs/MIGRATION.md](docs/MIGRATION.md).

## Install

```sh
pnpm install
pnpm build
dsh plugin --profile web add /path/to/dsh-sol-pi
dsh --profile web --dump-config
```

The bundle patch (`cordis.patch.yml`) inserts six opt-in rows: `sol-pi-action-fusion`, `sol-pi-observation-pack`, `sol-pi-evidence-preserving-reducer`, `sol-pi-online-context-compact`, `sol-pi-v2-handoff`, and `sol-pi-v2-bash-yield`.

Action Fusion attaches replacement `edit`/`write` tools to each agent's own scope (`agent.ctx`) on `agent/created` (and to already-live agents). The agent scope shadows both host-global and preset-scoped `tool-fs` tools, so it works with the Web UI preset compositions without patching `tool-fs` rows. When Action Fusion is disabled it registers nothing and the built-in tools stay untouched.

## Enablement and configuration

All six mechanisms are opt-in (the v2 hand-off stays off unless its row/file flag or `SOLPI_V2_HANDOFF=1` enables it; the v2 bash-yield wrapper stays off unless its row/file flag or `SOLPI_V2_BASH_YIELD=1` enables it). Enable a mechanism either:

- per Cordis row in the profile's `cordis.patch.yml` (set `enabled: true` or `enabled: false`; an explicit row value overrides the JSON config), or
- implicitly by omitting `enabled`, which consults the SoL-Pi JSON config file.

### Cordis rows

```yaml
- id: sol-pi-action-fusion
  config:
    enabled: true

- id: sol-pi-observation-pack
  config:
    enabled: true
    thresholdBytes: 10240
    fullSends: 2

- id: sol-pi-evidence-preserving-reducer
  config:
    enabled: true
    reducerProvider: openai-codex
    reducerModel: gpt-5.6-luna
    minBytes: 4096
    timeoutMs: 90000

- id: sol-pi-online-context-compact
  config:
    enabled: true
    cacheWriteReadRatio: 12.5
    keepRecentTokens: 20000

- id: sol-pi-v2-handoff
  config:
    enabled: true

- id: sol-pi-v2-bash-yield
  config:
    enabled: true
    gpu: false
    maxJobs: 64
```

### SoL-Pi JSON config

`src/config.ts` loads the SoL-Pi version-1 keys with the same validation as SoL-Pi:

`version` (must be `1`), `actionFusion`, `observationPack`, `evidencePreservingReducer`, `evidencePreservingReducerProvider`, `evidencePreservingReducerModel`, `onlineContextCompact`, `v2Handoff` (default `false`), `v2BashYield` (default `false`), `cacheWriteReadRatio` (finite non-negative, default `12.5`). Unknown keys, non-boolean feature values, empty reducer route strings, and malformed JSON are rejected with the config path. The user's effective config (`~/.pi/agent/sol-pi.json`) enables only `actionFusion` and `observationPack`, so it keeps exactly those two v1 features enabled and leaves both v2 features off unless explicitly enabled.

Search order (first existing file wins; it is not merged):

1. `<cwd>/.dsh/sol-pi.json` or `<cwd>/.pi/sol-pi.json`, only when the row sets `projectConfig: true` (dsh has no project-trust flag, so the opt-in is explicit).
2. `<DSH_HOME>/agent/sol-pi.json`.
3. `<DSH_HOME>/sol-pi.json`.
4. Legacy Pi config `<PI_CODING_AGENT_DIR or ~/.pi/agent>/sol-pi.json`, only when `DSH_HOME` is unset (seamless reuse of an existing Pi SoL-Pi config).

`DSH_HOME` defaults to `~/.dsh`.

## Behavior

### Action Fusion

For each live or newly created agent, registers `write` and `edit` in that agent's scope with dsh tool-fs-compatible schemas, guidance, canonical outputs, `fs/write-intent` / `fs/edit-intent` waterfalls, `fs/observed` emission, path resolution via `ctx.fs` + `ctx.workingDirectory`, and remediation of `FS_NOT_OBSERVED` / `FS_STALE_VERSION`.

Both tools advertise optional `then_run: { command: string, timeout?: number }` where `timeout` is seconds. The mutation and follow-up run inside a per-canonical-file queue (`withFusedFileQueue`). The follow-up runs through `ctx.shell` in the session working directory with the session sandbox policy, after re-hashing the target so a concurrent external change skips the command. Results append:

- `[then_run:succeeded]` plus command output;
- `[then_run:failed]` plus command output (the mutation stays applied; the call becomes an error result while preserving mutation text);
- `[then_run:skipped]` when the mutation failed or the target changed after mutation.

When disabled, nothing is registered, `then_run` is not advertised, and built-in `edit`/`write` are unchanged.

### Observation Pack

When enabled, registers `obs_recall` and the durable message projection `sol-pi/observation-pack` with `ctx.sessions.registerMessageProjection`. On each `agent/pre-step`, pure-text successful `tool/result` surface nodes larger than `thresholdBytes` (default `10240`) are archived under:

```
$DSH_HOME/sol-pi/<sessionId>/observation-pack/objects/<obs_...>.txt
$DSH_HOME/sol-pi/<sessionId>/observation-pack/ledger.jsonl
```

Objects use content-addressed ids (`obs_` + first 24 hex chars of `sha256(toolName\0toolCallId\0contentHash)`), `O_EXCL | O_NOFOLLOW | 0600`, and reject symlinked directories/objects or existing hash mismatches. Session ids must match `/^[A-Za-z0-9][A-Za-z0-9._-]*$/u`.

The original bytes are sent in full for `FULL_SENDS` (default 2) provider requests. On the next request the plugin appends one durable `sol-pi/observation-pack` event containing only target seqs plus archive identity; the pure projection validates every target (current surface node, pure-text unmodified content hash, recomputed id and sizes) before atomically replacing each target with the exact deterministic placeholder. Original session events are never edited.

`obs_recall` accepts `{ id, offset? }` and returns at most 16 KiB / 400 lines including a two-line header, paging exact UTF-8 bytes and journaling every recall. Storage/recall failures are fail-open for packing and fail-closed for recall.

When disabled, registers no tools, projections, or hooks and performs no I/O.

Notes: the plugin adds `sol-pi/observation-pack` to `KNOWN_SESSION_EVENT_TYPES` at runtime so persistence restore accepts the durable projection event; offline readers must load this plugin. Web presets mount `dsh-compaction-tool-result-pruner` (8192-char threshold by default), which eagerly trims tool results before Observation Pack owns deferred replacement; create a preset without it or raise its threshold for full parity.

### Evidence-Preserving Reducer

When enabled, listens on `tools/post-execute` (including failures/blocks and nested AF `then_run` outputs). It considers `bash` results and fused `write`/`edit` results whose command matches `DIAGNOSTIC_COMMAND`, whose body is at least `minBytes` (default 4096), at most 600k chars, and free of likely secrets. Nested program calls (`exec.parent`) are skipped.

The raw body is archived by content hash at:

```
$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/objects/<xx>/<sha256>.txt
$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/journal.jsonl
```

The reducer call uses `ctx.llm.stream` with the configured provider/model (`openai-codex` / `gpt-5.6-luna` by default), `maxTokens: 2048`, and a `timeoutMs` (default 90s) abort signal. The returned JSON receipt is accepted only when schema, source hash, failure/success status, and every quotation validate against the archived bytes; the receipt must be smaller than the source. On success the post-execute decision replaces content with the compact receipt (preserving mutation confirmation and `[then_run:*]` markers for fused calls). On any failure the original result is left unchanged and the reason is journaled.

When disabled, no listener is registered and no model calls are made.

### Online Context Compact

When enabled, registers `update_plan` (host `independent`) and an `agent/pre-step` listener. The pure logic in `economics.ts`, `plan.ts`, `state.ts`, and `projection.ts` is ported from SoL-Pi.

- `update_plan` validates `steps` and optional `progress`, records a boundary when a previously unfinished step becomes `completed`, and returns `<sol-pi-plan task_status="active">` plus advice.
- State is persisted per session at `$DSH_HOME/sol-pi/<sessionId>/online-context-compact/state.json` (0600, atomic temp+rename) and reloaded on demand.
- On the next `agent/pre-step`, if a completed-step boundary exists and its tool result succeeded, the plugin estimates context pressure/window, prices archive savings using `decideCompaction`, and only calls `compactIfNeeded(..., "pressure", signal)` when the decision says compact. In preset compositions it resolves the preset's compaction service through `agentPresets.serviceFor(agent, "compaction")` before falling back to host `ctx.compaction`. A successful compaction records cache debt and appends a model-visible continuation reminder.

The actual summary/cut selection remains owned by the compaction backend (`dsh-compaction-basic`). Without a compaction service the plugin degrades to state/plan bookkeeping.

When disabled, no tool/listener is registered and no state files are written.

### SoL-Pi v2 Hand-off

Opt-in and off by default. Enable it with row `config.enabled: true`, `v2Handoff: true` in the SoL-Pi JSON config, or `SOLPI_V2_HANDOFF=1` (explicit row/file value wins). Explicit model environment variables keep v2 parity: `SOLPI_HANDOFF_MODEL`, `SOLPI_JUDGE_MODEL`, and `SOLPI_SUMMARY_MODEL` use `provider/model-id`, with invalid overrides logged once as `model-override` and behaving as no cheaper model for that role. Without overrides the known pairs (`gpt-6.1-sol`/`gpt-6.2-sol` → `gpt-6-luna`, `claude-opus-5-5` → `claude-haiku-5-5`) are synthesized from provider metadata plus the measured pair rates; unknown dsh models without advertised cost/catalog data are not selected automatically.

Wired behavior (source synced from SoL-Pi v2 commit `79550de`):

- **Judge cadence** — after the strong model's 10th assistant call, and every 10 calls after its last decision, a judge call through `ctx.llm.stream` approves or rejects hand-off; on the cheap model the return judge runs on the same 10-call cadence, and a failed/unparsable return judge hands back. Decisions, cadence counts, epoch, retry points and note attempts are durable session events (`sol-pi/v2`, `sol-pi/v2-retry`) and survive restart/resume.
- **Model switching** — uses `agent.model.select()` (`model/selection` durable events). Manual selections cancel pending switches and reset cadence; measured work restores the strong model's recorded reasoning effort.
- **Cheap prompt** — Pi's per-request context rewrite has no dsh equivalent, so a dynamic `sol-pi:v2-handoff` system-prompt section supplies `CHEAP_NOTE` (plus the measured-work quality rule) while the cheap model is selected and empty otherwise.
- **Hand-back notes** — the recorded cheap model writes a note (`HANDBACK_NOTE_SYSTEM`), cached and retried up to three durable attempts across restarts/compaction. dsh has no Pi `context` clone hook, so a completed stint is replaced by a durable `user/message` surface replacement (`surfaceOp: replace`) containing `NOTE_HEAD` + the note (and up to two images if the strong model takes images). Original cheap steps remain in the session log. Claude falls back to `NO_NOTE` after the attempt cap; GPT leaves the stint visible when no note exists.
- **Measured work** — first image in the session (durable `measured-work` record) or an existing GPU device (`/dev/nvidia0`, `/dev/nvidiactl`, `/dev/kfd`). Judges receive up to four recent images and the quality rule; on a normal stop of the cheap model the strong model takes back the work, restores its effort, and receives a follow-up `REVIEW_NOTE`; Claude's 2-minute/GPU 10-minute bash yield timings are ported as pure helpers (`yieldMsFor`, `yieldNote`, `yieldText`).
- **Priced compaction** — ported pure policy (`policy.ts`) plus controller summary prompts (`SUMMARY_SYSTEM`, `SUMMARY_ONLY_SYSTEM`). On non-OpenAI APIs the plugin requests a priced cut in `agent/pre-step` through the cheap summary model and commits it as `compaction/*` events plus a durable replacement; when that surface translation cannot be applied it falls back to the resolved compaction service (preset `agentPresets.serviceFor(agent, "compaction")`, then host `ctx.compaction`). OpenAI-Responses sessions skip initiation as in v2.
- **Savings accounting** — `savings.ts` reconstructs per-stint gross and net savings from session records, including judge and failed note attempts, one-hour cache writes, and zero baseline for errored/aborted cheap turns. No TUI notifications exist in dsh (`mode` is non-interactive), so status/notify calls are no-ops/log-only.

Known adaptations/gaps: no per-request payload rewrite, no Pi `session_before_compact` hook (so dsh backend `compaction-basic` summaries keep their own backend model/prompt unless the plugin performs its own priced compaction), no TUI status/notification, and no TUI savings banner. Bash tool wrapping and background job recovery are owned by the sibling `sol-pi-v2-bash-yield` plugin (`src/v2-bash-yield/`); the hand-off controller consumes that plugin's per-agent job controller through its `JobsPort` seam and treats bash as disabled when the wrapper is absent or not attached for the agent. See [docs/MIGRATION.md](docs/MIGRATION.md) for the full parity/adaptation/gap matrix.

### SoL-Pi v2 Bash Yield

Opt-in and off by default. Enable it with row `config.enabled: true`, `v2BashYield: true` in the SoL-Pi JSON config, or `SOLPI_V2_BASH_YIELD=1` (explicit row/file value wins). Registered in the bundle patch as `sol-pi-v2-bash-yield` with no explicit `enabled` value so the JSON config/env controls it. Config fields: `enabled`, `projectConfig`, `yieldMs` (foreground wait override in ms), `gpu` (use the 10-minute Claude GPU wait instead of 2 minutes), `maxJobs` (default 64).

Wired behavior (ported from SoL-Pi v2 `v2/pi/lib/jobs.js`, `constants.js`, `extension.js` sync commit `79550de`):

- **Shadow `bash` tool** — per-agent `agent.ctx` scope (and root when no `agents` service) registers a `bash` definition with dsh-compatible schema plus `timeoutMs`, `workdir`, `run_in_background`, and sandbox escalation fields when sandboxing is active. Foreground results render stdout/stderr, truncation and exit/sandbox markers like the built-in tool.
- **Yield timing** — non-Claude models wait `5` minutes (`CACHE_TTL_MS`), Claude models `2` minutes, GPU Claude `10` minutes; explicit `timeoutMs`/`run_in_background`/config `yieldMs` override. A command exceeding the wait is promoted to a background job, returns the model-visible yield notice (with job number, optional dsh job id, and shell pid when captured), and its completion output/exit code is appended once to a later non-nested tool result.
- **Durable jobs** — start/end/result/handover records are appended as `sol-pi/v2-bash-yield` session events (event type registered in `KNOWN_SESSION_EVENT_TYPES` while enabled); active jobs are tracked through the optional host `jobs` service (start/kill/remove) when present, with clean cancellation on abort, agent disposal and plugin disposal. Max active jobs limit, missing-result recovery after restart, and notice coalescing per batch are preserved.
- **Integration with hand-off** — the plugin provides the `solPiV2BashYield` Cordis service (`enabled`, `jobsFor(agent)`), and the hand-off controller adapts it to its `JobsPort` (`deliveries`, `outstanding`, `handOver`, `notices`, `execute`, `restore`, `endBatch`) and dynamically evaluates `bashDisabled`; hand-back job records map into the hand-off Pi-entry view so deliveries can be carried across model switches.

Known adaptations/gaps: yield timing uses dsh agents' model metadata (`api`/provider/id) rather than Pi's model registry; child pid capture relies on Node `diagnostics_channel` `child_process` events and may be absent for non-child-process shells; host job registry integration is optional and degrades to plugin-managed jobs without `ctx.jobs`; notice delivery uses the existing `tools/post-execute` waterfall rather than Pi's `tool_result` hook. See [docs/MIGRATION.md](docs/MIGRATION.md) for the full matrix.

## Tests and verification

```sh
pnpm typecheck
pnpm test
pnpm build
```

Tests cover config validation, Action Fusion schemas/markers/failure/skip/queue and per-agent late registration, Observation Pack archive/paging/projection replay/disabled path, EPR receipt validation/fallback/fused output, OCC economics/plan/state/projection/plugin gating, SoL-Pi v2 policy/session/savings/controller/plugin integration (including opt-in config and legacy v1 enablement), v2 bash-yield wrapping/yield/notices/durable jobs/config, cross-plugin hand-off/bash-yield service wiring, and root composition of all six plugins. Web profile boot with the installed bundle was also smoke-tested against dsh `0.3.0-rc.2`.
