const LATIN = /[a-z0-9_]+/g;
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g;
const STOP_HAN = new Set('的了是在有和与我你他她它们这那就也都一个第条件把被让给对从到为以于及或而且但不没有很可能会吧呢啊'.split(''));

export function tokenList(text) {
  const value = String(text ?? '').toLowerCase();
  const out = [];
  for (const word of value.match(LATIN) ?? []) {
    if (word.length > 1) out.push(word);
  }
  for (const run of value.match(HAN) ?? []) {
    if (run.length === 1) {
      out.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) out.push(run.slice(i, i + 2));
    if (run.length >= 3 && run.length <= 4) out.push(run);
  }
  return out;
}

export function tokens(text) {
  return new Set(tokenList(text));
}

// 2026-12-05 助手：candidateFromTrace 对「每个候选、每次搜索」都重新分词
// （title+content+summary 常常一两千字），CPU profile 里 tokens() 占搜索时间 21%。
// 这里按「身份串」记忆化：同样的输入必然得到同样的 token 集，所以缓存不会改变结果。
// 有界：到上限就整体清空（粗粒度但绝不无界增长）。
// 身份串由调用方给（trace.id + 文本长度）—— 正文被改过时长度几乎必变，缓存自然失效；
// 真的是「等长改写」的极端情况，影响的只是打分里的匹配度微调，不影响召回对象。
const TOKEN_CACHE_LIMIT = 600;
const tokenCache = new Map();

export function tokensCached(identity, text) {
  const key = identity == null ? null : String(identity);
  // 2026-12-05 夜（寒复核指出）：只按 id|长度 做键时，「同 id 同长度改正文」会返回旧 token ——
  // 那不是性能问题，是正确性问题。这里把原文一起存着，命中时比对内容：
  // 比对是 O(n)，但远便宜于重新分词（正则 + 造数组），而且保证绝不返回错的 token 集。
  if (key) {
    const hit = tokenCache.get(key);
    if (hit && hit.text === text) return hit.tokens;
  }
  const value = tokens(text);
  if (key) {
    if (tokenCache.size >= TOKEN_CACHE_LIMIT) tokenCache.clear();
    tokenCache.set(key, { text, tokens: value });
  }
  return value;
}

export function tokensCacheStats() {
  return { size: tokenCache.size, limit: TOKEN_CACHE_LIMIT };
}

export function ftsTokenList(text) {
  // Bigrams preserve phrase specificity; single non-stop CJK chars act as a
  // cheap fuzzy fallback for near-synonyms that share a character (米饭/米饭).
  const out = tokenList(text);
  const value = String(text ?? '');
  for (const run of value.match(HAN) ?? []) {
    for (const ch of run) {
      if (!STOP_HAN.has(ch)) out.push(ch);
    }
  }
  return out;
}

export function ftsText(text, { soft = false } = {}) {
  // FTS5 needs a whitespace-separated token stream; CJK bigrams are built here
  // so the index does not depend on the host locale or a dictionary.
  return (soft ? ftsTokenList(text) : tokenList(text)).join(' ');
}

function quote(token) {
  return `"${String(token).replace(/"/g, '""')}"`;
}

export function buildMatchQuery(query, { mode = 'or', maxTokens = 24, soft = false } = {}) {
  const source = soft ? ftsTokenList(query) : tokenList(query);
  const list = [...new Set(source)].slice(0, soft ? Math.max(maxTokens, 48) : maxTokens);
  if (list.length === 0) return '';
  const joiner = mode === 'and' ? ' AND ' : ' OR ';
  return list.map(quote).join(joiner);
}

export function overlapScore(a, b) {
  const left = typeof a === 'string' ? tokens(a) : a;
  const right = typeof b === 'string' ? tokens(b) : b;
  if (!left || !right || left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / Math.sqrt(left.size * right.size);
}

export function jaccard(a, b) {
  const left = typeof a === 'string' ? tokens(a) : a;
  const right = typeof b === 'string' ? tokens(b) : b;
  if (!left || !right) return 0;
  let intersection = 0;
  let union = left.size + right.size;
  for (const token of left) {
    if (right.has(token)) {
      intersection += 1;
      union -= 1;
    }
  }
  return union === 0 ? 0 : intersection / union;
}

export function truncate(text, max) {
  const value = String(text ?? '');
  if (value.length <= max) return value;
  // 2026-11-29 二修（review复核）：仍按 UTF-16 码元切，和 estimateTokens(value.length) 同一把尺子。
  // 只处理边界：末尾若是孤立高位代理项（\ud83d 之类），丢掉它，别和后面的省略号拼成乱码。
  // 上一版改按码点切，结果 emoji 段预算翻倍（1 emoji = 2 码元 = 1 码点），比乱码更糟。
  let cut = value.slice(0, Math.max(0, max - 1));
  const last = cut.length ? cut.charCodeAt(cut.length - 1) : 0;
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

export function estimateTokens(text) {
  // Mixed CJK/latin heuristic: ~1 token per 1.6 visible characters, floor 1.
  const value = String(text ?? '');
  if (!value) return 0;
  return Math.max(1, Math.ceil(value.length / 1.6));
}
