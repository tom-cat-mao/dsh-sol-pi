# dsh-sol-pi design

Migration of the four [SoL-Pi](https://github.com/NVlabs/SoL-Pi) mechanisms into a native DeepSeek Harness (dsh) bundle. Target dsh: `0.3.0-rc.2`.

## Mechanisms and dsh mapping

| SoL-Pi mechanism | Pi extension points | dsh extension points |
|---|---|---|
| Action Fusion | Replaces built-in `edit`/`write` tool definitions, adds optional `then_run` object, per-file queue, appends `[then_run:succeeded\|failed\|skipped]` | Bundle patch disables `tool-fs` `edit`/`write`/`apply_patch`; plugin registers replacement `edit`/`write` tools with the same schemas plus `then_run`; mutation runs through `ctx.fs` + `fs/write-intent`/`fs/edit-intent`; follow-up runs through `ctx.shell` (or `dsh-tool-bash` equivalent). |
| Observation Pack | `pi.on("context")` rewrites cloned messages after `FULL_SENDS=2` requests; archives exact text; registers `obs_recall` paged tool | Plugin owns a session-scoped archive and ledger; replaces large `tool/result` content via a registered `SessionMessageProjection` event appended from `agent/pre-step`; registers `obs_recall` tool on `ctx.tools`. |
| Evidence-Preserving Reducer | `tool_result` handler archives long diagnostic logs, asks a reducer model for compact receipt, verifies every quotation against archive, replaces result only on success | `tools/post-execute` waterfall (archive + verify + optional replace, never lose original) or `tools/result` observer; auxiliary model call through `ctx.llm.stream(...)` with declared purpose; replacement via post-execute decision content. |
| Online Context Compact | Plan-step tool + `context`/`tool_result`/`session_before_compact` hooks; triggers native compaction and continuation | Plan-update tool on `ctx.tools`; decision logic ported from SoL-Pi; triggers `ctx.compaction` engine (or requests compaction through the compaction service); continuation via agent follow-up/steer according to dsh agent API. |

## Constraints found in dsh core (no core patch allowed)

1. `ctx.tools.register()` rejects duplicate global names. Replacing `edit`/`write` requires disabling the matching `tool-fs` config flags in the bundle patch.
2. `tools/pre-execute` cannot rewrite tool arguments; tool schema extension is only possible by registering replacement tool definitions. `defineTool` validates declared parameters.
3. `ctx.spillStore` has `saveText()` only (no read/paging API). Observation Pack / reducer archives therefore use a plugin-owned local object store under the DSH home/session directory.
4. Message projections are durable session events (`@messageProjection` in `SessionEventMap`) interpreted by a `SessionMessageProjection`. Offline/detached readers must load the plugin's projection definition.
5. `dsh-spill-policy` runs eagerly on `tools/post-execute`; users who want deferred Observation Pack replacement should raise/disable its `maxInlineTokens`.
6. No ephemeral per-request context rewrite hook exists; Observation Pack must append a durable projection event.

## Configuration

Plugin configs are validated per Cordis row (schemastery). A user-level `sol-pi.json` is optional and read from the working directory (`.dsh/sol-pi.json` or `.pi/sol-pi.json`? decide and document) or `$DSH_HOME/sol-pi.json` to populate defaults when the bundle patch uses `!!js` or the config plugin exposes them. Keep the SoL-Pi config keys (`version`, `actionFusion`, `observationPack`, `evidencePreservingReducer`, `evidencePreservingReducerProvider`, `evidencePreservingReducerModel`, `onlineContextCompact`, `cacheWriteReadRatio`) for migration parity.

## Packaging

- Package name `dsh-sol-pi`, `dsh.bundle.patch = ./cordis.patch.yml`.
- Bundle patch inserts `sol-pi-action-fusion`, `sol-pi-observation-pack`, `sol-pi-evidence-preserving-reducer`, `sol-pi-online-context-compact` rows and overrides `tool-fs` to disable built-in `edit`/`write`/`apply_patch` when Action Fusion is active. Note: a bundle patch cannot be conditional per mechanism; keep rows disabled by default and enable via config or provide explicit enable flags? Prefer rows mounted with `enabled` config, with Action Fusion row and tool-fs override handled carefully (the tool-fs override must not break users who disable action-fusion — use separate patch layers or make the action-fusion plugin enforce startup warning). Decide: put AF's tool-fs override in a second patch file `action-fusion.patch.yml` and document enabling two bundles? Simpler: single patch where all four rows default to disabled except action fusion? SoL-Pi is explicit opt-in; default config all false. Document per-mechanism enable via `cordis.patch.yml` overriding row config; action fusion additionally needs the tool-fs row override (ship both variants: base patch inserts all four disabled rows, `cordis.patch.yml` overrides; for AF also document/profile patch snippet disabling tool-fs write/edit/applyPatch). Better: create `cordis.action-fusion.patch.yml` in package and have the AF plugin itself refuse/warn if built-ins still registered? Let plugin detect duplicate and throw actionable error. Actually bundle patch can always disable tool-fs edit/write/apply_patch, and action-fusion plugin registers edit/write that behave identically when `enabled=false` (just without then_run? No — explicit opt-in means no behavior change unless enabled; but registering identical edit/write without then_run is effectively transparent). That works: bundle always swaps in fused edit/write definitions whose extra `then_run` field is only advertised when config enabled? If disabled, schema without then_run = full parity with tool-fs. Good approach.

## Tests

- Unit tests with Vitest importing dsh services via mocked Cordis contexts or real services from installed `@deepseek-ai/*` packages.
- Port SoL-Pi tests where semantics are harness-independent: observation store/recall paging, reducer receipt verification, AF queue/then-run markers, OCC economics/plan/projection.
