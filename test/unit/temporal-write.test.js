// 2026-12-11（⑧ 落笔时的时空状语）：parseTemporal 以前「写好了没接线」。
// 现在写入时把「昨天/上周/2026-11-05」解析成时间窗口存进 metadata.temporal，
// 让记忆同时记住「什么时候记的」和「说的是什么时候」。解析不出来就不存，不编。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-temporal-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') } });
  return { dir, cortex };
}

test('「昨天」被解析成时间窗口存下来', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({ text: '昨天我把旧网关换掉了。', explicit: true });
    const temporal = written.trace.metadata.temporal;
    assert.ok(temporal, '应该解析出时间窗口');
    assert.equal(temporal.label, 'yesterday');
    assert.ok(Date.parse(temporal.from) < Date.parse(temporal.to));
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('具体日期也认', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({ text: '2026-11-05 那天做了迁移。', explicit: true });
    assert.equal(written.trace.metadata.temporal.label, 'date');
    assert.match(written.trace.metadata.temporal.from, /^2026-11-05T/);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('没有时间词就不存 —— 不编', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({ text: '桥的称呼闸已经修好了。', explicit: true });
    assert.equal(written.trace.metadata.temporal, undefined);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('召回结果透传时间窗口', () => {
  const { dir, cortex } = setup();
  try {
    const written = cortex.write({ text: '上周我们决定把桥冻在 1.0.1。', explicit: true });
    const hits = cortex.search('冻在', { limit: 10 });
    const found = hits.items.find((item) => item.id === written.trace.id);
    assert.ok(found);
    assert.equal(found.temporal.label, 'last-week');
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
