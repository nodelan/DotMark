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
      expect(buttons.map(button => button.querySelector('.material-symbols-outlined')?.textContent)).toEqual(['menu_book', 'edit']);
      expect(read.getAttribute('aria-pressed')).toBe('false');
      expect(edit.getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('textarea#note-handwritten-input')).not.toBeNull();

      await act(async () => read.click());
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(edit.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('#note-handwritten-input')).toBeNull();
      expect(document.querySelector('.popup-note-preview')?.textContent).toContain('Inline note');

      await act(async () => edit.click());
      expect(read.getAttribute('aria-pressed')).toBe('false');
      expect(edit.getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('textarea#note-handwritten-input')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('disables the save button when the note is empty and enables it once text is entered', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    let draft = '';
    const render = () => root.render(createElement(PopupNoteView, {
      locale: 'zh-CN',
      value: draft,
      savedValue: '',
      hasSavedNote: false,
      saved: true,
      pageAvailable: true,
      onChange: next => { draft = next; },
      onSave: async () => undefined,
    }));

    try {
      await act(async () => { render(); });
      const button = () => document.querySelector<HTMLButtonElement>('#note-save-btn')!;
      expect(button().disabled).toBe(true);

      draft = '   ';
      await act(async () => { render(); });
      expect(button().disabled).toBe(true);

      draft = '有内容的笔记';
      await act(async () => { render(); });
      expect(button().disabled).toBe(false);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('keeps the sidepanel note save button as Saved while unchanged and switches back on edits', async () => {
    vi.useFakeTimers();
    const { document, container } = setupDom();
    const root = createRoot(container);
    let draft = 'Initial note';
    let savedValue = '';
    let saved = false;
    let hasSavedNote = false;

    const render = () => root.render(createElement(PopupNoteView, {
      locale: 'zh-CN',
      value: draft,
      savedValue,
      hasSavedNote,
      saved,
      pageAvailable: true,
      onChange: next => { draft = next; },
      onSave: async () => {
        saved = true;
        savedValue = draft;
        hasSavedNote = true;
      },
    }));

    try {
      await act(async () => { render(); });
      const button = () => document.querySelector<HTMLButtonElement>('#note-save-btn')!;
      expect(button().textContent).toContain('收藏并保存笔记');
      expect(button().disabled).toBe(false);

      await act(async () => { button().click(); });
      await act(async () => { render(); });
      expect(button().textContent).toBe('已保存');
      expect(button().disabled).toBe(true);

      // Waiting past the old 1.4s timer should keep showing Saved while content is unchanged.
      await act(async () => { vi.advanceTimersByTime(5_000); });
      expect(button().textContent).toBe('已保存');
      expect(button().disabled).toBe(true);

      // Editing the content immediately turns the button back to Save note.
      draft = 'Initial note updated';
      await act(async () => { render(); });
      expect(button().textContent).toContain('保存笔记');
      expect(button().disabled).toBe(false);

      // Reverting back to the saved content returns to Saved automatically.
      draft = 'Initial note';
      await act(async () => { render(); });
      expect(button().textContent).toBe('已保存');
      expect(button().disabled).toBe(true);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('keeps PureNotePanel button as Saved while unchanged and resets on edits', async () => {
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
      const saveBtn = () => document.querySelector<HTMLButtonElement>('.pure-note-save')!;
      expect(saveBtn().textContent).toBe('已保存');
      expect(saveBtn().disabled).toBe(true);
      const segments = document.querySelector('.pure-note-panel .popup-note-segments[role="group"]')!;
      const buttons = [...segments.querySelectorAll<HTMLButtonElement>('button')];
      const read = buttons[0]!;
      const edit = buttons[1]!;
      expect(segments.getAttribute('aria-label')).toBe('笔记模式');
      expect(buttons.map(button => button.dataset.noteMode)).toEqual(['read', 'edit']);
      expect(buttons.map(button => button.getAttribute('aria-label'))).toEqual(['阅读', '编辑']);
      expect(buttons.map(button => button.querySelector('.material-symbols-outlined')?.textContent)).toEqual(['menu_book', 'edit']);
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(edit.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('.pure-note-input')).toBeNull();
      expect(document.querySelector('.pure-note-surface .popup-note-preview')?.textContent).toBe('Hello');

      await act(async () => edit.click());
      expect(read.getAttribute('aria-pressed')).toBe('false');
      expect(edit.getAttribute('aria-pressed')).toBe('true');
      expect(document.querySelector('textarea.pure-note-input')).not.toBeNull();

      await act(async () => read.click());
      expect(read.getAttribute('aria-pressed')).toBe('true');
      expect(edit.getAttribute('aria-pressed')).toBe('false');
      expect(document.querySelector('.pure-note-input')).toBeNull();
      expect(document.querySelector('.pure-note-surface .popup-note-preview')?.textContent).toBe('Hello');
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it.each(['metaKey', 'ctrlKey'])('saves in the split note editor with %s + Enter', async modifier => {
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
      expect(document.querySelector<HTMLButtonElement>('.pure-note-save')?.disabled).toBe(true);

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
