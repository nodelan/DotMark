# DotMark Local MCP Server (`dotmark-mcp`)

A zero-dependency, local-only **Model Context Protocol (MCP)** stdio server (Node.js 22+) that lets AI coding and chat assistants learn from and search your DotMark boards, saved webpages, Markdown companion notes, paragraph highlights, and browser bookmarks—while enforcing a **strict two-layer privacy wall** so **Privacy Mode** data can never be accessed.

---

## Two-Layer Privacy Wall ("隐私模式下的数据不能获取")

1. **Layer 1 — Extension Sanitized Export (`dotmark-ai-knowledge.json`)**
   - Exported from **DotMark Settings → AI & MCP Knowledge → Export AI Knowledge Snapshot**.
   - Before writing to disk, `exportAiKnowledgeSnapshot()` strictly removes:
     - All **Privacy Mode** project boards (plus their sub-groups, saved pages, archived pages, notes, and paragraph highlights),
     - All **Privacy Mode** browser bookmark folders and every nested subfolder/bookmark underneath (fails closed if browser bookmarks cannot be verified),
     - All soft-deleted (`deletedAt != null`) records,
     - All local-only sensitive data (`scrollY`, `localSecrets` API keys/tokens/passphrases, `localHandles`, `chromeBookmarkId`, `diagnostics`).
2. **Layer 2 — MCP Runtime Hard Filter (`mcp/knowledge-store.mjs`)**
   - Every data source passes through `sanitizeKnowledgeData()` at load time.
   - Strips any entity marked `isPrivate` / `private` / `privacyMode` / `is_private`, any entity matching `DOTMARK_EXCLUDE_BOARDS` or `DOTMARK_EXCLUDE_FOLDERS`, and any soft-deleted item.
   - Uses an explicit field allowlist so `scrollY`, `localSecrets`, `localHandles`, `chromeBookmarkId`, and `diagnostics` are never read or exposed.
   - Never leaks private board names, private IDs, or private folder paths in tool responses or errors.

> **Using Obsidian Vault or `.dotmark.json` instead of `dotmark-ai-knowledge.json`?**
> Local Obsidian Vault sync and full `.dotmark.json` backups are complete local mirrors and include local private boards by default. For guaranteed automatic Privacy Mode exclusion, **always prefer `dotmark-ai-knowledge.json`** (or a Remote Sync folder synced with `excludePrivateFolders: true`). If you point `DOTMARK_DATA_PATH` at an Obsidian Vault or `.dotmark.json` backup, you **must** list any private board names/IDs in `DOTMARK_EXCLUDE_BOARDS` (and private bookmark folders in `DOTMARK_EXCLUDE_FOLDERS`), or tag frontmatter with `is_private: true`.

---

## Requirements & Quick Start

- **Node.js `>= 22.12`** (zero `npm install` needed for the MCP server)
- Export your sanitized snapshot from **DotMark Settings → AI & MCP Knowledge → Export Snapshot** (defaults to `~/Downloads/dotmark-ai-knowledge.json`).
- The server automatically hot-reloads whenever the data file or directory changes—no restart required after re-exporting.

### Verify from the terminal

```bash
printf '%s\n%s\n' \
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"cli","version":"1.0.0"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' \
  | node /absolute/path/to/DotMark/mcp/dotmark-mcp-server.mjs --data ~/Downloads/dotmark-ai-knowledge.json
```

### CLI Options & Environment Variables

| Flag | Environment Variable | Description |
|---|---|---|
| `--data <path>` | `DOTMARK_DATA_PATH` | Path to `dotmark-ai-knowledge.json` (recommended), `.dotmark.json`, remote sync dir, or Obsidian Vault dir |
| `--exclude-boards <csv>` | `DOTMARK_EXCLUDE_BOARDS` | Extra comma-separated board IDs or names to exclude at runtime |
| `--exclude-folders <csv>` | `DOTMARK_EXCLUDE_FOLDERS` | Extra comma-separated bookmark folder names or path prefixes (e.g. `Private,Work/Secret`) to exclude |

---

## Client Configuration (Copy & Paste)

Replace `/ABS/PATH/TO/DotMark` with your local DotMark repository path and `/ABS/PATH/TO/dotmark-ai-knowledge.json` with your exported snapshot path.

### Claude Code

Add to `.mcp.json` in your project or `~/.claude.json` (or run `claude mcp add`):

```json
{
  "mcpServers": {
    "dotmark": {
      "command": "node",
      "args": ["/ABS/PATH/TO/DotMark/mcp/dotmark-mcp-server.mjs"],
      "env": {
        "DOTMARK_DATA_PATH": "/ABS/PATH/TO/dotmark-ai-knowledge.json"
      }
    }
  }
}
```

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.dotmark]
command = "node"
args = ["/ABS/PATH/TO/DotMark/mcp/dotmark-mcp-server.mjs"]

[mcp_servers.dotmark.env]
DOTMARK_DATA_PATH = "/ABS/PATH/TO/dotmark-ai-knowledge.json"
```

### Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "dotmark": {
      "command": "node",
      "args": ["/ABS/PATH/TO/DotMark/mcp/dotmark-mcp-server.mjs"],
      "env": {
        "DOTMARK_DATA_PATH": "/ABS/PATH/TO/dotmark-ai-knowledge.json"
      }
    }
  }
}
```

### Antigravity (`mcp_config.json`)

```json
{
  "mcpServers": {
    "dotmark": {
      "command": "node",
      "args": ["/ABS/PATH/TO/DotMark/mcp/dotmark-mcp-server.mjs"],
      "env": {
        "DOTMARK_DATA_PATH": "/ABS/PATH/TO/dotmark-ai-knowledge.json"
      }
    }
  }
}
```

---

## Available MCP Tools (Read-Only)

| Tool | Purpose |
|---|---|
| `dotmark_get_overview` | Non-private boards, page & note counts, reading progress, top domains, and recent saves |
| `dotmark_list_boards` | Non-private project boards, sub-groups, and per-board reading progress |
| `dotmark_search_pages` | Multi-keyword search across titles, summaries, URLs, Markdown notes, AI summaries, and highlights with board/group/domain/readState/hasNote filters |
| `dotmark_get_page_detail` | Full page metadata, companion Markdown note, AI summary, and paragraph highlights/anchors by `id` or `url` |
| `dotmark_list_highlights` | Aggregated paragraph highlights/quotes and companion note excerpts across non-private boards |
| `dotmark_search_bookmarks` | Search non-private browser bookmarks by keyword, folder path, root folder, or domain |

## Available MCP Resources

| URI | MIME Type | Description |
|---|---|---|
| `dotmark://overview` | `application/json` | Live overview of the user's non-private DotMark knowledge base |
| `dotmark://boards` | `application/json` | Non-private boards and sub-groups with reading progress |
| `dotmark://highlights` | `text/markdown` | Readable Markdown digest of highlights and notes grouped by board |

---

## Installing the Agent Skill

Pair this MCP server with the bundled Agent Skill at [`skills/dotmark-knowledge/SKILL.md`](../skills/dotmark-knowledge/SKILL.md) so your AI assistant automatically knows when and how to query your DotMark knowledge base, cite original URLs, and respect Privacy Mode boundaries.

```bash
# Example: install globally for Agents / Claude Code / Codex / Antigravity
mkdir -p ~/.agents/skills/dotmark-knowledge
cp /ABS/PATH/TO/DotMark/skills/dotmark-knowledge/SKILL.md ~/.agents/skills/dotmark-knowledge/SKILL.md
```
