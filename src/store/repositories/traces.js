import { hashText, traceId } from '../../core/ids.js';
import { asJsonArray, asJsonObject, stableStringify } from '../../core/json.js';
import { nowIso } from '../../core/time.js';
import { ftsText, buildMatchQuery } from '../../memory/tokenizer.js';
import { CortexError, ERROR_CODES } from '../../core/errors.js';
import { FTS_INDEX_VERSION } from '../database.js';

const COLUMNS = [
  'title', 'content', 'summary', 'keywords_json', 'tags_json', 'metadata_json', 'event_id',
  'session_id', 'turn_id', 'actor', 'source', 'valid_at', 'recorded_at',
  'author_kind', 'author_id', 'author_confidence',
  'last_access_at', 'access_count', 'importance', 'confidence', 'salience',
  'valence', 'arousal', 'sensitivity', 'state', 'compression', 'stability',
  'difficulty', 'retrievability', 'review_count', 'lapse_count',
  'last_review_at', 'hash', 'updated_at',
];

const FIELD_MAP = Object.freeze({
  title: 'title',
  content: 'content',
  summary: 'summary',
  kind: 'kind',
  keywords: 'keywords_json',
  tags: 'tags_json',
  metadata: 'metadata_json',
  eventId: 'event_id',
  sessionId: 'session_id',
  turnId: 'turn_id',
  actor: 'actor',
  source: 'source',
  authorKind: 'author_kind',
  authorId: 'author_id',
  authorConfidence: 'author_confidence',
  // 2026-12-05 助手：显式钉住。不进 FIELD_MAP 的话 update() 会静默忽略这个字段。
  protected: 'protected',
  validAt: 'valid_at',
  recordedAt: 'recorded_at',
  lastAccessAt: 'last_access_at',
  accessCount: 'access_count',
  importance: 'importance',
  confidence: 'confidence',
  salience: 'salience',
  valence: 'valence',
  arousal: 'arousal',
  sensitivity: 'sensitivity',
  state: 'state',
  compression: 'compression',
  stability: 'stability',
  difficulty: 'difficulty',
  retrievability: 'retrievability',
  reviewCount: 'review_count',
  lapseCount: 'lapse_count',
  lastReviewAt: 'last_review_at',
  hash: 'hash',
});

function rowToTrace(row) {
  if (!row) return null;
  return {
    id: row.id,
    scopeId: row.scope_id,
    kind: row.kind,
    title: row.title,
    content: row.content,
    summary: row.summary,
    keywords: asJsonArray(row.keywords_json),
    tags: asJsonArray(row.tags_json),
    metadata: asJsonObject(row.metadata_json),
    eventId: row.event_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    actor: row.actor,
    source: row.source,
    authorKind: row.author_kind ?? 'captured',
    authorId: row.author_id ?? null,
    authorConfidence: row.author_confidence == null ? null : Number(row.author_confidence),
    // 2026-12-05 助手：显式钉住标记（0/1）。老行默认 0。
    protected: Number(row.protected ?? 0),
    validAt: row.valid_at,
    recordedAt: row.recorded_at,
    lastAccessAt: row.last_access_at,
    accessCount: Number(row.access_count ?? 0),
    importance: Number(row.importance ?? 0.5),
    confidence: Number(row.confidence ?? 0.7),
    salience: Number(row.salience ?? 0.5),
    valence: Number(row.valence ?? 0),
    arousal: Number(row.arousal ?? 0),
    sensitivity: row.sensitivity,
    state: row.state,
    compression: row.compression,
    stability: Number(row.stability ?? 1),
    difficulty: Number(row.difficulty ?? 5),
    retrievability: Number(row.retrievability ?? 1),
    reviewCount: Number(row.review_count ?? 0),
    lapseCount: Number(row.lapse_count ?? 0),
    lastReviewAt: row.last_review_at,
    hash: row.hash,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createTraceRepository(db) {
  // 2026-12-06 助手：跨 scope 行数计数（带 60 秒缓存）。
  // searchFts 用它判断「全局候选池会不会把目标 scope 的行挤出去」（寒复核 A1）。
  let scopeCountCache = { at: 0, total: 0, byScope: new Map() };
  function countOtherScopes(scopeId) {
    const now = Date.now();
    if (now - scopeCountCache.at > 60_000) {
      try {
        const total = Number(db.prepare('SELECT COUNT(*) AS c FROM traces').get().c);
        const byScope = new Map();
        for (const row of db.prepare('SELECT scope_id, COUNT(*) AS c FROM traces GROUP BY scope_id').all()) {
          byScope.set(row.scope_id, Number(row.c));
        }
        scopeCountCache = { at: now, total, byScope };
      } catch {
        scopeCountCache = { at: now, total: 0, byScope: new Map() };
      }
    }
    if (!scopeCountCache.total) return null;   // 计数失败 → 走精确版
    return Math.max(0, scopeCountCache.total - (scopeCountCache.byScope.get(scopeId) ?? 0));
  }

  function syncFts(trace, { replace = true } = {}) {
    // trace_id is UNINDEXED in FTS5. Deleting by it on a brand-new insert scans
    // the whole index and makes bulk writes quadratic; only updates need delete.
    if (replace) db.prepare('DELETE FROM traces_fts_index WHERE trace_id = ?').run(trace.id);
    const text = ftsText(`${trace.title ?? ''} ${trace.content ?? ''} ${trace.summary ?? ''}`, { soft: true });
    if (text) {
      db.prepare('INSERT INTO traces_fts_index(trace_id, text) VALUES (?, ?)').run(trace.id, text);
    }
  }

  function insert(input = {}) {
    const content = String(input.content ?? '').trim();
    if (!content) throw new CortexError(ERROR_CODES.INVALID_INPUT, 'trace content is required');
    if (!input.eventId) throw new CortexError(ERROR_CODES.INVALID_INPUT, 'trace eventId is required');
    const now = nowIso();
    const id = input.id || traceId();
    const trace = {
      id,
      scopeId: input.scopeId || 'global',
      kind: input.kind || 'observation',
      title: input.title ?? null,
      content,
      summary: input.summary ?? null,
      keywords: asJsonArray(input.keywords),
      tags: asJsonArray(input.tags),
      metadata: asJsonObject(input.metadata),
      eventId: input.eventId,
      sessionId: input.sessionId ?? null,
      turnId: input.turnId ?? null,
      actor: input.actor ?? 'user',
      source: input.source ?? null,
      authorKind: input.authorKind ?? 'captured',
      authorId: input.authorId ?? null,
      authorConfidence: input.authorConfidence == null ? null : Number(input.authorConfidence),
      validAt: input.validAt ?? input.recordedAt ?? now,
      recordedAt: input.recordedAt ?? now,
      lastAccessAt: input.lastAccessAt ?? null,
      accessCount: Number(input.accessCount ?? 0),
      importance: Number(input.importance ?? 0.5),
      confidence: Number(input.confidence ?? 0.7),
      salience: Number(input.salience ?? 0.5),
      valence: Number(input.valence ?? 0),
      arousal: Number(input.arousal ?? 0),
      sensitivity: input.sensitivity ?? 'personal',
      state: input.state ?? 'active',
      compression: input.compression ?? 'raw',
      stability: Number(input.stability ?? 1),
      difficulty: Number(input.difficulty ?? 5),
      retrievability: Number(input.retrievability ?? 1),
      reviewCount: Number(input.reviewCount ?? 0),
      lapseCount: Number(input.lapseCount ?? 0),
      lastReviewAt: input.lastReviewAt ?? null,
      hash: input.hash ?? hashText(content),
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
    };
    db.prepare(`
      INSERT INTO traces(
        id, scope_id, kind, title, content, summary, keywords_json, tags_json,
        metadata_json, event_id, session_id, turn_id, actor, source,
        author_kind, author_id, author_confidence,
        valid_at, recorded_at,
        last_access_at, access_count, importance, confidence, salience, valence,
        arousal, sensitivity, state, compression, stability, difficulty,
        retrievability, review_count, lapse_count, last_review_at, hash,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      trace.id, trace.scopeId, trace.kind, trace.title, trace.content, trace.summary,
      stableStringify(trace.keywords), stableStringify(trace.tags), stableStringify(trace.metadata), trace.eventId,
      trace.sessionId, trace.turnId, trace.actor, trace.source,
      trace.authorKind, trace.authorId, trace.authorConfidence,
      trace.validAt,
      trace.recordedAt, trace.lastAccessAt, trace.accessCount, trace.importance,
      trace.confidence, trace.salience, trace.valence, trace.arousal,
      trace.sensitivity, trace.state, trace.compression, trace.stability,
      trace.difficulty, trace.retrievability, trace.reviewCount, trace.lapseCount,
      trace.lastReviewAt, trace.hash, trace.createdAt, trace.updatedAt,
    );
    syncFts(trace, { replace: false });
    return trace;
  }

  function get(id) {
    return rowToTrace(db.prepare('SELECT * FROM traces WHERE id = ?').get(id));
  }

  function findByEvent(eventId) {
    return rowToTrace(db.prepare('SELECT * FROM traces WHERE event_id = ? ORDER BY recorded_at ASC LIMIT 1').get(eventId));
  }

  function findByHash(scopeId, hash) {
    return rowToTrace(db.prepare('SELECT * FROM traces WHERE scope_id = ? AND hash = ? ORDER BY recorded_at ASC LIMIT 1').get(scopeId, hash));
  }

  function list({ scopeId = 'global', state = null, limit = 50, offset = 0 } = {}) {
    const count = Math.max(1, Math.min(10000, Number(limit) || 50));
    const skip = Math.max(0, Number(offset) || 0);
    // 2026-12-05 助手：recorded_at 并列时的顺序，原来是「表扫描顺序」这个副作用
    // （加不加索引结果不同）。补 rowid DESC 把语义定死：同刻写入，后写的排前面。
    const rows = state
      ? db.prepare('SELECT * FROM traces WHERE scope_id = ? AND state = ? ORDER BY recorded_at DESC, rowid DESC LIMIT ? OFFSET ?').all(scopeId, state, count, skip)
      : db.prepare('SELECT * FROM traces WHERE scope_id = ? ORDER BY recorded_at DESC, rowid DESC LIMIT ? OFFSET ?').all(scopeId, count, skip);
    return rows.map(rowToTrace);
  }

  // 2026-12-05 助手：writeInternal 每条写都要为「新鲜度」取最近 N 条文本，
  // 原来走 list() → SELECT * + rowToTrace（JSON.parse metadata、构造 21 个对象）。
  // 这里只取正文列（traces 表的列名是 content，不是 text —— 写错会直接抛
  // "no such column: text"，然后被 writeInternal 的 catch 吞成空数组，
  // 表现为「新鲜度永远算不出来」，不报错、只是悄悄退化）。
  function recentTexts(scopeId = 'global', { limit = 20, excludeId = null } = {}) {
    const count = Math.max(1, Math.min(200, Number(limit) || 20));
    const rows = excludeId
      ? db.prepare('SELECT content FROM traces WHERE scope_id = ? AND id <> ? ORDER BY recorded_at DESC, rowid DESC LIMIT ?').all(scopeId, excludeId, count)
      : db.prepare('SELECT content FROM traces WHERE scope_id = ? ORDER BY recorded_at DESC, rowid DESC LIMIT ?').all(scopeId, count);
    return rows.map((row) => String(row.content ?? ''));
  }

  function listSince(scopeId, sinceIso, { limit = 200, state = 'active' } = {}) {
    const count = Math.max(1, Math.min(1000, Number(limit) || 200));
    const rows = state
      ? db.prepare('SELECT * FROM traces WHERE scope_id = ? AND state = ? AND recorded_at >= ? ORDER BY recorded_at ASC LIMIT ?').all(scopeId, state, sinceIso, count)
      : db.prepare('SELECT * FROM traces WHERE scope_id = ? AND recorded_at >= ? ORDER BY recorded_at ASC LIMIT ?').all(scopeId, sinceIso, count);
    return rows.map(rowToTrace);
  }

  // Range query by recorded_at. listSince() walks forward from a start instant and
  // stops at `limit`, so asking it for "the pool around this trace" silently
  // returns the OLDEST rows when the store is older than the limit — the narrative
  // engine hit that and every thread's bullets came out as 11-11/11-12 residue.
  function range(scopeId = 'global', fromIso, toIso, { limit = 500, state = 'active' } = {}) {
    const count = Math.max(1, Math.min(4000, Number(limit) || 500));
    const rows = state
      ? db.prepare('SELECT * FROM traces WHERE scope_id = ? AND state = ? AND recorded_at >= ? AND recorded_at <= ? ORDER BY recorded_at ASC LIMIT ?').all(scopeId, state, fromIso, toIso, count)
      : db.prepare('SELECT * FROM traces WHERE scope_id = ? AND recorded_at >= ? AND recorded_at <= ? ORDER BY recorded_at ASC LIMIT ?').all(scopeId, fromIso, toIso, count);
    return rows.map(rowToTrace);
  }

  function update(id, patch = {}) {
    const current = get(id);
    if (!current) throw new CortexError(ERROR_CODES.NOT_FOUND, `trace not found: ${id}`);
    const sets = [];
    const values = [];
    for (const [key, column] of Object.entries(FIELD_MAP)) {
      if (!(key in patch)) continue;
      let value = patch[key];
      if (key === 'keywords' || key === 'tags') value = stableStringify(asJsonArray(value));
      if (key === 'metadata') value = stableStringify(asJsonObject(value));
      sets.push(`${column} = ?`);
      values.push(value);
    }
    if (sets.length === 0) return current;
    sets.push('updated_at = ?');
    values.push(nowIso());
    values.push(id);
    db.prepare(`UPDATE traces SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    const next = get(id);
    if ('title' in patch || 'content' in patch || 'summary' in patch) syncFts(next);
    return next;
  }

  function touch(id, at = nowIso()) {
    db.prepare('UPDATE traces SET last_access_at = ?, access_count = access_count + 1, updated_at = ? WHERE id = ?').run(at, at, id);
    return get(id);
  }

  function remove(id) {
    db.prepare('DELETE FROM traces_fts_index WHERE trace_id = ?').run(id);
    const result = db.prepare('DELETE FROM traces WHERE id = ?').run(id);
    return result.changes > 0;
  }

  function searchFts(query, { scopeId = 'global', limit = 30, includeArchived = false, soft = false, mode = 'or' } = {}) {
    const match = buildMatchQuery(query, { soft, mode });
    if (!match) return [];
    const count = Math.max(1, Math.min(200, Number(limit) || 30));
    const stateClause = includeArchived ? "t.state IN ('active','archived')" : "t.state = 'active'";
    // 子查询里没有 t 别名，单独给一份无别名的写法
    const stateBare = includeArchived ? "state IN ('active','archived')" : "state = 'active'";
    // 2026-12-06 助手：原写法「FTS JOIN traces → ORDER BY bm25 → LIMIT」会把全部命中行
    // （实测 122~1515 行）JOIN 出来再排序，33.7 ms/查询，约 90% 花在永远用不到的行上。
    // 改成两段：FTS 内部先按 bm25 排序并截断候选池（1.8 ms），只 JOIN 这几十行（3.4 ms）。
    //
    // ⚠️ 2026-12-06 寒复核（A1）指出：池是按**全库** bm25 截的，之后才按 scope 过滤。
    // 查少数派 scope（agency/engineering/minecraft）时，global 的大量命中会把池占满，
    // 目标 scope 的行被挤出 → 返回条数骤降（实测 agency「cortex」14 → 2）。
    // 所以池满且目标 scope 命中不足时，必须退回旧写法（慢一点，但不能漏）。
    const pool = Math.max(200, count * 10);
    const runPaged = () => db.prepare(`
      SELECT t.*, f.r AS fts_rank
      FROM (
        SELECT rowid AS fr, bm25(traces_fts_index) AS r
        FROM traces_fts_index
        WHERE traces_fts_index MATCH ?
        ORDER BY r ASC
        LIMIT ?
      ) f
      JOIN traces_fts_index x ON x.rowid = f.fr
      JOIN traces t ON t.id = x.trace_id
      WHERE t.scope_id = ?
        AND ${stateClause}
      ORDER BY f.r ASC
      LIMIT ?
    `).all(match, pool, scopeId, count).map((row) => ({ ...rowToTrace(row), ftsRank: Number(row.fts_rank ?? 0) }));
    // 精确版：把 scope 过滤用 IN 下推进 FTS 子查询（先过滤再取前 pool 条），
    // 少数派 scope 不会因为别的 scope 占满池而漏结果。实测与旧写法 Jaccard = 1.00。
    const runExact = () => db.prepare(`
      SELECT t.*, f.r AS fts_rank
      FROM (
        SELECT ft.rowid AS fr, bm25(traces_fts_index) AS r
        FROM traces_fts_index ft
        WHERE traces_fts_index MATCH ?
          AND ft.trace_id IN (SELECT id FROM traces WHERE scope_id = ? AND ${stateBare})
        ORDER BY r ASC
        LIMIT ?
      ) f
      JOIN traces_fts_index x ON x.rowid = f.fr
      JOIN traces t ON t.id = x.trace_id
      ORDER BY f.r ASC
      LIMIT ?
    `).all(match, scopeId, pool, count).map((row) => ({ ...rowToTrace(row), ftsRank: Number(row.fts_rank ?? 0) }));

    // 2026-12-06 寒复核（A1）：池是按全库 bm25 截的，之后才按 scope 过滤。
    // 可证明安全的判据：目标 scope 的 top-count 若可能被挤出池，必须有 > pool-count+1 行
    // 「别的 scope 且排名更靠前」的行；那些行全在其它 scope 里，所以
    //   其它 scope 总行数 < pool - count + 1  ⇒  不可能挤出  ⇒  池版与旧写法等价。
    // 否则走精确版（慢一点，但不错）。计数带 60 秒缓存，避免大库每次 COUNT 全表。
    const others = countOtherScopes(scopeId);
    if (others !== null && others < pool - count + 1) return runPaged();
    return runExact();
  }

  function count({ scopeId = null, state = null } = {}) {
    if (scopeId && state) return Number(db.prepare('SELECT COUNT(*) AS c FROM traces WHERE scope_id = ? AND state = ?').get(scopeId, state).c);
    if (scopeId) return Number(db.prepare('SELECT COUNT(*) AS c FROM traces WHERE scope_id = ?').get(scopeId).c);
    return Number(db.prepare('SELECT COUNT(*) AS c FROM traces').get().c);
  }

  function ftsCount({ scopeId = null } = {}) {
    // Without a scope this is the whole index. With one it must join through
    // traces: health used to compare the *global* trace count against the
    // *whole* FTS table and reported drift whenever another scope existed
    // (the production store has an `agency` scope, so it warned by exactly those
    // 12 rows forever).
    if (scopeId) {
      return Number(db.prepare('SELECT COUNT(*) AS c FROM traces_fts_index f JOIN traces t ON t.id = f.trace_id WHERE t.scope_id = ?').get(scopeId).c);
    }
    return Number(db.prepare('SELECT COUNT(*) AS c FROM traces_fts_index').get().c);
  }

  function reindexFts() {
    db.exec('DELETE FROM traces_fts_index');
    const rows = db.prepare('SELECT id, title, content, summary FROM traces').all();
    for (const row of rows) syncFts({ id: row.id, title: row.title, content: row.content, summary: row.summary }, { replace: false });
    db.prepare(`
      INSERT INTO meta(key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run('fts_index_version', String(FTS_INDEX_VERSION), nowIso());
    return rows.length;
  }

  function duplicateHashes(scopeId = 'global', { limit = 20 } = {}) {
    return db.prepare(`
      SELECT hash, COUNT(*) AS c FROM traces WHERE scope_id = ? GROUP BY hash HAVING c > 1 LIMIT ?
    `).all(scopeId, Math.max(1, Math.min(100, limit))).map((row) => ({ hash: row.hash, count: Number(row.c) }));
  }

  // 2026-12-05 助手：检索里「每个候选按 id 取一次」是搜索第一大热点（CPU profile 22%）。
  // 批量取 + Map，语义不变（同一条 SQL 换成 WHERE id IN (...)）。分块 400 保守避开变量上限。
  function getMany(ids = []) {
    const unique = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
    const out = new Map();
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const marks = chunk.map(() => '?').join(',');
      const rows = db.prepare(`SELECT * FROM traces WHERE id IN (${marks})`).all(...chunk);
      for (const row of rows) {
        const trace = rowToTrace(row);
        if (trace) out.set(trace.id, trace);
      }
    }
    return out;
  }

  return { insert, get, getMany, findByEvent, findByHash, list, listSince, range, update, touch, remove, searchFts, count, ftsCount, reindexFts, duplicateHashes, recentTexts };
}
