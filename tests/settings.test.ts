import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  archiveSavedPages, changeSettings, diagnosticLimit, getSettings, listDiagnostics, logCapture, logDiagnostic,
  savePage, savePageWithNote, trashSavedPage,
} from '../src/core/db/library';
import { mergeIntoLocalBookmarksStore } from '../src/core/sync/bookmarks';
import { SettingsPage } from '../src/ui/settings-page';
import { SettingsDiagnostics } from '../src/ui/settings-diagnostics';

afterEach(async () => {
  await Promise.all([
    db.settings.clear(), db.items.clear(), db.projects.clear(), db.notes.clear(),
    db.bookmarkMap.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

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

  it('exports only sanitized diagnostic data and reports browser update outcomes', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const getSelf = vi.fn().mockResolvedValue({ installType: 'normal' });
    const requestUpdateCheck = vi.fn()
      .mockResolvedValueOnce({ status: 'no_update' })
      .mockResolvedValueOnce({ status: 'update_available', version: '0.2.0' })
      .mockResolvedValueOnce({ status: 'throttled' })
      .mockRejectedValueOnce(new Error('private local path'));
    const create = vi.fn().mockResolvedValue({});
    vi.stubGlobal('chrome', {
      management: { getSelf },
      runtime: { getManifest: () => ({ version: '0.1.23' }), requestUpdateCheck },
      tabs: { create },
    });
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsDiagnostics, { locale: 'en' })));
      const updateButton = document.querySelector<HTMLButtonElement>('dd button')!;
      const updateStatus = document.querySelector('[role=status]')!;
      expect(updateButton.previousElementSibling?.textContent).toBe('0.1.23');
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

      await logCapture('server');
      await db.diagnostics.add({ at: Date.now(), event: 'capture', detail: 'https://example.org/private' });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('.settings-log-entries')?.textContent).toContain('capture · server');
      });
      const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:log');
      const linkClick = vi.spyOn(window.HTMLElement.prototype, 'click');
      await act(async () => document.querySelector<HTMLButtonElement>('.settings-log button')!.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      const blob = createObjectURL.mock.calls[0]![0];
      if (!(blob instanceof Blob)) throw new Error('Expected a JSON Blob');
      expect(blob.type).toBe('application/json');
      const file = JSON.parse(await blob.text());
      expect(file.version).toBe('0.1.23');
      expect(file.entries[0]).toEqual({ at: expect.any(String), event: 'capture', detail: 'server' });
      expect(JSON.stringify(file)).not.toMatch(/private|example\.org/);
      expect(linkClick.mock.contexts.some(link => link instanceof window.HTMLAnchorElement && link.download?.endsWith('.json'))).toBe(true);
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

  it('reflects shared preferences, current shortcut bindings and collection diagnostics', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const getAll = vi.fn().mockResolvedValue([{ name: 'save-current', shortcut: 'Ctrl+1' }, { name: 'save-window', shortcut: '' }]);
    const create = vi.fn().mockResolvedValue({});
    vi.stubGlobal('chrome', {
      commands: { getAll },
      permissions: { contains: vi.fn().mockResolvedValue(false), request: vi.fn().mockResolvedValue(false) },
      runtime: { getManifest: () => ({ version: '0.1.24' }) },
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
      // Sync methods Configure + independent Backup Restore/Back up for Boards & Bookmarks are enabled; cleanup/clearAll/reset remain disabled.
      expect(document.querySelectorAll('[aria-labelledby="settings-data"] :is(button, select, input:not([type="file"])):enabled')).toHaveLength(5);
      expect(document.querySelectorAll('[aria-labelledby="settings-data"] .settings-danger:disabled')).toHaveLength(2);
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
      expect(await getSettings()).toMatchObject({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('shows 2 domain import/export items, independent backups, and X icon close buttons across settings modals and panels', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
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
      runtime: { getManifest: () => ({ version: '0.1.24' }) },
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
        expect(document.querySelector('[data-testid="transfer-card"]')).not.toBeNull();
      });

      // Collection -> Import / Export has 2 domain items (Browser bookmarks HTML + Project boards with notes), no "DotMark JSON" header.
      const transferCard = document.querySelector('[data-testid="transfer-card"]')!;
      const bookmarksTransfer = transferCard.querySelector('[data-testid="transfer-bookmarks"]')!;
      const boardsTransfer = transferCard.querySelector('[data-testid="transfer-boards"]')!;
      expect(bookmarksTransfer.querySelector('h4')?.textContent).toBe('Browser bookmarks');
      expect(bookmarksTransfer.textContent).not.toContain('JSON');
      expect([...bookmarksTransfer.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Import', 'Export']);
      expect(boardsTransfer.querySelector('h4')?.textContent).toBe('Project boards');
      expect([...boardsTransfer.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Import', 'Export']);

      // Export Project boards (.dotmark.json with notes)
      const exportBoardsBtn = [...boardsTransfer.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Export')!;
      await act(async () => exportBoardsBtn.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      expect(transferCard.textContent).toContain('Exported 1 pages, 0 projects and 1 notes');

      // Export Browser bookmarks (HTML from local bookmark store)
      const exportBookmarksBtn = [...bookmarksTransfer.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Export')!;
      await act(async () => exportBookmarksBtn.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(2));
      expect(transferCard.textContent).toContain('Exported 1 browser bookmarks to HTML');

      // Preview bookmark sync diff -> close button MUST be an X icon button, not text "Close".
      const syncCard = document.querySelector('[data-testid="bookmark-sync-card"]')!;
      const previewBtn = [...syncCard.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Preview changes')!;
      await act(async () => previewBtn.click());
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(syncCard.querySelector('.settings-diff-panel')).not.toBeNull();
      });
      const diffCloseBtn = syncCard.querySelector<HTMLButtonElement>('.settings-diff-panel button.settings-icon-button')!;
      expect(diffCloseBtn).not.toBeNull();
      expect(diffCloseBtn.getAttribute('aria-label')).toBe('Close');
      expect(diffCloseBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');
      expect(diffCloseBtn.textContent).not.toContain('Close');
      await act(async () => diffCloseBtn.click());
      expect(syncCard.querySelector('.settings-diff-panel')).toBeNull();

      // Target folder modal -> close button MUST be an X icon button.
      const folderBtn = [...syncCard.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Folder')!;
      await act(async () => folderBtn.click());
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector('[aria-labelledby="bookmark-folder-modal-title"]')).not.toBeNull();
      });
      const folderDialog = document.querySelector('[aria-labelledby="bookmark-folder-modal-title"]')!;
      const folderCloseBtn = folderDialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      expect(folderCloseBtn).not.toBeNull();
      expect(folderCloseBtn.getAttribute('aria-label')).toBe('Close');
      expect(folderCloseBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');
      await act(async () => folderCloseBtn.click());
      expect(document.querySelector('[aria-labelledby="bookmark-folder-modal-title"]')).toBeNull();

      // Data Management -> Backup has 2 independent backup cards.
      const dataSection = document.querySelector('[aria-labelledby="settings-data"]')!;
      expect(dataSection.querySelector('[data-testid="backup-boards"]')).not.toBeNull();
      expect(dataSection.querySelector('[data-testid="backup-bookmarks"]')).not.toBeNull();

      // Open Sync methods modal -> close button MUST be an X icon button; Obsidian privacy note mentions exported notes.
      const configureBtn = [...dataSection.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Configure')!;
      await act(async () => configureBtn.click());
      const dialog = document.querySelector('[aria-labelledby="sync-methods-modal-title"]')!;
      expect(dialog.textContent).toContain('Sync methods');
      expect(dialog.textContent).toContain('Associated notes are exported inside <!-- dotmark:start/end -->');
      const syncCloseBtn = dialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      expect(syncCloseBtn).not.toBeNull();
      expect(syncCloseBtn.getAttribute('aria-label')).toBe('Close');
      expect(syncCloseBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');

      const gitTab = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Git')!;
      await act(async () => gitTab.click());
      expect(dialog.textContent).toContain('Phase 2+');

      const obsidianTab = [...dialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Obsidian')!;
      await act(async () => obsidianTab.click());
      const zipBtn = [...dialog.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Download .zip')!;
      await act(async () => zipBtn.click());
      await vi.waitFor(() => expect(createObjectURL).toHaveBeenCalledTimes(3));
      expect(dialog.textContent).toContain('.zip');

      await act(async () => syncCloseBtn.click());
      expect(document.querySelector('[aria-labelledby="sync-methods-modal-title"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
