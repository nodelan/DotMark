# DotMark 第 1 週側邊面板驗收

側邊面板以 DotMark Chrome 擴充彈窗的原始 Stitch HTML 為基準。驗收時將同一組示例文字與封面載入隔離的 Chrome 設定檔，日夜畫面均以 390 × 884 比對。封面和示例收藏只用於測試。[Stitch 專案](https://stitch.google.com/projects/7647866805299044569)

| 區塊 | 左上座標 | 寬 × 高 |
| --- | --- | --- |
| 頂欄 | 12, 12 | 366 × 54 |
| 快速收藏卡 | 16, 82 | 358 × 169 |
| 滿版封面區 | 17, 83 | 356 × 124 |
| 搜尋框 | 16, 267 | 358 × 40 |
| 分類膠囊列 | 16, 323 | 358 × 28 |
| 收藏清單 | 16, 363 | 358 × 505 |
| 首張收藏卡 | 16, 363 | 358 × 112 |

原稿與實作的上述尺寸一致。320 × 600 測試版面可垂直捲動，沒有水平溢出。搜尋、分類、筆記、編輯、刪除及撤銷都以實際擴充功能測試。

Chrome 158 的工具列動作直接建立 `SIDE_PANEL`，並成功擷取當前頁面的封面。切換到另一個分頁後，同一個面板持續開啟，更新目前頁面並保留各頁獨立的筆記草稿。再次點擊工具列圖示可更新剛切換分頁的封面預覽。[Chrome 側邊面板 API](https://developer.chrome.com/docs/extensions/reference/api/sidePanel)

在同一個隔離設定檔將舊版更新到 0.1.1，透過 `chrome://extensions` 的重新載入按鈕驗證。擴充功能 ID 保持一致，既有收藏和筆記可由新版側邊面板讀回。

0.1.2 修正在側邊面板切換分頁後收藏時可能寫入空封面的問題。在 Chrome 158 原生面板中，對未授權網站點擊添加，確認 Chrome 的網站權限後可儲存並顯示封面。另以有筆記的舊收藏驗證，重新取得網站存取權後可在同一條目補上封面，收藏日期和筆記均保留。

新版也實測公開 GitHub 儲存庫和 YouTube 影片，兩個頁面的封面均可顯示並寫入收藏。[GitHub 樣本](https://github.com/GoogleChrome/chrome-extensions-samples) · [YouTube 樣本](https://www.youtube.com/watch?v=jNQXAC9IVRw) · [補抓前](../../.omx/state/stitch-sidepanel-cover/cover-legacy-empty.png) · [補抓後](../../.omx/state/stitch-sidepanel-cover/cover-recovery-after.png)

0.1.3 在 Chrome 158 原生側邊面板測試封面回查延遲 1.7 秒的網頁。從點擊「添加」到可從資料庫讀回收藏，0.1.2 約需 1.85 秒，0.1.3 約需 4 毫秒。實際封面約 1.82 秒後顯示在同一筆收藏，期間面板使用網站 Logo。也已驗證圖片網址回傳 404 時，預覽和收藏卡都會改用網站 Logo。[先顯示 Logo](../../.omx/state/stitch-sidepanel-logo/logo-first.png) · [補上封面](../../.omx/state/stitch-sidepanel-logo/logo-replaced.png) · [圖片失效時](../../.omx/state/stitch-sidepanel-logo/logo-broken-photo.png)

DotMark 標誌選單提供整窗收藏和外觀切換。全螢幕看板和 AI 生成在現行介面中呈停用狀態。

[原生側邊面板](../../.omx/state/stitch-sidepanel/native-side-panel.png) · [原稿淺色](../../.omx/state/stitch-popup/reference-popup.png) · [實作淺色](../../.omx/state/stitch-sidepanel/sidepanel-actual-light.png) · [原稿深色](../../.omx/state/stitch-popup/reference-popup-dark.png) · [實作深色](../../.omx/state/stitch-sidepanel/sidepanel-actual-dark.png) · [驗收紀錄](../../.omx/state/stitch-sidepanel/ralph-progress.json)

## 擴展彈窗 2

新版側邊面板使用「DotMark — Chrome 扩展弹窗2」畫板（`node_8fc795ed-3675-49cf-95fd-46079aef991b`）。在 390 × 884 下，頂欄、快速收藏、搜尋、分段切換、項目分類列、兩種清單和書籤樹縮排的 13 個量測框與畫板一致。320 × 421 下會縮小快速收藏與項目卡片，保留可捲動的清單。[Stitch 專案](https://stitch.google.com/projects/7647866805299044569) · [版面量測資料](../../.omx/state/stitch-sidepanel-v2/actual-geometry.json)

以隔離的 Chrome 158 設定檔驗證原生側欄、選擇性書籤授權與撤銷、資料夾展開與搜尋、書籤新增／重新命名／移除後的即時更新，以及開啟包含段落定位的書籤。切換至書籤視圖再返回筆記時，筆記草稿仍在。排序、自訂順序與已儲存筆記可在重新載入後讀回。Chrome 與 Edge 均通過建置，瀏覽器互動驗收在 Chrome 進行。

[看板淺色](../../.omx/state/stitch-sidepanel-v2/actual-boards-light.png) · [看板深色](../../.omx/state/stitch-sidepanel-v2/actual-boards-dark.png) · [書籤淺色](../../.omx/state/stitch-sidepanel-v2/actual-bookmarks-light.png) · [書籤深色](../../.omx/state/stitch-sidepanel-v2/actual-bookmarks-dark.png) · [低視窗高度](../../.omx/state/stitch-sidepanel-v2/actual-bookmarks-short.png)
