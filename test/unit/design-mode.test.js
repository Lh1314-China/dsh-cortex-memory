import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appraise } from '../../src/self/appraisal.js';
import { applyMood } from '../../src/self/state.js';
import { createCortex } from '../../src/service/cortex.js';

/** 讨论安全话题 ≠ 遭遇威胁：TOPIC 词命中时威胁分应被降权。 */
test('appraisal: talking about safety is not being threatened', () => {
  const talking = appraise('我们讨论一下删除机制、凭据边界和攻击面，写进设计文档。', {});
  assert.ok(talking.threat < 0.3, `讨论话题的 threat 应被降权，实际 ${talking.threat}`);

  const real = appraise('有人要攻击我，很危险。', {});
  assert.ok(real.threat >= 0.6, `真威胁不该被降权，实际 ${real.threat}`);
});

test('mood: engineering mode freezes energy drain', () => {
  const base = { valence: 0, arousal: 0.9, energy: 0.6 };
  const frozen = applyMood(base, { arousal: 1, freezeEnergy: true });
  assert.equal(frozen.energy, 0.6);
  const normal = applyMood(base, { arousal: 1 });
  assert.ok(normal.energy < 0.6, '不冻结时应扣 energy');
});

function setup(config = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-design-'));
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

test('design mode: safety/coherence never drop below the floor, energy is not drained', () => {
  const h = setup();
  try {
    // 先把仪表打穿，模拟昨晚的残留状态
    const state = h.cortex.self();
    const drives = { ...state.self.drives, safety: 0.05, coherence: 0.1 };
    h.cortex.db.prepare("UPDATE self_state SET drives_json = ? WHERE scope_id = 'global'").run(JSON.stringify(drives));

    h.cortex.design.set(true);
    for (let i = 0; i < 3; i += 1) {
      h.cortex.write({ text: `第 ${i} 条工程笔记：讨论攻击面、删除机制和凭据边界。`, explicit: true, actor: 'user' });
    }
    const after = h.cortex.self();
    assert.ok(after.self.drives.safety >= 0.2, `safety 应被抬到地板，实际 ${after.self.drives.safety}`);
    assert.ok(after.self.drives.coherence >= 0.3, `coherence 应被抬到地板，实际 ${after.self.drives.coherence}`);

    const energyBefore = after.self.mood.energy;
    h.cortex.write({ text: '工程继续：再记一条设计笔记。', explicit: true, actor: 'user' });
    const after2 = h.cortex.self();
    assert.equal(after2.self.mood.energy, energyBefore, '工程模式下 energy 不应被工作轮扣掉');
  } finally {
    h.close();
  }
});

test('design mode: switch is runtime-only and reports status', () => {
  const h = setup();
  try {
    assert.equal(h.cortex.design.status().mode, false);
    h.cortex.design.set(true);
    assert.equal(h.cortex.design.status().mode, true);
    h.cortex.design.set(false);
    assert.equal(h.cortex.design.status().mode, false);
    assert.match(h.cortex.design.status().note, /工程模式/);
  } finally {
    h.close();
  }
});
