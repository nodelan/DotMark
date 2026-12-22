import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { getLastBookmarkSync } from '../src/core/sync/bookmarks';
import { SettingsCollection } from '../src/ui/settings-collection';

vi.mock('../src/core/sync/bookmarks', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/sync/bookmarks')>();
  return { ...actual, getLastBookmarkSync: vi.fn(actual.getLastBookmarkSync) };
});

afterEach(async () => {
  await Promise.all([db.settings.clear(), db.localHandles.clear(), db.diagnostics.clear()]);
  vi.unstubAllGlobals();
});

type PermissionListener = (permission: chrome.permissions.Permissions) => void;

function setup(bookmarksGranted: boolean) {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const state = { bookmarks: bookmarksGranted };
  const added: PermissionListener[] = [];
  const removed: PermissionListener[] = [];
  const bar = { id: '1', parentId: '0', title: 'Bookmarks Bar', folderType: 'bookmarks-bar', syncing: false, children: [] };
  const request = vi.fn(async () => true);
  vi.stubGlobal('chrome', {
    permissions: {
      contains: vi.fn(async (permission: chrome.permissions.Permissions) =>
        Boolean(permission.permissions?.includes('bookmarks') && state.bookmarks)),
      request,
      remove: vi.fn(async () => true),
      onAdded: { addListener: (listener: PermissionListener) => added.push(listener), removeListener: vi.fn() },
      onRemoved: { addListener: (listener: PermissionListener) => removed.push(listener), removeListener: vi.fn() },
    },
    bookmarks: { getTree: vi.fn(async () => [{ id: '0', title: '', syncing: false, children: [bar] }]) },
  });
  const card = () => document.querySelector('[data-testid="bookmark-sync-card"]')!;
  const badge = () => card().querySelector('.settings-status')?.textContent;
  return { document, state, added, removed, request, card, badge };
}

describe('P8 settings collection bookmark permission state', () => {
  it('follows bookmark permission grants and revocations made outside the settings page', async () => {
    const view = setup(false);
    const root = createRoot(view.document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsCollection, { locale: 'en' })));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(view.badge()).toBe('Permission required');
      });

      await act(async () => {
        view.state.bookmarks = true;
        for (const listener of view.added) listener({ permissions: ['bookmarks'] });
      });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(view.badge()).toBe('Ready');
        expect(view.card().textContent).toContain('Bookmarks Bar');
      });

      await act(async () => {
        view.state.bookmarks = false;
        for (const listener of view.removed) listener({ permissions: ['bookmarks'] });
      });
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(view.badge()).toBe('Permission required');
      });
      const preview = [...view.card().querySelectorAll<HTMLButtonElement>('button')]
        .find(button => button.textContent === 'Preview changes')!;
      await act(async () => preview.click());
      expect(view.request).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('still resolves the bookmark permission badge when reading the last sync summary fails', async () => {
    vi.mocked(getLastBookmarkSync).mockRejectedValueOnce(new Error('read failed'));
    const view = setup(false);
    const root = createRoot(view.document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsCollection, { locale: 'en' })));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(view.badge()).toBe('Permission required');
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
