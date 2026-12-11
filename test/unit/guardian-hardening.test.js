// 2026-12-11（第二轮复审 P0 未闭合）：backup() 的活库保护曾是「字符串相等」，
// 大小写变体、junction、同目录别的插件的 .db 都能把它绕过去。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-p0-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') } });
  return { dir, cortex };
}

test('大小写变体的活库路径：拒绝，库不被动', () => {
  if (process.platform !== 'win32') return;
  const { dir, cortex } = setup();
  try {
    cortex.write({ text: '活库里的记忆。', explicit: true });
    const before = fs.statSync(cortex.config.dbFile).size;
    const refused = cortex.guardian.backup(cortex.config.dbFile.toUpperCase());
    assert.equal(refused.refused, 'live-db');
    assert.equal(fs.statSync(cortex.config.dbFile).size, before);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('junction 指向活库所在目录：拒绝', () => {
  const { dir, cortex } = setup();
  try {
    const link = path.join(dir, 'jump');
    try {
      fs.symlinkSync(dir, link, 'junction');
    } catch {
      return; // 建不了 junction 的环境不判失败（这不是被测代码的责任）
    }
    const refused = cortex.guardian.backup(path.join(link, 'cortex.sqlite'));
    assert.equal(refused.refused, 'live-db');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同目录别的插件的 .db：拒绝覆盖，内容不动', () => {
  const { dir, cortex } = setup();
  try {
    const other = path.join(dir, 'powang.db');
    fs.writeFileSync(other, 'not a sqlite db', 'utf8');
    const refused = cortex.guardian.backup(other);
    assert.equal(refused.refused, 'not-a-cortex-backup');
    assert.equal(fs.readFileSync(other, 'utf8'), 'not a sqlite db');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('restore 目标不是备份后缀：拒绝（不能把库盖到 json 上）', () => {
  const { dir, cortex } = setup();
  try {
    const bak = cortex.guardian.backup(path.join(dir, 'ok.sqlite'));
    const refused = cortex.guardian.restore(bak.path, path.join(dir, 'model-config.json'));
    assert.equal(refused.restored, false);
    assert.equal(refused.reason, 'not-a-backup-target');
    assert.equal(fs.existsSync(path.join(dir, 'model-config.json')), false);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});