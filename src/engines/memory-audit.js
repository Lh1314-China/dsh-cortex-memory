import { retrievability } from '../memory/dsr.js';

/**
 * 只读审计（2026-11-26 助手自建）。
 *
 * 目的：把「她好像忘了我说的某件事」从玄学变成一个可复查的数据现象。
 * 硬约束：本模块只 SELECT，不 INSERT / UPDATE / DELETE / 不碰 events 哈希链。
 * 所有条目都带 id，方便接下来用 cortex_get / cortex_forget 逐条处理。
 */

function daysAgoIso(now, days) {
  return new Date(now - days * 86_400_000).toISOString();
}

function safeAll(db, sql, params = []) {
  try {
    return db.prepare(sql).all(...params);
  } catch {
    return [];
  }
}

function safeGet(db, sql, params = []) {
  try {
    return db.prepare(sql).get(...params);
  } catch {
    return null;
  }
}

export function auditMemory(db, {
  scopeId = null,
  now = Date.now(),
  limit = 12,
  zombieDays = 30,
  maxImportance = 0.5,
  archiveRetrievability = 0.35,
  decay = -0.5,
} = {}) {
  const scopeFilter = scopeId ? 'AND scope_id = ?' : '';
  const scopeParam = scopeId ? [scopeId] : [];
  const nowIso = new Date(now).toISOString();
  const cutoff = daysAgoIso(now, zombieDays);
  const n = Math.max(1, Math.min(50, Number(limit) || 12));

  // 1. 过期事实：已经过了 valid_to，状态却还挂在 active。
  const expiredFacts = safeAll(db, `
    SELECT id, subject_id, predicate, object_id, object_literal, valid_to, confidence
    FROM facts
    WHERE status = 'active' AND valid_to IS NOT NULL AND valid_to < ? ${scopeFilter}
    ORDER BY valid_to ASC LIMIT ${n}
  `, [nowIso, ...scopeParam]);
  const expiredTotal = safeGet(db, `
    SELECT COUNT(*) AS n FROM facts
    WHERE status = 'active' AND valid_to IS NOT NULL AND valid_to < ? ${scopeFilter}
  `, [nowIso, ...scopeParam])?.n ?? 0;

  // 2. 矛盾：同一主语+谓语存在多条 active 事实。
  const contradictions = safeAll(db, `
    SELECT subject_id, predicate, COUNT(*) AS total
    FROM facts
    WHERE status = 'active' ${scopeFilter}
    GROUP BY subject_id, predicate
    HAVING COUNT(*) > 1
    ORDER BY total DESC LIMIT ${n}
  `, scopeParam);
  const contradictionTotal = safeGet(db, `
    SELECT COUNT(*) AS n FROM (
      SELECT subject_id, predicate FROM facts
      WHERE status = 'active' ${scopeFilter}
      GROUP BY subject_id, predicate HAVING COUNT(*) > 1
    )
  `, scopeParam)?.n ?? 0;

  // 3. 争议未决
  const disputed = safeAll(db, `
    SELECT id, subject_id, predicate, object_literal, created_at
    FROM facts WHERE status = 'disputed' ${scopeFilter}
    ORDER BY created_at DESC LIMIT ${n}
  `, scopeParam);
  const disputedTotal = safeGet(db, `
    SELECT COUNT(*) AS n FROM facts WHERE status = 'disputed' ${scopeFilter}
  `, scopeParam)?.n ?? 0;

  // 4. 僵尸：活跃、从没被召回、够老、重要度又低。这些不是「错」，是「占位」。
  const zombieRows = safeAll(db, `
    SELECT id, kind, title, importance, recorded_at, access_count
    FROM traces
    WHERE state = 'active'
      AND access_count = 0
      AND importance < ?
      AND recorded_at < ? ${scopeFilter}
    ORDER BY recorded_at ASC LIMIT ${n}
  `, [maxImportance, cutoff, ...scopeParam]);
  const zombieTotal = safeGet(db, `
    SELECT COUNT(*) AS n FROM traces
    WHERE state = 'active' AND access_count = 0 AND importance < ? AND recorded_at < ? ${scopeFilter}
  `, [maxImportance, cutoff, ...scopeParam])?.n ?? 0;

  // 5. 归档候选：按 DSR 算已经掉到阈值以下的活跃痕迹（只报，不归档）。
  const archiveCandidates = [];
  const archiveRows = safeAll(db, `
    SELECT id, kind, title, stability, importance, recorded_at, last_access_at
    FROM traces WHERE state = 'active' ${scopeFilter}
    ORDER BY recorded_at ASC LIMIT 400
  `, scopeParam);
  for (const row of archiveRows) {
    const anchor = row.last_access_at || row.recorded_at;
    const days = Math.max(0, (now - Date.parse(anchor)) / 86_400_000);
    const r = retrievability(row.stability, days, decay);
    if (r < archiveRetrievability) {
      archiveCandidates.push({
        id: row.id,
        title: row.title ?? '',
        kind: row.kind,
        retrievability: Math.round(r * 1000) / 1000,
        importance: row.importance,
        idleDays: Math.round(days),
      });
    }
  }
  archiveCandidates.sort((a, b) => a.retrievability - b.retrievability);

  // 6. 完整性：trace 指向了不存在的事件（应该恒为 0，不为 0 就是账本对不上）。
  const orphanTraces = safeGet(db, `
    SELECT COUNT(*) AS n FROM traces t
    WHERE NOT EXISTS (SELECT 1 FROM events e WHERE e.id = t.event_id) ${scopeFilter.replace('scope_id', 't.scope_id')}
  `, scopeParam)?.n ?? 0;

  const stabilityBuckets = safeAll(db, `
    SELECT CASE WHEN stability <= 1 THEN '=1 (未接线)' WHEN stability < 7 THEN '<7' WHEN stability < 30 THEN '<30' ELSE '>=30' END AS bucket,
           COUNT(*) AS total
    FROM traces WHERE 1 = 1 ${scopeFilter}
    GROUP BY bucket ORDER BY total DESC
  `, scopeParam);

  // 作者归属分布（2026-11-26 新增）。pending 只数不判，是否升 active 由宿主决定。
  const authorBuckets = safeAll(db, `
    SELECT COALESCE(author_kind, 'captured') AS author_kind_value, COUNT(*) AS total
    FROM traces WHERE 1 = 1 ${scopeFilter}
    GROUP BY author_kind_value ORDER BY total DESC
  `, scopeParam).map((row) => ({ kind: row.author_kind_value, total: row.total }));
  const pendingSelf = safeGet(db, `
    SELECT COUNT(*) AS n FROM traces
    WHERE 1 = 1 ${scopeFilter}
      AND author_kind = 'self'
      AND metadata_json LIKE '%"pending":true%'
  `, scopeParam)?.n ?? 0;

  return {
    at: nowIso,
    scopeId: scopeId ?? 'all',
    readOnly: true,
    expired: { total: expiredTotal, items: expiredFacts },
    contradiction: { total: contradictionTotal, items: contradictions },
    disputed: { total: disputedTotal, items: disputed },
    zombie: { total: zombieTotal, items: zombieRows },
    archiveCandidate: {
      total: archiveCandidates.length,
      scanned: archiveRows.length,
      threshold: archiveRetrievability,
      items: archiveCandidates.slice(0, n),
    },
    integrity: { orphanTraces },
    stability: stabilityBuckets,
    authorship: { buckets: authorBuckets, pendingSelf },
  };
}
