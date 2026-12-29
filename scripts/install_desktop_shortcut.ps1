# Install KeepSpace shortcuts. The tray uses -StartupOnly to leave other links alone.
[CmdletBinding()]
param(
    [switch]$AutoStart,
    [switch]$BrowserMode,
    [switch]$Remove,
    [switch]$StartupOnly,
    [string]$DesktopDir = [Environment]::GetFolderPath('DesktopDirectory'),
    [string]$StartMenuDir = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
    [string]$StartupDir = (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup'),
    [string]$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Launcher = Join-Path $PSScriptRoot 'launch_keepspace.pyw'
$Icon = Join-Path $RepoRoot 'assets\keepspace.ico'
$NativeExe = Join-Path $RepoRoot 'apps\desktop\src-tauri\target\release\KeepSpace.exe'
$UseNative = -not $BrowserMode -and (Test-Path -LiteralPath $NativeExe -PathType Leaf)

$ExportOnly = $PSBoundParameters.ContainsKey('StartupDir') -and
    -not $PSBoundParameters.ContainsKey('RunKey') -and
    [IO.Path]::GetFullPath($StartupDir).TrimEnd('\') -ne [Environment]::GetFolderPath('Startup').TrimEnd('\')

if (-not $Remove) {
    $Target = if ($UseNative) { $NativeExe } else { Join-Path $RepoRoot 'apps\worker\.venv\Scripts\pythonw.exe' }
    if (-not $UseNative -and -not (Test-Path -LiteralPath $Target -PathType Leaf)) {
        $Python = Get-Command pythonw.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        $Target = if ($Python) { $Python.Source } else { Join-Path $RepoRoot 'start.bat' }
    }
    if (-not $ExportOnly -and (Test-Path -LiteralPath (Join-Path $RepoRoot 'apps\worker\run.py') -PathType Leaf)) {
        $SettingsDir = Join-Path $env:APPDATA 'KeepSpace'
        [System.IO.Directory]::CreateDirectory($SettingsDir) | Out-Null
        [System.IO.File]::WriteAllText((Join-Path $SettingsDir 'workspace.txt'), $RepoRoot, [Text.UTF8Encoding]::new($false))
    }
    $Shell = New-Object -ComObject Shell.Application
}

function Get-KeepSpaceArguments {
    param([switch]$Background)
    if ($UseNative) {
        if ($Background) { return '--background' }
        return ''
    }
    if ($Target -like '*.bat') {
        if ($Background) { return '-NoBrowser' }
        return ''
    }
    $Arguments = '"' + $Launcher + '"'
    if ($BrowserMode) { $Arguments += ' --browser' }
    if ($Background) { $Arguments += ' --background' }
    return $Arguments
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

    $Folder = [System.IO.Directory]::CreateDirectory($Directory).FullName
    # WScript.Shell converts paths through the system ANSI code page. Create
    # an empty Shell Link via IPersistFile, then use the Unicode Shell API.
    # Keep the template out of the Startup folder and its potentially long path.
    $TempDir = [IO.Path]::GetTempPath()
    $TempName = '.keepspace-' + [Guid]::NewGuid().ToString('N') + '.lnk'
    $TempPath = Join-Path $TempDir $TempName
    try {
        $ShellLink = [Type]::GetTypeFromCLSID([Guid]'00021401-0000-0000-C000-000000000046')
        $Blank = [Activator]::CreateInstance($ShellLink)
        $Save = [Runtime.InteropServices.ComTypes.IPersistFile].GetMethod('Save')
        $null = $Save.Invoke($Blank, @([string]$TempPath, $true))
        $Link = $Shell.NameSpace($TempDir).ParseName($TempName).GetLink
        $Link.Path = $Target
        $Link.Arguments = Get-KeepSpaceArguments -Background:$Background
        $Link.WorkingDirectory = $RepoRoot
        $Link.Description = 'KeepSpace - 本地优先 3D 空间记忆相册'
        if (Test-Path -LiteralPath $Icon -PathType Leaf) {
            $Link.SetIconLocation($Icon, 0)
        }
        $Link.Save((Join-Path $Folder 'KeepSpace.lnk'))
    } finally {
        if (Test-Path -LiteralPath $TempPath -PathType Leaf) {
            Remove-Item -LiteralPath $TempPath -Force
        }
    }
    Write-Host "已创建 $Path"
}

if (-not $StartupOnly) {
    Set-KeepSpaceShortcut -Directory $DesktopDir
    Set-KeepSpaceShortcut -Directory $StartMenuDir
}
if ($AutoStart -or $Remove) {
    if ($ExportOnly) {
        # A redirected shortcut export must never change the active user's Run key.
        Set-KeepSpaceShortcut -Directory $StartupDir -Background
        exit 0
    }
    if ($Remove) {
        if (Get-ItemProperty -LiteralPath $RunKey -Name KeepSpace -ErrorAction SilentlyContinue) {
            Remove-ItemProperty -LiteralPath $RunKey -Name KeepSpace
        }
    } else {
        $CommandLine = '"{0}" {1}' -f $Target, (Get-KeepSpaceArguments -Background)
        if (-not (Test-Path -LiteralPath $RunKey)) {
            New-Item -Path $RunKey -Force | Out-Null
        }
        New-ItemProperty -LiteralPath $RunKey -Name KeepSpace -PropertyType String -Value $CommandLine -Force | Out-Null
    }
    $Legacy = Join-Path $StartupDir 'KeepSpace.lnk'
    if (Test-Path -LiteralPath $Legacy -PathType Leaf) {
        Remove-Item -LiteralPath $Legacy
    }
}
exit 0
