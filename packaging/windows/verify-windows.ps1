#requires -Version 5.1
<#
  Pharmacy POC - Windows smoke check.
  Starts the packaged server with a throw-away data directory on 127.0.0.1,
  waits for /api/health, checks the SQLite file is created, then stops it.
  Run it from the extracted package folder or from the installed app folder
  after installing:
      powershell -ExecutionPolicy Bypass -File .\verify-windows.ps1
  Optional switches: -Port 4399  -KeepTemp  -SkipVersionCheck
  This script performs NO business writes and does not touch your real data.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'PharmacyPOC'),
  [int]$Port = 4399,
  [switch]$KeepTemp,
  [switch]$SkipVersionCheck
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
if (Test-Path (Join-Path $scriptDir 'node.exe')) {
  $appDir = $scriptDir
} else {
  $appDir = Join-Path $InstallDir 'app'
}
if (-not (Test-Path (Join-Path $appDir 'node.exe'))) {
  throw "Could not find node.exe / server.mjs. Run this from the extracted package or install first (looked in $appDir)."
}

$manifest = $null
$manifestPath = Join-Path $appDir 'manifest.json'
if (Test-Path $manifestPath) {
  try { $manifest = Get-Content -Path $manifestPath -Raw | ConvertFrom-Json } catch { $manifest = $null }
}

Write-Host "Pharmacy POC Windows smoke check"
Write-Host "  App folder: $appDir"
$failures = @()

if (-not $SkipVersionCheck) {
  try {
    $version = (& (Join-Path $appDir 'node.exe') --version 2>&1 | Out-String).Trim()
    Write-Host "  node.exe --version: $version"
    if ($version -notmatch '^v\d+\.\d+\.\d+') { $failures += "node.exe --version returned '$version'" }
    if ($manifest -and $manifest.nodeVersion -and ($version -ne $manifest.nodeVersion)) {
      $failures += "node.exe version $version does not match manifest $($manifest.nodeVersion)"
    }
  } catch {
    $failures += "node.exe could not be executed: $($_.Exception.Message)"
  }
}

$tmpRoot = Join-Path $env:TEMP ("PharmacyPOC-verify-" + [Guid]::NewGuid().ToString('N'))
$tmpData = Join-Path $tmpRoot 'data'
New-Item -ItemType Directory -Force -Path $tmpData | Out-Null
$stdout = Join-Path $tmpRoot 'server.stdout.log'
$stderr = Join-Path $tmpRoot 'server.stderr.log'

$oldHost = $env:PHARMACY_HOST
$oldPort = $env:PHARMACY_PORT
$oldData = $env:PHARMACY_DATA_DIR
$proc = $null
try {
  $env:PHARMACY_HOST = '127.0.0.1'
  $env:PHARMACY_PORT = "$Port"
  $env:PHARMACY_DATA_DIR = $tmpData
  $serverArg = '"' + (Join-Path $appDir 'server.mjs') + '"'
  $proc = Start-Process -FilePath (Join-Path $appDir 'node.exe') -ArgumentList $serverArg -WorkingDirectory $appDir -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr -WindowStyle Hidden
  $health = $null
  $deadline = (Get-Date).AddSeconds(40)
  while ((Get-Date) -lt $deadline) {
    if ($proc.HasExited) { break }
    try {
      $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 2
      if ($health -and $health.ok -eq $true) { break }
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  if ($null -eq $health -or $health.ok -ne $true) {
    $failures += "/api/health did not respond OK within 40s"
  } else {
    Write-Host "  GET /api/health -> ok=$($health.ok) service=$($health.service) time=$($health.time)"
    try {
      $setup = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/setup/status" -TimeoutSec 5
      Write-Host "  GET /api/setup/status -> needsSetup=$($setup.needsSetup) hasStore=$($setup.hasStore)"
    } catch {
      $failures += "/api/setup/status failed: $($_.Exception.Message)"
    }
  }
  $dbPath = Join-Path $tmpData 'pharmacy.db'
  Start-Sleep -Milliseconds 500
  if (Test-Path $dbPath) {
    Write-Host "  SQLite database created: $dbPath ($((Get-Item $dbPath).Length) bytes)"
  } else {
    $failures += "SQLite database was not created at $dbPath"
  }
} catch {
  $failures += "Verification error: $($_.Exception.Message)"
} finally {
  if ($proc -and -not $proc.HasExited) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300
  }
  # Restore environment variables so we do not leak them into the caller's shell.
  if ($null -eq $oldHost) { Remove-Item Env:PHARMACY_HOST -ErrorAction SilentlyContinue } else { $env:PHARMACY_HOST = $oldHost }
  if ($null -eq $oldPort) { Remove-Item Env:PHARMACY_PORT -ErrorAction SilentlyContinue } else { $env:PHARMACY_PORT = $oldPort }
  if ($null -eq $oldData) { Remove-Item Env:PHARMACY_DATA_DIR -ErrorAction SilentlyContinue } else { $env:PHARMACY_DATA_DIR = $oldData }
  if ($failures.Count -gt 0) {
    Write-Host ""
    Write-Host "  --- server stdout ---" -ForegroundColor Yellow
    if (Test-Path $stdout) { Get-Content -Path $stdout -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  $_" } }
    Write-Host "  --- server stderr ---" -ForegroundColor Yellow
    if (Test-Path $stderr) { Get-Content -Path $stderr -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  $_" } }
  }
  if (-not $KeepTemp) {
    Remove-Item -Path $tmpRoot -Recurse -Force -ErrorAction SilentlyContinue
  } else {
    Write-Host "  Temp files kept at: $tmpRoot"
  }
}

Write-Host ""
if ($failures.Count -eq 0) {
  Write-Host "PASS - Windows runtime, bundled server, HTTP health and SQLite initialisation work." -ForegroundColor Green
  exit 0
} else {
  Write-Host "FAIL - the following checks failed:" -ForegroundColor Red
  foreach ($f in $failures) { Write-Host "  - $f" -ForegroundColor Red }
  exit 1
}
