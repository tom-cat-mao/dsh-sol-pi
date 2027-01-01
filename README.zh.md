# dsh-sol-pi

简体中文 | [English](README.md)

**SoL-Pi 效率套件**（DeepSeek Harness `dsh` 扩展包），将 [SoL-Pi](https://github.com/NVlabs/SoL-Pi) 的四项 v1 效率机制与官方 V2 **Model Switch (Pi)** 路径（`src/model-switch/pi`：强弱模型交接 hand-off 与 bash 让出 bash-yield）中的两项机制移植为六个独立、可单独开关的 Cordis 插件行。

上游 V2 是 2026-12-17 发布的正式版（[NVlabs/SoL-Pi#138](https://github.com/NVlabs/SoL-Pi/pull/138) 合入 `main`），并非开发预览分支。上游 V2 包含 Pi / Codex / Claude Code 的 Model Switch 以及 Agent Swarm（Ultra）；本包只移植了 Pi Model Switch 的 hand-off 与 bash-yield 逻辑，未移植 Codex/Claude Code HTTP 代理、Agent Swarm 或 SoL-Studio。移植代码最初同步自 commit `79550de`（当时路径为 `v2/pi`，现路径为 `src/model-switch/pi`）；其 Pi JS 逻辑与 v1 `src/sol-pi` JS 逻辑在上游正式版 commit `9f54964` 处完全一致（仅目录移动）。

目标 `dsh` 版本：`0.3.0-rc.2`。详见 [`docs/DESIGN.md`](docs/DESIGN.md) 与 [`docs/MIGRATION.md`](docs/MIGRATION.md)（英文）。

## 机制一览与默认状态

| 插件行 | 机制 | 默认状态 | 说明 |
| --- | --- | --- | --- |
| `sol-pi-action-fusion` | **Action Fusion（动作融合）** | **开启**（`disabled: false`） | 为 `edit` 与 `write` 工具增加可选的 `then_run` 后续校验命令。 |
| `sol-pi-observation-pack` | **Observation Pack（观测归档）** | **开启**（`disabled: false`） | 将大型纯文本工具输出在完整发送 2 次后归档为内容寻址句柄，可通过 `obs_recall` 分页取回原文。 |
| `sol-pi-evidence-preserving-reducer` | **Evidence-Preserving Reducer（保真归约）** | 关闭（`disabled: true`） | 将冗长诊断输出精简为受归档原文逐行校验的紧凑 JSON 回执。 |
| `sol-pi-online-context-compact` | **Online Context Compact（在线上下文压缩）** | 关闭（`disabled: true`） | 在完成计划步骤（`update_plan`）且窗口保护（`windowProtection`）或经济收益（`economicAllowed`）满足条件时触发压缩。 |
| `sol-pi-v2-handoff` | **SoL-Pi v2 Hand-off（强弱模型交接）** | 关闭（`disabled: true`） | 由评估器驱动的强弱模型交接、回退决策与回交笔记（实验性计价压缩 `pricedCompaction` 默认关闭）。 |
| `sol-pi-v2-bash-yield` | **SoL-Pi v2 Bash Yield（长命令让出）** | 关闭（`disabled: true`） | 将超时未结束的 `bash` 命令转入插件自有后台任务，并在后续工具结果中回传完成通知。 |

## 安装与版本兼容性

本包**未发布到 npm**（`dsh-sol-pi` 返回 404），请从本地构建安装。`dsh plugin` 会把参数原样转发给 profile 目录内的 `pnpm`，因此应传入本地仓库的绝对路径（或打包好的 tarball），并在所有命令中使用同一个 `--profile` 名称：

```sh
git clone YOUR_REPOSITORY_URL dsh-sol-pi
cd dsh-sol-pi
pnpm install
pnpm build
dsh plugin --profile web add "$(pwd)"
dsh --profile web --dump-config
```

请用 `--dump-config` 确认裸宿主行 `sol-pi-bundle` 和六个 `sol-pi-*` 机制行已出现在配置中。之后如需从该 profile 移除，可执行 `dsh plugin --profile web remove dsh-sol-pi`。使用其他 profile 时，请将所有命令中的 `web` 一并替换。

版本兼容性：`package.json` 声明 `engines.dsh` 为 `>=0.3.0-rc.2 <0.4.0`（Node.js `>=22.19.0`），已验证的支持目标是 DSH `0.3.0-rc.x`（开发与测试基于 `0.3.0-rc.2`）。DSH `0.4.x`——包括 `0.4.0-rc.x` 与 `0.4.1-alpha.x`——**尚未作为支持目标完成验证**，不宣称兼容。DSH `0.4.1` 已知阻断项：`ctx.fs.writeText` 第三参数改为 `FsWriteOptions` 对象，与 Action Fusion 传入的位置参数 `expected?: FsWriteIntent` 不兼容，会导致 Action Fusion `write` 抛出 `FS_INVALID_ARGUMENT`（fail-closed）。

`pnpm build` 编译 Host 端代码并从 `src/client/index.js` 生成预构建浏览器包 `lib/client.js`。Bundle 补丁（[`cordis.patch.yml`](cordis.patch.yml)）在单个 `insert` 列表中包含 **7 行**：

- 裸包宿主行 `sol-pi-bundle`（`name: 'dsh-sol-pi'`）：**没有 `disabled` 字段**（默认挂载）；Host 端 `apply` 为空实现，仅用于挂载 Web 客户端与 bundle 展示元数据。其 `Config` schema 为空（`z.object({})`）。
- 六个机制行，每行都有显式 `disabled` 布尔值：`sol-pi-action-fusion` 与 `sol-pi-observation-pack` 为 `disabled: false`；`sol-pi-evidence-preserving-reducer`、`sol-pi-online-context-compact`、`sol-pi-v2-handoff`、`sol-pi-v2-bash-yield` 为 `disabled: true`。

## 配置说明

### 激活与迁移规则

- **行 `disabled` 是六个机制唯一的激活开关**：在 `dsh` Web 的 **插件（Plugins）** 页面展开 **SoL-Pi Efficiency Suite**（SoL-Pi 效率套件），切换任意行开关或直接调整行参数。每个启用（挂载）的机制行都会激活对应机制；没有 `config.enabled` 字段。
- **原生 Loader 开关写入 profile 补丁**：插件页面的开关会把 `disabled: true` / `disabled: false` 写入 profile 的 `cordis.patch.yml`（或覆盖该行的更高优先级 home 补丁），因此 Web 开关反映的是真实生效状态。
- **无 `sol-pi.json` 自动迁移**：`sol-pi.json` 文件不会被自动迁移，也不会门控已挂载行；旧配置迁移只能手动在 Web UI 或 profile 补丁中切换行 `disabled` 并把调优值复制到行 `config`。Bundle 行不读取 `sol-pi.json` 的 `projectConfig` 或功能开关。
- **旧 JSON 默认值与 bundle 默认值不同**：`src/config.ts` 的 `DEFAULT_CONFIG` 将六个功能布尔开关全部设为 `false`（同时 `version: 1`、`evidencePreservingReducerModel: 'gpt-5.6-luna'`、`evidencePreservingReducerProvider: 'openai-codex'`、`cacheWriteReadRatio: 12.5`）。Bundle 补丁则有意默认开启 Action Fusion 和 Observation Pack，其余四个关闭。旧 JSON 加载器仅为校验、迁移参考与已弃用的编程接口 `registerConfiguredFeatures` 保留。

### Cordis 行覆盖示例

在 profile 的 `cordis.patch.yml`（`$DSH_HOME/profiles/<profile>/cordis.patch.yml`）中按 `id` 在 YAML 列表顶层覆盖行：

```yaml
# Profile cordis.patch.yml 覆盖示例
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
    handoffModel: 'openai/gpt-6-luna'   # 纯字符串 'provider/model-id'，不要写成 { provider, model }
    judgeModel: 'openai/gpt-6-luna'     # 纯字符串；留空 '' 回退到环境变量 / 已知配对
    summaryModel: ''                   # 纯字符串；仅用于压缩摘要
    pricedCompaction: false            # 实验性功能，默认 false

- id: sol-pi-v2-bash-yield
  disabled: true
  config:
    yieldMs: 0
    gpu: false
    maxJobs: 64
```

`handoffModel`、`judgeModel`、`summaryModel` 都是**纯字符串**（`provider/model-id`），绝不是对象。在补丁里给关闭的行写 `config` 并不会开启该机制；必须同时将 `disabled` 设为 `false`。

### 全部行配置 Schema（均为 volatile 字段）

下列每个调优字段都是带 schema 校验的 Schemastery `.volatile()` 字段；已挂载插件在操作发生时通过 `.get()` 读取，因此修改后无需重启即可生效。Schema 描述为英文单语字符串，随包提供的 Web UI 与插件管理器元数据则带 `en/zh` 标签与说明。六个机制 `Config` schema 都不含 `enabled` 或 `projectConfig`。根 bundle 宿主行（`sol-pi-bundle` / `dsh-sol-pi`）的 `Config` 为空（`z.object({})`），不接受任何配置键。

`sol-pi-action-fusion`（`dsh-sol-pi/action-fusion`）：

| 键 | 类型 | 默认值 | 允许范围 | 含义 |
| --- | --- | --- | --- | --- |
| `thenRunDefaultTimeoutSeconds` | number（整数，step 1） | `0` | 0–3600（秒） | 当模型省略 `then_run.timeout` 时提供的默认超时秒数；`0` 表示不设默认超时。 |

`sol-pi-observation-pack`（`dsh-sol-pi/observation-pack`）：

| 键 | 类型 | 默认值 | 允许范围 | 含义 |
| --- | --- | --- | --- | --- |
| `thresholdBytes` | number（整数，step 1） | `10240` | 1–100,000,000（字节） | 触发 Observation Pack 归档的纯文本工具结果最小 UTF-8 字节数。 |
| `fullSends` | number（整数，step 1） | `2` | 1–1000（次请求） | 在替换为句柄之前仍向完整 provider 请求发送原始结果的次数。 |

`sol-pi-evidence-preserving-reducer`（`dsh-sol-pi/evidence-preserving-reducer`）：

| 键 | 类型 | 默认值 | 允许范围 | 含义 |
| --- | --- | --- | --- | --- |
| `reducerProvider` | string | `openai-codex` | 1–256 字符（非空） | 辅助归约模型调用使用的 provider id。 |
| `reducerModel` | string | `gpt-5.6-luna` | 1–256 字符（非空） | 辅助归约模型调用使用的模型 id。 |
| `minBytes` | number（整数，step 1） | `4096` | 1–100,000,000（字节） | 调用归约器前可归约工具结果的最小 UTF-8 字节数。 |
| `timeoutMs` | number（整数，step 1） | `90000` | 1–3,600,000（毫秒） | 单次归约模型调用的最大毫秒数（通过本地 AbortSignal 执行）。 |

`sol-pi-online-context-compact`（`dsh-sol-pi/online-context-compact`）：

| 键 | 类型 | 默认值 | 允许范围 | 含义 |
| --- | --- | --- | --- | --- |
| `cacheWriteReadRatio` | number | `12.5` | 0–1000 | 计算压缩经济收益时使用的缓存写入/读取成本比。 |
| `keepRecentTokens` | number（整数，step 1） | `20000` | 1–100,000,000（token） | 在替换归档区间之外保留的估算近期 token 数。 |

`sol-pi-v2-handoff`（`dsh-sol-pi/v2-handoff`）：

| 键 | 类型 | 默认值 | 允许范围 | 含义 |
| --- | --- | --- | --- | --- |
| `handoffModel` | string | `''` | 0–256 字符 | 可选的廉价交接模型 `provider/model-id` 覆盖；留空回退到 `SOLPI_HANDOFF_MODEL` 或已知/实测配对元数据。 |
| `judgeModel` | string | `''` | 0–256 字符 | 可选的评估器模型 `provider/model-id` 覆盖；留空回退到 `SOLPI_JUDGE_MODEL` 或已知/最便宜的可用模型。 |
| `summaryModel` | string | `''` | 0–256 字符 | 可选的压缩摘要模型 `provider/model-id` 覆盖（回交笔记仍由记录的弱模型撰写，仅限压缩摘要）；留空回退到 `SOLPI_SUMMARY_MODEL` 或最便宜的可用模型。 |
| `pricedCompaction` | boolean | `false` | `true` 或 `false` | 在非 `openai-responses` API 上启用实验性插件自有计价压缩（默认关闭；压缩事件提交非原子）。 |

`sol-pi-v2-bash-yield`（`dsh-sol-pi/v2-bash-yield`）：

| 键 | 类型 | 默认值 | 允许范围 | 含义 |
| --- | --- | --- | --- | --- |
| `yieldMs` | number（整数，step 1） | `0` | 0–3,600,000（毫秒） | 前台等待覆盖毫秒数；`0` 使用模型默认值（Claude 2 分钟 / 开 GPU 时 10 分钟，其他模型 5 分钟）。 |
| `gpu` | boolean | `false` | `true` 或 `false` | 对 Claude 使用 10 分钟 GPU 前台等待代替 2 分钟。 |
| `maxJobs` | number（整数，step 1） | `64` | 1–1000（个任务） | 同时活跃的后台 bash 任务上限，达到上限后新命令需等待。 |

### Web 配置界面与展示元数据

浏览器端代码（`src/client/index.js`，构建为 `lib/client.js`）挂载在裸 `dsh-sol-pi` 宿主行上（通过 `package.json` 的 `dsh.client` 与 `exports["./client"]`）。在插件页面上注册：

- `plugins.bundle.config`（键 `dsh-sol-pi`）：六个机制的总览，展示来自各行实时表单命名空间的启用/关闭状态、当前生效配置、内联校验、保存/放弃/重置按钮与保存反馈。
- `plugins.row.config`（键 `dsh-sol-pi#<rowId>`）：单行配置页，使用页面提供的 `ConfigPageForm`（`props.form`）。

表单通过 `ctx.configForms` / `ConfigPageForm.mutate(...)` 修改（带 revision 栅栏的 `settings.mutate` → 配置编辑器），持久化到 profile 的 `cordis.patch.yml`（若 home 补丁覆盖了该行则写入 home 补丁）并刷新生效值。已关闭的行显示“请先启用”提示而不是可编辑控件；开启该行后其实时表单才可用。

包同时提供插件管理器展示元数据：`icon`（`./assets/icon.svg`）、`assets/icons/` 下六个行级 SVG 图标、`locale/` 下 bundle 与各行的 `en/zh` locale JSON，以及 README 详情文档（`locale/en.json` 的 `meta.detail` 指向 `README.md`，`locale/zh.json` 的 `meta.detail` 指向 `README.zh.md`），均通过包 `exports` 与 `files` 暴露（`files` 也包含 `docs`）。

## 环境变量、凭据与密钥注意事项

- **模型覆盖环境变量**：`SOLPI_HANDOFF_MODEL`、`SOLPI_JUDGE_MODEL`、`SOLPI_SUMMARY_MODEL` 接受 `provider/model-id` 字符串，在对应行字符串配置（`handoffModel` / `judgeModel` / `summaryModel`，去除首尾空白后）为空时读取。显式指定的 `handoffModel` 目标必须能在模型注册表中解析、已配置鉴权、API 类型与强模型相同且模型不同。若覆盖值解析失败，该角色按“无可用廉价模型”处理（每个变量/值只记录一次 `model-override` 日志）。
- **旧启用环境变量不控制 bundle 行**：`SOLPI_V2_HANDOFF` 与 `SOLPI_V2_BASH_YIELD` 只被已弃用的诊断辅助函数 `v2HandoffEnabled` / `bashYieldEnabled` 读取（这些函数也会读旧 JSON 开关）。已挂载的 bundle 行忽略它们；启用机制只能看行 `disabled`。
- **存储 / 旧路径环境变量**：`DSH_HOME`（默认 `~/.dsh`）决定 `$DSH_HOME/sol-pi/<sessionId>/` 下插件归档与状态的根目录。`PI_CODING_AGENT_DIR`（默认 `~/.pi/agent`）仅在 `DSH_HOME` 与 `agentDir` 均为默认值且未找到 DSH 配置文件时，作为旧 `sol-pi.json` 加载器的后备查找目录。
- **凭据由 DSH provider 管理**：provider API Key 与 base URL（`OPENAI_API_KEY`、`ANTHROPIC_API_KEY`，或通过 DSH provider 设置保存的密钥）由 DSH 自身的 LLM/provider 配置管理。本包绝不读取 provider 凭据文件，也不配置 provider URL。**不要把 API Key、bearer token 或密码写进行 `config`、`cordis.patch.yml` 或 `sol-pi.json`。**
- **外部模型调用与本地归档**：EPR（`reducerProvider`/`reducerModel`）以及 hand-off 的评估器/摘要/笔记调用都会通过 `ctx.llm.stream` 使用 DSH 配置的 provider 鉴权，把对话或工具输出文本发给外部 provider。请只在信任对方接收这些内容的 provider 下启用。
- **EPR 密钥防护只是启发式正则**：EPR 在写入归档或调用归约模型**之前**检查候选内容是否匹配 `LIKELY_SECRET`（`api_key`/`authorization`/`bearer`/`access_token`/`secret` 后接 `=` 或 `:`），命中即跳过（journal 记录 `likely-secret` 回退）并保持原结果不变。该正则只是启发式判断，不是完整的脱敏清洗器；未命中的已归档输出仍保存在本地磁盘（0600 权限对象文件），未脱敏原文也仍在会话日志中。

## 机制说明

### Action Fusion（`dsh-sol-pi/action-fusion`）

在 `agent/created` 时为每个已存在或新建的 Agent 在其作用域（`agent.ctx`）挂载替换型 `edit`/`write` 工具。Agent 作用域同时遮蔽宿主全局与预设（preset）作用域的 `tool-fs` 工具，因此无需修改 `tool-fs` 行即可适配 Web UI 预设组合。工具采用与 dsh tool-fs 兼容的参数 schema、指引、规范输出、`fs/write-intent` / `fs/edit-intent` waterfall、`fs/observed` 事件、通过 `ctx.fs` + `ctx.workingDirectory` 的路径解析，并修正 `FS_NOT_OBSERVED` / `FS_STALE_VERSION` 错误提示。当设置了 `ctx.fs.sandboxMode` 时会声明沙箱升级字段（`sandbox_permissions`、`justification`）。

两个工具都声明可选的 `then_run: { command: string, timeout?: number }`（`timeout` 单位为秒）。文件修改与后续命令在同一个按规范化文件路径串行的队列（`withFusedFileQueue`）内执行。后续命令通过本地 `ctx.shell` 在会话工作目录下按会话沙箱策略运行，运行前会对本地目标重新计算哈希，若外部并发改动导致哈希变化则跳过命令。结果会追加 `[then_run:succeeded]` 加命令输出、`[then_run:failed]` 加命令输出（文件修改仍保留，本次调用标记为错误结果但保留修改说明），或在修改失败/修改后目标变化时追加 `[then_run:skipped]`。

当该行关闭时，不注册任何工具，`then_run` 不再出现，内置 `edit`/`write` 保持不变。`thenRunDefaultTimeoutSeconds` 在模型省略超时参数时提供 `then_run` 默认超时（`0` 表示无默认超时）。

### Observation Pack（`dsh-sol-pi/observation-pack`）

启用时注册 `obs_recall` 工具，并通过 `ctx.sessions.registerMessageProjection` 注册持久消息投影 `sol-pi/observation-pack`。每次 `agent/pre-step` 时，大于 `thresholdBytes`（默认 `10240`）的纯文本成功 `tool/result` 表面节点会归档到：

```text
$DSH_HOME/sol-pi/<sessionId>/observation-pack/objects/<obs_...>.txt
$DSH_HOME/sol-pi/<sessionId>/observation-pack/ledger.jsonl
```

对象使用内容寻址 id（`obs_` 加 `sha256(toolName\0toolCallId\0contentHash)` 的前 24 位十六进制字符），权限为 `O_EXCL | O_NOFOLLOW | 0600`，并拒绝符号链接目录/对象或已有哈希不一致的对象。会话 id 必须匹配 `/^[A-Za-z0-9][A-Za-z0-9._-]*$/u`。

原始字节在 `fullSends`（默认 2）次完整 provider 请求中照常发送。下一次请求时，插件追加一个仅含目标 seq 与归档标识的持久 `sol-pi/observation-pack` 事件；纯投影在原子地把每个目标替换为精确确定性占位符之前，会逐一校验目标（当前表面节点、纯文本内容哈希未变、重算 id 与大小一致）。原始会话事件从不被修改。

`obs_recall` 接受 `{ id, offset? }`，每次最多返回含两行头部在内的 16 KiB / 400 行，按精确 UTF-8 字节分页并把每次召回写入日志。存储失败对归档是 fail-open，召回失败对召回是 fail-closed。当该行关闭时不会挂载，不注册任何工具、投影或钩子，也不做任何 I/O。

> 注意：宿主提前执行的 `dsh-spill-policy`（在 `tools/post-execute` 上）以及 Web 预设的 `dsh-compaction-tool-result-pruner`（默认 8192 字符阈值）会在 Observation Pack 延迟替换之前裁剪大型工具输出；如需完整的延迟归档对齐效果，请调高/关闭它们的阈值或使用不带该裁剪器的预设。

### Evidence-Preserving Reducer（`dsh-sol-pi/evidence-preserving-reducer`）

启用时**只**挂在 `tools/post-execute` waterfall（在 `next()` 之后，包含失败/拦截结果以及 AF `then_run` 内嵌命令输出；跳过带 `exec.parent` 的嵌套程序调用）。它不挂钩会话压缩，也不挂在最终的 `compact`/上下文重写阶段。处理对象是 `bash` 结果，以及命令匹配 `DIAGNOSTIC_COMMAND`、正文至少 `minBytes`（默认 4096）字节、不超过 600k 字符且不含疑似密钥的融合 `write`/`edit` 结果。

原始正文按内容哈希归档到：

```text
$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/objects/<xx>/<sha256>.txt
$DSH_HOME/sol-pi/<sessionId>/evidence-preserving-reducer/journal.jsonl
```

归约调用通过 `ctx.llm.stream` 使用 `reducerProvider`/`reducerModel`（默认 `openai-codex` / `gpt-5.6-luna`，先用 `ctx.llm.listProviders()` 检查 provider 是否存在）、`maxTokens: 2048` 和 `timeoutMs`（默认 90 秒，即 90000ms）本地 AbortSignal。返回的 JSON 回执只有在 schema、源哈希、失败/成功状态（非零退出码、超时或中止视为失败）以及每条引文都能对归档字节验证通过，且回执小于原文时才会被接受。验证通过后，post-execute decision 会用紧凑回执替换内容（融合调用保留文件修改确认与 `[then_run:*]` 标记）。任何失败都会保留原始结果并把原因写入 journal（fail-open）。当该行关闭时，不注册监听器，也不发起模型调用。

### Online Context Compact（`dsh-sol-pi/online-context-compact`）

启用时注册 `update_plan`（宿主 `independent`）和一个 `agent/pre-step` 监听器。`economics.ts`、`plan.ts`、`state.ts` 与 `projection.ts` 中的纯逻辑移植自 SoL-Pi。

- `update_plan` 校验 `steps` 与可选 `progress`，在原先未完成的步骤变为 `completed` 时记录边界，并返回 `<sol-pi-plan task_status="active">` 及建议。
- 状态按会话持久化到 `$DSH_HOME/sol-pi/<sessionId>/online-context-compact/state.json`（0600，临时文件+原子重命名）并按需重载；fork 不继承该状态，删除文件即重置状态。
- 下一次 `agent/pre-step` 时，若存在已完成步骤边界且对应工具结果成功，插件估算上下文压力/窗口并通过 `decideCompaction` 为归档节省量定价。触发条件是 `compressible && (windowProtection || economicAllowed)`（另受冷却与状态检查约束），满足时才在预设压缩服务（`agentPresets.serviceFor(agent, "compaction")`）或后备宿主 `ctx.compaction` 上调用 `compactIfNeeded(..., "pressure", signal)`。成功压缩会记录缓存债务并追加模型可见的继续执行提醒。

实际的摘要与裁剪区间选择仍由压缩后端（`dsh-compaction-basic`）拥有，后端仍可能返回 `null`（跳过）；OCC 没有轮次中止/重启循环，也无法把自定义摘要指令传给后端。没有压缩服务时插件退化为仅做状态/计划簿记。当该行关闭时，不注册工具/监听器，也不写状态文件。

### SoL-Pi v2 Hand-off（`dsh-sol-pi/v2-handoff`）

在 bundle 补丁中默认关闭（`disabled: true`）。行配置 `handoffModel`、`judgeModel`、`summaryModel` 是接受 `provider/model-id` 覆盖的纯字符串；留空（trim 后）时以 `SOLPI_HANDOFF_MODEL`、`SOLPI_JUDGE_MODEL`、`SOLPI_SUMMARY_MODEL` 为后备。没有覆盖时，已知配对（`gpt-6.1-sol`/`gpt-6.2-sol` → `gpt-6-luna`、`claude-opus-5-5` → `claude-haiku-5-5`，按模型 id 最后一段匹配）会以内置实测配对费率合成。DeepSeek 等默认模型在本适配器中没有内置价格或配对元数据，且不会导入目录价格（`ctx.llm.listModels`/`resolveModelInfo` 只补上下文窗口与模态元数据），因此除非你显式配置 `handoffModel` 与 `judgeModel`（插件自有计价压缩摘要还需 `summaryModel`），hand-off/judge 不会为它们自动选型。`summaryModel` 只用于压缩摘要；回交笔记由记录的廉价弱模型撰写。

已接线行为（移植自 commit `79550de` 的 `src/model-switch/pi`，当时路径 `v2/pi`，代码在 `9f54964` 未变）：

- **评估器节奏**——在强模型第 10 次 assistant 调用后、以及上次决策后每 10 次调用，通过 `ctx.llm.stream` 发起评估器调用决定是否交接；在廉价模型上回退评估器按同样 10 次节奏运行，评估失败或回复无法解析则回退强模型。决策、节奏计数、epoch、重试点和笔记尝试次数都是持久会话事件（`sol-pi/v2`、`sol-pi/v2-retry`），重启/恢复后继续有效。
- **模型切换**——使用 `agent.model.select()`（持久 `model/selection` 事件）。手动选型会取消待执行的自动切换并重置节奏；实测型工作会恢复强模型记录的推理强度（reasoning effort）。
- **廉价模型提示词**——DSH 没有 Pi 的逐请求上下文重写钩子，因此用动态 `sol-pi:v2-handoff` system-prompt 段在廉价模型被选中时提供 `CHEAP_NOTE`（加实测型工作质量规则），未选中时为空。
- **回交笔记**——由记录的廉价模型撰写（`HANDBACK_NOTE_SYSTEM`），带缓存并在重启/压缩间最多重试 3 次持久外层尝试（每次内含瞬时错误重试：缓存生命周期内 5 秒起指数加倍退避）。完成的 stint 通过持久 `user/message` 表面替换（带 `sourceEventSeqs` 的 `surfaceOp: replace`）替换为 `NOTE_HEAD` + 笔记（强模型支持图片时最多附两张图）。原始弱模型步骤仍留在会话日志中。Claude 在达到尝试上限后回退为 `NO_NOTE`；GPT 在没有笔记时保留 stint 原文可见。辅助 `ctx.llm.stream` 调用声明 `purpose`（`sol-pi-judge` / `sol-pi-summary` / `sol-pi-note`），并按 block index 合并 `text-delta` 与 `block-end`（优先采用 `block-end` 完整文本）。
- **实测型工作（measured work）**——会话首张图片（持久 `measured-work` 记录）或存在 GPU 设备节点（`/dev/nvidia0`、`/dev/nvidiactl`、`/dev/kfd`）。评估器最多收到最近四张图和质量规则；廉价模型正常停止时交还强模型、恢复推理强度并追发 `REVIEW_NOTE`；Claude 的 2 分钟 / GPU 10 分钟 bash 让出时长已移植为纯函数（`yieldMsFor`、`yieldNote`、`yieldText`）。
- **计价压缩（可选开启 `pricedCompaction`，默认 `false`）**——显式开启后，非 `openai-responses` 会话在 `agent/pre-step` 运行移植的纯策略并提交 `compaction/*` 事件加持久 `user/message` 表面替换。提交非原子（四次独立 append：`compaction/start`、`compaction/summary`、表面替换、`compaction/end`），不处理 Pi `context_edit` 等价物，若后续 append 失败可能留下未闭合的 `compaction/start`，因此默认 `false`。除非你能接受该风险，否则请保持 `false`；DSH 自身的压缩服务不受影响。OpenAI-Responses 会话即使开启也会跳过发起。
- **节省统计**——`savings.ts` 从会话记录重建每个 stint 的毛节省与净节省，计入评估器与失败的笔记尝试、一小时缓存写入，错误/中止的弱模型轮次基线节省为零。本包没有 Pi TUI 通知，状态/通知调用仅为空操作或写日志。

已知适配/缺口：无逐请求 payload 重写、无 Pi `session_before_compact` 钩子（DSH 后端 `compaction-basic` 的摘要继续使用后端自己的模型/提示词）、无 TUI 状态/通知与节省横幅。**Bash 任务接管前提**：hand-off 接管 bash 后台任务要求 `sol-pi-v2-handoff` 与 `sol-pi-v2-bash-yield` 两行都为该 agent 启用并挂载；只开 hand-off 会让 bash 任务接管保持 `disabled`（`bashDisabled` 每次动态求值）。完整矩阵见 [`docs/MIGRATION.md`](docs/MIGRATION.md)。

### SoL-Pi v2 Bash Yield（`dsh-sol-pi/v2-bash-yield`）

在 bundle 补丁中默认关闭（`disabled: true`）；可在插件页面或 profile `cordis.patch.yml` 中开启行开关。实时配置为 `yieldMs`（前台等待覆盖毫秒数，0 用模型默认值）、`gpu`（Claude GPU 前台等待用 10 分钟代替 2 分钟）和 `maxJobs`（默认 64）。

已接线行为（移植自 commit `79550de` 的 `src/model-switch/pi/lib/jobs.js`、`constants.js`、`extension.js`）：

- **影子 `bash` 工具**——在每个 agent 的 `agent.ctx` 作用域（无 `agents` 服务时挂根作用域）注册带 dsh 兼容参数 schema 的 `bash` 定义，另加 `timeoutMs`、`workdir`、`run_in_background`，以及沙箱激活时的沙箱升级字段。前台结果渲染 stdout/stderr、截断与退出码/沙箱标记，行为与内置工具一致。
- **让出时机**——非 Claude 模型等待 `5` 分钟（`CACHE_TTL_MS`），Claude 模型 `2` 分钟，GPU Claude `10` 分钟；显式 `timeoutMs`/`run_in_background`/配置 `yieldMs` 可覆盖。超过等待时长的命令被提升为后台任务，返回模型可见的让出通知（含任务编号，捕获到时含 shell pid），其完成输出/退出码在之后某个非嵌套工具结果中只追加一次。
- **插件自有持久任务（禁用宿主 `ctx.jobs` 注册）**——开始/结束/结果/交接记录以 `sol-pi/v2-bash-yield` 会话事件追加，所有前台、提升和 `run_in_background` 命令都由插件自己的 `BackgroundJobsController` 管理（中止/agent 销毁/插件销毁时取消、最大活跃任务数限制、缺失结果恢复、批量通知合并）。因此宿主 `job_list`/`job_kill` 不会列出也无法停止这些任务。每批通知预留会在所属会话的 `session/event` `step/end` 上释放（Pi `turn_end` 对应 DSH `step/end`，而非 `agent/turn-stopping`）。
- **与 hand-off 联动**——提供 `solPiV2BashYield` Cordis 服务（`enabled`、`jobsFor(agent)`），由 hand-off 适配为它的 `JobsPort` 并动态求值 `bashDisabled`。任务上下文读取 `agent.model.current()` 的当前模型描述（`provider`/`id`/`model`/`api`），回交任务记录映射到 hand-off 的 Pi-entry 视图。

已知适配/缺口：让出时长判断使用 dsh 模型元数据（`api`/provider/id）；子进程 pid 捕获依赖 Node `diagnostics_channel` 的 `child_process` 事件，非 child_process 的 shell 可能拿不到 pid；任务只存于插件自己的注册表而非宿主 `ctx.jobs`；完成通知在 `next()` 之后通过 `tools/post-execute` waterfall 追加（`block` decision 的 feedback 内容也会追加），而非 Pi 的 `tool_result` 钩子。完整矩阵见 [`docs/MIGRATION.md`](docs/MIGRATION.md)。

## 上游 Benchmark 声明的适用边界

上游 SoL-Pi 公布过效率数字（包括 SoL-Pi v2 Model Switch 以及 v1 机制/论文），但**本 dsh 移植版没有在 DSH 上跑过 benchmark**，上游数字也不是对 DSH 账单或分数的承诺：

- **评估网关费率，而非官方 API 账单**：上游 SoL-Pi v2 的数字（例如在 39 个留出任务上跑 2 小时的评测中，GPT Sol→Luna 四轮合计便宜约 39.7%、分数差 -3.2；Opus→Haiku 便宜约 42.7%、分数差 -2.1）反映的是**当时评估使用的网关费率**，不是当前官方 provider 的账单；`~` 节省估算也不是发票。
- **上游未完成官方 API 端到端测试**：上游报告中明确写明，在 OpenAI 和 Anthropic 官方 API 上的端到端测试**仍未做（still outstanding）**。
- **测量后的修复未重新测量**：测量检查点（GPT 为 `f391b4b`，Opus 为 `c75207d`；`f391b4b` 为 Opus 增加了防止跨进程重复写同一笔记的发布修复）之后的改动——包括让出提示中的 PID 提示（`kill -TERM <PID>`）、后台投递/恢复、进行中的 stint 恢复、回退失败处理、压缩提示词、已确认文件快照，以及外层笔记尝试次数上限的影响——**均未重新测量**。默认评估器差异同样存在：当时评测用 Luna 作为 Opus 的评估器，而官方默认（以及本包对 Opus 的已知配对默认）是 Haiku；GPT-6.2 Sol 没有在 2 小时 benchmark 中测量，也不在内置的 Pi 1.2.0 `openai` 目录中。
- 具体评测方法与注意事项见上游 [`src/model-switch/pi/README.md`](https://github.com/NVlabs/SoL-Pi/blob/main/src/model-switch/pi/README.md)。

## 已知限制（不宣称完整 parity）

- **DSH 版本 / 文件系统 API**：声明的 `engines.dsh` 为 `>=0.3.0-rc.2 <0.4.0`，已在 `0.3.0-rc.x` 验证。`0.4.x`（含 `0.4.0-rc.x` 与 `0.4.1-alpha.x`）不是已验证的支持目标；在 DSH `0.4.1` 上 Action Fusion 传入的位置参数 `fs.writeText` `expected` 会被 `FsWriteOptions` 校验以 `FS_INVALID_ARGUMENT` 拒绝。
- **Action Fusion 不支持 exec-host 路由**：替换工具始终使用本地 `ctx.fs` 和本地 `ctx.shell`；非本地 `exec.host` 调用不会像内置 tool-fs 那样经 `ctx.execHosts` 路由。修改前哈希校验也用 Node `fs` 读取本地文件（不覆盖远端执行环境），diff 展示为单块整文件前后对比而非 3 行上下文 diff，沙箱升级报错使用普通 `HarnessError` code，不含 dsh 本地化的 `displayReason` 审批审计文本。
- **EPR 用 `tools/post-execute` 而非压缩阶段**：EPR 只在 post-execute decision 中替换结果，不是压缩/上下文裁剪钩子。它归档的是模型可见的结果文本（含 dsh 截断提示，而非完整 spill 文件），不把归约元数据写回工具结果 `meta`（元数据只存在回执/journal 中），并依赖本地 AbortSignal 超时（dsh `GenerateOptions` 没有 `timeoutMs`/`cacheRetention` 字段）。已列出 provider 下未列出的模型 id 会表现为 provider 流式错误并 fail-open 回退原文。
- **hand-off 切换晚一步**：`agent/pre-step` 收到的是进入本步前已捕获的模型选择，因此在某步中发起的切换（或上一条 assistant 消息后由 `switchAtTurnEnd` 发起的切换）要到后续步骤才生效，而不是当前请求。
- **跨请求上下文投影（`handBackView`）未投递**：DSH 没有 Pi 的 `context` 克隆钩子。持久化的 `applyHandbackNotes` 表面替换与普通工具结果通知会投递，但 `handBackView` 返回的 `{ messages }` 数组（含携带的 job 交付 user 消息）会被丢弃。插件以 `outgoing: false` 调用 `handBackView`，避免这些未投递消息提前触发 `jobs.handOver` 副作用。stint 内夹杂 system/developer 表面节点（或区间已被替换）时，也会告警并跳过笔记表面替换，保留弱模型步骤可见。没有对应 `assistant/message` 的错误/中止 dsh 尝试没有可计价的 usage 记录。
- **自定义 `KNOWN_SESSION_EVENT_TYPES` 跨进程边界**：`sol-pi/v2`、`sol-pi/v2-retry`、`sol-pi/v2-bash-yield` 以及 Observation Pack 的 `sol-pi/observation-pack`（连同其投影定义）在 `apply` 时加入模块级静态集合，插件卸载时不会移除。未加载本插件的离线/独立读取器或其他进程无法通过包含这些事件的会话持久化格式校验与恢复。
- **实验性计价压缩非原子**：`pricedCompaction: true` 以四次非原子 `compaction/*` append 加表面替换提交，不处理 `context_edit`，部分失败时可能残留未闭合的压缩锁。默认保持 `false`。
- **OCC 后端与状态边界**：OCC 状态存放在插件自有 JSON 文件（fork 不继承），裁剪/摘要选择权属于 `dsh-compaction-basic`（后端可跳过；OCC 从不调用 `compactNow`），投影 token 定价使用近似的按身份键匹配尾部裁剪估算器而非 Pi 的 `findCutPoint`；`SKIPPED_COMPACTION_REMINDER` / `COMPACTION_FAILED_RESUME_REMINDER` 虽已导出，但在跳过/失败时不会注入（原步骤带告警日志继续）。
- **Bash-yield 任务注册表独立**：后台/提升的任务不会出现在宿主 `ctx.jobs` 的 `job_list`/`job_kill` 中；通知在 `next()` 后沿 `tools/post-execute` 追加，不会再走一遍宿主 bash 结果脱敏处理。
- **无 TUI 状态或节省横幅**：本 bundle 在 dsh Web / headless profile 中以非交互方式运行；Pi TUI 的 `ui.notify`/`setStatus` 与节省横幅在此无等价物（`savingsOf` 仍可在代码中基于持久记录读取）。

## 相关文档与路径

- Bundle 补丁清单：[`cordis.patch.yml`](cordis.patch.yml)
- 架构与设计说明：[`docs/DESIGN.md`](docs/DESIGN.md)
- SoL-Pi v2 迁移与对齐矩阵：[`docs/MIGRATION.md`](docs/MIGRATION.md)
- 英文 README：[`README.md`](README.md)

## 开发与校验

```sh
pnpm typecheck
pnpm test
pnpm build
```

测试覆盖配置校验、Action Fusion schema/标记/失败/跳过/队列与按 agent 注册、Observation Pack 归档/分页/投影回放与 volatile `thresholdBytes`/`fullSends` 读取、EPR 回执校验/回退/融合输出与 volatile 模型路由字段、OCC 经济性/计划/状态/投影/插件集成、SoL-Pi v2 策略/会话/节省/controller/插件集成（含旧 JSON 辅助函数兼容与无条件按行挂载）、v2 bash-yield 包装/让出/通知/持久任务与 volatile 时长/任务数上限读取、跨插件 hand-off/bash-yield 服务接线、根组合、补丁启用默认值、Schemastery volatile 元数据、lazy-CJS 客户端产物注册形状（`tests/config-ux.test.ts`）以及 bundle/行展示元数据导出（`tests/metadata.test.ts`）。`pnpm build` 也会生成并复制 `lib/client.js`。
