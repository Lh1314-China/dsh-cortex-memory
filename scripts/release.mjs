/**
 * 发布构建：把开发包剥离成可发布的 tgz（一键包 zip 由独立的通用打包器生成）。
 *
 * 为什么需要它：源码包名和 npm 发布名不一定一致（dsh-cortex → dsh-cortex-memory），
 * 手工改 name/version 再 pack 容易漏、容易把 .bak 带进包里。这里固定流程：
 *   1. 复制到 release/staging/<pkg>-<ver>（排除 node_modules / .bak / 备份文件）
 *   2. 改 package.json 的 name / version / repository / bugs / homepage
 *   3. npm pack 到 release/
 *   4. 打印 sha256，写进 SHA256SUMS.txt
 *   5. 一键包 zip 现由独立通用打包器构建；--oneclick 只打印提示。
 *
 * 用法：
 *   node scripts/release.mjs --pkg=cortex --version=0.5.7
 *   node scripts/release.mjs --pkg=cortex --version=0.5.7 --oneclick
 *   node scripts/release.mjs --pkg=powang --version=0.2.5
 *   node scripts/release.mjs --pkg=all --version=0.0.0   (仅校验目录与元数据，不打包)
 */
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const monoRoot = join(pluginRoot, '..', '..');

/**
 * 布局探测（2026-12-11 修：CI 上挂在 "source folder missing: D:\a\plugins\dsh-cortex-stable"）。
 *
 * 脚本以前写死 repoRoot = pluginRoot/../..，那是本地 monorepo 的布局
 * （<root>/plugins/<source> + <root>/release）。但 GitHub 仓库是**单包**：
 * 脚本就在 <repo>/scripts 下，仓库里没有 plugins/ 这一层，于是 repoRoot
 * 被算到了 D:\a，srcDir 就成了不存在的 D:\a\plugins\...。
 *
 * 两种布局都要能跑，而且 release/ 必须落在**包根**下面——
 * workflow 用相对路径 Test-Path release/... 找产物，cwd 是仓库根。
 */
function resolveLayout(spec) {
  if (spec) {
    const monoSrc = join(monoRoot, 'plugins', spec.source);
    if (existsSync(monoSrc)) {
      return { srcDir: monoSrc, releaseDir: join(monoRoot, 'release'), mode: 'monorepo' };
    }
  }
  if (existsSync(join(pluginRoot, 'package.json'))) {
    return { srcDir: pluginRoot, releaseDir: join(pluginRoot, 'release'), mode: 'standalone' };
  }
  return null;
}

const PKGS = {
  cortex: {
    source: 'dsh-cortex-stable',
    publishName: 'dsh-cortex-memory',
    repo: 'Lh1314-China/dsh-cortex-memory',
    description: '本地优先的分层记忆引擎：情景/语义/程序记忆 + 检索融合 + 遗忘曲线，DeepSeek Harness 插件',
  },
  powang: {
    source: 'dsh-powang',
    publishName: 'dsh-powang',
    repo: 'Lh1314-China/dsh-powang',
    description: '工程左脑：项目索引 + 经验卡 + 双路检索，DeepSeek Harness 插件',
  },
  agency: {
    source: 'dsh-cortex-agency',
    publishName: 'dsh-cortex-agency',
    repo: 'Lh1314-China/dsh-cortex-agency',
    description: 'Memory companion for dsh-cortex: drive pool, idle rumination, no messages sent',
  },
  extractors: {
    source: 'dsh-cortex-extractors',
    publishName: 'dsh-cortex-extractors',
    repo: 'Lh1314-China/dsh-cortex-extractors',
    description: 'OCR / ASR extractors for dsh-cortex, DeepSeek Harness plugin',
  },
};

function arg(name, fallback = null) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
}
function flag(name) {
  return process.argv.includes(`--${name}`);
}

const pkgKey = arg('pkg', 'cortex');
const version = arg('version', '');
const wantOneclick = flag('oneclick');

if (pkgKey !== 'all' && !PKGS[pkgKey]) {
  console.error(`unknown --pkg=${pkgKey} (${Object.keys(PKGS).join('|')}|all)`);
  process.exit(2);
}
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version) && !(pkgKey === 'all' && version)) {
  console.error('--version is required, e.g. --version=0.5.7');
  process.exit(2);
}

// release/ 必须排除：单包布局下 staging 就在 <repo>/release/staging 里，
// 不排除会把上一轮的产物一起拷进新包（自包含）。.github 也不进包。
const EXCLUDE = [
  /node_modules/,
  /\.bak/,
  /\.broken/,
  /\.p4-red-bak/,
  /\.git$/,
  /^\.gitattributes$/,
  /^\.github[\\/]/,
  /^release[\\/]/,
  /bench[\\/]results/,
];
function shouldSkip(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  return EXCLUDE.some((re) => re.test(norm));
}

function stageAndPack(key) {
  const spec = PKGS[key];
  const layout = resolveLayout(spec);
  if (!layout) {
    console.error(`source folder missing: ${join(monoRoot, 'plugins', spec.source)} (also no package.json at ${pluginRoot})`);
    process.exit(2);
  }
  const { srcDir, releaseDir } = layout;
  console.log(`[layout] ${layout.mode}: src=${srcDir} release=${releaseDir}`);

  // staging 必须放在 srcDir 之外：单包布局里 srcDir 就是包根，
  // release/ 是它自己的子目录，cpSync 会直接拒绝
  // （ERR_FS_CP_EINVAL：不能把目录拷进自己的子目录，filter 拦不住这一步）。
  const staging = join(tmpdir(), 'dsh-release', `${spec.publishName}-${version}`);

  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  cpSync(srcDir, staging, {
    recursive: true,
    filter: (src) => {
      const rel = src.slice(srcDir.length + 1);
      if (!rel) return true;
      return !shouldSkip(rel);
    },
  });

  const pkgPath = join(staging, 'package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  pkg.name = spec.publishName;
  pkg.version = version;
  delete pkg.private;
  pkg.repository = { type: 'git', url: `git+https://github.com/${spec.repo}.git` };
  pkg.bugs = { url: `https://github.com/${spec.repo}/issues` };
  pkg.homepage = `https://github.com/${spec.repo}#readme`;
  pkg.description = spec.description;
  pkg.author = { name: 'Lh1314-China', url: 'https://github.com/Lh1314-China' };
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');

  mkdirSync(releaseDir, { recursive: true });
  const out = execSync(`npm pack --pack-destination "${releaseDir}" --silent`, {
    cwd: staging,
    encoding: 'utf8',
  }).trim();
  const tgzName = out.split(/\r?\n/).pop();
  const tgz = join(releaseDir, tgzName);
  const buf = readFileSync(tgz);
  const sha = createHash('sha256').update(buf).digest('hex');

  return { spec, releaseDir, tgz, tgzName, bytes: buf.length, sha256: sha };
}

// 一键包 zip 现由通用一键包生成器构建（见 README 的 Windows 一键包 段）；本脚本不再生成旧式 zip。

// ------------------------------------------------------------------ main
if (pkgKey === 'all') {
  // 只做健康检查：四个目录在不在、package.json 有没有 repository。
  const report = [];
  for (const [key, spec] of Object.entries(PKGS)) {
    const layout = resolveLayout(spec);
    const src = layout?.srcDir;
    let hasRepo = false;
    let ver = '?';
    try {
      const p = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
      hasRepo = Boolean(p.repository?.url);
      ver = p.version;
    } catch { /* missing */ }
    report.push({
      key,
      source: spec.source,
      exists: Boolean(src) && existsSync(src),
      mode: layout?.mode ?? '-',
      version: ver,
      repository: hasRepo,
    });
  }
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.every((r) => r.exists) ? 0 : 1);
}

const pack = stageAndPack(pkgKey);
const result = {
  pkg: pack.spec.publishName,
  version,
  tgz: pack.tgz,
  bytes: pack.bytes,
  sha256: pack.sha256,
};
if (wantOneclick) {
  console.error('note: 一键包 zip 现由通用一键包生成器构建（见 README 的 Windows 一键包 段）；本脚本不再生成旧式 zip。');
}
console.log(JSON.stringify(result, null, 2));
