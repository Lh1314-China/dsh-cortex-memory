# Cortex Memory

本地优先的分层记忆引擎，给 DeepSeek Harness 一套能长期维护的记忆、自我状态和治理面。

它不是把聊天记录堆起来，也不是只做关键词检索。Cortex 把记忆拆成工作记忆、情景痕迹、语义事实、程序技能、反思摘要与召唤卡，再配合时序事实、DSR 遗忘、混合召回、身份/情绪/关系和守护审计，让 agent 在新会话里还能把自己拼回来。

## English abstract

Cortex is a local-first, six-layer memory engine for DeepSeek Harness. Everything lives in one SQLite file through Node's built-in `node:sqlite` — no native module, no build step, no runtime dependency. Memory is split into working memory, episodic traces, timestamped semantic facts, procedural skills, reflective summaries and summon cards. Facts carry validity intervals and support four as-of modes: strict, historical, belief and associative. Decay follows a DSR/FSRS schedule with archival and revival, and retrieval suppression lets a competing memory yield instead of being injected. A self-state layer keeps identity, drives, mood and relationships apart from user memory. Retrieval is hybrid — full-text, optional vectors, time and importance — with weak candidates filtered before injection. A guardian layer provides self-checks, backup/validate/restore, an audit ledger and approval-gated evolution. Requires Node 24+ and DeepSeek Harness 0.2.1-rc.2 or newer (below 0.5.0).

## 当前版本

```text
主包：dsh-cortex-memory 0.5.11
可选提取器：dsh-cortex-extractors（单独安装）
DSH：>=0.2.1-rc.2 <0.5.0
Node：>=24
```

## 这个版本能做什么

| 能力 | 说明 |
|---|---|
| 分层记忆 | 工作记忆、L1 情景痕迹、语义事实、程序技能、反思摘要、召唤卡 |
| 时序事实 | 事实带有效时间，支持更新、失效、争议和 `cortex_as_of` 回看 |
| 遗忘曲线 | DSR/FSRS 风格复习、遗忘、归档与唤醒；不静默删除 |
| 混合召回 | FTS + 向量 + 图/时间/重要性融合；弱相关候选在注入前过滤 |
| 深排搜索 | `cortex_search(deep:true)` 最多 100 候选本地线性重排；默认关，约 390ms |
| 分层预算 | `cortex_search(tiered:true)` 按预算缩放 perm/hot/cold 三段 |
| 自我状态 | 身份、驱力、情绪、关系、主动意图与校准 |
| 反思与生活 | 摘要、日记、梦、睡眠整理、日摘要 |
| 程序技能 | 从重复事件聚类候选技能，手动 promote / record 使用结果 |
| 经验桥 | 单向导入工程经验卡片到 `engineering` scope |
| 守护与审计 | 健康检查、完整性、FTS 对齐、备份、事件链、只读审计 |
| 记忆钉住 | `cortex_protect` 钉住/解钉，合并、归档、淘汰都不动它 |
| 受控进化 | 只提案，不自动应用；要 approve 才生效，可回滚 |
| 原话引用 | `cortex_write(quote)` 原话与摘要分开存，召回时以「」原样显示 |
| 成本看板 | `cortex_cost` 工具 + 成本页，只统计本插件自己发出的 LLM 调用 |
| 本地优先 | SQLite 单文件；核心引擎无外部模型依赖 |

## 与同类记忆插件的对比

只写各家**公开 README / npm 页**能核到的说法；查不到的一律写「未核实」，不代推、不贬低。

| 维度 | Cortex（本仓库） | mnemon | prime-memory | hindsight |
|---|---|---|---|---|
| 分层深度 | 6 种形态：工作 / 情景 / 语义 / 程序 / 反思 / 召唤卡 | 四图知识存储（temporal、entity、semantic、causal；README 自述） | 4 层：L0 捕获 → L1 原子记忆 → L2 场景整合 → L3 画像蒸馏（npm 页 + README） | 按记忆类型分：world facts / experiences / observations / mental models（README） |
| 时序事实 | facts 带有效区间，`cortex_as_of` 四模式（strict / historical / belief / associative） | 图含 temporal 边（README 自述）；是否有按时点回查的查询接口——未核实 | 未核实 | retain 时抽取 temporal data 与 time series（README 自述）；查询侧是否有 as-of——未核实 |
| 遗忘机制 | DSR/FSRS 评分 + 衰减 + 归档唤醒 + 检索抑制 | 重要性衰减 + 自动去重（README 自述） | SQLite 明细保留期，默认 365 天（README） | 未核实（README 未见遗忘曲线） |
| 自我状态 | 身份 / 驱力 / 情绪 / 关系 / 意图，与用户记忆分开的 scope | 未见；`mnemon agency` 是 agent 运行时（Preview），不是自我状态 | L3 画像蒸馏，是角色画像，不是自我状态 | mental models 与 disposition-aware reflect（README 自述） |
| 工程记忆 | 程序技能 + `cortex_playbook`，可选 `cortex_import_powang` 导入工程经验卡 | 未核实 | 未核实 | 未核实 |
| 依赖成本 | **0 个 npm 运行时依赖**；SQLite 走 `node:sqlite`；Node ≥ 24；无原生模块 | 分发原生 Go 二进制，Node ≥ 22，零 API key（npm 页 + README） | 5 个运行时依赖，含 `@node-rs/jieba` 原生绑定与 `sqlite-vec`，Node ≥ 22.16（npm 页） | 需 Python 服务 + PostgreSQL（Docker 或嵌入式 pg0）（README） |
| 评测 | 受控探针 12 条 + LoCoMo / LongMemEval **检索适配器**（非官方端到端分数） | README 未见公开基准数字——未核实 | 自建 DSH-MemBench，README 自述 420 题准确率 95.2%（自述） | 官方自述 LongMemEval 达到 SOTA；第三方独立复现未核实 |

<sub>对比事实取自各家公开 README / npm 页（2026-12-10），可能随版本变化；「未核实」= 该来源没有可引用的说法，不是断言对方没有。</sub>

## 工具

共 31 个 `cortex_*` 工具：

| 类别 | 工具 |
|---|---|
| 写与读 | `cortex_write`、`cortex_search`、`cortex_get`、`cortex_timeline`、`cortex_as_of` |
| 工作记忆 | `cortex_working` |
| 事实/目标/准则/意图 | `cortex_goal`、`cortex_playbook`、`cortex_intention` |
| 自我与身份 | `cortex_self`、`cortex_window`、`cortex_identity`、`cortex_emotion` |
| 反思与巩固 | `cortex_reflect`、`cortex_consolidate`、`cortex_compress`、`cortex_digest`、`cortex_life` |
| 治理与审计 | `cortex_health`、`cortex_audit`、`cortex_guard`、`cortex_forget`、`cortex_feedback`、`cortex_inhibition`、`cortex_protect` |
| 自主与进化 | `cortex_tick`、`cortex_evolve`、`cortex_design`、`cortex_retag` |
| 技能与桥 | `cortex_skill`、`cortex_import_powang` |

## 安装

### npm

先关闭 DSH，再安装并重启：

```powershell
dsh plugin --profile desktop add dsh-cortex-memory@latest
```

可选提取器：

```powershell
dsh plugin --profile desktop add dsh-cortex-extractors@latest
```

### Windows 一键包

从 GitHub Releases 下载 `dsh-cortex-memory-*-oneclick.zip`，解压后：

1. 关闭 DSH；
2. 双击 `install.cmd`；
3. 装完重启 DSH。

安装器会自己找 DSH CLI、校验 SHA256、备份 profile，再装公开包（默认 profile 是 `desktop`）。

```powershell
.\install.ps1 -DryRun              # 只看将做什么，不改任何文件
.\install.ps1 -Profile desktop     # 指定 profile
.\install.ps1 -Upgrade             # 已装公开包时备份后覆盖
.\install.ps1 -SkipExtractor       # 不装提取器
.\install.ps1 -WithSuite           # 可选：一并装 agency + extractors + powang（从 npm 拉，默认不装）
```

## 外部依赖（可选）

**默认不需要任何外部软件。** Cortex 用内置哈希向量 + FTS + 图召回就能工作。

想要更好的本地语义召回，可以接 Ollama + `bge-m3`：

- 一键包**检测** Ollama / bge-m3，缺失时**只提示**，不会静默下载或安装（安装器从不动系统）。
- 显式安装：

```powershell
.\install-engines.ps1 -DryRun      # 只看现状与将要执行的命令
.\install-engines.ps1 -Install     # 拉 bge-m3（约 1.2GB；Ollama 需你先自己装）
```

OCR/ASR 是可选提取器的能力：Windows OCR 用系统；Tesseract/Whisper 需要本地引擎，安装器只做显式开关下载，不静默提权。

## 兼容性

- Node.js **>=24**：存储使用 `node:sqlite`，无原生扩展、无需编译。
- DSH **>=0.2.1-rc.2 <0.5.0**；桌面与 Web profile 均支持。
- 安装后重启 DSH，`cortex_*` 工具才会出现。
- 数据默认落在 `<DSH_HOME>/cortex-memory/`，一个 SQLite 文件；可用配置改 `dataRoot` / `dbFile`。

## 隐私与边界

- 不联网；只有显式接 LLM 适配器时，抽取才调用你配置的模型。
- 记忆库不上传；卸载插件不会删除记忆库。
- 作废来源的痕迹默认**降权保留**并标记 `retired`，不是静默删除；要归档用 `cortex_forget`。
- 反思有一道硬闸：手动反思需要外部证据（被纠正/任务失败/明确反对），没有证据会返回 `no-external-evidence`；定时巩固不受此限。
- `cortex_evolve` 不会自己改配置；必须 approve，改完可 rollback。

## 评测

一条命令，零模型调用，产出可复现 JSON：

```powershell
node bench/e2e.mjs                                     # 合成集 1000 条 / 每任务 60 查询
node bench/e2e.mjs --dataset=locomo --path=locomo10.json
node bench/e2e.mjs --dataset=longmemeval --path=longmemeval_s.json
```

结果写到 `bench/results/e2e-*.json`；CI 每次 push 都跑合成集并把 JSON 作为 artifact 上传。

指标是**检索层**的 recall@k / hit@k / MRR / nDCG 加 p50/p95，**不是**端到端问答分数。

参考值（v0.5.7，1000 条 / 每任务 60 查询，无向量引擎）：needle recall@10 **100%**、hit@10 100%、p50 7.8ms；theme hit@10 **100%**（recall@10 14%，因为一个主题平均 70 条相关、top-10 覆盖不完）；paraphrase **0%**——改写召回要靠 Ollama + bge-m3，没装就是 0，这个数是真的，不是回归。

## 局限

- **成本看板只统计本插件自己发出的调用。** `llm_cost` 记的是 cortex 的抽取/摘要/反思等调用，宿主其他插件的模型花费不在这里。0.5.5 起有台账 + `cortex_cost` 工具 + 成本页。
- **没有 Provider 生态。** embedding / rerank / LLM 是有限几个适配点，不是插件市场。
- **端到端问答分数：不做。** 这是产品决定，不是能力不足的自谦：LoCoMo / LongMemEval 考的是长对话事实问答，而 cortex 的强项在分层、时序、遗忘与自我状态。把预算花在跑分上，不如花在让它少丢记忆上。本仓库公开的只有**检索层**指标——零模型调用、可复现、任何人能自己跑一遍验证。
- 技能沉淀链路已经跑通，但真实闭环样本还少。

## 许可

MIT © 2026 Lh1314-China。问题请走 [Issues](https://github.com/Lh1314-China/dsh-cortex-memory/issues)。
