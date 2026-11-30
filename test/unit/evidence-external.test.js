import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';

function setup(config = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-evidence-ext-'));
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

test('evidence: external-evidence.jsonl becomes failure evidence inside the window', () => {
  const h = setup();
  const now = Date.now();
  try {
    writeFileSync(path.join(h.dir, 'external-evidence.jsonl'), [
      JSON.stringify({ id: 'drv_in', at: new Date(now - 60_000).toISOString(), kind: 'driver-failure', detail: 'task A · failed', source: 'driver:today' }),
      JSON.stringify({ id: 'drv_out', at: new Date(now - 10 * 86_400_000).toISOString(), kind: 'driver-timeout', detail: 'too old', source: 'driver:ledger' }),
    ].join('\n'), 'utf8');

    const report = h.cortex.evidence({ sinceIso: new Date(now - 3_600_000).toISOString(), untilIso: new Date(now + 60_000).toISOString() });
    assert.equal(report.count, 1, '窗口内只应读到 1 条');
    assert.ok(report.kinds.includes('failure'));
    assert.equal(report.items[0].id, 'drv_in');
  } finally {
    h.close();
  }
});

test('evidence: bad external lines and missing file never break collection', () => {
  const h = setup();
  const now = Date.now();
  try {
    // 文件不存在时安静返回
    const empty = h.cortex.evidence({ sinceIso: new Date(now - 3_600_000).toISOString() });
    assert.equal(empty.count, 0);

    // 坏行跳过，好行保留
    writeFileSync(path.join(h.dir, 'external-evidence.jsonl'), [
      'not json at all',
      JSON.stringify({ id: 'drv_ok', at: new Date(now - 30_000).toISOString(), kind: 'driver-failure', detail: 'ok', source: 'driver:today' }),
    ].join('\n'), 'utf8');
    const report = h.cortex.evidence({ sinceIso: new Date(now - 3_600_000).toISOString(), untilIso: new Date(now + 60_000).toISOString() });
    assert.equal(report.count, 1);
    assert.equal(report.items[0].id, 'drv_ok');
  } finally {
    h.close();
  }
});
