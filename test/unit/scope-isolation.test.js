// 2026-12-11（⑦ 场景隔离核查）：cortex 的 scope 是硬隔离还是只有名字？
// 写两个 scope，各自检索，确认互不串味；再确认「不给 scope」时落到配置的默认 scope。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-scope-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite'), scope: 'global' } });
  return { dir, cortex };
}

test('两个 scope 各自检索，互不串味', () => {
  const { dir, cortex } = setup();
  try {
    const alpha = cortex.write({ text: 'alpha 项目的部署密码在保险箱里。', scopeId: 'alpha', explicit: true });
    const beta = cortex.write({ text: 'beta 项目的部署密码在抽屉里。', scopeId: 'beta', explicit: true });
    const alphaHits = cortex.search('部署密码', { scopeId: 'alpha', limit: 10 });
    const betaHits = cortex.search('部署密码', { scopeId: 'beta', limit: 10 });
    const alphaIds = alphaHits.items.map((item) => item.id);
    const betaIds = betaHits.items.map((item) => item.id);
    assert.ok(alphaIds.includes(alpha.trace.id), 'alpha 应该搜得到自己的');
    assert.ok(!alphaIds.includes(beta.trace.id), 'alpha 不该搜到 beta 的');
    assert.ok(betaIds.includes(beta.trace.id), 'beta 应该搜得到自己的');
    assert.ok(!betaIds.includes(alpha.trace.id), 'beta 不该搜到 alpha 的');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('不给 scope 时落到配置默认 scope（不会跨 scope 兜底）', () => {
  const { dir, cortex } = setup();
  try {
    cortex.write({ text: 'alpha 项目里的一条普通记忆。', scopeId: 'alpha', explicit: true });
    const def = cortex.search('普通记忆', { limit: 10 });
    assert.equal(def.scopeId, 'global');
    assert.equal(def.items.length, 0, '默认 scope 下不该看到 alpha 的记忆');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同一 scope 下的事实也按 scope 隔离', () => {
  const { dir, cortex } = setup();
  try {
    cortex.write({ text: 'alpha 的负责人是甲。', scopeId: 'alpha', explicit: true });
    cortex.write({ text: 'beta 的负责人是乙。', scopeId: 'beta', explicit: true });
    const alphaFacts = cortex.asOf({ subject: '负责人', scopeId: 'alpha' });
    const betaFacts = cortex.asOf({ subject: '负责人', scopeId: 'beta' });
    const alphaText = JSON.stringify(alphaFacts);
    const betaText = JSON.stringify(betaFacts);
    assert.ok(!alphaText.includes('乙'), 'alpha 的事实里不该出现 beta 的值');
    assert.ok(!betaText.includes('甲'), 'beta 的事实里不该出现 alpha 的值');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
