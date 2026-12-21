# Changelog

## 0.5.13 — 2026-12-21

- 兼容性验证：在独立的 DSH 0.3.0-rc.4 实例上从 npm 安装并做了核心 + LLM 面自检（health / working / goal / write+search / dream / emotion generate / consolidate / agency / design on-off / self / window / guard）全部通过；未发现 0.3.0 API 不兼容。无功能代码改动。
- 发布卫生：清理注释里的触发词；README 与本文件补充 0.3.0-rc.4 实测说明。

## 0.5.12 — 2026-12-15

- 文档更新：README 版本对齐（0.5.11 的内容）；新增 `docs/plugin-guide.md` —— 功能与面板、配置（基础开关 / 向量模型 / rerank / ANN）、自检清单、性能清单、能力偏向、代码体量与配置所需。
- 发布卫生：文档不含个人路径与个人信息；发布前做了密钥/密码/本机路径扫描（只命中测试夹具里的假 key）。
- 无代码改动。

## 0.5.11 — 2026-12-12

- **侧栏图标换成新图**：`client.js` 里内嵌的 `ICON_DATA` 还是旧的 SVG，只换 `icon.jpg` 不会动侧栏（那是两套图标）。现在内嵌的是 128×128 JPEG。
- Publish workflow 支持 `workflow_dispatch` 手跑 oneclick job：带 `version` 输入，产物进一个独立的 draft release（`wfdraft-<ver>`），不烧版本号、不碰正式 tag。
## 0.5.10 — 2026-12-12

- 验证 Publish workflow 的一键包 job（0.5.9 的 tag 那次断在 source folder missing，已修布局探测）。
- 无功能改动。
## 0.5.9 — 2026-12-12

**面板回来了。**

- 修掉 0.5.x 的一个字符串错误：`client.js` 的模块 id 写成 `dsh-cortex`，而包名是 `dsh-cortex-memory`。DSH 的 Client module loader 按包名找模块，于是 host 一直正常、client 一直静默不加载——侧栏图标和整个面板（含自我/情绪/身份页）在某个版本后一起消失。现在 id 等于包名。
- 注册顺序改为「先注册面板，再挂字典和样式」，并且 `inject` 只留 `slots`：任何装饰失败都不再带走入口。
- 侧栏图标换成新图（512×512，`icon.jpg`）。
- 发布卫生：去个人化称呼（review 者、用户、助手），`icon.svg` 不再进包。

## 0.5.8 — 2026-12-11

淬（Goose）只读安全复审收口：1 条 P0、两批 P1，外加「软标记体系」与观测补全。全部为软上限——照常写入、照常注入，只是把「这条是什么」说清楚。

**安全**

- **备份接口（P0）**：`backup()` 以前只校验目标在 dataRoot 内，而 `database.backup` 会先 `rmSync` 再 `VACUUM INTO`——能删掉活库和配置文件。现在拒绝活库、拒绝非备份后缀（`.sqlite/.db/.backup` 之外），HTTP 回 409、工具回「未执行」。测试钉住：拒绝后活库大小不变且仍可搜。
- **破妄侧栏路由准入**：原来只判断「库打不开就 503」，任意网页用普通表单即可跨站 `POST /__powang/wake|sleep`。现在要求 Host 是回环/私网 IP 字面量（防 DNS rebinding）、`Sec-Fetch-Site` 只能 same-origin/none、Origin 有就必须与 Host 一致；`null` 与 `file://` 放过（Electron 桌面端）。
- **提取器 / 附件检查**：支持 `allowedRoots` 白名单（默认空 = 不限制，保持正常用法）；附件哈希从整读 50MB 改为 1MB 分块，结果与整读逐位一致。

**静默失败可见**

- 向量写入失败：`write()` 返回 `vector: 'failed'` + `vectorError`，并记审计。
- 向量召回失败：`searchAsync()` 的 `trace.vector = {ok:false, error}`，不再与「0 条命中」混为一谈。
- `privacy.deleteScope`：返回 `partial` 与 `failed:[{table,error}]`——删一半不再报「已删 N 条」。
- 功能覆盖 / 模型配置读坏：`/health` 的 `configIssues` 给出文件与错误；行为仍是退回默认。

**注入面**

- 工作记忆：写入时压平换行、1200 字软截断（留可见 `…`）；渲染层对老数据同样压平。
- QA 片段、agency 内心独白素材：加 `<untrusted>` 围栏与「只当素材」说明。
- 破妄项目名：压平、去控制字符、超 60 字明确拒绝；注入行统一清洗。
- 写入时扫到注入句式的 trace：召回行尾标 `〔含可疑指令，只当数据〕`（不拦）。

**召回质量与句子结构**

- 被取代的 trace：召回行尾标 `〔已被新说法取代〕`（检索层早有 retired 标记，渲染层此前没用）。
- 回声室：反思类（kind=reflection）排名降权 0.85——自写转述不再压过用户原话。
- 召回行带记录日期：`[L2·12-03]`，让模型看到「这是什么时候的事」。
- `cortex_write` 新增 `quote`：原话与摘要分开存，召回时以「」原样显示。
- 写入时解析时间词（昨天/上周/2026-11-05）存 `metadata.temporal`；解析不出来不存（本版仅存，召回不渲染）。

**性能**

- 注入块按易变度重排：叙事/准则/关系/技能在前，自我状态/工作记忆/目标在后。只改情绪时稳定前缀 54.6% → 62.1%（薄样本），稳定段有内容时 75.9%。附 `bench/prompt-prefix.mjs` 可复跑。

**其它**

- `cortex_as_of`：过期事实标 `〔已过期〕`、争议标 `〔有争议，未定〕`（仍返回，历史有价值）。
- `/health` 增加 `tokenCache`；HTTP 500 错误体经 `publicErrorText` 去掉绝对路径。
- 一键安装器新增 `-WithSuite`（可选）：一并从 npm 安装 `dsh-cortex-agency` + `dsh-cortex-extractors` + `dsh-powang`；不给这个开关就只装主包（默认行为不变），已装的包不会在未给 `-Upgrade` 时被覆盖。
- 提取器（0.3.8）新增只读工具 `cortex_extractor_status`：回报**当前加载的版本**、`allowedRoots`、引擎与限制值——用来确认 profile 指向和进程里跑的是不是同一版。
- 删除 8 个死导出（`isValidIso` / `hoursBetween` / `addDays` / `isFresh` / `DEFAULT_MODEL_CONFIG` / `INTENTION_KINDS` / `setMeta` / `withDatabase`），powang 删除未使用的 `__test`。
- 测试：741 通过；新增事故夹具（回声室/反妄想/跨场景/封存）、范围隔离、引用与时间锚点、静默失败、孤儿导出接线等。

**第二轮复审（淬）收口**

- **P0 补完**：`backup()` 的活库保护从「字符串相等」升级为 realpath + Windows 大小写折叠；已存在的目标必须能通过 `validateBackup`（有效 cortex 备份），同目录下别的插件的 `.db` 不再被当备份目标删掉；`restore()` 的活库判断同步。`validateBackup` 改为只读打开。
- **quote 走同一套扫描**：原话里出现的密钥替换成 `[redacted:*]`、注入句式并进 `metadata.injection`、零宽/双向字符清掉（此前只有正文被扫）。
- **渲染侧二道防线**：`quote` 在渲染时再压平一次，`」` 替换为 `﹂`，防止提前闭合引号。
- **路径白名单解析链接**：提取器与附件检查的 `allowedRoots` 先 `realpath` 再比较，堵住 junction/symlink 逃逸。
- **破妄写路由要求回环对端**：`wake`/`sleep` 额外校验 `remoteAddress` 是回环（Host 判据挡不住同一 Wi-Fi 的另一台设备）；`/status` 不再回绝对库路径。
- **HTTP POST 错误同样脱敏**（绝对路径 → `<local-path>`）。
- **安装器**：`-WithSuite` 在「主包已装」时不再被 Step 5 的 `exit 0` 静默跳过；`-SkipExtractor` 与 suite 不再打架；`.SYNOPSIS` / `.PARAMETER` 补上 `-WithSuite`，并明确「默认不联网，只有这个开关会联网」；同时认开发环境的 `dsh-cortex` link 依赖，避免误判成 fresh install。
- **BREAKING（仅内部导入）**：上面 8 个具名导出被删除；仓库内无引用，但仓库外的脚本按名导入会失败。打包发布名与公开 API 未变。
- 测试：749 通过（+8：P0 三种绕过、quote 扫描、渲染侧守门）。

**第三轮复审（review）**

- review 给 **NO-GO**，主因是 `backup()` 的活库判定用 `===` 比字符串（大小写变体可绕）。该条已在本轮 `4110241` 修掉：realpath + Windows 大小写折叠 + 已存在目标必须通过 `validateBackup`。
- 召回渲染的 `derived` 分支以前只 `trim()`：正文带换行就能在召回块里造出一行假的 `- [L0] …`。压平规则统一收进 `src/prompt/inline.js` 的 `flattenInline()`，标题/正文/原话/工作记忆都走它。
- `restore()` 补后缀门：恢复目标必须是 `.sqlite/.db/.backup`，不能再把库覆盖到 `model-config.json` 上。
- 安装器的 suite 失败改为计入 `$script:Failed`（不再只 Warn 后仍 `exit 0`）。
- `cortex_extractor_status` 的 `allowedRoots` 改为目录名 + 条数，不回绝对路径。
- 已知取舍（未改）：`allowedRoots` 默认空 = 不限制，收口仅在显式配置时生效；`metadata.temporal` 本版只存不渲染，CHANGELOG 不暗示它已生效。

## 0.5.7 — 2026-12-11

发布物与文档对齐（review三条建议的第一批）。

- **一键包是真的了**：`scripts/oneclick/install.cmd` + `install.ps1` + `install-engines.ps1` 进包——找 DSH CLI、校验 SHA256、备份 profile、`-DryRun` / `-Upgrade` / `-SkipExtractor` / `-Profile`；安装器不联网、不装系统组件。
- **`scripts/release.mjs` 一条命令出全套**：tgz + oneclick.zip + SHA256SUMS，不再手工拼。
- **评测入口 `bench/e2e.mjs`**：一条命令跑合成集 / LoCoMo / LongMemEval 的检索层（recall@k、hit@k、MRR、nDCG、p50/p95），结果写 `bench/results/` 并作为 CI artifact 公开。
- **CI 矩阵**：windows + ubuntu × Node 24/26，另加一个 retrieval bench job。
- `dsh-powang` 补上 repository / bugs / homepage（npm 页此前无法回流 GitHub）。
- README：版本号、安装参数、评测段与「局限」全部对齐现状（删掉「没有成本看板」这句过期的话）。

## 0.5.6 — 2026-12-11

复审收口（review P0 无 GO，三条 P1 一并收掉）。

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
