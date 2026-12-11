#!/usr/bin/env node
/**
 * 统一评测入口（检索层，零模型调用）。
 *
 * 为什么单独一个入口：`bench/locomo.js` 和 `bench/longmemeval.js` 只是适配器，
 * `bench/semantic-cn.js` 是 12 条受控探针。它们各自都能算 recall，但没有一个
 * 「一条命令 + 一份可复现 JSON」的东西，外人问『你们多少分』时拿不出来。
 * 这个脚本就是那个东西：
 *
 *   node bench/e2e.mjs                                 默认合成集（1000 条 / 60 查询）
 *   node bench/e2e.mjs --dataset=synthetic --count=2000 --queries=200
 *   node bench/e2e.mjs --dataset=locomo --path=locomo10.json
 *   node bench/e2e.mjs --dataset=longmemeval --path=longmemeval_s.json
 *
 * 它只量检索（recall@k / hit@k / MRR / nDCG + p50/p95 延迟）。端到端问答分数需要
 * 外部模型，本脚本不算——那由 `.github/workflows/bench.yml` 手动触发、结果公开。
 *
 * 输出写到 bench/results/e2e-<dataset>-<timestamp>.json，同时打印摘要。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCortex } from '../src/service/cortex.js';
import { evaluateQueries, percentile } from './metrics.js';
import { generateSynthetic } from './synthetic.js';
import { evaluateLoCoMoRetrieval } from './locomo.js';
import { evaluateLongMemEvalRetrieval } from './longmemeval.js';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');

function arg(name, fallback = null) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
}
function flag(name) {
  return process.argv.includes(`--${name}`);
}

const dataset = arg('dataset', 'synthetic');
const k = Number(arg('k', '10'));
const outDir = join(pluginRoot, 'bench', 'results');
const silent = { warn() {}, info() {}, error() {} };

// 临时库放到系统 temp，不进仓库目录——否则 bench/results/tmp 里的 SQLite
// 会被 files 里的 bench/ 一起打进发布包（0.5.7 踩过一次：包从 373KB 涨到 1.1MB）。
const tempDirs = [];
process.on('exit', () => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

function makeCortex(label) {
  const dir = mkdtempSync(join(os.tmpdir(), `cortex-e2e-${label}-`));
  tempDirs.push(dir);
  return createCortex({
    config: { dataRoot: dir, dbFile: join(dir, 'cortex.sqlite'), scope: 'global' },
    llm: null,
    logger: silent,
  });
}

function summarize(overall, latency) {
  const round = (v) => (v == null ? null : Math.round(v * 100) / 100);
  return {
    ...overall,
    latencyMs: {
      p50: round(percentile(latency, 50)),
      p95: round(percentile(latency, 95)),
      mean: latency.length ? Math.round(latency.reduce((a, b) => a + b, 0) / latency.length) : null,
    },
  };
}

// ---------------------------------------------------------------- synthetic
function runSynthetic() {
  const count = Number(arg('count', '1000'));
  const queryCount = Number(arg('queries', '60'));
  const seed = Number(arg('seed', '42'));
  const tasks = (arg('tasks', 'needle,theme,paraphrase')).split(',').map((s) => s.trim()).filter(Boolean);

  const cortex = makeCortex('syn');
  const results = {};
  try {
    const corpus = generateSynthetic({ count, queries: queryCount, seed, task: 'needle' });
    const idMap = new Map();
    corpus.traces.forEach((trace, index) => {
      const written = cortex.write({
        text: trace.text,
        kind: 'episode',
        title: trace.title,
        tags: trace.tags,
        importance: trace.importance,
        explicit: true,
        operationId: `syn:${index}`,
        now: Date.parse(trace.recordedAt),
      });
      if (written.trace) idMap.set(trace.id, written.trace.id);
    });

    for (const task of tasks) {
      const set = generateSynthetic({ count, queries: queryCount, seed, task });
      const latency = [];
      const rows = set.queries.map((query) => {
        const relevant = (query.relevant ?? []).map((id) => idMap.get(id)).filter(Boolean);
        const started = performance.now();
        const { items } = cortex.search(query.query, { limit: k, budget: 3000 });
        latency.push(performance.now() - started);
        return { items, relevant, type: query.type };
      });
      const overall = evaluateQueries(rows, { k });
      const byType = {};
      for (const row of rows) (byType[row.type] ??= []).push(row);
      results[task] = {
        ...summarize(overall, latency),
        byType: Object.fromEntries(Object.entries(byType).map(([t, list]) => [t, evaluateQueries(list, { k })])),
      };
    }
    return {
      dataset: 'synthetic',
      meta: { count, queries: queryCount, seed, tasks, seedNote: 'deterministic; not a public benchmark' },
      corpus: { traces: idMap.size },
      results,
    };
  } finally {
    try { cortex.close(); } catch { /* best effort */ }
  }
}

// ------------------------------------------------------------------- locomo
function runLocomo() {
  const path = arg('path');
  if (!path) throw new Error('--dataset=locomo needs --path=<locomo json>');
  const samples = JSON.parse(readFileSync(path, 'utf8'));
  const cortex = makeCortex('locomo');
  try {
    const started = performance.now();
    const out = evaluateLoCoMoRetrieval({
      cortex,
      samples: Array.isArray(samples) ? samples : [samples],
      limit: k,
      includeAdversarial: flag('include-adversarial'),
    });
    return {
      dataset: 'locomo',
      meta: { path, k, includeAdversarial: flag('include-adversarial'), retrievalOnly: true },
      corpus: out.built,
      results: { overall: out, elapsedMs: Math.round(performance.now() - started) },
    };
  } finally {
    try { cortex.close(); } catch { /* best effort */ }
  }
}

// ------------------------------------------------------------- longmemeval
function runLongMemEval() {
  const path = arg('path');
  if (!path) throw new Error('--dataset=longmemeval needs --path=<longmemeval json>');
  const samples = JSON.parse(readFileSync(path, 'utf8'));
  const cortex = makeCortex('lme');
  try {
    const started = performance.now();
    const out = evaluateLongMemEvalRetrieval({
      cortex,
      instances: Array.isArray(samples) ? samples : [samples],
      limit: k,
      includeAbstention: flag('include-abstention'),
    });
    return {
      dataset: 'longmemeval',
      meta: { path, k, retrievalOnly: true },
      corpus: out.built ?? null,
      results: { overall: out, elapsedMs: Math.round(performance.now() - started) },
    };
  } finally {
    try { cortex.close(); } catch { /* best effort */ }
  }
}

// -------------------------------------------------------------------- main
const runners = { synthetic: runSynthetic, locomo: runLocomo, longmemeval: runLongMemEval };
const runner = runners[dataset];
if (!runner) {
  console.error(`unknown --dataset=${dataset} (${Object.keys(runners).join('|')})`);
  process.exit(2);
}

const startedAt = new Date();
let report;
try {
  report = runner();
} catch (error) {
  console.error(`evaluation failed: ${error?.message ?? error}`);
  process.exit(1);
}
report.generatedAt = startedAt.toISOString();
report.version = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8')).version;

mkdirSync(outDir, { recursive: true });
const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
const outPath = join(outDir, `e2e-${dataset}-${stamp}.json`);
writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

// --------------------------------------------------------------- 打印摘要
const pct = (value) => (typeof value === 'number' ? `${(value * 100).toFixed(1)}%` : 'n/a');
console.log(`cortex e2e retrieval - ${dataset} - v${report.version}`);
if (dataset === 'synthetic') {
  console.log(`corpus: ${report.corpus.traces} traces, ${report.meta.queries} queries/task, seed ${report.meta.seed}`);
  console.log('');
  console.log('task         n     recall@k  hit@k   MRR     nDCG    p50     p95');
  for (const [task, r] of Object.entries(report.results)) {
    console.log(
      `${task.padEnd(12)} ${String(r.n).padEnd(5)} ${pct(r.recallAtK).padEnd(9)} ${pct(r.hitAtK).padEnd(7)} ` +
      `${r.mrrAtK.toFixed(3).padEnd(7)} ${r.ndcgAtK.toFixed(3).padEnd(7)} ` +
      `${(r.latencyMs.p50 ?? 'n/a') + 'ms'} ${(r.latencyMs.p95 ?? 'n/a') + 'ms'}`,
    );
  }
  if (report.results.paraphrase) {
    console.log('');
    console.log('note: paraphrase recall needs a semantic vector engine (Ollama + bge-m3).');
    console.log('      without one it is 0% by design - the built-in hash vector does not');
    console.log('      know 强化~巩固. That number is truthful, not a regression.');
  }
} else {
  const o = report.results.overall;
  console.log(`corpus: ${o.built?.traces ?? '?'} traces, ${o.built?.evaluated ?? '?'} queries evaluated`);
  console.log(`recall@${k} ${pct(o.recallAtK)} | hit@${k} ${pct(o.hitAtK)} | MRR ${o.mrrAtK?.toFixed(3)} | nDCG ${o.ndcgAtK?.toFixed(3)}`);
}
console.log('');
console.log(`written: ${outPath}`);
console.log('retrieval only - this is NOT an end-to-end QA score.');
