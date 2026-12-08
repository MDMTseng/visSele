# 0xC0000094 — 相機層除以零,停機時發生

**狀態:已修正(`9c4298434eff`),但無法用重現來驗證。**

一台產線機器(SLID007)的核心在跑了 161.5 秒後以 `3221225620` 結束,也就是
`0xC0000094` = `STATUS_INTEGER_DIVIDE_BY_ZERO`。現場回報:**設定波檢的停機功能、
關閉時發生,而且已經存在一段時間。**

事後在同一台機器上照同樣步驟**試過,重現不了**。

---

## 為什麼這份報告存在

重現不了,所以沒有第二次機會。唯一的物證是那份 minidump,而**它的位址只對得上
產生它的那一個 build** —— 換一版、重編一次,同樣的檔案就再也解不出同樣的行號。

所以結論寫在這裡,不是寫在那個檔案裡。

## 證據

```
dump      InspectionCore/Core0_1/data/sync/DEV/crashdump/
          insp_crash_9520_20261208_132442.dmp        (30 MB)
符號       export_v2/app/2.0.0-rc19/Core/visSele.exe.debug
版本       2.0.0-rc19,commit a03227542d82
```

minidump 的 ExceptionStream:

```
thread id      13256
exception code 0xC0000094
exception addr 0x00007FF7CF0CAB7F
```

ModuleListStream 給出 `visSele.exe` 的載入基底 `0x00007FF7CF000000`,所以
RVA = `0xCAB7F`,MinGW 的 PE ImageBase 是 `0x140000000`,對應的 VA = `0x1400CAB7F`。
`addr2line -f -C -i` 對 rc19 的 `.debug`:

```
CameraLayer_HikRobot_Camera::leastSatiValue(int, _MVCC_INTVALUE_EX_T)
    CameraLayer_HikRobot_Camera.hpp:216
CameraLayer_HikRobot_Camera::SetIntValue_w_Check(char const*, long long)
    CameraLayer_HikRobot_Camera.hpp:153
CameraLayer_HikRobot_Camera::TriggerMode(int)
    CameraLayer_HikRobot_Camera.cpp:989  (inline 自 951)
```

## 原因

```c
int SetIntValue_w_Check(const char *strKey, int64_t target)
{
  MVCC_INTVALUE_EX intValInfo = {0};
  int ret = GetIntValue(strKey, &intValInfo);   // ret 算出來,從未被讀
  int value = leastSatiValue(target, intValInfo);
  return SetIntValue(strKey, value);
}

static int leastSatiValue(int target, MVCC_INTVALUE_EX range)
{
  if(range.nMin!=range.nMax && range.nMax!=0)   // 全 0 時 nMin==nMax,整段跳過
  { ... }
  int value = range.nMin + ((target - range.nMin) / range.nInc) * range.nInc;
}                                                              // ↑ ÷ 0
```

兩個缺陷,而且**各自獨立成立**,不需要 dump 也看得出來:

1. **回傳碼被丟棄。** `MV_CC_GetIntValueEx` 失敗時 `intValInfo` 維持 `{0}`,
   於是每個欄位都是假的:範圍 0..0、步進 0。
2. **守門檢查了 `nMin` 和 `nMax`,唯獨沒檢查 `nInc`** —— 而 `nInc` 是下一行的除數。

**為什麼是停機時:** `TriggerMode()` 在停止檢測的路徑上被呼叫,而相機此時正在被關閉、
已經不回答查詢。那個窗口很窄,而且寬度隨當下時序變動 —— 這解釋了為什麼它存在很久、
只在特定操作出現、而且照同樣步驟做常常沒事。

## 修正

- `SetIntValue_w_Check` 檢查 `ret`,讀不到就記一行 LOGW 並返回,不寫入。
  讀失敗還硬寫比崩潰更糟:那等於拿一個相機從未回報過的範圍算出來的數字去設定它。
- `leastSatiValue` 把 `nInc <= 0` 夾成 1。granularity 為 0 的語意就是「沒有
  granularity」,也就是步進 1 —— 這也正是相機對連續值會回報的東西。

**這個改動不可能讓原本能運作的路徑退化。** 修正前,讀取失敗**必然**導致
`nInc == 0`、**必然**除零,所以不存在「讀失敗但寫入成功」的情況。新的提早返回
取代的只有崩潰,不會取代任何成功。

## 還沒被證明的事

**沒有人看過這個修正阻止了這次崩潰**,因為沒有人能再製造一次。上面那段論證是
程式碼層面的,不是實測。如果 `0xC0000094` 再次出現,第一件事是確認堆疊**不是**
這三行 —— 若是,那表示 `ret == MV_OK` 但 `nInc` 仍為 0,那是另一個故事。

## 下次怎麼解一份 dump

```sh
# 1. 從 minidump 取出 exception code / address 和 visSele.exe 的載入基底
#    (InspectionCore/tools/symbolicate_dump.py 內的 minidump_module_base 就是在做這件事)
# 2. VA = 0x140000000 + (fault_addr - module_base)
# 3. 用 **產生那份 dump 的那一版** 的 .debug:
/c/msys64/mingw64/bin/addr2line.exe -f -C -i \
    -e export_v2/app/<版本>/Core/visSele.exe.debug 0x<VA>
```

第 3 步的版本必須對。用錯版本不會報錯,只會給出**看起來合理但錯誤**的行號。

dump 寫在 `$INSP_LOG_DIR\crashlog\`(工作目錄底下),建不出該目錄時退回工作目錄根部。
這台機器上它被收集到 `data/sync/DEV/crashdump/`。

> 整數除以零是正常的 SEH 例外,所以處理器攔得到。heap corruption(`0xC0000374`)
> 不是 —— 那個會繞過處理器,只有 WER LocalDumps 抓得到。見
> `heap-corruption-bypasses-minidump`。
