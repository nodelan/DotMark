<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>用侧边栏工作台、全屏项目看板、AI 智能整理、隐私密码锁与跨浏览器实时同步，彻底治好积攒多年的书签混乱。</strong>
</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center"><a href="https://github.com/nodelan/DotMark/releases"><img src="https://img.shields.io/github/v/release/nodelan/DotMark?label=release&color=111111&style=flat-square" alt="最新发行版" /></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/nodelan/DotMark?color=444444&style=flat-square" alt="Apache-2.0 协议" /></a> <a href="https://github.com/nodelan/DotMark/stargazers"><img src="https://img.shields.io/github/stars/nodelan/DotMark?color=3f51b5&style=flat-square" alt="GitHub Stars" /></a> <a href="#快速开始"><img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge-222222?style=flat-square" alt="Chrome & Edge" /></a> <a href="#核心功能"><img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20%E7%AE%80%20%C2%B7%20%E7%B9%81%20%C2%B7%20JA%20%C2%B7%20ES-3f51b5?style=flat-square" alt="五语界面" /></a> <a href="#隐私承诺"><img src="https://img.shields.io/badge/storage-Local--First-0a7a42?style=flat-square" alt="本地优先" /></a> <a href="#开发者"><img src="https://img.shields.io/badge/tests-874%20passed-2b6cb0?style=flat-square" alt="874 项测试通过" /></a></p>

<p align="center"><a href="#为什么选择-dotmark">为什么用 DotMark</a> · <a href="#核心功能">核心功能</a> · <a href="#ai-接口接入可选">AI 接口（可选）</a> · <a href="#快速开始">快速开始</a> · <a href="#常用快捷键与权限">快捷键与权限</a> · <a href="#隐私承诺">隐私承诺</a> · <a href="#常见问题">常见问题</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase/hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase/hero-light.webp" />
    <img src="docs/assets/showcase/hero-light.webp" alt="DotMark 全屏项目看板与原生侧边面板" width="100%" />
  </picture>
</p>

---

**DotMark** 是一个面向 Chrome、Edge 及 Chromium 浏览器的本地优先书签、项目看板与笔记扩展。平时用**侧边模式**陪你逛网页，随时切换书签与看板；点开**全屏模式**按项目做虚框分组、用 AI 梳理积攒多年的收藏夹、给敏感目录加上**隐私模式 + 密码**双保险，还能通过 Obsidian、Git、WebDAV 跨浏览器实时同步，并借助 **MCP 与 Skill** 把所有收藏变成你的个人 AI 知识来源。

无需账号、零追踪、无强制云端；不配 AI 也能 100% 离线免费使用，并自动适配浏览器语言，原生支持 **简体中文、繁體中文、English、日本語、Español**。

| Chrome 应用商店 | Microsoft Edge 商店 |
| :---: | :---: |
| [![从 Chrome 应用商店一键安装](https://img.shields.io/badge/Chrome%20%E5%95%86%E5%BA%97-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85-0f9d58?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/dotmark/ajhaedglpjkkmmfdmkejljnpdiippohi)<br />适用于 Chrome、Arc、Brave 等 Chromium 浏览器 | [![从 Microsoft Edge 商店一键安装](https://img.shields.io/badge/Edge%20%E5%95%86%E5%BA%97-%E4%B8%80%E9%94%AE%E5%AE%89%E8%A3%85-0078D7?style=for-the-badge&logo=microsoftedge&logoColor=white)](https://microsoftedge.microsoft.com/addons/detail/dotmark/pnmeamdighlfhppaalkgcmaipllojfnc)<br />适用于 Microsoft Edge，支持自动更新 |

---

## 为什么选择 DotMark？

- **治好积攒 5 年、10 年甚至 20 年的收藏夹混乱。** 逛网页时随手存下来想记住的东西，时间一久不是忘了就是埋在几百、几千甚至上万条杂乱书签里根本找不到。DotMark 用全屏项目看板、AI 智能整理和模糊搜索，让你随时找回想看的一切。
- **打通多浏览器与 AI 浏览器的书签割裂。** 现在各种新浏览器层出不穷（Chrome、Edge、Edge Lite 等 AI 浏览器、Safari……），在新浏览器里收藏的链接往往没法同步回常用浏览器。用 DotMark，可以通过 **Obsidian、Git 或 WebDAV** 在多浏览器与多设备间实时同步。
- **放心用 AI 整理，敏感链接绝不泄露。** 收藏夹里难免有工作后台、公司内网或私人链接。在左侧菜单右键任意文件夹即可设为**隐私模式**——AI 完全无法读取里面的任何内容——还可以再加一道**密码锁**作为第二道保险。
- **让书签真正成为你的个人知识库。** 给看板里的每个链接写 Markdown 笔记、用 AI 做摘要和原文锚点引用，同步进 **Obsidian** 当知识库，还能通过本地 **MCP 与 Skill** 直接喂给你的 AI 助手学习与调用。

---

## 核心功能

### 1. 侧边模式 — 边逛网页，随时切换书签与看板
- **不打断当前阅读**：固定在浏览器右侧（按 `Alt+A` / `⌥A` 随时呼出），在正常浏览网页的同时无缝切换「项目看板」与「浏览器书签」。
- **收藏新链接支持 AI 自动归类**：按 `Alt+Z` / `⌥Z` 收藏当前网页时，可以让 AI 自动放进最合适的文件夹；你也可以随时关闭自动分类，改成手动整理。
- **侧栏里直接看笔记与编辑**：打开卡片关联的 Markdown 笔记、点击引用锚点 `↗` 跳回原文段落，或直接调整摘要与分组。

<p align="center">
  <img src="docs/assets/showcase/sidepanel-note.webp" alt="DotMark 侧边模式切换看板与书签、Markdown 笔记与锚点回跳、卡片编辑" width="420" />
</p>

### 2. 全屏双空间 — 项目看板与浏览器收藏夹
- **Dashboard 常用速启台**：把每天都要打开的公司官网、服务器后台、工作系统或高频兴趣网站一键「固定到 Dashboard」（也可直接拖拽卡片到左侧 Dashboard，**不影响它原本所在的项目目录**）。以后不管在侧边栏还是全屏看板，进来直接点开就能用，彻底告别反复输入网址或翻找目录。
- **项目看板 + 虚框分组**：按你正在做的项目来分类；进入具体项目文件夹后还能继续建**虚线子分组（虚框效果）**，把相关资料聚在一起，一眼就能分辨出你要找的东西，卡片直接顺手跨组拖拽。
- **浏览器收藏夹 + 随时转入项目看板**：切换到「收藏夹」即可直接管理与浏览器实时一致的原生书签（轻松应对攒了几年、十几年的几百上千条书签）。整理收藏夹时，看到某个链接正好是当前项目需要的，随时一键加进对应的项目看板。
- **智能搜索，记得一个词就能找到**：忘了链接藏在哪个目录？在侧边栏或全屏看板（`⌘K` / `Ctrl+K`）里敲下记得的任意字母或关键词，立刻定位。

<p align="center">
  <img src="docs/assets/showcase/board-workflow.webp" alt="DotMark 虚框子分组拖拽、隐私模式、AI 模式与左右对照 AI 整理" width="100%" />
</p>

| 浅色模式（项目看板与虚框子分组） | 深色模式（自动跟随系统） |
| :---: | :---: |
| ![DotMark 看板浅色模式](docs/assets/showcase/board-groups-light.webp) | ![DotMark 看板深色模式](docs/assets/showcase/board-groups-dark.webp) |

### 3. AI 智能整理（看板与收藏夹全面支持）
不管是项目看板还是积攒多年的浏览器收藏夹，都支持可视化对照整理与一键切换 AI 模式，且两种方式均禁止生成「待整理 / 其他」兜底垃圾夹，未高置信命中的链接会安全留在原位不动：

<table>
  <tr>
    <td width="60%">
      <img src="docs/assets/showcase/ai-tree-organize.webp" alt="DotMark 左右对照 AI 整理（带清晰线路索引）" width="100%" />
    </td>
    <td width="40%" valign="middle">
      <strong>左右对照 AI 整理（带线路索引）</strong><br /><br />
      在传统模式下点击「AI 整理」，左侧显示当前目录结构、右侧显示 AI 建议归类，并用清晰的贝塞尔连线标出每条链接的去向。<br /><br />
      • 支持勾选过滤、多选批量拖拽微调<br />
      • 双击或右键可重命名 AI 新建目录<br />
      • 确认应用后支持一键撤销
    </td>
  </tr>
  <tr>
    <td width="60%">
      <img src="docs/assets/showcase/board-ai-view.webp" alt="DotMark 项目看板 AI 模式自动整理" width="100%" />
    </td>
    <td width="40%" valign="middle">
      <strong>项目看板 — AI 模式自动整理</strong><br /><br />
      一键切到 <strong>AI 模式</strong>，自动将未整理卡片归入已有项目或生成新的主题看板，并用蓝色 <code>+N</code> 与 AI 标识清晰区分变化。<br /><br />
      • 完全独立于传统看板，绝不破坏原有分类<br />
      • 自动跳过带锁的「隐私模式」看板<br />
      • 命中本地缓存秒开，零重复 Token 消耗
    </td>
  </tr>
  <tr>
    <td width="60%">
      <img src="docs/assets/showcase/bookmarks-ai-view.webp" alt="DotMark 浏览器收藏夹 AI 模式自动整理" width="100%" />
    </td>
    <td width="40%" valign="middle">
      <strong>浏览器收藏夹 — AI 模式自动整理</strong><br /><br />
      针对积攒多年的原生浏览器书签，自动把散落在根目录与混合文件夹中的书签归纳进多级目录与 AI 子文件夹。<br /><br />
      • 仅本地投影视图，绝不改动浏览器原生书签<br />
      • 卡片右上角带 <code>AI</code> 标识，一眼区分新归类<br />
      • 自动排除隐私书签夹，支持随时一键转入看板
    </td>
  </tr>
</table>

### 4. 隐私模式 + 密码锁 — 双重保密
- **第一道保险（隐私模式）**：在左侧菜单栏右键点击任意看板项目或书签文件夹，设为「隐私模式」。开启后，AI 模式、AI 整理和 MCP 读取都会**完全跳过**该文件夹，绝不读取其中任何一条链接。
- **第二道保险（密码保护）**：在设置页开启「隐私模式密码保护」，点进隐私文件夹前必须先输入本地密码解锁，支持定时自动上锁、顶栏一键立即锁定，锁定期间自动从 Dashboard、全部项目与搜索结果中隐藏。

<p align="center">
  <img src="docs/assets/showcase/privacy-mode.webp" alt="DotMark 隐私模式隔离界面、侧栏盾牌标识与顶栏一键上锁" width="100%" />
</p>

### 5. 看板 Markdown 笔记、AI 摘要与原文引用锚点
- **每个链接配专属 Markdown 笔记**：在网页旁分屏记笔记，打字自动保存，支持一键撤回。
- **AI 摘要与关键点引用锚点**：接入你自己的 AI 接口（内置国际/国内双区域主流 API、Token Plan 与 Coding Plan 预设，也支持自定义接口或本地 Ollama），一键实现 **AI 自动分类、AI 摘要总结与 AI 笔记生成**，并把文章重点提取为可点击的**引用锚点（`↗`）**，以后一点直接跳回原网页对应段落。

<p align="center">
  <img src="docs/assets/showcase/sidepanel-and-note.webp" alt="DotMark 侧边栏、Markdown 笔记与引用锚点、卡片编辑弹窗" width="100%" />
</p>

### 6. 跨浏览器实时同步、Obsidian 知识库与 MCP / Skill
- **多浏览器实时同步（Git / WebDAV / Obsidian）**：无论你在 Chrome、Edge 还是各类 AI 浏览器之间切换，都可以通过 **Git（GitHub / Gitea · Forgejo / GitLab）**、**WebDAV（坚果云 / Nextcloud / NAS / Alist）** 或 **Obsidian** 保持看板、笔记和书签实时同步——支持 **GitHub 开箱即用一键连接**（内置官方零后端 OAuth Device Flow，授权后自动找回已有同步仓库或创建私有 `dotmark-sync` 仓库，并直接自动完成首次同步）、全平台 **单步 Token 自动初始化**、极简双态单主键同步弹窗、**客户端端到端加密（E2EE）**、**排除隐私目录**、gzip 压缩与 GitHub 零配额轮询，覆盖同步前先自动备份再执行。
- **跨浏览器 10 秒复用与重装无痛找回**：支持将同步配置导出为本地 **`.dotmark-sync.json` 恢复文件**（推荐使用独立口令经 AES-256-GCM 加密），重装扩展或换机时一键导入恢复；也支持通过剪贴板一键粘贴便携配置块或使用内置 **AI 配置助手**快速填入参数。
- **Obsidian 知识库无缝打通**：启用 Obsidian 同步后，会在你的 Obsidian Vault 里自动建立一个专属文件夹，看板与笔记双向同步进去直接作为知识库使用（你在受管区块外手写的内容和自定义属性 100% 保留）。
- **支持 MCP 与 Agent Skill**：内置零运行依赖的本地 [MCP Server](mcp/README.md) 与 [Agent Skill](skills/dotmark-knowledge/SKILL.md)，让 **Claude Code、Codex、Cursor、Antigravity** 只读检索你的书签、看板与笔记。设置页「MCP 服务」区支持**预览 / 一键复制 MCP JSON 配置**、**一键从 GitHub 下载 `SKILL.md`**，并实时展示隐私隔离所排除的隐私看板与隐私书签夹数量。

| Git · WebDAV · Obsidian 同步（三联平台选择卡与快捷栏） | 隐私模式密码锁与本地 MCP / Agent Skill |
| :---: | :---: |
| ![DotMark 多通道同步配置弹窗](docs/assets/showcase/sync-modal.webp) | ![DotMark 隐私密码锁与本地 MCP 设置](docs/assets/showcase/sync-and-mcp.webp) |

---

## AI 接口接入（可选）

不配 AI 也能 100% 正常使用 DotMark，此时不会发出任何外网请求。需要启用 AI 分类、AI 摘要、AI 笔记或 AI 整理时，可直接选择**内置国际 / 国内双区域主流 API、Token Plan 与 Coding Plan 预设**（填好 API Key 即可使用，无需手填地址）或配置**自定义接口**，支持**一键自动识别模型列表**与**推理模型友好连通校验**：

| 服务商 / 套餐 | 支持范围 | API Key | 说明 |
|---|---|---|---|
| **国际主流预设** | OpenAI、Anthropic（Claude）、Google Gemini、OpenRouter、xAI（Grok）、Groq | 必填 | 内置官方地址与默认模型，填 Key 即用 |
| **国际 / 国内双区域与套餐预设** | DeepSeek、智谱 GLM / Coding Plan、阿里云百炼 / Token Plan / Coding Plan、月之暗面 Kimi / Coding Plan、MiniMax / Coding Plan、火山方舟 / Coding Plan、硅基流动 | 必填 | 同时提供国际版与 `(China)` 国内端点及 Token / Coding Plan 专属预设 |
| **本地 Ollama** | 本机 `localhost` 上运行的模型 | 可免填 | 推理全程留在本机，彻底离线（vLLM / LM Studio 亦可通过自定义接口接入） |
| **自定义接口（Custom）** | 任意 OpenAI 兼容、Anthropic 或 Gemini 协议网关 | 按需填写 | 支持自填协议、Base URL、API Key；预设端连不通时也会自动提示切换自定义接口 |

<details>
<summary><strong>查看设置页：五语界面（自动适配浏览器语言）、快捷键与 BYOK AI 配置</strong></summary>

<br />

<p align="center">
  <img src="docs/assets/showcase/settings-ai.webp" alt="DotMark 设置页：五语切换、快捷键与 BYOK AI 连通状态" width="100%" />
</p>

</details>

---

## 快速开始

### 环境要求
- Chrome 123+、Edge 123+ 或其他支持 Manifest V3 的 Chromium 浏览器
- *（仅从源码构建时需要）* Node.js `>= 22.12`

### 方式一：从官方扩展商店一键安装（推荐）

直接通过浏览器官方商店安装并自动接收更新：

- **Chrome 应用商店（已上线）**：[前往 Chrome 应用商店一键安装 DotMark](https://chromewebstore.google.com/detail/dotmark/ajhaedglpjkkmmfdmkejljnpdiippohi)（适用于 Chrome、Arc、Brave 等 Chromium 浏览器）
- **Microsoft Edge 商店（已上线）**：[前往 Microsoft Edge Add-ons 一键安装 DotMark](https://microsoftedge.microsoft.com/addons/detail/dotmark/pnmeamdighlfhppaalkgcmaipllojfnc)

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

构建完成后，按上面的步骤加载 `.output/chrome-mv3`（或 `.output/edge-mv3`）即可。从官方商店安装的版本会自动接收商店更新；手动加载的社区版可在设置页自动检测并前往 [GitHub Releases](https://github.com/nodelan/DotMark/releases) 下载新版。

---

## 常用快捷键与权限

| 快捷键 | 使用场景 | 作用 |
|---|---|---|
| `Alt+A`（Mac `⌥A`） | 任意页面 | 打开或收起侧边面板 |
| `Alt+Z`（Mac `⌥Z`） | 任意页面 | 一键收藏当前网页 |
| `⌘K` / `Ctrl+K` | 侧边栏 / 全屏看板 | 快速搜索 |
| `⌘S` / `Ctrl+S` | 侧边栏 | 快速保存当前网页或书签 |

> 全局快捷键随时可在「设置 → 键盘快捷键」里修改。

| 权限 | 是否必需 | 用途说明 |
|---|---|---|
| 侧边栏、标签页、右键菜单、本地存储、定时任务、站点图标 | 必需 | 实现侧边面板、分屏笔记、右键引用、定时清理回收站和显示网站图标 |
| 网页访问（`http` / `https`） | 可选 | 仅在抓取封面、引用段落或调用你自己配置的 AI / WebDAV / Git 接口时按需申请。**拒绝后依然可以收藏网址和记笔记。** |
| 浏览器书签 | 可选 | 只有当你打开「浏览器书签」或启用书签同步时才会申请 |

---

## 隐私承诺

- **数据只留在你自己的电脑上**：收藏、看板、笔记和设置全部保存在浏览器本地，卸载扩展即一并清除。
- **双层隐私保护**：任意看板或书签文件夹右键开启「隐私模式」后，AI 与 MCP 完全不可读取；开启「隐私模式密码保护」再加一道本地密码锁。
- **密钥绝不出本机**：AI API Key、WebDAV / Git 凭据、E2EE 加密口令、隐私密码哈希与阅读位置永远不会离开本机，也不会进入常规备份或日志（可选导出的 `.dotmark-sync.json` 同步恢复文件也严格留在你自己的设备上，推荐使用独立口令经客户端 AES-256-GCM 加密）。
- **零追踪、零统计**：没有账号体系、没有埋点。完整条款见 [PRIVACY.md](PRIVACY.md)。

---

## 常见问题

<details>
<summary><strong>DotMark 和浏览器自带书签、Raindrop、Floccus 有什么区别？</strong></summary>

浏览器自带书签适合线性收藏但缺少项目看板、笔记与原文回跳；Raindrop 等在线书签需要注册账号且高级功能订阅制；Floccus 专注纯书签同步。**DotMark** 把**本地优先存储、虚框项目看板、分屏 Markdown 笔记与引用锚点、非破坏性 AI 整理、隐私模式 + 密码双锁、Git / WebDAV / Obsidian 同步与本地 MCP 服务**合而为一，完全免费且采用 Apache-2.0 协议开源。
</details>

<details>
<summary><strong>怎么在 Chrome、Edge 和各类 AI 浏览器之间同步书签和看板？</strong></summary>

在设置页使用 **GitHub 一键连接**（内置 OAuth Device Flow 授权后自动找回同步仓库并完成首次同步），或连接其他私有 Git 仓库（Gitea / GitLab）、WebDAV（坚果云 / Nextcloud / NAS）与 Obsidian 即可多端实时同步；也随时支持通过加密 `.dotmark-sync.json` 同步恢复文件及保序 HTML / `.dotmark.json` 备份迁移。
</details>

<details>
<summary><strong>不配 AI API Key 可以正常使用吗？</strong></summary>

完全可以。侧边栏收藏、Dashboard 常用速启、项目看板、虚框子分组、收藏夹管理、智能搜索、Markdown 分屏笔记、引用锚点、隐私模式，以及 Obsidian / WebDAV / Git 同步全部不依赖 AI，100% 本地可用。
</details>

<details>
<summary><strong>AI 或 MCP 会读到我的私密文件夹或公司内网链接吗？</strong></summary>

不会。右键任意看板项目或书签文件夹开启「隐私模式」后，AI 模式、AI 整理与 MCP 读取都会彻底跳过它；你还可以开启密码保护或接入本地 Ollama，推理全程不出电脑。
</details>

<details>
<summary><strong>Obsidian 同步会不会覆盖我原本在 Obsidian 里手写的内容？</strong></summary>

不会。DotMark 会在你指定的 Obsidian Vault 里建立专属文件夹进行双向同步，你在受管区块之外手写的所有文字、双链和自定义 YAML 属性都会 100% 原样保留。
</details>

---

## 开发者

**技术栈**：WXT · React 19 · TypeScript · Tailwind CSS v4 · Dexie（IndexedDB）· Vitest（`fake-indexeddb` + `linkedom`）

```sh
npm run dev         # 启动开发模式
npm run lint        # ESLint 检查
npm run typecheck   # WXT 类型生成 + tsc --noEmit
npm test            # 运行全部测试（83 个文件 / 874 项测试）
npm run build       # 构建 Chrome 生产包（.output/chrome-mv3）
npm run zip         # 打包发行版 ZIP
```

运行 `npm ci` 会自动启用 `.githooks/pre-commit`（提交前执行 `lint`、`typecheck` 和 `test`）。技术文档：[AGENTS.md](AGENTS.md) · [DESIGN.md](docs/DESIGN.md) · [SYNC.md](docs/SYNC.md) · [MCP Server](mcp/README.md)。

---

## 参与贡献与开源协议

- **参与贡献**：欢迎在 [GitHub Issues](https://github.com/nodelan/DotMark/issues) 提交问题反馈、功能建议、PR 或多语言翻译，或在 [GitHub Discussions](https://github.com/nodelan/DotMark/discussions) 交流使用技巧与配置经验。
- **致谢**：URL、元数据与阅读位置辅助逻辑参考自 [LaterOn](https://github.com/gaoyiiiii/LaterOn)（MIT, Copyright © 2026 yiiiii）；感谢 [WXT](https://wxt.dev/)、[Dexie.js](https://dexie.org/)、[React 19](https://react.dev/)、[Tailwind CSS v4](https://tailwindcss.com/) 与 [Material Symbols](https://fonts.google.com/icons)。
- **开源协议**：代码采用 **Apache-2.0** 协议；`DotMark` 名称与官方 Logo 为保留品牌资产。详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
