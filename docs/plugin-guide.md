# dsh-cortex-memory · 插件介绍

> 本地优先的分层记忆引擎，给 DeepSeek Harness 一套能长期维护的记忆、自我状态和治理面。
> 当前版本 **0.5.13**（npm latest 一致），MIT，作者 Lh1314-China。

它不是把聊天记录堆起来，也不是只做关键词检索。Cortex 把记忆拆成工作记忆、情景痕迹、语义事实、程序技能、反思摘要与召唤卡，再配合时序事实、DSR 遗忘、混合召回、身份/情绪/关系和守护审计，让 agent 在新会话里还能把自己拼回来。

---

## 1. 可移植性：路径与依赖

源码中不包含任何写死的绝对个人路径。

| 检查项 | 结果 | 证据 |
|---|---|---|
| 绝对个人路径（用户目录、盘符写死） | **0 处** | 全仓库 grep 仅命中 2 处**测试夹具**：`C:\Users\x\.dsh\profiles\desktop`（profile 探测单测）和 `C:\Users\me\secret.txt`（错误脱敏单测），都是假路径 |
| 默认数据目录 | **动态推导** | `process.env.DSH_HOME \|\| path.join(os.homedir(), '.dsh')` → 再拼 `cortex-memory`；`CORTEX_HOME` 可覆盖；配置项 `dataRoot` / `dbFile` 可改 |
| 跨平台 | 用 `node:path` + `node:os` | 不拼盘符，不依赖 `/` 或 `\` 字面量 |
| 数据库 | 单文件 SQLite，走 `node:sqlite` | **0 个 npm 运行时依赖**，无原生模块、无编译 |
| 硬编码的 profile 名 | 无 | 安装器 `-Profile` 可指定；默认 `desktop` |

换一个用户、换一个 `DSH_HOME`、换一台电脑：路径自己跟着走，不需要改代码。

---

## 2. 兼容性

- **Node.js ≥ 24**（用了 `node:sqlite`；Node 20/22 不支持）
- **DSH ≥ 0.2.1-rc.2，< 0.5.0**；桌面 profile 与 Web profile 都支持
- 实测基线（`docs/compatibility.md`）：Windows 11 / DSH 0.2.2-rc.3 / Node 26.13.0
- 一个 profile 只跑一个 host id 为 `cortex` 的插件
- 安装后**重启 DSH**，`cortex_*` 工具才会出现

**尚未验证**：干净电脑上逐个点面板控件；Node 20/22（不支持）；声明范围外的老 DSH。

---

## 3. 功能清单

| 能力 | 说明 |
|---|---|
| 分层记忆 | 工作记忆、L1 情景痕迹、语义事实、程序技能、反思摘要、召唤卡 |
| 时序事实 | 事实带有效时间，支持更新、失效、争议；`cortex_as_of` 四模式（strict / historical / belief / associative） |
| 遗忘曲线 | DSR/FSRS 风格复习、衰减、归档与唤醒；不静默删除 |
| 混合召回 | FTS + 向量 + 图/时间/重要性融合；弱相关候选在注入前过滤 |
| 深排搜索 | `cortex_search(deep:true)` 最多 100 候选本地线性重排，默认关，约 390ms |
| 分层预算 | `cortex_search(tiered:true)` 按预算缩放 perm/hot/cold 三段 |
| 自我状态 | 身份、驱力、情绪、关系、主动意图与校准 |
| 反思与生活 | 摘要、日记、梦、睡眠整理、日摘要 |
| 程序技能 | 重复事件聚类出候选技能；手动 promote / record 使用结果 |
| 经验桥 | 单向导入工程经验卡片到 `engineering` scope（`cortex_import_powang`） |
| 守护与审计 | 健康检查、完整性、FTS 对齐、备份/校验/恢复、事件链、只读审计 |
| 记忆钉住 | `cortex_protect` 钉住/解钉，合并、归档、淘汰都不动它 |
| 受控进化 | 只提案，要 approve 才生效，可 rollback |
| 成本看板 | 0.5.5 起记账：`cortex_cost` 工具 + 成本页（只记本插件自己发出的 LLM 调用） |

**31 个 `cortex_*` 工具**（按类别）：

- 写与读：`cortex_write`、`cortex_search`、`cortex_get`、`cortex_timeline`、`cortex_as_of`
- 工作记忆：`cortex_working`
- 事实/目标/准则/意图：`cortex_goal`、`cortex_playbook`、`cortex_intention`
- 自我与身份：`cortex_self`、`cortex_window`、`cortex_identity`、`cortex_emotion`
- 反思与巩固：`cortex_reflect`、`cortex_consolidate`、`cortex_compress`、`cortex_digest`、`cortex_life`
- 治理与审计：`cortex_health`、`cortex_audit`、`cortex_guard`、`cortex_forget`、`cortex_feedback`、`cortex_inhibition`、`cortex_protect`
- 自主与进化：`cortex_tick`、`cortex_evolve`、`cortex_design`、`cortex_retag`
- 技能与桥：`cortex_skill`、`cortex_import_powang`

---

## 4. 面板

侧栏「Cortex 记忆」入口，`client.js`（约 190 KB）内嵌全部 UI。主要页面：

| 页面 | 内容 |
|---|---|
| 记忆 | 浏览 / 搜索 / 过滤、记忆详情、前后相邻记忆、召回测试、写一条 |
| 工具 | 手动调用 `cortex_*` 工具并看返回 |
| 事实 / 关系 | 时序事实、身份关系、争议事实 |
| 自我 / 身份 / 情绪 | 自我状态、身份叙事版本、情绪事件与态度 |
| 技能 / 工作 | 程序技能候选与启用、工作记忆（可分道展开） |
| 守护 / 审计 | 健康分、完整性、备份/恢复/导出、审计记录 |
| 进化 / 成本 | 候选策略审批、LLM 成本台账 |
| 设置 | 运行设置、功能开关、模型设置（embedding / rerank） |

面板本身也是读取数据的视图，不依赖外部服务。

---

## 5. 配置

### 5.1 最小配置：零配置即可用

安装完就工作，不需要写任何配置。数据默认落在：

```
<DSH_HOME>/cortex-memory/cortex.sqlite
```

`DSH_HOME` 未设时用 `~/.dsh`。

### 5.2 基础开关（profile 的 patch 里改 `dsh-cortex-memory` 条目）

```yaml
- id: dsh-cortex-memory
  name: dsh-cortex-memory
  config:
    dataRoot: 'D:/my-data/cortex-memory'   # 可选；默认 DSH_HOME/cortex-memory
    dbFile: 'D:/my-data/cortex-memory/cortex.sqlite'
    features:
      vector: false        # 默认关
    contextBudget: 2600    # 总注入预算（token）
    promptBudget: 2400
    workingBudget: 700     # 工作记忆；另分 self/life/work 三道
```

常用预算项（默认值）：`contextBudget 2600`、`promptBudget 2400`、`identityBudget 400`、`workingBudget 700`（`workingBudgetSelf 400 / Life 250 / Work 800`）、`goalsBudget 300`、`skillsBudget 200`、`relationsBudget 150`、`intentionsBudget 100`、`playbookBudget 400`、`workingTtlDays 7`。`persona` 默认 `selfName: '助手'`、`userAddress: '你'`；`readOnlyScopes` / `scopeWriteGrants` / `attachmentRoots` 做权限白名单。

### 5.3 加强：附加向量模型（可选，默认关）

**注意：安装包不下载任何模型，也不默认联网。** 不配模型时 `features.vector: true` 只会用内置 `hash-256`（词法哈希，不是语义模型）。

要语义召回，接一个 OpenAI 兼容的 `/embeddings` 服务（本地 Ollama 的 `bge-m3` 实测可用，1024 维）：

1. 在 profile 配置里打开 `features.vector: true`
2. 在 dataRoot 下放 `model-config.json`，或在**面板 → 设置 → 模型**里保存：

```json
{
  "embedding": {
    "mode": "local",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "model": "bge-m3",
    "dim": 1024,
    "apiKey": ""
  },
  "rerank": {
    "enabled": false,
    "baseUrl": "",
    "model": "",
    "apiKey": ""
  }
}
```

`mode: local` 表示本地 keyless 服务；**不要把云端 API key 写进仓库或安装包**。

可选 ANN（默认关；小库暴力扫描更快，所以阈值放在 20000）：

```yaml
features:
  vector: true
  vectorAnn: true
vectorAnnMin: 20000
vectorAnnEngine: hnsw      # 或 nsw；小于阈值仍走暴力
# 外置 ANN：
# vectorAnnExternal: true
# vectorAnnEndpoint: 'http://127.0.0.1:8765/search'
# vectorAnnTimeoutMs: 800
```

### 5.4 加强：HTTP rerank（默认关，已接到 `cortex_qa`）

```yaml
config:
  rerankEnabled: true
  rerankBaseUrl: 'http://127.0.0.1:9000/v1'
  rerankModel: 'bge-reranker-base'
```

没配置或请求失败 → 保持原来的 RRF 顺序，不阻塞回答。

---

## 6. 自检清单（安装后逐项打勾）

- [ ] `dsh plugin --profile <name> add dsh-cortex-memory@latest` 成功
- [ ] 安装后**重启** DSH，`cortex_*` 工具出现在工具列表
- [ ] 侧栏出现「Cortex 记忆」入口，面板能打开
- [ ] 数据目录存在：`<DSH_HOME>/cortex-memory/cortex.sqlite`
- [ ] `cortex_health` 返回健康正常、无 FTS 不对齐
- [ ] 换一个 `DSH_HOME`（或另一个用户）后，路径跟着变、库能打开（证明没写死）
- [ ] 若开了向量：模型设置页「测试」通过，`/health` 无 `configIssues`
- [ ] 若没开向量：确认 `paraphrase` 召回为 0 属正常（不是坏了）
- [ ] 版本核对：`npm view dsh-cortex-memory version` 与面板/日志一致
- [ ] Node ≥ 24、DSH 在 `>=0.2.1-rc.2 <0.5.0`

---

## 7. 性能清单

> 以下均为**检索层**指标（recall/hit/MRR/nDCG + p50/p95），**不是**端到端问答分数；零模型调用、可复现。

**合成集 1000 条 / 每任务 60 查询（v0.5.7，无向量引擎）**

| 任务 | 指标 | 值 |
|---|---|---|
| needle | recall@10 / hit@10 | **100% / 100%** |
| needle | p50 | **7.8ms** |
| theme | hit@10 | 100% |
| theme | recall@10 | 14%（一个主题平均 70 条相关，top-10 覆盖不完） |
| paraphrase | recall@10 | **0%**（改写召回要靠 Ollama + bge-m3，没装就是 0，不是回归） |

**bge-m3 实测（300 traces / 50 paraphrase 查询）**

| | hit | MRR | nDCG | p50 |
|---|---|---|---|---|
| FTS | 0.96 | 0.694 | 0.603 | 4.5–4.8ms |
| bge | **1.00** | **0.960** | **0.883** | 51–63ms |

语义召回明显提升，查询延迟约**10 倍**。

**其它**

- `cortex_search(deep:true)`：最多 100 候选本地线性重排，约 **390ms**，默认关
- 注入稳定前缀：只改情绪时 54.6% → **62.1%**（薄样本）；稳定段有内容时 75.9%
- ANN（默认关，synthetic、dim 64）：NSW 20k recall 0.591（ANN 5.4ms / 暴力 9.2ms）、100k 0.413（10.9ms / 38.9ms，构建约 101s）；HNSW 5k recall 0.997（build 5.5s，p50 2.24ms / 暴力 1.15ms）、20k 0.956（build 58.4s，4.88ms / 5.78ms）
- 外置 ANN 20k 端到端：recall@10 1.0，p50 20.3–20.8ms
- `npm` 包体积：155 个文件，解包约 **1.40 MB**

---

## 8. 能力偏向

**强在：**

- **本地优先、零依赖**：单文件 SQLite（`node:sqlite`）、0 个 npm 运行时依赖、无原生模块、无构建步骤
- **分层的「记忆形态」**：工作/情景/语义/程序/反思/召唤卡，不是一把把聊天记录往向量库里塞
- **时序**：事实带有效区间、随时点回看（as-of 四模式）
- **遗忘与抑制**：DSR/FSRS 衰减、归档唤醒、检索抑制
- **自我状态**：身份 / 驱力 / 情绪 / 关系 / 意图，和用户记忆分开的 scope
- **治理**：审计账本、备份/恢复、受控进化（approve 才生效，可回滚）
- **工程记忆**：程序技能 + playbook + 经验卡导入

**不主打（产品决定，不是能力不足）：**

- 端到端问答跑分（LoCoMo / LongMemEval 只做检索适配，不冒充官方分数）
- Provider 生态（embedding / rerank / LLM 是有限适配点，不是插件市场）
- 云端同步 / 多端 / 多用户
- 十亿级 ANN（向量索引默认暴力扫描，适合个人千条级；ANN 可选且默认关）

**局限（README 自述）**：成本看板只统计本插件自己的调用；技能沉淀闭环样本还少；OCR/ASR 属于可选提取器，不在主包。

---

## 9. 代码体量

| 范围 | 文件数 | 字节 | 约行数 |
|---|---|---|---|
| `src/` | 108 | 938,429（约 916 KB） | ~19,101 |
| 全仓库（不含 node_modules） | 340 | 2,355,429（约 2.25 MB） | — |
| 发布包（npm，0.5.13） | 152 | 以 `npm view dsh-cortex-memory dist.unpackedSize` 为准 | — |

按类型：292 个 `.js`、17 个 `.mjs`、12 个 `.md`、4 个 `.ps1`、4 个 `.yml`、3 个 `.json`。

主要文件：`index.js` 18.9 KB（host 入口）、`client.js` 194.2 KB（面板，内嵌图标）、`src/` 下 108 个模块、`bench/`、`test/`（753 通过，0.5.13）、`docs/` 7 篇。

---

## 10. 配置所需

| | 需要什么 |
|---|---|
| **最小** | 只要装好并重启 DSH；不需要任何配置文件、不需要联网、不需要 API key |
| **数据** | 默认 `<DSH_HOME>/cortex-memory/cortex.sqlite`；想换位置改 `dataRoot` / `dbFile` |
| **语义召回（可选）** | 一个 OpenAI 兼容 `/embeddings` 服务（如 Ollama + `bge-m3`，约 1.2 GB 存模型）+ `model-config.json` + `features.vector: true` |
| **rerank（可选）** | HTTP `/rerank` 服务 + `rerankEnabled` 等三个字段 |
| **ANN（可选，默认关）** | `features.vectorAnn: true`、`vectorAnnMin`、`vectorAnnEngine` |
| **环境** | Node ≥ 24 · DSH `>=0.2.1-rc.2 <0.5.0` · Windows / macOS / Linux（Windows 一键包） |

---

## 附：安装

```powershell
# npm
dsh plugin --profile desktop add dsh-cortex-memory@latest

# 可选提取器（OCR/ASR）
dsh plugin --profile desktop add dsh-cortex-extractors@latest
```

或从 GitHub Release 下载 `dsh-cortex-memory-<version>.zip` → 解压 → 关 DSH → 双击 `install.cmd` → 重启。安装器自己找 DSH CLI、校验 SHA256、备份 profile；默认 profile 为 `desktop`，支持 `-DryRun` / `-Profile`。引擎与模型由用户自行安装（本包不包含引擎下载脚本）。
