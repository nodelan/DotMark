import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { createProject, savePageWithNote } from '../src/core/db/library';
import type { BrowserBookmarkItem } from '../src/ui/browser-bookmarks';
import { loadLibraryBase, toBookmarkTrashInput, updateBrowserBookmark } from '../src/ui/library-hooks';
import { messages } from '../src/ui/messages';
import { mergeConflictNoteDraft, NoteConflictBanner } from '../src/ui/note-conflict-banner';
import { SettingsBackupCard } from '../src/ui/settings-backup-card';
import { SettingsModalShell } from '../src/ui/settings-confirm-modal';

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.items.clear(),
    db.projects.clear(),
    db.notes.clear(),
    db.localSecrets.clear(),
    db.localHandles.clear(),
    db.settings.clear(),
  ]);
});

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

describe('note conflict banner helpers', () => {
  it('merges non-empty and empty drafts with manual separator semantics', () => {
    expect(mergeConflictNoteDraft('Local note   \n', 'Remote note')).toBe('Local note\n\n---\n\nRemote note');
    expect(mergeConflictNoteDraft('   ', 'Remote note')).toBe('Remote note');
  });

  it('renders conflict banner, supports compact mode, and triggers append/dismiss handlers', async () => {
    const { document } = setupDom();
    const onResolve = vi.fn().mockResolvedValue(undefined);
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(NoteConflictBanner, {
        conflictCopy: '',
        messages: messages.en,
        busy: false,
        onResolve,
      })));
      expect(document.querySelector('[data-testid="note-conflict-banner"]')).toBeNull();

      await act(async () => root.render(createElement(NoteConflictBanner, {
        conflictCopy: 'Remote draft line',
        messages: messages.en,
        compact: true,
        busy: false,
        onResolve,
      })));
      const banner = document.querySelector<HTMLElement>('[data-testid="note-conflict-banner"]')!;
      expect(banner.className).toContain('is-compact');
      expect(banner.querySelector('.note-conflict-body')?.textContent).toBe('Remote draft line');

      const buttons = [...banner.querySelectorAll<HTMLButtonElement>('button')];
      expect(buttons).toHaveLength(2);
      await act(async () => buttons[0]!.click());
      await act(async () => buttons[1]!.click());
      expect(onResolve).toHaveBeenNthCalledWith(1, true);
      expect(onResolve).toHaveBeenNthCalledWith(2, false);

      await act(async () => root.render(createElement(NoteConflictBanner, {
        conflictCopy: 'Remote draft line',
        messages: messages.en,
        busy: true,
        onResolve,
      })));
      const disabledButtons = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="note-conflict-banner"] button')];
      expect(disabledButtons.every(button => button.disabled)).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('shared UI library hooks & bookmark helpers', () => {
  it('loads active projects, active notes indexed by itemId, and aiConfigured boolean only', async () => {
    const project = await createProject('Alpha');
    const saved = await savePageWithNote(
      {
        url: 'https://example.com/article',
        title: 'Article',
        summary: 'Summary',
        siteName: 'Example',
        coverUrl: '',
        faviconUrl: '',
      },
      { handwrittenMd: 'Hello', displayMode: 'text' },
      project.id,
    );
    await db.notes.put({
      ...saved.note,
      id: 'deleted-note',
      itemId: 'other-item',
      deletedAt: Date.now(),
    });
    await db.localSecrets.put({
      id: 'ai',
      provider: 'openai',
      apiKey: 'sk-secret',
      baseUrl: 'https://api.example.com',
      model: 'gpt-test',
    });

    const base = await loadLibraryBase();
    expect(base.projects.map(entry => entry.id)).toEqual([project.id]);
    expect(base.notes.size).toBe(1);
    expect(base.notes.get(saved.item.id)?.handwrittenMd).toBe('Hello');
    expect(base.aiConfigured).toBe(true);
    expect(base.boardGroups).toEqual([]);
    expect(Object.keys(base).sort()).toEqual(['aiConfigured', 'boardGroups', 'notes', 'projects']);
  });

  it('updates browser bookmark and only moves when parentId changes', async () => {
    const update = vi.fn().mockResolvedValue(undefined);
    const move = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', { bookmarks: { update, move } });

    const bookmark: BrowserBookmarkItem = {
      id: 'bm-1',
      parentId: 'folder-a',
      parentTitle: 'Folder A',
      index: 2,
      title: 'Old',
      url: 'https://example.com/old',
      domain: 'example.com',
      added: 123456,
      writable: true,
    };

    await updateBrowserBookmark(bookmark, { title: 'New', url: 'https://example.com/new', parentId: 'folder-a' });
    expect(update).toHaveBeenCalledWith('bm-1', { title: 'New', url: 'https://example.com/new' });
    expect(move).not.toHaveBeenCalled();

    await updateBrowserBookmark(bookmark, { title: 'Moved', url: 'https://example.com/new', parentId: 'folder-b' });
    expect(move).toHaveBeenCalledWith('bm-1', { parentId: 'folder-b' });

    expect(toBookmarkTrashInput(bookmark)).toEqual({
      id: 'bm-1',
      parentId: 'folder-a',
      parentTitle: 'Folder A',
      index: 2,
      title: 'Old',
      url: 'https://example.com/old',
      dateAdded: 123456,
    });
  });
});

describe('SettingsBackupCard and SettingsModalShell', () => {
  it('runs confirmed backup flow and toggles external busy state cleanly', async () => {
    const { document } = setupDom();
    const busyStates: boolean[] = [];
    const runBackup = vi.fn().mockResolvedValue('Exported 2 items');
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsBackupCard<{ count: number }>, {
        locale: 'en',
        testId: 'backup-test',
        icon: 'bookmark',
        title: 'Backup',
        description: 'Export or restore.',
        accept: '.json',
        inputLabel: 'Select backup file',
        onBusyChange: value => busyStates.push(value),
        backup: {
          filename: () => 'sample.json',
          title: 'Confirm export',
          description: 'Export now?',
          run: runBackup,
        },
        restore: {
          parse: () => ({ count: 1 }),
          title: 'Confirm restore',
          description: 'Restore now?',
          details: preview => [`${preview.count} item`],
          run: async () => 'Restored',
          error: () => 'Bad file',
        },
      })));

      const buttons = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="backup-test"] button')];
      expect(buttons).toHaveLength(2);
      await act(async () => buttons[1]!.click());
      expect(busyStates).toEqual([true]);

      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      const confirmButton = dialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!;
      await act(async () => confirmButton.click());

      expect(runBackup).toHaveBeenCalledWith('sample.json');
      expect(busyStates).toEqual([true, false]);
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.querySelector('[data-testid="backup-test"] .settings-feedback')?.textContent).toBe('Exported 2 items');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('skips Escape dismissal when SettingsModalShell has escapeDisabled=true', async () => {
    const { document, window } = setupDom();
    const onClose = vi.fn();
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(SettingsModalShell, {
        open: true,
        title: 'Outer modal',
        titleId: 'outer-title',
        closeLabel: 'Close',
        escapeDisabled: true,
        onClose,
        children: createElement('p', null, 'Body'),
      })));

      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
