<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>Local-first web clipper, paragraph-anchored reader notes, and non-destructive AI project board for Chrome &amp; Edge</strong>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://github.com/nodelan/DotMark/tags"><img src="https://img.shields.io/github/v/tag/nodelan/DotMark?label=version&color=111111&style=flat-square" alt="Latest Version" /></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/nodelan/DotMark?color=444444&style=flat-square" alt="Apache-2.0 License" /></a> <a href="https://github.com/nodelan/DotMark/stargazers"><img src="https://img.shields.io/github/stars/nodelan/DotMark?color=3f51b5&style=flat-square" alt="GitHub Stars" /></a> <a href="#quick-start"><img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge-222222?style=flat-square" alt="Chrome & Edge MV3" /></a> <a href="#core-features"><img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20ZH%20%C2%B7%20JA%20%C2%B7%20ES-3f51b5?style=flat-square" alt="4 Languages" /></a> <a href="#privacy--local-first-guarantee"><img src="https://img.shields.io/badge/storage-Local--First-0a7a42?style=flat-square" alt="Local-First" /></a> <a href="#development--verification"><img src="https://img.shields.io/badge/tests-540%20passed-2b6cb0?style=flat-square" alt="540 Tests Passed" /></a></p>

<p align="center"><a href="#showcase">Showcase</a> · <a href="#why-dotmark">Why DotMark</a> · <a href="#core-features">Features</a> · <a href="#byok-ai--supported-providers">BYOK AI</a> · <a href="#quick-start">Quick Start</a> · <a href="#faq">FAQ</a> · <a href="#roadmap">Roadmap</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase/board-groups-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase/board-groups-light.png" />
    <img src="docs/assets/showcase/board-groups-light.png" alt="DotMark Full-Screen Project Board with Dashed Sub-Groups" width="100%" />
  </picture>
</p>

---

**DotMark** pairs a high-signal **Monochrome Liquid Glass** workspace and **M3 Cold-Indigo** AI accents with full-color web page covers—bringing low-friction clipping, paragraph-accurate reader notes, visual project boards with dashed sub-groups, non-destructive AI views, and two-way Chrome Bookmarks / Obsidian sync into a single Manifest V3 extension.

Everything lives locally in your browser's IndexedDB (**zero accounts, zero telemetry, zero mandatory cloud**), with native **English, 简体中文, 日本語, and Español** UI and one-click **Privacy Mode** to exclude sensitive folders from any AI request.

---

## Showcase

### Interactive Workflows

#### 1. Full-Screen Board: Dashboard → Dashed Sub-Groups Drag → Cold-Indigo AI View → Dual-Column Tree AI Organize
> Switch from the Dashboard focus view into a project board, drag cards across dashed sub-groups with zero-dependency FLIP physics, toggle the non-destructive **AI View**, and inspect live curved Bezier mappings in the dual-column AI organize modal.

<p align="center">
  <img src="docs/assets/showcase/board-workflow.gif" alt="DotMark Full-Screen Board, Dashed Sub-Group Drag, AI View, and Dual-Column Tree AI Organize Demo" width="100%" />
</p>

#### 2. Native Side Panel: Quick Filter → Paragraph-Anchored Notes → Card Editor
> Browse saved pages in Chrome's native side panel, switch between reading and editing Markdown notes with clickable S1.1 paragraph jump anchors, and edit card summaries, projects, and sub-groups in place.

<p align="center">
  <img src="docs/assets/showcase/sidepanel-note.gif" alt="DotMark Native Side Panel, Paragraph Anchor Notes, and Card Editor Demo" width="420" />
</p>

### Core Screens

| Light Mode Liquid Glass (Dashed Sub-Groups) | Dark Mode Liquid Glass (Follows System) |
| :---: | :---: |
| ![DotMark Board Light Mode](docs/assets/showcase/board-groups-light.png) | ![DotMark Board Dark Mode](docs/assets/showcase/board-groups-dark.png) |

| Non-Destructive AI View (Cold-Indigo Projection) | Dual-Column Tree-Connector AI Organize Modal |
| :---: | :---: |
| ![DotMark Non-Destructive AI View](docs/assets/showcase/board-ai-view.png) | ![DotMark Dual-Column AI Organize Modal](docs/assets/showcase/ai-tree-organize.png) |

<details>
<summary><strong>More screenshots: Dashboard, Settings (4 Languages &amp; BYOK AI Gate), and Side Panel 3-Up View</strong></summary>

<br />

| Dashboard Focus View | Settings · 4-Language Dropdown, 4 Shortcuts &amp; AI Gate |
| :---: | :---: |
| ![DotMark Dashboard](docs/assets/showcase/dashboard-light.png) | ![DotMark Settings](docs/assets/showcase/settings-ai.png) |

<p align="center">
  <img src="docs/assets/showcase/sidepanel-and-note.png" alt="DotMark Side Panel, Paragraph-Anchored Notes, and Card Editor 3-Up View" width="100%" />
</p>

</details>

---

## Why DotMark?

| Dimension | Traditional Bookmarks / Cloud Read-Later | DotMark (Local-First) |
|---|---|---|
| **Visual Organization** | Flat text lists or rigid folder trees | **Dashboard + Full-Screen Visual Boards + Dashed Sub-Groups** with 60fps zero-dependency Pointer Events + FLIP drag |
| **Safe AI Organization** | Overwrites folders blindly or locks behind subscriptions | **Non-destructive Classic \| AI dual views + dual-column tree-connector preview**, Privacy Mode exclusion, and one-click Undo |
| **Read &amp; Annotate** | Notes detached from source paragraphs | **Native split-screen reader notes + real-time auto-save + paragraph jump anchors** (2s pulse highlight &amp; W3C Text Fragment fallback) |
| **Data Ownership** | Account lock-in and proprietary cloud formats | **100% local IndexedDB**, free two-way **Obsidian Vault HLC sync**, **Chrome Bookmarks sync**, and lossless **`.dotmark.json` v3 / Netscape HTML** backups |
| **Native Craft** | External font CDNs and cluttered chrome | Bundled local woff2 fonts &amp; icons, Light/Dark/System themes, and **EN / ZH / JA / ES** localization |

---

## Core Features

### 1. Native Side Panel &amp; Instant Clipping
- **Dual Views**: Switch seamlessly between **Project Boards** and **Browser Bookmarks**; auto-detects the active tab and scrolls the category bar to its owning project.
- **Note Badges &amp; Active Note Strip**: Cards with notes show a clickable top-right note badge; when the current tab has a note, a compact preview strip appears directly beneath its card for one-click access.
- **7-Layer Cover Waterfall**: Automatically resolves high-res covers (including YouTube 4-tier fallbacks) with zero binary image storage—storing remote URLs only.
- **Built-in Update Pill**: Quietly surfaces available updates in the header with one-click in-place hot-upgrade for local unpacked builds.

### 2. Full-Screen Project Boards &amp; Dashed Sub-Groups
- **Dashboard Focus View**: Pin high-priority items across all projects into a distraction-free overview with three reading states (Unread / Cold-Indigo Reading / Read).
- **Dashed Sub-Groups (`BoardGroup`)**: Organize cards inside any project into collapsible Liquid Glass dashed containers with inline rename, reorder, cross-group pointer drag, multi-select move, and **safe group deletion** (releases cards back to ungrouped—never deletes items).
- **Privacy Mode**: Right-click any project board or bookmark folder to mark it Private—locking it completely out of AI views and AI organization.

### 3. Paragraph-Anchored Notes &amp; Native Split Reading
- **Chrome Split-Screen Notes**: Opening a note from the board opens or focuses the live webpage on the left and binds a minimal Liquid Glass note panel on the right; switching tabs auto-hides it and returning restores it.
- **Real-Time Auto-Save &amp; Safe AI Overwrite**: Notes save automatically across side panel, split panel, and board drawer; triggering AI note generation on an existing handwritten note prompts **Append vs. Replace** so handwritten thoughts are never silently overwritten.
- **Exact Paragraph Jump**: Quote selected text via button or right-click menu (`B1..B200` denoised semantic blocks + W3C `#:~:text=` Text Fragments). Clicking `↗` smoothly scrolls and pulses the exact paragraph for 2 seconds on open tabs (with graceful heading fallback if a page changed), or jumps via Text Fragment in new tabs and Obsidian.

### 4. Browser Bookmarks &amp; Obsidian Multi-Device Sync
- **Deep Bookmark Management**: Single-branch accordion bookmark tree, clickable slash breadcrumbs, cross-bookmark search, inline folder/subfolder creation, 30-day bookmark trash, and timestamped two-way browser bookmark sync with pre-sync safety HTML backup.
- **Obsidian Vault Two-Way Sync (`Pull → Merge → Push`)**: Field-level HLC (`fieldClock`) convergence, 90-day `PurgeTombstone` anti-resurrection, cloud-drive conflict-copy self-healing, `## Highlights` export, bidirectional `## Note` sync with `conflictCopyMd` zero-loss conflict resolution, and **100% preservation of handwritten content &amp; custom YAML outside `<!-- dotmark:start/end -->`**.
- **Lossless Local Backups**: Standards-compliant Chrome Netscape HTML bookmark backup/restore (preserving interleaved folder/link ordering &amp; empty folders) and `.dotmark.json` v3 board backup/restore (compatible with v1/v2).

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
- **Non-Destructive Classic \| AI Views**: Toggle the full-screen **AI View** (boards &amp; standalone local AI Bookmarks tree) with SWR instant cache warming and 3-way concurrent batching—**zero writes to your real boards or Chrome bookmarks** until you apply.
- **Dual-Column Tree-Connector Organize**: Preview suggested board classifications, project sub-groups, or bookmark folder cleanups side-by-side with interactive Bezier connector lines, custom renaming, and one-click Undo.

---

## Quick Start

### Requirements
- **Browser**: Chrome 123+ or Edge 123+ (Manifest V3 + CSS `light-dark()`)
- **Build from Source**: Node.js `>= 22.12`

### Option 1: Build from Source (Recommended Today)

```sh
git clone https://github.com/nodelan/DotMark.git
cd DotMark
npm ci

# Build for Chrome -> .output/chrome-mv3
npm run build

# Build for Edge -> .output/edge-mv3
npm run build -- --browser edge
```

1. Open `chrome://extensions` (or `edge://extensions`) and enable **Developer mode**.
2. Click **Load unpacked** and select `.output/chrome-mv3` (or `.output/edge-mv3`).
3. Pin **DotMark** to your toolbar and press `Alt+A` (macOS: `⌥A`) to open the side panel.

### Option 2: Prebuilt Archive (GitHub Releases)

When prebuilt `.zip` archives are published on [GitHub Releases](https://github.com/nodelan/DotMark/releases), unzip to a permanent folder and load it via **Load unpacked**.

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

## Development &amp; Verification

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
- **Architecture &amp; Specs**: [AGENTS.md](AGENTS.md) · [DESIGN.md](docs/DESIGN.md) · [SYNC.md](docs/SYNC.md) · [Project Plan](docs/plans/2026-12-06-dotmark-project-plan.md) · [Verification Logs](docs/verification/full-screen-board.md)

---

## Roadmap

DotMark follows an **Open Core** model. **Step 1 (Free, Open-Source Local-First Loop)** progress ([Full Vision &amp; Roadmap](docs/plans/2026-12-11-dotmark-product-vision-and-roadmap.md)):

- [x] **Core Foundation (`v0.1.1`–`v0.1.57`)**: Side panel, Dashboard, visual project boards, bookmark &amp; Obsidian two-way sync, local hot-upgrade, Tier S/A performance
- [x] **S1.0 (`v0.1.58`)**: Lifecycle hardening, domain modularization, Dexie `v2` cleanup
- [x] **S1.1 (`v0.1.59`–`v0.1.65`)**: Denoised semantic blocks (`B1..B200`), dual-mode paragraph jump anchors &amp; 2s pulse highlight, Obsidian `## Highlights`
- [x] **S1.2 (`v0.1.66`)**: Project dashed sub-groups (`BoardGroup`, Dexie `v3`, cross-group drag, `.dotmark.json` v3 &amp; HLC merge)
- [x] **S1.3 (`v0.1.67`–`v0.1.70`)**: BYOK AI engine, modal API setup, card AI summary &amp; note AI generation anchored via S1.1
- [x] **S1.3.1 (`v0.1.71`–`v0.1.96`)**: Real-time note auto-save, GitHub update check, AI verification gate &amp; zero-token probe, non-destructive Classic \| AI views (boards + local AI bookmarks with SWR &amp; 3-way batching), dual-column tree-connector AI organize, Privacy Mode, 4-language UI (`EN`/`ZH`/`JA`/`ES`), M3 Cold-Indigo design pass
- [ ] **S1.3.5 (Next)**: Lazy-load Obsidian sync chunk (`<500 kB`), strip production `poc`, Chrome `_locales`, Early Beta on Chrome Web Store &amp; Edge Add-ons (`v0.2.0`)
- [ ] **S1.4**: Multimodal cards (in-board YouTube player, image lightbox, native Markdown cards)
- [ ] **S1.5**: Detective node canvas (local grid ↔ canvas toggle, freeform links &amp; synthesis nodes)
- [ ] **S1.6**: `v1.0.0` public launch

<details>
<summary><strong>Full Version History (v0.1.6 – v0.1.96)</strong></summary>

- **`0.1.91`–`0.1.96`**: Privacy Mode for project boards &amp; bookmark folders; sidebar folder/subfolder creation; 4-language localization (`zh-CN`/`en`/`ja`/`es`) with Liquid Glass dropdown; simplified 4 shortcuts (`Alt+A`/`Alt+S`/`⌘K`/`⌘S`) &amp; 3 core AI toggles; unified status badges &amp; Liquid Glass modals.
- **`0.1.82`–`0.1.90`**: M3 Cold-Indigo AI &amp; reading palette; clickable slash breadcrumbs; unified dual-column tree-connector AI organize modal (`useTreeConnector`); single-branch accordion AI bookmarks tree; SWR cache prewarming &amp; 3-way concurrent batching.
- **`0.1.74`–`0.1.81`**: Removed environment-limited Gemini Nano in favor of 3 BYOK providers; refactored Classic \| AI views &amp; standalone local AI Bookmarks; folded-bookmark negative-space Logo &amp; de-capsuled side panel topbar.
- **`0.1.71`–`0.1.73`**: Real-time note auto-save &amp; AI overwrite confirmation; removed placeholder pricing UI; GitHub Releases update check; S1.3.1 AI verification gate, zero-token probe, and non-destructive Board AI Lens.
- **`0.1.67`–`0.1.70`**: S1.3 BYOK AI provider layer (`src/core/ai/`), modal API setup, edit-dialog AI summary, classification, organize preview/undo, and anchored AI note generation.
- **`0.1.66`**: S1.2 project dashed sub-groups (`BoardGroup`, Dexie `v3`, cross-group drag, `.dotmark.json` v3 &amp; HLC/Obsidian compatibility).
- **`0.1.58`–`0.1.65`**: S1.0 modularization &amp; Dexie `v2`; S1.1 paragraph jump anchors, right-click quoting, Obsidian `## Highlights`, card note badges, active note strip, and 82 repo-wide fixes.
- **`0.1.41`–`0.1.57`**: Zero-dependency Pointer Events + FLIP drag; destructive Netscape HTML &amp; `.dotmark.json` order-preserving restore; Dashboard focus view; Tier S/A performance refactor.
- **`0.1.21`–`0.1.40`**: Stitch Settings page, timestamped two-way bookmark sync, HLC multi-device Obsidian Vault sync (`docs/SYNC.md`), local hot-upgrade (`npm run build:local`), and 7-day zero-PII diagnostics.
- **`0.1.6`–`0.1.20`**: Side panel baseline, full-screen Stitch board, native split-screen notes, accordion bookmarks tree, archive &amp; 30-day trash.

</details>

---

## Contributing, Acknowledgements &amp; License

- **Contributing**: Bug reports, feature ideas, PRs, and localization improvements (`zh-CN`, `en`, `ja`, `es`, or new languages) are very welcome via [GitHub Issues](https://github.com/nodelan/DotMark/issues). Please follow [AGENTS.md](AGENTS.md) and ensure `npm run lint && npm run typecheck && npm test` pass.
- **Acknowledgements**: URL/metadata/reading-position primitives adapted from [LaterOn](https://github.com/gaoyiiiii/LaterOn) (MIT, Copyright © 2026 yiiiii); powered by [WXT](https://wxt.dev/), [Dexie.js](https://dexie.org/), [React 19](https://react.dev/), [Tailwind CSS v4](https://tailwindcss.com/), and local [Material Symbols](https://fonts.google.com/icons).
- **License**: Code is licensed under **Apache-2.0**. The `DotMark` name and official brand logo remain reserved brand assets. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
