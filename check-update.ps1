#Requires -Version 5.1
<#
.SYNOPSIS
    Reports whether the installed VoiceType matches the repository.

.DESCRIPTION
    Compares the installed manifest version and commit stamp against GitHub.
    Read-only: it downloads nothing and changes nothing on disk.

    Exit codes: 0 up to date, 1 update available, 2 nothing installed or no
    connection.

.PARAMETER Repo
    GitHub repository, "owner/name".

.PARAMETER Branch
    Branch or tag to compare against.

.PARAMETER Dest
    The installed folder. When omitted, the same discovery order as
    update.ps1 is used.

.EXAMPLE
    .\check-update.ps1
#>

[CmdletBinding()]
param(
    [string]$Repo   = 'bbexeltje1/VoiceType',
    [string]$Branch = 'arena/90359eef-voicetype',
    [string]$Dest
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Find-ExistingInstall {
    $candidates = @(
        (Join-Path $env:USERPROFILE 'VoiceType'),
        (Join-Path $env:USERPROFILE 'Downloads\VoiceType'),
        (Join-Path ([Environment]::GetFolderPath('Desktop')) 'VoiceType'),
        (Join-Path $env:LOCALAPPDATA 'VoiceType')
    )
    # Also accept the folder name a downloaded zip unpacks to
    # (VoiceType-arena-90359eef-voicetype, VoiceType-main, ...). Zips land in
    # Downloads by default, so look there and on the Desktop too. Finding the
    # folder means the update happens in place and Chrome needs no changes.
    $searchRoots = @(
        $env:USERPROFILE,
        (Join-Path $env:USERPROFILE 'Downloads'),
        ([Environment]::GetFolderPath('Desktop'))
    ) | Where-Object { $_ -and (Test-Path $_) }
    foreach ($searchRoot in $searchRoots) {
        $candidates += Get-ChildItem -Path $searchRoot -Directory -Filter 'VoiceType*' -ErrorAction SilentlyContinue |
            ForEach-Object { $_.FullName }
    }
    foreach ($candidate in $candidates) {
        $manifestPath = Join-Path $candidate 'manifest.json'
        if (-not (Test-Path $manifestPath)) { continue }
        try {
            if ((Get-Content $manifestPath -Raw | ConvertFrom-Json).name -eq 'VoiceType') { return $candidate }
        }
        catch {
            continue
        }
    }
    return $null
}

# Raw text, for raw.githubusercontent.com. -UseBasicParsing is required: since
# the December 2025 Windows update, Invoke-WebRequest without it raises an
# interactive prompt that would hang a script.
function Invoke-Web {
    param([string]$Uri, [hashtable]$Headers = @{})
    $previous = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
        return Invoke-WebRequest -Uri $Uri -UseBasicParsing -MaximumRedirection 5 -Headers $Headers
    }
    finally {
        $ProgressPreference = $previous
    }
}

# Parsed JSON, for api.github.com. Invoke-RestMethod deserialises the body;
# Invoke-WebRequest would hand back a string.
function Invoke-Json {
    param([string]$Uri, [hashtable]$Headers = @{})
    $previous = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
        return Invoke-RestMethod -Uri $Uri -MaximumRedirection 5 -Headers $Headers
    }
    finally {
        $ProgressPreference = $previous
    }
}

if (-not $PSBoundParameters.ContainsKey('Dest')) {
    $Dest = Find-ExistingInstall
    if (-not $Dest) {
        Write-Host ''
        Write-Host '  VoiceType is not installed in any of the usual folders.' -ForegroundColor Yellow
        Write-Host '  Run .\update.ps1 to install it.' -ForegroundColor DarkGray
        exit 2
    }
}

$manifestPath = Join-Path $Dest 'manifest.json'
if (-not (Test-Path $manifestPath)) {
    Write-Host ''
    Write-Host "  No manifest.json in $Dest" -ForegroundColor Yellow
    exit 2
}

$localManifest  = Get-Content $manifestPath -Raw | ConvertFrom-Json
$localVersion   = [string]$localManifest.version
$localCommit    = ''
$localInstalled = ''
$stampPath      = Join-Path $Dest '.version'
if (Test-Path $stampPath) {
    foreach ($line in Get-Content $stampPath) {
        if ($line -match '^commit=(.*)$')    { $localCommit    = $Matches[1].Trim() }
        if ($line -match '^installed=(.*)$') { $localInstalled = $Matches[1].Trim() }
    }
}

# raw.githubusercontent.com is the quickest route, but some school, work and
# ISP networks block it while leaving the GitHub API reachable. Fall back to the
# API and decode the base64 payload.
$remoteManifest = $null
try {
    $remoteManifest = (Invoke-Web "https://raw.githubusercontent.com/$Repo/$Branch/manifest.json").Content | ConvertFrom-Json
}
catch {
    try {
        $uri = "https://api.github.com/repos/$Repo/contents/manifest.json?ref=" + [uri]::EscapeDataString($Branch)
        $payload = Invoke-Json $uri @{ 'User-Agent' = 'VoiceType-update-check'; 'Accept' = 'application/vnd.github+json' }
        $decoded = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(($payload.content -replace '\s', '')))
        $remoteManifest = $decoded | ConvertFrom-Json
    }
    catch {
        Write-Host ''
        Write-Host "  Could not reach GitHub: $($_.Exception.Message)" -ForegroundColor Yellow
        Write-Host '  Nothing was changed.' -ForegroundColor DarkGray
        exit 2
    }
}

$remoteVersion = [string]$remoteManifest.version

$remoteCommit = ''
try {
    $uri = "https://api.github.com/repos/$Repo/commits/" + [uri]::EscapeDataString($Branch)
    $response = Invoke-Json $uri @{ 'User-Agent' = 'VoiceType-update-check' }
    $remoteCommit = [string]$response.sha
}
catch {
    $remoteCommit = ''    # rate limited or offline; the version check still stands
}

$localShort  = if ($localCommit.Length  -ge 7) { $localCommit.Substring(0, 7) }  else { $localCommit }
$remoteShort = if ($remoteCommit.Length -ge 7) { $remoteCommit.Substring(0, 7) } else { $remoteCommit }

Write-Host ''
Write-Host -NoNewline '  Installed   ' -ForegroundColor DarkGray
Write-Host "v$localVersion" -ForegroundColor White -NoNewline
if ($localShort) { Write-Host "  ($localShort, $localInstalled)" -ForegroundColor DarkGray } else { Write-Host '' }

Write-Host -NoNewline '  On GitHub   ' -ForegroundColor DarkGray
Write-Host "v$remoteVersion" -ForegroundColor White -NoNewline
if ($remoteShort) { Write-Host "  ($remoteShort, $Branch)" -ForegroundColor DarkGray } else { Write-Host "  ($Branch)" -ForegroundColor DarkGray }
Write-Host ''

if ($localVersion -ne $remoteVersion) {
    Write-Host "  Update available: v$localVersion -> v$remoteVersion" -ForegroundColor Cyan
    Write-Host '    Run .\update.ps1' -ForegroundColor White
    exit 1
}
if ($remoteCommit -and $localCommit -and $remoteCommit -ne $localCommit) {
    Write-Host '  Newer commits on the branch (version number unchanged).' -ForegroundColor Cyan
    Write-Host '    Run .\update.ps1' -ForegroundColor White
    exit 1
}
if (-not $localCommit) {
    Write-Host '  Same version number.' -ForegroundColor Green
    Write-Host '    No commit stamp in the installed folder, so edits that did not bump the' -ForegroundColor DarkGray
    Write-Host '    version cannot be detected. Run .\update.ps1 once to start tracking commits.' -ForegroundColor DarkGray
    exit 0
}
Write-Host '  [ok] Up to date.' -ForegroundColor Green
exit 0
