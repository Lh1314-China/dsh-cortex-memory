import { hashText } from '../core/ids.js';
import { clamp, nowIso } from '../core/time.js';
import { estimateTokens } from '../memory/tokenizer.js';
import { initialStability, dsrTypeForKind } from '../memory/dsr.js';
import { parseTemporal } from '../memory/temporal.js';
import { CortexError, ERROR_CODES } from '../core/errors.js';
import { scanText } from '../guardian/scanner.js';

const HIGH_SIGNAL = [
  { pattern: /决定|确定|定了|采用|选择/, kind: 'decision', weight: 0.22 },
  { pattern: /答应|承诺|会买|会去|会一直|说好/, kind: 'promise', weight: 0.2 },
  { pattern: /喜欢|爱|讨厌|不喜欢|偏好|prefer/i, kind: 'preference', weight: 0.18 },
  { pattern: /难过|开心|心疼|累了|焦虑|温暖|害怕|生气/, kind: 'emotion', weight: 0.16 },
  { pattern: /记住|别忘了|重要|一定要/, kind: 'instruction', weight: 0.2 },
];

const EMOTION_VALENCE = [
  [/开心|高兴|温暖|喜欢|爱|甜|安心/, 0.7],
  [/难过|伤心|心疼|焦虑|害怕|生气|累|孤独/, -0.6],
];

const STOP_PHRASES = new Set(['嗯', '好', '好的', '谢谢', '在吗', '收到', 'ok', 'okay']);

// Second line of defense: capture paths that bypass the host runtime must not
// store raw host-injected context. Only a strong marker at the very start
// counts, so a user talking *about* these markers is still stored.
const INJECTED_HEAD = /^(?:Time sampled|Elapsed since the preceding|Current runtime context\.|Browser time zone for this request:|<system-reminder>|<goal_round>|<goal_complete|\[SCHEDULE REMINDER|This is a scheduled message from the user|reminders_json:|Objective:\s*")/i;

export function isInjectedNoise(value) {
  return INJECTED_HEAD.test(String(value ?? '').trimStart().slice(0, 160));
}

export function scoreTraceText(text, { kind = null, importance = null } = {}) {
  const value = String(text ?? '').trim();
  let importanceScore = Number.isFinite(importance) ? clamp(importance, 0, 1) : 0.26;
  let candidateKind = kind || 'utterance';
  let valence = 0;
  if (!kind) {
    let best = null;
    for (const signal of HIGH_SIGNAL) {
      if (signal.pattern.test(value) && (!best || signal.weight > best.weight)) best = signal;
    }
    if (best) {
      candidateKind = best.kind;
      importanceScore += best.weight;
    }
  }
  for (const [pattern, v] of EMOTION_VALENCE) {
    if (pattern.test(value)) valence = v;
  }
  const salience = clamp(0.3 + Math.abs(valence) * 0.6 + Math.min(0.2, value.length / 500), 0, 1);
  importanceScore += Math.min(0.06, value.length / 1000);
  if (salience > 0.6) importanceScore += 0.05;
  return {
    kind: candidateKind,
    importance: clamp(importanceScore, 0, 1),
    salience,
    valence,
    arousal: clamp(Math.abs(valence) * 0.8 + 0.1, 0, 1),
  };
}

export function compressionValue(text, { importance = 0.5, salience = 0.5 } = {}) {
  const cost = Math.max(1, estimateTokens(text));
  return (importance * (0.6 + salience * 0.8)) / cost;
}

export function createEncodeEngine({
  events,
  traces,
  entities = null,
  facts = null,
  edges = null,
  audit = null,
  vector = null,
  config = {},
} = {}) {
  if (!events || !traces) throw new CortexError(ERROR_CODES.INVALID_INPUT, 'encode engine needs events and traces');
  const minChars = config.minContentChars ?? 2;
  const minCompression = config.minCompressionValue ?? 0.08;
  // 2026-11-26 助手自改：DSR 初值层（initialStability + TYPE_BASE_STABILITY）
  // 从落地起就有实现却从未接线，活库里 3088/3089 条 stability 恒为 1——
  // identity/promise 与闲聊同速衰减。默认接线，可用 dsr.initialStability=false 单点关回旧行为。
  const useInitialStability = config.dsr?.initialStability !== false;
  const maximumStability = Number(config.dsr?.maximumStability) || 3650;
  // 2026-11-26 助手自建：作者归属。只在写入时定，不参与检索打分——
  // 先把「这条是谁写的」记准，再谈要不要按来源排序。
  const markPendingSelfWrites = config.features?.pendingSelfWrites !== false;

  const SELF_ACTORS = new Set(['self', 'system']);
  const SELF_SOURCES = new Set(['agency:inner', 'policy', 'config']);

  function classifyAuthor({ input, kind }) {
    if (typeof input.authorKind === 'string' && input.authorKind) {
      return { authorKind: input.authorKind, authorId: input.authorId ?? null, authorConfidence: input.authorConfidence ?? null };
    }
    const actor = String(input.actor ?? 'user');
    const source = String(input.source ?? '');
    const metadata = input.metadata && typeof input.metadata === 'object' ? input.metadata : {};
    const authorId = actor;
    // 2026-11-27：副脑产出走独立归属，和「我写的」「捕获的」分开。
    if (metadata.subbrain === true || source.startsWith('subbrain:') || input.scopeId === 'subbrain') {
      return { authorKind: 'subbrain', authorId: input.authorId ?? authorId, authorConfidence: input.authorConfidence ?? 0.6 };
    }
    if (metadata.imported === true || source.startsWith('shiori:') || source === 'import') {
      return { authorKind: 'imported', authorId, authorConfidence: input.authorConfidence ?? 0.6 };
    }
    if (source === 'extractor' || metadata.derivedFrom) {
      return { authorKind: 'derived', authorId, authorConfidence: input.authorConfidence ?? 0.7 };
    }
    if (SELF_ACTORS.has(actor) || SELF_SOURCES.has(source) || kind === 'reflection') {
      return { authorKind: 'self', authorId, authorConfidence: input.authorConfidence ?? 0.7 };
    }
    return { authorKind: 'captured', authorId, authorConfidence: input.authorConfidence ?? (actor === 'user' ? 0.8 : 0.65) };
  }

  function applyFacts(rawFacts, { scopeId, recordedAt, sourceEventId }) {
    const resolved = [];
    if (!Array.isArray(rawFacts) || !entities || !facts) return resolved;
    for (const raw of rawFacts) {
      if (!raw || !raw.subject || !raw.predicate) continue;
      const subject = entities.upsert({ scopeId, name: raw.subject, type: raw.subjectType || 'concept' });
      let objectId = null;
      const objectLiteral = raw.objectLiteral ?? null;
      if (raw.object && !raw.objectLiteral) {
        const object = entities.upsert({ scopeId, name: raw.object, type: raw.objectType || 'concept' });
        objectId = object.id;
      }
      const resolution = facts.resolve({
        scopeId,
        subjectId: subject.id,
        predicate: raw.predicate,
        objectId,
        objectLiteral,
        validFrom: raw.validFrom || recordedAt,
        validTo: raw.validTo || null,
        recordedAt,
        confidence: raw.confidence ?? 0.7,
        sourceEventId,
      });
      resolved.push(resolution);
    }
    return resolved;
  }

  function queueFactEdges(resolvedFacts, { scopeId, sourceEventId, sourceTraceId }) {
    if (!edges || !Array.isArray(resolvedFacts) || resolvedFacts.length === 0) return [];
    const queued = [];
    for (const resolution of resolvedFacts) {
      const fact = resolution?.fact;
      if (!fact?.subjectId || !fact?.objectId || fact.status !== 'active') continue;
      try {
        queued.push(edges.addCandidate({
          scopeId,
          fromId: fact.subjectId,
          toId: fact.objectId,
          rel: fact.predicate,
          weight: fact.confidence ?? 0.5,
          confidence: fact.confidence ?? 0.5,
          sourceEventId,
          sourceTraceId,
          evidence: { factId: fact.id ?? null, validFrom: fact.validFrom ?? null },
        }));
      } catch {
        /* a bad candidate should not fail the write */
      }
    }
    return queued;
  }

  function encode(input = {}) {
    const original = String(input.text ?? input.content ?? '').trim();
    const scanned = scanText(original);
    let text = scanned.text.trim();
    if (text.length < minChars) return { skipped: true, reason: 'too-short' };
    if (STOP_PHRASES.has(text.toLowerCase())) return { skipped: true, reason: 'stop-phrase' };
    if (!input.explicit && isInjectedNoise(text)) return { skipped: true, reason: 'injected-context' };
    const maxChars = Math.max(500, Number(config.maxContentChars) || 8000);
    const truncated = text.length > maxChars;
    if (truncated) text = `${text.slice(0, maxChars)} [truncated]`;
    const sensitivity = scanned.hasSecret ? 'secret' : (input.sensitivity || 'personal');
    const scopeId = input.scopeId || 'global';
    const now = input.now || Date.now();
    const recordedAt = input.recordedAt || nowIso(now);
    const scored = scoreTraceText(text, { kind: input.kind, importance: input.importance });
    const explicit = input.explicit === true || Boolean(input.kind);
    const compression = compressionValue(text, scored);
    if (!explicit && compression < minCompression) return { skipped: true, reason: 'low-compression', compression };

    const event = events.append({
      kind: input.eventKind || (input.actor === 'user' ? 'utterance' : 'observation'),
      actor: input.actor || 'user',
      scopeId,
      sessionId: input.sessionId || null,
      turnId: input.turnId || null,
      operationId: input.operationId || null,
      causationId: input.causationId || null,
      payload: {
        textHash: hashText(text),
        textLength: text.length,
        source: input.source ?? null,
        kind: scored.kind,
        explicit,
      },
      at: recordedAt,
    });

    const existing = traces.findByEvent(event.id);
    if (existing) {
      const factsApplied = applyFacts(input.facts, { scopeId, recordedAt, sourceEventId: event.id });
      const edgeCandidates = queueFactEdges(factsApplied, { scopeId, sourceEventId: event.id, sourceTraceId: existing.id });
      return { skipped: true, reason: 'idempotent', event, trace: existing, facts: factsApplied, edgeCandidates };
    }

    const duplicate = traces.findByHash(scopeId, hashText(text));
    if (duplicate) {
      const factsApplied = applyFacts(input.facts, { scopeId, recordedAt, sourceEventId: event.id });
      const edgeCandidates = queueFactEdges(factsApplied, { scopeId, sourceEventId: event.id, sourceTraceId: duplicate.id });
      audit?.record?.({
        actor: input.actor || 'user',
        action: 'trace.duplicate',
        targetType: 'trace',
        targetId: duplicate.id,
        detail: { eventId: event.id, textHash: hashText(text), factsApplied: factsApplied.length, edgeCandidates: edgeCandidates.length },
      });
      return { skipped: true, reason: 'duplicate', event, trace: duplicate, facts: factsApplied, edgeCandidates };
    }

    const confidence = input.confidence ?? (input.actor === 'user' ? 0.8 : 0.65);
    const authorship = classifyAuthor({ input, kind: scored.kind });
    const pending = authorship.authorKind === 'self' && markPendingSelfWrites;
    const metadata = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata)
      ? { ...input.metadata }
      : {};
    if (pending && metadata.pending !== false) {
      metadata.pending = true;
      metadata.pendingSince = recordedAt;
    }
    // 2026-12-11（淬审查 P1 尾注）：注入扫描的结论以前只写进审计，召回时完全看不到。
    // 记到 metadata 上，渲染层据此加「含可疑指令」标记 —— 不当指令执行，但要说出来。
    if (scanned.hasInjection || metadata.quoteInjection === true) metadata.injection = true;
    // 2026-12-11（⑧ 落笔时的时空状语）：parseTemporal 早就写好、也测过，但一直没接线 ——
    // 于是记忆里只有「什么时候记的」，没有「说的是什么时候」。写入时把时间窗口存下来，
    // 召回层之后可以据此显示/过滤。解析不出来就不存，不编。
    const temporal = parseTemporal(String(input.text ?? input.content ?? ''), now);
    if (temporal) metadata.temporal = temporal;
    const stability = Number.isFinite(input.stability)
      ? input.stability
      : (useInitialStability
        ? initialStability({
          type: dsrTypeForKind(scored.kind),
          importance: scored.importance,
          salience: scored.salience,
          confidence,
          valence: scored.valence,
          maximumStability,
        })
        : 1);

    const trace = traces.insert({
      scopeId,
      kind: scored.kind,
      title: input.title || null,
      content: text,
      summary: input.summary || null,
      keywords: input.keywords || [],
      tags: input.tags || [],
      metadata,
      eventId: event.id,
      sessionId: input.sessionId || null,
      turnId: input.turnId || null,
      actor: input.actor || 'user',
      source: input.source ?? null,
      authorKind: authorship.authorKind,
      authorId: authorship.authorId,
      authorConfidence: authorship.authorConfidence,
      validAt: input.validAt || recordedAt,
      recordedAt,
      importance: scored.importance,
      confidence,
      salience: scored.salience,
      valence: scored.valence,
      arousal: scored.arousal,
      sensitivity: sensitivity,
      stability,
    });

    const resolvedFacts = applyFacts(input.facts, { scopeId, recordedAt, sourceEventId: event.id });
    const edgeCandidates = queueFactEdges(resolvedFacts, { scopeId, sourceEventId: event.id, sourceTraceId: trace.id });

    audit?.record?.({
      actor: input.actor || 'user',
      action: 'trace.create',
      targetType: 'trace',
      targetId: trace.id,
      detail: { eventId: event.id, kind: trace.kind, compression, truncated, findings: scanned.findings.map((item) => ({ type: item.type, rule: item.rule, severity: item.severity })) },
    });

    for (const resolution of resolvedFacts) {
      if (!resolution?.action || resolution.action === 'none') continue;
      audit?.record?.({
        actor: input.actor || 'user',
        action: `fact.${resolution.action}`,
        targetType: 'fact',
        targetId: resolution.fact?.id ?? null,
        detail: { traceId: trace.id, invalidated: resolution.invalidated?.map((fact) => fact.id) ?? [], disputeId: resolution.dispute?.id ?? null },
      });
    }

    // 2026-12-11 C 组（淬审查 P1）：向量写失败以前被静默吞掉——写入返回成功，
    // 语义检索却永远找不到这条。现在把状态带回返回值并记进审计；写入本身仍然不失败
    // （向量是可选的，不该阻断记忆落库），但「没进去」必须看得见。
    let vectorStatus = 'off';
    let vectorError = null;
    if (vector) {
      try {
        vector.upsert(trace.id, `${trace.title ?? ''} ${trace.content ?? ''} ${trace.summary ?? ''}`);
        vectorStatus = 'ok';
      } catch (error) {
        vectorStatus = 'failed';
        vectorError = error instanceof Error ? error.message : String(error);
        audit?.record?.({
          actor: 'system',
          action: 'vector.upsert-failed',
          targetType: 'trace',
          targetId: trace.id,
          detail: { error: vectorError },
        });
      }
    }

    return { skipped: false, event, trace, facts: resolvedFacts, edgeCandidates, compression, score: scored, truncated, vector: vectorStatus, vectorError };
  }

  return { encode, scoreTraceText, compressionValue };
}
