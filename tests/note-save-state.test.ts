import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { archiveSavedPages, savePage, savePageWithNote } from '../src/core/db/library';
import { messages } from '../src/ui/messages';
import { PopupNoteView } from '../src/ui/popup-panels';
import { PureNotePanel } from '../src/ui/pure-note-panel';

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('navigator', { platform: 'MacIntel', language: 'zh-CN' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window, container: document.getElementById('root')! };
}

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear()]);
});

describe('note saved state recognition and auto-collect', () => {
  it('switches the inline note between editing and reading with two labeled segments', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(PopupNoteView, {
        locale: 'en',
        value: '## Inline note',
        saved: true,
        pageAvailable: true,
        onChange: vi.fn(),
        onSave: vi.fn(),
      })));
      const segments = document.querySelector('#popup-note-view .popup-note-segments[role="group"]')!;
      const buttons = [...segments.querySelectorAll<HTMLButtonElement>('button')];
      const read = buttons[0]!;
      const edit = buttons[1]!;
      expect(segments.getAttribute('aria-label')).toBe('Note mode');
      expect(buttons.map(button => button.dataset.noteMode)).toEqual(['read', 'edit']);
      expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['Read', 'Edit']);
      expect(buttons.map(button => Boolean(button.querySelector('svg.popup-note-mode-icon')))).toEqual([true, true]);
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(edit.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('#note-handwritten-input')).toBeNull();
      expect(document.querySelector('.popup-note-preview')?.textContent).toContain('Inline note');

      await act(async () => edit.click());
      expect(read.getAttribute('aria-pressed')).toBe('false');
      expect(edit.getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('textarea#note-handwritten-input')).not.toBeNull();

      await act(async () => read.click());
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(edit.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('#note-handwritten-input')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('auto-saves sidepanel notes in real time without a manual save button and flushes on Back', async () => {
    vi.useFakeTimers();
    const { document, container } = setupDom();
    const root = createRoot(container);
    let draft = '';
    let savedValue = '';
    let saved = false;
    let hasSavedNote = false;
    const onBack = vi.fn();
    const onSave = vi.fn(async (content?: string) => {
      saved = true;
      savedValue = content ?? draft;
      hasSavedNote = true;
    });

    const render = () => root.render(createElement(PopupNoteView, {
      locale: 'zh-CN',
      value: draft,
      savedValue,
      hasSavedNote,
      saved,
      pageAvailable: true,
      onChange: next => { draft = next; render(); },
      onSave,
      onBack,
    }));

    try {
      await act(async () => { render(); });
      expect(document.querySelector('#note-save-btn')).toBeNull();
      const status = () => document.querySelector('[data-testid="note-save-status"]')?.textContent ?? '';
      expect(status()).toBe('');

      await act(async () => { document.querySelector<HTMLButtonElement>('[data-note-mode="edit"]')!.click(); });
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea#note-handwritten-input')!;
      const typeValue = (next: string) => {
        textarea.value = next;
        const propsKey = Object.keys(textarea).find(key => key.startsWith('__reactProps$'))!;
        (textarea as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLTextAreaElement }) => void }>)[propsKey]
          ?.onChange?.({ currentTarget: textarea });
      };

      // Typing schedules real-time debounced auto-save.
      await act(async () => { typeValue('实时保存测试'); });
      expect(onSave).not.toHaveBeenCalled();

      await act(async () => { await vi.advanceTimersByTimeAsync(450); });
      await act(async () => { render(); });
      expect(onSave).toHaveBeenCalledExactlyOnceWith('实时保存测试');
      expect(status()).toBe('已保存');

      // Typing again and immediately clicking Back flushes the edit before leaving.
      await act(async () => { typeValue('离开前修改'); });
      expect(onSave).toHaveBeenCalledTimes(1);
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="popup-note-back-btn"]')!.click();
      });
      expect(onSave).toHaveBeenCalledTimes(2);
      expect(onSave).toHaveBeenLastCalledWith('离开前修改');
      expect(onBack).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('auto-saves PureNotePanel edits without a save button and keeps read/edit mode toggle', async () => {
    vi.useFakeTimers();
    const { document, container } = setupDom();
    const root = createRoot(container);
    const onSave = vi.fn(async () => undefined);
    const note = {
      id: 'n1',
      itemId: 'i1',
      sourceUrl: 'https://example.com',
      handwrittenMd: 'Hello',
      aiSummaryMd: '',
      displayMode: 'text' as const,
      anchors: [],
      createdAt: 1,
      updatedAt: 1,
      deletedAt: null,
    };

    try {
      await act(async () => {
        root.render(createElement(PureNotePanel, {
          note,
          messages: messages['zh-CN'],
          onBack: () => undefined,
          onSave,
        }));
      });
      expect(document.querySelector('.pure-note-save')).toBeNull();
      expect(document.querySelector('[data-testid="note-save-status"]')?.textContent).toBe('已保存');
      const segments = document.querySelector('.pure-note-panel .popup-note-segments[role="group"]')!;
      const buttons = [...segments.querySelectorAll<HTMLButtonElement>('button')];
      const read = buttons[0]!;
      const edit = buttons[1]!;
      expect(segments.getAttribute('aria-label')).toBe('笔记模式');
      expect(buttons.map(button => button.dataset.noteMode)).toEqual(['read', 'edit']);
      expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['阅读', '编辑']);
      expect(buttons.map(button => Boolean(button.querySelector('svg.popup-note-mode-icon')))).toEqual([true, true]);
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(edit.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('.pure-note-input')).toBeNull();
      expect(document.querySelector('.pure-note-surface .popup-note-preview')?.textContent).toBe('Hello');

      await act(async () => edit.click());
      expect(read.getAttribute('aria-pressed')).toBe('false');
      expect(edit.getAttribute('aria-pressed')).toBe('true');
      const textarea = document.querySelector<HTMLTextAreaElement>('textarea.pure-note-input')!;
      expect(textarea).not.toBeNull();

      await act(async () => {
        textarea.value = 'Hello auto-saved';
        const propsKey = Object.keys(textarea).find(key => key.startsWith('__reactProps$'))!;
        (textarea as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLTextAreaElement }) => void }>)[propsKey]
          ?.onChange?.({ currentTarget: textarea });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(450); });
      expect(onSave).toHaveBeenCalledWith('Hello auto-saved', 'text');
      expect(document.querySelector('[data-testid="note-save-status"]')?.textContent).toBe('已保存');

      await act(async () => read.click());
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(edit.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('.pure-note-input')).toBeNull();
      expect(document.querySelector('.pure-note-surface .popup-note-preview')?.textContent).toBe('Hello auto-saved');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it.each(['metaKey', 'ctrlKey'])('flushes save immediately in the split note editor with %s + Enter', async modifier => {
    const { document, window, container } = setupDom();
    const root = createRoot(container);
    const onSave = vi.fn().mockResolvedValue(undefined);
    try {
      await act(async () => root.render(createElement(PureNotePanel, {
        messages: messages['zh-CN'], onBack: vi.fn(), onSave,
      })));
      const editor = document.querySelector<HTMLButtonElement>('.pure-note-panel .popup-note-segments [data-note-mode="read"]')!;
      const pressEnter = (keys: Record<string, boolean> = {}) => act(async () => {
        editor.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), {
          key: 'Enter', [modifier]: true, ...keys,
        }));
      });

      await pressEnter({ isComposing: true });
      await pressEnter({ repeat: true });
      expect(onSave).not.toHaveBeenCalled();

      await pressEnter();
      expect(onSave).toHaveBeenCalledExactlyOnceWith('', 'text');
      expect(document.querySelector('[data-testid="note-save-status"]')?.textContent).toBe('已保存');

      await pressEnter();
      expect(onSave).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('auto-collects an unsaved or archived page when saving a note', async () => {
    const unsaved = await savePageWithNote({
      url: 'https://example.com/fresh-note',
      title: 'Fresh page',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    }, { handwrittenMd: '# My thought', displayMode: 'text' });
    expect(unsaved.item.deletedAt).toBeNull();
    expect(unsaved.item.archivedAt).toBeNull();
    expect(unsaved.note.handwrittenMd).toBe('# My thought');

    const archived = await savePage({
      url: 'https://example.com/archived-note',
      title: 'Archived page',
      summary: '',
      siteName: 'example.com',
      coverUrl: '',
      faviconUrl: '',
    });
    await archiveSavedPages([archived.id]);
    const restored = await savePageWithNote({
      url: archived.url,
      title: archived.title,
      summary: archived.summary,
      siteName: archived.siteName,
      coverUrl: archived.coverUrl,
      faviconUrl: archived.faviconUrl,
    }, { handwrittenMd: 'Updated note', displayMode: 'text' });
    expect(restored.item.archivedAt).toBeNull();
    expect(restored.item.deletedAt).toBeNull();
  });
});
