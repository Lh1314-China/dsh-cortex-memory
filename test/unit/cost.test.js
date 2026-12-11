import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLlmAdapter } from '../../src/llm/adapter.js';
import { createCortex } from '../../src/service/cortex.js';
import { createCostRepository } from '../../src/store/repositories/cost.js';

const silent = { warn() {}, info() {}, error() {} };

/** Minimal host: one text chunk, optional usage chunk, then finish. */
function fakeHost({ text = 'hello', usage = { inputTokens: 12, outputTokens: 8, totalTokens: 20 }, error = null } = {}) {
  return {
    get(name) {
      if (name === 'llm') {
        return {
          async *stream() {
            if (error) throw error;
            if (text) yield { type: 'text-delta', text };
            if (usage) yield { type: 'usage', usage };
            yield { type: 'finish', reason: { kind: 'stop' } };
          },
        };
      }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'test-provider', model: 'test-model' }) };
      if (name === 'agents') return { currentInitiator: () => ({ session: { id: 's1' } }) };
      return null;
    },
  };
}

function makeCortex({ host = {}, cost = undefined } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-cost-'));
  const adapter = createLlmAdapter({ ctx: fakeHost(host), logger: silent, cost: cost ?? null });
  const cortex = createCortex({
    config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite'), scope: 'global' },
    llm: adapter,
    logger: silent,
  });
  const cleanup = () => {
    try { cortex.close(); } catch { /* best effort */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  };
  return { adapter, cortex, cleanup };
}

test('host usage is recorded as truth (source=host, tokens match usage)', async () => {
  const { adapter, cortex, cleanup } = makeCortex();
  try {
    const text = await adapter.complete({ system: 'sys', prompt: 'p', purpose: 'cortex-qa' });
    assert.equal(text, 'hello');
    const status = cortex.cost.status();
    assert.equal(status.today.calls, 1);
    const row = status.recent[0];
    assert.equal(row.source, 'host');
    assert.equal(row.purpose, 'cortex-qa');
    assert.equal(row.provider, 'test-provider');
    assert.equal(row.model, 'test-model');
    assert.equal(row.inputTokens, 12);
    assert.equal(row.outputTokens, 8);
    assert.equal(row.totalTokens, 20);
    assert.equal(row.estimatedTokens, null);
    assert.equal(row.ok, true);
    assert.equal(row.errorCode, null);
  } finally {
    cleanup();
  }
});

test('missing host usage is recorded as estimated, never as truth', async () => {
  const { adapter, cortex, cleanup } = makeCortex({ host: { usage: null } });
  try {
    const text = await adapter.complete({ prompt: '一段需要估算 token 的提示词', purpose: 'cortex-facts' });
    assert.equal(text, 'hello');
    const row = cortex.cost.status().recent[0];
    assert.equal(row.source, 'estimated');
    assert.equal(row.inputTokens, null);
    assert.equal(row.outputTokens, null);
    assert.equal(row.totalTokens, null);
    assert.ok(row.estimatedTokens > 0, 'estimate must be stored separately');
    // The estimate must not be smuggled into the truth columns.
    assert.notEqual(row.totalTokens, row.estimatedTokens);
  } finally {
    cleanup();
  }
});

test('failed calls are recorded with ok=0 and an error_code without changing fail-open behaviour', async () => {
  const error = Object.assign(new Error('rate limited'), { status: 429 });
  const { adapter, cortex, cleanup } = makeCortex({ host: { error } });
  try {
    let reason = null;
    const text = await adapter.complete({ prompt: 'p', purpose: 'cortex-consolidate', onReason: (value) => { reason = value; } });
    // Existing adapter contract: fail-open (null), the original failure is
    // surfaced to the caller through lastFailure()/onReason, not rethrown.
    assert.equal(text, null);
    assert.equal(reason, 'exception');
    assert.equal(adapter.lastFailure(), 'exception');
    const row = cortex.cost.status().recent[0];
    assert.equal(row.ok, false);
    assert.equal(row.errorCode, 'HTTP_429');
    assert.equal(row.purpose, 'cortex-consolidate');
    assert.equal(row.source, 'estimated');
  } finally {
    cleanup();
  }
});

test('cost.enabled=false skips the ledger entirely (no rows, no INSERT prepared)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cortex-cost-off-'));
  const adapter = createLlmAdapter({ ctx: fakeHost(), logger: silent });
  const cortex = createCortex({
    config: { dataRoot: dir, dbFile: path.join(dir, 'cortex.sqlite'), cost: { enabled: false } },
    llm: adapter,
    logger: silent,
  });
  try {
    assert.equal(await adapter.complete({ prompt: 'p' }), 'hello');
    assert.equal(await adapter.complete({ prompt: 'p2' }), 'hello');
    assert.equal(cortex.cost.health().rows, 0);
    assert.equal(cortex.cost.status().today.calls, 0);
  } finally {
    try { cortex.close(); } catch { /* best effort */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 25 });
  }

  // Repo-level proof: with enabled=false, not even a statement is prepared.
  const prepared = [];
  const db = {
    prepare(sql) {
      prepared.push(sql);
      return { run() { throw new Error('must not write when disabled'); } };
    },
  };
  const repo = createCostRepository({ db, config: { cost: { enabled: false } }, logger: silent });
  const stub = createLlmAdapter({ ctx: fakeHost(), logger: silent });
  stub.attachCost(repo);
  assert.equal(await stub.complete({ prompt: 'p' }), 'hello');
  assert.deepEqual(prepared, []);
});

test('a broken ledger db cannot break the main call and warns only once', async () => {
  const warnings = [];
  const logger = { warn(message) { warnings.push(message); }, info() {}, error() {} };
  const db = {
    prepare() {
      return {
        run() { throw new Error('disk full'); },
      };
    },
  };
  const repo = createCostRepository({ db, config: { cost: { enabled: true } }, logger });
  const adapter = createLlmAdapter({ ctx: fakeHost(), logger: silent });
  adapter.attachCost(repo);

  const text = await adapter.complete({ prompt: 'p', purpose: 'cortex-summary' });
  assert.equal(text, 'hello');
  assert.ok(repo.health().writeFailures >= 1);
  assert.equal(warnings.length, 1, 'write failure should be warned exactly once');

  // A second call still succeeds and still does not spam the log.
  assert.equal(await adapter.complete({ prompt: 'p2' }), 'hello');
  assert.equal(warnings.length, 1);
  assert.ok(repo.health().writeFailures >= 2);
});

test('record() treats a missing ok flag as failure, not success (Yan P1-7)', async () => {
  const { cortex, cleanup } = makeCortex();
  try {
    const now = Date.now();
    const row = cortex.cost.record({
      at: now,
      purpose: 'cortex-no-ok',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    assert.equal(row.source, 'host');
    const unspecified = cortex.cost.status().recent[0];
    assert.equal(unspecified.purpose, 'cortex-no-ok');
    assert.equal(unspecified.ok, false, 'an unspecified ok must never be recorded as success');

    const explicit = cortex.cost.record({
      at: now + 1,
      purpose: 'cortex-explicit-ok',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      ok: true,
    });
    assert.ok(explicit.id > 0);
    assert.equal(cortex.cost.status().recent[0].ok, true);
  } finally {
    cleanup();
  }
});
