import { existsSync, readFileSync } from 'node:fs';

/**
 * 外部硬证据收集（2026-11-26 助手自建）。
 *
 * 「反思不能自评要不要反思」这条规矩要落到代码里：只有外部证据能让一次
 * 自我反思合法地写下来。本模块只读，不写任何东西。
 *
 * 四类证据（与路线图一致）：
 *   1. 被纠正  —— feedback 里 signal ∈ {incorrect, corrected}，或 trace 被标 metadata.correction
 *   2. 任务失败 —— jobs 中 status = 'failed' 且 updated_at 在窗口内
 *   3. 明确反对 —— 我记录过的 commitment 被判定 deviated（声称 vs 实际不符，有证据）
 *   4. 外部管线 —— external-evidence.jsonl（driver 失败、宿主崩溃等，由 subbrain/evidence 管线写入）
 */
export function collectEvidence(db, {
  scopeId = null,
  sinceIso,
  untilIso = null,
  limit = 20,
  externalFile = null,
} = {}) {
  const from = sinceIso ?? new Date(Date.now() - 86_400_000).toISOString();
  const to = untilIso ?? new Date(Date.now() + 60_000).toISOString();
  const items = [];
  const scope = scopeId ? 'AND scope_id = ?' : '';
  const scopeParams = scopeId ? [scopeId] : [];

  const push = (kind, row, detail) => {
    if (items.length >= limit) return;
    items.push({ kind, id: row?.id ?? null, at: row?.at ?? row?.updated_at ?? null, detail });
  };

  try {
    for (const row of db.prepare(`
      SELECT id, trace_id, signal, at FROM feedback
      WHERE at >= ? AND at < ? AND signal IN ('incorrect', 'corrected') ${scope}
      ORDER BY at DESC LIMIT ?
    `).all(from, to, ...scopeParams, limit)) {
      push('correction', row, `feedback:${row.signal}`);
    }
  } catch { /* 老库可能没有 feedback 表 */ }

  try {
    for (const row of db.prepare(`
      SELECT id, trace_id, metadata_json, recorded_at AS at FROM traces
      WHERE recorded_at >= ? AND recorded_at < ? ${scope}
        AND (metadata_json LIKE '%"correction":true%' OR metadata_json LIKE '%"corrected":true%')
      ORDER BY recorded_at DESC LIMIT ?
    `).all(from, to, ...scopeParams, limit)) {
      push('correction', row, 'trace:metadata.correction');
    }
  } catch { /* ignore */ }

  try {
    for (const row of db.prepare(`
      SELECT id, kind, status, updated_at, error FROM jobs
      WHERE status = 'failed' AND updated_at >= ? AND updated_at < ? ${scope}
      ORDER BY updated_at DESC LIMIT ?
    `).all(from, to, ...scopeParams, limit)) {
      push('failure', row, `job:${row.kind}${row.error ? ` · ${String(row.error).slice(0, 80)}` : ''}`);
    }
  } catch { /* ignore */ }

  try {
    for (const row of db.prepare(`
      SELECT id, kind, result_json, created_at FROM intentions
      WHERE status = 'deviated' AND created_at >= ? AND created_at < ? ${scope}
      ORDER BY created_at DESC LIMIT ?
    `).all(from, to, ...scopeParams, limit)) {
      let result = null;
      try { result = row.result_json ? JSON.parse(row.result_json) : null; } catch { result = null; }
      push('opposition', { id: row.id, at: row.result?.checkedAt ?? row.created_at }, `commitment:${result?.claim ?? '—'}`);
    }
  } catch { /* ignore */ }

  // ④ 外部证据文件（subbrain/evidence 管线写入的 JSONL）。
  // 每行 {id, at, kind, detail, source, scopeId?}；坏行跳过，文件缺失静默——
  // 外部管线不能拖垮记忆系统。
  if (externalFile && existsSync(externalFile)) {
    try {
      for (const line of readFileSync(externalFile, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const at = String(row?.at ?? '');
        if (!at || at < from || at >= to) continue;
        if (scopeId && row?.scopeId && row.scopeId !== scopeId) continue;
        push('failure', { id: row?.id ?? null, at }, `${row?.source ?? 'external'}:${String(row?.detail ?? row?.kind ?? '').slice(0, 90)}`);
      }
    } catch { /* 外部文件坏了不能拖垮证据收集 */ }
  }

  items.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')));
  return {
    since: from,
    until: to,
    scopeId: scopeId ?? 'all',
    count: items.length,
    kinds: [...new Set(items.map((item) => item.kind))],
    items: items.slice(0, limit),
  };
}
