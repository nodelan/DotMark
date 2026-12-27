import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { changeSettings, getTrashCleanupStats } from '../src/core/db/library';
import { disconnectObsidianVault, getObsidianVaultState } from '../src/core/sync/obsidian';
import { checkStoreUpdate, CHROME_WEB_STORE_URL } from '../src/core/update';
import { bookmarkFolderOptions } from '../src/ui/browser-bookmarks';
import { SettingsBoardCleanup } from '../src/ui/settings-cleanup';
import { SettingsDiagnostics } from '../src/ui/settings-diagnostics';
import { SettingsPage } from '../src/ui/settings-page';
import { SettingsProjectBoards } from '../src/ui/settings-sync-methods';

vi.mock('../src/core/db/library', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/db/library')>();
  return {
    ...actual,
    changeSettings: vi.fn(actual.changeSettings),
    getTrashCleanupStats: vi.fn(actual.getTrashCleanupStats),
  };
});

vi.mock('../src/core/sync/obsidian', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/sync/obsidian')>();
  return {
    ...actual,
    getObsidianVaultState: vi.fn(actual.getObsidianVaultState),
    disconnectObsidianVault: vi.fn(actual.disconnectObsidianVault),
  };
});

vi.mock('../src/core/update', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/update')>();
  return {
    ...actual,
    checkStoreUpdate: vi.fn(actual.checkStoreUpdate),
  };
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'location', { value: { hash: '' }, configurable: true });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

afterEach(async () => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.settings.clear(), db.items.clear(), db.projects.clear(),
    db.notes.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
});

describe('P8 regression tests', () => {
  it('does not emit spurious onBusyChange(false) when parent re-renders with a fresh callback during cleanup', async () => {
    const { document } = setupDom();
    const pendingStats = deferred<{ total: number; matched: number }>();
    vi.mocked(getTrashCleanupStats).mockReturnValueOnce(pendingStats.promise);

    const calls: boolean[] = [];
    const settings = {
      id: 'preferences' as const,
      language: 'en' as const,
      theme: 'system' as const,
      defaultSort: 'custom' as const,
      askFolderOnSingle: false,
      askFolderOnBatch: true,
      autoMarkReading: false,
      trashCleanDays: 30 as const,
      readCleanDays: 90 as const,
      readCleanupMode: 'manual' as const,
      aiFeatures: {
        autoClassify: 'manual' as const,
        summary: false,
        noteGen: false,
        organizeBookmarks: false,
        organizeBoard: false,
      },
      updatedAt: 1,
    };

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(SettingsBoardCleanup, {
          locale: 'en',
          settings,
          onBusyChange: busy => calls.push(busy),
        }));
      });
      calls.length = 0;

      const clearBtn = document.querySelector<HTMLButtonElement>('[data-testid="trash-cleanup-row"] button.settings-button')!;
      await act(async () => { clearBtn.click(); });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(getTrashCleanupStats).toHaveBeenCalledTimes(1);
      });
      expect(calls).toEqual([true]);

      // Parent re-renders with a new inline callback reference while cleanup is still in flight.
      await act(async () => {
        root.render(createElement(SettingsBoardCleanup, {
          locale: 'en',
          settings,
          onBusyChange: busy => calls.push(busy),
        }));
      });
      expect(calls).toEqual([true]);

      await act(async () => {
        pendingStats.resolve({ total: 0, matched: 0 });
      });
      expect(calls).toEqual([true, false]);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('handles disconnectObsidianVault failure gracefully with error feedback and no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    vi.mocked(getObsidianVaultState).mockResolvedValue({
      supported: true,
      connected: true,
      vaultName: 'MyVault',
      permission: 'granted',
      subdir: 'DotMark',
    });
    vi.mocked(disconnectObsidianVault).mockRejectedValueOnce(new Error('disconnect failed'));

    const { document } = setupDom();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      const configureBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-sync-card"] button')!;
      await act(async () => configureBtn.click());
      const obsidianTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Obsidian')!;
      await act(async () => obsidianTab.click());

      const disconnectBtn = [...document.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Disconnect')!;
      await act(async () => disconnectBtn.click());
      await new Promise(resolve => setTimeout(resolve, 20));

      expect(unhandled).toEqual([]);
      expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('renders store update check without local/cloud channel toggle and ignores stale check responses', async () => {
    const firstCheck = deferred<Awaited<ReturnType<typeof checkStoreUpdate>>>();
    vi.mocked(checkStoreUpdate).mockReturnValueOnce(firstCheck.promise);

    const { document } = setupDom();
    vi.stubGlobal('chrome', {
      runtime: { getManifest: () => ({ version: '1.4.11' }) },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsDiagnostics, { locale: 'en' })));
      expect(document.querySelector('[data-testid="update-channel-row"]')).toBeNull();

      const checkBtn = document.querySelector<HTMLButtonElement>('[data-testid="version-row"] dd button')!;
      await act(async () => checkBtn.click());
      expect(checkBtn.disabled).toBe(true);

      await act(async () => {
        firstCheck.resolve({
          status: 'store_current',
          store: 'chrome',
          currentVersion: '1.4.11',
          latestVersion: '1.4.11',
          storeUrl: CHROME_WEB_STORE_URL,
        });
      });
      expect(checkBtn.disabled).toBe(false);
      expect(document.querySelector('[data-testid="version-row"] [role="status"]')?.textContent)
        .toContain('Up to date with Chrome Web Store (v1.4.11).');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('bookmarkFolderOptions resolves the bookmarks bar via folderType when its id is not 1', () => {
    const other: chrome.bookmarks.BookmarkTreeNode = {
      id: '1',
      title: 'Other Bookmarks',
      folderType: 'other',
      syncing: false,
      children: [{ id: 'misc', title: 'Misc', syncing: false, children: [] }],
    };
    const bar: chrome.bookmarks.BookmarkTreeNode = {
      id: '42',
      title: 'Bookmarks Bar',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [
        { id: 'work', title: 'Work', syncing: false, children: [] },
        { id: 'link-empty-url', title: 'Empty URL Link', url: '', syncing: false },
      ],
    };

    expect(bookmarkFolderOptions([{ id: '0', title: '', syncing: false, children: [other, bar] }])).toEqual([
      { id: 'work', label: 'Work' },
    ]);
  });

  it('does not let an earlier slow preference save rejection overwrite a newer successful save state', async () => {
    const firstSave = deferred<void>();
    const secondSave = deferred<void>();
    vi.mocked(changeSettings)
      .mockReturnValueOnce(firstSave.promise as never)
      .mockReturnValueOnce(secondSave.promise as never);

    const { document } = setupDom();
    vi.stubGlobal('chrome', {
      commands: { getAll: vi.fn().mockResolvedValue([]) },
      permissions: { contains: vi.fn().mockResolvedValue(false), request: vi.fn().mockResolvedValue(false) },
      runtime: { getManifest: () => ({ version: '0.1.59' }) },
      tabs: { create: vi.fn().mockResolvedValue({}) },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsPage)));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(document.querySelector<HTMLButtonElement>('[data-testid="settings-language-select"] .settings-select-trigger')?.disabled).toBe(false);
      });

      const appearance = document.querySelector('[aria-labelledby="settings-appearance"]')!;
      await act(async () => {
        appearance.querySelector<HTMLButtonElement>('[data-testid="settings-language-select"] .settings-select-trigger')!.click();
      });
      await act(async () => {
        appearance.querySelector<HTMLButtonElement>('[data-language="zh-CN"]')!.click();
      });
      await act(async () => {
        appearance.querySelector<HTMLButtonElement>('button[value="dark"]')!.click();
      });

      // Second save finishes first and succeeds.
      await act(async () => {
        secondSave.resolve();
      });
      expect(appearance.querySelector('[role="status"]')?.textContent).toBe('Saved');

      // Earlier save fails afterwards — must NOT overwrite 'Saved' with an error.
      await act(async () => {
        firstSave.reject(new Error('stale failure'));
      });
      expect(appearance.querySelector('[role="status"]')?.textContent).toBe('Saved');
      expect(appearance.querySelector('[role="alert"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
