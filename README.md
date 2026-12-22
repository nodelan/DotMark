<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>面向 Chrome 與 Edge 的本機網頁收藏、伴隨筆記與全屏項目看板擴充功能</strong>
</p>

<p align="center">
  <a href="https://github.com/nodelan/DotMark/releases"><img src="https://img.shields.io/badge/version-v0.1.70-111111?style=flat-square" alt="Version v0.1.70" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-444444?style=flat-square" alt="License Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge%20(MV3)-222222?style=flat-square" alt="Chrome & Edge MV3" />
  <img src="https://img.shields.io/badge/storage-100%25%20Local--First-0a7a42?style=flat-square" alt="100% Local-First" />
  <img src="https://img.shields.io/badge/tests-53%20files%20%2F%20482%20passed-2b6cb0?style=flat-square" alt="Tests 482 passed" />
</p>

<p align="center">
  <a href="#核心功能">核心功能</a> ·
  <a href="#安裝方式">安裝方式</a> ·
  <a href="#快捷鍵與操作流">快捷鍵</a> ·
  <a href="#本機資料與隱私承諾">隱私承諾</a> ·
  <a href="#開發與驗證">開發與驗證</a> ·
  <a href="#路線圖與版本演進">路線圖與版本</a>
</p>

---

**DotMark** 採用黑白灰 **Liquid Glass** 高信噪比工具骨架與全彩網頁封面卡片，將「低摩擦一鍵收藏」「原網頁段落精準回跳筆記」「全屏項目看板與虛線子分組」以及「瀏覽器書籤／Obsidian 雙向互通」整合在單一 Manifest V3 擴充功能中。

所有收藏、筆記、專案與設定均保存在瀏覽器本機 IndexedDB（Dexie），**無帳號、無遙測、無雲端強制依賴**。

---

## 目錄

- [為什麼選擇 DotMark](#為什麼選擇-dotmark)
- [核心功能](#核心功能)
- [安裝方式](#安裝方式)
- [權限說明](#權限說明)
- [快捷鍵與操作流](#快捷鍵與操作流)
- [本機資料與隱私承諾](#本機資料與隱私承諾)
- [技術棧與專案結構](#技術棧與專案結構)
- [開發與驗證](#開發與驗證)
- [路線圖與版本演進](#路線圖與版本演進)
- [授權條款](#授權條款)

---

## 為什麼選擇 DotMark

| 維度 | 傳統書籤 / 雲端稍後閱讀 | DotMark（本機優先） |
|---|---|---|
| **視覺整理** | 純文字清單或單層資料夾，難以回顧 | **Dashboard 焦點總控台 + 全屏卡片看板 + 專案內虛線子分組**，支援零依賴 FLIP 順滑拖曳 |
| **邊讀邊記** | 筆記與原網頁割裂，回查段落費時 | **Chrome 原生分屏極簡筆記 + 段落精準回跳**，點擊錨點無刷新居中捲動並以 2 秒脈衝高亮原文 |
| **資料主權** | 綁定帳號與專有雲端格式 | **100% 本機 IndexedDB**，免費互通 **Chrome 標準 HTML 書籤**、**`.dotmark.json` v3** 與 **Obsidian Vault** |
| **工具體驗** | 依賴外連字型與慢速載入 | 零 CDN 本地字型與圖示、支援淺色／深色／跟隨系統、完整中英文界面 |

---

## 核心功能

### 1. 原生側邊面板（Side Panel）
- **雙視圖即時切換**：支援「項目看板」與「瀏覽器書籤」雙視圖；切換分頁自動偵測目前網頁是否已收藏。
- **快速收藏與分類聯動**：一鍵收藏目前網頁或整窗分頁；開啟已收藏於項目看板的網頁時，分類列自動切換並捲動至所屬專案（含「未整理」），點擊分類維持固定順序不跳動。
- **低干擾拖曳與排序**：支援自訂排序（僅上下拖曳排序、附虛線占位與 FLIP 動畫）、最新收藏優先與按來源網域排序。
- **側欄伴隨筆記與快捷條**：右上角與底部快捷條隨時切換目前網頁筆記（預設進入閱讀模式，左右圖示切換閱讀／編輯），未收藏網頁直接記筆記並儲存時自動完成收藏。
- **缺封面自動補抓**：採 7 層網頁封面瀑布流（含 YouTube 4 級縮圖降級與網站 Logo 兜底），重新開啟或點擊「補抓封面」可自動補齊。
- **隱藏式更新感知**：頂欄 `DotMark` 右側僅在偵測到可用更新時顯示提示膠囊，本地模式支援一鍵原地熱升級。

### 2. 全屏項目看板與 Dashboard
- **Dashboard 焦點總控台**：跨專案聚焦當前重要網頁，保持清爽網格並支援多選加入／移出。
- **專案內虛線子分組（`BoardGroup`）**：
  - 進入任一具體專案活躍看板後，可點擊 `+ 新增分組` 建立 Liquid Glass 虛線子分組容器（Dashboard、全部、未整理、歸檔、近期刪除與書籤維持乾淨不干擾）。
  - 支援摺疊／展開、內聯雙擊或按鈕重命名、上下調整順序（篩選態自動鎖定真實序號）、右鍵／`Shift+F10` 選單。
  - **安全刪組**：刪除分組僅軟刪分組本身，組內卡片自動釋放回專案「未分組」區，絕不誤刪任何收藏。
- **零依賴 Pointer Events + FLIP 拖曳**：
  - 單卡與多選卡片支援書本層疊預覽、組內排序、跨子分組拖曳、拖回未分組區，以及滑入左側專案樹自動縮小為緊湊膠囊（非自訂排序下亦支援跨組／拖入左側專案）；拖曳全程鎖定抓取手勢。
- **完整生命週期管理**：
  - 卡片三檔閱讀狀態（未讀／流光在讀／已讀）、懸停編輯／歸檔／刪除、編輯彈窗聯動選擇「所屬專案」與「所屬子分組」。
  - 歸檔卡片左上角顯示已歸檔天數徽章；「近期刪除」同時涵蓋項目看板與瀏覽器書籤（保留天數倒數徽章，支援單筆／多選恢復與徹底刪除）。
- **原生側欄流暢往返**：開啟或切回全屏看板時自動關閉原生側欄；點擊左上角「返回側邊欄」可切回上一個網頁並恢復側欄，在看板頁點擊工具列圖示也可直接拉開側欄不跳頁。

### 3. 邊讀邊記與段落精準回跳（S1.1）
- **Chrome 原生分屏極簡筆記**：從全屏看板點擊卡片「筆記」，左側開啟／切換真實網頁分頁，右側自動展開與該分頁綁定的極簡 Liquid Glass 筆記面板（切去其他分頁自動隱藏、切回原分頁自動恢復；返回時靜默自動儲存並解除綁定；原生側欄不可用時自動回退看板內分欄抽屉）。
- **去噪語義區塊與雙模錨點**：自動提取正文語義區塊（`B1..B200`），同時編譯本機指紋與 W3C Text Fragment（`#:~:text=`）。
- **多入口引用**：分屏極簡筆記、側欄筆記與看板筆記抽屜皆可一鍵「引用當前選中段落」，網頁右鍵選單亦支援「引用選中段落到 DotMark 筆記」。
- **三級精準回跳**：點擊錨點 `↗` 時，原網頁已開啟則無刷新平滑居中捲動並以 2 秒黑白灰 Liquid Glass 脈衝高亮（精確引句 + 前後文 → 精確引句 → 最近標題降級並附柔和提示）；網頁未開啟或於 Obsidian 點擊時，自動透過 Text Fragment 回跳原文。

### 4. 瀏覽器書籤管理與雙向同步
- **全屏與側欄深度管理**：全屏左側手風琴式書籤樹（預設逐層展開、跨全部書籤搜尋連動顯示命中目錄與計數、右鍵重命名／刪除自訂資料夾），支援卡片編輯所屬資料夾、拖曳跨夾與同層排序、側欄「書籤居中」定位及獨立 30 天書籤近期刪除。
- **與看板徹底解耦的時間戳雙向同步**：首次同步前先由使用者選擇基準（「以瀏覽器書籤為準」或「以 DotMark 書籤為準」），同步前自動下載標準 HTML 安全備份；後續即時追蹤瀏覽器書籤增改移删日誌，搭配墓碑記錄、Web Locks 跨分頁防重入鎖與多設備收斂演算法 `mergeBookmarkStores`。

### 5. 本機備份與 Obsidian 多設備雙向同步
- **Obsidian Vault 雙向多設備同步（`Pull → Merge → Push`）**：
  - 共用看板統一收斂引擎（欄位級 HLC `fieldClock` + 90 天 `PurgeTombstone` 防復活），透過 `<subdir>/.dotmark-sync-state.json` 與雲盤衝突副本自癒實現跨設備無損同步（完整保留專案、子分組 `BoardGroup`、卡片與筆記）。
  - 按專案分目錄維護 Markdown 與單一根目錄 `Index.md`（歸檔自動遷入 `Archive/`、更名／刪除自動清理舊受管目錄），受管區塊 `<!-- dotmark:start/end -->` 內支援 `## Note` 雙向回流與 `## Highlights` 錨點導出，雙端並發衝突保留 `Note.conflictCopyMd` 供介面比對合併，**區塊外手寫內容與自訂 YAML 100% 保留**。
  - 首次連接已有 Vault 且雙方均有資料時提供「智能合併（預設）／以 Vault 為準／以本機為準」確認，並附 `.zip` 壓縮包降級下載與 `obsidian://open?` URI 直開。
- **標準備份與保序恢復**：
  - **書籤備份（Netscape HTML）**：對齊 Chrome 原生雙向標準，完整保留資料夾與書籤交錯順序及空資料夾；破壞性恢復前先預解析展示條數，確認後同步重置本機書籤庫並覆寫瀏覽器書籤。
  - **看板備份（`.dotmark.json` v3）**：包含專案、子分組 `boardGroups`、卡片自訂順序、關聯 Markdown 筆記與錨點（向後相容 v1／v2），提供明確警示的破壞性清空覆寫恢復。

### 6. BYOK AI 摘要與智能整理（S1.3）
- **多服務商自帶金鑰（BYOK）+ 內置模型**：統一 `AiProvider` 支援 **OpenAI 兼容**（涵蓋 DeepSeek／OpenRouter／本地 Ollama）、**Anthropic**、**Gemini** 與 **Chrome 內置 AI（Gemini Nano）**。
- **獨立彈窗設定與 5 項開關**：設定頁「API 設定」採獨立彈窗配置服務商／Key／Base URL／Model、按需請求 `optional_host_permissions` 與即時連通測試，搭配統一撥動開關控制 5 項 AI 能力（自動分類、AI 摘要、AI 筆記生成、整理看板、書籤整理）；API Key 嚴格留存本機 `localSecrets`，未啟用時保證零外發請求。
- **四大日常 AI 閉環**：
  - **編輯頁 AI 摘要**：卡片編輯彈窗提供一鍵生成兩行摘要按鈕（絕不主動覆蓋使用者手改摘要）。
  - **項目分類推薦**：支援手動點擊推薦或收藏後自動分類（可撤銷）。
  - **全屏整理看板 & 書籤整理**：統一「生成建議 → Diff 預覽 → 確認套用 → 一鍵撤銷」工作流。
  - **三端筆記 AI 生成**：從原文語義區塊提取結構化要點直接寫入／追加至 Markdown 正文，並復用 S1.1 `blockId` 校驗編譯防幻覺精準回跳錨點。

### 7. 設定、自動清理、診斷與熱升級
- **外觀與偏好**：簡體中文／English、淺色／深色／跟隨系統、側邊欄預設排序與瀏覽器快捷鍵直查／跳轉。
- **獨立清理策略**：「自動清理期限（7／30／90 天 + 12 小時排程）」、「清空近期刪除（二次確認徹底清除）」與「清除已讀（30／90／180 天手動或自動，絕不刪除 Obsidian 筆記）」。
- **零隱私診斷與本機熱升級**：保留 7 天固定事件代碼日誌供匯出排查；「更新來源」支援本機／雲端切換，未封裝開發版可直讀載入目錄 `manifest.json` 與 `build-meta.json` 完成原地靜默熱升級並保留全部 IndexedDB 資料。

---

## 安裝方式

### 環境需求
- **瀏覽器**：Chrome 123+ 或 Edge 123+（支援 Manifest V3 與 CSS `light-dark()`）
- **從原始碼建置（選用）**：Node.js `>= 22.12`

### 方式一：載入預編譯安裝包（推薦一般使用者）

1. 前往 [GitHub Releases](https://github.com/nodelan/DotMark/releases) 下載最新版本的 `dotmark-<version>-chrome.zip`（或 Edge 對應封裝檔）並解壓縮至固定資料夾（請勿移動或刪除此資料夾）。
2. 在瀏覽器開啟擴充功能管理頁並啟用右上角 **開發人員模式（Developer mode）**：
   - Chrome：`chrome://extensions`
   - Edge：`edge://extensions`
3. 點擊 **載入未封裝項目（Load unpacked）**，選取解壓後的資料夾。
4. 將工具列上的 **DotMark** 圖示釘選（Pin），點擊圖示或按 `Alt+Q`（macOS：`⌥Q`）即可開啟側邊面板。

### 方式二：從原始碼建置（推薦開發者）

```sh
git clone https://github.com/nodelan/DotMark.git
cd DotMark
npm ci

# 建置 Chrome 版本（輸出至 .output/chrome-mv3）
npm run build

# 建置 Edge 版本（輸出至 .output/edge-mv3）
npm run build -- --browser edge

# 如需打包帶版本號的獨立 ZIP 安裝檔
npm run zip
```

建置完成後，在 `chrome://extensions` 載入 `.output/chrome-mv3`（或在 `edge://extensions` 載入 `.output/edge-mv3`）。

### 方式三：本地固定目錄與一鍵原地熱升級

若平常將瀏覽器指向一個固定的未封裝目錄，可在建置時同步覆寫該目錄，接著於側邊欄頂欄或「設定 → 診斷資訊」點擊 **立即熱升級**，即可透過 `chrome.runtime.reload()` 原地無痛更新，完整保留擴充 ID 與所有本機資料：

```sh
DOTMARK_UNPACKED_DIR="/path/to/your/unpacked-dotmark" npm run build:local
```

---

## 權限說明

DotMark 嚴守最小權限與按需授權原則：

| 權限 | 類型 | 用途與降級行為 |
|---|---|---|
| `activeTab` / `tabs` / `scripting` / `sidePanel` / `contextMenus` / `storage` / `alarms` / `favicon` | 必要權限 | 開啟原生側邊欄與分屏筆記、使用者手勢觸發時讀取目前分頁元資料、右鍵引用段落、定時自動清理與網站圖示顯示 |
| `http://*/*`、`https://*/*` | 可選網站權限 | 僅在補抓封面、整窗收藏或正文區塊提取時由使用者手動確認授權；**拒絕後仍可正常收藏網址與編寫筆記** |
| `bookmarks` | 可選權限 | 僅在使用者主動切換至「瀏覽器書籤」或啟用「書籤同步」時請求；不啟用則完全不觸碰瀏覽器書籤 |

> 未啟用 AI 功能時，DotMark 不會向任何第三方伺服器發起外發請求（點擊雲端「檢查更新」僅由瀏覽器存取設定的更新來源）。

---

## 快捷鍵與操作流

| 快捷鍵 / 指令 | 適用場景 | 功能說明 |
|---|---|---|
| `Alt+Q`（macOS `⌥Q`） | 全局 | 開啟或收起 DotMark 側邊面板 |
| `Alt+1` | 全局 | 一鍵收藏目前分頁（閉欄時右上角顯示 Liquid Glass 浮層回饋） |
| `Alt+Shift+1` | 全局 | 收藏目前視窗中的全部網頁分頁（支援 Service Worker 喚醒續跑） |
| `dm` + `Space` | 瀏覽器網址列（Omnibox） | 即時搜尋並跳轉本機收藏網頁 |
| `⌘K` / `Ctrl+K` | 側邊欄 / 全屏看板 | 快速聚焦搜尋輸入框 |
| `⌘S` / `Ctrl+S` | 側邊欄一般模式 | 快速新增收藏或書籤（重複按鍵保留既有收藏） |
| `⌘↵` / `Ctrl+Enter` | 筆記編輯器 | 立即儲存目前 Markdown 筆記 |

> 全局快捷鍵均可在「設定 → 鍵盤快捷鍵」檢視並一鍵跳轉至 `chrome://extensions/shortcuts` 或 `edge://extensions/shortcuts` 自訂。

---

## 本機資料與隱私承諾

- **100% 本機優先**：收藏、專案、子分組、筆記與設定全部儲存在瀏覽器本機 IndexedDB（Dexie 資料庫 `dotmark`，目前 schema `v3`）；移除擴充功能時由瀏覽器一併清除。
- **封面零二進位**：封面只儲存遠端圖片 URL（搭配 `referrerPolicy="no-referrer"` 與降級占位圖），**Dexie 內絕不寫入 Base64 或 Blob 圖片**。
- **嚴格隔離本機密鑰與句柄**：閱讀捲動位置（`reading-positions`）、API Key（`localSecrets`）與本機目錄句柄（`localHandles`）永不進入任何同步、備份、匯出或診斷日誌。
- **零隱私診斷日誌**：僅記錄時間戳、固定事件代碼與擴充版本，**絕不含網址、頁面內容、筆記、書籤或原始錯誤堆疊**，且僅在使用者主動點擊匯出時下載。

---

## 技術棧與專案結構

- **框架與工具**：WXT + React 19 + TypeScript + Tailwind CSS v4（`@tailwindcss/vite`）
- **資料層**：Dexie（IndexedDB v3）+ `chrome.storage.local`（閱讀位置）
- **拖曳與視覺**：零依賴原生 Pointer Events + FLIP 動畫、本地化 `Noto Sans SC` / `JetBrains Mono` / `Material Symbols Outlined`（`.woff2`）
- **測試工具**：Vitest + `fake-indexeddb` + `linkedom`

```text
src/
├── entrypoints/    background.ts（唯一 Service Worker）、sidepanel/、board/、options/、poc/、
│                   metadata-extractor.ts 與 reading-position.ts（均按需注入，零常駐）
├── background/     collector.ts（採集與封面瀑布流）、window-capture.ts（整窗續跑）、board-tab.ts
├── core/
│   ├── ai/         統一 BYOK 多 Provider 引擎（OpenAI 兼容／Anthropic／Gemini／Chrome Nano 與 Prompts）
│   ├── db/         Dexie v3 schema、clock/projects/groups/items/notes/settings-cleanup/sync-tx、library.ts 唯一寫入門面
│   ├── sync/       書籤雙向同步、Netscape HTML / .dotmark.json v3 遷移、board-merge HLC 引擎、Obsidian Vault 同步
│   ├── lateron/    從 LaterOn（MIT）移植的 URL/元資料/閱讀位置/標籤導覽與 S1.1 段落錨點引擎
│   └── *.ts        reading-positions、bookmark-tree-index、search、formatters、update、diagnostics
└── ui/             側欄（collection.tsx）、全屏看板（board*.tsx、ai-organize-modal.tsx）、設定頁（settings*.tsx、settings-ai.tsx）、
                    原生分屏極簡筆記（pure-note-panel.tsx）、中英雙語文案與 Liquid Glass 樣式

docs/
├── DESIGN.md       視覺與互動規範（黑白灰 Liquid Glass token）
├── SYNC.md         書籤、看板／Obsidian 與未來雲端同步唯一架構規範
├── plans/          綜合專案方案與 Step 1–4 產品路線圖
└── verification/   Chrome／Edge 真機驗收紀錄
```

---

## 開發與驗證

```sh
npm run dev         # 啟動 WXT 開發模式
npm run lint        # ESLint 靜態檢查
npm run typecheck   # WXT 型別生成 + TypeScript 檢查
npm test            # Vitest 全量自動化測試（目前 53 個測試檔、482 項測試）
npm run build       # 建置 Chrome 生產包（.output/chrome-mv3）
npm run zip         # 打包帶版本號的安裝壓縮檔
```

- **Pre-commit 鉤子**：`npm ci` 會自動啟用 `.githooks/pre-commit`，提交前依序執行 `lint`、`typecheck` 與 `test`（手動啟用：`git config core.hooksPath .githooks`）。
- **協作與規範文件**：開發與代理工作規則見 [AGENTS.md](AGENTS.md)（Claude Code 透過 [CLAUDE.md](CLAUDE.md) 讀取同一份規範）；設計、同步與真機驗收見 [DESIGN.md](docs/DESIGN.md)、[SYNC.md](docs/SYNC.md) 與 [docs/verification/](docs/verification/full-screen-board.md)。
- **技術實驗頁**：開發模式下可從 `chrome-extension://<擴充 ID>/poc.html` 檢視目錄句柄與內建模型實驗。[第 1 週技術驗證](docs/verification/week-1-poc.md) · [Chrome 驗收](docs/verification/week-1-chrome.md)

---

## 路線圖與版本演進

DotMark 採用 **Open Core** 路線，目前正按序推進 **Step 1（免費開源純本機閉環）**，完整規劃見 [綜合專案方案](docs/plans/2026-12-06-dotmark-project-plan.md) 與 [產品願景與四步路線圖](docs/plans/2026-12-11-dotmark-product-vision-and-roadmap.md)：

- [x] **基線底座（`0.1.1`–`0.1.57`）**：側邊面板、全屏 Dashboard／項目看板／書籤管理、書籤與 Obsidian 雙向同步、本地熱升級與 Tier S/A 效能重構
- [x] **S1.0（`0.1.58`）**：現網止血修復、`library.ts` / `board.tsx` 無損拆分、Dexie `v2` 清理死索引
- [x] **S1.1（`0.1.59`–`0.1.65`）**：段落精準回跳與「邊讀邊記」、右鍵引用、Obsidian `## Highlights` 與全倉精修
- [x] **S1.2（`0.1.66`）**：專案資料夾內虛線子分組（`BoardGroup`、Dexie `v3`、跨組拖曳、`.dotmark.json` v3 與 HLC 合併）
- [x] **S1.3（`0.1.67`–`0.1.70`）**：BYOK AI 摘要與智能整理（OpenAI 兼容 / Anthropic / Gemini / Chrome Nano、彈窗式 API 設定與 5 項撥動開關、看板／書籤 Diff 預覽整理、編輯頁 AI 摘要、三端筆記 AI 生成正文寫入並接 S1.1 回跳）
- [ ] **S1.3.1（下一項）**：AI 可靠性加固（API 調通門禁、餘額／Token 靜動態提示與 Chrome Nano 完善）與全屏非破壞性「AI 視圖（Lens）」
- [ ] **S1.3.5**：首屏分包瘦身、`_locales` 多語言清單、剔除生產 `poc`，搶先公測上架 Chrome Web Store / Edge Add-ons（`v0.2.0`）
- [ ] **S1.4**：主動式多模態素材卡片（YouTube 內嵌播放、圖片燈箱、Markdown 卡片、禁 iframe 優雅分屏）
- [ ] **S1.5**：偵探節點畫布初版（專案內「網格 ↔ 畫布」切換、自由連線與匯總節點）
- [ ] **S1.6**：Step 1 正式版（`v1.0.0`）全鏈路真機驗收與開源發佈

### 版本交付規則
只要修改程式碼，就會遞增 `package.json`（同步 `package-lock.json`）版本號、將版本號寫入提交訊息，並在同一個提交上建立 `v<版本號>` 標籤（可用 `git describe --tags` 核對）；僅修改文件不升版。`npm run zip` 產生的安裝包亦帶有版本號。

<details>
<summary>展開完整版本演進紀錄（v0.1.6 – v0.1.70）</summary>

- **`0.1.67`–`0.1.70`**：完成 **S1.3** BYOK AI 摘要與智能整理能力層及交互打磨——新建 `src/core/ai/` 統一 `AiProvider`（OpenAI 兼容／Anthropic／Gemini／Chrome Nano）、獨立彈窗式 API 配置與 5 項統一撥動開關、後台 6 條 `DOTMARK_AI_*` 守衛路由、編輯網頁 AI 摘要按鈕、項目分類推薦、全屏整理看板與書籤 Diff 預覽／一鍵撤銷、三端筆記 AI 生成直接寫入 Markdown 正文並復用 S1.1 `blockId` 精準回跳錨點、移除筆記文字／圖文切換並統一簡約筆記圖示與側欄返回鍵。
- **`0.1.66`**：完成 **S1.2** 全屏看板資料夾內虛線子分組（`BoardGroup`、Dexie `v3`、具體專案虛線玻璃分組容器、跨組與未分組拖曳、多選移動與編輯彈窗聯動下拉、安全刪組釋放卡片、`.dotmark.json` v3 與 HLC／Obsidian 同步兼容）。
- **`0.1.60`–`0.1.65`**：修復錨點刪除復活與滾動條、統一錨點卡片等高兩行並精簡引用按鈕、將側欄筆記角標遷至看板卡片右上角並新增當前頁活動筆記條、修復全倉 82 項缺陷並完成跨模組複用精簡。
- **`0.1.59`**：完成 **S1.1** 段落精準回跳與「邊讀邊記」（去噪正文區塊提取 `B1..B200`、雙模 `NoteAnchor` + W3C Text Fragment `#:~:text=`、三級定位無刷新 2 秒脈衝高亮與改版降級提示、右鍵引用與 Obsidian `## Highlights`）。
- **`0.1.58`**：完成 **S1.0** 現網止血與單體瘦身（設定頁 `mountedRef` 守衛與併發測試加固、Open Core 美元方案預覽、Dexie `v2` 清理 `*tags` 死索引、`library.ts` 與 `board.tsx` 無損領域拆分）。
- **`0.1.57`**：完成 Tier S／A 效能重構（`scrollY` 移出 `db.items`、`BoardCard` 漸進掛載、書籤樹索引與搜尋／格式化共用快取）。
- **`0.1.45`–`0.1.56`**：新增 Dashboard 焦點視圖（`Item.inDashboard` 全鏈路適配）、收藏夾 A2 按需單站補抓與靜默刷新、統一虛框 FLIP 拖曳、歸檔／近期刪除多選與重複收藏恢復確認、側欄筆記左右圖示切換預設閱讀模式。
- **`0.1.41`–`0.1.44`**：全站卡片拖曳重構為零依賴 Pointer Events 並鎖定 `grabbing` 手勢；書籤 HTML 與看板 `.dotmark.json` 升級為明確警示的破壞性清空覆寫恢復（書籤恢復兩步覆寫瀏覽器書籤）；完整對齊 Chrome 原生 Netscape HTML 雙向保序與空資料夾結構。
- **`0.1.37`–`0.1.40`**：新增「本地更新／雲端更新」切換與未封裝開發版原地熱升級（`npm run build:local`）；新增側邊欄頂欄隱藏式更新提示膠囊、診斷資訊改為常駐展開卡片、合併 DB 事務與同步層共用投影。
- **`0.1.32`–`0.1.36`**：確立 [docs/SYNC.md](docs/SYNC.md) 唯一同步規範；落地時間戳雙向書籤同步（首次同步基準選擇、自動前置備份與 `mergeBookmarkStores`）；落地看板統一收斂引擎 `board-merge.ts`（欄位級 HLC、`PurgeTombstone`）與 Obsidian 雙層多設備雙向同步（`.dotmark-sync-state.json`、`Note.conflictCopyMd`、三選一初始合併與同步模組三層拆分）。
- **`0.1.21`–`0.1.31`**：對齊 Stitch 設定頁版面與對稱卡片結構、7 天診斷日誌與匯出、獨立自動清理期限／清空近期刪除／清除已讀、Obsidian 樹狀目錄與 `Archive/` 同步、`Alt+Q` 側邊欄快捷鍵、閉欄收藏浮層提示與卡片左上角資料夾／歸檔天數徽章。
- **`0.1.8`–`0.1.20`**：全屏項目看板對齊 Stitch、Chrome 原生分屏極簡筆記、書籤手風琴目錄樹與全局搜尋連動、多選書本層疊拖曳、歸檔與 30 天書籤／看板近期刪除、卡片編輯彈窗與側欄分類固定排序。
- **`0.1.6`**：側邊面板定稿基線（雙視圖、當前頁收藏、排序、主題、中英文與基礎 Markdown 筆記）。

</details>

---

## 授權條款

程式碼採用 **Apache-2.0** 授權條款；`DotMark` 名稱與官方標誌為保留品牌資產。詳見 [LICENSE](LICENSE) 與 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)（含 LaterOn MIT 授權聲明）。
