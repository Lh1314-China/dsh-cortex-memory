import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ATTACHMENT_READ_LIMIT = 50 * 1024 * 1024;
const HASH_CHUNK = 1024 * 1024;

/**
 * 2026-12-11（A 组，淬审查 P1）：附件检查以前对 `file://` 不设范围，
 * 等于「任意绝对路径是否存在、多大、sha256 多少」都能被查出来（本地文件枚举器），
 * 而且是把 50MB 整读进内存再哈希（同步，会卡事件循环）。
 *
 * 这里两件事都收：
 *  - `allowedRoots` 非空时只认这些目录（默认空 = 不限制，保持原行为）；
 *  - 哈希改成 1MB 分块流式，内存占用不再随文件大小线性涨。
 */
export function isUnderRoots(file, allowedRoots) {
  const roots = Array.isArray(allowedRoots)
    ? allowedRoots.map((root) => String(root ?? '').trim()).filter(Boolean)
    : [];
  if (!roots.length) return true;
  // Windows 路径大小写不敏感，字符串比较敏感 —— 按平台折叠，免得误拒。
  const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
  // 2026-12-11（砚复审 P2-②）：realpath 失败时不能退回字面路径——文件存在但解析不了
  // （权限/占用）时，白名单与 junction 保护会在这个分支上失效。目标存在却解析不了就拒。
  const real = (value, mustExist = false) => {
    const absolute = path.resolve(String(value ?? ''));
    try {
      return fs.realpathSync.native(absolute);
    } catch {
      return mustExist ? null : absolute;
    }
  };
  const targetReal = real(file, fs.existsSync(path.resolve(String(file ?? ''))));
  if (!targetReal) return false;
  const target = fold(targetReal);
  return roots.some((root) => {
    const baseReal = real(root);
    if (!baseReal) return false;
    const base = fold(baseReal);
    return target === base || target.startsWith(`${base}${path.sep}`);
  });
}

export function hashFileSync(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK);
    let bytes = 0;
    while ((bytes = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function inspectLocalAttachment(uri, { maxBytes = ATTACHMENT_READ_LIMIT, allowedRoots = [] } = {}) {
  const text = String(uri ?? '').trim();
  if (!text) throw new Error('attachment uri is required');
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error('attachment uri must be a file:// URL');
  }
  if (url.protocol !== 'file:') throw new Error('only file:// attachments can be inspected');
  const file = fileURLToPath(url);
  if (!isUnderRoots(file, allowedRoots)) {
    throw new Error('attachment path is outside the configured allowedRoots');
  }
  const stat = fs.statSync(file);
  if (!stat.isFile()) throw new Error('attachment is not a regular file');
  if (stat.size > maxBytes) throw new Error(`attachment is larger than ${maxBytes} bytes`);
  const sha256 = hashFileSync(file);
  return {
    kind: 'file',
    uri: text,
    name: path.basename(file),
    bytes: stat.size,
    mtime: stat.mtime.toISOString(),
    sha256,
  };
}
