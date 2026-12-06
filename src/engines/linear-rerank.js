// 线性重排：候选级特征 + 冻结模型。
// 训练数据生成：审计/lab/rerank-dataset-100.mjs；融合权重复用 source-weights.js。
// 训练口径：审计/lab/rerank-dataset-100.mjs（每查询内 z-score，再按训练 mean/std 标准化）。
import { LINEAR_RERANK_MODEL as MODEL } from './linear-rerank-model.js';
import { SOURCE_WEIGHT } from './source-weights.js';

const K = 20;
const KINDS = ['utterance', 'decision', 'reflection', 'observation', 'promise', 'preference', 'identity', 'other'];
// 模型只建模这 8 类；milestone/lesson/instruction/task 与训练时一样落到全 0 one-hot。
// 这不是数据丢类，而是模型 features 本来只有 8 个 kind 槽位。
const AUTHORS = ['self', 'captured', 'imported', 'derived', 'subbrain', 'other'];
const LAYERS = ['L0', 'L2', 'L5'];

function inv(rank) {
  const r = Number(rank) || 0;
  return r > 0 ? 1 / (1 + r) : 0;
}
function finite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function log1p(value) {
  return Math.log1p(Math.max(0, finite(value)));
}
function rawFusion(candidate) {
  let sum = 0;
  for (const source of candidate.sources ?? []) {
    const weight = finite(source.weight ?? SOURCE_WEIGHT[source.name] ?? 1, 1);
    const rank = finite(source.rank);
    if (rank > 0) sum += weight / (K + rank);
  }
  return sum;
}

function features(candidate, queryTokens, maxFusion, now) {
  const sources = candidate.sources ?? [];
  const byName = {};
  for (const source of sources) byName[source.name] = finite(source.rank);
  const trace = candidate.trace ?? {};
  const text = String(candidate.text ?? '');
  const title = String(trace.title ?? candidate.title ?? '');
  const textTokens = candidate.tokenSet ?? new Set();
  let shared = 0;
  for (const token of queryTokens ?? []) if (textTokens.has(token)) shared += 1;
  const recordedAt = trace.recordedAt ?? candidate.recordedAt;
  const recorded = recordedAt ? Date.parse(recordedAt) : NaN;
  const daysOld = Number.isFinite(recorded) ? Math.max(0, (now - recorded) / 86_400_000) : 999;
  const kind = String(trace.kind ?? candidate.kind ?? 'unknown');
  const author = String(trace.authorKind ?? 'other');
  const layer = String(candidate.layer ?? 'L2');
  const out = {
    fusionNorm: maxFusion > 0 ? rawFusion(candidate) / maxFusion : 0,
    match: finite(candidate.match),
    importance: finite(candidate.importance),
    confidence: finite(candidate.confidence),
    sourceCount: sources.length,
    ftsInv: inv(byName.fts),
    softFtsInv: inv(byName['fts-soft']),
    vectorInv: inv(byName.vector),
    graphInv: inv(byName.graph),
    recentInv: inv(byName.recent),
    expandInv: inv(byName.expand),
    hasFts: byName.fts ? 1 : 0,
    hasVector: byName.vector ? 1 : 0,
    hasGraph: byName.graph ? 1 : 0,
    hasRecent: byName.recent ? 1 : 0,
    hasExpand: byName.expand ? 1 : 0,
    queryCoverage: queryTokens && queryTokens.size ? shared / queryTokens.size : 0,
    sharedTokens: shared,
    logTitle: log1p(title.length),
    logText: log1p(text.length),
    logDays: log1p(daysOld),
    retired: candidate.retired ? 1 : 0,
    attachments: finite(candidate.attachments),
  };
  for (const k of KINDS) out[`kind_${k}`] = kind === k ? 1 : 0;
  for (const a of AUTHORS) out[`author_${a}`] = author === a ? 1 : 0;
  for (const l of LAYERS) out[`layer_${l}`] = layer === l ? 1 : 0;
  return out;
}

export function linearRerank(candidates, queryTokens, { maxFusion = null, now = Date.now() } = {}) {
  if (!Array.isArray(candidates) || candidates.length < 2) return candidates;
  const max = maxFusion ?? Math.max(1e-9, ...candidates.map(rawFusion));
  const names = MODEL.features;
  const rows = candidates.map((candidate) => features(candidate, queryTokens, max, now));
  // 每查询内 z-score（与训练脚本一致）
  const rawMean = new Array(names.length).fill(0);
  const rawStd = new Array(names.length).fill(0);
  for (let j = 0; j < names.length; j += 1) {
    const values = rows.map((row) => Number(row[names[j]]) || 0);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    rawMean[j] = mean;
    rawStd[j] = Math.sqrt(variance);
  }
  const scored = candidates.map((candidate, index) => {
    let score = 0;
    for (let j = 0; j < names.length; j += 1) {
      const raw = finite(rows[index][names[j]]);
      const z = rawStd[j] > 1e-9 ? (raw - rawMean[j]) / rawStd[j] : 0;
      const std = finite(MODEL.std[j], 1) || 1;
      const weight = finite(MODEL.weights[j]);
      score += ((z - finite(MODEL.mean[j])) / (std > 1e-9 ? std : 1)) * weight;
    }
    return { candidate, score: Number.isFinite(score) ? score : 0, index };
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((row) => row.candidate);
}
