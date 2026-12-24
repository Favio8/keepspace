<#
.SYNOPSIS
    One-click installer for KeepSpace real 3DGS engines (FFmpeg + COLMAP CPU + Brush WebGPU) on Windows 11.
.DESCRIPTION
    Downloads and extracts the official no-CUDA Windows release of COLMAP and
    the official Windows WebGPU release of ArthurBrussee/brush into `<repo>/tools/`,
    installs FFmpeg via winget if missing, updates `.env` to enable `brush`, and
    runs `scripts/check_env.ps1` to confirm readiness.
#>

[CmdletBinding()]
param(
    [switch]$Force,
    [switch]$SkipEnvUpdate
)

$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot = Split-Path -Parent $ScriptDir
$ToolsDir = Join-Path $RepoRoot "tools"
$ColmapDir = Join-Path $ToolsDir "colmap"
$BrushDir = Join-Path $ToolsDir "brush"
$EnvFile = Join-Path $RepoRoot ".env"
$EnvExample = Join-Path $RepoRoot ".env.example"

New-Item -ItemType Directory -Force -Path $ToolsDir | Out-Null

Write-Host ""
Write-Host "============================================================" -ForegroundColor DarkYellow
Write-Host "  KeepSpace Real 3DGS Engine Installer (Intel iGPU Ready)" -ForegroundColor Yellow
Write-Host "============================================================" -ForegroundColor DarkYellow
Write-Host ""

function Get-GitHubReleaseAssetUrl {
    param(
        [string]$Repo,
        [string]$NamePattern
    )
    $headers = @{ "User-Agent" = "KeepSpace-Installer/1.0" }
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$Repo/releases/latest" -Headers $headers -TimeoutSec 30
    $asset = $release.assets | Where-Object { $_.name -match $NamePattern } | Select-Object -First 1
    if (-not $asset) {
        throw "No matching asset ($NamePattern) found in latest release of $Repo ($($release.tag_name))."
    }
    return @{ Tag = $release.tag_name; Name = $asset.name; Url = $asset.browser_download_url }
}

function Expand-FlattenedArchive {
    param(
        [string]$ArchivePath,
        [string]$DestDir
    )
    $tmpDir = Join-Path $env:TEMP ("ks-extract-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Force -Path $tmpDir | Out-Null
    try {
        if ($ArchivePath.EndsWith(".zip")) {
            Expand-Archive -Path $ArchivePath -DestinationPath $tmpDir -Force
        } elseif ($ArchivePath.EndsWith(".tar.xz") -or $ArchivePath.EndsWith(".tar.gz") -or $ArchivePath.EndsWith(".tgz")) {
            & tar -xf $ArchivePath -C $tmpDir
            if ($LASTEXITCODE -ne 0) { throw "tar extraction failed for $ArchivePath" }
        } else {
            throw "Unsupported archive format: $ArchivePath"
        }

        if (Test-Path $DestDir) {
            Remove-Item -Recurse -Force $DestDir
        }
        $entries = Get-ChildItem -Path $tmpDir
        if ($entries.Count -eq 1 -and $entries[0].PSIsContainer) {
            Move-Item -Path $entries[0].FullName -Destination $DestDir
        } else {
            New-Item -ItemType Directory -Force -Path $DestDir | Out-Null
            Move-Item -Path (Join-Path $tmpDir "*") -Destination $DestDir
        }
    } finally {
        if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue }
    }
}

# 1. FFmpeg
$ffmpegCmd = Get-Command "ffmpeg" -ErrorAction SilentlyContinue
if ($ffmpegCmd) {
    Write-Host "[1/4] FFmpeg already installed ($($ffmpegCmd.Source))." -ForegroundColor Green
} else {
    $winget = Get-Command "winget" -ErrorAction SilentlyContinue
    if ($winget) {
        Write-Host "[1/4] Installing FFmpeg via winget (Gyan.FFmpeg)..." -ForegroundColor Cyan
        & $winget.Source install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
    } else {
        Write-Host "[1/4] winget not found. Please install FFmpeg manually from https://www.gyan.dev/ffmpeg/builds/" -ForegroundColor Yellow
    }
}

# 2. COLMAP (Windows no-CUDA CPU build)
$existingColmap = @(
    (Join-Path $ColmapDir "bin\colmap.exe"),
    (Join-Path $ColmapDir "COLMAP.bat")
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $Force -and $existingColmap) {
    Write-Host "[2/4] COLMAP already installed ($existingColmap)." -ForegroundColor Green
} else {
    Write-Host "[2/4] Querying latest COLMAP no-CUDA Windows release..." -ForegroundColor Cyan
    $colmapAsset = Get-GitHubReleaseAssetUrl -Repo "colmap/colmap" -NamePattern "windows.*nocuda.*\.zip$|no-cuda.*windows.*\.zip$|windows-no-cuda\.zip$"
    $zipPath = Join-Path $env:TEMP $colmapAsset.Name
    Write-Host "      Downloading $($colmapAsset.Tag) ($($colmapAsset.Name))..." -ForegroundColor Gray
    Invoke-WebRequest -Uri $colmapAsset.Url -OutFile $zipPath -UseBasicParsing
    try {
        Expand-FlattenedArchive -ArchivePath $zipPath -DestDir $ColmapDir
    } finally {
        Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
    }
    $existingColmap = @(
        (Join-Path $ColmapDir "bin\colmap.exe"),
        (Join-Path $ColmapDir "COLMAP.bat")
    ) | Where-Object { Test-Path $_ } | Select-Object -First 1
    if (-not $existingColmap) {
        throw "COLMAP extracted into $ColmapDir, but neither bin\colmap.exe nor COLMAP.bat was found."
    }
    Write-Host "[2/4] COLMAP installed -> $existingColmap" -ForegroundColor Green
}

# 3. Brush (Windows x86_64 MSVC WebGPU build)
$existingBrush = @(
    (Join-Path $BrushDir "brush_app.exe"),
    (Join-Path $BrushDir "brush.exe")
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $Force -and $existingBrush) {
    Write-Host "[3/4] Brush already installed ($existingBrush)." -ForegroundColor Green
} else {
    Write-Host "[3/4] Querying latest ArthurBrussee/brush Windows release..." -ForegroundColor Cyan
    $brushAsset = Get-GitHubReleaseAssetUrl -Repo "ArthurBrussee/brush" -NamePattern "x86_64-pc-windows-msvc\.(zip|tar\.xz)$|windows.*\.(zip|tar\.xz)$"
    $arcPath = Join-Path $env:TEMP $brushAsset.Name
    Write-Host "      Downloading $($brushAsset.Tag) ($($brushAsset.Name))..." -ForegroundColor Gray
    Invoke-WebRequest -Uri $brushAsset.Url -OutFile $arcPath -UseBasicParsing
    try {
        Expand-FlattenedArchive -ArchivePath $arcPath -DestDir $BrushDir
    } finally {
        Remove-Item -Force $arcPath -ErrorAction SilentlyContinue
    }
    $existingBrush = Get-ChildItem -Path $BrushDir -Recurse -Filter "brush*.exe" | Select-Object -First 1 -ExpandProperty FullName
    if (-not $existingBrush) {
        throw "Brush extracted into $BrushDir, but no brush*.exe executable was found."
    }
    Write-Host "[3/4] Brush installed -> $existingBrush" -ForegroundColor Green
}

# 4. Update .env cleanly
if (-not $SkipEnvUpdate) {
    if (-not (Test-Path $EnvFile)) {
        Copy-Item $EnvExample $EnvFile
    }
    $content = Get-Content -Path $EnvFile -Raw -Encoding UTF8
    function Set-EnvLine {
        param([string]$Text, [string]$Key, [string]$Value)
        if ($Text -match "(?m)^$Key\s*=") {
            return [Regex]::Replace($Text, "(?m)^$Key\s*=.*$", ("$Key=$Value").Replace('$', '$$'))
        }
        return ($Text.TrimEnd() + "`r`n$Key=$Value`r`n")
    }
    $content = Set-EnvLine -Text $content -Key "RECONSTRUCTION_ENGINE" -Value "brush"
    $content = Set-EnvLine -Text $content -Key "COLMAP_PATH" -Value $existingColmap
    $content = Set-EnvLine -Text $content -Key "BRUSH_PATH" -Value $existingBrush
    [System.IO.File]::WriteAllText($EnvFile, $content, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "[4/4] Updated .env with RECONSTRUCTION_ENGINE=brush and tool paths." -ForegroundColor Green
}

Write-Host ""
$env:PATH = @(
    [Environment]::GetEnvironmentVariable("Path", "Machine")
    [Environment]::GetEnvironmentVariable("Path", "User")
    $env:PATH
) -join ";"
& (Join-Path $ScriptDir "check_env.ps1")
exit $LASTEXITCODE
