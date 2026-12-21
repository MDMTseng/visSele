// Compare two shape locators on field recipes, through the real core: same def,
// same picture, same perturbations, judge values side by side.
//   node locator_ab.mjs <portA> <portB> [--shard i/n] [--serial] [names...]
//   node locator_ab.mjs <portB> - ...     only B, to compare against an earlier A (AB_A in the summary)
// Start both cores with INSP_ALLOW_MULTI_CLIENT=1, one with SHAPE_LOCATOR=sbm and
// one with SHAPE_LOCATOR=lite. Every recipe is inspected on its own reference
// picture, then on that picture turned and shifted; a locator is good when the
// judge values do not move with the part. Writes AB_OUT (default _locator_ab.json).
// --serial inspects one core at a time, for timing.
import fs from 'node:fs'; import WebSocket from 'ws';
const D = '../../../../InspectionCore/Core0_1/data/_test/', HDR = 9, enc = new TextEncoder();
const argv = process.argv.slice(2); const [pa, pb] = argv.splice(0, 2);
let shard = [0, 1]; const si = argv.indexOf('--shard'); if (si >= 0) shard = argv.splice(si, 2)[1].split('/').map(Number);
const se = argv.indexOf('--serial'); if (se >= 0) argv.splice(se, 1);
const PERT = process.env.AB_BASE_ONLY ? [null] : [null, { rot_deg: 7.3, seed: 7 }, { rot_deg: -9.1, seed: 7 }, { shift_x: 27.4, shift_y: -18.7, seed: 7 }, { rot_deg: 3.7, shift_x: -21.3, shift_y: 24.6, seed: 7 }];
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
const cores = pb === '-' ? [client(pa)] : [client(pa), client(pb)];   await Promise.all(cores.map((c) => c.ready));
// '-' as the second port: one core only, its answers fill slot B.
const names = (argv.length ? argv : fs.readFileSync('_ok_names.txt', 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)).filter((n, i) => i % shard[1] === shard[0]);
const pick = (rp) => { const g = rp && rp.reports && rp.reports[0]; if (!g) return null; return { ms: rp.insp_wall_ms, code: g.locate && g.locate.code, reason: g.locate && g.locate.reason, objs: (g.reports || []).map((o) => ({ cx: o.cx, cy: o.cy, rot: o.rotate, fl: o.isFlipped, sim: o.similarity, tr: o.trust, j: Object.fromEntries((o.judgeReports || []).map((j) => [j.id, [+j.value, j.status]])) })) }; };
const out = {};
for (const name of names) {
  const f = D + name + '_sbm.hydef'; if (!fs.existsSync(f)) continue;
  const def = JSON.parse(fs.readFileSync(f, 'utf8')), img = 'data/_test/' + name + '.png'; if (!fs.existsSync(D + name + '.png')) continue;
  def.featureSet[0]._ref_image_path = img;
  if (process.env.DEF_PATCH) Object.assign(def.featureSet[0], JSON.parse(process.env.DEF_PATCH));   // e.g. {"shape_lite_max_results":1}
  const r = [[], []];
  for (const p of PERT) {
    if (cores.length === 1) r[1].push(pick(await cores[0].ii(def, img, p)));
    else if (se >= 0) for (const k of [0, 1]) r[k].push(pick(await cores[k].ii(def, img, p)));
    else (await Promise.all(cores.map((c) => c.ii(def, img, p)))).forEach((x, k) => r[k].push(pick(x)));
  }
  out[name] = { mmpp: def.featureSet[0].mmpp, r };
}
fs.writeFileSync(process.env.AB_OUT || '_locator_ab.json', JSON.stringify(out)); process.exit(0);
