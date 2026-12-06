import { hashText } from '../core/ids.js';
import { nowIso } from '../core/time.js';
import { cosine } from './embedder.js';
import { createAnnIndex } from './ann.js';
import { createHnswIndex } from './hnsw.js';
import { createExternalAnnClient } from './external-ann.js';
import { CortexError, ERROR_CODES } from '../core/errors.js';

function toBlob(vector) {
  const copy = new Float32Array(vector);
  return Buffer.from(copy.buffer);
}

function fromBlob(blob) {
  const buffer = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  return new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
}

/**
 * Brute-force vector index. It is intentionally simple and local: the number of
 * personal memories is small (thousands, not billions), and a full scan keeps
 * the code auditable. A real ANN backend can replace it behind this interface.
 */
export function createVectorIndex({
  db,
  embedder,
  model = null,
  dim = null,
  annEnabled = false,
  annMin = 500,
  annEngine = 'hnsw',
  annOptions = {},
  externalAnnEnabled = false,
  externalAnnOptions = {},
  logger = null,
  queueMaxAttempts = 4,
  // 2026-12-06 助手：默认 20 万条（175 条/天 ≈ 3.1 年）。
  // 这个值以内**不做任何截断**，召回 = 100%；超过之后才会窗口化，且 status 里必须可见。
  // 依据：真库实测的窗口-召回曲线（cap 2000/3113 = 79%、cap 1000 = 40%）——
  // 截断的代价是远期记忆直接搜不到，所以默认要给足。
  scanCap = 200000,
  scanMaxRows = 2000000,
  // 默认不早停：召回优先。要拿速度换召回时显式打开。
  scanEarlyStop = false,
  scanStrongScore = 0.45,
} = {}) {
  if (!db || !embedder) throw new Error('vector index needs db and embedder');
  const effectiveModel = model ?? embedder.model ?? 'unknown';
  const effectiveDim = Number(dim ?? embedder.dim ?? 0);
  if (!effectiveDim) throw new CortexError(ERROR_CODES.INVALID_INPUT, 'embedder dim is required');
  const annMinCount = Math.max(1, Math.min(100000, Number(annMin) || 500));
  const ann = annEnabled
    ? (annEngine === 'nsw' ? createAnnIndex(annOptions) : createHnswIndex(annOptions))
    : null;
  const externalAnn = externalAnnEnabled && externalAnnOptions?.endpoint
    ? createExternalAnnClient(externalAnnOptions)
    : null;
  let annBuilt = false;
  // Async embedders used to fire-and-forget: a failed call left the trace with
  // no vector and nobody noticed. Keep a small persistent-in-process queue with
  // backoff so a temporary outage heals itself instead of silently rotting.
  const pending = new Map();
  const failed = new Set();
  const maxAttempts = Math.max(1, Number(queueMaxAttempts) || 4);
  const isAsyncEmbedder = () => embedder.kind === 'openai-embedding' || embedder.async === true;

  function enqueue(traceId, text) {
    if (!traceId) return;
    failed.delete(traceId);
    pending.set(traceId, { text: String(text ?? ''), attempts: 0, nextAt: Date.now() });
  }

  async function drainQueue({ max = 20, budgetMs = 0 } = {}) {
    const started = Date.now();
    const now = Date.now();
    const ready = [...pending.entries()]
      .filter(([, task]) => task.nextAt <= now)
      .slice(0, Math.max(1, Math.min(2000, Number(max) || 20)));
    let ok = 0;
    let gaveUp = 0;
    let stoppedBy = 'done';
    const budget = Math.max(0, Number(budgetMs) || 0);
    for (const [traceId, task] of ready) {
      if (budget > 0 && Date.now() - started >= budget) {
        stoppedBy = 'time';
        break;
      }
      try {
        const vector = await embedder.embed(task.text);
        // Remote embedders hand back a Float32Array, not a plain Array; the old
        // Array.isArray() check rejected every real embedding, so the backfill
        // queue retried forever and coverage never moved.
        const length = vector && typeof vector.length === 'number' ? vector.length : -1;
        if (length !== effectiveDim) throw new Error(`embedding dimension mismatch (${length} vs ${effectiveDim})`);
        store(traceId, task.text, vector);
        pending.delete(traceId);
        ok += 1;
      } catch (error) {
        task.attempts += 1;
        logger?.debug?.(`cortex vector attempt ${task.attempts} failed for ${traceId}: ${error instanceof Error ? error.message : String(error)}`);
        if (task.attempts >= maxAttempts) {
          pending.delete(traceId);
          failed.add(traceId);
          gaveUp += 1;
          logger?.warn?.(`cortex vector failed after ${task.attempts} attempts for ${traceId}: ${error instanceof Error ? error.message : String(error)}`);
        } else {
          task.nextAt = now + Math.min(300_000, 1000 * (3 ** task.attempts));
          // A single retryable failure must not stop the whole drain: the old code
          // broke out here, so one bad item starved every other pending vector.
          logger?.info?.(`cortex vector retry scheduled for ${traceId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return { ok, failed: gaveUp, pending: pending.size, elapsedMs: Date.now() - started, stoppedBy };
  }

  /**
   * Queue every active trace that has no embedding yet. This is what makes a
   * recovery possible: the index can lag behind the trace table without
   * needing a full, expensive rebuild.
   */
  function backfillMissing({ scopeId = 'global', limit = 50 } = {}) {
    const rows = db.prepare(`
      SELECT t.id, t.title, t.content, t.summary FROM traces t
      LEFT JOIN embeddings e ON e.trace_id = t.id
      WHERE t.scope_id = ? AND t.state = 'active' AND e.trace_id IS NULL
      ORDER BY t.recorded_at DESC LIMIT ?
    `).all(scopeId, Math.max(1, Math.min(2000, Number(limit) || 50)));
    for (const row of rows) enqueue(row.id, `${row.title ?? ''} ${row.content ?? ''} ${row.summary ?? ''}`);
    return { queued: rows.length, pending: pending.size };
  }

  function ensureAnn() {
    if (!ann || annBuilt) return;
    const rows = db.prepare('SELECT trace_id, vector FROM embeddings WHERE model = ? AND dim = ?').all(effectiveModel, effectiveDim);
    ann.rebuild(rows.map((row) => ({ id: row.trace_id, vector: Array.from(fromBlob(row.vector)) })));
    annBuilt = true;
  }

  function upsert(traceId, text) {
    if (!traceId) return null;
    // Remote providers are async. A write must not block on the network: queue
    // it, and let the scheduler drain the queue with retries. Callers that need
    // completion use upsertAsync().
    if (isAsyncEmbedder()) {
      enqueue(traceId, text);
      return { traceId, pending: true };
    }
    const vector = embedder.embed(String(text ?? ''));
    return store(traceId, text, vector);
  }

  function store(traceId, text, vector) {
    const hash = hashText(String(text ?? ''));
    db.prepare(`
      INSERT INTO embeddings(trace_id, model, dim, vector, hash, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(trace_id) DO UPDATE SET
        model = excluded.model, dim = excluded.dim, vector = excluded.vector,
        hash = excluded.hash, updated_at = excluded.updated_at
    `).run(traceId, effectiveModel, effectiveDim, toBlob(vector), hash, nowIso());
    if (ann) {
      ann.upsert(traceId, Array.from(vector));
      annBuilt = true;
    }
    return { traceId, model: effectiveModel, dim: effectiveDim, hash };
  }

  async function upsertAsync(traceId, text) {
    if (!traceId) return null;
    const vector = await embedder.embed(String(text ?? ''));
    if (!vector) return null;
    return store(traceId, text, vector);
  }

  function remove(traceId) {
    if (ann) ann.remove(traceId);
    return db.prepare('DELETE FROM embeddings WHERE trace_id = ?').run(traceId).changes > 0;
  }

  // 2026-12-06 助手：记录最近一次精确扫描实际扫了多少条（窗口截断可观测，
  // 不然「窗口外的记忆搜不到」会变成静默行为）。
  let lastScan = null;

  function status() {
    const row = db.prepare('SELECT COUNT(*) AS c FROM embeddings').get();
    return {
      model: effectiveModel,
      dim: effectiveDim,
      count: Number(row?.c ?? 0),
      async: isAsyncEmbedder(),
      queue: { pending: pending.size, failed: failed.size, maxAttempts },
      ann: ann ? { enabled: true, engine: annEngine === 'nsw' ? 'nsw' : 'hnsw', size: ann.size(), min: annMinCount, built: annBuilt } : { enabled: false },
      externalAnn: externalAnn ? { enabled: true, endpoint: externalAnn.endpoint } : { enabled: false },
      scan: {
        cap: lastScan?.cap ?? Math.max(100, Math.min(2000000, Number(scanCap) || 20000)),
        max: lastScan?.max ?? Math.max(100, Math.min(5000000, Number(scanMaxRows) || 2000000)),
        scanned: lastScan?.scanned ?? null,
        stoppedEarly: lastScan?.stoppedEarly ?? null,
        earlyStop: lastScan?.earlyStop ?? (scanEarlyStop === true),
        hits: lastScan?.hits ?? null,
        at: lastScan?.at ?? null,
      },
      // 2026-12-06：同步 search() 在 async embedder 下会跳过语义通道 —— 这里如实报出来，
      // 而不是让调用方以为「查过了，0 条」。null 表示最近一次同步调用没有跳过。
      syncSkip: lastSyncSkip,
    };
  }

  function searchWithVector(queryVector, { scopeId = 'global', limit = 20, minScore = 0.05, includeArchived = false } = {}) {
    const stateClause = includeArchived ? "t.state IN ('active','archived')" : "t.state = 'active'";
    if (ann) {
      ensureAnn();
      if (ann.size() >= annMinCount) {
        const approx = ann.search(Array.from(queryVector), Math.max(limit * 3, 20));
        const one = db.prepare(`
          SELECT e.vector FROM embeddings e JOIN traces t ON t.id = e.trace_id
          WHERE e.trace_id = ? AND t.scope_id = ? AND ${stateClause} AND e.model = ? AND e.dim = ?
        `);
        const hits = [];
        for (const candidate of approx) {
          const row = one.get(candidate.id, scopeId, effectiveModel, effectiveDim);
          if (!row) continue;
          const score = cosine(queryVector, fromBlob(row.vector));
          if (score < minScore) continue;
          hits.push({ traceId: candidate.id, score: Math.round(score * 10000) / 10000 });
        }
        if (hits.length >= Math.min(limit, 5)) {
          return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(200, limit)));
        }
      }
    }
    // 2026-12-06 助手：纯 JS 的浮点扫描实测约 600 MFLOP/s（200k×1024 点积 = 337ms）。
    // 硬截「最近 N 条」会直接把远期记忆的语义召回砍掉（真库实测：cap 2000/3113 召回 79%，
    // cap 1000 只有 40%）—— 对「几十年连续自我」是硬伤。
    // 改成**渐进扫描**：按「最近优先」流式读，扫到 softCap 时若命中已够（>= minHits）就停；
    // 不够就继续往后扫（单次遍历，不重复扫），直到命中够或扫完。
    // 典型查询停在 2 万条（≈53ms），弱查询才付全量代价（200k ≈ 546ms），召回不丢。
    const softCap = Math.max(100, Math.min(2000000, Number(scanCap) || 20000));
    const hardCap = Math.max(softCap, Math.min(5000000, Number(scanMaxRows) || 2000000));
    const minHits = Math.max(5, Math.min(200, Number(limit) || 20));
    const earlyStop = scanEarlyStop === true;
    const strongScore = Math.max(0, Math.min(1, Number(scanStrongScore) || 0.45));
    const stmt = db.prepare(`
      SELECT e.trace_id, e.vector
      FROM embeddings e JOIN traces t ON t.id = e.trace_id
      WHERE t.scope_id = ? AND ${stateClause} AND e.model = ? AND e.dim = ?
      ORDER BY t.recorded_at DESC, t.rowid DESC
    `);
    const hits = [];
    let scanned = 0;
    let stoppedEarly = false;
    let bestScore = -1;
    // 2026-12-06 助手 + 寒复核（C1/C2）：
    //   C1 —— 原来 `scanned > softCap && scanned % softCap === 0` 第一次成立在 **2×softCap**，
    //         不是 softCap（检查点错位）。现在改成 `scanned === softCap` 就检查一次。
    //   C2 —— `bestScore >= 0.45` 对 bge-m3 几乎恒真（寒实测 40/40 查询的 bestScore 都 >= 0.688），
    //         于是早停永远触发、远期记忆被截断。所以**默认关闭早停**（召回优先）：
    //         扫到 hardCap 为止（默认 200 万条）；要换速度就显式开 earlyStop。
    const it = stmt.iterate(scopeId, effectiveModel, effectiveDim);
    try {
      for (const row of it) {
        scanned += 1;
        const score = cosine(queryVector, fromBlob(row.vector));
        if (score > bestScore) bestScore = score;
        if (score >= minScore) hits.push({ traceId: row.trace_id, score: Math.round(score * 10000) / 10000 });
        if (earlyStop && (scanned === softCap || (scanned > softCap && scanned % softCap === 0))) {
          if (hits.length >= minHits && bestScore >= strongScore) { stoppedEarly = true; break; }
        }
        if (scanned >= hardCap) { stoppedEarly = true; break; }
      }
    } finally {
      // 提前 break 后显式收尾，别把游标留在半开状态（寒 Q1 建议）
      try { if (typeof it.return === 'function') it.return(); } catch { /* ignore */ }
    }
    lastScan = { cap: softCap, max: hardCap, scanned, stoppedEarly, earlyStop, hits: hits.length, bestScore: Math.round(bestScore * 1000) / 1000, at: Date.now() };
    return hits.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(200, limit)));
  }

  // 2026-12-06 三方复核（砚 P0-1 / 寒 P0-2 / 允 P0-1 三人都点到同一处）：
  // 同步 search() 在 async embedder 下直接 return []，调用方看到的是「成功、0 条」，
  // 会往「记忆里没有」方向排查。现在把「跳过」记下来，让 retrieve / status 能看见。
  let lastSyncSkip = null;

  function search(query, options = {}) {
    if (embedder.kind === 'openai-embedding' || embedder.async === true) {
      lastSyncSkip = {
        reason: 'async-embedder-requires-searchAsync',
        at: Date.now(),
        text: String(query ?? '').slice(0, 120),
      };
      return [];
    }
    lastSyncSkip = null;
    const text = String(query ?? '').trim();
    if (!text) return [];
    return searchWithVector(embedder.embed(text), options);
  }

  async function searchAsync(query, options = {}) {
    const text = String(query ?? '').trim();
    if (!text) return [];
    const queryVector = await embedder.embed(text);
    if (!queryVector) return [];
    if (externalAnn) {
      try {
        const approximate = await externalAnn.search(Array.from(queryVector), Math.max(20, (Number(options.limit) || 20) * 3));
        const stateClause = options.includeArchived ? "t.state IN ('active','archived')" : "t.state = 'active'";
        const one = db.prepare(`
          SELECT e.trace_id, e.vector FROM embeddings e JOIN traces t ON t.id = e.trace_id
          WHERE e.trace_id = ? AND t.scope_id = ? AND ${stateClause} AND e.model = ? AND e.dim = ?
        `);
        const hits = [];
        for (const candidate of approximate) {
          const row = one.get(candidate.id, options.scopeId ?? 'global', effectiveModel, effectiveDim);
          if (!row) continue;
          hits.push({ traceId: candidate.id, score: Math.round(Number(candidate.score) * 10000) / 10000 });
        }
        if (hits.length >= Math.min(Number(options.limit) || 20, 5)) return hits;
      } catch {
        /* fall through to exact scan */
      }
    }
    return searchWithVector(queryVector, options);
  }

  function rebuild({ scopeId = 'global', limit = 5000 } = {}) {
    if (ann) { ann.rebuild([]); annBuilt = true; }
    const traces = db.prepare(`
      SELECT id, title, content, summary FROM traces
      WHERE scope_id = ? AND state = 'active' ORDER BY recorded_at DESC LIMIT ?
    `).all(scopeId, Math.max(1, Math.min(50000, limit)));
    for (const trace of traces) upsert(trace.id, `${trace.title ?? ''} ${trace.content ?? ''} ${trace.summary ?? ''}`);
    return { rebuilt: traces.length, ...status() };
  }

  async function rebuildAsync({ scopeId = 'global', limit = 5000 } = {}) {
    if (ann) { ann.rebuild([]); annBuilt = true; }
    const traces = db.prepare(`
      SELECT id, title, content, summary FROM traces
      WHERE scope_id = ? AND state = 'active' ORDER BY recorded_at DESC LIMIT ?
    `).all(scopeId, Math.max(1, Math.min(50000, limit)));
    let rebuilt = 0;
    for (const trace of traces) {
      try {
        await upsertAsync(trace.id, `${trace.title ?? ''} ${trace.content ?? ''} ${trace.summary ?? ''}`);
        rebuilt += 1;
      } catch {
        /* keep going; fail-open per row */
      }
    }
    return { rebuilt, ...status() };
  }

  return {
    upsert,
    upsertAsync,
    remove,
    search,
    searchAsync,
    status,
    rebuild,
    rebuildAsync,
    backfillMissing,
    drainQueue,
    model: effectiveModel,
    dim: effectiveDim,
  };
}
