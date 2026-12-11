#Requires -Version 5.1
<#
.SYNOPSIS
  dsh-cortex-memory 一键安装器（Windows）

.DESCRIPTION
  做四件事：找到 DSH CLI、校验 tgz 的 SHA256、备份 profile、装公开包。
  默认不联网、不需要管理员权限；只有显式给 -WithSuite 时才会从 npm 拉三个可选包。

.PARAMETER Profile
  目标 DSH profile 名，默认 desktop。

.PARAMETER DryRun
  只打印将要做的事，一个文件都不改。

.PARAMETER Upgrade
  已装过公开包时，先备份 profile 再覆盖安装。

.PARAMETER SkipExtractor
  只装主包 dsh-cortex-memory，不装提取器 dsh-cortex-extractors（suite 里也会跳过它）。

.PARAMETER WithSuite
  可选：一并从 npm 安装 dsh-cortex-agency + dsh-cortex-extractors + dsh-powang。
  默认关；已装的包不会在未给 -Upgrade 时被覆盖。这是唯一会联网的开关。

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
  # 2026-12-11：可选下载整套——agency + extractors + powang 从 npm 装。
  # 默认关；显式给 -WithSuite 才会联网拉取。只装缺失的，不覆盖已有版本（配合 -Upgrade 才刷新）。
  [switch]$WithSuite,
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
            # 发布名是 dsh-cortex-memory；开发环境的 link 依赖常写成 dsh-cortex。
            # 两个都认，免得「已装」被判成 fresh，然后在 -Upgrade 缺省时覆盖。
            foreach ($depKey in @('dsh-cortex-memory', 'dsh-cortex')) {
                if ($deps.PSObject.Properties.Name -contains $depKey) {
                    $installed = "$depKey ($($deps.$depKey))"
                    break
                }
            }
            $extractorInstalled = $deps.PSObject.Properties.Name -contains 'dsh-cortex-extractors'
        }
    } catch { Warn "could not read $manifest" }
}
$skipMain = $false
if ($installed) {
    Ok "dsh-cortex-memory is already installed ($installed)"
    if (-not $Upgrade) {
        if ($WithSuite) {
            # 第二轮复审指出的洞：原来这里直接 exit 0，-WithSuite 会被静默跳过。
            Warn 'main package already installed - only the suite will be processed (-Upgrade to refresh the main package)'
            $skipMain = $true
        } else {
            Warn 're-run with -Upgrade to replace it (profile is backed up first)'
            if (-not $DryRun) { exit 0 }
        }
    }
} else {
    Ok 'fresh install'
}

# ------------------------------------------------------------- 6. 安装
Step 6 'install'
$targets = @()
if (-not $skipMain) { $targets += $Tgz }
if ($WithSuite) {
    Say '    suite mode: the extractor is handled in step 6b (unless -SkipExtractor)'
} elseif ($extractorTgz -and -not $SkipExtractor) {
    $targets += $extractorTgz
} elseif (-not $SkipExtractor) {
    Warn 'extractor tarball not found - installing the main package only'
} else {
    Say '    skip  dsh-cortex-extractors (-SkipExtractor)'
}
if ($targets.Count -eq 0) { Say '    nothing to install in this step' }

foreach ($t in $targets) {
    $cmdline = "`"$dshCmd`" plugin --profile $Profile add `"$t`""
    if ($DryRun) { Ok "would run: $cmdline"; continue }
    & $dshCmd plugin --profile $Profile add $t
    if ($LASTEXITCODE -ne 0) { Err "dsh plugin add failed for $([IO.Path]::GetFileName($t))"; exit 1 }
    Ok "installed $([IO.Path]::GetFileName($t))"
}

# --------------------------------------------- 6b. 可选：整套（默认不装）
if ($WithSuite) {
    Step 6b 'optional suite: agency + extractors + powang'
    $suite = @('dsh-cortex-agency', 'dsh-cortex-extractors', 'dsh-powang')
    # 2026-12-11（砚复审 P2-⑥）：一键包里带着提取器 tgz（装它时过了 SHA256），
    # suite 走 npm 时把版本钉到包内那份，别让 npm latest 悄悄绕过包内校验。
    if ($extractorTgz) {
        $m = [regex]::Match([IO.Path]::GetFileName($extractorTgz), 'dsh-cortex-extractors-([0-9]+\.[0-9]+\.[0-9]+)\.tgz')
        if ($m.Success) {
            $pin = "dsh-cortex-extractors@$($m.Groups[1].Value)"
            $suite = @($suite | ForEach-Object { if ($_ -eq 'dsh-cortex-extractors') { $pin } else { $_ } })
            Say "    pin   $pin (matches the tarball in this package)"
        }
    }
    # -SkipExtractor 与 suite 不能打架：明确跳过提取器（含钉版本后的写法）。
    if ($SkipExtractor) { $suite = @($suite | Where-Object { $_ -notlike 'dsh-cortex-extractors*' }) }
    foreach ($pkgName in $suite) {
        $depKey = ($pkgName -split '@')[0]
        $already = $false
        if (Test-Path $manifest) {
            try {
                $depsNow = (Get-Content $manifest -Raw | ConvertFrom-Json).dependencies
                if ($depsNow -and ($depsNow.PSObject.Properties.Name -contains $depKey)) { $already = $true }
            } catch { }
        }
        if ($already -and -not $Upgrade) {
            Say "    skip  $pkgName (already installed; -Upgrade to refresh)"
            continue
        }
        $cmdline = "`"$dshCmd`" plugin --profile $Profile add $pkgName"
        if ($DryRun) { Ok "would run: $cmdline"; continue }
        & $dshCmd plugin --profile $Profile add $pkgName
        if ($LASTEXITCODE -ne 0) { Err "dsh plugin add failed for $pkgName (suite)"; continue }
        Ok "installed $pkgName"
    }
} else {
    Say '    skip  suite (agency/extractors/powang) - add -WithSuite to include them'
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
