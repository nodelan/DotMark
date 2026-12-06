# DotMark

DotMark 是面向 Chrome 與 Edge 的本地網頁收藏擴充功能。Phase 1 的第一個里程碑提供瀏覽器側邊面板與本機收藏資料庫。[綜合專案方案](docs/plans/2026-12-06-dotmark-project-plan.md)

## 開發與載入

需要 Node.js 22.12 或更新版本，以及支援 Manifest V3 與 `light-dark()` 的 Chromium 123 或更新版本。

```sh
npm ci
npm run build
```

在 Chrome 開啟 `chrome://extensions`，啟用開發人員模式，選擇 `載入未封裝項目`，選取 `.output/chrome-mv3`。已載入此目錄時，直接在擴充功能卡片按重新載入。點擊工具列的 DotMark 圖示可開啟側邊面板，切換分頁時面板會顯示目前網頁。

Edge 使用 `npm run build -- --browser edge` 建置，再從 `edge://extensions` 載入 `.output/edge-mv3`。

## 功能

側邊面板依照 Stitch 的「DotMark — Chrome 扩展弹窗2」更新。點擊右上角筆記圖示可編寫 Markdown 筆記，點擊左上角 DotMark 標誌可收藏此視窗、切換外觀或調整排序。[Stitch 視覺驗收紀錄](docs/verification/week-1-stitch-popup.md)

- 「項目看板」可依看板篩選本機收藏。標誌選單提供自訂排序、最新收藏優先和按來源網域排序。自訂模式支援卡片僅上下拖曳排序（與全屏看板共享虛線占位樣式與 FLIP 動畫），也可逐項上移或下移，順序留存在本機。
- 點擊側邊面板右上角的全屏圖示可開啟「全屏項目看板」，並自動關閉右側原生側邊面板（切回看板分頁時亦保持關閉）；在全屏看板頁點擊工具列插件圖示，或點擊左側選單欄 DotMark 標誌右側的「返回側邊欄」按鈕，均可切回上一個開啟側邊欄的網頁並恢復側邊欄模式。以四欄網格瀏覽收藏，依看板、標籤及閱讀狀態篩選；左側專案支援右鍵（或 `Shift+F10`）重命名與刪除。從封面或標題拖曳，虛線占位卡會顯示預計位置，放開後寫入順序。可多選移動、歸檔及恢復刪除；「近期刪除」同時支援項目看板與瀏覽器書籤（30 天內可恢復或徹底刪除，書籤近期刪除沿用書籤列表排版）。卡片上的「筆記」採 Chrome 原生分屏：左側開啟／切換真實網頁分頁，右側自動彈出與該分頁綁定的極簡 Liquid Glass 筆記視窗（僅保留頂部返回與編輯／預覽切換、記筆記區與底部儲存鍵；切換其他普通分頁自動隱藏、切回原分頁自動恢復；點擊返回時靜默自動儲存、解除分頁極簡筆記綁定並保留網頁分頁，之後再點該分頁會恢復為正常側邊欄；原生側欄不可用時回退為看板內分欄編輯畫面）。[看板驗收紀錄](docs/verification/full-screen-board.md)
- 「瀏覽器書籤」在授權後顯示瀏覽器現有的網頁書籤與資料夾；側邊欄與全屏看板的可編輯書籤卡片右側皆提供修改（標題／網址）與刪除按鈕（刪除前確認並移入「近期刪除」，支援撤銷與恢復），並支援將書籤拖入其他資料夾或拖曳調整同層順序。側邊欄書籤視圖底部附「顯示標籤定位」按鈕，點擊即可還原目錄展開狀態並將目前分頁書籤捲動居中顯示。全屏看板的「書籤列」總覽只列出直屬資料夾，選取資料夾後預設只展開該層（直屬網址與摺疊的一級子目錄），點擊子目錄可逐層展開；左側自訂書籤資料夾亦支援右鍵重命名與刪除（資料夾內書籤同步收錄進近期刪除）。
- 側邊欄筆記模式與分屏極簡筆記皆自動偵測內容異動：內容為空時按鈕置灰禁用，無變更時維持顯示「已儲存」，有修改時立即切回「儲存筆記」（未收藏網頁在筆記模式輸入並儲存時會自動收藏到項目看板）。
- `Alt+1` 收藏目前網頁，`Alt+Shift+1` 收藏目前視窗中的網頁。可在 `chrome://extensions/shortcuts` 檢查與調整快捷鍵。
- 在網址列輸入 `dm` 並按空白鍵，即可搜尋本機收藏。
- 點擊工具列圖示時，Chrome 會暫時授權讀取當前分頁的封面和摘要。首次從側邊欄確認時即一次性授權全部網站（可選權限），後續新增收藏與整窗收藏不再重複彈出權限請求；若拒絕，仍可收藏網址及筆記。[Chrome 的網站存取權限](https://developer.chrome.com/docs/extensions/reference/api/permissions)
- 重新開啟缺封面的收藏時，若目前可讀取網頁，DotMark 會嘗試補上封面。也可在目前網頁卡片點擊「補抓封面」重試。
- 單頁收藏與筆記先存入 IndexedDB。若封面需要向網站補抓，側邊面板先顯示網站 Logo，找到封面後自動更新。封面連結失效時也會顯示 Logo。

## 本機資料與隱私

收藏、筆記、專案與設定都存在瀏覽器本機的 IndexedDB（Dexie，資料庫 `dotmark`），不連伺服器、沒有帳號，也沒有遙測。封面只保存網址，不保存圖片內容；未設定 AI 時不會發出任何外部請求。移除擴充功能時，瀏覽器會一併清除這些本機資料。

## 專案結構

```text
src/entrypoints/   background（Service Worker）、sidepanel、board（全屏看板）、poc
src/background/    頁面採集、整窗收藏、Omnibox
src/core/          Dexie 資料層（db/）與 LaterOn 移植的純邏輯（lateron/）
src/ui/            React 元件、中英文字串（messages*.ts）、Liquid Glass 樣式
docs/              設計基線（DESIGN.md）、專案總綱與設計方案（plans/）、真機驗收紀錄（verification/）
```

視覺與互動規範見 [docs/DESIGN.md](docs/DESIGN.md)，排期與驗收標準見[專案總綱](docs/plans/2026-12-06-dotmark-project-plan.md)，協作與代理規則見 [AGENTS.md](AGENTS.md)。

## 驗證

```sh
npm run lint
npm run typecheck
npm test
npm run zip
```

目前 14 個測試檔、120 項測試。實體快捷鍵、網址列下拉、Edge 原生行為、整窗授權對話框與 Chrome 原生側邊面板排版的驗收方式見[第 1 週 Chrome 驗收](docs/verification/week-1-chrome.md)。

版本庫附了 pre-commit 鉤子（`.githooks/pre-commit`），提交前會依序執行 lint、typecheck 與測試。`npm ci` 時由 `prepare` 自動啟用，手動啟用可執行：

```sh
git config core.hooksPath .githooks
```

臨時跳過：`SKIP_PRE_COMMIT=1 git commit ...`

需要瀏覽器操作（開網頁、截圖、點擊、擷取頁面資料、驗收網頁行為）時，優先使用 ego-lite（`ego-browser`），執行前先跑 `ego-browser skill` 取得目前版本的用法。只有 ego-lite 不適用的情況（例如必須載入未封裝的 Chrome／Edge 擴充功能、使用 Chrome 原生側邊面板）才改用 Chrome，並在驗收記錄註明原因。

協作與代理（Agent）的工作規則集中在 [AGENTS.md](AGENTS.md)（Claude Code 會透過 [CLAUDE.md](CLAUDE.md) 讀取同一份內容）。

目錄句柄與內建模型的實驗頁可從 `chrome-extension://<擴充功能 ID>/poc.html` 開啟。[第 1 週技術驗證](docs/verification/week-1-poc.md) · [Chrome 驗收](docs/verification/week-1-chrome.md)

## 版本

只要修改程式碼，就必須遞增 `package.json` 的版本號，讓每個版本都對應到一個 git 提交；只改文件時不需要升版。流程如下：

1. 修改 `package.json` 的 `version`（`package-lock.json` 同步更新）。
2. 提交時把版本號寫進提交訊息，例如 `feat: 全屏看板（0.1.8）`。
3. 在同一個提交上打同名標籤 `v<版本號>`（如 `v0.1.8`），可用 `git describe --tags` 確認目前程式碼對應的版本。

`npm run zip` 的封裝檔同樣帶版本號，不得沿用舊版本號覆蓋既有安裝包。

側邊面板以 `0.1.6` 為定稿基線。全屏項目看板於 `0.1.8` 對齊 Stitch 畫板，`0.1.9` 更新拖曳占位與書籤目錄，`0.1.10` 補齊開看板關閉側欄、書籤一級預設顯示及左側目錄右鍵選單，`0.1.11` 新增側邊欄首次確認即一次性授權全部網站、側邊欄項目看板卡片僅上下拖曳排序，以及全屏看板點擊筆記改採 Chrome 原生分屏，`0.1.12` 將分屏右側升級為與網頁分頁綁定的極簡 Liquid Glass 筆記視窗，`0.1.13` 補齊瀏覽器書籤卡片修改／刪除與確認提示、全屏「近期刪除」支援瀏覽器書籤列表與恢復、全屏模式點擊工具列圖示或標誌右側按鈕返回上一個側邊欄網頁、筆記儲存按鈕內容變更偵測與自動收藏，以及極簡筆記點擊返回後解除綁定恢復正常側邊欄，`0.1.14` 修復刪除類紅色按鈕與閱讀狀態篩選膠囊樣式、近期刪除切回書籤目錄跳轉、空筆記禁用儲存按鈕、側邊欄書籤跨資料夾拖曳與底部「顯示標籤定位」按鈕、全屏看板多選拖曳、拖曳滑入左側選單自動縮小預覽膠囊、「書籤整理」更名以及全屏看板豎向等高統一卡片尺寸。Note 段落回跳、AI、設定頁、書籤同步及資料匯出仍在[排期](docs/plans/2026-12-06-dotmark-project-plan.md)中。

## 授權

程式碼採用 Apache-2.0。DotMark 名稱與官方標誌為保留品牌資產。[授權條款](LICENSE) · [第三方授權](THIRD_PARTY_NOTICES.md)
