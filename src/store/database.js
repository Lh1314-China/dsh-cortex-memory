import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { nowIso } from '../core/time.js';
import { normalizeConfig, validateConfig } from '../core/config.js';
import { CortexError, ERROR_CODES } from '../core/errors.js';
import { ftsText } from '../memory/tokenizer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCHEMA_FILE = path.join(HERE, 'schema.sql');
export const SCHEMA_VERSION = 7;
export const FTS_INDEX_VERSION = 2;

function ensureTraceColumns(db) {
  const columns = db.prepare('PRAGMA table_info(traces)').all();
  if (!columns.some((column) => column.name === 'metadata_json')) {
    db.exec("ALTER TABLE traces ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{}'");
  }
  // 2026-11-26 助手自建：作者归属三列。只加不参与打分，老行默认 captured。
  if (!columns.some((column) => column.name === 'author_kind')) {
    db.exec("ALTER TABLE traces ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'captured'");
  }
  if (!columns.some((column) => column.name === 'author_id')) {
    db.exec('ALTER TABLE traces ADD COLUMN author_id TEXT');
  }
  if (!columns.some((column) => column.name === 'author_confidence')) {
    db.exec('ALTER TABLE traces ADD COLUMN author_confidence REAL');
  }
  // 2026-12-05 助手：显式「钉住」。
  // 在此之前保护只靠 importance 数值 —— 等于"重要 = 自动被保护"，没有
  // "这条我亲手钉住、谁都不许动"。加一列，老行默认 0（不改变现有语义）。
  if (!columns.some((column) => column.name === 'protected')) {
    db.exec('ALTER TABLE traces ADD COLUMN protected INTEGER NOT NULL DEFAULT 0');
  }
}

function ensureSummonColumns(db) {
  const cards = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'summon_cards'").get();
  if (!cards) return;
  const columns = db.prepare('PRAGMA table_info(summon_cards)').all();
  if (!columns.some((column) => column.name === 'manual_json')) {
    db.exec("ALTER TABLE summon_cards ADD COLUMN manual_json TEXT NOT NULL DEFAULT '{}'");
  }
}

function ensurePolicyColumns(db) {
  const columns = db.prepare('PRAGMA table_info(policies)').all();
  if (!columns.some((column) => column.name === 'canary_json')) {
    db.exec('ALTER TABLE policies ADD COLUMN canary_json TEXT');
  }
}

function ensureFactsColumns(db) {
  const columns = db.prepare('PRAGMA table_info(facts)').all();
  if (!columns.some((column) => column.name === 'superseded_at')) {
    db.exec('ALTER TABLE facts ADD COLUMN superseded_at TEXT');
  }
  // Existing invalidations did not have a dedicated transaction timestamp.
  // updated_at was written at invalidation time, so it is the best backfill.
  db.prepare("UPDATE facts SET superseded_at = updated_at WHERE invalidated_by IS NOT NULL AND superseded_at IS NULL").run();
}

/**
 * 2026-12-04：工作记忆分道。self（身份/情感/关系）/ work（工程待办）/ life（生活日常）。
 * 老行默认 'auto'，读取时按 kind 推断；写入时显式传 lane 优先。
 * 动机：工程待办占满工作记忆预算，把技能/关系/意图整段挤掉。
 */
function ensureWorkingColumns(db) {
  const columns = db.prepare('PRAGMA table_info(working_items)').all();
  if (!columns.some((column) => column.name === 'lane')) {
    db.exec("ALTER TABLE working_items ADD COLUMN lane TEXT NOT NULL DEFAULT 'auto'");
  }
  // 老行 lane='auto'：按 kind + 强工程词回填一次，让按道查询能拿到它们。
  // 推断规则与 src/self/working.js 的 deriveLane 保持一致（todo/task→work，identity→self）。
  db.prepare(`UPDATE working_items SET lane = CASE
    WHEN lower(kind) IN ('todo','task','todo_list','backlog') THEN 'work'
    WHEN lower(kind) = 'identity' THEN 'self'
    WHEN lower(kind) = 'focus' AND (
      text LIKE '%DSH%' OR text LIKE '%插件%' OR text LIKE '%备份%' OR text LIKE '%重启%'
      OR text LIKE '%验收%' OR text LIKE '%发布%' OR text LIKE '%commit%' OR text LIKE '%npm%'
      OR text LIKE '%node_modules%' OR text LIKE '%SQLite%' OR text LIKE '%sqlite%'
    ) THEN 'work'
    ELSE 'life' END
    WHERE lane = 'auto'`).run();
}

function ensureParent(file) {
  if (file === ':memory:') return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
}

function rebuildFtsIndex(db) {
  db.exec('DELETE FROM traces_fts_index');
  const insert = db.prepare('INSERT INTO traces_fts_index(trace_id, text) VALUES (?, ?)');
  const rows = db.prepare('SELECT id, title, content, summary FROM traces').all();
  for (const row of rows) {
    const text = ftsText(`${row.title ?? ''} ${row.content ?? ''} ${row.summary ?? ''}`, { soft: true });
    if (text) insert.run(row.id, text);
  }
}

function ensureFtsIndex(db) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('fts_index_version');
  if (Number(row?.value ?? 0) === FTS_INDEX_VERSION) return false;
  rebuildFtsIndex(db);
  db.prepare(`
    INSERT INTO meta(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run('fts_index_version', String(FTS_INDEX_VERSION), nowIso());
  return true;
}

function readSchema() {
  return fs.readFileSync(SCHEMA_FILE, 'utf8');
}

export function openDatabase(rawConfig = {}) {
  const config = validateConfig(normalizeConfig(rawConfig));
  ensureParent(config.dbFile);
  const db = new DatabaseSync(config.dbFile);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = NORMAL');
  return { db, config };
}

export function migrate(db, { version = SCHEMA_VERSION } = {}) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(readSchema());
    ensureTraceColumns(db);
    ensureFactsColumns(db);
    ensureSummonColumns(db);
    ensurePolicyColumns(db);
    ensureWorkingColumns(db);
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
    if (!row) {
      db.prepare('INSERT INTO meta(key, value, updated_at) VALUES (?, ?, ?)').run('schema_version', String(version), nowIso());
    } else if (Number(row.value) > version) {
      throw new CortexError(ERROR_CODES.UNSUPPORTED, `database schema ${row.value} is newer than code ${version}`);
    } else if (Number(row.value) < version) {
      db.prepare('UPDATE meta SET value = ?, updated_at = ? WHERE key = ?').run(String(version), nowIso(), 'schema_version');
    }
    const ftsRebuilt = ensureFtsIndex(db);
    db.exec('COMMIT');
    // 2026-12-06 助手：新建的 traces_scope_hash 索引如果没有统计信息，优化器根本不认它，
    // 仍会为「省排序」去扫 traces_scope_recorded 全库（4379 行时 p50 22.6ms，占写入路径 56%）。
    // 实测：ANALYZE 之后同一查询 22.56ms → 0.05ms。
    // 只在「从没统计过」或「这条索引还没有统计」时跑 —— 大库不会每次启动都全表分析。
    // 2026-12-06 助手 + 寒复核（E1）：只分析新索引，不做全库 ANALYZE
    // （百万级库全库分析会扫所有表与 FTS 影子表，可能堵启动数秒到数十秒）。
    // 失败也不再裸吞 —— 把错误带回 migrate() 的结果里，调用方可观测。
    try {
      const stat1 = db.prepare("SELECT name FROM sqlite_master WHERE name = 'sqlite_stat1'").get();
      let needAnalyze = !stat1;
      if (!needAnalyze) {
        const row = db.prepare("SELECT 1 AS x FROM sqlite_stat1 WHERE tbl = 'traces' AND idx = 'traces_scope_hash'").get();
        needAnalyze = !row;
      }
      if (needAnalyze) {
        db.exec('ANALYZE traces_scope_hash');
        return { version, applied: true, ftsRebuilt, analyzed: true };
      }
    } catch (error) {
      return { version, applied: true, ftsRebuilt, analyzed: false, analyzeError: error instanceof Error ? error.message : String(error) };
    }
    return { version, applied: true, ftsRebuilt };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore rollback failure */ }
    throw error;
  }
}

// 2026-12-05 助手：嵌套计数。transaction() 以前是盲 BEGIN，
// write() 包事务之后，批量写（writeMany 外层已有事务）会 "cannot start a transaction within a transaction"。
// 有了这个计数，内层复用外层事务，语义不变。
let transactionDepth = 0;

export function transaction(db, fn) {
  if (typeof fn !== 'function') throw new CortexError(ERROR_CODES.INVALID_INPUT, 'transaction needs a function');
  if (transactionDepth > 0) return fn();
  db.exec('BEGIN IMMEDIATE');
  transactionDepth += 1;
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw error;
  } finally {
    transactionDepth -= 1;
  }
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare(`
    INSERT INTO meta(key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, String(value), nowIso());
}

export function integrityCheck(db) {
  const row = db.prepare('PRAGMA integrity_check').get();
  return row?.integrity_check ?? 'unknown';
}

export function backup(db, target) {
  if (!target) throw new CortexError(ERROR_CODES.INVALID_INPUT, 'backup target is required');
  const absolute = path.resolve(target);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  if (fs.existsSync(absolute)) fs.rmSync(absolute, { force: true });
  const escaped = absolute.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  return absolute;
}

export function closeDatabase(db) {
  try { db.close(); } catch { /* closing is best-effort */ }
}

export function withDatabase(rawConfig, fn) {
  const { db, config } = openDatabase(rawConfig);
  try {
    migrate(db);
    return fn(db, config);
  } finally {
    closeDatabase(db);
  }
}
