# Install KeepSpace shortcuts. The tray uses -StartupOnly to leave other links alone.
[CmdletBinding()]
param(
    [switch]$AutoStart,
    [switch]$BrowserMode,
    [switch]$Remove,
    [switch]$StartupOnly,
    [string]$DesktopDir = [Environment]::GetFolderPath('DesktopDirectory'),
    [string]$StartMenuDir = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
    [string]$StartupDir = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup')
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Launcher = Join-Path $PSScriptRoot 'launch_keepspace.pyw'
$Icon = Join-Path $RepoRoot 'assets\keepspace.ico'
$NativeExe = Join-Path $RepoRoot 'apps\desktop\src-tauri\target\release\KeepSpace.exe'
$UseNative = -not $BrowserMode -and (Test-Path -LiteralPath $NativeExe -PathType Leaf)

if (-not $Remove) {
    $Target = if ($UseNative) { $NativeExe } else { Join-Path $RepoRoot 'apps\worker\.venv\Scripts\pythonw.exe' }
    if (-not $UseNative -and -not (Test-Path -LiteralPath $Target -PathType Leaf)) {
        $Python = Get-Command pythonw.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        $Target = if ($Python) { $Python.Source } else { Join-Path $RepoRoot 'start.bat' }
    }
    if (Test-Path -LiteralPath (Join-Path $RepoRoot 'apps\worker\run.py') -PathType Leaf) {
        $SettingsDir = Join-Path $env:APPDATA 'KeepSpace'
        [System.IO.Directory]::CreateDirectory($SettingsDir) | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $SettingsDir 'workspace.txt'), $RepoRoot, [Text.UTF8Encoding]::new($false))
    }
    $Shell = New-Object -ComObject WScript.Shell
}

function Set-KeepSpaceShortcut {
    param([string]$Directory, [switch]$Background)
    $Path = Join-Path $Directory 'KeepSpace.lnk'
    if ($Remove) {
        if (Test-Path -LiteralPath $Path -PathType Leaf) {
            Remove-Item -LiteralPath $Path
            Write-Host "已移除 $Path"
        }
        return
    }

    [System.IO.Directory]::CreateDirectory($Directory) | Out-Null
    $Link = $Shell.CreateShortcut($Path)
    $Link.TargetPath = $Target
    if ($UseNative) {
        $Link.Arguments = if ($Background) { '--background' } else { '' }
    } elseif ($Target -like '*.bat') {
        $Link.Arguments = if ($Background) { '-NoBrowser' } else { '' }
    } else {
        $Arguments = '"' + $Launcher + '"'
        if ($BrowserMode) { $Arguments += ' --browser' }
        if ($Background) { $Arguments += ' --background' }
        $Link.Arguments = $Arguments
    }
    $Link.WorkingDirectory = $RepoRoot
    $Link.Description = 'KeepSpace - 本地优先 3D 空间记忆相册'
    if (Test-Path -LiteralPath $Icon -PathType Leaf) {
        $Link.IconLocation = "$Icon,0"
    }
    $Link.Save()
    Write-Host "已创建 $Path"
}

if (-not $StartupOnly) {
    Set-KeepSpaceShortcut -Directory $DesktopDir
    Set-KeepSpaceShortcut -Directory $StartMenuDir
}
if ($AutoStart -or $Remove) {
    Set-KeepSpaceShortcut -Directory $StartupDir -Background
}
exit 0
