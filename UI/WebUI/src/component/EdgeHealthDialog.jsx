// 設定健檢: will this setup still measure when the part is a little darker, a
// little softer, or sits a little further over -- and if something is NA, which
// one primitive is behind it.
//
// One inspection of the picture on screen with edge_profile on gives every
// caliper's raw profile; _edgeTune.js does the rest here. Settings found by 自動
// 調整 are tried on the core first and written to the def only when the core
// itself measures at least as much with them.
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDispatch, useSelector, useStore } from 'react-redux';
import Modal from 'antd/lib/modal';
import Button from 'antd/lib/button';
import Checkbox from 'antd/lib/checkbox';
import * as DefConfAct from 'REDUX_STORE_SRC/actions/DefConfAct';
import { naReasonText } from 'UTIL/naReason';
import { edgeTune, rootCauses } from '../shapes/_edgeTune';
import { countText, isNG, nameOf, primitiveHealth, readReport, useEdgeInspect, whyWorse } from './edgeInspect';

const LIGHT = { ok: ['#2e7d32', '良好'], warn: ['#ef6c00', '勉強'], bad: ['#c62828', '有問題'] };

const KNOBS = [['polarity', '明暗'], ['min_strength', '強度門檻'], ['sigma', '平滑'], ['span', '跳格'], ['centroid', '質心']];
const POL = { rising: '黑→白', falling: '白→黑', any: '不限' };
function changesOf(a = {}, b = {}) {
  const show = (k, v) => (k === 'polarity' ? POL[v] || v : k === 'span' ? Math.max(2, Number(v) || 0) : Number(v) || 0);
  return KNOBS.map(([k, label]) => [label, show(k, a[k]), show(k, b[k])]).filter(([, x, y]) => x !== y)
    .map(([label, x, y]) => `${label} ${x}→${y}`).join('、');
}

export function EdgeHealthDialog({ onClose }) {
  const store = useStore(), dispatch = useDispatch();
  const locked = useSelector((s) => s.UIData.defConf_lock_level) !== 0;
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState(null);
  const [res, setRes] = useState(null);         // { rep, rows, roots }
  const [tunes, setTunes] = useState(null);     // id -> { edge, before, after }
  const [skip, setSkip] = useState({});         // id -> true: leave this one alone
  const [note, setNote] = useState(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const inspect = useEdgeInspect();
  const shapes = useCallback(() => (store.getState().UIData.edit_info._obj.shapeList || []).filter(Boolean), [store]);

  const run = useCallback(async () => {
    setBusy('檢查中…'); setErr(null); setTunes(null); setSkip({});
    try {
      const rep = readReport(await inspect(null, 'image'));
      if (!alive.current) return;
      const list = shapes(), byId = new Map(list.map((s) => [s.id, s]));
      const rows = !rep.found ? [] : list
        .filter((s) => s.locating === 'caliper' && ['line', 'arc', 'search_point'].includes(s.type))
        .map((s) => {
          const r = rep.prims[s.id];
          return { s, prof: r?.extra?.edge_profile, h: primitiveHealth(s, r) };
        })
        .sort((a, b) => 'bad warn ok'.indexOf(a.h.level) - 'bad warn ok'.indexOf(b.h.level));
      const roots = rep.found ? rootCauses(list, rep.na).map(({ id, victims }) => ({
        shape: byId.get(id), victims: victims.map((v) => byId.get(v)).filter((v) => v.type === 'measure'),
        why: naReasonText(rep.prims[id]?.na_reason),
      })) : [];
      const ng = rep.found ? Object.values(rep.judges).filter((j) => isNG(j) && byId.has(j.id)).map((j) => ({ s: byId.get(j.id), value: j.value })) : [];
      setRes({ rep, rows, roots, ng });
    } catch (e) { if (alive.current) { setErr(e.message); setRes(null); } }
    if (alive.current) setBusy('');
  }, [inspect, shapes]);
  useEffect(() => { run(); }, [run]);

  const tune = () => {
    setBusy('試算參數中…'); setNote(null);
    // Let the label paint before the search takes the thread.
    setTimeout(() => {
      const t = {};
      for (const { s, prof, h } of res.rows) {
        if (h.level === 'ok' || !prof) continue;
        const r = edgeTune(s, prof);
        if (r) t[s.id] = r;
      }
      setTunes(t); setBusy('');
    }, 30);
  };

  const chosen = tunes ? Object.keys(tunes).filter((id) => !skip[id]) : [];
  const apply = async () => {
    setBusy('用核心實測新參數…');
    try {
      const edges = Object.fromEntries(chosen.map((id) => [id, tunes[id].edge]));
      const after = readReport(await inspect(edges, false));
      if (!alive.current) return;
      const before = res.rep, worse = whyWorse(before, after, shapes());
      if (worse) { setNote({ bad: true, text: `沒有套用：${worse}可以取消幾項再試。` }); setBusy(''); return; }
      dispatch(DefConfAct.Shape_List_Update(shapes().map((s) => (edges[s.id] ? { ...s, edge: edges[s.id] } : s))));
      setNote({ text: `已套用 ${chosen.length} 項（原本${countText(before)}；現在${countText(after)}）。還沒存檔。` });
      // The store applies dispatches on a 100 ms throttle; ask again after it.
      setTimeout(() => { if (alive.current) run(); }, 300);
    } catch (e) { if (alive.current) { setErr(e.message); setBusy(''); } }
  };

  const n = (lv) => (res ? res.rows.filter((r) => r.h.level === lv).length : 0);
  const dot = (lv) => <span style={{ flex: '0 0 64px', color: LIGHT[lv][0], fontWeight: 600 }}>● {LIGHT[lv][1]}</span>;
  const tunable = res && res.rows.some((r) => r.h.level !== 'ok' && r.prof);
  const BIG = { height: 40, minWidth: 110 };

  return <Modal visible title="設定健檢" width={640} maskClosable={false} onCancel={onClose}
    footer={<div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', flexWrap: 'wrap' }}>
      <Button style={BIG} disabled={!!busy} onClick={() => { setNote(null); run(); }} data-testid="health-rerun">重新檢查</Button>
      {!tunes && <Button style={BIG} type="primary" disabled={!!busy || !tunable} onClick={tune} data-testid="health-tune">自動調整</Button>}
      {tunes && <Button style={BIG} type="primary" disabled={!!busy || locked || !chosen.length} onClick={apply} data-testid="health-apply">套用 {chosen.length} 項</Button>}
      <Button style={BIG} onClick={onClose}>關閉</Button>
    </div>}>
    <div style={{ maxHeight: '60vh', overflowY: 'auto', lineHeight: 1.6 }} data-testid="health-body">
      <div style={{ color: '#888', fontSize: 12 }}>
        用目前畫面上的圖檢查，並模擬變暗、變亮、變糊、雜訊、零件偏移。想看其他零件，換一張圖再按「重新檢查」。
      </div>
      {busy && <div style={{ padding: '8px 0', fontWeight: 600 }}>{busy}</div>}
      {err && <div style={{ color: LIGHT.bad[0], padding: '8px 0' }}>檢查失敗：{err}</div>}
      {note && <div style={{ color: note.bad ? LIGHT.bad[0] : LIGHT.ok[0], padding: '8px 0' }} data-testid="health-note">{note.text}</div>}
      {res && !res.rep.found && <div style={{ color: LIGHT.bad[0], padding: '8px 0' }}>
        <b>沒有找到零件</b>，所以什麼都量不到。這是定位的問題，不是邊緣參數。<br />{res.rep.why}
      </div>}
      {res && res.roots.length > 0 && <div style={{ border: `1px solid ${LIGHT.bad[0]}`, borderRadius: 4, padding: '6px 10px', margin: '8px 0' }} data-testid="health-roots">
        <b>量不到（NA）的源頭</b>
        {res.roots.map(({ shape, victims, why }) => <div key={shape.id}>
          <b>{nameOf(shape)}</b>{why && `：${why}`}
          {victims.length > 0 && <div style={{ color: '#888', paddingLeft: 12 }}>連帶 {victims.length} 項量測：{victims.map(nameOf).join('、')}</div>}
        </div>)}
      </div>}
      {res && res.ng.length > 0 && <div style={{ border: `1px solid ${LIGHT.warn[0]}`, borderRadius: 4, padding: '6px 10px', margin: '8px 0' }} data-testid="health-ng">
        <b>這張圖上不合格的量測</b>
        <div style={{ color: '#888' }}>如果這是良品，可能是抓到別的邊、明暗設反，或上下限設錯。</div>
        {res.ng.map(({ s, value }) => <div key={s.id}>{nameOf(s)}：{value.toFixed(3)}</div>)}
      </div>}
      {res && res.rep.found && <div style={{ margin: '8px 0', fontWeight: 600 }} data-testid="health-count"
        data-ok={n('ok')} data-warn={n('warn')} data-bad={n('bad')}>
        良好 {n('ok')}　勉強 {n('warn')}　有問題 {n('bad')}
      </div>}
      {tunes && !Object.keys(tunes).length && <div style={{ padding: '4px 0' }}>
        找不到更好的參數。要處理的是上面寫的原因：位置、搜尋範圍、打光或對焦。
      </div>}
      {tunes && locked && Object.keys(tunes).length > 0 && <div style={{ color: LIGHT.warn[0] }}>配方目前是唯讀，解鎖後才能套用。</div>}
      {res && res.rows.map(({ s, h }) => {
        const t = tunes && tunes[s.id];
        return <div key={s.id} data-testid={`health-row-${s.id}`} data-level={h.level}
          style={{ display: 'flex', gap: 8, padding: '6px 0', borderTop: '1px solid rgba(128,128,128,.25)' }}>
          {dot(h.level)}
          <div style={{ flex: 1, minWidth: 0 }}>
            <b>{nameOf(s)}</b>
            {h.reasons.map((r, i) => <div key={i}>{r}</div>)}
            {t && <Checkbox checked={!skip[s.id]} disabled={!!busy} style={{ padding: '6px 0' }}
              onChange={(e) => setSkip({ ...skip, [s.id]: !e.target.checked })}>
              建議：{changesOf(s.edge, t.edge)}　→　<span style={{ color: LIGHT[t.after.level][0] }}>{LIGHT[t.after.level][1]}</span>
              {t.after.reasons.length > 0 && `（${t.after.reasons.join('；')}）`}
            </Checkbox>}
            {tunes && !t && h.level !== 'ok' && <div style={{ color: '#888' }}>改參數沒有幫助</div>}
          </div>
        </div>;
      })}
    </div>
  </Modal>;
}
