/**
 * LLM cost ledger (`llm_cost`). Append-only, read-only for callers.
 *
 * 2026-12-10 T2 约定（用户划的硬线）：
 * - tokens 来源必须分开：宿主 stream 给了 usage 才写 input/output/total；
 *   没给就三列全 NULL，source='estimated'，估算值只进 estimated_tokens。
 * - usage 优先级：finish > chunk。finish.usage 是整次调用的定论，chunk 只兜底；
 *   两处都在时按字段合并（mergeUsage），绝不相加——否则账本翻倍。
 * - chunk usage 按**增量**理解：多枚 chunk 会求和。宿主若发的是累计值，
 *   必须走 finish.usage（它会覆盖 chunk），否则账本翻倍（review P1-2）。
 * - 失败的调用也记（ok=0 + error_code），失败成本是看板重点。
 * - 写库失败每个实例只 warn 一次（实例级 flag），绝不影响主调用；失败次数从 health() 读。
 * - enabled=false 时 record() 第一行就返回，一个 INSERT 都不发。
 * - retainDays 只在「本进程每天第一次记账」时顺手清理，不在每次写入时扫表。
 */

const DAY_MS = 86_400_000;

function toInt(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function sumTokens(left, right) {
  if (left == null && right == null) return null;
  return (left ?? 0) + (right ?? 0);
}

/** Field-level view of one host usage object (no derived total). */
function usageFields(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = toInt(raw.inputTokens ?? raw.input_tokens ?? raw.promptTokens ?? raw.prompt_tokens);
  const output = toInt(raw.outputTokens ?? raw.output_tokens ?? raw.completionTokens ?? raw.completion_tokens);
  const declared = toInt(raw.totalTokens ?? raw.total_tokens);
  if (input == null && output == null && declared == null) return null;
  return { input, output, declared };
}

/** Normalize one host usage object (camelCase from DSH, snake_case tolerated). */
function usageOf(raw) {
  const fields = usageFields(raw);
  if (!fields) return null;
  return {
    inputTokens: fields.input,
    outputTokens: fields.output,
    totalTokens: fields.declared ?? sumTokens(fields.input, fields.output),
  };
}

function addUsage(accumulated, next) {
  const value = usageOf(next);
  if (!value) return accumulated;
  if (!accumulated) return { ...value };
  return {
    inputTokens: sumTokens(accumulated.inputTokens, value.inputTokens),
    outputTokens: sumTokens(accumulated.outputTokens, value.outputTokens),
    totalTokens: sumTokens(accumulated.totalTokens, value.totalTokens),
  };
}

/**
 * usage 优先级：finish > chunk。宿主两处都报 usage 时以 finish 为准，**不相加**；
 * finish 只带部分字段（例如只有 outputTokens）时，缺的字段才从 chunk 补齐。
 */
function mergeUsage(primary, fallback) {
  const top = usageFields(primary);
  if (!top) return usageOf(fallback);
  const bottom = usageFields(fallback);
  if (!bottom) return usageOf(primary);
  const inputTokens = top.input ?? bottom.input;
  const outputTokens = top.output ?? bottom.output;
  // 只有 primary 自己给全了 input/output 时才信它声明的 total；字段一旦混用，
  // 任何一方声明的 total 都不再对应合并后的字段，只能按字段重算。
  const declared = top.input != null && top.output != null ? top.declared : null;
  return { inputTokens, outputTokens, totalTokens: declared ?? sumTokens(inputTokens, outputTokens) };
}

export { usageOf, addUsage, mergeUsage };

function startOfDay(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function startOfWeek(ms) {
  const date = new Date(startOfDay(ms));
  const offset = (date.getDay() + 6) % 7; // Monday = 0
  date.setDate(date.getDate() - offset);
  return date.getTime();
}

function dayKey(ms) {
  const date = new Date(ms);
  const pad = (part) => String(part).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function round(value, digits = 6) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const COLUMNS = 'id, at, purpose, provider, model, input_tokens, output_tokens, total_tokens, estimated_tokens, latency_ms, ok, error_code, source';

function rowView(row) {
  return {
    id: Number(row.id),
    at: new Date(Number(row.at)).toISOString(),
    atMs: Number(row.at),
    purpose: row.purpose,
    provider: row.provider ?? null,
    model: row.model ?? null,
    inputTokens: row.input_tokens == null ? null : Number(row.input_tokens),
    outputTokens: row.output_tokens == null ? null : Number(row.output_tokens),
    totalTokens: row.total_tokens == null ? null : Number(row.total_tokens),
    estimatedTokens: row.estimated_tokens == null ? null : Number(row.estimated_tokens),
    latencyMs: row.latency_ms == null ? null : Number(row.latency_ms),
    ok: Number(row.ok) === 1,
    errorCode: row.error_code ?? null,
    source: row.source === 'estimated' ? 'estimated' : 'host',
  };
}

export function createCostRepository({ db, config = {}, logger = null } = {}) {
  if (!db) throw new Error('cost repository needs db');
  const settings = config.cost && typeof config.cost === 'object' ? config.cost : {};
  const enabled = settings.enabled !== false;
  const retainDays = Math.max(1, Math.min(3650, Math.trunc(Number(settings.retainDays) || 365)));
  const estimatePerMillion = Math.max(0, Number(settings.estimatePerMillion) || 0);

  let writeFailures = 0;
  // 实例级：SQLite 坏掉时，别为每次调用刷一行警告；但每个实例各自 warn 一次——
  // 模块级 flag 会让第二个（重建的）实例彻底静音，问题反而不可见。
  let warnedWriteFailure = false;
  let lastFailureAt = null;
  let lastFailureMessage = null;
  let lastPruneDay = null;
  let insertStmt = null;
  let deleteStmt = null;
  let selectStmt = null;

  function noteWriteFailure(error) {
    writeFailures += 1;
    lastFailureAt = new Date().toISOString();
    lastFailureMessage = error instanceof Error ? error.message : String(error);
    if (!warnedWriteFailure) {
      warnedWriteFailure = true;
      logger?.warn?.(`cortex cost ledger write failed (following failures are counted, not logged): ${lastFailureMessage}`);
    }
  }

  function insert() {
    if (!insertStmt) {
      insertStmt = db.prepare(`
        INSERT INTO llm_cost(at, purpose, provider, model, input_tokens, output_tokens, total_tokens, estimated_tokens, latency_ms, ok, error_code, source)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
    }
    return insertStmt;
  }

  function remove() {
    if (!deleteStmt) deleteStmt = db.prepare('DELETE FROM llm_cost WHERE at < ?');
    return deleteStmt;
  }

  function select() {
    if (!selectStmt) selectStmt = db.prepare(`SELECT ${COLUMNS} FROM llm_cost WHERE at >= ? ORDER BY at DESC`);
    return selectStmt;
  }

  function prune({ now = Date.now() } = {}) {
    try {
      const cutoff = now - retainDays * DAY_MS;
      const result = remove().run(cutoff);
      return { deleted: Number(result?.changes ?? 0), cutoff, retainDays };
    } catch (error) {
      noteWriteFailure(error);
      return { deleted: 0, retainDays, error: error instanceof Error ? error.message : String(error) };
    }
  }

  // 低频触发点：本进程每天第一次 record() 时清一次；读路径（status/report）不写不删。
  function maybePrune(now) {
    const key = dayKey(now);
    if (lastPruneDay === key) return null;
    lastPruneDay = key;
    return prune({ now });
  }

  function record(entry = {}) {
    if (!enabled) return null;
    try {
      const at = toInt(entry.at) ?? Date.now();
      maybePrune(at);
      const usage = usageOf(entry.usage);
      const measured = usage !== null;
      const result = insert().run(
        at,
        String(entry.purpose ?? '').trim().slice(0, 80) || 'unknown',
        entry.provider ? String(entry.provider).slice(0, 80) : null,
        entry.model ? String(entry.model).slice(0, 120) : null,
        measured ? usage.inputTokens : null,
        measured ? usage.outputTokens : null,
        measured ? usage.totalTokens : null,
        measured ? null : Math.max(0, toInt(entry.estimatedTokens) ?? 0),
        toInt(entry.latencyMs),
        // 缺省视为失败：漏传 ok 的调用方不该把「不知道」记成「成功」（review P1-7）。
        entry.ok === true || entry.ok === 1 ? 1 : 0,
        entry.errorCode ? String(entry.errorCode).slice(0, 120) : null,
        measured ? 'host' : 'estimated',
      );
      return { id: Number(result?.lastInsertRowid ?? 0), source: measured ? 'host' : 'estimated' };
    } catch (error) {
      noteWriteFailure(error);
      return null;
    }
  }

  function summarize(rows) {
    const out = {
      calls: 0,
      ok: 0,
      failed: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCalls: 0,
      estimatedTokens: 0,
    };
    for (const row of rows) {
      out.calls += 1;
      if (Number(row.ok) === 1) out.ok += 1;
      else out.failed += 1;
      out.inputTokens += Number(row.input_tokens ?? 0);
      out.outputTokens += Number(row.output_tokens ?? 0);
      out.totalTokens += Number(row.total_tokens ?? 0);
      if (row.source === 'estimated') {
        out.estimatedCalls += 1;
        out.estimatedTokens += Number(row.estimated_tokens ?? 0);
      }
    }
    // 真值与估算值永远分开报：tokens 只加真值，estimatedTokens 单独给。
    out.tokens = out.totalTokens;
    out.estimatedCost = estimatePerMillion > 0
      ? round((out.totalTokens + out.estimatedTokens) / 1_000_000 * estimatePerMillion, 6)
      : null;
    return out;
  }

  function groupByPurpose(rows) {
    const buckets = new Map();
    for (const row of rows) {
      const key = row.purpose || 'unknown';
      const bucket = buckets.get(key) ?? [];
      bucket.push(row);
      buckets.set(key, bucket);
    }
    return [...buckets.entries()]
      .map(([purpose, items]) => ({ purpose, ...summarize(items) }))
      .sort((left, right) => (right.totalTokens + right.estimatedTokens) - (left.totalTokens + left.estimatedTokens) || left.purpose.localeCompare(right.purpose));
  }

  function selectRows(fromMs) {
    return select().all(fromMs);
  }

  function status({ now = Date.now() } = {}) {
    const weekFrom = startOfWeek(now);
    const dayFrom = startOfDay(now);
    let weekRows = [];
    let recentRows = [];
    try {
      weekRows = selectRows(weekFrom);
      recentRows = db.prepare(`SELECT ${COLUMNS} FROM llm_cost WHERE at >= ? ORDER BY at DESC LIMIT 10`).all(weekFrom);
    } catch (error) {
      logger?.warn?.(`cortex cost ledger read failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const todayRows = weekRows.filter((row) => Number(row.at) >= dayFrom);
    const recentFailures = weekRows.filter((row) => Number(row.ok) !== 1).slice(0, 5).map(rowView);
    return {
      action: 'status',
      at: new Date(now).toISOString(),
      enabled,
      retentionDays: retainDays,
      estimatePerMillion,
      today: summarize(todayRows),
      week: summarize(weekRows),
      byPurpose: groupByPurpose(weekRows),
      failures: {
        today: todayRows.filter((row) => Number(row.ok) !== 1).length,
        week: weekRows.filter((row) => Number(row.ok) !== 1).length,
        recent: recentFailures,
      },
      recent: recentRows.map(rowView),
      prune: { trigger: 'first-record-per-process-day', retainDays },
      writeFailures,
    };
  }

  function report({ days = 30, now = Date.now() } = {}) {
    const span = Math.max(1, Math.min(365, Math.trunc(Number(days) || 30)));
    const from = startOfDay(now) - (span - 1) * DAY_MS;
    let rows = [];
    try {
      rows = selectRows(from);
    } catch (error) {
      logger?.warn?.(`cortex cost ledger read failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const dayBuckets = new Map();
    const cellBuckets = new Map();
    for (const row of rows) {
      const day = dayKey(Number(row.at));
      if (!dayBuckets.has(day)) dayBuckets.set(day, []);
      dayBuckets.get(day).push(row);
      const key = `${day}\u0000${row.purpose || 'unknown'}`;
      if (!cellBuckets.has(key)) cellBuckets.set(key, { day, purpose: row.purpose || 'unknown', rows: [] });
      cellBuckets.get(key).rows.push(row);
    }
    const dayList = [...dayBuckets.entries()]
      .map(([day, items]) => ({ day, ...summarize(items) }))
      .sort((left, right) => left.day.localeCompare(right.day));
    const cells = [...cellBuckets.values()]
      .map((cell) => ({ day: cell.day, purpose: cell.purpose, ...summarize(cell.rows) }))
      .sort((left, right) => left.day.localeCompare(right.day) || left.purpose.localeCompare(right.purpose));
    return {
      action: 'report',
      days: span,
      from: new Date(from).toISOString(),
      to: new Date(now).toISOString(),
      enabled,
      retentionDays: retainDays,
      estimatePerMillion,
      byDay: dayList,
      rows: cells,
      byPurpose: groupByPurpose(rows),
      totals: summarize(rows),
      writeFailures,
    };
  }

  /** Cheap counters for cortex_health; never throws. */
  function health({ now = Date.now() } = {}) {
    let rows = 0;
    let todayRows = 0;
    let readError = null;
    try {
      rows = Number(db.prepare('SELECT COUNT(*) AS c FROM llm_cost').get()?.c ?? 0);
      todayRows = Number(db.prepare('SELECT COUNT(*) AS c FROM llm_cost WHERE at >= ?').get(startOfDay(now))?.c ?? 0);
    } catch (error) {
      readError = error instanceof Error ? error.message : String(error);
    }
    return {
      enabled,
      retainDays,
      estimatePerMillion,
      rows,
      todayRows,
      writeFailures,
      lastFailureAt,
      lastFailureMessage,
      lastPruneDay,
      ...(readError ? { readError } : {}),
    };
  }

  return {
    enabled,
    record,
    prune,
    status,
    report,
    health,
    writeFailures: () => writeFailures,
  };
}
