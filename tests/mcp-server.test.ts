import 'fake-indexeddb/auto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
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
  MCP_RESOURCES,
  MCP_TOOLS,
} from '../mcp/protocol.mjs';
import {
  AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID,
  AI_PRIVATE_PROJECTS_HANDLE_ID,
  setPrivateBookmarkFolder,
  setPrivateProject,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  appendItemNoteAnchor,
  archiveSavedPages,
  createBoardGroup,
  createProject,
  logDiagnostic,
  saveAiSecret,
  savePage,
  savePageWithNote,
  saveRemoteSyncSecret,
  setSavedPageReadState,
  setSavedPagesDashboard,
  trackScroll,
  trashSavedPage,
} from '../src/core/db/library';
import { SUPPORTED_LANGUAGES, type Language } from '../src/core/db/types';
import {
  AI_KNOWLEDGE_FORMAT,
  AI_KNOWLEDGE_SCHEMA_VERSION,
  exportAiKnowledgeSnapshot,
  getAiKnowledgePrivacySummary,
} from '../src/core/sync/ai-knowledge-export';
import { mergeIntoLocalBookmarksStore, removeFromLocalBookmarksStore } from '../src/core/sync/bookmark-store';
import {
  buildMcpClientConfigJson,
  GITHUB_MCP_README_URL,
  GITHUB_SKILL_PAGE_URL,
  GITHUB_SKILL_RAW_URL,
  SettingsMcpCard,
  SKILL_DOWNLOAD_FILENAME,
} from '../src/ui/settings-mcp';
import { settingsMcpMessages } from '../src/ui/settings-mcp-messages';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dotmark-mcp-test-'));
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

function createMockBookmarkTree(): chrome.bookmarks.BookmarkTreeNode[] {
  return [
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
            {
              id: 'f-eng',
              parentId: '1',
              title: 'Engineering',
              syncing: false,
              children: [
                {
                  id: 'bm-node-public-1',
                  parentId: 'f-eng',
                  title: 'TypeScript Handbook',
                  url: 'https://www.typescriptlang.org/docs/handbook/',
                  dateAdded: 1_700_000_000_000,
                  syncing: false,
                },
              ],
            },
            {
              id: 'f-private-root',
              parentId: '1',
              title: 'Private Vault',
              syncing: false,
              children: [
                {
                  id: 'bm-node-secret-direct',
                  parentId: 'f-private-root',
                  title: 'Secret Bank Portal',
                  url: 'https://bank.secret.example/login',
                  dateAdded: 1_700_000_001_000,
                  syncing: false,
                },
                {
                  id: 'f-private-nested',
                  parentId: 'f-private-root',
                  title: 'Tax Docs',
                  syncing: false,
                  children: [
                    {
                      id: 'f-private-leaf',
                      parentId: 'f-private-nested',
                      title: '2026',
                      syncing: false,
                      children: [
                        {
                          id: 'bm-node-secret-deep',
                          parentId: 'f-private-leaf',
                          title: '2026 Tax Return PDF',
                          url: 'https://irs.secret.example/return-2026',
                          dateAdded: 1_700_000_002_000,
                          syncing: false,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          id: '2',
          parentId: '0',
          title: 'Other Bookmarks',
          folderType: 'other',
          syncing: false,
          children: [
            {
              id: 'bm-node-public-other',
              parentId: '2',
              title: 'MDN Web Docs',
              url: 'https://developer.mozilla.org/en-US/',
              dateAdded: 1_700_000_003_000,
              syncing: false,
            },
          ],
        },
      ],
    },
  ];
}

function createBookmarksApiMock(tree = createMockBookmarkTree()): typeof chrome.bookmarks {
  return {
    getTree: vi.fn(async () => structuredClone(tree)),
  } as unknown as typeof chrome.bookmarks;
}

describe('Layer 1: exportAiKnowledgeSnapshot privacy wall', () => {
  it('strictly strips private boards, groups, items, notes, highlights, nested private bookmark folders, soft-deleted rows, scrollY, and localSecrets', async () => {
    const publicBoard = await createProject('Frontend Architecture', 'Web platform notes');
    const privateBoard = await createProject('Private Finances', 'Confidential banking');
    await setPrivateProject(privateBoard.id, true);

    const publicGroup = await createBoardGroup(publicBoard.id, 'React Internals');
    const privateGroup = await createBoardGroup(privateBoard.id, 'Confidential Taxes');

    const { item: publicPage } = await savePageWithNote(
      {
        url: 'https://react.dev/learn/render-and-commit',
        title: 'Render and Commit',
        summary: 'How React renders and commits UI updates',
        siteName: 'react.dev',
        coverUrl: 'https://react.dev/og.png',
        faviconUrl: 'https://react.dev/favicon.ico',
      },
      {
        handwrittenMd: 'Key insight: rendering is pure, commit touches DOM.',
        displayMode: 'text',
      },
      publicBoard.id,
    );
    await appendItemNoteAnchor(publicPage.id, {
      blockId: 'B12',
      point: 'Pure render phase',
      exactQuote: 'Rendering must always be a pure calculation.',
      textFragmentUrl: 'https://react.dev/learn/render-and-commit#:~:text=Rendering%20must%20always',
      heading: 'Step 2: React renders your components',
    });
    await db.notes.where('itemId').equals(publicPage.id).modify({ aiSummaryMd: 'Three-step lifecycle: trigger, render, commit.' });
    await db.items.update(publicPage.id, { groupId: publicGroup.id });
    await setSavedPageReadState(publicPage.id, 'reading');
    await setSavedPagesDashboard([publicPage.id], true);
    await trackScroll(publicPage.id, publicPage.url, 1842);

    const unsortedPage = await savePage(
      {
        url: 'https://web.dev/articles/inp',
        title: 'Interaction to Next Paint',
        summary: 'Core Web Vitals responsiveness metric',
        siteName: 'web.dev',
        coverUrl: '',
        faviconUrl: '',
      },
      null,
    );

    const trashedPublic = await savePage(
      {
        url: 'https://deleted.example/old',
        title: 'Deleted Draft Article',
        summary: 'Should never appear after soft-delete',
        siteName: 'deleted.example',
        coverUrl: '',
        faviconUrl: '',
      },
      publicBoard.id,
    );
    await trashSavedPage(trashedPublic.id);

    // Private active page + note + highlight
    const { item: privatePage } = await savePageWithNote(
      {
        url: 'https://private-bank.example/accounts',
        title: 'Secret Account Balances',
        summary: 'Top secret salary and accounts',
        siteName: 'private-bank.example',
        coverUrl: '',
        faviconUrl: '',
      },
      {
        handwrittenMd: 'PIN code reminder: SUPER_SECRET_NOTE_TOKEN_999',
        displayMode: 'text',
      },
      privateBoard.id,
    );
    await appendItemNoteAnchor(privatePage.id, {
      blockId: 'B1',
      point: 'Private Routing',
      exactQuote: 'SECRET_ROUTING_NUMBER_123456',
      textFragmentUrl: 'https://private-bank.example/accounts#:~:text=SECRET_ROUTING',
    });
    await db.notes.where('itemId').equals(privatePage.id).modify({ aiSummaryMd: 'Confidential balance summary' });
    await db.items.update(privatePage.id, { groupId: privateGroup.id });

    // Private archived page (archived items retain projectId -> must ALSO be stripped!)
    const privateArchived = await savePage(
      {
        url: 'https://private-bank.example/archived-2025',
        title: 'Archived Secret Statement 2025',
        summary: 'Should still be excluded even when archived',
        siteName: 'private-bank.example',
        coverUrl: '',
        faviconUrl: '',
      },
      privateBoard.id,
    );
    await archiveSavedPages([privateArchived.id]);

    // Seed localSecrets & diagnostics (MUST NEVER leak)
    await saveAiSecret({
      provider: 'openai',
      apiKey: 'sk-ULTRA-SECRET-AI-KEY-XYZ',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    await saveRemoteSyncSecret({
      id: 'sync-webdav',
      endpoint: 'https://dav.example/remote',
      username: 'alice',
      password: 'ULTRA_SECRET_DAV_PASSWORD',
      remoteDir: 'DotMark',
      e2eePassphrase: 'ULTRA_SECRET_E2EE_PASSPHRASE',
    });
    await logDiagnostic('settings', 'save-failed');

    // Seed LocalBookmarksStore + Privacy Mode bookmark folder (with deeply nested subfolders)
    await setPrivateBookmarkFolder('f-private-root', true);
    await mergeIntoLocalBookmarksStore([
      {
        title: 'TypeScript Handbook',
        url: 'https://www.typescriptlang.org/docs/handbook/',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Engineering'],
        chromeBookmarkId: 'bm-node-public-1',
      },
      {
        title: 'Secret Bank Portal',
        url: 'https://bank.secret.example/login',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Private Vault'],
        chromeBookmarkId: 'bm-node-secret-direct',
      },
      {
        title: '2026 Tax Return PDF',
        url: 'https://irs.secret.example/return-2026',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Private Vault', 'Tax Docs', '2026'],
        chromeBookmarkId: 'bm-node-secret-deep',
      },
      {
        // Even WITHOUT chromeBookmarkId (e.g. synced from another device), path prefix MUST catch it!
        title: 'Cross-Device Secret Tax Draft',
        url: 'https://tax-draft.secret.example/2026',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Private Vault', 'Tax Docs'],
      },
      {
        title: 'MDN Web Docs',
        url: 'https://developer.mozilla.org/en-US/',
        rootFolder: 'other',
        folderPath: [],
        chromeBookmarkId: 'bm-node-public-other',
      },
      {
        title: 'Deleted Bookmark Tombstone',
        url: 'https://deleted-bm.example/gone',
        rootFolder: 'other',
        folderPath: [],
      },
    ]);
    const deletedBm = (await db.localHandles.get('local-bookmarks-store'))?.value;
    const parsedStore = JSON.parse(String(deletedBm)) as { bookmarks: Array<{ id: string; url: string }> };
    const toDelete = parsedStore.bookmarks.find(b => b.url.includes('deleted-bm.example'))!;
    await removeFromLocalBookmarksStore(toDelete.id);

    const bookmarksApi = createBookmarksApiMock();
    const snapshot = await exportAiKnowledgeSnapshot({ bookmarksApi, now: 1_750_000_000_000 });
    const serialized = JSON.stringify(snapshot);

    // Schema & counts
    expect(snapshot.format).toBe(AI_KNOWLEDGE_FORMAT);
    expect(snapshot.schemaVersion).toBe(AI_KNOWLEDGE_SCHEMA_VERSION);
    expect(snapshot.privacyFiltered).toBe(true);
    expect(snapshot.excludedPrivateBoardsCount).toBe(1);
    expect(snapshot.excludedPrivateBookmarkFoldersCount).toBe(1);
    expect(snapshot.bookmarksOmittedForPrivacy).toBeUndefined();

    // Public entities included
    expect(snapshot.projects.map(p => p.name)).toEqual(['Frontend Architecture']);
    expect(snapshot.groups.map(g => g.name)).toEqual(['React Internals']);
    expect(snapshot.items.map(i => i.id).sort()).toEqual([publicPage.id, unsortedPage.id].sort());
    expect(snapshot.notes).toHaveLength(1);
    expect(snapshot.notes[0]?.anchors).toHaveLength(1);
    expect(snapshot.bookmarks.map(b => b.title).sort()).toEqual(['MDN Web Docs', 'TypeScript Handbook']);
    expect(snapshot.stats).toEqual({
      projectCount: 1,
      groupCount: 1,
      itemCount: 2,
      noteCount: 1,
      highlightCount: 1,
      bookmarkCount: 2,
    });

    // ZERO private / deleted / sensitive leakage anywhere in serialized output
    const forbiddenTokens = [
      'Private Finances',
      privateBoard.id,
      'Confidential Taxes',
      privateGroup.id,
      'Secret Account Balances',
      'private-bank.example',
      'SUPER_SECRET_NOTE_TOKEN_999',
      'SECRET_ROUTING_NUMBER_123456',
      'Archived Secret Statement 2025',
      'Deleted Draft Article',
      'deleted.example',
      'Private Vault',
      'Tax Docs',
      'Secret Bank Portal',
      'bank.secret.example',
      '2026 Tax Return PDF',
      'irs.secret.example',
      'Cross-Device Secret Tax Draft',
      'tax-draft.secret.example',
      'Deleted Bookmark Tombstone',
      'deleted-bm.example',
      'sk-ULTRA-SECRET-AI-KEY-XYZ',
      'ULTRA_SECRET_DAV_PASSWORD',
      'ULTRA_SECRET_E2EE_PASSPHRASE',
      'scrollY',
      '1842',
      'chromeBookmarkId',
      'bm-node-public-1',
      'bm-node-secret-direct',
      'localSecrets',
      'localHandles',
      'diagnostics',
    ];
    for (const token of forbiddenTokens) {
      expect(serialized, `Leaked forbidden token: ${token}`).not.toContain(token);
    }
  });

  it('fails closed for bookmarks when private bookmark folders exist but chrome.bookmarks cannot be accessed', async () => {
    await setPrivateBookmarkFolder('f-private-root', true);
    await mergeIntoLocalBookmarksStore([
      {
        title: 'Secret Bank Portal',
        url: 'https://bank.secret.example/login',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Private Vault'],
      },
      {
        title: 'Public Docs',
        url: 'https://public.example/docs',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Docs'],
      },
    ]);

    // No chrome.bookmarks stubbed -> must fail closed and omit all bookmarks rather than risking a leak!
    const snapshot = await exportAiKnowledgeSnapshot();
    expect(snapshot.bookmarks).toEqual([]);
    expect(snapshot.bookmarksOmittedForPrivacy).toBe(true);
    expect(snapshot.excludedPrivateBookmarkFoldersCount).toBe(1);
    expect(JSON.stringify(snapshot)).not.toContain('bank.secret.example');
    expect(JSON.stringify(snapshot)).not.toContain('Private Vault');
  });

  it('falls back to live non-private browser bookmarks when LocalBookmarksStore is empty without leaking chromeBookmarkId', async () => {
    await setPrivateBookmarkFolder('f-private-root', true);
    const bookmarksApi = createBookmarksApiMock();
    const snapshot = await exportAiKnowledgeSnapshot({ bookmarksApi });
    expect(snapshot.bookmarks.map(b => b.title).sort()).toEqual(['MDN Web Docs', 'TypeScript Handbook']);
    expect(snapshot.excludedPrivateBookmarkFoldersCount).toBe(1);
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('Secret Bank Portal');
    expect(serialized).not.toContain('2026 Tax Return PDF');
    expect(serialized).not.toContain('bm-node-public-1');
  });

  it('reports accurate privacy exclusion summary counts for Settings UI', async () => {
    const p1 = await createProject('Public Board');
    const p2 = await createProject('Secret Board 1');
    const p3 = await createProject('Secret Board 2');
    await setPrivateProject(p2.id, true);
    await setPrivateProject(p3.id, true);
    await setPrivateBookmarkFolder('f-private-root', true);

    expect(p1.id).toBeTruthy();
    const summary = await getAiKnowledgePrivacySummary(createBookmarksApiMock());
    expect(summary).toEqual({
      excludedPrivateBoardsCount: 2,
      excludedPrivateBookmarkFoldersCount: 1,
    });
  });

  it('aborts export (fails closed) when reading private project or private bookmark folder lists from IndexedDB fails', async () => {
    const privateBoard = await createProject('Confidential Board');
    await setPrivateProject(privateBoard.id, true);
    await savePage({
      url: 'https://confidential.example/secret',
      title: 'Must Not Leak On DB Error',
      summary: '',
      siteName: 'confidential.example',
      coverUrl: '',
      faviconUrl: '',
    }, privateBoard.id);

    const originalGet = db.localHandles.get.bind(db.localHandles);

    // 1. Failure reading ai-private-projects must abort export instead of failing open.
    const spyProjects = vi.spyOn(db.localHandles, 'get').mockImplementation(((key: string) => {
      if (key === AI_PRIVATE_PROJECTS_HANDLE_ID) return Promise.reject(new Error('IDB_READ_FAILED'));
      return originalGet(key);
    }) as typeof db.localHandles.get);
    await expect(exportAiKnowledgeSnapshot({ bookmarksApi: createBookmarksApiMock() })).rejects.toThrow('IDB_READ_FAILED');
    spyProjects.mockRestore();

    // 2. Failure reading ai-private-bookmark-folders must abort export instead of failing open.
    const spyFolders = vi.spyOn(db.localHandles, 'get').mockImplementation(((key: string) => {
      if (key === AI_PRIVATE_BOOKMARK_FOLDERS_HANDLE_ID) return Promise.reject(new Error('IDB_BM_PRIV_FAILED'));
      return originalGet(key);
    }) as typeof db.localHandles.get);
    await expect(exportAiKnowledgeSnapshot({ bookmarksApi: createBookmarksApiMock() })).rejects.toThrow('IDB_BM_PRIV_FAILED');
    spyFolders.mockRestore();
  });

  it('prefers live browser tree over stale localBookmarksStore when private folders were renamed or deleted in Chrome, and fails closed when getTree() throws even if getSubTree() exists', async () => {
    await setPrivateBookmarkFolder('f-private-root', true);
    await setPrivateBookmarkFolder('f-deleted-private', true);

    // Local store still holds stale folder paths from before rename/delete in Chrome (and without chromeBookmarkId).
    await mergeIntoLocalBookmarksStore([
      {
        title: 'Stale Renamed Private Bookmark',
        url: 'https://renamed-secret.example/vault',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Old Private Name'],
      },
      {
        title: 'Stale Deleted Private Folder Bookmark',
        url: 'https://deleted-secret.example/archive',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Deleted Private Folder'],
      },
      {
        title: 'TypeScript Handbook',
        url: 'https://www.typescriptlang.org/docs/handbook/',
        rootFolder: 'bookmarks-bar',
        folderPath: ['Engineering'],
      },
    ]);

    // 1. In Chrome, f-private-root was renamed to 'Renamed Vault' and f-deleted-private was deleted.
    const renamedTree = createMockBookmarkTree();
    const renamedPrivFolder = renamedTree[0]!.children![0]!.children![1]!;
    renamedPrivFolder.title = 'Renamed Vault';
    const renamedApi = createBookmarksApiMock(renamedTree);

    const snapshot = await exportAiKnowledgeSnapshot({ bookmarksApi: renamedApi });
    const serialized = JSON.stringify(snapshot);
    expect(snapshot.bookmarks.map(b => b.title).sort()).toEqual(['MDN Web Docs', 'TypeScript Handbook']);
    expect(snapshot.bookmarksOmittedForPrivacy).toBeUndefined();
    expect(snapshot.excludedPrivateBookmarkFoldersCount).toBe(1);
    expect(serialized).not.toContain('Stale Renamed Private Bookmark');
    expect(serialized).not.toContain('renamed-secret.example');
    expect(serialized).not.toContain('Stale Deleted Private Folder Bookmark');
    expect(serialized).not.toContain('deleted-secret.example');
    expect(serialized).not.toContain('Secret Bank Portal');
    expect(serialized).not.toContain('2026 Tax Return PDF');

    // 2. When getTree() fails while private folders exist, NEVER fall back to getSubTree() (which would leak unmapped local store entries).
    const brokenGetTreeApi = {
      getTree: vi.fn(async () => { throw new Error('BOOKMARK_TREE_FAILED'); }),
      getSubTree: vi.fn(async () => [renamedPrivFolder]),
    } as unknown as typeof chrome.bookmarks;

    const failClosedSnapshot = await exportAiKnowledgeSnapshot({ bookmarksApi: brokenGetTreeApi });
    expect(failClosedSnapshot.bookmarks).toEqual([]);
    expect(failClosedSnapshot.bookmarksOmittedForPrivacy).toBe(true);
    expect(failClosedSnapshot.excludedPrivateBookmarkFoldersCount).toBe(2);
    expect(JSON.stringify(failClosedSnapshot)).not.toContain('renamed-secret.example');
    expect(JSON.stringify(failClosedSnapshot)).not.toContain('deleted-secret.example');
    expect(JSON.stringify(failClosedSnapshot)).not.toContain('TypeScript Handbook');
  });
});

describe('Layer 2: mcp/knowledge-store.mjs defense-in-depth & multi-source loaders', () => {
  it('enforces runtime privacy filtering across isPrivate flags, excludeBoards, excludeFolders, soft-deletes, and local-only fields while preserving normal visibility:"private" boards', () => {
    const raw = {
      format: 'dotmark-export',
      version: 3,
      exportedAt: '2026-12-25T00:00:00.000Z',
      projects: [
        { id: 'p-normal', name: 'Systems Design', visibility: 'private', pinned: true, sortOrder: 0, archivedAt: null, deletedAt: null, createdAt: 10, updatedAt: 20 },
        { id: 'p-flag-priv', name: 'Flagged Private', isPrivate: true, archivedAt: null, deletedAt: null, createdAt: 10, updatedAt: 20 },
        { id: 'p-env-priv', name: 'Personal Medical', visibility: 'private', archivedAt: null, deletedAt: null, createdAt: 10, updatedAt: 20 },
        { id: 'p-deleted', name: 'Deleted Board', archivedAt: null, deletedAt: 99, createdAt: 10, updatedAt: 20 },
      ],
      boardGroups: [
        { id: 'g-normal', projectId: 'p-normal', name: 'Distributed DBs', sortOrder: 0, collapsed: false, deletedAt: null, createdAt: 10, updatedAt: 20 },
        { id: 'g-priv', projectId: 'p-env-priv', name: 'Lab Results', sortOrder: 0, collapsed: false, deletedAt: null, createdAt: 10, updatedAt: 20 },
      ],
      items: [
        {
          id: 'i-normal',
          url: 'https://raft.github.io/',
          title: 'The Raft Consensus Algorithm',
          summary: 'Understandable distributed consensus',
          siteName: 'raft.github.io',
          projectId: 'p-normal',
          groupId: 'g-normal',
          inDashboard: true,
          readState: 'read',
          readAt: 500,
          scrollY: 9999,
          aiSuggestion: { summary: 'internal' },
          fieldClock: { title: '00001:0000:dev' },
          savedAt: 100,
          archivedAt: null,
          deletedAt: null,
        },
        {
          id: 'i-priv-flag',
          url: 'https://secret1.example/a',
          title: 'Flagged Private Item',
          projectId: 'p-flag-priv',
          savedAt: 101,
          archivedAt: null,
          deletedAt: null,
        },
        {
          id: 'i-priv-env',
          url: 'https://medical.example/records',
          title: 'Medical Records',
          projectId: 'p-env-priv',
          savedAt: 102,
          archivedAt: null,
          deletedAt: null,
        },
        {
          id: 'i-item-priv',
          url: 'https://secret2.example/b',
          title: 'Directly Private Item',
          projectId: 'p-normal',
          privacyMode: true,
          savedAt: 103,
          archivedAt: null,
          deletedAt: null,
        },
        {
          id: 'i-deleted',
          url: 'https://deleted.example/c',
          title: 'Trashed Item',
          projectId: 'p-normal',
          savedAt: 104,
          archivedAt: null,
          deletedAt: 200,
        },
        {
          id: 'i-xss',
          url: 'javascript:alert(1)',
          title: 'Bad URL',
          projectId: 'p-normal',
          savedAt: 105,
          archivedAt: null,
          deletedAt: null,
        },
      ],
      notes: [
        {
          id: 'n-normal',
          itemId: 'i-normal',
          sourceUrl: 'https://raft.github.io/',
          handwrittenMd: 'Leader election uses randomized timeouts.',
          aiSummaryMd: 'Consensus via leader + replicated log.',
          anchors: [
            {
              blockId: 'B4',
              point: 'Leader election',
              exactQuote: 'Raft uses randomized election timeouts to resolve split votes.',
              textFragmentUrl: 'https://raft.github.io/#:~:text=randomized%20election%20timeouts',
              heading: 'Leader Election',
            },
          ],
          conflictCopyMd: 'local-only-conflict',
          createdAt: 100,
          updatedAt: 300,
          deletedAt: null,
        },
        {
          id: 'n-priv',
          itemId: 'i-priv-env',
          sourceUrl: 'https://medical.example/records',
          handwrittenMd: 'PRIVATE_MEDICAL_NOTE_BODY',
          aiSummaryMd: '',
          anchors: [],
          createdAt: 102,
          updatedAt: 302,
          deletedAt: null,
        },
      ],
      bookmarks: [
        {
          id: 'b-pub',
          title: 'PostgreSQL Docs',
          url: 'https://www.postgresql.org/docs/',
          rootFolder: 'bookmarks-bar',
          folderPath: ['Databases', 'SQL'],
          chromeBookmarkId: 'chrome-id-77',
          addedAt: 10,
          updatedAt: 20,
          deletedAt: null,
        },
        {
          id: 'b-priv-nested',
          title: 'Private Wallet',
          url: 'https://wallet.secret.example/',
          rootFolder: 'bookmarks-bar',
          folderPath: ['Personal', 'SecretFolder', 'Crypto'],
          addedAt: 11,
          updatedAt: 21,
          deletedAt: null,
        },
        {
          id: 'b-priv-prefix',
          title: 'Confidential HR',
          url: 'https://hr.secret.example/',
          rootFolder: 'other',
          folderPath: ['Work', 'Confidential', 'Salaries'],
          addedAt: 12,
          updatedAt: 22,
          deletedAt: null,
        },
        {
          id: 'b-deleted',
          title: 'Old Deleted Bookmark',
          url: 'https://old.example/',
          rootFolder: 'other',
          folderPath: ['Docs'],
          addedAt: 13,
          updatedAt: 23,
          deletedAt: 50,
        },
      ],
      localSecrets: [{ id: 'ai', apiKey: 'sk-LEAKED' }],
      localHandles: [{ id: 'device-id', value: 'dev-123' }],
    };

    const sanitized = sanitizeKnowledgeData(raw, {
      excludeBoards: ['personal medical'],
      excludeFolders: ['SecretFolder', 'Work/Confidential'],
    });
    const serialized = JSON.stringify(sanitized);

    expect(sanitized.projects.map(p => p.id)).toEqual(['p-normal']);
    expect(sanitized.groups.map(g => g.id)).toEqual(['g-normal']);
    expect(sanitized.items.map(i => i.id)).toEqual(['i-normal']);
    expect(sanitized.notes.map(n => n.id)).toEqual(['n-normal']);
    expect(sanitized.bookmarks.map(b => b.id)).toEqual(['b-pub']);

    for (const forbidden of [
      'Flagged Private',
      'Personal Medical',
      'Lab Results',
      'Medical Records',
      'PRIVATE_MEDICAL_NOTE_BODY',
      'Directly Private Item',
      'Trashed Item',
      'javascript:alert',
      'Private Wallet',
      'Confidential HR',
      'Old Deleted Bookmark',
      'scrollY',
      '9999',
      'chromeBookmarkId',
      'chrome-id-77',
      'sk-LEAKED',
      'localSecrets',
      'localHandles',
      'conflictCopyMd',
    ]) {
      expect(serialized, `Unexpected leak: ${forbidden}`).not.toContain(forbidden);
    }

    // Query API checks + neutral not-found on excluded private item
    const store = createKnowledgeStore(sanitized);
    const overview = store.getOverview() as { counts: Record<string, number>; boards: Array<{ name: string }> };
    expect(overview.counts.boards).toBe(1);
    expect(overview.counts.pages).toBe(1);
    expect(overview.counts.highlights).toBe(1);
    expect(overview.counts.bookmarks).toBe(1);
    expect(overview.boards.map(b => b.name)).toEqual(['Systems Design']);

    const searchByNote = store.searchPages({ query: 'randomized timeouts', hasNote: true }) as { total: number; items: Array<{ id: string }> };
    expect(searchByNote.total).toBe(1);
    expect(searchByNote.items[0]?.id).toBe('i-normal');

    const privateDetail = store.getPageDetail({ id: 'i-priv-env' }) as { found: boolean; error?: string };
    expect(privateDetail.found).toBe(false);
    expect(privateDetail.error).not.toContain('Personal Medical');

    const publicDetail = store.getPageDetail({ url: 'https://raft.github.io' }) as { found: boolean; page?: { note?: { highlights: unknown[] } } };
    expect(publicDetail.found).toBe(true);
    expect(publicDetail.page?.note?.highlights).toHaveLength(1);

    const highlights = store.listHighlights({ query: 'split votes' }) as { total: number; items: Array<{ exactQuote: string }> };
    expect(highlights.total).toBe(1);
    expect(highlights.items[0]?.exactQuote).toContain('randomized election timeouts');

    const bmSearch = store.searchBookmarks({ folder: 'Databases' }) as { total: number; bookmarks: Array<{ title: string }> };
    expect(bmSearch.total).toBe(1);
    expect(bmSearch.bookmarks[0]?.title).toBe('PostgreSQL Docs');
  });

  it('loads Obsidian Vault directories (state + markdown is_private exclusion AND legacy markdown-only vault) and rejects E2EE files', async () => {
    // 1. Legacy Markdown-only Obsidian Vault with frontmatter is_private: true
    const legacyVault = await makeTempDir();
    await mkdir(path.join(legacyVault, 'DotMark', 'Engineering'), { recursive: true });
    await mkdir(path.join(legacyVault, 'DotMark', 'SecretBoard'), { recursive: true });
    await writeFile(path.join(legacyVault, 'DotMark', 'Index.md'), '---\ndotmark_index: true\n---\n# DotMark\n');
    await writeFile(
      path.join(legacyVault, 'DotMark', 'Engineering', 'SQLite-WAL.md'),
      [
        '---',
        'dotmark_id: "item-wal"',
        'url: "https://sqlite.org/wal.html"',
        'title: "Write-Ahead Logging"',
        'summary: "SQLite WAL concurrency"',
        'site_name: "sqlite.org"',
        'read_state: reading',
        'saved_at: 2026-12-01',
        '---',
        '',
        '<!-- dotmark:start -->',
        '# Write-Ahead Logging',
        '',
        '## Note',
        '',
        'Readers do not block writers in WAL mode.',
        '<!-- dotmark:note:end -->',
        '',
        '## Highlights',
        '',
        '- [Concurrent readers ↗](https://sqlite.org/wal.html#:~:text=WAL%20provides%20more%20concurrency) — _Overview_',
        '<!-- dotmark:end -->',
      ].join('\n'),
    );
    await writeFile(
      path.join(legacyVault, 'DotMark', 'Engineering', 'Private-Note.md'),
      [
        '---',
        'dotmark_id: "item-fm-priv"',
        'is_private: true',
        'url: "https://secret.example/fm"',
        'title: "Frontmatter Private Page"',
        '---',
        '',
        '<!-- dotmark:start -->',
        '## Note',
        '',
        'NEVER_EXPOSE_FM_PRIVATE',
        '<!-- dotmark:note:end -->',
        '<!-- dotmark:end -->',
      ].join('\n'),
    );
    await writeFile(
      path.join(legacyVault, 'DotMark', 'SecretBoard', 'Excluded.md'),
      [
        '---',
        'dotmark_id: "item-board-priv"',
        'url: "https://secret.example/board"',
        'title: "Excluded Board Page"',
        '---',
        '',
        '<!-- dotmark:start -->',
        '# Excluded',
        '<!-- dotmark:end -->',
      ].join('\n'),
    );

    const loadedVault = await loadKnowledgeSource(legacyVault, { excludeBoards: ['SecretBoard'] });
    expect(loadedVault.items.map(i => i.id)).toEqual(['item-wal']);
    expect(loadedVault.notes[0]?.handwrittenMd).toContain('Readers do not block writers');
    expect(loadedVault.notes[0]?.anchors).toHaveLength(1);
    expect(JSON.stringify(loadedVault)).not.toContain('NEVER_EXPOSE_FM_PRIVATE');
    expect(JSON.stringify(loadedVault)).not.toContain('Excluded Board Page');

    // 2. Remote sync directory with both board & bookmarks state
    const remoteDir = await makeTempDir();
    await writeFile(
      path.join(remoteDir, 'dotmark-board-state.json'),
      JSON.stringify({
        format: 'dotmark-board-state',
        schemaVersion: 1,
        updatedAt: 1_750_000_000_000,
        projects: [{ id: 'p1', name: 'AI Research', deletedAt: null, archivedAt: null }],
        items: [{ id: 'i1', url: 'https://arxiv.org/abs/1706.03762', title: 'Attention Is All You Need', projectId: 'p1', deletedAt: null, archivedAt: null }],
        notes: [],
      }),
    );
    await writeFile(
      path.join(remoteDir, 'dotmark-bookmarks-state.json'),
      JSON.stringify({
        format: 'dotmark-bookmarks-state',
        schemaVersion: 1,
        store: {
          updatedAt: 1_750_000_000_000,
          bookmarks: [
            { id: 'b1', title: 'ArXiv', url: 'https://arxiv.org/', folderPath: ['Papers'], deletedAt: null },
          ],
        },
      }),
    );
    const loadedRemote = await loadKnowledgeSource(remoteDir);
    expect(loadedRemote.items).toHaveLength(1);
    expect(loadedRemote.bookmarks).toHaveLength(1);

    // 3. E2EE encrypted file must fail cleanly without reading secrets
    const e2eeFile = path.join(remoteDir, 'encrypted.json');
    await writeFile(e2eeFile, JSON.stringify({ format: 'dotmark-e2ee', version: 1, ciphertext: 'abc' }));
    await expect(loadKnowledgeSource(e2eeFile)).rejects.toThrow(/E2EE_UNSUPPORTED/);
  });
});

describe('Layer 2: mcp/protocol.mjs JSON-RPC 2.0 & stdio subprocess e2e', () => {
  it('handles initialize, notifications, ping, tools/list, tools/call, resources/list, resources/read, and both framing modes', async () => {
    const store = createKnowledgeStore(
      sanitizeKnowledgeData({
        format: 'dotmark-ai-knowledge',
        exportedAt: '2026-12-25T05:00:00.000Z',
        projects: [{ id: 'p1', name: 'Rust', description: 'Systems programming', pinned: true, sortOrder: 0, archivedAt: null, createdAt: 1, updatedAt: 2 }],
        groups: [{ id: 'g1', projectId: 'p1', name: 'Async', sortOrder: 0, collapsed: false, createdAt: 1, updatedAt: 2 }],
        items: [
          {
            id: 'i1',
            url: 'https://tokio.rs/tokio/tutorial',
            title: 'Tokio Tutorial',
            summary: 'Async Rust runtime guide',
            siteName: 'tokio.rs',
            projectId: 'p1',
            groupId: 'g1',
            readState: 'reading',
            savedAt: 100,
            updatedAt: 200,
            archivedAt: null,
          },
        ],
        notes: [
          {
            id: 'n1',
            itemId: 'i1',
            sourceUrl: 'https://tokio.rs/tokio/tutorial',
            handwrittenMd: 'Use spawn_blocking for CPU work.',
            aiSummaryMd: '',
            anchors: [
              {
                blockId: 'B2',
                point: 'Work-stealing scheduler',
                exactQuote: 'Tokio uses a multi-threaded work-stealing scheduler.',
                textFragmentUrl: 'https://tokio.rs/tokio/tutorial#:~:text=work-stealing',
              },
            ],
            createdAt: 100,
            updatedAt: 250,
          },
        ],
        bookmarks: [
          { id: 'b1', title: 'Rust Book', url: 'https://doc.rust-lang.org/book/', rootFolder: 'bookmarks-bar', folderPath: ['Rust'], addedAt: 50, updatedAt: 50 },
        ],
      }),
    );

    const handle = createMcpHandler({ getStore: async () => store });

    // initialize + version negotiation
    const initReply = (await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
    })) as { result: { protocolVersion: string; serverInfo: { name: string }; capabilities: Record<string, unknown> } };
    expect(initReply.result.protocolVersion).toBe('2024-11-05');
    expect(initReply.result.serverInfo.name).toBe('dotmark-mcp');
    expect(initReply.result.capabilities.tools).toBeDefined();
    expect(initReply.result.capabilities.resources).toBeDefined();

    // notifications/initialized produces no response
    expect(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();

    // ping
    expect(await handle({ jsonrpc: '2.0', id: 2, method: 'ping' })).toEqual({ jsonrpc: '2.0', id: 2, result: {} });

    // tools/list
    const toolsReply = (await handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' })) as {
      result: { tools: typeof MCP_TOOLS };
    };
    expect(toolsReply.result.tools.map(t => t.name)).toEqual([
      'dotmark_get_overview',
      'dotmark_list_boards',
      'dotmark_search_pages',
      'dotmark_get_page_detail',
      'dotmark_list_highlights',
      'dotmark_search_bookmarks',
    ]);
    expect(toolsReply.result.tools.every(t => t.annotations.readOnlyHint === true)).toBe(true);

    // tools/call across all 6 tools
    const callTool = async (name: string, args: Record<string, unknown> = {}) => {
      const reply = (await handle({
        jsonrpc: '2.0',
        id: name,
        method: 'tools/call',
        params: { name, arguments: args },
      })) as { result: { content: Array<{ text: string }>; structuredContent: Record<string, unknown>; isError?: boolean } };
      return reply.result;
    };

    expect((await callTool('dotmark_get_overview')).structuredContent).toMatchObject({
      privacyFiltered: true,
      counts: { boards: 1, pages: 1, highlights: 1, bookmarks: 1 },
    });
    expect((await callTool('dotmark_list_boards')).structuredContent).toMatchObject({
      boards: [expect.objectContaining({ name: 'Rust', groups: [expect.objectContaining({ name: 'Async', itemCount: 1 })] })],
    });
    expect((await callTool('dotmark_search_pages', { query: 'spawn_blocking' })).structuredContent).toMatchObject({
      total: 1,
      items: [expect.objectContaining({ id: 'i1', boardName: 'Rust', groupName: 'Async' })],
    });
    expect((await callTool('dotmark_get_page_detail', { id: 'i1' })).structuredContent).toMatchObject({
      found: true,
      page: expect.objectContaining({ title: 'Tokio Tutorial' }),
    });
    expect((await callTool('dotmark_list_highlights')).structuredContent).toMatchObject({
      total: 1,
      items: [expect.objectContaining({ kind: 'highlight', point: 'Work-stealing scheduler' })],
    });
    expect((await callTool('dotmark_search_bookmarks', { query: 'Rust' })).structuredContent).toMatchObject({
      total: 1,
      bookmarks: [expect.objectContaining({ title: 'Rust Book' })],
    });

    // Unknown tool & unknown method error codes
    expect(await handle({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'nope' } })).toMatchObject({
      error: { code: -32602 },
    });
    expect(await handle({ jsonrpc: '2.0', id: 10, method: 'unknown/method' })).toMatchObject({
      error: { code: -32601 },
    });

    // resources/list & resources/read
    const resList = (await handle({ jsonrpc: '2.0', id: 11, method: 'resources/list' })) as {
      result: { resources: typeof MCP_RESOURCES };
    };
    expect(resList.result.resources.map(r => r.uri)).toEqual([
      'dotmark://overview',
      'dotmark://boards',
      'dotmark://highlights',
    ]);

    const overviewRes = (await handle({
      jsonrpc: '2.0',
      id: 12,
      method: 'resources/read',
      params: { uri: 'dotmark://overview' },
    })) as { result: { contents: Array<{ mimeType: string; text: string }> } };
    expect(overviewRes.result.contents[0]?.mimeType).toBe('application/json');
    expect(JSON.parse(overviewRes.result.contents[0]!.text)).toMatchObject({ privacyFiltered: true });

    const highlightsRes = (await handle({
      jsonrpc: '2.0',
      id: 13,
      method: 'resources/read',
      params: { uri: 'dotmark://highlights' },
    })) as { result: { contents: Array<{ mimeType: string; text: string }> } };
    expect(highlightsRes.result.contents[0]?.mimeType).toBe('text/markdown');
    expect(highlightsRes.result.contents[0]?.text).toContain('Tokio uses a multi-threaded work-stealing scheduler.');

    expect(await handle({
      jsonrpc: '2.0',
      id: 14,
      method: 'resources/read',
      params: { uri: 'dotmark://does-not-exist' },
    })).toMatchObject({ error: { code: -32002 } });

    // Dual framing parser: JSONL + Content-Length + parse error
    const received: Array<{ msg: unknown; framing: string }> = [];
    const errors: unknown[] = [];
    const framer = createMessageFramer(
      (msg, framing) => received.push({ msg, framing }),
      err => errors.push(err),
    );
    framer.push(formatFramedMessage({ jsonrpc: '2.0', id: 1, method: 'ping' }, 'jsonl'));
    framer.push(formatFramedMessage({ jsonrpc: '2.0', id: 2, method: 'ping' }, 'content-length'));
    framer.push('{broken-json\n');
    expect(received).toEqual([
      { msg: { jsonrpc: '2.0', id: 1, method: 'ping' }, framing: 'jsonl' },
      { msg: { jsonrpc: '2.0', id: 2, method: 'ping' }, framing: 'content-length' },
    ]);
    expect(errors).toHaveLength(1);

    // Live provider returns actionable error when unconfigured
    const unconfiguredHandle = createMcpHandler(createLiveKnowledgeProvider({ dataPath: '' }));
    const errCall = (await unconfiguredHandle({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'dotmark_get_overview', arguments: {} },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(errCall.result.isError).toBe(true);
    expect(errCall.result.content[0]?.text).toContain('DATA_PATH_NOT_CONFIGURED');
  });

  it('spawns node mcp/dotmark-mcp-server.mjs over stdio and strictly filters private entries end-to-end', async () => {
    const dir = await makeTempDir();
    const dataFile = path.join(dir, 'dotmark-ai-knowledge.json');
    await writeFile(
      dataFile,
      JSON.stringify({
        format: 'dotmark-ai-knowledge',
        schemaVersion: 1,
        exportedAt: '2026-12-25T05:10:00.000Z',
        privacyFiltered: true,
        projects: [
          { id: 'p-pub', name: 'Design Systems', description: '', icon: 'folder', pinned: false, sortOrder: 0, archivedAt: null, createdAt: 1, updatedAt: 1 },
          { id: 'p-runtime-priv', name: 'Runtime Secret', description: '', icon: 'folder', pinned: false, sortOrder: 1, archivedAt: null, createdAt: 1, updatedAt: 1 },
        ],
        groups: [],
        items: [
          {
            id: 'i-pub',
            url: 'https://design.example/glass',
            canonicalKey: 'design.example/glass',
            title: 'Liquid Glass Guidelines',
            summary: 'Monochrome translucent surfaces',
            siteName: 'design.example',
            coverUrl: '',
            faviconUrl: '',
            projectId: 'p-pub',
            groupId: null,
            inDashboard: false,
            readState: 'unread',
            readAt: null,
            sortOrder: 0,
            savedAt: 100,
            archivedAt: null,
            createdAt: 100,
            updatedAt: 100,
          },
          {
            id: 'i-runtime-priv',
            url: 'https://secret.example/private-doc',
            canonicalKey: 'secret.example/private-doc',
            title: 'MUST_NOT_APPEAR_IN_STDIO',
            summary: 'Secret',
            siteName: 'secret.example',
            coverUrl: '',
            faviconUrl: '',
            projectId: 'p-runtime-priv',
            groupId: null,
            inDashboard: false,
            readState: 'unread',
            readAt: null,
            sortOrder: 1,
            savedAt: 101,
            archivedAt: null,
            createdAt: 101,
            updatedAt: 101,
          },
        ],
        notes: [],
        bookmarks: [
          { id: 'b-pub', title: 'CSS Spec', url: 'https://www.w3.org/TR/CSS/', canonicalKey: 'w3.org/tr/css', folderPath: ['Standards'], addedAt: 1, updatedAt: 1 },
          { id: 'b-priv', title: 'HIDDEN_BOOKMARK', url: 'https://hidden.example/', canonicalKey: 'hidden.example', folderPath: ['SecretFolder', 'Sub'], addedAt: 2, updatedAt: 2 },
        ],
      }),
    );

    const serverScript = path.resolve(process.cwd(), 'mcp/dotmark-mcp-server.mjs');
    const stdoutText = await new Promise<string>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [serverScript, '--data', dataFile, '--exclude-boards', 'Runtime Secret', '--exclude-folders', 'SecretFolder'],
        { stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += String(chunk); });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) reject(new Error(`Server exited with code ${code}: ${stderr}`));
        else resolve(stdout);
      });

      const requests = [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'e2e', version: '1.0' } } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dotmark_get_overview', arguments: {} } },
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'dotmark_search_bookmarks', arguments: {} } },
      ];
      child.stdin.end(requests.map(req => `${JSON.stringify(req)}\n`).join(''));
    });

    const lines = stdoutText.trim().split('\n').map(line => JSON.parse(line) as { id: number; result: Record<string, unknown> });
    expect(lines.map(l => l.id)).toEqual([1, 2, 3, 4]);
    expect(lines[0]?.result).toMatchObject({ protocolVersion: '2025-03-26', serverInfo: { name: 'dotmark-mcp' } });
    expect((lines[1]?.result.tools as Array<{ name: string }>).length).toBe(6);
    expect(lines[2]?.result.structuredContent).toMatchObject({
      counts: { boards: 1, pages: 1, bookmarks: 1 },
    });
    expect(lines[3]?.result.structuredContent).toMatchObject({
      total: 1,
      bookmarks: [expect.objectContaining({ title: 'CSS Spec' })],
    });
    expect(stdoutText).not.toContain('MUST_NOT_APPEAR_IN_STDIO');
    expect(stdoutText).not.toContain('Runtime Secret');
    expect(stdoutText).not.toContain('HIDDEN_BOOKMARK');
  });
});

describe('Settings UI: SettingsMcpCard & 5-language parity', () => {
  it('maintains complete 5-language parity across zh-CN, zh-TW, en, ja, and es', () => {
    const baseKeys = Object.keys(settingsMcpMessages.en).sort();
    for (const lang of SUPPORTED_LANGUAGES) {
      const table = settingsMcpMessages[lang as Language] as unknown as Record<string, unknown>;
      expect(Object.keys(table).sort()).toEqual(baseKeys);
      for (const key of baseKeys) {
        expect(typeof table[key]).toBe(typeof (settingsMcpMessages.en as unknown as Record<string, unknown>)[key]);
        if (typeof table[key] === 'string') {
          expect((table[key] as string).trim().length).toBeGreaterThan(0);
        }
      }
    }
    expect(settingsMcpMessages['zh-CN'].sectionTitle).toBe('MCP 服务');
    expect(settingsMcpMessages['zh-TW'].sectionTitle).toBe('MCP 服務');
    expect(settingsMcpMessages.en.sectionTitle).toBe('MCP Server');
    expect(settingsMcpMessages.ja.sectionTitle).toBe('MCP サーバー');
    expect(settingsMcpMessages.es.sectionTitle).toBe('Servidor MCP');
  });

  it('shows privacy badge counts, omits AI knowledge snapshot export, and copies ready-to-paste MCP JSON config', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel', clipboard: { writeText } });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const bookmarksApi = createBookmarksApiMock();
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn(async () => true) },
      bookmarks: bookmarksApi,
    });

    const pubBoard = await createProject('Engineering');
    const privBoard = await createProject('Private Diary');
    await setPrivateProject(privBoard.id, true);
    await setPrivateBookmarkFolder('f-private-root', true);
    await savePage({ url: 'https://eng.example/1', title: 'Public Engineering Doc', summary: '', siteName: 'eng.example', coverUrl: '', faviconUrl: '' }, pubBoard.id);
    await savePage({ url: 'https://diary.example/1', title: 'SECRET_DIARY_ENTRY', summary: '', siteName: 'diary.example', coverUrl: '', faviconUrl: '' }, privBoard.id);

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsMcpCard, { locale: 'en' })));
      await act(async () => {
        for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 10));
      });
      expect(document.querySelector('[data-testid="mcp-privacy-badge"]')?.textContent)
        .toContain('Excluding 1 private board · 1 private bookmark folder');
      // Rendered flat directly on Settings without collapse toggle or snapshot export card
      expect(document.querySelector('[data-testid="mcp-expand-toggle"]')).toBeNull();
      expect(document.querySelector('[data-testid="mcp-export-card"]')).toBeNull();
      expect(document.querySelector('[data-testid="mcp-export-button"]')).toBeNull();

      // Copy MCP config writes valid JSON to clipboard
      const copyBtn = document.querySelector<HTMLButtonElement>('[data-testid="mcp-copy-config-button"]')!;
      await act(async () => {
        copyBtn.click();
        await new Promise(resolve => setTimeout(resolve, 0));
      });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith(buildMcpClientConfigJson());
      const parsedConfig = JSON.parse(buildMcpClientConfigJson()) as {
        mcpServers: { dotmark: { command: string; args: string[]; env: { DOTMARK_DATA_PATH: string } } };
      };
      expect(parsedConfig.mcpServers.dotmark.command).toBe('node');
      expect(parsedConfig.mcpServers.dotmark.args[0]).toContain('dotmark-mcp-server.mjs');
      expect(parsedConfig.mcpServers.dotmark.env.DOTMARK_DATA_PATH).toContain('dotmark-ai-knowledge.json');

      // Toggle preview displays the JSON block
      expect(document.querySelector('[data-testid="mcp-config-preview"]')).toBeNull();
      const toggleBtn = document.querySelector<HTMLButtonElement>('[data-testid="mcp-toggle-config-button"]')!;
      await act(async () => toggleBtn.click());
      expect(document.querySelector('[data-testid="mcp-config-preview"]')?.textContent).toContain('dotmark-mcp-server.mjs');

      // Companion Agent Skill card links to GitHub & downloads SKILL.md from GitHub raw URL
      const githubSkillLink = document.querySelector<HTMLAnchorElement>('[data-testid="mcp-skill-github-link"]')!;
      expect(githubSkillLink.getAttribute('href')).toBe(GITHUB_SKILL_PAGE_URL);
      expect(githubSkillLink.getAttribute('target')).toBe('_blank');
      const readmeLink = document.querySelector<HTMLAnchorElement>('[data-testid="mcp-readme-link"]')!;
      expect(readmeLink.getAttribute('href')).toBe(GITHUB_MCP_README_URL);

      const sampleSkillMd = '---\nname: dotmark-knowledge\n---\n# DotMark Personal Knowledge Skill\n';
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        text: async () => sampleSkillMd,
      }));
      vi.stubGlobal('fetch', fetchMock);

      const downloads: Array<{ filename: string; blob: Blob }> = [];
      const blobUrls = new Map<string, Blob>();
      const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockImplementation((blob: Blob | MediaSource) => {
        const objectUrl = `blob:skill-${blobUrls.size + 1}`;
        blobUrls.set(objectUrl, blob as Blob);
        return objectUrl;
      });
      const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const origCreateElement = document.createElement.bind(document);
      vi.spyOn(document, 'createElement').mockImplementation(((tagName: string) => {
        const el = origCreateElement(tagName);
        if (tagName.toLowerCase() === 'a') {
          el.click = () => {
            const href = el.getAttribute('href') ?? (el as unknown as { href?: string }).href ?? '';
            const download = el.getAttribute('download') ?? (el as unknown as { download?: string }).download ?? '';
            const blob = blobUrls.get(href);
            if (blob) downloads.push({ filename: download, blob });
          };
        }
        return el;
      }) as typeof document.createElement);

      const downloadSkillBtn = document.querySelector<HTMLButtonElement>('[data-testid="mcp-download-skill-button"]')!;
      await act(async () => {
        downloadSkillBtn.click();
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      expect(fetchMock).toHaveBeenCalledWith(
        GITHUB_SKILL_RAW_URL,
        expect.objectContaining({
          cache: 'no-store',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
        }),
      );
      expect(downloads).toHaveLength(1);
      expect(downloads[0]?.filename).toBe(SKILL_DOWNLOAD_FILENAME);
      expect(await downloads[0]!.blob.text()).toBe(sampleSkillMd);
      expect(document.querySelector('[data-testid="mcp-skill-card"] [role="status"]')?.textContent)
        .toContain('Downloaded SKILL.md from GitHub');

      // Failed download surfaces alert without writing a file
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 503,
        text: async () => 'Service Unavailable',
      });
      await act(async () => {
        downloadSkillBtn.click();
        await new Promise(resolve => setTimeout(resolve, 10));
      });
      expect(downloads).toHaveLength(1);
      expect(document.querySelector('[data-testid="mcp-skill-card"] [role="alert"]')?.textContent)
        .toContain('Could not download SKILL.md from GitHub');
      expect(downloadSkillBtn.disabled).toBe(false);
      createObjectURL.mockRestore();
      revokeObjectURL.mockRestore();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
