# dsh-sol-pi

Native DeepSeek Harness (dsh) bundle porting the four [SoL-Pi](https://github.com/NVlabs/SoL-Pi) efficiency mechanisms:

- **Action Fusion** — `edit`/`write` accept an optional `then_run` follow-up command.
- **Observation Pack** — large pure-text tool results are archived and replaced by stable handles after two full sends; `obs_recall` pages exact bytes back.
- **Evidence-Preserving Reducer** — long diagnostic logs become compact receipts only when every quoted line matches the archive.
- **Online Context Compact** — completed plan steps become compaction candidates under economic/window-pressure checks.

Target dsh release: `0.3.0-rc.2`. See [docs/DESIGN.md](docs/DESIGN.md) and [docs/MIGRATION.md](docs/MIGRATION.md).

## Install

```sh
pnpm install
pnpm build
dsh plugin --profile web add /path/to/dsh-sol-pi
dsh --profile web --dump-config
```

The bundle patch (`cordis.patch.yml`) inserts four opt-in rows: `sol-pi-action-fusion`, `sol-pi-observation-pack`, `sol-pi-evidence-preserving-reducer`, and `sol-pi-online-context-compact`.

Action Fusion attaches replacement `edit`/`write` tools to each agent's own scope (`agent.ctx`) on `agent/created` (and to already-live agents). The agent scope shadows both host-global and preset-scoped `tool-fs` tools, so it works with the Web UI preset compositions without patching `tool-fs` rows. When Action Fusion is disabled it registers nothing and the built-in tools stay untouched.

## Enablement and configuration

All four mechanisms are opt-in. Enable a mechanism either:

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
```

### SoL-Pi JSON config

`src/config.ts` loads the SoL-Pi version-1 keys with the same validation as SoL-Pi:

`version` (must be `1`), `actionFusion`, `observationPack`, `evidencePreservingReducer`, `evidencePreservingReducerProvider`, `evidencePreservingReducerModel`, `onlineContextCompact`, `cacheWriteReadRatio` (finite non-negative, default `12.5`). Unknown keys, non-boolean feature values, empty reducer route strings, and malformed JSON are rejected with the config path.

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

## Tests and verification

```sh
pnpm typecheck
pnpm test
pnpm build
```

Tests cover config validation, Action Fusion schemas/markers/failure/skip/queue and per-agent late registration, Observation Pack archive/paging/projection replay/disabled path, EPR receipt validation/fallback/fused output, OCC economics/plan/state/projection/plugin gating, and root composition. Web profile boot with the installed bundle was also smoke-tested against dsh `0.3.0-rc.2`.
