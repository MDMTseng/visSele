// Sort recipes by how B compares with A, from locator_ab.mjs output:
//   node locator_ab_class.mjs a0.json,a1.json b0.json,b1.json     (A read from slot 0, B from slot 1)
// Objects whose judges are all NA are ignored (a scratch reported as a part).
import fs from 'node:fs';
const L = (s) => Object.assign({}, ...s.split(',').map((x) => JSON.parse(fs.readFileSync(x, 'utf8')))); const a = L(process.argv[2]), b = L(process.argv[3]);
const real = (o) => Object.values(o.j).some((j) => j[1] !== -128); const G = { same: [], edge: [], pose: [], lost: [], value: [], more: [] };
let ownFace = [];
for (const n in b) {
  const w = new Set();
  a[n].r[0].forEach((x, i) => {
    const y = b[n].r[1][i]; if (!x || !y) { w.add('lost'); return; }
    const p = x.objs.filter(real), q = y.objs.filter(real);
    if (q.length < p.length) { w.add('lost'); return; } if (q.length > p.length) w.add('more');
    p.forEach((o) => {
      const m = q.slice().sort((s, t) => Math.hypot(s.cx - o.cx, s.cy - o.cy) - Math.hypot(t.cx - o.cx, t.cy - o.cy))[0];
      const d = Math.abs(((o.rot - m.rot) * 180 / Math.PI + 540) % 360 - 180);
      if (m.fl !== o.fl || d > 5) { w.add('pose'); if (i === 0) ownFace.push(`${n} A ${o.fl ? 'back' : 'front'} B ${m.fl ? 'back' : 'front'}`); }
      else for (const k in o.j) if (o.j[k][1] !== m.j[k][1]) w.add(Math.abs(o.j[k][0] - m.j[k][0]) < 0.005 && o.j[k][1] !== -128 && m.j[k][1] !== -128 ? 'edge' : 'value');
    });
  });
  G[['lost', 'pose', 'value', 'more', 'edge'].find((z) => w.has(z)) || 'same'].push(n);
}
for (const k in G) console.log(k, G[k].length, k === 'same' ? '' : G[k].join(', '));
console.log('face differs on the recipe\'s own picture:', ownFace.join('; '));
