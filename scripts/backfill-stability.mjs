/**
 * DSR 初值回填（2026-11-26 助手自建，一次性）。
 *
 * 背景：initialStability() 从 0.4.x 起就存在却从未被调用，活库里 3088/3089 条
 * traces 的 stability 恒为 1——identity/promise 与闲聊同速衰减。写入侧已在
 * src/engines/encode.js 接线；本脚本只补历史行。
 *
 * 安全约束：
 *   - 默认 dry-run，必须显式 --apply 才写；
 *   - 只改 stability = 1 的行（已经复习过、被 DSR 更新过的行一律不碰）；
 *   - 不改 content / 不删行 / 不动 events 哈希链；
 *   - 写前打印每条 kind 的改前改后对照，写后校验分布；
 *   - --db 指定库文件，--dry-run 显式表示只演不写。
 *
 * 用法：
 *   node scripts/backfill-stability.mjs --db <path>            # 演练
 *   node scripts/backfill-stability.mjs --db <path> --apply    # 真写
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { initialStability, dsrTypeForKind, TYPE_BASE_STABILITY } from '../src/memory/dsr.js';

function parseArgs(argv) {
  const out = { apply: false, db: null, maximumStability: 3650 };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--dry-run') out.apply = false;
    else if (arg === '--db') out.db = argv[++i];
    else if (arg === '--max') out.maximumStability = Number(argv[++i]) || 3650;
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.db) {
    console.error('缺少 --db <path>');
    process.exit(2);
  }
  const dbPath = path.resolve(args.db);
  if (!fs.existsSync(dbPath)) {
    console.error(`库不存在：${dbPath}`);
    process.exit(2);
  }

  console.log(`库：${dbPath}`);
  console.log(`模式：${args.apply ? 'APPLY（会写）' : 'DRY-RUN（只演不写）'}`);

  const db = new DatabaseSync(dbPath);

  const before = db.prepare(`
    SELECT kind, COUNT(*) n, SUM(CASE WHEN stability = 1 THEN 1 ELSE 0 END) eq1
    FROM traces GROUP BY kind ORDER BY n DESC
  `).all();
  console.log('\n-- 改前 --');
  for (const row of before) console.log(`${row.kind}\t总 ${row.n}\tstability=1 ${row.eq1}`);

  const rows = db.prepare(`
    SELECT id, kind, importance, salience, confidence, valence, stability, recorded_at
    FROM traces WHERE stability = 1
  `).all();

  const plan = [];
  const perKind = new Map();
  for (const row of rows) {
    const next = initialStability({
      type: dsrTypeForKind(row.kind),
      importance: row.importance,
      salience: row.salience,
      confidence: row.confidence,
      valence: row.valence,
      maximumStability: args.maximumStability,
    });
    if (!Number.isFinite(next) || Math.abs(next - row.stability) < 1e-9) continue;
    plan.push({ id: row.id, from: row.stability, to: next });
    const bucket = perKind.get(row.kind) ?? { kind: row.kind, n: 0, min: next, max: next, sum: 0 };
    bucket.n += 1;
    bucket.min = Math.min(bucket.min, next);
    bucket.max = Math.max(bucket.max, next);
    bucket.sum += next;
    perKind.set(row.kind, bucket);
  }

  console.log('\n-- 将改（按 kind）--');
  for (const bucket of [...perKind.values()].sort((a, b) => b.n - a.n)) {
    const dsrType = dsrTypeForKind(bucket.kind);
    const base = TYPE_BASE_STABILITY[dsrType] ?? TYPE_BASE_STABILITY.episodic;
    console.log(`${bucket.kind} → ${dsrType}\t${bucket.n} 条\t类型基座 ${base} 天\t新初值 ${bucket.min.toFixed(2)}–${bucket.max.toFixed(2)}\t均值 ${(bucket.sum / bucket.n).toFixed(2)}`);
  }
  console.log(`合计：${plan.length} 条会改（不动 stability≠1 的行）`);

  if (!args.apply) {
    console.log('\nDRY-RUN 结束，没有写入。加 --apply 才写。');
    db.close();
    return;
  }
  if (plan.length === 0) {
    console.log('\n没有需要改的行。');
    db.close();
    return;
  }

  const tx = db.prepare('UPDATE traces SET stability = ?, updated_at = ? WHERE id = ? AND stability = 1');
  const nowIso = new Date().toISOString();
  let changed = 0;
  db.exec('BEGIN');
  try {
    for (const item of plan) {
      changed += tx.run(item.to, nowIso, item.id).changes;
    }
    // 审计：不改 events 哈希链结构，只追加一行 audit 记录。
    try {
      db.prepare(`
        INSERT INTO audit (id, at, actor, action, target_type, target_id, detail_json)
        VALUES (?, ?, 'self', 'trace.stability.backfill', 'db', NULL, ?)
      `).run(`aud_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, nowIso,
        JSON.stringify({ changed, scanned: rows.length, maximumStability: args.maximumStability, script: 'backfill-stability.mjs' }));
    } catch (error) {
      console.warn(`审计写入失败（不影响回填）：${error.message}`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    console.error(`回填失败已回滚：${error.message}`);
    db.close();
    process.exit(1);
  }

  console.log(`\n已改 ${changed} 条。`);

  const after = db.prepare(`
    SELECT CASE WHEN stability <= 1 THEN '=1' WHEN stability < 7 THEN '<7' WHEN stability < 30 THEN '<30' ELSE '>=30' END AS bucket,
           COUNT(*) n FROM traces GROUP BY bucket ORDER BY n DESC
  `).all();
  console.log('-- 改后稳定性分布 --');
  for (const row of after) console.log(`${row.bucket}\t${row.n}`);
  db.close();
}

main();
