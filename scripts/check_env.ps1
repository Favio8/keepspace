<#
.SYNOPSIS
    KeepSpace Windows 11 Environment Checker
.DESCRIPTION
    Detects Python (3.11+), Node.js (20+), npm, FFmpeg, COLMAP, and Brush
    (including auto-discovery under `<repo>/tools/`), checks GPU adapters
    (CIM + Registry fallback), workspace readiness (.env, .venv, viewer dist,
    Windows Firewall), and prints actionable setup instructions.
#>

[CmdletBinding()]
param(
    [string]$EnvFile = ""
)

$ErrorActionPreference = "Continue"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
if (-not $EnvFile) {
    $EnvFile = Join-Path $RepoRoot ".env"
}

function Read-DotEnv {
    param([string]$Path)
    $map = @{}
    if (Test-Path $Path) {
        Get-Content $Path | ForEach-Object {
            $line = $_.Trim()
            if ($line -and -not $line.StartsWith("#") -and $line.Contains("=")) {
                $parts = $line.Split("=", 2)
                $map[$parts[0].Trim()] = $parts[1].Trim().Trim('"').Trim("'")
            }
        }
    }
    return $map
}

function Resolve-Tool {
    param(
        [string]$Configured,
        [string[]]$Fallbacks
    )
    $candidates = @()
    if ($Configured) { $candidates += $Configured }
    $candidates += $Fallbacks
    foreach ($c in $candidates) {
        if (-not $c) { continue }
        if (Test-Path $c) { return (Resolve-Path $c).Path }
        $cmd = Get-Command $c -ErrorAction SilentlyContinue
        if ($cmd) { return $cmd.Source }
    }
    return $null
}

function Get-ToolVersion {
    param([string]$Exe, [string[]]$VersionArgs)
    try {
        $out = & $Exe @VersionArgs 2>&1 | Select-Object -First 1
        return ($out | Out-String).Trim()
    } catch {
        return "detected (version probe failed)"
    }
}

function Get-GpuAdapters {
    $names = @()
    try {
        $names = @(Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object -ExpandProperty Name)
    } catch {}
    if (-not $names -or $names.Count -eq 0) {
        try {
            $regPath = "HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\0*"
            $names = @(Get-ItemProperty -Path $regPath -Name DriverDesc -ErrorAction SilentlyContinue |
                Select-Object -ExpandProperty DriverDesc | Where-Object { $_ })
        } catch {}
    }
    return $names
}

$envMap = Read-DotEnv -Path $EnvFile
$port = if ($envMap["PORT"]) { $envMap["PORT"] } else { "8787" }

Write-Host ""
Write-Host "============================================================" -ForegroundColor DarkYellow
Write-Host "  KeepSpace Local Compute Node - Environment Diagnostics" -ForegroundColor Yellow
Write-Host "============================================================" -ForegroundColor DarkYellow
Write-Host ""

# 1. GPU Detection
Write-Host "[GPU Adapters]" -ForegroundColor Cyan
$gpus = Get-GpuAdapters
if ($gpus.Count -gt 0) {
    foreach ($g in $gpus) { Write-Host "  - $g" }
} else {
    Write-Host "  - Unable to query GPU adapters" -ForegroundColor DarkGray
}
Write-Host ""

# 2. Tool Checks
$results = @()

# Python (>= 3.11)
function Find-Python311 {
    $candidates = @(
        @{ Exe = "py"; Prefix = @("-3.12") },
        @{ Exe = "py"; Prefix = @("-3.11") },
        @{ Exe = "py"; Prefix = @("-3") },
        @{ Exe = "python"; Prefix = @() },
        @{ Exe = "python3"; Prefix = @() }
    )
    foreach ($c in $candidates) {
        $cmd = Get-Command $c.Exe -ErrorAction SilentlyContinue
        if (-not $cmd) { continue }
        try {
            $verArgs = @($c.Prefix) + @("-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')")
            $verStr = (& $cmd.Source @verArgs 2>$null | Select-Object -First 1)
            if ($verStr -and $verStr -match '^(\d+)\.(\d+)$') {
                $maj = [int]$Matches[1]; $min = [int]$Matches[2]
                if ($maj -gt 3 -or ($maj -eq 3 -and $min -ge 11)) {
                    return @{ Exe = $cmd.Source; Prefix = $c.Prefix; Version = "$maj.$min" }
                }
            }
        } catch {}
    }
    return $null
}

$py = Find-Python311
$pyPath = $py.Exe
$pyVer = if ($py) { $py.Version } else { "MISSING" }
$pyOk = [bool]$py
$results += [PSCustomObject]@{
    Tool = "Python (3.11+)"
    Required = "Core Worker"
    Status = if ($pyOk) { "OK" } elseif ($pyPath) { "TOO OLD" } else { "MISSING" }
    Version = $pyVer
    Path = if ($pyPath) { $pyPath } else { "-" }
    Hint = "https://www.python.org/downloads/ or winget install Python.Python.3.12"
}

# Node.js (>= 20)
$nodePath = Resolve-Tool -Configured $null -Fallbacks @("node")
$nodeVer = "MISSING"
$nodeOk = $false
if ($nodePath) {
    $nodeVer = Get-ToolVersion $nodePath @("--version")
    if ($nodeVer -match '^v(\d+)\.') {
        $nodeOk = ([int]$Matches[1] -ge 20)
    }
}
$results += [PSCustomObject]@{
    Tool = "Node.js (20+)"
    Required = "Viewer & Mobile"
    Status = if ($nodeOk) { "OK" } elseif ($nodePath) { "TOO OLD" } else { "MISSING" }
    Version = $nodeVer
    Path = if ($nodePath) { $nodePath } else { "-" }
    Hint = "https://nodejs.org/ or winget install OpenJS.NodeJS.LTS"
}

# npm
$npmPath = Resolve-Tool -Configured $null -Fallbacks @("npm.cmd", "npm")
$npmVer = if ($npmPath) { Get-ToolVersion $npmPath @("--version") } else { "MISSING" }
$results += [PSCustomObject]@{
    Tool = "npm"
    Required = "Viewer & Mobile"
    Status = if ($npmPath) { "OK" } else { "MISSING" }
    Version = $npmVer
    Path = if ($npmPath) { $npmPath } else { "-" }
    Hint = "Bundled with Node.js 20+ LTS"
}

# FFmpeg (optional for Mock mode, required for BrushEngine & real audio/cover)
$ffmpegFallbacks = @(
    (Join-Path $RepoRoot "tools\ffmpeg\bin\ffmpeg.exe"),
    "ffmpeg"
)
$ffmpegPath = Resolve-Tool -Configured $envMap["FFMPEG_PATH"] -Fallbacks $ffmpegFallbacks
$ffmpegVer = if ($ffmpegPath) { Get-ToolVersion $ffmpegPath @("-version") } else { "MISSING" }
if ($ffmpegVer.Length -gt 55) { $ffmpegVer = $ffmpegVer.Substring(0, 55) + "..." }
$results += [PSCustomObject]@{
    Tool = "FFmpeg"
    Required = "BrushEngine & Audio"
    Status = if ($ffmpegPath) { "OK" } else { "OPTIONAL (Mock OK)" }
    Version = $ffmpegVer
    Path = if ($ffmpegPath) { $ffmpegPath } else { "-" }
    Hint = "winget install Gyan.FFmpeg (or run scripts/install_engines.ps1)"
}

# COLMAP (auto-detects <repo>/tools/colmap/)
$colmapFallbacks = @(
    (Join-Path $RepoRoot "tools\colmap\bin\colmap.exe"),
    (Join-Path $RepoRoot "tools\colmap\COLMAP.bat"),
    "colmap",
    "colmap.bat"
)
$colmapPath = Resolve-Tool -Configured $envMap["COLMAP_PATH"] -Fallbacks $colmapFallbacks
$colmapVer = if ($colmapPath) { Get-ToolVersion $colmapPath @("-h") } else { "MISSING" }
if ($colmapVer.Length -gt 55) { $colmapVer = $colmapVer.Substring(0, 55) + "..." }
$results += [PSCustomObject]@{
    Tool = "COLMAP"
    Required = "BrushEngine (Real SfM)"
    Status = if ($colmapPath) { "OK" } else { "OPTIONAL (Mock OK)" }
    Version = $colmapVer
    Path = if ($colmapPath) { $colmapPath } else { "-" }
    Hint = "Run scripts/install_engines.ps1 or download COLMAP no-CUDA zip into tools/colmap/"
}

# Brush (auto-detects <repo>/tools/brush/)
$brushFallbacks = @(
    (Join-Path $RepoRoot "tools\brush\brush_app.exe"),
    (Join-Path $RepoRoot "tools\brush\brush.exe"),
    "brush",
    "brush_app",
    "brush_cli"
)
$brushPath = Resolve-Tool -Configured $envMap["BRUSH_PATH"] -Fallbacks $brushFallbacks
$brushVer = if ($brushPath) { Get-ToolVersion $brushPath @("--help") } else { "MISSING" }
if ($brushVer.Length -gt 55) { $brushVer = $brushVer.Substring(0, 55) + "..." }
$results += [PSCustomObject]@{
    Tool = "Brush (WebGPU)"
    Required = "BrushEngine (Intel iGPU 3DGS)"
    Status = if ($brushPath) { "OK" } else { "OPTIONAL (Mock OK)" }
    Version = $brushVer
    Path = if ($brushPath) { $brushPath } else { "-" }
    Hint = "Run scripts/install_engines.ps1 or download Brush Windows zip into tools/brush/"
}

# Optional desktop runtime and remote tunnel.
$webView = Get-ItemProperty -Path @(
    "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\*",
    "HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\*",
    "HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\*"
) -ErrorAction SilentlyContinue | Where-Object {
    $_.name -like "*WebView2*" -and $_.pv -and $_.pv -ne "0.0.0.0"
} | Select-Object -First 1
$results += [PSCustomObject]@{
    Tool = "WebView2"
    Required = "Native desktop"
    Status = if ($webView) { "OK" } else { "NOT DETECTED" }
    Version = $webView.pv
}
$cfTool = if ($env:CLOUDFLARED_PATH) { $env:CLOUDFLARED_PATH } else { $envMap["CLOUDFLARED_PATH"] }
$cfPath = Resolve-Tool -Configured $cfTool -Fallbacks @(
    "cloudflared", (Join-Path $RepoRoot "tools\cloudflared\cloudflared.exe")
)
$results += [PSCustomObject]@{
    Tool = "cloudflared"
    Required = "Remote tunnel"
    Status = if ($cfPath) { "OK" } else { "NOT DETECTED" }
    Version = if ($cfPath) { Get-ToolVersion $cfPath @("--version") } else { "-" }
}

Write-Host "[Toolchain Status]" -ForegroundColor Cyan
$results | Format-Table -Property Tool, Status, Required, Version -AutoSize

# 3. Workspace Readiness
Write-Host "[Workspace Readiness]" -ForegroundColor Cyan
$hasEnv = Test-Path $EnvFile
$hasVenv = Test-Path (Join-Path $RepoRoot "apps\worker\.venv\Scripts\python.exe")
$hasDist = Test-Path (Join-Path $RepoRoot "packages\viewer\dist\index.html")
$fwOk = $false
try {
    $fwOut = & netsh advfirewall firewall show rule name="KeepSpace Worker" 2>&1 | Out-String
    $fwOk = ($fwOut -match "KeepSpace Worker")
} catch {}
Write-Host ("  - .env config          : " + $(if ($hasEnv) { "OK" } else { "Auto-created on start.bat" }))
Write-Host ("  - Worker .venv         : " + $(if ($hasVenv) { "OK" } else { "Auto-created on start.bat" }))
Write-Host ("  - Desktop Viewer dist  : " + $(if ($hasDist) { "OK" } else { "Auto-built on start.bat" }))
Write-Host ("  - Firewall TCP $port    : " + $(if ($fwOk) { "OK (LAN phone pairing open)" } else { "Not configured (optional for localhost; allow TCP $port for Wi-Fi pairing)" }))
Write-Host ""

$missingCore = $results | Where-Object { $_.Status -in @("MISSING", "TOO OLD") }
$missingReal = $results | Where-Object { $_.Status -like "OPTIONAL*" }

if ($missingCore.Count -gt 0) {
    Write-Host "[Action Required - Missing Core Dependencies]" -ForegroundColor Red
    foreach ($m in $missingCore) {
        Write-Host "  * $($m.Tool): $($m.Hint)" -ForegroundColor Yellow
    }
    Write-Host ""
}

if ($missingReal.Count -gt 0) {
    Write-Host "[Real 3DGS Reconstruction (BrushEngine) Setup]" -ForegroundColor Yellow
    Write-Host "  MockEngine works out-of-the-box right now. To enable real Intel iGPU 3DGS reconstruction,"
    Write-Host "  run: powershell -ExecutionPolicy Bypass -File scripts/install_engines.ps1" -ForegroundColor Cyan
    foreach ($m in $missingReal) {
        Write-Host "  * $($m.Tool): $($m.Hint)" -ForegroundColor Gray
    }
    Write-Host ""
}

if ($missingCore.Count -eq 0 -and $missingReal.Count -eq 0) {
    Write-Host "All dependencies (Core + BrushEngine) are ready! Double-click start.bat to launch." -ForegroundColor Green
} elseif ($missingCore.Count -eq 0) {
    Write-Host "Core stack is ready for MockEngine + Desktop/Mobile! Double-click start.bat to launch." -ForegroundColor Green
}

if ($missingCore.Count -gt 0) {
    exit 1
}
exit 0
