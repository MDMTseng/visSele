import assert from 'node:assert';
import { sizeChangePct, judgeCalib, judgeGauge, likelySquare } from '../../src/UTIL/lensCalibRule.mjs';
const c = (m, rms = 0.09) => ({ m, rms_px: rms }), im = (...n) => n.map((corners) => ({ corners }));
// Fewer px per mm: the same pixels are more millimetres.
assert.ok(Math.abs(sizeChangePct(c(100), c(80)) - 25) < 1e-9);
assert.equal(sizeChangePct(null, c(80)), undefined);
assert.deepEqual(judgeCalib(c(100), c(100.2), im(50, 50, 50)), []);
assert.deepEqual(judgeCalib(c(100), c(97), im(50, 50, 50)), ['jump']);
assert.deepEqual(judgeCalib(null, c(97, 0.9), im(50, 50, 0)), ['rms', 'few']);
assert.deepEqual(judgeCalib(c(1), { fx: 9 }, im(5, 5, 5)), ['no_scale']);
assert.equal(judgeGauge(10, 10.005).ok, true);
assert.equal(judgeGauge(10, 10.05).ok, false);
assert.equal(judgeGauge(0, 10), undefined);
// 1.0 typed for a 0.5 mm board: everything measures double.
assert.equal(likelySquare(1, 10, 20), 0.5);
assert.equal(likelySquare(1, 10, 10.3), undefined);
console.log('lens calib rule: ok');
