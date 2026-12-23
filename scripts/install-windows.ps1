#Requires -Version 5.1
<#
.SYNOPSIS
  Kerno Windows 一键编译并安装到 %LOCALAPPDATA%\Kerno（同时配置控制台版 kerno CLI 与 User PATH）。
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1
  powershell -ExecutionPolicy Bypass -File scripts\install-windows.ps1 -Fast
#>
param(
  [switch]$Fast,
  [switch]$NoLaunch
)

$ErrorActionPreference = "Stop"
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$InstallDir = Join-Path $env:LOCALAPPDATA "Kerno"
$BinDir = Join-Path $InstallDir "bin"
$SkillSrc = Join-Path $RootDir "skills\kerno\SKILL.md"
$SkillDst = Join-Path $env:USERPROFILE ".agents\skills\kerno\SKILL.md"

Push-Location $RootDir
try {
  if (-not $Fast) {
    Write-Host "==> [1/4] 运行前端与 Rust 全量测试..."
    pnpm test
    Push-Location (Join-Path $RootDir "src-tauri")
    try { cargo test } finally { Pop-Location }
  } else {
    Write-Host "==> [1/4] 已跳过测试 (-Fast)"
  }

  Write-Host "==> [2/4] 编译 Release 版 kerno.exe 与独立控制台 kerno-cli.exe..."
  pnpm build
  Push-Location (Join-Path $RootDir "src-tauri")
  try { cargo build --release --bin kerno --bin kerno-cli } finally { Pop-Location }

  Write-Host "==> [3/4] 安装到 $InstallDir 并配置 kerno CLI..."
  Get-Process -Name "kerno" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 300

  New-Item -ItemType Directory -Force -Path $InstallDir, $BinDir | Out-Null
  Copy-Item -Force (Join-Path $RootDir "src-tauri\target\release\kerno.exe") (Join-Path $InstallDir "kerno.exe")
  Copy-Item -Force (Join-Path $RootDir "src-tauri\target\release\kerno-cli.exe") (Join-Path $InstallDir "kerno-cli.exe")

  $CliExe = Join-Path $InstallDir "kerno-cli.exe"
  $ShimPath = Join-Path $BinDir "kerno.cmd"
  Set-Content -Path $ShimPath -Encoding ASCII -Value "@echo off`r`n`"$CliExe`" %*"

  $UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not $UserPath) { $UserPath = "" }
  $PathEntries = $UserPath.Split(';') | Where-Object { $_ -ne "" }
  if ($PathEntries -notcontains $BinDir) {
    $NewPath = ($PathEntries + $BinDir) -join ';'
    [Environment]::SetEnvironmentVariable("Path", $NewPath, "User")
    Write-Host "ℹ 已将 $BinDir 加入用户 PATH（重开终端生效）"
  }

  Write-Host "==> [4/4] 同步 AI Skill..."
  if (Test-Path $SkillSrc) {
    New-Item -ItemType Directory -Force -Path (Split-Path $SkillDst -Parent) | Out-Null
    Copy-Item -Force $SkillSrc $SkillDst
  }

  Write-Host ""
  Write-Host "✓ 安装完成：$InstallDir\kerno.exe"
  Write-Host "✓ 控制台 CLI：$ShimPath -> $CliExe"
  Write-Host "✓ AI Skill：$SkillDst"

  if (-not $NoLaunch) {
    Write-Host "==> 正在启动新版 Kerno..."
    Start-Process (Join-Path $InstallDir "kerno.exe")
  }
} finally {
  Pop-Location
}
