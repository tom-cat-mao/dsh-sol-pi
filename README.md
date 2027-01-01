# dsh-sol-pi

[简体中文](README.zh.md) | English

**SoL-Pi Efficiency Suite** for DeepSeek Harness (`dsh`), porting the four [SoL-Pi](https://github.com/NVlabs/SoL-Pi) v1 efficiency mechanisms and two mechanisms from the official SoL-Pi V2 **Model Switch (Pi)** path (`src/model-switch/pi`: strong→cheap hand-off and bash-yield) into six independent, toggleable Cordis plugin rows.

Upstream V2 is the official release published on 2026-12-17 ([NVlabs/SoL-Pi#138](https://github.com/NVlabs/SoL-Pi/pull/138) into `main`), not a development-preview branch. Upstream V2 includes Model Switch for Pi, Codex and Claude Code as well as Agent Swarm (Ultra); this package ports only the Pi Model Switch hand-off and bash-yield logic, not the Codex/Claude Code HTTP proxies, Agent Swarm, or SoL-Studio. The hand-off/bash-yield port was originally synced at commit `79550de` (when the path was `v2/pi`, now `src/model-switch/pi`); its Pi JS logic and the v1 `src/sol-pi` JS logic are unchanged (directory move only) at upstream release commit `9f54964`.

Target `dsh` release: `0.3.0-rc.2`. See [docs/DESIGN.md](docs/DESIGN.md) and [docs/MIGRATION.md](docs/MIGRATION.md).

## Mechanisms & Defaults

| Plugin Row | Mechanism | Default | Summary |
| --- | --- | --- | --- |
| `sol-pi-action-fusion` | **Action Fusion** | **On** (`disabled: false`) | Adds an optional `then_run` verification command to `edit` and `write` calls. |
| `sol-pi-observation-pack` | **Observation Pack** | **On** (`disabled: false`) | Archives large pure-text tool outputs into content-addressed handles after 2 full sends; `obs_recall` pages exact bytes back. |
| `sol-pi-evidence-preserving-reducer` | **Evidence-Preserving Reducer** | Off (`disabled: true`) | Distills long diagnostic outputs into compact JSON receipts verified against archived lines. |
| `sol-pi-online-context-compact` | **Online Context Compact** | Off (`disabled: true`) | Compacts completed plan steps (`update_plan`) when window pressure (`windowProtection`) or cache economics (`economicAllowed`) allow it. |
| `sol-pi-v2-handoff` | **SoL-Pi v2 Hand-off** | Off (`disabled: true`) | Judge-driven strong-to-cheap model hand-off, return decisions, and hand-back notes (experimental priced compaction `pricedCompaction` is off by default). |
| `sol-pi-v2-bash-yield` | **SoL-Pi v2 Bash Yield** | Off (`disabled: true`) | Yields long-running `bash` commands to plugin-owned background jobs and delivers completion notices on later tool results. |

## Install & Version Compatibility

This package is **not published on npm** (`dsh-sol-pi` returns 404); install it from a local build. `dsh plugin` forwards arguments verbatim to `pnpm` inside the profile directory, so pass an absolute local checkout path (or a packed tarball), and use the same `--profile` name consistently:

```sh
git clone YOUR_REPOSITORY_URL dsh-sol-pi
cd dsh-sol-pi
pnpm install
pnpm build
dsh plugin --profile web add "$(pwd)"
dsh --profile web --dump-config
```

Verify with `--dump-config` that the bare `sol-pi-bundle` row and the six `sol-pi-*` mechanism rows are present. To remove the package from that profile later, use `dsh plugin --profile web remove dsh-sol-pi`. For another profile, replace `web` in all commands.

Version compatibility: `package.json` declares `engines.dsh` as `>=0.3.0-rc.2 <0.4.0` (Node.js `>=22.19.0`), and the verified target is DSH `0.3.0-rc.x` (developed and tested against `0.3.0-rc.2`). DSH `0.4.x` — including `0.4.0-rc.x` and `0.4.1-alpha.x` — **has not been verified as a support target** and is not claimed to be compatible. Known DSH `0.4.1` blocker: `ctx.fs.writeText` takes a `FsWriteOptions` object as its third argument in place of the positional `expected?: FsWriteIntent` that Action Fusion passes, making Action Fusion `write` throw `FS_INVALID_ARGUMENT` (fail-closed).

`pnpm build` compiles the host halves and writes the prebuilt browser bundle `lib/client.js` from `src/client/index.js`. The bundle patch ([`cordis.patch.yml`](cordis.patch.yml)) contains one `insert` list with **7 rows**:

- Bare package host row `sol-pi-bundle` (`name: 'dsh-sol-pi'`): **no `disabled` field** (mounted by default); its Host `apply` is inert and it only anchors the Web client and bundle display metadata. Its `Config` schema is empty (`z.object({})`).
- Six mechanism rows, each with an explicit `disabled` boolean: `sol-pi-action-fusion` and `sol-pi-observation-pack` ship `disabled: false`; `sol-pi-evidence-preserving-reducer`, `sol-pi-online-context-compact`, `sol-pi-v2-handoff`, and `sol-pi-v2-bash-yield` ship `disabled: true`.

## Configuration

### Activation & Migration Rules

- **Row `disabled` is the only activation switch for the six mechanisms**: open the **Plugins** page in `dsh` Web, expand **SoL-Pi Efficiency Suite**, and toggle any row on or off, or adjust its row settings directly. Every enabled (mounted) mechanism row activates its mechanism; there is no `config.enabled` field.
- **Native Loader switches write the profile patch**: the Plugins page switches write `disabled: true` / `disabled: false` into the profile's `cordis.patch.yml` (or a higher-priority home patch that overrides that row), so Web switches show the effective state.
- **No automatic `sol-pi.json` migration**: `sol-pi.json` files are never auto-migrated and never gate mounted rows; migrating old settings is a manual step of toggling row switches and copying tuning values into row `config` in the Web UI or profile patch. Bundle rows do not read `projectConfig` or feature flags from `sol-pi.json`.
- **Legacy JSON defaults differ from bundle defaults**: `src/config.ts` (`DEFAULT_CONFIG`) sets all six feature booleans to `false` (alongside `version: 1`, `evidencePreservingReducerModel: 'gpt-5.6-luna'`, `evidencePreservingReducerProvider: 'openai-codex'`, `cacheWriteReadRatio: 12.5`). The bundle patch intentionally ships Action Fusion and Observation Pack on and the other four off. The legacy loader is retained only for validation, migration reference, and the deprecated programmatic `registerConfiguredFeatures` helper.

### Cordis row overrides

Override rows in the profile's `cordis.patch.yml` (`$DSH_HOME/profiles/<profile>/cordis.patch.yml`) by `id` at the top level of the YAML list:

```yaml
# Profile cordis.patch.yml overrides (example values)
- id: sol-pi-action-fusion
  disabled: false
  config:
    thenRunDefaultTimeoutSeconds: 0

- id: sol-pi-observation-pack
  disabled: false
  config:
    thresholdBytes: 10240
    fullSends: 2

- id: sol-pi-evidence-preserving-reducer
  disabled: true
  config:
    reducerProvider: openai-codex
    reducerModel: gpt-5.6-luna
    minBytes: 4096
    timeoutMs: 90000

- id: sol-pi-online-context-compact
  disabled: true
  config:
    cacheWriteReadRatio: 12.5
    keepRecentTokens: 20000

- id: sol-pi-v2-handoff
  disabled: false
  config:
    handoffModel: 'openai/gpt-6-luna'   # plain string 'provider/model-id', NOT { provider, model }
    judgeModel: 'openai/gpt-6-luna'     # plain string; '' falls back to env / known pairs
    summaryModel: ''                   # plain string; compaction summaries only
    pricedCompaction: false            # experimental, default false

- id: sol-pi-v2-bash-yield
  disabled: true
  config:
    yieldMs: 0
    gpu: false
    maxJobs: 64
```

`handoffModel`, `judgeModel`, and `summaryModel` are **plain strings** (`provider/model-id`), never objects. Setting a disabled row's `config` in the patch does not turn the mechanism on; `disabled` must be `false`.

### Complete Row Config Schemas (all volatile)

Every tuning field below is a Schemastery `.volatile()` field with schema validation; mounted plugins read `.get()` at operation time, so edits apply without a restart. Schema descriptions are English strings, while the shipped Web UI and plugin-manager metadata carry `en/zh` labels and descriptions. None of the mechanism `Config` schemas contains `enabled` or `projectConfig`. The root bundle host row (`sol-pi-bundle` / `dsh-sol-pi`) has an empty `Config` (`z.object({})`) and accepts no settings.

`sol-pi-action-fusion` (`dsh-sol-pi/action-fusion`):

| Key | Type | Default | Allowed range | Meaning |
| --- | --- | --- | --- | --- |
| `thenRunDefaultTimeoutSeconds` | number (integer, step 1) | `0` | 0–3600 (seconds) | Supplies `then_run.timeout` when the model omits it; `0` means no default timeout. |

`sol-pi-observation-pack` (`dsh-sol-pi/observation-pack`):

| Key | Type | Default | Allowed range | Meaning |
| --- | --- | --- | --- | --- |
| `thresholdBytes` | number (integer, step 1) | `10240` | 1–100,000,000 (bytes) | Minimum UTF-8 byte size of a pure-text tool result before Observation Pack archives it. |
| `fullSends` | number (integer, step 1) | `2` | 1–1000 (requests) | Number of full provider requests that still receive the original result before handle replacement. |

`sol-pi-evidence-preserving-reducer` (`dsh-sol-pi/evidence-preserving-reducer`):

| Key | Type | Default | Allowed range | Meaning |
| --- | --- | --- | --- | --- |
| `reducerProvider` | string | `openai-codex` | 1–256 chars (non-empty) | Provider id used for the auxiliary reducer model call. |
| `reducerModel` | string | `gpt-5.6-luna` | 1–256 chars (non-empty) | Model id used for the auxiliary reducer model call. |
| `minBytes` | number (integer, step 1) | `4096` | 1–100,000,000 (bytes) | Minimum UTF-8 byte size of a reducible tool result before the reducer is called. |
| `timeoutMs` | number (integer, step 1) | `90000` | 1–3,600,000 (ms) | Maximum time in milliseconds for one reducer model call (local AbortSignal). |

`sol-pi-online-context-compact` (`dsh-sol-pi/online-context-compact`):

| Key | Type | Default | Allowed range | Meaning |
| --- | --- | --- | --- | --- |
| `cacheWriteReadRatio` | number | `12.5` | 0–1000 | Cache write-to-read cost ratio used when pricing compaction economics. |
| `keepRecentTokens` | number (integer, step 1) | `20000` | 1–100,000,000 (tokens) | Estimated recent tokens kept outside the superseded archive range. |

`sol-pi-v2-handoff` (`dsh-sol-pi/v2-handoff`):

| Key | Type | Default | Allowed range | Meaning |
| --- | --- | --- | --- | --- |
| `handoffModel` | string | `''` | 0–256 chars | Optional `provider/model-id` override for the cheap hand-off model; empty falls back to `SOLPI_HANDOFF_MODEL` or known/measured pair metadata. |
| `judgeModel` | string | `''` | 0–256 chars | Optional `provider/model-id` override for the judge model; empty falls back to `SOLPI_JUDGE_MODEL` or a known/cheapest available model. |
| `summaryModel` | string | `''` | 0–256 chars | Optional `provider/model-id` override for compaction summaries only (hand-back notes use the recorded cheap model); empty falls back to `SOLPI_SUMMARY_MODEL` or a cheapest available model. |
| `pricedCompaction` | boolean | `false` | `true` or `false` | Enable experimental plugin-owned priced cuts on non-`openai-responses` APIs (off by default; non-atomic compaction commits). |

`sol-pi-v2-bash-yield` (`dsh-sol-pi/v2-bash-yield`):

| Key | Type | Default | Allowed range | Meaning |
| --- | --- | --- | --- | --- |
| `yieldMs` | number (integer, step 1) | `0` | 0–3,600,000 (ms) | Foreground wait override in milliseconds; `0` uses the model default (Claude 2m / 10m with GPU, others 5m). |
| `gpu` | boolean | `false` | `true` or `false` | Use the 10-minute Claude GPU foreground wait instead of 2 minutes. |
| `maxJobs` | number (integer, step 1) | `64` | 1–1000 (jobs) | Maximum simultaneously active background bash jobs before waiting for a command. |

### Web Configuration UI & Display Metadata

The browser half (`src/client/index.js`, built to `lib/client.js`) attaches to the bare `dsh-sol-pi` host row (`dsh.client` and `exports["./client"]` in `package.json`). On the Plugins page it registers:

- `plugins.bundle.config` keyed by `dsh-sol-pi`: an overview of all six mechanisms with live active/disabled status from each row's form namespace, current effective settings, inline validation, Save/Discard/Reset controls, and save feedback.
- `plugins.row.config` keyed by `dsh-sol-pi#<rowId>`: a per-row page using the page-supplied `ConfigPageForm` (`props.form`).

Forms mutate through `ctx.configForms` / `ConfigPageForm.mutate(...)` (revision-fenced `settings.mutate` -> config editor), persisting to the profile's `cordis.patch.yml` (or the Harness home patch when it overrides that row) and refreshing effective values. Disabled rows show an enable-first notice instead of editable controls; enabling the row makes its live form available.

The package also ships plugin-manager display metadata: `icon` (`./assets/icon.svg`), six per-row SVG icons under `assets/icons/`, bundle and per-row `en/zh` locale JSON under `locale/`, and README detail documents (`locale/en.json` `meta.detail` -> `README.md`, `locale/zh.json` `meta.detail` -> `README.zh.md`), exposed through package `exports` and `files` (`files` also includes `docs`).

## Environment Variables, Credentials & Secrets

- **Model override variables**: `SOLPI_HANDOFF_MODEL`, `SOLPI_JUDGE_MODEL`, and `SOLPI_SUMMARY_MODEL` take `provider/model-id` strings and are consulted when the corresponding row string (`handoffModel` / `judgeModel` / `summaryModel`, trimmed) is empty. An explicit `handoffModel` target must resolve in the model registry, have configured auth, use the same API as the strong model, and differ from it. If an override fails to resolve, that role behaves as if no cheaper model is available (logged once per variable/value as a `model-override` record).
- **Legacy enablement variables do not control bundle rows**: `SOLPI_V2_HANDOFF` and `SOLPI_V2_BASH_YIELD` are read only by the deprecated diagnostic helpers `v2HandoffEnabled` / `bashYieldEnabled` (which also read legacy JSON flags). Mounted bundle rows ignore them; only row `disabled` enables a mechanism.
- **Storage / legacy path variables**: `DSH_HOME` (default `~/.dsh`) sets the root for plugin archives and state under `$DSH_HOME/sol-pi/<sessionId>/`. `PI_CODING_AGENT_DIR` (default `~/.pi/agent`) is only a fallback directory for the legacy `sol-pi.json` loader when `DSH_HOME` and `agentDir` are both default and no DSH config file exists.
- **Credentials stay with DSH providers**: provider API keys and base URLs (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or keys stored via DSH provider settings) are managed by DSH's own LLM/provider configuration. This package never reads provider credential files or configures provider URLs. **Do not put API keys, bearer tokens, or passwords into row `config`, `cordis.patch.yml`, or `sol-pi.json`.**
- **External model calls and local archives**: EPR (`reducerProvider`/`reducerModel`) and hand-off judges/summaries/notes send conversation or tool-output text to external providers through `ctx.llm.stream`, using DSH's configured provider auth. Enable them only with providers you trust to receive that content.
- **EPR secret guard is a heuristic**: EPR skips candidates matching `LIKELY_SECRET` (`api_key`/`authorization`/`bearer`/`access_token`/`secret` with `=` or `:`) **before** writing an archive or calling the reducer model, and leaves the original result unchanged. This regex is only a heuristic, not a complete secret scrubber; archived non-matching outputs remain on local disk (0600 object files) and un-redacted originals remain in the session log.

## Mechanism Details

### Action Fusion (`dsh-sol-pi/action-fusion`)

Attaches scoped replacement `edit`/`write` tools to each live or newly created agent (`agent.ctx`) on `agent/created`. The agent scope shadows both host-global and preset-scoped `tool-fs` tools, so it works with Web UI preset compositions without patching `tool-fs` rows. Tools use dsh tool-fs-compatible schemas, guidance, canonical outputs, `fs/write-intent` / `fs/edit-intent` waterfalls, `fs/observed` emission, path resolution via `ctx.fs` + `ctx.workingDirectory`, and remediation of `FS_NOT_OBSERVED` / `FS_STALE_VERSION`. Sandbox escalation fields (`sandbox_permissions`, `justification`) are advertised when `ctx.fs.sandboxMode` is set.

Both tools advertise optional `then_run: { command: string, timeout?: number }` where `timeout` is seconds. The mutation and follow-up run inside a per-canonical-file queue (`withFusedFileQueue`). The follow-up runs through local `ctx.shell` in the session working directory with the session sandbox policy, after re-hashing the local target so a concurrent external change skips the command. Results append `[then_run:succeeded]` plus command output, `[then_run:failed]` plus command output (the mutation stays applied; the call becomes an error result while preserving mutation text), or `[then_run:skipped]` when the mutation failed or the target changed after mutation.

When its row is disabled, nothing is registered, `then_run` is not advertised, and built-in `edit`/`write` are unchanged. `thenRunDefaultTimeoutSeconds` supplies the `then_run` timeout when the model omits one (`0` leaves no default timeout).

### Observation Pack (`dsh-sol-pi/observation-pack`)

When enabled, registers `obs_recall` and the durable message projection `sol-pi/observation-pack` with `ctx.sessions.registerMessageProjection`. On each `agent/pre-step`, pure-text successful `tool/result` surface nodes larger than `thresholdBytes` (default `10240`) are archived under:

```text
$DSH_HOME/sol-pi/<sessionId>/observation-pack/objects/<obs_...>.txt
$DSH_HOME/sol-pi/<sessionId>/observation-pack/ledger.jsonl
```

Objects use content-addressed ids (`obs_` + first 24 hex chars of `sha256(toolName\0toolCallId\0contentHash)`), `O_EXCL | O_NOFOLLOW | 0600`, and reject symlinked directories/objects or existing hash mismatches. Session ids must match `/^[A-Za-z0-9][A-Za-z0-9._-]*$/u`.

The original bytes are sent in full for `fullSends` (default 2) provider requests. On the next request the plugin appends one durable `sol-pi/observation-pack` event containing only target seqs plus archive identity; the pure projection validates every target (current surface node, pure-text unmodified content hash, recomputed id and sizes) before atomically replacing each target with the exact deterministic placeholder. Original session events are never edited.

`obs_recall` accepts `{ id, offset? }` and returns at most 16 KiB / 400 lines including a two-line header, paging exact UTF-8 bytes and journaling every recall. Storage/recall failures are fail-open for packing and fail-closed for recall. When its row is disabled, it is not mounted and registers no tools, projections, or hooks and performs no I/O.

> Note: eager host `dsh-spill-policy` (on `tools/post-execute`) and Web presets' `dsh-compaction-tool-result-pruner` (default 8192-char threshold) can trim large tool outputs before Observation Pack's deferred replacement runs; raise/disable their thresholds or use a preset without the pruner for full deferred-pack parity.

### Evidence-Preserving Reducer (`dsh-sol-pi/evidence-preserving-reducer`)

When enabled, hooks **only** `tools/post-execute` (after `next()`, including failures/blocks and nested-in-`then_run` AF command outputs; nested program calls with `exec.parent` are skipped). It never hooks session compaction or a final `compact`/context-rewrite stage. It considers `bash` results and fused `write`/`edit` results whose command matches `DIAGNOSTIC_COMMAND`, whose body is at least `minBytes` (default 4096), at most 600k chars, and free of likely secrets.

The raw body is archived by content hash at:

```text
$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/objects/<xx>/<sha256>.txt
$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/journal.jsonl
```

The reducer call uses `ctx.llm.stream` with `reducerProvider`/`reducerModel` (`openai-codex` / `gpt-5.6-luna` by default; provider presence is checked via `ctx.llm.listProviders()`), `maxTokens: 2048`, and a `timeoutMs` (default 90s, i.e. 90000ms) local AbortSignal. The returned JSON receipt is accepted only when schema, source hash, failure/success status (treating non-zero exit code, timeout, or abort as failure), and every quotation validate against the archived bytes; the receipt must be smaller than the source. On success the post-execute decision replaces content with the compact receipt (preserving mutation confirmation and `[then_run:*]` markers for fused calls). On any failure the original result is left unchanged and the reason is journaled (fail-open). When its row is disabled, no listener is registered and no model calls are made.

### Online Context Compact (`dsh-sol-pi/online-context-compact`)

When enabled, registers `update_plan` (host `independent`) and an `agent/pre-step` listener. The pure logic in `economics.ts`, `plan.ts`, `state.ts`, and `projection.ts` is ported from SoL-Pi.

- `update_plan` validates `steps` and optional `progress`, records a boundary when a previously unfinished step becomes `completed`, and returns `<sol-pi-plan task_status="active">` plus advice.
- State is persisted per session at `$DSH_HOME/sol-pi/<sessionId>/online-context-compact/state.json` (0600, atomic temp+rename) and reloaded on demand; forks do not inherit it and deleting the file resets it.
- On the next `agent/pre-step`, if a completed-step boundary exists and its tool result succeeded, the plugin estimates context pressure/window and prices archive savings via `decideCompaction`. The trigger condition is `compressible && (windowProtection || economicAllowed)` (subject to cooldown/state checks), and only then does it call `compactIfNeeded(..., "pressure", signal)` on preset compaction (`agentPresets.serviceFor(agent, "compaction")`) or fallback host `ctx.compaction`. A successful compaction records cache debt and appends a model-visible continuation reminder.

The actual summary/cut selection remains owned by the compaction backend (`dsh-compaction-basic`), which may still return `null` (skip); OCC has no turn abort/restart cycle and no custom summary instruction passed to the backend. Without a compaction service the plugin degrades to state/plan bookkeeping. When its row is disabled, no tool/listener is registered and no state files are written.

### SoL-Pi v2 Hand-off (`dsh-sol-pi/v2-handoff`)

Disabled by default in the bundle patch (`disabled: true`). Row settings `handoffModel`, `judgeModel`, and `summaryModel` are plain strings accepting `provider/model-id` overrides; when empty (after trimming), `SOLPI_HANDOFF_MODEL`, `SOLPI_JUDGE_MODEL`, and `SOLPI_SUMMARY_MODEL` remain the fallback. Without overrides the known pairs (`gpt-6.1-sol`/`gpt-6.2-sol` → `gpt-6-luna`, `claude-opus-5-5` → `claude-haiku-5-5`, matched by final model-id segment) are synthesized with built-in measured pair rates. Default models such as DeepSeek have no built-in price or pair metadata in this adapter and catalog prices are not imported (`ctx.llm.listModels`/`resolveModelInfo` fill context/modality metadata only), so hand-off/judge will not select automatically for them unless you explicitly configure `handoffModel` and `judgeModel` (and `summaryModel` for plugin-owned priced compaction summaries). `summaryModel` is only for compaction summaries; hand-back notes are written by the recorded cheap model.

Wired behavior (ported from `src/model-switch/pi` at commit `79550de`, then `v2/pi`, unchanged in `9f54964`):

- **Judge cadence** — after the strong model's 10th assistant call, and every 10 calls after its last decision, a judge call through `ctx.llm.stream` approves or rejects hand-off; on the cheap model the return judge runs on the same 10-call cadence, and a failed/unparsable return judge hands back. Decisions, cadence counts, epoch, retry points and note attempts are durable session events (`sol-pi/v2`, `sol-pi/v2-retry`) and survive restart/resume.
- **Model switching** — uses `agent.model.select()` (`model/selection` durable events). Manual selections cancel pending switches and reset cadence; measured work restores the strong model's recorded reasoning effort.
- **Cheap prompt** — Pi's per-request context rewrite has no dsh equivalent, so a dynamic `sol-pi:v2-handoff` system-prompt section supplies `CHEAP_NOTE` (plus the measured-work quality rule) while the cheap model is selected and empty otherwise.
- **Hand-back notes** — the recorded cheap model writes a note (`HANDBACK_NOTE_SYSTEM`), cached and retried up to three durable outer attempts (with inner transient retries: 5s backoff doubling within one cache lifetime) across restarts/compaction. A completed stint is replaced by a durable `user/message` surface replacement (`surfaceOp: replace` with `sourceEventSeqs`) containing `NOTE_HEAD` + the note (and up to two images if the strong model takes images). Original cheap steps remain in the session log. Claude falls back to `NO_NOTE` after the attempt cap; GPT leaves the stint visible when no note exists. Auxiliary `ctx.llm.stream` calls declare `purpose` (`sol-pi-judge` / `sol-pi-summary` / `sol-pi-note`) and merge `text-delta` with `block-end` by block index (preferring `block-end` text).
- **Measured work** — first image in the session (durable `measured-work` record) or an existing GPU device (`/dev/nvidia0`, `/dev/nvidiactl`, `/dev/kfd`). Judges receive up to four recent images and the quality rule; on a normal stop of the cheap model the strong model takes back the work, restores its effort, and receives a follow-up `REVIEW_NOTE`; Claude's 2-minute/GPU 10-minute bash yield timings are ported as pure helpers (`yieldMsFor`, `yieldNote`, `yieldText`).
- **Priced compaction (opt-in `pricedCompaction`, default `false`)** — when explicitly enabled, non-`openai-responses` sessions run the ported pure policy in `agent/pre-step` and commit `compaction/*` events plus a durable `user/message` surface replacement. The commit is non-atomic (four separate appends: `compaction/start`, `compaction/summary`, surface replacement, `compaction/end`), ignores Pi `context_edit` equivalents, and can leave an unclosed `compaction/start` if a later append fails, which is why it defaults to `false`. Leave it `false` unless you accept that risk; dsh's own compaction service is unaffected. OpenAI-Responses sessions skip initiation even when enabled.
- **Savings accounting** — `savings.ts` reconstructs per-stint gross and net savings from session records, including judge and failed note attempts, one-hour cache writes, and zero baseline for errored/aborted cheap turns. No TUI notifications exist in this bundle, so status/notify calls are no-ops/log-only.

Known adaptations/gaps: no per-request payload rewrite, no Pi `session_before_compact` hook (so dsh backend `compaction-basic` summaries keep their own backend model/prompt), and no TUI status/notification or savings banner. **Bash job hand-over prerequisite:** bash job hand-over to the hand-off controller requires both `sol-pi-v2-handoff` and the `sol-pi-v2-bash-yield` row enabled and attached for the agent; enabling hand-off alone leaves bash job takeover `disabled` (`bashDisabled` is evaluated dynamically). See [docs/MIGRATION.md](docs/MIGRATION.md) for the full matrix.

### SoL-Pi v2 Bash Yield (`dsh-sol-pi/v2-bash-yield`)

Disabled by default in the bundle patch (`disabled: true`); enable its row switch in the Plugins page or profile `cordis.patch.yml`. Live settings are `yieldMs` (foreground wait override in ms; 0 uses the model default), `gpu` (use the 10-minute Claude GPU wait instead of 2 minutes), and `maxJobs` (default 64).

Wired behavior (ported from `src/model-switch/pi/lib/jobs.js`, `constants.js`, `extension.js` at commit `79550de`):

- **Shadow `bash` tool** — per-agent `agent.ctx` scope (and root when no `agents` service) registers a `bash` definition with dsh-compatible schema plus `timeoutMs`, `workdir`, `run_in_background`, and sandbox escalation fields when sandboxing is active. Foreground results render stdout/stderr, truncation and exit/sandbox markers like the built-in tool.
- **Yield timing** — non-Claude models wait `5` minutes (`CACHE_TTL_MS`), Claude models `2` minutes, GPU Claude `10` minutes; explicit `timeoutMs`/`run_in_background`/config `yieldMs` override. A command exceeding the wait is promoted to a background job, returns the model-visible yield notice (with job number and shell pid when captured), and its completion output/exit code is appended once to a later non-nested tool result.
- **Plugin-owned durable jobs (host `ctx.jobs` registration disabled)** — start/end/result/handover records are appended as `sol-pi/v2-bash-yield` session events and all foreground, promoted, and `run_in_background` commands are managed by the plugin's own `BackgroundJobsController` (cancellation on abort/agent disposal/plugin disposal, max active jobs limit, missing-result recovery, batch notice coalescing). Consequently host `job_list`/`job_kill` do not list or stop these jobs. Per-batch notice reservations are released on `session/event` `step/end` for the owning session (Pi `turn_end` maps to DSH `step/end`, not `agent/turn-stopping`).
- **Integration with hand-off** — provides the `solPiV2BashYield` Cordis service (`enabled`, `jobsFor(agent)`), adapted by hand-off into its `JobsPort` with dynamically evaluated `bashDisabled`. Job context reads the current model descriptor (`provider`/`id`/`model`/`api`) from `agent.model.current()`, and hand-back job records map into the hand-off Pi-entry view.

Known adaptations/gaps: yield timing uses dsh model metadata (`api`/provider/id); child pid capture relies on Node `diagnostics_channel` `child_process` events and may be absent for non-child-process shells; jobs live in the plugin's registry rather than host `ctx.jobs`; notice delivery uses the `tools/post-execute` waterfall after `next()` rather than Pi's `tool_result` hook (also on `block` decisions' feedback content). See [docs/MIGRATION.md](docs/MIGRATION.md) for the full matrix.

## Upstream Benchmark Scope

Upstream SoL-Pi publishes efficiency figures (including SoL-Pi v2 Model Switch and the v1 mechanisms/paper), but **this dsh port has not been benchmarked on DSH**, and upstream numbers are not promises of DSH bills or scores:

- **Evaluation rates, not official-provider invoices**: upstream SoL-Pi v2 figures (e.g. GPT Sol→Luna ~39.7% cheaper / -3.2 score points across four rounds, and Opus→Haiku ~42.7% cheaper / -2.1 points on 39 tasks over 2-hour runs on 39 held-out tasks) reflect the **gateway rates used in that evaluation**, not current official-provider bills, and `~` savings estimates are not invoices.
- **Official API E2E not done upstream**: end-to-end testing on the official OpenAI and Anthropic APIs is **still outstanding** in upstream's report.
- **Post-measurement fixes not re-measured**: changes after the measured checkpoints (`f391b4b` for GPT, `c75207d` for Opus; `f391b4b` added an Opus note-dedup release fix), including the yield message PID hint (`kill -TERM <PID>`), background delivery/recovery, active-stint recovery, failed-return handling, compaction prompts, confirmed file snapshots, and outer note-attempt cap behavior, **have not been re-measured**. Default judge differences also apply: the evaluation used Luna as the Opus judge, whereas the official default (and known-pair default here for Opus) is Haiku; GPT-6.2 Sol was not measured on the 2-hour benchmark and is absent from Pi 1.2.0's built-in `openai` catalog.
- See upstream [`src/model-switch/pi/README.md`](https://github.com/NVlabs/SoL-Pi/blob/main/src/model-switch/pi/README.md) for exact benchmark methodology and caveats.

## Known Limitations (no parity claim)

- **DSH version / filesystem API**: declared `engines.dsh` is `>=0.3.0-rc.2 <0.4.0`, verified on `0.3.0-rc.x`. `0.4.x` (including `0.4.0-rc.x` and `0.4.1-alpha.x`) is not a verified support target; on DSH `0.4.1` Action Fusion's positional `fs.writeText` `expected` argument is rejected with `FS_INVALID_ARGUMENT` by `FsWriteOptions` validation.
- **Action Fusion has no exec-host routing**: replacement tools always use local `ctx.fs` and local `ctx.shell`; non-local `exec.host` calls are not routed through `ctx.execHosts` like built-in tool-fs. The assert-unchanged hash also reads the local file with Node `fs` (remote execution worlds are not covered), diff presentation emits one whole-file before/after diff instead of 3-line contextual hunks, and sandbox escalation errors use plain `HarnessError` codes without dsh's localized `displayReason` audit text.
- **EPR uses `tools/post-execute`, not compaction**: EPR replaces results in the post-execute decision only; it is not a compaction/context-pruning hook. It archives the model-facing result text (including dsh truncation notices, not a full-output spill file), does not persist reducer metadata into tool-result `meta` (metadata stays in the receipt/journal), and relies on local AbortSignal timeout (dsh `GenerateOptions` has no `timeoutMs`/`cacheRetention` field). An unlisted model id under a listed provider surfaces as a provider stream error and fails open.
- **Hand-off switch timing is one step late**: `agent/pre-step` receives the step's already-captured selection, so a model switch requested during a step (or by `switchAtTurnEnd` after the previous assistant message) is applied to a following step rather than the current request.
- **Cross-request context projection (`handBackView`) not applied**: dsh has no Pi `context` clone hook. Durable `applyHandbackNotes` surface replacements and ordinary tool-result notices are delivered, but the `{ messages }` array returned by `handBackView` (including carried job-delivery user messages) is discarded. The plugin calls `handBackView` with `outgoing: false` so those undelivered messages never trigger a premature `jobs.handOver` side effect. Interleaved system/developer surface nodes inside a stint (or already-replaced ranges) also skip durable note surface replacement with a warning, leaving cheap steps visible. Errored/aborted dsh attempts without an `assistant/message` carry no usage record to price.
- **Custom `KNOWN_SESSION_EVENT_TYPES` process boundary**: `sol-pi/v2`, `sol-pi/v2-retry`, `sol-pi/v2-bash-yield`, and Observation Pack's `sol-pi/observation-pack` (with projection definition) are added to module-static sets at `apply` and not removed on plugin dispose. Sessions containing these events fail persistence-format restoration in offline/detached readers or other processes that do not load the plugin.
- **Experimental priced compaction**: `pricedCompaction: true` commits four non-atomic `compaction/*` appends plus surface replacement without `context_edit` handling and can leave an unclosed compaction lock on partial failure. It is `false` by default.
- **OCC backend and state boundaries**: OCC state lives in a plugin-owned JSON file (not inherited by forks), cut/summary selection belongs to `dsh-compaction-basic` (which may skip; OCC never calls `compactNow`), projection token pricing uses an approximate identity-keyed tail-cut estimator rather than Pi's `findCutPoint`, and `SKIPPED_COMPACTION_REMINDER` / `COMPACTION_FAILED_RESUME_REMINDER` are exported but not injected on skip/failure (original step proceeds with a warning log).
- **Bash-yield job registry is separate**: background/promoted jobs do not appear in host `ctx.jobs` `job_list`/`job_kill`; notices ride `tools/post-execute` after `next()` and are not re-run through host bash-result redaction passes.
- **No TUI status or savings banner**: this bundle runs non-interactively in dsh Web/headless profiles; Pi TUI `ui.notify`/`setStatus` and savings banners have no equivalent here (`savingsOf` remains available programmatically over durable records).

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
