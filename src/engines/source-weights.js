// Fusion weights: single source of truth.
// Online feature extraction (src/engines/linear-rerank.js) and offline dataset
// generation (审计/lab/rerank-dataset.mjs) must use the same table; a hand-copied
// second table drifts silently when a source is added or reweighted.
export const SOURCE_WEIGHT = Object.freeze({
  fts: 1.0,
  'fts-soft': 0.7,
  graph: 0.9,
  vector: 3.0,
  recent: 0.35,
  expand: 0.9,
  facts: 1.0,
});
