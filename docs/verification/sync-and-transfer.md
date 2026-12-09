# 書籤同步與匯入匯出驗收

## 0.1.36 同步層共用原語抽取、大型模組拆分、設定頁精簡與 SW 打包瘦身驗收

- 驗證環境：macOS ego-lite（`Profile 2`），沿用既有未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.35 → 0.1.36`。
- **資料零遺失核對**：重載後 `version: 0.1.36`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`、`EXTENSION_SERVICE_WORKER_BACKGROUND` 正常運行；升級前後 IndexedDB 各表筆數 100% 一致（`projects: 7`、`items: 20`、`notes: 1`、`bookmarkMap: 1260`、`localHandles: 13`、`settings: 1`）。
- **同步層共用原語與模組化拆分**：
  - 新增 `src/core/sync/shared.ts`（238 行）集中提供 `createUuid`、`sleep`、`finiteTime`、`createAsyncMutex`、`withWebLock`、`isWebLockHeld`、型別守衛與 `createSyncScheduler`，並於 `src/core/db/library.ts` 統一 `getDeviceId`、`readJsonLocalHandle`、`writeJsonLocalHandle`（附 `tests/sync-shared.test.ts`）。
  - 書籤同步拆分為 `bookmark-store.ts`（548 行，純／IDB 邏輯儲存與 `mergeBookmarkStores`）、`bookmark-changelog.ts`（209 行，輕量事件日誌與跨分頁回聲過濾）與 `bookmarks.ts`（1,138 行，瀏覽器書籤協調器與向後相容 re-export）。
  - Obsidian 同步拆分為 `obsidian-markdown.ts`（519 行，純 Markdown／Frontmatter 與匯出規劃）、`obsidian-vault-fs.ts`（873 行，Vault FS I/O、`.dotmark-sync-state.json` 雲盤衝突自癒、舊版無損引導與聲明鎖）與 `obsidian.ts`（1,043 行，雙向同步編排器與向後相容 re-export）。
  - 設定頁抽離 `SyncChoiceModal`、`downloadTextFile` 與 `src/ui/settings-cleanup.tsx`（348 行），精簡 `settings-collection.tsx`（441 行）與 `settings-sync-methods.tsx`（591 行）。
- **Service Worker 打包衛生與頁面冒煙驗證**：
  - `src/entrypoints/background.ts` 改為從 `../core/sync/bookmark-changelog` 單獨引入 `initBrowserBookmarkChangeTracking`；核對 `.output/chrome-mv3/background.js`（156.00 kB / 156,003 B）不含 `obsidian.ts`、`zip.ts`、書籤 HTML 解析器或對帳協調器程式碼（僅保留 Dexie 內建結構化複製型別名單字串）。
  - 於 ego-lite 開啟 `options.html` 確認「收藏夾」「項目看板」「自動清理期限／清空近期刪除／清除已讀」渲染正常、無水平溢出，點擊「項目看板同步 → 設定」彈出並關閉 Obsidian／Git／WebDAV 彈窗無異常；開啟 `board.html`（19 張卡片元素）渲染正常、無水平溢出且零 `runtimeErrors`。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 26 個測試檔共 244 項測試全數通過；已產出 `.output/dotmark-0.1.36-chrome.zip` 與 `.output/dotmark-0.1.36-edge.zip`。

## 0.1.35 看板統一收斂引擎、兩階段刪除與 Obsidian 多設備雙向同步驗收

- 驗證環境：macOS ego-lite（`Profile 2`），沿用既有未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.34 → 0.1.35`。
- **資料零遺失核對**：重載後 `version: 0.1.35`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`、`EXTENSION_SERVICE_WORKER_BACKGROUND` 正常運行；`options.html` 與 `board.html` 載入無誤，升級前後 IndexedDB 各表筆數完全一致（`projects: 7`、`items: 20`、`notes: 1`、`bookmarkMap: 1260`、`localHandles: 13`、`settings: 1`）。
- **看板統一收斂引擎與兩階段刪除（`src/core/sync/board-merge.ts` + `src/core/db/library.ts`）**：
  - 實作固定寬度可字典序比較之欄位級 HLC `fieldClock`（`<13位epochMs>:<4位counter>:<deviceId>`）與本機 `board-hlc-floor` 時鐘漂移防護；全量寫入入口統一標記變更欄位時鐘（`trackScroll` 維持嚴格不觸發時間戳）。
  - 實作純函式 `mergeBoardSnapshots`（經測試嚴格滿足交換律、結合律、冪等性）：跨瀏覽器同 URL 按 `canonicalKey` 歸併（保留最早 `savedAt` 並合併關聯筆記）、同名看板按最早 `createdAt` 歸併並重映射 `projectId`、`titleEdited`／`summaryEdited`／`coverEdited` 布林 OR 保護、不同欄位獨立並行保留，以及雙端離線並發修改同一筆記時以 `Note.conflictCopyMd` 零丟字保留（並於 `BoardNoteDrawer` 與 `PureNotePanel` 顯示衝突橫幅，支援一鍵「追加到正文」或「清除副本」並跨端同步清除結果）。
  - 實作兩階段刪除與 90 天防復活墓碑 `PurgeTombstone`（存本機 `localHandles['board-purged-tombstones']` 並同步至 Vault 清單）；「清空近期刪除」與單筆徹底刪除均原子寫入墓碑，其他設備同步後徹底清除而不復活，清空後重新收藏同一 URL 則按新活躍條目生效。
- **Obsidian 雙層雙向同步（`Pull → Merge → Push`）與雲盤衝突自癒**：
  - 於 `<subdir>/` 引入 `.dotmark-sync-state.json`（`schemaVersion: 1`，嚴格剔除 `scrollY`、`localSecrets`、`localHandles`）並自動吸收 iCloud／Dropbox／OneDrive／Syncthing 產生的 `.dotmark-sync-state*.json` 衝突副本後清理。
  - Markdown Frontmatter 補齊 `canonical_key`、`board_id`、`updated_at`；舊版 `0.1.33` Vault 無清單時可無損掃描資料夾與 `.md` 引導升級（含空看板與 `Archive/` 原看板歸屬）；僅依合併後全局態生成單一 `Index.md` 並修復誤刪他端空看板目錄問題；受管區塊內 `## Note` 編輯可雙向回流（同時修改觸發 `conflictCopyMd`），受管區塊外手寫內容與自訂 YAML 100% 保留。
- **首次連接已有 Vault 確認彈窗與自動備份**：`tests/obsidian-initial-sync-ui.test.ts` 驗證雙側均有資料時彈出「智能合併（預設）／以 Obsidian Vault 為準／以本机看板為準」Liquid Glass 視窗，單向覆寫前自動下載 `.dotmark.json` 安全備份並提示檔名與「看板備份 → 恢復」還原指引。
- **多端自動拉取感知與源標記防回環**：實作視窗 `focus`／`visibilitychange` 冷卻拉取與頁面活躍期輕量巡檢（無變動零寫入）；`applyRemoteBoardMerge` 嚴格區分 `origin: 'remote-obsidian' | 'remote-cloud'`，確認 `remote-obsidian` 不重觸發本輪匯出、`remote-cloud` 不回寫 `outbox`，為 Phase 2 混合雲端同步保留清晰邊界。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 25 個測試檔共 222 項測試全數通過（新增 `tests/board-merge.test.ts`、`tests/obsidian-sync-e2e.test.ts`、`tests/obsidian-initial-sync-ui.test.ts` 覆蓋雙瀏覽器共用 Vault 端對端情境）；已產出 `.output/dotmark-0.1.35-chrome.zip` 與 `.output/dotmark-0.1.35-edge.zip`。原生系統目錄選擇器 `showDirectoryPicker` 手動點選與實體雙機 iCloud 真實檔案同步待使用者於日常環境核驗。

## 0.1.34 同步協議與資料安全加固（`docs/SYNC.md` 審查修復）驗收

- 驗證環境：macOS ego-lite（`Profile 2`），沿用既有未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.33 → 0.1.34`。
- **資料零遺失核對**：重載後 `version: 0.1.34`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`、`options.html` 正常載入；升級前後 IndexedDB 各表筆數完全一致（`projects: 7`、`items: 20`、`notes: 1`、`bookmarkMap: 1260`、`localHandles: 13`、`settings: 1`）。
- **域 B（看板 / Obsidian / 備份恢復）安全修復**：
  - `trackScroll` 不再更新 `Item.updatedAt`，確保 `scrollY` 嚴格本機隔離不污染同步時間戳；排序重平衡同步更新全部變動條目 `updatedAt`。
  - `.dotmark.json` 備份恢復改為無損筆記合併（較新正文留為主正文、另一端無損追加寫入 `conflictCopyMd`，並按 `blockId` 合併 `anchors`），且本地回收站條目遇備份中的歸檔項可正確恢復為歸檔狀態。
  - Obsidian `mergeManagedMarkdown` 保留使用者自訂 YAML Frontmatter 屬性（如 `tags`、`aliases`）；刪除或更名看板時 `pruneDeletedBoardDir` 保護受管區塊外含手寫內容或自訂屬性的已匯出筆記不被誤刪；新增鎖心跳續期、多視窗 `onlyIfPending` 廣播去重及前景寫入預標記 `obsidian-sync-pending`。
- **域 A（書籤同步 / HTML 遷移 / 首次同步）修復**：
  - `mergeBookmarkStores` 改為兩階段（先 `id` 後 `locationKey`）搭配碼點序比較與雙分支 `min(addedAt)`，跨設備同位置不同 `id` 嚴格滿足交換律／結合律，並支援 `pruneTombstones: false` 與 Phase 2 Step 1 唯讀吸收原語 `absorbBrowserBookmarkChanges`。
  - 瀏覽器書籤事件追蹤於 `onChanged`／`onMoved` 遞迴展開目錄子書籤，引入跨分頁 `dotmark:bookmark-changelog` 鎖與按 `(id, kind)` 消費的回聲守衛；`indexBrowserBookmarkTree` 保留無標題資料夾書籤、`syncHash` 目錄名忽略大小寫、`findUnclaimedByKey` 不再跨目錄劫持重複 URL、首次同步前於 `localHandles['bookmark-pre-sync-safety-backup']` 留存防取消快照，且雙側均空時免彈破壞性警告、首次同步前預覽顯示基準提示。
- **規範與自動化**：同步更新 `docs/SYNC.md`、`src/core/db/types.ts`、`src/core/sync/types.ts`；`npm run lint`、`npm run typecheck` 與 22 個測試檔共 207 項測試全數通過；已產出 `.output/dotmark-0.1.34-chrome.zip` 與 `.output/dotmark-0.1.34-edge.zip`。

## 0.1.33 側邊欄快捷鍵 `⌥Q` 收起修復與首次書籤同步基準選擇及自動備份驗收

- 驗證環境：macOS ego-lite（Chromium `158.0.0.0`，`Profile 2`），沿用既有未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.32 → 0.1.33`。
- **資料零遺失核對**：重載後 `version: 0.1.33`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`；IndexedDB 各表完整保留（`projects: 7`、`items: 19`［升級期間使用者新增 1 筆］、`notes: 1`、`bookmarkMap: 1263`、`localHandles: 13`、`settings: 1`）。
- **側邊欄快捷鍵 `⌥Q` 與收起修復**：
  - 於 `wxt.config.ts` 將 `toggle-side-panel` 預設改為 `Alt+Q`（macOS `⌥Q`），於 `options.html` 核對 `chrome.commands.getAll()` 顯示 `toggle-side-panel: ⌥Q`。
  - 於 ego-lite 隔離視窗實測定位根因：`showSidePanel` 呼叫 `chrome.sidePanel.setOptions({ tabId, enabled: true, path: 'sidepanel.html' })` 後建立的是 tab-specific 側欄，單獨呼叫 `chrome.sidePanel.close({ windowId })` 會靜默回傳成功但不關閉面板，而 `chrome.sidePanel.close({ tabId })` 可立即關閉；此外 `chrome.runtime.getContexts({ contextTypes: ['SIDE_PANEL'] })` 回報 `windowId: -1`。`0.1.33` 已改為同時關閉 `{ tabId }` 與 `{ windowId }`，並結合 `chrome.storage.session` 與 `DOTMARK_SIDE_PANEL_READY` 持久追蹤開啟視窗。實體鍵盤按壓 `⌥Q` 開合待使用者於本機核驗。
- **首次書籤同步基準選擇與自動安全備份**：`tests/bookmark-sync.test.ts` 與 `tests/settings.test.ts` 完整驗證首次點選「立即同步」時彈出 Liquid Glass 基準選擇視窗（「以瀏覽器書籤為準」／「以 DotMark 書籤為準」），動態提示將清空另一側全部書籤、展示同步前自動下載的標準 HTML 備份檔名（`dotmark-pre-sync-backup-YYYY-MM-DD-HHmm.html`）及「書籤備份 → 恢復」還原路徑；確認後先下載備份檔再執行對應基準覆寫，後續點擊「立即同步」則直接執行時間戳雙向同步。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 22 個測試檔共 201 項測試全數通過；已產出 `.output/dotmark-0.1.33-chrome.zip` 與 `.output/dotmark-0.1.33-edge.zip`。

## 0.1.32 時間戳雙向書籤同步（含多設備並發收斂）、歸檔刪除懸停統一、側欄分類自動聯動與設定文案精簡驗收

- 驗證環境：macOS ego-lite（`Profile 2`），沿用既有未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.31 → 0.1.32`。
- **資料零遺失核對**：升級前後 IndexedDB 各表筆數完全一致（`projects: 7`、`items: 17`、`notes: 1`、`bookmarkMap: 1267`、`localHandles: 10`、`settings: 1`）；重載後 `version: 0.1.32`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`。
- **時間戳雙向書籤同步與多設備收斂**：於 `options.html` 核對書籤同步文案已更新為「按最新修改與刪除時間雙向同步 DotMark 本機收藏夾備份與瀏覽器原生書籤（支援多設備並發收斂，與項目看板獨立）」。`tests/bookmark-sync.test.ts` 完整驗證：瀏覽器端刪除書籤會以墓碑（`deletedAt` + 30 天 GC）同步刪除本機記錄、較新的本機修改優先於較舊的瀏覽器刪除並重建回 Chrome、本機刪除雙向同步刪除瀏覽器書籤、較新的瀏覽器編輯可復活本機墓碑、雙端並發編輯以最新時間戳裁決、多設備離線並發增刪改透過 `mergeBookmarkStores` 具交換律／冪等性收斂並將遠端墓碑傳播至其他設備的 Chrome 書籤，以及 `background.ts` 透過 `initBrowserBookmarkChangeTracking` 與 Web Locks 過濾自寫、實時追蹤瀏覽器書籤變更。
- **設定頁近期刪除文案精簡**：於 `options.html` 核對「自動清理期限」（EN：`Trash retention`）、「清空近期刪除」（EN：`Empty recently deleted`）、「確認清空近期刪除」（EN：`Empty recently deleted?`）與確認鍵「徹底刪除」（EN：`Delete permanently`）皆正確顯示。
- **歸檔刪除懸停統一與側邊欄分類聯動**：`tests/board.test.ts` 驗證全屏「歸檔」卡片刪除按鈕已補齊 `board-card-action-delete` 統一樣式（懸停高亮紅色 `var(--dotmark-error)`）；`tests/collection-quick-bar.test.ts` 驗證側邊欄開啟已收藏至看板的網頁時，下方分類列自動切換至對應看板（含「未整理」），切換快速分類時同步更新，同頁手動點選其他分類不被覆寫。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 22 個測試檔共 197 項測試全數通過；已產出 `.output/dotmark-0.1.32-chrome.zip` 與 `.output/dotmark-0.1.32-edge.zip`。

## 0.1.31 近期刪除自動刪除與立即清空拆分、側邊欄開關快捷鍵驗收

- 驗證環境：macOS ego-lite（`Profile 2`），沿用既有未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.30 → 0.1.31`。
- **資料零遺失核對**：升級前後 IndexedDB 各表筆數完全一致（`projects: 7`、`items: 21`、`notes: 1`、`bookmarkMap: 6`、`localHandles: 8`、`settings: 1`、`diagnostics: 100`）；重載後 `version: 0.1.31`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`、`EXTENSION_SERVICE_WORKER_BACKGROUND` 正常運行。
- **近期刪除兩項獨立功能**：於 `options.html` 確認「近期刪除自動刪除」（`7 / 30 / 90 天` 保留期限，每 12 小時排程自動永久清除，並連動全屏「近期刪除」提示與卡片剩餘天數倒數）與「立即清除近期刪除」（不受保留天數限制，經二次確認立刻徹底清空全部近期刪除網頁與本地筆記）已拆分為兩條獨立設定項。
- **開啟／關閉側邊欄快捷鍵**：於 `options.html` 核對 `chrome.commands.getAll()` 已註冊 `toggle-side-panel` 並預設綁定 `⌥⇧D`（`Alt+Shift+D`），「鍵盤快捷鍵」區同步顯示「打開 / 關閉側邊欄：`⌥⇧D`」（與其餘 5 項構成 6 格對稱雙欄）；單元測試覆蓋於使用者手勢回合同步開啟、再次觸發關閉與舊版 Chromium `window.close()` 降級關閉。實體鍵盤按壓 `⌥⇧D` 待使用者於本機鍵盤核驗。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 22 個測試檔共 191 項測試全數通過；已產出 `.output/dotmark-0.1.31-chrome.zip` 與 `.output/dotmark-0.1.31-edge.zip`。

## 0.1.30 Obsidian 刪夾與歸檔同步、清除近期刪除、歸檔天數徽章與獨立備份恢復端對端驗收

- 驗證環境：macOS ego-lite（`Profile 2`），沿用既有未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.29 → 0.1.30`。
- **資料零遺失核對**：升級前後 IndexedDB 各表筆數完全一致（`projects: 7`、`items: 20`、`notes: 1`、`bookmarkMap: 6`、`localHandles: 7`、`settings: 1`、`diagnostics: 100`）；重載後 `version: 0.1.30`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`、`EXTENSION_SERVICE_WORKER_BACKGROUND` 正常運行。
- **設定頁「清除近期刪除」**：於 `options.html` 確認原「清除歸檔」已改為「清除近期刪除」（`7 / 30 / 90 天` + `立即清除`），不再提供一鍵清除歸檔卡片；單元測試覆蓋徹底刪除過期或全部近期刪除條目及本機關聯筆記、同時絕不影響歸檔卡片與 Obsidian 筆記。
- **全屏「歸檔」卡片天數徽章**：於 `board.html` 切換至「歸檔」實測 1 張真實歸檔卡片左上角顯示 Liquid Glass 徽章 `已歸檔 <1 天`（提示 `歸檔不足 1 天`），並隱藏原資料夾徽章避免重疊。
- **Obsidian 看板刪夾與歸檔同步**：`tests/obsidian-export.test.ts` 完整覆蓋刪除或更名看板時自動清理舊同步目錄與殘留受管 `.md` 檔（保留非 DotMark 自建檔案）、歸檔網頁遷移至 `<子目錄>/Archive/` 並於 `Index.md` 展示 `## Archive`（恢復歸檔自動遷回原看板並保留手寫內容），以及近期刪除不顯示於 `Index.md`。
- **隔離環境備份與恢復端對端測試（獨立 QA Worker）**：以臨時無頭隔離實例（`Google Chrome for Testing 151.0.7922.34`，獨立臨時 `--user-data-dir`，不觸碰使用者正常瀏覽器與 `Profile 2`）完整執行 17/17 項端對端測試全部通過——涵蓋「書籤備份」（HTML 備份／取消／確認下載／解耦驗證／清空後恢復／冪等重複恢復／異常 HTML 報錯）與「看板備份」（`.dotmark.json` v2 備份含筆記與偏好／嚴格排除 `scrollY` 與 `localSecrets`／清空後恢復／看板渲染驗證／冪等重複恢復／異常 JSON 與不支援版本報錯），零 console 錯誤與未捕獲異常，測試結束後已全數清除臨時目錄。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 22 個測試檔共 190 項測試全數通過；已產出 `.output/dotmark-0.1.30-chrome.zip` 與 `.output/dotmark-0.1.30-edge.zip`。

## 0.1.29 設定頁備份去重、清除歸檔與清除已讀落地及原地自動升級驗收

- 驗證環境：macOS ego-lite（`Profile 2`），沿用既有未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.28 → 0.1.29`。
- **資料零遺失核對**：升級前後 IndexedDB 各表筆數完全一致（`projects: 6`、`items: 11`、`notes: 1`、`bookmarkMap: 6`、`localHandles: 7`、`settings: 1`、`diagnostics: 100`）；重載後 `version: 0.1.29`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`、`EXTENSION_SERVICE_WORKER_BACKGROUND` 正常運行。
- **設定頁卡片去重與更名**：於 `options.html` 確認「收藏夾」已移除「收藏夾導入 / 導出」並將備份卡片更名為「書籤備份」；「項目看板」已移除「項目看板導入 / 導出」並將備份卡片更名為「看板備份」；`board.html` 正常載入（9 張活躍卡片）。
- **清除歸檔與清除已讀**：於 `options.html` 確認「清除歸檔」（天數選單 + 立即清除）與「清除已讀」（天數選單 + 立即清除 + 自動清理開關，預設關閉即手動模式）均已啟用；單元測試完整覆蓋軟刪除至近期刪除、伴隨筆記與 Obsidian 筆記保留、二次確認彈窗與 12 小時自動清理排程。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 22 個測試檔共 189 項測試全數通過；已產出 `.output/dotmark-0.1.29-chrome.zip` 與 `.output/dotmark-0.1.29-edge.zip`。

## 0.1.28 設定頁對稱重構、匯入匯出確認、Obsidian URI 修正與診斷日誌精簡驗收

- 驗證環境：macOS ego-lite（Chromium `158.0.0.0`），沿用既有設定檔 `Profile 2`、未封裝路徑 `UnpackedExtensions/dotmark-0.1.10-chrome_EmQOKY` 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.27 → 0.1.28`。升級後本機 IndexedDB 資料完整保留（`projects: 3`、`items: 10`、`notes: 1`），`runtimeErrors: []`、`manifestErrors: []`。
- **Obsidian 開啟 URI 修正**：開啟「項目看板 → 項目看板同步 → 設定 → Obsidian」，核對「通過 Obsidian URI 打開」連結為 `obsidian://open?vault=Stv_Data&file=DotMark%2FIndex.md`（改用 `obsidian://open?` 並以 `%20` 編碼空格，直開既有 `Index.md` 而不再建立新檔）。
- **收藏夾與項目看板對稱重構**：
  - 核對「收藏夾」卡片依序呈現「書籤同步」「收藏夾導入 / 導出」「收藏夾備份（由原瀏覽器書籤備份更名移入）」與底部說明，不再包含項目看板遷移項目。
  - 核對「項目看板」（原「資料管理」）卡片依序呈現「項目看板同步（比照書籤同步含狀態膠囊與上次同步路徑）」「項目看板導入 / 導出（移入至此）」「項目看板備份」，下方保留「清除歸檔」「清除已讀」，且已移除「清空所有網頁」與「重置插件」。
  - 核對 `board.html` 載入正常（7 張卡片，左側維持「看板 / 收藏夾」）。
- **匯入／匯出二次確認與瀏覽器預設下載**：點擊「收藏夾導入 / 導出 → 導出」，確認彈出 Liquid Glass「確認導出收藏夾」彈窗（附圓形 `×` 關閉圖示、目標檔名與瀏覽器預設下載提示），取消不觸發下載；單元測試完整覆蓋 HTML／`.dotmark.json` 匯入前記憶體預解析與確認、以及 60 秒延遲回收 Blob URL（支援瀏覽器開啟「下載前詢問保存位置」選取資料夾）。
- **診斷資訊與 7 天日誌保留**：展開「診斷資訊」卡片，確認「診斷日誌」已移除逐條詳情展開清單，僅顯示「在本機保留最近 7 天的診斷記錄，僅包含時間與事件代碼。」與「導出日誌」按鈕；「清空所有網頁」與「重置插件」已收納至「診斷資訊」卡片內。`tests/diagnostics.test.ts` 驗證超期 7 天記錄會被 `listDiagnostics` 過濾並由 `pruneExpiredDiagnostics`／`logDiagnostic` 清除。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 22 個測試檔共 186 項測試全數通過；已產出 `.output/dotmark-0.1.28-chrome.zip` 與 `.output/dotmark-0.1.28-edge.zip`。實體點擊 `obsidian://open` 喚起本機 Obsidian 桌面端及瀏覽器「下載前詢問保存位置」原生系統對話框待使用者依本機設定手動核驗。

## 0.1.27 Service Worker 解耦與熱重載修復驗收

- 驗證環境：macOS ego-lite（Chromium `158.0.0.0`），沿用 Profile 2 與擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn` 原地升級 `0.1.26 → 0.1.27`。
- **根因與修復**：`0.1.26` 將 `obsidian.ts`（含 `FileSystemDirectoryHandle`、`navigator.locks` 與 `.zip`）直接打包進 Service Worker，且未授權時自動同步會重複記錄 `permission-needed` 並觸發窗口訊息回環；同時原位更新重載後曾出現 Service Worker `An unknown error occurred when fetching the script.` 錯誤導致全屏打開與收藏訊息中斷。`0.1.27` 將 Obsidian 目錄同步與 `FileSystemDirectoryHandle` 徹底移出 Service Worker（`background.ts` 僅以 `hasLocalHandle` 輕量標記待同步並通知擴充窗口），並靜默處理自動同步的未授權狀態。
- **複驗結果**：熱重載後 `chrome.developerPrivate.getExtensionInfo` 顯示 `version: 0.1.27`、`state: ENABLED`、`runtimeErrors: []`、`EXTENSION_SERVICE_WORKER_BACKGROUND` 正常運行；實測 `DOTMARK_SAVE_CURRENT`（收藏目前網頁）與 `DOTMARK_OPEN_BOARD`（開啟並激活全屏看板）皆回傳 `{ ok: true }`，未授權 Obsidian 狀態下新增 `permission-needed` 診斷數為 `0`。
- **自動化與封裝**：`npm run lint`、`npm run typecheck` 與 20 個測試檔共 173 項測試全數通過；已產出 `.output/dotmark-0.1.27-chrome.zip` 與 `.output/dotmark-0.1.27-edge.zip`。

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
