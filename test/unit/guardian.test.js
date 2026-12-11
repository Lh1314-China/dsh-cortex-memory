import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, statSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';
import { createCircuitBreaker, createBudgetGuard } from '../../src/guardian/circuit.js';

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-guardian-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') } });
  return { dir, cortex };
}

test('guardian checks invariants and repairs FTS drift', () => {
  const { dir, cortex } = setup();
  try {
    cortex.write({ text: '用户说会买米饭。', explicit: true });
    const clean = cortex.guardian.check();
    assert.equal(clean.ok, true);
    cortex.db.exec('DELETE FROM traces_fts_index');
    const drifted = cortex.guardian.check();
    assert.equal(drifted.ok, false);
    assert.ok(drifted.issues.some((issue) => issue.code === 'FTS_DRIFT'));
    const repaired = cortex.guardian.repairFts();
    assert.equal(repaired.after, 1);
    assert.equal(cortex.guardian.check().ok, true);
  } finally {
    cortex.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guardian backup is readable and validated', () => {
  const { dir, cortex } = setup();
  try {
    cortex.write({ text: '备份前的记忆。', explicit: true });
    const backup = cortex.guardian.backup(path.join(dir, 'backup.sqlite'));
    assert.ok(backup.bytes > 0);
    const valid = cortex.guardian.validateBackup(backup.path);
    assert.equal(valid.ok, true);
    assert.equal(valid.integrity, 'ok');
    const restored = cortex.guardian.restore(backup.path, path.join(dir, 'restored.sqlite'));
    assert.equal(restored.restored, true);
    assert.equal(cortex.guardian.validateBackup(restored.target).ok, true);
  } finally {
    cortex.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('corrupt backups fail open instead of throwing', () => {
  const { dir, cortex } = setup();
  try {
    const corrupt = path.join(dir, 'corrupt.sqlite');
    writeFileSync(corrupt, 'not a database', 'utf8');
    const validation = cortex.guardian.validateBackup(corrupt);
    assert.equal(validation.ok, false);
    assert.equal(validation.reason, 'corrupt-or-unreadable');
    const restored = cortex.guardian.restore(corrupt, path.join(dir, 'should-not-exist.sqlite'));
    assert.equal(restored.restored, false);
    assert.equal(restored.reason, 'invalid-backup');
  } finally {
    cortex.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('circuit breaker opens, cools down and resets on success', () => {
  let now = 0;
  const breaker = createCircuitBreaker({ threshold: 2, cooldownMs: 1000, now: () => now });
  assert.equal(breaker.allow(), true);
  breaker.failure();
  breaker.failure();
  assert.equal(breaker.snapshot().state, 'open');
  assert.equal(breaker.allow(), false);
  now = 1001;
  assert.equal(breaker.allow(), true);
  breaker.success();
  assert.equal(breaker.snapshot().failures, 0);
});

test('budget guard enforces call and token limits', () => {
  let now = 0;
  const guard = createBudgetGuard({ maxCallsPerHour: 2, maxTokensPerHour: 10, now: () => now });
  assert.equal(guard.spend(4).ok, true);
  assert.equal(guard.spend(4).ok, true);
  assert.equal(guard.spend(1).ok, false);
  now = 3_600_001;
  assert.equal(guard.spend(10).ok, true);
});

// 2026-12-11 P0（淬审计）：backup() 以前会把目标先 rmSync 再 VACUUM INTO，
// 而路径只被限制在 dataRoot 内 —— 活库和配置文件都能被当成“备份目标”删掉。
test('guardian refuses to back up onto the live database', () => {
  const { dir, cortex } = setup();
  try {
    cortex.write({ text: '活库里的记忆。', explicit: true });
    const before = statSync(cortex.config.dbFile).size;
    const refused = cortex.guardian.backup(cortex.config.dbFile);
    assert.equal(refused.refused, 'live-db');
    assert.equal(refused.path, null);
    assert.equal(statSync(cortex.config.dbFile).size, before, '活库必须原封不动');
    assert.ok(cortex.search('活库里的记忆').items.length > 0, '拒绝之后库仍然可用');
  } finally {
    cortex.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guardian refuses to overwrite a non-backup file inside dataRoot', () => {
  const { dir, cortex } = setup();
  try {
    const configFile = path.join(dir, 'feature-overrides.json');
    writeFileSync(configFile, '{"version":1}', 'utf8');
    const refused = cortex.guardian.backup(configFile);
    assert.equal(refused.refused, 'not-a-backup-file');
    assert.equal(refused.path, null);
    assert.equal(readFileSync(configFile, 'utf8'), '{"version":1}', '配置文件必须原封不动');
  } finally {
    cortex.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('guardian still backs up to a normal .sqlite target', () => {
  const { dir, cortex } = setup();
  try {
    const result = cortex.guardian.backup(path.join(dir, 'guard-ok.sqlite'));
    assert.equal(result.refused, undefined);
    assert.ok(result.bytes > 0);
  } finally {
    cortex.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
