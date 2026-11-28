#Requires -Version 5.1
<#
.SYNOPSIS
    Installs or updates the VoiceType Chrome extension from GitHub.

.DESCRIPTION
    Downloads the extension straight from the repository, replaces the installed
    copy in place, and verifies the manifest before telling you how to reload.

    Two things this script is careful about:

    1. The install folder path stays stable across updates. Chrome identifies an
       unpacked extension by the folder it was loaded from, NOT by its name. If
       an update unpacked to "VoiceType-main" or "VoiceType-arena-1a2b3c" while
       Chrome had "VoiceType", Chrome would treat it as a brand new extension
       and you would lose the toolbar pin and the microphone permissions you
       granted per site. So the script reuses the existing folder it finds.

    2. It never deletes anything it did not install. It copies the files the
       archive contains, then removes only files that earlier versions of
       VoiceType shipped and this one no longer does.

    Re-run the same script to update. That is the whole update mechanism.

.PARAMETER Repo
    GitHub repository, "owner/name".

.PARAMETER Branch
    Branch or tag to install from. Use a tag (e.g. v1.1.0) to pin a release.

.PARAMETER Dest
    Install folder. When omitted, an existing VoiceType install is reused, or
    "$env:USERPROFILE\VoiceType" is used for a first install.

.PARAMETER NoOpen
    Do not open the install folder in Explorer.

.EXAMPLE
    .\update.ps1
    Install or update in place.

.EXAMPLE
    .\update.ps1 -Branch v1.1.0
    Install a specific released version.

.NOTES
    Chrome does not support self-updating unpacked extensions, and an extension
    cannot poll GitHub from your pages without permission to fetch arbitrary
    URLs on every site you visit. This script is therefore the update path.
    Auto-update only exists for store-published extensions.
#>

[CmdletBinding()]
param(
    [string]$Repo   = 'bbexeltje1/VoiceType',
    [string]$Branch = 'arena/90359eef-voicetype',
    [string]$Dest,
    [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Write-Step { param([string]$Text) Write-Host "  $Text" -ForegroundColor DarkGray }
function Write-Ok   { param([string]$Text) Write-Host "  $Text" -ForegroundColor Green }
function Write-Warn { param([string]$Text) Write-Host "  $Text" -ForegroundColor Yellow }

<#
    Chrome keys an unpacked extension to its folder path, so an update must land
    on the folder Chrome already knows. Look for an existing VoiceType install
    in the usual places before defaulting to a fresh one.
#>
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
            $candidateManifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
            if ($candidateManifest.name -eq 'VoiceType') { return $candidate }
        }
        catch {
            continue    # not our manifest; keep looking
        }
    }
    return $null
}

<# Best-effort commit SHA, used only to stamp the installed copy. #>
function Get-CommitSha {
    param([string]$Repository, [string]$Ref)
    try {
        $headers = @{ 'User-Agent' = 'VoiceType-updater' }
        $uri = "https://api.github.com/repos/$Repository/commits/$Ref"
        $commit = Invoke-RestMethod -Uri $uri -Headers $headers -MaximumRedirection 5
        return [string]$commit.sha
    }
    catch {
        return ''    # offline, rate limited, or not a commit - not fatal
    }
}

$work = Join-Path ([System.IO.Path]::GetTempPath()) ("voicetype-" + [guid]::NewGuid().ToString('N'))
$zip  = Join-Path $work 'VoiceType.zip'
$tree = Join-Path $work 'tree'

Write-Host ''
Write-Host -NoNewline '  VoiceType' -ForegroundColor White
Write-Host "  -  $Repo@$Branch" -ForegroundColor DarkGray

if (-not $PSBoundParameters.ContainsKey('Dest')) {
    $existing = Find-ExistingInstall
    if ($existing) {
        $Dest = $existing
        Write-Host -NoNewline '  Updating ' -ForegroundColor DarkGray
        Write-Host "existing install at $Dest" -ForegroundColor White
    }
    else {
        $Dest = Join-Path $env:USERPROFILE 'VoiceType'
    }
}
Write-Host ''

try {
    New-Item -ItemType Directory -Path $work -Force | Out-Null

    # ------------------------------------------------------------------ fetch
    # codeload serves a zip for any branch, tag or commit, with no API token.
    $fetched = $false
    foreach ($refKind in @('heads', 'tags')) {
        $url = "https://codeload.github.com/$Repo/zip/refs/$refKind/$Branch"
        Write-Step "GET $url"
        $previousProgress = $ProgressPreference
        $ProgressPreference = 'SilentlyContinue'   # progress reporting makes this many times slower
        try {
            Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing -MaximumRedirection 5
            $fetched = $true
            break
        }
        catch {
            if ($refKind -eq 'tags') {
                throw "Could not download '$Repo@$Branch'. Check the name and that the repository is public. ($($_.Exception.Message))"
            }
        }
        finally {
            $ProgressPreference = $previousProgress
        }
    }
    if (-not $fetched) { throw 'Download failed.' }

    if (-not (Test-Path $zip) -or (Get-Item $zip).Length -lt 1024) {
        throw 'The download was empty. Your installation was not touched.'
    }
    Write-Step ("Downloaded {0:N0} KB" -f ((Get-Item $zip).Length / 1KB))

    # ---------------------------------------------------------------- extract
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [System.IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($entry in $archive.Entries) {
            if (-not $entry.Name) { continue }                       # directory entry
            # GitHub wraps everything in "VoiceType-<branch>/"; drop that segment.
            $relative = ($entry.FullName -replace '^[^/]+/', '') -replace '/', '\'
            if (-not $relative) { continue }
            $outPath = Join-Path $tree $relative
            $outDir  = Split-Path $outPath -Parent
            if (-not (Test-Path $outDir)) { New-Item -ItemType Directory -Path $outDir -Force | Out-Null }
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $outPath, $true)
        }
    }
    finally {
        $archive.Dispose()
    }

    # --------------------------------------------------------------- validate
    $manifestPath = Join-Path $tree 'manifest.json'
    if (-not (Test-Path $manifestPath)) {
        throw 'The archive has no manifest.json at its root. Your installation was not touched.'
    }
    $manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
    foreach ($required in @('manifest_version', 'name', 'version', 'content_scripts')) {
        if (-not ($manifest.PSObject.Properties.Name -contains $required)) {
            throw "manifest.json has no '$required'. Your installation was not touched."
        }
    }
    Write-Ok ("Verified {0} v{1} (Manifest V{2})" -f $manifest.name, $manifest.version, $manifest.manifest_version)

    # --------------------------------------------------------------- install
    if (-not (Test-Path $Dest)) { New-Item -ItemType Directory -Path $Dest -Force | Out-Null }

    # Files this extension has shipped in earlier versions and no longer does.
    # Removing them stops a stale script from being loaded after an update.
    $retiredFiles = @('background.js')

    $shipped = @()
    foreach ($file in Get-ChildItem -Path $tree -File -Recurse) {
        $relative = $file.FullName.Substring($tree.Length).TrimStart('\', '/')
        $shipped += $relative

        $target = Join-Path $Dest $relative
        $targetDir = Split-Path $target -Parent
        if (-not (Test-Path $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }

        # Report what is new, so a first install reads differently from an update.
        $isNew = -not (Test-Path $target)
        Copy-Item -LiteralPath $file.FullName -Destination $target -Force
        if ($isNew) { Write-Step "  + $relative" }
    }

    foreach ($retired in $retiredFiles) {
        $stalePath = Join-Path $Dest $retired
        if ((Test-Path $stalePath) -and ($shipped -notcontains $retired)) {
            Remove-Item -LiteralPath $stalePath -Force
            Write-Step "  - $retired (no longer part of VoiceType)"
        }
    }

    # Stamp the commit so check-update.ps1 can spot code changes that did not
    # bump the manifest version.
    $sha = Get-CommitSha -Repository $Repo -Ref $Branch
    $stamp = @(
        "version=$($manifest.version)",
        "branch=$Branch",
        "commit=$sha",
        "installed=$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))"
    ) -join [Environment]::NewLine
    Set-Content -LiteralPath (Join-Path $Dest '.version') -Value $stamp -Encoding ASCII

    Write-Ok "Installed $($shipped.Count) files"
}
catch {
    Write-Host ''
    Write-Host "  [x] $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
finally {
    if (Test-Path $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}

# -------------------------------------------------------------------- reload
$chromeRunning = [bool](Get-Process chrome -ErrorAction SilentlyContinue)
Write-Host ''
if ($chromeRunning) {
    Write-Warn 'Chrome is running. Apply the update:'
    Write-Host '     1. chrome://extensions' -ForegroundColor White
    Write-Host '     2. click (reload) on VoiceType' -ForegroundColor White
    Write-Host '     3. refresh the tab you dictate into (Ctrl+R)' -ForegroundColor White
    Write-Host '    Extension code is read from disk, so Chrome cannot use the new files until then.' -ForegroundColor DarkGray
}
else {
    Write-Ok 'Chrome is not running - the update applies the next time you start it.'
}

if (-not $NoOpen) { Start-Process explorer.exe $Dest }

Write-Host ''
Write-Host -NoNewline '  Installed at ' -ForegroundColor DarkGray
Write-Host $Dest -ForegroundColor White
Write-Host ''
