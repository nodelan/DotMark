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

側邊面板依照 Stitch 的「DotMark — Chrome 扩展弹窗2」更新。點擊右上角筆記圖示可編寫 Markdown 筆記，點擊左上角 DotMark 標誌可收藏此視窗、切換外觀或調整排序。[Stitch 視覺驗收紀錄](docs/verification/week-1-stitch-popup.md)

- 「項目看板」可依看板篩選本機收藏。標誌選單提供自訂排序、最新收藏優先和按來源網域排序。自訂模式可逐項上移或下移，順序留存在本機。
- 「瀏覽器書籤」在授權後顯示瀏覽器現有的網頁書籤與資料夾。預設自訂模式沿用瀏覽器順序，也可按加入日期或來源網域排列各資料夾內的書籤。
- `Alt+1` 收藏目前網頁，`Alt+Shift+1` 收藏目前視窗中的網頁。可在 `chrome://extensions/shortcuts` 檢查與調整快捷鍵。
- 在網址列輸入 `dm` 並按空白鍵，即可搜尋本機收藏。
- 點擊工具列圖示時，Chrome 會暫時授權讀取當前分頁的封面和摘要。從側邊面板收藏未授權的網站時，DotMark 會請求該網站的權限。若拒絕，仍可收藏網址及筆記。[Chrome 的網站存取權限](https://developer.chrome.com/docs/extensions/reference/api/permissions)
- 重新開啟缺封面的收藏時，若目前可讀取網頁，DotMark 會嘗試補上封面。也可在目前網頁卡片點擊「補抓封面」重試。
- 單頁收藏與筆記先存入 IndexedDB。若封面需要向網站補抓，側邊面板先顯示網站 Logo，找到封面後自動更新。封面連結失效時也會顯示 Logo。

## 驗證

```sh
npm run lint
npm run typecheck
npm test
npm run zip
```

版本庫附了 pre-commit 鉤子（`.githooks/pre-commit`），提交前會依序執行 lint、typecheck 與測試。`npm ci` 時由 `prepare` 自動啟用，手動啟用可執行：

```sh
git config core.hooksPath .githooks
```

臨時跳過：`SKIP_PRE_COMMIT=1 git commit ...`

目錄句柄與內建模型的實驗頁可從 `chrome-extension://<擴充功能 ID>/poc.html` 開啟。[第 1 週技術驗證](docs/verification/week-1-poc.md) · [Chrome 驗收](docs/verification/week-1-chrome.md)

## 授權

程式碼採用 Apache-2.0。DotMark 名稱與官方標誌為保留品牌資產。[授權條款](LICENSE) · [第三方授權](THIRD_PARTY_NOTICES.md)
