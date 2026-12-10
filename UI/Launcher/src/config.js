// launcher.json -- the launcher's own settings.
//
// It always lives at <userData>/launcher.json, never next to the executable.
// The old launcher wrote app_setup_info.json into app.getAppPath(), which is
// inside the packaged app directory: under Program Files that path is not
// writable, so the "choose a folder" buttons fail with EPERM on exactly the
// installs that were done properly. userData is per-user and always writable.
//
// Everything the file can hold has a working default, so a missing or corrupt
// file is not an error condition -- it is a first run.
//
// WHAT THIS FILE DOES NOT CONTAIN: anything about how an application starts.
// No executable name, no arguments, no ports, no directory layout. All of that
// comes from the application's own scripts/boot.js -- see src/boot.js.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  // How long the launcher screen stays up before the application's UI takes
  // the window, and therefore how long the three-tap setup gate is open.
  //
  // It is a FLOOR, not a delay: the core is spawned first and normally takes
  // far longer than this to answer, so on a normal boot the taps overlap with
  // a startup that was happening anyway and cost nothing. The floor exists for
  // the day the core comes up fast, when otherwise the window would be
  // whatever the machine happened to be quick at that morning.
  //
  // Set to 0 to close the gate entirely -- on a machine where the only way in
  // should be editing this file.
  splashHoldMs: 3000,

    // Start the application as soon as the launcher is up.
  //
  // True on a machine on the line: power on, inspect, no one present to press
  // anything. False is for a bench or a service visit, where the launcher IS
  // the thing you came to use and starting the core just takes the window away.
  //
  // It is NOT the answer to "an update is waiting". That case is handled on its
  // own below, because an operator who is about to be asked a question should
  // not have the screen replaced while the question is still being computed.
  autoStart: true,

  // Where installed application versions live, and the current.json that says
  // which one runs. Operator-settable: it may belong on a data drive, or be
  // shared between accounts. Defaults to <userData>/apps.
  appRoot: null,

  // The core's WORKING DIRECTORY -- the directory it is started in.
  //
  // Every path inside the core is relative: "data/machine_setting.json",
  // "data/featureDetect", "data/SAMPLE", "data/last_fi_payload" and a dozen
  // more. So this is the PARENT of data/, not data/ itself.
  //
  // It is deliberately OUTSIDE appRoot, and the launcher NEVER creates, copies,
  // moves or seeds anything in it. This directory is the machine's identity --
  // its calibration, its recipe, its snapshots -- and it belongs to the
  // machine, not to any version of the software. An app directory is versioned,
  // is replaced wholesale by an install, and is deleted when old versions are
  // pruned; anything of the machine's kept in there would be swapped on every
  // version change and thrown away on every cleanup.
  //
  // No default that points anywhere real: the operator says where it is, and
  // until they do, the launcher refuses to start rather than guessing.
  workingDir: null,

  // How often to ask the application's renderer to collect garbage, in ms.
  // 0 disables it.
  //
  // NOT A WORKAROUND FOR A LEAK -- there is no leak. Measured 2026-08-23 over
  // four controlled conditions: renderer memory grows in proportion to the
  // number of image frames RECEIVED (10.16 MB/min at 5.2 fps, 2.53 at 1.0 fps)
  // and not to their size (87 KB frames grew no faster than 32 KB ones) nor to
  // how many times they are decoded. The JS heap stays between 26 and 33 MB
  // throughout, every array in the store keeps its length, and one forced
  // collection hands back 260 MB at once.
  //
  // So the memory is garbage that nothing retains and nothing sweeps: it lives
  // outside the JS heap, where V8 cannot see it and therefore never feels the
  // pressure that would trigger a collection. Left alone it reached 1.6 GB in
  // 105 minutes and did NOT self-correct as free memory fell to 673 MB -- which
  // on the 4 GB target is a machine that stops before the shift does.
  //
  // The launcher is the right place for this. It already owns resource
  // supervision, it can do it through webContents.debugger without the
  // application knowing, and a periodic collection is exactly what the
  // measurement says is missing.
  rendererGcIntervalMs: 120000,

  // Payload versions kept on disk. Older ones are removed only after a
  // successful start, so a failed update always has something to roll back to.
  keepVersions: 3,

  // How long a version must RUN before it is recorded as the last known good,
  // and therefore before it becomes something worth rolling back to.
  //
  // Three hours, not three minutes: "it started" is not evidence that a version
  // works -- a build that dies after ten minutes starts perfectly. This is the
  // length of a real production stretch on these machines.
  //
  // Consequence worth knowing: a machine restarted more often than this never
  // records a good version at all. That is why prune also protects whatever the
  // current pointer displaced, which always exists.
  goodAfterMs: 3 * 60 * 60 * 1000,

  // Where update packages arrive. On these machines that is a folder inside the
  // Resilio share the whole fleet syncs -- data/sync/DEV/<機種>/update -- which
  // means two things.
  //
  // It is READ ONLY, always. The launcher opens zips here and never writes,
  // renames or deletes: a deletion here does not stay here, it propagates to
  // every machine on the share.
  //
  // And it legitimately lives INSIDE workingDir, which is not a mistake and
  // must not be treated as one. The only containment that matters is appRoot's,
  // because appRoot is the only path the launcher ever deletes from. See
  // pathIssues().
  updateSource: null,

  // Look in updateSource at start-up and ASK if something is waiting.
  //
  // Checking is not applying. This decides whether the launcher looks and
  // raises the question; the answer is always the operator's, on the prompt,
  // every time. There is deliberately no setting that installs without being
  // asked -- an update nobody chose the moment for is the thing the whole
  // next-start rule exists to prevent.
  //
  // On by default: a machine that silently stops noticing new versions is a
  // machine that quietly falls behind the fleet, and nobody finds out until
  // they are comparing behaviour between two units.
  checkUpdates: true,

  // --- supervision --------------------------------------------------------
  // These are launcher behaviour, not application layout. Anything the
  // APPLICATION knows better -- its control port, how long it needs to become
  // ready -- comes from boot.js and is not duplicated here.

  // How long a graceful shutdown is given before the force-kill. The core's own
  // teardown measured 0.8 s on this machine; 8 s is room for a bad day, not an
  // expectation.
  shutdownTimeoutMs: 8000,

  // Health ping cadence, and how many consecutive misses before the UI says
  // the core is unresponsive. Deliberately does NOT kill anything -- see the
  // note in supervisor.js.
  pingIntervalMs: 5000,
  pingMissesToAlarm: 3,
};

class Config {
  constructor(userDataDir) {
    this.file = path.join(userDataDir, 'launcher.json');
    this.userDataDir = userDataDir;
    this.values = { ...DEFAULTS };
    this.loadError = null;
    this.load();
  }

  load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') this.loadError = `${this.file}: ${e.message}`;
      return;                              // first run, or unreadable -> defaults
    }
    try {
      // Without the BOM that Notepad and PowerShell 5.1 put in front. Refusing
      // it would drop every path the machine was set up with.
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      // Only keys we know about. An unknown key is almost always a typo of a
      // known one, and silently carrying it forward makes the typo permanent.
      for (const k of Object.keys(parsed)) {
        if (k in DEFAULTS) this.values[k] = parsed[k];
        else this.loadError = `${this.file}: unknown key "${k}" ignored`;
      }
    } catch (e) {
      // A corrupt file must not stop the machine from starting. Say so, keep
      // the defaults, and do not overwrite it -- the operator may want to see
      // what is in there.
      this.loadError = `${this.file}: not valid JSON (${e.message}) -- using defaults`;
    }
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.values, null, 2));
    fs.renameSync(tmp, this.file);         // never leave a half-written config
  }

  get appRoot() {
    return this.values.appRoot || path.join(this.userDataDir, 'apps');
  }

  // null until the operator sets it. Callers must handle that; there is no
  // sensible guess, and a wrong guess runs the machine on someone else's
  // calibration.
  get workingDir() {
    return this.values.workingDir || null;
  }

  get updateSource() {
    return this.values.updateSource || null;
  }

  get checkUpdates() { return this.values.checkUpdates !== false; }

  // The paths that would let one job of this launcher destroy another's data.
  //
  // Deliberately ONE-DIRECTIONAL, and that is the whole subtlety: appRoot is
  // the only directory the launcher deletes from (prune, and install replacing
  // a version), so the only dangerous arrangement is appRoot CONTAINING
  // something else. updateSource sitting inside workingDir is the normal fleet
  // layout -- the update folder is a subdirectory of the machine's own data --
  // and a naive "these three must not overlap" check would reject the real
  // installation. A wrong check that blocks a correct setup teaches operators
  // to ignore the checks.
  pathIssues() {
    const issues = [];
    const root = this.appRoot;
    const inside = (parent, child) => {
      if (!parent || !child) return false;
      const p = path.resolve(parent);
      const c = path.resolve(child);
      return c === p || c.startsWith(p + path.sep);
    };
    if (inside(root, this.workingDir)) {
      issues.push({ kind: 'appRoot-contains-working',
        detail: `應用資料夾 ${root} 包含工作目錄 ${this.workingDir} —— 清理舊版本時會刪掉機台的校正與配方。` });
    }
    if (inside(root, this.updateSource)) {
      issues.push({ kind: 'appRoot-contains-update',
        detail: `應用資料夾 ${root} 包含更新來源 ${this.updateSource} —— 那是同步資料夾,在這裡刪掉的東西會傳播到全公司每一台機器。` });
    }
    return issues;
  }

  get logDir() {
    return path.join(this.userDataDir, 'logs');
  }

  set(key, value) {
    if (!(key in DEFAULTS)) throw new Error(`unknown setting: ${key}`);
    this.values[key] = value;
    this.save();
  }
}

module.exports = { Config, DEFAULTS };
