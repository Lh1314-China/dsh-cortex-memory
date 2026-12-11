/**
 * 发布构建：把开发包剥离成可发布的 tgz，并可选打出一键包 zip。
 *
 * 为什么需要它：源码包名和 npm 发布名不一定一致（dsh-cortex → dsh-cortex-memory），
 * 手工改 name/version 再 pack 容易漏、容易把 .bak 带进包里。这里固定流程：
 *   1. 复制到 release/staging/<pkg>-<ver>（排除 node_modules / .bak / 备份文件）
 *   2. 改 package.json 的 name / version / repository / bugs / homepage
 *   3. npm pack 到 release/
 *   4. 打印 sha256，写进 SHA256SUMS.txt
 *   5. --oneclick：再打一个 zip（tgz + install.cmd + install.ps1 + install-engines.ps1
 *      + SHA256SUMS.txt + 安装说明.txt）——包里有什么，README 就能承诺什么。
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
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const repoRoot = join(pluginRoot, '..', '..');

const PKGS = {
  cortex: {
    source: 'dsh-cortex-stable',
    publishName: 'dsh-cortex-memory',
    repo: 'Lh1314-China/dsh-cortex-memory',
    description: '本地优先的分层记忆引擎：情景/语义/程序记忆 + 检索融合 + 遗忘曲线，DeepSeek Harness 插件',
    oneclick: true,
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

const EXCLUDE = [/node_modules/, /\.bak/, /\.broken/, /\.p4-red-bak/, /\.git$/, /^\.gitattributes$/, /bench[\\/]results/];
function shouldSkip(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  return EXCLUDE.some((re) => re.test(norm));
}

function stageAndPack(key) {
  const spec = PKGS[key];
  const srcDir = join(repoRoot, 'plugins', spec.source);
  if (!existsSync(srcDir)) {
    console.error(`source folder missing: ${srcDir}`);
    process.exit(2);
  }
  const releaseDir = join(repoRoot, 'release');
  const staging = join(releaseDir, 'staging', `${spec.publishName}-${version}`);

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

/**
 * 一键包：tgz + 安装器 + 校验和 + 说明。
 * 用 tar -a 打 zip（Windows 自带 bsdtar 支持按扩展名选格式），
 * 失败时回退到 PowerShell Compress-Archive。
 */
function buildOneclick(pack) {
  const { spec, releaseDir, tgz, tgzName, sha256 } = pack;
  const dir = join(releaseDir, `oneclick-${spec.publishName}-${version}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  cpSync(tgz, join(dir, tgzName));
  writeFileSync(join(dir, 'SHA256SUMS.txt'), `${sha256}  ${tgzName}\n`, 'utf8');

  const installerDir = join(pluginRoot, 'scripts', 'oneclick');
  for (const f of ['install.cmd', 'install.ps1', 'install-engines.ps1']) {
    const src = join(installerDir, f);
    if (existsSync(src)) cpSync(src, join(dir, f));
  }

  const readme = `dsh-cortex-memory ${version} 一键包
================================

用法（Windows）
  1. 解压本压缩包到一个文件夹
  2. 双击 install.cmd
     （或：右键 install.ps1 →「使用 PowerShell 运行」）
  3. 重启 DeepSeek Harness

安装器会做四件事
  · 找到 DSH CLI（PATH 上没有就找桌面版常见位置）
  · 校验 ${tgzName} 的 SHA256（对照 SHA256SUMS.txt）
  · 备份目标 profile 的 package.json / pnpm-lock.yaml
  · 装主包（有 -SkipExtractor 时只装主包）

参数
  .\\install.ps1 -DryRun           只看将做什么，不改任何文件
  .\\install.ps1 -Upgrade          已装过时备份后覆盖安装
  .\\install.ps1 -SkipExtractor    不装 dsh-cortex-extractors
  .\\install.ps1 -WithSuite        可选：一并从 npm 装 agency + extractors + powang
  .\\install.ps1 -Profile <name>   目标 profile，默认 desktop

可选引擎（语义召回更好，非必需）
  .\\install-engines.ps1 -DryRun   看现状
  .\\install-engines.ps1 -Install  拉 bge-m3（需先自行安装 Ollama）

手动安装（不想用安装器）
  dsh plugin --profile desktop add "${tgzName}"

本包不联网、不需要管理员权限、不改系统设置。
`;
  writeFileSync(join(dir, '安装说明.txt'), readme, 'utf8');

  const zipPath = join(releaseDir, `${spec.publishName}-${version}-oneclick.zip`);
  rmSync(zipPath, { force: true });
  try {
    execSync(`tar -a -c -f "${zipPath}" -C "${dir}" .`, { stdio: 'pipe' });
  } catch {
    execSync(
      `powershell -NoProfile -Command "Compress-Archive -Path '${dir}\\*' -DestinationPath '${zipPath}' -Force"`,
      { stdio: 'pipe' },
    );
  }
  const zipBuf = readFileSync(zipPath);
  return { zipPath, zipBytes: zipBuf.length, zipSha256: createHash('sha256').update(zipBuf).digest('hex') };
}

// ------------------------------------------------------------------ main
if (pkgKey === 'all') {
  // 只做健康检查：四个目录在不在、package.json 有没有 repository。
  const report = [];
  for (const [key, spec] of Object.entries(PKGS)) {
    const src = join(repoRoot, 'plugins', spec.source);
    let hasRepo = false;
    let ver = '?';
    try {
      const p = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
      hasRepo = Boolean(p.repository?.url);
      ver = p.version;
    } catch { /* missing */ }
    report.push({ key, source: spec.source, exists: existsSync(src), version: ver, repository: hasRepo });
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
if (wantOneclick || PKGS[pkgKey].oneclick) {
  const one = buildOneclick(pack);
  result.oneclick = one.zipPath;
  result.oneclickBytes = one.zipBytes;
  result.oneclickSha256 = one.zipSha256;
}
console.log(JSON.stringify(result, null, 2));
