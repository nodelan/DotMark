<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>面向 Chrome 与 Edge 的本地优先网页收藏、段落回跳伴随笔记与非破坏性 AI 项目看板扩展</strong>
</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center"><a href="https://github.com/nodelan/DotMark/tags"><img src="https://img.shields.io/github/v/tag/nodelan/DotMark?label=version&color=111111&style=flat-square" alt="最新版本" /></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/nodelan/DotMark?color=444444&style=flat-square" alt="Apache-2.0 协议" /></a> <a href="https://github.com/nodelan/DotMark/stargazers"><img src="https://img.shields.io/github/stars/nodelan/DotMark?color=3f51b5&style=flat-square" alt="GitHub Stars" /></a> <a href="#快速开始"><img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge-222222?style=flat-square" alt="Chrome & Edge MV3" /></a> <a href="#核心功能"><img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20ZH%20%C2%B7%20JA%20%C2%B7%20ES-3f51b5?style=flat-square" alt="四语界面" /></a> <a href="#隐私与本地优先承诺"><img src="https://img.shields.io/badge/storage-Local--First-0a7a42?style=flat-square" alt="本地优先" /></a> <a href="#开发与验证"><img src="https://img.shields.io/badge/tests-540%20passed-2b6cb0?style=flat-square" alt="540 项测试通过" /></a></p>

<p align="center"><a href="#界面与交互演示">界面演示</a> · <a href="#为什么选择-dotmark">产品优势</a> · <a href="#核心功能">核心功能</a> · <a href="#byok-ai-与支持模型">BYOK AI</a> · <a href="#快速开始">快速开始</a> · <a href="#常见问题-faq">FAQ</a> · <a href="#路线图与版本">路线图</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase/board-groups-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase/board-groups-light.png" />
    <img src="docs/assets/showcase/board-groups-light.png" alt="DotMark 全屏项目看板与虚线子分组" width="100%" />
  </picture>
</p>

---

**DotMark** 采用黑白灰 **Liquid Glass** 高信噪比工具骨架搭配 **M3 冷靛蓝**在读与 AI 语汇，并用全彩网页封面承载内容本身——将低摩擦一键收藏、原网页段落精准回跳笔记、全屏项目看板与虚线子分组、非破坏性「传统｜AI」双视角以及 Chrome 书签／Obsidian 双向同步融于单一 Manifest V3 扩展之中。

所有数据均保存在浏览器本地 IndexedDB（**无账号、无遥测、无云端强制依赖**），原生支持 **English、简体中文、日本語、Español** 四种语言，并支持一键**隐私模式**彻底隔离敏感目录与 AI 请求。

---

## 界面与交互演示

### 交互动图（GIF）

#### 1. 全屏看板：Dashboard → 虚线子分组跨组拖拽 → 冷靛蓝 AI 视图 → 双栏树状连线 AI 整理
> 演示从 Dashboard 焦点视图切入项目看板、零依赖 Pointer Events + FLIP 跨虚线子分组拖拽、一键切换非破坏性冷靛蓝「AI 视图」，以及在未整理区打开「双栏树状连线 AI 整理弹窗」实时查看动态贝塞尔连线。

<p align="center">
  <img src="docs/assets/showcase/board-workflow.gif" alt="DotMark 全屏看板、虚线子分组拖拽、AI 视图与双栏树状连线整理演示" width="100%" />
</p>

#### 2. 原生侧边面板：快捷分类筛选 → S1.1 段落回跳笔记 → 卡片编辑联动
> 演示新版极简侧栏顶栏与分类切换、阅读／编辑模式切换及可点击回跳原文的 S1.1 引用锚点列表，以及在卡片编辑弹窗中联动修改 AI 摘要、所属项目与子分组。

<p align="center">
  <img src="docs/assets/showcase/sidepanel-note.gif" alt="DotMark 侧边面板、段落回跳笔记与编辑弹窗演示" width="420" />
</p>

### 核心界面截图

| 浅色模式 Liquid Glass（项目内虚线子分组） | 深色模式 Liquid Glass（自动跟随系统） |
| :---: | :---: |
| ![DotMark 全屏看板浅色模式](docs/assets/showcase/board-groups-light.png) | ![DotMark 全屏看板深色模式](docs/assets/showcase/board-groups-dark.png) |

| 非破坏性「AI 视角」（冷靛蓝虚拟目录与子分组） | 双栏树状连线 AI 整理弹窗（实时贝塞尔连线预览） |
| :---: | :---: |
| ![DotMark 非破坏性 AI 视角](docs/assets/showcase/board-ai-view.png) | ![DotMark 双栏树状连线 AI 整理弹窗](docs/assets/showcase/ai-tree-organize.png) |

<details>
<summary><strong>展开更多截图：Dashboard 焦点台、设置页（四语下拉与 AI 连通门禁）、侧栏三景合图</strong></summary>

<br />

| Dashboard 焦点总控台 | 设置页 · 四语下拉、4 项快捷键与 BYOK AI 连通门禁 |
| :---: | :---: |
| ![DotMark Dashboard 焦点视图](docs/assets/showcase/dashboard-light.png) | ![DotMark 设置页四语与 BYOK AI 管理](docs/assets/showcase/settings-ai.png) |

<p align="center">
  <img src="docs/assets/showcase/sidepanel-and-note.png" alt="DotMark 侧边面板、段落精准回跳笔记与卡片编辑弹窗三景一览" width="100%" />
</p>

</details>

---

## 为什么选择 DotMark

| 维度 | 传统书签 / 云端稍后阅读 | DotMark（本地优先） |
|---|---|---|
| **视觉整理** | 纯文字清单或死板文件夹树 | **Dashboard + 全屏卡片看板 + 项目内虚线子分组**，零依赖 60fps Pointer Events + FLIP 顺滑拖拽 |
| **安全 AI 整理** | 强行覆写原目录或绑定云端订阅 | **非破坏性「传统｜AI」双视角 + 双栏树状连线预览**，支持隐私模式排除与一键撤销 |
| **边读边记** | 笔记与原网页段落割裂，回查费时 | **Chrome 原生分屏极简笔记 + 实时自动保存 + 段落精准回跳**（2 秒脉冲高亮 + W3C Text Fragment 兜底） |
| **数据主权** | 强绑账号与专有云端格式 | **100% 本地 IndexedDB**，免费互通 **Obsidian Vault HLC 双向同步**、**Chrome 书签同步**与 **`.dotmark.json` v3 / Netscape HTML** 保序备份 |
| **原生质感** | 依赖外部字体 CDN 与臃肿界面 | 零 CDN 本地 woff2 字体与图标、浅/深/跟随系统主题、**中 / 英 / 日 / 西四语界面** |

---

## 核心功能

### 1. 原生侧边面板与低摩擦收藏
- **双视图切换**：无缝切换「项目看板」与「浏览器书签」；切换标签页自动识别当前网页归属并滚动定位到对应分类。
- **卡片笔记角标与活动页快捷条**：有笔记的卡片右上角常驻可点击笔记图标；当前打开的网页若已记笔记，列表卡片正下方自动展示首行快捷笔记条，一点即入。
- **7 层封面瀑布流**：自动抓取高清封面（含 YouTube 4 级缩略图降级），全程只保存远程 URL，绝不写入二进制图片。
- **隐藏式本地热升级**：侧栏顶栏静默感知可用更新，本地开发目录支持一键原地热升级。

### 2. 全屏项目看板与虚线子分组
- **Dashboard 焦点总控台**：跨项目聚焦重点网页，搭配三档阅读状态（未读／冷靛蓝流光在读／已读）。
- **项目内虚线子分组（`BoardGroup`）**：在具体项目看板中创建可折叠的 Liquid Glass 虚线容器，支持内联重命名、排序、跨组拖拽、多选移动与**安全删组**（仅软删分组并将卡片释放回未分组区，绝不误删网页）。
- **隐私模式**：右键任意看板项目或书签文件夹即可开启隐私模式，彻底隔绝一切 AI 视角与 AI 整理请求。

### 3. 段落精准回跳笔记与原生分屏阅读
- **Chrome 原生分屏极简笔记**：从全屏看板点击笔记，左侧打开/聚焦真实网页，右侧弹出与该标签页绑定的极简玻璃笔记面板；切去其他页面自动隐藏，切回自动恢复。
- **实时自动保存与安全覆盖保护**：侧栏、分屏与看板三端笔记均支持实时自动保存；已有手写内容时触发 AI 生成会弹窗询问「追加 / 覆盖」，绝不静默覆盖手写文字。
- **段落级精准回跳**：支持一键或右键「引用选中段落」（去噪语语义块 `B1..B200` + W3C `#:~:text=`）。点击 `↗` 若原页已打开则无刷新居中滚动并触发 2 秒脉冲高亮（改版时降级定位最近标题并给提示），未打开或在 Obsidian 中点击则通过 Text Fragment 直达原文。

### 4. 浏览器书签与 Obsidian 多设备双向同步
- **深度书签管理**：单分支手风琴书签树、可点击斜杠面包屑、全局搜索、左侧新建文件夹与右键新建子文件夹、独立 30 天书签回收站，以及带前置安全 HTML 备份的时间戳双向同步。
- **Obsidian Vault 多设备双向同步（`Pull → Merge → Push`）**：字段级 HLC（`fieldClock`）收敛、90 天 `PurgeTombstone` 防复活、云盘冲突副本自愈、`## Highlights` 导出、`## Note` 双向回流与 `conflictCopyMd` 零丢字冲突合并，**受管区块外手写内容与自定义 YAML 100% 保留**。
- **无损保序备份恢复**：双向对齐 Chrome 原生 Netscape HTML 标准（保留文件夹与书签交错顺序及空文件夹）与 `.dotmark.json` v3 看板备份（兼容 v1/v2）。

---

## BYOK AI 与支持模型

DotMark **不配置 AI 也可 100% 完整使用**，且未配置时保证零外发请求。如需启用 AI，自带 Key（BYOK）即可直连：

| 服务商 | 兼容生态 | API Key | 说明 |
|---|---|---|---|
| **OpenAI 兼容** | OpenAI、DeepSeek、OpenRouter、Groq、Together 及自建代理 | 必填 | 支持设置页**零 Token 被动探活**（`/models`） |
| **本地 Ollama / vLLM** | 任意 `localhost` / `127.0.0.1` OpenAI 兼容端点 | 可免填 | 推理全程留在本机，彻底离线 |
| **Anthropic** | 官方 Messages API（Claude 系列） | 必填 | 浏览器直连目标端点 |
| **Google Gemini** | 官方 Generative Language API（Gemini 系列） | 必填 | 浏览器直连目标端点 |

- **连通验证门禁**：在独立弹窗配置 API 并通过「测试连通」后才解锁下方核心开关（修改或清除配置自动重新锁定）；静动态双健康提示精准区分余额不足、上下文超长、鉴权失效与频率受限。
- **非破坏性「传统｜AI」双视角**：全屏看板与纯本地独立 AI 收藏夹支持零写入预览 AI 聚类结构，内置 SWR 秒开预热与 3 路并发分批，切回传统模式原有排序与目录 100% 纹丝不动。
- **双栏树状连线整理弹窗**：看板未整理分类、项目子分组与收藏夹整理统一采用左右双栏对照 + 实时贝塞尔连线预览，支持改名微调与一键撤销。

---

## 快速开始

### 环境要求
- **浏览器**：Chrome 123+ 或 Edge 123+（支持 Manifest V3 与 CSS `light-dark()`）
- **源码构建**：Node.js `>= 22.12`

### 方式一：从源码 3 步构建（当前推荐）

```sh
git clone https://github.com/nodelan/DotMark.git
cd DotMark
npm ci

# 构建 Chrome 版本 -> .output/chrome-mv3
npm run build

# 构建 Edge 版本 -> .output/edge-mv3
npm run build -- --browser edge
```

1. 打开 `chrome://extensions`（或 `edge://extensions`）并开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择 `.output/chrome-mv3`（或 `.output/edge-mv3`）。
3. 将 **DotMark** 固定到工具栏，按 `Alt+A`（macOS：`⌥A`）即可随时呼出侧边面板。

### 方式二：预编译压缩包（GitHub Releases）

前往 [GitHub Releases](https://github.com/nodelan/DotMark/releases) 下载对应版本 `.zip` 并解压至固定目录，按上述步骤加载即可。

### 方式三：本地固定目录 + 一键原地热升级

若长期指向固定未封装目录，构建时同步覆写该目录，随后在侧栏或设置页点击 **立即热升级** 即可原地重载，完整保留扩展 ID 与所有 IndexedDB 数据：

```sh
DOTMARK_UNPACKED_DIR="/path/to/your/unpacked-dotmark" npm run build:local
```

---

## 快捷键与权限说明

| 快捷键 / 指令 | 适用场景 | 功能说明 |
|---|---|---|
| `Alt+A`（macOS `⌥A`） | 全局 | 打开或收起 DotMark 侧边面板 |
| `Alt+S`（macOS `⌥S`） | 全局 | 一键收藏当前页（闭栏时右上角弹出 Liquid Glass 提示） |
| `⌘K` / `Ctrl+K` | 侧边栏 / 全屏看板 | 快速聚焦搜索框 |
| `⌘S` / `Ctrl+S` | 侧边栏一般模式 | 快速新增收藏或书签（重复按键保留既有收藏） |
| `dm` + `Space` | 浏览器地址栏 | 实时搜索并跳转本地收藏网页 |
| `⌘↵` / `Ctrl+Enter` | 笔记编辑器 | 立即保存 Markdown 笔记（日常输入也已实时自动保存） |

> 全局快捷键可在「设置 → 键盘快捷键」查看并一键跳转至浏览器快捷键设置页自定义。

| 权限 | 类型 | 用途与拒绝降级 |
|---|---|---|
| `activeTab`, `tabs`, `scripting`, `sidePanel`, `contextMenus`, `storage`, `alarms`, `favicon` | 必要 | 原生侧栏与分屏笔记、手势触发采集、右键引用段落、定时清理与站点图标 |
| `http://*/*`, `https://*/*` | 可选 | 仅在补抓封面、正文区块提取或请求自定义 AI 端点时按需申请；**拒绝后仍可收藏网址与记笔记** |
| `bookmarks` | 可选 | 仅在主动打开浏览器书签或开启书签同步时申请；不启用完全不触碰书签 |

---

## 隐私与本地优先承诺

- **100% 本地存储**：收藏、项目、子分组、笔记与偏好全部保存在本地 IndexedDB（`dotmark`，Dexie v3）；卸载扩展即由浏览器一并清除。
- **封面零二进制**：封面仅存远程图片 URL（`referrerPolicy="no-referrer"`），Dexie 内绝不写入 Base64 或 Blob 图片。
- **严格隔离本地密钥**：阅读位置、AI API Key（`localSecrets`）、目录句柄、AI 缓存与隐私列表（`localHandles`）永不离开本机，绝不进入备份、Obsidian 同步或诊断日志。
- **零隐私诊断日志**：7 天本地日志仅记录时间戳、固定事件代码与版本号，绝不含网址、标题、笔记、密钥或原始错误堆栈。

---

## 常见问题（FAQ）

<details>
<summary><strong>不配 AI API Key 可以正常使用吗？</strong></summary>

完全可以。侧栏收藏、全屏 Dashboard、项目看板、虚线子分组、FLIP 拖拽、分屏笔记、段落精准回跳、书签同步、Obsidian 同步与标准备份恢复全部 100% 本地免费可用，且无任何外发网络请求。
</details>

<details>
<summary><strong>AI 会读取我的私密项目或敏感书签吗？</strong></summary>

不会。右键任意看板项目或书签文件夹开启「隐私模式」后，该目录会被彻底排除在 AI 视角、AI 分类与双栏 AI 整理之外。
</details>

<details>
<summary><strong>没有云端账号，如何在多台电脑之间同步？</strong></summary>

在「设置 → 项目看板 → Obsidian 同步」中选择一个由 iCloud Drive、Dropbox、OneDrive、Syncthing 或 Git 同步的本地目录即可。内置 HLC 合并引擎与云盘冲突副本自愈会自动保持多端项目、子分组、卡片与笔记一致。
</details>

<details>
<summary><strong>DotMark 和 Obsidian 是替代关系还是互补关系？</strong></summary>

互补关系。Obsidian 擅长深度长文写作与知识库沉淀；DotMark 负责低摩擦网页视觉收藏、阅读状态管理与原文段落锚点摘录，再同步进 Vault 的受管区块 `<!-- dotmark:start/end -->` 内，完全不干扰你的手写笔记和自定义 YAML。
</details>

---

## 开发与验证

**技术栈**：WXT · React 19 · TypeScript · Tailwind CSS v4 · Dexie（IndexedDB v3）· 零依赖 Pointer Events · Vitest（`fake-indexeddb` + `linkedom`）

```sh
npm run dev         # 启动 WXT 开发模式
npm run lint        # ESLint 静态检查
npm run typecheck   # WXT 类型生成 + tsc --noEmit
npm test            # 全量自动化测试（60 个测试文件 / 540 项测试）
npm run build       # 构建 Chrome 生产包（.output/chrome-mv3）
npm run zip         # 打包带版本号的安装 ZIP
```

- **Pre-commit 钩子**：`npm ci` 自动启用 `.githooks/pre-commit`，提交前依次执行 `lint`、`typecheck` 与 `test`。
- **规范与设计文档**：[AGENTS.md](AGENTS.md) · [DESIGN.md](docs/DESIGN.md) · [SYNC.md](docs/SYNC.md) · [综合项目方案](docs/plans/2026-12-06-dotmark-project-plan.md) · [真机验收记录](docs/verification/full-screen-board.md)

---

## 路线图与版本

DotMark 遵循 **Open Core** 路线，当前正推进 **Step 1（免费开源纯本地闭环）**（[完整产品愿景与四步路线图](docs/plans/2026-12-11-dotmark-product-vision-and-roadmap.md)）：

- [x] **基线底座（`v0.1.1`–`v0.1.57`）**：侧栏、Dashboard、全屏看板、书签与 Obsidian 双向同步、本地热升级、Tier S/A 性能重构
- [x] **S1.0（`v0.1.58`）**：生命周期加固、领域模块拆分与 Dexie `v2` 清理
- [x] **S1.1（`v0.1.59`–`v0.1.65`）**：正文语义块（`B1..B200`）、双模段落回跳与 2 秒脉冲高亮、Obsidian `## Highlights`
- [x] **S1.2（`v0.1.66`）**：项目内虚线子分组（`BoardGroup`、Dexie `v3`、跨组拖拽、`.dotmark.json` v3 与 HLC 合并）
- [x] **S1.3（`v0.1.67`–`v0.1.70`）**：BYOK AI 引擎、弹窗式 API 配置、编辑页摘要与三端笔记 AI 生成接 S1.1 回跳
- [x] **S1.3.1（`v0.1.71`–`v0.1.96`）**：笔记实时自动保存、GitHub 在线更新检查、AI 连通门禁与零 Token 探活、非破坏性「传统｜AI」双视角（SWR + 3 路并发）、双栏树状连线 AI 整理、隐私模式、四语本地化与 M3 冷靛蓝视觉统一
- [ ] **S1.3.5（下一项）**：Obsidian 同步分包懒加载（`<500 kB`）、剔除生产 `poc`、补齐 `_locales`，上架 Chrome Web Store / Edge Add-ons 抢先公测（`v0.2.0`）
- [ ] **S1.4**：主动式多模态素材卡片（看板内播 YouTube、图片灯箱、原生 Markdown 卡片）
- [ ] **S1.5**：侦探节点画布初版（项目内网格 ↔ 画布切换、自由连线与汇总节点）
- [ ] **S1.6**：`v1.0.0` 正式版封版验收与开源大推

<details>
<summary><strong>展开完整版本演进记录（v0.1.6 – v0.1.96）</strong></summary>

- **`0.1.91`–`0.1.96`**：新增看板项目与收藏夹隐私模式、传统收藏夹左侧新建文件夹/右键新建子文件夹；完成中/英/日/西四语本地化与设置页语言下拉；精简快捷键至 4 项（`Alt+A`/`Alt+S`/`⌘K`/`⌘S`）与 3 项核心 AI 开关；统一状态徽章与 Liquid Glass 材质。
- **`0.1.82`–`0.1.90`**：落地 M3 冷靛蓝 AI 与在读视觉体系；新增斜杠面包屑；统一看板与收藏夹为双栏树状连线 AI 整理弹窗（共用 `useTreeConnector`）；AI 收藏夹单分支手风琴展开；落地 SWR 秒开预热与 3 路并发分批。
- **`0.1.74`–`0.1.81`**：移除受限的 Gemini Nano 聚焦三大 BYOK 服务商；重构全屏「传统｜AI」双视角与独立本地 AI 收藏夹；换装负空间建筑折角书签 Logo 与去胶囊侧栏顶栏。
- **`0.1.71`–`0.1.73`**：笔记实时自动保存与 AI 覆盖确认；移除旧套餐占位 UI 并接入 GitHub Releases 更新检查；落地 S1.3.1 连通门禁、零 Token 探活与非破坏性看板 AI 视角。
- **`0.1.67`–`0.1.70`**：完成 S1.3 BYOK AI 能力层（`src/core/ai/`）、独立弹窗 API 设置、编辑页摘要、分类推荐、整理预览撤销与笔记 AI 生成锚点回跳。
- **`0.1.66`**：完成 S1.2 项目内虚线子分组（`BoardGroup`、Dexie `v3`、跨组拖拽、`.dotmark.json` v3 与 HLC/Obsidian 兼容）。
- **`0.1.58`–`0.1.65`**：S1.0 架构拆分与 Dexie `v2`；S1.1 段落精准回跳、右键引用、Obsidian `## Highlights`、卡片笔记角标、活动页笔记条与 82 项全仓修复。
- **`0.1.41`–`0.1.57`**：零依赖 Pointer Events + FLIP 拖拽；Netscape HTML 与 `.dotmark.json` 破坏性保序恢复；Dashboard 焦点视图；Tier S/A 性能重构。
- **`0.1.21`–`0.1.40`**：Stitch 设置页、时间戳双向书签同步、Obsidian HLC 多设备双向同步（`docs/SYNC.md`）、本地原地热升级与 7 天零隐私诊断。
- **`0.1.6`–`0.1.20`**：侧边面板定稿、全屏看板、Chrome 原生分屏极简笔记、手风琴书签树、归档与 30 天回收站。

</details>

---

## 参与贡献、致谢与授权

- **参与贡献**：欢迎通过 [GitHub Issues](https://github.com/nodelan/DotMark/issues) 提交缺陷反馈、功能建议、PR 或多语言翻译优化。提交代码前请遵循 [AGENTS.md](AGENTS.md) 并确保 `npm run lint && npm run typecheck && npm test` 全部通过。
- **致谢**：URL／元数据／阅读位置原语移植参考自 [LaterOn](https://github.com/gaoyiiiii/LaterOn)（MIT, Copyright © 2026 yiiiii）；感谢 [WXT](https://wxt.dev/)、[Dexie.js](https://dexie.org/)、[React 19](https://react.dev/)、[Tailwind CSS v4](https://tailwindcss.com/) 与 [Material Symbols](https://fonts.google.com/icons) 开源生态。
- **授权条款**：代码采用 **Apache-2.0** 开源协议；`DotMark` 名称与官方品牌标志为保留品牌资产。详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
