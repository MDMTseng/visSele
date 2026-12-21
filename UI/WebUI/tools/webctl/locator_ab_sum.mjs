// Summary of locator_ab.mjs runs: node locator_ab_sum.mjs <out.json>...
import fs from 'node:fs';
const all = Object.assign({}, ...process.argv.slice(2).map((f) => JSON.parse(fs.readFileSync(f, 'utf8'))));
if (process.env.AB_A) { const a = Object.assign({}, ...process.env.AB_A.split(',').map((f) => JSON.parse(fs.readFileSync(f, 'utf8')))); for (const n in all) if (a[n]) all[n].r[0] = a[n].r[0]; else delete all[n]; }
const med = (a, q = 0.5) => { a = a.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? a[Math.min(a.length - 1, Math.floor(q * a.length))] : NaN; };
const T = [0, 1].map(() => ({ ms: [], frames: 0, none: 0, counts: {}, ok: 0, ng: 0, na: 0, moved: [], unstable: [], codes: {} }));
const cnt = [], judge = [], flip = [], far = [], dv = []; let nj = 0;
for (const [name, { mmpp, r }] of Object.entries(all)) {
  const n = Object.keys(all).length;
  for (const k of [0, 1]) r[k].forEach((x) => {
    const t = T[k]; t.frames++; if (!x) { t.none++; return; } t.ms.push(x.ms); if (x.code) t.codes[x.code] = (t.codes[x.code] || 0) + 1;
    if (!x.objs.length) t.none++; t.counts[x.objs.length] = (t.counts[x.objs.length] || 0) + 1;
    x.objs.forEach((o) => Object.values(o.j).forEach(([v, s]) => { if (s === 0) t.ok++; else if (s === -128) t.na++; else t.ng++; }));
  });
  for (const k of [0, 1]) { // spread of each judge over the frames of one locator
    const b = r[k][0] && r[k][0].objs[0]; if (!b) continue;
    for (const id in b.j) { const v = r[k].map((x) => x && x.objs[0] && x.objs[0].j[id]).filter((j) => j && j[1] !== -128).map((j) => j[0]); const st = new Set(r[k].map((x) => x && x.objs[0] && x.objs[0].j[id] && x.objs[0].j[id][1])); if (v.length > 1) T[k].moved.push(Math.max(...v) - Math.min(...v)); if (st.size > 1) T[k].unstable.push(`${name}/${id}`); }
  }
  r[0].forEach((a, i) => { const b = r[1][i]; if (!a || !b) return;
    if (a.objs.length !== b.objs.length) { cnt.push(`${name}[${i}] ${a.objs.length}->${b.objs.length}${b.code ? ' ' + b.code : ''}`); return; }
    const used = new Set(); a.objs.forEach((o) => { let bi = -1, bd = 1e9; b.objs.forEach((p, q) => { const d = Math.hypot(o.cx - p.cx, o.cy - p.cy); if (!used.has(q) && d < bd) { bd = d; bi = q; } }); const p = b.objs[bi]; used.add(bi);
      const da = Math.abs(((o.rot - p.rot) * 180 / Math.PI + 540) % 360 - 180); if (o.fl !== p.fl) flip.push(`${name}[${i}] face ${o.fl}->${p.fl}`); else if (da > 5) flip.push(`${name}[${i}] ${da.toFixed(0)}deg`); else if (bd / mmpp > 3) far.push(`${name}[${i}] ${(bd / mmpp).toFixed(1)}px share ${p.tr && p.tr.inliers}/${p.tr && p.tr.npts} res ${p.tr && p.tr.residual && p.tr.residual.toFixed(2)}`);
      for (const id in o.j) { const x = o.j[id], y = p.j[id]; if (!y) continue; nj++; if (x[1] !== y[1]) judge.push(`${name}[${i}]/${id} ${x[0].toFixed(4)}(${x[1]})->${y[0].toFixed(4)}(${y[1]})`); else if (x[1] !== -128) dv.push(Math.abs(x[0] - y[0])); } }); });
}
const show = (t, a, m = 40) => console.log(`\n${t}: ${a.length}` + (a.length ? '\n  ' + a.slice(0, m).join('\n  ') + (a.length > m ? `\n  ... ${a.length - m} more` : '') : ''));
['A', 'B'].forEach((l, k) => { const t = T[k]; console.log(`${l}: frames ${t.frames}, nothing found ${t.none}, objects per frame ${JSON.stringify(t.counts)}, judges ok/ng/na ${t.ok}/${t.ng}/${t.na}, wall ms median ${med(t.ms).toFixed(1)} p95 ${med(t.ms, .95).toFixed(1)}, judge spread over the frames median ${med(t.moved).toFixed(4)} p95 ${med(t.moved, .95).toFixed(4)}, judges changing verdict ${t.unstable.length}, codes ${JSON.stringify(t.codes)}`); });
console.log(`judge values compared ${nj}; |A-B| median ${med(dv).toFixed(5)} p95 ${med(dv, .95).toFixed(4)} p99 ${med(dv, .99).toFixed(4)} max ${Math.max(...dv).toFixed(3)}`);
show('object count differs (A->B)', cnt); show('orientation or face differs', flip); show('position differs > 3 px', far); show('verdict differs (0 ok, -1 ng, -128 na)', judge, 60);
if (process.env.UNSTABLE) { show('A verdict changes', T[0].unstable); show('B verdict changes', T[1].unstable); }
