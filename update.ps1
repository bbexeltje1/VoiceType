#Requires -Version 5.1
<#
.SYNOPSIS
    Updates the VoiceType Chrome extension in place with git pull.

.DESCRIPTION
    Runs git in the folder Chrome already has loaded, so the extension updates
    without being removed, re-added or re-pinned. Chrome keys an unpacked
    extension to its folder path, so as long as the path stays the same the
    toolbar pin and the per-site microphone permissions survive every update.

    A folder that came from a zip download is not a git checkout yet. The first
    run converts it in place: git init, attach the remote, fetch, then check the
    branch out over the downloaded files. Every run after that is a plain
    git pull.

.PARAMETER Remote
    Repository URL.

.PARAMETER Branch
    Branch to track.

.PARAMETER Dest
    Folder that holds manifest.json. Defaults to the folder this script sits in,
    which is the folder you downloaded and loaded into Chrome.

.PARAMETER Reset
    Throw away local edits and hard-reset to the branch. Without it, an update
    that would overwrite local changes stops and says so instead of guessing.

.EXAMPLE
    .\update.ps1

.EXAMPLE
    .\update.ps1 -Reset
    Force the folder back to exactly what the branch contains.

.NOTES
    Requires Git for Windows: https://git-scm.com/download/win
    Chrome cannot self-update an unpacked extension, and the extension itself
    cannot watch GitHub without permission to fetch arbitrary URLs on every site
    you visit. This script is the update path.
#>

[CmdletBinding()]
param(
    [string]$Remote = 'https://github.com/bbexeltje1/VoiceType.git',
    [string]$Branch = 'arena/90359eef-voicetype',
    [string]$Dest,
    [switch]$Reset
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

# Never let git stop for credentials or an editor: a script that waits on a
# prompt looks exactly like a script that hung.
$env:GIT_TERMINAL_PROMPT = '0'
$env:GCM_INTERACTIVE = 'never'
$env:GIT_MERGE_AUTOEDIT = 'no'

function Write-Step { param([string]$Text) Write-Host "  $Text" -ForegroundColor DarkGray }
function Write-Ok   { param([string]$Text) Write-Host "  $Text" -ForegroundColor Green }
function Write-Warn { param([string]$Text) Write-Host "  $Text" -ForegroundColor Yellow }

<#
    Runs one git command and captures its output without letting a non-zero exit
    code abort the script, so each step can decide what a failure means.
#>
function Invoke-Git {
    param([string[]]$GitArgs, [switch]$Quiet)
    $raw = & git @GitArgs 2>&1
    $code = $LASTEXITCODE
    $text = (@($raw) | Out-String).Trim()
    if (-not $Quiet -and $text) {
        foreach ($line in ($text -split '\r?\n')) {
            Write-Host "    $line" -ForegroundColor DarkGray
        }
    }
    return [pscustomobject]@{ Code = $code; Text = $text }
}

function Get-GitValue {
    param([string[]]$GitArgs)
    $raw = & git @GitArgs 2>$null
    if ($LASTEXITCODE -ne 0) { return '' }
    return ((@($raw) | Out-String).Trim())
}

Write-Host ''
Write-Host -NoNewline '  VoiceType' -ForegroundColor White
Write-Host "  -  $Branch" -ForegroundColor DarkGray
Write-Host ''

# ------------------------------------------------------------------- git check
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    Write-Host '  Git is not installed, and this updater uses git pull.' -ForegroundColor Yellow
    Write-Host ''
    Write-Host '  Install Git for Windows, then run this file again:' -ForegroundColor White
    Write-Host '    https://git-scm.com/download/win' -ForegroundColor DarkGray
    Write-Host ''
    Write-Host '  Git for Windows includes Git Bash and is a normal Windows installer.' -ForegroundColor DarkGray
    Write-Host ''
    exit 1
}

# --------------------------------------------------------------- folder check
if (-not $PSBoundParameters.ContainsKey('Dest') -or -not $Dest) {
    if ($PSScriptRoot) { $Dest = $PSScriptRoot } else { $Dest = (Get-Location).Path }
}

# Make the path absolute: it is printed in a warning the user has to act on, and
# a relative path printed over a UNC path is not something anyone can retype.
try {
    $Dest = (Resolve-Path -LiteralPath $Dest -ErrorAction Stop).Path
}
catch {
    Write-Host "  Cannot open $Dest" -ForegroundColor Yellow
    Write-Host ''
    exit 1
}

if (-not (Test-Path (Join-Path $Dest 'manifest.json'))) {
    Write-Host "  No manifest.json in $Dest" -ForegroundColor Yellow
    Write-Host '  Point -Dest at the folder you loaded in chrome://extensions.' -ForegroundColor DarkGray
    Write-Host ''
    exit 1
}

Write-Step "Folder: $Dest"

Push-Location -LiteralPath $Dest
try {
    # ------------------------------------------------------- is this a checkout
    # rev-parse succeeds inside ANY repository, including a subfolder of one, so
    # compare the repository root with the install folder before trusting it.
    $toplevel = Get-GitValue @('rev-parse', '--show-toplevel')
    $isRepo = $false
    if ($toplevel) {
        # git prints forward slashes even on Windows, and Windows paths are case
        # insensitive, so compare normalised forms or this check lies.
        $normal = {
            param([string]$Path)
            if (-not $Path) { return '' }
            return ($Path -replace '\\', '/').Trim().TrimEnd('/').ToLowerInvariant()
        }
        $isRepo = ((& $normal $toplevel) -eq (& $normal $Dest))
        if (-not $isRepo) {
            Write-Warn "This folder sits inside another git repository ($toplevel)."
            Write-Host '  Move VoiceType out of it, or pass -Dest explicitly.' -ForegroundColor DarkGray
            Write-Host ''
            exit 1
        }
    }

    if (-not $isRepo) {
        # ---------------------------------------------------------- first run
        # A zip download has files but no history. Create the repository, attach
        # the remote, then FORCE the checkout: plain checkout refuses to
        # overwrite the untracked files we are replacing.
        Write-Step 'First run: converting this folder into a git checkout.'
        Write-Host '    The extension files are replaced by the branch content.' -ForegroundColor DarkGray

        $init = Invoke-Git @('init', '--quiet')
        if ($init.Code -ne 0) { throw "git init failed. $($init.Text)" }

        $hasOrigin = (Invoke-Git @('remote', 'get-url', 'origin') -Quiet).Code -eq 0
        if ($hasOrigin) {
            $set = Invoke-Git @('remote', 'set-url', 'origin', $Remote)
            if ($set.Code -ne 0) { throw "Could not point origin at $Remote. $($set.Text)" }
        }
        else {
            $add = Invoke-Git @('remote', 'add', 'origin', $Remote)
            if ($add.Code -ne 0) { throw "Could not add the remote. $($add.Text)" }
        }

        # Keep Windows from rewriting line endings on every checkout, which would
        # make the working tree look dirty even when nothing changed.
        Invoke-Git @('config', 'core.autocrlf', 'false') | Out-Null

        $fetch = Invoke-Git @('fetch', '--prune', 'origin')
        if ($fetch.Code -ne 0) { throw "Could not reach $Remote. $($fetch.Text)" }

        # FETCH_HEAD covers both branches and tags, so this cannot miss.
        $checkout = Invoke-Git @('checkout', '--force', '-B', $Branch, 'FETCH_HEAD')
        if ($checkout.Code -ne 0) { throw "Could not check out $Branch. $($checkout.Text)" }

        # Point the local branch at the remote one so plain `git pull` works.
        Invoke-Git @('branch', '--set-upstream-to', "origin/$Branch", $Branch) -Quiet | Out-Null

        $short = Get-GitValue @('rev-parse', '--short', 'HEAD')
        Write-Ok "Checked out $Branch at $short"
    }
    else {
        # --------------------------------------------------------- normal run
        if (-not (Get-GitValue @('remote', 'get-url', 'origin'))) {
            $add = Invoke-Git @('remote', 'add', 'origin', $Remote)
            if ($add.Code -ne 0) { throw "Could not add the remote. $($add.Text)" }
        }

        $current = Get-GitValue @('rev-parse', '--abbrev-ref', 'HEAD')
        if ($current -ne $Branch) {
            Write-Step "Switching from '$current' to '$Branch'."
            $fetch = Invoke-Git @('fetch', '--prune', 'origin')
            if ($fetch.Code -ne 0) { throw "Could not reach $Remote. $($fetch.Text)" }
            $checkout = Invoke-Git @('checkout', '--force', '-B', $Branch, "origin/$Branch")
            if ($checkout.Code -ne 0) { throw "Could not check out $Branch. $($checkout.Text)" }
        }

        # `git pull` needs an upstream. A converted folder has one, but a folder
        # someone cloned by hand may not, and then pull fails for no good reason.
        $upstream = Get-GitValue @('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')
        if ($upstream -ne "origin/$Branch") {
            Invoke-Git @('fetch', '--prune', 'origin') -Quiet | Out-Null
            Invoke-Git @('branch', '--set-upstream-to', "origin/$Branch", $Branch) -Quiet | Out-Null
        }
    }

    $before = Get-GitValue @('rev-parse', 'HEAD')

    # ------------------------------------------------------------ the update
    if ($Reset) {
        Write-Step 'Resetting to the branch (local edits discarded).'
        $reset = Invoke-Git @('fetch', '--prune', 'origin')
        if ($reset.Code -ne 0) { throw "Could not reach $Remote. $($reset.Text)" }
        $hard = Invoke-Git @('reset', '--hard', "origin/$Branch")
        if ($hard.Code -ne 0) { throw "git reset failed. $($hard.Text)" }
    }
    else {
        Write-Step 'git pull'
        $pull = Invoke-Git @('pull', '--ff-only')
        if ($pull.Code -ne 0) {
            $dirty = Get-GitValue @('status', '--porcelain')
            if ($dirty) {
                throw ("Local changes are blocking the update. Either commit them or run " +
                       ".\update.ps1 -Reset to discard them.`n$($pull.Text)")
            }
            throw "git pull failed. $($pull.Text)"
        }
    }

    $after = Get-GitValue @('rev-parse', 'HEAD')
    $shortAfter = Get-GitValue @('rev-parse', '--short', 'HEAD')

    Write-Host ''
    if ($before -and $before -eq $after) {
        Write-Ok "Already up to date at $shortAfter."
    }
    else {
        $beforeShort = if ($before.Length -ge 7) { $before.Substring(0, 7) } else { '(new)' }
        Write-Ok "Updated $beforeShort -> $shortAfter."
    }
}
catch {
    Write-Host ''
    Write-Host "  [x] $($_.Exception.Message)" -ForegroundColor Red
    Write-Host '  Nothing was removed from your install.' -ForegroundColor DarkGray
    Write-Host ''
    exit 1
}
finally {
    Pop-Location
}

# -------------------------------------------------------------------- reload
$chromeRunning = [bool](Get-Process chrome -ErrorAction SilentlyContinue)
Write-Host ''
if ($chromeRunning) {
    Write-Warn 'Chrome is running. Apply the update:'
    Write-Host '     1. chrome://extensions' -ForegroundColor White
    Write-Host '     2. click the reload arrow on VoiceType' -ForegroundColor White
    Write-Host '     3. refresh the tab you dictate into (Ctrl+R)' -ForegroundColor White
    Write-Host '    Chrome reads extension files from disk, so the new code is not' -ForegroundColor DarkGray
    Write-Host '    live until you reload the extension itself.' -ForegroundColor DarkGray
}
else {
    Write-Ok 'Chrome is not running, so the update applies the next time it starts.'
}

Write-Host ''
Write-Host -NoNewline '  Installed at ' -ForegroundColor DarkGray
Write-Host $Dest -ForegroundColor White
Write-Host ''

# Downloads is where zips land, and it is also the folder people empty when they
# run low on space. Deleting this folder breaks the extension. Say so plainly,
# but do not block the update: where the folder lives is the user's choice.
if ($Dest -match '\\Downloads\\') {
    Write-Warn '  Heads up: this folder is inside Downloads.'
    Write-Host '    Windows cleanup tools and "clear Downloads" will delete it, and the' -ForegroundColor DarkGray
    Write-Host '    extension stops working when that happens.' -ForegroundColor DarkGray
    Write-Host '    To move it safely, run this once from a terminal (not PowerShell):' -ForegroundColor DarkGray
    Write-Host '' -ForegroundColor DarkGray
    Write-Host "      robocopy `"$Dest`" `"$env:USERPROFILE\VoiceType`" /E /MOVE" -ForegroundColor White
    Write-Host '' -ForegroundColor DarkGray
    Write-Host '    Then in chrome://extensions: Remove VoiceType, and Load unpacked' -ForegroundColor DarkGray
    Write-Host "    from $env:USERPROFILE\VoiceType. Do this once and it is permanent." -ForegroundColor DarkGray
    Write-Host ''
}
exit 0
