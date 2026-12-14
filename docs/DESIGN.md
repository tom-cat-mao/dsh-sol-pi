# dsh-sol-pi design

Migration of the four [SoL-Pi](https://github.com/NVlabs/SoL-Pi) mechanisms into a native DeepSeek Harness (dsh) bundle. Target dsh: `0.3.0-rc.2`.

## Mechanisms and dsh mapping

| SoL-Pi mechanism | Pi extension points | dsh extension points |
|---|---|---|
| Action Fusion | Replaces built-in `edit`/`write` tool definitions, adds optional `then_run` object, per-file queue, appends `[then_run:succeeded\|failed\|skipped]` | Plugin attaches replacement `edit`/`write` tools in each agent's own scope (`agent.ctx`) on `agent/created` (and existing agents), shadowing both global and preset `tool-fs` definitions without patching them. Mutation runs through `ctx.fs` + `fs/write-intent`/`fs/edit-intent`; follow-up runs through `ctx.shell`. Disabled means no registrations. |
| Observation Pack | `pi.on("context")` rewrites cloned messages after `FULL_SENDS=2` requests; archives exact text; registers `obs_recall` paged tool | Plugin owns a session-scoped archive and ledger; replaces large `tool/result` content via a registered `SessionMessageProjection` event appended from `agent/pre-step`; registers `obs_recall` tool on `ctx.tools`. |
| Evidence-Preserving Reducer | `tool_result` handler archives long diagnostic logs, asks a reducer model for compact receipt, verifies every quotation against archive, replaces result only on success | `tools/post-execute` waterfall (archive + verify + optional replace, never lose original) or `tools/result` observer; auxiliary model call through `ctx.llm.stream(...)` with declared purpose; replacement via post-execute decision content. |
| Online Context Compact | Plan-step tool + `context`/`tool_result`/`session_before_compact` hooks; triggers native compaction and continuation | Plan-update tool on `ctx.tools`; decision logic ported from SoL-Pi; triggers `ctx.compaction` engine (or requests compaction through the compaction service); continuation via agent follow-up/steer according to dsh agent API. |

## Constraints found in dsh core (no core patch allowed)

1. `ctx.tools.register()` rejects duplicate global names in one scope. Agent-scoped registrations through `agent.ctx` can shadow inherited/host and preset-scoped tools, so Action Fusion registers per agent on `agent/created` instead of globally.
2. `tools/pre-execute` cannot rewrite tool arguments; tool schema extension is only possible by registering replacement tool definitions. `defineTool` validates declared parameters.
3. `ctx.spillStore` has `saveText()` only (no read/paging API). Observation Pack / reducer archives therefore use a plugin-owned local object store under the DSH home/session directory.
4. Message projections are durable session events (`@messageProjection` in `SessionEventMap`) interpreted by a `SessionMessageProjection`. Offline/detached readers must load the plugin's projection definition.
5. `dsh-spill-policy` runs eagerly on `tools/post-execute`; users who want deferred Observation Pack replacement should raise/disable its `maxInlineTokens`.
6. No ephemeral per-request context rewrite hook exists; Observation Pack must append a durable projection event.

## Configuration

Plugin configs are validated per Cordis row (schemastery). A user-level `sol-pi.json` is optional and read from the working directory (`.dsh/sol-pi.json` or `.pi/sol-pi.json`? decide and document) or `$DSH_HOME/sol-pi.json` to populate defaults when the bundle patch uses `!!js` or the config plugin exposes them. Keep the SoL-Pi config keys (`version`, `actionFusion`, `observationPack`, `evidencePreservingReducer`, `evidencePreservingReducerProvider`, `evidencePreservingReducerModel`, `onlineContextCompact`, `cacheWriteReadRatio`) for migration parity.

## Packaging

- Package name `dsh-sol-pi`, `dsh.bundle.patch = ./cordis.patch.yml`.
- Bundle patch (`cordis.patch.yml`) inserts the four `sol-pi-*` rows with no explicit `enabled` value, so a JSON config file or row config controls each mechanism; no `tool-fs` or preset rows are patched. Action Fusion registers per-agent shadowing tools. Explicit row `enabled: true/false` overrides JSON config; omitted falls back to the JSON config (legacy Pi `~/.pi/agent/sol-pi.json` is reused when `DSH_HOME` is unset).

## Tests

- Unit tests with Vitest (71 tests) using lightweight fake Cordis contexts around ported pure logic and plugin wiring.
- Verified with `pnpm typecheck`, `pnpm test`, `pnpm build`, dry `dsh --profile <temp> --dump-config`, and a clean Web-profile boot with the bundle installed.
