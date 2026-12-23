// The edge response drawn ON the picture, beside the calipers that measured it,
// turned with them: the peak lines up with the edge it came from. The threshold
// is a line across the plot with a grip a finger can take.
import { arcSweep } from 'UTIL/MathTools';
import { arcCaliperAnchors, lineCaliperAnchors, resolveCaliper, CALIPER_MIN_COUNT_ARC, CALIPER_MIN_COUNT_LINE } from '../shapes/_caliperFields';
import { scaleOf } from '../shapes/_edgeCurves';

const PLOT_W = 150, GAP = 8, GRIP = 11, GRIP_HIT = 26, MAX_CURVES = 12;   // css px
const C = { bg: 'rgba(21,24,27,0.86)', pass: '#ffd24a', off: '#8d979f', thr: '#ff7a6e', pick: '#5fd68a', dotOk: '#4fbf73' };

// anchors[k]: where caliper k of the payload sits, n = the way its samples run.
// On a turned-over part the core counts them from the other end.
// ends: the two places a plot can stand, `out` pointing away from the calipers.
export function overlayGeometry(shape, { db_obj, shapeList, flipped }) {
  const half = Number(shape.margin) || 0;
  if (!(half > 0)) return null;
  const order = (a) => (flipped ? a.slice().reverse() : a);
  if (shape.type === 'line') {
    if (!shape.pt1 || !shape.pt2) return null;
    const { count, width } = resolveCaliper(shape.caliper, CALIPER_MIN_COUNT_LINE);
    const { anchors, normal: n, tangent: t } = lineCaliperAnchors(shape.pt1, shape.pt2, count);
    const a = anchors.map((p) => ({ x: p.x, y: p.y, n }));
    return { half, along: width / 2, anchors: order(a), ends: [{ ...a[count - 1], out: t }, { ...a[0], out: { x: -t.x, y: -t.y } }] };
  }
  if (shape.type === 'arc') {
    if (!shape.pt1 || !shape.pt2 || !shape.pt3) return null;
    const { count, width } = resolveCaliper(shape.caliper, CALIPER_MIN_COUNT_ARC);
    const c = arcSweep(shape.pt1, shape.pt2, shape.pt3);
    if (!Number.isFinite(c.r)) return null;
    const a = arcCaliperAnchors(c.x, c.y, c.r, c.a0, c.a1, count).map((p) => ({ x: p.x, y: p.y, n: { x: p.nx, y: p.ny } }));
    const s = c.a1 >= c.a0 ? 1 : -1, end = (p, k) => ({ ...p, out: { x: -p.n.y * k, y: p.n.x * k } });
    return { half, along: width / 2, anchors: order(a), ends: [end(a[count - 1], s), end(a[0], -s)] };
  }
  if (shape.type === 'search_point') {
    if (!shape.pt1 || !shape.ref || !shape.ref[0]) return null;
    const v = db_obj.shapeVectorParse(shape, shapeList);
    if (!v || !Number.isFinite(v.x)) return null;
    const k = shape.search_far ? 1 : -1, n = { x: -v.y * k, y: v.x * k }, a = { x: shape.pt1.x, y: shape.pt1.y, n };
    const t = { x: v.x, y: v.y };
    return { half, along: (Number(shape.width) || 0) / 2, anchors: [a], ends: [{ ...a, out: t }, { ...a, out: { x: -t.x, y: -t.y } }] };
  }
  return null;
}

// Where the plot lands on the canvas, in its own pixels: u = strength 0..1,
// v = -1..1 across the search window.
function frameAt(end, geom, M, dpr) {
  const lin = (p) => ({ x: M.a * p.x + M.c * p.y, y: M.b * p.x + M.d * p.y });
  const unit = (p) => { const l = Math.hypot(p.x, p.y) || 1; return { x: p.x / l, y: p.y / l, l }; };
  const c = lin(end), o = unit(lin(end.out)), n = unit(lin(end.n));
  const push = o.l * geom.along + GAP * dpr, h = n.l * geom.half, w = PLOT_W * dpr;
  const O = { x: c.x + M.e + o.x * push, y: c.y + M.f + o.y * push };
  const at = (u, v) => ({ x: O.x + o.x * u * w + n.x * v * h, y: O.y + o.y * u * w + n.y * v * h });
  return { at, o, n, w, h };
}

// The end with more of its plot inside the picture area. On a tie the one that
// points away from the part, whose centre is the origin of these coordinates.
export function overlayFrame(geom, M, canvas, dpr) {
  const inside = (p) => p.x >= 0 && p.y >= 0 && p.x <= canvas.width && p.y <= canvas.height;
  const away = (e) => (e.x * e.out.x + e.y * e.out.y) / (1 + Math.hypot(e.x, e.y));
  const all = geom.ends.slice().sort((a, b) => away(b) - away(a)).map((e) => frameAt(e, geom, M, dpr));
  const score = (f) => [[0, -1], [1, -1], [0, 1], [1, 1], [0.5, 1.2]].filter(([u, v]) => inside(f.at(u, v))).length;
  return all.reduce((a, b) => (score(b) > score(a) ? b : a));
}

export function gripAt(frame, thr, model, dpr) {
  const u = Math.min(1, Math.max(0, thr / scaleOf(model))), p = frame.at(u, 1), d = GRIP * 1.2 * dpr;
  return { u, x: p.x + frame.n.x * d, y: p.y + frame.n.y * d };
}
export const gripHit = (g, pos, dpr) => Math.hypot(pos.x - g.x, pos.y - g.y) <= GRIP_HIT * dpr;
// Threshold under a finger that took the grip `du` away from its centre.
export function thrFrom(frame, pos, model, du = 0) {
  const p0 = frame.at(0, 0), u = ((pos.x - p0.x) * frame.o.x + (pos.y - p0.y) * frame.o.y) / frame.w;
  return Math.round(Math.min(1, Math.max(0, u - du)) * scaleOf(model));
}

// ctx must be in canvas pixels (identity transform).
export function drawEdgeOverlay(ctx, { frame, geom, model, thr, M, dpr, dots, grip }) {
  const max = scaleOf(model), P = (u, v) => frame.at(Math.min(1, u), v);
  const path = (pts) => { ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); };
  ctx.save();
  ctx.setLineDash([]); ctx.lineJoin = 'round';

  // What each caliper answers under the settings on screen, until the core has.
  if (dots && model.kind === 'curves') geom.anchors.forEach((a, k) => {
    const c = model.curves[k];
    if (!c) return;
    const v = (c.hit === null ? 0 : c.hit) * geom.half, x = a.x + a.n.x * v, y = a.y + a.n.y * v;
    ctx.beginPath(); ctx.arc(M.a * x + M.c * y + M.e, M.b * x + M.d * y + M.f, 4.5 * dpr, 0, 2 * Math.PI);
    ctx.fillStyle = c.hit === null ? C.off : C.dotOk; ctx.fill();
    ctx.lineWidth = dpr; ctx.strokeStyle = '#15181b'; ctx.stroke();
  });

  path([P(0, -1), P(1, -1), P(1, 1), P(0, 1)]); ctx.closePath(); ctx.fillStyle = C.bg; ctx.fill();
  path([P(0, -1), P(0, 1)]); ctx.lineWidth = dpr; ctx.strokeStyle = C.off; ctx.stroke();

  let pick = null;
  if (model.kind === 'curves') {
    const n = model.curves.length, some = n <= MAX_CURVES ? model.curves.map((_, k) => k)
      : [...new Set([...Array.from({ length: MAX_CURVES }, (_, i) => Math.round(i * (n - 1) / (MAX_CURVES - 1))), model.weak])];
    for (const k of some.sort((a, b) => (a === model.weak) - (b === model.weak))) {   // the weakest on top
      const c = model.curves[k], w = k === model.weak;
      path(c.y.map((s, j) => P(s / max, model.vAt(j))));
      ctx.lineWidth = (w ? 2.4 : 1.3) * dpr; ctx.globalAlpha = w ? 1 : 0.55;
      ctx.strokeStyle = c.hit === null ? C.off : C.pass; ctx.stroke();
    }
    ctx.globalAlpha = 1;
    const hits = model.curves.map((c) => c.hit).filter((v) => v !== null).sort((a, b) => a - b);
    if (hits.length) pick = hits[hits.length >> 1];
  } else {
    for (const pass of [false, true]) {
      ctx.beginPath();
      for (const d of model.dots) if (d.pass === pass) { const p = P(d.s / max, d.v); ctx.moveTo(p.x + 2 * dpr, p.y); ctx.arc(p.x, p.y, 2 * dpr, 0, 2 * Math.PI); }
      ctx.fillStyle = pass ? C.pass : C.off; ctx.fill();
    }
    pick = model.hit;
  }
  if (pick !== null) {
    path([P(0, pick), P(1, pick)]); ctx.setLineDash([3 * dpr, 4 * dpr]);
    ctx.lineWidth = 1.6 * dpr; ctx.strokeStyle = C.pick; ctx.stroke(); ctx.setLineDash([]);
  }

  const u = Math.min(1, Math.max(0, thr / max));
  path([P(u, -1), P(u, 1)]); ctx.lineWidth = 2.4 * dpr; ctx.strokeStyle = C.thr; ctx.stroke();
  const g = gripAt(frame, thr, model, dpr), tip = P(u, 1);
  if (grip) {
    path([tip, g]); ctx.stroke();
    ctx.beginPath(); ctx.arc(g.x, g.y, GRIP * dpr, 0, 2 * Math.PI); ctx.fillStyle = C.thr; ctx.fill();
    ctx.lineWidth = 2 * dpr; ctx.strokeStyle = '#fff'; ctx.stroke();
  }
  // Upright whatever way the plot is turned, just past its far edge.
  const text = String(Math.round(thr)) + (thr > max ? ' ›' : ''), t = P(u, -1);
  ctx.font = `700 ${14 * dpr}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  const x = t.x - frame.n.x * 13 * dpr, y = t.y - frame.n.y * 13 * dpr, w = ctx.measureText(text).width / 2 + 5 * dpr;
  ctx.fillStyle = C.bg; ctx.fillRect(x - w, y - 10 * dpr, 2 * w, 20 * dpr);
  ctx.fillStyle = '#ff9d94'; ctx.fillText(text, x, y + dpr);
  ctx.restore();
}
