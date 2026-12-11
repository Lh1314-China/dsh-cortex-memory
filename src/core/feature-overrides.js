import fs from 'node:fs';
import path from 'node:path';

// 2026-12-05 夜：补上 'autoSkills' —— 12-03 写进历史的那个 key 从来不在白名单里，
// 于是覆盖从写进去那天起就没生效过（配置里 0 处代码引用）。
export const OVERRIDE_KEYS = Object.freeze(['llm', 'rerank', 'capture', 'recall', 'reflect', 'growth', 'graph', 'vector', 'vectorAnn', 'vectorAnnExternal', 'attachmentReader', 'autoFacts', 'autoDiary', 'autoDream', 'autoSleep', 'autoFeeling', 'autoEvolve', 'aiOnlyLife', 'autoGraphCandidates', 'aiEdgeReview', 'webSearch', 'llmFacts', 'consolidateOnSleep', 'consolidateOnTick', 'tieredRecall', 'autoSkills']);
const FILE = 'feature-overrides.json';
const MAX_HISTORY = 20;

export function overridesPath(dataRoot) {
  return path.join(path.resolve(String(dataRoot ?? '.')), FILE);
}

// 2026-12-11 C 组（淬审查 P1）：文件坏掉时以前静默失效——可能悄悄打开/关闭安全开关。
// 读取仍是「失败就退回默认」（不能因为配置坏了就不启动），但错误要留下出口给 /health。
let lastReadError = null;
export function overridesReadError() {
  return lastReadError;
}

export function readOverrides(dataRoot) {
  const file = overridesPath(dataRoot);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    lastReadError = null;
    if (!parsed || typeof parsed !== 'object') return { version: 1, current: {}, history: [] };
    return {
      version: 1,
      current: parsed.current && typeof parsed.current === 'object' ? parsed.current : {},
      history: Array.isArray(parsed.history) ? parsed.history : [],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // ENOENT = 还没建过这个文件，属于正常状态，不算错误。
    lastReadError = /ENOENT/.test(message) ? null : { file, error: message };
    return { version: 1, current: {}, history: [] };
  }
}

export function loadFeatureOverrides(config = {}) {
  const dataRoot = config.dataRoot ?? path.join(process.env.DSH_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh'), 'cortex-memory');
  return readOverrides(dataRoot).current;
}

export function effectiveFeatures(config = {}) {
  const overrides = loadFeatureOverrides(config);
  const features = { ...(config.features ?? {}) };
  for (const key of ['llm', 'capture', 'recall', 'reflect', 'growth', 'graph', 'vector', 'vectorAnn', 'vectorAnnExternal', 'attachmentReader', 'autoFacts', 'autoDiary', 'autoDream', 'autoSleep', 'autoFeeling', 'autoEvolve', 'aiOnlyLife', 'autoGraphCandidates', 'aiEdgeReview', 'webSearch', 'llmFacts', 'consolidateOnSleep', 'consolidateOnTick', 'tieredRecall']) {
    if (typeof overrides[key] === 'boolean') features[key] = overrides[key];
  }
  if (typeof overrides.rerank === 'boolean') features.rerank = overrides.rerank;
  return { features, overrides };
}

export function writeOverride(dataRoot, key, value) {
  if (!OVERRIDE_KEYS.includes(key)) throw new Error(`override key not allowed: ${key}`);
  if (typeof value !== 'boolean') throw new Error('override value must be boolean');
  const file = overridesPath(dataRoot);
  const state = readOverrides(dataRoot);
  const from = state.current[key] ?? null;
  state.current = { ...state.current, [key]: value };
  state.history = [...state.history, { at: new Date().toISOString(), key, from, to: value }].slice(-MAX_HISTORY);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
  return { file, key, from, to: value, current: state.current };
}

export function rollbackOverride(dataRoot) {
  const file = overridesPath(dataRoot);
  const state = readOverrides(dataRoot);
  const last = state.history.at(-1);
  if (!last || !OVERRIDE_KEYS.includes(last.key)) return { rolledBack: false, reason: 'no-history' };
  state.current = { ...state.current };
  if (last.from === null) delete state.current[last.key];
  else state.current[last.key] = last.from;
  state.history = state.history.slice(0, -1);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
  return { rolledBack: true, key: last.key, value: state.current[last.key] ?? null, current: state.current };
}
