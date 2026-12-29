# Privacy Policy — DotMark

*Last updated: December 25, 2026*

DotMark is a local-first browser extension for Microsoft Edge and Google Chrome. Your privacy is a core part of the product—not an afterthought.

## 1. Local-First Storage (Zero Developer Collection)
- **No accounts, no tracking, no analytics**: DotMark does not require registration, does not collect telemetry or usage analytics, and does not transmit your browsing history or saved items to DotMark servers.
- **100% local browser storage**: Saved web pages, project boards, sub-groups, Markdown notes, and extension preferences are stored locally in your browser's IndexedDB (`dotmark`) and extension storage. Uninstalling DotMark deletes this local data.
- **Cover images**: DotMark stores only remote image URLs (loaded without referrer headers) rather than saving binary images into your local database.

## 2. How Permissions Are Used
- **Core permissions (`sidePanel`, `activeTab`, `tabs`, `scripting`, `contextMenus`, `storage`, `alarms`, `favicon`)**: Used strictly to display the native side panel and split-screen notes, save the active page when you trigger it, capture paragraph quotes on request, run scheduled local trash cleanup, and display site favicons. DotMark does not inject persistent background content scripts into websites.
- **Optional `bookmarks` permission**: Requested only when you open the Browser Bookmarks view or enable Bookmark Sync. Bookmark sync and HTML export never include your notes.
- **Optional website access (`http://*/*`, `https://*/*`)**: Requested on demand when you enrich page covers, capture paragraph anchors, or connect a custom AI endpoint. If declined, you can still save URLs and write notes normally.

## 3. Optional Bring-Your-Own-Key (BYOK) AI
- AI features are **off by default**. When AI is not configured, DotMark makes zero outbound AI network requests.
- If you choose to configure your own API key (OpenAI-compatible services, Anthropic, Google Gemini, or a local Ollama server), requests are sent **directly from your browser to the endpoint you configured**—never through a DotMark proxy server.
- Your API keys are stored solely in local browser storage (`localSecrets`) and are never included in backups, Obsidian exports, or diagnostic logs.
- Any project board or bookmark folder marked with **Privacy Mode** is excluded from all AI views and AI organization requests.

## 4. Local Folder, WebDAV &amp; Git Sync, and Backups
- **Obsidian Vault sync**: Uses the browser's File System Access API strictly on the local folder you explicitly pick. Directory handles remain local to your browser.
- **Optional WebDAV &amp; Git sync**: Disabled by default. If you configure your own WebDAV server (e.g., Nextcloud, Jianguoyun, NAS) or Git repository (GitHub, Gitea, GitLab), DotMark requests host access only for that server and communicates **directly between your browser and your own endpoint**. Optional one-click GitHub sign-in uses OAuth Device Flow directly between your browser and GitHub (`github.com` / `api.github.com`) with no DotMark backend server or client secret. Optional client-side end-to-end encryption (AES-GCM) encrypts snapshots before upload; passwords, tokens, and encryption passphrases stay in local `localSecrets` and are never sent to DotMark.
- **Exports &amp; backups**: Standard HTML bookmark backups, `.dotmark.json` board backups, and optional `.dotmark-sync.json` sync recovery profile files (with recommended client-side AES-256-GCM passphrase encryption) are generated and stored strictly locally on your device—never uploaded to DotMark. Regular board/bookmark exports exclude local-only fields (reading scroll positions, API keys, sync credentials, and local handles).
- **Diagnostics**: Optional local 7-day diagnostic logs record only timestamps, fixed event codes, and version strings—never URLs, page titles, notes, or credentials.

## 5. Data Sharing & Changes
- DotMark never sells, rents, or transfers user data to third parties.
- If future versions introduce optional cloud or account-based features, they will remain strictly opt-in and this Privacy Policy will be updated before release.

## 6. Contact
For privacy questions or support, please open an issue at:
https://github.com/nodelan/DotMark/issues

---

# 隐私政策（简体中文摘要）

*最后更新：2026 年 12 月 25 日*

DotMark 是一款面向 Microsoft Edge 与 Google Chrome 的本地优先浏览器扩展：

1. **100% 本地存储，零追踪**：无需注册账号、无任何埋点与遥测统计，你的收藏网页、项目看板、子分组、Markdown 笔记与偏好设置全部存储在浏览器本地 IndexedDB 中；卸载扩展即随浏览器清除。
2. **最小权限按需申请**：核心权限仅用于你主动触发的侧边栏收藏、分屏笔记、右键引用段落与定时清理回收站，无常驻网页注入脚本；书签权限与网站访问权限均为可选，拒绝后依然可以正常收藏网址和记笔记。
3. **可选自带 Key（BYOK）AI**：默认关闭且零外发请求；仅当你主动配置自己的服务商 API Key 或本地 Ollama 时，由浏览器直连你指定的接口，不经过 DotMark 中转。API Key 仅保存在本机，永不导出；开启「隐私模式」的项目或书签文件夹会被彻底排除在所有 AI 功能之外。
4. **本地与自托管同步及零隐私日志**：Obsidian 同步仅读写你明确授权的本地目录；可选的 WebDAV / Git 同步默认关闭，开启后仅由浏览器直连你自己指定的网盘或代码仓库（支持客户端端到端加密），可选的 GitHub 一键登录采用 OAuth Device Flow 由浏览器直连 GitHub 完成授权（无 DotMark 后端服务器、无 `client_secret`），凭证仅存本机绝不中转。常规导出与备份自动剔除阅读位置、密钥与本地句柄；可选导出的 `.dotmark-sync.json` 同步配置恢复文件严格保存在用户本机（推荐使用独立口令经客户端 AES-256-GCM 加密），仅用于重装或换机恢复，绝不外发；本地 7 天诊断日志仅含时间戳、事件码与版本号，绝不记录网址、标题或笔记内容。
5. **变更说明与联系**：DotMark 绝不出售或向第三方转让用户数据。若未来版本新增可选云端或账号功能，将保持完全自愿开启并在发布前提前更新本政策。如有疑问可通过 GitHub Issues 联系：https://github.com/nodelan/DotMark/issues 。
