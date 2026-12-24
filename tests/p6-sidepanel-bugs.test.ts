import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { archiveSavedPages, savePage, savePageWithAnchor, savePageWithNote } from '../src/core/db/library';
import type { Item, Note, NoteAnchor } from '../src/core/db/types';
import { boardMessages } from '../src/ui/board-messages';
import { BoardNoteDrawer } from '../src/ui/board-note';
import { Collection } from '../src/ui/collection';
import { loadItemNotePresence } from '../src/ui/library-hooks';
import { messages } from '../src/ui/messages';
import { PopupDeleteDialog, PopupRestoreDialog } from '../src/ui/popup-panels';
import { Cover, SourceMark } from '../src/ui/popup-parts';
import { PureNotePanel } from '../src/ui/pure-note-panel';

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(document, 'oninput', { value: null, writable: true, configurable: true });
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window.HTMLElement.prototype, 'showModal', {
    value(this: HTMLElement) { this.setAttribute('open', ''); },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'close', {
    value(this: HTMLElement) { this.removeAttribute('open'); },
    configurable: true,
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('HTMLTextAreaElement', window.HTMLTextAreaElement);
  vi.stubGlobal('WheelEvent', window.WheelEvent ?? class {});
  vi.stubGlobal('navigator', { language: 'zh-CN', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  return { document, window, container: document.getElementById('root')! };
}

function setTextareaValue(window: { Event: typeof Event }, textarea: HTMLTextAreaElement, text: string) {
  textarea.value = text;
  const propsKey = Object.keys(textarea).find(key => key.startsWith('__reactProps$'));
  const props = propsKey ? (textarea as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLTextAreaElement; target: HTMLTextAreaElement }) => void }>)[propsKey] : undefined;
  if (props?.onChange) {
    props.onChange({ currentTarget: textarea, target: textarea });
  } else {
    textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
  }
}

function makeItem(overrides: Partial<Item> = {}): Item {
  return {
    id: 'item-1',
    entryType: 'webpage',
    url: 'https://example.com/article',
    canonicalKey: 'example.com/article',
    title: 'Example Article',
    summary: 'Summary',
    siteName: 'example.com',
    coverUrl: '',
    faviconUrl: '',
    titleEdited: false,
    summaryEdited: false,
    projectId: null,
    readState: 'reading',
    readAt: null,
    scrollY: 0,
    sortOrder: 0,
    savedAt: 1,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    archivedAt: null,
    aiSuggestion: null,
    ...overrides,
  };
}

function makeNote(overrides: Partial<Note> = {}): Note {
  return {
    id: 'note-1',
    itemId: 'item-1',
    sourceUrl: 'https://example.com/article',
    handwrittenMd: 'Local draft',
    aiSummaryMd: '',
    displayMode: 'text',
    anchors: [],
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    ...overrides,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear(), db.settings.clear()]);
});

describe('P6 side panel UI bug regressions', () => {
  it('PureNotePanel does not duplicate conflict copy or clear dirty flag when onResolveConflict rejects', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    const onResolveConflict = vi.fn()
      .mockRejectedValueOnce(new Error('db busy'))
      .mockResolvedValueOnce(undefined);
    const note = makeNote({ handwrittenMd: 'Local draft', conflictCopyMd: 'Remote conflict' });

    try {
      await act(async () => root.render(createElement(PureNotePanel, {
        note,
        messages: messages.en,
        onBack: vi.fn(),
        onSave: vi.fn().mockResolvedValue(undefined),
        onResolveConflict,
      })));

      const appendBtn = () => document.querySelectorAll<HTMLButtonElement>('[data-testid="note-conflict-banner"] button')[0]!;
      await act(async () => appendBtn().click());
      expect(onResolveConflict).toHaveBeenNthCalledWith(1, 'Local draft\n\n---\n\nRemote conflict', 'text');

      // Retry after failure must send the same single merge, not duplicate Remote conflict.
      await act(async () => appendBtn().click());
      expect(onResolveConflict).toHaveBeenNthCalledWith(2, 'Local draft\n\n---\n\nRemote conflict', 'text');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('BoardNoteDrawer does not duplicate conflict copy when onResolveConflict rejects', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    const onResolveConflict = vi.fn()
      .mockRejectedValueOnce(new Error('db busy'))
      .mockResolvedValueOnce(undefined);
    const item = makeItem();
    const note = makeNote({ handwrittenMd: 'Local draft', conflictCopyMd: 'Remote conflict' });

    try {
      await act(async () => root.render(createElement(BoardNoteDrawer, {
        item,
        note,
        messages: boardMessages.en,
        onClose: vi.fn(),
        onOpen: vi.fn(),
        onSave: vi.fn().mockResolvedValue(undefined),
        onResolveConflict,
      })));

      const appendBtn = () => document.querySelectorAll<HTMLButtonElement>('[data-testid="note-conflict-banner"] button')[0]!;
      await act(async () => appendBtn().click());
      expect(onResolveConflict).toHaveBeenNthCalledWith(1, 'Local draft\n\n---\n\nRemote conflict', 'text');

      await act(async () => appendBtn().click());
      expect(onResolveConflict).toHaveBeenNthCalledWith(2, 'Local draft\n\n---\n\nRemote conflict', 'text');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('PureNotePanel handleBack awaits in-flight save and persists newer edits made while saving', async () => {
    const { document, window, container } = setupDom();
    const root = createRoot(container);
    let resolveFirstSave!: () => void;
    const onSave = vi.fn()
      .mockImplementationOnce(() => new Promise<void>(resolve => { resolveFirstSave = resolve; }))
      .mockResolvedValueOnce(undefined);
    const onBack = vi.fn();
    const note = makeNote({ handwrittenMd: 'v0' });

    try {
      await act(async () => root.render(createElement(PureNotePanel, {
        note,
        messages: messages.en,
        onBack,
        onSave,
      })));

      // Enter edit mode and type v1.
      const editBtn = document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!;
      await act(async () => editBtn.click());
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')!;
      await act(async () => setTextareaValue(window, textarea, 'v1'));

      // Trigger background visibilitychange save (so Back button stays enabled while save is in flight).
      expect(textarea.value).toBe('v1');
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      await act(async () => { document.dispatchEvent(new window.Event('visibilitychange')); });
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(onSave).toHaveBeenNthCalledWith(1, 'v1', 'text');

      // User types v2 while v1 save is still in-flight, then clicks Back.
      await act(async () => setTextareaValue(window, textarea, 'v2'));
      const backBtn = document.querySelector<HTMLButtonElement>('.pure-note-back')!;
      await act(async () => { backBtn.click(); });

      // Must NOT have left while v1 save is still in flight and v2 is unsaved.
      expect(onBack).not.toHaveBeenCalled();

      await act(async () => {
        resolveFirstSave();
        await new Promise(resolve => setTimeout(resolve, 10));
      });

      expect(onSave).toHaveBeenCalledTimes(2);
      expect(onSave).toHaveBeenNthCalledWith(2, 'v2', 'text');
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('BoardNoteDrawer syncs note content and displayMode when note loads after mount while clean', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    const item = makeItem();
    const onSave = vi.fn().mockResolvedValue(undefined);

    try {
      // Mount before note finishes loading (note = undefined).
      await act(async () => root.render(createElement(BoardNoteDrawer, {
        item,
        note: undefined,
        messages: boardMessages.en,
        onClose: vi.fn(),
        onOpen: vi.fn(),
        onSave,
      })));

      // Note arrives asynchronously from liveQuery.
      const loadedNote = makeNote({ handwrittenMd: 'Loaded from DB', displayMode: 'rich', aiSummaryMd: 'Summary' });
      await act(async () => root.render(createElement(BoardNoteDrawer, {
        item,
        note: loadedNote,
        messages: boardMessages.en,
        onClose: vi.fn(),
        onOpen: vi.fn(),
        onSave,
      })));

      expect(document.querySelector('.popup-note-preview')?.textContent).toContain('Loaded from DB');
      await act(async () => {
        document.querySelector('.board-note-dialog')!.dispatchEvent(Object.assign(
          new window.Event('keydown', { bubbles: true, cancelable: true }),
          { key: 'Enter', metaKey: true },
        ));
      });
      expect(onSave).toHaveBeenCalledWith('Loaded from DB', 'rich');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('BoardNoteDrawer resizer guards against zero-width container and pointerup without capture', async () => {
    const { document, window, container } = setupDom();
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(BoardNoteDrawer, {
        item: makeItem(),
        note: makeNote(),
        messages: boardMessages.en,
        onClose: vi.fn(),
        onOpen: vi.fn(),
        onSave: vi.fn().mockResolvedValue(undefined),
      })));

      const splitBody = document.querySelector<HTMLElement>('.board-note-split')!;
      splitBody.getBoundingClientRect = () => ({
        left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}),
      });
      const resizer = document.querySelector<HTMLElement>('.board-note-resizer')!;
      resizer.hasPointerCapture = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
      resizer.releasePointerCapture = vi.fn(() => { throw new Error('NotFoundError'); });

      await act(async () => {
        resizer.dispatchEvent(Object.assign(new window.Event('pointermove', { bubbles: true }), {
          pointerId: 1, clientX: 0,
        }));
      });
      expect(resizer.getAttribute('aria-valuenow')).toBe('56');
      expect(document.querySelector<HTMLElement>('.board-note-page')?.style.getPropertyValue('--board-note-split')).toBe('56%');

      // pointerup without capture must NOT call releasePointerCapture or throw.
      await act(async () => {
        resizer.dispatchEvent(Object.assign(new window.Event('pointerup', { bubbles: true }), {
          pointerId: 1,
        }));
      });
      expect(resizer.releasePointerCapture).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('loadItemNotePresence includes anchor-only and AI-summary-only notes and excludes whitespace-only notes', async () => {
    const anchor: NoteAnchor = {
      blockId: 'B1',
      point: 'Quoted passage',
      exactQuote: 'Quoted passage',
      textFragmentUrl: 'https://example.com/a#:~:text=Quoted',
    };
    const anchored = await savePageWithAnchor({
      url: 'https://example.com/anchored',
      title: 'Anchored',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, anchor);
    const whitespace = await savePageWithNote({
      url: 'https://example.com/whitespace',
      title: 'Whitespace',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: '   \n  ', displayMode: 'text' });
    const aiOnlyItem = await savePage({
      url: 'https://example.com/ai-only',
      title: 'AI Only',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    });
    await db.notes.put(makeNote({
      id: 'ai-only-note',
      itemId: aiOnlyItem.id,
      sourceUrl: aiOnlyItem.url,
      handwrittenMd: '',
      aiSummaryMd: 'AI summary insight',
    }));

    const allIds = await loadItemNotePresence();
    expect(allIds.has(anchored.item.id)).toBe(true);
    expect(allIds.has(aiOnlyItem.id)).toBe(true);
    expect(allIds.has(whitespace.item.id)).toBe(false);

    const scopedIds = await loadItemNotePresence([anchored.item.id, aiOnlyItem.id, whitespace.item.id]);
    expect(scopedIds.has(anchored.item.id)).toBe(true);
    expect(scopedIds.has(aiOnlyItem.id)).toBe(true);
    expect(scopedIds.has(whitespace.item.id)).toBe(false);
  });

  it('PopupDeleteDialog and PopupRestoreDialog ignore synchronous double-clicks before re-render', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    let resolveDelete!: () => void;
    const onDeleteConfirm = vi.fn(() => new Promise<void>(resolve => { resolveDelete = resolve; }));

    try {
      await act(async () => root.render(createElement(PopupDeleteDialog, {
        item: { title: 'Test Page' },
        locale: 'en',
        onConfirm: onDeleteConfirm,
        onClose: vi.fn(),
      })));

      const dangerBtn = document.querySelector<HTMLButtonElement>('#delete-pin-modal .popup-panel-danger')!;
      // Fire two clicks synchronously in the same tick before React disables the button.
      await act(async () => {
        dangerBtn.click();
        dangerBtn.click();
      });
      expect(onDeleteConfirm).toHaveBeenCalledTimes(1);
      await act(async () => { resolveDelete(); });

      let resolveRestore!: () => void;
      const onRestoreConfirm = vi.fn(() => new Promise<void>(resolve => { resolveRestore = resolve; }));
      await act(async () => root.render(createElement(PopupRestoreDialog, {
        item: { title: 'Archived Page' },
        locale: 'en',
        source: 'archive',
        onConfirm: onRestoreConfirm,
        onClose: vi.fn(),
      })));

      const restoreBtn = document.querySelector<HTMLButtonElement>('#restore-pin-modal .popup-panel-primary')!;
      await act(async () => {
        restoreBtn.click();
        restoreBtn.click();
      });
      expect(onRestoreConfirm).toHaveBeenCalledTimes(1);
      await act(async () => { resolveRestore(); });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Cover and SourceMark reset fallback index when URL props change without a key change', async () => {
    const { document, window, container } = setupDom();
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Cover, {
        url: 'https://a.example/page',
        coverUrl: 'https://a.example/broken.jpg',
        variant: 'card',
      })));
      const firstImg = document.querySelector<HTMLImageElement>('img.popup-cover-image')!;
      await act(async () => { firstImg.dispatchEvent(new window.Event('error')); });
      expect(document.querySelector('img.popup-cover-image')).toBeNull();

      // Update coverUrl without changing React key — must try loading the new cover!
      await act(async () => root.render(createElement(Cover, {
        url: 'https://b.example/page',
        coverUrl: 'https://b.example/good.jpg',
        variant: 'card',
      })));
      expect(document.querySelector<HTMLImageElement>('img.popup-cover-image')?.getAttribute('src'))
        .toBe('https://b.example/good.jpg');

      // Same check for SourceMark.
      await act(async () => root.render(createElement(SourceMark, {
        url: 'https://a.example/page',
        faviconUrl: 'https://a.example/bad.ico',
      })));
      const firstIcon = document.querySelector<HTMLImageElement>('img.source-favicon')!;
      await act(async () => { firstIcon.dispatchEvent(new window.Event('error')); });
      expect(document.querySelector('img.source-favicon')).toBeNull();

      await act(async () => root.render(createElement(SourceMark, {
        url: 'https://b.example/page',
        faviconUrl: 'https://b.example/good.ico',
      })));
      expect(document.querySelector<HTMLImageElement>('img.source-favicon')?.getAttribute('src'))
        .toBe('https://b.example/good.ico');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Collection passes noteOwner itemId to DOTMARK_JUMP_TO_ANCHOR for archived pages in inline note mode', async () => {
    const anchor: NoteAnchor = {
      blockId: 'B1',
      point: 'Archived highlight',
      exactQuote: 'Archived highlight',
      textFragmentUrl: 'https://example.com/archived-anchor#:~:text=Archived',
    };
    const saved = await savePageWithAnchor({
      url: 'https://example.com/archived-anchor',
      title: 'Archived Anchor Page',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, anchor);
    await archiveSavedPages([saved.item.id], true);

    const { document } = setupDom();
    const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
    const sendMessage = vi.fn().mockImplementation(async (msg: { type: string }) => {
      if (msg.type === 'DOTMARK_JUMP_TO_ANCHOR') return { ok: true, data: { mode: 'scroll', tier: 'exact', degraded: false } };
      return { ok: false, error: 'NO_WEB_PAGE' };
    });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'dotmark-test',
        getURL: (p = '') => `chrome-extension://dotmark-test/${p}`,
        sendMessage,
        onMessage: noopEvent(),
      },
      tabs: {
        query: vi.fn(async () => [{ id: 11, windowId: 1, active: true, url: saved.item.url, title: saved.item.title, status: 'complete' }]),
        create: vi.fn().mockResolvedValue({}),
        onActivated: noopEvent(),
        onRemoved: noopEvent(),
        onAttached: noopEvent(),
        onDetached: noopEvent(),
        onUpdated: noopEvent(),
      },
      permissions: { contains: vi.fn().mockResolvedValue(true), request: vi.fn().mockResolvedValue(true), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: {
        session: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) },
        onChanged: noopEvent(),
      },
      bookmarks: {
        getTree: vi.fn().mockResolvedValue([]),
        onCreated: noopEvent(), onRemoved: noopEvent(), onChanged: noopEvent(),
        onMoved: noopEvent(), onChildrenReordered: noopEvent(), onImportEnded: noopEvent(),
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Collection)));
      for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 15)); });

      // Open note mode via header note button.
      const noteToggle = document.querySelector<HTMLButtonElement>('.popup-header-actions button[aria-pressed]')!;
      await act(async () => noteToggle.click());
      for (let i = 0; i < 3; i++) await act(async () => { await new Promise(r => setTimeout(r, 15)); });

      const jumpBtn = document.querySelector<HTMLButtonElement>('.note-anchor-jump')!;
      expect(jumpBtn).not.toBeNull();
      await act(async () => jumpBtn.click());

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_JUMP_TO_ANCHOR',
        itemId: saved.item.id,
        url: saved.item.url,
        anchor,
      }));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('Collection does not resurrect a stale session draft if chrome.storage.session.get resolves after saveNote', async () => {
    const saved = await savePageWithNote({
      url: 'https://example.com/draft-race',
      title: 'Draft Race Page',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: 'Saved v1', displayMode: 'text' });

    const { document, window } = setupDom();
    const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
    let resolveDraftGet!: (value: Record<string, unknown>) => void;
    const draftStorageKey = `dotmark.popup.note.${saved.item.canonicalKey}`;
    const sendMessage = vi.fn().mockImplementation(async (msg: { type: string; handwrittenMd?: string }) => {
      if (msg.type === 'DOTMARK_SAVE_NOTE') {
        return { ok: true, data: { ...saved.note, handwrittenMd: msg.handwrittenMd ?? '' } };
      }
      return { ok: false, error: 'NO_WEB_PAGE' };
    });

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'dotmark-test',
        getURL: (p = '') => `chrome-extension://dotmark-test/${p}`,
        sendMessage,
        onMessage: noopEvent(),
      },
      tabs: {
        query: vi.fn(async () => [{ id: 11, windowId: 1, active: true, url: saved.item.url, title: saved.item.title, status: 'complete' }]),
        create: vi.fn().mockResolvedValue({}),
        onActivated: noopEvent(), onRemoved: noopEvent(), onAttached: noopEvent(), onDetached: noopEvent(), onUpdated: noopEvent(),
      },
      permissions: { contains: vi.fn().mockResolvedValue(true), request: vi.fn().mockResolvedValue(true), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: {
        session: {
          get: vi.fn((key: string) => {
            if (key === draftStorageKey) {
              return new Promise<Record<string, unknown>>(resolve => { resolveDraftGet = resolve; });
            }
            return Promise.resolve({});
          }),
          set: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        },
        onChanged: noopEvent(),
      },
      bookmarks: {
        getTree: vi.fn().mockResolvedValue([]),
        onCreated: noopEvent(), onRemoved: noopEvent(), onChanged: noopEvent(),
        onMoved: noopEvent(), onChildrenReordered: noopEvent(), onImportEnded: noopEvent(),
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Collection)));
      for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 15)); });

      // Open note mode (click note strip on current card) and switch to edit mode.
      const noteStrip = document.querySelector<HTMLButtonElement>('[data-testid="current-pin-note-card"]')!;
      await act(async () => noteStrip.click());
      for (let i = 0; i < 2; i++) await act(async () => { await new Promise(r => setTimeout(r, 15)); });
      await act(async () => document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click());

      // Type a new note and flush auto-save via shortcut BEFORE chrome.storage.session.get resolves.
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea#note-handwritten-input')!;
      await act(async () => setTextareaValue(window, textarea, 'Fresh saved note'));
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), {
          key: 'Enter', metaKey: true,
        }));
      });
      expect(textarea.value).toBe('Fresh saved note');

      // Now the slow session.get resolves with an old stale draft — must NOT overwrite Fresh saved note!
      await act(async () => {
        resolveDraftGet({ [draftStorageKey]: 'Old stale draft' });
        await new Promise(r => setTimeout(r, 10));
      });
      expect(document.querySelector<HTMLTextAreaElement>('textarea#note-handwritten-input')?.value).toBe('Fresh saved note');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
