<p align="center">
  <img src="docs/brand/logo.svg" alt="DotMark Logo" width="72" height="72" />
</p>

<h1 align="center">DotMark</h1>

<p align="center">
  <strong>Turn messy browser bookmarks into visual project boards, split-screen notes, and Obsidian files—all local in Chrome &amp; Edge.</strong>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><a href="https://microsoftedge.microsoft.com/addons/detail/dotmark/pnmeamdighlfhppaalkgcmaipllojfnc"><img src="https://img.shields.io/badge/Edge%20Add--ons-Install-0078D7?style=flat-square&logo=microsoftedge&logoColor=white" alt="Install on Microsoft Edge Add-ons" /></a> <a href="https://github.com/nodelan/DotMark/releases"><img src="https://img.shields.io/github/v/release/nodelan/DotMark?label=release&color=111111&style=flat-square" alt="Latest Release" /></a> <a href="LICENSE"><img src="https://img.shields.io/github/license/nodelan/DotMark?color=444444&style=flat-square" alt="Apache-2.0 License" /></a> <a href="https://github.com/nodelan/DotMark/stargazers"><img src="https://img.shields.io/github/stars/nodelan/DotMark?color=3f51b5&style=flat-square" alt="GitHub Stars" /></a> <a href="#quick-start"><img src="https://img.shields.io/badge/platform-Chrome%20%7C%20Edge-222222?style=flat-square" alt="Chrome & Edge" /></a> <a href="#core-features"><img src="https://img.shields.io/badge/i18n-EN%20%C2%B7%20ZH%20%C2%B7%20JA%20%C2%B7%20ES-3f51b5?style=flat-square" alt="4 Languages" /></a> <a href="#privacy"><img src="https://img.shields.io/badge/storage-Local--First-0a7a42?style=flat-square" alt="Local-First" /></a> <a href="#for-developers"><img src="https://img.shields.io/badge/tests-733%20passed-2b6cb0?style=flat-square" alt="733 Tests Passed" /></a></p>

<p align="center"><a href="#why-dotmark">Why DotMark</a> · <a href="#core-features">Features</a> · <a href="#bring-your-own-ai-optional">AI (Optional)</a> · <a href="#quick-start">Quick Start</a> · <a href="#shortcuts--permissions">Shortcuts</a> · <a href="#privacy">Privacy</a> · <a href="#faq">FAQ</a></p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/showcase/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/showcase/hero-light.png" />
    <img src="docs/assets/showcase/hero-light.png" alt="DotMark Full-Screen Project Board and Side Panel" width="100%" />
  </picture>
</p>

---

**DotMark** is a local-first bookmark and reading workspace for Chrome and Edge. Save web pages as visual cards, let AI help tidy years of messy links without touching your original folders, take notes right next to the page, and sync cleanly with Obsidian.

No account, no tracking, no required cloud. Works 100% offline even without AI, in **English, 简体中文, 日本語, and Español**.

---

## Why DotMark?

- **Switch browsers without leaving your bookmarks behind.** Moving from Chrome to Edge, getting a new laptop, or switching between work and personal profiles usually traps your bookmarks inside one browser. With DotMark, your bookmarks, boards, and notes move with you—export in one click with folder order intact, or keep them synced across devices via Obsidian, WebDAV, or a private Git repository.
- **Actually find what you saved months ago.** Bookmarks pile up over time until they turn into an unsearchable mess. DotMark turns raw links into visual cards with covers and sub-groups, then lets AI sort through the clutter—preview the clean AI view first, approve changes side-by-side, and undo anytime.
- **Your private links stay private.** Everyone has internal work pages, dashboards, or personal links that don't belong on a third-party server. Everything in DotMark lives locally in your browser. Right-click any sensitive project or bookmark folder to turn on **Privacy Mode** so AI never sees it, or connect a local **Ollama** model so nothing leaves your computer.
- **Sync with Obsidian and the tools you already use.** Don't lock your research inside a browser. Sync projects and notes two-way with your **Obsidian Vault** (your own writing and frontmatter stay completely untouched), stay in sync with Chrome bookmarks, or export standard HTML and JSON files anytime.
- **Notes that jump straight back to the exact paragraph.** Ever copy a quote from a long article and spend five minutes hunting for it weeks later? Write notes in split view beside the live page, quote any passage, and click `↗` to scroll right back and highlight that exact paragraph.

---

## Core Features

### 1. Visual Project Boards &amp; Safe AI Organization
- **Focus on what matters**: Pin active reads to your Dashboard, track Unread / Reading / Read states, and group cards inside any project into collapsible dashed sections. Drag cards smoothly between groups—deleting a group only ungroups its cards, never deletes your links.
- **Preview AI before changing anything**: Switch between **Classic** and **AI** views to see your boards or bookmarks automatically grouped by topic—without changing a single real folder until you say so.
- **Clean up hundreds of links in minutes**: Open the side-by-side AI organizer to see exactly where each link will move, multi-select links to move in batches, tweak any folder name, apply in one click, or undo right away.

<p align="center">
  <img src="docs/assets/showcase/board-workflow.gif" alt="DotMark Dashboard, Project Sub-Groups, AI View, and Side-by-Side AI Organizer" width="100%" />
</p>

| Light Mode (Dashed Sub-Groups) | Dark Mode (Follows System) |
| :---: | :---: |
| ![DotMark Board Light Mode](docs/assets/showcase/board-groups-light.png) | ![DotMark Board Dark Mode](docs/assets/showcase/board-groups-dark.png) |

| Non-Destructive AI View | Side-by-Side AI Organizer |
| :---: | :---: |
| ![DotMark AI View](docs/assets/showcase/board-ai-view.png) | ![DotMark AI Organizer](docs/assets/showcase/ai-tree-organize.png) |

### 2. Side Panel &amp; Split-Screen Notes
- **Clip without leaving your tab**: Open the browser side panel to switch between Project Boards and Browser Bookmarks. DotMark detects the page you're on, grabs a clean cover image automatically, and shows a quick note bar right under the card if you've already written notes for it.
- **Read on the left, write on the right**: Open a note from any board card to view the live webpage alongside a clean Markdown note panel. Notes save automatically as you type, include a one-click **Undo** button (even after AI note generation), and let you drag the handle between quoted highlights and the editor to resize both panes freely.
- **One-click return to the source**: Quote selected text from the page or right-click menu. Clicking `↗` jumps straight back to that exact paragraph and briefly highlights it—even inside Obsidian.

<p align="center">
  <img src="docs/assets/showcase/sidepanel-note.gif" alt="DotMark Side Panel, Paragraph-Anchored Notes, and Card Editor" width="420" />
</p>

### 3. Chrome Bookmarks, Obsidian, WebDAV &amp; Git Two-Way Sync
- **Browser bookmarks, upgraded**: Browse deep bookmark trees with breadcrumbs and instant search, create folders right from the sidebar, recover mistakes from a 30-day bookmark trash, and sync two-way with Chrome bookmarks (with an automatic HTML safety backup first).
- **Obsidian Vault two-way sync**: Keep your boards, highlights, and notes synced with a local Obsidian folder across multiple computers via iCloud, Dropbox, OneDrive, Syncthing, or Git. Conflicting edits are kept safely without losing a word, and anything you write outside DotMark's section stays 100% untouched.
- **WebDAV &amp; Git API two-way sync (with AI Setup Helper)**: Sync boards, notes, and browser bookmarks directly to any **WebDAV** server (Nextcloud, Jianguoyun, NAS, Alist) or a private **GitHub / Gitea · Forgejo / GitLab** repository via API, with optional client-side **AES-256-GCM end-to-end encryption (E2EE)**, **Private Mode folder exclusion**, automatic pre-overwrite safety backups, and a 1-click **Copy AI Setup Prompt + Paste Auto-Fill** helper that guides any AI to output your exact server fields without touching your secrets.
- **Local MCP Server &amp; Agent Skill (Privacy-Safe)**: Let Claude Code, Codex, Cursor, or Antigravity search and learn from your boards, companion notes, highlights, and bookmarks via the zero-dependency local [MCP Server](mcp/README.md) and [Agent Skill](skills/dotmark-knowledge/SKILL.md). Enforces a two-layer fail-closed privacy wall (sanitized AI Knowledge Pack export + runtime MCP hard filter) so **Private Mode boards and folders can never be accessed by AI**.
- **Standard backups that keep your exact order**: Export and restore bookmarks as standard Chrome HTML (keeping folder order and empty folders) or back up entire boards and notes to a single `.dotmark.json` file.

### 4. Privacy Mode, Password Lock &amp; Clean Everyday Experience
- **One-click Privacy Mode &amp; Password Protection**: Right-click any project or bookmark folder to hide it completely from AI views, AI organizing, and MCP exports—opening a private folder highlights the workspace in a clear frosted-gray privacy frame with a status banner. Enable **Privacy Mode Password Protection** in Settings (PBKDF2-SHA256 stored locally in `localSecrets`, never synced/exported) to require password unlock before entering locked private boards/folders, with configurable auto-lock timeout, instant re-lock, and automatic hiding across Dashboard, All Projects, Search, Trash, and Omnibox while locked.
- **Built to feel native**: Supports Light, Dark, and System themes, 4 built-in languages (`English`, `简体中文`, `日本語`, `Español`), and bundles all fonts and icons locally so it opens fast and works offline.

<details>
<summary><strong>More screenshots: Dashboard, Settings, and Side Panel Details</strong></summary>

<br />

| Dashboard | Settings (Language, Shortcuts &amp; AI Setup) |
| :---: | :---: |
| ![DotMark Dashboard](docs/assets/showcase/dashboard-light.png) | ![DotMark Settings](docs/assets/showcase/settings-ai.png) |

<p align="center">
  <img src="docs/assets/showcase/sidepanel-and-note.png" alt="DotMark Side Panel, Notes, and Card Editor" width="100%" />
</p>

</details>

---

## Bring Your Own AI (Optional)

You don't need an AI key to use DotMark—without one, it makes **zero** network requests. When you do want AI summaries, notes, or cleanup, connect your own provider:

| Provider | What Works | API Key | Notes |
|---|---|---|---|
| **OpenAI-Compatible** | OpenAI, DeepSeek, OpenRouter, Groq, Together, custom gateways | Required | Checks connection without spending tokens |
| **Local Ollama / vLLM** | Any local OpenAI-compatible server on `localhost` | Optional | Runs 100% on your own machine |
| **Anthropic** | Claude models | Required | Connects directly from your browser |
| **Google Gemini** | Gemini models | Required | Connects directly from your browser |

- **Verified before use**: Test your API connection once in Settings to unlock AI features, with clear alerts if a key expires, runs out of credits, or hits a rate limit.
- **Pick only what you want**: Toggle auto-summaries, AI note writing, and AI views / organizing independently.

---

## Quick Start

### Requirements
- Chrome 123+ or Edge 123+
- *(Only if building from source)* Node.js `>= 22.12`

### Option 1: Install from Microsoft Edge Add-ons (One-Click)

Install directly from the official store with automatic updates:

- **[Get DotMark on Microsoft Edge Add-ons](https://microsoftedge.microsoft.com/addons/detail/dotmark/pnmeamdighlfhppaalkgcmaipllojfnc)**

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

Then load `.output/chrome-mv3` (or `.output/edge-mv3`) via **Load unpacked**.

*(Tip: If you update a fixed local folder often, run `DOTMARK_UNPACKED_DIR="/path/to/folder" npm run build:local` and click **Hot Upgrade** inside DotMark to reload without losing data.)*

---

## Shortcuts &amp; Permissions

| Shortcut | Where | What It Does |
|---|---|---|
| `Alt+A` (Mac `⌥A`) | Anywhere | Open or close the side panel |
| `Alt+S` (Mac `⌥S`) | Anywhere | Save the current page right away |
| `⌘K` / `Ctrl+K` | Side Panel / Board | Jump to search |
| `⌘S` / `Ctrl+S` | Side Panel | Quick-save the current page or bookmark |
| `dm` + `Space` | Address Bar | Search your saved pages from the address bar |
| `⌘↵` / `Ctrl+Enter` | Note Editor | Save note immediately (also auto-saves as you type) |

> You can change global shortcuts anytime in **Settings → Keyboard Shortcuts**.

| Permission | Needed? | Why |
|---|---|---|
| Side panel, tabs, menus, storage, alarms, favicons | Required | Power the side panel, split-screen notes, right-click quoting, scheduled trash cleanup, and site icons |
| Website access (`http` / `https`) | Optional | Asked only when fetching page covers, quoting paragraphs, or calling your AI endpoint. **Even if you decline, you can still save links and write notes.** |
| Browser bookmarks | Optional | Asked only if you open Browser Bookmarks or turn on Bookmark Sync |

---

## Privacy

- **Everything stays on your device**: Your pages, boards, notes, and settings live locally in your browser. Uninstalling removes everything.
- **No heavy image dumps**: Covers are saved as lightweight links—no giant image blobs stored in your database.
- **Keys &amp; private folders stay isolated**: Your AI API keys, WebDAV/Git credentials, E2EE passphrases, local folder permissions, reading positions, and Privacy Mode list never leave your machine and never appear in backups, Obsidian files, remote sync payloads, or diagnostic logs. Enable **Exclude Private Mode folders** in WebDAV/Git sync to keep private boards and bookmark folders strictly on-device.
- **No tracking or analytics**: Zero telemetry, zero accounts, and local 7-day diagnostic logs never record your URLs, titles, or notes.

---

## FAQ

<details>
<summary><strong>Can I move my bookmarks and boards if I switch browsers or get a new computer?</strong></summary>

Yes. Export a standard HTML bookmark file or `.dotmark.json` board backup and restore it in the new browser, or point Obsidian Sync at a folder synced with iCloud, Dropbox, OneDrive, Syncthing, or Git.
</details>

<details>
<summary><strong>Can I use DotMark completely without AI?</strong></summary>

Yes. Clipping, visual boards, sub-groups, split-screen notes, paragraph jump anchors, Chrome bookmark sync, Obsidian sync, and backups all work 100% offline with zero network calls.
</details>

<details>
<summary><strong>Will AI ever see my private folders or work links?</strong></summary>

No. Right-click any project or bookmark folder and turn on **Privacy Mode**—it will be completely excluded from AI views and AI organizing. You can also run a local Ollama model so nothing leaves your computer.
</details>

<details>
<summary><strong>Does DotMark replace Obsidian or work alongside it?</strong></summary>

They work great together. Use DotMark to visually collect web pages, manage what you're reading, and quote paragraphs—then sync everything cleanly into your Obsidian Vault without touching your own writing or YAML frontmatter.
</details>

---

## For Developers

**Stack**: WXT · React 19 · TypeScript · Tailwind CSS v4 · Dexie (IndexedDB) · Vitest (`fake-indexeddb` + `linkedom`)

```sh
npm run dev         # Start dev server
npm run lint        # Run ESLint
npm run typecheck   # Run WXT prepare + tsc --noEmit
npm test            # Run test suite (72 files / 733 tests)
npm run build       # Build Chrome extension (.output/chrome-mv3)
npm run zip         # Package release ZIP
```

`npm ci` automatically installs `.githooks/pre-commit` (runs `lint`, `typecheck`, and `test`). Technical references: [AGENTS.md](AGENTS.md) · [DESIGN.md](docs/DESIGN.md) · [SYNC.md](docs/SYNC.md).

---

## Contributing &amp; License

- **Contributing**: Issues, feature ideas, PRs, and translations are always welcome at [GitHub Issues](https://github.com/nodelan/DotMark/issues).
- **Acknowledgements**: URL, metadata, and reading-position helpers adapted from [LaterOn](https://github.com/gaoyiiiii/LaterOn) (MIT, Copyright © 2026 yiiiii). Built with [WXT](https://wxt.dev/), [Dexie.js](https://dexie.org/), [React 19](https://react.dev/), [Tailwind CSS v4](https://tailwindcss.com/), and [Material Symbols](https://fonts.google.com/icons).
- **License**: **Apache-2.0**. The `DotMark` name and official logo are reserved brand assets. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
