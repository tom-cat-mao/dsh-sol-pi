# dsh-sol-pi

**SoL-Pi 效率套件**（DeepSeek Harness `dsh` 扩展包），将 [SoL-Pi](https://github.com/NVlabs/SoL-Pi) 的四项 v1 效率机制与两项可选 v2 机制移植为六个独立、可单独开关的 Cordis 插件行。

目标 `dsh` 版本：`0.3.0-rc.2`。

## 机制一览与默认状态

| 插件行 | 机制 | 默认状态 | 说明 |
| --- | --- | --- | --- |
| `sol-pi-action-fusion` | **Action Fusion（动作融合）** | **开启** | 为 `edit` 与 `write` 工具增加可选的 `then_run` 后续校验命令。 |
| `sol-pi-observation-pack` | **Observation Pack（观测归档）** | **开启** | 将大型纯文本工具输出在完整发送 2 次后归档为稳定句柄，可通过 `obs_recall` 分页取回原文。 |
| `sol-pi-evidence-preserving-reducer` | **Evidence-Preserving Reducer（保真归约）** | 关闭 | 将冗长诊断输出精简为受归档原文逐行校验的紧凑 JSON 摘要。 |
| `sol-pi-online-context-compact` | **Online Context Compact（在线上下文压缩）** | 关闭 | 在完成计划步骤（`update_plan`）且上下文压力与缓存收益满足条件时触发压缩。 |
| `sol-pi-v2-handoff` | **SoL-Pi v2 Hand-off（强弱模型交接）** | 关闭 | 由评估器驱动的强弱模型交接、回退决策、交接摘要与计费感知压缩。 |
| `sol-pi-v2-bash-yield` | **SoL-Pi v2 Bash Yield（长命令让出）** | 关闭 | 将超时未结束的 `bash` 命令转入后台任务，并在后续工具结果中回传完成通知。 |

## 安装

从 npm 或本地源码目录安装到 `dsh` 配置中：

```sh
dsh plugin --profile web add dsh-sol-pi
```

从本地源码安装：

```sh
pnpm install
pnpm build
dsh plugin --profile web add /path/to/dsh-sol-pi
```

## 配置方式（Web Plugins 页面）

`cordis.patch.yml` 在 `dsh-sol-pi` 下注册了六个独立插件行：

- **以插件行开关为准**：在 `dsh` Web 的 **插件（Plugins）** 页面展开 **SoL-Pi 效率套件**，即可逐项开启/关闭各机制，或直接在对应行的配置面板中调整参数。
- **默认行为**：**Action Fusion** 与 **Observation Pack** 默认开启；**Evidence-Preserving Reducer**、**Online Context Compact**、**SoL-Pi v2 Hand-off** 与 **SoL-Pi v2 Bash Yield** 默认关闭，按需开启。
- **旧版 `sol-pi.json` 迁移**：历史 `sol-pi.json`（`<DSH_HOME>/agent/sol-pi.json`、`<DSH_HOME>/sol-pi.json` 或 `~/.pi/agent/sol-pi.json`）仅用于一次性迁移，后续开关与参数统一由 Web 插件页面中的各行配置托管。
- **Web 配置页与显示元数据**：包的浏览器端（`src/client/index.js`，构建为 `lib/client.js`）挂载在裸宿主行 `dsh-sol-pi` 上，注册 `plugins.bundle.config`（键 `dsh-sol-pi`）与 `plugins.row.config`（键 `dsh-sol-pi#<rowId>`）配置页，通过 `ctx.configForms` / `ConfigPageForm` 将参数持久化到配置补丁。包同时通过 `exports`/`files` 提供 `icon`、各行 SVG 图标、包与各行的 `en/zh` locale 元数据以及 `README.md`/`README.zh.md` 详情文档。

## 机制说明

### Action Fusion（`dsh-sol-pi/action-fusion`）

在每个 Agent 作用域内提供带 `then_run: { command, timeout? }`（`timeout` 单位为秒）的 `write` 与 `edit` 工具。文件写入与后续命令在单文件串行队列中执行，并在执行命令前重新校验文件哈希，在结果末尾附加 `[then_run:succeeded]`、`[then_run:failed]` 或 `[then_run:skipped]`。

### Observation Pack（`dsh-sol-pi/observation-pack`）

注册 `obs_recall` 工具与持久化会话投影 `sol-pi/observation-pack`。超过 `thresholdBytes`（默认 `10240`）的纯文本工具结果会归档至 `$DSH_HOME/sol-pi/<sessionId>/observation-pack/`，在完整发送 `fullSends`（默认 `2`）次后替换为确定性的 `obs_...` 占位句柄。

> 提示：若 Web 预设启用了 `dsh-compaction-tool-result-pruner`，其会提前裁剪大型工具结果；如需完整延迟替换体验，可提高其阈值或使用不含该剪枝器的预设。

### Evidence-Preserving Reducer（`dsh-sol-pi/evidence-preserving-reducer`）

监听 `tools/post-execute`，针对长诊断型 `bash` 或融合 `then_run` 输出（`minBytes` 默认 `4096`，自动过滤疑似敏感信息）调用 `ctx.llm.stream` 生成紧凑回执；仅当结构、哈希与所有引用行均与归档原文一致时才替换输出。

### Online Context Compact（`dsh-sol-pi/online-context-compact`）

注册 `update_plan` 工具，在计划步骤完成边界结合上下文窗口压力与缓存读写比（`cacheWriteReadRatio`，默认 `12.5`）评估压缩收益，仅在经济性成立时触发压缩。

### SoL-Pi v2 Hand-off（`dsh-sol-pi/v2-handoff`）

按 10 次调用节奏由评估器决策强模型→弱模型交接，动态注入弱模型提示词、生成持久化的交接摘要并统计净节省成本。支持通过 `SOLPI_HANDOFF_MODEL`、`SOLPI_JUDGE_MODEL` 与 `SOLPI_SUMMARY_MODEL`（`provider/model-id`）显式覆盖模型。

### SoL-Pi v2 Bash Yield（`dsh-sol-pi/v2-bash-yield`）

影子 `bash` 封装器：当命令运行超过前台等待阈值（`yieldMs`，或按模型默认：非 Claude 5 分钟、Claude 2 分钟、GPU Claude 10 分钟）时自动转入后台持久化任务，并在后续工具结果中附带完成通知。

## 相关文档与路径

- Bundle 补丁清单：[`cordis.patch.yml`](cordis.patch.yml)
- 架构与设计说明：[`docs/DESIGN.md`](docs/DESIGN.md)
- SoL-Pi v2 迁移与对齐矩阵：[`docs/MIGRATION.md`](docs/MIGRATION.md)

## 开发与校验

```sh
pnpm typecheck
pnpm test
pnpm build
```
