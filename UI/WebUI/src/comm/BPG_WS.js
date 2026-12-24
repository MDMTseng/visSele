// WebSocket + BPG transport for the core connection. Relocated verbatim from
// script.jsx (Path A): same behavior, deps (comp, StoreX) injected via constructor.
import BPG_Protocol from 'UTIL/BPG_Protocol.js';
import { configureOverlay } from 'JSSRCROOT/canvas/overlayKit';
import * as UIAct from 'REDUX_STORE_SRC/actions/UIAct';
import { GetObjElement } from 'UTIL/MISC_Util';
import { mkLog } from 'UTIL/logger';

const log = mkLog('comm.bpg');      // demux + LD-chain + system-setting bootstrap
const wsLog = mkLog('comm.ws');     // raw WebSocket lifecycle (open/close/error/reconnect)

function urlConcat(base, add) {
  if (base === undefined) return undefined;
  let xbase = base;
  while (xbase.charAt(xbase.length - 1) == "/") xbase = xbase.slice(0, xbase.length - 1);
  let xadd = add;
  while (xadd.charAt(0) == "/") xadd = xadd.slice(1, xadd.length);
  return xbase + "/" + xadd;
}

    class BPG_WS
    {
      constructor(comp, store)
      {
        this.comp = comp;
        this.store = store;
        this.reqWindow= {};
        this.pgIDCounter= 0;
        this.websocket=undefined;
        this.isConnected=false;
        // QA handle, same spirit as __GP_STORE__/__GP_PERIF__. The demux is the
        // one place where a packet can vanish without a trace, so it needs to be
        // reachable from devtools: __GP_WS__.rxTally() / .reqWindow.
        if (typeof window !== "undefined") {
          window.__GP_WS__ = {
            inst: this,
            rxTally: () => ({ ...(this._rxTally || {}) }),
            reqWindowIDs: () => Object.keys(this.reqWindow),
          };
        }
        this.systemStatusPull();
      }


      systemStatusPull()
      {
        setInterval(()=>{
          if(this.isConnected==false)return;
          
          // save_snap_disk_low_skip_count was missing from this list: the core has
          // reported it since the disk guard landed, nothing ever asked, so
          // "machine stopped keeping NG evidence because the disk filled" was
          // invisible in the UI. The Core modal shows all three together.
          this.comp.props.ACT_WS_SEND_BPG(this.comp.props.CORE_ID, "GS", 0,
          { items: ["precess_queue_status","snap_queue_skip_count","save_snap_folder_full_delete_count","save_snap_disk_low_skip_count","slow_frame","binary_path","data_path"] },
          undefined, 
          {
            resolve: (stacked_pkts,P) => {
              
              let GS=stacked_pkts.find(pkt=>pkt.type=="GS");
              if(GS===undefined)return;
              // console.log(GS.data)


              
              this.store.dispatch({type:"WS_UPDATE",id:this.comp.props.CORE_ID,
                info:GS.data});
            },
            reject:(e)=>{
            }
          });
        },1000);
      }

      connect(info)
      {
        let url = info.url;
        const peerId = this.comp.props.CORE_ID;
        wsLog.info("[connect] dial", { peer: peerId, url });
        if (this._reconnectCount === undefined) this._reconnectCount = 0;
        this.websocket=new WebSocket(url);

        this.websocket.binaryType ="arraybuffer";

        this.websocket.onopen=(ev)=>{
          wsLog.info("[open]", { peer: peerId, url, reconnects: this._reconnectCount });
        }
        this.websocket.onclose=(ev)=>{
          this.isConnected=false;
          // Every in-flight request dies with the socket. Nothing used to say
          // so, and the consequences were all silent:
          //
          //   * the caller's promise never settles -- queryCam's `inFlight`
          //     guard stays true forever, so the camera poll is permanently
          //     dead after ONE disconnect (the disconnect-shaped half of 6.15)
          //   * entries hold their accumulated `pkts`, including IM
          //     ArrayBuffer views -- a leak that grows per drop
          //   * pgIDs are never freed, and the allocator in send() is
          //     `while (this.reqWindow[PGID] !== undefined)` over a 501-entry
          //     space: fill it with corpses and that loop never exits, which
          //     is a HARD HANG of send(), not a slowdown
          //
          // Reject rather than silently drop: a caller that handles failure can
          // retry, and one that does not gets an unhandled rejection in the
          // console instead of a hang nobody can explain.
          this.failAllPending("websocket closed (code " + (ev && ev.code) + ")");
          // 1006 = abnormal closure (no close frame from peer — typically network
          // drop or process kill); call out separately since it's the dominant
          // factory failure mode and the only one with no `reason` payload.
          const code = ev && ev.code;
          const meta = { peer: peerId, url, code, reason: ev && ev.reason, reconnects: this._reconnectCount };
          if (code === 1006) wsLog.warn("[close-1006-abnormal]", meta);
          else wsLog.info("[close]", meta);
          this.store.dispatch(UIAct.EV_WS_REMOTE_SYSTEM_NOT_READY(ev));

          this.store.dispatch({type:"WS_DISCONNECTED",id:this.comp.props.CORE_ID,data:undefined});
          setTimeout(() => {
            this._reconnectCount = (this._reconnectCount || 0) + 1;
            wsLog.info("[reconnect]", { peer: peerId, url, attempt: this._reconnectCount });
            this.comp.props.ACT_WS_CONNECT(this.comp.props.CORE_ID, url);
          }, 10*1000);
        }

        this.websocket.onerror=(er)=>{
          // er is a generic Event for security (browsers don't expose details);
          // just note that it fired — onclose will follow with the code.
          wsLog.warn("[error]", { peer: peerId, url });
        }
        this.websocket.onmessage=(ev)=>{
          this.onmessage(ev);
        }
      }

      onmessage(evt){
        //log.info("onMessage:::");
        //log.info(evt);
        if (!(evt.data instanceof ArrayBuffer)) return;

        try {

        let header = BPG_Protocol.raw2header(evt);
        // log.info("onMessage:["+header.type+"]");
        let pgID = header.pgID;

        // Inbound tally by pgID+type. Mirror of the core's "img transfer ...
        // subscribers:N" log: without a count on BOTH ends, "core sent it" and
        // "the page drew it" have a silent gap between them (socket? demux?
        // reducer?) that costs hours to bisect. Cheap enough to leave on.
        if (this._rxTally === undefined) this._rxTally = {};
        const tkey = pgID + ":" + header.type;
        this._rxTally[tkey] = (this._rxTally[tkey] || 0) + 1;

        let parsed_pkt = undefined;
        let SS_start = false;

        switch (header.type) {
          case "HR":
            {
              {
                let HR = BPG_Protocol.raw2obj(evt);
                log.debug("[hr] heartbeat received", HR && HR.data);
                this.store.dispatch(UIAct.EV_WS_REMOTE_SYSTEM_READY(HR));
                
                let version = GetObjElement(HR,["data","version"])||"_";
                // A CHANGED session id means this is a different RUN of the
                // core, not the one we configured.
                //
                // Nothing re-pushes the def, the 製程 margins, the snap policy
                // or the trigger mode on reconnect -- entering inspection is a
                // CI/FI carrying all of that, sent once. So a core that comes
                // back holds no recipe, and the only thing the screen would
                // otherwise show is a green link. Green link, no recipe, and a
                // line that looks like it is running.
                //
                // This does not fix it -- restoring a session is a bigger
                // decision than a reconnect handler -- but it stops the machine
                // LOOKING healthy while it is not.
                const sess = GetObjElement(HR,["data","session"]);
                const prev = this._coreSession;
                const swapped = !!(prev && sess && prev !== sess);
                if (sess) this._coreSession = sess;
                if (swapped)
                  log.error("[hr] the core RESTARTED (session " + prev + " -> " + sess
                    + "). Nothing re-sends the def on reconnect, so this core is "
                    + "holding no recipe. Re-enter inspection mode.");
                this.store.dispatch({type:"WS_CONNECTED",id:this.comp.props.CORE_ID,data:HR,
                                     brief_info:version, core_restarted: swapped});
                
                this.isConnected=true;
              }

              this.comp.props.ACT_WS_SEND_BPG(this.comp.props.CORE_ID, "HR", 0, { a: ["d"] });
              
              {

                // data/default_camera_param.json is not loaded here any more.
                //
                // It was the legacy calibration pair:
                //   {"type":"binary_processing_group",
                //    "reports":[{"type":"camera_calibration","mmpb2b":...,"ppb2b":...}]}
                // The core stopped reading it (calibration comes from
                // lens_calib.json + field_calib.json via calib_files_load), the
                // reducer's "camera_calibration" case was removed with
                // loadCameraCalibParam, and the file itself is long gone. So this
                // was a file read over the wire on every core connect whose reply
                // matched no case and was discarded.
                //
                // Worth removing rather than leaving inert: the file carried
                // mmpb2b 0.0088578486, which disagrees with lens_calib.json's
                // 0.01388594. Re-creating it would have quietly reintroduced a
                // third source of scale into the UI.

                // The instrument scale, loaded once per core connect so the
                // whole UI has one mmpp. Consumers used to derive it from the
                // camera_calibration report, which the core no longer emits.
                this.comp.props.ACT_WS_SEND_BPG(this.comp.props.CORE_ID, "LD", 0,
                  { filename: "data/lens_calib.json" }, undefined,
                  {resolve: (data) => {
                    if (data && data[0] && data[0].type == "FL")
                      this.store.dispatch({ type: "FILE_lens_calib", data: data[0].data });
                    else {
                      // null, not nothing: "asked, and there is none" is what
                      // lets the inspection screen say the machine is uncalibrated.
                      log.warn("[ld] lens_calib.json: no FL reply; instrument mmpp stays undefined");
                      this.store.dispatch({ type: "FILE_lens_calib", data: null });
                    }
                  },
                   reject: (e) => log.warn("[ld] lens_calib.json failed", e)});

                let machineSettingPath="data/machine_setting.json";
                this.comp.props.ACT_WS_SEND_BPG(this.comp.props.CORE_ID, "LD", 0,{ filename: machineSettingPath },
                undefined,
                {resolve: (data) => {
                  log.debug("[ld] machine_setting", data);
                  if (data[0].type == "FL") {
                    let info = data[0].data;//complete the necessary info
                    if(["FI_C","FI","CI","SI"].indexOf(info.InspectionMode)<0)
                    {
                      info.InspectionMode="CI";
                    }

                    if(info.setting_directory==undefined)
                    {
                      info.setting_directory="data/";
                    }


                    info.__priv={
                      path:machineSettingPath
                    }

                    // OVERLAY SIZING IS A PROPERTY OF THE MACHINE, NOT OF THIS BROWSER.
                    //
                    // overlayKit already had a tuning path, but it persists to
                    // localStorage -- per browser profile, invisible to anyone
                    // else, and gone the moment somebody opens the UI from a
                    // different machine or a cleared profile. That is the exact
                    // opposite of "every screen in the building draws the same
                    // weights". Read here instead, from the one file the
                    // machine's settings live in, at the one place it is loaded.
                    //
                    // persist:false on purpose: the file is the record, and
                    // writing a copy into localStorage as well would let a stale
                    // browser copy outlive a change to the file.
                    if (info.OVERLAY_SIZE && typeof info.OVERLAY_SIZE === 'object') {
                      try {
                        configureOverlay({ size: info.OVERLAY_SIZE }, { persist: false });
                        log.info("[ld] overlay sizing from machine_setting.json", info.OVERLAY_SIZE);
                      } catch (e) { log.warn("[ld] OVERLAY_SIZE rejected", e); }
                    }

                    if(info.inspection_db_ws_url!==undefined)
                    {
                      this.comp.props.ACT_WS_CONNECT(this.comp.props.Insp_DB_W_ID, urlConcat(info.inspection_db_ws_url,"/insert/insp"));
                      this.comp.props.ACT_WS_CONNECT(this.comp.props.DefFile_DB_W_ID, urlConcat(info.inspection_db_ws_url,"/insert/def"));
                    }


                    if(info.uInsp_peripheral_conn_info!==undefined)
                    {

                      this.comp.props.ACT_WS_GET_OBJ(this.comp.props.uInsp_API_ID, (obj)=>{
                        obj.connect( info.uInsp_peripheral_conn_info);
                      })
                    }
                    else
                    {
                      log.info("[peripheral] uInsp not configured (no uInsp_peripheral_conn_info.url)");
                    }


                    // uInspESP32 -- the 2nd-gen board, a separate block from the
                    // uInspMEGA one above on purpose. It speaks a different
                    // dialect (plate_freq/stage_pulse_offset/report{tid,cat}
                    // rather than pulse_hz/res_count) and rides its own channel
                    // (10027), so the two can coexist and the MEGA path stays
                    // untouched. Configure exactly one of the two in
                    // machine_setting.json -- the core keeps a single global
                    // perifCH, so a second CONNECT would evict the first.
                    if(info.uInspESP32_peripheral_conn_info!==undefined)
                    {

                      this.comp.props.ACT_WS_GET_OBJ(this.comp.props.uInspESP32_API_ID, (obj)=>{
                        obj.connect( info.uInspESP32_peripheral_conn_info);
                      })
                    }
                    else
                    {
                      log.info("[peripheral] uInspESP32 not configured");
                    }


                    if(info.SLID_peripheral_conn_info!==undefined)
                    {

                      this.comp.props.ACT_WS_GET_OBJ(this.comp.props.SLID_API_ID, (obj)=>{
                        obj.connect( info.SLID_peripheral_conn_info);
                      })
                    }
                    else
                    {
                      log.info("[peripheral] SLID not configured");
                    }


                    if(info.CNC_peripheral_conn_info!==undefined)
                    {

                      this.comp.props.ACT_WS_GET_OBJ(this.comp.props.CNC_API_ID, (obj)=>{
                        obj.connect( info.CNC_peripheral_conn_info);
                      })
                    }
                    else
                    {
                      log.info("[peripheral] CNC not configured");
                    }



                    if(info.platform_api_conn_info!==undefined)
                    {

                      this.comp.props.ACT_WS_GET_OBJ(this.comp.props.Platform_API_ID, (obj)=>{
                        obj.connect( info.platform_api_conn_info);
                      })
                    }
                    else
                    {
                      log.info("[peripheral] platform_api not configured");
                    }



                    if(info.SystemSetting!==undefined)
                    {
                      let newSetting={...this.comp.props.System_Setting,...info.SystemSetting}
                      log.debug("[system-setting] merged", { incoming: info.SystemSetting, merged: newSetting });
                      this.comp.props.ACT_System_Setting_Update(newSetting);

                    }
                    else
                    {
                      log.debug("[system-setting] none in machine_setting");
                    }



                    // "inspection_db_ws_url": "ws://localhost:8085/",
                    // "cusdisp_db_fetch_url": "http://localhost:8085/",
                    // "inspection_monitor_url": "http://localhost:8085/inspMon/?db_server=localhost:8085&",
                    // "platform_api_conn_info": {
                    //   "url": "ws://localhost:8085/platform_api"
                    // },

                    this.comp.props.ACT_Machine_Custom_Setting_Update(info);
                  }
                }});
            
                this.comp.props.ACT_WS_SEND_BPG(this.comp.props.CORE_ID, "LD", 0, { filename: "data/machine_info" },
                  undefined,
                  {resolve: (data) => {
                    log.debug("[ld] machine_info", data);
                    if (data[0].type == "FL") {
                      let info = data[0].data;
                      if (info.length < 16) {
                        this.comp.props.ACT_MachTag_Update(info);
                      }
                    }
                }});


                let filePath="data/default_camera_setting.json";
                this.comp.props.ACT_WS_SEND_BPG(this.comp.props.CORE_ID, "LD", 0, { filename:filePath },
                  undefined, 
                  {resolve: (pkts) => {
                    if (pkts[0].type != "FL") return;

                    let cam_setting = pkts[0].data;
                    log.debug("[ld] default_camera_setting", cam_setting);
                    this.comp.props.DISPATCH({type:"FILE_default_camera_setting",data:pkts[0].data})
                }});


              }


              break;
            }

          case "SS":
            {
              let SS = BPG_Protocol.raw2obj(evt);

              if (SS.data.start==true) {
                SS_start = true;
              }
              else {
              }
              parsed_pkt = SS;
              break;
            }
          case "IM":
            {
              let pkg = BPG_Protocol.raw2Obj_IM(evt);
              parsed_pkt = pkg;
              break;
            }
          case "BL":
            {
              // [B]inary [L]oad response -- raw file bytes (e.g. PNG). Keep as
              // rawdata; consumer turns it into a Blob/object URL.
              parsed_pkt = BPG_Protocol.raw2obj_rawdata(evt);
              break;
            }
          case "IR":
          case "RP":
          case "DF":
          case "FL":
          case "SG":
          case "PD":
          default:
            {
              let report = BPG_Protocol.raw2obj(evt);
              parsed_pkt = report;

              break;
            }

        }

        {
          let req_pkt = this.reqWindow[pgID];

          if (req_pkt !== undefined)//Find the tracking req
          {
            if (parsed_pkt !== undefined)//There is an act, push into the req acts
            {
              req_pkt.pkts.push(parsed_pkt);
              // PROGRESS, for a request whose answer arrives in pieces.
              //
              // A session resolves once, at its SS, with everything it
              // collected -- right for a reply, useless for a job that streams
              // results over seconds (the core-side robustness sweep sends one
              // report per step for ~15s). Without a hook the only choices were
              // a frozen panel until the end, or splitting the job back into
              // one request per step, which is what moving it into the core
              // undid. onPacket is optional and nothing else passes it.
              const _op = req_pkt.promiseCBs && req_pkt.promiseCBs.onPacket;
              if (_op) {
                // A throwing consumer must not take the socket's read loop with
                // it: every other session on this connection is parsed here too.
                try { _op(parsed_pkt); }
                catch (e) { console.error('[bpg] onPacket threw', e); }
              }
            }

            if (!SS_start && header.type == "SS")//Get the termination session[SS] pkt
            {//remove tracking(reqWindow) info and Dispatch the pkt
              let stacked_pkts = this.reqWindow[pgID].pkts;
              if (req_pkt._PGINFO_ === undefined || req_pkt._PGINFO_.keep !== true) {
                delete this.reqWindow[pgID];
              }
              else {
                this.reqWindow[pgID].pkts = [];
              }
              if (req_pkt.promiseCBs !== undefined) {
                req_pkt.promiseCBs.resolve(stacked_pkts, this.comp.WSDataDispatch);
              }
              else {
                // let acts={
                //   type:"ATBundle",
                //   ActionThrottle_type:"express",
                //   data:stacked_pkts.map(pkt=>BPG_Protocol.map_BPG_Packet2Act(pkt)).filter(act=>act!==undefined),
                //   rawData:req_pkt
                // };
                // this.props.DISPATCH(acts)
                // No promise on this session: nobody asked for it, so it is a
                // pushed STREAM batch (a viewfinder, the running inspection),
                // not a reply. Screens that requested an image get it through
                // resolve() instead -- including the ones that hand their own
                // reply to WSDataDispatch, which is why this is marked here at
                // the call site and not inside WSDataDispatch.
                this.comp.WSDataDispatch(stacked_pkts, true);
                // req_pkt.pkts.forEach((pkt)=>
                // {
                //   let act=map_BPG_Packet2Act(pkt);
                //   if(act!==undefined)
                //     this.props.DISPATCH(act)
                // });

              }
              //////
            }

          }
          else//No tracking req info in the window
          {
            if (SS_start)//And it's SS start, put the new tracking info
            {
              this.reqWindow[pgID] = {
                time: new Date().getTime(),
                pkts: [parsed_pkt]
              };
            }
            else {
              // let act = BPG_Protocol.map_BPG_Packet2Act(parsed_pkt);
              // if (act !== undefined)
              // this.comp.props.DISPATCH(act);
              log.warn("[demux] untracked packet (no reqWindow entry)", { pkt: parsed_pkt && { type: parsed_pkt.type, pgID: parsed_pkt.pgID } });
            }
          }

        }

        } catch (e) {
          // A malformed/corrupt frame must not kill the socket message pump.
          log.error("[demux] decode/dispatch error; dropping frame", e);
        }
      }

      send(info)
      {
        if(this.websocket.readyState!==WebSocket.OPEN)
        {
          if(info.promiseCBs!==undefined)
          {
            info.promiseCBs.reject("Not connected");
          }
          return false;
        }
        let PGID = undefined;
        let PGINFO = undefined;
        if (info.data instanceof Object) {
          PGID = info.data._PGID_;
          PGINFO = info.data._PGINFO_;
          delete info.data["_PGID_"];
          delete info.data["_PGINFO_"];
        }
        if (PGID === undefined) {
          let maxNum=500;
          PGID = this.pgIDCounter++;
          
          if(this.pgIDCounter>maxNum)
          {
            this.pgIDCounter=0;
          }
          while(this.reqWindow[PGID]!==undefined)
          {
            PGID = this.pgIDCounter++;
            
            if(this.pgIDCounter>maxNum)
            {
              this.pgIDCounter=0;
            }
          }

        }


        if (info.data instanceof Uint8Array) {
          throw new Error('Here is not allowed anymore');
        }
        else {
          this.reqWindow[PGID] = {
            time: new Date().getTime(),
            pkts: [],
            promiseCBs:info.promiseCBs,
            _PGINFO_: PGINFO
          };

          this.websocket.send(BPG_Protocol.objbarr2raw(info.tl, info.prop, PGID, info.data, info.uintArr));
        }


        return true;

      }

      // Settle and drop every tracked request. Safe to call twice.
      failAllPending(why)
      {
        const ids = Object.keys(this.reqWindow);
        if (ids.length === 0) return;
        const pending = this.reqWindow;
        this.reqWindow = {};                 // swap first: a reject() that
                                             // re-sends must not land in the
                                             // map we are still walking
        let rejected = 0;
        for (const id of ids) {
          const e = pending[id];
          if (e && e.promiseCBs && typeof e.promiseCBs.reject === "function") {
            rejected++;
            try { e.promiseCBs.reject(why); } catch (err) {
              wsLog.warn("[failAllPending] reject threw", { id, err: String(err) });
            }
          }
          if (e) e.pkts = null;              // drop IM ArrayBuffer views now
        }
        wsLog.warn("[failAllPending]", { why, entries: ids.length, rejected });
      }

      close()
      {
        this.failAllPending("websocket closed by client");
        return this.websocket.close();
      }
    }

export default BPG_WS;
