// Stress two shape locators through the real core: noise, scale, shear, bend.
//   node locator_stress.mjs <port> <out.json> [--shard i/n] [names...]
// Start one core per locator (SHAPE_LOCATOR=sbm|lite, INSP_ALLOW_MULTI_CLIENT=1).
// Every case also turns the part 3.7 deg. The right pose is worked out from the
// locator's own answer on the untouched picture and the transform applied, so a
// locator is not charged for the other one's convention. BEND_DIR holds pictures
// <name>_b<amp>.png bent by dx = amp * sin(pi * y / height) (optional).
// locator_stress_sum.mjs prints the table.
import fs from 'node:fs'; import WebSocket from 'ws';
const D = '../../../../InspectionCore/Core0_1/data/_test/', HDR = 9, enc = new TextEncoder();
const argv = process.argv.slice(2); const [pa, OUT] = argv.splice(0, 2);
let shard = [0, 1]; const si = argv.indexOf('--shard'); if (si >= 0) shard = argv.splice(si, 2)[1].split('/').map(Number);
const R = 3.7, BEND = process.env.BEND_DIR;
const CASES = { clean: {}, n5: { noise: 5 }, n10: { noise: 10 }, n20: { noise: 20 }, n40: { noise: 40 },
  's0.97': { scale: 0.97 }, 's0.98': { scale: 0.98 }, 's0.99': { scale: 0.99 }, 's1.01': { scale: 1.01 }, 's1.02': { scale: 1.02 }, 's1.03': { scale: 1.03 },
  'k0.005': { skew: 0.005 }, 'k0.01': { skew: 0.01 }, 'k0.02': { skew: 0.02 }, 'k0.04': { skew: 0.04 },
  mix: { noise: 10, scale: 1.01, skew: 0.01 }, b3: { bend: 3 }, b6: { bend: 6 }, b12: { bend: 12 } };
function frame(type, pg, obj) { const b = enc.encode(JSON.stringify(obj)); const u = new Uint8Array(HDR + b.length + 1); u[0] = type.charCodeAt(0); u[1] = type.charCodeAt(1); const v = new DataView(u.buffer); v.setUint16(3, pg, false); v.setUint32(5, b.length + 1, false); u.set(b, HDR); return u; }
function client(port) {
  const ws = new WebSocket('ws://127.0.0.1:' + port); ws.binaryType = 'arraybuffer'; let pg = 15000; const W = {};
  ws.on('message', (d) => {
    const b = new Uint8Array(d), ty = String.fromCharCode(b[0], b[1]), id = new DataView(b.buffer, b.byteOffset).getUint16(3, false);
    if (ty === 'HR') { ws.send(frame('HR', 1, { a: ['d'] })); return; }
    const w = W[id]; if (!w) return; const txt = new TextDecoder().decode(b.subarray(HDR)).replace(/\0+$/, '');
    if (ty === 'RP') { try { w.rp = JSON.parse(txt); } catch (e) {} }
    if (ty === 'SS') { try { if (JSON.parse(txt).cmd === 'II') { delete W[id]; w.res(w.rp); } } catch (e) {} }
  });
  const ii = (def, img, perturb) => new Promise((res) => { const id = pg++; W[id] = { res }; const ip = { calibInfo: { type: 'disable', mmpp: def.featureSet[0].mmpp } }; if (perturb) ip.perturb = perturb; ws.send(frame('II', id, { definfo: def, imgsrc: img, img_property: ip })); setTimeout(() => { if (W[id]) { delete W[id]; res(null); } }, 30000); });
  return { ready: new Promise((r) => ws.on('open', () => setTimeout(r, 300))), ii };
}
const c = client(pa); await c.ready;
const names = (argv.length ? argv : fs.readFileSync('_ok_names.txt', 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)).filter((n, i) => i % shard[1] === shard[0]);
const pick = (rp) => { const g = rp && rp.reports && rp.reports[0]; if (!g) return null; return { ms: rp.insp_wall_ms, objs: (g.reports || []).map((o) => ({ cx: o.cx, cy: o.cy, rot: o.rotate, fl: o.isFlipped, j: Object.fromEntries((o.judgeReports || []).map((j) => [j.id, [+j.value, j.status]])) })) }; };
const out = {};
for (const name of names) {
  const f = D + name + '_sbm.hydef'; if (!fs.existsSync(f) || !fs.existsSync(D + name + '.png')) continue;
  const def = JSON.parse(fs.readFileSync(f, 'utf8')), img = 'data/_test/' + name + '.png', png = fs.readFileSync(D + name + '.png').subarray(16, 24);
  def.featureSet[0]._ref_image_path = img;
  const r = { base: pick(await c.ii(def, img, null)) };
  for (const [k, p] of Object.entries(CASES)) {
    if (p.bend && !BEND) continue;
    r[k] = pick(await c.ii(def, p.bend ? BEND + '/' + name + '_b' + p.bend + '.png' : img, p.bend ? { rot_deg: R, seed: 7 } : { rot_deg: R, seed: 7, ...p }));
  }
  out[name] = { mmpp: def.featureSet[0].mmpp, w: png.readUInt32BE(0), h: png.readUInt32BE(4), r };
}
fs.writeFileSync(OUT, JSON.stringify({ R, CASES, out })); process.exit(0);
