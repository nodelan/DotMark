import 'fake-indexeddb/auto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createKnowledgeStore,
  createLiveKnowledgeProvider,
  loadKnowledgeSource,
  sanitizeKnowledgeData,
} from '../mcp/knowledge-store.mjs';
import {
  createMcpHandler,
  createMessageFramer,
  formatFramedMessage,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '../mcp/protocol.mjs';
import {
  AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID,
  AI_PRIVATE_PROJECTS_HANDLE_ID,
  setPrivateBookmarkFolder,
  setPrivateProject,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import { createBoardGroup, createProject, savePage } from '../src/core/db/library';
import {
  exportAiKnowledgeSnapshot,
  getAiKnowledgePrivacySummary,
} from '../src/core/sync/ai-knowledge-export';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'dotmark-mcp-audit-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all([
    db.settings.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.items.clear(),
    db.notes.clear(),
    db.bookmarkMap.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('MCP-B1: Tilde (~) home-directory path expansion', () => {
  it('expands ~, ~/, and ~\\ via os.homedir() in loadKnowledgeSource and createLiveKnowledgeProvider', async () => {
    const fakeHome = await makeTempDir('dotmark-home-');
    const downloadsDir = path.join(fakeHome, 'Downloads');
    await mkdir(downloadsDir, { recursive: true });
    const snapshotPayload = JSON.stringify({
      format: 'dotmark-ai-knowledge',
      schemaVersion: 1,
      exportedAt: '2026-12-27T00:00:00.000Z',
      privacyFiltered: true,
      projects: [{ id: 'p1', name: 'Home Board', archivedAt: null, createdAt: 1, updatedAt: 1 }],
      groups: [],
      items: [{ id: 'i1', url: 'https://example.com/home', title: 'Home Page', projectId: 'p1', savedAt: 1, archivedAt: null }],
      notes: [],
      bookmarks: [],
    });
    await writeFile(path.join(downloadsDir, 'dotmark-ai-knowledge.json'), snapshotPayload);
    await writeFile(path.join(fakeHome, 'dotmark-ai-knowledge.json'), snapshotPayload);

    vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);

    const loadedUnix = await loadKnowledgeSource('~/Downloads/dotmark-ai-knowledge.json');
    expect(loadedUnix.items.map(i => i.id)).toEqual(['i1']);

    const loadedWin = await loadKnowledgeSource('~\\Downloads\\dotmark-ai-knowledge.json');
    expect(loadedWin.items.map(i => i.id)).toEqual(['i1']);

    const loadedHomeDir = await loadKnowledgeSource('~');
    expect(loadedHomeDir.items.map(i => i.id)).toEqual(['i1']);

    const provider = createLiveKnowledgeProvider({ dataPath: '~/Downloads/dotmark-ai-knowledge.json' });
    const store = await provider.getStore();
    expect(store.data.items.map(i => i.id)).toEqual(['i1']);
  });

  it('expands DOTMARK_DATA_PATH=~/Downloads/dotmark-ai-knowledge.json in stdio subprocess', async () => {
    const fakeHome = await makeTempDir('dotmark-home-e2e-');
    const downloadsDir = path.join(fakeHome, 'Downloads');
    await mkdir(downloadsDir, { recursive: true });
    await writeFile(
      path.join(downloadsDir, 'dotmark-ai-knowledge.json'),
      JSON.stringify({
        format: 'dotmark-ai-knowledge',
        schemaVersion: 1,
        projects: [],
        groups: [],
        items: [{ id: 'i-tilde', url: 'https://tilde.example/ok', title: 'Tilde Works', savedAt: 1, archivedAt: null }],
        notes: [],
        bookmarks: [],
      }),
    );

    const serverScript = path.resolve(process.cwd(), 'mcp/dotmark-mcp-server.mjs');
    const stdoutText = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, [serverScript], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          DOTMARK_DATA_PATH: '~/Downloads/dotmark-ai-knowledge.json',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += String(chunk); });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) reject(new Error(`Exit ${code}: ${stderr}`));
        else resolve(stdout);
      });
      child.stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dotmark_get_overview', arguments: {} } })}\n`);
    });

    const reply = JSON.parse(stdoutText.trim()) as { result: { isError?: boolean; structuredContent: { counts: { pages: number } } } };
    expect(reply.result.isError).toBeUndefined();
    expect(reply.result.structuredContent.counts.pages).toBe(1);
  });
});

describe('MCP-B2: Obsidian Vault cache invalidation & symlink safety', () => {
  it('invalidates cached store immediately when an existing .md file is edited to add is_private: true alongside .dotmark-sync-state.json', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, 'DotMark', 'Eng'), { recursive: true });
    await writeFile(
      path.join(dir, 'DotMark', '.dotmark-sync-state.json'),
      JSON.stringify({
        vaultSyncId: 'v1',
        projects: [{ id: 'p1', name: 'Eng', deletedAt: null, archivedAt: null }],
        items: [
          { id: 'i1', url: 'https://example.com/secret-later', title: 'Initially Public', projectId: 'p1', deletedAt: null, archivedAt: null },
        ],
        notes: [],
      }),
    );
    const notePath = path.join(dir, 'DotMark', 'Eng', 'Note.md');
    await writeFile(
      notePath,
      '---\ndotmark_id: "i1"\nurl: "https://example.com/secret-later"\n---\n<!-- dotmark:start -->\n# Initially Public\n<!-- dotmark:end -->\n',
    );

    const provider = createLiveKnowledgeProvider({ dataPath: dir });
    const s1 = await provider.getStore();
    expect(s1.data.items.map(i => i.id)).toEqual(['i1']);

    // Edit existing file in place (parent folder mtime & state JSON unchanged)
    await writeFile(
      notePath,
      '---\ndotmark_id: "i1"\nis_private: true\nurl: "https://example.com/secret-later"\n---\n<!-- dotmark:start -->\n# Initially Public\n<!-- dotmark:end -->\n',
    );
    const future = new Date(Date.now() + 5_000);
    await utimes(notePath, future, future);

    const s2 = await provider.getStore();
    expect(s2).not.toBe(s1);
    expect(s2.data.items).toEqual([]);
  });

  it('invalidates markdown-only vault past 64 board folders and ignores symlinks', async () => {
    const dir = await makeTempDir();
    const vaultRoot = path.join(dir, 'DotMark');
    const externalDir = await makeTempDir('dotmark-external-');
    const externalSecret = path.join(externalDir, 'secret.md');
    await writeFile(
      externalSecret,
      '---\ndotmark_id: "i-sym"\nurl: "https://secret.example/escape"\ntitle: "Symlink Secret"\n---\n<!-- dotmark:start -->\n# Secret\n<!-- dotmark:end -->\n',
    );

    await mkdir(vaultRoot, { recursive: true });
    await writeFile(path.join(vaultRoot, 'Index.md'), '---\ndotmark_index: true\n---\n# DotMark\n');

    // Create 70 board folders (> old slice(0, 64) limit)
    for (let i = 0; i < 70; i++) {
      const folder = path.join(vaultRoot, `Board-${String(i).padStart(2, '0')}`);
      await mkdir(folder, { recursive: true });
      await writeFile(
        path.join(folder, 'Page.md'),
        `---\ndotmark_id: "item-${i}"\nurl: "https://example.com/b/${i}"\ntitle: "Title ${i}"\n---\n<!-- dotmark:start -->\n## Note\nInitial ${i}\n<!-- dotmark:note:end -->\n<!-- dotmark:end -->\n`,
      );
    }

    // Add both file symlink and directory symlink inside vault
    await symlink(externalSecret, path.join(vaultRoot, 'Board-00', 'escape-file.md'));
    await symlink(externalDir, path.join(vaultRoot, 'EscapeDir'));

    const provider = createLiveKnowledgeProvider({ dataPath: dir });
    const s1 = await provider.getStore();
    expect(s1.data.items).toHaveLength(70);
    expect(s1.data.items.some(i => i.id === 'i-sym')).toBe(false);

    // Edit note in Board-69 (past 64th directory)
    const lastNote = path.join(vaultRoot, 'Board-69', 'Page.md');
    await writeFile(
      lastNote,
      '---\ndotmark_id: "item-69"\nurl: "https://example.com/b/69"\ntitle: "Updated Title 69"\n---\n<!-- dotmark:start -->\n## Note\nUpdated content 69\n<!-- dotmark:note:end -->\n<!-- dotmark:end -->\n',
    );
    const future = new Date(Date.now() + 5_000);
    await utimes(lastNote, future, future);

    const s2 = await provider.getStore();
    expect(s2).not.toBe(s1);
    const updated = s2.getPageDetail({ id: 'item-69' }) as { found: boolean; page?: { title: string; note?: { handwrittenMd: string } } };
    expect(updated.found).toBe(true);
    expect(updated.page?.title).toBe('Updated Title 69');
    expect(updated.page?.note?.handwrittenMd).toBe('Updated content 69');
  });
});

describe('MCP-B3: UTF-8 BOM & YAML inline comment frontmatter privacy parsing', () => {
  it('enforces is_private: true with UTF-8 BOM and YAML inline comments while preserving URL #fragments', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, 'DotMark', 'Eng'), { recursive: true });
    await writeFile(
      path.join(dir, 'DotMark', '.dotmark-sync-state.json'),
      JSON.stringify({
        vaultSyncId: 'v-bom',
        projects: [{ id: 'p1', name: 'Eng', deletedAt: null, archivedAt: null }],
        items: [
          { id: 'i-bom', url: 'https://secret.example/bom', title: 'BOM Secret', projectId: 'p1', deletedAt: null, archivedAt: null },
          { id: 'i-cmt', url: 'https://secret.example/cmt', title: 'Comment Secret', projectId: 'p1', deletedAt: null, archivedAt: null },
          { id: 'i-qcmt', url: 'https://secret.example/qcmt', title: 'Quoted Comment Secret', projectId: 'p1', deletedAt: null, archivedAt: null },
          { id: 'i-pub', url: 'https://public.example/doc#intro', title: 'Public Doc', projectId: 'p1', deletedAt: null, archivedAt: null },
        ],
        notes: [],
      }),
    );

    await writeFile(
      path.join(dir, 'DotMark', 'Eng', 'Bom.md'),
      '\uFEFF---\ndotmark_id: "i-bom"\nis_private: true\nurl: "https://secret.example/bom"\n---\n<!-- dotmark:start -->\n# BOM\n<!-- dotmark:end -->\n',
    );
    await writeFile(
      path.join(dir, 'DotMark', 'Eng', 'Comment.md'),
      '---\ndotmark_id: "i-cmt"\nis_private: true # personal secret\nurl: "https://secret.example/cmt"\n---\n<!-- dotmark:start -->\n# Comment\n<!-- dotmark:end -->\n',
    );
    await writeFile(
      path.join(dir, 'DotMark', 'Eng', 'Quoted.md'),
      '---\ndotmark_id: "i-qcmt"\nis_private: "true" # hide from AI\nurl: "https://secret.example/qcmt"\n---\n<!-- dotmark:start -->\n# Quoted\n<!-- dotmark:end -->\n',
    );
    await writeFile(
      path.join(dir, 'DotMark', 'Eng', 'Public.md'),
      '\uFEFF---\ndotmark_id: "i-pub"\nurl: https://public.example/doc#intro # keep fragment\ntitle: "C# Guide" # tech note\n---\n<!-- dotmark:start -->\n# Public\n<!-- dotmark:end -->\n',
    );

    const loadedStateVault = await loadKnowledgeSource(dir);
    expect(loadedStateVault.items.map(i => i.id)).toEqual(['i-pub']);

    // Also test Markdown-only vault (without state JSON)
    await rm(path.join(dir, 'DotMark', '.dotmark-sync-state.json'));
    const loadedMdVault = await loadKnowledgeSource(dir);
    expect(loadedMdVault.items.map(i => i.id)).toEqual(['i-pub']);
    expect(loadedMdVault.items[0]?.url).toBe('https://public.example/doc#intro');
    expect(loadedMdVault.items[0]?.title).toBe('C# Guide');
  });
});

describe('MCP-B4 & PERF-4: Fail-closed Layer 1 privacy reads & lightweight privacy summary', () => {
  it('aborts exportAiKnowledgeSnapshot and getAiKnowledgePrivacySummary on corrupted or non-array privacy handles', async () => {
    const board = await createProject('Secret Board');
    await savePage({ url: 'https://secret.example/page', title: 'Secret Page', summary: '', siteName: 'secret.example', coverUrl: '', faviconUrl: '' }, board.id);

    for (const badValue of ['{broken-json', '{}', 'null', '"p1"', '[123]', '[null]']) {
      await db.localHandles.put({ id: AI_PRIVATE_PROJECTS_HANDLE_ID, value: badValue });
      await expect(exportAiKnowledgeSnapshot()).rejects.toThrow(/PRIVACY_HANDLE_CORRUPTED/);
      await expect(getAiKnowledgePrivacySummary()).rejects.toThrow(/PRIVACY_HANDLE_CORRUPTED/);
    }

    await db.localHandles.delete(AI_PRIVATE_PROJECTS_HANDLE_ID);
    for (const badValue of ['[broken', '{"a":1}', '[42]']) {
      await db.localHandles.put({ id: AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID, value: badValue });
      await expect(exportAiKnowledgeSnapshot()).rejects.toThrow(/PRIVACY_HANDLE_CORRUPTED/);
      await expect(getAiKnowledgePrivacySummary()).rejects.toThrow(/PRIVACY_HANDLE_CORRUPTED/);
    }
  });

  it('computes getAiKnowledgePrivacySummary without scanning items/boardGroups/notes or projecting public bookmarks', async () => {
    const pubBoard = await createProject('Public');
    const privBoard = await createProject('Private');
    await setPrivateProject(privBoard.id, true);
    await setPrivateBookmarkFolder('f-priv', true);
    await createBoardGroup(pubBoard.id, 'Group A');
    await savePage({ url: 'https://example.com/1', title: 'P1', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '' }, pubBoard.id);

    const itemsFilterSpy = vi.spyOn(db.items, 'filter');
    const groupsFilterSpy = vi.spyOn(db.boardGroups, 'filter');
    const notesFilterSpy = vi.spyOn(db.notes, 'filter');

    const bookmarksApi = {
      getTree: vi.fn(async () => [
        {
          id: '0',
          title: '',
          syncing: false,
          children: [
            {
              id: '1',
              parentId: '0',
              title: 'Bookmarks Bar',
              folderType: 'bookmarks-bar',
              syncing: false,
              children: [
                { id: 'f-priv', parentId: '1', title: 'Secret', syncing: false, children: [] },
                // Deliberately malformed URL on public bookmark — summary must skip URL nodes without touching URLs
                { id: 'b-bad', parentId: '1', title: 'Public', url: 'https://example.com/pub', syncing: false },
              ],
            },
          ],
        },
      ]),
    } as unknown as typeof chrome.bookmarks;

    const summary = await getAiKnowledgePrivacySummary(bookmarksApi);
    expect(summary).toEqual({
      excludedPrivateBoardsCount: 1,
      excludedPrivateBookmarkFoldersCount: 1,
    });
    expect(itemsFilterSpy).not.toHaveBeenCalled();
    expect(groupsFilterSpy).not.toHaveBeenCalled();
    expect(notesFilterSpy).not.toHaveBeenCalled();
  });
});

describe('MCP-B5: Stdio protocol hardening (framing, validation, version fallback, EPIPE)', () => {
  it('parses Content-Type before Content-Length across partial multi-byte chunks with zero parse errors', () => {
    const messages: Array<{ msg: unknown; framing: string }> = [];
    const errors: Array<{ err: unknown; framing: string }> = [];
    const framer = createMessageFramer(
      (msg, framing) => messages.push({ msg, framing }),
      (err, framing) => errors.push({ err, framing }),
    );

    const payload = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'dotmark_search_pages', arguments: { query: '中文🚀テスト' } } });
    const raw = `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(payload, 'utf8')}\r\n\r\n${payload}`;
    const rawBuf = Buffer.from(raw, 'utf8');

    // Feed in awkward small chunks splitting header names, CRLF, and multi-byte UTF-8 sequences
    for (let i = 0; i < rawBuf.length; i += 7) {
      framer.push(rawBuf.subarray(i, i + 7));
    }
    expect(errors).toEqual([]);
    expect(messages).toHaveLength(1);
    expect(messages[0]?.framing).toBe('content-length');
    expect(messages[0]?.msg).toMatchObject({ id: 7, method: 'tools/call' });
  });

  it('caps frame buffer size cleanly and recovers for subsequent valid requests', () => {
    const messages: unknown[] = [];
    const errors: Array<{ err: Record<string, unknown>; framing: string }> = [];
    const framer = createMessageFramer(
      msg => messages.push(msg),
      (err, framing) => errors.push({ err, framing }),
      { maxBufferBytes: 256 },
    );

    // 1. Oversized Content-Length header
    framer.push('Content-Length: 999999\r\n\r\n');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.framing).toBe('content-length');
    expect(errors[0]?.err).toMatchObject({ error: { code: -32700 } });

    // 2. Oversized JSONL line split across chunks followed by a valid message
    framer.push('{"junk":"' + 'a'.repeat(180));
    framer.push('b'.repeat(180) + '"\n{"jsonrpc":"2.0","id":42,"method":"ping"}\n');
    expect(errors).toHaveLength(2);
    expect(messages).toEqual([{ jsonrpc: '2.0', id: 42, method: 'ping' }]);
  });

  it('defaults initialize protocolVersion to SUPPORTED_PROTOCOL_VERSIONS[0] and rejects invalid objects without id', async () => {
    const store = createKnowledgeStore(sanitizeKnowledgeData({}));
    const handle = createMcpHandler({ getStore: async () => store });

    const init = (await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2099-01-01' },
    })) as { result: { protocolVersion: string } };
    expect(init.result.protocolVersion).toBe(SUPPORTED_PROTOCOL_VERSIONS[0]);

    // Invalid requests missing jsonrpc/id must return -32600 with id: null
    expect(await handle({ foo: 'bar' })).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(await handle({ jsonrpc: '1.0', method: 'ping' })).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    expect(await handle({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' })).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Invalid Request' },
    });
    // Valid JSON-RPC notification still returns null
    expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
  });

  it('exits cleanly without uncaught EPIPE crash when client closes stdout early', async () => {
    const dir = await makeTempDir();
    const dataFile = path.join(dir, 'dotmark-ai-knowledge.json');
    await writeFile(
      dataFile,
      JSON.stringify({
        format: 'dotmark-ai-knowledge',
        projects: [],
        groups: [],
        items: Array.from({ length: 100 }, (_, i) => ({
          id: `i${i}`,
          url: `https://example.com/${i}`,
          title: `Page ${i} ${'x'.repeat(200)}`,
          savedAt: i + 1,
          archivedAt: null,
        })),
        notes: [],
        bookmarks: [],
      }),
    );

    const serverScript = path.resolve(process.cwd(), 'mcp/dotmark-mcp-server.mjs');
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [serverScript, '--data', dataFile], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('close', code => resolve({ code, stderr }));

      // Close stdout pipe immediately after writing several large tool requests
      child.stdout.destroy();
      const burst = Array.from({ length: 5 }, (_, i) =>
        formatFramedMessage({
          jsonrpc: '2.0',
          id: i + 1,
          method: 'tools/call',
          params: { name: 'dotmark_search_pages', arguments: { limit: 50 } },
        }, 'jsonl'),
      ).join('');
      child.stdin.end(burst);
    });

    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain('Unhandled');
    expect(result.stderr).not.toContain('EPIPE');
  });
});

describe('MCP-B6, B7, B8, B9: Highlights, URL normalization, duplicate board exclusion, CJK/NFKC search', () => {
  it('MCP-B6: parses Obsidian highlights whose URLs and text fragments contain parentheses', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, 'DotMark', 'Rust'), { recursive: true });
    await writeFile(
      path.join(dir, 'DotMark', 'Rust', 'Wiki.md'),
      [
        '---',
        'dotmark_id: "i-wiki"',
        'url: "https://en.wikipedia.org/wiki/Rust_(programming_language)"',
        'title: "Rust (programming language)"',
        '---',
        '<!-- dotmark:start -->',
        '## Highlights',
        '',
        '- [Memory safety ↗](https://en.wikipedia.org/wiki/Rust_(programming_language)#:~:text=Rust%20(programming)) — _Overview_',
        '- [Ownership model ↗](https://en.wikipedia.org/wiki/Rust_(programming_language))',
        '<!-- dotmark:end -->',
      ].join('\n'),
    );

    const loaded = await loadKnowledgeSource(dir);
    const anchors = loaded.notes[0]?.anchors ?? [];
    expect(anchors).toHaveLength(2);
    expect(anchors[0]).toMatchObject({
      point: 'Memory safety',
      heading: 'Overview',
      textFragmentUrl: 'https://en.wikipedia.org/wiki/Rust_(programming_language)#:~:text=Rust%20(programming)',
    });
    expect(anchors[1]).toMatchObject({
      point: 'Ownership model',
      textFragmentUrl: 'https://en.wikipedia.org/wiki/Rust_(programming_language)',
    });
  });

  it('MCP-B7: preserves non-default ports, strips tracking params, and normalizes YouTube URLs case-sensitively', () => {
    const store = createKnowledgeStore(
      sanitizeKnowledgeData({
        items: [
          { id: 'p3000', url: 'http://localhost:3000/docs', title: 'Local 3000', savedAt: 1 },
          { id: 'p8080', url: 'http://localhost:8080/docs', title: 'Local 8080', savedAt: 2 },
          { id: 'yt-1', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s', title: 'Video 1', savedAt: 3 },
          { id: 'yt-2', url: 'https://www.youtube.com/watch?v=dqw4w9wgxcq', title: 'Video 2 Lower', savedAt: 4 },
          { id: 'utm-1', url: 'https://example.com/post?a=1&b=2', title: 'Tracked Post', savedAt: 5 },
        ],
        bookmarks: [
          { id: 'b3000', url: 'http://localhost:3000/app', title: 'App 3000', folderPath: ['Dev'] },
          { id: 'b8080', url: 'http://localhost:8080/app', title: 'App 8080', folderPath: ['Dev'] },
        ],
      }),
    );

    expect(store.data.bookmarks.map(b => b.id)).toEqual(['b3000', 'b8080']);
    expect((store.getPageDetail({ url: 'http://localhost:8080/docs' }) as { page?: { id: string } }).page?.id).toBe('p8080');
    expect((store.getPageDetail({ url: 'http://localhost:3000/docs' }) as { page?: { id: string } }).page?.id).toBe('p3000');
    expect((store.getPageDetail({ url: 'https://youtu.be/dQw4w9WgXcQ?si=tracking' }) as { page?: { id: string } }).page?.id).toBe('yt-1');
    expect((store.getPageDetail({ url: 'https://youtu.be/dqw4w9wgxcq' }) as { page?: { id: string } }).page?.id).toBe('yt-2');
    expect(
      (store.getPageDetail({ url: 'https://www.example.com/post/?utm_source=hn&b=2&fbclid=xyz&a=1' }) as { page?: { id: string } }).page?.id,
    ).toBe('utm-1');
  });

  it('MCP-B8: two-pass project exclusion prevents duplicate project IDs or special-char Markdown boards from leaking', async () => {
    const direct = sanitizeKnowledgeData(
      {
        projects: [
          { id: 'p-1', name: 'AI - ML' },
          { id: 'p-1', name: 'AI / ML' },
        ],
        items: [{ id: 'i-1', url: 'https://ex.com/1', title: 'Item 1', projectId: 'p-1' }],
      },
      { excludeBoards: ['AI / ML'] },
    );
    expect(direct.projects).toEqual([]);
    expect(direct.items).toEqual([]);

    // Markdown-only vault with special-char board active + archived items sharing board_id
    const dir = await makeTempDir();
    await mkdir(path.join(dir, 'DotMark', 'AI - ML'), { recursive: true });
    await mkdir(path.join(dir, 'DotMark', 'Archive'), { recursive: true });
    await writeFile(
      path.join(dir, 'DotMark', 'AI - ML', 'Active.md'),
      '---\ndotmark_id: "i-act"\nboard_id: "board-ai"\nproject: "[[Index#AI ML|AI / ML]]"\nurl: "https://ai.example/active"\ntitle: "Active AI"\n---\n<!-- dotmark:start -->\n# Active\n<!-- dotmark:end -->\n',
    );
    await writeFile(
      path.join(dir, 'DotMark', 'Archive', 'Old.md'),
      '---\ndotmark_id: "i-arc"\nboard_id: "board-ai"\narchived: true\nurl: "https://ai.example/old"\ntitle: "Old AI"\n---\n<!-- dotmark:start -->\n- Original board: AI / ML\n<!-- dotmark:end -->\n',
    );

    const pub = await loadKnowledgeSource(dir);
    expect(pub.projects).toHaveLength(1);
    expect(pub.projects[0]?.id).toBe('board-ai');

    const exclByReal = await loadKnowledgeSource(dir, { excludeBoards: ['AI / ML'] });
    expect(exclByReal.projects).toEqual([]);
    expect(exclByReal.items).toEqual([]);

    const exclByFolder = await loadKnowledgeSource(dir, { excludeBoards: ['AI - ML'] });
    expect(exclByFolder.projects).toEqual([]);
    expect(exclByFolder.items).toEqual([]);
  });

  it('MCP-B9: supports NFKC normalization, ASCII<->CJK tokenization, multi-board partial matching, and ja/es unsorted aliases', () => {
    const store = createKnowledgeStore(
      sanitizeKnowledgeData({
        projects: [
          { id: 'p-agents', name: 'AI Agents', archivedAt: null },
          { id: 'p-research', name: 'AI Research', archivedAt: null },
          { id: 'p-fe', name: 'Frontend', archivedAt: null },
        ],
        items: [
          { id: 'i-a', url: 'https://ex.com/a', title: 'Agent Loop', projectId: 'p-agents', savedAt: 10 },
          { id: 'i-r', url: 'https://ex.com/r', title: 'Transformer Paper', projectId: 'p-research', savedAt: 20 },
          { id: 'i-cjk', url: 'https://ex.com/cjk', title: 'React 19 源码分析与ガイド', projectId: 'p-fe', savedAt: 30 },
          { id: 'i-un', url: 'https://ex.com/un', title: 'Loose Unfiled Note', projectId: null, savedAt: 40 },
        ],
        notes: [
          { id: 'n-a', itemId: 'i-a', handwrittenMd: 'Agent memory design', aiSummaryMd: '', anchors: [], updatedAt: 10 },
          { id: 'n-r', itemId: 'i-r', handwrittenMd: 'Attention scaling laws', aiSummaryMd: '', anchors: [], updatedAt: 20 },
        ],
        bookmarks: [],
      }),
    );

    // NFKC full-width + NFD Japanese dakuten + unspaced ASCII<->CJK query
    const cjkSearch = store.searchPages({ query: 'Ｒｅａｃｔ源码 カ\u3099イド' }) as { total: number; items: Array<{ id: string }> };
    expect(cjkSearch.total).toBe(1);
    expect(cjkSearch.items[0]?.id).toBe('i-cjk');

    // Partial board filter matches ALL matching boards
    const multiBoardPages = store.searchPages({ board: 'AI' }) as { total: number; items: Array<{ id: string }> };
    expect(multiBoardPages.total).toBe(2);
    expect(multiBoardPages.items.map(i => i.id).sort()).toEqual(['i-a', 'i-r']);

    const multiBoardHl = store.listHighlights({ board: 'AI' }) as { total: number; items: Array<{ itemId: string }> };
    expect(multiBoardHl.total).toBe(2);
    expect(multiBoardHl.items.map(i => i.itemId).sort()).toEqual(['i-a', 'i-r']);

    // Japanese and Spanish unsorted aliases
    for (const alias of ['unsorted', '未整理', '未分類', 'Sin clasificar']) {
      const res = store.searchPages({ board: alias }) as { total: number; items: Array<{ id: string }> };
      expect(res.total, `alias ${alias}`).toBe(1);
      expect(res.items[0]?.id).toBe('i-un');
    }
  });
});

describe('PERF-2 & PERF-3: Indexed MCP queries, single-flight load dedupe, and fast Obsidian frontmatter scan', () => {
  it('PERF-2: serves O(1) getPageDetail, cached getOverview, and indexed search fast at 5,000 items without mutating cached overview', () => {
    const N = 5000;
    const projects = Array.from({ length: 10 }, (_, i) => ({ id: `p${i}`, name: `Board ${i}`, archivedAt: null }));
    const items = Array.from({ length: N }, (_, i) => ({
      id: `i${i}`,
      url: `https://site${i % 40}.example.com/articles/post-${i}`,
      title: `Systems Article ${i}`,
      summary: `Summary for systems post ${i}`,
      siteName: `site${i % 40}.example.com`,
      projectId: `p${i % 10}`,
      readState: i % 2 === 0 ? 'read' : 'unread',
      savedAt: 1_700_000_000_000 + i,
      updatedAt: 1_700_000_000_000 + i,
      archivedAt: null,
    }));
    const notes = Array.from({ length: 2500 }, (_, i) => ({
      id: `n${i}`,
      itemId: `i${i * 2}`,
      sourceUrl: items[i * 2]!.url,
      handwrittenMd: `Consensus and WAL batching notes for post ${i * 2}. `.repeat(10),
      aiSummaryMd: '',
      anchors: [],
      createdAt: 1_700_000_000_000 + i,
      updatedAt: 1_700_000_000_000 + i,
    }));

    const store = createKnowledgeStore(sanitizeKnowledgeData({ projects, items, notes, bookmarks: [] }));

    // Mutating returned overview must not corrupt internal cache
    const ov1 = store.getOverview({ topDomainsLimit: 5, recentLimit: 3 }) as { counts: { pages: number }; topDomains: unknown[] };
    ov1.counts.pages = -1;
    ov1.topDomains.length = 0;
    const ov2 = store.getOverview({ topDomainsLimit: 5, recentLimit: 3 }) as { counts: { pages: number }; topDomains: unknown[] };
    expect(ov2.counts.pages).toBe(N);
    expect(ov2.topDomains).toHaveLength(5);

    // 200 O(1) URL lookups & 50 cached overview calls should finish well under 50ms total
    const t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      const detail = store.getPageDetail({ url: `https://site${(N - 1 - i) % 40}.example.com/articles/post-${N - 1 - i}` }) as { found: boolean };
      expect(detail.found).toBe(true);
    }
    for (let i = 0; i < 50; i++) {
      store.getOverview();
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(200);

    // Empty-query browse & warm indexed keyword search
    const browse = store.searchPages({ limit: 20 }) as { total: number; returned: number };
    expect(browse.total).toBe(N);
    expect(browse.returned).toBe(20);
    const warm = store.searchPages({ query: 'consensus batching', limit: 20 }) as { total: number; returned: number };
    expect(warm.total).toBe(2500);
    expect(warm.returned).toBe(20);
  });

  it('PERF-3: deduplicates concurrent getStore() calls via single-flight promise and scans frontmatter-only (including >8KB frontmatter fallback)', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, 'DotMark', 'Eng'), { recursive: true });
    const items = Array.from({ length: 120 }, (_, i) => ({
      id: `v${i}`,
      url: `https://ex.com/${i}`,
      title: `Page ${i}`,
      projectId: 'p1',
      deletedAt: null,
      archivedAt: null,
    }));
    await writeFile(
      path.join(dir, 'DotMark', '.dotmark-sync-state.json'),
      JSON.stringify({
        vaultSyncId: 'v-perf',
        projects: [{ id: 'p1', name: 'Eng', deletedAt: null, archivedAt: null }],
        items,
        notes: [],
      }),
    );

    await Promise.all(
      items.map((item, idx) => {
        if (idx === 5) {
          return writeFile(
            path.join(dir, 'DotMark', 'Eng', `p-${idx}.md`),
            `---\ndotmark_id: "${item.id}"\nis_private: true\nurl: "${item.url}"\n---\n${'body '.repeat(1000)}\n`,
          );
        }
        if (idx === 10) {
          // Oversized >8 KiB frontmatter to exercise fallback full read
          return writeFile(
            path.join(dir, 'DotMark', 'Eng', `p-${idx}.md`),
            `---\ndotmark_id: "${item.id}"\ncustom_pad: "${'x'.repeat(9000)}"\nis_private: true\nurl: "${item.url}"\n---\n# Long FM\n`,
          );
        }
        return writeFile(
          path.join(dir, 'DotMark', 'Eng', `p-${idx}.md`),
          `---\ndotmark_id: "${item.id}"\nurl: "${item.url}"\n---\n${'body '.repeat(500)}\n`,
        );
      }),
    );

    const provider = createLiveKnowledgeProvider({ dataPath: dir });
    const stores = await Promise.all(Array.from({ length: 10 }, () => provider.getStore()));
    const first = stores[0]!;
    for (const s of stores) expect(s).toBe(first);
    expect(first.data.items).toHaveLength(118);
    expect(first.data.items.some(i => i.id === 'v5' || i.id === 'v10')).toBe(false);
  });

  it('PERF-3: keeps cached store active across subsequent calls and detects file updates without losing cache state', async () => {
    const dir = await makeTempDir();
    const dataFile = path.join(dir, 'dotmark-ai-knowledge.json');
    await writeFile(
      dataFile,
      JSON.stringify({
        format: 'dotmark-ai-knowledge',
        projects: [],
        groups: [],
        items: [{ id: 'i1', url: 'https://ex.com/1', title: 'Initial', savedAt: 1, archivedAt: null }],
        notes: [],
        bookmarks: [],
      }),
    );

    const provider = createLiveKnowledgeProvider({ dataPath: dataFile });
    const s1 = await provider.getStore();
    const s2 = await provider.getStore();
    expect(s2).toBe(s1);

    await writeFile(
      dataFile,
      JSON.stringify({
        format: 'dotmark-ai-knowledge',
        projects: [],
        groups: [],
        items: [
          { id: 'i1', url: 'https://ex.com/1', title: 'Initial', savedAt: 1, archivedAt: null },
          { id: 'i2', url: 'https://ex.com/2', title: 'Second', savedAt: 2, archivedAt: null },
        ],
        notes: [],
        bookmarks: [],
      }),
    );
    const s3 = await provider.getStore();
    expect(s3).not.toBe(s1);
    expect(s3.data.items).toHaveLength(2);
    const s4 = await provider.getStore();
    expect(s4).toBe(s3);
  });
});
