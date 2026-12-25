<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>把越存越乱的浏览器书签，变成视觉项目看板、分屏笔记和 Obsidian 知识库——全部运行在 Chrome / Edge 本地。</strong>
</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center"><a href="https://microsoftedge.microsoft.com/addons/detail/dotmark/pnmeamdighlfhppaalkgcmaipllojfnc"><img src="https://img.shields.io/badge/Edge%20%E5%95%86%E5%BA%97-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85-0078D7?style=flat-square&logo=microsoftedge&logoColor=white" alt="从 Microsoft Edge 商店一键安装" /></a> <a href="https://github.com/nodelan/DotMark/releases"><img src="https://img.shields.io/github/v/release/nodelan/DotMark?label=release&color=111111&style=flat-square" alt="最新发行版" /></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/nodelan/DotMark?color=444444&style=flat-square" alt="Apache-2.0 协议" /></a> <a href="https://github.com/nodelan/DotMark/stargazers"><img src="https://img.shields.io/github/stars/nodelan/DotMark?color=3f51b5&style=flat-square" alt="GitHub Stars" /></a> <a href="#快速开始"><img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge-222222?style=flat-square" alt="Chrome & Edge" /></a> <a href="#核心功能"><img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20ZH%20%C2%B7%20JA%20%C2%B7%20ES-3f51b5?style=flat-square" alt="四语界面" /></a> <a href="#隐私承诺"><img src="https://img.shields.io/badge/storage-Local--First-0a7a42?style=flat-square" alt="本地优先" /></a> <a href="#开发者"><img src="https://img.shields.io/badge/tests-733%20passed-2b6cb0?style=flat-square" alt="733 项测试通过" /></a></p>

<p align="center"><a href="#为什么选择-dotmark">为什么用 DotMark</a> · <a href="#核心功能">核心功能</a> · <a href="#自带-ai完全可选">AI（可选）</a> · <a href="#快速开始">快速开始</a> · <a href="#常用快捷键与权限">快捷键与权限</a> · <a href="#隐私承诺">隐私承诺</a> · <a href="#常见问题">常见问题</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase/hero-light.png" />
    <img src="docs/assets/showcase/hero-light.png" alt="DotMark 全屏项目看板与侧边面板" width="100%" />
  </picture>
</p>

---

**DotMark** 是一个装在 Chrome / Edge 里的本地优先收藏与阅读工具。它把密密麻麻的文字书签变成带封面的视觉看板，支持用 AI 帮你整理日积月累的旧收藏，边看网页边在右侧分屏记笔记，还能无缝同步到 Obsidian。

不用注册账号、没有云端绑定、不收集任何数据。不配 AI 也能 100% 离线使用，原生支持 **English、简体中文、日本語、Español**。

---

## 为什么选择 DotMark？

- **换浏览器，书签不再带不走。** 从 Chrome 换到 Edge、换新电脑，或者在公司和个人账号间切换时，原生书签总是绑死在单一浏览器里，手动迁移还容易乱掉顺序。用 DotMark，你的书签、看板和笔记都能一键保序导出，或者通过 Obsidian、WebDAV 或私有 Git 仓库多端同步。
- **存了一堆太乱，想找时总找不到？让视觉看板和 AI 来整理。** 书签日积月累很快变成一团乱麻，存完几天就再也懒得翻。DotMark 先把链接变成带封面的卡片和分组，再让你用 AI 自动归类——可以先在独立的「AI 视角」里看整理效果，确认满意再一键应用，不满意随时撤销，绝不乱动你原来的目录。
- **隐私自己做主，敏感网页绝不乱传。** 收藏里难免有公司内网、后台地址或私人页面。DotMark 所有数据默认只存在你的浏览器本地，不上传任何服务器；对着敏感项目或书签文件夹右键开启「隐私模式」，AI 就完全看不到它。你也可以接入本地 Ollama，连 AI 推理都不出电脑。
- **不把收藏困在浏览器里，能和 Obsidian 等工具双向同步。** 收藏的网页、摘录和笔记可以直接与 **Obsidian** 双向同步（你原本手写的笔记和文章属性都会原样保留），也可以和浏览器原生书签保持同步，或者随时导出标准 HTML / JSON 文件给其他软件使用。
- **笔记连着原文，随时一键跳回那一段。** 在别的软件里摘录了一段话，过两周想看上下文往往得满篇翻找。用 DotMark 可以在网页旁边直接分屏记笔记、选中段落做引用，以后点一下 `↗` 就能直接滚回原网页对应的那一段并高亮提醒。

---

## 核心功能

### 1. 视觉项目看板与安全 AI 整理
- **一眼看清重点**：把最近要看的网页钉到 Dashboard，标记未读 / 在读 / 已读状态；项目里可以建折叠子分组，顺手拖拽归类——删除分组只会把卡片放回未分组，绝不误删网页。
- **先预览，再决定要不要改**：一键切换「传统」和「AI」双视角，不用改动任何真实目录，就能看到 AI 帮你按主题聚好的看板或书签。
- **几百条旧收藏，几分钟理清**：打开左右对照的 AI 整理窗口，连线直观展示每条链接建议移到哪里，支持多选批量调整、改名微调、一键应用，改完还能随时撤销。

<p align="center">
  <img src="docs/assets/showcase/board-workflow.gif" alt="DotMark Dashboard、项目子分组拖拽、AI 视角与左右对照 AI 整理" width="100%" />
</p>

| 浅色模式（项目内子分组） | 深色模式（跟随系统） |
| :---: | :---: |
| ![DotMark 看板浅色模式](docs/assets/showcase/board-groups-light.png) | ![DotMark 看板深色模式](docs/assets/showcase/board-groups-dark.png) |

| 不改动原目录的「AI 视角」 | 左右对照 AI 整理预览 |
| :---: | :---: |
| ![DotMark AI 视角](docs/assets/showcase/board-ai-view.png) | ![DotMark AI 整理弹窗](docs/assets/showcase/ai-tree-organize.png) |

### 2. 侧边面板与能跳回原文的笔记
- **不用切走当前网页，顺手就能收藏**：打开浏览器原生侧边栏，随时在「项目看板」和「浏览器书签」之间切换。它会自动识别你当前正在看的网页、抓取高清封面；如果这篇网页你记过笔记，卡片下面直接亮出快捷笔记条。
- **左边看网页，右边记笔记**：从看板点开笔记，左侧打开原网页、右侧贴边弹出简洁的 Markdown 笔记栏。打字自动保存，支持随时一键**撤回**（包括 AI 生成覆盖后恢复原稿），且引用锚点区与写作区之间支持上下拖动自由调整大小。
- **点一下，直接跳回原文那一段**：看网页时选中文字点引用或右键引用，之后无论在扩展里还是在 Obsidian 里，点一下 `↗` 就能直接滚回原网页对应的那一段并高亮提醒。

<p align="center">
  <img src="docs/assets/showcase/sidepanel-note.gif" alt="DotMark 侧边面板、段落回跳笔记与卡片编辑" width="420" />
</p>

### 3. 浏览器书签、Obsidian、WebDAV 与 Git 双向同步
- **更好用的浏览器书签**：支持层级展开、路径导航和全局搜索，左侧可直接新建文件夹，误删进 30 天独立回收站随时找回；与 Chrome 原生书签双向同步，首次同步前自动帮你存一份 HTML 安全备份。
- **Obsidian 多端双向同步**：把项目看板、摘录和笔记同步到本地 Obsidian 目录，配合 iCloud、Dropbox、OneDrive、Syncthing 或 Git 就能多台电脑共用。两边同时修改也不会丢字，你自己在笔记里手写的内容和属性 100% 保留。
- **WebDAV 与 Git API 双向同步（含 AI 配置助手）**：支持将项目看板、笔记与浏览器书签直接同步至 **WebDAV**（Nextcloud、坚果云、群晖 NAS、Alist 等）或 **GitHub / Gitea · Forgejo / GitLab** 私有仓库，内置可选的客户端 **AES-256-GCM 端到端加密（E2EE）**、**隐私模式目录排除**、首次覆写前自动安全备份，以及**一键复制 AI 配置提示词 + 粘贴 AI 输出自动填入表单**（自动剥离占位密钥，绝不自动覆盖真实凭据）。
- **隐私安全的本地 MCP Server 与 Agent Skill**：内置零运行依赖的本地 [MCP 服务](mcp/README.md)与 [Agent Skill](skills/dotmark-knowledge/SKILL.md)，让 Claude Code、Codex、Cursor、Antigravity 直接检索学习你的看板、伴随笔记、原文高亮与书签；采用「导出层隔离 + MCP 运行时硬过滤」双层失败关闭隐私墙，**隐私模式下的看板与书签文件夹绝对不可被 AI 获取**。
- **完整保序的本地备份**：支持标准 Chrome HTML 书签备份与恢复（完整保留文件夹顺序和空文件夹），也支持用 `.dotmark.json` 打包备份全部看板与笔记。

### 4. 隐私模式、密码锁与顺手体验
- **右键一键开启隐私模式 + 密码保护**：任何项目或书签文件夹设为私密后，AI 视角、AI 整理与 MCP 导出都会彻底跳过它；点进隐私文件夹时，主窗口呈现清晰的灰框隔离区与提示条。在设置页开启 **隐私模式密码保护**（Web Crypto `PBKDF2-SHA256` 仅存本机 `localSecrets`，绝不同步或导出）后，进入隐私看板或隐私书签文件夹必须先输入密码解锁，支持自定义自动重锁时长、一键立即锁定，且锁定态自动从 Dashboard、全部项目、搜索、近期删除与地址栏 `dm` 隐藏隐私数据。
- **轻量顺手，开箱即用**：支持浅色 / 深色 / 跟随系统主题，内置中、英、日、西四种语言；字体和图标全在本地打包，断网也能秒开。

<details>
<summary><strong>查看更多界面：Dashboard、设置页与侧边栏细节</strong></summary>

<br />

| Dashboard 焦点视图 | 设置页（语言、快捷键与 AI 配置） |
| :---: | :---: |
| ![DotMark Dashboard](docs/assets/showcase/dashboard-light.png) | ![DotMark 设置页](docs/assets/showcase/settings-ai.png) |

<p align="center">
  <img src="docs/assets/showcase/sidepanel-and-note.png" alt="DotMark 侧边面板、笔记与卡片编辑" width="100%" />
</p>

</details>

---

## 自带 AI（完全可选）

不配 AI 也能完整使用 DotMark，此时不会发出任何网络请求。如果你想用 AI 自动写摘要、整理笔记或清理书签，填上自己的 API Key 或连本地模型即可：

| 服务商 | 支持范围 | API Key | 说明 |
|---|---|---|---|
| **OpenAI 兼容** | OpenAI、DeepSeek、OpenRouter、Groq、Together 及自建代理 | 必填 | 检查连通性不消耗 Token |
| **本地 Ollama / vLLM** | 本机 `localhost` 上运行的模型 | 可免填 | 推理全程留在本机，彻底离线 |
| **Anthropic** | Claude 系列模型 | 必填 | 浏览器直连官方接口 |
| **Google Gemini** | Gemini 系列模型 | 必填 | 浏览器直连官方接口 |

- **测通再用，异常有提示**：在设置里测试连通后即可启用 AI，遇到余额不足、Key 失效或限流都会给出明确提醒。
- **按需开关**：网页摘要、笔记生成、AI 视角与整理三项功能各自独立开关，想开哪个开哪个。

---

## 快速开始

### 环境要求
- Chrome 123+ 或 Edge 123+
- *（仅从源码构建时需要）* Node.js `>= 22.12`

### 方式一：从 Microsoft Edge 商店一键安装（推荐）

直接通过微软官方商店安装并自动接收更新：

- **[前往 Microsoft Edge Add-ons 一键安装 DotMark](https://microsoftedge.microsoft.com/addons/detail/dotmark/pnmeamdighlfhppaalkgcmaipllojfnc)**

### 方式二：下载安装包手动加载（Chrome &amp; Edge）

1. 前往 [GitHub Releases](https://github.com/nodelan/DotMark/releases/latest) 下载最新的 `dotmark-*-chrome.zip`（或 `dotmark-*-edge.zip`），解压到一个不会随手删掉的目录。
2. 打开 `chrome://extensions`（或 `edge://extensions`），开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择刚才解压的目录。
4. 把 **DotMark** 固定到工具栏，按 `Alt+A`（Mac：`⌥A`）就能随时打开。

### 方式三：从源码构建

```sh
git clone https://github.com/nodelan/DotMark.git
cd DotMark
npm ci

# Chrome 版本 -> .output/chrome-mv3
npm run build

# Edge 版本 -> .output/edge-mv3
npm run build -- --browser edge
```

构建完成后，按上面的步骤加载 `.output/chrome-mv3`（或 `.output/edge-mv3`）即可。

*（提示：如果你长期从固定本地目录更新，可以运行 `DOTMARK_UNPACKED_DIR="/你的目录" npm run build:local`，之后在扩展里点「立即热升级」就能保留数据原地更新。）*

---

## 常用快捷键与权限

| 快捷键 | 使用场景 | 作用 |
|---|---|---|
| `Alt+A`（Mac `⌥A`） | 任意页面 | 打开或收起侧边面板 |
| `Alt+S`（Mac `⌥S`） | 任意页面 | 一键收藏当前网页 |
| `⌘K` / `Ctrl+K` | 侧边栏 / 全屏看板 | 快速搜索 |
| `⌘S` / `Ctrl+S` | 侧边栏 | 快速保存当前网页或书签 |
| `dm` + `Space` | 浏览器地址栏 | 直接在地址栏搜索本地收藏 |
| `⌘↵` / `Ctrl+Enter` | 笔记编辑区 | 立即保存笔记（平时打字也会自动保存） |

> 全局快捷键随时可在「设置 → 键盘快捷键」里修改。

| 权限 | 是否必需 | 用途说明 |
|---|---|---|
| 侧边栏、标签页、右键菜单、本地存储、定时任务、站点图标 | 必需 | 实现侧边面板、分屏笔记、右键引用、定时清理回收站和显示网站图标 |
| 网页访问（`http` / `https`） | 可选 | 仅在抓取封面、引用段落或调用你配置的 AI 接口时按需申请。**拒绝后依然可以收藏网址和记笔记。** |
| 浏览器书签 | 可选 | 只有当你打开「浏览器书签」或启用书签同步时才会申请 |

---

## 隐私承诺

- **数据只留在你自己的电脑上**：收藏、看板、笔记和设置全部保存在浏览器本地，卸载扩展即一并清除。
- **不存大体积图片**：网页封面只存图片链接，不会把海量图片塞进本地数据库。
- **密钥与私密目录严格隔离**：AI API Key、WebDAV / Git 凭据、E2EE 加密口令、本地目录授权、阅读位置和隐私目录名单永远不会离开本机，也不会出现在备份文件、Obsidian 笔记、远端同步载荷或日志里；在 WebDAV / Git 同步中开启「排除隐私模式目录」即可将隐私看板与隐私书签文件夹彻底留在本机。
- **零追踪、零统计**：没有账号体系、没有埋点；本地 7 天诊断日志绝不记录你的网址、标题或笔记内容。

---

## 常见问题

<details>
<summary><strong>换浏览器或者换新电脑时，收藏和看板怎么带走？</strong></summary>

可以一键导出标准 HTML 书签或 `.dotmark.json` 看板备份，在新浏览器里直接恢复；也可以把 Obsidian 同步目录放在 iCloud、Dropbox、OneDrive、Syncthing 或 Git 里，多台电脑自动同步。
</details>

<details>
<summary><strong>不配 AI API Key 可以正常使用吗？</strong></summary>

完全可以。收藏、视觉看板、子分组、分屏笔记、段落回跳、Chrome 书签同步、Obsidian 同步和备份恢复全部 100% 本地离线可用，不发任何网络请求。
</details>

<details>
<summary><strong>AI 会看到我的私密文件夹或公司内网链接吗？</strong></summary>

不会。右键任意项目或书签文件夹开启「隐私模式」，AI 视角和 AI 整理就会彻底跳过它；你也可以连本地 Ollama，推理全程不出电脑。
</details>

<details>
<summary><strong>DotMark 和 Obsidian 是替代关系还是搭配使用？</strong></summary>

非常适合搭配使用。平时用 DotMark 顺手收藏网页、管理阅读进度、做原文段落引用，再自动同步进 Obsidian 沉淀长期笔记，完全不会覆盖你在 Obsidian 里手写的内容。
</details>

---

## 开发者

**技术栈**：WXT · React 19 · TypeScript · Tailwind CSS v4 · Dexie（IndexedDB）· Vitest（`fake-indexeddb` + `linkedom`）

```sh
npm run dev         # 启动开发模式
npm run lint        # ESLint 检查
npm run typecheck   # WXT 类型生成 + tsc --noEmit
npm test            # 运行全部测试（72 个文件 / 733 项测试）
npm run build       # 构建 Chrome 生产包（.output/chrome-mv3）
npm run zip         # 打包发行版 ZIP
```

运行 `npm ci` 会自动启用 `.githooks/pre-commit`（提交前执行 `lint`、`typecheck` 和 `test`）。技术文档：[AGENTS.md](AGENTS.md) · [DESIGN.md](docs/DESIGN.md) · [SYNC.md](docs/SYNC.md)。

---

## 参与贡献与开源协议

- **参与贡献**：欢迎在 [GitHub Issues](https://github.com/nodelan/DotMark/issues) 提交问题反馈、功能建议、PR 或多语言翻译。
- **致谢**：URL、元数据与阅读位置辅助逻辑参考自 [LaterOn](https://github.com/gaoyiiiii/LaterOn)（MIT, Copyright © 2026 yiiiii）；感谢 [WXT](https://wxt.dev/)、[Dexie.js](https://dexie.org/)、[React 19](https://react.dev/)、[Tailwind CSS v4](https://tailwindcss.com/) 与 [Material Symbols](https://fonts.google.com/icons)。
- **开源协议**：代码采用 **Apache-2.0** 协议；`DotMark` 名称与官方 Logo 为保留品牌资产。详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
