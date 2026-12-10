# visSele 參考文件(2026-12-08 依程式碼校準)

四份子系統參考文件,**全部對照 commit `4f263382`(rc24)的程式碼寫成**,具體敘述都附
`file:line`。每份文件的最後都有「過時聲明」一節,列出舊文件中與現況矛盾的地方,
以及「未驗證」清單。

| 文件 | 範圍 | 先讀哪節 |
|---|---|---|
| [`CORE0_1.md`](CORE0_1.md) | 檢測核心 `visSele.exe`:啟動參數、執行緒、網路埠、BPG 協定、檢測管線、周邊鏈路、log 與崩潰路徑、建置、約 80 個 `INSP_*` 環境變數 | §1 啟動、§3 網路、§7 崩潰 |
| [`WEBUI.md`](WEBUI.md) | React/Redux 前端:連線生命週期、狀態機、store、通訊層、周邊 API 類別階層、配方編輯、檢測畫面與周邊面板、建置 | §1、§5 周邊 API |
| [`LAUNCHER.md`](LAUNCHER.md) | Electron 啟動器 **與** 打包/更新/部署流程(`dev.sh` release / pack / dist / fw_bundle、加密符號、`install.ps1`) | §5 啟動、§13 發布管線 |
| [`PERIPHERALS.md`](PERIPHERALS.md) | uInspESP32 與 SLID 韌體:腳位表、指令表、序列協定、設定與持久化、燒錄、DIO/QIO | §1 總覽表、各板指令表 |

**程式碼才是真相。** 這四份文件也會過時。改了程式碼卻沒有更新文件時,以程式碼為準,
並在對應文件的「過時聲明」補一條。

---

## 1. 系統一張圖

```
 ┌────────────── Electron 啟動器 (Xception INSP.exe) ──────────────┐
 │  第一頁 shell(版本/更新/工具/崩潰橫幅)  ─────►  app 視窗(WebUI) │
 │        │ spawn + 監督                              │ ws://127.0.0.1:4090 (BPG)
 └────────┼───────────────────────────────────────────┼─────────────┘
          ▼                                           ▼
   visSele.exe ── 127.0.0.1:4098 控制通道(ping/stop,啟動器用)
     │  └─ inspd_log.exe(drainer 子行程)── 127.0.0.1:4091 log 串流
     │       寫 data/insp.log、data/crashlog/<日期>/crash_*.dump
     │
     ├─ 相機 SDK(HikRobot / MindVision …)── USB 或 GigE
     └─ USB 序列 230400,JSON + `*HHHH\n` CRC16 trailer
            ▼
      ESP32 板:uInspESP32(轉盤)或 slideInsp_ESP32(SLID)
        步進/閘門/相機觸發/背光/吹氣
```

四條 TCP 全部只綁 `127.0.0.1`(2026-12-08 起,`ws_server_util.cpp`;
`INSP_WS_BIND_ANY=1` 可恢復舊行為)。**這不等於安全**:握手沒有 Origin 檢查,
同機瀏覽器開的網頁仍能連 4090 —— 見 `CORE0_1.md` §3。

---

## 2. 三條跨子系統的端到端流程

### 2.1 一顆零件的旅程

| 步驟 | 發生在哪 | 文件 |
|---|---|---|
| 零件經過閘門,韌體記下脈衝位置 | 韌體 gate ISR | `PERIPHERALS.md` §2(uInsp)/§3(SLID) |
| 到達相機位置,韌體觸發相機與背光 | 韌體排程(脈衝數,不是時間) | 同上 |
| frame 進核心、檢測、判定 | `wiringPanel.cpp` CI 管線 | `CORE0_1.md` §5 |
| 判定經序列埠回板子 | 周邊鏈路,方言依 `machine_type` | `CORE0_1.md` §6、`PERIPHERALS.md` 序列協定 |
| 板子把判定配到零件、在吹氣位置動作 | 韌體;uInsp 有時鐘同步與 `UNANSWERED_POLICY` | `PERIPHERALS.md` §2 |
| 結果推給 WebUI 顯示、計數 | BPG 推送 → `WSDataDispatch` | `WEBUI.md` §4、§7 |

**兩種板子不一樣的地方最容易搞錯**:協定方言、`PONG`/`pong`、持久化(uInsp 有 NVS,
SLID 完全沒有)、版本回報方式。`PERIPHERALS.md` §1 有對照表。

### 2.2 一個更新包到達機台

```
開發機  ./dev.sh release <ver>     → export_v2/ 組裝、符號 gzip+AES 加密
        ./dev.sh pack --delta-from → full + delta zip
        手動:搬到 X2Updates/INSP/、寫 release.json         ← 不是自動的
          │ 同步資料夾
機台    啟動器開機掃 updateSource → 詢問 → 驗 sha256 → 解到 app/<ver>/
        → postinstall(啟動器 JS 隨包更新,下次啟動器重開才生效)→ 設為現行
```

詳見 `LAUNCHER.md` §6、§10、§13。Electron 本體**永遠不在更新包裡**。
全新機器用 `./dev.sh dist` + `install.ps1`,見 `LAUNCHER.md` §14。

### 2.3 一次崩潰被帶回來分析

```
核心崩潰 → SEH filter(log_crash_win.cpp)
   ├─ minidump  <workingDir>/data/crashlog/insp_crash_<buildhash>_<pid>_<本地時間>.dmp
   └─ ring 標記 → drainer 寫 data/crashlog/<UTC日期>/crash_<UTC>.dump(文字堆疊)
啟動器崩潰橫幅 →「收集崩潰資料(打包)」→ zip(run log + 最近 3 份 .dmp/.dump + info.json)
帶回公司 → 從**同一版**出貨包取 symbols/*.gz.enc → ./dev.sh symbols_decrypt
         → VA = 0x140000000 + (fault − module_base) → addr2line
```

2026-12-08 在 SLID007 的 rc24 上端到端驗證過:崩潰測試的 dump 解出
`trigger_test_crash  wiringPanel.cpp:15534`。**用錯版本的符號不會報錯,只會給出
看起來合理但錯誤的行號**,見 `InspectionCore/docs/REPORT_2026-12-08_camera_divide_by_zero.md`。

---

## 3. 撰寫這組文件時確認的問題(2026-12-08,都還沒修)

由四個 agent 從程式碼找出,**下表每一條都由主 session 重新讀程式碼確認過**。
其餘只出現在各子系統文件中、標為「疑似」的,沒有逐條確認。

| # | 問題 | 位置 | 後果 |
|---|---|---|---|
| 1 | **已修(2026-12-10)** `install.ps1` 用 `Set-Content -Encoding UTF8`,在 Windows PowerShell 5.1 寫出 BOM;`config.js` 直接 `JSON.parse` | `scripts/dist/install.ps1:125`、`UI/Launcher/src/config.js:169` | 新機器裝完,啟動器忽略整份設定,三個路徑回預設 |
| 2 | SLID 面板「套用」後只在 `refreshSetup` 存在時重讀,而它只在 `uInspESP32_API` | `rdxComponent.jsx:1811`、`PerifAPI.js:1095` | 畫面顯示輸入值,不是板子接受的值 |
| 3 | `launcher:updateCheck` 回傳沒有 `pending`,`UpdateNotice` 判定回覆無效後永久停用 | `UI/Launcher/main.js:741-755`、`UpdateNotice.jsx:31-34` | app 內「有新版本」提示自 2026-09-15 起不會出現 |
| 4 | **已修(2026-12-10)** 「設為現行」(`selectVersion`)和來源表「安裝」(`installFromSource`)不跑 postinstall | `main.js:663-672`、`:871` | 包裡的啟動器 JS 不更新,也不留紀錄 |
| 5 | SLID 改閘門腳位不生效:取樣讀建構時的 `g1.pin`,狀態卻讀新腳位 | `slideInsp.ino:293`、`:422`、`:714` | 看起來改成功,實際沒有 |
| 6 | SLID 極性預設全為 `true`,開機 `driveInactive` 拉 LOW | `slideInsp.ino:61-64`、`:55-59` | active-low 機台開機到主機推設定前,輸出是導通的。**r27 之前就是這樣**:舊韌體 `setup()` 對四支腳 `pinMode(OUTPUT)`(預設 LOW),亮燈三秒後也是全部寫 0(`e8161481^:slideInsp.ino:430-473`)。r27 只少了那三秒,穩態相同 |
| 7 | 每次讀板子設定都把讀到的值原樣 `set_setup` 寫回(uInspMEGA/SLID/CNC) | `PerifAPI.js:534` | 多一次寫入;早於 `e1b3d068` 就存在 |
| 8 | minidump `.dmp` 沒有清除機制,drainer 只修剪 `crash_*.dump` | `inspd_log_main.cpp:551` | 常崩潰的機台持續累積,一份約 30 MB |
| 9 | `.dmp` 檔名用本地時間,`.dump` 與日期資料夾用 UTC | `log_crash_win.cpp:60` | 台灣早上 8 點前的崩潰,兩個檔案日期差一天 |
| 10 | 崩潰處理器裝在 `if (daemon_on)` 內 | `InspectionCore/Core0_1/main.cpp:141-186` | `INSP_LOG_DAEMON=0` 時沒有任何 dump(現場不會設) |
| 11 | `CoreStatusPanel.jsx` 註解說 `window.prompt` 回 `null`,實測是拋例外 | `CoreStatusPanel.jsx:129` | 註解誤導 |
| 12 | 檢測畫面非量測 shape 的 `drawInspection` 沒有 per-shape try/catch | `renderUTIL.js:1036` | 一個 shape 出錯仍會中斷整個檢測畫面繪製 |
| 13 | SLID `strcpy(peerVERSION, version)`,version 缺漏或過長時當機/溢位 | `slideInsp.ino:646`、`:652` | 主機都會帶 version,實際不會觸發 |
