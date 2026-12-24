// What a new lens calibration means next to the one in use. No imports, so it
// can be tested on its own.

// Above this, a machine whose lens nobody touched does not move by itself.
export const SCALE_JUMP_PCT = 0.5;
// The checked gauge may differ from its nominal by this much and still pass.
export const GAUGE_OK_PCT = 0.1;
// Corners this far off the fitted lens are a bad picture or a bent board.
export const RMS_HIGH_PX = 0.5;

export const mPerPx = (c) => {
  const m = c && +c.m;
  return Number.isFinite(m) && m > 0 ? m : undefined;
};

// Percent by which every measured dimension changes when `next` replaces `prev`.
export function sizeChangePct(prev, next) {
  const a = mPerPx(prev), b = mPerPx(next);
  return a && b ? (a / b - 1) * 100 : undefined;
}

// What to say about a calibration that has not been accepted yet.
export function judgeCalib(prev, next, images) {
  const out = [];
  if (!mPerPx(next)) { out.push('no_scale'); return out; }
  const d = sizeChangePct(prev, next);
  if (d !== undefined && Math.abs(d) > SCALE_JUMP_PCT) out.push('jump');
  if (+next.rms_px > RMS_HIGH_PX) out.push('rms');
  const used = (images || []).filter((i) => i.corners > 0).length;
  if (images && used < 3) out.push('few');
  return out;
}

export function judgeGauge(nominal, measured) {
  const n = +nominal, m = +measured;
  if (!(n > 0) || !(m > 0)) return undefined;
  const pct = (m / n - 1) * 100;
  return { diff: m - n, pct, ok: Math.abs(pct) <= GAUGE_OK_PCT };
}

// A square size typed wrong scales everything by one factor. When the gauge is
// off by the ratio of two usual sizes, say so instead of only "wrong".
export function likelySquare(square, nominal, measured) {
  const want = +square * (+nominal / +measured);
  if (!(want > 0)) return undefined;
  const near = [0.1, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.75, 0.8, 1, 1.2, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]
    .find((s) => Math.abs(want / s - 1) < 0.004);
  return near !== undefined && Math.abs(near / square - 1) > 0.004 ? near : undefined;
}
