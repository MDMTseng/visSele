// The new sheet of a line, an arc or a search point that measures with
// calipers: is it good and why, then the three settings that matter, then the
// rest folded away with its present value on the lid.
//
// Selecting the shape, or committing any change to it, inspects the picture on
// screen once. The threshold needs no inspection to follow: the payload in hand
// answers for every value, here and on the picture (canvas/edgeOverlay.js).
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'react-redux';
import { B } from './bounds';
import { translate, TextField, RefSlot } from './primitives.jsx';
import { Btn, CARD, Check, DIM, Fold, LEVEL, Num, Seg } from '../../component/setupKit.jsx';
import { primitiveHealth, readReport, useEdgeInspect, whyWorse } from '../../component/edgeInspect';
import { edgeCurves, geomKey, scaleOf } from '../_edgeCurves';
import { edgeTune } from '../_edgeTune';
import { effectiveCentroid, EDGE_SPAN_MIN } from '../_edgeAuto';
import { caliperConfigProblem, CALIPER_MIN_COUNT_ARC, CALIPER_MIN_COUNT_LINE } from '../_caliperFields';
import { arcSweep } from 'UTIL/MathTools';
import { Shape_Attr_Fill } from 'UTIL/InspectionEditorLogic';

const HANDLED = ['line', 'arc', 'search_point'];
export const primitiveSheetFor = (s) => !!s && s.locating === 'caliper' && HANDLED.includes(s.type);
const METHODS = ['strongest', 'first', 'last', 'middle', 'nth'];
const FITS = { line: ['ls', 'front', 'back'], arc: ['ls', 'outer', 'inner'] };
const TWO = { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start' }, COL = { flex: '1 1 300px', minWidth: 0 };
const wrap360 = (v) => ((Number(v) % 360) + 360) % 360;
// Everything a new inspection could answer differently.
const measureKey = (raw) => {
  if (!raw) return '';
  const s = Shape_Attr_Fill(raw);
  return geomKey(s) + JSON.stringify([s.edge, s.caliper, s.fit_mode, s.direction]);
};

function Select({ label, value, options, onChange, testid }) {
  return <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
    <span style={{ flex: 1 }}>{label}</span>
    <select data-testid={testid} value={value} onChange={(e) => onChange(e.target.value)}
      style={{ height: 44, minWidth: 130, fontSize: 15, color: '#1d2329', background: '#fff', border: '1px solid #b5bdc5', borderRadius: 6, padding: '0 8px' }}>
      {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
    </select>
  </label>;
}

export function PrimitiveSheet({ shape, shapeList, dict, locked, ecCanvas, onUpdate, onTracePick }) {
  const store = useStore(), inspect = useEdgeInspect();
  const t = (key) => translate(dict, shape.type, key);
  const sp = shape.type === 'search_point', edge = shape.edge || {}, cal = shape.caliper || {};
  const update = (patch) => onUpdate({ ...shape, ...patch });
  const setEdge = (patch) => update({ edge: { ...edge, ...patch } });
  const setCal = (patch) => update({ caliper: { ...cal, ...patch } });

  const [ans, setAns] = useState(null);        // { key, mkey, rep, row, profile } of the last inspection
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState(null);
  const [note, setNote] = useState(null);
  const [pend, setPend] = useState(null);      // threshold under the finger

  // ---- ask the core ----
  const alive = useRef(true), run = useRef({ on: false, again: false });
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const stored = shapeList.find((s) => s && s.id === shape.id), want = measureKey(stored);
  const ask = async () => {
    if (run.current.on) { run.current.again = true; return; }
    const now = (store.getState().UIData.edit_info._obj.shapeList || []).find((s) => s && s.id === shape.id);
    if (!now) return;
    run.current.on = true; setBusy(true);
    try {
      const rep = readReport(await inspect(null, 'report'));
      if (alive.current) {
        const row = rep.found ? rep.prims[now.id] : null;
        setAns({ key: geomKey(now), mkey: measureKey(now), rep, row, profile: row?.extra?.edge_profile || null });
        setErr(null);
      }
    } catch (e) { if (alive.current) { setErr(e.message); setAns(null); } }
    run.current.on = false;
    if (!alive.current) return;
    if (run.current.again) { run.current.again = false; ask(); } else setBusy(false);
  };
  useEffect(() => {
    if (!want) return undefined;
    const id = setTimeout(ask, 300);
    return () => clearTimeout(id);
    // eslint-disable-next-line
  }, [want]);
  useEffect(() => { setNote(null); setPend(null); }, [shape.id]);

  // ---- what it means for the settings on screen ----
  const stale = !ans || ans.key !== geomKey(shape), thr = pend === null ? Number(edge.min_strength) || 0 : pend;
  const mine = measureKey(shape);
  const seen = useMemo(() => ({ ...shape, edge: { ...edge, min_strength: thr } }), [mine, thr]);
  const answered = !stale && pend === null && ans.mkey === mine;
  const model = useMemo(() => (stale || !ans.profile ? null : edgeCurves(seen, ans.profile, answered)), [seen, ans, stale, answered]);
  const health = useMemo(() => {
    if (stale || !ans.rep.found) return null;
    // Until the core has answered for these settings, the NA it reported is
    // about the old ones: judge from the profile alone.
    return primitiveHealth(seen, answered || !ans.profile ? ans.row : { extra: { edge_profile: ans.profile } });
  }, [seen, ans, stale, answered]);

  // ---- the plot on the picture ----
  const commitThr = (v) => { setPend(null); setNote(null); if (v !== (Number(edge.min_strength) || 0)) setEdge({ min_strength: v }); };
  const latest = useRef(commitThr); latest.current = commitThr;
  useEffect(() => {
    if (!ecCanvas) return;
    ecCanvas.setEdgeOverlay(!model ? null : {
      key: ans.key, model, thr, live: !answered,
      onThr: locked ? undefined : (v, done) => (done ? latest.current(v) : setPend(v)),
    });
  }, [ecCanvas, model, thr, answered, locked]);
  useEffect(() => () => { if (ecCanvas) ecCanvas.setEdgeOverlay(null); }, [ecCanvas]);

  // ---- automatic ----
  const tune = async () => {
    const r = ans && ans.profile && edgeTune(shape, ans.profile);
    if (!r) { setNote({ text: '找不到更好的參數。要處理的是上面寫的原因：位置、搜尋範圍、打光或對焦。' }); return; }
    setBusy(true); setNote(null);
    try {
      const after = readReport(await inspect({ [shape.id]: r.edge }, false));
      if (!alive.current) return;
      const worse = whyWorse(ans.rep, after, shapeList.filter(Boolean));
      if (worse) setNote({ bad: true, text: `沒有套用：${worse}` });
      else { update({ edge: r.edge }); setNote({ text: '已調整。還沒存檔。' }); }
    } catch (e) { if (alive.current) setErr(e.message); }
    if (alive.current) setBusy(false);
  };

  // ---- the page ----
  const lv = health ? LEVEL[health.level] : [DIM, busy ? '檢查中…' : '還沒檢查', '…'];
  const top = model ? Math.ceil(Math.max(scaleOf(model), thr)) : Math.max(255, thr);
  const weakest = model && (sp ? health?.weakest : model.curves[model.weak].top);
  const minCount = shape.type === 'arc' ? CALIPER_MIN_COUNT_ARC : CALIPER_MIN_COUNT_LINE;
  const problem = !sp && caliperConfigProblem(cal, minCount);
  const length = sp || !shape.pt1 || !shape.pt2 ? 0 : shape.type === 'arc'
    ? (shape.pt3 ? arcSweep(shape.pt1, shape.pt2, shape.pt3).length : 0) : Math.hypot(shape.pt2.x - shape.pt1.x, shape.pt2.y - shape.pt1.y);
  const fill = length > 0 ? parseFloat((length / Math.max(1, (Number(cal.count) || 1) - 1)).toFixed(4)) : 0;
  const sigma = Number(edge.sigma) || 0, span = Math.max(EDGE_SPAN_MIN, Number(edge.span) || 0), cen = effectiveCentroid(edge);
  const soft = [sigma > 0 && `平滑 ${sigma}`, span > EDGE_SPAN_MIN && `跳格 ${span}`, cen > 0 && `質心 ${cen}`].filter(Boolean).join('、');
  const opts = (a) => a.map((v) => [v, t('opt_' + v)]);
  const slideEnd = () => { if (pend !== null) commitThr(pend); };

  return <div data-testid="prim-sheet" data-level={health ? health.level : ''} data-busy={busy ? 1 : 0} data-answered={answered ? 1 : 0} style={TWO}>
    <div style={COL}>
      <div style={CARD}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 700, color: lv[0] }}>
          <span aria-hidden="true" style={{ width: 20, height: 20, borderRadius: 10, background: lv[0], color: '#fff', fontSize: 13, lineHeight: '20px', textAlign: 'center', flex: 'none' }}>{lv[2]}</span>
          {lv[1]}{busy && health && <span style={{ color: DIM, fontWeight: 400, fontSize: 13 }}>檢查中…</span>}
        </div>
        <div style={{ fontSize: 14, color: '#454e57', paddingTop: 4, lineHeight: 1.5 }} data-testid="prim-why">
          {err ? <span style={{ color: LEVEL.bad[0] }}>檢查失敗：{err}</span>
            : ans && !ans.rep.found ? <span style={{ color: LEVEL.bad[0] }}>沒有找到零件，所以量不到。這是定位的問題，不是這裡的參數。{ans.rep.why}</span>
              : health ? (health.reasons.length ? health.reasons.map((r, i) => <div key={i}>{r}</div>) : '變暗、變糊、零件偏一點都還量得到。') : null}
          {problem && <div style={{ color: LEVEL.bad[0] }}>{problem}</div>}
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 14, color: '#454e57', paddingTop: 8, minHeight: 28 }} data-testid="prim-margin">
          {model && weakest > 0 && <><span>{sp ? '邊的強度' : '最弱的邊'} {Math.round(weakest)}</span>
            <span>{thr <= 0 ? '沒有門檻' : weakest <= thr ? '比門檻低' : `門檻的 ${(weakest / thr).toFixed(1)} 倍`}</span></>}
          {model && !sp && <span>抓到 {model.found}/{model.count} 支</span>}
        </div>
        <label style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <span style={{ flex: 'none' }}>強度門檻</span>
          <input type="range" min="0" max={top} step="1" value={thr} data-testid="prim-thr" onChange={(e) => setPend(Number(e.target.value))}
            onPointerUp={slideEnd} onTouchEnd={slideEnd} onKeyUp={slideEnd} onBlur={slideEnd} style={{ flex: 1, minWidth: 0, height: 44, accentColor: '#2f74d0' }} />
          <b style={{ width: 38, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{Math.round(thr)}</b>
        </label>
        <Btn primary style={{ width: '100%' }} data-testid="prim-auto" disabled={busy || !health || health.level === 'ok'} onClick={tune}>自動調整</Btn>
        {note && <div data-testid="prim-note" style={{ paddingTop: 8, fontSize: 14, lineHeight: 1.5, color: note.bad ? LEVEL.bad[0] : '#454e57' }}>{note.text}</div>}
      </div>
    </div>

    <div style={COL}>
      <div style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 12 }}>
        <Seg label="邊的方向" testid="prim-pol" value={edge.polarity} options={opts(['falling', 'rising', 'any'])} onChange={(polarity) => setEdge({ polarity })} />
        <Num {...B.margin} label="搜尋範圍" unit="±mm" testid="prim-range" value={shape.margin} onCommit={(margin) => update({ margin })} />
        {sp && <>
          <Num {...B.width} label="寬度" unit="mm" value={shape.width} onCommit={(width) => update({ width })} />
          <Num label="角度" unit="°" by={5} value={shape.angleDeg} onCommit={(v) => update({ angleDeg: wrap360(v) })} />
          <Seg label="從哪一側開始找" value={!!shape.search_far} options={[[false, '這一側'], [true, '對面']]} onChange={(search_far) => update({ search_far })} />
        </>}
      </div>

      {sp ? <>
        <Fold title="選邊" sum={t('opt_' + edge.method)} testid="fold-pick">
          <Select label={t('method')} value={edge.method} options={opts(METHODS)} onChange={(method) => setEdge({ method })} />
          {edge.method === 'nth' && <Num {...B.nth} label={t('nth')} value={edge.nth} onCommit={(nth) => setEdge({ nth })} />}
          <Num {...B.include_range} label={t('include_range')} unit="mm" value={edge.include_range} onCommit={(include_range) => setEdge({ include_range })} />
          <Num {...B.manual_offset} label={t('manual_offset')} unit="mm" value={edge.manual_offset} onCommit={(manual_offset) => setEdge({ manual_offset })} />
        </Fold>
        <Fold title="定位錨點" sum={shape.locating_anchor ? (shape.anchor_corner ? '角點' : '邊') : '不是'} testid="fold-anchor">
          <Check label="當作定位錨點" checked={shape.locating_anchor} onChange={(locating_anchor) => update({ locating_anchor })} />
          {shape.locating_anchor && <Check label={t('anchor_corner')} checked={shape.anchor_corner} onChange={(anchor_corner) => update({ anchor_corner })} />}
        </Fold>
      </> : <>
        <Fold title="糊邊處理" sum={soft || '未使用'} testid="fold-soft">
          <div style={{ fontSize: 13, color: DIM, lineHeight: 1.5 }}>邊很糊時，把跳格調到接近糊的寬度。質心門檻 0 是只看最強的點。</div>
          <Num {...B.sigma} label="平滑" unit="px" by={1} value={sigma} onCommit={(v) => setEdge({ sigma: v })} />
          <Num {...B.span} label="跳格" unit="px" testid="prim-span" value={span} onCommit={(v) => setEdge({ span: v })} />
          <Num {...B.centroid} label="質心門檻" by={0.05} value={cen} onCommit={(v) => setEdge({ centroid: v })} />
          {soft && <Btn onClick={() => setEdge({ sigma: 0, span: EDGE_SPAN_MIN, centroid: 0 })}>還原預設</Btn>}
        </Fold>
        <Fold title="卡尺" sum={`${cal.count ?? '—'} 支，至少 ${cal.min_inliers ?? '—'} 支`} testid="fold-cal">
          <Num {...(shape.type === 'arc' ? B.count_arc : B.count_line)} label="支數" value={cal.count} onCommit={(count) => setCal({ count })} />
          <Num {...B.cal_width} label="寬" unit="mm" value={cal.width} onCommit={(width) => setCal({ width })}
            extra={fill > 0 && <Btn style={{ height: 42 }} onClick={() => setCal({ width: fill })}>{t('fill')}</Btn>} />
          <Num {...B.min_inliers} max={cal.count} label={t('min_inliers')} value={cal.min_inliers} onCommit={(min_inliers) => setCal({ min_inliers })} />
          <Num {...B.max_error} label={t('max_error')} unit="mm" value={cal.max_error} onCommit={(max_error) => setCal({ max_error })} />
        </Fold>
        <Fold title="選邊與擬合" sum={`${t('opt_' + edge.method)}，${t('opt_' + (shape.fit_mode || 'ls'))}`} testid="fold-pick">
          <Select label={t('method')} value={edge.method} options={opts(METHODS)} onChange={(method) => setEdge({ method })} />
          {edge.method === 'nth' && <Num {...B.nth} label={t('nth')} value={edge.nth} onCommit={(nth) => setEdge({ nth })} />}
          <Select label={t('fit_mode')} value={shape.fit_mode || 'ls'} options={opts(FITS[shape.type])} onChange={(fit_mode) => update({ fit_mode })} />
          {shape.type === 'arc' && <Check label={t('direction')} checked={shape.direction === -1} onChange={(v) => update({ direction: v ? -1 : 1 })} />}
        </Fold>
      </>}
      <Fold title={sp ? '名稱與參照' : '名稱'} sum={shape.name} testid="fold-name">
        <TextField label={t('name')} value={shape.name} onCommit={(name) => update({ name })} />
        {sp && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><span style={{ flex: 1 }}>垂直於</span>
          <RefSlot emptyLabel={t('pick_ref')} refEntry={shape.ref && shape.ref[0]} shapeList={shapeList} onPick={() => onTracePick(['ref', '0'])} /></div>}
      </Fold>
    </div>
  </div>;
}
