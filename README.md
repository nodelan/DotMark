<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>面向 Chrome 與 Edge 的本機網頁收藏、伴隨筆記、全屏項目看板與非破壞性 AI 整理擴充功能</strong>
</p>

<p align="center"><a href="https://github.com/nodelan/DotMark/releases"><img src="https://img.shields.io/badge/version-v0.1.96-111111?style=flat-square" alt="Version v0.1.96" /></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-444444?style=flat-square" alt="License Apache-2.0" /></a> <a href="#安裝方式"><img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge-222222?style=flat-square" alt="Chrome & Edge MV3" /></a> <a href="#核心功能"><img src="https://img.shields.io/badge/i18n-ZH%20%C2%B7%20EN%20%C2%B7%20JA%20%C2%B7%20ES-3f51b5?style=flat-square" alt="4 Languages" /></a> <a href="#本機資料與隱私承諾"><img src="https://img.shields.io/badge/storage-Local--First-0a7a42?style=flat-square" alt="Local-First" /></a> <a href="#開發與驗證"><img src="https://img.shields.io/badge/tests-540%20passed-2b6cb0?style=flat-square" alt="540 tests passed" /></a></p>

<p align="center">
  <a href="#介面與互動演示">介面演示</a> ·
  <a href="#核心功能">核心功能</a> ·
  <a href="#安裝方式">安裝方式</a> ·
  <a href="#快捷鍵與操作流">快捷鍵</a> ·
  <a href="#本機資料與隱私承諾">隱私承諾</a> ·
  <a href="#開發與驗證">開發與驗證</a> ·
  <a href="#路線圖與版本演進">路線圖與版本</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase/board-groups-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase/board-groups-light.png" />
    <img src="docs/assets/showcase/board-groups-light.png" alt="DotMark 全屏項目看板與虛線子分組" width="100%" />
  </picture>
</p>

---

**DotMark** 採用黑白灰 **Liquid Glass** 工具骨架搭配 **M3 冷靛藍**在讀與 AI 語彙，將「低摩擦一鍵收藏」「原網頁段落精準回跳筆記」「全屏項目看板與虛線子分組」「非破壞性『傳統｜AI』雙視角與雙欄樹狀連線整理」以及「瀏覽器書籤／Obsidian 雙向互通」整合在單一 Manifest V3 擴充功能中，原生支援 **簡體中文、English、日本語、Español** 四種語言。

所有收藏、筆記、專案與設定均保存在瀏覽器本機 IndexedDB（Dexie），**無帳號、無遙測、無雲端強制依賴**；專案與書籤資料夾支援一鍵「隱私模式」，徹底隔絕任何 AI 請求。

---

## 目錄

- [介面與互動演示](#介面與互動演示)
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

## 介面與互動演示

### 互動動圖（GIF）

#### 1. 全屏看板：Dashboard → 虛線子分組 → 非破壞性「AI 視角」與 AI 收藏夾 → 雙欄樹狀連線整理
> 示範 `v0.1.96` 完整主線工作流：從 Dashboard 切入專案虛線子分組與隱私專案、一鍵切換 M3 冷靛藍非破壞性「AI 視角」（含 `+1` 徽章與 AI 虛擬子分組）與獨立 AI 收藏夾，再回到未整理區開啟「雙欄樹狀連線 AI 整理彈窗」即時檢視貝塞爾對應連線。

<p align="center">
  <img src="docs/assets/showcase/board-workflow.gif" alt="DotMark 全屏看板、非破壞性 AI 視角、AI 收藏夾與雙欄樹狀連線整理演示" width="100%" />
</p>

#### 2. 原生側邊面板：卡片角標與活動筆記長條 → S1.1 段落回跳筆記 → 卡片編輯聯動
> 示範新版去膠囊頂欄、當前頁卡片右上角筆記圖示與正下方快捷筆記長條、一鍵進入實時儲存筆記與 `↘ 引用選中` 原文錨點，以及在卡片編輯彈窗聯動選擇 AI 摘要與子分組。

<p align="center">
  <img src="docs/assets/showcase/sidepanel-note.gif" alt="DotMark 側邊面板、卡片快捷筆記條、段落回跳筆記與編輯彈窗演示" width="420" />
</p>

---

### 核心介面截圖（`v0.1.96`）

|                淺色模式 Liquid Glass（虛線子分組 + 隱私專案鎖標）                 |                    深色模式 Liquid Glass（自動跟隨系統）                    |
| :--------------------------------------------------------------: | :-------------------------------------------------------------: |
| ![DotMark 全屏看板淺色模式](docs/assets/showcase/board-groups-light.png) | ![DotMark 全屏看板深色模式](docs/assets/showcase/board-groups-dark.png) |

|                  非破壞性「AI 視角」（冷靛藍虛擬子分組與虛擬看板）                   |                      雙欄樹狀連線 AI 整理彈窗（即時貝塞爾連線預覽）                       |
| :-----------------------------------------------------------: | :------------------------------------------------------------------: |
| ![DotMark 非破壞性 AI 視角](docs/assets/showcase/board-ai-view.png) | ![DotMark 雙欄樹狀連線 AI 整理彈窗](docs/assets/showcase/ai-tree-organize.png) |

| Dashboard 焦點總控台 | 設定頁：四語下拉、4 項快捷鍵與 BYOK AI 連通門禁 |
| :---: | :---: |
| ![DotMark Dashboard 焦點視圖](docs/assets/showcase/dashboard-light.png) | ![DotMark 設定頁四語與 BYOK AI 管理](docs/assets/showcase/settings-ai.png) |

#### 側邊面板 × 段落精準回跳筆記 × 編輯彈窗三景一覽

<p align="center">
  <img src="docs/assets/showcase/sidepanel-and-note.png" alt="DotMark 側邊面板、卡片快捷筆記條、S1.1 段落回跳筆記與卡片編輯彈窗" width="100%" />
</p>

---

## 為什麼選擇 DotMark

| 維度 | 傳統書籤 / 雲端稍後閱讀 | DotMark（本機優先） |
|---|---|---|
| **視覺整理** | 純文字清單或單層資料夾，難以回顧 | **Dashboard 焦點總控台 + 全屏卡片看板 + 專案內虛線子分組**，支援零依賴 FLIP 順滑拖曳 |
| **安全 AI 整理** | 強制覆寫目錄或綁定雲端訂閱 | **非破壞性「傳統｜AI」雙視角 + 雙欄樹狀連線預覽**，支援專案與書籤「隱私模式」排除、一鍵撤銷 |
| **邊讀邊記** | 筆記與原網頁割裂，回查段落費時 | **Chrome 原生分屏極簡筆記 + 實時自動儲存 + 段落精準回跳**，點擊錨點無刷新居中捲動並以 2 秒脈衝高亮原文 |
| **資料主權** | 綁定帳號與專有雲端格式 | **100% 本機 IndexedDB**，免費互通 **Chrome 標準 HTML 書籤**、**`.dotmark.json` v3** 與 **Obsidian Vault** |
| **工具體驗** | 依賴外連字型、單一語系與慢速載入 | 零 CDN 本地字型與圖示、支援淺色／深色／跟隨系統、**中／英／日／西四語界面** |

---

## 核心功能

### 1. 原生側邊面板（Side Panel）
- **簡潔頂欄與雙視圖切換**：去膠囊化頂欄搭配建築折角書籤 Logo，支援「項目看板」與「瀏覽器書籤」雙視圖即時切換；切換分頁自動偵測目前網頁是否已收藏，跨年收藏日期自動以年月顯示。
- **快速收藏與分類聯動**：一鍵收藏目前網頁或整窗分頁；開啟已收藏於項目看板的網頁時，分類列自動切換並捲動至所屬專案（含「未整理」），點擊分類維持固定順序不跳動。
- **低干擾拖曳與排序**：支援自訂排序（僅上下拖曳排序、附虛線占位與 FLIP 動畫）、最新收藏優先與按來源網域排序。
- **卡片右上角筆記入口與活動頁快捷條**：
  - 項目看板卡片有筆記時，筆記圖示常駐**卡片右上角**且可直接點擊進入筆記（點擊當前頁卡片立即切入側欄筆記；點擊其他頁卡片自動切往該頁並進入筆記）。
  - 當前開啟的網頁若有筆記，其列表卡片正下方自動出現一行**快捷筆記長條**（預覽首行正文），點擊即進入筆記；切入筆記模式後可透過筆記面板內返回按鈕隨時回到列表。
  - 筆記預設以閱讀模式開啟並支援實時自動儲存，未收藏網頁直接記筆記也會自動完成收藏。
- **缺封面自動補抓與隱藏式更新感知**：採 7 層網頁封面瀑布流（含 YouTube 4 級縮圖降級與網站 Logo 兜底）；頂欄僅在偵測到可用更新時顯示更新膠囊，本地模式支援一鍵原地熱升級。

### 2. 全屏項目看板與 Dashboard
- **Dashboard 焦點總控台與極簡工具列**：跨專案聚焦當前重要網頁，工具列功能鍵左移對齊、精簡冗餘篩選鈕並統一按鈕高度；卡片閱讀狀態採三檔切換（未讀／冷靛藍流光在讀／已讀）。
- **專案內虛線子分組（`BoardGroup`）**：
  - 進入任一具體專案活躍看板後，可點擊 `+ 新增分組` 建立 Liquid Glass 虛線子分組容器（Dashboard、未整理、歸檔、近期刪除與書籤維持乾淨不干擾）。
  - 支援摺疊／展開、內聯雙擊或按鈕重命名、上下調整順序（篩選態自動鎖定真實序號）、右鍵／`Shift+F10` 選單。
  - **安全刪組**：刪除分組僅軟刪分組本身，組內卡片自動釋放回專案「未分組」區，絕不誤刪任何收藏。
- **專案隱私模式**：透過左側專案目錄右鍵選單可一鍵開啟／關閉「隱私模式」，私密專案將標示鎖定圖示並徹底排除於 AI 整理與 AI 視角之外。
- **零依賴 Pointer Events + FLIP 拖曳**：
  - 單卡與多選卡片支援書本層疊預覽、組內排序、跨子分組拖曳、拖回未分組區，以及滑入左側專案樹自動縮小為緊湊膠囊（非自訂排序下亦支援跨組／拖入左側專案）；拖曳全程鎖定抓取手勢。
- **完整生命週期與側欄往返**：
  - 懸停快速編輯／歸檔／刪除，編輯彈窗聯動選擇「所屬專案」與「所屬子分組」；歸檔卡片顯示已歸檔天數徽章，「近期刪除」同時涵蓋項目看板與瀏覽器書籤（保留天數倒數徽章，支援單筆／多選恢復與徹底刪除）。
  - 開啟或切回全屏看板時自動關閉原生側欄；點擊左上角「返回側邊欄」可切回上一個網頁並恢復側欄，在看板頁點擊工具列圖示也可直接拉開側欄不跳頁。

### 3. 邊讀邊記與段落精準回跳（S1.1）
- **Chrome 原生分屏極簡筆記**：從全屏看板點擊卡片「筆記」，左側開啟／切換真實網頁分頁，右側自動展開與該分頁綁定的極簡 Liquid Glass 筆記面板（切去其他分頁自動隱藏、切回原分頁自動恢復；返回時靜默自動儲存並解除綁定；原生側欄不可用時自動回退看板內分欄抽屜）。
- **實時自動儲存與安全覆蓋保護**：側欄、分屏與看板三端筆記統一支援編輯實時自動儲存（切換／關閉前自動兜底寫入）；若已有手寫內容時觸發 AI 生成，會先跳出「追加／覆蓋」確認，絕不靜默沖掉手寫筆記。
- **去噪語義區塊與雙模錨點**：自動提取正文語義區塊（`B1..B200`），同時編譯本機指紋與 W3C Text Fragment（`#:~:text=`）。
- **多入口引用與三級精準回跳**：三端筆記頂部皆提供附右下箭頭圖示的「引用選中」按鈕，網頁右鍵選單亦支援「引用選中段落到 DotMark 筆記」；點擊錨點 `↗` 時，原網頁已開啟則無刷新平滑居中捲動並以 2 秒 Liquid Glass 脈衝高亮（精確引句 + 前後文 → 精確引句 → 最近標題降級並附柔和提示），未開啟或於 Obsidian 點擊時自動透過 Text Fragment 回跳原文。

### 4. 瀏覽器書籤管理與雙向同步
- **全屏與側欄深度管理**：全屏左側手風琴式書籤樹搭配頂部**可點擊斜槓麵包屑導航**，支援跨全部書籤搜尋連動命中目錄與計數、**左側直接新建資料夾與右鍵新建子資料夾**、右鍵重命名／刪除自訂資料夾、卡片編輯所屬資料夾、拖曳跨夾與同層排序、側欄「書籤居中」定位及獨立 30 天書籤近期刪除。
- **收藏夾隱私模式**：可針對敏感書籤資料夾一鍵設為「隱私模式」，徹底排除於 AI 書籤整理與 AI 收藏夾視角之外。
- **與看板徹底解耦的時間戳雙向同步**：首次同步前先由使用者選擇基準（「以瀏覽器書籤為準」或「以 DotMark 書籤為準」），同步前自動下載標準 HTML 安全備份；後續即時追蹤瀏覽器書籤增改移刪日誌，搭配墓碑記錄、Web Locks 跨分頁防重入鎖與多設備收斂演算法 `mergeBookmarkStores`。

### 5. 本機備份與 Obsidian 多設備雙向同步
- **Obsidian Vault 雙向多設備同步（`Pull → Merge → Push`）**：
  - 共用看板統一收斂引擎（欄位級 HLC `fieldClock` + 90 天 `PurgeTombstone` 防復活），透過 `<subdir>/.dotmark-sync-state.json` 與雲盤衝突副本自癒實現跨設備無損同步（完整保留專案、子分組 `BoardGroup`、卡片與筆記）。
  - 按專案分目錄維護 Markdown 與單一根目錄 `Index.md`（歸檔自動遷入 `Archive/`、更名／刪除自動清理舊受管目錄），受管區塊 `<!-- dotmark:start/end -->` 內支援 `## Note` 雙向回流與 `## Highlights` 錨點導出，雙端並發衝突保留 `Note.conflictCopyMd` 供介面比對合併，**區塊外手寫內容與自訂 YAML 100% 保留**。
  - 首次連接已有 Vault 且雙方均有資料時提供「智能合併（預設）／以 Vault 為準／以本機為準」確認，並附 `.zip` 壓縮包降級下載與 `obsidian://open?` URI 直開。
- **標準備份與保序恢復**：
  - **書籤備份（Netscape HTML）**：對齊 Chrome 原生雙向標準，完整保留資料夾與書籤交錯順序及空資料夾；破壞性恢復前先預解析展示條數，確認後同步重置本機書籤庫並覆寫瀏覽器書籤。
  - **看板備份（`.dotmark.json` v3）**：包含專案、子分組 `boardGroups`、卡片自訂順序、關聯 Markdown 筆記與錨點（向後相容 v1／v2），提供明確警示的破壞性清空覆寫恢復。

### 6. BYOK AI 摘要、雙欄整理與非破壞性「傳統｜AI」雙視角（S1.3 / S1.3.1）
- **三大 BYOK 服務商**：統一 `AiProvider` 支援 **OpenAI 兼容**（涵蓋 DeepSeek／OpenRouter／本地 Ollama，本機位址可免填 Key）、**Anthropic** 與 **Gemini**。
- **連通門禁與靜動態雙健康提示**：
  - 設定頁「API 設定」採獨立 Liquid Glass 彈窗配置服務商／Key／Base URL／Model 並按需申請主機權限；**必須先通過「測試連通」才解鎖下方 AI 開關**（修改或清除配置會立即重新鎖定）。
  - 內建靜默零 Token 被動探活（已驗證的 OpenAI 兼容服務商於設定頁觸發）與靜動態雙健康狀態提示，細分顯示正常、餘額不足、上下文超長、金鑰失效、頻率受限與網路異常。
  - 設定頁精簡為 **3 項核心控制**（項目分類「手動／自動」、AI 摘要開關、AI 筆記生成開關）；API Key 嚴格留存本機 `localSecrets`，未啟用時保證零外發請求。
- **非破壞性「傳統｜AI」雙視角（Board & Bookmark AI Lens）**：
  - **全屏看板 AI 視角**：頂部一鍵切換「傳統｜AI」視角，零寫入預覽 AI 聚類的虛擬專案資料夾與專案內虛擬子分組（優先匹配既有專案與既有子分組）；內建增量快取、SWR 秒開預熱、**3 路並發分批**與二分降級容錯，切回傳統模式 100% 維持原有結構與排序。
  - **純本機獨立 AI 收藏夾視圖**：不改動任何瀏覽器書籤即可在「AI 收藏夾」檢視單分支手風琴多級目錄樹與斜槓麵包屑，附頁內安全說明與「再次整理」入口。
- **雙欄樹狀連線 AI 整理彈窗**：看板「未整理」分類、具體專案分組與傳統收藏夾書籤欄／單資料夾整理，全面統一為**雙欄樹狀連線預覽彈窗**（左右對照原結構與建議目標、支援自訂改名、確認套用與一鍵撤銷），並自動跳過已開啟隱私模式的專案與資料夾。
- **日常單項 AI 輔助**：
  - **編輯頁 AI 摘要**：卡片編輯彈窗一鍵生成兩行摘要（絕不主動覆蓋使用者手改摘要）。
  - **項目分類推薦**：支援手動點擊推薦或收藏後自動分類（可撤銷）。
  - **三端筆記 AI 生成**：從原文語義區塊提取結構化 Markdown 要點寫入／追加至筆記正文，並復用 S1.1 `blockId` 校驗編譯防幻覺精準回跳錨點。

### 7. 設定、四語系、自動清理、診斷與雙通道更新
- **外觀與四語本地化**：透過 Liquid Glass 下拉選單即時切換 **简体中文／English／日本語／Español**；支援淺色／深色／跟隨系統主題、側邊欄預設排序與統一狀態徽章／彈窗材質。
- **獨立清理策略**：「自動清理期限（7／30／90 天 + 12 小時排程）」、「清空近期刪除（二次確認徹底清除）」與「清除已讀（30／90／180 天手動或自動，絕不刪除 Obsidian 筆記）」。
- **零隱私診斷與雙通道更新**：保留 7 天固定事件代碼日誌供匯出排查；「更新來源」支援 **本機更新**（直讀載入目錄 `manifest.json` 與 `build-meta.json` 一鍵原地靜默熱升級，保留全部 IndexedDB 資料）與 **GitHub Releases 線上更新檢查**（自動識別可用更新、已是最新、超前版本、尚無發佈、私有倉庫與 API 限流）。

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
4. 將工具列上的 **DotMark** 圖示釘選（Pin），點擊圖示或按 `Alt+A`（macOS：`⌥A`）即可開啟側邊面板。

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
| `http://*/*`、`https://*/*` | 可選網站權限 | 僅在補抓封面、整窗收藏、正文區塊提取或呼叫自訂 AI 端點時由使用者手動確認授權；**拒絕後仍可正常收藏網址與編寫筆記** |
| `bookmarks` | 可選權限 | 僅在使用者主動切換至「瀏覽器書籤」或啟用「書籤同步」時請求；不啟用則完全不觸碰瀏覽器書籤 |

> 未啟用 AI 功能時，DotMark 不會向任何第三方伺服器發起外發請求（點擊雲端「檢查更新」僅由瀏覽器存取 GitHub Releases 更新來源）。

---

## 快捷鍵與操作流

| 快捷鍵 / 指令 | 適用場景 | 功能說明 |
|---|---|---|
| `Alt+A`（macOS `⌥A`） | 全局 | 開啟或收起 DotMark 側邊面板 |
| `Alt+S`（macOS `⌥S`） | 全局 | 一鍵收藏目前分頁（閉欄時右上角顯示 Liquid Glass 浮層回饋） |
| `⌘K` / `Ctrl+K` | 側邊欄 / 全屏看板 | 快速聚焦搜尋輸入框 |
| `⌘S` / `Ctrl+S` | 側邊欄一般模式 | 快速新增收藏或書籤（重複按鍵保留既有收藏） |
| `dm` + `Space` | 瀏覽器網址列（Omnibox） | 即時搜尋並跳轉本機收藏網頁 |
| `⌘↵` / `Ctrl+Enter` | 筆記編輯器 | 立即儲存目前 Markdown 筆記（日常編輯亦支援實時自動儲存） |

> 全局快捷鍵均可在「設定 → 鍵盤快捷鍵」檢視並一鍵跳轉至 `chrome://extensions/shortcuts` 或 `edge://extensions/shortcuts` 自訂。

---

## 本機資料與隱私承諾

- **100% 本機優先**：收藏、專案、子分組、筆記與設定全部儲存在瀏覽器本機 IndexedDB（Dexie 資料庫 `dotmark`，目前 schema `v3`）；移除擴充功能時由瀏覽器一併清除。
- **封面零二進位**：封面只儲存遠端圖片 URL（搭配 `referrerPolicy="no-referrer"` 與降級占位圖），**Dexie 內絕不寫入 Base64 或 Blob 圖片**。
- **嚴格隔離本機密鑰與句柄**：閱讀捲動位置（`reading-positions`）、API Key（`localSecrets`）、本機目錄句柄、AI 健康紀錄、AI 視角快取與隱私模式清單（`localHandles`）永不進入任何同步、備份、匯出或診斷日誌。
- **專案與收藏夾隱私模式**：標記為隱私模式的專案與書籤資料夾絕不會被納入任何 AI 整理、AI 分類或 AI 視角請求。
- **零隱私診斷日誌**：僅記錄時間戳、固定事件代碼與擴充版本，**絕不含網址、頁面內容、筆記、書籤或原始錯誤堆疊**，且僅在使用者主動點擊匯出時下載。

---

## 技術棧與專案結構

- **框架與工具**：WXT + React 19 + TypeScript + Tailwind CSS v4（`@tailwindcss/vite`）
- **資料層**：Dexie（IndexedDB v3）+ `chrome.storage.local`（閱讀位置）
- **拖曳與視覺**：零依賴原生 Pointer Events + FLIP 動畫、本地化 `Noto Sans SC` / `JetBrains Mono` / `Material Symbols Outlined`（`.woff2`）
- **多語系**：內建 `zh-CN` / `en` / `ja` / `es` 四語文案包
- **測試工具**：Vitest + `fake-indexeddb` + `linkedom`

```text
src/
├── entrypoints/    background.ts（唯一 Service Worker）、sidepanel/、board/、options/、poc/、
│                   metadata-extractor.ts 與 reading-position.ts（均按需注入，零常駐）
├── background/     collector.ts（採集與封面瀑布流）、window-capture.ts（整窗續跑）、board-tab.ts、omnibox.ts、save-toast.ts
├── core/
│   ├── ai/         統一 BYOK 多 Provider 引擎（openai / anthropic / gemini / provider / prompts / health / lens / bookmark-lens）
│   ├── db/         Dexie v3 schema、clock/projects/groups/items/notes/settings-cleanup/sync-tx、library.ts 唯一寫入門面
│   ├── sync/       書籤雙向同步、Netscape HTML / .dotmark.json v3 遷移、board-merge HLC 引擎、Obsidian Vault 同步
│   ├── lateron/    從 LaterOn（MIT）移植的 URL/元資料/閱讀位置/標籤導覽與 S1.1 段落錨點引擎
│   └── *.ts        reading-positions、bookmark-tree-index、bookmark-trash、search、formatters、update、diagnostics、note-split
└── ui/             側欄（collection.tsx）、全屏看板與雙視角（board*.tsx、board-ai-lens.tsx、ai-bookmark-lens-view.tsx）、
                    雙欄樹狀連線 AI 整理（board-ai-tree-modal.tsx、bookmark-folder-ai-modal.tsx、ai-tree-connector.ts、ai-organize-modal.tsx）、
                    目錄右鍵與隱私模式（board-directory-menu.tsx）、設定頁（settings*.tsx）、原生分屏極簡筆記（pure-note-panel.tsx）、
                    四語文案（messages.ts / board-messages.ts / board-ai-lens-messages.ts / shared-messages.ts）與 Liquid Glass 樣式

docs/
├── DESIGN.md       視覺與互動規範（黑白灰 Liquid Glass + M3 冷靛藍 token）
├── SYNC.md         書籤、看板／Obsidian 與未來雲端同步唯一架構規範
├── assets/         README 介面截圖與互動演示 GIF（showcase/）
├── brand/          DotMark 品牌標誌資產（logo.svg）
├── plans/          綜合專案方案與 Step 1–4 產品路線圖
└── verification/   Chrome／Edge 真機驗收紀錄
```

---

## 開發與驗證

```sh
npm run dev         # 啟動 WXT 開發模式
npm run lint        # ESLint 靜態檢查
npm run typecheck   # WXT 型別生成 + TypeScript 檢查
npm test            # Vitest 全量自動化測試（目前 60 個測試檔、540 項測試）
npm run build       # 建置 Chrome 生產包（.output/chrome-mv3）
npm run zip         # 打包帶版本號的安裝壓縮檔
```

- **Pre-commit 鉤子**：`npm ci` 會自動啟用 `.githooks/pre-commit`，提交前依序執行 `lint`、`typecheck` 與 `test`（手動啟用：`git config core.hooksPath .githooks`）。
- **協作與規範文件**：開發與代理工作規則見 [AGENTS.md](AGENTS.md)（Claude Code 透過 [CLAUDE.md](CLAUDE.md) 讀取同一份規範）；設計、同步與真機驗收見 [DESIGN.md](docs/DESIGN.md)、[SYNC.md](docs/SYNC.md) 與 [docs/verification/](docs/verification/full-screen-board.md)。
- **技術實驗頁**：開發模式下可從 `chrome-extension://<擴充 ID>/poc.html` 檢視目錄句柄與模型實驗。[第 1 週技術驗證](docs/verification/week-1-poc.md) · [Chrome 驗收](docs/verification/week-1-chrome.md)

---

## 路線圖與版本演進

DotMark 採用 **Open Core** 路線，目前正按序推進 **Step 1（免費開源純本機閉環）**，完整規劃見 [綜合專案方案](docs/plans/2026-12-06-dotmark-project-plan.md) 與 [產品願景與四步路線圖](docs/plans/2026-12-11-dotmark-product-vision-and-roadmap.md)：

- [x] **基線底座（`0.1.1`–`0.1.57`）**：側邊面板、全屏 Dashboard／項目看板／書籤管理、書籤與 Obsidian 雙向同步、本地熱升級與 Tier S/A 效能重構
- [x] **S1.0（`0.1.58`）**：現網止血修復、`library.ts` / `board.tsx` 無損拆分、Dexie `v2` 清理死索引
- [x] **S1.1（`0.1.59`–`0.1.65`）**：段落精準回跳與「邊讀邊記」、右鍵引用、Obsidian `## Highlights` 與全倉精修
- [x] **S1.2（`0.1.66`）**：專案資料夾內虛線子分組（`BoardGroup`、Dexie `v3`、跨組拖曳、`.dotmark.json` v3 與 HLC 合併）
- [x] **S1.3（`0.1.67`–`0.1.70`）**：BYOK AI 摘要與智能整理能力層、彈窗式 API 設定、編輯頁 AI 摘要與三端筆記 AI 生成接 S1.1 回跳
- [x] **S1.3.1（`0.1.71`–`0.1.96`）**：筆記實時自動儲存與覆蓋確認、GitHub 線上更新檢查、API 連通門禁與靜動態健康偵測、非破壞性「傳統｜AI」看板與獨立 AI 收藏夾雙視角（增量快取 + SWR 預熱 + 3 路並發分批）、雙欄樹狀連線 AI 整理彈窗、專案與書籤隱私模式、四語本地化（中／英／日／西）、精簡 4 項快捷鍵與 M3 冷靛藍視覺／Liquid Glass 材質統一
- [ ] **S1.3.5（下一項）**：首屏分包瘦身、`_locales` 多語言清單、剔除生產 `poc`，搶先公測上架 Chrome Web Store / Edge Add-ons（`v0.2.0`）
- [ ] **S1.4**：主動式多模態素材卡片（YouTube 內嵌播放、圖片燈箱、Markdown 卡片、禁 iframe 優雅分屏）
- [ ] **S1.5**：偵探節點畫布初版（專案內「網格 ↔ 畫布」切換、自由連線與匯總節點）
- [ ] **S1.6**：Step 1 正式版（`v1.0.0`）全鏈路真機驗收與開源發佈

### 版本交付規則
只要修改程式碼，就會遞增 `package.json`（同步 `package-lock.json`）版本號、將版本號寫入提交訊息，並在同一個提交上建立 `v<版本號>` 標籤（可用 `git describe --tags` 核對）；僅修改文件不升版。`npm run zip` 產生的安裝包亦帶有版本號。

<details>
<summary>展開完整版本演進紀錄（v0.1.6 – v0.1.96）</summary>

- **`0.1.91`–`0.1.96`**：新增**收藏夾與看板專案隱私模式**、傳統收藏夾左側新建資料夾與右鍵新建子資料夾；完成**四語本地化（簡體中文／English／日本語／Español）**與設定頁語言下拉選單；精簡設定頁冗餘 AI 整理開關至 3 項核心控制；精簡常用快捷鍵至 4 項（`Alt+A`／`Alt+S`／`⌘K`／`⌘S`）；統一設定頁狀態徽章、Liquid Glass 下拉與彈窗材質並清理死樣式。
- **`0.1.82`–`0.1.90`**：落地 **M3 冷靛藍** AI 與在讀統一視覺體系；新增收藏夾頂部可點擊斜槓麵包屑導航、精簡冗餘篩選鈕並左移工具列；重做**雙欄樹狀連線 AI 整理彈窗**並統一覆蓋書籤欄、單資料夾與看板未整理／專案分組（抽出共用 `useTreeConnector`）；AI 收藏夾改為單分支手風琴展開；修復 AI 快取誤失效並落地 **SWR 秒開預熱與 3 路並發分批**。
- **`0.1.74`–`0.1.81`**：移除環境受限的 Chrome 內置 Gemini Nano 並精簡為三大 BYOK 服務商；重構全屏「傳統｜AI」雙視角與**純本機獨立 AI 收藏夾視圖**（支援多級目錄樹、頁內安全說明、再次整理、增量快取、分片與二分降級容錯）；側欄頂欄去膠囊化、跨年日期顯示年月並換裝新版建築折角書籤 Logo。
- **`0.1.71`–`0.1.73`**：筆記升級為實時自動儲存與 AI 覆蓋／追加確認；移除舊套餐登入 UI 並接入 GitHub Releases 線上更新檢查；落地 **S1.3.1** AI 連通驗證門禁、零 Token 被動探活、靜動態異常雙提示與首版非破壞性看板 AI 視角（Lens）。
- **`0.1.67`–`0.1.70`**：完成 **S1.3** BYOK AI 摘要與智能整理能力層——新建 `src/core/ai/` 統一 `AiProvider`、獨立彈窗式 API 設定、後台守衛路由、編輯頁 AI 摘要、項目分類推薦、整理預覽／撤銷與三端筆記 AI 生成接 S1.1 回跳錨點。
- **`0.1.66`**：完成 **S1.2** 全屏看板資料夾內虛線子分組（`BoardGroup`、Dexie `v3`、具體專案虛線玻璃分組容器、跨組與未分組拖曳、多選移動與編輯彈窗聯動下拉、安全刪組釋放卡片、`.dotmark.json` v3 與 HLC／Obsidian 同步兼容）。
- **`0.1.60`–`0.1.65`**：修復錨點刪除復活與滾動條、統一錨點卡片等高兩行並精簡引用按鈕（新增右下箭頭圖示）、將側欄筆記角標遷至項目看板卡片右上角可點擊並新增當前頁活動筆記長條、修復全倉 82 項缺陷並完成跨模組複用精簡。
- **`0.1.59`**：完成 **S1.1** 段落精準回跳與「邊讀邊記」（去噪正文區塊提取 `B1..B200`、雙模 `NoteAnchor` + W3C Text Fragment `#:~:text=`、三級定位無刷新 2 秒脈衝高亮與改版降級提示、右鍵引用與 Obsidian `## Highlights`）。
- **`0.1.58`**：完成 **S1.0** 現網止血與單體瘦身（設定頁 `mountedRef` 守衛與併發測試加固、Dexie `v2` 清理 `*tags` 死索引、`library.ts` 與 `board.tsx` 無損領域拆分）。
- **`0.1.57`**：完成 Tier S／A 效能重構（`scrollY` 移出 `db.items`、`BoardCard` 漸進掛載、書籤樹索引與搜尋／格式化共用快取）。
- **`0.1.45`–`0.1.56`**：新增 Dashboard 焦點視圖（`Item.inDashboard` 全鏈路適配）、收藏夾 A2 按需單站補抓與靜默刷新、統一虛框 FLIP 拖曳、歸檔／近期刪除多選與重複收藏恢復確認、以及側欄筆記左右圖示切換預設閱讀模式。
- **`0.1.41`–`0.1.44`**：全站卡片拖曳重構為零依賴 Pointer Events 並鎖定 `grabbing` 手勢；書籤 HTML 與看板 `.dotmark.json` 升級為明確警示的破壞性清空覆寫恢復（書籤恢復兩步覆寫瀏覽器書籤）；完整對齊 Chrome 原生 Netscape HTML 雙向保序與空資料夾結構。
- **`0.1.37`–`0.1.40`**：新增「本地更新／雲端更新」切換與未封裝開發版原地熱升級（`npm run build:local`）；新增側邊欄頂欄隱藏式更新提示膠囊、診斷資訊改為常駐展開卡片、合併 DB 事務與同步層共用投影。
- **`0.1.32`–`0.1.36`**：確立 [docs/SYNC.md](docs/SYNC.md) 唯一同步規範；落地時間戳雙向書籤同步（首次同步基準選擇、自動前置備份與 `mergeBookmarkStores`）；落地看板統一收斂引擎 `board-merge.ts`（欄位級 HLC、`PurgeTombstone`）與 Obsidian 雙層多設備雙向同步（`.dotmark-sync-state.json`、`Note.conflictCopyMd`、三選一初始合併與同步模組三層拆分）。
- **`0.1.21`–`0.1.31`**：對齊 Stitch 設定頁版面與對稱卡片結構、7 天診斷日誌與匯出、獨立自動清理期限／清空近期刪除／清除已讀、Obsidian 樹狀目錄與 `Archive/` 同步、閉欄收藏浮層提示與卡片左上角資料夾／歸檔天數徽章。
- **`0.1.8`–`0.1.20`**：全屏項目看板對齊 Stitch、Chrome 原生分屏極簡筆記、書籤手風琴目錄樹與全局搜尋連動、多選書本層疊拖曳、歸檔與 30 天書籤／看板近期刪除、卡片編輯彈窗與側欄分類固定排序。
- **`0.1.6`**：側邊面板定稿基線（雙視圖、當前頁收藏、排序、主題、中英文與基礎 Markdown 筆記）。

</details>

---

## 授權條款

程式碼採用 **Apache-2.0** 授權條款；`DotMark` 名稱與官方標誌為保留品牌資產。詳見 [LICENSE](LICENSE) 與 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)（含 LaterOn MIT 授權聲明）。
