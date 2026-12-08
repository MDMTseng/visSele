# WebUI(1st gen)參考文件

> **現況文件,2026-12-08 依程式碼逐項核對。** 範圍:`UI/WebUI/`(React 16 + Redux + xstate)。
> 程式碼是唯一權威;本文的 `file:line` 都是寫作當下的行號,**行號會漂,請 grep 符號名**。
> 無法驗證的地方標「未驗證」。核心、Electron launcher/打包、ESP32 韌體只在介面處提及,各有自己的參考文件。
>
> 舊文件的讀法:`UI/WebUI/docs/TEAM_HANDOFF.md`(2026-08 的入門總覽,部分過時,見 §11)、
> `WEBUI_CAVEATS.md`(追加式紀錄,**grep 症狀,不要通讀**)、`NEW_OBJECT_FLOW.md`(take → SBM studio 流程)、
> `OPENQUESTION.md`(結構性 backlog)。

---

## 0. 一頁摘要

| 項目 | 現況 |
|---|---|
| 進入點 | `src/script.jsx`(建 store、建連線、`ReactDOM.render`),HTML 為 `index.html` / `index.dev.html` |
| 核心連線 | `ws://<host>:4090`,`file://` 載入時 host 固定 `localhost`;斷線後**固定 10 s** 重連 |
| 協定 | BPG:9 byte header(2 字元 type、prop、16-bit pgID、32-bit length)+ JSON + `\0` + 可選二進位 |
| 狀態 | 一個 Redux store:`UIData`(`UICtrlReducer`)+ `ConnInfo`(`ConnectionInfoReducer`);模式由 xstate 狀態機 middleware 決定 |
| 周邊板 | `src/perif/PerifAPI.js`,**不走 Redux**,自有 link store;經核心 `PD` 通道轉送 |
| 畫面 | SPLASH → MAIN → DEFCONF_MODE(配方編輯)/ INSP_MODE(檢測);MAIN 內還有子頁(校正、報表、精度驗證、設定) |
| 建置 | `./dev.sh web` = `npm run build` = `vite build --config vite.config.prod.mjs`(`base: './'`) |
| Lint | `npm run lint`,只有三條規則:`no-undef`、`react/jsx-no-undef`、`no-unused-vars`(warn) |
| 測試 | `tools/webctl/`:Playwright daemon + golden/flows/qa/unit;`npm test` = `regress.mjs` |

---

## 1. 開機流程與連線生命週期

### 1.1 載入與 store

1. `index.html` 先放一個 `window.require = function(){return {}}` shim(`index.html:6-9`),因為 `script.jsx:128-130` 頂層 `require('electron'|'fs'|'path')`;在瀏覽器裡它們全是空物件。
2. `script.jsx:140` `initLogger()`;`script.jsx:149` `ReduxStoreSetUp({})` 建 store。
3. `__DEV_MODE__` 為真時(dev server 與 `vite.config.soak.mjs`)掛上 QA 用全域:`__GP_STORE__`、`__GP_LOAD_BY_PATH__`、`__GP_DIAG__`、`__GP_DB_QUEUE__`、`__GP_BPG__`、`__GP_MEASURE__`、`__GP_UTIL__`、`__GP_PERIF_LINKS__`、`__GP_LOG__`(`script.jsx:150-203`)。
4. 全域 `error` / `unhandledrejection` 直接 `console.error`(刻意繞過 loglevel,確保進 diagLog ring;`script.jsx:211-218`)。
5. `ReactDOM.render(<RootErrorBoundary><Provider store>…<APPMasterX_rdx/><DefIntegrityGuard/><UpdateNotice/>…)`(`script.jsx:2101` 起)。`DefIntegrityGuard` 在 `edit_info.defIntegrityError`(def 的 `featureSet_sha1` 對不上)時跳阻擋式 Modal。

### 1.2 核心 URL 怎麼決定

`APPMasterX` constructor(`script.jsx:802-818`):

- `window.location.href` 以 `file` 開頭(Electron launcher)→ `rootUrl = "localhost"`。
- 否則用 regex 從 URL 抓 host,失敗再退回 `window.location.hostname`。
- port:`localStorage.getItem("coreport") || "4090"`(`script.jsx:816`)。**不要用 URL query 改 port**,會弄壞上面的 host 解析(原碼註解)。
- `this.sideBootUrl = "ws://…:5678"`(`script.jsx:818`)只被定義,src 內沒有任何地方使用。
- inspd_log 面板(4091)用自己的規則:`window.location.hostname || '127.0.0.1'`(`component/CoreLogPanel.jsx:47-51`),所以 `file://` 下是 `127.0.0.1`。

**介面注意:** 核心與 log server 自 `49bd8980`(2026-12-08)起只 listen loopback(`INSP_WS_BIND_ANY=1` 可還原)。從**別台電腦**開 dev server(`http://<bench>:8081`)時,UI 會去連 `<bench>:4090` 而被拒。

### 1.3 連線建立

- `script.jsx:1241-1242`:`ACT_WS_REGISTER(CORE_ID, new BPG_WS(comp, StoreX))` 然後 `ACT_WS_CONNECT(CORE_ID, coreUrl)`。兩者都是送進 `MW_API` middleware 的 action(`redux/actions/UIAct.js:262-314`),由 middleware 呼叫物件方法 —— 見 §3.3。
- 另外註冊兩個 `DB_WS`(`Insp_DB_W_ID`、`DefFile_DB_W_ID`,`script.jsx:830`、`:1235-1236`)、`Cam_Stat_Query`(相機狀態輪詢,`CAM_POLL_MS = 6000`,`script.jsx:1247`)、四個周邊 API(`script.jsx:1519-1545`)、`Platform_API`(`script.jsx:1612`)。

### 1.4 收到 HR 之後(`comm/BPG_WS.js:157` 起)

核心握手後送 `HR`。UI 收到即:

1. dispatch `REMOTE_SYSTEM_READY`(狀態機 SPLASH → MAIN)與 `WS_CONNECTED`。
2. 比對 `HR.data.session`:與上次不同 → 核心**重啟過**,`log.error` 並在 `WS_CONNECTED` 帶 `core_restarted: true`,狀態列把核心圖示畫成錯誤色(`script.jsx:262-268`)。**重連不會重送 def**,必須重新進檢測模式。
3. 回送 `HR {a:["d"]}`,接著一連串 `LD`:
   - `data/lens_calib.json` → `FILE_lens_calib` → `UIData.instrument_mmpp = um_per_px/1000`(`UICtrlReducer.js:129-141`)。全 UI 唯一的 mmpp 來源。
   - `data/machine_setting.json` → 補預設(`InspectionMode` 不在 `FI_C/FI/CI/SI` 時設 `CI`)、套 `OVERLAY_SIZE`、連 DB(`inspection_db_ws_url` + `/insert/insp`、`/insert/def`)、依 `uInsp_peripheral_conn_info` / `uInspESP32_peripheral_conn_info` / `SLID_peripheral_conn_info` / `CNC_peripheral_conn_info` / `platform_api_conn_info` 各自 `connect()`,合併 `SystemSetting`,最後 `machine_custom_setting_Update`(`BPG_WS.js:248-369`)。
   - `data/machine_info`(長度 < 16 才當 MachTag)、`data/default_camera_setting.json` → `FILE_default_camera_setting`。
4. 之後 `systemStatusPull()` 每 1 s 送 `GS {items:[precess_queue_status, snap_queue_skip_count, save_snap_folder_full_delete_count, save_snap_disk_low_skip_count, slow_frame, binary_path, data_path]}` → `WS_UPDATE`(`BPG_WS.js:45-72`)。

### 1.5 斷線與重連

`websocket.onclose`(`BPG_WS.js:89-122`):

1. `failAllPending(...)`:reject 所有追蹤中的請求並丟掉累積的 IM buffer。這是為了避免 pgID 空間塞滿造成 `send()` 的 while 迴圈**死鎖**(原碼註解)。
2. 1006 另外記 `[close-1006-abnormal]`。
3. dispatch `REMOTE_SYSTEM_NOT_READY`(任何模式 → SPLASH)與 `WS_DISCONNECTED`。
4. **`setTimeout(…, 10*1000)` 後重新 `ACT_WS_CONNECT`**:固定 10 s,沒有退避。

### 1.6 核心只收一個 client

核心在握手時若已有 peer 就 `shutdown` 新連線(`InspectionCore/Core0_1/wiringPanel.cpp:14816-14840`,`INSP_ALLOW_MULTI_CLIENT=1` 解除)。對 WebUI 的影響:

- 第二個分頁 / webctl harness / 另一個工具先連上,UI 會收到 1006 並每 10 s 重試。**1006 先懷疑單一 client 政策,不是網路。**
- 瀏覽器 reload 可能被拒一次(舊 socket 的 CLOSING 還沒處理完),下一輪重連就會進來。
- bench 上跑 webctl 的 soak/dv_bench/run_machine 等工具時,核心要帶 `INSP_ALLOW_MULTI_CLIENT=1`。

---

## 2. 畫面與狀態機

### 2.1 xstate 狀態圖(`redux/redux.js:97-128`)

```
SPLASH ──REMOTE_SYSTEM_READY──► MAIN
MAIN ──Edit_Mode──► DEFCONF_MODE ──EXIT──► MAIN
MAIN ──Insp_Mode──► INSP_MODE    ──EXIT / ERROR──► MAIN
MAIN ──InstInsp_Mode──► INSTINSP_MODE ──EXIT / ERROR──► MAIN
任何狀態 ──REMOTE_SYSTEM_NOT_READY──► SPLASH
MAIN ──EXIT──► SPLASH   (死路:只有下一個 HR 能出來)
```

- 狀態名在 `UIAct.js:4-31`(`UI_SM_STATES`),事件在 `UIAct.js:88` 起(`UI_SM_EVENT`)。
- `DEFCONF_MODE` 有子狀態機 `EditStates`(`redux.js:21-81`):`NEUTRAL` 經 `Line_Create`/`Arc_Create`/`Search_Point_Create`/`Aux_Point_Create`/`Aux_Line_Create`/`Loc_Include_Create`/`Loc_Exclude_Create`/`Loc_Reg_Create`/`Obj_Detect_Create`/`Measure_Create` 進入建立狀態,`DefConfAct.EVENT.SUCCESS` → `SHAPE_EDIT`(`LOC_REG_CREATE` 例外,回 `NEUTRAL`),`FAIL` → `NEUTRAL`。
- `INSTINSP_MODE` 在狀態機裡存在,但 `MAINUI.js:2406-2416` 的 `APPMain.render` 只處理 MAIN / DEFCONF_MODE / INSP_MODE —— 進入 INSTINSP_MODE 會畫出空白。實際的「精度驗證」是 MAIN 底下的子頁(見下)。

**機制:** `ECStateMachine` middleware(`redux/middleware/ECStateMachine.js`)對**每一個** action 以 `action.type` 呼叫 `sm.transition()`;狀態有變就先 `next({type:"ev_state_update", data:{p_state,c_state,sm,action}})`,reducer 存進 `UIData.c_state/p_state/sm`(`UICtrlReducer.js:68-87`)。進 MAIN 時清 `inspOptionalTag`。讀目前狀態用 `xstate_GetCurrentMainState(c_state)`(`UTIL/MISC_Util.js:25`)。

### 2.2 畫面路由

| 層 | 檔案 | 內容 |
|---|---|---|
| 根 | `script.jsx` `APPMasterX` | `<APPMain_rdx/>`;未連上核心時蓋 LOGO 啟動畫面(`script.jsx:1673-1690`);右側系統狀態抽屜(核心、相機、DB、周邊列、「下載診斷紀錄」`script.jsx:1705`、BMP carousel 假相機抽屜) |
| 模式 | `MAINUI.js:2343` `APPMain` | 依 `c_state` 選 `MainUI` / `APP_DEFCONF_MODE_rdx` / `APP_INSP_MODE_rdx` |
| MAIN 子頁 | `MAINUI.js:1659` `MainUI` | 本地 `statesTable`(不是 xstate):`RootSelect`、`Inspection`(檢測準備 `InspectionDataPrepare`,`MAINUI.js:344`)、`DeConf`、`InstInsp`(`InstInspUI.js`)、`Calibration`(`CalibrationUI.js`)、`RepDisplay`(`RepDisplayUI.js`)、`Setting`(`Setui_UI`,`MAINUI.js:1217`)。`BackLightCalib` 已註解,`BackLightCalibUI.js` 不可達(其檔頭自述) |

MAIN 掛載時若沒有 `defModelPath`:優先 `getBootDefFile()`(機台設定裡選的開機配方),再來最近開啟的檔案,都沒有就 `data/DEFAULT`(`MAINUI.js:361-388`)。

---

## 3. Redux store

### 3.1 組成(`redux/redux.js:146-171`)

```
combineReducers({ UIData: UICtrlReducer, ConnInfo: ConnectionInfoReducer })
middleware 順序:thunk → MW_API → ECStateMachine → ActionThrottle({time:100,posEdge:true}) → reduxCatch
```

另外 `installDiagProbe(store)` 掛 `window.__DIAG__()`(唯讀記憶體觀測)。

### 3.2 `ConnInfo`(`reducer/ConnectionInfoReducer.js`)

- 存各連線的 **ID 字串**(`CORE_ID`、`CAM1_ID`、`Insp_DB_W_ID`、`DefFile_DB_W_ID`、`uInsp_API_ID`、`uInspESP32_API_ID`、`SLID_API_ID`、`CNC_API_ID`、`Platform_API_ID`)與 `*_CONN_INFO`。
- 只處理 `WS_CONNECTED/WS_UPDATE/WS_DISCONNECTED/WS_ERROR`,且只對 CORE、兩個 DB、Platform、CAM1。`WS_UPDATE` 是合併;同 type 的重複事件被丟棄,唯獨帶 `core_restarted:true` 的會通過(`ConnectionInfoReducer.js:33-42`)。
- **周邊的 `*_CONN_INFO` 欄位仍在初始 state 裡,但永遠是 undefined**;周邊連線狀態搬到 `PerifAPI.js` 的 module store(§5.2)。

### 3.3 `MW_API`:物件註冊表(`redux/middleware/MW_API.js`)

以 `type` 前綴 `MW_API_` 攔截:

| action | 作用 |
|---|---|
| `MW_API_REGISTER {id, api}` | 存進閉包裡的 `WSData[id]`;重複 id 回 `MW_API_ERROR` |
| `MW_API_CALL {id, method, param}` | 直接 `api[method](param)` 並回傳結果;**不往下傳**,所以不受 ActionThrottle 影響 |
| `MW_API_GET_OBJ {id, return_cb}` | `return_cb(api)`,同步 |

`EV_WS_CONNECT` = CALL `connect`,`EV_WS_SEND_BPG` = CALL `send` with `{tl, prop, data, uintArr, promiseCBs}`,`EV_WS_SEND_PLAIN` 給 DB socket 用(`UIAct.js:262-314`)。周邊物件也還註冊在這裡(legacy bridge),但新程式應用 `getPerifAPI(id)`(`perif/PerifAPI.js:159-163`)。

### 3.4 `ActionThrottle`

- `ATData.ATID` 與一般 action 的 `ATID` 都是 undefined → **所有 action 都經過節流**:100 ms 窗口內第一個立即通過(posEdge),其餘排隊到 timer 送出 `{ActionThrottle_type:"flush"}` 時一次放行(`ActionThrottle.js:46-79`)。
- `ActionThrottle_type: "express"` 直接通過;`WSDataDispatch` 的 `ATBundle` 與 def 載入都用 express。
- 狀態機在節流**之前**,所以 xstate 轉移是即時的,而 reducer 可能晚 100 ms 才看到同一個 action。(TEAM_HANDOFF §9.3 稱它「可能吞掉快速 dispatch」—— 依程式碼是延遲而非丟棄,但 flush 時若佇列為空會 `return` 掉 flush 本身,屬正常。)

### 3.5 `UIData`(`reducer/UICtrlReducer.js`)

初始值 `Default_UICtrlReducer()`(`:43-66`):

| 欄位 | 說明 |
|---|---|
| `machine_custom_setting` | `machine_setting.json` 內容(含 `InspectionMode`、DB URL、周邊 conn_info、`def_share_root` 等) |
| `System_Setting` | `info.js` 的預設 + machine_setting 的 `SystemSetting` |
| `edit_info` | 配方編輯與檢測顯示的**全部**狀態(下表) |
| `c_state` / `p_state` / `sm` / `state_count` | xstate |
| `defConf_lock_level` / `quick_verify_active` | 編輯鎖(見下) |
| `FILE_default_camera_setting`、`FILE_lens_calib`、`instrument_mmpp` | 開機載入的檔案 |
| `DICT` | `languages/zh_TW.js` |
| `WebUI_info` | `info.js` 的 build info |

`edit_info`(`UTIL/InspectionEditorLogic.js:2097` `Edit_info_Empty()` 起):`_obj`(**可變的 `InspectionEditorLogic` 實例,放在 Redux state 裡**)、`inspReport`、`reportStatisticState`、`statSetting`、`sig360info`、`img`、`defModelPath`、`DefFileName/Tag/Hash/Hash_pre/Hash_root`、`loadedDefFile`、`locating_engine`、`def_image_reg`、`__loc_include/__loc_exclude`、`__shape_cache`、`roi_refine_points`、各 `matching_*` / `morph_*` / `shape_*` 參數、`__decorator`,以及每幀的 `station`、`si`、`insp_locator`、`insp_timing`(`UICtrlReducer.js:976-1028`)。

重要 action(多在 `actions/DefConfAct.js`):

| action | 效果 |
|---|---|
| `Define_File_Update`(DF 封包) | `Edit_info_reset` 後 `_obj.rootDefInfoLoading(def)`;`keepCurTag` 保留 `inspOptionalTag`(`:1041-1060`) |
| `Inspection_Report`(IR/RP,或 type 為 `binary_processing_group` 的 FL) | 寫每幀欄位,再 `EVENT_Inspection_Report` 更新統計、`inspReport`、detailStatus |
| `Image_Update`(IM) | `edit_info.img`;非請求而來的串流幀加 `fromStream: true`(`:948-955`) |
| `SIG360_Report_Update`/`SIG360_Extraction`(SG) | `_obj.Setsig360info` |
| `Shape_List_Update`、`Edit_Tar_Update`、`Shape_Set`、`EditInfo_Patch`、`DefFileHash_Update`、`Locating_Engine_Update`、各 `*_Update` | 編輯操作 |
| `DefConf_Lock_Level_Update`、`QuickVerify_Active_Update` | 鎖 |
| `StatSettingParam_Update`、`StatInfo_Clear` | 統計 |

**編輯鎖**(`UICtrlReducer.js:892-918`):在 DEFCONF_MODE 且 `defConf_lock_level != 0` 或 `quick_verify_active` 時,只有白名單 action 能通過(level 1 最寬),帶 `IGNORE_DEFCONF_LOCK: true` 的 action 例外。快速驗證 modal 開著時,核心推的 CI/FI 報告會被擋掉,避免改寫編輯器的 `inspReport`(2026-09-24 實測問題)。def 載入用 `IGNORE_DEFCONF_LOCK` 的 ATBundle(`DefConfUI.js:2008-2022`)。

---

## 4. 通訊層(BPG over WebSocket)

### 4.1 封包格式(`UTIL/BPG_Protocol.js`)

- Header 9 byte:`[0..1]` 兩字元 type、`[2]` prop、`[3..4]` pgID(big-endian 16 bit)、`[5..8]` length(unsigned 32 bit,`:10-36`)。
- 編碼 `objbarr2raw(type, prop, pgID, obj, barr)`(`:167-198`):JSON 字串 + `\0` + 可選二進位。
- 解碼:`raw2obj`(JSON,長度越界會裁切並 warn,`:48-76`)、`raw2Obj_IM`(影像)、`raw2obj_rawdata`(`BL`)。
- `map_BPG_Packet2Act`(`:218-336`):IM → `Image_Update`(JPEG/PNG format 1/2/3 存 `jpegBytes` 的**複本**、format 0 為 RGBA `ImageData`)、IR/RP → `Inspection_Report`、DF → `Define_File_Update`、FL(type=`binary_processing_group`)→ `Inspection_Report`、SG → `SIG360_Report_Update`;其他回 undefined。
- **陷阱:**`map_BPG_Packet2Act` 只在 default export 上,`import * as BPG_Protocol` 拿不到(SYSTEM_OVERVIEW §7.4)。`DEF_EXTENSION = "hydef"`(`:371`)。

### 4.2 `BPG_WS` 的請求追蹤(`comm/BPG_WS.js`)

- `send(info)`(`:534-589`):`readyState` 非 OPEN → reject `"Not connected"` 並回 false。pgID 優先用 `data._PGID_`,否則從 0..500 循環計數器挑未使用的。`data._PGINFO_ = {keep:true}` 讓該 pgID 的 session **不在 SS 結束時刪除**(串流與周邊通道用)。送出前在 `reqWindow[pgID]` 記 `{time, pkts:[], promiseCBs, _PGINFO_}`。
- `onmessage`(`:132-532`):每個 pgID:type 計數到 `_rxTally`(`window.__GP_WS__.rxTally()`)。
  - 有 `reqWindow` 項目 → 封包推進 `pkts`,若有 `promiseCBs.onPacket` 逐包回呼(串流進度用,例:核心端 robustness sweep)。收到非 start 的 `SS` → session 結束:有 promise 就 `resolve(stacked_pkts, WSDataDispatch)`,沒有 promise 就 `WSDataDispatch(pkts, true)`(**未請求的推送**)。
  - 沒有項目但是 `SS{start:true}` → 由核心開的 session(例如 CI/FI 串流幀),建立追蹤項。
  - 其他 → `[demux] untracked packet` warn。
- **沒有逾時。** 請求只會在 SS 抵達或 socket 關閉時結算;需要逾時的呼叫端自己包(例 `PerifAPI.sendP`、`loadDefWithImageFallback` 的 5 s)。
- 固定 pgID:檢測串流 `stream_PGID_ = 10004`(`InspectionUI.js:103`);周邊通道 10024(uInsp)、10025(SLID)、10026(CNC)、10027(uInspESP32)。

### 4.3 `WSDataDispatch`(`script.jsx:742-790`)

1. 若批次裡有 `GS` 帶 `camera_state`(核心相機 doorbell)→ `camStatQuery.pokeNow()` + `pokeLinkHealthNow()`。
2. 若有 `GS` 帶 `perif_state`(核心周邊 doorbell,pgID 0xCA12)→ `pokeLinkHealthNow()`。
3. 全部 `map_BPG_Packet2Act`,包成 `{type:"ATBundle", ActionThrottle_type:"express", data:[...]}` dispatch;`unsolicited` 時每個 action 加 `FROM_LIVE_STREAM = true`。

### 4.4 典型請求寫法

```js
// 從 connect 過的元件(props 有 ACT_WS_SEND_BPG 與 CORE_ID)
this.props.ACT_WS_SEND_BPG(this.props.CORE_ID, "LD", 0, { filename: "data/x.json" }, undefined, {
  resolve: (pkts) => { const fl = pkts.find(p => p.type === "FL"); /* ... */ },
  reject:  (e)    => log.warn("[ld] failed", e),     // 斷線時由 failAllPending 觸發
});
// 存檔:二進位放第 5 個參數,ACK 在回來的封包 data.cmd==='SV' 的 ACK/errMsg
dispatch(UIAct.EV_WS_SEND_BPG(CORE_ID, "SV", 0, { filename }, bytes, { resolve, reject }));
```

**存檔一定要看 ACK。** 核心拒絕時回 `{cmd:'SV', ACK:false, errMsg}`;`DefConfUI` 的 `ACT_Report_Save` / `ACT_Cache_Img_Save` 會跳 Modal(`DefConfUI.js:2374-2420`)。

常用 TL:`HR`(握手)、`GS`(查狀態)、`ST`(設定核心旋鈕,多數**不回讀**,見 CAVEATS「運算核心 modal」)、`LD`(讀檔/載 def+影像)、`SV`(寫檔)、`SC`(`log_dump`、`crash_test`)、`RC`(`camera_ez_reconnect`、`bmp_carousel` 等)、`CI`/`FI`(開始/停止檢測串流)、`PD`(周邊通道)。

### 4.5 其他 socket

| 物件 | 檔案 | 用途 |
|---|---|---|
| `DB_WS` ×2 | `script.jsx:830` | 檢測紀錄與 def 上傳;**先寫 IndexedDB(`UTIL/inspDBQueue.js`)再排隊**,確認後刪除,重開頁面會補送 |
| `CoreLogClient` | `comm/CoreLogClient.js` | `ws://…:4091/log`,subprotocol `inspd_log.v1`;指數退避重連,close 1011 不重連 |
| `Platform_API` | `script.jsx:1550` | `platform_api_conn_info.url` |
| `Cam_Stat_Query` | `script.jsx:1248` | 6 s 輪詢相機,doorbell 時立即查;含 `camera_ez_reconnect` 防 livelock 邏輯 |

---

## 5. 周邊 API 層(`src/perif/PerifAPI.js`)

### 5.1 設計(檔頭 `:1-32`)

- 2026-08-16 從 `script.jsx` 抽出。**Link 狀態不進 Redux**:module 物件 + 手寫 subscribe/setState(React 16 沒有 `useSyncExternalStore`)。
- 依賴注入:`initPerifModule({sendBPG, getState})`(`:51-55`,`script.jsx:1519`),之後啟動 30 s 的核心端 link-health 輪詢。
- 所有板子都經核心轉送:WebUI → `PD` 封包 → 核心 perifCH(serial)→ 板子。

### 5.2 Link store

`links[id] = {state, connInfo, machineStatus, machineSetup, deviceState, runningStat, linkHealth, pingSeen, cfgSeen, refusal, setupError, …}`;`state ∈ DISCONNECTED | CONNECTING | CONNECTED | SUSPECT`(`:79-94`)。

| API | 用途 |
|---|---|
| `usePerifLink(id)` | 原始 link 物件(只在該 id 的 entry 換 identity 時 re-render) |
| `usePerifConn(id)` | 舊 `ConnInfo` 形狀的 memo 版本(`linkToLegacyConn`,`:127-155`);SUSPECT 映成 `WS_CONNECTED` + `suspect:true` |
| `getPerifAPI(id)` / `perifGetObj(id, cb)` | 同步取 API 物件 |
| `pokeLinkHealthNow()` | doorbell 觸發 `GS perif_pairing` |

`linkToLegacyConn` 只帶出固定幾個欄位(`type, suspect, machineStatus, refusal, machineSetup, deviceState, runningStat, default_pulse_hz, result_count_rate_recent, linkHealth`),**不含 `setupError`、`pingSeen`、`cfgSeen`**。

狀態列 `_linkToConn`(`script.jsx:302-317`):CONNECTED 但 `pingSeen===false` 或 `cfgSeen===false` → `WS_PENDING`(「尚未回應」/「讀取設定中」);SUSPECT → `WS_SUSPECT`(錯誤色)。結果物件必須帶 `id`,否則列點不開(CAVEATS 2026-08-18)。

核心端健康輪詢 `queryLinkHealthNow()`(`:190-280`):一次只一個 in-flight;把 `perif_pairing.cam_fps_limit` 以 `{type:'cam_limit', fps_mhz}` 轉發給所有板子(變動 >1% 或 25 s heartbeat);`pair.link.suspect` 會把 CONNECTED 降為 SUSPECT(`suspectSrc:'core'`),只有自己降的才由它升回。

### 5.3 類別階層

```
Perif_API_Base                      (:298)
├── uInsp_API        ch 10024       (:870)  uInspMEGA,data/uInspSetting.json
├── uInspESP32_API   ch 10027       (:956)  2nd-gen 分選板,data/uInspESP32Setting.json(不讀)
└── GenPerif_API     ch 10025       (:1446) 通用;CNC 用 ch 10026, data/CNC_Setting.json
    └── SLID_API     ch 10025       (:1464) 坡檢,data/SLID_Setting.json
```

**Base(`Perif_API_Base`)**

| 機制 | 內容 |
|---|---|
| `connect(connInfo)` | publish CONNECTING;若 `loadSettingFileOnConnect()` 且 `machineSetup` 尚未有值 → `LoadFileToMachine()`(**每個 session 只讀一次**);送 `PD {type:'CONNECT', ...connInfo, _PGID_: channel, _PGINFO_:{keep:true}}`。回覆:`CONNECT` → 記 `CONN_ID`,有 `machineSetup` 就先 `set_setup` 再 resync,否則直接 resync;`DISCONNECT`/拒絕(只有 SS `errMsg`)→ 失敗計數 + 退避 3→6→12→24→30 s,拒絕理由 publish 成 `refusal`;`MESSAGE` → 依 `msg.id` 結算 `trackingWindow` |
| `checkReConnection()` | 3 s interval,尊重退避(`:465-469`) |
| `send(data, resolve, reject)` | 需要 `CONN_ID`;`data.id` 由 `findAvailableID()` 配;id 衝突直接 fail(`:632-662`) |
| `sendP(data, timeoutMs=15000)` | Promise 版,逾時會釋放 trackingWindow 槽(`:677-694`) |
| `getFwVersion(timeoutMs)` | `get_fw_version`,**2026-12-08 從 uInspESP32 搬到 base**(`:696-714`,commit `c444aec0`) |
| PING 看門狗 | `ping_interval_ms`(預設 1000,夾 200–30000)×`ping_unanswered_max`(預設 6,夾 1–100),可由 conn_info 設(`:740-764`)。tick 間隔 >1.5× 視為主執行緒被餓死,不計入未回應(`:768-779`)。超過上限 → SUSPECT + 重新 `connect()`(會開關 port、DTR 重置板子) |
| `machineSetupUpdate(info, doReplace)` | 合併/取代 `machineSetup`,有變才 publish,然後**一律** `set_setup`(經 `uinspRegroup`);`ack:false` → publish `setupError`(`:524-571`) |
| `machineSetupReSync()` | `get_setup` → 去掉 `type/id/st/ack` → `machineSetupUpdate(uinspFlatten(ret), true)`;回 Promise(`:582-616`)。**修正 `e1b3d068`:**以前先 `this.machineSetup = ret` 再比較,永遠「沒變」不 publish,畫面一直顯示設定檔內容 |
| `LoadFileToMachine()` | LD 設定檔 → `machineSetupUpdate(file, true)`(推給板子)→ 再 resync,讓板子的回覆最後落地(`:491-518`,commit `96625f95`) |
| `saveMachineSetupIntoFile()` | `SV` 寫 `this.machineSetup` 到設定檔 |
| `diagnoseComm(n, onUpdate)` | n 次循序 PING,回 min/avg/p95/max(「通訊診斷」按鈕) |

**`uInsp_API`(uInspMEGA)**:從連續 PING 的 `res_count` 算 OK/NG/NA 速率(overall 與 recent),publish `result_count_rate_recent`;`default_pulse_hz` 來自設定檔。

**`uInspESP32_API`**(設定存在板子 NVS):

- `loadSettingFileOnConnect() → false`:連線**不推**主機檔案(避免 io_on_level 被洗掉;`:966-980`)。
- `resyncRequiresAck() → true`。
- `machineSetupUpdate(info, doReplace, push=false)`(`:1186-1207`):依 `SETTABLE_KEYS`(`:1133`)拆成 `cfg` 與唯讀 `deviceState`,`machineSetup` 刻意保持 undefined(讓 base 的 CONNECT 不推設定),只有 `push===true` 才送 `set_setup`;**ack 只寫 debug log,不 publish `setupError`**。
- `machineSetupReSync()` = 一直問到有 `cfg` 為止(前 10 次 1 s,之後每 5 s,永不放棄),publish `cfgResyncTries`、`cfgSeen`(`:1079-1129`);`refreshSetup()` 強制再問一次。
- PING 看門狗覆寫(`:1010-1060`):先送 `PD RESYNC`(RESET_PACKET,不動 port)最多 2 次,仍無回應才 reconnect(會重置板子、結束這一輪)。
- 指令包裝:`enterInspMode/exitInspMode`、`light`、`trigCamPulse`、`camSnapWithLight`、`stepperEnable/Disable`、`jog*`、`getRunningStat`(壞回覆保留上一筆)、`getMotionDiag`、`getStateNames`、`getSetupP`、`getSchemaP`、`exportSetupP/importSetupP`、`saveSetupToDevice`(NVS)、`setGateDisable`、`trigPhantomPulse`、`report(tid,cat)`、`setPairingMode`。

**`GenPerif_API`**:`onPingStatus` 空實作(不 publish `machineStatus`,刻意維持舊行為)。

**`SLID_API`**:瀏覽器端 EM_STOP 規則引擎。規則存 localStorage `SLID_EM_STOP_RULE`;`connect()` 時啟動 1 s 的 `checkInfoState()`,在 INSP_MODE 讀 `UIData.edit_info.reportStatisticState`,判斷無物件時間、無可用影像時間、每個量測的 SNG/CNG(連續、模糊連續)計數,觸發時送 `{type:'EM_STOP', keep_ms}`(`:1529-1657`)。所有規則都會被評估並去重(以前 else 分支會漏報)。

### 5.4 SLID 板與韌體的介面事實(由 WebUI 端註解得知)

- SLID 說 **legacy uInspMEGA 方言**;**板子沒有任何持久化**,斷電回編譯預設,靠主機連線時把 `data/SLID_Setting.json` 推回去(`rdxComponent.jsx:1913` 面板文字;HANDOVER_2026-12-08b §6)。
- `get_fw_version` 與 `get_running_stat` 是 2026-12-08 才加入 SLID 韌體的;舊板不回應,UI 一律視為「舊韌體」而非錯誤(`rdxComponent.jsx:1376-1406`、`:1736-1755`)。韌體細節請看韌體參考文件。

---

## 6. 配方(def)編輯

### 6.1 DefConfUI(`src/DefConfUI.js`,5120 行)

- 進入時(`APP_DEFCONF_MODE` mount)送 `ST {CameraSetting:{ROI:[0,0,99999,99999]}, IMG_STREAMING_JPEG_QUALITY:85, …}`(`DefConfUI.js:4322-4330`):**在核心面板調的 JPEG 品質不會活過一趟量測設定**。
- 載入:`loadDefFile()`(`:2005-2066`)→ `loadDefWithImageFallback`(`UTIL/DefLoadWithImageFallback.js`)送 `LD {deffile, imgsrc, down_samp_level}`,依序試 `<path>`、`.png/.jpg/.jpeg/.bmp`,每次 5 s。回覆以 `IGNORE_DEFCONF_LOCK` ATBundle 套用;`defLoadGen` 世代號讓「飛行中被取代」的回覆被丟棄(`invalidateDefLoads`,`:2003`)。
- 主要元件:`DEFCONF_MODE_NEUTRAL_UI`(`:2336`,工具列與 TAKE/SAVE/LOAD)、`GenTarEditUI`(`:3986`,選中 shape 的屬性編輯)、`InspMarginEditor`(`:615`)、`Measure_Calc_Editor`(`:1066`,運算式)、`TakeSetupDialog`(`:2154`)、`DefConfImageSwitcher`(`:4225`)、`migrateDefToShapeBased`(`:1371`)。
- **存檔 `triggerSave`**(`:2545` 起):
  1. `def_image_reg` 缺才用最近的 `inspReport.reports[0]` 種一份(不覆蓋已量測的)。
  2. `defFileGeneration(_ei)`;沒名字就用檔名。
  3. 若目標在 `machine_custom_setting.def_share_root`(Resilio 同步資料夾)→ 先確認「這會存到每一台機器」。
  4. 覆寫本 session 載入的同一檔時,先 `LD` 讀磁碟上的 `featureSet_sha1`,與載入時的 `DefFileHash` 不同 → 提示衝突。
  5. `commitSave`:`SV <path>.hydef`;新檔或重拍(`__img_fresh_capture`)時 `SV {type:"__CACHE_IMG__"}` 寫 `<path>.png` sidecar;更新 `defModelPath`;`DefFile_DB_SEND`(經 IndexedDB 佇列)上傳 DB。

### 6.2 `defFileGeneration(edit_info)`(`UTIL/MISC_Util.js:304-653`)

**送給核心的 def 是從即時編輯狀態產生的,不是磁碟上的 `.hydef`**(CAVEATS A1)。步驟:

1. `{...loadedDefFile, type:"binary_processing_group", featureSet:[_obj.GenerateFeature_sig360_circle_line()]}`;刪舊 `featureSet_sha1`;寫 `name`、`tag`。
2. 寫 `matching_angle_margin_deg/offset_deg/face`;**只在非預設時**寫 `matching_version:"v2"`、頂層 `inspection_downsample`、`sig_match_sim_thres`、`morph_*`、`shape_*` 等(保持舊 def 雜湊不變)。
3. **一律**從 `features[]` 移除 `loc_include`/`loc_exclude`(核心 sig360 parser 遇到未知 type 會讓整份 def 失敗)。
4. `locating_engine === 'shape_based'` 時:每個 shape 經 `convertShapeForShapeBased`(`shapes/_caliperSeed.js`)轉 caliper;幾乎共線的 arc 保留 contour 並 `console.warn`;`__loc_include/__loc_exclude` 多邊形、`roi_refine_points` 只在有值時寫出。
5. `def_image_reg` 寫進 `featureSet[0]`(進雜湊),刪頂層。
6. shape 去掉結果欄位(`SHAPE_RESULT_KEYS`,`:268-273`)。
7. `BACK_SIDE_LIMITS_ENABLED` 關閉時去掉 `_b` 鍵。
8. `__shape_cache` + 抽取區域 + ROI 點 → `featureSet[0].inherentfeatures` 裡的 `{id:100100, type:'sbm_info', name:'@__SBM_INFO__'}`(**在雜湊內**)。
9. `featureSet_sha1 = JSum.digest(featureSet, 'sha1')`;之後才加 `__decorator`(UI 狀態,不進雜湊)。
10. 載入時帶有 SBM 特徵、存出時沒有 → `console.error`。
11. `featureSet_sha1_pre` / `_root` 鏈。

`stampRefImagePath(deffile, edit_info)`(`:226-245`):把 `_ref_image_path` 蓋進要**送核心**的 def-info(存檔本身不帶路徑)。優先序:`__tmp_ref_image_path`(重拍的暫存 sidecar)> 若 `__img_fresh_capture` 則不蓋 > `<defModelPath>.png`。

InspectionUI 進入檢測前會再過濾一次 `loc_include/loc_exclude`(`InspectionUI.js:3613-3620`),並在 FI 下把 `matching_angle_margin_deg=180`、`matching_face=0` 蓋在**複本** `wireDef` 上。

### 6.3 Shape 模組(`src/shapes/`)

- 註冊表 `SHAPE_REGISTRY = {line, arc, search_point, measure, aux_point, aux_line, loc_include, loc_exclude, loc_reg, obj_detect}`(`shapes/index.js:28`),`getShapeModule(type)`、`fieldFor(edit_tar, key)`。
- 每個模組匯出 `type`、`fields`(單一來源:editor + default + normalize + onChange)、`applyDefaults`/`buildWhiteListKey`(`_schemaHelpers.js`)、`draw`、`drawInspection`,以及可選的 `PropertySheet` 元件(例:`line.js` 匯出 `_propertySheet/LinePropertySheet`)。
- 屬性面板有兩條路:有 `PropertySheet` 的 shape 用專屬元件(`DefConfUI.js:4131-4140`;Line/Arc/Measure/SearchPoint/ObjDetect),其餘走舊的 `JsonEditBlock` + `buildSchema(edit_tar, ctx)`(`shapes/propertySheet.js:29-34`)。
- caliper 欄位與預設:`_caliperFields.js`、`_caliperSeed.js`(`EDGE_MIN_STRENGTH`、`convertShapeForShapeBased`)、`_edgeAuto.js`。

**Measure 子型別 scaffolding(`shapes/measure/index.js:180-290`,commit `9c49e870`,2026-12-03)**

- `scaffoldMeasureSubtype(shape, subtype, {reset})`:新屬性面板(`MeasurePropertySheet.jsx:115-120`)與舊 JsonEditBlock 路徑(`InspectionEditorLogic.js:665-671`,`reset:true`)**共用**,不再各寫一份。
- `REF_NEEDED[subtype]` 決定 ref 槽數;各子型別自有欄位 `SUBTYPE_OWNED`(calc→`calc_f`,distance→`ref_baseLine`,angle→`angle_mode/angle_range/nominal_deg`,circle_info→`info_type`,全部都擁有 `ref`)。
- 換子型別時,離開的子型別欄位收進 `subtype_bk[<舊subtype>]`(`SUBTYPE_STASH_KEY`),切回來時還原;`subtype_bk` 會存進 def 檔。
- 新的 angle 預設為向量模式(`signed` / `signed90` / 0)。
- 起因:切到「運算」再切回「角度」,ref 為空,canvas `subObjs[0].pt2` throw,編輯器整個掛掉。

### 6.4 SBM studio

- 唯一的 studio 是 `SBMStudio2.jsx` 的 `SBMSetupView2`(工具列按鈕 `data-testid="sbm-studio-v2"`,`DefConfUI.js:3818`;TAKE 完成後自動開啟)。
- `SBMStudio.jsx` 只剩 `HookCanvasComponent`;**v1 `SBMSetupView` 已於 2026-08-30 移除**(`SBMStudio.jsx:485-493`)。
- 資料仍存在 def:`__loc_include/__loc_exclude`、`def_image_reg`、`roi_refine_points`、`__shape_cache`,存檔走同一個 `defFileGeneration`。輔助:`sbmSweep.js`、`sbmInspectResult.js`、`sbmExpectPose.mjs`、`UTIL/matchThreshold.js`。
- 完整流程見 `UI/WebUI/docs/NEW_OBJECT_FLOW.md`(注意 §11 列出的過時處)。

---

## 7. 檢測畫面與周邊面板

### 7.1 InspectionUI(`src/InspectionUI.js`,`APP_INSP_MODE` `:3387`)

- 依 `machine_custom_setting.InspectionMode`:`FI`/`FI_C` 送 `FI {_PGID_:10004, _PGINFO_:{keep:true}, definfo: wireDef}`,`CI` 送 `CI {...同上}`(`:3634-3720`);每次開始也送 `ST {DEBUG_EMIT:{cal_hits}}`、推 kept-sample groups、推 snap policy(核心每次開檢測都會把 snap 政策歸零)。
- 離開(`:3760-3793`):uInspMEGA 送 `exit_inspection`;uInspESP32 走 `runSequence(api, false)`(`exit_insp_mode` + `plate_freq 0`);`CI {keep:false}` 關串流;`ST {CameraSetting:{trigger_mode:1}}`。
- `componentDidMount` 的 `trigger_mode:0` 已註解(`:3419-3421`,CAVEATS B2)。
- 其他:`InspectionReportInsert2DB`(`:191`,寫 DB 前會先問 def 是否存在)、`SnapPolicyPanel`、`ControlChart`、`DataStatsTable`、`MeasureRankSlider`、`SLID_InspMonitor`、`UInspMiscCtrlPopUp`/`SLIDMiscCtrlPopUp`。

### 7.2 uInspESP32 面板(`component/uInspESP32_UI.jsx`)

- `UINSP_ESP32_UI({pollMs=1000})`(`:891`)與精簡版 `UINSP_ESP32_MINI`(`:3210`)。讀免費、寫要按鈕;只有「存入 NVS」能撐過重開機(檔頭 `:1-12`)。
- 區塊(`FoldCard`):設定備份/移機、背光(相機設定用)、運作調節、站點時序、影格配對(核心端)、統計、診斷;完整設定在 `uInspDeviceSettings.jsx` 的 modal。
- `runSequence(api, on, speed)`(`:762-829`)是**唯一**的啟停序列(InspectionUI 也 import 它):停止 = `exitInspMode` + `plate_freq:0`;啟動 = 速度取「呼叫者給的 > 板子已有的 > `DEFAULT_START_FREQ=8000`」→ `stepperEnable` → `set_setup plate_freq` → 用 `get_setup` 當 barrier 確認 SETPOINT 已寫入 → `enter_insp_mode`。
- 狀態名稱表 `STATE_NAME`(`:50`)與韌體 `SMM_STATE_DECLARE` 同序,新韌體以 `get_state_names` 取代。
- `uinspCfg.js`:flat ↔ grouped(plate/gate/cam/skip_policy)鍵名對照,是 `Peripheral/uInspESP32/tools/uinsp_cfg.py` 的 JS 版,**兩邊要一起改**。

### 7.3 SLID 面板(`component/rdxComponent.jsx` `SLID_UI`,`:1355`)

props:`SIMPLE_CTRL_UI`(系統狀態抽屜裡的 bring-up 面板,`script.jsx:1911`)、`UI_EM_STOP_UI`(規則表)、`UI_EM_STOP_BRIF_INFO_UI`、`on_EM_STOP_state_change`。2026-12-08 新增(commits `5461f41e` `6cf44394` `f242c20b` `60c07aec` `7c71ae0f`):

| 功能 | 位置 | 行為 |
|---|---|---|
| 韌體版本行 | `:1378-1406`、`_FW_INFO_UI` | API 可用時問一次 `getFwVersion(3000)`;回 `git/build/rev` 顯示,`-dirty` 加警示 tag;無回應 → 「舊韌體」;「重新查詢」按鈕 |
| 即時狀態 | `:1736-1755` | 只在 `SIMPLE_CTRL_UI` 掛著時每 1 s `sendP({type:'get_running_stat'}, 2500)`;顯示閘門輸入、輸出(相機/背光/急停)、`gate.accept/width_ng/skip`、運行分鐘;無回應 → 舊韌體 |
| 板端設定編輯 | `:1675-1684`、`:1797-1830` | 8 個時序欄位(單位 ×10 µs);編輯中旁邊顯示「板上 X」;「套用」= `machineSetupUpdate(patch)`,300 ms 後嘗試 `refreshSetup()`;「還原」清除;註明套用只改 RAM、要按 SaveToFile 才留住 |
| GPIO/極性(折疊) | `:1685-1700`、`<details data-testid="slid-pin-editor">` | 相機/背光/急停/閘門輸入的 GPIO、極性 Switch(必須送 bool)、閘門 pinMode(只列 INPUT/INPUT_PULLUP/INPUT_PULLDOWN);舊韌體不回報腳位時顯示 tag |
| 手動拍照 | `:1713-1727` | `BL_ON` → `Cam_Trigger` → `finally BL_OFF`,每步 `sendP` 3 s 並等待 |
| 其他 | | ON/OFF(背光)、STOP(`trigger_EM_STOP`)、通訊診斷、SaveToFile |

### 7.4 其他面板

| 元件 | 說明 |
|---|---|
| `component/CoreStatusPanel.jsx` | 「運算核心」modal:佇列深度、快照遺失計數、慢幀取證(GS `slow_frame` 會回讀)、`ST` 旋鈕(多數**不回讀**,顯示的是此瀏覽器上次送出的值)、`SC log_dump`(固定檔名 `latest_dump.dump`)、trigger_mode 切換、**崩潰測試**(見下) |
| `component/CameraParamPanel.jsx` | 唯一的相機參數編輯器;值來自 `default_camera_setting.json` 而非感測器;`camera_info.setup_failed` 才是「設了沒進去」;ROI 唯讀 |
| `component/CoreLogPanel.jsx` | inspd_log 即時 tail |
| `component/StationRegionPanel.jsx` | 站點檢測區與清空區(不屬於 def) |
| `component/InspSamplePanel.jsx` | 核心保存的樣本 |
| `component/DBStatusPanel.jsx`、`OrphanDefFinder.jsx` | DB 佇列狀態、找出未上傳的 def |
| `component/CustomDisplayPicker.jsx` | 機台設定:從共用目錄選配方 |
| `component/UpdateNotice.jsx` | launcher 裝好新版後提示重開 |
| `perif/PerifStatus.jsx` | `PerifStatusChip` / 面板,唯一畫 link 健康的地方 |
| `component/ComponentBoundary.jsx` | 局部 error boundary(例如 canvas) |

**崩潰測試按鈕**(`CoreStatusPanel.jsx:113-157`、`:349-353`;commits `f5d61ab3`、`74863dce`、`3c9267c6`):第一道 `window.confirm`,第二道是**必須先勾的 checkbox**(原本的 `window.prompt` 在 Electron 不能用,見 §10)。送 `SC {type:'crash_test', mode:'fpe', confirm:'CRASH-ME'}`;**沒有回覆(socket 關閉 → reject)才是成功**;若有回覆,原文顯示核心的 `err`(例如「process 撐過了 crash thread」= 崩潰路徑本身壞了)。

---

## 8. 繪圖、日誌、診斷

### 8.1 Canvas(`src/canvas/`、`EverCheckCanvasComponent.js`)

- `EverCheckCanvasComponent.js`(4316 行):canvas 控制、pan/zoom、hit-test、影像解碼(JPEG bytes → `createImageBitmap`/ImageDecoder)、各模式 canvas(DefConf、Insp、`DrawHook_CanvasComponent` 給 SBM studio)。
- `canvas/CameraCtrl.ts`:檢視相機(DOMMatrix),與 `BPG_Protocol.js` 的硬體 `CameraTransferCtrl` 不同。
- `canvas/renderUTIL.js`:`drawShapeList`(`:831`)逐 shape 呼叫 `mod.draw`,**每個 shape 包在 `ctx.save()/try/catch/finally ctx.restore()`**(`:879-896`),throw 的 shape 被略過、以 id+message 去重記一次 `log.error`(含 id/type/subtype/name/stack),其餘照畫。`drawInspectionShapeList`(`:907`)的量測部分透過 `drawShapeList` 受保護,但非量測 shape 的 `mod.drawInspection(...)`(`:1036`)**沒有**同樣的保護。
- `canvas/overlayKit.js`:疊圖的顏色(依角色而非型別)與尺寸 token;console `OVERLAY_TUNE(...)` 即時調(存 localStorage);`machine_setting.json` 的 `OVERLAY_SIZE` 以 `persist:false` 套用(`BPG_WS.js:278-283`)。
- 繪圖從 `edit_info` 讀(reducer → `_obj` → canvas),不是從 report prop(CAVEATS C1)。

### 8.2 日誌(`UTIL/logger.js`)

- `mkLog(ns)` 回 loglevel logger;`NAMESPACES`(`:50-80`)列出預設等級(`canvas.draw`、`ui.boundary` 預設 warn,`i18n` warn,其他 info)。dev 模式下未註冊的 namespace 會 `console.warn`(`:184-191`)。
- 目前使用但**未註冊**的 namespace:`perif.api`(`PerifAPI.js:41`)、`ui.samplepanel`、`ui.samplegroups`、`ui.orphan`、`ui.dbpanel`、`ui.cusdisp`。
- 執行期控制:`localStorage.setItem('logLevel', 'debug')` / `'logLevel:<ns>'`,或 URL `?logLevel=debug` / `?logLevel:comm.ws=trace`;devtools `__log.verbose(ns)` / `quiet` / `list` / `namespaces` / `set`。
- `UTIL/diagLog.js`:包裝 console,RAM ring 2000 筆(`MAX_ENTRIES`,`:10`);右側抽屜「下載診斷紀錄」(`script.jsx:1705`)匯出。
- 實況:src 裡仍有約 50 處 raw `console.log/error/warn`(例 `PerifAPI.js:446/614/660/816/1656`),不是只有 TEAM_HANDOFF 說的兩處。

### 8.3 QA / 診斷全域

`window.__GP_WS__`(`rxTally()`、`reqWindowIDs()`;`BPG_WS.js:32-38`,**production 也有**)、`window.__DIAG__()`(`UTIL/diagProbe.js`)、`window.__GP_PERIF__`(見 §10 陷阱)、其餘 `__GP_*` 只在 `__DEV_MODE__`。

---

## 9. 建置與工具

### 9.1 Vite 設定

| 檔案 | 用途 | 關鍵 |
|---|---|---|
| `vite.config.mjs` | dev server(`npm run dev`) | port 8081 `strictPort`、`host:true`;`/` 與 `/index.html` 改寫到 `index.dev.html`;**沒有 `base`**;`__DEV_MODE__:'true'`;watch 忽略 `tools/webctl/.userdata`(Windows Chromium 鎖檔會讓 chokidar EBUSY) |
| `vite.config.prod.mjs` | `npm run build` → `dist/` | **`base: './'`**、`__DEV_MODE__:'false'`、`copyResource` 把 `resource/` 複製進 `dist/resource` |
| `vite.config.soak.mjs` | 長跑 bench | 同 prod 但 `__DEV_MODE__` 為 true、輸出 `dist-soak/`,**不可出貨** |
| `vite_build_info.mjs` | 兩者共用 | `virtual:webui-build` 提供 build 資訊 |

共通:`jsxInJs` plugin 讓 `src/**/*.js` 裡的 JSX 能編譯;React classic runtime;`vite-plugin-node-polyfills`(`jsum` 需要 `crypto`);別名 `UTIL`、`JSSRCROOT`、`LANG`、`RES`、`REDUX_STORE_SRC`、`STYLE`。

**為什麼一定要 `./dev.sh web`(或 `npm run build`):** launcher 以 `file://` 載入 WebUI。`dev.sh web` 跑 `npm run build`(`dev.sh:89-97`),用的是有 `base:'./'` 的 prod config。直接 `npx vite build` 會讀 `vite.config.mjs`(無 `base`)產生絕對路徑 `/assets/...`,在 `file://` 下什麼都載不到;也會把 `__DEV_MODE__` 設成 true。`./dev.sh install` 再把 `dist/` 複製到 `export_v2/app/<ver>/WebUI`。

`dist/`、`dist-soak/` 是建置產物,不要手改;`UI/WebUI2/` 是不相干的第二代 TypeScript 專案。

### 9.2 ESLint(`eslint.config.mjs`)

只開三條,檔頭寫明「要加規則必須說出它會抓到哪個 bug」:

- `no-undef`(error):2026-08-16 `usePerifConn is not defined` 出貨一個月才在第一台 SLID 上爆。
- `react/jsx-no-undef`(error):`no-undef` 看不到 JSX 元素名;2026-10-05 `<Select>` 沒 import 讓面板當掉。
- `no-unused-vars`(warn,參數豁免、`_` 開頭與 `React` 豁免)。
- 載入 `react-hooks` plugin 但不開任何規則(只是讓原始碼裡的 disable 註解能解析);`__DEV_MODE__` 宣告為 readonly global。
- 指令:`npm run lint`、`npm run lint:errors`。`npm run typecheck` = `tsc --noEmit`(`allowJs`,檔案以 `// @ts-check` 自選)。

### 9.3 回歸 harness(`tools/webctl/`)

| 層 | 檔案 | 需要什麼 |
|---|---|---|
| unit | `unit_*.mjs`(fmt、defnaming、expectpose、insprate、mmpp、autoexit、no_hardcoded_sel…) | 純 Node |
| daemon | `webctld.mjs`(Playwright Chromium,HTTP API 在 `:8765`,目標 `WEBCTL_URL` 預設 `http://localhost:8081`)、`webctl.mjs` CLI | dev server + 核心 |
| golden | `golden.mjs` | def JSON 序列化 oracle |
| flows | `flows.mjs` | 行為流程(載入/選取/編輯/新增/刪除/進檢測) |
| qa | `qa/run.mjs` + `qa/r*_*.mjs` | 對 `__GP_*` hook |
| 全套無硬體 | `suite_nohw.mjs` | |
| `npm test` | `regress.mjs` = golden + flows,fixture `fixtures/caliper_verify_tagged` | daemon 已啟動 |

共用的「進檢測畫面」實作在 `lib_enter.mjs`。選元素用 `data-testid`,不要用位置/文字(CAVEATS 2026-08-18)。daemon 只有一個分頁,**一次跑一個腳本**;同時連核心需要 `INSP_ALLOW_MULTI_CLIENT=1`。另有大量 `_*.mjs` 一次性探針與實驗輸出,不是測試套件的一部分。

---

## 10. 陷阱 / 不要被誤導

1. **不可使用 `window.prompt`。** Electron 不實作它,而且是**拋例外**不是回 `null`:2026-12-08 現場 console 實測 `Uncaught Error: prompt() is and will not be supported.`。未捕捉的例外中斷整個呼叫鏈,崩潰測試按鈕因此從來沒送出過指令,表現得像「核心拒絕」。操作員另回報:Windows 上用過 prompt 之後,其他輸入會失效。這些機台是觸控螢幕,要第二道確認請用 checkbox;要輸入文字用面板內的 antd `Input`/Modal。`window.confirm`、`window.alert` 可用。(`CoreStatusPanel.jsx:128-131` 的註解寫「回傳 null」,與實測不符。)
2. **核心只服務一個 WebSocket client。** 1006 先想第二個連線(分頁、harness、工具),不是網路(§1.6)。
3. **核心重啟 ≠ 恢復運轉。** 重連後核心沒有 def;狀態列核心圖示為錯誤色,必須重新進檢測(`BPG_WS.js:161-187`)。
4. **送核心的 def 是 `defFileGeneration(edit_info)`,不是磁碟檔。** 「我已經從檔案刪掉了」不影響核心收到的東西(CAVEATS A1)。
5. **`edit_info._obj` 是放在 Redux state 裡的可變物件**;很多 reducer 分支直接改 `newState.edit_info...` 再回傳淺拷貝。不要假設 reference equality 代表沒變。
6. **ActionThrottle 會把同一個 100 ms 內的第二個以後的 action 延後**;要立即生效用 `ActionThrottle_type:"express"`。狀態機在節流之前,轉移不會被延後(§3.4)。
7. **編輯鎖會吃掉 action。** DEFCONF_MODE 下 `defConf_lock_level != 0` 或快速驗證開著時,非白名單 action 被 reducer 直接丟棄;自己的顯示 action 要帶 `IGNORE_DEFCONF_LOCK:true`。
8. **BPG 請求沒有逾時。** 核心不回 SS 的請求會永遠掛著(直到斷線)。需要逾時就自己包。
9. **周邊 link 狀態不在 Redux。** `ConnInfo.*_API_ID_CONN_INFO` 永遠 undefined;用 `usePerifLink`/`usePerifConn`。新增 link 欄位時記得 `linkToLegacyConn` 只轉出固定欄位(§5.2)。
10. **React 16:沒有 `useSyncExternalStore`**,照 `usePerifLink` 的寫法。`useEffect` 依賴自己會 set 的 state(且回覆是新物件)= 無限迴圈(CAVEATS,實測 420 GS/s)。
11. **`uInspESP32` 的設定在板子 NVS,不要建立 `data/uInspESP32Setting.json`。** `loadSettingFileOnConnect()` 回 false 就是為了不讓主機檔案覆蓋板子(io_on_level 事件)。SLID 則相反:板子沒有持久化,主機檔案是唯一紀錄。
12. **base 類別的 `machineSetupReSync()` 會回寫。** 它把板子的 `get_setup` 回覆交給 `machineSetupUpdate(…, true)`,而 base 的 `machineSetupUpdate` 無條件送 `set_setup`(`PerifAPI.js:533`)。所以對 uInspMEGA / SLID / CNC,每次「讀設定」都附帶一次把同樣內容寫回板子。uInspESP32 的覆寫版預設不送。
13. **`set_setup` 的 ack 不保證每個鍵都生效。** SLID 韌體的 `JSON_SETIF_ABLE` 對型別不符的鍵靜默忽略(所以極性必須送 bool,`rdxComponent.jsx:1876-1879`)。uInspESP32 會以 `ack:false, unknown:…` 拒絕整份文件。
14. **`APP_DEFCONF_MODE` 進入時把 `IMG_STREAMING_JPEG_QUALITY` 設回 85**(`DefConfUI.js:4325`)。
15. **`MAIN` 收到 `EXIT` 會回 `SPLASH`,只有下一個 `HR` 能出來**(`redux.js:105-110`)。
16. **`window.__GP_PERIF__` 在 dev 與 production 意義不同。** constructor 無條件設成 uInspESP32 實例(`script.jsx:1534`);dev 模式另有非同步 import 把它改成 `getPerifAPI` 函式(`script.jsx:199-202`),通常後到而蓋掉前者。寫 harness 時先 `typeof` 檢查。
17. **改 `UTIL/` 不會 hot-reload**,要硬重新整理(CAVEATS D1)。重複的 class member 後者靜默獲勝,讀 Vite 啟動時的 `Duplicate member` 警告(D2)。
18. **合成 `.click()` 對 div 型控制項無效**;antd 關閉的 modal 仍留在 DOM,判斷可見要量高度(CAVEATS D6、2026-08-18 兩條)。
19. **`npx vite build` 不等於正式建置**(§9.1)。
20. **離開檢測畫面時 `ACT_WS_GET_OBJ(uInspESP32_API_ID)` 永遠拿得到物件**(每台機器都註冊),`api===undefined` 的「不是 v2 機台」判斷不會成立;在非 v2 機台上 `runSequence(api,false)` 會送出必然失敗的指令(`exitInspMode` 的 Promise 沒有 catch,未連線時產生 unhandledrejection)(`InspectionUI.js:3783-3787`)。影響僅為 log 噪音,未見功能錯誤。

---

## 11. 過時聲明登記簿

| 文件 | 過時的話 | 現況(證據) |
|---|---|---|
| `UI/WebUI/docs/TEAM_HANDOFF.md` §5 | BPG_WS 與 CoreLogClient「都有指數退避的自動重連」 | BPG_WS 是**固定 10 s**(`comm/BPG_WS.js:117-121`);只有 CoreLogClient 有退避(`comm/CoreLogClient.js:150`) |
| `TEAM_HANDOFF.md` §5 | 「Promise-keyed request/response over an `id` field」 | BPG 以 header 的 **pgID** 追蹤(`BPG_WS.js:543-575`);`id` 是周邊 PD 訊息層的(`PerifAPI.js:647-654`) |
| `TEAM_HANDOFF.md` §6 | 「No raw `console.log` anywhere in src/,只有 script.jsx 兩處例外」 | 約 50 處 raw console 呼叫,例 `PerifAPI.js:446,614,660,816,1656` |
| `TEAM_HANDOFF.md` §6 NAMESPACES | 列表為權威 | 實際註冊表多了 `ui.uinsp2/ui.camparam/ui.core/ui.update`,且 `perif.api` 等 6 個使用中的 namespace 未註冊(`UTIL/logger.js:50-80`) |
| `TEAM_HANDOFF.md` §3 | `canvas/CameraCtrl.js` | 檔案是 `canvas/CameraCtrl.ts` |
| `TEAM_HANDOFF.md` §9.3 | ActionThrottle「可能吞掉」快速 dispatch | 依程式碼是延後到 flush,不是丟棄(`redux/middleware/ActionThrottle.js:46-79`)(是否在某些情況真的遺失:未驗證) |
| `WEBUI_CAVEATS.md` C2 | FI 在 reducer 丟掉 NA 報告(`reportSkip = FI && NA/UNSET`) | 條件已註解,`reportSkip` 固定為 `false`(`UICtrlReducer.js:972`、`:1032-1033`) |
| `UI/WebUI/docs/NEW_OBJECT_FLOW.md` §5、§8、§8.5、§9 | 「v2 是 v1 的整份複製,兩顆按鈕都留著」、`sbm-studio-v1` testid、「studio v1(後備)`SBMStudio.jsx`」 | v1 `SBMSetupView` 於 2026-08-30 移除(`SBMStudio.jsx:485-493`);只有 `sbm-studio-v2`(`DefConfUI.js:3818`) |
| `src/SBMStudio2.jsx:1-8`、`src/DefConfUI.js:24-28`(程式內註解) | 「v2 runs BESIDE v1… both buttons stay」 | 同上;註解本身過時 |
| `src/SBMStudio.jsx:1-5`(註解) | loc_include/loc_exclude 是 shapeList 裡的 shape | 已改為 `edit_info.__loc_include/__loc_exclude`(`MISC_Util.js:460-473`、`SBMStudio2.jsx` 檔頭) |
| `InspectionCore/docs/ARCHITECTURE.md` §3.2 | WebUI 的追蹤窗在 `script.jsx` 的 `this.trackingWindow[id]` | BPG 追蹤是 `comm/BPG_WS.js` 的 `reqWindow`;`trackingWindow` 是 `perif/PerifAPI.js` 的周邊訊息追蹤 |
| `ARCHITECTURE.md` §3.1 | GS 輪詢 `{camera_info, version, …}` 在 BPG_WS.js | BPG_WS 每秒輪詢的是佇列/快照/慢幀/路徑(`BPG_WS.js:53-54`);`camera_info` 由 `Cam_Stat_Query`(`script.jsx:1247` 起,6 s)查 |
| `InspectionCore/Core0_1/wiringPanel.cpp:14812-14813`(核心註解) | 「The WebUI's auto-reconnect retries every 5s」 | WebUI 是 10 s(`BPG_WS.js:121`) |
| `docs/SYSTEM_OVERVIEW.md` §2 埠位表 | 4090「WebUI 的唯一通道」 | WebUI 也連 4091(`CoreLogPanel.jsx:47-51`)與 machine_setting 指定的 DB / platform WebSocket |
| `InspectionCore/docs/HANDOVER_2026-12-08.md` §1.3 | 「SLID 沒有 `get_fw_version`」 | 同日稍後已加入 SLID 韌體,WebUI 也已能問(`PerifAPI.js:696-714`、`rdxComponent.jsx:1378-1406`);該 handover 自己在 §1.4 之後也提到。韌體端未由本文驗證 |
| `src/perif/PerifAPI.js:1195-1199`(註解) | 「machineSetupReSync() assigns `this.machineSetup = ret` BEFORE it calls this method」 | `e1b3d068` 之後已不再先賦值(`PerifAPI.js:612`) |
| `src/component/CoreStatusPanel.jsx:121-123`(註解) | 「The second one is typed」 | 第二道確認已改為 checkbox(`:136`、`:349-353`) |
| `src/component/rdxComponent.jsx:1662-1674`(註解)與 commit `6cf44394` | 「after a write the board is asked again」 | 對 SLID 不成立,見下方「疑似 bug」第 1 條 |

### 疑似 bug(從程式碼讀出,未在機台上重現)

1. **SLID「套用」後不會重新讀板子。** `applySetup` 呼叫 `a2.refreshSetup()` 前檢查 `typeof === 'function'`(`rdxComponent.jsx:1811`),但 `refreshSetup` 只定義在 `uInspESP32_API`(`PerifAPI.js:1095`),`SLID_API`/`GenPerif_API`/base 都沒有。結果:畫面顯示的是 `machineSetupUpdate` 本地合併後的值(即使用者輸入的值),而不是板子實際接受的值 —— 與面板自己宣稱的「只顯示板子說的」相反。改用 `machineSetupReSync()`(base 版回 Promise)即可。
2. **uInspESP32 面板的「設定沒有套用」橫幅永遠不會出現。** `uInspESP32_UI.jsx:1045` 讀 `CONN.setupError`,而 `CONN = usePerifConn(...)`(`:894`)經 `linkToLegacyConn`,它不轉出 `setupError`(`PerifAPI.js:127-141`);何況 `uInspESP32_API.machineSetupUpdate` 對 ack 只寫 debug log、不 publish `setupError`(`PerifAPI.js:1203-1206`)。SLID 面板同樣看不到 base 版 publish 的 `setupError`(它用的也是 `usePerifConn`,且只顯示本地 `setupErr`)。
3. **canvas 保護不完整。** per-shape try/catch 只在 `drawShapeList`;`drawInspectionShapeList` 裡非量測 shape 的 `mod.drawInspection` 沒有保護(`renderUTIL.js:1025-1036`),一個 shape throw 仍可能讓檢測畫面整幀失敗。
4. **`SLID_API.trigger_EM_STOP()` 在 `machineSetup` 未定義時會 throw**(`PerifAPI.js:1653` 讀 `this.machineSetup.EM_STOP_keep_ms`)。設定檔不存在且 resync 尚未回來時,規則引擎觸發急停會在 1 s timer 裡丟例外而沒送出 EM_STOP。發生機率:未驗證。
5. **`defFileGeneration` 的 `featureSet_sha1_root`** 在 `DefFileHash_root` 未定義時讀 `edit_info.featureSet_sha1_pre`(`MISC_Util.js:642-646`),此鍵在 `edit_info` 上似乎從未被設定(其他地方用的是 `DefFileHash_pre`)。是否為筆誤:未驗證。

---

## 12. 未驗證清單

- 核心是否在握手後週期性送 `HR`(影響 SPLASH 能否在不斷線的情況下離開)。
- ActionThrottle 是否在任何情況下真的丟棄 action(§3.4、§11)。
- SLID / uInspESP32 韌體端的指令集與 `JSON_SETIF_ABLE` 行為 —— 只依 WebUI 端註解描述,以韌體參考文件為準。
- §11「疑似 bug」五條都只是讀程式碼的結論,沒有在機台或 harness 上重現。
- 本次未執行 npm / vite / eslint / harness(依任務限制),所有關於建置輸出的描述來自設定檔與 `dev.sh` 原始碼。
