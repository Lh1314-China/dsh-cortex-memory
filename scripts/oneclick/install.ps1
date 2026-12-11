#Requires -Version 5.1
<#
.SYNOPSIS
  dsh-cortex-memory 一键安装器（Windows）

.DESCRIPTION
  做四件事：找到 DSH CLI、校验 tgz 的 SHA256、备份 profile、装公开包。
  不下载任何东西，不联网，不需要管理员权限。

.PARAMETER Profile
  目标 DSH profile 名，默认 desktop。

.PARAMETER DryRun
  只打印将要做的事，一个文件都不改。

.PARAMETER Upgrade
  已装过公开包时，先备份 profile 再覆盖安装。

.PARAMETER SkipExtractor
  只装主包 dsh-cortex-memory，不装提取器 dsh-cortex-extractors。

.PARAMETER Tgz
  显式指定 tgz 路径；不给则在脚本同目录找 dsh-cortex-memory-*.tgz。

.EXAMPLE
  .\install.ps1 -DryRun
  .\install.ps1 -Upgrade
#>
param(
  [string]$Profile = 'desktop',
  [switch]$DryRun,
  [switch]$Upgrade,
  [switch]$SkipExtractor,
  [string]$Tgz = ''
)

$ErrorActionPreference = 'Stop'
$script:Failed = 0

function Say($msg) { Write-Host $msg }
function Step($n, $msg) { Write-Host ""; Write-Host "[$n] $msg" -ForegroundColor Cyan }
function Ok($msg) { Write-Host "    ok   $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "    warn $msg" -ForegroundColor Yellow }
function Err($msg) { Write-Host "    FAIL $msg" -ForegroundColor Red; $script:Failed++ }

Say "dsh-cortex-memory one-click installer"
Say "profile : $Profile"
if ($DryRun) { Say "mode    : DRY RUN (nothing will be written)" }

# ---------------------------------------------------------------- 1. 找 tgz
Step 1 'locate the package'
if (-not $Tgz) {
    $candidates = @(Get-ChildItem -Path $PSScriptRoot -Filter 'dsh-cortex-memory-*.tgz' -File -ErrorAction SilentlyContinue)
    if ($candidates.Count -eq 0) {
        Err "no dsh-cortex-memory-*.tgz next to this script ($PSScriptRoot)"
        Say ""
        Say "  Unzip the whole one-click archive first, then run install.cmd from that folder."
        exit 1
    }
    $Tgz = ($candidates | Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
}
if (-not (Test-Path $Tgz)) { Err "tarball not found: $Tgz"; exit 1 }
Ok ([IO.Path]::GetFileName($Tgz))

$extractorTgz = $null
$ex = Get-ChildItem -Path (Split-Path $Tgz) -Filter 'dsh-cortex-extractors-*.tgz' -File -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($ex) { $extractorTgz = $ex.FullName }

# ------------------------------------------------------------ 2. SHA256 校验
Step 2 'verify checksum'
$sumsFile = Join-Path (Split-Path $Tgz) 'SHA256SUMS.txt'
$expected = $null
if (Test-Path $sumsFile) {
    $name = [IO.Path]::GetFileName($Tgz)
    $line = Get-Content $sumsFile | Where-Object { $_ -match [regex]::Escape($name) } | Select-Object -First 1
    if ($line) {
        $m = [regex]::Match($line, '^([0-9a-fA-F]{64})')
        if ($m.Success) { $expected = $m.Groups[1].Value.ToLower() }
    }
}
if (-not $expected) {
    Warn 'SHA256SUMS.txt not found beside the tarball - checksum skipped (not verified, not failed)'
} else {
    $actual = (Get-FileHash -Path $Tgz -Algorithm SHA256).Hash.ToLower()
    if ($actual -eq $expected) {
        Ok "sha256 matches ($($actual.Substring(0,16))...)"
    } else {
        Err "sha256 MISMATCH"
        Say "      expected: $expected"
        Say "      actual  : $actual"
        Say "      The archive is corrupt or was tampered with. Delete it and download again."
        exit 1
    }
}

# ------------------------------------------------------------- 3. 找 DSH CLI
Step 3 'locate the DSH CLI'
$dshCmd = $null
foreach ($name in @('dsh', 'dsh.cmd')) {
    $c = Get-Command $name -ErrorAction SilentlyContinue
    if ($c) { $dshCmd = $c.Source; break }
}
if (-not $dshCmd) {
    # 桌面版常见落点
    $guess = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\dsh.cmd'),
        (Join-Path $env:ProgramFiles 'DeepSeek Harness\dsh.cmd')
    ) | Where-Object { Test-Path $_ }
    if ($guess) { $dshCmd = @($guess)[0] }
}
if (-not $dshCmd) {
    Err 'DSH CLI (dsh) not found on PATH'
    Say ""
    Say "  Install DeepSeek Harness first, or open its shell and run:"
    Say "    dsh plugin --profile $Profile add `"$Tgz`""
    exit 1
}
Ok $dshCmd

# --------------------------------------------------------- 4. 备份 profile
Step 4 'back up the profile'
$profileDir = Join-Path (Join-Path $env:USERPROFILE '.dsh\profiles') $Profile
if (-not (Test-Path $profileDir)) {
    Warn "profile folder not found: $profileDir"
    Warn 'that is normal on a first install; a new profile will be created by DSH'
} else {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $backupDir = Join-Path $profileDir "backup-$stamp"
    if ($DryRun) {
        Ok "would back up package.json + pnpm-lock.yaml to $backupDir"
    } else {
        New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
        $copied = 0
        foreach ($f in @('package.json', 'pnpm-lock.yaml')) {
            $src = Join-Path $profileDir $f
            if (Test-Path $src) { Copy-Item $src $backupDir -Force; $copied++ }
        }
        Ok "backed up $copied file(s) to $backupDir"
    }
}

# ------------------------------------------------------- 5. 已装状态 + 升级
Step 5 'check what is already installed'
$manifest = Join-Path $profileDir 'package.json'
$installed = $null
$extractorInstalled = $false
if (Test-Path $manifest) {
    try {
        $pkg = Get-Content $manifest -Raw | ConvertFrom-Json
        $deps = $pkg.dependencies
        if ($deps) {
            if ($deps.PSObject.Properties.Name -contains 'dsh-cortex-memory') {
                $installed = $deps.'dsh-cortex-memory'
            }
            $extractorInstalled = $deps.PSObject.Properties.Name -contains 'dsh-cortex-extractors'
        }
    } catch { Warn "could not read $manifest" }
}
if ($installed) {
    Ok "dsh-cortex-memory is already installed ($installed)"
    if (-not $Upgrade) {
        Warn 're-run with -Upgrade to replace it (profile is backed up first)'
        if (-not $DryRun) { exit 0 }
    }
} else {
    Ok 'fresh install'
}

# ------------------------------------------------------------- 6. 安装
Step 6 'install'
$targets = @($Tgz)
if ($extractorTgz -and -not $SkipExtractor) { $targets += $extractorTgz }
elseif (-not $SkipExtractor) { Warn 'extractor tarball not found - installing the main package only' }
else { Say '    skip  dsh-cortex-extractors (-SkipExtractor)' }

foreach ($t in $targets) {
    $cmdline = "`"$dshCmd`" plugin --profile $Profile add `"$t`""
    if ($DryRun) { Ok "would run: $cmdline"; continue }
    & $dshCmd plugin --profile $Profile add $t
    if ($LASTEXITCODE -ne 0) { Err "dsh plugin add failed for $([IO.Path]::GetFileName($t))"; exit 1 }
    Ok "installed $([IO.Path]::GetFileName($t))"
}

# -------------------------------------------------------- 7. 可选引擎检查
Step 7 'optional local engines'
$ollama = Get-Command ollama -ErrorAction SilentlyContinue
if ($ollama) {
    Ok "ollama found: $($ollama.Source)"
} else {
    Warn 'ollama not found - semantic recall will use the built-in fallback (no vectors)'
    Say '         to add it later:  .\install-engines.ps1'
    Say '         (cortex works fine without it; only recall quality changes)'
}

# ------------------------------------------------------------------ 收尾
Step 8 'done'
if ($DryRun) {
    Say '    dry run finished - nothing was changed'
} else {
    Say '    Restart DeepSeek Harness to load the plugin.'
    Say '    Then check:  cortex_health   (or the Memory page in the panel)'
}
Say ""
if ($script:Failed -gt 0) { Say "$($script:Failed) step(s) failed."; exit 1 }
exit 0
