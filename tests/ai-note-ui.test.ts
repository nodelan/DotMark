import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordAiHealthSuccess } from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  changeSettings, createProject, saveAiSecret, savePage, savePageWithNote,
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

describe('S1.3 Wave 2 — PureNotePanel AI generation', () => {
  it('confirms before overwriting existing content and replaces the note Markdown cleanly when confirmed', async () => {
    const { document, container } = setupDom('zh-CN');
    const root = createRoot(container);
    let currentNote: Note = {
      id: 'n1', itemId: 'item-1', sourceUrl: sampleItem.url,
      handwrittenMd: 'Original saved note', aiSummaryMd: '', displayMode: 'text', anchors: [],
      createdAt: 1, updatedAt: 1, deletedAt: null,
    };

    const generatedMd = '## 核心结论\n- 本地优先，零云端依赖';
    const onGenerateAiNote = vi.fn(async () => {
      currentNote = {
        ...currentNote,
        handwrittenMd: generatedMd,
        anchors: [sampleAnchorWithImage],
        updatedAt: 2,
      };
      return { verifiedCount: 1, droppedCount: 0, generatedMd, note: currentNote };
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
    }));

    try {
      // Disabled when AI note generation is off
      await act(async () => { render(false); });
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="pure-note-ai-gen-btn"]')!;
      expect(aiBtn().disabled).toBe(true);
      expect(aiBtn().getAttribute('title')).toBe(messages['zh-CN'].aiGenerateUnavailable);
      expect(document.querySelector('[data-testid="quote-anchor-btn"]')?.parentElement).toBe(aiBtn().parentElement);
      expect(document.querySelector('.pure-note-save')).toBeNull();

      // Enable AI, switch to Edit mode, and type a draft
      await act(async () => { render(true); });
      expect(aiBtn().disabled).toBe(false);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click();
      });
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')!;
      await act(async () => { setTextareaValue(textarea, 'My unsaved handwritten draft'); });
      expect(textarea.value).toBe('My unsaved handwritten draft');

      // Clicking AI Generate with existing content opens overwrite confirmation modal first (0 AI calls yet).
      await act(async () => { aiBtn().click(); });
      expect(onGenerateAiNote).not.toHaveBeenCalled();
      const modal = document.querySelector('#ai-note-overwrite-modal')!;
      expect(modal).not.toBeNull();
      expect(modal.textContent).toContain('替换现有笔记');

      // Cancelling keeps existing content and makes 0 AI calls.
      await act(async () => { modal.querySelector<HTMLButtonElement>('.popup-panel-secondary')!.click(); });
      expect(document.querySelector('#ai-note-overwrite-modal')).toBeNull();
      expect(onGenerateAiNote).not.toHaveBeenCalled();

      // Re-open and confirm -> replaces note Markdown and auto-marks saved.
      await act(async () => { aiBtn().click(); });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#ai-note-overwrite-modal .popup-panel-primary')!.click();
      });
      await act(async () => { render(true); });
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="note-ai-notice"]')?.textContent).toContain('1 条');
      expect(document.querySelector('[data-testid="note-ai-summary"]')).toBeNull();
      expect(document.querySelector('[data-testid="note-display-mode-toggle"]')).toBeNull();
      expect(document.querySelector('.note-anchors-title')?.textContent).toContain('引用锚点');
      expect(document.querySelector('[data-testid="note-anchors-list"]')?.textContent).toContain('Local-first storage architecture');
      expect(document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')?.value).toBe(generatedMd);
      expect(document.querySelector('[data-testid="note-save-status"]')?.textContent).toBe('已保存');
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

describe('S1.3 Wave 2 — PopupNoteView AI generation & Back button', () => {
  it('requires confirmation before overwriting non-empty note, generates directly when empty, omits save button, renders plain Back button, and uses unified read/edit SVGs', async () => {
    const { document, container } = setupDom('en');
    const root = createRoot(container);
    let value = '';
    let savedValue = '';
    let anchors: NoteAnchor[] = [];
    const onBack = vi.fn();
    const onGenerateAiNote = vi.fn(async () => {
      value = '## Key takeaways\n- Verified anchor generation';
      savedValue = value;
      anchors = [sampleAnchorWithImage];
      return { verifiedCount: 1, droppedCount: 1 };
    });

    const render = (aiNoteEnabled: boolean) => root.render(createElement(PopupNoteView, {
      locale: 'en',
      value,
      savedValue,
      hasSavedNote: Boolean(savedValue),
      saved: Boolean(savedValue),
      pageAvailable: true,
      anchors,
      aiNoteEnabled,
      onChange: vi.fn(),
      onSave: vi.fn().mockResolvedValue(undefined),
      onBack,
      onGenerateAiNote,
    }));

    try {
      await act(async () => { render(false); });
      const aiBtn = () => document.querySelector<HTMLButtonElement>('#note-ai-gen-btn')!;
      const backBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!;
      expect(aiBtn().disabled).toBe(true);
      expect(document.querySelector('#note-save-btn')).toBeNull();
      expect(backBtn().textContent).toBe('Back');
      expect(backBtn().querySelector('svg')).toBeNull();
      expect(document.querySelectorAll('.popup-note-segments svg.popup-note-mode-icon')).toHaveLength(2);

      // Empty note -> clicking Generate runs immediately without overwrite modal.
      await act(async () => { render(true); });
      expect(aiBtn().disabled).toBe(false);
      await act(async () => { aiBtn().click(); });
      await act(async () => { render(true); });
      expect(document.querySelector('#ai-note-overwrite-modal')).toBeNull();
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="note-ai-notice"]')?.textContent).toContain('1 linked, 1 text-only');
      expect(document.querySelector('[data-testid="note-ai-summary"]')).toBeNull();
      expect(document.querySelector('[data-testid="note-display-mode-toggle"]')).toBeNull();
      expect(document.querySelector('[data-testid="note-anchors-list"]')?.textContent).toContain('Local-first storage architecture');
      expect(document.querySelector('[data-testid="note-save-status"]')?.textContent).toBe('Saved');
      expect(document.querySelector('.popup-note-preview')?.textContent).toContain('Key takeaways');
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click(); });
      const editor = document.querySelector<HTMLTextAreaElement>('#note-handwritten-input');
      expect(editor?.value || editor?.defaultValue).toBe(
        '## Key takeaways\n- Verified anchor generation',
      );

      // Non-empty note -> clicking Generate opens overwrite modal first.
      await act(async () => { aiBtn().click(); });
      expect(document.querySelector('#ai-note-overwrite-modal')).not.toBeNull();
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#ai-note-overwrite-modal .popup-panel-primary')!.click();
      });
      expect(onGenerateAiNote).toHaveBeenCalledTimes(2);

      await act(async () => { backBtn().click(); });
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});

describe('S1.3 Wave 2 — BoardNoteDrawer & BoardDialogs AI wiring', () => {
  it('confirms overwrite before replacing board note editor content without a save button or separate AI summary block', async () => {
    const { document, container } = setupDom('zh-CN');
    const root = createRoot(container);
    let currentNote: Note = {
      id: 'n-board', itemId: sampleItem.id, sourceUrl: sampleItem.url,
      handwrittenMd: 'Board handwritten note', aiSummaryMd: '', displayMode: 'text', anchors: [],
      createdAt: 1, updatedAt: 1, deletedAt: null,
    };
    const generatedMd = '## 看板摘要\n- 要点一';
    const onGenerateAiNote = vi.fn(async () => {
      currentNote = {
        ...currentNote,
        handwrittenMd: generatedMd,
        anchors: [sampleAnchorWithImage],
        updatedAt: 2,
      };
      return { verifiedCount: 1, droppedCount: 0, generatedMd, note: currentNote };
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
    }));

    try {
      await act(async () => { render(false); });
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-note-ai-gen-btn"]')!;
      expect(aiBtn().disabled).toBe(true);
      expect(aiBtn().getAttribute('title')).toBe(boardMessages['zh-CN'].aiUnavailable);
      expect(document.querySelector('.board-note-footer .board-primary-button')).toBeNull();

      await act(async () => { render(true); });
      expect(aiBtn().disabled).toBe(false);

      // Switch to Edit mode and type draft
      const editBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-note-toolbar .board-segmented button')]
        .find(b => b.textContent === boardMessages['zh-CN'].edit)!;
      await act(async () => { editBtn.click(); });
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea.board-note-input')!;
      await act(async () => { setTextareaValue(textarea, 'Unsaved board thought'); });

      // Existing content triggers overwrite modal first
      await act(async () => { aiBtn().click(); });
      expect(document.querySelector('#ai-note-overwrite-modal')).not.toBeNull();
      expect(onGenerateAiNote).not.toHaveBeenCalled();

      await act(async () => {
        document.querySelector<HTMLButtonElement>('#ai-note-overwrite-modal .popup-panel-primary')!.click();
      });
      await act(async () => { render(true); });
      expect(onGenerateAiNote).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="board-note-ai-notice"]')?.textContent).toContain('1 处锚点');
      expect(document.querySelector('.board-ai-summary')).toBeNull();
      expect(document.querySelector('[data-testid="note-display-mode-toggle"]')).toBeNull();
      expect(document.querySelector<HTMLTextAreaElement>('textarea.board-note-input')?.value).toBe(generatedMd);
      expect(document.querySelector('[data-testid="note-save-status"]')?.textContent).toBe('已保存');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('BoardDialogs resolves aiNoteEnabled & aiSummaryEnabled from local settings/secrets and wires AI messages', async () => {
    const { item, note } = await savePageWithNote({
      url: sampleItem.url, title: sampleItem.title, summary: sampleItem.summary,
      siteName: sampleItem.siteName, coverUrl: '', faviconUrl: '',
    }, { handwrittenMd: 'Stored note', displayMode: 'text' });
    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-test-key', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);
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
          note: { ...note, handwrittenMd: '## AI Note', anchors: [sampleAnchorWithImage] },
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
      expect(document.querySelector('#ai-note-overwrite-modal')).not.toBeNull();
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#ai-note-overwrite-modal .popup-panel-primary')!.click();
      });
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'DOTMARK_AI_GENERATE_NOTE', itemId: item.id, url: item.url,
      });
      expect(document.querySelector('[data-testid="note-display-mode-toggle"]')).toBeNull();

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
    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-classify', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);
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
    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-note', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);
    await changeSettings({ language: 'zh-CN', aiFeatures: { noteGen: true } });

    const { document, container } = setupDom('zh-CN');
    const { sendMessage } = stubSidePanelChrome(item.url);
    sendMessage.mockImplementation(async msg => {
      if (msg.type === 'DOTMARK_AI_GENERATE_NOTE') {
        const generatedMd = '## 侧栏 AI 笔记\n- 覆盖写入正文记录';
        const updated: Note = {
          ...note,
          handwrittenMd: generatedMd,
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
      expect(document.querySelector('#note-save-btn')).toBeNull();

      await act(async () => { document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click(); });
      const textarea = document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')!;
      await act(async () => { setTextareaValue(textarea, 'Unsaved sidepanel draft'); });

      const aiBtn = document.querySelector<HTMLButtonElement>('#note-ai-gen-btn')!;
      expect(aiBtn.disabled).toBe(false);
      await act(async () => { aiBtn.click(); });
      expect(document.querySelector('#ai-note-overwrite-modal')).not.toBeNull();

      await act(async () => {
        document.querySelector<HTMLButtonElement>('#ai-note-overwrite-modal .popup-panel-primary')!.click();
      });
      await flushUi();

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_AI_GENERATE_NOTE',
        url: item.url,
      }));
      expect(document.querySelector('[data-testid="note-ai-summary"]')).toBeNull();
      expect(document.querySelector('[data-testid="note-display-mode-toggle"]')).toBeNull();
      expect(document.querySelector('.note-anchors-title')?.textContent).toContain('引用锚点');
      expect(document.querySelector<HTMLTextAreaElement>('#note-handwritten-input')?.value).toBe(
        '## 侧栏 AI 笔记\n- 覆盖写入正文记录',
      );
      expect(document.querySelector('[data-testid="note-save-status"]')?.textContent).toBe('已保存');

      // Clicking bottom-left Back button directly exits with AI note already saved in DB
      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!.click(); });
      await flushUi();
      expect(document.getElementById('popup-note-view')).toBeNull();
      expect((await db.notes.where('itemId').equals(item.id).first())?.handwrittenMd).toBe('## 侧栏 AI 笔记\n- 覆盖写入正文记录');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
