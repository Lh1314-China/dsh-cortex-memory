import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';

function setup(config = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-author-'));
  const cortex = createCortex({
    config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite'), scope: 'global', ...config },
  });
  return {
    dir,
    cortex,
    close() {
      cortex.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

test('author kind: user capture is captured, self write is self and pending', () => {
  const h = setup();
  try {
    const user = h.cortex.write({ text: '用户说米饭要吃热的。', explicit: true, actor: 'user' });
    assert.equal(user.trace.authorKind, 'captured');
    assert.equal(user.trace.authorConfidence, 0.8);
    assert.equal(user.trace.metadata.pending, undefined);

    const self = h.cortex.write({ text: '我觉得自己最近记性变好了。', explicit: true, actor: 'self' });
    assert.equal(self.trace.authorKind, 'self');
    assert.equal(self.trace.metadata.pending, true);
    assert.ok(self.trace.metadata.pendingSince);
    assert.equal(self.trace.authorId, 'self');
  } finally {
    h.close();
  }
});

test('author kind: reflection counts as self even from a user turn', () => {
  const h = setup();
  try {
    const result = h.cortex.write({ text: '我意识到自己总在解释而不是回答。', kind: 'reflection', explicit: true, actor: 'user' });
    assert.equal(result.trace.kind, 'reflection');
    assert.equal(result.trace.authorKind, 'self');
    assert.equal(result.trace.metadata.pending, true);
  } finally {
    h.close();
  }
});

test('author kind: extractor is derived, shiori import is imported, explicit wins', () => {
  const h = setup();
  try {
    const derived = h.cortex.write({
      text: '从图片里抽出来的字。',
      explicit: true,
      source: 'extractor',
      metadata: { derivedFrom: 'trc_x' },
    });
    assert.equal(derived.trace.authorKind, 'derived');
    assert.equal(derived.trace.metadata.pending, undefined);

    const imported = h.cortex.write({ text: '从拾忆导进来的旧档案。', explicit: true, source: 'shiori:core' });
    assert.equal(imported.trace.authorKind, 'imported');

    const explicit = h.cortex.write({
      text: '这是被显式标成 self 的一条。',
      explicit: true,
      actor: 'user',
      authorKind: 'self',
      authorConfidence: 0.4,
    });
    assert.equal(explicit.trace.authorKind, 'self');
    assert.equal(explicit.trace.authorConfidence, 0.4);
  } finally {
    h.close();
  }
});

test('author kind: pending marker can be switched off, author fields are queryable', () => {
  const h = setup({ features: { pendingSelfWrites: false } });
  try {
    const self = h.cortex.write({ text: '这句话不该被打上待确认。', explicit: true, actor: 'self' });
    assert.equal(self.trace.authorKind, 'self');
    assert.equal(self.trace.metadata.pending, undefined);

    const listed = h.cortex.repos.traces.list({ scopeId: 'global', limit: 5 });
    assert.ok(listed.every((trace) => typeof trace.authorKind === 'string'));
    assert.equal(h.cortex.get(self.trace.id).authorKind, 'self');

    // 审计里要能看到作者分布（只读）。
    const report = h.cortex.auditMemory({});
    assert.ok(report.readOnly);
    assert.ok(report.authorship.buckets.some((bucket) => bucket.kind === 'self'));
  } finally {
    h.close();
  }
});

test('author kind: subbrain scope, source prefix or metadata marks the subbrain', () => {
  const h = setup();
  try {
    const byScope = h.cortex.write({ text: '副脑拟的摘要草稿。', explicit: true, scopeId: 'subbrain' });
    assert.equal(byScope.trace.authorKind, 'subbrain');

    const bySource = h.cortex.write({ text: '副脑的 JSON 契约输出。', explicit: true, source: 'subbrain:json' });
    assert.equal(bySource.trace.authorKind, 'subbrain');

    const byMetadata = h.cortex.write({ text: '带 subbrain 标记的观察。', explicit: true, metadata: { subbrain: true } });
    assert.equal(byMetadata.trace.authorKind, 'subbrain');
  } finally {
    h.close();
  }
});
