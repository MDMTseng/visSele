// How good is this primitive's edge setup, and which settings would be better?
//
// The core sends each caliper's raw across-edge gray profile (edge_profile.raw).
// From there this file repeats what the core does with it -- smooth, difference
// across the span, pick -- so hundreds of settings can be tried in the browser
// without another inspection, and each one can be tried on DISTURBED copies of
// the picture: darker, brighter, noisier, softer, shifted in the window.
//
// The disturbances are the point. A setup is judged on the one reference image
// it was made on, and there it always looks fine; the machine then runs on
// parts that are a little darker or sit a little further over, and everything
// comes back NA. What is measured here is how much of that a setup survives.
//
// profileHits() must agree with Caliper.cpp profile_to_edge + EdgeSelect.cpp.
//
// Pure: no React, no store.
import { effectiveCentroid, EDGE_SPAN_MIN } from './_edgeAuto.js';

const SPAN_MAX = 64;

function smooth(raw, sg) {
  const n = raw.length, R = Math.max(1, Math.ceil(3 * sg)), out = new Float64Array(n);
  const k = [];
  for (let d = 0; d <= R; d++) k.push(Math.exp(-0.5 * d * d / (sg * sg)));
  for (let i = 0; i < n; i++) {
    let acc = 0, w = 0;
    for (let d = -R; d <= R; d++) {
      const j = i + d;
      if (j < 0 || j >= n || raw[j] < 0) continue;
      acc += k[Math.abs(d)] * raw[j]; w += k[Math.abs(d)];
    }
    out[i] = w > 0 ? acc / w : Math.max(0, raw[i]);
  }
  return out;
}

// Signed gradient, and which samples a difference could be taken at.
export function gradientOf(raw, step, edge) {
  const n = raw.length, g = new Float64Array(n), use = new Uint8Array(n);
  const p = Number(edge.sigma) > 0 ? smooth(raw, edge.sigma / step) : raw.map((v) => Math.max(0, v));
  const span = Number(edge.span) || 0;
  if (span > EDGE_SPAN_MIN) {
    const h = 0.5 * Math.min(span, SPAN_MAX) / step, a = Math.floor(h), H = Math.ceil(h), f = h - a;
    const bad = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) bad[i + 1] = bad[i] + (raw[i] < 0 ? 1 : 0);
    for (let i = H; i + H < n; i++) {
      if (bad[i + H + 1] !== bad[i - H]) continue;
      g[i] = (p[i + a] + f * (p[i + H] - p[i + a])) - (p[i - a] + f * (p[i - H] - p[i - a]));
      use[i] = 1;
    }
  } else {
    for (let i = 1; i < n - 1; i++) {
      if (raw[i - 1] < 0 || raw[i] < 0 || raw[i + 1] < 0) continue;
      g[i] = p[i + 1] - p[i - 1]; use[i] = 1;
    }
    if (raw[0] >= 0) g[0] = g[1];
    if (raw[n - 1] >= 0) g[n - 1] = g[n - 2];
  }
  return { g, use };
}

// Every candidate the core would consider with no floor: {pos, v, sign}.
function candidates(raw, step, edge) {
  const { g, use } = gradientOf(raw, step, edge);
  const n = g.length, pol = edge.polarity, share = effectiveCentroid(edge), top = [];
  let gmax = 0;
  for (let i = 0; i < n; i++) gmax = Math.max(gmax, Math.abs(g[i]));
  for (let i = 1; i < n - 1; i++) {
    if (pol === 'rising' && g[i] <= 0) continue;
    if (pol === 'falling' && g[i] >= 0) continue;
    const a = Math.abs(g[i - 1]), b = Math.abs(g[i]), c = Math.abs(g[i + 1]);
    if (b > 0 && b >= a && b >= c && (b > a || b > c)) top.push({ i, a, v: b, c, sign: Math.sign(g[i]) });
  }
  if (!(share > 0)) {
    return { gmax, list: top.map(({ i, a, v, c, sign }) => {
      const den = a - 2 * v + c;
      return { pos: i + (den !== 0 ? Math.max(-1, Math.min(1, 0.5 * (a - c) / den)) : 0), v, sign };
    }) };
  }
  const taken = new Uint8Array(n), list = [];
  for (const t of top.slice().sort((p, q) => q.v - p.v)) {
    if (taken[t.i]) continue;
    const cut = share * t.v;
    let l = t.i, r = t.i;
    while (l > 0 && !taken[l - 1] && g[l - 1] * t.sign > cut) l--;
    while (r < n - 1 && !taken[r + 1] && g[r + 1] * t.sign > cut) r++;
    let sw = 0, sx = 0;
    for (let i = l; i <= r; i++) { const w = g[i] * t.sign - cut; sw += w; sx += w * i; taken[i] = 1; }
    if (l < 1 || r > n - 2 || !use[l - 1] || !use[r + 1] || !(sw > 0)) continue;
    list.push({ pos: sx / sw, v: t.v, sign: t.sign });
  }
  return { gmax, list: list.sort((p, q) => p.pos - q.pos) };
}

function pick({ gmax, list }, edge) {
  const rel = edge.rel_strength === undefined ? 0.15 : Number(edge.rel_strength) || 0;
  const floor = Math.max(Number(edge.min_strength) || 0, rel * gmax);
  const ok = list.filter((c) => c.v > floor);
  if (!ok.length) return null;
  switch (edge.method) {
    case 'first': return ok[0];
    case 'last': return ok[ok.length - 1];
    case 'middle': return ok[Math.floor(ok.length / 2)];
    case 'nth': return ok[Math.min(Math.max(Number(edge.nth) || 0, 0), ok.length - 1)];
    default: return ok.reduce((a, b) => (b.v > a.v ? b : a));
  }
}

// What the core would answer for one caliper: {pos, v, sign} or null.
export function profileHit(raw, step, edge) { return pick(candidates(raw, step, edge), edge); }

// ---- disturbances ---------------------------------------------------------
function rng(seed) {                       // mulberry32: the same copies every run
  let a = seed >>> 0;
  const u = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return () => Math.sqrt(-2 * Math.log(1 - u())) * Math.cos(2 * Math.PI * u());
}
const mapv = (raw, f) => raw.map((v, i) => (v < 0 ? v : Math.max(0, Math.min(255, f(v, i)))));
// Samples shifted in from outside repeat the end sample: nothing is known there.
const shift = (raw, d) => raw.map((_, i) => raw[Math.max(0, Math.min(raw.length - 1, i - d))]);

const NOISE_COPIES = 6, NOISE_SD = 2;       // gray, on the already averaged profile
function copiesOf(raws, L, step) {
  const d = Math.max(1, Math.round(0.2 * L / step)), out = [];
  out.push({ kind: 'as_is', d: 0, raws });
  out.push({ kind: 'dark', d: 0, raws: raws.map((r) => mapv(r, (v) => v * 0.7)) });
  out.push({ kind: 'bright', d: 0, raws: raws.map((r) => mapv(r, (v) => v * 1.25)) });
  out.push({ kind: 'soft', d: 0, raws: raws.map((r) => Array.from(smooth(r, 2 / step), (v, i) => (r[i] < 0 ? -1 : v))) });
  for (const s of [-d, d]) out.push({ kind: 'shift', d: s, raws: raws.map((r) => shift(r, s)) });
  for (let k = 0; k < NOISE_COPIES; k++) {
    const g = rng(1000 + k);
    out.push({ kind: 'noise', d: 0, raws: raws.map((r) => mapv(r, (v) => v + NOISE_SD * g())) });
  }
  return out;
}

// ---- which edge is the right one -------------------------------------------
// NOT the drawn position: operators draw a line 10-18 px off its edge and it
// measures perfectly well (230 of 1100 field lines and arcs). If the present
// settings put the calipers on one common edge, that edge is what the recipe
// means. Only when they do not is it guessed from the picture.

// Positions against caliper index: straight for a line, a shallow curve for an
// arc. The candidate curve with the smallest median residual, so calipers on
// another edge do not pull it.
function commonEdge(hits, isArc, tol) {
  const at = hits.map((h, k) => (h ? k : -1)).filter((k) => k >= 0), m = isArc ? 3 : 2;
  if (at.length < m) return null;
  const pts = at.length <= 14 ? at : Array.from({ length: 14 }, (_, i) => at[Math.round(i * (at.length - 1) / 13)]);
  let best = null;
  const consider = (f) => {
    const res = at.map((k) => Math.abs(hits[k].pos - f(k))), med = median(res), inl = res.filter((r) => r <= tol).length;
    if (!best || inl > best.inl || (inl === best.inl && med < best.med)) best = { f, med, inl };
  };
  for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) {
    const a = pts[i], b = pts[j], ya = hits[a].pos, yb = hits[b].pos;
    if (!isArc) { consider((k) => ya + (yb - ya) * (k - a) / (b - a)); continue; }
    for (let q = j + 1; q < pts.length; q++) {
      const c = pts[q], yc = hits[c].pos;
      consider((k) => ya * (k - b) * (k - c) / ((a - b) * (a - c)) + yb * (k - a) * (k - c) / ((b - a) * (b - c))
                    + yc * (k - a) * (k - b) / ((c - a) * (c - b)));
    }
  }
  return best;
}

// A wide mild operator, so that a soft edge is found where it is and not on one
// of its ripples.
const TRUTH = { sigma: 1, span: 6, centroid: 0.35, rel_strength: 0.1, min_strength: 0 };
const TOL = (L, step) => Math.max(3, 0.08 * L) / step;

// { truth: per caliper {pos, v} | null, polarity, from: 'settings' | 'picture' }
function edgeMeant(shape, profile) {
  const { raw, step, L } = profile, edge = shape.edge || {}, isArc = shape.type === 'arc';
  const min = need(shape), tol = TOL(L, step), enough = Math.max(min, Math.ceil(0.6 * raw.length));
  const build = (polarity, line, hits) => raw.map((r, k) => {
    const want = line.f(k);
    let best = null;
    for (const q of candidates(r, step, { ...TRUTH, polarity }).list) {
      const d = Math.abs(q.pos - want);
      if (d <= tol && (!best || d < Math.abs(best.pos - want))) best = q;
    }
    return best || (hits[k] && Math.abs(hits[k].pos - want) <= tol ? hits[k] : null);
  });
  const now = raw.map((r) => profileHit(r, step, edge)), a = commonEdge(now, isArc, tol);
  if (a && a.inl >= Math.min(enough, raw.length)) return { truth: build(edge.polarity, a, now), polarity: edge.polarity, from: 'settings' };
  let best = null;
  for (const polarity of ['rising', 'falling']) {
    const hits = raw.map((r) => {
      const c = L / step;
      // strongest, with a mild pull towards the drawn position
      return candidates(r, step, { ...TRUTH, polarity }).list.filter((q) => q.v >= 8)
        .reduce((b, q) => { const w = q.v / (1 + ((q.pos - c) / c) ** 2); return !b || w > b.w ? { ...q, w } : b; }, null);
    });
    const line = commonEdge(hits, isArc, tol);
    if (!line || line.inl < enough) continue;
    const truth = build(polarity, line, hits), w = median(hits.filter(Boolean).map((h) => h.w)) * line.inl * (polarity === edge.polarity ? 1.5 : 1);
    if (!best || w > best.w) best = { truth, polarity, from: 'picture', w };
  }
  return best;
}

const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };

// ---- one setting against the copies ----------------------------------------
// miss/stray are fractions of the calipers that HAVE a taught edge. `worst` is
// the smallest number of good calipers over the copies of each kind, which is
// what decides NA: a fit needs min_inliers of them on the same picture.
function evaluate(ctx, edge) {
  const { copies, truth, step } = ctx, kinds = {}, noisePos = truth.map(() => []);
  let n = 0, miss = 0, stray = 0, weakest = Infinity, rival = 0;
  const tol = TOL(ctx.L, step);
  for (const cp of copies) {
    let good = 0;
    cp.raws.forEach((raw, k) => {
      const t = truth[k];
      if (!t) return;
      n++;
      const cs = candidates(raw, step, edge), h = pick(cs, edge), at = t.pos + cp.d;
      if (!h) miss++;
      else if (Math.abs(h.pos - at) > tol) stray++;
      else { good++; if (cp.kind === 'noise') noisePos[k].push(h.pos); }
      if (cp.kind === 'as_is') {
        const mine = cs.list.filter((q) => Math.abs(q.pos - at) <= tol).reduce((a, b) => Math.max(a, b.v), 0);
        weakest = Math.min(weakest, mine);
        for (const q of cs.list) if (Math.abs(q.pos - at) > tol) rival = Math.max(rival, q.v);
      }
    });
    kinds[cp.kind] = Math.min(kinds[cp.kind] ?? Infinity, good);
  }
  const sds = noisePos.filter((a) => a.length > 2).map((a) => {
    const m = a.reduce((x, y) => x + y, 0) / a.length;
    return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length) * step;
  });
  return { miss: n ? miss / n : 1, stray: n ? stray / n : 0, jitter: sds.length ? median(sds) : NaN,
           weakest: weakest < Infinity ? weakest : 0, rival, good: kinds };
}
// A wrong edge is worse than a missing one; both far outweigh a steadier hit.
const cost = (r) => 20 * r.stray + 10 * r.miss + (Number.isFinite(r.jitter) ? r.jitter : 5);

function contextOf(shape, profile) {
  const { raw, step, L } = profile || {};
  if (!raw || !raw.length || !(step > 0) || !(L > 0)) return null;
  const m = edgeMeant(shape, profile);
  return { step, L, total: raw.length, copies: copiesOf(raw, L, step), ...(m || { truth: raw.map(() => null), polarity: null, from: null }) };
}

const need = (shape) => Math.max(shape.type === 'arc' ? 3 : 2, Number(shape.caliper?.min_inliers) || 0);
// Between the rival and the edge, but never above 45% of the edge (half of it
// may go before it is lost) nor below 20% (this picture has no dust; the next
// part will).
const floorBetween = (signal, rival) =>
  Math.max(1, Math.round(Math.max(0.2 * signal, Math.min(0.45 * signal, Math.sqrt(signal * Math.max(1, rival))))));

// ---- the check -------------------------------------------------------------
// { level: 'ok' | 'warn' | 'bad', reasons: [string], ... }
export function edgeHealth(shape, profile) {
  const edge = shape.edge || {};
  if (shape.type === 'search_point') return searchPointHealth(shape, profile);
  const ctx = contextOf(shape, profile);
  if (!ctx) return null;
  const total = ctx.total, have = ctx.truth.filter(Boolean).length, min = need(shape);
  const reasons = [];
  let level = 'ok';
  const say = (lv, s) => { reasons.push(s); if (lv === 'bad' || level === 'ok') level = lv; };
  if (total < min) {
    say('bad', `卡尺只有 ${total} 支，卻要求至少 ${min} 支有效，一定量不到`);
    return { level, reasons, total, have, min };
  }
  if (have < min) {
    say('bad', '搜尋範圍內看不到一條完整的邊（位置畫偏、範圍太窄，或這裡沒有明暗變化）');
    return { level, reasons, total, have, min };
  }
  if (ctx.from === 'picture' && edge.polarity !== 'any' && ctx.polarity !== edge.polarity) {
    say('bad', `範圍內看得到的邊是${ctx.polarity === 'rising' ? '黑→白' : '白→黑'}，設定卻是${edge.polarity === 'rising' ? '黑→白' : '白→黑'}`);
    return { level, reasons, total, have, min };
  }
  const r = evaluate(ctx, edge);
  const lost = (k) => r.good[k] < min;
  if (lost('as_is')) say('bad', `這張圖上就只有 ${r.good.as_is} 支抓對，需要 ${min} 支`);
  else {
    if (lost('dark')) say('bad', '光線暗三成就會量不到（強度門檻太高）');
    if (lost('bright')) say('bad', '光線亮一些就會量不到（接近過曝）');
    if (lost('soft')) say('bad', '對焦稍微糊掉就會量不到');
    if (lost('shift')) say('bad', '零件偏一點就會量不到或抓到別的邊（搜尋範圍太窄，或旁邊有相同強度的邊）');
    if (lost('noise')) say('bad', '有一點雜訊就會量不到');
  }
  if (level !== 'bad') {
    const floor = Math.max(Number(edge.min_strength) || 0, 1);
    if (r.weakest < 2 * floor) say('warn', `最弱的邊強度 ${Math.round(r.weakest)}，只比門檻 ${Math.round(floor)} 高一點`);
    if (r.stray > 0.05) say('warn', `受干擾時有 ${Math.round(100 * r.stray)}% 的卡尺會抓到別的邊`);
    if (r.miss > 0.1) say('warn', `受干擾時有 ${Math.round(100 * r.miss)}% 的卡尺會漏抓`);
    if (r.jitter > 0.5) say('warn', `邊很糊，位置會跳動約 ${r.jitter.toFixed(1)} px`);
    const c = ctx.L / ctx.step, slack = Math.min(...ctx.truth.filter(Boolean).map((t) => c - Math.abs(t.pos - c))) * ctx.step;
    if (slack < 0.12 * ctx.L) say('warn', `邊離搜尋範圍的盡頭只剩 ${Math.max(0, slack).toFixed(0)} px，零件偏一點就抓不到`);
    if (have === min && total > min) say('warn', `看得到邊的卡尺剛好 ${min} 支，少一支就會 NA`);
  }
  return { level, reasons, total, have, min, ...r };
}

// A search point takes the FIRST candidate over the floor, row by row, so it is
// the strength of the edge it landed on and whatever lies nearer that decide.
// The core sends the point it chose (sel_p); that is the edge that is meant.
function searchPointEdge(profile, edge) {
  const { p, s, span, sel_p: sel } = profile || {};
  if (!p || !p.length || !(span > 0)) return null;
  const floor = Number(edge.min_strength) || 0, top = Math.max(...s);
  const eff = Math.max(floor, (edge.rel_strength === undefined ? 0.4 : Number(edge.rel_strength) || 0) * top);
  if (!Number.isFinite(sel)) return { top, floor, eff, sel: null, rival: 0 };
  // One row over the floor is enough to answer, so the strongest row is what
  // stands between this point and NA. (Dimmed 30% on 1446 field points: judging
  // by a typical row flagged 776 and 59 failed; by the strongest, 3 and 3.)
  const here = s.filter((_, i) => Math.abs(p[i] - sel) <= 3).reduce((a, b) => Math.max(a, b), 0);
  const rival = s.filter((_, i) => p[i] < sel - 4).reduce((a, b) => Math.max(a, b), 0);
  return { top, floor, eff, sel, span, strength: here, rival };
}
function searchPointHealth(shape, profile) {
  const e = searchPointEdge(profile, shape.edge || {});
  if (!e) return null;
  const reasons = [];
  let level = 'ok';
  const say = (lv, s) => { reasons.push(s); if (lv === 'bad' || level === 'ok') level = lv; };
  if (e.sel === null) {
    say('bad', e.top <= e.floor ? `範圍內最強的邊只有 ${Math.round(e.top)}，低於強度門檻 ${Math.round(e.floor)}` : '範圍內沒有符合條件的邊');
    return { level, reasons, weakest: e.top, rival: 0 };
  }
  const q = Math.round(e.strength), f = Math.round(e.floor);
  if (0.7 * e.strength <= e.floor) say('bad', `光線暗三成就會量不到（邊的強度 ${q}，門檻 ${f}）`);
  else if (e.strength < 2 * e.floor) say('warn', `邊的強度 ${q}，只比門檻 ${f} 高一點`);
  if (e.rival > 0.8 * e.eff) say('warn', `更近的地方有強度 ${Math.round(e.rival)} 的雜點，剛好在門檻 ${Math.round(e.eff)} 邊緣，可能會跳過去`);
  if (e.sel < 0.06 * e.span || e.sel > 0.94 * e.span) say('warn', '邊在搜尋範圍的盡頭，零件偏一點就抓不到');
  return { level, reasons, weakest: e.strength, rival: e.rival };
}

// ---- the search ------------------------------------------------------------
const SIGMAS = [0, 1, 2, 3, 5], SPANS = [2, 4, 6, 8, 12, 16, 24], SHARES = [0.35, 0.5];

// The best settings for this primitive, or null when nothing beats what it has.
// Only what decides HOW the edge is read is searched. Where the primitive sits,
// how wide it looks and which side it wants stay the operator's -- except a
// polarity that contradicts the picture, which cannot measure at all.
export function edgeTune(shape, profile) {
  const cur = shape.edge || {};
  if (shape.type === 'search_point') {
    const before = searchPointHealth(shape, profile), e = searchPointEdge(profile, cur);
    if (!before || before.level === 'ok') return null;
    // Only the floor is adjustable from this evidence: under the edge it is on,
    // over whatever is nearer. Nothing measured at all: under the strongest.
    const sig = e.sel === null ? e.top : e.strength;
    if (!(sig >= 10) || e.rival * 1.5 > sig) return null;
    const edge = { ...cur, min_strength: Math.max(floorBetween(sig, e.rival), Math.ceil(1.25 * e.rival)) };
    if (e.sel === null) return { edge, before, after: { level: 'warn', reasons: ['要套用後實測才知道'] } };
    const after = searchPointHealth({ ...shape, edge }, profile);
    return rank(after) < rank(before) ? { edge, before, after } : null;
  }
  if (!profile || !profile.raw) return null;
  const ctx = contextOf(shape, profile);
  if (!ctx || ctx.truth.filter(Boolean).length < need(shape)) return null;
  const base = (cur.polarity !== 'any' && ctx.polarity !== cur.polarity) ? { ...cur, polarity: ctx.polarity } : cur;
  const floorOf = (r) => floorBetween(r.weakest, r.rival);
  const tryOne = (knobs) => {
    const e0 = { ...base, ...knobs };
    const edge = { ...e0, min_strength: floorOf(evaluate(ctx, e0)) };
    const r = evaluate(ctx, edge);
    return { edge, c: cost(r) };
  };
  const now = { edge: base, c: cost(evaluate(ctx, base)) };
  // Cheapest change first, and a further one only for a clear gain: the floor
  // alone, then the profile knobs.
  let best = now;
  const floorOnly = tryOne({});
  if (floorOnly.c < 0.8 * best.c - 0.02) best = floorOnly;
  let knob = null;
  for (const sigma of SIGMAS) for (const span of SPANS) {
    if (span > 0.8 * ctx.L) continue;
    for (const centroid of (span > EDGE_SPAN_MIN ? SHARES : [0, ...SHARES])) {
      const t = tryOne({ sigma, span, centroid });
      if (!knob || t.c < knob.c) knob = t;
    }
  }
  if (knob && knob.c < 0.7 * best.c - 0.05) best = knob;
  if (best === now && base === cur) return null;
  const before = edgeHealth(shape, profile), after = edgeHealth({ ...shape, edge: best.edge }, profile);
  return before.level !== 'ok' && rank(after) < rank(before) ? { edge: best.edge, before, after } : null;
}
const rank = (h) => (h ? { ok: 0, warn: 1, bad: 2 }[h.level] : 3);

// ---- why is it NA ----------------------------------------------------------
// The measures that depend, directly or through others, on each failed
// primitive -- so that ten NA measures hanging off one datum read as one cause.
export function rootCauses(shapeList, naIds) {
  const byId = new Map(shapeList.filter(Boolean).map((s) => [s.id, s]));
  const refsOf = (s) => (Array.isArray(s.ref) ? s.ref : []).map((r) => r && r.id).filter((id) => byId.has(id));
  const na = new Set(naIds), out = new Map();
  const climb = (id, seen) => {
    if (seen.has(id)) return [];
    seen.add(id);
    const up = refsOf(byId.get(id)).filter((r) => na.has(r));
    return up.length ? up.flatMap((r) => climb(r, seen)) : [id];
  };
  for (const id of na) {
    if (!byId.has(id)) continue;
    for (const root of new Set(climb(id, new Set()))) {
      if (!out.has(root)) out.set(root, []);
      if (root !== id) out.get(root).push(id);
    }
  }
  return [...out].map(([id, victims]) => ({ id, victims })).sort((a, b) => b.victims.length - a.victims.length);
}
