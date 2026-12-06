import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invalidateCapturePreview } from '../src/background/collector';
import { db } from '../src/core/db/database';
import { getItemNote, savePage, savePageWithNote, trashSavedPage, updateSavedPage } from '../src/core/db/library';
import background from '../src/entrypoints/background';

const extensionId = 'dotmark-test';
const extensionOrigin = `chrome-extension://${extensionId}/`;
const url = 'https://example.com/article';
const coverUrl = 'https://example.com/articles/cover.webp';
const savedMetadata = { url, title: 'My title', summary: 'My summary', siteName: '', coverUrl: '', faviconUrl: '' };
const noteEdits = { handwrittenMd: 'My notes', displayMode: 'text' as const };
const tab = { id: 6, windowId: 2, url, title: 'Browser title', status: 'loading' };
const request = { tabId: tab.id, windowId: tab.windowId, url };
type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];

function startWorker() {
  invalidateCapturePreview();
  const event = { addListener: vi.fn() };
  const action = { addListener: vi.fn<(listener: (clickedTab: typeof tab) => void) => void>() };
  const onUpdated = { addListener: vi.fn<(listener: Parameters<typeof chrome.tabs.onUpdated.addListener>[0]) => void>() };
  const openPanel = vi.fn().mockResolvedValue(undefined);
  const setPanelBehavior = vi.fn().mockResolvedValue(undefined);
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const listeners: MessageListener[] = [];
  const query = vi.fn<() => Promise<typeof tab[]>>().mockResolvedValue([tab]);
  const result = {
    url, title: 'Rendered headline', titleSource: 'dom-headline', summary: '', siteName: 'example.com',
    faviconUrl: '', coverUrl: '', coverSource: 'none',
  };
  const executeScript = vi.fn().mockResolvedValue([{ frameId: 0, result }]);
  const extractCover = () => executeScript.mockResolvedValueOnce([{
    frameId: 0,
    result: { ...result, coverUrl, coverSource: 'share' },
  }]);
  const contains = vi.fn().mockResolvedValue(false);
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  vi.stubGlobal('chrome', {
    runtime: {
      id: extensionId,
      getURL: () => extensionOrigin,
      onInstalled: event,
      onStartup: event,
      sendMessage,
      onMessage: { addListener: (listener: MessageListener) => listeners.push(listener) },
    },
    action: { onClicked: action },
    sidePanel: { open: openPanel, setPanelBehavior, setOptions: vi.fn().mockResolvedValue(undefined) },
    commands: { onCommand: event },
    contextMenus: { onClicked: event },
    alarms: { onAlarm: event },
    tabs: { query, onUpdated, onActivated: event, onRemoved: event },
    scripting: { executeScript },
    permissions: { contains, onAdded: event, onRemoved: event },
    omnibox: { onInputStarted: event, onInputChanged: event, onInputCancelled: event, onInputEntered: event },
  });
  background.main();
  const send = (message: object) => new Promise<unknown>((resolve, reject) => {
    const handled = listeners[0]?.(message, { id: extensionId, url: `${extensionOrigin}sidepanel.html` }, resolve);
    if (!handled) reject(new Error('Worker did not accept test message'));
  });
  return { query, executeScript, extractCover, contains, fetch, send, action, onUpdated, openPanel, setPanelBehavior, sendMessage };
}

const saveRequest = { type: 'DOTMARK_SAVE_CURRENT', ...request };
const repairRequest = { ...saveRequest, repairCover: true };
const serverFavicon = 'https://example.com/assets/logo.png';
const coverResponse = () => new Response(
  `<head><meta property="og:image" content="${coverUrl}"><link rel="icon" href="${serverFavicon}"></head>`,
  { headers: { 'content-type': 'text/html' } },
);

afterEach(async () => {
  vi.unstubAllGlobals();
  await db.items.clear();
  await db.notes.clear();
});

describe('side panel capture preview', () => {
  it('delegates toolbar opening to Chrome native toggle while re-enabling hidden tabs on action click', () => {
    const browser = startWorker();

    expect(browser.setPanelBehavior).toHaveBeenCalledExactlyOnceWith({ openPanelOnActionClick: true });
    expect(browser.action.addListener).toHaveBeenCalledOnce();
    expect(browser.openPanel).not.toHaveBeenCalled();

    const onActionClick = browser.action.addListener.mock.calls[0]?.[0] as ((value: chrome.tabs.Tab) => void) | undefined;
    onActionClick?.(tab as chrome.tabs.Tab);
    expect(browser.openPanel).toHaveBeenCalledWith({ windowId: tab.windowId });
  });

  it('reads the authorized page while it is loading without saving or re-fetching it', async () => {
    const browser = startWorker();
    const response = await browser.send({ type: 'DOTMARK_PREVIEW_CURRENT', ...request });

    expect(response).toMatchObject({ ok: true, data: { url, title: 'Rendered headline', coverUrl: '', canReadPage: true } });
    expect(browser.contains).not.toHaveBeenCalled();
    expect(await db.items.count()).toBe(0);
  });

  it('reuses a matching cover preview at save and reads the DOM again when the tab reloads', async () => {
    const browser = startWorker();
    browser.extractCover();
    await browser.send({ type: 'DOTMARK_PREVIEW_CURRENT', ...request });
    await expect(browser.send(saveRequest)).resolves.toMatchObject({
      ok: true, data: { coverUrl, coverPending: false },
    });
    const metadataReads = () => browser.executeScript.mock.calls.filter(
      ([injection]) => injection.files?.includes('metadata-extractor.js'),
    );
    expect(metadataReads()).toHaveLength(1);
    expect(browser.contains).not.toHaveBeenCalled();

    const notify = browser.onUpdated.addListener.mock.calls[0]?.[0];
    notify?.(tab.id, { status: 'loading' }, tab as chrome.tabs.Tab);
    await expect(browser.send({ type: 'DOTMARK_PREVIEW_CURRENT', ...request }))
      .resolves.toMatchObject({ ok: true, data: { coverUrl: '' } });
    expect(metadataReads()).toHaveLength(2);
  });

  it('saves before a slow server response and lets an explicit repair join the same request', async () => {
    const browser = startWorker();
    const response = Promise.withResolvers<Response>();
    browser.contains.mockResolvedValue(true);
    browser.fetch.mockReturnValue(response.promise);

    await expect(browser.send(saveRequest)).resolves.toMatchObject({
      ok: true, data: { coverUrl: '', coverPending: true },
    });
    const saved = await db.items.toCollection().first();
    expect(saved?.coverUrl).toBe('');
    await vi.waitFor(() => expect(browser.fetch).toHaveBeenCalledOnce());

    const repair = browser.send(repairRequest);
    response.resolve(coverResponse());
    await expect(repair).resolves.toMatchObject({ ok: true, data: { coverUrl, coverPending: false } });
    expect(browser.fetch).toHaveBeenCalledOnce();
    expect(await db.items.get(saved!.id)).toMatchObject({ coverUrl, savedAt: saved?.savedAt });
  });

  it('returns the note without awaiting the same slow server fallback and respects a cleared cover', async () => {
    const browser = startWorker();
    const response = Promise.withResolvers<Response>();
    browser.contains.mockResolvedValue(true);
    browser.fetch.mockReturnValue(response.promise);

    const reply = await browser.send({ type: 'DOTMARK_SAVE_NOTE', ...request, ...noteEdits });
    const item = await db.items.toCollection().first();
    expect(reply).toMatchObject({ ok: true, data: { itemId: item?.id, ...noteEdits } });
    await vi.waitFor(() => expect(browser.fetch).toHaveBeenCalledOnce());
    await updateSavedPage(item!.id, { coverUrl: 'https://example.com/manual.webp' });
    await updateSavedPage(item!.id, { coverUrl: '' });
    response.resolve(coverResponse());

    // The server's completion itself is not a success and the user's blank cover stays saved.
    await vi.waitFor(async () => {
      expect(await db.items.get(item!.id)).toMatchObject({
        faviconUrl: serverFavicon, coverUrl: '', coverEdited: true,
      });
    });
    expect(await getItemNote(item!.id)).toMatchObject(noteEdits);
  });

  it('does not restore a bookmark deleted while a server fetch is pending', async () => {
    const browser = startWorker();
    const response = Promise.withResolvers<Response>();
    browser.contains.mockResolvedValue(true);
    browser.fetch.mockReturnValue(response.promise);
    await browser.send(saveRequest);
    const item = await db.items.toCollection().first();
    await vi.waitFor(() => expect(browser.fetch).toHaveBeenCalledOnce());
    await trashSavedPage(item!.id);
    const html = coverResponse();
    response.resolve(html);

    await vi.waitFor(() => expect(html.bodyUsed).toBe(true));
    await expect(browser.send(repairRequest)).resolves.toEqual({ ok: false, error: 'NO_WEB_PAGE' });
    expect(await db.items.get(item!.id)).toMatchObject({ coverUrl: '', deletedAt: expect.any(Number) });
  });

  it('tries manual repair again if the earlier lookup had no access and the tab is now authorized', async () => {
    const browser = startWorker();
    const permission = Promise.withResolvers<boolean>();
    browser.executeScript.mockRejectedValueOnce(new Error('Cannot access contents of URL'));
    browser.contains.mockReturnValueOnce(permission.promise);
    await expect(browser.send(saveRequest)).resolves.toMatchObject({
      ok: true, data: { coverUrl: '', coverPending: true },
    });
    await vi.waitFor(() => expect(browser.contains).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(browser.executeScript).toHaveBeenCalledWith(expect.objectContaining({
      files: ['reading-position.js'],
    })));

    browser.extractCover();
    const repair = browser.send(repairRequest);
    await vi.waitFor(() => expect(browser.query).toHaveBeenCalledTimes(2));
    permission.resolve(false);

    await expect(repair).resolves.toMatchObject({ ok: true, data: { coverUrl, coverPending: false } });
    expect(browser.fetch).not.toHaveBeenCalled();
  });

  it('distinguishes an unreadable tab from a readable page that has no image', async () => {
    const browser = startWorker();
    browser.executeScript.mockRejectedValueOnce(new Error('Cannot access contents of URL'));

    await expect(browser.send({ type: 'DOTMARK_PREVIEW_CURRENT', ...request }))
      .resolves.toMatchObject({ ok: true, data: { url, coverUrl: '', canReadPage: false } });
  });

  it('fills an existing empty cover when the page is revisited and accessible', async () => {
    const browser = startWorker();
    const { item, note } = await savePageWithNote(savedMetadata, noteEdits);
    browser.extractCover();

    await expect(browser.send({ type: 'DOTMARK_PREVIEW_CURRENT', ...request }))
      .resolves.toMatchObject({ ok: true, data: { coverUrl, canReadPage: true } });

    expect(await db.items.get(item.id)).toMatchObject({ coverUrl, title: item.title, savedAt: item.savedAt });
    expect(await db.items.count()).toBe(1);
    expect(await getItemNote(item.id)).toEqual(note);
  });

  it('keeps a user-cleared cover blank', async () => {
    const browser = startWorker();
    const item = await savePage({ ...savedMetadata, coverUrl });
    await updateSavedPage(item.id, { coverUrl: '' });
    browser.extractCover();

    await browser.send({ type: 'DOTMARK_PREVIEW_CURRENT', ...request });

    expect(await db.items.get(item.id)).toMatchObject({ coverUrl: '', coverEdited: true });
  });

  it('looks for a missing cover when saving a note for an existing page', async () => {
    const browser = startWorker();
    const item = await savePage(savedMetadata);
    browser.extractCover();

    await expect(browser.send({ type: 'DOTMARK_SAVE_NOTE', ...request, ...noteEdits }))
      .resolves.toMatchObject({ ok: true, data: { itemId: item.id, ...noteEdits } });
    expect(await db.items.get(item.id)).toMatchObject({ coverUrl });
  });

  it('rejects preview output when the active tab changes during metadata extraction', async () => {
    const browser = startWorker();
    browser.query.mockResolvedValueOnce([tab]).mockResolvedValueOnce([{ ...tab, id: 7 }]);

    await expect(browser.send({ type: 'DOTMARK_PREVIEW_CURRENT', ...request }))
      .resolves.toEqual({ ok: false, error: 'STALE_PAGE' });
    expect(browser.executeScript).toHaveBeenCalledOnce();
  });

  it('keeps a draft from saving against the wrong page when its linked tab navigates', async () => {
    const browser = startWorker();
    browser.query.mockResolvedValueOnce([{ ...tab, url: 'https://example.com/other' }]);

    await expect(browser.send({ type: 'DOTMARK_SAVE_NOTE', ...request, handwrittenMd: 'Draft', displayMode: 'text' }))
      .resolves.toEqual({ ok: false, error: 'STALE_PAGE' });
    expect(browser.executeScript).not.toHaveBeenCalled();
    expect(await db.items.count()).toBe(0);
    expect(await db.notes.count()).toBe(0);
  });
});
