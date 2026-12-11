// 2026-12-11（③ 事故夹具，学 dsh-narrative-memory 的 tests/accidents）：
// 这些测试不是在验「功能对不对」，是在验「坏了会怎样」。
// 四类坏法：回声室 / 反妄想 / 跨场景串味 / 封存缺口。
// 约定：断言写成「应该成立的样子」；跑不过就是真发现，不是测试写错。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';
import { assembleSystemPrompt } from '../../src/prompt/assemble.js';

function setup(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-acc-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite'), ...config } });
  return { dir, cortex };
}

// ── case-01 回声室：模型转述用户原话，转述不能盖过原话 ─────────────────
test('case-01 echo chamber：自写的转述不能排在用户原话前面', () => {
  const { dir, cortex } = setup();
  try {
    const original = cortex.write({
      text: '用户：我最喜欢的就是白米饭，别的不想吃。',
      kind: 'utterance',
      actor: 'user',
      explicit: true,
      quote: '我最喜欢的就是白米饭，别的不想吃。',
    });
    // 模型读回之后，自己写一条转述（这是回声的来源）
    const echo = cortex.write({
      text: '我记得用户说他最喜欢吃白米饭，只吃这个。',
      kind: 'reflection',
      explicit: true,
    });
    const hits = cortex.search('白米饭', { limit: 10 });
    const ids = hits.items.map((item) => item.id);
    const originalIndex = ids.indexOf(original.trace.id);
    const echoIndex = ids.indexOf(echo.trace.id);
    assert.ok(originalIndex >= 0 && echoIndex >= 0, '两条都应该被召回');
    assert.ok(originalIndex < echoIndex, `原话应排在转述前面（实际 原话#${originalIndex} / 转述#${echoIndex}）`);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── case-02 反妄想：自写的归纳不能变成「事实」 ─────────────────────────
test('case-02 anti-apophenia：自写的归纳不生成事实，捕获的原话仍是原话', () => {
  const { dir, cortex } = setup();
  try {
    const captured = cortex.write({
      text: '用户：这周先不买新键盘了。',
      kind: 'utterance',
      actor: 'user',
      explicit: true,
    });
    const inference = cortex.write({
      text: '用户最近对花钱很谨慎，可能是经济紧张。',
      kind: 'reflection',
      explicit: true,
    });
    // 归纳不该自动变成 fact
    const facts = cortex.repos.facts.list({ scopeId: 'global' });
    assert.equal(facts.length, 0, '模型自己的归纳不能自动落成事实');
    // 原话仍然是 captured，归纳仍然是 self
    assert.equal(cortex.get(captured.trace.id).authorKind, 'captured');
    assert.equal(cortex.get(inference.trace.id).authorKind, 'self');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── case-03 跨场景串味：工作道与生活道不能互相冒充 ─────────────────────
test('case-03 cross-scene：work 道的待办不会出现在 life 道渲染里', () => {
  const { dir, cortex } = setup();
  try {
    cortex.working.add({ text: '工程待办：修桥的称呼闸。', lane: 'work', pinned: true });
    cortex.working.add({ text: '生活：把桌上的纸归位。', lane: 'life', pinned: true });
    const { text } = assembleSystemPrompt(cortex, { budgetTokens: 4000, recall: '' });
    // 非工程模式：work 道整段不出现（这是「不串味」的硬证据）
    assert.match(text, /把桌上的纸归位/);
    assert.doesNotMatch(text, /修桥的称呼闸/, '非工程模式不该注入 work 道');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── case-04 封存缺口：归档的不该裸奔在默认召回里 ────────────────────────
test('case-04 sealed gap：归档后默认召回看不到，显式 includeArchived 才看得到', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({ text: '这段记忆要封存：旧网关的备用密码是 1234。', explicit: true });
    cortex.forget({ traceId: written.trace.id, mode: 'archive' });
    const normal = cortex.search('备用密码', { limit: 10 });
    assert.equal(normal.items.some((item) => item.id === written.trace.id), false, '归档的不能出现在默认召回');
    const withArchived = cortex.search('备用密码', { limit: 10, includeArchived: true });
    assert.equal(withArchived.items.some((item) => item.id === written.trace.id), true, '显式要看归档时应该给');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('case-04b sealed gap：删除（不是归档）之后彻底搜不到', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({ text: '这条要彻底删掉：临时口令是 9999。', explicit: true });
    cortex.forget({ traceId: written.trace.id, mode: 'delete' });
    const normal = cortex.search('临时口令', { limit: 10 });
    const archived = cortex.search('临时口令', { limit: 10, includeArchived: true });
    assert.equal(normal.items.some((item) => item.id === written.trace.id), false);
    assert.equal(archived.items.some((item) => item.id === written.trace.id), false);
    assert.equal(cortex.get(written.trace.id), null);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
