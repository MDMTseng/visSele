// The edge response of ONE primitive, ready to draw: what each caliper saw,
// how strong its edge is and whether the present settings accept it. All from
// one inspection's payload, so it follows a slider without asking the core.
//
// Pure: no React, no store, no canvas.
import { gradientOf, profileHit } from './_edgeTune.js';
import { resolveCaliper, CALIPER_MIN_COUNT_ARC, CALIPER_MIN_COUNT_LINE } from './_caliperFields.js';

// The part of a shape its payload was measured with. A line's payload is the raw
// gray, so every edge setting can be tried on it; a search point's candidates
// are already filtered by its own polarity. The same for a shape as stored and
// for one with its defaults filled in: the canvas holds the first, the sheet
// the second.
export function geomKey(s) {
  if (!s) return '';
  const sp = s.type === 'search_point';
  const xy = (p) => (p ? [p.x, p.y] : 0);
  return JSON.stringify([s.id, s.type, xy(s.pt1), xy(s.pt2), xy(s.pt3), Number(s.margin) || 0,
    ...(sp ? [Number(s.width) || 0, Number(s.angleDeg) || 0, !!s.search_far, (s.ref || []).map((r) => r && r.id), s.edge?.polarity || '']
      : Object.values(resolveCaliper(s.caliper, 0)))]);
}

// { kind:'curves', curves:[{ y:[0..], top, hit }], weak, peak, found, need, count }
//   v of sample j is -1..1 across the search window; hit is a v or null
// { kind:'dots', dots:[{ v, s, pass }], hit, peak, weak }
// answered: the payload was measured with exactly these settings, so the point
// the core took (it also ignores specks seen by too few rows) is the answer.
export function edgeCurves(shape, profile, answered) {
  const edge = shape.edge || {}, thr = Number(edge.min_strength) || 0;
  if (shape.type === 'search_point') {
    const { p, s, span } = profile || {};
    if (!p || !p.length || !(span > 0)) return null;
    const peak = Math.max(...s), rel = edge.rel_strength === undefined ? 0.4 : Number(edge.rel_strength) || 0;
    const floor = Math.max(thr, rel * peak);
    const dots = p.map((x, i) => ({ v: (2 * x) / span - 1, s: s[i], pass: s[i] > thr && s[i] >= floor }));
    const pass = dots.filter((d) => d.pass), first = pass.length ? Math.min(...pass.map((d) => d.v)) : null;
    const hit = !answered ? first : Number.isFinite(profile.sel_p) ? (2 * profile.sel_p) / span - 1 : null;
    return { kind: 'dots', dots, peak, hit, found: pass.length ? 1 : 0, need: 1, count: 1 };
  }
  const { raw, step, L } = profile || {};
  if (!raw || !raw.length || !(step > 0) || !(L > 0)) return null;
  const sign = edge.polarity === 'rising' ? 1 : edge.polarity === 'falling' ? -1 : 0;
  const at = (pos) => (pos * step - L) / L;
  const curves = raw.map((r) => {
    const { g } = gradientOf(r, step, edge);
    const y = Array.from(g, (v) => (sign ? Math.max(0, sign * v) : Math.abs(v)));
    const free = profileHit(r, step, { ...edge, min_strength: 0 }), hit = profileHit(r, step, edge);
    return { y, top: free ? free.v : 0, hit: hit ? at(hit.pos) : null };
  });
  let weak = 0;
  curves.forEach((c, k) => { if (c.top < curves[weak].top) weak = k; });
  const arc = shape.type === 'arc', min = arc ? CALIPER_MIN_COUNT_ARC : CALIPER_MIN_COUNT_LINE;
  return {
    kind: 'curves', curves, weak, peak: Math.max(1, ...curves.map((c) => Math.max(...c.y))),
    vAt: (j) => at(j), found: curves.filter((c) => c.hit !== null).length,
    need: Math.max(min, Number(shape.caliper?.min_inliers) || 0), count: resolveCaliper(shape.caliper, min).count,
  };
}

// Full scale of the strength axis. From the picture alone: it must not move
// while the threshold is dragged along it.
export const scaleOf = (model) => Math.max(20, 1.15 * model.peak);
