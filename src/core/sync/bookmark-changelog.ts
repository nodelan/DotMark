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

const VALID_KINDS = new Set<ChangeKind>(['created', 'changed', 'moved', 'removed']);
let syncLocked = false;
const withChangeLogLock = createCrossTabMutex(BOOKMARK_CHANGELOG_LOCK_NAME);
const enqueueChangeLogWrite = (task: () => Promise<void>): Promise<void> => withChangeLogLock(task).catch(() => {});

export const isBookmarkSyncLocked = (): boolean => syncLocked;
export const setBookmarkSyncLocked = (locked: boolean): void => { syncLocked = locked; };
export const isCrossTabBookmarkSyncActive = async (): Promise<boolean> => syncLocked || isWebLockHeld(BOOKMARK_SYNC_LOCK_NAME);

export async function getBrowserBookmarkChangeLog(): Promise<Record<string, BrowserBookmarkChangeEvent>> {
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

async function consumeGuardedEchoEvents(ids: string[], kind: ChangeKind, now: number): Promise<string[]> {
  const parsed = asRecord(await readJsonLocalHandle<EchoGuardPayload>(ECHO_GUARD_HANDLE_ID)) as EchoGuardPayload | undefined;
  if (!parsed || typeof parsed.until !== 'number' || now > parsed.until) return ids;
  if (parsed.clearAll) return [];
  const nextExpected = { ...parsed.expected };
  const unguarded: string[] = [];
  let changed = false;
  for (const id of ids) {
    const key = `${kind}:${id}`;
    const remaining = nextExpected[key] ?? 0;
    if (remaining > 0) {
      if (remaining <= 1) delete nextExpected[key]; else nextExpected[key] = remaining - 1;
      changed = true;
    } else {
      unguarded.push(id);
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

function recordBrowserBookmarkEvents(ids: string[], kind: ChangeKind, at: number): Promise<void> {
  const validIds = ids.filter(Boolean);
  if (!validIds.length || syncLocked) return Promise.resolve();
  return enqueueChangeLogWrite(async () => {
    if (await isCrossTabBookmarkSyncActive()) return;
    const unguarded = await consumeGuardedEchoEvents(validIds, kind, Date.now());
    if (!unguarded.length) return;
    const current = await getBrowserBookmarkChangeLog();
    for (const id of unguarded) current[id] = { kind, at };
    const entries = Object.entries(current);
    const next = entries.length > MAX_CHANGELOG_ENTRIES
      ? Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CHANGELOG_ENTRIES)) : current;
    await writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, next);
  });
}

export const recordBrowserBookmarkEvent = (chromeBookmarkId: string, kind: ChangeKind, at = Date.now()): Promise<void> =>
  recordBrowserBookmarkEvents([chromeBookmarkId], kind, at);

export async function pruneBrowserBookmarkChangeLog(consumedIds: Iterable<string>): Promise<void> {
  const toRemove = new Set(consumedIds);
  if (!toRemove.size) return;
  await enqueueChangeLogWrite(async () => {
    const current = await getBrowserBookmarkChangeLog();
    let changed = false;
    for (const id of toRemove) if (id in current) { delete current[id]; changed = true; }
    if (changed) await writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, current);
  });
}

export const clearBrowserBookmarkChangeLog = (): Promise<void> =>
  enqueueChangeLogWrite(() => writeJsonLocalHandle(BROWSER_BOOKMARK_CHANGELOG_ID, {}));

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
    if (typeof bookmarksApi.getSubTree !== 'function') { void recordBrowserBookmarkEvent(id, kind, at); return; }
    void bookmarksApi.getSubTree(id).then(nodes => {
      const node = nodes?.[0];
      if (!node) { void recordBrowserBookmarkEvent(id, kind, at); return; }
      const ids = collectBookmarkIdsInSubtree(node);
      if (ids.length) void recordBrowserBookmarkEvents(ids, kind, at);
    }).catch(() => { void recordBrowserBookmarkEvent(id, kind, at); });
  };

  const onCreated = (id: string, node: TreeNode) => { if (node.url !== undefined) void recordBrowserBookmarkEvent(id, 'created', finiteTime(node.dateAdded, Date.now())); };
  const onChanged = (id: string) => recordSubtreeOrNode(id, 'changed');
  const onMoved = (id: string) => recordSubtreeOrNode(id, 'moved');
  const onRemoved = (id: string, removeInfo: { node?: TreeNode }) => {
    if (syncLocked) return;
    const ids = removeInfo?.node ? collectBookmarkIdsInSubtree(removeInfo.node) : [];
    void recordBrowserBookmarkEvents(ids.length ? ids : [id], 'removed', Date.now());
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
