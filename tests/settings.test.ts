import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAiHealth, recordAiHealthFailure, recordAiHealthSuccess } from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  archiveSavedPages, changeSettings, createProject, diagnosticLimit, diagnosticRetentionMs, getAiSecret, getItemNote,
  getSettings, listDiagnostics, logCapture, logDiagnostic, readCleanupAlarm, saveAiSecret, savePage, savePageWithNote,
  setSavedPageReadState, trashCleanupAlarm, trashSavedPage, updateSavedPage,
} from '../src/core/db/library';
import {
  getLocalBookmarksBackupInfo, getPreSyncSafetyBackup, mergeIntoLocalBookmarksStore,
} from '../src/core/sync/bookmarks';
import {
  CHROME_STORE_EXTENSION_ID, CHROME_WEB_STORE_URL, EDGE_ADDONS_STORE_URL,
  EDGE_STORE_EXTENSION_ID, recordStoreUpdateAvailable,
} from '../src/core/update';
import background from '../src/entrypoints/background';
import { SettingsAi } from '../src/ui/settings-ai';
import { SettingsCollection } from '../src/ui/settings-collection';
import { SettingsDiagnostics } from '../src/ui/settings-diagnostics';
import { SettingsPage } from '../src/ui/settings-page';

afterEach(async () => {
  await Promise.all([
    db.settings.clear(), db.items.clear(), db.projects.clear(), db.notes.clear(),
    db.bookmarkMap.clear(), db.localHandles.clear(), db.localSecrets.clear(), db.diagnostics.clear(),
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

async function flushAct(ticks = 2): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });
}

async function waitForAct<T>(assertion: () => T | Promise<T>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      let result!: T;
      await act(async () => {
        result = await assertion();
      });
      return result;
    } catch (err) {
      lastError = err;
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
      });
    }
  }
  throw lastError;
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
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

async function setInputValue(
  window: { Event: typeof Event },
  input: HTMLInputElement,
  value: string,
) {
  input.value = value;
  const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (input as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement; target: HTMLInputElement }) => void }>)[propsKey]
    : undefined;
  await act(async () => {
    if (props?.onChange) props.onChange({ currentTarget: input, target: input });
    else input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

async function chooseDropdownOption(
  container: Element,
  value: string,
  attr = 'data-option-value',
) {
  const trigger = container.querySelector<HTMLButtonElement>('.settings-select-trigger')!;
  await act(async () => trigger.click());
  const option = container.querySelector<HTMLButtonElement>(`[role="option"][${attr}="${value}"]`)!;
  await act(async () => option.click());
}

async function toggleSwitch(
  window: { Event: typeof Event },
  input: HTMLInputElement,
) {
  input.checked = !input.checked;
  await act(async () => {
    input.dispatchEvent(new window.Event('click', { bubbles: true }));
  });
}

describe('extension settings', () => {
  it('manages bookmark metadata access in Favorites and follows browser permission changes', async () => {
    const { document, window } = setupDom();
    const webPermission = { origins: ['http://*/*', 'https://*/*'] };
    let granted = false;
    const contains = vi.fn(async (permission: chrome.permissions.Permissions) => Boolean(permission.origins && granted));
    const request = vi.fn(async () => { granted = true; return true; });
    const remove = vi.fn(async () => { granted = false; return true; });
    const onAdded = { addListener: vi.fn<(listener: () => void) => void>(), removeListener: vi.fn() };
    const onRemoved = { addListener: vi.fn<(listener: () => void) => void>(), removeListener: vi.fn() };
    vi.stubGlobal('chrome', { permissions: { contains, request, remove, onAdded, onRemoved } });
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsCollection, { locale: 'zh-CN' })));
      const card = document.querySelector('[aria-labelledby="settings-collection"] [data-testid="bookmark-auto-fetch-card"]')!;
      const input = card.querySelector<HTMLInputElement>('.settings-switch[role="switch"]')!;
      const status = card.querySelector('.settings-status')!;
      const feedback = () => card.querySelector('.settings-feedback[role="status"]')?.textContent;
      expect(card.previousElementSibling?.getAttribute('data-testid')).toBe('backup-bookmarks');
      expect(card.nextElementSibling?.classList.contains('settings-hint')).toBe(true);
      expect(input.getAttribute('aria-label')).toBe('自动补抓封面与摘要');
      expect(contains).toHaveBeenCalledWith(webPermission);
      expect(input.checked).toBe(false);
      expect(status.textContent).toBe('未开启');
      expect(status.getAttribute('data-active')).toBeNull();

      const enable = toggleSwitch(window, input);
      expect(request).toHaveBeenCalledExactlyOnceWith(webPermission);
      await enable;
      expect(input.checked).toBe(true);
      expect(status.textContent).toBe('已开启');
      expect(status.getAttribute('data-active')).toBe('true');
      expect(feedback()).toBe('已开启自动补抓。');

      await toggleSwitch(window, input);
      expect(remove).toHaveBeenCalledExactlyOnceWith(webPermission);
      expect(input.checked).toBe(false);
      expect(status.textContent).toBe('未开启');
      expect(status.getAttribute('data-active')).toBeNull();
      expect(feedback()).toBe('已关闭自动补抓。');

      await act(async () => {
        granted = true;
        onAdded.addListener.mock.calls[0]![0]();
      });
      expect(input.checked).toBe(true);
      expect(status.textContent).toBe('已开启');
      expect(status.getAttribute('data-active')).toBe('true');
      expect(feedback()).toBeUndefined();

      await act(async () => {
        granted = false;
        onRemoved.addListener.mock.calls[0]![0]();
      });
      expect(input.checked).toBe(false);
      expect(status.textContent).toBe('未开启');
      expect(status.getAttribute('data-active')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
    expect(onAdded.removeListener).toHaveBeenCalledWith(onAdded.addListener.mock.calls[0]![0]);
    expect(onRemoved.removeListener).toHaveBeenCalledWith(onRemoved.addListener.mock.calls[0]![0]);
  });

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

  it('exports only sanitized 7-day diagnostic data without detail viewer, reports Chrome Web Store updates, and hosts danger actions', async () => {
    const { document, window } = setupDom();
    const getSelf = vi.fn().mockResolvedValue({ installType: 'normal' });
    const crxXml = (ver: string) => `<?xml version="1.0" encoding="UTF-8"?><gupdate><app appid="${CHROME_STORE_EXTENSION_ID}" status="ok"><updatecheck status="ok" version="${ver}"/></app></gupdate>`;
    const fetchStub = vi.fn()
      .mockResolvedValueOnce(new Response(crxXml('1.4.3.0'), { status: 200 }))
      .mockResolvedValueOnce(new Response(crxXml('1.5.0.0'), { status: 200 }))
      .mockResolvedValueOnce(new Response(crxXml('1.4.0.0'), { status: 200 }))
      .mockRejectedValueOnce(new Error('private local path'));
    vi.stubGlobal('fetch', fetchStub);
    vi.stubGlobal('chrome', {
      management: { getSelf },
      runtime: { id: CHROME_STORE_EXTENSION_ID, getManifest: () => ({ version: '1.4.3' }) },
    });
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsDiagnostics, { locale: 'en' })));
      const diagnostics = document.querySelector('section.settings-diagnostics')!;
      expect(document.querySelector('details.settings-diagnostics')).toBeNull();
      expect(diagnostics.querySelector('.settings-log-entries')).toBeNull();
      expect(diagnostics.querySelector('[data-testid="update-channel-row"]')).toBeNull();
      expect(diagnostics.textContent).toContain('7-day');

      const dangerButtons = [...diagnostics.querySelectorAll<HTMLButtonElement>('button.settings-danger')];
      expect(dangerButtons).toHaveLength(0);
      expect(diagnostics.querySelector('[data-testid="version-migration-hint"]')).toBeNull();

      const versionRow = diagnostics.querySelector('[data-testid="version-row"]')!;
      const versionTerm = versionRow.querySelector('dt')!;
      expect(versionTerm.querySelector('[data-testid="version-number"]')?.textContent).toBe('1.4.3');
      expect(versionTerm.querySelector('[data-testid="version-channel-label"]')?.textContent).toBe('Chrome Web Store edition');
      const updateButton = versionRow.querySelector<HTMLButtonElement>('dd button')!;
      const updateStatus = versionTerm.querySelector('[role="status"]')!;
      expect(updateStatus).not.toBeNull();
      expect(fetchStub).not.toHaveBeenCalled();
      const checks: Array<{ message: string; linkHref?: string }> = [
        { message: 'Up to date with Chrome Web Store (v1.4.3).' },
        { message: 'Update available on Chrome Web Store: v1.4.3 → v1.5.0.', linkHref: CHROME_WEB_STORE_URL },
        { message: 'Ahead of Chrome Web Store (v1.4.3 > v1.4.0).' },
        { message: 'Update check failed' },
      ];
      for (const { message, linkHref } of checks) {
        await act(async () => updateButton.click());
        await waitForAct(() => {
          expect(updateStatus.textContent).toContain(message);
        });
        const link = diagnostics.querySelector<HTMLAnchorElement>('[data-testid="store-update-link"]');
        if (linkHref) expect(link?.getAttribute('href')).toBe(linkHref);
        else expect(link).toBeNull();
      }
      expect(fetchStub).toHaveBeenCalledTimes(4);

      // Add a valid recent entry, an invalid payload entry, and an expired entry (> 7 days old).
      await act(async () => {
        await logCapture('server');
        await db.diagnostics.add({ at: Date.now(), event: 'capture', detail: 'https://example.org/private' });
        await db.diagnostics.add({
          at: Date.now() - diagnosticRetentionMs - 60_000,
          event: 'capture',
          detail: 'none',
        });
      });

      const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:log');
      const linkClick = vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      const exportBtn = diagnostics.querySelector<HTMLButtonElement>('[data-testid="diagnostic-log-row"] button')!;
      await act(async () => exportBtn.click());
      await waitForAct(() => expect(createObjectURL).toHaveBeenCalledTimes(1));
      await flushAct();

      const blob = createObjectURL.mock.calls[0]![0];
      if (!(blob instanceof Blob)) throw new Error('Expected a JSON Blob');
      expect(blob.type).toBe('application/json');
      const file = JSON.parse(await blob.text());
      expect(file.version).toBe('1.4.3');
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
    const getAll = vi.fn().mockResolvedValue([
      { name: 'toggle-side-panel', shortcut: 'Alt+Shift+D' },
      { name: 'save-current', shortcut: 'Ctrl+1' },
      { name: 'save-window', shortcut: '' },
    ]);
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
      await waitForAct(() => {
        expect(document.querySelector('section.settings-diagnostics dd')?.textContent).toBe('1');
      });
      expect(document.querySelector('header a')?.getAttribute('href')).toBe('board.html');
      const shortcutsSection = document.querySelector('[aria-labelledby="settings-shortcuts"]')!;
      const shortcutRows = [...shortcutsSection.querySelectorAll('.settings-shortcut')];
      expect(shortcutRows).toHaveLength(4);
      expect(shortcutRows.map(row => row.querySelector('dt')?.textContent)).toEqual([
        'Toggle side panel', 'Save current page', 'Search board or side panel', 'Quick save in side panel',
      ]);
      expect(shortcutRows.map(row => row.querySelector('kbd')?.textContent)).toEqual([
        'Alt+Shift+D', 'Ctrl+1', '⌘K', '⌘S',
      ]);
      expect(shortcutsSection.textContent).not.toContain('Save all tabs in window');
      expect(shortcutsSection.textContent).not.toContain('Save note');
      expect(document.querySelector('[aria-labelledby="settings-account"]')).toBeNull();
      expect(document.querySelectorAll('.settings-plan')).toHaveLength(0);
      expect(document.querySelector('#ai')?.textContent).not.toContain('Hosted AI credits');
      expect(document.querySelector('#ai [data-testid="ai-status-badge"]')?.textContent).toBe('Not set');
      expect(document.querySelector('#ai [data-testid="ai-configure-btn"]')?.textContent).toBe('API settings');
      expect(document.querySelector('[data-testid="ai-config-modal"]')).toBeNull();
      expect(document.querySelector('#ai [data-testid="ai-gate-hint"]')).not.toBeNull();
      expect(document.querySelectorAll('#ai [role="group"] button:disabled')).toHaveLength(2);
      expect(document.querySelectorAll('#ai input.settings-switch[role="switch"]:disabled')).toHaveLength(2);
      expect(document.querySelector('#ai')?.hasAttribute('tabindex')).toBe(false);

      // Unified Data & sync section: Configure + Board (Restore/Back up) + Bookmark (Restore/Back up) + Trash (select + Empty) + Read (select, Clear now, switch) = 10 enabled;
      // Standalone bookmark-sync card removed and dead disabled danger buttons removed from Diagnostics.
      expect(document.querySelector('[data-testid="bookmark-sync-card"]')).toBeNull();
      expect(document.querySelector('[aria-labelledby="settings-appearance"] [data-testid="bookmark-auto-fetch-card"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="mcp-expand-toggle"]')).toBeNull();
      expect(document.querySelector('[data-testid="mcp-export-button"]')).toBeNull();
      expect(document.querySelector('[data-testid="mcp-copy-config-button"]')).not.toBeNull();
      const pageSections = [...document.querySelectorAll('main.settings-shell > section')];
      expect(pageSections.at(-1)?.classList.contains('settings-diagnostics')).toBe(true);
      expect(pageSections.at(-2)?.getAttribute('data-testid')).toBe('settings-mcp-card');
      expect(document.querySelector('[data-testid="version-channel-label"]')?.textContent)
        .toBe('Community edition (GitHub)');
      const boardsSection = document.querySelector('[aria-labelledby="settings-boards"]')!;
      expect(boardsSection.querySelector('h2')?.textContent).toBe('Data & sync');
      expect(boardsSection.querySelectorAll(':is(button, select, input:not([type="file"])):enabled')).toHaveLength(10);
      expect(boardsSection.querySelectorAll('.settings-danger')).toHaveLength(0);
      expect(document.querySelectorAll('section.settings-diagnostics .settings-danger')).toHaveLength(0);

      await act(async () => document.querySelector<HTMLButtonElement>('[aria-labelledby="settings-shortcuts"] button')!.click());
      expect(create).toHaveBeenCalledWith({ url: 'chrome://extensions/shortcuts' });

      getAll.mockResolvedValue([
        { name: 'toggle-side-panel', shortcut: 'Alt+Shift+S' },
        { name: 'save-current', shortcut: 'Alt+2' },
      ]);
      await act(async () => window.dispatchEvent(new window.Event('focus')));
      expect([...document.querySelectorAll('kbd')].slice(0, 2).map(node => node.textContent)).toEqual(['Alt+Shift+S', 'Alt+2']);

      const appearance = document.querySelector('[aria-labelledby="settings-appearance"]')!;
      const choose = async (value: string) => {
        await act(async () => appearance.querySelector<HTMLButtonElement>(`button[value="${value}"]`)!.click());
        await waitForAct(() => {
          expect(appearance.querySelector(`button[value="${value}"]`)?.getAttribute('aria-pressed')).toBe('true');
        });
      };
      await act(async () => appearance.querySelector<HTMLButtonElement>('[data-testid="settings-language-select"] .settings-select-trigger')!.click());
      await act(async () => appearance.querySelector<HTMLButtonElement>('[data-language="zh-CN"]')!.click());
      await choose('dark');
      await choose('domain');
      await waitForAct(() => {
        expect(document.documentElement.lang).toBe('zh-CN');
      });
      await flushAct();
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(document.querySelector('h1')?.textContent).toBe('设置');
      expect(document.querySelectorAll('.settings-plan')).toHaveLength(0);
      expect(document.querySelector('#settings-boards')?.textContent).toBe('数据与同步');
      expect(document.querySelector('[data-testid="local-backup-card"] h3')?.textContent).toContain('本地备份与恢复');
      expect(document.querySelector('[data-testid="backup-bookmarks"]')?.textContent).toContain('书签备份');
      expect(document.querySelector('[data-testid="backup-boards"]')?.textContent).toContain('看板备份');
      expect(document.querySelector('[data-testid="trash-cleanup-row"]')?.textContent).toContain('清理期限');
      expect(document.querySelector('[data-testid="version-migration-hint"]')).toBeNull();
      expect(await getSettings()).toMatchObject({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders consolidated Bookmark backup and Board backup cards with confirmation modals and fixed Obsidian open URI', async () => {
    const { document, window } = setupDom();
    type MockNode = chrome.bookmarks.BookmarkTreeNode & { children?: MockNode[] };
    const bar: MockNode = {
      id: '1',
      parentId: '0',
      title: 'Bookmarks Bar',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [
        { id: 'old-chrome-1', parentId: '1', title: 'Old Chrome Bookmark', url: 'https://old-chrome.example.org', syncing: false },
      ],
    };
    const other: MockNode = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] };
    const byId = new Map<string, MockNode>([['1', bar], ['2', other], ['old-chrome-1', bar.children![0]!]]);
    let nextBookmarkId = 50;
    const removeNode = (id: string) => {
      const node = byId.get(id);
      if (!node) return;
      const parent = node.parentId ? byId.get(node.parentId) : undefined;
      if (parent?.children) parent.children = parent.children.filter(child => child.id !== id);
      byId.delete(id);
    };
    const bookmarksApi = {
      getTree: vi.fn(async () => [{ id: '0', title: '', syncing: false, children: [bar, other] }]),
      remove: vi.fn(async (id: string) => { removeNode(id); }),
      removeTree: vi.fn(async (id: string) => { removeNode(id); }),
      create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
        const id = String(++nextBookmarkId);
        const parent = byId.get(details.parentId ?? '1')!;
        const created: MockNode = {
          id,
          parentId: parent.id,
          title: details.title ?? '',
          ...(details.url ? { url: details.url } : { children: [] }),
          syncing: false,
        };
        parent.children ??= [];
        parent.children.push(created);
        byId.set(id, created);
        return created;
      }),
    };
    vi.stubGlobal('chrome', {
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      permissions: { contains: vi.fn().mockResolvedValue(true), request: vi.fn().mockResolvedValue(true) },
      bookmarks: bookmarksApi,
      runtime: { getManifest: () => ({ version: '0.1.43' }) },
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
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="backup-bookmarks"]')).not.toBeNull();
        expect(document.querySelector('[data-testid="backup-boards"]')).not.toBeNull();
      });

      expect(document.querySelector('[data-testid="bookmark-sync-card"]')).toBeNull();
      expect(document.querySelector('[aria-labelledby="settings-appearance"] [data-testid="bookmark-auto-fetch-card"]')?.textContent)
        .toContain('Auto-fetch covers & summaries');

      const boardsSection = document.querySelector('[aria-labelledby="settings-boards"]')!;
      expect(boardsSection.querySelector('[data-testid="local-backup-card"] h3')?.textContent).toContain('Local backup & restore');
      expect(boardsSection.querySelector('[data-testid="backup-bookmarks"]')?.textContent).toContain('Bookmark backup');

      // Bookmark backup: opens SettingsConfirmModal first; Cancel aborts with zero download; Confirm downloads and shows feedback.
      const bookmarksBackup = boardsSection.querySelector('[data-testid="backup-bookmarks"]')!;
      const backupBookmarksBtn = [...bookmarksBackup.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Back up')!;

      await act(async () => backupBookmarksBtn.click());
      let confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog).not.toBeNull();
      expect(confirmDialog.textContent).toContain('Back up bookmarks?');
      expect(confirmDialog.textContent).toContain('dotmark-bookmarks-backup-');
      expect(confirmDialog.textContent).toContain('default download settings');
      const closeIconBtn = confirmDialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      expect(closeIconBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');
      expect(createObjectURL).not.toHaveBeenCalled();

      // Cancel aborts download.
      const cancelBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')][0]!;
      await act(async () => cancelBtn.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(createObjectURL).not.toHaveBeenCalled();

      // Confirm executes backup & download.
      await act(async () => backupBookmarksBtn.click());
      confirmDialog = document.querySelector('[role="dialog"]')!;
      const confirmBackupBtn = [...confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')][1]!;
      await act(async () => confirmBackupBtn.click());
      await waitForAct(() => {
        expect(createObjectURL).toHaveBeenCalledTimes(1);
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(bookmarksBackup.textContent).toContain('Backed up 1 bookmark to HTML');
      });

      // Bookmark restore: invalid HTML shows error immediately without opening modal.
      const htmlInput = bookmarksBackup.querySelector<HTMLInputElement>('input[type="file"]')!;
      await selectInputFile(window, htmlInput, {
        name: 'broken.html',
        text: async () => '<html><body>not bookmarks</body></html>',
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(bookmarksBackup.textContent).toContain('Could not read bookmarks from this HTML file');
      expect((await getLocalBookmarksBackupInfo()).count).toBe(1);

      // Bookmark restore: valid HTML opens confirm modal with parsed counts without touching DB; Cancel preserves DB; Confirm restores.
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
        name: 'bookmarks-backup.html',
        text: async () => sampleBookmarksHtml,
      });
      confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog).not.toBeNull();
      expect(confirmDialog.textContent).toContain('Restore bookmarks?');
      expect(confirmDialog.textContent).toContain('Destructive overwrite');
      expect(confirmDialog.textContent).toContain('bookmarks-backup.html');
      expect(confirmDialog.textContent).toContain('2 bookmarks');
      expect(confirmDialog.textContent).toContain('1 folder');
      expect(confirmDialog.querySelector('.settings-warning-box')).not.toBeNull();
      expect(confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.className)
        .toContain('settings-danger');
      // Still 1 in DB prior to confirmation.
      expect((await getLocalBookmarksBackupInfo()).count).toBe(1);

      // Cancel leaves DB untouched.
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[0]!.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect((await getLocalBookmarksBackupInfo()).count).toBe(1);

      // Select again and Confirm -> resets local bookmarks AND clears & overwrites browser bookmarks.
      await selectInputFile(window, htmlInput, {
        name: 'bookmarks-backup.html',
        text: async () => sampleBookmarksHtml,
      });
      confirmDialog = document.querySelector('[role="dialog"]')!;
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await waitForAct(async () => {
        expect((await getLocalBookmarksBackupInfo()).count).toBe(2);
        expect(bookmarksBackup.textContent).toContain('Restored 2 bookmarks (cleared 1 local, 1 browser)');
      });
      await flushAct();
      expect(byId.has('old-chrome-1')).toBe(false);
      expect(bar.children?.map(child => child.title)).toEqual(['Design']);
      expect(bar.children?.[0]?.children?.map(child => child.title)).toEqual(['Design A', 'Design B']);

      // 2. Unified Data & sync section structure: Data sync + compact Local backup & restore (boards + bookmarks) + 2-row cleanup.
      expect(boardsSection.querySelector('h2')?.textContent).toBe('Data & sync');
      expect(boardsSection.querySelector('[data-testid="board-sync-card"] h3')?.textContent).toContain('Data sync');
      expect(boardsSection.querySelector('[data-testid="transfer-boards"]')).toBeNull();
      expect(boardsSection.querySelector('[data-testid="backup-boards"]')?.textContent).toContain('Board backup');
      expect(boardsSection.querySelector('[data-testid="backup-bookmarks"]')?.textContent).toContain('Bookmark backup');
      expect(boardsSection.textContent).toContain('Trash retention');
      expect(boardsSection.textContent).not.toContain('Archive cleanup');
      expect(boardsSection.textContent).toContain('Read cleanup');
      expect(boardsSection.querySelector('.settings-danger')).toBeNull();

      // Board backup requires confirmation modal before download.
      const boardsBackup = boardsSection.querySelector('[data-testid="backup-boards"]')!;
      const backupBoardsBtn = [...boardsBackup.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Back up')!;
      await act(async () => backupBoardsBtn.click());
      confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog.textContent).toContain('Back up boards?');
      expect(confirmDialog.textContent).toContain('dotmark-boards-backup-');
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await waitForAct(() => {
        expect(createObjectURL).toHaveBeenCalledTimes(2);
        expect(boardsBackup.textContent).toContain('Backed up 1 pages, 0 boards, 1 notes, and preferences');
      });

      // Board restore: invalid JSON shows error immediately without opening modal.
      const boardsJsonInput = boardsBackup.querySelector<HTMLInputElement>('input[type="file"]')!;
      await selectInputFile(window, boardsJsonInput, {
        name: 'broken.dotmark.json',
        text: async () => '{not-json',
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(boardsBackup.textContent).toContain('Invalid DotMark backup file');
      expect(await db.items.count()).toBe(1);

      // Board restore: previews JSON counts in memory without writing to DB until confirmed.
      const sampleBoardJson = JSON.stringify({
        format: 'dotmark-export',
        version: 2,
        exportedAt: '2026-12-08T00:00:00.000Z',
        projects: [{ id: 'p-new', name: 'Research' }],
        items: [{ id: 'i-new', url: 'https://example.org/two', title: 'Page Two', projectId: 'p-new' }],
        notes: [{ id: 'n-new', itemId: 'i-new', handwrittenMd: 'Imported note', displayMode: 'text' }],
      });
      await selectInputFile(window, boardsJsonInput, {
        name: 'boards-backup.dotmark.json',
        text: async () => sampleBoardJson,
      });
      confirmDialog = document.querySelector('[role="dialog"]')!;
      expect(confirmDialog.textContent).toContain('Restore boards?');
      expect(confirmDialog.textContent).toContain('Destructive overwrite');
      expect(confirmDialog.textContent).toContain('boards-backup.dotmark.json');
      expect(confirmDialog.textContent).toContain('1 board, 1 page, 1 note');
      expect(confirmDialog.querySelector('.settings-warning-box')).not.toBeNull();
      expect(confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.className)
        .toContain('settings-danger');
      expect(await db.items.count()).toBe(1);
      await act(async () => confirmDialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await waitForAct(async () => {
        expect(await db.items.count()).toBe(1);
        expect((await db.items.toArray())[0]?.id).toBe('i-new');
        expect(boardsBackup.textContent).toContain('Cleared 1 pages, 0 boards, 1 notes');
        expect(boardsBackup.textContent).toContain('restored 1 pages, 1 boards, 1 notes');
      });
      await flushAct();
      expect(await db.projects.count()).toBe(1);

      // 3. Open Sync methods modal -> tab order is Git (defaulting to GitHub), WebDAV, Obsidian (Obsidian last; URI uses obsidian://open?).
      const configureBtn = [...boardsSection.querySelectorAll<HTMLButtonElement>('[data-testid="board-sync-card"] button')]
        .find(btn => btn.textContent === 'Configure')!;
      await act(async () => configureBtn.click());
      const syncDialog = document.querySelector('[aria-labelledby="sync-methods-modal-title"]')!;
      expect(syncDialog.textContent).toContain('Data sync');
      expect([...syncDialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map(btn => btn.textContent))
        .toEqual(['Git', 'WebDAV', 'Obsidian']);
      expect(syncDialog.querySelector('[data-testid="remote-sync-panel-git"]')).not.toBeNull();
      expect(syncDialog.textContent).toContain('GitHub');
      expect(syncDialog.querySelector('[data-testid="remote-sync-details-panel"]')).toBeNull();

      const syncCloseBtn = syncDialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      expect(syncCloseBtn.getAttribute('aria-label')).toBe('Close');
      expect(syncCloseBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');

      const gitTab = [...syncDialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Git')!;
      await act(async () => gitTab.click());
      expect(syncDialog.querySelector('[data-testid="remote-sync-panel-git"]')).not.toBeNull();
      expect(syncDialog.textContent).not.toContain('Phase 2');

      const webdavTab = [...syncDialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'WebDAV')!;
      await act(async () => webdavTab.click());
      expect(syncDialog.querySelector('[data-testid="remote-sync-panel-webdav"]')).not.toBeNull();
      expect(syncDialog.textContent).not.toContain('Phase 2');

      const obsidianTab = [...syncDialog.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Obsidian')!;
      await act(async () => obsidianTab.click());
      expect(syncDialog.textContent).toContain('Notes sync inside <!-- dotmark:start/end -->');

      const obsidianLink = [...syncDialog.querySelectorAll<HTMLAnchorElement>('a')]
        .find(link => link.textContent === 'Open in Obsidian')!;
      expect(obsidianLink).not.toBeNull();
      expect(obsidianLink.getAttribute('href')).toBe('obsidian://open?file=DotMark%2FIndex.md');
      expect(obsidianLink.getAttribute('href')).not.toContain('obsidian://new');

      const zipBtn = [...syncDialog.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Download .zip')!;
      await act(async () => zipBtn.click());
      await waitForAct(() => {
        expect(createObjectURL).toHaveBeenCalledTimes(3);
        expect(syncDialog.textContent).toContain('.zip');
      });

      await act(async () => syncCloseBtn.click());
      expect(document.querySelector('[aria-labelledby="sync-methods-modal-title"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('runs separate trash auto-delete days, immediate empty recently deleted, and manual/auto read-page cleanup from settings', async () => {
    const { document, window } = setupDom();
    const createAlarm = vi.fn().mockResolvedValue(undefined);
    const clearAlarm = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('chrome', {
      alarms: { create: createAlarm, clear: clearAlarm },
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      permissions: { contains: vi.fn().mockResolvedValue(false), request: vi.fn().mockResolvedValue(false) },
      runtime: { getManifest: () => ({ version: '0.1.31' }) },
      tabs: { create: vi.fn().mockResolvedValue({}) },
    });

    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const meta = { summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '' };

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsPage)));
      await waitForAct(() => {
        expect(document.querySelector<HTMLButtonElement>('[data-testid="trash-cleanup-row"] button')?.disabled).toBe(false);
      });

      const trashCleanupRow = document.querySelector('[data-testid="trash-cleanup-row"]')!;
      const trashSelect = trashCleanupRow.querySelector('[data-testid="trash-retention-select"]')!;
      const trashClearBtn = trashCleanupRow.querySelector<HTMLButtonElement>('button.settings-button')!;
      const readRow = document.querySelector('[data-testid="read-cleanup-row"]')!;
      const readSelect = readRow.querySelector('[data-testid="read-cleanup-select"]')!;
      const readClearBtn = readRow.querySelector<HTMLButtonElement>('button.settings-button')!;
      const readSwitch = readRow.querySelector<HTMLInputElement>('input[role="switch"]')!;

      // Empty state: clicking Clear now reports nothing to clean without opening a dialog.
      await act(async () => trashClearBtn.click());
      await waitForAct(() => {
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(trashCleanupRow.textContent).toContain('Trash is already empty.');
      });

      await act(async () => readClearBtn.click());
      await waitForAct(() => {
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(readRow.textContent).toContain('No read pages to clean.');
      });

      // Seed trashed, archived, and read items with different ages.
      let oldTrashed!: Awaited<ReturnType<typeof savePageWithNote>>;
      let freshTrashed1!: Awaited<ReturnType<typeof savePage>>;
      let freshTrashed2!: Awaited<ReturnType<typeof savePage>>;
      let archived!: Awaited<ReturnType<typeof savePage>>;
      let oldRead!: Awaited<ReturnType<typeof savePage>>;
      let midRead!: Awaited<ReturnType<typeof savePage>>;
      let freshRead!: Awaited<ReturnType<typeof savePage>>;
      let unread!: Awaited<ReturnType<typeof savePage>>;
      await act(async () => {
        oldTrashed = await savePageWithNote(
          { ...meta, url: 'https://example.org/trash-old', title: 'Old Trash' },
          { handwrittenMd: 'Deleted note', displayMode: 'text' },
        );
        freshTrashed1 = await savePage({ ...meta, url: 'https://example.org/trash-fresh-1', title: 'Fresh Trash 1' });
        freshTrashed2 = await savePage({ ...meta, url: 'https://example.org/trash-fresh-2', title: 'Fresh Trash 2' });
        archived = await savePage({ ...meta, url: 'https://example.org/arch-safe', title: 'Archived Safe' });
        await archiveSavedPages([archived.id]);
        await db.items.update(archived.id, { archivedAt: now - 60 * dayMs });
        await trashSavedPage(oldTrashed.item.id);
        await trashSavedPage(freshTrashed1.id);
        await trashSavedPage(freshTrashed2.id);
        await db.items.update(oldTrashed.item.id, { deletedAt: now - 15 * dayMs });
        await db.items.update(freshTrashed1.id, { deletedAt: now - 2 * dayMs });
        await db.items.update(freshTrashed2.id, { deletedAt: now - 1 * dayMs });

        oldRead = await savePage({ ...meta, url: 'https://example.org/read-old', title: 'Old Read' });
        midRead = await savePage({ ...meta, url: 'https://example.org/read-mid', title: 'Mid Read' });
        freshRead = await savePage({ ...meta, url: 'https://example.org/read-fresh', title: 'Fresh Read' });
        unread = await savePage({ ...meta, url: 'https://example.org/unread', title: 'Unread' });
        await setSavedPageReadState(oldRead.id, 'read');
        await setSavedPageReadState(midRead.id, 'read');
        await setSavedPageReadState(freshRead.id, 'read');
        await db.items.update(oldRead.id, { readAt: now - 100 * dayMs });
        await db.items.update(midRead.id, { readAt: now - 45 * dayMs });
        await db.items.update(freshRead.id, { readAt: now - 5 * dayMs });
      });
      await flushAct();

      // 1. Auto-delete retention setting: lowering to 7 days persists, ensures 12h alarm, and automatically removes 15d-old trashed item & note!
      await chooseDropdownOption(trashSelect, '7');
      await waitForAct(async () => {
        expect((await getSettings()).trashCleanDays).toBe(7);
        expect(await db.items.get(oldTrashed.item.id)).toBeUndefined();
        expect(trashCleanupRow.textContent).toContain('purged 1 expired page');
      });
      await flushAct();
      expect(createAlarm).toHaveBeenCalledWith(trashCleanupAlarm, { periodInMinutes: 720 });
      expect(await db.notes.where('itemId').equals(oldTrashed.item.id).count()).toBe(0);
      expect(await db.items.get(freshTrashed1.id)).toBeDefined();
      expect(await db.items.get(freshTrashed2.id)).toBeDefined();
      expect((await db.items.get(archived.id))?.deletedAt).toBeNull();

      const waitForDialog = async () => {
        return waitForAct(() => {
          const found = document.querySelector('[role="dialog"]');
          expect(found).not.toBeNull();
          return found!;
        });
      };

      // 2. Clear now (independent of retention days): empties ALL remaining recently deleted items after confirmation; Cancel preserves DB.
      await act(async () => trashClearBtn.click());
      let dialog = await waitForDialog();
      expect(dialog.textContent).toContain('Empty trash?');
      expect(dialog.textContent).toContain('Deletes all 2 trashed pages.');
      expect(dialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]?.textContent).toBe('Delete permanently');
      await act(async () => dialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[0]!.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(await db.items.get(freshTrashed1.id)).toBeDefined();

      // Confirm empty recently deleted -> permanently removes both fresh trashed items, keeps archived untouched!
      await act(async () => trashClearBtn.click());
      dialog = await waitForDialog();
      await act(async () => dialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await waitForAct(async () => {
        expect(await db.items.get(freshTrashed1.id)).toBeUndefined();
        expect(await db.items.get(freshTrashed2.id)).toBeUndefined();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(trashCleanupRow.textContent).toContain('Permanently deleted 2 pages.');
      });
      await flushAct();
      expect((await db.items.get(archived.id))?.deletedAt).toBeNull();

      // 3. Read-page cleanup: switch defaults to OFF (manual).
      expect(readSwitch.checked).toBe(false);

      // Manual Clear now with default 90 days -> cleans oldRead (100d), keeps midRead (45d) and freshRead (5d).
      await act(async () => readClearBtn.click());
      dialog = await waitForDialog();
      expect(dialog.textContent).toContain('Clear read pages?');
      expect(dialog.textContent).toContain('1 read page older than 90 days');
      expect(dialog.textContent).toContain('2 newer read pages');
      await act(async () => dialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')[1]!.click());
      await waitForAct(async () => {
        expect((await db.items.get(oldRead.id))?.deletedAt).not.toBeNull();
        expect(document.querySelector('[role="dialog"]')).toBeNull();
        expect(readRow.textContent).toContain('Moved 1 read page to Trash.');
      });
      await flushAct();
      expect((await db.items.get(midRead.id))?.deletedAt).toBeNull();
      expect((await db.items.get(freshRead.id))?.deletedAt).toBeNull();
      expect((await db.items.get(unread.id))?.deletedAt).toBeNull();

      // Turn ON auto read-page cleanup -> persists mode, schedules 12h alarm, shows auto copy.
      await toggleSwitch(window, readSwitch);
      await waitForAct(async () => {
        expect((await getSettings()).readCleanupMode).toBe('auto');
        expect(readRow.textContent).toContain('Auto-cleanup on');
      });
      await flushAct();
      expect(createAlarm).toHaveBeenCalledWith(readCleanupAlarm, { periodInMinutes: 720 });

      // Lower read cleanup period to 30 days while auto mode is ON -> immediately cleans midRead (45d), keeps freshRead (5d).
      await chooseDropdownOption(readSelect, '30');
      await waitForAct(async () => {
        expect((await getSettings()).readCleanDays).toBe(30);
        expect((await db.items.get(midRead.id))?.deletedAt).not.toBeNull();
      });
      await flushAct();
      expect((await db.items.get(freshRead.id))?.deletedAt).toBeNull();
      expect((await db.items.get(unread.id))?.deletedAt).toBeNull();

      // Turn OFF auto read-page cleanup -> returns to manual and clears alarm.
      await toggleSwitch(window, readSwitch);
      await waitForAct(async () => {
        expect((await getSettings()).readCleanupMode).toBe('manual');
        expect(readRow.textContent).toContain('Switched read cleanup back to manual.');
      });
      await flushAct();
      expect(clearAlarm).toHaveBeenCalledWith(readCleanupAlarm);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('prompts for baseline source and downloads a pre-sync backup file on first bookmark sync, then syncs directly afterwards', async () => {
    const { document, window } = setupDom();
    let nextId = 200;
    type TreeNode = chrome.bookmarks.BookmarkTreeNode;
    const bar: TreeNode = {
      id: '1',
      parentId: '0',
      title: 'Bookmarks Bar',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [{ id: '10', parentId: '1', title: 'Chrome Original', url: 'https://chrome.example.org/orig', syncing: false }],
    };
    const other: TreeNode = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] };
    const rootNode: TreeNode = { id: '0', title: '', syncing: false, children: [bar, other] };
    const byId = new Map<string, TreeNode>([['0', rootNode], ['1', bar], ['2', other], ['10', bar.children![0]!]]);
    const clone = (node: TreeNode): TreeNode => ({ ...node, ...(node.children ? { children: node.children.map(clone) } : {}) });
    const removeNode = (id: string) => {
      const node = byId.get(id);
      if (!node) return;
      for (const child of [...(node.children ?? [])]) removeNode(child.id);
      const parent = node.parentId ? byId.get(node.parentId) : undefined;
      if (parent?.children) parent.children = parent.children.filter(c => c.id !== id);
      byId.delete(id);
    };

    const bookmarksApi = {
      getTree: vi.fn(async () => [clone(rootNode)]),
      create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
        const parent = byId.get(details.parentId ?? '2')!;
        const id = String(++nextId);
        const created: TreeNode = {
          id, parentId: parent.id, title: details.title ?? '', syncing: false,
          ...(details.url ? { url: details.url } : { children: [] }),
        };
        parent.children ??= [];
        parent.children.push(created);
        byId.set(id, created);
        return clone(created);
      }),
      update: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(async (id: string) => { removeNode(id); }),
      removeTree: vi.fn(async (id: string) => { removeNode(id); }),
    };

    vi.stubGlobal('chrome', {
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      permissions: { contains: vi.fn().mockResolvedValue(true), request: vi.fn().mockResolvedValue(true) },
      bookmarks: bookmarksApi,
      runtime: { getManifest: () => ({ version: '0.1.33' }) },
      tabs: { create: vi.fn().mockResolvedValue({}) },
    });

    await mergeIntoLocalBookmarksStore([
      { title: 'DotMark Original', url: 'https://dotmark.example.org/orig', rootFolder: 'bookmarks-bar', folderPath: [] },
    ]);
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pre-sync-backup');
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsCollection, { locale: 'en' })));
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="bookmark-sync-card"]')).not.toBeNull();
      });

      const syncCard = document.querySelector('[data-testid="bookmark-sync-card"]')!;
      expect(syncCard.querySelector('.settings-status')?.getAttribute('data-active')).toBeNull();
      const syncBtn = [...syncCard.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Sync')!;

      // First click opens baseline selection modal without modifying either side yet.
      await act(async () => syncBtn.click());
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="initial-bookmark-sync-modal"]')).not.toBeNull();
      });

      const modal = document.querySelector('[data-testid="initial-bookmark-sync-modal"]')!;
      expect(modal.textContent).toContain('First sync: choose baseline');
      expect(modal.textContent).toContain('Use browser bookmarks');
      expect(modal.textContent).toContain('Use DotMark bookmarks');
      expect(modal.textContent).toContain('dotmark-pre-sync-backup-');
      expect(modal.textContent).toContain('Step 1:');
      expect(createObjectURL).not.toHaveBeenCalled();

      // Switch choice to DotMark baseline -> warning updates to warn about clearing browser bookmarks.
      const dotmarkRadio = modal.querySelector<HTMLInputElement>('input[value="dotmark"]')!;
      await act(async () => {
        dotmarkRadio.checked = true;
        dotmarkRadio.dispatchEvent(new window.Event('click', { bubbles: true }));
      });
      await waitForAct(() => {
        expect(modal.textContent).toContain('Permanently deletes all existing browser bookmarks');
      });

      // Step 1: Download backup ONLY — Start sync stays disabled until backup completes.
      const backupBtn = modal.querySelector<HTMLButtonElement>('[data-testid="sync-choice-backup-btn"]')!;
      const confirmBtn = modal.querySelector<HTMLButtonElement>('[data-testid="sync-choice-confirm-btn"]')!;
      expect(backupBtn.textContent).toBe('1. Download backup');
      expect(confirmBtn.textContent).toBe('2. Start sync');
      expect(confirmBtn.disabled).toBe(true);

      await act(async () => backupBtn.click());
      await waitForAct(() => {
        expect(modal.querySelector('[data-testid="sync-choice-backup-done"]')).not.toBeNull();
        expect(confirmBtn.disabled).toBe(false);
      });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      // Browser bookmark must NOT be deleted until Step 2!
      expect(byId.has('10')).toBe(true);

      // Step 2: Start sync -> overwrites browser with DotMark bookmarks without re-downloading backup.
      await act(async () => confirmBtn.click());
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="initial-bookmark-sync-modal"]')).toBeNull();
        expect(syncCard.textContent).toContain('Initial sync done');
      });
      await flushAct();

      expect(createObjectURL).toHaveBeenCalledTimes(1);
      const blob = createObjectURL.mock.calls[0]![0];
      if (!(blob instanceof Blob)) throw new Error('Expected pre-sync backup Blob');
      expect(await blob.text()).toContain('Chrome Original');
      expect(await getPreSyncSafetyBackup()).toContain('Chrome Original');
      expect(syncCard.textContent).toContain('Initial sync done');
      expect(syncCard.textContent).toContain('dotmark-pre-sync-backup-');
      expect(syncCard.textContent).toContain('Saved backup');
      expect(syncCard.querySelector('.settings-status')?.getAttribute('data-active')).toBe('true');
      expect(byId.has('10')).toBe(false);

      // Second click runs normal bidirectional sync directly without reopening the first-time modal.
      await act(async () => syncBtn.click());
      await waitForAct(() => {
        expect(syncCard.textContent).toContain('Synced (');
      });
      await flushAct();
      expect(document.querySelector('[data-testid="initial-bookmark-sync-modal"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('checks Edge Add-ons store updates and triggers reload when browser already staged an update', async () => {
    const { document } = setupDom();
    const reload = vi.fn();
    let edgeStoreVersion = '1.5.0';
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('getproductdetailsbycrxid')) {
        return new Response(JSON.stringify({ version: edgeStoreVersion }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub);
    vi.stubGlobal('chrome', {
      runtime: {
        id: EDGE_STORE_EXTENSION_ID,
        getManifest: () => ({ version: '1.4.3' }),
        reload,
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsDiagnostics, { locale: 'en' })));
      expect(document.querySelector('[data-testid="update-channel-row"]')).toBeNull();

      const versionRow = document.querySelector('[data-testid="version-row"]')!;
      expect(versionRow.querySelector('[data-testid="version-channel-label"]')?.textContent).toBe('Edge Add-ons edition');
      const checkBtn = versionRow.querySelector<HTMLButtonElement>('dd button')!;
      const status = versionRow.querySelector('[role="status"]')!;

      await act(async () => checkBtn.click());
      await waitForAct(() => {
        expect(status.textContent).toContain('Update available on Edge Add-ons: v1.4.3 → v1.5.0.');
      });
      expect(document.querySelector<HTMLAnchorElement>('[data-testid="store-update-link"]')?.getAttribute('href'))
        .toBe(EDGE_ADDONS_STORE_URL);
      expect(document.querySelector('[data-testid="store-reload-update-button"]')).toBeNull();

      // When Edge Add-ons listing is older than running version, reports running version is newer.
      edgeStoreVersion = '1.4.0';
      await act(async () => checkBtn.click());
      await waitForAct(() => {
        expect(status.textContent).toContain('Ahead of Edge Add-ons (v1.4.3 > v1.4.0).');
      });
      expect(document.querySelector('[data-testid="store-update-link"]')).toBeNull();

      // When the browser has already downloaded the store update, Check surfaces an in-place Update now reload button.
      await recordStoreUpdateAvailable('1.5.0', { store: 'edge', runningVersion: '1.4.3', readyToReload: true });
      await act(async () => checkBtn.click());
      await waitForAct(() => {
        expect(status.textContent).toContain('v1.5.0 from Edge Add-ons is ready. Click Update now.');
      });
      const reloadBtn = document.querySelector<HTMLButtonElement>('[data-testid="store-reload-update-button"]')!;
      expect(reloadBtn.textContent).toBe('Update now');
      await act(async () => reloadBtn.click());
      await waitForAct(() => expect(reload).toHaveBeenCalledTimes(1));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('labels Community (GitHub) builds, checks GitHub Releases, and turns Check into a Download release link when outdated', async () => {
    const { document } = setupDom();
    const fetchStub = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('api.github.com/repos/nodelan/DotMark/releases/latest')) {
        return new Response(JSON.stringify({
          tag_name: 'v1.5.0',
          html_url: 'https://github.com/nodelan/DotMark/releases/tag/v1.5.0',
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', fetchStub);
    vi.stubGlobal('chrome', {
      management: { getSelf: vi.fn().mockResolvedValue({ installType: 'development' }) },
      runtime: { id: 'local-unpacked-community-id', getManifest: () => ({ version: '1.4.14' }) },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsDiagnostics, { locale: 'zh-CN' })));
      const versionRow = document.querySelector('[data-testid="version-row"]')!;
      await waitForAct(() => {
        expect(versionRow.querySelector('[data-testid="version-channel-label"]')?.textContent).toBe('社区版（GitHub）');
      });
      const checkBtn = versionRow.querySelector<HTMLButtonElement>('dd button')!;
      expect(checkBtn.textContent).toBe('检查更新');

      await act(async () => checkBtn.click());
      await waitForAct(() => {
        expect(versionRow.querySelector('[role="status"]')?.textContent).toContain('GitHub 有新版本：v1.4.14 → v1.5.0。');
      });
      // For Community edition, Check button stays accessible alongside the direct Download link to GitHub Releases.
      expect(versionRow.querySelector<HTMLButtonElement>('dd button')?.textContent).toBe('检查更新');
      const downloadLink = versionRow.querySelector<HTMLAnchorElement>('[data-testid="store-update-link"]')!;
      expect(downloadLink.textContent).toContain('下载');
      expect(downloadLink.getAttribute('href')).toBe('https://github.com/nodelan/DotMark/releases/tag/v1.5.0');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('saves and clears BYOK AI configs across providers and persists all 5 AI feature switches with zero unprompted fetch', async () => {
    const { document, window } = setupDom();
    const fetchSpy = vi.fn();
    const requestPermission = vi.fn().mockResolvedValue(true);
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('chrome', {
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      permissions: { contains: vi.fn().mockResolvedValue(false), request: requestPermission },
      runtime: { getManifest: () => ({ version: '0.1.67' }) },
      tabs: { create: vi.fn().mockResolvedValue({}) },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsPage)));
      await waitForAct(() => {
        expect(document.querySelector('#ai [data-testid="ai-configure-btn"]')).not.toBeNull();
      });
      await flushAct();

      const aiSection = document.querySelector('#ai')!;
      const badge = () => aiSection.querySelector('[data-testid="ai-status-badge"]')!;
      const configureBtn = () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!;
      const getModal = () => aiSection.querySelector('[data-testid="ai-config-modal"]');

      // Initial render keeps API form collapsed behind the standalone button, locks all 5 feature controls, and makes zero outbound requests.
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(badge().textContent).toBe('Not set');
      expect(getModal()).toBeNull();
      expect(aiSection.querySelector('[data-testid="ai-gate-hint"]')).not.toBeNull();
      expect(aiSection.querySelectorAll('[data-testid="ai-feature-classify"] button:disabled')).toHaveLength(2);
      expect(aiSection.querySelectorAll('input.settings-switch[role="switch"]:disabled')).toHaveLength(2);

      // Open the API configuration modal via the standalone button next to API configuration.
      await act(async () => configureBtn().click());
      const modal = getModal()!;
      expect(modal).not.toBeNull();
      expect(modal.classList.contains('liquid-glass-card')).toBe(true);
      expect(modal.querySelector('.settings-inline .settings-status')?.getAttribute('data-active')).toBeNull();

      const providerSelect = modal.querySelector('[data-testid="ai-provider-select"]')!;
      const providerTrigger = providerSelect.querySelector<HTMLButtonElement>('.settings-select-trigger')!;
      await act(async () => providerTrigger.click());
      const providerValues = [...providerSelect.querySelectorAll<HTMLButtonElement>('[role="option"]')].map(
        option => option.getAttribute('data-option-value'),
      );
      expect(providerValues).toEqual(expect.arrayContaining([
        'openai', 'anthropic', 'gemini', 'deepseek', 'zhipu-coding', 'dashscope-coding',
        'volcengine-coding', 'kimi-coding', 'minimax-coding', 'ollama', 'custom',
      ]));
      expect(providerValues).not.toContain('chrome');
      // Escape closes only the provider dropdown without dismissing the outer API modal.
      await act(async () => {
        providerSelect.querySelector('[role="listbox"]')!.dispatchEvent(
          Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }),
        );
      });
      expect(providerSelect.querySelector('[role="listbox"]')).toBeNull();
      expect(getModal()).not.toBeNull();
      expect(modal.querySelector('[data-testid="ai-chrome-nano-info"]')).toBeNull();
      const getApiKeyInput = () => getModal()!.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]');
      const getBaseUrlInput = () => getModal()!.querySelector<HTMLInputElement>('[data-testid="ai-base-url-input"]');
      const getEndpointSummary = () => getModal()!.querySelector('[data-testid="ai-preset-endpoint"]');
      const getModelInput = () => getModal()!.querySelector<HTMLInputElement>('[data-testid="ai-model-input"]')!;
      const saveBtn = () => getModal()!.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')!;
      const getProviderSelect = () => getModal()!.querySelector('[data-testid="ai-provider-select"]')!;
      expect(saveBtn().disabled).toBe(true);
      expect(getBaseUrlInput()).toBeNull();
      expect(getEndpointSummary()?.textContent).toBe('https://api.openai.com/v1');

      // 1. OpenAI BYOK save (without Test connection) -> closes modal, shows Unverified & keeps all 3 feature controls locked with zero fetch.
      await setInputValue(window, getApiKeyInput()!, 'sk-openai-test-123');
      expect(saveBtn().disabled).toBe(false);
      await act(async () => saveBtn().click());
      await waitForAct(() => {
        expect(badge().textContent).toBe('Unverified');
        expect(getModal()).toBeNull();
      });
      await flushAct();
      expect(aiSection.querySelector('[data-testid="ai-config-row"]')?.textContent).toContain('OpenAI · gpt-5');
      expect(aiSection.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status')).toBe('unverified');
      expect(aiSection.querySelectorAll('[data-testid="ai-feature-classify"] button:disabled')).toHaveLength(2);
      expect(aiSection.querySelectorAll('input.settings-switch[role="switch"]:disabled')).toHaveLength(2);
      expect(requestPermission).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
      expect(await getAiSecret()).toEqual({
        id: 'ai',
        provider: 'openai',
        apiKey: 'sk-openai-test-123',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-5',
      });

      // 2. Switch to Anthropic -> hides Base URL, auto-fills preset baseUrl and model, saves and closes modal cleanly.
      await act(async () => configureBtn().click());
      await chooseDropdownOption(getProviderSelect(), 'anthropic');
      expect(getBaseUrlInput()).toBeNull();
      expect(getEndpointSummary()?.textContent).toBe('https://api.anthropic.com/v1');
      expect(getModelInput().value).toBe('claude-haiku-5-5');
      await setInputValue(window, getApiKeyInput()!, 'sk-ant-test-456');
      await act(async () => saveBtn().click());
      await waitForAct(async () => {
        expect((await getAiSecret())?.provider).toBe('anthropic');
        expect(getModal()).toBeNull();
      });
      await flushAct();
      expect(requestPermission).toHaveBeenCalledWith({ origins: ['https://api.anthropic.com/*'] });

      // 3. Switch to Gemini -> hides Base URL, auto-fills Gemini preset, saves and closes modal cleanly.
      await act(async () => configureBtn().click());
      await chooseDropdownOption(getProviderSelect(), 'gemini');
      expect(getBaseUrlInput()).toBeNull();
      expect(getEndpointSummary()?.textContent).toBe('https://generativelanguage.googleapis.com/v1beta');
      expect(getModelInput().value).toBe('gemini-2.5-flash');
      await setInputValue(window, getApiKeyInput()!, 'AIza-test-789');
      await act(async () => saveBtn().click());
      await waitForAct(async () => {
        expect((await getAiSecret())?.provider).toBe('gemini');
        expect(getModal()).toBeNull();
      });
      await flushAct();
      expect(requestPermission).toHaveBeenCalledWith({ origins: ['https://generativelanguage.googleapis.com/*'] });

      // 4. Still zero outbound fetch calls across all unverified saves; verifying unlocks all 5 feature switches.
      expect(fetchSpy).not.toHaveBeenCalled();
      const savedGemini = (await getAiSecret())!;
      await act(async () => {
        await recordAiHealthSuccess(savedGemini);
      });
      await waitForAct(() => {
        expect(badge().textContent).toBe('Connected');
        expect(badge().getAttribute('data-active')).toBe('true');
      });
      await flushAct();
      expect(aiSection.querySelector('[data-testid="ai-gate-hint"]')).toBeNull();
      expect(aiSection.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status')).toBe('healthy');
      expect(getModal()).toBeNull();

      // 6. Toggle all 5 AI feature controls (1 classify segmented control + 4 switches) and verify persistence in db.settings.
      const classifyAutoBtn = aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-feature-classify"] button[value="auto"]')!;
      expect(classifyAutoBtn.disabled).toBe(false);
      await act(async () => classifyAutoBtn.click());
      await waitForAct(() => {
        expect(classifyAutoBtn.getAttribute('aria-pressed')).toBe('true');
      });
      const toggleAiSwitch = async (testId: string) => {
        const input = aiSection.querySelector<HTMLInputElement>(`[data-testid="${testId}"] input.settings-switch[role="switch"]`)!;
        expect(input.disabled).toBe(false);
        await toggleSwitch(window, input);
        await waitForAct(() => {
          expect(input.checked).toBe(true);
        });
      };
      await toggleAiSwitch('ai-feature-summary');
      await toggleAiSwitch('ai-feature-note');
      await flushAct();
      expect(aiSection.querySelector('[data-testid="ai-feature-organize-board"]')).toBeNull();
      expect(aiSection.querySelector('[data-testid="ai-feature-organize-bookmarks"]')).toBeNull();
      expect((await getSettings()).aiFeatures).toEqual({
        autoClassify: 'auto',
        summary: true,
        noteGen: true,
        organizeBoard: false,
        organizeBookmarks: false,
      });

      // 7. Modifying the saved config invalidates verification and re-locks all 3 controls; clearing resets to Not configured.
      await act(async () => {
        await saveAiSecret({
          provider: 'openai',
          apiKey: 'sk-re-lock-test',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini',
        });
      });
      await waitForAct(() => {
        expect(badge().textContent).toBe('Unverified');
      });
      await flushAct();
      expect(aiSection.querySelectorAll('[data-testid="ai-feature-classify"] button:disabled')).toHaveLength(2);
      expect(aiSection.querySelectorAll('input.settings-switch[role="switch"]:disabled')).toHaveLength(2);

      await act(async () => configureBtn().click());
      const clearBtn = getModal()!.querySelector<HTMLButtonElement>('[data-testid="ai-clear-btn"]')!;
      await act(async () => clearBtn.click());
      await waitForAct(() => {
        expect(badge().textContent).toBe('Not set');
      });
      await flushAct();
      expect(await getAiSecret()).toBeUndefined();
      expect(await getAiHealth()).toBeNull();

      // Still zero outbound fetch calls across all config saves, verification state changes & toggles!
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('requests host permission and calls fetch only on explicit Test connection click', async () => {
    const { document, window } = setupDom();
    let allowPermission = false;
    const requestPermission = vi.fn(async () => allowPermission);
    const fetchSpy = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'OK' } }],
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockResolvedValue(false), request: requestPermission },
      runtime: { getManifest: () => ({ version: '0.1.67' }) },
    });

    const settings = await getSettings();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsAi, { locale: 'en', settings })));
      const aiSection = document.querySelector('#ai')!;
      await act(async () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      const modal = aiSection.querySelector('[data-testid="ai-config-modal"]')!;
      const apiKeyInput = modal.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]')!;
      const testBtn = modal.querySelector<HTMLButtonElement>('[data-testid="ai-test-btn"]')!;

      await setInputValue(window, apiKeyInput, 'sk-live-test-key');
      expect(fetchSpy).not.toHaveBeenCalled();

      // Permission denied -> shows permission error and makes ZERO fetch calls.
      await act(async () => testBtn.click());
      await waitForAct(() => {
        expect(aiSection.textContent).toContain('Host permission denied.');
      });
      await flushAct();
      expect(requestPermission).toHaveBeenCalledWith({ origins: ['https://api.openai.com/*'] });
      expect(fetchSpy).not.toHaveBeenCalled();

      // Permission granted -> explicit click invokes mocked fetch and shows success.
      allowPermission = true;
      await act(async () => testBtn.click());
      await waitForAct(() => {
        expect(aiSection.textContent).toContain('Connected.');
      });
      await flushAct();
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://api.openai.com/v1/chat/completions');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('routes background AI messages strictly under extension-origin guard with privacy redline and read-only organize previews', async () => {
    const extensionId = 'dotmark-ai-test';
    const extensionOrigin = `chrome-extension://${extensionId}/`;
    type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
    const noopEvent = { addListener: vi.fn() };
    let onMessage: MessageListener | undefined;

    const articleTab = { id: 41, windowId: 2, url: 'https://docs.example/guide', title: 'Guide Page', active: true } as chrome.tabs.Tab;
    const blocks = [{
      blockId: 'B1',
      tag: 'p',
      text: 'DotMark keeps API keys strictly on device.',
      exactQuote: 'DotMark keeps API keys strictly on device.',
      heading: 'Privacy',
    }];
    const fetchSpy = vi.fn();
    let hostPermitted = true;

    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('chrome', {
      runtime: {
        id: extensionId,
        getURL: (path: string) => `${extensionOrigin}${path}`,
        onInstalled: noopEvent,
        onStartup: noopEvent,
        sendMessage: vi.fn().mockResolvedValue(undefined),
        onMessage: { addListener: (listener: MessageListener) => { onMessage = listener; } },
      },
      action: { onClicked: noopEvent },
      sidePanel: {
        open: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        setOptions: vi.fn().mockResolvedValue(undefined),
        setPanelBehavior: vi.fn().mockResolvedValue(undefined),
        onOpened: noopEvent,
        onClosed: noopEvent,
      },
      commands: { onCommand: noopEvent },
      contextMenus: { onClicked: noopEvent },
      alarms: { create: vi.fn().mockResolvedValue(undefined), onAlarm: noopEvent },
      tabs: {
        query: vi.fn().mockResolvedValue([articleTab]),
        get: vi.fn().mockResolvedValue(articleTab),
        update: vi.fn().mockResolvedValue(undefined),
        create: vi.fn().mockResolvedValue(articleTab),
        sendMessage: vi.fn().mockResolvedValue({ ok: true, blocks }),
        onCreated: noopEvent,
        onUpdated: noopEvent,
        onRemoved: noopEvent,
        onAttached: noopEvent,
        onActivated: noopEvent,
      },
      windows: { update: vi.fn().mockResolvedValue(undefined) },
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        },
      },
      scripting: { executeScript: vi.fn().mockResolvedValue([{ frameId: 0, documentId: 'doc-41' }]) },
      permissions: { contains: vi.fn(async () => hostPermitted), onAdded: noopEvent, onRemoved: noopEvent },
      omnibox: { onInputStarted: noopEvent, onInputChanged: noopEvent, onInputCancelled: noopEvent, onInputEntered: noopEvent },
    });

    background.main();

    const sendBg = (message: object, senderUrl = `${extensionOrigin}sidepanel.html`) =>
      new Promise<{ ok: boolean; data?: unknown; error?: string }>((resolve, reject) => {
        const handled = onMessage?.(message, { id: extensionId, url: senderUrl }, resolve as (r: unknown) => void);
        if (!handled) reject(new Error('NOT_HANDLED'));
      });

    // Rejects non-extension senders immediately.
    await expect(sendBg({ type: 'DOTMARK_AI_ORGANIZE_BOARD' }, 'https://evil.example/page')).rejects.toThrow('NOT_HANDLED');

    const project = await createProject('Engineering');
    const saved = await savePage({
      url: articleTab.url!,
      title: 'Guide Page',
      summary: '',
      siteName: 'docs.example',
      coverUrl: 'https://docs.example/cover.png',
      faviconUrl: '',
    });

    // Unconfigured AI -> blocks with AI_NOT_CONFIGURED and 0 outbound requests.
    expect(await sendBg({ type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: saved.id })).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(await sendBg({ type: 'DOTMARK_AI_CLASSIFY_ITEM', itemId: saved.id })).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(await sendBg({ type: 'DOTMARK_AI_GENERATE_NOTE', itemId: saved.id })).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(await sendBg({ type: 'DOTMARK_AI_ORGANIZE_BOARD' })).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(await sendBg({ type: 'DOTMARK_AI_ORGANIZE_BOOKMARKS', bookmarks: [], folders: [] })).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Configure AI, but feature switches are still OFF -> blocks with AI_FEATURE_DISABLED and 0 fetch calls.
    await saveAiSecret({
      provider: 'openai',
      apiKey: 'sk-bg-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    expect(await sendBg({ type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: saved.id })).toEqual({ ok: false, error: 'AI_FEATURE_DISABLED' });
    expect(await sendBg({ type: 'DOTMARK_AI_GENERATE_NOTE', itemId: saved.id })).toEqual({ ok: false, error: 'AI_FEATURE_DISABLED' });
    expect(await sendBg({ type: 'DOTMARK_AI_ORGANIZE_BOARD' })).toEqual({ ok: false, error: 'AI_FEATURE_DISABLED' });
    expect(await sendBg({ type: 'DOTMARK_AI_ORGANIZE_BOOKMARKS', bookmarks: [], folders: [] })).toEqual({ ok: false, error: 'AI_FEATURE_DISABLED' });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Enable all AI features and mock structured responses for each handler.
    await changeSettings({
      aiFeatures: { autoClassify: 'auto', summary: true, noteGen: true, organizeBoard: true, organizeBookmarks: true },
    });

    const mockOpenAiContent = (payload: unknown) => {
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: typeof payload === 'string' ? payload : JSON.stringify(payload) } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } }));
    };

    // 1. DOTMARK_AI_TEST
    mockOpenAiContent('OK');
    const testReply = await sendBg({
      type: 'DOTMARK_AI_TEST',
      config: { provider: 'openai', apiKey: 'sk-bg-test', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
    }, `${extensionOrigin}options.html`);
    expect(testReply).toEqual({ ok: true, data: { ok: true, detail: 'gpt-4o-mini' } });

    // 2. DOTMARK_AI_SUMMARIZE_ITEM updates summary when unedited, and preserves summaryEdited.
    mockOpenAiContent({ summary: 'Concise AI summary.' });
    const sumReply = await sendBg({ type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: saved.id });
    expect(sumReply).toMatchObject({ ok: true, data: { summary: 'Concise AI summary.' } });
    expect((await db.items.get(saved.id))?.summary).toBe('Concise AI summary.');

    await updateSavedPage(saved.id, { summary: 'User handwritten summary' });
    mockOpenAiContent({ summary: 'Should not overwrite manual summary.' });
    await sendBg({ type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: saved.id });
    expect((await db.items.get(saved.id))?.summary).toBe('User handwritten summary');
    expect((await db.items.get(saved.id))?.aiSuggestion?.summary).toBe('Should not overwrite manual summary.');

    // apply: false returns summary preview for the Edit Page dialog without mutating DB.
    mockOpenAiContent({ summary: 'Preview-only AI summary.' });
    const previewSumReply = await sendBg({ type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: saved.id, apply: false });
    expect(previewSumReply).toMatchObject({ ok: true, data: { summary: 'Preview-only AI summary.' } });
    expect((await db.items.get(saved.id))?.summary).toBe('User handwritten summary');

    // 3. DOTMARK_AI_GENERATE_NOTE replaces handwrittenMd with generated Markdown + verified anchors.
    await savePageWithNote(
      { url: saved.url, title: saved.title, summary: '', siteName: saved.siteName, coverUrl: '', faviconUrl: '' },
      { handwrittenMd: 'My private handwritten note', displayMode: 'text' },
    );
    mockOpenAiContent({
      overview: 'Structured AI overview.',
      points: [{ point: 'Local-only secrets', blockId: 'B1' }],
    });
    const noteReply = await sendBg({ type: 'DOTMARK_AI_GENERATE_NOTE', itemId: saved.id, url: saved.url }, `${extensionOrigin}board.html`);
    expect(noteReply).toMatchObject({ ok: true, data: { verifiedCount: 1, droppedCount: 0 } });
    const updatedNote = await getItemNote(saved.id);
    expect(updatedNote?.handwrittenMd).toContain('Structured AI overview.');
    expect(updatedNote?.handwrittenMd).not.toContain('My private handwritten note');
    expect(updatedNote?.aiSummaryMd).toBe('');
    expect(updatedNote?.anchors).toHaveLength(1);

    // 4. DOTMARK_AI_ORGANIZE_BOARD returns read-only preview without mutating DB.
    mockOpenAiContent({
      moves: [{ itemId: saved.id, toProjectId: project.id, toProjectName: project.name, reason: 'Matches engineering docs' }],
    });
    const orgBoardReply = await sendBg({ type: 'DOTMARK_AI_ORGANIZE_BOARD' }, `${extensionOrigin}board.html`);
    expect(orgBoardReply).toMatchObject({
      ok: true,
      data: { moves: [{ itemId: saved.id, toProjectId: project.id, toProjectName: 'Engineering' }], newProjects: [] },
    });
    expect((await db.items.get(saved.id))?.projectId).toBeNull();

    // 5. DOTMARK_AI_ORGANIZE_BOOKMARKS returns read-only preview.
    mockOpenAiContent({
      moves: [{ bookmarkId: 'bm-1', toFolderId: 'f-1', toFolderName: 'Docs', reason: 'API docs' }],
    });
    const orgBmReply = await sendBg({
      type: 'DOTMARK_AI_ORGANIZE_BOOKMARKS',
      bookmarks: [{ id: 'bm-1', title: 'Guide', url: 'https://docs.example/guide', parentId: '1', folderPath: 'Bookmarks Bar' }],
      folders: [{ id: 'f-1', title: 'Docs', path: 'Bookmarks Bar / Docs' }],
    }, `${extensionOrigin}board.html`);
    expect(orgBmReply).toMatchObject({
      ok: true,
      data: { moves: [{ bookmarkId: 'bm-1', toFolderId: 'f-1', toFolderName: 'Docs' }], newFolders: [] },
    });

    // 6. DOTMARK_AI_CLASSIFY_ITEM with autoClassify='auto' moves unsorted item & returns appliedAuto: true.
    mockOpenAiContent({ projectId: project.id, reason: 'Engineering guide' });
    const classifyReply = await sendBg({ type: 'DOTMARK_AI_CLASSIFY_ITEM', itemId: saved.id });
    expect(classifyReply).toEqual({
      ok: true,
      data: {
        itemId: saved.id,
        projectId: project.id,
        projectName: 'Engineering',
        reason: 'Engineering guide',
        appliedAuto: true,
        previousProjectId: null,
      },
    });
    expect((await db.items.get(saved.id))?.projectId).toBe(project.id);

    // Permission revoked -> blocks outbound requests immediately.
    hostPermitted = false;
    const callsBeforeDenied = fetchSpy.mock.calls.length;
    expect(await sendBg({ type: 'DOTMARK_AI_ORGANIZE_BOARD' })).toEqual({ ok: false, error: 'AI_PERMISSION_DENIED' });
    expect(fetchSpy).toHaveBeenCalledTimes(callsBeforeDenied);
  });

  it('unlocks switches immediately on Save after Test connection, renders static health states, and runs zero-token passive probe only for verified permitted configs', async () => {
    const { document, window } = setupDom();
    const requestPermission = vi.fn().mockResolvedValue(true);
    const containsPermission = vi.fn().mockResolvedValue(true);
    const fetchSpy = vi.fn<(input: RequestInfo | URL) => Promise<Response>>(async input => {
      const url = String(input);
      if (url.endsWith('/models')) {
        return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { content: 'OK' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('chrome', {
      permissions: { contains: containsPermission, request: requestPermission },
      runtime: { getManifest: () => ({ version: '0.1.72' }) },
    });

    const settings = await getSettings();
    const root = createRoot(document.getElementById('root')!);
    try {
      // 1. Test-before-Save seamless unlock: Test succeeds -> immediate Save unlocks 5 switches without a second test.
      await act(async () => root.render(createElement(SettingsAi, { locale: 'en', settings })));
      await flushAct();
      const aiSection = document.querySelector('#ai')!;
      await act(async () => aiSection.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      const modal = aiSection.querySelector('[data-testid="ai-config-modal"]')!;
      await setInputValue(window, modal.querySelector<HTMLInputElement>('[data-testid="ai-api-key-input"]')!, 'sk-seamless-verify');
      await act(async () => modal.querySelector<HTMLButtonElement>('[data-testid="ai-test-btn"]')!.click());
      await waitForAct(() => {
        expect(aiSection.textContent).toContain('Connected.');
      });
      await flushAct();
      await act(async () => modal.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')!.click());
      await waitForAct(() => {
        expect(aiSection.querySelector('[data-testid="ai-status-badge"]')?.textContent).toBe('Connected');
        expect(aiSection.querySelector('[data-testid="ai-config-modal"]')).toBeNull();
      });
      await flushAct();
      expect(aiSection.querySelectorAll('input.settings-switch[role="switch"]:enabled')).toHaveLength(2);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://api.openai.com/v1/chat/completions');

      // 2. Static health status line reflects quota_exceeded, context_too_long, auth_failed, and healthy states.
      const saved = (await getAiSecret())!;
      await act(async () => { await recordAiHealthFailure(saved, 'AI_QUOTA_EXCEEDED', 'insufficient_quota'); });
      await waitForAct(() => {
        expect(aiSection.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status')).toBe('quota_exceeded');
        expect(aiSection.querySelector('[data-testid="ai-health-status"]')?.textContent).toContain('API quota exhausted');
      });
      await flushAct();

      await act(async () => { await recordAiHealthFailure(saved, 'AI_CONTEXT_TOO_LONG', 'maximum context length'); });
      await waitForAct(() => {
        expect(aiSection.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status')).toBe('context_too_long');
        expect(aiSection.querySelector('[data-testid="ai-health-status"]')?.textContent).toContain('model token limit');
      });
      await flushAct();

      await act(async () => { await recordAiHealthFailure(saved, 'AI_AUTH_FAILED', 'invalid api key'); });
      await waitForAct(() => {
        expect(aiSection.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status')).toBe('auth_failed');
        expect(aiSection.querySelector('[data-testid="ai-status-badge"]')?.textContent).toBe('Unverified');
        expect(aiSection.querySelector('[data-testid="ai-recheck-btn"]')).toBeNull();
        expect(aiSection.querySelectorAll('input.settings-switch[role="switch"]:disabled')).toHaveLength(2);
      });
      await flushAct();

      // 3. Re-mount with a verified OpenAI config -> runs ONE silent zero-token GET /models probe (never /chat/completions).
      await act(async () => { await recordAiHealthSuccess(saved); });
      await flushAct();
      await act(async () => root.unmount());
    } finally {
      try { await act(async () => root.unmount()); } catch { /* already unmounted */ }
    }

    fetchSpy.mockClear();
    requestPermission.mockClear();
    const mountRoot = createRoot(document.getElementById('root')!);
    try {
      await act(async () => mountRoot.render(createElement(SettingsAi, { locale: 'en', settings })));
      await waitForAct(() => {
        expect(fetchSpy).toHaveBeenCalledTimes(1);
      });
      await flushAct();
      expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://api.openai.com/v1/models');
      expect(requestPermission).not.toHaveBeenCalled();

      // Clicking Recheck triggers another zero-token GET /models probe and handles quota error cleanly.
      fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'insufficient_quota' } }), { status: 402 }));
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-recheck-btn"]')!.click());
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status')).toBe('quota_exceeded');
      });
      await flushAct();
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      expect(String(fetchSpy.mock.calls[1]![0])).toBe('https://api.openai.com/v1/models');
    } finally {
      await act(async () => mountRoot.unmount());
    }

    // 4. Re-mounting SettingsAi while healthStatus is quota_exceeded MUST NOT overwrite the quota warning with a 200 GET /models probe.
    fetchSpy.mockClear();
    const quotaMountRoot = createRoot(document.getElementById('root')!);
    try {
      await act(async () => quotaMountRoot.render(createElement(SettingsAi, { locale: 'en', settings })));
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status')).toBe('quota_exceeded');
      });
      await flushAct();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await act(async () => quotaMountRoot.unmount());
    }
  });

  it('sets data-active="true" uniformly on active bookmark sync, auto-fetch, board sync, AI section, and AI modal status badges', async () => {
    const { document } = setupDom();
    let bookmarkPermitted = false;
    let allSitesPermitted = false;
    let vaultPermission: PermissionState = 'prompt';
    const origGet = db.localHandles.get.bind(db.localHandles);
    vi.spyOn(db.localHandles, 'get').mockImplementation(((key: string) => {
      if (key === 'obsidian-vault') {
        return Promise.resolve({
          id: 'obsidian-vault',
          value: {
            kind: 'directory',
            name: 'MyVault',
            queryPermission: vi.fn(async () => vaultPermission),
          },
        } as never);
      }
      return origGet(key as never);
    }) as typeof db.localHandles.get);

    vi.stubGlobal('chrome', {
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      permissions: {
        contains: vi.fn(async (permission: chrome.permissions.Permissions) => {
          if (permission.permissions?.includes('bookmarks')) return bookmarkPermitted;
          if (permission.origins?.length) return allSitesPermitted;
          return false;
        }),
        request: vi.fn().mockResolvedValue(false),
      },
      bookmarks: { getTree: vi.fn().mockResolvedValue([{ id: '0', title: '', syncing: false, children: [] }]) },
      runtime: { getManifest: () => ({ version: '0.1.96' }) },
      tabs: { create: vi.fn().mockResolvedValue({}) },
    });

    await db.localHandles.put({
      id: 'bookmark-sync-last-v2',
      value: JSON.stringify({ at: Date.now(), targetPath: 'Bookmarks Bar' }),
    });
    const aiConfig = {
      provider: 'openai' as const,
      apiKey: 'sk-badge-check',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };
    await saveAiSecret(aiConfig);

    // 1. Inactive states: bookmark permission revoked, auto-fetch off, vault needs reauth ('prompt'), AI unverified.
    const inactiveRoot = createRoot(document.getElementById('root')!);
    try {
      await act(async () => inactiveRoot.render(createElement(SettingsPage)));
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="board-sync-card"] .settings-status')?.textContent).toBe('Reauth needed');
      });
      await flushAct();
      expect(document.querySelector('[data-testid="bookmark-sync-card"]')).toBeNull();
      expect(document.querySelector('[data-testid="bookmark-auto-fetch-card"] .settings-status')?.getAttribute('data-active')).toBeNull();
      expect(document.querySelector('[data-testid="board-sync-card"] .settings-status')?.getAttribute('data-active')).toBeNull();
      expect(document.querySelector('[data-testid="ai-status-badge"]')?.getAttribute('data-active')).toBeNull();
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      expect(document.querySelector('[data-testid="ai-config-modal"] .settings-inline .settings-status')?.getAttribute('data-active')).toBeNull();
      expect(document.querySelector('[data-testid="ai-config-modal"]')?.classList.contains('liquid-glass-card')).toBe(true);
    } finally {
      await act(async () => inactiveRoot.unmount());
    }

    // 2. Active states: auto-fetch on, board vault connected & granted, AI verified.
    bookmarkPermitted = true;
    allSitesPermitted = true;
    vaultPermission = 'granted';
    await recordAiHealthSuccess(aiConfig);

    const activeRoot = createRoot(document.getElementById('root')!);
    try {
      await act(async () => activeRoot.render(createElement(SettingsPage)));
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="bookmark-auto-fetch-card"] .settings-status')?.getAttribute('data-active')).toBe('true');
        expect(document.querySelector('[data-testid="board-sync-card"] .settings-status')?.getAttribute('data-active')).toBe('true');
        expect(document.querySelector('[data-testid="ai-status-badge"]')?.getAttribute('data-active')).toBe('true');
      });
      await flushAct();
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      expect(document.querySelector('[data-testid="ai-config-modal"] .settings-inline .settings-status')?.getAttribute('data-active')).toBe('true');
      expect(document.querySelector('[data-testid="bookmark-auto-fetch-card"] .settings-status')?.classList.contains('settings-status')).toBe(true);
      expect(document.querySelector('[data-testid="board-sync-card"] .settings-status')?.classList.contains('settings-status')).toBe(true);
      expect(document.querySelector('[data-testid="ai-status-badge"]')?.classList.contains('settings-status')).toBe(true);
    } finally {
      await act(async () => activeRoot.unmount());
    }
  });
});
