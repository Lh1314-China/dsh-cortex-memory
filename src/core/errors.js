export const ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  NOT_READY: 'NOT_READY',
  UNSUPPORTED: 'UNSUPPORTED',
  INTERNAL: 'INTERNAL',
  LIMIT: 'LIMIT',
});

export class CortexError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'CortexError';
    this.code = code || ERROR_CODES.INTERNAL;
    this.details = details;
  }
}

export function fail(code, message, details = null) {
  throw new CortexError(code, message, details);
}

export function asError(value) {
  return value instanceof Error ? value : new Error(String(value));
}

export function toPublicError(value) {
  const error = asError(value);
  return {
    code: error.code ?? ERROR_CODES.INTERNAL,
    message: error.message,
    details: error.details ?? null,
  };
}

// 2026-12-11（第 7 轮「写了没接线」排查）：绝对路径是「精准打路径」的前置情报，
// 不该出现在 HTTP 错误体里。这条只用于对外的错误文本，内部日志保持原样。
const ABSOLUTE_PATH = /(?:[A-Za-z]:\\[^\s"'<>]+)|(?:\/(?:Users|home|root|var|opt)\/[^\s"'<>]+)/g;

export function publicErrorText(value) {
  const error = asError(value);
  return String(error.message ?? error).replace(ABSOLUTE_PATH, '<local-path>');
}
