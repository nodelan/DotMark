import { db } from './db/database';
import type { Item } from './db/types';
import { createAsyncMutex, withWebLock } from './sync/shared';

export const READING_POSITIONS_STORAGE_KEY = 'dotmark.reading-positions';
const READING_POSITIONS_LOCK = 'dotmark.reading-positions';

const withInProcessLock = createAsyncMutex();
const memoryFallback = new Map<string, number>();

let pendingClear = false;
const pendingUpdates = new Map<string, number>();
const pendingDeletes = new Set<string>();
let scheduledFlush: Promise<void> | null = null;
let flushing = false;
let currentWaiters: Array<() => void> = [];

function withStorageLock<T>(task: () => Promise<T>): Promise<T> {
  return withInProcessLock(() => withWebLock(READING_POSITIONS_LOCK, task));
}

function getChromeLocalStorage(): chrome.storage.LocalStorageArea | undefined {
  if (typeof chrome === 'undefined') return undefined;
  const local = chrome.storage?.local;
  if (!local || typeof local.get !== 'function' || typeof local.set !== 'function') return undefined;
  return local;
}

function isValidScrollY(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function sanitizePositions(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key && isValidScrollY(value)) {
      result[key] = value;
    }
  }
  return result;
}

async function readPositionsMap(): Promise<Record<string, number>> {
  const local = getChromeLocalStorage();
  if (local) {
    try {
      const result = await local.get(READING_POSITIONS_STORAGE_KEY);
      return sanitizePositions(result?.[READING_POSITIONS_STORAGE_KEY]);
    } catch {
      return {};
    }
  }
  try {
    const row = await db.localHandles.get(READING_POSITIONS_STORAGE_KEY);
    if (typeof row?.value === 'string' && row.value) {
      return sanitizePositions(JSON.parse(row.value));
    }
    return {};
  } catch {
    return Object.fromEntries(memoryFallback);
  }
}

async function writePositionsMap(next: Record<string, number>): Promise<void> {
  const keys = Object.keys(next);
  const local = getChromeLocalStorage();
  if (local) {
    try {
      if (keys.length === 0 && typeof local.remove === 'function') {
        await local.remove(READING_POSITIONS_STORAGE_KEY);
      } else {
        await local.set({ [READING_POSITIONS_STORAGE_KEY]: next });
      }
      return;
    } catch {
      return;
    }
  }
  try {
    if (keys.length === 0) {
      await db.localHandles.delete(READING_POSITIONS_STORAGE_KEY);
    } else {
      await db.localHandles.put({ id: READING_POSITIONS_STORAGE_KEY, value: JSON.stringify(next) });
    }
  } catch {
    memoryFallback.clear();
    for (const [id, scrollY] of Object.entries(next)) {
      memoryFallback.set(id, scrollY);
    }
  }
}

function hasPending(): boolean {
  return pendingClear || pendingUpdates.size > 0 || pendingDeletes.size > 0;
}

function enqueueFlush(): Promise<void> {
  return new Promise<void>(resolve => {
    currentWaiters.push(resolve);
    if (!scheduledFlush) {
      scheduledFlush = Promise.resolve().then(drainPendingQueue);
    }
  });
}

async function drainPendingQueue(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    while (hasPending()) {
      const clear = pendingClear;
      const updates = new Map(pendingUpdates);
      const deletes = new Set(pendingDeletes);
      const waiters = currentWaiters;
      pendingClear = false;
      pendingUpdates.clear();
      pendingDeletes.clear();
      currentWaiters = [];

      try {
        await withStorageLock(async () => {
          const current = clear ? {} : await readPositionsMap();
          let changed = clear;

          if (!clear) {
            for (const id of deletes) {
              if (Object.prototype.hasOwnProperty.call(current, id)) {
                delete current[id];
                changed = true;
              }
            }
          }

          for (const [id, scrollY] of updates) {
            if (current[id] !== scrollY) {
              current[id] = scrollY;
              changed = true;
            }
          }

          if (changed) {
            await writePositionsMap(current);
          }
        });
      } finally {
        for (const notify of waiters) notify();
      }
    }
    if (currentWaiters.length) {
      const remaining = currentWaiters;
      currentWaiters = [];
      for (const notify of remaining) notify();
    }
  } finally {
    flushing = false;
    scheduledFlush = null;
    if (hasPending() || currentWaiters.length > 0) {
      scheduledFlush = Promise.resolve().then(drainPendingQueue);
    }
  }
}

export async function getReadingPosition(item: Pick<Item, 'id' | 'scrollY'>): Promise<number> {
  if (scheduledFlush) {
    await scheduledFlush;
  }
  const map = await readPositionsMap();
  if (Object.prototype.hasOwnProperty.call(map, item.id)) {
    const stored = map[item.id];
    if (isValidScrollY(stored)) return stored;
  }
  return isValidScrollY(item.scrollY) ? item.scrollY : 0;
}

export function setReadingPosition(itemId: string, scrollY: number): Promise<void> {
  if (!itemId || !isValidScrollY(scrollY)) return Promise.resolve();
  pendingDeletes.delete(itemId);
  pendingUpdates.set(itemId, scrollY);
  return enqueueFlush();
}

export function deleteReadingPositions(itemIds: Iterable<string>): Promise<void> {
  let added = false;
  for (const id of itemIds) {
    if (!id) continue;
    pendingUpdates.delete(id);
    pendingDeletes.add(id);
    added = true;
  }
  if (!added) return Promise.resolve();
  return enqueueFlush();
}

export function clearReadingPositions(): Promise<void> {
  pendingClear = true;
  pendingUpdates.clear();
  pendingDeletes.clear();
  return enqueueFlush();
}
