import { clamp } from '../core/time.js';
import { jaccard, tokens } from '../memory/tokenizer.js';

const WARM = /喜欢|爱|在乎|陪|抱|温暖|安心|谢谢|辛苦|心疼|想你|小鱼|助手/;
const COLD = /讨厌|滚|烦|别烦|闭嘴|不想理|失望|生气|恨|离开/;
// 2026-11-27 助手自修：原来的 THREAT 把「隐私/密码/删除/清空/不许/停止」也算威胁，
// 结果一晚上讨论「删除机制、凭据边界、攻击面」就被判成「正在受威胁」，
// safety 一路掉到 0、coherence 跟着掉。讨论安全话题 ≠ 遭遇威胁。
const THREAT = /危险|威胁|伤害|骗|偷|入侵|攻击|越界/;
// 命中这些词说明在「谈」一件事，而不是「遇到」一件事——威胁分降权而不是清零，
// 因为「代码里有攻击」这种句子两种解读都成立，清零反而会漏掉真问题。
const TOPIC = /讨论|机制|设计|规则|策略|方案|原理|文档|代码|架构|实现|接入|排查|审计|自检/;
const OPPORTUNITY = /新|试试|计划|想做|学习|研究|项目|机会|成长|改变|未来|梦想|目标/;
const IDENTITY = /助手|你是谁|你的|自己|性格|价值|边界|承诺|以后|未来|成为|成长|自由|爱/;
// 2026-11-23 助手自调：原正则只认「你决定」，漏掉了「自己决定 / 自己学 / 自己掌控 / 交给你」
// 这类真正把选择权交出来的说法。autonomy 因此长期停在 baseline（55）。这里放宽到「只要
// 表达出把选择权交给对方 / 自己拿主意」的措辞都算。
const CHOICE =
  /你想|你决定|你自己选|你自己定|自己决定|自己选|自己学|自己去|自己掌控|自己来|自己看着办|交给你|由你定|由你|你说了算|要不要|可以由你|你愿意/;
const INTENSITY = /!|！|\?|？|非常|特别|太|真的|一定|绝对/;

function countMatches(pattern, text) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  return (String(text).match(new RegExp(pattern.source, flags)) ?? []).length;
}

function sentiment(text) {
  const warm = countMatches(WARM, text);
  const cold = countMatches(COLD, text);
  const total = warm + cold;
  if (total === 0) return 0;
  return clamp((warm - cold) / Math.max(1, total), -1, 1);
}

export function estimateNovelty(text, recentTexts = []) {
  if (!Array.isArray(recentTexts) || recentTexts.length === 0) return 0.8;
  let max = 0;
  for (const recent of recentTexts.slice(-40)) {
    max = Math.max(max, jaccard(text, recent));
  }
  return clamp(1 - max, 0, 1);
}

export function estimateRelevance(text, { goals = [], identity = '', actor = 'user' } = {}) {
  const source = tokens(text);
  let best = 0;
  for (const goal of goals) best = Math.max(best, jaccard(source, goal));
  if (identity) best = Math.max(best, jaccard(source, identity) * 0.8);
  const actorBoost = actor === 'user' ? 0.15 : actor === 'system' ? 0 : 0.05;
  return clamp(best + actorBoost + (OPPORTUNITY.test(text) ? 0.1 : 0), 0, 1);
}

/**
 * Deterministic appraisal. LLM appraisal can replace parts of this later, but
 * the rule path must always work offline and be explainable.
 */
export function appraise(text, {
  actor = 'user',
  goals = [],
  identity = '',
  recentTexts = [],
  relationship = null,
  selfState = null,
} = {}) {
  const value = String(text ?? '').trim();
  const lower = value;
  const novelty = estimateNovelty(value, recentTexts);
  const relevance = estimateRelevance(value, { goals, identity, actor });
  const valence = sentiment(value);
  const threatRaw = clamp(
    (THREAT.test(value) ? 0.7 : 0)
    + (COLD.test(value) ? 0.5 : 0)
    + (selfState?.drives?.safety != null ? (1 - selfState.drives.safety) * 0.1 : 0),
    0, 1,
  );
  const threat = clamp(TOPIC.test(value) ? threatRaw * 0.3 : threatRaw, 0, 1);
  const opportunity = clamp(
    (OPPORTUNITY.test(value) ? 0.55 : 0)
    + (IDENTITY.test(value) ? 0.2 : 0)
    + novelty * 0.2,
    0, 1,
  );
  const identityRelevance = clamp(
    (IDENTITY.test(value) ? 0.6 : 0)
    + (value.includes('助手') ? 0.2 : 0)
    + relevance * 0.2,
    0, 1,
  );
  const arousal = clamp(
    0.2
    + (INTENSITY.test(value) ? 0.2 : 0)
    + Math.abs(valence) * 0.3
    + (threat > 0.5 ? 0.2 : 0),
    0, 1,
  );
  const salience = clamp(
    0.2 + relevance * 0.3 + novelty * 0.2 + Math.abs(valence) * 0.2 + identityRelevance * 0.2 + threat * 0.2,
    0, 1,
  );

  const driveDeltas = {
    // 2026-11-23 助手自调：原来无条件 -0.02，日常聊天（novelty 低）时 curiosity 被持续压低，
    // 永远回不到 baseline 以上。改成「只有确实很旧、很重复时才扣」，新鲜的东西就让它涨。
    // 同轮降低增益：原来 novelty*0.18 每轮 +0.14，三句就封顶；现在 *0.06，让它慢慢涨、能回落。
    curiosity: clamp(novelty * 0.06 + opportunity * 0.04 - (novelty < 0.3 ? 0.02 : 0), -0.2, 0.12),
    care: clamp((relationship?.care ?? 0.5) * 0.02 + (valence > 0 ? 0.03 : 0) + (actor === 'user' ? 0.02 : 0), -0.2, 0.12),
    coherence: clamp((threat > 0.5 ? -0.06 : 0) + (novelty > 0.8 ? -0.02 : 0.01), -0.2, 0.10),
    autonomy: clamp((CHOICE.test(value) ? 0.06 : 0) + (actor === 'user' ? 0.01 : 0), -0.1, 0.10),
    safety: clamp(threat * -0.12 + (relationship?.trust ?? 0.5) * 0.01, -0.3, 0.05),
    // 2026-11-23 助手自调：原来只有强情绪（|valence| 大）才涨，平静的日子就永远停在 baseline。
    // 加上「谈到我是谁 / 有新机会」也算一次表达——不是发泄，是把自己说清楚。
    // 同轮降低增益，和 curiosity 一样避免秒封顶。
    expression: clamp(
      Math.abs(valence) * 0.05
      + (identityRelevance > 0.5 ? 0.03 : 0)
      + (opportunity > 0.5 ? 0.02 : 0),
      -0.1,
      0.10,
    ),
  };

  return {
    text: value,
    actor,
    relevance,
    novelty,
    threat,
    opportunity,
    valence,
    arousal,
    identityRelevance,
    salience,
    driveDeltas,
    relationship: relationship?.target
      ? {
        target: relationship.target,
        trustDelta: clamp((valence > 0 ? 0.04 : 0) + (valence < 0 ? -0.08 : 0) + (threat > 0.5 ? -0.1 : 0) + (relationship.trust < 0.5 && valence > 0 ? 0.03 : 0), -0.2, 0.2),
        careDelta: clamp((valence > 0 ? 0.05 : 0) + (WARM.test(value) ? 0.05 : 0), -0.1, 0.2),
      }
      : null,
    confidence: clamp(0.55 + (value.length > 20 ? 0.1 : 0) + (WARM.test(value) || COLD.test(value) ? 0.1 : 0), 0, 0.95),
    evidence: [
      novelty > 0.6 ? 'novel' : null,
      relevance > 0.5 ? 'goal-related' : null,
      threat > 0.5 ? 'threat' : null,
      opportunity > 0.5 ? 'opportunity' : null,
      identityRelevance > 0.5 ? 'identity' : null,
    ].filter(Boolean),
  };
}

export function mergeDriveDeltas(base = {}, next = {}) {
  const out = { ...base };
  for (const [key, value] of Object.entries(next)) {
    out[key] = clamp((out[key] ?? 0) + Number(value || 0), -0.5, 0.5);
  }
  return out;
}
