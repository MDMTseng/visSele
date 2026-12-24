// Lens calibration in three steps: pictures, compare and accept, check with a
// gauge. The core computes with dry_run, so nothing changes until 套用.
import React, { useEffect, useRef, useState } from 'react';
import { useDispatch } from 'react-redux';
import { Btn, Seg, Num, Check, Fold, LEVEL, CARD, INK, DIM, RULE } from './setupKit.jsx';
import { mPerPx, sizeChangePct, judgeCalib, judgeGauge, likelySquare, SCALE_JUMP_PCT, GAUGE_OK_PCT } from 'UTIL/lensCalibRule.mjs';

export const LENS_FILE = 'data/lens_calib.json';
const PREV_FILE = 'data/lens_calib_prev.json';
const RED = LEVEL.bad[0], GREEN = LEVEL.ok[0], AMBER = LEVEL.warn[0];

const GAUGE_WHY = {
  no_calibration: '這台還沒有可用的校正,先完成上面的步驟。',
  no_image: '還沒有收到影像。',
  no_object: '找不到標準件。整個要在畫面裡,不能碰到邊。',
  several_objects: '畫面裡不只一個東西,只留標準件。',
  too_small: '標準件太小,或邊緣太模糊。',
  not_round: '外形不是圓的。量方塊或棒的寬度請選「寬度」,也看一下有沒有髒汙。',
  not_parallel: '兩側邊不平行。量圓形請選「直徑」,也看一下有沒有髒汙。',
  error: '計算失敗,請再試一次。',
};
const IMG_WHY = (c) => (c > 0 ? `${c} 個角點` : c < 0 ? '大小和其他張不同,沒有用' : '找不到棋盤格,沒有用');
const pct = (v) => `${v > 0 ? '+' : ''}${v.toFixed(Math.abs(v) < 0.1 ? 3 : 2)}%`;
const um = (c) => (mPerPx(c) ? (1000 / mPerPx(c)).toFixed(4) : '—');

const Note = ({ color = AMBER, children, testid }) =>
  <div data-testid={testid} style={{ borderLeft: `4px solid ${color}`, background: '#f6f7f8', padding: '8px 10px', color, lineHeight: 1.5 }}>{children}</div>;
const Head = ({ n, children }) => <div style={{ fontSize: 17, fontWeight: 700, paddingBottom: 10 }}>{n}. {children}</div>;

export function ShotStrip({ shots, onRemove, dim }) {
  return <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
    {shots.map((s) => <div key={s.ts} style={{ width: 128, border: `1px solid ${RULE}`, borderRadius: 6, overflow: 'hidden', background: '#fff' }}>
      {s.thumb ? <img src={s.thumb} alt="" style={{ display: 'block', width: '100%', height: 96, objectFit: 'cover', opacity: dim ? 0.5 : 1 }} />
        : <div style={{ height: 96, background: '#eef0f2' }} />}
      <div style={{ display: 'flex', alignItems: 'center', fontSize: 13, color: DIM }}>
        <span style={{ flex: 1, padding: '0 6px', color: s.color || DIM }}>{s.note || ''}</span>
        <button type="button" aria-label="刪除這張" onClick={() => onRemove(s.ts)}
          style={{ width: 44, height: 44, border: 0, background: 'none', color: RED, fontSize: 20, cursor: 'pointer' }}>✕</button>
      </div>
    </div>)}
  </div>;
}

export function LensCalibPanel({ send, dir, shots, onCapture, onRemove, pauseStream, resumeStream, onScale }) {
  const dispatch = useDispatch();
  const [cur, setCur] = useState();          // undefined: not read yet, null: none
  const [prev, setPrev] = useState(null);
  const [square, setSquare] = useState(undefined);
  const [sure, setSure] = useState(false);
  const [model, setModel] = useState('telecentric');
  const [withOld, setWithOld] = useState(false);
  const [busy, setBusy] = useState('');
  const [msg, setMsg] = useState(null);      // { color, text }
  const [trial, setTrial] = useState(null);  // report of a dry run
  const [accept, setAccept] = useState(false);
  const [shape, setShape] = useState('circle');
  const [nominal, setNominal] = useState(undefined);
  const [gauge, setGauge] = useState(null);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const call = (tl, obj, bin) => new Promise((res, rej) => send(tl, 0, obj, bin, { resolve: res, reject: rej }));
  const acked = (pkts) => (pkts || []).some((p) => p.type === 'SS' && p.data && p.data.ACK === true);
  const part = (pkts, t) => { const p = (pkts || []).find((q) => q.type === t); return p && p.data; };
  const readFile = async (filename) => {
    try { const d = part(await call('LD', { filename }), 'FL'); return d && mPerPx(d) ? d : null; } catch (e) { return null; }
  };
  const writeFile = async (filename, obj) => acked(await call('SV', { filename }, new TextEncoder().encode(JSON.stringify(obj))));

  const reread = async () => {
    const [c, p] = [await readFile(LENS_FILE), await readFile(PREV_FILE)];
    if (!alive.current) return;
    setCur(c); setPrev(p);
    dispatch({ type: 'FILE_lens_calib', data: c });
    if (c) onScale(1 / mPerPx(c));
    return c;
  };
  useEffect(() => { reread().then((c) => c && +c.square_mm > 0 && setSquare(+c.square_mm)); }, []);

  const mine = shots.filter((s) => s.session), old = shots.filter((s) => !s.session);
  const use = withOld ? shots : mine;
  const changed = () => { setTrial(null); setAccept(false); setMsg(null); };
  // The answer on the screen must belong to the pictures and size on the screen.
  const key = `${use.map((s) => s.ts).join()}|${square}|${model}`;
  useEffect(changed, [key]);

  const compute = async () => {
    setBusy('calc'); changed(); setGauge(null); pauseStream();
    try {
      const pkts = await call('RC', { target: 'lens_calibrate', dir, square_mm: square, lens_model: model, dry_run: true,
        files: use.map((s) => s.path.split('/').pop()) });
      const rep = part(pkts, 'RP');
      if (!alive.current) return;
      if (rep && rep.images) setTrial({ ...rep, ok: acked(pkts) && !!rep.calib && rep.calib.ok });
      else setMsg({ color: RED, text: '核心沒有回報結果,請再試一次。' });
    } catch (e) { if (alive.current) setMsg({ color: RED, text: '核心沒有回應,這次沒有改到任何東西。' }); }
    if (alive.current) { resumeStream(); setBusy(''); }
  };

  // The old file is put aside first and put back if the core refuses the new one.
  const install = async (next, done) => {
    setBusy('apply'); setMsg(null);
    let text = done, color = GREEN;
    try {
      if (cur && !(await writeFile(PREV_FILE, cur))) throw new Error('備份不了原本的校正,所以沒有套用。');
      if (!(await writeFile(LENS_FILE, next))) throw new Error('寫入失敗,原本的校正沒有變。');
      if (!acked(await call('RC', { target: 'calib_files_load', lens_calib_path: LENS_FILE }))) {
        if (cur) { await writeFile(LENS_FILE, cur); await call('RC', { target: 'calib_files_load', lens_calib_path: LENS_FILE }); }
        throw new Error(cur ? '核心不接受這個結果,已經放回原本的校正。' : '核心不接受這個結果。');
      }
      setTrial(null); setAccept(false); setGauge(null);
    } catch (e) { color = RED; text = (e && e.message) || '核心沒有回應,請重新進入這一頁確認目前的校正。'; }
    await reread();
    if (alive.current) { setMsg({ color, text }); setBusy(''); }
  };

  const check = async () => {
    setBusy('gauge'); setGauge(null);
    let g = { ok: false, why: 'error' };
    try { g = part(await call('RC', { target: 'scale_check', shape }), 'RP') || g; } catch (e) { /* keep "error" */ }
    if (alive.current) { setGauge(g); setBusy(''); }
  };

  const flags = trial && trial.ok ? judgeCalib(cur, trial.calib, trial.images) : [];
  const d = trial && trial.ok ? sizeChangePct(cur, trial.calib) : undefined;
  const verdict = gauge && gauge.ok ? judgeGauge(nominal, gauge.size_mm) : undefined;
  const hint = verdict && !verdict.ok && cur && cur.square_mm ? likelySquare(cur.square_mm, nominal, gauge.size_mm) : undefined;
  const cornersOf = (s) => { const i = trial && trial.images.find((x) => x.name === s.path.split('/').pop()); return i ? { note: i.corners > 0 ? '可用' : '不能用', color: i.corners > 0 ? GREEN : RED } : {}; };
  const row = { display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' };
  const cell = { padding: '7px 8px', borderBottom: `1px solid ${RULE}`, textAlign: 'right' };

  return <div data-testid="lens-calib" style={{ color: INK, fontSize: 15 }}>
    <div style={CARD}>
      {cur === undefined ? '讀取目前的校正…' : cur === null
        ? <Note color={RED} testid="calib-none">這台<b>還沒有可用的校正</b>,量出來的尺寸不能相信。</Note>
        : <div data-testid="calib-current">目前使用:<b>{um(cur)} µm/px</b>
          <span style={{ color: DIM }}>{cur.calibrated_at ? ` · ${new Date(cur.calibrated_at).toLocaleString('zh-TW', { hour12: false })}` : ''}{cur.square_mm ? ` · 格子 ${cur.square_mm} mm` : ''}</span></div>}
      {msg && <div style={{ paddingTop: 10 }}><Note color={msg.color} testid="calib-msg">{msg.text}</Note></div>}
    </div>

    <div style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Head n={1}>拍棋盤格</Head>
      <div style={{ color: DIM }}>至少 3 張,建議 6 張以上。每張換一個位置,轉一點、稍微傾斜。</div>
      <div style={row}><Btn primary data-testid="calib-capture" disabled={!!busy} onClick={onCapture}>拍一張</Btn><span>這次拍了 {mine.length} 張</span></div>
      <ShotStrip shots={mine.map((s) => ({ ...s, ...cornersOf(s) }))} onRemove={onRemove} />
      {old.length > 0 && <div style={{ background: '#f6f7f8', padding: 10, borderRadius: 6 }}>
        <div data-testid="calib-old">還有 <b>{old.length} 張以前拍的</b>。動過鏡頭、相機或高度,就不能再用。</div>
        <Check testid="calib-use-old" label="鏡頭和高度都沒動過,一起使用" checked={withOld} onChange={setWithOld} />
        <Fold title="看以前的照片" sum={`${old.length} 張`}><ShotStrip dim={!withOld} shots={old.map((s) => ({ ...s, ...cornersOf(s) }))} onRemove={onRemove} /></Fold>
      </div>}
    </div>

    <div style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Head n={2}>計算,比較後再套用</Head>
      <Num testid="calib-square" label="一格的邊長" unit="mm" value={square} min={0.01} max={100} by={0.1} onCommit={(v) => { setSquare(v); setSure(false); }} />
      <Check testid="calib-sure" label={square > 0 ? `我看過棋盤格上的標示,一格是 ${square} mm` : '先填一格的邊長'} checked={sure && square > 0} onChange={(v) => setSure(v && square > 0)} />
      <div style={{ color: DIM, fontSize: 14 }}>填錯時計算不會報錯,但所有尺寸會一起偏掉。</div>
      <Fold title="進階" sum={model === 'telecentric' ? '遠心鏡頭' : '一般鏡頭'}>
        <Seg label="鏡頭種類" value={model} options={[['telecentric', '遠心'], ['perspective', '一般']]} onChange={setModel} />
        {model === 'perspective' && <Note>一般鏡頭的結果沒有固定的 µm/px,不能拿來當這台的尺寸比例,所以不能套用。</Note>}
      </Fold>
      <Btn primary data-testid="calib-run" disabled={!!busy || !(sure && square > 0) || use.length < 3} onClick={compute}>
        {busy === 'calc' ? '計算中…' : use.length < 3 ? `還差 ${3 - use.length} 張照片` : `用 ${use.length} 張計算`}</Btn>
      {trial && !trial.ok && <Note color={RED} testid="calib-fail">算不出來,原本的校正沒有變。{trial.images.filter((i) => i.corners > 0).length < 3
        ? '找得到棋盤格的照片不到 3 張,請看上面標「不能用」的照片。' : '請換幾張角度不同的照片再試。'}</Note>}
      {trial && trial.ok && <div data-testid="calib-trial" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', color: INK }}><tbody>
          <tr style={{ color: DIM }}><td style={{ ...cell, textAlign: 'left' }} /><td style={cell}>目前</td><td style={cell}>這次</td></tr>
          <tr><td style={{ ...cell, textAlign: 'left' }}>µm/px</td><td style={cell}>{um(cur)}</td><td style={{ ...cell, fontWeight: 700 }}>{um(trial.calib)}</td></tr>
          <tr><td style={{ ...cell, textAlign: 'left' }}>誤差 px</td><td style={cell}>{cur ? (+cur.rms_px).toFixed(3) : '—'}</td><td style={cell}>{(+trial.calib.rms_px).toFixed(3)}</td></tr>
        </tbody></table>
        {d !== undefined && <div data-testid="calib-delta" style={{ fontSize: 17, fontWeight: 700, color: flags.includes('jump') ? RED : GREEN }}>套用後,所有尺寸會變 {pct(d)}</div>}
        {flags.includes('jump') && <Note color={RED}>變化超過 {SCALE_JUMP_PCT}%。沒有動過鏡頭、相機或高度的話,通常是<b>一格的邊長填錯</b>,或混到以前的照片。</Note>}
        {flags.includes('rms') && <Note>誤差偏高。可能有照片模糊,或棋盤格不平。</Note>}
        {flags.includes('few') && <Note color={RED}>真正能用的照片不到 3 張,請再拍。</Note>}
        {trial.images.some((i) => i.corners <= 0) && <Fold title="沒用到的照片" sum={`${trial.images.filter((i) => i.corners <= 0).length} 張`}>
          {trial.images.filter((i) => i.corners <= 0).map((i) => <div key={i.name}>{i.name}:{IMG_WHY(i.corners)}</div>)}</Fold>}
        {flags.includes('jump') && <Check testid="calib-accept" label="我知道變化很大,仍然要套用" checked={accept} onChange={setAccept} />}
        <div style={row}>
          <Btn primary data-testid="calib-apply" disabled={!!busy || flags.includes('no_scale') || flags.includes('few') || (flags.includes('jump') && !accept)}
            onClick={() => install({ ...trial.calib, square_mm: square, image_count: trial.images.filter((i) => i.corners > 0).length, calibrated_at: new Date().toISOString() },
              '已經套用。請做第 3 步,用標準件確認一次。')}>{busy === 'apply' ? '套用中…' : '套用'}</Btn>
          <Btn data-testid="calib-discard" disabled={!!busy} onClick={changed}>不套用</Btn>
        </div>
      </div>}
      {prev && cur && !trial && Math.abs(sizeChangePct(cur, prev)) > 1e-7 && <Btn data-testid="calib-restore" disabled={!!busy} onClick={() => install(prev, '已經換回上一次的校正。')}>
        換回上一次({um(prev)} µm/px,尺寸變 {pct(sizeChangePct(cur, prev))})</Btn>}
    </div>

    <div style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Head n={3}>用標準件驗證</Head>
      <div style={{ color: DIM }}>放一個已知尺寸的標準件(塊規、針規、圓片),背光打開,整個在畫面裡。</div>
      <Seg testid="gauge-shape" label="量什麼" value={shape} options={[['circle', '圓的直徑'], ['width', '兩側的寬度']]} onChange={(v) => { setShape(v); setGauge(null); }} />
      <Num testid="gauge-nominal" label="標準件的尺寸" unit="mm" value={nominal} min={0.01} max={500} by={0.1} onCommit={setNominal} />
      <Btn primary data-testid="gauge-run" disabled={!!busy || !cur || !(nominal > 0)} onClick={check}>{busy === 'gauge' ? '量測中…' : '量量看'}</Btn>
      {gauge && !gauge.ok && <Note testid="gauge-why">{GAUGE_WHY[gauge.why] || GAUGE_WHY.error}</Note>}
      {verdict && <div data-testid="gauge-result" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ fontSize: 17, fontWeight: 700, color: verdict.ok ? GREEN : RED }}>{verdict.ok ? '✓ 校正正確' : '✕ 校正可能不對'}</div>
        <div>量到 <b>{gauge.size_mm.toFixed(4)} mm</b>,差 {verdict.diff > 0 ? '+' : ''}{verdict.diff.toFixed(4)} mm({pct(verdict.pct)})</div>
        {!verdict.ok && <Note color={RED}>{hint ? <>一格的邊長可能是 <b>{hint} mm</b>,不是 {cur.square_mm} mm。請確認後重新計算。</>
          : <>差超過 {GAUGE_OK_PCT}%。先確認標準件乾淨、放平、尺寸沒填錯,再重新校正。</>}</Note>}
      </div>}
    </div>
  </div>;
}
