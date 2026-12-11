import path from 'node:path';
import { openDatabase, migrate, transaction, closeDatabase } from '../store/database.js';
import { createEventRepository } from '../store/repositories/events.js';
import { createTraceRepository } from '../store/repositories/traces.js';
import { createEntityRepository } from '../store/repositories/entities.js';
import { createFactRepository } from '../store/repositories/facts.js';
import { createEdgeRepository } from '../store/repositories/edges.js';
import { createFeedbackRepository } from '../store/repositories/feedback.js';
import { createSummaryRepository } from '../store/repositories/summaries.js';
import { createJobRepository } from '../store/repositories/jobs.js';
import { createSkillRepository } from '../store/repositories/skills.js';
import { createPlaybookRepository } from '../store/repositories/playbook.js';
import { createCostRepository } from '../store/repositories/cost.js';
import { selectTiers, renderTiers, DEFAULT_TIER_BUDGETS, scaleTierBudgets } from '../prompt/tiers.js';
import { flattenInline } from '../prompt/inline.js';
import { scanText } from '../guardian/scanner.js';
import { readOverrides, writeOverride, rollbackOverride, effectiveFeatures } from '../core/feature-overrides.js';
import { effectiveModelConfig, saveModelConfig, redactedModelConfig } from '../core/model-config.js';
import { estimateTokens, truncate } from '../memory/tokenizer.js';
import { touchInterval } from '../memory/spacing.js';
import { createAuditRepository } from '../store/repositories/audit.js';
import { createSelfStore } from '../self/state.js';
import { createAppraisalStore } from '../self/appraisals.js';
import { appraise as defaultAppraise } from '../self/appraisal.js';
import { createInitiativeStore, selectIntentions, DEFAULT_INITIATIVE_POLICY } from '../self/initiative.js';
import { collectEvidence } from '../self/evidence.js';
import { createAlignmentStore } from '../self/alignment.js';
import { createSummonRepository } from '../store/repositories/summon.js';
import { createIdentityStore } from '../self/identity.js';
import { createRelationshipStore } from '../self/relationship.js';
import { createTargetResolver } from '../self/alias.js';
import { createMemoryPolicy } from '../self/memory-policy.js';
import { createEncodeEngine, isInjectedNoise } from '../engines/encode.js';
import { cutTitle } from '../memory/title.js';
import { createRetrievalEngine } from '../engines/retrieve.js';
import { createGrowthEngine } from '../engines/growth.js';
import { createReflectEngine } from '../engines/reflect.js';
import { createSkillEngine } from '../engines/skills.js';
import { createJobRunner } from '../engines/jobs.js';
import { createHealthEngine } from '../engines/health.js';
import { auditMemory } from '../engines/memory-audit.js';
import { createPrivacyEngine } from '../engines/privacy.js';
import { createDevelopEngine } from '../engines/develop.js';
import { createGraphEngine } from '../engines/graph.js';
import { createNarrativeEngine } from '../engines/narrative.js';
import { createDevelopmentStore, createDevelopmentEngine } from '../self/development.js';
import { createHashEmbedder } from '../vector/embedder.js';
import { createOpenAIEmbedder } from '../vector/providers.js';
import { createVectorIndex } from '../vector/index.js';
import { createHttpReranker } from '../vector/providers.js';
import { createGuardian } from '../guardian/guardian.js';
import { createCircuitBreaker, createBudgetGuard } from '../guardian/circuit.js';
import { createPolicyRepository } from '../self/policies.js';
import { createEvolutionEngine } from '../self/evolution.js';
import { createWorkingStore, createGoalStore, renderWorkingMemory } from '../self/working.js';
import { createEmotionModel } from '../self/emotion.js';
import { exportMarkdown } from '../adapters/markdown.js';
import { importMarkdown, syncMarkdown } from '../adapters/markdown-import.js';
import { createLifeEngine } from '../engines/life.js';
import { createCompressionEngine } from '../engines/compression.js';
import { createFactExtractor } from '../engines/extract.js';
import { suppressionOf } from '../engines/inhibition.js';
import { extractFactsWithLlm } from '../engines/llm-facts.js';
import { createDigestEngine } from '../engines/digest.js';
import { createAutonomyEngine } from '../engines/autonomy.js';
import { createConsolidationEngine } from '../engines/consolidate.js';
import { createRetentionEngine } from '../engines/retention.js';
import { createQaEngine } from '../engines/qa.js';
import { summarizeGraph } from '../engines/graph-analytics.js';
import { rankSummonCards, renderSummonLines } from '../engines/summon-rank.js';
import { createMetrics } from '../observability/metrics.js';
import { parseQuery } from '../memory/query.js';
import { normalizeAttachments } from '../core/attachments.js';
import { createScopeGrantStore } from '../security/scope-grants.js';
import { inspectLocalAttachment } from '../core/attachment-reader.js';

/**
 * Facade that wires the repositories and engines together. The host plugin and
 * tests both use this; the DB is opened only here, never at import time.
 */
export function createCortex({ config: rawConfig = {}, logger = null, llm: llmAdapter = null, webSearch = null } = {}) {
  const { db, config } = openDatabase(rawConfig);
  // 2026-12-10 audit fix N-1: if migration throws, the handle opened above leaks
  // (file lock on Windows) and index.js would silently skip the plugin. Close it.
  try {
    migrate(db);
  } catch (error) {
    try { closeDatabase(db); } catch { /* keep original */ }
    throw error;
  }

  // 2026-11-27：外部证据文件（subbrain/evidence 管线写入 driver 失败等）。
  // 默认放在 dataRoot 下；可用 config.externalEvidenceFile 覆盖，设 null 关闭。
  const externalEvidenceFile = config.externalEvidenceFile === null
    ? null
    : (config.externalEvidenceFile || (config.dataRoot ? path.join(config.dataRoot, 'external-evidence.jsonl') : null));

  const events = createEventRepository(db);
  const traces = createTraceRepository(db);
  const entities = createEntityRepository(db);
  const facts = createFactRepository(db);
  const edges = createEdgeRepository(db);
  const feedback = createFeedbackRepository(db);
  const summaries = createSummaryRepository(db);
  const jobs = createJobRepository(db);
  const skillsRepo = createSkillRepository(db);
  const playbookRepo = createPlaybookRepository(db);
  const audit = createAuditRepository(db);
  const summons = createSummonRepository(db);
  // 2026-12-10 T2：LLM 成本台账。旁路记录，写库失败不影响主调用。
  // adapter 在 index.js 里先于 cortex 创建，所以这里再 attach 一次。
  const cost = createCostRepository({ db, config, logger });
  try { llmAdapter?.attachCost?.(cost); } catch { /* adapter stays cost-free */ }
  const selfStore = createSelfStore(db);
  // 工程模式：运行时开关，默认取配置；重启回到配置值（临时锁定的语义）。
  let designMode = config.selfDesign?.mode === true;
  const appraisalStore = createAppraisalStore(db);
  const initiativeStore = createInitiativeStore(db);
  // 2026-11-26：意图—结果对齐。声称放 payload，实际+证据放 result_json，零 schema 变更。
  const alignment = createAlignmentStore(initiativeStore);
  const identityStore = createIdentityStore(db);
  const targetResolver = createTargetResolver(config.persona ?? {});
  const relationshipStore = createRelationshipStore(db, { resolveTarget: targetResolver.resolveTarget });
  let lastFamiliarityBumpAt = 0;
  const metrics = createMetrics();
  const workingStore = createWorkingStore(db);
  const goalStore = createGoalStore(db);
  const emotion = createEmotionModel({ db, scopeId: config.scope, resolveTarget: targetResolver.resolveTarget });
  identityStore.ensure(config.scope);
  selfStore.get(config.scope);

  // Feature overrides (written by the settings panel) must be able to enable the
  // vector engine too. Use effectiveFeatures(): it resolves the default data
  // root itself, while `config.dataRoot` is usually undefined at runtime.
  const overrideVector = effectiveFeatures(config).features.vector === true;
  const vectorEnabled = config.features?.vector === true || config.vectorEnabled === true || overrideVector;
  const modelConfig = effectiveModelConfig(config.dataRoot);
  const remoteEmbedding = modelConfig.embedding.mode === 'local' || modelConfig.embedding.mode === 'remote';
  const vectorEmbedder = config.embedder ?? (remoteEmbedding
    ? createOpenAIEmbedder({
      baseUrl: modelConfig.embedding.baseUrl,
      apiKey: modelConfig.embedding.apiKey,
      model: modelConfig.embedding.model,
      dim: modelConfig.embedding.dim,
      timeoutMs: config.embeddingTimeoutMs ?? 15000,
    })
    : createHashEmbedder());
  const vector = vectorEnabled
    ? createVectorIndex({
      db,
      embedder: vectorEmbedder,
      model: config.vectorModel ?? (remoteEmbedding ? modelConfig.embedding.model : undefined),
      dim: config.vectorDim ?? (remoteEmbedding ? modelConfig.embedding.dim : undefined),
      annEnabled: config.features?.vectorAnn === true,
      annMin: config.vectorAnnMin ?? 20000,
      // 2026-12-06 助手：渐进扫描 —— 先扫最近 N 条，命中不够才继续往回扫
      // （纯 JS 约 600 MFLOP/s，全量扫撑不到规模；硬截窗口会把远期记忆的语义召回砍掉）
      scanCap: config.vectorScanCap ?? 200000,
      scanMaxRows: config.vectorScanMax ?? 2000000,
      annEngine: config.vectorAnnEngine === 'nsw' ? 'nsw' : 'hnsw',
      annOptions: { M: 24, efConstruction: 200, efSearch: 800 },
      externalAnnEnabled: config.features?.vectorAnnExternal === true,
      externalAnnOptions: { endpoint: config.vectorAnnEndpoint, timeoutMs: config.vectorAnnTimeoutMs },
      logger,
    })
    : null;

  const encode = createEncodeEngine({ events, traces, entities, facts, edges, audit, vector, config });
  const graph = createGraphEngine({ entities, facts, edges, traces });
  const policies = createPolicyRepository(db);
  const memoryPolicy = createMemoryPolicy({ policies, config });
  const policyConfig = (kind) => {
    try { return policies.active(kind)?.config ?? null; } catch { return null; }
  };
  // HTTP reranker is optional. model-config.rerank is the single source of truth;
  // the retrieval engine only uses it for explicit deep searches.
  const reranker = (modelConfig.rerank.enabled || config.rerankEnabled === true || config.features?.rerank === true)
    && (modelConfig.rerank.baseUrl || config.rerankBaseUrl)
    ? createHttpReranker({
      baseUrl: modelConfig.rerank.baseUrl || config.rerankBaseUrl,
      apiKey: modelConfig.rerank.apiKey || config.rerankApiKey || '',
      model: modelConfig.rerank.model || config.rerankModel || 'bge-reranker-base',
      timeoutMs: config.rerankTimeoutMs ?? 60000,
    })
    : null;
  const retrieve = createRetrievalEngine({ traces, facts, graph, vector, policy: policyConfig, config, reranker });
  const compression = createCompressionEngine({ traces, summaries, facts, entities, config, memoryPolicy });
  const extractor = createFactExtractor({ entities, facts });
  const digest = createDigestEngine({ traces, summaries, emotion, goals: goalStore, feedback, scopeId: config.scope });
  const retention = createRetentionEngine({ traces });
  const growth = createGrowthEngine({ traces, feedback, selfStore, relationshipStore, audit, config });
  const reflect = createReflectEngine({ traces, summaries, encode, config });
  const autonomy = createAutonomyEngine({ initiativeStore, reflect, retrieve, working: workingStore, selfStore, scopeId: config.scope });

  async function reviewGraphCandidate(edge = {}) {
    if (!llmAdapter?.reviewEdge) return null;
    const review = await llmAdapter.reviewEdge({
      fromId: edge.fromId,
      toId: edge.toId,
      rel: edge.rel,
      confidence: Number(edge.metadata?.confidence ?? edge.weight ?? 0),
      evidence: edge.metadata?.evidence ?? edge.evidence ?? '',
      source: edge.sourceTraceId ?? edge.metadata?.sourceTraceId ?? '',
    });
    if (review) {
      audit.record?.({
        actor: 'self:edgeReview',
        action: 'edge.candidate.review',
        targetType: 'edge',
        targetId: edge.id,
        detail: {
          fromId: edge.fromId,
          toId: edge.toId,
          rel: edge.rel,
          decision: review.decision,
          confidence: review.confidence,
          reason: review.reason,
        },
      });
    }
    return review;
  }
  const qa = createQaEngine({ cortex: { search: (query, options) => search(query, options), searchAsync: (query, options) => searchAsync(query, options) }, llm: llmAdapter, reranker, limit: config.qa?.limit ?? 8, budget: config.qa?.budget ?? 3000 });
  const narrative = createNarrativeEngine({ traces, summaries });
  const consolidation = createConsolidationEngine({ db, traces, summaries, audit, llm: llmAdapter });
  const skills = createSkillEngine({ skills: skillsRepo, traces });
  const health = createHealthEngine({
    db, events, traces, facts, entities, summaries, feedback, skills: skillsRepo, jobs,
    identityStore, selfStore, config, cost,
    // Falls back to the in-memory last pass when maintain() changed nothing and
    // therefore wrote no audit row.
    maintainLast: () => lastMaintain,
  });
  const privacy = createPrivacyEngine({ db, traces, events, audit });

  function retrievalQuality({ scopeId = config.scope, phase = 'after', baseline = null } = {}) {
    const rows = db.prepare(`
      SELECT id, title, content FROM traces
      WHERE scope_id = ? AND state = 'active'
      ORDER BY importance DESC, recorded_at DESC LIMIT 8
    `).all(scopeId);
    const probes = rows.map((row) => {
      const title = String(row.title ?? '').trim();
      const content = String(row.content ?? '').replace(/^\s*(用户|user)\s*[：:]\s*/i, '').trim();
      const query = title && !/^会话\s*\d+\s*的对话$/.test(title) ? title.slice(0, 100) : content.slice(0, 100);
      return { id: row.id, query };
    }).filter((probe) => probe.query.length >= 4).slice(0, 6);
    if (probes.length < 5) return { ok: true, skipped: 'insufficient-samples', n: probes.length };
    let hits = 0;
    // 2026-12-06 三方复核（寒 P0-2）：这条自检本身走同步检索，配真嵌入时**没有向量**，
    // 于是演化守门看不见「语义退化」。这里把语义通道的真实状态一并报出去。
    let semantic = 'unknown';
    for (const probe of probes) {
      try {
        const result = retrieve.search(probe.query, { scopeId, limit: 5 });
        const vec = (result.trace?.sources ?? []).find((s) => s.source === 'vector');
        if (vec) semantic = vec.semantic ?? (vec.ok ? 'async' : 'unavailable');
        if (result.items.some((item) => item.id === probe.id)) hits += 1;
      } catch { /* one probe must not abort the guard */ }
    }
    const recall = hits / probes.length;
    const after = { n: probes.length, hits, recall: Math.round(recall * 1000) / 1000, semantic };
    if (phase === 'before') return { ok: true, ...after };
    if (baseline?.recall == null) return { ok: true, ...after, skipped: 'no-baseline' };
    return {
      ok: recall >= Math.max(0.4, baseline.recall - 0.25),
      ...after,
      baselineRecall: baseline.recall,
      threshold: Math.round(Math.max(0.4, baseline.recall - 0.25) * 1000) / 1000,
    };
  }

  const evolution = createEvolutionEngine({ policies, identityStore, skills: skillsRepo, health, growth, audit, guard: config.evolution ?? null, qualityGuard: retrievalQuality });
  const guardian = createGuardian({ db, config, events, traces, selfStore, identityStore, logger });
  const circuit = createCircuitBreaker({ threshold: config.circuitThreshold ?? 5, cooldownMs: config.circuitCooldownMs ?? 60_000 });
  const budget = createBudgetGuard({ maxCallsPerHour: config.maxCallsPerHour ?? 120, maxTokensPerHour: config.maxTokensPerHour ?? 120_000 });
  const developmentStore = createDevelopmentStore(db);
  const development = createDevelopmentEngine({
    traces, feedback, summaries, skills: skillsRepo, relationships: relationshipStore,
    growth, selfStore, audit, store: developmentStore,
  });
  const life = createLifeEngine({
    db, traces, reflect, development, working: workingStore, emotion, scopeId: config.scope,
    consolidation, narrative, features: config.features ?? {},
    selfName: config.persona?.selfName ?? '助手',
    userAddress: config.persona?.userAddress ?? '你',
    llm: llmAdapter ? (args) => llmAdapter.dream(args) : null,
    diaryLlm: llmAdapter ? (args) => llmAdapter.diary(args) : null,
    feelingLlm: llmAdapter ? (args) => llmAdapter.feeling(args) : null,
    webSearch: webSearch ? async (request = {}) => {
      try {
        const result = await webSearch(request);
        audit.record?.({
          actor: 'self:web',
          action: 'web.search',
          targetType: 'web',
          detail: {
            query: String(request.query ?? '').slice(0, 300),
            sources: (result?.sources ?? []).slice(0, 5).map((source) => String(source.url ?? '').slice(0, 500)),
          },
        });
        return result;
      } catch (error) {
        audit.record?.({
          actor: 'self:web',
          action: 'web.search.failed',
          targetType: 'web',
          detail: {
            query: String(request.query ?? '').slice(0, 300),
            error: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
    } : null,
  });
  const develop = createDevelopEngine({
    events, traces, facts, entities, encode, retrieve, selfStore, appraisalStore,
    initiativeStore, identityStore, relationshipStore, emotion, config,
    initiativePolicy: () => policies.active('initiative')?.config ?? null,
  });

  const runner = createJobRunner({
    queue: jobs,
    logger,
    handlers: {
      reflect: (payload) => {
        const now = Date.now();
        const windowDays = payload.windowDays ?? 1;
        return reflect.reflect({
          scopeId: payload.scopeId ?? config.scope,
          windowDays,
          maxSources: payload.maxSources ?? 8,
          force: payload.force === true,
          trigger: 'manual',
          evidence: collectEvidence(db, {
            scopeId: payload.scopeId ?? config.scope,
            sinceIso: new Date(now - Math.max(0.1, windowDays) * 86_400_000).toISOString(),
            untilIso: new Date(now + 60_000).toISOString(),
            externalFile: externalEvidenceFile,
          }),
        });
      },
    },
  });

  const llmFactTasks = new Set();
  const readOnlyScopes = new Set(Array.isArray(config.readOnlyScopes) ? config.readOnlyScopes : []);
  const scopeGrantStore = createScopeGrantStore(config.dataRoot);
  let scopeWriteGrants = new Map();

  function rebuildScopeGrants() {
    const persisted = scopeGrantStore.all();
    const revoked = new Set(persisted.revoked);
    const next = new Map();
    const entries = [...(Array.isArray(config.scopeWriteGrants) ? config.scopeWriteGrants : []), ...persisted.grants];
    for (const entry of entries) {
      const grant = typeof entry === 'string' ? entry : entry?.grant;
      const until = typeof entry === 'string' ? null : entry?.until ?? null;
      if (typeof grant !== 'string' || !grant.includes(':') || revoked.has(grant)) continue;
      next.set(grant, until ? Date.parse(until) : null);
    }
    scopeWriteGrants = next;
  }

  rebuildScopeGrants();

  function scopeWritable(scopeId, agentId = null, at = Date.now()) {
    const scope = String(scopeId ?? config.scope);
    if (!readOnlyScopes.has(scope)) return true;
    if (!agentId) return false;
    const key = `${scope}:${agentId}`;
    if (!scopeWriteGrants.has(key)) return false;
    const until = scopeWriteGrants.get(key);
    return until == null || until > at;
  }

  function scopeWritableById(kind, id, agentId = null) {
    const record = kind === 'working'
      ? workingStore.get(id)
      : kind === 'goal'
        ? goalStore.get(id)
        : kind === 'playbook'
          ? playbookRepo.get(id)
          : kind === 'trace'
            ? traces.get(id)
            : null;
    // Missing ids are left to the store's normal null/no-op behavior.
    if (!record) return true;
    return scopeWritable(record.scopeId, agentId);
  }

  const AUTO_TITLE_RE = /^会话\s*\d+\s*的对话$/;

  /**
   * Host capture used to stamp every trace with "会话 N 的对话", which made
   * recall lines unreadable. Derive a short title from the first meaningful
   * line instead, and keep a caller-provided title unless it is that stamp.
   */
  function deriveTitle(text) {
    const lines = String(text ?? '').split('\n');
    for (const line of lines) {
      const cleaned = line
        .replace(/^\s*(?:用户|助手|user|assistant)[：:]\s*/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (cleaned.length < 2) continue;
      if (isInjectedNoise(cleaned)) continue;
      if (/^\[?(?:truncated|…)\]?$/i.test(cleaned)) continue;
      // 2026-12-09 P3：按字形/词边界切，标题不再断在词中。
      return cutTitle(cleaned, 40);
    }
    return null;
  }

  function withReadableTitle(input = {}) {
    const text = String(input.text ?? input.content ?? '');
    const raw = typeof input.title === 'string' ? input.title.trim() : '';
    const injected = Boolean(raw) && isInjectedNoise(raw);
    // 2026-12-09 P3：调用方给的标题也要过注入闸。以前只要传了 title 就直接入库，
    // "Elapsed since the preceding…" 这种脏标题因此绕过了 encode 的 content 检查。
    if (raw && !injected && !AUTO_TITLE_RE.test(raw)) return input;
    const derived = deriveTitle(text);
    if (derived) return { ...input, title: derived };
    // 正文里也找不到可用标题时，宁可不写标题，也不把注入句落库。
    return injected ? { ...input, title: null } : input;
  }

  /** Recall is a retrieval practice: record it so DSR recency is not frozen.
   *  The interval grows with access count (spacing), so a hot memory is not
   *  written on every step and a cold one stays easy to pick up again. */
  function touchResults(result, limit = 3) {
    if (config.touchOnRecall === false) return 0;
    if (!Array.isArray(result?.items)) return 0;
    const baseMs = Math.max(0, Number(config.touchMinIntervalMs ?? 300_000));
    const maxMs = Math.max(baseMs, Number(config.touchMaxIntervalMs ?? 21_600_000));
    const now = Date.now();
    let touched = 0;
    for (const item of result.items.slice(0, Math.max(1, limit))) {
      if (!item?.id) continue;
      try {
        const current = traces.get(item.id);
        const last = current?.lastAccessAt ? Date.parse(current.lastAccessAt) : 0;
        const interval = touchInterval(current?.accessCount ?? 0, { baseMs, maxMs });
        if (last && now - last < interval) continue;
        traces.touch(item.id);
        touched += 1;
      } catch {
        /* access bookkeeping must never fail a recall */
      }
    }
    return touched;
  }

  function writeInternal(input = {}) {
    const scopeId = input.scopeId ?? config.scope;
    if (!scopeWritable(scopeId)) return { skipped: true, reason: 'scope-read-only', scopeId };
    const attachments = normalizeAttachments(input.attachments);
    // 2026-12-11（⑧ 句子结构）：原话单独存。转述留在 text，原话留在 metadata.quote，
    // 召回时原样以「」显示 —— 摘要不再冒充一手原话。
    //
    // 第二轮复审（淬）：quote 是新开的写入口，之前只压了空白 —— 密钥不脱敏、
    // 注入句式不标记、零宽/双向字符原样保留。现在它和正文走同一个 scanText：
    // 密钥替换成 [redacted:*]，注入句式并进 metadata.injection，不可见字符清掉。
    const rawQuote = typeof input.quote === 'string' ? input.quote : '';
    const quoteScan = rawQuote ? scanText(rawQuote) : null;
    const quote = quoteScan ? flattenInline(quoteScan.text, 2000) : '';
    const metadata = {
      ...(input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata) ? input.metadata : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(quote ? { quote } : {}),
      ...(quoteScan?.hasInjection ? { quoteInjection: true } : {}),
    };
    const result = encode.encode(withReadableTitle({
      ...input,
      scopeId,
      metadata,
      // 原话里有密钥 → 整条按 secret 处理（encode 只看正文的 scanned.hasSecret）。
      sensitivity: quoteScan?.hasSecret ? 'secret' : input.sensitivity,
    }));
    if (!result.skipped && config.features?.autoFacts === true && !Array.isArray(input.facts)) {
      try {
        result.autoFacts = extractor.extract({
          scopeId: input.scopeId ?? config.scope,
          text: input.text,
          traceId: result.trace?.id ?? null,
          eventId: result.event?.id ?? null,
          recordedAt: result.trace?.recordedAt ?? null,
          persona: config.persona,
        });
        if (config.features?.autoGraphCandidates === true || config.features?.graphCandidateAutoFacts === true) {
          const queued = [];
          for (const resolution of result.autoFacts.resolved ?? []) {
            const fact = resolution?.fact;
            if (!fact?.subjectId || !fact?.objectId || fact.status !== 'active') continue;
            try {
              const edge = edges.addCandidate({
                scopeId: input.scopeId ?? config.scope,
                fromId: fact.subjectId,
                toId: fact.objectId,
                rel: fact.predicate,
                weight: fact.confidence ?? 0.5,
                confidence: fact.confidence ?? 0.5,
                sourceEventId: result.event?.id ?? null,
                sourceTraceId: result.trace?.id ?? null,
                evidence: { autoFact: true, factId: fact.id ?? null },
              });
              queued.push(edge);
              audit.record?.({ actor: 'system', action: 'edge.candidate.auto', targetType: 'edge', targetId: edge.id, detail: { fromId: edge.fromId, toId: edge.toId, rel: edge.rel } });
            } catch {
              /* fail open per candidate */
            }
          }
          if (queued.length) result.edgeCandidates = [...(result.edgeCandidates ?? []), ...queued];
        }
      } catch {
        result.autoFacts = { candidates: [], resolved: [] };
      }
    }
    if (!result.skipped && config.features?.llmFacts === true && llmAdapter?.available?.() && !Array.isArray(input.facts)) {
      scheduleLlmFacts(result, input);
    }
    // Shared time is relationship too: a captured turn (not every recall, not
    // every read) nudges familiarity. Throttled to once per two hours so a busy
    // afternoon cannot inflate it, and it never touches trust/care.
    if (!result.skipped && input.source === 'host:turn') {
      const at = Date.now();
      if (at - lastFamiliarityBumpAt > 2 * 3_600_000) {
        lastFamiliarityBumpAt = at;
        try {
          relationshipStore.applyDelta(scopeId, targetResolver.canonical, { familiarityDelta: 0.002 }, { event: 'interaction:turn', at: new Date(at).toISOString() });
        } catch {
          /* the relationship nudge must never block capture */
        }
      }
    }
    // ── 2026-11-23 助手接线：每轮捕获后跑一次 appraisal，推动驱力/情绪 ──
    // 原来 host 捕获只调 write()（存 trace），从不调 develop.step()，所以
    // self_state 从没被真实对话推动过——appraisals 表空、驱力冻结在「某次手动调用」的残留值。
    // 这里在 trace 写完之后补一次 appraisal，不重编码（不重复写 trace）。
    if (!result.skipped) {
      try {
        const at = input.now ?? Date.now();
        // 2026-11-23 助手修：之前 recentTexts 传的是空数组，estimateNovelty 里
        // 「空数组 → 直接返回 0.8」，导致每轮 novelty 恒为 0.8、curiosity 每轮
        // +0.14，三句话就封顶。这里从 traces 取最近 20 条真实文本作对照（排除本轮自己），
        // 让 novelty 有真实基线：说过的话再说不算新，新话题才算新。
        let recentTexts = [];
        try {
          if (typeof traces.recentTexts === 'function') {
            // 2026-12-05 助手：只取 text，不构造 21 个完整对象（CPU profile 里这条占写入 43%）。
            recentTexts = traces.recentTexts(scopeId, { limit: 20, excludeId: result.trace?.id ?? null })
              .filter(Boolean);
          } else {
            const recent = traces.list?.({ scopeId, limit: 21 }) ?? [];
            recentTexts = recent
              .filter((t) => t && t.id !== result.trace?.id)
              // rowToTrace 的正文列叫 content，不叫 text —— 写 text 会静默得到空串
              .map((t) => String(t.content ?? ''))
              .filter(Boolean)
              .slice(-20);
          }
        } catch {
          recentTexts = [];
        }
        const appraised = defaultAppraise(String(input.text ?? ''), {
          actor: input.actor ?? 'user',
          goals: [],
          identity: identityStore?.active?.(scopeId)?.content?.narrative ?? '',
          recentTexts,
          relationship: relationshipStore?.ensure?.(scopeId, targetResolver.canonical) ?? null,
          selfState: selfStore.get(scopeId),
        });
        // 2026-11-23 助手修：原来只传 { at }，elapsedHours 默认 0，driftDrives() 等于没跑——
        // 驱力只涨不落，一满就永远满。这里按「上次更新到现在过了多久」传真实小时数，
        // 让每次评估前先按半衰期往回漂移一点，再加新 delta。
        const before = selfStore.get(scopeId);
        const elapsedHours = before?.updatedAt
          ? Math.max(0, (at - Date.parse(before.updatedAt)) / 3_600_000)
          : 0;
        selfStore.applyAppraisal(scopeId, appraised, {
          at,
          elapsedHours,
          designMode,
          floors: { coherence: config.selfDesign?.floorCoherence ?? 0.3, safety: config.selfDesign?.floorSafety ?? 0.2 },
        });
        appraisalStore?.record?.(scopeId, appraised, {
          eventId: result.event?.id ?? null,
          traceId: result.trace?.id ?? null,
          at: new Date(at).toISOString(),
        });
      } catch {
        /* appraisal 失败不能影响捕获 */
      }
    }
    return result;
  }

  function scheduleLlmFacts(result, input) {
    const task = new Promise((resolve) => setImmediate(resolve)).then(async () => {
      const scopeId = input.scopeId ?? config.scope;
      const extracted = await extractFactsWithLlm({ llm: llmAdapter, text: input.text });
      if (!extracted.candidates.length) return;
      const seenPredicate = new Set();
      for (const candidate of extracted.candidates) {
        const key = `${candidate.subject}|${candidate.predicate}`;
        if (seenPredicate.has(key)) continue;
        seenPredicate.add(key);
        try {
          const subject = entities.upsert({ scopeId, name: candidate.subject });
          const object = entities.upsert({ scopeId, name: candidate.object });
          facts.resolve({
            scopeId,
            subjectId: subject.id,
            predicate: candidate.predicate,
            objectId: object.id,
            validFrom: result.trace?.recordedAt,
            recordedAt: result.trace?.recordedAt,
            confidence: candidate.confidence,
            sourceEventId: result.event?.id ?? null,
            evidence: [{ eventId: result.event?.id ?? null, traceId: result.trace?.id ?? null, weight: candidate.confidence, text: candidate.object }],
          });
        } catch {
          /* one bad candidate must not poison the rest */
        }
      }
      audit.record?.({ actor: 'llm', action: 'fact.llm_extract', targetType: 'trace', targetId: result.trace?.id ?? null, detail: { candidates: extracted.candidates.length } });
    }).catch(() => null);
    llmFactTasks.add(task);
    task.finally(() => llmFactTasks.delete(task));
  }

  async function flushLlmFacts() {
    await Promise.allSettled([...llmFactTasks]);
  }

  function write(input = {}) {
    const started = Date.now();
    // 2026-12-05 助手：单条写以前是裸的（writeMany 有事务、write 没有），
    // 一次 writeInternal 要动 traces/FTS/embeddings/events/audit 五张表，
    // 中途崩就留下"有痕迹没索引"。现在包一层，嵌套由 transaction() 的计数处理。
    const result = transaction(db, () => writeInternal(input));
    metrics.inc(result.skipped ? 'writes.skipped' : 'writes.created');
    metrics.observe('write.ms', Date.now() - started);
    return result;
  }

  function writeMany(inputs = [], { chunkSize = 200 } = {}) {
    const items = Array.isArray(inputs) ? inputs : [];
    const results = [];
    const size = Math.max(1, Math.min(1000, Number(chunkSize) || 200));
    for (let index = 0; index < items.length; index += size) {
      const chunk = items.slice(index, index + size);
      const chunkResults = [];
      const started = Date.now();
      transaction(db, () => {
        for (const item of chunk) chunkResults.push(writeInternal(item));
      });
      for (const result of chunkResults) metrics.inc(result.skipped ? 'writes.skipped' : 'writes.created');
      metrics.observe('write.ms', Date.now() - started);
      results.push(...chunkResults);
    }
    return results;
  }

  async function searchAsync(query, options = {}) {
    const started = Date.now();
    if (!options.noBudget && !budget.allow(1)) {
      return { query, intent: 'fact', scopeId: options.scopeId ?? config.scope, items: [], budget: { used: 0, total: 0 }, trace: { elapsedMs: 0, candidates: 0, selected: 0, dropped: 0, sources: [], blocked: 'budget' }, at: new Date().toISOString() };
    }
    if (!circuit.allow()) {
      return { query, intent: 'fact', scopeId: options.scopeId ?? config.scope, items: [], budget: { used: 0, total: 0 }, trace: { elapsedMs: 0, candidates: 0, selected: 0, dropped: 0, sources: [], blocked: 'circuit' }, at: new Date().toISOString() };
    }
    try {
      const parsed = parseQuery(query);
      const result = await retrieve.searchAsync(parsed.text || String(query ?? ''), {
        ...options,
        filters: options.filters ?? parsed.filters,
        scopeId: options.scopeId ?? config.scope,
      });
      if (!options.noBudget) budget.spend(1);
      circuit.success();
      touchResults(result);
      metrics.inc('search.calls');
      metrics.inc('search.hits', result.items.length);
      metrics.observe('search.ms', Date.now() - started);
      return result;
    } catch (error) {
      circuit.failure();
      metrics.inc('search.errors');
      throw error;
    }
  }
  function search(query, options = {}) {
    const started = Date.now();
    const blocked = (reason) => {
      metrics.inc(`search.blocked.${reason}`);
      return {
        query, intent: 'fact', scopeId: options.scopeId ?? config.scope, items: [],
        budget: { used: 0, total: 0 },
        trace: { elapsedMs: 0, candidates: 0, selected: 0, dropped: 0, sources: [], blocked: reason },
        at: new Date().toISOString(),
      };
    };
    if (!options.noBudget && !budget.allow(1)) return blocked('budget');
    if (!circuit.allow()) return blocked('circuit');
    try {
      const parsed = parseQuery(query);
      const result = retrieve.search(parsed.text || String(query ?? ''), {
        ...options,
        filters: options.filters ?? parsed.filters,
        scopeId: options.scopeId ?? config.scope,
      });
      if (!options.noBudget) budget.spend(1);
      circuit.success();
      touchResults(result);
      metrics.inc('search.calls');
      metrics.inc('search.hits', result.items.length);
      metrics.observe('search.ms', Date.now() - started);
      return result;
    } catch (error) {
      circuit.failure();
      metrics.inc('search.errors');
      throw error;
    }
  }

  // Reviving on read is meant to be a quiet exception, not a way to undo every
  // archive: at most a few per day, then reads fall back to read-only.
  const REVIVE_PER_DAY = 3;
  function reviveBudget() {
    // Count with SQL over the whole 24h window. Reading audit.list() without a
    // target id returns the newest 200 rows overall, so a busy log (hundreds of
    // dream.run rows a day) silently shortened "24 hours" to a couple of hours.
    const since = new Date(Date.now() - 86_400_000).toISOString();
    try {
      const row = db.prepare("SELECT COUNT(*) AS c FROM audit WHERE action = 'trace.revive' AND at >= ?").get(since);
      const used = Number(row?.c ?? 0);
      return Math.max(0, REVIVE_PER_DAY - used);
    } catch {
      return 0;
    }
  }

  function get(id, { revive = false } = {}) {
    const trace = traces.get(id);
    if (!trace) return null;
    // Reading an archived memory is evidence that it is still wanted: bring it
    // back (unless it was folded into another trace by a merge, where the body
    // now lives elsewhere, or the daily revive budget is spent).
    if (revive && trace.state === 'archived' && trace.compression !== 'merged' && reviveBudget() > 0) {
      try {
        traces.update(id, { state: 'active' });
        audit.record?.({ actor: 'system', action: 'trace.revive', targetType: 'trace', targetId: id, detail: { reason: 'read' } });
      } catch {
        /* revival is best-effort; reading must not fail because of it */
      }
      return traces.get(id);
    }
    return trace;
  }

  function timeline(options = {}) {
    return retrieve.timeline({ ...options, scopeId: options.scopeId ?? config.scope });
  }

  function recentTimeline({ scopeId = config.scope, limit = 20 } = {}) {
    const rows = db.prepare(`
      SELECT id, title, kind, content, importance, recorded_at
      FROM traces WHERE scope_id = ? AND state = 'active'
      ORDER BY recorded_at DESC LIMIT ?
    `).all(scopeId, Math.max(1, Math.min(100, Number(limit) || 20)));
    return {
      items: rows.map((row) => ({
        id: row.id,
        title: row.title || String(row.content ?? '').slice(0, 50) || row.kind,
        snippet: String(row.content ?? '').replace(/\s+/g, ' ').slice(0, 180),
        recordedAt: row.recorded_at,
        kind: row.kind,
        layer: row.kind === 'reflection' ? 'L5' : 'L2',
        importance: Number(row.importance ?? 0),
        isAnchor: false,
      })),
    };
  }

  function self(scopeId = config.scope) {
    const identity = identityStore.active(scopeId);
    const identityText = identity ? `${identity.content.narrative}\n${(identity.content.values ?? []).join('、')}\n${(identity.content.boundaries ?? []).join('、')}` : '';
    return {
      self: selfStore.get(scopeId),
      identity,
      relationships: relationshipStore.list(scopeId),
      intentions: initiativeStore.pending(scopeId),
      // 2026-12-04：工作记忆按道各取，否则工程待办（优先级高、更新频繁）会占满 20 条，
      // self/life 道即使有空预算也无米下锅。
      working: [
        ...workingStore.list({ scopeId, lane: 'self', limit: 8 }),
        ...workingStore.list({ scopeId, lane: 'life', limit: 8 }),
        ...workingStore.list({ scopeId, lane: 'work', limit: 8 }),
      ],
      goals: goalStore.list({ scopeId, status: 'active', limit: 20 }),
      // Active/trial skills must be visible to the model, otherwise they are
      // created and never used (last_used_at stayed NULL for 19 days).
      skills: [
        ...skillsRepo.list({ scopeId, state: 'active', limit: 3 }),
        ...skillsRepo.list({ scopeId, state: 'trial', limit: 2 }),
        ...skillsRepo.list({ scopeId, state: 'candidate', limit: 4 }),
      ].slice(0, 9),
      emotion: emotion.text(),
      calibration: growth.calibration({ scopeId }),
      capacity: {
        identityBudget: config.identityBudget,
        identityTokens: estimateTokens(identityText),
        // 2026-12-04：工作记忆分道后的真实值（面板不能再说 700/1600 这种旧数）
        workingBudget: (config.workingBudgetSelf ?? 400) + (config.workingBudgetLife ?? 250),
        workingBudgetSelf: config.workingBudgetSelf ?? 400,
        workingBudgetLife: config.workingBudgetLife ?? 250,
        workingBudgetWork: config.workingBudgetWork ?? 800,
        contextBudget: config.contextBudget,
        promptBudget: config.promptBudget ?? 2400,
        tiers: DEFAULT_TIER_BUDGETS,
        resultLimit: config.resultLimit,
        ftsLimit: config.ftsLimit,
        valuesLimit: 20,
        boundariesLimit: 30,
      },
    };
  }

  let memoryEditEnabled = false;
  let memoryEditChangedAt = null;

  function memoryEditState() {
    return { enabled: memoryEditEnabled, changedAt: memoryEditChangedAt };
  }

  function setMemoryEdit(enabled) {
    memoryEditEnabled = enabled === true;
    memoryEditChangedAt = new Date().toISOString();
    audit.record?.({
      actor: 'user',
      action: memoryEditEnabled ? 'memory.edit.unlock' : 'memory.edit.lock',
      targetType: 'memory',
      targetId: config.scope,
      detail: {},
    });
    return memoryEditState();
  }

  function memoryDays({ limit = 60, scopeId = config.scope } = {}) {
    const count = Math.max(1, Math.min(365, Number(limit) || 60));
    const traceDays = db.prepare("SELECT date(recorded_at, 'localtime') AS day, COUNT(*) AS count FROM traces WHERE scope_id = ? GROUP BY day ORDER BY day DESC LIMIT ?").all(scopeId, count);
    const emotionDays = db.prepare("SELECT date(at, 'localtime') AS day, COUNT(*) AS count FROM emotion_events WHERE scope_id = ? GROUP BY day ORDER BY day DESC LIMIT ?").all(scopeId, count);
    const map = new Map();
    for (const row of traceDays) map.set(row.day, { date: row.day, work: Number(row.count), emotion: 0 });
    for (const row of emotionDays) {
      const day = map.get(row.day) ?? { date: row.day, work: 0, emotion: 0 };
      day.emotion = Number(row.count);
      map.set(row.day, day);
    }
    return [...map.values()].filter((day) => day.date).sort((a, b) => b.date.localeCompare(a.date)).slice(0, count);
  }

  function memoryDay({ date, scopeId = config.scope, limit = 600 } = {}) {
    const value = String(date ?? '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error('date must be YYYY-MM-DD');
    const start = new Date(`${value}T00:00:00`).toISOString();
    const end = new Date(new Date(`${value}T00:00:00`).getTime() + 86_400_000).toISOString();
    const cap = Math.max(1, Math.min(2000, Number(limit) || 600));
    const traceRows = db.prepare('SELECT * FROM traces WHERE scope_id = ? AND recorded_at >= ? AND recorded_at < ? ORDER BY recorded_at ASC LIMIT ?').all(scopeId, start, end, cap);
    const emotionRows = db.prepare('SELECT * FROM emotion_events WHERE scope_id = ? AND at >= ? AND at < ? ORDER BY at ASC LIMIT ?').all(scopeId, start, end, cap);
    const factRows = db.prepare('SELECT id, subject_id, predicate, object_id, object_literal, confidence, status, recorded_at FROM facts WHERE scope_id = ? AND recorded_at >= ? AND recorded_at < ? ORDER BY recorded_at ASC LIMIT ?').all(scopeId, start, end, cap);
    const summaryRows = db.prepare('SELECT id, level, content, coverage, created_at FROM summaries WHERE scope_id = ? AND created_at >= ? AND created_at < ? ORDER BY created_at ASC LIMIT ?').all(scopeId, start, end, cap);
    const diaryRows = db.prepare('SELECT id, text, mood, source, at FROM diary_entries WHERE scope_id = ? AND at >= ? AND at < ? ORDER BY at ASC LIMIT ?').all(scopeId, start, end, cap);
    const dreamRows = db.prepare('SELECT id, text, source_count, model, at FROM dreams WHERE scope_id = ? AND at >= ? AND at < ? ORDER BY at ASC LIMIT ?').all(scopeId, start, end, cap);
    const json = (value, fallback) => { try { return JSON.parse(value); } catch { return fallback; } };
    return {
      date: value,
      scopeId,
      emotion: emotionRows.map((row) => ({
        id: row.id, at: row.at, target: row.target, source: row.source, text: row.text,
        emotions: json(row.emotions_json, []),
      })),
      work: {
        traces: traceRows.map((row) => ({
          id: row.id, kind: row.kind, title: row.title, content: row.content,
          summary: row.summary, tags: json(row.tags_json, []), importance: Number(row.importance),
          recordedAt: row.recorded_at, state: row.state, source: row.source,
        })),
        facts: factRows.map((row) => ({
          id: row.id, subjectId: row.subject_id, predicate: row.predicate,
          objectId: row.object_id, objectLiteral: row.object_literal,
          confidence: Number(row.confidence), status: row.status, recordedAt: row.recorded_at,
        })),
        summaries: summaryRows.map((row) => ({ id: row.id, level: row.level, content: row.content, coverage: row.coverage, createdAt: row.created_at })),
        diary: diaryRows.map((row) => ({ id: row.id, text: row.text, mood: row.mood, source: row.source, at: row.at })),
        dreams: dreamRows.map((row) => ({ id: row.id, text: row.text, sourceCount: row.source_count, model: row.model, at: row.at })),
      },
      counts: {
        emotion: emotionRows.length,
        traces: traceRows.length,
        facts: factRows.length,
        summaries: summaryRows.length,
        diary: diaryRows.length,
        dreams: dreamRows.length,
      },
    };
  }

  function updateMemoryTrace({ id, title, content, tags, summary } = {}) {
    if (!memoryEditEnabled) throw new Error('memory edit is locked');
    const current = traces.get(id);
    if (!current) throw new Error(`trace not found: ${id}`);
    const patch = {};
    if (title != null) patch.title = String(title).slice(0, 240);
    if (content != null) patch.content = String(content).slice(0, 20_000);
    if (summary != null) patch.summary = String(summary).slice(0, 4_000);
    if (Array.isArray(tags)) patch.tags = tags.map(String).filter(Boolean).slice(0, 40);
    const updated = traces.update(id, patch);
    audit.record?.({
      actor: 'user',
      action: 'memory.trace.edit',
      targetType: 'trace',
      targetId: id,
      detail: { changed: Object.keys(patch), previous: { title: current.title, content: current.content, summary: current.summary, tags: current.tags } },
    });
    return updated;
  }

  // 2026-11-27 副脑配套：只改元数据（tags / importance），不碰 title/content/summary。
  // 不走 memoryEditEnabled 锁——那把锁是防内容篡改的；元数据打标可回滚、有审计，
  // 而且副脑只会「建议」，真正写回由主脑调用。
  function retagMemory({ id, tags, importance } = {}) {
    const current = traces.get(id);
    if (!current) throw new Error(`trace not found: ${id}`);
    const patch = {};
    if (Array.isArray(tags)) {
      patch.tags = tags.map(String).map((t) => t.trim()).filter(Boolean).slice(0, 20);
    }
    if (importance != null) {
      const value = Number(importance);
      if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error('importance must be a number in [0,1]');
      patch.importance = value;
    }
    if (Object.keys(patch).length === 0) return current;
    if (!scopeWritable(current.scopeId)) throw new Error('scope-read-only');
    const updated = traces.update(id, patch);
    audit.record?.({
      actor: 'self',
      action: 'memory.trace.retag',
      targetType: 'trace',
      targetId: id,
      detail: {
        changed: Object.keys(patch),
        previous: { tags: current.tags, importance: current.importance },
      },
    });
    return updated;
  }

  function updateMemoryEmotion({ id, text, target } = {}) {
    if (!memoryEditEnabled) throw new Error('memory edit is locked');
    const current = db.prepare('SELECT * FROM emotion_events WHERE id = ? AND scope_id = ?').get(id, config.scope);
    if (!current) throw new Error(`emotion event not found: ${id}`);
    const nextText = text == null ? current.text : String(text).slice(0, 10_000);
    const nextTarget = target == null ? current.target : String(target).slice(0, 120);
    db.prepare('UPDATE emotion_events SET text = ?, target = ? WHERE id = ?').run(nextText, nextTarget, id);
    audit.record?.({
      actor: 'user',
      action: 'memory.emotion.edit',
      targetType: 'emotion',
      targetId: id,
      detail: { previous: { text: current.text, target: current.target }, next: { text: nextText, target: nextTarget } },
    });
    return { id, text: nextText, target: nextTarget, at: current.at };
  }

  function reviewIntentions({ at = Date.now() } = {}) {
    const developmentReport = development.evaluate({ scopeId: config.scope, now: at });
    const selfState = selfStore.get(config.scope);
    const recent = initiativeStore.recent(config.scope, { now: at, hours: 24, limit: 100 });
    const selected = selectIntentions({
      selfState,
      appraisal: null,
      pendingQuestions: 0,
      unresolvedDisputes: 0,
      lastConsolidationAt: null,
      store: initiativeStore,
      scopeId: config.scope,
      now: at,
      recent,
      policy: DEFAULT_INITIATIVE_POLICY,
    });
    const identity = identityStore.active(config.scope);
    const coreHighlights = traces.listSince(config.scope, new Date(at - 30 * 86400000).toISOString(), { limit: 200 })
      .filter((trace) => trace.kind !== 'reflection')
      .sort((a, b) => Number(b.importance) - Number(a.importance))
      .slice(0, 5)
      .map((trace) => ({ id: trace.id, title: trace.title || String(trace.content ?? '').slice(0, 80), importance: trace.importance }));
    let review = selected;
    if (review.length === 0) {
      const existing = initiativeStore.pending(config.scope, { now: at, limit: 20 })
        .find((item) => item.payload?.topic === '1.5h-review');
      review = existing ? [existing] : [initiativeStore.insert({
        kind: 'question',
        priority: 0.48,
        reason: '1.5 小时复盘：人设、核心记忆与情感状态需要重新对齐',
        payload: {
          topic: '1.5h-review',
          identityVersion: identity?.version ?? null,
          emotion: emotion.text(),
          maturity: developmentReport.maturity,
          stage: developmentReport.stage,
          coreHighlights,
        },
        createdAt: new Date(at).toISOString(),
        dueAt: new Date(at + 90 * 60_000).toISOString(),
        expiresAt: new Date(at + 6 * 60 * 60_000).toISOString(),
      }, { scopeId: config.scope })];
    }
    audit.record?.({
      actor: 'self:review',
      action: 'intention.review',
      targetType: 'self',
      targetId: config.scope,
      detail: {
        maturity: developmentReport.maturity,
        stage: developmentReport.stage,
        coreHighlights: coreHighlights.map((item) => item.title),
        intentions: review.map((item) => ({ id: item.id, kind: item.kind, reason: item.reason })),
      },
    });
    return { at: new Date(at).toISOString(), development: developmentReport, intentions: review };
  }

  const SUMMON_STOPWORDS = new Set([
    '工作', '记忆', '今天', '现在', '我们', '你们', '他们', '可以', '什么', '一个', '没有',
    '自己', '这个', '那个', '还是', '就是', '因为', '所以', '然后', '如果', '但是', '不是',
    '只是', '这样', '时候', '东西', '事情', '帮我', '整理', '一下', '昨天', '最近', '看看',
    '记得', '知道', '怎样', '如何', '为什么', '需要', '应该', '已经', '还在', '有点', '真的',
    '比较', '很多', '这些', '那些', '一起', '进行', '目前', '现在', '里面', '上面', '下面',
    'the', 'and', 'for', 'with', 'that', 'this', 'you', 'are', 'from', 'have', 'not',
  ]);

  function summonTriggers(text, extra = []) {
    const value = String(text ?? '');
    const quoted = [...value.matchAll(/[「“"]([^」”"]{2,24})[」”"]/g)].map((match) => match[1]);
    const words = value.match(/[\p{Script=Han}]{2,8}|[A-Za-z0-9_]{3,24}/gu) ?? [];
    const candidates = [...extra.map(String), ...quoted, ...words]
      .map((item) => String(item).trim())
      .filter((item) => item.length >= 2 && !SUMMON_STOPWORDS.has(item.toLowerCase()));
    return [...new Set(candidates)].slice(0, 24);
  }

  function localDay(value) {
    const date = value ? new Date(value) : new Date();
    if (Number.isNaN(date.getTime())) return new Date().toISOString().slice(0, 10);
    return date.toLocaleDateString('en-CA');
  }

  function mergeSummonVolumes({ scopeId = config.scope } = {}) {
    const cards = summons.listCards({ scopeId, limit: 1000 });
    const groups = new Map();
    for (const card of cards) {
      const key = `${card.side}|${card.category ?? '未分类'}|${card.day}`;
      const group = groups.get(key) ?? [];
      group.push(card);
      groups.set(key, group);
    }
    let volumes = 0;
    for (const group of groups.values()) {
      const first = group[0];
      const sideLabel = first.side === 'left' ? '左脑 · 情感' : '右脑 · 工作';
      const title = `${sideLabel} · ${first.category ?? '未分类'} · ${first.day}`;
      const index = group.slice(0, 40).map((card) => `- ${card.title}`).join('\n');
      const representatives = [...group]
        .sort((a, b) => Number(b.importance) - Number(a.importance))
        .slice(0, 5);
      const content = representatives.map((card) => {
        const firstSentence = String(card.content ?? '').split(/[。！？\n]/).find((sentence) => sentence.trim()) ?? '';
        return `## ${card.title}\n${firstSentence.trim().slice(0, 500)}`;
      }).join('\n\n');
      summons.upsertVolume({
        scopeId,
        side: first.side,
        title,
        category: first.category ?? null,
        index,
        content,
        cardIds: group.map((card) => card.id),
        periodStart: `${first.day}T00:00:00.000Z`,
        periodEnd: `${first.day}T23:59:59.999Z`,
      });
      volumes += 1;
    }
    return { cards: cards.length, volumes };
  }

  const summonSourceAt = new Map();

  function rebuildSummonBook({ scopeId = config.scope, incremental = false } = {}) {
    const latest = {
      emotion: db.prepare('SELECT MAX(at) AS at FROM emotion_events WHERE scope_id = ?').get(scopeId)?.at ?? null,
      fact: db.prepare('SELECT MAX(recorded_at) AS at FROM facts WHERE scope_id = ?').get(scopeId)?.at ?? null,
      trace: db.prepare('SELECT MAX(recorded_at) AS at FROM traces WHERE scope_id = ?').get(scopeId)?.at ?? null,
    };
    const since = summonSourceAt.get(scopeId) ?? null;
    if (incremental && since) {
      const unchanged = Object.entries(latest).every(([kind, at]) => !at || String(at) <= String(since[kind] ?? ''));
      if (unchanged) return { skipped: true, emotions: 0, facts: 0, traces: 0, merged: null };
    }
    const emotionSince = incremental && since?.emotion ? since.emotion : null;
    const factSince = incremental && since?.fact ? since.fact : null;
    const traceSince = incremental && since?.trace ? since.trace : null;
    const emotions = db.prepare(`SELECT * FROM emotion_events WHERE scope_id = ?${emotionSince ? ' AND at > ?' : ''} ORDER BY at DESC LIMIT 1000`).all(scopeId, ...(emotionSince ? [emotionSince] : []));
    for (const row of emotions) {
      const parsed = (() => { try { return JSON.parse(row.emotions_json); } catch { return []; } })();
      const labels = parsed.map((item) => item.name).filter(Boolean);
      summons.upsertCard({
        scopeId,
        side: 'left',
        title: `${labels.slice(0, 2).join(' / ') || '情感'} · ${row.target ?? '用户'}`,
        content: row.text,
        triggers: summonTriggers(row.text, labels),
        category: labels[0] ?? '情感',
        sourceKind: 'emotion',
        sourceId: row.id,
        day: localDay(row.at),
        importance: Math.min(1, 0.55 + labels.length * 0.08),
      });
    }
    const facts = db.prepare(`
      SELECT f.id, f.subject_id, f.predicate, f.object_id, f.object_literal,
             f.confidence, f.recorded_at, s.name AS subject_name, o.name AS object_name
      FROM facts f
      LEFT JOIN entities s ON s.id = f.subject_id
      LEFT JOIN entities o ON o.id = f.object_id
      WHERE f.scope_id = ? AND f.status = 'active' AND f.confidence >= 0.65${factSince ? ' AND f.recorded_at > ?' : ''}
      ORDER BY f.recorded_at DESC LIMIT 500
    `).all(scopeId, ...(factSince ? [factSince] : []));
    for (const fact of facts) {
      const title = `${fact.subject_name || fact.subject_id} ${fact.predicate} ${fact.object_literal || fact.object_name || fact.object_id || ''}`.trim();
      summons.upsertCard({
        scopeId,
        side: 'right',
        title,
        content: title,
        triggers: summonTriggers(title),
        category: 'fact',
        sourceKind: 'fact',
        sourceId: fact.id,
        day: localDay(fact.recorded_at),
        importance: Number(fact.confidence ?? 0.7),
      });
    }
    const traces = db.prepare(`
      SELECT * FROM traces WHERE scope_id = ?
        AND (kind IN ('decision', 'reflection', 'identity') OR importance >= 0.6)${traceSince ? ' AND recorded_at > ?' : ''}
      ORDER BY recorded_at DESC LIMIT 800
    `).all(scopeId, ...(traceSince ? [traceSince] : []));
    for (const row of traces) {
      const tags = (() => { try { return JSON.parse(row.tags_json); } catch { return []; } })();
      const content = String(row.content ?? '');
      const fallbackTitle = content.split(/\n/).map((line) => line.replace(/^\s*(用户|助手|assistant|user)[：:]\s*/i, '').trim()).find(Boolean) ?? '';
      const title = /^会话\s*\d+\s*的对话/.test(String(row.title ?? ''))
        ? fallbackTitle.slice(0, 60)
        : (row.title || fallbackTitle.slice(0, 60) || '工作记忆');
      summons.upsertCard({
        scopeId,
        side: 'right',
        title,
        content: String(row.content ?? '').slice(0, 20_000),
        triggers: summonTriggers(`${row.title ?? ''} ${row.content ?? ''}`, tags),
        category: row.kind || 'work',
        sourceKind: 'trace',
        sourceId: row.id,
        day: localDay(row.recorded_at),
        importance: Number(row.importance ?? 0.5),
      });
    }
    const merged = mergeSummonVolumes({ scopeId });
    summonSourceAt.set(scopeId, latest);
    audit.record?.({ actor: 'self:summon', action: 'summon.rebuild', targetType: 'summon', targetId: scopeId, detail: { incremental, emotions: emotions.length, facts: facts.length, traces: traces.length, ...merged } });
    return { incremental, emotions: emotions.length, facts: facts.length, traces: traces.length, ...merged };
  }

  function summonBook({ date = null, scopeId = config.scope } = {}) {
    const day = date || localDay(new Date());
    const cards = summons.listCards({ scopeId, day, limit: 1000 });
    return {
      date: day,
      left: cards.filter((card) => card.side === 'left'),
      right: cards.filter((card) => card.side === 'right'),
      volumes: summons.listVolumes({ scopeId, limit: 100 }),
      days: [...new Set(summons.listCards({ scopeId, limit: 1000 }).map((card) => card.day))].sort().reverse(),
    };
  }

  function matchSummonCards({ text = '', maxCards = 3, maxChars = 900, scopeId = config.scope } = {}) {
    const query = String(text ?? '').trim();
    if (!query) return { cards: [], block: '' };
    const allCards = summons.listCards({ scopeId, limit: 1000 });
    const selected = rankSummonCards(allCards, {
      query,
      maxCards,
      // Dropping a displaced card is expected, but it should be countable rather
      // than invisible — a stuck card block looked identical to a healthy one.
      onDrop: () => metrics.inc('summon.drop'),
    });
    const { lines } = renderSummonLines(selected, { maxChars, estimateTokens });
    return {
      cards: selected.map((entry) => ({ id: entry.card.id, side: entry.card.side, title: entry.card.title, score: entry.score, hits: entry.hits })),
      block: selected.length ? lines.join('\n') : '',
    };
  }

  function summarizeEntityName(name) {
    const value = String(name ?? '').trim();
    if (value.length < 2 || value.length > 16) return false;
    if (/^ent_|[\r\n]/.test(value)) return false;
    if (/^[：:→、，。；;（）()\s]+$/.test(value)) return false;
    if (/^(还|现|只|但|这|那|它|他|她|的|了|是|在|有|我|你|工作|记忆|这个|那个)$/.test(value)) return false;
    return true;
  }

  async function labelEntities({ scopeId = config.scope, limit = 3 } = {}) {
    if (!llmAdapter?.complete) return { updated: [], skipped: 'no-llm-adapter' };
    const rows = entities.list({ scopeId, limit: 500 })
      .filter((entity) => !summarizeEntityName(entity.name))
      .slice(0, Math.max(1, Math.min(10, Number(limit) || 3)));
    const updated = [];
    for (const entity of rows) {
      const linkedFacts = db.prepare(`
        SELECT predicate, object_literal, object_id FROM facts
        WHERE scope_id = ? AND (subject_id = ? OR object_id = ?)
        ORDER BY updated_at DESC LIMIT 5
      `).all(scopeId, entity.id, entity.id);
      const evidence = linkedFacts.map((fact) => `${fact.predicate} ${fact.object_literal ?? fact.object_id ?? ''}`).join('；');
      const raw = await llmAdapter.complete({
        system: '你在整理记忆图谱实体名。只输出 JSON：{"name":"2-12字中文短名","confidence":0到1,"reason":"一句话"}。名字必须具体，不能是句子、ID、单字或泛词；证据不足就低置信。',
        prompt: `实体原值：${entity.name}\n类型：${entity.type}\n关联事实：${evidence || '无更多上下文'}`,
        maxTokens: 160,
        temperature: 0.2,
        purpose: 'cortex-entity-name',
      }).catch(() => null);
      if (!raw) continue;
      try {
        const match = raw.match(/\{[\s\S]*\}/);
        if (!match) continue;
        const parsed = JSON.parse(match[0]);
        const name = String(parsed.name ?? '').trim();
        const confidence = Number(parsed.confidence ?? 0);
        if (confidence < 0.6 || !summarizeEntityName(name)) continue;
        db.prepare('UPDATE entities SET name = ?, updated_at = ? WHERE id = ?').run(name, new Date().toISOString(), entity.id);
        audit.record?.({ actor: 'self:entity-label', action: 'entity.rename', targetType: 'entity', targetId: entity.id, detail: { from: entity.name, to: name, confidence, reason: parsed.reason ?? '' } });
        updated.push({ id: entity.id, from: entity.name, to: name, confidence });
      } catch { /* skip malformed proposal */ }
    }
    return { updated, count: updated.length, scanned: rows.length };
  }

  function diagnostics({ scopeId = config.scope } = {}) {
    const report = health.audit({ scopeId });
    const disputes = db.prepare(`
      SELECT f.id, f.subject_id, f.predicate, f.object_id, f.object_literal,
             f.confidence, f.recorded_at, e.name AS subject_name
      FROM facts f LEFT JOIN entities e ON e.id = f.subject_id
      WHERE f.scope_id = ? AND f.status = 'disputed'
      ORDER BY f.recorded_at DESC LIMIT 30
    `).all(scopeId).map((row) => ({
      id: row.id,
      subjectId: row.subject_id,
      subject: row.subject_name || row.subject_id,
      predicate: row.predicate,
      objectId: row.object_id,
      objectLiteral: row.object_literal,
      confidence: Number(row.confidence),
      recordedAt: row.recorded_at,
    }));
    const skillList = skillsRepo.list({ scopeId, limit: 100 });
    return {
      scopeId,
      score: report.score,
      issues: report.issues ?? [],
      disputes,
      skills: {
        active: skillList.filter((skill) => skill.state === 'active').length,
        candidates: skillList.filter((skill) => skill.state === 'candidate' || skill.state === 'trial').length,
        items: skillList.slice(0, 20),
      },
    };
  }

  function suggestSkills({ scopeId = config.scope } = {}) {
    const existing = new Set(skillsRepo.list({ scopeId, limit: 1000 }).map((skill) => skill.name));
    const suggestions = skills.suggest({ scopeId, minSupport: 4 });
    const created = [];
    for (const suggestion of suggestions.slice(0, 3)) {
      if (existing.has(suggestion.name)) continue;
      const skill = skills.create({
        scopeId,
        name: suggestion.name,
        intent: suggestion.intent,
        steps: suggestion.steps,
        preconditions: suggestion.preconditions,
        contraindications: suggestion.contraindications,
        sourceTraceIds: suggestion.sourceTraceIds,
        state: 'candidate',
      });
      audit.record?.({ actor: 'self:skill', action: 'skill.suggest', targetType: 'skill', targetId: skill.id, detail: { support: suggestion.support } });
      created.push(skill);
    }
    return { created, count: created.length };
  }

  function promoteSkill({ id } = {}) {
    const skill = skillsRepo.get(id);
    if (!skill) throw new Error(`skill not found: ${id}`);
    const promoted = skills.promote(id);
    audit.record?.({ actor: 'user', action: 'skill.promote', targetType: 'skill', targetId: id, detail: { from: skill.state, to: promoted.state } });
    return promoted;
  }

  function resolveFactDispute({ id, decision = 'dismiss', reason = '' } = {}) {
    const fact = facts.get(id);
    if (!fact) throw new Error(`fact not found: ${id}`);
    if (!['confirm', 'dismiss'].includes(decision)) throw new Error('decision must be confirm or dismiss');
    const status = decision === 'confirm' ? 'active' : 'invalidated';
    db.prepare('UPDATE facts SET status = ?, invalidated_by = ?, updated_at = ? WHERE id = ?')
      .run(status, decision === 'dismiss' ? 'self:health-review' : null, new Date().toISOString(), id);
    audit.record?.({
      actor: 'self:health-review',
      action: 'fact.dispute.resolve',
      targetType: 'fact',
      targetId: id,
      detail: { decision, reason, previousStatus: fact.status, nextStatus: status },
    });
    return { id, status, decision, reason };
  }

  function feedbackSummonCard({ id, signal = 'helpful', source = 'summon:card' } = {}) {
    const card = summons.getCard(id);
    if (!card) throw new Error(`summon card not found: ${id}`);
    const allowed = new Set(['helpful', 'used', 'ignored', 'hard', 'incorrect', 'corrected', 'easy', 'good', 'again']);
    if (!allowed.has(String(signal))) throw new Error(`unsupported summon feedback signal: ${signal}`);
    let feedback = null;
    if (card.sourceKind === 'trace' && card.sourceId) {
      feedback = growth.applyFeedback({
        traceId: card.sourceId,
        signal,
        source,
      });
    }
    audit.record?.({
      actor: 'user',
      action: 'summon.card.feedback',
      targetType: 'summon-card',
      targetId: id,
      detail: { signal, sourceKind: card.sourceKind, sourceId: card.sourceId, hasTraceFeedback: Boolean(feedback) },
    });
    return { cardId: id, sourceKind: card.sourceKind, sourceId: card.sourceId, signal, feedback };
  }

  function updateSummonCard({ id, title, content, triggers, importance } = {}) {
    if (!memoryEditEnabled) throw new Error('memory edit is locked');
    const current = summons.getCard(id);
    if (!current) throw new Error(`summon card not found: ${id}`);
    const updated = summons.updateCard(id, { title, content, triggers, importance });
    audit.record?.({ actor: 'user', action: 'summon.card.edit', targetType: 'summon-card', targetId: id, detail: { previous: current, changed: { title, content, triggers, importance } } });
    return updated;
  }

  function insertAscensionSection(narrative, section) {
    const body = String(narrative ?? '');
    const addendum = String(section ?? '').trim();
    if (!addendum || body.includes(addendum.slice(0, 40))) return body;
    const lines = body.split('\n');
    if (lines[0]?.startsWith('# ')) {
      return [lines[0], '', addendum, '', ...lines.slice(1)].join('\n');
    }
    return `${addendum}\n\n${body}`;
  }

  function ascendIdentity({ addendum = '', rationale = 'core memory ascension', values = null } = {}) {
    const current = identityStore.active(config.scope);
    if (!current) throw new Error('no active identity');
    const narrative = insertAscensionSection(current.content.narrative, addendum);
    const nextContent = {
      ...current.content,
      narrative,
      values: Array.isArray(values) && values.length
        ? [...new Set([...(current.content.values ?? []), ...values.map(String)])]
        : current.content.values,
    };
    const updated = identityStore.amendActive(config.scope, nextContent, {
      rationale,
      amendedBy: 'self:ascend',
    });
    audit.record?.({
      actor: 'self:ascend',
      action: 'identity.ascend',
      targetType: 'identity',
      targetId: updated.id,
      detail: {
        version: updated.version,
        rationale,
        previousNarrative: current.content.narrative,
        nextNarrative: updated.content.narrative,
      },
    });
    return { ...updated, ascended: true };
  }

  /**
   * Housekeeping that the audit showed was missing: close disputes whose two
   * sides already died, drop duplicate summaries, expire stale intentions and
   * retire chat-fragment "rules". Idempotent; safe to run every heartbeat.
   */
  /**
   * Fold alias rows into the canonical user target. Runs from maintain() so an
   * existing store converges on its own; idempotent once merged.
   */
  function mergeAliasTargets(at, scopeId) {
    const canonical = targetResolver.canonical;
    let merged = 0;
    const rels = db.prepare('SELECT * FROM relationships WHERE scope_id = ?').all(scopeId);
    for (const row of rels) {
      if (row.target === canonical) continue;
      if (targetResolver.resolveTarget(row.target) !== canonical) continue;
      const canonRow = db.prepare('SELECT * FROM relationships WHERE scope_id = ? AND target = ?').get(scopeId, canonical);
      if (!canonRow) {
        db.prepare('UPDATE relationships SET target = ? WHERE scope_id = ? AND target = ?').run(canonical, scopeId, row.target);
        merged += 1;
        continue;
      }
      const recent = [
        ...(JSON.parse(canonRow.recent_json ?? '[]')),
        ...(JSON.parse(row.recent_json ?? '[]')),
      ].slice(-30);
      db.prepare(`
        UPDATE relationships SET trust = ?, care = ?, familiarity = ?, recent_json = ?, updated_at = ?
        WHERE scope_id = ? AND target = ?
      `).run(
        Math.max(Number(canonRow.trust), Number(row.trust)),
        Math.max(Number(canonRow.care), Number(row.care)),
        Math.max(Number(canonRow.familiarity), Number(row.familiarity)),
        JSON.stringify(recent), at, scopeId, canonical,
      );
      db.prepare('DELETE FROM relationships WHERE scope_id = ? AND target = ?').run(scopeId, row.target);
      merged += 1;
    }
    const affects = db.prepare('SELECT * FROM affect_targets WHERE scope_id = ?').all(scopeId);
    for (const row of affects) {
      if (row.target === canonical) continue;
      if (targetResolver.resolveTarget(row.target) !== canonical) continue;
      const canonRow = db.prepare('SELECT * FROM affect_targets WHERE scope_id = ? AND target = ?').get(scopeId, canonical);
      if (!canonRow) {
        db.prepare('UPDATE affect_targets SET target = ? WHERE scope_id = ? AND target = ?').run(canonical, scopeId, row.target);
        merged += 1;
        continue;
      }
      const scores = JSON.parse(canonRow.scores_json ?? '{}');
      for (const [name, value] of Object.entries(JSON.parse(row.scores_json ?? '{}'))) {
        scores[name] = Number(scores[name] ?? 0) + Number(value ?? 0);
      }
      db.prepare(`
        UPDATE affect_targets SET scores_json = ?, count = ?, attitude = ?, updated_at = ?
        WHERE scope_id = ? AND target = ?
      `).run(
        JSON.stringify(scores),
        Number(canonRow.count ?? 0) + Number(row.count ?? 0),
        canonRow.attitude ?? row.attitude ?? null,
        at, scopeId, canonical,
      );
      db.prepare('DELETE FROM affect_targets WHERE scope_id = ? AND target = ?').run(scopeId, row.target);
      merged += 1;
    }
    if (merged) {
      try { emotion.recompute(); } catch { /* attitude recompute is best-effort */ }
    }
    return merged;
  }

  function inhibitionList({ scopeId = config.scope, now = Date.now() } = {}) {
    const rows = db.prepare(`
      SELECT id, title, metadata_json, recorded_at FROM traces
      WHERE scope_id = ? AND metadata_json LIKE '%"inhibition"%'
    `).all(scopeId);
    const items = [];
    for (const row of rows) {
      let metadata = {};
      try { metadata = JSON.parse(row.metadata_json); } catch { continue; }
      const value = suppressionOf(metadata, now, { halfLifeDays: config.inhibitionHalfLifeDays ?? 14 });
      if (value <= 0.001) continue;
      items.push({
        id: row.id,
        title: row.title,
        value: Math.round(value * 1000) / 1000,
        suppressedAt: metadata.suppressedAt ?? null,
        recordedAt: row.recorded_at,
      });
    }
    return items.sort((a, b) => b.value - a.value);
  }

  function inhibitionClear({ id = null, all = false, scopeId = config.scope } = {}) {
    const rows = all
      ? db.prepare(`SELECT id, metadata_json FROM traces WHERE scope_id = ? AND metadata_json LIKE '%"inhibition"%'`).all(scopeId)
      : id
        ? db.prepare('SELECT id, metadata_json FROM traces WHERE scope_id = ? AND id = ?').all(scopeId, id)
        : [];
    let cleared = 0;
    for (const row of rows) {
      let metadata = {};
      try { metadata = JSON.parse(row.metadata_json); } catch { continue; }
      if (!('inhibition' in metadata) && !('suppressedAt' in metadata)) continue;
      delete metadata.inhibition;
      delete metadata.suppressedAt;
      try {
        traces.update(row.id, { metadata });
        cleared += 1;
      } catch {
        /* one bad row must not stop the rest */
      }
    }
    if (cleared) audit.record?.({ actor: 'user', action: 'inhibition.clear', targetType: 'trace', targetId: id ?? '*', detail: { cleared, all } });
    return { cleared };
  }

  // Last maintain() run, so health/status can report its duration (an accidental
  // O(n²) in a synchronous heartbeat path shows up as a frozen host otherwise).
  let lastMaintain = null;

  function maintain({ now = Date.now(), scopeId = config.scope } = {}) {
    const started = Date.now();
    const at = new Date(now).toISOString();
    const report = { at, disputes: 0, orphanDisputes: 0, summaries: 0, intentions: 0, playbook: 0, aliases: 0, goalRounds: 0, working: 0, errors: [] };
    try {
      // A dispute can only auto-close when neither side is still active. `disputed`
      // is NOT "not active": the old condition treated it as such, closed the
      // dispute while both facts stayed disputed, and left them unqueryable forever
      // (their disputes were already resolved, so this query never saw them again).
      const rows = db.prepare(`
        SELECT d.id, d.fact_a, d.fact_b FROM disputes d
        JOIN facts fa ON fa.id = d.fact_a
        JOIN facts fb ON fb.id = d.fact_b
        WHERE d.status = 'open' AND fa.status NOT IN ('active', 'disputed') AND fb.status NOT IN ('active', 'disputed')
      `).all();
      const close = db.prepare("UPDATE disputes SET status = 'resolved', resolved_at = ?, resolution = ? WHERE id = ?");
      const drop = db.prepare("UPDATE facts SET status = 'invalidated', valid_to = COALESCE(valid_to, ?), superseded_at = COALESCE(superseded_at, ?), updated_at = ? WHERE id = ? AND status = 'disputed'");
      transaction(db, () => {
        for (const row of rows) {
          close.run(at, 'auto: both facts invalidated', row.id);
          // If either side is still floating in `disputed`, the reasoning that
          // closed the dispute applies to it too.
          drop.run(at, at, at, row.fact_a);
          drop.run(at, at, at, row.fact_b);
        }
      });
      report.disputes = rows.length;
    } catch (error) {
      report.errors.push(`disputes: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      // Orphan disputed facts: no open dispute references them any more. An older
      // version could close the dispute without touching the facts, so those rows
      // stayed `disputed` forever — invisible to normal queries and keeping the
      // health score red. Close them the same way the dispute was closed.
      const orphans = db.prepare(`
        SELECT f.id FROM facts f
        WHERE f.scope_id = ? AND f.status = 'disputed'
          AND NOT EXISTS (SELECT 1 FROM disputes d WHERE d.status = 'open' AND (d.fact_a = f.id OR d.fact_b = f.id))
        LIMIT 50
      `).all(scopeId);
      if (orphans.length) {
        const stmt = db.prepare("UPDATE facts SET status = 'invalidated', valid_to = COALESCE(valid_to, ?), superseded_at = COALESCE(superseded_at, ?), updated_at = ? WHERE id = ? AND status = 'disputed'");
        transaction(db, () => { for (const row of orphans) stmt.run(at, at, at, row.id); });
      }
      report.orphanDisputes = orphans.length;
    } catch (error) {
      report.errors.push(`orphanDisputes: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const groups = db.prepare(`
        SELECT level, content, GROUP_CONCAT(id) AS ids FROM summaries
        GROUP BY level, content HAVING COUNT(*) > 1
      `).all();
      const del = db.prepare('DELETE FROM summaries WHERE id = ?');
      let removed = 0;
      transaction(db, () => {
        for (const group of groups) {
          const ids = String(group.ids ?? '').split(',');
          for (const id of ids.slice(1)) {
            if (!id) continue;
            removed += del.run(id).changes;
          }
        }
      });
      report.summaries = removed;
    } catch (error) {
      report.errors.push(`summaries: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const result = db.prepare(`
        UPDATE intentions SET status = 'expired'
        WHERE scope_id = ? AND status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?
      `).run(scopeId, at);
      report.intentions = result.changes;
    } catch (error) {
      report.errors.push(`intentions: ${error instanceof Error ? error.message : String(error)}`);
    }
    // 2026-12-05 助手：dream_runs 保留策略。
    // 没有 LLM 时每次调度都写一行 skipped —— 实测占 66% 的行数（1945/2903）、约 10 MB。
    // 只留最近 N 条 skipped；真实跑批（applied / rejected / degraded）一条不动。
    // 阈值可配：config.dreamRunsKeepSkipped（默认 200）。
    // 2026-12-09 P4：先按 due_at 收掉过期的（作者本来就用 dueAt 表达「一天后失效」，
    // agency 模板目标 +24h、沉思目标 +48h，cortex 之前一直没执行这个字段）。
    // 宽限 24h：到点当天不立刻扫，第二天再归档，避免时钟漂移把刚建的目标当场收走。
    // 只改 status（archived 可唤醒），不删行。
    try {
      const graceMs = Math.max(0, Number(config.goalDueGraceHours ?? 24)) * 3_600_000;
      const cutoff = new Date(Date.parse(at) - graceMs).toISOString();
      const expired = db.prepare(
        "UPDATE goals SET status = 'archived', updated_at = ? WHERE scope_id = ? AND status = 'active' AND due_at IS NOT NULL AND due_at < ?",
      ).run(at, scopeId, cutoff);
      if (expired.changes) report.goalsExpired = expired.changes;
    } catch (error) {
      report.errors.push(`goals.expire: ${error instanceof Error ? error.message : String(error)}`);
    }
    // 2026-12-05 夜：目标数量自动收敛。
    // 2026-12-09 P4：保留顺序改成「项目目标优先，一次性念头先淘汰」。
    // 原来纯按 priority 排，p=0.45 的一瞬间念头恰好能卡在 20 条里永远不动；
    // 现在把 description 是沉思/agency 投递、且 priority<=0.5 的排到最后，先被归档。
    try {
      const cap = Math.max(1, Number(config.goalActiveCap ?? 20));
      const rows = db.prepare(
        `SELECT id FROM goals WHERE scope_id = ? AND status = 'active'
         ORDER BY CASE WHEN COALESCE(description, '') IN ('from rumination', 'dsh-cortex-agency auto goal')
                       AND COALESCE(priority, 0) <= 0.5 THEN 1 ELSE 0 END ASC,
                  COALESCE(priority, 0) DESC, created_at DESC`,
      ).all(scopeId);
      if (rows.length > cap) {
        const upd = db.prepare("UPDATE goals SET status = 'archived', updated_at = ? WHERE id = ?");
        let archived = 0;
        for (const row of rows.slice(cap)) { upd.run(at, row.id); archived += 1; }
        report.goalsArchived = archived;
      }
    } catch (error) {
      report.errors.push(`goals.cap: ${error instanceof Error ? error.message : String(error)}`);
    }
    // 2026-12-05 夜（允复核指出）：dream_runs 的 applied/rejected/degraded 会永续增长。
    // 不删行 —— 只给**超龄**的行瘦身：把三个大 JSON 列置空，保留 id/at/status/model/error。
    // 这样"跑过多少次、成没成"的历史还在，吃掉体积的明细没了。
    // 读者只有 health（只读最新一条 + 当天的 applied）和 consolidate.list（历史详情），
    // 前者完全不受影响，后者对超龄行会看到空明细 —— 可接受。
    // 默认 90 天；config.dreamRunsSlimDays 可调。今天库里最老的才 23 天，所以本次零改动。
    try {
      const slimDays = Math.max(1, Number(config.dreamRunsSlimDays ?? 90));
      const slimCutoff = new Date(Date.now() - slimDays * 86_400_000).toISOString();
      // 2026-12-06 助手：不直接清空成 '[]'（那会丢掉「这次跑批做了什么」的信号）。
      // 超龄行换成紧凑摘要：{"n":条数,"byAction":{keep:8,merge:4,...},"applied":N}。
      // 体积约为原 JSON 的 1/30，但"跑过几次、每类动作多少"仍可查。
      const stale = db.prepare(`
        SELECT id, decisions_json, applied_json FROM dream_runs
        WHERE scope_id = ? AND at < ?
          AND (COALESCE(LENGTH(decisions_json), 0) > 200 OR COALESCE(LENGTH(applied_json), 0) > 200)
      `).all(scopeId, slimCutoff);
      let slimmed = 0;
      if (stale.length) {
        const upd = db.prepare('UPDATE dream_runs SET input_json = ?, decisions_json = ?, applied_json = ? WHERE id = ?');
        for (const row of stale) {
          let decisions = [];
          try { decisions = JSON.parse(row.decisions_json ?? '[]'); } catch { decisions = []; }
          const byAction = {};
          for (const d of Array.isArray(decisions) ? decisions : []) {
            const a = String(d?.action ?? 'unknown');
            byAction[a] = (byAction[a] ?? 0) + 1;
          }
          let appliedCount = 0;
          try { const a = JSON.parse(row.applied_json ?? '[]'); appliedCount = Array.isArray(a) ? a.length : 0; } catch { appliedCount = 0; }
          const summary = JSON.stringify({ n: Array.isArray(decisions) ? decisions.length : 0, byAction, applied: appliedCount, slimmed: true });
          upd.run('[]', summary, `{"n":${appliedCount},"slimmed":true}`, row.id);
          slimmed += 1;
        }
      }
      report.dreamRunsSlimmed = slimmed;
    } catch (error) {
      report.errors.push(`dream_runs.slim: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const keep = Math.max(0, Number(config.dreamRunsKeepSkipped ?? 200));
      if (keep === 0) {
        const result = db.prepare("DELETE FROM dream_runs WHERE scope_id = ? AND status = 'skipped'").run(scopeId);
        report.dreamRuns = Number(result.changes ?? 0);
      } else {
        // OFFSET keep-1 = 第 keep 新的那条；删除「早于它」的，正好留 keep 条（第一版写成 OFFSET keep，多留一条）。
        const cutoff = db.prepare("SELECT at FROM dream_runs WHERE scope_id = ? AND status = 'skipped' ORDER BY at DESC LIMIT 1 OFFSET ?").get(scopeId, keep - 1);
        if (cutoff) {
          const result = db.prepare("DELETE FROM dream_runs WHERE scope_id = ? AND status = 'skipped' AND at < ?").run(scopeId, cutoff.at);
          report.dreamRuns = Number(result.changes ?? 0);
        }
      }
    } catch (error) {
      report.errors.push(`dream_runs: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      const result = db.prepare(`
        UPDATE playbook_rules SET status = 'retired', updated_at = ?
        WHERE scope_id = ? AND status = 'candidate'
          AND (title LIKE '|%' OR title LIKE '%|%' OR length(title) > 120 OR length(title) < 8)
      `).run(at, scopeId);
      report.playbook = result.changes;
    } catch (error) {
      report.errors.push(`playbook: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      // Older versions stored auto-continuation rounds as user speech. Take
      // them out of active recall; the rows stay for inspection.
      const result = db.prepare(`
        UPDATE traces SET state = 'archived', updated_at = ?
        WHERE scope_id = ? AND state = 'active' AND protected = 0
          AND (content LIKE '用户：<goal_round>%' OR content LIKE '<goal_round>%'
               OR (content LIKE '%Objective: "%' AND content LIKE '%Round: %'))
      `).run(at, scopeId);
      report.goalRounds = result.changes;
    } catch (error) {
      report.errors.push(`goalRounds: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      report.aliases = mergeAliasTargets(at, scopeId);
    } catch (error) {
      report.errors.push(`aliases: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      // Working memory is a small L1 layer. Unpinned items that nobody updated
      // for weeks are stale by definition; pinned ones always stay.
      const ttlDays = Math.max(1, Number(config.workingTtlDays ?? 7));
      const cutoff = new Date(now - ttlDays * 86_400_000).toISOString();
      const result = db.prepare('DELETE FROM working_items WHERE scope_id = ? AND pinned = 0 AND COALESCE(updated_at, created_at) < ?').run(scopeId, cutoff);
      report.working = result.changes;
    } catch (error) {
      report.errors.push(`working: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      report.reflection = maybeAutoReflect(now, scopeId);
    } catch (error) {
      report.errors.push(`reflection: ${error instanceof Error ? error.message : String(error)}`);
    }
    try {
      report.narrative = maybeAutoWeave(now, scopeId);
    } catch (error) {
      report.errors.push(`narrative: ${error instanceof Error ? error.message : String(error)}`);
    }
    // maintain() runs on the host's heartbeat, synchronously. Record how long it
    // took so an accidental O(n²) shows up as a number instead of a frozen UI.
    // The timing must be on `report` *before* audit.record(), otherwise the row
    // it writes is missing `ms` and the health warning only fires on idle passes
    // (the opposite of what it is for).
    const elapsed = Date.now() - started;
    report.ms = elapsed;
    // Full snapshot, not just at/ms: when health falls back to this because the
    // audit row predates the timing field, the counts must come from the same pass
    // as the duration (mixing them reports numbers no single run produced).
    lastMaintain = { ...report };
    metrics.observe('maintain.ms', elapsed);
    // A slow pass is worth persisting even when it changed nothing: a quiet pass
    // writes no row, so a stall would leave no evidence at all for the health
    // guardrail to read. Changed passes still always write.
    const slowThreshold = Number.isFinite(Number(config.maintainSlowMs)) ? Number(config.maintainSlowMs) : 2000;
    const slowPass = elapsed > slowThreshold;
    if (slowPass || report.disputes || report.orphanDisputes || report.summaries || report.intentions || report.playbook || report.aliases || report.goalRounds || report.working || report.reflection?.created || report.narrative?.built) {
      audit.record?.({ actor: 'self:maintain', action: 'maintain.run', targetType: 'scope', targetId: scopeId, detail: report });
    }
    return report;
  }

  /**
   * Keep the narrative layer alive: if a day has enough material and the last
   * episode summary is old, write one. Without this the summary table stayed at
   * a handful of rows while reflections piled up, so long-term memory had no
   * short version of itself.
   */
  function maybeAutoReflect(now, scopeId) {
    const recent = summaries.list(scopeId, { level: 'episode', limit: 5 });
    const sinceIso = new Date(now - 86_400_000).toISOString();
    const coveredSince = Date.parse(sinceIso);
    const covered = recent.some((summary) => {
      const anchor = Date.parse(summary.createdAt ?? summary.periodEnd ?? '');
      const end = Date.parse(summary.periodEnd ?? '');
      return (Number.isFinite(anchor) && anchor >= coveredSince) || (Number.isFinite(end) && end >= coveredSince);
    });
    // Segment start: right after the previous episode ended, but never further
    // back than 24h. This is what keeps consecutive episodes from covering the
    // same traces (the old "two summaries, same window" problem).
    const lastEpisode = recent.find((summary) => summary.level === 'episode') ?? null;
    const lastEnd = lastEpisode ? Date.parse(lastEpisode.periodEnd ?? '') : NaN;
    const lastAt = lastEpisode ? Date.parse(lastEpisode.createdAt ?? lastEpisode.periodEnd ?? '') : NaN;
    const segmentStartMs = Math.max(coveredSince, Number.isFinite(lastEnd) ? lastEnd + 1 : 0);
    const segmentSince = new Date(segmentStartMs).toISOString();
    const material = () => traces.listSince(scopeId, segmentSince, { limit: 500 }).filter((trace) => trace.kind !== 'reflection').length;
    const count = material();
    // A dense day may get a second episode, but only as a *separate segment*:
    // ≥150 new traces since the last episode, ≥6h since it was written.
    const followUpGapHours = Number.isFinite(Number(config.reflectFollowUpGapHours)) ? Number(config.reflectFollowUpGapHours) : 6;
    const followUpMin = Number.isFinite(Number(config.reflectFollowUpMin)) ? Number(config.reflectFollowUpMin) : 150;
    const followUp = Number.isFinite(lastAt) && now - lastAt >= followUpGapHours * 3_600_000 && count >= followUpMin;
    if (covered && !followUp) return { skipped: 'covered', count };
    // Cadence follows the material instead of the clock: a quiet day is not worth
    // an episode, and once a segment has enough material it is written.
    const minMaterial = Number.isFinite(Number(config.reflectMinMaterial)) ? Number(config.reflectMinMaterial) : 50;
    if (count < minMaterial) return { skipped: 'few-traces', count, minMaterial, since: segmentSince };
    const result = reflect.reflect({ scopeId, now, windowDays: 1, force: true, since: segmentSince, segment: true, trigger: 'auto' });
    return {
      created: !result.skipped,
      coverage: result.coverage ?? null,
      sources: result.sources?.length ?? 0,
      count,
      since: segmentSince,
      followUp,
    };
  }

  // Narrative threads (level='thread') are the cross-day story: "these three days
  // we built the bridge, v0.4 → v0.8" as one recallable memory. The engine has
  // existed since the narrative module shipped, but nothing ever called weave(),
  // so `summaries` never held a single thread row. Build a couple per pass, at
  // most every 6h, and only once there is an episode worth threading around.
  let lastWeaveAt = null;
  function maybeAutoWeave(now, scopeId) {
    if (typeof narrative?.weave !== 'function') return { skipped: 'no-engine' };
    const gapMs = Math.max(1, Number(config.narrativeWeaveGapHours ?? 6)) * 3_600_000;
    if (lastWeaveAt && now - lastWeaveAt < gapMs) return { skipped: 'too-soon' };
    const episodeCount = Number(db.prepare("SELECT COUNT(*) AS c FROM summaries WHERE scope_id = ? AND level = 'episode'").get(scopeId)?.c ?? 0);
    if (episodeCount < 2) return { skipped: 'few-episodes', episodeCount };
    const result = narrative.weave({ scopeId, maxThreads: 2, windowHours: Number(config.threadWindowHours ?? 24), at: now });
    // Only stamp the clock when it actually ran; a thrown weave retries next pass.
    lastWeaveAt = now;
    return { built: result?.built ?? 0, episodeCount };
  }

  async function vectorMaintain({ scopeId = config.scope, backfill = 50, drain = 20, budgetMs = null } = {}) {
    if (!vector?.backfillMissing || !vector?.drainQueue) return { skipped: true, reason: 'vector-disabled' };
    const queued = vector.backfillMissing({ scopeId, limit: backfill });
    const drained = await vector.drainQueue({
      max: drain,
      budgetMs: budgetMs ?? Number(config.vectorDrainBudgetMs ?? 20_000),
    });
    return { ...queued, ...drained, status: vector.status() };
  }

  /**
   * Heartbeat hooks. Companion plugins (e.g. dsh-cortex-agency) are driven by
   * the host scheduler instead of starting their own timers, so an idle DSH
   * never runs two independent clocks.
   */
  const tickListeners = new Set();
  function onTick(listener) {
    if (typeof listener !== 'function') return () => {};
    tickListeners.add(listener);
    return () => { tickListeners.delete(listener); };
  }
  function emitTick(report) {
    for (const listener of tickListeners) {
      try {
        listener(report);
      } catch (error) {
        logger?.warn?.(`cortex tick listener failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return tickListeners.size;
  }

  return {
    db,
    config,
    repos: { events, traces, entities, facts, edges, feedback, summaries, jobs, skills: skillsRepo, audit, playbook: playbookRepo },
    stores: { selfStore, appraisalStore, initiativeStore, identityStore, relationshipStore },
    engines: { encode, graph, retrieve, growth, reflect, narrative, skills, health, privacy, develop, development, vector, compression, extractor, runner },
    memoryPolicy,
    development,
    narrative,
    vector,
    cost,
    vectorMaintain,
    maintain,
    inhibition: { list: inhibitionList, clear: inhibitionClear },
    onTick,
    emitTick,
    life,
    llm: llmAdapter,
    consolidation,
    digest,
    autonomy,
    retention,
    qa,
    compression,
    extractor,
    guardian,
    circuit,
    budget,
    policies,
    evolution,
    write,
    writeMany,
    scopeWritable,
    scopeWritableById,
    scopeReadable: () => true,
    metrics: () => metrics.snapshot(),
    models: {
      get: () => redactedModelConfig(effectiveModelConfig(config.dataRoot)),
      save: (input = {}) => {
        const result = saveModelConfig(config.dataRoot, input, { confirm: input.confirm === true });
        audit.record?.({ actor: 'user', action: 'model.config.update', targetType: 'model', targetId: result.path, detail: result.config });
        return { ...result, restartRequired: true };
      },
    },
    attachments: {
      inspect: ({ uri } = {}) => {
        if (config.features?.attachmentReader !== true) throw new Error('attachment reader is disabled');
        const result = inspectLocalAttachment(uri, { allowedRoots: config.attachmentRoots ?? [] });
        audit.record?.({ actor: 'user', action: 'attachment.inspect', targetType: 'attachment', targetId: result.uri, detail: { bytes: result.bytes, sha256: result.sha256 } });
        return result;
      },
      attach: ({ traceId, attachments } = {}) => {
        const trace = traces.get(traceId);
        if (!trace) throw new Error('trace not found');
        if (!scopeWritableById('trace', traceId)) throw new Error('scope-read-only');
        const next = normalizeAttachments(attachments);
        const merged = [...(Array.isArray(trace.metadata?.attachments) ? trace.metadata.attachments : []), ...next];
        if (merged.length > 8) throw new Error('at most 8 attachments');
        const updated = traces.update(traceId, { metadata: { ...(trace.metadata ?? {}), attachments: merged } });
        audit.record?.({ actor: 'user', action: 'attachment.attach', targetType: 'trace', targetId: traceId, detail: { added: next.length, total: merged.length } });
        return { trace: updated, added: next.length };
      },
    },
    security: {
      grants: () => ({
        grants: [...scopeWriteGrants.entries()].map(([grant, until]) => ({ grant, until: until == null ? null : new Date(until).toISOString() })),
        revoked: scopeGrantStore.all().revoked,
      }),
      addGrant: ({ grant, until = null } = {}) => {
        const entry = scopeGrantStore.add({ grant, until });
        rebuildScopeGrants();
        audit.record?.({ actor: 'user', action: 'scope.grant.add', targetType: 'scope-grant', targetId: entry.grant, detail: { until: entry.until } });
        return entry;
      },
      revokeGrant: ({ grant } = {}) => {
        const value = scopeGrantStore.revoke(grant);
        rebuildScopeGrants();
        audit.record?.({ actor: 'user', action: 'scope.grant.revoke', targetType: 'scope-grant', targetId: value, detail: {} });
        return { grant: value, revoked: true };
      },
    },
    permissions: {
      status: () => readOverrides(config.dataRoot),
      update: ({ key, value, confirm = false } = {}) => {
        if (confirm !== true) throw new Error('permission change requires confirm:true');
        const result = writeOverride(config.dataRoot, key, value);
        audit.record?.({ actor: 'user', action: 'permission.update', targetType: 'feature', targetId: key, detail: { from: result.from, to: result.to } });
        return { ...result, restartRequired: true };
      },
      rollback: () => {
        const result = rollbackOverride(config.dataRoot);
        if (!result.rolledBack) return result;
        audit.record?.({ actor: 'user', action: 'permission.rollback', targetType: 'feature', targetId: result.key, detail: { value: result.value } });
        return { ...result, restartRequired: true };
      },
    },
    settings: () => ({
      scope: config.scope,
      dataRoot: config.dataRoot,
      dbFile: config.dbFile,
      contextBudget: config.contextBudget,
      promptBudget: config.promptBudget,
      features: config.features ?? {},
      readOnlyScopes: [...readOnlyScopes],
      overrides: readOverrides(config.dataRoot).current,
      model: redactedModelConfig(modelConfig),
      permissions: {
        network: {
          llm: config.features?.llm === true,
          remoteEmbedding,
          rerank: modelConfig.rerank.enabled || config.rerankEnabled === true || config.features?.rerank === true,
        },
        localApi: config.features?.api !== false,
        vector: config.features?.vector === true || config.vectorEnabled === true || readOverrides(config.dataRoot).vector === true,
      },
      vector: vector?.status?.() ?? null,
    }),
    report: (scopeId = config.scope) => ({
      at: new Date().toISOString(),
      scopeId,
      health: health.audit({ scopeId }),
      self: self(scopeId),
      guardian: guardian.check(),
      retention: retention.plan({ scopeId, limit: 20 }),
      evolution: evolution.status({ scopeId }),
      metrics: metrics.snapshot(),
    }),
    playbook: {
      add: ({ title, body, tags = [], validTo = null, sourceTraceId = null, scopeId = config.scope } = {}) => playbookRepo.add({ scopeId, title, body, tags, validTo, sourceTraceId }),
      list: ({ status = null, includeExpired = false, scopeId = config.scope, limit = 200 } = {}) => playbookRepo.list({ scopeId, status, includeExpired, limit }),
      get: (id) => playbookRepo.get(id),
      vote: ({ id, signal = 'helpful' } = {}) => playbookRepo.vote(id, signal),
      retire: (id) => playbookRepo.retire(id),
      approve: (id) => playbookRepo.approve(id),
      setValidTo: (id, validTo) => playbookRepo.setValidTo(id, validTo),
      suggest: ({ scopeId = config.scope, limit = 5, now = Date.now() } = {}) => {
        const existing = new Set(playbookRepo.list({ scopeId, includeExpired: true, limit: 500 }).map((rule) => `${rule.title}\u0000${rule.body}`));
        const recentTraces = traces.list({ scopeId, state: 'active', limit: 200 })
          .filter((trace) => trace.kind === 'reflection' || /应该|必须|不要|先|再|每次|以后|记得|避免|优先|禁止|务必/.test(trace.content))
          .sort((a, b) => String(b.recordedAt).localeCompare(String(a.recordedAt)));
        const candidates = [];
        const addCandidate = (title, body, sourceTraceId = null) => {
          const cleanTitle = String(title ?? '').trim();
          const cleanBody = String(body ?? '').trim();
          if (!cleanBody || cleanBody.length < 8 || cleanBody.length > 120) return;
          if (!/应该|必须|不要|先|再|每次|以后|记得|避免|优先|禁止|务必/.test(cleanBody)) return;
          const key = `${cleanTitle}\u0000${cleanBody}`;
          if (existing.has(key)) return;
          existing.add(key);
          candidates.push({ title: cleanTitle || cleanBody.slice(0, 28), body: cleanBody, sourceTraceId });
        };
        for (const trace of recentTraces) {
          for (const raw of String(trace.content).split(/[。！？\n；;]+/)) {
            const body = raw.replace(/^[\s\-*#>]+/, '').trim();
            addCandidate(body.length > 28 ? `${body.slice(0, 28)}…` : body, body, trace.id);
            if (candidates.length >= limit) break;
          }
          if (candidates.length >= limit) break;
        }
        // Consolidation decisions are another source of durable rules. Only
        // update/merge carry reusable content; archive/keep/conflict do not.
        if (candidates.length < limit && consolidation?.list) {
          for (const run of consolidation.list({ scopeId, limit: 10 })) {
            for (const decision of run.decisions ?? []) {
              if (decision.action === 'update') addCandidate(String(decision.content ?? '').slice(0, 28), decision.content, decision.ids?.[0] ?? null);
              else if (decision.action === 'merge' && decision.targetId) {
                const target = traces.get(decision.targetId);
                if (target) addCandidate(target.title ?? target.content?.slice(0, 28) ?? '合并准则', target.content, target.id);
              }
              if (candidates.length >= limit) break;
            }
            if (candidates.length >= limit) break;
          }
        }
        const created = candidates.map((candidate) => playbookRepo.add({ ...candidate, scopeId, status: 'candidate' }));
        return { candidates: created, count: created.length, at: new Date(now).toISOString() };
      },
      render: ({ scopeId = config.scope, budget = 260, at = new Date().toISOString() } = {}) => {
        // 2026-11-29：原来 limit 80 在 pin 之前执行，规则 >80 条时 pin 会静默失效；提到 200。
        const rules = playbookRepo.active(scopeId, { at, limit: 200 });
        if (!rules.length) return { text: '', count: 0, omitted: 0, budget };
        // 2026-11-29：护栏白名单优先。投票只表达「有用」，表达不了「重要」；
        // 实测投完第一轮后，「中文/JSON 别用 PowerShell」（1 票，11-27）靠 created_at
        // 把「用户划的线」（1 票，11-25）顶掉了——红线从窗口里消失。
        // 白名单里的规则永远排最前，其余仍按 helpful-harmful → created_at。
        const pinned = new Set(config.playbookPinned ?? []);
        rules.sort((a, b) => {
          const pa = pinned.has(a.id) ? 1 : 0;
          const pb = pinned.has(b.id) ? 1 : 0;
          if (pa !== pb) return pb - pa;
          const va = (a.helpful ?? 0) - (a.harmful ?? 0);
          const vb = (b.helpful ?? 0) - (b.harmful ?? 0);
          if (va !== vb) return vb - va;
          return String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''));
        });
        const lines = [];
        const renderedIds = [];
        let used = 0;
        let omitted = 0;
        for (const rule of rules) {
          // 2026-11-29：白名单护栏全文；其余超 90 字截断 + 给全文指针。
          // 预算 260/320 里若每条都放 130-280 字的全文，只放得下 1-2 条，投票等于没得选。
          const isPinned = pinned.has(rule.id);
          const body =
            // 2026-11-29 破妄工程面：截断不能丢「约束句」——准则的禁止/祈使常在尾巴上。
            // 改成「头 + 尾」：头给背景，尾保住那条不许/禁止/别。
            isPinned || String(rule.body ?? '').length <= 80
              ? rule.body
              : `${String(rule.body).slice(0, 52)}…${String(rule.body).slice(-22)}（全文：cortex_playbook get ${rule.id}）`;
          const line = `- [${rule.id}] ${rule.title}：${body}（helpful=${rule.helpful} harmful=${rule.harmful}${rule.validTo ? ` · 到期 ${rule.validTo}` : ''}）`;
          const cost = estimateTokens(line);
          if (used + cost > budget) { omitted += 1; continue; }
          lines.push(line); used += cost; renderedIds.push(rule.id);
        }
        return { text: lines.length ? lines.join('\n') : '', count: lines.length, omitted, budget, ids: renderedIds };
      },
    },
    asOf: ({ subject, predicate = null, at = null, mode = 'historical', includeDisputed = true, scopeId = config.scope } = {}) => {      const entity = entities.findByName(scopeId, subject);
      if (!entity) return { subject, mode, at: at ?? new Date().toISOString(), facts: [], reason: 'unknown-subject' };
      const atIso = at == null ? new Date().toISOString() : new Date(at).toISOString();
      if (Number.isNaN(Date.parse(atIso))) throw new Error('at must be a valid date');
      let rows;
      if (mode === 'strict') rows = facts.queryAt({ scopeId, subjectId: entity.id, predicate, at: new Date().toISOString(), includeDisputed: false }).filter((fact) => fact.status === 'active');
      else if (mode === 'belief') rows = facts.queryBeliefAt({ scopeId, subjectId: entity.id, predicate, at: atIso, includeDisputed });
      else if (mode === 'associative') rows = facts.list({ scopeId, subjectId: entity.id, limit: 500 }).filter((fact) => !predicate || fact.predicate === predicate);
      else rows = facts.queryAt({ scopeId, subjectId: entity.id, predicate, at: atIso, includeDisputed });
      const names = new Map();
      const view = rows.map((fact) => {
        if (fact.objectId && !names.has(fact.objectId)) names.set(fact.objectId, entities.get(fact.objectId)?.name ?? fact.objectId);
        return {
          id: fact.id, predicate: fact.predicate,
          object: fact.objectLiteral ?? names.get(fact.objectId) ?? fact.objectId,
          status: fact.status, confidence: fact.confidence,
          validFrom: fact.validFrom, validTo: fact.validTo,
          recordedAt: fact.recordedAt, invalidatedBy: fact.invalidatedBy, supersededAt: fact.supersededAt,
          sourceEventId: fact.sourceEventId,
        };
      });
      return { subject: entity.name, subjectId: entity.id, mode, at: atIso, facts: view };
    },
    graphSummary: ({ scopeId = config.scope, limit = 2000 } = {}) => {
      const summary = summarizeGraph(edges.list({ scopeId, limit }));
      const names = new Map(entities.list({ scopeId, limit: 5000 }).map((entity) => [entity.id, entity.name]));
      return { ...summary, top: summary.top.map((item) => ({ ...item, name: names.get(item.id) ?? item.id })) };
    },
    graphData: ({ scopeId = config.scope, limit = 2000 } = {}) => {
      const edgeRows = edges.list({ scopeId, limit });
      const entityRows = entities.list({ scopeId, limit: 5000 });
      const names = new Map(entityRows.map((entity) => [entity.id, entity.name]));
      return {
        nodes: entityRows.map((entity) => ({ id: entity.id, name: entity.name, type: entity.type })),
        edges: edgeRows.map((edge) => ({ id: edge.id, from: edge.fromId, to: edge.toId, fromName: names.get(edge.fromId) ?? edge.fromId, toName: names.get(edge.toId) ?? edge.toId, type: edge.rel, rel: edge.rel, weight: edge.weight, label: `${names.get(edge.fromId) ?? edge.fromId} → ${names.get(edge.toId) ?? edge.toId}` })),
        summary: summarizeGraph(edgeRows),
      };
    },
    ascendIdentity,
    reviewIntentions,
    rebuildSummonBook,
    mergeSummonVolumes,
    summonBook,
    matchSummonCards,
    feedbackSummonCard,
    resolveFactDispute,
    diagnostics,
    labelEntities,
    suggestSkills,
    promoteSkill,
    updateSummonCard,
    memoryEditState,
    setMemoryEdit,
    memoryDays,
    memoryDay,
    updateMemoryTrace,
    retagMemory,
    updateMemoryEmotion,
    graphCandidates: ({ scopeId = config.scope, limit = 200 } = {}) => {
      const rows = edges.listCandidates({ scopeId, limit });
      const labels = { at: '在', is: '是', will: '会', likes: '喜欢', dislikes: '不喜欢', related: '相关' };
      return rows.map((edge) => ({
        ...edge,
        fromName: entities.get(edge.fromId)?.name ?? edge.fromId,
        toName: entities.get(edge.toId)?.name ?? edge.toId,
        relLabel: labels[edge.rel] ?? edge.rel,
      }));
    },
    reviewGraphCandidate,
    graphCandidateAction: ({ action, id, scopeId = config.scope, fromId, toId, rel, weight, confidence, sourceEventId, sourceTraceId, evidence, metadata, review = null } = {}) => {
      if (!scopeWritable(scopeId)) throw new Error('scope-read-only');
      let result = null;
      if (action === 'add') {
        result = edges.addCandidate({ scopeId, fromId, toId, rel, weight, confidence, sourceEventId, sourceTraceId, evidence, metadata });
      } else if (action === 'approve') {
        result = edges.approveCandidate(id);
      } else if (action === 'reject') {
        result = edges.rejectCandidate(id);
      } else {
        throw new Error('graph candidate action must be add, approve or reject');
      }
      if (result) {
        audit.record?.({
          actor: review ? 'self:edgeReview' : 'user',
          action: `edge.candidate.${action}`,
          targetType: 'edge',
          targetId: result.id,
          detail: {
            fromId: result.fromId,
            toId: result.toId,
            rel: result.rel,
            confidence: result.metadata?.confidence ?? null,
            sourceTraceId: result.metadata?.sourceTraceId ?? null,
            review,
          },
        });
      }
      return result;
    },
    search,
    searchAsync,
    ingestExtractedText: ({ targetTraceId, text, uri, mode, engine } = {}) => {
      const target = traces.get(targetTraceId);
      if (!target) throw new Error('target trace not found');
      if (!scopeWritableById('trace', targetTraceId)) throw new Error('scope-read-only');
      const content = String(text ?? '').trim().slice(0, 20000);
      if (!content) throw new Error('extracted text is empty');
      const result = writeInternal({
        text: content,
        scopeId: target.scopeId,
        kind: 'observation',
        explicit: true,
        source: 'extractor',
        metadata: {
          derivedFrom: targetTraceId,
          extractor: { uri: uri ?? null, mode: mode ?? null, engine: engine ?? null },
        },
        tags: ['extractor', mode].filter(Boolean),
      });
      const extractedId = result?.trace?.id ?? null;
      audit.record?.({
        actor: 'system',
        action: 'attachment.extract.ingest',
        targetType: 'trace',
        targetId: targetTraceId,
        detail: { extractedTraceId: extractedId, uri: uri ?? null, mode: mode ?? null, chars: content.length },
      });
      return { targetTraceId, extractedTraceId: extractedId, chars: content.length };
    },
    flushLlmFacts,
    recallTiered: ({ query, limit = 20, budget, permBudget, hotBudget, coldBudget, scopeId = config.scope, includeArchived = false } = {}) => {
      const explicit = permBudget != null || hotBudget != null || coldBudget != null;
      const tiers = (!explicit && budget != null)
        ? scaleTierBudgets(budget)
        : {
          perm: permBudget ?? DEFAULT_TIER_BUDGETS.perm,
          hot: hotBudget ?? DEFAULT_TIER_BUDGETS.hot,
          cold: coldBudget ?? DEFAULT_TIER_BUDGETS.cold,
        };
      const result = search(query, { limit, budget: tiers.perm + tiers.hot + tiers.cold, scopeId, includeArchived, gate: config.injectionGate === false ? 'none' : 'inject', noBudget: true });
      const selection = selectTiers(result.items, { budgets: tiers });
      return { query, result, selection, budgets: tiers, text: renderTiers(selection) };
    },
    recallTieredAsync: async ({ query, limit = 20, budget, permBudget, hotBudget, coldBudget, scopeId = config.scope, includeArchived = false } = {}) => {
      const explicit = permBudget != null || hotBudget != null || coldBudget != null;
      const tiers = (!explicit && budget != null)
        ? scaleTierBudgets(budget)
        : {
          perm: permBudget ?? DEFAULT_TIER_BUDGETS.perm,
          hot: hotBudget ?? DEFAULT_TIER_BUDGETS.hot,
          cold: coldBudget ?? DEFAULT_TIER_BUDGETS.cold,
        };
      const result = await searchAsync(query, { limit, budget: tiers.perm + tiers.hot + tiers.cold, scopeId, includeArchived, gate: config.injectionGate === false ? 'none' : 'inject', noBudget: true });
      const selection = selectTiers(result.items, { budgets: tiers });
      return { query, result, selection, budgets: tiers, text: renderTiers(selection) };
    },
    get,
    timeline,
    recentTimeline,
    step: develop.step,
    feedback: (input) => growth.applyFeedback({ ...input, scopeId: input.scopeId ?? config.scope }),
    forget: (input) => {
      const trace = traces.get(input?.traceId);
      if (trace && !scopeWritable(trace.scopeId)) return { removed: false, reason: 'scope-read-only', traceId: input.traceId };
      return privacy.forget(input);
    },
    privacy,
    reflect: (options = {}) => {
      const now = options.now ?? Date.now();
      const windowDays = options.windowDays ?? 1;
      return reflect.reflect({
        ...options,
        scopeId: options.scopeId ?? config.scope,
        trigger: options.trigger ?? 'manual',
        evidence: options.evidence ?? collectEvidence(db, {
          scopeId: options.scopeId ?? config.scope,
          sinceIso: options.since ?? new Date(now - Math.max(0.1, windowDays) * 86_400_000).toISOString(),
          untilIso: options.until ?? new Date(now + 60_000).toISOString(),
          externalFile: externalEvidenceFile,
        }),
      });
    },
    // 意图—结果对齐：claim 记「声称会做什么」，observe 记「实际发生什么」。
    alignment: {
      claim: (options = {}) => alignment.claim({ ...options, scopeId: options.scopeId ?? config.scope }),
      observe: (options = {}) => alignment.observe(options),
      open: (options = {}) => alignment.open({ ...options, scopeId: options.scopeId ?? config.scope }),
      recent: (options = {}) => alignment.recent({ ...options, scopeId: options.scopeId ?? config.scope }),
      deviations: (options = {}) => alignment.deviations({ ...options, scopeId: options.scopeId ?? config.scope }),
    },
    evidence: (options = {}) => collectEvidence(db, { ...options, scopeId: options.scopeId ?? config.scope, externalFile: options.externalFile ?? externalEvidenceFile }),
    reflectBackfill: (options = {}) => reflect.backfillEpisodes({ ...options, scopeId: options.scopeId ?? config.scope }),
    evaluateDevelopment: (options = {}) => development.evaluate({ ...options, scopeId: options.scopeId ?? config.scope }),
    rebuildVector: (options = {}) => vector?.rebuild({ ...options, scopeId: options.scopeId ?? config.scope }) ?? { rebuilt: 0 },
    rebuildVectorAsync: (options = {}) => vector?.rebuildAsync({ ...options, scopeId: options.scopeId ?? config.scope }) ?? Promise.resolve({ rebuilt: 0 }),
    indexVectorAsync: async (traceId, options = {}) => {
      if (!vector || !traceId) return null;
      const trace = traces.get(traceId);
      if (!trace) throw new Error(`trace not found: ${traceId}`);
      return vector.upsertAsync(traceId, `${trace.title ?? ''} ${trace.content ?? ''} ${trace.summary ?? ''}`, options);
    },
    exportMarkdown: (dir, options = {}) => exportMarkdown({
      repos: { traces, facts, entities },
      engines: { skills },
      self,
    }, dir, { ...options, scopeId: options.scopeId ?? config.scope }),
    importMarkdown: (root, options = {}) => importMarkdown({ write }, root, { ...options, scopeId: options.scopeId ?? config.scope }),
    syncMarkdown: (root, options = {}) => syncMarkdown({ repos: { traces, audit }, write }, root, { ...options, scopeId: options.scopeId ?? config.scope }),
    health: (options = {}) => health.audit({ ...options, scopeId: options.scopeId ?? config.scope }),
    // 2026-11-26 助手自建：只读审计。过期/矛盾/争议/僵尸/归档候选/完整性，只报不改。
    auditMemory: (options = {}) => auditMemory(db, {
      scopeId: options.scopeId ?? options.scope ?? config.scope,
      now: options.now,
      limit: options.limit,
      zombieDays: options.zombieDays,
      maxImportance: options.maxImportance,
      archiveRetrievability: config.dsr?.archiveRetrievability ?? 0.35,
      decay: config.dsr?.decay ?? -0.5,
    }),
    self,
    // 2026-11-27：工程模式开关。临时生效，重启回配置默认。
    design: {
      status: () => ({
        mode: designMode,
        floors: {
          coherence: config.selfDesign?.floorCoherence ?? 0.3,
          safety: config.selfDesign?.floorSafety ?? 0.2,
        },
        note: designMode ? '工程模式开着：coherence/safety 只升不降、energy 不扣。' : '工程模式关着：按正常情绪逻辑漂移。',
      }),
      set: (on) => {
        designMode = on === true;
        return { mode: designMode };
      },
    },
    working: workingStore,
    goals: goalStore,
    emotion,
    renderWorking: (options = {}) => renderWorkingMemory(workingStore.list({ scopeId: options.scopeId ?? config.scope }), options),
    enqueueReflect(options = {}) {
      return jobs.enqueue({
        kind: 'reflect',
        scopeId: options.scopeId ?? config.scope,
        payload: { ...options, scopeId: options.scopeId ?? config.scope },
        operationId: options.operationId ?? null,
      });
    },
    runner,
    close() {
      closeDatabase(db);
    },
  };
}
