// 2026-12-11（⑥ 前缀缓存友好）：稳定段必须在易变段之前。
// 实测依据：改序前「只改情绪」时公共前缀约 54.6%（无准则样本）/ 62.1%（有准则样本），
// 改序后稳定段（叙事/准则/关系/技能）整体落在前缀里，情绪之后的段才失效。
// 这个测试只钉顺序，不钉字数 —— 字数随内容变，顺序是结构。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';
import { assembleSystemPrompt } from '../../src/prompt/assemble.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-order-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') } });
  return { dir, cortex };
}

test('稳定段排在「当前自我状态」之前', () => {
  const { dir, cortex } = setup();
  try {
    cortex.playbook.add({ title: '护栏', body: '自己处理；四类先问。', tags: ['护栏'] });
    const { text } = assembleSystemPrompt(cortex, { budgetTokens: 4000, recall: '' });
    const identity = text.indexOf('## 自我叙事（长期）');
    const playbook = text.indexOf('## 工作准则（L1.5，可过期）');
    const mood = text.indexOf('## 当前自我状态');
    assert.ok(identity >= 0 && playbook >= 0 && mood >= 0, '三段都应该在');
    assert.ok(identity < playbook, '叙事在准则之前');
    assert.ok(playbook < mood, '准则（稳定）必须在自我状态（易变）之前');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
