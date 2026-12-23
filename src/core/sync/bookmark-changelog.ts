import { readJsonLocalHandle, writeJsonLocalHandle } from '../db/library';
import { asRecord, createCrossTabMutex, finiteTime, isWebLockHeld, nullableFiniteTime } from './shared';
import type { BrowserBookmarkChangeEvent } from './types';

type TreeNode = chrome.bookmarks.BookmarkTreeNode;
type ChangeKind = BrowserBookmarkChangeEvent['kind'];
type EchoGuardPayload = { until?: number; clearAll?: boolean; expected?: Record<string, number> };

export const BOOKMARK_SYNC_LOCK_NAME = 'dotmark:bookmark-sync';
const BOOKMARK_CHANGELOG_LOCK_NAME = 'dotmark:bookmark-changelog';
const BROWSER_BOOKMARK_CHANGELOG_ID = 'bookmark-browser-changelog';
const ECHO_GUARD_HANDLE_ID = 'bookmark-sync-echo-guard';
const ECHO_GUARD_TTL_MS = 1_500;
const MAX_CHANGELOG_ENTRIES = 2000;
const COALESCE_FLUSH_MS = 50;

const VALID_KINDS = new Set<ChangeKind>(['created', 'changed', 'moved', 'removed']);
let syncLocked = false;
const withChangeLogLock = createCrossTabMutex(BOOKMARK_CHANGELOG_LOCK_NAME);
const enqueueChangeLogWrite = (task: () => Promise<void>): Promise<void> => withChangeLogLock(task).catch(() => {});

// Coalesce bursty Chrome bookmark events (e.g. Chrome Sync / native import) into batched IDB writes.
const pendingEventBuffer = new Map<string, { id: string; kind: ChangeKind; at: number }>();
let coalesceTimer: ReturnType<typeof setTimeout> | undefined;
let activeFlush: Promise<void> | undefined;

export const isBookmarkSyncLocked = (): boolean => syncLocked;
export const setBookmarkSyncLocked = (locked: boolean): void => { syncLocked = locked; };
export const isCrossTabBookmarkSyncActive = async (): Promise<boolean> => syncLocked || isWebLockHeld(BOOKMARK_SYNC_LOCK_NAME);

async function readChangeLogDirect(): Promise<Record<string, BrowserBookmarkChangeEvent>> {
  const parsed = asRecord(await readJsonLocalHandle<unknown>(BROWSER_BOOKMARK_CHANGELOG_ID));
  if (!parsed) return {};
  const clean: Record<string, BrowserBookmarkChangeEvent> = {};
  for (const [id, value] of Object.entries(parsed)) {
    const row = asRecord(value);
    const kind = row?.kind as ChangeKind | undefined;
    const at = nullableFiniteTime(row?.at);
    if (kind && VALID_KINDS.has(kind) && at !== null) clean[id] = { kind, at };
  }
  return clean;
}

export async function getBrowserBookmarkChangeLog(): Promise<Record<string, BrowserBookmarkChangeEvent>> {
  await flushBrowserBookmarkChangeLog();
  return readChangeLogDirect();
}

async function consumeGuardedEchoEventsBatch(
  batch: Array<{ id: string; kind: ChangeKind; at: number }>,
  now: number,
): Promise<Array<{ id: string; kind: ChangeKind; at: number }>> {
  const parsed = asRecord(await readJsonLocalHandle<EchoGuardPayload>(ECHO_GUARD_HANDLE_ID)) as EchoGuardPayload | undefined;
  if (!parsed || typeof parsed.until !== 'number' || now > parsed.until) return batch;
  if (parsed.clearAll) return [];
  const nextExpected = { ...parsed.expected };
  const unguarded: Array<{ id: string; kind: ChangeKind; at: number }> = [];
  let changed = false;
  for (const item of batch) {
    const key = `${item.kind}:${item.id}`;
    const remaining = nextExpected[key] ?? 0;
    if (remaining > 0) {
      if (remaining <= 1) delete nextExpected[key]; else nextExpected[key] = remaining - 1;
      changed = true;
    } else {
      unguarded.push(item);
    }
  }
  if (changed) await writeJsonLocalHandle(ECHO_GUARD_HANDLE_ID, { until: parsed.until, expected: nextExpected });
  return unguarded;
}

export async function setEchoGuard(
  events: Array<{ id: string; kind: ChangeKind }>, options: { clearAll?: boolean; now?: number } = {},
): Promise<void> {
  if (!options.clearAll && !events.length) return;
  const until = (options.now ?? Date.now()) + ECHO_GUARD_TTL_MS;
  await enqueueChangeLogWrite(async () => {
    if (options.clearAll) { await writeJsonLocalHandle(ECHO_GUARD_HANDLE_ID, { until, clearAll: true } satisfies EchoGuardPayload); return; }
    const expected: Record<string, number> = {};
    for (const { kind, id } of events) expected[`${kind}:${id}`] = (expected[`${kind}:${id}`] ?? 0) + 1;
    await writeJsonLocalHandle(ECHO_GUARD_HANDLE_ID, { until, expected } satisfies EchoGuardPayload);
  });
}

function writeChangeLogBatch(
  batch: Array<{ id: string; kind: ChangeKind; at: number }>,
  options: { skipSyncLockCheck?: boolean } = {},
): Promise<void> {
  if (!batch.length) return Promise.resolve();
  return enqueueChangeLogWrite(async () => {
    if (!options.skipSyncLockCheck && await isCrossTabBookmarkSyncActive()) return;
    const unguarded = await consumeGuardedEchoEventsBatch(batch, Date.now());
    if (!unguarded.length) return;
    const current = await readChangeLogDirect();
    for (const { id, kind, at } of unguarded) {
      if (!current[id] || at >= current[id].at) current[id] = { kind, at };
    }
    const entries = Object.entries(current);
    const next = entries.length > MAX_CHANGELOG_ENTRIES
      ? Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CHANGELOG_ENTRIES)) : current;
    await writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, next);
  });
}

export function flushBrowserBookmarkChangeLog(skipSyncLockCheck = true): Promise<void> {
  if (coalesceTimer !== undefined) {
    clearTimeout(coalesceTimer);
    coalesceTimer = undefined;
  }
  if (pendingEventBuffer.size === 0) return activeFlush ?? Promise.resolve();
  const batch = [...pendingEventBuffer.values()];
  pendingEventBuffer.clear();
  const nextFlush = Promise.resolve(activeFlush)
    .then(() => writeChangeLogBatch(batch, { skipSyncLockCheck }))
    .finally(() => { if (activeFlush === nextFlush) activeFlush = undefined; });
  activeFlush = nextFlush;
  return nextFlush;
}

function bufferBrowserBookmarkEvents(ids: string[], kind: ChangeKind, at: number): void {
  if (syncLocked) return;
  let added = false;
  for (const id of ids) {
    if (!id) continue;
    const key = `${kind}:${id}`;
    const prev = pendingEventBuffer.get(key);
    if (!prev || at >= prev.at) {
      pendingEventBuffer.delete(key);
      pendingEventBuffer.set(key, { id, kind, at });
    }
    added = true;
  }
  if (!added || coalesceTimer !== undefined) return;
  coalesceTimer = setTimeout(() => {
    coalesceTimer = undefined;
    void flushBrowserBookmarkChangeLog(false);
  }, COALESCE_FLUSH_MS);
}

export const recordBrowserBookmarkEvent = (chromeBookmarkId: string, kind: ChangeKind, at = Date.now()): Promise<void> => {
  if (!chromeBookmarkId || syncLocked) return Promise.resolve();
  return writeChangeLogBatch([{ id: chromeBookmarkId, kind, at }]);
};

export async function pruneBrowserBookmarkChangeLog(consumedIds: Iterable<string>): Promise<void> {
  await flushBrowserBookmarkChangeLog();
  const toRemove = new Set(consumedIds);
  if (!toRemove.size) return;
  await enqueueChangeLogWrite(async () => {
    const current = await readChangeLogDirect();
    let changed = false;
    for (const id of toRemove) if (id in current) { delete current[id]; changed = true; }
    if (changed) await writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, current);
  });
}

export async function clearBrowserBookmarkChangeLog(): Promise<void> {
  if (coalesceTimer !== undefined) {
    clearTimeout(coalesceTimer);
    coalesceTimer = undefined;
  }
  pendingEventBuffer.clear();
  if (activeFlush) await activeFlush;
  await enqueueChangeLogWrite(() => writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, {}));
}

function collectBookmarkIdsInSubtree(node: TreeNode, out: string[] = []): string[] {
  if (node.url !== undefined) out.push(node.id);
  else for (const child of node.children ?? []) collectBookmarkIdsInSubtree(child, out);
  return out;
}

// Tracks real-time browser bookmark edits, moves, and deletions (while ignoring DotMark's own sync writes)
// so bidirectional timestamp reconciliation knows exact modification/deletion times.
export function initBrowserBookmarkChangeTracking(bookmarksApi = globalThis.chrome?.bookmarks): () => void {
  if (!bookmarksApi) return () => {};
  const recordSubtreeOrNode = (id: string, kind: 'changed' | 'moved') => {
    if (syncLocked) return;
    const at = Date.now();
    if (typeof bookmarksApi.getSubTree !== 'function') { bufferBrowserBookmarkEvents([id], kind, at); return; }
    void bookmarksApi.getSubTree(id).then(nodes => {
      const node = nodes?.[0];
      if (!node) { bufferBrowserBookmarkEvents([id], kind, at); return; }
      const ids = collectBookmarkIdsInSubtree(node);
      if (ids.length) bufferBrowserBookmarkEvents(ids, kind, at);
    }).catch(() => { bufferBrowserBookmarkEvents([id], kind, at); });
  };

  const onCreated = (id: string, node: TreeNode) => {
    if (node.url !== undefined) bufferBrowserBookmarkEvents([id], 'created', finiteTime(node.dateAdded, Date.now()));
  };
  const onChanged = (id: string) => recordSubtreeOrNode(id, 'changed');
  const onMoved = (id: string) => recordSubtreeOrNode(id, 'moved');
  const onRemoved = (id: string, removeInfo: { node?: TreeNode }) => {
    if (syncLocked) return;
    const ids = removeInfo?.node ? collectBookmarkIdsInSubtree(removeInfo.node) : [];
    bufferBrowserBookmarkEvents(ids.length ? ids : [id], 'removed', Date.now());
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
