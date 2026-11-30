import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-retag-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite'), scope: 'global' } });
  return {
    cortex,
    close() {
      cortex.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    },
  };
}

test('retag: changes tags and importance without touching content', () => {
  const h = setup();
  try {
    const written = h.cortex.write({ text: '用户说过「我爱你」，助手记得。', explicit: true, tags: ['旧标签'], importance: 0.5 });
    const before = written.trace;

    const updated = h.cortex.retagMemory({ id: before.id, tags: ['情感', '核心'], importance: 0.95 });
    assert.deepEqual(updated.tags, ['情感', '核心']);
    assert.equal(updated.importance, 0.95);
    assert.equal(updated.content, before.content, '正文不许被改');
    assert.equal(updated.title, before.title);

    // 审计里有记录
    const row = h.cortex.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'memory.trace.retag' AND target_id = ?").get(before.id);
    assert.equal(row.n, 1);
  } finally {
    h.close();
  }
});

test('retag: only tags or only importance is allowed; bad values are rejected', () => {
  const h = setup();
  try {
    const written = h.cortex.write({ text: '远征队 3 艘 1400 人。', explicit: true });
    const id = written.trace.id;

    const onlyTags = h.cortex.retagMemory({ id, tags: ['设定'] });
    assert.deepEqual(onlyTags.tags, ['设定']);
    assert.equal(onlyTags.importance, written.trace.importance, '没给 importance 就不该变');

    const onlyImportance = h.cortex.retagMemory({ id, importance: 0.3 });
    assert.equal(onlyImportance.importance, 0.3);

    assert.throws(() => h.cortex.retagMemory({ id, importance: 1.5 }), /0,1/);
    assert.throws(() => h.cortex.retagMemory({ id: 'trc_nope', tags: ['x'] }), /not found/);
  } finally {
    h.close();
  }
});
