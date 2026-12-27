import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseHTML } from 'linkedom';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildBoardLensMessages,
  buildClassifyMessages,
  buildNoteGenMessages,
  buildOrganizeBoardMessages,
  buildOrganizeBookmarksMessages,
  buildSummaryMessages,
  generateBoardLensIncremental,
  generateBookmarkLensIncremental,
  planSingleFolderBookmarkOrganization,
  setPrivateBookmarkFolder,
  setPrivateProject,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import { createProject, savePage } from '../src/core/db/library';
import { detectBrowserLanguage, type Item, type Note, type NoteAnchor, type Project } from '../src/core/db/types';
import { computeTreeMultiSelect } from '../src/ui/ai-tree-connector';
import { Board } from '../src/ui/board';
import { BoardAiTreeModal } from '../src/ui/board-ai-tree-modal';
import { boardMessages } from '../src/ui/board-messages';
import { BookmarkFolderAiModal } from '../src/ui/bookmark-folder-ai-modal';
import { browserLanguage, messages } from '../src/ui/messages';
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

      // Multi-select bm-2 and bm-3 via checkboxes -> batch toolbar appears and SVG move icon renders cleanly
      const stage = document.querySelector<HTMLDivElement>('.ai-folder-stage')!;
      stage.getBoundingClientRect = () => ({ left: 0, top: 0, right: 900, bottom: 500, width: 900, height: 500, x: 0, y: 0, toJSON: () => ({}) });
      for (const pane of document.querySelectorAll<HTMLDivElement>('.ai-folder-pane')) {
        const isLeft = pane.getAttribute('aria-label') === boardMessages['zh-CN'].aiFolderCurrentPane;
        pane.getBoundingClientRect = () => (isLeft
          ? { left: 0, top: 0, right: 400, bottom: 500, width: 400, height: 500, x: 0, y: 0, toJSON: () => ({}) }
          : { left: 500, top: 0, right: 900, bottom: 500, width: 400, height: 500, x: 500, y: 0, toJSON: () => ({}) });
      }
      for (const body of document.querySelectorAll<HTMLDivElement>('.ai-folder-pane-body')) {
        body.getBoundingClientRect = () => ({ left: 0, top: 40, right: 400, bottom: 480, width: 400, height: 440, x: 0, y: 40, toJSON: () => ({}) });
      }
      const scrollSpy = vi.fn();
      ['bm-1', 'bm-2', 'bm-3'].forEach((id, index) => {
        const leftEl = document.querySelector<HTMLElement>(`[data-left-bm-id="${id}"]`);
        const rightEl = document.querySelector<HTMLElement>(`[data-right-bm-id="${id}"]`);
        const rect = { left: 10, top: 80 + index * 40, right: 390, bottom: 110 + index * 40, width: 380, height: 30, x: 10, y: 80 + index * 40, toJSON: () => ({}) };
        if (leftEl) leftEl.getBoundingClientRect = () => rect;
        if (rightEl) {
          rightEl.getBoundingClientRect = () => rect;
          rightEl.scrollIntoView = () => scrollSpy(id);
        }
      });

      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-right-bm-bm-2"]')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-right-bm-bm-3"]')!.click());
      expect(document.querySelector('[data-testid="ai-folder-batch-bar"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="ai-folder-batch-bar"]')?.textContent).toContain('2');
      // SVG move icon (no missing font ligature text)
      expect(document.querySelector('[data-testid="ai-folder-batch-move-btn"] svg.ai-tree-move-icon')).not.toBeNull();
      expect(document.querySelector('[data-testid="ai-move-bm-bm-2"] svg.ai-tree-move-icon')).not.toBeNull();
      // Multi-line connectors: 2 selected items -> 2 connector curves, last-selected (bm-3) is active
      const connectorGroups = [...document.querySelectorAll('[data-testid="ai-folder-connector-svg"] g[data-connector-id]')];
      expect(connectorGroups.map(g => g.getAttribute('data-connector-id'))).toEqual(['bm-2', 'bm-3']);
      expect(connectorGroups[1]?.getAttribute('data-active')).toBe('true');

      // Selecting bm-1 from left while already in multi-select (row body click!) toggles bm-1 WITHOUT wiping bm-2 & bm-3!
      await act(async () => document.querySelector<HTMLElement>('[data-left-bm-id="bm-1"]')!.click());
      await vi.waitFor(() => {
        expect(scrollSpy).toHaveBeenLastCalledWith('bm-1');
      });
      expect(document.querySelector('[data-testid="ai-folder-batch-bar"]')?.textContent).toContain('3');
      // Toggle bm-1 back off so bm-2 and bm-3 remain selected
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-left-bm-bm-1"]')!.click());

      // Pointer Events multi-drag on right pane: dragging bm-2 moves BOTH selected items (bm-2 + bm-3) onto Archive!
      const archiveGroupEl = document.querySelector<HTMLElement>('[data-drop-target-key="existing:sub-1"]')!;
      archiveGroupEl.getBoundingClientRect = () => ({ left: 500, top: 60, right: 880, bottom: 130, width: 380, height: 70, x: 500, y: 60, toJSON: () => ({}) });
      const bm2Row = document.querySelector<HTMLElement>('[data-right-bm-id="bm-2"]')!;
      const bm2PropsKey = Object.keys(bm2Row).find(k => k.startsWith('__reactProps$'))!;
      const bm2Props = (bm2Row as unknown as Record<string, { onPointerDown?: (e: unknown) => void }>)[bm2PropsKey]!;
      await act(async () => {
        bm2Props.onPointerDown?.({ button: 0, clientX: 600, clientY: 220, target: bm2Row });
      });
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientX: 600, clientY: 95 }));
      });
      expect(document.querySelector('[data-testid="ai-tree-drag-ghost"]')?.textContent).toContain('2');
      expect(archiveGroupEl.getAttribute('data-drop-over')).toBe('true');
      await act(async () => {
        window.dispatchEvent(new window.Event('pointerup'));
      });

      const archiveGroup = document.querySelector('[data-ai-proposed-group="existing:sub-1"]')!;
      expect(archiveGroup.querySelector('[data-right-bm-id="bm-2"]')).not.toBeNull();
      expect(archiveGroup.querySelector('[data-right-bm-id="bm-3"]')).not.toBeNull();

      // Clear batch selection
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-folder-batch-clear-btn"]')!.click());
      expect(document.querySelector('[data-testid="ai-folder-batch-bar"]')).toBeNull();

      // Cmd+A / Ctrl+A does NOT hijack selection in BookmarkFolderAiModal
      const folderCmdA = Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'a', metaKey: true });
      await act(async () => { window.dispatchEvent(folderCmdA); });
      expect(folderCmdA.defaultPrevented).toBe(false);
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

      // Default mode is Read mode; double-clicking the preview switches to Edit mode
      expect(document.querySelector('#note-handwritten-input')).toBeNull();
      const preview = document.querySelector<HTMLDivElement>('.popup-note-preview')!;
      expect(preview).not.toBeNull();
      await act(async () => {
        const propsKey = Object.keys(preview).find(k => k.startsWith('__reactProps$'))!;
        const props = (preview as unknown as Record<string, { onDoubleClick?: () => void }>)[propsKey]!;
        props.onDoubleClick?.();
      });
      expect(textarea()).not.toBeNull();

      // Edit text -> Undo becomes enabled -> clicking Undo restores previous draft
      await act(async () => triggerReactInput(textarea(), 'Edited note content'));
      expect(textarea().value).toBe('Edited note content');
      expect(undoBtn().disabled).toBe(false);

      await act(async () => undoBtn().click());
      expect(textarea().value).toBe('Initial draft');
      expect(undoBtn().disabled).toBe(true);

      // Resize anchor/editor split via pointer drag -> persists across unmount/remount!
      await act(async () => {
        const propsKey = Object.keys(resizer()).find(k => k.startsWith('__reactProps$'))!;
        const props = (resizer() as unknown as Record<string, { onPointerDown?: (e: unknown) => void }>)[propsKey]!;
        props.onPointerDown?.({ button: 0, clientY: 200, preventDefault: vi.fn() });
      });
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientY: 260 }));
        window.dispatchEvent(new window.Event('pointerup'));
      });
      expect(anchorList().style.height).toBe('216px');
      await vi.waitFor(async () => {
        expect((await db.localHandles.get('note-anchor-split-height'))?.value).toBe('216');
      });

      // Unmount and remount PopupNoteView -> remembered 216px height is preserved immediately!
      await act(async () => root.unmount());
      const rootReopen = createRoot(document.getElementById('root')!);
      try {
        await act(async () => rootReopen.render(createElement(PopupWrapper)));
        expect(document.querySelector<HTMLUListElement>('.note-anchors-list')!.style.height).toBe('216px');
        // Double-click resizer resets back to default and clears persisted handle
        await act(async () => {
          const r = document.querySelector<HTMLDivElement>('[data-testid="note-anchor-resizer"]')!;
          const propsKey = Object.keys(r).find(k => k.startsWith('__reactProps$'))!;
          const props = (r as unknown as Record<string, { onDoubleClick?: () => void }>)[propsKey]!;
          props.onDoubleClick?.();
        });
        expect(document.querySelector<HTMLUListElement>('.note-anchors-list')!.style.height).toBe('');
      } finally {
        await act(async () => rootReopen.unmount());
      }

      // PureNotePanel: starts in Read mode, double-clicking preview switches to Edit mode, AI overwrite + Undo works, resizer works
      const rootPure = createRoot(document.getElementById('root')!);
      const now = Date.now();
      const note: Note = {
        id: 'n1', itemId: 'item1', sourceUrl: 'https://example.com',
        handwrittenMd: 'My hand note', aiSummaryMd: '', displayMode: 'text', anchors,
        createdAt: now, updatedAt: now, deletedAt: null,
      };
      const onSavePure = vi.fn().mockResolvedValue(undefined);
      try {
        await act(async () => rootPure.render(createElement(PureNotePanel, {
          note,
          messages: messages['zh-CN'],
          onBack: vi.fn(),
          onSave: onSavePure,
          onJumpAnchor: vi.fn(),
          aiNoteEnabled: true,
          onGenerateAiNote: async () => ({ verifiedCount: 1, droppedCount: 0, generatedMd: '# AI Summary' }),
        })));

        // Double-click PureNotePanel preview to switch from default Read mode to Edit mode
        const purePreview = document.querySelector<HTMLDivElement>('.popup-note-preview')!;
        expect(purePreview).not.toBeNull();
        await act(async () => {
          const propsKey = Object.keys(purePreview).find(k => k.startsWith('__reactProps$'))!;
          const props = (purePreview as unknown as Record<string, { onDoubleClick?: () => void }>)[propsKey]!;
          props.onDoubleClick?.();
        });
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
        await act(async () => rootPure.unmount());
      }
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('enforces user language as highest priority across all AI prompts, localized examples, browser fallback, and incremental caches', async () => {
    // 1. detectBrowserLanguage & browserLanguage fall back to chrome.i18n.getUILanguage() when navigator.language is absent,
    // and default unsupported browser languages to 'en'.
    vi.stubGlobal('navigator', { language: '', languages: [] });
    vi.stubGlobal('chrome', { i18n: { getUILanguage: () => 'ja-JP' } });
    expect(detectBrowserLanguage()).toBe('ja');
    expect(browserLanguage()).toBe('ja');
    vi.stubGlobal('chrome', { i18n: { getUILanguage: () => 'zh-CN' } });
    expect(detectBrowserLanguage()).toBe('zh-CN');
    expect(browserLanguage()).toBe('zh-CN');
    vi.stubGlobal('chrome', { i18n: { getUILanguage: () => 'zh-HK' } });
    expect(detectBrowserLanguage()).toBe('zh-TW');
    expect(browserLanguage()).toBe('zh-TW');
    vi.stubGlobal('chrome', { i18n: { getUILanguage: () => 'ko-KR' } });
    expect(detectBrowserLanguage()).toBe('en');
    expect(browserLanguage()).toBe('en');

    // 2. All core prompt builders place LANGUAGE REQUIREMENT (HIGHEST PRIORITY) first and include outputLanguage + localized examples.
    const summaryMsgs = buildSummaryMessages({ title: 'React Docs', url: 'https://react.dev', language: 'zh-CN' });
    expect(summaryMsgs[0]!.content.startsWith('LANGUAGE REQUIREMENT (HIGHEST PRIORITY):')).toBe(true);
    expect(summaryMsgs[0]!.content).toContain('Simplified Chinese (简体中文)');
    expect(summaryMsgs[1]!.content).toContain('"outputLanguage":"Simplified Chinese (简体中文)"');

    const classifyMsgs = buildClassifyMessages({
      title: 'Stripe API', url: 'https://stripe.com/docs', projects: [{ id: 'p1', name: 'Dev' }], language: 'ja',
    });
    expect(classifyMsgs[0]!.content.startsWith('LANGUAGE REQUIREMENT (HIGHEST PRIORITY):')).toBe(true);
    expect(classifyMsgs[1]!.content).toContain('"outputLanguage":"Japanese (日本語)"');

    const noteMsgs = buildNoteGenMessages({
      title: 'Guide', pageUrl: 'https://example.com', blocks: [{ blockId: 'B1', tagName: 'p', text: 'Hello', exactQuote: 'Hello' }], language: 'es',
    });
    expect(noteMsgs[0]!.content.startsWith('LANGUAGE REQUIREMENT (HIGHEST PRIORITY):')).toBe(true);
    expect(noteMsgs[1]!.content).toContain('Output Language: Spanish (Español)');

    const boardOrgMsgs = buildOrganizeBoardMessages(
      [{ id: 'i1', title: 'GitHub', url: 'https://github.com', summary: '', projectId: null }],
      [],
      'zh-CN',
    );
    expect(boardOrgMsgs[0]!.content.startsWith('LANGUAGE REQUIREMENT (HIGHEST PRIORITY):')).toBe(true);
    expect(boardOrgMsgs[1]!.content).toContain('"outputLanguage":"Simplified Chinese (简体中文)"');

    const bmOrgMsgs = buildOrganizeBookmarksMessages(
      [{ id: 'b1', title: 'GitHub', url: 'https://github.com', parentId: '1', folderPath: 'Bar' }],
      [],
      'ja',
    );
    expect(bmOrgMsgs[0]!.content.startsWith('LANGUAGE REQUIREMENT (HIGHEST PRIORITY):')).toBe(true);
    expect(bmOrgMsgs[1]!.content).toContain('"outputLanguage":"Japanese (日本語)"');

    const boardLensMsgs = buildBoardLensMessages(
      [{ id: 'i1', title: 'GitHub', url: 'https://github.com', summary: '', readState: 'unread', updatedAt: 1, projectId: null }],
      [],
      'zh-CN',
    ).messages;
    expect(boardLensMsgs[0]!.content.startsWith('LANGUAGE REQUIREMENT (HIGHEST PRIORITY):')).toBe(true);
    expect(boardLensMsgs[0]!.content).toContain('"开发工具"');
    expect(boardLensMsgs[1]!.content).toContain('"outputLanguage":"Simplified Chinese (简体中文)"');

    // 3. organizeBookmarkFolder sends highest-priority language rule, localized example, and outputLanguage.
    const capturedBodies: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
      capturedBodies.push(body);
      return new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ assignments: [{ itemId: 'I1', newFolderName: '开发工具' }] }) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }));

    const aiConfig = { provider: 'openai' as const, apiKey: 'sk-lang', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    const folderPlan = await planSingleFolderBookmarkOrganization(aiConfig, {
      folderId: 'f1',
      folderTitle: 'Tools',
      bookmarks: [{ id: 'b1', title: 'GitHub', url: 'https://github.com', parentId: 'f1', subfolderPath: '' }],
      existingSubfolders: [],
      language: 'zh-CN',
    });
    expect(folderPlan.groups[0]?.name).toBe('开发工具');
    expect(capturedBodies[0]!.messages[0]!.content.startsWith('LANGUAGE REQUIREMENT (HIGHEST PRIORITY):')).toBe(true);
    expect(capturedBodies[0]!.messages[0]!.content).toContain('"实用工具"');
    expect(capturedBodies[0]!.messages[1]!.content).toContain('"outputLanguage":"Simplified Chinese (简体中文)"');

    // 4. Incremental board & bookmark lenses never reuse a cached plan from a different language.
    const boardInc = await generateBoardLensIncremental(aiConfig, {
      scopeKey: 'all',
      items: [{ id: 'i1', title: 'GitHub', url: 'https://github.com', summary: '', readState: 'unread', updatedAt: 1, projectId: null }],
      projects: [],
      language: 'zh-CN',
    }, {
      scopeKey: 'all',
      fingerprint: 'old-en-fp',
      language: 'en',
      generatedAt: 1,
      existingAssignments: {},
      virtualFolders: [{ id: 'ai-folder-1', name: 'English Old Folder', reason: '', itemIds: ['i1'] }],
      itemNotes: {},
    });
    expect(boardInc.fromCache).toBe(false);
    expect(boardInc.plan.language).toBe('zh-CN');
    expect(boardInc.plan.virtualFolders[0]?.name).toBe('开发工具');

    const bmInc = await generateBookmarkLensIncremental(aiConfig, {
      scopeKey: 'bookmarks',
      items: [{ id: 'b1', title: 'GitHub', url: 'https://github.com', parentId: '1' }],
      folders: [],
      language: 'zh-CN',
    }, {
      scopeKey: 'bookmarks',
      fingerprint: 'old-en-bm-fp',
      language: 'en',
      generatedAt: 1,
      existingAssignments: {},
      virtualFolders: [{ id: 'ai-bm-1', name: 'English Old Folder', itemIds: ['b1'] }],
    });
    expect(bmInc.fromCache).toBe(false);
    expect(bmInc.plan.language).toBe('zh-CN');
    expect(bmInc.plan.virtualFolders[0]?.name).toBe('开发工具');
  });

  it('styles private workspace with cool indigo diagonal hatching and unified group background', () => {
    const css = readFileSync(resolve(process.cwd(), 'src/ui/board.css'), 'utf8');
    const workspaceBlock = css.match(/\.board-workspace\[data-private-view="true"\]\s*\{[^}]*\}/)?.[0] ?? '';
    expect(workspaceBlock).toContain('background-color: var(--dotmark-ai-surface);');
    expect(workspaceBlock).toContain('repeating-linear-gradient(');
    expect(workspaceBlock).toContain('-45deg');

    const groupBlock = css.match(/\.board-workspace\[data-private-view="true"\] \.board-group-section\s*\{[^}]*\}/)?.[0] ?? '';
    expect(groupBlock).toContain('border-color: var(--dotmark-ai-line);');
    expect(groupBlock).toContain('background: transparent;');
    expect(groupBlock).toContain('backdrop-filter: none;');

    const stripBlock = css.match(/\.board-workspace\[data-private-view="true"\] \.board-ungrouped-drop-strip\s*\{[^}]*\}/)?.[0] ?? '';
    expect(stripBlock).toContain('background: transparent;');
  });

  it('applies only checked items and skips creating empty AI folders/boards in both organize modals', async () => {
    const { document } = setupDom();

    // 1. BookmarkFolderAiModal: AI proposes 2 new folders (Alpha for bm-1/bm-2, Beta for bm-3).
    // Only check bm-1 -> Beta must NOT be created and bm-2/bm-3 must NOT be moved.
    const folder: chrome.bookmarks.BookmarkTreeNode = {
      id: 'f-root',
      title: 'Resources',
      syncing: false,
      children: [
        { id: 'bm-1', parentId: 'f-root', title: 'Alpha One', url: 'https://alpha1.dev', syncing: false },
        { id: 'bm-2', parentId: 'f-root', title: 'Alpha Two', url: 'https://alpha2.dev', syncing: false },
        { id: 'bm-3', parentId: 'f-root', title: 'Beta One', url: 'https://beta1.dev', syncing: false },
      ],
    };
    const createMock = vi.fn(async ({ title }: { parentId: string; title: string }) => ({ id: `created-${title}`, title }));
    const moveMock = vi.fn(async () => ({}));
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(async () => ({
          ok: true,
          data: {
            folderId: 'f-root',
            folderTitle: 'Resources',
            groups: [
              { key: 'new:alpha', name: 'Alpha', bookmarkIds: ['bm-1', 'bm-2'] },
              { key: 'new:beta', name: 'Beta', bookmarkIds: ['bm-3'] },
            ],
          },
        })),
      },
      bookmarks: {
        create: createMock,
        move: moveMock,
      },
    });

    const onApplied = vi.fn();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(BookmarkFolderAiModal, {
        folder,
        locale: 'zh-CN',
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onOpenSettings: vi.fn(),
        onApplied,
      })));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="ai-folder-confirm-btn"]')).not.toBeNull();
      });

      const confirmBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="ai-folder-confirm-btn"]')!;
      // Initially nothing checked -> confirm button disabled and select prompt shown.
      expect(confirmBtn().disabled).toBe(true);
      expect(document.querySelector('.ai-folder-footer-hint')?.textContent).toContain('勾选要整理的书签');

      // Check only bm-1 -> summary counts 1 new folder & 1 bookmark, Beta folder marked unchecked.
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-left-bm-bm-1"]')!.click());
      expect(confirmBtn().disabled).toBe(false);
      expect(document.querySelector('.ai-folder-footer-hint')?.textContent).toContain('1 个文件夹');
      expect(document.querySelector('.ai-folder-footer-hint')?.textContent).toContain('1 条书签');
      expect(document.querySelector('[data-ai-proposed-group="new:beta"] .ai-tree-folder-row')?.getAttribute('data-unchecked')).toBe('true');

      // Confirm & apply -> only Alpha is created and only bm-1 is moved; Beta is never created!
      await act(async () => confirmBtn().click());
      const applyBtn = document.querySelector<HTMLButtonElement>('#bookmark-folder-ai-confirm-dialog .popup-panel-primary')!;
      await act(async () => applyBtn.click());

      expect(createMock).toHaveBeenCalledTimes(1);
      expect(createMock).toHaveBeenCalledWith({ parentId: 'f-root', title: 'Alpha' });
      expect(moveMock).toHaveBeenCalledTimes(1);
      expect(moveMock).toHaveBeenCalledWith('bm-1', { parentId: 'created-Alpha' });
      expect(onApplied).toHaveBeenCalledWith(expect.objectContaining({ movedCount: 1, createdCount: 1 }));
    } finally {
      await act(async () => root.unmount());
    }

    // 2. BoardAiTreeModal ('board' mode): AI proposes 2 new boards (Dev for i1/i2, Design for i3).
    // Only check i1 -> only i1 is passed to onApplyBoard; Design is omitted so no empty board is created.
    const now = Date.now();
    const items: Item[] = [
      { id: 'i1', entryType: 'webpage', canonicalKey: 'https://dev1.example', url: 'https://dev1.example', title: 'Dev 1', summary: '', siteName: 'dev1.example', coverUrl: '', faviconUrl: '', projectId: null, groupId: null, readState: 'unread', readAt: null, scrollY: 0, savedAt: now, createdAt: now, updatedAt: now, archivedAt: null, deletedAt: null, aiSuggestion: null, sortOrder: 1, titleEdited: false, summaryEdited: false },
      { id: 'i2', entryType: 'webpage', canonicalKey: 'https://dev2.example', url: 'https://dev2.example', title: 'Dev 2', summary: '', siteName: 'dev2.example', coverUrl: '', faviconUrl: '', projectId: null, groupId: null, readState: 'unread', readAt: null, scrollY: 0, savedAt: now, createdAt: now, updatedAt: now, archivedAt: null, deletedAt: null, aiSuggestion: null, sortOrder: 2, titleEdited: false, summaryEdited: false },
      { id: 'i3', entryType: 'webpage', canonicalKey: 'https://design1.example', url: 'https://design1.example', title: 'Design 1', summary: '', siteName: 'design1.example', coverUrl: '', faviconUrl: '', projectId: null, groupId: null, readState: 'unread', readAt: null, scrollY: 0, savedAt: now, createdAt: now, updatedAt: now, archivedAt: null, deletedAt: null, aiSuggestion: null, sortOrder: 3, titleEdited: false, summaryEdited: false },
    ];
    const onApplyBoard = vi.fn();
    const boardRoot = createRoot(document.getElementById('root')!);
    try {
      await act(async () => boardRoot.render(createElement(BoardAiTreeModal, {
        state: {
          mode: 'board',
          status: 'preview',
          plan: {
            moves: [
              { itemId: 'i1', title: 'Dev 1', url: 'https://dev1.example', fromProjectId: null, toProjectId: null, toProjectName: 'Dev', createProject: true, reason: '' },
              { itemId: 'i2', title: 'Dev 2', url: 'https://dev2.example', fromProjectId: null, toProjectId: null, toProjectName: 'Dev', createProject: true, reason: '' },
              { itemId: 'i3', title: 'Design 1', url: 'https://design1.example', fromProjectId: null, toProjectId: null, toProjectName: 'Design', createProject: true, reason: '' },
            ],
            newProjects: ['Dev', 'Design'],
          },
        },
        locale: 'zh-CN',
        projects: [],
        projectGroups: [],
        activeItems: items,
        sourceItems: items,
        messages: boardMessages['zh-CN'],
        onClose: vi.fn(),
        onApplyBoard,
        onApplyGroups: vi.fn(),
      })));

      const applyBtn = () => document.querySelector<HTMLButtonElement>('#ai-organize-modal .popup-panel-primary')!;
      expect(applyBtn().disabled).toBe(true);
      expect(document.querySelector('.ai-folder-footer-hint')?.textContent).toContain('勾选要整理的卡片');

      // Check only i1 -> apply passes only i1 (Dev); Design is not included.
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-left-item-i1"]')!.click());
      expect(applyBtn().disabled).toBe(false);
      expect(applyBtn().textContent).toContain('1');
      expect(document.querySelector('[data-ai-proposed-group="new:design"] .ai-tree-folder-row')?.getAttribute('data-unchecked')).toBe('true');

      await act(async () => applyBtn().click());
      expect(onApplyBoard).toHaveBeenCalledTimes(1);
      expect(onApplyBoard.mock.calls[0]![0]).toHaveLength(1);
      expect(onApplyBoard.mock.calls[0]![0][0]).toMatchObject({ itemId: 'i1', toProjectName: 'Dev', createProject: true });

      // Clicking "Select all" selects all 3 items and submits all 3 moves.
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-board-select-all-btn"]')!.click());
      expect(applyBtn().textContent).toContain('3');
      await act(async () => applyBtn().click());
      expect(onApplyBoard).toHaveBeenCalledTimes(2);
      expect(onApplyBoard.mock.calls[1]![0]).toHaveLength(3);
    } finally {
      await act(async () => boardRoot.unmount());
    }
  });

  it('supports tri-state folder checkboxes, unified row toggle, 1-item batch bar, Select-All button / Esc layering (without Cmd+A hijack), additive marquee, and connector hover/culling', async () => {
    const { window, document } = setupDom();
    const now = Date.now();
    const items: Item[] = ['i1', 'i2', 'i3'].map((id, idx) => ({
      id,
      entryType: 'webpage',
      canonicalKey: `https://ux-${id}.example`,
      url: `https://ux-${id}.example`,
      title: `Card ${idx + 1}`,
      summary: '',
      siteName: `ux-${id}.example`,
      coverUrl: '',
      faviconUrl: '',
      projectId: null,
      groupId: null,
      readState: 'unread',
      readAt: null,
      scrollY: 0,
      savedAt: now + idx,
      createdAt: now + idx,
      updatedAt: now + idx,
      archivedAt: null,
      deletedAt: null,
      aiSuggestion: null,
      sortOrder: idx,
      titleEdited: false,
      summaryEdited: false,
    }));

    const onClose = vi.fn();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(BoardAiTreeModal, {
        state: {
          mode: 'board',
          status: 'preview',
          plan: {
            moves: [
              { itemId: 'i1', title: 'Card 1', url: 'https://ux-i1.example', fromProjectId: null, toProjectId: null, toProjectName: 'Alpha', createProject: true, reason: '' },
              { itemId: 'i2', title: 'Card 2', url: 'https://ux-i2.example', fromProjectId: null, toProjectId: null, toProjectName: 'Alpha', createProject: true, reason: '' },
              { itemId: 'i3', title: 'Card 3', url: 'https://ux-i3.example', fromProjectId: null, toProjectId: null, toProjectName: 'Beta', createProject: true, reason: '' },
            ],
            newProjects: ['Alpha', 'Beta'],
          },
        },
        locale: 'zh-CN',
        projects: [],
        projectGroups: [],
        activeItems: items,
        sourceItems: items,
        messages: boardMessages['zh-CN'],
        onClose,
        onApplyBoard: vi.fn(),
        onApplyGroups: vi.fn(),
      })));

      // 1. Unified row toggle: clicking row i1 then row i2 accumulates instead of replacing i1,
      // and batch bar is already visible at 1 selected item.
      const leftRow1 = document.querySelector<HTMLElement>('[data-left-item-id="i1"]')!;
      const leftRow2 = document.querySelector<HTMLElement>('[data-left-item-id="i2"]')!;
      await act(async () => leftRow1.click());
      expect(leftRow1.getAttribute('data-selected')).toBe('true');
      expect(document.querySelector('[data-testid="ai-board-batch-bar"]')?.textContent).toContain('1');

      // Folder Alpha tri-state checkbox should now be "mixed" (1 of 2 selected).
      const alphaGroupCheck = () => document.querySelector<HTMLButtonElement>('[data-testid="ai-select-group-new:alpha"]')!;
      expect(alphaGroupCheck().getAttribute('aria-checked')).toBe('mixed');

      // Clicking row i2 text accumulates (does NOT clear i1); Alpha becomes "true".
      await act(async () => leftRow2.click());
      expect(leftRow1.getAttribute('data-selected')).toBe('true');
      expect(leftRow2.getAttribute('data-selected')).toBe('true');
      expect(alphaGroupCheck().getAttribute('aria-checked')).toBe('true');

      // Clicking Alpha group checkbox again unchecks the whole Alpha group.
      await act(async () => alphaGroupCheck().click());
      expect(alphaGroupCheck().getAttribute('aria-checked')).toBe('false');
      expect(leftRow1.getAttribute('data-selected')).toBeNull();
      expect(leftRow2.getAttribute('data-selected')).toBeNull();
      expect(document.querySelector('[data-testid="ai-board-batch-bar"]')).toBeNull();

      // 2. Cmd+A / Ctrl+A does NOT hijack selection; clicking the Select All button selects all movable items.
      const cmdAEvent = Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'a', metaKey: true });
      const ctrlAEvent = Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'a', ctrlKey: true });
      await act(async () => {
        window.dispatchEvent(cmdAEvent);
        window.dispatchEvent(ctrlAEvent);
      });
      expect(cmdAEvent.defaultPrevented).toBe(false);
      expect(ctrlAEvent.defaultPrevented).toBe(false);
      expect(document.querySelector('[data-testid="ai-board-batch-bar"]')).toBeNull();
      expect(leftRow1.getAttribute('data-selected')).toBeNull();

      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-board-select-all-btn"]')!.click());
      expect(document.querySelector('[data-testid="ai-board-batch-bar"]')?.textContent).toContain('3');

      // 3. Connector hover focus & off-screen culling when both ends are outside scroll viewport.
      const stage = document.querySelector<HTMLElement>('.ai-folder-stage')!;
      const panes = [...document.querySelectorAll<HTMLElement>('.ai-folder-pane')];
      const bodies = [...document.querySelectorAll<HTMLElement>('.ai-folder-pane-body')];
      const rect = (left: number, top: number, width: number, height: number): DOMRect =>
        ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) } as DOMRect);
      stage.getBoundingClientRect = () => rect(0, 0, 1000, 500);
      panes[0]!.getBoundingClientRect = () => rect(16, 12, 448, 476);
      panes[1]!.getBoundingClientRect = () => rect(536, 12, 448, 476);
      bodies[0]!.getBoundingClientRect = () => rect(16, 52, 448, 300);
      bodies[1]!.getBoundingClientRect = () => rect(536, 52, 448, 300);
      document.querySelector<HTMLElement>('[data-left-item-id="i1"]')!.getBoundingClientRect = () => rect(24, 100, 420, 30);
      document.querySelector<HTMLElement>('[data-right-item-id="i1"]')!.getBoundingClientRect = () => rect(544, 120, 420, 30);
      // i2 is scrolled completely below both viewports (> 352) -> culled when non-active.
      document.querySelector<HTMLElement>('[data-left-item-id="i2"]')!.getBoundingClientRect = () => rect(24, 600, 420, 30);
      document.querySelector<HTMLElement>('[data-right-item-id="i2"]')!.getBoundingClientRect = () => rect(544, 620, 420, 30);
      document.querySelector<HTMLElement>('[data-left-item-id="i3"]')!.getBoundingClientRect = () => rect(24, 180, 420, 30);
      document.querySelector<HTMLElement>('[data-right-item-id="i3"]')!.getBoundingClientRect = () => rect(544, 200, 420, 30);

      // Hover i1 -> i1 becomes active connector, i3 dimmed, off-screen i2 culled.
      const propsKey = Object.keys(leftRow1).find(k => k.startsWith('__reactProps$'))!;
      const row1Props = (leftRow1 as unknown as Record<string, { onPointerEnter?: () => void }>)[propsKey];
      await act(async () => { row1Props?.onPointerEnter?.(); });
      expect(document.querySelector('[data-connector-id="i1"]')?.getAttribute('data-active')).toBe('true');
      expect(document.querySelector('[data-connector-id="i2"]')).toBeNull();
      expect(document.querySelector('[data-connector-id="i3"] .ai-folder-connector-path')?.getAttribute('data-dimmed')).toBe('true');

      // 4. First Escape clears selection without closing modal; second Escape closes modal.
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="ai-board-batch-bar"]')).toBeNull();

      // 5. Additive marquee (metaKey) preserves existing selection while adding newly swept items.
      await act(async () => leftRow1.click());
      const bodyPropsKey = Object.keys(bodies[0]!).find(k => k.startsWith('__reactProps$'))!;
      const bodyProps = (bodies[0]! as unknown as Record<string, { onPointerDown?: (e: unknown) => void }>)[bodyPropsKey];
      await act(async () => {
        bodyProps?.onPointerDown?.({ button: 0, clientX: 40, clientY: 175, metaKey: true, ctrlKey: false, shiftKey: false, target: bodies[0] });
        window.dispatchEvent(Object.assign(new window.Event('pointermove', { bubbles: true, cancelable: true }), { clientX: 40, clientY: 205 }));
        window.dispatchEvent(new window.Event('pointerup', { bubbles: true, cancelable: true }));
      });
      expect(leftRow1.getAttribute('data-selected')).toBe('true');
      expect(document.querySelector('[data-left-item-id="i3"]')?.getAttribute('data-selected')).toBe('true');

      // Clear selection with first Escape, then close modal with second Escape.
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps settings buttons, segmented controls, hints, and shield icons visually consistent across v1.4.x UI', () => {
    const settingsCss = readFileSync(resolve(process.cwd(), 'src/ui/settings.css'), 'utf8');
    // Bare `.settings-button > span { font-size: 16px }` must not exist because it inflates button text labels.
    expect(settingsCss).not.toMatch(/\.settings-button\s*>\s*span\s*\{/);
    expect(settingsCss).toContain('.settings-button > .material-symbols-outlined');
    expect(settingsCss).toContain('height: 36px; min-height: 36px; padding: 0 14px;');
    expect(settingsCss).toContain('height: 30px; min-height: 30px; padding: 0 12px;');
    expect(settingsCss).toContain('.settings-modal.settings-modal-wide');
    expect(settingsCss).toContain('.settings-code-preview');

    // Bundled Material Symbols subset lacks `shield`; verify ShieldIcon inline SVG is used instead.
    const privacyLockTsx = readFileSync(resolve(process.cwd(), 'src/ui/settings-privacy-lock.tsx'), 'utf8');
    const aiBookmarkTsx = readFileSync(resolve(process.cwd(), 'src/ui/ai-bookmark-lens-view.tsx'), 'utf8');
    expect(privacyLockTsx).not.toContain('name="shield"');
    expect(privacyLockTsx).toContain('<ShieldIcon');
    expect(aiBookmarkTsx).not.toContain('name="shield"');
    expect(aiBookmarkTsx).toContain('<ShieldIcon');

    const mcpTsx = readFileSync(resolve(process.cwd(), 'src/ui/settings-mcp.tsx'), 'utf8');
    expect(mcpTsx).toContain('className="settings-code-preview"');
    expect(mcpTsx).not.toContain('style={{');
  });
});
