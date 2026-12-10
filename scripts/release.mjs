/**
 * 发布构建：把开发包剥离成可发布的 tgz。
 *
 * 为什么需要它：源码包名是 dsh-cortex（private，0.4.x-private），
 * npm 上发布的名字是 dsh-cortex-memory。0.5.0 那次是手工改 name/version 再 pack，
 * 容易漏、也容易把 .bak 带进包里。这里固定流程：
 *   1. 复制到 release/staging/<pkg>-<ver>（排除 node_modules / .bak / 备份文件）
 *   2. 改 package.json 的 name / version / repository / bugs / homepage
 *   3. npm pack 到 release/
 *   4. 打印 sha256，写进 SHA256SUMS.txt
 *
 * 用法：
 *   node scripts/release.mjs --pkg=cortex --version=0.5.1
 *   node scripts/release.mjs --pkg=agency --version=0.1.9
 */
import { execSync } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const pluginRoot = join(here, '..');
const repoRoot = join(pluginRoot, '..', '..');

const PKGS = {
  cortex: {
    source: 'dsh-cortex-0414',
    publishName: 'dsh-cortex-memory',
    repo: 'Lh1314-China/dsh-cortex-memory',
    description: '本地优先的分层记忆引擎：情景/语义/程序记忆 + 检索融合 + 遗忘曲线，DeepSeek Harness 插件',
  },
  agency: {
    source: 'dsh-cortex-agency',
    publishName: 'dsh-cortex-agency',
    repo: 'Lh1314-China/dsh-cortex-agency',
    description: 'Memory companion for dsh-cortex: drive pool, idle rumination, no messages sent',
  },
};

function arg(name, fallback = null) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
}

const pkgKey = arg('pkg', 'cortex');
const version = arg('version', '');
const spec = PKGS[pkgKey];
if (!spec) {
  console.error(`unknown --pkg=${pkgKey} (cortex|agency)`);
  process.exit(2);
}
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('--version is required, e.g. --version=0.5.1');
  process.exit(2);
}

const srcDir = join(repoRoot, 'plugins', spec.source);
const releaseDir = join(repoRoot, 'release');
const staging = join(releaseDir, 'staging', `${spec.publishName}-${version}`);

const EXCLUDE = [/node_modules/, /\.bak/, /\.broken/, /\.p4-red-bak/, /\.git$/];
function shouldSkip(relPath) {
  const norm = relPath.replace(/\\/g, '/');
  return EXCLUDE.some((re) => re.test(norm));
}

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
// Node 26 在 Windows 上不允许 execFileSync 直接 spawn .cmd（EINVAL），走 shell；
// 命令串里只有本脚本拼出的路径，且已加引号。
const out = execSync(`npm pack --pack-destination "${releaseDir}" --silent`, {
  cwd: staging,
  encoding: 'utf8',
}).trim();
const tgz = join(releaseDir, out.split(/\r?\n/).pop());
const buf = readFileSync(tgz);
const sha = createHash('sha256').update(buf).digest('hex');

const sums = join(releaseDir, 'SHA256SUMS.txt');
writeFileSync(sums, `${sha}  ${out}\n`, 'utf8');

console.log(JSON.stringify({
  pkg: spec.publishName,
  version,
  tgz,
  bytes: buf.length,
  sha256: sha,
}, null, 2));
