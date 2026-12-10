'use strict';

const $ = (id) => document.getElementById(id);
const L = window.launcher;

// Text nodes only, everywhere. Core output, error strings and paths chosen by
// the operator all end up on this page, and none of it is trusted markup.
// TOOLS, WHEN THERE ARE ANY.
//
// Hidden entirely when the list is empty, and silently absent on a launcher
// whose main process predates the handler -- which is the normal state for one
// restart after an update, because postinstall replaces shell/ immediately and
// main.js only takes effect at the next start. A first page that throws because
// the back half is older is worse than one that shows nothing.
// Set while a tool is running, so the log lines it produces are mirrored into
// the busy overlay -- the one place the operator is looking.
let toolBusy = false;

async function renderTools() {
  const panel = $('toolsPanel');
  let r = null;
  try { r = await L.listTools(); } catch { panel.style.display = 'none'; return; }
  if (!r || !r.ok || !r.tools || !r.tools.length) { panel.style.display = 'none'; return; }
  panel.style.display = '';
  const tb = $('tools').querySelector('tbody');
  tb.replaceChildren();
  for (const t of r.tools) {
    const tr = el('tr');
    tr.appendChild(el('td', 'ver', t.title));
    const note = el('td', 'note', t.error || t.note || '');
    tr.appendChild(note);
    const act = el('td');
    if (t.runnable) {
      // Confirmed, because this stops the core: on a machine mid-shift that is
      // a production stop, and a button that does it on one click is a button
      // somebody presses by accident.
      actionButton(act, '執行', async () => {
        const stops = t.needsCoreStopped ? String.fromCharCode(10,10) + '這會先停掉檢測核心，期間機器不能檢測。' : '';
        if (!window.confirm(t.title + stops)) return;
        // THE OVERLAY MUST SAY WHAT IS HAPPENING.
        //
        // The first version showed a spinner and nothing else: esptool writes
        // its progress to the log pane, which the overlay is covering, so a
        // 20-second flash was a modal that appeared, span, and vanished with
        // no way to tell success from failure. The log lines are already
        // arriving on launcher:log -- mirror the latest into the overlay while
        // this runs, and release it when it is done.
        // A REJECTED invoke MUST NOT LOOK LIKE A FINISHED JOB.
        //
        // withBusy's finally takes the cover down whatever happens, so an
        // exception out of runTool -- a refused state, a missing handler on a
        // main process one restart behind, anything thrown in the port scan --
        // produced exactly the same thing on screen as a successful flash: a
        // modal that appeared, span, and vanished. Caught and shown.
        toolBusy = true;
        let outcome = null;
        try {
        await withBusy(t.title, async () => {
          const res = await L.runTool(t.name);
          outcome = res.ok
            ? ['good', t.title + ' 完成', '韌體已寫入。回到該周邊的面板確認韌體版本。']
            : ['bad', t.title + ' 失敗', res.error || ''];
        });
        } catch (e) {
          const why = (e && e.message) ? e.message : String(e);
          outcome = ['bad', t.title + ' 失敗', why];
          appendLog(t.title + ' 失敗:' + why, 'err');
        } finally {
          // Whatever happened. A latched flag would send every later log line
          // into an overlay that is no longer there.
          toolBusy = false;
        }
        // AFTER the refresh, not before. refresh() ends with hideBanner() when
        // nothing is wrong with the core -- so a banner raised first was shown
        // and wiped within the same tick, which looked exactly like the modal
        // vanishing with no result. That was this bug twice over: the first
        // time there was no banner at all, the second time there was one and
        // the refresh I added to the finally erased it.
        await refresh();
        if (outcome) {
          // SCROLLED TO, not just shown. The banner lives at the top of the
          // page and the tools are near the bottom: pressing a button there and
          // having the answer appear off-screen is the same as no answer, which
          // is what "the modal disappears and says nothing" turned out to be.
          const b = banner(outcome[0], outcome[1], outcome[2]);
          if (b && b.scrollIntoView) b.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
      });
    }
    tr.appendChild(act);
    tb.appendChild(tr);
  }
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

const MAX_LOG_LINES = 3000;
const logEl = $('log');

// Every backslash escape written into this project through a shell heredoc has
// arrived with the backslash eaten, more than once. A named constant cannot be
// mangled on the way in.
const NL = String.fromCharCode(10);

function appendLog(text, cls) {
  const atBottom = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 40;
  logEl.appendChild(el('div', cls, text));
  while (logEl.childElementCount > MAX_LOG_LINES) logEl.removeChild(logEl.firstChild);
  // Only follow the tail if the operator was already at the tail -- yanking the
  // view away while someone is reading an error is its own small betrayal.
  if (atBottom) logEl.scrollTop = logEl.scrollHeight;
}

// --- busy ---------------------------------------------------------------------
//
// Installing takes tens of seconds and said nothing while it did. The log pane
// was carrying the lines all along, but it is a small box at the bottom of a
// page the operator may not even be looking at, and the buttons stayed live --
// so "nothing happened" and "press it again" were the obvious readings.
//
// While this is up it covers the screen and swallows clicks, the step is named
// from the installer's own log lines, and the one instruction that matters is
// on screen: do not cut the power.
let busyOn = false;
// Raised by a log line rather than by a caller that will take it down again.
// A full-screen cover with nobody responsible for removing it is worse than the
// silence it replaced, so an unowned one ends on the install's own last word.
let busyAuto = false;

function busyStart(title, auto) {
  busyOn = true;
  busyAuto = !!auto;
  const b = $('busy');
  if (!b) return;
  $('busyTitle').textContent = title;
  $('busyStep').textContent = '';
  b.className = 'busy';
}
function busyStep(text) {
  if (!busyOn) return;
  const e = $('busyStep');
  if (e) e.textContent = text;
}
function busyEnd() {
  busyOn = false;
  busyAuto = false;
  const b = $('busy');
  if (b) b.className = 'busy hidden';
}

// Run something long with the cover up, and take it down whatever happens --
// including a throw, which is the case that would otherwise leave a machine
// showing "installing" forever.
async function withBusy(title, fn) {
  busyStart(title, false);
  try { return await fn(); }
  finally { busyEnd(); }
}

// --- splash ------------------------------------------------------------------
//
// Up from the moment the shell loads. It comes down for exactly three things,
// and all three are "a human now has to see something":
//
//   a banner       the setup is incomplete, or the core did not start, or it
//                  exited. Every one of those is a reason the panels behind
//                  are the right screen.
//   a modal        a question. Answering it is the only thing to do.
//   three taps     somebody asking for the tools.
//
// It does NOT come down when the core starts normally: the window navigates to
// the application UI and the whole shell goes with it.
let splashDown = false;

function splashUp() {
  if (splashDown) return;
  const sp = $('splash');
  if (sp) sp.className = 'splash';
}
function splashOff() {
  splashDown = true;
  const sp = $('splash');
  if (sp) sp.className = 'splash hidden';
}

// --- banner ------------------------------------------------------------------

function banner(level, title, detail) {
  // Anything worth a banner is worth the operator seeing the panel it sits on.
  splashOff();
  const b = $('banner');
  b.className = 'banner ' + level;
  b.replaceChildren(el('div', 'title', title));
  if (detail) b.appendChild(el('div', 'detail', detail));
  return b;
}
function hideBanner() { $('banner').className = 'banner hidden'; }

// SEVERAL BUTTONS, ONE ROW. actionButton makes a row per call, which stacks
// them; on a touch screen two full-width rows for two related actions wastes
// the space the banner has.
function actionButtons(b, pairs) {
  const row = el('div', 'actions');
  for (const [label, fn] of pairs) {
    const btn = el('button', '', label);
    btn.onclick = fn;
    row.appendChild(btn);
  }
  b.appendChild(row);
  return row;
}

function actionButton(b, label, fn) {
  const btn = el('button', '', label);
  btn.onclick = fn;
  const row = el('div', 'actions');
  row.appendChild(btn);
  b.appendChild(row);
  return btn;
}

async function chooseWorkingDir() {
  const r = await L.pickWorkingDir();
  if (r.ok) appendLog(`工作目錄:${r.workingDir}`, 'lnc');
  refresh();
}
async function chooseAppRoot() {
  const r = await L.pickAppRoot();
  if (r.ok) appendLog(`應用資料夾:${r.appRoot}`, 'lnc');
  refresh();
}

function showReason(reason) {
  if (!reason) return hideBanner();
  switch (reason.kind) {
    case 'no-app': {
      const b = banner('warn', '尚未安裝任何版本',
        '按「安裝更新包…」選一個 zip,安裝後選「設為現行」,再啟動。');
      actionButton(b, '指定應用資料夾…', chooseAppRoot);
      break;
    }
    case 'no-working-dir': {
      const b = banner('warn', '尚未指定工作目錄',
        '這是應用程式「執行時所在」的資料夾 —— 它裡面放的是這台機台的校正、' +
        '配方與快照。\n啟動器絕不會建立、複製或搬動這個資料夾裡的任何東西;' +
        '它屬於機台,不屬於任何一個軟體版本。');
      actionButton(b, '指定工作目錄…', chooseWorkingDir);
      break;
    }
    case 'working-dir-missing': {
      const b = banner('bad', '工作目錄不存在', reason.workingDir);
      actionButton(b, '重新指定…', chooseWorkingDir);
      break;
    }
    case 'boot-failed': {
      banner('bad', '無法讀取這個版本的啟動描述',
             `${reason.message}\n版本資料夾:${reason.appDir}`);
      break;
    }
    case 'unmet-requirements': {
      // The application listed these, not the launcher -- including the reason.
      const lines = reason.unmet.map((r) =>
        `${r.kind === 'file' ? '檔案' : '資料夾'}  ${r.path}${r.why ? '\n    ' + r.why : ''}`);
      const b = banner('bad', '這個版本要求的東西不存在',
        lines.join('\n') + `\n\n工作目錄:${reason.workingDir}`);
      b.appendChild(el('div', 'detail',
        '這份清單來自該版本的 scripts/boot.js —— 啟動器本身不知道應用需要什麼。'));
      actionButton(b, '重新指定工作目錄…', chooseWorkingDir);
      break;
    }
    case 'spawn-failed':
      banner('bad', '無法啟動', reason.error);
      break;
    case 'setup-requested': {
      banner('info', '設定模式',
        '核心已停止,現在可以更改路徑、切換版本或安裝更新包。'
        + '完成後按「啟動」,或關閉視窗。');
      break;
    }
    case 'core-exited': {
      const how = reason.expected
        ? (reason.forced ? '被強制結束(未能在期限內乾淨關機)' : '已正常停止')
        : '意外結束';
      const b = banner(reason.expected ? 'info' : 'bad', `核心${how}`,
        `退出碼 ${reason.code}${reason.signal ? ' / ' + reason.signal : ''}`
        + ` · 執行 ${reason.ranFor.toFixed(1)} 秒`
        + (reason.logFile ? `\n日誌:${reason.logFile}` : ''));
      if (!reason.expected) {
        b.appendChild(el('div', 'detail',
          '不會自動重啟 —— 核心是判定良品與否的那一環,無聲拉起可能讓不良品流過去。' +
          '請看下方最後的輸出,確認原因之後再按「啟動」。'));
      }
      // THE PATH IS NOT AN ANSWER ON A TOUCH SCREEN.
      //
      // The banner prints where the log is. These machines have no mouse, and
      // selecting a long path out of a banner to paste into Explorer is not
      // something anybody does with a finger while a line is stopped. The file
      // button opens the log itself, so it is one tap from here to the lines
      // that say why.
      if (reason.logFile) {
        actionButtons(b, [
          ['開啟這次的日誌', () => L.openFolder('crashLog')],
          ['開啟日誌資料夾', () => L.openFolder('logs')],
          // THE WHOLE BUNDLE, as one file. The evidence lives in three trees
          // that have nothing to do with each other; nobody assembles that by
          // hand on a touch screen, so nobody sends it.
          ['收集崩潰資料(打包)', async () => {
            try {
              const r = await L.collectCrash();
              if (r.ok) appendLog(`崩潰資料已打包:${r.path}(${r.files} 個檔案)`, 'lnc');
              else appendLog('收集失敗:' + (r.error || ''), 'err');
            } catch (e) { appendLog('收集失敗:' + (e.message || e), 'err'); }
          }],
        ]);
      }
      if (Array.isArray(reason.tail) && reason.tail.length) {
        logEl.replaceChildren();
        appendLog(`---- 結束前的最後 ${reason.tail.length} 行 ----`, 'lnc');
        for (const line of reason.tail) appendLog(line, line.startsWith('[err]') ? 'err' : undefined);
      }
      break;
    }
    default:
      hideBanner();
  }
}

// --- rendering ----------------------------------------------------------------

function formatDuration(s) {
  if (s < 90) return `${s.toFixed(0)} 秒`;
  const m = s / 60;
  return m < 90 ? `${m.toFixed(1)} 分` : `${(m / 60).toFixed(1)} 小時`;
}

function renderCore(st, plan) {
  const row = $('coreStatus');
  row.replaceChildren();

  let cls = 'off', word = '未執行';
  if (st.running && st.unresponsive) { cls = 'bad'; word = '無回應'; }
  else if (st.running && st.missedPings > 0) { cls = 'warn'; word = '執行中(有漏 ping)'; }
  else if (st.running) { cls = 'on'; word = '執行中'; }

  const state = el('div', 'kv');
  state.appendChild(el('span', 'dot ' + cls));
  state.appendChild(el('span', 'v', word));
  row.appendChild(state);

  const kv = (k, v) => {
    const d = el('div', 'kv');
    d.appendChild(el('span', 'k', k));
    d.appendChild(el('span', 'v', v));
    row.appendChild(d);
  };
  if (st.pid) kv('主行程 PID', String(st.pid));
  if (st.uptimeS != null) kv('執行時間', formatDuration(st.uptimeS));

  // The health reply is whatever the application's health check returned, so
  // nothing here may assume a shape. Show the fields we recognise if they are
  // there, and say the check passed if they are not -- an application that
  // reports its health differently is not a broken one.
  const h = st.lastHealth;
  if (h) {
    const info = h.info;
    const one = info && !Array.isArray(info) ? info : null;
    if (one && (one.version || one.git)) kv('版本', `${one.version ?? ''} ${one.git ?? ''}`.trim());
    kv('最後回應', `${((Date.now() - h.at) / 1000).toFixed(0)} 秒前`);
  }

  // Only worth saying when more than one process is involved; with a single
  // process the panel above already says everything.
  const procs = st.processes || [];
  if (procs.length > 1) {
    kv('行程', procs.map((p) => `${p.id}${p.running ? '' : ' ✕'}`).join(' · '));
  }
  const noControl = procs.filter((p) => p.running && !p.hasControl);
  if (noControl.length) {
    kv('⚠', `${noControl.map((p) => p.id).join(', ')} 無控制通道,只能強制終止`);
  }
  if (st.lastStopWasForced) kv('上次停止', '強制結束');

  $('btnStart').disabled = st.running || !plan;
  $('btnStop').disabled = !st.running;
}

// The plan, shown verbatim. The whole point of moving this out of the launcher
// is that "what exactly gets run" is now a property of the installed version --
// so it has to be visible, or it has just moved somewhere less inspectable.
function renderPlan(st) {
  const g = $('plan');
  g.replaceChildren();
  if (!st.plan) {
    g.appendChild(el('div', 'note',
      st.planError ? `無法取得啟動描述(${st.planError.kind})` : '尚未有可執行的版本'));
    return;
  }
  const line = (k, v) => {
    g.appendChild(el('div', 'k', k));
    g.appendChild(el('div', 'v', v));
  };
  const p = st.plan;
  if (p.name) line('名稱', p.name);

  for (const pr of p.processes) {
    const label = p.processes.length > 1
      ? `${pr.id}${pr.primary ? '(主)' : ''}` : '執行檔';
    line(label, pr.exe);
    line('　參數', pr.args.length ? pr.args.join(' ') : '(無)');
    line('　工作目錄', pr.cwd);
    if (pr.env.length) line('　環境變數', pr.env.join(', '));
    line('　控制通道', pr.control ? `${pr.control.host}:${pr.control.port}`
                                  : '(無 —— 停止只能強制終止)');
    line('　就緒等待', `${pr.readyTimeoutMs} ms`);
  }

  line('UI', p.ui ? (p.ui.kind === 'url' ? p.ui.target : p.ui.target) : '(這個版本沒有 UI)');
  if (p.requires.length) {
    line('需要', p.requires.map((r) => `${r.path}${r.why ? '  — ' + r.why : ''}`).join(NL));
  }
  // Which behaviours this version overrode. If a machine misbehaves on
  // shutdown, "this version supplies its own requestShutdown" is the first
  // thing worth knowing, and it should not require reading the package.
  line('自訂行為', p.hooks.length ? p.hooks.join(', ') : '(全部使用內建)');

  g.appendChild(el('div', 'k', ''));
  g.appendChild(el('div', 'note',
    `以上全部來自該版本的 ${st.bootRel} —— 啟動器本身不含任何執行檔名稱、參數、埠號或目錄結構。`));
}

// EVERY ACTION THAT CHANGES WHAT RUNS GOES THROUGH HERE.
//
// Asking at the moment of the click, rather than gating the buttons, is the
// point: a disabled button with a padlock somewhere else makes people hunt for
// the unlock and then click everything while it is open. This way the prompt
// arrives attached to the thing it is protecting, and it says which thing.
//
// Unlocking lasts the launcher run, so a sequence -- install, then select --
// asks once. Closing the launcher relocks.
//
// The prompt is three taps on a button that moves after each one. No typing:
// these machines have no keyboard. The moving is what makes it deliberate --
// tapping the same spot three times does nothing after the first.
const UNLOCK_TAPS = 3;
const UNLOCK_GRID = 3;   // the pad is GRID x GRID cells
let unlockedNow = false;

// A cell in a different row AND column from the last one, so consecutive
// positions are never adjacent side by side and a double tap always misses.
function nextUnlockCell(prev) {
  const cells = [];
  for (let r = 0; r < UNLOCK_GRID; r++) {
    for (let c = 0; c < UNLOCK_GRID; c++) {
      if (!prev || (r !== prev.r && c !== prev.c)) cells.push({ r, c });
    }
  }
  return cells[Math.floor(Math.random() * cells.length)];
}

function withUnlock(what, run) {
  if (unlockedNow) return run();
  return new Promise((resolve, reject) => {
    let count = 0;
    let cell = null;
    const btn = el('button', 'primary unlockBtn');
    const place = () => {
      cell = nextUnlockCell(cell);
      btn.style.gridRow = String(cell.r + 1);
      btn.style.gridColumn = String(cell.c + 1);
      btn.textContent = `確認 ${count + 1}/${UNLOCK_TAPS}`;
    };
    btn.onclick = () => {
      count += 1;
      if (count < UNLOCK_TAPS) { place(); return; }
      btn.disabled = true;
      finish().catch(reject);
    };
    openModal('請連點三次確認', (b) => {
      b.appendChild(el('div', 'note', `${what} 會改變下次啟動執行的版本。`));
      b.appendChild(el('div', 'note', '按鈕每按一次會換位置,按滿三次才會執行。'));
      const pad = el('div', 'unlockPad');
      pad.appendChild(btn);
      b.appendChild(pad);
    }, [
      { label: '取消', onClick: () => { closeModal(); resolve(undefined); } },
    ]);
    // A tap that misses must not dismiss the question; 取消 is how to leave.
    document.getElementById('modal').onclick = null;
    place();
    async function finish() {
      try {
        await L.unlock();
      } catch (e) {
        closeModal();
        appendLog('解鎖失敗:' + ((e && e.message) || e), 'err');
        resolve(undefined);
        return;
      }
      unlockedNow = true;
      closeModal();
      resolve(await run());
    }
  });
}

// ---------------------------------------------------------------- modals --
//
// Built here rather than sitting in index.html because both are transient and
// carry data: leaving an empty dialog in the markup means a second place that
// has to be kept in step with what fills it.
function closeModal() {
  const m = document.getElementById('modal');
  if (m) m.remove();
}

function openModal(title, buildBody, actions) {
  // A question cannot be asked from behind the splash.
  splashOff();
  closeModal();
  const back = el('div');
  back.id = 'modal';
  back.className = 'modalBack';
  const box = el('div', 'modalBox');
  box.appendChild(el('h2', 'modalTitle', title));
  const body = el('div', 'modalBody');
  buildBody(body);
  box.appendChild(body);
  const foot = el('div', 'modalFoot');
  for (const a of actions) {
    const b = el('button', a.primary ? 'primary' : 'ghost', a.label);
    b.onclick = a.onClick;
    foot.appendChild(b);
  }
  box.appendChild(foot);
  back.appendChild(box);
  // Click outside = dismiss, same as 稍後再說: the question comes back next
  // start unless it was skipped, so closing it is never destructive.
  back.onclick = (e) => { if (e.target === back) closeModal(); };
  document.body.appendChild(back);
}

// The version is selected; the launcher code and icon it brought are not
// running yet. Asked rather than done: somebody may be mid-sequence.
function restartLauncher() {
  return L.restart().catch((e) => appendLog('重新啟動失敗:' + e.message, 'err'));
}
function offerRestart(version) {
  openModal(`${version} 已設為現行`, (b) => {
    b.appendChild(el('div', 'note', '重新啟動啟動器之後,新的版本和新的啟動器才會生效。'));
  }, [
    { label: '稍後', onClick: closeModal },
    { label: '立即重新啟動', primary: true, onClick: () => { closeModal(); restartLauncher(); } },
  ]);
}

// WHY A VERSION DID NOT TAKE. Opened from the "!" on its row.
function showFailure(version, fail) {
  openModal(`${version}${fail.refused ? ' 不適用於這台機器' : ' 安裝後置作業失敗'}`, (b) => {
    b.appendChild(el('div', 'modalReason', fail.reason || '(沒有留下原因)'));
    const meta = [];
    if (fail.at) meta.push(new Date(fail.at).toLocaleString());
    if (fail.tries) meta.push(`已嘗試 ${fail.tries} 次`);
    if (meta.length) b.appendChild(el('div', 'note', meta.join(' · ')));
    b.appendChild(el('div', 'note', fail.refused
      ? '這是套件本身拒絕,不是安裝出錯。重試不會成功 —— 需要另一個套件。'
      : '版本已安裝並通過驗證,只是機器還沒準備好,所以沒有被啟用。修好原因後可以重試。'));
  }, [{ label: '關閉', primary: true, onClick: closeModal }]);
}

// THE UPDATE QUESTION. Raised at start-up when release.json points somewhere
// else; the answer is always the operator's.
function showUpdateOffer(offer) {
  if (!offer || !offer.version) return;
  let skip = false;
  openModal('有新的版本可以安裝', (b) => {
    b.appendChild(el('div', 'modalReason',
      `${offer.current || '(未指定)'}  →  ${offer.version}`));
    b.appendChild(el('div', 'note', offer.file));
    b.appendChild(el('div', 'note',
      '安裝後下次重新啟動時才生效,不會中斷正在進行的檢測。'));
    if (offer.failure) {
      b.appendChild(el('div', 'note err',
        `這一版先前試過並失敗:${offer.failure.reason || '(沒有留下原因)'}`));
    }
    // WHAT CHANGED, including the releases this machine never saw.
    //
    // The dialog said only "old -> new", so the operator's answer to "should I
    // install this" was based on two version numbers. On a machine that has
    // skipped four releases that is the least informative thing on the screen.
    //
    // Collapsed by default when the span is long: the decision is usually
    // "yes", and a wall of text in front of it gets dismissed unread, which is
    // the behaviour the skip checkbox below already exists to avoid.
    if (offer.notes && offer.notes.entries && offer.notes.entries.length) {
      const n = offer.notes;
      const many = n.entries.length > 1;
      const d = document.createElement('details');
      d.open = !many;
      const sum = document.createElement('summary');
      sum.textContent = many
        ? `這次會一次裝上 ${n.entries.length} 個版本的更動`
        : '這一版的更動';
      d.appendChild(sum);
      for (const r of n.entries) {
        d.appendChild(el('div', 'ver', r.version + (r.date ? ' · ' + r.date : '')));
        const ul = document.createElement('ul');
        for (const line of (r.notes || [])) ul.appendChild(el('li', null, line));
        d.appendChild(ul);
      }
      if (!n.fromKnown) {
        // Said out loud rather than quietly showing one entry: "I could not
        // place your version" and "nothing was skipped" look identical
        // otherwise, and they are opposite facts.
        d.appendChild(el('div', 'note',
          '目前這一版不在更新紀錄裡,所以只顯示新版本自己的更動 —— '
          + '中間可能還有別的版本。'));
      }
      b.appendChild(d);
    }
    // SKIP IS PART OF THE ANSWER, not a separate menu somewhere. Without it the
    // same question returns at every start and people learn to dismiss it
    // without reading -- which is how a real update gets missed later.
    const row = el('label', 'modalSkip');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.onchange = () => { skip = cb.checked; };
    row.appendChild(cb);
    row.appendChild(el('span', null, `跳過這一版,不要再問 ${offer.version}`));
    b.appendChild(row);
  }, [
        { label: '稍後再說', onClick: async () => {
        if (skip) { try { await L.setSkipped(offer.version, true); } catch (e) { /* shown in log */ } }
        closeModal();
        // The start was HELD for this question, so answering it has to release
        // the hold -- otherwise "later" means the line stays down until someone
        // finds the 啟動 button.
        await startIfHeld();
        refresh();
      } },
    { label: '安裝', primary: true, onClick: async () => {
        closeModal();
        appendLog(`安裝 ${offer.file} …`, 'lnc');
        try {
          const r = await withUnlock('安裝 ' + offer.version,
            () => withBusy('正在安裝 ' + offer.version, () => L.installFromSource(offer.file)));
          if (r === undefined) { refresh(); return; }   // cancelled
          if (!r.ok) { appendLog('安裝失敗:' + r.error, 'err'); refresh(); return; }
          // Installed is not selected. Pointing at it is the second half, and
          // it is what makes the next start use it.
          const sel = await L.retrySetup(offer.version);   // already unlocked by the install above
          appendLog(sel.ok ? `${offer.version} 已設為現行 -- 下次重新啟動時生效`
                           : '安裝後置作業未完成:' + sel.error, sel.ok ? 'lnc' : 'err');
          if (sel.ok) offerRestart(offer.version);
        } catch (e) { appendLog('安裝失敗:' + e.message, 'err'); }
        refresh();
      } },
  ]);
}

function renderUpdates(st) {
  const g = $('updateSrc');
  g.replaceChildren();
  const u = st.update || { source: null, packages: [], release: null };

  const pickBtn = el('button', 'ghost small', u.source ? '變更…' : '指定…');
  pickBtn.disabled = st.core.running;
  pickBtn.onclick = async () => {
    try { const r = await L.pickUpdateSource(); if (r && r.ok) refresh(); }
    catch (e) { appendLog('設定更新來源失敗:' + e.message, 'err'); }
  };
  g.appendChild(el('div', 'k', '資料夾'));
  const cell = el('div', 'v', u.source || '(未指定)');
  if (u.source) {
    cell.appendChild(el('div', 'note',
      '唯讀。啟動器只從這裡讀取,不會寫入或刪除 —— 這是同步資料夾,在這裡刪掉的東西會傳播到全公司。'));
  }
  if (u.error) cell.appendChild(el('div', 'note err', u.error === 'missing' ? '這個資料夾不存在' : u.error));
  g.appendChild(cell);
  g.appendChild(pickBtn);

  // CHECK, not apply. The label has to carry that distinction, because
  // "automatic update" is read as "it might restart the machine at any time"
  // and that is the one thing this never does.
  g.appendChild(el('div', 'k', '啟動時檢查'));
  const chk = el('div', 'v', st.checkUpdates ? '開' : '關');
  chk.appendChild(el('div', 'note', st.checkUpdates
    ? '開啟時若 release.json 指向別的版本，會跳出詢問。裝不裝是你決定。'
    : '不檢查，也不會詢問。這張表仍然可以手動安裝。'));
  g.appendChild(chk);
  const chkBtn = el('button', 'ghost small', st.checkUpdates ? '關閉' : '開啟');
  chkBtn.disabled = st.core.running;
  chkBtn.onclick = async () => {
    chkBtn.disabled = true;
    try { await L.setCheckUpdates(!st.checkUpdates); refresh(); }
    catch (e) { appendLog('設定失敗：' + e.message, 'err'); refresh(); }
  };
  g.appendChild(chkBtn);

  const tb = $('updatePkgs').querySelector('tbody');
  tb.replaceChildren();
  if (!u.source) return;
  if (!u.packages.length) {
    const tr = el('tr'); const td = el('td', 'note', '這個資料夾裡沒有可用的更新包');
    td.colSpan = 4; tr.appendChild(td); tb.appendChild(tr); return;
  }
  for (const p of u.packages) {
    const tr = el('tr');
    tr.appendChild(el('td', 'ver', p.version));
    const tags = el('td');
    if (p.wanted) tags.appendChild(el('span', 'tag good', 'release 指定'));
    if (p.current) tags.appendChild(el('span', 'tag cur', '現行'));
    else if (p.installed) tags.appendChild(el('span', 'tag prev', '已安裝'));
    tr.appendChild(tags);
    tr.appendChild(el('td', 'note', p.file));
    const act = el('td', 'act');
    const b = el('button', 'ghost small', p.installed ? '重新安裝' : '安裝');
    b.disabled = st.core.running;
    b.onclick = async () => {
      b.disabled = true;
      appendLog(`安裝 ${p.file} …`, 'lnc');
      try {
        const r = await withUnlock('安裝 ' + p.version,
          () => withBusy('正在安裝 ' + p.version, () => L.installFromSource(p.file)));
        if (r === undefined) { b.disabled = false; return; }   // cancelled
        if (!r.ok) appendLog('安裝失敗:' + r.error, 'err');
        refresh();
      } catch (e) { appendLog('安裝失敗:' + e.message, 'err'); refresh(); }
    };
    act.appendChild(b);
    tr.appendChild(act);
    tb.appendChild(tr);
  }
}

function renderVersions(st) {
  const tb = $('versions').querySelector('tbody');
  tb.replaceChildren();
  if (!st.versions.length) {
    const tr = el('tr');
    const td = el('td', 'note', '尚未安裝任何版本');
    td.colSpan = 4;
    tr.appendChild(td);
    tb.appendChild(tr);
  } else {
    for (const v of st.versions) {
      const tr = el('tr');
      tr.appendChild(el('td', 'ver', v.version));

      const tagTd = el('td');
      if (v.current) tagTd.appendChild(el('span', 'tag cur', '現行'));
      if (st.lastGood && st.lastGood.version === v.version) tagTd.appendChild(el('span', 'tag good', '已驗證'));
      if (st.previous === v.version) tagTd.appendChild(el('span', 'tag prev', '前一版'));
      if (!v.valid) tagTd.appendChild(el('span', 'tag bad', '不完整'));
      // A VERSION THAT WAS TRIED AND DID NOT TAKE.
      //
      // Hung off the row rather than shown as one global 'last failure',
      // because the list is what somebody browses and the question they have
      // is about the row under the cursor. Click for the reason -- the mark
      // says there is something to know, the detail says what.
      const fail = (st.updateState && st.updateState.failures)
        ? st.updateState.failures[v.version] : null;
      if (fail) {
        const bang = el('span', 'tag bad', fail.refused ? '! 不適用' : '! 安裝後失敗');
        bang.style.cursor = 'pointer';
        bang.title = '點選看詳細';
        bang.onclick = () => showFailure(v.version, fail);
        tagTd.appendChild(bang);
      }
      if (st.updateState && st.updateState.skipped.includes(v.version)) {
        tagTd.appendChild(el('span', 'tag prev', '已跳過'));
      }
      tr.appendChild(tagTd);

      const note = [];
      if (!v.valid && v.missing.length) note.push('缺少 ' + v.missing.join(', '));
      if (v.declaredVersion && v.declaredVersion !== v.version) note.push(`info.json: ${v.declaredVersion}`);
      if (st.lastGood && st.lastGood.version === v.version)
        note.push(`連續執行過 ${(st.lastGood.ranForS / 3600).toFixed(1)} 小時`);
      if (v.installedAt) note.push(new Date(v.installedAt).toLocaleString());
      tr.appendChild(el('td', 'note', note.join(' · ')));

      const act = el('td', 'act');
      // Retry is manual and only offered where it can work: a refusal is the
      // package saying 'not this machine', and asking again cannot change it.
      if (fail && !fail.refused && v.valid) {
        const rb = el('button', 'ghost small', '重試安裝後作業');
        rb.disabled = st.core.running;
        rb.onclick = async () => {
          rb.disabled = true;
          appendLog(`重試 ${v.version} 的安裝後置作業…`, 'lnc');
          try {
            const r = await withUnlock('重試 ' + v.version, () => L.retrySetup(v.version));
            if (r === undefined) { rb.disabled = false; return; }   // cancelled
            appendLog(r.ok ? `${r.version} 完成,下次重新啟動時生效`
                           : '仍然失敗:' + r.error, r.ok ? 'lnc' : 'err');
            if (r.ok) offerRestart(r.version);
          } catch (e) { appendLog('重試失敗:' + e.message, 'err'); }
          refresh();
        };
        act.appendChild(rb);
      }
      if (!v.current && v.valid) {
        const b = el('button', 'ghost small', '設為現行');
        b.disabled = st.core.running;
        b.onclick = async () => {
          try {
            const done = await withUnlock('切換到 ' + v.version, () => L.selectVersion(v.version));
            if (done === undefined) return;   // cancelled
            if (!done.ok) appendLog('安裝後置作業未完成,維持原版本:' + done.error, 'err');
            else { appendLog(`現行版本切換為 ${v.version}`, 'lnc'); offerRestart(v.version); }
            refresh();
          } catch (e) { appendLog('切換失敗:' + e.message, 'err'); }
        };
        act.appendChild(b);
      }
      tr.appendChild(act);
      tb.appendChild(tr);
    }
  }
  $('btnInstall').disabled = st.core.running;
}

function renderSettings(st) {
  const g = $('settings');
  g.replaceChildren();
  const line = (k, v, button, note) => {
    g.appendChild(el('div', 'k', k));
    const cell = el('div', 'v', v == null ? '(未指定)' : String(v));
    if (note) cell.appendChild(el('div', 'note', note));
    g.appendChild(cell);
    g.appendChild(button || el('div'));
  };
  const pick = (label, fn) => {
    const b = el('button', 'ghost small', label);
    b.disabled = st.core.running;
    b.onclick = fn;
    return b;
  };

  line('更新來源', st.update && st.update.source, pick('變更…', async () => {
    try { const r = await L.pickUpdateSource(); if (r && r.ok) refresh(); }
    catch (e) { appendLog('設定更新來源失敗:' + e.message, 'err'); }
  }), '更新包來的地方,唯讀。通常在同步資料夾裡,例如 data/sync/DEV/<機種>/update。');
  line('應用資料夾', st.appRoot, pick('變更…', chooseAppRoot),
       '安裝的各個版本與 current.json 放在這裡。');
  line('工作目錄', st.workingDir, pick('變更…', chooseWorkingDir),
       '應用程式執行時所在的資料夾。機台的校正與配方在這裡 —— 啟動器只讀路徑,'
       + '從不建立、複製或搬動裡面的東西。');
  line('保留版本數', st.config.keepVersions);
  line('關機等待', `${st.config.shutdownTimeoutMs} ms`);
  line('設定檔', st.configFile);
}

// --- wiring ---------------------------------------------------------------------

async function refresh() {
  const st = await L.status();
  $('ident').textContent =
    `launcher ${st.launcherVersion} · electron ${st.electron}\n${st.current ? st.current : 'no version selected'}`;
  renderCore(st.core, st.plan);
  renderPlan(st);
  renderUpdates(st);
  renderVersions(st);
  renderSettings(st);
  // Not awaited: the tool list is the least important thing on this page and
  // must not delay the state that says whether the machine is running.
  renderTools();
  if (st.configError) appendLog(st.configError, 'err');
  // A path arrangement that lets one job of the launcher destroy another's data
  // is not a log line. It is the loudest thing on the screen until it is fixed.
  for (const p of (st.pathIssues || [])) appendLog('路徑設定危險:' + p.detail, 'err');

  if (st.lastExit) showReason({ kind: 'core-exited', ...st.lastExit });
  else if (st.planError) showReason(st.planError);
  else hideBanner();
  return st;
}

$('btnStart').onclick = async () => {
  hideBanner();
  logEl.replaceChildren();
  $('btnStart').disabled = true;
  const r = await L.startCore();
  if (!r.ok) appendLog('啟動失敗:' + r.error, 'err');
  refresh();
};

$('btnStop').onclick = async () => {
  $('btnStop').disabled = true;
  const r = await L.stopCore();
  appendLog(r.forced ? '未在期限內結束,已強制終止' : '已停止', r.forced ? 'err' : 'lnc');
  refresh();
};

$('btnInstall').onclick = async () => {
  // The file picker must NOT be behind the cover -- it is a dialog the operator
  // has to use. chooseAndInstall opens it and then installs, so the cover goes
  // up on the first log line instead of here; see onLog below.
  const r = await L.chooseAndInstall();
  busyEnd();
  if (r.canceled) return;
  if (!r.ok) appendLog('安裝失敗:' + r.error, 'err');
  refresh();
};

$('btnRestart').onclick = () => {
  if (window.confirm('重新啟動啟動器?核心若在執行會先停止。')) restartLauncher();
};
$('btnLogs').onclick = () => L.openFolder('logs');
// CRASH ON PURPOSE.
//
// So that a real bundle can be produced and sent back without waiting for a
// machine to die on its own -- and so the dump path itself is something that
// has been seen working rather than assumed.
//
// Confirmed, and worded as what it is: this stops the line. The core is the
// thing that decides whether a part passes, and a button that kills it must
// never be a button somebody taps to see what it does.
const btnCrash = $('btnCrashTest');
if (btnCrash) btnCrash.onclick = async () => {
  if (!window.confirm('崩潰測試\n\n這會故意讓檢測核心當掉,產線會停。\n結束後可以用「收集崩潰資料」打包帶回。\n\n確定要繼續?')) return;
  try {
    const r = await L.crashTest('fpe');
    appendLog(`崩潰測試已觸發(${r.mode})`, 'lnc');
  } catch (e) { appendLog('崩潰測試失敗:' + (e.message || e), 'err'); }
};

L.onLog(({ message }) => {
  if (toolBusy && message) busyStep(String(message).trim().slice(0, 120));
  appendLog(message, 'lnc');
  // The installer's own words, shown where the operator is looking. It also
  // RAISES the cover for an install nobody could wrap -- the one started from
  // the file picker, which has to be able to open a dialog first.
  if (!busyOn && /^package: /.test(message)) busyStart('正在安裝更新', true);
  busyStep(message);
  // Only ends what it raised itself; a wrapped install is ended by its own
  // finally, after the postinstall that follows these lines.
  if (busyAuto && /^installed to |^install failed|REFUSED/.test(message)) busyEnd();
});
L.onCoreLine((line) => appendLog(line, line.startsWith('[err]') ? 'err' : undefined));
L.onHealth(() => refresh());
// --- the three-tap setup gate ------------------------------------------------
//
// While the core boots, this screen is what is on the display. Three taps
// anywhere on it during that window stop the start and keep the launcher up --
// the only way into the settings on a machine with no keyboard.
//
// Taps must be close together to count, so that three unrelated prods over the
// course of a minute do not add up to a request nobody made.
const TAP_WINDOW_MS = 900;
const TAPS_NEEDED = 3;

let gateDeadline = 0;
let gateTimer = null;
let taps = [];

function gateOpen() { return gateDeadline > Date.now(); }

// The countdown and the invitation live ON the splash now, not in a strip
// inside the panel stack -- the panel stack is what the splash is covering, so
// a message there would have been written to a screen nobody was looking at.
function paintGate() {
  const main = $('splashMain'), hint = $('splashHint');
  if (!gateOpen()) {
    clearInterval(gateTimer); gateTimer = null;
    if ($('gate')) $('gate').className = 'gate hidden';
    // The window is normally navigating to the application about now. If it is
    // not -- the start was held, or something is about to raise a banner --
    // the splash stays up and says the plain thing rather than a stale count.
    if (main) main.textContent = '';
    if (hint) hint.textContent = '連點三下進入設定模式';
    return;
  }
  splashUp();
  const left = Math.ceil((gateDeadline - Date.now()) / 1000);
  const got = taps.length;
  if (main) main.textContent = `啟動中… ${left} 秒`;
  if (hint) hint.textContent = got
    ? `再點 ${TAPS_NEEDED - got} 下進入設定模式`
    : `連點三下進入設定模式`;
}

L.onSetupGate((info) => {
  if (!info || !info.ms) { gateDeadline = 0; taps = []; paintGate(); return; }
  gateDeadline = Date.now() + info.ms;
  taps = [];
  if (!gateTimer) gateTimer = setInterval(paintGate, 100);
  paintGate();
});

async function onGateTap() {
  // Counted whenever the splash is up, not only during the boot window.
  //
  // The taps used to be live only while the gate was armed, which is a few
  // seconds at start. Past that the splash would have been a wall: the machine
  // is sitting on the shell -- the start held for an update check, say -- and
  // the one gesture that exists for reaching the tools did nothing. The
  // setup-mode REQUEST still belongs to the armed window, because that is what
  // it means: stop the start. Outside it, three taps just uncover the panels.
  const armed = gateOpen();
  if (!armed && splashDown) return;
  const now = Date.now();
  taps = taps.filter((t) => now - t < TAP_WINDOW_MS);
  taps.push(now);
  if (taps.length < TAPS_NEEDED) { if (armed) paintGate(); return; }
  gateDeadline = 0; taps = [];
  splashOff();
  paintGate();
  if (!armed) return;
  const r = await L.requestSetup();
  if (!r || !r.ok) {
    const why = (r && r.error) || '未知原因';
    appendLog(`[launcher] 設定模式未開啟:${why}`, 'err');
    // ON THE SCREEN, not only in the log. The operator who taps three times is
    // standing at a machine; every setup control is about to grey out because
    // the core is still up, and a line in a scrolling log is not an answer to
    // "why did the panel die".
    banner('bad', '設定模式未開啟', why + '\n'
                 + '核心仍在執行,所以設定功能維持鎖住。可以先按「停止」,'
                 + '停下來之後設定功能就會解開。');
  }
}
// Capture phase, so a tap on a button counts too -- the operator is tapping the
// screen, not aiming at anything.
document.addEventListener('pointerdown', onGateTap, true);

L.onReason((reason) => showReason(reason));

// ASKED, NOT PUSHED.
//
// The launcher used to send the update question as an event the moment it had
// worked one out, and it arrived before this script had registered a listener
// for it -- so the modal simply never appeared, while every other part of the
// path tested fine. Asking once we are up has no ordering to get wrong.
//
// Once per shell session, not per refresh: refresh runs every five seconds and
// a dialog that reappears after being closed is not a question, it is a
// hostage situation.
let offerAsked = false;
async function askOnce() {
  if (offerAsked) return;
  offerAsked = true;
  let o = null;
  try { o = await L.updateOffer(); }
  catch (e) { appendLog('檢查更新失敗:' + e.message, 'err'); }
  if (o) { showUpdateOffer(o); return; }
  // Nothing waiting: if the start was held for this check, let it go now.
  await startIfHeld();
}

// The main process holds the start when it has an update to ask about, and
// tells us so in the status. Releasing it is the shell's job, because the shell
// is what asked the question.
async function startIfHeld() {
  try {
    const st = await L.status();
    if (!st || !st.startHeld || (st.core && st.core.running)) return;
    appendLog('繼續啟動…', 'lnc');
    await L.startCore();
  } catch (e) { appendLog('啟動失敗:' + e.message, 'err'); }
}

// Up before anything is known. Everything that could take it down -- a reason,
// a banner, an update question -- arrives after this point, so starting
// covered and uncovering on demand is the order that never flashes the panels
// at an operator.
splashUp();
paintGate();

refresh().then(askOnce, askOnce);
setInterval(refresh, 5000);
