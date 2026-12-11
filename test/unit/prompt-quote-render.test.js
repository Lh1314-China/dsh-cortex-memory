// 2026-12-11（第二轮复审 P2）：渲染侧也要压平 quote、封住提前闭合的引号。
// 写入侧已防，但伴生后门 / 未来导入通道可能塞进带换行或 `」` 的原话。
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectTiers } from '../../src/prompt/tiers.js';

function item(id, importance, body = '摘要。') {
  return { id, importance, title: id, layer: 'L2', snippet: body, utility: importance };
}

test('quote 里的换行与零宽字符在渲染时被压平', () => {
  const items = [{ ...item('a', 0.9), quote: '前半\n后半\u200b尾' }];
  const selection = selectTiers(items, { budgets: { perm: 500, hot: 500, cold: 500 } });
  const row = [...selection.perm, ...selection.hot, ...selection.cold][0];
  assert.doesNotMatch(row.render, /\n/);
  assert.doesNotMatch(row.render, /[\u200b]/);
});

test('quote 里的 `」` 被替换，不能提前闭合引号', () => {
  const items = [{ ...item('b', 0.9), quote: '前半」后半' }];
  const selection = selectTiers(items, { budgets: { perm: 500, hot: 500, cold: 500 } });
  const row = [...selection.perm, ...selection.hot, ...selection.cold][0];
  assert.match(row.render, /﹂/);
  assert.doesNotMatch(row.render, /前半」后半/);
});
