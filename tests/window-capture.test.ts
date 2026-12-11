import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invalidateCapturePreview } from '../src/background/collector';
import { recoverWindowCaptures, saveWindow, windowCaptureAlarm } from '../src/background/window-capture';
import { db } from '../src/core/db/database';
import { listDiagnostics } from '../src/core/db/library';

function createChromeEnv(tabs: Partial<chrome.tabs.Tab>[] = []) {
  const sessionData = new Map<string, unknown>();
  const setCalls: Record<string, unknown>[] = [];
  const removeCalls: string[] = [];
  const createAlarm = vi.fn().mockResolvedValue(undefined);
  const queryTabs = vi.fn().mockResolvedValue(tabs);
  const executeScript = vi.fn().mockResolvedValue([]);
  const contains = vi.fn().mockResolvedValue(false);
  const sendMessage = vi.fn().mockResolvedValue(undefined);

  const session = {
    get: vi.fn(async (key?: string) => {
      if (key === undefined) return Object.fromEntries(sessionData);
      return sessionData.has(key) ? { [key]: sessionData.get(key) } : {};
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      setCalls.push(structuredClone(items));
      for (const [k, v] of Object.entries(items)) sessionData.set(k, structuredClone(v));
    }),
    remove: vi.fn(async (key: string) => {
      removeCalls.push(key);
      sessionData.delete(key);
    }),
  };

  vi.stubGlobal('chrome', {
    runtime: { sendMessage },
    tabs: { query: queryTabs },
    alarms: { create: createAlarm },
    storage: { session },
    scripting: { executeScript },
    permissions: { contains },
  });

  return {
    sessionData,
    setCalls,
    removeCalls,
    createAlarm,
    queryTabs,
    executeScript,
    contains,
    sendMessage,
    session,
  };
}

afterEach(async () => {
  invalidateCapturePreview();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await db.items.clear();
  await db.notes.clear();
  await db.diagnostics.clear();
});

describe('window capture', () => {
  it('deduplicates open tabs by canonicalKey and skips non-web URLs before capturing', async () => {
    const env = createChromeEnv([
      { id: 1, url: 'chrome://extensions', title: 'Extensions' },
      { id: 2, url: 'https://www.example.com/post?utm_source=x', title: 'First Copy' },
      { id: 3, url: 'https://example.com/post#comments', title: 'Duplicate Copy' },
      { id: 4, url: 'https://second.example/page', title: 'Second Page' },
    ]);
    env.executeScript.mockImplementation(async ({ target }: { target: { tabId: number } }) => {
      if (target.tabId === 2) {
        return [{
          frameId: 0,
          result: {
            url: 'https://www.example.com/post?utm_source=x',
            title: 'First Copy',
            titleSource: 'dom-headline',
            summary: '',
            siteName: 'example.com',
            coverUrl: 'https://example.com/cover-1.webp',
            coverSource: 'share',
            faviconUrl: '',
          },
        }];
      }
      return [{
        frameId: 0,
        result: {
          url: 'https://second.example/page',
          title: 'Second Page',
          titleSource: 'dom-headline',
          summary: '',
          siteName: 'second.example',
          coverUrl: 'https://second.example/cover-2.webp',
          coverSource: 'share',
          faviconUrl: '',
        },
      }];
    });

    const count = await saveWindow(7);

    expect(count).toBe(2);
    expect(env.createAlarm).toHaveBeenCalledWith(windowCaptureAlarm, { delayInMinutes: 0.5 });
    expect(env.executeScript).toHaveBeenCalledTimes(2);
    expect(env.executeScript.mock.calls.map(([arg]) => arg.target.tabId)).toEqual([2, 4]);

    const items = await db.items.toArray();
    expect(items.map(item => item.title).sort()).toEqual(['First Copy', 'Second Page']);
    expect(env.sessionData.size).toBe(0);
    expect(env.removeCalls).toEqual(['dotmark.window-capture.7']);
  });

  it('captures fast tabs concurrently while a slow tab is still in-flight and preserves the in-flight tab in persisted remaining', async () => {
    const slowTab = Promise.withResolvers<[{ frameId: number; result: unknown }]>();
    const env = createChromeEnv([
      { id: 10, url: 'https://slow.example/article', title: 'Slow Tab' },
      { id: 11, url: 'https://fast-1.example/a', title: 'Fast 1' },
      { id: 12, url: 'https://fast-2.example/b', title: 'Fast 2' },
      { id: 13, url: 'https://fast-3.example/c', title: 'Fast 3' },
      { id: 14, url: 'https://fast-4.example/d', title: 'Fast 4' },
    ]);

    env.executeScript.mockImplementation(({ target }: { target: { tabId: number } }) => {
      if (target.tabId === 10) return slowTab.promise;
      const urlMap: Record<number, string> = {
        11: 'https://fast-1.example/a',
        12: 'https://fast-2.example/b',
        13: 'https://fast-3.example/c',
        14: 'https://fast-4.example/d',
      };
      const url = urlMap[target.tabId]!;
      return Promise.resolve([{
        frameId: 0,
        result: {
          url,
          title: `Title ${target.tabId}`,
          titleSource: 'dom-headline',
          summary: '',
          siteName: '',
          coverUrl: `${url}/cover.jpg`,
          coverSource: 'share',
          faviconUrl: '',
        },
      }]);
    });

    const savePromise = saveWindow(9);

    // All 4 fast tabs finish and are written to Dexie BEFORE the slow tab resolves!
    await vi.waitFor(async () => {
      expect(await db.items.count()).toBe(4);
    });
    const savedBeforeSlow = await db.items.toArray();
    expect(savedBeforeSlow.map(item => item.title).sort()).toEqual([
      'Title 11', 'Title 12', 'Title 13', 'Title 14',
    ]);

    // While slow tab 10 is still in-flight, persisted session state still retains ONLY tab 10 for crash recovery.
    await vi.waitFor(() => {
      const persisted = env.sessionData.get('dotmark.window-capture.9') as { remaining: { id?: number }[]; count: number } | undefined;
      expect(persisted?.count).toBe(4);
      expect(persisted?.remaining.map(t => t.id)).toEqual([10]);
    });

    slowTab.resolve([{
      frameId: 0,
      result: {
        url: 'https://slow.example/article',
        title: 'Slow Resolved',
        titleSource: 'dom-headline',
        summary: '',
        siteName: '',
        coverUrl: 'https://slow.example/cover.jpg',
        coverSource: 'share',
        faviconUrl: '',
      },
    }]);

    expect(await savePromise).toBe(5);
    expect(await db.items.count()).toBe(5);
    expect(env.sessionData.size).toBe(0);
  });

  it('completes saveWindow after quick save while running background enrichment bounded to concurrency 4 without unhandled rejections', async () => {
    const urls = Array.from({ length: 6 }, (_, i) => `https://enrich-${i + 1}.example/post`);
    const env = createChromeEnv(urls.map((url, i) => ({
      id: 100 + i,
      url,
      title: `Tab ${i + 1}`,
      discarded: true,
    })));
    env.contains.mockResolvedValue(true);

    let inFlightFetches = 0;
    let peakFetches = 0;
    const pendingFetches = new Map<string, ReturnType<typeof Promise.withResolvers<Response>>>();
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const href = String(input);
      inFlightFetches++;
      peakFetches = Math.max(peakFetches, inFlightFetches);
      const gate = Promise.withResolvers<Response>();
      pendingFetches.set(href, gate);
      return gate.promise.finally(() => { inFlightFetches--; });
    });
    vi.stubGlobal('fetch', fetchMock);

    // Quick save completes immediately even though all 6 enrichment fetches are still pending!
    const count = await saveWindow(12);
    expect(count).toBe(6);
    expect(await db.items.count()).toBe(6);

    // Wait until the bounded enrichment queue has saturated its 4 slots.
    await vi.waitFor(() => {
      expect(pendingFetches.size).toBe(4);
    });
    expect(peakFetches).toBe(4);
    expect(inFlightFetches).toBe(4);

    // Resolve the first 4 fetches (including one rejection to confirm no unhandled rejections),
    // which should allow the remaining 2 queued enrichments to start and finish.
    const firstFour = [...pendingFetches.entries()];
    firstFour[0]![1].reject(new Error('network failure'));
    for (const [href, gate] of firstFour.slice(1)) {
      gate.resolve(new Response(
        `<head><meta property="og:image" content="${href}/og.png"></head>`,
        { headers: { 'content-type': 'text/html' } },
      ));
    }

    await vi.waitFor(() => {
      expect(pendingFetches.size).toBe(6);
    });
    expect(peakFetches).toBeLessThanOrEqual(4);

    for (const [href, gate] of [...pendingFetches.entries()].slice(4)) {
      gate.resolve(new Response(
        `<head><meta property="og:image" content="${href}/og.png"></head>`,
        { headers: { 'content-type': 'text/html' } },
      ));
    }

    await vi.waitFor(async () => {
      const items = await db.items.toArray();
      const enrichedCovers = items.filter(item => item.coverUrl.endsWith('/og.png'));
      expect(enrichedCovers).toHaveLength(5);
    });

    const diagnostics = await listDiagnostics();
    expect(diagnostics.some(entry => entry.event === 'capture' && entry.detail === 'server')).toBe(true);
    expect(env.sendMessage).toHaveBeenCalledWith({ type: 'DOTMARK_LIBRARY_CHANGED' });
  });

  it('recovers persisted remaining tabs after a crash and logs tab-failed without blocking other tabs', async () => {
    const env = createChromeEnv();
    env.sessionData.set('dotmark.window-capture.55', {
      count: 1,
      remaining: [
        { id: 201, url: 'chrome://invalid-tab', title: 'Bad' },
        { id: 202, url: 'https://recover-1.example/a?utm_medium=email', title: 'Recover 1', discarded: true },
        { id: 203, url: 'https://recover-1.example/a#dup', title: 'Recover 1 Dup', discarded: true },
        { id: 204, url: 'https://recover-2.example/b', title: 'Recover 2', discarded: true },
      ],
    });

    const changed = await recoverWindowCaptures();

    expect(changed).toBe(true);
    expect(env.createAlarm).toHaveBeenCalledWith(windowCaptureAlarm, { delayInMinutes: 0.5 });
    expect(env.sessionData.size).toBe(0);

    const items = await db.items.toArray();
    expect(items.map(item => item.title).sort()).toEqual(['Recover 1', 'Recover 2']);

    const diagnostics = await listDiagnostics();
    expect(diagnostics.some(entry => entry.event === 'save-window' && entry.detail === 'tab-failed')).toBe(true);
  });

  it('coalesces overlapping session storage writes without racing remove', async () => {
    const slowTab = Promise.withResolvers<[{ frameId: number; result: unknown }]>();
    const env = createChromeEnv([
      { id: 300, url: 'https://slow-coalesce.example/0', title: 'Slow 0' },
      { id: 301, url: 'https://fast-coalesce.example/1', title: 'Fast 1', discarded: true },
      { id: 302, url: 'https://fast-coalesce.example/2', title: 'Fast 2', discarded: true },
      { id: 303, url: 'https://fast-coalesce.example/3', title: 'Fast 3', discarded: true },
      { id: 304, url: 'https://fast-coalesce.example/4', title: 'Fast 4', discarded: true },
    ]);

    env.executeScript.mockImplementation(({ target }: { target: { tabId: number } }) => {
      if (target.tabId === 300) return slowTab.promise;
      return Promise.resolve([]);
    });

    let activeSets = 0;
    let maxConcurrentSets = 0;
    const holdPersist = Promise.withResolvers<void>();
    let setCount = 0;
    env.session.set.mockImplementation(async (items: Record<string, unknown>) => {
      setCount++;
      activeSets++;
      maxConcurrentSets = Math.max(maxConcurrentSets, activeSets);
      try {
        // Hold the first incremental persist so subsequent fast tabs finish while it is in-flight.
        if (setCount === 2) await holdPersist.promise;
        env.setCalls.push(structuredClone(items));
        for (const [k, v] of Object.entries(items)) env.sessionData.set(k, structuredClone(v));
      } finally {
        activeSets--;
      }
    });

    const savePromise = saveWindow(88);

    // Wait until all 4 fast discarded tabs have been saved into Dexie while set #2 is still held.
    await vi.waitFor(async () => {
      expect(await db.items.count()).toBe(4);
      expect(setCount).toBe(2);
    });

    // Release the held persist: the 3 additional completions should coalesce into a single follow-up write.
    holdPersist.resolve();
    await vi.waitFor(() => {
      const persisted = env.sessionData.get('dotmark.window-capture.88') as { remaining: { id?: number }[]; count: number } | undefined;
      expect(persisted?.count).toBe(4);
      expect(persisted?.remaining.map(t => t.id)).toEqual([300]);
    });
    expect(maxConcurrentSets).toBe(1);
    // Initial persist (1) + first incremental persist (2) + one coalesced follow-up persist (3), not 5 separate writes.
    expect(setCount).toBeLessThanOrEqual(3);

    slowTab.resolve([{
      frameId: 0,
      result: {
        url: 'https://slow-coalesce.example/0',
        title: 'Slow 0 Done',
        titleSource: 'dom-headline',
        summary: '',
        siteName: '',
        coverUrl: 'https://slow-coalesce.example/cover.png',
        coverSource: 'share',
        faviconUrl: '',
      },
    }]);

    expect(await savePromise).toBe(5);
    expect(env.sessionData.size).toBe(0);
    expect(env.removeCalls).toEqual(['dotmark.window-capture.88']);
  });
});
