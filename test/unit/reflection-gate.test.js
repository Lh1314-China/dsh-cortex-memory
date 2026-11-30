import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';

function setup(config = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-reflect-gate-'));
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

function seed(cortex, base) {
  return [
    cortex.write({ text: '第一句：米饭要热的。', explicit: true, now: base - 3_600_000 }),
    cortex.write({ text: '第二句：桥还没修好。', explicit: true, now: base - 3_000_000 }),
  ];
}

test('manual reflection is refused without external evidence', () => {
  const h = setup();
  const base = Date.now();
  try {
    seed(h.cortex, base);
    const result = h.cortex.reflect({ windowDays: 1, now: base });
    assert.equal(result.skipped, true);
    assert.equal(result.reason, 'no-external-evidence');
    assert.match(result.hint, /被纠正|失败|反对/);
    assert.equal(h.cortex.repos.traces.list({ scopeId: 'global', limit: 10 }).filter((t) => t.kind === 'reflection').length, 0);
  } finally {
    h.close();
  }
});

test('manual reflection is allowed when a correction is in the window', () => {
  const h = setup();
  const base = Date.now();
  try {
    const [first] = seed(h.cortex, base);
    h.cortex.feedback({ traceId: first.trace.id, signal: 'incorrect' });
    const result = h.cortex.reflect({ windowDays: 1, now: base , force: true});
    assert.equal(result.skipped, false);
    assert.ok(result.evidence.count >= 1);
    assert.ok(result.evidence.kinds.includes('correction'));
    const trace = h.cortex.get(result.trace.id);
    assert.equal(trace.metadata.evidenceTriggered, true);
    assert.ok(trace.metadata.evidenceCount >= 1);
  } finally {
    h.close();
  }
});

test('force writes the reflection and marks it as forced; auto trigger is exempt', () => {
  const h = setup();
  const base = Date.now();
  try {
    seed(h.cortex, base);
    const forced = h.cortex.reflect({ windowDays: 1, now: base, force: true });
    assert.equal(forced.skipped, false);
    assert.equal(h.cortex.get(forced.trace.id).metadata.evidenceForced, true);

    // auto/backfill 不受证据闸限制：即便这一窗已经整理过，也不该被 'no-external-evidence' 拒掉。
    const auto = h.cortex.reflect({ windowDays: 1, now: base + 60_000, trigger: 'auto', since: new Date(base - 7_200_000).toISOString() , force: true});
    assert.notEqual(auto.reason, 'no-external-evidence');
  } finally {
    h.close();
  }
});

test('alignment: claim, observe a deviation, and it becomes reflection evidence', () => {
  const h = setup();
  const base = Date.now();
  try {
    seed(h.cortex, base);
    const claimed = h.cortex.alignment.claim({ claim: '把桥重新测一遍', actionId: 'act_1' });
    assert.equal(claimed.kind, 'commitment');
    assert.ok(h.cortex.alignment.open().some((item) => item.id === claimed.id));

    const observed = h.cortex.alignment.observe({
      id: claimed.id,
      observed: '只测了一半，后半段断了',
      evidence: '日志：ECONNRESET at 12:31',
      deviation: true,
    });
    assert.equal(observed.status, 'deviated');
    assert.equal(observed.result.deviation, true);
    assert.ok(h.cortex.alignment.deviations().some((item) => item.id === claimed.id));

    // 不给 deviation 时只记「疑似」，不自动判偏差（机器不做语义判断）。
    const other = h.cortex.alignment.claim({ claim: '把日志重读一遍' });
    const mild = h.cortex.alignment.observe({ id: other.id, observed: '重读完了，结论一样', evidence: '重读记录' });
    assert.equal(mild.status, 'done');
    assert.equal(mild.result.deviation, false);

    // 偏差进了证据池，就能让一次手动反思合法。
    const evidence = h.cortex.evidence({ sinceIso: new Date(base - 3_600_000).toISOString() });
    assert.ok(evidence.kinds.includes('opposition'));
    const reflected = h.cortex.reflect({ windowDays: 1, now: base , force: true});
    assert.equal(reflected.skipped, false);
  } finally {
    h.close();
  }
});
