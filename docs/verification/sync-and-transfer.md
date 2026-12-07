# 書籤同步與匯入匯出驗收

## 0.1.26 Obsidian 實時異步同步、單根索引與新版書籤同步驗收

- 驗證環境：macOS ego-lite（Chromium `158.0.0.0`），沿用既有設定檔 `Profile 2`、未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.25 → 0.1.26`。升級後本機 IndexedDB 資料完整保留（`projects: 3`、`items: 9`、`notes: 1`）。
- **全屏看板左側選單更名**：核對 `board.html` 左側檢視切換器顯示「看板」與「收藏夾」（英文為 `Boards` / `Favorites`），原有專案列表與卡片資料不變。
- **設定頁「書籤同步」重做與刪除「收藏夾同步」**：
  - 核對「設定 → 收藏夾」僅保留「書籤同步」與「匯入 / 匯出」兩張卡片，「收藏夾同步」待啟用卡片已移除。
  - 「書籤同步」直接比對 DotMark 內建本機收藏夾備份檔與瀏覽器原生書籤樹（`書籤列 · 其他書籤 · 行動版書籤`），不再綁定 `其他書籤 / DotMark` 子目錄。點擊「預覽差異」於唯讀模式下準確列出瀏覽器既有原生書籤（`↓1257 拉取 · ↑0 推送 · ~6 更新 · 0 無變化`），且完全不包含項目看板卡片；預覽面板右上角關閉鍵維持圓形 `×` 圖示按鈕。
- **Obsidian 樹狀目錄、單根索引與多客戶端異步鎖**：
  - 開啟「資料管理 → 同步方式 → Obsidian」，核對實時異步同步說明、單根 `Index.md` 索引與 `obsidian://new?...file=DotMark%2FIndex` URI 正確。
  - `tests/obsidian-export.test.ts` 以記憶體 `FileSystemDirectoryHandle` 覆蓋：新增空白看板立即建目錄並進入唯一根目錄 `Index.md`（根目錄不再散落各專案 `.md`）、專案／網頁／筆記異動觸發實時異步同步（`trackScroll` 不觸發）、多客戶端並發透過獨立聲明檔 `.dotmark-lock-<clientId>` + 穩定視窗復核完全串行寫入（同檔並發寫入數恆為 1）與過期鎖回收。原生 `showDirectoryPicker` 手動點選與 Edge 原生互動待後續真機補驗。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 20 個測試檔共 173 項測試全數通過；已產出 `.output/dotmark-0.1.26-chrome.zip` 與 `.output/dotmark-0.1.26-edge.zip`。

## 0.1.25 ego-lite 原位升級與 8 項體驗／同步重構驗收

- 驗證環境：macOS ego-lite（Chromium `158.0.0.0`），既有設定檔 `Profile 2`，沿用未封裝路徑與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.24 → 0.1.25`。升級後本機 IndexedDB 資料保留完整（`projects: 3`、`items: 7`、`notes: 1`）。
- **全屏看板卡片資料夾徽章 & 全屏開啟側欄**：開啟 `board.html` 核對 6 張卡片中 4 張已歸類卡片（`DotMark项目`、`AI`、`Stitch`）左上角均顯示 Liquid Glass 資料夾徽章，2 張未整理卡片不顯示；`chrome.sidePanel.getOptions({ tabId })` 回傳 `{ enabled: true, path: 'sidepanel.html' }`，確認全屏看板分頁維持側邊欄可開啟狀態。
- **設定頁匯入／匯出拆分與關閉圖示統一**：核對「設定 → 收藏夾 → 匯入 / 匯出」僅保留「瀏覽器書籤（HTML）」與「項目看板（含 Markdown 筆記）」兩項，書籤不再顯示 JSON 按鈕；瀏覽器書籤目標目錄彈窗、同步方式彈窗與差異預覽面板關閉按鈕皆為圓形 `×` 圖示按鈕（`aria-label="关闭"`）。
- **獨立備份與 Obsidian 筆記歸檔**：
  - 匯出瀏覽器書籤 HTML（`dotmark-bookmarks-2026-12-07.html`，含 1,258 條真實瀏覽器書籤且不含本機筆記）。
  - 匯出項目看板 `.dotmark.json` v2（`dotmark-boards-2026-12-07.dotmark.json`，`version: 2`，含 3 個專案、6 條收藏與 1 篇 Markdown 筆記，不含 `scrollY` 與 `localSecrets`）。
  - 匯出 Obsidian `.zip`（`dotmark-obsidian-2026-12-07.zip`，8,048 B，合法 `PK\x03\x04` 標頭，含 `has_note: true` 與使用者真實 Markdown 筆記內容，共 10 個 Markdown 檔）。
- **快捷鍵／閉欄收藏提示**：`tests/save-toast.test.ts`（9 項）與 `tests/board-tab.test.ts`（16 項）完整覆蓋按需 Shadow DOM 浮層提示、中英文、主題、自動消失、`×` 關閉與不可注入分頁徽章兜底。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 20 個測試檔共 171 項測試全部通過；已產出 `.output/dotmark-0.1.25-chrome.zip` 與 `.output/dotmark-0.1.25-edge.zip`。實體快捷鍵觸發浮層與 Edge 原生行為待後續真機補驗。

## 0.1.24 ego-lite 原生擴充原位升級與全流程驗收

- 驗證環境：macOS ego-lite（Chromium `158.0.0.0`），既有設定檔 `Profile 2`，沿用既有未封裝載入路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn`。
- **原位升級資料保留**：從 `0.1.23` 原地更新並重新載入 `0.1.24` 後，擴充 ID 不變，本機 IndexedDB 資料逐項保留（`projects: 2`、`items: 4`、`notes: 1`）。
- **瀏覽器書籤託管同步**：
  - 於設定頁開啟目標目錄彈窗，指定臨時託管資料夾 `其他書籤 / DotMark-QA-0124`。
  - 點擊「預覽差異」在不寫入書籤的前提下顯示 `+4 新增 · ~0 更新 · -0 移除 · 0 無變化` 與建立託管目錄提示。
  - 點擊「立即同步」首次建立 4 條受管書籤（依專案資料夾分組）；再次點擊「立即同步」回傳 `+0 新增，~0 更新，-0 移除`，確認完全冪等且無重入循環。
  - 驗收後移除臨時 `DotMark-QA-0124` 書籤樹與對應暫存對應紀錄，不影響既有書籤與收藏。
- **`.dotmark.json` 與標準 HTML 遷移**：
  - 匯出 `dotmark-export-2026-12-07.dotmark.json`（`format: "dotmark-export"`、`version: 1`，含 2 個專案與 4 條網頁）；核對匯出內容不含本機筆記、`scrollY` 或 `localSecrets`。
  - 匯出 `dotmark-bookmarks-2026-12-07.html`（標準 `NETSCAPE-Bookmark-file-1` 格式），同樣不含本機筆記。
  - 將剛匯出的 JSON 與 HTML 透過設定頁檔案選擇器重新匯入，均回傳 `+0 新增、~0 更新、4 跳過（新建 0 個項目）`，且原有 `projects: 2`、`items: 4`、`notes: 1` 保持不變。（首輪實測發現 Netscape `ADD_DATE` 秒級取整導致毫秒差異被誤判為更新，已於本版修正為超過 1 秒差異才覆寫 `savedAt` 並於 ego-lite 複測通過。）
- **Obsidian 單向增量匯出與 `.zip` 降級**：
  - 開啟「資料管理 → 同步方式」彈窗，切換 `Obsidian`／`Git`（標示 `Phase 2+ 即將支持`）／`WebDAV`（標示 `Phase 2+ 即將支持`）分頁正常，按 `Esc` 可關閉。
  - 點擊「下載 `.zip` 壓縮包」產出 `dotmark-obsidian-2026-12-07.zip`（4,453 B，合法 `PK\x03\x04` 標頭，含 7 個 Markdown 檔與 `<!-- dotmark:start -->` 受管區塊，且不含本機筆記）。
  - 目錄句柄增量寫入、改名／換專案遷移、受管區塊外手寫內容保留與權限退回重授權由 `tests/obsidian-export.test.ts` 以記憶體 `FileSystemDirectoryHandle` 覆蓋（原生 `showDirectoryPicker` 需使用者手動選擇系統目錄，已在第 1 週 PoC 驗證，本次自動化未彈出系統檔案選取器）。
- **視覺與隱私檢查**：設定頁主畫面與同步方式彈窗無水平溢出，頁面載入期間零 HTTP／HTTPS 外發請求。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 19 個測試檔共 156 項測試全部通過；產出 `.output/dotmark-0.1.24-chrome.zip` 與 `.output/dotmark-0.1.24-edge.zip`。Edge 原生互動與原生 `showDirectoryPicker` 手動點選仍待真機補驗。
