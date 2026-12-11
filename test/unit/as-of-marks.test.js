// 2026-12-11（② 过期标注）：as_of 不能只给原始日期，要把「已过期」「有争议」说出来。
// 注意：过期的事实仍然返回（历史是有价值的），只是必须带标记。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCortex } from '../../src/service/cortex.js';
import { createToolDefinitions } from '../../src/tools/definitions.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-asof-'));
  const cortex = createCortex({ config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') } });
  cortex.write({
    text: '旧网关的地址是 10.0.0.8。',
    explicit: true,
    facts: [{ subject: '网关', predicate: '地址', objectLiteral: '10.0.0.8' }],
  });
  const tools = createToolDefinitions(cortex);
  const asOf = tools.find((tool) => tool.name === 'cortex_as_of');
  return { dir, cortex, asOf };
}

test('有效期内的事实不带过期标记', async () => {
  const { dir, cortex, asOf } = setup();
  try {
    const out = await asOf.execute({ subject: '网关', mode: 'associative' });
    assert.match(out.text, /10\.0\.0\.8/);
    assert.doesNotMatch(out.text, /已过期/);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('valid_to 已过：仍然返回，但标〔已过期〕', async () => {
  const { dir, cortex, asOf } = setup();
  try {
    const past = new Date(Date.now() - 86_400_000).toISOString();
    cortex.db.prepare("UPDATE facts SET valid_to = ? WHERE predicate = '地址'").run(past);
    const out = await asOf.execute({ subject: '网关', mode: 'associative' });
    assert.match(out.text, /10\.0\.0\.8/, '过期事实仍要返回（历史有价值）');
    assert.match(out.text, /已过期/);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('有争议的事实：标〔有争议，未定〕', async () => {
  const { dir, cortex, asOf } = setup();
  try {
    cortex.db.prepare("UPDATE facts SET status = 'disputed' WHERE predicate = '地址'").run();
    const out = await asOf.execute({ subject: '网关', mode: 'associative' });
    assert.match(out.text, /有争议，未定/);
  } finally {
    cortex.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
