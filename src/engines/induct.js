import { suggestSkillsFromTraces } from './skills.js';

/**
 * Turn repeated tagged episodes into *candidate* skills. Nothing becomes active
 * automatically; approval/promotion stays explicit.
 */
export function induceSkills({ traces, skills, scopeId = 'global', minSupport = 3, limit = 3 } = {}) {
  if (!traces || !skills) throw new Error('skill induction needs traces and skills');
  const recent = traces.list({ scopeId, state: 'active', limit: 300 });
  // 2026-12-05 夜：原来是「先截断(limit)再去重」—— 排在前面的往往是**已存在**的技能，
  // 于是新技能永远轮不到（实测：5 条建议里前 3 条都已存在，新建 0 条）。
  // 改成多取候选，去重后再数满 limit 个才停。
  const suggestions = suggestSkillsFromTraces(recent, { minSupport, max: Math.max(limit * 4, limit) });
  const created = [];
  for (const suggestion of suggestions) {
    if (created.length >= limit) break;
    const existing = skills.findByName(scopeId, suggestion.name);
    if (existing) continue;
    const skill = skills.create({
      scopeId,
      name: suggestion.name,
      intent: suggestion.intent,
      steps: suggestion.steps,
      preconditions: suggestion.preconditions,
      contraindications: suggestion.contraindications,
      sourceTraceIds: suggestion.sourceTraceIds,
      state: 'candidate',
    });
    created.push(skill);
  }
  return { suggestions, created, count: created.length };
}
