# Changelog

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
