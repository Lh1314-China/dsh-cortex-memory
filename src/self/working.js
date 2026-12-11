import { makeId } from '../core/ids.js';
import { clamp, nowIso } from '../core/time.js';
import { estimateTokens, truncate, jaccard } from '../memory/tokenizer.js';

const DEDUPE_THRESHOLD = 0.82;

function rowToWorking(row) {
  if (!row) return null;
  return {
    id: row.id,
    scopeId: row.scope_id,
    kind: row.kind,
    lane: row.lane ?? 'auto',
    text: row.text,
    priority: Number(row.priority),
    pinned: Number(row.pinned) === 1,
    sourceTraceId: row.source_trace_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

/**
 * 2026-12-04：按 kind 推断工作记忆的分道。
 * self = 身份/情感/关系；work = 工程待办/技术任务；life = 生活日常。
 * 老行（lane='auto'）读取时走这里；写入时显式 lane 优先。
 */
export function deriveLane(kind, text = '') {
  const k = String(kind || '').toLowerCase();
  if (k === 'todo' || k === 'task' || k === 'todo_list' || k === 'backlog') return 'work';
  if (k === 'identity') return 'self';
  if (k === 'focus') {
    // focus 类历史上混用：只认强工程词，避免「把照片文件整理一下」「周末出行方案」被误判成 work。
    const t = String(text || '');
    if (/DSH|插件|代码仓库|备份|重启|验收|发布|commit|npm|node_modules|迁移脚本|SQLite|sqlite/.test(t)) return 'work';
    return 'life';
  }
  return 'life';
}

function resolveLane(lane, kind, text) {
  const clean = String(lane || '').toLowerCase();
  if (clean === 'self' || clean === 'work' || clean === 'life') return clean;
  return deriveLane(kind, text);
}

export function createWorkingStore(db) {
  /**
   * Working memory used to accumulate near-duplicates (the same todo written
   * twice by two sessions). Adding a near-duplicate now refreshes the existing
   * item instead of piling up another line.
   */
  function nearDuplicate(scopeId, value) {
    if (!value) return null;
    const rows = db.prepare('SELECT * FROM working_items WHERE scope_id = ?').all(scopeId);
    let best = null;
    let bestScore = 0;
    for (const row of rows) {
      const score = jaccard(value, row.text);
      if (score > bestScore) {
        bestScore = score;
        best = row;
      }
    }
    return bestScore >= DEDUPE_THRESHOLD ? rowToWorking(best) : null;
  }

  function add({ scopeId = 'global', kind = 'focus', lane = null, text, priority = 0.5, pinned = false, sourceTraceId = null, ttlMs = null, at = Date.now(), dedupe = true } = {}) {
    // 2026-12-11 B 组（淬审查 P1）：工作记忆是常驻提示词段，一条带换行的 text
    // 就能伪造出看起来像「新规则」的下一行。这里压平换行（不拒绝正常用法），
    // 超长做软截断并留下可见的「…」——截断本身也不能是静默的。
    const MAX_WORKING_CHARS = 1200;
    const flattened = String(text ?? '')
      .replace(/[\u0000-\u001f\u007f]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const value = flattened.length > MAX_WORKING_CHARS
      ? `${flattened.slice(0, MAX_WORKING_CHARS - 1)}…`
      : flattened;
    if (!value) throw new Error('working item text is required');
    const laneName = resolveLane(lane, kind, value);
    const now = nowIso(at);
    if (dedupe !== false) {
      const existing = nearDuplicate(scopeId, value);
      if (existing) {
        const keepText = value.length >= existing.text.length ? value : existing.text;
        // 2026-12-04：只有显式传了 lane 才覆盖——去重合并不该把 self 条目并成 life/work。
        db.prepare(`UPDATE working_items SET priority = ?, pinned = ?, text = ?,
          lane = CASE WHEN ? = 1 THEN ? ELSE lane END, updated_at = ? WHERE id = ?`)
          .run(
            Math.max(clamp(priority, 0, 1), existing.priority),
            pinned || existing.pinned ? 1 : 0,
            keepText,
            lane ? 1 : 0,
            laneName,
            now,
            existing.id,
          );
        return get(existing.id);
      }
    }
    const id = makeId('wrk');
    const expiresAt = ttlMs ? new Date(at + Math.max(0, Number(ttlMs))).toISOString() : null;
    db.prepare(`
      INSERT INTO working_items(id, scope_id, kind, text, priority, pinned, lane, source_trace_id, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, scopeId, kind, value, clamp(priority, 0, 1), pinned ? 1 : 0, laneName, sourceTraceId, now, now, expiresAt);
    return get(id);
  }

  function get(id) {
    return rowToWorking(db.prepare('SELECT * FROM working_items WHERE id = ?').get(id));
  }

  function list({ scopeId = 'global', includeExpired = false, limit = 50, lane = null, at = Date.now() } = {}) {
    const count = Math.max(1, Math.min(200, Number(limit) || 50));
    const now = nowIso(at);
    const laneFilter = lane ? ' AND lane = ?' : '';
    const laneArgs = lane ? [String(lane)] : [];
    const rows = includeExpired
      ? db.prepare(`SELECT * FROM working_items WHERE scope_id = ?${laneFilter} ORDER BY pinned DESC, priority DESC, updated_at DESC LIMIT ?`).all(scopeId, ...laneArgs, count)
      : db.prepare(`SELECT * FROM working_items WHERE scope_id = ? AND (expires_at IS NULL OR expires_at > ?)${laneFilter} ORDER BY pinned DESC, priority DESC, updated_at DESC LIMIT ?`).all(scopeId, now, ...laneArgs, count);
    return rows.map(rowToWorking);
  }

  function update(id, patch = {}) {
    const current = get(id);
    if (!current) return null;
    // 2026-12-04：允许显式改道（work/self/life），否则保持原 lane。
    const lane = patch.lane
      ? resolveLane(patch.lane, current.kind, patch.text ?? current.text)
      : current.lane;
    db.prepare('UPDATE working_items SET priority = ?, pinned = ?, text = ?, lane = ?, updated_at = ? WHERE id = ?')
      .run(
        patch.priority == null ? current.priority : clamp(patch.priority, 0, 1),
        patch.pinned == null ? (current.pinned ? 1 : 0) : (patch.pinned ? 1 : 0),
        patch.text == null ? current.text : String(patch.text),
        lane,
        nowIso(),
        id,
      );
    return get(id);
  }

  function remove(id) {
    return db.prepare('DELETE FROM working_items WHERE id = ?').run(id).changes > 0;
  }

  function purgeExpired({ scopeId = 'global', at = Date.now() } = {}) {
    // 2026-12-10 audit fix D-6: pinned items must survive TTL purge.
    return db.prepare('DELETE FROM working_items WHERE scope_id = ? AND pinned = 0 AND expires_at IS NOT NULL AND expires_at <= ?').run(scopeId, nowIso(at)).changes;
  }

  return { add, get, list, update, remove, purgeExpired };
}

function rowToGoal(row) {
  if (!row) return null;
  return {
    id: row.id,
    scopeId: row.scope_id,
    title: row.title,
    description: row.description,
    status: row.status,
    priority: Number(row.priority),
    progress: Number(row.progress),
    parentId: row.parent_id,
    dueAt: row.due_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createGoalStore(db) {
  function add({ scopeId = 'global', title, description = null, priority = 0.5, parentId = null, dueAt = null } = {}) {
    const clean = String(title ?? '').trim();
    if (!clean) throw new Error('goal title is required');
    const id = makeId('gol');
    const now = nowIso();
    db.prepare(`
      INSERT INTO goals(id, scope_id, title, description, status, priority, progress, parent_id, due_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, 0, ?, ?, ?, ?)
    `).run(id, scopeId, clean, description, clamp(priority, 0, 1), parentId, dueAt, now, now);
    return get(id);
  }

  function get(id) {
    return rowToGoal(db.prepare('SELECT * FROM goals WHERE id = ?').get(id));
  }

  function list({ scopeId = 'global', status = null, limit = 50 } = {}) {
    const count = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = status
      ? db.prepare('SELECT * FROM goals WHERE scope_id = ? AND status = ? ORDER BY priority DESC, updated_at DESC LIMIT ?').all(scopeId, status, count)
      : db.prepare('SELECT * FROM goals WHERE scope_id = ? ORDER BY priority DESC, updated_at DESC LIMIT ?').all(scopeId, count);
    return rows.map(rowToGoal);
  }

  function update(id, patch = {}) {
    const current = get(id);
    if (!current) return null;
    const status = patch.status ?? current.status;
    const progress = patch.progress == null ? current.progress : clamp(patch.progress, 0, 1);
    db.prepare('UPDATE goals SET title = ?, description = ?, status = ?, priority = ?, progress = ?, due_at = ?, updated_at = ? WHERE id = ?')
      .run(
        patch.title ?? current.title,
        patch.description ?? current.description,
        status,
        patch.priority == null ? current.priority : clamp(patch.priority, 0, 1),
        status === 'completed' ? 1 : progress,
        patch.dueAt ?? current.dueAt,
        nowIso(),
        id,
      );
    return get(id);
  }

  function complete(id) {
    return update(id, { status: 'completed', progress: 1 });
  }

  return { add, get, list, update, complete };
}

export function renderWorkingMemory(items, { budgetTokens = 500 } = {}) {
  const lines = [];
  let used = 0;
  for (const item of items) {
    const prefix = item.pinned ? '📌 ' : '- ';
    const line = `${prefix}${item.kind}: ${truncate(item.text, 220)}`;
    const cost = estimateTokens(line);
    if (used + cost > budgetTokens) break;
    lines.push(line);
    used += cost;
  }
  return { text: lines.join('\n'), used, count: lines.length };
}
