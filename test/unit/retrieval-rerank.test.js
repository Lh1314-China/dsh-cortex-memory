import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase, migrate, closeDatabase } from '../../src/store/database.js';
import { createEventRepository } from '../../src/store/repositories/events.js';
import { createTraceRepository } from '../../src/store/repositories/traces.js';
import { createRetrievalEngine } from '../../src/engines/retrieve.js';

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-rerank-'));
  const { db } = openDatabase({ dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite') });
  migrate(db);
  const events = createEventRepository(db);
  const traces = createTraceRepository(db);
  return { dir, db, events, traces };
}

function addTrace(events, traces, text, title) {
  const event = events.append({ kind: 'observation', payload: { text } });
  return traces.insert({
    eventId: event.id,
    scopeId: 'global',
    kind: 'observation',
    title,
    content: text,
    importance: 0.7,
    recordedAt: '2026-12-05T00:00:00.000Z',
    validAt: '2026-12-05T00:00:00.000Z',
  });
}

test('optional deep rerank reorders the final items and records its own trace', async () => {
  const { dir, db, events, traces } = setup();
  try {
    addTrace(events, traces, '米饭是主食。', '主食');
    addTrace(events, traces, '插件今天修好了。', '插件');
    addTrace(events, traces, '晚上一起听歌。', '听歌');
    addTrace(events, traces, '明天要早起。', '早起');

    let captured = [];
    const reranker = {
      model: 'fake-cross-encoder',
      async rerank(query, docs) {
        captured = docs;
        return docs.map((_, index) => ({ index: docs.length - 1 - index, score: 1 }));
      },
    };
    const engine = createRetrievalEngine({
      traces,
      vector: { searchAsync: async () => [] },
      reranker,
      config: { resultLimit: 3, contextBudget: 2000 },
    });
    const result = await engine.searchAsync('今天做了什么', { limit: 3, rerank: true });

    assert.ok(captured.length >= 3, 'reranker must receive the deep candidate list');
    assert.equal(result.items.length, 3);
    assert.equal(result.trace.rerank.ok, true);
    assert.equal(result.trace.rerank.model, 'fake-cross-encoder');
    assert.equal(result.items[0].snippet, captured[captured.length - 1], 'the first final item must be the last rerank doc');
    assert.equal(result.budget.total, 2000, 'HTTP deep rerank must keep the user budget total');
    assert.ok(result.budget.used <= result.budget.total);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deep rerank is fail-open and reports ok:false', async () => {
  const { dir, db, events, traces } = setup();
  try {
    addTrace(events, traces, '米饭是主食。', '主食');
    addTrace(events, traces, '插件今天修好了。', '插件');
    addTrace(events, traces, '晚上一起听歌。', '听歌');
    const reranker = {
      model: 'broken-reranker',
      async rerank() { throw new Error('reranker down'); },
    };
    const engine = createRetrievalEngine({
      traces,
      vector: { searchAsync: async () => [] },
      reranker,
      config: { resultLimit: 3, contextBudget: 2000 },
    });
    const result = await engine.searchAsync('今天做了什么', { limit: 3, rerank: true });
    assert.equal(result.items.length, 3);
    assert.equal(result.trace.rerank.ok, false);
    assert.match(String(result.trace.rerank.error), /reranker down/);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rerank is off by default even when a reranker is configured', async () => {
  const { dir, db, events, traces } = setup();
  try {
    for (let i = 0; i < 16; i += 1) {
      addTrace(events, traces, `第${i}条记忆：今天做了第${i}件事。`, `第${i}条`);
    }
    const reranker = { model: 'fake', async rerank() { throw new Error('must not be called'); } };
    const engine = createRetrievalEngine({
      traces,
      vector: { searchAsync: async () => [] },
      reranker,
      config: { resultLimit: 20, contextBudget: 2000 },
    });
    const result = await engine.searchAsync('今天做了什么', { limit: 20 });
    assert.equal(result.items.length >= 12, true, 'must have enough candidates to make the default-off test meaningful');
    assert.equal(result.trace.rerank, undefined);
    assert.equal(result.trace.linearRerank, null);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('optional linear rerank keeps a unique set and reports its trace', async () => {
  const { dir, db, events, traces } = setup();
  try {
    for (let i = 0; i < 16; i += 1) {
      addTrace(events, traces, `第${i}条记忆：今天做了第${i}件事。`, `第${i}条`);
    }
    const engine = createRetrievalEngine({
      traces,
      vector: { searchAsync: async () => [] },
      config: { resultLimit: 5, contextBudget: 40, linearRerank: true, linearRerankBudget: 8000, linearRerankMin: 3 },
    });
    const result = await engine.searchAsync('今天做了什么', { limit: 5 });
    assert.ok(result.items.length > 0 && result.items.length <= 5);
    assert.equal(new Set(result.items.map((item) => item.id)).size, result.items.length);
    assert.equal(result.trace.linearRerank?.ok, true);
    assert.ok(result.trace.linearRerank.candidates >= 5);
    assert.ok(result.budget.used <= result.budget.total, 'deep rerank must stay inside the requested budget');
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('per-call deep enables linear rerank even when config is off', async () => {
  const { dir, db, events, traces } = setup();
  try {
    for (let i = 0; i < 16; i += 1) {
      addTrace(events, traces, `第${i}条记忆：今天做了第${i}件事。`, `第${i}条`);
    }
    const engine = createRetrievalEngine({
      traces,
      vector: { searchAsync: async () => [] },
      config: { resultLimit: 5, contextBudget: 2000, linearRerankBudget: 8000, linearRerankMin: 3 },
    });
    const result = await engine.searchAsync('今天做了什么', { limit: 5, linearRerank: true });
    assert.equal(result.items.length, 5);
    assert.equal(result.trace.linearRerank?.ok, true);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('linear rerank with limit below min reports skipped, not silent fallback', async () => {
  const { dir, db, events, traces } = setup();
  try {
    for (let i = 0; i < 16; i += 1) {
      addTrace(events, traces, `第${i}条记忆：今天做了第${i}件事。`, `第${i}条`);
    }
    const engine = createRetrievalEngine({
      traces,
      vector: { searchAsync: async () => [] },
      config: { resultLimit: 5, contextBudget: 2000, linearRerank: true, linearRerankMin: 12 },
    });
    const result = await engine.searchAsync('今天做了什么', { limit: 5 });
    assert.equal(result.trace.linearRerank?.ok, false);
    assert.equal(result.trace.linearRerank?.reason, 'limit-below-min');
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('linear rerank with too-small budget returns zero and not ok', async () => {
  const { dir, db, events, traces } = setup();
  try {
    for (let i = 0; i < 16; i += 1) {
      addTrace(events, traces, `第${i}条记忆：今天做了第${i}件事。`, `第${i}条`);
    }
    const engine = createRetrievalEngine({
      traces,
      vector: { searchAsync: async () => [] },
      config: { resultLimit: 5, contextBudget: 10, linearRerank: true, linearRerankBudget: 16000, linearRerankMin: 3 },
    });
    const result = await engine.searchAsync('今天做了什么', { limit: 5 });
    assert.equal(result.items.length, 0);
    assert.equal(result.trace.linearRerank?.ok, false);
    assert.equal(result.trace.linearRerank?.reason, 'budget');
    assert.equal(result.budget.used, 0);
    assert.equal(result.budget.total, 10);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('linearRerank:false overrides config true', async () => {
  const { dir, db, events, traces } = setup();
  try {
    for (let i = 0; i < 16; i += 1) {
      addTrace(events, traces, `第${i}条记忆：今天做了第${i}件事。`, `第${i}条`);
    }
    const engine = createRetrievalEngine({
      traces,
      vector: { searchAsync: async () => [] },
      config: { resultLimit: 5, contextBudget: 2000, linearRerank: true, linearRerankMin: 3 },
    });
    const result = await engine.searchAsync('今天做了什么', { limit: 5, linearRerank: false });
    assert.equal(result.trace.linearRerank, null);
    assert.equal(result.items.length, 5);
  } finally {
    closeDatabase(db);
    rmSync(dir, { recursive: true, force: true });
  }
});
