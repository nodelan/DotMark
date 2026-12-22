import { deleteLocalHandle, readJsonLocalHandle, writeJsonLocalHandle } from './db/clock';
import type { Item } from './db/types';
import { asRecord, createCrossTabMutex } from './sync/shared';

export const READING_POSITIONS_STORAGE_KEY = 'dotmark.reading-positions';
const withStorageLock = createCrossTabMutex(READING_POSITIONS_STORAGE_KEY);
const memoryFallback = new Map<string, number>();

let pendingClear = false;
const pendingUpdates = new Map<string, number>();
const pendingDeletes = new Set<string>();
let scheduledFlush: Promise<void> | null = null;
let flushing = false;
let currentWaiters: Array<() => void> = [];

function getChromeLocalStorage(): chrome.storage.LocalStorageArea | undefined {
  const local = typeof chrome !== 'undefined' ? chrome.storage?.local : undefined;
  return local && typeof local.get === 'function' && typeof local.set === 'function' ? local : undefined;
}

const isValidScrollY = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function sanitizePositions(raw: unknown): Record<string, number> {
  const record = asRecord(raw);
  if (!record) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(record)) if (key && isValidScrollY(value)) result[key] = value;
  return result;
}

async function readPositionsMap(): Promise<Record<string, number>> {
  const local = getChromeLocalStorage();
  if (local) {
    try { return sanitizePositions((await local.get(READING_POSITIONS_STORAGE_KEY))?.[READING_POSITIONS_STORAGE_KEY]); } catch { return {}; }
  }
  try { return sanitizePositions(await readJsonLocalHandle<unknown>(READING_POSITIONS_STORAGE_KEY)); }
  catch { return Object.fromEntries(memoryFallback); }
}

async function writePositionsMap(next: Record<string, number>): Promise<void> {
  const empty = Object.keys(next).length === 0;
  const local = getChromeLocalStorage();
  if (local) {
    try {
      if (empty && typeof local.remove === 'function') await local.remove(READING_POSITIONS_STORAGE_KEY);
      else await local.set({ [READING_POSITIONS_STORAGE_KEY]: next });
    } catch { /* Ignore storage quota or transient extension errors. */ }
    return;
  }
  try {
    if (empty) await deleteLocalHandle(READING_POSITIONS_STORAGE_KEY);
    else await writeJsonLocalHandle(READING_POSITIONS_STORAGE_KEY, next);
  } catch {
    memoryFallback.clear();
    for (const [id, scrollY] of Object.entries(next)) memoryFallback.set(id, scrollY);
  }
}

const hasPending = () => pendingClear || pendingUpdates.size > 0 || pendingDeletes.size > 0;

function enqueueFlush(): Promise<void> {
  return new Promise<void>(resolve => {
    currentWaiters.push(resolve);
    if (!scheduledFlush) scheduledFlush = Promise.resolve().then(drainPendingQueue);
  });
}

async function drainPendingQueue(): Promise<void> {
  if (flushing) return;
  flushing = true;
  try {
    while (hasPending()) {
      const [clear, updates, deletes, waiters] = [pendingClear, new Map(pendingUpdates), new Set(pendingDeletes), currentWaiters];
      pendingClear = false;
      pendingUpdates.clear();
      pendingDeletes.clear();
      currentWaiters = [];
      try {
        await withStorageLock(async () => {
          const current = clear ? {} : await readPositionsMap();
          let changed = clear;
          if (!clear) for (const id of deletes) if (Object.hasOwn(current, id)) { delete current[id]; changed = true; }
          for (const [id, scrollY] of updates) if (current[id] !== scrollY) { current[id] = scrollY; changed = true; }
          if (changed) await writePositionsMap(current);
        });
      } finally {
        for (const notify of waiters) notify();
      }
    }
  } finally {
    flushing = false;
    scheduledFlush = null;
    if (hasPending() || currentWaiters.length > 0) scheduledFlush = Promise.resolve().then(drainPendingQueue);
  }
}

export async function getReadingPosition(item: Pick<Item, 'id' | 'scrollY'>): Promise<number> {
  while (scheduledFlush) await scheduledFlush;
  const map = await readPositionsMap();
  return Object.hasOwn(map, item.id) && isValidScrollY(map[item.id]) ? map[item.id]! : (isValidScrollY(item.scrollY) ? item.scrollY : 0);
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
  return added ? enqueueFlush() : Promise.resolve();
}

export function clearReadingPositions(): Promise<void> {
  pendingClear = true;
  pendingUpdates.clear();
  pendingDeletes.clear();
  return enqueueFlush();
}
