# 周邊板與韌體參考(uInspESP32 / slideInsp_ESP32)

> 狀態:**現況文件**,2026-12-08 依程式碼撰寫。程式碼是唯一真相;本文與程式碼不符時以程式碼為準,並請當場修正本文。
> 範圍:**生產韌體** `Peripheral/uInspESP32/`(uInsp,轉盤機)與 `Peripheral/slideInsp_ESP32/`(SLID,滑軌機),以及 SLID 板線路圖 `PCB/SLID/untitled.sch`。
> 核心(visSele.exe)、WebUI、啟動器只寫到**介面**為止(序列協定、主機送的指令、主機讀的回覆)。

縮寫(下文引用行號時使用):

| 縮寫 | 檔案 |
|---|---|
| `LF` | `Peripheral/uInspESP32/src/app/LegacyFirmware.cpp`(約 12.2k 行,uInsp 的主體) |
| `DLP` | `Peripheral/uInspESP32/src/comm/Data_Layer_Protocol.cpp` |
| `DLPh` | `Peripheral/uInspESP32/include/comm/Data_Layer_Protocol.hpp` |
| `MC` | `Peripheral/uInspESP32/src/config/MachineConfig.cpp` |
| `HW` | `Peripheral/uInspESP32/include/config/HardwareConfig.hpp` |
| `FT` | `Peripheral/uInspESP32/include/core/FirmwareTypes.hpp` |
| `SI` | `Peripheral/slideInsp_ESP32/slideInsp.ino` |
| `SDLP` | `Peripheral/slideInsp_ESP32/Data_Layer/Data_Layer_Protocol.cpp` |
| `WP` | `InspectionCore/Core0_1/wiringPanel.cpp`(核心,只引介面處) |

行號會漂移;函式名稱與字串不會。找不到行號時 grep 引號裡的字串。

---

## 目錄

1. [總覽:兩塊板、一條 USB 序列線](#1-總覽兩塊板一條-usb-序列線)
2. [uInspESP32(轉盤機)](#2-uinspesp32轉盤機)
3. [slideInsp_ESP32(SLID,滑軌機)](#3-slideinsp_esp32slid滑軌機)
4. [燒錄:fw_bundle、DIO/QIO、怎麼驗](#4-燒錄fw_bundledioqio怎麼驗)
5. [非生產韌體:uInspMEGA、uInspESP32_v2](#5-非生產韌體uinspmegauinspesp32_v2)
6. [陷阱 / 不要被誤導](#6-陷阱--不要被誤導)
7. [過時聲明(文件被程式碼推翻)](#7-過時聲明文件被程式碼推翻)
8. [未驗證清單](#8-未驗證清單)

---

## 1. 總覽:兩塊板、一條 USB 序列線

| | uInspESP32 | slideInsp_ESP32(SLID) |
|---|---|---|
| 機台 | 旋轉玻璃盤全檢機 | 滑軌檢測機 |
| 板子做什麼 | 驅動盤面步進馬達、閘門感測、相機/背光觸發、**依判定噴氣分選**(SEL1–3)、送料器 | 閘門感測、相機/背光觸發、急停輸出(EM_STOP)。**板子不分選** |
| MCU / 時脈 | ESP32,240 MHz,flash QIO 80 MHz(`Peripheral/uInspESP32/platformio.ini:16-19`) | ESP32,**80 MHz**,flash 未指定(=dio 40 MHz 預設)(`Peripheral/slideInsp_ESP32/platformio.ini:23-25`) |
| 序列 | 230400(`LF:10245`) | 230400(`SI:549`) |
| 判定配對 | 板子自己做(相機時間戳 `cam_ts` ↔ 物件 `cam_us`) | 無 |
| 持久化 | NVS(設定 + 計數器) | **無**(全部 RAM,斷電回編譯預設) |
| 主機方言 | `machine_type:"uInspESP32"`(開 `tx_trailer`) | **不設** `machine_type`(落到 uInspMEGA 路徑) |
| 版本查詢 | `get_fw_version` → `git`/`build`;`get_version` | `get_fw_version` → `rev`/`git`/`build`(2026-12-08 起) |

主機端方言由 `machine_setting.json` 該周邊的 `*_peripheral_conn_info.machine_type` 決定,WebUI 在 PD CONNECT 時整包轉給核心(`WP:8843-8853`)。只有字串 `"uInspESP32"` 會切到 ESP32 方言並打開 `tx_trailer`;不存在或不認得 → `PERIF_UINSP_MEGA`,並記 LOGW(`WP:8871-8880`)。

> **SLID 的 conn_info 絕對不要加 `"machine_type":"uInspESP32"`。** SLID 的 parser 看到幀後的 `*HHHH\n` 會在 `*` 進 `INIT_CHAR_ERROR`,之後只有逐位元組精確的 `{"type":"RESET"}` 能救(§3.4)。反過來,uInsp 沒設 `machine_type` 時,主機會把 uInsp 每一幀後面的 trailer 當垃圾,吞掉所有回覆(`WP:8854-8870`)。

---

## 2. uInspESP32(轉盤機)

### 2.1 在機台上做什麼

震動盤 → 轉盤 → **閘門感測(GATE)** → 相機站(L1A 背光 + CAM1 觸發;第二站 L2A/CAM2)→ **判定截止點 SWITCH** → 噴氣站 SEL1/SEL2/SEL3 → 末端。沒被噴到的料件回流重驗,所以「不動作」(NA)是安全預設。

板子負責全部即時部分:步進脈衝、閘門去彈跳、以步進計數排程每個站的開/關、把觸發宣告(`cam_trig`)送給主機、收主機的 `report{cam_ts,cat}`、**自己**用相機時鐘把報告配到正確物件、在 SWITCH 決定噴哪個閥。

### 2.2 硬體:腳位

腳位在 `HW:16-53`;執行中的板子用 `get_setup` 的 `io_map` 回報同一張表(`LF:98-111`、`LF:11404-11416`)。

| 信號 | GPIO | 方向 | 極性(預設) | 程式變數 / 巨集 | 備註 |
|---|---|---|---|---|---|
| L1A 背光 1 | 16 | out | 由 `io_on_level.L1A` 決定;**無設定時不驅動**(高阻) | `PIN_O_L1A`, `IOI_L1A` | 2026-08-06 起與 CAM1 分線(`HW:23-40`) |
| CAM1 相機 1 觸發 | 17 | out | `io_on_level.CAM1` | `PIN_O_CAM1`, `IOI_CAM1` | 時間戳以 CAM1 上升緣為準 |
| L2A 背光 2 | 18 | out | `io_on_level.L2A` | `PIN_O_L2A` | |
| CAM2 相機 2 觸發 | 19 | out | `io_on_level.CAM2` | `PIN_O_CAM2` | 每個物件都會排 CAM2,見 §6 |
| SEL1 噴氣 1 | 25 | out | `io_on_level.SEL1` | `PIN_O_SEL1` | |
| SEL2 噴氣 2 | 26 | out | `io_on_level.SEL2` | `PIN_O_SEL2` | |
| SEL3 噴氣 3 | 32 | out | `io_on_level.SEL3` | `PIN_O_SEL3` | 現在會真的動作(`LF:3923-3942`) |
| FEEDER 送料 | 21 | out | `io_on_level.FEEDER`;編譯預設 ON=LOW | `FEEDER_PIN`, `IOI_FEEDER` | READY 進入時打開(`LF:3315`) |
| GATE 閘門 | 27 | in | `INPUT_PULLUP` + `_senseInv_=true` → **腳位 LOW = 有料** | `PIN_I_GATE` | 不可設定(`LF:4436`, `LF:10337`) |
| STEPPER_PLS | 22 | out | 每次 ISR 翻轉一次 | `STEPPER_PLS_PIN` | `StepGo()` `LF:4751` |
| STEPPER_DIR | 23 | out | `plate.stepper_dir` | `STEPPER_DIR_PIN` | |
| STEPPER_EN | 13 | out | `plate.stepper_en_active`(編譯預設 0) | `STEPPER_EN_PIN` | |
| LED | 2 | out | — | `PIN_LED` | `LF:4285` |
| GPIO0 | 0 | — | — | — | `reboot_bootloader` 用 RTC hold 拉低進下載模式(`LF:9030-9038`) |

**輸出極性與「未武裝」**(`LF:31-48`, `LF:113-195`):
- 8 個致動輸出(L1A/CAM1/L2A/CAM2/SEL1-3/FEEDER)的 ON 電位由 `IO_INV_MASK` 決定(bit=1 表 ON 是 LOW)。所有 ISR 寫入都走 `IO_ON/IO_OFF`,主迴圈走 `io_drive()`。
- **開機時這 8 支腳不是輸出**,直到讀到一份對 8 個輸出都有明確 `io_on_level`(0/1、剛好 8 筆)的設定(`ioConfigCheck()` `LF:146-175`)。否則維持輸入(高阻),`io_armed:false`,`io_safe_why` 說明原因,`enter_insp_mode` 被拒(`LF:8879-8885`)。理由:這台機器是共陽光耦、全部 active-low,編譯預設極性是錯的,錯的極性 = 開機就噴氣/亮燈(`LF:113-131`)。
- `ioArm()` 先寫 OFF 電位再 `pinMode(OUTPUT)`,避免一瞬間輸出 LOW(`LF:177-188`)。
- 武裝來源:開機 `MachineConfig::ioConfigValid()`(`LF:10333`),或 `set_setup` 帶完整 `io_on_level`(`LF:12176-12182`,只在 `apply_hw=true` 時)。

### 2.3 韌體結構

| 元件 | 位置 | 內容 |
|---|---|---|
| `setup()` → `firmwareSetup()` | `src/main.cpp`, `LF:10196-10343` | RX 2048 / TX 4096 緩衝(**必須在 `begin()` 前**)、230400、XTAL 防呆(非 40 MHz 就重開,最多 5 次,`LF:10255-10264`)、`MachineConfig::begin()` 讀 NVS、還原計數器、task WDT 5 s panic(`LF:10293`)、建 timer(先 disable)、5 個 AUX task(實質未使用)、步進腳、`ioArm()`(若設定有效)、閘門 `INPUT_PULLUP`、`INIT_OK` → IDLE |
| `loop()` → `firmwareLoop()` | `LF:10501-` | WDT reset → 服務群(`syncPulseService`、`spinupService`、`procAutoService`、`recalService`、`recalPendingService`、`phantomTrainService`、`bootReasonService`)→ 燈 hold 逾時 → 主機鏈路看門狗 → ISR 待處理錯誤 → 狀態機 NOP tick → 每秒 `SYSTIME` dbg → latch 提示信標 → 收序列 → 送 `cam_trig`/`system_info` 佇列 → `selSafeService`/計數器 NVS 服務 → 盤速斜坡 |
| 步進 ISR `onTimer()` | `LF:4979-5092`(IRAM) | `SYS_STEP_COUNT++` → `StepGo()` → `GateSensing()` → `phantomServiceISR()` → `Run_ACTS(SYS_STEP_COUNT)`,並量每段耗時 |
| Timer | `LF:10299-10305`, `LF:11131` | 預除後 10 MHz(`_TICK2SEC_BASE_`=1e7);alarm = `(1e7/2)/PLATE_FREQ_CURRENT` → **ISR 頻率 = 2 × plate_freq**。`PLATE_FREQ_CURRENT==0` 時 alarm 關閉,ISR 不跑 |
| 佇列 | `LF:2571-2650` | `TaskQ2CommInfoQ`(20,主迴圈單生產者)、`ISRTrigQ`(ISR→主迴圈 SPSC,POD) |

**「tick」的定義**:`SYS_STEP_COUNT` 每次 ISR 加 1,也就是步進信號的每一個邊緣。`plate_freq` 的單位是 Hz(步進脈衝/秒),1 tick = 1/(2·plate_freq) 秒。所有 `stage_pulse_offset` 都以 tick 計。

### 2.4 狀態機 `SYS_STATE`

定義在 `FT:28-102`(X-macro,`get_state_names` 會原樣吐出)。

| 值 | 狀態 | 進入動作 / 迴圈動作(`SYS_STATE_LIFECYCLE`, `LF:3072-3415`) |
|---|---|---|
| 0 | `INIT` | 離開時:擋閘門、目標轉速 0、若已武裝把 FEEDER 關掉並設為輸出 |
| 100 | `IDLE` | 進入:擋閘門、光/相機 OFF、清管線、SEL 在一個噴氣寬度後才關(`SEL_SAFE_AT_MS`)、`CNT_SAVE_AT_REST=true`。**迴圈:`PLATE_FREQ_TARGET = PLATE_FREQ_SETPOINT`**(`LF:3192`)——**IDLE 會以 `plate.freq` 轉盤**,要停盤得把 `plate.freq` 設 0 |
| 102 | `INSPECTION_MODE_CAL` | 進入:`calibrationBegin(true)` → 關閘門、關送料、`CAM_SYNC.reset()`。**迴圈:目標轉速 0(盤面停止)**(`LF:3238`)。以 `calFireNow()` 直接打相機,等主機回 `cam_ts` 學時鐘 |
| 103 | `INSPECTION_MODE_SPINUP` | 加速到 `plate.freq`;30 s 內未穩定 → `PLATE_SPINUP_TIMEOUT`(15)(`LF:5382`, `LF:6098`) |
| 101 | `INSPECTION_MODE_READY` | 進入:開閘門、**FEEDER ON**、`CONSEC_UNANSWERED=0`。離開:關閘門、FEEDER OFF |
| 104 | `INSPECTION_MODE_RECAL` | 時鐘重建的退路(保持轉速) |
| 140 | `INSPECTION_MODE_TEST` | 開閘門、保持轉速;**錯誤動作在此狀態沒有轉移**(見下) |
| 112 | `INSPECTION_MODE_ERROR` | 進入:**目標轉速 0(停盤)**、擋閘門、光/相機 OFF、清管線、SEL 延後關、`ERROR_LOG_PUSH(code)`、排一次計數器 NVS 存檔(`LF:3343-3392`) |
| 113 | `INSPECTION_MODE_FATAL` | **沒有任何轉移會進入它**(轉移表 `FT:63-102` 沒有 `INSPECTION_FATAL`)。實質死碼 |
| 200 | `NOP` | |

轉移(`FT:63-102`):

```
INIT --INIT_OK--> IDLE
IDLE --PREPARE_TO_ENTER_INSPECTION_MODE--> CAL --CAL_DONE--> SPINUP --SPIN_READY--> READY
IDLE --ENTER_INSPECTION_TEST_MODE--> TEST --EXIT--> IDLE
READY --RECAL_START--> RECAL --CAL_DONE--> READY
CAL/SPINUP/READY/RECAL --INSPECTION_ERROR--> ERROR
CAL/SPINUP/READY/RECAL/ERROR --EXIT_INSPECTION_MODE--> IDLE
ERROR --INSPECTION_ERROR_REDEEM--> CAL      (clear_error / RESET 後重新校正)
```

`SYS_STATE_Transfer()`(`LF:3418-3500`)查不到 (state, act) 組合時**什麼也不做**:例如在 IDLE 或 TEST 發生的 `INSPECTION_ERROR` 不會進 ERROR,也不會進 `ERROR_HIST`(`ERROR_LOG_PUSH` 只在 ERROR 進入時呼叫)。狀態變化會產生一則 `system_info`(`"State changed from %d to %d err=%d"`)。

錯誤碼 `GEN_ERROR_CODE`(`FT:121-149`,`get_state_names` 的 `err` 物件帶說明文字):

| 碼 | 名稱 | 誰拋 |
|---|---|---|
| 1 | `INSP_RESULT_MATCHES_NO_OBJECT` | `report` 配不到物件且判定為致命(§2.6) `LF:8567` |
| 2 | `OBJECT_HAS_NO_INSP_RESULT` | SWITCH 時無判定且超過 `skip_policy.stop_after`(§2.7) |
| 10 | `INSP_CAM_TRIG_INFO_CANNOT_BE_SENT` | `ISRTrigQ` 滿(`LF:3774`, `LF:3855`) |
| 11 | `SERIAL_PROTOCOL_ERROR` | 協定錯誤 latch(`recv_ERROR` `LF:5163-5212`) |
| 12 | `HOST_LINK_TIMEOUT` | `comm_lost_backup` 開且 `host_timeout_ms` 內無有效幀(`LF:10560-10572`) |
| 13 | `CAM_CLOCK_LOST` | 連續 `LOST_N=2` 幀落在視窗外(`LF:627`, `LF:8280`) |
| 14 | `CAM_CLOCK_CAL_FAILED` | CAL 30 s 內未收斂(`LF:5389`, `LF:5461`) |
| 15 | `PLATE_SPINUP_TIMEOUT` | SPINUP 30 s 未達速 |
| 16 | `CAM_PAIRING_DISAGREE` | 宣告存在,**目前程式碼中沒有拋出點**(grep 只在 `FT`) |
| 255 | `SEL_ACT_LIMIT_REACHES` | `SEL1_ACT_COUNTDOWN` 在 READY 中用完(`LF:11175-11181`) |

### 2.5 時序:全部以步進計數排程

**閘門**(`GateSensing()` `LF:4480-`,在步進 ISR 內):計數式去彈跳(`gate.debounce_rise` 預設 2、`debounce_fall`,單位 = ISR 次數)。一個完整脈衝得到 `start_pulse`/`end_pulse`;寬度 `diff` 必須 `minWidth < diff < maxWidth`(`gate.pulse_min_width` 預設 0、`pulse_max_width` 預設 1000 tick)。參考點 `gate_ref`:`"trailing"`(後緣,預設)或 `"center"`(`LF:4555-4558`)。之後經距離門檻(`min_detect_dist_um` 2000)、時間門檻(`min_detect_sep_us` 30000)、處理速率門檻等(`newPulseEvent()` `LF:3522`),每種拒絕各有計數器(`get_running_stat.gate.rej_*`)。

**排程**(`ActRegister_pipeLineInfo()` `LF:3618-3660`):物件被接受後,以 `gate_pulse` 為錨,把每個站的 on/off 任務推進各自的佇列(`ACT_L1A/CAM1/L2A/CAM2/SWITCH`,之後 SEL1–3)。`Run_ACTS(cur_pulse)` 在每次 ISR 檢查佇列尾,到點就動作。

預設偏移(`LF:1834-1850`,tick):

| 站 | on | off |
|---|---|---|
| L1A / CAM1 / L2A / CAM2 | 654 | 672 |
| SWITCH(判定截止) | 29900 | — |
| SEL1 | 30000 | 31500 |
| SEL2 | 30010 | 31510 |
| SEL3 | 30020 | 31520 |

**寬度是時間,偏移是位置**:`stage_pulse_width_us`(µs)和 `stage_pulse_center` 由 `STAGE_PULSE_WIDTH_apply(pf)` 以參考轉速換算成 tick 寫回 `*_off`(`ticks = us·2·pf/1e6`,向上取整,`LF:2268-2300`)。SEL 寬度超過半個進料間距只警告不夾制。

**SWITCH**(`LF:3880-4000`):讀物件的 `insp_status`,經 `selTestVerdict()`(測試模式可改寫)後:
- `1/2/3` → 推 `ACT_SEL1/2/3` 的 on/off;`CONSEC_UNANSWERED=0`
- `0xFFFF`(NA)→ 不噴,`NA_Count++`
- `SKIP`(-2100)/`UNSET`(-2000)→ 不噴,計數,依 `UNANSWERED_POLICY` 決定是否停機(§2.7)
- stealth 物件(時鐘 top-up 用)→ 什麼都不做也不計數

**SEL 計數在噴氣「開始」時加**(`LF:4039`, `4063`, `4095`),前提是 `sel_ok = PLATE_RUNNING && !SYS_STEPPER_DISABLED && !DRY_RUN && !faultSuppressSel()`;否則 `SEL_SUPPRESSED_N++`。SEL1 另有配額 `SEL1_ACT_COUNTDOWN`(預設 -1 無限,`LF:465`)。

**手動/校正路徑是時間式的**:`trig_cam_pulse`、`trig_cam_burst`、`calFireNow()` 用 `delayMicroseconds` 直接打腳。`blow` 用步進計數排程,所以**盤面不轉時拒絕**(OFF 是 tick 截止,盤不轉閥就關不掉,`LF:9152-9200`)。

### 2.6 相機時鐘 `CAM_SYNC`(配對的唯一機制)

`struct CamClockSync`(`LF:608-1040`)。板子記錄每個物件 CAM 觸發時的 `cam_us`(esp_timer),主機回報該幀相機時間戳 `cam_ts`;`offset_us = cam_ts - cam_us`。

| 參數 | 值 | 位置 |
|---|---|---|
| `TOL_US` 配對視窗 | 預設 5000 µs;`cam.match_window_us` 或由 `cam.match_tolerance_mm` 依轉速推得;下限 200;再被夾到間距一半 | `LF:1024`, `LF:11880-11934`, `clampMatchWindowToSpacing()` |
| `BOOT_N` | 8 個樣本建立初始 offset | `LF:622` |
| `LOST_N` | 連續 2 幀視窗外 → `CAM_CLOCK_LOST` | `LF:627` |
| `DRIFT_COMP` | 預設 true(斜率補償) | `LF:1040` |
| `recal_idle_ms` | 預設 10000;0 關閉;下限 2000 | `LF:5359`, `LF:11966-11967` |
| `cal_pulse_us` | 600 | `LF:5393` |

流程:
1. **CAL(盤面靜止)**:`syncPulseService` 一次只發一個 sync 物件(`calFireNow()`),主機回 `report{cam_ts}`;以 `bySync`(唯一未回覆的 sync 物件)配對,只有 sync 樣本會「教」時鐘(`LF:8254`)。收斂 → `CAL_DONE`;30 s 不收斂 → 14。
2. **運轉中**:每份報告找 `cam_us` 最接近 `expectedCamUs(cam_ts)` 的物件;差距 ≤ `TOL_US` 即配上(`byTs`)並以該樣本重新量 offset。
3. **閒置 top-up**:閒置超過 `recal_idle_ms` 時 `recalService()` 發一個 **stealth** 物件(不亮燈、不噴、不計數)刷新時鐘;4 s 內沒刷新才退回完整 RECAL(`LF:5367`, `LF:5970-6070`)。**`recalService()` 在 `!CAM_SYNC.valid` 時直接 return**(`LF:5974`)——它無法從零建立時鐘。

**配不到的報告**(`LF:8475-8580`)分類:

| `why` | 條件 | 致命? |
|---|---|---|
| `clock-invalid` | `!CAM_SYNC.valid` | **立即致命**,err 1 |
| `no-object` | 管線內沒有候選 | 否,`NOMATCH_ORPHAN++` |
| `late-swept` | 最近物件 > 4×TOL(物件已過 SWITCH) | 否,`NOMATCH_LATE++`,不動 CONSEC |
| `out-of-window` | 有候選但在視窗外 | 否,`NOMATCH_WINDOW++`,交給 `gate()` 的 LOST_N |
| `unwatched` | 沒 cam_ts 或 cat==-1 等 | 致命 |
| `consecutive` | `CONSEC_NOMATCH ≥ skip_policy.nomatch_stop_after`(預設 8) | 致命 |

### 2.7 判定、分選、`UNANSWERED_POLICY`

`report` 的 `cat` 只接受 `-1, 1, 2, 3, 0xFFFF`(`LF:8155`),其他值回 `err:"bad_cat"`。同一物件第二份報告:**保留數值較小者**(「越小越嚴重」,`LF:8400-8440`),記 `REP_REPEAT_*`。

`cat_ok` / `cat_ng` **不是韌體設定**,是主機的 conn_info(`WP:8885-8960`):核心把 OK/NG 映射成 SEL 號碼。任一缺漏 → 每個判定都送 NA、什麼都不噴,而且只有 LOGW/LOGE。

`skip_policy`(`LF:1195-1203`, `LF:12025-12045`):

| JSON `mode` | `UNANSWERED_POLICY` | 行為 |
|---|---|---|
| `"none"`(或 `"slow_only"`) | 0(**編譯預設**) | SKIP/UNSET 只計數、不噴、**永不停機**;`get_setup` 會附 `unsafe:true` |
| `"stop_only"`(或 `"slow_and_stop"`) | 1 | 連續 `stop_after`(預設 5)個未判定 → err 2 |

`get_setup` 永遠回報 `stop_only`/`none` 兩種名稱之一。

### 2.8 計數器、`reset_running_stat`,以及為什麼清計數會停盤

計數器:`SEL1/2/3_Count`、`NA`、`SKIP`、`UNANSWERED`、`SEL_SUPPRESSED`、`SEL1_NO_QUOTA`、`NOMATCH_*`(`get_running_stat.count`,`LF:7609-7680`)。

**持久化**(`MC:521-590` 的 `cnt_json`):開機無條件還原(`LF:10276-10292`,`get_backup_stat.cnt_restored`)。寫入時機:
- 進入 ERROR(`LF:3389`)
- 正常停止後盤面完全靜止(`CNT_SAVE_AT_REST` → `countersRestService()`,`LF:2913-2921`)
- `save_counters` 指令(盤面靜止才接受,`LF:7087-7140`)
- 非運轉狀態下主機失聯超過 `host_timeout_ms`(`LF:10600-10618`,每次失聯一次)
- 內容與上次存的相同就跳過(`cnt_nvs_skipped`)

> 主機開序列埠會拉 DTR、**重開這塊板**(`LF:7098` 的註解)。這是計數器要存 NVS 的原因。

**`reset_running_stat`**(`LF:7231-7355`)有兩種:
- `{"hwm":true}`:只清高水位/平均值,**不碰計數器與時鐘**,回 `clock_reset:false`。
- 預設(完整):清所有計數、排 NVS 清除(`LF:7292`)、**`CAM_SYNC.reset()`**(`LF:7343`),回 `clock_reset:true`。

**清計數會停盤的完整鏈**(與 `InspectionCore/docs/HANDOVER_2026-12-03.md` §3 一致,已對照程式碼):
1. WebUI 的「歸零統計」送完整版 `reset_running_stat` → `CAM_SYNC.valid=false`(`LF:749`)。
2. 下一份報告走到 `LF:8547` 的 `clock-invalid` → **立即致命**,err 1 → ERROR 進入時目標轉速 0(`LF:3347`)→ **停盤**。
3. 時鐘不會自己重建:`recalService()` 需要 valid 才動(`LF:5974`)。
4. 只有 CAL 能重建,而 CAL 本身停盤。`clear_error` → REDEEM → CAL → SPINUP → READY 會自動回來。
5. 盤上沒料只是延後:第一顆料進來就停。

操作建議(到韌體加「只清計數」旗標之前):先停機再歸零,再 `clear_error` 讓它重新校正。

### 2.9 序列協定

**框架 `Data_JsonRaw_Layer`**(`DLP`、`DLPh`):
- 入站:INIT 狀態下遇 `{`/`[` → JSON 模式,以 `json_seg_parser`(深度上限 48,`include/comm/json_seg_parser.hpp:23`)找平衡的物件;`0x01` → JSONRAW 二進位幀(頭 7 B + 長度延伸 + 自訂 4-bit 表 CRC32);空白/CR/LF 略過(`DLP:373-376`);其他字元 → `INIT_CHAR_ERROR` latch。
- 組幀緩衝 2048 B(`DLPh:26`),滿了 → `RECV_BUFFER_FULL` latch。
- **完整性 trailer**:`{...}*HHHH\n`,HHHH = CRC16-CCITT(init 0xFFFF,poly 0x1021)over JSON 位元組(`DLP:219-238`)。
  - **板子送出的每一幀都附 trailer**(`send_json_string`)。
  - 入站 trailer 可有可無(`RTYPE::TRAILER` `DLP:450-478`):沒有 → 照常交付;有且正確 → `rx_crc_ok++`;**錯誤或格式不對 → 丟棄並 `rx_crc_fail++`,不 latch**(`finishJsonFrame()` `DLP:322-339`)。
  - `last_rx_ms` 只在有效幀更新,主機鏈路看門狗讀它。

**錯誤 / latch / 重新同步**:
- 兩層 latch:parser 層 `protocolErrorActive`(`enterProtocolError()` `DLP:35-50`,計 `rx_latch_n`),應用層 `commsErrorLatched`(`recv_ERROR()` `LF:5163-5212`,第一次時把狀態推到 ERROR/11)。
- latch 中:
  - parser 若處於 `RTYPE::ERROR`,只掃描原始緩衝裡的 `"type" : "RESET"` 或 `"type" : "clear_error"`(**冒號兩側允許空白**,`matchTypeValueAt()` `DLP:72-84`),找到 → `recv_RESET()` 或 `recv_CLEAR_ERROR()`,清 latch,進 `RESYNC`(丟到下一個換行為止,因為那一幀自己也帶 trailer)(`DLP:85-175`)。
  - parser 正常但 `commsErrorLatched` 時,**除了 `RESET` 之外的所有指令都回 `{"ack":false,"err":"serial_error_locked"}`**(`LF:6370-6382`)。
  - 每秒送一則 `{"type":"latched","data":"err=... since_ms=... discarded=... send=clear_error"}`(`LF:10686-10700`)。
- `RESET`:`handleResetCommand()`(`LF:10019-10034`)清兩層 latch、**所有輸出(含 SEL)立即 OFF**、若原本 latch 且在 ERROR 則 REDEEM;回 `{"type":"RESET_OK","data":""}`(無 `id`)。核心每次 CONNECT 送兩次 RESET(見 `Peripheral/uInspESP32/docs/INTEGRATION_MAP.md` §5.5;核心另有 auto-RESYNC 也送 RESET_PACKET)。
- 語意錯誤**不 latch**:缺 `type` → `{"type":"resp","ack":false,"err":"missing_type"}`(`LF:6344-6362`);未知 type → `{"type":<原字串>,"err":"unknown_type","ack":false}`(`LF:9909-9925`)。

**回覆格式**:`retdoc` + `"id"`(照抄請求的 id)+ `"ack"`,以 `send_json_or_error()` 序列化到 3584 B 緩衝(`LF:9928-9940`);放不下就改送 `{"err":"buf_overflow","at":...,"cap":...,"id":...,"ack":false}`(`LF:4244-4270`)。**主機端讀行上限 4096 B**(`LF:7697` 註解),所以 `get_running_stat` 不能再長。很多回覆**沒有 `type` 欄位**(例如 `get_setup`、`clear_error`、`pin_read`),主機必須用 `id` 對應。

**非同步上行訊息**(主迴圈送,`LF:10740-10860`):

| type | 欄位 | 何時 |
|---|---|---|
| `cam_trig` | `q`(事件序號)、`tid`、`cam`(1/2)、`t_us`、`gate_pulse`、`w`、`Qs`、`sync`(僅 sync 物件) | 每個物件的 CAM1 **與** CAM2 觸發各一則;`trig_report{on:false}` 可關閉(計 `trig_suppressed`) |
| `system_info` | `q`、`state`、`error_hist`、`log` | 狀態轉移、序列錯誤 |
| `cam_trig_tagged` | `camera_id`、`tag`、`trigger_id` | 舊路徑(`trigInfo`) |
| `{"dbg":"..."}` | 文字 | `dbg_printf`;包含每秒一次 `SYSTIME: N ms` |
| `latched` | 見上 | latch 中每秒 |
| `RESET_OK` / `CLEAR_ERROR_OK` | `data:""` | 回應 RESET / latch 中的 clear_error |

### 2.10 指令表(uInsp)

所有指令經 `MData_JR::recv_jsonRaw_data()`(`LF:6322-9941`)分派。「靜止閘」= `cfgPersistDeny()`(`LF:6310-6320`):必須在 IDLE 或 READY、`plate.freq==0` 且盤面已停,否則回 `err`/`persist_err` + `state`。

**連線 / 身分**

| type | 參數 | 回覆 | 副作用 / 備註 |
|---|---|---|---|
| `RESET` | — | `{"type":"RESET_OK"}`(無 id) | 清 latch、全部輸出 OFF、ERROR 時 REDEEM(`LF:6384-6388`) |
| `get_version` | `version`(選) | `{"type":"rsp_JsonRaw_version","id":100446,"version":"0.0.1","git":...,"build":...}` | **id 固定 100446,不照抄請求 id**(`DLP:191-198`) |
| `get_fw_version` | — | `{"type":"fw_version","git":...,"build":...}` | **沒有 `rev`**(uInsp 的 fw_version.py 不產生 build number)(`LF:6847-6853`) |
| `ping` / `PING` | — | `{"type":"pong"}`(小寫) | |
| `bye` | — | ack | 無動作 |
| `get_state_names` | — | `state_names`:`state{值:名稱}`、`err{碼:說明}` | |

**設定 / NVS**

| type | 參數 | 回覆 | 副作用 |
|---|---|---|---|
| `get_setup` | — | 全設定(§2.11)+ `ver:"0.0.0 Alpha"`、`name:"uInspESP32"`、`cfg_crc`、`cfg_stale_*` | 無 `type` 欄位(`LF:6975-6997`) |
| `get_schema` | — | `io_on_level` 規則、`io_armed`、`defaulted[]`、`stale_n` | `LF:6913-6973` |
| `set_setup` | 設定群組 + 選 `persist:true` | `type:set_setup`;未知鍵 → **整份拒絕** `err:"unknown_keys"`;型別不符 → `unapplied[]`;`persist` 被拒 → `ack:false, persist_err` | `report_match_pcnt:true` 或 `report_match_ts:false` 被拒(`LF:6999-7085`)。RAM 立即生效,即使 persist 被拒 |
| `save_setup` | — | `persisted` | 靜止閘(`LF:7141-7158`) |
| `restore_setup` | — | `from_nvs` | NVS → RAM,不碰硬體/IO 武裝(`LF:7159-7197`) |
| `clear_saved_setup` | — | `cleared` | 靜止閘;只清 NVS,RAM 不變(`LF:7199-7229`) |
| `comm_lost_backup` | `on`(預設 true)、`host_timeout_ms` | `on`、`host_timeout_ms` | 武裝主機鏈路看門狗(**不持久,每次開機 false**,`LF:1213-1222`) |

**運轉 / 狀態**

| type | 參數 | 回覆 | 副作用 |
|---|---|---|---|
| `enter_insp_mode` | — | `type:enter_insp_mode`;拒絕:`io_not_configured` / `plate_freq_is_zero` / jog 中 | IDLE → CAL(`LF:8862-8903`) |
| `enter_insp_test_mode` | — | `dry_run` | IDLE → TEST(`LF:8905-8952`) |
| `exit_insp_mode` | — | ack | → IDLE(**不停盤**,IDLE 以 `plate.freq` 轉) |
| `clear_error` | — | ack | 清管線、REDEEM(ERROR → CAL)(`LF:8587-8592`)。**不清 `commsErrorLatched`**,見 §6 |
| `clear_error_history` | — | ack | 清 `ERROR_HIST` |
| `report` | `cam_ts`(u64)、`cat`、`hus`(選)、`tid`(不再使用) | `tr`(距 SWITCH 剩餘 tick)、`ack`;失敗 `ack:false`;`bad_cat` | §2.6 / §2.7(`LF:8129-8584`) |
| `set_gate_disable` | `on`(bool) | `gate_disabled` | 忽略實體閘門(注入仍有效) |
| `set_dry_run` | `on` | `dry_run`、`stepper_disabled` | 盤面靜止才可;dry run 時不發步進、不噴 |
| `stepper_enable` | — | ack | EN 腳設 active |
| `stepper_disable` | — | ack | 靜止閘 |
| `set_sel1_cd` / `get_sel1_cd` | `count`(-1=無限,必填) | `sel1_cd` | 配額用完在 READY → err 255 |
| `sel_test` | `mode`(off/all/alt/mid)、`sel`、`start` | 模式狀態 | 在 SWITCH 改寫致動(不改判定計數) |

**統計 / 診斷(唯讀或只清統計)**

| type | 回覆重點 | 備註 |
|---|---|---|
| `poll` | `state`、`plate_freq`、`plate_freq_meas`、`step_count`、佇列深度、`err`、`nerr`、`cfg_crc` | ~120 B 的熱輪詢,用來取代輪詢 `get_setup`/`get_running_stat`(`LF:7370-7425`) |
| `get_running_stat` | `count`、`yield`、`gate`、`cam_sync`、`health`、`pipe`、`di`(原始輸入電位)、`error_hist`、`sel_guard`、`jog`、`fault`… | `reset_stat_maximum:true` 只清峰值;最大的回覆(`LF:7443-8127`) |
| `reset_running_stat` | `clock_reset` | **完整版會清時鐘,見 §2.8** |
| `get_motion_diag` | 加速度、斜坡卡頓、`json_len_max`/`json_cap` | |
| `get_backup_stat` | `cnt_restored`、`cnt_nvs_*`、`host_timeout_ms` | |
| `get_verdict_log` / `clear_verdict_log` | 最近 64 筆 `tid[]`、`cat[]`(實際套用值) | 抓配對滑移用 |
| `get_width_hist` | 閘門寬度直方圖 | |
| `get_spikes` / `reset_latency_stat` | 回報延遲直方圖 | |
| `pushlog` | 註冊視窗 | |
| `io_trace_arm` / `io_trace_stop` / `io_trace_dump` | IO 事件追蹤 | dump 自行組 JSON |

**手動 IO / 測試治具**(多數受靜止閘;生產中勿用)

| type | 參數 | 閘 | 備註 |
|---|---|---|---|
| `trig_cam_pulse` | `cpin`、`lpin`、`light_delay`(500)、`light_duration`(15000)、`trigger_id` | **無** | 先開燈再觸發;阻塞 ~15 ms;推一則 `cam_trig` |
| `trig_cam_burst` | `count`、`period_us`/`hz`、`light_*`、`insert_*`、pattern | 靜止閘 | 阻塞最長 30 s,自己餵 WDT |
| `light` | `ch`(L1A/L2A)、`on`、`timeout_ms`(預設 60 s,上限 300 s) | on 時靜止閘 | 非 IDLE/READY 自動關 |
| `io_hold` | `ch`(IO_POL_TAB 名)、`on`、`timeout_ms` | 需已武裝 + 靜止閘 | |
| `io_test` | `name`、`ms`(≤2000) | 靜止閘 | 脈衝一次後必關 |
| `sel_act` | `idx`(1–3)、`delay`(≤2000 ms) | 靜止閘 | 阻塞 |
| `blow` | `sel` | 盤必須在轉 | 以 tick 排程,無判定無物件 |
| `pin_mode` / `pin_on` / `pin_off` | `pin`、`mode` | 靜止閘 | **`pin_on/off` 寫原始 HIGH/LOW,不看極性** |
| `pin_read` | `pin` 或 `pins[]` | 無 | 原始 `digitalRead` |
| `jog_arm` / `jog` / `jog_end` | `freq`、`offset` | jog_arm 需 IDLE | 站位校正工具 |
| `trig_phantom_pulse` / `trig_phantom_train` / `virt_pulse` | 數量、週期、抖動、`stealth` | 無 | 注入假物件(由 ISR 產生) |
| `trig_report` | `on` | 無 | 開關 `cam_trig` 上行 |
| `cam_limit` | `fps_mhz` | 無 | **不回覆**(`doRsp=false`,`LF:9069-9090`) |
| `fault` | `sel_suppress`、`skip_trig`、`tid_n`、`tid_offset`、`clear` | 無 | 故障注入,狀態會出現在 `get_running_stat.fault` |
| `reboot_bootloader` | `confirm:true` | 靜止閘 | GPIO0 hold 低 + 軟重置 → 下載模式 |
| `wdt_test` / `crash_test` | `confirm:true`、`mode:"abort"` | 無 | 故意當機 |
| `aux_test` | `aid` | — | 回 `msg:"Try more"`, ack false |

### 2.11 設定:`get_setup` / `set_setup`

`set_setup` 文件**分群組**;頂層扁平鍵(例如 `{"plate_freq":...}`)不存在,會被當未知鍵整份拒絕(`cfgUnknownKeys()` `LF:11628`)。鍵表在 `LF:11491-11575`。

| 群組 | 可設定的鍵 | 只回報(不可設) |
|---|---|---|
| `plate` | `freq`(夾在 0–60000)、`accel`(≤0 → 2000,上限 1e5)、`pulses_per_rev`(70400)、`diameter_mm`(240)、`stepper_en_active`、`stepper_dir`;`speed_band_pct` 接受但不回報(已刪) | |
| `gate` | `min_detect_sep_us`、`pulse_min_width`、`pulse_max_width`、`debounce_rise`、`debounce_fall`、`min_detect_dist_um`、`gate_ref`(trailing/center)、`proc_mode`(auto/manual/off)、`proc_rate_hz`、`proc_sep_us`、`proc_iir_shift`、`proc_auto`、`proc_auto_max_us`、`proc_auto_rho_pct`、`proc_probe`、`proc_capacity_pct`、`cam_mode`、`cam_margin_pct`、`cam_stale_ms` | |
| `cam` | `match_window_us`、`match_tolerance_mm`、`recal_idle_ms`、`cal_pulse_us`、`drift_comp`;`report_match_ts` 只能 true、`report_match_pcnt` 只能 false | `match_tolerance_mm_eff` |
| `skip_policy` | `mode`、`stop_after`、`nomatch_stop_after` | `unsafe` |
| `stage_pulse_offset` | 15 個 `*_on/_off` + `SWITCH` | |
| `stage_pulse_width_us` / `stage_pulse_center` | L1A、CAM1、L2A、CAM2、SEL1–3 | |
| `io_on_level` | 8 個輸出名稱 → 0/1(以 `IO_POL_TAB` 檢查,不在 K_ 表) | |
| 頂層 | `host_timeout_ms`、`CAM1_ID`、`CAM2_ID`、`CAM1_Tags`、`CAM2_Tags` | `machine_id`(由 eFuse MAC 推得 `uI-XXXXXXXXXXXX`,接受但忽略)、`io_armed`、`io_safe_why`、`io_map`、`cfg_crc`、`cfg_from_nvs`、`cfg_nvs_state`、`cfg_nvs_why`、`cfg_legacy_blob` |

型別不符的鍵不會套用,列在回覆的 `unapplied[]`(`JSON_SETIF_ABLE` `LF:11456`)。

**持久化(NVS)**(`MC`):
- Namespace `uinsp`。設定存成 **wire JSON**,鍵 `cfg_json`,內容 = `genMachineSetup()` 去掉易變鍵(`MC:13-38`, `MC:146-158`, `MC:467-484`)。舊版 packed struct(鍵 `cfg`,magic `'uINS'`)只為遷移保留,`save()` 成功後刪除(`cfg_legacy_blob` 表示尚未遷移)。
- 計數器另存 `cnt_json`。
- 寫入路徑:`set_setup{persist:true}`、`save_setup`(都要靜止閘);`clear_saved_setup` 清除。
- **`plate.freq` 存進去一定是 0**:靜止閘要求 `PLATE_FREQ_SETPOINT==0` 才准存(`LF:6315`),所以開機後 `plate.freq=0`,主機要先推轉速才能 `enter_insp_mode`。
- 開機 `MachineConfig::begin()`(`MC:257-421`):讀 `cfg_json` → 解析失敗 → `cfg_nvs_state:"unreadable"` + `cfg_nvs_why`,**全部用編譯預設**;成功 → `setMachineSetup(apply_hw=false)`,`cfg_nvs_state:"json"`;缺的鍵保持編譯預設並列在 `get_schema.defaulted`;未知鍵列為 `cfg_stale_*`。
- 不持久的東西:`comm_lost_backup`、`DRY_RUN`、`GATE_DISABLED`、`SEL1_ACT_COUNTDOWN`、`TRIG_REPORT_ON`、fault 注入、`SEL_TEST`。

**斷電後**:IDLE,盤面不轉(freq 0),IO 依 NVS 是否有完整 `io_on_level` 決定武裝或高阻,計數器還原,時鐘無效(下次 `enter_insp_mode` 會 CAL)。

### 2.12 版本識別

| 問法 | 回答 | 來源 |
|---|---|---|
| `get_fw_version` | `git`(repo HEAD 短 hash,12 碼,可能 `-dirty`)、`build`(編譯時間) | `LF:6847-6853` |
| `get_version` / 握手 | `version:"0.0.1"`(**協定版本**,手動維護,不代表 build)+ `git` + `build` | `DLP:183-198` |
| `get_setup.ver` | `"0.0.0 Alpha"`,**常數,無意義** | `LF:6977` |

`tools/fw_version.py`(PlatformIO pre-script)產生 `src/fw_version_gen.c`(gitignored)。與 SLID 版的差異:**uInsp 的 `-dirty` 判斷是整個 repo**(`git status --porcelain` 無 pathspec,`Peripheral/uInspESP32/tools/fw_version.py:49`),而且**沒有 `FW_VERSION`(build number)**。

---

## 3. slideInsp_ESP32(SLID,滑軌機)

### 3.1 在機台上做什麼

雷射閘門偵測到料件通過 → 依延遲觸發背光閃光與相機。判定在主機/WebUI;**板子不分選、不配對**。WebUI 依規則(連續 NG 等)決定送 `EM_STOP` 讓機台停(`UI/WebUI/src/component/rdxComponent.jsx:1355-1650` 的 `SLID_UI`,介面層;規則邏輯未在本文驗證)。

### 3.2 硬體:腳位與線路圖

韌體變數(`SI:22-29`, `SI:61-64`):

| 信號 | GPIO | 方向 | 極性預設 | 程式變數 | 可改腳? | 線路圖(`PCB/SLID/untitled.sch`) |
|---|---|---|---|---|---|---|
| 相機觸發 | 33 | out | `O_CameraPin_ON=true`(HIGH=觸發) | `O_CameraPin` | `O_CameraPin_PIN` | IO33 → 隔離器 `U$4.X2` → `Y2` → 端子 `CAM_TRIG` |
| 背光 | 32 | out | `O_BackLight_ON=true` | `O_BackLight` | `O_BackLight_PIN` | IO32 → `U$4.X1` → `Y1` → `BACKLIGHT` |
| 急停 | 25 | out | `O_EM_STOP_ON=true` | `O_EM_STOP` | `O_EM_STOP_PIN` | IO25 → `U$4.X3` → `Y3` → `OPTOUT1` |
| 備用輸出 | 26 | out | 開機驅動 LOW(視為 active-high 的 off);**沒有自己的極性鍵** | `O_BK_PIN` | (目標腳) | IO26 → `U$4.X4` → `Y4` → `OPTOUT2` |
| 閘門 | 17 | in | `I_gate1Pin_ON=true`(HIGH=有料);開機 `INPUT_PULLUP` | `I_gate1Pin` | `I_gate1Pin_PIN`(**有 bug,見下**) | `LASER_GATE` → 隔離器 `U$1.X1` → `Y1` → 可切斷跳線 `JP2` → IO17 |
| (未使用) | 18 / 19 / 23 | in | — | — | — | `OPTIN1/2/3` → `U$1.X2..X4` → `JP3/JP4/JP5` → IO18/19/23。韌體沒讀 |

線路圖其他事實(以 Eagle XML 的 net 解析):
- `U$1`、`U$4` 都是 `TIKN_IO_ISOLATOR2`。輸入隔離器 COM 由 `IN_REF` 跳線選,輸出隔離器 COM 由 `OUT_REF` 選。
- ESP32 DevKit(`U$3`)的 IO32/33/25/26 也引到排針 `JP1` 第 10/9/8/7 腳;`JP6` 帶出 IO15/2/4/16/17/5/18/19/21/3/1/22/23。
- 電源:`U$2` AM22-24W1205V AC→DC(AC_IN/AC_OUT 端子)。
- 零件表有兩顆 `BUCC-817`(`U$5`、`U$6`)但**沒有接到任何 net**。
- 韌體註解說「GPIO 33/32/25/26 = U$4.X1..X4」(`SI:526`),實際是 32=X1、33=X2、25=X3、26=X4(順序小差異,不影響功能)。

### 3.3 韌體結構與時序

- `setup()`(`SI:521-587`):**先**把四個隔離輸出驅動到 inactive(`driveInactive()` `SI:55-59`,依各自極性旗標;備用腳以 active-high 處理)→ 閘門 `INPUT_PULLUP` → RX/TX 緩衝 2048 → `Serial.begin(230400)` → 硬體 timer。開機**不再**亮燈三秒(`SI:574-586`)。
- `loop()`(`SI:981-1003`):把 RX 全部讀完餵給 `djrl.recv_data()`。沒有 WDT、沒有其他工作。
- Timer:`timerBegin(0, 80)` → 1 MHz,alarm 100 → **ISR 每 100 µs**(`SI:569-572`)。`_timerCount` 每次 +1;**每 4 次(400 µs)取樣一次閘門**(`SI:374-381`);每次 ISR 檢查動作佇列。
- 閘門(`task_gateSensing()` `SI:419-506`):計數去彈跳 `pulse_debounce_high`(1)/`pulse_debounce_low`(5),單位是**取樣次數(400 µs)**;寬度 `diff = end-start` 單位是 **100 µs tick**,要 `pulse_width_min < diff < pulse_width_max`(0 / 800),否則 `widthNgPulseCount++`。參考點 = 後緣(`mid_pulse = end_pulse`,`SI:482`)。INIT 狀態要先看到一次「非觸發」電位才開始。
- 接受(`timerGateSensingRun()` `SI:323-371`):距上一個接受的參考點 > `pulse_sep_min`(100 tick = 10 ms)才接受,否則 `skipPulseCount++`。接受後以 **tick(時間)** 排程:

| 動作 | 時間(相對後緣) | 預設 |
|---|---|---|
| 背光 ON | `flash_trig_delay + 1` | 81 tick = 8.1 ms |
| 背光 OFF | `flash_trig_delay + flash_time + 1` | 181 tick |
| 相機 ON | `cam_trig_delay + 1` | 86 tick = 8.6 ms |
| 相機 OFF | `cam_trig_delay + 100 + 1` | 相機脈寬**固定 10 ms**(`_cam_trig_keep=100`,不可設) |

  佇列容量:背光各 10、相機 20(`SI:213`, `SI:277-285`);滿了 `ACT_PUSH_TASK` 靜默丟棄(可能留下沒有 OFF 的 ON)。

### 3.4 序列協定

SLID 用**舊版** `Data_JsonRaw_Layer`(`SDLP`),與 uInsp 的差異:

| | SLID | uInsp |
|---|---|---|
| 組幀緩衝 | 500 B(`Peripheral/slideInsp_ESP32/Data_Layer/Data_Layer_Protocol.hpp:11`) | 2048 B |
| 出站 trailer | **無**(純 JSON,無換行) | `*HHHH\n` |
| 入站 trailer | **不懂**:`*` → `INIT_CHAR_ERROR` | 可選,錯誤只丟幀 |
| INIT 遇空白/換行 | **錯誤**(那段被註解掉,`SDLP:191-194`) | 略過 |
| 錯誤後恢復 | 只認逐位元組精確的 `{"type":"RESET"}`(`SDLP:230-314`);`recv_RESET()` 回 0,**不回 RESET_OK** | 允許空白,`RESET` 或 `clear_error` |
| JSON 格式錯誤 | 進 ERROR,同上 | 同上(另有應用層 latch) |
| 應用層 latch | 無;`recv_ERROR()` 什麼都不做(`SI:609-612`) | `commsErrorLatched` + 狀態 ERROR |

解析後:非合法 JSON 或沒有 `type` → 靜默丟棄(`SI:628-637`)。**未知 type 不回覆**(沒有 `else` 分支)。回覆 = `retdoc` + `id`(照抄)+ `ack`,序列化到 700 B,用 `send_json_string()` 直送(`SI:881-889`)。

主機端:SLID 不設 `machine_type`,核心走 uInspMEGA 路徑、`tx_trailer` 關。核心在 MEGA 路徑送的判定是 `inspRep{status,idx,count,time_100us}`(`WP:10158-10172`),**SLID 韌體沒有 `inspRep` 處理器**,會落入「未知 type、不回覆」(核心是否真的對 SLID 送 `inspRep` 未驗證,見 §8)。

### 3.5 指令表(SLID)

全部在 `MData_uInsp::recv_jsonRaw_data()`(`SI:614-896`)。

| type | 參數 | 回覆 | 副作用 / 備註 |
|---|---|---|---|
| `RESET` | — | `{"type":"RESET_OK","data":""}`(無 id) | 無其他動作(`SI:638-641`) |
| `ask_JsonRaw_version` | `version` | `{"type":"rsp_JsonRaw_version","id":100446,"version":"0.0.1","git":...,"build":...}` | **`strcpy(peerVERSION, doc["version"])`:缺 `version` → NULL 解參考;過長 → 溢位**(`SI:642-648`) |
| `rsp_JsonRaw_version` | `version` | 無 | 同上的 `strcpy` 風險(`SI:649-654`) |
| `PING` | — | `{"type":"PONG"}`(**大寫**;uInsp 是 `pong`) | |
| `get_fw_version` | — | `{"type":"fw_version","rev":"r27","git":...,"build":...}` | 2026-12-08 新增(`SI:673-682`) |
| `get_running_stat` | — | `running_stat`:`up_ms`、`gate{accept,width_ng,skip,state,last_pulse}`、`di{gate1,gate1_active}`、`do{cam,backlight,em_stop}` | 唯讀,`di/do` 讀實體腳(`SI:699-725`)。**`di.gate1` 讀 `I_gate1Pin`,但感測讀的是 `g1.pin`**(見下) |
| `get_setup` | — | `type:get_setup`、`ver:"0.0.1"` + 全部設定 + 腳位(`SI:726-736`) | |
| `set_setup` | 設定鍵 | `type:set_setup`(只有 ack,不回報套用結果) | 見 §3.6 |
| `PIN_CONF` | `pin` + `mode`(0 輸入/1 輸出/2 上拉/3 下拉)或 `output`(0/1 寫、-1 數位讀、-2 類比讀) | 只有讀取會回 `{"type":"PIN_INFO","value":...}`;**設定模式與寫入不回覆** | 任何腳都可寫,無防護(`SI:745-808`) |
| `BL_ON` / `BL_OFF` | — | ack | 背光依極性開/關 |
| `EM_STOP` | `keep_ms`(預設 10) | ack | 拉 `keep_ms` 後放開;**`delay(keep_ms)` 阻塞 loop,無上限**(`SI:821-834`) |
| `EM_STOP_ON` / `EM_STOP_OFF` | — | ack | 持續開/關 |
| `Cam_Trigger` | — | ack | 手動觸發:OFF 10 ms → ON 100 ms → OFF,阻塞 ~110 ms。2026-12-08 修好(以前寫到 GPIO 1 = U0TXD)(`SI:847-873`) |
| `BYE` | — | ack | |

### 3.6 設定與持久化

`genMachineSetup()` / `setMachineSetup()`(`SI:78-201`),平鋪鍵,無群組:

| 鍵 | 預設 | 單位 | 可設 | 可讀 |
|---|---|---|---|---|
| `cam_trig_delay` | 85 | 100 µs tick | ✓ | ✓ |
| `flash_trig_delay` | 80 | tick | ✓ | ✓ |
| `flash_time` | 100 | tick | ✓ | ✓ |
| `pulse_sep_min` | 100 | tick | ✓ | ✓ |
| `pulse_width_min` / `pulse_width_max` | 0 / 800 | tick | ✓ | ✓ |
| `pulse_debounce_high` / `pulse_debounce_low` | 1 / 5 | 取樣(400 µs) | ✓ | ✓ |
| `O_CameraPin_ON` / `O_BackLight_ON` / `O_EM_STOP_ON` / `I_gate1Pin_ON` | true | bool | ✓ | ✓ |
| `O_CameraPin_PIN` / `O_BackLight_PIN` / `O_EM_STOP_PIN` | 33 / 32 / 25 | GPIO | ✓ | ✓(2026-12-08 起) |
| `I_gate1Pin_PIN` | 17 | GPIO | ✓(**不生效**) | ✓ |
| `I_gate1Pin_MODE` | `INPUT_PULLUP`(5) | Arduino pinMode 值 | ✓(對 `I_gate1Pin` 呼叫 `pinMode`) | ✓(2026-12-08 起) |

- 輸出極性或腳位**有變化時**才重驅動:極性翻轉 → 該腳重設 inactive;腳位移動 → 舊腳 inactive、新腳 `pinMode(OUTPUT)` + inactive(`SI:151-172`)。沒變化不動,所以每次連線推 `set_setup` 不會把 `BL_ON` 打開的背光關掉。
- **`I_gate1Pin_PIN` 不會移動閘門**:感測讀的是建構時抄下的 `g1.pin`(`SI:293`, `SI:422`),之後沒有任何地方更新它;新腳也沒有 `pinMode`。`get_setup` 會回報新腳號,`get_running_stat.di.gate1` 會讀新腳,**實際感測仍在 GPIO 17**。
- 型別不符的值靜默忽略(`JSON_SETIF_ABLE` 無回報)。
- **完全沒有持久化**:整個目錄沒有 Preferences/EEPROM/NVS(已 grep 確認)。每次上電回編譯預設,靠主機連線時推 `set_setup`。燒錄對設定 = 一次斷電。
- **上電到主機推設定之前,極性是編譯預設 `true`**:`driveInactive()` 把四個輸出拉 LOW。在 active-low 的機台上 LOW = **ON**,一直到主機推 `O_*_ON:false` 為止(那時 `SI:164-166` 才重設)。所以 `SI:46-52` 描述的「active-low 機台開機輸出通電」在 r27 **仍然成立**,只是不再額外亮三秒。

### 3.7 版本識別

| 問法 | 回答 |
|---|---|
| `get_fw_version` | `rev`(`r<N>`,N = `git rev-list --count HEAD -- Peripheral/slideInsp_ESP32`)、`git`(repo HEAD 12 碼,目錄內有未提交改動時 `-dirty`)、`build` |
| `ask_JsonRaw_version` | `version:"0.0.1"`(協定版本,2021 起沒動)+ `git` + `build` |
| `get_setup.ver` | `"0.0.1"`(同協定版本) |

`tools/fw_version.py` 產生**專案根目錄**的 `fw_version_gen.c`(src_dir 是 `./`),dirty 檢查限定在本目錄(`Peripheral/slideInsp_ESP32/tools/fw_version.py:56`, `:76`)。目前樹中產生檔為 `r27` / `bc6cc4882076`(`Peripheral/slideInsp_ESP32/fw_version_gen.c`),與 `git rev-list --count` = 27 一致。

**2026-12-08 以前的 SLID 韌體不會回 `get_fw_version`**(沒有回覆 = 舊韌體或沒燒成功);另一個獨立判別:舊韌體的 `get_setup` 不帶 `*_PIN` 鍵。

---

## 4. 燒錄:fw_bundle、DIO/QIO、怎麼驗

### 4.1 產生 bundle

`./dev.sh fw_bundle [uinsp|slid|all]`(`dev.sh:440-625`,本文未執行):
1. `pio run` 建置韌體。
2. 從 `platformio.ini` 讀 `flash_mode`(缺 → dio)和 `f_flash`(缺 → 40 MHz),挑 Arduino 框架內的 `bootloader_<mode>_<MHz>m.bin`。uInsp → `bootloader_qio_80m.bin`;SLID → `bootloader_dio_40m.bin`。
3. `esptool merge_bin -o merged_flash.bin --flash_mode dio --flash_freq <MHz>m --flash_size 4MB`,offset:`0x1000` bootloader、`0x8000` partitions、`0xe000` boot_app0、`0x10000` firmware。
4. 附 `esptool.exe` v4.8.1 + `LICENSE`、`flash.bat`、`tool.json`、由 `tools/FLASH.md.in` 代入 `@SHA@`/`@BUILT@` 的 `FLASH.md`。
5. 打包到 `InspectionCore/Core0_1/data/sync/DEV/X2Updates/INSP/fw_<uInspESP32|SLID>_<sha>[-dirty].zip`。

| 檔案 | 內容 |
|---|---|
| `merged_flash.bin` | 唯一要燒的檔,寫到 `0x0` |
| `flash.bat [COMx]` | 自動找唯一序列埠;多個就拒絕要你指定;`esptool --baud 921600 write_flash 0x0 merged_flash.bin` |
| `tool.json` | 給啟動器:`exec:"esptool.exe"`、`args`(`${PORT}`)、`needs_core_stopped:true`(核心佔著埠)、`port_from`(`uInspESP32_peripheral_conn_info.uart_name` 或 `SLID_peripheral_conn_info.uart_name`) |
| `FLASH.md` | 帶 git/建置時間的燒錄說明 |
| `bootloader.bin` / `partitions.bin` / `boot_app0.bin` / `firmware.bin` | 參考用,沒有東西會單獨燒它們 |

`./dev.sh dist` 只複製 merged image 標頭是 DIO 的 bundle,並從實際複製的檔案重建 `tools.json`(`dev.sh:1040-1097`)。

### 4.2 DIO vs QIO 標頭

ESP32 ROM **一律以 DIO 讀 bootloader**,bootloader 再把 flash 切到 QIO。所以 merged image 在 `0x1000` 的 image header 必須寫 DIO,**即使 bootloader 檔名是 `_qio_`**——這和 `pio run -t upload` 的作法相同(`dev.sh:521-538`)。標頭寫 QIO 的 image 寫入驗證通過、內容正確,但**開不了機**;2026-10-06 因此磚過板子,`8c3a06a3` 的兩個 bundle 都是 QIO,已刪(`InspectionCore/docs/HANDOVER_2026-12-08.md` §1.5)。

bundle 內單獨的 `bootloader.bin` 標頭讀起來是 QIO——**這是正常的**,`merge_bin` 只改 merged image 裡的副本。

### 4.3 驗證 bundle 的 flash mode

`merged_flash.bin` 偏移 `0x1000`:byte0 必須是 `0xE9`(image magic),byte2 是模式 `0=QIO 1=QOUT 2=DIO 3=DOUT`,byte3 高 4 位是大小(2=4MB)、低 4 位是頻率(0=40 MHz,F=80 MHz)。

```sh
python -I - fw_SLID_xxxx.zip <<'PY'
import sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
n = [x for x in z.namelist() if x.endswith('/merged_flash.bin')][0]
h = z.read(n)[0x1000:0x1004]
print(hex(h[0]), {0:'QIO',1:'QOUT',2:'DIO',3:'DOUT'}.get(h[2]), hex(h[3]))
PY
```

2026-12-08 實測(唯讀)`X2Updates/INSP/` 內容:

| bundle | magic | mode | byte3 | `FLASH.md` 標示 |
|---|---|---|---|---|
| `fw_SLID_bc6cc4882076.zip`(`tools.json` 指向) | 0xE9 | DIO | 0x20(4MB/40MHz) | git bc6cc4882076,built 2026-12-08 13:01:00 |
| `fw_SLID_b625181d5693.zip`、`fw_SLID_f242c20b9bdc.zip` | 0xE9 | DIO | 0x20 | (舊版,仍在資料夾) |
| `fw_uInspESP32_7520d147b694.zip`(`tools.json` 指向) | 0xE9 | DIO | 0x2F(4MB/80MHz) | git 7520d147b694,built 2026-10-06 15:43:26 |

### 4.4 燒錄後確認

1. 燒前**關掉 app**(核心收到 DISCONNECT 也不放埠)。啟動器的工具功能會先停核心(`needs_core_stopped`)。
2. 燒完可能 latch:拔插電或送 `{"type":"RESET"}`。
3. 版本:uInsp `get_fw_version`/`get_version` 的 `git` 要等於 `FLASH.md` 第一行;SLID `get_fw_version`(舊 SLID 韌體不會回)。
4. uInsp:看 `cfg_nvs_state`(`json`=讀到 NVS;`none`=沒有;`unreadable`=讀不懂,考慮 `erase_flash` 後重燒並重推設定)與 `io_armed`。`merged_flash.bin` 不覆蓋 NVS 分區。
5. uInsp:確認 conn_info 的 `cat_ok`/`cat_ng`(否則一律 NA、不噴、不報錯)。
6. SLID:`get_setup` 帶腳位 33/32/25/17 即新韌體。

---

## 5. 非生產韌體:uInspMEGA、uInspESP32_v2

| 目錄 | 是什麼 | 狀態 |
|---|---|---|
| `Peripheral/uInspMEGA/` | Arduino Mega2560 + W5500 乙太網(`src/MEGA_W5500_FullInsp.cpp`)。**舊方言**:主機送 `inspRep{status,time_100us}`,韌體用 `PulseTimeSyncInfo` 學主機 µs ↔ 步進計數的線性映射,再模糊比對最近物件(`MEGA_W5500_FullInsp.cpp:1016`)。失配 = 靜默分錯槽 | 最後 commit 2024-05-14。核心仍保留此方言為預設(`machine_type` 缺省) |
| `Peripheral/uInspESP32_v2/` | 模組化/HAL 化重寫的另一代(含 STM32 移植草稿、mock 測試) | 最後 commit 2025-09-12(純文件)。`INTEGRATION_MAP.md` §3 紀錄 build 失敗、HAL 沒接上;**不要用它當生產基礎**(本文未重新建置驗證) |

uInspESP32 裡的 `PulseTimeSyncInfo`(`FT:16-26`, `FT:104-113`)是從 MEGA 帶過來的殘骸,只在 `sysinfo` 初始化出現。

---

## 6. 陷阱 / 不要被誤導

**uInsp**

1. **`exit_insp_mode` 不停盤,IDLE 會轉。** IDLE 迴圈把目標轉速設成 `plate.freq`(`LF:3192`)。要停盤:`set_setup{"plate":{"freq":0}}`。
2. **清計數 = 丟時鐘 = 下一顆料停機。** 見 §2.8。只要診斷高水位就用 `{"hwm":true}`。
3. **`clear_error` 救不了應用層 latch。** 若錯誤發生在 `deserializeJson()`(json_seg_parser 認為括號平衡、ArduinoJson 卻解析失敗),`finishJsonFrame()` 交付後把 parser 設回 INIT(`DLP:338`),此時只剩 `commsErrorLatched`;之後的 `clear_error` 會走正常分派,在 `LF:6370` 被回 `serial_error_locked`,而 latch 信標卻提示 `send=clear_error`(`LF:10694`)。**這種情況只有 `RESET` 有效。**(由程式碼推得,未在實機重現)
4. **json_seg_parser 路徑的 JSON 格式錯誤不經 `enterProtocolError()`**(`DLP:413-418` 直接設 ERROR 並呼叫 `recv_ERROR`),所以 `rx_latch_n` 不增加、`protocolErrorActive` 為 false;信標會顯示 `comms_error_latched` 而非 `serial_protocol_error`。
5. **錯誤在沒有對應轉移的狀態下被吞掉。** IDLE/TEST 中的 `INSPECTION_ERROR` 不改狀態也不進 `error_hist`;`HOST_LINK_TIMEOUT` 在 TEST 中每圈都呼叫一次但無效果(`LF:10560-10572` + `FT:84-86`)。但 `commsErrorLatched` 仍會設,所有指令被拒。
6. **`UNANSWERED_POLICY` 的變數註解是錯的。** `LF:1195-1199` 說「0 = legacy:任何未回覆都停線」,實際程式(`LF:3963`, `LF:3992`)policy 0 **永不停機**。以 SWITCH 分支為準。
7. **`plate.freq` 存不進非零值**(靜止閘),開機後一定要主機推轉速。
8. **每個物件送兩則 `cam_trig`(cam 1 與 2)**,即使只接一台相機;核心用 conn_info `cam_idx`(預設 1)過濾(`WP:8911-8932`, `WP:2030-2032`)。
9. **`get_setup` 的 `ver:"0.0.0 Alpha"` 與握手的 `"0.0.1"` 都不是 build 版本。** 用 `get_fw_version`。
10. **uInsp 的 `-dirty` 是整個 repo 的 dirty**,而 bundle 檔名/`FLASH.md` 的 dirty 只看韌體目錄(`git diff --quiet -- $fwDir`,`dev.sh:576`)——兩者可能不一致(例如有人在改 WebUI 時建置)。
11. **`trig_cam_pulse`、`pin_read`、`fault`、`trig_phantom_*` 沒有靜止閘**,運轉中也會執行;`pin_on/pin_off` 繞過極性。
12. **`RESET` 會立即關掉 SEL**(`ALL_OUTPUTS_SAFE()` `LF:10028`),與 IDLE/ERROR 路徑「讓已開始的噴氣跑完」的設計不同;核心每次連線送兩次 RESET。
13. **ERROR 進入時的計數器存檔不等盤面停下**:只等 `SEL_SAFE_AT_MS`(`LF:2923-2930`),所以會在減速斜坡中寫 flash——與「一般停止不在減速中寫 flash」的原則(`LF:10586-10591`)不同,是刻意取捨(錯誤時要保住計數)。flash 寫入期間步進 ISR 的行為未驗證(§8)。
14. **`HardwareConfig.hpp` 的 `kPerRevPulseCount` 等常數不是實際值**;實際用 `pulses_per_rev`(70400)。
15. **`get_running_stat` 已頂到主機 4096 B 行長上限**;新欄位請加到 `get_motion_diag`/`get_backup_stat` 這類分拆指令。

**SLID**

16. **`I_gate1Pin_PIN` 改了等於沒改**(§3.6)。`get_setup` 和 `get_running_stat.di` 會顯示新腳號/新腳電位,造成「設定生效」的錯覺。
17. **active-low 機台開機到主機推設定之前輸出是通電的**(§3.6)。r27 的「開機驅動 inactive」只對 active-high 成立。
18. **`ask_JsonRaw_version` / `rsp_JsonRaw_version` 缺 `version` 會當機**(`strcpy` NULL),過長會溢位 `peerVERSION[20]`。uInsp 已改 `snprintf`(`LF:6389-6401`),SLID 沒有。
19. **SLID 對未知指令、`PIN_CONF` 寫入、`rsp_JsonRaw_version` 都不回覆**;等 ack 的主機會逾時。
20. **`EM_STOP` 的 `keep_ms` 無上限且阻塞 loop**;阻塞期間 ISR 仍在觸發相機,但序列不被讀取。
21. **單位混用**:去彈跳以 400 µs 取樣計,但 `end_pulse = cur_tick - g_pulse_debounce_low`(`SI:446`, `SI:463`)把取樣數當 100 µs tick 扣,修正量只有實際延遲的 1/4。影響後緣時間點(進而影響觸發時間)約 `3×debounce_low×100 µs`(預設 1.5 ms)。是否影響現場調機值未驗證。
22. **`plInfo.pulse_width = start - end`** 方向相反(`SI:335`),但沒人用它。
23. **相機觸發脈寬固定 10 ms**(`_cam_trig_keep=100`),不可設。
24. `platformio.ini` 的 WiFi/AsyncTCP/ESPAsyncWebServer 依賴與 `resource/webapp/index.html` 嵌入**沒有被使用**(只有 `include/main.hpp` include)。
25. **SLID 用 `PONG`(大寫),uInsp 用 `pong`。**

**兩者**

26. **`RESET_OK` 沒有 `id`**;`rsp_JsonRaw_version` 的 id 固定 100446。
27. **板子在 latch 時不會回心跳**,`PING` train 救不了;用 `RESET`(uInsp 也可 `clear_error`,見陷阱 3)。

---

## 7. 過時聲明(文件被程式碼推翻)

| 文件:位置 | 聲明 | 程式碼現況 |
|---|---|---|
| `Peripheral/uInspESP32/README.md:31`、`docs/INTEGRATION_MAP.md:108` | 序列 115200 | 230400(`LF:10245`) |
| `Peripheral/uInspESP32/README.md:62`、`COMM.md:36` | 觸發訊息叫 `bT` | `cam_trig`(`LF:10756`) |
| `docs/INTEGRATION_MAP.md:147-151`, `:160-163`, `:262-268`(§5.4) | SEL3 半成品、`cat=3` 不觸發氣閥 | SEL3 有自己的佇列並會噴(`LF:3923-3942`, `LF:4095`) |
| `docs/INTEGRATION_MAP.md:253-260`(§5.3) | 實際跑的閘門偵測沒有去彈跳 | `GateSensing()` 有計數去彈跳(`LF:4486-4525`) |
| `docs/INTEGRATION_MAP.md:232-251`(§5.2) | 參考點固定後緣 | 可設 `gate.gate_ref`(`LF:4555-4558`, `LF:11990-11994`) |
| `docs/INTEGRATION_MAP.md:286-300`(§5.6) | 核心送 `inspRep`,uInspESP32 聽不懂,自動分選跑不起來 | ESP32 方言下核心送 `report`,板子以時間戳配對(`WP:10174-`, `LF:8129`) |
| `docs/INTEGRATION_MAP.md:206-219` | uInsp 以 `report{tid,cat}` 精確比對 tid | tid 配對 2026-08-18 已移除,`tid` 不再讀取;唯一機制是 `cam_ts`(`LF:8283-8301`) |
| `docs/INTEGRATION_MAP.md:117` | `set_sel1_cd` 歸零則進錯誤態 | 只在 READY 中用完才拋 255;缺 `count` 回錯(`LF:9370-9395`, `LF:11175`) |
| `docs/FIRMWARE_CONTRACT.md:458-471`(T-5) | 清時鐘後「時間戳配對就永久退回 tid」 | 已無 tid 退路;改為 `clock-invalid` 立即停機(`LF:8547`) |
| `docs/FIRMWARE_CONTRACT.md:473-484`(T-6) | `set_setup` 不管認不認得都 ack:true | 未知鍵整份拒絕(`LF:7008-7016`) |
| `docs/FIRMWARE_CONTRACT.md:486-497`(T-7) | 主迴圈與 ISR 都呼叫 `newPulseEvent` | 注入改由 ISR 執行(`LF:4795` 註解、`phantomServiceISR`) |
| `docs/FIRMWARE_CONTRACT.md:534-542`(T-11) | `clear_saved_setup` 沒有靜止閘 | 有(`LF:7216-7228`) |
| `docs/FIRMWARE_CONTRACT.md:544-554`(T-12) | `plate.freq`/`accel` 無夾制、`sel_act delay` 無上界、`set_sel1_cd` 缺 count 設 0、`reboot_bootloader` 不需確認 | 全部已修(`LF:11743-11746`, `LF:9832`, `LF:9370-9395`, `LF:8969`) |
| `docs/FIRMWARE_CONTRACT.md:556-559`(T-13) | RESET 逃生門逐位元組比對 | 允許冒號兩側空白,並接受 `clear_error`(`DLP:72-84`) |
| `docs/FIRMWARE_CONTRACT.md:561-570`(T-14) | 零速 `enter_insp_mode` 會進 READY 開送料 | 回 `plate_freq_is_zero` 拒絕(`LF:8889`) |
| `docs/UINSP_CAVEATS.md:972-974` | `reset_running_stat` 後「判定退回 tid 路徑」 | 同 T-5,現在是停機 |
| `tools/FLASH.md.in:34-36`(uInsp,坑 3) | 「韌體的設定結構版本變動時會退回預設」 | 設定已存成 JSON(`MC:13-30`),版本只影響舊 blob 遷移;缺鍵保留編譯預設並列在 `get_schema.defaulted`。坑的實質(某些值可能是編譯預設)仍在,原因描述過時 |
| `tools/FLASH.md.in:10-11`(uInsp) | `-dirty` 代表 `Peripheral/uInspESP32/` 有未提交改動 | 韌體內的 `-dirty` 看整個 repo(`tools/fw_version.py:49`);只有 bundle 檔名的 dirty 限定目錄 |
| `InspectionCore/docs/HANDOVER_2026-12-08.md` §1.1 | 「`slideInsp.ino:438` 自己說了:主機送 `inspRep`,**板子**做模糊時間比對」 | SLID 韌體**沒有** `inspRep` 處理器(現在與 `ff68f1f3^` 都沒有);`inspRep` 只出現在 RX 緩衝的註解(`SI:543-545`)。`SI:438` 現在是去彈跳程式 |
| `InspectionCore/docs/HANDOVER_2026-12-08.md` §1.3 | SLID 沒有 `get_fw_version`;指令只有 RESET/ask-rsp/PING/get_setup/set_setup/PIN_CONF | 同日稍後已加 `get_fw_version`、`get_running_stat`(`SI:673`, `SI:699`);另有 `BL_ON/OFF`、`EM_STOP*`、`Cam_Trigger`、`BYE` |
| `InspectionCore/docs/HANDOVER_2026-12-08.md` §1.3 | `ask_JsonRaw_version` 回 `0.0.1` | 仍回 `0.0.1`,但現在附 `git`/`build`(`SDLP:52-59`) |
| `SI:46-52` 註解 + `SI:524-538` 註解 | 開機輸出驅動到 inactive,解決 active-low 機台開機通電 | 開機時極性是編譯預設 true → 驅動 LOW;active-low 機台在主機推設定前仍通電(§3.6) |
| `SI:667-668` 註解 | `get_fw_version`「與 uInspESP32 同名同形」 | 同名;SLID 多一個 `rev`,uInsp 沒有 |
| `LF:1195-1199` 註解 | `UNANSWERED_POLICY` 0 = 任何未回覆就停線 | policy 0 永不停線(`LF:3963`, `LF:3992`) |
| `WP:8940-8975` 一帶註解 | 「cat_ng MUST be the lower number … Refuse rather than warn」 | 同一段後面的程式碼說「Any order」,只拒絕相同或超出 1..3 的值(核心側,僅供參考) |
| `Peripheral/uInspESP32/COMM.md:40-44` | 「所有後續指令被拒直到 RESET」 | latch 在 parser 層時 `clear_error` 也能解(`DLP:85-175`) |

---

## 8. 未驗證清單

以下沒有在實機或建置中確認,只依程式碼或文件推論:

- **陷阱 3**(`deserializeJson` 失敗後 `clear_error` 被拒)——由控制流程推得,未重現;哪些輸入會讓 json_seg_parser 通過而 ArduinoJson 失敗(未加引號的字面值、巢狀超過 ArduinoJson 預設上限、記憶體不足)未測。
- **SLID 去彈跳單位混用(陷阱 21)對現場觸發時間的實際影響**。
- **SLID 線路圖隔離器 `TIKN_IO_ISOLATOR2` 是否反相**,因此各機台實際該設 `O_*_ON` 為何值。線路圖只能證明連線,不能證明極性。
- **SLID 全域建構子 `oneGateSense()` 在 Arduino `setup()` 之前呼叫 `pinMode()`** 是否可靠(之後 `setup()` 會再設一次,所以結果應為 `INPUT_PULLUP`)。
- **核心在 SLID 機台上是否真的送 `inspRep`**(SLID 不設 `machine_type` → MEGA 路徑;送不送取決於核心的分選設定,未追)。
- **WebUI 的 SLID EM_STOP 規則**(何時送 `EM_STOP`)——屬 WebUI,僅介面描述。
- **uInsp ERROR 進入時寫 NVS 期間步進 ISR 是否暫停/延遲**(陷阱 13)。
- **uInspESP32_v2 現在能否建置**——引用 `INTEGRATION_MAP.md` §3 的舊結論,未重跑。
- `CAM_PAIRING_DISAGREE`(16)確實無拋出點——依 grep,未逐一檢查巨集展開。
- `tools.json` 指向的 uInsp bundle(`7520d147`, 2026-10-06)與目前 `Peripheral/uInspESP32/src` 最新 commit(`15da7287`, 2026-10-05)的對應:依日期推論包含,未比對二進位。
