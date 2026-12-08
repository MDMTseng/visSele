// Peripheral device APIs (uInspMEGA / uInspESP32 / SLID / CNC) + their
// connection-state store — extracted from script.jsx's component closure
// (2026-08-16).
//
// Design decisions, in order of importance:
//
// 1. NO REDUX for link state. Device-link state is machine state, not UI
//    editing state: it needs no undo/dirty semantics, and pushing every 3s
//    PING through the root store made connection jitter a whole-tree
//    re-render event. The store here is a plain module object with the
//    useSyncExternalStore contract (subscribe/getSnapshot); components use
//    usePerifLink(id) and re-render only when THEIR device changes.
//    (Migration complete: consumers read usePerifLink/usePerifConn; the
//    legacy WS_* bridge and the ConnInfo reducer cases are gone.)
//
// 2. ONE file. The classes are coupled, stateful and share the base's
//    request/response machinery — splitting them into per-device files would
//    scatter that coupling, not remove it.
//
// 3. Dependency injection instead of the `comp` closure: the classes used to
//    capture the root React component to reach ACT_WS_SEND_BPG/CORE_ID.
//    initPerifModule({sendBPG, dispatch, getState}) severs that; the classes
//    are constructible (and testable) without mounting the app.
//
// 4. Reconnect backoff. The old watchdog retried a dead device every 3s
//    forever; consecutive failures now back off 3s -> 6s -> 12s -> 24s,
//    capped at 30s, reset on success. The PING cadence is unchanged.
//
// 5. A SUSPECT state with a face. The core has reported link health
//    (perif_pairing.link: suspect / tx_fail / dropped_no_channel — the
//    "machine is NOT sorting" counters) since 0338671f and no UI ever read
//    it. One central poll here feeds it into the link store for
//    PerifStatus.jsx to show.

import { useState, useEffect, useMemo } from 'react';
import { regroup as uinspRegroup, flatten as uinspFlatten } from '../uinspCfg';
import { GetObjElement, xstate_GetCurrentMainState } from 'UTIL/MISC_Util';
import * as UIAct from 'REDUX_STORE_SRC/actions/UIAct';
import { mkLog } from 'UTIL/logger';

const log = mkLog('perif.api');
const perifLog = mkLog('ui.uinsp2');

// ---- injected dependencies -------------------------------------------------

const deps = {
  sendBPG: null,   // (tl, prop, obj, bin, promiseCBs) -> void ; targets the CORE ws
  getState: null,  // Redux getState -- SLID's EM_STOP rules read UIData
};

export function initPerifModule(d) {
  deps.sendBPG = d.sendBPG;
  deps.getState = d.getState || (() => ({}));
  startLinkHealthPoll();
}

// ---- link-state store (useSyncExternalStore contract) ----------------------

// How often the PING watchdog ticks, how many unanswered ticks it tolerates,
// and how late a tick has to be before the silence is read as ours rather than
// the device's.
//
// The cadence and the tolerance are TWO knobs for one quantity -- how long the
// link may be silent before the host resets the board -- and they must be
// changed together. At 3000ms x 2 that was ~6 s. Pinging once a second with the
// same count of 2 would have cut it to ~2 s, which on a machine that stutters
// is not a faster diagnosis, it is a faster board reset. So the count carries
// the interval: 1000ms x 6, still ~6 s of real silence, sampled three times as
// often.
//
// A faster tick is worth having on its own: link health is fresher on screen,
// a recovered link is noticed sooner, and each individual starved tick costs
// less, because the starvation guard below judges ticks one at a time.
const PING_INTERVAL_MS = 1000;
const PING_UNANSWERED_MAX = 6;      // x PING_INTERVAL_MS = the real tolerance
// 1.5x is deliberately loose: a tick that is merely a bit late still counts,
// because a device that really has gone quiet must still be recovered.
const PING_STARVED_RATIO = 1.5;

// links[id] = { state: 'DISCONNECTED'|'CONNECTING'|'CONNECTED'|'SUSPECT',
//               connInfo, machineStatus, machineSetup, deviceState,
//               runningStat, linkHealth (core perif_pairing.link), ... }
//
// CONNECTED is not the same as USABLE, and two facts separate them:
//   pingSeen -- a PING has been ANSWERED since this connect. Until then all
//               that happened is the core opened a port; the device has not
//               said one word.
//   cfgSeen  -- the board's get_setup reply has arrived, so its configuration
//               is known. Only devices that keep their config on the board
//               publish this (uInspESP32); undefined means "not applicable".
// Both start false on every connect. The status bar paints CONNECTED-but-not-
// both as its own colour rather than green -- see _linkToConn in script.jsx.
let links = {};
const listeners = new Set();

function publish(id, patch) {
  const prev = links[id] || { state: 'DISCONNECTED' };
  links = { ...links, [id]: { ...prev, ...patch } };
  listeners.forEach((fn) => { try { fn(); } catch (e) { /* listener's problem */ } });
}

export function subscribePerifLinks(fn) { listeners.add(fn); return () => listeners.delete(fn); }
export function getPerifLinksSnapshot() { return links; }
export function getPerifLink(id) { return links[id]; }

// React hook: re-renders the caller only when THIS device's entry changes
// identity (publish() always replaces the entry object). React 16 has no
// useSyncExternalStore; the subscribe/setState pattern below is its manual
// equivalent (the re-subscribe on id + the immediate setSnap cover the gap
// between render and effect).
export function usePerifLink(id) {
  const [snap, setSnap] = useState(() => links[id]);
  useEffect(() => {
    const unsub = subscribePerifLinks(() => setSnap(links[id]));
    setSnap(links[id]);   // catch a publish that landed before this effect ran
    return unsub;
  }, [id]);
  return snap;
}

// Legacy-shaped view of a link, for consumers written against the old Redux
// ConnInfo.*_CONN_INFO objects ({type:"WS_CONNECTED", machineStatus, ...}).
// SUSPECT maps to WS_CONNECTED on purpose: every legacy gate is
// `type!=="WS_CONNECTED" -> hide the panel`, and a doubtful link is exactly
// when the operator needs the panel MOST -- the doubt is carried in the
// separate `suspect` flag (and drawn by PerifStatus), not by hiding things.
export function linkToLegacyConn(l) {
  if (!l || (l.state === 'DISCONNECTED' && l.connInfo === undefined)) return undefined;
  return {
    type: (l.state === 'CONNECTED' || l.state === 'SUSPECT') ? 'WS_CONNECTED' : 'WS_DISCONNECTED',
    suspect: l.state === 'SUSPECT',
    machineStatus: l.machineStatus,
    // Why the core would not open the link, when it said. Shown by the panel.
    refusal: l.refusal,
    machineSetup: l.machineSetup,
    deviceState: l.deviceState,
    runningStat: l.runningStat,
    default_pulse_hz: l.default_pulse_hz,
    result_count_rate_recent: l.result_count_rate_recent,
    linkHealth: l.linkHealth,
  };
}

export function usePerifConn(id) {
  // Memoized on the store snapshot: the raw version minted a FRESH object
  // every render, which turned any useEffect depending on this value into a
  // self-sustaining loop wherever the effect also setState()s -- MAINUI's
  // readiness effect did exactly that and spun at commit speed for the whole
  // duration of "camera reconnecting" on a uInsp machine. The link snapshot
  // object only changes identity on publish(), so this is the correct key.
  const link = usePerifLink(id);
  return useMemo(() => linkToLegacyConn(link), [link]);
}

// ---- API-object registry ---------------------------------------------------
// Replaces the ACT_WS_GET_OBJ round-trip through Redux for peripheral ids:
// the object is right here, synchronously.
const registry = {};
export function registerPerifAPI(id, api) { registry[id] = api; }
export function getPerifAPI(id) { return registry[id]; }
// Call-shape twin of dispatch(EV_WS_GET_OBJ(id, cb)) for mechanical migration:
// same paren count, synchronous.
export function perifGetObj(id, cb) { return cb(getPerifAPI(id)); }

// ---- central core-side link-health poll ------------------------------------
// One poller for the whole module (not one per widget): perif_pairing.link is
// global core state (there is one perifCH), so it lands on every registered
// link. 30s cadence: transitions are pushed by the core's perif-state
// doorbell (pgID 0xCA12 -> pokeLinkHealthNow below), so the poll is only a
// safety net for non-primary peers and older cores without the watcher.
let healthTimer = null;
// One in-flight query, ever (the pokeNow-fork lesson from the camera poll):
// a doorbell landing while a query is airborne is coalesced into pokePending
// and honoured when the reply arrives, never run in parallel.
let healthInFlight = false;
let healthPokePending = false;
// The last ceiling actually sent to the boards, and when. See the relay below.
let camFpsSent = 0;
let camFpsSentAt = 0;
// SHORTER THAN THE POLL THAT CARRIES IT. At 30000 against a 30000ms poll the
// comparison is a race with itself: a poll arriving on time fails
// `now - sent > 30000` by a millisecond, the heartbeat is skipped, and the next
// chance is another 30s away. Measured before this was noticed --
// cam_fps_age_s climbed past 30 to 43 and 50 with the relay silent, which looks
// exactly like a broken link and was a comparison against the wrong constant.
//
// 25s: every scheduled poll satisfies it, and three of them still fit inside
// the board's 90s staleness window.
const CAM_FPS_HEARTBEAT_MS = 25000;
function queryLinkHealthNow() {
  if (!deps.sendBPG) return;
  if (Object.keys(registry).length === 0) return;
  if (healthInFlight) { healthPokePending = true; return; }
  healthPokePending = false;
  healthInFlight = true;
  const done = () => {
    healthInFlight = false;
    if (healthPokePending) queryLinkHealthNow();
  };
  deps.sendBPG('GS', 0, { items: ['perif_pairing'] }, undefined, {
    resolve: (pkts) => {
      try {
        const gs = (pkts || []).find((p) => p.type === 'GS');
        const pair = gs && gs.data && gs.data.perif_pairing;

        // RELAY THE CAMERA'S CEILING TO THE BOARD.
        //
        // The board sizes its own admission cap from ResultingFrameRate when
        // gate.cam_mode is "auto", and it is the one quantity in that chain it
        // cannot measure: only the core can ask the camera. The core reports it
        // here; this forwards it. Keeping the forwarding in the UI keeps
        // peripheral-specific policy out of the core, which has no business
        // knowing what a board wants or in what units.
        //
        // This poll is the right carrier and not a new timer: it already runs
        // on a 30s cadence whenever any link is registered -- independent of
        // whether any panel is mounted -- and the value it needs is already in
        // the reply it is already making.
        //
        // Sent as a runtime FACT, not as a setting: cam_limit is transient
        // state with an age, and writing min_detect_sep_us instead would put a
        // measurement into the config the operator owns and could persist to
        // NVS. If this stops arriving the board falls back on its own; it is
        // not this relay's job to be reliable, only honest.
        // ON CHANGE, plus a heartbeat -- not on every poll.
        //
        // This shares the link that carries verdicts, and the machine's deadline
        // is made of their latency, so an unchanged value is traffic bought with
        // the thing being protected. The poll itself can now be prompt (the
        // camera doorbell pokes it) precisely BECAUSE sending is gated: checking
        // often and sending rarely costs the board nothing.
        //
        // The heartbeat is not optional. The board decides on its own when the
        // figure has gone stale, and it must be able to tell "the camera has not
        // changed" from "nobody is talking to me any more" -- without one, those
        // are the same silence.
        const fps = pair && pair.cam_fps_limit;
        if (fps > 0) {
          const mhz = Math.round(fps * 1000);
          const moved = !(camFpsSent > 0) || Math.abs(mhz - camFpsSent) > camFpsSent * 0.01;
          const due = Date.now() - camFpsSentAt > CAM_FPS_HEARTBEAT_MS;
          // A guard clause here would `return` out of the whole resolve
          // callback and take the link-health handling below with it -- on
          // every poll where the ceiling had NOT moved, which is almost all of
          // them. Scoped, not early-returned.
          if (moved || due) {
            camFpsSent = mhz;
            camFpsSentAt = Date.now();
            Object.keys(registry).forEach((id) => {
              const api = registry[id];
              if (!api || typeof api.send !== 'function') return;
            // No reply is expected or wanted: this shares the link that carries
            // verdicts, and the machine's deadline is made of their latency.
              try { api.send({ type: 'cam_limit', fps_mhz: mhz }, () => {}, () => {}); }
              catch (e) { /* a link mid-teardown is not an error worth raising */ }
            });
          }
        }

        const lk = pair && pair.link;
        if (!lk) return;
        Object.keys(registry).forEach((id) => {
          const cur = links[id];
          // Core-side suspect only demotes a link the module believes is up;
          // a link that is DISCONNECTED locally stays DISCONNECTED.
          const patch = { linkHealth: lk };
          if (cur && cur.state === 'CONNECTED' && lk.suspect) { patch.state = 'SUSPECT'; patch.suspectSrc = 'core'; }
          // Only promote a SUSPECT this poll itself demoted. The local PING
          // watchdog (suspectSrc 'local') holds SUSPECT while pings go
          // unanswered; promoting it here made the chip flap green/orange
          // during exactly the outage it exists to show.
          if (cur && cur.state === 'SUSPECT' && !lk.suspect && cur.suspectSrc !== 'local') { patch.state = 'CONNECTED'; patch.suspectSrc = null; }
          publish(id, patch);
        });
      } finally { done(); }
    },
    reject: () => { done(); },
  });
}
// The core's perif-state doorbell says "link summary changed, re-read NOW".
// Wired from WSDataDispatch (script.jsx), same as the camera doorbell.
export function pokeLinkHealthNow() { queryLinkHealthNow(); }
function startLinkHealthPoll() {
  if (healthTimer) return;
  healthTimer = setInterval(queryLinkHealthNow, 30000);
}

// ---- reconnect backoff -----------------------------------------------------
const BACKOFF_BASE_MS = 3000;
const BACKOFF_CAP_MS = 30000;

// ============================================================================
// Base class — request/response over the core's PD proxy, PING watchdog,
// setting-file sync. Moved verbatim from script.jsx except for: injected
// deps, publish() alongside the legacy dispatch, and the backoff.
// ============================================================================

export class Perif_API_Base {
  constructor(id, settingFilePath, pg_id_channel) {
    this.id = id;
    this.settingFilePath = settingFilePath;
    this.pg_id_channel = pg_id_channel;

    this.CONN_ID = undefined;
    this.connInfo = undefined;
    this.inReconnection = false;

    this.trackingWindow = {};
    this.idCounter = 10;
    this.PINGCount = 0;

    this.machineInfo = undefined;

    this._failN = 0;             // consecutive failed connects, drives backoff
    this._nextAttemptAt = 0;

    // Per instance, because the right tolerance depends on the machine this is
    // running on -- see _applyPingTuning.
    this._pingIntervalMs = PING_INTERVAL_MS;
    this._pingUnansweredMax = PING_UNANSWERED_MAX;

    this.checkReconnectionInterval = setInterval(() => this.checkReConnection(), 3000);
    this._armPingTimer();

    publish(this.id, { state: 'DISCONNECTED' });
  }

  // ---- subclass hooks ------------------------------------------------

  // uInspMEGA's get_setup reply carries no "ack" field, so the check cannot
  // be unconditional -- devices that do send one opt in and avoid storing a
  // nak as if it were settings.
  resyncRequiresAck() { return false; }

  // PING reply with the envelope fields already stripped.
  onPingStatus(machineStatus) {
    publish(this.id, { machineStatus });
  }

  onSetupFileLoaded(machInfo) {}
  onSetupFileSaved() {}
  onBeforeSetupPush() {}

  // ---- connection ----------------------------------------------------

  cleanUpTrackingWindow() {
    Object.keys(this.trackingWindow).forEach((key) => {
      const reject = this.trackingWindow[key].reject;
      if (reject !== undefined) reject('CONNECTION ERROR');
      delete this.trackingWindow[key];
    });
  }

  cleanUpConnection() { this.cleanUpTrackingWindow(); }

  connect(connInfo) {
    if (this.inReconnection == true) return false;

    // Nothing has been heard on this link yet, and the last connect's answer
    // says nothing about this one -- a reconnect exists precisely because the
    // previous link stopped working.
    this._pingSeen = false;
    publish(this.id, { state: 'CONNECTING', connInfo, pingSeen: false });
    this.connInfo = connInfo;
    this._applyPingTuning(connInfo);
    this.inReconnection = true;
    // Not every machine keeps its configuration on the host. See
    // loadSettingFileOnConnect.
    //
    // ONCE, not once per ATTEMPT. This ran before the port was even open, so a
    // device that is not there -- unplugged board, wrong COM port -- paid for a
    // full LD round trip to the core, a machineSetup publish and a set_setup
    // push on every retry, and checkReConnection retries every 3 s. The publish
    // is the expensive half: it re-renders every subscriber, which a profile
    // caught costing 127-161 ms of main thread per SECOND with the uInsp panel
    // mounted, whether or not anything had changed.
    //
    // Reading it once is enough, because the CONNECT branch below pushes
    // this.machineSetup with set_setup on every successful connect -- so a
    // machine that comes back still receives the host's settings, from cache.
    if (this.loadSettingFileOnConnect() && this.machineSetup === undefined) this.LoadFileToMachine();
    deps.sendBPG('PD', 0, { type: 'CONNECT', ...connInfo, _PGID_: this.pg_id_channel, _PGINFO_: { keep: true } }, undefined, {
      resolve: (stacked_pkts, action_channal) => {
        const PD = stacked_pkts.find((pkt) => pkt.type == 'PD');
        this.inReconnection = false;
        // A REFUSAL IS A REPLY, and this used to drop it on the floor.
        //
        // The core answers a CONNECT it will not honour with an SS carrying
        // ACK:false and the reason -- no PD at all. The block below only ever
        // looked for the PD, so a refusal took none of the failure path: no
        // _failN, no _nextAttemptAt, nothing published. checkReConnection
        // therefore retried every 3 s forever, the backoff never engaged, and
        // the panel showed a plain 未連線 while the core repeated the reason
        // into the log a thousand times.
        if (PD === undefined) {
          const SS = stacked_pkts.find((pkt) => pkt.type == 'SS');
          const why = (SS && SS.data && SS.data.errMsg) || '';
          this.CONN_ID = undefined;
          this.cleanUpConnection();
          this._failN++;
          this._nextAttemptAt = Date.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, this._failN - 1));
          // The reason goes to the panel, which is where somebody is looking.
          publish(this.id, { state: 'DISCONNECTED', refusal: why || undefined });
          return;
        }
        if (PD !== undefined) {
          const PD_data = PD.data;
          switch (PD_data.type) {
            case 'MESSAGE': {
              const msg = PD_data.msg;
              const msg_id = msg !== undefined ? msg.id : undefined;
              const trwin = this.trackingWindow[msg_id];
              if (trwin !== undefined) {
                if (trwin.resolve !== undefined) trwin.resolve(msg);
                delete this.trackingWindow[msg_id];
              }
            }
              break;
            case 'DISCONNECT':
              this.CONN_ID = undefined;
              this.cleanUpConnection();
              this._failN++;
              this._nextAttemptAt = Date.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, this._failN - 1));
              publish(this.id, { state: 'DISCONNECTED' });
              break;
            case 'CONNECT':
              this.CONN_ID = PD_data.CONN_ID;
              this._failN = 0;
              this._nextAttemptAt = 0;
              // WHAT SUCCEEDED HERE IS THE CORE OPENING THE PORT, not the
              // device answering. When this reconnect is the watchdog's last
              // resort after a silent device, saying CONNECTED puts the status
              // bar back to green on the strength of a port open -- and the
              // device is still silent. Stay SUSPECT until a PING is answered;
              // the recovery branch in _sendPing publishes CONNECTED then.
              // Untouched for every other reason to connect (flag unset).
              // refusal cleared explicitly: publish() merges, so the last
              // refusal would otherwise outlive the connect that disproved it.
              publish(this.id, this._reconnectAfterSilence
                ? { state: 'SUSPECT', suspectSrc: 'local', CONN_ID: this.CONN_ID, refusal: undefined }
                : { state: 'CONNECTED', CONN_ID: this.CONN_ID, refusal: undefined });

              if (this.machineSetup !== undefined) {
                this.onBeforeSetupPush();
                this.send({ type: 'set_setup', ...this.machineSetup },
                  (ret) => { this.machineSetupReSync(); }, (e) => console.log(e));
              } else {
                this.machineSetupReSync();
              }
              break;
          }
        }
      },
      reject: (e) => {
        this.CONN_ID = undefined;
        this.inReconnection = false;
        this.cleanUpConnection();
        this._failN++;
        this._nextAttemptAt = Date.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * Math.pow(2, this._failN - 1));
        publish(this.id, { state: 'DISCONNECTED' });
      },
    });
  }

  checkReConnection() {
    if (this.connInfo === undefined || this.CONN_ID !== undefined || this.inReconnection == true) return;
    if (Date.now() < this._nextAttemptAt) return;   // backing off
    this.connect(this.connInfo);
  }

  // ---- setting file ----------------------------------------------------

  saveMachineSetupIntoFile(filename = this.settingFilePath) {
    deps.sendBPG('SV', 0,
      { filename },
      new TextEncoder().encode(JSON.stringify(this.machineSetup, null, 4)),
      {
        resolve: (res) => { this.onSetupFileSaved(); },
        reject: (res) => {},
      });
  }

  // Does connect() push the host-side settings file INTO the machine?
  //
  // LoadFileToMachine is not a read: it ends in machineSetupUpdate(...,true)
  // -> set_setup, so the file becomes the machine's configuration. That is
  // right for a device whose settings live on the host, and wrong for one
  // that owns its own -- which is why it is a question and not a constant.
  loadSettingFileOnConnect() { return true; }

  LoadFileToMachine(filename = this.settingFilePath) {
    new Promise((resolve, reject) => {
      log.info('LoadSettingToMachine step2');
      deps.sendBPG('LD', 0, { filename }, undefined, { resolve, reject });
      setTimeout(() => reject('Timeout'), 1000);
    }).then((pkts) => {
      log.info('LoadSettingToMachine>> step3', pkts);
      if (pkts[0].type != 'FL') return;
      const machInfo = pkts[0].data;
      this.machineSetupUpdate(machInfo, true);
      this.onSetupFileLoaded(machInfo);
      // AND THEN ASK THE BOARD WHAT IT ACTUALLY HAS.
      //
      // This is fired before the CONNECT round trip and resolves whenever the
      // core answers, so it RACED the resync that CONNECT performs. Both
      // replace machineSetup outright, and when the file landed second the
      // panel ended up displaying the host's FILE under the heading 板端設定
      // -- including, in the case that exposed this, a document written before
      // the firmware reported its pin numbers, so a board that had just been
      // flashed still showed "舊韌體不回報腳位".
      //
      // Resyncing here makes the order stop mattering: whoever lands last, the
      // last word is a get_setup, and what is shown is what the board says.
      // The file is still pushed -- machineSetupUpdate above sends it -- which
      // is the half of this that was always right.
      this.machineSetupReSync();
    }).catch((err) => {
      log.info('LoadSettingToMachine>> step3-error', err);
    });
  }

  // ---- machine setup ---------------------------------------------------

  machineSetupUpdate(newMachineInfo, doReplace = false) {
    const next = doReplace == true ? newMachineInfo : { ...this.machineSetup, ...newMachineInfo };
    // A publish that carries the same settings as the last one still re-renders
    // everything subscribed to them. Loading the file on a reconnect produced
    // exactly that, and the panel is not cheap to draw.
    let changed = true;
    try { changed = JSON.stringify(next) !== JSON.stringify(this.machineSetup); } catch (_) {}
    this.machineSetup = next;
    if (changed) publish(this.id, { machineSetup: this.machineSetup });
    this.send(uinspRegroup({ type: 'set_setup', ...newMachineInfo }),
      (ret) => {
        // A REFUSED WRITE USED TO LOOK EXACTLY LIKE A SUCCESSFUL ONE.
        //
        // set_setup refuses a WHOLE document containing a key the firmware does
        // not know, and names the offenders back -- deliberately, because "an
        // unrecognised key is a caller that believes something false about the
        // machine". This threw that away under `//HACK: just assume it will
        // work`, so the setting silently did not apply and the panel went on
        // showing the old value as though nothing had been asked.
        //
        // Three separate hours went into that failure this week: a board on
        // older firmware refusing gate.proc_capacity_pct (hunted as "the
        // backstop must be overriding it"), nomatch_stop_after unsettable for
        // weeks because it was missing from the schema, and a whole-config
        // restore refused for the same reason. Every one of them presented as
        // "the number does not change" with nothing anywhere saying why.
        //
        // The device already says why. This just stops discarding it.
        if (ret && ret.ack === false) {
          const why = ret.unknown
            ? `這個韌體不認得 ${ret.unknown}（需要更新韌體）`
            : (ret.err || 'set_setup 被裝置拒絕');
          log.error('[machine-setup] set_setup REFUSED', ret);
          // Published rather than thrown: the caller is usually a button that
          // has already returned, and the panel is where a person is looking.
          publish(this.id, { setupError: { why, at: Date.now(), sent: newMachineInfo } });
          return;
        }
        log.debug('[machine-setup] set_setup ack', ret);
        publish(this.id, { setupError: null });
      }, (e) => {
        log.warn('[machine-setup] set_setup failed', e);
        publish(this.id, { setupError: { why: String(e && e.message || e), at: Date.now(),
                                         sent: newMachineInfo } });
      });
  }

  // RETURNS A PROMISE that settles when the reply has been APPLIED, not when
  // the question was asked.
  //
  // It used to return undefined, so `.then(...)` after it ran immediately. A
  // caller that had just changed the board's config, asked for a resync and
  // then rebuilt its editing buffer got the buffer rebuilt from the values it
  // already had -- and the fresh ones landed a moment later with nobody left
  // to adopt them. Pressing the button twice worked, because the second press
  // rebuilt from what the first one had eventually fetched.
  //
  // Existing callers ignore the return value and are unaffected.
  machineSetupReSync() {
    log.debug('[machine-setup] resync request');
    return new Promise((resolve) => {
    this.send({ type: 'get_setup' },
      (ret) => {
        if (this.resyncRequiresAck() && ret['ack'] != true) {
          log.warn('[machine-setup] get_setup nak', ret);
          resolve(null);
          return;
        }
        delete ret['type'];
        delete ret['id'];
        delete ret['st'];
        delete ret['ack'];
        // Flatten before anything downstream looks at it: SETTABLE_KEYS is a
        // list of flat names, so a grouped reply matched none of them and the
        // entire configuration was filed as read-only device state.
        // NOT `this.machineSetup = ...` first.
        //
        // machineSetupUpdate decides whether to publish by comparing the new
        // document against this.machineSetup. Assigning it HERE made that a
        // comparison of the object with ITSELF -- always equal, never
        // published. So every get_setup reply was read correctly and then
        // thrown away before it reached a screen, and the panel went on
        // showing whatever was last published: the settings FILE.
        //
        // That is why a SLID board flashed with firmware that reports its pin
        // numbers still showed 舊韌體不回報腳位, and why adding a resync at
        // the end of the file load did not help -- the extra read was just as
        // silent as the others.
        this.machineSetupUpdate(uinspFlatten(ret), true);
        resolve(this.machineSetup);
      }, (e) => { console.log(e); resolve(null); });
    });
  }

  getMachineSetup() { return this.machineSetup; }

  // ---- request / response ---------------------------------------------

  findAvailableID() {
    let id = this.idCounter;
    while (this.trackingWindow[id] !== undefined) {
      this.idCounter++;
      if (this.idCounter > 999999) this.idCounter = 0;
      id = this.idCounter;
    }
    return id;
  }

  send(data, resolve, reject) {
    // reject is optional -- triggerPing() and machineSetupReSync() both call
    // send() with a resolve only. Invoking it unguarded turns a failed send
    // into a TypeError thrown OUT of send(), which unwinds the caller instead
    // of reporting the failure: from the CONNECT handler that means the rest
    // of the connect sequence silently does not run. Fail the send; never
    // break the caller.
    const fail = (why) => {
      if (typeof reject === 'function') reject(why);
      else log.warn('[perif] send dropped:', data && data.type, why);
    };
    if (this.CONN_ID === undefined) { fail('CONN ID is not set'); return; }

    if (data.id !== undefined) {
      // RETURN on collision. This reported the clash and then fell through to
      // overwrite trackingWindow[id] two lines down -- so the request already
      // in flight lost its callbacks permanently (it can never settle), and
      // the reply that eventually arrives for the OLD request resolves the NEW
      // caller with the wrong payload. A wrong answer delivered confidently is
      // worse than the error this already knew how to report.
      if (this.trackingWindow[data.id] !== undefined) { fail(`ID ${data.id} collision`); return; }
    } else {
      data.id = this.findAvailableID();
    }
    this.trackingWindow[data.id] = { resolve, reject };

    deps.sendBPG('PD', 0, { msg: data, CONN_ID: this.CONN_ID, type: 'MESSAGE' }, undefined, {
      resolve: (d) => d,
      reject: (d) => console.log(d),
    });
  }

  // Promise flavour of send(), for the command helpers subclasses add.
  //
  // With a deadline, because nothing else provides one. A reply that never
  // arrives -- a dropped PD, a device that ignored a command it did not
  // recognise, a link that went away between send and answer -- left the
  // promise pending forever and its entry in trackingWindow with it. Every
  // caller downstream (import, save-to-NVS, get_setup) then hangs on a spinner
  // with no error, and findAvailableID walks past the leaked id for the rest
  // of the session. Only diagnoseComm ever guarded itself.
  //
  // 15s: the slowest legitimate reply measured on the bench is get_setup at
  // ~1.3kB / 63ms, and save_setup writes flash. This is a stuck-detector, not
  // a latency budget -- it should never fire on a healthy link.
  sendP(data, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      let done = false;
      const t = setTimeout(() => {
        if (done) return;
        done = true;
        // Release the slot as well as the caller. Leaving it occupied is what
        // makes one timeout cost an id for the whole session.
        if (data && data.id !== undefined) delete this.trackingWindow[data.id];
        reject(`no reply to ${data && data.type} in ${timeoutMs}ms`);
      }, timeoutMs);
      const settle = (fn) => (v) => { if (done) return; done = true; clearTimeout(t); fn(v); };
      this.send(data, settle(resolve), settle(reject));
    });
  }

  // WHICH BUILD IS ON THE CHIP -- on the BASE, because it is not one board's
  // question.
  //
  // It lived on uInsp_ESP32_API, so SLID_API (GenPerif_API -> Perif_API_Base)
  // did not have it at all: the SLID panel asked and got
  // "getFwVersion unavailable on this peripheral" from a board whose firmware
  // answers the command perfectly well. Every peripheral that can be flashed
  // can be asked what was flashed onto it; a board that does not know the
  // command simply does not answer, which the callers already treat as "too
  // old to say".
  //
  // git hash and build time are stamped at compile time by tools/fw_version.py
  // in the board's own project (Peripheral/uInspESP32/, and since 2026-12-08
  // Peripheral/slideInsp_ESP32/).
  //
  // Not the older get_version: that answers on the protocol layer with a
  // hand-maintained "0.0.1" and identifies the WIRE FORMAT, not the image.
  //
  // timeoutMs is worth passing when the answer may legitimately never come:
  // the default 15s is right for a command that should work, and far too long
  // to leave a panel blank while deciding a board is simply too old to answer.
  getFwVersion(timeoutMs) { return this.sendP({ type: 'get_fw_version' }, timeoutMs); }

  // ---- PING watchdog ---------------------------------------------------

  _armPingTimer() {
    if (this.runPINGInterval !== undefined) clearInterval(this.runPINGInterval);
    this.runPINGInterval = setInterval(() => this._sendPing(), this._pingIntervalMs);
  }

  // Both knobs, from the peripheral's own block in machine_setting.json:
  //
  //   "uInspESP32_peripheral_conn_info": {
  //     "uart_name": "COM3", ...,
  //     "ping_interval_ms": 1000,       // how often to ask
  //     "ping_unanswered_max": 6        // how many silent ticks before acting
  //   }
  //
  // They belong to the MACHINE, not to the code: a fanless 2-core tablet
  // running the core and the UI together needs a longer rope than a bench PC,
  // and the alternative to a setting is editing a constant and rebuilding for
  // one site. The product of the two is what matters -- how long the link may
  // be silent before the host resets the board -- so the log prints it.
  //
  // Clamped, because these arrive from a file someone edits by hand: a ping
  // every 10 ms would flood the serial link, and a tolerance of 0 would reset
  // the board on the first missed reply.
  _applyPingTuning(connInfo) {
    const clamp = (v, lo, hi, dflt) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : dflt;
    };
    const iv = clamp((connInfo || {}).ping_interval_ms, 200, 30000, PING_INTERVAL_MS);
    const mx = clamp((connInfo || {}).ping_unanswered_max, 1, 100, PING_UNANSWERED_MAX);
    if (iv === this._pingIntervalMs && mx === this._pingUnansweredMax) return;
    this._pingIntervalMs = iv;
    this._pingUnansweredMax = mx;
    perifLog.info('[link] ping watchdog ' + iv + 'ms x ' + mx
      + ' = ' + (iv * mx / 1000).toFixed(1) + 's of silence before the link is reset');
    this._armPingTimer();
  }

  // The watchdog runs on the renderer's main thread -- the same thread that
  // can be starved. When it is, this timer fires late and its replies sit
  // unprocessed, so the watchdog reads its OWN starvation as the device having
  // gone silent, and escalates: SUSPECT, RESYNC, then a reconnect that reopens
  // the port, toggles DTR, and hard-resets the board. The board comes back, the
  // thread is still starved, and it happens again. Observed on a fresh PC whose
  // renderer was blocked 750 ms out of every second (no GPU driver, software
  // rasterisation): a link that flapped continuously while the wire was fine.
  //
  // A watchdog that cannot tell "no reply" from "I was not running" will blame
  // the peer for its own fault. So measure the tick's own lateness -- this
  // timer knows how far apart its ticks are supposed to be -- and when it was
  // starved, ping without counting it against the device.
  _pingTickStarved() {
    const now = Date.now();
    const prev = this._lastPingTickAt;
    this._lastPingTickAt = now;
    if (prev === undefined) return false;
    const gap = now - prev;
    if (gap < this._pingIntervalMs * PING_STARVED_RATIO) return false;
    perifLog.warn('[link] ping watchdog tick ' + gap + 'ms apart (expected '
      + this._pingIntervalMs + 'ms) -- the main thread was blocked, not the device. '
      + 'Not counting this as an unanswered PING.');
    return true;
  }

  _sendPing(starvationChecked = false) {
    if (this.CONN_ID === undefined) return;

    // Ping anyway -- exercising the link is free and a reply clears PINGCount.
    // What must not happen is escalating toward a board reset on the strength
    // of silence we were never awake to hear.
    if (!starvationChecked && this._pingTickStarved()) { this.triggerPing(); return; }

    if (this.PINGCount >= this._pingUnansweredMax) {
      //time to disconnect
      this.PINGCount = 0;
      publish(this.id, { state: 'SUSPECT', suspectSrc: 'local' });   // face first, then reconnect
      this.connect(this.connInfo);
      return;
    }
    this.PINGCount++;
    this.triggerPing();
  }

  triggerPing() {
    this.send({ type: 'PING' }, (ret) => {
      delete ret['type'];
      delete ret['id'];
      delete ret['st'];
      this.onPingStatus({ ...ret });
      this.PINGCount = 0;
      // A REPLY, counted. PINGCount is not evidence of one: the ESP32
      // override's RESYNC path zeroes it deliberately to buy the link another
      // cycle, so "PINGCount === 0" also means "we just gave up and escalated".
      // Reading that as health is how a dead link kept repainting itself green.
      this._pingReplies = (this._pingReplies || 0) + 1;
      // THE FIRST WORD FROM THE DEVICE since this connect. Published as a
      // transition, not on every reply -- a publish per second would re-render
      // every link consumer for a fact that changes once.
      if (this._pingSeen !== true) { this._pingSeen = true; publish(this.id, { pingSeen: true }); }
    }, (errorInfo) => console.log(errorInfo));
  }

  // Round-trip latency probe for the peripheral link: WebUI -> core PD packet
  // -> perifCH serial -> device -> reply -> back. Sends `count` SEQUENTIAL
  // PINGs (same transport a light/PIN_CONF command takes) and times each
  // resolve, then reports min/avg/p95/max + per-sample list via onUpdate.
  // Drives the WebUI "通訊診斷" button so field comm-delay can be measured.
  diagnoseComm(count, onUpdate) {
    count = count || 20;
    onUpdate = onUpdate || (() => {});
    const self = this;
    let samples = [], fails = 0, i = 0, startedAt = new Date().getTime();
    function finish() {
      const sorted = [...samples].sort((a, b) => a - b);
      const sum = samples.reduce((a, b) => a + b, 0);
      onUpdate({
        done: true, total: count, n: samples.length, fails,
        min: sorted.length ? sorted[0] : null,
        max: sorted.length ? sorted[sorted.length - 1] : null,
        avg: samples.length ? Math.round(sum / samples.length) : null,
        p95: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null,
        elapsed: new Date().getTime() - startedAt,
        samples,
      });
    }
    function next() {
      if (i >= count || self.CONN_ID === undefined) { finish(); return; }
      i++;
      const t0 = new Date().getTime(); let settled = false;
      const to = setTimeout(() => {
        if (settled) return; settled = true; fails++;
        onUpdate({ done: false, i, total: count, last: null, timeout: true }); next();
      }, 3000);
      self.send({ type: 'PING' }, () => {
        if (settled) return; settled = true; clearTimeout(to);
        samples.push(new Date().getTime() - t0);
        onUpdate({ done: false, i, total: count, last: samples[samples.length - 1] });
        next();
      }, (e) => {
        if (settled) return; settled = true; clearTimeout(to); fails++;
        onUpdate({ done: false, i, total: count, last: null, error: String(e) });
        next();
      });
    }
    next();
  }
}

// ============================================================================
// uInspMEGA (Arduino MEGA + W5500). Speaks pulse_hz / res_count and reports
// sorting throughput derived from successive PING replies.
// ============================================================================

export class uInsp_API extends Perif_API_Base {
  constructor(id, pg_id_channel = 10024) {
    super(id, 'data/uInspSetting.json', pg_id_channel);

    this.pre_res_count = undefined;
    this.res_count_start_time = undefined;
    this.res_count_pre_time = undefined;
    this.res_count_rate_overall = undefined;
    this.res_count_rate_recent = undefined;
  }

  onSetupFileLoaded(machInfo) {
    this.default_pulse_hz = machInfo.pulse_hz;
    publish(this.id, { default_pulse_hz: this.default_pulse_hz });
  }

  onSetupFileSaved() {
    publish(this.id, { default_pulse_hz: this.machineSetup.pulse_hz });
  }

  onBeforeSetupPush() {
    publish(this.id, { default_pulse_hz: this.default_pulse_hz });
  }

  onPingStatus(machineStatus) {
    const res_count = machineStatus.res_count || { OK: 0, NG: 0, NA: 0 };

    const currentTime_ms = new Date().getTime();
    if (this.pre_res_count !== undefined) {
      if (this.pre_res_count.OK <= res_count.OK &&
        this.pre_res_count.NG <= res_count.NG &&
        this.pre_res_count.NA <= res_count.NA &&
        this.res_count_pre_time !== undefined &&
        this.res_count_start_time !== undefined) {
        const period_s = (currentTime_ms - this.res_count_pre_time) / 1000;
        const period_overall_s = (currentTime_ms - this.res_count_start_time) / 1000;
        const period_pre_s = period_overall_s - period_s;
        const OK_rate = (res_count.OK - this.pre_res_count.OK) / period_s;
        const NG_rate = (res_count.NG - this.pre_res_count.NG) / period_s;
        const NA_rate = (res_count.NA - this.pre_res_count.NA) / period_s;
        this.res_count_rate_overall = {
          OK: (this.res_count_rate_overall.OK * period_pre_s + OK_rate * period_s) / period_overall_s,
          NG: (this.res_count_rate_overall.NG * period_pre_s + NG_rate * period_s) / period_overall_s,
          NA: (this.res_count_rate_overall.NA * period_pre_s + NA_rate * period_s) / period_overall_s,
        };

        const maxRange = 20;
        const offset = 1;
        const alpha = period_s > maxRange ? 1 : ((period_s + offset) / (maxRange + offset));
        this.res_count_rate_recent = {
          OK: (this.res_count_rate_recent.OK * (1 - alpha) + OK_rate * alpha),
          NG: (this.res_count_rate_recent.NG * (1 - alpha) + NG_rate * alpha),
          NA: (this.res_count_rate_recent.NA * (1 - alpha) + NA_rate * alpha),
        };
        this.res_count_pre_time = currentTime_ms;
        this.pre_res_count = { ...res_count };
      } else {
        this.pre_res_count = undefined;
      }
    }

    if (this.pre_res_count === undefined) {
      this.pre_res_count = { ...res_count };
      this.res_count_start_time =
      this.res_count_pre_time = currentTime_ms;

      this.res_count_rate_overall = { OK: 0, NG: 0, NA: 0 };
      this.res_count_rate_recent = { OK: 0, NG: 0, NA: 0 };
    }

    publish(this.id, { machineStatus, result_count_rate_recent: this.res_count_rate_recent });
  }
}

// ============================================================================
// uInspESP32 (Peripheral/uInspESP32). Distinct protocol from uInspMEGA:
// plateFreq rather than pulse_hz, stage_pulse_offset for the per-machine
// camera/light/selector timing, and an explicit inspection-mode state
// machine. get_setup answers with ack, so the resync check is worth having.
// ============================================================================

// Consecutive RESET attempts before falling back to a port reopen. Two is
// enough for a one-off line glitch; more would just delay the real recovery
// when the device is genuinely gone (unplugged, crashed, powered down).
const LINK_RESYNC_MAX = 2;

export class uInspESP32_API extends Perif_API_Base {
  constructor(id, settingFilePath = 'data/uInspESP32Setting.json', pg_id_channel = 10027) {
    super(id, settingFilePath, pg_id_channel);
    this.runningStat = undefined;
    this.deviceState = {};
    this.cfg = {};
    this._resyncTries = 0;
    this._linkResyncTries = 0;
  }

  // The v2 board owns its configuration in NVS -- reading is free, writing
  // is not (see the note at the top of uInspESP32_UI.jsx). So connect()
  // must NOT push a host-side file into it.
  //
  // data/uInspESP32Setting.json has never existed on this machine, so every
  // connect logged "Cannot read file from: data/uInspESP32Setting.json" and
  // the push failed harmlessly. That failure was the only thing preventing
  // it: had the file been created -- the obvious "fix" for the log spam --
  // each connect would have overwritten the board's live NVS config with
  // whatever the host file happened to hold. That is the io_on_level wipe,
  // and on an active-low machine it inverts every output.
  //
  // The board is the source of truth. get_setup already syncs the host copy
  // from it, and the operator writes back deliberately via 存入 NVS.
  loadSettingFileOnConnect() { return false; }

  resyncRequiresAck() { return true; }

  // Ignore the real gate sensor while phantom pulses still register.
  // Lets a calibration pulse be fired into a clean lane -- no real part can
  // land in the middle of the measurement. Parts are not lost; they ride
  // round again.
  setGateDisable(on) { return this.sendP({ type: 'set_gate_disable', on: !!on }); }
  trigPhantomPulse() { return this.sendP({ type: 'trig_phantom_pulse' }); }

  // QA/bring-up: flip the frame<->object pairing algorithm at runtime.
  setPairingMode(mode) {
    deps.sendBPG('PD', 0, { type: 'PAIRING_MODE', mode, CONN_ID: this.CONN_ID },
      undefined, { resolve: (d) => d, reject: (d) => d });
  }

  // Try to un-wedge the serial link before resorting to reopening the port.
  //
  // The base watchdog reconnects after two unanswered PINGs, and reconnect
  // reopens the port, and opening the port toggles DTR, which hard-resets
  // the ESP32. So one corrupted byte on the wire costs a board reset, every
  // object in flight, and the whole run. Observed exactly that: a bad frame,
  // two silent PINGs, channel torn down 9s later, run over at 196 parts.
  //
  // The device parser leaves its framing-error state on one thing only --
  // the RESET_PACKET byte sequence -- which is why a reconnect works: it
  // sends RESET on the way up. The core can send that alone, without
  // touching the port, so try that first and give the link a cycle to come
  // back. Only if it stays silent is the expensive reset justified.
  _sendPing() {
    if (this.CONN_ID === undefined) return;

    // Before anything escalates -- this override's RESYNC path costs a board
    // reset two ticks later. See _pingTickStarved.
    if (this._pingTickStarved()) { this.triggerPing(); return; }

    if (this.PINGCount >= this._pingUnansweredMax) {
      if (this._linkResyncTries < LINK_RESYNC_MAX) {
        this._linkResyncTries++;
        perifLog.warn('[link] PING unanswered -- trying RESET before reconnect',
          { attempt: this._linkResyncTries, max: LINK_RESYNC_MAX });
        publish(this.id, { state: 'SUSPECT', suspectSrc: 'local' });
        deps.sendBPG('PD', 0, { type: 'RESYNC', CONN_ID: this.CONN_ID },
          undefined, { resolve: (d) => d, reject: (d) => d });
        // Mark where the reply counter stood, so the recovery branch below can
        // ask "has one arrived SINCE" instead of trusting the counter this very
        // line is about to falsify.
        this._pingReplyMark = this._pingReplies || 0;
        this.PINGCount = 0;      // give the link one more cycle to answer
        this.triggerPing();
        return;
      }
      perifLog.error('[link] RESET did not recover the link -- reconnecting '
        + '(this resets the board and ends the run)');
      this._linkResyncTries = 0;
      this._reconnectAfterSilence = true;
    } else if (this.PINGCount === 0 && (this._pingReplies || 0) > (this._pingReplyMark || 0)) {
      // A REPLY has arrived since the last escalation -- that, and only that,
      // is the link being healthy again.
      //
      // The condition used to be `PINGCount === 0` alone, and the RESYNC branch
      // above sets PINGCount = 0 itself. So against a device that had genuinely
      // stopped talking the sequence was: six silent ticks -> SUSPECT + RESYNC
      // + counter zeroed -> next tick reads the zero as health and publishes
      // CONNECTED. The status-bar icon was red for one tick in every seven,
      // which on screen is never. Worse, the same branch zeroed
      // _linkResyncTries, so LINK_RESYNC_MAX was unreachable and the link sat
      // in a RESYNC-every-7s loop that could not escalate to a reconnect.
      this._linkResyncTries = 0;
      this._reconnectAfterSilence = false;
      if ((links[this.id] || {}).state === 'SUSPECT' && !((links[this.id] || {}).linkHealth || {}).suspect)
        publish(this.id, { state: 'CONNECTED', suspectSrc: null });
    }

    super._sendPing(true);   // starvation already checked for this tick
  }

  // Opening the serial port toggles DTR, which hard-resets the ESP32 -- see
  // the full account in the original script.jsx comment. Retry the config
  // resync until it actually arrives instead of trusting the first attempt.
  //
  // It used to stop after 10 tries at 1 s and never ask again -- and giving up
  // is not a neutral act: without cfg the panel reports "compile defaults" for
  // a board whose NVS is perfectly intact, and the operator goes looking at the
  // hardware. That happened. On a machine whose renderer was blocked for 153
  // SECONDS in one stretch (a fresh PC with no GPU driver, software-rasterising
  // full-resolution frames), all ten timers burned inside the freeze, the board
  // never got a question it could answer in time, and the config stayed empty
  // for the rest of the session.
  //
  // So: never give up while the link is up. The cost of asking is one small
  // packet; the cost of not asking is a machine nobody can configure. Fast at
  // first, because the usual case is a board still booting after the DTR reset,
  // then backed off to a heartbeat so a genuinely mute device is not spammed.
  static RESYNC_RETRY_MS = 1000;
  static RESYNC_FAST_TRIES = 10;      // 1 s apart -- covers the boot after reset
  static RESYNC_SLOW_MS = 5000;       // then keep asking, quietly, forever

  machineSetupReSync() {
    this._resyncTries = 0;
    this._resyncKick();
  }

  // A get_setup that always goes out, whatever the panel already holds.
  //
  // machineSetupReSync above is a "keep asking until we have one" loop and its
  // first act is to stop when cfg is non-empty -- correct for its job, useless
  // for a REFRESH. A caller that had just made the board change its own config
  // (restore_setup) asked for a resync, got that early return, and redrew the
  // table from the values it already had: the board was right, the screen was
  // stale, and only a page reload showed it.
  //
  // Straight to the base's send, so there is one implementation of "ask and
  // apply" and this is only about whether the question is asked.
  refreshSetup() {
    log.debug('[machine-setup] forced refresh');
    return super.machineSetupReSync();
  }

  _resyncKick() {
    if (Object.keys(this.cfg || {}).length > 0) {
      if (this._resyncTries > 0) {
        log.info('[uInspESP32] config resync arrived after', this._resyncTries, 'tries');
        this._resyncTries = 0;
      }
      // Published unconditionally, including on the first kick that finds a
      // cached cfg: cfgSeen is what the status bar reads, and leaving it unset
      // on the one path that succeeds immediately would strand the icon.
      publish(this.id, { cfgResyncTries: 0, cfgSeen: true });
      return;                                  // got it, stop
    }
    if (this.CONN_ID === undefined) return;    // a reconnect will restart this

    this._resyncTries++;
    // Published so the panel can say "not read yet, N tries" instead of
    // claiming the board is running compile defaults -- which is a different
    // fact, and the one that sends someone to the wrong place.
    publish(this.id, { cfgResyncTries: this._resyncTries, cfgSeen: false });
    if (this._resyncTries === uInspESP32_API.RESYNC_FAST_TRIES) {
      log.warn('[uInspESP32] config resync still empty after',
               this._resyncTries, 'tries -- backing off, still trying');
    }
    super.machineSetupReSync();
    const wait = this._resyncTries >= uInspESP32_API.RESYNC_FAST_TRIES
      ? uInspESP32_API.RESYNC_SLOW_MS
      : uInspESP32_API.RESYNC_RETRY_MS;
    setTimeout(() => this._resyncKick(), wait);
  }

  // Everything the firmware's set_setup handler actually consumes
  // (LegacyFirmware.cpp, the JSON_SETIF_ABLE block). Anything else in a
  // get_setup reply is read-only runtime state.
  static SETTABLE_KEYS = [
    'plate_freq', 'plate_accel', 'speed_band_pct', 'min_detect_sep_us',
    'pulse_min_width', 'pulse_max_width',
    'gate_debounce_rise', 'gate_debounce_fall',
    // The gate's distance rejection. It was mapped in uinspCfg but missing
    // here, so the panel could display it and never write it.
    'min_detect_dist_um',
    // The second admission layer: a floor on the low-pass filtered interval
    // between admitted parts, set by what the HOST can keep up with rather than
    // by what the camera can deliver. 0 disables it.
    // The simple face: a mode and a rate in parts/second. The device resolves
    // them into the interval keys below, which stay settable for backups and
    // for the two advanced knobs no panel exposes.
    'gate_cam_mode', 'gate_cam_margin_pct',
    'gate_proc_mode', 'gate_proc_rate_hz', 'gate_proc_capacity_pct',
    'gate_proc_sep_us', 'gate_proc_iir_shift',
    'stepper_en_active', 'stepper_dir',
    'unanswered_stop_after',
    // The report-side twin of unanswered_stop_after. Settable on the device
    // since the K_SKIP schema was corrected -- get_setup had always emitted it.
    'nomatch_stop_after',
    'host_timeout_ms', 'pulses_per_rev', 'plate_diameter_mm',
    'stage_pulse_offset', 'io_on_level',
    // Per-station widths in MICROSECONDS -- the device converts to ticks
    // against its own plate_freq, so a recipe survives a speed change.
    'stage_pulse_width_us',
    // Window CENTRES in ticks. 0 = that station keeps the forward-only
    // shape, where the offset is the window's start.
    'stage_pulse_center',
    // Calibration trigger pulse width, us.
    'cal_pulse_us',
    // The camera clock: match window and the recal/drift settings.
    'cam_match_window_us', 'cam_recal_idle_ms', 'cam_drift_comp',
    // The match window expressed as what it actually is -- a position
    // tolerance. Settable on the device since 2026-08-11.
    'cam_match_tolerance_mm',
    'report_match_ts',   // report_match_pcnt removed 2026-08-18 (firmware)
    // skip_policy_mode replaced auto_rate + unanswered_policy (2026-08-08).
    'skip_policy_mode',
    // machine_id is NOT here: the firmware derives it from the chip's eFuse
    // MAC and refuses to set it, so it cannot travel in an export. CAM*_Tags
    // are gone with it -- cameras are identified by their position (CAM1 /
    // CAM2), and a per-machine label nobody sets is a field that only ever
    // copied itself onto the wrong machine. Both are still REPORTED by
    // get_setup and land in deviceState for display.
    'persist',
  ];

  // This board owns its own configuration -- the sync is READ-ONLY: values
  // are stored for display and never echoed. Settable keys land in cfg,
  // runtime state in deviceState. Writing config is an explicit act
  // (machineSetupUpdateAndPersist / setMachineId), not a side effect of
  // connecting. See the original script.jsx comment for the full history.
  machineSetupUpdate(newMachineInfo, doReplace = false, push = false) {
    const settable = {}, readonly = {};
    Object.keys(newMachineInfo || {}).forEach((k) => {
      if (uInspESP32_API.SETTABLE_KEYS.indexOf(k) >= 0) settable[k] = newMachineInfo[k];
      else readonly[k] = newMachineInfo[k];
    });
    this.deviceState = doReplace ? readonly : { ...this.deviceState, ...readonly };
    this.cfg = doReplace ? settable : { ...this.cfg, ...settable };

    // Actively clear, not merely "leave unset": machineSetupReSync() assigns
    // `this.machineSetup = ret` BEFORE it calls this method, and the base's
    // connect() pushes machineSetup directly whenever the field is set, so
    // the only way to guarantee a reconnect stays read-only is to keep the
    // field empty. The UI reads the published copy, not the instance field.
    this.machineSetup = undefined;

    publish(this.id, { machineSetup: this.cfg, deviceState: this.deviceState });
    if (push !== true) return;
    this.send(uinspRegroup({ type: 'set_setup', ...settable }),
      (ret) => log.debug('[machine-setup] set_setup ack', ret),
      (e) => log.warn('[machine-setup] set_setup failed', e));
  }

  getMachineSetup() { return this.cfg; }
  getDeviceState() { return this.deviceState; }

  // ---- inspection mode -------------------------------------------------

  enterInspMode() { return this.sendP({ type: 'enter_insp_mode' }); }
  exitInspMode() { return this.sendP({ type: 'exit_insp_mode' }); }
  clearError() { return this.sendP({ type: 'clear_error' }); }
  clearErrorHistory() { return this.sendP({ type: 'clear_error_history' }); }

  // ---- sorting ---------------------------------------------------------

  // cat 1 -> SEL1, 2 -> SEL2. tid comes from the bT trigger message that
  // announced the object, so a late result cannot be applied to the wrong
  // part.
  report(tid, cat) { return this.sendP({ type: 'report', tid, cat }); }

  // count of -1 disables the countdown; reaching zero faults the machine.
  setSel1Countdown(count) { return this.sendP({ type: 'set_sel1_cd', count }); }
  getSel1Countdown() { return this.sendP({ type: 'get_sel1_cd' }); }

  // ---- stepper / diagnostics -------------------------------------------

  // Steady backlight for camera setup. Polarity-aware on the firmware side
  // -- do NOT use pin_on/pin_off, those are raw writes and this machine's
  // io_on_level makes ON active-low, so they invert.
  light(ch, on, timeout_ms) { return this.sendP({ type: 'light', ch, on, timeout_ms }); }

  // One camera trigger, no pipeline object behind it. This is the shutter,
  // not the sorter.
  trigCamPulse() { return this.sendP({ type: 'trig_cam_pulse' }); }

  // A single lit frame, for setting up on a stopped plate. Light first,
  // settle, shoot, then drop it; the timeout is a backstop.
  camSnapWithLight(ch = 'L1A', settle_ms = 120) {
    return this.light(ch, true, 4000)
      .then(() => new Promise((r) => setTimeout(r, settle_ms)))
      .then(() => this.trigCamPulse())
      .then((r) => new Promise((res) => setTimeout(() => res(r), settle_ms)))
      .then((r) => this.light(ch, false, 0).then(() => r),
        (e) => this.light(ch, false, 0).then(() => { throw e; }));
  }

  stepperEnable() { return this.sendP({ type: 'stepper_enable' }); }
  stepperDisable() { return this.sendP({ type: 'stepper_disable' }); }

  // Station placement. jogGoto is ABSOLUTE on purpose: the device computes
  // the relative move -- a browser cannot know where the plate stopped.
  jogArm(freq) { return this.sendP({ type: 'jog_arm', ...(freq ? { freq } : {}) }); }
  jogGoto(offset, freq) { return this.sendP({ type: 'jog', offset, ...(freq ? { freq } : {}) }); }
  jogEnd() { return this.sendP({ type: 'jog_end' }); }

  resetRunningStat() { return this.sendP({ type: 'reset_running_stat' }); }

  // NOT resetRunningStat, and the firmware says why at the command itself:
  // reset_running_stat also calls CAM_SYNC.reset(), throwing away the clock
  // model, which costs ~10 s of reports that cannot be placed and was measured
  // as a halt at state 112. That makes it useless for the one thing zeroing a
  // counter is for -- comparing two conditions. This touches the latency
  // counters and nothing else.
  resetLatencyStat() { return this.sendP({ type: 'reset_latency_stat' }); }

  // The six slowest reports, each split into its legs (camera->report, in-pass,
  // gap since the previous, tx, rx), plus the board's own worst main loop. This
  // is the reply that says WHICH SIDE of the UART lost the time; the averages
  // in get_running_stat cannot.
  getSpikes() { return this.sendP({ type: 'get_spikes' }); }
  // A REPLY THAT IS NOT A STAT MUST NOT REPLACE ONE THAT IS.
  //
  // This stored `ret` unconditionally, and a reply can resolve without being
  // the statistics: a NAK, an error object, or -- the one that actually bit --
  // a truncated one. The reply is close to its ceiling and the ceiling is the
  // HOST's, not the device's: the core reads the peripheral line with
  // `if (line.size() < 4096) line += c` and silently drops the rest, so a long
  // reply arrives as valid JSON that is simply missing its tail. Overwriting
  // with that blanked every number in the strip until the next poll came back
  // short enough -- "all the numbers go blank when I stop, and recover after a
  // few seconds".
  //
  // Keeping the last good value is the right behaviour on its own terms, and it
  // makes the strip immune to this whole class of fault rather than to the one
  // instance of it we chased. A stale count for one poll is a far smaller lie
  // than no count at all.
  //
  // `count` is the test because it is what the panel reads and what a truncated
  // tail loses. Counted and warned once per link, so a device that starts
  // answering malformed replies says so instead of just looking quiet.
  getRunningStat() {
    return this.sendP({ type: 'get_running_stat' }).then((ret) => {
      if (!ret || typeof ret !== 'object' || ret.count === undefined) {
        this._statRejects = (this._statRejects || 0) + 1;
        if (this._statRejects === 1) {
          log.warn('[uinsp] get_running_stat reply is not a stat -- keeping the '
                   + 'last good one. Truncated upstream, or the device NAKed: ', ret);
        }
        return this.runningStat;
      }
      this.runningStat = ret;
      publish(this.id, { runningStat: ret });
      return ret;
    });
  }

  // Motion diagnostics -- acceleration peaks, ramp stalls, counter-save paths,
  // and this link's own reply-size margin.
  //
  // A separate command because get_running_stat has no room left: it measured
  // 3584 bytes against a 3584 buffer, so the device was answering buf_overflow
  // instead of the statistics. Asked only while somebody is looking at them,
  // which is also why they were never worth carrying in the per-second reply.
  getMotionDiag() { return this.sendP({ type: 'get_motion_diag' }); }

  // The enum lives in the firmware, so its text should come from there too.
  getStateNames() { return this.sendP({ type: 'get_state_names' }); }

  // Promise flavour of get_setup, for callers that need to CONFIRM a write
  // landed rather than fire and hope. Flattened, like machineSetupReSync's
  // copy -- callers read flat names off this.
  getSetupP() { return this.sendP({ type: 'get_setup' }).then(uinspFlatten); }

  // ---- persistence -----------------------------------------------------

  // What a config MUST define, plus which keys came up on COMPILED DEFAULTS
  // because the stored config did not carry them. That second list is the one
  // that matters when commissioning a board: an unknown key is named back and
  // ignored, but a MISSING key does not fail at all -- it silently takes the
  // firmware's compiled default, and for io_on_level that default is the
  // opposite polarity to this machine. Not flattened: `defaulted` is already
  // dotted group.key strings from the device.
  getSchemaP() { return this.sendP({ type: 'get_schema' }); }

  // ---- config export / import ------------------------------------------

  // Identity is not configuration, and is no longer treated as such.
  //
  // machine_id used to be an ordinary settable string, so it travelled inside
  // any config export -- and the everyday use of an export is bringing up a
  // new machine from a known-good one. Two boards then answered to the same
  // name, which breaks nothing visible: both run correctly and the damage is
  // in the inspection records, attributed to the wrong machine.
  //
  // The firmware now derives it from the chip's eFuse MAC and its set_setup
  // handler accepts-and-ignores the key, so there is nothing here to guard.
  // CAM*_Tags went with it: cameras are identified by position (CAM1 / CAM2),
  // and a per-machine label nobody sets is a field that only ever copied
  // itself onto the wrong machine.

  // The whole configuration, as the plain flat object a JSON file should hold.
  //
  // get_setup's reply also carries the command envelope and a pile of things
  // the device REPORTS rather than stores (uptime, io_armed, cfg_from_nvs,
  // match_tolerance_mm_eff...). Writing those back is meaningless at best, so
  // an export keeps only what set_setup would actually accept -- which is
  // exactly SETTABLE_KEYS, the same filter machineSetupUpdate applies inbound.
  exportSetupP() {
    return this.getSetupP().then((doc) => {
      const out = {};
      uInspESP32_API.SETTABLE_KEYS.forEach((k) => {
        if (doc && doc[k] !== undefined) out[k] = doc[k];
      });
      return out;
    });
  }

  // Push a whole config, then READ IT BACK and report what did not land.
  //
  // set_setup answers ack:true whatever it understood -- a key this firmware
  // no longer knows is named back and ignored, and the reply still says
  // success. So an import that only writes is an import that cannot fail
  // visibly, which on a fresh board is the worst possible property. Write,
  // re-read, and diff; the caller decides what to do about the differences.
  //
  // persist is a separate decision, not folded in here: writing NVS is a flash
  // cycle and the operator may want to try a config before committing it.
  importSetupP(doc) {
    // No identity special-case any more: machine_id is derived from the chip
    // and refused by set_setup, and CAM*_Tags left SETTABLE_KEYS with it, so an
    // export cannot carry an identity and an import cannot apply one. A file
    // written by older firmware may still hold them -- those land in `unknown`
    // and are named back, which is a report rather than a silent skip.
    const settable = {};
    const unknown = [];
    Object.keys(doc || {}).forEach((k) => {
      if (uInspESP32_API.SETTABLE_KEYS.indexOf(k) >= 0) settable[k] = doc[k];
      else unknown.push(k);
    });
    if (Object.keys(settable).length === 0) {
      return Promise.reject('沒有任何可設定的欄位' + (unknown.length ? ' (無法辨識: ' + unknown.join(', ') + ')' : ''));
    }
    return this.sendP(uinspRegroup({ type: 'set_setup', ...settable }))
      .then(() => this.exportSetupP())
      .then((after) => {
        const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
        const mismatch = Object.keys(settable)
          .filter((k) => !same(after[k], settable[k]))
          .map((k) => ({ key: k, wanted: settable[k], got: after[k] }));
        // Refresh the panel's copy from the DEVICE, not from the file: the
        // device is what the machine will actually run.
        //
        // MERGE, not replace. `after` is SETTABLE_KEYS-only by construction, so
        // machineSetupUpdate's readonly bucket comes out empty -- and with
        // doReplace it then assigns deviceState = {}, discarding machine_id and
        // cfg_from_nvs until the next resync. The strip stamps dev.machine_id
        // into every archived batch, so a reset taken after an import filed the
        // batch against null. Merging leaves the read-only half alone; cfg is
        // fully covered either way, because every settable key is present.
        this.machineSetupUpdate(after, false);
        return { written: Object.keys(settable), unknown, mismatch, after };
      });
  }

  // Persisting is deliberate, not automatic -- offset probing during setup
  // should not burn flash cycles.
  saveSetupToDevice() { return this.sendP({ type: 'save_setup' }); }
  clearSavedSetupOnDevice() { return this.sendP({ type: 'clear_saved_setup' }); }

  // push=true: this is the explicit write path. Everything else -- connect,
  // resync, file load -- is read-only, see machineSetupUpdate.
  machineSetupUpdateAndPersist(newMachineInfo) {
    this.machineSetupUpdate(newMachineInfo, false, true);
    return this.saveSetupToDevice();
  }

  // No setMachineId. The firmware derives machine_id from the chip's eFuse MAC
  // and its set_setup handler accepts-and-ignores the key, so a setter here
  // would report success and change nothing -- the worst shape an API can have.
  getMachineId() { return (this.machineSetup || {}).machine_id; }

  // True when the running config came from the board's NVS rather than the
  // compiled fallback.
  isConfigFromNVS() { return this.deviceState.cfg_from_nvs === true; }
}

// ============================================================================
// Generic serial peripheral with no device-specific status handling.
// ============================================================================

export class GenPerif_API extends Perif_API_Base {
  constructor(id, settingFilePath, pg_id_channel = 10025) {
    super(id, settingFilePath, pg_id_channel);
  }

  resyncRequiresAck() { return true; }

  // Deliberately does NOT publish machineStatus: the pre-refactor
  // GenPerif_API decoded the PING reply and dropped it on the floor, and
  // SLID_API inherits from here. Publishing it would be a behaviour change
  // to a machine in production, so it stays opt-in per device.
  onPingStatus(machineStatus) {}
}

// ============================================================================
// SLID -- slope-inspection device with the browser-side EM_STOP rule engine.
// ============================================================================

export class SLID_API extends GenPerif_API {
  constructor(id, settingFilePath, pg_id_channel = 10025) {
    super(id, settingFilePath, pg_id_channel);
    this.checkInfoInterval = undefined;
    this.checkInfoListenerDict = {};
    this.is_in_EM_STOP = false;
    this.EM_STOP_src_list = [];
    this.no_obj_detected_time_ms = -1;
    this.no_ava_detected_time_ms = -1;
    this.EM_STOP_Rule = this.readLocalstorage_SLID_EM_STOP_RULE({//set default value
      enable_EM_STOP: false,
      no_obj_detected_time_max_ms: 60 * 5 * 1000,
      no_ava_detected_time_max_ms: 60 * 5 * 1000,
      SNG_Max: 10,
      CNG_Max: 20,
      consecutive_SNG_Max: 3,
      consecutive_CNG_Max: 6,
      fuzzy_consecutive_SNG_Max: -1,
      fuzzy_consecutive_CNG_Max: -1,
    });
  }

  readLocalstorage_SLID_EM_STOP_RULE(defaultRule) {
    const readRule = window.localStorage.getItem('SLID_EM_STOP_RULE');
    if (readRule === null) {
      this.saveLocalstorage_SLID_EM_STOP_RULE(defaultRule);
      return defaultRule;
    }
    try { return { ...defaultRule, ...JSON.parse(readRule) }; }
    catch (e) { return defaultRule; }
  }

  saveLocalstorage_SLID_EM_STOP_RULE(rule = this.EM_STOP_Rule) {
    window.localStorage.setItem('SLID_EM_STOP_RULE', JSON.stringify(rule));
  }

  connect(connInfo) {
    if (this.checkInfoInterval === undefined) {//start scan loop
      this.checkInfoInterval = window.setInterval(() => this.checkInfoState(), 1000);
    }
    super.connect(connInfo);
  }

  reload_EM_STOP_RULE() {
    this.EM_STOP_Rule = this.readLocalstorage_SLID_EM_STOP_RULE();
  }

  update_EM_STOP_RULE(newRule) {
    this.EM_STOP_Rule = { ...this.EM_STOP_Rule, ...newRule };
    this.saveLocalstorage_SLID_EM_STOP_RULE(this.EM_STOP_Rule);

    const reportStatisticState = GetObjElement(deps.getState(), ['UIData', 'edit_info', 'reportStatisticState']);
    Object.keys(this.checkInfoListenerDict).forEach((key) => {
      this.checkInfoListenerDict[key](this, reportStatisticState);
    });
  }

  tmp_EM_STOP_RULE(newRule) {
    this.EM_STOP_Rule = { ...this.EM_STOP_Rule, ...newRule };
  }

  checkInfoListenerKeyUsed(key) { return this.checkInfoListenerDict[key] !== undefined; }
  checkInfoListenerAdd(key, cb) { this.checkInfoListenerDict[key] = cb; }
  checkInfoListenerRemove(key) { delete this.checkInfoListenerDict[key]; }

  checkInfoState() {
    const reportStatisticState = GetObjElement(deps.getState(), ['UIData', 'edit_info', 'reportStatisticState']);
    // THE LOOP THAT STOPS THE MACHINE MUST NOT BE THE LOOP THAT THROWS.
    //
    // statisticValue and its measureList are absent before the first def is
    // loaded and again whenever the statistics are cleared, and this runs on a
    // timer regardless. Reading through them unguarded ends the tick with an
    // exception -- and an exception here is not a visible failure, it is a
    // rule engine that silently stops evaluating.
    if (reportStatisticState === undefined) return;
    const c_state = GetObjElement(deps.getState(), ['UIData', 'c_state']);
    const m_state = xstate_GetCurrentMainState(c_state);

    if (this.p_state != m_state.state) {
      if (m_state.state == UIAct.UI_SM_STATES.INSP_MODE) this.clear_EM_STOP_state();
      this.p_state = m_state.state;
    }

    if (m_state.state == UIAct.UI_SM_STATES.INSP_MODE && this.EM_STOP_Rule.enable_EM_STOP == true) {
      this.no_obj_detected_time_ms = -1;
      if (this.reportCount == reportStatisticState.reportCount) {//no change
        if (this.noreport_timestamp === undefined) this.noreport_timestamp = Date.now();
        else this.no_obj_detected_time_ms = Date.now() - this.noreport_timestamp;
      } else {
        this.noreport_timestamp = undefined;
        this.reportCount = reportStatisticState.reportCount;
      }

      this.no_ava_detected_time_ms = -1;
      const ava_report_count = reportStatisticState.reportCount - reportStatisticState.emptyReportCount;
      if (this.ava_report_count == ava_report_count) {//no change
        if (this.latest_ava_report_timestamp === undefined) this.latest_ava_report_timestamp = Date.now();
        else this.no_ava_detected_time_ms = Date.now() - this.latest_ava_report_timestamp;
      } else {
        this.latest_ava_report_timestamp = undefined;
        this.ava_report_count = ava_report_count;
      }

      if (this.is_in_EM_STOP == false) {//check status to EM_STOP
        let needToTrigEM_STOP = false;
        const EM_STOP_src_list = [];
        // Same reason as the guard at the top: measureList can legitimately be
        // missing, and the NG rules below walk it.
        const measureList = GetObjElement(reportStatisticState, ['statisticValue', 'measureList']) || [];
        if (this.EM_STOP_Rule.no_obj_detected_time_max_ms > 0 && this.no_obj_detected_time_ms >= this.EM_STOP_Rule.no_obj_detected_time_max_ms) {
          EM_STOP_src_list.push('no_obj_detected_time_ms');
          needToTrigEM_STOP = true;
        }
        if (this.EM_STOP_Rule.no_ava_detected_time_max_ms > 0 && this.no_ava_detected_time_ms >= this.EM_STOP_Rule.no_ava_detected_time_max_ms) {
          EM_STOP_src_list.push('no_ava_detected_time_ms');
          needToTrigEM_STOP = true;
        }
        // EVERY RULE IS ASKED, not all-but-one.
        //
        // The six NG rules used to sit in the `else` of the no-available-frame
        // timeout, so the moment that timeout tripped, none of them were
        // evaluated. The machine still stopped -- the timeout did that -- but
        // EM_STOP_src_list came back with one entry, and that list is the whole
        // of what the screen shows an operator about WHY it stopped: the panel
        // paints a rule red by `EM_STOP_src_list.includes(...)`. So a stop with
        // three real causes was reported as one, and the other two were
        // invisible at the moment somebody was standing there trying to
        // understand the line.
        //
        // The no-object rule above was already an independent `if`; only this
        // one carried the else, which is what an accident looks like.
        {
          measureList.forEach((msure) => {
            const stat_sp = msure.statistic.sp;//find every

            if (this.EM_STOP_Rule.SNG_Max > 0 && stat_sp.SNG_count >= this.EM_STOP_Rule.SNG_Max) {
              EM_STOP_src_list.push('SNG_count');
              needToTrigEM_STOP = true; return;
            }
            if (this.EM_STOP_Rule.CNG_Max > 0 && stat_sp.CNG_count >= this.EM_STOP_Rule.CNG_Max) {
              EM_STOP_src_list.push('CNG_count');
              needToTrigEM_STOP = true; return;
            }
            if (this.EM_STOP_Rule.consecutive_SNG_Max > 0 && stat_sp.consecutive_SNG_count >= this.EM_STOP_Rule.consecutive_SNG_Max) {
              EM_STOP_src_list.push('consecutive_SNG_count');
              needToTrigEM_STOP = true; return;
            }
            if (this.EM_STOP_Rule.consecutive_CNG_Max > 0 && stat_sp.consecutive_CNG_count >= this.EM_STOP_Rule.consecutive_CNG_Max) {
              EM_STOP_src_list.push('consecutive_CNG_count');
              needToTrigEM_STOP = true; return;
            }
            if (this.EM_STOP_Rule.fuzzy_consecutive_SNG_Max > 0 && stat_sp.fuzzy_consecutive_SNG_count >= this.EM_STOP_Rule.fuzzy_consecutive_SNG_Max) {
              EM_STOP_src_list.push('fuzzy_consecutive_SNG_count');
              needToTrigEM_STOP = true; return;
            }
            if (this.EM_STOP_Rule.fuzzy_consecutive_CNG_Max > 0 && stat_sp.fuzzy_consecutive_CNG_count >= this.EM_STOP_Rule.fuzzy_consecutive_CNG_Max) {
              EM_STOP_src_list.push('fuzzy_consecutive_CNG_count');
              needToTrigEM_STOP = true; return;
            }
          });
        }
        if (needToTrigEM_STOP) {
          // Deduplicated: the loop pushes per MEASUREMENT, so two shapes that
          // both break consecutive_SNG_count named that cause twice. The table
          // asks `.includes()` and could not tell, but the brief readout prints
          // the list, and "the same reason twice" reads as two problems.
          this.EM_STOP_src_list = [...new Set(EM_STOP_src_list)];
          this.trigger_EM_STOP();
        }
      }
    } else {
      this.noreport_timestamp = undefined;
    }

    Object.keys(this.checkInfoListenerDict).forEach((key) => {
      this.checkInfoListenerDict[key](this, reportStatisticState);
    });
  }

  clear_EM_STOP_state() {
    this.noreport_timestamp = undefined;
    this.latest_ava_report_timestamp = undefined;
    this.is_in_EM_STOP = false;
    this.EM_STOP_src_list = [];
  }

  trigger_EM_STOP(keep_ms) {
    this.is_in_EM_STOP = true;

    if (keep_ms === undefined) keep_ms = this.machineSetup.EM_STOP_keep_ms;//try to find the keep time from setup first
    if (keep_ms === undefined) keep_ms = 2000;//if still unset use 2s keep time
    this.send({ type: 'EM_STOP', keep_ms },
      (ret) => {}, (e) => console.log(e));
  }
}
