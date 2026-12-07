import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  archiveSavedPages, changeSettings, diagnosticLimit, diagnosticRetentionMs, getSettings, listDiagnostics, logCapture,
  logDiagnostic, savePage, savePageWithNote, trashSavedPage,
} from '../src/core/db/library';
import { getLocalBookmarksBackupInfo, mergeIntoLocalBookmarksStore } from '../src/core/sync/bookmarks';
import { SettingsDiagnostics } from '../src/ui/settings-diagnostics';
import { SettingsPage } from '../src/ui/settings-page';

afterEach(async () => {
  await Promise.all([
    db.settings.clear(), db.items.clear(), db.projects.clear(), db.notes.clear(),
    db.bookmarkMap.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

async function selectInputFile(
  window: { Event: typeof Event },
  input: HTMLInputElement,
  file: { name: string; text: () => Promise<string> },
) {
  Object.defineProperty(input, 'files', {
    value: [file],
    configurable: true,
  });
  await act(async () => {
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
  });
}

describe('extension settings', () => {
  it('retains the latest diagnostic entries across concurrent writes and filters unsafe codes', async () => {
    await logCapture('server');
    expect(await listDiagnostics()).toMatchObject([{ event: 'capture', detail: 'server' }]);

    await Promise.all(Array.from({ length: diagnosticLimit }, () => logDiagnostic('shortcut-save-page', 'saved')));
    expect(await db.diagnostics.count()).toBe(diagnosticLimit);
    expect(await listDiagnostics()).not.toContainEqual(expect.objectContaining({ event: 'capture' }));

    await logDiagnostic('capture', 'https://example.org/private' as 'server');
    await db.diagnostics.add({ at: Date.now(), event: 'capture', detail: 'legacy private value' });
    expect(await db.diagnostics.count()).toBe(diagnosticLimit + 1);
    expect((await listDiagnostics()).every(entry => entry.detail === 'saved')).toBe(true);
  });

  it('exports only sanitized 7-day diagnostic data without detail viewer, reports updates, and hosts danger actions', async () => {
    const { document, window } = setupDom();
    const getSelf = vi.fn().mockResolvedValue({ installType: 'normal' });
    const requestUpdateCheck = vi.fn()
      .mockResolvedValueOnce({ status: 'no_update' })
      .mockResolvedValueOnce({ status: 'update_available', version: '0.2.0' })
      .mockResolvedValueOnce({ status: 'throttled' })
      .mockRejectedValueOnce(new Error('private local path'));
    const create = vi.fn().mockResolvedValue({});
    vi.stubGlobal('chrome', {
      management: { getSelf },
      runtime: { getManifest: () => ({ version: '0.1.27' }), requestUpdateCheck },
      tabs: { create },
    });
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsDiagnostics, { locale: 'en' })));
      const details = document.querySelector('details.settings-diagnostics')!;
      expect(details.querySelector('.settings-log-entries')).toBeNull();
      expect(details.textContent).toContain('7 days');

      const dangerButtons = [...details.querySelectorAll<HTMLButtonElement>('button.settings-danger')];
      expect(dangerButtons).toHaveLength(2);
      expect(dangerButtons.map(btn => btn.textContent)).toEqual(['Clear all pages', 'Reset extension']);
      expect(dangerButtons.every(btn => btn.disabled)).toBe(true);

      const updateButton = document.querySelector<HTMLButtonElement>('dd button')!;
      const updateStatus = document.querySelector('[role=status]')!;
      expect(updateButton.previousElementSibling?.textContent).toBe('0.1.27');
      expect(requestUpdateCheck).not.toHaveBeenCalled();
      for (const message of ['latest version', 'Version 0.2.0', 'limiting update checks', 'Could not check']) {
        await act(async () => updateButton.click());
        expect(updateStatus.textContent).toContain(message);
      }
      getSelf.mockResolvedValue({ installType: 'development' });
      await act(async () => updateButton.click());
      expect(updateStatus.textContent).toContain('updated manually');
      expect(requestUpdateCheck).toHaveBeenCalledTimes(4);
      expect(create).toHaveBeenCalledWith({ url: 'https://github.com/nodelan/DotMark/tags' });

      // Add a valid recent entry, an invalid payload entry, and an expired entry (> 7 days old).
      await logCapture('server');
      await db.diagnostics.add({ at: Date.now(), event: 'capture', detail: 'https://example.org/private' });
      await db.diagnostics.add({
        at: Date.now() - diagnosticRetentionMs - 60_000,
        event: 'capture',
        detail: 'none',
      });

      const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:log');
      const linkClick = vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const exportBtn = details.querySelector<HTMLButtonElement>('[data-testid="diagnostic-log-row"] button')!;
      await act(async () => exportBtn.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));

      const blob = createObjectURL.mock.calls[0]![0];
      if (!(blob instanceof Blob)) throw new Error('Expected a JSON Blob');
      expect(blob.type).toBe('application/json');
      const file = JSON.parse(await blob.text());
      expect(file.version).toBe('0.1.27');
      expect(file.entries[0]).toEqual({ at: expect.any(String), event: 'capture', detail: 'server' });
      expect(file.entries.some((entry: { detail: string }) => entry.detail === 'none')).toBe(false);
      expect(JSON.stringify(file)).not.toMatch(/private|example\.org/);
      expect(linkClick.mock.contexts.some(link => link instanceof window.HTMLAnchorElement && link.download?.endsWith('.json'))).toBe(true);

      // Expired diagnostic row was pruned from IndexedDB.
      const remaining = await db.diagnostics.toArray();
      expect(remaining.some(entry => entry.detail === 'none')).toBe(false);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('merges simultaneous preference changes into an existing settings record', async () => {
    await db.settings.put({ ...await getSettings(), askFolderOnSingle: true, readCleanDays: 180 });

    await Promise.all([
      changeSettings({ language: 'zh-CN' }),
      changeSettings({ theme: 'dark' }),
      changeSettings({ defaultSort: 'domain' }),
    ]);

    expect(await getSettings()).toMatchObject({
      language: 'zh-CN', theme: 'dark', defaultSort: 'domain', askFolderOnSingle: true, readCleanDays: 180,
    });
    expect(await db.settings.count()).toBe(1);
  });

  it('reflects shared preferences, current shortcut bindings and reorganized sections', async () => {
    const { document, window } = setupDom();
    const getAll = vi.fn().mockResolvedValue([{ name: 'save-current', shortcut: 'Ctrl+1' }, { name: 'save-window', shortcut: '' }]);
    const create = vi.fn().mockResolvedValue({});
    vi.stubGlobal('chrome', {
      commands: { getAll },
      permissions: { contains: vi.fn().mockResolvedValue(false), request: vi.fn().mockResolvedValue(false) },
      runtime: { getManifest: () => ({ version: '0.1.27' }) },
      tabs: { create },
    });
    const metadata = { summary: '', siteName: '', coverUrl: '', faviconUrl: '' };
    const archived = await savePage({ ...metadata, url: 'https://example.org/archived', title: 'Archived' });
    const removed = await savePage({ ...metadata, url: 'https://example.org/removed', title: 'Removed' });
    await archiveSavedPages([archived.id]);
    await trashSavedPage(removed.id);

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsPage)));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('details dd')?.textContent).toBe('1');
      });
      expect(document.querySelector('header a')?.getAttribute('href')).toBe('board.html');
      expect([...document.querySelectorAll('kbd')].slice(0, 2).map(node => node.textContent)).toEqual(['Ctrl+1', 'Unassigned']);
      expect(document.querySelectorAll('.settings-plan button:disabled')).toHaveLength(3);
      expect(document.querySelectorAll('#ai button:enabled')).toHaveLength(0);

      // Project boards section: Configure + Import/Export + Restore/Back up are enabled (5); cleanup controls are disabled;
      // Clear all / Reset moved to Diagnostics.
      const boardsSection = document.querySelector('[aria-labelledby="settings-boards"]')!;
      expect(boardsSection.querySelector('h2')?.textContent).toBe('Project boards');
      expect(boardsSection.querySelectorAll(':is(button, select, input:not([type="file"])):enabled')).toHaveLength(5);
      expect(boardsSection.querySelectorAll('.settings-danger')).toHaveLength(0);
      expect(document.querySelectorAll('details.settings-diagnostics .settings-danger:disabled')).toHaveLength(2);

      await act(async () => document.querySelector<HTMLButtonElement>('[aria-labelledby="settings-shortcuts"] button')!.click());
      expect(create).toHaveBeenCalledWith({ url: 'chrome://extensions/shortcuts' });

      getAll.mockResolvedValue([{ name: 'save-current', shortcut: 'Alt+2' }]);
      await act(async () => window.dispatchEvent(new window.Event('focus')));
      expect(document.querySelector('kbd')?.textContent).toBe('Alt+2');

      const appearance = document.querySelector('[aria-labelledby="settings-appearance"]')!;
      const choose = async (value: string) => {
        await act(async () => appearance.querySelector<HTMLButtonElement>(`button[value="${value}"]`)!.click());
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(appearance.querySelector(`button[value="${value}"]`)?.getAttribute('aria-pressed')).toBe('true');
        });
      };
      await choose('zh-CN');
      await choose('dark');
      await choose('domain');
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.documentElement.lang).toBe('zh-CN');
      });
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(document.querySelector('h1')?.textContent).toBe('设置');
      expect(document.querySelector('#settings-boards')?.textContent).toBe('项目看板');
      expect(await getSettings()).toMatchObject({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders symmetric Collection and Project boards cards with confirmation modals and fixed Obsidian open URI', async () => {
    const { document, window } = setupDom();
    const mockTree = [{
      id: '0',
      title: '',
      syncing: false,
      children: [
        { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] },
        { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] },
      ],
    }];
    vi.stubGlobal('chrome', {
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      permissions: { contains: vi.fn().mockResolvedValue(true), request: vi.fn().mockResolvedValue(true) },
      bookmarks: { getTree: vi.fn().mockResolvedValue(mockTree) },
      runtime: { getManifest: () => ({ version: '0.1.27' }) },
      tabs: { create: vi.fn().mockResolvedValue({}) },
    });
    const metadata = { summary: 'Test summary', siteName: 'example.org', coverUrl: '', faviconUrl: '' };
    await savePageWithNote(
      { ...metadata, url: 'https://example.org/one', title: 'Page One' },
      { handwrittenMd: 'My board note', displayMode: 'text' },
    );
    await mergeIntoLocalBookmarksStore([
      { title: 'My Local Bookmark', url: 'https://bookmarks.example.org/item', folderPath: ['Daily'] },
    ]);
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:transfer');
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsPage)));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[data-testid="transfer-bookmarks"]')).not.toBeNull();
      });

      // 1. Collection section structure: Bookmark sync + Favorites import/export + Favorites backup (no Project boards transfer)
      const collectionSection = document.querySelector('[aria-labelledby="settings-collection"]')!;
      expect(collectionSection.querySelector('[data-testid="bookmark-sync-card"] h3')?.textContent).toContain('Bookmark sync');
      expect(collectionSection.querySelector('[data-testid="transfer-bookmarks"] h3')?.textContent).toContain('Favorites import / export');
      expect(collectionSection.querySelector('[data-testid="backup-bookmarks"] h3')?.textContent).toContain('Favorites backup');
      expect(collectionSection.querySelector('[data-testid="transfer-boards"]')).toBeNull();
      expect(collectionSection.textContent).toContain('Local backup file: 1 bookmarks');
      expect(collectionSection.textContent).toContain('Bookmarks Bar · Other Bookmarks');

      // Favorites Export: opens SettingsConfirmModal first; Cancel aborts with zero download; Confirm downloads and shows feedback.
      const bookmarksTransfer = collectionSection.querySelector('[data-testid="transfer-bookmarks"]')!;
      const exportBookmarksBtn = [...bookmarksTransfer.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Export')!;

      await act(async () => exportBookmarksBtn.click());
      let confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog).not.toBeNull();
      expect(confirmDialog.textContent).toContain('Confirm favorites export');
      expect(confirmDialog.textContent).toContain('default download settings');
      const closeIconBtn = confirmDialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      expect(closeIconBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');
      expect(createObjectURL).not.toHaveBeenCalled();

      // Cancel aborts download.
      const cancelBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')][0]!;
      await act(async () => cancelBtn.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(createObjectURL).not.toHaveBeenCalled();

      // Confirm executes export & download.
      await act(async () => exportBookmarksBtn.click());
      confirmDialog = document.querySelector('[role="dialog"]')!;
      const confirmExportBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')][1]!;
      await act(async () => confirmExportBtn.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(bookmarksTransfer.textContent).toContain('Exported 1 favorite bookmarks to HTML');

      // Favorites Import: invalid HTML shows error immediately without opening modal.
      const htmlInput = bookmarksTransfer.querySelector<HTMLInputElement>('input[type="file"]')!;
      await selectInputFile(window, htmlInput, {
        name: 'broken.html',
        text: async () => '<html><body>not bookmarks</body></html>',
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(bookmarksTransfer.textContent).toContain('Could not read bookmarks from this HTML file');
      expect((await getLocalBookmarksBackupInfo()).count).toBe(1);

      // Favorites Import: valid HTML opens confirm modal with parsed counts without touching DB; Cancel preserves DB; Confirm imports.
      const sampleBookmarksHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
        <DL><p>
          <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">Bookmarks Bar</H3>
          <DL><p>
            <DT><H3>Design</H3>
            <DL><p>
              <DT><A HREF="https://design.example.org/a">Design A</A>
              <DT><A HREF="https://design.example.org/b">Design B</A>
            </DL><p>
          </DL><p>
        </DL><p>`;
      await selectInputFile(window, htmlInput, {
        name: 'favorites-export.html',
        text: async () => sampleBookmarksHtml,
      });
      confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog).not.toBeNull();
      expect(confirmDialog.textContent).toContain('favorites-export.html');
      expect(confirmDialog.textContent).toContain('2 bookmarks');
      expect(confirmDialog.textContent).toContain('1 folder');
      // Still 1 in DB prior to confirmation.
      expect((await getLocalBookmarksBackupInfo()).count).toBe(1);

      // Cancel leaves DB untouched.
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[0]!.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect((await getLocalBookmarksBackupInfo()).count).toBe(1);

      // Select again and Confirm -> imports into local bookmarks store.
      await selectInputFile(window, htmlInput, {
        name: 'favorites-export.html',
        text: async () => sampleBookmarksHtml,
      });
      confirmDialog = document.querySelector('[role="dialog"]')!;
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await vi.waitFor(async () => {
        await act(async () => {});
        expect((await getLocalBookmarksBackupInfo()).count).toBe(3);
        expect(bookmarksTransfer.textContent).toContain('+2 new');
      });

      // Favorites Backup: clicking Back up opens confirm modal with backup filename before downloading.
      const bookmarksBackup = collectionSection.querySelector('[data-testid="backup-bookmarks"]')!;
      const backupBookmarksBtn = [...bookmarksBackup.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Back up')!;
      await act(async () => backupBookmarksBtn.click());
      confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog.textContent).toContain('Confirm favorites backup');
      expect(confirmDialog.textContent).toContain('dotmark-bookmarks-backup-');
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(2));
      expect(bookmarksBackup.textContent).toContain('Backed up 3 favorite bookmarks to HTML');

      // Preview bookmark sync diff -> close button MUST be a circular X icon button.
      const syncCard = collectionSection.querySelector('[data-testid="bookmark-sync-card"]')!;
      const previewBtn = [...syncCard.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Preview changes')!;
      await act(async () => previewBtn.click());
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(syncCard.querySelector('.settings-diff-panel')).not.toBeNull();
      });
      const diffCloseBtn = syncCard.querySelector<HTMLButtonElement>('.settings-diff-panel button.settings-icon-button')!;
      expect(diffCloseBtn.getAttribute('aria-label')).toBe('Close');
      expect(diffCloseBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');
      await act(async () => diffCloseBtn.click());
      expect(syncCard.querySelector('.settings-diff-panel')).toBeNull();

      // 2. Project boards section structure: Project board sync + Import/Export + Backup + Archive/Read cleanup.
      const boardsSection = document.querySelector('[aria-labelledby="settings-boards"]')!;
      expect(boardsSection.querySelector('h2')?.textContent).toBe('Project boards');
      expect(boardsSection.querySelector('[data-testid="board-sync-card"] h3')?.textContent).toContain('Project board sync');
      expect(boardsSection.querySelector('[data-testid="transfer-boards"] h3')?.textContent).toContain('Project board import / export');
      expect(boardsSection.querySelector('[data-testid="backup-boards"] h3')?.textContent).toContain('Project board backup');
      expect(boardsSection.textContent).toContain('Archive cleanup');
      expect(boardsSection.textContent).toContain('Read-page cleanup');
      expect(boardsSection.querySelector('[data-testid="backup-bookmarks"]')).toBeNull();
      expect(boardsSection.querySelector('.settings-danger')).toBeNull();

      // Project boards Export & Backup require confirmation modal before download.
      const boardsTransfer = boardsSection.querySelector('[data-testid="transfer-boards"]')!;
      const exportBoardsBtn = [...boardsTransfer.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Export')!;
      await act(async () => exportBoardsBtn.click());
      confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog.textContent).toContain('Confirm project board export');
      expect(confirmDialog.textContent).toContain('.dotmark.json');
      expect(createObjectURL).toHaveBeenCalledTimes(2);
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(3));
      expect(boardsTransfer.textContent).toContain('Exported 1 pages, 0 projects and 1 notes');

      const boardsBackup = boardsSection.querySelector('[data-testid="backup-boards"]')!;
      const backupBoardsBtn = [...boardsBackup.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Back up')!;
      await act(async () => backupBoardsBtn.click());
      confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog.textContent).toContain('Confirm project board backup');
      expect(confirmDialog.textContent).toContain('dotmark-boards-backup-');
      expect(createObjectURL).toHaveBeenCalledTimes(3);
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(4));
      expect(boardsBackup.textContent).toContain('Backed up 1 pages, 0 projects, 1 notes and local preferences');

      // Project boards Import: invalid JSON shows error immediately without opening modal.
      const boardsJsonInput = boardsTransfer.querySelector<HTMLInputElement>('input[type="file"]')!;
      await selectInputFile(window, boardsJsonInput, {
        name: 'broken.dotmark.json',
        text: async () => '{not-json',
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(boardsTransfer.textContent).toContain('Invalid DotMark project board file');
      expect(await db.items.count()).toBe(1);

      // Project boards Import: previews JSON counts in memory without writing to DB until confirmed.
      const sampleBoardJson = JSON.stringify({
        format: 'dotmark-export',
        version: 2,
        exportedAt: '2026-12-08T00:00:00.000Z',
        projects: [{ id: 'p-new', name: 'Research' }],
        items: [{ id: 'i-new', url: 'https://example.org/two', title: 'Page Two', projectId: 'p-new' }],
        notes: [{ id: 'n-new', itemId: 'i-new', handwrittenMd: 'Imported note', displayMode: 'text' }],
      });
      await selectInputFile(window, boardsJsonInput, {
        name: 'boards-import.dotmark.json',
        text: async () => sampleBoardJson,
      });
      confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog.textContent).toContain('boards-import.dotmark.json');
      expect(confirmDialog.textContent).toContain('1 project board, 1 page and 1 note');
      expect(await db.items.count()).toBe(1);
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(await db.items.count()).toBe(2);
        expect(boardsTransfer.textContent).toContain('+1 new');
      });
      expect(await db.projects.count()).toBe(1);

      // 3. Open Sync methods modal -> Obsidian URI MUST use obsidian://open? with DotMark%2FIndex.md (NOT obsidian://new).
      const configureBtn = [...boardsSection.querySelectorAll<HTMLButtonElement>('[data-testid="board-sync-card"] button')]
        .find(btn => btn.textContent === 'Configure')!;
      await act(async () => configureBtn.click());
      const syncDialog = document.querySelector('[aria-labelledby="sync-methods-modal-title"]')!;
      expect(syncDialog.textContent).toContain('Project board sync');
      expect(syncDialog.textContent).toContain('Associated notes are exported inside <!-- dotmark:start/end -->');

      const obsidianLink = [...syncDialog.querySelectorAll<HTMLAnchorElement>('a')]
        .find(link => link.textContent === 'Open via Obsidian URI')!;
      expect(obsidianLink).not.toBeNull();
      expect(obsidianLink.getAttribute('href')).toBe('obsidian://open?file=DotMark%2FIndex.md');
      expect(obsidianLink.getAttribute('href')).not.toContain('obsidian://new');

      const syncCloseBtn = syncDialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      expect(syncCloseBtn.getAttribute('aria-label')).toBe('Close');
      expect(syncCloseBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');

      const gitTab = [...syncDialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Git')!;
      await act(async () => gitTab.click());
      expect(syncDialog.textContent).toContain('Phase 2+');

      const obsidianTab = [...syncDialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Obsidian')!;
      await act(async () => obsidianTab.click());
      const zipBtn = [...syncDialog.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Download .zip')!;
      await act(async () => zipBtn.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(5));
      expect(syncDialog.textContent).toContain('.zip');

      await act(async () => syncCloseBtn.click());
      expect(document.querySelector('[aria-labelledby="sync-methods-modal-title"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
