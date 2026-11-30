/**
 * 作者归属回填（2026-11-26 助手自建，一次性）。
 *
 * 写入侧已在 src/engines/encode.js 接线：author_kind / author_id / author_confidence。
 * 本脚本补历史行，并把分类规则落成 SQL，规则与 classifyAuthor() 保持一致：
 *   imported  ← source 以 shiori: 开头 / source='import' / metadata.imported
 *   derived   ← source='extractor' / metadata.derivedFrom
 *   self      ← actor ∈ {self, system} / source ∈ {agency:inner, policy, config} / kind='reflection'
 *   captured  ← 其余
 *
 * 安全：默认 dry-run；--apply 才写；单事务；只填 author_* 三列，不改 content / events；
 * 已经显式写过 author_kind（不等于默认 captured 或 author_id 非空）的行跳过。
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const out = { apply: false, db: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') out.apply = true;
    else if (arg === '--dry-run') out.apply = false;
    else if (arg === '--db') out.db = argv[++i];
  }
  return out;
}

const CLASSIFY = `
  CASE
    WHEN source LIKE 'shiori:%' OR source = 'import' OR metadata_json LIKE '%"imported":true%' THEN 'imported'
    WHEN source = 'extractor' OR metadata_json LIKE '%"derivedFrom"%' THEN 'derived'
    WHEN actor IN ('self', 'system') OR source IN ('agency:inner', 'policy', 'config') OR kind = 'reflection' THEN 'self'
    ELSE 'captured'
  END
`;

const CONFIDENCE = `
  CASE
    WHEN ${CLASSIFY} = 'imported' THEN 0.6
    WHEN ${CLASSIFY} = 'self' THEN 0.7
    WHEN ${CLASSIFY} = 'derived' THEN 0.7
    WHEN actor = 'user' THEN 0.8
    ELSE 0.65
  END
`;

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

  const columns = db.prepare('PRAGMA table_info(traces)').all().map((column) => column.name);
  const missing = ['author_kind', 'author_id', 'author_confidence'].filter((name) => !columns.includes(name));
  console.log(missing.length ? `缺列，需要先加：${missing.join(', ')}` : '三列都在。');
  if (missing.length && !args.apply) {
    console.log('\nDRY-RUN：会先 ALTER TABLE 加列，再按规则回填。');
  } else if (missing.length) {
    if (!columns.includes('author_kind')) db.exec("ALTER TABLE traces ADD COLUMN author_kind TEXT NOT NULL DEFAULT 'captured'");
    if (!columns.includes('author_id')) db.exec('ALTER TABLE traces ADD COLUMN author_id TEXT');
    if (!columns.includes('author_confidence')) db.exec('ALTER TABLE traces ADD COLUMN author_confidence REAL');
    console.log('已加三列。');
  }

  const preview = db.prepare(`
    SELECT ${CLASSIFY} AS calc_kind, COUNT(*) AS n FROM traces GROUP BY calc_kind ORDER BY n DESC
  `).all();
  console.log('\n-- 分类预览（全表）--');
  for (const row of preview) console.log(`${row.calc_kind}\t${row.n}`);

  const target = missing.length
    ? db.prepare('SELECT COUNT(*) AS n FROM traces').get()
    : db.prepare(`
        SELECT COUNT(*) AS n FROM traces
        WHERE (author_kind IS NULL OR author_kind = 'captured') AND author_id IS NULL
      `).get();
  console.log(`\n会回填：${target.n} 条（已有 author_id 的显式行跳过）`);

  if (!args.apply) {
    console.log('DRY-RUN 结束，没有写入。加 --apply 才写。');
    db.close();
    return;
  }

  const nowIso = new Date().toISOString();
  db.exec('BEGIN');
  let changed = 0;
  try {
    changed = db.prepare(`
      UPDATE traces
      SET author_kind = ${CLASSIFY},
          author_id = actor,
          author_confidence = ${CONFIDENCE}
      WHERE (author_kind IS NULL OR author_kind = 'captured') AND author_id IS NULL
    `).run().changes;
    try {
      db.prepare(`
        INSERT INTO audit (id, at, actor, action, target_type, target_id, detail_json)
        VALUES (?, ?, 'self', 'trace.author.backfill', 'db', NULL, ?)
      `).run(`aud_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`, nowIso,
        JSON.stringify({ changed, script: 'backfill-author.mjs' }));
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

  const after = db.prepare(`
    SELECT COALESCE(author_kind, 'null') AS kind_value, COUNT(*) AS n FROM traces GROUP BY kind_value ORDER BY n DESC
  `).all();
  console.log(`\n已改 ${changed} 条。-- 改后分布 --`);
  for (const row of after) console.log(`${row.kind_value}\t${row.n}`);
  db.close();
}

main();
