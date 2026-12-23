//UIControl

import { overlayGeometry, overlayFrame, gripAt, gripHit, thrFrom, drawEdgeOverlay } from './canvas/edgeOverlay';
import { geomKey } from './shapes/_edgeCurves';
import { UI_SM_STATES, UI_SM_EVENT, SHAPE_TYPE } from 'REDUX_STORE_SRC/actions/UIAct';
import { getShapeModule } from 'JSSRCROOT/shapes';

import { MEASURERSULTRESION, MEASURERSULTRESION_reducer } from 'UTIL/InspectionEditorLogic';
import * as DefConfAct from 'REDUX_STORE_SRC/actions/DefConfAct';

import { xstate_GetCurrentMainState, GetObjElement, shapeDefFingerprint } from 'UTIL/MISC_Util';
import {
  threePointToArc,
  intersectPoint,
  LineCentralNormal,
  closestPointOnLine,
  closestPointOnPoints,
  distance_point_point,
} from 'UTIL/MathTools';


import { INSPECTION_STATUS,BPG_ExpCalc } from 'UTIL/BPG_Protocol';
import { mkLog } from 'UTIL/logger';
const log = mkLog('canvas.ctrl');
import dclone from 'clone';

import Color from 'color';
import { ConsoleSqlOutlined } from '@ant-design/icons';
import { CameraCtrl } from './canvas/CameraCtrl';
import renderUTIL from './canvas/renderUTIL';
import { MEASURE_RESULT_VISUAL_INFO, SHAPE_TYPE_COLOR } from './canvas/renderConst';
import { rankShown } from 'UTIL/measureRank.mjs';
export { MEASURE_RESULT_VISUAL_INFO, SHAPE_TYPE_COLOR };

// How long the core took on this frame, drawn just above the image's top-left
// corner. Shared by the inspection view and the def editor -- one function
// because it is the same claim about the same number, and two copies would
// drift the moment one of them gained a field.
//
// `imgTopLeft_dev` is the SCREEN position of image pixel (0,0), captured by the
// caller inside the image's own transform. It has to be taken there: the def
// editor rectifies the image into the object frame, so by the time the caller
// is back in world space the origin is the part, not the picture -- drawing at
// world (0,-y) put this caption straight across the object being measured.
//
// Drawn in screen space so it stays upright and one size at every zoom, rather
// than rotating with a rectified image or growing as you zoom out.
//
// Wall AND cpu, never wall alone. The core's own log prints only cpu and says
// "(CPU time, not wall)" because reading one as the other has caused wrong
// conclusions here; they differ by roughly the thread count on the parallel
// stages (measured ~9ms wall against ~34ms cpu).
function drawInspTimingCaption(self, ctx, imgTopLeft_dev) {
  // edit_DB_info.insp_timing -- top-level on the report, set by the
  // Inspection_Report reducer next to `station`. Read from the image-paired
  // snapshot so the number belongs to the frame under it, the same way the
  // station overlay does.
  const rp = self.edit_DB_info && self.edit_DB_info.insp_timing;
  const wall = rp && rp.wall_ms;
  if (!imgTopLeft_dev || typeof wall !== 'number' || !isFinite(wall)) return;

  const cpu = rp.cpu_ms;
  let txt = (typeof cpu === 'number' && isFinite(cpu))
    ? ('檢測 ' + wall.toFixed(1) + ' ms  (CPU ' + cpu.toFixed(1) + ' ms)')
    : ('檢測 ' + wall.toFixed(1) + ' ms');

  // The def build, appended but NEVER added in. It is the def parse plus the
  // shape-template train, and on a shape-based def it dwarfs the inspection
  // (measured 79 ms build against 11 ms inspect) -- which is exactly why it
  // cannot be folded into a number labelled 檢測. Only the editor ever sends
  // this: the live path loads the def once per session, so the key is absent
  // there and the caption correctly says nothing about it.
  const build = rp.build_ms;
  if (typeof build === 'number' && isFinite(build) && build >= 5)
    txt += '   ＋建構 ' + build.toFixed(0) + ' ms/次';

  // WHICH LOCALIZER RAN. Shared by the def editor and InspectionUI, so both
  // views answer it the same way.
  //
  // The core's answer, not the def's setting: `locating_engine: shape_based` is
  // a request the core honours only when shape training succeeded, and it falls
  // through to sig360 otherwise without saying so. Reading edit_info here would
  // print the request and call it the outcome -- the same mistake as a studio
  // preview that shows points the matcher does not use.
  //
  // Absent against a core that predates the field, and then this says nothing
  // rather than guessing sig360.
  const loc = self.edit_DB_info && self.edit_DB_info.insp_locator;
  if (loc === 'shape_based') txt += '   定位 SBM';
  else if (loc === 'sig360') txt += '   定位 sig360';

  // WHERE THE TIME WENT, on a second line.
  //
  // One number cannot say whether a slow CHECK is the shape matcher, the
  // caliper windows, or a channel extract nobody suspected -- and that is the
  // question the editor asks after every change it makes.
  //
  // The four that PARTITION the match are shown in the order they run and
  // summed; anything else the core sent is nested inside one of them and is
  // listed after a divider, never added. Unknown names are printed as they
  // arrive rather than dropped: a phase added in the core should appear here
  // without this file having to be edited to allow it.
  const TOP = [['prep', '前處理'], ['sbm', '形狀比對'],
               ['morph', '形變'], ['measure', '量測']];
  const ph = rp.phase_ms;
  let sub = '';
  if (ph && typeof ph === 'object') {
    const seen = {};
    const parts = [];
    for (const [k, label] of TOP) {
      if (typeof ph[k] !== 'number') continue;
      seen[k] = 1;
      parts.push(label + ' ' + ph[k].toFixed(2));
    }
    const nested = Object.keys(ph)
      .filter((k) => !seen[k] && typeof ph[k] === 'number' && ph[k] > 0)
      .map((k) => k + ' ' + ph[k].toFixed(2));
    if (parts.length) {
      sub = parts.join('  ');
      if (nested.length) sub += '   〔內含 ' + nested.join('  ') + '〕';
    }
  }

  ctx.save();
  // setTransform directly, NOT self.setMatrix(): that helper is defined on some
  // canvas subclasses and not others (the inspection view has no such method),
  // so calling it from shared code threw and took the whole draw with it --
  // which in InspectionUI means the frame stops rendering, not just the
  // caption. identityMat does live on the shared prototype; fall back to the
  // identity anyway so this can never be the thing that breaks a draw.
  // IN CSS PIXELS, NOT DEVICE PIXELS.
  //
  // Every number below -- 14px and 11px of type, a 216px inset for the side
  // panel, 6px of padding, a 3px outline -- was written as a screen size and
  // was one, for as long as the canvas was backed in CSS pixels. Backing it in
  // device pixels turned all of them into device pixels, so on a 2x display
  // the whole caption came out at half the size it was written to be, which is
  // exactly what it looked like.
  //
  // Scaling the transform by the device pixel ratio gives the literals their
  // meaning back, and is the only change: the anchor and the clamp are in
  // device pixels, so they are divided by it once, here.
  const capDpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
  ctx.setTransform(capDpr, 0, 0, capDpr, 0, 0);
  const capW = self.canvas.width / capDpr, capH = self.canvas.height / capDpr;
  ctx.font = '600 14px Arial';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';

  // Clamped into the viewport.
  //
  // The corner is the anchor, not the rule: you are usually zoomed into the
  // part, and then the image's top-left is far off-screen -- the caption
  // tracked it faithfully and was never once visible. Clamping keeps the
  // intent (top-left, above the content) while keeping the number readable.
  // The left inset clears the side panel, which is an overlay on top of a
  // full-width canvas; clamping to the canvas edge put the caption underneath
  // it, visible as a sliver. Only applies when the corner is off-screen left.
  const pad = 6;
  // ASK THE PANEL HOW WIDE IT IS.
  //
  // 216 was a guess at the side panel, and the inspection screen's panel is
  // more than twice that -- so when the image's top-left corner is off-screen
  // and the clamp takes over, the caption landed UNDERNEATH the panel and the
  // first half of the line was simply not there. It only showed up when the
  // corner was off-screen left, which is why it survived: at most zoom levels
  // the clamp never fires.
  //
  // The panel is a DOM overlay on top of a full-width canvas, so its right edge
  // is a fact that can be read rather than guessed. In CSS pixels, matching the
  // transform above. Invisible or collapsed panels do not count: the caption
  // should use the whole width when there is nothing over it.
  let safeLeft = 216;
  try {
    const panel = document.querySelector('.MenuAnim');
    if (panel) {
      const op = parseFloat(getComputedStyle(panel).opacity);
      if (!(op >= 0) || op > 0.1) {
        const pr = panel.getBoundingClientRect();
        const cr = self.canvas.getBoundingClientRect();
        if (pr.width > 0 && pr.right > cr.left) {
          safeLeft = Math.max(safeLeft, (pr.right - cr.left) + 10);
        }
      }
    }
  } catch (e) { /* no DOM, or a layout this does not know: keep the default */ }
  const x = Math.min(Math.max(imgTopLeft_dev.x / capDpr, safeLeft),
                     Math.max(safeLeft, capW - ctx.measureText(txt).width - pad));
  // Room for the second line when there is one, so the breakdown cannot be the
  // half that falls off the bottom edge.
  const y = Math.min(Math.max(imgTopLeft_dev.y / capDpr - 4, 18),
                     capH - pad - (sub ? 14 : 0));

  // Readable over both the pale plate and whatever falls outside it.
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.strokeText(txt, x, y);
  ctx.fillStyle = '#00b0ff';
  ctx.fillText(txt, x, y);
  if (sub) {
    // Smaller and dimmer: it is the detail behind the headline number, and it
    // must not compete with it or with the part underneath.
    ctx.font = '600 11px Arial';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(0,0,0,0.55)';
    ctx.strokeText(sub, x, y + 13);
    ctx.fillStyle = 'rgba(0,176,255,0.75)';
    ctx.fillText(sub, x, y + 13);
  }
  ctx.restore();
}

// HOW FAR A FINGER TRAVELS BEFORE IT COUNTS AS A DRAG, in millimetres of
// screen. 5 mm is about a third of a fingertip: far enough that resting on a
// handle to read its value never moves it, close enough that a deliberate drag
// does not feel stuck.
// HOW FAR A POINTER TRAVELS BEFORE IT COUNTS AS A DRAG, in millimetres of
// screen. A finger gets 10 mm: the contact patch is 8-10 mm across, it is
// resting on the thing it might move, and a bench operator's hand is not
// steady -- so the dead zone has to be bigger than the tremor, not just bigger
// than the pixel grid. A cursor is a pixel and reports exactly where it is, so
// 5 mm is already generous there.
const EDIT_DRAG_ARM_TOUCH_MM = 10;
const EDIT_DRAG_ARM_MOUSE_MM = 5;
// How near a press has to be to count as being on a control point, in
// millimetres of screen. A fingertip contact patch is 8-10 mm across, so 6 mm
// is "the handle is inside the touch", while a cursor is a pixel and 3 mm is
// already generous.
const EDIT_HIT_TOUCH_MM = 6;
const EDIT_HIT_MOUSE_MM = 3;

class EverCheckCanvasComponent_proto {

  // MOVED UP FROM INSP_CanvasComponent so every canvas can show the station.
  //
  // The station is a property of the MACHINE, not of whichever screen happens
  // to be open, and the screens that most need to show it are the ones that
  // were not showing it: 快速驗證 runs the production filter and drew no hint
  // of where it was, so an object dropped for being off-station looked
  // identical to a def that could not locate.

  // The station: inspection region + clean-space regions, in FULL-SENSOR pixels.
  //
  // Drawn from draw(), not from inside draw_INSP(), because draw_INSP bails
  // early when there is no report or no edit_DB_info -- and setting the region
  // up is exactly when you have neither. It must be visible on an empty plate.
  //
  // Set by the panel as {region:{x,y,w,h}, clean:[{x,y,w,h,name}], pending:{...}}
  // in full-sensor px; undefined draws nothing.
  // GEOMETRY ONLY. The boxes belong to the person dragging them, so they land
  // immediately. The STATE is not passed in at all -- see draw_station_overlay.
  SetStationOverlay(ov) { this.stationOverlay = ov; this.draw(); }

  draw_station_overlay() {
    const ov = this.stationOverlay;
    if (!ov || this.img_info === undefined) return;
    const mmpp = this.rUtil.get_mmpp();
    if (!(mmpp > 0)) return;
    const ctx = this.canvas.getContext('2d');
    const m = this.worldTransform();
    ctx.save();
    ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
    ctx.lineWidth = this.rUtil.getIndicationLineSize();
    // SOLID UNLESS THIS FUNCTION SAYS OTHERWISE.
    //
    // ctx.save() preserves the dash pattern, it does not clear it, so whatever
    // the previous draw left set is inherited here. draw_INSP() runs
    // immediately before this and leaves a 4-segment pattern behind, so every
    // station box came out dashed -- including the inspection region, whose
    // dash is supposed to MEAN something ("設定中·未過濾", below). A line style
    // that carries a state is worthless if it also appears by accident.
    ctx.setLineDash([]);

    // Two rectangles, two jobs. The OUTER one is identity and never changes
    // colour -- blue is the inspection region, orange is a clean region, and you
    // can always tell which box you are looking at. The INNER one is state.
    //
    // Colouring the outer box by state was the first attempt and it was worse:
    // when everything went green you could no longer tell the station from the
    // clean regions at a glance, which is the one thing the overlay has to make
    // obvious while parts are moving.
    const LBL_FS = 0.42, LBL_PAD = 0.12;   // world mm
    const labelQueue = [];
    const box = (r, stroke, fill, label, sub, state) => {
      if (!r || !(r.w > 0) || !(r.h > 0)) return;
      const x = r.x * mmpp, y = r.y * mmpp, w = r.w * mmpp, h = r.h * mmpp;
      const lw = this.rUtil.getIndicationLineSize();
      ctx.lineWidth = lw;
      ctx.strokeStyle = stroke;
      ctx.strokeRect(x, y, w, h);
      if (fill) { ctx.fillStyle = fill; ctx.fillRect(x, y, w, h); }

      if (state) {
        // Half a stroke width. Both strokes are centred on their own path, so
        // at this inset they sit edge to edge and read as one double line --
        // enough to carry a second colour without turning the box into a
        // frame-within-a-frame that eats the region it is describing.
        const g = lw * 0.5;
        if (w > g * 3 && h > g * 3) {
          ctx.strokeStyle = state.color;
          ctx.strokeRect(x + g, y + g, w - g * 2, h - g * 2);
          if (state.fill) { ctx.fillStyle = state.fill;
                            ctx.fillRect(x + g, y + g, w - g * 2, h - g * 2); }
        }
      }

      // Text goes BELOW the box. Inside, it sits on top of the parts -- which
      // is the one thing in the frame the operator is actually trying to look
      // at. Above collides with the neighbouring box's text as soon as the
      // stations sit a part-pitch apart, and below the plate is empty.
      //
      // But "below its own box" is not enough on its own: the inspection region
      // and the clean regions inside it end within a few mm of each other, so
      // four captions land on the same band of pixels and overprint into an
      // unreadable stack. They are QUEUED here and laid out once every box has
      // been drawn -- a caption cannot avoid a neighbour that does not exist
      // yet. See placeLabels below.
      //
      // Small, because getFontStyle takes a size in WORLD mm: the 1 the
      // measurement overlay passes renders enormous for a station label, and
      // there are two lines per box.
      if (!label && !sub) return;
      labelQueue.push({
        x: x + LBL_PAD, top: y + h,
        alpha: ctx.globalAlpha,
        lines: [label ? { text: label, color: stroke } : null,
                sub ? { text: sub, color: state ? state.color : stroke } : null]
               .filter(Boolean),
      });
    };

    // --- caption layout ------------------------------------------------------
    //
    // Each caption wants to sit directly under its own box. When that would
    // overprint one already placed, it drops by whole lines until it is clear.
    // Nothing moves sideways and nothing changes box: a caption that wandered
    // to a free spot would be describing whichever box it landed near.
    //
    // Highest box first, so the order on screen matches the order down the
    // image and a caption never jumps over the box above it.
    const placeLabels = () => {
      ctx.font = this.rUtil.getFontStyle(LBL_FS);
      const lh = LBL_FS * 1.2;
      const placed = [];
      labelQueue.sort((a, b) => a.top - b.top);
      for (const q of labelQueue) {
        const w = Math.max(...q.lines.map((l) => ctx.measureText(l.text).width));
        const h = lh * q.lines.length + LBL_PAD;
        let y = q.top + LBL_PAD;
        // Restart the scan after every move: dropping past one neighbour can
        // land on another.
        for (let guard = 0; guard < 24; guard++) {
          const hit = placed.find((p) =>
            q.x < p.x + p.w && p.x < q.x + w && y < p.y + p.h && p.y < y + h);
          if (!hit) break;
          y = hit.y + hit.h;
        }
        placed.push({ x: q.x, y, w, h });
        const a0 = ctx.globalAlpha;
        ctx.globalAlpha = q.alpha;
        // A leader, but only when the caption was actually pushed away from its
        // box. Drawn under every caption it would be four vertical ticks the
        // eye has to dismiss; drawn only where the link is in doubt, it answers
        // the one question the displacement creates -- which box is this about.
        if (y > q.top + LBL_PAD * 2) {
          ctx.save();
          ctx.strokeStyle = q.lines[0].color;
          ctx.lineWidth = LBL_FS * 0.06;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(q.x, q.top);
          ctx.lineTo(q.x, y + LBL_FS * 0.9);
          ctx.stroke();
          ctx.restore();
        }
        q.lines.forEach((l, i) => {
          ctx.fillStyle = l.color;
          ctx.fillText(l.text, q.x, y + LBL_FS + lh * i);
        });
        ctx.globalAlpha = a0;
      }
      labelQueue.length = 0;
    };

    // State comes from edit_DB_info, NOT from the panel.
    //
    // It has to travel with the image or it draws on the wrong picture, and
    // edit_DB_info is already the snapshot InspectionUI swaps only when a new
    // image arrives -- so reading it here makes the pairing automatic.
    //
    // Routing it through the panel instead was the previous attempt and it
    // could not work: the panel writes state from a useEffect while the canvas
    // is driven from a class componentWillUpdate. When React batches a report
    // and an image into one render, the canvas runs first and promotes the
    // PREVIOUS state onto the new image. More batching at higher rates, which
    // is exactly where the symptom lived. One snapshot, one gate, no race.
    const ST = (this.edit_DB_info && this.edit_DB_info.station) || null;
    const R = (() => {
      if (!ST || ST.result === undefined) return {};
      const cat = ST.cat;
      const catTxt = (cat !== undefined && cat !== 65535) ? ('SEL' + cat) : 'NA';
      if (ST.result === 0)  return { tone: 'ok', text: 'OK → ' + catTxt };
      if (ST.result === -1) return { tone: 'ng', text: 'NG → ' + catTxt };
      // The cause, when the core named one. INSP_REGION_TOO_SMALL (5) is the
      // one an operator can fix on the spot and the one they cannot see: the
      // box is smaller than the part, so the locator has nowhere to put the
      // template and NA is the only possible answer, on every frame. Without
      // this line the picture looks perfectly good and the box looks
      // deliberate. Codes come from FeatureReport_ERROR in FeatureReport.h.
      const ERR = { 5: '(檢驗區域小於物件,請放大框選範圍)',
                    4: '(背景不乾淨)',
                    2: '(區域內不只一個物件)' };
      // Two different NAs, and the operator needs to be able to tell them
      // apart. clean_err means the clean area was dirty, so the part was
      // never measured at all -- the engine is handed no candidate objects
      // (FeatureManager::no_candidate_frame) and nothing is judged. Saying
      // "零件本身 OK" there would be a claim about a measurement
      // that did not happen; result_obj is STATUS_UNSET (-100), not 0, which
      // is why that suffix stops appearing on its own.
      return { tone: 'na', text: 'NA → 不動作'
               + (ERR[ST.insp_err] || '')
               + (ST.clean_err !== undefined ? '(淨空區不乾淨,未量測)' : '')
               + (ST.result_obj === 0 ? '(零件本身 OK,場地或守門擋下)' : '') };
    })();
    const cleanState = (ST && Array.isArray(ST.clean)) ? ST.clean : [];
    // NO fill on the inspection region, in either layer. What is inside it is
    // the part being measured -- the one thing in the frame worth looking at --
    // and a tint over it costs contrast on exactly the edges the measurement is
    // about. The two rings and the caption carry the state without touching the
    // pixels. Clean regions get none either: a region whose purpose is to show
    // specks is the last place to put a wash.
    const rState = R.tone === 'ok' ? { color: '#00e676', fill: null }
                 : R.tone === 'ng' ? { color: '#ff5252', fill: null }
                 : R.tone === 'na' ? { color: '#bdbdbd', fill: null }
                 : null;
    // Dashed when the core is not filtering by it. The region only applies in
    // FI; CI is the setup view and deliberately shows every object, including
    // the ones a run would drop. A solid box that is not selecting anything
    // looks exactly like one that is -- until a part goes the wrong way -- so
    // the line itself says which state it is in.
    const regionOff = !!(ST && ST.region && ST.region.active === false);
    if (regionOff) ctx.setLineDash([4 * mmpp, 3 * mmpp]);
    box(ov.region, '#00b0ff', null,
        ov.region ? (regionOff ? '檢驗區域(設定中·未過濾)' : '檢驗區域') : null,
        R.text || null, rState);
    if (regionOff) ctx.setLineDash([]);

    (ov.clean || []).forEach((c, i) => {
      const m = cleanState.find((z) => z.name === (c.key || c.name || ('clean' + (i + 1))));
      c = { ...c, dirty: m ? m.dirty : undefined,
            detail: m ? (Number(m.dark_area_mm2).toFixed(3) + 'mm²') : '' };
      const known = c.dirty !== undefined;
      // QUIET UNTIL IT MATTERS.
      //
      // Clean regions are background: they are supposed to be empty, and while
      // they are, their boxes, tints and captions sit on top of the part the
      // operator is actually reading. On a part with several of them the
      // measurement overlay is competing with three orange rectangles that are
      // all saying "nothing to report".
      //
      // So the operator can ask for them to be hidden -- and a hidden one still
      // appears the moment it is dirty, which is the only time it has anything
      // to say. Hiding a region that is FAILING would be hiding the reason the
      // part was rejected, and that is never what "hide" is meant to mean.
      //
      // Unknown state (no report yet) counts as quiet: before the first image
      // there is nothing to show, and the boxes are still visible while the
      // switch is off, which is where they get set up.
      //
      // "Hidden" is drawn at a tenth, not dropped. Gone entirely, the operator
      // cannot tell a quiet clean region from one that was never set up, and
      // the part underneath is equally readable either way -- a tenth is below
      // the threshold where the box competes with the measurements, and still
      // enough to see where the region is when you look for it.
      const faint = ov.hideClean && c.dirty !== true;
      const st = !known ? null
               : c.dirty ? { color: '#ff5252', fill: 'rgba(255,82,82,0.12)' }
                         : { color: '#00e676', fill: null };
      const alpha0 = ctx.globalAlpha;
      if (faint) ctx.globalAlpha = alpha0 * 0.1;
      // Faint keeps the OUTLINE only. A caption at a tenth is not quiet, it is
      // unreadable -- and an unreadable word still occupies the space, and
      // still takes a slot in the caption stacking below, pushing the captions
      // that DO have something to say further from their boxes.
      // NO tint, for the same reason the inspection region has none: the whole
      // job of a clean region is to show specks, and a wash over it is exactly
      // the contrast those specks are made of. The outline carries the region.
      box(c, '#ffab00', null,
          faint ? null : (c.name || ('淨空' + (i + 1))),
          faint ? null
                : (known ? (c.dirty ? '有雜物 ' + c.detail : '乾淨 ' + c.detail) : null), st);
      ctx.globalAlpha = alpha0;
    });

    if (ov.pending) {
      ctx.setLineDash([6 * mmpp, 4 * mmpp]);
      box(ov.pending, '#ffffff', null, null);
      ctx.setLineDash([]);
    }
    placeLabels();
    ctx.restore();
  }

  // The localizer's include/exclude regions belong to the SBM studio, which
  // draws them itself from this same shapeList. They are not measurement
  // features, and on the def canvas a full-part outline sits on top of
  // everything the operator came here to see -- which is why restoring them at
  // load had been backed out entirely instead of scoped to one canvas.
  //
  // Returns the SAME ARRAY when there is nothing to remove. The draw path keys
  // off `displayShape != shapeList` to mean "a filter is active, draw the
  // filtered list"; handing it a fresh copy every frame would take that branch
  // always and redraw the whole list on top of a shape being dragged.
  StripLocRegions(shapeList) {
    if (!Array.isArray(shapeList)) return shapeList;
    const out = shapeList.filter((s) => !s || (s.type !== 'loc_include' && s.type !== 'loc_exclude'));
    return (out.length === shapeList.length) ? shapeList : out;
  }


  // Pointer events arrive in CSS pixels; everything in here works in canvas
  // pixels. Taken from the element itself rather than devicePixelRatio, so any
  // other CSS scaling of the canvas is covered by the same line.
  static cssToCanvas(canvas, rect) {
    const sx = (rect.width  > 0) ? (canvas.width  / rect.width)  : 1;
    const sy = (rect.height > 0) ? (canvas.height / rect.height) : 1;
    return { sx, sy };
  }

  getMousePos(canvas, evt) {
    var rect = canvas.getBoundingClientRect();
    const { sx, sy } = EverCheckCanvasComponent_proto.cssToCanvas(canvas, rect);
    let mouse = {
      x: (evt.clientX - rect.left) * sx,
      y: (evt.clientY - rect.top) * sy
    };
    return mouse;
  }

  copyTouchPositionInfo(e) {
    let touches = [];

    Object.keys(e.touches).forEach(key => {
      let t = e.touches[key];
      if (key !== "length") {
        touches.push({
          // WHICH KIND OF POINTER THIS IS, carried on the event itself.
          //
          // A touch is replayed through onmousedown / onmousemove, so by the
          // time the edit logic sees it there is nothing left to tell it apart
          // from a mouse -- and the two want different things from a drag: a
          // finger hides what it is on, a cursor does not. One field, set at
          // the one place touches are turned into mouse events.
          isTouch: true,
          clientX: t.clientX,
          clientY: t.clientY,
          force: t.force,
          identifier: t.identifier,
          pageX: t.pageX,
          pageY: t.pageY,
          radiusX: t.radiusX,
          radiusY: t.radiusY,
          rotationAngle: t.rotationAngle,
          screenX: t.screenX,
          screenY: t.screenY,
        });
      }
    });
    return touches;
  }

  constructor(canvasDOM) {
    this.canvas = canvasDOM;

    // A DEFAULT, because the base class CALLS this on its own.
    //
    // zoom_emit fires 500 ms after any pan or zoom, from a debounce timer, and
    // every subclass but one assigns an EmitEvent in its constructor. The one
    // that does not is DrawHook_CanvasComponent -- the SBM studio's canvas --
    // which has no event consumer at all: it draws through a hook, and the
    // down_samp_level negotiation zoom_emit exists for means nothing to it.
    //
    // So panning the studio canvas threw `this.EmitEvent is not a function`
    // out of a timer, half a second after the pointer stopped. The console said
    // so; the screen did not, and the next React commit after it landed did not
    // happen -- which is how the studio's own 套用並離開 stopped closing the
    // modal. Found by the journey test, which pans the canvas the way a person
    // does instead of dispatching to it.
    //
    // Subclasses assign over this after super(), so nothing else changes.
    this.EmitEvent = (event) => { log.debug(event); };

    this.canvas.onmousemove = this.onmousemove.bind(this);
    this.canvas.onmousedown = (ev)=>{
      ev.preventDefault();
      // console.log("MD_CB:");
      this.onmousedown(ev);
    };
    this.canvas.onmouseup = (ev)=>{
      ev.preventDefault();

      // console.log("MU_CB:");
      this.onmouseup(ev);
    };
    
    this.canvas.onmouseout = this.onmouseout.bind(this);


    function getTouchPos(canvasDom, touchEvent) {
      var rect = canvasDom.getBoundingClientRect();
      const s = EverCheckCanvasComponent_proto.cssToCanvas(canvasDom, rect);
      return {
        x: (touchEvent.touches[0].clientX - rect.left) * s.sx,
        y: (touchEvent.touches[0].clientY - rect.top) * s.sy
      };
    }

    {

      this.multiTouchInfo = {
        ptouchStatus: [],
        touchStatus: [],
        dragInfo: {},
        pinchInfo: {},

      };


      let touchStatus = (e) => {
        e.preventDefault();
        let ti = this.multiTouchInfo;
        ti.ptouchStatus = ti.touchStatus;
        ti.touchStatus = this.copyTouchPositionInfo(e);
        let pTL = ti.ptouchStatus.length, TL = ti.touchStatus.length;

        let touchFStat = pTL * 10 + TL;


        switch (touchFStat)//handle gesture leave
        {
          //leave pinch gesture
          case 20://pinch 2 no touch
          case 21://pinch 2 drag
            this.multiTouchInfo.pinchInfo = {};
            break;

          //leave drag gesture
          case 10://drag 2 no touch 
          case 12://drag 2 pinch
            this.multiTouchInfo.dragInfo = {};
            this.onmouseup(ti.ptouchStatus[0]);
            break;
        }

        switch (touchFStat)//handle gesture motion
        {
          case 11://in drag motion
            this.onmousemove(ti.touchStatus[0]);
            break;

          case 22://in pinch motion
          
            var rect = this.canvas.getBoundingClientRect();
            let pts_pre = this.multiTouchInfo.pinchInfo.pts_cur;
            let pts_cur = ti.touchStatus;
            this.multiTouchInfo.pinchInfo = {
              pts_pre: pts_pre,
              pts_cur: ti.touchStatus
            }

            let scale =
              Math.hypot(pts_cur[0].clientX - pts_cur[1].clientX, pts_cur[0].clientY - pts_cur[1].clientY) /
              Math.hypot(pts_pre[0].clientX - pts_pre[1].clientX, pts_pre[0].clientY - pts_pre[1].clientY);

            // IN CANVAS PIXELS, like every other point handed to scaleCanvas.
            //
            // scaleCanvas measures the centre against canvas.width/2, and the
            // wheel path reaches it through getMousePos, which converts. This
            // one subtracted rect.left and stopped -- CSS pixels. The two were
            // the same number for as long as the backing store was allocated
            // in CSS pixels; now that it is device pixels, a display at 150%
            // put the pinch centre at two thirds of the distance from the
            // top-left corner and the picture zoomed about a point that was
            // not between the fingers. Only visible where dpr != 1, which on
            // this app is the touch machine -- so the mouse stayed correct and
            // the gesture did not.
            //
            // The ratio above is a ratio of two distances, so its units cancel
            // and clientX is right for it.
            const cs = EverCheckCanvasComponent_proto.cssToCanvas(this.canvas, rect);
            let center = {
              x: ((pts_pre[0].clientX + pts_pre[1].clientX) / 2 - rect.left) * cs.sx,
              y: ((pts_pre[0].clientY + pts_pre[1].clientY) / 2 - rect.top) * cs.sy,
            }
            this.scaleCanvas(center, 1, scale);

            // AND PAN, in the same gesture.
            //
            // A pinch is two fingers moving, and only the part of that motion
            // that changes the distance between them was being used. The part
            // that moves both of them together -- which is how anybody frames
            // what they are zooming into -- was thrown away, so the picture
            // zoomed about wherever the fingers first landed and the operator
            // had to let go and drag to bring the feature back.
            //
            // The midpoint's travel IS that component: scale about the old
            // midpoint first, then translate by how far the midpoint moved, so
            // the point under the fingers stays under the fingers.
            //
            // Through StartDrag/EndDrag because that is the camera's existing
            // screen-space translation: CameraTransform applies tmpMatrix
            // before the camera matrix, so the vector is in canvas pixels, and
            // EndDrag folds it in permanently. Doing it with SetOffset would
            // not work -- SetOffset translates in the matrix's own space and
            // GetCameraOffset reads raw m41/m42, so the two are not inverses.
            const mid = (pts) => ({
              x: ((pts[0].clientX + pts[1].clientX) / 2 - rect.left) * cs.sx,
              y: ((pts[0].clientY + pts[1].clientY) / 2 - rect.top) * cs.sy,
            });
            const mNow = mid(pts_cur), mPre = mid(pts_pre);
            const dx = mNow.x - mPre.x, dy = mNow.y - mPre.y;
            if (dx || dy) {
              this.camera.StartDrag({ x: dx, y: dy });
              this.camera.EndDrag();
              this.debounce_zoom_emit();
              this.draw();
            }
            break;
        }

        switch (touchFStat)//handle enter new gesture
        {
          //from non drag to drag gesture
          case 1://no touch 2 drag
          case 21://pinch 2 drag
            this.multiTouchInfo.dragInfo = {
              start: ti.touchStatus[0]
            }
            this.onmousedown(ti.touchStatus[0]);
            break;

          //from non pinch to pinch gesture
          case 2://no touch 2 pinch
          case 12://drag to pinch
            this.multiTouchInfo.pinchInfo = {
              pts_cur: ti.touchStatus,
              pts_start: ti.touchStatus
            }
            break;
        }

        //console.log(ti);
      }
      // THE BROWSER GETS NONE OF THESE GESTURES.
      //
      // touch-action:none first, because it is the only part that works before
      // any JavaScript runs: it tells the compositor not to pan or pinch-zoom
      // this element, so a drag cannot start scrolling the page on the frame
      // before the handler is reached. preventDefault alone cannot win that
      // race -- the scroll has already begun by the time it is called.
      //
      // Then preventDefault on all three, with { passive: false } stated rather
      // than relied on. touchmove already called it and got away with it only
      // because a non-document element is still non-passive by default; that is
      // a default, and defaults on this have moved before.
      //
      // touchstart matters for a reason that is not about scrolling: without it
      // the browser ALSO synthesises a mouse event from the tap, and
      // this.canvas.onmousedown is live -- so every touch ran onmousedown
      // twice, once from touchStatus and once from the synthetic mousedown.
      // It is also what stops double-tap zoom and the long-press menu, both of
      // which a bench operator hits by accident within a shift.
      this.canvas.style.touchAction = 'none';
      this.canvas.style.webkitUserSelect = 'none';
      this.canvas.style.userSelect = 'none';
      // Kills the grey flash Chromium paints over a tapped element.
      this.canvas.style.webkitTapHighlightColor = 'transparent';

      this.canvas.addEventListener("touchstart", (e) => {
        touchStatus(e);
        e.preventDefault();
      }, { passive: false });
      this.canvas.addEventListener("touchmove", (e) => {
        touchStatus(e);
        e.preventDefault();
      }, { passive: false });
      this.canvas.addEventListener("touchend", (e) => {
        touchStatus(e);
        e.preventDefault();
      }, { passive: false });
      // A cancelled touch (the OS taking over -- a system gesture, a call) must
      // leave the gesture state machine where a touchend would, or the next
      // touch continues a drag the operator stopped making.
      this.canvas.addEventListener("touchcancel", (e) => {
        touchStatus(e);
      }, { passive: false });

    }


    // NOT passive: the wheel zooms the canvas, and without preventDefault the
    // page scrolls at the same time -- and with ctrl held, Chromium zooms the
    // whole UI instead, which on a bench leaves the operator looking at a
    // 150%-scaled application with no obvious way back.
    // Bound ONCE and kept. resourceClean() passed a fresh .bind(this) to
    // removeEventListener, and bind returns a new function every call -- so the
    // two below never matched the one registered here and the wheel listener
    // was never actually removed. Noticed while making this listener
    // non-passive; the leak predates that.
    this._onWheelBound = this.onmouseswheel.bind(this);
    this.canvas.addEventListener('wheel', this._onWheelBound, { passive: false });

    this.mouseStatus = { x: -1, y: -1, px: -1, py: -1, status: 0, pstatus: 0 };

    this.secCanvas_rawImg = null;

    this.secCanvas = document.createElement('canvas');
    // DIAGNOSTIC HANDLE. secCanvas holds the decoded frame at its own
    // resolution, before any view transform -- so a shot taken from here is
    // what the camera sent, not what the viewport happens to be pointed at.
    // Reading the visible canvas instead means a zoom or a pan silently
    // changes the evidence, which is exactly what went wrong trying to
    // photograph a black frame by scrolling the wheel at it.
    if (typeof window !== 'undefined') window.__DIAG_SECCANVAS__ = this.secCanvas;

    this.identityMat = new DOMMatrix();
    this.Mouse2SecCanvas = new DOMMatrix();
    this.camera = new CameraCtrl();
    this.camera.Scale(100);
    this.colorSet = {
      unselected: "rgba(100,0,100,0.5)",
      inspection_Pass: "rgba(0,255,0,0.1)",
      inspection_Fail: "rgba(255,0,0,0.1)",
      editShape: "rgba(255,0,0,0.7)",
      measure_info: "rgba(128,128,255,0.7)"
    };

    this.rUtil = new renderUTIL(null, this.camera);
    // unit:'view' sizes against the canvas, so the renderer has to see it.
    // Set again in resize(), where the backing store is reallocated.
    this.rUtil.hostCanvas = this.canvas;
    this.rUtil.setColorSet(this.colorSet);


    this.debounce_zoom_emit = this.throttle(this.zoom_emit.bind(this), 500);
  }


  zoomToCurSignature()
  {
    let center = { x: 0, y: 0 };
    this.camera.SetOffset({
      x: -center.x,
      y: -center.y
    });
    
  }

  resourceClean() {
    if (this._onWheelBound) this.canvas.removeEventListener('wheel', this._onWheelBound);
    this.releaseRawImg();
    log.debug("resourceClean......")
  }

  // ImageBitmap and VideoFrame both hold native/GPU memory that only close()
  // frees; ImageData (the legacy raw path) has no close and needs none.
  releaseRawImg() {
    const prev = this.secCanvas_rawImg;
    this.secCanvas_rawImg = null;
    if (prev && typeof prev.close === 'function') prev.close();
  }

  // Decode encoded JPEG bytes into something drawable, and hand back the way to
  // release it. The caller owns the result and MUST call release().
  //
  // WebCodecs' ImageDecoder takes the bytes directly, so no Blob is created at
  // all -- which is the point: a Blob's payload is invisible to V8's collector
  // (see the note in BPG_Protocol.js). It is also faster, measured on this
  // bench at 12.6 ms against createImageBitmap's 33.8 ms for a 5 MP frame.
  //
  // The fallback is the original path, for any runtime without WebCodecs. It
  // builds a Blob and therefore reintroduces the invisible-garbage problem --
  // but the bytes now arrive as a Uint8Array whose external size V8 does
  // account for, so the pressure exists even there.
  // DIAGNOSTIC AMPLIFIER -- off unless window.__DIAG_AMPLIFY__ is set.
  //
  // Runs the decode-and-draw N extra times for one arriving frame, so the
  // allocation rate can be multiplied without touching the machine, the plate
  // or the camera. At the normal operating point the renderer grows 10 MB/min,
  // which needs twelve minutes before a slope is out of the noise; four
  // hypotheses were tested that way and three were wrong.
  //
  // IT LIVES HERE, NOT AT THE PROTOCOL LAYER. The first attempt dispatched ten
  // extra Redux actions per frame and changed nothing measurable: actions are
  // throttled by middleware, and even unthrottled, ten state updates produce
  // ONE render and therefore one SetImg. The component only ever sees the last
  // one. An amplifier that amplifies nothing is worse than none, because the
  // flat result reads as evidence.
  //
  // It doubles as a locator: if multiplying THIS path by ten does not multiply
  // the growth, the growth is not in this path.
  amplify(info) {
    const n = (typeof window !== 'undefined' && window.__DIAG_AMPLIFY__) | 0;
    if (n <= 0) return;
    const extra = Math.min(64, n);
    for (let k = 0; k < extra; k++) {
      this.decodeJpeg(info).then(({ src, release }) => {
        // Drawn into a scratch canvas, so the visible one is untouched and the
        // work is the same shape as the real path.
        if (!this._ampCanvas) this._ampCanvas = document.createElement('canvas');
        const sw = src.displayWidth || src.width, sh = src.displayHeight || src.height;
        if (this._ampCanvas.width !== sw || this._ampCanvas.height !== sh) {
          this._ampCanvas.width = sw; this._ampCanvas.height = sh;
        }
        this._ampCanvas.getContext('2d').drawImage(src, 0, 0);
        release();
      }).catch(() => {});
    }
  }

  decodeJpeg(info) {
    const bytes = info.jpegBytes;
    if (bytes && typeof ImageDecoder !== 'undefined') {
      const dec = new ImageDecoder({ data: bytes, type: 'image/jpeg' });
      return dec.decode().then(({ image }) => ({
        src: image,
        // The decoder is closed with the frame, not before it: the frame is
        // independent of the decoder once produced, but closing them together
        // keeps the ownership rule to one sentence.
        release: () => { try { image.close(); } catch (e) {} try { dec.close(); } catch (e) {} },
      }));
    }
    const blob = info.jpegBlob || new Blob([bytes], { type: 'image/jpeg' });
    return createImageBitmap(blob).then((bmp) => ({
      src: bmp,
      release: () => { try { bmp.close(); } catch (e) {} },
    }));
  }

  SetImg(img_info) {
    if (img_info == null || img_info == this.img_info) return;
    this.img_info = img_info;

    // JPEG path (core a7cd253d, opt-in via GS IMG_STREAMING_JPEG_QUALITY=N):
    // payload is a Blob; decode via createImageBitmap. Order matters here —
    // resizing secCanvas before the bitmap is ready CLEARS it, leaving any
    // draw() that fires during the decode-async-gap with a blank frame
    // (visible as flicker on live streams). Decode FIRST, then atomically
    // swap (resize + drawImage + cache). The previous bitmap stays visible
    // on secCanvas until that swap. Token guards against an older in-flight
    // decode clobbering a newer frame.
    if (img_info.jpegBytes || img_info.jpegBlob) {
      const w = img_info.width, h = img_info.height;
      const token = (this._jpegToken = (this._jpegToken || 0) + 1);
      // Announces "a decode is in flight; the draw() at the end of it is the
      // one that matters". InspectionUI's UPDATE used to draw synchronously
      // right after this call -- with the PREVIOUS bitmap under the NEW
      // overlays -- and then the decode callback drew again: measured as two
      // full-canvas draws per frame, half of them wasted (plus one frame of
      // new-overlay-on-old-image). Callers that check this flag skip the sync
      // draw; callers that don't behave exactly as before.
      this._imgDecodePending = true;
      this.amplify(img_info);
      this.decodeJpeg(img_info).then(({ src, release }) => {
        // A stale token means a NEWER SetImg is in flight and owns the
        // pending flag now -- leave it alone.
        if (this._jpegToken !== token) { release(); return; }
        this._imgDecodePending = false;
        const sw = src.displayWidth || src.width;
        const sh = src.displayHeight || src.height;
        // TEMP probe — confirm the decoded frame's intrinsic size matches the
        // header.
        if (sw !== w || sh !== h) {
          console.warn("JPEG size mismatch: header="+w+"x"+h+
            " decoded="+sw+"x"+sh+
            " full="+img_info.full_width+"x"+img_info.full_height+
            " scale="+img_info.scale+" fmt="+img_info.format);
        }
        // ONLY WHEN IT CHANGES.
        //
        // Assigning canvas.width reallocates the backing store even when the
        // value is identical, and this ran on every frame: 816x528x4 = 1.72 MB
        // discarded five times a second, 8.6 MB/min of GPU-backed buffers that
        // nothing references and nothing collects until memory pressure
        // arrives. The GPU process was measured growing 16 MB/min while the JS
        // heap sat flat, and a forced collection handed 260 MB back at once --
        // the signature of garbage nobody is retaining and nobody is sweeping.
        //
        // resize() a few lines down already guards its own canvas this way;
        // this one did not.
        //
        // Skipping the assignment also skips the implicit clear, which is safe
        // here for one specific reason: the drawImage on the next line covers
        // the whole canvas. The clear was never doing anything the draw did not
        // do again immediately.
        if (this.secCanvas.width !== sw || this.secCanvas.height !== sh) {
          this.secCanvas.width = sw;
          this.secCanvas.height = sh;
        }
        const ctx2nd = this.secCanvas.getContext('2d');
        ctx2nd.drawImage(src, 0, 0);
        // Released IMMEDIATELY, not kept until the next frame replaces it.
        //
        // The pixels now live in secCanvas; secCanvas_rawImg was only ever
        // assigned and released, never read, so holding the decoded frame kept
        // one frame of native memory alive for nothing. The previous version
        // released the OLD frame here and kept the new one -- correct, but one
        // frame more than necessary.
        this.releaseRawImg();
        release();
        // Decode is async: the draw() that ran synchronously on mount had no
        // image yet, so the canvas stayed blank until a mousemove forced a
        // redraw. Redraw now that secCanvas holds the image.
        if (typeof this.draw === 'function') this.draw();
      }).catch((err) => {
        log.warn("SetImg: JPEG decode failed", err);
        if (this._jpegToken === token) {
          this._imgDecodePending = false;
          // Parity with the old behaviour: the skipped sync draw would have
          // advanced the overlays over the previous image; do that now so a
          // failed decode doesn't freeze the annotations too.
          if (typeof this.draw === 'function') this.draw();
        }
      });
      return;
    }

    // Legacy raw RGBA: img is an ImageData.
    let img = img_info.img;
    // Same guard as the JPEG path above: an unchanged size must not
    // reallocate the backing store.
    if (this.secCanvas.width !== img.width || this.secCanvas.height !== img.height) {
      this.secCanvas.width = img.width;
      this.secCanvas.height = img.height;
    }
    this.releaseRawImg();
    this.secCanvas_rawImg = img;   // ImageData here, not an ImageBitmap
    let ctx2nd = this.secCanvas.getContext('2d');
    ctx2nd.putImageData(img, 0, 0);

    log.debug("SetImg::: UPDATE", ctx2nd);
  }

  

  scaleImageToFitScreen(img_info=this.img_info) {
    if(img_info===undefined)return;
    let mmpp = this.rUtil.get_mmpp();
    // console.log(img_info.scale*img_info.width*mmpp);

    let curScale = this.camera.GetCameraScale();
    this.camera.Scale(1/curScale);
    this.camera.Scale(this.canvas.width/(img_info.scale*img_info.width*mmpp));
    
    // console.log(this.canvas.width,(img_info.scale*img_info.width*mmpp));
    this.camera.SetOffset({ x: -(img_info.scale*img_info.width*mmpp)/2, y: -(img_info.scale*img_info.height*mmpp)/2 });
  }

  debounce(func, wait, immediate) {
    var timeout;
    return function () {
      var context = this, args = arguments;
      var later = function () {
        timeout = null;
        if (!immediate) func.apply(context, args);
      };
      var callNow = immediate && !timeout;
      clearTimeout(timeout);
      timeout = setTimeout(later, wait);
      if (callNow) func.apply(context, args);
    };
  };

  throttle(func, wait) {

    // Executes the func after delay time.
    let  timerId =  undefined;

    return function () {
      // console.log(timerId,wait);
      if(timerId!==undefined)
        clearTimeout(timerId);
      timerId = setTimeout(()=>{
        // console.log("CALLLLL");
        timerId=undefined;
        func();
      }, wait);
    };
  };

  zoom_emit() {
    // return this.zoom_full();
    let cW=this.canvas.width;
    let cH=this.canvas.height;

    // let maxEdge=cW>cH?cW:cH;
    // cW=cH=maxEdge;


    let alpha = .2;
    let ViewPort_expand= 0;
    let ViewPortX = -cW * alpha-ViewPort_expand;
    let ViewPortY = -cH * alpha-ViewPort_expand;
    let ViewPortW = cW - 2 * ViewPortX;
    let ViewPortH = cH - 2 * ViewPortY;
    let totalScale = this.camera.GetCameraScale();
    let offset = this.camera.GetCameraOffset();



    let crop = [
      (ViewPortX - offset.x - cW / 2) / totalScale,
      (ViewPortY - offset.y - cH / 2) / totalScale,
      ViewPortW / totalScale,
      ViewPortH / totalScale];
    let down_samp_level = 1.0 * crop[2] / (cW / (this.pixelRatio || 1));  // CSS px, not device: see resize()
    this.EmitEvent(
      {
        type: "down_samp_level_update",
        data: {
          down_samp_level,
          crop
        }
      }
    );
  }

  zoom_full() {

    let crop = [0,0,999999,999999];
    let down_samp_level = 0.001;
    this.EmitEvent(
      {
        type: "down_samp_level_update",
        data: {
          down_samp_level,
          crop
        }
      }
    );
  }
  onmouseswheel(evt) {
    // The zoom is ours; the browser's is not wanted on top of it.
    evt.preventDefault();
    let ret_val = this.scaleCanvas(this.mouseStatus, evt.deltaY / 4);
    this.debounce_zoom_emit();
    return ret_val;
  }

  scaleCanvas(scaleCenter, deltaY, scale = 1 / 1.01) {
    if (deltaY > 50) deltaY = 1;//Windows scroll hack => only 100 or -100
    if (deltaY < -50) deltaY = -1;

    scale = Math.pow(scale, deltaY);

    this.camera.Scale(scale,
      {
        x: (scaleCenter.x - (this.canvas.width / 2)),
        y: (scaleCenter.y - (this.canvas.height / 2))
      });

    this.draw();

    return false;
  }

  onmousemove(evt) {
    let pos = this.getMousePos(this.canvas, evt);
    this.mouseStatus.x = pos.x;
    this.mouseStatus.y = pos.y;
    let doDragging = false;

    let doDraw=true;
    //console.log("this.state.substate:",this.state.substate);
    
    // 
    switch (this.state.substate) {
      case UI_SM_STATES.DEFCONF_MODE_SHAPE_EDIT:
        doDraw=true;
        if (this.EditPoint != null) break;
      case UI_SM_STATES.DEFCONF_MODE_NEUTRAL:
      case UI_SM_STATES.INSP_MODE_NEUTRAL:
        doDragging = true;
        break;
      
      case UI_SM_STATES.DEFCONF_MODE_MEASURE_CREATE:
      case UI_SM_STATES.DEFCONF_MODE_AUX_POINT_CREATE:
        doDraw=true;
        break;
    }

    if (this.state.state === UI_SM_STATES.MAIN) {
      doDragging = true;
    }

    if (doDragging) {
      if (this.mouseStatus.status == 1) {
        
        doDraw=true;
        this.camera.StartDrag({ x: pos.x - this.mouseStatus.px, y: pos.y - this.mouseStatus.py });
      }

    }
    if(doDraw)
    {
      this.ctrlLogic();
      this.draw();
    }
  }

  onmousedown(evt) {

    let pos = this.getMousePos(this.canvas, evt);
    this.mouseStatus.px = pos.x;
    this.mouseStatus.py = pos.y;
    this.mouseStatus.x = pos.x;
    this.mouseStatus.y = pos.y;
    this.mouseStatus.status = 1;
    // Set on the press and left alone for the rest of the gesture: what the
    // gesture STARTED as is what it is.
    this.mouseStatus.isTouch = !!(evt && evt.isTouch);

    this.ctrlLogic();
    this.draw();
  }

  onmouseup(evt) {
    let pos = this.getMousePos(this.canvas, evt);
    this.mouseStatus.x = pos.x;
    this.mouseStatus.y = pos.y;
    this.mouseStatus.status = 0;
    this.camera.EndDrag();

    this.debounce_zoom_emit();
    this.ctrlLogic();
    this.draw();
  }
  onmouseout(evt) {
    if (this.mouseStatus.status == 1) {
      this.onmouseup(evt);
    }
  }


  resize(width, height) {
    // THE BACKING STORE IS IN DEVICE PIXELS. THE LAYOUT IS IN CSS PIXELS.
    //
    // This set canvas.width to the CSS width the resize detector reported, so
    // on any display that is not at 100% -- Windows at 125% or 150%, a
    // HiDPI panel, an Electron zoom -- the canvas held FEWER pixels than the
    // box it was stretched across, and the compositor scaled the whole overlay
    // up. Every line, every glyph, every caliper tick was resampled. That is
    // the stair-stepped, broken-looking lettering: not the font, not the
    // anti-aliasing, and not a Windows visual effect. Canvas 2D anti-aliases
    // in greyscale (never subpixel/LCD, which is disabled on a canvas with an
    // alpha channel), and greyscale AA cannot survive being magnified.
    //
    // So: allocate width*dpr by height*dpr, and pin the CSS box to the size
    // the layout asked for. Everything downstream already works in canvas
    // pixels -- worldTransform centres on canvas.width/2, camera.Scale fits
    // the image to canvas.width -- so the picture is identical, drawn at the
    // resolution the screen actually has.
    //
    // Two places have to be told, because they are the two that DON'T mean
    // device pixels: the mouse, which arrives in CSS pixels, and the stream
    // negotiation, which must keep asking for the same number of image pixels
    // as before or the bandwidth goes up with the display scaling.
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    // Compared in CSS pixels: the old guard compared the DEVICE width against
    // the CSS width it was handed, so at any dpr != 1 it never matched and
    // every resize event reallocated the backing store.
    if (this._cssW !== undefined &&
        Math.abs(this._cssH - height) + Math.abs(this._cssW - width) < 5 &&
        this.pixelRatio === dpr) return;
    this._cssW = width; this._cssH = height;
    this.pixelRatio = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.canvas.style.width = width + "px";
    this.canvas.style.height = height + "px";
    if (this.rUtil) this.rUtil.hostCanvas = this.canvas;
    //this.ctrlLogic();
    // The stream resolution is chosen from the canvas size, so a canvas that
    // changes size without saying so leaves the core sending the wrong number
    // of pixels. Only the mouse handlers emitted this before, which meant the
    // level was never negotiated at all unless someone zoomed -- including on
    // first layout, where this is the event that establishes the size.
    // Throttled (500 ms), so a drag-resize renegotiates once at the end.
    this.debounce_zoom_emit();
    this.draw();
  }



  worldTransform() {
    let wMat = new DOMMatrix();

    wMat.translateSelf((this.canvas.width / 2), (this.canvas.height / 2));
    this.camera.CameraTransform(wMat);
    //let center = this.getReportCenter();
    //wMat.translateSelf(-center.x, -center.y);

    return wMat;

  }



  VecX2DMat(vec, mat) {

    let XX = vec.x * mat.a + vec.y * mat.c + mat.e;
    let YY = vec.x * mat.b + vec.y * mat.d + mat.f;
    return { x: XX, y: YY };
  }
}


// Hook-driven canvas (ported from WebUI2's DrawHook_CanvasComponent, adapted to this
// proto). Instead of the global redux state machine deciding what to draw/interact, a
// single `drawHook(ctrl_or_draw, g, canvas)` callback owns BOTH: ctrl_or_draw=true on
// the control pass (mouse), false on the draw pass. `g` carries the ctx, world matrix
// (+inverse), and the mouse position in WORLD coords (object-frame mm). This makes the
// SBM setup studio fully self-contained — no state-machine coupling. Camera pan/zoom is
// inherited from the proto; set `captureDrag=true` (e.g. while dragging the localization
// line) to suppress pan so the hook owns the drag.
class DrawHook_CanvasComponent extends EverCheckCanvasComponent_proto {
  constructor(canvasDOM) {
    super(canvasDOM);
    this.drawHook = undefined;   // (ctrl_or_draw, g, canvas) => void
    this.captureDrag = false;    // true = drag is the hook's (no camera pan)
    this.g = undefined;
    this._fitDone = false;
  }

  buildG(ctx) {
    let wt = this.worldTransform();
    let inv = new DOMMatrix([wt.a, wt.b, wt.c, wt.d, wt.e, wt.f]).invertSelf();
    return {
      ctx,
      worldTransform: wt,
      worldTransform_inv: inv,
      mouseOnCanvas: this.VecX2DMat(this.mouseStatus, inv),
      pmouseOnCanvas: this.VecX2DMat({ x: this.mouseStatus.px, y: this.mouseStatus.py }, inv),
      mouseStatus: this.mouseStatus,
      mouseEdge: (this.mouseStatus.status != this.mouseStatus.pstatus),
    };
  }

  // Fit the loaded image to the view once, on first SetImg.
  //
  // The fit divides by rUtil's mmpp, which HookCanvasComponent now sets from
  // the def before handing over the picture -- without it the mmpp was 1 and a
  // newly captured object came up about seventy times too small.
  //
  // It still lands at roughly a fifth of the canvas rather than filling it,
  // because the proto sizes the view from img_info.scale * img_info.width while
  // this canvas draws secCanvas at mmpp per secCanvas pixel. Computing it from
  // secCanvas instead was tried and is WRONG here: at the first SetImg that
  // buffer is still the low-resolution preview, so the fit overshoots by the
  // downsample factor and the picture opens larger than the view. Fixing it
  // properly means re-fitting when the full-resolution frame lands, not
  // changing the arithmetic.
  SetImg(img_info) {
    super.SetImg(img_info);
    if (!this._fitDone && this.img_info) { this.scaleImageToFitScreen(); this._fitDone = true; }
  }

  // Proto.onmousemove gates on this.state (the global SM) — override to a
  // state-free version: pan while dragging unless the hook captured the drag.
  onmousemove(evt) {
    let pos = this.getMousePos(this.canvas, evt);
    this.mouseStatus.x = pos.x;
    this.mouseStatus.y = pos.y;
    if (this.mouseStatus.status == 1 && !this.captureDrag) {
      this.camera.StartDrag({ x: pos.x - this.mouseStatus.px, y: pos.y - this.mouseStatus.py });
    }
    this.ctrlLogic();
    this.draw();
  }

  ctrlLogic() {
    let ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    this.g = this.buildG(ctx);
    if (this.drawHook) this.drawHook(true, this.g, this);
    this.mouseStatus.pstatus = this.mouseStatus.status;
  }

  draw() {
    let ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    let m = this.worldTransform();
    ctx.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
    this.g = this.buildG(ctx);
    if (this.drawHook) this.drawHook(false, this.g, this);
  }
}


class Preview_CanvasComponent extends EverCheckCanvasComponent_proto {


  constructor(canvasDOM) {
    super(canvasDOM);
    this.edit_DB_info = null;
    this.db_obj = null;
    this.mouse_close_dist = 10;



    this.state = undefined;//UI_SM_STATES.DEFCONF_MODE_NEUTRAL;


    this.EditShape = null;
    this.CandEditPointInfo = null;
    this.EditPoint = null;
    // Which control point is selected, and whether a drag may move it.
    this.EditPointSel = null;
    this.EditPointArmed = false;
    this.EditGrab = null;
    this.ShowInspectionNote = false;
    // Standalone preview: show a raw live frame at the INSTRUMENT's own scale,
    // using no def-file state whatsoever. See SetStandalonePreview below.
    this.standalonePreview = false;

    this.EmitEvent = (event) => { log.debug(event); };
  }

  // Put this canvas in standalone-preview mode: a raw live frame, drawn at the
  // instrument scale, with every def-derived input ignored.
  //
  // The normal (def editor) path takes all three of its spatial inputs from the
  // loaded def: mmpp from the def's cam_param / sig360, the origin from the
  // def's sig360 centre, and the fit extent from the def's signature magnitude.
  // For camera calibration and lens aiming those are not just unavailable, they
  // are the WRONG numbers -- a def's scale belongs to whatever image was
  // side-loaded with it, whereas the frame on screen came from this camera
  // through this lens. The authority for that is the instrument calibration
  // (lens_calib.json um_per_px), which the caller passes in here.
  //
  // Without this, the def-shaped assumptions fail silently: draw() returns on
  // its cameraParam guard, so a def-less page receives every frame and paints a
  // fully transparent canvas with nothing logged anywhere. See CORE0_1_CAVEATS
  // J8.
  SetStandalonePreview(mmpp) {
    this.standalonePreview = true;
    if (Number.isFinite(mmpp) && mmpp > 0) {
      this.rUtil.renderParam.mmpp = mmpp;
      this.scaleImageToFitScreen();
    }
  }

  SetShowInspectionNote(doShow=false)
  {
    this.ShowInspectionNote=doShow;
  }
  SetState(state) {
    log.debug(state);
    let stateObj = xstate_GetCurrentMainState(state);
    let stateStr = JSON.stringify(stateObj);
    if (JSON.stringify(this.state) === stateStr) return;

    this.state = JSON.parse(stateStr);
    
    if (
      this.state.state == UI_SM_STATES.DEFCONF_MODE &&
      this.state.substate == UI_SM_STATES.DEFCONF_MODE_NEUTRAL) {
      this.EmitEvent(DefConfAct.Edit_Tar_Update(null));
      this.EditShape = null;
      this.EditPoint = null;
    }

  }


  scaleImageToFitScreen(img_info=this.img_info) {
    if(img_info===undefined)return;
    let mmpp = this.rUtil.get_mmpp();
    // Normally the fit targets the def's signature extent, not the frame -- the
    // editor wants the PART filling the view, not the sensor. A standalone
    // preview has no part to frame, and edit_info still carries whatever def was
    // loaded last, so honouring magnitude here would zoom the raw frame to a
    // stale, unrelated scale. Fit to the image extent instead.
    let magArr = this.standalonePreview ? undefined
      : GetObjElement(this.edit_DB_info.inherentShapeList,[0,"signature","magnitude"]);



    let minCanvasWH=this.canvas.width<this.canvas.height?this.canvas.width:this.canvas.height;
    let maxSig=(magArr===undefined)?
      img_info.scale*img_info.width*mmpp:
      magArr.reduce((max,mag)=>mag>max?mag:max,1)*2*1.1;
    // maxSig=img_info.width*mmpp;
    // console.log(maxSig,maxSig/mmpp,img_info.width*mmpp,img_info.width);


    let curScale = this.camera.GetCameraScale();
    this.camera.Scale(1/curScale);
    this.camera.Scale(minCanvasWH/maxSig);

    // In the def path the frame gets centred by draw()'s translate to the def's
    // sig360 centre. A standalone preview has no sig360, and drawing from the
    // origin puts the frame's top-left at the middle of the view, so it must
    // centre on its own -- otherwise the frame drifts off-centre the moment the
    // canvas is resized (opening the side panel was enough).
    if (this.standalonePreview) {
      this.camera.SetOffset({
        x: -img_info.scale * img_info.width  * mmpp / 2,
        y: -img_info.scale * img_info.height * mmpp / 2,
      });
    }

    // let center = this.db_obj.getsig360infoCenter();

    // console.log(this.canvas.width,(img_info.scale*img_info.width*mmpp));
    // this.camera.SetOffset({ x: -center.x, y: -center.y });
  }
  EditDBInfoSync(edit_DB_info) {
    // A standalone preview owns its scale and has no def to sync against;
    // pulling mmpp out of edit_DB_info here would overwrite the instrument
    // value with a def's (or with the 1 fallback when there is no def at all).
    if (this.standalonePreview) return;
    this.edit_DB_info = edit_DB_info;
    this.db_obj = edit_DB_info._obj;
    if (this.db_obj === undefined || this.db_obj == null || this.db_obj.cameraParam === undefined) return;
    this.rUtil.setEditor_db_obj(this.db_obj);
    // A pushed stream frame must not replace what this preview is showing.
    // The slot it lives in is shared with the def's own picture, so a machine
    // running an inspection behind this screen used to animate the preview of
    // a recipe nobody was inspecting. Requested images (def load, image switch,
    // CHECK) are unmarked and still land.
    const streamed = !!(edit_DB_info.img && edit_DB_info.img.fromStream);
    let imageChanged = !streamed && edit_DB_info.img != this.img_info;
    if (!streamed) this.SetImg(edit_DB_info.img);
    
    // getEditorMmpp, NOT the raw getsig360info_mmpp.
    //
    // The raw one reads sig360info.reports[0].mmpp and returns 1 out of its
    // catch when there is no signature. A def built through TAKE -> SBM never
    // runs a sig360 extraction, so it has no @__SIGNATURE__ at all -- and this
    // preview then rendered it at one millimetre per pixel while an older def
    // that had been migrated from sig360 rendered correctly beside it. Same
    // code, same machine, same mmpp in the file; the only difference was
    // whether a signature happened to be present.
    //
    // getEditorMmpp exists for exactly this: signature first, then the
    // instrument, then cam_param, then 1. See mmppRule.mjs.
    let mmpp = this.db_obj.getEditorMmpp
      ? this.db_obj.getEditorMmpp() : this.db_obj.getsig360info_mmpp();
    this.rUtil.renderParam.mmpp = mmpp;
    if(imageChanged)
      this.scaleImageToFitScreen();

  }



  SetImg(img_info) {
    if(img_info==null)return;
    // if(this.img_info==img_info)return;
    super.SetImg(img_info);
  }
  ctrlLogic() {
  }

  setMatrix(ctx, matrix) {

    ctx.setTransform(matrix.a, matrix.b, matrix.c,
      matrix.d, matrix.e, matrix.f);
  }

  draw() {
    if (!this.standalonePreview) {
      if (this.db_obj === undefined || this.db_obj == null || this.db_obj.cameraParam === undefined) return;
    }
    if(this.img_info===undefined)
    {
      return;
    }

    let mmpp = this.rUtil.get_mmpp();


    let ctx = this.canvas.getContext('2d');
    let ctx2nd = this.secCanvas.getContext('2d');
    ctx.lineWidth = this.rUtil.getIndicationLineSize();
    ctx.resetTransform();
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    let matrix = this.worldTransform();
    ctx.setTransform(matrix.a, matrix.b, matrix.c,
      matrix.d, matrix.e, matrix.f);
  
    {
      //TODO:HACK: 4X4 times scale down for transmission speed
      ctx.save();
      let scale = 1;
      if (this.img_info !== undefined && this.img_info.scale !== undefined)
        scale = this.img_info.scale;

      ctx.imageSmoothingEnabled = scale!=1;
      ctx.webkitImageSmoothingEnabled = scale!=1;
      let mmpp_mult = scale * mmpp;
      ctx.scale(scale * mmpp, scale * mmpp);
      if (this.img_info !== undefined && this.img_info.offsetX !== undefined
          && this.img_info.offsetY !== undefined) {
        ctx.translate(this.img_info.offsetX / scale, this.img_info.offsetY / scale);
      }
      // ctx.translate(-1 * mmpp_mult, -1 * mmpp_mult);
      //ctx.translate(-1 * scale * mmpp, -1 * mmpp_mult);




      // ALIGN <def>.png TO THE DEF FEATURES.
      // The features live in the reference/init sig360 frame. If this def recorded
      // the saved image's OWN sig360 (def_image_reg, see DefConfUI save), map that
      // image's sig360 onto the reference so its content registers with the
      // features even when it isn't the original init image. Guarded so it is an
      // exact identity for an init-image save (img reg == reference) and skipped
      // entirely for legacy defs -> zero change to existing rendering.
      // NOTE: coordinate frame/sign (and isFlipped) pending visual verification.
      // A standalone preview registers against nothing: no def_image_reg to
      // rotate by and no sig360 centre to translate to, so the frame is drawn at
      // the origin and this whole block is skipped. (Letting it run would only
      // "work" by throwing into the catch on a null db_obj.)
      if (!this.standalonePreview)
      try {
        // The calibration preview (disableImageAlign) shows a raw live frame, not
        // a def image, so it must NOT apply def_image_reg rotation -- ignore reg
        // and fall through to the centering-only branch below.
        const reg = this.disableImageAlign ? null : (this.edit_DB_info && this.edit_DB_info.def_image_reg);
        // ONE PATH, because there is only one computation.
        //
        // THE SIGNATURE CARRIES NO ANGLE. The reference frame IS the source
        // image at 0 degrees -- measured on this bench, sig360's
        // reports[0].orientation is 0 on every def, whatever angle the part was
        // sitting at. All of the rotation lives in def_image_reg.angle, which
        // is written straight off an inspection report and is in ROTATE space,
        // so rotating the image BY it brings the object upright.
        //
        // This used to be two branches. The one for defs with a sig360 report
        // rotated; the one for defs without -- every def built through
        // TAKE -> SBM, which never runs a sig360 extraction -- only translated.
        // Those defs came up in the main preview at the right scale, in the
        // right place, at the ORIGINAL angle, while the def editor showed the
        // same recipe upright because it rectifies against a live inspection
        // report. Reported as a preview bug; it was this missing rotate.
        //
        // The old rotate was also guarded by `differs` (reg not equal to the
        // reference). With orientation always 0 that guard only ever suppressed
        // a rotate(0), so collapsing the branches changes nothing that worked
        // and gives the two kinds of def one behaviour.
        //
        // Same three operations, same order, as the def editor's own fallback
        // (DEFCONF_CanvasComponent) and as SBMStudio's drawImage: mirror,
        // rotate the object upright, then put its origin at (0,0). The features
        // and every measurement were authored in that frame.
        if (reg && typeof reg.cx === 'number' && typeof reg.cy === 'number') {
          if (reg.isFlipped) ctx.scale(1, -1);
          if (reg.angle) ctx.rotate(reg.angle);
          ctx.translate(-reg.cx/mmpp, -reg.cy/mmpp);
        }
        else
        {
          // No registration at all: legacy sig360 defs, and the calibration
          // preview, which deliberately ignores reg (disableImageAlign).
          //
          // getsig360infoCenter() catches internally and returns {0,0} when
          // there is no report, and translate(0,0) is a no-op -- so a def with
          // neither used to be drawn at the origin, correct scale, no offset,
          // silently. It says so now.
          let center = (this.db_obj && this.db_obj.getsig360infoCenter)
                       ? this.db_obj.getsig360infoCenter() : { x: 0, y: 0 };
          if (center && isFinite(center.x) && isFinite(center.y)
              && (center.x || center.y))
            ctx.translate(-center.x/mmpp, -center.y/mmpp);
          else
            log.error("[imgAlign] no sig360 centre and no def_image_reg -- the "
                      + "def image is drawn UNPLACED (scale right, offset zero). "
                      + "db_obj:", !!this.db_obj, "center:", center);
        }
      } catch (e) {
        // Never silent again. This catch used to be empty, so every failure of
        // the alignment above -- a missing sig360info, a null db_obj, a bad
        // number -- produced an image at the origin and no evidence at all.
        // The picture looked plausible, which is what made it expensive: the
        // scale is unaffected, so only the offset is wrong, and an operator
        // reads that as "the def does not match the part".
        log.error("[imgAlign] alignment threw -- the def image is drawn "
                  + "UNPLACED (scale right, offset zero):", e && e.message, e);
      }

      this.rUtil.alignImagePixelGrid(ctx);
      ctx.drawImage(this.secCanvas, 0, 0);
      
      // The boundary moves with the image, on purpose: it bounds the drawn
      // pixels, so it belongs at -0.5 and width-0.5 -- the outer edges of the
      // first and last pixel, not the centres of them.
      ctx.strokeStyle = "rgba(120, 120, 120,30)";
      let curScale=this.camera.GetCameraScale();
      ctx.lineWidth = 200/curScale/scale;
      this.rUtil.drawImageBoundaryGrid(ctx,this.img_info,100000/curScale);

      


    
      ctx.restore();
    }
    

    //draw box 0,0 to 100,100
    // ctx.strokeStyle = "rgba(255,0,0,1)";
    // ctx.lineWidth = 3;
    // ctx.strokeRect(0, 0, 100, 100);
    // ctx.closePath();


    let skipDrawIdxs = [];


    if(this.ShowInspectionNote!=true)
      return
   




    
    let unitConvert = {
      unit: "mm",//"μm",
      mult: 1
    }

    {


      this.Mouse2SecCanvas = matrix.invertSelf();
      let invMat = this.Mouse2SecCanvas;
      //this.Mouse2SecCanvas = invMat;
      let mPos = this.mouseStatus;
      let mouseOnCanvas2 = this.VecX2DMat(mPos, invMat);
      // console.log("mouseOnCanvas2",mouseOnCanvas2);

    }

    ctx.closePath();
    ctx.save();




    this.rUtil.drawShapeList(ctx, this.StripLocRegions(this.edit_DB_info._obj.shapeList), null, skipDrawIdxs, this.edit_DB_info._obj.shapeList, unitConvert,false,false);
    this.rUtil.drawInherentShapeList(ctx, this.edit_DB_info.inherentShapeList,
                                     this.edit_DB_info._obj.shapeList);

    
  }

  // Sample the image pixel under the mouse. Rebuilds the SAME secCanvas->canvas
  // transform draw() uses (worldTransform . scale(scale*mmpp) . translate(offset))
  // and inverts it to map a canvas point back to a secCanvas (image) pixel, then
  // reads it. Returns {ix,iy,r,g,b,lum} (lum = Rec.601 luma), or undefined if
  // off-image / not ready.
  brightnessAtEvent(evt) {
    if (this.img_info === undefined || this.secCanvas === undefined) return undefined;
    if (this.secCanvas.width === 0 || this.secCanvas.height === 0) return undefined;
    let mmpp = this.rUtil.get_mmpp();
    let scale = (this.img_info.scale !== undefined) ? this.img_info.scale : 1;
    let M = this.worldTransform();                       // fresh DOMMatrix per call
    M.scaleSelf(scale * mmpp, scale * mmpp);
    if (this.img_info.offsetX !== undefined && this.img_info.offsetY !== undefined)
      M.translateSelf(this.img_info.offsetX / scale - 0.5, this.img_info.offsetY / scale - 0.5);
    let pos = this.getMousePos(this.canvas, evt);         // canvas-pixel coords
    let p = this.VecX2DMat(pos, M.inverse());             // -> secCanvas pixel
    let ix = Math.floor(p.x), iy = Math.floor(p.y);
    if (!Number.isFinite(ix) || !Number.isFinite(iy)) return undefined;
    if (ix < 0 || iy < 0 || ix >= this.secCanvas.width || iy >= this.secCanvas.height) return undefined;
    let d = this.secCanvas.getContext('2d').getImageData(ix, iy, 1, 1).data;
    let lum = Math.round(0.299 * d[0] + 0.587 * d[1] + 0.114 * d[2]);
    return { ix, iy, r: d[0], g: d[1], b: d[2], lum };
  }

}



class INSP_CanvasComponent extends EverCheckCanvasComponent_proto {

  constructor(canvasDOM) {
    super(canvasDOM);
    this.ERROR_LOCK = false;
    this.edit_DB_info = null;
    this.db_obj = null;
    this.mouse_close_dist = 10;
    this.doImageFitting=true;
    this.doRotateView=true;
    this.colorSet =
      Object.assign(this.colorSet,
        {
          inspection_Pass: "rgba(0,255,0,0.1)",
          inspection_production_Fail: "rgba(128,128,0,0.3)",
          inspection_Fail: "rgba(255,0,0,0.1)",
          inspection_UNSET: "rgba(128,128,128,0.1)",
          inspection_NA: "rgba(64,64,64,0.1)",


          color_NA: "rgba(128,128,128,0.5)",

          color_UNSET: "rgba(128,128,128,0.5)",
          color_SUCCESS: this.colorSet.measure_info,
          color_FAILURE_opt: {
            submargin1: "rgba(255,255,0,0.5)",
          },
          color_FAILURE: "rgba(255,0,0,0.5)",
        }
      );


    this.state = undefined;//UI_SM_STATES.DEFCONF_MODE_NEUTRAL;


    this.EditShape = null;
    this.CandEditPointInfo = null;
    this.EditPoint = null;
    // Which control point is selected, and whether a drag may move it.
    this.EditPointSel = null;
    this.EditPointArmed = false;
    this.EditGrab = null;

    this.ROISettingCallBack = undefined;
    this.EmitEvent = (event) => { log.info(event); };
    this.ROISettingInfo=undefined;

    // this.stream_img = new Image(); 
    // this.stream_img.src = "http://localhost:7603/CAM1.mjpg";
  }

  SetStreamImageSrc(url)
  {
    // this.stream_img.src = url;
  }
 
  resourceClean() {
    if (this._onWheelBound) this.canvas.removeEventListener('wheel', this._onWheelBound);
    this.stream_img=null;
    log.debug("resourceClean......")
  }


  SetROISettingCallBack(callback)
  {
    this.ROISettingCallBack=callback;
    if(this.ROISettingCallBack!==undefined)
    {
      this.ROISettingInfo={
      };
    }
    else
    {
      this.ROISettingInfo=undefined;
    }
  }

  SetMeasureDisplayRank(rank)
  {
    this.measureDisplayRank=rank;
  }
  ScreenCoordTo_mm_pix(coord)
  {
    let mmpp = this.rUtil.get_mmpp();
    //let mmpp = this.rUtil.get_mmpp();
    let wMat = this.worldTransform();
    //log.debug("this.camera.matrix::",wMat);
    let worldTransform = new DOMMatrix().setMatrixValue(wMat);
    let worldTransform_inv = worldTransform.invertSelf();
    //this.Mouse2SecCanvas = invMat;
    let mouseOnCanvas = this.VecX2DMat(coord, worldTransform_inv);
    return {
      x_mm:mouseOnCanvas.x,
      y_mm:mouseOnCanvas.y,
      x_pix:mouseOnCanvas.x/mmpp,
      y_pix:mouseOnCanvas.y/mmpp,
    }
  }
  
  onmousemove(evt) 
  {

    let pos = this.getMousePos(this.canvas, evt);
    this.mouseStatus.x = pos.x;
    this.mouseStatus.y = pos.y;
    // For the NA markers: the reason text is shown only for the marker under
    // the pointer (see renderUTIL.drawNAReason). SCREEN coordinates,
    // deliberately -- the hit test then needs no opinion about which
    // coordinate frame the shapes are in, which is the thing that has been
    // wrong twice today.
    //
    // No redraw is forced here: this canvas already redraws per frame from the
    // live stream, so the hover appears on the next one.
    if (this.rUtil) this.rUtil.hoverScreen = { x: pos.x, y: pos.y };
    let doDragging = true;

    if (doDragging) {
      if (this.mouseStatus.status == 1) {
        this.camera.StartDrag({ x: pos.x - this.mouseStatus.px, y: pos.y - this.mouseStatus.py });

        this.ctrlLogic();
        this.draw();
      }

    }


    if(this.ROISettingCallBack!==undefined)
    {
      

      let mm_pix = this.ScreenCoordTo_mm_pix(this.mouseStatus);

      
      this.ROISettingInfo.current={};
      let info = this.ROISettingInfo.current;
      info.mm={
        x:mm_pix.x_mm,
        y:mm_pix.y_mm,
      }
      
      // y from y_pix, not x_pix. The copy-paste made the live rubber-band's y
      // track its own x, so a drag read back as a square on the diagonal. Only
      // `current` was affected -- start/end were always right -- which is why it
      // survived: the committed rectangle was correct and only the preview lied.
      info.pix={
        x:mm_pix.x_pix,
        y:mm_pix.y_pix,
      }

      this.draw();
    }


  }

  
  onmousedown(evt) 
  {
    if(this.ROISettingCallBack===undefined)
      super.onmousedown(evt);
    else
    {
      let pos = this.getMousePos(this.canvas, evt);
      
      let mm_pix = this.ScreenCoordTo_mm_pix(pos);
      
      this.ROISettingInfo.start={};
      let info = this.ROISettingInfo.start;
      info.mm={
        x:mm_pix.x_mm,
        y:mm_pix.y_mm,
      }
      
      info.pix={
        x:mm_pix.x_pix,
        y:mm_pix.y_pix,
      }

    }
  }

  onmouseup(evt) 
  {
    if(this.ROISettingCallBack===undefined)
      super.onmouseup(evt);
    else
    {
      let pos = this.getMousePos(this.canvas, evt);
      
      let mm_pix = this.ScreenCoordTo_mm_pix(pos);
      
      this.ROISettingInfo.end={};
      let info = this.ROISettingInfo.end;
      info.mm={
        x:mm_pix.x_mm,
        y:mm_pix.y_mm,
      }
      
      info.pix={
        x:mm_pix.x_pix,
        y:mm_pix.y_pix,
      }

      this.ROISettingCallBack(this.ROISettingInfo);
      this.ROISettingInfo=undefined;
      this.ROISettingCallBack=undefined;

      this.ctrlLogic();
      this.draw();


    }
  }

  SetState(state) {
    log.debug(state);
    let stateObj = xstate_GetCurrentMainState(state);
    let stateStr = JSON.stringify(stateObj);
    if (JSON.stringify(this.state) === stateStr) return;

    this.state = JSON.parse(stateStr);

  }

  EditDBInfoSync(edit_DB_info,updateImgOnly=false) {
    if(updateImgOnly==false)
    {
      // updateImgOnly==false is InspectionUI telling us a NEW image arrived.
      // Swapping edit_DB_info here is what pairs BOTH the measurement overlay
      // and the station state to this frame -- draw_station_overlay reads the
      // station block straight out of it, so there is nothing else to advance.
      this.edit_DB_info = edit_DB_info;
      this.db_obj = edit_DB_info._obj;
      this.rUtil.setEditor_db_obj(this.db_obj);
      // FREEZE the measurements to this image. A reference is not a snapshot.
      //
      // Holding the previous edit_DB_info (the updateImgOnly path below) pairs
      // the wrapper -- station, _obj -- because the reducer replaces the wrapper
      // per report. It does NOT pair the measurements: those are read out of
      // edit_DB_info.reportStatisticState.trackingWindow, which the reducer
      // MUTATES IN PLACE (push, isCurObj flags, repeat-merges into the existing
      // entry). Same object graph, so "keeping the old edit_DB_info" kept a live
      // view of the newest report and drew it over an older picture.
      //
      // Invisible at low rate, because the newest report IS the one on screen.
      // Measured on the bench 2026-08-20: 272 of 400 stream sessions carried a
      // report with NO image (images are capped at OK/NG/NA_MAX_FPS, reports
      // never are), so between two pictures the window advances several times
      // and the overlay runs ahead -- exactly the "overlay does not match the
      // image at speed" this fixes.
      //
      // Deep copy: the entries themselves are updated in place when a repeat
      // report merges into the tracking window, so copying the array is not
      // enough. Paid once per IMAGE (~6/s), not per report (25-40/s) -- cheaper
      // than the per-draw shapeList clone already in drawInspection.
      const _rss = edit_DB_info.reportStatisticState;
      const _cur = (_rss && Array.isArray(_rss.trackingWindow))
        ? _rss.trackingWindow.filter((x) => x.isCurObj) : [];
      this.frameReportList = dclone(_cur);
    }
    this.SetImg(edit_DB_info.img);
    // cameraParam can be undefined when the def has no embedded cam_param
    // (e.g. fresh def, or report not yet attached). Default to identity so
    // the canvas still renders rather than crashing the boundary.
    let mmpp = (this.db_obj.cameraParam && this.db_obj.cameraParam.mmpb2b != null && this.db_obj.cameraParam.ppb2b != null)
      ? this.db_obj.cameraParam.mmpb2b / this.db_obj.cameraParam.ppb2b
      : 1;
    this.rUtil.renderParam.mmpp = mmpp;

    if(this.doImageFitting!=false)
    {
      
      this.scaleImageToFitScreen();
      this.doImageFitting=false;
    }
  }




  SetShape(shape_obj, id) {
    this.tmp_EditShape_id = id;
    this.EmitEvent(DefConfAct.Shape_Set({ shape: shape_obj, id: id }));
  }



  inspectionResult(objReport) {
    let judgeReports = objReport.judgeReports;
    let ret_status = judgeReports.reduce((res, obj) => {
      log.debug("[inspectionResult] judge", obj);
      if (res == INSPECTION_STATUS.NA || res == INSPECTION_STATUS.UNSET) return res;
      if (res == INSPECTION_STATUS.FAILURE) {
        if (obj.status == INSPECTION_STATUS.NA) return INSPECTION_STATUS.NA;
        return res;
      }
      return obj.status;
    }
      , INSPECTION_STATUS.SUCCESS);

    if (ret_status == undefined) {
      return INSPECTION_STATUS.NA;
    }

    return ret_status;
  }
  rotateVector(vec, ang)
  {
      // not right!
      return {
          x:vec.x * Math.cos(ang) - vec.y * Math.sin(ang),
          y:vec.x * Math.sin(ang) + vec.y * Math.cos(ang)
      };
  };

  draw() {
    // draw_INSP draws the station itself, underneath the results (see there).
    // This call is the fallback for the frames where it BAILED -- no report, no
    // edit_DB_info, no image yet -- which is exactly when the station is being
    // set up and must still be visible on an empty plate. That was the original
    // reason it lived out here; it still holds, it is just no longer the only
    // case.
    this._stationDrawnThisFrame = false;
    this.draw_INSP();
    if (!this._stationDrawnThisFrame) this.draw_station_overlay();
  }


  zoom_emit() {
    // return this.zoom_full();
    let cW=this.canvas.width;
    let cH=this.canvas.height;

    // let maxEdge=cW>cH?cW:cH;
    // cW=cH=maxEdge;


    let alpha = .2;
    let ViewPort_expand= 0;
    let ViewPortX = -cW * alpha-ViewPort_expand;
    let ViewPortY = -cH * alpha-ViewPort_expand;
    let ViewPortW = cW - 2 * ViewPortX;
    let ViewPortH = cH - 2 * ViewPortY;
    let totalScale = this.camera.GetCameraScale();
    let offset = this.camera.GetCameraOffset();



    let crop = [
      (ViewPortX - offset.x - cW / 2) / totalScale,
      (ViewPortY - offset.y - cH / 2) / totalScale,
      ViewPortW / totalScale,
      ViewPortH / totalScale];
    
    let down_samp_level = 1.0 * crop[2] / (cW / (this.pixelRatio || 1));  // CSS px, not device: see resize()
    // Sensor pixels per canvas pixel -- the whole basis for choosing a stream
    // resolution, computed HERE because this is the only place that holds both
    // halves of it consistently.
    //
    // The first attempt sent mm-per-canvas-pixel and let InspectionUI divide by
    // its own instrument_mmpp (lens_calib.json). That is the same algebra and
    // the wrong answer: the camera transform on this canvas is built from
    // rUtil.get_mmpp(), and when the two disagree the quotient is meaningless.
    // Measured: it asked for level 4 where the truth was 0.68, and the core
    // duly streamed a 204 px wide live view.
    //
    // Note down_samp_level above is NOT this: crop is the viewport expanded by
    // alpha on each side, so it carries a 1+2*alpha (=1.4) inflation.
    const _mmpp_view = this.rUtil.get_mmpp();
    const sensor_px_per_canvas_px = (_mmpp_view > 0 && totalScale > 0)
      ? 1.0 / (totalScale * _mmpp_view) : 0;
    if(this.doRotateView==true)
    {
      let mmpp = this.rUtil.get_mmpp();
      if(this.img_info!==undefined)
      {
        crop= [
          0,0,
          (this.img_info.full_height+100)*mmpp,
          (this.img_info.full_width+100)*mmpp];
          
        let new_down_samp_level = 1.0 * crop[2] / (cW / (this.pixelRatio || 1));  // CSS px, not device: see resize()
        if(down_samp_level<new_down_samp_level)
          down_samp_level=new_down_samp_level;
      }
    }


    this.EmitEvent(
      {
        type: "down_samp_level_update",
        data: {
          down_samp_level,
          sensor_px_per_canvas_px,
          crop
        }
      }
    );
  }


  draw_INSP() {

    if(this.img_info===undefined)
    {
      return;
    }
    let mmpp = this.rUtil.get_mmpp();
    // console.log(">>edit_DB_info>>",this.edit_DB_info );
    if (this.ERROR_LOCK || this.edit_DB_info == null ) {
      return;
    }
    //let inspectionReport = this.edit_DB_info.inspReport;
    //let inspectionReportList = this.edit_DB_info.inspReport.reports;


    let unitConvert;

    unitConvert = {
      unit: "mm",//"μm",
      mult: 1
    };

    let ctx = this.canvas.getContext('2d');
    let ctx2nd = this.secCanvas.getContext('2d');
    
    ctx.font = this.rUtil.getFontStyle(1);
    ctx.lineWidth = this.rUtil.getIndicationLineSize();
    ctx.resetTransform();
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);




    // The list frozen when this image was paired (EditDBInfoSync). Falls back to
    // live state only before the first image, where there is nothing to be out
    // of step with yet.
    let inspectionReportList = (this.frameReportList !== undefined)
      ? this.frameReportList
      : this.edit_DB_info.reportStatisticState.trackingWindow.filter((x) => x.isCurObj);





    let matrix = this.worldTransform();
    ctx.setTransform(matrix.a, matrix.b, matrix.c,
      matrix.d, matrix.e, matrix.f);

    // console.log(">>>>>>>",this.doRotateView,inspectionReportList.length,this.img_info);
    // Cleared every frame, then set inside the block below when the view IS
    // rotated. A stale value here would counter-rotate labels on a frame that
    // was never rotated -- the same bug the other way round.
    this.rUtil.viewRotation = 0;
    this.rUtil.viewFlip = false;
    if(this.doRotateView==true && inspectionReportList.length>=1 && this.img_info!==undefined)
    {
      // let line_N=inspectionReportList[0].detectedLines[1];
      // let spoint_N=inspectionReportList[0].searchPoints[0];
      
      let centerPt={x:inspectionReportList[0].cx,y:inspectionReportList[0].cy}
      // let centerPt={x:(line_N.pt1.x+line_N.pt2.x)/2,y:(line_N.pt1.y+line_N.pt2.y)/2}
      // centerPt={x:(spoint_N.x),y:(spoint_N.y)}
      // ctx.translate(centerPt.x,centerPt.y);//Move to the center of the secCanvas
      

      let rot=inspectionReportList[0].rotate;
      // let rot=-Math.atan2(line_N.vy,line_N.vx);

      ctx.translate(this.img_info.full_width/2*mmpp, this.img_info.full_height/2*mmpp);//Move to the center of the secCanvas

      if (inspectionReportList[0].isFlipped)
      {
        
        ctx.rotate(-rot);
        ctx.scale(1, -1);
        
      }
      else
      {

        ctx.rotate(rot);
      }
      
      // ctx.translate(inspectionReportList[0].cx/mmpp,inspectionReportList[0].cy/mmpp);//Move to the center of the secCanvas
      // console.log(inspectionReportList[0]);
      
      // Tell the text layer what was applied, so labels can undo exactly it
      // and stay upright. See renderUTIL.draw_Text.
      this.rUtil.viewRotation = rot;
      this.rUtil.viewFlip = !!inspectionReportList[0].isFlipped;
      ctx.translate(-centerPt.x,-centerPt.y);//Move to the center of the secCanvas
      
    }
    
    
    // Filled in inside the image's own transform below; used by the timing
    // caption after the restore.
    let imgTopLeft_dev = null;
    {
      let scale = 1;
      if (this.img_info !== undefined && this.img_info.scale !== undefined)
        scale = this.img_info.scale;
      ctx.imageSmoothingEnabled = scale!=1;
      ctx.webkitImageSmoothingEnabled = scale!=1;
      let mmpp_mult = scale * mmpp;

      //ctx.translate(-this.secCanvas.width*mmpp_mult/2,-this.secCanvas.height*mmpp_mult/2);//Move to the center of the secCanvas
      ctx.save();

      let curScale=this.camera.GetCameraScale();
      if(true){

        ctx.scale(mmpp_mult, mmpp_mult);
        if (this.img_info !== undefined && this.img_info.offsetX !== undefined && this.img_info.offsetY !== undefined) {
          ctx.translate(this.img_info.offsetX / scale, this.img_info.offsetY / scale);
        }
        this.rUtil.alignImagePixelGrid(ctx);
        ctx.drawImage(this.secCanvas, 0, 0);

        // Screen position of image pixel (0,0), for the timing caption below.
        // Taken here, inside the image's transform, for the same reason the def
        // editor takes it here -- this is the only place the picture's own
        // frame exists.
        imgTopLeft_dev = (() => { const M = ctx.getTransform(); return { x: M.e, y: M.f }; })();

        ctx.strokeStyle = "rgba(120, 120, 120,30)";

        ctx.lineWidth = 50/curScale;
        this.rUtil.drawImageBoundaryGrid(ctx,this.img_info,100000/curScale);
  
      }
      else
      {
        try{
          ctx.imageSmoothingEnabled=false;
          ctx.scale(mmpp, mmpp);
          this.rUtil.alignImagePixelGrid(ctx);
          ctx.drawImage(this.stream_img, 0, 0);
        } catch (error) {
          log.error("[stream-drawImage]", { stream_img: this.stream_img, error });
        }
        
        
      }
      ctx.restore();

      // THE STATION, BETWEEN THE IMAGE AND THE RESULTS.
      //
      // It is a frame around where the work is -- the same rectangle every
      // frame, saying which part of the image is being judged. The measurements
      // are the answer the operator came for and they land inside it, so drawn
      // afterwards it covered readings with a line that says nothing about
      // them. Drawn before, it is background, which is what it is.
      //
      // Not in draw() ahead of this function: draw_INSP clears the canvas and
      // repaints the image, so anything drawn before it is simply erased. That
      // is what putting it first in draw() did.
      this.draw_station_overlay();
      this._stationDrawnThisFrame = true;

      // Same caption as the def editor, same keys. On this path the core sends
      // no def_build_ms -- CI/FI build the engine once at session open -- so it
      // shows the per-frame inspection cost alone, which is the number that
      // decides whether the line keeps up.
      drawInspTimingCaption(this, ctx, imgTopLeft_dev);

      if(false && this.db_obj.cameraParam && this.db_obj.cameraParam.mask_radius!==undefined)
      {
        ctx.save();
        
        ctx.lineWidth = 400/curScale;
        ctx.strokeStyle = "rgba(150, 00, 00,30)";
        ctx.scale(mmpp, mmpp);
        // console.log(this.db_obj.cameraParam.mask_radius);

        ctx.beginPath();
        
        ctx.arc(
          this.img_info.full_width/2,
          this.img_info.full_height/2, 
          this.db_obj.cameraParam.mask_radius/mmpp, 
          0, 2 * Math.PI);


        ctx.stroke();
        ctx.restore();
        
      }


    }
    inspectionReportList.forEach((report, idx) => {
      //let ret_res = this.inspectionResult(report);
      //if(ret_res == INSPECTION_STATUS.SUCCESS)


      // let finalStatus=this.colorSet.color_SUCCESS
      {
        let listClone = dclone(this.edit_DB_info._obj.shapeList);

        this.db_obj.ShapeListAdjustsWithInspectionResult(listClone, report);

        listClone=listClone.filter(ff=>rankShown(ff, this.measureDisplayRank));


        listClone.forEach((eObj) => {
          // log.info(eObj,report);
          switch (eObj.inspection_status) {
            case INSPECTION_STATUS.NA:
              eObj.color = this.colorSet.color_NA;
              break;
            case INSPECTION_STATUS.UNSET:
              eObj.color = this.colorSet.color_UNSET;
              break;
            case INSPECTION_STATUS.SUCCESS:
              {
                eObj.color = this.colorSet.color_SUCCESS;

                if (eObj.type === SHAPE_TYPE.measure) {
                  let targetID = eObj.id;
                  let inspMeasureTar = report.judgeReports.find((measure) => measure.id === targetID);
                  if (inspMeasureTar === undefined) break;
                  // try{
                  eObj.detailStatus=inspMeasureTar.detailStatus;
                  let dStatus=inspMeasureTar.detailStatus;
                  // console.log(dStatus);
                  let tarColor= MEASURE_RESULT_VISUAL_INFO[dStatus].COLOR;
                  eObj.color = tarColor;

                  // }
                  // catch(e)
                  // {
                  //   console.log(e);
                  //   ctx.fillStyle=MEASURE_RESULT_VISUAL_INFO[MEASURERSULTRESION.NA].COLOR;
                  // }

                }

              }
              break;
            case INSPECTION_STATUS.FAILURE:
              eObj.color = this.colorSet.color_FAILURE;
              break;

          }

          if(eObj.quality_essential==false)
          {
            eObj.color=Color(eObj.color).mix(Color("rgba(128,128,128,1)"),0.8).fade(0.5).string()
          }

        });

        
        ctx.save();
        ctx.translate(report.cx, report.cy);
        {
          let overallStat = listClone
          .reduce((res, listEle) => {
            if( listEle.type!==SHAPE_TYPE.measure || listEle.quality_essential==false)return res;
            return MEASURERSULTRESION_reducer(res, listEle.detailStatus);
          }, MEASURERSULTRESION.UOK);

        
          // try{
           
          // console.log(overallStat);
          if(overallStat===undefined)
            ctx.fillStyle =MEASURE_RESULT_VISUAL_INFO[MEASURERSULTRESION.NA].COLOR;
          else
          {
            ctx.fillStyle =MEASURE_RESULT_VISUAL_INFO[overallStat].COLOR;
          }

          // }
          // catch(e)
          // {
          //   console.log(e);
          //   ctx.fillStyle=MEASURE_RESULT_VISUAL_INFO[MEASURERSULTRESION.NA].COLOR;
          // }
          // console.log(overallStat,ctx.fillStyle );

          ctx.strokeStyle = "black";
          this.rUtil.draw_Text(ctx, `${idx} ${report.isFlipped?"反":"正"}`, this.rUtil.getFontHeightPx(), 0,0);


          ctx.strokeStyle = "red";
          this.rUtil.draw_aimcross(ctx, {x:0,y:0},this.rUtil.getPointSize()*3,0.1);

          let ringR=this.rUtil.getFontHeightPx()*1;
          let ringThickness=this.rUtil.getFontHeightPx()/4;
          ctx.lineWidth = ringThickness;
          ctx.beginPath();

          let startAngle=0, endAngle=2 * Math.PI;
          if(report.headSkipTime>0)
          {
            ctx.strokeStyle = "rgb(255, 0, 0)";
            startAngle=-2 * Math.PI*report.headSkipTime/report.minReportRepeat;
            endAngle=0;
          }
          else
          {
            if(report.repeatTime<report.minReportRepeat)
            {
              ctx.strokeStyle = "rgb(255, 255, 0)";
              endAngle = 2 * Math.PI*report.repeatTime/report.minReportRepeat;
            }
            else if(report.repeatTime<report.minReportRepeat+1)
            {
              ctx.strokeStyle = "rgba(0, 255, 0,0.5)";
            }
            else
            {
              endAngle=0;
            }
          }
          ctx.arc(0, 0,  ringR, startAngle,endAngle);
          ctx.stroke();
        }
        ctx.restore();
        //console.log(listClone);
        // WHICH HANDEDNESS THIS GROUP WAS FOUND IN.
        //
        // The core measures a signed angle in the OBJECT's frame, where the
        // part is not mirrored. A group detected as 反 therefore reports the
        // opposite sign to the turn you can see between the same two lines on
        // screen -- both correct, in different frames. Overlays that draw a
        // DIRECTION (the angle arc and its arrowhead) need to know which frame
        // they are in, and until now nothing downstream of here was told.
        this.rUtil.objIsFlipped = !!report.isFlipped;
        this.rUtil.drawInspectionShapeList(ctx, listClone, null, [], listClone, unitConvert, false);
        this.rUtil.objIsFlipped = false;
      }
    });

    
    if(this.ROISettingInfo!==undefined && 
      this.ROISettingInfo.current!==undefined && 
      this.ROISettingInfo.start!==undefined)
    {
      let x=this.ROISettingInfo.start.mm.x;
      let y=this.ROISettingInfo.start.mm.y;
      let w=this.ROISettingInfo.current.mm.x-x;
      let h=this.ROISettingInfo.current.mm.y-y;

      if(w<0){
        x+=w;
        w=-w;
      }
      
      if(h<0){
        y+=h;
        h=-h;
      }
      ctx.beginPath();
      let LineSize = this.rUtil.getIndicationLineSize();
      ctx.setLineDash([LineSize*10,LineSize*3,LineSize*3,LineSize*3]);
      ctx.strokeStyle = "rgba(151, 51, 51,30)";
      ctx.lineWidth = LineSize*2;
      ctx.rect(x, y, w, h);
      ctx.stroke();
      ctx.closePath();
      // Put it back. This is where the station overlay's stray dashes came
      // from: a pattern set for one rectangle and left set for everything
      // drawn after it.
      ctx.setLineDash([]);
    }
  }

  ctrlLogic() {

    // AN EMPTY inherentShapeList IS NOT A CORRUPT DEF.
    //
    // This used to raise ERROR on it, and ERROR takes the state machine out of
    // the inspection screen. inherentShapeList is built from the def's INHERENT
    // features, and for sig360 defs that is the signature -- its silhouette,
    // centre and orientation shapes -- so "empty" really did mean "nothing
    // loaded". A shape_based def has no signature: its only inherent entry is
    // @__SBM_INFO__, which is data, not a drawable shape, so the list is
    // legitimately empty and the def is perfectly good.
    //
    // The symptom was precise and baffling: in InspectionUI you could zoom
    // (draw() only) as much as you liked, but the first DRAG dropped you back
    // to the main menu -- because a drag is the one interaction that runs this
    // function. Nothing was wrong with the recipe.
    //
    // So: only a MISSING def is an error now. An empty list just means there
    // are no shapes to hit-test, and returning early leaves panning alone --
    // the camera drag is started in onmousemove, before this is called.
    if (!this.edit_DB_info || !this.edit_DB_info._obj) {
      this.ERROR_LOCK = true;
      this.EmitEvent({ type: "ERROR", data: ("Define Config is not valid or the corrupted...") });
      return;
    }
    const _inherent = this.edit_DB_info.inherentShapeList;
    if (!_inherent || _inherent.length === 0) return;
    //let mmpp = this.rUtil.get_mmpp();
    let wMat = this.worldTransform();
    //log.debug("this.camera.matrix::",wMat);
    let worldTransform = new DOMMatrix().setMatrixValue(wMat);
    let worldTransform_inv = worldTransform.invertSelf();
    //this.Mouse2SecCanvas = invMat;
    let mPos = this.mouseStatus;
    let mouseOnCanvas2 = this.VecX2DMat(mPos, worldTransform_inv);

    let pmPos = { x: this.mouseStatus.px, y: this.mouseStatus.py };
    let pmouseOnCanvas2 = this.VecX2DMat(pmPos, worldTransform_inv);

    let ifOnMouseLeftClickEdge = (this.mouseStatus.status != this.mouseStatus.pstatus);

  }
}


class DEFCONF_CanvasComponent extends EverCheckCanvasComponent_proto {

  constructor(canvasDOM) {
    super(canvasDOM);
    this.edit_DB_info = null;
    this.db_obj = null;
    this.mouse_close_dist = 20;



    this.state = undefined;//UI_SM_STATES.DEFCONF_MODE_NEUTRAL;


    this.EditShape = null;
    this.CandEditPointInfo = null;
    this.EditPoint = null;
    // Which control point is selected, and whether a drag may move it.
    this.EditPointSel = null;
    this.EditPointArmed = false;
    this.EditGrab = null;
    this.mouseTriggeredUpdate=false;
    this.EmitEvent = (event) => { log.debug(event); };
  }

  SetState(state) {
    log.debug(state);
    let stateObj = xstate_GetCurrentMainState(state);
    let stateStr = JSON.stringify(stateObj);
    if (JSON.stringify(this.state) === stateStr) return;

    this.state = JSON.parse(stateStr);

    if (
      this.state.state == UI_SM_STATES.DEFCONF_MODE &&
      this.state.substate == UI_SM_STATES.DEFCONF_MODE_NEUTRAL) {
      this.EmitEvent(DefConfAct.Edit_Tar_Update(null));
      this.EditShape = null;
      this.EditPoint = null;
    }

  }

  EditDBInfoSync(edit_DB_info) {
    this._hitsDirty = true;
    this.edit_DB_info = edit_DB_info;
    this.db_obj = edit_DB_info._obj;
    this.rUtil.setEditor_db_obj(this.db_obj);
    // Same rule as the preview: the editor stays on the frame being edited.
    // The TAKE dialog's viewfinder is a separate canvas that reads the slot
    // directly, so it still sees every streamed frame -- which is what stops
    // the canvas BEHIND the dialog animating along with it.
    if (!(edit_DB_info.img && edit_DB_info.img.fromStream))
      this.SetImg(edit_DB_info.img);

    this.SetEditShape(edit_DB_info.edit_tar_info);

    // Pure-SBM defs have no signature, so derive mmpp from the camera calibration
    // when there's no sig360 extraction (getEditorMmpp falls back to cam_param).
    let mmpp = this.db_obj.getEditorMmpp();
    this.rUtil.renderParam.mmpp = mmpp;
  }

  SetShape(shape_obj, id) {
    // console.log();
    this.tmp_EditShape_id = id;
    this.EmitEvent(DefConfAct.Shape_Set({ shape: shape_obj, id: id }));
    this.mouseTriggeredUpdate=(this.mouseStatus.status != this.mouseStatus.pstatus);
  }

  SetEditShape(EditShape) {
    this.EditShape = EditShape;

    // RE-DERIVE THE SELECTED POINT FROM THE SHAPE WE NOW HOLD.
    //
    // EditPoint is a REFERENCE INTO EditShape -- moving the point IS moving the
    // shape, which only works while the two are the same object. This method
    // replaces EditShape with whatever came back through redux and never
    // touched EditPoint, so from the first round trip onwards the editor was
    // dragging a point inside an object nothing else could see: the marker
    // followed the finger, the shape and its other handles stayed where they
    // were, and the edit went nowhere.
    //
    // It survived for as long as redux happened to hand back the same object it
    // was given. That is not a property anything guarantees, and it stopped
    // being true as soon as the shape passed through a reducer that copies.
    //
    // EditPointSel is the durable name for the selection -- a shape id and a
    // key -- so it can be resolved against the new object every time.
    if (this.EditPointSel && this.EditShape
        && this.EditShape.id === this.EditPointSel.id) {
      const p = this.EditShape[this.EditPointSel.key];
      if (p && typeof p === 'object') this.EditPoint = p;
    } else if (this.EditPointSel) {
      // A different shape is being edited now; the old selection is not in it.
      this.EditPointSel = null;
      this.EditPoint = null;
      this.EditPointArmed = false;
      this.EditGrab = null;
    }

    log.debug(this.tmp_EditShape_id);
    if (this.EditShape != null && this.EditShape.id != undefined && this.tmp_EditShape_id != this.EditShape.id) {
      if (this.tmp_EditShape_id != undefined) {
        this.fitCameraToShape(this.EditShape);
      }
      this.tmp_EditShape_id = this.EditShape.id;
    }
  }

  AvailableShapeFilter(shapeList) {
    let type;
    let subtype;

    switch (this.state.substate) {
      case UI_SM_STATES.DEFCONF_MODE_LINE_CREATE:
        type = SHAPE_TYPE.line;
        break;
      case UI_SM_STATES.DEFCONF_MODE_ARC_CREATE:
        type = SHAPE_TYPE.arc;
        break;
      case UI_SM_STATES.DEFCONF_MODE_LOC_INCLUDE_CREATE:
        type = SHAPE_TYPE.loc_include;
        break;
      case UI_SM_STATES.DEFCONF_MODE_LOC_EXCLUDE_CREATE:
        type = SHAPE_TYPE.loc_exclude;
        break;
      case UI_SM_STATES.DEFCONF_MODE_LOC_REG_CREATE:
        type = SHAPE_TYPE.loc_reg;
        break;
      case UI_SM_STATES.DEFCONF_MODE_OBJ_DETECT_CREATE:
        type = SHAPE_TYPE.obj_detect;
        break;
      case UI_SM_STATES.DEFCONF_MODE_AUX_POINT_CREATE:
        type = SHAPE_TYPE.aux_point;
        break;
      case UI_SM_STATES.DEFCONF_MODE_AUX_LINE_CREATE:
        type = SHAPE_TYPE.aux_line;
        break;
      case UI_SM_STATES.DEFCONF_MODE_SEARCH_POINT_CREATE:
        type = SHAPE_TYPE.search_point;
        break;
      case UI_SM_STATES.DEFCONF_MODE_MEASURE_CREATE:
        type = SHAPE_TYPE.measure;
        if (this.EditShape !== undefined && this.EditShape !== null)
          subtype = this.EditShape.subtype;
        break;

      case UI_SM_STATES.DEFCONF_MODE_SHAPE_EDIT:

        let tar_ele_trace = this.edit_DB_info.edit_tar_ele_trace;
        let edit_tar_info = this.edit_DB_info.edit_tar_info;
        if (edit_tar_info !== undefined && tar_ele_trace !== null) {
          subtype = edit_tar_info.subtype;
          type = edit_tar_info.type;
        }
        break;
    }
    // Keystone phase C: per-shape canvasCtrl. Each shape module owns the rule
    // for what other shapes can be referenced when creating/editing it (measure
    // further dispatches by subtype). Unregistered types fall through to the
    // unfiltered list (matches legacy default).
    const mod = getShapeModule(type);
    if (mod && mod.availableRefShapes) return mod.availableRefShapes(shapeList, subtype);
    return shapeList;
  }

  fitCameraToShape(shape) {
    if (shape == null || shape === undefined) return;
    // Keystone phase C: per-shape canvasCtrl. Each shape module returns its
    // "fit camera" center point (or null/undefined to skip). Unregistered types
    // and shapes without fitCameraCenter (e.g. aux_line, measure) skip — same
    // as the legacy default branch's early return.
    const mod = getShapeModule(shape.type);
    if (!mod || !mod.fitCameraCenter) return;
    const center = mod.fitCameraCenter(shape, this.db_obj);
    if (!center) return;
    // A new/incomplete arc (undefined or collinear pt1/pt2/pt3) makes
    // threePointToArc return NaN, so fitCameraCenter yields {x:NaN,y:NaN} -- a
    // truthy object the !center guard misses. Feeding NaN to SetOffset corrupts
    // the camera DOMMatrix and crashes the next worldTransform. Skip non-finite.
    if (!Number.isFinite(center.x) || !Number.isFinite(center.y)) return;

    this.camera.SetOffset({
      x: -center.x,
      y: -center.y
    });
  }


  SetImg(img_info) {
    if(img_info==null)return;
    if(this.img_info==img_info)return;
    super.SetImg(img_info);

    // this.scaleImageToFitScreen();
    // this.camera.SetOffset({ x:0, y: 0});
  
  }


  // ONE DRAW PER SCREEN FRAME, however many are asked for.
  //
  // A finger drag asked twice per move -- once from the handler, once more when
  // React had taken the change through the store -- and each one repaints the
  // whole picture. On a Surface Go that is what the finger was waiting for.
  draw() {
    if (this._drawReq) return;
    this._drawReq = requestAnimationFrame(() => {
      this._drawReq = 0;
      this.draw_DEFCONF();
    });
  }

  // The edge response of the selected primitive, drawn beside it.
  //   { key: geomKey of the shape it was measured on, model, thr, live,
  //     onThr(value, done) | undefined when it may not be changed }
  // live: the settings on screen are not the ones the core last answered for.
  setEdgeOverlay(ov) {
    const was = this.edgeOverlay && this.edgeOverlay.live;
    this.edgeOverlay = ov;
    if (was && !(ov && ov.live)) this._hitsDirty = true;   // the core's own marks again
    if (!ov) this.thrDrag = null;
    this.draw();
  }

  edgeOverlayPlace() {
    const ov = this.edgeOverlay, sh = this.EditShape, info = this.edit_DB_info;
    if (!ov || !sh || !info || !info._obj || geomKey(sh) !== ov.key) return null;
    const rep = info.inspReport && info.inspReport.reports && info.inspReport.reports[0];
    const geom = overlayGeometry(sh, { db_obj: this.db_obj, shapeList: info._obj.shapeList, flipped: !!(rep && rep.isFlipped) });
    if (!geom) return null;
    const M = this.worldTransform(), dpr = this.pixelRatio || 1;
    return { geom, M, dpr, frame: overlayFrame(geom, M, this.canvas, dpr) };
  }

  // The grip is asked first, and a press on it never reaches the shapes.
  onmousedown(evt) {
    const ov = this.edgeOverlay, at = ov && ov.onThr && this.edgeOverlayPlace();
    if (at) {
      const pos = this.getMousePos(this.canvas, evt), g = gripAt(at.frame, ov.thr, ov.model, at.dpr);
      if (gripHit(g, pos, at.dpr)) {
        const p0 = at.frame.at(g.u, 0);
        this.thrDrag = { du: ((pos.x - p0.x) * at.frame.o.x + (pos.y - p0.y) * at.frame.o.y) / at.frame.w, thr: ov.thr };
        return;
      }
    }
    super.onmousedown(evt);
  }

  onmousemove(evt) {
    if (!this.thrDrag) { super.onmousemove(evt); return; }
    const ov = this.edgeOverlay, at = ov && this.edgeOverlayPlace();
    if (!at) return;
    const v = thrFrom(at.frame, this.getMousePos(this.canvas, evt), ov.model, this.thrDrag.du);
    if (v === this.thrDrag.thr) return;
    this.thrDrag.thr = v;
    ov.onThr(v, false);
  }

  onmouseup(evt) {
    const d = this.thrDrag;
    if (!d) { super.onmouseup(evt); return; }
    this.thrDrag = null;
    if (this.edgeOverlay && this.edgeOverlay.onThr) this.edgeOverlay.onThr(d.thr, true);
  }

  onmouseout(evt) {
    if (this.thrDrag) this.onmouseup(evt); else super.onmouseout(evt);
  }

  cancelDraw() {
    if (this._drawReq) cancelAnimationFrame(this._drawReq);
    this._drawReq = 0;
  }

  resourceClean() {
    this.cancelDraw();
    clearTimeout(this._tarTimer);
    super.resourceClean();
  }

  // Resizing clears the canvas, so this one is repainted at once: waiting for
  // the next frame would show it blank.
  resize(width, height) {
    super.resize(width, height);
    if (this._drawReq) { this.cancelDraw(); this.draw_DEFCONF(); }
  }

  // Tell the store about the shape being dragged, ten times a second at most.
  //
  // The canvas draws EditShape itself and does not wait for the store; only the
  // property panel does, and every update renders the whole setup screen. The
  // release commits the shape through SetShape, so nothing here can be lost.
  emitEditTarDuringDrag() {
    if (this._tarTimer) return;
    this._tarTimer = setTimeout(() => {
      this._tarTimer = 0;
      if (this.EditShape != null && this.mouseStatus.status == 1)
        this.EmitEvent(DefConfAct.Edit_Tar_Update(this.EditShape));
    }, 100);
  }
  ctrlLogic() {
    this.ctrlLogic_DEFCONF();
  }

  setMatrix(ctx, matrix) {

    ctx.setTransform(matrix.a, matrix.b, matrix.c,
      matrix.d, matrix.e, matrix.f);
  }

  // The dead zone in device pixels. Stated in millimetres of screen because
  // the thing being avoided is a fingertip, and a fingertip is the same size on
  // every machine while a pixel is not. The CSS pixel is 1/96 inch by
  // definition; a device pixel is a CSS pixel over the device pixel ratio.
  // HOW CLOSE COUNTS AS ON A HANDLE, in device pixels.
  //
  // mouse_close_dist is 10, and it used to mean 10 CSS pixels because the
  // canvas was backed in CSS pixels. Backing it in device pixels turned the
  // same constant into 10 DEVICE pixels -- about 1.3 mm on a 2x touch panel,
  // which no fingertip can land inside. The number was never about pixels: it
  // is how near the operator has to get, and that is a physical distance.
  //
  // A finger gets more room than a cursor, for the obvious reason. Never
  // smaller than the old constant, so nothing on a 1x display gets harder.
  hitRadiusPx() {
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const mm = this.isTouchInput() ? EDIT_HIT_TOUCH_MM : EDIT_HIT_MOUSE_MM;
    return Math.max(this.mouse_close_dist, mm * (96 / 25.4) * dpr);
  }

  // IS A FINGER ON THE GLASS RIGHT NOW?
  //
  // Asked of the gesture state machine rather than of a flag copied onto a
  // synthesised mouse event: that flag has to survive being set in one handler
  // and read in another, and every link in that chain is a way for it to
  // arrive false. The touch list is the fact itself and cannot be stale.
  isTouchInput() {
    return !!((this.mouseStatus && this.mouseStatus.isTouch)
      || (this.multiTouchInfo && this.multiTouchInfo.touchStatus
          && this.multiTouchInfo.touchStatus.length > 0));
  }

  editArmThresholdPx() {
    const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
    const mm = this.isTouchInput() ? EDIT_DRAG_ARM_TOUCH_MM : EDIT_DRAG_ARM_MOUSE_MM;
    return mm * (96 / 25.4) * dpr;
  }

  // Every point on the selected shape, whatever type it is: pt1/pt2 on a line,
  // pt1/pt2/pt3 on an arc, and whatever a future one calls them. Found by shape
  // rather than listed per type, so a new primitive gets handles for free.
  // Every point-like property of a shape: pt1/pt2 on a line, pt1/pt2/pt3 on an
  // arc, and whatever a future one calls them. Found BY SHAPE rather than
  // listed per type, so a new primitive gets handles for free.
  shapeCtrlPoints(sh) {
    if (!sh) return [];
    const out = [];
    for (const k of Object.keys(sh)) {
      const v = sh[k];
      if (v && typeof v === 'object' && Number.isFinite(v.x) && Number.isFinite(v.y)) {
        out.push({ key: k, pt: v });
      }
    }
    return out;
  }

  editShapeCtrlPoints() {
    const sh = this.EditShape;
    if (!sh) return [];
    const out = [];
    for (const k of Object.keys(sh)) {
      const v = sh[k];
      if (v && typeof v === 'object' && Number.isFinite(v.x) && Number.isFinite(v.y)) {
        out.push({ key: k, pt: v });
      }
    }
    return out;
  }

  draw_DEFCONF() {
    // The shape modules gate their own control points on K.isEditing(shape),
    // which compares against `renderer.EditShape` -- a property nothing ever
    // set, so it answered false for every shape and those handles were never
    // drawn at all. Set here, at the top of the draw, which is the one place
    // that runs for every path that can change the selection.
    this.rUtil.EditShape = this.EditShape;

    let mmpp = this.rUtil.get_mmpp();
    let ctx = this.canvas.getContext('2d');
    let ctx2nd = this.secCanvas.getContext('2d');
    ctx.lineWidth = this.rUtil.getIndicationLineSize();
    this.setMatrix(ctx, this.identityMat);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    let matrix = this.worldTransform();
    this.setMatrix(ctx, matrix);

    // Build {shape_id → cal_hits} from the latest inspection report. Core
    // emits cal_hits in OBJECT-FRAME mm (the def's own coord system) so
    // they overlay the def shape directly — no inverse transform needed.
    //
    // Staleness gate: the reducer snapshots per-shape matching-relevant
    // fields (pt1/pt2/pt3/margin/locating/caliper/edge) into
    // inspReport.shape_fingerprints at inspect-time. If the user edits the
    // def afterward, the current fingerprint won't match — skip those hits
    // rather than showing data that doesn't reflect the current params.
    //
    // Fingerprinting every shape is the dearest part of a draw, and nothing it
    // reads changes between two store updates: done once per update.
    const rpt = this.edit_DB_info && this.edit_DB_info.inspReport;
    const single = rpt && rpt.reports && rpt.reports[0];
    const hitsDirty = this._hitsDirty !== false;
    this._hitsDirty = false;
    if (hitsDirty) this.rUtil.cal_hits_by_id = {};
    if (hitsDirty && single) {
      const fps = rpt.shape_fingerprints || {};
      // shapeDefFingerprint, the SAME function the reducer stamped with. This
      // was a second copy of the same seven-key literal, and two copies of a
      // comparison are worse than two copies of a calculation: if they drift,
      // nothing matches, and the overlay silently hides every hit instead of
      // showing a wrong one.
      const shapeList = this.edit_DB_info._obj && this.edit_DB_info._obj.shapeList || [];
      const byId = new Map(shapeList.map((s) => [s.id, s]));
      const collect = (arr) => {
        if (!arr) return;
        for (const r of arr) {
          // extra.cal_hits: optional debug payloads moved under one key so
          // the archive can exclude all of them structurally. The old
          // top-level field is still read, because a core older than that
          // change still sends it there.
          const _hits = (r && ((r.extra && r.extra.cal_hits) || r.cal_hits));
          if (!(_hits && r.id !== undefined)) continue;
          const cur = byId.get(r.id);
          if (cur && fps[r.id] !== undefined && shapeDefFingerprint(cur) !== fps[r.id]) continue; // stale
          // Pass per-hit status through unchanged so each caliper renders
          // its own outcome: 0=missed → gray box + no X, 1=outlier → red X,
          // 2=inlier → green X. Whole-fit success/fail does NOT override
          // per-hit state — a failed fit with no found edges should look
          // distinctly different from a failed fit with many outliers.
          this.rUtil.cal_hits_by_id[r.id] = _hits;
        }
      };
      collect(single.detectedLines);
      collect(single.detectedCircles);
      collect(single.searchPoints);
      // obj_detect region stats by id (for the live overlay in obj_detect.draw).
      this.rUtil.objDetect_by_id = {};
      if (Array.isArray(single.objDetects))
        for (const o of single.objDetects)
          if (o && o.id !== undefined) this.rUtil.objDetect_by_id[o.id] = o;
    }

    // Filled in below, inside the image's own transform: the screen position of
    // image pixel (0,0). Declared out here because the caption that uses it is
    // drawn after the block, in screen space.
    let imgTopLeft_dev = null;
    {
      let center = this.db_obj.getsig360infoCenter();
      ctx.save();
      // Option 2: rectify the displayed image into the def's OBJECT frame using
      // the last INST_CHECK result (detected center + matched rotation), so the
      // part lines up with the object-frame overlays (shapes / cal_hits). Because
      // the image and the hits then share the SAME transform, the matched angle's
      // residual error cancels and the marks sit pixel-precise on the edges.
      // Falls back to the plain centered (unrotated) view when there's no result.
      // NOTE: verify the rotate SIGN and flip AXIS on target -- if the image
      // rotates the wrong way, flip the sign of `single.rotate`; if a flipped
      // match mirrors wrong, change `ctx.scale(1, flip)` to `ctx.scale(flip, 1)`.
      const isLocReg = this.state &&
        this.state.substate === UI_SM_STATES.DEFCONF_MODE_LOC_REG_CREATE;
      const reg = this.edit_DB_info && this.edit_DB_info.def_image_reg;
      if (isLocReg) {
        // Setting the registration: show the RAW image frame (no rectify) so the
        // drawn localization line is in image-mm — its start = origin and its
        // direction = the 0deg axis directly become def_image_reg.
      } else if (single && typeof single.rotate === 'number') {
        let flip = single.isFlipped ? -1 : 1;
        ctx.scale(1, flip);                       // mirror (flipped match) first
        ctx.rotate(single.rotate);               // undo the part's rotation
        ctx.translate(-single.cx, -single.cy);    // detected center -> object origin

      } else if (reg && typeof reg.cx === 'number' && typeof reg.angle === 'number') {
        // Pure-SBM def (no sig360 center) or no live inspection yet: rectify the
        // reference image into the object frame using the saved registration.
        let flip = reg.isFlipped ? -1 : 1;
        ctx.scale(1, flip);
        ctx.rotate(reg.angle);
        ctx.translate(-reg.cx, -reg.cy);
      } else {
        ctx.translate(-center.x, -center.y);
      }

      let scale = 1;
      if (this.img_info !== undefined && this.img_info.scale !== undefined)
        scale = this.img_info.scale;

      ctx.imageSmoothingEnabled = scale!=1;
      ctx.webkitImageSmoothingEnabled = scale!=1;
      let mmpp_mult = scale * mmpp;
      
      ctx.scale(mmpp_mult, mmpp_mult);
      if (this.img_info !== undefined && this.img_info.offsetX !== undefined
          && this.img_info.offsetY !== undefined) {
        ctx.translate(this.img_info.offsetX / scale, this.img_info.offsetY / scale);
      }
      this.rUtil.alignImagePixelGrid(ctx);
      ctx.drawImage(this.secCanvas, 0, 0);

      // Where the image's top-left corner ends up on screen.
      //
      // Grabbed HERE, inside the block, because this is the only place the
      // image's own transform exists: by the time we are past the restore()
      // below, the world origin is the OBJECT origin (the rectify above
      // rotates and translates into the def's frame), not the picture's
      // corner. Transforming image pixel (0,0) is just the matrix's (e,f).
      imgTopLeft_dev = (() => { const M = ctx.getTransform(); return { x: M.e, y: M.f }; })();

      ctx.strokeStyle = "rgba(120, 120, 120,30)";
      let curScale=this.camera.GetCameraScale();
      ctx.lineWidth = 200/curScale/scale;
      this.rUtil.drawImageBoundaryGrid(ctx,this.img_info,100000/curScale);
      ctx.restore();
    }

    // The timing caption (shared with draw_INSP). See drawInspTimingCaption.
    drawInspTimingCaption(this, ctx, imgTopLeft_dev);

    let unitConvert = {
      unit: "mm",//"μm",
      mult: 1
    }

    {


      this.Mouse2SecCanvas = matrix.invertSelf();
      let invMat = this.Mouse2SecCanvas;
      //this.Mouse2SecCanvas = invMat;
      let mPos = this.mouseStatus;
      let mouseOnCanvas2 = this.VecX2DMat(mPos, invMat);

    }
    ctx.closePath();
    ctx.save();

    const ovAt = this.edgeOverlayPlace();
    if (ovAt && this.edgeOverlay.live) delete this.rUtil.cal_hits_by_id[this.EditShape.id];

    let displayShape = this.AvailableShapeFilter(
      this.StripLocRegions(this.edit_DB_info._obj.shapeList));

    let drawFocusItem = false;
    let skipDrawIdxs = [];
    if (this.EditShape != null) {

      drawFocusItem = true;
      skipDrawIdxs.push(this.EditShape.id);

      ctx.strokeStyle = this.colorSet.editShape;
      this.rUtil.drawShapeList(ctx, [this.EditShape], this.colorSet.editShape, [], this.edit_DB_info._obj.shapeList, unitConvert, true,true);
    }

    if (this.CandEditPointInfo != null) {
      drawFocusItem = true;
      var candPtInfo = this.CandEditPointInfo;
      var found = skipDrawIdxs.find(function (skip_id) {
        return candPtInfo.shape.id == skip_id;
      }.bind(this));

      if (found === undefined) {
        skipDrawIdxs.push(candPtInfo.shape.id);
        let dcolor = "rgba(255,0,255,0.5)"
        ctx.strokeStyle = dcolor;
        this.rUtil.drawShapeList(ctx, [candPtInfo.shape], dcolor, [], this.edit_DB_info._obj.shapeList, unitConvert, true,true);
      }
    }

    if (displayShape != this.edit_DB_info._obj.shapeList)//draw all
    {
      this.rUtil.drawShapeList(ctx, displayShape, null, skipDrawIdxs, this.edit_DB_info._obj.shapeList, unitConvert,false,false);
    }
    else if (!drawFocusItem) {
      this.rUtil.drawShapeList(ctx, this.StripLocRegions(this.edit_DB_info._obj.shapeList), null, skipDrawIdxs, this.edit_DB_info._obj.shapeList, unitConvert,false,false);
    }

    this.rUtil.drawInherentShapeList(ctx, this.edit_DB_info.inherentShapeList,
                                     this.edit_DB_info._obj.shapeList);


    // ALL OF THE SELECTED SHAPE'S HANDLES, not only the one last touched.
    //
    // Drawn here rather than left to the shape modules, which gate theirs on a
    // rendering flag (OVERLAY.ctrl.edit_only): where a selected shape can be
    // grabbed is the editor's business, and it should not have to turn on a
    // display option to say so.
    // IN EDIT MODE, EVERY SHAPE SHOWS WHERE IT CAN BE GRABBED.
    //
    // Not just the selected one: the question an operator has in this mode is
    // "what can I take hold of", and answering it only for the shape already
    // in hand means hunting for the others by feel. Half size and dim, so a
    // dozen shapes' worth of handles reads as texture rather than as twelve
    // things competing with the one that is selected.
    // ONLY WHILE NOTHING IS SELECTED.
    //
    // With no selection the question is "what is there to take hold of", and
    // every shape answering it is the answer. Once one IS selected the question
    // has changed to "where can I move THIS", and the other shapes' handles are
    // a field of dots for the eye to sort through -- the picture in the
    // screenshot that prompted this. They go away.
    if (this.EditShape == null
        && this.state && this.state.substate === UI_SM_STATES.DEFCONF_MODE_SHAPE_EDIT) {
      ctx.strokeStyle = "rgba(150,170,190,0.55)";
      // Same size as a selected shape's handles: these ARE the grab points,
      // and something that has to be aimed at should not be drawn smaller than
      // it can be hit.
      const sz = 1.0 * this.rUtil.getPointSize();
      for (const sh of displayShape) {
        if (!sh) continue;
        for (const c of this.shapeCtrlPoints(sh)) {
          // drawpoint(ctx, point, TYPE, size) -- the third argument is the
          // marker shape, not the size. Passing a number there silently
          // selected the default circle at the default size, which is why
          // every handle came out identical however the caller scaled it.
          this.rUtil.drawpoint(ctx, c.pt, null, sz);
        }
      }
    }

    // The selected shape's own handles, full size: it is the one being worked
    // on, so its grab points outrank everything else on the picture.
    if (this.EditShape != null) {
      ctx.strokeStyle = "rgba(150,170,190,0.85)";
      for (const c of this.editShapeCtrlPoints()) {
        this.rUtil.drawpoint(ctx, c.pt, null, 1.0 * this.rUtil.getPointSize());
      }
    }

    if (this.EditPoint != null) {
      // TWO STATES, TWO COLOURS. Selected and armed are different things now --
      // one can be dragged and the other cannot -- so which one this is has to
      // be visible before a finger moves. Green is armed, as it always was;
      // amber is selected, and safe to touch.
      ctx.strokeStyle = this.EditPointArmed ? "green" : "rgba(240,184,73,0.95)";
      // Only enough larger than its siblings to be found at a glance. It was
      // 2.2, which on a zoomed-in line covered the feature it is placed
      // against -- a handle you cannot see past is not a handle.
      this.rUtil.drawpoint(ctx, this.EditPoint, null,
        (this.EditPointArmed ? 1.5 : 1.25) * this.rUtil.getPointSize());
    }



    if (this.CandEditPointInfo != null) {
      //ctx.lineWidth=3*this.rUtil.getPrimitiveSize();
      ctx.strokeStyle = "rgba(0,255,0,0.3)";
      this.rUtil.drawpoint(ctx, this.CandEditPointInfo.pt, null, 2 * this.rUtil.getPointSize());
    }

    if (ovAt) {
      const ov = this.edgeOverlay, hits = this.rUtil.cal_hits_by_id;
      ctx.save();
      this.setMatrix(ctx, this.identityMat);
      drawEdgeOverlay(ctx, { ...ovAt, model: ov.model, thr: ov.thr, grip: !!ov.onThr, dots: ov.live || !(hits && hits[this.EditShape.id]) });
      ctx.restore();
    }



  }

  round_number_to_significant(number,after_significant=0,countMax=10)
  {
    let idx_N=1.0;
    let count=0;
    for(idx_N=1.0;;idx_N/=10)
    {
      if(idx_N<number)
      {
        break;
      }

      count++;
      if(count>countMax)return 0;
    }

    // console.log(number,count,number.toFixed(count),after_significant);
    //return parseFloat(number.toFixed(count+after_significant));
    return idx_N*10;
  }
  ctrlLogic_DEFCONF() {

    let mmpp = this.rUtil.get_mmpp();
    let wMat = this.worldTransform();
    //log.debug("this.camera.matrix::",wMat);
    let worldTransform = new DOMMatrix().setMatrixValue(wMat);
    let worldTransform_inv = worldTransform.invertSelf();
    //this.Mouse2SecCanvas = invMat;
    let mPos = this.mouseStatus;
    let mouseOnCanvas2 = this.VecX2DMat(mPos, worldTransform_inv);

    let pmPos = { x: this.mouseStatus.px, y: this.mouseStatus.py };
    let pmouseOnCanvas2 = this.VecX2DMat(pmPos, worldTransform_inv);

    let ifOnMouseLeftClickEdge = (this.mouseStatus.status != this.mouseStatus.pstatus);


    switch (this.state.substate) {
      case UI_SM_STATES.DEFCONF_MODE_LINE_CREATE:
        {
          let mmpp_round=this.round_number_to_significant(mmpp);

          if (this.mouseStatus.status == 1) {
            this.EditShape = {
              type: SHAPE_TYPE.line,
              pt1: mouseOnCanvas2,
              pt2: pmouseOnCanvas2,
              margin: mmpp_round*5,
              color: this.colorSet.unselected
            };
          }
          else {
            if (this.EditShape != null && ifOnMouseLeftClickEdge) {
              this.SetShape(this.EditShape);
              this.EmitEvent(DefConfAct.SUCCESS());
            }
          }
          break;
        }

      case UI_SM_STATES.DEFCONF_MODE_ARC_CREATE:
        {

          let mmpp_round=this.round_number_to_significant(mmpp);
          if (this.mouseStatus.status == 1) {
            let cnormal = LineCentralNormal({
              pt1: mouseOnCanvas2,
              pt2: pmouseOnCanvas2,
            });

            this.EditShape = {
              type: SHAPE_TYPE.arc,
              pt1: mouseOnCanvas2,
              pt2: {
                x: cnormal.x + cnormal.vx,
                y: cnormal.y + cnormal.vy
              },
              pt3: pmouseOnCanvas2,
              margin: mmpp_round*5,
              color: this.colorSet.unselected,
              direction: 1
            };
          }
          else {
            if (this.EditShape != null && ifOnMouseLeftClickEdge) {
              this.SetShape(this.EditShape);
              this.EmitEvent(DefConfAct.SUCCESS());
            }
          }
          break;
        }


      case UI_SM_STATES.DEFCONF_MODE_OBJ_DETECT_CREATE:
        {
          // Object-detect region: drag two opposite corners (object-frame mm), like the
          // line tool. pt1 = drag start, pt2 = current. Commit on release.
          if (this.mouseStatus.status == 1) {
            this.EditShape = {
              type: SHAPE_TYPE.obj_detect,
              pt1: pmouseOnCanvas2,
              pt2: mouseOnCanvas2,
              ignore_rotation: false,
              ignore_translation: false,
              color: this.colorSet.unselected,
            };
          } else if (this.EditShape != null && ifOnMouseLeftClickEdge) {
            this.SetShape(this.EditShape);
            this.EmitEvent(DefConfAct.SUCCESS());
          }
          break;
        }

      case UI_SM_STATES.DEFCONF_MODE_LOC_REG_CREATE:
        {
          // Set the shape-based localizer registration by dragging a line: press =
          // origin, release direction = the def's 0deg axis. The canvas shows the RAW
          // image frame in this mode (see draw_DEFCONF isLocReg), so pmouseOnCanvas2 /
          // mouseOnCanvas2 are image-mm -> def_image_reg directly. Does NOT add a shape.
          if (this.mouseStatus.status == 1) {
            this.EditShape = {
              type: SHAPE_TYPE.loc_reg,
              pt1: pmouseOnCanvas2,   // origin (drag start)
              pt2: mouseOnCanvas2,    // direction tip (current)
              color: this.colorSet.unselected,
            };
          } else if (this.EditShape != null && ifOnMouseLeftClickEdge) {
            const o = this.EditShape.pt1, t = this.EditShape.pt2;
            const angle = Math.atan2(t.y - o.y, t.x - o.x);
            this.EmitEvent(DefConfAct.EditInfo_Patch({
              def_image_reg: { cx: o.x, cy: o.y, angle, isFlipped: false },
            }));
            this.EditShape = null;
            this.EmitEvent(DefConfAct.SUCCESS());
          }
          break;
        }

      case UI_SM_STATES.DEFCONF_MODE_LOC_INCLUDE_CREATE:
      case UI_SM_STATES.DEFCONF_MODE_LOC_EXCLUDE_CREATE:
        {
          // Click-to-add-vertex polygon. The cursor (mouseOnCanvas2) is already in
          // object-frame mm — the exact frame the def's localization_include/_exclude
          // arrays use — so vertices are stored verbatim, no transform. Close the
          // polygon by clicking near the first vertex (>=3 verts) to commit.
          const ptype = (this.state.substate == UI_SM_STATES.DEFCONF_MODE_LOC_INCLUDE_CREATE)
            ? SHAPE_TYPE.loc_include : SHAPE_TYPE.loc_exclude;
          if (this.EditShape == null || this.EditShape.type !== ptype) {
            this.EditShape = { type: ptype, points: [], color: this.colorSet.unselected };
          }
          this.EditShape._cursor = { x: mouseOnCanvas2.x, y: mouseOnCanvas2.y };  // rubber-band preview
          if (this.mouseStatus.status == 1 && ifOnMouseLeftClickEdge) {
            const pts = this.EditShape.points;
            const closeDist = this.hitRadiusPx() / this.camera.GetCameraScale();
            if (pts.length >= 3 &&
                Math.hypot(mouseOnCanvas2.x - pts[0].x, mouseOnCanvas2.y - pts[0].y) < closeDist) {
              delete this.EditShape._cursor;
              this.SetShape(this.EditShape);
              this.EmitEvent(DefConfAct.SUCCESS());
            } else {
              pts.push({ x: mouseOnCanvas2.x, y: mouseOnCanvas2.y });
            }
          }
          break;
        }

      case UI_SM_STATES.DEFCONF_MODE_SEARCH_POINT_CREATE:
      case UI_SM_STATES.DEFCONF_MODE_AUX_POINT_CREATE:
      case UI_SM_STATES.DEFCONF_MODE_AUX_LINE_CREATE:
      case UI_SM_STATES.DEFCONF_MODE_MEASURE_CREATE:
        {
          let mmpp_round=this.round_number_to_significant(mmpp);
          {
            
            let displayShape = this.AvailableShapeFilter(
      this.StripLocRegions(this.edit_DB_info._obj.shapeList));
            let pt_info = this.db_obj.FindClosestCtrlPointInfo(mouseOnCanvas2, displayShape);
            let displayiShape = this.AvailableShapeFilter(this.edit_DB_info.inherentShapeList);
            let pt_info2 = this.db_obj.FindClosestInherentPointInfo(mouseOnCanvas2, displayiShape);
            if (pt_info.dist > pt_info2.dist) {
              pt_info = pt_info2;
            }
            if (pt_info.pt != null && pt_info.dist < this.hitRadiusPx() / this.camera.GetCameraScale()) {
              this.CandEditPointInfo = pt_info;
            }
            else {
              this.CandEditPointInfo = null;
            }
          }
          if (this.mouseStatus.status == 1) {
            if (ifOnMouseLeftClickEdge && this.CandEditPointInfo != null) {
              if (this.state.substate == UI_SM_STATES.DEFCONF_MODE_SEARCH_POINT_CREATE) {

                this.EditShape = {
                  type: SHAPE_TYPE.search_point,
                  pt1: { x: 0, y: 0 },
                  angleDeg: 90,
                  search_far:false,
                  margin: mmpp_round*3,
                  width: mmpp_round*10,
                  // Caliper, and stated HERE rather than as the schema default.
                  //
                  // The core reads a missing `locating` as contour, so flipping
                  // the schema default would make the editor show caliper for
                  // an old def that runs as contour -- and then write that
                  // change into the def the next time it was saved. A new
                  // point can be born caliper; an existing one must not change
                  // its mind because somebody opened it.
                  locating: 'caliper',
                  // min_strength 0 accepts any edge, which is the setting that
                  // makes caliper look unreliable on a first try: it will lock
                  // onto noise as readily as onto the part. 60 is what the line
                  // primitives on this machine run at.
                  //
                  // include_range is a perpendicular band in def-mm. It USED to
                  // be that 0 meant "unset" and the core substituted 2px -- a
                  // pixel quantity leaking into a mm field, so it moved with the
                  // lens. Since 2026-08-26 the core honours 0 as "no band", so
                  // the substitution is gone; 0.01mm stays as the seed because a
                  // hair-thin band is a better starting point than none.
                  edge: {
                    // 'falling', not 'any': that is what the core has actually
                    // run for every search_point ever created, because ANY fell
                    // through to the LIGHT_TO_DARK initialiser. ANY now really
                    // means bidirectional, so seeding it would quietly opt every
                    // new feature into a scan nobody asked for. It stays a
                    // choice; it is no longer the default.
                    method: 'first', polarity: 'falling', nth: 0,
                    min_strength: 60, include_range: 0.01, manual_offset: 0,
                  },
                  ref: [{
                    id: this.CandEditPointInfo.shape.id,
                    element: this.CandEditPointInfo.shape.type
                  }],
                  color: this.colorSet.unselected,
                };

                this.SetShape(this.EditShape);
                this.EmitEvent(DefConfAct.SUCCESS());

              }
              else {
                log.debug(ifOnMouseLeftClickEdge, this.CandEditPointInfo);
                this.EmitEvent(DefConfAct.Edit_Tar_Ele_Cand_Update(this.CandEditPointInfo));
              }
            }
          }
          break;
        }


      case UI_SM_STATES.DEFCONF_MODE_SHAPE_EDIT:
        {

          let tar_ele_trace = this.edit_DB_info.edit_tar_ele_trace;

          {
            if ((tar_ele_trace === null || tar_ele_trace === undefined)
              && this.EditShape != null && ifOnMouseLeftClickEdge) {
              if(this.mouseTriggeredUpdate==false)
                this.SetShape(this.EditShape, this.EditShape.id);
            }

            let displayShape = this.AvailableShapeFilter(
      this.StripLocRegions(this.edit_DB_info._obj.shapeList));

            let pt_info = this.db_obj.FindClosestCtrlPointInfo(mouseOnCanvas2, displayShape);

            let displayiShape = this.AvailableShapeFilter(this.edit_DB_info.inherentShapeList);
            let pt_info2 = this.db_obj.FindClosestInherentPointInfo(mouseOnCanvas2, displayiShape);
            if (pt_info.dist > pt_info2.dist) {
              pt_info = pt_info2;
            }

            if (pt_info.pt != null && pt_info.dist < this.hitRadiusPx() / this.camera.GetCameraScale()) {
              this.CandEditPointInfo = pt_info;
            }
            else {
              this.CandEditPointInfo = null;
            }
            // console.log(this.CandEditPointInfo);
          }
          this.mouseTriggeredUpdate=false;



          if (this.mouseStatus.status == 1) {
            if (ifOnMouseLeftClickEdge) {


              if (tar_ele_trace == null || tar_ele_trace === undefined) {
                //If there is no tar_ele_trace was set,ie. if user didn't select ref
                if (this.CandEditPointInfo != null) {
                  // A PRESS SELECTS. IT DOES NOT MOVE ANYTHING.
                  //
                  // The drag that followed a press used to ASSIGN the pointer's
                  // position to the point, so the handle teleported to wherever
                  // the finger landed. With a mouse the press is on the handle
                  // and the jump is a pixel; with a finger the contact patch is
                  // millimetres wide, so the geometry moved every time somebody
                  // touched it to read a value. Losing a value by looking at it
                  // is not a trade anybody agreed to.
                  //
                  // What arms the drag is TRAVEL -- see the dead zone below.
                  const pi = this.CandEditPointInfo;
                  const sel = this.EditPointSel;
                  const already = !!(this.EditShape && sel
                                     && sel.id === pi.shape.id && sel.key === pi.key);
                  this.CandEditPointInfo = null;
                  if (!already) {
                    this.EditShape = dclone(pi.shape);//Deep copy
                    this.EditPoint = this.EditShape[pi.key];
                    this.EditPointSel = { id: pi.shape.id, key: pi.key };
                    this.tmp_EditShape_id = this.EditShape.id;
                    this.EmitEvent(DefConfAct.Edit_Tar_Update(this.EditShape));
                  }
                  // Every press starts unarmed, and remembers where it started.
                  this.EditPointArmed = false;
                  this.EditGrab = {
                    mx: mouseOnCanvas2.x, my: mouseOnCanvas2.y,
                    px: this.EditPoint.x, py: this.EditPoint.y,
                  };
                }
                else {
                  this.EditPoint = null;
                  this.EditShape = null;
                  this.EditPointSel = null;
                  this.EditPointArmed = false;
                  this.EditGrab = null;
                  this.EmitEvent(DefConfAct.Edit_Tar_Update(this.EditShape));
                }
              }
              else {
                if (this.CandEditPointInfo != null) {
                  this.EmitEvent(DefConfAct.Edit_Tar_Ele_Cand_Update(this.CandEditPointInfo));
                }
                else {//If there is a edit_tar_ele_trace set, then it will cancel the edit_tar_ele_trace
                  this.EmitEvent(DefConfAct.Edit_Tar_Ele_Trace_Update(null));
                }
              }
            }
            else {
              // THE DEAD ZONE, MEASURED ON THE GLASS.
              //
              // Below EDIT_DRAG_ARM_MM of finger travel nothing moves at all.
              // Past it the point starts following -- and it follows from WHERE
              // IT ARMED, so crossing the threshold does not hand the point a
              // 5 mm jump either.
              //
              // Travel, not distance-from-handle: the question is whether this
              // gesture is a look or a drag, and only the finger's own movement
              // answers that.
              if (this.EditPoint != null && this.EditGrab) {
                const dx = mouseOnCanvas2.x - this.EditGrab.mx;
                const dy = mouseOnCanvas2.y - this.EditGrab.my;
                if (!this.EditPointArmed) {
                  // mouseOnCanvas2 is in WORLD units and the threshold is on
                  // the screen, so it is compared after the camera scale.
                  const travelPx = Math.hypot(dx, dy) * this.camera.GetCameraScale();
                  if (travelPx >= this.editArmThresholdPx()) {
                    this.EditPointArmed = true;
                    // WHERE THE DRAG BEGAN, which is not where the press was.
                    //
                    // The touch branch measures from here, so the dead zone the
                    // finger just travelled becomes part of the gap between the
                    // finger and the handle -- which is the point of it. Measure
                    // from the PRESS instead and the 5 mm cancels out, leaving
                    // only however far off the press landed: usually a
                    // millimetre or two, and indistinguishable from the cursor
                    // behaviour. That is exactly what it looked like.
                    this.EditGrab.ax = mouseOnCanvas2.x;
                    this.EditGrab.ay = mouseOnCanvas2.y;
                  }
                }
                if (this.EditPointArmed) {
                  // A FINGER KEEPS THE OFFSET. A CURSOR DOES NOT.
                  //
                  // They are aimed differently. A cursor is a single pixel the
                  // operator can see, so the handle belongs exactly under it --
                  // keeping an offset there means aiming somewhere other than
                  // where the point should go, and the offset would be the
                  // press error plus the whole dead zone.
                  //
                  // A fingertip is millimetres wide and, worse, it is ON TOP of
                  // the thing being placed. Snapping the handle to the contact
                  // centre puts it under the finger where it cannot be seen,
                  // and moves it by however far off the press landed. Keeping
                  // the offset means the handle stays visible beside the finger
                  // and travels exactly as far as the finger does.
                  // IS A FINGER ON THE GLASS RIGHT NOW?
                  //
                  // Asked of the gesture state machine rather than of a flag
                  // copied onto the synthesised mouse event. The flag has to
                  // survive being set in one handler and read in another, and
                  // every link in that chain is a way for it to arrive false --
                  // which is what it did: the drag took the cursor branch and
                  // the offset the operator asked for was gone. The touch list
                  // is the fact itself, and it cannot be stale.
                  if (this.isTouchInput()) {
                    // From where it ARMED (ax/ay), not from the press: the
                    // handle keeps the whole dead zone as clearance, so it stays
                    // beside the fingertip instead of under it.
                    const ax = (this.EditGrab.ax !== undefined) ? this.EditGrab.ax : this.EditGrab.mx;
                    const ay = (this.EditGrab.ay !== undefined) ? this.EditGrab.ay : this.EditGrab.my;
                    this.EditPoint.x = this.EditGrab.px + (mouseOnCanvas2.x - ax);
                    this.EditPoint.y = this.EditGrab.py + (mouseOnCanvas2.y - ay);
                  } else {
                    this.EditPoint.x = mouseOnCanvas2.x;
                    this.EditPoint.y = mouseOnCanvas2.y;
                  }
                  this.emitEditTarDuringDrag();
                }
              }
            }
          }
          else {
            //the SetShape here is for EditPoint modification, so if the operation is for tar_ele_trace, skip it

          }
          break;
        }
    }
    //ctx.restore();

    this.mouseStatus.pstatus = this.mouseStatus.status;

  }
}





class SLCALIB_CanvasComponent extends EverCheckCanvasComponent_proto {

  constructor(canvasDOM) {
    super(canvasDOM);
    this.ERROR_LOCK = false;
    this.edit_DB_info = null;
    this.db_obj = null;
    this.mouse_close_dist = 10;

    this.colorSet =
      Object.assign(this.colorSet,
        {
          inspection_Pass: "rgba(0,255,0,0.1)",
          inspection_production_Fail: "rgba(128,128,0,0.3)",
          inspection_Fail: "rgba(255,0,0,0.1)",
          inspection_UNSET: "rgba(128,128,128,0.1)",
          inspection_NA: "rgba(64,64,64,0.1)",


          color_NA: "rgba(128,128,128,0.5)",

          color_UNSET: "rgba(128,128,128,0.5)",
          color_SUCCESS: this.colorSet.measure_info,
          color_FAILURE_opt: {
            submargin1: "rgba(255,255,0,0.5)",
          },
          color_FAILURE: "rgba(255,0,0,0.5)",
        }
      );


    this.state = undefined;//UI_SM_STATES.DEFCONF_MODE_NEUTRAL;

    this.EmitEvent = (event) => { log.info(event); };
  }

  EditDBInfoSync(edit_DB_info) {
    this.edit_DB_info = edit_DB_info;
    this.db_obj = edit_DB_info._obj;
    this.stage_light_report = edit_DB_info.stage_light_report;
    this.SetImg(edit_DB_info.img);
    // cameraParam can be undefined when the def has no embedded cam_param
    // (e.g. fresh def, or report not yet attached). Default to identity so
    // the canvas still renders rather than crashing the boundary.
    let mmpp = (this.db_obj.cameraParam && this.db_obj.cameraParam.mmpb2b != null && this.db_obj.cameraParam.ppb2b != null)
      ? this.db_obj.cameraParam.mmpb2b / this.db_obj.cameraParam.ppb2b
      : 1;
    this.rUtil.renderParam.mmpp = mmpp;
  }

  onmousemove(evt) {
    let pos = this.getMousePos(this.canvas, evt);
    this.mouseStatus.x = pos.x;
    this.mouseStatus.y = pos.y;
    let doDragging = true;

    if (doDragging) {
      if (this.mouseStatus.status == 1) {
        this.camera.StartDrag({ x: pos.x - this.mouseStatus.px, y: pos.y - this.mouseStatus.py });

        this.ctrlLogic();
        this.draw();
      }

    }
  }





  drawpoint(ctx, point, size = this.getPointSize(), color = "rgba(0,0,100,0.5)") {
    ctx.lineWidth = size/5;
    ctx.fillStyle = color;
    ctx.strokeStyle = "black";

    ctx.beginPath();

    ctx.rect(point.x - size / 2, point.y - size / 2, size, size);
    ctx.stroke();
    ctx.closePath();
    ctx.fill();

  }


  draw() {

    //console.log(this.ERROR_LOCK, this.edit_DB_info);
    if (this.ERROR_LOCK || this.edit_DB_info == null) {
      return;
    }
    //let inspectionReport = this.edit_DB_info.inspReport;
    //let inspectionReportList = this.edit_DB_info.inspReport.reports;


    let inspectionReportList = this.edit_DB_info.reportStatisticState.trackingWindow.filter((x) => x.isCurObj);
    //this.edit_DB_info.inspReport.reports;


    let unitConvert = {
      unit: "mm",//"μm",
      mult: 1
    };

    let ctx = this.canvas.getContext('2d');
    let ctx2nd = this.secCanvas.getContext('2d');
    ctx.lineWidth = this.rUtil.getIndicationLineSize();
    ctx.resetTransform();
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    let matrix = this.worldTransform();
    ctx.setTransform(matrix.a, matrix.b, matrix.c,
      matrix.d, matrix.e, matrix.f);
    {//TODO:HACK: 4X4 times scale down for transmission speed

      let mmpp = this.rUtil.get_mmpp();

      let scale = 1;
      if (this.img_info !== undefined && this.img_info.scale !== undefined)
        scale = this.img_info.scale;
      ctx.imageSmoothingEnabled = scale!=1;
      ctx.webkitImageSmoothingEnabled = scale!=1;
      let mmpp_mult = scale * mmpp;

      //ctx.translate(-this.secCanvas.width*mmpp_mult/2,-this.secCanvas.height*mmpp_mult/2);//Move to the center of the secCanvas
      ctx.save();

      ctx.scale(mmpp_mult, mmpp_mult);
      if (this.img_info !== undefined && this.img_info.offsetX !== undefined && this.img_info.offsetY !== undefined) {
        ctx.translate(this.img_info.offsetX / scale, this.img_info.offsetY / scale);
      }
      this.rUtil.alignImagePixelGrid(ctx);
      ctx.drawImage(this.secCanvas, 0, 0);
      ctx.restore();
    }

    {
      let mmpp = this.rUtil.get_mmpp();
      //this.stage_light_report
      let grid_info = GetObjElement(this, ["stage_light_report", "grid_info"]);
      //console.log(this.stage_light_report,grid_info,"<")
      if (grid_info !== undefined) {
        grid_info.forEach(node => {
          //console.log(node.location,"<")
          let pos = {
            x: node.location.x * mmpp,
            y: node.location.y * mmpp,
          }

          let sigma = node.sigma;
          if (sigma > 8)
            sigma = 8;
          this.drawpoint(ctx, pos, this.rUtil.getPointSize() * (2 * sigma),
            "rgb(" + node.mean + "," + node.mean + "," + node.mean + ")")
          
          //console.log(this.stage_light_report)
        })
      }
    }
    //this.stage_light_report

  }

  ctrlLogic() {

  }
}





class InstInsp_CanvasComponent extends EverCheckCanvasComponent_proto {

  constructor(canvasDOM,cameraParam) {
    super(canvasDOM);
    this.ERROR_LOCK = false;
    this.cameraParam = cameraParam;

    this.markPoints=[];

    this.colorSet =
      Object.assign(this.colorSet,
        {
          inspection_Pass: "rgba(0,255,0,0.1)",
          inspection_production_Fail: "rgba(128,128,0,0.3)",
          inspection_Fail: "rgba(255,0,0,0.1)",
          inspection_UNSET: "rgba(128,128,128,0.1)",
          inspection_NA: "rgba(64,64,64,0.1)",


          color_NA: "rgba(128,128,128,0.5)",

          color_UNSET: "rgba(128,128,128,0.5)",
          color_SUCCESS: this.colorSet.measure_info,
          color_FAILURE_opt: {
            submargin1: "rgba(255,255,0,0.5)",
          },
          color_FAILURE: "rgba(255,0,0,0.5)",
        }
      );

    this.EmitEvent = (event) => { log.info(event); };


    this.removeOneMarkSet=()=>
    {
      if(this.markPoints.length==0)return;
      let removeCount=1;
      // if(this.markPoints.length%2==1)
      // {
      //   removeCount=1;
      // }
      // else
      // {
      //   removeCount=2;
      // }
      this.markPoints.splice(this.markPoints.length-removeCount,removeCount);

      if(this.markPoints.length%2==0)//a point pair
      this.EmitEvent(
        {
          type: "point_pair_update",
          data: {
            pts:this.markPoints.filter((pt,idx)=>idx%2==0).map((_,idx)=>[this.markPoints[2*idx],this.markPoints[2*idx+1]]),
            pt:this.markPoints.slice(-2)
          }
        }
      );
    }
  
    this.distanceType=0;
    this.setDistanceType=(type=0)=>
    {
      this.distanceType=type;
      //type 0 is XY distance
      //type 1 is X distance
      //type 2 is Y distance
    }
  
    this.clearMarkSet=()=>
    {
      this.markPoints=[];
    }
  }


  SetImg(img_info) {
    if(img_info==null)return;
    if(this.img_info==img_info)return;
    super.SetImg(img_info);
    
    if(img_info.IGNORE_IMAGE_FIT_TO_SCREEN==false)
      this.scaleImageToFitScreen();
  
  }

  EditDBInfoSync(edit_DB_info) {
    if(edit_DB_info._obj===undefined)return;
    this.edit_DB_info = edit_DB_info;
    this.db_obj = edit_DB_info._obj;
    
    this.rUtil.setEditor_db_obj(this.db_obj);
    this.SetImg(edit_DB_info.img);
    if(this.db_obj.cameraParam!==undefined)
    {
      // cameraParam can be undefined when the def has no embedded cam_param
    // (e.g. fresh def, or report not yet attached). Default to identity so
    // the canvas still renders rather than crashing the boundary.
    let mmpp = (this.db_obj.cameraParam && this.db_obj.cameraParam.mmpb2b != null && this.db_obj.cameraParam.ppb2b != null)
      ? this.db_obj.cameraParam.mmpb2b / this.db_obj.cameraParam.ppb2b
      : 1;
      this.rUtil.renderParam.mmpp = mmpp;
    }
  }

  onmousemove(evt) {
    let pos = this.getMousePos(this.canvas, evt);
    this.mouseStatus.x = pos.x;
    this.mouseStatus.y = pos.y;
    let doDragging = true;

    let doDraw=false;
    //console.log("this.state.substate:",this.state.substate);
    
    if (doDragging) {
      if (this.mouseStatus.status == 1) {
        
        doDraw=true;
        this.camera.StartDrag({ x: pos.x - this.mouseStatus.px, y: pos.y - this.mouseStatus.py });
      }

    }
    if(doDraw)
    {
      this.ctrlLogic();
      this.draw();
    }
  }

  draw() {
    //let inspectionReport = this.edit_DB_info.inspReport;
    //let inspectionReportList = this.edit_DB_info.inspReport.reports;


    let unitConvert = {
      unit: "mm",//"μm",
      mult: 1
    };

    let ctx = this.canvas.getContext('2d');
    let ctx2nd = this.secCanvas.getContext('2d');
    ctx.lineWidth = this.rUtil.getIndicationLineSize();
    ctx.resetTransform();
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    let matrix = this.worldTransform();
    ctx.setTransform(matrix.a, matrix.b, matrix.c,
      matrix.d, matrix.e, matrix.f);
    {//TODO:HACK: 4X4 times scale down for transmission speed

      let mmpp = this.rUtil.get_mmpp();

      let scale = 1;
      if (this.img_info !== undefined && this.img_info.scale !== undefined)
        scale = this.img_info.scale;
      ctx.imageSmoothingEnabled = scale!=1;
      ctx.webkitImageSmoothingEnabled = scale!=1;
      let mmpp_mult = scale * mmpp;

      //ctx.translate(-this.secCanvas.width*mmpp_mult/2,-this.secCanvas.height*mmpp_mult/2);//Move to the center of the secCanvas
      ctx.save();

      ctx.scale(mmpp_mult, mmpp_mult);
      if (this.img_info !== undefined && this.img_info.offsetX !== undefined && this.img_info.offsetY !== undefined) {
        ctx.translate(this.img_info.offsetX / scale, this.img_info.offsetY / scale);
      }
      this.rUtil.alignImagePixelGrid(ctx);
      ctx.drawImage(this.secCanvas, 0, 0);
      ctx.restore();
    }


    this.markPoints.map(pt=>{
      this.rUtil.drawpoint(ctx, pt);
    })

    for(let i=0;i<this.markPoints.length-1;i+=2)
    {
      let pt1 = this.markPoints[i];
      let pt2 = this.markPoints[i+1];
      
      ctx.lineWidth = this.rUtil.getPrimitiveSize()*2;
      
      ctx.strokeStyle = new Color(this.colorSet.inspection_Pass).alpha(0.5);
      ctx.setLineDash([this.rUtil.getPrimitiveSize(), this.rUtil.getPrimitiveSize()]);

      let diatance=Math.NaN;
      switch(this.distanceType)
      {
        case 1:
          diatance=Math.abs(pt1.x-pt2.x);
          this.rUtil.drawReportLine(ctx, {
    
            x0:pt1.x, y0: pt2.y,
            x1:pt2.x, y1: pt2.y,
          });
          
          ctx.strokeStyle = new Color(this.colorSet.inspection_NA).alpha(0.5);
          this.rUtil.drawReportLine(ctx, {
            x0:pt1.x, y0: pt1.y,
            x1:pt1.x, y1: pt2.y,
          });
          break;
        case 2:
          diatance=Math.abs(pt1.y-pt2.y);
          this.rUtil.drawReportLine(ctx, {
            x0:pt2.x, y0: pt1.y,
            x1:pt2.x, y1: pt2.y,
          });
          ctx.strokeStyle = new Color(this.colorSet.inspection_NA).alpha(0.5);
          this.rUtil.drawReportLine(ctx, {
            x1:pt1.x, y1: pt1.y,
            x0:pt2.x, y0: pt1.y,
          });
          break;
        
        case 0:
        default:
          diatance=Math.hypot(pt1.x-pt2.x,pt1.y-pt2.y);
          this.rUtil.drawReportLine(ctx, {
    
            x0:pt1.x, y0: pt1.y,
            x1:pt2.x, y1: pt2.y,
          });
          break;
      }

      ctx.setLineDash([]);
      
      
      let fontPx = this.rUtil.getFontHeightPx();
      ctx.font = this.rUtil.getFontStyle(1);
      ctx.strokeStyle = "black";
      ctx.lineWidth = this.rUtil.renderParam.base_Size * this.rUtil.renderParam.size_Multiplier*0.02;

      this.rUtil.draw_Text(ctx, diatance.toFixed(5)+"mm",  fontPx,pt2.x, pt2.y);

    }
    //this.stage_light_report

  }

  
  // onmouseup(evt) {
  //   let pos = this.getMousePos(this.canvas, evt);
  //   this.mouseStatus.x = pos.x;
  //   this.mouseStatus.y = pos.y;
  //   this.mouseStatus.status = 0;
  //   this.camera.EndDrag();

  //   this.debounce_zoom_emit();
  //   this.ctrlLogic();
  //   this.draw();
  // }

  ctrlLogic() {
    
    let mmpp = this.rUtil.get_mmpp();
    let wMat = this.worldTransform();
    //log.debug("this.camera.matrix::",wMat);
    let worldTransform = new DOMMatrix().setMatrixValue(wMat);
    let worldTransform_inv = worldTransform.invertSelf();
    //this.Mouse2SecCanvas = invMat;
    let mPos = this.mouseStatus;
    let mouseOnCanvas2 = this.VecX2DMat(mPos, worldTransform_inv);

    let pmPos = { x: this.mouseStatus.px, y: this.mouseStatus.py };
    let pmouseOnCanvas2 = this.VecX2DMat(pmPos, worldTransform_inv);

    let ifOnMouseLeftClickEdge = (this.mouseStatus.status != this.mouseStatus.pstatus);
    
    if(ifOnMouseLeftClickEdge )
    {
      if(this.mouseStatus.status==1)
      {
        this.bk_mPos={...mPos};
      }
      else if(Math.hypot(this.bk_mPos.x-mPos.x,this.bk_mPos.y-mPos.y)<5)
      {
        // if(this.markPoints.length>=2)
        // {
        //   this.markPoints=[];
        // }
        this.markPoints.push(mouseOnCanvas2);
        // console.log(this.markPoints);

        if(this.markPoints.length%2==0)//a point pair
          this.EmitEvent(
            {
              type: "point_pair_update",
              data: {
                pts:this.markPoints.filter((pt,idx)=>idx%2==0).map((_,idx)=>[this.markPoints[2*idx],this.markPoints[2*idx+1]]),
                pt:this.markPoints.slice(-2)
      }
    }
          );
      }
    }
    // console.log(mouseOnCanvas2,pmouseOnCanvas2);

    
    this.mouseStatus.pstatus = this.mouseStatus.status;
  }
}






class RepDisplay_CanvasComponent extends EverCheckCanvasComponent_proto {

  constructor(canvasDOM) {
    super(canvasDOM);
    this.ERROR_LOCK = false;
    this.edit_DB_info = null;
    this.db_obj = null;
    this.mouse_close_dist = 10;

    this.colorSet =
      Object.assign(this.colorSet,
        {
          inspection_Pass: "rgba(0,255,0,0.1)",
          inspection_production_Fail: "rgba(128,128,0,0.3)",
          inspection_Fail: "rgba(255,0,0,0.1)",
          inspection_UNSET: "rgba(128,128,128,0.1)",
          inspection_NA: "rgba(64,64,64,0.1)",


          color_NA: "rgba(128,128,128,0.5)",

          color_UNSET: "rgba(128,128,128,0.5)",
          color_SUCCESS: this.colorSet.measure_info,
          color_FAILURE_opt: {
            submargin1: "rgba(255,255,0,0.5)",
          },
          color_FAILURE: "rgba(255,0,0,0.5)",
        }
      );


    this.state = undefined;//UI_SM_STATES.DEFCONF_MODE_NEUTRAL;

    this.EmitEvent = (event) => { log.info(event); };
  }

  EditDBInfoSync(edit_DB_info) {
    if(edit_DB_info._obj===undefined)return;
    this.edit_DB_info = edit_DB_info;
    this.db_obj = edit_DB_info._obj;
    
    this.rUtil.setEditor_db_obj(this.db_obj);
    this.SetImg(edit_DB_info.img);
    if(this.db_obj.cameraParam!==undefined)
    {
      // cameraParam can be undefined when the def has no embedded cam_param
    // (e.g. fresh def, or report not yet attached). Default to identity so
    // the canvas still renders rather than crashing the boundary.
    let mmpp = (this.db_obj.cameraParam && this.db_obj.cameraParam.mmpb2b != null && this.db_obj.cameraParam.ppb2b != null)
      ? this.db_obj.cameraParam.mmpb2b / this.db_obj.cameraParam.ppb2b
      : 1;
      this.rUtil.renderParam.mmpp = mmpp;
    }
  }

  onmousemove(evt) {
    let pos = this.getMousePos(this.canvas, evt);
    this.mouseStatus.x = pos.x;
    this.mouseStatus.y = pos.y;
    let doDragging = true;

    if (doDragging) {
      if (this.mouseStatus.status == 1) {
        this.camera.StartDrag({ x: pos.x - this.mouseStatus.px, y: pos.y - this.mouseStatus.py });

        this.ctrlLogic();
        this.draw();
      }

    }

  }

  SetImg(img_info) {
    if(img_info==null)return;
    super.SetImg(img_info);
    // console.log(img_info);
    if(img_info.IGNORE_IMAGE_FIT_TO_SCREEN!=true)
      this.scaleImageToFitScreen();
  }


  draw() {
    let unitConvert = {
      unit: "mm",//"μm",
      mult: 1
    };

    let ctx = this.canvas.getContext('2d');
    ctx.font = this.rUtil.getFontStyle(1);
    let ctx2nd = this.secCanvas.getContext('2d');
    ctx.lineWidth = this.rUtil.getIndicationLineSize();
    ctx.resetTransform();
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    let matrix = this.worldTransform();
    ctx.setTransform(matrix.a, matrix.b, matrix.c,
      matrix.d, matrix.e, matrix.f);
    {
      let mmpp = this.rUtil.get_mmpp();

      let scale = 1;
      if (this.img_info !== undefined && this.img_info.scale !== undefined)
        scale = this.img_info.scale;

      
      ctx.imageSmoothingEnabled = scale!=1;
      ctx.webkitImageSmoothingEnabled = scale!=1;
      let mmpp_mult = scale * mmpp;

      //ctx.translate(-this.secCanvas.width*mmpp_mult/2,-this.secCanvas.height*mmpp_mult/2);//Move to the center of the secCanvas
      ctx.save();

      ctx.scale(mmpp_mult, mmpp_mult);
      if (this.img_info !== undefined && this.img_info.offsetX !== undefined && this.img_info.offsetY !== undefined) {
        ctx.translate((this.img_info.offsetX / scale -0.5), (this.img_info.offsetY) / scale -0.5);
      }

      
      // ctx.translate(-1 * mmpp_mult, -1 * mmpp_mult);
      ctx.drawImage(this.secCanvas, 0, 0);
      ctx.restore();
    }


    if(this.edit_DB_info!=null)
    {

      let inspectionReportList = this.edit_DB_info.reportStatisticState.trackingWindow;

      inspectionReportList.forEach((report, idx) => 
        {
          let listClone = dclone(this.edit_DB_info._obj.shapeList);
  
          this.db_obj.ShapeListAdjustsWithInspectionResult(listClone, report);
          

          let curStatus=INSPECTION_STATUS.SUCCESS;
          let finalColor=MEASURE_RESULT_VISUAL_INFO[MEASURERSULTRESION.UOK].COLOR;

          listClone.forEach((eObj) => {
            let tmpStatus=curStatus;
            let tmpFinalColor=finalColor;
            // log.info(eObj.inspection_status);
            switch (eObj.inspection_status) {
              case INSPECTION_STATUS.NA:
                eObj.color = this.colorSet.color_NA;
                tmpStatus=eObj.inspection_status;
                tmpFinalColor=eObj.color;
                break;
              case INSPECTION_STATUS.UNSET:
                eObj.color = this.colorSet.color_UNSET;
                
                break;
              case INSPECTION_STATUS.SUCCESS:
                {
                  eObj.color = MEASURE_RESULT_VISUAL_INFO[MEASURERSULTRESION.UOK].COLOR;

                  // if (eObj.type === SHAPE_TYPE.measure) {
                  //   let targetID = eObj.id;
                  //   let inspMeasureTar = report.judgeReports.find((measure) => measure.id === targetID);
                  //   if (inspMeasureTar === undefined) break;
  
                  //   console.log(inspMeasureTar);
                  //   eObj.color = MEASURE_RESULT_VISUAL_INFO[inspMeasureTar.detailStatus].COLOR;
  
                  // }
  
                }
                break;
              case INSPECTION_STATUS.FAILURE:
                eObj.color = this.colorSet.color_FAILURE;
                if(curStatus==INSPECTION_STATUS.SUCCESS)
                {
                  tmpStatus=eObj.inspection_status;
                  tmpFinalColor=eObj.color;
                }
                break;
  
            }

            

            if(eObj.quality_essential==false)
            {
              eObj.color=Color(eObj.color).mix(Color("rgba(128,128,128,1)"),0.8).fade(0.5).string()
            }
            else if(eObj.type==SHAPE_TYPE.measure)
            {
              // console.log(eObj,tmpStatus,tmpFinalColor,curStatus,finalColor)
              curStatus=tmpStatus;
              finalColor=tmpFinalColor;
            }

          });


          {

            ctx.save();
            ctx.translate(report.cx, report.cy);

            
            ctx.strokeStyle = "black";
            ctx.fillStyle = finalColor;
            this.rUtil.draw_Text(ctx, `${idx} ${report.isFlipped?"反":"正"}`, this.rUtil.getFontHeightPx(), 0,0);
          
            ctx.strokeStyle = "red";
            this.rUtil.draw_aimcross(ctx, {x:0,y:0},this.rUtil.getPointSize()*3,0.1);
  
            ctx.restore();
          }
          
          
          // See the note at the other drawInspectionShapeList call: a 反 group
          // reports its angles in a mirrored frame.
          this.rUtil.objIsFlipped = !!report.isFlipped;
          this.rUtil.drawInspectionShapeList(ctx, listClone, null, [], listClone, unitConvert, false);
          this.rUtil.objIsFlipped = false;
        });
      //this.stage_light_report
    }


    // The station. Same call the inspection canvas makes; it lives on the
    // shared proto now. Without it, 快速驗證 enforces the station filter with
    // nothing on screen saying where the station IS, and an object dropped for
    // standing outside it is indistinguishable from a def that could not
    // locate.
    //
    // Last here, unlike the inspection canvas, because this path has already
    // finished drawing by the time it reaches this line -- reordering it would
    // mean restructuring the whole method, and the def canvas has no live
    // measurement overlay for it to cover.
    this.draw_station_overlay();
  }

  ctrlLogic() {

  }
}


export default { EverCheckCanvasComponent_proto,
  Preview_CanvasComponent, INSP_CanvasComponent, SLCALIB_CanvasComponent, DEFCONF_CanvasComponent,
  SHAPE_TYPE_COLOR,InstInsp_CanvasComponent,RepDisplay_CanvasComponent,DrawHook_CanvasComponent}