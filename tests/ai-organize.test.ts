import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiOrganizeBoardPlan, AiOrganizeBookmarkPlan } from '../src/core/ai/types';
import { db } from '../src/core/db/database';
import {
  changeSettings, clearAiSecret, createBoardGroup, createProject, listProjects, moveSavedPagesToGroup,
  saveAiSecret, savePage,
} from '../src/core/db/library';
import {
  AiOrganizeModal, collectEditableBookmarksForAi, type AiOrganizeModalState,
} from '../src/ui/ai-organize-modal';
import { Board } from '../src/ui/board';
import { boardMessages } from '../src/ui/board-messages';

function setupDom(language: 'en' | 'zh-CN' = 'en') {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('navigator', { language, platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

afterEach(async () => {
  await Promise.all([
    db.items.clear(),
    db.notes.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.settings.clear(),
    db.localSecrets.clear(),
  ]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function bmNode(
  node: Omit<chrome.bookmarks.BookmarkTreeNode, 'syncing'> & { syncing?: boolean },
): chrome.bookmarks.BookmarkTreeNode {
  return { syncing: false, ...node };
}

describe('collectEditableBookmarksForAi', () => {
  it('flattens editable bookmarks and folders while skipping unmodifiable and non-web entries', () => {
    const tree: chrome.bookmarks.BookmarkTreeNode[] = [
      bmNode({
        id: '0',
        title: '',
        children: [
          bmNode({
            id: '1',
            parentId: '0',
            title: 'Bookmarks bar',
            folderType: 'bookmarks-bar',
            children: [
              bmNode({ id: 'b1', parentId: '1', title: 'React Docs', url: 'https://react.dev/learn' }),
              bmNode({ id: 'b-js', parentId: '1', title: 'Bookmarklet', url: 'javascript:alert(1)' }),
              bmNode({
                id: 'f1',
                parentId: '1',
                title: 'Dev',
                children: [
                  bmNode({ id: 'b2', parentId: 'f1', title: 'MDN', url: 'https://developer.mozilla.org/' }),
                ],
              }),
              bmNode({
                id: 'f-managed',
                parentId: '1',
                title: 'Managed',
                unmodifiable: 'managed',
                children: [
                  bmNode({ id: 'b3', parentId: 'f-managed', title: 'Locked', url: 'https://corp.example/' }),
                ],
              }),
            ],
          }),
        ],
      }),
    ];

    const result = collectEditableBookmarksForAi(tree);
    expect(result.bookmarksBarId).toBe('1');
    expect(result.folders).toEqual([
      { id: '1', title: 'Bookmarks bar', path: 'Bookmarks bar' },
      { id: 'f1', title: 'Dev', path: 'Bookmarks bar / Dev' },
    ]);
    expect(result.bookmarks).toEqual([
      { id: 'b1', title: 'React Docs', url: 'https://react.dev/learn', parentId: '1', folderPath: 'Bookmarks bar' },
      { id: 'b2', title: 'MDN', url: 'https://developer.mozilla.org/', parentId: 'f1', folderPath: 'Bookmarks bar / Dev' },
    ]);
  });
});

describe('AiOrganizeModal', () => {
  it('renders loading, empty, and error states and supports Escape and close button', async () => {
    const { document, window } = setupDom('en');
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;
    const onClose = vi.fn();

    const renderState = async (state: AiOrganizeModalState) => {
      await act(async () => {
        root.render(createElement(AiOrganizeModal, { state, messages: t, onClose }));
      });
    };

    try {
      await renderState({ status: 'loading', mode: 'board' });
      expect(document.querySelector('[role="dialog"]')?.getAttribute('aria-modal')).toBe('true');
      expect(document.querySelector('.ai-organize-heading h2')?.textContent).toBe(t.aiOrganizeBoardTitle);
      expect(document.querySelector('.ai-organize-state')?.textContent).toContain(t.aiOrganizeLoading);

      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      await renderState({ status: 'empty', mode: 'bookmarks' });
      expect(document.querySelector('.ai-organize-heading h2')?.textContent).toBe(t.aiOrganizeBookmarksTitle);
      expect(document.querySelector('.ai-organize-state')?.textContent).toContain(t.aiOrganizeEmpty);

      await renderState({ status: 'error', mode: 'bookmarks', message: t.aiOrganizeNeedBookmarkPerm });
      expect(document.querySelector('.ai-organize-state-error[role="alert"]')?.textContent).toContain(t.aiOrganizeNeedBookmarkPerm);

      await act(async () => {
        document.querySelector<HTMLButtonElement>('.popup-dialog-close')?.click();
      });
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('supports diff checklist selection, select-all/none, new badge, and confirm apply in board and bookmarks modes', async () => {
    const { document } = setupDom('en');
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;
    const onApplyBoard = vi.fn();
    const onApplyBookmarks = vi.fn();
    const onClose = vi.fn();

    const boardPlan: AiOrganizeBoardPlan = {
      moves: [
        {
          itemId: 'i1',
          title: 'Vitest Guide',
          url: 'https://vitest.dev/guide/',
          fromProjectId: null,
          toProjectId: 'p1',
          toProjectName: 'Engineering',
          reason: 'Testing documentation fits Engineering.',
        },
        {
          itemId: 'i2',
          title: 'Typography Handbook',
          url: 'https://design.example/type',
          fromProjectId: 'p1',
          toProjectId: null,
          toProjectName: 'Design',
          reason: 'Visual craft belongs in a new Design board.',
          createProject: true,
        },
      ],
      newProjects: ['Design'],
    };

    const bookmarkPlan: AiOrganizeBookmarkPlan = {
      moves: [
        {
          bookmarkId: 'bm1',
          title: 'Rust Book',
          url: 'https://doc.rust-lang.org/book/',
          fromParentId: '1',
          fromFolderPath: 'Bookmarks bar',
          toFolderName: 'Systems',
          reason: 'Systems language documentation.',
          createFolder: true,
        },
      ],
      newFolders: ['Systems'],
    };

    try {
      await act(async () => {
        root.render(createElement(AiOrganizeModal, {
          state: { status: 'preview', mode: 'board', plan: boardPlan },
          projectNames: new Map([['p1', 'Engineering']]),
          messages: t,
          onClose,
          onApplyBoard,
        }));
      });

      expect(document.querySelector('.ai-organize-summary-text')?.textContent).toBe(t.aiOrganizeSummary(2, 2, 1));
      const rows = [...document.querySelectorAll('.ai-organize-row')];
      expect(rows).toHaveLength(2);
      expect(rows[0]?.querySelector('.ai-organize-from')?.textContent).toBe(t.moveToInbox);
      expect(rows[0]?.querySelector('.ai-organize-to')?.textContent).toBe('Engineering');
      expect(rows[0]?.querySelector('.ai-organize-new-badge')).toBeNull();
      expect(rows[1]?.querySelector('.ai-organize-from')?.textContent).toBe('Engineering');
      expect(rows[1]?.querySelector('.ai-organize-to')?.textContent).toBe('Design');
      expect(rows[1]?.querySelector('.ai-organize-new-badge')?.textContent).toBe(t.aiOrganizeNewBadge);

      // Clear selection disables primary Apply button.
      const toggleBtn = document.querySelector<HTMLButtonElement>('.ai-organize-toggle-all')!;
      expect(toggleBtn.textContent).toBe(t.aiOrganizeSelectNone);
      await act(async () => toggleBtn.click());
      expect(toggleBtn.textContent).toBe(t.aiOrganizeSelectAll);
      const applyBtn = () => document.querySelector<HTMLButtonElement>('.ai-organize-footer .popup-panel-primary')!;
      expect(applyBtn().disabled).toBe(true);
      expect(document.querySelector('.ai-organize-summary-text')?.textContent).toBe(t.aiOrganizeSummary(0, 2, 0));

      // Re-select all, then uncheck row 0 so only row 1 is confirmed.
      await act(async () => toggleBtn.click());
      const checkboxes = [...document.querySelectorAll<HTMLInputElement>('.ai-organize-checkbox')];
      await act(async () => checkboxes[0]!.click());
      expect(document.querySelector('.ai-organize-summary-text')?.textContent).toBe(t.aiOrganizeSummary(1, 2, 1));
      expect(applyBtn().disabled).toBe(false);
      expect(applyBtn().textContent).toBe(t.aiOrganizeApply(1));

      await act(async () => applyBtn().click());
      expect(onApplyBoard).toHaveBeenCalledTimes(1);
      expect(onApplyBoard).toHaveBeenCalledWith([boardPlan.moves[1]]);

      // Render bookmarks mode preview and confirm.
      await act(async () => {
        root.render(createElement(AiOrganizeModal, {
          state: { status: 'preview', mode: 'bookmarks', plan: bookmarkPlan },
          messages: t,
          onClose,
          onApplyBookmarks,
        }));
      });
      expect(document.querySelector('.ai-organize-heading h2')?.textContent).toBe(t.aiOrganizeBookmarksTitle);
      expect(document.querySelector('.ai-organize-new-badge')?.textContent).toBe(t.aiOrganizeNewBadge);
      expect(document.querySelector('.ai-organize-from')?.textContent).toBe('Bookmarks bar');
      expect(document.querySelector('.ai-organize-to')?.textContent).toBe('Systems');
      await act(async () => applyBtn().click());
      expect(onApplyBookmarks).toHaveBeenCalledWith(bookmarkPlan.moves);

      // Verify zh-CN locale renders localized strings without hardcoded copy.
      const zh = boardMessages['zh-CN'];
      await act(async () => {
        root.render(createElement(AiOrganizeModal, {
          state: { status: 'preview', mode: 'board', plan: boardPlan },
          projectNames: new Map([['p1', '工程']]),
          messages: zh,
          onClose,
        }));
      });
      expect(document.querySelector('.ai-organize-heading h2')?.textContent).toBe(zh.aiOrganizeBoardTitle);
      expect(document.querySelector('.ai-organize-summary-text')?.textContent).toBe(zh.aiOrganizeSummary(2, 2, 1));
      expect(document.querySelector('.ai-organize-new-badge')?.textContent).toBe(zh.aiOrganizeNewBadge);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('Board AI organize integration', () => {
  it('keeps AI organize buttons disabled with guidance tooltip when unconfigured or feature switch is off', async () => {
    const { document } = setupDom('en');
    vi.stubGlobal('chrome', { runtime: { sendMessage: vi.fn() } });
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector('.board-ai-status span')?.textContent).toBe(t.aiNotConnected));

      const getButtons = () => [
        document.querySelector<HTMLButtonElement>('[data-ai-action="organize-board"]')!,
        document.querySelector<HTMLButtonElement>('[data-ai-action="organize-bookmarks"]')!,
      ] as const;

      let [boardBtn, bookmarkBtn] = getButtons();
      expect(boardBtn.disabled).toBe(true);
      expect(bookmarkBtn.disabled).toBe(true);
      expect(boardBtn.title).toBe(t.aiUnavailable);
      expect(bookmarkBtn.title).toBe(t.aiUnavailable);

      // Configure AI secret while keeping feature switches off.
      await saveAiSecret({
        provider: 'openai',
        apiKey: 'sk-test-key',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
      });
      await vi.waitFor(() => expect(document.querySelector('.board-ai-status span')?.textContent).toBe(t.aiReady));
      [boardBtn, bookmarkBtn] = getButtons();
      expect(boardBtn.disabled).toBe(true);
      expect(bookmarkBtn.disabled).toBe(true);
      expect(boardBtn.title).toBe(t.aiFeatureOff);
      expect(bookmarkBtn.title).toBe(t.aiFeatureOff);

      // Enable only organizeBoard: board button unlocks while bookmarks button stays off.
      await changeSettings({ aiFeatures: { organizeBoard: true, organizeBookmarks: false } });
      await vi.waitFor(() => expect(getButtons()[0].disabled).toBe(false));
      [boardBtn, bookmarkBtn] = getButtons();
      expect(boardBtn.title).toBe(t.organizeBoard);
      expect(bookmarkBtn.disabled).toBe(true);
      expect(bookmarkBtn.title).toBe(t.aiFeatureOff);

      await clearAiSecret();
      await vi.waitFor(() => expect(getButtons()[0].disabled).toBe(true));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('previews board moves, excludes unchecked items, creates new project, applies moves, and undoes cleanly', async () => {
    const existingProject = await createProject('Engineering');
    const group = await createBoardGroup(existingProject.id, 'Core Docs');
    const itemA = await savePage({
      url: 'https://example.com/a',
      title: 'TypeScript Patterns',
      summary: 'TS tips',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, null);
    const itemB = await savePage({
      url: 'https://example.com/b',
      title: 'Design Systems',
      summary: 'UI tokens',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, existingProject.id);
    await moveSavedPagesToGroup([itemB.id], group.id);
    const itemC = await savePage({
      url: 'https://example.com/c',
      title: 'Skip This Page',
      summary: 'Stay in inbox',
      siteName: 'Example',
      coverUrl: '',
      faviconUrl: '',
    }, null);

    await saveAiSecret({
      provider: 'openai',
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    await changeSettings({ language: 'en', aiFeatures: { organizeBoard: true, organizeBookmarks: false } });

    const plan: AiOrganizeBoardPlan = {
      moves: [
        {
          itemId: itemA.id,
          title: itemA.title,
          url: itemA.url,
          fromProjectId: null,
          toProjectId: existingProject.id,
          toProjectName: existingProject.name,
          reason: 'Belongs to Engineering.',
        },
        {
          itemId: itemB.id,
          title: itemB.title,
          url: itemB.url,
          fromProjectId: existingProject.id,
          toProjectId: null,
          toProjectName: 'Design',
          reason: 'Create a dedicated Design board.',
          createProject: true,
        },
        {
          itemId: itemC.id,
          title: itemC.title,
          url: itemC.url,
          fromProjectId: null,
          toProjectId: existingProject.id,
          toProjectName: existingProject.name,
          reason: 'Optional engineering link.',
        },
      ],
      newProjects: ['Design'],
    };

    const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.type === 'DOTMARK_AI_ORGANIZE_BOARD') return { ok: true, data: plan };
      return { ok: false, error: 'UNKNOWN' };
    });

    const { document } = setupDom('en');
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;

    try {
      await act(async () => root.render(createElement(Board)));
      const boardBtn = await vi.waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-ai-action="organize-board"]');
        expect(btn?.disabled).toBe(false);
        return btn!;
      });

      await act(async () => boardBtn.click());
      await vi.waitFor(() => expect(document.querySelectorAll('.ai-organize-row')).toHaveLength(3));
      expect(sendMessage).toHaveBeenCalledWith({ type: 'DOTMARK_AI_ORGANIZE_BOARD', projectId: undefined });

      // Uncheck the 3rd item (itemC) so only itemA and itemB move.
      const checkboxes = [...document.querySelectorAll<HTMLInputElement>('.ai-organize-checkbox')];
      await act(async () => checkboxes[2]!.click());

      const applyBtn = document.querySelector<HTMLButtonElement>('.ai-organize-footer .popup-panel-primary')!;
      expect(applyBtn.textContent).toBe(t.aiOrganizeApply(2));
      await act(async () => applyBtn.click());

      await vi.waitFor(() => expect(document.querySelector('#ai-organize-modal')).toBeNull());

      // Verify DB state after apply.
      const projectsAfterApply = await listProjects();
      const createdDesign = projectsAfterApply.find(p => p.name === 'Design');
      expect(createdDesign).toBeDefined();
      expect((await db.items.get(itemA.id))?.projectId).toBe(existingProject.id);
      expect((await db.items.get(itemB.id))?.projectId).toBe(createdDesign!.id);
      expect((await db.items.get(itemB.id))?.groupId).toBeNull();
      // Unchecked itemC stays untouched in Unsorted.
      expect((await db.items.get(itemC.id))?.projectId).toBeNull();

      // Feedback toast appears with Undo button.
      const toast = document.querySelector('[data-ai-organize-toast]')!;
      expect(toast.querySelector('[role="status"]')?.textContent).toBe(t.aiOrganizeApplied(2));
      const undoBtn = [...toast.querySelectorAll<HTMLButtonElement>('button')]
        .find(button => button.textContent === t.undo)!;
      expect(undoBtn).toBeDefined();

      // Click Undo and verify original project/group assignments restored and empty created project trashed.
      await act(async () => undoBtn.click());
      await vi.waitFor(() => expect(document.querySelector('.board-feedback [role="status"]')?.textContent).toBe(t.aiOrganizeUndone));

      expect((await db.items.get(itemA.id))?.projectId).toBeNull();
      expect((await db.items.get(itemB.id))?.projectId).toBe(existingProject.id);
      expect((await db.items.get(itemB.id))?.groupId).toBe(group.id);
      expect((await db.items.get(itemC.id))?.projectId).toBeNull();
      expect((await listProjects()).find(p => p.id === createdDesign!.id)).toBeUndefined();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('previews bookmark moves, calls chrome.bookmarks.create/move, and undoes back to original folders', async () => {
    await saveAiSecret({
      provider: 'chrome',
      apiKey: '',
      baseUrl: '',
      model: 'gemini-nano',
    });
    await changeSettings({ language: 'en', aiFeatures: { organizeBoard: false, organizeBookmarks: true } });

    const tree: chrome.bookmarks.BookmarkTreeNode[] = [
      bmNode({
        id: '0',
        title: '',
        children: [
          bmNode({
            id: '1',
            parentId: '0',
            title: 'Bookmarks bar',
            folderType: 'bookmarks-bar',
            children: [
              bmNode({ id: 'bm1', parentId: '1', title: 'React Docs', url: 'https://react.dev/' }),
              bmNode({ id: 'bm2', parentId: '1', title: 'Figma', url: 'https://www.figma.com/' }),
              bmNode({ id: 'f-dev', parentId: '1', title: 'Dev', children: [] }),
            ],
          }),
        ],
      }),
    ];

    const plan: AiOrganizeBookmarkPlan = {
      moves: [
        {
          bookmarkId: 'bm1',
          title: 'React Docs',
          url: 'https://react.dev/',
          fromParentId: '1',
          fromFolderPath: 'Bookmarks bar',
          toFolderId: 'f-dev',
          toFolderName: 'Dev',
          reason: 'Frontend framework docs.',
        },
        {
          bookmarkId: 'bm2',
          title: 'Figma',
          url: 'https://www.figma.com/',
          fromParentId: '1',
          fromFolderPath: 'Bookmarks bar',
          toFolderName: 'Design Tools',
          reason: 'Create a folder for design tools.',
          createFolder: true,
        },
      ],
      newFolders: ['Design Tools'],
    };

    const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.type === 'DOTMARK_AI_ORGANIZE_BOOKMARKS') return { ok: true, data: plan };
      return { ok: false, error: 'UNKNOWN' };
    });
    const bmCreate = vi.fn(async ({ parentId, title }: { parentId: string; title: string }) => ({
      id: 'f-created-1',
      parentId,
      title,
    }));
    const bmMove = vi.fn(async (id: string, destination: { parentId: string }) => ({ id, ...destination }));
    const bmGetChildren = vi.fn(async () => []);
    const bmRemove = vi.fn(async () => undefined);
    const permContains = vi.fn(async () => false);
    const permRequest = vi.fn(async () => true);

    const { document } = setupDom('en');
    vi.stubGlobal('chrome', {
      runtime: { sendMessage },
      permissions: { contains: permContains, request: permRequest },
      bookmarks: {
        getTree: vi.fn(async () => tree),
        create: bmCreate,
        move: bmMove,
        getChildren: bmGetChildren,
        remove: bmRemove,
      },
    });
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;

    try {
      await act(async () => root.render(createElement(Board)));
      const bookmarkBtn = await vi.waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-ai-action="organize-bookmarks"]');
        expect(btn?.disabled).toBe(false);
        return btn!;
      });

      await act(async () => bookmarkBtn.click());
      await vi.waitFor(() => expect(document.querySelectorAll('.ai-organize-row')).toHaveLength(2));
      expect(permContains).toHaveBeenCalledWith({ permissions: ['bookmarks'] });
      expect(permRequest).toHaveBeenCalledWith({ permissions: ['bookmarks'] });
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'DOTMARK_AI_ORGANIZE_BOOKMARKS',
        bookmarks: [
          { id: 'bm1', title: 'React Docs', url: 'https://react.dev/', parentId: '1', folderPath: 'Bookmarks bar' },
          { id: 'bm2', title: 'Figma', url: 'https://www.figma.com/', parentId: '1', folderPath: 'Bookmarks bar' },
        ],
        folders: [
          { id: '1', title: 'Bookmarks bar', path: 'Bookmarks bar' },
          { id: 'f-dev', title: 'Dev', path: 'Bookmarks bar / Dev' },
        ],
      });

      const applyBtn = document.querySelector<HTMLButtonElement>('.ai-organize-footer .popup-panel-primary')!;
      await act(async () => applyBtn.click());
      await vi.waitFor(() => expect(document.querySelector('#ai-organize-modal')).toBeNull());

      expect(bmCreate).toHaveBeenCalledWith({ parentId: '1', title: 'Design Tools' });
      expect(bmMove).toHaveBeenNthCalledWith(1, 'bm1', { parentId: 'f-dev' });
      expect(bmMove).toHaveBeenNthCalledWith(2, 'bm2', { parentId: 'f-created-1' });

      const toast = document.querySelector('[data-ai-organize-toast]')!;
      expect(toast.querySelector('[role="status"]')?.textContent).toBe(t.aiOrganizeApplied(2));
      const undoBtn = [...toast.querySelectorAll<HTMLButtonElement>('button')]
        .find(button => button.textContent === t.undo)!;

      await act(async () => undoBtn.click());
      await vi.waitFor(() => expect(document.querySelector('.board-feedback [role="status"]')?.textContent).toBe(t.aiOrganizeUndone));

      expect(bmMove).toHaveBeenNthCalledWith(3, 'bm1', { parentId: '1' });
      expect(bmMove).toHaveBeenNthCalledWith(4, 'bm2', { parentId: '1' });
      expect(bmGetChildren).toHaveBeenCalledWith('f-created-1');
      expect(bmRemove).toHaveBeenCalledWith('f-created-1');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('shows permission error in modal when bookmarks permission is denied', async () => {
    await saveAiSecret({ provider: 'chrome', apiKey: '', baseUrl: '', model: 'gemini-nano' });
    await changeSettings({ language: 'en', aiFeatures: { organizeBoard: false, organizeBookmarks: true } });

    const { document } = setupDom('en');
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: vi.fn() },
      permissions: { contains: vi.fn(async () => false), request: vi.fn(async () => false) },
    });
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;

    try {
      await act(async () => root.render(createElement(Board)));
      const bookmarkBtn = await vi.waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-ai-action="organize-bookmarks"]');
        expect(btn?.disabled).toBe(false);
        return btn!;
      });

      await act(async () => bookmarkBtn.click());
      await vi.waitFor(() => expect(document.querySelector('.ai-organize-state-error')?.textContent).toContain(t.aiOrganizeNeedBookmarkPerm));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('handles empty plan and backend error replies cleanly in Organize board modal', async () => {
    await saveAiSecret({ provider: 'chrome', apiKey: '', baseUrl: '', model: 'gemini-nano' });
    await changeSettings({ language: 'en', aiFeatures: { organizeBoard: true, organizeBookmarks: false } });

    const sendMessage = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { moves: [], newProjects: [] } })
      .mockResolvedValueOnce({ ok: false, error: 'AI_AUTH_FAILED' });

    const { document } = setupDom('en');
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;

    try {
      await act(async () => root.render(createElement(Board)));
      const boardBtn = await vi.waitFor(() => {
        const btn = document.querySelector<HTMLButtonElement>('[data-ai-action="organize-board"]');
        expect(btn?.disabled).toBe(false);
        return btn!;
      });

      await act(async () => boardBtn.click());
      await vi.waitFor(() => expect(document.querySelector('.ai-organize-state')?.textContent).toContain(t.aiOrganizeEmpty));
      await act(async () => document.querySelector<HTMLButtonElement>('.popup-dialog-close')?.click());
      expect(document.querySelector('#ai-organize-modal')).toBeNull();

      await act(async () => boardBtn.click());
      await vi.waitFor(() => expect(document.querySelector('.ai-organize-state-error')?.textContent).toContain(t.aiOrganizeFailed));
    } finally {
      await act(async () => root.unmount());
    }
  });
});
