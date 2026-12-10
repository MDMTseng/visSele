#!/usr/bin/env bash
#
# dev.sh -- build, install and run the app during development.
#
# Everything here is something that was being typed by hand several times an
# hour: build the WebUI, drop it into the installed app, restart the launcher.
# Each step is its own command so a change to one layer does not rebuild the
# others -- the WebUI is 35 seconds, the core is 3 to 4 minutes, and pressing
# them together is how an afternoon disappears.
#
# Run `./dev.sh` with no arguments for the help.
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

# ---------------------------------------------------------------- settings --
# The installed app this repo builds into. Read from current.json so it follows
# whatever the launcher is actually running.
VERSION="$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' export_v2/app/current.json 2>/dev/null | head -1)"
VERSION="${VERSION:-2.0.0-rc2}"
APP_DIR="export_v2/app/$VERSION"
WEBUI_SRC="UI/WebUI"
LAUNCHER="export_v2/launcher/Xception INSP-win32-x64/Xception INSP.exe"
MINGW_BIN="/c/msys64/mingw64/bin"
ESP32_DIR="Peripheral/uInspESP32"
LAUNCHER_SRC="UI/Launcher"
# The core's working directory -- where data/ lives on this machine. The
# launcher config calls it workingDir; dev.sh has always hardcoded the same
# path in several places, so it is named once here.
CORE_DATA_ROOT="InspectionCore/Core0_1"
ESP32_ENV="esp32dev"
# PlatformIO installs under the WINDOWS user profile, and $HOME in MSYS2 is
# /home/<user> by DEFAULT -- so this pointed at a directory that does not exist
# on any MSYS2 that was not reconfigured, and flashing failed with "platformio
# not found" while it sat right there. Look in both.
PIO=""
for _pio_dir in "$HOME" \
                "$(cygpath -u "${USERPROFILE:-}" 2>/dev/null)" \
                "/c/Users/${USERNAME:-$(basename "$HOME")}"; do
  [[ -n "$_pio_dir" && -x "$_pio_dir/.platformio/penv/Scripts/pio.exe" ]] || continue
  PIO="$_pio_dir/.platformio/penv/Scripts/pio.exe"; break
done
[[ -n "$PIO" ]] || PIO="$HOME/.platformio/penv/Scripts/pio.exe"   # for the error message

# The Vite dev server. Port and strictPort come from UI/WebUI/vite.config.mjs;
# if you move it there, move it here.
DEV_PORT=8081
DEV_URL="http://localhost:$DEV_PORT"
DEV_LOG="$WEBUI_SRC/.vite-dev.log"
DEV_PID="$WEBUI_SRC/.vite-dev.pid"

# Core builds are memory-hungry: this is an 8 GB machine and -j4 has been OOM
# killed twice with the launcher and an editor open. -j2 was killed too, on
# 2026-09-10, with 1.5 GB free.
#
# One job is also FASTER here, which is not the paradox it looks like: 96% of
# this target's own source is a single 14.7k-line translation unit
# (Core0_1/wiringPanel.cpp), so the critical path is one compiler process and
# the second job only competes with it for memory. Measured the same afternoon:
# -j2 101s, -j1 72s. Raise it with -j once that file is split.
CORE_JOBS=1

# ------------------------------------------------------------------ output --
if [[ -t 1 ]]; then
  B=$'\033[1m'; DIM=$'\033[2m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; N=$'\033[0m'
else
  B=''; DIM=''; G=''; Y=''; R=''; N=''
fi
say()  { printf '%s==>%s %s\n' "$B" "$N" "$*"; }
ok()   { printf '%s ok %s %s\n' "$G" "$N" "$*"; }
warn() { printf '%s  ! %s %s\n' "$Y" "$N" "$*"; }
die()  { printf '%s ERR%s %s\n' "$R" "$N" "$*" >&2; exit 1; }

# Every step says how long it took, next to how long it usually takes, because
# "is this hung or is this normal" is otherwise unanswerable.
timed() {
  local label="$1" expect="$2"; shift 2
  say "$label ${DIM}(usually ${expect})${N}"
  local t0=$SECONDS
  "$@" || return $?
  local dt=$(( SECONDS - t0 ))
  ok "$label -- ${dt}s"
}

# ------------------------------------------------------------------- steps --

step_web() {
  # A fresh clone has no node_modules, and `npm run build` there fails with
  # vite-not-found rather than saying what is missing. Install once, then build.
  if [[ ! -d "$WEBUI_SRC/node_modules" ]]; then
    say "first build here -- installing WebUI dependencies (a few minutes)"
    ( cd "$WEBUI_SRC" && npm install ) || die "npm install failed"
  fi
  ( cd "$WEBUI_SRC" && npm run build ) || die "WebUI build failed"
}

step_install() {
  [[ -f "$WEBUI_SRC/dist/index.html" ]] || die "no $WEBUI_SRC/dist -- run './dev.sh web' first"
  [[ -d "$APP_DIR" ]] || die "no $APP_DIR -- is export_v2/app/current.json right?"
  rm -rf "$APP_DIR/WebUI"
  cp -r "$WEBUI_SRC/dist" "$APP_DIR/WebUI"
  ok "installed into $APP_DIR/WebUI"
}

# Marker: the app's Core/ holds a FAST-PATH build (unstripped, not bundled).
# step_overlay refuses to ship one, because an update zip built from it would
# carry a 33 MB debug exe and stale DLLs.
CORE_DEV_MARK="$APP_DIR/Core/.dev_fast_build"

# Put the freshly built binaries where the launcher actually runs them.
#
# THIS STEP DID NOT EXIST. `dev.sh core` built into InspectionCore/dist/win and
# stopped there, while the launcher runs export_v2/app/<version>/Core -- so a
# core build followed by `dev.sh up` started the OLD core, silently, and the
# only hint was two different timestamps in `dev.sh status`.
install_core() {
  local src="$1"
  # A CONVENIENCE, NOT A RELEASE STEP. This exists so `core` then `up` runs what
  # you just built; the build's real output is InspectionCore/dist/win, and a
  # release gets its Core from there via step_assemble.
  #
  # So an app directory that does not exist yet is not an error. It used to die
  # here, which meant a from-scratch release could not get past its own core
  # build: assemble needs dist/win, dist/win needs `core full`, and `core full`
  # refused because the directory assemble was about to create was not there.
  if [[ ! -d "$APP_DIR/Core" ]]; then
    say "no $APP_DIR/Core yet -- leaving the build in $src (assemble will place it)"
    return 0
  fi
  local n=0
  for exe in visSele.exe inspd_log.exe; do
    [[ -f "$src/$exe" ]] || continue
    cp -f "$src/$exe" "$APP_DIR/Core/$exe" || die "could not replace $APP_DIR/Core/$exe (is it running?)"
    n=$((n + 1))
    # The symbols go with the binary they describe, when the build made any.
    #
    # A full build strips the exe and writes <exe>.debug beside it, and this
    # copied only the exe -- so the shipped app had a stripped core and NO
    # symbols, and a crash on a machine resolved to bare addresses. The fast
    # path deletes any .debug for the opposite reason (it installs an
    # unstripped exe, and a .debug from an older build describes a different
    # binary), so the two paths together kept the app permanently without them
    # and it was being papered over by copying the files across by hand.
    [[ -f "$src/$exe.debug" ]] && cp -f "$src/$exe.debug" "$APP_DIR/Core/$exe.debug"
  done
  [[ "$n" -gt 0 ]] || die "nothing to install from $src"
  ok "installed $n core binaries into $APP_DIR/Core"
}

step_core() {
  local full=0
  [[ "${1:-}" == "full" ]] && full=1
  command -v cmake >/dev/null 2>&1 || export PATH="$MINGW_BIN:$PATH"
  # A running exe in the build dir makes the link fail with a bare "Error 3".
  stop_launcher_quiet

  if [[ "$full" == 1 ]]; then
    # The deployable bundle: strip, archive the symbols, copy the 36 mingw DLLs
    # and the camera runtimes, then crash the result on purpose to prove it
    # symbolicates itself. Measured at 22s on top of the build, every time.
    ( cd InspectionCore && ./build.sh -p win-mingw-msys --no-configure -j "$CORE_JOBS" -e dist/win ) \
      || die "core build failed (out of memory? try -j 1, and close the editor)"
    install_core "InspectionCore/dist/win"
    rm -f "$CORE_DEV_MARK"
    return
  fi

  # FAST PATH -- the default, because it is what iterating actually needs.
  #
  # Compile and link, then copy the two exes into the app. No -e, so none of
  # the packaging runs: nothing is stripped, no symbol archive is written, the
  # 36 DLLs that did not change are not copied again, and the exe is not
  # crashed to test the crash handler. That was 22 of the 72 seconds.
  #
  # The installed exe is the UNSTRIPPED one (~33 MB against 2.8 MB). That is
  # the right trade here: it costs a local file copy and it makes a crash
  # symbolicate from the exe itself, with no .debug to keep in step.
  ( cd InspectionCore && ./build.sh -p win-mingw-msys --no-configure -j "$CORE_JOBS" ) \
    || die "core build failed (out of memory? try -j 1, and close the editor)"
  install_core "InspectionCore/build/win-mingw-msys"
  # dist/win too. It is not the launcher's copy, but it IS where the bench
  # tooling and BUILD.md point, and leaving it behind a fast build recreates
  # exactly the trap this command was changed to close: I started a bench core
  # from dist/win after building, and spent twenty minutes debugging a handler
  # that was not in the binary I was running.
  if [[ -d InspectionCore/dist/win ]]; then
    for _exe in visSele.exe inspd_log.exe; do
      [[ -f "InspectionCore/build/win-mingw-msys/$_exe" ]] || continue
      cp -f "InspectionCore/build/win-mingw-msys/$_exe" "InspectionCore/dist/win/$_exe" 2>/dev/null || true
    done
  fi
  # A .debug left from an earlier full build describes a DIFFERENT binary, and
  # the symbolicator prefers it over the exe. Stale symbols are worse than no
  # symbols: they resolve, plausibly, to the wrong lines.
  rm -f "$APP_DIR/Core/visSele.exe.debug" "$APP_DIR/Core/inspd_log.exe.debug"
  : > "$CORE_DEV_MARK"
  warn "fast build: unstripped, not bundled. './dev.sh core full' before shipping."
}

# THE LAUNCHER IS CODE TOO, and nothing here was copying it.
#
# up_dev_server starts the PACKAGED launcher and points it at Vite, so a WebUI
# edit appears in the window with no rebuild -- but the launcher's own shell
# (its first page, its IPC, main.js) is baked into that .exe's resources/app.
# Editing UI/Launcher and running up_dev_server therefore tested the OLD
# launcher against the NEW WebUI, silently, which cost an afternoon of "the fix
# is not there" on a fix that was.
#
# Same shape as install: replace the code, leave node_modules alone.
step_launcher() {
  local dst="$(dirname "$LAUNCHER")/resources/app"
  [[ -d "$dst" ]] || die "no $dst -- is export_v2/launcher unpacked?"
  for f in main.js preload.js; do
    [[ -f "UI/Launcher/$f" ]] && cp "UI/Launcher/$f" "$dst/$f"
  done
  for d in shell src tools; do
    [[ -d "UI/Launcher/$d" ]] || continue
    rm -rf "${dst:?}/$d"
    cp -r "UI/Launcher/$d" "$dst/$d"
  done
  ok "launcher code copied into $dst"
}

step_overlay() {
  # Never build an update out of a fast build: it would ship a 33 MB unstripped
  # exe next to whatever DLLs happened to be in Core/ already.
  [[ -f "$CORE_DEV_MARK" ]] && die "Core/ holds a fast build -- run './dev.sh core full' first"
  local sha="${1:-$(git rev-parse --short=8 HEAD)}"
  local out="export_v2/app/overlay_${VERSION}_${sha}.zip"
  python - "$APP_DIR" "$out" <<'PY' || die "overlay zip failed"
import os, sys, zipfile
app, out = sys.argv[1], os.path.abspath(sys.argv[2])
os.chdir(app)
z = zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED)
for f in ["Core/visSele.exe", "Core/inspd_log.exe"]:
    if os.path.exists(f): z.write(f, f)
for r, _, fs in os.walk("WebUI"):
    for f in fs:
        p = os.path.join(r, f).replace(os.sep, "/")
        z.write(p, p)
z.close()
n = len(zipfile.ZipFile(out).namelist())
print("   %s  (%d entries, %.1f MB)" % (out, n, os.path.getsize(out) / 1e6))
PY
  ok "overlay zip"
}

# A REAL UPDATE PACKAGE, which is not what step_overlay makes.
#
# overlay writes a bare zip of Core/ + WebUI/ that somebody unzips over a
# version directory by hand. Useful on a bench, and nothing verifies it.
#
# This builds the thing the launcher's updater accepts: info.json for the
# version, scripts/boot.js for how to start it, and a manifest.json carrying a
# SHA256 for EVERY file. The launcher refuses a package with no manifest, with a
# listed file missing, or with a file on disk the manifest does not list -- an
# unlisted file is a file nobody hashed. It installs to a staging directory,
# verifies, and only then renames into place, so a bad package cannot damage the
# version that is running.
#
# Into X2Updates, because that is the folder a machine picks updates up from.
step_pack() {
  [[ -f "$CORE_DEV_MARK" ]] && die "Core/ holds a fast build -- run './dev.sh core full' first"
  local with_launcher=0 ver="" delta_from=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --with-launcher) with_launcher=1 ;;
      --delta-from) delta_from="${2:-}"; shift ;;
      *) ver="$1" ;;
    esac
    shift
  done
  ver="${ver:-$VERSION}"
  local dst="InspectionCore/Core0_1/data/sync/DEV/X2Updates"
  [[ -d "$dst" ]] || die "no $dst -- that is where machines look for updates"
  [[ -f "$APP_DIR/info.json" ]] || die "no $APP_DIR/info.json -- not an assembled app"
  [[ -f "$APP_DIR/scripts/boot.js" ]] || die "no $APP_DIR/scripts/boot.js -- the launcher needs it"
  local out="$dst/update_${ver}_win.zip"

  # DELTA: carry only what differs from a package that was already shipped.
  #
  # The base is named as the previous ZIP rather than as a version, because the
  # zip carries the manifest it was verified against -- so the thing being
  # measured against is what the machines actually have, and nothing extra has
  # to be kept on this bench to make the next delta possible. The app folder is
  # rebuilt in place, so it cannot be its own base.
  #
  # What the package then ASKS for is the lib generation (the version's second
  # field), not this base, so a machine several updates behind can still take
  # it. See make_package.py.
  local delta_args=()
  if [[ -n "$delta_from" ]]; then
    [[ -f "$delta_from" ]] || die "--delta-from: no such package $delta_from"
    delta_args=(--base-package "$delta_from")
    out="$dst/update_${ver}_win_delta.zip"
  fi

  # The launcher rides INSIDE the version, under launcher/, and a postinstall
  # script installs it. Put here rather than bolted onto the zip afterwards
  # because every file in a package must be in manifest.json -- the launcher
  # refuses one that is not -- and the manifest is built from this directory.
  #
  # Left behind when the flag is not given, so a package built without it does
  # not silently carry the last one: both are removed first, every time.
  rm -rf "$APP_DIR/launcher" "$APP_DIR/scripts/postinstall.js"
  if [[ "$with_launcher" == "1" ]]; then
    mkdir -p "$APP_DIR/launcher"
    for f in main.js preload.js; do
      [[ -f "UI/Launcher/$f" ]] && cp "UI/Launcher/$f" "$APP_DIR/launcher/$f"
    done
    for d in shell src tools; do
      [[ -d "UI/Launcher/$d" ]] && cp -r "UI/Launcher/$d" "$APP_DIR/launcher/$d"
    done
    # The exe's icon, and the tool that writes it into a copy of the exe the
    # machine already has. 1.4 MB instead of shipping 180 MB of Electron.
    mkdir -p "$APP_DIR/launcher/icon"
    cp UI/Launcher/icon/icon.ico "$APP_DIR/launcher/icon/icon.ico" || die "no UI/Launcher/icon/icon.ico"
    cp UI/Launcher/node_modules/rcedit/bin/rcedit-x64.exe "$APP_DIR/launcher/icon/rcedit.exe" \
      || die "no rcedit -- npm install in UI/Launcher first"
    cp UI/Launcher/node_modules/rcedit/LICENSE "$APP_DIR/launcher/icon/rcedit.LICENSE"
    cp UI/Launcher/tools/postinstall_launcher.js "$APP_DIR/scripts/postinstall.js" \
      || die "no UI/Launcher/tools/postinstall_launcher.js"
    ok "launcher code added to the package ($(find "$APP_DIR/launcher" -type f | wc -l) files)"
  fi

  if [[ -n "$delta_from" ]]; then
    say "packaging $APP_DIR as $ver, as a delta onto $(basename "$delta_from")"
  else
    say "packaging $APP_DIR as $ver (about 160 files, ~90 MB, under a minute)"
  fi
  python UI/Launcher/tools/make_package.py "$APP_DIR" "$out" --version "$ver" \
    "${delta_args[@]+"${delta_args[@]}"}" \
    || die "packaging failed"
  ok "update package: $out"
  if [[ -n "$delta_from" ]]; then
    say "it installs on any machine that has a ${ver%.*}.x version already;"
    say "  keep a full package in $dst for everything else"
  fi
  if [[ "$with_launcher" == "1" ]]; then
    say "the launcher's JavaScript is in it; postinstall backs up the old one to"
    say "  <launcher>/launcher_backups/<timestamp>/  and it takes effect at the next start"
  else
    warn "the LAUNCHER is not in this package -- add --with-launcher, or see './dev.sh -h'"
  fi
}

# PUT BACK A LAUNCHER, from what the postinstall kept.
#
# The reason the postinstall makes a backup at all: a launcher that will not
# start cannot be fixed by the launcher, so the way back has to be a file copy
# somebody can run from here -- or by hand, which is all this does.
step_launcher_restore() {
  # ABSOLUTE, both of them. The copy below runs inside the backup directory, so
  # a relative destination resolves against THAT -- which is what the first
  # version did: it wrote every file into the backup it was reading from,
  # touched nothing in resources/app, and said "restored". A restore that
  # silently does nothing is worse than one that fails.
  local lroot dst root
  lroot="$(cd "$(dirname "$LAUNCHER")" && pwd)" || die "cannot resolve $LAUNCHER"
  root="$lroot/launcher_backups"
  dst="$lroot/resources/app"
  [[ -d "$root" ]] || die "no $root -- nothing has replaced the launcher yet"

  local want="${1:-}"
  if [[ -z "$want" ]]; then
    echo "   backups in $root:"
    local n=0
    for d in "$root"/*/; do
      [[ -d "$d" ]] || continue
      n=$((n+1))
      local nf ver
      # BACKUP.json is the label, not launcher code, so it is not counted.
      nf="$(find "$d" -type f ! -name BACKUP.json | wc -l | tr -d " ")"
      ver="$(sed -n "s/.*\"replaced_by_version\": *\"\([^\"]*\)\".*/\1/p" "$d/BACKUP.json" 2>/dev/null)"
      printf "     %s   %s file(s)%s\n" "$(basename "$d")" "$nf" \
             "${ver:+   replaced by $ver}"
    done
    [[ "$n" == 0 ]] && die "none"
    echo "   restore one with: ./dev.sh launcher_restore <timestamp>"
    return 0
  fi

  local src="$root/$want"
  [[ -d "$src" ]] || die "no backup named $want in $root"
  [[ -d "$dst" ]] || die "no $dst"
  stop_launcher_quiet
  local n=0
  while IFS= read -r -d "" f; do
    f="${f#./}"
    mkdir -p "$dst/$(dirname "$f")"
    cp "$src/$f" "$dst/$f" || die "could not restore $f"
    n=$((n+1))
  done < <(cd "$src" && find . -type f ! -name BACKUP.json -print0)
  [[ "$n" == 0 ]] && die "$want contains no files"
  ok "restored $n file(s) from $want into $dst -- ./dev.sh up to start it"
}

step_flash_uinspesp32() {
  local port="${1:-}"
  [[ -x "$PIO" ]] || die "platformio not found at $PIO"
  if [[ -z "$port" ]]; then
    # One CP210x is the normal case; more than one and the choice is the
    # operator's, because flashing the wrong board is not undoable from here.
    port="$(powershell.exe -NoProfile -Command \
      "(Get-CimInstance Win32_PnPEntity | Where-Object { \$_.Name -match 'COM\d+' } | ForEach-Object { if (\$_.Name -match '\((COM\d+)\)') { \$Matches[1] } }) -join ' '" \
      2>/dev/null | tr -d '\r')"
    local n; n=$(wc -w <<<"$port")
    [[ "$n" -eq 0 ]] && die "no serial port found -- is the board plugged in?"
    [[ "$n" -gt 1 ]] && die "several serial ports ($port) -- name one: ./dev.sh flash_uinspesp32 COM3"
  fi
  say "flashing $ESP32_DIR -> $port"
  # The core holds the port open, so it has to go first.
  stop_launcher_quiet
  ( cd "$ESP32_DIR" && "$PIO" run -e "$ESP32_ENV" -t upload --upload-port "$port" ) \
    || die "flash failed"
}

# ------------------------------------------------------ the firmware bundle --
#
# EVERYTHING A MACHINE WITH NOTHING INSTALLED NEEDS TO FLASH A BOARD.
#
# There was a bundle in export_v2/fw_uInspESP32/ and it was made by hand, so it
# was five weeks stale by the time anyone looked: FLASH.md claimed git 4d77f37f
# while the firmware had moved on four times. A document that states a version
# and is maintained separately from the thing it describes states the wrong
# version eventually -- so this writes it, from the build it just made.
#
# esptool.exe rides along, which is the whole point: the target is a production
# PC, "pip install esptool" needs Python and a network, and neither is a thing
# to need at 2am. 6.8 MB of the official v4.8.1 Windows build, which is the
# smallest release Espressif ships a binary for AND the last line that keeps
# the `write_flash` spelling -- v5 renamed every command.
#
# GPL-2.0, so its LICENSE travels with it and FLASH.md names the exact upstream
# release the binary came from.
#
# NOT in the app package. It is a separate zip beside the updates: a flasher is
# not part of running the machine, and 7 MB on every app update to carry a tool
# used once per board is the wrong trade.
# TARGETS, because there is more than one board. uInsp and SLID are both
# ESP32s with their own firmware, their own port setting and their own place
# in machine_setting.json -- and a fleet has machines with one, the other, or
# both. The table is the only thing that changes when a third appears.
#
#     ./dev.sh fw_bundle            uinsp (the default)
#     ./dev.sh fw_bundle slid
#     ./dev.sh fw_bundle all
step_fw_bundle() {
  local targets="${1:-uinsp}"
  [[ "$targets" == "all" ]] && targets="uinsp slid"
  local t; for t in $targets; do _fw_bundle_one "$t"; done
}

_fw_bundle_one() {
  local fwDir fwEnv fwOut fwTool fwTitle fwPortFrom
  case "$1" in
    uinsp)
      fwDir="$ESP32_DIR"; fwEnv="$ESP32_ENV"; fwOut="fw_uInspESP32"
      fwTool="uInspESP32-flash"; fwTitle="燒錄 uInspESP32 韌體"
      fwPortFrom="uInspESP32_peripheral_conn_info.uart_name" ;;
    slid)
      fwDir="Peripheral/slideInsp_ESP32"; fwEnv="esp32dev"; fwOut="fw_SLID"
      fwTool="SLID-flash"; fwTitle="燒錄 SLID 韌體"
      fwPortFrom="SLID_peripheral_conn_info.uart_name" ;;
    *) die "unknown firmware target: $1 (uinsp|slid|all)" ;;
  esac
  say "firmware target: $1 ($fwDir, env $fwEnv)"
  [[ -x "$PIO" ]] || die "platformio not found at $PIO"
  local vend="export_v2/_vendor/esptool-v4.8.1"
  local exe="$vend/esptool.exe"
  if [[ ! -x "$exe" ]]; then
    say "fetching esptool v4.8.1 (once; cached in $vend)"
    mkdir -p "$vend"
    local tmp; tmp="$(mktemp -d)"
    curl -sL -m 300 -o "$tmp/e.zip" \
      "https://github.com/espressif/esptool/releases/download/v4.8.1/esptool-v4.8.1-win64.zip" \
      || die "could not download esptool"
    python -c "
import zipfile,sys,os
z=zipfile.ZipFile(sys.argv[1])
for n in ('esptool-win64/esptool.exe','esptool-win64/LICENSE'):
    open(os.path.join(sys.argv[2],os.path.basename(n)),'wb').write(z.read(n))
" "$tmp/e.zip" "$vend" || die "could not extract esptool"
    chmod +x "$exe"; rm -rf "$tmp"
  fi

  ( cd "$fwDir" && "$PIO" run -e "$fwEnv" ) || die "firmware build failed"

  local b="$fwDir/.pio/build/$fwEnv"
  local out="export_v2/$fwOut"
  rm -rf "$out"; mkdir -p "$out"
  cp "$b/partitions.bin" "$b/firmware.bin" "$out/" || die "build outputs missing"

  # THE BOOTLOADER IS PICKED BY THE FLASH SETTINGS, so it is read from them.
  #
  # Arduino-ESP32 does not build one: it ships a prebuilt per flash mode and
  # speed (bootloader_qio_80m.bin and friends) and the upload step chooses by
  # name. Hardcoding that name here would be another constant that drifts away
  # from the config it describes -- change f_flash in platformio.ini and the
  # bundle would carry a bootloader for the old speed, which is a boot loop on
  # a machine nobody can see.
  local fmode ffreq
  fmode="$(sed -n 's/^[[:space:]]*board_build.flash_mode[[:space:]]*=[[:space:]]*\([a-z]*\).*/\1/p' "$fwDir/platformio.ini" | head -1)"
  ffreq="$(sed -n 's/^[[:space:]]*board_build.f_flash[[:space:]]*=[[:space:]]*\([0-9]*\).*/\1/p' "$fwDir/platformio.ini" | head -1)"
  [[ -n "$fmode" ]] || fmode=dio
  [[ -n "$ffreq" ]] || ffreq=40000000
  local fmhz=$(( ffreq / 1000000 ))
  # Flash size too: the board definition's, defaulting to the 4MB every
  # esp32dev carries. It is part of the same header.
  local fsize
  fsize="$(sed -n 's/^[[:space:]]*board_upload.flash_size[[:space:]]*=[[:space:]]*\([0-9A-Za-z]*\).*//p' "$fwDir/platformio.ini" | head -1)"
  [[ -n "$fsize" ]] || fsize=4MB
  local blname="bootloader_${fmode}_${fmhz}m.bin"
  local bl; bl="$(find "$HOME/.platformio/packages/framework-arduinoespressif32/tools/sdk/esp32/bin"                    -name "$blname" 2>/dev/null | head -1)"
  [[ -f "$bl" ]] || die "no $blname in the framework -- flash_mode/f_flash in platformio.ini?"
  cp "$bl" "$out/bootloader.bin"
  say "  bootloader: $blname (from platformio.ini: $fmode @ ${fmhz}MHz)"

  # boot_app0 lives in the framework too, and is the same for every variant.
  local ba; ba="$(find "$HOME/.platformio/packages/framework-arduinoespressif32" -name boot_app0.bin 2>/dev/null | head -1)"
  [[ -f "$ba" ]] || die "boot_app0.bin not found in the platformio packages"
  cp "$ba" "$out/boot_app0.bin"

  # One file at 0x0. The offsets are the partition layout's, not a guess: they
  # are what `pio run -t upload` uses, and merge_bin is the same tool.
  # THE HEADER SAYS dio EVEN THOUGH THE BOOTLOADER FILE SAYS qio.
  #
  # Not a contradiction and not a typo -- it is what `pio run -t upload` does,
  # verbatim:
  #
  #   write_flash --flash_mode dio ... 0x1000 .../bootloader_qio_80m.bin
  #
  # The ROM always reads the bootloader in DIO; the bootloader then switches
  # the flash to QIO for everything after it. So the file name and the header
  # mode answer different questions, and passing the configured mode into the
  # header -- which is the obvious thing to do -- leaves the ROM unable to read
  # its own bootloader.
  #
  # That is a boot loop with a verified write and a correct image, and it is
  # how a working board was bricked three times on 2026-10-06 while
  # `pio run -t upload` revived it every time. merge_bin does not patch the
  # header unless asked, so without these flags the image carries whatever the
  # prebuilt bootloader shipped with.
  "$exe" --chip esp32 merge_bin -o "$out/merged_flash.bin" \
    --flash_mode dio --flash_freq "${fmhz}m" --flash_size "$fsize" \
    0x1000 "$out/bootloader.bin" 0x8000 "$out/partitions.bin" \
    0xe000 "$out/boot_app0.bin" 0x10000 "$out/firmware.bin" \
    >/dev/null || die "merge_bin failed"

  cp "$vend/esptool.exe" "$vend/LICENSE" "$out/" || die "esptool copy failed"

  # HOW THE LAUNCHER RUNS IT, declared by the tool rather than known by the
  # launcher. The next tool should need no launcher change.
  #
  # exec is resolved INSIDE the tool's own directory and nowhere else -- the
  # update folder is a synced share, and a JSON from it naming an absolute path
  # would be an arbitrary-execution hole in something that already runs as the
  # operator.
  #
  # needs_core_stopped is the first pitfall in FLASH.md expressed as data: the
  # core holds the serial port and does not let go for a DISCONNECT. The
  # launcher owns the core's lifetime, so it is the one thing on this machine
  # that can satisfy that requirement -- which is why this belongs here and not
  # in a .bat the operator runs.
  cat > "$out/tool.json" <<TOOLJSON
{
  "title": "$fwTitle",
  "note": "會先停掉檢測核心（它佔著序列埠），燒完再啟動。燒錄期間機器不能檢測。",
  "exec": "esptool.exe",
  "args": ["--chip", "esp32", "--port", "\${PORT}", "--baud", "921600",
           "write_flash", "0x0", "merged_flash.bin"],
  "needs_core_stopped": true,
  "needs_serial_port": true,
  "port_from": "$fwPortFrom"
}
TOOLJSON

  local sha dirty built
  sha="$(git rev-parse --short=12 HEAD)"
  dirty=""
  git diff --quiet -- "$fwDir" || dirty="-dirty"
  built="$(date '+%Y-%m-%d %H:%M:%S')"

  # flash.bat: find the one CP210x, or name the port. Refuses on ambiguity --
  # flashing the wrong board is not undoable from a .bat file.
  cat > "$out/flash.bat" <<'BAT'
@echo off
setlocal
cd /d "%~dp0"
echo.
echo  @FWNAME@ flash -- close the app FIRST, the core holds the serial port.
echo.
set PORT=%1
if "%PORT%"=="" (
  for /f "tokens=*" %%P in ('powershell -NoProfile -Command ^
    "(Get-CimInstance Win32_PnPEntity ^| Where-Object { $_.Name -match 'COM\d+' } ^| ForEach-Object { if ($_.Name -match '\((COM\d+)\)') { $Matches[1] } }) -join ' '"') do set PORT=%%P
)
if "%PORT%"=="" ( echo  No serial port found. Plug the board in. & pause & exit /b 1 )
echo %PORT%| findstr /c:" " >nul && (
  echo  Several ports found: %PORT%
  echo  Name one:   flash.bat COM3
  pause & exit /b 1
)
echo  Port: %PORT%
esptool.exe --chip esp32 --port %PORT% --baud 921600 write_flash 0x0 merged_flash.bin
if errorlevel 1 ( echo. & echo  FLASH FAILED -- is the app still running? & pause & exit /b 1 )
echo.
echo  Done. Check the board answers in the app; re-push the machine config if
echo  it came back on compiled defaults (see FLASH.md).
pause
BAT
  # The heredoc is quoted so the .bat keeps its %VARS%; the one thing that has
  # to differ per target is substituted after. It said "uInspESP32 flash" while
  # flashing a SLID board, which is the wrong thing to read on a screen when
  # there are thirteen machines and two kinds of board.
  sed -i "s/@FWNAME@/$fwOut/" "$out/flash.bat" || die "flash.bat naming failed"
  unix2dos -q "$out/flash.bat" 2>/dev/null || true

  sed -e "s/@SHA@/$sha$dirty/" -e "s/@BUILT@/$built/" \
      "$fwDir/tools/FLASH.md.in" > "$out/FLASH.md" \
    || die "FLASH.md template missing ($fwDir/tools/FLASH.md.in)"

  # INSP/, not its parent: that is what the machines' updateSource points at,
  # and it is where release.json lives. The app packages learned this the hard
  # way -- files written one level up look present to whoever put them there
  # and do not exist at all to the launcher.
  local dst="InspectionCore/Core0_1/data/sync/DEV/X2Updates/INSP"
  [[ -d "$dst" ]] || die "no $dst -- that is where machines look"
  local zip="$dst/${fwOut}_$sha$dirty.zip"
  rm -f "$zip"
  # Absolute, and resolved HERE: the zip is written from inside export_v2, where
  # this relative path means nothing -- it resolved against the shell's install
  # directory and failed with EACCES, which reads like a permissions problem and
  # is not one.
  local zipabs; zipabs="$(pwd)/$zip"
  ( cd export_v2 && python -c "
import zipfile,os,sys
z=zipfile.ZipFile(sys.argv[1],'w',zipfile.ZIP_DEFLATED)
for root,_,fs in os.walk(sys.argv[2]):
    for f in fs: z.write(os.path.join(root,f))
z.close()
" "$zipabs" "$fwOut" ) || die "zip failed"

  # tools.json is the launcher's pointer, the way release.json is for packages:
  # it survives the file name changing, which ours does on every build because
  # it carries the sha. Merged, not overwritten -- a second tool added later
  # must not be dropped by rebuilding this one.
  python - "$dst/tools.json" "${fwOut}_$sha$dirty.zip" "$fwTool" <<'PY' || die "tools.json failed"
import json,os,sys
p, f, name = sys.argv[1], sys.argv[2], sys.argv[3]
try:
    with open(p, encoding='utf-8') as fh: doc = json.load(fh)
except Exception:
    doc = {}
tools = [t for t in doc.get('tools', []) if t.get('name') != name]
tools.append({'name': name, 'file': f})
doc['tools'] = tools
with open(p, 'w', encoding='utf-8') as fh:
    json.dump(doc, fh, indent=2, ensure_ascii=False); fh.write(chr(10))
print('tools.json ->', name, '=', f)
PY

  ok "firmware bundle: $zip"
  say "  git $sha$dirty, built $built"
  say "  $(du -h "$zip" | cut -f1) -- esptool.exe included, no Python needed on the target"
  warn "this is NOT in the app package; copy it to the machine that needs it"
}

# ---------------------------------------------------- a version from scratch --
#
# EVERY RELEASE WAS INHERITING THE LAST ONE.
#
# The way a version directory got made was `cp -r <previous> <next>`, and then
# install_core replaced exactly two files in it: visSele.exe and inspd_log.exe.
# Everything else in Core/ -- the 36 mingw DLLs, the camera runtimes,
# addr2line.exe -- was whatever the FIRST version directory happened to contain,
# carried forward by copy ever since. So "the shipped core" was an accumulation,
# not a build output, and nothing would have told anyone if a DLL had gone stale
# three releases ago.
#
# It also carried whatever else was lying in the old directory. rc12 arrived
# with a tools/ folder copied out of rc11 -- 7 MB of flasher inside every app
# package, which is the one thing the tools mechanism exists to avoid -- and it
# was caught by hand, which is not a mechanism.
#
# This builds the directory from the build outputs and nothing else. The
# previous version is not read, not copied, and does not need to exist.
# ------------------------------------------------------- shipped symbols --
#
# SYMBOLS TRAVEL WITH THE BUILD, ENCRYPTED.
#
# They have to travel, and the reason is not convenience. A dump's addresses
# resolve against exactly ONE binary, and the two ways of getting that binary
# back later both fail: an archive on one bench does not outlive the bench, and
# rebuilding from the commit does not reproduce it -- the toolchain moves,
# ccache changes what is compiled, the build path is baked into the debug info,
# and addr2line against the wrong build DOES NOT FAIL. It answers plausibly and
# wrongly. So the symbols ride along with the machine they describe, and a
# crash that comes back is self-contained.
#
# Encrypted, because a .debug names every function and a source map rebuilds
# the original JSX close to verbatim, and neither belongs on a customer's
# machine in the clear.
#
# COMPRESSED FIRST. Ciphertext does not compress, so encrypting before zipping
# would turn 5.5 MB of every delta into 21.5 MB. gzip then encrypt keeps it
# exactly the size it is today.
SYM_KEY="scripts/dist/symbols.key"

sym_encrypt() {   # <src> <dest.gz.enc>
  [[ -f "$SYM_KEY" ]] || die "no $SYM_KEY -- see scripts/dist/README.symbols.md"
  gzip -c "$1" | openssl enc -aes-256-cbc -pbkdf2 -md sha256       -pass "file:$SYM_KEY" -out "$2"     || die "could not encrypt $(basename "$1")"
}

sym_decrypt() {   # <src.gz.enc> <dest>
  [[ -f "$SYM_KEY" ]] || die "no $SYM_KEY -- see scripts/dist/README.symbols.md"
  openssl enc -d -aes-256-cbc -pbkdf2 -md sha256       -pass "file:$SYM_KEY" -in "$1" | gzip -dc > "$2"     || die "could not decrypt $(basename "$1")"
}

step_symbols_decrypt() {
  local what="${1:-}"
  [[ -n "$what" ]] || die "which? ./dev.sh symbols_decrypt 2.0.0-rc21 | <file.gz.enc>"
  local n=0 f out
  if [[ -f "$what" ]]; then
    out="${what%.gz.enc}"
    sym_decrypt "$what" "$out"; ok "$out"
    return 0
  fi
  local src="export_v2/app/$what/symbols"
  [[ -d "$src" ]] || die "no $src -- is $what assembled?"
  local dest="export_v2/symbols/$what"
  mkdir -p "$dest"
  while IFS= read -r f; do
    out="$dest/$(basename "${f%.gz.enc}")"
    sym_decrypt "$f" "$out"
    say "  $(basename "$out")  $(du -h "$out" | cut -f1)"
    n=$((n + 1))
  done < <(find "$src" -name '*.gz.enc')
  ok "decrypted $n symbol file(s) into $dest"
}

step_assemble() {
  local ver="${1:-}"
  [[ -n "$ver" ]] || die "which version? ./dev.sh assemble 2.0.0-rc13"
  [[ "$ver" == */* || "$ver" == .* ]] && die "bad version name: $ver"

  [[ -f "$WEBUI_SRC/dist/index.html" ]] || die "no WebUI build -- ./dev.sh web first"
  local cw="InspectionCore/dist/win"
  [[ -f "$cw/visSele.exe" ]] || die "no core build in $cw -- ./dev.sh core full first"
  [[ -f "$cw/.dev_fast_build" ]] && die "$cw holds a FAST build -- ./dev.sh core full before a release"

  local dest="export_v2/app/$ver"
  # Where the symbols go instead of onto the machine. Kept per VERSION, because
  # addr2line against another build does not fail -- it answers plausibly and
  # wrongly -- and a dump now names its build in its filename.
  local symdir="export_v2/symbols/$ver"
  local symn=0
  rm -rf "$symdir"
  say "assembling $dest from the build outputs (not from a previous version)"
  rm -rf "$dest"
  mkdir -p "$dest/Core" "$dest/scripts" || die "could not create $dest"

  # Core: the whole bundle, minus the things that are tools for us rather than
  # parts of the product. A named exclusion list, because the default has to be
  # "ship what the build produced" -- the opposite default is how Core/ drifted
  # in the first place.
  local skipped=0
  local f base
  for f in "$cw"/*; do
    base="$(basename "$f")"
    case "$base" in
      # *.log: `core full` crashes the freshly built core on purpose to prove
      # the dump path, with no chdir=, so that run's log lands in dist/win
      # beside the binaries -- and was copied into every package as
      # Core/insp.log, putting this bench's own log (paths, a deliberate
      # crash) on every customer machine. crashlog was already excluded for
      # the same reason; the log it wrote next to it was not.
      sbm_bench*.exe|sbm_scale_probe.exe|.dev_fast_build|crashlog|*.log)
        skipped=$((skipped + 1)); continue ;;
      # DEBUG SYMBOLS DO NOT GO TO A CUSTOMER'S MACHINE.
      #
      # They used to, and they earned their place: the drainer finds
      # visSele.exe.debug beside inspd_log.exe and feeds it to addr2line, which
      # is why a machine's own crash_<utc>.dump carries function names instead
      # of bare addresses (inspd_log_main.cpp, a2l_symbol_file).
      #
      # The field does not read those. Crashes come back here to be analysed,
      # and here is where the symbols now live -- see the archive below. What
      # shipping them actually bought was 2.1 MB of EVERY delta and a map of
      # the code on every machine we install on.
      #
      # Nothing breaks without them: a2l_symbol_file falls back to the stripped
      # visSele.exe, so the .dump still lists frames, as addresses. The .dmp is
      # unaffected -- it never needed symbols to be WRITTEN, only to be read,
      # and reading it was always going to happen here.
      *.debug)
        mkdir -p "$symdir" "$dest/symbols" || die "could not create the symbol dirs"
        cp "$f" "$symdir/" || die "could not archive $base"
        sym_encrypt "$f" "$dest/symbols/$base.gz.enc"
        symn=$((symn + 1)); continue ;;
    esac
    cp -r "$f" "$dest/Core/" || die "could not copy $base"
  done
  say "  Core: $(ls "$dest/Core" | wc -l) files from $cw ($skipped bench/dev artefacts left out)"

  cp -r "$WEBUI_SRC/dist" "$dest/WebUI" || die "could not copy the WebUI"
  # AND NEITHER DOES THE SOURCE MAP, for the same reason and more of it.
  #
  # index-*.js.map was the single largest file in every delta -- 3.45 MB
  # compressed of an 8.72 MB delta, larger than the core's symbols -- and a
  # source map does not merely name things: it reconstructs the original JSX
  # close to verbatim. It is read only when devtools is open, which on a
  # production machine is us, here, after the fact.
  while IFS= read -r m; do
    [[ -e "$m" ]] || continue
    mkdir -p "$symdir/WebUI" "$dest/symbols" || die "could not create the symbol dirs"
    sym_encrypt "$m" "$dest/symbols/$(basename "$m").gz.enc"
    mv "$m" "$symdir/WebUI/" || die "could not archive $(basename "$m")"
    symn=$((symn + 1))
  done < <(find "$dest/WebUI" -name '*.map' 2>/dev/null)
  cp scripts/boot.js "$dest/scripts/boot.js" || die "no scripts/boot.js in the repo"
  # info.json carries WHAT THIS IS, not just its name.
  #
  # It held one field -- the version string -- so a machine in the field could
  # not say which commit it was running, and nobody could tell a release from a
  # rebuild of the same number. The provenance half is written by the build,
  # because a hand-maintained version line is wrong eventually (FLASH.md proved
  # that one already).
  #
  # The whole release log travels with it, not just this version's entry. A
  # machine that skips releases -- rc9 straight to rc13 -- needs the notes for
  # everything in between, and it cannot ask for packages it never received.
  python - "$dest/info.json" "$ver" <<'INFOJSON' || die "info.json failed"
import json, subprocess, sys, datetime, io
out, ver = sys.argv[1], sys.argv[2]
def git(*a):
    try: return subprocess.check_output(('git',)+a, text=True).strip()
    except Exception: return None
doc = {
    'version': ver,
    'commit': git('rev-parse', '--short=12', 'HEAD'),
    'branch': git('rev-parse', '--abbrev-ref', 'HEAD'),
    # Uncommitted changes anywhere in the tree at build time. A release built
    # dirty is not reproducible from its commit, and that is worth knowing on
    # the machine rather than guessing at it later.
    'dirty': bool(git('status', '--porcelain')),
    'builtAt': datetime.datetime.now(datetime.timezone.utc)
                 .isoformat(timespec='seconds').replace('+00:00', 'Z'),
}
try:
    with io.open('release_log.json', encoding='utf-8') as fh:
        doc['releases'] = json.load(fh).get('releases', [])
except Exception as e:
    doc['releases'] = []
    print('release_log.json not read (%s) -- shipping without notes' % e)
with io.open(out, 'w', encoding='utf-8', newline=chr(10)) as fh:
    json.dump(doc, fh, indent=2, ensure_ascii=False); fh.write(chr(10))
print('info.json: %s %s%s, %d release entries'
      % (ver, doc['commit'], ' (dirty)' if doc['dirty'] else '', len(doc['releases'])))
INFOJSON

  # Point at it, so install/up/pack all mean this one.
  printf '{\n  "version": "%s",\n  "selectedAt": "%s"\n}\n' \
    "$ver" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > export_v2/app/current.json

  # VERSION and APP_DIR were read from current.json when this script started,
  # so the steps after this one -- pack above all -- would still be pointing at
  # whatever was current before, or at the 2.0.0-rc2 fallback on a machine with
  # no current.json at all. Writing the file is not enough; this process has to
  # be told too.
  VERSION="$ver"
  APP_DIR="export_v2/app/$ver"
  CORE_DEV_MARK="$APP_DIR/Core/.dev_fast_build"

  # SAID OUT LOUD, because a thing that silently does not ship is a thing
  # somebody will look for on a machine at 2am.
  if [[ "$symn" -gt 0 ]]; then
    say "  symbols: $symn file(s) -> $dest/symbols/ (encrypted, $(du -sh "$dest/symbols" | cut -f1))"
    say "           plaintext archived here too: $symdir"
    say "           ./dev.sh symbols_decrypt $ver"
  fi
  ok "assembled $ver -- Core, WebUI, scripts/boot.js, info.json"
}

# EVERYTHING A RELEASE IS, in one command and one order.
#
# The order is not a preference. A full core (never the fast path) has to exist
# before the directory is assembled from it; the directory has to exist before
# it can be packed; and the launcher has to be packaged before pack copies it
# in, or the package carries the previous launcher without saying so.
#
# All four outputs, not just the app package. The argument for leaving the
# launcher and the data set out is that they rarely change -- but "rarely
# changes" is exactly the thing that goes stale unnoticed, and it is how the
# packaged launcher came to be two months older than everything beside it and
# the data bundle came to list a file that no longer exists. A minute of build
# time is a bad trade against a release nobody can account for.
step_release() {
  local ver="${1:-}"
  [[ -n "$ver" ]] || die "which version? ./dev.sh release 2.0.0-rc13 [--delta-from X.zip]"
  shift || true
  # WHAT WAS COMPILED AND WHAT GETS STAMPED MUST BE THE SAME COMMIT.
  #
  # The binaries are built here, at the top; info.json is written minutes
  # later by step_assemble, from HEAD at THAT moment. Nothing connected the
  # two, so an edit or a commit made while the build ran produced a package
  # whose stated commit is not the one its code came from.
  #
  # Twice in one day (CT 2026-12-08): once editing firmware mid-build, which
  # marked a release dirty and cost a rebuild; once writing a document, which
  # landed as a commit between the compile and the stamp and did NOT get
  # caught, because docs do not change the binary -- this time. The version
  # that catches only the expensive case is the version that teaches nothing.
  #
  # Checked just before the stamp rather than at the end: the build outputs
  # are all present by then, so recovering is `./dev.sh assemble` + `pack`,
  # not another full compile.
  local head_at_start; head_at_start="$(git rev-parse HEAD 2>/dev/null)"
  local dirty_at_start; dirty_at_start="$(git status --porcelain 2>/dev/null | wc -l)"

  step_web
  step_core full
  # NO step_launcher_build HERE.
  #
  # It ran on every release and contributed nothing to one: an update package
  # carries the launcher's JavaScript, which `pack --with-launcher` copies
  # straight from UI/Launcher/, and it CANNOT carry the Electron binary --
  # Windows will not overwrite a running image and the launcher is the
  # process doing the installing. electron-packager's 518 MB output feeds
  # exactly one thing, the dist pack for a machine that has never had it, so
  # that is where it is built (see step_dist). Pointed out by the operator
  # after a release was killed for memory on this 8 GB bench (2026-12-08).

  local head_now; head_now="$(git rev-parse HEAD 2>/dev/null)"
  local dirty_now; dirty_now="$(git status --porcelain 2>/dev/null | wc -l)"
  if [[ "$head_now" != "$head_at_start" ]]; then
    die "the tree moved while this built -- HEAD was ${head_at_start:0:12}, it is now ${head_now:0:12}.
    The binaries are from the first; info.json would claim the second.
    Nothing is lost: the build outputs are on disk. Decide which commit this
    release IS, check it out, and run:
        ./dev.sh assemble $ver && ./dev.sh pack $ver --with-launcher"
  fi
  if [[ "$dirty_now" != "$dirty_at_start" ]]; then
    warn "the working tree changed while this built ($dirty_at_start -> $dirty_now uncommitted)"
    warn "info.json's dirty flag describes the tree NOW, not the one that compiled"
  fi

  step_assemble "$ver"
  step_data_bundle
  step_pack "$ver" --with-launcher "$@"
  echo
  ok "release $ver"
  say "  app      $(ls -la "InspectionCore/Core0_1/data/sync/DEV/X2Updates/update_${ver}_win.zip" 2>/dev/null | awk '{print $5}') bytes"
  say "  launcher export_v2/launcher"
  say "  data     export_v2/data_minimal.zip"
  warn "the firmware bundles are separate: ./dev.sh fw_bundle all"
}


# ------------------------------------------- everything a new machine needs --
#
# A RELEASE IS NOT AN INSTALLER.
#
# `release` builds the three things a machine runs, and deliberately leaves
# them in three places, because they have three different owners:
#
#   the launcher    software, but it can NEVER travel in an update package --
#                   Windows will not overwrite a running image and the launcher
#                   is the process doing the installing
#   a version       software, and the update package installs it
#   data/           THE MACHINE'S. Calibration, recipes, snapshots. The
#                   launcher never creates, copies or seeds it.
#
# That separation is right, and it is also why there was no answer to "how do I
# put this on a machine that has never had it" except a list of manual steps
# somebody had to remember. This makes the list into a folder.
#
# It does NOT collapse the three into one directory -- the layout it produces
# keeps appRoot and the working directory as siblings, because appRoot is the
# only place the launcher deletes from.
step_dist() {
  local ver="" build=0
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --build) build=1 ;;
      -*) die "dist: unknown option $1" ;;
      *) [[ -z "$ver" ]] && ver="$1" || die "dist: one version, please" ;;
    esac
    shift
  done
  # Same default as pack: the version the launcher is actually running.
  ver="${ver:-$VERSION}"
  [[ "$ver" == */* || "$ver" == .* ]] && die "bad version name: $ver"

  # PACKAGING, NOT BUILDING -- and that is deliberate.
  #
  # dist is the same KIND of step as pack: it wraps up what a release
  # produced. Building by default would make the shortest possible command,
  # `./dev.sh dist`, resolve to the running version and then have assemble
  # `rm -rf` that version's directory out from under the launcher. The
  # convenient spelling must not be the dangerous one.
  #
  # So it checks instead, and names what is missing. --build is release
  # followed by this, for when that is what you meant.
  if [[ "$build" == 1 ]]; then
    step_release "$ver"
    # release no longer packages the Electron shell; dist is the one thing
    # that ships it, so dist builds it.
    step_launcher_build
  else
    say "packaging $ver from what is on disk (--build to build it first)"
  fi

  # The full package, wherever it ended up. pack writes it to X2Updates/ and it
  # is moved into INSP/ by hand, so look in both rather than being clever.
  local pkg="" cand
  for cand in "InspectionCore/Core0_1/data/sync/DEV/X2Updates/INSP/update_${ver}_win.zip" \
              "InspectionCore/Core0_1/data/sync/DEV/X2Updates/update_${ver}_win.zip"; do
    [[ -f "$cand" ]] && { pkg="$cand"; break; }
  done
  [[ -n "$pkg" ]] || die "no full package for $ver -- ./dev.sh release $ver (a delta cannot install a bare machine)"

  local lnk="export_v2/launcher"
  [[ -d "$lnk" ]] || die "no packaged launcher in $lnk -- ./dev.sh launcher_build"
  [[ -f "export_v2/data_minimal.zip" ]] || die "no data bundle -- ./dev.sh data_bundle"

  # The package says what it is; the version in the filename is just a filename.
  local pkgver
  pkgver="$(python - "$pkg" <<'PY'
import json, sys, zipfile
try: print(json.loads(zipfile.ZipFile(sys.argv[1]).read('info.json'))['version'])
except Exception as e: print('')
PY
)"
  [[ "$pkgver" == "$ver" ]] || die "$pkg says it is '$pkgver', not '$ver'"

  local stage="export_v2/dist/visSele_${ver}_win"
  say "staging $stage"
  rm -rf "$stage"
  mkdir -p "$stage/launcher" "$stage/update_source" "$stage/data" || die "could not create $stage"

  cp -r "$lnk"/* "$stage/launcher/"            || die "could not copy the launcher"
  cp "$pkg" "$stage/update_source/"            || die "could not copy $pkg"
  cp "export_v2/data_minimal.zip" "$stage/data/" || die "could not copy the data bundle"
  cp "scripts/dist/install.ps1" "$stage/"      || die "scripts/dist/install.ps1 missing"

  # release.json so the launcher offers this package without being asked.
  printf '{\n  "version": "%s",\n  "file": "update_%s_win.zip"\n}\n' "$ver" "$ver" \
    > "$stage/update_source/release.json"

  # The firmware flashers, when they have been built. They are NOT part of the
  # application and never ride in its package -- but a machine whose board has
  # to be reflashed should not need a second delivery, and the launcher already
  # knows how to run them from the update folder.
  #
  # AND EVERY ONE OF THEM IS CHECKED FOR THE MODE THAT BRICKS THE BOARD.
  #
  # The ESP32 ROM reads the bootloader in DIO whatever the bootloader file is
  # called, so a merged image whose header says QIO does not boot -- that is
  # how a uInsp board was bricked once already. The header byte is right there
  # at 0x1000+2, so there is no reason to ship on trust: a bundle that is not
  # DIO is left out, by name, loudly. Shipping a flasher that destroys the
  # thing it is meant to repair is worse than shipping no flasher.
  #
  # tools.json is then REBUILT from what was actually copied. Carrying the
  # original would have it name a file that is not there -- which is exactly
  # what it did on the first run of this: it offered "SLID-flash" pointing at
  # a QIO bundle.
  local fwsrc="InspectionCore/Core0_1/data/sync/DEV/X2Updates/INSP"
  local fwn=0 fwskip=0 f mode
  for f in "$fwsrc"/fw_*.zip; do
    [[ -e "$f" ]] || continue
    mode="$(python - "$f" <<'PY'
import sys, zipfile
MODE = {0: 'QIO', 1: 'QOUT', 2: 'DIO', 3: 'DOUT'}
try:
    z = zipfile.ZipFile(sys.argv[1])
    n = [x for x in z.namelist() if x.endswith('/merged_flash.bin')][0]
    b = z.read(n)[0x1000:0x1003]          # the bootloader's image header
    print(MODE.get(b[2], 'bad-header') if b[0] == 0xE9 else 'no-image')
except Exception as e:
    print('unreadable')
PY
)"
    if [[ "$mode" != "DIO" ]]; then
      warn "LEFT OUT $(basename "$f") -- flash mode is $mode, not DIO; this image does not boot"
      fwskip=$((fwskip + 1)); continue
    fi
    cp "$f" "$stage/update_source/" && fwn=$((fwn + 1))
  done
  if [[ "$fwn" -gt 0 ]]; then
    python - "$stage/update_source" > "$stage/update_source/tools.json" <<'PY' || die "tools.json failed"
import json, os, re, sys
d = sys.argv[1]
tools = []
for f in sorted(os.listdir(d)):
    m = re.match(r'fw_(.+?)_[0-9a-f]{12}\.zip$', f)
    if m: tools.append({'name': m.group(1) + '-flash', 'file': f})
print(json.dumps({'tools': tools}, indent=2))
PY
  fi
  [[ "$fwskip" -gt 0 ]] && warn "$fwskip firmware bundle(s) refused -- rebuild them with ./dev.sh fw_bundle"

  local sha built
  sha="$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
  git diff --quiet 2>/dev/null && git diff --cached --quiet 2>/dev/null || sha="$sha (dirty)"
  built="$(date '+%Y-%m-%d %H:%M')"
  sed -e "s/@VER@/$ver/g" -e "s/@SHA@/$sha/" -e "s/@BUILT@/$built/" \
      "scripts/dist/INSTALL.md.in" > "$stage/INSTALL.md" \
    || die "INSTALL.md template missing (scripts/dist/INSTALL.md.in)"

  local out="export_v2/dist/visSele_${ver}_win.zip"
  rm -f "$out"
  say "zipping -- the launcher alone is $(du -sh "$stage/launcher" | cut -f1), so this takes a few minutes"
  python - "$(pwd)/$out" "$stage" "visSele_${ver}_win" <<'PY' || die "zip failed"
import os, sys, zipfile
out, stage, top = sys.argv[1], sys.argv[2], sys.argv[3]
n = 0
z = zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=6)
for root, dirs, files in os.walk(stage):
    for f in files:
        full = os.path.join(root, f)
        rel = os.path.relpath(full, stage).replace(os.sep, '/')
        z.write(full, top + '/' + rel)
        n += 1
z.close()
print('  %d files' % n)
PY
  ok "distribution: $out"
  say "  $(du -h "$out" | cut -f1) -- launcher + full package + data + install.ps1"
  say "  staged copy kept at $stage (copy that to a USB stick instead, if you prefer)"
  [[ "$fwn" -gt 0 ]] && say "  $fwn firmware bundle(s) included"
  warn "it carries NO machine_setting.json and NO test recipe -- see INSTALL.md"
}


# ------------------------------------------------- the launcher, from source --
#
# THE SAME INHERITANCE, ONE LAYER DOWN.
#
# step_launcher copies main.js/preload.js/shell/src/tools INTO an already
# packaged Electron app. That shell -- the electron binaries, the ICU data, the
# version of Chromium this product actually runs -- was packaged once, long ago,
# and has been inherited by copy ever since. Updating the `electron` devDep
# would have changed nothing on disk, and nothing would have said so.
#
# This runs electron-packager, so the shell is built from package.json like
# everything else.
step_launcher_build() {
  local dest="export_v2/launcher"
  [[ -d "$LAUNCHER_SRC/node_modules" ]] || die "no $LAUNCHER_SRC/node_modules -- npm install there first"
  say "packaging the launcher from $LAUNCHER_SRC (electron-packager)"
  rm -rf "$dest"
  mkdir -p "$dest"
  # WHOSE PRODUCT THIS IS, in the place Windows shows it.
  #
  # electron-packager takes CompanyName from package.json author, but leaves
  # LegalCopyright at Electron own default -- so the shipped exe properties
  # read "Copyright (C) 2015 GitHub, Inc.", which is both wrong and the kind
  # of wrong a customer notices before we do.
  #
  # No year in the copyright, deliberately: a year has to be maintained and a
  # stale one is worse than none. The build already carries its date in
  # info.json and in the version directory name.
  ( cd "$LAUNCHER_SRC" && ./node_modules/.bin/electron-packager . \
      --overwrite --platform=win32 --arch=x64 --prune=true \
      --icon=icon/icon.ico \
      --app-copyright="Copyright (C) Xception.tech" \
      --win32metadata.CompanyName="Xception.tech" \
      --out "$(cd "$OLDPWD" && pwd)/$dest" ) >/dev/null \
    || die "electron-packager failed"
  [[ -f "$LAUNCHER" ]] || die "packaged, but $LAUNCHER is not there -- did the product name change?"
  ok "launcher packaged: $LAUNCHER"
}

# ------------------------------------------------------ the minimal data set --
#
# From data_minimal.list in the repo, so what is in it is reviewable in a diff
# rather than discoverable by unpacking a tarball somebody made in August.
step_data_bundle() {
  local out="export_v2/data_minimal.zip"
  local list="data_minimal.list"
  [[ -f "$list" ]] || die "no $list"
  mkdir -p export_v2
  rm -f "$out"
  local missing=0 n=0 rel
  while IFS= read -r rel; do
    rel="${rel%%#*}"; rel="$(echo "$rel" | tr -d '[:space:]')"
    [[ -z "$rel" ]] && continue
    if [[ ! -f "$CORE_DATA_ROOT/$rel" ]]; then
      warn "  missing: $rel"; missing=$((missing + 1)); continue
    fi
    n=$((n + 1))
  done < "$list"
  [[ "$missing" -eq 0 ]] || die "$missing file(s) in $list are not on disk -- fix the list or the data"

  python - "$(pwd)/$out" "$CORE_DATA_ROOT" "$list" <<'PY' || die "data bundle failed"
import io, os, sys, zipfile
out, root, lst = sys.argv[1], sys.argv[2], sys.argv[3]
rels = []
for line in io.open(lst, encoding='utf-8'):
    line = line.split('#', 1)[0].strip()
    if line: rels.append(line)
z = zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED)
for r in rels: z.write(os.path.join(root, r), r)
z.close()
print('data_minimal.zip: %d files' % len(rels))
PY
  ok "minimal data: $out ($n files from $CORE_DATA_ROOT)"
}

# --------------------------------------------------------- the dev server --
#
# The launcher already knows how to do this: INSP_UI_DEV_URL points the Electron
# window at Vite instead of at the bundle on disk (scripts/boot.js). React
# Refresh then re-mounts the touched component WITHOUT reloading the page, so
# the Redux store and the WS connection to the core survive the edit -- the
# session stays where it was instead of needing the whole bring-up again.

dev_server_pid() {
  [[ -f "$DEV_PID" ]] || return 1
  local pid; pid="$(cat "$DEV_PID" 2>/dev/null)"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && { echo "$pid"; return 0; }
  rm -f "$DEV_PID"; return 1
}

start_dev_server() {
  if dev_server_pid >/dev/null; then ok "dev server already up ($DEV_URL)"; return 0; fi
  say "starting Vite on $DEV_URL ${DIM}(log: $DEV_LOG)${N}"
  ( cd "$WEBUI_SRC" && nohup npm run dev >"$ROOT/$DEV_LOG" 2>&1 & echo $! > "$ROOT/$DEV_PID" )
  # strictPort is set, so "ready" and "port in use" are the only two outcomes
  # and both are decidable from the log rather than from a fixed sleep.
  local i
  for i in $(seq 1 60); do
    grep -qi "ready in\|Local:" "$DEV_LOG" 2>/dev/null && { ok "dev server up"; return 0; }
    grep -qi "is in use\|EADDRINUSE" "$DEV_LOG" 2>/dev/null && die "port $DEV_PORT is taken -- './dev.sh down_dev_server', or find what is on it"
    dev_server_pid >/dev/null || { tail -20 "$DEV_LOG"; die "vite exited -- see $DEV_LOG"; }
    sleep 1
  done
  warn "vite did not say it was ready in 60s; carrying on -- see $DEV_LOG"
}

step_down_dev_server() {
  local pid
  if pid="$(dev_server_pid)"; then
    # The npm wrapper is the parent; kill the tree or vite keeps the port.
    powershell.exe -NoProfile -Command "taskkill /PID $pid /T /F" >/dev/null 2>&1
    kill -9 "$pid" 2>/dev/null
    rm -f "$DEV_PID"
    ok "dev server stopped ($pid)"
  else
    ok "dev server not running"
  fi
}

step_up_dev_server() {
  start_dev_server
  # The launcher code goes with it. Without this, "edit and restart" quietly
  # meant "the new WebUI against the launcher that was packaged weeks ago".
  step_launcher
  [[ -f "$LAUNCHER" ]] || die "launcher not found at $LAUNCHER"
  stop_launcher_quiet
  say "starting the launcher against $DEV_URL"
  # Passed in the environment, not baked into the app: a production machine
  # must not be able to end up pointing at a dev server because a variable was
  # left behind somewhere. The launcher only accepts loopback URLs.
  INSP_UI_DEV_URL="$DEV_URL" nohup "$LAUNCHER" >/dev/null 2>&1 &
  disown 2>/dev/null || true
  sleep 6
  step_status
  echo "   ${DIM}edit UI/WebUI/src/** and the window updates in place (no rebuild, no restart)${N}"
}

# ------------------------------------------------------------- the launcher --

launcher_pids() {
  powershell.exe -NoProfile -Command \
    "(Get-Process | Where-Object { \$_.ProcessName -match 'Xception|visSele' } | ForEach-Object { \$_.Id }) -join ' '" \
    2>/dev/null | tr -d '\r'
}

stop_launcher_quiet() {
  local pids; pids="$(launcher_pids)"
  [[ -z "$pids" ]] && return 0
  powershell.exe -NoProfile -Command \
    "Get-Process | Where-Object { \$_.ProcessName -match 'Xception|visSele' } | Stop-Process -Force -ErrorAction SilentlyContinue" \
    >/dev/null 2>&1
  sleep 2
}

step_down() {
  step_down_dev_server
  local pids; pids="$(launcher_pids)"
  if [[ -z "$pids" ]]; then ok "not running"; return 0; fi
  stop_launcher_quiet
  ok "stopped ($pids)"
}

step_up() {
  # --shell: stay on the launcher's first page instead of starting the machine.
  # Everything that page offers -- versions, update packages, tools -- is only
  # reachable before showApp() replaces the renderer about three seconds in.
  local shellArg=""
  [[ "${1:-}" == "--shell" || "${1:-}" == "shell" ]] && shellArg="-ArgumentList '--shell'"
  [[ -f "$LAUNCHER" ]] || die "launcher not found at $LAUNCHER"
  # The launcher code goes with it, exactly as up_dev_server already did.
  # Leaving it out here meant the two ways of starting the app disagreed about
  # which launcher they ran: up_dev_server picked up an edit to UI/Launcher and
  # plain `up` silently ran whatever was packaged, so a launcher change tested
  # fine and then vanished the next time somebody started it the other way.
  step_launcher
  stop_launcher_quiet
  powershell.exe -NoProfile -Command "Start-Process -FilePath '$(cygpath -w "$LAUNCHER" 2>/dev/null || echo "$LAUNCHER")' $shellArg" \
    >/dev/null 2>&1 || die "could not start the launcher"
  sleep 6
  step_status
}

step_status() {
  echo "   version   $VERSION   ${DIM}($APP_DIR)${N}"
  echo "   branch    $(git rev-parse --abbrev-ref HEAD)  $(git rev-parse --short=8 HEAD)"
  local installed built
  installed=$(date -r "$APP_DIR/WebUI/index.html" '+%m-%d %H:%M' 2>/dev/null || echo 'none')
  built=$(date -r "$WEBUI_SRC/dist/index.html" '+%m-%d %H:%M' 2>/dev/null || echo 'none')
  echo "   WebUI     built $built   installed $installed"
  if dev_server_pid >/dev/null; then
    echo "   dev srv   ${G}$DEV_URL${N} (pid $(dev_server_pid))  ${DIM}$DEV_LOG${N}"
  else
    echo "   dev srv   ${DIM}not running${N}"
  fi
  local pids; pids="$(launcher_pids)"
  if [[ -n "$pids" ]]; then
    powershell.exe -NoProfile -Command \
      "Get-Process | Where-Object { \$_.ProcessName -match 'Xception|visSele' } | ForEach-Object { '   running   ' + \$_.ProcessName + ' (' + \$_.Id + ')' }" \
      2>/dev/null | tr -d '\r'
  else
    echo "   running   ${DIM}nothing${N}"
  fi
}

# -------------------------------------------------------------------- help --

usage() {
  cat <<EOF
${B}dev.sh${N} -- build, install and run visSele

  ${B}Everyday loop${N}   change some WebUI code, then:

      ./dev.sh ship            build the WebUI, install it, restart the app
      ./dev.sh ship --keep     ... but leave the running app alone

  ${B}One layer at a time${N}

      ./dev.sh web             build the WebUI only            ${DIM}~35s${N}
      ./dev.sh install         copy the last build into the app  ${DIM}instant${N}
      ./dev.sh core            build InspectionCore + install it ${DIM}~25s${N}
      ./dev.sh core full       ... and strip, bundle and self-test ${DIM}~50s${N}
      ./dev.sh flash_uinspesp32 [COM3]
                               flash the uInsp ESP32             ${DIM}~35s${N}
      ./dev.sh overlay [sha]   bare Core+WebUI zip, unzip by hand ${DIM}~5s${N}
      ./dev.sh pack [version] [--with-launcher] [--delta-from OLD.zip]
                               a VERIFIED update package into X2Updates ${DIM}~1min${N}
                               (info.json + boot.js + per-file SHA256; this is
                                what the launcher's updater will accept)
                               --delta-from carries only what changed ${DIM}~4 MB${N}
      ./dev.sh launcher_restore [timestamp]
                               list, or put back, a launcher the postinstall
                               replaced
      ./dev.sh launcher        copy UI/Launcher into the packaged app instant
                               (up and up_dev_server both do this for you now;
                                this is for copying it without a restart)

  ${B}The app${N}

      ./dev.sh up              (re)start the launcher on the INSTALLED build
                               ${R}a WebUI edit is NOT in it until you build and
                               install it${N} -- ./dev.sh web && ./dev.sh install,
                               or just ./dev.sh ship
      ./dev.sh up_dev_server   (re)start it against Vite -- a WebUI edit then
                               appears in the running window with no rebuild,
                               no restart, and the session left where it was
      ./dev.sh down_dev_server stop Vite (leave the app running)
      ./dev.sh down            stop both
      ./dev.sh status          what is built, what is installed, what runs

  ${B}Everything${N}

      ./dev.sh all             core + web + install + overlay + up  ${DIM}~2min${N}

  ${B}Shipping${N}   these were missing from this help for three releases; the
               commands existed, only the help did not.

      ./dev.sh release [version]
                               THE ONE TO USE. core full + web, then
                               assemble, data_bundle and a full package into
                               X2Updates. Does NOT repackage the Electron
                               shell -- no update can carry it    ${DIM}~3min${N}
      ./dev.sh dist [version] [--build]
                               everything a machine that has NEVER had it
                               needs, in one zip: the launcher, a full
                               package, the minimal data and install.ps1.
                               Packages what is on disk -- version defaults
                               to the installed one, like pack. --build runs
                               release AND launcher_build first.   ${DIM}~1min${N}
      ./dev.sh assemble [version]
                               build export_v2/app/<version> FROM THE BUILD
                               OUTPUTS -- never by copying the last version ${DIM}~90s${N}
      ./dev.sh launcher_build  repackage the Electron shell itself from
                               package.json (electron-packager)    ${DIM}~20s${N}
      ./dev.sh data_bundle     export_v2/data_minimal.zip, from the paths in
                               data_minimal.list                  ${DIM}instant${N}
      ./dev.sh fw_bundle [uinsp|slid|all]
                               a firmware flasher a bare machine can run --
                               esptool included, no Python needed   ${DIM}~40s${N}

  ${B}Options${N}

      -j N        parallel jobs for the core build (default $CORE_JOBS on this box;
                  4 has been OOM-killed here with the launcher open)
      --keep      do not touch the running launcher
      -h          this text

  ${B}Notes${N}

    * ${B}core${N} and ${B}flash_uinspesp32${N} stop the launcher first, and they have to: a running
      visSele.exe locks the build output, and it holds the serial port open.
    * ${B}core${N} installs what it built into the app -- so ${B}core${N} then ${B}up${N} runs the
      core you just compiled. It used to build into dist/win and stop there,
      which meant ${B}up${N} quietly kept running the previous one.
    * ${B}core${N} skips packaging (22s of stripping, symbol archiving, copying 36
      unchanged DLLs and crash-testing the result) and installs the unstripped
      exe. ${B}core full${N} does all of it and is what ${B}all${N} and any shipped
      overlay use; ${B}overlay${N} refuses to run on top of a fast build.
    * The installed app is read from export_v2/app/current.json -- currently
      ${B}$VERSION${N}. Switch versions there, not here.
    * ${B}up_dev_server${N} is the one to use while working on the UI. It only
      changes where the window loads its files from -- the core, the machine
      and the data are the same ones ${B}up${N} uses, so what you see is real.
      ${B}up${N} puts it back on the installed bundle.
    * ${R}SWITCHING FROM up_dev_server BACK TO up LOSES EVERY UNBUILT UI EDIT${N},
      and it does it silently: ${B}up${N} loads export_v2/app/<ver>/WebUI, which is
      whatever ${B}install${N} last put there. An afternoon of work on the dev
      server can be sitting only in src/ and in Vite's memory, and the window
      comes back looking like the morning. ${B}status${N} is the check -- it prints
      "WebUI built <t1> installed <t2>" and a t2 older than t1 is exactly this.
      Build and install before you switch, or use ${B}ship${N}, which is both.
    * ${B}pack${N} vs ${B}overlay${N}: overlay is a bare zip for a bench, unzipped over a
      version directory by hand and verified by nobody. ${B}pack${N} is the package
      the launcher itself installs -- staged, hashed file by file, and renamed
      into place only after every hash matches, so a truncated copy on a USB
      stick cannot damage the version that is running.
    * ${B}pack --delta-from X2Updates/update_<old>_win.zip${N} builds a package that
      carries only the files that differ from that one -- about 4 MB instead of
      90, because the core, its symbols and the WebUI are some 29 MB of a 238 MB
      application and the rest is vendor runtime that changes once a year.
      ${B}The second field of the version is the lib generation.${N} 2.0.4 and 2.0.7
      ship the same runtime; 2.1.0 says it changed. A delta records the
      GENERATION, not the package it was measured against, so the launcher takes
      what it did not carry from ANY 2.0.x on the machine -- one that skipped
      four updates included. So bump the second field whenever something outside
      the application changes, and the packager refuses a base from a different
      generation.
      Every reused file is hashed against the manifest before it is used, and
      then the whole assembled directory is verified again, file by file. The
      version number says where to look; it is never believed. A file that
      rotted on disk or differs between two builds of a generation is not a
      match, and the install stops with its name.
      The base is named as the previous ZIP because that zip carries the
      manifest it was verified against; nothing has to be kept on this bench.
      A machine with no version of the generation cannot use a delta, so keep a
      full package in X2Updates and point release.json at THAT.
    * ${B}pack --with-launcher${N} ships the launcher's JavaScript too. A package
      installs into export_v2/app/<version>/, and the launcher lives beside
      that tree and is what DOES the installing -- so the code rides in the
      version under launcher/ and scripts/postinstall.js copies it into
      resources/app after every file has been verified. It takes effect at the
      NEXT launcher start.
      Before replacing anything the postinstall copies what is there to
      <launcher>/launcher_backups/<timestamp>/ and refuses to install if that
      copy fails -- the backup is what makes this reversible, so there is no
      version of it without one. Five are kept. Put one back with
      ${B}./dev.sh launcher_restore${N}, which with no argument lists them.
    * ${R}THE ELECTRON BINARY AND ITS DLLs ARE NEVER IN A PACKAGE${N}. Windows will
      not let a running image be overwritten, and the launcher is the process
      doing the installing, so an Electron version change needs an out-of-band
      install. Only the JavaScript can travel this way.
    * ${B}./dev.sh launcher${N} is the bench path: it copies the JavaScript straight
      into the packaged app here, no package and no backup.
    * Nothing in this script commits, pushes or uploads anything.
EOF
}

# -------------------------------------------------------------------- main --

KEEP=0
ARGS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -j)      CORE_JOBS="$2"; shift 2;;
    --keep)  KEEP=1; shift;;
    -h|--help|help) usage; exit 0;;
    *)       ARGS+=("$1"); shift;;
  esac
done
set -- "${ARGS[@]:-}"

CMD="${1:-}"
[[ -z "$CMD" ]] && { usage; exit 0; }
shift || true

T0=$SECONDS
case "$CMD" in
  web)      timed "WebUI build" "35s" step_web ;;
  install)  step_install ;;
  # `core` is the fast path; `core full` is the deployable one.
  core)     if [[ "${1:-}" == "full" ]]; then timed "core build (full bundle)" "50s" step_core full
            else                              timed "core build" "25s" step_core; fi ;;
  overlay)  step_overlay "${1:-}" ;;
  launcher) step_launcher ;;
  # No shift: main already consumed the command, so "$@" is the arguments.
  pack)     step_pack "$@" ;;
  assemble) timed "assemble" "5s" step_assemble "${1:-}" ;;
  launcher_build) timed "launcher package" "60s" step_launcher_build ;;
  data_bundle) timed "minimal data" "5s" step_data_bundle ;;
  release)  timed "release" "3min" step_release "$@" ;;
  dist)     timed "distribution" "1min" step_dist "$@" ;;
  symbols_decrypt) step_symbols_decrypt "${1:-}" ;;
  launcher_restore) step_launcher_restore "${1:-}" ;;
  # Named for the board, not for the chip: this repo has a dozen ESP32
  # firmwares under Peripheral/ and "esp32" did not say which one.
  flash_uinspesp32) timed "uInspESP32 flash" "35s" step_flash_uinspesp32 "${1:-}" ;;
  fw_bundle) timed "firmware bundle" "40s" step_fw_bundle "${1:-}" ;;
  esp32)    die "renamed: ./dev.sh flash_uinspesp32 [COM3]" ;;
  up)       step_up "${1:-}" ;;
  up_dev_server|updev)   step_up_dev_server ;;
  down_dev_server|downdev) step_down_dev_server ;;
  down)     step_down ;;
  status)   step_status ;;
  ship)
    timed "WebUI build" "35s" step_web
    step_install
    [[ "$KEEP" == 1 ]] && { warn "launcher left alone (--keep); reload it with Ctrl+R"; } || step_up
    ;;
  all)
    timed "core build (full bundle)" "50s" step_core full
    timed "WebUI build" "35s"   step_web
    step_install
    step_overlay
    [[ "$KEEP" == 1 ]] || step_up
    ;;
  *) die "unknown command '$CMD' -- run ./dev.sh for the list" ;;
esac
printf '%stotal %ss%s\n' "$DIM" "$(( SECONDS - T0 ))" "$N"
