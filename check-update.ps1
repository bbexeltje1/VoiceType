#Requires -Version 5.1
<#
.SYNOPSIS
    Reports whether the folder in use matches the branch, without changing it.

.DESCRIPTION
    Read-only. Fetches from the remote and compares the local commit with the
    remote one, so it answers "is there anything to update?" without touching a
    single file.

    Uses git, exactly like update.ps1, because the install folder is a git
    checkout now and git already knows both sides.

    Exit codes: 0 up to date, 1 update available, 2 not installed / not a git
    checkout / no connection.

.PARAMETER Remote
    Repository URL.

.PARAMETER Branch
    Branch being tracked.

.PARAMETER Dest
    Folder holding manifest.json. Defaults to the folder this script sits in.

.EXAMPLE
    .\check-update.ps1
#>

[CmdletBinding()]
param(
    [string]$Remote = 'https://github.com/bbexeltje1/VoiceType.git',
    [string]$Branch = 'arena/90359eef-voicetype',
    [string]$Dest
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$env:GIT_TERMINAL_PROMPT = '0'
$env:GCM_INTERACTIVE = 'never'

function Get-GitValue {
    param([string[]]$GitArgs)
    $raw = & git @GitArgs 2>$null
    if ($LASTEXITCODE -ne 0) { return '' }
    return ((@($raw) | Out-String).Trim())
}

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Host ''
    Write-Host '  Git is not installed, so the update state cannot be checked.' -ForegroundColor Yellow
    Write-Host '    https://git-scm.com/download/win' -ForegroundColor DarkGray
    Write-Host ''
    exit 2
}

if (-not $PSBoundParameters.ContainsKey('Dest') -or -not $Dest) {
    if ($PSScriptRoot) { $Dest = $PSScriptRoot } else { $Dest = (Get-Location).Path }
}

$manifestPath = Join-Path $Dest 'manifest.json'
if (-not (Test-Path $manifestPath)) {
    Write-Host ''
    Write-Host "  No manifest.json in $Dest" -ForegroundColor Yellow
    Write-Host '  Point -Dest at the folder you loaded in chrome://extensions.' -ForegroundColor DarkGray
    Write-Host ''
    exit 2
}

$localVersion = [string]((Get-Content $manifestPath -Raw | ConvertFrom-Json).version)

Push-Location -LiteralPath $Dest
try {
    if (-not (Get-GitValue @('rev-parse', '--show-toplevel'))) {
        Write-Host ''
        Write-Host '  This folder is not a git checkout yet.' -ForegroundColor Yellow
        Write-Host '  Run .\update.ps1 once; it converts the folder in place.' -ForegroundColor White
        Write-Host ''
        exit 2
    }

    $localCommit = Get-GitValue @('rev-parse', 'HEAD')

    # Fetch only the branch: cheap, and it cannot touch the working tree.
    & git fetch --quiet --prune origin $Branch 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Host ''
        Write-Host "  Could not reach $Remote." -ForegroundColor Yellow
        Write-Host '  Nothing was changed.' -ForegroundColor DarkGray
        Write-Host ''
        exit 2
    }

    $remoteCommit = Get-GitValue @('rev-parse', "FETCH_HEAD")
    $remoteVersion = ''
    $show = & git show "FETCH_HEAD`:manifest.json" 2>$null
    if ($LASTEXITCODE -eq 0) {
        try { $remoteVersion = [string](($show | Out-String) | ConvertFrom-Json).version } catch { $remoteVersion = '' }
    }

    $localShort = if ($localCommit.Length -ge 7) { $localCommit.Substring(0, 7) } else { $localCommit }
    $remoteShort = if ($remoteCommit.Length -ge 7) { $remoteCommit.Substring(0, 7) } else { $remoteCommit }

    Write-Host ''
    Write-Host -NoNewline '  Installed   ' -ForegroundColor DarkGray
    Write-Host "v$localVersion" -ForegroundColor White -NoNewline
    Write-Host "  ($localShort, $Branch)" -ForegroundColor DarkGray

    Write-Host -NoNewline '  On GitHub   ' -ForegroundColor DarkGray
    Write-Host "v$remoteVersion" -ForegroundColor White -NoNewline
    Write-Host "  ($remoteShort)" -ForegroundColor DarkGray
    Write-Host ''

    if ($localCommit -ne $remoteCommit) {
        Write-Host '  Update available.' -ForegroundColor Cyan
        Write-Host '    Run .\update.ps1' -ForegroundColor White
        Write-Host ''
        exit 1
    }

    Write-Host '  [ok] Up to date.' -ForegroundColor Green
    Write-Host ''
    exit 0
}
finally {
    Pop-Location
}
