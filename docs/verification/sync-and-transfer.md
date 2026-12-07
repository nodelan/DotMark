# 書籤同步與匯入匯出驗收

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
