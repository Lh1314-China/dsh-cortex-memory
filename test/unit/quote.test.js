// 2026-12-11（⑧ 句子结构）：原话（quote）与转述（text）分开存。
// 关键点：原话要逐字保留、召回时以「」显示；它同样会进提示词，所以要压平换行并限长。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-quote-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') } });
  return { dir, cortex };
}

test('写入时原话进 metadata.quote，转述留在正文', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({
      text: '转述：她说今天要早点休息。',
      quote: '用户：今天就到这吧，我们休息。',
      kind: 'utterance',
      actor: 'user',
      explicit: true,
    });
    assert.equal(written.trace.metadata.quote, '用户：今天就到这吧，我们休息。');
    assert.match(written.trace.content, /转述/);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('召回结果把原话透传给渲染层', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({
      text: '用户表达过想休息。',
      quote: '用户：我们休息吧。',
      kind: 'utterance',
      actor: 'user',
      explicit: true,
    });
    const hits = cortex.search('休息', { limit: 10 });
    const found = hits.items.find((item) => item.id === written.trace.id);
    assert.ok(found, '应该能召回刚写的记忆');
    assert.equal(found.quote, '用户：我们休息吧。');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('没有原话时 quote 为 null —— 不编造', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({ text: '一条没有原话的记忆。', explicit: true });
    const hits = cortex.search('没有原话', { limit: 10 });
    const found = hits.items.find((item) => item.id === written.trace.id);
    assert.equal(found.quote, null);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('原话里的换行被压平、超长被截断（它也会进提示词）', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({
      text: '带换行和超长原话的记忆。',
      quote: '第一行\n第二行\n'.repeat(30),
      explicit: true,
    });
    const quote = written.trace.metadata.quote;
    assert.doesNotMatch(quote, /\n/);
    assert.ok(quote.length <= 2000);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
