---
name: dotmark-knowledge
description: Query and learn from the user's personal DotMark knowledge base (non-private boards, saved webpages, companion Markdown notes, paragraph highlights, and browser bookmarks) via the local dotmark MCP server. Use whenever the user asks about articles they saved, their reading notes or highlights, personal reference docs, bookmarks, interests, or asks you to apply knowledge from their DotMark library. Strictly respects Privacy Mode boundaries.
---

# DotMark Personal Knowledge Skill

Use this skill when the user wants you to recall, search, synthesize, or apply information from their personal **DotMark** library via the `dotmark` MCP server.

## When to Activate

- The user asks "what did I save about ...", "check my DotMark notes/highlights/bookmarks", "summarize my reading list on ...", or "find the link I saved for ...".
- You need personal context on the user's preferred docs, engineering patterns, references, or topics they have curated in DotMark.
- The user asks you to write a memo, design doc, learning digest, or recommendation grounded in their saved articles and highlights.

## Retrieval Workflow

Follow this layered read-only flow so you stay fast and accurate without dumping unnecessary data into context:

1. **Orient first (when the scope is broad or unfamiliar)**
   - Call `dotmark_get_overview` (or read `dotmark://overview`) to discover the user's non-private boards, top domains, reading progress, and recent saves.
   - Call `dotmark_list_boards` (or read `dotmark://boards`) if you need exact board and sub-group structure.
2. **Search narrowly**
   - For saved pages, notes, and highlights: call `dotmark_search_pages` with focused keywords and filters (`board`, `group`, `domain`, `readState`, `hasNote`).
   - For browser bookmarks: call `dotmark_search_bookmarks` with `query`, `folder`, `rootFolder`, or `domain`.
   - For cross-article study or quote synthesis: call `dotmark_list_highlights` (or read `dotmark://highlights`).
3. **Deep-read before quoting or synthesizing**
   - Call `dotmark_get_page_detail` (by `id` or `url`) on the top matching pages to inspect the full `handwrittenMd` companion note, `aiSummaryMd`, and exact `highlights` (`point`, `exactQuote`, `heading`, `textFragmentUrl`).
4. **Respond with grounded citations**
   - Always cite the original **page title** and **source URL** (use `textFragmentUrl` when citing a specific highlighted passage).
   - Clearly distinguish between the user's own handwritten notes, their highlighted quotes from an article, and your own synthesis.

## Strict Privacy Mode Rules (Non-Negotiable)

DotMark enforces a two-layer privacy wall so **Privacy Mode** boards and **Privacy Mode** bookmark folders are strictly inaccessible to AI and MCP:

- **Use ONLY the `dotmark` MCP tools and resources.** Never attempt to bypass MCP by reading Chrome/Edge profile directories, IndexedDB storage, browser `Bookmarks` files, `localSecrets`, `localHandles`, or unexported private Obsidian Vault folders directly from disk.
- **Never probe or guess private content.** If a page, board, or bookmark is not returned by MCP, treat it as absent—state neutrally that it was not found in the exported non-private DotMark snapshot (it may not be saved yet, may be in a newer unsynced change, or may be in Privacy Mode).
- **Never ask the user for API keys, sync passwords, tokens, or E2EE passphrases** stored in DotMark.

## Troubleshooting Setup

If MCP returns `DATA_PATH_NOT_CONFIGURED` or `DATA_PATH_NOT_FOUND`:

1. Ask the user to open **DotMark Settings → MCP Server** to copy the MCP client JSON config (and download the latest `SKILL.md` if needed).
2. Point the MCP server's `DOTMARK_DATA_PATH` environment variable (or `--data` flag) to a local DotMark data source—such as a Remote Sync folder synced with **Exclude Private Folders** enabled, an Obsidian Vault folder, a `.dotmark.json` backup, or a sanitized `dotmark-ai-knowledge.json` file (use `DOTMARK_EXCLUDE_BOARDS` / `DOTMARK_EXCLUDE_FOLDERS` when reading unfiltered local mirrors). See `mcp/README.md` for copy-paste configs for Claude Code, Codex, Cursor, and Antigravity.
