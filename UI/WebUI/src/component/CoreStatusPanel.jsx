// The 運算核心 modal's body. Was a raw JSON dump of whatever the 1Hz status
// poll last returned; this makes the numbers readable and adds the handful of
// core knobs that had no UI at all.
//
// WHAT IS AND IS NOT CONFIGURABLE HERE, AND WHY:
//
// The core has no config file for runtime behaviour -- every knob is a
// session-lifetime variable set over ST, and NONE of them read back (GS
// reports counters and queues, never settings). So this panel can only show
// what THIS BROWSER last sent, and it says so rather than pretending to
// display core state. Two consequences worth knowing before trusting a value:
//
//   * CI/FI RESET SOME OF THEM. Starting an inspection sets saveInspFailSnap,
//     saveInspNASnap and SKIP_NA_DATA_VIEW back to false (wiringPanel, the
//     CI/FI branch). InspectionUI re-pushes the NG pair right after starting,
//     from 設定/machine_custom_setting -- which is why NG snapshot settings
//     are NOT duplicated here: two writers, one of them re-firing on every
//     inspection start, is how a setting becomes unexplainable.
//   * Entering the def editor pushes IMG_STREAMING_JPEG_QUALITY=85
//     unconditionally (DefConfUI). A quality set here does not survive a trip
//     through 量測設定.
//
// The fields grouped as 本次連線 keep their value until the core restarts; the
// ones marked 每次開始檢驗會重設 do not. That distinction is the whole reason
// this panel is laid out in two blocks.
import React, { useState } from 'react';
import Card from 'antd/lib/card';
import Button from 'antd/lib/button';
import InputNumber from 'antd/lib/input-number';
import Switch from 'antd/lib/switch';
import Tooltip from 'antd/lib/tooltip';
import Progress from 'antd/lib/progress';
import { GetObjElement } from 'UTIL/MISC_Util';
import { mkLog } from 'UTIL/logger';
const log = mkLog('ui.core');

// Core defaults, from wiringPanel.cpp's initialisers. Shown until this browser
// pushes something -- an honest starting point, not a read-back.
const DEFAULTS = {
  IMG_STREAMING_MAX_FPS: 20,
  IMG_STREAMING_JPEG_QUALITY: 85,
  IMG_STREAMING_ADAPTIVE: true,
  IMG_STREAMING_SKIP_NA: false,
};

function QueueBar({ name, q, hint }) {
  const size = GetObjElement(q, ['size']);
  const cap = GetObjElement(q, ['capacity']);
  if (size === undefined) return null;
  const pct = cap > 0 ? Math.round((size / cap) * 100) : 0;
  // A queue that is merely non-empty is normal at frame rate; one that is
  // FULL is the shape the 2026-08-10 stall took (producer outrunning the
  // consumer until every frame waits). Colour on the ratio, not on size.
  const status = pct >= 90 ? 'exception' : pct >= 50 ? 'active' : 'normal';
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
      <Tooltip title={hint}><span style={{ width: 120, fontFamily: 'monospace' }}>{name}</span></Tooltip>
      <Progress percent={pct} status={status} showInfo={false} style={{ flex: 1, margin: 0 }} />
      <span style={{ width: 70, textAlign: 'right', fontFamily: 'monospace' }}>{size}/{cap}</span>
    </div>
  );
}

function Counter({ label, value, hint, warnAbove = 0 }) {
  const n = Number(value || 0);
  return (
    <div>
      <Tooltip title={hint}><span style={{ color: '#888' }}>{label}</span></Tooltip>
      {': '}
      <b style={{ color: n > warnAbove ? '#cf1322' : undefined, fontFamily: 'monospace' }}>{n}</b>
    </div>
  );
}

/**
 * @param info  the 1Hz GS status object (CORE_ID_CONN_INFO.info)
 * @param send  (tl, prop, obj, bin, cbs) => void, bound to CORE_ID
 */
export function CoreStatusPanel({ info, send }) {
  const [cfg, setCfg] = useState(DEFAULTS);
  const [dumpState, setDumpState] = useState('');   // '' | 'busy' | 'ok' | 'fail'
  const [trigBusy, setTrigBusy] = useState(null);     // mode currently being pushed
  const [trigPushed, setTrigPushed] = useState(null); // what THIS panel last pushed, not the camera's state
  const [trigWhy, setTrigWhy] = useState('');

  const push = (key, val) => {
    setCfg((p) => ({ ...p, [key]: val }));
    send('ST', 0, { [key]: val });
    log.info('[core-cfg] push', { [key]: val });
  };

  // SC log_dump: ask the drainer to write the WHOLE ring out. This is the only
  // way to get the verbose lines out of a running core -- disk persist defaults
  // to WARN-and-above, so anything below it exists in RAM and nowhere else
  // until someone asks for this.
  //
  // On-demand dumps go to latest_dump.dump under a FIXED name (inspd_log_main
  // passes fixed_name=on_demand); only real crashes get crash_<utc>.dump. So
  // pressing this twice keeps only the second one -- the UI says so, because
  // "I dumped it earlier" is otherwise a false memory.
  const logDump = () => {
    setDumpState('busy');
    send('SC', 0, { type: 'log_dump' }, undefined, {
      resolve: (pkts) => {
        const ss = pkts.find((p) => p.type === 'SS');
        const ok = !!(ss && ss.data && ss.data.ACK);
        setDumpState(ok ? 'ok' : 'fail');
        setTimeout(() => setDumpState(''), 4000);
      },
      reject: () => { setDumpState('fail'); setTimeout(() => setDumpState(''), 4000); },
    });
  };

  // CRASH THE CORE ON PURPOSE.
  //
  // The whole crash path -- minidump, symbols, the launcher's banner, the
  // bundle button -- is only worth having if somebody has watched it work. Up
  // to now watching it meant `visSele --crash-test` on a command line, which
  // these machines do not have, so the only way to see a real bundle was to
  // wait for a real crash.
  //
  // Two confirmations, and they are not theatre: this stops the line. The
  // second one is typed, because a line stoppage should cost more than two
  // taps by somebody exploring the panel.
  const [crashState, setCrashState] = useState('');
  // The second confirmation is a CHECKBOX, not a typed word.
  //
  // It was window.prompt('輸入 CRASH'), which does nothing here twice over:
  // Electron does not implement window.prompt -- it returns null, so the test
  // silently never ran and the button looked broken -- and these machines are
  // touch only, where asking for a typed word means summoning an on-screen
  // keyboard to stop a production line.
  //
  // A box that must be ticked first costs the same deliberate second action
  // and can actually be performed with a finger.
  const [crashArmed, setCrashArmed] = useState(false);
  const [crashErr, setCrashErr] = useState('');
  const crashTest = () => {
    if (!window.confirm('崩潰測試\n\n這會讓檢測核心立刻當掉,產線會停。\n之後在啟動器畫面可以用「收集崩潰資料」打包帶回。\n\n確定?')) return;
    setCrashState('busy');
    // No reply is the SUCCESS case: the core dies mid-command, so the session
    // never acks. A rejection here means it worked.
    send('SC', 0, { type: 'crash_test', mode: 'fpe', confirm: 'CRASH-ME' }, undefined, {
      resolve: (pkts) => {
        const ss = pkts.find((p) => p.type === 'SS');
        const d = ss && ss.data;
        // Whatever the core said, verbatim. It used to assume any error meant
        // the confirmation string was wrong, and the core can now also answer
        // "the process survived the crash thread" -- which is the one reply
        // that means the crash path itself is broken.
        setCrashErr(d && d.err ? String(d.err) : '');
        setCrashState(d && d.err ? 'refused' : 'nocrash');
      },
      reject: () => setCrashState('done'),
    });
  };

  const q = GetObjElement(info, ['precess_queue_status']);

  return (
    <>
      <Card size="small" title="佇列深度">
        <QueueBar name="inspQueue"     q={GetObjElement(q, ['inspQueue'])}
          hint="等待檢驗的影格。長期貼滿＝檢驗跟不上相機。" />
        <QueueBar name="datViewQueue"  q={GetObjElement(q, ['datViewQueue'])}
          hint="等待送到 WebUI 的影像。貼滿代表編碼/網路跟不上,不影響判定。" />
        {(() => {
          const dv = GetObjElement(q, ['datViewQueue']) || {};
          if (dv.img_xfer_ms === undefined) return null;
          const limited = dv.eff_fps !== undefined && cfg.IMG_STREAMING_MAX_FPS > dv.eff_fps + 0.5;
          return <div style={{ fontSize: 12, color: limited ? '#d48806' : '#888', margin: '0 0 6px 128px', fontFamily: 'monospace' }}>
            一幀影像 {Number(dv.img_xfer_ms).toFixed(1)} ms · 實際上限 {Number(dv.eff_fps).toFixed(1)} fps
            {limited ? `(動態降速中,已跳 ${dv.adaptive_skips} 幀)` : ''}
          </div>;
        })()}
        <QueueBar name="inspSnapQueue" q={GetObjElement(q, ['inspSnapQueue'])}
          hint="等待寫檔的 NG/NA 快照。貼滿時新快照會被丟掉(下方計數)。" />
        {q === undefined && <span style={{ color: '#888' }}>（尚未取得狀態）</span>}
      </Card>

      <Card size="small" title="快照遺失計數" style={{ marginTop: 10 }}>
        <div style={{ fontSize: 12, lineHeight: 1.9 }}>
          <Counter label="佇列滿而略過" value={info && info.snap_queue_skip_count}
            hint="inspSnapQueue 滿,這張 NG/NA 沒有存下來。" />
          <Counter label="資料夾滿後刪舊" value={info && info.save_snap_folder_full_delete_count}
            hint="達到 INSP_NG_SNAP_MAX_NUM,刪掉最舊的一張騰位置。" />
          <Counter label="磁碟將滿而略過" value={info && info.save_snap_disk_low_skip_count}
            hint="磁碟空間不足,直接不存。這個數字在動＝機器已經沒有在留證據。" />
        </div>
      </Card>

      {/* SLOW-FRAME EVIDENCE. A diagnostic, off by default since 2026-09-04:
          left on at 50 ms / 40 per start it filled data/slowframes with 1.0 GB
          of 5 MP PNGs on this bench, because every core restart reopened the
          budget and 50 ms is inside this machine's normal jitter. Lives here,
          set over ST, not persisted -- you turn it on to look at something,
          and a restart turns it off again. Unlike the other knobs on this
          panel it READS BACK: GS "slow_frame" carries the core's own values and
          counters, so the numbers below are the core's, not this browser's. */}
      <Card size="small" title="慢幀取證（本次連線,不儲存）" style={{ marginTop: 10 }}>
        {(() => {
          const sf = info && info.slow_frame;
          const ms = sf ? Number(sf.ms) : 0, max = sf ? Number(sf.max) : 40;
          const on = ms > 0;
          const pushSF = (patch) => { send('ST', 0, { INSP_SLOW_FRAME: patch }); log.info('[core-cfg] INSP_SLOW_FRAME', patch); };
          return (
            <>
              <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
                <label>
                  <Switch size="small" checked={on} disabled={!sf}
                    onChange={(c) => pushSF({ ms: c ? 80 : 0, reset: true })} />
                  <span style={{ marginLeft: 8 }}>{on ? '開' : '關'}</span>
                </label>
                <label>門檻:
                  <Tooltip title="一幀的匹配時間超過這個值就把原始影像存成 PNG。這台機器的正常抖動在 50-100 ms,設太低會把正常幀當異常。">
                    <InputNumber value={on ? ms : 80} min={1} max={5000} step={10} disabled={!on}
                      style={{ marginLeft: 6, width: 90 }}
                      onChange={(v) => pushSF({ ms: Math.max(1, v || 1) })} />
                  </Tooltip> ms
                </label>
                <label>最多:
                  <Tooltip title="這次開機最多存幾張。到了就停,不會滾動;按「重新計數」重開額度。每張約 1 MB。">
                    <InputNumber value={max} min={1} max={500} step={10} disabled={!sf}
                      style={{ marginLeft: 6, width: 80 }}
                      onChange={(v) => pushSF({ max: Math.max(1, v || 1) })} />
                  </Tooltip> 張
                </label>
                <Button size="small" disabled={!sf} onClick={() => pushSF({ reset: true })}>重新計數</Button>
              </div>
              <div style={{ fontSize: 12, lineHeight: 1.9, marginTop: 6 }}>
                <Counter label="已存" value={sf && sf.saved}
                  hint="這次開機已寫到 data/slowframes 的張數。" />
                <Counter label="佇列滿而丟掉" value={sf && sf.dropped} warnAbove={0}
                  hint="寫檔跟不上,這張慢幀沒留下來。" />
                {!sf && <span style={{ color: '#888' }}>（核心尚未回報;舊版核心沒有這個項目）</span>}
              </div>
              <div style={{ fontSize: 12, color: '#888', marginTop: 6, lineHeight: 1.7 }}>
                存到 <code>data/slowframes/</code>,檔名帶匹配耗時。重開核心即回到關閉。
                檔案要自己清,核心不會刪。
              </div>
            </>
          );
        })()}
      </Card>

      <Card size="small" title="影像串流（本次連線,重開核心即回預設）" style={{ marginTop: 10 }}>
        <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
          <label>最高 FPS:
            <Tooltip title="核心推給 WebUI 的影像上限。降低它可以直接省下編碼與傳輸成本,判定完全不受影響。">
              <InputNumber value={cfg.IMG_STREAMING_MAX_FPS} min={1} max={60} step={1}
                style={{ marginLeft: 6, width: 80 }}
                onChange={(v) => push('IMG_STREAMING_MAX_FPS', Math.max(1, v || 1))} />
            </Tooltip>
          </label>
          <label>
            <Tooltip title="開:一幀影像的編碼+傳送成本撐不住上限時,自動把上限降到撐得住的值並跳幀,不讓預覽排隊落後。關:上限就是上限。判定不受影響。">
              <Switch size="small" checked={cfg.IMG_STREAMING_ADAPTIVE !== false}
                onChange={(c) => push('IMG_STREAMING_ADAPTIVE', c)} />
            </Tooltip> 動態跳幀
          </label>
          <label>JPEG 品質:
            <Tooltip title="0 = 不壓縮(原始 RGBA,最貴)。1-100 為 JPEG 品質。注意:進入量測設定會被無條件改回 85。">
              <InputNumber value={cfg.IMG_STREAMING_JPEG_QUALITY} min={0} max={100} step={5}
                style={{ marginLeft: 6, width: 80 }}
                onChange={(v) => push('IMG_STREAMING_JPEG_QUALITY', Math.min(100, Math.max(0, v || 0)))} />
            </Tooltip>
          </label>
        </div>
      </Card>

      <Card size="small" title="每次開始檢驗會重設" style={{ marginTop: 10 }}>
        <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', alignItems: 'center' }}>
          <label>
            <Switch size="small" checked={cfg.IMG_STREAMING_SKIP_NA}
              onChange={(c) => push('IMG_STREAMING_SKIP_NA', c)} />
            <span style={{ marginLeft: 8 }}>不傳 NA 影像</span>
          </label>
        </div>
        <div style={{ fontSize: 12, color: '#888', marginTop: 8, lineHeight: 1.7 }}>
          這項在核心裡於每次 CI/FI 開始時被歸零,所以只在<b>當前這段檢驗</b>內有效。
          它管的是<b>要不要把 NA 影像傳上來看</b>,不是要不要存檔。
          存檔(OK / NG / NA 的影像與報告、資料夾上限)全部由「設定」頁擁有,
          而且每次開始全檢都會重推一次——這裡曾經也有一個「儲存 NA 快照」開關,
          於是同一個核心變數有兩個寫入點,值變得無法解釋。已經移走。
        </div>
      </Card>

      {/* A bench for one question: does entering FI ALWAYS end up on the
          hardware trigger, whatever the camera was doing beforehand?

          It matters because the two modes are not variations of each other. 0 is
          free-run with no trigger source at all; 2 arms LINE0, the wire the
          device pulses. Timing calibration needs a frame per sync pulse, so a
          session that came up in the wrong mode never converges -- and nothing
          on screen says which mode it is in.

          These buttons only set it. The ANSWER is the line the core now logs at
          session start:

            [insp-start] tl=FI -> TriggerMode(2) HARDWARE trigger on LINE0 ...

          and it is LOGE instead of LOGI when the camera refused the change --
          which was previously invisible: TriggerMode() ends in SetEnumValue, and
          a NAK left the camera in its old mode while the core carried on as
          though it had changed. */}
      <Card size="small" title="相機觸發來源(測試台)" style={{ marginTop: 10 }}>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {[[0, '連續 free-run', '無觸發來源,相機自己跑'],
            [1, '軟體觸發', 'TriggerSource = SOFTWARE,不聽 LINE0'],
            [2, '硬體觸發 LINE0', 'TriggerSource = LINE0,聽板子的脈衝']].map(([m, label, tip]) => (
            <Tooltip key={m} title={tip}>
              <Button size="small" type={trigPushed === m ? 'primary' : 'default'}
                loading={trigBusy === m}
                onClick={() => {
                  setTrigBusy(m); setTrigWhy('');
                  send('ST', 0, { CameraSetting: { trigger_mode: m } }, undefined, {
                    resolve: () => { setTrigBusy(null); setTrigPushed(m); },
                    reject: (e) => { setTrigBusy(null);
                      setTrigWhy('推送失敗:' + String(e && e.message ? e.message : e)); },
                  });
                }}>{label}</Button>
            </Tooltip>
          ))}
        </div>
        {trigWhy ? <div style={{ color: '#cf1322', marginTop: 6 }}>{trigWhy}</div> : null}
        <div style={{ fontSize: 12, color: '#888', marginTop: 8, lineHeight: 1.7 }}>
          <b>實驗:</b>先按上面任一個把相機推離 LINE0(連續或軟體觸發),然後進全檢(FI)。
          核心在工作階段開始時會記下它選了哪個模式:
          <div style={{ fontFamily: 'monospace', fontSize: 11, marginTop: 4 }}>
            [insp-start] tl=FI -&gt; TriggerMode(2) HARDWARE trigger on LINE0
          </div>
          若那一行是 <b>紅色的 REFUSED BY CAMERA</b>,表示相機拒絕了切換、仍停在前一個模式——
          那正是「板子在送脈衝但沒有影格」的樣子,而校正因此不會收斂。
          <br />
          <b>核心只在工作階段開始時設定一次</b>,所以這裡推的值會被 FI 覆蓋——這正是要驗的東西。
          按鈕的高亮只代表「這個面板上次推了什麼」,不是相機現在的狀態:核心沒有回報目前模式。
        </div>
      </Card>

      <Card size="small" title="診斷" style={{ marginTop: 10 }}>
        <Button size="small" onClick={logDump} loading={dumpState === 'busy'}>
          傾印核心日誌 (log_dump)
        </Button>
        {dumpState === 'ok'   && <span style={{ marginLeft: 10, color: '#389e0d' }}>已寫出 latest_dump.dump</span>}
        {dumpState === 'fail' && <span style={{ marginLeft: 10, color: '#cf1322' }}>核心沒有 ACK</span>}

        <div style={{ marginTop: 10 }}>
          <label style={{ marginRight: 10, fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" checked={crashArmed} style={{ marginRight: 4 }}
              onChange={(e) => { setCrashArmed(e.target.checked); setCrashState(''); }} />
            我了解這會讓產線停止
          </label>
          <Button size="small" danger disabled={!crashArmed}
            onClick={crashTest} loading={crashState === 'busy'}>
            崩潰測試(會停線)
          </Button>
          {crashState === 'done' && <span style={{ marginLeft: 10, color: '#cf1322' }}>
            核心已當掉 —— 到啟動器畫面按「收集崩潰資料」打包</span>}
          {crashState === 'refused' && <span style={{ marginLeft: 10, color: '#cf1322' }}>
            核心回覆:{crashErr || '(無說明)'}</span>}
          {crashState === 'nocrash' && <span style={{ marginLeft: 10, color: '#cf1322' }}>
            核心回了 ACK 卻沒當掉 —— 這一版不支援這個指令</span>}
          <div style={{ fontSize: 12, color: '#888', marginTop: 6, lineHeight: 1.7 }}>
            故意讓核心整數除以零,用來<b>產生一份真實的崩潰資料</b>帶回分析。
            走的是和真正崩潰完全相同的路徑,所以堆疊是真的程式碼位置。
            核心不會自動重啟,要在啟動器畫面按「啟動」。
          </div>
        </div>
        <div style={{ fontSize: 12, color: '#888', marginTop: 8, lineHeight: 1.7 }}>
          日誌存檔預設只留 WARN 以上,其餘只活在 RAM 環形緩衝區裡。這個按鈕把<b>整個環</b>
          （含 INFO/DEBUG）寫到資料目錄下的 <code>latest_dump.dump</code>,核心不會中斷。
          出問題當下按它,不要等重開。<b>檔名固定,再按一次會蓋掉上一份</b>——要留就先改名。
          （真正的崩潰才會寫成 crash_&lt;utc&gt;.dump。）
          瀏覽器端的紀錄請用抽屜上方的「下載診斷紀錄」,那是另一份東西。
        </div>
        <div style={{ fontSize: 12, marginTop: 8, fontFamily: 'monospace', color: '#888' }}>
          <div>binary: {GetObjElement(info, ['binary_path']) || '—'}</div>
          <div>data:   {GetObjElement(info, ['data_path']) || '—'}</div>
        </div>
      </Card>
    </>
  );
}

export default CoreStatusPanel;
