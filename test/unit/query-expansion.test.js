import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, migrate, closeDatabase } from '../../src/store/database.js';
import { createEventRepository } from '../../src/store/repositories/events.js';
import { createTraceRepository } from '../../src/store/repositories/traces.js';
import { createRetrievalEngine } from '../../src/engines/retrieve.js';
import { expansionVariants } from '../../src/engines/query-expansion.js';

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-expand-'));
  const { db } = openDatabase({ dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') });
  migrate(db);
  const events = createEventRepository(db);
  const traces = createTraceRepository(db);
  return { dir, db, events, traces };
}

function addTrace(events, traces, text, { title = text, importance = 0.8, at = '2026-12-05T00:00:00.000Z' } = {}) {
  const event = events.append({ kind: 'observation', payload: { text } });
  return traces.insert({
    eventId: event.id,
    scopeId: 'global',
    kind: 'observation',
    title,
    content: text,
    importance,
    recordedAt: at,
    validAt: at,
  });
}

test('expansion variants are evidence-based, unique and capped', () => {
  const key = expansionVariants('把密钥保管那块的可信来源检查补上了');
  assert.ok(key.includes('key-vault'));
  assert.ok(key.length <= 8);
  assert.equal(new Set(key).size, key.length, 'variants must be deduped');

  const health = expansionVariants('跑了一次全面体检看看有没有过期或僵尸');
  assert.ok(health.includes('cortex_audit'));

  const many = expansionVariants('密钥 体检 经验库 外援 重启 渠道 人格模板 内部状态');
  assert.equal(many.length, 8, 'a query matching every rule must still cap at 8');
});

test('generic words do not trigger expansion', () => {
  // 情绪链 / 允许 都是真实查询里出现过的误触发源，收紧后必须不再命中。
  assert.deepEqual(expansionVariants('updream 大肥鱼模板 分镜要检查情绪链'), []);
  assert.deepEqual(expansionVariants('允许这件事吗'), []);
  // 但真正带「重启」的查询仍要命中。
  assert.ok(expansionVariants('装完新版本要先重启才能试那个拖拽功能').includes('重启'));
});

test('searchFts mode=and requires every token', () => {
  const { dir, db, events, traces } = setup();
  try {
    addTrace(events, traces, 'key-vault 加 isTrusted', { title: '' });
    addTrace(events, traces, 'key 只在别处出现', { title: 'other-key' });
    addTrace(events, traces, 'vault 只在别处出现', { title: 'other-vault' });

    const orHits = traces.searchFts('key-vault', { limit: 10 });
    const andHits = traces.searchFts('key-vault', { limit: 10, mode: 'and' });
    assert.ok(orHits.length >= 3, 'OR should match key, vault and the phrase');
    assert.equal(andHits.length, 1, 'AND should only match the trace containing both tokens');
    assert.equal(andHits[0].content, 'key-vault 加 isTrusted');
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('retrieval runs each expansion variant as its own AND FTS list', () => {
  const gold = {
    id: 'trc_expand_gold',
    scopeId: 'global',
    kind: 'reflection',
    title: '',
    content: 'key-vault 加 isTrusted',
    summary: '',
    importance: 1,
    confidence: 0.65,
    stability: 2,
    lastAccessAt: '2026-12-06T00:00:00.000Z',
    recordedAt: '2026-12-05T00:00:00.000Z',
    accessCount: 0,
    authorKind: 'self',
    eventId: 'evt_expand_gold',
    state: 'active',
    metadata: {},
  };
  const calls = [];
  const fake = {
    searchFts(query, options = {}) {
      calls.push({ query, options });
      return query === 'key-vault' ? [gold] : [];
    },
    list() { return []; },
    getMany(ids) {
      const out = new Map();
      for (const id of ids) if (id === gold.id) out.set(id, gold);
      return out;
    },
    get(id) { return id === gold.id ? gold : null; },
    update() {},
  };
  const engine = createRetrievalEngine({ traces: fake, config: { contextBudget: 4000, resultLimit: 5 } });
  const result = engine.search('把密钥保管那块的可信来源检查补上了', { limit: 5, budget: 4000 });

  assert.ok(
    calls.some((call) => call.query === 'key-vault' && call.options.mode === 'and'),
    'the key-vault variant must be queried with AND',
  );
  assert.ok(result.trace.expandLists >= 1, 'expansion lists must be reported');
  assert.ok(result.items.some((item) => item.id === gold.id), 'the synonym-only trace must enter the result');
  const hit = result.items.find((item) => item.id === gold.id);
  assert.ok(hit.why.includes('expand#'), 'the hit must credit the expansion source');
});
