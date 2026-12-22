# AGENTS.md — DotMark 專案工作規則

DotMark 是 Chrome／Edge 的 Manifest V3 擴充功能：本機收藏、伴隨筆記與全屏項目看板。技術棧為 WXT + React 19 + TypeScript + Tailwind CSS v4（`@tailwindcss/vite`）+ Dexie（IndexedDB），所有資料留在本機，不連任何雲端服務。

Claude Code 透過 [CLAUDE.md](CLAUDE.md) 讀同一份內容；其他人類可讀的入口是 [README](README.md)。

## 目前狀態（先讀，避免誤判已完成範圍）

- **側邊面板**：已定稿（`0.1.6`），雙視圖（項目看板／瀏覽器書籤）、當前頁收藏、書籤目錄、排序、主題、中英文。日常只處理新需求或回歸缺陷。
- **全屏項目看板**：`0.1.8` 對齊 Stitch 的網格、篩選、多選操作列與全屏分欄筆記。`0.1.9` 採用拖曳占位卡與可承接書籤的目錄樹。`0.1.10` 補齊開啟／切回看板自動關閉原生側欄、書籤多級目錄預設僅展開一層、以及左側專案與書籤資料夾右鍵重命名／刪除。Chrome 原生側欄聯動已驗證；書籤首次授權對話框及 Edge 原生行為仍待驗收。[看板驗收紀錄](docs/verification/full-screen-board.md)
- **設定頁與本機互通（`0.1.44`）**：設定頁沿用 Stitch 分區與膠囊控制，支援語言、主題、側欄預設排序、瀏覽器快捷鍵（預設 `Alt+Q`／`⌥Q` 開啟與收起 DotMark 側邊欄，並同時關閉 tab-specific 與視窗級側欄）；`0.1.44` 實現書籤備份／恢復與看板備份／恢復的完整結構與順序保真——書籤匯入匯出對齊 Chrome 原生 Netscape HTML 雙向標準（`BookmarkTreeSnapshot` 與 `parseBookmarkHtmlTree`／`buildBookmarkHtmlFromTree` 保留資料夾與書籤上／中／下交錯順序與空資料夾、支援匯入任意語言 Chrome 原生匯出檔含頂層其他書籤與自動忽略 Base64 `ICON`、`exportBookmarkHtml` 已同步時優先直採瀏覽器實時樹、`overwriteBrowserBookmarksFromLocalStore` 依有序樹逐層同序重建），並修復看板 `.dotmark.json` 恢復 `sortOrder` 允許 `0`／負數與缺省值按陣列保序；`0.1.43` 補齊「書籤備份 → 恢復」兩步聯動，確認恢復後同時重置本地書籤庫並清空覆蓋瀏覽器既有全部書籤（共用 `overwriteBrowserBookmarksFromLocalStore` 互斥鎖與回聲保護）；`0.1.42` 將書籤備份（HTML）與看板備份（`.dotmark.json`）的恢復改為破壞性先清除再恢復（`replaceLocalBookmarksStore` 寫入墓碑、`replaceLibraryData` 清空後替換並維護 `PurgeTombstone` 防同步復活，設定頁卡片說明與確認彈窗均含紅色警告框與「清除並恢復」危險按鈕）；`0.1.41` 將側邊欄、全屏看板與書籤樹全部卡片拖曳重構為零依賴 Pointer Events 並掛載全站 `data-dotmark-dragging` 鎖定 `cursor: grabbing !important`，確保按住與移動全程維持抓取拳頭手勢；`0.1.40` 統一側邊欄與全屏所有卡片懸停為點擊指針（僅按住拖曳時顯示 `grabbing`）、新增側邊欄頂欄 `DotMark` 右側隱藏式「更新」膠囊按鈕（依更新來源於開啟／聚焦時自動感知，本地模式每 30 秒輕量讀盤巡檢、點擊原地靜默熱升級，雲端模式支援 `onUpdateAvailable` 與 6 小時冷卻檢查）、移除設定頁 AI 卡片聚焦點擊並將「診斷資訊」改為常駐展開卡片；`0.1.37` 於「診斷資訊」新增「本地更新／雲端更新」本機切換與未封裝開發版原地熱升級（`src/core/update.ts` 直讀載入目錄 `manifest.json` 與 `build-meta.json` 偵測新版或同版重建、`chrome.runtime.reload()` 原地重載並自動於原視窗恢復 `options.html#updates` 回報升級結果，附 `npm run build:local` 與 `scripts/sync-local-build.mjs`）；`0.1.36` 完成同步層共用原語抽取（`shared.ts` 與 `library.ts` 統一 `getDeviceId`/`readJsonLocalHandle`/`writeJsonLocalHandle`）、書籤／Obsidian 同步模組三層拆分（`background.ts` 改為僅引入輕量 `bookmark-changelog.ts`）與設定頁彈窗／清理區塊模組化精簡。「收藏夾」與「項目看板」（原資料管理）採精簡對稱卡片結構——「收藏夾」含「書籤同步」（首次同步先彈出基準來源選擇視窗，讓使用者決定「以瀏覽器書籤為準」或「以 DotMark 書籤為準」，明確提示將清空另一側全部書籤、自動下載同步前標準 HTML 備份檔並展示檔名與「書籤備份 → 恢復」還原指引；後續按最新修改／刪除時間戳與墓碑記錄雙向同步，監聽瀏覽器書籤實時變更日誌、支援 Web Locks 跨分頁防重入鎖及多設備並發雲端收斂 `mergeBookmarkStores`，徹底與項目看板解耦）與「書籤備份（標準 HTML 備份／恢復）」；「項目看板」含「項目看板同步」（Obsidian 雙層雙向多設備同步 `Pull → Merge → Push`：共用統一看板收斂引擎 `src/core/sync/board-merge.ts` 之欄位級 HLC `fieldClock`、`mergeBoardSnapshots` 與 90 天 `PurgeTombstone` 防復活；`<subdir>/.dotmark-sync-state.json` 搭配雲盤衝突副本自癒、Frontmatter 補齊 `canonical_key`/`board_id`/`updated_at`、支援舊版 `0.1.33` Vault 無損引導升級、統一按合併全局態生成唯一根目錄 `Index.md` 並不誤刪他端空看板、受管區塊內 `## Note` 編輯雙向回流且雙端並發衝突透過 `Note.conflictCopyMd` 零丟字保留並於筆記介面提示合併、區塊外手寫內容與自訂 YAML 100% 保留；首次連接已有 Vault 且雙方均有資料時彈出「智能合併（預設）／以 Vault 為準／以本機為準」確認視窗並在單向覆寫前自動下載 `.dotmark.json` 安全備份；支援視窗聚焦／可見冷卻拉取與活躍期輕量巡檢、`origin: 'remote-obsidian'` 嚴格防回環並保留 Phase 2 雲端 `outbox` 邊界，同時提供 Web Locks + Vault 獨立聲明鎖與 `obsidian://open?` URI 直開）、「看板備份（`.dotmark.json` v2 含關聯 Markdown 筆記與偏好備份／恢復）」，以及獨立拆分的「自動清理期限（7／30／90 天保留期限 + 每 12 小時排程自動永久清除並連動看板剩餘天數徽章）」、「清空近期刪除（經「確認清空近期刪除」二次確認與「徹底刪除」按鈕立即永久清空全部近期刪除網頁與本地筆記並寫入 `PurgeTombstone`）」與「清除已讀（30／90／180 天 + 立即清除 + 自動清理開關／每 12 小時排程，絕不刪 Obsidian 筆記）」；歸檔卡片只可於卡片上手動恢復或刪除（刪除鍵懸停統一為紅色高亮），且全屏「歸檔」卡片左上角顯示已歸檔天數徽章；側邊欄開啟已收藏至看板的網頁時，下方分類列自動切換至對應看板（含「未整理」）；所有備份／恢復與手動清理皆先經 Liquid Glass 二次確認彈窗並沿用瀏覽器預設下載設定；「診斷資訊」保留 7 天本機記錄供匯出，並收納「清空所有網頁」與「重置插件」；全屏左側選單為「看板／收藏夾」、全站關閉按鈕統一為 `×` 圖示按鈕、全屏支援直接點工具列圖示開啟側欄、活躍卡片左上角顯示所屬資料夾徽章，快捷鍵與閉欄收藏提供按需 Shadow DOM 浮層／圖示徽章回饋。[設定頁驗收紀錄](docs/verification/settings.md) · [書籤同步與匯入匯出驗收紀錄](docs/verification/sync-and-transfer.md)
- **Dashboard、效能底座、S1.0 架構瘦身、S1.1 段落精準回跳、S1.2 虛線子分組與 S1.3 BYOK AI 能力層（`0.1.45`–`0.1.67`）**：`0.1.45`–`0.1.56` 新增 Dashboard 焦點總控台（`Item.inDashboard` 全鏈路適配）、收藏夾 A2 按需單站補抓、全屏與書籤統一虛框 FLIP 拖曳、歸檔／近期刪除多選與重複收藏恢復確認、以及側欄筆記左右圖示切換預設閱讀模式；`0.1.57` 完成 Tier S／A 效能重構（`src/core/reading-positions.ts` 將 `scrollY` 移出 `db.items`、`BoardCard` 漸進掛載、抽出 `bookmark-tree-index.ts`／`search.ts`／`formatters.ts` 等共用模組）；`0.1.58` 完成 Step 1 前置止血 **S1.0**（設定頁非同步 `mountedRef` 守衛與併發測試加固、`library.ts` 拆分為六個無環領域模組、`board.tsx` 拆出五個子模組、Open Core 美元方案預覽、Dexie `version(2)` 清理 `*tags` 死索引）；`0.1.59` 完成 **S1.1 段落精準回跳與「邊讀邊記」**：新增 `src/core/lateron/anchors.ts` 實作去噪正文語義區塊提取（`B1..B200`）、雙模 `NoteAnchor`（本機指紋 + W3C Text Fragment `#:~:text=`）編譯與三級定位（精確引句+前後文 → 精確引句 → 標題降級）；按需注入的 `reading-position.ts` 支援同頁無刷新平滑居中捲動 + 2 秒黑白灰 Liquid Glass 脈衝高亮與改版降級柔和浮層提示；分屏極簡筆記、側欄筆記與看板筆記抽屜全面接入「引用當前選中段落」、錨點清單 `↗` 回跳與移除，網頁右鍵選單支援「引用選中段落到 DotMark 筆記」，Obsidian 受管區塊同步輸出 `## Highlights` 並於回流解析嚴格隔離 `## Note`；`0.1.60`–`0.1.65` 修復錨點刪除復活與滾動條、統一錨點卡片等高兩行並精簡引用按鈕、新增側欄當前頁筆記快捷條與右上角角標遷移、修復全倉 82 項缺陷並完成跨模組複用精簡；`0.1.66` 完成 **S1.2 資料夾內虛線子分組（`BoardGroup`）**：Dexie 增量升級至 `version(3)` 新增 `boardGroups` 表與 `Item.groupId` 索引（擴展 `OutboxRecord['entity']` 與 `src/core/db/groups.ts`），僅在具體專案活躍看板渲染虛線玻璃子分組容器（支援 `+ 新增分組`、摺疊／展開、內聯重命名、上下排序、篩選態鎖定真實序號並禁用重排、右鍵／`Shift+F10` 選單與安全刪組釋放卡片回未分組區），升級 `board-drag.ts` 支援單卡與多選跨組／拖回未分組及非自訂排序拖入，多選「移動到」與編輯彈窗聯動所屬子分組下拉，`.dotmark.json` 升至 `v3`（兼容 v1/v2）並完整打通 `board-merge.ts` HLC 收斂、墓碑防復活與 Obsidian `.dotmark-sync-state.json`；`0.1.67` 完成 **S1.3 BYOK AI 摘要與智能整理能力層**：新建 `src/core/ai/` 統一 `AiProvider`（支援 OpenAI 兼容含 DeepSeek／OpenRouter／本地 Ollama、Anthropic、Gemini 及 Chrome 內置 Nano），設定頁激活 `settings-ai.tsx`（服務商／Key／Base URL／Model／`optional_host_permissions` 按需授權／連通測試／5 項獨立功能開關，金鑰嚴格留存本機 `localSecrets` 且未啟用保證零外發請求）；打通後台 6 條 `DOTMARK_AI_*` 訊息路由、單頁兩行摘要（不覆蓋手改摘要）、項目分類推薦（手動／自動可撤銷）、全屏統一 Diff 預覽與一鍵撤銷彈窗 `ai-organize-modal.tsx`（整理看板與書籤整理），以及三端筆記「AI 生成」（復用 S1.1 `blockId` 校驗防幻覺編譯精準回跳錨點，絕不覆蓋手寫 `handwrittenMd`，支援文字版／圖文版零額外 Token 切換）。
- **尚未實作**：主動式多模態卡片（S1.4）與偵探節點畫布（S1.5）；`S1.3.5` 商店搶先公測上架待推進。`outbox` 表是 Phase 2 預留，目前沒有任何寫入者。
- 排期與驗收標準見 [專案總綱](docs/plans/2026-12-06-dotmark-project-plan.md)，視覺以 [docs/DESIGN.md](docs/DESIGN.md) 為準，**所有本機／外部／未來雲端同步功能必須遵循 [docs/SYNC.md](docs/SYNC.md)**。

## 必守規則

1. **版本號對應 git：** 只要修改程式碼，就遞增 `package.json` 的 `version`（`package-lock.json` 同步），提交訊息帶上版本號，並在該提交打同名 `v<版本號>` 標籤（如 `v0.1.8`）。只改文件不升版。詳見 [README](README.md#版本)。
2. **瀏覽器預設使用 ego-lite，但嚴禁主動升級或重載使用者的 ego-lite／Chrome 擴充插件。** 開網頁、截圖、點擊、擷取頁面資料時，若需要瀏覽器操作則使用 `ego-browser`（操作前先執行 `ego-browser skill`）。**每次更新版本號後，只負責完成本機建置（`npm run build`），絕不呼叫 `chrome.developerPrivate.reload` 或代使用者點擊更新按鈕升級瀏覽器插件**；使用者會自行透過側邊欄或設定頁的「更新／立即熱升級」按鈕完成升級。
3. **提交前必過檢查：** `npm run lint`、`npm run typecheck`、`npm test`。`.githooks/pre-commit` 已強制執行；除使用者明確要求，不要用 `SKIP_PRE_COMMIT=1` 繞過。
4. **不自行 push、不重寫已推送的歷史；刪除檔案、清空資料表或調降 IndexedDB schema 前先確認。** 提交訊息沿用現有風格：`feat:`／`fix:`／`chore:` ＋ 中文描述（例：`chore: 加入 pre-commit 鉤子（lint、typecheck、測試）`）。
5. **隱私紅線：** 未設定 AI 時不得有任何外發請求；封面只存網址，Dexie 內不得出現 Base64／Blob 圖片；閱讀位置（`scrollY`）、API Key（`localSecrets`）與本機句柄（`localHandles`）只在本機，永不進入任何同步或導出。使用者主動觸發的項目看板本機備份（`.dotmark.json`）與 Obsidian 本機 Vault 匯出可包含對應 Markdown 筆記，瀏覽器書籤同步與 HTML 匯出永不含筆記。
6. **UI 只用本地資產：** 以 [docs/DESIGN.md](docs/DESIGN.md) 的黑白灰 Liquid Glass token 與 `src/ui/theme.css` 的 `--dotmark-*` 變數為準；字型與 Material Symbols 皆為 `src/ui/assets/` 內的本地 woff2，不引入 CDN 或外部字型。主題用 `light-dark()` 並支援 `system`／`light`／`dark`。
7. **中英文都要有：** 使用者可見字串寫進 `src/ui/messages.ts`（側欄）或 `src/ui/board-messages.ts`（看板），`zh-CN` 與 `en` 兩份都補，不要在元件裡硬寫文案。
8. **新邏輯要附測試：** 放在 `tests/*.test.ts`，用 Vitest；IndexedDB 用 `fake-indexeddb`，DOM 用 `linkedom`，`chrome.*` 與 `fetch` 用 `vi.stubGlobal` 打樁。純邏輯（`src/core/lateron/`、`src/core/db/library.ts`）必須可獨立測試，不要把邏輯埋進元件。
9. **改行為就同步文件：** 功能變動更新 README 的功能段落；真機驗收補 `docs/verification/`（含 Chrome 版本、隔離設定檔、觀察結果）；方向或進度變動更新專案總綱 7.1 節。

## 架構與邊界

```text
src/entrypoints/    background.ts（唯一 Service Worker）、sidepanel/、board/、options/、poc/、
                    metadata-extractor.ts 與 reading-position.ts（均按需注入，零常駐）
src/background/     collector.ts（採集與封面瀑布流）、window-capture.ts（整窗收藏與 alarm 續跑）、omnibox.ts
src/core/ai/        types.ts／prompts.ts／openai.ts／anthropic.ts／gemini.ts／chrome-nano.ts／provider.ts／index.ts（BYOK 多 Provider AI 能力層）
src/core/db/        database.ts（Dexie v3 schema）、clock.ts／projects.ts／groups.ts／items.ts／notes.ts／settings-cleanup.ts／sync-tx.ts（無環領域模組）、library.ts（薄門面唯一寫入入口）、types.ts
src/core/           reading-positions.ts／bookmark-tree-index.ts／search.ts／formatters.ts／update.ts／diagnostics.ts（純核心與效能共用模組）
src/core/sync/      shared.ts（共用同步原語）、bookmark-store.ts／bookmark-changelog.ts／bookmarks.ts／bookmark-html.ts（書籤同步與 HTML）、board-merge.ts（看板統一收斂引擎與 HLC／墓碑）、obsidian-markdown.ts／obsidian-vault-fs.ts／obsidian.ts（Vault 多設備雙向同步）、transfer.ts（JSON/HTML 遷移）、zip.ts、types.ts
src/core/lateron/   從 LaterOn MIT 移植的純邏輯及錨點引擎：url / metadata / reading-position / tab-navigation / anchors
src/ui/             collection.tsx（側欄）、board.tsx／board-{sidebar,toolbar,grid,dialogs,card,drag,note,types}.*／ai-organize-modal.tsx（全屏看板與 AI 整理 Diff 彈窗）、settings*.tsx（設定頁含 BYOK AI 與清理／同步彈窗）、browser-bookmarks.tsx、popup-panels/parts（共用對話框與卡片）、messages*.ts
docs/               DESIGN.md（視覺基線）、plans/（總綱與設計）、verification/（真機驗收紀錄）
```

- **分層鐵律：** 頁面採集一律走 `src/entrypoints/background.ts` 的訊息通道，資料寫入一律走 `src/core/db/library.ts`，不要在元件裡直接 `db.*.put`／`update`。UI 可以用 `liveQuery` 讀 `db` 做響應式渲染，也可以直接呼叫由使用者手勢觸發的 `chrome.tabs.create`／`chrome.permissions.request`（現有側欄與看板即如此），但不要複製採集邏輯。
- **訊息通道：** `DOTMARK_OPEN_BOARD`、`DOTMARK_SAVE_CURRENT`、`DOTMARK_PREVIEW_CURRENT`、`DOTMARK_SAVE_NOTE`、`DOTMARK_SAVE_WINDOW`、`DOTMARK_OPEN_ITEM`、`DOTMARK_LIST_RECENT`、`DOTMARK_EXTRACT_BLOCKS`、`DOTMARK_CAPTURE_ANCHOR`、`DOTMARK_JUMP_TO_ANCHOR`、`DOTMARK_AI_TEST`、`DOTMARK_AI_SUMMARIZE_ITEM`、`DOTMARK_AI_CLASSIFY_ITEM`、`DOTMARK_AI_GENERATE_NOTE`、`DOTMARK_AI_ORGANIZE_BOARD`、`DOTMARK_AI_ORGANIZE_BOOKMARKS`（UI → background）；`DOTMARK_LIBRARY_CHANGED`、`DOTMARK_REFRESH_PAGE_PREVIEW`（background → UI 廣播）；`DOTMARK_READING_POSITION`（注入腳本 → background）。回覆統一為 `{ ok: true, data }` 或 `{ ok: false, error }`，`error` 只允許 `NO_WEB_PAGE`、`STALE_PAGE`、`CAPTURE_FAILED`。
- **訊息校驗不可拆：** background 只處理 `sender.id === chrome.runtime.id` 的訊息；來自 UI 的還要求 `sender.url` 是擴充來源；閱讀位置上報要求 `sender.frameId === 0` 且 `sender.url` 的 `canonicalKey` 與訊息裡的一致。新增訊息型別時照抄這些守衛，不要放寬。

## 資料層約定

- **去重靠 `canonicalKey`：** `items` 對它建唯一索引；`canonicalKey` 會剝除追蹤參數、把 YouTube 正規化為 11 位 `videoId`。同一網頁重複收藏只更新既有條目並保留 `savedAt`（首次收藏時間）。
- **軟刪除：** 丟回收站寫 `deletedAt`，歸檔寫 `archivedAt`，恢復把它們清成 `null`；永久刪除才真的 `delete`。任何列表查詢都要自行過濾這兩個欄位（`listProjects`、`recentPages` 已處理）。
- **欄位時鐘：** 實體都帶 `updatedAt` 與選填 `fieldClock`，是未來合併衝突的依據，改欄位時不要漏更新。
- **使用者手改優先：** `titleEdited`／`summaryEdited`／`coverEdited` 為真時，採集回填（`enrichSavedPage`）不得覆蓋；補封面只在原本沒有封面時進行。
- `settings` 只有一筆（`id: 'preferences'`）；`localSecrets`／`localHandles` 屬於本機專用表，任何同步、導出、日誌都不能帶出去。

## 採集與權限

- 只在使用者手勢（工具列點擊、`Alt+1`、右鍵選單）或已授權的來源下讀頁面；`optional_host_permissions` 必須經 `chrome.permissions.request` 由使用者同意，拒絕後仍要能只靠網址與筆記完成收藏。
- 採集分兩段：`inspectQuickCapture` 先回快資料（≤400 ms）讓收藏立即可見，`finish()` 再補封面／標題，同時最多 4 個補抓任務；補抓失敗不能擋住已完成的收藏。
- 頁面快照有 15 秒 TTL、最多 32 個，`tabs.onUpdated`／`tabs.onRemoved`／權限被移除時要 `invalidateCapturePreview`，避免把舊頁資料寫到新網址。
- 伺服器後備抓取只在同源或已授權時進行，用 `credentials: 'omit'`、`referrerPolicy: 'no-referrer'`、`redirect: 'error'`，只讀 HTML 頭部（上限 200 KB），不得附帶 Cookie。
- 整窗收藏靠 `chrome.alarms` 續跑，Service Worker 被回收後要能從暫存狀態接續，不可寫入重複條目。

## 樣式與用語

- 註解、識別名、commit 的技術關鍵字用英文；文件用中文。README、`docs/verification/` 用繁體中文，`docs/plans/` 用简体中文，修改時沿用該檔既有語言，不要整篇轉換。
- 2 空格縮排、單引號、行尾分號、尾逗號；React 元件用函式式 + hooks，不引入 class 元件或狀態庫。
- 沒有 `@dnd-kit` 或任何拖拽依賴：側欄與看板都用原生零依賴 Pointer Events 實作拖曳（確保拖曳移動全程維持 `grabbing` 手勢而不被系統原生拖放覆寫游標），維持零額外依賴。新增相依套件前先確認必要性與授權（只接受 MIT／Apache-2.0 類許可）。
- 從 LaterOn（MIT, Copyright (c) 2026 yiiiii）移植的檔案必須保留檔頭授權與來源 commit 標註，並在 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 有對應聲明。

## 測試與驗證

```sh
npm run lint        # eslint（忽略 .wxt、.output、.omx、coverage）
npm run typecheck   # wxt prepare && tsc --noEmit
npm test            # vitest run（目前 53 個檔案、481 項）
npm test -- tests/board.test.ts   # 只跑單檔
npm run build && npm run zip      # 產物在 .output/，ZIP 檔名帶版本號
```

- 測試不需要 jsdom，環境是 node；需要 DOM 的地方用 `parseHTML`（linkedom），IndexedDB 用 `import 'fake-indexeddb/auto'`，`chrome` 用 `vi.stubGlobal('chrome', {...})` 依實際用到的 API 打樁，`afterEach` 清空 `db` 與 `vi.unstubAllGlobals()`。
- 只有真機能驗的項目：實體快捷鍵按壓、網址列下拉、Edge 原生行為、整窗授權對話框、原生側邊面板排版、擴充功能重載後的資料保留。這些要在 `docs/verification/` 記錄 Chrome／Edge 版本與隔離設定檔，不要用自動化測試冒充。

## 文件地圖

| 檔案 | 用途 | 何時更新 |
|---|---|---|
| [README.md](README.md) | 使用者與開發者入口：安裝、功能、隱私、驗證、版本規則 | 功能、指令、發佈流程變動 |
| [docs/DESIGN.md](docs/DESIGN.md) | 品牌、色彩 token、材質、字階、元件規範 | 視覺或互動規範變更 |
| [docs/SYNC.md](docs/SYNC.md) | 書籤同步、看板／Obsidian 同步、備份恢復與未來多設備雲端同步唯一架構規範 | 任何同步邏輯、鎖機制或雲端適配器變動 |
| [docs/plans/2026-12-06-dotmark-project-plan.md](docs/plans/2026-12-06-dotmark-project-plan.md) | 專案總綱：範圍、架構、排期、驗收矩陣、版本約束 | 方向、排期、進度變動 |
| [docs/plans/2026-12-06-dotmark-design-plan.md](docs/plans/2026-12-06-dotmark-design-plan.md) | 側欄／看板的界面與交互方案 | 界面結構調整 |
| `docs/verification/*.md` | 真機驗收紀錄（Chrome／Edge、PoC） | 每次真機驗收後 |
| `docs/plans/2026-12-0{4,5}-*` | 早期 PinOn 歷史方案 | 只讀，不再更新 |

## 常用指令

```sh
npm ci                                  # 安裝依賴並啟用 .githooks
npm run dev                             # WXT 開發模式
npm run build                           # .output/chrome-mv3
npm run build -- --browser edge         # .output/edge-mv3
npm run zip                             # 打包（檔名帶版本號）
```

`.output/`、`.wxt/`、`.omx/` 是本機產物，不要提交。
