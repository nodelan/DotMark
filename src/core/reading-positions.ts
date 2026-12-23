import { deleteLocalHandle, readJsonLocalHandle, writeJsonLocalHandle } from './db/clock';
import type { Item } from './db/types';
import { asRecord, createCrossTabMutex } from './sync/shared';

export const READING_POSITIONS_STORAGE_KEY = 'dotmark.reading-positions';
const withStorageLock = createCrossTabMutex(READING_POSITIONS_STORAGE_KEY);
const memoryFallback = new Map<string, number>();

let pendingClear = false;
const pendingUpdates = new Map<string, number>();
const pendingDeletes = new Set<string>();
const pendingRemaps: Array<{ oldId: string; newId: string; legacyScrollY: number; hasPendingOverride: boolean }> = [];
let scheduledFlush: Promise<void> | null = null;
let flushing = false;
let currentWaiters: Array<() => void> = [];

type StorageOnChanged = typeof chrome.storage.onChanged;
let cachedStorageRef: chrome.storage.LocalStorageArea | null = null;
let cachedPositions: Record<string, number> | null = null;
let watchedOnChanged: StorageOnChanged | null = null;
let onChangedHandler: ((changes: Record<string, chrome.storage.StorageChange>, areaName: string) => void) | null = null;

function getChromeLocalStorage(): chrome.storage.LocalStorageArea | undefined {
  const local = typeof chrome !== 'undefined' ? chrome.storage?.local : undefined;
  return local && typeof local.get === 'function' && typeof local.set === 'function' ? local : undefined;
}

function getStorageOnChanged(): StorageOnChanged | undefined {
  const onChanged = typeof chrome !== 'undefined' ? chrome.storage?.onChanged : undefined;
  return onChanged && typeof onChanged.addListener === 'function' ? onChanged : undefined;
}

function ensureCacheListener(local: chrome.storage.LocalStorageArea): boolean {
  if (cachedStorageRef !== local) {
    cachedStorageRef = local;
    cachedPositions = null;
  }
  const onChanged = getStorageOnChanged();
  if (!onChanged) {
    watchedOnChanged = null;
    onChangedHandler = null;
    cachedPositions = null;
    return false;
  }
  if (watchedOnChanged !== onChanged) {
    if (watchedOnChanged && onChangedHandler) {
      try { watchedOnChanged.removeListener?.(onChangedHandler); } catch { /* Ignore detached listeners. */ }
    }
    const boundLocal = local;
    const handler = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName !== 'local' || !(READING_POSITIONS_STORAGE_KEY in changes) || cachedStorageRef !== boundLocal) return;
      cachedPositions = sanitizePositions(changes[READING_POSITIONS_STORAGE_KEY]?.newValue);
    };
    onChanged.addListener(handler);
    watchedOnChanged = onChanged;
    onChangedHandler = handler;
  }
  return true;
}

const isValidScrollY = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;

function sanitizePositions(raw: unknown): Record<string, number> {
  const record = asRecord(raw);
  if (!record) return {};
  const result: Record<string, number> = {};
  for (const [key, value] of Object.entries(record)) if (key && isValidScrollY(value)) result[key] = value;
  return result;
}

async function readPositionsMap(bypassCache = false): Promise<{ ok: boolean; map: Record<string, number> }> {
  const local = getChromeLocalStorage();
  if (local) {
    const canCache = ensureCacheListener(local);
    if (!bypassCache && canCache && cachedPositions !== null) {
      return { ok: true, map: cachedPositions };
    }
    try {
      const parsed = sanitizePositions((await local.get(READING_POSITIONS_STORAGE_KEY))?.[READING_POSITIONS_STORAGE_KEY]);
      if (canCache && cachedStorageRef === local) cachedPositions = parsed;
      return { ok: true, map: parsed };
    } catch {
      return { ok: false, map: {} };
    }
  }
  cachedStorageRef = null;
  cachedPositions = null;
  try { return { ok: true, map: sanitizePositions(await readJsonLocalHandle<unknown>(READING_POSITIONS_STORAGE_KEY)) }; }
  catch { return { ok: true, map: Object.fromEntries(memoryFallback) }; }
}

async function writePositionsMap(next: Record<string, number>): Promise<void> {
  const empty = Object.keys(next).length === 0;
  const local = getChromeLocalStorage();
  if (local) {
    const canCache = ensureCacheListener(local);
    try {
      if (empty && typeof local.remove === 'function') await local.remove(READING_POSITIONS_STORAGE_KEY);
      else await local.set({ [READING_POSITIONS_STORAGE_KEY]: next });
      if (canCache && cachedStorageRef === local) cachedPositions = { ...next };
    } catch { /* Ignore storage quota or transient extension errors. */ }
    return;
  }
  try {
    if (empty) await deleteLocalHandle(READING_POSITIONS_STORAGE_KEY);
    else await writeJsonLocalHandle(READING_POSITIONS_STORAGE_KEY, next);
    memoryFallback.clear();
  } catch {
    memoryFallback.clear();
    for (const [id, scrollY] of Object.entries(next)) memoryFallback.set(id, scrollY);
  }
}

const hasPending = () => pendingClear || pendingUpdates.size > 0 || pendingDeletes.size > 0 || pendingRemaps.length > 0;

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
      const clear = pendingClear;
      const updates = new Map(pendingUpdates);
      const deletes = new Set(pendingDeletes);
      const remaps = pendingRemaps.splice(0, pendingRemaps.length);
      const waiters = currentWaiters;
      pendingClear = false;
      pendingUpdates.clear();
      pendingDeletes.clear();
      currentWaiters = [];
      try {
        await withStorageLock(async () => {
          let current: Record<string, number>;
          if (clear) {
            current = {};
          } else {
            const read = await readPositionsMap(true);
            if (!read.ok) return;
            current = { ...read.map };
          }
          let changed = clear;
          if (!clear) {
            const remappedTargets = new Set<string>();
            for (const { oldId, newId, legacyScrollY, hasPendingOverride } of remaps) {
              if (!oldId || !newId || oldId === newId) continue;
              const savedY = hasPendingOverride && isValidScrollY(legacyScrollY)
                ? legacyScrollY
                : (Object.hasOwn(current, oldId) && isValidScrollY(current[oldId])
                  ? current[oldId]!
                  : (isValidScrollY(legacyScrollY) ? legacyScrollY : 0));
              if (savedY > 0 && current[newId] !== savedY) {
                current[newId] = savedY;
                changed = true;
              }
              remappedTargets.add(newId);
            }
            for (const id of deletes) {
              if (!remappedTargets.has(id) && Object.hasOwn(current, id)) {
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
          if (changed) await writePositionsMap(current);
        });
      } catch {
        // Never leak an unhandled rejection from scheduledFlush when lock/storage fails.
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
  const { map } = await readPositionsMap();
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

export function remapReadingPositions(
  remaps: ReadonlyArray<{ oldId: string; newId: string; legacyScrollY?: number }>,
  deleteIds: Iterable<string> = [],
): Promise<void> {
  let added = false;
  for (const entry of remaps) {
    if (!entry.oldId || !entry.newId || entry.oldId === entry.newId) continue;
    const pendingVal = pendingUpdates.get(entry.oldId);
    const hasPendingOverride = pendingVal !== undefined;
    const legacyScrollY = hasPendingOverride
      ? pendingVal
      : (isValidScrollY(entry.legacyScrollY) ? entry.legacyScrollY : 0);
    pendingDeletes.delete(entry.newId);
    pendingRemaps.push({ oldId: entry.oldId, newId: entry.newId, legacyScrollY, hasPendingOverride });
    added = true;
  }
  for (const id of deleteIds) {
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
  pendingRemaps.length = 0;
  cachedPositions = null;
  return enqueueFlush();
}
