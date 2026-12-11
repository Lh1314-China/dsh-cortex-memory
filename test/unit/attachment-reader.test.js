// 2026-12-11（A 组，淬审查 P1）：附件检查接口
// ① 路径白名单（空 = 不限制，保持原行为）
// ② 哈希改分块流式 —— 结果必须与整读一致，否则「省内存」会变成「算错哈希」。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectLocalAttachment, isUnderRoots, hashFileSync } from '../../src/core/attachment-reader.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-attach-'));
}

test('空白名单不限制路径（默认行为不变）', () => {
  const dir = tempDir();
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'hello');
  assert.equal(isUnderRoots(file, []), true);
  const info = inspectLocalAttachment(new URL(`file://${file.replace(/\\/g, '/')}`).href);
  assert.equal(info.bytes, 5);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('白名单内的文件放行、白名单外拒绝', () => {
  const dir = tempDir();
  const inside = path.join(dir, 'ok.txt');
  fs.writeFileSync(inside, 'x');
  const outsideDir = tempDir();
  const outside = path.join(outsideDir, 'no.txt');
  fs.writeFileSync(outside, 'y');
  assert.equal(isUnderRoots(inside, [dir]), true);
  assert.equal(isUnderRoots(outside, [dir]), false);
  assert.throws(
    () => inspectLocalAttachment(new URL(`file://${outside.replace(/\\/g, '/')}`).href, { allowedRoots: [dir] }),
    /outside the configured allowedRoots/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(outsideDir, { recursive: true, force: true });
});

test('分块哈希与整读哈希一致（2MB 文件，跨块边界）', () => {
  const dir = tempDir();
  const file = path.join(dir, 'big.bin');
  const payload = crypto.randomBytes(2 * 1024 * 1024 + 123);
  fs.writeFileSync(file, payload);
  const expected = crypto.createHash('sha256').update(payload).digest('hex');
  assert.equal(hashFileSync(file), expected);
  const info = inspectLocalAttachment(new URL(`file://${file.replace(/\\/g, '/')}`).href);
  assert.equal(info.sha256, expected);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('目录不当作附件（isFile 校验仍在）', () => {
  const dir = tempDir();
  assert.throws(
    () => inspectLocalAttachment(new URL(`file://${dir.replace(/\\/g, '/')}`).href),
    /not a regular file/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});
