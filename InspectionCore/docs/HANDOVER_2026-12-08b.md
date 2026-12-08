# Handover — visSele, 2026-12-08 (下午)

接續 `HANDOVER_2026-12-08.md`(上午:SLID 機群判斷、`dist`)。那份仍然有效,
這份是下午在現場回報驅動下發生的事。

**出貨的是 `2.0.0-rc22` + SLID 韌體 `r27`。** 中間的 rc15–rc21 都是過程,
rc21 刻意沒有上架(包在 `X2Updates/` 根目錄,不在 `INSP/`)。

---

## 1. 今天抓到的四個 bug,以及各自是怎麼被逼出來的

這四個都不是「想到要檢查」才找到的,每一個都有一個具體的觸發事件。

### 1.1 `Cam_Trigger` 寫到序列埠的 TX 腳

```c
digitalWrite(O_CameraPin_ON, !O_CameraPin_ON);   // 極性旗標,不是腳位編號
```

`O_CameraPin_ON` 是 `bool`,值 1 —— 所以三次寫入全部打在 **GPIO 1 = U0TXD**,
也就是這道指令自己進來的那條線。相機從來沒被觸發過,而且在失敗的同時干擾通訊。
生產路徑一直是對的,只有手動觸發這條錯,**這大概就是那顆按鈕當初被註解掉而不是
被修好的原因**。

> 怎麼被發現的:要把那顆按鈕接上去,所以去讀它會呼叫什麼。

### 1.2 五個設定「設得進去、讀不回來」

`setMachineSetup` 一直收 `O_*_PIN` 和 `I_gate1Pin_MODE`,`genMachineSetup` 一個都
不回報。腳位可以設,但設完無法確認它到底是多少。

> 怎麼被發現的:要在 UI 顯示腳位。

### 1.3 `machineSetup` 永遠不會 publish —— **今天最有價值的一個**

```js
this.machineSetup = uinspFlatten(ret);        // 先存
this.machineSetupUpdate(this.machineSetup, true);
```

而 `machineSetupUpdate` 用 `JSON.stringify(next) !== JSON.stringify(this.machineSetup)`
決定要不要 publish —— `next` **就是** `this.machineSetup`,自己跟自己比,永遠相等。

**所以每一次 `get_setup` 的回覆都被正確讀進來、然後從來沒有送到畫面上。**
面板顯示的一直是最後一次 publish 的東西:連線時載入的主機設定檔。

這在舊韌體下**完全無法察覺**,因為板子回的 key 和檔案裡的 key 一模一樣,兩份文件
長得完全相同。是韌體開始回報檔案裡沒有的欄位(腳位),它才現形 —— 而且現形的
方式是一個「不可能」的畫面:**同一次回覆,極性顯示了、腳位沒有**。

> 怎麼被發現的:操作員燒了會回報新欄位的韌體,然後說「還是顯示舊韌體」。
> 我第一次的判斷(檔案與板子回覆在競爭)方向對、原因錯,那個修正無效 ——
> 多問的那一次,答案一樣沒被 publish。

### 1.4 開機亮燈三秒,連相機觸發一起拉高

`setup()` 結尾 `digitalWrite(O_BackLight,1); digitalWrite(O_CameraPin,1); delay(3000);`
—— 用字面 `1`/`0`,不看極性旗標。在低有效的機器上語意是反的:開機先關三秒,
然後把兩個都打開並留著。`delay(3000)` 還在 UART 已開的情況下卡住 `loop()`。

> 怎麼被發現的:操作員問「未設定的腳位是不是高阻抗?」

---

## 2. 相機層的除以零 — 另有專文

`0xC0000094`,產線機器,跑 161 秒後死,**重現不了**。
完整分析見 **`REPORT_2026-12-08_camera_divide_by_zero.md`**,包含堆疊、rebase 算法、
以及「用錯版本的 addr2line 不會報錯」的實證。

跟今天的更新**無關** —— rc17→rc19 之間核心原始碼一行都沒動,比對過。

---

## 3. 符號策略:加密隨包出貨

**決定:符號跟著 build 走,加密。** 理由是操作員提的,比我原本的好:

1. 公司這台 bench 不會永遠留著每一版的符號
2. checkout 重建**不會**產生相同的符號(工具鏈會動、ccache 影響編譯、建置路徑
   被編進 debug info)

兩者都是「失去 dump 唯一能對應的那個二進位檔」的途徑,而且失去得很安靜。

> 實證:rc21 的符號解 rc19 的故障位址,答出 `registerLineEvents()` / `cpp:836`,
> 正確答案是 `leastSatiValue()` / `hpp:216`。**沒有錯誤、沒有警告。**

做法:`gzip` 再 `openssl enc -aes-256-cbc`,**順序很重要** —— 密文不可壓縮,
先加密再打包會讓每個 delta 從 5.5 MB 變成 21.5 MB。現在是 5.6 MB,跟明文時一樣。

**鑰匙在 repo 裡**(`scripts/dist/symbols.key`),理由寫在
`scripts/dist/README.symbols.md`:威脅模型是拿到產線機器的人,不是拿到私有 repo
的人(後者已經有原始碼)。放 repo 外會有操作員剛指出的那個問題的加強版 ——
**一次重灌,所有已出貨的符號永久無法解開**。

解開:`./dev.sh symbols_decrypt <版本>`。往返驗過,sha256 與原檔相同。

> **這代表 repo 讀取權 = 符號讀取權。** 如果之後 repo 要給外部協力廠商,
> 這個權衡要重新評估。換鑰匙前要先把舊鑰匙能解的東西解完。

---

## 4. 一份崩潰資料怎麼拿到

**證據不會自己回來。** 今天那份 dump 是操作員手動複製到共用資料夾的 ——
我一度以為是同步自動帶回來的,那是錯的,而那個錯誤的事實正是我用來反對
「符號隨包出貨」的主要理由。

rc22 之後的流程:

```
運算核心面板 → 崩潰測試(兩次確認,第二次要打字) → 核心當掉
啟動器畫面 → 收集崩潰資料(打包) → 一個 zip
     run log + 最近 3 個 minidump + 該版 info.json
```

`info.json` 是刻意放進去的:dump 的檔名會報 build hash,而那個檔案是唯一能說出
那個 hash 屬於哪一個 release 的東西 —— 也就是該解哪一包符號。

崩潰測試走的是 `visSele --crash-test` 同一個觸發器,所以堆疊是真的 in-tree 位置。
核心端要求確認字串 `CRASH-ME`,**這是防 socket 不是防操作員**:4090 綁
INADDR_ANY、handshake 沒有 Origin 檢查,操作員碰巧造訪的網頁都能送指令。

**沒有回應才是成功**:核心在指令中途死掉,session 永遠不會 ACK。真的收到 ACK
代表核心太舊、不認得這個指令。

---

## 5. TODO

1. **rc22 + 燒 r27 推完剩下的 SLID 機器**,第一台跑滿一個班再推其餘。
2. **確認 r27 的開機行為** —— 它動到開機時序和輸出驅動,比先前幾版更該先驗:
   開機不亮燈、面板顯示 `r27`、腳位顯示 33/32/25/17。
3. **`0xC0000094` 若再出現**,第一件事是確認堆疊**不是**
   `leastSatiValue`/`SetIntValue_w_Check`/`TriggerMode` 那三行。若還是,代表
   `ret == MV_OK` 而 `nInc` 仍為 0,那是另一個故事。
4. 備用輸出腳(GPIO 26)**還沒有在真的壞掉時被用過**。換腳的程式路徑是新的。
5. `check_cfg_keys.py` 的 20 個 key 漂移,仍未處理。
6. `data_minimal.list` 還缺一份專門做來驗機的測試配方。

---

## 6. 不要被誤導

**rc15–rc21 是過程,不是可出貨的版本序列。** rc21 刻意沒上架。要追「某台機器
上是什麼」看它自己的 `info.json`,不要從版本號推測。

**`dirty: true` 的包不能從它自稱的 commit 重建。** 今天有兩次我在 release 跑
到一半改了工作區,第一次做出 dirty 的 rc16(已重做)。**release 在跑的時候不要
碰工作區。**

**SLID 板子沒有任何持久化。** `setMachineSetup` 寫的是 RAM 全域變數,整個
`Peripheral/slideInsp_ESP32/` 沒有 Preferences/EEPROM/NVS。每次斷電都回編譯預設,
靠主機連線時重推。所以燒錄對設定而言和一次斷電沒有差別。

**uInspESP32 不是這樣**,它有 NVS,那邊 FLASH.md 講的 NVS 坑不適用於 SLID。
