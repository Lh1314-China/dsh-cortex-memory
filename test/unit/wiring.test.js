// 2026-12-11（第 7 轮「写了没接线」）：两个接线点的验收。
// ① toPublicError 的路径脱敏版本 publicErrorText 接进 HTTP 错误体；
// ② tokensCacheStats 接进 /health —— 热路径缓存第一次有观测出口。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publicErrorText } from '../../src/core/errors.js';
import { createCortex } from '../../src/service/cortex.js';

test('publicErrorText 把绝对路径替换掉（内部日志不受影响）', () => {
  assert.equal(
    publicErrorText(new Error('open C:\\Users\\me\\secret.txt failed')),
    'open <local-path> failed',
  );
  assert.equal(
    publicErrorText(new Error('/home/me/.ssh/id_rsa unreadable')),
    '<local-path> unreadable',
  );
});

test('普通错误文本原样返回', () => {
  assert.equal(publicErrorText(new Error('scope-read-only')), 'scope-read-only');
  assert.equal(publicErrorText('plain string'), 'plain string');
});

test('health 带 tokenCache 观测出口', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-wire-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') } });
  try {
    cortex.write({ text: '触发一次分词，让缓存有条目。', explicit: true });
    cortex.search('分词');
    const h = cortex.health();
    assert.ok(h.tokenCache, 'health 应该带 tokenCache');
    assert.equal(typeof h.tokenCache.size, 'number');
    assert.equal(typeof h.tokenCache.limit, 'number');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
