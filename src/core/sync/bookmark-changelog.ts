import { readJsonLocalHandle, writeJsonLocalHandle } from '../db/library';
import { createAsyncMutex, finiteTime, isWebLockHeld, withWebLock } from './shared';
import type { BrowserBookmarkChangeEvent } from './types';

type TreeNode = chrome.bookmarks.BookmarkTreeNode;

export const BOOKMARK_SYNC_LOCK_NAME = 'dotmark:bookmark-sync';
export const BOOKMARK_CHANGELOG_LOCK_NAME = 'dotmark:bookmark-changelog';
export const BROWSER_BOOKMARK_CHANGELOG_ID = 'bookmark-browser-changelog';
export const ECHO_GUARD_HANDLE_ID = 'bookmark-sync-echo-guard';
export const ECHO_GUARD_TTL_MS = 1_500;
export const MAX_CHANGELOG_ENTRIES = 2000;

let syncLocked = false;
const runChangeLogSerialized = createAsyncMutex();

export function isBookmarkSyncLocked(): boolean {
  return syncLocked;
}

export function setBookmarkSyncLocked(locked: boolean): void {
  syncLocked = locked;
}

export async function isCrossTabBookmarkSyncActive(): Promise<boolean> {
  if (syncLocked) return true;
  return isWebLockHeld(BOOKMARK_SYNC_LOCK_NAME);
}

function enqueueChangeLogWrite(task: () => Promise<void>): Promise<void> {
  return runChangeLogSerialized(() => withWebLock(BOOKMARK_CHANGELOG_LOCK_NAME, task)).catch(() => {});
}

export async function getBrowserBookmarkChangeLog(): Promise<Record<string, BrowserBookmarkChangeEvent>> {
  const parsed = await readJsonLocalHandle<Record<string, unknown>>(BROWSER_BOOKMARK_CHANGELOG_ID);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const clean: Record<string, BrowserBookmarkChangeEvent> = {};
  for (const [id, value] of Object.entries(parsed)) {
    if (!value || typeof value !== 'object') continue;
    const row = value as Partial<BrowserBookmarkChangeEvent>;
    if ((row.kind === 'created' || row.kind === 'changed' || row.kind === 'moved' || row.kind === 'removed')
      && typeof row.at === 'number' && Number.isFinite(row.at) && row.at > 0) {
      clean[id] = { kind: row.kind, at: row.at };
    }
  }
  return clean;
}

type EchoGuardPayload = {
  until?: number;
  clearAll?: boolean;
  /** Expected self-echo events keyed by `${kind}:${chromeBookmarkId}` -> remaining count. */
  expected?: Record<string, number>;
};

async function consumeGuardedEchoEvent(
  chromeBookmarkId: string,
  kind: BrowserBookmarkChangeEvent['kind'],
  now: number,
): Promise<boolean> {
  const parsed = await readJsonLocalHandle<EchoGuardPayload>(ECHO_GUARD_HANDLE_ID);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  if (typeof parsed.until !== 'number' || now > parsed.until) return false;
  if (parsed.clearAll) return true;
  const key = `${kind}:${chromeBookmarkId}`;
  const remaining = parsed.expected?.[key] ?? 0;
  if (remaining <= 0) return false;
  const nextExpected = { ...parsed.expected };
  if (remaining <= 1) delete nextExpected[key];
  else nextExpected[key] = remaining - 1;
  await writeJsonLocalHandle(ECHO_GUARD_HANDLE_ID, { until: parsed.until, expected: nextExpected });
  return true;
}

export async function setEchoGuard(
  events: Array<{ id: string; kind: BrowserBookmarkChangeEvent['kind'] }>,
  options: { clearAll?: boolean; now?: number } = {},
): Promise<void> {
  const until = (options.now ?? Date.now()) + ECHO_GUARD_TTL_MS;
  if (options.clearAll) {
    await writeJsonLocalHandle(ECHO_GUARD_HANDLE_ID, { until, clearAll: true } satisfies EchoGuardPayload);
    return;
  }
  if (!events.length) return;
  const expected: Record<string, number> = {};
  for (const event of events) {
    const key = `${event.kind}:${event.id}`;
    expected[key] = (expected[key] ?? 0) + 1;
  }
  await writeJsonLocalHandle(ECHO_GUARD_HANDLE_ID, { until, expected } satisfies EchoGuardPayload);
}

export function recordBrowserBookmarkEvent(
  chromeBookmarkId: string,
  kind: BrowserBookmarkChangeEvent['kind'],
  at = Date.now(),
): Promise<void> {
  if (!chromeBookmarkId || syncLocked) return Promise.resolve();
  return enqueueChangeLogWrite(async () => {
    if (await isCrossTabBookmarkSyncActive()) return;
    if (await consumeGuardedEchoEvent(chromeBookmarkId, kind, Date.now())) return;
    const current = await getBrowserBookmarkChangeLog();
    current[chromeBookmarkId] = { kind, at };
    const entries = Object.entries(current);
    if (entries.length > MAX_CHANGELOG_ENTRIES) {
      entries.sort((first, second) => second[1].at - first[1].at);
      await writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, Object.fromEntries(entries.slice(0, MAX_CHANGELOG_ENTRIES)));
      return;
    }
    await writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, current);
  });
}

export async function pruneBrowserBookmarkChangeLog(consumedIds: Iterable<string>): Promise<void> {
  const toRemove = new Set(consumedIds);
  if (!toRemove.size) return;
  await enqueueChangeLogWrite(async () => {
    const current = await getBrowserBookmarkChangeLog();
    let changed = false;
    for (const id of toRemove) {
      if (id in current) {
        delete current[id];
        changed = true;
      }
    }
    if (changed) {
      await writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, current);
    }
  });
}

export async function clearBrowserBookmarkChangeLog(): Promise<void> {
  await enqueueChangeLogWrite(async () => {
    await writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, {});
  });
}

function collectBookmarkIdsInSubtree(node: TreeNode, out: string[]) {
  if (node.url !== undefined) {
    out.push(node.id);
    return;
  }
  for (const child of node.children ?? []) {
    collectBookmarkIdsInSubtree(child, out);
  }
}

// Tracks real-time browser bookmark edits, moves, and deletions (while ignoring DotMark's own sync writes)
// so bidirectional timestamp reconciliation knows exact modification/deletion times.
export function initBrowserBookmarkChangeTracking(bookmarksApi = globalThis.chrome?.bookmarks): () => void {
  if (!bookmarksApi) return () => {};

  const recordSubtreeOrNode = (id: string, kind: 'changed' | 'moved', at: number) => {
    if (typeof bookmarksApi.getSubTree === 'function') {
      void bookmarksApi.getSubTree(id).then(nodes => {
        const node = nodes?.[0];
        if (!node) {
          void recordBrowserBookmarkEvent(id, kind, at);
          return;
        }
        const ids: string[] = [];
        collectBookmarkIdsInSubtree(node, ids);
        if (ids.length > 0) {
          for (const childId of ids) void recordBrowserBookmarkEvent(childId, kind, at);
          return;
        }
        void recordBrowserBookmarkEvent(id, kind, at);
      }).catch(() => {
        void recordBrowserBookmarkEvent(id, kind, at);
      });
      return;
    }
    void recordBrowserBookmarkEvent(id, kind, at);
  };

  const onCreated = (id: string, node: TreeNode) => {
    if (node.url !== undefined) void recordBrowserBookmarkEvent(id, 'created', finiteTime(node.dateAdded, Date.now()));
  };
  const onChanged = (id: string) => {
    recordSubtreeOrNode(id, 'changed', Date.now());
  };
  const onMoved = (id: string) => {
    recordSubtreeOrNode(id, 'moved', Date.now());
  };
  const onRemoved = (id: string, removeInfo: { node?: TreeNode }) => {
    const now = Date.now();
    if (removeInfo?.node) {
      const ids: string[] = [];
      collectBookmarkIdsInSubtree(removeInfo.node, ids);
      if (ids.length > 0) {
        for (const removedId of ids) void recordBrowserBookmarkEvent(removedId, 'removed', now);
        return;
      }
    }
    void recordBrowserBookmarkEvent(id, 'removed', now);
  };

  bookmarksApi.onCreated?.addListener(onCreated);
  bookmarksApi.onChanged?.addListener(onChanged);
  bookmarksApi.onMoved?.addListener(onMoved);
  bookmarksApi.onRemoved?.addListener(onRemoved);

  return () => {
    bookmarksApi.onCreated?.removeListener(onCreated);
    bookmarksApi.onChanged?.removeListener(onChanged);
    bookmarksApi.onMoved?.removeListener(onMoved);
    bookmarksApi.onRemoved?.removeListener(onRemoved);
  };
}
