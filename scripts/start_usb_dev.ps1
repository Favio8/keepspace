<#
.SYNOPSIS
    One-click USB bridge + KeepSpace Compute Node launcher for Windows 11.
.DESCRIPTION
    Auto-discovers adb.exe, enables ADB_LIBUSB=1 (for Honor/Huawei/WinUSB devices),
    sets up `adb reverse tcp:<PORT> tcp:<PORT>` so the connected Android device can
    reach the local Worker via http://127.0.0.1:<PORT> over USB, and launches the
    KeepSpace Worker via scripts/start.ps1 (auto-bootstrapping .venv & viewer if needed).
#>

[CmdletBinding()]
param(
    [switch]$NoBrowser
)

$ErrorActionPreference = "Continue"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$EnvFile = Join-Path $RepoRoot ".env"

$port = 8787
if (Test-Path $EnvFile) {
    Get-Content $EnvFile | ForEach-Object {
        if ($_.Trim() -match '^PORT\s*=\s*(\d+)') { $port = [int]$Matches[1] }
    }
}

$env:ADB_LIBUSB = "1"

# Auto-discover adb.exe
$adbCandidates = @()
$adbCmd = Get-Command "adb" -ErrorAction SilentlyContinue
if ($adbCmd) { $adbCandidates += $adbCmd.Source }
if ($env:ANDROID_HOME) { $adbCandidates += (Join-Path $env:ANDROID_HOME "platform-tools\adb.exe") }
if ($env:ANDROID_SDK_ROOT) { $adbCandidates += (Join-Path $env:ANDROID_SDK_ROOT "platform-tools\adb.exe") }
$adbCandidates += "C:\Android\Sdk\platform-tools\adb.exe"
if ($env:LOCALAPPDATA) { $adbCandidates += (Join-Path $env:LOCALAPPDATA "Android\Sdk\platform-tools\adb.exe") }
$Adb = $adbCandidates | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

if ($Adb) {
    Write-Host "[KeepSpace] Checking USB Android devices via $Adb (ADB_LIBUSB=1)..." -ForegroundColor Cyan
    & $Adb start-server | Out-Null
    $serials = & $Adb devices | Select-String "\tdevice$" | ForEach-Object { ($_ -split "\t")[0] }
    foreach ($s in $serials) {
        & $Adb -s $s reverse "tcp:$port" "tcp:$port" | Out-Null
        Write-Host "  [OK] USB reverse active on $s -> http://127.0.0.1:$port" -ForegroundColor Green
    }
    if (-not $serials) {
        Write-Host "  [INFO] No USB ADB device detected (LAN / Tailscale pairing still works)." -ForegroundColor Yellow
    }
} else {
    Write-Host "[KeepSpace] adb.exe not found in PATH or Android SDK; starting LAN/Tailscale mode." -ForegroundColor Yellow
}

$startArgs = @("-ExecutionPolicy", "Bypass", "-File", (Join-Path $ScriptDir "start.ps1"))
if ($NoBrowser) { $startArgs += "-NoBrowser" }
& powershell @startArgs
exit $LASTEXITCODE
