import { asNumber, asRecord, createCrossTabMutex, parseNonNegativeId } from './sync/shared';

export const pendingNoteStorageKey = 'dotmark.pending-note-panel';
export const noteSplitTabsStorageKey = 'dotmark.note-split-tabs';
export const lastSidePanelTabsStorageKey = 'dotmark.last-sidepanel-tabs';
export const pendingNoteTtlMs = 15_000;
export const panelHandoffTtlMs = 3_000;

export interface PendingNotePanel { itemId: string; url: string; canonicalKey: string; windowId?: number; at: number }
export interface NoteSplitTabBinding { tabId: number; windowId: number; itemId: string; url: string; canonicalKey: string; boundAt: number }
export type NoteSplitTabMap = Record<string, NoteSplitTabBinding>;
export type LastSidePanelTabMap = Record<string, number>;

const withNoteSplitLock = createCrossTabMutex(noteSplitTabsStorageKey);
const withPendingNoteLock = createCrossTabMutex(pendingNoteStorageKey);
const withLastTabLock = createCrossTabMutex(lastSidePanelTabsStorageKey);

const sessionStorage = () => (typeof chrome !== 'undefined' ? chrome.storage?.session : undefined);
const validId = (value: unknown): value is number => parseNonNegativeId(value) !== undefined;
const nonEmptyStr = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const hasPageRef = (c: Record<string, unknown>) => nonEmptyStr(c.itemId) && nonEmptyStr(c.url) && nonEmptyStr(c.canonicalKey);

function parseRecordMap<V>(value: unknown, accept: (key: string, entry: unknown) => entry is V): Record<string, V> {
  const rec = asRecord(value);
  if (!rec) return {};
  const result: Record<string, V> = {};
  for (const [key, entry] of Object.entries(rec)) if (accept(key, entry)) result[key] = entry;
  return result;
}

const readSessionValue = async (key: string): Promise<unknown> => (await sessionStorage()?.get(key).catch(() => undefined))?.[key];

async function mutateSessionMap<T extends Record<string, unknown>, R = T>(
  lock: <U>(task: () => Promise<U>) => Promise<U>, key: string, parse: (raw: unknown) => T,
  update: (current: T) => { next?: T; result: R }, fallback: R,
): Promise<R> {
  return lock(async () => {
    const storage = sessionStorage();
    if (!storage) return fallback;
    let rawResult: Record<string, unknown> | undefined;
    try { rawResult = await storage.get(key); } catch { return fallback; }
    const current = parse(rawResult?.[key]);
    const { next, result } = update(current);
    if (next) await (Object.keys(next).length === 0 ? storage.remove(key) : storage.set({ [key]: next })).catch(() => {});
    return result;
  });
}

function isNoteSplitTabBinding(value: unknown): value is NoteSplitTabBinding {
  const c = asRecord(value);
  return Boolean(c && validId(c.tabId) && validId(c.windowId) && hasPageRef(c) && asNumber(c.boundAt) !== undefined);
}

export const parseNoteSplitTabs = (value: unknown): NoteSplitTabMap =>
  parseRecordMap(value, (key, entry): entry is NoteSplitTabBinding => isNoteSplitTabBinding(entry) && String(entry.tabId) === key);

export const readNoteSplitTabs = async (): Promise<NoteSplitTabMap> => parseNoteSplitTabs(await readSessionValue(noteSplitTabsStorageKey));
export const getNoteSplitTab = async (tabId?: number): Promise<NoteSplitTabBinding | undefined> =>
  (validId(tabId) ? (await readNoteSplitTabs())[String(tabId)] : undefined);
export const hasNoteSplitTabsInWindow = async (windowId?: number): Promise<boolean> =>
  validId(windowId) && Object.values(await readNoteSplitTabs()).some(entry => entry.windowId === windowId);

export const bindNoteSplitTab = (binding: NoteSplitTabBinding): Promise<NoteSplitTabMap> =>
  mutateSessionMap(withNoteSplitLock, noteSplitTabsStorageKey, parseNoteSplitTabs, current => {
    const next: NoteSplitTabMap = { ...current, [String(binding.tabId)]: binding };
    return { next, result: next };
  }, {});

export function unbindNoteSplitTab(tabId: number): Promise<{ removed?: NoteSplitTabBinding; remaining: NoteSplitTabMap }> {
  if (!validId(tabId)) return Promise.resolve({ remaining: {} });
  return mutateSessionMap<NoteSplitTabMap, { removed?: NoteSplitTabBinding; remaining: NoteSplitTabMap }>(
    withNoteSplitLock, noteSplitTabsStorageKey, parseNoteSplitTabs,
    current => {
      const key = String(tabId);
      const removed = current[key];
      if (!removed) return { result: { remaining: current } };
      const remaining = { ...current };
      delete remaining[key];
      return { next: remaining, result: { removed, remaining } };
    },
    { remaining: {} },
  );
}

export function updateNoteSplitTabWindow(tabId: number, windowId: number): Promise<void> {
  if (!validId(tabId) || !validId(windowId)) return Promise.resolve();
  return mutateSessionMap(withNoteSplitLock, noteSplitTabsStorageKey, parseNoteSplitTabs, current => {
    const key = String(tabId);
    const existing = current[key];
    return !existing || existing.windowId === windowId ? { result: undefined } : { next: { ...current, [key]: { ...existing, windowId } }, result: undefined };
  }, undefined);
}

export function isFreshPendingNote(value: unknown, now = Date.now(), ttlMs = pendingNoteTtlMs): value is PendingNotePanel {
  const c = asRecord(value);
  const at = asNumber(c?.at);
  if (!c || !hasPageRef(c) || at === undefined || (c.windowId !== undefined && !validId(c.windowId))) return false;
  const age = now - at;
  return age >= 0 && age < ttlMs;
}

export const matchesPendingNoteWindow = (pending: PendingNotePanel, windowId?: number): boolean =>
  pending.windowId === undefined || windowId === undefined || pending.windowId === windowId;

export const setPendingNotePanel = (pending: PendingNotePanel): Promise<void> =>
  withPendingNoteLock(async () => { await sessionStorage()?.set({ [pendingNoteStorageKey]: pending }).catch(() => {}); });

export async function readPendingNotePanel(windowId?: number, ttlMs = pendingNoteTtlMs): Promise<PendingNotePanel | undefined> {
  const pending = await readSessionValue(pendingNoteStorageKey);
  return isFreshPendingNote(pending, Date.now(), ttlMs) && matchesPendingNoteWindow(pending, windowId) ? pending : undefined;
}

export const clearPendingNotePanel = (itemId?: string): Promise<void> =>
  withPendingNoteLock(async () => {
    const storage = sessionStorage();
    if (!storage) return;
    if (itemId !== undefined) {
      let rawResult: Record<string, unknown> | undefined;
      try { rawResult = await storage.get(pendingNoteStorageKey); } catch { return; }
      const stored = rawResult?.[pendingNoteStorageKey];
      if (stored === undefined || (isFreshPendingNote(stored) && stored.itemId !== itemId)) return;
    }
    await storage.remove(pendingNoteStorageKey).catch(() => {});
  });

export const parseLastSidePanelTabs = (value: unknown): LastSidePanelTabMap =>
  parseRecordMap(value, (key, tabId): tabId is number => {
    const windowId = Number(key);
    return validId(windowId) && String(windowId) === key && validId(tabId);
  });

export const readLastSidePanelTabs = async (): Promise<LastSidePanelTabMap> =>
  parseLastSidePanelTabs(await readSessionValue(lastSidePanelTabsStorageKey));

export function setLastSidePanelTab(windowId: number, tabId: number): Promise<LastSidePanelTabMap> {
  if (!validId(windowId) || !validId(tabId)) return Promise.resolve({});
  return mutateSessionMap(withLastTabLock, lastSidePanelTabsStorageKey, parseLastSidePanelTabs, current => {
    if (current[String(windowId)] === tabId) return { result: current };
    const next: LastSidePanelTabMap = { ...current, [String(windowId)]: tabId };
    return { next, result: next };
  }, {});
}

export function clearLastSidePanelTab(tabId: number): Promise<LastSidePanelTabMap> {
  if (!validId(tabId)) return Promise.resolve({});
  return mutateSessionMap(withLastTabLock, lastSidePanelTabsStorageKey, parseLastSidePanelTabs, current => {
    const entries = Object.entries(current).filter(([, stored]) => stored !== tabId);
    if (entries.length === Object.keys(current).length) return { result: current };
    const next = Object.fromEntries(entries) as LastSidePanelTabMap;
    return { next, result: next };
  }, {});
}
