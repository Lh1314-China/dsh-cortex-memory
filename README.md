# Cortex Memory · dsh-cortex-memory

本地优先的分层记忆引擎，给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的模型一套能自己维护的记忆：情景 / 语义 / 程序记忆分层，时序事实、遗忘曲线、混合召回、自我状态、反思与受控进化，全部落在一个 SQLite 文件里。

不联网、不上传，记忆归你。

## 它能做什么

- **分层记忆**：L1 工作记忆（每轮注入的焦点与置顶）、L2 情景痕迹、L3 语义事实与反思摘要，按预算裁剪后再拼进提示词。
- **写入与召回**：`cortex_write` 写一条痕迹（可带事实三元组），`cortex_search` 混合召回（FTS + 共现 + 可选向量），`cortex_get` / `cortex_timeline` 看原始现场与时序邻居。
- **时序事实**：同一主体同一谓词的多次取值按时间版本化，`cortex_as_of` 能回答「当时是什么」「当时我以为是什么」。
- **遗忘与稳定**：DSR 模型（难度 / 稳定度 / 可提取性），长期不用的痕迹会降权、可归档，但不会静默删除。
- **自我状态**：驱力、情绪、阶段、关系、待处理意图；`cortex_self` 一眼看全，`cortex_window` 看「这轮实际注入了什么、被裁掉了什么」。
- **反思与巩固**：`cortex_reflect` 把一段窗口压成一条可追溯的反思；`cortex_consolidate` 合并重复；`cortex_compress` 归档已被摘要覆盖的旧痕迹。
- **治理与体检**：事件链、SQLite 完整性、FTS 对齐、重复、矛盾事实、僵尸痕迹——`cortex_health` 一次报全，`cortex_audit` 只读审计。
- **受控进化**：`cortex_evolve` 只提案，不自动应用；要 `approve` 才生效，可回滚。
- **身份版本**：`cortex_identity` 把「我是谁」做成版本化叙事，改内容必须走 propose 并写理由。

### 工具

| 类别 | 工具 |
| --- | --- |
| 写与读 | `cortex_write`、`cortex_search`、`cortex_get`、`cortex_timeline`、`cortex_as_of` |
| 工作记忆 | `cortex_working` |
| 事实与目标 | `cortex_goal`、`cortex_playbook`、`cortex_intention` |
| 自我与身份 | `cortex_self`、`cortex_window`、`cortex_identity`、`cortex_emotion` |
| 反思与巩固 | `cortex_reflect`、`cortex_consolidate`、`cortex_compress`、`cortex_digest`、`cortex_life` |
| 治理与体检 | `cortex_health`、`cortex_audit`、`cortex_guard`、`cortex_forget`、`cortex_feedback`、`cortex_inhibition` |
| 自主与进化 | `cortex_tick`、`cortex_evolve`、`cortex_design`、`cortex_retag` |

## 装之前要知道

- **Node.js >= 24**：存储用 `node:sqlite`（内置 SQLite，22 上要带实验标志，DSH 拉起时不会带），没有原生依赖，也不需要编译。
- 装完**重启 DSH**，28 个 `cortex_*` 工具才会出现。
- 数据默认落在 `<DSH_HOME>/cortex-memory/`，一个 SQLite 文件；想换位置用配置里的 `dataRoot` / `dbFile`。
- 写入有配额与压缩策略：默认不会无限增长，但长期使用建议定期 `cortex_health` 看一眼。
- 反思有一道硬闸：**手动反思需要外部证据**（被纠正 / 任务失败 / 明确反对），没有证据会返回 `no-external-evidence`；定时巩固（auto/backfill）不受此限。这是故意的，不是 bug。
- `cortex_evolve` 不会自己改配置，必须 `approve`；改完可 `rollback`。
- 不联网。只有你显式接 LLM 适配器（`dsh-cortex-extractors`）时，抽取才会调用你配置的模型。

## 和谁一起用

| 插件 | 为什么 |
| --- | --- |
| `dsh-cortex-extractors` | 可选，需单独安装（不在本包内）。装了它，写入的痕迹会被自动抽取成事实三元组，`cortex_as_of` 才有东西可查。不装也能用，只是事实要手动写。 |
| `dsh-shiori-bridge` | 桥负责跨会话调度，Cortex 负责记住「上次那个会话聊到哪」；两者不重叠。 |
| `dsh-powang`（破妄） | 左脑管工程经验卡片，Cortex 管长期记忆；可以并存，互不依赖。 |
| `dsh-whale-eyes` / `dsh-whale-sight` | 感知插件读到的现场（在哪个应用、看到了什么）可以经 `cortex_write` 留成情景记忆。 |

## 需要额外装的软件

不需要。`node:sqlite` 是 Node 24+ 内置模块；插件没有原生扩展、不下载模型、不要密钥。

## 安装

### 一键包（Windows，推荐给不熟悉命令行的人）

1. 解压本压缩包；
2. 双击 `install.cmd`；
3. 想先看它要做什么，就在 PowerShell 里跑 `.\install.ps1 -DryRun`（不会改任何东西）。

脚本会自动找 `dsh` 命令、校验 SHA256、备份 profile 的 `package.json`，再装进 `desktop` profile。装完**重启 DSH**。

### npm

```powershell
dsh plugin --profile desktop add dsh-cortex-memory@0.4.160
```

## 卸载

```powershell
dsh plugin --profile desktop remove dsh-cortex-memory
```

卸载插件不会删除记忆库；想清空请在卸载前先备份 `cortex.sqlite` 再手动删除。

## 许可

MIT © 2026 Lh1314-China。问题请走 [Issues](https://github.com/Lh1314-China/dsh-cortex-memory/issues)。
