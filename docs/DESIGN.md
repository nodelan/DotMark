# DotMark 设计系统规范（DESIGN.md）

> **Stitch Project ID：** `projects/7647866805299044569`（`DotMark Extension Design System`）  
> **Stitch Design System Asset：** `assets/canvas_node_node_14138732307770826915`（`DotMark - Design System`）  
> **官方品牌标志：** [docs/brand/logo.svg](./brand/logo.svg) · [品牌多端预览](./brand/logo-preview.html)  
> **关联文档：** [界面与交互设计方案](./plans/2026-12-06-dotmark-design-plan.md) · [综合项目方案](./plans/2026-12-06-dotmark-project-plan.md)  
> **版本日期：** 2026-12-06

本文档同时承担两项职责：
1. **前端工程实现单一真源（Single Source of Truth）**：提供精确的 Tailwind CSS Token、Liquid Glass 材质 CSS、冷靛蓝语义强调色与组件规范。
2. **Stitch 续画语义规范**：以自然语言视觉描述结合精确色值与尺寸，供后续在 Google Stitch 中生成新界面（如移动端 Web、Onboarding、Obsidian 导出向导等）时保持 100% 视觉一致。

---

## 1. 品牌身份与标志规范

### 1.1 品牌定位与核心口号

- **产品名称：** `DotMark`
- **中文口号：** `项目图板 · 收藏夹 · 个人记忆空间`
- **视觉哲学：** **黑白灰液态玻璃极简美学（Monochrome Liquid Glass Minimalism）**——以极简克制的无彩色阶工具骨架，衬托用户收藏的全彩网页封面与多元生活/工作记忆。

### 1.2 官方矢量标志（双层灰阶叠卡 · 圆钉书签）

源文件位于 [docs/brand/logo.svg](./brand/logo.svg)，采用 `viewBox="0 0 100 100"` 与 `fill="currentColor"`，天然自适应浅色、深色及任意品牌表面：

```xml
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="none">
  <g fill="currentColor">
    <rect x="35" y="6" width="30" height="4.5" rx="2.25" opacity="0.18"/>
    <rect x="28" y="13.5" width="44" height="5.5" rx="2.75" opacity="0.40"/>
    <path fill-rule="evenodd" clip-rule="evenodd" d="M 31 23 L 69 23 Q 80 23 80 34 L 80 87.5 Q 80 92.5 75.5 89.8 L 52.5 76.5 Q 50 75 47.5 76.5 L 24.5 89.8 Q 20 92.5 20 87.5 L 20 34 Q 20 23 31 23 Z M 50 34.5 A 15 15 0 1 0 50 64.5 A 15 15 0 1 0 50 34.5 Z"/>
    <circle cx="50" cy="49.5" r="7.5"/>
  </g>
</svg>
```

**几何语义拆解：**
- **顶部双层叠卡**（`opacity: 0.18` 与 `0.40`）：隐喻「项目图板」的多卡片堆叠与知识沉淀层次。
- **主体圆角书签**（`evenodd` 镂空圆环）：隐喻「收藏夹」与网页锚定。
- **中心实心圆点**（`r="7.5"`）：呼应名称中的 **Dot**，象征「个人记忆空间」的锚点与聚焦核心。

### 1.3 品牌表面与多端适配规范

品牌独立展示、图标容器与浏览器扩展图标遵循以下黑白灰三态规范（详见 [logo-preview.html](./brand/logo-preview.html)）：

| 应用场景 | 容器形态与尺寸 | 背景色 | 标志前景色 | 备注 |
|---|---|---|---|---|
| **Chrome 工具栏图标** | `16×16` / `32×32` / `48×48` / `128×128` PNG | 透明（自动适配浏览器浅/深顶栏） | `#111113`（浅栏）/ `#F5F5F7`（深栏） | 16px 小尺寸下保持单色高辨识度 |
| **品牌静态展示 · 纸白** | 卡片 / 品牌页浅底 | 纸白 `#F5F5F3` | 碳黑 `#111113` | 品牌 Lockup 标准浅底 |
| **品牌静态展示 · 雾灰** | 品牌页中灰底 | 雾灰 `#E5E5E7` | 碳黑 `#111113` | 展示双层灰阶透明度层次 |
| **品牌静态展示 · 碳黑** | 品牌页深底 | 碳黑 `#111113` | 浅纸白 `#F5F5F7` | 品牌 Lockup 标准深底 |
| **iOS / macOS App 图标** | `64×64` 基准圆角 `15px`（等比放大） | 暗底 `#111113` / 浅底 `#FFFFFF` | `#FFFFFF` / `#111113` | 供 Phase 3 独立端沿用 |
| **Apple Watch 组件** | 正圆 `999px`，描边 `2px solid #2E2E34` | `#18181B` | `#F5F5F7` | 供 Phase 3 表盘快捷录音沿用 |

> **品牌底色与 UI 画布色边界说明：** `#F5F5F3`（纸白）与 `#111113`（碳黑）专用于品牌宣传页、App 静态图标与 Lockup 展示；扩展应用内部界面画布与组件表面严格统一采用下文第 3 节的 Stitch Liquid Glass Token（日间 `#F9F9F9` / `#F3F3F3` / `#000000`，夜间 `#131313` / `#1B1B1B` / `#FFFFFF`）。

---

## 2. 视觉氛围与设计哲学

- **整体氛围：** 清透（Airy）、冷静（Composed）、高精度（Precision-crafted）、高信噪比（High Signal-to-Noise）。
- **无彩色阶衬托全彩内容：** 整个操作框架严格遵循**纯正黑白灰无彩色阶（Zero-Chroma Monochrome）**搭配**半透明液态玻璃（Liquid Glass）**，不引入大面积品牌彩色装饰，从而让**全彩 16:9 / 1:1 网页封面图**、清晰的两行中文标题与笔记摘录成为唯一视觉主角。
- **双人群兼顾：** 面向开发者与 AI 重度用户提供全键盘流、等宽技术元信息与深邃极客暗夜模式；面向大众日常用户提供温柔的磨砂玻璃触感、清爽直观的胶囊筛选与零压力的随手收藏体验。
- **极度克制的语义色：** 全站仅在 **冷靛蓝主语义强调色**（统一用于「在读」状态与 AI 语义元素）、**同步状态点**（翡翠绿）以及 **危险/错误反馈**（柔和警示红）上允许出现彩色信号；彻底摒弃高饱和流光/彩虹动画，维持清透冷静的高信噪比画布。

---

## 3. 色彩体系与功能角色（Light & Dark Tokens）

### 3.1 核心角色与语义描述

| 语义角色 | 日间模式（Light） | 夜间模式（Dark） | 视觉描述与功能职责 |
|---|---|---|---|
| **Primary（高对比主色）** | 纯黑 `#000000`（文字 `#E2E2E2`） | 纯白 `#FFFFFF`（文字 `#1B1B1B`） | 主操作按钮（「添加」「保存笔记」「新建项目看板」）与选中态筛选胶囊 |
| **Primary Container** | 深炭灰 `#3B3B3B`（文字 `#FFFFFF`） | 浅银灰 `#D4D4D4`（文字 `#000000`） | 主按钮悬停态与次级强强调容器 |
| **Background / Surface** | 极浅灰白 `#F9F9F9` | 深邃炭黑 `#131313` | 扩展弹窗、全屏看板与设置页底层画布，低眩光耐长时阅读 |
| **Surface Container 层级** | Lowest `#FFFFFF` → Low `#F3F3F3` → Base `#EEEEEE` → High `#E8E8E8` → Highest `#E2E2E2` | Lowest `#0E0E0E` → Low `#1B1B1B` → Base `#1F1F1F` → High `#2A2A2A` → Highest `#353535` | 卡片、输入区、悬停态、置灰按钮与玻璃面板的五级灰阶深度 |
| **On Surface（正文与次要文字）** | 主文字 曜石黑 `#1B1B1B` / 次文字 铅灰 `#474747` | 主文字 柔灰白 `#E2E2E2` / 次文字 雾银 `#C6C6C6` | 卡片标题、正文摘要、侧栏分组名与来源域名 |
| **Outline（边框与分割线）** | 强描边 `#777777` / 弱发丝线 `#C6C6C6` | 强描边 `#919191` / 弱发丝线 `#474747` | 半透明发丝线描边（常以 `/60` 透明度叠加在玻璃容器边缘） |
| **Error（危险与异常）** | 警示深红 `#BA1A1A`（容器 `#FFDAD6`） | 柔和珊瑚红 `#FFB4AB`（容器 `#93000A`） | 确认删除、清空所有网页、同步失败与校验错误提示 |
| **未读（Unread）** | 高对比烟熏黑圆点（`on-surface/85` + 微弱外环）；语义文本回退色 琥珀棕 `#904D00` | 高对比珍珠白圆点（`on-surface/90` + 微弱外环）；语义文本回退色 暖杏 `#FFB77D` | 表示尚未开始阅读的网页 |
| **在读 / AI 强调色（Reading / AI Accent）** | **Material 3 冷靛蓝（Cool Indigo）** `#4338CA`（浅染色面 `rgb(67 56 202 / 6.5%)`、描边 `22%`、胶囊底 `10%`、容器 `#E0E7FF`） | **Material 3 柔紫蓝（Soft Indigo）** `#A5B4FC`（浅染色面 `rgb(129 140 248 / 11%)`、描边 `28%`、胶囊底 `18%`、容器 `#312E81`） | 统一承载「在读」状态点/筛选胶囊与 AI 新建文件夹、AI 增量 `+N` / 角标；静态稳态呈现，零流光动画 |
| **已读 / 已同步（Read / Synced）** | 雾银磨砂圆点（`outline/45`）；已同步语义绿 翡翠绿 `#006C4A`（容器 `#85F8C4`） | 暗雾银磨砂圆点（`outline/55`）；已同步语义绿 薄荷翡翠 `#68DBA9`（容器 `#005137`） | 已读状态降噪退后；同步正常状态以半透翡翠绿微点表达 |

### 3.2 完整 Tailwind Token 定义（对齐 Stitch `DotMark - Design System`）

```ts
// tailwind.config.ts (theme.extend.colors 片段)
export const dotmarkColors = {
  light: {
    'primary': '#000000',
    'on-primary': '#E2E2E2',
    'primary-container': '#3B3B3B',
    'on-primary-container': '#FFFFFF',
    'secondary': '#5E5E5E',
    'on-secondary': '#FFFFFF',
    'secondary-container': '#D4D4D4',
    'on-secondary-container': '#1B1B1B',
    'tertiary': '#3B3B3B',
    'on-tertiary': '#E2E2E2',
    'tertiary-container': '#747474',
    'on-tertiary-container': '#FFFFFF',
    'error': '#BA1A1A',
    'on-error': '#FFFFFF',
    'error-container': '#FFDAD6',
    'on-error-container': '#410002',
    'background': '#F9F9F9',
    'on-background': '#1B1B1B',
    'surface': '#F9F9F9',
    'surface-dim': '#DADADA',
    'surface-bright': '#F9F9F9',
    'surface-container-lowest': '#FFFFFF',
    'surface-container-low': '#F3F3F3',
    'surface-container': '#EEEEEE',
    'surface-container-high': '#E8E8E8',
    'surface-container-highest': '#E2E2E2',
    'on-surface': '#1B1B1B',
    'surface-variant': '#E2E2E2',
    'on-surface-variant': '#474747',
    'outline': '#777777',
    'outline-variant': '#C6C6C6',
    'inverse-surface': '#303030',
    'inverse-on-surface': '#F1F1F1',
    'inverse-primary': '#C6C6C6',
    'shadow': '#000000',
    'scrim': '#000000',
    'unread': '#904D00',
    'on-unread': '#FFFFFF',
    'unread-container': '#FFDCC3',
    'on-unread-container': '#2F1500',
    'reading': '#4338CA',
    'on-reading': '#FFFFFF',
    'reading-container': '#E0E7FF',
    'on-reading-container': '#1E1B4B',
    'ai': '#4338CA',
    'ai-surface': 'rgb(67 56 202 / 6.5%)',
    'ai-surface-hover': 'rgb(67 56 202 / 11%)',
    'ai-line': 'rgb(67 56 202 / 22%)',
    'ai-pill-bg': 'rgb(67 56 202 / 10%)',
    'read': '#006C4A',
    'on-read': '#FFFFFF',
    'read-container': '#85F8C4',
    'on-read-container': '#002114',
  },
  dark: {
    'primary': '#FFFFFF',
    'on-primary': '#1B1B1B',
    'primary-container': '#D4D4D4',
    'on-primary-container': '#000000',
    'secondary': '#C6C6C6',
    'on-secondary': '#1B1B1B',
    'secondary-container': '#474747',
    'on-secondary-container': '#E2E2E2',
    'tertiary': '#E2E2E2',
    'on-tertiary': '#1B1B1B',
    'tertiary-container': '#919191',
    'on-tertiary-container': '#000000',
    'error': '#FFB4AB',
    'on-error': '#690005',
    'error-container': '#93000A',
    'on-error-container': '#FFDAD6',
    'background': '#131313',
    'on-background': '#E2E2E2',
    'surface': '#131313',
    'surface-dim': '#131313',
    'surface-bright': '#393939',
    'surface-container-lowest': '#0E0E0E',
    'surface-container-low': '#1B1B1B',
    'surface-container': '#1F1F1F',
    'surface-container-high': '#2A2A2A',
    'surface-container-highest': '#353535',
    'on-surface': '#E2E2E2',
    'surface-variant': '#474747',
    'on-surface-variant': '#C6C6C6',
    'outline': '#919191',
    'outline-variant': '#474747',
    'inverse-surface': '#E2E2E2',
    'inverse-on-surface': '#303030',
    'inverse-primary': '#5E5E5E',
    'shadow': '#000000',
    'scrim': '#000000',
    'unread': '#FFB77D',
    'on-unread': '#4D2600',
    'unread-container': '#6E3900',
    'on-unread-container': '#FFDCC3',
    'reading': '#A5B4FC',
    'on-reading': '#1E1B4B',
    'reading-container': '#312E81',
    'on-reading-container': '#E0E7FF',
    'ai': '#A5B4FC',
    'ai-surface': 'rgb(129 140 248 / 11%)',
    'ai-surface-hover': 'rgb(129 140 248 / 17%)',
    'ai-line': 'rgb(165 180 252 / 28%)',
    'ai-pill-bg': 'rgb(129 140 248 / 18%)',
    'read': '#68DBA9',
    'on-read': '#003825',
    'read-container': '#005137',
    'on-read-container': '#85F8C4',
  },
} as const;
```

---

## 4. 材质、景深与冷靛蓝语义强调（Liquid Glass CSS）

系统不依赖厚重实色阴影，而是通过 **磨砂玻璃分层（Liquid Glass Layers）+ 1px 顶部内高光（Specular Top Highlight）+ 半透发丝线描边** 构建空间纵深：

- **悬浮导航、快速收藏面板、右侧抽屉与设置卡片（`.liquid-glass-panel`）：** `24px` 高斯模糊与 `180%` 饱和度增强，搭配顶部白色内高光线与柔和长距环境投影。
- **网页收藏卡片（`.liquid-glass-card`）：** 轻盈线性玻璃渐变与顶部高光，列表大视图禁用高成本 `backdrop-filter` 以保障 60fps 滚动；悬停时仅通过 `-translate-y-0.5` 与描边提亮反馈。
- **全屏看板顶部吸顶工具栏：** 外层保持完全透明（`bg-transparent`），仅内部搜索框与筛选胶囊各自具备独立玻璃悬浮质感，滚动时内容自然从胶囊间隙流过。
- **冷靛蓝语义强调（在读状态 + AI 体系）：** 遵循 Apple HIG 无干扰克制原则与 Material 3 Tonal Accent 体系，全站移除彩虹流光动画，统一以冷靛蓝（浅色 `#4338CA` / 暗色 `#A5B4FC`）承载活跃语义：
  - **在读状态点（`.reading-glow-dot`）与「在读」筛选胶囊：** 静态冷靛蓝实心圆点搭配柔和外环（`--dotmark-ai-pill-bg`）；「在读」筛选胶囊选中态采用冷靛蓝浅染色底面（`--dotmark-ai-surface-hover`）与冷靛蓝文字/描边。
  - **AI 文件夹与归类三态：**
    1. **AI 新建文件夹**：`1px solid var(--dotmark-ai-line)` 描边 + `var(--dotmark-ai-surface)` 轻染色底面 + 冷靛蓝染色 `AiFolderIcon`。
    2. **有 AI 归入的现有文件夹**：稳定黑白灰加亮描边（`--dotmark-line-strong`）与底面，右侧总数旁紧邻紧凑冷靛蓝 `+N` 增量胶囊（`width: fit-content`，不挤压文件夹标题）。
    3. **AI 归入书签卡片**：稳态加亮边框 + 卡片右上角紧凑冷靛蓝 `AI 归类` / `AI` 角标。

```css
.liquid-glass-panel {
  background: linear-gradient(155deg, rgba(255, 255, 255, 0.86) 0%, rgba(243, 243, 243, 0.68) 100%);
  backdrop-filter: blur(24px) saturate(180%);
  -webkit-backdrop-filter: blur(24px) saturate(180%);
  box-shadow:
    inset 0 1px 0 0 rgba(255, 255, 255, 0.95),
    inset 0 -1px 0 0 rgba(0, 0, 0, 0.04),
    0 18px 40px -14px rgba(0, 0, 0, 0.12),
    0 4px 12px -2px rgba(0, 0, 0, 0.05);
}

.dark .liquid-glass-panel {
  background: linear-gradient(155deg, rgba(38, 38, 38, 0.78) 0%, rgba(20, 20, 20, 0.68) 100%);
  box-shadow:
    inset 0 1px 0 0 rgba(255, 255, 255, 0.14),
    inset 0 -1px 0 0 rgba(0, 0, 0, 0.40),
    0 20px 44px -14px rgba(0, 0, 0, 0.55);
}

.liquid-glass-card {
  background: linear-gradient(150deg, rgba(255, 255, 255, 0.84) 0%, rgba(248, 248, 248, 0.66) 100%);
  backdrop-filter: blur(18px) saturate(165%);
  -webkit-backdrop-filter: blur(18px) saturate(165%);
  box-shadow:
    inset 0 1px 0 0 rgba(255, 255, 255, 0.94),
    0 10px 26px -12px rgba(0, 0, 0, 0.10),
    0 2px 6px -1px rgba(0, 0, 0, 0.04);
}

.dark .liquid-glass-card {
  background: linear-gradient(150deg, rgba(32, 32, 32, 0.78) 0%, rgba(18, 18, 18, 0.66) 100%);
  box-shadow:
    inset 0 1px 0 0 rgba(255, 255, 255, 0.12),
    0 12px 28px -12px rgba(0, 0, 0, 0.52);
}

.reading-glow-dot {
  background: var(--dotmark-reading);
  box-shadow: 0 0 0 2px var(--dotmark-ai-pill-bg);
}
```

---

## 5. 字体、几何形状、间距与动效 Token

### 5.1 字体族与字阶（11 档）

- **中文标题与正文：** `Noto Sans SC`（系统回退 `"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`）
- **英文界面文案：** `Inter`（系统回退 `-apple-system, BlinkMacSystemFont, sans-serif`）
- **技术元信息（来源域名、快捷键 `⌘K`、日期 `12/05`、数量/积分）：** `JetBrains Mono`（系统回退 `ui-monospace, SFMono-Regular, Menlo, monospace`）

| Token | 字体族 | 字号 / 行高 | 字重 | 字距 | 典型用途 |
|---|---|---|---|---|---|
| `display-lg` | Noto Sans SC | `36px / 44px` | `700` | `-0.5px` | 桌面主标 / 引导页大标题 |
| `display-lg-mobile` | Noto Sans SC | `28px / 36px` | `700` | `-0.25px` | 窄屏 / 移动端主标题 |
| `headline-lg` | Noto Sans SC | `24px / 32px` | `600` | `-0.25px` | 设置页主标题、看板大标题 |
| `headline-md` | Noto Sans SC | `20px / 28px` | `600` | `0px` | 模态框标题、抽屉标题 |
| `title-lg` | Noto Sans SC | `16px / 24px` | `600` | `0px` | 设置分区标题、看板分组标题 |
| `title-md` | Noto Sans SC | `15px / 22px` | `600` | `0px` | **网页收藏卡片标题**（固定最多两行 `line-clamp-2`） |
| `body-md` | Noto Sans SC | `14px / 22px` | `400` | `0px` | 笔记正文、输入框文字、卡片两行摘要 |
| `body-sm` | Inter | `13px / 18px` | `400` | `0px` | 英文辅助文案、次级说明 |
| `label-lg` | Noto Sans SC | `13px / 18px` | `500` | `0.1px` | 主/次按钮文字、侧栏导航项 |
| `label-md` | JetBrains Mono | `12px / 16px` | `500` | `0px` | 来源域名（去 `https://www.`）、筛选胶囊、计数 |
| `label-sm` | JetBrains Mono | `12px / 16px` | `400` | `0px` | 首次收藏日期（`12/05`）、快捷键徽章、微标签 |

### 5.2 几何圆角（Shapes）

圆角体系强调**大圆角磨砂容器**与**全圆角胶囊控件**的鲜明对比：

| Token | 像素值 | 物理形态描述 | 适用组件 |
|---|---|---|---|
| `rounded-sm` | `4px` | 锐利微圆角 | 网站 Favicon 小底框（`16×16`） |
| `rounded` (`DEFAULT`) | `8px` | 紧凑圆角 | 快捷键提示块（`⌘K`）、文本输入辅助框 |
| `rounded-md` | `12px` | 柔和中圆角 | 卡片内缩略图块、笔记引文内条、二级小卡片 |
| `rounded-lg` | `16px` | 饱满卡片圆角 | **Liquid Glass 收藏卡片**、下拉菜单、状态选择浮层 |
| `rounded-xl` | `24px` | 悬浮面板大圆角 | 左侧悬浮侧边栏、快速收藏面板、设置分区卡、模态框 |
| `rounded-full` | `9999px` | 全圆角胶囊（Pill-shaped） | 全站按钮（主/次/幽灵/图标）、搜索栏、筛选胶囊、分类标签、状态圆点（`8px × 8px`） |

### 5.3 间距基准（4px / 8px 体系）

| Token | 像素值 | 适用场景 |
|---|---|---|
| `gutter-xs` | `4px` | 图标与短标签间距、圆点与日期间距 |
| `gutter-sm` | `8px` | 卡片内标题/摘要/来源垂直间距、胶囊组间距 |
| `gutter-md` | `12px` | 卡片内容区内边距、输入框内边距 |
| `gutter-lg` | `16px` | 瀑布流列间距、面板内块间距、底部分隔线左右留白 |
| `gutter-xl` / `page-margin` | `24px` | 全屏看板与设置页左右外边距、悬浮侧栏与主区间距 |
| `section` | `32px` | 设置页大分区垂直间距 |

### 5.4 动效与微交互（Motion）

仅对 `transform` 与 `opacity` 做过渡动画，避免触发重排；全部动效支持 `prefers-reduced-motion`：

| Token | 时长 | 缓动曲线 | 用途 |
|---|---|---|---|
| `state-change` | `120ms` | `ease-out` | 按钮按压（`active:scale-[0.98]`）、筛选胶囊切换、状态圆点变更 |
| `card-hover` | `180ms` | `cubic-bezier(0.2, 0, 0, 1)` | 卡片微抬升（`-translate-y-0.5`）、悬浮编辑/删除按钮显隐 |
| `surface-enter` | `220ms` | `cubic-bezier(0.2, 0, 0, 1)` | 模态框、右侧 Note 抽屉、状态浮层展开 |
| `surface-exit` | `150ms` | `cubic-bezier(0.3, 0, 1, 1)` | 模态框、抽屉与浮层收起 |

---

## 6. 核心组件与图标规范

- **图标库：** 统一采用 **Material Symbols Outlined**（Chrome 扩展打包时将常用图标子集字体/SVG 本地内嵌至扩展静态资源，**严禁依赖运行期外网 Google Fonts CDN**，确保离线环境与 CSP 零报错）。
- **五大基准组件（与 Stitch `components/` 严格对应）：**
  1. **Button（胶囊按钮）**：
     - `Primary`：全圆角、日间黑底灰白字 / 夜间白底炭黑字，主 CTA 使用明确动宾短语（如「添加」「新建项目看板」「保存笔记」）。
     - `Secondary`：全圆角、`outline-variant` 描边 + `surface-container-lowest` 底色，用于次级动作（如「预览差异」「配置 API」「AI生成」）。
     - `Tertiary`：透明幽灵胶囊，悬停浅灰底，用于「取消」及轻量导航操作。
     - `Disabled`：`surface-container-highest` + `outline` 文字 + `opacity-70` + `cursor-not-allowed`（用于未连接 AI 时的「整理看板」按钮等）。
     - `Icon`：`36×36`（`w-9 h-9`）圆形玻璃描边按钮，必须提供 `aria-label`。
  2. **Card（液态玻璃卡片）**：
     - **全屏看板瀑布流卡**：`rounded-lg`（`16px`），顶部贴边 `16:9` 全彩封面图（配合 `referrerPolicy="no-referrer"` 与无图优雅灰阶占位），内容区 `12px` 内边距，含两行标题、两行摘要、可选 1–2 行笔记摘录 + `笔记` 胶囊，底部左侧 `Favicon + 域名`、右侧 `首次收藏日期 + 8px 状态圆点`（不显示文字标签）。
     - **扩展弹窗横向紧凑卡**：固定 `112px` 高度（`h-28`），左侧 `1:1` 全彩封面图，右侧标题 + 摘要 + 来源域名；**右下角仅显示首次收藏日期（如 `12/05`），不显示阅读状态文字或圆点**；悬停显示编辑/删除图标按钮。
  3. **Chip（筛选与标签胶囊）**：
     - `Filter Chip`：常规选中态黑/白反色，未选中态磨砂描边；阅读状态筛选胶囊自带 8px 状态点（未读实心点 / 在读冷靛蓝点 / 已读雾银点），其中「在读」选中态与 AI 语义色统一采用冷靛蓝 Tonal 浅染色底面与文字。
     - `Input Chip`：浅灰底可移除标签，右侧带 `14px` 关闭图标。
     - `Dashed Action Chip`：虚线描边全圆角胶囊，用于「新建项目看板」「添加标签」。
  4. **Searchbar（胶囊搜索栏）**：全圆角半透玻璃输入框（`backdrop-blur-md`），内置 `⌘K` 快捷键徽章与放大镜提交图标，聚焦时呈现 `1px` 高对比主色环。
  5. **Status Popover & Note Drawer**：状态切换浮层为 `rounded-lg` 悬浮玻璃菜单（`role="menu"`），右侧 Note 抽屉为 `liquid-glass-panel` 滑出面板，支持顶部原文信息卡与下方编辑/浏览双态切换。

---

## 7. 文案语气与信息规范（Voice & Content）

- **语言：** 简体中文为主、英文完整适配（i18n）；语气简洁、自然、友好、零技术黑话。
- **核心术语统一：**
  - 品牌名：`DotMark`
  - 项目集合：`项目看板`（Board） / 树形书签：`浏览器书签`（Bookmarks）
  - 顶部双分类总入口：`智能书签`（或侧栏「收藏夹」域下切换 `项目看板 | 浏览器书签`）
  - 单条记录：`收藏`（Item / 网页卡片）
  - 关联笔记：`笔记`（Note）
  - 三档阅读状态：`未读` / `在读` / `已读`
- **操作动词规范：** 按钮采用明确动宾短语（如「添加」「新建项目看板」「立即同步」「保存笔记」「标记为已读」），避免模糊的「确定」「提交」。
- **域名与日期格式：** 域名剥离 `https://` 与 `www.` 前缀（如 `github.com`、`arxiv.org`、`sspai.com`）；卡片日期紧凑展示为 `MM/DD`（如 `12/05`，跨年可展示 `YYYY/MM/DD`），并通过 `title` 与 `aria-label` 提供完整年月日。
- **空状态引导：** 采用柔和图标 + 明确下一步动作文案，如「当前筛选条件下暂无收藏 — 点击浏览器右上角 DotMark 图标即可将当前网页存入看板，或切换其他阅读状态查看。」
