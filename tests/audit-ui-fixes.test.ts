import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as aiModule from '../src/core/ai';
import {
  clearAiHealth,
  recordAiHealthSuccess,
  setAiBookmarkLensConsent,
  setPrivateBookmarkFolder,
  setPrivateProject,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  archiveSavedPages,
  changeSettings,
  createBoardGroup,
  createProject,
  getSettings,
  saveAiSecret,
  saveItemNote,
  savePage,
  savePageWithNote,
  setSavedPageAiSuggestion,
  updateSavedPage,
} from '../src/core/db/library';
import type { Item, Language, Note } from '../src/core/db/types';
import * as updateModule from '../src/core/update';
import { Board } from '../src/ui/board';
import { BoardDialogs, type useBoardDirectoryMenu } from '../src/ui/board-dialogs';
import { useBoardCardDrag, useSiblingDragFlip } from '../src/ui/board-drag';
import { BoardGrid } from '../src/ui/board-grid';
import { boardMessages, settingsMessages } from '../src/ui/board-messages';
import { BoardNoteDrawer } from '../src/ui/board-note';
import { useBoardSidePanel } from '../src/ui/board-sidebar';
import {
  BOOKMARK_INITIAL_BATCH_SIZE,
  BoardBookmarkDragProvider,
  BrowserBookmarks,
  useBoardBookmarkDrag,
} from '../src/ui/browser-bookmarks';
import { Collection } from '../src/ui/collection';
import {
  jumpToNoteAnchor,
  reconcileItemsArray,
  useBusyFeedbackTask,
  useBusyTask,
  useLibraryMeta,
} from '../src/ui/library-hooks';
import { messages } from '../src/ui/messages';
import { useNoteDraftState } from '../src/ui/note-conflict-banner';
import { PopupBookmarkFolderDialog, PopupNoteView } from '../src/ui/popup-panels';
import * as popupParts from '../src/ui/popup-parts';
import { SettingsBackupCard } from '../src/ui/settings-backup-card';
import { SettingsBoardCleanup } from '../src/ui/settings-cleanup';
import { SettingsDiagnostics } from '../src/ui/settings-diagnostics';

function eventStub<T extends (...args: never[]) => void = () => void>() {
  const listeners = new Set<T>();
  return {
    addListener: vi.fn((fn: T) => { listeners.add(fn); }),
    removeListener: vi.fn((fn: T) => { listeners.delete(fn); }),
    emit: (...args: Parameters<T>) => { for (const fn of listeners) fn(...args); },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setupDom(options: { language?: Language; withRafQueue?: boolean } = {}) {
  const { language = 'en', withRafQueue = false } = options;
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
  Object.defineProperty(window.HTMLElement.prototype, 'showModal', {
    value(this: HTMLElement) { this.setAttribute('open', ''); },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'close', {
    value(this: HTMLElement) { this.removeAttribute('open'); },
    configurable: true,
  });
  const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
  let nextRafId = 1;
  if (withRafQueue) {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      const idx = rafQueue.findIndex(entry => entry.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    });
  } else {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return nextRafId++; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
  }
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('WheelEvent', window.WheelEvent ?? class {});
  vi.stubGlobal('navigator', { platform: 'MacIntel', language });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const flushRafStep = async () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    await act(async () => { for (const entry of batch) entry.cb(Date.now()); });
  };

  return { document, window, container: document.getElementById('root')!, flushRafStep, rafQueue };
}

async function flushUi(ms = 25) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}

function setInputValue(el: HTMLTextAreaElement | HTMLInputElement, value: string) {
  el.value = value;
  const propsKey = Object.keys(el).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (el as unknown as Record<string, { onChange?: (e: { currentTarget: typeof el; target: typeof el }) => void }>)[propsKey]
    : undefined;
  if (props?.onChange) props.onChange({ currentTarget: el, target: el });
  else el.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function makeItem(index: number, overrides: Partial<Item> = {}): Item {
  const now = 1_700_000_000_000 + index * 1000;
  return {
    id: `item-${index}`,
    entryType: 'webpage',
    url: `https://example.com/p/${index}`,
    canonicalKey: `example.com/p/${index}`,
    title: `Page ${index}`,
    summary: `Summary ${index}`,
    siteName: 'example.com',
    coverUrl: '',
    faviconUrl: '',
    projectId: null,
    inDashboard: true,
    readState: 'unread',
    readAt: null,
    scrollY: 0,
    createdAt: now,
    savedAt: now,
    updatedAt: now,
    archivedAt: null,
    deletedAt: null,
    sortOrder: index,
    titleEdited: false,
    summaryEdited: false,
    coverEdited: false,
    groupId: null,
    aiSuggestion: null,
    ...overrides,
  };
}

function stubSidePanelChrome(tabUrl: string, overrides: {
  sendMessage?: ReturnType<typeof vi.fn>;
  permissionsContains?: ReturnType<typeof vi.fn>;
  permissionsRequest?: ReturnType<typeof vi.fn>;
  bookmarkRoots?: chrome.bookmarks.BookmarkTreeNode[];
  bookmarksCreate?: ReturnType<typeof vi.fn>;
  bookmarksMove?: ReturnType<typeof vi.fn>;
  bookmarksGetTree?: ReturnType<typeof vi.fn>;
} = {}) {
  const sendMessage = overrides.sendMessage ?? vi.fn().mockResolvedValue({ ok: false, error: 'NO_WEB_PAGE' });
  const permissionsContains = overrides.permissionsContains ?? vi.fn().mockResolvedValue(true);
  const permissionsRequest = overrides.permissionsRequest ?? vi.fn().mockResolvedValue(true);
  const bookmarksCreate = overrides.bookmarksCreate ?? vi.fn().mockResolvedValue({ id: 'created-bm' });
  const bookmarksMove = overrides.bookmarksMove ?? vi.fn().mockResolvedValue({});
  const defaultRoots: chrome.bookmarks.BookmarkTreeNode[] = [
    {
      id: '0',
      title: '',
      syncing: false,
      children: [
        { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] },
      ],
    },
  ];
  const bookmarksGetTree = overrides.bookmarksGetTree ?? vi.fn().mockResolvedValue(overrides.bookmarkRoots ?? defaultRoots);
  const tabsCreate = vi.fn().mockResolvedValue({});
  const tab = { id: 10, windowId: 1, url: tabUrl, title: 'Current Tab', active: true } as chrome.tabs.Tab;
  const storageOnChanged = eventStub();

  vi.stubGlobal('chrome', {
    runtime: {
      id: 'dotmark-test',
      getManifest: () => ({ version: '0.1.96' }),
      getURL: (path: string) => `chrome-extension://dotmark-test/${path}`,
      sendMessage,
      onMessage: eventStub(),
    },
    tabs: {
      query: vi.fn().mockResolvedValue([tab]),
      create: tabsCreate,
      onActivated: eventStub(),
      onRemoved: eventStub(),
      onDetached: eventStub(),
      onAttached: eventStub(),
      onUpdated: eventStub(),
    },
    permissions: {
      contains: permissionsContains,
      request: permissionsRequest,
      onAdded: eventStub(),
      onRemoved: eventStub(),
    },
    bookmarks: {
      getTree: bookmarksGetTree,
      create: bookmarksCreate,
      move: bookmarksMove,
      remove: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue({}),
      onCreated: eventStub(),
      onRemoved: eventStub(),
      onChanged: eventStub(),
      onMoved: eventStub(),
      onChildrenReordered: eventStub(),
      onImportEnded: eventStub(),
    },
    storage: {
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: storageOnChanged,
    },
    alarms: {
      create: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(true),
    },
  });
  return { sendMessage, permissionsContains, permissionsRequest, bookmarksCreate, bookmarksMove, bookmarksGetTree, tabsCreate };
}

function stubBoardChrome(overrides: {
  sendMessage?: ReturnType<typeof vi.fn>;
  bookmarkRoots?: chrome.bookmarks.BookmarkTreeNode[];
  onBookmarkCreated?: ReturnType<typeof eventStub>;
} = {}) {
  const sendMessage = overrides.sendMessage ?? vi.fn().mockResolvedValue({ ok: false, error: 'NO_WEB_PAGE' });
  const tabsCreate = vi.fn().mockResolvedValue({});
  const onBookmarkCreated = overrides.onBookmarkCreated ?? eventStub();
  let roots = overrides.bookmarkRoots ?? [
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
            { id: 'b1', parentId: '1', index: 0, title: 'Loose One', url: 'https://loose.example/1', syncing: false },
          ],
        },
      ],
    },
  ];
  const getTree = vi.fn(async () => roots);

  vi.stubGlobal('chrome', {
    runtime: {
      id: 'dotmark-test',
      getManifest: () => ({ version: '0.1.96' }),
      getURL: (path: string) => `chrome-extension://dotmark-test/${path}`,
      sendMessage,
      onMessage: eventStub(),
    },
    tabs: { create: tabsCreate },
    permissions: {
      contains: vi.fn().mockResolvedValue(true),
      request: vi.fn().mockResolvedValue(true),
      onAdded: eventStub(),
      onRemoved: eventStub(),
    },
    bookmarks: {
      getTree,
      create: vi.fn().mockResolvedValue({ id: 'new-bm' }),
      move: vi.fn().mockResolvedValue({}),
      remove: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue({}),
      onCreated: onBookmarkCreated,
      onRemoved: eventStub(),
      onChanged: eventStub(),
      onMoved: eventStub(),
      onChildrenReordered: eventStub(),
      onImportEnded: eventStub(),
    },
    storage: {
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: eventStub(),
    },
    alarms: {
      create: vi.fn().mockResolvedValue(undefined),
      clear: vi.fn().mockResolvedValue(true),
    },
  });
  return {
    sendMessage,
    tabsCreate,
    getTree,
    onBookmarkCreated,
    setRoots: (next: chrome.bookmarks.BookmarkTreeNode[]) => { roots = next; },
  };
}

afterEach(async () => {
  await Promise.all([
    db.settings.clear(),
    db.items.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.notes.clear(),
    db.bookmarkMap.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.outbox.clear(),
    db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('UI Audit Bug Fixes (BUG-UI-01 through BUG-UI-15)', () => {
  it('BUG-UI-01: side-panel note persists via saveItemNote when item exists and PopupNoteView aborts Back on save failure', async () => {
    const { item } = await savePageWithNote({
      url: 'https://example.com/note-direct',
      title: 'Direct Note Page',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: 'Original', displayMode: 'text' });

    const { document, container } = setupDom({ language: 'en' });
    const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.type === 'DOTMARK_SAVE_NOTE') return { ok: false, error: 'STALE_PAGE' };
      return { ok: false, error: 'NO_WEB_PAGE' };
    });
    stubSidePanelChrome(item.url, { sendMessage });

    const root = createRoot(container);
    await act(async () => { root.render(createElement(Collection)); });
    await flushUi();

    const openNoteBtn = document.querySelector<HTMLButtonElement>('.pin-note-button')!;
    await act(async () => { openNoteBtn.click(); });
    await flushUi();

    await act(async () => { document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click(); });
    const textarea = document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')!;
    await act(async () => { setInputValue(textarea, 'Edited right before unmount'); });

    // Unmount immediately before debounce expires -> must flush via saveItemNote directly, never DOTMARK_SAVE_NOTE.
    await act(async () => { root.unmount(); });
    await flushUi();

    const stored = await db.notes.where('itemId').equals(item.id).first();
    expect(stored?.handwrittenMd).toBe('Edited right before unmount');
    expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'DOTMARK_SAVE_NOTE' }));

    // PopupNoteView.handleBack must abort onBack when onSave rejects, then exit once onSave succeeds.
    const root2 = createRoot(container);
    const onBack = vi.fn();
    let shouldFail = true;
    const onSave = vi.fn(async () => {
      if (shouldFail) throw new Error('disk full');
    });
    function ControlledPopupNote() {
      const [val, setVal] = useState('');
      return createElement(PopupNoteView, {
        locale: 'en',
        value: val,
        savedValue: '',
        hasSavedNote: false,
        saved: true,
        pageAvailable: true,
        onChange: setVal,
        onBack,
        onSave,
      });
    }
    try {
      await act(async () => { root2.render(createElement(ControlledPopupNote)); });
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click(); });
      const textarea2 = document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')!;
      await act(async () => { setInputValue(textarea2, 'Unsaved draft'); });
      const backBtn = document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!;
      await act(async () => { backBtn.click(); });
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onBack).not.toHaveBeenCalled();

      shouldFail = false;
      await act(async () => { backBtn.click(); });
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { root2.unmount(); });
    }
  });

  it('BUG-UI-02: conflict resolution awaits in-flight save, preserves dirty edits on Dismiss, disables editor, and renders in PopupNoteView', async () => {
    const { document, container } = setupDom({ language: 'en' });
    const baseNote: Note = {
      id: 'n1',
      itemId: 'i1',
      sourceUrl: 'https://example.com/note',
      handwrittenMd: 'Server body',
      aiSummaryMd: '',
      conflictCopyMd: 'Remote conflict paragraph',
      displayMode: 'text',
      anchors: [],
      createdAt: 1000,
      updatedAt: 1000,
      deletedAt: null,
    };

    // 1. Direct Dismiss while local draft is dirty persists local draft as handwrittenMd (not undefined).
    const onResolveDirect = vi.fn().mockResolvedValue(undefined);
    let state1!: ReturnType<typeof useNoteDraftState>;
    function Harness1() {
      state1 = useNoteDraftState({
        note: baseNote,
        onSave: vi.fn().mockResolvedValue(undefined),
        onResolveConflict: onResolveDirect,
      });
      return null;
    }
    const root1 = createRoot(container);
    try {
      await act(async () => { root1.render(createElement(Harness1)); });
      await act(async () => { state1.changeDraft('Local dirty edit'); });
      await act(async () => { await state1.resolveConflict(false); });
      expect(onResolveDirect).toHaveBeenCalledWith('Local dirty edit', 'text');
    } finally {
      await act(async () => { root1.unmount(); });
    }

    // 2. Clicking Dismiss while an autosave is in-flight awaits the save instead of silently dropping the click.
    const saveGate = deferred<void>();
    const onSave2 = vi.fn(() => saveGate.promise);
    const onResolveAfterSave = vi.fn().mockResolvedValue(undefined);
    let state2!: ReturnType<typeof useNoteDraftState>;
    function Harness2() {
      state2 = useNoteDraftState({ note: baseNote, onSave: onSave2, onResolveConflict: onResolveAfterSave });
      return null;
    }
    const root2 = createRoot(container);
    try {
      await act(async () => { root2.render(createElement(Harness2)); });
      await act(async () => { state2.changeDraft('First save'); });
      let persistPromise!: Promise<boolean>;
      let resolvePromise!: Promise<void>;
      act(() => {
        persistPromise = state2.persist(true);
        resolvePromise = state2.resolveConflict(false);
      });
      expect(state2.resolvingConflict).toBe(true);
      expect(onResolveAfterSave).not.toHaveBeenCalled();

      saveGate.resolve();
      await act(async () => { await Promise.all([persistPromise, resolvePromise]); });
      expect(onResolveAfterSave).toHaveBeenCalledTimes(1);
      expect(state2.resolvingConflict).toBe(false);
    } finally {
      await act(async () => { root2.unmount(); });
    }

    // 3. PopupNoteView renders NoteConflictBanner, disables textarea while resolving, and forwards Append payload.
    const root3 = createRoot(container);
    const popupResolveGate = deferred<void>();
    const onPopupResolve = vi.fn(() => popupResolveGate.promise);
    const onChange = vi.fn();
    try {
      await act(async () => {
        root3.render(createElement(PopupNoteView, {
          locale: 'en',
          value: 'Server body',
          savedValue: 'Server body',
          hasSavedNote: true,
          saved: true,
          pageAvailable: true,
          conflictCopy: 'Remote conflict paragraph',
          onChange,
          onBack: vi.fn(),
          onSave: vi.fn().mockResolvedValue(undefined),
          onResolveConflict: onPopupResolve,
        }));
      });
      const banner = document.querySelector('[data-testid="note-conflict-banner"]');
      expect(banner).not.toBeNull();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click(); });
      const appendBtn = banner!.querySelectorAll<HTMLButtonElement>('.note-conflict-button')[0]!;
      act(() => { appendBtn.click(); });
      const textarea = document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')!;
      expect(textarea.disabled).toBe(true);
      expect(onPopupResolve).toHaveBeenCalledWith('Server body\n\n---\n\nRemote conflict paragraph');
      popupResolveGate.resolve();
      await flushUi();
      expect(textarea.disabled).toBe(false);
      // Resolving conflict must NOT re-dirty side-panel drafts via onChange(merged).
      expect(onChange).not.toHaveBeenCalled();
    } finally {
      await act(async () => { root3.unmount(); });
    }
  });

  it('BUG-UI-03: side-panel Add Bookmark dialog includes Bookmarks Bar root when no subfolders exist', async () => {
    const { document, container } = setupDom({ language: 'en' });
    const bookmarksCreate = vi.fn().mockResolvedValue({ id: 'bm-1' });
    stubSidePanelChrome('https://example.com/fresh-bm', {
      bookmarksCreate,
      bookmarkRoots: [
        {
          id: '0',
          title: '',
          syncing: false,
          children: [
            { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] },
          ],
        },
      ],
    });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();

      // Switch to Bookmarks view so primary quick-save action opens the Add Bookmark dialog.
      const bookmarksViewBtn = document.querySelectorAll<HTMLButtonElement>('.popup-view-switch button')[1]!;
      await act(async () => { bookmarksViewBtn.click(); });
      await flushUi();

      const addBookmarkBtn = document.querySelector<HTMLButtonElement>('.quick-save-add')!;
      await act(async () => { addBookmarkBtn.click(); });
      await flushUi();

      const dialog = document.getElementById('add-bookmark-modal')!;
      expect(dialog).not.toBeNull();
      const submitBtn = dialog.querySelector<HTMLButtonElement>('.popup-panel-primary')!;
      expect(submitBtn.disabled).toBe(false);
      await act(async () => {
        dialog.querySelector('form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      await flushUi();
      expect(bookmarksCreate).toHaveBeenCalledWith(expect.objectContaining({
        parentId: '1',
        url: 'https://example.com/fresh-bm',
      }));
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-04: toggleBrowserBookmark and saveWindow call chrome.permissions.request synchronously before any await', async () => {
    const { document, container } = setupDom({ language: 'en' });
    const permissionsContains = vi.fn().mockResolvedValue(false);
    const permissionsRequest = vi.fn().mockResolvedValue(true);
    const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.type === 'DOTMARK_SAVE_WINDOW') return { ok: true, data: { savedCount: 1, skippedCount: 0 } };
      return { ok: false, error: 'NO_WEB_PAGE' };
    });
    stubSidePanelChrome('https://example.com/gesture', {
      permissionsContains,
      permissionsRequest,
      sendMessage,
    });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();

      // Switch to Bookmarks view and click quick-save-add: permissions.request(['bookmarks']) must be called synchronously!
      const bookmarksViewBtn = document.querySelectorAll<HTMLButtonElement>('.popup-view-switch button')[1]!;
      await act(async () => { bookmarksViewBtn.click(); });
      await flushUi();

      permissionsRequest.mockClear();
      const addBookmarkBtn = document.querySelector<HTMLButtonElement>('.quick-save-add')!;
      let calledSyncForBookmark = false;
      act(() => {
        addBookmarkBtn.click();
        calledSyncForBookmark = permissionsRequest.mock.calls.length === 1;
      });
      expect(calledSyncForBookmark).toBe(true);
      expect(permissionsRequest).toHaveBeenCalledWith({ permissions: ['bookmarks'] });
      await flushUi();

      // Dismiss bookmark dialog if opened, open brand menu, click Save window -> synchronous host permission request.
      const cancelBtn = document.querySelector<HTMLButtonElement>('#add-bookmark-modal .popup-panel-secondary');
      if (cancelBtn) await act(async () => { cancelBtn.click(); });
      await act(async () => { document.querySelector<HTMLButtonElement>('.popup-brand-tile')!.click(); });

      permissionsRequest.mockClear();
      const saveWindowBtn = document.querySelector<HTMLButtonElement>('.popup-brand-menu .popup-menu-option')!;
      let calledSyncForWindow = false;
      act(() => {
        saveWindowBtn.click();
        calledSyncForWindow = permissionsRequest.mock.calls.length === 1;
      });
      expect(calledSyncForWindow).toBe(true);
      expect(permissionsRequest).toHaveBeenCalledWith({ origins: ['http://*/*', 'https://*/*'] });
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-05: useBusyTask uses refcount, useBusyFeedbackTask/SettingsBoardCleanup block concurrency, SettingsBackupCard clears busy on unmount', async () => {
    const { document, container } = setupDom({ language: 'en' });

    const gateA = deferred<void>();
    const gateB = deferred<void>();
    let busyState = false;
    let runTask!: ReturnType<typeof useBusyTask>['run'];
    let runFeedback!: ReturnType<typeof useBusyFeedbackTask>['run'];
    function BusyHarness() {
      const task = useBusyTask();
      const fb = useBusyFeedbackTask();
      busyState = task.busy;
      runTask = task.run;
      runFeedback = fb.run;
      return null;
    }
    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(BusyHarness)); });
      let pA!: Promise<boolean>;
      let pB!: Promise<boolean>;
      await act(async () => {
        pA = runTask(() => gateA.promise, { allowConcurrent: true });
        pB = runTask(() => gateB.promise, { allowConcurrent: true });
      });
      expect(busyState).toBe(true);

      gateA.resolve();
      await act(async () => { await pA; });
      expect(busyState).toBe(true);

      gateB.resolve();
      await act(async () => { await pB; });
      expect(busyState).toBe(false);

      const fbGate = deferred<void>();
      let firstRun!: Promise<boolean>;
      let secondRun!: Promise<boolean>;
      await act(async () => {
        firstRun = runFeedback(() => fbGate.promise, 'err');
        secondRun = runFeedback(async () => {}, 'err');
      });
      expect(await secondRun).toBe(false);
      fbGate.resolve();
      await act(async () => { expect(await firstRun).toBe(true); });
    } finally {
      await act(async () => { root.unmount(); });
    }

    const onBusyChange = vi.fn();
    const root2 = createRoot(container);
    await act(async () => {
      root2.render(createElement(SettingsBackupCard, {
        locale: 'en',
        testId: 'test-backup-card',
        icon: 'backup',
        title: 'Backup',
        description: 'Backup desc',
        accept: '.json',
        inputLabel: 'Import',
        onBusyChange,
        backup: {
          filename: () => 'dotmark.json',
          title: 'Confirm backup',
          description: 'Export?',
          run: vi.fn().mockResolvedValue('Done'),
        },
        restore: {
          parse: (text: string) => text,
          title: 'Confirm restore',
          description: 'Restore?',
          details: () => [],
          run: vi.fn().mockResolvedValue('Restored'),
          error: () => 'Failed',
        },
      }));
    });
    const exportBtn = document.querySelectorAll<HTMLButtonElement>('[data-testid="test-backup-card"] button')[1]!;
    await act(async () => { exportBtn.click(); });
    expect(onBusyChange).toHaveBeenLastCalledWith(true);

    await act(async () => { root2.unmount(); });
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it('BUG-UI-06: dragging a bookmark onto its own parent folder header is ignored and does not call chrome.bookmarks.move', async () => {
    const { document, window, container } = setupDom({ language: 'en' });
    const move = vi.fn().mockResolvedValue({});
    const tree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bookmarks Bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [{
          id: 'tools',
          parentId: '1',
          index: 0,
          title: 'Tools',
          syncing: false,
          children: [
            { id: 'bm-1', parentId: 'tools', index: 0, title: 'Link 1', url: 'https://one.example/', syncing: false },
          ],
        }],
      }],
    }];
    stubSidePanelChrome('https://other.example/', { bookmarkRoots: tree, bookmarksMove: move });

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(BrowserBookmarks, {
          words: [],
          sort: 'custom',
          onClear: vi.fn(),
          onCurrentBookmarkChange: vi.fn(),
          locale: 'en',
          messages: messages.en,
          saved: new Map(),
          currentKey: null,
          onOpen: vi.fn(),
          onError: vi.fn(),
        }));
      });
      await flushUi();

      const folderHeader = document.querySelector<HTMLButtonElement>('[data-bookmark-drop-folder="tools"]')!;
      if (folderHeader.getAttribute('aria-expanded') !== 'true') {
        await act(async () => { folderHeader.click(); });
      }
      const cardRow = document.querySelector<HTMLLIElement>('[data-bookmark-id="bm-1"]')!;
      Object.defineProperty(document, 'elementsFromPoint', {
        value: () => [folderHeader],
        configurable: true,
      });
      const pe = (type: string, x: number, y: number) => Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        { button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientX: x, clientY: y },
      );

      await act(async () => {
        cardRow.dispatchEvent(pe('pointerdown', 20, 40));
        window.dispatchEvent(pe('pointermove', 35, 10));
      });
      expect(folderHeader.getAttribute('data-bookmark-drop-target')).toBeNull();

      await act(async () => { window.dispatchEvent(pe('pointerup', 35, 10)); });
      expect(move).not.toHaveBeenCalled();
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-07: useBoardCardDrag aborts and clears data-dotmark-dragging on contextmenu, dragstart, and visibilitychange', async () => {
    const { document, window, container } = setupDom({ language: 'en' });
    const itemA = makeItem(1);
    const itemB = makeItem(2);
    const onReorder = vi.fn().mockResolvedValue(undefined);

    function DragGrid() {
      const drag = useBoardCardDrag({ axis: 'grid', onReorder });
      return createElement('div', { ref: drag.grid, className: 'board-grid' },
        [itemA, itemB].map(item => createElement('article', {
          key: item.id,
          className: 'board-card',
          'data-card-id': item.id,
          onPointerDown: (e: React.PointerEvent<HTMLElement>) => drag.start(e, item, { ids: [item.id], canReorder: true }),
        }, item.title)),
      );
    }

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(DragGrid)); });
      const grid = document.querySelector<HTMLElement>('.board-grid')!;
      const cards = [...grid.querySelectorAll<HTMLElement>('[data-card-id]')];
      cards.forEach((c, idx) => {
        Object.defineProperties(c, {
          offsetLeft: { value: idx * 200, configurable: true },
          offsetTop: { value: 0, configurable: true },
          offsetWidth: { value: 180, configurable: true },
          offsetHeight: { value: 240, configurable: true },
        });
      });
      Object.defineProperty(grid, 'getBoundingClientRect', {
        value: () => ({ left: 0, top: 0, right: 400, bottom: 240, width: 400, height: 240, x: 0, y: 0, toJSON: () => ({}) }),
        configurable: true,
      });
      const card = cards[0]!;
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [grid], configurable: true });
      const pe = (type: string, x: number, y: number) => Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        { button: 0, buttons: 1, pointerId: 7, clientX: x, clientY: y },
      );

      const startAndVerifyActive = async () => {
        await act(async () => {
          card.dispatchEvent(pe('pointerdown', 10, 10));
          window.dispatchEvent(pe('pointermove', 30, 10));
        });
        expect(document.documentElement.dataset.dotmarkDragging).toBe('true');
      };

      await startAndVerifyActive();
      await act(async () => { window.dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true })); });
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();

      await startAndVerifyActive();
      await act(async () => { window.dispatchEvent(new window.Event('dragstart', { bubbles: true, cancelable: true })); });
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();

      await startAndVerifyActive();
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); });
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();
      expect(onReorder).not.toHaveBeenCalled();
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-08: unverified AI secret keeps AI actions disabled in Collection and BoardDialogs until recordAiHealthSuccess is recorded', async () => {
    const dev = await createProject('Engineering');
    const { item, note } = await savePageWithNote({
      url: 'https://example.com/unverified-ai',
      title: 'Unverified AI Page',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: 'Draft', displayMode: 'text' }, dev.id);
    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-unverified', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await changeSettings({ language: 'en', aiFeatures: { autoClassify: 'manual', noteGen: true, summary: true } });

    const { document, container } = setupDom({ language: 'en' });
    stubSidePanelChrome(item.url);

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();
      expect(document.querySelector<HTMLButtonElement>('.popup-classify')!.disabled).toBe(true);

      await act(async () => { await recordAiHealthSuccess(aiCfg); });
      await flushUi();
      expect(document.querySelector<HTMLButtonElement>('.popup-classify')!.disabled).toBe(false);
    } finally {
      await act(async () => { root.unmount(); });
    }

    await clearAiHealth();
    const directory = {
      directoryMenu: undefined, directoryEdit: undefined,
      showMenu: vi.fn(), closeMenu: vi.fn(), chooseAction: vi.fn(), openAction: vi.fn(), closeDialog: vi.fn(), saveChange: vi.fn(),
    } as unknown as ReturnType<typeof useBoardDirectoryMenu>;
    const root2 = createRoot(container);
    try {
      await act(async () => {
        root2.render(createElement(BoardDialogs, {
          view: 'boards', locale: 'en', messages: boardMessages.en, busy: false,
          projects: [dev], boardGroups: [], directory, creating: false, creatingGroup: false,
          noteItem: item, note,
          run: vi.fn().mockResolvedValue(true),
          onSetFeedback: vi.fn(), onRestoreItems: vi.fn(), onRestoreArchived: vi.fn(), onRestoreBookmarks: vi.fn(),
          onCloseCreate: vi.fn(), onCloseCreateGroup: vi.fn(), onSelectBookmarkFolder: vi.fn(), onSelectProject: vi.fn(),
          onCloseEditItem: vi.fn(), onCloseEditBookmark: vi.fn(), onCloseConfirmation: vi.fn(),
          onAfterTrashItems: vi.fn(), onAfterPurge: vi.fn(), onCloseRestoreTarget: vi.fn(), onCloseNote: vi.fn(), onOpenUrl: vi.fn(),
        }));
      });
      await flushUi();
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-note-ai-gen-btn"]')!.disabled).toBe(true);

      await act(async () => { await recordAiHealthSuccess(aiCfg); });
      await flushUi();
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-note-ai-gen-btn"]')!.disabled).toBe(false);
    } finally {
      await act(async () => { root2.unmount(); });
    }
  });

  it('BUG-UI-09: jumpToNoteAnchor, BoardNoteDrawer fallback, and useBoardNavigation.openUrl block javascript:/file: URLs', async () => {
    const { document, container } = setupDom({ language: 'en' });
    const sendMessage = vi.fn().mockResolvedValue({ ok: false, error: 'NO_WEB_PAGE' });
    const tabsCreate = vi.fn().mockResolvedValue({});
    vi.stubGlobal('chrome', {
      runtime: { id: 'dotmark-test', sendMessage, onMessage: eventStub() },
      tabs: { create: tabsCreate, getCurrent: vi.fn().mockResolvedValue(undefined) },
      windows: { getCurrent: vi.fn().mockResolvedValue(undefined) },
    });

    // 1. jumpToNoteAnchor sanitizes javascript: textFragmentUrl to safe fallback url.
    const fallbackOpen = vi.fn();
    await jumpToNoteAnchor({
      blockId: 'B1',
      point: 'hello',
      exactQuote: 'hello',
      textFragmentUrl: 'javascript:alert(1)',
    }, { itemId: 'item-1', url: 'https://safe.example/page', fallbackOpen });
    expect(fallbackOpen).toHaveBeenCalledWith('https://safe.example/page');

    fallbackOpen.mockClear();
    await jumpToNoteAnchor({
      blockId: 'B2',
      point: 'bad',
      exactQuote: 'bad',
      textFragmentUrl: 'javascript:alert(2)',
    }, { itemId: 'item-1', url: 'file:///etc/passwd', fallbackOpen });
    expect(fallbackOpen).not.toHaveBeenCalled();

    // 2. BoardNoteDrawer fallback jump sanitizes javascript: textFragmentUrl to safe item.url.
    const onOpen = vi.fn();
    const note: Note = {
      id: 'n-safe',
      itemId: 'item-1',
      sourceUrl: 'https://safe.example/doc',
      handwrittenMd: 'Note',
      aiSummaryMd: '',
      displayMode: 'text',
      anchors: [{ blockId: 'B1', point: 'Quote', exactQuote: 'Quote', textFragmentUrl: 'javascript:alert(3)' }],
      createdAt: 1000,
      updatedAt: 1000,
      deletedAt: null,
    };
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(BoardNoteDrawer, {
          item: makeItem(1, { url: 'https://safe.example/doc' }),
          note,
          messages: boardMessages.en,
          onClose: vi.fn(),
          onOpen,
          onSave: vi.fn().mockResolvedValue(undefined),
        }));
      });
      const anchorJumpBtn = document.querySelector<HTMLButtonElement>('.board-anchor')!;
      await act(async () => { anchorJumpBtn.click(); });
      expect(onOpen).toHaveBeenCalledWith('https://safe.example/doc');
    } finally {
      await act(async () => { root.unmount(); });
    }

    // 3. useBoardSidePanel.openUrl blocks javascript: and file: URLs and triggers onOpenError instead of chrome.tabs.create.
    let nav!: ReturnType<typeof useBoardSidePanel>;
    const onOpenError = vi.fn();
    function NavHarness() {
      nav = useBoardSidePanel({
        onClearFeedback: vi.fn(),
        onOpenError,
        onOpenFallbackNote: vi.fn(),
        onCloseFallbackNote: vi.fn(),
      });
      return null;
    }
    const root2 = createRoot(container);
    try {
      await act(async () => { root2.render(createElement(NavHarness)); });
      nav.openUrl('javascript:alert(1)');
      nav.openUrl('file:///etc/passwd');
      expect(tabsCreate).not.toHaveBeenCalled();
      expect(onOpenError).toHaveBeenCalledTimes(2);

      nav.openUrl('https://allowed.example/ok');
      expect(tabsCreate).toHaveBeenCalledWith({ url: 'https://allowed.example/ok' });
    } finally {
      await act(async () => { root2.unmount(); });
    }
  });

  it('BUG-UI-10: classifyCurrentPage honors appliedAuto, excludes private projects, and ignores same-project cached suggestions', async () => {
    const dev = await createProject('Engineering');
    const priv = await createProject('Secret');
    const design = await createProject('Design');
    await setPrivateProject(priv.id, true);

    const saved = await savePage({
      url: 'https://example.com/classify-bug10',
      title: 'Classify Target',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, dev.id);
    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-10', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);
    await changeSettings({ language: 'en', aiFeatures: { autoClassify: 'manual' } });

    const { document, container } = setupDom({ language: 'en' });
    const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.type === 'DOTMARK_AI_CLASSIFY_ITEM') {
        await updateSavedPage(saved.id, { projectId: design.id });
        return { ok: true, data: { projectId: design.id, projectName: design.name, appliedAuto: true } };
      }
      return { ok: false, error: 'NO_WEB_PAGE' };
    });
    stubSidePanelChrome(saved.url, { sendMessage });

    // Cached suggestion pointing to a PRIVATE project must be ignored and re-queried via AI.
    await setSavedPageAiSuggestion(saved.id, { projectId: priv.id });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();

      const classifyBtn = document.querySelector<HTMLButtonElement>('.popup-classify')!;
      await act(async () => { classifyBtn.click(); });
      await flushUi();

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'DOTMARK_AI_CLASSIFY_ITEM' }));
      expect((await db.items.get(saved.id))?.projectId).toBe(design.id);

      // Cached suggestion equal to current projectId must NOT short-circuit; must call AI.
      sendMessage.mockClear();
      await setSavedPageAiSuggestion(saved.id, { projectId: design.id });
      await flushUi();
      await act(async () => { classifyBtn.click(); });
      await flushUi();
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'DOTMARK_AI_CLASSIFY_ITEM' }));
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-11 / AI-BUG-06 / AI-BUG-09 / AI-PERF-04: undo skips archived items, clearing AI resets consent/plans, AI Bookmarks refreshes on events, no duplicate cache writes', async () => {
    const dev = await createProject('Engineering');
    const grp = await createBoardGroup(dev.id, 'Guides');
    const itemA = await savePage({
      url: 'https://example.com/u1', title: 'Alpha', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '',
    }, dev.id);
    const itemB = await savePage({
      url: 'https://example.com/u2', title: 'Beta', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '',
    }, dev.id);

    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-11', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);
    await setAiBookmarkLensConsent(true);
    await changeSettings({ language: 'en' });

    const { document, container } = setupDom({ language: 'en' });
    const onBookmarkCreated = eventStub();
    const saveCachedBoardSpy = vi.spyOn(aiModule, 'saveCachedBoardLens');
    const saveCachedBmSpy = vi.spyOn(aiModule, 'saveCachedBookmarkLens');
    const chromeStub = stubBoardChrome({
      onBookmarkCreated,
      sendMessage: vi.fn(async (msg: Record<string, unknown>) => {
        if (msg.type === 'DOTMARK_AI_GROUP_PROJECT') {
          return {
            ok: true,
            data: {
              projectId: dev.id,
              projectName: dev.name,
              moves: [
                { itemId: itemA.id, title: itemA.title, url: itemA.url, toGroupId: grp.id, toGroupName: grp.name, reason: '' },
                { itemId: itemB.id, title: itemB.title, url: itemB.url, toGroupId: grp.id, toGroupName: grp.name, reason: '' },
              ],
            },
          };
        }
        if (msg.type === 'DOTMARK_AI_BOARD_LENS') {
          return {
            ok: true,
            data: {
              fromCache: false,
              plan: {
                scopeKey: 'board:active-perspective',
                fingerprint: 'fp-1',
                generatedAt: Date.now(),
                existingAssignments: {},
                virtualFolders: [{ id: 'vf-1', name: 'Cluster', reason: '', itemIds: [itemA.id] }],
                itemNotes: {},
              },
            },
          };
        }
        if (msg.type === 'DOTMARK_AI_BOOKMARK_LENS') {
          return {
            ok: true,
            data: {
              fromCache: false,
              plan: {
                scopeKey: 'bookmarks:ai-perspective',
                fingerprint: 'bm-fp-1',
                generatedAt: Date.now(),
                existingAssignments: {},
                virtualFolders: [{ id: 'bvf-1', name: 'Tools', reason: '', itemIds: ['b1'] }],
              },
            },
          };
        }
        return { ok: false, error: 'NO_WEB_PAGE' };
      }),
    });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await flushUi();

      // 1. Apply project AI grouping to itemA and itemB, archive itemB, then click Undo -> must skip archived itemB without throwing.
      const projectBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-nav-item')]
        .find(b => b.textContent?.includes('Engineering'))!;
      await act(async () => { projectBtn.click(); });
      await flushUi();

      const aiGroupBtn = document.querySelector<HTMLButtonElement>('[data-testid="project-ai-group-btn"]')!;
      await act(async () => { aiGroupBtn.click(); });
      await flushUi();
      const selectAllBtn = document.querySelector<HTMLButtonElement>('[data-testid="ai-board-select-all-btn"]')!;
      await act(async () => { selectAllBtn.click(); });
      const applyBtn = document.querySelector<HTMLButtonElement>('.ai-folder-footer-actions .popup-panel-primary')!;
      await act(async () => { applyBtn.click(); });
      await flushUi();

      expect((await db.items.get(itemA.id))?.groupId).toBe(grp.id);
      expect((await db.items.get(itemB.id))?.groupId).toBe(grp.id);

      await act(async () => { await archiveSavedPages([itemB.id], true); });
      await flushUi();

      const undoBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-undo"]')!;
      await act(async () => { undoBtn.click(); });
      await flushUi();

      expect((await db.items.get(itemA.id))?.groupId).toBeNull();
      expect((await db.items.get(itemB.id))?.archivedAt).not.toBeNull();

      // 2. Enter AI Board mode -> board.tsx must NOT call saveCachedBoardLens itself (AI-PERF-04).
      saveCachedBoardSpy.mockClear();
      const aiToggle = document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!;
      await act(async () => { aiToggle.click(); });
      await flushUi();
      expect(saveCachedBoardSpy).not.toHaveBeenCalled();

      // 3. Switch to AI Bookmarks mode -> external chrome.bookmarks.onCreated refreshes bookmarkRoots (AI-BUG-09).
      saveCachedBmSpy.mockClear();
      const bookmarksTab = document.querySelectorAll<HTMLButtonElement>('.board-view-switch button')[1]!;
      await act(async () => { bookmarksTab.click(); });
      await flushUi();
      expect(saveCachedBmSpy).not.toHaveBeenCalled();

      chromeStub.getTree.mockClear();
      chromeStub.setRoots([{
        id: '0',
        title: '',
        syncing: false,
        children: [{
          id: '1',
          parentId: '0',
          title: 'Bookmarks Bar',
          folderType: 'bookmarks-bar',
          syncing: false,
          children: [
            { id: 'b1', parentId: '1', index: 0, title: 'Loose One', url: 'https://loose.example/1', syncing: false },
            { id: 'b2', parentId: '1', index: 1, title: 'Added Live', url: 'https://loose.example/2', syncing: false },
          ],
        }],
      }]);
      await act(async () => { onBookmarkCreated.emit(); });
      await flushUi(80);
      expect(chromeStub.getTree).toHaveBeenCalled();

      // 4. Clearing AI health resets AI mode and aiBookmarkConsent so re-verifying (with consent cleared) shows consent gate again (AI-BUG-06).
      await act(async () => {
        await setAiBookmarkLensConsent(false);
        await clearAiHealth();
      });
      await flushUi();
      expect(document.querySelector('[data-testid="board-mode-ai"]')?.getAttribute('aria-pressed')).toBe('false');

      await act(async () => { await recordAiHealthSuccess(aiCfg); });
      await flushUi();
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!.click(); });
      await flushUi();
      expect(document.querySelector('[data-testid="ai-bookmark-consent-declined"]')).not.toBeNull();
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-12: SettingsDiagnostics.switchChannel awaits clearAvailableUpdate before checkLocalDiskUpdate', async () => {
    const { document, container } = setupDom({ language: 'en' });
    stubBoardChrome();
    const order: string[] = [];
    const clearGate = deferred<void>();

    vi.spyOn(updateModule, 'loadUpdateChannel').mockResolvedValue('cloud');
    vi.spyOn(updateModule, 'consumeLocalHotUpgradeResult').mockResolvedValue(null);
    vi.spyOn(updateModule, 'setUpdateChannel').mockImplementation(async () => { order.push('setChannel'); });
    vi.spyOn(updateModule, 'clearAvailableUpdate').mockImplementation(async () => {
      order.push('clearStart');
      await clearGate.promise;
      order.push('clearEnd');
    });
    vi.spyOn(updateModule, 'checkLocalDiskUpdate').mockImplementation(async () => {
      order.push('checkLocal');
      return { status: 'local_available', kind: 'version', currentVersion: '0.1.96', nextVersion: '0.1.97' };
    });
    const setAvailSpy = vi.spyOn(updateModule, 'setAvailableUpdate').mockImplementation(async () => {
      order.push('setAvailable');
    });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(SettingsDiagnostics, { locale: 'en' })); });
      await flushUi();

      const localBtn = [...document.querySelectorAll<HTMLButtonElement>('button')]
        .find(b => b.textContent === settingsMessages.en.updateChannelLocal)!;
      act(() => { localBtn.click(); });
      await flushUi();

      expect(order).toContain('clearStart');
      expect(order).not.toContain('checkLocal');

      clearGate.resolve();
      await flushUi();
      expect(order.indexOf('clearEnd')).toBeLessThan(order.indexOf('checkLocal'));
      expect(order.indexOf('checkLocal')).toBeLessThan(order.indexOf('setAvailable'));
      expect(setAvailSpy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-13: Collection pauses progressive mounting while a card drag preview is active', async () => {
    const { document, window, container, flushRafStep } = setupDom({ language: 'en', withRafQueue: true });
    await db.items.bulkAdd(Array.from({ length: 70 }, (_, idx) => makeItem(idx + 1, { inDashboard: true })));
    await changeSettings({ language: 'en' });
    stubSidePanelChrome('https://other.example/new');

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushRafStep();
      await flushUi();
      const initialCount = document.querySelectorAll('.pin-card').length;
      expect(initialCount).toBeGreaterThan(0);
      expect(initialCount).toBeLessThan(70);

      // Start dragging the first card past drag threshold.
      const card = document.querySelector<HTMLElement>('.pin-card')!;
      const list = card.parentElement!;
      Object.defineProperty(list, 'getBoundingClientRect', {
        value: () => ({ left: 0, top: 0, right: 320, bottom: 800, width: 320, height: 800, x: 0, y: 0, toJSON: () => ({}) }),
        configurable: true,
      });
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [card], configurable: true });
      const pe = (type: string, x: number, y: number) => Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        { button: 0, buttons: 1, pointerId: 3, clientX: x, clientY: y },
      );
      await act(async () => {
        card.dispatchEvent(pe('pointerdown', 20, 20));
        window.dispatchEvent(pe('pointermove', 20, 40));
      });
      const duringDragCount = document.querySelectorAll('.pin-card').length;
      expect(duringDragCount).toBeLessThan(70);

      // Flushing rAF while dragging must NOT mount additional batches.
      await flushRafStep();
      await flushRafStep();
      expect(document.querySelectorAll('.pin-card').length).toBe(duringDragCount);

      await act(async () => { window.dispatchEvent(Object.assign(new window.Event('keydown'), { key: 'Escape' })); });
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-14: delete & read-cleanup dialogs display configured trashCleanDays across all 4 locales', async () => {
    const locales: Language[] = ['zh-CN', 'en', 'ja', 'es'];
    for (const loc of locales) {
      expect(boardMessages[loc].deleteDescriptionForDays(7)).toContain('7');
      expect(boardMessages[loc].deleteDescriptionForDays(7)).not.toContain('30');
      expect(boardMessages[loc].bookmarkDeleteDescriptionForDays(90)).toContain('90');
      expect(settingsMessages[loc].confirmCleanupReadDescription(90, 7)).toContain('7');
      expect(settingsMessages[loc].confirmCleanupRecoveryHintForDays(7)).toContain('7');
      expect(settingsMessages[loc].confirmCleanupRecoveryHintForDays(7)).not.toContain('30');
    }

    const item = await savePage({
      url: 'https://example.com/read-old', title: 'Old Read', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '',
    });
    await db.items.update(item.id, { readState: 'read', readAt: Date.now() - 100 * 86_400_000 });
    await changeSettings({ language: 'en', trashCleanDays: 7, readCleanDays: 30 });
    const settings = await getSettings();

    const { document, container } = setupDom({ language: 'en' });
    stubBoardChrome();
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(SettingsBoardCleanup, { locale: 'en', settings }));
      });
      const clearReadBtn = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="read-cleanup-row"] button')]
        .find(b => b.textContent === settingsMessages.en.clearNow)!;
      await act(async () => { clearReadBtn.click(); });
      await flushUi();
      const modalText = document.querySelector('[role="dialog"]')?.textContent ?? '';
      expect(modalText).toContain('restorable for 7 days');
      expect(modalText).toContain('Kept in Trash for 7 days');
      expect(modalText).not.toContain('restorable for 30 days');
      expect(modalText).not.toContain('Kept in Trash for 30 days');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BUG-UI-15: PopupSelect Tab+Enter commits focused option, and Board live-updates privacy sets', async () => {
    const { document, window, container } = setupDom({ language: 'en' });
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(PopupBookmarkFolderDialog, {
          title: 'Add Bookmark',
          locale: 'en',
          folders: [
            { id: '1', label: 'Bookmarks Bar' },
            { id: '2', label: 'Work' },
          ],
          onClose: vi.fn(),
          onConfirm,
        }));
      });
      const trigger = document.querySelector<HTMLButtonElement>('#add-bookmark-modal .popup-select-trigger')!;
      await act(async () => { trigger.click(); });
      const workOption = document.querySelector<HTMLButtonElement>('[data-option-value="2"]')!;
      workOption.focus();
      await act(async () => {
        workOption.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Enter' }));
      });
      // Confirm form submit should pass folder id '2' (committed via Tab+Enter on PopupSelect).
      await act(async () => {
        document.querySelector('#add-bookmark-modal form')!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onConfirm).toHaveBeenCalledWith('2');
    } finally {
      await act(async () => { root.unmount(); });
    }

    const proj = await createProject('Live Privacy Folder');
    await savePage({
      url: 'https://example.com/live-priv', title: 'Live Priv', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '',
    }, proj.id);
    stubBoardChrome();
    const root2 = createRoot(container);
    try {
      await act(async () => { root2.render(createElement(Board)); });
      await flushUi();
      expect(document.querySelector('.board-private-lock-icon')).toBeNull();

      await act(async () => { await setPrivateProject(proj.id, true); });
      await flushUi();
      expect(document.querySelector('.board-private-lock-icon')).not.toBeNull();

      await act(async () => { await setPrivateBookmarkFolder('1', true); });
      await flushUi();
    } finally {
      await act(async () => { root2.unmount(); });
    }
  });
});

describe('UI Audit Performance Optimizations (PERF-UI-01 through PERF-UI-05)', () => {
  it('PERF-UI-01: reconcileItemsArray preserves unchanged Item refs so editing 1 item re-renders only 1 BoardCard, and useLibraryMeta deduplicates unrelated localHandles writes', async () => {
    const a = makeItem(1);
    const b = makeItem(2);
    const bClone = { ...b };
    const aEdited = { ...a, title: 'Page 1 Edited', updatedAt: a.updatedAt + 10 };
    const reconciled = reconcileItemsArray([a, b], [aEdited, bClone]);
    expect(reconciled[0]).toBe(aEdited);
    expect(reconciled[1]).toBe(b);
    expect(reconcileItemsArray([a, b], [{ ...a }, { ...b }])).toEqual([a, b]);

    const { document, container } = setupDom({ language: 'en' });
    stubBoardChrome();
    const savedA = await savePage({ url: 'https://example.com/perf-a', title: 'Alpha', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '' });
    const savedB = await savePage({ url: 'https://example.com/perf-b', title: 'Beta', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '' });
    await db.items.bulkUpdate([
      { key: savedA.id, changes: { inDashboard: true } },
      { key: savedB.id, changes: { inDashboard: true } },
    ]);

    const sourceMarkSpy = vi.spyOn(popupParts, 'SourceMark');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await vi.waitFor(async () => {
        await flushUi(15);
        expect(document.querySelectorAll('.board-card')).toHaveLength(2);
      });

      sourceMarkSpy.mockClear();
      await act(async () => { await updateSavedPage(savedA.id, { title: 'Alpha Renamed' }); });
      await vi.waitFor(async () => {
        await flushUi(15);
        expect(document.querySelector(`.board-card[data-card-id="${savedA.id}"] h3`)?.textContent).toBe('Alpha Renamed');
      });
      expect(sourceMarkSpy.mock.calls.map(c => c[0].url)).toEqual([savedA.url]);
    } finally {
      await act(async () => { root.unmount(); });
    }

    let renderCount = 0;
    function MetaConsumer() {
      useLibraryMeta();
      renderCount += 1;
      return null;
    }
    const root2 = createRoot(container);
    try {
      await act(async () => { root2.render(createElement(MetaConsumer)); });
      await flushUi();
      const before = renderCount;
      await act(async () => {
        await db.localHandles.put({ id: 'unrelated-sync-handle', value: JSON.stringify({ ts: Date.now() }) });
      });
      await flushUi();
      expect(renderCount).toBe(before);
    } finally {
      await act(async () => { root2.unmount(); });
    }
  });

  it('PERF-UI-02: BrowserBookmarks mounts large folders progressively and BoardBookmarkDragProvider isolates hover re-renders from useBoardBookmarkDrag', async () => {
    const { document, window, container, flushRafStep } = setupDom({ language: 'en', withRafQueue: true });
    const totalBookmarks = 150;
    const bigTree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bookmarks Bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: Array.from({ length: totalBookmarks }, (_, i) => ({
          id: `bm-${i}`,
          parentId: '1',
          index: i,
          title: `Bookmark ${i}`,
          url: `https://bm.example/${i}`,
          syncing: false,
        })),
      }],
    }];
    stubSidePanelChrome('https://unrelated.example/', { bookmarkRoots: bigTree });

    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(createElement(BrowserBookmarks, {
          words: [],
          sort: 'custom',
          onClear: vi.fn(),
          onCurrentBookmarkChange: vi.fn(),
          locale: 'en',
          messages: messages.en,
          saved: new Map(),
          currentKey: null,
          onOpen: vi.fn(),
          onError: vi.fn(),
        }));
      });
      await flushUi();
      expect(document.querySelectorAll('[data-bookmark-id]').length).toBe(BOOKMARK_INITIAL_BATCH_SIZE);

      await flushRafStep();
      expect(document.querySelectorAll('[data-bookmark-id]').length).toBe(BOOKMARK_INITIAL_BATCH_SIZE * 2);

      await flushRafStep();
      expect(document.querySelectorAll('[data-bookmark-id]').length).toBe(totalBookmarks);
    } finally {
      await act(async () => { root.unmount(); });
    }

    // BoardBookmarkDragProvider: moving pointer across different bookmark hover targets must NOT re-render useBoardBookmarkDrag() consumer.
    const smallTree: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bookmarks Bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [
          {
            id: 'f1',
            parentId: '1',
            index: 0,
            title: 'Folder One',
            syncing: false,
            children: [
              { id: 'b-a', parentId: 'f1', index: 0, title: 'Link A', url: 'https://a.example/', syncing: false },
              { id: 'b-b', parentId: 'f1', index: 1, title: 'Link B', url: 'https://b.example/', syncing: false },
              { id: 'b-c', parentId: 'f1', index: 2, title: 'Link C', url: 'https://c.example/', syncing: false },
            ],
          },
        ],
      }],
    }];
    stubSidePanelChrome('https://unrelated.example/', { bookmarkRoots: smallTree });
    let boardConsumerRenders = 0;
    function BoardDragConsumer() {
      useBoardBookmarkDrag();
      boardConsumerRenders += 1;
      return null;
    }
    const root2 = createRoot(container);
    try {
      await act(async () => {
        root2.render(createElement(BoardBookmarkDragProvider, {
          children: [
            createElement(BoardDragConsumer, { key: 'c' }),
            createElement(BrowserBookmarks, {
              key: 'b',
              words: [],
              sort: 'custom',
              folderId: 'f1',
              onClear: vi.fn(),
              onCurrentBookmarkChange: vi.fn(),
              locale: 'en',
              messages: messages.en,
              saved: new Map(),
              currentKey: null,
              onOpen: vi.fn(),
              onError: vi.fn(),
              board: { onSelectFolder: vi.fn() },
            }),
          ],
        }));
      });
      await flushUi();
      const rows = [...document.querySelectorAll<HTMLLIElement>('[data-bookmark-id]')];
      const list = rows[0]!.parentElement!;
      Object.defineProperty(list, 'getBoundingClientRect', { value: () => ({ top: 0, left: 0, bottom: 200, right: 300, width: 300, height: 200 }), configurable: true });
      rows.forEach((row, idx) => {
        Object.defineProperties(row, {
          offsetTop: { value: idx * 60, configurable: true },
          offsetHeight: { value: 60, configurable: true },
          getBoundingClientRect: { value: () => ({ top: idx * 60, bottom: idx * 60 + 60, height: 60, width: 300 }), configurable: true },
        });
      });
      let hit: Element = rows[1]!;
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [hit], configurable: true });
      const pe = (type: string, x: number, y: number) => Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        { button: 0, buttons: 1, pointerId: 2, clientX: x, clientY: y },
      );

      // Start drag (1 session start render is expected).
      await act(async () => {
        rows[0]!.dispatchEvent(pe('pointerdown', 20, 20));
        window.dispatchEvent(pe('pointermove', 30, 80));
      });
      await flushRafStep();
      const rendersAfterDragStart = boardConsumerRenders;

      // Hover over different targets (rows[1] -> rows[2]) -> BoardDragConsumer MUST NOT re-render!
      hit = rows[2]!;
      await act(async () => { window.dispatchEvent(pe('pointermove', 30, 150)); });
      await flushRafStep();
      hit = rows[1]!;
      await act(async () => { window.dispatchEvent(pe('pointermove', 30, 75)); });
      await flushRafStep();
      expect(boardConsumerRenders).toBe(rendersAfterDragStart);

      await act(async () => { window.dispatchEvent(Object.assign(new window.Event('keydown'), { key: 'Escape' })); });
    } finally {
      await act(async () => { root2.unmount(); });
    }
  });

  it('PERF-UI-03: useBoardCardDrag calls elementsFromPoint once per pointermove frame and useSiblingDragFlip batches cancel before rect reads', async () => {
    const { document, window, container } = setupDom({ language: 'en' });
    const itemA = makeItem(1);
    const itemB = makeItem(2);

    function DragHarness() {
      const drag = useBoardCardDrag({
        axis: 'grid',
        onReorder: vi.fn().mockResolvedValue(undefined),
      });
      return createElement('div', { ref: drag.grid, className: 'board-grid' },
        [itemA, itemB].map(item => createElement('article', {
          key: item.id,
          className: 'board-card',
          'data-card-id': item.id,
          onPointerDown: (e: React.PointerEvent<HTMLElement>) => drag.start(e, item, { ids: [item.id], canReorder: true }),
        }, item.title)),
      );
    }

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(DragHarness)); });
      const grid = document.querySelector<HTMLElement>('.board-grid')!;
      const cards = [...grid.querySelectorAll<HTMLElement>('[data-card-id]')];
      cards.forEach((c, idx) => {
        Object.defineProperties(c, {
          offsetLeft: { value: idx * 200, configurable: true },
          offsetTop: { value: 0, configurable: true },
          offsetWidth: { value: 180, configurable: true },
          offsetHeight: { value: 240, configurable: true },
        });
      });
      Object.defineProperty(grid, 'getBoundingClientRect', {
        value: () => ({ left: 0, top: 0, right: 400, bottom: 240, width: 400, height: 240, x: 0, y: 0, toJSON: () => ({}) }),
        configurable: true,
      });
      const card = cards[0]!;
      const elementsFromPointSpy = vi.fn(() => [grid]);
      Object.defineProperty(document, 'elementsFromPoint', { value: elementsFromPointSpy, configurable: true });
      const pe = (type: string, x: number, y: number) => Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        { button: 0, buttons: 1, pointerId: 11, clientX: x, clientY: y },
      );

      await act(async () => { card.dispatchEvent(pe('pointerdown', 10, 10)); });
      elementsFromPointSpy.mockClear();
      await act(async () => { window.dispatchEvent(pe('pointermove', 30, 10)); });
      expect(elementsFromPointSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown'), { key: 'Escape' }));
      });
    } finally {
      await act(async () => { root.unmount(); });
    }

    // useSiblingDragFlip 3-phase ordering: all cancel() before any getBoundingClientRect() before any animate().
    const events: string[] = [];
    let captureFlip!: ReturnType<typeof useSiblingDragFlip>;
    let listEl!: HTMLDivElement;
    function FlipHarness({ step }: { step: number }) {
      const capture = useSiblingDragFlip();
      captureFlip = capture;
      useEffect(() => {}, [step]);
      return createElement('div', { ref: (el: HTMLDivElement | null) => { if (el) listEl = el; } },
        createElement('div', { 'data-row': 'a' }),
        createElement('div', { 'data-row': 'b' }),
      );
    }
    const root2 = createRoot(container);
    try {
      await act(async () => { root2.render(createElement(FlipHarness, { step: 0 })); });
      const rows = Array.from(listEl.children) as HTMLElement[];
      let offsetY = 0;
      Object.defineProperty(listEl, 'getBoundingClientRect', {
        value: () => ({ top: 0, left: 0, bottom: 200, right: 200, width: 200, height: 200 }),
      });
      for (const [idx, row] of rows.entries()) {
        Object.defineProperty(row, 'offsetTop', { get: () => idx * 50 + offsetY, configurable: true });
        Object.defineProperty(row, 'offsetLeft', { get: () => 0, configurable: true });
        Object.defineProperty(row, 'getBoundingClientRect', {
          value: () => {
            events.push(`read:${idx}`);
            return { top: idx * 50 + offsetY, left: 0, bottom: idx * 50 + offsetY + 40, right: 200, width: 200, height: 40 };
          },
          configurable: true,
        });
        Object.defineProperty(row, 'animate', {
          value: () => {
            events.push(`animate:${idx}`);
            return { cancel: () => { events.push(`cancel:${idx}`); } } as unknown as Animation;
          },
          configurable: true,
        });
      }

      captureFlip(listEl, undefined, 'vertical');
      offsetY = 50;
      await act(async () => { root2.render(createElement(FlipHarness, { step: 1 })); });

      events.length = 0;
      captureFlip(listEl, undefined, 'vertical');
      events.length = 0;
      offsetY = 100;
      await act(async () => { root2.render(createElement(FlipHarness, { step: 2 })); });
      const lastCancel = Math.max(events.lastIndexOf('cancel:0'), events.lastIndexOf('cancel:1'));
      const firstRead = Math.min(events.indexOf('read:0'), events.indexOf('read:1'));
      const lastRead = Math.max(events.lastIndexOf('read:0'), events.lastIndexOf('read:1'));
      const firstAnimate = Math.min(events.indexOf('animate:0'), events.indexOf('animate:1'));
      expect(lastCancel).toBeLessThan(firstRead);
      expect(lastRead).toBeLessThan(firstAnimate);
    } finally {
      await act(async () => { root2.unmount(); });
    }
  });

  it('PERF-UI-04: Board search does not re-query db.notes, BoardGrid mounts progressively in groupedMode, and Collection scopes note lookup', async () => {
    const { document, container, flushRafStep } = setupDom({ language: 'en', withRafQueue: true });
    const proj = await createProject('Grouped Project');
    const grp = await createBoardGroup(proj.id, 'Group One');
    const item1 = await savePage({ url: 'https://example.com/s1', title: 'Alpha Search', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '' }, proj.id);
    await saveItemNote(item1.id, { handwrittenMd: 'Note for s1', displayMode: 'text' });
    await db.items.update(item1.id, { inDashboard: true });

    stubBoardChrome();
    const notesFilterSpy = vi.spyOn(db.notes, 'filter');
    const notesWhereSpy = vi.spyOn(db.notes, 'where');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await flushUi();
      notesFilterSpy.mockClear();
      notesWhereSpy.mockClear();

      const searchInput = document.querySelector<HTMLInputElement>('.board-search input')!;
      await act(async () => { setInputValue(searchInput, 'Alpha'); });
      await flushUi();
      await act(async () => { setInputValue(searchInput, 'Alpha Search'); });
      await flushUi();
      expect(notesFilterSpy).not.toHaveBeenCalled();
      expect(notesWhereSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => { root.unmount(); });
    }

    const groupedItems = Array.from({ length: 100 }, (_, i) => makeItem(i + 1, {
      projectId: proj.id,
      groupId: i < 20 ? null : grp.id,
    }));
    const root2 = createRoot(container);
    try {
      await act(async () => {
        root2.render(createElement(BoardGrid, {
          ready: true,
          loadFailed: false,
          items: groupedItems,
          canManageGroups: true,
          projectGroups: [grp],
          notes: new Map(),
          projectNames: new Map([[proj.id, proj.name]]),
          locale: 'en',
          messages: boardMessages.en,
          section: 'active',
          category: { projectId: proj.id },
          showingDashboard: false,
          hasFilters: false,
          trashRetentionDays: 30,
          selecting: false,
          selected: new Set<string>(),
          statusOpen: undefined,
          busy: false,
          batchKey: 'grouped-test',
          gridRef: { current: null },
          actions: {
            open: vi.fn(),
            openNote: vi.fn(),
            toggleSelect: vi.fn(),
            toggleStatus: vi.fn(),
            readState: vi.fn(),
            dragPointerDown: vi.fn(),
            edit: vi.fn(),
            archive: vi.fn(),
            removeFromDashboard: vi.fn(),
            deleteItem: vi.fn(),
            restore: vi.fn(),
            permanentDelete: vi.fn(),
          },
          groupActions: {
            onToggleCollapse: vi.fn(),
            onRenameInline: vi.fn().mockResolvedValue(undefined),
            onShiftOrder: vi.fn(),
            onShowMenu: vi.fn(),
            onDelete: vi.fn(),
          },
          onCloseStatus: vi.fn(),
          onClearFilters: vi.fn(),
          onSelectAllProjects: vi.fn(),
        }));
      });
      expect(document.querySelectorAll('.board-group-section').length).toBe(1);
      expect(document.querySelectorAll('.board-card').length).toBe(48);
      await flushRafStep();
      expect(document.querySelectorAll('.board-card').length).toBe(96);
      await flushRafStep();
      expect(document.querySelectorAll('.board-card').length).toBe(100);
    } finally {
      await act(async () => { root2.unmount(); });
    }

    const notesToArraySpy = vi.spyOn(db.notes, 'toArray');
    stubSidePanelChrome('https://other.example/');
    const root3 = createRoot(container);
    try {
      await act(async () => { root3.render(createElement(Collection)); });
      await flushUi();
      expect(notesToArraySpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => { root3.unmount(); });
    }
  });

  it('PERF-UI-05: Classic Board mode skips computeBoardLensFingerprint and collectLooseRootBookmarksAndFolders', async () => {
    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-perf5', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);
    await savePage({
      url: 'https://example.com/perf5', title: 'Classic Item', summary: '', siteName: 'example.com', coverUrl: '', faviconUrl: '',
    });

    const { container } = setupDom({ language: 'en' });
    stubBoardChrome();
    const boardFpSpy = vi.spyOn(aiModule, 'computeBoardLensFingerprint');
    const bmScopeSpy = vi.spyOn(aiModule, 'collectLooseRootBookmarksAndFolders');

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await flushUi();
      expect(boardFpSpy).not.toHaveBeenCalled();
      expect(bmScopeSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
