import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_PRIVATE_PROJECTS_HANDLE_ID,
  getPrivateProjectIds,
  recordAiHealthSuccess,
  setPrivateBookmarkFolder,
  setPrivateProject,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  changeSettings, createBoardGroup, createProject, saveAiSecret, savePage,
} from '../src/core/db/library';
import background from '../src/entrypoints/background';
import { Board } from '../src/ui/board';
import { BoardDirectoryMenu } from '../src/ui/board-directory-menu';
import { boardMessages } from '../src/ui/board-messages';
import { BoardSidebar } from '../src/ui/board-sidebar';
import { BoardBookmarkDragProvider, BoardBookmarkSidebar } from '../src/ui/browser-bookmarks';
import { messages } from '../src/ui/messages';

afterEach(async () => {
  await Promise.all([
    db.projects.clear(),
    db.boardGroups.clear(),
    db.items.clear(),
    db.notes.clear(),
    db.settings.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupDom(lang: 'en' | 'zh-CN' = 'zh-CN') {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', { language: lang, platform: 'MacIntel' });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!window.HTMLElement.prototype.scrollIntoView) {
    window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  const DialogProto = (window as unknown as { HTMLDialogElement?: { prototype: Record<string, unknown> } }).HTMLDialogElement?.prototype
    ?? window.HTMLElement.prototype as unknown as Record<string, unknown>;
  DialogProto.showModal ??= function showModal(this: HTMLElement) { this.setAttribute('open', ''); };
  DialogProto.close ??= function close(this: HTMLElement) { this.removeAttribute('open'); };
  return { document, window, container: document.getElementById('root')! };
}

async function flushUi() {
  for (let i = 0; i < 8; i += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
}

const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });

describe('Board project privacy mode (storage, UI, and zero-leak AI enforcement)', () => {
  it('persists private project IDs strictly in localHandles and renders lock indicator in BoardSidebar', async () => {
    expect(await getPrivateProjectIds()).toEqual([]);
    await setPrivateProject('p-secret', true);
    expect(await getPrivateProjectIds()).toEqual(['p-secret']);
    expect(await db.localHandles.get(AI_PRIVATE_PROJECTS_HANDLE_ID)).toBeTruthy();

    const { document, container } = setupDom('zh-CN');
    const root = createRoot(container);
    const projects = [
      { id: 'p-secret', name: '私人财务', description: '', icon: 'folder', pinned: false, sortOrder: 0, coverItemIds: [], visibility: 'private' as const, archivedAt: null, createdAt: 1, updatedAt: 1, deletedAt: null },
      { id: 'p-public', name: '前端工程', description: '', icon: 'folder', pinned: false, sortOrder: 1, coverItemIds: [], visibility: 'private' as const, archivedAt: null, createdAt: 1, updatedAt: 1, deletedAt: null },
    ];
    try {
      await act(async () => root.render(createElement(BoardSidebar, {
        inert: false,
        aiVerified: true,
        aiMode: true,
        aiAssignedCountsByProject: new Map([['p-secret', 3], ['p-public', 2]]),
        privateProjectIds: new Set(['p-secret']),
        view: 'boards',
        section: 'active',
        category: 'all',
        showingDashboard: false,
        projects,
        activeItemCount: 5,
        activeCounts: { dashboardCount: 0, inboxCount: 0, byProject: new Map([['p-secret', 2], ['p-public', 3]]) },
        dragProject: undefined,
        words: [],
        locale: 'zh-CN',
        messages: boardMessages['zh-CN'],
        shared: messages['zh-CN'],
        onReturnToSidePanel: vi.fn(),
        onChangeAiMode: vi.fn(),
        onChangeView: vi.fn(),
        onChangeSection: vi.fn(),
        onSelectProject: vi.fn(),
        onStartProjectDrag: vi.fn(),
        onSelectBookmarkFolder: vi.fn(),
        onShowDirectoryMenu: vi.fn(),
        onStartCreate: vi.fn(),
      })));

      const secretBtn = document.querySelector<HTMLButtonElement>('[data-project-order-id="p-secret"]')!;
      const publicBtn = document.querySelector<HTMLButtonElement>('[data-project-order-id="p-public"]')!;
      expect(secretBtn.getAttribute('data-private-folder')).toBe('true');
      expect(secretBtn.querySelector('.board-private-lock-icon')).not.toBeNull();
      // Private project must suppress any +N AI badge and keep base count only
      expect(secretBtn.querySelector('.ai-bookmark-added-badge')).toBeNull();
      expect(secretBtn.querySelector('.board-nav-count')?.textContent).toBe('2');

      expect(publicBtn.hasAttribute('data-private-folder')).toBe(false);
      expect(publicBtn.querySelector('.ai-bookmark-added-badge')?.textContent).toBe('+2');
      expect(publicBtn.querySelector('.board-nav-count')?.textContent).toBe('5');
    } finally {
      await act(async () => root.unmount());
    }

    await setPrivateProject('p-secret', false);
    expect(await getPrivateProjectIds()).toEqual([]);
  });

  it('blocks all background AI handlers from reading private project boards or private bookmark folders (0 outbound requests)', async () => {
    const extensionId = 'dotmark-privacy-bg-test';
    const extensionOrigin = `chrome-extension://${extensionId}/`;
    type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
    let onMessage: MessageListener | undefined;
    let publicProjectIdRef = '';
    const fetchSpy = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      // Ensure private content never leaks into any AI payload
      expect(body).not.toContain('绝密财务');
      expect(body).not.toContain('secret-vault.example');
      expect(body).not.toContain('机密报表');
      const isBoardLens = body.includes('assignments');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: JSON.stringify(
                isBoardLens
                  ? { assignments: [{ itemId: 'I1', projectId: 'P1' }] }
                  : { projectId: publicProjectIdRef, reason: 'Public match' },
              ),
            },
          }],
        }),
      };
    });

    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('chrome', {
      runtime: {
        id: extensionId,
        getURL: (path: string) => `${extensionOrigin}${path}`,
        getContexts: vi.fn(async () => []),
        sendMessage: vi.fn(async () => undefined),
        onInstalled: noopEvent(),
        onStartup: noopEvent(),
        onUpdateAvailable: noopEvent(),
        onMessage: { addListener: vi.fn((fn: MessageListener) => { onMessage = fn; }), removeListener: vi.fn() },
      },
      storage: { session: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}), remove: vi.fn(async () => {}) }, onChanged: noopEvent() },
      permissions: { contains: vi.fn(async () => true), onAdded: noopEvent(), onRemoved: noopEvent() },
      sidePanel: { setPanelBehavior: vi.fn(async () => {}), setOptions: vi.fn(async () => {}), open: vi.fn(async () => {}), onOpened: noopEvent(), onClosed: noopEvent() },
      action: { onClicked: noopEvent() },
      commands: { onCommand: noopEvent() },
      contextMenus: { removeAll: vi.fn(async () => {}), create: vi.fn(), onClicked: noopEvent() },
      alarms: { create: vi.fn(), onAlarm: noopEvent() },
      tabs: {
        query: vi.fn(async () => []),
        get: vi.fn(async () => ({ id: 7, windowId: 1, url: 'https://secret-vault.example/report', title: '机密报表', active: true })),
        onCreated: noopEvent(), onUpdated: noopEvent(), onRemoved: noopEvent(), onAttached: noopEvent(), onActivated: noopEvent(),
      },
      scripting: { executeScript: vi.fn(async () => [{ result: [{ id: 'B1', text: '机密正文' }] }]) },
      omnibox: { setDefaultSuggestion: vi.fn(), onInputStarted: noopEvent(), onInputChanged: noopEvent(), onInputCancelled: noopEvent(), onInputEntered: noopEvent() },
    });

    background.main();
    expect(onMessage).toBeDefined();

    const aiConfig = {
      provider: 'openai' as const,
      apiKey: 'sk-privacy-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };
    await saveAiSecret(aiConfig);
    await recordAiHealthSuccess(aiConfig);
    await changeSettings({
      language: 'zh-CN',
      aiFeatures: { autoClassify: 'manual', summary: true, noteGen: true, organizeBoard: true, organizeBookmarks: true },
    });

    const privateProject = await createProject('绝密财务');
    const publicProject = await createProject('公开资料');
    publicProjectIdRef = publicProject.id;
    const privateGroup = await createBoardGroup(privateProject.id, '私人账单');
    const privateItem = await savePage({
      url: 'https://secret-vault.example/report',
      title: '机密报表',
      summary: '私人数据',
      siteName: 'secret-vault.example',
      coverUrl: '',
      faviconUrl: '',
    }, privateProject.id);
    const unsortedItem = await savePage({
      url: 'https://public-docs.example/guide',
      title: '公开指南',
      summary: '文档',
      siteName: 'public-docs.example',
      coverUrl: '',
      faviconUrl: '',
    }, null);

    await setPrivateProject(privateProject.id, true);
    await setPrivateBookmarkFolder('f-bm-secret', true);

    const dispatch = (message: Record<string, unknown>) => new Promise<{ ok: boolean; data?: unknown; error?: string }>(resolve => {
      onMessage!(message, { id: extensionId, url: `${extensionOrigin}board.html` } as chrome.runtime.MessageSender, resolve);
    });

    // 1. DOTMARK_AI_GROUP_PROJECT on private project -> returns empty moves with 0 fetch calls
    const groupReply = await dispatch({
      type: 'DOTMARK_AI_GROUP_PROJECT',
      projectId: privateProject.id,
      projectName: privateProject.name,
      items: [{ id: privateItem.id, title: privateItem.title, url: privateItem.url, summary: privateItem.summary }],
      groups: [{ id: privateGroup.id, name: privateGroup.name }],
    });
    expect(groupReply.ok).toBe(true);
    expect((groupReply.data as { moves: unknown[] }).moves).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 2. DOTMARK_AI_ORGANIZE_BOARD scoped to private project -> empty with 0 fetch calls
    const organizePrivateReply = await dispatch({ type: 'DOTMARK_AI_ORGANIZE_BOARD', projectId: privateProject.id });
    expect(organizePrivateReply.ok).toBe(true);
    expect((organizePrivateReply.data as { moves: unknown[] }).moves).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 3. DOTMARK_AI_SUMMARIZE_ITEM on item inside private project -> blocked with 0 fetch calls
    const sumReply = await dispatch({ type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: privateItem.id, url: privateItem.url, apply: false });
    expect(sumReply.ok).toBe(false);
    expect(sumReply.error).toBe('AI_FEATURE_DISABLED');
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 4. DOTMARK_AI_GENERATE_NOTE on item inside private project -> blocked with 0 fetch calls
    const noteReply = await dispatch({ type: 'DOTMARK_AI_GENERATE_NOTE', itemId: privateItem.id, tabId: 7, url: privateItem.url });
    expect(noteReply.ok).toBe(false);
    expect(noteReply.error).toBe('AI_FEATURE_DISABLED');
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 5. DOTMARK_AI_CLASSIFY_ITEM on item inside private project -> returns null without calling AI
    const classifyPrivateReply = await dispatch({ type: 'DOTMARK_AI_CLASSIFY_ITEM', itemId: privateItem.id });
    expect(classifyPrivateReply.ok).toBe(true);
    expect((classifyPrivateReply.data as { projectId: string | null }).projectId).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 6. DOTMARK_AI_ORGANIZE_FOLDER on private bookmark folder -> returns empty groups with 0 fetch calls
    const organizeBmFolderReply = await dispatch({
      type: 'DOTMARK_AI_ORGANIZE_FOLDER',
      folderId: 'f-bm-secret',
      folderTitle: '私人书签',
      bookmarks: [{ id: 'bm-1', title: '机密', url: 'https://secret-vault.example/bm', parentId: 'f-bm-secret', subfolderPath: '' }],
      existingSubfolders: [],
    });
    expect(organizeBmFolderReply.ok).toBe(true);
    expect((organizeBmFolderReply.data as { groups: unknown[] }).groups).toEqual([]);
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // 7. DOTMARK_AI_BOARD_LENS strips private projects & items even if caller passed them (fetchSpy asserts zero private tokens in payload)
    const lensReply = await dispatch({
      type: 'DOTMARK_AI_BOARD_LENS',
      scopeKey: 'ai-perspective',
      items: [
        { id: unsortedItem.id, title: unsortedItem.title, url: unsortedItem.url, summary: unsortedItem.summary, projectId: null, readState: 'unread', updatedAt: 1 },
        { id: privateItem.id, title: privateItem.title, url: privateItem.url, summary: privateItem.summary, projectId: privateProject.id, readState: 'unread', updatedAt: 1 },
      ],
      projects: [
        { id: publicProject.id, name: publicProject.name },
        { id: privateProject.id, name: privateProject.name },
      ],
      force: true,
    });
    expect(lensReply.ok).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // 8. DOTMARK_AI_CLASSIFY_ITEM on unsorted item excludes private projects from candidate list
    const classifyUnsortedReply = await dispatch({ type: 'DOTMARK_AI_CLASSIFY_ITEM', itemId: unsortedItem.id });
    expect(classifyUnsortedReply.ok).toBe(true);
    expect((classifyUnsortedReply.data as { projectId: string | null }).projectId).toBe(publicProject.id);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('allows toggling project privacy via right-click in Board and hides AI Group button on private project', async () => {
    const { document, window, container } = setupDom('zh-CN');
    const aiConfig = {
      provider: 'openai' as const,
      apiKey: 'sk-ui-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };
    await saveAiSecret(aiConfig);
    await recordAiHealthSuccess(aiConfig);
    await changeSettings({ language: 'zh-CN' });

    const project = await createProject('研发项目');
    await createBoardGroup(project.id, '核心文档');
    await savePage({
      url: 'https://dev.example/spec',
      title: '架构文档',
      summary: '设计规范',
      siteName: 'dev.example',
      coverUrl: '',
      faviconUrl: '',
    }, project.id);

    vi.stubGlobal('chrome', {
      runtime: { id: 'ext', getURL: (p: string) => `chrome-extension://ext/${p}`, sendMessage: vi.fn(async () => ({ ok: true })) },
      permissions: { contains: vi.fn(async () => false), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: { session: { get: vi.fn(async () => ({})) }, onChanged: noopEvent() },
      tabs: { getCurrent: vi.fn(async () => undefined), query: vi.fn(async () => []), onAttached: noopEvent(), onRemoved: noopEvent(), onCreated: noopEvent(), onActivated: noopEvent() },
      windows: { getCurrent: vi.fn(async () => undefined) },
    });

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Board)));
      await flushUi();

      // Open project and verify AI Group button is visible before marking private
      const projectBtn = document.querySelector<HTMLButtonElement>(`[data-project-order-id="${project.id}"]`)!;
      expect(projectBtn).not.toBeNull();
      await act(async () => { projectBtn.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="project-ai-group-btn"]')).not.toBeNull();

      // Right-click project -> click 设为隐私模式
      await act(async () => {
        projectBtn.dispatchEvent(Object.assign(new window.Event('contextmenu', { bubbles: true, cancelable: true }), { clientX: 40, clientY: 60 }));
      });
      await flushUi();
      const privacyMenuBtn = document.querySelector<HTMLButtonElement>('[data-testid="directory-menu-privacy"]')!;
      expect(privacyMenuBtn).not.toBeNull();
      expect(privacyMenuBtn.textContent).toContain('设为隐私模式');
      await act(async () => { privacyMenuBtn.click(); });
      await flushUi();

      // Project is persisted private, shows lock icon, and hides AI Group button
      expect(await getPrivateProjectIds()).toEqual([project.id]);
      expect(projectBtn.getAttribute('data-private-folder')).toBe('true');
      expect(projectBtn.querySelector('.board-private-lock-icon')).not.toBeNull();
      expect(document.querySelector('[data-testid="project-ai-group-btn"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('Classic mode bookmarks folder & subfolder creation', () => {
  it('renders + new folder button in left folder tree and supports right-click new subfolder on root and nested folders', async () => {
    const { document, window, container } = setupDom('zh-CN');
    const bar: chrome.bookmarks.BookmarkTreeNode = {
      id: '1',
      parentId: '0',
      title: '书签栏',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [
        {
          id: 'f-dev',
          parentId: '1',
          title: '开发资料',
          syncing: false,
          children: [],
        },
      ],
    };
    const onCreateFolder = vi.fn();
    const onContextMenu = vi.fn();
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(BoardBookmarkDragProvider, {
        children: createElement(BoardBookmarkSidebar, {
          roots: [bar],
          barLabel: '书签栏',
          newFolderLabel: '新建文件夹',
          locale: 'zh-CN',
          onSelectFolder: vi.fn(),
          onCreateFolder,
          onFolderContextMenu: onContextMenu,
        }),
      })));

      // 1. Clickable '+' button on the left bookmark tree root row
      const addBtn = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-bookmark-folder"]')!;
      expect(addBtn).not.toBeNull();
      await act(async () => { addBtn.click(); });
      expect(onCreateFolder).toHaveBeenCalledTimes(1);

      // 2. Right-click root '书签栏' passes canEdit: false so menu only shows New Subfolder
      const rootBtn = document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="1"]')!;
      await act(async () => {
        rootBtn.dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true }));
      });
      expect(onContextMenu).toHaveBeenLastCalledWith(expect.anything(), { id: '1', title: '书签栏', canEdit: false });

      // 3. BoardDirectoryMenu for non-editable root renders ONLY create-subfolder (no rename/privacy/delete)
      const onChoose = vi.fn();
      await act(async () => root.render(createElement(BoardDirectoryMenu, {
        anchor: { target: { kind: 'bookmark', id: '1', title: '书签栏', canEdit: false }, trigger: rootBtn, x: 20, y: 20 },
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onChoose,
      })));
      const rootMenuButtons = [...document.querySelectorAll<HTMLButtonElement>('.board-directory-menu button')];
      expect(rootMenuButtons).toHaveLength(1);
      expect(rootMenuButtons[0]?.dataset.testid).toBe('directory-menu-create-subfolder');
      expect(rootMenuButtons[0]?.dataset.danger).toBeUndefined();
      expect(rootMenuButtons[0]?.textContent).toContain('新建子文件夹');
      await act(async () => { rootMenuButtons[0]!.click(); });
      expect(onChoose).toHaveBeenCalledWith('create-subfolder');

      // 4. BoardDirectoryMenu for editable subfolder renders create-subfolder, rename, privacy, and danger delete
      const subBtn = document.createElement('button');
      await act(async () => root.render(createElement(BoardDirectoryMenu, {
        anchor: { target: { kind: 'bookmark', id: 'f-dev', title: '开发资料' }, trigger: subBtn, x: 20, y: 20 },
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onChoose,
      })));
      const subMenuButtons = [...document.querySelectorAll<HTMLButtonElement>('.board-directory-menu button')];
      expect(subMenuButtons).toHaveLength(4);
      expect(subMenuButtons[0]?.dataset.testid).toBe('directory-menu-create-subfolder');
      expect(subMenuButtons[2]?.dataset.testid).toBe('directory-menu-privacy');
      expect(subMenuButtons[3]?.dataset.danger).toBe('true');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('creates root folders and nested subfolders directly in chrome.bookmarks from the full-screen Board sidebar', async () => {
    const { document, window, container } = setupDom('zh-CN');
    await changeSettings({ language: 'zh-CN' });

    type Node = chrome.bookmarks.BookmarkTreeNode;
    let nextId = 50;
    const bar: Node = {
      id: '1',
      parentId: '0',
      title: '书签栏',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [
        { id: 'f-parent', parentId: '1', title: '设计参考', syncing: false, children: [] },
      ],
    };
    const tree: Node[] = [{ id: '0', title: '', syncing: false, children: [bar] }];
    const listeners: Array<() => void> = [];
    const findNode = (nodes: Node[], id: string): Node | undefined => {
      for (const n of nodes) {
        if (n.id === id) return n;
        if (n.children) {
          const hit = findNode(n.children, id);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const createSpy = vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
      const parent = findNode(tree, details.parentId ?? '1');
      if (!parent) throw new Error('PARENT_NOT_FOUND');
      parent.children ??= [];
      const created: Node = { id: `f-${nextId++}`, parentId: parent.id, title: details.title ?? '', syncing: false, children: [] };
      parent.children.push(created);
      for (const fn of listeners) fn();
      return created;
    });
    const bmEvent = () => ({
      addListener: vi.fn((fn: () => void) => { listeners.push(fn); }),
      removeListener: vi.fn(),
    });

    vi.stubGlobal('chrome', {
      runtime: { id: 'ext', getURL: (p: string) => `chrome-extension://ext/${p}`, sendMessage: vi.fn(async () => ({ ok: true })) },
      permissions: { contains: vi.fn(async () => true), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: { session: { get: vi.fn(async () => ({})) }, onChanged: noopEvent() },
      tabs: { getCurrent: vi.fn(async () => undefined), query: vi.fn(async () => []), onAttached: noopEvent(), onRemoved: noopEvent(), onCreated: noopEvent(), onActivated: noopEvent() },
      windows: { getCurrent: vi.fn(async () => undefined) },
      bookmarks: {
        getTree: vi.fn(async () => structuredClone(tree)),
        get: vi.fn(async (id: string) => {
          const hit = findNode(tree, id);
          return hit ? [structuredClone(hit)] : [];
        }),
        create: createSpy,
        onCreated: bmEvent(),
        onRemoved: bmEvent(),
        onChanged: bmEvent(),
        onMoved: bmEvent(),
        onChildrenReordered: bmEvent(),
        onImportEnded: bmEvent(),
      },
    });

    const setInputValue = (input: HTMLInputElement, value: string) => {
      input.value = value;
      const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
      const props = propsKey ? (input as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propsKey] : undefined;
      props?.onChange?.({ target: input, currentTarget: input });
    };

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(BoardBookmarkDragProvider, { children: createElement(Board) })));
      await flushUi();

      // Switch to Favorites (收藏夹) view
      const favBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-view-switch button')]
        .find(b => b.textContent?.includes('收藏夹'))!;
      await act(async () => { favBtn.click(); });
      await flushUi();

      // 1. Click '+' button next to 书签栏 in left folder tree to create a root folder
      const addRootBtn = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-new-bookmark-folder"]')!;
      expect(addRootBtn).not.toBeNull();
      await act(async () => { addRootBtn.click(); });
      await flushUi();

      const createInput = document.querySelector<HTMLInputElement>('#create-item-name')!;
      expect(createInput).not.toBeNull();
      await act(async () => { setInputValue(createInput, '常用工具'); });
      await act(async () => {
        createInput.closest('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      await flushUi();
      expect(createSpy).toHaveBeenCalledWith({ parentId: '1', title: '常用工具' });

      // 2. Right-click '设计参考' in the left folder tree -> 新建子文件夹
      const parentBtn = document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="f-parent"]')!;
      expect(parentBtn).not.toBeNull();
      await act(async () => {
        parentBtn.dispatchEvent(Object.assign(new window.Event('contextmenu', { bubbles: true, cancelable: true }), { clientX: 40, clientY: 80 }));
      });
      await flushUi();

      const createSubBtn = document.querySelector<HTMLButtonElement>('[data-testid="directory-menu-create-subfolder"]')!;
      expect(createSubBtn).not.toBeNull();
      await act(async () => { createSubBtn.click(); });
      await flushUi();

      const subInput = document.querySelector<HTMLInputElement>('#board-directory-name')!;
      expect(subInput).not.toBeNull();
      expect(subInput.value).toBe('');
      await act(async () => { setInputValue(subInput, '图标库'); });
      await act(async () => {
        subInput.closest('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      await flushUi();

      expect(createSpy).toHaveBeenCalledWith({ parentId: 'f-parent', title: '图标库' });
      const createdSub = findNode(tree, 'f-parent')?.children?.find(c => c.title === '图标库');
      expect(createdSub).toBeDefined();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
