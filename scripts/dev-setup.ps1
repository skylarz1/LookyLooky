<#
.SYNOPSIS
  Get LookyLooky onto this Windows PC (or bring it up to date), run it in
  Docker Desktop, and optionally run the browser tests against a throwaway
  copy.

.DESCRIPTION
  Safe to run again at any time. Steps:
    1. Checks git and Docker (starts Docker Desktop if it isn't running).
    2. Clones the repository, or fetches it, and checks out the newest work:
       an unmerged branch named by -Branch, or by default "auto" (main, unless
       the per-pane-speakers branch is still unmerged, in which case that).
    3. Copies your real camera files (cameras.xml, camera-layouts.xml) into
       config\ from -ConfigFrom, if they aren't there already.
    4. Writes docker-compose.override.yml (git-ignored) with this PC's LAN IP
       and time zone, if it doesn't exist yet.
    5. Adds the Windows Firewall rule for ports 8080/8443 (when run as admin).
    6. Builds and starts the real instance (docker compose up -d --build) and
       waits until it answers. If a LookyLooky started from another folder is
       already running, it stops and explains instead (-ReplaceExisting to go
       ahead anyway).
    7. Unless -SkipTests: starts a separate throwaway instance
       (docker-compose.dev.yml, ports 18080/18443, test pattern only), runs
       test\e2e.js and test\features.js against it in Playwright Chromium,
       then removes it. The tests add cameras and layouts, which is why they
       never run against the real instance.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\dev-setup.ps1 -ConfigFrom "C:\Users\me\Downloads\lookylooky\config"

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\dev-setup.ps1 -SkipTests
#>
[CmdletBinding()]
param(
    [string]$RepoDir = "",
    [string]$RepoUrl = "https://github.com/skylarz1/LookyLooky.git",
    [string]$Branch = "auto",
    [string]$ConfigFrom = "",
    [string]$LanIp = "",
    [string]$TimeZone = "",
    [switch]$SkipTests,
    [switch]$SkipProduction,
    [switch]$ReplaceExisting,
    [switch]$KeepDevInstance
)

$ErrorActionPreference = "Stop"
# Windows PowerShell 5.1 leaves $PSScriptRoot empty inside param() defaults,
# so the default repo folder (the script's parent) is worked out here.
if (-not $RepoDir) {
    $RepoDir = Split-Path -Parent $PSScriptRoot
    # When run from a downloaded copy outside the repo, default to C:\LookyLooky.
    if (-not (Test-Path (Join-Path $RepoDir "docker-compose.yml")) -and -not (Test-Path (Join-Path $RepoDir ".git"))) {
        $RepoDir = "C:\LookyLooky"
    }
}

function Step($text) { Write-Host ""; Write-Host "==> $text" -ForegroundColor Cyan }
function Info($text) { Write-Host "    $text" }
function Warn($text) { Write-Host "    ! $text" -ForegroundColor Yellow }
function Ok($text)   { Write-Host "    OK $text" -ForegroundColor Green }

# Run a native command; throw if it fails. Its output is shown as it runs.
function Exec {
    param([Parameter(Mandatory)][string]$File, [string[]]$Arguments = @())
    & $File @Arguments
    if ($LASTEXITCODE -ne 0) { throw "'$File $($Arguments -join ' ')' failed (exit $LASTEXITCODE)" }
}

# Run a native command and return its output (stderr discarded); $null on failure.
# Windows PowerShell 5.1 turns redirected stderr into terminating errors while
# $ErrorActionPreference is Stop, so relax it for the duration.
function Capture {
    param([Parameter(Mandatory)][string]$File, [string[]]$Arguments = @())
    $saved = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $out = & $File @Arguments 2>$null
        if ($LASTEXITCODE -ne 0) { return $null }
        return $out
    } catch { return $null } finally { $ErrorActionPreference = $saved }
}

# Exit code of a native command, nothing else.
function ExitCode {
    param([Parameter(Mandatory)][string]$File, [string[]]$Arguments = @())
    $saved = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { & $File @Arguments 2>$null | Out-Null; return $LASTEXITCODE }
    catch { return 1 } finally { $ErrorActionPreference = $saved }
}

function Wait-Http($url, $seconds) {
    $deadline = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
            if ($r.StatusCode -eq 200) { return $true }
        } catch { }
        Start-Sleep -Seconds 2
    }
    return $false
}

# ---------------------------------------------------------------------------
Step "Checking tools"
foreach ($tool in @("git", "docker")) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "$tool is not installed (or not on PATH). Install it, open a new terminal, and run this again."
    }
}
Ok "git and docker found"

if (-not (Capture "docker" @("info"))) {
    Warn "Docker Desktop isn't running - starting it"
    $dd = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"
    if (Test-Path $dd) { Start-Process $dd } else { throw "Start Docker Desktop, wait for 'Engine running', then run this again." }
    $deadline = (Get-Date).AddSeconds(180)
    while (-not (Capture "docker" @("info"))) {
        if ((Get-Date) -gt $deadline) { throw "Docker Desktop did not start within 3 minutes." }
        Start-Sleep -Seconds 5
    }
}
Ok "Docker engine is running"

# ---------------------------------------------------------------------------
Step "Getting the newest code into $RepoDir"
if (-not (Test-Path (Join-Path $RepoDir ".git"))) {
    if ((Test-Path $RepoDir) -and (Get-ChildItem -Force $RepoDir | Select-Object -First 1)) {
        throw "$RepoDir exists and is not a git clone (an extracted zip?). Rename it, or pass -RepoDir with an empty folder. Copy your config\cameras.xml out of it first."
    }
    Exec "git" @("clone", $RepoUrl, $RepoDir)
}
Set-Location $RepoDir
Exec "git" @("fetch", "origin", "--prune")

$dirty = Capture "git" @("status", "--porcelain", "--untracked-files=no")
if ($dirty) {
    throw "There are uncommitted changes in $RepoDir. Commit or stash them (git stash) and run this again."
}

if ($Branch -eq "auto") {
    $Branch = "main"
    $hasPr = Capture "git" @("rev-parse", "--verify", "--quiet", "origin/per-pane-speakers")
    if ($hasPr) {
        if ((ExitCode "git" @("merge-base", "--is-ancestor", "origin/per-pane-speakers", "origin/main")) -ne 0) {
            $Branch = "per-pane-speakers"
            Warn "Pull request 'per-pane-speakers' is not merged yet - using that branch (it contains main plus the newest work)."
        }
    }
}
$local = Capture "git" @("rev-parse", "--verify", "--quiet", $Branch)
if ($local) { Exec "git" @("checkout", $Branch) } else { Exec "git" @("checkout", "-b", $Branch, "--track", "origin/$Branch") }
Exec "git" @("pull", "--ff-only", "origin", $Branch)
Ok ("On branch {0} at {1}" -f $Branch, (Capture "git" @("log", "-1", "--format=%h %s")))

# ---------------------------------------------------------------------------
Step "Camera configuration"
$cfg = Join-Path $RepoDir "config"
foreach ($name in @("cameras.xml", "camera-layouts.xml")) {
    $dest = Join-Path $cfg $name
    if (Test-Path $dest) { Ok "config\$name is present"; continue }
    if ($ConfigFrom -and (Test-Path (Join-Path $ConfigFrom $name))) {
        Copy-Item (Join-Path $ConfigFrom $name) $dest
        Ok "copied $name from $ConfigFrom"
    } else {
        Warn "config\$name is missing - the first boot will only have the Test Pattern camera. Pass -ConfigFrom <folder with your files>, or import later in Settings -> System."
    }
}

# ---------------------------------------------------------------------------
Step "Per-machine settings (docker-compose.override.yml)"
$override = Join-Path $RepoDir "docker-compose.override.yml"
if (Test-Path $override) {
    Ok "docker-compose.override.yml already exists - leaving it as it is:"
    Get-Content $override | ForEach-Object { Info $_ }
    # The address the iPads use is the first name in LOOKY_HOSTNAMES.
    if (-not $LanIp) {
        $m = Select-String -Path $override -Pattern 'LOOKY_HOSTNAMES:\s*"?([0-9.]+)' | Select-Object -First 1
        if ($m) { $LanIp = $m.Matches[0].Groups[1].Value }
    }
} else {
    if (-not $LanIp) {
        $conf = Get-NetIPConfiguration |
            Where-Object { $_.IPv4DefaultGateway -ne $null -and $_.NetAdapter.Status -eq "Up" -and $_.InterfaceAlias -notmatch "vEthernet|WSL|Docker|VirtualBox|VMware" } |
            Select-Object -First 1
        if ($conf) { $LanIp = @($conf.IPv4Address)[0].IPAddress }
    }
    if (-not $LanIp) { throw "Couldn't work out this PC's LAN IP. Run again with -LanIp 192.168.x.y (see ipconfig)." }
    if (-not $TimeZone) {
        $winTz = [System.TimeZoneInfo]::Local.Id
        $iana = $null
        # .NET Framework (Windows PowerShell 5.1) has no Windows-to-IANA
        # conversion, so try it (PowerShell 7) and fall back to a short table.
        try { if (-not [System.TimeZoneInfo]::TryConvertWindowsIdToIanaId($winTz, [ref]$iana)) { $iana = $null } } catch { $iana = $null }
        if (-not $iana) {
            $tzTable = @{
                "Eastern Standard Time"    = "America/New_York"
                "Central Standard Time"    = "America/Chicago"
                "Mountain Standard Time"   = "America/Denver"
                "US Mountain Standard Time" = "America/Phoenix"
                "Pacific Standard Time"    = "America/Los_Angeles"
                "Alaskan Standard Time"    = "America/Anchorage"
                "Hawaiian Standard Time"   = "Pacific/Honolulu"
                "Atlantic Standard Time"   = "America/Halifax"
                "GMT Standard Time"        = "Europe/London"
                "W. Europe Standard Time"  = "Europe/Berlin"
                "Romance Standard Time"    = "Europe/Paris"
                "AUS Eastern Standard Time" = "Australia/Sydney"
                "UTC"                      = "Etc/UTC"
            }
            if ($tzTable.ContainsKey($winTz)) { $iana = $tzTable[$winTz] }
        }
        if ($iana) { $TimeZone = $iana }
        else {
            $TimeZone = "America/Chicago"
            Warn "Couldn't map the Windows time zone '$winTz' - using $TimeZone. Pass -TimeZone to change it."
        }
    }
    $hostNames = "$LanIp,localhost,$($env:COMPUTERNAME.ToLower())"
    @(
        "# Per-machine settings, merged over docker-compose.yml. Git-ignored.",
        "services:",
        "  lookylooky:",
        "    environment:",
        "      LOOKY_HOSTNAMES: `"$hostNames`"",
        "      TZ: `"$TimeZone`"",
        "      # LOOKY_ADMIN_PASSWORD: `"change-me`"",
        "      # LOOKY_CONTROL_TOKEN: `"a-long-random-string`""
    ) | Set-Content -Path $override -Encoding ASCII
    Ok "wrote docker-compose.override.yml (LAN IP $LanIp, time zone $TimeZone)"
    Warn "Give this PC a reserved IP on the router - the iPads' certificate is issued for $LanIp."
}

# ---------------------------------------------------------------------------
Step "Windows Firewall (ports 8080, 8443)"
if (Get-NetFirewallRule -DisplayName "LookyLooky" -ErrorAction SilentlyContinue) {
    Ok "rule 'LookyLooky' exists"
} else {
    $admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    if ($admin) {
        New-NetFirewallRule -DisplayName "LookyLooky" -Direction Inbound -Protocol TCP -LocalPort 8080,8443 -Action Allow -Profile Private | Out-Null
        Ok "added inbound rule for 8080/8443 (Private networks)"
    } else {
        Warn "Not running as administrator, so the firewall rule was not added. In an admin PowerShell run:"
        Info 'New-NetFirewallRule -DisplayName "LookyLooky" -Direction Inbound -Protocol TCP -LocalPort 8080,8443 -Action Allow -Profile Private'
    }
}
# The rule is for Private networks only. Windows often files a new network as
# Public, and then iPads simply can't connect. Say so; don't change it here.
$publicNets = @(Get-NetConnectionProfile -ErrorAction SilentlyContinue |
    Where-Object { $_.NetworkCategory -eq "Public" -and $_.InterfaceAlias -notmatch "vEthernet|WSL|Docker|VirtualBox|VMware" })
foreach ($net in $publicNets) {
    Warn "Network '$($net.Name)' on '$($net.InterfaceAlias)' is set to Public, so the rule above does not apply to it and other devices can't reach LookyLooky."
    Info "If it's your own home/office network, make it Private (Settings -> Network & internet -> the network -> Private), or in an admin PowerShell:"
    Info ("Set-NetConnectionProfile -InterfaceAlias '{0}' -NetworkCategory Private" -f $net.InterfaceAlias)
}

# ---------------------------------------------------------------------------
if (-not $SkipProduction) {
    Step "Building and starting LookyLooky (first build takes a few minutes)"
    # A LookyLooky started from another folder (an older copy, an extracted
    # zip) uses the same container name and ports, and the same data volume
    # when the folder has the same name: "compose up" would replace it.
    $labelsJson = Capture "docker" @("inspect", "--format", "{{json .Config.Labels}}", "lookylooky")
    if ($labelsJson) {
        $otherDir = (($labelsJson -join "") | ConvertFrom-Json).'com.docker.compose.project.working_dir'
        if ($otherDir -and ($otherDir.TrimEnd('\') -ne (Resolve-Path $RepoDir).Path.TrimEnd('\')) -and -not $ReplaceExisting) {
            Warn "A LookyLooky started from $otherDir is already running on this PC."
            Info "Starting this copy would replace it: same container name and ports (8080/8443)."
            Info "To replace it, back up its data first if you want to keep a copy, then run this again with -ReplaceExisting."
            Info "To leave it alone and only run the tests, run this again with -SkipProduction."
            throw "Stopped so the running LookyLooky is not replaced."
        }
    }
    $volume = Capture "docker" @("volume", "ls", "-q", "--filter", "name=lookylooky-data")
    if ($volume) { Info "Existing data volume found - config\ files are NOT re-imported (that only happens on first boot)." }
    Exec "docker" @("compose", "up", "-d", "--build")
    if (Wait-Http "http://localhost:8080/api/health" 120) {
        Ok "LookyLooky is up"
        $ip = $LanIp
        if (-not $ip) { $ip = "<this PC's IP>" }
        Info "This PC:     http://localhost:8080/"
        Info "Other devices: https://${ip}:8443/   (first: https://${ip}:8443/setup.html to install the certificate)"
    } else {
        Warn "It did not answer within 2 minutes. Last log lines:"
        & docker compose logs --tail 40
        throw "LookyLooky did not start."
    }
}

# ---------------------------------------------------------------------------
if (-not $SkipTests) {
    Step "Browser tests against a throwaway instance (ports 18080/18443)"
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Warn "Node.js isn't installed - skipping the tests. Install Node 20+ (https://nodejs.org) to run them."
    } else {
        # npm.cmd / npx.cmd, not npm / npx: those resolve to npm.ps1, which
        # re-parses the caller's command line ($MyInvocation.Line) and so sees
        # Exec's "& $File @Arguments" instead of the real arguments.
        Exec "npm.cmd" @("ci", "--no-audit", "--no-fund")
        Exec "npx.cmd" @("playwright", "install", "chromium")
        Exec "docker" @("compose", "-f", "docker-compose.dev.yml", "-p", "lookylooky-dev", "up", "-d", "--build")
        $failed = $false
        try {
            if (-not (Wait-Http "http://localhost:18080/api/health" 120)) { throw "The test instance did not start." }
            & node test/e2e.js https://localhost:18443
            if ($LASTEXITCODE -ne 0) { $failed = $true }
            & node test/features.js https://localhost:18443 http://localhost:18080
            if ($LASTEXITCODE -ne 0) { $failed = $true }
        } finally {
            if (-not $KeepDevInstance) {
                & docker compose -f docker-compose.dev.yml -p lookylooky-dev down -v
            }
        }
        if ($failed) { Warn "Some tests failed - see above (screenshots in test\out)." } else { Ok "all browser tests passed" }
    }
}

Step "Done"
