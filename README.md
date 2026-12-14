# dsh-sol-pi

**SoL-Pi Efficiency Suite** for DeepSeek Harness (`dsh`), porting the four [SoL-Pi](https://github.com/NVlabs/SoL-Pi) v1 efficiency mechanisms and two opt-in SoL-Pi v2 mechanisms (strong→cheap hand-off controller and bash-yield background wrapper; SoL-Pi fork branch `sol-pi-v2-exp` synced at commit `79550de`) into six independent, toggleable Cordis plugin rows.

Target `dsh` release: `0.3.0-rc.2`. See [docs/DESIGN.md](docs/DESIGN.md) and [docs/MIGRATION.md](docs/MIGRATION.md).

## Mechanisms & Defaults

| Plugin Row | Mechanism | Default | Summary |
| --- | --- | --- | --- |
| `sol-pi-action-fusion` | **Action Fusion** | **On** | Adds an optional `then_run` verification command to `edit` and `write` calls. |
| `sol-pi-observation-pack` | **Observation Pack** | **On** | Archives large pure-text tool outputs into content-addressed handles after 2 full sends; `obs_recall` pages exact bytes back. |
| `sol-pi-evidence-preserving-reducer` | **Evidence-Preserving Reducer** | Off | Distills long diagnostic outputs into compact JSON receipts verified against archived lines. |
| `sol-pi-online-context-compact` | **Online Context Compact** | Off | Compacts completed plan steps (`update_plan`) when window pressure and cache economics favor it. |
| `sol-pi-v2-handoff` | **SoL-Pi v2 Hand-off** | Off | Judge-driven strong-to-cheap model hand-off, return decisions, hand-back notes, and priced compaction. |
| `sol-pi-v2-bash-yield` | **SoL-Pi v2 Bash Yield** | Off | Yields long-running `bash` commands to background jobs and delivers completion notices on later tool results. |

## Install

Install from npm or a local checkout into your `dsh` profile:

```sh
dsh plugin --profile web add dsh-sol-pi
```

For a local checkout:

```sh
pnpm install
pnpm build
dsh plugin --profile web add /path/to/dsh-sol-pi
dsh --profile web --dump-config
```

`pnpm build` compiles the host halves and writes the prebuilt browser bundle `lib/client.js` from `src/client/index.js`. The bundle patch (`cordis.patch.yml`) inserts the bare package host row (`sol-pi-bundle`) and six mechanism rows: `sol-pi-action-fusion`, `sol-pi-observation-pack`, `sol-pi-evidence-preserving-reducer`, `sol-pi-online-context-compact`, `sol-pi-v2-handoff`, and `sol-pi-v2-bash-yield`. Action Fusion and Observation Pack ship enabled; the other four rows ship `disabled: true`.

## Configuration (Web Plugins Page)

Each of the six mechanisms is registered by `cordis.patch.yml` as an individual row under `dsh-sol-pi`:

- **Row switches are the source of truth**: open the **Plugins** page in `dsh` Web, expand **SoL-Pi Efficiency Suite**, and toggle any row on or off, or adjust its row settings directly.
- **Defaults**: **Action Fusion** and **Observation Pack** are enabled by default (`disabled: false`); **Evidence-Preserving Reducer**, **Online Context Compact**, **SoL-Pi v2 Hand-off**, and **SoL-Pi v2 Bash Yield** are disabled by default (`disabled: true`) until you turn them on, matching the default expectation from `~/.pi/agent/sol-pi.json` (Action Fusion and Observation Pack on, the other four off).
- **Legacy `sol-pi.json` migration**: an existing `sol-pi.json` (`<DSH_HOME>/agent/sol-pi.json`, `<DSH_HOME>/sol-pi.json`, or `~/.pi/agent/sol-pi.json`) is used only for one-time migration; ongoing configuration is managed through the Web Plugins page row switches and row config.
- Activation is controlled solely by the native Loader row switches in the profile's `cordis.patch.yml` (`disabled: true` / `disabled: false`). Every mounted row activates its mechanism; there is no `config.enabled` field. The Plugins page switches write the profile patch's `disabled` value, so the Web switches always show the truthful effective state.

The legacy SoL-Pi JSON loader (`src/config.ts`) is retained only for validation, migration, and the deprecated programmatic `registerConfiguredFeatures` helper. Its feature flags no longer gate mounted rows, and the bundle rows no longer read `projectConfig` or feature flags from `sol-pi.json`. Migrate a JSON config by toggling the six row switches and copying tuning values into row `config` (or edit them in the Web UI).

### Cordis rows

```yaml
# Example profile overrides in the profile's cordis.patch.yml
- id: sol-pi-v2-handoff
  disabled: false
  config:
    handoffModel: ''
    judgeModel: ''
    summaryModel: ''

- id: sol-pi-online-context-compact
  disabled: false
  config:
    cacheWriteReadRatio: 12.5
    keepRecentTokens: 20000
```

The bundle patch itself (`cordis.patch.yml`) declares the bare package host row `sol-pi-bundle` (`name: dsh-sol-pi`) plus the six mechanism rows:

| Row id | Module | Default | Live settings (all volatile) |
|---|---|---|---|
| `sol-pi-action-fusion` | `dsh-sol-pi/action-fusion` | enabled | `thenRunDefaultTimeoutSeconds` (0; 0 means no default timeout) |
| `sol-pi-observation-pack` | `dsh-sol-pi/observation-pack` | enabled | `thresholdBytes` (10240), `fullSends` (2) |
| `sol-pi-evidence-preserving-reducer` | `dsh-sol-pi/evidence-preserving-reducer` | disabled | `reducerProvider` (`openai-codex`), `reducerModel` (`gpt-5.6-luna`), `minBytes` (4096), `timeoutMs` (90000) |
| `sol-pi-online-context-compact` | `dsh-sol-pi/online-context-compact` | disabled | `cacheWriteReadRatio` (12.5), `keepRecentTokens` (20000) |
| `sol-pi-v2-handoff` | `dsh-sol-pi/v2-handoff` | disabled | `handoffModel`, `judgeModel`, `summaryModel` (`''` = use `SOLPI_*_MODEL` env or measured/cheapest model) |
| `sol-pi-v2-bash-yield` | `dsh-sol-pi/v2-bash-yield` | disabled | `yieldMs` (0 = model default), `gpu` (false), `maxJobs` (64) |

Tuning fields are Schemastery `.volatile()` fields with defaults and range validation; mounted plugins read `.get()` at operation time, so form edits apply without a restart. The schema descriptions are single-language English strings (Schemastery has no localized meta), while the shipped Web UI and plugin-manager metadata carry `en/zh` labels and descriptions.

### Web configuration UI

The package's browser half (`src/client/index.js`, built to `lib/client.js`) attaches to the bare `dsh-sol-pi` host row (`dsh.client` and `exports["./client"]` in `package.json`). On the Plugins page it registers:

- `plugins.bundle.config` keyed by `dsh-sol-pi`: an overview of all six mechanisms with mechanism titles/descriptions, active/disabled status from each row's live form namespace, current effective settings, inline validation, Save/Discard/Reset controls, and save feedback.
- `plugins.row.config` keyed by `dsh-sol-pi#<rowId>`: a per-row configuration page using the page-supplied `ConfigPageForm` (`props.form`) for the same controls.

Forms mutate through the supported `ctx.configForms` / `ConfigPageForm.mutate(...)` API (revision-fenced `settings.mutate` -> config editor), which persists to the profile's `cordis.patch.yml` (or the Harness home patch when it overrides that row) and refreshes the effective values. Activation stays on the native row switches: a disabled or inactive row shows an enable-first notice instead of editable controls, and enabling the row makes its live form available. Action Fusion and Observation Pack show enabled settings immediately; the other four rows are switched off in the bundle patch and can be enabled from the Plugins page.

The package also ships plugin-manager display metadata: `icon` (`./assets/icon.svg`), per-row SVG icons, bundle and per-row `en/zh` locale metadata, and README detail documents (`locale/*.json` `meta.detail` points to `README.md` / `README.zh.md`), all exposed through package `exports` and `files`.

## Mechanism Details

### Action Fusion (`dsh-sol-pi/action-fusion`)

Attaches scoped replacement `edit`/`write` tools to each live or newly created agent (`agent.ctx`) on `agent/created`. The agent scope shadows both host-global and preset-scoped `tool-fs` tools, so it works with the Web UI preset compositions without patching `tool-fs` rows. Tools use dsh tool-fs-compatible schemas, guidance, canonical outputs, `fs/write-intent` / `fs/edit-intent` waterfalls, `fs/observed` emission, path resolution via `ctx.fs` + `ctx.workingDirectory`, and remediation of `FS_NOT_OBSERVED` / `FS_STALE_VERSION`.

Both tools advertise optional `then_run: { command: string, timeout?: number }` where `timeout` is seconds. The mutation and follow-up run inside a per-canonical-file queue (`withFusedFileQueue`). The follow-up runs through `ctx.shell` in the session working directory with the session sandbox policy, after re-hashing the target so a concurrent external change skips the command. Results append `[then_run:succeeded]` plus command output, `[then_run:failed]` plus command output (the mutation stays applied; the call becomes an error result while preserving mutation text), or `[then_run:skipped]` when the mutation failed or the target changed after mutation.

When its row is disabled, nothing is registered, `then_run` is not advertised, and built-in `edit`/`write` are unchanged. `thenRunDefaultTimeoutSeconds` supplies the `then_run` timeout when the model omits one (0 leaves no default timeout).

### Observation Pack (`dsh-sol-pi/observation-pack`)

When enabled, registers `obs_recall` and the durable message projection `sol-pi/observation-pack` with `ctx.sessions.registerMessageProjection`. On each `agent/pre-step`, pure-text successful `tool/result` surface nodes larger than `thresholdBytes` (default `10240`) are archived under:

```
$DSH_HOME/sol-pi/<sessionId>/observation-pack/objects/<obs_...>.txt
$DSH_HOME/sol-pi/<sessionId>/observation-pack/ledger.jsonl
```

Objects use content-addressed ids (`obs_` + first 24 hex chars of `sha256(toolName\0toolCallId\0contentHash)`), `O_EXCL | O_NOFOLLOW | 0600`, and reject symlinked directories/objects or existing hash mismatches. Session ids must match `/^[A-Za-z0-9][A-Za-z0-9._-]*$/u`.

The original bytes are sent in full for `FULL_SENDS` (default 2) provider requests. On the next request the plugin appends one durable `sol-pi/observation-pack` event containing only target seqs plus archive identity; the pure projection validates every target (current surface node, pure-text unmodified content hash, recomputed id and sizes) before atomically replacing each target with the exact deterministic placeholder. Original session events are never edited.

`obs_recall` accepts `{ id, offset? }` and returns at most 16 KiB / 400 lines including a two-line header, paging exact UTF-8 bytes and journaling every recall. Storage/recall failures are fail-open for packing and fail-closed for recall. When its row is disabled, it is not mounted and registers no tools, projections, or hooks and performs no I/O.

> Note: Web presets that mount `dsh-compaction-tool-result-pruner` eagerly trim large tool outputs before Observation Pack's deferred replacement runs; raise its threshold or use a preset without it for full parity.

### Evidence-Preserving Reducer (`dsh-sol-pi/evidence-preserving-reducer`)

When enabled, listens on `tools/post-execute` (including failures/blocks and nested AF `then_run` outputs). It considers `bash` results and fused `write`/`edit` results whose command matches `DIAGNOSTIC_COMMAND`, whose body is at least `minBytes` (default 4096), at most 600k chars, and free of likely secrets. Nested program calls (`exec.parent`) are skipped.

The raw body is archived by content hash at:

```
$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/objects/<xx>/<sha256>.txt
$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/journal.jsonl
```

The reducer call uses `ctx.llm.stream` with the configured provider/model (`openai-codex` / `gpt-5.6-luna` by default), `maxTokens: 2048`, and a `timeoutMs` (default 90s) abort signal. The returned JSON receipt is accepted only when schema, source hash, failure/success status, and every quotation validate against the archived bytes; the receipt must be smaller than the source. On success the post-execute decision replaces content with the compact receipt (preserving mutation confirmation and `[then_run:*]` markers for fused calls). On any failure the original result is left unchanged and the reason is journaled. When its row is disabled, no listener is registered and no model calls are made.

### Online Context Compact (`dsh-sol-pi/online-context-compact`)

When enabled, registers `update_plan` (host `independent`) and an `agent/pre-step` listener. The pure logic in `economics.ts`, `plan.ts`, `state.ts`, and `projection.ts` is ported from SoL-Pi.

- `update_plan` validates `steps` and optional `progress`, records a boundary when a previously unfinished step becomes `completed`, and returns `<sol-pi-plan task_status="active">` plus advice.
- State is persisted per session at `$DSH_HOME/sol-pi/<sessionId>/online-context-compact/state.json` (0600, atomic temp+rename) and reloaded on demand.
- On the next `agent/pre-step`, if a completed-step boundary exists and its tool result succeeded, the plugin estimates context pressure/window, prices archive savings using `decideCompaction`, and only calls `compactIfNeeded(..., "pressure", signal)` when the decision says compact. In preset compositions it resolves the preset's compaction service through `agentPresets.serviceFor(agent, "compaction")` before falling back to host `ctx.compaction`. A successful compaction records cache debt and appends a model-visible continuation reminder.

The actual summary/cut selection remains owned by the compaction backend (`dsh-compaction-basic`). Without a compaction service the plugin degrades to state/plan bookkeeping. When its row is disabled, no tool/listener is registered and no state files are written.

### SoL-Pi v2 Hand-off (`dsh-sol-pi/v2-handoff`)

Disabled by default in the bundle patch (`disabled: true`); enable its row switch in the Plugins page or profile `cordis.patch.yml`. Row settings `handoffModel`, `judgeModel`, and `summaryModel` accept `provider/model-id` overrides; when empty, `SOLPI_HANDOFF_MODEL`, `SOLPI_JUDGE_MODEL`, and `SOLPI_SUMMARY_MODEL` remain the fallback, with invalid overrides logged once as `model-override` and behaving as no cheaper model for that role. Without overrides the known pairs (`gpt-6.1-sol`/`gpt-6.2-sol` → `gpt-6-luna`, `claude-opus-5-5` → `claude-haiku-5-5`) are synthesized from provider metadata plus the measured pair rates; unknown dsh models without advertised cost/catalog data are not selected automatically.

Wired behavior (source synced from SoL-Pi v2 commit `79550de`):

- **Judge cadence** — after the strong model's 10th assistant call, and every 10 calls after its last decision, a judge call through `ctx.llm.stream` approves or rejects hand-off; on the cheap model the return judge runs on the same 10-call cadence, and a failed/unparsable return judge hands back. Decisions, cadence counts, epoch, retry points and note attempts are durable session events (`sol-pi/v2`, `sol-pi/v2-retry`) and survive restart/resume.
- **Model switching** — uses `agent.model.select()` (`model/selection` durable events). Manual selections cancel pending switches and reset cadence; measured work restores the strong model's recorded reasoning effort.
- **Cheap prompt** — Pi's per-request context rewrite has no dsh equivalent, so a dynamic `sol-pi:v2-handoff` system-prompt section supplies `CHEAP_NOTE` (plus the measured-work quality rule) while the cheap model is selected and empty otherwise.
- **Hand-back notes** — the recorded cheap model writes a note (`HANDBACK_NOTE_SYSTEM`), cached and retried up to three durable attempts across restarts/compaction. dsh has no Pi `context` clone hook, so a completed stint is replaced by a durable `user/message` surface replacement (`surfaceOp: replace`) containing `NOTE_HEAD` + the note (and up to two images if the strong model takes images). Original cheap steps remain in the session log. Claude falls back to `NO_NOTE` after the attempt cap; GPT leaves the stint visible when no note exists.
- **Measured work** — first image in the session (durable `measured-work` record) or an existing GPU device (`/dev/nvidia0`, `/dev/nvidiactl`, `/dev/kfd`). Judges receive up to four recent images and the quality rule; on a normal stop of the cheap model the strong model takes back the work, restores its effort, and receives a follow-up `REVIEW_NOTE`; Claude's 2-minute/GPU 10-minute bash yield timings are ported as pure helpers (`yieldMsFor`, `yieldNote`, `yieldText`).
- **Priced compaction** — ported pure policy (`policy.ts`) plus controller summary prompts (`SUMMARY_SYSTEM`, `SUMMARY_ONLY_SYSTEM`). On non-OpenAI APIs the plugin requests a priced cut in `agent/pre-step` through the cheap summary model and commits it as `compaction/*` events plus a durable replacement; when that surface translation cannot be applied it falls back to the resolved compaction service (preset `agentPresets.serviceFor(agent, "compaction")`, then host `ctx.compaction`). OpenAI-Responses sessions skip initiation as in v2.
- **Savings accounting** — `savings.ts` reconstructs per-stint gross and net savings from session records, including judge and failed note attempts, one-hour cache writes, and zero baseline for errored/aborted cheap turns. No TUI notifications exist in dsh (`mode` is non-interactive), so status/notify calls are no-ops/log-only.

Known adaptations/gaps: no per-request payload rewrite, no Pi `session_before_compact` hook (so dsh backend `compaction-basic` summaries keep their own backend model/prompt unless the plugin performs its own priced compaction), no TUI status/notification, and no TUI savings banner. Bash tool wrapping and background job recovery are owned by the sibling `sol-pi-v2-bash-yield` plugin (`src/v2-bash-yield/`); the hand-off controller consumes that plugin's per-agent job controller through its `JobsPort` seam and treats bash as disabled when the wrapper is absent or not attached for the agent. See [docs/MIGRATION.md](docs/MIGRATION.md) for the full parity/adaptation/gap matrix.

### SoL-Pi v2 Bash Yield (`dsh-sol-pi/v2-bash-yield`)

Disabled by default in the bundle patch (`disabled: true`); enable its row switch in the Plugins page or profile `cordis.patch.yml`. Live settings are `yieldMs` (foreground wait override in ms; 0 uses the model default), `gpu` (use the 10-minute Claude GPU wait instead of 2 minutes), and `maxJobs` (default 64).

Wired behavior (ported from SoL-Pi v2 `v2/pi/lib/jobs.js`, `constants.js`, `extension.js` sync commit `79550de`):

- **Shadow `bash` tool** — per-agent `agent.ctx` scope (and root when no `agents` service) registers a `bash` definition with dsh-compatible schema plus `timeoutMs`, `workdir`, `run_in_background`, and sandbox escalation fields when sandboxing is active. Foreground results render stdout/stderr, truncation and exit/sandbox markers like the built-in tool.
- **Yield timing** — non-Claude models wait `5` minutes (`CACHE_TTL_MS`), Claude models `2` minutes, GPU Claude `10` minutes; explicit `timeoutMs`/`run_in_background`/config `yieldMs` override. A command exceeding the wait is promoted to a background job, returns the model-visible yield notice (with job number, optional dsh job id, and shell pid when captured), and its completion output/exit code is appended once to a later non-nested tool result.
- **Durable jobs** — start/end/result/handover records are appended as `sol-pi/v2-bash-yield` session events (event type registered in `KNOWN_SESSION_EVENT_TYPES` while enabled); active jobs are tracked through the optional host `jobs` service (start/kill/remove) when present, with clean cancellation on abort, agent disposal and plugin disposal. Max active jobs limit, missing-result recovery after restart, and notice coalescing per batch are preserved.
- **Integration with hand-off** — the plugin provides the `solPiV2BashYield` Cordis service (`enabled`, `jobsFor(agent)`), and the hand-off controller adapts it to its `JobsPort` (`deliveries`, `outstanding`, `handOver`, `notices`, `execute`, `restore`, `endBatch`) and dynamically evaluates `bashDisabled`; hand-back job records map into the hand-off Pi-entry view so deliveries can be carried across model switches.

Known adaptations/gaps: yield timing uses dsh agents' model metadata (`api`/provider/id) rather than Pi's model registry; child pid capture relies on Node `diagnostics_channel` `child_process` events and may be absent for non-child-process shells; host job registry integration is optional and degrades to plugin-managed jobs without `ctx.jobs`; notice delivery uses the existing `tools/post-execute` waterfall rather than Pi's `tool_result` hook. See [docs/MIGRATION.md](docs/MIGRATION.md) for the full matrix.

## Documentation & Paths

- Bundle patch: [`cordis.patch.yml`](cordis.patch.yml)
- Architecture & design: [`docs/DESIGN.md`](docs/DESIGN.md)
- SoL-Pi v2 parity & migration matrix: [`docs/MIGRATION.md`](docs/MIGRATION.md)
- Chinese overview: [`README.zh.md`](README.zh.md)

## Development & Verification

```sh
pnpm typecheck
pnpm test
pnpm build
```

Tests cover config validation, Action Fusion schemas/markers/failure/skip/queue and per-agent registration, Observation Pack archive/paging/projection replay and volatile threshold/fullSends reads, EPR receipt validation/fallback/fused output and volatile route fields, OCC economics/plan/state/projection/plugin integration, SoL-Pi v2 policy/session/savings/controller/plugin integration (including legacy JSON helper compatibility and unconditional row mounting), v2 bash-yield wrapping/yield/notices/durable jobs and volatile timing/job-limit reads, cross-plugin hand-off/bash-yield service wiring, root composition, patch enablement defaults, Schemastery volatile metadata, the lazy-CJS client artifact registration shape (`tests/config-ux.test.ts`), and bundle/row display metadata exports (`tests/metadata.test.ts`). `pnpm build` also produces and copies `lib/client.js`.
