export const pendingNoteStorageKey = 'dotmark.pending-note-panel';
export const noteSplitTabsStorageKey = 'dotmark.note-split-tabs';
export const lastSidePanelTabsStorageKey = 'dotmark.last-sidepanel-tabs';
export const pendingNoteTtlMs = 15_000;
export const panelHandoffTtlMs = 3_000;

export interface PendingNotePanel {
  itemId: string;
  url: string;
  canonicalKey: string;
  windowId?: number;
  at: number;
}

export interface NoteSplitTabBinding {
  tabId: number;
  windowId: number;
  itemId: string;
  url: string;
  canonicalKey: string;
  boundAt: number;
}

export type NoteSplitTabMap = Record<string, NoteSplitTabBinding>;
export type LastSidePanelTabMap = Record<string, number>;

function sessionStorage() {
  return typeof chrome !== 'undefined' ? chrome.storage?.session : undefined;
}

function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

export function isNoteSplitTabBinding(value: unknown): value is NoteSplitTabBinding {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<NoteSplitTabBinding>;
  return validId(candidate.tabId)
    && validId(candidate.windowId)
    && typeof candidate.itemId === 'string' && candidate.itemId.length > 0
    && typeof candidate.url === 'string' && candidate.url.length > 0
    && typeof candidate.canonicalKey === 'string' && candidate.canonicalKey.length > 0
    && typeof candidate.boundAt === 'number' && Number.isFinite(candidate.boundAt);
}

export function parseNoteSplitTabs(value: unknown): NoteSplitTabMap {
  if (!value || typeof value !== 'object') return {};
  const result: NoteSplitTabMap = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (isNoteSplitTabBinding(entry) && String(entry.tabId) === key) {
      result[key] = entry;
    }
  }
  return result;
}

export async function readNoteSplitTabs(): Promise<NoteSplitTabMap> {
  const storage = sessionStorage();
  if (!storage) return {};
  const result = await storage.get(noteSplitTabsStorageKey).catch(() => undefined);
  return parseNoteSplitTabs(result?.[noteSplitTabsStorageKey]);
}

export async function getNoteSplitTab(tabId?: number): Promise<NoteSplitTabBinding | undefined> {
  if (!validId(tabId)) return undefined;
  const tabs = await readNoteSplitTabs();
  return tabs[String(tabId)];
}

export async function hasNoteSplitTabsInWindow(windowId?: number): Promise<boolean> {
  if (!validId(windowId)) return false;
  const tabs = await readNoteSplitTabs();
  return Object.values(tabs).some(entry => entry.windowId === windowId);
}

export async function bindNoteSplitTab(binding: NoteSplitTabBinding): Promise<NoteSplitTabMap> {
  const storage = sessionStorage();
  if (!storage) return {};
  const tabs = await readNoteSplitTabs();
  const next: NoteSplitTabMap = { ...tabs, [String(binding.tabId)]: binding };
  await storage.set({ [noteSplitTabsStorageKey]: next }).catch(() => {});
  return next;
}

export async function unbindNoteSplitTab(
  tabId: number,
): Promise<{ removed?: NoteSplitTabBinding; remaining: NoteSplitTabMap }> {
  const storage = sessionStorage();
  if (!storage || !validId(tabId)) return { remaining: {} };
  const tabs = await readNoteSplitTabs();
  const key = String(tabId);
  const removed = tabs[key];
  if (!removed) return { remaining: tabs };
  const remaining: NoteSplitTabMap = { ...tabs };
  delete remaining[key];
  if (Object.keys(remaining).length === 0) {
    await storage.remove(noteSplitTabsStorageKey).catch(() => {});
  } else {
    await storage.set({ [noteSplitTabsStorageKey]: remaining }).catch(() => {});
  }
  return { removed, remaining };
}

export async function updateNoteSplitTabWindow(tabId: number, windowId: number): Promise<void> {
  const storage = sessionStorage();
  if (!storage || !validId(tabId) || !validId(windowId)) return;
  const tabs = await readNoteSplitTabs();
  const key = String(tabId);
  const existing = tabs[key];
  if (!existing || existing.windowId === windowId) return;
  await storage.set({ [noteSplitTabsStorageKey]: { ...tabs, [key]: { ...existing, windowId } } }).catch(() => {});
}

export function isFreshPendingNote(
  value: unknown,
  now = Date.now(),
  ttlMs = pendingNoteTtlMs,
): value is PendingNotePanel {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<PendingNotePanel>;
  if (typeof candidate.itemId !== 'string' || !candidate.itemId) return false;
  if (typeof candidate.url !== 'string' || !candidate.url) return false;
  if (typeof candidate.canonicalKey !== 'string' || !candidate.canonicalKey) return false;
  if (typeof candidate.at !== 'number' || !Number.isFinite(candidate.at)) return false;
  if (
    candidate.windowId !== undefined
    && (typeof candidate.windowId !== 'number' || !Number.isInteger(candidate.windowId) || candidate.windowId < 0)
  ) {
    return false;
  }
  const age = now - candidate.at;
  return age >= 0 && age < ttlMs;
}

export function matchesPendingNoteWindow(pending: PendingNotePanel, windowId?: number): boolean {
  return pending.windowId === undefined || windowId === undefined || pending.windowId === windowId;
}

export async function setPendingNotePanel(pending: PendingNotePanel): Promise<void> {
  const storage = sessionStorage();
  if (!storage) return;
  await storage.set({ [pendingNoteStorageKey]: pending }).catch(() => {});
}

export async function readPendingNotePanel(
  windowId?: number,
  ttlMs = pendingNoteTtlMs,
): Promise<PendingNotePanel | undefined> {
  const storage = sessionStorage();
  if (!storage) return undefined;
  const result = await storage.get(pendingNoteStorageKey).catch(() => undefined);
  const pending = result?.[pendingNoteStorageKey];
  if (!isFreshPendingNote(pending, Date.now(), ttlMs)) return undefined;
  if (!matchesPendingNoteWindow(pending, windowId)) return undefined;
  return pending;
}

export async function clearPendingNotePanel(itemId?: string): Promise<void> {
  const storage = sessionStorage();
  if (!storage) return;
  if (itemId !== undefined) {
    const result = await storage.get(pendingNoteStorageKey).catch(() => undefined);
    const stored = result?.[pendingNoteStorageKey];
    if (stored === undefined) return;
    if (isFreshPendingNote(stored) && stored.itemId !== itemId) return;
  }
  await storage.remove(pendingNoteStorageKey).catch(() => {});
}

export function parseLastSidePanelTabs(value: unknown): LastSidePanelTabMap {
  if (!value || typeof value !== 'object') return {};
  const result: LastSidePanelTabMap = {};
  for (const [key, tabId] of Object.entries(value as Record<string, unknown>)) {
    const windowId = Number(key);
    if (validId(windowId) && String(windowId) === key && validId(tabId)) {
      result[key] = tabId;
    }
  }
  return result;
}

export async function readLastSidePanelTabs(): Promise<LastSidePanelTabMap> {
  const storage = sessionStorage();
  if (!storage) return {};
  const result = await storage.get(lastSidePanelTabsStorageKey).catch(() => undefined);
  return parseLastSidePanelTabs(result?.[lastSidePanelTabsStorageKey]);
}

export async function setLastSidePanelTab(windowId: number, tabId: number): Promise<LastSidePanelTabMap> {
  const storage = sessionStorage();
  if (!storage || !validId(windowId) || !validId(tabId)) return {};
  const current = await readLastSidePanelTabs();
  if (current[String(windowId)] === tabId) return current;
  const next: LastSidePanelTabMap = { ...current, [String(windowId)]: tabId };
  await storage.set({ [lastSidePanelTabsStorageKey]: next }).catch(() => {});
  return next;
}

export async function clearLastSidePanelTab(tabId: number): Promise<LastSidePanelTabMap> {
  const storage = sessionStorage();
  if (!storage || !validId(tabId)) return {};
  const current = await readLastSidePanelTabs();
  const next: LastSidePanelTabMap = {};
  let changed = false;
  for (const [key, storedTabId] of Object.entries(current)) {
    if (storedTabId === tabId) changed = true;
    else next[key] = storedTabId;
  }
  if (!changed) return current;
  if (Object.keys(next).length === 0) {
    await storage.remove(lastSidePanelTabsStorageKey).catch(() => {});
  } else {
    await storage.set({ [lastSidePanelTabsStorageKey]: next }).catch(() => {});
  }
  return next;
}
