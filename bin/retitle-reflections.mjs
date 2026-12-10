#!/usr/bin/env node
/**
 * Retitle reflection traces whose title is the extractive template opener
 * ("这一段里，我记下了：" / "这段时间里，我记下了：").
 *
 * Dry run by default; --apply takes a VACUUM INTO backup first.
 * Idempotent: after a successful run no candidate remains.
 *
 *   node bin/retitle-reflections.mjs --db <cortex.sqlite>
 *   node bin/retitle-reflections.mjs --db <cortex.sqlite> --apply
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const value = (name, fallback = null) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const home = process.env.USERPROFILE || os.homedir();
const dbPath = value('--db', path.join(home, '.dsh', 'cortex-memory', 'cortex.sqlite'));
const now = new Date().toISOString();
const report = {
  at: now,
  db: dbPath,
  mode: apply ? 'apply' : 'dry-run',
  candidates: 0,
  updated: 0,
  skippedNoDate: 0,
  backup: null,
  sample: [],
};

if (!fs.existsSync(dbPath)) {
  console.error(JSON.stringify({ ok: false, error: `database not found: ${dbPath}` }));
  process.exit(2);
}

const HEADINGS = ['这一段里，我记下了：', '这段时间里，我记下了：'];
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA busy_timeout = 8000');

try {
  const rows = db.prepare(`
    SELECT id, title, created_at FROM traces
    WHERE state = 'active'
      AND COALESCE(protected, 0) = 0
      AND kind = 'reflection'
      AND title IN (?, ?)
    ORDER BY created_at
  `).all(HEADINGS[0], HEADINGS[1]);

  const plan = [];
  for (const row of rows) {
    const day = String(row.created_at ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      report.skippedNoDate += 1;
      continue;
    }
    plan.push({ id: row.id, from: row.title, to: `反思 ${day}` });
  }
  report.candidates = plan.length;
  report.sample = plan.slice(0, 55);

  if (apply && plan.length) {
    const dir = path.join(path.dirname(dbPath), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `cortex-retitle-${now.replace(/[:.]/g, '-')}.sqlite`);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    report.backup = file;

    const update = db.prepare('UPDATE traces SET title = ?, updated_at = ? WHERE id = ?');
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const item of plan) report.updated += update.run(item.to, now, item.id).changes;
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw error;
    }
  }
} finally {
  db.close();
}

console.log(JSON.stringify(report, null, 2));

const human = [];
human.push(`== 反思标题重命名（${apply ? '已写入' : '空跑，未写入'}）==`);
human.push(`库：${dbPath}`);
human.push(`候选：${report.candidates} / 已改：${report.updated} / 无日期跳过：${report.skippedNoDate}`);
for (const item of report.sample.slice(0, 8)) human.push(`  - ${item.id}：${item.from} → ${item.to}`);
if (report.backup) human.push(`备份：${report.backup}`);
console.error(`\n${human.join('\n')}`);
if (!apply) console.error('\nDry run only. Re-run with --apply to write (backs up first).');
