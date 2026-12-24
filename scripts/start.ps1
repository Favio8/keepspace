<#
.SYNOPSIS
    KeepSpace 1-Click Bootstrap & Launcher for Windows 11.
.DESCRIPTION
    Idempotently initializes .env, Python .venv, Python dependencies, and the
    Desktop Web Console (packages/viewer/dist), checks Windows Firewall for LAN
    phone pairing, launches the KeepSpace Worker, and opens http://127.0.0.1:8787
    automatically in your default browser.
#>

[CmdletBinding()]
param(
    [switch]$NoBrowser,
    [switch]$RebuildViewer,
    [switch]$ReinstallDeps
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$WorkerDir = Join-Path $RepoRoot "apps\worker"
$ViewerDir = Join-Path $RepoRoot "packages\viewer"
$VenvDir = Join-Path $WorkerDir ".venv"
$VenvPython = Join-Path $VenvDir "Scripts\python.exe"
$EnvFile = Join-Path $RepoRoot ".env"
$EnvExample = Join-Path $RepoRoot ".env.example"
$ReqFile = Join-Path $WorkerDir "requirements.txt"
$ReqStamp = Join-Path $VenvDir ".requirements.sha256"
$ViewerDistIndex = Join-Path $ViewerDir "dist\index.html"

Write-Host ""
Write-Host "============================================================" -ForegroundColor DarkYellow
Write-Host "  KeepSpace - Local-First 3D Spatial Memory Album" -ForegroundColor Yellow
Write-Host "============================================================" -ForegroundColor DarkYellow
Write-Host ""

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

function Find-Node20 {
    $cmd = Get-Command "node" -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }
    try {
        $v = (& $cmd.Source --version 2>$null | Select-Object -First 1).Trim()
        if ($v -match '^v(\d+)\.') {
            if ([int]$Matches[1] -ge 20) {
                return @{ Exe = $cmd.Source; Version = $v }
            }
        }
    } catch {}
    return $null
}

# 1. Check Python 3.11+
$py = Find-Python311
if (-not $py) {
    Write-Host "[ERROR] Python 3.11+ is required but was not found." -ForegroundColor Red
    Write-Host "  Install with: winget install Python.Python.3.12" -ForegroundColor Yellow
    Write-Host "  Or download : https://www.python.org/downloads/" -ForegroundColor Yellow
    exit 1
}
Write-Host "[1/5] Python $($py.Version) ready ($($py.Exe))" -ForegroundColor Green

# 2. Ensure .env exists
if (-not (Test-Path $EnvFile)) {
    Copy-Item $EnvExample $EnvFile
    Write-Host "[2/5] Created .env from .env.example (default MockEngine ready)." -ForegroundColor Green
} else {
    Write-Host "[2/5] Using existing .env" -ForegroundColor Green
}

# Read configured PORT from .env (default 8787)
$port = 8787
Get-Content $EnvFile | ForEach-Object {
    $line = $_.Trim()
    if ($line -match '^PORT\s*=\s*(\d+)') { $port = [int]$Matches[1] }
}

# 3. Ensure Python .venv & dependencies
if (-not (Test-Path $VenvPython)) {
    Write-Host "[3/5] Creating Python virtual environment in apps\worker\.venv ..." -ForegroundColor Cyan
    $venvArgs = @($py.Prefix) + @("-m", "venv", $VenvDir)
    & $py.Exe @venvArgs
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Failed to create .venv." -ForegroundColor Red
        exit 1
    }
}

$reqHash = (Get-FileHash -Path $ReqFile -Algorithm SHA256).Hash
$installedHash = if (Test-Path $ReqStamp) { (Get-Content $ReqStamp -Raw).Trim() } else { "" }
if ($ReinstallDeps -or ($reqHash -ne $installedHash)) {
    Write-Host "[3/5] Installing Python dependencies (first run takes ~30-60s)..." -ForegroundColor Cyan
    $uvCmd = Get-Command "uv" -ErrorAction SilentlyContinue
    if ($uvCmd) {
        & $uvCmd.Source pip install --python $VenvPython -r $ReqFile
    } else {
        & $VenvPython -m pip install --upgrade pip --quiet
        & $VenvPython -m pip install -r $ReqFile
    }
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[ERROR] Failed to install Worker Python dependencies." -ForegroundColor Red
        exit 1
    }
    Set-Content -Path $ReqStamp -Value $reqHash -NoNewline
}
Write-Host "[3/5] Worker Python environment ready." -ForegroundColor Green

# 4. Ensure Desktop Web Console (packages/viewer/dist) is built
if ($RebuildViewer -or -not (Test-Path $ViewerDistIndex)) {
    $node = Find-Node20
    if (-not $node) {
        Write-Host "[WARN] Node.js 20+ not found; skipping Desktop Console build." -ForegroundColor Yellow
        Write-Host "       Install Node.js LTS: winget install OpenJS.NodeJS.LTS" -ForegroundColor Gray
    } else {
        Write-Host "[4/5] Building Desktop 3D Web Console (packages\viewer)..." -ForegroundColor Cyan
        Push-Location $ViewerDir
        try {
            if (-not (Test-Path (Join-Path $ViewerDir "node_modules"))) {
                & npm install
                if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
            }
            & npm run build
            if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
        } finally {
            Pop-Location
        }
        Write-Host "[4/5] Desktop 3D Web Console built." -ForegroundColor Green
    }
} else {
    Write-Host "[4/5] Desktop 3D Web Console already built (use -RebuildViewer to force)." -ForegroundColor Green
}

# 5. Check Windows Firewall for LAN phone pairing (non-fatal)
try {
    $fwOut = & netsh advfirewall firewall show rule name="KeepSpace Worker" 2>&1 | Out-String
    if ($fwOut -notmatch "KeepSpace Worker") {
        Write-Host "[INFO] Windows Firewall rule for port $port not detected yet." -ForegroundColor Yellow
        Write-Host "       If your phone cannot connect over Wi-Fi, run once in an Admin PowerShell:" -ForegroundColor Gray
        Write-Host "       netsh advfirewall firewall add rule name=`"KeepSpace Worker`" dir=in action=allow protocol=TCP localport=$port" -ForegroundColor Gray
    }
} catch {}

# Auto-open browser once /api/health responds
$localUrl = "http://127.0.0.1:$port"
if (-not $NoBrowser) {
    Start-Job -ScriptBlock {
        param($url)
        for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Milliseconds 500
            try {
                $r = Invoke-WebRequest -Uri "$url/api/health" -UseBasicParsing -TimeoutSec 2
                if ($r.StatusCode -eq 200) {
                    Start-Process $url
                    break
                }
            } catch {}
        }
    } -ArgumentList $localUrl | Out-Null
}

Write-Host "[5/5] Starting KeepSpace Compute Node at $localUrl ..." -ForegroundColor Green
Write-Host "      Press Ctrl+C to stop." -ForegroundColor DarkGray
Write-Host ""

Push-Location $WorkerDir
try {
    & $VenvPython run.py
} finally {
    Pop-Location
}
Write-Host "Tip: Run .\scripts\install_desktop_shortcut.ps1 for a console-free KeepSpace desktop shortcut." -ForegroundColor DarkGray
