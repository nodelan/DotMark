<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>Tame years of messy bookmarks with a side-panel workspace, visual project boards, AI organization, privacy locks, and cross-browser sync.</strong>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://github.com/nodelan/DotMark/releases"><img src="https://img.shields.io/github/v/release/nodelan/DotMark?label=release&color=111111&style=flat-square" alt="Latest Release" /></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/nodelan/DotMark?color=444444&style=flat-square" alt="Apache-2.0 License" /></a> <a href="https://github.com/nodelan/DotMark/stargazers"><img src="https://img.shields.io/github/stars/nodelan/DotMark?color=3f51b5&style=flat-square" alt="GitHub Stars" /></a> <a href="#quick-start"><img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge-222222?style=flat-square" alt="Chrome & Edge" /></a> <a href="#core-features"><img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20%E7%AE%80%20%C2%B7%20%E7%B9%81%20%C2%B7%20JA%20%C2%B7%20ES-3f51b5?style=flat-square" alt="5 Languages" /></a> <a href="#privacy"><img src="https://img.shields.io/badge/storage-Local--First-0a7a42?style=flat-square" alt="Local-First" /></a> <a href="#for-developers"><img src="https://img.shields.io/badge/tests-874%20passed-2b6cb0?style=flat-square" alt="874 Tests Passed" /></a></p>

<p align="center"><a href="#why-dotmark">Why DotMark</a> · <a href="#core-features">Features</a> · <a href="#connect-your-ai-api-optional">AI API (Optional)</a> · <a href="#quick-start">Quick Start</a> · <a href="#shortcuts--permissions">Shortcuts</a> · <a href="#privacy">Privacy</a> · <a href="#faq">FAQ</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase/hero-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase/hero-light.webp" />
    <img src="docs/assets/showcase/hero-light.webp" alt="DotMark Full-Screen Project Board and Native Side Panel" width="100%" />
  </picture>
</p>

---

**DotMark** is a local-first bookmark, project board, and Markdown note workspace built for Chrome, Edge, and Chromium browsers. Keep it open beside your tabs in Side Panel mode, or expand to Full-Screen mode to organize projects, clean up years of browser bookmarks with AI, protect sensitive folders with Privacy Mode + a password lock, and sync everything across browsers, Obsidian, Git, WebDAV, and AI coding agents via MCP.

No accounts, no tracking, no required cloud. Works 100% offline even without AI, and auto-adapts to your browser language across **English, 简体中文, 繁體中文, 日本語, and Español**.

| Chrome Web Store | Microsoft Edge Add-ons |
| :---: | :---: |
| [![Install on Chrome Web Store](https://img.shields.io/badge/Chrome%20Web%20Store-Install-0f9d58?style=for-the-badge&logo=googlechrome&logoColor=white)](https://chromewebstore.google.com/detail/dotmark/ajhaedglpjkkmmfdmkejljnpdiippohi)<br />For Chrome, Arc, Brave &amp; Chromium browsers | [![Install on Microsoft Edge Add-ons](https://img.shields.io/badge/Edge%20Add--ons-Install-0078D7?style=for-the-badge&logo=microsoftedge&logoColor=white)](https://microsoftedge.microsoft.com/addons/detail/dotmark/pnmeamdighlfhppaalkgcmaipllojfnc)<br />For Microsoft Edge with automatic updates |

---

## Why DotMark?

- **Stop losing things in 5, 10, or 20 years of messy bookmarks.** You save pages while browsing so you won't forget them—then months later they vanish inside hundreds or thousands of disorganized links. DotMark turns clutter into visual project boards, lets AI sort old bookmarks automatically, and finds anything the moment you type a single remembered word.
- **Sync across every browser you use.** With new browsers and AI browsers (Chrome, Edge, Edge Lite, Arc, Brave, etc.) launching all the time, links saved in one browser usually get stranded there. DotMark keeps your boards, notes, and bookmarks synced in real time through **Obsidian**, **Git**, or **WebDAV**.
- **Use AI without giving up your privacy.** Work portals, dashboards, and personal links shouldn't be sent to an AI model. Right-click any project or bookmark folder to turn on **Privacy Mode**—AI is completely blocked from reading it—and add a **password lock** as a second layer of protection.
- **Turn your bookmarks into a living knowledge base.** Add Markdown notes, AI summaries, and clickable paragraph quotes to any link, sync straight into your **Obsidian Vault**, or connect your saved library to Claude Code, Codex, Cursor, and Antigravity via our local **MCP Server &amp; Agent Skill**.

---

## Core Features

### 1. Side Panel Mode — Browse &amp; Organize Without Leaving Your Tab
- **Always one shortcut away**: Keep DotMark docked beside any web page (`Alt+A` / `⌥A`) and switch smoothly between **Project Boards** and **Browser Bookmarks** without interrupting what you're reading.
- **Smart clipping with optional AI auto-filing**: Save the current page (`Alt+Z` / `⌥Z`) and let AI file it into the right project automatically—or turn auto-classification off and organize manually.
- **Notes right inside the side panel**: Read or edit Markdown notes, jump straight back to quoted paragraphs (`↗`), or update a card's summary and sub-group in place.

<p align="center">
  <img src="docs/assets/showcase/sidepanel-note.webp" alt="DotMark Side Panel Switching Boards and Bookmarks, Markdown Notes with Quote Anchors, and Card Editor" width="420" />
</p>

### 2. Full-Screen Workspace — Project Boards &amp; Browser Bookmarks
- **Dashboard — Quick-Launch Hub for Daily Sites**: Pin your everyday essentials—company portals, server consoles, admin dashboards, or favorite sites—straight to **Dashboard** (or drag any card onto `Dashboard` in the sidebar without moving it out of its original project). Open them in one click from either the side panel or full-screen workspace, with zero URL typing or folder digging.
- **Project Boards with dashed sub-groups**: Organize links by the projects you're working on. Inside each project folder, group cards into collapsible **dashed sub-groups** so you spot what you need at a glance—drag cards smoothly between groups anytime.
- **Browser Bookmarks, in sync &amp; connected to your projects**: Switch to **Bookmarks** to manage your real browser bookmark tree (hundreds or thousands of links saved over years). Whenever you spot a useful bookmark while organizing, send it straight into any **Project Board**.
- **Instant search**: Can't remember where you saved a link? Type even a single letter or keyword in the side panel or full-screen board (`⌘K` / `Ctrl+K`) to pull it up instantly.

<p align="center">
  <img src="docs/assets/showcase/board-workflow.webp" alt="DotMark Dashed Sub-Groups Drag, Privacy Mode, AI Mode, and Side-by-Side AI Organizer" width="100%" />
</p>

| Light Mode (Project Board &amp; Dashed Sub-Groups) | Dark Mode (Follows System) |
| :---: | :---: |
| ![DotMark Board Light Mode](docs/assets/showcase/board-groups-light.webp) | ![DotMark Board Dark Mode](docs/assets/showcase/board-groups-dark.webp) |

### 3. AI Organization for Both Project Boards &amp; Browser Bookmarks
Both **Project Boards** and **Browser Bookmarks** support visual side-by-side organizing and one-click AI Mode—while refusing to create generic "Unsorted / Misc / Other" catch-all buckets so unmatched links stay safely in place:

<table>
  <tr>
    <td width="60%">
      <img src="docs/assets/showcase/ai-tree-organize.webp" alt="DotMark Side-by-Side AI Organizer with Visual Line Mapping" width="100%" />
    </td>
    <td width="40%" valign="middle">
      <strong>Side-by-Side AI Organizer (Visual Line Mapping)</strong><br /><br />
      Click <strong>AI Organize</strong> in Classic Mode to compare your current tree on the left with AI suggestions on the right, linked by curved connector lines.<br /><br />
      • Checkbox filtering &amp; multi-select drag adjustments<br />
      • Double-click or right-click to rename AI folders<br />
      • Safe preview before applying, with one-click Undo
    </td>
  </tr>
  <tr>
    <td width="60%">
      <img src="docs/assets/showcase/board-ai-view.webp" alt="DotMark Project Board AI Mode" width="100%" />
    </td>
    <td width="40%" valign="middle">
      <strong>Project Boards — One-Click AI Mode</strong><br /><br />
      Switch to <strong>AI Mode</strong> to automatically file unsorted pages into existing projects or new topic boards, highlighted with blue <code>+N</code> counts and AI folder badges.<br /><br />
      • Non-destructive—never alters your Classic boards<br />
      • Strictly skips locked Privacy Mode projects<br />
      • Local cache reopens instantly with zero extra tokens
    </td>
  </tr>
  <tr>
    <td width="60%">
      <img src="docs/assets/showcase/bookmarks-ai-view.webp" alt="DotMark Browser Bookmarks AI Mode" width="100%" />
    </td>
    <td width="40%" valign="middle">
      <strong>Browser Bookmarks — One-Click AI Mode</strong><br /><br />
      Tame years of accumulated browser bookmarks by sorting loose root and mixed-folder links into clean nested folders and AI subfolders.<br /><br />
      • Pure local projection—browser bookmarks stay untouched<br />
      • Top-right <code>AI</code> pill marks newly sorted cards at a glance<br />
      • Private bookmark folders stay excluded; send any link to a board anytime
    </td>
  </tr>
</table>

### 4. Privacy Mode + Password Lock — Two Layers of Protection
- **Layer 1 — Zero AI access**: Right-click any project board or bookmark folder in the left sidebar and enable **Privacy Mode**. AI Mode, AI Organize, and MCP access are completely blocked from reading anything inside it.
- **Layer 2 — Password lock**: Turn on **Privacy Mode Password Protection** in Settings to require a local password before opening private folders, with automatic re-locking, a one-click **Lock** button in the toolbar, and automatic hiding from Dashboard, All Projects, and Search while locked.

<p align="center">
  <img src="docs/assets/showcase/privacy-mode.webp" alt="DotMark Privacy Mode Workspace with Shield Indicator and Toolbar Lock Pill" width="100%" />
</p>

### 5. Board Markdown Notes, AI Summaries &amp; Quote Anchors
- **Markdown notes for every link**: Open split-screen notes right beside any saved webpage. Notes auto-save as you type and include one-click Undo.
- **AI summaries &amp; quote anchors**: Connect your own AI provider (built-in Global/China API, Token Plan &amp; Coding Plan presets, custom gateways, or local Ollama) to summarize articles, draft structured notes, and pull out key **quote anchors (`↗`)**—click any anchor to jump straight back and highlight that exact paragraph on the original page.

<p align="center">
  <img src="docs/assets/showcase/sidepanel-and-note.webp" alt="DotMark Side Panel, Markdown Notes with Quote Anchors, and Card Editor" width="100%" />
</p>

### 6. Cross-Browser Real-Time Sync, Obsidian Knowledge Base &amp; MCP / Agent Skill
- **Real-time sync across browsers &amp; computers**: Keep Chrome, Edge, AI browsers, and multiple machines in sync via **Git** (`GitHub`, `Gitea / Forgejo`, `GitLab`), **WebDAV** (`Nextcloud`, `Jianguoyun`, `NAS`, `Alist`), or **Obsidian**—featuring **out-of-the-box 1-click GitHub connect** (built-in zero-backend OAuth Device Flow that automatically recovers an existing sync repo or creates a private `dotmark-sync` repository and runs the initial sync right after authorization), **1-step Token auto-bootstrap** across Git platforms, a streamlined dual-state sync modal, optional **client-side end-to-end encryption (E2EE)**, **Private Mode exclusion**, fast zero-quota polling with gzip compression, and two-step backup-before-overwrite protection.
- **10-second multi-browser setup &amp; reinstall recovery**: Export an optional **`.dotmark-sync.json` recovery profile** (recommended AES-256-GCM passphrase encryption) for painless one-click recovery after reinstalling or switching machines, copy/paste portable sync config blocks across browsers, or use the built-in **AI Setup Helper**.
- **Obsidian Vault sync**: Creates a clean dedicated folder inside your Obsidian Vault so your project boards, highlights, and notes flow straight into your personal knowledge base (while leaving your own handwritten text and YAML completely untouched).
- **Local MCP Server &amp; Agent Skill**: Connect your bookmarks, boards, and notes to **Claude Code, Codex, Cursor, or Antigravity** as a read-only personal knowledge source via our zero-dependency local [MCP Server](mcp/README.md) and [Agent Skill](skills/dotmark-knowledge/SKILL.md). Settings provides one-click **Preview / Copy MCP JSON Config**, one-click **`SKILL.md` download** from GitHub, and a live **Privacy Wall** badge showing excluded private folders.

| Git · WebDAV · Obsidian Sync (3-Platform Picker &amp; Quick Bar) | Privacy Mode Password Lock &amp; Local MCP / Agent Skill |
| :---: | :---: |
| ![DotMark Sync Configuration Modal](docs/assets/showcase/sync-modal.webp) | ![DotMark Privacy Password Lock and MCP Settings](docs/assets/showcase/sync-and-mcp.webp) |

---

## Connect Your AI API (Optional)

You don't need an AI key to use DotMark—without one, it makes **zero** network requests. When you want AI auto-classification, summaries, notes, or bookmark cleanup, pick from **built-in International &amp; China mainstream API, Token Plan, and Coding Plan presets** (just enter your API Key—no manual URL setup needed) or configure a **Custom API**, with **one-click model auto-detection** and **reasoning-model-safe connection checks**:

| Provider / Plan | What Works | API Key | Notes |
|---|---|---|---|
| **Global Mainstream Presets** | OpenAI, Anthropic (Claude), Google Gemini, OpenRouter, xAI (Grok), Groq | Required | One-click preset; auto-fills official endpoint &amp; default model |
| **Dual-Region APIs, Token &amp; Coding Plans** | DeepSeek, Zhipu GLM / Coding Plan, Alibaba Bailian / Token Plan / Coding Plan, Moonshot Kimi / Coding Plan, MiniMax / Coding Plan, Volcengine Ark / Coding Plan, SiliconFlow | Required | Built-in Global &amp; China regional endpoints plus dedicated Token/Coding Plan routes |
| **Local Ollama** | Local OpenAI-compatible server on `localhost` | Optional | Runs 100% on your own machine—completely offline (vLLM / LM Studio also work via Custom API) |
| **Custom API** | Any OpenAI-compatible, Anthropic, or Gemini endpoint | Configurable | Choose protocol, Base URL, API Key, and fetch or type model ID (prompted automatically if a preset endpoint is unreachable) |

<details>
<summary><strong>Preview Settings: 5 Languages (Auto-Detect), Shortcuts &amp; BYOK AI Setup</strong></summary>

<br />

<p align="center">
  <img src="docs/assets/showcase/settings-ai.webp" alt="DotMark Settings with 5 Languages, Shortcuts, and Connected BYOK AI" width="100%" />
</p>

</details>

---

## Quick Start

### Requirements
- Chrome 123+, Edge 123+, or another Chromium browser supporting Manifest V3
- *(Only if building from source)* Node.js `>= 22.12`

### Option 1: Install from Official Extension Stores (One-Click)

Install directly from the official browser stores with automatic updates:

- **Chrome Web Store (Live)**: [Get DotMark on Chrome Web Store](https://chromewebstore.google.com/detail/dotmark/ajhaedglpjkkmmfdmkejljnpdiippohi) — one-click install for Chrome, Arc, Brave, and Chromium browsers
- **Microsoft Edge Add-ons (Live)**: [Get DotMark on Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/dotmark/pnmeamdighlfhppaalkgcmaipllojfnc) — direct one-click install with automatic store updates

### Option 2: Download Ready-to-Use ZIP (Chrome &amp; Edge)

1. Download the latest `dotmark-*-chrome.zip` (or `dotmark-*-edge.zip`) from [GitHub Releases](https://github.com/nodelan/DotMark/releases/latest) and unzip it to a folder you won't delete.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder.
4. Pin **DotMark** to your toolbar and press `Alt+A` (Mac: `⌥A`) to open it.

### Option 3: Build from Source

```sh
git clone https://github.com/nodelan/DotMark.git
cd DotMark
npm ci

# Chrome -> .output/chrome-mv3
npm run build

# Edge -> .output/edge-mv3
npm run build -- --browser edge
```

Then load `.output/chrome-mv3` (or `.output/edge-mv3`) via **Load unpacked**. Store installs receive automatic updates from the official store; community sideloaded installs check [GitHub Releases](https://github.com/nodelan/DotMark/releases) automatically inside Settings.

---

## Shortcuts &amp; Permissions

| Shortcut | Where | What It Does |
|---|---|---|
| `Alt+A` (Mac `⌥A`) | Anywhere | Open or close the side panel |
| `Alt+Z` (Mac `⌥Z`) | Anywhere | Save the current page right away |
| `⌘K` / `Ctrl+K` | Side Panel / Board | Instant search |
| `⌘S` / `Ctrl+S` | Side Panel | Quick-save the current page or bookmark |

> Customize global shortcuts anytime in **Settings → Keyboard Shortcuts**.

| Permission | Needed? | Why |
|---|---|---|
| Side panel, tabs, menus, storage, alarms, favicons | Required | Power the side panel, split-screen notes, right-click quoting, scheduled trash cleanup, and site icons |
| Website access (`http` / `https`) | Optional | Asked only when fetching page covers, quoting paragraphs, or calling your own AI / WebDAV / Git endpoint. **Even if you decline, you can still save links and write notes.** |
| Browser bookmarks | Optional | Asked only if you open Browser Bookmarks or turn on Bookmark Sync |

---

## Privacy

- **Everything stays on your device**: Your pages, boards, notes, and settings live locally in your browser. Uninstalling removes everything.
- **Two-layer Privacy Mode**: Mark any board or bookmark folder as Private to exclude it from all AI views, AI organizing, and MCP access—and optionally lock it behind a local password.
- **Secrets stay local**: Your AI API keys, WebDAV/Git credentials, E2EE passphrases, privacy password hash, and reading positions never leave your machine and never appear in regular backups or logs (optional `.dotmark-sync.json` sync recovery profiles stay strictly on your device with recommended AES-256-GCM passphrase encryption).
- **Zero tracking**: No accounts, no analytics, no telemetry. Full details in [PRIVACY.md](PRIVACY.md).

---

## FAQ

<details>
<summary><strong>How is DotMark different from browser bookmarks, Raindrop, or Floccus?</strong></summary>

Native browser bookmarks give you a tree but no project boards, notes, or quote anchors; cloud tools like Raindrop require an account and tie advanced features to subscriptions; Floccus focuses purely on bookmark syncing. **DotMark** combines **local-first storage, visual project boards with dashed sub-groups, split-screen Markdown notes &amp; quote anchors, non-destructive AI organizing, two-layer Privacy Mode + password lock, Git/WebDAV/Obsidian sync, and a local MCP server**—free and Apache-2.0 open source.
</details>

<details>
<summary><strong>Can I sync bookmarks between Chrome, Edge, and AI browsers?</strong></summary>

Yes. Use **1-click GitHub connect** (built-in OAuth Device Flow automatically recovers your sync repo and runs the initial sync), connect a private Git repository (Gitea / GitLab), WebDAV server (Nextcloud, Jianguoyun, NAS), or Obsidian Vault in Settings—or migrate anytime via encrypted `.dotmark-sync.json` recovery profiles and lossless HTML / `.dotmark.json` backups.
</details>

<details>
<summary><strong>Can I use DotMark completely without an AI API key?</strong></summary>

Yes. Side panel clipping, Dashboard quick-launch, project boards, dashed sub-groups, bookmark management, instant search, split-screen Markdown notes, quote anchors, Privacy Mode, and Obsidian / WebDAV / Git sync all work 100% without AI.
</details>

<details>
<summary><strong>Will AI or MCP ever see my private folders?</strong></summary>

No. Right-click any project or bookmark folder to turn on **Privacy Mode**—it is strictly excluded from AI Mode, AI Organize, and MCP access. You can also add a Privacy Mode password lock and run local Ollama so nothing leaves your computer.
</details>

<details>
<summary><strong>How does Obsidian Sync work with my existing Vault?</strong></summary>

DotMark creates a dedicated folder inside the Vault you choose and syncs your boards, highlights, and notes two-way. Anything you write outside DotMark's managed section—and your own YAML frontmatter—stays 100% untouched.
</details>

---

## For Developers

**Stack**: WXT · React 19 · TypeScript · Tailwind CSS v4 · Dexie (IndexedDB) · Vitest (`fake-indexeddb` + `linkedom`)

```sh
npm run dev         # Start dev server
npm run lint        # Run ESLint
npm run typecheck   # Run WXT prepare + tsc --noEmit
npm test            # Run test suite (83 files / 874 tests)
npm run build       # Build Chrome extension (.output/chrome-mv3)
npm run zip         # Package release ZIP
```

`npm ci` automatically installs `.githooks/pre-commit` (runs `lint`, `typecheck`, and `test`). Technical references: [AGENTS.md](AGENTS.md) · [DESIGN.md](docs/DESIGN.md) · [SYNC.md](docs/SYNC.md) · [MCP Server](mcp/README.md).

---

## Contributing &amp; License

- **Contributing**: Bug reports, feature requests, PRs, and translations are always welcome via [GitHub Issues](https://github.com/nodelan/DotMark/issues), and workflows or Q&amp;A via [GitHub Discussions](https://github.com/nodelan/DotMark/discussions).
- **Acknowledgements**: URL, metadata, and reading-position helpers adapted from [LaterOn](https://github.com/gaoyiiiii/LaterOn) (MIT, Copyright © 2026 yiiiii). Built with [WXT](https://wxt.dev/), [Dexie.js](https://dexie.org/), [React 19](https://react.dev/), [Tailwind CSS v4](https://tailwindcss.com/), and [Material Symbols](https://fonts.google.com/icons).
- **License**: **Apache-2.0**. The `DotMark` name and official logo are reserved brand assets. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
