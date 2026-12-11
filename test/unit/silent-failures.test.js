// 2026-12-11 C 组（淬审查 P1）：四处静默失败必须变成「看得见的失败」。
// 硬线：出错了却没人知道 = 缺陷。这里每一处都造一次真实的失败，验证信号确实出来。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';
import { readOverrides, overridesReadError, overridesPath } from '../../src/core/feature-overrides.js';
import { readModelConfig, modelConfigReadError, modelConfigPath } from '../../src/core/model-config.js';

function setup(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-silent-'));
  const cortex = createCortex({
    config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite'), ...extra },
  });
  return { dir, cortex };
}

test('向量写入失败：write 仍然成功，但返回值说出 vector=failed + 错误 + 审计', () => {
  const { dir, cortex } = setup({ features: { vector: true } });
  try {
    assert.ok(cortex.vector, '需要向量层才能造这个失败');
    const original = cortex.vector.upsert;
    cortex.vector.upsert = () => { throw new Error('vector boom'); };
    const result = cortex.write({ text: '这条记忆的向量会写失败。', explicit: true });
    assert.equal(result.skipped, false, '向量失败不该阻断记忆落库');
    assert.equal(result.vector, 'failed');
    assert.match(result.vectorError, /vector boom/);
    const audited = cortex.repos.audit.list({ limit: 20 }).some((row) => row.action === 'vector.upsert-failed');
    assert.equal(audited, true, '失败必须进审计');
    cortex.vector.upsert = original;
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('向量召回失败：searchAsync 的 trace.vector 标 ok=false，而不是假装 0 条', async () => {
  const { dir, cortex } = setup({ features: { vector: true } });
  try {
    cortex.write({ text: '普通的一条记忆。', explicit: true });
    assert.ok(cortex.vector);
    cortex.vector.searchAsync = async () => { throw new Error('vector down'); };
    const result = await cortex.searchAsync('记忆');
    assert.equal(result.trace.vector.ok, false);
    assert.match(result.trace.vector.error, /vector down/);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('删除 scope 部分失败：partial=true，并列出失败的表', () => {
  const { dir, cortex } = setup();
  try {
    cortex.write({ text: '要删掉的记忆。', explicit: true });
    // 造一个「非预期失败」：删掉 dreams 表，删除时会报 no such table —— 这是预期情况，不算失败。
    // 真正的失败用触发器模拟：在 traces 上挂一个 RAISE(ABORT) 的删除触发器。
    cortex.db.exec(`
      CREATE TRIGGER fail_traces_delete BEFORE DELETE ON traces
      BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;
    `);
    const result = cortex.privacy.deleteScope('global', { reason: 'test' });
    assert.equal(result.removed, true);
    assert.equal(result.partial, true);
    assert.ok(result.failed.some((row) => row.table === 'traces' && /simulated delete failure/.test(row.error)));
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('正常删除 scope：partial=false，failed 为空', () => {
  const { dir, cortex } = setup();
  try {
    cortex.write({ text: '正常删掉的记忆。', explicit: true });
    const result = cortex.privacy.deleteScope('global', { reason: 'test-ok' });
    assert.equal(result.removed, true);
    assert.equal(result.partial, false);
    assert.deepEqual(result.failed, []);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('功能覆盖文件坏了：退回默认，但错误能从 overridesReadError 看见', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-ov-'));
  try {
    const file = overridesPath(dir);
    fs.writeFileSync(file, '{ 坏掉的 json', 'utf8');
    const read = readOverrides(dir);
    assert.deepEqual(read.current, {});
    assert.ok(overridesReadError(), '坏文件必须留下错误');
    // 文件不存在 = 正常状态，不算错误
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-ov-empty-'));
    readOverrides(emptyDir);
    assert.equal(overridesReadError(), null, '找不到文件不该报警');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('模型配置文件坏了：退回默认，但错误能从 modelConfigReadError 看见', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-mc-'));
  try {
    fs.writeFileSync(modelConfigPath(dir), '\uFEFF{"embedding": broken', 'utf8');
    const config = readModelConfig(dir);
    assert.equal(config.embedding.mode, 'hash');
    assert.ok(modelConfigReadError(), '坏文件必须留下错误');
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-mc-empty-'));
    readModelConfig(emptyDir);
    assert.equal(modelConfigReadError(), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
