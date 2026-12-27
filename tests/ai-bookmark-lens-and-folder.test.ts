import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearCachedBoardLens,
  clearCachedBookmarkLens,
  collectFolderScopeForAi,
  collectLooseRootBookmarksAndFolders,
  computeBoardLensFingerprint,
  computeBoardLensStructureFingerprint,
  generateBoardLensIncremental,
  generateBookmarkLens,
  generateBookmarkLensIncremental,
  getAiBookmarkLensConsent,
  getPrivateBookmarkFolderIds,
  isBookmarkFolderPrivate,
  isDisallowedAiFolderName,
  planBoardOrganization,
  planBookmarkOrganization,
  planSingleFolderBookmarkOrganization,
  saveCachedBookmarkLens,
  setAiBookmarkLensConsent,
  setPrivateBookmarkFolder,
  type AiBoardLensPlan,
  type AiConfig,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import { clearAiSecret } from '../src/core/db/library';
import { BoardAiBookmarkSidebar, BoardAiBookmarkView } from '../src/ui/ai-bookmark-lens-view';
import { collectEditableBookmarksForAi } from '../src/ui/ai-organize-modal';
import { BoardDirectoryMenu } from '../src/ui/board-directory-menu';
import { boardMessages } from '../src/ui/board-messages';
import { BoardContextBar } from '../src/ui/board-toolbar';
import {
  BookmarkFolderAiModal,
  undoBookmarkFolderOrganization,
} from '../src/ui/bookmark-folder-ai-modal';
import { BoardBookmarkSidebar } from '../src/ui/browser-bookmarks';
import { messages } from '../src/ui/messages';

const openAiConfig: AiConfig = {
  provider: 'openai',
  apiKey: 'sk-test-v79',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
};

function bmNode(node: Omit<chrome.bookmarks.BookmarkTreeNode, 'syncing'>): chrome.bookmarks.BookmarkTreeNode {
  return { syncing: false, ...node };
}

function setInputValue(window: { Event: typeof Event }, input: HTMLInputElement, text: string) {
  input.value = text;
  const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (input as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement; target: HTMLInputElement }) => void }>)[propsKey]
    : undefined;
  if (props?.onChange) props.onChange({ currentTarget: input, target: input });
  else input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', { language: 'zh-CN', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const DialogProto = (window as unknown as { HTMLDialogElement?: { prototype: Record<string, unknown> } }).HTMLDialogElement?.prototype
    ?? window.HTMLElement.prototype as unknown as Record<string, unknown>;
  DialogProto.showModal ??= function showModal(this: HTMLElement) { this.setAttribute('open', ''); };
  DialogProto.close ??= function close(this: HTMLElement) { this.removeAttribute('open'); };
  return { document, window, container: document.getElementById('root')! };
}

async function flushUi() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
}

afterEach(async () => {
  await Promise.all([
    db.settings.clear(), db.items.clear(), db.projects.clear(), db.boardGroups.clear(),
    db.notes.clear(), db.localHandles.clear(), db.localSecrets.clear(), db.diagnostics.clear(),
  ]);
  await clearCachedBoardLens();
  await clearCachedBookmarkLens();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Board & Bookmark AI Lens incremental caching', () => {
  it('hits Board Lens cache on updatedAt churn, prunes removed items with 0 LLM calls, and classifies only newly added items', async () => {
    const projects = [{ id: 'p-eng', name: 'Engineering' }];
    const initialItems = [
      { id: 'i-1', title: 'React Docs', url: 'https://react.dev', summary: '', projectId: null, readState: 'unread', updatedAt: 100 },
      { id: 'i-2', title: 'Design Tokens', url: 'https://design.dev', summary: '', projectId: null, readState: 'unread', updatedAt: 200 },
    ];
    const cached: AiBoardLensPlan = {
      scopeKey: 'ai-perspective',
      fingerprint: computeBoardLensFingerprint(initialItems, projects, 'zh-CN'),
      structureFingerprint: computeBoardLensStructureFingerprint(projects, 'zh-CN'),
      language: 'zh-CN',
      generatedAt: 1_700_000_000_000,
      existingAssignments: { 'i-1': 'p-eng' },
      existingGroupAssignments: {},
      virtualFolders: [{ id: 'ai-folder-1', name: '设计参考', reason: '', itemIds: ['i-2'] }],
      itemNotes: {},
    };

    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    // 1. Volatile updatedAt change (e.g. reading state changed) -> 0 LLM calls, instant cache hit.
    const churned = initialItems.map(item => ({ ...item, updatedAt: item.updatedAt + 9999 }));
    const hit = await generateBoardLensIncremental(openAiConfig, {
      scopeKey: 'ai-perspective', items: churned, projects, language: 'zh-CN',
    }, cached);
    expect(hit.fromCache).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    // 2. Removing an unsorted item -> pruned locally with 0 LLM calls.
    const pruned = await generateBoardLensIncremental(openAiConfig, {
      scopeKey: 'ai-perspective', items: [initialItems[0]!], projects, language: 'zh-CN',
    }, cached);
    expect(pruned.fromCache).toBe(true);
    expect(pruned.plan.existingAssignments).toEqual({ 'i-1': 'p-eng' });
    expect(pruned.plan.virtualFolders).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. Adding 1 new item -> calls LLM ONLY with the 1 new item and passes reusableFolders from cache.
    fetchMock.mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({ assignments: [{ itemId: 'I1', newFolderName: '设计参考' }] }),
        },
      }],
    }));
    const withNew = [
      ...initialItems,
      { id: 'i-3', title: 'Color Palette', url: 'https://palette.dev', summary: '', projectId: null, readState: 'unread', updatedAt: 300 },
    ];
    const incremental = await generateBoardLensIncremental(openAiConfig, {
      scopeKey: 'ai-perspective', items: withNew, projects, language: 'zh-CN',
    }, cached);
    expect(incremental.fromCache).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sentPayload = JSON.parse(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)).messages[1].content);
    expect(sentPayload.items).toHaveLength(1);
    expect(sentPayload.items[0].title).toBe('Color Palette');
    expect(sentPayload.reusableFolders).toEqual(['设计参考']);
    expect(incremental.plan.existingAssignments).toEqual({ 'i-1': 'p-eng' });
    expect(incremental.plan.virtualFolders).toEqual([
      expect.objectContaining({ name: '设计参考', itemIds: ['i-2', 'i-3'] }),
    ]);
  });

  it('collects loose root bookmarks from both Bookmarks Bar and Other Bookmarks and caches bookmark lens incrementally', async () => {
    const roots: chrome.bookmarks.BookmarkTreeNode[] = [
      bmNode({
        id: '1',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        children: [
          bmNode({ id: 'bm-bar-loose', parentId: '1', title: 'Vite', url: 'https://vite.dev' }),
          bmNode({
            id: 'f-dev',
            parentId: '1',
            title: '开发工具',
            children: [
              bmNode({ id: 'bm-in-folder', parentId: 'f-dev', title: 'GitHub', url: 'https://github.com' }),
            ],
          }),
        ],
      }),
      bmNode({
        id: '2',
        title: '其他书签',
        folderType: 'other',
        children: [
          bmNode({ id: 'bm-other-loose', parentId: '2', title: 'Figma Spec', url: 'https://figma.com/spec' }),
        ],
      }),
    ];

    const { looseBookmarks, existingFolders } = collectLooseRootBookmarksAndFolders(roots);
    expect(looseBookmarks.map(b => b.id)).toEqual(['bm-bar-loose', 'bm-other-loose']);
    expect(existingFolders).toEqual([{ id: 'f-dev', title: '开发工具', path: '开发工具' }]);

    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', folderId: 'F1' },
              { itemId: 'I2', newFolderName: '设计灵感' },
            ],
          }),
        },
      }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const first = await generateBookmarkLensIncremental(openAiConfig, {
      scopeKey: 'ai-bookmarks-perspective',
      items: looseBookmarks,
      folders: existingFolders,
      language: 'zh-CN',
    }, null);
    expect(first.fromCache).toBe(false);
    expect(first.plan.existingAssignments).toEqual({ 'bm-bar-loose': 'f-dev' });
    expect(first.plan.virtualFolders).toEqual([
      { id: 'ai-bm-folder-1', name: '设计灵感', itemIds: ['bm-other-loose'] },
    ]);
    await saveCachedBookmarkLens(first.plan);

    // Repeat with no new loose bookmarks -> 0 tokens cache hit.
    const second = await generateBookmarkLensIncremental(openAiConfig, {
      scopeKey: 'ai-bookmarks-perspective',
      items: looseBookmarks,
      folders: existingFolders,
      language: 'zh-CN',
    }, first.plan);
    expect(second.fromCache).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Adding a new folder in browser bookmarks MUST reuse existing cached assignments with 0 LLM calls.
    const withNewFolder = [...existingFolders, { id: 'f-new', title: '新目录', path: '新目录' }];
    const afterFolderAdd = await generateBookmarkLensIncremental(openAiConfig, {
      scopeKey: 'ai-bookmarks-perspective',
      items: looseBookmarks,
      folders: withNewFolder,
      language: 'zh-CN',
    }, first.plan);
    expect(afterFolderAdd.fromCache).toBe(true);
    expect(afterFolderAdd.plan.existingAssignments).toEqual({ 'bm-bar-loose': 'f-dev' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('remembers evaluated ungrouped project items, reuses cache on added folders/groups, and fans out chunks concurrently', async () => {
    const projects = [{ id: 'p-dev', name: '开发', groups: [{ id: 'g-fe', name: '前端' }] }];
    const itemKeptUngrouped = { id: 'i-u1', title: 'Misc Note', url: 'https://misc.dev', summary: '', projectId: 'p-dev', readState: 'unread', updatedAt: 100 };
    const itemGrouped = { id: 'i-g1', title: 'React 19', url: 'https://react.dev', summary: '', projectId: 'p-dev', readState: 'unread', updatedAt: 100 };
    const cached: AiBoardLensPlan = {
      scopeKey: 'ai-perspective',
      fingerprint: 'old-fp',
      structureFingerprint: 'old-struct',
      language: 'zh-CN',
      generatedAt: Date.now(),
      existingAssignments: {},
      existingGroupAssignments: {},
      projectGroupAssignments: { 'i-g1': 'g-fe' },
      virtualGroups: [],
      evaluatedItemIds: ['i-u1', 'i-g1'],
      virtualFolders: [],
      itemNotes: {},
    };

    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({ assignments: [{ itemId: 'I1', projectId: 'P1', groupId: 'G1' }] }),
        },
      }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    // Add a new project + 1 new unsorted item -> MUST NOT re-send previously evaluated ungrouped item i-u1!
    const nextProjects = [...projects, { id: 'p-new', name: '新项目', groups: [] }];
    const newUnsorted = { id: 'i-new', title: 'Vite', url: 'https://vite.dev', summary: '', projectId: null, readState: 'unread', updatedAt: 200 };
    const incremental = await generateBoardLensIncremental(openAiConfig, {
      scopeKey: 'ai-perspective',
      items: [itemKeptUngrouped, itemGrouped, newUnsorted],
      projects: nextProjects,
      language: 'zh-CN',
    }, cached);
    expect(incremental.fromCache).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sentPayload = JSON.parse(JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body)).messages[1].content);
    expect(sentPayload.items.map((i: { title: string }) => i.title)).toEqual(['Vite']);
    expect(incremental.plan.evaluatedItemIds).toEqual(expect.arrayContaining(['i-u1', 'i-g1', 'i-new']));

    // Verify seeded concurrent chunk pool executes chunks 2+ in parallel (peak in-flight >= 2 for 60 items = 3 chunks).
    let inFlight = 0;
    let peakInFlight = 0;
    const parallelFetch = vi.fn().mockImplementation(async () => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 15));
      inFlight -= 1;
      return jsonResponse({
        choices: [{ message: { content: JSON.stringify({ assignments: [{ itemId: 'I1', folderId: 'F1' }] }) } }],
      });
    });
    vi.stubGlobal('fetch', parallelFetch);
    const manyBookmarks = Array.from({ length: 60 }, (_, idx) => ({
      id: `bm-${idx + 1}`,
      title: `Page ${idx + 1}`,
      url: `https://example.com/${idx + 1}`,
      parentId: '1',
    }));
    await generateBookmarkLensIncremental(openAiConfig, {
      scopeKey: 'ai-bookmarks-parallel',
      items: manyBookmarks,
      folders: [{ id: 'f-1', title: 'Docs', path: 'Docs' }],
      language: 'zh-CN',
    }, null);
    expect(parallelFetch).toHaveBeenCalledTimes(3);
    expect(peakInFlight).toBeGreaterThanOrEqual(2);
  });
});

describe('AI Mode Bookmarks view (purely local, read-only) & Classic Single-Folder AI Organize modal', () => {
  it('renders BoardAiBookmarkSidebar with distinct AiFolderIcon and BoardAiBookmarkView without Adopt buttons', async () => {
    const { document, container } = setupDom();
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path: string) => `chrome-extension://dotmark-test/${path}` },
    });

    const roots: chrome.bookmarks.BookmarkTreeNode[] = [
      bmNode({
        id: '1',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        children: [
          bmNode({ id: 'bm-1', parentId: '1', title: 'Vite', url: 'https://vite.dev' }),
          bmNode({ id: 'bm-2', parentId: '1', title: 'Design Spec', url: 'https://design.dev' }),
          bmNode({
            id: 'f-dev',
            parentId: '1',
            title: '开发',
            children: [
              bmNode({
                id: 'f-fe',
                parentId: 'f-dev',
                title: '前端',
                children: [
                  bmNode({ id: 'bm-react', parentId: 'f-fe', title: 'React', url: 'https://react.dev' }),
                ],
              }),
            ],
          }),
          bmNode({
            id: 'f-design',
            parentId: '1',
            title: '设计',
            children: [
              bmNode({
                id: 'f-ui',
                parentId: 'f-design',
                title: 'UI 规范',
                children: [
                  bmNode({ id: 'bm-hig', parentId: 'f-ui', title: 'HIG', url: 'https://developer.apple.com' }),
                ],
              }),
            ],
          }),
        ],
      }),
    ];
    const { looseBookmarks, existingFolders } = collectLooseRootBookmarksAndFolders(roots);
    const plan = {
      scopeKey: 'ai-bookmarks-perspective',
      fingerprint: 'fp-1',
      generatedAt: Date.now(),
      existingAssignments: { 'bm-1': 'f-fe' },
      virtualFolders: [{ id: 'ai-bm-folder-1', name: 'AI 设计分类', itemIds: ['bm-2'] }],
    };

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement('div', null,
        createElement(BoardAiBookmarkSidebar, {
          roots,
          existingFolders,
          plan,
          consentGranted: true,
          active: true,
          locale: 'zh-CN',
          onSelectOverview: vi.fn(),
          onSelectFolder: vi.fn(),
          onSelectAiFolder: vi.fn(),
        }),
        createElement(BoardAiBookmarkView, {
          roots,
          looseBookmarks,
          existingFolders,
          plan,
          consentGranted: true,
          loading: false,
          fromCache: true,
          words: [],
          bookmarkSort: 'custom',
          saved: new Map(),
          locale: 'zh-CN',
          shared: messages['zh-CN'],
          onSelectFolder: vi.fn(),
          onSelectAiFolder: vi.fn(),
          onReclassify: vi.fn(),
          onRequestOrganize: vi.fn(),
          onOpenSettings: vi.fn(),
          onOpenUrl: vi.fn(),
          onAddBookmarkToBoard: vi.fn(),
        }),
      )));

      // Multi-level folder tree preserves nesting (开发 -> 前端) and propagates counts (1 real + 1 AI projected = 2).
      const topFolderBtn = document.querySelector<HTMLButtonElement>('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-dev"]')!;
      expect(topFolderBtn.textContent).toContain('开发');
      expect(topFolderBtn.querySelector('.board-nav-count')?.textContent).toBe('2');
      expect(document.querySelector('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-fe"]')).toBeNull();

      // Expanding 开发 reveals nested child folder 前端 with its own count (2).
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-toggle-id="f-dev"]')!.click();
      });
      const nestedFolderBtn = document.querySelector<HTMLButtonElement>('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-fe"]')!;
      expect(nestedFolderBtn).not.toBeNull();
      expect(nestedFolderBtn.textContent).toContain('前端');
      expect(nestedFolderBtn.querySelector('.board-nav-count')?.textContent).toBe('2');
      expect(nestedFolderBtn.getAttribute('data-ai-added')).toBe('true');
      expect(nestedFolderBtn.querySelector('.board-nav-trailing .ai-bookmark-added-badge')?.textContent).toBe('+1');
      expect(nestedFolderBtn.querySelector('.board-nav-trailing .board-nav-count')?.textContent).toBe('2');

      // Clicking the folder name/button itself (not just the chevron) collapses and re-expands the folder.
      await act(async () => { topFolderBtn.click(); });
      expect(document.querySelector('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-fe"]')).toBeNull();
      await act(async () => { topFolderBtn.click(); });
      expect(document.querySelector('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-fe"]')).not.toBeNull();

      // Accordion behavior: expanding sibling folder 设计 automatically collapses previously expanded 开发.
      const siblingBtn = document.querySelector<HTMLButtonElement>('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-design"]')!;
      await act(async () => { siblingBtn.click(); });
      expect(document.querySelector('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-ui"]')).not.toBeNull();
      expect(document.querySelector('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-fe"]')).toBeNull();

      // AI virtual folder uses distinct AiFolderIcon & M3 Tonal Indigo data-ai-folder styling.
      const aiFolderBtn = document.querySelector<HTMLButtonElement>('[data-ai-bookmark-folder-id="ai-bm-folder-1"]');
      expect(aiFolderBtn).not.toBeNull();
      expect(aiFolderBtn?.getAttribute('data-ai-folder')).toBe('true');
      expect(aiFolderBtn?.querySelector('svg.board-ai-folder-icon')).not.toBeNull();

      // Banner shows status + Reclassify ONLY — NO Adopt buttons.
      const reclassifyBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')!;
      expect(reclassifyBtn).not.toBeNull();
      expect(reclassifyBtn.disabled).toBe(false);
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-all"]')).toBeNull();
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-folder"]')).toBeNull();
      expect(document.querySelector('[data-testid="board-ai-lens-cached"]')).not.toBeNull();

      // Even when looseBookmarks is empty, Reclassify remains clickable so users can refresh from live browser bookmarks.
      const onReclassify = vi.fn();
      await act(async () => root.render(createElement(BoardAiBookmarkView, {
        roots,
        looseBookmarks: [],
        existingFolders,
        plan: { ...plan, existingAssignments: {}, virtualFolders: [] },
        consentGranted: true,
        loading: false,
        fromCache: true,
        words: [],
        bookmarkSort: 'custom',
        saved: new Map(),
        locale: 'zh-CN',
        shared: messages['zh-CN'],
        onSelectFolder: vi.fn(),
        onSelectAiFolder: vi.fn(),
        onReclassify,
        onRequestOrganize: vi.fn(),
        onOpenSettings: vi.fn(),
        onOpenUrl: vi.fn(),
        onAddBookmarkToBoard: vi.fn(),
      })));
      const emptyReclassifyBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')!;
      expect(emptyReclassifyBtn.disabled).toBe(false);
      await act(async () => { emptyReclassifyBtn.click(); });
      expect(onReclassify).toHaveBeenCalledTimes(1);

      // When data security consent is NOT granted, renders the empty security notice with "再次 AI 整理" button.
      const onRequestOrganize = vi.fn();
      await act(async () => root.render(createElement(BoardAiBookmarkView, {
        roots,
        looseBookmarks,
        existingFolders,
        plan: null,
        consentGranted: false,
        loading: false,
        fromCache: false,
        words: [],
        bookmarkSort: 'custom',
        saved: new Map(),
        locale: 'zh-CN',
        shared: messages['zh-CN'],
        onSelectFolder: vi.fn(),
        onSelectAiFolder: vi.fn(),
        onReclassify: vi.fn(),
        onRequestOrganize,
        onOpenSettings: vi.fn(),
        onOpenUrl: vi.fn(),
        onAddBookmarkToBoard: vi.fn(),
      })));
      const declined = document.querySelector('[data-testid="ai-bookmark-consent-declined"]');
      expect(declined).not.toBeNull();
      expect(declined?.textContent).toContain('AI 书签整理未开启');
      expect(declined?.textContent).not.toContain('已因数据安全');
      const retryBtn = document.querySelector<HTMLButtonElement>('[data-testid="ai-bookmark-retry-organize-btn"]')!;
      expect(retryBtn.textContent).toContain('AI 整理');
      expect(retryBtn.textContent).not.toContain('再次');
      await act(async () => { retryBtn.click(); });
      expect(onRequestOrganize).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }

    // Consent persistence + auto-reset when clearing AI config.
    expect(await getAiBookmarkLensConsent()).toBe(false);
    await setAiBookmarkLensConsent(true);
    expect(await getAiBookmarkLensConsent()).toBe(true);
    await clearAiSecret();
    expect(await getAiBookmarkLensConsent()).toBe(false);
  });

  it('supports Classic Mode single-folder AI split preview, folder renaming, secondary browser-mutation warning confirm, and undo', async () => {
    const { document, container } = setupDom();
    const createMock = vi.fn().mockResolvedValue({ id: 'new-folder-99', title: '前端框架' });
    const moveMock = vi.fn().mockResolvedValue({});
    const removeMock = vi.fn().mockResolvedValue(undefined);
    const getSubTreeMock = vi.fn().mockResolvedValue([{ id: 'new-folder-99', title: '前端框架', children: [] }]);
    const sendMessageMock = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        folderId: 'f-root',
        folderTitle: '待整理',
        groups: [
          { key: 'new:web', name: 'Web 开发', bookmarkIds: ['bm-a', 'bm-b'] },
        ],
      },
    });

    vi.stubGlobal('chrome', {
      runtime: { sendMessage: sendMessageMock },
      bookmarks: {
        create: createMock,
        move: moveMock,
        remove: removeMock,
        getSubTree: getSubTreeMock,
      },
    });

    const folder: chrome.bookmarks.BookmarkTreeNode = bmNode({
      id: 'f-root',
      title: '待整理',
      children: [
        bmNode({
          id: 'sub-existing',
          parentId: 'f-root',
          title: '已有目录',
          children: [
            bmNode({ id: 'bm-nested', parentId: 'sub-existing', title: 'Nested Doc', url: 'https://nested.dev' }),
          ],
        }),
        bmNode({ id: 'bm-a', parentId: 'f-root', index: 1, title: 'React', url: 'https://react.dev' }),
        bmNode({ id: 'bm-b', parentId: 'f-root', index: 2, title: 'Vite', url: 'https://vite.dev' }),
      ],
    });

    // Strict current-folder scope: collects only direct bookmarks bm-a & bm-b, leaving nested bm-nested untouched.
    const scopeCheck = collectFolderScopeForAi(folder);
    expect(scopeCheck.bookmarks.map(b => b.id)).toEqual(['bm-a', 'bm-b']);
    expect(scopeCheck.existingSubfolders.map(f => f.id)).toEqual(['sub-existing']);

    const onApplied = vi.fn();
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(BookmarkFolderAiModal, {
        folder,
        locale: 'zh-CN',
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        onApplied,
      })));
      await flushUi();

      // Dual-tree modal renders Left & Right trees; clicking bookmark A then bookmark B updates SVG connector strictly to B (no stale closure!).
      const stage = document.querySelector<HTMLElement>('.ai-folder-stage')!;
      const panes = [...document.querySelectorAll<HTMLElement>('.ai-folder-pane')];
      const bodies = [...document.querySelectorAll<HTMLElement>('.ai-folder-pane-body')];
      const rect = (left: number, top: number, width: number, height: number): DOMRect =>
        ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect);
      stage.getBoundingClientRect = () => rect(0, 0, 1000, 600);
      panes[0]!.getBoundingClientRect = () => rect(16, 12, 448, 576);
      panes[1]!.getBoundingClientRect = () => rect(536, 12, 448, 576);
      bodies[0]!.getBoundingClientRect = () => rect(16, 52, 448, 536);
      bodies[1]!.getBoundingClientRect = () => rect(536, 52, 448, 536);

      const leftBmA = document.querySelector<HTMLElement>('[data-left-bm-id="bm-a"]')!;
      const leftBmB = document.querySelector<HTMLElement>('[data-left-bm-id="bm-b"]')!;
      const rightBmA = document.querySelector<HTMLElement>('[data-right-bm-id="bm-a"]')!;
      const rightBmB = document.querySelector<HTMLElement>('[data-right-bm-id="bm-b"]')!;
      leftBmA.getBoundingClientRect = () => rect(24, 120, 420, 30);
      rightBmA.getBoundingClientRect = () => rect(544, 160, 420, 30);
      leftBmB.getBoundingClientRect = () => rect(24, 240, 420, 30);
      rightBmB.getBoundingClientRect = () => rect(544, 300, 420, 30);

      await act(async () => { leftBmA.click(); });
      await flushUi();
      expect(leftBmA.getAttribute('data-selected')).toBe('true');
      expect(rightBmA.getAttribute('data-selected')).toBe('true');
      let dots = [...document.querySelectorAll<SVGCircleElement>('[data-testid="ai-folder-connector-svg"] circle')];
      expect(dots.map(d => Number(d.getAttribute('cy')))).toEqual([135, 175]);

      await act(async () => { leftBmB.click(); });
      await flushUi();
      dots = [...document.querySelectorAll<SVGCircleElement>('[data-testid="ai-folder-connector-svg"] circle')];
      expect(dots.map(d => Number(d.getAttribute('cy')))).toEqual([135, 175, 255, 315]);
      const activeDots = [...document.querySelectorAll<SVGCircleElement>('[data-testid="ai-folder-connector-svg"] circle[data-active="true"]')];
      expect(activeDots.map(d => Number(d.getAttribute('cy')))).toEqual([255, 315]);

      // Right-click or double-click on AI folder opens inline rename input; Enter commits.
      const aiFolderLabel = document.querySelector<HTMLElement>('[data-ai-folder-label="new:web"]')!;
      expect(aiFolderLabel.textContent).toBe('Web 开发');
      const aiFolderRow = aiFolderLabel.closest<HTMLElement>('.ai-tree-folder-row')!;
      const dblPropsKey = Object.keys(aiFolderRow).find(key => key.startsWith('__reactProps$'))!;
      const dblProps = (aiFolderRow as unknown as Record<string, { onDoubleClick?: (e: { stopPropagation: () => void }) => void }>)[dblPropsKey];
      await act(async () => { dblProps?.onDoubleClick?.({ stopPropagation: () => {} }); });

      const renameInput = document.querySelector<HTMLInputElement>('[data-testid="ai-folder-name-input"]')!;
      expect(renameInput).not.toBeNull();
      expect(renameInput.value).toBe('Web 开发');
      await act(async () => {
        setInputValue(window, renameInput, '前端框架');
      });
      const inputPropsKey = Object.keys(renameInput).find(key => key.startsWith('__reactProps$'))!;
      const inputProps = (renameInput as unknown as Record<string, { onKeyDown?: (e: { key: string; preventDefault: () => void }) => void }>)[inputPropsKey];
      await act(async () => { inputProps?.onKeyDown?.({ key: 'Enter', preventDefault: () => {} }); });
      expect(document.querySelector('[data-ai-folder-label="new:web"]')?.textContent).toBe('前端框架');

      // Right-pane manual adjustment: move bm-b into existing subfolder sub-existing via move menu, then move back.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="ai-move-bm-bm-b"]')!.click();
      });
      const moveToExisting = document.querySelector<HTMLButtonElement>('[data-move-target="existing:sub-existing"]')!;
      expect(moveToExisting).not.toBeNull();
      await act(async () => { moveToExisting.click(); });
      expect(document.querySelector('[data-ai-proposed-group="existing:sub-existing"] [data-right-bm-id="bm-b"]')).not.toBeNull();

      // Move bm-b back to the AI folder before confirming so both land in 前端框架.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="ai-move-bm-bm-b"]')!.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-move-target="new:web"]')!.click();
      });
      expect(document.querySelector('[data-ai-proposed-group="new:web"] [data-right-bm-id="bm-b"]')).not.toBeNull();

      // Clicking "确认" opens the secondary browser-mutation warning dialog WITHOUT touching chrome.bookmarks yet.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="ai-folder-confirm-btn"]')!.click();
      });
      await flushUi();

      const confirmDialog = document.querySelector('[data-testid="bookmark-folder-ai-confirm-dialog"]');
      expect(confirmDialog).not.toBeNull();
      expect(confirmDialog?.textContent).toContain('此操作将直接修改浏览器原生书签结构');
      expect(createMock).not.toHaveBeenCalled();
      expect(moveMock).not.toHaveBeenCalled();

      // Confirming the secondary warning dialog creates the renamed folder and moves bookmarks.
      const applyBtn = document.querySelector<HTMLButtonElement>('#bookmark-folder-ai-confirm-dialog .popup-panel-primary')!;
      await act(async () => { applyBtn.click(); });
      await flushUi();

      expect(createMock).toHaveBeenCalledWith({ parentId: 'f-root', title: '前端框架' });
      expect(moveMock).toHaveBeenCalledWith('bm-a', { parentId: 'new-folder-99' });
      expect(moveMock).toHaveBeenCalledWith('bm-b', { parentId: 'new-folder-99' });
      expect(onApplied).toHaveBeenCalledTimes(1);

      // Undo restores bookmarks to original parent/index and removes empty created folder.
      const appliedPayload = onApplied.mock.calls[0]![0];
      await undoBookmarkFolderOrganization(appliedPayload.undo);
      expect(moveMock).toHaveBeenCalledWith('bm-a', { parentId: 'f-root', index: 1 });
      expect(moveMock).toHaveBeenCalledWith('bm-b', { parentId: 'f-root', index: 2 });
      expect(removeMock).toHaveBeenCalledWith('new-folder-99');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('planSingleFolderBookmarkOrganization maps bookmarks into existing and new subfolders cleanly', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', folderId: 'F1' },
              { itemId: 'I2', newFolderName: 'AI 工具' },
            ],
          }),
        },
      }],
    })));

    const plan = await planSingleFolderBookmarkOrganization(openAiConfig, {
      folderId: 'f-1',
      folderTitle: '学习资料',
      bookmarks: [
        { id: 'b1', title: 'TypeScript', url: 'https://typescriptlang.org', parentId: 'f-1', subfolderPath: '' },
        { id: 'b2', title: 'OpenRouter', url: 'https://openrouter.ai', parentId: 'f-1', subfolderPath: '' },
      ],
      existingSubfolders: [{ id: 'sub-1', title: '前端基础', path: '前端基础' }],
      language: 'zh-CN',
    });

    expect(plan.groups).toEqual([
      { key: 'existing:sub-1', name: '前端基础', existingFolderId: 'sub-1', bookmarkIds: ['b1'] },
      { key: 'new:ai 工具', name: 'AI 工具', bookmarkIds: ['b2'] },
    ]);
  });

  it('rejects catch-all/triage folder names (e.g. 待整理收藏, 【未整理】, Other, Misc) and leaves unmatched items in place across all AI organize flows', async () => {
    for (const badName of [
      '待整理收藏',
      '待整理',
      '【未整理】',
      '未整理',
      '未分类',
      '其他书签',
      '其他项目',
      '杂项',
      'Unsorted',
      'To Be Organized',
      'Inbox',
      'Other Bookmarks',
      'Misc',
      '未分類',
      'その他',
      'Sin organizar',
    ]) {
      expect(isDisallowedAiFolderName(badName), `expected "${badName}" to be disallowed`).toBe(true);
    }
    for (const goodName of ['前端框架', 'AI 工具', 'Design Systems', 'Dev Tools', '日本語学習']) {
      expect(isDisallowedAiFolderName(goodName), `expected "${goodName}" to be allowed`).toBe(false);
    }

    // 1. Single-folder bookmark organize: rejects '待整理收藏' & '【未整理】' and does NOT create fallback '其他书签' for omitted b4
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', newFolderName: 'AI 工具' },
              { itemId: 'I2', newFolderName: '待整理收藏' },
              { itemId: 'I3', newFolderName: '【未整理】' },
            ],
          }),
        },
      }],
    })));
    const folderPlan = await planSingleFolderBookmarkOrganization(openAiConfig, {
      folderId: 'f-1',
      folderTitle: '书签栏',
      bookmarks: [
        { id: 'b1', title: 'OpenRouter', url: 'https://openrouter.ai', parentId: 'f-1', subfolderPath: '' },
        { id: 'b2', title: 'Random Link 1', url: 'https://example.com/1', parentId: 'f-1', subfolderPath: '' },
        { id: 'b3', title: 'Random Link 2', url: 'https://example.com/2', parentId: 'f-1', subfolderPath: '' },
        { id: 'b4', title: 'Random Link 3', url: 'https://example.com/3', parentId: 'f-1', subfolderPath: '' },
      ],
      existingSubfolders: [],
      language: 'zh-CN',
    });
    expect(folderPlan.groups).toEqual([
      { key: 'new:ai 工具', name: 'AI 工具', bookmarkIds: ['b1'] },
    ]);

    // 2. Bookmark AI Lens: leaves rejected/omitted bookmarks in place and caches evaluatedItemIds to prevent repeat LLM calls
    const lensFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', newFolderName: '待整理收藏' },
              { itemId: 'I2', newFolderName: '设计灵感' },
            ],
          }),
        },
      }],
    }));
    vi.stubGlobal('fetch', lensFetch);
    const lensItems = [
      { id: 'bm-1', title: 'Random', url: 'https://example.com/r', parentId: '1' },
      { id: 'bm-2', title: 'Figma', url: 'https://figma.com', parentId: '1' },
      { id: 'bm-3', title: 'Omitted', url: 'https://example.com/o', parentId: '1' },
    ];
    const lensPlan = await generateBookmarkLens(openAiConfig, {
      scopeKey: 'ai-bm-test',
      items: lensItems,
      folders: [],
      language: 'zh-CN',
    });
    expect(lensPlan.virtualFolders).toEqual([
      { id: 'ai-bm-folder-1', name: '设计灵感', itemIds: ['bm-2'] },
    ]);
    expect(lensPlan.evaluatedItemIds).toEqual(['bm-1', 'bm-2', 'bm-3']);

    // Incremental reuse after removing unrelated bookmark should NOT re-call LLM for bm-1/bm-3 that stayed in place
    const reused = await generateBookmarkLensIncremental(openAiConfig, {
      scopeKey: 'ai-bm-test',
      items: [lensItems[0]!, lensItems[2]!],
      folders: [],
      language: 'zh-CN',
    }, lensPlan);
    expect(reused.fromCache).toBe(true);
    expect(lensFetch).toHaveBeenCalledTimes(1);

    // 3. Classic board & bookmark organization plans drop disallowed triage names
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              moves: [
                { itemId: 'I1', toProjectId: null, toProjectName: '待整理收藏', reason: 'triage' },
                { itemId: 'I2', toProjectId: null, toProjectName: '【未整理】', reason: 'inbox' },
                { itemId: 'I3', toProjectId: null, toProjectName: '前端工程', reason: 'frontend' },
              ],
            }),
          },
        }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              moves: [
                { bookmarkId: 'bm-a', toFolderId: null, toFolderName: 'To Be Organized', reason: 'triage' },
                { bookmarkId: 'bm-b', toFolderId: null, toFolderName: 'Dev Tools', reason: 'tools' },
              ],
            }),
          },
        }],
      })));

    const boardPlan = await planBoardOrganization(openAiConfig, {
      items: [
        { id: 'i1', title: 'A', url: 'https://a.example', summary: '', projectId: null },
        { id: 'i2', title: 'B', url: 'https://b.example', summary: '', projectId: null },
        { id: 'i3', title: 'C', url: 'https://c.example', summary: '', projectId: null },
      ],
      projects: [],
      language: 'zh-CN',
    });
    expect(boardPlan.moves.map(m => ({ id: m.itemId, to: m.toProjectName }))).toEqual([
      { id: 'i3', to: '前端工程' },
    ]);
    expect(boardPlan.newProjects).toEqual(['前端工程']);

    const bmPlan = await planBookmarkOrganization(openAiConfig, {
      bookmarks: [
        { id: 'bm-a', title: 'Misc', url: 'https://misc.example', parentId: '1', folderPath: 'Bookmarks bar' },
        { id: 'bm-b', title: 'GitHub', url: 'https://github.com', parentId: '1', folderPath: 'Bookmarks bar' },
      ],
      folders: [{ id: '1', title: 'Bookmarks bar', path: 'Bookmarks bar' }],
      language: 'en',
    });
    expect(bmPlan.moves.map(m => ({ id: m.bookmarkId, to: m.toFolderName }))).toEqual([
      { id: 'bm-b', to: 'Dev Tools' },
    ]);
    expect(bmPlan.newFolders).toEqual(['Dev Tools']);
  });

  it('collects loose bookmarks inside mixed folders, scopes AI subfolders via parentFolderId, and nests them inside the parent tree', async () => {
    const roots: chrome.bookmarks.BookmarkTreeNode[] = [
      bmNode({
        id: '1',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        children: [
          bmNode({
            id: 'f-dev',
            parentId: '1',
            title: '开发',
            children: [
              bmNode({
                id: 'f-fe',
                parentId: 'f-dev',
                title: '前端',
                children: [
                  bmNode({ id: 'bm-leaf', parentId: 'f-fe', title: 'React', url: 'https://react.dev' }),
                ],
              }),
              bmNode({ id: 'bm-mixed-1', parentId: 'f-dev', title: 'Docker Docs', url: 'https://docs.docker.com' }),
            ],
          }),
        ],
      }),
    ];

    // Collects direct loose bookmark in mixed folder 开发, ignores pure leaf folder 前端.
    const { looseBookmarks, existingFolders } = collectLooseRootBookmarksAndFolders(roots);
    expect(looseBookmarks.map(b => b.id)).toEqual(['bm-mixed-1']);
    expect(existingFolders.map(f => f.id)).toEqual(['f-dev', 'f-fe']);

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', newFolderName: '容器与运维' },
            ],
          }),
        },
      }],
    })));

    const generated = await generateBookmarkLensIncremental(openAiConfig, {
      scopeKey: 'ai-bookmarks-perspective',
      items: looseBookmarks,
      folders: existingFolders,
      language: 'zh-CN',
    }, null);

    expect(generated.plan.virtualFolders).toEqual([
      { id: 'ai-bm-folder-1', name: '容器与运维', parentFolderId: 'f-dev', itemIds: ['bm-mixed-1'] },
    ]);

    const { document, container } = setupDom();
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path: string) => `chrome-extension://dotmark-test/${path}` },
    });

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement('div', null,
        createElement(BoardAiBookmarkSidebar, {
          roots,
          existingFolders,
          plan: generated.plan,
          consentGranted: true,
          selectedFolderId: 'f-dev',
          active: true,
          locale: 'zh-CN',
          onSelectOverview: vi.fn(),
          onSelectFolder: vi.fn(),
          onSelectAiFolder: vi.fn(),
        }),
        createElement(BoardAiBookmarkView, {
          roots,
          looseBookmarks,
          existingFolders,
          plan: generated.plan,
          consentGranted: true,
          selectedFolderId: 'f-dev',
          loading: false,
          fromCache: false,
          words: [],
          bookmarkSort: 'custom',
          saved: new Map(),
          locale: 'zh-CN',
          shared: messages['zh-CN'],
          onSelectFolder: vi.fn(),
          onSelectAiFolder: vi.fn(),
          onReclassify: vi.fn(),
          onRequestOrganize: vi.fn(),
          onOpenSettings: vi.fn(),
          onOpenUrl: vi.fn(),
          onAddBookmarkToBoard: vi.fn(),
        }),
      )));

      // Nested AI subfolder renders under 开发 in both sidebar and workspace subfolder grid.
      const sidebarAiSub = document.querySelector<HTMLButtonElement>('.board-ai-bookmark-sidebar [data-ai-bookmark-folder-id="ai-bm-folder-1"]');
      expect(sidebarAiSub).not.toBeNull();
      expect(sidebarAiSub?.getAttribute('data-ai-folder')).toBe('true');
      expect(sidebarAiSub?.textContent).toContain('容器与运维');

      const gridAiSub = document.querySelector<HTMLButtonElement>('.ai-bookmark-subfolders-wrap [data-ai-bookmark-folder-id="ai-bm-folder-1"]');
      expect(gridAiSub).not.toBeNull();
      expect(gridAiSub?.getAttribute('data-ai-folder')).toBe('true');

      // Reassigned bookmark bm-mixed-1 is NOT duplicated in 开发's direct loose list.
      expect(document.querySelector('[data-board-bookmark-tree="true"]')).toBeNull();

      // Selecting the nested AI subfolder renders the AI badge in the card's top-right header (.ai-bookmark-card-head).
      await act(async () => root.render(createElement(BoardAiBookmarkView, {
        roots,
        looseBookmarks,
        existingFolders,
        plan: generated.plan,
        consentGranted: true,
        selectedAiFolderId: 'ai-bm-folder-1',
        loading: false,
        fromCache: false,
        words: [],
        bookmarkSort: 'custom',
        saved: new Map(),
        locale: 'zh-CN',
        shared: messages['zh-CN'],
        onSelectFolder: vi.fn(),
        onSelectAiFolder: vi.fn(),
        onReclassify: vi.fn(),
        onRequestOrganize: vi.fn(),
        onOpenSettings: vi.fn(),
        onOpenUrl: vi.fn(),
        onAddBookmarkToBoard: vi.fn(),
      })));
      expect(document.querySelector('.ai-bookmark-card-head .ai-bookmark-card-badge')?.textContent).toBe('AI');
      expect(document.querySelector('.bookmark-date-actions .ai-bookmark-added-badge')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders clickable bookmark breadcrumbs in BoardContextBar and places Classic Bookmarks AI Organize pill button on the left', async () => {
    const { document, container } = setupDom();
    const onRoot = vi.fn();
    const onVpn = vi.fn();
    const onOrganize = vi.fn();
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(BoardContextBar, {
        heading: '浏览器书签 / VPN / 软路由与插件',
        headingBreadcrumbs: [
          { id: 'root', label: '浏览器书签', onClick: onRoot },
          { id: 'f-vpn', label: 'VPN', onClick: onVpn },
          { id: 'ai-bm-1', label: '软路由与插件' },
        ],
        view: 'bookmarks',
        section: 'active',
        showingDashboard: false,
        showingBookmarkTrash: false,
        canManageGroups: false,
        projectGroups: [],
        itemCount: 0,
        bookmarkCount: 5,
        trashedItemCount: 0,
        trashedBookmarkCount: 0,
        filteredTrashedBookmarkCount: 0,
        trashRetentionDays: 30,
        readFilter: undefined,
        selecting: false,
        busy: false,
        selectedIds: [],
        activeSelectedIds: [],
        visibleSelectionItems: [],
        allVisibleSelected: false,
        projects: [],
        activeBoardSort: 'custom',
        bookmarkSort: 'custom',
        aiMode: false,
        canOrganizeBookmarkFolder: true,
        onStartBookmarkFolderAiOrganize: onOrganize,
        messages: boardMessages['zh-CN'],
        shared: messages['zh-CN'],
        onReadFilterChange: vi.fn(),
        onMenuChange: vi.fn(),
        onToggleSelectAll: vi.fn(),
        onToggleSelecting: vi.fn(),
        onStartCreateGroup: vi.fn(),
        onChangeDashboardMembership: vi.fn(),
        onMoveSelected: vi.fn(),
        onMoveSelectedToGroup: vi.fn(),
        onArchiveSelected: vi.fn(),
        onRestoreSelected: vi.fn(),
        onConfirm: vi.fn(),
        onChangeTrashView: vi.fn(),
        onBoardSortChange: vi.fn(),
        onBookmarkSortChange: vi.fn(),
        onResetSortOnVisible: vi.fn(),
      })));

      // Ancestor breadcrumbs are clickable buttons separated by "/"; current folder is non-clickable text.
      const rootCrumb = document.querySelector<HTMLButtonElement>('button[data-breadcrumb-id="root"]')!;
      const vpnCrumb = document.querySelector<HTMLButtonElement>('button[data-breadcrumb-id="f-vpn"]')!;
      expect(rootCrumb.textContent).toBe('浏览器书签');
      expect(vpnCrumb.textContent).toBe('VPN');
      expect([...document.querySelectorAll('.board-breadcrumb-sep')].map(el => el.textContent)).toEqual(['/', '/']);
      expect(document.querySelector('button[data-breadcrumb-id="ai-bm-1"]')).toBeNull();
      expect(document.querySelector('span[data-breadcrumb-id="ai-bm-1"]')?.textContent).toBe('软路由与插件');

      await act(async () => { vpnCrumb.click(); rootCrumb.click(); });
      expect(onVpn).toHaveBeenCalledTimes(1);
      expect(onRoot).toHaveBeenCalledTimes(1);

      // Classic Bookmarks AI Organize button sits inside .board-context-title (left side) with visible label "AI 整理".
      const leftAiBtn = document.querySelector<HTMLButtonElement>('.board-context-title [data-testid="bookmark-folder-ai-organize-btn"]')!;
      expect(leftAiBtn).not.toBeNull();
      expect(leftAiBtn.classList.contains('board-ai-classify-button')).toBe(true);
      expect(leftAiBtn.textContent).toContain('AI 整理');
      expect(document.querySelector('.board-context-actions [data-testid="bookmark-folder-ai-organize-btn"]')).toBeNull();

      await act(async () => { leftAiBtn.click(); });
      expect(onOrganize).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('persists private bookmark folders locally, strictly excludes private subtrees from all AI pipelines, and wires right-click privacy menu & lock UI', async () => {
    // 1. Local persistence + ancestor inheritance
    expect(await getPrivateBookmarkFolderIds()).toEqual([]);
    await setPrivateBookmarkFolder('f-secret', true);
    await setPrivateBookmarkFolder('f-secret', true);
    expect(await getPrivateBookmarkFolderIds()).toEqual(['f-secret']);

    const roots: chrome.bookmarks.BookmarkTreeNode[] = [
      bmNode({
        id: '1',
        title: '书签栏',
        folderType: 'bookmarks-bar',
        children: [
          bmNode({ id: 'bm-public-root', parentId: '1', title: 'Vite', url: 'https://vite.dev' }),
          bmNode({
            id: 'f-public',
            parentId: '1',
            title: '公开目录',
            children: [
              bmNode({ id: 'bm-public-1', parentId: 'f-public', title: 'React', url: 'https://react.dev' }),
              bmNode({
                id: 'f-public-private-child',
                parentId: 'f-public',
                title: '隐私子目录',
                children: [
                  bmNode({ id: 'bm-nested-secret', parentId: 'f-public-private-child', title: 'Private Sub', url: 'https://secret-sub.example' }),
                ],
              }),
            ],
          }),
          bmNode({
            id: 'f-secret',
            parentId: '1',
            title: '私人财务',
            children: [
              bmNode({ id: 'bm-secret-loose', parentId: 'f-secret', title: 'Bank Login', url: 'https://bank.example' }),
              bmNode({
                id: 'f-secret-sub',
                parentId: 'f-secret',
                title: '账单',
                children: [
                  bmNode({ id: 'bm-secret-deep', parentId: 'f-secret-sub', title: 'Tax Docs', url: 'https://tax.example' }),
                ],
              }),
            ],
          }),
        ],
      }),
    ];

    const privateSet = new Set(['f-secret', 'f-public-private-child']);
    expect(isBookmarkFolderPrivate(roots, 'f-secret', privateSet)).toBe(true);
    expect(isBookmarkFolderPrivate(roots, 'f-secret-sub', privateSet)).toBe(true);
    expect(isBookmarkFolderPrivate(roots, 'f-public', privateSet)).toBe(false);
    expect(isBookmarkFolderPrivate(roots, 'f-public-private-child', privateSet)).toBe(true);

    // 2. AI Mode Bookmark Lens scope excludes private folders, nested subfolders, and all their loose bookmarks
    const lensScope = collectLooseRootBookmarksAndFolders(roots, privateSet);
    expect(lensScope.looseBookmarks.map(b => b.id)).toEqual(['bm-public-root', 'bm-public-1']);
    expect(lensScope.existingFolders.map(f => f.id)).toEqual(['f-public']);

    // 3. Classic Single-Folder AI scope returns empty for private folder and omits private child subfolders
    const secretFolderNode = roots[0]!.children![2]!;
    expect(collectFolderScopeForAi(secretFolderNode, privateSet)).toEqual({ bookmarks: [], existingSubfolders: [] });
    const publicFolderNode = roots[0]!.children![1]!;
    const publicScope = collectFolderScopeForAi(publicFolderNode, privateSet);
    expect(publicScope.bookmarks.map(b => b.id)).toEqual(['bm-public-1']);
    expect(publicScope.existingSubfolders).toEqual([]);

    // 4. Bulk editable bookmark collector also skips private subtrees completely
    const bulkScope = collectEditableBookmarksForAi(roots, privateSet);
    expect(bulkScope.bookmarks.map(b => b.id)).toEqual(['bm-public-root', 'bm-public-1']);
    expect(bulkScope.folders.map(f => f.id)).toEqual(['1', 'f-public']);

    // 5. Right-click directory menu shows toggle-private for bookmark folders & projects (not groups)
    const { document, container } = setupDom();
    const trigger = document.createElement('button');
    const onChoose = vi.fn();
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(BoardDirectoryMenu, {
        anchor: { target: { kind: 'bookmark', id: 'f-secret', title: '私人财务', isPrivate: false }, trigger, x: 20, y: 20 },
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onChoose,
      })));
      const privacyBtn = document.querySelector<HTMLButtonElement>('[data-testid="directory-menu-privacy"]')!;
      expect(privacyBtn).not.toBeNull();
      expect(privacyBtn.textContent).toContain('设为隐私');
      await act(async () => { privacyBtn.click(); });
      expect(onChoose).toHaveBeenCalledWith('toggle-private');

      await act(async () => root.render(createElement(BoardDirectoryMenu, {
        anchor: { target: { kind: 'bookmark', id: 'f-secret', title: '私人财务', isPrivate: true }, trigger, x: 20, y: 20 },
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onChoose,
      })));
      expect(document.querySelector('[data-testid="directory-menu-privacy"]')?.textContent).toContain('取消隐私');

      await act(async () => root.render(createElement(BoardDirectoryMenu, {
        anchor: { target: { kind: 'project', id: 'p-1', title: '开发', isPrivate: false }, trigger, x: 20, y: 20 },
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onChoose,
      })));
      expect(document.querySelector('[data-testid="directory-menu-privacy"]')?.textContent).toContain('设为隐私');

      await act(async () => root.render(createElement(BoardDirectoryMenu, {
        anchor: { target: { kind: 'group', id: 'g-1', title: '分组' }, trigger, x: 20, y: 20 },
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onChoose,
      })));
      expect(document.querySelector('[data-testid="directory-menu-privacy"]')).toBeNull();

      // 6. Classic & AI bookmark sidebars display lock indicator on private folders and inherited children, and suppress AI badges on private folders
      await act(async () => root.render(createElement('div', null,
        createElement(BoardBookmarkSidebar, {
          roots,
          selectedFolder: 'f-secret-sub',
          privateFolderIds: privateSet,
          privateTooltip: boardMessages['zh-CN'].privateFolderTooltip,
          locale: 'zh-CN',
          barLabel: '书签栏',
          onSelectFolder: vi.fn(),
        }),
        createElement(BoardAiBookmarkSidebar, {
          roots,
          plan: {
            scopeKey: 'ai-bookmarks-perspective',
            fingerprint: 'fp-priv',
            generatedAt: Date.now(),
            existingAssignments: { 'bm-public-root': 'f-secret' },
            virtualFolders: [{ id: 'ai-bm-1', name: 'Leak Attempt', parentFolderId: 'f-secret', itemIds: ['bm-public-root'] }],
          },
          consentGranted: true,
          selectedFolderId: 'f-secret-sub',
          privateFolderIds: privateSet,
          privateTooltip: boardMessages['zh-CN'].privateFolderTooltip,
          active: true,
          locale: 'zh-CN',
          onSelectOverview: vi.fn(),
          onSelectFolder: vi.fn(),
          onSelectAiFolder: vi.fn(),
        }),
      )));

      const classicSecretBtn = document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="f-secret"]')!;
      const classicSecretSubBtn = document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="f-secret-sub"]')!;
      expect(classicSecretBtn.getAttribute('data-private-folder')).toBe('true');
      expect(classicSecretBtn.querySelector('.board-private-lock-icon')).not.toBeNull();
      expect(classicSecretSubBtn.getAttribute('data-private-folder')).toBe('true');
      expect(classicSecretSubBtn.querySelector('.board-private-lock-icon')).not.toBeNull();

      const aiSecretBtn = document.querySelector<HTMLButtonElement>('.board-ai-bookmark-sidebar [data-bookmark-folder-id="f-secret"]')!;
      expect(aiSecretBtn.getAttribute('data-private-folder')).toBe('true');
      expect(aiSecretBtn.querySelector('.board-private-lock-icon')).not.toBeNull();
      expect(aiSecretBtn.querySelector('.ai-bookmark-added-badge')).toBeNull();
      expect(document.querySelector('.board-ai-bookmark-sidebar [data-ai-bookmark-folder-id="ai-bm-1"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }

    // Turning off removes the folder from localHandles cleanly
    await setPrivateBookmarkFolder('f-secret', false);
    expect(await getPrivateBookmarkFolderIds()).toEqual([]);
  });
});
