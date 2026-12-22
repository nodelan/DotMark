import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  changeSettings, createProject, getItemNote, mergeGeneratedNoteMarkdown, saveAiSecret, savePage, savePageWithNote,
  setSavedPageAiSuggestion,
} from '../src/core/db/library';
import type { Item, Note, NoteAnchor } from '../src/core/db/types';
import { BoardDialogs, type useBoardDirectoryMenu } from '../src/ui/board-dialogs';
import { boardMessages } from '../src/ui/board-messages';
import { BoardNoteDrawer } from '../src/ui/board-note';
import { Collection } from '../src/ui/collection';
import { messages } from '../src/ui/messages';
import { PopupEditDialog, PopupNoteView } from '../src/ui/popup-panels';
import { PureNotePanel } from '../src/ui/pure-note-panel';

function eventStub() {
  return { addListener: vi.fn(), removeListener: vi.fn() };
}

function setupDom(language: 'zh-CN' | 'en' = 'zh-CN') {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window.HTMLElement.prototype, 'showModal', {
    value(this: HTMLElement) { this.setAttribute('open', ''); },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'close', {
    value(this: HTMLElement) { this.removeAttribute('open'); },
    configurable: true,
  });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('WheelEvent', window.WheelEvent ?? class {});
  vi.stubGlobal('navigator', { platform: 'MacIntel', language });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window, container: document.getElementById('root')! };
}

function setTextareaValue(textarea: HTMLTextAreaElement, nextValue: string) {
  textarea.value = nextValue;
  const propsKey = Object.keys(textarea).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (textarea as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLTextAreaElement; target: HTMLTextAreaElement }) => void }>)[propsKey]
    : undefined;
  if (props?.onChange) props.onChange({ currentTarget: textarea, target: textarea });
  else textarea.dispatchEvent(new window.Event('input', { bubbles: true }));
}

function stubSidePanelChrome(tabUrl: string) {
  const tab: chrome.tabs.Tab = {
    id: 17, windowId: 1, index: 0, active: true, highlighted: true, pinned: false, incognito: false,
    selected: true, discarded: false, autoDiscardable: true, frozen: false, groupId: -1,
    url: tabUrl, title: 'AI Target Page', status: 'complete', lastAccessed: Date.now(),
  };
  const sendMessage = vi.fn<(msg: Record<string, unknown>) => Promise<unknown>>()
    .mockResolvedValue({ ok: false, error: 'NO_WEB_PAGE' });
  vi.stubGlobal('chrome', {
    runtime: {
      id: 'dotmark-test',
      getURL: (path = '') => `chrome-extension://dotmark-test/${path.replace(/^\//, '')}`,
      sendMessage,
      onMessage: eventStub(),
    },
    tabs: {
      query: vi.fn(async () => [{ ...tab }]),
      create: vi.fn().mockResolvedValue({}),
      onActivated: eventStub(), onCreated: eventStub(), onRemoved: eventStub(),
      onAttached: eventStub(), onDetached: eventStub(), onUpdated: eventStub(),
    },
    permissions: {
      contains: vi.fn().mockResolvedValue(true),
      request: vi.fn().mockResolvedValue(true),
      onAdded: eventStub(), onRemoved: eventStub(),
    },
    storage: {
      session: {
        get: vi.fn().mockResolvedValue({}),
        set: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn().mockResolvedValue(undefined),
      },
      onChanged: eventStub(),
    },
    bookmarks: {
      getTree: vi.fn().mockResolvedValue([]),
      get: vi.fn().mockResolvedValue([]),
      remove: vi.fn().mockResolvedValue(undefined),
      onCreated: eventStub(), onRemoved: eventStub(), onChanged: eventStub(),
      onMoved: eventStub(), onChildrenReordered: eventStub(), onImportEnded: eventStub(),
    },
  });
  return { sendMessage };
}

async function flushUi(rounds = 5) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
  }
}

const sampleAnchorWithImage: NoteAnchor = {
  blockId: 'B2',
  point: 'Local-first storage architecture',
  exactQuote: 'All notes and secrets stay strictly local on device.',
  heading: 'Privacy Design',
  headingId: 'privacy-design',
  imageUrl: 'https://cdn.example.com/diagram.png',
  textFragmentUrl: 'https://example.com/ai-article#:~:text=All%20notes%20and%20secrets',
};

const sampleItem: Item = {
  id: 'item-1',
  entryType: 'webpage',
  url: 'https://example.com/ai-article',
  canonicalKey: 'example.com/ai-article',
  title: 'AI Architecture Guide',
  summary: 'Summary text',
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
};

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.items.clear(), db.notes.clear(), db.projects.clear(), db.settings.clear(), db.localSecrets.clear(),
  ]);
});

describe('S1.3 Wave 2 — PureNotePanel AI generation & Text/Rich toggle', () => {
  it('writes AI generated Markdown directly into the note editor without a separate AI summary box and switches Text/Rich with zero extra AI calls', async () => {
    const { document, container } = setupDom('zh-CN');
    const root = createRoot(container);
    let currentNote: Note = {
      id: 'n1', itemId: 'item-1', sourceUrl: sampleItem.url,
      handwrittenMd: 'Original saved note', aiSummaryMd: '', displayMode: 'text', anchors: [],
      createdAt: 1, updatedAt: 1, deletedAt: null,
    };

    const generatedMd = '## 核心结论\n- 本地优先，零云端依赖';
    const onGenerateAiNote = vi.fn(async (baseHandwrittenMd?: string) => {
      currentNote = {
        ...currentNote,
        handwrittenMd: mergeGeneratedNoteMarkdown(baseHandwrittenMd ?? currentNote.handwrittenMd, generatedMd),
        anchors: [sampleAnchorWithImage],
        updatedAt: 2,
      };
      return { verifiedCount: 1, droppedCount: 0, generatedMd, note: currentNote };
    });
    const onChangeDisplayMode = vi.fn(async (mode: Note['displayMode']) => {
      currentNote = { ...currentNote, displayMode: mode, updatedAt: 3 };
    });
    const onSave = vi.fn().mockResolvedValue(undefined);

    const render = (aiNoteEnabled: boolean) => root.render(createElement(PureNotePanel, {
      note: currentNote,
      messages: messages['zh-CN'],
      onBack: vi.fn(),
      onSave,
      onCaptureAnchor: vi.fn().mockResolvedValue(undefined),
      onJumpAnchor: vi.fn().mockResolvedValue({ degraded: false }),
      aiNoteEnabled,
      onGenerateAiNote,
      onChangeDisplayMode,
    }));

    try {
      // Disabled when AI note generation is off
      await act(async () => { render(false); });
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="pure-note-ai-gen-btn"]')!;
      expect(aiBtn().disabled).toBe(true);
      expect(aiBtn().getAttribute('title')).toBe(messages['zh-CN'].aiGenerateUnavailable);
      expect(document.querySelector('[data-testid="quote-anchor-btn"]')?.parentElement).toBe(aiBtn().parentElement);

      // Enable AI, switch to Edit mode, and type an unsaved draft
      await act(async () => { render(true); });
      expect(aiBtn().disabled).toBe(false);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click();
      });
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')!;
      await act(async () => { setTextareaValue(textarea, 'My unsaved handwritten draft'); });
      expect(textarea.value).toBe('My unsaved handwritten draft');

      // Trigger AI generation and re-render with updated note
      await act(async () => { aiBtn().click(); });
      await act(async () => { render(true); });
      expect(onGenerateAiNote).toHaveBeenCalledWith('My unsaved handwritten draft');
      expect(document.querySelector('[data-testid="note-ai-notice"]')?.textContent).toContain('1 条');
      expect(document.querySelector('[data-testid="note-ai-summary"]')).toBeNull();
      expect(document.querySelector('[data-testid="note-anchors-list"]')?.textContent).toContain('Local-first storage architecture');

      // AI Markdown is appended directly into the main note Markdown box while keeping the handwritten draft
      expect(document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')?.value).toBe(
        'My unsaved handwritten draft\n\n## 核心结论\n- 本地优先，零云端依赖',
      );

      // Text mode hides anchor thumbnail; switching to Rich shows thumbnail with no-referrer and makes ZERO extra AI calls
      expect(document.querySelector('.note-anchor-thumb')).toBeNull();
      const richBtn = document.querySelector<HTMLButtonElement>('[data-testid="note-display-mode-toggle"] [data-display-mode="rich"]')!;
      const textBtn = document.querySelector<HTMLButtonElement>('[data-testid="note-display-mode-toggle"] [data-display-mode="text"]')!;
      await act(async () => { richBtn.click(); });
      expect(onChangeDisplayMode).toHaveBeenCalledWith('rich');
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      const thumb = document.querySelector<HTMLImageElement>('.note-anchor-thumb');
      expect(thumb).not.toBeNull();
      expect(thumb?.getAttribute('src')).toBe(sampleAnchorWithImage.imageUrl);
      expect(thumb?.getAttribute('referrerpolicy') ?? thumb?.getAttribute('referrerPolicy')).toBe('no-referrer');

      await act(async () => { textBtn.click(); });
      expect(onChangeDisplayMode).toHaveBeenCalledWith('text');
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      expect(document.querySelector('.note-anchor-thumb')).toBeNull();

      // Markdown content stays intact after Text <-> Rich toggles
      expect(document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')?.value).toBe(
        'My unsaved handwritten draft\n\n## 核心结论\n- 本地优先，零云端依赖',
      );
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('shows aiGenerateFailed on error and safely ignores late resolution after unmount', async () => {
    const { document, container } = setupDom('en');
    const root = createRoot(container);
    const failingGen = vi.fn().mockRejectedValue(new Error('AI_NETWORK_ERROR'));
    try {
      await act(async () => root.render(createElement(PureNotePanel, {
        messages: messages.en,
        onBack: vi.fn(),
        onSave: vi.fn().mockResolvedValue(undefined),
        aiNoteEnabled: true,
        onGenerateAiNote: failingGen,
      })));
      const aiBtn = document.querySelector<HTMLButtonElement>('[data-testid="pure-note-ai-gen-btn"]')!;
      await act(async () => { aiBtn.click(); });
      const notice = document.querySelector('[data-testid="note-ai-notice"]')!;
      expect(notice.textContent).toBe(messages.en.aiGenerateFailed);
      expect(notice.getAttribute('data-error')).toBe('true');

      // Verify mountedRef guard on unmount while in flight
      let resolveLate!: (value: { verifiedCount: number; droppedCount: number }) => void;
      const slowGen = vi.fn(() => new Promise<{ verifiedCount: number; droppedCount: number }>(resolve => {
        resolveLate = resolve;
      }));
      await act(async () => root.render(createElement(PureNotePanel, {
        messages: messages.en,
        onBack: vi.fn(),
        onSave: vi.fn().mockResolvedValue(undefined),
        aiNoteEnabled: true,
        onGenerateAiNote: slowGen,
      })));
      await act(async () => { aiBtn.click(); });
      expect(aiBtn.textContent).toContain(messages.en.aiGeneratingNote);
      await act(async () => { root.unmount(); });
      await act(async () => { resolveLate({ verifiedCount: 2, droppedCount: 0 }); });
    } finally {
      try { await act(async () => { root.unmount(); }); } catch { /* already unmounted */ }
    }
  });
});

describe('S1.3 Wave 2 — PopupNoteView AI generation, Back button & Text/Rich toggle', () => {
  it('enables #note-ai-gen-btn only when aiNoteEnabled, omits separate AI summary card, renders bottom-left Back button, and preserves #note-save-btn state', async () => {
    const { document, container } = setupDom('en');
    const root = createRoot(container);
    let value = 'Saved personal note';
    let savedValue = 'Saved personal note';
    let anchors: NoteAnchor[] = [];
    let displayMode: Note['displayMode'] = 'text';
    const onBack = vi.fn();
    const onGenerateAiNote = vi.fn(async () => {
      value = mergeGeneratedNoteMarkdown(value, '## Key takeaways\n- Verified anchor generation');
      savedValue = value;
      anchors = [sampleAnchorWithImage];
      return { verifiedCount: 1, droppedCount: 1 };
    });
    const onChangeDisplayMode = vi.fn(async (mode: Note['displayMode']) => { displayMode = mode; });

    const render = (aiNoteEnabled: boolean) => root.render(createElement(PopupNoteView, {
      locale: 'en',
      value,
      savedValue,
      hasSavedNote: true,
      saved: true,
      pageAvailable: true,
      displayMode,
      anchors,
      aiNoteEnabled,
      onChange: vi.fn(),
      onSave: vi.fn().mockResolvedValue(undefined),
      onBack,
      onGenerateAiNote,
      onChangeDisplayMode,
    }));

    try {
      await act(async () => { render(false); });
      const aiBtn = () => document.querySelector<HTMLButtonElement>('#note-ai-gen-btn')!;
      const saveBtn = () => document.querySelector<HTMLButtonElement>('#note-save-btn')!;
      const backBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!;
      expect(aiBtn().disabled).toBe(true);
      expect(saveBtn().disabled).toBe(true);
      expect(saveBtn().textContent).toBe('Saved');
      expect(backBtn().textContent).toContain('Back');

      await act(async () => { render(true); });
      expect(aiBtn().disabled).toBe(false);

      await act(async () => { aiBtn().click(); });
      await act(async () => { render(true); });
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="note-ai-notice"]')?.textContent).toContain('1 verified highlights, 1 unverified');
      expect(document.querySelector('[data-testid="note-ai-summary"]')).toBeNull();
      expect(document.querySelector('[data-testid="note-anchors-list"]')?.textContent).toContain('Local-first storage architecture');

      // Generated Markdown appears directly inside #note-handwritten-input and save state stays Saved
      expect(saveBtn().disabled).toBe(true);
      expect(saveBtn().textContent).toBe('Saved');
      expect(document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')?.value).toBe(
        'Saved personal note\n\n## Key takeaways\n- Verified anchor generation',
      );

      // Switch to Rich mode -> shows thumbnail, zero extra AI calls
      const richBtn = document.querySelector<HTMLButtonElement>('[data-testid="note-display-mode-toggle"] [data-display-mode="rich"]')!;
      await act(async () => { richBtn.click(); });
      expect(onChangeDisplayMode).toHaveBeenCalledWith('rich');
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      expect(document.querySelector<HTMLImageElement>('.note-anchor-thumb')?.getAttribute('src')).toBe(sampleAnchorWithImage.imageUrl);

      await act(async () => { backBtn().click(); });
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

describe('S1.3 Wave 2 — BoardNoteDrawer & BoardDialogs AI wiring', () => {
  it('writes AI generated Markdown into the board note editor without a separate AI summary block and toggles Text/Rich without extra AI calls', async () => {
    const { document, container } = setupDom('zh-CN');
    const root = createRoot(container);
    let currentNote: Note = {
      id: 'n-board', itemId: sampleItem.id, sourceUrl: sampleItem.url,
      handwrittenMd: 'Board handwritten note', aiSummaryMd: '', displayMode: 'text', anchors: [],
      createdAt: 1, updatedAt: 1, deletedAt: null,
    };
    const generatedMd = '## 看板摘要\n- 要点一';
    const onGenerateAiNote = vi.fn(async (baseHandwrittenMd?: string) => {
      currentNote = {
        ...currentNote,
        handwrittenMd: mergeGeneratedNoteMarkdown(baseHandwrittenMd ?? currentNote.handwrittenMd, generatedMd),
        anchors: [sampleAnchorWithImage],
        updatedAt: 2,
      };
      return { verifiedCount: 1, droppedCount: 0, generatedMd, note: currentNote };
    });
    const onChangeDisplayMode = vi.fn(async (mode: Note['displayMode']) => {
      currentNote = { ...currentNote, displayMode: mode, updatedAt: 3 };
    });

    const render = (aiNoteEnabled: boolean) => root.render(createElement(BoardNoteDrawer, {
      item: sampleItem,
      note: currentNote,
      messages: boardMessages['zh-CN'],
      onClose: vi.fn(),
      onOpen: vi.fn(),
      onSave: vi.fn().mockResolvedValue(undefined),
      aiNoteEnabled,
      onGenerateAiNote,
      onChangeDisplayMode,
    }));

    try {
      await act(async () => { render(false); });
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-note-ai-gen-btn"]')!;
      expect(aiBtn().disabled).toBe(true);
      expect(aiBtn().getAttribute('title')).toBe(boardMessages['zh-CN'].aiUnavailable);

      await act(async () => { render(true); });
      expect(aiBtn().disabled).toBe(false);

      // Switch to Edit mode and type unsaved draft
      const editBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-note-toolbar .board-segmented button')]
        .find(b => b.textContent === boardMessages['zh-CN'].edit)!;
      await act(async () => { editBtn.click(); });
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea.board-note-input')!;
      await act(async () => { setTextareaValue(textarea, 'Unsaved board thought'); });

      await act(async () => { aiBtn().click(); });
      await act(async () => { render(true); });
      expect(onGenerateAiNote).toHaveBeenCalledWith('Unsaved board thought');
      expect(document.querySelector('[data-testid="board-note-ai-notice"]')?.textContent).toContain('1 条');
      expect(document.querySelector('.board-ai-summary')).toBeNull();
      expect(document.querySelector<HTMLTextAreaElement>('textarea.board-note-input')?.value).toBe(
        'Unsaved board thought\n\n## 看板摘要\n- 要点一',
      );

      // Toggle Text -> Rich calls onChangeDisplayMode and shows anchor thumbnail without re-calling AI
      expect(document.querySelector('.board-anchor img')).toBeNull();
      const richBtn = document.querySelector<HTMLButtonElement>('[data-testid="note-display-mode-toggle"] [data-display-mode="rich"]')!;
      await act(async () => { richBtn.click(); });
      expect(onChangeDisplayMode).toHaveBeenCalledWith('rich');
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      const img = document.querySelector<HTMLImageElement>('.board-anchor img');
      expect(img?.getAttribute('src')).toBe(sampleAnchorWithImage.imageUrl);
      expect(img?.getAttribute('referrerpolicy') ?? img?.getAttribute('referrerPolicy')).toBe('no-referrer');
      expect(document.querySelector<HTMLTextAreaElement>('textarea.board-note-input')?.value).toBe(
        'Unsaved board thought\n\n## 看板摘要\n- 要点一',
      );
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BoardDialogs resolves aiNoteEnabled from local settings/secrets and wires DOTMARK_AI_GENERATE_NOTE + setItemNoteDisplayMode', async () => {
    const { item, note } = await savePageWithNote({
      url: sampleItem.url, title: sampleItem.title, summary: sampleItem.summary,
      siteName: sampleItem.siteName, coverUrl: '', faviconUrl: '',
    }, { handwrittenMd: 'Stored note', displayMode: 'text' });
    await saveAiSecret({ provider: 'openai', apiKey: 'sk-test-key', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
    await changeSettings({ aiFeatures: { noteGen: true, summary: true } });

    const { document, container } = setupDom('zh-CN');
    const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.type === 'DOTMARK_AI_SUMMARIZE_ITEM') {
        return { ok: true, data: { item, summary: 'AI generated edit summary' } };
      }
      return {
        ok: true,
        data: {
          item,
          note: { ...note, handwrittenMd: 'Stored note\n\n## AI Note', anchors: [sampleAnchorWithImage] },
          generatedMd: '## AI Note',
          verifiedCount: 1,
          droppedCount: 0,
        },
      };
    });
    vi.stubGlobal('chrome', {
      runtime: { id: 'dotmark-test', sendMessage, onMessage: eventStub() },
    });

    const directory = {
      directoryMenu: undefined, directoryEdit: undefined,
      showMenu: vi.fn(), closeMenu: vi.fn(), chooseAction: vi.fn(), openAction: vi.fn(), closeDialog: vi.fn(), saveChange: vi.fn(),
    } as unknown as ReturnType<typeof useBoardDirectoryMenu>;

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(BoardDialogs, {
        view: 'boards', locale: 'zh-CN', messages: boardMessages['zh-CN'], busy: false,
        projects: [], boardGroups: [], directory, creating: false, creatingGroup: false,
        noteItem: item, note: { ...note, anchors: [sampleAnchorWithImage] },
        run: vi.fn().mockResolvedValue(true),
        onSetFeedback: vi.fn(), onRestoreItems: vi.fn(), onRestoreArchived: vi.fn(), onRestoreBookmarks: vi.fn(),
        onCloseCreate: vi.fn(), onCloseCreateGroup: vi.fn(), onSelectBookmarkFolder: vi.fn(), onSelectProject: vi.fn(),
        onCloseEditItem: vi.fn(), onCloseEditBookmark: vi.fn(), onCloseConfirmation: vi.fn(),
        onAfterTrashItems: vi.fn(), onAfterPurge: vi.fn(), onCloseRestoreTarget: vi.fn(), onCloseNote: vi.fn(), onOpenUrl: vi.fn(),
      })));
      await flushUi();

      const aiBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-note-ai-gen-btn"]')!;
      expect(aiBtn.disabled).toBe(false);
      await act(async () => { aiBtn.click(); });
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'DOTMARK_AI_GENERATE_NOTE', itemId: item.id, url: item.url, baseHandwrittenMd: 'Stored note',
      });

      const richBtn = document.querySelector<HTMLButtonElement>('[data-testid="note-display-mode-toggle"] [data-display-mode="rich"]')!;
      await act(async () => { richBtn.click(); });
      await flushUi();
      expect((await getItemNote(item.id))?.displayMode).toBe('rich');

      // Open edit item dialog when AI summary is enabled -> shows summary AI icon button and fills textarea on click
      await act(async () => root.render(createElement(BoardDialogs, {
        view: 'boards', locale: 'zh-CN', messages: boardMessages['zh-CN'], busy: false,
        projects: [], boardGroups: [], directory, creating: false, creatingGroup: false,
        editingItem: item,
        run: vi.fn().mockResolvedValue(true),
        onSetFeedback: vi.fn(), onRestoreItems: vi.fn(), onRestoreArchived: vi.fn(), onRestoreBookmarks: vi.fn(),
        onCloseCreate: vi.fn(), onCloseCreateGroup: vi.fn(), onSelectBookmarkFolder: vi.fn(), onSelectProject: vi.fn(),
        onCloseEditItem: vi.fn(), onCloseEditBookmark: vi.fn(), onCloseConfirmation: vi.fn(),
        onAfterTrashItems: vi.fn(), onAfterPurge: vi.fn(), onCloseRestoreTarget: vi.fn(), onCloseNote: vi.fn(), onOpenUrl: vi.fn(),
      })));
      await flushUi();

      const summaryAiBtn = document.querySelector<HTMLButtonElement>('[data-testid="edit-pin-ai-summary-btn"]')!;
      expect(summaryAiBtn).not.toBeNull();
      await act(async () => { summaryAiBtn.click(); });
      await flushUi();
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: item.id, url: item.url, apply: false,
      });
      expect(document.querySelector<HTMLTextAreaElement>('#edit-pin-summary-input')?.value).toBe('AI generated edit summary');
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('PopupEditDialog AI summary icon button', () => {
  it('renders the AI summary icon button after the Summary label only when enabled', async () => {
    const { document, container } = setupDom('zh-CN');
    const root = createRoot(container);
    const onGenerateSummary = vi.fn().mockResolvedValue('精炼两行 AI 摘要');
    try {
      await act(async () => root.render(createElement(PopupEditDialog, {
        item: sampleItem, locale: 'zh-CN', aiSummaryEnabled: false, onGenerateSummary,
        onSave: vi.fn().mockResolvedValue(undefined), onClose: vi.fn(),
      })));
      expect(document.querySelector('[data-testid="edit-pin-ai-summary-btn"]')).toBeNull();

      await act(async () => root.render(createElement(PopupEditDialog, {
        item: sampleItem, locale: 'zh-CN', aiSummaryEnabled: true, onGenerateSummary,
        onSave: vi.fn().mockResolvedValue(undefined), onClose: vi.fn(),
      })));
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="edit-pin-ai-summary-btn"]')!;
      expect(btn).not.toBeNull();
      expect(btn.previousElementSibling?.textContent).toBe('摘要');

      await act(async () => { btn.click(); });
      expect(onGenerateSummary).toHaveBeenCalledTimes(1);
      expect(document.querySelector<HTMLTextAreaElement>('#edit-pin-summary-input')?.value).toBe('精炼两行 AI 摘要');
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('S1.3 Wave 2 — Side panel Classify & Note AI wiring', () => {
  it('classifies current page via DOTMARK_AI_CLASSIFY_ITEM with undo and respects cached aiSuggestion', async () => {
    const dev = await createProject('Engineering');
    const design = await createProject('Design');
    const saved = await savePage({
      url: 'https://example.com/classify-me', title: 'Design Systems', summary: '',
      siteName: 'example.com', coverUrl: '', faviconUrl: '',
    }, dev.id);
    await saveAiSecret({ provider: 'openai', apiKey: 'sk-classify', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
    await changeSettings({ language: 'zh-CN', aiFeatures: { autoClassify: 'manual' } });

    const { document, container } = setupDom('zh-CN');
    const { sendMessage } = stubSidePanelChrome(saved.url);
    sendMessage.mockImplementation(async msg => {
      if (msg.type === 'DOTMARK_AI_CLASSIFY_ITEM') {
        return { ok: true, data: { projectId: design.id, projectName: design.name } };
      }
      return { ok: false, error: 'NO_WEB_PAGE' };
    });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();

      const classifyBtn = document.querySelector<HTMLButtonElement>('.popup-classify')!;
      expect(classifyBtn.disabled).toBe(false);

      await act(async () => { classifyBtn.click(); });
      await flushUi();

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_AI_CLASSIFY_ITEM',
        itemId: saved.id,
        url: saved.url,
      }));
      expect((await db.items.get(saved.id))?.projectId).toBe(design.id);
      expect(document.querySelector('.popup-feedback')?.textContent).toContain('Design');

      // Undo restores previous project
      const undoBtn = document.querySelector<HTMLButtonElement>('.popup-feedback button')!;
      await act(async () => { undoBtn.click(); });
      await flushUi();
      expect((await db.items.get(saved.id))?.projectId).toBe(dev.id);

      // Cached aiSuggestion applies directly without extra AI message
      sendMessage.mockClear();
      await setSavedPageAiSuggestion(saved.id, { projectId: design.id });
      await flushUi();
      await act(async () => { classifyBtn.click(); });
      await flushUi();
      expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'DOTMARK_AI_CLASSIFY_ITEM' }));
      expect((await db.items.get(saved.id))?.projectId).toBe(design.id);

      // No matching suggestion shows classifyUnavailable; error shows classifyFailed
      await setSavedPageAiSuggestion(saved.id, null);
      await flushUi();
      sendMessage.mockResolvedValueOnce({ ok: true, data: { projectId: null } });
      await act(async () => { classifyBtn.click(); });
      await flushUi();
      expect(document.querySelector('.popup-feedback')?.textContent).toBe(messages['zh-CN'].classifyUnavailable);

      sendMessage.mockResolvedValueOnce({ ok: false, error: 'AI_NETWORK_ERROR' });
      await act(async () => { classifyBtn.click(); });
      await flushUi();
      expect(document.querySelector('.popup-feedback')?.textContent).toBe(messages['zh-CN'].classifyFailed);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('wires sidepanel note AI generation directly into the Markdown box, hides header note icon, and renders bottom-left Back button', async () => {
    const { item, note } = await savePageWithNote({
      url: 'https://example.com/side-note-ai', title: 'Side Note Page', summary: '',
      siteName: 'example.com', coverUrl: '', faviconUrl: '',
    }, { handwrittenMd: 'Initial note', displayMode: 'text' });
    await saveAiSecret({ provider: 'openai', apiKey: 'sk-note', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
    await changeSettings({ aiFeatures: { noteGen: true } });

    const { document, container } = setupDom('zh-CN');
    const { sendMessage } = stubSidePanelChrome(item.url);
    sendMessage.mockImplementation(async msg => {
      if (msg.type === 'DOTMARK_AI_GENERATE_NOTE') {
        const generatedMd = '## 侧栏 AI 笔记\n- 合并到正文记录';
        const base = typeof msg.baseHandwrittenMd === 'string' ? msg.baseHandwrittenMd : note.handwrittenMd;
        const updated: Note = {
          ...note,
          handwrittenMd: mergeGeneratedNoteMarkdown(base, generatedMd),
          aiSummaryMd: '',
          anchors: [sampleAnchorWithImage],
          updatedAt: Date.now(),
        };
        await db.notes.put(updated);
        return { ok: true, data: { item, note: updated, generatedMd, verifiedCount: 1, droppedCount: 0 } };
      }
      return { ok: false, error: 'NO_WEB_PAGE' };
    });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();

      // Open note mode via header note button or card note button
      const openNoteBtn = document.querySelector<HTMLButtonElement>('.pin-note-button')
        ?? document.querySelector<HTMLButtonElement>('.popup-header-actions button[aria-pressed]')!;
      await act(async () => { openNoteBtn.click(); });
      await flushUi();

      // Top-right header note icon stays hidden in note mode, and bottom-left Back button is present
      expect(document.querySelector('.popup-header-actions button[aria-pressed]')).toBeNull();
      expect(document.querySelector('[data-testid="popup-note-back-btn"]')).not.toBeNull();

      const textarea = document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')!;
      await act(async () => { setTextareaValue(textarea, 'Unsaved sidepanel draft'); });

      const aiBtn = document.querySelector<HTMLButtonElement>('#note-ai-gen-btn')!;
      expect(aiBtn.disabled).toBe(false);
      await act(async () => { aiBtn.click(); });
      await flushUi();

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_AI_GENERATE_NOTE',
        url: item.url,
        baseHandwrittenMd: 'Unsaved sidepanel draft',
      }));
      expect(document.querySelector('[data-testid="note-ai-summary"]')).toBeNull();
      expect(document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')?.value).toBe(
        'Unsaved sidepanel draft\n\n## 侧栏 AI 笔记\n- 合并到正文记录',
      );

      // Switch to Rich mode persists to DB with zero extra AI calls
      const aiCallsBefore = sendMessage.mock.calls.filter(([m]) => m.type === 'DOTMARK_AI_GENERATE_NOTE').length;
      const richBtn = document.querySelector<HTMLButtonElement>('[data-testid="note-display-mode-toggle"] [data-display-mode="rich"]')!;
      await act(async () => { richBtn.click(); });
      await flushUi();

      expect((await getItemNote(item.id))?.displayMode).toBe('rich');
      expect(sendMessage.mock.calls.filter(([m]) => m.type === 'DOTMARK_AI_GENERATE_NOTE').length).toBe(aiCallsBefore);

      // Clicking bottom-left Back button exits note mode back to list
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!.click(); });
      await flushUi();
      expect(document.getElementById('popup-note-view')).toBeNull();
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
