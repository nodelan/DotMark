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

  it('saves a bookmark to Unsorted and enriches cover, summary and favicon from authorized HTML head', async () => {
    const browser = startWorker();
    const bookmarkUrl = 'https://docs.example/guide';
    const bookmarkCover = 'https://docs.example/assets/hero.png';
    const bookmarkIcon = 'https://docs.example/assets/icon.png';
    browser.query.mockResolvedValue([]);
    browser.contains.mockResolvedValueOnce(true);
    browser.fetch.mockResolvedValueOnce(new Response(
      `<head>
        <title>Server Title</title>
        <meta property="og:site_name" content="Docs Hub">
        <meta property="og:description" content="Complete reference guide.">
        <meta property="og:image" content="${bookmarkCover}">
        <link rel="icon" href="${bookmarkIcon}">
      </head>`,
      { headers: { 'content-type': 'text/html; charset=utf-8' } },
    ));

    const reply = await browser.send({
      type: 'DOTMARK_SAVE_BOOKMARK',
      url: bookmarkUrl,
      title: 'My Custom Bookmark',
      projectId: null,
    }) as { ok: true; data: { itemId: string; alreadyInBoard: boolean } };
    expect(reply.ok).toBe(true);
    expect(reply.data.alreadyInBoard).toBe(false);

    await vi.waitFor(async () => {
      const saved = await db.items.get(reply.data.itemId);
      expect(saved?.coverUrl).toBe(bookmarkCover);
      expect(saved?.summary).toBe('Complete reference guide.');
    });
    const enriched = await db.items.get(reply.data.itemId);
    expect(enriched).toMatchObject({
      title: 'My Custom Bookmark',
      projectId: null,
      siteName: 'Docs Hub',
      coverUrl: bookmarkCover,
      faviconUrl: bookmarkIcon,
    });
    expect(browser.fetch).toHaveBeenCalledWith(bookmarkUrl, expect.objectContaining({
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'manual',
    }));
  });

  it('saves a bookmark without network fetch when host permission is denied and preserves existing board items', async () => {
    const browser = startWorker();
    const bookmarkUrl = 'https://private.example/item';
    browser.query.mockResolvedValue([]);
    browser.contains.mockResolvedValue(false);

    const first = await browser.send({
      type: 'DOTMARK_SAVE_BOOKMARK',
      url: bookmarkUrl,
      title: 'Private Link',
      projectId: null,
    }) as { ok: true; data: { itemId: string; alreadyInBoard: boolean } };
    expect(first.ok).toBe(true);
    expect(first.data.alreadyInBoard).toBe(false);
    await vi.waitFor(() => expect(browser.contains).toHaveBeenCalledTimes(1));
    expect(browser.fetch).not.toHaveBeenCalled();
    expect(await db.items.get(first.data.itemId)).toMatchObject({
      title: 'Private Link',
      projectId: null,
      coverUrl: '',
      summary: '',
      faviconUrl: '',
    });

    // Move item into a project and send DOTMARK_SAVE_BOOKMARK again: must not overwrite its projectId.
    await db.items.update(first.data.itemId, { projectId: 'proj-existing' });
    const duplicate = await browser.send({
      type: 'DOTMARK_SAVE_BOOKMARK',
      url: bookmarkUrl,
      title: 'Private Link',
      projectId: null,
    }) as { ok: true; data: { itemId: string; alreadyInBoard: boolean } };
    expect(duplicate).toEqual({ ok: true, data: { itemId: first.data.itemId, alreadyInBoard: true } });
    expect((await db.items.get(first.data.itemId))?.projectId).toBe('proj-existing');
  });

  it('backfills missing cover and summary when a saved card finishes loading in a tab', async () => {
    const browser = startWorker();
    const item = await savePage({
      url: 'https://spa.example/page',
      title: 'SPA Bookmark',
      summary: '',
      siteName: 'spa.example',
      coverUrl: '',
      faviconUrl: '',
    }, null);
    const loadedTab = {
      id: 42,
      windowId: 2,
      url: item.url,
      title: 'SPA Rendered Title',
      favIconUrl: 'https://spa.example/icon.png',
      status: 'complete',
    };
    browser.executeScript.mockImplementation(async (injection: { files?: string[] }) => {
      if (injection.files?.includes('metadata-extractor.js')) {
        return [{
          frameId: 0,
          result: {
            url: item.url,
            title: 'SPA Rendered Title',
            titleSource: 'dom-headline',
            summary: 'Rendered SPA summary text.',
            siteName: 'SPA Site',
            coverUrl: 'https://spa.example/hero.jpg',
            coverSource: 'share',
            faviconUrl: 'https://spa.example/icon.png',
          },
        }];
      }
      return [{ frameId: 0, documentId: 'doc-1' }];
    });

    const onUpdatedListener = browser.onUpdated.addListener.mock.calls[0]?.[0];
    expect(onUpdatedListener).toBeDefined();
    onUpdatedListener!(loadedTab.id, { status: 'complete' }, loadedTab as chrome.tabs.Tab);

    await vi.waitFor(async () => {
      const updated = await db.items.get(item.id);
      expect(updated?.coverUrl).toBe('https://spa.example/hero.jpg');
      expect(updated?.summary).toBe('Rendered SPA summary text.');
    });
    expect(await db.items.get(item.id)).toMatchObject({
      title: 'SPA Rendered Title',
      siteName: 'SPA Site',
      faviconUrl: 'https://spa.example/icon.png',
    });
  });

  it('skips metadata re-injection when title, summary, and cover are already populated, fills missing metadata, and protects existing summaries/covers', async () => {
    const browser = startWorker();
    const completeItem = await savePage({
      url: 'https://news.example/story',
      title: 'Old Headline',
      summary: 'Existing summary.',
      siteName: 'News',
      coverUrl: 'https://news.example/old.jpg',
      faviconUrl: 'https://news.example/old-icon.png',
    }, null);
    // User manually edits ONLY the title; summary and cover are already populated.
    await updateSavedPage(completeItem.id, { title: 'My Custom Title' });

    const missingItem = await savePage({
      url: 'https://news.example/missing-meta',
      title: 'Initial Headline',
      summary: '',
      siteName: 'news.example',
      coverUrl: '',
      faviconUrl: '',
    }, null);

    const updatedTab = {
      id: 43,
      windowId: 2,
      url: completeItem.url,
      title: 'Fresh Headline',
      favIconUrl: 'https://news.example/new-icon.png',
      status: 'complete',
    };
    const missingTab = {
      id: 44,
      windowId: 2,
      url: missingItem.url,
      title: 'Missing Meta Headline',
      favIconUrl: 'https://news.example/missing-icon.png',
      status: 'complete',
    };
    browser.executeScript.mockImplementation(async (injection: { target?: { tabId?: number }; files?: string[] }) => {
      if (injection.files?.includes('metadata-extractor.js')) {
        if (injection.target?.tabId === missingTab.id) {
          return [{
            frameId: 0,
            result: {
              url: missingItem.url,
              title: 'Filled Headline',
              titleSource: 'dom-headline',
              summary: 'Filled live summary.',
              siteName: 'Daily News',
              coverUrl: 'https://news.example/filled.jpg',
              coverSource: 'share',
              faviconUrl: 'https://news.example/missing-icon.png',
            },
          }];
        }
        return [{
          frameId: 0,
          result: {
            url: completeItem.url,
            title: 'Fresh Headline',
            titleSource: 'dom-headline',
            summary: 'Updated live summary.',
            siteName: 'Daily News',
            coverUrl: 'https://news.example/new.jpg',
            coverSource: 'share',
            faviconUrl: 'https://news.example/new-icon.png',
          },
        }];
      }
      return [{ frameId: 0, documentId: 'doc-2' }];
    });

    const onUpdatedListener = browser.onUpdated.addListener.mock.calls[0]?.[0];
    onUpdatedListener!(updatedTab.id, { status: 'complete' }, updatedTab as chrome.tabs.Tab);
    await new Promise(resolve => setTimeout(resolve, 25));

    // Must NOT inject metadata-extractor.js or churn already-populated summary/cover.
    expect(browser.executeScript).not.toHaveBeenCalledWith(expect.objectContaining({ files: ['metadata-extractor.js'] }));
    expect(await db.items.get(completeItem.id)).toMatchObject({
      title: 'My Custom Title',
      titleEdited: true,
      summary: 'Existing summary.',
      coverUrl: 'https://news.example/old.jpg',
    });

    // Missing summary/cover and unedited title ARE filled on open.
    onUpdatedListener!(missingTab.id, { status: 'complete' }, missingTab as chrome.tabs.Tab);
    await vi.waitFor(async () => {
      const filled = await db.items.get(missingItem.id);
      expect(filled?.coverUrl).toBe('https://news.example/filled.jpg');
      expect(filled?.summary).toBe('Filled live summary.');
    });
    expect(await db.items.get(missingItem.id)).toMatchObject({
      title: 'Filled Headline',
      summary: 'Filled live summary.',
      coverUrl: 'https://news.example/filled.jpg',
      siteName: 'Daily News',
      faviconUrl: 'https://news.example/missing-icon.png',
    });

    // When coverUrl is missing while summary is already populated (e.g., AI summary), backfill ONLY the missing cover without wiping the summary.
    const aiSummarized = await savePage({
      url: 'https://news.example/ai-story',
      title: 'AI Story',
      summary: 'Concise AI summary.',
      siteName: 'News',
      coverUrl: '',
      faviconUrl: '',
    }, null);
    const aiTab = {
      id: 45,
      windowId: 2,
      url: aiSummarized.url,
      title: 'AI Story',
      favIconUrl: 'https://news.example/icon.png',
      status: 'complete',
    };
    browser.executeScript.mockImplementation(async (injection: { files?: string[] }) => {
      if (injection.files?.includes('metadata-extractor.js')) {
        return [{
          frameId: 0,
          result: {
            url: aiSummarized.url,
            title: 'AI Story',
            titleSource: 'dom-headline',
            summary: 'Raw meta description that must not overwrite AI summary.',
            siteName: 'News',
            coverUrl: 'https://news.example/backfilled-cover.jpg',
            coverSource: 'share',
            faviconUrl: 'https://news.example/icon.png',
          },
        }];
      }
      return [{ frameId: 0, documentId: 'doc-3' }];
    });

    onUpdatedListener!(aiTab.id, { status: 'complete' }, aiTab as chrome.tabs.Tab);
    await vi.waitFor(async () => {
      expect((await db.items.get(aiSummarized.id))?.coverUrl).toBe('https://news.example/backfilled-cover.jpg');
    });
    expect((await db.items.get(aiSummarized.id))?.summary).toBe('Concise AI summary.');
  });
});
