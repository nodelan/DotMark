<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>Local-first web clipper, paragraph-anchored reader notes, and non-destructive AI project board for Chrome &amp; Edge</strong>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://github.com/nodelan/DotMark/releases"><img src="https://img.shields.io/github/v/release/nodelan/DotMark?label=release&color=111111&style=flat-square" alt="Latest Release" /></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/nodelan/DotMark?color=444444&style=flat-square" alt="Apache-2.0 License" /></a> <a href="https://github.com/nodelan/DotMark/stargazers"><img src="https://img.shields.io/github/stars/nodelan/DotMark?color=3f51b5&style=flat-square" alt="GitHub Stars" /></a> <a href="#quick-start"><img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge-222222?style=flat-square" alt="Chrome & Edge MV3" /></a> <a href="#core-features"><img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20ZH%20%C2%B7%20JA%20%C2%B7%20ES-3f51b5?style=flat-square" alt="4 Languages" /></a> <a href="#privacy--local-first-guarantee"><img src="https://img.shields.io/badge/storage-Local--First-0a7a42?style=flat-square" alt="Local-First" /></a> <a href="#development"><img src="https://img.shields.io/badge/tests-540%20passed-2b6cb0?style=flat-square" alt="540 Tests Passed" /></a></p>

<p align="center"><a href="#core-features">Features</a> · <a href="#why-dotmark">Why DotMark</a> · <a href="#byok-ai--supported-providers">BYOK AI</a> · <a href="#quick-start">Quick Start</a> · <a href="#keyboard-shortcuts--permissions">Shortcuts</a> · <a href="#privacy--local-first-guarantee">Privacy</a> · <a href="#faq">FAQ</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase/hero-light.png" />
    <img src="docs/assets/showcase/hero-light.png" alt="DotMark Full-Screen Project Board and Native Side Panel" width="100%" />
  </picture>
</p>

---

**DotMark** pairs a high-signal **Monochrome Liquid Glass** workspace and **M3 Cold-Indigo** AI accents with full-color web page covers—bringing instant clipping, paragraph-accurate reader notes, visual project boards with dashed sub-groups, non-destructive AI views, and two-way Chrome Bookmarks / Obsidian sync into a single Manifest V3 extension.

Everything lives locally in your browser's IndexedDB (**zero accounts, zero telemetry, zero mandatory cloud**), with native **English, 简体中文, 日本語, and Español** UI and one-click **Privacy Mode** to exclude sensitive folders from any AI request.

---

## Core Features

### 1. Visual Project Boards, Dashed Sub-Groups &amp; Non-Destructive AI
- **Dashboard &amp; Dashed Sub-Groups**: Focus priority items in the Dashboard with three reading states (Unread / Cold-Indigo Reading / Read), and group cards inside any project into collapsible dashed containers with 60fps pointer drag and **safe group deletion** (releases cards back to ungrouped—never deletes pages).
- **Non-Destructive Classic \| AI Views**: Toggle the full-screen **AI View** (boards &amp; standalone local AI Bookmarks tree) with instant SWR cache prewarming—**zero writes to your real folders** until you choose to apply.
- **Dual-Column Tree AI Organize**: Preview suggested classifications, project sub-groups, or bookmark cleanups side-by-side with live curved Bezier connectors, custom renaming, and one-click Undo.

<p align="center">
  <img src="docs/assets/showcase/board-workflow.gif" alt="DotMark Dashboard, Dashed Sub-Group Drag, Cold-Indigo AI View, and Dual-Column Tree AI Organize" width="100%" />
</p>

| Light Mode Liquid Glass (Dashed Sub-Groups) | Dark Mode Liquid Glass (Follows System) |
| :---: | :---: |
| ![DotMark Board Light Mode](docs/assets/showcase/board-groups-light.png) | ![DotMark Board Dark Mode](docs/assets/showcase/board-groups-dark.png) |

| Non-Destructive AI View (Cold-Indigo Projection) | Dual-Column Tree-Connector AI Organize |
| :---: | :---: |
| ![DotMark Non-Destructive AI View](docs/assets/showcase/board-ai-view.png) | ![DotMark Dual-Column AI Organize Modal](docs/assets/showcase/ai-tree-organize.png) |

### 2. Native Side Panel &amp; Paragraph-Anchored Reader Notes
- **Instant Side-Panel Clipping**: Switch seamlessly between **Project Boards** and **Browser Bookmarks**; auto-detects the active tab, resolves high-res covers via a 7-layer URL-only waterfall, and surfaces clickable note badges plus an active-page note strip.
- **Chrome Split-Screen Notes**: Open any note from the board to focus the live webpage on the left with a tab-bound Liquid Glass note panel on the right—real-time auto-saved, with **Append vs. Replace** protection before AI overwrites handwritten notes.
- **Exact Paragraph Jump**: Quote selected text via button or right-click menu. Clicking `↗` smoothly scrolls and pulses the exact source paragraph for 2 seconds on open tabs (or jumps via W3C Text Fragments in new tabs and Obsidian).

<p align="center">
  <img src="docs/assets/showcase/sidepanel-note.gif" alt="DotMark Native Side Panel, Paragraph-Anchored Notes, and Card Editor" width="420" />
</p>

### 3. Two-Way Chrome Bookmarks &amp; Obsidian Sync
- **Deep Bookmark Management**: Single-branch accordion bookmark tree, clickable slash breadcrumbs, global search, inline folder/subfolder creation, 30-day bookmark trash, and timestamped two-way browser bookmark sync with pre-sync safety HTML backup.
- **Obsidian Vault Multi-Device Sync (`Pull → Merge → Push`)**: Field-level HLC (`fieldClock`) convergence, 90-day anti-resurrection tombstones, cloud-drive conflict self-healing, `## Highlights` export, bidirectional `## Note` sync with zero-loss conflict merging, and **100% preservation of handwritten content &amp; custom YAML outside `<!-- dotmark:start/end -->`**.
- **Lossless Local Backups**: Standards-compliant Chrome Netscape HTML bookmark backup/restore (preserving interleaved folder/link ordering &amp; empty folders) and `.dotmark.json` v3 board backup/restore (compatible with v1/v2).

### 4. Privacy Mode, 4 Languages &amp; Local-First Craft
- **Privacy Mode**: Right-click any project board or bookmark folder to lock it completely out of AI views and AI organization.
- **Native Craft**: Built-in **English, 简体中文, 日本語, and Español** UI, Light / Dark / System themes, zero external font CDNs (local woff2 fonts &amp; icons), and quiet in-header update notifications.

<details>
<summary><strong>More views: Dashboard, Settings (4 Languages &amp; BYOK AI Gate), and Side Panel Details</strong></summary>

<br />

| Dashboard Focus View | Settings · 4 Languages, 4 Shortcuts &amp; BYOK AI Gate |
| :---: | :---: |
| ![DotMark Dashboard](docs/assets/showcase/dashboard-light.png) | ![DotMark Settings](docs/assets/showcase/settings-ai.png) |

<p align="center">
  <img src="docs/assets/showcase/sidepanel-and-note.png" alt="DotMark Side Panel, Paragraph-Anchored Notes, and Card Editor" width="100%" />
</p>

</details>

---

## Why DotMark?

| Common Pain Point | How DotMark Solves It |
|---|---|
| **Switching browsers leaves bookmarks behind** — Moving between Chrome, Edge, or work/personal profiles traps bookmarks in one browser and breaks folder order | **Zero browser lock-in**: Take all bookmarks, visual boards, and notes anywhere with lossless order-preserving Netscape HTML / `.dotmark.json` backups and folder/Obsidian sync |
| **Years of messy bookmarks you can't find** — Links pile up over months into flat folders, making it impossible to locate what you need later | **Visual boards + safe AI organization**: Turn clutter into full-color visual boards with dashed sub-groups, preview AI clusters in a non-destructive **AI View**, and tidy hundreds of links via **dual-column tree AI organize** with one-click Undo |
| **Privacy worries with cloud &amp; AI tools** — Cloud bookmark services and AI extensions upload internal work links and private pages to third-party servers | **Local-first + Privacy Mode**: 100% local IndexedDB storage (zero accounts, zero telemetry). Right-click any sensitive project or bookmark folder to lock it out of all AI views and requests with **Privacy Mode**, or run **local Ollama** fully offline |
| **Bookmarks stuck inside the browser** — Saved pages and notes stay isolated from your broader knowledge base and other apps | **Open sync with Obsidian &amp; your tools**: Native two-way **Obsidian Vault sync** (untouched handwritten notes &amp; YAML), two-way **Chrome Bookmarks sync**, and open Markdown / HTML / JSON files that sync cleanly via iCloud, Dropbox, OneDrive, Syncthing, or Git |
| **Notes detached from source paragraphs** — Excerpts saved in external apps lose their place in long articles, forcing manual re-searching | **Split-screen notes + exact paragraph jump**: Write Markdown notes right beside the live page and click `↗` anytime to scroll back and pulse-highlight the exact source paragraph |

---

## BYOK AI &amp; Supported Providers

DotMark is **100% usable without AI**—and makes zero outbound requests when AI is unconfigured. When you choose to bring your own key:

| Provider | Compatibility | API Key | Notes |
|---|---|---|---|
| **OpenAI-Compatible** | OpenAI, DeepSeek, OpenRouter, Groq, Together, custom proxies | Required | Supports **zero-token passive health probing** (`/models`) |
| **Local Ollama / vLLM** | Any `localhost` / `127.0.0.1` OpenAI-compatible endpoint | Optional | Keep AI inference 100% on your own machine |
| **Anthropic** | Claude models via official Messages API | Required | Direct browser-to-endpoint calls via BYOK |
| **Google Gemini** | Gemini models via Generative Language API | Required | Direct browser-to-endpoint calls via BYOK |

- **Connection Verification Gate**: Configure your API in the dedicated modal and pass **Test Connection** to unlock AI controls (editing or clearing config re-locks them automatically); static + dynamic health alerts pinpoint quota, context-length, auth, and rate-limit issues.
- **3 Core AI Toggles**: Independently enable or disable card auto-summary, AI notes &amp; anchor writing, and non-destructive AI views / tree organize.

---

## Quick Start

### Requirements
- **Browser**: Chrome 123+ or Edge 123+ (Manifest V3 + CSS `light-dark()`)
- **Build from Source** *(optional)*: Node.js `>= 22.12`

### Option 1: Download Prebuilt Release (Fastest)

1. Download the latest `dotmark-*-chrome.zip` (or `dotmark-*-edge.zip`) from [GitHub Releases](https://github.com/nodelan/DotMark/releases/latest) and unzip it to a permanent folder.
2. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
3. Click **Load unpacked** and select the unzipped folder.
4. Pin **DotMark** to your toolbar and press `Alt+A` (macOS: `⌥A`) to open the side panel.

### Option 2: Build from Source

```sh
git clone https://github.com/nodelan/DotMark.git
cd DotMark
npm ci

# Build for Chrome -> .output/chrome-mv3
npm run build

# Build for Edge -> .output/edge-mv3
npm run build -- --browser edge
```

Then load `.output/chrome-mv3` (or `.output/edge-mv3`) via **Load unpacked** in `chrome://extensions`.

### Option 3: Local Unpacked Directory + One-Click Hot Upgrade

If you load DotMark from a fixed local directory during development, sync builds straight into it and click **Hot Upgrade** inside the side panel or Settings to reload in place while keeping your extension ID and IndexedDB data intact:

```sh
DOTMARK_UNPACKED_DIR="/path/to/your/unpacked-dotmark" npm run build:local
```

---

## Keyboard Shortcuts &amp; Permissions

| Shortcut / Command | Context | Action |
|---|---|---|
| `Alt+A` (`⌥A` on macOS) | Global | Open or close the DotMark side panel |
| `Alt+S` (`⌥S` on macOS) | Global | Save the current page (shows Liquid Glass toast when panel is closed) |
| `⌘K` / `Ctrl+K` | Side Panel / Board | Focus search bar |
| `⌘S` / `Ctrl+S` | Side Panel | Quick-save current page or bookmark (preserves existing entries) |
| `dm` + `Space` | Address Bar (Omnibox) | Instant search across saved pages |
| `⌘↵` / `Ctrl+Enter` | Note Editor | Save Markdown note immediately (real-time auto-save also enabled) |

> Customize global bindings anytime via **Settings → Keyboard Shortcuts** (`chrome://extensions/shortcuts` or `edge://extensions/shortcuts`).

| Permission | Scope | Purpose &amp; Graceful Fallback |
|---|---|---|
| `activeTab`, `tabs`, `scripting`, `sidePanel`, `contextMenus`, `storage`, `alarms`, `favicon` | Required | Native side panel &amp; split notes, user-initiated page clipping, right-click quoting, scheduled cleanup, favicons |
| `http://*/*`, `https://*/*` | Optional | Requested on demand for cover enrichment, block extraction, or custom AI endpoints. **Declining still allows URL clipping &amp; note-taking.** |
| `bookmarks` | Optional | Requested only when you open Browser Bookmarks or enable Bookmark Sync. Untouched otherwise. |

---

## Privacy &amp; Local-First Guarantee

- **100% Local Storage**: Pages, projects, sub-groups, notes, and preferences stay in IndexedDB (`dotmark`, Dexie v3). Uninstalling removes all data.
- **Zero Binary Covers**: Only remote image URLs are stored (`referrerPolicy="no-referrer"`). No Base64 or Blob images ever enter Dexie.
- **Isolated Local Secrets**: Reading positions, AI API keys (`localSecrets`), directory handles, AI caches, and Privacy Mode lists (`localHandles`) never leave your machine and never enter exports, Obsidian sync, or diagnostics.
- **Zero-PII Diagnostics**: 7-day local logs store only timestamps, fixed event codes, and version strings—never URLs, titles, notes, keys, or raw error stacks.

---

## FAQ

<details>
<summary><strong>Can I use DotMark completely without an AI API key?</strong></summary>

Yes. Every core feature—side panel clipping, full-screen Dashboard, project boards, dashed sub-groups, FLIP drag-and-drop, split-screen Markdown notes, paragraph jump anchors, bookmark sync, Obsidian sync, and backups—works 100% offline with zero outbound network requests.
</details>

<details>
<summary><strong>Will AI ever see my private projects or bookmark folders?</strong></summary>

No. Right-click any project board or bookmark folder and enable **Privacy Mode**. Marked folders are strictly excluded from AI View projections, AI classification, and AI organize modals.
</details>

<details>
<summary><strong>How do I sync across multiple computers without a cloud account?</strong></summary>

Point **Settings → Project Boards → Obsidian Sync** to a local folder synced by iCloud Drive, Dropbox, OneDrive, Syncthing, or Git. DotMark's HLC merge engine and cloud-conflict self-healing keep boards, sub-groups, cards, and notes converged across devices automatically.
</details>

<details>
<summary><strong>How does DotMark complement Obsidian instead of replacing it?</strong></summary>

Obsidian excels at long-form writing and evergreen vaults; DotMark gives you zero-friction visual web clipping, reading-state triage, and paragraph-anchored highlights—then syncs cleanly into your Vault's `<!-- dotmark:start/end -->` managed block without touching your handwritten notes or custom YAML.
</details>

---

## Development

**Stack**: WXT · React 19 · TypeScript · Tailwind CSS v4 · Dexie (IndexedDB v3) · Zero-dependency Pointer Events · Vitest (`fake-indexeddb` + `linkedom`)

```sh
npm run dev         # Start WXT dev server
npm run lint        # Run ESLint
npm run typecheck   # Run WXT prepare + tsc --noEmit
npm test            # Run Vitest suite (60 test files / 540 tests)
npm run build       # Production Chrome build (.output/chrome-mv3)
npm run zip         # Create versioned release ZIP
```

- **Pre-commit Hook**: `npm ci` enables `.githooks/pre-commit` automatically (runs `lint`, `typecheck`, and `test` before every commit).
- **Technical Docs**: [AGENTS.md](AGENTS.md) · [DESIGN.md](docs/DESIGN.md) · [SYNC.md](docs/SYNC.md)

---

## Contributing, Acknowledgements &amp; License

- **Contributing**: Bug reports, feature ideas, PRs, and localization improvements (`zh-CN`, `en`, `ja`, `es`, or new languages) are very welcome via [GitHub Issues](https://github.com/nodelan/DotMark/issues). Please follow [AGENTS.md](AGENTS.md) and ensure `npm run lint && npm run typecheck && npm test` pass.
- **Acknowledgements**: URL/metadata/reading-position primitives adapted from [LaterOn](https://github.com/gaoyiiiii/LaterOn) (MIT, Copyright © 2026 yiiiii); powered by [WXT](https://wxt.dev/), [Dexie.js](https://dexie.org/), [React 19](https://react.dev/), [Tailwind CSS v4](https://tailwindcss.com/), and local [Material Symbols](https://fonts.google.com/icons).
- **License**: Code is licensed under **Apache-2.0**. The `DotMark` name and official brand logo remain reserved brand assets. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
