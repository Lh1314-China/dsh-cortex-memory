#Requires -Version 5.1
<#
.SYNOPSIS
  可选本地引擎安装助手（Ollama + bge-m3 向量模型）

.DESCRIPTION
  cortex 不依赖向量引擎也能跑（会退回内置的轻量召回）。装上 Ollama 与
  bge-m3 之后语义召回质量更好。本脚本只做两件事：
    1. 报告现状（Ollama 有没有、bge-m3 在不在）
    2. 打印/执行安装命令（-Install 才真的动）

.PARAMETER DryRun
  只看计划（默认行为，与 -Install 互斥）。

.PARAMETER Install
  真的执行 ollama pull bge-m3（Ollama 本身需要你先自己装）。

.EXAMPLE
  .\install-engines.ps1 -DryRun
  .\install-engines.ps1 -Install
#>
param(
  [switch]$DryRun,
  [switch]$Install
)

$ErrorActionPreference = 'Stop'
$model = 'bge-m3'

function Say($m) { Write-Host $m }
function Ok($m) { Write-Host "    ok   $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    warn $m" -ForegroundColor Yellow }

Say 'cortex optional engines'
Say '-----------------------'

$ollama = Get-Command ollama -ErrorAction SilentlyContinue
if (-not $ollama) {
    Warn 'ollama not found on PATH'
    Say ''
    Say '  cortex runs fine without it. If you want semantic recall:'
    Say '    1. download Ollama:  https://ollama.com/download'
    Say '    2. install it, reopen a terminal'
    Say "    3. run:  ollama pull $model"
    Say '    4. back in DSH:  cortex_health  should show the vector engine'
    Say ''
    Say '  (this script does not download Ollama for you - it is a ~1GB installer)'
    exit 0
}
Ok "ollama: $($ollama.Source)"

$list = & ollama list 2>$null
$hasModel = $false
if ($list) { $hasModel = ($list -join "`n") -match [regex]::Escape($model) }
if ($hasModel) {
    Ok "model $model is already pulled"
    exit 0
}

Warn "model $model is not pulled yet"
$cmd = "ollama pull $model"
Say ''
Say "  command:  $cmd"
if ($Install -and -not $DryRun) {
    Say ''
    Say '  running it now (about 1.2 GB download)...'
    & ollama pull $model
    if ($LASTEXITCODE -ne 0) { Write-Host '    FAIL pull failed' -ForegroundColor Red; exit 1 }
    Ok 'pulled'
} else {
    Say ''
    Say '  dry run - nothing downloaded. Re-run with -Install to pull it.'
}
