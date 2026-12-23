import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginNoteSplitOpen, endNoteSplitOpen, hydrateOpenPanels, isOpeningNoteSplit, isPanelOpenInWindow,
  markPanelClosed, markPanelOpen, resetPanelHandoffs, syncBoardPanel, toggleSidePanelByGesture,
} from '../src/background/board-tab';
import { inspectBookmarkUrl, invalidateCapturePreview } from '../src/background/collector';
import { beginOmniboxSession, endOmniboxSession, invalidateOmniboxCache, searchLibrary } from '../src/background/omnibox';
import { saveWindow } from '../src/background/window-capture';
import {
  AI_BOARD_LENS_CACHE_HANDLE_ID, AI_BOOKMARK_LENS_CACHE_HANDLE_ID, computeBoardLensFingerprint,
  computeBookmarkLensFingerprint, getAiHealth, recordAiHealthFailure, recordAiHealthSuccess,
  saveCachedBoardLens, saveCachedBookmarkLens, setAiBookmarkLensConsent, setPrivateBookmarkFolder,
  type AiConfig,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  changeSettings, createBoardGroup, createProject, getItemNote, getLocalHandle, getSavedPage,
  getSettings, renameProject, saveAiSecret, savePage, savePageWithNote, setLocalHandle,
} from '../src/core/db/library';
import { formatHlc, mergeBoardSnapshots, resetHlcState } from '../src/core/sync/board-merge';
import {
  clearBrowserBookmarkChangeLog, flushBrowserBookmarkChangeLog, getBrowserBookmarkChangeLog,
  initBrowserBookmarkChangeTracking,
} from '../src/core/sync/bookmark-changelog';
import { parseBookmarkHtmlTree } from '../src/core/sync/bookmark-html';
import {
  getLocalBookmarksBackupHtml, getLocalBookmarksStore,
  saveLocalBookmarksStore, updateLocalBookmarkEntry,
} from '../src/core/sync/bookmark-store';
import { overwriteBrowserBookmarksFromLocalStore, runBookmarkSync } from '../src/core/sync/bookmarks';
import {
  composeManagedMarkdown, extractManagedSections, renderItemMarkdown,
} from '../src/core/sync/obsidian-markdown';
import {
  OBSIDIAN_STATE_FILE, parseObsidianSyncStateFile, type VaultDirectoryHandle, type VaultFileHandle,
} from '../src/core/sync/obsidian-vault-fs';
import {
  buildPreObsidianSyncBackup, exportToObsidianDirectory, hasObsidianVaultChanged,
  inspectObsidianInitialSync, OBSIDIAN_PENDING_SYNC_ID,
  resetObsidianAutoSyncState, runInitialObsidianSync,
} from '../src/core/sync/obsidian';
import { sanitizeNoteAnchors } from '../src/core/sync/shared';
import { importBookmarkHtml } from '../src/core/sync/transfer';
import type { BoardSyncSnapshot, SyncedBoardGroup, SyncedItem, SyncedNote, SyncedProject } from '../src/core/sync/types';
import background from '../src/entrypoints/background';

const EXTENSION_ID = 'dotmark-audit-test';
const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}/`;
const BASE_META = { summary: 'Summary', siteName: 'example.org', coverUrl: '', faviconUrl: '' };

type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];

interface MemDir { kind: 'directory'; name: string; children: Map<string, MemDir | MemFile> }
interface MemFile { kind: 'file'; name: string; content: string; lastModified: number }

function createMockVault(options: { caseInsensitive?: boolean; beforeStateWrite?: () => Promise<void> } = {}) {
  const root: MemDir = { kind: 'directory', name: 'Vault', children: new Map() };
  let writes = 0;
  let getFileCalls = 0;
  let textCalls = 0;
  const textCallsByName = new Map<string, number>();

  const findChildKey = (dir: MemDir, name: string): string | undefined => {
    if (dir.children.has(name)) return name;
    if (!options.caseInsensitive) return undefined;
    const lower = name.toLocaleLowerCase();
    for (const key of dir.children.keys()) {
      if (key.toLocaleLowerCase() === lower) return key;
    }
    return undefined;
  };

  const wrapFile = (file: MemFile): VaultFileHandle => ({
    kind: 'file',
    name: file.name,
    async getFile() {
      getFileCalls++;
      return {
        lastModified: file.lastModified,
        size: file.content.length,
        async text() {
          textCalls++;
          textCallsByName.set(file.name, (textCallsByName.get(file.name) ?? 0) + 1);
          return file.content;
        },
      };
    },
    async createWritable() {
      let buffer = '';
      return {
        async write(data: string) { buffer += data; },
        async close() {
          if (file.name === OBSIDIAN_STATE_FILE) await options.beforeStateWrite?.();
          file.content = buffer;
          file.lastModified = Date.now();
          if (!file.name.startsWith('.dotmark-lock-')) writes++;
        },
      };
    },
  });

  const wrapDir = (dir: MemDir): VaultDirectoryHandle => ({
    kind: 'directory',
    name: dir.name,
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    async getDirectoryHandle(name, opts) {
      const key = findChildKey(dir, name);
      const existing = key ? dir.children.get(key) : undefined;
      if (existing?.kind === 'directory') return wrapDir(existing);
      if (!opts?.create) throw new Error('NOT_FOUND');
      const created: MemDir = { kind: 'directory', name, children: new Map() };
      dir.children.set(name, created);
      return wrapDir(created);
    },
    async getFileHandle(name, opts) {
      const key = findChildKey(dir, name);
      const existing = key ? dir.children.get(key) : undefined;
      if (existing?.kind === 'file') return wrapFile(existing);
      if (!opts?.create) throw new Error('NOT_FOUND');
      const created: MemFile = { kind: 'file', name, content: '', lastModified: Date.now() };
      dir.children.set(name, created);
      return wrapFile(created);
    },
    async removeEntry(name) {
      const key = findChildKey(dir, name);
      if (key) dir.children.delete(key);
    },
    async *entries() {
      for (const [name, child] of [...dir.children.entries()]) {
        yield [name, child.kind === 'directory' ? wrapDir(child) : wrapFile(child)];
      }
    },
  });

  const dirAt = (path: string) => path.split('/').filter(Boolean).reduce<MemDir | undefined>((cur, seg) => {
    if (!cur) return undefined;
    const key = findChildKey(cur, seg);
    const next = key ? cur.children.get(key) : undefined;
    return next?.kind === 'directory' ? next : undefined;
  }, root);

  return {
    handle: wrapDir(root),
    list: (path: string) => [...(dirAt(path)?.children.keys() ?? [])],
    read: (path: string, name: string) => {
      const dir = dirAt(path);
      const key = dir ? findChildKey(dir, name) : undefined;
      const node = key ? dir?.children.get(key) : undefined;
      return node?.kind === 'file' ? node.content : undefined;
    },
    write(path: string, name: string, content: string, lastModified = Date.now()) {
      let dir = root;
      for (const seg of path.split('/').filter(Boolean)) {
        const key = findChildKey(dir, seg);
        let next = key ? dir.children.get(key) : undefined;
        if (next?.kind !== 'directory') {
          next = { kind: 'directory', name: seg, children: new Map() };
          dir.children.set(seg, next);
        }
        dir = next;
      }
      dir.children.set(name, { kind: 'file', name, content, lastModified });
    },
    setMtime(path: string, name: string, lastModified: number) {
      const dir = dirAt(path);
      const key = dir ? findChildKey(dir, name) : undefined;
      const node = key ? dir?.children.get(key) : undefined;
      if (node?.kind === 'file') node.lastModified = lastModified;
    },
    writes: () => writes,
    resetStats: () => { writes = 0; getFileCalls = 0; textCalls = 0; textCallsByName.clear(); },
    stats: () => ({ writes, getFileCalls, textCalls, textCallsByName: new Map(textCallsByName) }),
  };
}

function createMockBookmarkTree(initialChildren: chrome.bookmarks.BookmarkTreeNode[] = []) {
  let nextId = 100;
  const bar: chrome.bookmarks.BookmarkTreeNode = {
    id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [...initialChildren],
  };
  const other: chrome.bookmarks.BookmarkTreeNode = {
    id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [],
  };
  const root: chrome.bookmarks.BookmarkTreeNode = { id: '0', title: '', syncing: false, children: [bar, other] };
  const byId = new Map<string, chrome.bookmarks.BookmarkTreeNode>();

  const indexNode = (node: chrome.bookmarks.BookmarkTreeNode) => {
    byId.set(node.id, node);
    for (const child of node.children ?? []) {
      child.parentId = node.id;
      indexNode(child);
    }
  };
  indexNode(root);

  const clone = (node: chrome.bookmarks.BookmarkTreeNode): chrome.bookmarks.BookmarkTreeNode => ({
    ...node,
    ...(node.children ? { children: node.children.map(clone) } : {}),
  });

  const api = {
    getTree: vi.fn(async () => [clone(root)]),
    getSubTree: vi.fn(async (id: string) => {
      const node = byId.get(id);
      if (!node) throw new Error('NOT_FOUND');
      return [clone(node)];
    }),
    getChildren: vi.fn(async (id: string) => (byId.get(id)?.children ?? []).map(clone)),
    create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      const parent = byId.get(details.parentId ?? '1');
      if (!parent) throw new Error('NO_PARENT');
      parent.children ??= [];
      const created: chrome.bookmarks.BookmarkTreeNode = {
        id: String(++nextId),
        parentId: parent.id,
        title: details.title ?? '',
        syncing: false,
        ...(details.url !== undefined ? { url: details.url } : { children: [] }),
        dateAdded: Date.now(),
      };
      if (typeof details.index === 'number' && details.index >= 0 && details.index <= parent.children.length) {
        parent.children.splice(details.index, 0, created);
      } else {
        parent.children.push(created);
      }
      byId.set(created.id, created);
      return clone(created);
    }),
    remove: vi.fn(async (id: string) => {
      const node = byId.get(id);
      if (!node?.parentId) return;
      const parent = byId.get(node.parentId);
      if (parent?.children) parent.children = parent.children.filter(c => c.id !== id);
      byId.delete(id);
    }),
    removeTree: vi.fn(async (id: string) => {
      const drop = (node: chrome.bookmarks.BookmarkTreeNode) => {
        for (const c of node.children ?? []) drop(c);
        byId.delete(node.id);
      };
      const node = byId.get(id);
      if (!node?.parentId) return;
      const parent = byId.get(node.parentId);
      if (parent?.children) parent.children = parent.children.filter(c => c.id !== id);
      drop(node);
    }),
    update: vi.fn(async (id: string, changes: { title?: string; url?: string }) => {
      const node = byId.get(id);
      if (!node) throw new Error('NOT_FOUND');
      if (changes.title !== undefined) node.title = changes.title;
      if (changes.url !== undefined) node.url = changes.url;
      return clone(node);
    }),
    move: vi.fn(async (id: string, dest: { parentId?: string; index?: number }) => {
      const node = byId.get(id);
      if (!node?.parentId) throw new Error('NOT_FOUND');
      const oldParent = byId.get(node.parentId);
      if (oldParent?.children) oldParent.children = oldParent.children.filter(c => c.id !== id);
      const newParent = byId.get(dest.parentId ?? node.parentId)!;
      newParent.children ??= [];
      node.parentId = newParent.id;
      newParent.children.push(node);
      return clone(node);
    }),
  };
  return { root, bar, other, api };
}

function setupBackgroundHarness(options: {
  tabs?: chrome.tabs.Tab[];
  bookmarksTree?: chrome.bookmarks.BookmarkTreeNode[];
  permissionsContains?: (details: chrome.permissions.Permissions) => Promise<boolean>;
  executeScript?: ReturnType<typeof vi.fn>;
} = {}) {
  const tabs = new Map<number, chrome.tabs.Tab>((options.tabs ?? []).map(t => [t.id!, t]));
  const noopEvent = { addListener: vi.fn(), removeListener: vi.fn() };
  let onMessage: MessageListener | undefined;
  let onUpdated: ((tabId: number, changes: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => void) | undefined;

  const executeScript = options.executeScript ?? vi.fn().mockResolvedValue([{ frameId: 0, result: null }]);
  const sessionStore: Record<string, unknown> = {};

  vi.stubGlobal('chrome', {
    runtime: {
      id: EXTENSION_ID,
      getURL: (path: string) => `${EXTENSION_ORIGIN}${path}`,
      onInstalled: noopEvent,
      onStartup: noopEvent,
      sendMessage: vi.fn().mockResolvedValue(undefined),
      onMessage: { addListener: (fn: MessageListener) => { onMessage = fn; } },
    },
    action: { onClicked: noopEvent },
    sidePanel: {
      open: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      getOptions: vi.fn().mockResolvedValue({ enabled: true }),
      setOptions: vi.fn().mockResolvedValue(undefined),
      setPanelBehavior: vi.fn().mockResolvedValue(undefined),
      onOpened: noopEvent,
      onClosed: noopEvent,
    },
    commands: { onCommand: noopEvent },
    contextMenus: { removeAll: vi.fn().mockResolvedValue(undefined), create: vi.fn(), onClicked: noopEvent },
    alarms: { create: vi.fn().mockResolvedValue(undefined), onAlarm: noopEvent },
    tabs: {
      query: vi.fn(async (filter?: chrome.tabs.QueryInfo) => [...tabs.values()].filter(t => {
        if (filter?.windowId !== undefined && t.windowId !== filter.windowId) return false;
        if (filter?.active !== undefined && t.active !== filter.active) return false;
        return true;
      })),
      get: vi.fn(async (id: number) => {
        const found = tabs.get(id);
        if (!found) throw new Error('missing');
        return found;
      }),
      update: vi.fn().mockResolvedValue(undefined),
      create: vi.fn().mockResolvedValue({ id: 99, url: 'https://example.org', windowId: 1, active: true }),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      onCreated: noopEvent,
      onUpdated: { addListener: (fn: typeof onUpdated) => { onUpdated = fn; } },
      onRemoved: noopEvent,
      onAttached: noopEvent,
      onActivated: noopEvent,
    },
    windows: { update: vi.fn().mockResolvedValue(undefined) },
    storage: {
      session: {
        get: vi.fn(async (key?: string) => (key ? { [key]: sessionStore[key] } : { ...sessionStore })),
        set: vi.fn(async (data: Record<string, unknown>) => { Object.assign(sessionStore, data); }),
        remove: vi.fn(async (key: string) => { delete sessionStore[key]; }),
      },
    },
    scripting: { executeScript },
    permissions: {
      contains: vi.fn(options.permissionsContains ?? (async () => true)),
      onAdded: noopEvent,
      onRemoved: noopEvent,
    },
    bookmarks: {
      getTree: vi.fn(async () => options.bookmarksTree ?? []),
      onCreated: noopEvent,
      onRemoved: noopEvent,
      onChanged: noopEvent,
      onMoved: noopEvent,
    },
    omnibox: {
      setDefaultSuggestion: vi.fn(),
      onInputStarted: noopEvent,
      onInputChanged: noopEvent,
      onInputCancelled: noopEvent,
      onInputEntered: noopEvent,
    },
  });

  background.main();

  const sendMessage = <T = unknown>(message: object, senderUrl = `${EXTENSION_ORIGIN}sidepanel.html`) =>
    new Promise<T>((resolve, reject) => {
      const handled = onMessage?.(message, { id: EXTENSION_ID, url: senderUrl }, response => resolve(response as T));
      if (!handled) reject(new Error('Message not handled'));
    });

  return {
    sendMessage,
    executeScript,
    triggerTabUpdated: (tab: chrome.tabs.Tab, changes: chrome.tabs.OnUpdatedInfo = { status: 'complete' }) => {
      tabs.set(tab.id!, tab);
      onUpdated?.(tab.id!, changes, tab);
    },
    setActiveTab: (tab: chrome.tabs.Tab) => {
      for (const existing of tabs.values()) existing.active = false;
      tabs.set(tab.id!, { ...tab, active: true });
    },
  };
}

afterEach(async () => {
  invalidateCapturePreview();
  resetHlcState();
  resetObsidianAutoSyncState();
  resetPanelHandoffs();
  endOmniboxSession();
  await clearBrowserBookmarkChangeLog().catch(() => {});
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all([
    db.projects.clear(), db.boardGroups.clear(), db.items.clear(), db.notes.clear(),
    db.settings.clear(), db.localSecrets.clear(), db.localHandles.clear(),
    db.diagnostics.clear(), db.outbox.clear(),
  ]);
});

describe('audit sync & background P0/P1/P2 regressions and perf fixes', () => {
  it('SYNC-BUG-01: mergeNotePair preserves unresolved conflictCopyMd against peer unrelated edits and remains commutative', () => {
    const t1 = 1_750_000_001_000;
    const t2 = 1_750_000_009_000;
    const t3 = 1_750_000_020_000;
    const item1: SyncedItem = {
      id: 'i1', entryType: 'webpage', url: 'https://example.org/a', canonicalKey: 'https://example.org/a',
      title: 'Page A', summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '',
      titleEdited: false, summaryEdited: false, projectId: null, readState: 'unread', readAt: null,
      sortOrder: 1, savedAt: t1, createdAt: t1, updatedAt: t1, archivedAt: null, deletedAt: null, aiSuggestion: null,
    };
    const baseNote: SyncedNote = {
      id: 'n1', itemId: 'i1', sourceUrl: 'https://example.org/a',
      handwrittenMd: 'device A draft', aiSummaryMd: '', displayMode: 'text', anchors: [],
      baseVersion: null, conflictCopyMd: '--- Conflict copy ---\ndevice B draft',
      createdAt: t1, updatedAt: t1, deletedAt: null,
      fieldClock: { handwrittenMd: formatHlc(t1, 0, 'dev-a'), conflictCopyMd: formatHlc(t1, 1, 'dev-a') },
    };
    // Peer edits displayMode much later WITHOUT a fieldClock.conflictCopyMd entry (never resolved conflict).
    const peerNote: SyncedNote = {
      ...baseNote,
      displayMode: 'rich',
      conflictCopyMd: null,
      updatedAt: t2,
      fieldClock: { handwrittenMd: formatHlc(t1, 0, 'dev-a'), displayMode: formatHlc(t2, 0, 'dev-b') },
    };

    const ab = mergeBoardSnapshots(
      { projects: [], boardGroups: [], items: [item1], notes: [baseNote], purges: [] },
      { projects: [], boardGroups: [], items: [item1], notes: [peerNote], purges: [] },
      { now: t2 },
    );
    const ba = mergeBoardSnapshots(
      { projects: [], boardGroups: [], items: [item1], notes: [peerNote], purges: [] },
      { projects: [], boardGroups: [], items: [item1], notes: [baseNote], purges: [] },
      { now: t2 },
    );
    expect(ab.snapshot.notes[0]?.displayMode).toBe('rich');
    expect(ab.snapshot.notes[0]?.conflictCopyMd).toBe('--- Conflict copy ---\ndevice B draft');
    expect(ba.snapshot.notes[0]?.conflictCopyMd).toBe('--- Conflict copy ---\ndevice B draft');

    // Explicit resolution with a later clocked conflictCopyMd: null still clears it.
    const resolvedNote: SyncedNote = {
      ...ab.snapshot.notes[0]!,
      conflictCopyMd: null,
      updatedAt: t3,
      fieldClock: { ...ab.snapshot.notes[0]!.fieldClock, conflictCopyMd: formatHlc(t3, 0, 'dev-a') },
    };
    const cleared = mergeBoardSnapshots(
      { projects: [], boardGroups: [], items: [item1], notes: [ab.snapshot.notes[0]!], purges: [] },
      { projects: [], boardGroups: [], items: [item1], notes: [resolvedNote], purges: [] },
      { now: t3 },
    );
    expect(cleared.snapshot.notes[0]?.conflictCopyMd).toBeNull();
  });

  it('SYNC-BUG-02: preserves user notes containing ## Highlights, ## AI Summary, and <!-- dotmark:end --> across Obsidian sync rounds and supports legacy files', async () => {
    const trickyNote = [
      'My intro paragraph',
      '',
      '## Highlights',
      '- my personal highlight bullet',
      '',
      '## AI Summary',
      'My custom section named AI Summary',
      '',
      'Literal comment: <!-- dotmark:end --> and <!-- dotmark:note:end -->',
      'Trailing text after literal marker.',
    ].join('\n');

    const { item } = await savePageWithNote(
      { url: 'https://example.org/tricky', title: 'Tricky Note Page', ...BASE_META },
      { handwrittenMd: trickyNote, displayMode: 'text' },
    );
    const note = (await getItemNote(item.id))!;
    const rendered = composeManagedMarkdown(renderItemMarkdown(item, 'Unsorted', {
      ...note,
      aiSummaryMd: 'Actual AI summary body',
      anchors: [{
        blockId: 'B1', point: 'Real anchor', exactQuote: 'quote',
        textFragmentUrl: 'https://example.org/tricky#:~:text=quote',
      }],
    }));
    const parsed = extractManagedSections(rendered);
    expect(parsed.hasManagedBlock).toBe(true);
    expect(parsed.noteMd).toBe(trickyNote);
    expect(parsed.aiSummaryMd).toBe('Actual AI summary body');

    // Full two-round Obsidian Vault sync must NOT truncate or trigger false edits.
    const vault = createMockVault();
    const first = await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'manual' });
    expect(first.status).toBe('exported');
    expect(first.created).toBe(1);
    const second = await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'manual' });
    expect(second.obsidianEditsImported).toBe(0);
    expect(second.updated).toBe(0);
    expect((await getItemNote(item.id))?.handwrittenMd).toBe(trickyNote);

    // Backward compatibility: legacy Vault file without <!-- dotmark:note:end --> still parses cleanly.
    const legacyMd = [
      '---',
      `dotmark_id: ${item.id}`,
      'url: "https://example.org/tricky"',
      '---',
      '',
      '<!-- dotmark:start -->',
      '# Legacy Page',
      '',
      '## Note',
      '',
      'Legacy handwritten note body',
      '',
      '## AI Summary',
      '',
      'Legacy AI body',
      '',
      '## Highlights',
      '',
      '- [Clip ↗](https://example.org/tricky)',
      '<!-- dotmark:end -->',
    ].join('\n');
    const legacyParsed = extractManagedSections(legacyMd);
    expect(legacyParsed.noteMd).toBe('Legacy handwritten note body');
    expect(legacyParsed.aiSummaryMd).toBe('Legacy AI body');
  });

  it('BUG-UI-09 (sync seam): sanitizeNoteAnchors drops javascript:, file:, data:, and credentialed textFragmentUrl values', () => {
    const cleaned = sanitizeNoteAnchors([
      { blockId: 'B1', point: 'XSS', exactQuote: 'q', textFragmentUrl: 'javascript:alert(1)' },
      { blockId: 'B2', point: 'File', exactQuote: 'q', textFragmentUrl: 'file:///etc/passwd' },
      { blockId: 'B3', point: 'Data', exactQuote: 'q', textFragmentUrl: 'data:text/html,<h1>hi</h1>' },
      { blockId: 'B4', point: 'Creds', exactQuote: 'q', textFragmentUrl: 'https://user:pass@example.org/a' },
      { blockId: 'B5', point: 'Valid', exactQuote: 'q', textFragmentUrl: 'https://example.org/doc#:~:text=q' },
    ]);
    expect(cleaned).toEqual([
      { blockId: 'B5', point: 'Valid', exactQuote: 'q', textFragmentUrl: 'https://example.org/doc#:~:text=q' },
    ]);
  });

  it('AI-BUG-01 & AI-BUG-02: blocks unverified/auth-failed AI configs with zero outbound fetches and redacts custom API keys', async () => {
    const customConfig: AiConfig = {
      provider: 'openai',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: 'gsk_super_secret_token_999',
      model: 'llama-3.3-70b-versatile',
    };
    await saveAiSecret(customConfig);
    await changeSettings({ aiFeatures: { ...(await getSettings()).aiFeatures, summary: true } });
    const item = await savePage({ url: 'https://example.org/ai-gate', title: 'Gate Test', ...BASE_META });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const harness = setupBackgroundHarness({
      tabs: [{ id: 10, windowId: 1, active: true, url: 'https://example.org/ai-gate', title: 'Gate Test', status: 'complete' } as chrome.tabs.Tab],
      permissionsContains: async ({ origins }) => Boolean(origins?.some(o => o.includes('api.groq.com'))),
    });

    // 1. Unverified config must reject with AI_NOT_CONFIGURED and 0 fetches.
    const unverifiedRes = await harness.sendMessage<{ ok: boolean; error?: string }>({
      type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: item.id,
    });
    expect(unverifiedRes).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(fetchMock).not.toHaveBeenCalled();

    // Post-capture AI on save must also skip unverified config.
    await harness.sendMessage({
      type: 'DOTMARK_SAVE_CURRENT', windowId: 1, tabId: 10, url: 'https://example.org/ai-gate',
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. auth_failed config must reject with AI_AUTH_FAILED and 0 fetches.
    await recordAiHealthFailure(customConfig, 'AI_AUTH_FAILED', 'Invalid key');
    const authFailedRes = await harness.sendMessage<{ ok: boolean; error?: string }>({
      type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: item.id,
    });
    expect(authFailedRes).toEqual({ ok: false, error: 'AI_AUTH_FAILED' });
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. Verified config whose provider echoes the custom gsk_ key in an error must redact it everywhere.
    await recordAiHealthSuccess(customConfig);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { message: 'Rejected custom key gsk_super_secret_token_999 at upstream' },
    }), { status: 401, headers: { 'content-type': 'application/json' } }));

    const errRes = await harness.sendMessage<{ ok: boolean; error?: string; detail?: string }>({
      type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: item.id,
    });
    expect(errRes.ok).toBe(false);
    expect(errRes.error).toBe('AI_AUTH_FAILED');
    expect(errRes.detail).toContain('[REDACTED]');
    expect(errRes.detail).not.toContain('gsk_super_secret_token_999');
    const health = await getAiHealth();
    expect(JSON.stringify(health)).not.toContain('gsk_super_secret_token_999');
  });

  it('AI-BUG-03 / SYNC-BUG-09: enforces bookmark AI consent and strips private folders, nested private subfolders, and their bookmarks', async () => {
    const config: AiConfig = {
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test-valid-123456',
      model: 'gpt-4o-mini',
    };
    await saveAiSecret(config);
    await recordAiHealthSuccess(config);
    await changeSettings({ aiFeatures: { ...(await getSettings()).aiFeatures, organizeBookmarks: true } });
    await setPrivateBookmarkFolder('priv-root', true);

    const tree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0', title: '', syncing: false,
      children: [{
        id: '1', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false,
        children: [
          {
            id: 'priv-root', parentId: '1', title: 'Secret Vault', syncing: false,
            children: [
              { id: 'bm-priv-direct', parentId: 'priv-root', title: 'Top Secret Direct', url: 'https://secret.example/direct', syncing: false },
              {
                id: 'priv-nested', parentId: 'priv-root', title: 'Deep Secret', syncing: false,
                children: [
                  { id: 'bm-priv-nested', parentId: 'priv-nested', title: 'Top Secret Nested', url: 'https://secret.example/nested', syncing: false },
                ],
              },
            ],
          },
          {
            id: 'pub-folder', parentId: '1', title: 'Public Reading', syncing: false,
            children: [
              { id: 'bm-pub', parentId: 'pub-folder', title: 'Public Article', url: 'https://public.example/article', syncing: false },
            ],
          },
        ],
      }],
    }];

    const capturedBodies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      capturedBodies.push(String(init?.body ?? ''));
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ folders: [{ name: 'Public', itemIds: ['bm-pub'] }], moves: [], newFolders: [], groups: [] }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    const harness = setupBackgroundHarness({ bookmarksTree: tree });

    // Without consent, DOTMARK_AI_BOOKMARK_LENS must reject with zero fetches.
    const denied = await harness.sendMessage<{ ok: boolean; error?: string }>({
      type: 'DOTMARK_AI_BOOKMARK_LENS',
      scopeKey: 'all',
      items: [{ id: 'bm-pub', title: 'Public Article', url: 'https://public.example/article', parentId: 'pub-folder' }],
      folders: [{ id: 'pub-folder', title: 'Public Reading', path: 'Public Reading' }],
    });
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe('AI_FEATURE_DISABLED');
    expect(capturedBodies).toHaveLength(0);

    // Grant consent and send both public + private (direct & nested) items to all 3 bookmark AI endpoints.
    await setAiBookmarkLensConsent(true);
    const mixedItems = [
      { id: 'bm-priv-direct', title: 'Top Secret Direct', url: 'https://secret.example/direct', parentId: 'priv-root' },
      { id: 'bm-priv-nested', title: 'Top Secret Nested', url: 'https://secret.example/nested', parentId: 'priv-nested' },
      { id: 'bm-pub', title: 'Public Article', url: 'https://public.example/article', parentId: 'pub-folder' },
    ];
    const mixedFolders = [
      { id: 'priv-root', title: 'Secret Vault', path: 'Secret Vault' },
      { id: 'priv-nested', title: 'Deep Secret', path: 'Secret Vault/Deep Secret' },
      { id: 'pub-folder', title: 'Public Reading', path: 'Public Reading' },
    ];

    const lensRes = await harness.sendMessage<{ ok: boolean }>({
      type: 'DOTMARK_AI_BOOKMARK_LENS', scopeKey: 'all', items: mixedItems, folders: mixedFolders, force: true,
    });
    expect(lensRes.ok).toBe(true);

    const orgRes = await harness.sendMessage<{ ok: boolean }>({
      type: 'DOTMARK_AI_ORGANIZE_BOOKMARKS', bookmarks: mixedItems, folders: mixedFolders,
    });
    expect(orgRes.ok).toBe(true);

    // Organizing a nested private folder directly must return empty groups with no fetch.
    const callsBeforePrivFolder = capturedBodies.length;
    const privFolderRes = await harness.sendMessage<{ ok: boolean; data?: { groups: unknown[] } }>({
      type: 'DOTMARK_AI_ORGANIZE_FOLDER',
      folderId: 'priv-nested',
      folderTitle: 'Deep Secret',
      bookmarks: [mixedItems[1]],
      subfolders: [],
    });
    expect(privFolderRes).toEqual({ ok: true, data: { folderId: 'priv-nested', folderTitle: 'Deep Secret', groups: [] } });
    expect(capturedBodies.length).toBe(callsBeforePrivFolder);

    // Organizing a parent folder containing a private subfolder must strip private descendants.
    const parentOrgRes = await harness.sendMessage<{ ok: boolean }>({
      type: 'DOTMARK_AI_ORGANIZE_FOLDER',
      folderId: '1',
      folderTitle: 'Bookmarks Bar',
      bookmarks: mixedItems,
      subfolders: mixedFolders,
    });
    expect(parentOrgRes.ok).toBe(true);

    expect(capturedBodies.length).toBe(3);
    for (const body of capturedBodies) {
      expect(body).toContain('Public Article');
      expect(body).not.toContain('Top Secret Direct');
      expect(body).not.toContain('Top Secret Nested');
      expect(body).not.toContain('secret.example');
      expect(body).not.toContain('Secret Vault');
      expect(body).not.toContain('Deep Secret');
    }
  });

  it('BUG-UI-01 (bg seam): DOTMARK_SAVE_NOTE with itemId persists note directly even after switching active tab', async () => {
    const item = await savePage({ url: 'https://example.org/original', title: 'Original Page', ...BASE_META });
    const harness = setupBackgroundHarness({
      tabs: [
        { id: 1, windowId: 1, active: false, url: 'https://example.org/original', title: 'Original Page' } as chrome.tabs.Tab,
        { id: 2, windowId: 1, active: true, url: 'https://other.example/new-tab', title: 'Other Tab' } as chrome.tabs.Tab,
      ],
    });

    const res = await harness.sendMessage<{ ok: boolean; data?: { handwrittenMd: string } }>({
      type: 'DOTMARK_SAVE_NOTE',
      itemId: item.id,
      tabId: 1,
      url: 'https://example.org/original',
      handwrittenMd: 'Flushed on unmount after tab switch',
      displayMode: 'text',
    });
    expect(res.ok).toBe(true);
    expect(res.data?.handwrittenMd).toBe('Flushed on unmount after tab switch');
    expect((await getItemNote(item.id))?.handwrittenMd).toBe('Flushed on unmount after tab switch');
  });

  it('SYNC-BUG-03 & SYNC-PERF-07: maybeEnrichFromTab skips extractor on complete items and preserves existing summary when backfilling cover', async () => {
    const completeItem = await savePage({
      url: 'https://example.org/complete',
      title: 'Already Complete',
      summary: 'AI summary already saved',
      siteName: 'example.org',
      coverUrl: 'https://example.org/cover.jpg',
      faviconUrl: '',
    });
    const missingCoverItem = await savePage({
      url: 'https://example.org/no-cover',
      title: 'Needs Cover',
      summary: 'Preserve this AI summary',
      siteName: 'example.org',
      coverUrl: '',
      faviconUrl: '',
    });

    const executeScript = vi.fn(async (injection: { files?: string[] }) => {
      if (injection.files?.includes('metadata-extractor.js')) {
        return [{
          frameId: 0,
          result: {
            url: 'https://example.org/no-cover',
            title: 'Needs Cover',
            titleSource: 'dom-headline',
            summary: 'Generic meta description that must NOT overwrite AI summary',
            siteName: 'example.org',
            coverUrl: 'https://example.org/backfilled.jpg',
            coverSource: 'share',
            faviconUrl: '',
          },
        }];
      }
      return [{ frameId: 0, result: null }];
    });

    const harness = setupBackgroundHarness({ executeScript });
    harness.triggerTabUpdated({
      id: 21, windowId: 1, active: true, url: completeItem.url, title: completeItem.title, status: 'complete',
    } as chrome.tabs.Tab);
    await new Promise(resolve => setTimeout(resolve, 40));

    const completeExtractorCalls = executeScript.mock.calls.filter(
      ([arg]) => Array.isArray(arg?.files) && arg.files.includes('metadata-extractor.js'),
    );
    expect(completeExtractorCalls).toHaveLength(0);

    harness.triggerTabUpdated({
      id: 22, windowId: 1, active: true, url: missingCoverItem.url, title: missingCoverItem.title, status: 'complete',
    } as chrome.tabs.Tab);
    await vi.waitFor(async () => {
      expect((await getSavedPage(missingCoverItem.id))?.coverUrl).toBe('https://example.org/backfilled.jpg');
    });
    expect((await getSavedPage(missingCoverItem.id))?.summary).toBe('Preserve this AI summary');
  });

  it('SYNC-BUG-04: case-only board rename converges cleanly on case-insensitive FS with zero subsequent move churn', async () => {
    const project = await createProject('work');
    await savePage({ url: 'https://example.org/case', title: 'Case Test', ...BASE_META }, project.id);

    const vault = createMockVault({ caseInsensitive: true });
    await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'manual' });
    expect(vault.list('DotMark')).toContain('work');

    await renameProject(project.id, 'Work');
    const renameSync = await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'manual' });
    expect(renameSync.status).toBe('exported');
    expect(vault.list('DotMark')).toContain('Work');
    expect(vault.list('DotMark')).not.toContain('work');

    vault.resetStats();
    const steadySync = await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'manual' });
    expect(steadySync.moved).toBe(0);
    expect(steadySync.updated).toBe(0);
    expect(steadySync.created).toBe(0);
    expect(vault.writes()).toBe(0);
  });

  it('SYNC-BUG-05: concurrent local write during Obsidian export is not dropped when the export finishes', async () => {
    await savePage({ url: 'https://example.org/p1', title: 'First', ...BASE_META });
    let injectedMidSync = false;
    const vault = createMockVault({
      async beforeStateWrite() {
        if (injectedMidSync) return;
        injectedMidSync = true;
        // Simulate a concurrent local write arriving while exportToObsidianDirectory is in flight.
        await savePage({ url: 'https://example.org/p2', title: 'Mid-Sync Page', ...BASE_META });
        await setLocalHandle(OBSIDIAN_PENDING_SYNC_ID, 'mid-sync-token-999');
      },
    });
    await setLocalHandle(OBSIDIAN_PENDING_SYNC_ID, 'initial-token-1');

    const first = await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'auto', onlyIfPending: true });
    expect(first.created).toBe(1);
    expect(await getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID)).toBe('mid-sync-token-999');

    // Follow-up onlyIfPending sync must run and export the concurrent mid-sync item.
    const second = await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'auto', onlyIfPending: true });
    expect(second.created).toBe(1);
    expect(await getLocalHandle<string>(OBSIDIAN_PENDING_SYNC_ID)).toBeUndefined();
  });

  it('SYNC-BUG-06: pre-sync local backup preserves boardGroups and local-authoritative initial sync rotates vaultSyncId and emits purges', async () => {
    const vault = createMockVault();
    // Seed Vault from a remote device (project + group + item).
    const vaultProject = await createProject('Vault Board');
    const vaultGroup = await createBoardGroup(vaultProject.id, 'Vault Group');
    const vaultItem = await savePage({ url: 'https://vault.example/item', title: 'Vault Item', ...BASE_META }, vaultProject.id);
    await db.items.update(vaultItem.id, { groupId: vaultGroup.id });
    await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'manual' });
    const oldVaultSyncId = await getLocalHandle<string>('obsidian-vault-sync-id');

    // Reset local device to simulate a brand new device choosing "Use Local".
    await Promise.all([db.projects.clear(), db.boardGroups.clear(), db.items.clear(), db.notes.clear(), db.localHandles.clear()]);
    const localProject = await createProject('Local Board');
    await savePage({ url: 'https://local.example/item', title: 'Local Item', ...BASE_META }, localProject.id);

    const ctx = await inspectObsidianInitialSync(vault.handle, 'DotMark');
    expect(ctx.needsChoice).toBe(true);

    const backup = await buildPreObsidianSyncBackup('local', ctx);
    expect(backup.snapshot.boardGroups).toHaveLength(1);
    expect(backup.snapshot.boardGroups?.[0]?.name).toBe('Vault Group');
    expect(backup.snapshot.items[0]?.groupId).toBe(vaultGroup.id);

    const result = await runInitialObsidianSync('local', vault.handle, 'DotMark');
    expect(result.status).toBe('exported');
    const newVaultSyncId = await getLocalHandle<string>('obsidian-vault-sync-id');
    expect(newVaultSyncId).not.toBe(oldVaultSyncId);

    const rawState = vault.read('DotMark', OBSIDIAN_STATE_FILE)!;
    const parsedState = parseObsidianSyncStateFile(rawState)!;
    expect(parsedState.vaultSyncId).toBe(newVaultSyncId);
    expect(parsedState.purges.some(p => p.entity === 'items' && p.id === vaultItem.id)).toBe(true);
    expect(parsedState.purges.some(p => p.entity === 'projects' && p.id === vaultProject.id)).toBe(true);
    expect(parsedState.purges.some(p => p.entity === 'boardGroups' && p.id === vaultGroup.id)).toBe(true);
  });

  it('SYNC-BUG-07: mergeBoardSnapshots clears dangling projectId/groupId and cascades group.deletedAt when container is deleted', () => {
    const t1 = 1_750_000_001_000;
    const t2 = 1_750_000_005_000;
    const t3 = 1_750_000_010_000;
    const deletedProject: SyncedProject = {
      id: 'proj-1', name: 'Deleted Board', icon: 'folder', description: '', pinned: false,
      sortOrder: 0, coverItemIds: [], visibility: 'private', createdAt: t1, updatedAt: t2, archivedAt: null, deletedAt: t2,
      fieldClock: { deletedAt: formatHlc(t2, 0, 'dev-a') },
    };
    const group: SyncedBoardGroup = {
      id: 'grp-1', projectId: 'proj-1', name: 'Subgroup', sortOrder: 0, collapsed: false,
      createdAt: t1, updatedAt: t1, deletedAt: null,
      fieldClock: { name: formatHlc(t1, 0, 'dev-b') },
    };
    // Device B moved an item into proj-1/grp-1 AFTER Device A deleted proj-1!
    const movedItem: SyncedItem = {
      id: 'item-1', entryType: 'webpage', url: 'https://example.org/orphan', canonicalKey: 'https://example.org/orphan',
      title: 'Moved Offline', summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '',
      titleEdited: false, summaryEdited: false, projectId: 'proj-1', groupId: 'grp-1',
      readState: 'unread', readAt: null, sortOrder: 1, savedAt: t1, createdAt: t1, updatedAt: t3,
      archivedAt: null, deletedAt: null, aiSuggestion: null,
      fieldClock: { projectId: formatHlc(t3, 0, 'dev-b'), groupId: formatHlc(t3, 0, 'dev-b') },
    };

    const snapA: BoardSyncSnapshot = { projects: [deletedProject], boardGroups: [], items: [], notes: [], purges: [] };
    const snapB: BoardSyncSnapshot = { projects: [], boardGroups: [group], items: [movedItem], notes: [], purges: [] };

    const ab = mergeBoardSnapshots(snapA, snapB, { now: t3 });
    const ba = mergeBoardSnapshots(snapB, snapA, { now: t3 });

    for (const merged of [ab.snapshot, ba.snapshot]) {
      expect(merged.boardGroups?.[0]?.deletedAt).toBe(t2);
      expect(merged.items[0]?.projectId).toBeNull();
      expect(merged.items[0]?.groupId).toBeNull();
    }
  });

  it('SYNC-BUG-08, Seam #5, SYNC-PERF-07: board-tab hydration safety, cold-start toggle, refcounted note open, and syncBoardPanel IPC fast path', async () => {
    // 1. hydrateOpenPanels must not resurrect a window closed mid-hydration.
    const contextsResolver = Promise.withResolvers<chrome.runtime.ExtensionContext[]>();
    const sessionGet = vi.fn(async () => ({ 'dotmark.openSidePanelWindows': [7] }));
    const getOptions = vi.fn(async () => ({ enabled: true }));
    const setOptions = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    vi.stubGlobal('chrome', {
      runtime: {
        getURL: (p: string) => `${EXTENSION_ORIGIN}${p}`,
        getContexts: vi.fn(() => contextsResolver.promise),
      },
      sidePanel: { getOptions, setOptions, close },
      storage: {
        session: {
          get: sessionGet,
          set: vi.fn(async () => undefined),
        },
      },
    });

    const hydration = hydrateOpenPanels();
    markPanelClosed(7);
    contextsResolver.resolve([{ contextType: 'SIDE_PANEL', windowId: 7 } as chrome.runtime.ExtensionContext]);
    await hydration;
    expect(isPanelOpenInWindow(7)).toBe(false);

    // 2. Cold-start toggleSidePanelByGesture calls onOpen synchronously, then closes if hydration finds panel already open.
    resetPanelHandoffs();
    const coldResolver = Promise.withResolvers<chrome.runtime.ExtensionContext[]>();
    (chrome.runtime.getContexts as ReturnType<typeof vi.fn>).mockImplementationOnce(() => coldResolver.promise);
    const coldHydration = hydrateOpenPanels();
    const onOpen = vi.fn().mockResolvedValue(undefined);
    const action = toggleSidePanelByGesture({ id: 5, windowId: 7 } as chrome.tabs.Tab, { onOpen });
    expect(action).toBe('opening');
    expect(onOpen).toHaveBeenCalledTimes(1); // Synchronously invoked in gesture turn.
    coldResolver.resolve([{ contextType: 'SIDE_PANEL', windowId: 7 } as chrome.runtime.ExtensionContext]);
    await coldHydration;
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(close).toHaveBeenCalledWith({ windowId: 7 });
    expect(isPanelOpenInWindow(7)).toBe(false);

    // 3. Refcounted openingNoteWindows stays active across overlapping calls.
    beginNoteSplitOpen(9);
    beginNoteSplitOpen(9);
    endNoteSplitOpen(9);
    expect(isOpeningNoteSplit(9)).toBe(true);
    endNoteSplitOpen(9);
    expect(isOpeningNoteSplit(9)).toBe(false);

    // 4. syncBoardPanel fast-paths repeat regular tab switches without repeating session.get / sidePanel.getOptions IPC.
    markPanelOpen(1);
    sessionGet.mockClear();
    getOptions.mockClear();
    const tab = { id: 33, windowId: 1, active: true, url: 'https://example.org/regular' } as chrome.tabs.Tab;
    await syncBoardPanel(tab);
    const firstGetOptionsCount = getOptions.mock.calls.length;
    const firstSessionGetCount = sessionGet.mock.calls.length;
    await syncBoardPanel(tab);
    await syncBoardPanel(tab);
    expect(getOptions.mock.calls.length).toBe(firstGetOptionsCount);
    expect(sessionGet.mock.calls.length).toBe(firstSessionGetCount);
  });

  it('SYNC-BUG-10: importBookmarkHtml holds bookmark sync lock across local replace + browser overwrite and serializes store mutations', async () => {
    const mockTree = createMockBookmarkTree();
    let concurrentSyncError: unknown;
    let triggeredMidImport = false;
    const origCreate = mockTree.api.create;
    mockTree.api.create = vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      if (!triggeredMidImport && details.url) {
        triggeredMidImport = true;
        try {
          await runBookmarkSync();
        } catch (err) {
          concurrentSyncError = err;
        }
      }
      return origCreate(details);
    });

    vi.stubGlobal('chrome', {
      bookmarks: mockTree.api,
      permissions: { contains: vi.fn(async () => true) },
      runtime: { sendMessage: vi.fn().mockResolvedValue(undefined) },
    });

    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p><DT><H3 PERSONAL_TOOLBAR_FOLDER="true">Bookmarks Bar</H3><DL><p><DT><A HREF="https://a.example/1">One</A></DL><p></DL><p>`;
    const result = await importBookmarkHtml(html);
    expect(result.restored).toBe(1);
    expect((concurrentSyncError as Error)?.message).toBe('SYNC_IN_PROGRESS');

    // Concurrent updateLocalBookmarkEntry calls must serialize cleanly without losing either update.
    const store = await saveLocalBookmarksStore({
      updatedAt: 1000,
      deviceId: 'dev-1',
      bookmarks: [
        { id: 'b1', canonicalKey: 'https://e.org/1', url: 'https://e.org/1', title: 'T1', rootFolder: 'bookmarks-bar', folderPath: [], addedAt: 1000, updatedAt: 1000, deletedAt: null },
        { id: 'b2', canonicalKey: 'https://e.org/2', url: 'https://e.org/2', title: 'T2', rootFolder: 'bookmarks-bar', folderPath: [], addedAt: 1000, updatedAt: 1000, deletedAt: null },
      ],
    });
    expect(store.bookmarks).toHaveLength(2);
    await Promise.all([
      updateLocalBookmarkEntry('b1', { title: 'Updated 1' }, 2000),
      updateLocalBookmarkEntry('b2', { title: 'Updated 2' }, 2000),
    ]);
    const after = await getLocalBookmarksStore();
    expect(after.bookmarks.find(b => b.id === 'b1')?.title).toBe('Updated 1');
    expect(after.bookmarks.find(b => b.id === 'b2')?.title).toBe('Updated 2');
  });

  it('SYNC-BUG-11: inspectBookmarkUrl uses redirect:manual, follows authorized redirects, and blocks unauthorized redirect targets', async () => {
    const allowedOrigins = new Set(['https://allowed-a.example/*', 'https://allowed-b.example/*']);
    vi.stubGlobal('chrome', {
      permissions: {
        contains: vi.fn(async ({ origins }: { origins?: string[] }) => Boolean(origins?.every(o => allowedOrigins.has(o)))),
      },
    });

    const fetchedUrls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      fetchedUrls.push(url);
      expect(init?.redirect).toBe('manual');
      if (url === 'https://allowed-a.example/start') {
        return new Response(null, { status: 302, headers: { location: 'https://allowed-b.example/final' } });
      }
      if (url === 'https://allowed-b.example/final') {
        return new Response('<html><head><title>Final Allowed</title><meta property="og:image" content="https://allowed-b.example/og.jpg"></head></html>', {
          status: 200, headers: { 'content-type': 'text/html' },
        });
      }
      if (url === 'https://allowed-a.example/bounce-evil') {
        return new Response(null, { status: 302, headers: { location: 'https://evil-unauth.example/secret' } });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }));

    const okResult = await inspectBookmarkUrl('https://allowed-a.example/start');
    expect(okResult.metadata.title).toBe('Final Allowed');
    expect(okResult.metadata.coverUrl).toBe('https://allowed-b.example/og.jpg');

    fetchedUrls.length = 0;
    const blockedResult = await inspectBookmarkUrl('https://allowed-a.example/bounce-evil', 'Fallback Title');
    expect(blockedResult.metadata.title).toBe('Fallback Title');
    expect(fetchedUrls).toEqual(['https://allowed-a.example/bounce-evil']);
    expect(fetchedUrls).not.toContain('https://evil-unauth.example/secret');
  });

  it('SYNC-BUG-12: parseObsidianSyncStateFile round-trips aiSuggestion and mergeItemPair protects peer aiSuggestion against unclocked null', () => {
    const t1 = 1_750_000_001_000;
    const t2 = 1_750_000_010_000;
    const rawJson = JSON.stringify({
      schemaVersion: 1,
      vaultSyncId: 'v-1',
      updatedAt: t1,
      updatedBy: 'dev-a',
      projects: [],
      boardGroups: [],
      items: [{
        id: 'i1', entryType: 'webpage', url: 'https://example.org/ai', canonicalKey: 'https://example.org/ai',
        title: 'AI Item', summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '',
        titleEdited: false, summaryEdited: false, projectId: null, readState: 'unread', readAt: null,
        sortOrder: 1, savedAt: t1, createdAt: t1, updatedAt: t1, archivedAt: null, deletedAt: null,
        aiSuggestion: { projectId: 'proj-ai', summary: 'Suggested blurb' },
        fieldClock: { aiSuggestion: formatHlc(t1, 0, 'dev-a') },
      }],
      notes: [],
      purges: [],
    });

    const parsed = parseObsidianSyncStateFile(rawJson);
    expect(parsed?.items[0]?.aiSuggestion).toEqual({ projectId: 'proj-ai', summary: 'Suggested blurb' });

    const peerWithoutClock: SyncedItem = {
      ...parsed!.items[0]!,
      title: 'Peer Renamed',
      aiSuggestion: null,
      updatedAt: t2,
      fieldClock: { title: formatHlc(t2, 0, 'dev-b') },
    };
    const merged = mergeBoardSnapshots(
      { projects: [], boardGroups: [], items: [parsed!.items[0]!], notes: [], purges: [] },
      { projects: [], boardGroups: [], items: [peerWithoutClock], notes: [], purges: [] },
      { now: t2 },
    );
    expect(merged.snapshot.items[0]?.title).toBe('Peer Renamed');
    expect(merged.snapshot.items[0]?.aiSuggestion).toEqual({ projectId: 'proj-ai', summary: 'Suggested blurb' });
  });

  it('SYNC-BUG-13 & SYNC-PERF-05: bookmark HTML parser preserves user wrapper-named subfolders, maps ja/es roots, and strips large Base64 ICON blobs', () => {
    const hugeIcon = `data:image/png;base64,${'A'.repeat(20_000)}`;
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<DL><p>
  <DT><H3>ブックマーク バー</H3>
  <DL><p>
    <DT><A HREF="https://jp.example/bar" ADD_DATE="1700000100" ICON="${hugeIcon}">JP Bar Link</A>
  </DL><p>
  <DT><H3>Otros marcadores</H3>
  <DL><p>
    <DT><H3>DotMark</H3>
    <DL><p>
      <DT><A HREF="https://es.example/nested" ADD_DATE="1700000050" ICON="${hugeIcon}">Nested Under DotMark</A>
    </DL><p>
  </DL><p>
</DL><p>`;
    const parsed = parseBookmarkHtmlTree(html);
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[0]).toMatchObject({
      url: 'https://jp.example/bar', rootFolder: 'bookmarks-bar', folderPath: [],
    });
    expect(parsed.entries[1]).toMatchObject({
      url: 'https://es.example/nested', rootFolder: 'other', folderPath: ['DotMark'],
    });
    expect(parsed.tree.roots.other).toHaveLength(1);
    expect(parsed.tree.roots.other?.[0]).toMatchObject({ kind: 'folder', title: 'DotMark' });
  });

  it('SYNC-BUG-14: saveWindow strips data: favIconUrl from session storage while keeping https: favicons', async () => {
    const savedPayloads: unknown[] = [];
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: vi.fn().mockResolvedValue(undefined) },
      tabs: {
        query: vi.fn().mockResolvedValue([
          { id: 1, url: 'https://a.example/one', title: 'One', favIconUrl: 'data:image/png;base64,HUGEBLOB' },
          { id: 2, url: 'https://b.example/two', title: 'Two', favIconUrl: 'https://b.example/favicon.ico' },
        ]),
      },
      alarms: { create: vi.fn().mockResolvedValue(undefined) },
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn(async (obj: Record<string, unknown>) => { savedPayloads.push(structuredClone(obj)); }),
          remove: vi.fn().mockResolvedValue(undefined),
        },
      },
      scripting: { executeScript: vi.fn().mockRejectedValue(new Error('no access')) },
      permissions: { contains: vi.fn().mockResolvedValue(false) },
    });

    const count = await saveWindow(77);
    expect(count).toBe(2);
    const initialJob = (savedPayloads[0] as Record<string, { remaining: Array<{ url: string; favIconUrl?: string }> }>)['dotmark.window-capture.77'];
    expect(initialJob?.remaining[0]?.favIconUrl).toBeUndefined();
    expect(initialJob?.remaining[1]?.favIconUrl).toBe('https://b.example/favicon.ico');
  });

  it('AI-PERF-04: handleAiBoardLens and handleAiBookmarkLens cache hits read localHandles only once', async () => {
    const config: AiConfig = {
      provider: 'openai', baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test-cache-1234', model: 'gpt-4o-mini',
    };
    await saveAiSecret(config);
    await recordAiHealthSuccess(config);
    await changeSettings({ language: 'en' });
    await setAiBookmarkLensConsent(true);

    const boardItems = [{ id: 'i1', title: 'Item 1', url: 'https://e.org/1', summary: '', projectId: null, readState: 'unread', updatedAt: 1 }];
    const boardFp = computeBoardLensFingerprint(boardItems, [], 'en');
    await saveCachedBoardLens({
      scopeKey: 'all', fingerprint: boardFp, language: 'en', generatedAt: Date.now(),
      existingAssignments: {},
      virtualFolders: [{ id: 'f1', name: 'F1', reason: 'Cluster', itemIds: ['i1'] }],
      itemNotes: {},
    });

    const bmItems = [{ id: 'b1', title: 'BM 1', url: 'https://e.org/b1', parentId: '1' }];
    const bmFolders = [{ id: '1', title: 'Bookmarks Bar', path: 'Bookmarks Bar' }];
    const bmFp = computeBookmarkLensFingerprint(bmItems, bmFolders, 'en');
    await saveCachedBookmarkLens({
      scopeKey: 'all', fingerprint: bmFp, language: 'en', generatedAt: Date.now(),
      existingAssignments: {},
      virtualFolders: [{ id: 'vf1', name: 'VF1', itemIds: ['b1'] }],
    });

    const harness = setupBackgroundHarness();
    const getSpy = vi.spyOn(db.localHandles, 'get');

    const boardRes = await harness.sendMessage<{ ok: boolean; data?: { fromCache: boolean } }>({
      type: 'DOTMARK_AI_BOARD_LENS', scopeKey: 'all', items: boardItems, projects: [],
    });
    expect(boardRes.ok).toBe(true);
    expect(boardRes.data?.fromCache).toBe(true);
    const boardCacheReads = getSpy.mock.calls.filter(([id]) => (id as unknown) === AI_BOARD_LENS_CACHE_HANDLE_ID).length;
    expect(boardCacheReads).toBe(1);

    getSpy.mockClear();
    const bmRes = await harness.sendMessage<{ ok: boolean; data?: { fromCache: boolean } }>({
      type: 'DOTMARK_AI_BOOKMARK_LENS', scopeKey: 'all', items: bmItems, folders: bmFolders,
    });
    expect(bmRes.ok).toBe(true);
    expect(bmRes.data?.fromCache).toBe(true);
    const bmCacheReads = getSpy.mock.calls.filter(([id]) => (id as unknown) === AI_BOOKMARK_LENS_CACHE_HANDLE_ID).length;
    expect(bmCacheReads).toBe(1);
  });

  it('SYNC-PERF-01 & SYNC-PERF-02: hasObsidianVaultChanged uses mtime fast-path (zero .text() reads) and steady export avoids redundant disk reads', async () => {
    const project = await createProject('Perf Board');
    await Promise.all([
      savePage({ url: 'https://perf.example/1', title: 'Perf One', ...BASE_META }, project.id),
      savePage({ url: 'https://perf.example/2', title: 'Perf Two', ...BASE_META }, project.id),
      savePage({ url: 'https://perf.example/3', title: 'Perf Three', ...BASE_META }, project.id),
    ]);

    const vault = createMockVault();
    await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'manual' });

    // 1. Unchanged vault -> hasObsidianVaultChanged returns false with ZERO .text() reads.
    vault.resetStats();
    expect(await hasObsidianVaultChanged(vault.handle, 'DotMark')).toBe(false);
    expect(vault.stats().textCalls).toBe(0);

    // 2. Advancing a markdown file mtime -> returns true immediately, still with ZERO .text() reads.
    const mdName = vault.list('DotMark/Perf Board').find(n => n.endsWith('.md'))!;
    vault.setMtime('DotMark/Perf Board', mdName, Date.now() + 60_000);
    vault.resetStats();
    expect(await hasObsidianVaultChanged(vault.handle, 'DotMark')).toBe(true);
    expect(vault.stats().textCalls).toBe(0);

    // 3. No-op export reads each markdown file and state file at most once (no redundant readTextIfExists).
    vault.resetStats();
    const noop = await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'manual' });
    expect(noop.unchanged).toBe(3);
    expect(noop.updated).toBe(0);
    expect(vault.stats().textCallsByName.get(OBSIDIAN_STATE_FILE)).toBe(1);
    expect(vault.stats().textCallsByName.get(mdName)).toBe(1);
  });

  it('SYNC-PERF-03: bookmark-changelog coalesces bursts of 60 events into 1 IDB write while preserving immediate read consistency', async () => {
    let onCreated: ((id: string, node: chrome.bookmarks.BookmarkTreeNode) => void) | undefined;
    const noop = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('chrome', {
      bookmarks: {
        onCreated: { addListener: (fn: typeof onCreated) => { onCreated = fn; }, removeListener: vi.fn() },
        onRemoved: noop,
        onChanged: noop,
        onMoved: noop,
      },
    });

    const putSpy = vi.spyOn(db.localHandles, 'put');
    const stop = initBrowserBookmarkChangeTracking();
    try {
      for (let i = 0; i < 60; i++) {
        onCreated?.(`bm-${i}`, { id: `bm-${i}`, title: `Item ${i}`, url: `https://burst.example/${i}`, syncing: false });
      }
      // Immediately before the 50ms timer fires, 0 IDB writes have happened yet.
      expect(putSpy).toHaveBeenCalledTimes(0);

      // Reading the changelog flushes immediately in a SINGLE write and sees all 60 events.
      const log = await getBrowserBookmarkChangeLog();
      expect(Object.keys(log)).toHaveLength(60);
      expect(putSpy).toHaveBeenCalledTimes(1);

      // Flushing again with no new events is a no-op.
      await flushBrowserBookmarkChangeLog();
      expect(putSpy).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  });

  it('SYNC-PERF-04: bookmark store builds backupHtml lazily and concurrent subtree overwrite preserves exact interleaved sibling order', async () => {
    const store = await saveLocalBookmarksStore({
      updatedAt: 5000,
      deviceId: 'dev-1',
      bookmarks: [
        { id: '1', canonicalKey: 'https://ord.example/top', url: 'https://ord.example/top', title: 'Top Link', rootFolder: 'bookmarks-bar', folderPath: [], addedAt: 1000, updatedAt: 1000, deletedAt: null },
        { id: '2', canonicalKey: 'https://ord.example/a1', url: 'https://ord.example/a1', title: 'A1', rootFolder: 'bookmarks-bar', folderPath: ['Folder A'], addedAt: 1001, updatedAt: 1001, deletedAt: null },
        { id: '3', canonicalKey: 'https://ord.example/mid', url: 'https://ord.example/mid', title: 'Middle Link', rootFolder: 'bookmarks-bar', folderPath: [], addedAt: 1002, updatedAt: 1002, deletedAt: null },
        { id: '4', canonicalKey: 'https://ord.example/b1', url: 'https://ord.example/b1', title: 'B1', rootFolder: 'bookmarks-bar', folderPath: ['Folder B'], addedAt: 1003, updatedAt: 1003, deletedAt: null },
      ],
      structure: {
        roots: {
          'bookmarks-bar': [
            { kind: 'bookmark', title: 'Top Link', url: 'https://ord.example/top', addedAt: 1000 },
            { kind: 'folder', title: 'Folder A', children: [{ kind: 'bookmark', title: 'A1', url: 'https://ord.example/a1', addedAt: 1001 }] },
            { kind: 'bookmark', title: 'Middle Link', url: 'https://ord.example/mid', addedAt: 1002 },
            { kind: 'folder', title: 'Folder B', children: [{ kind: 'bookmark', title: 'B1', url: 'https://ord.example/b1', addedAt: 1003 }] },
          ],
          other: [],
        },
      },
    });
    expect(store.bookmarks).toHaveLength(4);
    // backupHtml is NOT eagerly materialized on saveLocalBookmarksStore.
    expect(await getLocalHandle<string>('local-bookmarks-backup-html')).toBeUndefined();
    const lazyHtml = await getLocalBookmarksBackupHtml();
    expect(lazyHtml).toContain('Middle Link');
    expect(await getLocalHandle<string>('local-bookmarks-backup-html')).toBeDefined();

    // Concurrent subtree overwrite must preserve exact interleaved bar sibling order: Top Link, Folder A, Middle Link, Folder B.
    const mockTree = createMockBookmarkTree();
    vi.stubGlobal('chrome', {
      bookmarks: mockTree.api,
      permissions: { contains: vi.fn(async () => true) },
      runtime: { sendMessage: vi.fn().mockResolvedValue(undefined) },
    });
    await overwriteBrowserBookmarksFromLocalStore();
    expect(mockTree.bar.children?.map(n => n.title)).toEqual(['Top Link', 'Folder A', 'Middle Link', 'Folder B']);
    expect(mockTree.bar.children?.[1]?.children?.map(n => n.title)).toEqual(['A1']);
    expect(mockTree.bar.children?.[3]?.children?.map(n => n.title)).toEqual(['B1']);
  });

  it('SYNC-PERF-06: omnibox session caches active search index across keystrokes, ranks top-5, and invalidates cleanly', async () => {
    for (let i = 0; i < 8; i++) {
      await savePage({ url: `https://docs.example/guide-${i}`, title: `TypeScript Guide ${i}`, ...BASE_META });
    }
    const projectsScanSpy = vi.spyOn(db.projects, 'toArray');

    beginOmniboxSession();
    const r1 = await searchLibrary('type');
    const r2 = await searchLibrary('typescript');
    const r3 = await searchLibrary('guide 7');
    expect(r1).toHaveLength(5);
    expect(r2).toHaveLength(5);
    expect(r3[0]?.title).toBe('TypeScript Guide 7');
    // Only a single DB scan across all 3 keystrokes in the session.
    expect(projectsScanSpy).toHaveBeenCalledTimes(1);

    await savePage({ url: 'https://docs.example/new-hit', title: 'TypeScript BrandNew', ...BASE_META });
    invalidateOmniboxCache();
    const r4 = await searchLibrary('brandnew');
    expect(r4[0]?.title).toBe('TypeScript BrandNew');
    expect(projectsScanSpy).toHaveBeenCalledTimes(2);
    endOmniboxSession();
  });
});
