# Cortex Memory

## 一句话定位

**本地优先的六层记忆引擎：一个 SQLite 文件装下工作记忆、情景、语义事实、程序技能、反思摘要与召唤卡。Node ≥ 24，零运行时依赖，零原生模块。**

Cortex 是给 DeepSeek Harness 用的长期记忆插件。它不做「把聊天记录塞进向量库」这一件事：事实带有效时间，可以被后来的事实取代，也可以按时点回查当时为真/当时被相信的版本；记忆按 DSR/FSRS 衰减，被抑制的竞争项在检索时让路；自我状态（身份、驱力、情绪、关系）与记忆分开存、分开注入；守护层负责自检、备份、审计和受控进化。

## English summary

Cortex is a local-first, six-layer memory engine for agents. Everything lives in a single SQLite file created through Node's built-in `node:sqlite` — there is no native module, no node-gyp build step, and no npm runtime dependency. Memory is split into working memory, episodic traces, timestamped semantic facts, procedural skills, reflective summaries and trigger-based summon cards. Semantic facts carry validity intervals and can be queried in four modes: strict, historical, belief and associative. Decay follows a DSR/FSRS schedule with archival and revival, and retrieval suppression lets a competing memory yield instead of being injected. A self-state layer stores identity, drives, mood and relationships separately from user memory. Retrieval is hybrid: full-text, optional vectors and time/importance signals, with weak candidates filtered before injection. A guardian layer provides self-checks, backup/validate/restore, an audit ledger and canary-based controlled evolution. Requires Node 24+ and DeepSeek Harness 0.2.1-rc.2 or newer (below 0.5.0).

## 版本与兼容

```text
版本：0.5.4
Node：>= 24（引擎直接用 node:sqlite，低于 24 会起不来）
DSH：>= 0.2.1-rc.2 < 0.5.0
运行时依赖：0（package.json 里没有 dependencies / devDependencies）
原生模块：无（没有 node-gyp / prebuild / binding.gyp）
工具面：31 个 cortex_* 工具
```

## 一、它和别的记忆插件有什么不同

| 维度 | Cortex（本仓库） | mnemon | prime-memory | hindsight |
|---|---|---|---|---|
| 分层深度 | 6 种形态：工作 / 情景 / 语义 / 程序 / 反思 / 召唤卡 | 四图知识存储（temporal、entity、semantic、causal 边；README 自述） | 4 层：L0 捕获 → L1 原子记忆 → L2 场景整合 → L3 画像蒸馏（npm 页 + README） | 按记忆类型分：world facts / experiences / observations / mental models（README） |
| 时序事实 | facts 带有效区间，`cortex_as_of` 四模式（strict / historical / belief / associative） | 图含 temporal 边（README 自述）；是否有按时点回查的查询接口——未核实 | 未核实 | retain 时抽取 temporal data 与 time series（README 自述）；查询侧是否有 as-of——未核实 |
| 遗忘机制 | DSR/FSRS 评分 + 衰减 + 归档唤醒 + 检索抑制 | 重要性衰减 + 自动去重（README 自述） | SQLite 明细保留期，默认 365 天（README） | 未核实（README 未见遗忘曲线） |
| 自我状态 | 身份 / 驱力 / 情绪 / 关系 / 意图，与用户记忆分开的 scope | 未见；`mnemon agency` 是 agent 运行时（Preview），不是自我状态 | L3 画像蒸馏，是角色画像，不是自我状态 | mental models 与 disposition-aware reflect（README 自述） |
| 工程记忆 | 程序技能 + playbook，可选与 powang 联动导入（`cortex_import_powang`） | 未核实 | 未核实 | 未核实 |
| 依赖成本 | 0 个 npm 运行时依赖，SQLite 走 `node:sqlite`，Node ≥ 24，无原生模块 | npm 包分发原生 Go 二进制，Node ≥ 22，零 API key（npm 页 + README） | 5 个运行时依赖，含 `@node-rs/jieba` 原生绑定与 `sqlite-vec`，Node ≥ 22.16（npm 页） | 需 Python 服务 + PostgreSQL（Docker，或嵌入式 pg0）（README） |
| 评测 | 受控探针 12 条 + LoCoMo / LongMemEval 检索适配器（非官方分数） | README 未见公开基准数字——未核实 | 自建 DSH-MemBench，README 自述 420 题准确率 95.2% | 官方自述 LongMemEval 达到 SOTA，第三方独立复现未核实 |

<sub>对比事实取自各家公开 README / npm 页（2026-12-10），可能随版本变化；「未核实」= 该来源没有可引用的说法，不是断言对方没有。</sub>

## 二、能力矩阵

每条都对应仓库里的实现；找不到实现的说法不上表。

| 能力 | 具体做什么 | 代码位置 | 工具 |
|---|---|---|---|
| 工作记忆 | 当前会话的短期条目，按 `self` / `life` / `work` 三道分开算预算注入 | `src/self/working.js`、`src/prompt/assemble.js` | `cortex_working` |
| 情景记忆 | 会话痕迹按时间线留档，可检索可回看 | `src/store/repositories/traces.js` | `cortex_write`、`cortex_timeline` |
| 语义事实 | 实体 + 谓词 + 客体，带 `valid_from` / `valid_to`；`as_of` 四模式：`strict` 只给当前为真、`historical` 给某时点为真、`belief` 给系统当时记录了什么、`associative` 给所有版本不过滤 | `src/store/repositories/facts.js`、`src/service/cortex.js` | `cortex_as_of` |
| 程序技能 | 从重复经验里归纳技能，候选人状态，需要时再转正 | `src/engines/skills.js`、`src/store/repositories/skills.js` | `cortex_skill`、`cortex_induct` 相关链路 |
| 反思摘要 | 摘要、反思条目、日记与每日摘要 | `src/engines/reflect.js`、`src/engines/digest.js` | `cortex_reflect`、`cortex_digest` |
| 召唤卡 | L2 卡片 + L3 专题，按触发词浮回提示词，可人工修订 | `src/store/repositories/summon.js`、`src/engines/summon-rank.js` | `cortex_window`、`cortex_retag` |
| DSR 遗忘 + 检索抑制 | 复习/遗忘/归档/唤醒；相似竞争项可以压制另一条记忆的分数，被压制项在健康检查里可见、可清 | `src/memory/dsr.js`、`src/engines/inhibition.js`、`src/engines/retention.js` | `cortex_forget`、`cortex_inhibition`、`cortex_health` |
| 巩固与睡眠 | 去重、合并、冲突让位；睡眠时跑巩固，默认不开 LLM，开了失败也只是跳过 | `src/engines/consolidate.js`、`src/engines/life.js` | `cortex_consolidate`、`cortex_life` |
| 自我状态 | 身份、驱力、情绪（valence/arousal/energy）、关系（信任/在意）、主动意图与校准 | `src/self/state.js`、`src/self/identity.js`、`src/self/emotion.js`、`src/self/relationship.js`、`src/self/initiative.js` | `cortex_self`、`cortex_identity`、`cortex_emotion`、`cortex_intention` |
| 守护·审计·备份·受控进化 | 自检、完整性、FTS 对齐、备份校验与恢复、审计账本；进化候选走 canary，出错可回滚 | `src/guardian/guardian.js`、`src/guardian/scanner.js`、`src/store/repositories/audit.js`、`src/self/evolution.js` | `cortex_guard`、`cortex_audit`、`cortex_evolve` |

## 三、安装与配置

### 装法

先关掉 DSH，装完再启动：

```bash
# 从 npm 装（包名 dsh-cortex-memory）
dsh plugin --profile desktop add dsh-cortex-memory@0.5.4

# 或者从本地 tgz 装（绝对路径）
npm pack
dsh plugin --profile desktop add /绝对路径/dsh-cortex-memory-0.5.4.tgz
```

装完重启 DSH，模型工具列表里应该出现 `cortex_*`。图片/音频抽取是可选的另一个包 `dsh-cortex-extractors`，只做文字记忆可以不装。

### Windows 一键包（不会命令行也能装）

`packaging/` 里有现成的安装器：解压 → 右键 `install.ps1` →「使用 PowerShell 运行」→ 重启 DSH；卸载用 `uninstall.ps1`，构建脚本是 `build-oneclick.mjs`，细节见 `packaging/README.md`。


### 数据目录

```text
默认：<DSH_HOME>/cortex-memory            （desktop profile，通常是 ~/.dsh/cortex-memory）
其他 profile：<DSH_HOME>/cortex-memory/profiles/<profile>
数据库文件：cortex.sqlite（外加 backups/ 与 vector/）
```

显式配置 `dataRoot` / `dbFile` / 环境变量 `CORTEX_HOME` 优先级更高。不同 profile 默认不共享同一个库，避免干净 profile 读到桌面端的数据。

### 注入预算：promptBudget 与三道

`promptBudget` 是常驻提示词的总预算（默认 2400 tokens），内部再分给身份、自我、工作记忆、目标、技能、关系、意图、playbook 等。工作记忆这一块按三道走，各道单独限流：

| 道 | 默认预算 | 放什么 | 什么时候生效 |
|---|---|---|---|
| `self` | 400 | 身份、情绪、关系、召唤卡相关 | 一直生效 |
| `life` | 250 | 生活日常、琐事 | 一直生效 |
| `work` | 800 | 工程与任务上下文 | **只在工程模式（`cortex_design` 打开 / `selfDesign.mode`）生效** |

普通模式下 `work` 道不占位，把预算留给 `self` 和 `life`。这三道可以在配置里分别调（`workingBudgetSelf` / `workingBudgetLife` / `workingBudgetWork`）。

最小配置示例：

```yaml
- id: cortex
  name: dsh-cortex-memory
  config:
    dataRoot: '/path/to/cortex-memory'
    scope: 'global'
    promptBudget: 2400
    features:
      llm: false          # 默认关；开了才做 LLM 巩固与事实抽取
```

## 四、数据与隐私

```text
存储：本地 SQLite 单文件（cortex.sqlite），路径见上
联网：默认不联网。远程 LLM / embedding / rerank 都要显式开启并配置才发请求
模型：不打包模型，不自动下载模型
密钥：偏好放 model-config.json（尽力设置 0600），不写进 cortex.sqlite
卸载：dsh plugin remove 不会自动删数据目录，需要自己决定留还是删
```

可备份、可导出、可校验（都是 `cortex_guard` 的 action）：

```text
cortex_guard { "action": "backup",   "file": "<dataRoot>/backups/manual.sqlite" }
cortex_guard { "action": "validate", "file": "<dataRoot>/backups/manual.sqlite" }
cortex_guard { "action": "export",   "dir":  "<dataRoot>/cortex-mirror" }   # Markdown 镜像，给人看
cortex_guard { "action": "restore",  "file": "...", "target": "..." }        # 恢复到离线目标，不覆盖在线库
cortex_guard { "action": "check" }                                           # 自检
```

`restore` 只往离线目标写，不会直接覆盖正在用的库；路径默认限制在 dataRoot 内。删除是级联的，归档（`cortex_forget` archive）留着可恢复，真删就不留正文。

## 五、基准（诚实版）

先说清楚：**下面这些是受控探针和检索适配器，不是官方端到端分数。**

```text
受控探针：12 条中文记忆 / 12 条查询，边界清晰、可复现
脚本：node bench/semantic-cn.js
输出：bench/results/semantic-cn.json
```

`bench/README.md` 对这批数字的定性标签是 **synthetic-controlled**（合成受控集），并明确写了它「不是 LoCoMo、LongMemEval、MemoryAgentBench，也不是官方分数」。这里照抄，不升级成「通过」。

LoCoMo / LongMemEval 在这个仓库里只有**检索适配器**（`bench/locomo.js`、`bench/longmemeval.js`），评的是召回侧，不能拿它的结果去声称端到端问答成绩。OCR / ASR 的微基准归 `dsh-cortex-extractors`，本仓库不出数字。

## 六、局限（诚实栏）

- **没有 token 成本看板。** 看得出注入预算，看不出「这个月记忆花了多少钱」。
- **没有 Provider 生态。** embedding / rerank / LLM 是有限几个适配点，不是插件市场。
- **没有第三方独立复现的基准。** 现有数字都是本仓库自测的受控集；LoCoMo / LongMemEval 只有检索适配器。
- 技能沉淀链路存在，但真实闭环样本还少；这一点在 CHANGELOG 与 `bench/` 里都能对上。
- 已知测试漂移：`npm test` 当前 695 项、690 通过、5 失败。失败集中在 `tools-contract` / `acceptance`：用例仍按 26 个工具断言（实际 31 个，新增了 `cortex_identity`、`cortex_import_powang` 等），另有一处 `cortex_working` 注入格式断言没跟上 lane 标记。这是测试没跟上实现，不是引擎回归；本轮只改文档，未动代码。
- Windows 上验证过的是 Node 24+ / DSH 0.2.2-rc.3；Node 20/22 不支持。

## 七、许可证

MIT。全文见 [LICENSE](./LICENSE)。
