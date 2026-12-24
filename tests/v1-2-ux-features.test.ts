import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setPrivateBookmarkFolder, setPrivateProject } from '../src/core/ai';
import { db } from '../src/core/db/database';
import { createProject, savePage } from '../src/core/db/library';
import type { Item, Note, NoteAnchor, Project } from '../src/core/db/types';
import { computeTreeMultiSelect } from '../src/ui/ai-tree-connector';
import { Board } from '../src/ui/board';
import { BoardAiTreeModal } from '../src/ui/board-ai-tree-modal';
import { boardMessages } from '../src/ui/board-messages';
import { BookmarkFolderAiModal } from '../src/ui/bookmark-folder-ai-modal';
import { messages } from '../src/ui/messages';
import { PopupNoteView } from '../src/ui/popup-panels';
import { PureNotePanel } from '../src/ui/pure-note-panel';

function setupDom() {
  const { window, document } = parseHTML('<!doctype html><html lang="zh-CN"><body><div id="root"></div></body></html>');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Event', window.Event);
  vi.stubGlobal('navigator', { platform: 'MacIntel', language: 'zh-CN' });
  Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  if (!window.HTMLElement.prototype.scrollIntoView) {
    window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  const DialogProto = (window as unknown as { HTMLDialogElement?: { prototype: Record<string, unknown> } }).HTMLDialogElement?.prototype
    ?? window.HTMLElement.prototype as unknown as Record<string, unknown>;
  DialogProto.showModal ??= function showModal(this: HTMLElement) { this.setAttribute('open', ''); };
  DialogProto.close ??= function close(this: HTMLElement) { this.removeAttribute('open'); };
  return { window, document };
}

function triggerReactInput(textarea: HTMLTextAreaElement, value: string) {
  textarea.value = value;
  const propsKey = Object.keys(textarea).find(k => k.startsWith('__reactProps$'));
  const props = propsKey ? (textarea as unknown as Record<string, { onChange?: (e: unknown) => void }>)[propsKey] : undefined;
  props?.onChange?.({ currentTarget: textarea, target: textarea });
}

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

describe('v1.2 UX features: privacy main-window banner, AI modal multi-select, sidepanel note undo & resizer', () => {
  it('renders frosted gray privacy frame and banner in main workspace for private projects and private bookmark folders (including children)', async () => {
    const { document } = setupDom();
    const privateProj = await createProject('PrivateVault');
    const publicProj = await createProject('PublicBoard');
    await savePage({
      url: 'https://secret.example.com/doc', title: 'Secret Doc', summary: '', siteName: 'secret.example.com',
      coverUrl: '', faviconUrl: '',
    }, privateProj.id);
    await setPrivateProject(privateProj.id, true);
    await setPrivateBookmarkFolder('bm-private', true);

    const bookmarkTree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: '书签栏',
        syncing: false,
        children: [
          {
            id: 'bm-private',
            parentId: '1',
            title: '隐私书签夹',
            syncing: false,
            children: [{
              id: 'bm-private-child',
              parentId: 'bm-private',
              title: '子目录',
              syncing: false,
              children: [{
                id: 'bm-leaf-1',
                parentId: 'bm-private-child',
                title: 'Sensitive Bookmark',
                url: 'https://private.example.com/page',
                syncing: false,
              }],
            }],
          },
          {
            id: 'bm-public',
            parentId: '1',
            title: '公开书签夹',
            syncing: false,
            children: [],
          },
        ],
      }],
    }];

    vi.stubGlobal('chrome', {
      bookmarks: {
        getTree: vi.fn().mockResolvedValue(bookmarkTree),
        onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
        onMoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      permissions: {
        contains: vi.fn().mockResolvedValue(true),
        request: vi.fn().mockResolvedValue(true),
        onAdded: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      runtime: {
        getManifest: () => ({ version: '1.2.0' }),
        getURL: (p: string) => `chrome-extension://test/${p}`,
        sendMessage: vi.fn().mockResolvedValue({ ok: true, data: {} }),
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      tabs: { create: vi.fn().mockResolvedValue({}) },
      windows: { getCurrent: vi.fn().mockResolvedValue({ id: 1 }) },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector(`[data-project-row-id="${privateProj.id}"] button`)).not.toBeNull();
      });

      const workspace = () => document.querySelector('.board-workspace')!;
      // Default view is not private
      expect(workspace().getAttribute('data-private-view')).toBeNull();
      expect(document.querySelector('[data-testid="board-private-banner"]')).toBeNull();

      // Clicking private project activates frosted gray frame and banner
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-row-id="${privateProj.id}"] button`)!.click();
      });
      expect(workspace().getAttribute('data-private-view')).toBe('true');
      expect(document.querySelector('[data-testid="board-private-banner"]')?.textContent).toContain('隐私模式');

      // Switching to public project clears it
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-row-id="${publicProj.id}"] button`)!.click();
      });
      expect(workspace().getAttribute('data-private-view')).toBeNull();
      expect(document.querySelector('[data-testid="board-private-banner"]')).toBeNull();

      // Switch to Bookmarks view -> enter private bookmark folder -> banner appears
      const viewButtons = [...document.querySelectorAll<HTMLButtonElement>('.board-view-switch button')];
      await act(async () => viewButtons[1]!.click());
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-bookmark-folder-id="bm-private"]')).not.toBeNull();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="bm-private"]')!.click();
      });
      expect(workspace().getAttribute('data-private-view')).toBe('true');
      expect(document.querySelector('[data-testid="board-private-banner"]')).not.toBeNull();

      // Enter nested child inside private folder -> inherits privacy frame & banner
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-bookmark-folder-id="bm-private-child"]')).not.toBeNull();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="bm-private-child"]')!.click();
      });
      expect(workspace().getAttribute('data-private-view')).toBe('true');
      expect(document.querySelector('[data-testid="board-private-banner"]')).not.toBeNull();

      // Switch to public bookmark folder -> frame & banner disappear
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-folder-id="bm-public"]')!.click();
      });
      expect(workspace().getAttribute('data-private-view')).toBeNull();
      expect(document.querySelector('[data-testid="board-private-banner"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('supports multi-select batch move in BookmarkFolderAiModal and BoardAiTreeModal and range helper', async () => {
    expect([...computeTreeMultiSelect(new Set(['a']), 'a', 'c', ['a', 'b', 'c', 'd'], 'range')]).toEqual(['a', 'b', 'c']);
    expect([...computeTreeMultiSelect(new Set(['a', 'b']), 'a', 'b', ['a', 'b', 'c'], 'toggle')]).toEqual(['a']);

    const { document } = setupDom();
    const folder: chrome.bookmarks.BookmarkTreeNode = {
      id: 'f-root',
      title: 'Work',
      syncing: false,
      children: [
        { id: 'bm-1', parentId: 'f-root', title: 'Alpha Docs', url: 'https://alpha.dev', syncing: false },
        { id: 'bm-2', parentId: 'f-root', title: 'Beta API', url: 'https://beta.dev', syncing: false },
        { id: 'bm-3', parentId: 'f-root', title: 'Gamma Notes', url: 'https://gamma.dev', syncing: false },
        { id: 'sub-1', parentId: 'f-root', title: 'Archive', syncing: false, children: [] },
      ],
    };

    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn().mockResolvedValue({
          ok: true,
          data: {
            groups: [
              { key: 'ai-dev', name: 'Dev', bookmarkIds: ['bm-1'] },
              { key: 'ai-misc', name: 'Misc', bookmarkIds: ['bm-2', 'bm-3'] },
            ],
          },
        }),
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(BookmarkFolderAiModal, {
        folder,
        locale: 'zh-CN',
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        onApplied: vi.fn(),
      })));

      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="ai-select-right-bm-bm-2"]')).not.toBeNull();
      });

      // Multi-select bm-2 and bm-3 via checkboxes -> batch toolbar appears
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-right-bm-bm-2"]')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-right-bm-bm-3"]')!.click());
      expect(document.querySelector('[data-testid="ai-folder-batch-bar"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="ai-folder-batch-bar"]')?.textContent).toContain('2');

      // Open batch move menu and move both into existing 'Archive' folder
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-folder-batch-move-btn"]')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[data-move-target="existing:sub-1"]')!.click());

      const archiveGroup = document.querySelector('[data-ai-proposed-group="existing:sub-1"]')!;
      expect(archiveGroup.querySelector('[data-right-bm-id="bm-2"]')).not.toBeNull();
      expect(archiveGroup.querySelector('[data-right-bm-id="bm-3"]')).not.toBeNull();

      // Clear batch selection
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-folder-batch-clear-btn"]')!.click());
      expect(document.querySelector('[data-testid="ai-folder-batch-bar"]')).toBeNull();

      // Also verify BoardAiTreeModal multi-select batch move
      const now = Date.now();
      const proj: Project = {
        id: 'p1', name: 'Engineering', description: '', icon: 'folder', pinned: false,
        sortOrder: 0, coverItemIds: [], archivedAt: null, visibility: 'private', createdAt: now, updatedAt: now, deletedAt: null,
      };
      const items: Item[] = ['i1', 'i2'].map((id, idx) => ({
        id, entryType: 'webpage', url: `https://example.com/${id}`, canonicalKey: `https://example.com/${id}`,
        title: `Page ${idx + 1}`, summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '',
        titleEdited: false, summaryEdited: false, projectId: null, groupId: null, readState: 'unread',
        readAt: null, scrollY: 0, sortOrder: idx, savedAt: now, archivedAt: null, aiSuggestion: null,
        createdAt: now, updatedAt: now, deletedAt: null,
      }));
      const onApplyBoard = vi.fn();

      await act(async () => root.render(createElement(BoardAiTreeModal, {
        state: {
          mode: 'board',
          status: 'preview',
          plan: {
            moves: [
              { itemId: 'i1', title: 'Page 1', url: 'https://example.com/i1', fromProjectId: null, toProjectId: null, toProjectName: 'NewTopic', createProject: true, reason: '' },
              { itemId: 'i2', title: 'Page 2', url: 'https://example.com/i2', fromProjectId: null, toProjectId: null, toProjectName: 'NewTopic', createProject: true, reason: '' },
            ],
            newProjects: ['NewTopic'],
          },
        },
        locale: 'zh-CN',
        projects: [proj],
        projectGroups: [],
        activeItems: items,
        sourceItems: items,
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onApplyBoard,
        onApplyGroups: vi.fn(),
      })));

      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-right-item-i1"]')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-right-item-i2"]')!.click());
      expect(document.querySelector('[data-testid="ai-board-batch-bar"]')).not.toBeNull();
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-board-batch-move-btn"]')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[data-move-target="existing:p1"]')!.click());
      const engGroup = document.querySelector('[data-ai-proposed-group="existing:p1"]')!;
      expect(engGroup.querySelector('[data-right-item-id="i1"]')).not.toBeNull();
      expect(engGroup.querySelector('[data-right-item-id="i2"]')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('supports undo button (including AI overwrite undo) and vertical anchor/editor resizer in PopupNoteView and PureNotePanel', async () => {
    const { document, window } = setupDom();
    const anchors: NoteAnchor[] = [
      { blockId: 'B1', point: 'Key point 1', exactQuote: 'Exact quote 1', textFragmentUrl: 'https://example.com/#:~:text=Exact' },
      { blockId: 'B2', point: 'Key point 2', exactQuote: 'Exact quote 2', textFragmentUrl: 'https://example.com/#:~:text=Exact2' },
    ];
    const onSavePopup = vi.fn().mockResolvedValue(undefined);

    function PopupWrapper() {
      const [val, setVal] = useState('Initial draft');
      return createElement(PopupNoteView, {
        locale: 'zh-CN',
        value: val,
        savedValue: 'Initial draft',
        hasSavedNote: true,
        anchors,
        saved: val === 'Initial draft',
        pageAvailable: true,
        aiNoteEnabled: true,
        onChange: setVal,
        onSave: onSavePopup,
        onJumpAnchor: vi.fn(),
        onGenerateAiNote: async () => {
          setVal('# AI Generated');
          return { verifiedCount: 1, droppedCount: 0, generatedMd: '# AI Generated' };
        },
      });
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(PopupWrapper)));
      const undoBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="note-undo-btn"]')!;
      const textarea = () => document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')!;
      const resizer = () => document.querySelector<HTMLDivElement>('[data-testid="note-anchor-resizer"]')!;
      const anchorList = () => document.querySelector<HTMLUListElement>('.note-anchors-list')!;

      expect(undoBtn().disabled).toBe(true);
      expect(resizer()).not.toBeNull();

      // Edit text -> Undo becomes enabled -> clicking Undo restores previous draft
      await act(async () => triggerReactInput(textarea(), 'Edited note content'));
      expect(textarea().value).toBe('Edited note content');
      expect(undoBtn().disabled).toBe(false);

      await act(async () => undoBtn().click());
      expect(textarea().value).toBe('Initial draft');
      expect(undoBtn().disabled).toBe(true);

      // Resize anchor/editor split via pointer drag and keyboard + reset on double-click
      await act(async () => {
        const propsKey = Object.keys(resizer()).find(k => k.startsWith('__reactProps$'))!;
        const props = (resizer() as unknown as Record<string, { onPointerDown?: (e: unknown) => void; onDoubleClick?: () => void }>)[propsKey]!;
        props.onPointerDown?.({ button: 0, clientY: 200, preventDefault: vi.fn() });
      });
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientY: 260 }));
        window.dispatchEvent(new window.Event('pointerup'));
      });
      expect(anchorList().style.height).toBe('216px');

      await act(async () => {
        const propsKey = Object.keys(resizer()).find(k => k.startsWith('__reactProps$'))!;
        const props = (resizer() as unknown as Record<string, { onDoubleClick?: () => void }>)[propsKey]!;
        props.onDoubleClick?.();
      });
      expect(anchorList().style.height).toBe('');

      // PureNotePanel: edit, AI overwrite, and Undo restores pre-AI note + resizer works
      const now = Date.now();
      const note: Note = {
        id: 'n1', itemId: 'item1', sourceUrl: 'https://example.com',
        handwrittenMd: 'My hand note', aiSummaryMd: '', displayMode: 'text', anchors,
        createdAt: now, updatedAt: now, deletedAt: null,
      };
      const onSavePure = vi.fn().mockResolvedValue(undefined);
      await act(async () => root.render(createElement(PureNotePanel, {
        note,
        messages: messages['zh-CN'],
        onBack: vi.fn(),
        onSave: onSavePure,
        onJumpAnchor: vi.fn(),
        aiNoteEnabled: true,
        onGenerateAiNote: async () => ({ verifiedCount: 1, droppedCount: 0, generatedMd: '# AI Summary' }),
      })));

      // Switch PureNotePanel from default Read mode to Edit mode
      await act(async () => document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click());
      const pureTextarea = () => document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')!;
      const readText = () => pureTextarea().value || pureTextarea().defaultValue || pureTextarea().textContent;
      expect(readText()).toBe('My hand note');
      expect(undoBtn().disabled).toBe(true);

      // Trigger AI overwrite -> confirm -> Undo restores 'My hand note'
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="pure-note-ai-gen-btn"]')!.click());
      const confirmBtn = document.querySelector<HTMLButtonElement>('#ai-note-overwrite-modal .popup-panel-primary')!;
      await act(async () => confirmBtn.click());
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(readText()).toBe('# AI Summary');
      });
      expect(undoBtn().disabled).toBe(false);
      await act(async () => undoBtn().click());
      expect(readText()).toBe('My hand note');

      // Keyboard resize on PureNotePanel anchor resizer
      await act(async () => {
        const propsKey = Object.keys(resizer()).find(k => k.startsWith('__reactProps$'))!;
        const props = (resizer() as unknown as Record<string, { onKeyDown?: (e: unknown) => void }>)[propsKey]!;
        props.onKeyDown?.({ key: 'ArrowDown', preventDefault: vi.fn() });
      });
      expect(anchorList().style.height).toBe('180px');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
