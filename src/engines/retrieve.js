import { retrievability } from '../memory/dsr.js';
import { estimateTokens, jaccard, overlapScore, tokens, tokensCached } from '../memory/tokenizer.js';
import { daysBetween, nowIso } from '../core/time.js';
import { matchesFilters } from '../memory/query.js';
import { competingFactor, withSuppression } from './inhibition.js';
import { expansionVariants } from './query-expansion.js';
import { linearRerank } from './linear-rerank.js';

const INTENT_RULES = [
  [/昨天|今天|明天|上周|上个月|去年|什么时候|多久|时间|日期|几点|temporal/i, 'temporal'],
  [/后来|故事|一路|怎么走到|经历|回忆|narrative/i, 'narrative'],
  [/怎么|如何|步骤|流程|做法|教我|how to|procedure/i, 'procedural'],
  [/你是谁|你的边界|你的人设|你喜欢什么|你记得.*自己|identity/i, 'identity'],
  [/关系|和.*有关|谁认识|属于|relat|graph/i, 'relational'],
  [/是什么|多少|哪里|谁|fact|what|who|where/i, 'fact'],
];

export function classifyIntent(query) {
  const value = String(query ?? '');
  for (const [pattern, intent] of INTENT_RULES) {
    if (pattern.test(value)) return intent;
  }
  return 'fact';
}

export const INTENT_WEIGHTS = Object.freeze({
  fact: { fusion: 0.55, importance: 0.15, recency: 0.1, confidence: 0.15, access: 0.05, match: 0.25, exact: 0.2 },
  temporal: { fusion: 0.4, importance: 0.1, recency: 0.35, confidence: 0.1, access: 0.05, match: 0.25, exact: 0.2 },
  relational: { fusion: 0.5, importance: 0.15, recency: 0.1, confidence: 0.2, access: 0.05, match: 0.25, exact: 0.2 },
  procedural: { fusion: 0.45, importance: 0.25, recency: 0.1, confidence: 0.15, access: 0.05, match: 0.25, exact: 0.2 },
  narrative: { fusion: 0.4, importance: 0.15, recency: 0.3, confidence: 0.1, access: 0.05, match: 0.25, exact: 0.2 },
  identity: { fusion: 0.35, importance: 0.3, recency: 0.05, confidence: 0.25, access: 0.05, match: 0.25, exact: 0.2 },
});

export function weightedRrf(lists, { k = 60 } = {}) {
  const scores = new Map();
  for (const list of lists) {
    if (!Array.isArray(list?.items)) continue;
    const weight = Number(list.weight) || 1;
    let rank = 0;
    for (const item of list.items) {
      const id = item.id;
      if (!id) continue;
      rank += 1;
      const current = scores.get(id) ?? { id, score: 0, sources: [] };
      current.score += weight / (k + rank);
      current.sources.push({ name: list.name, rank, weight });
      scores.set(id, current);
    }
  }
  return scores;
}

function normalize(value, max) {
  if (!Number.isFinite(value) || max <= 0) return 0;
  return Math.min(1, value / max);
}

function snippet(trace, max = 220) {
  const value = trace.summary || trace.content || '';
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

function queryCoverage(wanted, present) {
  if (!wanted || !present || wanted.size === 0 || present.size === 0) return 0;
  let shared = 0;
  for (const token of wanted) if (present.has(token)) shared += 1;
  return shared / wanted.size;
}

/**
 * 作者归属权重（2026-11-28 加）：
 * 自己写下的记忆 > 对话捕获 > 派生/导入。让「我写的」在召回里更容易被自己想起来。
 */
const AUTHOR_WEIGHT = Object.freeze({
  self: 1.15,
  subbrain: 1.05,
  captured: 1.0,
  imported: 0.9,
  derived: 0.85,
});

/**
 * 2026-12-11（③ 事故夹具 case-01 抓到）：回声室。
 * 模型读回原话后写一条转述（authorKind=self，权重 1.15），会压过用户原话（captured 1.0）。
 * 反思类降一档：仍然召回、仍然注入，只是不许排在一手原话前面。
 * 0.85 × 1.15 = 0.9775 < 1.0 —— 刚好不越线，也不把反思打到看不见。
 */
const REFLECTION_WEIGHT = 0.85;

function candidateFromTrace(trace, fusion, intent, now, decay, weights = null, queryTokens = null, inhibition = null, expandTokens = null, expandMatchFactor = 0.5) {
  const recency = retrievability(trace.stability, daysBetween(trace.lastAccessAt || trace.recordedAt, now), decay);
  const access = Math.log1p(Number(trace.accessCount) || 0) / Math.log1p(50);
  const w = { ...(INTENT_WEIGHTS[intent] || INTENT_WEIGHTS.fact), ...(weights ?? {}) };
  const fusionScore = typeof fusion === 'number' ? fusion : Number(fusion?.score) || 0;
  const text = `${trace.title ?? ''} ${trace.content ?? ''} ${trace.summary ?? ''}`;
  // 2026-12-05 助手：同一条痕迹会反复出现在多次搜索里，走带缓存的取词（结果与 tokens() 完全一致）
  const textTokens = tokensCached(`${trace.id}|${text.length}`, text);
  const match = queryCoverage(queryTokens, textTokens);
  // 2026-12-06 助手（路线 A）：如果这条痕迹含查询的某个同义说法，
  // 它对该查询的「匹配度」不应被原查询词覆盖不足一票否决。
  // 只给到五折（0.5），且 exact 仍然只认原查询全覆盖 —— 不给同义词发「精确命中」的名分。
  const expandMatch = expandTokens && expandTokens.size > 0 ? queryCoverage(expandTokens, textTokens) : 0;
  const effectiveMatch = Math.max(match, expandMatch * expandMatchFactor);
  const authorBoost = AUTHOR_WEIGHT[String(trace.authorKind ?? 'captured')] ?? 1;
  const reflectionFactor = trace.kind === 'reflection' ? REFLECTION_WEIGHT : 1;
  const utility = (w.fusion * fusionScore
    + w.importance * Number(trace.importance || 0)
    + w.recency * recency
    + w.confidence * Number(trace.confidence || 0)
    + w.access * access
    + w.match * effectiveMatch
    + w.exact * (match >= 0.999 ? 1 : 0)) * (inhibition ? competingFactor(trace.metadata, now, inhibition) : 1) * authorBoost * reflectionFactor;
  // 2026-12-05 助手：原来 snippet(trace) 在同一个返回对象里算两次（snippet 和 cost）
  const snip = snippet(trace);
  return {
    id: trace.id,
    type: 'trace',
    layer: trace.kind === 'identity' ? 'L0' : trace.kind === 'reflection' ? 'L5' : 'L2',
    title: trace.title || trace.kind,
    snippet: snip,
    text,
    tokenSet: textTokens,
    utility,
    recency,
    match: effectiveMatch,
    importance: Number(trace.importance || 0),
    confidence: Number(trace.confidence || 0),
    validAt: trace.validAt,
    recordedAt: trace.recordedAt,
    cost: Math.max(16, estimateTokens(snip)),
    sources: fusion.sources,
    attachments: Array.isArray(trace.metadata?.attachments) ? trace.metadata.attachments.length : 0,
    trace,
  };
}

/**
 * Budgeted portfolio selection: pick a small set that covers the query without
 * paying for near-duplicates. The first item is always allowed so a tiny budget
 * still returns something.
 */
export function selectPortfolio(candidates, {
  budget = 2200,
  limit = 12,
  lambda = 0.35,
  mu = 0.08,
} = {}) {
  const ranked = [...candidates].sort((a, b) => b.utility - a.utility);
  const selected = [];
  const dropped = [];
  let used = 0;
  for (const candidate of ranked) {
    if (selected.length >= limit) {
      dropped.push({ id: candidate.id, reason: 'limit' });
      continue;
    }
    const cost = Math.max(1, Math.min(candidate.cost, budget));
    if (used + cost > budget) {
      dropped.push({ id: candidate.id, reason: 'budget' });
      continue;
    }
    let redundancy = 0;
    for (const chosen of selected) {
      const candidateTokens = candidate.tokenSet ?? candidate.text;
      const chosenTokens = chosen.tokenSet ?? chosen.text;
      redundancy = Math.max(redundancy, jaccard(candidateTokens, chosenTokens), overlapScore(candidateTokens, chosenTokens) * 0.8);
    }
    const gain = candidate.utility - lambda * redundancy - mu * (cost / Math.max(1, budget));
    if (selected.length > 0 && gain <= 0) {
      dropped.push({ id: candidate.id, reason: 'low-marginal-gain', gain });
      continue;
    }
    selected.push({ ...candidate, cost, redundancy, gain });
    used += cost;
  }
  return { selected, dropped, used, budget };
}

export function createRetrievalEngine({ traces, facts = null, graph = null, vector = null, policy = null, config = {}, reranker = null } = {}) {
  const defaults = {
    budget: config.contextBudget ?? 2200,
    limit: config.resultLimit ?? 20,
    ftsLimit: config.ftsLimit ?? 40,
    k: 20,
    lambda: config.mmrLambda ?? 0.35,
    mu: config.costPenalty ?? 0.08,
    recentMinMatch: config.recentMinMatch ?? 0.12,
    recentImportanceFloor: config.recentImportanceFloor ?? 0.8,
    // A trace whose fact was superseded (its event is the source of an
    // invalidated fact) is historical: keep it searchable but rank it below the
    // replacement. Without this, overwrite correctness lived only in the fact
    // layer while retrieval still surfaced the old sentence.
    retiredPenalty: config.retiredPenalty ?? 0.7,
    // 2026-12-06 助手（路线 A）：查询扩展出来的每个说法单独做一路 FTS。
    // 权重接近 fts（1.0），因为它提供的也是一条**精确措辞**证据，不是模糊提示。
    expandWeight: config.expandWeight ?? 0.9,
    // 同义说法命中后 match 的折算系数：只补「原查询词覆盖不足」的场，不重排已经匹配得很好的结果。
    expandMatchFactor: config.expandMatchFactor ?? 0.5,
    // 2026-12-06 助手：可选 deep-rerank。默认关；开启后先取深候选，再用 HTTP reranker 重排。
    // 5.8~14.5 秒/查询（CPU int8），只适合显式“慢速深检索”，不放进默认路径。
    rerankInSearch: config.rerankInSearch === true,
    rerankLimit: config.rerankLimit ?? 50,
    rerankBudget: config.rerankBudget ?? 8000,
    // 2026-12-06 助手：线性重排。默认关；候选级 40 维特征，打分近零延迟。
    // 候选池预算 16000 是为了真能选出 100 条（8000 时实测只选到 58~64 条，
    // 与模型训练/冻结时的 100 候选口径不一致）。最终返回仍守用户 budget。
    linearRerank: config.linearRerank === true,
    linearRerankPool: config.linearRerankPool ?? 100,
    linearRerankMin: config.linearRerankMin ?? 12,
    linearRerankBudget: config.linearRerankBudget ?? 16000,
    decay: config.dsr?.decay ?? -0.5,
    inhibition: config.features?.inhibition === true
      ? {
        strength: config.inhibitionStrength ?? 0.35,
        halfLifeDays: config.inhibitionHalfLifeDays ?? 14,
        step: config.inhibitionStep ?? 0.15,
        competitorSim: config.inhibitionCompetitorSim ?? 0.5,
      }
      : null,
  };

  // 深排是否真的会跑：把「请求了但被静默跳过」的情况变成可观测的 reason。
  function linearDecision(query, limit, option) {
    const requested = option === true || (option === undefined && defaults.linearRerank);
    if (!requested || option === false) return { requested: false, ok: false, reason: 'off' };
    if (limit < defaults.linearRerankMin) return { requested: true, ok: false, reason: 'limit-below-min' };
    if (!/[\u4e00-\u9fff]/.test(String(query ?? ''))) return { requested: true, ok: false, reason: 'non-chinese' };
    return { requested: true, ok: true, reason: null };
  }

  function capByBudget(items, budget, limit = Number.POSITIVE_INFINITY) {
    const capped = [];
    let spent = 0;
    for (const item of items) {
      if (capped.length >= limit) break;
      const cost = Number(item.cost) || 0;
      if (spent + cost > budget) break;
      capped.push(item);
      spent += cost;
    }
    return capped;
  }

  function searchSources(query, { scopeId = 'global', limit = 12, now = Date.now(), includeArchived = false, includeRetired = false, weights = null, filters = null, vectorHits = null, gate = 'none' } = {}, intent = 'fact') {
    const queryTokens = tokens(query);
    const sourceTrace = [];
    const lists = [];
    let ftsCount = 0;
    let recentCount = 0;
    // Retired facts are the write-side truth: collect the events they came from
    // so the matching traces can be demoted below their replacements.
    const retiredEvents = (() => {
      if (!facts || typeof facts.list !== 'function') return null;
      try {
        // 2026-12-05 助手：优先走「只取 source_event_id 一列」的窄查询；
        // 老仓库没有该方法时退回原来的全行路径（向后兼容）。
        if (typeof facts.invalidatedEventIds === 'function') {
          const ids = facts.invalidatedEventIds(scopeId, { limit: 2000 });
          return ids.length ? new Set(ids) : null;
        }
        const rows = facts.list({ scopeId, status: 'invalidated', limit: 2000 });
        if (!rows.length) return null;
        const set = new Set();
        for (const row of rows) {
          const eventId = row?.sourceEventId ?? null;
          if (eventId) set.add(eventId);
        }
        return set.size ? set : null;
      } catch {
        return null;
      }
    })();
    try {
      let hits = traces.searchFts(query, { scopeId, limit: Math.max(limit * 3, defaults.ftsLimit), includeArchived });
      let sourceName = 'fts';
      if (!hits.length) {
        // Character fallback: only when the exact bigram query has no hits.
        // This keeps normal FTS precision and lets 米饭 find 米饭 via 饭.
        hits = traces.searchFts(query, {
          scopeId,
          limit: Math.max(limit * 3, defaults.ftsLimit),
          includeArchived,
          soft: true,
        });
        sourceName = 'fts-soft';
      }
      ftsCount = hits.length;
      if (hits.length) lists.push({ name: sourceName, weight: sourceName === 'fts-soft' ? 0.7 : 1.0, items: hits });
    } catch (error) {
      sourceTrace.push({ source: 'fts', ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    // 查询扩展（2026-12-06 · 路线 A）：把查询里的人话扩成库里真出现过的说法，
    // 每个说法**单独**做一路 FTS，再与主检索在 RRF 里合并。
    // 为什么不拼成一个长查询：buildMatchQuery 只取前 24 个 token 且全 OR，
    // 实测 key-vault 单独检索 gold 第 5，拼进长查询后掉到第 18。
    // 特异性闸门：中文变体若把候选池填满（模板 127 行、上线 80 行），说明它在库里是大词，
    // 整路丢弃；含拉丁词的变体（key-vault / oneclick）天然是多 token AND，池满也保留。
    let expandLists = 0;
    const expandTokenMap = new Map();
    const variants = expansionVariants(query);
    if (variants.length && typeof traces.searchFts === 'function') {
      const variantLimit = Math.max(limit * 3, defaults.ftsLimit);
      for (const variant of variants) {
        try {
          // 变体是「一个说法」，必须整词命中：key-vault 若按 OR 会变成 key OR vault，
          // 55 行的精确短语膨胀成几百行，gold 直接被挤出候选池。
          const hits = traces.searchFts(variant, { scopeId, limit: variantLimit, includeArchived, mode: 'and' });
          const variantTokens = tokens(variant);
          // 特异性闸门：中文变体若把候选池填满（模板/人设/归档候选/上线），说明它在库里是大词，
          // 前几名也多是同话题噪声；整路丢弃。含拉丁词的变体（key-vault / oneclick）天然是
          // 多 token AND，仍保留 —— 它们池满时前几名依然是强证据。
          const latin = /[a-z0-9]/i.test(variant);
          if (hits.length === 0 || (hits.length >= variantLimit && !latin)) continue;
          lists.push({ name: 'expand', weight: defaults.expandWeight, items: hits });
          expandLists += 1;
          // 记下「这条痕迹是凭哪个说法的词命中的」，给它的 match 计分用。
          for (const hit of hits) {
            let set = expandTokenMap.get(hit.id);
            if (!set) { set = new Set(); expandTokenMap.set(hit.id, set); }
            for (const token of variantTokens) set.add(token);
          }
        } catch (error) {
          sourceTrace.push({ source: 'expand', ok: false, variant, error: error instanceof Error ? error.message : String(error) });
        }
      }
      if (expandLists > 0) sourceTrace.push({ source: 'expand', ok: true, count: expandLists, variants });
    }
    try {
      const recent = traces.list({ scopeId, state: 'active', limit: Math.max(limit * 4, 50) });
      recentCount = recent.length;
      if (recent.length) lists.push({ name: 'recent', weight: 0.35, items: recent });
    } catch (error) {
      sourceTrace.push({ source: 'recent', ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    if (facts && typeof facts.queryAt === 'function') {
      // Facts are optional in this version; the hook is here so graph-aware
      // retrieval can be added without changing the engine contract.
      sourceTrace.push({ source: 'facts', ok: true, count: 0 });
    }
    if (graph && typeof graph.search === 'function') {
      try {
        const graphResult = graph.search(query, { scopeId, limit: Math.max(limit * 2, 10), at: nowIso(now) });
        const seen = new Set();
        const items = [];
        for (const trace of graphResult.traces ?? []) {
          if (!trace || seen.has(trace.id)) continue;
          seen.add(trace.id);
          items.push(trace);
        }
        if (items.length) lists.push({ name: 'graph', weight: 0.9, items });
        sourceTrace.push({ source: 'graph', ok: true, count: items.length, entities: graphResult.entities?.length ?? 0, facts: graphResult.facts?.length ?? 0 });
      } catch (error) {
        sourceTrace.push({ source: 'graph', ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (vector && (vectorHits !== null || typeof vector.search === 'function')) {
      // 2026-12-06 三方复核一致点：同步 search() 在 async embedder 下会跳过语义通道。
      // 原来这里照样报 ok:true/count:0 —— 调用方会以为是「记忆里没有」。现在如实报 ok:false。
      const usedAsync = vectorHits !== null;
      const skipBefore = (() => { try { return vector?.status?.()?.syncSkip?.at ?? 0; } catch { return 0; } })();
      try {
        const hits = vectorHits !== null
          ? vectorHits
          : vector.search(query, { scopeId, limit: Math.max(limit * 3, 20), includeArchived });
        const seen = new Set();
        const items = [];
        for (const hit of hits) {
          if (seen.has(hit.traceId)) continue;
          const trace = traces.get(hit.traceId);
          if (!trace) continue;
          seen.add(hit.traceId);
          items.push(trace);
        }
        if (items.length) lists.push({ name: 'vector', weight: 3.0, items });
        // 2026-12-06 寒复核：把「这次扫了多少、有没有被截断」带到结果里，
        // 只放 status() 里的话调用方看不见（静默截断）。scan 为 null 表示不适用/未跑。
        const scan = (() => {
          try { return vector?.status?.()?.scan ?? null; } catch { return null; }
        })();
        const skip = (() => { try { return vector?.status?.()?.syncSkip ?? null; } catch { return null; } })();
        const skippedSync = !usedAsync && Boolean(skip) && (skip.at ?? 0) > skipBefore;
        sourceTrace.push({
          source: 'vector',
          ok: !skippedSync,
          count: items.length,
          ...(skippedSync ? { reason: skip.reason, semantic: 'unavailable' } : { semantic: usedAsync ? 'async' : 'sync' }),
          scan,
        });
      } catch (error) {
        sourceTrace.push({ source: 'vector', ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    }
    const fused = weightedRrf(lists, { k: defaults.k });
    const maxFusion = Math.max(1e-9, ...[...fused.values()].map((entry) => entry.score));
    const candidates = [];
    const fallbacks = [];
    let gated = 0;
    let retiredSkipped = 0;
    // 2026-12-05 助手：一次批量取回所有融合候选，替代循环内逐个 traces.get（profile 里 22%）。
    // 老仓库没有 getMany 时退回原路径。
    const preloaded = typeof traces.getMany === 'function' ? traces.getMany([...fused.keys()]) : null;
    for (const [id, entry] of fused) {
      const trace = preloaded ? preloaded.get(id) : traces.get(id);
      if (!trace || trace.state === 'archived' && !includeArchived) continue;
      if (filters && !matchesFilters(trace, filters)) continue;
      const candidate = candidateFromTrace(trace, { ...entry, score: normalize(entry.score, maxFusion) }, intent, now, defaults.decay, weights, queryTokens, defaults.inhibition, expandTokenMap.get(trace.id) ?? null, defaults.expandMatchFactor);
      // Historical sentence whose fact was superseded. Default recall drops it
      // (the replacement answers the question); an explicit includeRetired keeps
      // it, ranked below live memories.
      if (retiredEvents && retiredEvents.has(trace.eventId)) {
        // 2026-12-06 助手：「来源事实被作废」不等于「这条痕迹对当前查询没用」。
        // 实测有一条 FTS 排第 1 的记录因为这里 continue 而整个消失。
        // 改成降权保留（× retiredPenalty）并标记 retired，让调用方自己判断。
        if (!includeRetired) retiredSkipped += 1;
        candidate.utility *= defaults.retiredPenalty;
        candidate.retired = true;
      }
      // Prompt-injection gate: only weaken candidates that entered solely via
      // the recency list or the soft FTS fallback. Strong sources still pass.
      // High importance is allowed to bypass the match floor, preserving the
      // 0.4.11 behaviour for identity-grade memories.
      const strongSource = (entry.sources ?? []).some((source) => ['fts', 'graph', 'vector', 'vector-ann', 'facts', 'expand'].includes(source.name));
      if (gate === 'inject' && !strongSource
          && candidate.match < defaults.recentMinMatch
          && candidate.importance < defaults.recentImportanceFloor) {
        fallbacks.push(candidate);
        gated += 1;
        continue;
      }
      candidates.push(candidate);
    }
    // Nothing survived the gate: keep one important recent memory so a non-empty
    // store never injects an empty block, but never flood the prompt.
    if (gate === 'inject' && candidates.length === 0 && fallbacks.length) {
      fallbacks.sort((a, b) => b.importance - a.importance || b.recency - a.recency);
      candidates.push(fallbacks[0]);
    }
    // 2026-12-06 助手：fts/vector/graph 在上面已经各自 push 过一次（带上 ok/error 信息），
    // 这里只补那些还没上报过的来源 —— 否则 sources 里同一条会出现两遍，
    // 排查时看起来像「向量被算了两遍」。
    const reported = new Set(sourceTrace.map((s) => s.source));
    for (const list of lists) {
      if (reported.has(list.name)) continue;
      sourceTrace.push({ source: list.name, ok: true, count: list.items.length });
    }
    return { candidates, sourceTrace, ftsCount, recentCount, gated, retiredSkipped, expandLists };
  }

  function search(query, {
    scopeId = 'global',
    budget = defaults.budget,
    limit = defaults.limit,
    now = Date.now(),
    includeArchived = false,
    includeRetired = false,
    filters = null,
    vectorHits = null,
    gate = 'none',
    linearRerank: linearRerankOption = undefined,
  } = {}) {
    const started = Date.now();
    const intent = classifyIntent(query);
    const activePolicy = (() => {
      try { return policy?.('retrieval') ?? null; } catch { return null; }
    })();
    const policyWeights = activePolicy?.weights ?? activePolicy?.intentWeights ?? null;
    const effectiveBudget = activePolicy?.budget != null
      ? Math.max(64, Math.min(20000, Number(activePolicy.budget)))
      : budget;
    const queryTokens = tokens(query);
    const linear = linearDecision(query, limit, linearRerankOption);
    const wantLinear = linear.ok;
    let linearInfo = linear.requested && !linear.ok ? { ok: false, reason: linear.reason } : null;
    const poolLimit = wantLinear ? Math.max(limit, defaults.linearRerankPool) : limit;
    const searchBudget = wantLinear ? Math.max(effectiveBudget, defaults.linearRerankBudget) : effectiveBudget;
    const sources = searchSources(query, { scopeId, limit: poolLimit, now, includeArchived, includeRetired, weights: policyWeights, filters, vectorHits, gate }, intent);
    const portfolio = selectPortfolio(sources.candidates, {
      budget: searchBudget,
      limit: poolLimit,
      lambda: defaults.lambda,
      mu: defaults.mu,
    });
    if (defaults.inhibition) {
      // Suppress only semantic competitors: candidates that lost the recall and
      // are near-duplicates of something that was selected. At most three per
      // recall, and at most once per 24h per trace so a busy loop cannot bury a
      // memory permanently.
      const selectedTexts = portfolio.selected.map((item) => item.text ?? '');
      let suppressed = 0;
      for (const candidate of sources.candidates) {
        if (suppressed >= 3) break;
        if (portfolio.selected.some((item) => item.id === candidate.id)) continue;
        const text = candidate.text ?? '';
        const similarity = selectedTexts.reduce((max, other) => (other ? Math.max(max, jaccard(text, other)) : max), 0);
        if (similarity < (defaults.inhibition.competitorSim ?? 0.5)) continue;
        const trace = traces.get(candidate.id);
        if (!trace) continue;
        const last = Date.parse(trace.metadata?.suppressedAt ?? '');
        if (Number.isFinite(last) && now - last < 86_400_000) continue;
        try {
          traces.update(trace.id, {
            metadata: withSuppression(trace.metadata, now, {
              step: defaults.inhibition.step,
              halfLifeDays: defaults.inhibition.halfLifeDays,
            }),
          });
          suppressed += 1;
        } catch {
          /* suppression is best-effort; a recall must never fail because of it */
        }
      }
    }
    let selected = portfolio.selected;
    if (wantLinear) {
      try {
        if (selected.length > limit) {
          selected = linearRerank(selected, queryTokens, { now }).slice(0, limit);
          linearInfo = {
            ok: true,
            candidates: portfolio.selected.length,
            poolTarget: defaults.linearRerankPool,
            selected: selected.length,
          };
        } else {
          linearInfo = {
            ok: false,
            reason: 'few-candidates',
            candidates: selected.length,
            poolTarget: defaults.linearRerankPool,
          };
        }
      } catch (error) {
        selected = selected.slice(0, limit);
        linearInfo = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      // 候选池预算只用于「选出 100 条」；最终返回仍必须守住用户给的预算。
      const capped = capByBudget(selected, effectiveBudget, limit);
      selected = capped;
      if (linearInfo?.ok) {
        linearInfo.selected = selected.length;
        if (selected.length === 0) {
          linearInfo = {
            ok: false,
            reason: 'budget',
            candidates: portfolio.selected.length,
            poolTarget: defaults.linearRerankPool,
            selected: 0,
          };
        }
      }
    }
    const used = selected.reduce((sum, item) => sum + (item.cost || 0), 0);
    const items = selected.map((item) => ({
      id: item.id,
      type: item.type,
      layer: item.layer,
      title: item.title,
      snippet: item.snippet,
      score: Math.round(item.utility * 1000) / 1000,
      cost: item.cost,
      sources: item.sources,
      validAt: item.validAt,
      recordedAt: item.recordedAt,
      importance: Number(item.importance ?? 0),
      confidence: Number(item.confidence ?? 0),
      match: Number(item.match ?? 0),
      kind: item.trace?.kind ?? null,
      // 2026-12-09 P1 补：tiers.js 的 isPerm 会读 protected；映射漏了它，
      // 线上 `protected===1` 就永远是假（手搭 item 的测试才没抓到）。
      protected: Number(item.trace?.protected ?? 0),
      retired: item.retired === true,
      // 2026-12-11（⑧）：原话透传给渲染层；没有就是 null，别编。
      quote: typeof item.trace?.metadata?.quote === 'string' ? item.trace.metadata.quote : null,
      // 写入时扫描到「像指令的外部文本」→ 渲染层加标记，提醒模型只当数据。
      injection: item.trace?.metadata?.injection === true,
      // 2026-12-11（⑧）：落笔时解析出的时间窗口（指的是什么时候），没有就是 null。
      temporal: item.trace?.metadata?.temporal ?? null,
      why: item.sources.map((source) => `${source.name}#${source.rank}`).join(','),
      attachments: item.attachments ?? 0,
    }));
    return {
      query,
      intent,
      scopeId,
      items,
      budget: { used, total: effectiveBudget },
      trace: {
        elapsedMs: Date.now() - started,
        candidates: sources.candidates.length,
        gated: sources.gated ?? 0,
        retiredSkipped: sources.retiredSkipped ?? 0,
        expandLists: sources.expandLists ?? 0,
        linearRerank: linearInfo,
        selected: items.length,
        dropped: portfolio.dropped.length,
        sources: sources.sourceTrace,
      },
      at: nowIso(now),
    };
  }

  async function searchAsync(query, options = {}) {
    if (!vector || typeof vector.searchAsync !== 'function') return search(query, options);
    const started = Date.now();
    const limit = options.limit ?? defaults.limit;
    const userBudget = options.budget ?? defaults.budget;
    const useRerank = Boolean(reranker) && (options.rerank === true || defaults.rerankInSearch);
    const deepLimit = useRerank ? Math.max(limit, defaults.rerankLimit) : limit;
    const linear = linearDecision(query, limit, options.linearRerank);
    const wantLinear = linear.ok;
    const linearPool = wantLinear ? Math.max(limit, defaults.linearRerankPool) : limit;
    const fetchLimit = Math.max(deepLimit, linearPool);
    let vectorHits = [];
    // 2026-12-11 C 组（淬审查 P1）：向量召回整体失败以前被吞成「0 条向量候选」，
    // 调用方只能看到 vector 计数为 0，分不清「没有命中」和「检索崩了」。
    let vectorError = null;
    try {
      vectorHits = await vector.searchAsync(query, {
        scopeId: options.scopeId ?? 'global',
        limit: Math.max(fetchLimit * 3, 20),
        includeArchived: options.includeArchived === true,
      });
    } catch (error) {
      vectorError = error instanceof Error ? error.message : String(error);
      vectorHits = [];
    }
    const base = search(query, {
      ...options,
      budget: useRerank ? Math.max(userBudget, defaults.rerankBudget) : userBudget,
      ...(useRerank ? { limit: deepLimit } : {}),
      vectorHits,
    });
    if (base?.trace) {
      base.trace.vector = vectorError ? { ok: false, error: vectorError } : { ok: true };
    }
    if (!useRerank) return base;
    try {
      // 只把 snippet 交给重排器，避免把完整正文（可能含敏感内容）发到外部服务。
      const docs = base.items.map((item) => item.snippet || item.title || '');
      const ranked = await reranker.rerank(query, docs, { topN: docs.length });
      const seen = new Set();
      const ordered = [];
      for (const row of ranked) {
        const item = base.items[row.index];
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        ordered.push(item);
      }
      for (const item of base.items) {
        if (!seen.has(item.id)) { seen.add(item.id); ordered.push(item); }
      }
      const items = capByBudget(ordered, userBudget, limit);
      const used = items.reduce((sum, item) => sum + (item.cost || 0), 0);
      const baseElapsed = Number(base.trace?.elapsedMs) || 0;
      return {
        ...base,
        items,
        budget: { ...base.budget, total: userBudget, used },
        trace: {
          ...base.trace,
          elapsedMs: Date.now() - started,
          rerank: {
            ok: items.length > 0,
            ...(items.length === 0 ? { reason: 'budget' } : {}),
            model: reranker.model ?? null,
            candidates: base.items.length,
            selected: items.length,
            elapsedMs: Math.max(0, Date.now() - started - baseElapsed),
          },
        },
      };
    } catch (error) {
      // Fail open：重排服务挂了就按深检索的基线顺序返回，不假装成功。
      const items = capByBudget(base.items, userBudget, limit);
      const used = items.reduce((sum, item) => sum + (item.cost || 0), 0);
      return {
        ...base,
        items,
        budget: { ...base.budget, total: userBudget, used },
        trace: {
          ...base.trace,
          elapsedMs: Date.now() - started,
          rerank: { ok: false, error: error instanceof Error ? error.message : String(error) },
        },
      };
    }
  }

  function timeline({ scopeId = 'global', aroundId, before = 5, after = 5, now = Date.now() } = {}) {
    const anchor = aroundId ? traces.get(aroundId) : null;
    if (!anchor) return { anchor: null, items: [] };
    const all = traces.list({ scopeId, state: 'active', limit: 500 });
    const sorted = all.slice().sort((a, b) => String(a.recordedAt).localeCompare(String(b.recordedAt)));
    const index = sorted.findIndex((item) => item.id === anchor.id);
    if (index < 0) return { anchor, items: [] };
    const from = Math.max(0, index - Math.max(0, before));
    const to = Math.min(sorted.length, index + Math.max(0, after) + 1);
    return {
      anchor,
      items: sorted.slice(from, to).map((item) => ({
        id: item.id,
        title: item.title,
        snippet: snippet(item, 160),
        recordedAt: item.recordedAt,
        kind: item.kind,
        isAnchor: item.id === anchor.id,
      })),
      at: nowIso(now),
    };
  }

  return { search, searchAsync, timeline, classifyIntent, defaults };
}
