#requires -Version 5.1
<#
  Pharmacy POC - per-user Windows installer (no admin rights, offline).
  Usage (from the extracted portable package or the installed app folder):
      powershell -ExecutionPolicy Bypass -File .\install.ps1
  Optional switches:
      -InstallDir <path>      default: %LOCALAPPDATA%\PharmacyPOC
      -NoDesktopShortcut      skip the Desktop shortcut
      -Autostart              also add a Startup shortcut (off by default)
      -NoLaunch               do not start the app after installing
  The installer copies app files into <InstallDir>\app and NEVER touches
  <InstallDir>\data; re-running it upgrades the app and keeps business data.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = (Join-Path $env:LOCALAPPDATA 'PharmacyPOC'),
  [switch]$NoDesktopShortcut,
  [switch]$Autostart,
  [switch]$NoLaunch
)

$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$appDir = Join-Path $InstallDir 'app'
$dataDir = Join-Path $InstallDir 'data'
$required = @('node.exe', 'server.mjs', 'launcher.mjs', 'start-pharmacy.cmd', 'manifest.json', 'README.txt')
$missing = @()
foreach ($file in $required) {
  if (-not (Test-Path (Join-Path $src $file))) { $missing += $file }
}
if (-not (Test-Path (Join-Path $src 'dist\public\index.html'))) { $missing += 'dist\public\index.html' }
if ($missing.Count -gt 0) {
  throw ("The package is incomplete; missing: " + ($missing -join ', ') + ". Extract the whole zip to a folder before running install.ps1.")
}

Write-Host "Pharmacy POC installer"
Write-Host "  Source:      $src"
Write-Host "  App folder:  $appDir"
Write-Host "  Data folder: $dataDir (never replaced by upgrades)"

# 1. Stop a running instance from this install folder so node.exe can be replaced.
try {
  $running = Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($appDir, [System.StringComparison]::OrdinalIgnoreCase)
  }
  foreach ($proc in $running) {
    Write-Host "Stopping running Pharmacy POC process $($proc.ProcessId) ..."
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
  }
} catch {
  Write-Host "Could not inspect running processes; close any open Pharmacy POC window before continuing." -ForegroundColor Yellow
}

# 2. Stage the new app next to the old one, then swap. Data lives outside app/.
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$staging = Join-Path $InstallDir ("app.staging-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $staging | Out-Null
try {
  Copy-Item -Path (Join-Path $src '*') -Destination $staging -Recurse -Force
  if (Test-Path $appDir) {
    Remove-Item -Path $appDir -Recurse -Force
  }
  Move-Item -Path $staging -Destination $appDir
} catch {
  if (Test-Path $staging) { Remove-Item -Path $staging -Recurse -Force -ErrorAction SilentlyContinue }
  throw ("Could not install app files: " + $_.Exception.Message + ". Close any running Pharmacy POC window and retry; business data in " + $dataDir + " was not touched.")
}

# 3. Create the persistent data directory (existing data is left untouched).
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
if (-not (Test-Path (Join-Path $dataDir 'pharmacy.db'))) {
  Write-Host "  A new empty data folder will be initialised on first launch: $dataDir"
} else {
  Write-Host "  Existing business data found and preserved: $dataDir"
}

# 4. Shortcuts (per-user, no admin needed).
$startCmd = Join-Path $appDir 'start-pharmacy.cmd'
$shell = New-Object -ComObject WScript.Shell

function New-PharmacyShortcut([string]$LinkPath, [string]$WorkingDir) {
  $lnk = $shell.CreateShortcut($LinkPath)
  $lnk.TargetPath = $startCmd
  $lnk.WorkingDirectory = $WorkingDir
  $lnk.WindowStyle = 7
  $lnk.Description = 'Pharmacy POC offline billing and inventory workspace'
  $lnk.Save()
}

$startMenuDir = Join-Path ([Environment]::GetFolderPath('Programs')) 'Pharmacy POC'
New-Item -ItemType Directory -Force -Path $startMenuDir | Out-Null
$startMenuLink = Join-Path $startMenuDir 'Pharmacy POC.lnk'
New-PharmacyShortcut -LinkPath $startMenuLink -WorkingDir $appDir
Write-Host "  Start Menu shortcut: $startMenuLink"

if (-not $NoDesktopShortcut) {
  $desktopLink = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Pharmacy POC.lnk'
  New-PharmacyShortcut -LinkPath $desktopLink -WorkingDir $appDir
  Write-Host "  Desktop shortcut:    $desktopLink"
}

if ($Autostart) {
  $startupDir = [Environment]::GetFolderPath('Startup')
  $startupLink = Join-Path $startupDir 'Pharmacy POC.lnk'
  New-PharmacyShortcut -LinkPath $startupLink -WorkingDir $appDir
  Write-Host "  Autostart shortcut:  $startupLink"
} else {
  Write-Host "  Autostart:           not enabled (pass -Autostart to enable; no admin needed)"
}

# 5. Launch (unless asked not to).
if (-not $NoLaunch) {
  Start-Process -FilePath $startCmd -WorkingDirectory $appDir
  Write-Host "  Started Pharmacy POC. The browser should open at http://127.0.0.1:4310/ (or the next free port)."
}

Write-Host ""
Write-Host "Installed Pharmacy POC to $InstallDir"
Write-Host "  Start:     '$startMenuLink' (or run $startCmd)"
Write-Host "  Data:      $dataDir  - kept across upgrades and uninstall unless you pass -RemoveData"
Write-Host "  Uninstall: powershell -ExecutionPolicy Bypass -File `"$appDir\uninstall.ps1`"  (keeps data)"
Write-Host "  Verify:    powershell -ExecutionPolicy Bypass -File `"$appDir\verify-windows.ps1`""
