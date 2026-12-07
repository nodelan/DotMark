import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { archiveSavedPages, changeSettings, getSettings, savePage, trashSavedPage } from '../src/core/db/library';
import { SettingsPage } from '../src/ui/settings-page';

afterEach(async () => {
  await Promise.all([db.settings.clear(), db.items.clear()]);
  vi.unstubAllGlobals();
});

describe('extension settings', () => {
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
      runtime: { getManifest: () => ({ version: '0.1.22' }) },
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
      expect(document.querySelectorAll('[aria-labelledby="settings-data"] :is(button, select, input):enabled')).toHaveLength(0);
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
});
