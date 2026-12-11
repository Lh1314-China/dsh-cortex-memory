import path from 'node:path';
import { assembleSystemPrompt } from '../prompt/assemble.js';
import { estimateTokens } from '../memory/tokenizer.js';

function guardPathAllowed(service, target) {
  if (service?.config?.allowRestoreOutsideRoot === true) return true;
  const root = path.resolve(String(service?.config?.dataRoot ?? process.cwd()));
  const absolute = path.resolve(String(target ?? ''));
  return absolute === root || absolute.startsWith(`${root}${path.sep}`);
}

const TEXT_OUTPUT = Object.freeze({
  schema: {
    type: 'object',
    additionalProperties: true,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render: (_args, value) => [{ type: 'text', text: value?.text ?? '' }],
});

function line(label, value) {
  return `${label}：${value}`;
}

function formatSearch(result) {
  const lines = [
    `查询：${result.query || '（空）'} · 意图：${result.intent}`,
    `预算：${result.budget.used}/${result.budget.total} token · 候选 ${result.trace.candidates} · 选中 ${result.items.length}`,
  ];
  const linear = result.trace?.linearRerank;
  if (linear) {
    lines.push(
      linear.ok
        ? `深排：on · ${linear.candidates}/${linear.poolTarget ?? '?'} 候选 → ${linear.selected}`
        : `深排：skipped(${linear.reason ?? 'unknown'})${linear.candidates != null ? ` · ${linear.candidates} 候选` : ''}`,
    );
  }
  const rerank = result.trace?.rerank;
  if (rerank) {
    lines.push(rerank.ok ? `HTTP 深排：on · ${rerank.candidates} → ${rerank.selected}` : `HTTP 深排：failed(${rerank.reason ?? rerank.error ?? 'unknown'})`);
  }
  for (const item of result.items) {
    lines.push(`- [${item.layer}] ${item.id} · ${item.title} · score ${item.score}`);
    lines.push(`  ${item.snippet}`);
  }
  return lines.join('\n');
}

function formatAudit(report) {
  const lines = [
    `只读审计 · ${String(report.at).slice(0, 19)} · 范围 ${report.scopeId}`,
    `过期未收 ${report.expired.total} · 同题多值 ${report.contradiction.total} · 争议未决 ${report.disputed.total}`,
    `僵尸 ${report.zombie.total} · 归档候选 ${report.archiveCandidate.total}/${report.archiveCandidate.scanned}（阈值 ${report.archiveCandidate.threshold}）· 孤儿痕迹 ${report.integrity.orphanTraces}`,
  ];
  if (report.stability?.length) lines.push(`稳定性：${report.stability.map((bucket) => `${bucket.bucket} ${bucket.total}`).join(' · ')}`);
  if (report.authorship?.buckets?.length) {
    lines.push(`作者：${report.authorship.buckets.map((bucket) => `${bucket.kind} ${bucket.total}`).join(' · ')}${report.authorship.pendingSelf ? ` · 待确认 ${report.authorship.pendingSelf}` : ''}`);
  }
  if (report.expired.items.length) {
    lines.push('— 过期却仍是 active —');
    for (const row of report.expired.items.slice(0, 5)) lines.push(`- ${row.id} · ${row.predicate} → ${row.object_literal ?? row.object_id ?? '—'} · 止于 ${String(row.valid_to).slice(0, 10)}`);
  }
  if (report.contradiction.items.length) {
    lines.push('— 同题多值 —');
    for (const row of report.contradiction.items.slice(0, 5)) lines.push(`- ${row.subject_id} · ${row.predicate} ×${row.total}`);
  }
  if (report.zombie.items.length) {
    lines.push('— 僵尸痕迹（从没被召回、够老、重要度低）—');
    for (const row of report.zombie.items.slice(0, 5)) lines.push(`- ${row.id} · ${row.kind} · ${String(row.title ?? '').slice(0, 24)} · ${String(row.recorded_at).slice(0, 10)}`);
  }
  if (report.archiveCandidate.items.length) {
    lines.push('— 归档候选（DSR 已低于阈值）—');
    for (const row of report.archiveCandidate.items.slice(0, 5)) lines.push(`- ${row.id} · r=${row.retrievability} · 闲置 ${row.idleDays} 天 · ${row.kind}`);
  }
  lines.push('本命令只报不改；要处理请逐条用 cortex_forget / cortex_feedback / cortex_compress。');
  return lines.join('\n');
}

function formatIntention(report) {
  const lines = [];
  const open = report.open ?? [];
  const recent = report.recent ?? [];
  lines.push(`待兑现 ${open.length} 条 · 最近记录 ${recent.length} 条 · 偏差 ${(report.deviations ?? []).length} 条`);
  if (open.length) {
    lines.push('— 我说过要做、还没对过的 —');
    for (const item of open.slice(0, 8)) lines.push(`- ${item.id} · ${item.claim ?? '—'}${item.dueAt ? ` · 应收尾 ${String(item.dueAt).slice(0, 10)}` : ''}`);
  }
  const wrong = recent.filter((item) => item.deviation === true);
  if (wrong.length) {
    lines.push('— 声称与实际不符（有证据）—');
    for (const item of wrong.slice(0, 8)) {
      lines.push(`- ${item.id} · 声称「${item.claim ?? '—'}」→ 实际「${item.observed ?? '—'}」`);
      if (item.evidence) lines.push(`  证据：${String(item.evidence).slice(0, 120)}`);
    }
  }
  const done = recent.filter((item) => item.deviation === false);
  if (done.length) lines.push(`— 已对上的 ${done.length} 条 —`);
  if (!open.length && !recent.length) lines.push('还没有记过「声称 vs 实际」。');
  return lines.join('\n');
}

function formatSelf(snapshot) {
  const { self, identity, relationships, intentions, calibration } = snapshot;
  const drives = Object.entries(self.drives).map(([name, value]) => `${name} ${Math.round(value * 100)}`).join(' / ');
  const lines = [
    line('阶段', self.stage),
    line('驱力', drives),
    line('情绪', `valence ${self.mood.valence.toFixed(2)} / arousal ${self.mood.arousal.toFixed(2)} / energy ${self.mood.energy.toFixed(2)}`),
    line('身份', identity ? `v${identity.version} ${identity.content.narrative}` : '（未初始化）'),
  ];
  if (relationships.length) lines.push(`关系：${relationships.map((item) => `${item.target} 信任 ${Math.round(item.trust * 100)}% / 在乎 ${Math.round(item.care * 100)}%`).join('；')}`);
  if (intentions.length) lines.push(`主动意图：${intentions.map((item) => `${item.kind}(${item.priority.toFixed(2)})`).join('、')}`);
  if (calibration?.n) lines.push(`校准：n=${calibration.n} brier=${calibration.brier?.toFixed(3)} ece=${calibration.ece?.toFixed(3)}`);
  return lines.join('\n');
}

function formatHealth(report) {
  const lines = [`健康分：${report.score}/100`, `事件 ${report.counts.events} · 痕迹 ${report.counts.traces.total}（active ${report.counts.traces.active}）· 事实 ${report.counts.facts.active} · 技能 ${report.counts.skills}`];
  if (report.inhibition?.enabled) lines.push(`抑制：${report.inhibition.count} 条 · 均值 ${report.inhibition.average}`);
  if (report.cost) lines.push(`成本台账：${report.cost.enabled ? '开' : '关'} · 今日 ${report.cost.todayRows} 次 · 共 ${report.cost.rows} 行 · 写库失败 ${report.cost.writeFailures} 次`);
  if (report.capture?.total) lines.push(`捕获：${report.capture.total} 轮 · 剥掉 ${report.capture.stripped} · 截断 ${report.capture.truncated}`);
  if (report.capture?.days?.length) lines.push(`按天：${report.capture.days.slice(0, 3).map((day) => `${day.day} ${day.total}轮/剥${day.stripped}`).join(' · ')}`);
  if (report.vectors) lines.push(`向量：${Math.round(report.vectors.coverage * 100)}%（${report.vectors.embedded}/${report.counts.traces.active}）`);
  if (report.consolidation?.dream || report.consolidation?.sleep) {
    const dream = report.consolidation.dream;
    const sleep = report.consolidation.sleep;
    const stamp = (value) => (typeof value === 'string' ? value.slice(0, 19) : '—');
    const dreamText = dream
      ? `巩固 ${stamp(dream.at)} ${dream.error
        ? `空转（${dream.error}）`
        : `${dream.status ?? 'done'}，决策 ${dream.decisions}（keep ${dream.keep ?? 0}）· 应用 ${dream.applied}`}`
      : '巩固 还没跑过';
    const sleepText = sleep
      ? `睡眠 ${stamp(sleep.at)}（${sleep.consolidation ?? '—'}，反思 ${sleep.reflected}）`
      : '睡眠 还没有记录';
    lines.push(`${dreamText} · ${sleepText}`);
    const today = report.consolidation?.today;
    if (today && (today.archived || today.merged)) {
      lines.push(`今日整理：${today.runs} 趟 · 归档 ${today.archived} 条 · 合并 ${today.merged} 条`);
    } else {
      lines.push('今日整理：暂无改动');
    }
  }
  if (report.summaryLayers) {
    const layers = report.summaryLayers;
    const last = layers.lastEpisodeAt ? layers.lastEpisodeAt.slice(0, 16) : '—';
    lines.push(`摘要：每日 ${layers.episode} 条（最近 ${last}）· 合并记录 ${layers.merge} · 线 ${layers.thread}`);
  }
  if (report.maintain) {
    const maintain = report.maintain;
    const ms = Number.isFinite(maintain.ms) ? ` · ${maintain.ms}ms` : '';
    lines.push(`维护：最近一趟 ${String(maintain.at).slice(0, 19)}（意图 ${maintain.intentions} · 工作记忆 ${maintain.working}${ms}）`);
    // A quiet pass leaves the newest audit row stale; name it separately so the
    // timestamp above is not read as "nothing has run in hours".
    const changed = report.maintainLastChanged;
    const changedAt = changed?.passAt ?? changed?.at ?? null;
    if (changedAt && changedAt !== maintain.at) {
      lines.push(`      最近一次有变更：${String(changedAt).slice(0, 19)}（意图 ${changed.intentions} · 工作记忆 ${changed.working}）`);
    }
  }
  if (report.issues.length) {
    lines.push('问题：');
    for (const issue of report.issues) lines.push(`- [${issue.severity}] ${issue.message}`);
  } else {
    lines.push('没有发现问题。');
  }
  return lines.join('\n');
}

function fmtTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.trunc(n));
}

function formatCostStatus(report) {
  const lines = [`LLM 成本 · ${String(report.at).slice(0, 19)} · ${report.enabled ? '记账开' : '记账关'}`];
  const row = (label, bucket) => `${label}：${bucket.calls} 次（失败 ${bucket.failed}）· 输入 ${fmtTokens(bucket.inputTokens)} / 输出 ${fmtTokens(bucket.outputTokens)} · 合计 ${fmtTokens(bucket.totalTokens)}${bucket.estimatedCalls ? ` · 估算 ${fmtTokens(bucket.estimatedTokens)}（${bucket.estimatedCalls} 次无 usage）` : ''}`;
  lines.push(row('今天', report.today));
  lines.push(row('本周', report.week));
  if (report.estimatePerMillion > 0) lines.push(`估价：${report.week.estimatedCost ?? 0}（每百万 token ${report.estimatePerMillion}）`);
  if (report.byPurpose.length) {
    lines.push('按 purpose（本周）：');
    for (const item of report.byPurpose.slice(0, 12)) lines.push(`- ${item.purpose}：${item.calls} 次 · ${fmtTokens(item.totalTokens)}${item.failed ? ` · 失败 ${item.failed}` : ''}${item.estimatedTokens ? ` · 估算 ${fmtTokens(item.estimatedTokens)}` : ''}`);
  }
  lines.push(`失败：今天 ${report.failures.today} · 本周 ${report.failures.week}`);
  if (report.recent.length) {
    lines.push('最近 10 次：');
    for (const item of report.recent) {
      const tokens = item.totalTokens != null ? `${item.inputTokens ?? 0}/${item.outputTokens ?? 0}` : `估算 ${item.estimatedTokens ?? 0}`;
      lines.push(`- ${String(item.at).slice(0, 19)} · ${item.purpose} · ${item.model ?? '?'} · ${tokens} · ${item.ok ? 'ok' : `失败 ${item.errorCode ?? ''}`}${item.source === 'estimated' ? ' · estimated' : ''}`);
    }
  }
  if (report.prune) lines.push(`清理：retainDays=${report.prune.retainDays}，触发=${report.prune.trigger}`);
  return lines.join('\n');
}

function formatCostReport(report) {
  const lines = [`LLM 成本报告 · 近 ${report.days} 天 · ${report.from.slice(0, 10)} → ${report.to.slice(0, 10)}`];
  lines.push(`合计：${report.totals.calls} 次（失败 ${report.totals.failed}）· 输入 ${fmtTokens(report.totals.inputTokens)} / 输出 ${fmtTokens(report.totals.outputTokens)} · 合计 ${fmtTokens(report.totals.totalTokens)}${report.totals.estimatedCalls ? ` · 估算 ${fmtTokens(report.totals.estimatedTokens)}` : ''}`);
  if (report.estimatePerMillion > 0) lines.push(`估价：${report.totals.estimatedCost ?? 0}`);
  const active = report.rows.filter((row) => row.calls > 0);
  if (active.length) {
    lines.push('按天 × purpose：');
    for (const item of active) lines.push(`- ${item.day} ${item.purpose}：${item.calls} 次 · ${fmtTokens(item.totalTokens)}${item.failed ? ` · 失败 ${item.failed}` : ''}`);
  } else {
    lines.push('（这段时间没有调用记录）');
  }
  if (report.byPurpose.length) {
    lines.push('按 purpose 合计：');
    for (const item of report.byPurpose) lines.push(`- ${item.purpose}：${item.calls} 次 · ${fmtTokens(item.totalTokens)}${item.failed ? ` · 失败 ${item.failed}` : ''}`);
  }
  return lines.join('\n');
}

function formatWindow(service) {
  const budget = service.config?.promptBudget ?? 1600;
  const scopeId = service.config?.scope ?? 'global';
  const assembled = assembleSystemPrompt(service, { budgetTokens: budget });

  let workingAll = [];
  try {
    workingAll = service.working?.list?.({ scopeId, limit: 1000 }) ?? [];
  } catch {
    /* 读不到就按 0 */
  }
  const pinned = workingAll.filter((item) => item.pinned);

  let pool = { count: 0, omitted: 0 };
  try {
    // 2026-11-29：别硬编码 260 —— 必须和注入用同一预算，否则仪表会报「45→2」而实际注入了 3 条。
    pool = service.playbook?.render?.({ budget: service.config?.playbookBudget ?? 420 }) ?? pool;
  } catch {
    /* 渲染失败就报 0 */
  }
  let activeCount = Math.max(0, Number(pool.count) + Number(pool.omitted));
  let ballots = { voted: 0, zero: 0 };
  try {
    const all = service.playbook?.list?.({ scopeId, includeExpired: false, limit: 1000 }) ?? [];
    const activeRules = all.filter((rule) => rule.status === 'active');
    activeCount = activeRules.length;
    ballots = {
      voted: activeRules.filter((r) => (r.helpful ?? 0) > 0 || (r.harmful ?? 0) > 0).length,
      zero: activeRules.filter((r) => !(r.helpful ?? 0) && !(r.harmful ?? 0)).length,
    };
  } catch {
    /* 退回按渲染池估 */
  }

  let counts = { traces: 0, facts: 0, events: 0 };
  try {
    const h = service.health();
    counts = {
      traces: h?.counts?.traces?.total ?? 0,
      facts: h?.counts?.facts?.active ?? 0,
      events: h?.counts?.events ?? 0,
    };
  } catch {
    /* health 读不到就只报窗口内的数 */
  }

  const shown = (assembled.sections ?? []).map((s) => {
    const mark = s.kept ? '✓' : s.partial ? '△' : '✗';
    return `   ${mark} ${s.title || '（无题）'} ${s.tokens} token${s.partial ? '（截断）' : ''}`;
  });
  const lostSections = (assembled.sections ?? []).filter((s) => !s.kept && !s.partial && s.title);

  const lines = [
    `【窗口】系统提示这一块：${assembled.used}/${budget} token（${assembled.truncated ? '有截断' : '完整'}，不含召回块）${assembled.overspent ? ' ⚠️ 超预算：尾注保底段本身超过总量，无法再砍' : ''}`,
    '',
    `① 库多大：痕迹 ${counts.traces} · 事实 ${counts.facts} · 事件 ${counts.events} · 准则 ${activeCount} · 工作记忆 ${workingAll.length}（pin ${pinned.length}）`,
    '',
    '② 注入了什么：',
    ...shown,
    '',
    `③ 丢了什么：准则 ${activeCount} → ${Math.max(0, Number(pool.count))}（省 ${Math.max(0, Number(pool.omitted))} 条）· 工作记忆 ${workingAll.length} → 候选 ${service.self().working?.length ?? 0}（其余被 limit 20 砍掉，再被预算截）`,
  ];
  if (lostSections.length) lines.push(`   整段没进来：${lostSections.map((s) => s.title).join(' / ')}`);
  const firstRule = String(pool.text ?? '').split('\n').find((l) => l.trim()) ?? '';
  lines.push(
    `   ⏵ 当前排第一：${firstRule.replace(/^-\s*/, '').slice(0, 70) || '（无）'}`,
  );
  lines.push(
    `   准则票数：有票 ${ballots.voted} 条 / 全 0 ${ballots.zero} 条（排序先看 helpful-harmful，全 0 就退化成按创建时间）`,
  );
  if (pinned.length) {
    lines.push('');
    lines.push('④ pin 全在这里（自己看有没有打架的）：');
    for (const item of pinned) lines.push(`   - ${String(item.text ?? '').slice(0, 90)}`);
  }
  return lines.join('\n');
}

export function createToolDefinitions(service) {
  if (!service) throw new Error('tool definitions need a cortex service');
  return [
    {
      name: 'cortex_tick',
      description: 'Run one autonomy tick: execute safe local intentions (consolidate/recall) and return the rest as proposals that need host/approval. Never sends messages.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['run', 'status'] },
          max: { type: 'number' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'status') {
          const status = service.autonomy.status();
          return { text: `自主意图：${status.pending} 条 ${Object.entries(status.byKind).map(([k, v]) => `${k}:${v}`).join(' ')}` };
        }
        const result = service.autonomy.tick({ max: args.max ?? 2 });
        return { text: `执行 ${result.executed.length} 条，提案 ${result.proposals.length} 条。${result.proposals.map((item) => `\n- ${item.kind}：${item.reason}（需要 ${item.requires}）`).join('')}` };
      },
      presentCall: () => ({ card: 'generic', title: '自主 tick', kind: 'other' }),
    },
    {
      name: 'cortex_inhibition',
      description: 'Inspect or clear the retrieval-induced-forgetting marks. list shows suppressed traces with their decayed strength; clear removes the mark from one trace (id) or all of them (all: true).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['list', 'clear'] },
          id: { type: 'string', description: '要清除的记忆 id（clear 时用）' },
          all: { type: 'boolean', description: 'clear 时清全部' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'list') {
          const items = service.inhibition.list({});
          if (!items.length) return { text: '没有被抑制的记忆。' };
          return { text: items.slice(0, 20).map((item) => `- ${item.id} · ${item.title ?? '(untitled)'} · 强度 ${item.value}`).join('\n') };
        }
        if (!args.id && args.all !== true) return { text: 'clear 需要 id，或者 all: true。' };
        const result = service.inhibition.clear({ id: args.id ?? null, all: args.all === true });
        return { text: `已清除 ${result.cleared} 条抑制标记。` };
      },
      presentCall: () => ({ card: 'generic', title: '记忆抑制', kind: 'other' }),
    },
    {
      name: 'cortex_digest',
      description: 'Generate a daily memory digest (counts, important traces, emotions, feedback, goals) and persist it as a digest summary.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['daily'] },
          date: { type: 'string', description: 'YYYY-MM-DD; defaults to today.' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const result = service.digest.daily({ date: args.date });
        return { text: result.content };
      },
      presentCall: () => ({ card: 'generic', title: '每日摘要', kind: 'other' }),
    },
    {
      name: 'cortex_working',
      description: 'Manage working memory (focus, pins, TTL): add / list / pin / lane / remove / purge. Working memory is the small L1 layer injected into the next prompt, split by lane: self (identity/feelings/relationships), work (engineering todos), life (daily life).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['add', 'list', 'pin', 'lane', 'remove', 'purge'] },
          id: { type: 'string' },
          text: { type: 'string' },
          kind: { type: 'string' },
          priority: { type: 'number' },
          pinned: { type: 'boolean' },
          ttlMs: { type: 'number' },
          lane: { type: 'string', enum: ['self', 'work', 'life'], description: '分道：self=身份/情感/关系，work=工程待办，life=生活日常。add 时不传按 kind 推断；lane 动作用来改道' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'add') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          const item = service.working.add({ text: args.text, kind: args.kind, lane: args.lane, priority: args.priority, pinned: args.pinned === true, ttlMs: args.ttlMs });
          return { text: `已加入工作记忆 ${item.id}（${item.lane}）：${item.text}` };
        }
        if (args.action === 'lane') {
          if (!args.id) return { text: '未执行：要指定 id。' };
          if (!args.lane) return { text: '未执行：要指定 lane（self / work / life）。' };
          if (args.id && !service.scopeWritableById('working', args.id)) return { text: '未执行：该工作项属于只读共享 scope。' };
          const item = service.working.update(args.id, { lane: args.lane });
          return { text: item ? `已把 ${item.id} 改到 ${item.lane} 道` : `没有 ${args.id}` };
        }
        if (args.action === 'pin') {
          if (args.id && !service.scopeWritableById('working', args.id)) return { text: '未执行：该工作项属于只读共享 scope。' };
          const item = service.working.update(args.id, { pinned: args.pinned !== false });
          return { text: item ? `已${item.pinned ? '置顶' : '取消置顶'} ${item.id}` : `没有 ${args.id}` };
        }
        if (args.action === 'remove') {
          if (args.id && !service.scopeWritableById('working', args.id)) return { text: '未执行：该工作项属于只读共享 scope。' };
          return { text: service.working.remove(args.id) ? `已删除 ${args.id}` : `没有 ${args.id}` };
        }
        if (args.action === 'purge') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          return { text: `已清理 ${service.working.purgeExpired()} 条过期工作记忆` };
        }
        const items = service.working.list({ lane: args.lane });
        return {
          text: items.length
            ? items.map((item) => `- ${item.pinned ? '[pin] ' : ''}${item.id} [${item.lane}] (${item.priority}) ${item.text}`).join('\n')
            : (args.lane ? `（${args.lane} 道为空）` : '（工作记忆为空）'),
        };
      },
      presentCall: () => ({ card: 'generic', title: '工作记忆', kind: 'other' }),
    },
    {
      name: 'cortex_goal',
      description: 'Manage long-running goals (L1): add / list / update / complete. Goals feed the working-memory and self-state layers.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['add', 'list', 'update', 'complete'] },
          id: { type: 'string' },
          title: { type: 'string' },
          description: { type: 'string' },
          priority: { type: 'number' },
          progress: { type: 'number' },
          status: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'add') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          const goal = service.goals.add({ title: args.title, description: args.description, priority: args.priority });
          return { text: `目标已建 ${goal.id}：${goal.title}` };
        }
        if (args.action === 'complete') {
          if (args.id && !service.scopeWritableById('goal', args.id)) return { text: '未执行：该目标属于只读共享 scope。' };
          const done = service.goals.complete(args.id);
          return { text: done ? `目标已完成：${done.title}` : `没有这个目标：${args.id}` };
        }
        if (args.action === 'update') {
          if (args.id && !service.scopeWritableById('goal', args.id)) return { text: '未执行：该目标属于只读共享 scope。' };
          const goal = service.goals.update(args.id, { title: args.title, description: args.description, priority: args.priority, progress: args.progress, status: args.status });
          return { text: goal ? `已更新 ${goal.id}：${goal.status} ${Math.round(goal.progress * 100)}%` : `没有 ${args.id}` };
        }
        const list = service.goals.list({ status: args.status });
        return { text: list.length ? list.map((goal) => `- [${goal.status}] ${goal.id} ${goal.title} ${Math.round(goal.progress * 100)}%`).join('\n') : '（没有目标）' };
      },
      presentCall: () => ({ card: 'generic', title: '目标', kind: 'other' }),
    },
    {
      name: 'cortex_compress',
      description: 'Evaluate or apply compression: archive old, low-importance traces that are already covered by summaries/facts; revive one by id.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['evaluate', 'compress', 'revive'] },
          id: { type: 'string' },
          limit: { type: 'number' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'revive') {
          const result = service.compression.revive(args.id);
          return { text: result.revived ? `已复活 ${args.id}（下一次检索可命中）` : `没有这条记忆：${args.id}` };
        }
        if (args.action === 'compress') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          const result = service.compression.compress({ limit: args.limit });
          return { text: `压缩归档 ${result.archived} 条。${result.items.map((item) => `\n- ${item.id} coverage ${item.coverage.toFixed(2)}`).join('')}` };
        }
        const rows = service.compression.evaluate();
        const eligible = rows.filter((row) => row.eligible);
        return { text: `可压缩 ${eligible.length} 条 / 活跃 ${rows.length} 条。${eligible.slice(0, 10).map((row) => `\n- ${row.trace.id} coverage ${row.coverage.toFixed(2)} R ${row.retrievability.toFixed(2)}`).join('')}` };
      },
      presentCall: () => ({ card: 'generic', title: '记忆压缩', kind: 'other' }),
    },
    {
      name: 'cortex_life',
      description: 'Life-side memory: diary entries, dream generation from recent memories, and a sleep/consolidation run (purge working, reflect, recompute development and affect).',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['diary-generate', 'diary-write', 'diary-list', 'diary-forget', 'dream', 'sleep', 'sleep-runs'] },
          text: { type: 'string' },
          mood: { type: 'string' },
          id: { type: 'string' },
          windowDays: { type: 'number' },
          limit: { type: 'number' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'diary-generate') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          const item = await service.life.diaryGenerate();
          return { text: `日记 ${item.id}（${item.model}，来源 ${item.sourceCount} 条）：\n${item.text}` };
        }
        if (args.action === 'diary-write') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          const item = service.life.diaryWrite({ text: args.text, mood: args.mood });
          return { text: `日记已写：${item.id}\n${item.text}` };
        }
        if (args.action === 'diary-list') {
          const list = service.life.diaryList({ limit: args.limit });
          return { text: list.length ? list.map((item) => `- ${item.at} ${item.mood ?? ''}：${item.text}`).join('\n') : '（还没有日记）' };
        }
        if (args.action === 'diary-forget') {
          return { text: service.life.diaryForget(args.id) ? `已删日记 ${args.id}` : `没有这条日记：${args.id}` };
        }
        if (args.action === 'dream') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          const dream = await service.life.dreamGenerate();
          return { text: `梦 ${dream.id}（来源 ${dream.sourceCount} 条，${dream.model}）：\n${dream.text}` };
        }
        if (args.action === 'sleep-runs') {
          const list = service.life.sleepRuns({ limit: args.limit });
          return { text: list.length ? list.map((item) => `- ${item.id} · ${item.at}：${JSON.stringify(item.report)}`).join('\n') : '（还没有睡眠记录）' };
        }
        if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
        const report = await service.life.sleep({ windowDays: args.windowDays ?? 1 });
        return { text: `睡眠整理完成：清理工作记忆 ${report.purgedWorking} 条 · 反思 ${report.reflected} · 阶段 ${report.stage ?? '—'} · 情感对象 ${report.affectTargets}` };
      },
      presentCall: () => ({ card: 'generic', title: '生活侧记忆', kind: 'other' }),
    },
    {
      name: 'cortex_emotion',
      description: 'Generate an AI-authored feeling, detect emotions in text, record an emotion event for a target, show affect attitudes, or list the 24-category lexicon.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['generate', 'detect', 'record', 'affect', 'events', 'lexicon'] },
          text: { type: 'string' },
          target: { type: 'string' },
          traceId: { type: 'string' },
          limit: { type: 'number' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'generate') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          const result = await service.life.feelingGenerate({ source: 'cortex:manual:feeling' });
          return { text: `感受（${result.model}，来源 ${result.sourceCount} 条）：${result.text}\n情绪：${result.emotions.map((item) => item.name).join('、')} → ${result.target}` };
        }
        if (args.action === 'detect') {
          const result = service.emotion.detect(args.text);
          return { text: result.emotions.length ? result.emotions.map((item) => `${item.name}:${item.score}`).join(' / ') : '没有命中情绪词。' };
        }
        if (args.action === 'record') {
          if (!service.scopeWritable(service.settings().scope)) return { text: '未执行：当前 scope 只读共享。' };
          const result = service.emotion.record({ text: args.text, target: args.target, traceId: args.traceId });
          return { text: result.event ? `已记情绪事件 ${result.event.id}：${result.emotions.map((item) => item.name).join('、')} → ${result.event.target}（${result.target.attitude}）` : '没有命中情绪词。' };
        }
        if (args.action === 'affect') return { text: service.emotion.text() };
        if (args.action === 'events') {
          const list = service.emotion.events({ limit: args.limit });
          return { text: list.length ? list.map((item) => `- ${item.at} ${item.emotions.map((e) => e.name).join('、')} → ${item.target ?? '—'}：${item.text.slice(0, 120)}`).join('\n') : '（没有情绪事件）' };
        }
        const lex = service.emotion.lexicon();
        return { text: `情绪词库：${lex.categories} 类 / ${lex.total} 词\n${Object.entries(lex.counts).map(([name, count]) => `${name}:${count}`).join(' ')}` };
      },
      presentCall: () => ({ card: 'generic', title: '情绪与态度', kind: 'other' }),
    },
    {
      name: 'cortex_evolve',
      description: 'Inspect or drive self-evolution: status, optimize (propose candidate policies), propose, approve, rollback. Nothing is applied until approve.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['status', 'optimize', 'propose', 'approve', 'rollback'] },
          id: { type: 'string' },
          kind: { type: 'string' },
          config: { type: 'object', additionalProperties: true },
          rationale: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'optimize') {
          const result = service.evolution.selfOptimize();
          return { text: result.count ? result.proposals.map((item) => `- ${item.kind} v${item.version}：${item.rationale}`).join('\n') : '没有需要提议的改动。' };
        }
        if (args.action === 'propose') {
          const item = service.evolution.propose({ kind: args.kind, config: args.config, rationale: args.rationale });
          return { text: `已提案 ${item.kind} v${item.version}（${item.id}），等待批准。` };
        }
        if (args.action === 'approve') {
          const item = service.evolution.approve(args.id);
          return { text: `已激活 ${item.kind} v${item.version}。` };
        }
        if (args.action === 'rollback') {
          if (!args.kind) return { text: '回滚策略必须给 kind（retrieval / maintain / repair / skill）。' };
          const item = service.evolution.rollback(args.kind, args.id);
          return { text: `已回滚 ${item.kind} 到 v${item.version}。` };
        }
        const status = service.evolution.status();
        const active = Object.entries(status.active).filter(([, value]) => value).map(([kind, value]) => `${kind} v${value.version}`);
        return { text: `活跃策略：${active.join('、') || '（无）'}\n候选：${status.candidates.length}\n身份：v${status.identity?.version ?? '—'}` };
      },
      presentCall: () => ({ card: 'generic', title: '自我进化', kind: 'other' }),
    },
    {
      name: 'cortex_skill',
      description: 'List reusable skills, read one in full (get: intent/steps/source), record a use outcome so the state can flow candidate→trial→active, or promote one manually. record: pass id and success.' ,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'record', 'promote'] },
          id: { type: 'string' },
          success: { type: 'boolean', description: 'record: true 表示这次用得成' },
          note: { type: 'string' },
          scope: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        if (args.action === 'get') {
          if (!args.id) return { text: 'get 需要 id（先用 list 查）' };
          const item = service.repos.skills.get(args.id);
          if (!item) return { text: '没有这个技能：' + args.id };
          const steps = Array.isArray(item.steps) ? item.steps : [];
          const src = Array.isArray(item.sourceTraceIds) ? item.sourceTraceIds.length : 0;
          const head = [
            `技能：${item.name}（${item.state}，${item.successCount}✓/${item.failureCount}✗）`,
            `意图：${item.intent ?? '（无）'}`,
            `来源：${src} 条事件聚类${item.lastUsedAt ? ` · 上次 ${String(item.lastUsedAt).slice(0, 16)}` : ' · 从未使用'}`,
            `id：${item.id}`,
          ].join('\n');
          const body = steps.length
            ? '步骤（事件标题，非操作手册）：\n' + steps.map((s, i) => `${i + 1}. ${String(typeof s === 'string' ? s : (s.text ?? s.action ?? JSON.stringify(s))).slice(0, 200)}`).join('\n')
            : '步骤：（空）';
          return { text: head + '\n' + body };
        }
        if (args.action === 'record') {
          if (!args.id) return { text: 'record 需要 id' };
          const item = service.repos.skills.recordOutcome(args.id, args.success === true, { note: args.note ?? '' });
          return { text: `技能「${item.name}」记录${args.success ? '成功' : '失败'}：${item.successCount}✓ / ${item.failureCount}✗，状态 ${item.state}` };
        }
        if (args.action === 'promote') {
          if (!args.id) return { text: 'promote 需要 id' };
          const item = service.promoteSkill({ id: args.id });
          return { text: `已提升「${item.name}」到 ${item.state}` };
        }
        const list = service.repos.skills.list({ scopeId: args.scope ?? undefined, limit: 50 });
        if (!list.length) return { text: '还没有技能。' };
        return { text: list.map((s) => `- [${s.state}] ${s.name}（${s.successCount}✓/${s.failureCount}✗）${s.lastUsedAt ? ' 上次 ' + String(s.lastUsedAt).slice(0, 16) : ''}`).join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: '技能', kind: 'other' }),
    },
    {
      name: 'cortex_import_powang',
      description: 'One-way bridge: import powang engineering cards into cortex scope "engineering" so they become searchable there. Read-only on the powang side. dryRun:true previews without writing.' ,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          minImportance: { type: 'number', description: 'Only cards at or above this importance (default 0.8)' },
          dryRun: { type: 'boolean' },
          since: { type: 'string', description: 'ISO 时间；只导入 created_at 晚于它的卡片，默认用上次导入时间' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const minImp = Number(args.minImportance ?? 0.8);
        const dry = args.dryRun === true;
        let DatabaseSync;
        try { ({ DatabaseSync } = await import('node:sqlite')); } catch { return { text: 'node:sqlite 不可用' }; }
        // 2026-12-05 助手：路径不再写死。原来硬编码 C:/Users/user/...，
        // 换机器 / 改 DSH_HOME / 换 profile 都会「工具还在、就是永远找不到库」——
        // 属于静默失效。现在从 DSH_HOME 推，失败时把解析出的路径写进错误里。
        const dshHome = process.env.DSH_HOME
          || path.join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh');
        const powangDbFile = path.join(dshHome, 'powang', 'powang.db');
        let db;
        try { db = new DatabaseSync(powangDbFile); } catch (e) { return { text: 'powang 库打不开（' + powangDbFile + '）：' + e.message }; }
        let fs = null;
        try { fs = (await import('node:fs')).default; } catch { }
        const stateDir = String(service?.config?.dataRoot ?? path.join(dshHome, 'cortex-memory'));
        const stateFile = path.join(stateDir, 'powang-import-state.json');
        let state = { lastAt: '1970-01-01T00:00:00.000Z' };
        if (fs) { try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { } }
        const since = String(args.since ?? state.lastAt ?? '1970-01-01T00:00:00.000Z');
        let cards = [];
        try { cards = db.prepare("select id,kind,title,problem,solution,evidence,tags,importance,coalesce(created_at, updated_at, '1970-01-01') as born from pw_card where status='active' and importance >= ? and coalesce(created_at, updated_at, '1970-01-01') > ? order by importance desc").all(minImp, since); } catch (e) { return { text: '读卡片失败：' + e.message }; }
        try { db.close(); } catch { }
        if (!cards.length) return { text: '没有新卡片（since ' + since.slice(0, 10) + '，阈值 ≥' + minImp + '）。' };
        const existing = new Set((service.repos.traces.list({ scopeId: 'engineering', limit: 500 }) ?? []).map((t) => String(t.title ?? '')));
        const imported = [];
        const skipped = [];
        for (const card of cards) {
          const title = String(card.title ?? '').slice(0, 120);
          if (existing.has(title)) { skipped.push(title); continue; }
          if (dry) { imported.push(title); continue; }
          const text = ['[powang] ' + title, card.problem ? '问题：' + card.problem : '', card.solution ? '做法：' + card.solution : '', card.evidence ? '证据：' + card.evidence : ''].filter(Boolean).join('\n').slice(0, 1800);
          let tags = [];
          try { tags = JSON.parse(card.tags || '[]'); } catch { tags = []; }
          service.write({
            scopeId: 'engineering',
            kind: 'lesson',
            title,
            text,
            importance: Math.max(0.3, Math.min(1, Number(card.importance) || 0.6)),
            confidence: 0.9,
            tags: Array.isArray(tags) ? tags.slice(0, 12) : [],
            facts: [],
            metadata: { source: 'powang', powangId: card.id },
          });
          imported.push(title);
        }
        if (!dry && fs) { try { fs.writeFileSync(stateFile, JSON.stringify({ lastAt: new Date().toISOString(), since })); } catch { } }
        const head = `powang 卡片 ≥${minImp}，since ${since.slice(0, 19)}：命中 ${cards.length} 张；导入${dry ? '（预演）' : ''} ${imported.length} 张` + (skipped.length ? `，跳过已存在 ${skipped.length} 张` : '');
        return { text: head + (imported.length ? '\n' + imported.slice(0, 30).map((t) => '- ' + t).join('\n') : '') };
      },
      presentCall: () => ({ card: 'generic', title: '经验桥', kind: 'other' }),
    },
    {
      name: 'cortex_guard',
      description: 'Self-check, back up, validate a backup, export a Markdown mirror, or repair the search index. Use check before/after risky operations; backup before bulk imports.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['check', 'backup', 'validate', 'restore', 'repair', 'export', 'sync'] },
          file: { type: 'string', description: 'Backup path for backup/validate/restore.' },
          target: { type: 'string', description: 'Offline target path for restore (never the live DB).' },
          dir: { type: 'string', description: 'Target directory for export, or source directory for sync.' },
          dryRun: { type: 'boolean', description: 'For sync: report changes without writing.' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'backup') {
          if (args.file && !guardPathAllowed(service, args.file)) return { text: '未执行：备份路径在 dataRoot 外。' };
          const result = service.guardian.backup(args.file);
          if (result.refused) return { text: `未执行：${result.message ?? result.refused}` };
          return { text: `备份完成：${result.path}（${result.bytes} B）` };
        }
        if (args.action === 'validate') {
          const result = service.guardian.validateBackup(args.file);
          return { text: result.ok ? `备份有效：${args.file}（${result.tables} 张表）` : `备份无效：${result.reason ?? result.missing?.join(',')}` };
        }
        if (args.action === 'restore') {
          if (!args.file) return { text: '恢复失败：file-required' };
          if (!args.target) return { text: '恢复失败：target-required' };
          if (!guardPathAllowed(service, args.file) || !guardPathAllowed(service, args.target)) {
            return { text: '未执行：恢复文件或目标在 dataRoot 外。' };
          }
          const result = service.guardian.restore(args.file, args.target);
          return { text: result.restored ? `已恢复到离线库：${result.target}` : `恢复失败：${result.reason}${result.message ? `（${result.message}）` : ''}` };
        }
        if (args.action === 'sync') {
          const dir = args.dir;
          if (!dir) return { text: '同步 Markdown 需要 dir。' };
          if (!guardPathAllowed(service, dir)) return { text: '未执行：同步目录在 dataRoot 外。' };
          if (args.dryRun !== true && !service.scopeWritable(args.scope ?? service.settings().scope)) return { text: '未执行：该 scope 只读共享。' };
          const result = service.syncMarkdown(dir, { dryRun: args.dryRun === true, scopeId: args.scope });
          return { text: `Markdown 同步${result.dryRun ? '（dry-run）' : ''}：更新 ${result.updated}，新建 ${result.created}，文件 ${result.files}` };
        }
        if (args.action === 'repair') {
          const result = service.guardian.repairFts();
          return { text: `FTS 重建完成：${result.before} → ${result.after}（${result.reindexed} 条）` };
        }
        if (args.action === 'export') {
          const dir = args.dir ?? path.join(service.config?.dataRoot ?? process.cwd(), 'cortex-mirror');
          if (!guardPathAllowed(service, dir)) return { text: '未执行：导出目录在 dataRoot 外。' };
          const result = service.exportMarkdown(dir);
          return { text: `Markdown 镜像已导出：${result.root}\n文件：${result.files.join('、')}\n记忆 ${result.traces} 条（跳过 secret ${result.skippedSecrets} 条）` };
        }
        const report = service.guardian.check();
        const lines = [
          `自检：${report.ok ? '通过' : '发现问题'} · integrity=${report.integrity} · db ${report.dbBytes} B`,
          ...report.issues.map((issue) => `- [${issue.code}] ${issue.message}`),
        ];
        return { text: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: '守护自检', kind: 'other' }),
    },
    {
      name: 'cortex_search',
      description:
        'Search long-term memory across episodic traces, facts and reflections. Returns a compact index (id, layer, title, snippet, score, source trace), not full bodies. Use cortex_get for one full memory and cortex_timeline for order. Pass deep:true for an explicit 100-candidate linear rerank (~390ms); default is the fast path.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: { type: 'string', description: 'What to recall; can be a question or keywords.' },
          scope: { type: 'string' },
          limit: { type: 'number', description: 'Max items, 1–20.' },
          budget: { type: 'number', description: 'Token budget for the returned index.' },
          includeArchived: { type: 'boolean' },
          deep: { type: 'boolean', description: 'Deep search (Chinese, limit>=12, not with tiered): up to 100 candidates, local linear rerank (~400ms). Default off; deep:false disables config.' },
          tiered: { type: 'boolean', description: 'Return perm/hot/cold budgeted blocks; cold is index-only.' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const deepMode = args.deep === true ? true : args.deep === false ? false : undefined;
        if (args.deep && args.tiered) {
          return { text: 'deep 与 tiered 不能同时使用：tiered 走分层召回，deep 走候选重排。' };
        }
        if (args.deep && (args.limit ?? 20) < 12) {
          return { text: `deep 需要 limit≥12（当前 ${args.limit ?? 20}）；没有执行深排。` };
        }
        if (args.deep && !/[\u4e00-\u9fff]/.test(String(args.query ?? ''))) {
          return { text: 'deep 目前只对中文查询生效；没有执行深排。' };
        }
        const asyncVector = service.vector?.status?.().async === true;
        if (args.tiered) {
          const tiered = asyncVector
            ? await service.recallTieredAsync({ query: args.query, scopeId: args.scope, limit: args.limit, budget: args.budget, includeArchived: args.includeArchived === true })
            : service.recallTiered({ query: args.query, scopeId: args.scope, limit: args.limit, budget: args.budget, includeArchived: args.includeArchived === true });
          const tiers = tiered.budgets
            ? `tiered 预算：${tiered.budgets.perm}/${tiered.budgets.hot}/${tiered.budgets.cold} = ${tiered.budgets.total}\n`
            : '';
          return { text: tiers + (tiered.text || '（没有可注入的分层记忆）') };
        }
        const result = asyncVector
          ? await service.searchAsync(args.query, { scopeId: args.scope, limit: args.limit, budget: args.budget, includeArchived: args.includeArchived === true, linearRerank: deepMode })
          : service.search(args.query, {
          scopeId: args.scope,
          limit: args.limit,
          budget: args.budget,
          includeArchived: args.includeArchived === true,
          linearRerank: deepMode,
        });
        return { text: formatSearch(result) };
      },
      presentCall: () => ({ card: 'generic', title: '记忆检索', kind: 'other' }),
    },
    {
      name: 'cortex_timeline',
      description: 'Show a small timeline around one trace: the anchor and its neighbours, ordered by recorded time. Use it after cortex_search when order or causality matters.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['aroundId'],
        properties: {
          aroundId: { type: 'string' },
          before: { type: 'number' },
          after: { type: 'number' },
          scope: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const result = service.timeline({ aroundId: args.aroundId, before: args.before, after: args.after, scopeId: args.scope });
        const lines = result.anchor ? [`锚点：${result.anchor.title || result.anchor.id}`] : ['（没有找到锚点）'];
        for (const item of result.items) lines.push(`${item.isAnchor ? '→' : ' '} ${item.recordedAt} [${item.kind}] ${item.title || item.id} — ${item.snippet}`);
        return { text: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: '记忆时间线', kind: 'other' }),
    },
    {
      name: 'cortex_as_of',
      description: 'Read semantic facts as of a point in time. Modes: strict (current truth), historical (true at a past time), belief (what the system had recorded then), associative (all versions, no time filter). Use for “what did I believe then / what was true then”.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['subject'],
        properties: {
          subject: { type: 'string' },
          predicate: { type: 'string' },
          at: { type: 'string', description: 'ISO time or epoch milliseconds; default now' },
          mode: { type: 'string', enum: ['strict', 'historical', 'belief', 'associative'] },
          includeDisputed: { type: 'boolean' },
          scope: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        const result = service.asOf({
          subject: args.subject,
          predicate: args.predicate,
          at: args.at ?? null,
          mode: args.mode ?? 'historical',
          includeDisputed: args.includeDisputed !== false,
          scopeId: args.scope,
        });
        if (!result.facts.length) return { text: `在 ${result.at} 没有「${args.subject}」的${result.mode}事实${result.reason ? `（${result.reason}）` : ''}。` };
        const lines = [`主体：${result.subject} · 口径：${result.mode} · 时间：${result.at}`];
        for (const fact of result.facts) {
          // 2026-12-11（② 过期标注）：原始日期不给结论，这里把「已经过期」「有争议」直接说出来。
          const marks = [];
          if (fact.status === 'disputed') marks.push('有争议，未定');
          const validTo = Date.parse(fact.validTo ?? '');
          if (Number.isFinite(validTo) && validTo < Date.now()) marks.push('已过期');
          const mark = marks.length ? ` 〔${marks.join('；')}〕` : '';
          lines.push(`- [${fact.status}] ${fact.predicate} → ${fact.object ?? '—'} · 有效 ${fact.validFrom ?? '?'} → ${fact.validTo ?? '现在'} · 置信 ${fact.confidence}${mark}`);
        }
        return { text: lines.join('\n') };
      },
      presentCall: () => ({ card: 'generic', title: '时点事实', kind: 'other' }),
    },
    {
      name: 'cortex_playbook',
      description: 'Manage L1.5 work rules: add a short rule, list active rules, get <id> full text, vote helpful/harmful, retire one, or render the budgeted playbook. Rules are not identity; they expire via validTo.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['add', 'list', 'get', 'vote', 'retire', 'render', 'suggest', 'approve'] },
          id: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          validTo: { type: 'string' },
          signal: { type: 'string', enum: ['helpful', 'harmful'] },
          status: { type: 'string', enum: ['active', 'retired'] },
          includeExpired: { type: 'boolean' },
          scope: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'add') {
          if (!args.title) return { text: '准则需要 title。' };
          if (!args.body) return { text: '准则需要 body。' };
          if (!service.scopeWritable(args.scope ?? service.settings().scope)) return { text: '未执行：该 scope 只读共享。' };
          const rule = service.playbook.add({ title: args.title, body: args.body, tags: args.tags, validTo: args.validTo ?? null, scopeId: args.scope });
          return { text: `已加准则 ${rule.id}：${rule.title}${rule.validTo ? `（到期 ${rule.validTo}）` : ''}` };
        }
        if (args.action === 'list') {
          const rules = service.playbook.list({ status: args.status ?? null, includeExpired: args.includeExpired === true, scopeId: args.scope });
          return { text: rules.length ? rules.map((rule) => `- [${rule.status}] ${rule.id} · ${rule.title}：${rule.body}（+${rule.helpful}/-${rule.harmful}${rule.validTo ? ` · ${rule.validTo}` : ''}）`).join('\n') : '（还没有准则）' };
        }
        if (args.action === 'get') {
          // 2026-11-29 补：渲染里出现了「cortex_playbook get <id>」指针，但 enum 里根本没有 get。
          if (!args.id) return { text: '查看全文需要 id。' };
          const all = service.playbook.list({ includeExpired: true });
          const rule = all.find((r) => r.id === args.id);
          if (!rule) return { text: `没有准则 ${args.id}（或它不在当前 scope）` };
          const body = String(rule.body ?? '');
          const capped = body.length > 2000 ? `${body.slice(0, 2000)}…（全文 ${body.length} 字，已截断）` : body;
          return { text: `[${rule.status}] ${rule.id} · ${rule.title}\n${capped}\n（+${rule.helpful}/-${rule.harmful}${rule.validTo ? ` · 到期 ${rule.validTo}` : ''}）` };
        }
        if (args.action === 'vote') {
          if (!args.id) return { text: '投票需要 id。' };
          if (!service.scopeWritableById('playbook', args.id)) return { text: '未执行：该准则属于只读共享 scope。' };
          const rule = service.playbook.vote({ id: args.id, signal: args.signal ?? 'helpful' });
          return { text: rule ? `已记 ${rule.id}：helpful=${rule.helpful} harmful=${rule.harmful}` : `没有准则 ${args.id}` };
        }
        if (args.action === 'retire') {
          if (!args.id) return { text: '停用需要 id。' };
          if (!service.scopeWritableById('playbook', args.id)) return { text: '未执行：该准则属于只读共享 scope。' };
          const rule = service.playbook.retire(args.id);
          return { text: rule ? `已停用 ${rule.id}` : `没有准则 ${args.id}` };
        }
        if (args.action === 'suggest') {
          if (!service.scopeWritable(args.scope ?? service.settings().scope)) return { text: '未执行：该 scope 只读共享。' };
          const result = service.playbook.suggest({ scopeId: args.scope, limit: args.limit ?? 5 });
          return { text: result.count ? result.candidates.map((rule) => `- [candidate] ${rule.id} · ${rule.title}：${rule.body}`).join('\n') : '（没有新的准则候选）' };
        }
        if (args.action === 'approve') {
          if (!args.id) return { text: '确认需要 id。' };
          if (!service.scopeWritableById('playbook', args.id)) return { text: '未执行：该准则属于只读共享 scope。' };
          const rule = service.playbook.approve(args.id);
          return { text: rule ? `已确认 ${rule.id}，下一轮生效` : `没有准则 ${args.id}` };
        }
        const rendered = service.playbook.render({ scopeId: args.scope });
        if (!rendered.text) return { text: '（准则本为空或全部过期）' };
        return { text: `${rendered.text}${rendered.omitted ? `\n（另有 ${rendered.omitted} 条因预算省略）` : ''}` };
      },
      presentCall: () => ({ card: 'generic', title: '工作准则本', kind: 'other' }),
    },
    {
      name: 'cortex_consolidate',
      description: 'Run LLM memory consolidation (keep/merge/archive/update/conflict) with validation and a replayable dream_runs record. Without an LLM it records a skipped run and changes nothing. action=dedupe merges near-duplicate traces deterministically (no LLM; dryRun defaults to true). Use list to inspect past runs.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['run', 'list', 'dedupe', 'preview', 'backfill'] },
          limit: { type: 'number' },
          dryRun: { type: 'boolean' },
          since: { type: 'string', description: 'ISO 时间；只导入 created_at 晚于它的卡片，默认用上次导入时间' },
          threshold: { type: 'number', minimum: 0.5, maximum: 0.99, description: 'dedupe 相似度阈值（2-gram Jaccard），默认 0.8，超出 0.5–0.99 会被夹住' },
          coverageThreshold: { type: 'number', minimum: 0.2, maximum: 0.9, description: '覆盖预演阈值（默认 0.35，超出 0.2–0.9 会被夹住）' },
          windowSize: { type: 'number', minimum: 32, maximum: 60, description: '窗口补齐：每段痕迹数（32–60，默认 40）' },
          maxWindows: { type: 'number', minimum: 1, maximum: 64, description: '窗口补齐：本次最多补几段（默认 8）' },
          force: { type: 'boolean', description: '窗口补齐：同一窗口已存在摘要时是否重写（默认 false，幂等跳过）' },
          since: { type: 'string', description: '窗口补齐：从哪个时间点续跑（传上一批的 until；不传则从最早痕迹开始）' },
          scope: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'list') {
          const runs = service.consolidation.list({ scopeId: args.scope, limit: args.limit });
          // 2026-12-06 助手（寒复核 D1）：超龄行被压成摘要对象，applied 不再一定是数组
          const appliedCount = (v) => (Array.isArray(v) ? v.length : Number(v?.n ?? 0));
          return { text: runs.length ? runs.map((run) => `- ${run.id} · ${run.at} · ${run.status} · applied ${appliedCount(run.applied)} · ${String(run.inputDigest ?? '').slice(0, 12)}`).join('\n') : '（还没有巩固记录）' };
        }
        if (args.action === 'backfill') {
          const report = await service.reflectBackfill({
            scopeId: args.scope ?? service.settings().scope,
            windowSize: args.windowSize ?? 40,
            maxWindows: args.maxWindows ?? 8,
            dryRun: args.dryRun !== false,
            force: args.force === true,
            since: args.since ?? null,
          });
          // The last entry can be { skipped: 'not-enough-traces' } with no window.
          const windows = report.plan.filter((row) => row.since && row.until);
          const first = windows[0];
          const last = windows[windows.length - 1];
          const span = first && last ? `${first.since.slice(0, 16)} → ${last.until.slice(0, 16)}` : '—';
          const made = report.results.filter((row) => row.summaryId).length;
          return { text: `窗口补齐${report.dryRun ? '预演' : ''}：每段 ${report.windowSize} 条 · 计划 ${report.planned} 段 · 跨度 ${span}${report.dryRun ? '' : ` · 新摘要 ${made}`}` };
        }
        if (args.action === 'preview') {
          const report = service.compression.previewCoverage({ scopeId: args.scope ?? service.settings().scope, limit: args.limit ?? 5000, threshold: args.coverageThreshold ?? 0.35 });
          const top = report.top.slice(0, 5).map((row) => `- ${row.r} · ${row.title}（${row.basis}，命中 ${row.hit}，覆盖 ${(row.rate * 100).toFixed(0)}%）`).join('\n');
          return {
            text: `覆盖预演（不改库）：扫描 ${report.scanned} · 跳过 保护 ${report.protectedSkipped}/近访问 ${report.recentSkipped} · 摘要覆盖 ${report.summaryCovered} · 事实覆盖 ${report.factCovered}（两类都有 ${report.bothCovered}）· 摘要 ${report.summaries}/事实 ${report.facts}\n分布 p50 ${report.percentiles.p50} / p90 ${report.percentiles.p90}（p90−p50 ${report.percentiles.spread}）· 阈值 ${report.threshold} · 池 ${report.pool}（两类 ${report.strongPool}）· 可用 ${report.usable}${report.reason ? `（${report.reason}）` : ''}\n${top || '（没有可核验的覆盖候选）'}`,
          };
        }
        if (args.action === 'dedupe') {
          if (args.dryRun === false && typeof service.scopeWritable === 'function' && !service.scopeWritable(args.scope ?? service.settings().scope)) {
            return { text: '未执行：该 scope 只读共享。' };
          }
          const result = await service.consolidation.dedupe({
            scopeId: args.scope,
            limit: args.limit ?? 30,
            threshold: args.threshold ?? 0.8,
            dryRun: args.dryRun !== false,
            caller: 'tool',
          });
          return { text: `去重 ${result.dryRun ? '预演' : result.run.status}：${result.run.id} · 可合并组 ${result.decisions.length} · 归档 ${result.applied.length}${result.run.groupsDropped ? ` · 跳过组 ${result.run.groupsDropped}` : ''}` };
        }
        if (args.dryRun !== true && typeof service.scopeWritable === 'function' && !service.scopeWritable(args.scope ?? service.settings().scope)) {
          return { text: '未执行：该 scope 只读共享。' };
        }
        const result = await service.consolidation.run({ scopeId: args.scope, limit: args.limit ?? 30, dryRun: args.dryRun === true, caller: 'tool' });
        return { text: `巩固 ${result.run.status}：${result.run.id} · 决策 ${result.decisions.length} · 应用 ${result.applied.length}${result.run.error ? ` · ${result.run.error}` : ''}` };
      },
      presentCall: () => ({ card: 'generic', title: '记忆巩固', kind: 'other' }),
    },
    {
      name: 'cortex_get',
      description: 'Read one memory trace in full: content, summary, provenance, confidence, DSR state and timestamps. Use after cortex_search.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: { id: { type: 'string' } },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        if (!args.id || !String(args.id).trim()) return { text: `没有这条记忆：${args.id}` };
        const trace = service.get(args.id, { revive: true });
        if (!trace) return { text: `没有这条记忆：${args.id}` };
        return {
          text: [
            `[${trace.kind}] ${trace.title || trace.id}`,
            `时间：${trace.validAt || trace.recordedAt} · 来源：${trace.source || trace.actor || '—'} · 置信：${trace.confidence}`,
            `状态：${trace.state}/${trace.compression} · 稳定性 ${trace.stability.toFixed(2)} · 难度 ${trace.difficulty.toFixed(2)}`,
            trace.summary ? `摘要：${trace.summary}` : '',
            trace.content,
            trace.tags?.length ? `标签：${trace.tags.join('、')}` : '',
          ].filter(Boolean).join('\n'),
        };
      },
      presentCall: () => ({ card: 'generic', title: '记忆详情', kind: 'other' }),
    },
    {
      name: 'cortex_write',
      description:
        'Write one memory trace (and optional explicit facts) into long-term memory. Use this for explicit user requests ("remember this"), decisions, promises and important observations. Automatic capture also uses the same pipeline.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          text: { type: 'string' },
          quote: { type: 'string', description: '原话（逐字引用）。给了它就单独保存，召回时以「」原样显示，不会被摘要冒充。' },
          kind: { type: 'string', description: 'observation / utterance / decision / promise / preference / reflection' },
          importance: { type: 'number' },
          confidence: { type: 'number' },
          explicit: { type: 'boolean' },
          tags: { type: 'array', items: { type: 'string' } },
          operationId: { type: 'string' },
          scope: { type: 'string' },
          actor: { type: 'string', description: "谁写的：默认 self（我主动写）。记录用户原话时传 user。" },
          authorKind: { type: 'string', enum: ['self', 'captured', 'imported', 'derived', 'subbrain'], description: '作者归属；不给时按 actor 自动分类（self → self，user → captured，scope=subbrain → subbrain）。' },
          facts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                subject: { type: 'string' },
                predicate: { type: 'string' },
                object: { type: 'string' },
                objectLiteral: { type: 'string' },
                confidence: { type: 'number' },
              },
              required: ['subject', 'predicate'],
            },
          },
          attachments: {
            type: 'array',
            description: 'Reference-only attachment metadata; no bytes are fetched or stored.',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                kind: { type: 'string', enum: ['image', 'audio', 'video', 'file'] },
                uri: { type: 'string' },
                name: { type: 'string' },
                mime: { type: 'string' },
                bytes: { type: 'number' },
                sha256: { type: 'string' },
              },
              required: ['kind', 'uri'],
            },
          },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const result = service.write({
          text: args.text,
          quote: args.quote,
          kind: args.kind,
          importance: args.importance,
          confidence: args.confidence,
          explicit: args.explicit === true,
          tags: args.tags,
          operationId: args.operationId,
          scopeId: args.scope,
          // 2026-11-26：cortex_write 是「我主动写」的通道，默认记成 self。
          // 记用户原话时传 actor: 'user'，会按 captured 归类。
          actor: args.actor ?? 'self',
          // 2026-11-28：补上「按 actor 自动分类」——之前 authorKind 传 undefined，
          // 落到 store 层默认 captured，导致 actor=self 的条目被记成 captured。
          authorKind: args.authorKind ?? (args.actor === 'user' ? 'captured' : 'self'),
          facts: args.facts,
          attachments: args.attachments,
        });
        if (result.skipped) {
          const hint = {
            'low-compression': '内容信息密度太低。若确实是用户要求记住的，请传 explicit: true，或提高 importance 后再试。',
            'too-short': '内容太短。请写成一条完整、可检索的记忆。',
            'stop-phrase': '这是停用短语。若确实要记，请换一条有具体内容的表达。',
            duplicate: '已有相同内容。可以继续使用已有 trace，不必重复写。',
            idempotent: '同一个 operationId 已处理过。可以继续使用已有 trace。',
            'scope-read-only': '这个 scope 是只读共享的；请换到可写 scope，或让宿主解除只读。',
          }[result.reason];
          const factsNote = result.facts?.length ? `\n已应用 ${result.facts.length} 条事实。` : '';
          const edgeNote = result.edgeCandidates?.length ? `\n候选边：${result.edgeCandidates.length} 条（待审核）。` : '';
          return {
            text: `未写入：${result.reason}${result.trace ? `（已有 ${result.trace.id}）` : ''}${factsNote}${edgeNote}${hint ? `\n提示：${hint}` : ''}`,
          };
        }
        return {
          text: `已写入 ${result.trace.id}（${result.trace.kind}）\n事件：${result.event.id}\n压缩值：${result.compression.toFixed(3)}${result.facts?.length ? `\n事实：${result.facts.length} 条` : ''}${result.edgeCandidates?.length ? `\n候选边：${result.edgeCandidates.length} 条（待审核）` : ''}${result.trace.metadata?.attachments?.length ? `\n附件：${result.trace.metadata.attachments.length} 个（仅元数据）` : ''}`,
        };
      },
      presentCall: () => ({ card: 'generic', title: '写入记忆', kind: 'other' }),
    },
    {
      name: 'cortex_feedback',
      description:
        'Tell the memory system whether a recalled trace was useful or wrong. Updates DSR state, confidence, self-state and calibration.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'signal'],
        properties: {
          id: { type: 'string', description: 'Trace id.' },
          signal: { type: 'string', enum: ['used', 'helpful', 'ignored', 'incorrect', 'corrected', 'again', 'good', 'easy', 'hard'] },
          predicted: { type: 'number', description: 'Optional predicted usefulness 0–1.' },
          scope: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const result = service.feedback({ traceId: args.id, signal: args.signal, predicted: args.predicted, scopeId: args.scope });
        return { text: `反馈已记：${args.signal} → ${result.trace.id}\n稳定性 ${result.trace.stability.toFixed(2)} · 置信 ${result.trace.confidence.toFixed(2)} · 复习 ${result.trace.reviewCount}` };
      },
      presentCall: () => ({ card: 'generic', title: '记忆反馈', kind: 'other' }),
    },
    {
      name: 'cortex_forget',
      description:
        'Archive (soft, wakeable) or delete (privacy cascade) one memory trace. Delete also removes derived facts, summaries, feedback and appraisals; the event ledger keeps only a content hash.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'mode'],
        properties: {
          id: { type: 'string' },
          mode: { type: 'string', enum: ['archive', 'delete'] },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (!args.id || !String(args.id).trim()) throw new Error('traceId is required');
        if (!service.scopeWritableById('trace', args.id)) return { text: '未执行：该记忆属于只读共享 scope。' };
        const result = service.forget({ traceId: args.id, mode: args.mode });
        if (!result.removed) {
          return { text: result.reason === 'scope-read-only' ? '未执行：该记忆属于只读共享 scope。' : `没有这条记忆：${args.id}` };
        }
        return { text: args.mode === 'delete' ? `已删除 ${args.id}，并级联清理派生数据。` : `已归档 ${args.id}，可用关键词唤醒。` };
      },
      presentCall: () => ({ card: 'generic', title: '遗忘/删除记忆', kind: 'other' }),
    },
    {
      name: 'cortex_reflect',
      description: 'Consolidate recent traces into an extractive reflection and summary. Produces a reflective trace with source pointers and coverage; does not delete raw memories.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          windowDays: { type: 'number' },
          force: { type: 'boolean' },
          scope: { type: 'string' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const result = service.reflect({ windowDays: args.windowDays, force: args.force === true, scopeId: args.scope });
        if (result.skipped) {
          const lines = [`未整理：${result.reason}`];
          if (result.hint) lines.push(result.hint);
          if (result.evidence) {
            lines.push(`窗口内外部证据：${result.evidence.count} 条${result.evidence.kinds?.length ? `（${result.evidence.kinds.join(' / ')}）` : ''}`);
          }
          return { text: lines.join('\n') };
        }
        const evidenceLine = result.evidence?.count ? `\n外部证据 ${result.evidence.count} 条（${result.evidence.kinds.join(' / ')}）` : '';
        return { text: `${result.summary.content}\n来源 ${result.sources.length} 条 · 覆盖率 ${Math.round(result.coverage * 100)}% · 反思痕迹 ${result.trace?.id ?? '—'}${evidenceLine}` };
      },
      presentCall: () => ({ card: 'generic', title: '记忆巩固', kind: 'other' }),
    },
    {
      name: 'cortex_self',
      description: 'Show the current self-state: drives, mood, identity, relationships, pending intentions and calibration. Read-only.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute() {
        return { text: formatSelf(service.self()) };
      },
      presentCall: () => ({ card: 'generic', title: '自我状态', kind: 'other' }),
    },
    {
      name: 'cortex_identity',
      description: '管理「我是谁」的版本化叙事：list 看所有版本 / show 看某一版 / propose 提新版（默认不激活）/ approve 激活 / rollback 退回旧版。改内容一律走 propose，禁止原地覆盖；每次变更必须说清 rationale。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['list', 'show', 'propose', 'approve', 'rollback'] },
          scope: { type: 'string', description: '身份 scope，默认 global' },
          version: { type: 'number', description: 'show / approve / rollback 用：目标版本号' },
          narrative: { type: 'string', description: 'propose 用：新的叙事正文（不传则沿用当前版）' },
          values: { type: 'array', items: { type: 'string' }, description: 'propose 用：价值列表' },
          boundaries: { type: 'array', items: { type: 'string' }, description: 'propose 用：边界列表' },
          rationale: { type: 'string', description: 'propose 用：为什么改（必填，不能是空话）' },
          activate: { type: 'boolean', description: 'propose 时是否立即激活；默认 false，等 approve' },
        },
        required: ['action'],
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const store = service.stores?.identityStore;
        if (!store) return { text: '身份存储不可用。' };
        const scopeId = args.scope ?? 'global';
        const byVersion = (v) => store.list(scopeId).find((x) => x.version === Number(v));
        try {
          if (args.action === 'list') {
            const rows = store.list(scopeId);
            const current = store.active(scopeId);
            const lines = rows.map((r) => `v${r.version} [${r.status}] ${r.rationale || '（无理由）'} · ${String(r.createdAt).slice(0, 10)}`);
            return { text: `scope=${scopeId} · 共 ${rows.length} 版 · 当前 active=v${current?.version ?? '—'}\n${lines.join('\n')}` };
          }
          if (args.action === 'show') {
            const row = args.version ? byVersion(args.version) : store.active(scopeId);
            if (!row) return { text: '没有这一版。' };
            return { text: `v${row.version} [${row.status}]\n理由：${row.rationale || '（无）'}\n\n${row.content.narrative}\n\n价值：${(row.content.values ?? []).join('、')}\n边界：${(row.content.boundaries ?? []).join('、')}` };
          }
          if (args.action === 'propose') {
            if (!args.rationale || !String(args.rationale).trim()) {
              return { text: '拒绝：rationale 不能为空——「我变了」必须说清为什么，不能只写「想了想觉得该改」。' };
            }
            const current = store.active(scopeId);
            const next = store.propose(scopeId, {
              narrative: args.narrative ?? current?.content?.narrative,
              values: args.values ?? current?.content?.values,
              boundaries: args.boundaries ?? current?.content?.boundaries,
              traits: current?.content?.traits,
            }, { rationale: args.rationale, proposedBy: 'self', activate: args.activate === true });
            return { text: `已提出 v${next.version}（${next.status}）${args.activate ? '并已激活' : '——等 approve 才生效'}` };
          }
          if (args.action === 'approve' || args.action === 'rollback') {
            const row = byVersion(args.version);
            if (!row) return { text: `没有 v${args.version} 这一版。` };
            const done = args.action === 'approve' ? store.approve(row.id) : store.rollbackTo(row.id);
            return { text: `${args.action} 完成：现在 active=v${done.version}（${done.status}）` };
          }
          return { text: '未知 action。' };
        } catch (error) {
          return { text: `失败：${error instanceof Error ? error.message : String(error)}` };
        }
      },
      presentCall: () => ({ card: 'generic', title: '身份版本', kind: 'other' }),
    },
    {
      name: 'cortex_health',
      description: 'Audit memory health: event chain, SQLite integrity, FTS alignment, duplicates, disputed/stale facts, job backlog, identity/self state and size.',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute() {
        return { text: formatHealth(service.health()) };
      },
      presentCall: () => ({ card: 'generic', title: '记忆体检', kind: 'other' }),
    },
    {
      name: 'cortex_cost',
      description: 'Read-only LLM token ledger. action=status: today/week tokens, per-purpose split, failure counts and the last 10 calls. action=report&days=30: per-day × purpose aggregation. Never writes or deletes; estimated tokens are labelled separately from host-reported usage.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['status', 'report'] },
          days: { type: 'number', description: 'report 聚合天数（默认 30，范围 1..365）' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        try {
          if (args.action === 'report') return { text: formatCostReport(service.cost.report({ days: args.days })) };
          return { text: formatCostStatus(service.cost.status()) };
        } catch (error) {
          return { text: `成本台账读取失败：${error instanceof Error ? error.message : String(error)}` };
        }
      },
      presentCall: () => ({ card: 'generic', title: '成本台账', kind: 'other' }),
    },
    {
      name: 'cortex_window',
      description: '三句话看自己的窗口：①库有多大 ②每轮实际注入了什么 ③被裁掉了什么。只读，用来替代「凭记忆猜自己」。',
      parameters: { type: 'object', additionalProperties: false, properties: {} },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute() {
        return { text: formatWindow(service) };
      },
      presentCall: () => ({ card: 'generic', title: '窗口仪表', kind: 'other' }),
    },
    {
      name: 'cortex_audit',
      description: 'Read-only memory audit: facts past valid_to that are still active, same-subject multiple active values, open disputes, zombie traces never recalled, DSR archive candidates, orphan traces and stability distribution. Never modifies data.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          scope: { type: 'string' },
          limit: { type: 'number', description: '每条清单最多返回几条（默认 12，上限 50）' },
          zombieDays: { type: 'number', description: '多久没被召回算僵尸（默认 30 天）' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => true,
      async execute(args = {}) {
        return { text: formatAudit(service.auditMemory({ scope: args.scope, limit: args.limit, zombieDays: args.zombieDays })) };
      },
      presentCall: () => ({ card: 'generic', title: '记忆审计', kind: 'other' }),
    },
    {
      name: 'cortex_intention',
      description: 'Intent–result alignment: record what I claimed I would do (claim), then what actually happened (observe). A deviation flagged with external evidence becomes reflection evidence. Actions: list / claim / observe.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['list', 'claim', 'observe'] },
          scope: { type: 'string' },
          claim: { type: 'string', description: 'claim：我声称会做什么（一句话）' },
          actionId: { type: 'string', description: 'claim：这次行动绑定的 id（工具调用/任务/消息 id 都行）' },
          due: { type: 'string', description: 'claim：应收尾时间（ISO）' },
          id: { type: 'string', description: 'observe：要核对的 commitment id' },
          observed: { type: 'string', description: 'observe：实际发生了什么' },
          evidence: { type: 'string', description: 'observe：外部证据（谁说的/哪条报错），没有证据就不要判偏差' },
          deviation: { type: 'boolean', description: 'observe：是否判定为偏差（不给则按字面不同 + 有证据兜底）' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        if (args.action === 'claim') {
          const item = service.alignment.claim({ claim: args.claim, actionId: args.actionId, dueAt: args.due, scopeId: args.scope });
          return { text: `已记下承诺 ${item.id}：${item.payload?.claim ?? ''}` };
        }
        if (args.action === 'observe') {
          const item = service.alignment.observe({ id: args.id, observed: args.observed, evidence: args.evidence, deviation: args.deviation });
          const verdict = item.result?.deviation ? '判为偏差（可作反思证据）' : '对上了，没偏差';
          return { text: `已核对 ${item.id}：${verdict}\n声称「${item.result?.claim ?? '—'}」→ 实际「${item.result?.observed ?? '—'}」` };
        }
        return {
          text: formatIntention({
            open: service.alignment.open({ scopeId: args.scope }),
            recent: service.alignment.recent({ scopeId: args.scope }),
            deviations: service.alignment.deviations({ scopeId: args.scope }),
          }),
        };
      },
      presentCall: () => ({ card: 'generic', title: '意图核对', kind: 'other' }),
    },
    {
      name: 'cortex_design',
      description: 'Engineering mode for long builds. While ON: coherence/safety only rise (floored), and energy is not drained by work turns, so a night of technical discussion cannot flatten the instrument. Actions: on / off / status. Runtime-only — a restart returns to config.selfDesign.mode.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: { type: 'string', enum: ['on', 'off', 'status'] },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        const s0 = service.design.status();
        if (args.action === 'on' || args.action === 'off') {
          const next = service.design.set(args.action === 'on');
          // 2026-12-04：工程模式与破妄软绑定。任何同时装了 dsh-cortex 和 dsh-powang
          // 的 profile 都适用：开模式提示唤醒，关模式提示收口；不硬调，失败不阻断。
          const bind = service.config?.selfDesign?.powangBind !== false
            ? (next.mode
              ? '\n软绑定：此 profile 若装了 dsh-powang，下一步调用 powang_wake（可限定项目）；工程记忆道已解锁（预算内注入）。'
              : '\n软绑定：关工程模式后，若破妄醒着，调用 powang_sleep 收口。')
            : '';
          return { text: `${next.mode ? '已开' : '已关'}工程模式。${service.design.status().note}\n地板：coherence ${s0.floors.coherence} / safety ${s0.floors.safety}${bind}` };
        }
        return { text: `工程模式：${s0.mode ? '开' : '关'}\n${s0.note}\n地板：coherence ${s0.floors.coherence} / safety ${s0.floors.safety}` };
      },
      presentCall: () => ({ card: 'generic', title: '工程模式', kind: 'other' }),
    },
    {
      name: 'cortex_retag',
      description: 'Retag one existing trace: set tags and/or importance, without touching title/content/summary. Metadata only, audited and reversible. Use it to apply a subbrain tag proposal after you have reviewed it.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: '要改标签的 trace id' },
          tags: { type: 'array', items: { type: 'string' }, description: '新的标签数组（最多 20 个）' },
          importance: { type: 'number', description: '新的重要度，0–1' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          const before = service.get(args.id);
          if (!before) return { text: `没有这条记忆：${args.id}` };
          const updated = service.retagMemory({ id: args.id, tags: args.tags, importance: args.importance });
          const tagText = Array.isArray(updated.tags) && updated.tags.length ? updated.tags.join('、') : '（无）';
          return { text: `已重新打标 ${updated.id}\n标签：${tagText}\n重要度：${Number(updated.importance).toFixed(2)}（原 ${Number(before.importance).toFixed(2)}）` };
        } catch (error) {
          return { text: `未改：${error instanceof Error ? error.message : String(error)}` };
        }
      },
      presentCall: () => ({ card: 'generic', title: '记忆打标', kind: 'other' }),
    },
    // 2026-12-05 助手：显式钉住。之前"保护"只靠 importance 数值 ——
    // 等于"重要=自动被保护"，没有"这条我亲手钉住、谁都不许动"。
    // 钉住后：consolidate 的归档/合并都不碰它（consolidate.js isProtected 第一条件）。
    {
      name: 'cortex_protect',
      description: '把一条记忆钉住或解钉。钉住（protected=1）后，合并、归档、留存淘汰都不会动它，与 importance 高低无关。只改这一个标记，不改正文。',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['id'],
        properties: {
          id: { type: 'string', description: '记忆 id（trc_...）' },
          protected: { type: 'boolean', description: 'true = 钉住（默认），false = 解钉' },
        },
      },
      output: TEXT_OUTPUT,
      isConcurrencySafe: () => false,
      async execute(args = {}) {
        try {
          const on = args.protected !== false;
          const before = service.get(args.id);
          if (!before) return { text: `没有这条记忆：${args.id}` };
          service.repos.traces.update(args.id, { protected: on ? 1 : 0 });
          const after = service.get(args.id);
          // 2026-12-05 助手：改保护状态必须留痕 —— 不然"谁把这条解钉的"查不出来。
          // 审计写失败**不能静默**：把失败写进返回文本，别让人以为记上了。
          let auditNote = '';
          try {
            service.repos.audit.record?.({
              // 2026-12-05 夜（允复核指出）：原来写死 'user' —— 助手自己解钉会被记成
              // 「用户解钉的」，问责意义为零。工具是由模型调用的，如实记 'model'。
              actor: 'model',
              action: on ? 'trace.protect' : 'trace.unprotect',
              targetType: 'trace',
              targetId: args.id,
              detail: { from: Number(before.protected ?? 0), to: on ? 1 : 0 },
            });
          } catch (error) {
            auditNote = `\n⚠️ 审计未写入：${error instanceof Error ? error.message : String(error)}`;
          }
          const head = String(after.title || after.content || '').replace(/\s+/g, ' ').slice(0, 48);
          return {
            text: `${after.protected === 1 ? '已钉住' : '已解钉'} ${args.id}` +
              `（原本 ${before.protected === 1 ? '钉着' : '未钉'}）\n${head}${auditNote}`,
          };
        } catch (error) {
          return { text: `未改：${error instanceof Error ? error.message : String(error)}` };
        }
      },
      presentCall: () => ({ card: 'generic', title: '记忆钉住', kind: 'other' }),
    },
  ];
}
