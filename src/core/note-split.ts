export const pendingNoteStorageKey = 'dotmark.pending-note-panel';
export const pendingNoteTtlMs = 15_000;
export const panelHandoffTtlMs = 3_000;

export interface PendingNotePanel {
  itemId: string;
  url: string;
  canonicalKey: string;
  windowId?: number;
  at: number;
}

function sessionStorage() {
  return typeof chrome !== 'undefined' ? chrome.storage?.session : undefined;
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
