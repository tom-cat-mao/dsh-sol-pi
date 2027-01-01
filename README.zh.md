# dsh-sol-pi

简体中文 | [English](README.md)

**SoL-Pi 效率套件**（DeepSeek Harness `dsh` 扩展包），将 [SoL-Pi](https://github.com/NVlabs/SoL-Pi) 的四项 v1 效率机制与官方 V2 **Model Switch (Pi)** 路径（`src/model-switch/pi`）中的两项机制（强弱模型交接、bash 让出）移植为六个独立、可单独开关的 Cordis 插件行。

上游 V2 已于 2026-12-17 发布（PR #138 合入 `main`），包含 Model Switch（Pi / Codex / Claude Code）与 Agent Swarm（Ultra）等；本包只移植了 Pi Model Switch 的 hand-off 与 bash-yield 思路/实现，未移植 Codex/Claude Code HTTP 代理、Agent Swarm 或 SoL-Studio。移植代码最初同步自 commit `79550de`（当时旧路径 `v2/pi`，现路径 `src/model-switch/pi`；其 JS 与 v1 `src/sol-pi` 代码在 `9f54964` 逐字节一致）。

目标 `dsh` 版本：`0.3.0-rc.2`。详见 [`docs/DESIGN.md`](docs/DESIGN.md) 与 [`docs/MIGRATION.md`](docs/MIGRATION.md)（英文）。

## 机制一览与默认状态

| 插件行 | 机制 | 默认状态 | 说明 |
| --- | --- | --- | --- |
| `sol-pi-action-fusion` | **Action Fusion（动作融合）** | **开启** | 为 `edit` 与 `write` 工具增加可选的 `then_run` 后续校验命令。 |
| `sol-pi-observation-pack` | **Observation Pack（观测归档）** | **开启** | 将大型纯文本工具输出在完整发送 2 次后归档为稳定句柄，可通过 `obs_recall` 分页取回原文。 |
| `sol-pi-evidence-preserving-reducer` | **Evidence-Preserving Reducer（保真归约）** | 关闭 | 将冗长诊断输出精简为受归档原文逐行校验的紧凑 JSON 摘要。 |
| `sol-pi-online-context-compact` | **Online Context Compact（在线上下文压缩）** | 关闭 | 在完成计划步骤（`update_plan`）且窗口保护（`windowProtection`）或经济收益（`economicAllowed`）任一条件满足时触发压缩。 |
| `sol-pi-v2-handoff` | **SoL-Pi v2 Hand-off（强弱模型交接）** | 关闭 | 由评估器驱动的强弱模型交接、回退决策与交接摘要（实验性计价压缩默认关闭）。 |
| `sol-pi-v2-bash-yield` | **SoL-Pi v2 Bash Yield（长命令让出）** | 关闭 | 将超时未结束的 `bash` 命令转入后台任务，并在后续工具结果中回传完成通知。 |

## 安装与版本兼容性

本包**未发布到 npm**（`npm view dsh-sol-pi` 返回 404），请从本地源码构建安装：

```sh
git clone <本仓库地址> dsh-sol-pi
cd dsh-sol-pi
pnpm install
pnpm build
dsh plugin --profile web add /绝对路径/dsh-sol-pi
dsh --profile web --dump-config
```

请用 `--dump-config` 确认裸宿主行 `sol-pi-bundle` 和六个 `sol-pi-*` 机制行已出现在配置中。

版本声明：当前 `package.json` 的 `engines.dsh` 仍为 `>=0.3.0-rc.2 <0.4.0`（未修改）。在 DSH 带 prerelease 的 semver 检查下，`0.4.0-rc.2` 可满足该声明，`0.4.1-alpha.x` 不满足；声明区间 `<0.4.0` 内的 `0.4.0-rc.x` 与区间外的 `0.4.1-alpha.x` 均**尚未作为支持目标完成验证**。DSH `0.4.1-alpha.x` 还存在已知阻断：`ctx.fs.writeText` 第三参数改为 `FsWriteOptions` 对象，与 Action Fusion 传入的位置参数 `expected?: FsWriteIntent` 不兼容。

`pnpm build` 编译 Host 端代码并从 `src/client/index.js` 生成浏览器包 `lib/client.js`。`cordis.patch.yml` 插入 7 行 patch：1 个裸宿主行 `sol-pi-bundle`（不启用机制）加 6 个带显式 `disabled` 值的机制行（前两个 `false`，其余四个 `true`）。

## 配置方式（Web Plugins 页面）

- **行 `disabled` 是唯一激活开关**：在 `dsh` Web 的 **插件（Plugins）** 页面展开 **SoL-Pi 效率套件**，切换行开关或调整行参数。挂载的行总是激活对应机制，没有 `config.enabled` 字段。
- **默认行为**：Action Fusion 与 Observation Pack 默认开启（`disabled: false`）；其余四行默认关闭（`disabled: true`）。
- **无 `sol-pi.json` 自动迁移**：不会自动迁移任何 `sol-pi.json`（包括 `<DSH_HOME>/agent/sol-pi.json`、`<DSH_HOME>/sol-pi.json`、`~/.pi/agent/sol-pi.json`）。旧文件仅保留给读取校验、迁移参考与已弃用的编程接口 `registerConfiguredFeatures`；迁移只能手动在 Web UI 或 profile `cordis.patch.yml` 中切换行 `disabled` 并复制参数值。
- **Web 配置与元数据**：浏览器端注册 `plugins.bundle.config`（键 `dsh-sol-pi`）与 `plugins.row.config`（键 `dsh-sol-pi#<rowId>`），通过 `ctx.configForms` / `ConfigPageForm` 将参数持久化到补丁文件；包同时提供 `icon`、各行图标、`en/zh` locale 元数据与 README 详情文档（`package.json` `files` 也包含 `docs`）。

### 主要行配置（均为 volatile 字段）

- `sol-pi-v2-handoff`：`handoffModel`、`judgeModel`、`summaryModel`（`''` 表示回退到 `SOLPI_*_MODEL` 环境变量或实测/最廉配对），以及 `pricedCompaction`（布尔值，默认 `false`）。
- `sol-pi-v2-bash-yield`：`yieldMs`（`0` 表示按模型默认）、`gpu`（默认 `false`）、`maxJobs`（默认 `64`）。
- `sol-pi-online-context-compact`：`cacheWriteReadRatio`（默认 `12.5`）、`keepRecentTokens`（默认 `20000`）。

## 机制说明

### Action Fusion / Observation Pack / EPR / OCC

- **Action Fusion**：在每个 Agent 作用域注册带 `then_run` 的 `edit`/`write` 影子工具，文件写入与后续命令在单文件串行队列中执行。
- **Observation Pack**：注册 `obs_recall` 与持久化投影 `sol-pi/observation-pack`，按阈值与完整发送次数归档替换。
- **Evidence-Preserving Reducer**：仅通过 `tools/post-execute` waterfall 处理诊断输出，验证回执引用后替换内容；非零退出码/`[exit code: N]` 等失败状态会被正确识别。
- **Online Context Compact**：调用方 `decideCompaction` 的触发条件是 `compressible && (windowProtection || economicAllowed)`，即窗口保护或经济收益任一满足即可（另需可压缩边界与冷却判断）。

### SoL-Pi v2 Hand-off（`dsh-sol-pi/v2-handoff`）

按 10 次调用节奏由评估器决策强弱模型交接与回退，动态注入弱模型提示词、生成持久化交接摘要并统计净节省成本。辅助 `ctx.llm.stream` 调用带明确的 `purpose`（`sol-pi-judge` / `sol-pi-summary` / `sol-pi-note`），并按 block index 正确合并 `text-delta` 与 `block-end` 完整文本。

- **模型解析前提**：`handoffModel`、`judgeModel` 支持 `provider/model-id`（环境变量 `SOLPI_HANDOFF_MODEL`、`SOLPI_JUDGE_MODEL` 为后备）。内置价格与实测配对只覆盖 `gpt-6.1-sol`/`gpt-6.2-sol` → `gpt-6-luna` 与 `claude-opus-5-5` → `claude-haiku-5-5`；**DeepSeek 等默认模型没有内置价格或配对元数据，也不会自动采用目录价格，必须显式配置 `handoffModel` 与 `judgeModel`**（需要压缩摘要时再配 `summaryModel`）。
- **`summaryModel` 只管压缩摘要**：回交笔记（hand-back note）始终由记录的廉价弱模型撰写，与上游一致。
- **与 bash-yield 联动的前提**：只有同时启用并挂载 `sol-pi-v2-bash-yield` 行时，hand-off 才会把 bash 后台任务接管视为可用；**只开 hand-off 而 bash-yield 行未启用（或未挂载到该 agent）时，bash 后台任务接管视为 `disabled`**。
- **计价压缩开关 `pricedCompaction`**：默认 `false`，关闭时不执行插件自有的 priced cut。显式设为 `true` 后才会在非 OpenAI API 的 `agent/pre-step` 中尝试摘要压缩；该提交由 4 次非原子 `compaction/*` 事件 append 组成、未处理 `context_edit`，中途失败可能留下未闭合的压缩锁，因此仅作实验开关提供。

### SoL-Pi v2 Bash Yield（`dsh-sol-pi/v2-bash-yield`）

影子 `bash` 封装器：当命令运行超过前台等待阈值（`yieldMs`，或按模型默认：非 Claude 5 分钟、Claude 2 分钟、GPU Claude 10 分钟）时自动转入后台持久化任务，并在后续非嵌套工具结果中附带一次完成通知。

- **插件自有后台任务控制器，不注册宿主 `ctx.jobs`**：前台命令不会注册假 job；后台/提升/`run_in_background` 任务统一由插件自己的 `BackgroundJobsController` 管理（带插件自己的 job 编号、取消、清理与通知）。外部宿主 `ctx.jobs` 注册路径已禁用（不再产生 `JOB_CONTROLLER_UNAVAILABLE` 异常或 `done`/`status` 契约违规的假任务）；因此宿主 `job_list`/`job_kill` 看不到也无法停止这些任务。
- **批预留释放在 `step/end`**：每次本 session 的 `step/end` 事件调用一次 `endBatch()` 释放预留（上游 Pi `turn_end` 对应 DSH `step/end`，而非仅在整轮结束触发的 `agent/turn-stopping`）；不同 agent/session 互不影响，销毁时移除监听。
- **当前模型描述**：job 上下文读取 `agent.model.current()` 并转换为 `{ provider, id, model, api }`，使 `bash-yield-end` 的 stint 归属与交接模型匹配。

## 已知限制（不宣称完整 parity）

- **DSH 0.4.x 兼容与 `fs.writeText`**：声明区间仍为 `>=0.3.0-rc.2 <0.4.0`；`0.4.0-rc.x` / `0.4.1-alpha.x` 未验证为支持目标，DSH 0.4.1 的 `fs.writeText` `FsWriteOptions` 签名变更会阻断 Action Fusion 写入。
- **hand-off 切换晚一步**：`agent/pre-step` 收到的是进入瀑布前已捕获的本步模型选择，因此在某步中发起的切换要到后续步骤才生效。
- **`handBackView` 返回消息未投递**：DSH 没有 Pi 的 `context` 克隆钩子；插件只应用持久化的笔记表面替换与普通工具结果通知。虽然调用 `handBackView(..., false)` 避免了“先 `jobs.handOver` 标记交接再丢弃返回消息”的副作用，但 `handBackView` 返回的投影消息数组本身仍未应用到模型请求上下文，跨模型投影携带 job 交付消息的路径尚未实现。
- **自定义 `KNOWN_SESSION_EVENT_TYPES` 跨进程持久化风险**：`sol-pi/v2`、`sol-pi/v2-retry`、`sol-pi/v2-bash-yield`（以及 Observation Pack 的事件类型）在 `apply` 时加入进程内静态集合且卸载时不移除。未加载本插件的离线/独立进程无法校验恢复包含这些事件的会话日志。
- **实验性计价压缩非原子**：如上所述，`pricedCompaction: true` 不做事务性提交，失败时可能残留未闭合 `compaction/start`；请保持默认 `false`。

## 相关文档与开发校验

- Bundle 补丁清单：[`cordis.patch.yml`](cordis.patch.yml)
- 架构与设计说明：[`docs/DESIGN.md`](docs/DESIGN.md)
- SoL-Pi v2 迁移与对齐矩阵：[`docs/MIGRATION.md`](docs/MIGRATION.md)
- 英文 README：[`README.md`](README.md)

```sh
pnpm typecheck
pnpm test
pnpm build
```
