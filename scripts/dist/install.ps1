# visSele -- install on a machine that has never had it.
#
# Run this from inside the unpacked distribution folder:
#
#     powershell -ExecutionPolicy Bypass -File .\install.ps1 -Root C:\Xception
#
# It lays out the three things a machine needs and writes the launcher's
# config so the first start does not have to be told where anything is.
#
# WHAT IT WILL NOT DO: touch an existing working directory. That directory is
# the machine's identity -- its calibration, its recipes, its snapshots -- and
# overwriting one is the single most expensive mistake available here. If it
# already has a data/ in it, this stops and says so.

[CmdletBinding()]
param(
  # Everything goes under here. Three siblings, never nested: appRoot must not
  # contain workingDir, because appRoot is the only place the launcher ever
  # deletes from (pruning old versions) and the machine's data must not be in
  # its reach.
  [string]$Root = "C:\Xception",
  # Re-point an existing install at this Root. Still refuses to write into a
  # working directory that already holds data.
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Say  ($m) { Write-Host "==> $m" }
function Good ($m) { Write-Host " ok  $m" -ForegroundColor Green }
function Warn ($m) { Write-Host "  !  $m" -ForegroundColor Yellow }
function Fail ($m) { Write-Host " ERR $m" -ForegroundColor Red; exit 1 }

# --- what must be in this folder -------------------------------------------
$srcLauncher = Join-Path $here 'launcher'
$srcUpdates  = Join-Path $here 'update_source'
$srcData     = Join-Path $here 'data\data_minimal.zip'
foreach ($p in @($srcLauncher, $srcUpdates, $srcData)) {
  if (-not (Test-Path $p)) { Fail "this distribution is incomplete: $p is missing" }
}

$launcherDirName = (Get-ChildItem $srcLauncher -Directory | Select-Object -First 1).Name
if (-not $launcherDirName) { Fail "no launcher folder inside $srcLauncher" }

# --- the three destinations -------------------------------------------------
$dstLauncher = Join-Path $Root 'launcher'
$dstApps     = Join-Path $Root 'apps'       # appRoot    -- versions, pruned
$dstMachine  = Join-Path $Root 'machine'    # workingDir -- the parent of data/
$dstUpdates  = Join-Path $Root 'updates'    # updateSource

Say "installing into $Root"
Say "  launcher   $dstLauncher"
Say "  apps       $dstApps      (application folder -- versions live here)"
Say "  machine    $dstMachine   (working directory -- data/ lives here)"
Say "  updates    $dstUpdates   (update packages and tools)"

# THE RULE THAT MATTERS. Stated as a check rather than a comment, because the
# layout above satisfies it and a hand-edited one might not.
if ($dstMachine.TrimEnd('\').ToLower().StartsWith($dstApps.TrimEnd('\').ToLower() + '\')) {
  Fail "the working directory is inside the application folder -- pruning old versions would delete the machine's calibration and recipes"
}

# --- the machine's working directory: never overwritten ---------------------
$machineData = Join-Path $dstMachine 'data'
if (Test-Path $machineData) {
  $n = (Get-ChildItem $machineData -ErrorAction SilentlyContinue | Measure-Object).Count
  if ($n -gt 0) {
    Warn "$machineData already exists and holds $n item(s) -- left exactly as it is"
    Warn "this is a machine that has been set up before; its calibration and recipes stay"
    $seedData = $false
  } else { $seedData = $true }
} else { $seedData = $true }

# --- copy ------------------------------------------------------------------
New-Item -ItemType Directory -Force -Path $dstLauncher, $dstApps, $dstMachine, $dstUpdates | Out-Null

Say "copying the launcher (this is the big one -- a few minutes)"
Copy-Item (Join-Path $srcLauncher $launcherDirName) -Destination $dstLauncher -Recurse -Force
$exe = Join-Path $dstLauncher "$launcherDirName\Xception INSP.exe"
if (-not (Test-Path $exe)) { Fail "the launcher did not land where expected: $exe" }
Good "launcher installed"

Say "copying the update packages"
Copy-Item (Join-Path $srcUpdates '*') -Destination $dstUpdates -Recurse -Force
Good "update source ready"

if ($seedData) {
  Say "seeding the working directory with the generic configuration"
  Expand-Archive -Path $srcData -DestinationPath $dstMachine -Force
  Good "data/ seeded -- $( (Get-ChildItem $machineData | Measure-Object).Count ) file(s)"
  Warn "machine_setting.json, lens_calib.json, cameraCalibration.json and"
  Warn "stageLightCalib.json are NOT here on purpose: they are measurements OF A"
  Warn "MACHINE. This one measures its own during setup."
}

# --- the launcher's own config ---------------------------------------------
#
# Written here so the first start does not open on three "not set yet" banners.
# Merged, never replaced: an existing install may have settings nobody wants to
# lose, and only unknown keys are dropped (the launcher does the same).
$cfgDir  = Join-Path $env:APPDATA 'Xception INSP'
$cfgFile = Join-Path $cfgDir 'launcher.json'
New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null

$cfg = @{}
if (Test-Path $cfgFile) {
  try {
    (Get-Content $cfgFile -Raw | ConvertFrom-Json).PSObject.Properties |
      ForEach-Object { $cfg[$_.Name] = $_.Value }
  } catch { Warn "existing launcher.json is not valid JSON -- starting a fresh one" }
}

$already = $cfg['workingDir']
if ($already -and $already -ne $dstMachine -and -not $Force) {
  Warn "this launcher is already pointed at a working directory:"
  Warn "    $already"
  Warn "Left alone. Everything else is installed; re-run with -Force to re-point it,"
  Warn "or change it on the launcher's first page."
} else {
  $cfg['appRoot']      = $dstApps
  $cfg['workingDir']   = $dstMachine
  $cfg['updateSource'] = $dstUpdates
  $tmp = "$cfgFile.tmp"
  # Not Set-Content -Encoding UTF8: in Windows PowerShell 5.1, the one every
  # machine has, that writes a byte order mark and JSON.parse refuses it.
  [IO.File]::WriteAllText($tmp, ($cfg | ConvertTo-Json -Depth 5),
                          (New-Object System.Text.UTF8Encoding($false)))
  Move-Item $tmp $cfgFile -Force
  Good "launcher.json written -- $cfgFile"
}

Write-Host ""
Good "installed."
Write-Host ""
Say "Next, on this machine:"
Write-Host "  1. Start:  `"$exe`" --shell"
Write-Host "     --shell stops on the first page instead of starting the machine."
Write-Host "  2. The update package is already in the update folder. Install it,"
Write-Host "     then press 設為現行 -- installing does not switch the running version."
Write-Host "  3. Set this machine's own machine_setting.json (COM port, station"
Write-Host "     geometry, outlets), then run its lens and camera calibration."
Write-Host "  4. Start it for real: `"$exe`""
Write-Host ""
Warn "No test recipe ships with this. A fresh install cannot yet be PROVEN"
Warn "end to end before it is trusted with a real part."
