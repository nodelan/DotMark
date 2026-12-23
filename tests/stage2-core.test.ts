import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invalidateCapturePreview } from '../src/background/collector';
import { saveWindow } from '../src/background/window-capture';
import { db } from '../src/core/db/database';
import { applyRemoteBoardMerge } from '../src/core/db/library';
import type { NoteAnchor } from '../src/core/db/types';
import { formatHlc, resetHlcState } from '../src/core/sync/board-merge';
import {
  createCrossTabMutex, DAY_MS, escapeHtml, findBookmarksBarNode, normalizeEol,
  notifyLibraryChanged, parseNonNegativeId, sanitizeNoteAnchors, stableJson, webUrl,
} from '../src/core/sync/shared';
import type { BoardSyncSnapshot } from '../src/core/sync/types';

afterEach(async () => {
  invalidateCapturePreview();
  resetHlcState();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await db.projects.clear();
  await db.items.clear();
  await db.notes.clear();
  await db.localHandles.clear();
  await db.outbox.clear();
  await db.diagnostics.clear();
});

describe('stage2 bug regressions', () => {
  it('sanitizes remote coverUrl, faviconUrl, and note anchors in applyRemoteBoardMerge', async () => {
    const ts = 1_750_000_000_000;
    const clk = formatHlc(ts, 0, 'remote-cloud');
    const maliciousAnchors: unknown[] = [
      {
        blockId: 'B1',
        point: 'Valid anchor with data image',
        exactQuote: 'Hello world',
        textFragmentUrl: 'https://example.org/post#:~:text=Hello%20world',
        imageUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
      },
      {
        blockId: 'B2',
        point: 'Valid anchor with web image',
        exactQuote: 'Second paragraph',
        textFragmentUrl: 'https://example.org/post#:~:text=Second%20paragraph',
        imageUrl: 'https://cdn.example.org/pic.webp',
      },
      {
        blockId: 'B3',
        point: 'Malformed anchor missing quote',
      },
    ];

    const snapshot: BoardSyncSnapshot = {
      projects: [],
      items: [{
        id: 'item-remote-1',
        entryType: 'webpage',
        url: 'https://example.org/post',
        canonicalKey: 'https://example.org/post',
        title: 'Remote Article',
        summary: 'Summary',
        siteName: 'example.org',
        coverUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==',
        faviconUrl: 'blob:https://example.org/fake-blob',
        titleEdited: false,
        summaryEdited: false,
        projectId: null,
        readState: 'unread',
        readAt: null,
        sortOrder: ts,
        savedAt: ts,
        createdAt: ts,
        updatedAt: ts,
        archivedAt: null,
        deletedAt: null,
        aiSuggestion: null,
        fieldClock: { coverUrl: clk, faviconUrl: clk },
      }],
      notes: [{
        id: 'note-remote-1',
        itemId: 'item-remote-1',
        sourceUrl: 'https://example.org/post',
        handwrittenMd: 'Remote notes',
        aiSummaryMd: '',
        displayMode: 'text',
        anchors: maliciousAnchors as NoteAnchor[],
        baseVersion: null,
        conflictCopyMd: null,
        createdAt: ts,
        updatedAt: ts,
        deletedAt: null,
        fieldClock: { handwrittenMd: clk, anchors: clk },
      }],
      purges: [],
    };

    await applyRemoteBoardMerge(snapshot, { origin: 'remote-cloud', now: ts });

    const storedItem = await db.items.get('item-remote-1');
    expect(storedItem?.coverUrl).toBe('');
    expect(storedItem?.faviconUrl).toBe('');

    const storedNote = await db.notes.get('note-remote-1');
    expect(storedNote?.anchors).toEqual([
      {
        blockId: 'B1',
        point: 'Valid anchor with data image',
        exactQuote: 'Hello world',
        textFragmentUrl: 'https://example.org/post#:~:text=Hello%20world',
      },
      {
        blockId: 'B2',
        point: 'Valid anchor with web image',
        exactQuote: 'Second paragraph',
        textFragmentUrl: 'https://example.org/post#:~:text=Second%20paragraph',
        imageUrl: 'https://cdn.example.org/pic.webp',
      },
    ]);
  });

  it('clears window-capture session key when all workers finish even if an intermediate session.set failed', async () => {
    const sessionData = new Map<string, unknown>();
    const removeCalls: string[] = [];
    let setCount = 0;

    const session = {
      get: vi.fn(async (key?: string) => {
        if (key === undefined) return Object.fromEntries(sessionData);
        return sessionData.has(key) ? { [key]: sessionData.get(key) } : {};
      }),
      set: vi.fn(async (items: Record<string, unknown>) => {
        setCount++;
        // First set is the initial job persistence; second set is the intermediate persist during capture.
        if (setCount === 2) throw new Error('SESSION_QUOTA_EXCEEDED');
        for (const [k, v] of Object.entries(items)) sessionData.set(k, structuredClone(v));
      }),
      remove: vi.fn(async (key: string) => {
        removeCalls.push(key);
        sessionData.delete(key);
      }),
    };

    const slowTab = Promise.withResolvers<[{ frameId: number; result: unknown }]>();
    vi.stubGlobal('chrome', {
      runtime: { sendMessage: vi.fn().mockResolvedValue(undefined) },
      tabs: {
        query: vi.fn().mockResolvedValue([
          { id: 1, url: 'https://fast.example/one', title: 'Fast One' },
          { id: 2, url: 'https://slow.example/two', title: 'Slow Two' },
        ]),
      },
      alarms: { create: vi.fn().mockResolvedValue(undefined) },
      storage: { session },
      scripting: {
        executeScript: vi.fn(async ({ target }: { target: { tabId: number } }) => {
          if (target.tabId === 1) {
            return [{
              frameId: 0,
              result: {
                url: 'https://fast.example/one',
                title: 'Fast One',
                titleSource: 'dom-headline',
                summary: '',
                siteName: 'fast.example',
                coverUrl: 'https://fast.example/c1.jpg',
                coverSource: 'share',
                faviconUrl: '',
              },
            }];
          }
          return slowTab.promise;
        }),
      },
      permissions: { contains: vi.fn().mockResolvedValue(false) },
    });

    const jobPromise = saveWindow(42);
    // Let fast tab complete and trigger intermediate session.set (which throws), then finish slow tab.
    await new Promise(resolve => setTimeout(resolve, 40));
    slowTab.resolve([{
      frameId: 0,
      result: {
        url: 'https://slow.example/two',
        title: 'Slow Two',
        titleSource: 'dom-headline',
        summary: '',
        siteName: 'slow.example',
        coverUrl: 'https://slow.example/c2.jpg',
        coverSource: 'share',
        faviconUrl: '',
      },
    }]);

    await expect(jobPromise).resolves.toBe(2);
    expect(removeCalls).toEqual(['dotmark.window-capture.42']);
    expect(sessionData.has('dotmark.window-capture.42')).toBe(false);
    expect((await db.items.toArray()).length).toBe(2);
    expect((await db.diagnostics.toArray()).filter(entry => entry.event === 'save-window')).toEqual([
      expect.objectContaining({ event: 'save-window', detail: 'recovery-failed' }),
    ]);
  });

  it('provides consistent centralized primitives in sync/shared.ts', async () => {
    expect(DAY_MS).toBe(86_400_000);
    expect(normalizeEol('a\r\nb\r\nc')).toBe('a\nb\nc');
    expect(escapeHtml(`<a href="x">&'test'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&amp;&#39;test&#39;&lt;/a&gt;');
    expect(parseNonNegativeId(0)).toBe(0);
    expect(parseNonNegativeId(7)).toBe(7);
    expect(parseNonNegativeId(-1)).toBeUndefined();
    expect(parseNonNegativeId(1.5)).toBeUndefined();
    expect(parseNonNegativeId('1')).toBeUndefined();
    expect(stableJson({ b: 2, a: 1, ignored: undefined })).toBe('{"a":1,"b":2}');
    expect(webUrl('https://example.org/a')?.href).toBe('https://example.org/a');
    expect(webUrl('data:image/png;base64,AA')).toBeUndefined();
    expect(webUrl('https://user:pass@example.org/')).toBeUndefined();
    expect(findBookmarksBarNode([
      { id: '1', folderType: 'other' },
      { id: '42', folderType: 'bookmarks-bar' },
    ])?.id).toBe('42');
    expect(findBookmarksBarNode([{ id: '2' }, { id: '1' }])?.id).toBe('1');
    expect(sanitizeNoteAnchors([
      { blockId: 'B1', point: 'P', exactQuote: 'Q', textFragmentUrl: 'https://e.co', imageUrl: 'data:image/png;base64,x' },
      { blockId: '', point: 'P', exactQuote: 'Q', textFragmentUrl: 'https://e.co' },
    ])).toEqual([{ blockId: 'B1', point: 'P', exactQuote: 'Q', textFragmentUrl: 'https://e.co' }]);

    const sendMessage = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('chrome', { runtime: { sendMessage } });
    notifyLibraryChanged();
    expect(sendMessage).toHaveBeenCalledWith({ type: 'DOTMARK_LIBRARY_CHANGED' });

    const request = vi.fn(async (_name: string, cb: (lock: unknown) => Promise<unknown>) => cb({}));
    vi.stubGlobal('navigator', { locks: { request } });
    const mutex = createCrossTabMutex('dotmark:test-mutex');
    const order: number[] = [];
    await Promise.all([
      mutex(async () => { await Promise.resolve(); order.push(1); }),
      mutex(async () => { order.push(2); }),
    ]);
    expect(order).toEqual([1, 2]);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
