# 啟動器(Electron launcher)與打包/更新/部署管線 —— 參考文件

> 現況文件,寫於 2026-12-08,對照 commit `4f263382`(master)。
> **程式碼是唯一的真相**;本文每個具體宣稱都附 `檔案:行號`。行號會漂移,
> 漂了就以函式名去找。標「未驗證」的是我沒能在程式碼或實物上確認的。
> 範圍:`UI/Launcher/`、`dev.sh` 的打包/發布步驟、`scripts/boot.js`、`scripts/dist/`、
> `release_log.json`、`data_minimal.list`,以及機台與更新資料夾的磁碟配置。
> core 內部、WebUI、ESP32 韌體只寫到介面為止。

---

## 目錄

1. 啟動器負責什麼、刻意不做什麼
2. 檔案地圖
3. 磁碟配置(機台、更新資料夾、這台 bench)
4. `launcher.json`:設定鍵、預設值、路徑安全檢查
5. 啟動序列
6. 版本管理:current.json、last_good、update_state、prune、回滾、中斷安裝復原
7. 監督 core:boot.js 契約、行程、控制通道 4098、健康檢查、停止、退出、日誌
8. 第一頁(shell):每個面板與按鈕、splash 與三連點、崩潰橫幅、工具、`--shell`
9. IPC 介面(全部 channel)與安全規則
10. 更新包:格式、安裝流程、full vs delta、啟動器 JS 隨包、release notes、更新詢問
11. 工具(tools.json / tool.json / 序列埠 / 停核心)
12. 日誌與崩潰資料收集
13. `dev.sh` 發布管線逐步說明
14. 全新機器安裝(dist + install.ps1) vs 既有機器更新
15. 陷阱 / 不要被誤導
16. 過時聲明
17. 未驗證清單

---

## 1. 啟動器負責什麼、刻意不做什麼

### 負責(`main.js:3-10` 自述)

- 擁有**一個**視窗(單一實例鎖在建立視窗**之前**取得,`main.js:39-42`)。
- 讓操作員指定三個路徑:應用資料夾 `appRoot`、工作目錄 `workingDir`、更新來源 `updateSource`。
- 選擇哪個已安裝版本要跑(`current.json`)。
- 問該版本的 `scripts/boot.js`「怎麼啟動」,然後 spawn、排乾 stdout/stderr、監看健康、正確地停止(`src/boot.js:9-21`)。
- 從本機 zip 安裝新版本(逐檔 SHA256 驗證,`src/updater.js:233-482`)。
- 解開並執行更新資料夾裡的工具(韌體燒錄),必要時先停 core(`main.js:890-990`)。
- 崩潰回報:橫幅、開啟日誌、打包崩潰資料、一次性崩潰測試(`main.js:318-329, 539-626`)。
- 週期性強制 renderer GC(`main.js:171-211`,理由見 `src/config.js:68-89`)。

### 刻意不做

| 不做的事 | 理由 / 出處 |
|---|---|
| **不建立、不複製、不 seed、不備份工作目錄** | 工作目錄是機台的身分(校正、配方、快照),屬於機台,不屬於任何版本(`src/config.js:50-66`、`src/updater.js:24-27`)。注意:`install.ps1` 會在**全新**機器上 seed `data/`,那是安裝腳本不是啟動器(見 §14)。 |
| **core 掛掉後不自動重啟** | 「core 是決定零件是否合格的那一環;監督者在不明死亡後無聲拉起它,可能讓不良品在產線繼續跑時流過去。由操作員決定。」(`main.js:432-435`、`src/supervisor.js:28-31`;橫幅上也對操作員這樣說,`shell/shell.js:293-297`) |
| **ping 失敗不殺、不重啟** | 「停止回應」不等於「應該重啟」:core 曾經 port 還綁著但序列埠已死,長時間阻塞操作從外面看也一樣(`src/supervisor.js:289-292`)。只在第 `pingMissesToAlarm` 次記一行 log。 |
| **不跑任何伺服器** | 舊啟動器的 express / Apollo GraphQL(8085)/ mongoose 全部移除;WebUI 唯一用到的「選資料夾」改為 IPC(`main.js:18-22`)。 |
| **不知道任何應用細節** | 沒有執行檔名、參數、port、`Core/`、`WebUI/`、`data/`(`main.js:12-17`)。這些全在版本自己的 `scripts/boot.js`。 |
| **不寫更新來源** | 那是 Resilio 同步資料夾,刪除會傳到整個機群(`src/config.js:107-119`、`src/updater.js:486-488`)。 |
| **不自動安裝更新** | 只「檢查並詢問」;沒有任何設定可以不問就裝(`src/config.js:121-132`、`main.js:825-826`)。 |
| **不網路下載** | 更新只從本機/USB 的 zip(`src/updater.js:1-8`)。 |
| **不驗簽章** | `verifySignature()` 是刻意留空的 hook;只有 per-file hash(證明完整,不證明作者)(`src/updater.js:724-742`)。 |

---

## 2. 檔案地圖

| 檔案 | 角色 |
|---|---|
| `UI/Launcher/main.js` | 主行程:視窗、啟動決策、IPC 全部 handler、setup gate、good timer、crash test/bundle、工具執行。 |
| `UI/Launcher/preload.js` | `window.launcher` 的完整介面(contextBridge),平坦清單;**權限由主行程判斷,不在 preload**(`preload.js:4-9`)。 |
| `UI/Launcher/src/config.js` | `launcher.json` 讀寫、預設值、`pathIssues()`。 |
| `UI/Launcher/src/apps.js` | `appRoot` 下的版本庫:list/validate/current/previous/last_good/update_state/prune/recoverInterrupted/resolve,`libFamily`、`cmpVersion`。 |
| `UI/Launcher/src/boot.js` | 載入並驗證版本的 `scripts/boot.js`,正規化 plan,預設 hooks(checkRequirements/health/isReady/requestShutdown)。 |
| `UI/Launcher/src/supervisor.js` | spawn、排乾 pipe、run log、ring buffer、ping、stop→force kill、exit 事件。 |
| `UI/Launcher/src/control.js` | 行分隔 JSON 的 TCP client(一個指令一條連線)。 |
| `UI/Launcher/src/updater.js` | zip 解壓、manifest 驗證、delta 組裝、原子安裝、postinstall、更新來源掃描、工具解包。 |
| `UI/Launcher/shell/index.html` `shell.js` `shell.css` | 啟動器自己的第一頁。CSP `default-src 'none'`(`shell/index.html:7-8`)。 |
| `UI/Launcher/tools/postinstall_launcher.js` | 隨包出貨為 `<ver>/scripts/postinstall.js`,把包內 `launcher/` 的 JS 複製進 `resources/app`。 |
| `UI/Launcher/tools/make_package.py` | 產生更新包(manifest、delta)。由 `dev.sh pack` 呼叫。 |
| `UI/Launcher/tools/*.mjs` | 測試/探針/soak 腳本(selftest、soak、shell_smoke 等)。**也會被 `pack --with-launcher` 一起帶進包裡**(`dev.sh:313-315`、`postinstall_launcher.js:41`)。 |
| `UI/Launcher/package.json` | `productName: "Xception INSP"`、`version: 2.0.0`、`author: Xception.tech`、electron `^31.7.7`。 |
| `scripts/boot.js` | **visSele 自己的**啟動描述,每個版本包都帶一份。 |
| `scripts/dist/*` | `install.ps1`、`INSTALL.md.in`、`symbols.key`、`README.symbols.md`。 |
| `release_log.json` | 發布紀錄(陣列,順序即發布順序),被 assemble 塞進每版 `info.json`。 |
| `data_minimal.list` | 全新機器 `data/` 的最小檔案清單。 |

---

## 3. 磁碟配置

### 3.1 機台上(以 `install.ps1 -Root C:\Xception` 為例,`scripts/dist/install.ps1:46-50`)

```
C:\Xception\
  launcher\Xception INSP-win32-x64\     Electron 打包後的啟動器
     Xception INSP.exe
     resources\app\                      main.js preload.js shell\ src\ tools\  (JS,可被更新包替換)
     launcher_backups\<stamp>\           postinstall 替換前的備份(保留 5 份)
  apps\                                  appRoot —— 啟動器「唯一會刪東西」的地方
     current.json                        {version, previous, selectedAt}
     last_good.json                      {version, ranForS, at}
     update_state.json                   {failures:{ver:{refused,reason,at,tries}}, skipped:[ver]}
     2.0.0-rc24\                          info.json  scripts\boot.js  [scripts\postinstall.js]
                                          Core\  WebUI\  symbols\*.gz.enc  [launcher\]
     tools\<name>\                        從更新來源解開的工具,含 .from 戳記與 tool.json
     .staging\                            安裝中的暫存(安裝結束一定刪)
     .replaced\<ver>-<ms>\                安裝替換既有版本時暫放舊版(中斷時由 recoverInterrupted 收回)
  machine\                               workingDir —— data\ 的「上一層」
     data\                               machine_setting.json、校正、配方、crashlog\ …
  updates\                               updateSource(唯讀)
     release.json  tools.json  update_*.zip  fw_*.zip

%APPDATA%\Xception INSP\                 Electron userData
  launcher.json                          啟動器設定
  logs\                                  run-*.log  launcher.log  webui_console.log
                                         launcher-boot.log  crash-bundle-*.zip
```

出處:`src/apps.js:3-11, 31-47`、`src/updater.js:250-252, 452, 517-524`、`src/config.js:3-7, 190-192, 237-239`、`postinstall_launcher.js:104-110, 36`、`install.ps1:102-103`。
`%APPDATA%\Xception INSP` 這個名字來自 `package.json` 的 `productName`;本 bench 的 `%APPDATA%\Xception INSP\launcher.json` 實際存在,證實了這個對應。

`apps/tools/` 是唯一**不以點開頭**的保留名,`list()` 特別排除它(`src/apps.js:73-79`)。

### 3.2 更新資料夾(本 repo 內的同步樹)

```
InspectionCore/Core0_1/data/sync/DEV/X2Updates/
  INSP/                          ← 機台 updateSource 指向「這一層」
    release.json                 {"version":"2.0.0-rc24","file":"update_2.0.0-rc24_win.zip"}
    tools.json                   {"tools":[{"name":"uInspESP32-flash","file":"fw_uInspESP32_<sha12>.zip"}, …]}
    update_<ver>_win.zip         完整包(~88 MB)
    update_<ver>_win_delta.zip   delta(~8.7 MB)
    fw_uInspESP32_<sha12>.zip    韌體燒錄工具
    fw_SLID_<sha12>.zip
  update_<ver>_win.zip           ← dev.sh pack/release 寫在這裡(上一層!),要手動搬進 INSP/
  launcher_patch/  logs/  visSele_2.0.0-rc15_win.zip   (歷史物件,未驗證用途)
```

- `pack` 的輸出目錄是 `X2Updates/`(`dev.sh:276, 280, 297`),**不是** `INSP/`;`fw_bundle` 寫的是 `X2Updates/INSP`(`dev.sh:618-623`)。`dev.sh` 自己也承認「pack writes it to X2Updates/ and it is moved into INSP/ by hand」(`dev.sh:1009-1010`)。`release.json` 沒有任何步驟會寫(`grep release.json dev.sh` 只有 dist 寫到 dist 暫存區,`dev.sh:1042-1044`)。
- 本 bench 的 `launcher.json` 的 `updateSource` 指向 `.../X2Updates/INSP`。

### 3.3 這台 bench(開發機)

- `appRoot` = `export_v2/app`,`workingDir` = `InspectionCore/Core0_1`,`updateSource` = `.../X2Updates/INSP`(本機 `%APPDATA%\Xception INSP\launcher.json` 實讀)。
- 打包後的啟動器在 `export_v2/launcher/Xception INSP-win32-x64/`(`dev.sh:25`)。
- `dev.sh` 的 `VERSION` 讀 `export_v2/app/current.json`,讀不到就退回 `2.0.0-rc2`(`dev.sh:21-23`)。
- `./dev.sh assemble` **直接覆寫** `export_v2/app/current.json`(只寫 `version` 與 `selectedAt`,沒有 `previous`,`dev.sh:858-859`)—— 也就是發布會同時切換 bench 正在用的版本。

---

## 4. `launcher.json`

位置固定在 `<userData>/launcher.json`,**不在**執行檔旁邊(舊版寫在 `app.getAppPath()`,裝在 Program Files 下會 EPERM,`src/config.js:3-7`)。

### 4.1 鍵與預設(`src/config.js:20-149`)

| 鍵 | 預設 | 意義 |
|---|---|---|
| `splashHoldMs` | `3000` | 啟動畫面最短停留時間 = 三連點 setup gate 開放的時間。是**下限**不是延遲:core 先 spawn,taps 與開機重疊。`0` 關閉 gate。 |
| `autoStart` | `true` | 啟動器起來就啟動 app。`false` 給 bench/維修。**不是**「有更新在等」的答案(那是另一條路)。 |
| `appRoot` | `null` → `<userData>/apps` | 版本與 `current.json` 所在(getter `src/config.js:190-192`)。 |
| `workingDir` | `null`(**沒有預設**) | core 的工作目錄 = `data/` 的**上一層**。未設定就拒絕啟動。 |
| `rendererGcIntervalMs` | `120000` | 週期 `HeapProfiler.collectGarbage`;`0` 關閉。量測依據寫在 `src/config.js:71-88`(renderer 的 off-heap 垃圾隨收到的影格數成長,105 分鐘到 1.6 GB,一次強制 GC 還回 260 MB)。 |
| `keepVersions` | `3` | 磁碟策略,只在**成功啟動後**清理。 |
| `goodAfterMs` | `10800000`(3 小時) | 連續跑滿才記為 last known good。 |
| `updateSource` | `null` | 更新包所在(唯讀)。 |
| `checkUpdates` | `true` | 啟動時看更新來源並**詢問**;getter 是 `!== false`(`src/config.js:205`)。 |
| `shutdownTimeoutMs` | `8000` | 優雅停止的期限,之後強殺。 |
| `pingIntervalMs` | `5000` | 健康 ping 週期。 |
| `pingMissesToAlarm` | `3` | 連續失敗幾次標為「無回應」。 |

載入規則(`src/config.js:160-182`):
- 檔案不存在 = 第一次啟動,全用預設,不是錯誤。
- **未知鍵被忽略並記成 `loadError`**(通常是打錯字)。
- JSON 壞掉:用預設、**不覆寫**原檔、記 `loadError`。
- `set()` 只接受已知鍵,寫入經 `.tmp` + rename(`src/config.js:184-188, 241-245`)。注意 `set()` 會把**整個** `values`(含所有預設值)寫回,所以檔案一經 UI 修改就會帶齊所有鍵(本 bench 的檔案就是這樣)。

### 4.2 路徑安全檢查 `pathIssues()`(`src/config.js:207-235`)

**單向**檢查,只看 `appRoot` 有沒有「包含」別的東西:

| kind | 條件 | 為什麼 |
|---|---|---|
| `appRoot-contains-working` | `workingDir` 在 `appRoot` 之內(或相等) | `appRoot` 是啟動器**唯一會刪除**的地方(prune、安裝替換);工作目錄在裡面,清理舊版時會刪掉校正與配方。 |
| `appRoot-contains-update` | `updateSource` 在 `appRoot` 之內 | 那是同步資料夾,這裡刪的會傳到全公司。 |

**`updateSource` 在 `workingDir` 之內是正常的**(機群配置就是 `data/sync/DEV/.../INSP`),天真的「三者不得重疊」會擋掉正確安裝(`src/config.js:115-118, 212-216`)。

檢查結果**只顯示**:每次 `refresh()` 在 log 印紅字「路徑設定危險」(`shell/shell.js:821-823`),**不會阻止啟動**。真正的防線是 `prune()` 只刪它認得的有效版本目錄(§6.5)。

---

## 5. 啟動序列

`app.whenReady()`(`main.js:1089-1175`):

1. 建 `Config`(`userData`)、`AppStore`、`Updater`、`Supervisor`;接 supervisor 事件;註冊 IPC。
2. `createWindow()` → `showShell(null)` 載入 `shell/index.html`。`loadError` 印進 log。
3. **非同步**解開工具 `updater.installTools()`(不 await,失敗只記 log,`main.js:1101-1112`)。
4. 把 `argv` 與 `INSP_LAUNCHER_SHELL` 寫進 `logs/launcher-boot.log`(GUI 子系統沒有 console,`main.js:1139-1152`)。
5. 決定要不要啟動(四選一,`main.js:1154-1174`):

| 條件 | 行為 |
|---|---|
| `--shell` 參數或 `INSP_LAUNCHER_SHELL=1` | 停在第一頁,**這次**不啟動。**不**設 `startHeld`(早期版本設了,結果 3 秒後照樣啟動,`main.js:1158-1164`)。 |
| `autoStart === false` | 停在第一頁(持久版本的 `--shell`)。 |
| `updateOffer()` 有結果 | `startHeld = true`,不啟動;由 shell 問完再放行(§10.7)。 |
| 其他 | `await startCore()`。 |

### 5.1 `startCore()`(`main.js:331-422`)

1. `apps.recoverInterrupted()` —— 先收回中斷安裝留在 `.replaced/` 的版本(§6.6)。
2. `currentPlan()`(`main.js:217-245`):`apps.resolve()` → 有 `workingDir` 且存在 → `boot.load()` → `checkRequirements` hook。任何一步失敗回傳 `error.kind`:`no-app` / `no-working-dir` / `working-dir-missing` / `boot-failed` / `unmet-requirements`,並 `showShell(error)`。
3. `target.fellBackFrom` 存在時記 log(current.json 指向不存在/不完整的版本,退回最新有效版)。
4. 記下 `lastStartedVersion = target.version`(之後 current.json 可能被改,但「正在跑的」是這個)。
5. 開 setup gate:`setupGate = {armed:true, requested:false, since}`,送 `launcher:setupGate {ms: splashHoldMs}`。
6. 若 `crashTestOnce` 有值,給 primary 行程追加 `--crash-test <mode>`,並**立即清除**(一次性,`main.js:355-364`)。
7. `supervisor.start(plan)`;同步丟錯 → `spawn-failed`。
8. `waitUntilReady()`:輪詢 `isReady` hook(預設 = ping 成功),上限是所有行程中最大的 `readyTimeoutMs`(visSele 為 40000)。**逾時不算失敗**,照樣顯示 UI(`main.js:373-382`)。
9. 補足 `splashHoldMs` 剩餘時間;若期間有人三連點(`setupGate.requested`),交給 exit handler。
10. 關 gate、`armGoodTimer(target.version)`、`apps.prune(keepVersions, target.version)`,把 removed / protected / foreign 都記 log(`main.js:399-412`)。
11. 有 `plan.ui` → `showApp()`(`loadFile` 或 `loadURL`,`maximize()`)+ 啟動 renderer GC;沒有 UI → 留在 shell。

### 5.2 關閉

`before-quit`:若 core 在跑,`preventDefault`,`quitting=true`,`supervisor.stop()` 後再 `app.quit()`(`main.js:1182-1187`)。走的是與「停止」按鈕相同的優雅路徑。`window-all-closed` → quit。

---

## 6. 版本管理

### 6.1 版本目錄的最低要求(`src/apps.js:43-51, 118-127`)

`REQUIRED_ENTRIES = ['info.json', 'scripts/boot.js']`,且 `info.json.version` 是非空字串。**只檢查結構**;能不能真的跑是 boot.js 在啟動時的問題。可選的 `scripts/postinstall.js`。

目錄名 = 版本字串,`install()` 限制為 `[A-Za-z0-9._-]+`、不能以 `.` 開頭、不能是 `.staging`/`.`/`..`(`src/updater.js:275-278`)。
注意:**目錄名才是版本**;`info.json.version` 若與目錄名不同,shell 只在備註顯示(`shell/shell.js:730`)。

### 6.2 `current.json`(唯一的切換點)

`setCurrent(v)`(`src/apps.js:139-156`):先 validate;寫 `{version, previous, selectedAt}`,`previous` = 被取代的那個版本;`.tmp` + rename。讀時只看 `version`(`currentVersion()`),`previous` 由 `previousVersion()` 讀。

`current.json` **只在啟動時讀一次**,所以執行中改它只影響**下一次**啟動(`main.js:720-731`)。

`resolve()`(`src/apps.js:315-326`):current 有效 → 用它;否則退回 `list()` 中最新的有效版本並標 `fellBackFrom`;都沒有 → `null`(第一次執行)。`list()` 排序用 `cmpVersion`,依 `.`、`-`、`+` 切欄位,數字欄位比數值、其他比字串(`src/apps.js:433-448`)。

### 6.3 last known good(`src/apps.js:207-224, 304-312`;`main.js:288-316`)

- 啟動成功(UI 交出去之前)`armGoodTimer(version)`;`goodAfterMs` 後寫 `last_good.json {version, ranForS, at}`。
- 計時器在**觸發時**寫,不是關機時:會崩潰的機器仍能累積紀錄,被殺掉的機器不能宣稱沒跑完的時段。`unref()`,core exit 時清掉。
- 後果:重啟頻率高於 3 小時的機器**永遠沒有** last_good —— 所以 prune 也保護 `previous`。

### 6.4 update_state.json(`src/apps.js:226-302`)

- `failures[ver] = {refused, reason(≤2000 字), at, tries}`:postinstall 失敗(可重試)或拒絕(exit 2,不要重試)。
- `skipped[]`:操作員在詢問框勾「跳過這一版」。
- 寫法同樣 `.tmp` + rename。postinstall 成功或不存在時 `clearSetupFailed`。

### 6.5 prune(`src/apps.js:349-407`)

呼叫時機:**每次成功啟動之後**(`main.js:399`),傳入「實際啟動的版本」而非 current.json(避免 fallback 情況下刪掉正在跑的目錄)。

- 受保護:正在跑的、`last_good.version`、`current.json.previous` —— **不論多舊都不刪**,log 會說「kept as rollback targets despite keepVersions」。
- 保留:正在跑的 + 最新 `keepVersions-1` 個有效版本。
- **只刪有效版本目錄**。無效目錄(沒有 info.json/boot.js)被列為 `foreign`,**一律不動**,並每次啟動在 log 喊「NOT versions, left alone … 如果這是機台資料,應用資料夾設錯了」。這是防止 appRoot 被指到工作目錄時刪光 `data/` 的實際防線(`src/apps.js:352-366`)。
- 不為 delta 額外保留任何東西(delta 要的是 lib generation,current 本來就受保護,`src/apps.js:379-386`)。
- 刪除失敗(檔案鎖)靜默略過。

### 6.6 安裝替換與中斷復原

`install()` 替換既有版本時(`src/updater.js:444-473`):
1. 若目標版本是**目前選定的**(current.json)→ 拒絕。
2. `rename(dest → .replaced/<ver>-<Date.now()>)`;`rename(staging root → dest)`;失敗則把舊的 rename 回來;成功後刪 `.replaced` 那份。

`recoverInterrupted()`(`src/apps.js:168-198`,每次 `startCore()` 一開始呼叫):對 `.replaced/` 下每個目錄,以最後一個 `-` 前的部分為版本名;目標已存在 → 刪掉 parked 副本(安裝其實完成了);不存在 → rename 回去。

### 6.7 回滾與「設為現行」

- 回滾 = 把 `current.json` 指回某個已安裝版本。UI 上是版本表的「設為現行」(`shell/shell.js:755-767` → `launcher:selectVersion` → `updater.select` → `apps.setCurrent`,`main.js:663-673`)。需要:shell 狀態、版本有效、core 已停、已解鎖。
- 版本表標籤:`現行`、`已驗證`(last_good)、`前一版`(previous)、`不完整`、`! 安裝後失敗` / `! 不適用`(可點看原因)、`已跳過`(`shell/shell.js:703-725`)。
- 機群層級的回滾:改 `release.json` 指回舊版本(pointer 而非 newest-wins,正是為了能表達回滾,`src/updater.js:490-498`)。
- **`設為現行` 不跑 postinstall**(見 §15 陷阱 #2)。

---

## 7. 監督 core

### 7.1 boot.js 契約(`src/boot.js`)

版本的 `scripts/boot.js` 必須 export `apiVersion === 1` 與 `describe(ctx)`(`src/boot.js:126-129`)。`ctx = {apiVersion, appDir, workingDir, platform, log}`(`src/boot.js:99-107`)。每次載入前清 `require.cache`(重裝同版本時不會跑舊 plan,`src/boot.js:117-121`)。

**未知鍵一律報錯**(新包配舊啟動器時拒絕,而不是半套用,`src/boot.js:52-73`):

| 層級 | 允許的鍵 |
|---|---|
| plan | `name`, `core`, `processes`, `ui`, `requires` |
| process | `id`, `exe`, `args`, `cwd`, `env`, `control`, `readyTimeoutMs`, `primary` |
| control | `host`, `port` |
| ui | `indexPath`, `url`(二選一) |
| requires[] | `path`, `kind`, `why` |
| 可選 hooks(module export) | `checkRequirements`, `isReady`, `health`, `requestShutdown` |

正規化規則(`src/boot.js:145-254`):
- `core` 是單一 primary 行程的語法糖;`core` 與 `processes` 不可並存;多行程時恰好一個 `primary`。
- `exe` 必須相對於版本目錄、不可逃出、必須存在(`resolveInApp`,`src/boot.js:85-94`)。
- `cwd`:未給/`'@working'` → workingDir;`'@app'` → 版本目錄;其他 → 版本目錄內相對路徑。
- `readyTimeoutMs` 預設 20000。
- `ui.url` 只接受 loopback http(s)(`src/boot.js:226-228`)。
- hooks 拋錯 → 記 log 並退回內建預設(`src/boot.js:392-401`)。
- `services` 是便利物件**不是沙箱**:hook 在主行程跑,能 require 任何東西(`src/boot.js:37-40, 260-296`)。`services.run()` 只能跑版本目錄內的執行檔。

### 7.2 visSele 的 boot.js(`scripts/boot.js`)

| 項目 | 值 |
|---|---|
| exe | `Core/visSele.exe`(win32) |
| cwd | `Core`(相機 SDK 的 `.cti` 與 DLL 在執行檔旁) |
| args | `chdir=<workingDir>`(core 內所有路徑相對;目標不存在時 core hard-fail) |
| env | `INSP_CONTROL_PORT=4098`;若啟動器環境有 `INSP_PERIF_CONSOLE` 則透傳 |
| control | `127.0.0.1:4098` |
| readyTimeoutMs | `40000`(相機 init 會重試) |
| ui | `INSP_UI_DEV_URL` 有值 → `{url}`(Vite);否則 `{indexPath:'WebUI/index.html'}` |
| requires | `<workingDir>/data`,kind `dir`,附中文原因 |

`CONTROL_PORT = 4098` 宣告一次、用兩次(env 與 control),避免兩個常數不同步(`scripts/boot.js:20-25`)。core 端預設也是 4098,`INSP_CONTROL_PORT=0` 關閉(`InspectionCore/Core0_1/wiringPanel.cpp:11570-11581`)。

### 7.3 控制通道與健康檢查

- `control.command()`:每個指令開一條 TCP 連線、送一行 JSON、讀第一行回覆;逾時/錯誤/關閉都 resolve 為 `{ok:false,error}`(`src/control.js:19-52`)。
- 指令:`{"type":"ping"}` → core 回 `{"type":"pong","ack":true,"pid":…,"uptime_s":…, …}`(`wiringPanel.cpp:11708`);`{"type":"shutdown"}`。
- **pid 檢查**:預設 health 與 requestShutdown 都先比對回覆的 `pid` 與自己 spawn 的 pid;不符 → health 失敗、**拒絕對陌生行程送 shutdown**,改走強殺自己的子行程(`src/boot.js:314-387`)。起因是 bench 上有測試對陌生 core 送了 shutdown;Windows 的 `SO_REUSEADDR` 讓兩個行程同時 LISTEN 同一 port(`wiringPanel.cpp:11590-11600`)。
- 週期 ping:`pingIntervalMs`,成功清零 `missedPings`,失敗累加;第 `pingMissesToAlarm` 次記一行;每次都 emit `health`(shell 因而每次 ping 都 refresh,`shell/shell.js:890`)。

### 7.4 spawn 與日誌(`src/supervisor.js:103-216`)

- `stdio: ['ignore','pipe','pipe']`,**兩條都排乾**(Windows 匿名 pipe 約 64 KB,滿了子行程寫 stderr 會永久阻塞)。`windowsHide: true`。env = 啟動器環境 + plan env。
- 每次 start 開新的 `<userData>/logs/run-<ISO stamp>.log`;單檔上限 8 MB,超過只留 ring(2000 行)。stderr 行加 `[err] ` 前綴;多行程時加 `[id] `。
- 單行超過 64 KB 無換行就強制切斷。編碼 `latin1`。
- spawn `error` 事件(exe 不存在等)走與 exit 相同路徑,否則 `running` 會永遠為 true(`src/supervisor.js:199-208`)。

### 7.5 停止(`src/supervisor.js:339-385`)

1. `stopping = true`,停 ping。
2. 呼叫 `requestShutdown` hook(預設:**反向**啟動順序,先 ping 確認 pid,再送 shutdown)。
3. 與 `shutdownTimeoutMs` 競賽。
4. 逾時 → `lastStopWasForced = true`,記「FORCE KILLING. State written after this point may be incomplete.」,對每個殘存行程 `taskkill /pid <pid> /t /f`(用 `%SystemRoot%\System32\taskkill.exe` 絕對路徑),失敗再 `process.kill(pid)`。
5. 再等最多 3 秒;**問行程表**:仍活著 → 回 `{stopped:false, forced:true, stuck}`(早期一律回 stopped:true,`src/supervisor.js:373-383`)。

### 7.6 退出(`src/supervisor.js:218-257`,`main.js:424-447`)

- 非 primary 行程退出:只記 log + emit health,不拆其他行程、不重啟。
- primary 退出:停 ping、關 log、強殺殘存的其他行程、emit `exit {code, signal, ranFor, expected(=是否我們要求的), forced, tail(最後 200 行), logFile}`。
- `main.js` exit handler:清 good timer;若正在 quit 則不動;若是三連點 setup 造成的 → `showShell({kind:'setup-requested'})`;否則 `showShell({kind:'core-exited', ...info})`。**沒有自動重啟**。

---

## 8. 第一頁(shell)

`shell/index.html` + `shell/shell.js`。所有文字以 text node 呈現(`shell/shell.js:6-7`)。`refresh()` 每 5 秒一次,另外每個 `launcher:health` 事件也 refresh(`shell/shell.js:890, 1020`)。

### 8.1 遮罩層

| 層 | 行為 |
|---|---|
| **busy**(`#busy`) | 全螢幕遮罩:標題、步驟(取自安裝器/工具的 log 行)、「請勿關閉電源或視窗」。`withBusy()` 包住長操作,finally 一定拿掉(`shell/shell.js:129-163`)。「安裝更新包…」走檔案對話框,所以遮罩改由第一行 `package: ` log 自動升起,看到 `installed to` / `install failed` / `REFUSED` 自動收(`shell/shell.js:877-888`)。 |
| **splash**(`#splash`) | 一開始就蓋住所有面板(`shell/shell.js:1016-1017`)。只在三種情況下拿掉:出現橫幅、出現 modal、三連點(`shell/shell.js:165-189`)。正常啟動時不拿,視窗直接導向 app UI。 |

### 8.2 三連點 setup gate(`shell/shell.js:891-974`;`main.js:266-286, 639-661`)

- 900 ms 內 3 下,capture 階段的 `pointerdown`(點到按鈕也算)。
- **gate 開放中**(core 開機的 `splashHoldMs` 期間):拿掉 splash 並呼叫 `launcher:requestSetup` → 主行程停 core → exit handler 顯示「設定模式」橫幅。core 停不下來 → 回錯誤,shell 顯示紅色橫幅「設定模式未開啟」。
- **gate 已關但 splash 還在**(例如等更新詢問、`--shell`):三連點只拿掉 splash,不停任何東西。
- 刻意不是按鈕:app UI 上的按鈕會被誤觸(`main.js:274-278`)。
- 一旦 app UI 接管視窗,就沒有回到 shell 的路(所有 shell 動作被 `assertShell` 拒絕)—— 所以才有 gate、`--shell`、`autoStart:false`。

### 8.3 面板與按鈕

**header**:`launcher <版本> · electron <版本>` 與目前 `current`(`shell/shell.js:810-811`)。

**狀態**(`shell/shell.js:341-390, 831-875`)

| 元素 | 行為 |
|---|---|
| 狀態燈 | 未執行 / 執行中 / 執行中(有漏 ping)/ 無回應;PID、執行時間、版本(取自 pong 的 version/git)、最後回應秒數、多行程清單、無控制通道警告、上次停止為強制。 |
| `啟動` | `launcher:startCore`;core 在跑或沒有 plan 時 disabled。按下會清空 log。 |
| `停止` | `launcher:stopCore`;回報「已停止」或「未在期限內結束,已強制終止」。 |
| `開啟日誌資料夾` | `openFolder('logs')`。 |
| `崩潰測試` | `window.confirm` 後 `launcher:crashTest('fpe')`;主行程停 core(若在跑)、設 `crashTestOnce`、`startCore()`。core 以 `--crash-test fpe` 啟動並故意死掉(`main.js:539-551`)。**不需要三連點確認**,只需在 shell 狀態。允許的 mode:`segv/wild/abort/fpe/throw`,其他一律變 `fpe`。 |

**版本**(`shell/shell.js:689-773`):每個已安裝版本一列 + 標籤 + 備註(缺少的檔案、info.json 版本不符、已驗證時數、安裝時間)。動作:`重試安裝後作業`(只在有非 refused 的失敗紀錄時)、`設為現行`。下方 `安裝更新包…`(`launcher:chooseAndInstall`,檔案對話框選 zip)。core 在跑時全部 disabled。

**更新來源**(`shell/shell.js:614-687`):資料夾路徑(`變更…` → `pickUpdateSource`)、錯誤(`missing` 或 release.json 問題)、`啟動時檢查 開/關`(`setCheckUpdates`)、套件表:每個 zip 一列,標 `release 指定` / `現行` / `已安裝`,按鈕 `安裝` 或 `重新安裝`(`installFromSource`)。**這裡的安裝只安裝,不選定、不跑 postinstall。**

**工具**(`shell/shell.js:19-93`):只有在有工具時才顯示。每列:標題、錯誤或 note、`執行`(confirm 後 `runTool`;busy 遮罩鏡像 log 行;完成後 refresh 再顯示成功/失敗橫幅並捲動過去)。`listTools` 失敗(舊主行程沒有這個 handler)→ 當作沒有工具。

**路徑**(`shell/shell.js:775-804`):更新來源、應用資料夾、工作目錄(三個都可 `變更…`,core 在跑時 disabled)、保留版本數、關機等待、設定檔路徑。

**啟動描述**(`shell/shell.js:395-434`):把 plan 原樣顯示 —— exe、參數、cwd、env 鍵名、控制通道、就緒等待、UI、requires、被覆寫的 hooks。

**記錄**(`#log`):shell log + core 行,最多 3000 行,只有原本在底部才自動捲動。

### 8.4 橫幅(`showReason`,`shell/shell.js:238-331`)

| reason.kind | 橫幅 | 按鈕 |
|---|---|---|
| `no-app` | 尚未安裝任何版本 | 指定應用資料夾… |
| `no-working-dir` | 尚未指定工作目錄(說明啟動器絕不動它) | 指定工作目錄… |
| `working-dir-missing` | 工作目錄不存在 | 重新指定… |
| `boot-failed` | 無法讀取這個版本的啟動描述 + 訊息 + 版本資料夾 | — |
| `unmet-requirements` | 這個版本要求的東西不存在(清單與原因來自 boot.js) | 重新指定工作目錄… |
| `spawn-failed` | 無法啟動 | — |
| `setup-requested` | 設定模式(info) | — |
| `core-exited` | 「核心意外結束」(bad)/「已正常停止」/「被強制結束」;退出碼、signal、執行秒數、日誌路徑;意外時加「不會自動重啟」說明 | 見下 |

`core-exited` 且有 `logFile` 時一列三個按鈕(`shell/shell.js:305-320`,commit `0482f179` / `a603aa30`):

| 按鈕 | IPC | 實際做什麼 |
|---|---|---|
| 開啟這次的日誌 | `openFolder('crashLog')` | `shell.openPath(lastExit.logFile)` —— 用預設文字編輯器開**檔案**(`main.js:992-1015`)。 |
| 開啟日誌資料夾 | `openFolder('logs')` | 開 `<userData>/logs`。 |
| 收集崩潰資料(打包) | `launcher:collectCrash` | 見 §12。 |

同時把 exit 帶來的最後 200 行貼進 log 區。注意:`refresh()` 只要 `st.lastExit` 存在就每 5 秒重畫這個橫幅(`shell/shell.js:825`),直到下一次 `startCore` 把 `lastExit` 清掉(`main.js:632`)。正常「停止」也會出現這三個按鈕。

### 8.5 三連點確認(speed bump)

**不是安全機制**,是防誤觸。2026-12-10 起取代原本的密碼 `xception`(rc24 以前的啟動器仍是密碼):觸控機台沒有鍵盤。

shell 端 `withUnlock()`(`shell/shell.js`)在點擊當下跳出一個 3×3 的區域,裡面只有一顆「確認 n/3」按鈕,**每按一次就換到不同列且不同行的格子**,按滿三次才呼叫 `launcher:unlock` 並執行動作。同一個位置連按不會成立;點到空白處不算、也不會關掉對話框,要離開按「取消」。次數只在 shell 端計算,主行程只記錄「已解鎖」。

每次啟動器執行期間確認一次,關掉啟動器即重新上鎖。需要確認的:`selectVersion`、`chooseAndInstall`、`installFromSource`、`retrySetup`。**不需要**的:`crashTest`、`runTool`、`setCheckUpdates`、`setSkipped`、`pick*` 路徑、`updateApply`。檢查放在狀態檢查**之後**,好讓「版本不完整」之類的真錯誤先被說出來。

### 8.5.1 設為現行、圖示與重新啟動(2026-12-10)

- **後置作業待辦記號**:`install()` 成功後在 `update_state.json` 的 `pending` 記下版本;`selectVersion` 看到記號會先跑 `runPostInstall`,失敗就不切換。跑成功即清除。沒有記號的版本(以前裝過、已跑過的)直接切換,**不會重跑** —— 否則回退版本時會連啟動器也換回舊的。本文其他段落若寫「設為現行不跑 postinstall」,是這之前的狀況。
- **exe 圖示**:來源是 `UI/Launcher/icon/icon.ico`(由同目錄 `make_icon.py` 產生)。新機器由 `launcher_build` 的 `--icon` 帶入;既有機器由 `postinstall_launcher.js` 的 `applyIcon()` 處理:複製機台自己的 exe、用包裡的 `rcedit.exe` 換圖示、試跑、再把執行中的 exe 改名為 `.old.exe` 並放入新的。Windows 不准覆蓋執行中的 exe,但准改名。任何一步失敗都只記 log,不影響更新。`launcher_icon.json` 記錄已套用的圖示,`.old.exe` 在下次啟動時刪除。
- **重新啟動**:`launcher:restart`(只限 shell 狀態)會先停核心再 `app.relaunch()`,並去掉 `--shell`。切換成功後會詢問,版本面板也有按鈕。

### 8.6 `--shell`

`"Xception INSP.exe" --shell` 或環境變數 `INSP_LAUNCHER_SHELL=1`:停在第一頁、本次不自動啟動、下次照常(`main.js:1125-1138, 1154-1165`)。存在理由:燒錄韌體這類工作只在第一頁,而 app UI 約 3 秒後就接管視窗。bench 上 `./dev.sh up --shell`(或 `up shell`)會以 `-ArgumentList '--shell'` 啟動(`dev.sh:1297-1298`)。`install.ps1` 的第一步也叫你用 `--shell` 啟動(`install.ps1:136-137`)。

---

## 9. IPC 介面

### 9.1 `ipcMain.handle` 全表(`main.js:485-1016`)

「shell」= `assertShell`(只在啟動器自己的頁面);「停」= `assertStopped`;「鎖」= `assertUnlocked`。

| channel | 守衛 | 做什麼 |
|---|---|---|
| `launcher:status` | 無 | 回傳整個狀態:uiState、版本、config、路徑、versions、current、lastGood、previous、checkUpdates、startHeld、unlocked、`update`(scanSource)、updateState、pathIssues、resolved、plan(顯示用)、planError、core status、rendererGc、lastExit、tail(200)、bootRel。 |
| `launcher:pickFolder` | 無 | 原生選資料夾對話框(WebUI 的資料夾按鈕用),可建立資料夾。 |
| `launcher:crashTest` | shell | 一次性崩潰測試(§8.3)。 |
| `launcher:collectCrash` | shell | 打包崩潰資料(§12)。 |
| `launcher:startCore` | shell(先把 `startHeld=false`) | 已在跑 → `{ok:false}`;否則清 `lastExit` 並 `startCore()`。 |
| `launcher:stopCore` | **無** | `supervisor.stop()`。app UI 也能呼叫。 |
| `launcher:requestSetup` | shell 且 gate armed | 三連點:停 core,留在 shell。 |
| `launcher:selectVersion` | shell → validate → 停 → 鎖 | `updater.select()` = `apps.setCurrent()`。**不跑 postinstall。** |
| `launcher:chooseAndInstall` | shell、停、鎖 | 檔案對話框選 zip → `updater.install()`。不選定。 |
| `launcher:pickAppRoot` | shell、停 | 選資料夾、`cfg.set('appRoot')`、重建 AppStore/Updater。 |
| `launcher:pickWorkingDir` | shell、停 | 選資料夾、存檔、回傳 `currentPlan()` 的 error(讓 boot.js 判斷對不對)。 |
| `launcher:updateCheck` | 無 | 回 `{source, error, release, packages, current, running, updateState, available}`。**不含 `pending`**(見陷阱 #1)。 |
| `launcher:updateApply` | **無**(只擋「就是正在跑的版本」) | 從更新來源依**檔名**找套件 → install → runPostInstall → 成功才 `setCurrent`;回 `appliesAt:'next-start'`。目前 WebUI 沒有呼叫者。 |
| `launcher:retrySetup` | shell、鎖 | 對已安裝版本再跑 postinstall,成功則 `setCurrent`。shell 的更新詢問「安裝」也用它來「選定」。 |
| `launcher:unlock` | shell | 記錄已解鎖;三次點擊由 shell 端計算(§8.5)。 |
| `launcher:setCheckUpdates` | shell | 存 `checkUpdates`。 |
| `launcher:setSkipped` | shell | 標記/取消跳過某版本。 |
| `launcher:updateOffer` | 無 | 回 `updateOffer()` 的結果(§10.7)。 |
| `launcher:pickUpdateSource` | shell | 選資料夾、存 `updateSource`。**不檢查 core 是否在跑**(UI 上按鈕會 disabled)。 |
| `launcher:installFromSource` | shell、停、鎖 | 從 `scanSource()` 的清單依檔名找 → `install()`。不選定、不跑 postinstall。 |
| `launcher:tools` | 無 | `installedTools()` + `toolsDir()`。 |
| `launcher:runTool` | shell(log 在守衛**之前**) | §11。 |
| `launcher:openFolder` | 無 | `logs` / `crashLog`(檔案)/ `apps` / `working` / `update`,`shell.openPath`。 |

### 9.2 主行程 → renderer 事件(`preload.js:63-69`)

| 事件 | 送出點 |
|---|---|
| `launcher:log` | `shellLog()`(`main.js:73`) |
| `launcher:coreline` | supervisor `line` |
| `launcher:health` | supervisor `health` |
| `launcher:reason` | `showShell(reason)` |
| `launcher:setupGate` | `{ms}` 開、`null` 關 |
| `launcher:updateOffer` | preload 有 `onUpdateOffer`,但**主行程已不再送**(改為 shell 主動問,`main.js:1113-1115`、`shell/shell.js:978-998`)。死介面。 |

### 9.3 安全規則

- 視窗:`contextIsolation:true`、`nodeIntegration:false`、`webSecurity:true`、`sandbox:true`(`main.js:97-105`)。`setWindowOpenHandler` 一律 deny,URL 交給系統瀏覽器(`main.js:136-139`)。
- 兩個頁面(shell 與 app UI)用**同一份** preload;能力差異由主行程的 `uiState` 判斷,不在 preload(`preload.js:4-9`)。
- **路徑永遠不從 renderer 來**:`installFromSource` / `updateApply` / `runTool` 只收「名字」,在主行程自己產生的清單裡查;`openFolder` 只收列舉值,`crashLog` 的路徑取自主行程的 `lastExit`(`main.js:877-879, 909-911, 1001-1002`)。例外:`pickFolder` 的 `defaultPath` 只是對話框起點。
- 對 `../` 的防護:boot.js 的 exe/cwd/indexPath(`src/boot.js:85-94`)、tool.json 的 exec(`src/updater.js:613-621`)、版本名(`src/updater.js:275-278`)。

---

## 10. 更新包

### 10.1 格式(`make_package.py`)

```
update_<ver>_win.zip
  info.json            {version, commit, branch, dirty, builtAt, releases:[…]}
  manifest.json        {version, file_count, files:{rel:sha256}, [libBase], [carried]}
  scripts/boot.js
  [scripts/postinstall.js]       = tools/postinstall_launcher.js(--with-launcher 時)
  Core/…               visSele.exe、inspd_log.exe、DLL、相機 runtime(.debug 不在這)
  WebUI/…              (*.map 不在這)
  symbols/*.gz.enc     加密的 .debug 與 source map
  [launcher/…]         main.js preload.js shell/ src/ tools/(--with-launcher 時)
```

- `make_package.py` 只要求 `info.json` 與 `scripts/boot.js`(`make_package.py:85-88`);會用 node 先試載 boot.js(沒有 node 就跳過,`make_package.py:181-216`)。
- `--version` 在**雜湊前**改寫 `info.json` 的 version(`make_package.py:243-248`)。
- 排除:目錄 `.git __pycache__ .DS_Store crashlog crash_reports`,副檔名 `.dmp .dump`,檔案 `manifest.json`(`make_package.py:110-111, 163-178`)。理由:bench 的 app 資料夾曾累積 38 MB 的 minidump 被送到每一台機器。
- `manifest.json` 只放在 zip 裡,打包後從來源資料夾刪掉(`make_package.py:332-338`)。

### 10.2 安裝流程(`src/updater.js:233-482`)

1. 計算整包 sha256 並 log;清空並重建 `<appRoot>/.staging`。
2. 解壓:Windows 用 `%SystemRoot%\System32\tar.exe`(bsdtar)以**檔名 + cwd** 呼叫(含冒號的 `-f` 會被當成遠端 `host:path`),失敗再退 PowerShell `Expand-Archive`(`src/updater.js:41-92`)。刻意不用 PATH 上的 tar(MSYS2 的 GNU tar 讀不了 zip)。
3. `findRoot`:根目錄或唯一一層子資料夾有 `info.json`。
4. 驗 `info.json.version` 合法;`manifest.json` 必須存在、有 `files`、`manifest.version === info.version`。
5. **delta**:若 `manifest.libBase` 有值,組裝(§10.3)。
6. 磁碟上的檔案(除 manifest)必須**全部**在 manifest 裡、manifest 列的必須全部存在;逐檔 sha256,任一不符即中止。進度約每 10% 一行。
7. `verifySignature()`(no-op;有 `manifest.sig` 只會說「未啟用」)。
8. 驗 `REQUIRED_ENTRIES`。
9. 原子替換(§6.6)。`finally` 一定刪 `.staging`。

**安裝不切換**。切換是另一個動作(`setCurrent`)。

### 10.3 full vs delta

- **lib generation** = 版本的前兩欄(`2.0.0-rc24` → `2.0`),`libFamily()`(`src/apps.js:410-429`)與 `lib_family()`(`make_package.py:114-121`)必須一致。同一 generation 承諾 vendor runtime(OpenCV、OpenBLAS、IPP、相機 SDK,約 210 MB)相同。
- 產生:`make_package.py --base-package <之前的 full zip>` 讀舊包的 `manifest.json`(只讀 hash);不同 generation 拒絕;base 本身是 delta 拒絕(不做 delta 疊 delta);同版本拒絕。`info.json` 與 `boot.js` **一定**帶;其他只帶 hash 不同的。manifest 加 `libBase` 與 `carried`(`make_package.py:284-320`)。
- 安裝端:列出包內帶的檔案;缺的檔案依序從「同 generation 已安裝版本(新到舊)→ 其他 generation」找,**逐一 hash 比對 manifest**,吻合才用;任何一個找不到 → 中止並說「請改裝 full 包」(`src/updater.js:326-391`)。組裝在 `.staging/.assembled`,之後再走一遍完整驗證。
- 一台沒有任何 `2.0.x` 的機器不能用 delta;`release.json` 應指向 full 包(`dev.sh` help、`make_package.py:39-41`)。

### 10.4 啟動器 JS 隨包(`--with-launcher`)

- `dev.sh pack` 每次先 `rm -rf $APP_DIR/launcher $APP_DIR/scripts/postinstall.js`;有旗標才複製 `UI/Launcher/{main.js,preload.js,shell,src,tools}` 到 `$APP_DIR/launcher/`,並把 `postinstall_launcher.js` 放成 `scripts/postinstall.js`(`dev.sh:300-319`)。`release` 一律加 `--with-launcher`(`dev.sh:945`)。
- `runPostInstall()`(`src/updater.js:163-231`):以 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` 執行(否則打包後的 Electron 會忽略腳本、exit 0,2026-09-22 實測),cwd = 版本目錄,env 有 `INSP_APP_DIR`、`INSP_APP_VERSION`、`INSP_LAUNCHER_APP_DIR=<resourcesPath>/app`;逾時 10 分鐘。exit 0 = ok;exit 2 = refused(不要重試);其他 = failed(可重試)。結果記入 `update_state.json`。
- `postinstall_launcher.js`:沒有 `launcher/` → exit 0;沒有 `INSP_LAUNCHER_APP_DIR` → exit 2(啟動器太舊);內容已相同 → exit 0 不備份;否則先把現有 JS 備份到 `<resources>/../launcher_backups/<stamp>/`(含 `BACKUP.json`),**備份失敗就不安裝**(exit 1),然後逐檔覆蓋,保留 5 份備份。`node_modules` 不動。**下一次啟動器啟動才生效**;但 `shell/` 是每次導航重讀的,所以在那之前回到 shell 會看到「新 shell + 舊 main」(`postinstall_launcher.js:17-24`;`preload.js:29-33` 與 `shell/shell.js:10-14` 都為此做了容錯)。
- 還原:`./dev.sh launcher_restore [stamp]`(bench 上;機台上照 `BACKUP.json` 手動複製)(`dev.sh:347-391`)。

**哪些路徑會跑 postinstall**:只有 `updateApply` 與 `retrySetup`。shell 更新詢問的「安裝」是 `installFromSource` + `retrySetup`,所以會跑;版本表「安裝/重新安裝」+「設為現行」**不會跑**(陷阱 #2)。

### 10.5 為什麼 Electron binary 永遠不能在包裡

Windows 不允許覆寫執行中的映像,而啟動器正是執行安裝的那個行程;所以只有 JS 能這樣更新,Electron 版本變更必須「頻外」重裝(`postinstall_launcher.js:9-15`、`dev.sh:918-927`、help)。實務上 = 重新跑 `dist` + `install.ps1`(`INSTALL.md.in:78`)。

### 10.6 release notes 跨越跳過的版本

- `release_log.json` 是**陣列**,順序 = 發布順序,新條目附加在**最後**(`release_log.json` 的 `_why`)。`assemble` 把整個 `releases` 塞進 `info.json`(`dev.sh:845-850`)。
- `releaseNotesFor(target, current)`(`main.js:1050-1071`):讀**目標版本已安裝後**的 `info.json`(注意:讀的是 `apps.readInfo(targetVersion)`,所以**尚未安裝**的版本沒有 notes);以陣列索引而非版本字串比較;current 在紀錄裡 → 回傳 current 之後到 target 的所有條目;不在 → 只回 target 自己的,並標 `fromKnown:false`(shell 會明說中間可能還有版本)。

### 10.7 更新來源掃描與「詢問」

`scanSource()`(`src/updater.js:639-722`):
- 只看檔案;排除 `*.zip.!sync`(Resilio 傳輸中)、`.conflict.` 檔、`tools.json` 列出的工具 zip。
- 版本號從**檔名**取第一個像版本的 token(`/\d+(?:\.\d+)+[A-Za-z0-9.-]*/`);`update_2.0.0-rc24_win.zip` 與 `update_2.0.0-rc24_win_delta.zip` 都解析成 `2.0.0-rc24`。標錯只會標錯列,安裝時 manifest 會擋。
- `release.json {version, file?}`;`wanted` 優先比 `file`。`release.json` 指的版本既不在資料夾也沒安裝 → error。

`updateOffer()`(`main.js:1073-1087`)回 null 的條件:`checkUpdates` 關、沒來源、掃描錯、`release.version` 等於 current、資料夾沒有該版本的包、已被跳過。否則回 `{version, file, installed, current, failure, notes}`。**用 `packages.find(p => p.version === wanted)` 挑包,不用 `release.file`**(見陷阱 #6)。

shell 端(`shell/shell.js:978-1010, 527-612`):載入後 `askOnce()` 問一次;有 offer → modal「有新的版本可以安裝」(current → target、檔名、先前失敗原因、release notes、「跳過這一版」勾選);沒有 → `startIfHeld()`。
- 「稍後再說」(或點 modal 外):可選擇跳過,然後 `startIfHeld()`(啟動舊版)。
- 「安裝」:解鎖 → busy → `installFromSource` → `retrySetup`(postinstall + setCurrent)。**之後不呼叫 `startIfHeld()`**,core 停在未啟動狀態,要按「啟動」(陷阱 #3)。

### 10.8 app UI 內的更新提示

WebUI `UpdateNotice.jsx` 每 5 分鐘呼叫 `updateCheck`,只**告知**不安裝(要去啟動器畫面裝,`UI/WebUI/src/component/UpdateNotice.jsx:98-118`)。但它的 `usable()` 要求回覆有 `pending`(null 或字串),而主行程從 `804dfda1`(2026-09-15)起不再回傳 `pending` —— 結果是提示元件在第一次檢查就自我停用(陷阱 #1)。

---

## 11. 工具

### 11.1 `tools.json`(更新來源內,`src/updater.js:499-545`)

```json
{ "tools": [ { "name": "uInspESP32-flash", "file": "fw_uInspESP32_7520d147b694.zip" } ] }
```
pointer,讓檔名(帶 sha)可以變而工具身分不變。只保留 name/file 都是字串且檔案確實存在的條目。

### 11.2 解包(`installTools`,`src/updater.js:551-590`)

- 每次啟動器啟動時(非同步)執行。
- 目的地 `<appRoot>/tools/<name>/`(版本目錄的**兄弟**,不在版本裡,否則每次安裝會被刪或複製)。
- 冪等:`<dest>/.from` 記錄來源檔名;相同就跳過。不同 → `rm -rf` 目的地、解壓、若只有一層包裝資料夾就攤平、寫 `.from`。失敗只記 log,不影響開機。
- 更新來源裡已不存在的工具**不會被刪**(`installTools` 只處理 tools.json 列出的)。

### 11.3 `tool.json` 契約(`src/updater.js:601-637`)

| 欄位 | 說明 |
|---|---|
| `title` | 顯示名稱(預設 = 資料夾名) |
| `note` | 說明文字 |
| `exec` | **必須**是工具資料夾內的相對路徑;絕對路徑、含 `..`、逃出資料夾 → 列出但標錯誤、不可執行 |
| `args` | 字串陣列;`${PORT}` 會被替換(每個參數只換**第一個**出現,`main.js:947`) |
| `needs_core_stopped` | 執行前若 core 在跑就停,結束後重啟 |
| `needs_serial_port` | 需要解析序列埠 |
| `port_from` | `machine_setting.json` 的點路徑,例如 `uInspESP32_peripheral_conn_info.uart_name` |

`fw_bundle` 產生的 tool.json(`dev.sh:560-571`):`exec: esptool.exe`,`--chip esp32 --port ${PORT} --baud 921600 write_flash 0x0 merged_flash.bin`,`needs_core_stopped/needs_serial_port: true`,`port_from` 依板子(uinsp → `uInspESP32_peripheral_conn_info.uart_name`;slid → `SLID_peripheral_conn_info.uart_name`,`dev.sh:451-461`)。

### 11.4 執行(`launcher:runTool`,`main.js:903-990`)

1. 先記 log(連被拒絕的請求也留痕),再 `assertShell`。
2. 依名字從 `installedTools()` 找;不可執行回錯誤。
3. `needsSerialPort`:讀 `<workingDir>/data/machine_setting.json`,依 `port_from` 取值。**取不到就拒絕燒錄**,錯誤訊息指出要設定的鍵(「不會從其他裝置猜,因為猜錯就是把這塊韌體燒進另一塊板子」)。**沒有掃描 fallback**(註解說有,見過時聲明)。
4. `needsCoreStopped` 且 core 在跑 → `supervisor.stop()`。
5. `spawn(exec, args, {cwd: tool.dir, windowsHide:true})`,stdout/stderr 逐行進 shell log。
6. 若剛才停了 core:等 2 秒(Windows 晚放 COM handle;板子剛 reset 時 boot ROM 以 115200 印字,core 讀 230400 會亂),再 `startCore()`(會把視窗交給 app UI)。
7. 回 `{ok: code===0, code, error}`。

實務上:只能在 shell 狀態執行,而 shell 狀態下 core 通常是**停著的**(`--shell`、設定模式、崩潰後),所以 `needsCoreStopped` 的「停 → 燒 → 重啟」大多不會觸發,燒完 core 也不會自己起來。tool.json 的 note「燒完再啟動」只在 core 原本在跑時成立。

---

## 12. 日誌與崩潰資料收集

### 12.1 `<userData>/logs/`

| 檔案 | 寫入者 | 內容 |
|---|---|---|
| `run-<stamp>.log` | supervisor | 每次 core 啟動一個;exec/args/cwd、core stdout/stderr、退出、強殺。單檔 8 MB 上限。 |
| `launcher.log` | `shellLog()` | 啟動器自己的敘事(安裝、工具、拒絕、`--shell`)—— 沒有 core 在跑時也有紀錄(`main.js:63-81`)。 |
| `webui_console.log` | `console-message` | renderer 的 warning/error(level ≥ 2),含來源檔與行號(`main.js:110-132`)。 |
| `launcher-boot.log` | whenReady | 每次啟動的 argv 與 `INSP_LAUNCHER_SHELL`。 |
| `crash-bundle-<stamp>.zip` | collectCrash | 見下。 |

**沒有任何清理/輪替**:run log 每次啟動一個、永不刪;其他三個只會增長(程式中沒有刪除 logs 的路徑)。

### 12.2 `launcher:collectCrash`(`main.js:553-626`)

收集:
1. `lastExit.logFile`(這次的 run log)。
2. `<workingDir>/data/crashlog/` 頂層最新 3 個 `*.dmp`(minidump)。
3. `<workingDir>/data/crashlog/*/` 子資料夾中最新 3 個 `*.dump`(drainer 的文字堆疊,含 `latest_dump.dump`)。
4. `<appRoot>/<lastStartedVersion>/info.json`(說明是哪個 build、哪個 commit —— dump 檔名帶 build hash,要靠它找對應的符號包)。

路徑是 `data/crashlog` 而不是 `crashlog`:core 把 `INSP_LOG_DIR` 設為 `chdir` + `/data`(`InspectionCore/Core0_1/main.cpp:161-180`),`log_crash_win` 寫 `INSP_LOG_DIR/crashlog`(`InspectionCore/logctrl/log_crash_win.cpp:63-65`)。第一版看錯一層,打包了舊佈局留下的錯誤 dump(SLID007,2026-12-08,`main.js:568-576`,commit `3c9267c6`)。

用 PowerShell `Compress-Archive` 輸出到 `<userData>/logs/crash-bundle-<stamp>.zip`,完成後 `showItemInFolder`。找不到任何檔案 → `{ok:false, error:'沒有找到可收集的檔案'}`。

### 12.3 符號

機台上只有 `<ver>/symbols/*.gz.enc`(gzip 後 AES-256-CBC,§13.4)。拿到 crash bundle 後:看 `info.json.version` → `./dev.sh symbols_decrypt <version>` → `export_v2/symbols/<version>/`。用錯版本的符號 addr2line **不會失敗**,而是給出合理但錯的答案(`dev.sh:687-694`;HANDOVER_2026-12-08b §3 有實例)。

---

## 13. `dev.sh` 發布管線

只有 `bash dev.sh`(無參數)印 help 是唯讀的;以下全部會建置/寫檔。help 本身**沒有列出 `symbols_decrypt`**(dispatcher 有,`dev.sh:1521`)。

### 13.1 `release <ver> [--delta-from X.zip]`(`dev.sh:893-952`,help 估 ~3min)

```
記下 HEAD 與 porcelain 行數
→ step_web(npm run build;沒有 node_modules 會先 npm install)
→ step_core full(build.sh -e dist/win:strip、符號、DLL、自我崩潰測試)
→ 【守衛】HEAD 變了 → die(建置產物保留,提示 assemble + pack 復原)
          porcelain 行數變了 → 只 warn(info.json 的 dirty 描述的是「現在」的樹)
→ step_assemble <ver>
→ step_data_bundle
→ step_pack <ver> --with-launcher [其餘參數,例如 --delta-from]
```

- **沒有**「開始前工作樹必須乾淨」的守衛;只有「HEAD 不可在建置中移動」(die)與「dirty 數變化」(warn)。dirty 狀態寫進 `info.json.dirty`(`dev.sh:838-841`)。
- **不再**跑 `step_launcher_build`(electron-packager,518 MB 輸出,在 8 GB bench 上被記憶體殺過;commit `4f263382`,`dev.sh:918-927`)。help 已更新;HANDOVER_2026-12-03 §5 仍說 release 包含 launcher(過時)。
- 結尾印的包大小只看 `X2Updates/update_<ver>_win.zip`。
- 產出在 `X2Updates/`,要**手動**搬進 `INSP/` 並改 `INSP/release.json`。

### 13.2 `assemble <ver>`(`dev.sh:737-878`,~90s 依 help,dispatcher 標「5s」)

- 前置:`UI/WebUI/dist/index.html` 存在;`InspectionCore/dist/win/visSele.exe` 存在且**不是** fast build(`.dev_fast_build` 標記)。
- `rm -rf export_v2/app/<ver>` 與 `export_v2/symbols/<ver>`,從**建置產物**重新組裝(不再 `cp -r` 上一版,rc13 起)。
- Core:複製 `dist/win/*`,排除 `sbm_bench*.exe`、`sbm_scale_probe.exe`、`.dev_fast_build`、`crashlog`、`*.log`(`core full` 的自我崩潰測試會在 dist/win 留 `insp.log`,曾經被裝進每個包)。`*.debug`:明文存 `export_v2/symbols/<ver>/`,加密版放 `<ver>/symbols/<name>.gz.enc`,**不放 Core/**。
- WebUI:複製 `dist`;`*.map` 加密進 `symbols/`,明文**移動**到 `export_v2/symbols/<ver>/WebUI/`。
- `scripts/boot.js` 從 repo 複製。
- `info.json`:`{version, commit(12), branch, dirty, builtAt(UTC), releases}`。
- 寫 `export_v2/app/current.json`(bench 的現行版本立即變成新版),並更新本 shell 行程的 `VERSION/APP_DIR`。

### 13.3 `pack [ver] [--with-launcher] [--delta-from OLD.zip]`(`dev.sh:264-340`)

- 拒絕 fast build;需要 `X2Updates/` 存在、`$APP_DIR/info.json`、`$APP_DIR/scripts/boot.js`。
- 版本預設 = 目前 `current.json`。輸出 `X2Updates/update_<ver>_win.zip`,delta 為 `update_<ver>_win_delta.zip`。
- `--with-launcher` 見 §10.4;沒給會 warn「LAUNCHER is not in this package」。
- 呼叫 `make_package.py $APP_DIR $out --version $ver [--base-package OLD]`。
- 注意 `pack` 的 `ver` 參數只影響 info.json/檔名,內容永遠來自 `$APP_DIR`(= current.json 指的版本目錄)。`./dev.sh pack 2.0.0-rc25` 而 current 是 rc24 時,會把 rc24 的內容改名成 rc25 打包(`make_package.py` 會改寫 rc24 目錄裡的 info.json)。

### 13.4 加密符號(`dev.sh:683-735`)

- `sym_encrypt`:`gzip -c | openssl enc -aes-256-cbc -pbkdf2 -md sha256 -pass file:scripts/dist/symbols.key`。先壓縮再加密(密文不可壓縮;反過來 delta 會從 5.5 MB 變 21.5 MB)。
- 金鑰**刻意**在 repo 裡(`scripts/dist/README.symbols.md`):威脅模型是拿到產線電腦的人,不是拿到私有 repo 的人;放 repo 外則重灌即永久失去解密能力。後果:repo 讀取權 = 符號讀取權。
- 明文歸檔:`export_v2/symbols/<ver>/`(`export_v2/` 在 `.gitignore`,只存在這台 bench)。
- `symbols_decrypt <ver>` 解 `export_v2/app/<ver>/symbols/*.gz.enc` 到 `export_v2/symbols/<ver>/`;或給單一 `.gz.enc` 檔解在旁邊。前者要求該版本**還在** `export_v2/app/`(prune 掉了就要用單檔模式)。

### 13.5 `dist [ver] [--build]`(`dev.sh:976-1129`,~1min;實際含 300 MB 壓縮,handover 記 303 MB)

- 預設**只打包、不建置**(否則 `./dev.sh dist` 會解析到正在跑的版本並讓 assemble `rm -rf` 它)。`--build` = `release` + `launcher_build`。
- 找 full 包:先 `X2Updates/INSP/`,再 `X2Updates/`;delta 不能裝新機器。從 zip 讀 `info.json.version` 必須等於 `ver`。
- 需要 `export_v2/launcher`(launcher_build 的產物)與 `export_v2/data_minimal.zip`。
- 暫存 `export_v2/dist/visSele_<ver>_win/`:`launcher/`(整個 `export_v2/launcher/*`)、`update_source/`(full 包 + 新寫的 `release.json {version,file}`)、`data/data_minimal.zip`、`install.ps1`、`INSTALL.md`(由 `INSTALL.md.in` 代入 @VER@/@SHA@/@BUILT@)。
- 韌體:`X2Updates/INSP/fw_*.zip` 逐一讀 `merged_flash.bin` 在 0x1000 的 image header,**不是 DIO 就排除**(QIO header 會讓 ROM 讀不到 bootloader,曾經磚過板子);`tools.json` 依實際複製的檔案重建,名稱規則 `fw_(.+?)_[0-9a-f]{12}\.zip` → `<name>-flash`(`dev.sh:1046-1097`)。
- 壓成 `export_v2/dist/visSele_<ver>_win.zip`。

### 13.6 其他相關步驟

| 步驟 | 行號 | 要點 |
|---|---|---|
| `launcher_build` | `dev.sh:1144-1168` | `electron-packager . --platform=win32 --arch=x64 --prune --app-copyright="Copyright (C) Xception.tech" --win32metadata.CompanyName="Xception.tech"`,輸出 `export_v2/launcher`(先 `rm -rf`)。需要 `UI/Launcher/node_modules`。CompanyName 本來就從 `package.json author` 來,但 LegalCopyright 預設是「Copyright (C) 2015 GitHub, Inc.」(commit `ffd7e338`)。 |
| `data_bundle` | `dev.sh:1174-1204` | 依 `data_minimal.list`(相對 `InspectionCore/Core0_1/`)打 `export_v2/data_minimal.zip`;任何一個不存在就 die。目前 3 個檔:`default_camera_setting.json`、`default_camera_param.json`、`featureDetect.json`。`machine_setting.json` 與三個校正檔**刻意不在**(那是某台機器的量測值)。 |
| `fw_bundle [uinsp\|slid\|all]` | `dev.sh:443-662` | pio build → 收 bootloader(依 platformio.ini 的 flash_mode/f_flash 選檔)、partitions、boot_app0、firmware → `esptool merge_bin --flash_mode dio …` → 附 esptool.exe v4.8.1 + LICENSE、tool.json、flash.bat、FLASH.md → `X2Updates/INSP/fw_<board>_<sha12>[-dirty].zip`,並**合併**寫入 `INSP/tools.json`。第一次會從 GitHub 下載 esptool。 |
| `launcher` | `dev.sh:212-224` | bench 用:把 JS 直接複製進 `export_v2/launcher/.../resources/app`(無備份)。`up` 與 `up_dev_server` 都會先做。 |
| `launcher_restore [stamp]` | `dev.sh:347-391` | 列出或還原 `launcher_backups/<stamp>`。 |
| `overlay [sha]` | `dev.sh:226-248` | 只有 Core 兩個 exe + WebUI 的裸 zip,**沒有驗證**,bench 手動解壓用。 |
| `up [--shell]` | `dev.sh:1293-1311` | `step_launcher` → 殺掉所有名稱含 `Xception`/`visSele` 的行程 → `Start-Process`。 |

`-j N` 的預設是 `CORE_JOBS=1`(`dev.sh:54-63`,-j2 也被 OOM 殺過,而且單一 14.7k 行 TU 讓 -j1 反而較快)。

---

## 14. 全新機器 vs 既有機器

### 14.1 全新機器:`dist` + `install.ps1`

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Root C:\Xception
```

`install.ps1`(`scripts/dist/install.ps1`):
1. 檢查 `launcher/`、`update_source/`、`data/data_minimal.zip` 都在。
2. 目的地:`<Root>\launcher`、`apps`(appRoot)、`machine`(workingDir)、`updates`(updateSource)。檢查 `machine` 不在 `apps` 內(`install.ps1:58-62`)。
3. `machine\data` 已有內容 → **不動**;否則以 `data_minimal.zip` seed(`install.ps1:64-95`)。
4. 複製啟動器、更新包(含 release.json、fw zip、tools.json)。
5. 合併寫 `%APPDATA%\Xception INSP\launcher.json` 的 `appRoot/workingDir/updateSource`;若已指向別的 workingDir 且沒給 `-Force` → 不改設定(`install.ps1:115-129`)。
6. 印出後續:`--shell` 啟動 → 安裝更新包並「設為現行」→ 設定本機 `machine_setting.json` 並校正 → 正式啟動。

**重要**:Windows 內建的 `powershell`(5.1)的 `Set-Content -Encoding UTF8` 會寫 BOM,而 `JSON.parse` 遇 BOM 會失敗(本機以 node 驗證:`Unexpected token '﻿'`),啟動器會判定 launcher.json 損壞並全部用預設 —— 三個路徑都不見(陷阱 #4)。

沒有測試配方隨包,全新安裝目前無法端到端證明(`INSTALL.md.in`、`data_minimal.list`)。

### 14.2 既有機器:更新

1. 把 `update_<ver>_win.zip`(與/或 `_delta.zip`)放進機台的更新來源(機群:同步資料夾 `X2Updates/INSP/`),改 `release.json` 指向它。
2. 機台下次啟動時(`checkUpdates` 開)跳出詢問 → 「安裝」= 安裝 + postinstall + 設為現行 → **按「啟動」**(新版生效,啟動器 JS 在**下一次啟動器**啟動生效)。
3. 或:三連點/`--shell` → 更新來源表「安裝」→ 版本表「設為現行」(這條路**不跑 postinstall**,啟動器 JS 不會更新)。
4. Electron binary 本身的更新只能重跑 `install.ps1`(`install.ps1` 對已有 data 的機器是安全的)。

選包(`HANDOVER_2026-12-08.md:114-116`):已有 2.0.x 的啟動器 → delta;啟動器但別的 generation → full;沒有啟動器 → dist。

---

## 15. 陷阱 / 不要被誤導

1. **app UI 的更新提示實際上已經死了。** `UpdateNotice.jsx` 的 `usable()` 要求 `r.pending === null || typeof r.pending === 'string'`(`UI/WebUI/src/component/UpdateNotice.jsx:31-34`),但 `launcher:updateCheck` 的回傳物件沒有 `pending`(`main.js:740` 算了卻沒放進 `main.js:741-755` 的回傳;commit `804dfda1` 移除)。`undefined` 不通過 → 元件 log「unexpected reply -- disabling」並永久停用。操作員在 app 畫面**永遠不會**看到「有新版本」。
2. **「設為現行」與更新來源表的「安裝」不跑 postinstall。** `selectVersion` → `setCurrent` 直接寫指標(`main.js:663-673`);`installFromSource` 只安裝(`main.js:871-888`)。所以用這條路切到一個帶 `launcher/` 的版本,**啟動器 JS 不會被更新**,也沒有任何失敗紀錄。只有詢問 modal 的「安裝」(經 `retrySetup`)與 `updateApply` 會跑。`install.ps1` 印的步驟 2 與 `INSTALL.md` 的「要按設為現行才會切換」正好引導到這條路(對全新機器影響小,因為 dist 的啟動器本來就是同一份 JS —— 前提是 `export_v2/launcher` 是新的)。
3. **詢問 modal 按「安裝」後,core 不會自己啟動。** 「稍後再說」會 `startIfHeld()`,「安裝」不會(`shell/shell.js:586-610`)。一台開機時有更新在等、操作員按了安裝的機器,會停在第一頁直到有人按「啟動」。
4. **`install.ps1` 在 Windows PowerShell 5.1 下寫出帶 BOM 的 launcher.json**(`install.ps1:125`),啟動器 `JSON.parse` 失敗 → `loadError` + 全部預設(`src/config.js:176-181`),appRoot 變 `<userData>/apps`、workingDir/updateSource 為 null。PowerShell 7 的 UTF8 不帶 BOM。實機是否用 5.1 執行**未驗證**,但 `INSTALL.md` 的指令是 `powershell`(=5.1)。
5. **`pack`/`release` 的輸出在 `X2Updates/`,機台看的是 `X2Updates/INSP/`。** `release.json` 也不會自動更新。忘了搬,機台就看不到新版(`dev.sh:276`、HANDOVER_2026-12-03 §5)。
6. **詢問挑包看版本號不看 `release.json.file`。** full 與 delta 從檔名解析出同一個版本;`updateOffer` 與 `updateCheck.available` 用 `find(p => p.version === wanted)` 取**排序後第一個**(`main.js:752-753, 1080`)。目前 NTFS 列舉順序讓 full(`…_win.zip`)排在 delta(`…_win_delta.zip`)前面,所以實際挑到 full —— 依賴的是檔名排序,不是 `release.json.file`。`wanted` 標籤則正確用了 `file`(`src/updater.js:710`)。
7. **工具沒有序列埠掃描 fallback。** `machine_setting.json` 沒有 `port_from` 指的值就拒絕燒錄(`main.js:938-946`)。全新機器(還沒有 machine_setting.json)無法用啟動器燒板子,只能用 zip 裡的 `flash.bat`(它會自動找唯一的 COM 埠)。
8. **工具執行完 core 不一定會起來。** 只有「原本在跑」才重啟;而工具只能在 shell 狀態執行,那時 core 通常已停(§11.4)。若真的重啟了,`startCore()` 會把視窗交給 app UI,工具結果橫幅隨之消失。
9. **`crashTest` 不需要三連點確認**,只要在 shell 狀態 + 一次 `window.confirm`(`main.js:543-551`、`shell/shell.js:868-875`)。它會停掉正在跑的 core 並以崩潰模式重啟。
10. **`launcher:updateApply` 沒有任何守衛**(無 shell、無鎖,`main.js:758-799`):任何載入 preload 的頁面(包括 app UI)都能安裝並切換版本,繞過三連點確認。目前 WebUI 沒有呼叫它(`UpdateNotice.jsx:45-47` 說刻意不用),但介面仍在 preload(`preload.js:41`)。
11. **日誌不會被清理。** `run-*.log` 每次啟動一個,`launcher.log`、`webui_console.log`、`launcher-boot.log` 只增不減;`crash-bundle-*.zip` 也留在 logs 裡。
12. **路徑危險警告只是 log 紅字,不擋啟動**(`shell/shell.js:821-823`)。真正的保護是 prune 不刪無效目錄。但**有效版本**以外的東西若恰好有 `info.json` + `scripts/boot.js`,仍會被當版本處理。
13. **`assemble` 會覆寫 bench 的 `current.json`**,而且沒有 `previous`(`dev.sh:858-859`)—— 發布就是切換這台 bench 的版本。`dist` 預設不建置正是為了不 `rm -rf` 正在跑的版本目錄。
14. **`dist` 的啟動器 = `export_v2/launcher` 現在的內容。** `./dev.sh up` / `launcher` 會把工作樹的 `UI/Launcher` JS(含未 commit 的修改)直接複製進去(`dev.sh:212-224, 1305`);沒有 `--build` 的 `dist` 就把它原樣送出。若 bench 上的 postinstall 曾執行,`launcher_backups/` 也會在 `Xception INSP-win32-x64/` 裡,被 `cp -r "$lnk"/*` 一起帶走(本 bench 目前沒有該資料夾)。
15. **`--with-launcher` 會把 `UI/Launcher/tools/` 全部帶上機**(soak.mjs、heap_who.mjs 等測試腳本,`postinstall_launcher.js:41`、`dev.sh:313-315`)。
16. **`fw_bundle` 在韌體目錄 dirty 時產出 `fw_<board>_<sha>-dirty.zip`**(`dev.sh:576, 624`);`dist` 重建 tools.json 的 regex 要求 12 位 hex 緊接 `.zip`(`dev.sh:1092`),dirty 包會被複製但**不會**列進 tools.json(啟動器看得到 zip 但不當工具,也不當更新包 —— `scanSource` 會把它當成更新包列出,因為它不在 tools.json)。
17. **`pack <ver>` 打包的是 `current.json` 指的目錄**,不是名為 `<ver>` 的目錄(`dev.sh:23, 275, 326`)。
18. **版本表的「重新安裝」不能覆蓋目前選定的版本**(`src/updater.js:447-451`)—— 要先選別的版本。
19. **`scripts/info.json` 是遺物**:內容 `2.0.0-rc2`,只被舊的 `scripts/build_export.sh` 讀(`scripts/build_export.sh:70, 109`);現行 `assemble` 自己產生 info.json。`dev.sh` 的 VERSION fallback 也是 `2.0.0-rc2`。
20. **`UI/Launcher/package.json` 的 `npm run package` 不是正式打包路徑**:輸出到 `UI/Launcher/release-builds/`,沒有 copyright/CompanyName 參數。正式路徑是 `./dev.sh launcher_build`。
21. **一次只能有一個啟動器**(single instance lock);`dev.sh up` 的 `stop_launcher_quiet` 會 `Stop-Process -Force` 所有名稱含 `Xception` 或 `visSele` 的行程(`dev.sh:1276-1283`)—— 不經過優雅停止。

---

## 16. 過時聲明

| 文件 | 聲明 | 程式碼現況 |
|---|---|---|
| `main.js:925-928`(註解) | 「The scan stays as the fallback for the case the setting cannot cover」 | `main.js:938-946` 沒有掃描,取不到就拒絕。 |
| `src/boot.js:18-19`(註解) | 啟動器負責「the log ring and its rotation」 | 只有每檔 8 MB 上限(`src/supervisor.js:46-47, 124-130`),沒有輪替或清理。 |
| `src/updater.js:691-692`(註解) | 套件命名 `update_1.1.104_win.zip`「written by scripts/build_export.sh」 | 現在由 `dev.sh pack` 寫;build_export.sh 是 8 月的遺物。 |
| `preload.js:65` | `onUpdateOffer` 事件 | 主行程不再送 `launcher:updateOffer` 事件(`main.js:1113-1115`)。 |
| `scripts/build_export.sh:24-30` | appRoot 裡不是版本的資料夾會被啟動器 prune 刪掉 | `prune()` 只刪有效版本,其他列為 foreign 不動(`src/apps.js:352-366, 393`)。 |
| `docs/LAUNCHER_REDESIGN_2026-08-23.md` §4 | `current.json` 為 `{"version":"1.1.103"}` | 現為 `{version, previous, selectedAt}`(`src/apps.js:149-153`);另有 `last_good.json`、`update_state.json`、`tools/`、`.replaced/`。 |
| 同上 §5 | 「保留最近 3 版」 | 另外無條件保護 last_good 與 previous(`src/apps.js:387-398`)。 |
| 同上 §9 | 包在 `export_v2/update_<version>_win.zip`;「`.debug` **有**包(約 31 MB)」;scripts/ 只有 boot.js | 包在 `X2Updates/`;`.debug` 與 `.map` 不進 Core/WebUI,只以加密形式在 `symbols/`(`dev.sh:791-815`);`--with-launcher` 時 scripts/ 還有 postinstall.js。 |
| `InspectionCore/docs/HANDOVER_2026-12-03.md:236` | `release` = 「launcher + core + app + data + full package」 | `4f263382` 起 release 不跑 `launcher_build`(`dev.sh:918-927`)。 |
| `InspectionCore/docs/HANDOVER_2026-12-03.md:244-245` 與 memory「Low-parallel builds」 | 「Always `-j 2` on this bench」 | `dev.sh:54-63` 預設 `-j 1`,並記錄 -j2 也被 OOM 殺過、-j1 較快。 |
| `InspectionCore/docs/HANDOVER_2026-12-08b.md:113-116` | 崩潰包 = run log + 最近 3 個 minidump + info.json | 另外還有最近 3 個 `.dump` 文字堆疊(`main.js:591-598`)。 |
| `dev.sh` help | `pack … a VERIFIED update package into X2Updates`(未提 INSP/);未列 `symbols_decrypt` | 與程式一致但不完整:機台看 `INSP/`;`symbols_decrypt` 存在於 dispatcher(`dev.sh:1521`)。 |
| `dev.sh:1516` dispatcher | assemble「usually 5s」 | help 寫 ~90s。兩者不一致(實際時間**未驗證**)。 |
| `scripts/dist/INSTALL.md.in:76-77` | 「啟動器自己的 JavaScript 也在包裡,會在下一次啟動生效」 | 只在走 postinstall 的路徑上成立(陷阱 #2)。 |
| `tool.json` note(`dev.sh:563`) | 「會先停掉檢測核心…燒完再啟動」 | 只在 core 原本在跑時才停/再啟動(陷阱 #8)。 |

---

## 17. 未驗證清單

- 機台實際以 Windows PowerShell 5.1 或 7 執行 `install.ps1`(決定陷阱 #4 是否會發生)。
- `X2Updates/` 下 `launcher_patch/`、`logs/`、`visSele_2.0.0-rc15_win.zip` 的用途與是否仍有機台參考它們。
- Electron 的 `userData` 由 `productName` 決定:以本 bench 實際存在的 `%APPDATA%\Xception INSP\launcher.json` 間接證實,未在其他機器確認。
- `scanSource` 的套件順序在其他檔案系統/同步工具下是否仍讓 full 排在 delta 前(陷阱 #6)。
- `assemble` 的實際耗時(help ~90s vs dispatcher 5s)。
- `Compress-Archive` 對含 `[` `]` 的路徑(被當萬用字元)的行為,collectCrash 未特別處理。
- 本文沒有執行任何建置、打包或啟動器;所有流程描述均來自讀碼。
