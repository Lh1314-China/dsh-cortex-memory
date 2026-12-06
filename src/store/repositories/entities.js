import { entityId, hashText } from '../../core/ids.js';
import { asJsonArray, stableStringify } from '../../core/json.js';
import { nowIso } from '../../core/time.js';
import { CortexError, ERROR_CODES } from '../../core/errors.js';

export function canonicalName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function rowToEntity(row) {
  if (!row) return null;
  return {
    id: row.id,
    scopeId: row.scope_id,
    type: row.type,
    name: row.name,
    canonical: row.canonical,
    aliases: asJsonArray(row.aliases_json),
    summary: row.summary,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createEntityRepository(db) {
  function get(id) {
    return rowToEntity(db.prepare('SELECT * FROM entities WHERE id = ?').get(id));
  }

  function findByName(scopeId, name) {
    const canonical = canonicalName(name);
    return rowToEntity(db.prepare('SELECT * FROM entities WHERE scope_id = ? AND canonical = ?').get(scopeId, canonical));
  }

  function upsert({ scopeId = 'global', type = 'concept', name, aliases = [], summary = null } = {}) {
    const clean = String(name ?? '').trim();
    if (!clean) throw new CortexError(ERROR_CODES.INVALID_INPUT, 'entity name is required');
    const canonical = canonicalName(clean);
    const existing = findByName(scopeId, clean);
    const now = nowIso();
    if (existing) {
      const mergedAliases = [...new Set([...(existing.aliases ?? []), ...asJsonArray(aliases)])].slice(0, 32);
      const nextSummary = summary ?? existing.summary;
      db.prepare('UPDATE entities SET aliases_json = ?, summary = ?, updated_at = ? WHERE id = ?')
        .run(stableStringify(mergedAliases), nextSummary, now, existing.id);
      return { ...existing, aliases: mergedAliases, summary: nextSummary, updatedAt: now, action: 'merged' };
    }
    const id = entityId();
    db.prepare(`
      INSERT INTO entities(id, scope_id, type, name, canonical, aliases_json, summary, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, scopeId, type, clean, canonical, stableStringify(asJsonArray(aliases)), summary, now, now);
    return { id, scopeId, type, name: clean, canonical, aliases: asJsonArray(aliases), summary, createdAt: now, updatedAt: now, action: 'created' };
  }

  function list({ scopeId = 'global', limit = 100, offset = 0 } = {}) {
    const count = Math.max(1, Math.min(10000, Number(limit) || 100));
    const skip = Math.max(0, Number(offset) || 0);
    return db.prepare('SELECT * FROM entities WHERE scope_id = ? ORDER BY name ASC LIMIT ? OFFSET ?')
      .all(scopeId, count, skip).map(rowToEntity);
  }

  // 2026-12-05 夜：graph.search 每轮要拿 500 个实体算种子权重，但只用到 name/aliases。
  // 原来为这 500 行都跑 rowToEntity（含 aliases 的 JSON 解析），profile 里占搜索 12%。
  function briefList({ scopeId = 'global', limit = 500 } = {}) {
    const count = Math.max(1, Math.min(10000, Number(limit) || 500));
    return db.prepare('SELECT id, name, aliases_json FROM entities WHERE scope_id = ? ORDER BY name ASC LIMIT ?')
      .all(scopeId, count)
      .map((row) => ({ id: row.id, name: row.name, aliases: asJsonArray(row.aliases_json) }));
  }

  // 排序后只有前几十个实体需要完整行 —— 一次 IN 查询取回，别为 500 条都构造对象。
  function getMany(ids = []) {
    const unique = [...new Set((Array.isArray(ids) ? ids : []).filter(Boolean))];
    const out = new Map();
    for (let i = 0; i < unique.length; i += 400) {
      const chunk = unique.slice(i, i + 400);
      const marks = chunk.map(() => '?').join(',');
      const rows = db.prepare(`SELECT * FROM entities WHERE id IN (${marks})`).all(...chunk);
      for (const row of rows) {
        const entity = rowToEntity(row);
        if (entity) out.set(entity.id, entity);
      }
    }
    return out;
  }

  function search(scopeId, query, { limit = 20 } = {}) {
    const value = `%${String(query ?? '').trim().toLowerCase()}%`;
    if (value === '%%') return [];
    const count = Math.max(1, Math.min(100, Number(limit) || 20));
    return db.prepare('SELECT * FROM entities WHERE scope_id = ? AND (canonical LIKE ? OR name LIKE ?) ORDER BY name ASC LIMIT ?')
      .all(scopeId, value, value, count).map(rowToEntity);
  }

  return { get, getMany, findByName, upsert, list, briefList, search };
}
