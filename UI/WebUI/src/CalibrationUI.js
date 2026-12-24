// New Calibration UI — chessboard (lens) + bright/dark field capture.
// The lens part is component/LensCalibPanel.jsx; this file owns the live
// preview, the camera stream, the stored pictures and the field capture.
import React, { useState, useEffect, useRef, useCallback } from 'react';
import { connect } from 'react-redux';
import Tabs from 'antd/lib/tabs';
import ReactResizeDetector from 'react-resize-detector';
import * as UIAct from 'REDUX_STORE_SRC/actions/UIAct';
import * as DefConfAct from 'REDUX_STORE_SRC/actions/DefConfAct';
import EC_CANVAS_Ctrl from './EverCheckCanvasComponent';
import { CameraParamPanel } from './component/CameraParamPanel.jsx';
import { LensCalibPanel, ShotStrip } from './component/LensCalibPanel.jsx';
import { Btn, Num, Fold, CARD, DIM, LEVEL } from './component/setupKit.jsx';
import { useTall } from './component/SetupShell.jsx';

// Live preview canvas — minimal SLCALIB_CanvasComponent wrapper. Pulls c_state /
// edit_info from redux so the streamed image (delivered via the usual BPG
// pipeline that calls SetImg on the canvas) shows up here too.
// Mirror the EXACT pattern from BackLightCalibUI's CanvasComponent (which is
// known to receive the live stream). Only difference: Preview_CanvasComponent
// instead of SLCALIB_CanvasComponent so it doesn't throw when no def is loaded.
class PreviewCanvas extends React.Component {
  constructor(props) {
    super(props);
    this.windowSize = {};
  }
  componentDidMount() {
    this.ec_canvas = new EC_CANVAS_Ctrl.Preview_CanvasComponent(this.refs.canvas);
    this.ec_canvas.disableImageAlign = true;   // raw live frame: no def_image_reg rotate
    // This page uses NO def-file state at all. It exists to aim and calibrate
    // the instrument itself, so its scale must come from the instrument
    // (lens_calib.json um_per_px, passed down as props.mmpp) -- a def's mmpp
    // describes whatever image was side-loaded with that def, which is a
    // different camera-lens-standoff and simply the wrong number here.
    this.ec_canvas.SetStandalonePreview(this.props.mmpp);
    this._didInitialFit = false;
    if (this.props.onCanvasInit) this.props.onCanvasInit(this.ec_canvas);
    this.updateCanvas(this.props.c_state);
  }
  componentWillUnmount() {
    if (this.ec_canvas) this.ec_canvas.resourceClean();
  }
  updateCanvas(ec_state, props = this.props) {
    if (this.ec_canvas === undefined) return;
    // SetState gates pan-drag inside onmousemove on this.state.substate; without
    // it, mouse drag is a no-op. (BackLightCalibUI hits the same code via the
    // DefConfUI flow that already pushes state.)
    if (ec_state) this.ec_canvas.SetState(ec_state);
    // lens_calib.json is fetched asynchronously, so the first frames can land
    // before the instrument scale does. Re-apply on change (it also re-fits).
    if (props.mmpp !== this._appliedMmpp && Number.isFinite(props.mmpp)) {
      this._appliedMmpp = props.mmpp;
      this.ec_canvas.SetStandalonePreview(props.mmpp);
    }
    // Only the frame is taken from redux -- edit_info.img is the live stream's
    // delivery slot, not def data. Fit once so the streamed frames don't reset
    // the operator's pan/zoom on every update.
    if (props.edit_info && props.edit_info.img) {
      this.ec_canvas.SetImg(props.edit_info.img);
      if (!this._didInitialFit) {
        this.ec_canvas.scaleImageToFitScreen();
        this._didInitialFit = true;
      }
    }
    this.ec_canvas.draw();
  }
  onResize(width, height) {
    if (Math.hypot(this.windowSize.width - width, this.windowSize.height - height) < 5) return;
    if (this.ec_canvas !== undefined) {
      this.ec_canvas.resize(width, height);
      this.windowSize = { width, height };
      this.updateCanvas(this.props.c_state);
    }
  }
  componentWillUpdate(nextProps, nextState) {
    this.updateCanvas(nextProps.c_state, nextProps);
  }
  render() {
    return (
      <div className={this.props.addClass}>
        <canvas ref="canvas" className="width12 HXF"/>
        <ReactResizeDetector handleWidth handleHeight onResize={this.onResize.bind(this)}/>
      </div>
    );
  }
}
const PreviewCanvas_rdx = connect(
  (state) => ({ c_state: state.UIData.c_state, edit_info: state.UIData.edit_info }),
  () => ({})
)(PreviewCanvas);

function CalibrationUI(props) {
  const [tab, setTab] = useState('chessboard');
  // Each shot: {ts, thumb (dataURL)}. Thumb is grabbed from the secCanvas at
  // capture time -- that's the offscreen canvas the proto SetImg renders the
  // streamed frame into, so it has the unscaled pixel data.
  const [chessShots, setChessShots] = useState([]);
  const [brightShots, setBrightShots] = useState([]);
  const [darkShots, setDarkShots] = useState([]);
  const [brightAvgN, setBrightAvgN] = useState(16);
  const [darkAvgN, setDarkAvgN] = useState(16);
  const [bright, setBright] = useState(null);        // {W, H, data}
  const [dark, setDark] = useState(null);
  const tall = useTall();
  const [gridRows, setGridRows] = useState(16);
  const [gridCols, setGridCols] = useState(16);
  const [vignetteFrac, setVignetteFrac] = useState(0.5);
  const [brightStats, setBrightStats] = useState(null);
  const [darkStats, setDarkStats] = useState(null);
  const [fieldReport, setFieldReport] = useState(null);
  const [fieldBusy, setFieldBusy] = useState(false);
  const [savedField, setSavedField] = useState(null);   // { hasBright, hasDark }
  // Instrument scale (mm/px) straight from lens_calib.json -- the authority for
  // this page. Undefined until the file loads; the preview keeps the renderer
  // default until then rather than borrowing a number from somewhere wrong.
  const [instMmpp, setInstMmpp] = useState(undefined);

  const CALIB_DIR = "data/calibImages";
  const canvasRef = useRef(null);
  const previewBoxRef = useRef(null);
  const [hoverBri, setHoverBri] = useState(undefined);  // {ix,iy,lum,r,g,b,sx,sy}

  // Hover read-out: sample the pixel brightness under the pointer from the live
  // preview canvas and stash a screen-relative position for the tooltip.
  const onPreviewHover = (e) => {
    const ctrl = canvasRef.current;
    if (!ctrl || typeof ctrl.brightnessAtEvent !== 'function' || !previewBoxRef.current) return;
    const info = ctrl.brightnessAtEvent(e.nativeEvent);
    if (!info) { if (hoverBri !== undefined) setHoverBri(undefined); return; }
    const rect = previewBoxRef.current.getBoundingClientRect();
    setHoverBri({ ...info, sx: e.clientX - rect.left, sy: e.clientY - rect.top });
  };
  const onPreviewLeave = () => setHoverBri(undefined);

  // Stable identity so hover re-renders of this component don't churn the (pure,
  // connected) PreviewCanvas -- otherwise each mousemove would re-run SetImg
  // (JPEG re-decode) on the live preview.
  const onCanvasInit = useCallback((c) => {
    canvasRef.current = c;
    // QA handle: this canvas silently rendered nothing for a whole session
    // (CORE0_1_CAVEATS J8). Being able to read back the scale it is actually
    // using -- __GP_CALIB_CANVAS__.rUtil.get_mmpp() -- is what makes "is the
    // instrument mmpp applied?" a one-line question instead of an inference.
    if (typeof window !== "undefined") window.__GP_CALIB_CANVAS__ = c;
  }, []);

  // On mount, list any already-saved chessboard images and load their thumbnails.
  // Use LD with down_samp_level (DOWNSAMPLED) instead of LB (full-res PNG) so a
  // thumbnail costs ~1/THUMB_DS^2 the bytes -- the saved calib PNGs are full
  // camera res. no_cache:true tells the core's LD handler NOT to overwrite
  // __CACHE_IMG__ (the live working image) for these read-only loads. The IM
  // reply is already parsed (format 1/2 = JPEG); blob its bytes directly.
  const THUMB_DS = 8;
  // Gate the camera stream on this: load saved thumbnails FIRST, then start
  // streaming, so the two don't contend for the link on entry.
  const [thumbsLoaded, setThumbsLoaded] = useState(false);
  useEffect(() => {
    let pending = 0, listed = false, settled = false;
    const finishAll = () => { if (!settled) { settled = true; setThumbsLoaded(true); } };
    const checkDone = () => { if (listed && pending === 0) finishAll(); };
    // Safety: never let a slow/stuck thumbnail block the stream indefinitely.
    const guard = setTimeout(finishAll, 4000);
    const lazyLoadThumbs = (shots, setter) => {
      shots.forEach((shot) => {
        pending++;
        const tick = () => { pending--; checkDone(); };
        props.ACT_WS_SEND_BPG(props.CORE_ID, "LD", 0,
          { imgsrc: shot.path, down_samp_level: THUMB_DS, no_cache: true, jpeg_quality: 70 }, undefined, {
          resolve: (rpkts) => {
            const IM = rpkts.find(p => p.type === "IM");
            let url = null;
            if (IM && IM.image) {
              if (IM.format === 1 || IM.format === 2 || IM.format === 3) {
                // JPEG: blob the bytes directly.
                const bytes = new Uint8Array(IM.image.byteLength);
                bytes.set(IM.image);   // copy: WS buffer is recycled on next message
                url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
              } else if (IM.width && IM.height) {
                // Raw RGBA (format 0 -- what the LD-from-disk path sends). Paint to
                // an offscreen canvas and export a small JPEG data URL.
                try {
                  const rgba = new Uint8ClampedArray(IM.image.length || IM.image.byteLength);
                  rgba.set(IM.image);   // copy off the recycled WS buffer
                  const tc = document.createElement('canvas');
                  tc.width = IM.width; tc.height = IM.height;
                  tc.getContext('2d').putImageData(new ImageData(rgba, IM.width, IM.height), 0, 0);
                  url = tc.toDataURL('image/jpeg', 0.7);
                } catch (e) { /* leave thumb null */ }
              }
            }
            if (url) setter(prev => prev.map(s => s.ts === shot.ts ? { ...s, thumb: url } : s));
            tick();
          },
          reject: () => { tick(); },
        });
      });
    };
    props.ACT_WS_SEND_BPG(props.CORE_ID, "FB", 0, { path: CALIB_DIR, depth: 1 }, undefined, {
      resolve: (pkts) => {
        const fs = pkts.find(p => p.type === "FS");
        if (fs && fs.data && fs.data.files) {
          const toShot = (f) => ({ ts: f.name, path: `${CALIB_DIR}/${f.name}`, thumb: null, persisted: true });
          const pngs = fs.data.files.filter(f => /\.png$/i.test(f.name));
          const chess  = pngs.filter(f => /^chess[_\-.]/i.test(f.name)  || (!/^bright/i.test(f.name) && !/^dark/i.test(f.name))).map(toShot);
          const bright = pngs.filter(f => /^bright[_\-.]/i.test(f.name)).map(toShot);
          const dark   = pngs.filter(f => /^dark[_\-.]/i.test(f.name)).map(toShot);
          if (chess.length)  setChessShots(chess);
          if (bright.length) setBrightShots(bright);
          if (dark.length)   setDarkShots(dark);
          lazyLoadThumbs(chess,  setChessShots);
          lazyLoadThumbs(bright, setBrightShots);
          lazyLoadThumbs(dark,   setDarkShots);
        }
        listed = true;
        checkDone();   // no-shots case -> stream can start immediately
      },
      reject: () => { listed = true; finishAll(); },
    });
    return () => clearTimeout(guard);
  }, []);

  const grabThumb = () => {
    const c = canvasRef.current && canvasRef.current.secCanvas;
    if (!c || !c.width || !c.height) return null;
    // Downscale to a max ~240px wide thumbnail to keep state lean.
    const maxW = 240;
    const scale = Math.min(1, maxW / c.width);
    const tw = Math.max(1, Math.round(c.width * scale));
    const th = Math.max(1, Math.round(c.height * scale));
    const tc = document.createElement('canvas');
    tc.width = tw; tc.height = th;
    tc.getContext('2d').drawImage(c, 0, 0, tw, th);
    return tc.toDataURL('image/jpeg', 0.6);
  };

  // Camera tuning controls live in component/CameraParamPanel.jsx now (shared
  // with the main menu's Camera modal). It owns the file read/write and the
  // live ST push; nothing about them belongs to this page.

  // On mount, ask core to (re)load camera setting + lens calib + field calib
  // from the paths the UI owns. Core has NO hard-coded paths and does NOT
  // auto-load anything at startup -- every read is UI-driven. load_lens_calib
  // also pushes mmpp into the sampler so downstream measurements pick it up.
  useEffect(() => {
    props.ACT_WS_SEND_BPG(props.CORE_ID, "RC", 0, {
      target: "calib_files_load",
      camera_setting_dir: "data/",
      lens_calib_path: "data/lens_calib.json",
      field_calib_path: "data/field_calib.json",
    });
  }, []);

  // Probe data/field_calib.json so the "Run Field Calibration" button can stay
  // enabled when the user re-enters this UI after a prior calibration (i.e.
  // brightStats/darkStats are null this session but the disk already has both
  // sides). If only one side exists in this session we still require the other
  // to be present on disk -- finalize uses the latest pending grid per side,
  // and missing-side pending means the saved file's side stays intact only if
  // we re-load it server-side first, which is out of scope here.
  useEffect(() => {
    props.ACT_WS_SEND_BPG(props.CORE_ID, "LD", 0, { filename: "data/field_calib.json" },
      undefined, {
        resolve: (pkts) => {
          const fl = pkts.find(p => p.type === "FL");
          if (!fl || !fl.data) { setSavedField({ hasBright: false, hasDark: false }); return; }
          const d = fl.data;
          setSavedField({
            hasBright: !!(d.bright && d.bright.rows > 0 && d.bright.cols > 0),
            hasDark:   !!(d.dark   && d.dark.rows   > 0 && d.dark.cols   > 0),
          });
        },
        reject: () => setSavedField({ hasBright: false, hasDark: false }),
      });
  }, []);
  // Calibration is a SENSOR measurement, so it needs the whole sensor.
  //
  // Focus, distortion and the field/brightness grids describe the optics, not
  // the product: measured through the inspection crop they would be valid only
  // inside that crop, and silently wrong the moment it moved. The frame this
  // page wants was already described as "the real 2448x2048" below -- the ROI
  // was simply never stated, because until InspectionROI existed the stored
  // setting was full-sensor anyway.
  //
  // Nothing restores this on the way out, deliberately: entering InspectionUI
  // reloads the machine's camera file, so there is ONE place that puts the crop
  // back rather than one per page that ever opened the sensor.
  const FULL_SENSOR_ROI = [0, 0, 99999, 99999];

  // Mirror InspMode trigger policy AND register a CI subscription. trigger_mode
  // alone doesn't push frames; core streams only when a CI is active. We reuse
  // BackLightCalibUI's stage_light_report PGID -- lightest published path that
  // delivers raw frames + ignores any in-process lens calibration.
  useEffect(() => {
    if (!thumbsLoaded) return;   // start the stream only after saved thumbnails load
    const CALIB_STREAM_PGID = 10105;
    // Full resolution on purpose. This is the one page where the pixels ARE the
    // subject: judging focus and reading chessboard corners needs the real
    // 2448x2048 frame, and a downsampled preview hides exactly the detail the
    // operator is here to set. It is not free -- ~5MB raw and ~38ms just to
    // encode, against ~3.3ms at DL:4 -- but this page never runs during
    // production, so the frame rate it costs buys nothing back elsewhere.
    props.ACT_WS_SEND_BPG(props.CORE_ID, "ST", 0,
      { CameraSetting: { trigger_mode: 0, down_samp_level: 1,
                         ROI: FULL_SENSOR_ROI } });
    props.ACT_WS_SEND_BPG(props.CORE_ID, "CI", 0, {
      _PGID_: CALIB_STREAM_PGID,
      _PGINFO_: { keep: true },
      definfo: {
        type: "stage_light_report",
        grid_size: [10, 10],
        nonBG_thres: 100,
        nonBG_spread_thres: 180,
      },
      IMG_ignore_calib: true,
    });
    return () => {
      props.ACT_WS_SEND_BPG(props.CORE_ID, "CI", 0,
        { _PGID_: CALIB_STREAM_PGID, _PGINFO_: { keep: false } });
      props.ACT_WS_SEND_BPG(props.CORE_ID, "ST", 0,
        { CameraSetting: { trigger_mode: 1 } });
    };
  }, [thumbsLoaded]);

  const captureChess = () => {
    const thumb = grabThumb();
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
    const name = `chess_${ts}.png`;
    const filename = `${CALIB_DIR}/${name}`;
    // Optimistic UI: show thumb immediately, drop on save failure.
    const entry = { ts: name, path: filename, thumb, persisted: false, session: true };
    setChessShots(s => [...s, entry]);
    props.ACT_WS_SEND_BPG(props.CORE_ID, "SV", 0,
      { filename, make_dir: true, type: "__LAST_DATA_VIEW_CACHE_IMG__" }, undefined, {
        resolve: (pkts) => {
          const ss = pkts.find(p => p.type === "SS");
          const ok = ss && ss.data && ss.data.ACK === true;
          setChessShots(s => ok
            ? s.map(x => x.ts === name ? { ...x, persisted: true } : x)
            : s.filter(x => x.ts !== name));
        },
        reject: () => setChessShots(s => s.filter(x => x.ts !== name)),
      });
  };
  const captureField = (which) => {
    // Core averages N>0 distinct streamed frames into an M×N grid (mean+std per
    // cell), stores in pending bright/dark slot (LAST capture per side wins on
    // finalize). Thumb is grabbed from the live secCanvas at click time so the
    // user can visually confirm "yes, that was the bright frame I meant".
    const nFrames = which === 'bright' ? brightAvgN : darkAvgN;
    const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
    const thumb = grabThumb();
    const setter = which === 'bright' ? setBrightShots : setDarkShots;
    const entry = { ts: `${which}_${ts}`, thumb, stats: null, pending: true };
    setter(s => [...s, entry]);
    setFieldBusy(true);
    props.ACT_WS_SEND_BPG(props.CORE_ID, "RC", 0, {
      target: "field_calib_capture",
      which, rows: gridRows, cols: gridCols, n_frames: nFrames,
      timeout_ms: Math.max(5000, nFrames * 800),
    }, undefined, {
      resolve: (pkts) => {
        const ss = pkts.find(p => p.type === "SS");
        const rp = pkts.find(p => p.type === "RP");
        const ok = ss && ss.data && ss.data.ACK === true;
        if (ok && rp && rp.data) {
          (which === 'bright' ? setBrightStats : setDarkStats)(rp.data);
          setter(s => s.map(x => x.ts === entry.ts ? { ...x, pending: false, stats: rp.data } : x));
        } else {
          setter(s => s.map(x => x.ts === entry.ts ? { ...x, pending: false, error: true } : x));
        }
        setFieldBusy(false);
      },
      reject: () => {
        setter(s => s.map(x => x.ts === entry.ts ? { ...x, pending: false, error: true } : x));
        setFieldBusy(false);
      },
    });
  };
  const finalizeField = () => {
    setFieldBusy(true);
    props.ACT_WS_SEND_BPG(props.CORE_ID, "RC", 0, {
      target: "field_calib_finalize",
      out: "data/field_calib.json",
      vignette_frac: vignetteFrac,
    }, undefined, {
      resolve: (pkts) => {
        const ss = pkts.find(p => p.type === "SS");
        const rp = pkts.find(p => p.type === "RP");
        const ok = ss && ss.data && ss.data.ACK === true;
        if (ok && rp && rp.data) setFieldReport(rp.data);
        else setFieldReport({ error: true });
        setFieldBusy(false);
      },
      reject: () => { setFieldReport({ error: true }); setFieldBusy(false); },
    });
  };
  const removeShot = (which, ts) => {
    const bucket = which === 'chess' ? chessShots : which === 'bright' ? brightShots : darkShots;
    const setter = which === 'chess' ? setChessShots : which === 'bright' ? setBrightShots : setDarkShots;
    const shot = bucket.find(s => s.ts === ts);
    if (!shot) return;
    setter(bucket.filter(s => s.ts !== ts));
    if (shot.path) {
      props.ACT_WS_SEND_BPG(props.CORE_ID, "SV", 0,
        { filename: shot.path, type: "__DELETE_FILE__" }, undefined, {
          resolve: (pkts) => {
            const ss = pkts.find(p => p.type === "SS");
            const ok = ss && ss.data && ss.data.ACK === true;
            if (!ok) setter(s => s.some(x => x.ts === ts) ? s : [...s, shot]);
          },
          reject: () => setter(s => s.some(x => x.ts === ts) ? s : [...s, shot]),
        });
    }
  };

  const removeFieldShot = (which, ts) => {
    const bucket = which === 'bright' ? brightShots : darkShots;
    const setter = which === 'bright' ? setBrightShots : setDarkShots;
    const remaining = bucket.filter(s => s.ts !== ts);
    setter(remaining);
    // Find most recent successful capture left in history; if none, clear
    // the per-side stats AND tell core to wipe its pending grid so finalize
    // falls back to the disk-loaded grid for this side.
    const lastGood = [...remaining].reverse().find(s => !s.pending && !s.error && s.stats);
    const statsSetter = which === 'bright' ? setBrightStats : setDarkStats;
    if (lastGood) {
      statsSetter(lastGood.stats);
    } else {
      statsSetter(null);
      props.ACT_WS_SEND_BPG(props.CORE_ID, "RC", 0,
        { target: "field_calib_clear_pending", which });
    }
  };
  const CALIB_STREAM_PGID = 10105;
  const stopStream = () => {
    props.ACT_WS_SEND_BPG(props.CORE_ID, "CI", 0,
      { _PGID_: CALIB_STREAM_PGID, _PGINFO_: { keep: false } });
    props.ACT_WS_SEND_BPG(props.CORE_ID, "ST", 0,
      { CameraSetting: { trigger_mode: 1 } });
  };
  const startStream = () => {
    // Restate down_samp_level, not just trigger_mode: it is core-global state
    // that another page (or a lens-calibration run) may have moved since the
    // mount effect set it.
    props.ACT_WS_SEND_BPG(props.CORE_ID, "ST", 0,
      { CameraSetting: { trigger_mode: 0, down_samp_level: 1,
                         ROI: FULL_SENSOR_ROI } });
    props.ACT_WS_SEND_BPG(props.CORE_ID, "CI", 0, {
      _PGID_: CALIB_STREAM_PGID, _PGINFO_: { keep: true },
      definfo: { type: "stage_light_report", grid_size: [10, 10],
        nonBG_thres: 100, nonBG_spread_thres: 180 },
      IMG_ignore_calib: true,
    });
  };
  const send = (tl, prop, obj, bin, cbs) => props.ACT_WS_SEND_BPG(props.CORE_ID, tl, prop, obj, bin, cbs);

  return (
    <div className="s width12 height12 overlayCon" style={{ boxSizing: 'border-box', overflow: 'hidden' }}>
     <div style={{ position: 'absolute', inset: 0, display: 'flex', flexDirection: tall ? 'column' : 'row-reverse' }}>
      <div ref={previewBoxRef} style={{ flex: tall ? '0 0 42%' : '1 1 0', minWidth: 0, position: 'relative' }}
        onMouseMove={onPreviewHover} onMouseLeave={onPreviewLeave}>
        <PreviewCanvas_rdx addClass="s width12 height12"
          mmpp={instMmpp} onCanvasInit={onCanvasInit}/>
        {hoverBri !== undefined && (
          <div style={{
            position: 'absolute', left: hoverBri.sx + 14, top: hoverBri.sy + 14,
            pointerEvents: 'none', zIndex: 50,
            background: 'rgba(0,0,0,0.78)', color: '#fff',
            padding: '3px 7px', borderRadius: 4, fontSize: 12, lineHeight: 1.35,
            whiteSpace: 'nowrap', fontFamily: 'monospace'
          }}>
            <div>({hoverBri.ix}, {hoverBri.iy}) · 亮度 {hoverBri.lum}</div>
            <div style={{ color: '#bbb' }}>RGB {hoverBri.r},{hoverBri.g},{hoverBri.b}</div>
          </div>
        )}
      </div>
      <div data-testid="calib-side" style={{ flex: tall ? '1 1 0' : '0 0 430px', minHeight: 0, minWidth: 0, overflowY: 'auto', background: '#eef0f2', color: '#1d2329', textAlign: 'left', padding: '0 0 24px' }}>
      <Tabs activeKey={tab} onChange={setTab} tabBarStyle={{ margin: 0, padding: '0 14px', background: '#fff' }}>
        <Tabs.TabPane tab="尺寸校正" key="chessboard">
          <LensCalibPanel send={send} dir={CALIB_DIR} shots={chessShots} onCapture={captureChess}
            onRemove={(ts) => removeShot('chess', ts)} pauseStream={stopStream} resumeStream={startStream} onScale={setInstMmpp} />
        </Tabs.TabPane>

        <Tabs.TabPane tab="亮度校正" key="field">
          <div style={{ fontSize: 15 }}>
            {[['bright', '亮場', '背光打開,畫面裡不要放東西。', brightShots, brightAvgN, setBrightAvgN, brightStats, savedField && savedField.hasBright],
              ['dark', '暗場', '背光關掉,或蓋住鏡頭。', darkShots, darkAvgN, setDarkAvgN, darkStats, savedField && savedField.hasDark]]
              .map(([which, name, how, shots, n, setN, stats, saved], k) => (
              <div key={which} style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ fontSize: 17, fontWeight: 700 }}>{k + 1}. 拍{name}</div>
                <div style={{ color: DIM }}>{how}{!stats && saved ? ' 之前拍過,沒有重拍就沿用。' : ' 多拍幾次時用最後一次。'}</div>
                <Btn primary disabled={fieldBusy} onClick={() => captureField(which)}>{fieldBusy ? '處理中…' : `拍${name}`}</Btn>
                <ShotStrip onRemove={(ts) => removeFieldShot(which, ts)} shots={shots.map((s) => ({ ...s,
                  note: s.pending ? '拍攝中…' : s.error ? '失敗' : s.stats ? `亮度 ${(+s.stats.cell_mean).toFixed(0)}` : '以前的', color: s.error ? LEVEL.bad[0] : undefined }))} />
                <Fold title="進階" sum={`平均 ${n} 張`}>
                  <Num label="平均張數" value={n} min={1} max={512} int onCommit={setN} />
                </Fold>
              </div>))}
            <div style={{ ...CARD, display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontSize: 17, fontWeight: 700 }}>3. 計算並套用</div>
              <Fold title="進階" sum={`${gridRows}×${gridCols} 格`}>
                <Num label="列數" value={gridRows} min={2} max={128} int onCommit={setGridRows} />
                <Num label="行數" value={gridCols} min={2} max={128} int onCommit={setGridCols} />
                <Num label="暗角比例" value={vignetteFrac} min={0.05} max={0.95} by={0.05} onCommit={setVignetteFrac} />
              </Fold>
              <Btn primary onClick={finalizeField} disabled={fieldBusy ||
                !((brightStats || (savedField && savedField.hasBright)) && (darkStats || (savedField && savedField.hasDark)))}>
                {fieldBusy ? '處理中…' : '計算並套用'}</Btn>
              {fieldReport && fieldReport.error && <div style={{ color: LEVEL.bad[0] }}>計算失敗,請重拍亮場和暗場再試。</div>}
              {fieldReport && !fieldReport.error && fieldReport.calib && fieldReport.calib.stats && (
                <div style={{ lineHeight: 1.8 }}>
                  <b style={{ color: LEVEL.ok[0] }}>✓ 已經套用</b>
                  <div>均勻度 {(+fieldReport.calib.stats.uniformity_pct).toFixed(1)}%</div>
                  <div>排除的髒點 {fieldReport.calib.stats.bright_rejected_cells} 格、暗角 {fieldReport.calib.stats.bright_vignette_cells} 格、過亮的暗場 {fieldReport.calib.stats.hot_cells} 格</div>
                </div>)}
            </div>
          </div>
        </Tabs.TabPane>

        <Tabs.TabPane tab="相機" key="camera">
          {/* Shared with the main menu's Camera modal; it owns the file and the live push. */}
          <div style={{ padding: 12 }}>
            <CameraParamPanel title="相機參數" send={send} />
          </div>
        </Tabs.TabPane>
      </Tabs>
      </div>
     </div>
    </div>
  );
}

const mapStateToProps = (state) => ({
  CORE_ID: state.ConnInfo.CORE_ID,
});
const mapDispatchToProps = (dispatch) => ({
  ACT_WS_SEND_BPG: (CORE_ID, tl, prop, data, uintArr, promiseCBs) =>
    dispatch(UIAct.EV_WS_SEND_BPG(CORE_ID, tl, prop, data, uintArr, promiseCBs)),
});

export default connect(mapStateToProps, mapDispatchToProps)(CalibrationUI);
