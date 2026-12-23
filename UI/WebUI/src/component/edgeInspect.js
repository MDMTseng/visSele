// Inspect the picture on screen with edge_profile on, and read the answer.
// Shared by the health check (every primitive) and the sheet of one primitive.
import { useCallback } from 'react';
import { useDispatch, useStore } from 'react-redux';
import * as UIAct from 'REDUX_STORE_SRC/actions/UIAct';
import BPG_Protocol from 'UTIL/BPG_Protocol.js';
import { defFileGeneration, stampRefImagePath } from 'UTIL/MISC_Util';
import { naReasonText } from 'UTIL/naReason';
import { inspectSummary } from '../sbmInspectResult';
import { edgeHealth } from '../shapes/_edgeTune';

const ST = BPG_Protocol.INSPECTION_STATUS;
const TYPE = { line: '線', arc: '弧', search_point: '點', aux_point: '輔助點', aux_line: '輔助線', measure: '量測' };
export const typeName = (type) => TYPE[type] || type;
export const nameOf = (s) => s.name || `${typeName(s.type)} ${s.id}`;
export const isNA = (r) => r.status === ST.NA || r.status === ST.UNSET;

// What one report says, by feature id.
export function readReport(rp) {
  const obj = rp?.reports?.[0]?.reports?.[0];
  if (!obj) return { found: false, why: inspectSummary(rp).why };
  const prims = {}, judges = {};
  for (const k of ['detectedLines', 'detectedCircles', 'searchPoints', 'auxPoints'])
    for (const r of obj[k] || []) prims[r.id] = r;
  // NAasNG turns an NA into an NG; the value is still missing.
  for (const j of obj.judgeReports || []) judges[j.id] = { ...j, na: isNA(j) || !Number.isFinite(j.value) };
  const na = [...Object.values(prims).filter(isNA), ...Object.values(judges).filter((j) => j.na)].map((r) => r.id);
  const ok = Object.values(judges).filter((j) => j.status === ST.SUCCESS).length;
  return { found: true, prims, judges, na, ok, nJudge: Object.keys(judges).length };
}

export const isNG = (j) => !j.na && j.status === ST.FAILURE;

// { level, reasons, ... } for one primitive from its report row.
export function primitiveHealth(shape, r) {
  const prof = r?.extra?.edge_profile, h = prof ? edgeHealth(shape, prof) : null;
  if (r && isNA(r)) {
    const why = naReasonText(r.na_reason);
    return { ...(h || {}), level: 'bad', reasons: (h && h.level === 'bad' && h.reasons.length) ? h.reasons : [why || '量不到，核心沒有給原因'] };
  }
  return h || { level: 'warn', reasons: ['核心沒有回報這一項'] };
}

export const countText = (r) => (r.found
  ? `量得到 ${r.nJudge - Object.values(r.judges).filter((j) => j.na).length}/${r.nJudge} 項、合格 ${r.ok} 項` : '找不到零件');

// Why `after` must not replace `before`, or null. Not worse as a whole, and no
// single measure that passed may stop passing: a better total can hide one that
// moved to another edge.
export function whyWorse(before, after, shapes) {
  const byId = new Map(shapes.map((x) => [x.id, x]));
  const broke = !after.found ? [] : Object.values(before.judges)
    .filter((j) => j.status === ST.SUCCESS && after.judges[j.id]?.status !== ST.SUCCESS && byId.has(j.id)).map((j) => nameOf(byId.get(j.id)));
  if (after.found && !broke.length && after.na.length <= before.na.length) return null;
  return `核心實測後比原本差（原本${countText(before)}；新參數${countText(after)}）。`
    + (broke.length ? `原本合格、改了會變不合格或量不到：${broke.join('、')}。` : '');
}

// inspect(edges, show) -> report data. `edges` (id -> edge block) is laid over
// the generated def, so a trial never touches the editor's own shapes. `show`:
// put the report (and, with 'image', the picture) on the canvas.
export function useEdgeInspect() {
  const store = useStore(), dispatch = useDispatch();
  return useCallback((edges, show) => new Promise((resolve, reject) => {
    const st = store.getState(), id = st.ConnInfo.CORE_ID, info = st.UIData.edit_info;
    if (!id) { reject(new Error('核心沒有連線')); return; }
    let def;
    try { def = defFileGeneration(info); stampRefImagePath(def, info); }
    catch (e) { reject(new Error('設定檔產生失敗：' + ((e && e.message) || e))); return; }
    if (edges) {
      const fs = def.featureSet[0];
      fs.features = fs.features.map((f) => (edges[f.id] ? { ...f, edge: edges[f.id] } : f));
    }
    const emit = (on) => dispatch(UIAct.EV_WS_SEND_BPG(id, 'ST', 0, { DEBUG_EMIT: { edge_profile: on } }));
    const timer = setTimeout(() => done(reject, new Error('核心 20 秒沒有回應')), 20000);
    let over = false;
    function done(f, v) { if (over) return; over = true; clearTimeout(timer); emit(false); f(v); }
    emit(true);
    dispatch(UIAct.EV_WS_SEND_BPG(id, 'II', 0, {
      definfo: def, imgsrc: '__CACHE_IMG__',
      img_property: { calibInfo: { type: 'disable', mmpp: def.featureSet[0].mmpp } },
    }, undefined, {
      resolve: (pkts) => {
        const RP = (pkts || []).find((p) => p.type === 'RP');
        if (!RP) { done(reject, new Error('核心沒有回報檢測結果')); return; }
        if (show) for (const p of [RP, show === 'image' && pkts.find((q) => q.type === 'IM')]) {
          const a = p && BPG_Protocol.map_BPG_Packet2Act(p);
          if (a) { a.IGNORE_DEFCONF_LOCK = true; dispatch(a); }
        }
        done(resolve, RP.data);
      },
      reject: (e) => done(reject, e instanceof Error ? e : new Error(String(e))),
    }));
  }), [store, dispatch]);
}
