/**
 * 2026-12-11（砚复审建议）：把「压平单行」收成一处。
 *
 * 之前 tiers / assemble / powang 各写一份正则，下一次一定再漏一处。
 * 这里统一处理：C0 控制符、C1（含 U+0085 NEL）、行/段分隔符（U+2028/2029）、
 * 零宽与双向控制符（U+200B–200F / U+202A–202E / U+2060–206F / U+FEFF）。
 *
 * 只做「压成一行 + 折叠空白」；是否截断由调用方决定（传 max）。
 */
export function flattenInline(value, max = Number.POSITIVE_INFINITY) {
  const text = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!Number.isFinite(max) || max <= 0) return text;
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}
