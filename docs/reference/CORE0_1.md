# Core0_1 參考手冊(檢測核心 visSele.exe)

> 撰寫日期 2026-12-08,對照 commit `4f263382`(master)。
> **以程式碼為準。** 本文每個具體敘述都盡量附 `檔案:行號`;行號會隨修改漂移,
> 漂移時以函式名/字串 grep 為準。標「未驗證」的項目是讀碼推不出、也沒有實測的。
> WebUI、Electron launcher/打包、ESP32 韌體由其他文件負責,本文只寫到介面為止。

---

## 目錄

1. [Core0_1 是什麼、怎麼啟動](#1-core0_1-是什麼怎麼啟動)
2. [執行緒與交接](#2-執行緒與交接)
3. [網路介面(埠、綁定位址、誰連)](#3-網路介面)
4. [BPG 協定](#4-bpg-協定)
5. [檢測管線:frame → 判定 → 周邊](#5-檢測管線)
6. [周邊連結(uInspMEGA / uInspESP32)](#6-周邊連結)
7. [日誌與崩潰路徑](#7-日誌與崩潰路徑)
8. [設定檔與 data/ 目錄](#8-設定檔與-data-目錄)
9. [建置](#9-建置)
10. [環境變數總表](#10-環境變數總表)
11. [陷阱 / 不要被誤導](#11-陷阱--不要被誤導)
12. [過時聲明(現有文件 vs 程式碼)](#12-過時聲明)
13. [附錄:原始碼地圖、近期變更](#13-附錄)

---

## 1. Core0_1 是什麼、怎麼啟動

### 1.1 組成

| 模組 | 目錄 | 角色 |
|---|---|---|
| `visSele` 執行檔 | `InspectionCore/Core0_1/` (`main.cpp` 236 行、`wiringPanel.cpp` 16,434 行、`camTrigAugment.cpp`) | 主程式:WS 伺服器、BPG 指令分派、檢測管線、周邊連結、CLI 工具 |
| `inspd_log` 執行檔 | `InspectionCore/logctrl/inspd_log_main.cpp` + `inspd_log_ws.cpp` | 日誌 drainer 子行程:讀共享記憶體 ring、寫 `insp.log`、寫 dump、4091 log WS |
| `logctrl` 靜態庫 | `InspectionCore/logctrl/` | `LOGx` 巨集、shm ring 生產端、崩潰處理器(Win/POSIX)、drainer spawn/監看 |
| `BPG_Protocol` / `ws_server` | `InspectionCore/BPG_Protocol/` + `contrib/cwebsocket` | BPG 封包框架、WebSocket 伺服器(core 4090 與 drainer 4091 共用) |
| `CameraLayer` | `InspectionCore/CameraLayer/` | 相機抽象:HikRobot、MindVision、Aravis、BMP/BMP_carousel(假相機)、UVC |
| `MatchingEngine` | `InspectionCore/MatchingEngine/` | 定位 + 量測 + 判定(`FeatureManager_sig360_circle_line.cpp` 等) |
| `shape_based_matching` | `InspectionCore/contrib/shape_based_matching`(**git submodule**,`.gitmodules`) | SBM 定位器:line2Dup 粗定位 + ROI refine + ICP |
| `sbmlite_locator` | `InspectionCore/contrib/sbmlite_glue` + `contrib/licheerv-vision`(**私有 submodule**,沒有就編 stub) | 選用的 SBM lite 定位器,見 `InspectionCore/docs/SBM_LITE_LOCATOR_2026-12-21.md` |
| `common_lib` | `InspectionCore/common_lib/` | `ImageSampler`、UART/TCP 實體層、JSON 串流分框層(`Data_Layer_Protocol.cpp`) |

`_VERSION_` 寫死為 `"1.2"`(`wiringPanel.cpp:103`),真正可追的身分是 build hash(§9.3)。

### 1.2 行程模型

```
launcher (Electron)
  └─ spawn  <app>/<ver>/Core/visSele.exe chdir=<workingDir>      cwd=<app>/<ver>/Core
        │   env: INSP_CONTROL_PORT=4098 (+INSP_PERIF_CONSOLE 若 launcher 環境有)
        │
        ├─ CreateProcess  <exe 目錄>/inspd_log   (CREATE_NEW_PROCESS_GROUP)
        │        繼承環境:INSP_LOG_DIR=<workingDir>/data, INSP_LOG_PARENT_PID=<pid>
        │
        └─ 共享記憶體:insp_log_ring(16 MB)、insp_log_ring_modules、insp_log_ring_frames
```

- launcher 端的啟動配方在 `scripts/boot.js:36-79`:`cwd:'Core'`(相機 SDK 的 DLL / `.cti` 在 exe 旁)、`args:[chdir=<workingDir>]`、控制埠 4098。
- drainer 路徑取 `argv[0]` 的目錄 + `inspd_log`(`main.cpp:144-149`)。
- drainer 以 `CREATE_NEW_PROCESS_GROUP` 起,讓 console 的 Ctrl+C 只殺 core、drainer 活下來寫最後的 dump(`logctrl.cpp:659-675`)。
- drainer 靠 `INSP_LOG_PARENT_PID` 開 parent handle 偵測 core 死亡(`logctrl.cpp:650-655`、`inspd_log_main.cpp:1084-1087`);拿不到 PID 才退回 60 s heartbeat(`inspd_log_main.cpp:1200-1215`)。
- core 每 5 s 檢查 drainer 是否還活著,死了就重開 stderr 並 respawn(`logctrl.cpp:726-752`,由 `main.cpp:197` 啟動)。

### 1.3 `main()`(`main.cpp:123-235`)依序做的事

1. `win_optout_power_throttling()`:關閉 Windows 對背景行程的 EcoQoS 降頻(`main.cpp:94-120`);`INSP_ALLOW_THROTTLE=1` 取消。
2. **log daemon 預設開**(`INSP_LOG_DAEMON=0` 才關,`main.cpp:139-140`):
   - 若 `INSP_LOG_DIR` 未設,掃 argv 找 `chdir=`,把 `INSP_LOG_DIR` 設成 `<chdir>/data`。Windows 上**同時**用 `_putenv_s`(本行程 `getenv` 看得到)與 `SetEnvironmentVariableA`(子行程繼承)(`main.cpp:161-184`)。
   - `log_open_shm_ring(nullptr,0)`(預設 16 MB、名稱 `insp_log_ring`,`main.cpp:185`)。
   - `log_install_crash_handlers()`(`main.cpp:186`)。
   - `log_spawn_drainer()`;成功才關掉同步 stderr sink(`INSP_LOG_KEEP_STDERR=1` 保留),並啟動 drainer 監看(`main.cpp:187-198`)。
3. `INSP_LOG_NO_STDERR=1` 獨立關 stderr(`main.cpp:203-204`)。
4. `return cp_main(argc, argv)`(`main.cpp:234`)。

### 1.4 `cp_main()`(`wiringPanel.cpp:15543-16434`)與命令列

**處理順序很重要:headless 工具全部在 `chdir=` 之前處理並直接 `return`**,所以它們讀的 `data/` 是**啟動時的 cwd**,不是 `chdir=` 指的目錄(見 §11)。

| 參數 | 位置 | 行為 | 結束碼 |
|---|---|---|---|
| `--crash-test [segv\|wild\|abort\|fpe\|throw]` | `:15555-15558` | 故意崩潰,驗證 dump + 符號化;預設 `segv`。實作 `trigger_test_crash()`(`:15509-15541`),`fpe` 用內嵌組語 `idivl` 保證真的除以零 | 崩潰 |
| `--init-data [srcdir]` | `:15577-15629` | 把 `init_data/`(預設)中 `data/` **缺少**的檔案複製過去,**絕不覆寫**;跳過 `.md` | 0 / 1(有失敗)/ 2 |
| `--insp <img> <def> <out.json> ['{perturb}'] [--calib def\|local\|PATH]` | `:15664-16076` | 離線單張檢測。載入 `data/machine_setting.json` 的 `inspection_region` + `clean_regions`、`data/lens_calib.json`、`data/field_calib.json`;支援 `.xreps` 紀錄重播(採紀錄的 camera_param / lens) | 0 / 2 用法 / 3 圖 / 4 def / 5 perturb JSON / 6 `--calib` 檔不能載 |
| `--sbm-train <def> <out>` | `:16085-16139` | 在 `ShapeExtractWindow(true)` 內重新萃取 SBM 特徵,寫回 `@__SBM_INFO__.shape_cache`;in==out 需 `INSP_SBM_TRAIN_INPLACE` | 0 / 2 / 3 / 4 |
| `--convert <old> <new>` | `:16143-16157` | sig360 def → shape_based def | 0 / 2 / 4 |
| `--convert-test <old> <alt.png> [diff.json]` | `:16162-16192` | 新舊 def 在同一張圖上跑、數值比對 | 0 / 2 / 3 / 4 |
| `--insp-cont <def> [N] [driver] [folder]` | `:16204-16262` | 用真相機或 BMP carousel 連續跑 N 張,印每張耗時 | 0 / 2 / 3 / 5 / 6 |
| `CamInitStyle=0\|1\|2` | `:16312-16333` | 設 `CamInitStyle`;**但 `getCamera()` 收到後完全不用這個參數**(`:14928` 起,只看 `camLayerMan.discover()` 結果) | — |
| `port=<n>` | `:16335-16341` | WS 埠,預設 4090(`:2552`) | — |
| `chdir=<dir>` | `:16343-16360` | `chdir()`;**失敗就 `return -1` 拒絕執行**(不會在錯的 data/ 上跑) | -1 |
| 其他 | `:16371` | `LOGW("arg[%d] not recognised")`,忽略 | — |

接著:Windows `WSAStartup`(`:16284-16300`)、`signal(SIGINT/SIGTERM, sigroutine)`、忽略 `SIGPIPE`(`:16427-16431`),進入 `mainLoop(true)`(`:16433`)。

`--insp` 的站台閘門開關:`INSP_CLEAN_REGIONS=0` 只略過 clean 區;`INSP_AREA_BYPASS=1` 連 `inspection_region` 一起略過(`:15690-15720`)。報告 0 物件時會 LOGE 提示這兩個開關。`INSP_LOOP_N`、`INSP_PROF` 是剖析用的重跑次數。

### 1.5 `mainLoop()`(`wiringPanel.cpp:15011-15293`)

1. 開 WS 伺服器 `m_BPG_Link_Interface_WebSocket(ws_port)`;建構子在 bind 失敗時 throw(`BPG_Link_Interface_WebSocket.cpp:31-40`),這裡每 5 s 重試(`:15018-15035`)。**此時尚未起任何 worker、也還沒開 4098。**
2. 啟動 worker 執行緒(§2)。`frame_ring_open()` 在 snapshot 執行緒之前(`:15049`)。
3. `INSP_CV_THREADS` 固定 OpenCV 執行緒數(`:15072-15083`)。
4. 取相機:`getCamera()` 失敗就每 1 s 重試,**無上限**(`:15103-15110`)。之後 `bpg_pi.camera = camera`,`CameraSettingFromFile(camera,"data/")` 讀 `data/default_camera_setting.json`(`:15127`、`:9215-9221`)。
5. 開機自動載入 `data/lens_calib.json`(沒有就 LOGE 但繼續,`:15148-15159`)。
6. 讀 `data/machine_setting.json` → `setup_machine_setting()`(`:15162-15169`、`:4079`)。
7. 若 listen socket < 0 → `return -1`(`:15193-15197`)。
8. 主執行緒進入 `select()` 迴圈(200 ms timeout)→ `ifwebsocket->runLoop()`;**所有 BPG 指令都在這條執行緒上執行**(`:15222-15265`)。
9. `g_shutdownRequested`(SIGINT/SIGTERM 或 4098 `shutdown`)→ `terminationFlag=true`、睡 300 ms、`log_request_shutdown_dump()`、`_exit(0)`(`:15278-15290`)。**沒有任何執行緒被 join**,`ifwebsocket` 故意不 delete。

---

## 2. 執行緒與交接

### 2.1 長駐執行緒

| 執行緒 | 進入點 | 起於 | 優先序類別 | 做什麼 |
|---|---|---|---|---|
| main / select | `mainLoop` 迴圈 | — | — | WS accept/recv、BPG 分派(`toUpperLayer_dispatch`,`:4689`),所有 TL handler 在此同步執行 |
| inspection | `ImgPipeProcessThread` (`:14606`) | `:15040` | `TP_INSPECT` | `inspQueue.pop_blocking` → 抱 `camera_lifetime_lock` 呼叫 `ImgPipeProcessCenter_imp`(`:14641-14644`);每輪 try/catch,例外只記 log 不退出 |
| preview | `ImgPipeDatViewThread` (`:13168`) | `:15042` | `TP_PREVIEW` | `datViewQueue` → `InspResultAction` 送 SS/RP/IM 給訂閱者,依 OK/NG/NA 限 FPS |
| snapshot-save | `InspSnapSaveThread` (`:12927`) | `:15050` | `TP_BULK` | `inspSnapQueue` → 寫 frame ring(`frame_ring_push`,`:12966`)、kept-sample 緩衝、選配的磁碟快照 |
| perif-send | `PerifSendThread` (`:12833`) | `:15053` | `TP_DEADLINE` | `perifSendQueue` → `perifDeliverResult` 寫序列埠;`INSP_PERIF_POLL_US` 改為輪詢 |
| perif-ping | `PerifPingThread` (`:12695`) | `:15054` | `TP_DEADLINE` | 每 100 ms(`:12692`)若鏈路安靜就送 `{"type":"ping"}`;每 20 拍送一次 `comm_lost_backup{host_timeout_ms:1000}` 武裝板子看門狗;處理 auto-resync(§6.5) |
| cam-state watch | `CamStateWatchThread` (`:12495`) | `:15057` | 預設 | 每 1 s 取樣相機/周邊狀態,變化時推門鈴(pgID `0xCA11`/`0xCA12`,`:12459`、`:12466`) |
| perif-watchdog | `PerifWatchdogThread` (`:12413`) | `:15084` | `TP_DEADLINE` | 每 2 ms(`DOG_PERIOD_US`,`:1099`)醒一次,只量自己遲到多少(排程延遲計) |
| slow-frame-save | `SlowFrameSaveThread` (`:12373`) | `:15085` | `TP_BULK` | 把超時 frame 寫成 `data/slowframes/*.png`(門檻 `INSP_SLOW_FRAME_MS`,預設 0 = 不存) |
| perif console | `PerifConsoleThread` (`:11215`) | `:15096` | 預設 | 只有設 `INSP_PERIF_CONSOLE=<port>` 才開(否則立刻 return,`:11217-11220`) |
| control socket | `ControlSocketThread` (`:11574`) | `:15099` | 預設 | 127.0.0.1:4098,launcher 監督用(§3) |
| drainer watch | `log_start_drainer_watch` lambda | `logctrl.cpp:729` | 預設 | 每 5 s 檢查 drainer,死了 respawn |
| 相機 driver 執行緒 | SDK 內部 / `CameraLayer_HikRobot_Camera::imgQThreadFunc`(`CameraLayer_HikRobot_Camera.cpp:778`)等 | — | — | frame callback `CameraLayer_Callback_GIGEMV`(`:9643`)在此執行 |
| UART rx | `Data_UART_Layer::recv_data_thread`(`Data_Layer_PHY.cpp:339`) | PD CONNECT 時 | — | 讀序列埠 → JSON 分框 → `PerifChannel` → 推 PD 給 WS 端 |
| 一次性 | `crash_test` 的崩潰執行緒(`:7844`)、`SW` sweep(`:6495`)、`:1889`、`:7657` 等 | — | — | 短命 |

### 2.2 佇列(全部是 `TSQueue`,滿了 drop,不回壓相機)

| 佇列 | 容量 | 宣告 | 生產者 → 消費者 |
|---|---|---|---|
| `inspQueue` | 10 | `:398` | 相機 callback → inspection。滿了丟**最舊**的(`:9951-9980`);另有 `imageQueueSkipSize` 閘門在 callback 開頭直接拒收(`:9648-9656`) |
| `datViewQueue` | 10 | `:399` | inspection → preview |
| `inspSnapQueue` | 5 | `:400` | preview(`InspResultAction`)→ snapshot-save |
| `perifSendQueue` | 256 | `:454` | inspection → perif-send(`:14250`);`INSP_PERIF_DIRECT_SEND=1` 改在 inspection 執行緒內直接送(`:14235-14246`) |
| `slowFrameQueue` | 4 | `:1031` | inspection → slow-frame-save |

`imageQueueSkipSize`:CI/SI 設為 1(只留最新一張,`:6900`),FI 維持 `inspQueue.capacity()`(`:6835`)。

### 2.3 優先序

`setThreadPriority()`(`:1452-1480`)用 `pthread_setschedparam(SCHED_RR)`,依類別取平台範圍的 90%/70%/35%/最低。失敗會 `LOGE`。CORE0_1_CAVEATS(2026-08-18)記錄 **Windows 上全部失敗 `rc=129`**;目前 Windows 實際是否生效 **未驗證**(程式沒有 Windows 專屬分支)。macOS 另外在 perif-send/watchdog 設 `QOS_CLASS_USER_INTERACTIVE`(`:12416`、`:12836`)。

### 2.4 鎖

- `MT_LOCK` **是 no-op**:`mainThreadLock_lock()` 第一行就 `return 0`(`:1482-1484`)。
- `bpg_pi.subscribersLock`:peer 集合、`default_peer`、`perifCH->conn_peer`;順序 `subscribersLock → linkLayerLock`(`include/main.h:265`)。
- `camera_lifetime_lock`:inspection 每張 frame 全程持有(`:14641`);相機替換時寫。
- `matchingEnglock`:def 重載/`SF`/`--sbm-train` 時持有。
- `perif_tx_lock`:所有寫序列埠的地方(ping、send、CLOSING 時的 `save_counters`)。
- `g_station_cfg_lock`:`inspection_region`/`clean_regions` 換入。
- SYSTEM_OVERVIEW §6 列出的完整鎖序 `camera_lifetime_lock → matchingEnglock → (subscribersLock → linkLayerLock) → image_send_lock → per-conn sendMutex`,本文只驗證了括號內那段(**其餘未驗證**)。

---

## 3. 網路介面

| 埠 | 誰開 | 綁定位址 | 協定 | 誰連 | 預設 |
|---|---|---|---|---|---|
| **4090** | visSele | **127.0.0.1**(`INSP_WS_BIND_ANY=1` 改回 INADDR_ANY) | BPG over WebSocket | WebUI(launcher 內,`localhost`)| 開;`port=` 可改 |
| **4091** | inspd_log | **127.0.0.1**(同一個 `ws_server`、同一個 env) | JSON over WebSocket,路徑 `/log` | WebUI 的 Core Logs 面板 | 開;`INSP_LOG_WS_PORT=0` 關 |
| **4098** | visSele | 127.0.0.1 | TCP 一行一個 JSON | launcher 監督 | 開;`INSP_CONTROL_PORT` 改、`=0` 關 |
| 4099(慣例) | visSele | 127.0.0.1 | TCP 一行一個 JSON,轉發到周邊 | 開發工具 | **不開**,`INSP_PERIF_CONSOLE=<port>` 才開 |

- 4090/4091 綁定:`ws_server_util.cpp:96-128`。2026-12-08 commit `49bd8980` 前是 INADDR_ANY。Windows 上用 `SO_EXCLUSIVEADDRUSE`(`:80-83`),第二個 core 的 bind 會失敗,而不是兩個都 LISTEN。
- 4098:`:11574-11760`,`SO_EXCLUSIVEADDRUSE` + loopback(`:11589-11631`)。指令(子字串比對):`"ping"` → `{type:pong, pid, uptime_s, version, git, shutting_down}`(`:11697-11712`);`"log_dump"` → 請 drainer 寫 dump(`:11714-11731`);`"shutdown"` → 先回 ack 再設 `g_shutdownRequested`(`:11732-11745`)。不明指令的錯誤訊息 `accepts` 只列 `ping`、`shutdown`,漏了 `log_dump`(`:11746-11751`)。一次服務一個 client,序列處理。
- 4099 console:`:11215` 起;只有以 `{` 開頭的行才轉發給板子(避免板子 parser latch,`:11498-11515`),另有 `!TL`、`?lat` 等內建查詢;一次一個 client,新連線踢掉舊的(`:11283-11284`)。**已移植到 Windows**(檔頭 `:15-20`)。

### 3.1 單一 WebSocket client 政策

`ws_callback` 的 `HAND_SHAKING_FINISHED`(`:14792-14843`):已有 peer 時第二個連線被 `shutdown()`(不是 close),走正常 CLOSING 路徑,WebUI 看到 1006。`INSP_ALLOW_MULTI_CLIENT=1` 恢復多 client(bench 工具用)。理由寫在註解:第二個 client 能下指令卻收不到串流。

- 串流只授予第一個 peer(`default_peer`,`:14855-14862`);WebUI 從不送 `SB`。
- default peer 離開時,下一個 peer 升格**並自動 subscribe**(`:14713-14730`)。
- 最後一個 peer 離開:相機 `TriggerMode(1)`、送 `{"type":"save_counters"}` 給板子請它存計數(註解 `:14763` 說「Twice」,程式只送一次,`:14771-14775`)、`delete_PeripheralChannel()`(`:14736-14781`)。
- HR(握手後主動推,pgID `0xFF`):`{version, session:"<hex time>-<pid>", build:{time,git_hash,git_branch,git_describe,config}}`(`:14864-14890`)。`session` 讓 WebUI 分辨「同一個 core」與「重啟後沒有 recipe 的新 core」。
- 握手**沒有 Origin 檢查**:`websocket.c:122-125` 只解析 `Origin` 欄位,沒有比對。

---

## 4. BPG 協定

### 4.1 封包格式

`BPG_Protocol.cpp:128-146`:

```
byte 0-1  TL   兩個 ASCII 字元
byte 2    prop
byte 3-4  pgID (big-endian)
byte 5-8  size (big-endian, uint32)
byte 9..  payload(通常是 JSON 字串;IM/BL 為二進位)
```

- dispatch 入口先檢查 payload 必須含 NUL,否則拒收(`:4709-4722`);空 payload 不進 `cJSON_Parse`(`:4729-4731`)。
- **請求/回覆以 pgID 配對**:core 回覆一律複製請求的 pgID(`bpg_dat.pgID = dat->pgID`,`:4765`)。
- **每個請求以 `SS {start:false, cmd:"XX", ACK:bool, errMsg}` 收尾**(`:9182-9189`);WebUI 一收到 SS 就結束該 session。只有 `SW` 設 `defer_session_ss` 延後(`:4744-4749`)。
- 推播(非請求)用固定 pgID:HR `0xFF`、相機門鈴 `0xCA11`、周邊門鈴 `0xCA12`;推播批次用 `pushBatchToSubscribers` 一次送完 SS-start / payload / SS-end(`include/main.h:259-272`)。

### 4.2 UI → core 的 TL(`toUpperLayer_dispatch` 內 `checkTL`)

| TL | 行 | 用途 |
|---|---|---|
| `HR` | `:4801` | 握手/心跳 |
| `SB` | `:4817` | 訂閱/退訂串流 |
| `SV` | `:4851` | 存檔(def、`__CACHE_IMG__`、machine_setting…) |
| `FB` | `:5196` | 目錄瀏覽 → `FS` |
| `GS` | `:5257` | 讀值;`itemType`:`camera_info`、`perif_pairing`、`precess_queue_status`(原文拼字)、`slow_frame`、`snap_queue_skip_count`、`save_snap_disk_low_skip_count`、`save_snap_folder_full_delete_count`、`binary_path`、`data_path` 等 |
| `LD` | `:5748` | 讀檔回傳(`FL` = 檔案內容、`DF`、`IM`);**不把 def 載進引擎** |
| `LB` | `:5937` | 讀二進位檔 → `BL` |
| `II` | `:5962` | 單張檢測(編輯器 CHECK),用 `neutral_bacpac`,可帶 perturb |
| `SW` | `:6332` | 在 core 內跑整個 robustness sweep(延後 SS) |
| `SL` | `:6587` | kept-sample 緩衝清單 |
| `SG` | `:6597` | 取一筆 kept sample(report + def + base64 JPEG) |
| `SF` | `:6610` | SBM 萃取/顯示特徵點(studio「生成特徵點」),§5.5 |
| `CI` / `FI` / `SI` | `:6677` | 開檢測 session,§5.2 |
| `EX` | `:6974` | 特徵萃取(`data/featureDetect.json`)→ `SG` |
| `RC` | `:7127` | 動作:`camera_ez_reconnect`、`camera_setting_refresh`、`calib_files_load`、`lens_calibrate`、`field_calib_capture`/`_finalize`/`_clear_pending`、`bmp_carousel`、`cam_doorbell_ping` |
| `SC` | `:7519` | 特殊指令:`cam_trigger_probe`、`cam_snap_lit`、`insp_debug_delay`、`crash_test`、`log_dump`、`exec`、`signature_files_matching` → 回 `SR` |
| `ST` | `:8039` | 設定:`DoImageTransfer`、`InspAreaBypass`、`InspRegionLive`、`CleanRegionsLive`、`InspectionParam`(→ `DT`)、`CameraSetting`/`CameraSettingFile`、`MachineSetting`、`IMG_STREAMING_*`、`INSP_SNAP_POLICY`、`INSP_NG_SNAP*`、`INSP_NA_SNAP`、`INSP_SLOW_FRAME`、`INSP_SI_PARAM`/`INSP_SI_TRIGGER`、`INSP_SAMPLE_GROUPS`/`_CLEAR`、`LAST_FRAME_RESEND`、`DEBUG_EMIT` … |
| `PR` | `:8643` | 給外部程式(空殼) |
| `PD` | `:8647` | 周邊通道:`CONNECT`、`DISCONNECT`、`MESSAGE`(轉發 JSON)、`RESYNC`、`PAIRING_MODE` |

core → UI 會出現的 TL:`HR`、`SS`、`RP`(報告)、`IM`(影像)、`DF`、`FL`、`FS`、`BL`、`SG`(EX 的簽章報告,**也是** Sample Get 的回覆)、`SL`、`SF`、`SR`、`DT`、`GS`(門鈴)、`PD`(板子回覆轉發)。**沒有 `IR`。**

### 4.3 重要指令細節

- **`SC crash_test`**(`:7782-7846`):需 `confirm:"CRASH-ME"`,否則回 `ok:0, err:"confirm required"`。通過後在**新執行緒**呼叫 `trigger_test_crash(mode)`(預設 `fpe`),讓崩潰形狀像真實的相機執行緒崩潰(直接走 SEH filter,而非 C++ terminate);dispatch 執行緒睡 5 s,若行程還活著回 `err:"process survived the crash thread"`。**「沒有回覆」才是成功。**
- **`SC log_dump`**(`:7856-7866`):`log_request_dump()`;drainer 寫 `latest_dump.dump`(§7.4)。
- **`SC exec`**(`:7867-7897`):`popen()` 任意字串;**預設拒絕**,需 `INSP_ALLOW_EXEC`。
- **`SC` 沒帶 `type`** 被視為空字串,不會崩潰(`:7532-7533`)。`PD` 同樣處理(`:8654-8655`)。

---

## 5. 檢測管線

### 5.1 frame 進來(相機 driver 執行緒,`CameraLayer_Callback_GIGEMV` `:9643`)

1. `inspQueue.size() > imageQueueSkipSize` → 拒收(計數 `acqSkipDropCount`)。
2. `INSP_CAM_TRIG_DRIVE`(bench)時以板子宣告的時間戳蓋掉 `timeStamp_us`。
3. 從 `resPool` 取 `image_pipe_info`(或 frame-sink 已直接寫入的槽,`INSP_NO_FRAME_SINK` 關掉這條路),`ExtractFrame` 成 `cv::Mat`(mono 1 通道 / 彩色 3 通道)。
4. `INSP_CAM_AUG`(bench 增強)時扭曲影像。
5. 記錄 `host_rx_us`、frameNum 缺號、相機 ExtTriggerCount 水位,`inspQueue.push`(滿了丟最舊)。

### 5.2 session 與 def 載入(`CI`/`FI`/`SI`,`:6677-6972`)

- 每次先把快照策略、NA 略過、FPS 重設成預設(`:6681-6690`)。
- 必須帶 `deffile`(路徑)或 `definfo`(JSON 物件),否則拒絕(`:6741-6746`)。
- def 解析:`matchingEng.ResetFeature()` → `def_stamp_context()` 注入路徑脈絡 → `AddMatchingFeature()`,全程 `matchingEnglock`(`:6816-6821`)。`get_deffile:true` 時回 `DF`。
- 模式:`g_insp_mode = FI / SI / CI`(`:6843-6845`,enum 在 `:2644`)。
  - **CI / SI**:相機 `TriggerMode(0)` free-run,`imageQueueSkipSize=1`(`:6885-6901`)。
  - **FI**:`TriggerMode(2)` 硬體觸發(LINE0,板子的脈衝);`INSP_CAM_TRIG_DRIVE` 時改 12 fps free-run(`:6903-6914`)。
  - **SI**(Stable Inspection):等畫面靜止、平均多張再檢測一次(`SIParam` `:2659` 起)。
- 相機為 NULL 時 throw「insp session refused」(`:6868`)。
- `IMG_ignore_calib` 決定 sampler 是否忽略校正(`:6961-6967`)。

### 5.3 每張 frame(inspection 執行緒,`ImgPipeProcessCenter_imp` `:13300-14600`)

1. **clean region 閘門**:`eval_clean_regions()`(`:13560`);髒 → `matchingEng.setNoCandidateFrame(true)`,引擎以「無候選物件」檢測,報告形狀不變、0 物件(`:13784`)。
2. **檢測**:`ImgInspection(matchingEng, capImg, bacpac, frameCam, 1)`(`:13790`);`INSP_SKIP_INSPECTION=1` 跳過。
3. **判定**:`stat` 預設 `STATUS_NA`;經 `InspStatusReducer` 合併各物件、region、clean 狀態(`:13897-14077`)。狀態值 `STATUS_SUCCESS=0`、`STATUS_FAILURE=-1`、`STATUS_NA=-128`、`STATUS_BAD=-127`、`STATUS_UNSET=-100`(`FeatureReport.h:802-806`)。每張都 `LOGI("[verdict] ...")`(`:14108-14112`)。
4. **送周邊**:**只要 `bpg_pi.perifCH != NULL` 就送**,不分 CI/FI/SI(`:14127-14280`)。`PerifResultMsg` 帶 status、`cam_ts`、`host_us` 等;預設進 `perifSendQueue`,`INSP_PERIF_DIRECT_SEND=1` 則就地送。
5. **預覽**:`datViewQueue.push`(`:14546`),或直接 `InspResultAction`(`:14582`)。
6. preview 執行緒依 OK/NG/NA 限 FPS,送 SS→RP→IM→SS;要存快照/frame ring/kept sample 時轉 `inspSnapQueue`。

### 5.4 定位引擎

- 由 def `featureSet[0].locating_engine` 決定:不存在 = **sig360**(輪廓/邊緣簽章,`matching_method` 為 `contour_sig` 或 `edge_sig`);`"shape_based"` = **SBM**(`FeatureManager_sig360_circle_line.cpp:2502-2508`)。報告欄位 `locator` 寫 `"shape_based"` 或 `"sig360"`(`FeatureReport_UTIL.cpp:829-830`)。
- SBM def 格式見 `InspectionCore/docs/SBM_DEF_FORMAT_2026-09-04.md`(`@__SBM_INFO__` 內的 `shape_cache`、`localization_include/exclude`、`roi_refine_points`、`def_image_reg`)。
- SBM 流程:line2Dup 粗定位(AVX2/base 雙編譯,啟動時 `__builtin_cpu_supports` 選,`SBM_FORCE_ISA` 覆寫,`CMakeLists.txt:325-372`)→ ROI refine(`roi_refine.cpp`)→ ICP(`icp_refine.cpp`)→ 量測。
- 只有粗定位層、沒有 ROI 視窗的 cache:照跑粗定位,報告 `locate.code="coarse_only"`(`FeatureManager_sig360_circle_line.cpp:9713`)。
- **SBM lite**(def `shape_locator:"lite"`,預設關):只換掉找位置這步,其餘相同;不能用時退回 SBM 並回報 `lite_off`。見 `InspectionCore/docs/SBM_LITE_LOCATOR_2026-12-21.md`。
- **信任閘門**:`poor_fit`(殘差 > `SBM_TRUST_RES_MAX`,預設 3.0)、`low_inliers`(< `SBM_TRUST_INL_FRAC`,預設 0.75)、`ambiguous_pose`;def 的值優先於 env(`:9634-9649`)。前兩者會把該偵測的 judge 全改 NA;`ambiguous_pose` 不強制(`:9652-9660`)。

### 5.5 SBM 特徵萃取的閘門

- `shape_extract_allowed()` **預設 false**(`FeatureManager_sig360_circle_line.cpp:8210-8252`)。只有兩處開窗:`SF` handler(`wiringPanel.cpp:6653`,`regenerate:true` 時 force)與 `--sbm-train`(`:16099`)。**`--insp`、`II`、`CI/FI` 都不萃取**;def 沒有可用 cache 時 LOGE 並回 -2(`:8834-8852`)。
- 逃生口:`SBM_ALLOW_IMPLICIT_EXTRACT=1`(每 20 次 LOGW 一次)。
- `SF` 會 `ResetFeature()` 並把 def 載進**同一個 `matchingEng`**(`:6640-6656`)——在跑中的 session 上按「生成特徵點」等於換掉產線 recipe;解析失敗時引擎留空(`:6630-6634` 註解)。

---

## 6. 周邊連結

### 6.1 連線(`PD CONNECT`,`:8665` 起)

- WebUI 把 `machine_setting.json` 的周邊區塊送來:`uart_name` + `baudrate` + `mode`(或 `IP` + port)、`machine_type`、`cat_ok`、`cat_ng`、`cam_idx`。core 自己**不讀** machine_setting 的周邊區塊。
- 連線描述 `uart:<dev>:<baud>:<mode>` / `tcp:<ip>:<port>`;**描述相同就重用現有 channel,不重開序列埠**——因為開埠會拉 DTR/RTS → ESP32 EN → 板子重開機(`PerifChannel::conn_desc` 註解,`:1594-1605`)。重用時不送 RESET(`:8984-8990`)。
- 序列埠不存在時拒絕並回 `<port> 不存在`(`:8770-8790`)。
- 全域只有一個 `bpg_pi.perifCH`。

### 6.2 兩種方言(`machine_type`,`:650-662`、`:8842-8882`)

| | uInspMEGA(預設) | uInspESP32 |
|---|---|---|
| 選擇 | `machine_type` 缺或不認得(會 LOGW) | `"uInspESP32"` |
| 判定封包 | `{"type":"inspRep","status":S,"idx":1,"count":N,"time_100us":T}`(`sendResultTo_perifCH`,`:10156-10171`) | `{"type":"report","tid":-1,"cat":C,"cam_ts":us,"hus":us}`(`sendReportTo_perifCH`,`:10218-10257`) |
| 配對 | 韌體以 host 時間戳 fuzzy match | **板子以 `cam_ts` 配對**;core 的 `perifPairFrameForReport` 永遠回 -1(`:10201-10208`),`tid` 一律 -1 |
| 完整性 trailer | 無 | `tx_trailer=true`(`:8850`):每個 frame 後附 `*HHHH\n`(CRC16-CCITT,`Data_Layer_Protocol.cpp:63-85`),收端驗證失敗就丟(`:87-110`) |
| cat 對應 | — | `perif_status_to_cat`(`:10266-10276`):SUCCESS→`cat_ok`、FAILURE→`cat_ng`、其餘→`0xFFFF`(NA,零件回流再檢) |

`cat_ok`/`cat_ng` 未設 → 全部 NA、分料關閉(`:8933-8939`);兩者相同或不在 1..3 → 拒絕並清零(`:8958-8969`);**順序不限**(`cat_ng > cat_ok` 也允許,改由 core 的 `perif_tid_guard` 不讓同 tid 的 NG 後跟 OK,`:8970-8980`)。

### 6.3 分框(`Data_JsonRaw_Layer::recv_data`,`Data_Layer_Protocol.cpp:194` 起)

- 狀態機:`INIT` 遇 `{`/`[` 進 `JSON`,遇 `0x01` 進 `JSONRAW`(二進位),空白略過,其他字元進 `ERROR_SEC`。
- JSON 結束靠 `json_seg_parser` 括號配對(不是換行)。有 trailer 的 peer 進 `TRAILER` 狀態等 `*HHHH\n`;舊 peer 立刻派送。
- 收端緩衝 `dataBuff[20480]`(`Data_Layer_Protocol.hpp:12`)。
- `ERROR_SEC` 中掃描 `RESET_PACKET = {"type":"RESET"}`(`Data_Layer_Protocol.hpp:27`),看到才回 INIT;錯誤段的每個位元組交給 `recv_stray()`(計入 `stray_total`)。

### 6.4 寫入節流與延遲量測

- 兩次寫入最小間隔 `INSP_PERIF_MIN_WRITE_GAP_US`,**預設 2000 µs**(`:11814-11833`)。
- 大量直方圖(`g_hist*`)與 `?lat` console 指令供延遲分析。

### 6.5 自我修復 / resync(`PerifPingThread`,`:12777-12825`)

- 板子回報 `serial_error_locked` → `g_perifAutoResyncReq` → 送兩次 RESET + `request_rx_resync()`(下一次 recv 時在 rx 執行緒上重置 parser)。
- **core 自己的 parser latch**:連續 3 拍「有 stray 位元組、沒有完整 frame」→ 同樣送兩次 RESET + resync。
- `PD RESYNC` 手動觸發同類動作。
- 板子的 `system_info` 事件一律以 WARN 記進 ring(`tap_device_log`,`:1678-1700`);ESP32 的 state 112/100 會呼叫 `forget_pending_triggers`——**但該函式與 `retire_stale_triggers` 本體是空的**(`:1624-1627`、`:1665-1668`),只剩註解。

---

## 7. 日誌與崩潰路徑

### 7.1 生產端(logctrl)

- `LOGT/D/I/W/E/F` → `log_emit`(`logctrl.cpp:770` 起)→ 各 sink;shm ring sink 用每槽 seq 奇偶協定(寫入中 = 奇數)(`logctrl.cpp:403-444`)。
- ring:`LOG_SLOT_BYTES=256`、文字 240 B(超長截斷並以 `...` 標示)、header 512 B、版本 3、崩潰 frame 最多 32 個(`log_ring.h:41-50`)。16 MB ≈ 65 k 槽。
- 名稱/大小:參數 > `INSP_LOG_RING_NAME`/`INSP_LOG_RING_MB` > 預設;上限 1024 MB(`logctrl.cpp:449-466`)。**ring 是具名 shm,不 unlink,跨 core 重啟存活**——dump 會含前幾代 core 的 log,dump 內以 `>>> PRODUCER START` 標出界線(CORE0_1_CAVEATS 2026-08-18)。
- 等級:`INSP_LOG="info,match.*:debug"` 形式的 spec(`logctrl.cpp:215-243`);WebUI 也能經 4091 `setLevel` 調整。

### 7.2 drainer(`inspd_log_main.cpp`)

預設值(`Config`,`:87-116`):

| 項目 | 預設 | env |
|---|---|---|
| ring | `insp_log_ring`, 16 MB | `INSP_LOG_RING_NAME`, `INSP_LOG_RING_MB` |
| 目錄 | `.`(實際由 `main.cpp` 設為 `<chdir>/data`) | `INSP_LOG_DIR` |
| 檔名 | `insp.log`(空字串 = 不寫檔) | `INSP_LOG_FILE` |
| 輪替 | 10 MB × 5 | `INSP_LOG_ROTATE_MB`, `INSP_LOG_ROTATE_KEEP` |
| 落地等級 | **WARN**(2026-09-07 起;之前 OFF) | `INSP_LOG_PERSIST_LEVEL` |
| crash dump 保留 | 10 份 / **每天的資料夾** | `INSP_LOG_DUMP_KEEP`(0 = 不刪) |
| WS 埠 | 4091 | `INSP_LOG_WS_PORT`(0 = 關) |

另有 argv `--ring`、`--dir`、`--mb`(`:1352-1357`)。低於落地等級的行進記憶體 ephemeral 緩衝,只出現在 dump。

4091 協定(`inspd_log_ws.cpp`):server 送 `hello`、`log`(OTel 形狀)、`dropped`、`modules`、`pong`、`ack`;client 送 `subscribe`、`ping`、`dumpNow`、`setLevel`、`getModules`。注意 `hello.producer_pid` 在 Windows 上填的是 `GetCurrentProcessId()`——**drainer 自己的 PID**(`inspd_log_main.cpp:938`)。

### 7.3 崩潰處理器(Windows,`log_crash_win.cpp`)

只在 log daemon 開啟時安裝(`main.cpp:186` 位於 `if (daemon_on)` 內)。

1. `SetUnhandledExceptionFilter(handler)` + `std::set_terminate(terminate_handler)`(`:260-265`)。**沒有** `AddVectoredExceptionHandler`(header `log_crash.h:4-5` 的描述過時)。
2. handler:
   - **先同步寫 minidump**(`write_minidump`,`:47-153`):目錄 = `GetEnvironmentVariableA("INSP_LOG_DIR")` + `\crashlog`(讀 OS 環境塊,不靠 CRT `getenv`,`:83-100`),建不了就寫在 `INSP_LOG_DIR` 本身;沒設 `INSP_LOG_DIR` 就是 `.\crashlog`。
   - 檔名 `insp_crash_<BUILD_GIT_HASH>_<pid>_<YYYYMMDD>_<HHMMSS>.dmp`(**本地時間**,`GetLocalTime`,`:60`、`:124-128`);hash 可能帶 `-dirty`。
   - 類型:DataSegs + ThreadInfo + IndirectlyReferencedMemory + HandleData;`INSP_CRASH_FULLDUMP=1` 改全記憶體(`:139-144`)。
   - 再把例外碼、`RtlCaptureStackBackTrace` 的位址、exe 載入幾何(module base / PE ImageBase / size)寫進 ring header,設 crash marker,`Sleep(50)` 讓 drainer 反應(`:196-220`)。
   - 回 `EXCEPTION_CONTINUE_SEARCH`,讓 WER 照常處理。
3. terminate_handler:同上但無 EXCEPTION_POINTERS,marker 設 SIGABRT,最後 `abort()`(`:233-256`)。
4. POSIX 版在 `log_crash_posix.cpp`;**不填 module geometry**,POSIX dump 的 exe frame 解不出符號(CORE0_1_CAVEATS 2026-08-18)。
5. heap corruption(0xC0000374)走 fail-fast,繞過 SEH filter,**不會有 minidump**——只有 WER LocalDumps 抓得到(使用者 memory 記載,程式內無對策)。

### 7.4 drainer 寫的 dump 檔

| 觸發 | 檔名 | 位置 | 附 frame 圖? |
|---|---|---|---|
| 真崩潰(crash marker) | `crash_<YYYYMMDDTHHMMSSZ>.dump`(UTC) | `<log_dir>/crashlog/<UTC 日期>/` | 是 |
| core 非預期消失(taskkill /F、OOM,無 marker) | `crash_<utc>.dump`,signal = `PRODUCER_DIED` | 同上 | 是 |
| 正常關機(SIGINT/SIGTERM/4098 shutdown → SHUTDOWN marker) | `latest_dump.dump`(覆寫) | 同上 | 否 |
| on-demand(`SC log_dump`、4098 `log_dump`、4091 `dumpNow`) | `latest_dump.dump`(覆寫) | 同上 | 是 |

- 路徑:`dump_dir_for_today()`(`:511-533`)、`write_crash_dump()`(`:705-871`)、主迴圈(`:1105-1160`)、死亡路徑(`:1313-1330`)。
- frame 圖:core 把最近 N 張(預設 16 槽 × 256 KB,`frame_ring.h:54-57`;`INSP_FRAME_RING=0` 關、`INSP_FRAME_RING_SLOTS` 4..256)JPEG 放在 shm `insp_log_ring_frames`(`wiringPanel.cpp:258-310`),drainer 寫成 `<dump 主檔名>_frames/NNNNN_<verdict>.jpg(+.json)`。
- **就地符號化**:symbol 檔取 `INSPD_SYMBOL_FILE`,否則 drainer 旁的 `visSele.exe.debug` 或 `visSele.exe`;工具取 `INSPD_ADDR2LINE`,否則旁邊的 `addr2line.exe`,否則 PATH(`:404-418`)。VA = 檔案的 PE ImageBase + (frame − module base)。沒有 symbol 時印 `visSele.exe+RVA` 供離線解析。系統 DLL frame 走 dbghelp。
- dump header 印 `producer:` (崩潰那個 build)與 `drainer:` (drainer 自己的 build)。
- `--insp` 等每個短命 CLI 也是一個 log producer,結束時 drainer 會記一筆 `PRODUCER_DIED`——**不等於崩潰**(SYSTEM_OVERVIEW §6)。

---

## 8. 設定檔與 data/ 目錄

### 8.1 core 讀寫的 data/ 檔案(全部是相對路徑 → 由 `chdir=` 決定)

| 路徑 | 讀/寫 | 何時 | 出處 |
|---|---|---|---|
| `data/default_camera_setting.json` | 讀/寫 | 開機 `CameraSettingFromFile`;`RC camera_setting_refresh`;ROI 變更時寫回 | `:9215-9221`、`:7222`、`:8252` |
| `data/machine_setting.json` | 讀 | 開機 `setup_machine_setting`;`--insp` | `:15163`、`:15692` |
| `data/lens_calib.json` | 讀 | 開機自動載入;`--insp`;WebUI `calib_files_load` 覆寫 | `:15150-15159`、`:2875` |
| `data/field_calib.json` | 讀 | `--insp`;live 由 WebUI 要求 | `:2910`、`:15814` |
| `data/featureDetect.json` | 讀 | `EX` | `:7051` |
| `data/SAMPLE/` | 寫 | 快照預設目錄(`InspSampleSavePath`,可由 machine_setting 改) | `:384`、`:4097-4110` |
| `data/slowframes/` | 寫 | 慢 frame | `:12385-12389` |
| `data/BMP_carousel_test/` | 讀 | 假相機預設資料夾 | `:14966`、`:14978` |
| `data/last_fi_payload.json` | 寫 | FI payload 除錯 | `:5836` |
| `data/insp.log*` | drainer 寫 | 常駐(WARN+) | §7.2 |
| `data/crashlog/` | 寫 | minidump 在根層、ring dump 在 `<日期>/` | §7.3-7.4 |

`data/default_camera_param.json` **已不讀**(`:3513` 註解;`init_data/README.md` 記 2026-08-18 移除)。

### 8.2 `machine_setting.json` 中 core 會讀的鍵

`setup_machine_setting()`(`:4079-4115`)與 loaders(`:3782-3870`):

- `inspection_region {x,y,w,h,fit}`、`clean_regions[] {name,x,y,w,h,dark_thresh,dark_ratio_max,dark_area_max,dark_step,on_fail,...}`
- `def_share_root`、`def_share_writable`
- `INSP_SAMPLE_GROUPS`(kept-sample 群組)
- `InspSampleSavePath`

其他鍵(DB URL、周邊區塊、快照策略…)由 WebUI 讀取後經 `PD CONNECT` / `ST` 送進 core。

### 8.3 `init_data/`

`default_camera_setting.json`、`featureDetect.json`、`machine_setting.json`、`machine_info`(值 `UNSET`)。刻意不含 `InspectionROI`、`inspection_region`/`clean_regions`、校正檔(`init_data/README.md`)。

---

## 9. 建置

### 9.1 CMake 結構(`InspectionCore/CMakeLists.txt`)

- C++14;預設 Release;`-w` 全關警告但 `-Werror=return-type`(`:~100`);Release = `-O3 -g1`(只留行號表,供 addr2line)。
- ccache 自動接上(`INSP_NO_CCACHE` 關),`sloppiness=time_macros`——cache hit 時 `__DATE__/__TIME__` 是第一次編譯的時間。
- 平台功能預設:Windows = MindVision ON、HikRobot ON、Aravis OFF;其他 = Aravis ON。OpenCV 必要。

| target | 種類 | 內容 |
|---|---|---|
| `build_info_gen` | custom | 產生 `<build>/generated/build_info.h` |
| `logctrl` | static | logctrl.cpp + crash handlers;依賴 `build_info_gen` |
| `inspd_log` | exe | drainer;Windows 連 `dbghelp` |
| `logctrl_test_ring` | exe | ring 測試 |
| `cJSON`、`CircleFitting`、`lodepng`、`polyfit`、`simple_uart`、`mjpegLib`、`smem_channel` | static | contrib |
| `common_lib`、`ws_server`、`BPG_Protocol`、`CameraLayer`、`MJPEG_Streamer` | static | 見 §1.1 |
| `sbm_isa_base` / `sbm_isa_avx2` → `shape_based_matching` | object/static | line2Dup 編兩次(`-msse4.2` / `-mavx2 -mfma`) |
| `MatchingEngine` | static | 引擎 |
| `visSele` | exe | `main.cpp tmpCodes.cpp wiringPanel.cpp camTrigAugment.cpp` + Windows `visSele.rc`;Windows `-static-libgcc -static-libstdc++ -static` |
| `calib_chessboard`、`jpeg_bench`、`sbm_bench`、`sbm_scale_probe`、(非 Windows)`latency_stages` | exe | 工具 |

`PERIF_CORE_PAIRING` CMake 變數仍會變成 compile definition(`:487-490`),**但原始碼已無任何地方使用**。

### 9.2 Presets 與工具鏈

`CMakePresets.json`:`mac-arm64`、`mac-arm64-opencv`、`linux-x64`、`win-mingw`(vcpkg)、`win-mingw-ninja`、`win-mingw-msys`、`win-mingw-cross`。**實際在用的是 `win-mingw-msys`**:MinGW Makefiles、`CMAKE_PREFIX_PATH=C:/msys64/mingw64`(pacman OpenCV,不走 vcpkg)。注意 `win-mingw-msys` **沒有對應的 buildPreset**,`build.sh` 自己處理。

### 9.3 `build_info.h`

`cmake/gen_build_info.cmake`:`git rev-parse --short=12 HEAD`、分支、`describe --always --tags --dirty`,`git status --porcelain --untracked-files=no` 非空就加 `-dirty`。產出 `BUILD_GIT_HASH`、`BUILD_GIT_DESCRIBE`、`BUILD_GIT_BRANCH`、`BUILD_CONFIG`(與 `BUILD_TIME_UTC`);內容沒變就不重寫(避免無謂重編)。使用處:HR、4098 pong、minidump 檔名、ring header `producer_build`、`visSele.rc` 的 `ProductVersion`。

`visSele.rc`:`CompanyName "Xception.tech"`、`FileDescription "Xception INSP inspection core"`、`FILEVERSION 1,2,0,0`(手動與 `_VERSION_` 同步)。防火牆對話框的「發行者」仍是 Unknown——那是 Authenticode 簽章,不是這個資源(`visSele.rc:10-14`)。

### 9.4 `dev.sh core` / `core full`(repo 根目錄 `dev.sh:152-208`)

| | `./dev.sh core`(快速) | `./dev.sh core full` |
|---|---|---|
| 指令 | `build.sh -p win-mingw-msys --no-configure -j 1` | 同上 + `-e dist/win` |
| 產物 | `build/win-mingw-msys/` 未 strip 的 exe(~33 MB) | `dist/win/`:strip 後 exe + `symbols/<exe>-<sha>.debug` + exe 旁 `<exe>.debug` + `addr2line.exe` + MinGW DLL + 相機 runtime |
| 安裝 | `install_core` 複製到 `export_v2/app/<ver>/Core/`,也覆蓋 `dist/win` 的兩個 exe;刪掉 Core 內舊 `.debug`;留 `.dev_fast_build` 標記(`step_overlay` 拒絕出貨) | `install_core` 複製 exe 與 `.debug`;移除標記 |
| 自測 | 無 | `build.sh` 在 export 後對打包好的 exe 跑 `--crash-test segv`,檢查 dump 是否解出 `trigger_test_crash`(`build.sh` 第 6 步) |

- `CORE_JOBS=1`(`dev.sh:61`):8 GB 機器 `-j2` 曾被 OOM 殺;單一 14.7k 行 TU 主導,`-j1` 反而較快。
- `--no-configure` 表示 build dir 必須先 configure 過一次。
- `step_core` 會先 `stop_launcher_quiet`(執行中的 exe 會讓 link 失敗)。

---

## 10. 環境變數總表

**產線預設情況下 launcher 只設 `INSP_CONTROL_PORT=4098`**(以及 core 自己設的 `INSP_LOG_DIR`、`INSP_LOG_PARENT_PID`)。其餘都是 bench/除錯用。讀取方式多為 lazy static,「有設」常常就算開(不看值),請看「判定」欄。

### 10.1 行程 / 網路 / 日誌

| 變數 | 判定 | 作用 | 出處 |
|---|---|---|---|
| `INSP_ALLOW_THROTTLE` | `=1` | 不關 Windows 降頻 | `main.cpp:96` |
| `INSP_LOG_DAEMON` | `=0` 關 | 不開 ring/drainer/**崩潰處理器** | `main.cpp:139` |
| `INSP_LOG_DIR` | 字串 | drainer 目錄、minidump 根目錄;未設時由 `chdir=` 推導 | `main.cpp:161`、`inspd_log_main.cpp:215`、`log_crash_win.cpp:99` |
| `INSP_LOG_KEEP_STDERR` | `=1` | drainer 起來後仍寫 stderr | `main.cpp:192` |
| `INSP_LOG_NO_STDERR` | `=1` | 關 stderr sink | `main.cpp:203` |
| `INSP_LOG` | spec | 等級,如 `info,cam.*:debug` | `logctrl.cpp:218` |
| `INSP_LOG_RING_NAME` / `_RING_MB` | 字串/數字 | ring 名稱/大小(frame ring 名稱跟著加 `_frames`) | `logctrl.cpp:453-463`、`wiringPanel.cpp:273` |
| `INSP_LOG_FILE` / `_ROTATE_MB` / `_ROTATE_KEEP` / `_DUMP_KEEP` / `_PERSIST_LEVEL` / `_WS_PORT` | | drainer 設定(§7.2) | `inspd_log_main.cpp:212-232` |
| `INSP_LOG_DRAINER` | 路徑 | drainer exe;**只在 `log_spawn_drainer` 收到空路徑時才用,`main.cpp` 永遠傳路徑,實際無效** | `logctrl.cpp:641` |
| `INSP_LOG_PARENT_PID` | 自動 | core 設給 drainer | `logctrl.cpp:655` |
| `INSPD_SYMBOL_FILE` / `INSPD_ADDR2LINE` | 路徑 | drainer 符號化 | `inspd_log_main.cpp:405-414` |
| `INSP_CRASH_FULLDUMP` | `=1` | 全記憶體 minidump | `log_crash_win.cpp:142` |
| `INSP_FRAME_RING` / `_SLOTS` | `=0` 關 / 4..256 | 崩潰用 frame ring | `wiringPanel.cpp:260-268` |
| `INSP_WS_BIND_ANY` | `=1` | 4090/4091 綁所有介面 | `ws_server_util.cpp:117` |
| `INSP_ALLOW_MULTI_CLIENT` | 有設 | 允許多個 WS client | `wiringPanel.cpp:14820` |
| `INSP_CONTROL_PORT` | 數字,0 關 | 控制埠 | `:11578` |
| `INSP_PERIF_CONSOLE` | 埠號 | 開周邊 console | `:11217` |
| `INSP_ALLOW_EXEC` | 有設 | 允許 `SC exec` | `:7875` |
| `CORE_STATE_PROBE` | 有設 | 每個 BPG 指令印狀態 | `:4786` |
| `INSP_CV_THREADS` | 數字 | `cv::setNumThreads` | `:15074` |

### 10.2 相機 / 檢測

| 變數 | 判定 | 作用 | 出處 |
|---|---|---|---|
| `FORCE_BMP_CAROUSEL` | 路徑(空 = 預設資料夾) | 忽略真相機,用 BMP carousel | `:14961` |
| `INSP_NO_FRAME_SINK` | 有設 | 關閉 SDK 直寫 pool 的路徑 | `:9728` |
| `INSP_CAM_TRIG_DRIVE` | 非 0 | bench:frame 由板子宣告放行 | `:551` |
| `INSP_CAM_TS_SYNTH` / `_MULT` / `_OFFSET_US` / `_DELAY_MS` / `_SYNTH_CAT` | | bench:合成相機時間戳回應(不可與 TRIG_DRIVE 同開) | `:1807-1940` |
| `INSP_CAM_AUG` + `_ROT/_SKEW/_SCALE/_JITTER/_NOISE/_BLUR/_PLACE/_SEED/_DUMP/_DUMP_N` | | bench:扭曲每張 frame | `camTrigAugment.hpp:13-30` |
| `INSP_CAM_TRACE_ROW` / `_PIXEL_FORMAT` / `_FREERUN` / `_FRAME_TRACE` / `_TRIG_WATERMARK` / `_TRIGMODE_ONCE` / `_FORCE_STREAM_REBUILD` | | **只在 Aravis 層**(Windows 建置不含 Aravis → 無效) | `CameraLayer_Aravis.cpp:655-2363` |
| `FAKE_CAM_EXPO_MS` / `FAKE_CAM_MMPP` | | BMP 假相機 | `CameraLayer_BMP.cpp:98-119` |
| `INSP_SKIP_INSPECTION` | 非 0 | 不跑檢測(判定 SUCCESS) | `:1000` |
| `INSP_AREA_BYPASS` | 有設 | 關站台 region + clean 閘門(session 也可經 `ST InspAreaBypass`) | `:2707` |
| `INSP_CLEAN_REGIONS` | `=0` | `--insp` 略過 clean 閘門 | `:15691` |
| `INSP_CLEAN_STEP` | >1 | clean 區取樣間距 | `:3922` |
| `INSP_SLOW_FRAME_MS` / `_MAX`、`INSP_CTRL_FRAME_EVERY` | | 慢 frame 存檔初值(面板可改) | `:1044-1046` |
| `IGNORE_DYNAMIC_VIEW` | 有設 | 不理會畫布的降採樣要求 | `:3171`、`:8117` |
| `INSP_IM_ENCODE_VERIFY` | 有設 | 預編碼自檢 | `:4361` |
| `INSP_LOOP_N` / `INSP_PROF` / `INSP_SBM_TRAIN_INPLACE` | | CLI 用 | `:15950`、`:16017`、`:16090` |
| `SBM_ALLOW_IMPLICIT_EXTRACT` | 有設 | 允許 studio 外萃取 SBM 特徵 | `FeatureManager_sig360_circle_line.cpp:8244` |
| `SBM_TRUST_RES_MAX` / `_INL_FRAC` / `_AMB_PX` / `_AMB_RATIO` | 數字 | 信任閘門(def 優先) | `:9636-9641` |
| `SHAPE_DBG`、`SBM_PROFILE`、`SBM_FORCE_ISA`、`SBM_ROI_*`、`SBM_GLOBAL_*`、`SBM_ICP_*`、`SHAPE_*`、`MORPH_*`、`SP_*`、`SIGCAND_DUMP`、`CALIP_DUMP`、`INSP_CALIPER_*` … | | 引擎/SBM 診斷與實驗開關(完整清單 `grep getenv MatchingEngine contrib/shape_based_matching`) | — |

### 10.3 周邊

| 變數 | 作用 | 出處 |
|---|---|---|
| `INSP_PERIF_LOG` | 印 TX/RX/DROP | `:2079`、`Data_Layer_Protocol.cpp:98` |
| `INSP_PERIF_RAW` | 原始位元組 tap | `Data_Layer_PHY.cpp:361` |
| `INSP_PERIF_MIN_WRITE_GAP_US` | 寫入最小間隔,預設 2000 | `:11817` |
| `INSP_PERIF_POLL_US` | send 執行緒改輪詢 | `:12890` |
| `INSP_PERIF_DIRECT_SEND` | 不經佇列直接送 | `:14235` |
| `INSP_PERIF_VERDICT_PATTERN` / `_SLIP` | 以 tid 雜湊取代判定(tid 恆 -1 時跳過) | `:11907-11922` |
| `INSP_PERIF_FAULT_*`(`EVERY`、`TS_US`、`DROP`、`DUP`、`TS_NOISE_US`、`TS_SPIKE_US`、`TS_SPIKE_EVERY`、`TS_NOISE_SEED`、`DVIEW_SLEEP_MS`、`DVIEW_SPIN_MS`) | 故障注入 | `:10689-12026` |
| `INSP_PERIF_DEVICE_PAIRING` | **死變數**:`device_pairing()` 定義了但沒有呼叫者 | `:984-996` |

---

## 11. 陷阱 / 不要被誤導

1. **headless 工具不吃 `chdir=`。** `--insp`、`--init-data`、`--sbm-train`、`--convert*`、`--insp-cont`、`--crash-test` 都在 `chdir=` 解析(`:16343`)之前處理並 return。`visSele chdir=X --insp ...` 讀的是**啟動目錄**的 `data/machine_setting.json`/`lens_calib.json`。唯一例外是 `main.cpp` 會把 `INSP_LOG_DIR` 設成 `X/data`,所以 log/dump 去 X、設定卻來自 cwd。
2. **`INSP_LOG_DAEMON=0` 會連崩潰處理器一起關掉**(`main.cpp:186` 在 daemon 區塊內),沒有 minidump、沒有 crash dump。
3. **loopback 綁定 ≠ 安全。** 4090 已只聽 127.0.0.1,但握手不檢查 Origin,同一台機器上瀏覽器開的任何網頁仍能連 `ws://localhost:4090`(WebSocket 不受 CORS 管)。`crash_test` 的 `CRASH-ME` 與 `exec` 的 `INSP_ALLOW_EXEC` 仍是必要的防線;單一 client 政策讓真的 WebUI 佔住唯一位置。
4. **只要 perif channel 存在,每張檢測結果都送板子**,不分 CI/FI/SI(`:14127`)。CI 期間板子有沒有在動,由 WebUI/板子決定(**未驗證** WebUI 是否在 CI 時斷開 PD)。
5. **`SF`(生成特徵點)會替換產線引擎的 recipe**:`ResetFeature()` + 載入 studio 的 def 到同一個 `matchingEng`;解析失敗時引擎是空的,之後的 frame 沒有特徵可比(`:6630-6656`)。
6. **`.dmp` 沒有任何保留上限。** drainer 只修剪 `crash_*.dump`、而且只修剪當天的資料夾;minidump(一份可達 30 MB,REPORT_2026-12-08)與 `_frames/` 目錄沒有任何程式碼會刪(launcher 端是否清理 **未驗證**)。
7. **時區不一致**:minidump 檔名是本地時間(`GetLocalTime`),ring dump 檔名與日期資料夾是 UTC。台灣 UTC+8,早上 8 點前的崩潰,`.dmp` 與 `.dump` 的日期會差一天。
8. **`latest_dump.dump` 是「每天一個」,不是全域一個**——它寫在 `crashlog/<UTC 日期>/` 裡(`:715-719`)。
9. **dump 的 `pid:` 與 4091 `hello.producer_pid` 在 Windows 上是 drainer 自己的 PID**(`inspd_log_main.cpp:735-741`、`:938`),POSIX 才是 parent。要對 core 的 PID 看 4098 pong 或 minidump 檔名。
10. **`MT_LOCK` 什麼都不鎖**(`:1484`)。看到 `MT_LOCK("...")` 不要以為有互斥。
11. **相機取得失敗會無限重試**(`:15103-15110`),此前 WS 4090 已在聽、4098 也已開;launcher 的 ping 會成功,但 core 還沒有相機。
12. **WS bind 失敗時 core 每 5 s 重試**,而 4098 控制埠在這之後才開,所以第二個 core 卡在這裡時 ping 4098 會打到**第一個** core(pong 帶 pid 就是為此)。
13. **`CamInitStyle=` 參數被解析但沒有作用**(`getCamera(int)` 不使用參數,`:14928-14990`)。`getCamera` 也不管訊息說 `TriggerMode(1)`,實際呼叫 `TriggerMode(2)`(`:14994-14995`)。
14. **相機選擇 = discover 到的第一台**,順序 MindVision → HikRobot → Aravis;只有完全沒有真相機才加入 BMP carousel(`CameraLayerManager.cpp:49-115`)。
15. **程式碼內的過時註解**(讀碼時別被帶走):
    - `crash_test`(`:7796-7800`)與 `exec`(`:7869-7873`)的註解說 4090 綁 INADDR_ANY——2026-12-08 已改 loopback。`crash_test` 的 LOGF 說「over the control socket」,實際是 WS 的 SC。
    - `ws_callback` `OPENING` 註解 "Multi-client: accept every peer"(`:14671`),實際在握手完成時拒絕第二個。
    - `--init-data` 註解說「core 不自動載入任何東西,每次讀取都由 UI 驅動」(`:15573-15575`),但 `mainLoop` 開機就讀 `default_camera_setting.json`、`lens_calib.json`、`machine_setting.json`。
    - `PD CONNECT` 中「cat_ng MUST be the lower number … Refuse rather than warn」(`:8940-8957`),下一個分支就允許任意順序(`:8970-8980`)。
    - 方言說明「host answers report{tid,cat}」(`:656-658`),實際 tid 恆 -1、由板子以 `cam_ts` 配對。
    - `forget_pending_triggers` / `retire_stale_triggers` 有長篇註解、本體是空的。
    - `SC log_dump` 與 4098 `log_dump` 註解說寫 `crash_<utc>.dump`(`:7858-7860`、`:11724-11727`),實際是 `latest_dump.dump`。
    - `log_crash.h:4-10` 說會裝 `AddVectoredExceptionHandler` 並 re-raise;Windows 版兩者都沒有。
    - 最後一個 WS client 離開時的 `save_counters`:註解說「Twice, for the same reason the RESYNC path sends RESET twice」(`:14763`),程式只送一次(`:14771-14775`)。若「一個 frame 被 resync 吃掉就丟一班計數」的理由成立,這是實際缺陷而不只是註解問題(**未驗證**是否曾發生)。
16. **`win-mingw-msys` 建置不含 Aravis**,所以所有 `INSP_CAM_*`(Aravis)開關在產線 Windows 上無效,包括 SYSTEM_MAP 稱「全幅 bench 必開」的 `INSP_CAM_TRIGMODE_ONCE`。
17. **ring 跨代存活**:用 dump 做統計前先看 `>>> PRODUCER START` 界線;要乾淨量測就給 `INSP_LOG_RING_NAME` 一個新名字(CORE0_1_CAVEATS:1429-1441)。
18. **ccache 讓 build time 說謊**:cache hit 時 `__DATE__/__TIME__` 是第一次編譯的時間;以 `BUILD_GIT_HASH` 為準。
19. **`-dirty` 的 build 無法從它的 commit 重建**,而 addr2line 用錯版本的符號不會報錯、只會給錯的行號(REPORT_2026-12-08)。
20. **`--insp` 也套用站台閘門**;對著從沒站在站台的圖跑,常常得到 0 物件——看 LOGE 提示,用 `INSP_AREA_BYPASS=1`。

---

## 12. 過時聲明

下表每列:文件的說法 → 程式碼的現況(證據)。

| 文件:行 | 文件說 | 程式碼現況 |
|---|---|---|
| `InspectionCore/docs/ARCHITECTURE.md:42` | 「Multiple peers may connect at once」 | 只收一個 client,第二個被 shutdown(`wiringPanel.cpp:14792-14843`);`INSP_ALLOW_MULTI_CLIENT` 才多收 |
| `ARCHITECTURE.md:259` | 「binds 0.0.0.0:4090」 | 綁 127.0.0.1(`ws_server_util.cpp:117-123`,commit `49bd8980`) |
| `ARCHITECTURE.md:78` | `FL` = Failure / error payload | `FL` 是 `LD` 回傳的檔案內容(`wiringPanel.cpp:5778`);錯誤走 `SS.errMsg` |
| `ARCHITECTURE.md:86` | `IR` / `RP` | 不存在 `IR`;只有 `RP` |
| `ARCHITECTURE.md:88-89` | `SC` 是 dev-only exec;`ST` = Stream Tuning | `SC` 含 `crash_test`、`log_dump` 等,`exec` 需 `INSP_ALLOW_EXEC`(`:7875`);`ST` = 設定總入口(`:8039`) |
| `ARCHITECTURE.md:169` | RC 經 GS 路徑回覆 | 所有請求以 `SS{ACK,errMsg}` 收尾(`:9182-9189`) |
| `ARCHITECTURE.md` §2 TL 表 | 無 `SI`、`SW`、`SL`、`SG`(Sample Get)、`SF`、`PD` 子命令 `RESYNC`/`PAIRING_MODE` | 皆存在(§4.2) |
| `InspectionCore/docs/RUNNING_CORE0_1.md:50-53` | 開機讀 `data/default_camera_param.json`,沒 cd 就 NaN | 該檔已不讀(`:3513`);開機讀 `default_camera_setting.json`、`lens_calib.json`、`machine_setting.json`(`:15127-15169`);sampler 在 `cp_main` 先 `RESET()`(`:15658-15659`) |
| `InspectionCore/docs/CORE0_1_CAVEATS.md:38-46`(B1) | `--insp` 讀 `data/default_camera_param.json` | `--insp` 讀 `machine_setting.json`、`lens_calib.json`、`field_calib.json`(`:15692-15816`);仍需正確 cwd,因為不吃 `chdir=` |
| `CORE0_1_CAVEATS.md:1466`、`:1480` | persist 預設 OFF、insp.log 輪替從沒跑過 | 預設 WARN(`inspd_log_main.cpp:106-111`) |
| `CORE0_1_CAVEATS.md:1540` | `INSP_PERIF_CONSOLE` 在 Windows 是空殼(`#ifndef _WIN32`) | 已移植 Windows(`wiringPanel.cpp:15-20`、`:11222-11226`) |
| `CORE0_1_CAVEATS.md:1579` | core 會拒絕 `cat_ng >= cat_ok` | 2026-09-08 起任意順序(`:8970-8980`),只拒絕相同或越界 |
| `InspectionCore/docs/LOGGING_WEBUI.md:29` | `INSP_LOG_DAEMON` 預設關 | 預設開,`=0` 才關(`main.cpp:139-140`) |
| `LOGGING_WEBUI.md:35`、`:38` | 輪替 64 MB;persist INFO | 10 MB;WARN(`inspd_log_main.cpp:92`、`:111`) |
| `LOGGING_WEBUI.md:39`、`:55` | 4091 WS「planned / Not yet live」 | 已上線(`inspd_log_main.cpp:918-946`) |
| `LOGGING_WEBUI.md:40-42` | `INSP_LOG_LEVEL`、`INSP_LOG_MODULES`、`INSP_LOG_FULL_COREDUMP` | 程式碼沒有這些變數;實際是 `INSP_LOG` spec(`logctrl.cpp:218`)與 `INSP_CRASH_FULLDUMP`(`log_crash_win.cpp:142`) |
| `LOGGING_WEBUI.md:33` | dump 在 `INSP_LOG_DIR` 下 | 在 `INSP_LOG_DIR/crashlog/<UTC 日期>/`(`inspd_log_main.cpp:511-533`) |
| `docs/SYSTEM_MAP.md:53` | 「多 client:全收;其他用 SB 加入」 | 單一 client(同上) |
| `SYSTEM_MAP.md:154`、`:209` | `INSP_CAM_TRIGMODE_ONCE=1`「全幅 bench 必開」 | 只在 Aravis 層(`CameraLayer_Aravis.cpp:1691`);Windows 建置不含 Aravis(`CMakePresets.json` `win-mingw-msys`:`FEATURE_ARAVIS OFF`) |
| `docs/SYSTEM_OVERVIEW.md:219-221`、`:280` | 「`--insp` 允許萃取特徵,會安靜地重新訓練」 | 萃取預設關,`--insp` 不開窗(`FeatureManager_sig360_circle_line.cpp:8210-8252`、`:8834-8852`;只有 `SF` 與 `--sbm-train` 開窗) |
| `InspectionCore/docs/UINSP_VERDICT_PATH.md:130` | 「at `PERIF_CORE_PAIRING 1`, tid<0 → 不送」 | 原始碼無 `PERIF_CORE_PAIRING`;ESP32 分支 `have_identity = true`,永遠送(`wiringPanel.cpp:11856-11870`) |
| `InspectionCore/docs/HANDOVER_2026-12-08b.md:123` | 「4090 綁 INADDR_ANY」 | 同日稍後改 loopback(`49bd8980`) |
| `logctrl/include/log_crash.h:4-10` | Win 用 SetUnhandledExceptionFilter **+ AddVectoredExceptionHandler**,處理器 re-raise | 只有前者 + `set_terminate`;回 `EXCEPTION_CONTINUE_SEARCH`(`log_crash_win.cpp:222-265`) |

---

## 13. 附錄

### 13.1 `wiringPanel.cpp` 找路(2026-12-08 行號)

| 行 | 內容 |
|---|---|
| 1-130 | include、`_VERSION_`(103)、全域 |
| 225-340 | snapshot 策略、kept-sample 宣告、frame ring(258/311) |
| 398-454 | 佇列 |
| 480-1000 | camTrigDrive、方言說明、`device_pairing`(死)、`skip_inspection` |
| 1031-1100 | slow frame、watchdog 週期 |
| 1212 | `MT_LOCK` 巨集 |
| 1422-1480 | 執行緒優先序 |
| 1558-2200 | `class PerifChannel`(rx tap、時間戳合成) |
| 2550-2720 | `ws_port`、`CamInitStyle`、`InspectionContext`(SI 參數、area bypass) |
| 2875-2950 | lens / field calib 載入 |
| 3221 | `CameraSetup` |
| 3782-3900 | `inspection_region` / `clean_regions` 載入、`eval_clean_regions` |
| 4079 | `setup_machine_setting` |
| 4674-9200 | BPG `toUpperLayer` / `toUpperLayer_dispatch`(所有 TL) |
| 9215 | `CameraSettingFromFile` |
| 9643-9990 | 相機 frame callback |
| 10156-10276 | 判定封包、cat 對應 |
| 10280-10700 | kept-sample 實作 |
| 11215 | `PerifConsoleThread` |
| 11574 | `ControlSocketThread` |
| 11789 | `perifDeliverResult` |
| 12373-12930 | slow-frame / watchdog / cam-state / ping / send 執行緒 |
| 12927 | `InspSnapSaveThread` |
| 13168 | `ImgPipeDatViewThread` |
| 13300-14600 | `ImgPipeProcessCenter_imp`(每張 frame) |
| 14606 | `ImgPipeProcessThread` |
| 14662-14920 | `ws_callback`(單一 client、HR) |
| 14928 | `getCamera` |
| 15011-15293 | `mainLoop` |
| 15509 | `trigger_test_crash` |
| 15543-16434 | `cp_main`(CLI) |

### 13.2 2026-11 以後 `InspectionCore/` 的變更

```
49bd8980 2026-12-08 The core and the log server listen on loopback only
a5c7ec76 2026-12-08 Crash dumps land where they are kept, and the fpe test divides
3c9267c6 2026-12-08 The crash bundle packed the wrong crash, and the test crashed the wrong way
a2a2f12c 2026-12-08 visSele.exe says who made it and which commit it is      (visSele.rc)
f5d61ab3 2026-12-08 The core panel can crash the core, deliberately           (SC crash_test)
1ee08c5d 2026-12-08 A dump says which build it came from                      (dmp 檔名帶 hash)
9c429843 2026-12-08 The camera's range read was discarded, and its step divided by zero
                    (CameraLayer_HikRobot_Camera.hpp:221-245 leastSatiValue nInc 防呆)
1f287d27 / 2d31b83c / b92ff21c / a8221ff2 / 133d5c0d   報告與 handover 文件
```

### 13.3 相關文件(讀前先看本文 §12)

- `InspectionCore/docs/CORE0_1_CAVEATS.md`:追加式陷阱帳本,grep 症狀,不要通讀。
- `InspectionCore/docs/SBM_DEF_FORMAT_2026-09-04.md`:SBM def 格式(仍有效)。
- `InspectionCore/docs/UINSP_VERDICT_PATH.md`:判定可能被改變的每個分岔(行號已漂移,§5.1 過時)。
- `InspectionCore/docs/REPORT_2026-12-08_camera_divide_by_zero.md`:minidump rebase 算法與「錯版符號不報錯」的實證。
- `docs/SYSTEM_OVERVIEW.md`:跨層總覽(2026-09-23)。
