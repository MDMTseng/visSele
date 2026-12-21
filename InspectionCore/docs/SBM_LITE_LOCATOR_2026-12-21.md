# SBM lite 定位器

`shape_based` 路徑的另一個「找位置」方式,演算法來自 `licheerv-vision` 的 `feat/sbmlite-lsq`
(粗 LINE-2D → ESP 邊緣圖核對 → 卡尺精修 → 最小平方)。**預設關閉**,每個配方自己選。

## 用法
- 工作室 →「參數」→「定位方式」。def 欄位 `featureSet[0].shape_locator: "lite"`;沒有 = 標準 SBM。
- `shape_lite_max_results`(預設 5):一張最多幾顆。
- 每次載入都從參考影像(`_ref_image_path` / `<配方>.png`)教,約 1 秒,最近 4 個留在快取。
- 不能用時(沒圖、沒 `def_image_reg`、沒範圍、建置沒有 submodule)改跑標準 SBM,報告 `locate.code = "lite_off"`,檢測畫面有提示。
- `shape_match_scale`、`shape_nms_angle`、`roi_refine_points` 對它無效。

## 程式
| 檔案 | 內容 |
|---|---|
| `contrib/licheerv-vision` | submodule。**私有 repo**;本 repo 是公開的,所以只引用、不複製原始碼。沒有它就編 `LiteLocator_stub.cpp` |
| `contrib/sbmlite_glue/LiteLocator.cpp` | 接合層:教、找、核對。輸出沿用 `sbm::ShapeMatcher` 的座標與角度慣例 |
| `FeatureManager_sig360_circle_line.cpp` | `trainLiteLocator` / `buildLiteLocator`;`FeatureMatching_shape` 把結果轉成 `sbm::MatchResult`,之後的流程不變 |

## 接合層做的事(都是實測逼出來的)
1. **極性從外框讀,不從範圍讀。** 範圍貼著零件時,sbm-lite 會把暗件判成亮件。sig360 輪廓也常偏 10–20 px,當遮罩會切掉鐵線。只有定位 ROI / 排除區才當遮罩。
2. **不相信第一個答案。** 用 160 個邊緣點重新核對最後位置(符合比例、平均距離)。引擎自己的 cost 分不出 20 px 的偏差。
3. **不吻合就在附近再找**(±28 px、±5°,邊緣距離圖),再不行用一半的縮小倍率重找一次。
4. **相近的候選也核對**:正反面、180°、同一張的其他件。
5. **符合比例不到 60% 不回報。** 1230 張裡,對的都 ≥ 86%,錯的都 ≤ 75%。

## 結果(246 個現場配方 × 5 張,真正的 core)
| | 標準 SBM | SBM lite |
|---|---|---|
| 沒回報任何件 | 29 張 | 30 張(都是被「方向必要」量測擋下) |
| 件換位置後 OK/NG 會跳的項目 | 49 | 26 |
| 同一件量測差異 | 基準 | 中位數 0.00025,p95 0.014 |
| 找位置(2 執行緒,20 個品名,i5-8250U) | 12.9 / p95 19.5 ms | 9.9 / p95 37.6 ms |
| 整張檢測 | 22.9 ms | 24.1 ms |

**整張檢測沒有變快**;好處是準和穩。221 個品名完全一致,25 個有差異:
- 正反面或 180°(11):ok37 ok38 ok54 ok55 ok63 ok67 ok83 ok89 ok99 ok133 ok170。其中 ok37、ok38、ok63、ok67、ok89(以及 ok221)連配方自己的圖,標準 SBM 都報背面、lite 報正面。
- 量測值(8):ok27 ok35 ok93 ok118 ok121 ok125 ok162 ok245。
- 公差邊緣(3):ok18 ok152 ok225。少報 / 多報(3):ok128、ok221 / ok95。
- 標準 SBM 一張報 2–7 顆的品名,看過的 6 個圖上都只有一顆,多的是刮痕或載台邊緣。

圖是配方自己的參考影像加旋轉(±9°)和位移,**不是重拍的件**,也沒有真實變形。上線前要用實際的件確認。

## 重跑
```
# 兩個 core:INSP_ALLOW_MULTI_CLIENT=1 INSP_SHAPE_NOCROP=1,一個 SHAPE_LOCATOR=sbm、一個 lite
cd UI/WebUI/tools/webctl
node locator_ab.mjs 4091 4092            # --serial 才能看耗時;不要設 FORCE_BMP_CAROUSEL,它會吃 CPU
node locator_ab_sum.mjs _locator_ab.json
```
其他開關:`SHAPE_LOCATOR=lite|sbm`(蓋過 def)、`SHAPE_LITE_DUMP=<dir>`(倒出教的範圍)、`LITE_*`(引擎參數)。

## 找位置變快(2026-12-21,同日第二次修改)

慢的不是整張粗找(每張 5–7 ms),是核對其他方向:正反面或 180° 很像的件要逐一比對。

- 第一個答案核對不過時,先看過每個候選再細修最像的,不再先補救第一個。
- 附近搜尋一步正好是邊緣圖一格,每個點一次加上整個視窗;原本每次要到 5 ms。
- 邊緣圖一次建到涵蓋所有候選,不再一張重建兩三次。

單獨測定位,244 個品名 x 5 張,2 執行緒,每張取 3 次最小:

| | 改之前 | 改之後 |
|---|---|---|
| 中位數 / p95 / p99 | 8.5 / 19.7 / 38.0 ms | 8.4 / 15.9 / 23.9 ms |
| 超過 20 / 30 / 50 ms | 57 / 26 / 4 張 | 25 / 7 / 2 張 |
| 原本最慢的 61 張平均 | 32.1 ms | 21.7 ms |

經主程式 246 個品名 1230 張:件數、正反面、角度、OK/NG、量測值全部不變(差 0)。
剩下最慢的是 ok56(80–90 ms):最好的答案分數也到不了 kGood,所有起點都會試完。
試過「95 % 邊緣點都在就提早結束」,ok89、ok99 會判錯方向,不能用。
實際時間:定位量測一輪約 1.5 分鐘;主程式比對每組約 2.5 分鐘。
