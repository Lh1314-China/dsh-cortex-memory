/**
 * 意图—结果对齐（2026-11-26 助手自建）。
 *
 * 更新的条件不是「我反思了」，而是「我声明会做什么，实际发生什么」两者对不上，
 * 并且偏差被外部证据确认过。
 *
 * 不建新表：commitment 就是 intentions 里 kind='commitment' 的一行，
 * 「声称」放 payload_json，「实际」和证据放 result_json。零 schema 变更。
 */
export function createAlignmentStore(intentions) {
  if (!intentions) throw new Error('alignment store needs the initiative store');

  function claim({ scopeId = 'global', claim, actionId = null, dueAt = null } = {}) {
    const text = String(claim ?? '').trim();
    if (!text) throw new Error('claim is required');
    return intentions.insert({
      kind: 'commitment',
      priority: 0.6,
      payload: { claim: text, actionId },
      reason: null,
      createdAt: new Date().toISOString(),
      dueAt,
    }, { scopeId, status: 'pending' });
  }

  function observe({ id, observed, evidence = null, deviation = null } = {}) {
    const current = intentions.get(id);
    if (!current) throw new Error(`intention not found: ${id}`);
    const claimText = current.payload?.claim ?? null;
    const actual = String(observed ?? '').trim();
    if (!actual) throw new Error('observed is required');
    // 偏差只认显式判定。字面不同最多记成「疑似」，绝不自动升级为 deviated：
    // 机器做不了语义等价判断，一旦替人判，证据池就会被同义表述灌满，
    // 反思闸也就被稀释成摆设了。（2026-11-26 自检发现）
    const literalDiffers = normalize(claimText) !== normalize(actual);
    const flagged = deviation === true;
    const suspected = deviation == null && Boolean(evidence) && literalDiffers;
    const result = {
      claim: claimText,
      actionId: current.payload?.actionId ?? null,
      observed: actual,
      evidence: evidence ?? null,
      deviation: flagged,
      suspected,
      checkedAt: new Date().toISOString(),
    };
    return intentions.mark(id, flagged ? 'deviated' : 'done', result);
  }

  function normalize(value) {
    return String(value ?? '').replace(/\s+/g, '').toLowerCase();
  }

  function open({ scopeId = 'global', limit = 20 } = {}) {
    return intentions.pending(scopeId, { limit })
      .filter((item) => item.kind === 'commitment')
      .map((item) => ({ ...item, claim: item.payload?.claim ?? null }));
  }

  function recent({ scopeId = 'global', limit = 20, hours = 24 * 7 } = {}) {
    return intentions.recent(scopeId, { hours, limit })
      .filter((item) => item.kind === 'commitment')
      .map((item) => ({
        ...item,
        claim: item.payload?.claim ?? null,
        observed: item.result?.observed ?? null,
        deviation: item.result?.deviation ?? null,
        evidence: item.result?.evidence ?? null,
      }));
  }

  function deviations({ scopeId = 'global', limit = 20, hours = 24 * 7 } = {}) {
    return recent({ scopeId, limit, hours }).filter((item) => item.deviation === true);
  }

  return { claim, observe, open, recent, deviations };
}
