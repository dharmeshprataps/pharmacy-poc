#requires -Version 5.1
<#
  Pharmacy POC - per-user uninstaller (no admin rights).
  Usage:
      powershell -ExecutionPolicy Bypass -File .\uninstall.ps1
      powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -RemoveData
  By default the app files and shortcuts are removed and the business data
  folder (SQLite database + attachments) is PRESERVED. Pass -RemoveData only
  when you have a backup or really want to delete all business data.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'PharmacyPOC'),
  [switch]$RemoveData,
  [switch]$KeepApp
)

$ErrorActionPreference = 'Stop'
$appDir = Join-Path $InstallDir 'app'
$dataDir = Join-Path $InstallDir 'data'

Write-Host "Pharmacy POC uninstaller"
Write-Host "  App folder:  $appDir"
Write-Host "  Data folder: $dataDir"

# Stop processes started from this install folder.
try {
  $running = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appDir, [System.StringComparison]::OrdinalIgnoreCase)
  }
  foreach ($proc in $running) {
    Write-Host "Stopping running Pharmacy POC process $($proc.ProcessId) ..."
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
  }
} catch {
  Write-Host "Could not inspect running processes; close any open Pharmacy POC window first." -ForegroundColor Yellow
}

# Shortcuts.
$links = @(
  (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Pharmacy POC.lnk'),
  (Join-Path (Join-Path ([Environment]::GetFolderPath('Programs')) 'Pharmacy POC') 'Pharmacy POC.lnk'),
  (Join-Path ([Environment]::GetFolderPath('Startup')) 'Pharmacy POC.lnk')
)
foreach ($link in $links) {
  if (Test-Path $link) {
    Remove-Item -Path $link -Force -ErrorAction SilentlyContinue
    Write-Host "  Removed shortcut: $link"
  }
}
$startMenuDir = Join-Path ([Environment]::GetFolderPath('Programs')) 'Pharmacy POC'
if (Test-Path $startMenuDir) {
  Remove-Item -Path $startMenuDir -Recurse -Force -ErrorAction SilentlyContinue
}

# App files.
if ($KeepApp) {
  Write-Host "  Keeping app files (-KeepApp)."
} elseif (Test-Path $appDir) {
  try {
    Remove-Item -Path $appDir -Recurse -Force
    Write-Host "  Removed app files: $appDir"
  } catch {
    Write-Warning ("Could not fully remove " + $appDir + ": " + $_.Exception.Message + ". Close the app and delete the folder manually.")
  }
}

# Business data: preserved unless -RemoveData is passed explicitly.
if ($RemoveData) {
  if (Test-Path $dataDir) {
    Write-Host "  -RemoveData was passed: deleting business data in $dataDir ..." -ForegroundColor Yellow
    Remove-Item -Path $dataDir -Recurse -Force
    Write-Host "  Removed data folder: $dataDir"
  } else {
    Write-Host "  Data folder does not exist: $dataDir"
  }
  if (Test-Path $InstallDir) {
    $remaining = @(Get-ChildItem -Path $InstallDir -Force -ErrorAction SilentlyContinue)
    if ($remaining.Count -eq 0) { Remove-Item -Path $InstallDir -Force -ErrorAction SilentlyContinue }
  }
} else {
  Write-Host "  Business data PRESERVED in: $dataDir"
  Write-Host "  To delete it later: powershell -ExecutionPolicy Bypass -File .\uninstall.ps1 -RemoveData"
  Write-Host "  Or copy the folder to a backup drive before deleting."
}

Write-Host "Uninstall finished."
