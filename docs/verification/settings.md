# 設定頁驗收

## 0.1.40 卡片指針、側邊欄頂欄更新提示、AI 卡片不可點擊與診斷常駐展開

- 本輪使用 macOS ego-lite（`Profile 2`，擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn`）從 `0.1.39` 原地覆寫升級至 `0.1.40`，升級前後 IndexedDB（`dotmark`）六張資料表筆數完全一致：`projects: 8`、`items: 22`、`notes: 1`、`bookmarkMap: 1260`、`localHandles: 17`、`settings: 1`；`chrome.developerPrivate.getExtensionInfo` 回報 `version: 0.1.40`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`。
- **全站卡片指針**：實測全屏看板 `.board-card`／`.board-card-open` 與側邊欄 `.pin-card`／`.pin-open`（含 `draggable="true"` 狀態）計算樣式皆為 `cursor: pointer`，僅按住拖曳時切為 `cursor: grabbing`。
- **設定頁 AI 卡片與診斷區塊**：`#ai` 無 `tabindex`，點擊標題與區塊後 `document.activeElement` 保持 `BODY` 且內部停用按鈕為 `cursor: default`；「診斷資訊」改為常駐展開 `<section class="settings-diagnostics">`（無 `<details>` 折疊控制），版本與更新來源直接可見。
- **側邊欄頂欄更新膠囊與原地熱升級**：最新版狀態下頂欄 `[data-testid="sidepanel-update-button"]` 預設隱藏；未刷新 `sidepanel.html` 下重新 `npm run build` 產生新 `buildId` 並同步至載入目錄，觸發 `focus` 後 `DotMark` 右側立即出現「● 更新」膠囊（單行無折行）；點擊後靜默完成 `chrome.runtime.reload()` 原地熱升級（不額外彈出設定頁、零錯誤），重開側邊欄後按鈕恢復隱藏且收藏資料零遺失。
- Lint、型別檢查與 28 個測試檔共 259 項測試全部通過。

## 0.1.37 本地更新／雲端更新切換與本機熱升級

- 本輪使用 macOS ego-lite（`Profile 2`，擴充 ID `pjljbigmabbfimbmhdlibngdflmeofdn`）完成從 `0.1.36` 原地覆寫升級至 `0.1.37`，並實測未封裝開發版「本地更新／雲端更新」切換、即時讀盤檢出與一鍵熱升級。
- 升級前後 IndexedDB（`dotmark`）六張資料表筆數完全一致：`projects: 8`、`items: 22`、`notes: 1`、`bookmarkMap: 1260`、`localHandles: 16`、`settings: 1`；`chrome.developerPrivate.getExtensionInfo` 回報 `version: 0.1.37`、`state: ENABLED`、`runtimeErrors: []`、`manifestErrors: []`。
- 開啟 `options.html` 展開「診斷資訊」，開發版預設選中「本地更新」，點擊「檢查更新」顯示「當前已是最新本地構建（0.1.37）。」；未刷新設定頁的情況下重新執行 `npm run build` 產生新 `buildId` 並以 `scripts/sync-local-build.mjs` 同步覆寫至載入目錄，再次點擊「檢查更新」立即檢出新構建並顯示主按鈕「立即熱升級」。
- 點擊「立即熱升級」觸發 `chrome.runtime.reload()` 後，後台於原視窗自動重新開啟 `options.html#updates`、展開診斷區塊並顯示「已熱重載本地構建（0.1.37）。」；點擊「雲端更新／本地更新」膠囊切換按鈕可即時切換並清除舊狀態，全程零 `runtimeErrors`。
- Lint、型別檢查與 27 個測試檔共 249 項測試全部通過。

## 0.1.23 快捷鍵、診斷日誌與更新檢查

- 本輪使用 macOS Chrome `158.0.8127.108` 與隔離暫存設定檔 `profile-uDbHu4`，透過 Chrome DevTools 載入正式建置。按鍵由 macOS Core Graphics 傳給隔離的 Chrome 程序，並讀取 IndexedDB 或焦點以核對結果。
- `⌥1` 收藏當前的測試網頁。`⌥⇧1` 收藏同視窗中另外兩個測試網頁。兩組按鍵與 `chrome.commands.getAll()` 的實際註冊一致。
- `⌘K` 在剛打開的看板及取得焦點的原生側欄聚焦搜尋。`⌘S` 在一般側欄收藏測試網頁，再按一次仍保留。`⌘Enter` 在一般側欄筆記和全屏看板開啟的原生分屏筆記中皆可儲存，已讀回實際筆記內容。
- 展開「診斷資訊」後可見版本、更新按鈕與日誌清單。對擴充選項頁按收藏快捷鍵後記錄 `NO_WEB_PAGE`，重新整理設定仍能下載包含成功與失敗記錄的 JSON。測試網址與筆記內容沒有進入檔案。桌面淺色與 390 px 深色版面均可操作，窄版沒有水平溢出。
- 點擊「檢查更新」後，Chrome 中的未封裝版本已開啟專案的版本標籤頁。受瀏覽器管理的安裝以測試替身覆蓋已有最新版本、發現更新、限流與失敗。商店實際更新、Windows 按鍵和 Edge 原生互動仍待驗收。
- Lint、型別檢查與 16 個測試檔的 143 項測試通過。Chrome／Edge ZIP 通過完整性檢查。

### ego-lite 原生擴充補驗

- macOS ego-lite `0.6.4.31`（Chromium `158.0.8127.89`）在既有設定檔內沿用載入路徑和擴充 ID，從 `0.1.10` 升級到 `0.1.23`。升級前後的 IndexedDB 內容比對一致，保留 3 筆收藏、1 筆筆記和 1 個專案。
- 在專用測試 Space，兩組瀏覽器快捷鍵起初未指派。設定 `⌥1` 與 `⌥⇧1` 後，以 macOS 按鍵事件驗證單頁收藏與整窗收藏，並讀回兩張整窗測試頁。看板及原生側欄的 `⌘K` 均聚焦搜尋欄。
- 驗證 `sidePanel.open()` 產生原生 `SIDE_PANEL` 上下文，並縮窄當前網頁視窗。側欄的 `⌘S` 收藏本機測試頁，重複按鍵保留收藏，`⌘Enter` 儲存手寫筆記。重載擴充後讀回 4 筆測試收藏與筆記，再清除僅供驗收的資料，重新比對原有紀錄。臨時工具列快捷鍵已清除。

### Chrome 原地升級補驗

- macOS Chrome `158.0.8127.108` 在獨立設定檔 `profile-cMPdA8` 載入 `0.1.22`，建立一筆收藏與手寫筆記，並將主題設為深色。以同一路徑載入 `0.1.23` 後，擴充 ID、收藏、筆記及偏好記錄逐項比對一致。兩版使用相同的 IndexedDB schema。
- 日常 Chrome 設定檔使用固定的未封裝目錄 `~/Library/Application Support/DotMark/chrome-mv3` 安裝 `0.1.23`，已開啟設定頁。安裝時此設定檔沒有已安裝的舊版 DotMark。

### Orca 內建瀏覽器補驗

- 在 macOS Orca `1.4.295` 的獨立設定檔 `DotMark 0.1.23 QA` 載入 `0.1.23`，由 Orca 的擴充功能「選項」開啟設定頁。`orca-cli` 的快照和點擊命令對擴充頁回傳 `Target.createTarget: Not supported`，使用 `orca eval` 完成頁面內操作。
- 設定頁讀取到 `⌥1`、`⌥⇧1` 兩組瀏覽器命令及三組介面內快捷鍵。用 `orca keypress` 發送兩組收藏快捷鍵時，測試網頁收到了可信的按鍵事件，收藏計數及快捷鍵日誌均未改變。以上僅確認 Orca 的測試結果。macOS Chrome 的原生按鍵驗收見上節。
- 在沒有可收藏網頁的視窗觸發整窗收藏後，看到 `save-window · NO_WEB_PAGE`，並讀回實際下載的 JSON。版本旁的「檢查更新」開啟專案版本標籤頁，沒有登入 GitHub 的隔離設定檔收到私有儲存庫的 404。

## 0.1.22 Stitch 畫板對照及原生擴充驗收

- 從 Stitch 匯出「DotMark — 設置」原始 HTML，以 1280 px 截圖核對居中欄寬、六個主區塊、套餐卡片、外觀膠囊、雙欄快捷鍵與收藏夾子卡片。另檢查 390 px 英文淺色與中文深色，頁面可完整捲動且沒有水平溢出。[Stitch 畫板](https://stitch.google.com/projects/7647866805299044569?screenId=node_10411021281794231648)
- ego-lite 無法檢查未封裝擴充及原生快捷鍵頁，因此使用 macOS Chrome `158.0.8127.108`、Chrome DevTools 和獨立設定檔 `profile-zbGZRT` 載入正式建置。驗證看板往返、AI 齒輪跳轉並聚焦、選擇偏好後重開仍保留，以及原生側欄讀取語言、主題及排序。
- 快捷鍵與瀏覽器實際註冊值一致，修改入口可開啟原生快捷鍵頁。帳號、套餐、AI、收藏夾同步及資料管理的待啟用操作皆停用。診斷仍可展開，設定頁驗收期間未載入 HTTP／HTTPS 資源。
- Lint、型別檢查及 16 個測試檔共 137 項測試通過，Chrome／Edge ZIP 通過完整性檢查。Edge 原生互動和實體按鍵未在本輪驗證。

## 0.1.21 Chrome 原生擴充驗收

- 使用 macOS Chrome `158.0.8127.108` 無頭模式及獨立暫存設定檔 `profile-JFhvLA`。ego-lite 無法載入未封裝擴充功能或操作瀏覽器原生快捷鍵頁，因此使用 Chrome DevTools 載入正式建置的 `.output/chrome-mv3`。
- 從全屏看板左下角開啟設定並返回看板，另由 AI 齒輪進入 AI 區塊並確認焦點落在該區。Manifest 已註冊可獨立開啟的擴充選項頁。
- 切換中英文、深色及側欄按來源排序後，直接讀回 IndexedDB 的偏好紀錄。重新整理及另外開啟設定分頁後，偏好仍保留。全屏看板及原生側邊面板套用語言與主題，側欄選單顯示按來源排序已選取。
- 設定頁顯示的 `⌥1` 和 `⌥⇧1` 與 `chrome.commands.getAll()` 一致，修改入口開啟 Chrome 原生快捷鍵頁。自動化測試涵蓋未分配快捷鍵及返回設定頁後重新讀取配置。
- 「診斷資訊」顯示安裝版本與本機收藏數。自動化測試確認收藏數包含已歸檔網頁，排除近期刪除。設定頁驗收期間沒有載入 HTTP／HTTPS 資源。
- 以現有看板的黑白灰玻璃樣式核對 1280 px 英文淺色和 390 px 中文深色，圖示完整，窄版沒有水平溢出。
- Lint、型別檢查和 16 個測試檔共 137 項測試通過。Chrome／Edge ZIP 通過完整性檢查。Edge 原生互動與實體按鍵未在本輪驗證。
