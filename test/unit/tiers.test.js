import test from 'node:test';
import assert from 'node:assert/strict';
import { selectTiers, renderTiers, DEFAULT_TIER_BUDGETS, scaleTierBudgets } from '../../src/prompt/tiers.js';

function item(id, importance, body = '这是一段正文。') {
  return { id, importance, title: id, layer: 'L2', snippet: body, utility: importance };
}

test('tiers classify by importance and respect per-tier budgets', () => {
  const items = [
    item('p1', 0.95, '永久正文'),
    item('h1', 0.55, '加强正文'),
    item('c1', 0.1, '冷正文'),
  ];
  const selection = selectTiers(items, { budgets: { perm: 50, hot: 50, cold: 50 } });
  assert.equal(selection.perm.length, 1);
  assert.equal(selection.hot.length, 1);
  assert.equal(selection.cold.length, 1);
  assert.match(selection.cold[0].render, /正文按需 cortex_get/);
  assert.doesNotMatch(selection.cold[0].render, /冷正文/);
});

test('tiers emit an omitted count and never overflow a bucket', () => {
  const items = Array.from({ length: 20 }, (_, index) => item(`h${index}`, 0.5, '很长的一段正文'.repeat(20)));
  const selection = selectTiers(items, { budgets: { perm: 20, hot: 200, cold: 20 } });
  assert.ok(selection.omitted > 0);
  assert.ok(selection.used.hot <= 200);
  const text = renderTiers(selection);
  assert.match(text, /加强层/);
  assert.match(text, /预算省略/);
});

test('tiers render only non-empty sections and expose defaults', () => {
  assert.deepEqual(DEFAULT_TIER_BUDGETS, { perm: 700, hot: 900, cold: 400 });
  const selection = selectTiers([item('p1', 0.9, '正文')]);
  const text = renderTiers(selection);
  assert.match(text, /永久层/);
  assert.doesNotMatch(text, /卸载层/);
});

test('tiered budget scales 35/45/20 and sums to the requested total', () => {
  assert.deepEqual(scaleTierBudgets(2000), { perm: 700, hot: 900, cold: 400, total: 2000 });
  const larger = scaleTierBudgets(4000);
  assert.deepEqual(larger, { perm: 1400, hot: 1800, cold: 800, total: 4000 });
  for (const total of [96, 100, 500, 2000, 4000, 20000]) {
    const tiers = scaleTierBudgets(total);
    const expectedTotal = Math.max(96, Math.min(20000, total));
    assert.equal(tiers.total, expectedTotal);
    assert.equal(tiers.perm + tiers.hot + tiers.cold, expectedTotal);
  }
});

// 2026-12-11（软上限 #1）：被取代的记忆照常注入，但要说清「已被取代」。
// 检索层已经打过 retired（retrieve.js），渲染层以前把它当新鲜记忆用。
test('a retired item is still injected, but carries a soft stale marker', () => {
  const items = [
    { ...item('old', 0.9, '旧的结论正文。'), retired: true },
    item('fresh', 0.9, '新的结论正文。'),
  ];
  const selection = selectTiers(items, { budgets: { perm: 500, hot: 500, cold: 500 } });
  const all = [...selection.perm, ...selection.hot, ...selection.cold];
  const old = all.find((entry) => entry.id === 'old');
  const fresh = all.find((entry) => entry.id === 'fresh');
  assert.ok(old, 'retired item must not be silently dropped');
  assert.match(old.render, /已被新说法取代/);
  assert.doesNotMatch(fresh.render, /已被新说法取代/);
  // 标记要真的进提示词，而不只是挂在对象上。
  assert.match(renderTiers(selection), /已被新说法取代/);
});

test('a retired cold item keeps the marker on its index line', () => {
  const selection = selectTiers(
    [{ ...item('c-old', 0.1, '冷正文'), retired: true }],
    { budgets: { perm: 50, hot: 50, cold: 200 } },
  );
  assert.equal(selection.cold.length, 1);
  assert.match(selection.cold[0].render, /正文按需 cortex_get/);
  assert.match(selection.cold[0].render, /已被新说法取代/);
});

test('the stale marker costs budget: it is counted in the tier spend', () => {
  const plain = selectTiers([item('x', 0.9, '正文。')], { budgets: { perm: 500, hot: 500, cold: 500 } });
  const stale = selectTiers([{ ...item('x', 0.9, '正文。'), retired: true }], { budgets: { perm: 500, hot: 500, cold: 500 } });
  assert.ok(stale.used.perm > plain.used.perm, 'marker must be paid for, not free');
});

// 2026-12-11（⑧ 第一小步）：召回行带记录日期，模型能看到「这是什么时候的事」。
test('召回行带记录日期，没有日期的不带', () => {
  const stamp = new Date(2026, 11, 3, 12, 0, 0).toISOString();
  const items = [
    { ...item('dated', 0.9, '正文。'), recordedAt: stamp },
    item('undated', 0.9, '正文。'),
  ];
  const selection = selectTiers(items, { budgets: { perm: 500, hot: 500, cold: 500 } });
  const all = [...selection.perm, ...selection.hot, ...selection.cold];
  const dated = all.find((entry) => entry.id === 'dated');
  const undated = all.find((entry) => entry.id === 'undated');
  assert.match(dated.render, /\[L2·12-03\]/);
  assert.doesNotMatch(undated.render, /·\d\d-\d\d/, '没有 recordedAt 就不该编一个日期出来');
});
// 2026-12-11（⑧）：有原话就原样引用，摘要不再冒充一手原话。
test('有原话时原样引用，摘要不冒充', () => {
  const items = [{ ...item('q1', 0.9, '这是摘要正文。'), quote: '用户：我们休息吧。' }];
  const selection = selectTiers(items, { budgets: { perm: 500, hot: 500, cold: 500 } });
  const row = [...selection.perm, ...selection.hot, ...selection.cold][0];
  assert.match(row.render, /「用户：我们休息吧。」/);
  assert.doesNotMatch(row.render, /这是摘要正文/);
});

test('超长原话在引号内截断，引号仍完整', () => {
  const selection = selectTiers(
    [{ ...item('q2', 0.9, '摘要'), quote: '字'.repeat(300) }],
    { budgets: { perm: 800, hot: 800, cold: 800 }, gistChars: 40 },
  );
  const row = [...selection.perm, ...selection.hot, ...selection.cold][0];
  assert.match(row.render, /「字{39}…」/);
});