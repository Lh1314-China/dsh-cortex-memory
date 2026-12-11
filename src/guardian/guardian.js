import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { backup as backupDatabase, integrityCheck } from '../store/database.js';
import { nowIso } from '../core/time.js';
import { checkInvariants } from './invariants.js';

/**
 * Guardian: fail-open self-check, backups and small repairs. It must never be
 * the reason a turn fails; callers can log and continue.
 */
export function createGuardian({ db, config = {}, events, traces, selfStore = null, identityStore = null, logger = null } = {}) {
  if (!db || !events || !traces) throw new Error('guardian needs db, events and traces');

  // 2026-12-11 P0（淬审查）：backup() 以前只被 guardPathAllowed 限制在 dataRoot 内，
  // 于是目标可以是活库、或 feature-overrides.json / model-config.json 这类配置文件；
  // 而 database.backup 会先 rmSync 目标 —— 等于能删掉 dataRoot 里任何文件。
  // restore() 一直有 live-db 检查（见下方），backup() 漏了；这里补对称的两道门。
  // 这是少数值得硬拒绝的地方：软方案（标注/降权）对「文件已经被删」没有意义。
  //
  // 第二轮复审（淬）指出第一版的洞：字符串比较挡不住「同一个文件的另一种写法」——
  // 大小写不同、junction/symlink 指过去、以及同目录下别的插件的 .db（后缀一样、不是活库）。
  // 现在：路径统一过 realpath（不存在的目标解析其父目录）+ Windows 大小写折叠；
  // 已存在的目标必须能通过 validateBackup（有效的 cortex 备份），否则拒绝。
  const BACKUP_SUFFIX = /\.(?:sqlite|sqlite3|db|backup|bak)$/i;

  function realPath(value) {
    const absolute = path.resolve(String(value ?? ''));
    try {
      return fs.realpathSync.native(absolute);
    } catch {
      /* 目标还不存在：解析父目录再拼回来，junction 目录也能被展开 */
    }
    try {
      return path.join(fs.realpathSync.native(path.dirname(absolute)), path.basename(absolute));
    } catch {
      return absolute;
    }
  }

  function samePath(a, b) {
    if (!a || !b) return false;
    const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
    return fold(a) === fold(b);
  }

  function backup(target = null) {
    const dir = target ? path.dirname(path.resolve(target)) : path.join(config.dataRoot ?? process.cwd(), 'backups');
    const file = target ?? path.join(dir, `cortex-${nowIso().replace(/[:.]/g, '-')}.sqlite`);
    const resolved = path.resolve(file);
    const liveRaw = config.dbFile && config.dbFile !== ':memory:' ? config.dbFile : null;
    if (liveRaw && samePath(realPath(resolved), realPath(liveRaw))) {
      return { path: null, bytes: 0, at: nowIso(), refused: 'live-db', message: '不能把备份写到活库上（会先删掉它）' };
    }
    if (target && !BACKUP_SUFFIX.test(resolved)) {
      return { path: null, bytes: 0, at: nowIso(), refused: 'not-a-backup-file', message: '目标不是备份文件（.sqlite/.db/.backup），拒绝覆盖' };
    }
    // 已存在的目标：只允许覆盖「有效的 cortex 备份」。这样同目录下别的插件的库
    // （powang.db / key-vault.db）不会再被当成备份目标删掉。
    if (target && fs.existsSync(resolved)) {
      const validation = validateBackup(resolved);
      if (!validation.ok) {
        return { path: null, bytes: 0, at: nowIso(), refused: 'not-a-cortex-backup', message: '目标已存在且不是有效的 cortex 备份（先删掉它，或换一个文件名）' };
      }
    }
    const absolute = backupDatabase(db, file);
    const stat = fs.statSync(absolute);
    return { path: absolute, bytes: stat.size, at: nowIso() };
  }

  function validateBackup(file) {
    const absolute = path.resolve(file);
    if (!fs.existsSync(absolute)) return { ok: false, reason: 'missing' };
    let snapshot = null;
    try {
      // 2026-12-11：只读打开 —— 校验目标是任意路径时，不该顺带触发 WAL 回滚/写盘。
      snapshot = new DatabaseSync(absolute, { readOnly: true });
      const check = snapshot.prepare('PRAGMA integrity_check').get();
      const tables = snapshot.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
      const required = ['events', 'traces', 'facts', 'entities', 'self_state', 'identity_versions'];
      const missing = required.filter((name) => !tables.includes(name));
      return { ok: check?.integrity_check === 'ok' && missing.length === 0, integrity: check?.integrity_check ?? 'unknown', missing, tables: tables.length };
    } catch (error) {
      return { ok: false, reason: 'corrupt-or-unreadable', error: error instanceof Error ? error.message : String(error) };
    } finally {
      try { snapshot?.close(); } catch { /* best effort */ }
    }
  }

  function check({ deep = true } = {}) {
    const invariants = checkInvariants({ db, events, traces, selfStore, identityStore, deep });
    return {
      ...invariants,
      light: deep !== true,
      at: nowIso(),
      dbBytes: (() => {
        try { return config.dbFile && config.dbFile !== ':memory:' ? fs.statSync(config.dbFile).size : 0; } catch { return 0; }
      })(),
    };
  }

  function restore(file, target) {
    const absolute = path.resolve(file);
    const validation = validateBackup(absolute);
    if (!validation.ok) return { restored: false, reason: 'invalid-backup', validation };
    if (!target) return { restored: false, reason: 'target-required' };
    // 2026-12-11（砚复审 P2）：恢复目标也要过后缀门 —— 否则能把一个 .sqlite
    // 覆盖到 model-config.json 上，写成一坨二进制。
    if (!BACKUP_SUFFIX.test(path.resolve(target))) {
      return { restored: false, reason: 'not-a-backup-target', message: '恢复目标必须是 .sqlite/.db/.backup 文件，例如 restored.sqlite' };
    }
    const destination = path.resolve(target);
    // 与 backup() 同一套比较：realpath + Windows 大小写折叠，挡住 junction / 大小写变体。
    if (config.dbFile && config.dbFile !== ':memory:' && samePath(realPath(destination), realPath(config.dbFile))) {
      return { restored: false, reason: 'live-db', message: '先关闭当前 cortex 再恢复，或恢复到新路径' };
    }
    if (fs.existsSync(destination)) {
      const safety = `${destination}.before-restore-${Date.now()}`;
      fs.copyFileSync(destination, safety);
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(absolute, destination);
    const after = validateBackup(destination);
    return { restored: after.ok, target: destination, validation: after };
  }

  function repairFts() {
    const before = traces.ftsCount();
    const count = traces.reindexFts();
    return { before, after: traces.ftsCount(), reindexed: count };
  }

  return { backup, validateBackup, restore, check, repairFts, integrity: () => integrityCheck(db) };
}
