// Xception INSP launcher -- main process.
//
// Responsibilities, and nothing else:
//   * own one window
//   * let the operator say WHERE things are: the app folder, and the machine's
//     working directory
//   * pick which installed version runs
//   * ask that version's scripts/boot.js HOW it starts, then start it, drain
//     its output, watch its health, and stop it properly
//   * install new versions from a local package
//
// WHAT IT DOES NOT KNOW. There is no executable name in this file, no argument,
// no port, no "Core/", no "WebUI/", no "data/". Every one of those belongs to a
// particular application and a particular machine, and every one of them was
// hard-coded in the launcher this replaces. The launcher's own vocabulary is
// two paths the operator chooses and one file the application supplies.
//
// It also runs no server. The launcher it replaces started express, an Apollo
// GraphQL endpoint on 8085 and a mongoose connection, and served a static
// InspMonitor build -- none of which this machine's settings point at any more.
// The single thing the WebUI actually used from all of that was one native
// folder-picker, reached over a WebSocket. It is an IPC call now.
'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

const { Config } = require('./src/config');
const { AppStore } = require('./src/apps');
const { Updater } = require('./src/updater');
const { Supervisor } = require('./src/supervisor');
const boot = require('./src/boot');

// Before anything else. The old launcher asked for the lock AFTER building and
// loading its window, so a second copy flashed a window, loaded the whole UI,
// and only then quit -- and for those few seconds two processes were both
// willing to spawn a core.
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let cfg = null;
let apps = null;
let updater = null;
let supervisor = null;
let win = null;

// 'shell' = the launcher's own pages (setup, update, error).
// 'app'   = the application's UI. Anything that would rewrite files under a
//           running core is refused in this state.
let uiState = 'shell';
let lastExit = null;
let lastPlanError = null;
let quitting = false;

const SHELL_INDEX = path.join(__dirname, 'shell', 'index.html');

function send(channel, payloadObj) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payloadObj);
}
// THE LAUNCHER'S OWN NARRATIVE HAD NO HOME.
//
// This only ever went to the renderer, so it lived in a log pane and died with
// the page. The core's stdout has run-<stamp>.log -- but that file is created
// when a core STARTS, and the launcher's most interesting moments are the ones
// where no core is running: a refused update, a tool that failed, --shell. On
// those runs there was no file at all, and "it just disappeared" was
// unanswerable by anything except asking the operator to read a pane that had
// already scrolled.
function shellLog(message) {
  send('launcher:log', { at: Date.now(), message });
  try {
    if (!cfg || !cfg.logDir) return;
    fs.mkdirSync(cfg.logDir, { recursive: true });
    fs.appendFileSync(path.join(cfg.logDir, 'launcher.log'),
                      `${new Date().toISOString()} ${message}
`);
  } catch { /* a log that cannot be written must not take the launcher with it */ }
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

// --- window ----------------------------------------------------------------

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 780,
    show: false,
    backgroundColor: '#101418',
    title: 'Xception INSP',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      // All three back at their safe defaults. The old shell ran with
      // contextIsolation off, nodeIntegration on and webSecurity disabled --
      // and used electron.remote, which is why it could never move past
      // Electron 12.
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      sandbox: true,
    },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });

  // THE UI'S OWN CONSOLE, ON DISK.
  //
  // The WebUI logs through loglevel, which reaches the browser console and
  // stops there. On a machine that means every UI diagnostic is invisible
  // unless someone is standing at it with devtools open, and a bug reported
  // from the line gets debugged by exchanging screenshots and guessing --
  // which is exactly how an afternoon went on the CHECK snap (2026-09-24).
  //
  // Only warnings and errors, so this cannot become a firehose: the core's own
  // rolling log made the same choice for the same reason.
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level < 2) return;   // 0 verbose, 1 info, 2 warning, 3 error
    try {
      const dir = cfg && cfg.logDir;
      if (!dir) return;
      fs.mkdirSync(dir, { recursive: true });
      const when = new Date().toISOString();
      const where = sourceId ? ` (${String(sourceId).split('/').pop()}:${line})` : '';
      fs.appendFileSync(path.join(dir, 'webui_console.log'),
                        `${when} ${level === 3 ? 'E' : 'W'} ${message}${where}
`);
    } catch { /* a diagnostic must never take the window down */ }
  });

  // The renderer must not be able to navigate anywhere we did not send it, and
  // must never open a second window.
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

async function showShell(reason) {
  uiState = 'shell';
  stopRendererGc();
  if (quitting) return;
  if (!win || win.isDestroyed()) createWindow();
  try {
    await win.loadFile(SHELL_INDEX);
  } catch (e) {
    // loadFile rejects with ERR_FAILED (-2) when the window is torn down
    // mid-navigation, which is what happens when the core exits BECAUSE the app
    // is closing: the supervisor's exit handler races the shutdown. Nothing is
    // wrong and there is nothing to show, but an unhandled rejection here would
    // print a stack trace on every clean exit and train everyone to ignore it.
    if (!quitting) console.error('[launcher] could not show the shell:', e.message);
    return;
  }
  if (reason) send('launcher:reason', reason);
}

// The application says where its UI is: a file inside its own version
// directory, or a loopback URL it serves itself. Both are shapes a real
// application has; neither is the launcher's business beyond loading it.
async function showApp(ui) {
  uiState = 'app';
  if (ui.kind === 'url') await win.loadURL(ui.target);
  else await win.loadFile(ui.target);
  win.maximize();
}

// --- renderer garbage collection ---------------------------------------------
//
// See the note on rendererGcIntervalMs in src/config.js for the measurements
// behind this. In short: the renderer accumulates off-heap garbage that V8
// cannot see and therefore never collects, and a single
// HeapProfiler.collectGarbage returns all of it.
//
// Attached only while the application UI is showing, and detached when it is
// not: a debugger session on the launcher's own shell buys nothing, and leaving
// one attached across a navigation is how it ends up attached twice.
let gcTimer = null;
let gcAttached = false;

function stopRendererGc() {
  if (gcTimer) { clearInterval(gcTimer); gcTimer = null; }
  if (gcAttached && win && !win.isDestroyed()) {
    try { win.webContents.debugger.detach(); } catch { /* already gone */ }
  }
  gcAttached = false;
}

function startRendererGc() {
  stopRendererGc();
  const every = Number(cfg.values.rendererGcIntervalMs) || 0;
  if (every <= 0) { shellLog('renderer GC disabled (rendererGcIntervalMs = 0)'); return; }
  try {
    win.webContents.debugger.attach('1.3');
    gcAttached = true;
  } catch (e) {
    // Never fatal: a machine that cannot collect is worse than one that can,
    // but it is still a working machine, and it now says so.
    shellLog(`could not attach the debugger for renderer GC: ${e.message}`);
    return;
  }
  gcTimer = setInterval(async () => {
    if (uiState !== 'app' || !win || win.isDestroyed()) return;
    try { await win.webContents.debugger.sendCommand('HeapProfiler.collectGarbage'); }
    catch (e) { /* a failed collection is not worth a log line every two minutes */ }
  }, every);
  gcTimer.unref?.();
}

// --- start / stop ------------------------------------------------------------

// Work out what would run, without running it. Used by the shell to explain the
// current state, and by startCore below, so the two can never disagree.
async function currentPlan() {
  const target = apps.resolve();
  if (!target) return { error: { kind: 'no-app' } };

  const workingDir = cfg.workingDir;
  if (!workingDir) return { target, error: { kind: 'no-working-dir' } };
  if (!isDir(workingDir)) return { target, error: { kind: 'working-dir-missing', workingDir } };

  let plan;
  try {
    plan = boot.load(target.dir, workingDir, shellLog);
  } catch (e) {
    return { target, error: { kind: 'boot-failed', message: e.message, appDir: target.dir } };
  }

  // What must exist before there is any point starting -- decided by the
  // APPLICATION, either by listing paths or by supplying a checkRequirements
  // hook. The launcher has no opinion about "data/" or about anything else; it
  // asks, and it repeats the answer to the operator verbatim, including the
  // reason, because the operator is the one who has to fix it.
  const services = boot.makeServices(plan, shellLog, () => []);
  const unmet = await boot.callHook(plan, 'checkRequirements', services,
                                    boot.defaults.checkRequirements, shellLog);
  if (Array.isArray(unmet) && unmet.length) {
    return { target, plan, error: { kind: 'unmet-requirements', unmet, workingDir } };
  }

  return { target, plan };
}

// The plan as the shell should see it: paths and numbers, no functions.
function planForDisplay(plan) {
  if (!plan) return null;
  return {
    name: plan.name,
    processes: plan.processes.map((p) => ({
      id: p.id, primary: p.primary, exe: p.exe, args: p.args, cwd: p.cwd,
      env: Object.keys(p.env),
      control: p.control, readyTimeoutMs: p.readyTimeoutMs,
    })),
    ui: plan.ui,
    requires: plan.requires,
    // Which parts of the behaviour this version overrode. Worth showing: if a
    // machine behaves oddly on shutdown, "this version supplies its own
    // requestShutdown" is the first thing to know.
    hooks: Object.keys(plan.hooks),
  };
}

// --- the setup gate ----------------------------------------------------------
//
// The bench machines are touch-only, and once the application's UI takes the
// window there is no way back to the launcher's settings: assertShell refuses
// every one of them. Until now the only ways in were killing the core from Task
// Manager or hand-editing launcher.json, neither of which an operator can be
// asked to do.
//
// So the launcher screen -- which is on the display anyway while the core boots
// -- counts taps. Three of them stop the start and keep the launcher up. It is
// deliberately not a button: a button on the application's UI is something an
// operator can press by accident mid-shift, and this is a thing you have to
// mean.
//
// The window costs no boot time. The core is spawned FIRST and the taps
// overlap with a startup that was happening regardless; splashHoldMs only
// guarantees a floor for the day the core answers quickly.
let setupGate = null;
// True between "the launcher came up with an update waiting" and "somebody
// answered". The shell reads it to know that the start is ITS to release.
let startHeld = false;

// --- the good timer ----------------------------------------------------------
//
// A version becomes the last known good only after it has RUN for
// goodAfterMs -- see the note there. The record is written when this fires,
// never at shutdown: a machine that crashes must still be able to accumulate
// one, and a machine that is killed must not be able to claim a stretch it did
// not finish.
let goodTimer = null;
let lastStartedVersion = null;

function armGoodTimer(version) {
  clearGoodTimer();
  const after = Number(cfg.values.goodAfterMs) || 0;
  if (!after || !version) return;
  goodTimer = setTimeout(() => {
    goodTimer = null;
    try {
      apps.markGood(version, after / 1000);
      shellLog(`${version} 已連續執行 ${(after / 3600000).toFixed(1)} 小時 -- 記錄為 last known good`);
    } catch (e) {
      shellLog(`could not record ${version} as good: ${e.message}`);
    }
  }, after);
  // Never keep the process alive just to write this.
  if (goodTimer.unref) goodTimer.unref();
}
function clearGoodTimer() {
  if (goodTimer) { clearTimeout(goodTimer); goodTimer = null; }
}

// A DELIBERATE CRASH, ARMED FOR EXACTLY ONE START.
//
// The core already knows how to crash on purpose -- `visSele --crash-test fpe`
// exists so the dump-and-symbolicate path can be exercised rather than
// believed. It was reachable only from a command line, which on these machines
// means not reachable: touch only, no shell, and the person who needs a sample
// crash is standing in a factory.
//
// One start, never sticky. Set, consumed by the next startCore, and gone --
// so there is no state in which the core comes back and dies again because
// somebody forgot to turn something off.
let crashTestOnce = null;

async function startCore() {
  // Before anything reads the version list: an install interrupted between its
  // two renames leaves a version parked rather than lost, and this is the only
  // thing that puts it back.
  const rec = apps.recoverInterrupted(shellLog);
  if (rec.discarded.length) shellLog(`removed superseded copies: ${rec.discarded.join(', ')}`);

  const { target, plan, error } = await currentPlan();
  lastPlanError = error || null;
  if (error) { await showShell(error); return; }

  if (target.fellBackFrom) {
    shellLog(`current.json names "${target.fellBackFrom}", which is missing or incomplete -- `
           + `falling back to ${target.version}`);
  }
  shellLog(`starting ${plan.name || target.version}`);
  // current.json can be repointed while this run continues, so it stops being
  // the answer to "what is executing" the moment an update is applied. Keep
  // the real one.
  lastStartedVersion = target.version;

  setupGate = { armed: true, requested: false, since: Date.now() };
  send('launcher:setupGate', { ms: Number(cfg.values.splashHoldMs) || 0 });

  if (crashTestOnce) {
    const mode = crashTestOnce;
    crashTestOnce = null;                       // consumed, whatever happens next
    const prim = plan.processes.find((x) => x.primary) || plan.processes[0];
    if (prim) {
      prim.args = prim.args.concat(['--crash-test', mode]);
      shellLog(`CRASH TEST: starting ${prim.id} with --crash-test ${mode} -- `
             + 'it is meant to die, and the dump it leaves is the point');
    }
  }
  try {
    supervisor.start(plan);
  } catch (e) {
    setupGate = null;
    await showShell({ kind: 'spawn-failed', error: e.message });
    return;
  }

  // Wait for the application to answer before handing the window over. A UI
  // whose first act is to connect to its backend shows a connection error on
  // every start otherwise, which the operator has to clear by hand.
  //
  // Not answering is NOT treated as a failure: this core retries camera init,
  // which is slow and normal. The health monitor keeps watching either way, so
  // the UI is shown and the truth arrives there.
  const pong = await supervisor.waitUntilReady((m) => shellLog(m));
  if (pong) shellLog(`answered: ${pong.version || ''} ${pong.git || ''}`.trim());
  if (!supervisor.running) return;         // the exit handler owns this case

  // Hold the launcher screen for the rest of the gate, then close it. Taps that
  // land during this are acted on the moment they arrive (see the IPC handler),
  // so nobody is left waiting on a countdown for something they already did.
  const hold = Number(cfg.values.splashHoldMs) || 0;
  const left = hold - (Date.now() - setupGate.since);
  if (left > 0) await new Promise((r) => setTimeout(r, left));
  if (setupGate.requested) return;          // the exit handler owns this case too
  setupGate.armed = false;
  send('launcher:setupGate', null);

  // target.version, not current.json: resolve() may have fallen back to the
  // newest valid version, and that is the one now executing. Passing it stops
  // prune from deleting the running directory out from under the process.
  armGoodTimer(target.version);

  const pruned = apps.prune(cfg.values.keepVersions, target.version);
  if (pruned.removed.length)
    shellLog(`removed old versions: ${pruned.removed.join(', ')} (kept ${pruned.kept})`);
  // Said out loud too: a rollback target surviving past keepVersions is the
  // whole point, and it should not look like prune failed to do its job.
  if (pruned.protected.length)
    shellLog(`kept as rollback targets despite keepVersions: ${pruned.protected.join(', ')}`);
  // Said out loud, every start. A folder in the application root that is not a
  // version means the root is probably pointing somewhere it should not -- at a
  // machine's working directory, most dangerously -- and prune deliberately
  // leaves it alone rather than deleting what it does not understand.
  if (pruned.foreign.length)
    shellLog(`NOT versions, left alone: ${pruned.foreign.join(', ')} `
           + `-- if these are machine data, the application folder is set wrong`);

  // An application without a UI is legitimate -- a headless soak build, say --
  // and the shell is then the right thing to keep showing.
  if (plan.ui) {
    await showApp(plan.ui);
    startRendererGc();
  } else {
    shellLog('this version declares no UI; staying on the launcher screen');
  }
}

function wireSupervisor() {
  supervisor.on('exit', async (info) => {
    lastExit = info;
    clearGoodTimer();
    // `quitting` is set by before-quit, which stops the core deliberately. The
    // exit that follows is the one we asked for, and the window is already
    // going away -- there is nothing to report it to.
    if (quitting || !win || win.isDestroyed()) return;
    // Deliberately no automatic restart. The core is the thing that decides
    // whether a part passes; a supervisor that silently brings it back after an
    // unexplained death can let bad parts through while the line keeps running.
    // An operator decides.
    if (setupGate && setupGate.requested) {
      // Not a crash. Somebody asked for the launcher and we stopped the core to
      // give it to them; saying "the core exited unexpectedly" would be a lie
      // that sends an operator looking for a fault that is not there.
      await showShell({ kind: 'setup-requested' });
      return;
    }
    await showShell({ kind: 'core-exited', ...info });
  });
  supervisor.on('health', (st) => send('launcher:health', st));
  supervisor.on('line', (line) => send('launcher:coreline', line));
}

// --- IPC ---------------------------------------------------------------------

function assertShell(action) {
  if (uiState !== 'shell') throw new Error(`${action} is only available from the launcher screen`);
}
// CHANGING WHAT RUNS NEEDS THREE DELIBERATE TAPS.
//
// Not security. It is a SPEED BUMP, and what it is for is the accidental
// change: the version list sits next to the log on a touchscreen, every row
// has a button, and 'set as current' one row off is a machine running the
// wrong version tomorrow morning with nobody aware it moved.
//
// It used to be a typed password. These machines are touch only, so that
// meant an on-screen keyboard to do something the operator was allowed to do
// anyway. The shell now asks for three taps on a button that moves each time
// (withUnlock in shell.js): a double tap or a resting hand cannot finish it.
//
// Per launcher run, not per action. Asking again for the second click in a
// sequence the operator is plainly in the middle of just trains them to do it
// without reading, which is how a speed bump stops being one.
let unlocked = false;
// Checked AFTER the state guards, never before. The smoke test caught this:
// selecting a missing version answered 'locked' instead of saying the version
// was incomplete, because the bump was standing in front of the useful error.
// It is not security, so it has no business hiding what is actually wrong --
// it only has to make the final act deliberate.
function assertUnlocked(action) {
  if (!unlocked) throw new Error(`${action} is locked -- unlock the launcher first`);
}
function assertStopped(action) {
  if (supervisor.running) throw new Error(`stop the core before ${action}`);
}

async function pickDirectory(title) {
  const r = await dialog.showOpenDialog(win, { title, properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
}

function registerIpc() {
  ipcMain.handle('launcher:status', async () => {
    const { target, plan, error } = await currentPlan();
    return {
      uiState,
      launcherVersion: app.getVersion(),
      electron: process.versions.electron,
      configFile: cfg.file,
      configError: cfg.loadError,
      config: cfg.values,
      appRoot: cfg.appRoot,
      workingDir: cfg.workingDir,
      versions: apps.list(),
      current: apps.currentVersion(),
      // Which version has proved itself, and what the current pointer
      // displaced. Both are rollback targets, and an operator choosing one
      // under pressure should not have to guess which is which.
      lastGood: apps.lastGood(),
      previous: apps.previousVersion(),
            checkUpdates: cfg.checkUpdates,
      startHeld,
      unlocked,
      update: updater.scanSource(),
      // Per-version failures and skips -- the version list marks from this.
      updateState: apps.updateState(),
      pathIssues: cfg.pathIssues(),
      resolved: target || null,
      // The plan is shown in the UI on purpose. "What exactly is this launcher
      // about to run, out of which folder, and which of its behaviours has this
      // version overridden" should be answerable without reading any code --
      // because none of it is in the launcher any more, and moving it somewhere
      // less inspectable would be a poor trade.
      plan: planForDisplay(plan),
      planError: error || null,
      core: supervisor.status(),
      rendererGc: { everyMs: cfg.values.rendererGcIntervalMs, attached: gcAttached },
      lastExit,
      tail: supervisor.tail(200),
      bootRel: boot.BOOT_REL,
    };
  });

  // The one thing the application's UI needs from the launcher, and the entire
  // reason the old design ran a WebSocket server.
  ipcMain.handle('launcher:pickFolder', async (_e, options = {}) => {
    const r = await dialog.showOpenDialog(win, {
      title: options.title || 'Select Directory',
      defaultPath: options.defaultPath || undefined,
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? { canceled: true, filePaths: [] }
                      : { canceled: false, filePaths: r.filePaths };
  });

    // Crash on purpose, so a real bundle -- dump, log, banner -- can be made
    // and sent back. Modes are the core's own (segv/wild/abort/fpe/throw);
    // fpe is the default because an integer divide by zero is what a machine
    // actually died of, so the sample resembles the thing it stands in for.
    ipcMain.handle('launcher:crashTest', async (_e, mode) => {
      assertShell('running a crash test');
      const m = ['segv', 'wild', 'abort', 'fpe', 'throw'].includes(mode) ? mode : 'fpe';
      shellLog(`crash test requested (${m})`);
      crashTestOnce = m;
      try { if (supervisor.running) await supervisor.stop(); } catch (e) { /* reported below */ }
      await startCore();
      return { ok: true, mode: m };
    });

    // ONE FILE TO SEND BACK.
    //
    // A crash leaves its evidence in three places that have nothing to do with
    // each other: the run log under the launcher's own logs, the minidump in
    // the working directory's crashlog, and info.json in the version
    // directory. Asking an operator on a touch screen to find three things in
    // three trees and attach them is asking for two of them.
    //
    // Compress-Archive because it is in Windows and Electron is not shipping a
    // zip library for this. The newest few dumps rather than all of them: they
    // are ~30 MB each and the recent ones are the ones being asked about.
    ipcMain.handle('launcher:collectCrash', async () => {
      assertShell('collecting a crash bundle');
      const items = [];
      if (lastExit && lastExit.logFile && fs.existsSync(lastExit.logFile)) items.push(lastExit.logFile);
      // <workingDir>/DATA/crashlog -- not <workingDir>/crashlog.
      //
      // The core sets INSP_LOG_DIR to the chdir= argument PLUS "/data"
      // (main.cpp), and log_crash_win writes to INSP_LOG_DIR/crashlog. The
      // first version of this looked one level too high, found a stale dump
      // that happened to be lying there from an older layout, and packed THAT
      // -- a crash bundle carrying the wrong crash, which is worse than an
      // empty one because nothing about it looks wrong. Found the first time
      // it was used for real (SLID007, 2026-12-08).
      //
      // Two kinds of file, both wanted. The .dmp minidumps sit at the top of
      // crashlog; the drainer's text stacks (crash_<utc>.dump, and the on-
      // demand latest_dump.dump) sit in dated subfolders beneath it. The
      // minidump is what gets symbolicated; the text stack is what a person
      // reads first, and carries the ring's last lines.
      const crashDir = cfg.workingDir ? path.join(cfg.workingDir, 'data', 'crashlog') : null;
      const newest = (files, n) => files
        .filter((f) => { try { return fs.statSync(f).isFile(); } catch { return false; } })
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
        .slice(0, n);
      if (crashDir && fs.existsSync(crashDir)) {
        const top = fs.readdirSync(crashDir).map((f) => path.join(crashDir, f));
        items.push(...newest(top.filter((f) => f.endsWith('.dmp')), 3));
        const texts = [];
        for (const d of top) {
          try {
            if (!fs.statSync(d).isDirectory()) continue;
            for (const f of fs.readdirSync(d)) if (f.endsWith('.dump')) texts.push(path.join(d, f));
          } catch { /* a folder that vanished mid-scan is not worth failing over */ }
        }
        items.push(...newest(texts, 3));
      } else {
        shellLog(`crash bundle: ${crashDir || '(no working dir)'} does not exist -- no dumps to add`);
      }
      // The version's own info.json: which build, which commit, which release
      // notes. Without it the dump names a hash and nothing says what it was.
      if (lastStartedVersion) {
        const inf = path.join(cfg.appRoot, lastStartedVersion, 'info.json');
        if (fs.existsSync(inf)) items.push(inf);
      }
      if (!items.length) return { ok: false, error: '沒有找到可收集的檔案' };

      fs.mkdirSync(cfg.logDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const out = path.join(cfg.logDir, `crash-bundle-${stamp}.zip`);
      const list = items.map((f) => `'${f.replace(/'/g, "''")}'`).join(',');
      await new Promise((resolve, reject) => {
        const ps = require('node:child_process').spawn('powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command',
           `Compress-Archive -Path ${list} -DestinationPath '${out.replace(/'/g, "''")}' -Force`],
          { windowsHide: true });
        ps.stderr.on('data', (d) => shellLog(`  ${String(d).trim()}`));
        ps.on('error', reject);
        ps.on('close', (c) => (c === 0 ? resolve() : reject(new Error(`Compress-Archive exited ${c}`))));
      });
      shellLog(`crash bundle: ${out} (${items.length} file(s))`);
      shell.showItemInFolder(out);
      return { ok: true, path: out, files: items.length };
    });

    ipcMain.handle('launcher:startCore', async () => {
    startHeld = false;
    assertShell('starting the core');
    if (supervisor.running) return { ok: false, error: 'already running' };
    lastExit = null;
    await startCore();
    return { ok: true };
  });

  ipcMain.handle('launcher:stopCore', async () => ({ ok: true, ...(await supervisor.stop()) }));

  // Only from the launcher's own screen, and only while the gate is open. Once
  // the application's UI has the window there is no gate to open -- by then the
  // renderer is the application, and this must not be a door it can walk
  // through on its own.
  ipcMain.handle('launcher:requestSetup', async () => {
    if (uiState !== 'shell' || !setupGate || !setupGate.armed) {
      return { ok: false, error: 'the setup gate is not open' };
    }
    setupGate.armed = false;
    setupGate.requested = true;
    send('launcher:setupGate', null);
        shellLog('進入設定模式 -- 停止核心,留在啟動器畫面');
    const r = await supervisor.stop();
    if (!r.stopped) {
      // The gate was consumed and the application is still up. Say so: every
      // setup control keys off "core is running", so an operator who is told
      // nothing sees the whole panel go dead for no stated reason.
      const what = (r.stuck || []).join(', ');
      shellLog(`核心停不下來(${what})-- 設定功能仍鎖住`);
      return { ok: false, error: `核心沒有結束:${what}` };
    }
    return { ok: true };
  });

  ipcMain.handle('launcher:selectVersion', async (_e, version) => {
    assertShell('selecting a version');
    // Before the bump, so a broken version says it is broken. Asking for a
    // confirmation and THEN reporting that the version was never installable
    // is two wrong impressions in a row.
    const v = apps.validate(version);
    if (!v.ok) throw new Error(`${version} is incomplete: missing ${v.missing.join(', ')}`);
    assertStopped('changing version');
    assertUnlocked('changing version');
    // This used to only move the pointer, so a version installed from the
    // table and then selected here never ran its postinstall: the launcher code
    // it carried was not installed and nothing said so.
    if (apps.isSetupPending(version)) {
      const prep = await updater.runPostInstall(version, shellLog);
      if (!prep.ok) {
        return { ok: false, version, setupFailed: true, refused: !!prep.refused, error: prep.error };
      }
    }
    return { ok: true, version: updater.select(version) };
  });

  ipcMain.handle('launcher:chooseAndInstall', async () => {
    assertShell('installing an update');
    assertStopped('installing an update');
    assertUnlocked('installing an update');
    const picked = await dialog.showOpenDialog(win, {
      title: 'Select update package',
      properties: ['openFile'],
      filters: [{ name: 'Update package', extensions: ['zip'] }],
    });
    if (picked.canceled) return { ok: false, canceled: true };
    try {
      const r = await updater.install(picked.filePaths[0], shellLog);
      shellLog(`installed ${r.version}; select it to make it current`);
      return { ok: true, ...r };
    } catch (e) {
      shellLog(`UPDATE FAILED: ${e.message}`);
      return { ok: false, error: e.message };
    }
  });

  ipcMain.handle('launcher:pickAppRoot', async () => {
    assertShell('changing the application folder');
    assertStopped('changing the application folder');
    const chosen = await pickDirectory('Select the folder that holds the installed versions');
    if (!chosen) return { ok: false, canceled: true };
    cfg.set('appRoot', chosen);
    apps = new AppStore(cfg);
    updater = new Updater(cfg, apps);
    return { ok: true, appRoot: cfg.appRoot };
  });

  ipcMain.handle('launcher:pickWorkingDir', async () => {
    assertShell('changing the working directory');
    assertStopped('changing the working directory');
    const chosen = await pickDirectory('Select the folder the application runs IN');
    if (!chosen) return { ok: false, canceled: true };
    cfg.set('workingDir', chosen);
    // Report what the app makes of it, rather than judging it here: whether
    // this directory is the right one is a question only boot.js can answer,
    // and answering it here would put the application's layout back into the
    // launcher through the side door.
    const { error } = await currentPlan();
    return { ok: true, workingDir: cfg.workingDir, planError: error || null };
  });

  // --- update, from the application's UI --------------------------------------
  //
  // These two are callable while the application is running, which none of the
  // other version actions are. That is not a loosened guard, it is the shape of
  // the thing: INSTALLING only ever writes a new directory under appRoot -- it
  // cannot touch the version that is executing (install() refuses to replace
  // the selected one) and never touches the working directory at all. And
  // SELECTING is one small write to current.json, which is read at start and
  // never again, so it decides the NEXT run and cannot disturb this one.
  //
  // So the operator gets told there is a version waiting and picks the moment
  // to restart, instead of the machine choosing 3am for them.
  ipcMain.handle('launcher:updateCheck', async () => {
    const scan = updater.scanSource();
    const current = apps.currentVersion();
    const running = supervisor.running ? (lastStartedVersion || current) : null;
    const wanted = scan.release ? scan.release.version : null;
    // "Pending" means the pointer already names something other than what is
    // executing: installed and selected, waiting only for a restart. It does
    // not matter who repointed it -- this UI, the shell, or a hand edit.
    const pending = running && current && current !== running ? current : null;
    return {
      ok: true,
      source: scan.source, error: scan.error,
      release: scan.release, packages: scan.packages,
      current, running,
      // Every version's update state, so the version table can mark the ones
      // that failed and the prompt can tell whether this one was skipped.
      updateState: apps.updateState(),
      // What the app UI should offer to do, decided here rather than in the
      // renderer -- it is the same question the shell answers and it should not
      // be answered twice.
      available: wanted && wanted !== current
        ? (scan.packages.find((p) => p.version === wanted) || null)
        : null,
    };
  });

  ipcMain.handle('launcher:updateApply', async (_e, file) => {
    const scan = updater.scanSource();
    const pkg = scan.packages.find((p) => p.file === file);
    if (!pkg) return { ok: false, error: 'that package is not in the update folder' };
    if (pkg.version === (lastStartedVersion || apps.currentVersion()) && supervisor.running) {
      return { ok: false, error: 'that version is the one already running' };
    }
    try {
      // ASKED FOR IS ASKED FOR. This used to skip the install whenever a
      // directory of that version already existed -- while the button that
      // started it read 重新安裝. So pressing it did nothing: no files written,
      // no line in the log, no error. The one case where somebody presses it is
      // the case where they believe the installed copy is wrong.
      //
      // install() still refuses to overwrite the version that is SELECTED, which
      // is the guard that actually matters; a version merely present on disk is
      // not in use and can be replaced.
      await updater.install(pkg.path, shellLog);

      // BETWEEN INSTALLING AND SELECTING, because that is the only moment where
      // failing is still free: the files are verified and in place, and nothing
      // points at them yet, so the old version keeps running untouched.
      const prep = await updater.runPostInstall(pkg.version, shellLog);
      if (!prep.ok) {
        // Not selected. The version stays installed and the record survives a
        // restart, so the operator is told at boot and can retry from there.
        return {
          ok: false, version: pkg.version, setupFailed: true, refused: !!prep.refused,
          error: prep.refused
            ? `${pkg.version} 不適用於這台機器：${prep.error}`
            : `${pkg.version} 的安裝後置作業失敗，仍維持舊版：${prep.error}`,
        };
      }

      apps.setCurrent(pkg.version);
      shellLog(`${pkg.version} 已安裝並設為現行 -- 下次重新啟動時生效`);
      return { ok: true, version: pkg.version, appliesAt: 'next-start' };
    } catch (e) {
      shellLog(`UPDATE FAILED: ${e.message}`);
      return { ok: false, error: e.message };
    }
  });

  // MANUAL RETRY, and only manual.
  //
  // A postinstall fails on missing network, missing permissions, a package
  // server that is down -- none of which get better by being asked again
  // immediately, and a retry loop against any of them just fails repeatedly and
  // buries the reason it failed the first time. So the operator fixes the cause
  // and presses this.
  ipcMain.handle('launcher:retrySetup', async (_e, version) => {
    assertShell('retrying set-up');
    assertUnlocked('retrying set-up');
    // The version is always named by the caller now: the version table is what
    // the operator retries from, and every row knows which version it is.
    const v = version;
    if (!v) return { ok: false, error: 'nothing is waiting for set-up' };
    if (!apps.validate(v).ok) return { ok: false, error: `${v} is not installed` };
    const prep = await updater.runPostInstall(v, shellLog);
    if (!prep.ok) {
      return { ok: false, version: v, setupFailed: true, refused: !!prep.refused, error: prep.error };
    }
    apps.setCurrent(v);
    shellLog(`${v} 安裝後置作業完成 -- 下次重新啟動時生效`);
    return { ok: true, version: v, appliesAt: 'next-start' };
  });

  // RESTART THE LAUNCHER ITSELF. New launcher code and a new exe icon only
  // exist for the next process, and on a touchscreen "close it and find the
  // shortcut again" is a real errand. before-quit stops a running core first.
  //
  // --shell is dropped: it is a one-off by design, and what somebody wants
  // after an update is the machine.
  ipcMain.handle('launcher:restart', () => {
    assertShell('restarting the launcher');
    shellLog('重新啟動啟動器');
    app.relaunch({
      execPath: process.execPath,
      args: process.argv.slice(1).filter((a) => a !== '--shell'),
    });
    setImmediate(() => app.quit());
    return { ok: true };
  });

  // Whether to LOOK. There is deliberately no setting that installs without
  // being asked -- see the note on cfg.checkUpdates.
  // Per launcher run. Nothing persists it, so closing the launcher relocks --
  // which is the right lifetime for a bump whose whole job is to make a click
  // deliberate, and it means an unattended machine does not sit unlocked.
  // The taps are counted in the shell; this only records that they happened.
  ipcMain.handle('launcher:unlock', async () => {
    assertShell('unlocking');
    unlocked = true;
    shellLog('已解鎖 -- 這次啟動期間可以安裝與切換版本');
    return { ok: true };
  });

  ipcMain.handle('launcher:setCheckUpdates', async (_e, on) => {
    assertShell('changing the update policy');
    cfg.set('checkUpdates', !!on);
    shellLog(on ? '啟動時檢查更新：開' : '啟動時檢查更新：關');
    return { ok: true, checkUpdates: cfg.checkUpdates };
  });

  // 'Not this one.' Scoped to the version, so a later one still asks.
  ipcMain.handle('launcher:setSkipped', async (_e, version, on) => {
    assertShell('skipping a version');
    if (!version) return { ok: false, error: 'no version given' };
    apps.setSkipped(version, !!on);
    shellLog(on ? `跳過 ${version}（不再詢問這一版）` : `不再跳過 ${version}`);
    return { ok: true, skipped: apps.isSkipped(version) };
  });

  // The current question, for a shell that wants to re-ask without a restart.
  ipcMain.handle('launcher:updateOffer', async () => updateOffer());

  ipcMain.handle('launcher:pickUpdateSource', async () => {
    assertShell('changing the update source');
    const chosen = await pickDirectory('Select the folder update packages arrive in');
    if (!chosen) return { ok: false, canceled: true };
    cfg.set('updateSource', chosen);
    return { ok: true, updateSource: cfg.updateSource, pathIssues: cfg.pathIssues() };
  });

  // Install a package the operator picked out of the update folder. Same
  // install() as a hand-picked zip -- same manifest verification, same
  // staged-then-renamed swap. The only difference is that the launcher found
  // the file instead of the operator browsing to it.
  ipcMain.handle('launcher:installFromSource', async (_e, file) => {
    assertShell('installing an update');
    assertStopped('installing an update');
    assertUnlocked('installing an update');
    const scan = updater.scanSource();
    const pkg = scan.packages.find((p) => p.file === file);
    // Never take a path from the renderer. It picks from the list the main
    // process produced, by name, and anything not on that list is refused.
    if (!pkg) return { ok: false, error: 'that package is not in the update folder' };
    try {
      const r = await updater.install(pkg.path, shellLog);
      shellLog(`installed ${r.version} from the update folder; select it to make it current`);
      return { ok: true, ...r };
    } catch (e) {
      shellLog(`UPDATE FAILED: ${e.message}`);
      return { ok: false, error: e.message };
    }
  });

  // ---- tools ---------------------------------------------------------------
  //
  // The launcher runs these because it is the only thing on the machine that
  // can: the first pitfall of flashing a board is that the CORE HOLDS THE
  // SERIAL PORT and does not release it on a DISCONNECT, and the launcher owns
  // the core's lifetime. An operator double-clicking a .bat has to know to
  // close the app first, and when they do not, the failure reads like a broken
  // cable.
  ipcMain.handle('launcher:tools', () => {
    try { return { ok: true, tools: updater.installedTools(), dir: updater.toolsDir() }; }
    catch (e) { return { ok: false, error: e.message }; }
  });

  ipcMain.handle('launcher:runTool', async (_e, name) => {
    // BEFORE the first thing that can refuse. The first version logged nothing
    // until after assertShell, so a refusal there left no trace at all and the
    // launcher log said the operator had never pressed the button.
    shellLog(`tool ${name}: requested (uiState=${uiState})`);
    assertShell('running a tool');
    // By name, from the list THIS process produced. Never a path from the
    // renderer, the same rule installFromSource follows.
    const tool = updater.installedTools().find((t) => t.name === name);
    if (!tool) return { ok: false, error: 'no such tool' };
    if (!tool.runnable) return { ok: false, error: tool.error || 'not runnable' };

    let args = tool.args;
    if (tool.needsSerialPort) {
      // THE MACHINE ALREADY KNOWS WHICH PORT THIS DEVICE IS ON.
      //
      // machine_setting.json names it -- it is how the core talks to the board
      // -- so flashing that board should use the same port rather than a scan
      // that happened to find one. A scan is a guess that is right until the
      // day somebody plugs in a second adapter, and on that day it either
      // refuses or, worse, picks the wrong board.
      //
      // The tool says WHERE its answer lives (port_from); the launcher knows
      // nothing about uInsp. The scan stays as the fallback for the case the
      // setting cannot cover: a machine being set up, whose config does not
      // mention the board yet.
      let port = null, how = null;
      if (tool.portFrom) {
        try {
          const ms = JSON.parse(fs.readFileSync(
            path.join(cfg.workingDir, 'data', 'machine_setting.json'), 'utf8'));
          const v = tool.portFrom.split('.').reduce((o, k) => (o == null ? o : o[k]), ms);
          if (typeof v === 'string' && v) { port = v; how = `machine_setting.json ${tool.portFrom}`; }
        } catch (e) { shellLog(`tool ${name}: machine_setting.json unreadable (${e.message}) -- falling back to a scan`); }
      }
      if (!port) {
        // Named, with the exact key, because the fix is one line in a file
        // the operator can open -- and the alternative is a tool that
        // silently picks a port belonging to a different board.
        return { ok: false, error:
          `machine_setting.json 裡沒有 ${tool.portFrom || 'uart_name'} —— `
          + '不知道這塊板子在哪個序列埠,拒絕燒錄。先設定好那個周邊的 uart_name 再試'
          + '(不會從其他裝置猜,因為猜錯就是把這塊韌體燒進另一塊板子)。' };
      }
      args = args.map((a) => a.replace('${PORT}', port));
      shellLog(`tool ${name}: port ${port} (${how})`);
    }

    const wasRunning = supervisor.running;
    if (tool.needsCoreStopped && wasRunning) {
      shellLog(`tool ${name}: stopping the core (it holds the serial port)`);
      await supervisor.stop();
    }
    let code = -1, failed = null;
    try {
      code = await new Promise((resolve, reject) => {
        const p = require('node:child_process').spawn(tool.exec, args, { cwd: tool.dir, windowsHide: true });
        // Drained, both of them: a child whose pipes fill stops, and the
        // launcher would be waiting on a process that is waiting on us.
        p.stdout.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((l) => shellLog(`  ${l}`)));
        p.stderr.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((l) => shellLog(`  ${l}`)));
        p.on('error', reject);
        p.on('close', resolve);
      });
    } catch (e) { failed = e.message; }

    // The core comes back whatever happened. A tool that fails must not leave
    // the machine unable to inspect -- that would turn a failed flash into a
    // stopped line.
    if (tool.needsCoreStopped && wasRunning) {
      // LET THE PORT GO BEFORE ASKING FOR IT AGAIN.
      //
      // Two things need the gap. Windows releases a COM handle some time after
      // the process that held it exits, so 'close' is not the same instant the
      // driver lets go -- and the core opening a port that is still held gets a
      // plain failure with nothing to say why. And the board has just been hard
      // reset by the flash, so its boot ROM is printing at 115200 into a core
      // that reads at 230400: that is the noise that latches the receive parser
      // (see the auto-resync in wiringPanel). The parser heals itself now, but
      // not being there for the noise is better than recovering from it.
      await new Promise((r) => setTimeout(r, 2000));
      shellLog(`tool ${name}: restarting the core`);
      try { await startCore(); } catch (e) { shellLog(`core restart failed: ${e.message}`); }
    }
    if (failed) { shellLog(`tool ${name} FAILED: ${failed}`); return { ok: false, error: failed }; }
    shellLog(`tool ${name} exited with ${code}`);
    return { ok: code === 0, code, error: code === 0 ? null : `exited with ${code}` };
  });

  ipcMain.handle('launcher:openFolder', (_e, which) => {
    // 'crashLog' OPENS A FILE, not a folder, and it is the one thing on this
    // handler that is not a configured directory.
    //
    // The crash banner prints the run log's path. On the machines this runs on
    // that is a dead end: touch only, no mouse, and selecting a long path out
    // of a banner to paste into Explorer is not something a person does with a
    // finger on a production line. So the path becomes a button.
    //
    // The path comes from lastExit -- which THIS process produced -- and never
    // from the renderer, the same rule installFromSource and runTool follow.
    // shell.openPath on a file hands it to the default text editor, so it is
    // one tap from "the core died" to the lines that say why.
    const target = which === 'logs' ? cfg.logDir
                 : which === 'crashLog' ? (lastExit && lastExit.logFile) || null
                 : which === 'apps' ? cfg.appRoot
                 : which === 'working' ? cfg.workingDir
                 : which === 'update' ? cfg.updateSource
                 : null;
    if (!target) return { ok: false, error: 'nothing to open' };
    fs.mkdirSync(cfg.logDir, { recursive: true });   // only ever the log dir
    shell.openPath(target);
    return { ok: true, path: target };
  });
}

// --- lifecycle ---------------------------------------------------------------

app.on('second-instance', () => {
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

// WHAT TO ASK AT START-UP, if anything.
//
// Checking is not applying. This works out whether there is a question worth
// raising and hands it to the shell; nothing is installed and nothing is
// selected here. The answer is the operator's, on the prompt, every time.
//
// Returns null when there is nothing to ask: checking is off, no source, no
// pointer, the pointer already matches, the package is not here, or the
// operator already said 'not this one' about exactly this version.
// WHAT THE OPERATOR IS ABOUT TO INSTALL, INCLUDING EVERYTHING THEY SKIPPED.
//
// A machine that has been off the network, or whose operator said "later" four
// times, does not go rc12 -> rc13: it goes rc9 -> rc13, and the four releases
// in between never arrive as packages it can read. So the package carries the
// WHOLE release log (dev.sh assemble puts release_log.json into info.json) and
// the span is worked out here.
//
// Order comes from the array, not from parsing the version strings. "2.0.0-rc9"
// and "2.0.0-rc13" do not compare the way anyone wants them to as strings, and
// a comparator that gets it wrong shows the operator the wrong history with no
// sign that it has.
//
// Three honest outcomes, and they are different facts:
//   the installed version is in the log -> the span after it, up to the target
//   it is not                           -> just the target's own notes, said so
//   nothing is logged at all            -> nothing, rather than a made-up blank
function releaseNotesFor(targetVersion, fromVersion) {
  let log = [];
  try {
    const info = apps.readInfo(targetVersion);
    if (info && Array.isArray(info.releases)) log = info.releases;
  } catch { /* an older package has no log; that is not an error */ }
  if (!log.length) return null;

  const iTo = log.findIndex((r) => r && r.version === targetVersion);
  if (iTo < 0) return null;
  const iFrom = fromVersion ? log.findIndex((r) => r && r.version === fromVersion) : -1;

  // Everything AFTER the installed one, up to and including the target.
  const span = (iFrom >= 0 && iFrom < iTo) ? log.slice(iFrom + 1, iTo + 1) : [log[iTo]];
  return {
    entries: span,
    skipped: (iFrom >= 0) ? Math.max(0, span.length - 1) : null,
    // null means "could not place the installed version in the log", which is
    // not the same as "no releases were skipped".
    fromKnown: iFrom >= 0,
  };
}

function updateOffer() {
  if (!cfg.checkUpdates) return null;
  let scan;
  try { scan = updater.scanSource(); } catch { return null; }
  if (!scan.source || scan.error) return null;
  const wanted = scan.release && scan.release.version;
  if (!wanted || wanted === apps.currentVersion()) return null;
  const pkg = scan.packages.find((p) => p.version === wanted);
  if (!pkg) return null;
  if (apps.isSkipped(wanted)) return null;
  const current = apps.currentVersion();
  return { version: wanted, file: pkg.file, installed: !!pkg.installed,
           current, failure: apps.setupFailure(wanted),
           notes: releaseNotesFor(wanted, current) };
}

app.whenReady().then(async () => {
  cfg = new Config(app.getPath('userData'));
  apps = new AppStore(cfg);
  updater = new Updater(cfg, apps);
  supervisor = new Supervisor(cfg);
  wireSupervisor();
  // The exe an icon change moved aside. It could not be deleted while it was
  // the one running; this process is the new one, so now it can.
  try { fs.unlinkSync(process.execPath.replace(/\.exe$/i, '.old.exe')); } catch { /* none */ }
  registerIpc();

  createWindow();
  await showShell(null);
  if (cfg.loadError) shellLog(cfg.loadError);

  // TOOLS, BEFORE ANYTHING ASKS FOR ONE.
  //
  // Not awaited into the start decision below: a flasher is never needed to
  // inspect anything, so unpacking one must not delay or block the machine
  // coming up. Failures are logged and dropped for the same reason -- see
  // updater.installTools.
  updater.installTools(shellLog)
    .then((r) => {
      const n = r.filter((t) => t.changed).length;
      if (n) shellLog(`${n} tool(s) unpacked into ${updater.toolsDir()}`);
    })
    .catch((e) => shellLog(`tools: ${e.message}`));
    // The shell ASKS for the update question once it is up (launcher:updateOffer).
  // Pushing it from here raced the renderer's listener and the modal was simply
  // never shown -- see the note in shell.js.
  //
  // WHETHER TO START AT ALL IS DECIDED HERE, and there are three answers.
  //
  // The one that matters is the middle one. showApp() replaces the renderer, so
  // starting the core takes the window away from the shell about three seconds
  // in -- including the update question it is in the middle of asking. The
  // dialog was computed, shown, and thrown away before anyone could read it,
  // which is why a machine with an update waiting in its source folder would
  // start the old version every morning and never mention it.
  // STAY ON THE FIRST PAGE, deliberately, for this run only.
  //
  //     visSele.exe --shell          or   INSP_LAUNCHER_SHELL=1
  //
  // showApp() replaces the renderer about three seconds in, so everything the
  // first page offers -- the version table, the update list, the tools -- is
  // reachable only in that window, or by stopping the machine from inside the
  // application. Flashing a board is the first job that lives THERE and nowhere
  // else, and asking an operator to stop production to reach the button that
  // stops production is a loop.
  //
  // Not a setting: autoStart:false is the persistent form of this and already
  // exists. This is the one-off, so a maintenance session cannot leave a
  // machine that no longer starts by itself.
  // WHAT THIS PROCESS WAS ACTUALLY GIVEN, on disk.
  //
  // A packaged Electron app on Windows is a GUI subsystem binary: it has no
  // console, so console.log and a redirected stdout are both empty, and the
  // only way to know what argv held is to write it down. Kept rather than
  // removed -- "the flag did nothing" is answerable in one line with this and
  // not at all without it.
  try {
    fs.mkdirSync(cfg.logDir, { recursive: true });
    fs.appendFileSync(path.join(cfg.logDir, 'launcher-boot.log'),
      `${new Date().toISOString()} argv=${JSON.stringify(process.argv)} `
      + `INSP_LAUNCHER_SHELL=${process.env.INSP_LAUNCHER_SHELL || ''}
`);
  } catch { /* a diagnostic must never stop the launcher */ }

  const shellOnly = process.argv.includes('--shell')
                 || process.env.INSP_LAUNCHER_SHELL === '1';
  const waiting = updateOffer();
  if (shellOnly) {
    // NOT startHeld. That flag means "ask first, then carry on", and the shell
    // acts on it: startIfHeld() reads it from the status and releases it by
    // itself, which is right for the update question and exactly wrong here --
    // the first version of this set it and the machine started anyway, three
    // seconds later, with the page already replaced. --shell means do not
    // start, full stop, so it takes the same path autoStart:false does and
    // leaves the start to the operator's own button.
    shellLog('--shell -- 停在啟動器畫面,這次不自動啟動(下次照常)');
  } else if (cfg.values.autoStart === false) {
    shellLog('autoStart 為 false -- 停在啟動器畫面,不自動啟動');
    } else if (waiting) {
    startHeld = true;
    shellLog(`有更新在等:${waiting.current || '(未指定)'} -> ${waiting.version}`
           + ' -- 先問過再啟動');
  } else {
    await startCore();
  }
});

// Closing the window stops the machine, so it goes through the same graceful
// path as an explicit stop: ask over the control channel the application
// declared, wait, and only force it if it will not go. The old launcher sent
// kill('SIGINT') -- which on Windows is TerminateProcess, not a signal -- and
// then taskkill /f immediately after, so the core's own teardown never ran.
app.on('before-quit', (e) => {
  if (quitting || !supervisor || !supervisor.running) return;
  e.preventDefault();
  quitting = true;
  supervisor.stop().finally(() => app.quit());
});

app.on('window-all-closed', () => { app.quit(); });
