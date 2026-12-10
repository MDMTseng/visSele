// Install an application version from a LOCAL zip -- a file on disk or on a
// USB stick.
//
// There is no download step and no network. That was the decision: a
// production machine should not need internet to be serviced, and removing the
// network removes the whole class of failures around it. If a remote channel is
// ever wanted, it fetches a file and then calls install() -- the verification
// and swap below do not change.
//
// The order matters more than any single check:
//
//   extract to .staging -> verify hashes -> verify structure -> rename into
//   place -> (separately, later) write current.json
//
// Everything before the rename is reversible by deleting one directory, and the
// running version has not been touched. The rename is same-volume so it is
// near-atomic, and the pointer write is a single small file. There is no point
// at which a half-installed version can be selected.
//
// Installing does NOT switch. That is a second, explicit act -- see
// AppStore.setCurrent. An update that took effect the moment it finished
// copying would leave no moment at which an operator could decide not to.
//
// NOTHING HERE TOUCHES THE MACHINE'S WORKING DIRECTORY. Not to read it, not to
// seed it, not to back it up. The calibration and recipe in there belong to the
// machine and outlive every version; an installer that writes to them is an
// installer that can destroy them.
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

// Split captured child output into lines. A named constant because writing the
// literal inline kept getting mangled by the tooling that edits this file.
const SPLIT_LINES = new RegExp('\r?\n');

const { AppStore, cmpVersion, libFamily, STAGING, REPLACED, REQUIRED_ENTRIES, POSTINSTALL, INFO } = require('./apps');

// Zip extraction with no npm dependency. The old launcher pulled in `unzipper`
// and its tree for this one operation; the operating system already ships
// something that does it.
//
// The extractor is named by ABSOLUTE PATH on Windows, never as bare `tar`.
// Windows 10 1803+ ships bsdtar at System32/tar.exe, which reads zip -- but
// PATH may well find a different tar first. On this machine MSYS2's GNU tar
// won, and GNU tar cannot read zip at all: "this does not look like a tar
// archive", on a perfectly good package. Electron inherits the user's PATH, so
// that is not a developer-only accident.
function winTar() {
  const root = process.env.SystemRoot || path.join('C:', path.sep, 'Windows');
  const p = path.join(root, 'System32', 'tar.exe');
  return fs.existsSync(p) ? p : null;
}

function run(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

async function extractZip(zipPath, destDir) {
  const abs = path.resolve(zipPath);
  const bsdtar = process.platform === 'win32' ? winTar() : 'tar';
  if (bsdtar) {
    try {
      // Named by BASENAME with cwd set to its folder. bsdtar reads an -f
      // argument containing a colon as a remote `host:path` spec, so a Windows
      // absolute path fails with "Cannot connect to C: resolve failed". -C does
      // not go through that parser, so the destination stays absolute.
      await run(bsdtar, ['-xf', path.basename(abs), '-C', destDir], { cwd: path.dirname(abs) });
      return;
    } catch (e) {
      if (process.platform !== 'win32') throw new Error(`extract failed: ${e.message}`);
      // fall through to PowerShell
    }
  }
  if (process.platform === 'win32') {
    // Older Windows, or a bsdtar that refused the archive. Slower, but always
    // present.
    const q = (s) => s.replace(/'/g, "''");
    await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Expand-Archive -LiteralPath '${q(abs)}' -DestinationPath '${q(destDir)}' -Force`])
      .catch((e) => { throw new Error(`extract failed: ${e.message}`); });
    return;
  }
  throw new Error('extract failed: no usable zip extractor found');
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, base, out);
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out;
}

// A zip may or may not wrap everything in a single top-level folder depending
// on how it was made. Accept both rather than making the packaging script the
// only thing that can produce a valid package.
function findRoot(stagingDir) {
  if (fs.existsSync(path.join(stagingDir, INFO))) return stagingDir;
  const entries = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (entries.length === 1) {
    const inner = path.join(stagingDir, entries[0].name);
    if (fs.existsSync(path.join(inner, INFO))) return inner;
  }
  return null;
}

class Updater {
  constructor(cfg, apps) {
    this.cfg = cfg;
    this.apps = apps || new AppStore(cfg);
  }

  // onLog is called with human-readable progress; it is what the shell shows.
  // PREPARE THE MACHINE, BEFORE ANYTHING POINTS AT THE NEW VERSION.
  //
  // Some upgrades need something done to the machine and not just to the app
  // folder -- a runtime installed, a driver, a service registered. That work
  // has to happen between "the files are verified and in place" and "this is
  // the version we start", because those are the only two moments where
  // failing is still free: the old version is intact and still selected.
  //
  // scripts/postinstall.js is OPTIONAL. A package that needs nothing ships
  // none, and this returns ok immediately.
  //
  // It is allowed to run for the same reason scripts/boot.js is: every file in
  // the package was hashed against a manifest that must cover all of them, so
  // this is verify-then-execute. It runs with the version directory as its cwd
  // and INSP_APP_DIR / INSP_APP_VERSION in the environment, and its stdout and
  // stderr are logged verbatim -- the operator is the one who has to act on
  // whatever it says.
  //
  // THREE OUTCOMES, deliberately not two:
  //   ok        the machine is ready; the caller may select this version.
  //   failed    the set-up could not be done -- no network, no permission, a
  //             package server down. Worth retrying once that is fixed.
  //   refused   exit code 2: the package itself says "not this machine". A
  //             retry is pointless; the answer is a different package.
  // Collapsing those two into "it did not work" is how somebody spends an
  // evening retrying something that was never going to succeed.
  //
  // MUST BE RE-RUNNABLE. The operator retries, so it runs again -- writing it
  // so a second run is a no-op is the package author's job, and saying so here
  // is the only place they will read it.
  async runPostInstall(version, onLog = () => {}) {
    const log = (m) => { onLog(m); return m; };
    const dir = this.apps.versionDir(version);
    const script = path.join(dir, POSTINSTALL);
    if (!fs.existsSync(script)) {
      this.apps.clearSetupFailed(version);
      this.apps.setSetupPending(version, false);
      return { ok: true, ran: false };
    }

    log(`running ${POSTINSTALL} for ${version}...`);
    const r = await new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const child = execFile(process.execPath, [script], {
        cwd: dir,
        env: {
          ...process.env,
          INSP_APP_DIR: dir,
          INSP_APP_VERSION: version,
          // AS NODE, NOT AS AN ELECTRON APP.
          //
          // process.execPath is the packaged launcher. Handed a script path it
          // does NOT run it: a packaged Electron always runs its own
          // resources/app and treats argv[1] as an argument to it. Measured
          // 2026-09-22 -- the child exited 0, the script never executed, and
          // the update reported a successful post-install that had not
          // happened. ELECTRON_RUN_AS_NODE makes the same binary behave as the
          // Node it contains, so argv[1] is the script and its exit code is
          // the script's.
          ELECTRON_RUN_AS_NODE: '1',
          // Where the launcher's own code lives, from the launcher. A package
          // that wants to replace it must not have to guess a layout that is
          // allowed to differ between a bench and a machine.
          INSP_LAUNCHER_APP_DIR: path.join(process.resourcesPath || '', 'app'),
        },
        // Long enough for a real installer, short enough that a script waiting
        // on a prompt nobody can answer does not hang the update forever.
        timeout: 10 * 60 * 1000,
        maxBuffer: 4 * 1024 * 1024,
      }, (err, stdout, stderr) => {
        // WHAT THE SCRIPT SAID, not what node said about the script.
        //
        // execFile's err.message is `Command failed: <node path> <script path>`
        // and only then the output -- two hundred characters of paths in front
        // of the one line the operator needs. This is the string that ends up
        // on the shell's 待處理 row, so it should read like a reason.
        const said = String(stderr || '').trim().split(SPLIT_LINES)
                       .map((l) => l.trim()).filter(Boolean).pop() || '';
        String(stdout || '').split(SPLIT_LINES).filter(Boolean).forEach((l) => log(`  ${l}`));
        String(stderr || '').split(SPLIT_LINES).filter(Boolean).forEach((l) => log(`  ! ${l}`));
        if (!err) return finish({ ok: true, ran: true });
        const refused = err.code === 2;
        finish({ ok: false, ran: true, refused,
                 error: err.killed ? 'postinstall timed out after 10 minutes'
                                   : (said || err.message || `exit ${err.code}`) });
      });
      child.on('error', (e) => finish({ ok: false, ran: true, refused: false, error: e.message }));
    });

    if (r.ok) {
      log(`${POSTINSTALL} ok`);
      this.apps.clearSetupFailed(version);
      this.apps.setSetupPending(version, false);
    } else {
      log(r.refused ? `${POSTINSTALL} REFUSED this machine: ${r.error}`
                    : `${POSTINSTALL} FAILED: ${r.error}`);
      this.apps.markSetupFailed(version, r.error, r.refused);
    }
    return r;
  }

  async install(zipPath, onLog = () => {}) {
    const log = (m) => { onLog(m); return m; };

    if (!fs.existsSync(zipPath)) throw new Error(`no such file: ${zipPath}`);
    const zipSize = fs.statSync(zipPath).size;
    log(`package: ${zipPath} (${(zipSize / 1048576).toFixed(1)} MB)`);
    // SAY IT BEFORE DOING IT, not after.
    //
    // Every long step here used to announce itself on the way OUT, so the
    // screen went quiet for the seconds that actually took time and then
    // printed what had already finished. An operator watching a machine that
    // says nothing assumes it is stuck, and the thing they do about it --
    // clicking again, closing the window, cutting the power -- is the one
    // thing an install must not have done to it.
    log('正在檢查更新包…');
    log(`package sha256: ${await sha256File(zipPath)}`);

    const staging = path.join(this.apps.dir, STAGING);
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true });

    try {
      log(`正在解壓 ${(zipSize / 1048576).toFixed(0)} MB，請稍候…`);
      const _tx = Date.now();
      await extractZip(zipPath, staging);
      log(`解壓完成 (${((Date.now() - _tx) / 1000).toFixed(1)}s)`);

      let root = findRoot(staging);
      if (!root) throw new Error(`no ${INFO} at the top of the package -- is this an application update?`);

      // --- version ---
      let info;
      try { info = JSON.parse(fs.readFileSync(path.join(root, INFO), 'utf8')); }
      catch (e) { throw new Error(`${INFO} is not valid JSON: ${e.message}`); }
      if (typeof info.version !== 'string' || !info.version.length) {
        throw new Error(`${INFO} has no version string`);
      }
      // Used as a directory name, so it must not be able to escape the app
      // directory or collide with the staging name.
      // A leading dot is refused as well: list() treats dot-directories as the
      // launcher's own machinery, so a version called ".1" would install and
      // then be invisible.
      if (!/^[A-Za-z0-9._-]+$/.test(info.version) || info.version.startsWith('.') || info.version === STAGING
          || info.version === '.' || info.version === '..') {
        throw new Error(`${INFO} version "${info.version}" is not usable as a folder name`);
      }
      log(`version: ${info.version}`);

      // --- integrity ---
      //
      // Per-file SHA256 against a manifest carried inside the package. This
      // catches a truncated copy, a bad USB stick, a partially written file --
      // the things that actually happen when packages travel on removable
      // media. It does NOT prove authorship; that needs a signature, and
      // verifySignature() below is where that goes when it is wanted.
      //
      // It also earns the right to run scripts/boot.js later: the launcher DOES
      // execute code out of an installed version, and this is what makes that
      // verify-then-execute rather than the old execute-and-hope.
      const manifestPath = path.join(root, 'manifest.json');
      if (!fs.existsSync(manifestPath)) {
        throw new Error('manifest.json is missing -- refusing to install an unverifiable package');
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      if (!manifest.files || typeof manifest.files !== 'object') {
        throw new Error('manifest.json has no files map');
      }
      if (manifest.version !== info.version) {
        throw new Error(`manifest says ${manifest.version} but ${INFO} says ${info.version}`);
      }

      // --- a delta package is made whole here, BEFORE it is verified ------
      //
      // The zip carried only what changed; the manifest describes the complete
      // version. The rest is taken from what the machine already has.
      //
      // WHAT IT ASKS FOR IS A LIB GENERATION, NOT A PARTICULAR VERSION. The
      // second field of the version number says which runtime a build was made
      // against (see libFamily in apps.js), so a delta for 2.0.6 needs "some
      // 2.0.x", and a machine that skipped three updates has one. Asking for an
      // exact predecessor instead would refuse precisely the machines that are
      // furthest behind and most in need of updating.
      //
      // Each file is taken BY HASH: the manifest says what it must be, the
      // candidate is hashed, and it is used only if it matches. So the version
      // number is a hint about where to look and never a claim to be believed.
      // A file that has rotted on disk, been edited, or turns out to differ
      // between two builds of the same generation is simply not a match, and
      // the install stops with its name rather than assembling a version out of
      // mismatched halves.
      //
      // Everything here is read-only except the directory under .staging, which
      // the finally removes on any failure.
      if (typeof manifest.libBase === 'string' && manifest.libBase.length) {
        // Listed BEFORE the assembly directory exists. A zip that does not wrap
        // itself in a folder extracts flat into staging, so root IS staging --
        // and walking it afterwards would find the version being built inside
        // it and lay it over itself.
        const carriedRels = walk(root);
        const carried = new Set(carriedRels);
        const wanted = Object.keys(manifest.files).filter((rel) => !carried.has(rel));

        // Same generation first, newest first within it -- the newest is the
        // likeliest to match and is usually the running version. Other
        // generations are tried afterwards rather than not at all: a vendor DLL
        // that did not change across a generation bump is still the right file
        // if it hashes correctly, and refusing it would mean copying 200 MB
        // through a USB stick to install a file the machine already has.
        const installed = this.apps.list().filter((e) => e.valid).map((e) => e.version);
        const sameGen = installed.filter((v) => libFamily(v) === manifest.libBase);
        const otherGen = installed.filter((v) => libFamily(v) !== manifest.libBase);
        if (!sameGen.length) {
          log(`no ${manifest.libBase}.x is installed; looking in the other versions`);
        }
        const sources = [...sameGen, ...otherGen].map((v) => this.apps.versionDir(v));

        log(`delta package: ${carriedRels.length} file(s) carried, `
            + `${wanted.length} from lib base ${manifest.libBase}`);

        const assembled = path.join(staging, '.assembled');
        fs.rmSync(assembled, { recursive: true, force: true });
        fs.mkdirSync(assembled, { recursive: true });

        const put = (from, rel) => {
          const dst = path.join(assembled, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(from, dst);
        };
        for (const rel of carriedRels) put(path.join(root, rel), rel);

        const t0 = Date.now();
        const misses = [];
        let _done = 0;
        const _step = Math.max(1, Math.ceil(wanted.length / 10));
        for (const rel of wanted) {
          const want = manifest.files[rel];
          let found = null;
          for (const src of sources) {
            const cand = path.join(src, rel);
            if (!fs.existsSync(cand)) continue;
            // eslint-disable-next-line no-await-in-loop
            if (await sha256File(cand) === want) { found = cand; break; }
          }
          if (found) put(found, rel);
          else misses.push(rel);
          if (++_done % _step === 0 && _done < wanted.length) {
            log(`  ${_done}/${wanted.length} (${Math.round(_done * 100 / wanted.length)}%)`);
          }
        }
        if (misses.length) {
          throw new Error(
            `${misses.length} file(s) of this version are not on the machine and were not `
            + `in the package -- it expects a ${manifest.libBase}.x installation to take them `
            + `from. Install the full package for ${manifest.libBase} instead. `
            + `Missing: ${misses.slice(0, 5).join(', ')}`);
        }
        log(`  reused ${wanted.length} file(s) (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
        root = assembled;
      }

      const onDisk = walk(root).filter((f) => f !== 'manifest.json');
      const listed = Object.keys(manifest.files);
      const notListed = onDisk.filter((f) => !(f in manifest.files));
      const missing = listed.filter((f) => !fs.existsSync(path.join(root, f)));
      if (missing.length) throw new Error(`package is missing ${missing.length} listed file(s): ${missing.slice(0, 5).join(', ')}`);
      // An unlisted file is a file nobody hashed. Refusing it is the whole point
      // of verifying: a manifest that only covers part of the package would let
      // anything ride along in the uncovered part -- including, now, a
      // scripts/boot.js that the launcher is going to execute.
      if (notListed.length) throw new Error(`package has ${notListed.length} file(s) not in the manifest: ${notListed.slice(0, 5).join(', ')}`);

      log(`正在逐檔比對 ${listed.length} 個檔…`);
      let checked = 0;
      // Roughly ten updates whatever the package size. It was every 200 files,
      // which on a 159-file package printed NOTHING between "verifying" and
      // "verified" -- nine seconds of silence in the middle of the step that
      // takes longest.
      const _every = Math.max(1, Math.ceil(listed.length / 10));
      for (const rel of listed) {
        const actual = await sha256File(path.join(root, rel));
        if (actual !== manifest.files[rel]) throw new Error(`checksum mismatch on ${rel}`);
        if (++checked % _every === 0 && checked < listed.length) {
          log(`  ${checked}/${listed.length} (${Math.round(checked * 100 / listed.length)}%)`);
        }
      }
      log(`all ${listed.length} files verified`);

      await this.verifySignature(root, manifest, log);

      // --- structure ---
      //
      // Two entries, and only two: info.json so the version has a name, and
      // scripts/boot.js so the launcher can ask how to start it. Everything
      // else about the layout is boot.js's business.
      const missingReq = REQUIRED_ENTRIES.filter((rel) => !fs.existsSync(path.join(root, rel)));
      if (missingReq.length) throw new Error(`package cannot be started: missing ${missingReq.join(', ')}`);

      // --- install ---
      const dest = this.apps.versionDir(info.version);

      // Replacing an existing version used to be rmSync(dest) then
      // rename(root, dest). Those are two steps with a gap between them, and
      // in that gap the old version no longer exists. If the rename then fails
      // -- an antivirus holding a handle, a permission change, a full disk --
      // the finally below wipes staging and the machine is left with NEITHER
      // version. An update that can delete a working install is worse than an
      // update that fails.
      //
      // So: move the old one aside, put the new one in, and only then delete
      // what was moved. Every step is a rename until the last, and the last is
      // a delete of something nothing points at.
      let displaced = null;
      if (fs.existsSync(dest)) {
        log(`replacing existing ${info.version}`);
        if (this.apps.currentVersion() === info.version) {
          // Overwriting the selected version would pull files out from under a
          // running core.
          throw new Error(`${info.version} is the version currently selected -- select another version first, or bump the version`);
        }
        displaced = path.join(this.apps.dir, REPLACED, `${info.version}-${Date.now()}`);
        fs.mkdirSync(path.dirname(displaced), { recursive: true });
        fs.renameSync(dest, displaced);
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try {
        fs.renameSync(root, dest);
      } catch (e) {
        if (displaced) {
          // Put it back. If even this fails the old version is still intact at
          // `displaced`, so say where it is rather than hide it.
          try {
            fs.renameSync(displaced, dest);
            log(`install failed; restored the previous ${info.version}`);
          } catch {
            log(`install failed AND could not restore -- the previous ${info.version} is at ${displaced}`);
          }
        }
        throw e;
      }
      log(`installed to ${dest}`);
      // Whoever selects it next has to run its postinstall first, however they
      // get there -- see updateState() in apps.js.
      this.apps.setSetupPending(info.version, true);
      if (displaced) fs.rmSync(displaced, { recursive: true, force: true });

      return { version: info.version, dir: dest };
    } finally {
      // Whatever happened, the staging area goes. On success `root` was renamed
      // out of it and this removes the empty shell; on failure it removes the
      // whole rejected package.
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }

  // --- what is on offer in the update folder ---------------------------------
  //
  // The launcher READS this folder and never writes to it. It is a Resilio
  // share: a deletion here does not stay here, it reaches every machine on the
  // fleet.
  //
  // release.json, if present, is the pointer that says which version this model
  // should be on:
  //
  //     { "version": "1.1.104" }
  //
  // A pointer rather than "newest wins", because newest-wins cannot express a
  // rollback: roll a machine back and the next scan offers the bad version
  // again, forever. With a pointer, going back is editing one field, and the
  // package is already on disk so nothing is downloaded.
  // ---- tools -------------------------------------------------------------
  //
  // THINGS THE MACHINE SOMETIMES NEEDS AND THE APP NEVER RUNS.
  //
  // A firmware flasher is the first: esptool.exe plus the images, 7 MB, used
  // once per board and never during an inspection. Putting it in the app
  // package would charge every machine 7 MB on every update to carry something
  // most of them will never open; leaving it as a zip in the update folder
  // means somebody has to find it, unzip it somewhere, and remember where.
  //
  // So the update folder may carry tools beside the packages, named by a
  // tools.json that works the way release.json does -- a pointer, so the file
  // name can change (ours carries a git sha) without the tool's identity
  // changing with it:
  //
  //     { "tools": [ { "name": "uInspESP32-flash",
  //                    "file": "fw_uInspESP32_236f3808.zip" } ] }
  //
  // They land in <appRoot>/tools/<name>/, which is a SIBLING of the version
  // directories and not inside one. A version directory is replaced wholesale
  // on update: a tool kept there would be deleted by the next install, or
  // duplicated once per version, and neither is a thing a tool should do.
  //
  // Extracted with the same bsdtar-then-PowerShell path the packages use, so
  // this adds no dependency to a launcher that deliberately has none.
  toolsDir() { return path.join(this.cfg.appRoot, 'tools'); }

  scanTools() {
    const dir = this.cfg.updateSource;
    if (!dir) return { tools: [], error: null };
    let raw;
    try { raw = fs.readFileSync(path.join(dir, 'tools.json'), 'utf8'); }
    catch (e) { return { tools: [], error: e.code === 'ENOENT' ? null : e.message }; }
    try {
      const j = JSON.parse(raw);
      const list = Array.isArray(j.tools) ? j.tools : [];
      // Only entries that name both, and only files that are actually there.
      // A tools.json listing a zip nobody copied is the normal half-synced
      // state of a folder two machines write to, not an error worth a dialog.
      return {
        tools: list.filter((t) => t && typeof t.name === 'string' && typeof t.file === 'string')
                   .map((t) => ({ ...t, path: path.join(dir, t.file) }))
                   .filter((t) => { try { return fs.statSync(t.path).isFile(); } catch { return false; } }),
        error: null,
      };
    } catch (e) { return { tools: [], error: `tools.json unreadable: ${e.message}` }; }
  }

  // Idempotent: a tool is re-extracted only when the file it came from changes.
  // The stamp records the source name, so a new sha in the file name is a new
  // tool version and the same name twice is a no-op -- this runs at every
  // start and must cost nothing on the thousand starts where nothing changed.
  async installTools(onLog = () => {}) {
    const { tools, error } = this.scanTools();
    if (error) onLog(`tools: ${error}`);
    const out = [];
    for (const t of tools) {
      const dest = path.join(this.toolsDir(), t.name);
      const stamp = path.join(dest, '.from');
      let have = null;
      try { have = fs.readFileSync(stamp, 'utf8').trim(); } catch { /* not installed */ }
      if (have === t.file) { out.push({ name: t.name, changed: false }); continue; }
      try {
        fs.rmSync(dest, { recursive: true, force: true });
        fs.mkdirSync(dest, { recursive: true });
        await extractZip(t.path, dest);
        // ONE WRAPPER DIRECTORY IS NORMAL AND IS REMOVED.
        //
        // A zip meant to be opened by a person puts its files in a folder so
        // unpacking it on a desktop does not scatter nine files across it. A
        // zip meant to be read by this code wants them at the root. Both are
        // right, so the wrapper is stripped here rather than argued about in
        // the packaging -- the same thing findRoot does for app packages.
        const kids = fs.readdirSync(dest, { withFileTypes: true });
        if (kids.length === 1 && kids[0].isDirectory()) {
          const inner = path.join(dest, kids[0].name);
          for (const n of fs.readdirSync(inner)) fs.renameSync(path.join(inner, n), path.join(dest, n));
          fs.rmdirSync(inner);
        }
        fs.writeFileSync(stamp, t.file);
        onLog(`tool ${t.name} <- ${t.file}`);
        out.push({ name: t.name, changed: true });
      } catch (e) {
        // A tool that will not unpack must not stop the machine starting: it is
        // not needed to inspect anything, which is the whole reason it is here
        // rather than in the package.
        onLog(`tool ${t.name} FAILED: ${e.message}`);
        out.push({ name: t.name, changed: false, error: e.message });
      }
    }
    return out;
  }

  // What is unpacked and runnable, read from each tool's own tool.json.
  //
  // exec is validated HERE, not at run time, and the rule is containment: a
  // bare file name that resolves inside the tool's directory. The update
  // folder is a synced share; a tool.json from it naming an absolute path, or
  // climbing out with .., would turn "copy a zip into a folder" into running
  // anything on the machine as the operator. A tool that fails this is listed
  // with the reason rather than hidden, because a tool that silently does not
  // appear is indistinguishable from one that was never copied.
  installedTools() {
    const root = this.toolsDir();
    let names = [];
    try { names = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); }
    catch { return []; }
    return names.map((name) => {
      const dir = path.join(root, name);
      let from = null;
      try { from = fs.readFileSync(path.join(dir, '.from'), 'utf8').trim(); } catch { /* hand-copied */ }
      let decl = null, error = null;
      try { decl = JSON.parse(fs.readFileSync(path.join(dir, 'tool.json'), 'utf8')); }
      catch (e) { error = e.code === 'ENOENT' ? 'no tool.json -- nothing to run' : `tool.json unreadable: ${e.message}`; }
      let exec = null;
      if (decl) {
        const raw = String(decl.exec || '');
        const abs = path.resolve(dir, raw);
        const inside = abs === dir || abs.startsWith(dir + path.sep);
        if (!raw) error = 'tool.json names no exec';
        else if (path.isAbsolute(raw) || raw.includes('..') || !inside) error = `exec must stay inside the tool folder: ${raw}`;
        else if (!fs.existsSync(abs)) error = `exec not found: ${raw}`;
        else exec = abs;
      }
      return {
        name, dir, from, error, exec,
        title: (decl && decl.title) || name,
        note: (decl && decl.note) || '',
        args: (decl && Array.isArray(decl.args)) ? decl.args.map(String) : [],
        needsCoreStopped: !!(decl && decl.needs_core_stopped),
        needsSerialPort: !!(decl && decl.needs_serial_port),
        // Dotted path into machine_setting.json naming the port this tool's
        // device is already configured on. The tool knows which setting is
        // its own; the launcher does not have to know anything about uInsp.
        portFrom: (decl && typeof decl.port_from === 'string') ? decl.port_from : null,
        runnable: !!exec && !error,
      };
    });
  }

  scanSource() {
    const dir = this.cfg.updateSource;
    if (!dir) return { source: null, packages: [], release: null, error: null };

    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
    } catch (e) {
      return { source: dir, packages: [], release: null, error: e.code === 'ENOENT' ? 'missing' : e.message };
    }

    // Resilio writes "x.zip.!sync" while a file is still arriving and renames it
    // on completion, and makes ".Conflict." copies when two machines write the
    // same name. Offering either would mean installing half a package, or
    // another model's. A zip is only complete when no .!sync sibling remains.
    const partial = new Set(names.filter((n) => /\.!sync$/i.test(n))
                                 .map((n) => n.replace(/\.!sync$/i, '')));
    // A TOOL IS NOT AN UPDATE PACKAGE.
    //
    // Both are zips in the same folder, and this listed every zip -- so the
    // firmware bundle appeared in the update table with an Install button
    // beside it. Pressing that would run an app install against an archive
    // with no manifest: it fails, but it fails after stopping to ask the
    // operator whether to restart the machine, over a file that was never an
    // update.
    //
    // tools.json is what distinguishes them, and it is the tool side's own
    // declaration rather than a guess from the file name -- ours is
    // fw_uInspESP32_<sha>.zip today and need not be tomorrow.
    const toolFiles = new Set(this.scanTools().tools.map((t) => t.file));
    const zips = names
      .filter((n) => /\.zip$/i.test(n))
      .filter((n) => !/\.conflict[._]/i.test(n))
      .filter((n) => !partial.has(n))
      .filter((n) => !toolFiles.has(n));

    let release = null;
    let error = null;
    if (names.includes('release.json')) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, 'release.json'), 'utf8'));
        if (typeof j.version === 'string' && j.version.length) release = { version: j.version, file: typeof j.file === 'string' ? j.file : null };
        else error = 'release.json names no version';
      } catch (e) { error = `release.json unreadable: ${e.message}`; }
    }

    // The version a package carries is inside it, and opening every zip on
    // every scan would be wasteful -- so the NAME is read for a label, and the
    // manifest inside is still what decides at install time. A wrong guess here
    // mislabels a row; it cannot install the wrong thing, because install()
    // checks manifest.json against info.json and refuses a mismatch.
    //
    // Two naming schemes are in the field: "1.1.104.zip" written by hand, and
    // "update_1.1.104_win.zip" written by scripts/build_export.sh. Rather than
    // pick one and quietly ignore packages named the other way, take the first
    // version-looking token out of the name.
    const versionOf = (name) => {
      const stem = name.replace(/\.zip$/i, '');
      const m = stem.match(/\d+(?:\.\d+)+[A-Za-z0-9.-]*/);
      return m ? m[0] : stem;
    };
    const packages = zips.map((n) => {
      const version = versionOf(n);
      return {
        file: n,
        path: path.join(dir, n),
        version,
        installed: this.apps.validate(version).ok,
        current: this.apps.currentVersion() === version,
        // release.json may name the file outright, which beats any guess made
        // from the name.
        wanted: !!(release && (release.file ? release.file === n : release.version === version)),
      };
    }).sort((a, b) => cmpVersion(b.version, a.version));

    if (release && !packages.some((p) => p.version === release.version)) {
      const localOnly = this.apps.validate(release.version).ok;
      error = error || (localOnly
        ? null                                   // already installed; the zip may have been tidied away
        : `release.json wants ${release.version}, which is neither in this folder nor installed`);
    }

    return { source: dir, packages, release, error };
  }

  // Hook, deliberately left as a no-op.
  //
  // Per-file hashes prove the package arrived intact; they prove nothing about
  // who made it, because anyone who can replace the files can replace the
  // manifest too. Closing that needs a detached signature over manifest.json
  // verified against a public key compiled into the launcher. That is a real
  // decision (key custody, rotation, what happens to packages already in the
  // field) and is not worth guessing at -- so the seam is here, empty and
  // named, rather than absent.
  //
  // It matters more now than it did: the launcher runs scripts/boot.js out of
  // an installed version, so "the package is intact" and "the package is ours"
  // have stopped being the same question.
  async verifySignature(rootDir, manifest, log) {
    const sig = path.join(rootDir, 'manifest.sig');
    if (fs.existsSync(sig)) {
      log('manifest.sig present but signature checking is not enabled in this build');
    }
  }

  select(version) { return this.apps.setCurrent(version); }
}

module.exports = { Updater, sha256File, walk };
