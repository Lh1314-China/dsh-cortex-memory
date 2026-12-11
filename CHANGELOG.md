# Changelog

## 0.5.7 — 2026-12-11

发布物与文档对齐（砚审三条建议的第一批）。

- **一键包是真的了**：`scripts/oneclick/install.cmd` + `install.ps1` + `install-engines.ps1` 进包——找 DSH CLI、校验 SHA256、备份 profile、`-DryRun` / `-Upgrade` / `-SkipExtractor` / `-Profile`；安装器不联网、不装系统组件。
- **`scripts/release.mjs` 一条命令出全套**：tgz + oneclick.zip + SHA256SUMS，不再手工拼。
- **评测入口 `bench/e2e.mjs`**：一条命令跑合成集 / LoCoMo / LongMemEval 的检索层（recall@k、hit@k、MRR、nDCG、p50/p95），结果写 `bench/results/` 并作为 CI artifact 公开。
- **CI 矩阵**：windows + ubuntu × Node 24/26，另加一个 retrieval bench job。
- `dsh-powang` 补上 repository / bugs / homepage（npm 页此前无法回流 GitHub）。
- README：版本号、安装参数、评测段与「局限」全部对齐现状（删掉「没有成本看板」这句过期的话）。

## 0.5.6 — 2026-12-11

复审收口（砚审 P0 无 GO，三条 P1 一并收掉）。

- 记账的 `mergeUsage` 移回 `try` 内：带 `valueOf` 的野 usage 对象也不会把异常抛给 `complete()`（P1-1）
- 写死 usage 契约：**chunk usage 按增量理解**（多枚求和），累计值必须放 `finish.usage`（它覆盖 chunk）；新增「两枚增量 chunk 求和」测试（P1-2）
- `.gitattributes` 去掉自指的 `.gitattributes text eol=lf` 规则（不必要），只保留 `bin/*` 与 `*.mjs` 强制 LF（P1-3）

## 0.5.5 — 2026-12-11

成本看板：LLM 调用台账（`llm_cost`），每次调用记 tokens、purpose、延迟与失败码。

- 新增 `cortex_cost` 只读工具（status / report）、`GET /api/cortex/cost` 与面板「成本」小节
- 记账是旁路：不改 prompt、返回值、重试与超时；`cost.enabled=false` 时不发任何 INSERT
- 真值与估算分开：宿主给 usage 才写 input/output/total；没给则三列 NULL、`source='estimated'`，估算只进 `estimated_tokens`
- 失败调用同样记账（`ok=0` + `error_code`）；写库失败只 warn 一次，`cortex_health` 可查次数
- **新增 `llm_cost` 表，`schema_version` 不 bump（7→7）**：DDL 为 `CREATE TABLE IF NOT EXISTS`，旧库直接兼容、无需迁移
- **成本台账是全局口径、不分 scope**：LLM 调用层只知道 purpose，面板在任何 scope 下显示的都是全库数字

## 0.5.4 — 2026-12-10

搜索与元数据收口。运行行为无变化。

### Changed

- keywords 从 13 个扩到 16 个（+ `ai-memory` / `llm-memory` / `memory-engine`），
  与 GitHub 仓库 topics 对齐，让 `npm search` 更容易命中。
- 无代码变更，无破坏性改动。

## 0.5.3 — 2026-12-10

失败路径收口。**请从 0.5.2 升级**：这一版把四个「静默死」的洞补上了，全部带可复现探针。

### Fixed

- **装配失败留幽灵心跳 + 泄漏 DB 句柄**：`scheduler.start()` 之后任何一步抛错，
  catch 只回滚 disposers，不停调度器、不关库。现在失败路径与正常卸载同序：
  `stop()` → 逆序 dispose → `close()`。探针：改前 `intervalsCleared:0` + 临时目录 `EPERM`，
  改后 `intervalsCleared:1` + 目录可删。
- **`migrate()` 失败泄漏句柄且插件静默不启动**：`createCortex` 已拿到 DB 句柄，
  migrate 抛错（库比代码新 / 磁盘满 / FTS rebuild 失败）时没人关它；`apply` 的 catch
  只打一行日志就 `return`，宿主以为加载成功而实际零工具零提示词。现在迁移失败先
  `closeDatabase(db)` 再抛，`apply` 失败时向宿主 rethrow（插件标 failed，不再假装正常）。
- **调度器一次抛错后永久 `busy`**：`runOnce` 的 `running` 闩没有 `finally`，
  `memoryPolicy.current()` 之类在 try 外的表达式一抛错，闩永远停在 true，
  此后每次 tick 都返回 `{skipped:'busy'}`——心跳从此静默。现在整段包 `try/finally`。
- **置顶工作记忆会被 TTL 清理删掉**：`purgeExpired` 的 SQL 缺 `pinned = 0`，
  置顶 + 带过期时间的条目会被 `life.sleep()`、手动 purge、维护任务三处清掉。
  现在与 `service/cortex.js` 里 maintain 那条 DELETE 语义一致。

### Notes

- 无破坏性变更；`engines` 与配置键不变。
- 四个修复均附带探针脚本（不进包），可对照复现。



安全与正确性收口。**请从 0.5.1 升级**：0.5.1 是一次错误的构建（未经剥离的私有工作树），
已弃用，请勿使用。

### Fixed

- **伴生插件心跳静默死**：门面缺 `emitTick`，`if (cortex.emitTick)` 恒假；agency 在 Cordis 门禁上
  抛 `systemPrompt` 未声明，外层 catch 又漏掉已 armed 的 60s timer。现在门面补齐、失败自清时钟。
- **反思继承最高重要度**：反思写入改为 `min(0.55, 0.4 + 0.2 × coverage)`，不再顶到永久层。
- **永久层语义**：`protected=1` 优先；`importance>=0.8` 但 `kind==='reflection'` 不再算永久。
- **反思碎片**：句子切分不再把 `0.4.161 / 3.86 天 / 12:23:25.751` 切在第一个点上。
- **标题断词**：按字形切、词/标点边界收口、带省略号；「title 是正文前缀」时只渲染一次。
- **目标过期**：`goals.due_at` 之前从未被执行（写了 +24h 却永远 active），现在按 due 归档（宽限 24h）。
- **目标上限顺序**：一次性念头先淘汰，项目目标保留。
- **注入标题**：三处闸门丢弃注入行派生的标题。

### Changed

- 默认 `goalDueGraceHours = 24`（可调）。

## 0.5.0 — 2026-12-06

### Added

- **深排搜索**：`cortex_search` 新增 `deep:true`。最多 100 个候选，经本地线性模型重排后返回；默认关，单次开启，约 390ms。需要中文查询、`limit >= 12`，且不与 `tiered` 同时使用。
- **分层预算**：`cortex_search(tiered:true)` 现在接收 `budget`，按 35/45/20 缩放 perm/hot/cold 三段，三段之和等于用户预算。
- **工具**：`cortex_skill`（技能列表/详情/记录使用/提升）、`cortex_import_powang`（单向导入工程卡片）、`cortex_protect`（钉住/解钉记忆）。
- **工作记忆分道**：`cortex_working` 新增 `lane` 动作，支持 self / work / life 三道。
- **可观测性**：`cortex_search` 输出 `深排：on · 100/100 候选 → N` 或 `skipped(reason)`；tiered 输出实际三段预算；`deep:false` 可覆盖配置常开。

### Changed

- 深排候选池默认 16000 token，实测可选出 100/100 条；最终返回仍严格守用户 `budget`。
- 过期/作废来源的痕迹默认**降权保留**并标记 `retired`，不再静默丢弃；审计路径仍可显式取回。
- 融合权重改为单一 `source-weights.js`，在线特征与训练脚本共用。
- 训练集生成器固定 `now`；`rerank-dataset-100.mjs` 两次重生成字节一致。

### Fixed

- `deep` 与 `tiered`、`limit < 12`、纯英文组合不再静默失效，改为明确拒绝/`skipped`。
- 深排 0 条时 `ok=false`；HTTP 深排最终按用户预算截断，`budget.total` 回写用户值。
- `cortex_working` 输出补上 lane 标记；工具契约测试更新到 31 个工具与 `cortex_skill` 并发契约。
- `journey 4` 测试更新为「retired 痕迹降权保留、排在 live 之后」的既定行为。

### Verified

- 单元测试：553/553。
- 集成测试：126/126。
- 公开剥离树扫描：0 私词命中。
- 一键包 `-DryRun` 无副作用；临时 profile 真装 0.5.0 + extractor 0.3.7 通过。
