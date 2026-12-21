// Table for locator_stress.mjs:  node locator_stress_sum.mjs <label>=<a.json>[,<b.json>...] ...   (LIST=1 names the failures)
import fs from 'node:fs';
const wrap = (a) => { a = (a + 540) % 360; return (a < 0 ? a + 360 : a) - 180; }, q = (v, p) => v.length ? [...v].sort((a, b) => a - b)[Math.min(v.length - 1, Math.floor(v.length * p))] : NaN;
for (const arg of process.argv.slice(2)) {
  const [label, files] = arg.split('='); let R, CASES; const out = {};
  for (const f of files.split(',')) { const d = JSON.parse(fs.readFileSync(f)); ({ R, CASES } = d); Object.assign(out, d.out); }
  console.log(`\n${label}: ${Object.keys(out).length} recipes\ncase     none wrong extra | px med/p95    deg med/p95  | ms med/p95 | value diff med/p95  verdicts changed`);
  for (const [k, c] of Object.entries(CASES)) {
    let none = 0, wrong = 0, extra = 0, n = 0, flip = 0, judges = 0; const px = [], dg = [], ms = [], vd = [], bad = [];
    for (const [name, o] of Object.entries(out)) {
      const b = o.r.base && o.r.base.objs[0], x = o.r[k]; if (!b || !x) continue; n++; ms.push(x.ms);
      if (!x.objs.length) { none++; bad.push(name.slice(0, 5) + ':none'); continue; }
      extra += x.objs.length > 1;
      // the core's perturb: shear about the centre, then turn and scale about it
      const a = R * Math.PI / 180, s = c.scale || 1, CX = o.w / 2, CY = o.h / 2; let u = b.cx / o.mmpp - CX, v = b.cy / o.mmpp - CY;
      if (c.bend) u += c.bend * Math.sin(Math.PI * (v + CY) / o.h);
      u += (c.skew || 0) * v; const ex = CX + s * (Math.cos(a) * u + Math.sin(a) * v), ey = CY + s * (-Math.sin(a) * u + Math.cos(a) * v);
      const e = x.objs.map((p) => ({ p, d: Math.hypot(p.cx / o.mmpp - ex, p.cy / o.mmpp - ey), g: Math.abs(wrap((p.rot - b.rot) * 180 / Math.PI - R)), f: p.fl !== b.fl })).sort((A, B) => (A.f - B.f) || (A.d + A.g - B.d - B.g))[0];
      if (e.f || e.g > 6 || e.d > 30) { wrong++; bad.push(`${name.slice(0, 5)}:${e.f ? 'face' : ''}${e.d.toFixed(0)}px/${e.g.toFixed(1)}deg`); continue; }
      px.push(e.d); dg.push(e.g);
      const cl = o.r.clean && o.r.clean.objs[0]; if (cl) for (const j in cl.j) if (e.p.j[j]) { judges++; vd.push(Math.abs(e.p.j[j][0] - cl.j[j][0])); flip += e.p.j[j][1] !== cl.j[j][1]; }
    }
    console.log(`${k.padEnd(8)} ${String(none).padStart(4)} ${String(wrong).padStart(5)} ${String(extra).padStart(5)} | ${q(px, .5).toFixed(2)} / ${q(px, .95).toFixed(2).padStart(5)}  ${q(dg, .5).toFixed(3)} / ${q(dg, .95).toFixed(2)} | ${q(ms, .5).toFixed(0)} / ${q(ms, .95).toFixed(0)} | ${q(vd, .5).toFixed(4)} / ${q(vd, .95).toFixed(3)}  ${flip}/${judges}`);
    if (process.env.LIST && bad.length) console.log('         ' + bad.join(' '));
  }
}
