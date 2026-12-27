import { nextHlcTick, PURGE_TOMBSTONE_TTL_MS } from '../sync/board-merge';
import { asRecord, createUuid, DEVICE_ID_HANDLE_ID, webUrl } from '../sync/shared';
import type { MutationOrigin, PurgeTombstone } from '../sync/types';
import { db } from './database';
import { AI_PRIVATE_PROJECTS_HANDLE_ID } from './handle-ids';

export type { MutationOrigin };
export { DEVICE_ID_HANDLE_ID, webUrl };

export const BOARD_DEVICE_ID_HANDLE_ID = DEVICE_ID_HANDLE_ID;
export const BOARD_HLC_FLOOR_HANDLE_ID = 'board-hlc-floor';
export const BOARD_PURGED_TOMBSTONES_HANDLE_ID = 'board-purged-tombstones';

type LibraryMutationListener = (origin: MutationOrigin) => void;
const libraryMutationListeners = new Set<LibraryMutationListener>();
let cloudOutboxEnabled = false;

export const isCloudOutboxEnabled = (): boolean => cloudOutboxEnabled;
export const setCloudOutboxEnabled = (enabled: boolean): void => { cloudOutboxEnabled = enabled; };

export function onLibraryMutated(listener: LibraryMutationListener): () => void {
  libraryMutationListeners.add(listener);
  return () => { libraryMutationListeners.delete(listener); };
}

export function emitLibraryMutated(origin: MutationOrigin = 'local') {
  for (const listener of libraryMutationListeners) {
    try { listener(origin); } catch { /* Mutation listeners must never disrupt primary IndexedDB writes. */ }
  }
}

export const getLocalHandle = async <T extends string | FileSystemDirectoryHandle>(id: string): Promise<T | undefined> =>
  (await db.localHandles.get(id))?.value as T | undefined;
export const hasLocalHandle = async (id: string): Promise<boolean> => (await db.localHandles.where('id').equals(id).count()) > 0;
export const setLocalHandle = async (id: string, value: string | FileSystemDirectoryHandle): Promise<void> => {
  await db.localHandles.put({ id, value });
};
export const deleteLocalHandle = async (id: string): Promise<void> => { await db.localHandles.delete(id); };

export async function readJsonLocalHandle<T>(id: string): Promise<T | undefined> {
  const raw = await getLocalHandle<string>(id);
  if (typeof raw !== 'string' || !raw) return undefined;
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

export const writeJsonLocalHandle = (id: string, value: unknown): Promise<void> => setLocalHandle(id, JSON.stringify(value));

const readTrimmedDeviceId = async (): Promise<string | undefined> => {
  const raw = await getLocalHandle<string>(DEVICE_ID_HANDLE_ID);
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
};

export async function getDeviceId(): Promise<string> {
  const existing = await readTrimmedDeviceId();
  if (existing) return existing;
  return db.transaction('rw', db.localHandles, async () => {
    const stored = await readTrimmedDeviceId();
    if (stored) return stored;
    const created = `dev-${createUuid()}`;
    await setLocalHandle(DEVICE_ID_HANDLE_ID, created);
    return created;
  });
}

export const getBoardDeviceId = getDeviceId;

export async function getBoardHlcFloor(): Promise<number> {
  const parsed = Number(await getLocalHandle<string>(BOARD_HLC_FLOOR_HANDLE_ID));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export async function advanceBoardHlcFloorInTx(minFloorMs: number): Promise<void> {
  if (!Number.isFinite(minFloorMs) || minFloorMs <= 0) return;
  const currentFloor = await getBoardHlcFloor();
  const nextFloor = Math.max(currentFloor, Math.floor(minFloorMs));
  if (nextFloor > currentFloor) await setLocalHandle(BOARD_HLC_FLOOR_HANDLE_ID, String(nextFloor));
}

export async function allocateBoardClockInTx(wallMs = Date.now()): Promise<{ timestamp: number; clock: string; deviceId: string }> {
  let deviceId = await readTrimmedDeviceId();
  if (!deviceId) {
    deviceId = `dev-${createUuid()}`;
    await setLocalHandle(DEVICE_ID_HANDLE_ID, deviceId);
  }
  const floor = await getBoardHlcFloor();
  const tick = nextHlcTick(deviceId, wallMs, floor);
  if (tick.timestamp > floor) {
    await setLocalHandle(BOARD_HLC_FLOOR_HANDLE_ID, String(tick.timestamp));
  }
  return { ...tick, deviceId };
}

export async function allocateBoardClock(wallMs = Date.now()): Promise<{ timestamp: number; clock: string; deviceId: string }> {
  return db.transaction('rw', db.localHandles, () => allocateBoardClockInTx(wallMs));
}

export async function readPrivateProjectIdSetInTx(): Promise<Set<string>> {
  const raw = await readJsonLocalHandle<unknown>(AI_PRIVATE_PROJECTS_HANDLE_ID);
  if (!Array.isArray(raw)) return new Set();
  const ids = new Set<string>();
  for (const entry of raw) {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (trimmed) ids.add(trimmed);
    }
  }
  return ids;
}

export function normalizePurgeTombstones(parsed: unknown, now = Date.now()): PurgeTombstone[] {
  if (!Array.isArray(parsed)) return [];
  const cutoff = now - PURGE_TOMBSTONE_TTL_MS;
  return parsed.flatMap(row => {
    const entry = asRecord(row);
    if (!entry || (entry.entity !== 'projects' && entry.entity !== 'boardGroups' && entry.entity !== 'items' && entry.entity !== 'notes')
      || typeof entry.id !== 'string' || !entry.id.trim()
      || typeof entry.purgedAt !== 'number' || !Number.isFinite(entry.purgedAt) || entry.purgedAt < cutoff) return [];
    return [{
      entity: entry.entity, id: entry.id,
      ...(typeof entry.canonicalKey === 'string' && entry.canonicalKey ? { canonicalKey: entry.canonicalKey } : {}),
      purgedAt: entry.purgedAt, purgedBy: typeof entry.purgedBy === 'string' && entry.purgedBy ? entry.purgedBy : 'local',
      ...(entry.isPrivate === true ? { isPrivate: true } : {}),
    }];
  });
}

export const listPurgeTombstones = async (now = Date.now()): Promise<PurgeTombstone[]> =>
  normalizePurgeTombstones(await readJsonLocalHandle<unknown>(BOARD_PURGED_TOMBSTONES_HANDLE_ID), now);

export async function appendPurgeTombstonesInTx(entries: PurgeTombstone[], now = Date.now()): Promise<void> {
  if (!entries.length) return;
  const [existing, privateProjectIds] = await Promise.all([
    listPurgeTombstones(now),
    readPrivateProjectIdSetInTx(),
  ]);
  const byKey = new Map(existing.map(e => [`${e.entity}:${e.id}`, e]));
  let maxPurgedAt = 0;
  for (const entry of entries) {
    const key = `${entry.entity}:${entry.id}`;
    const prev = byKey.get(key);
    const isPrivate = entry.isPrivate === true
      || prev?.isPrivate === true
      || (entry.entity === 'projects' && privateProjectIds.has(entry.id));
    if (!prev || entry.purgedAt >= prev.purgedAt) {
      byKey.set(key, {
        entity: entry.entity,
        id: entry.id,
        ...(entry.canonicalKey ? { canonicalKey: entry.canonicalKey } : {}),
        purgedAt: entry.purgedAt,
        purgedBy: entry.purgedBy,
        ...(isPrivate ? { isPrivate: true } : {}),
      });
    } else if (isPrivate && !prev.isPrivate) {
      byKey.set(key, { ...prev, isPrivate: true });
    }
    if (entry.purgedAt > maxPurgedAt) maxPurgedAt = entry.purgedAt;
  }
  await writeJsonLocalHandle(BOARD_PURGED_TOMBSTONES_HANDLE_ID, [...byKey.values()]);
  // Advance HLC floor past purgedAt so a same-millisecond re-save strictly exceeds the purge timestamp.
  if (maxPurgedAt > 0) await advanceBoardHlcFloorInTx(maxPurgedAt + 1);
}

export function pageOriginPattern(value: string | undefined) {
  const url = webUrl(value);
  return url ? `${url.protocol}//${url.hostname}/*` : undefined;
}

export function uuidV7(at: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let timestamp = BigInt(Math.max(0, Math.floor(at)));
  for (let i = 5; i >= 0; i--) { bytes[i] = Number(timestamp & 255n); timestamp >>= 8n; }
  bytes[6] = (bytes[6]! & 15) | 112;
  bytes[8] = (bytes[8]! & 63) | 128;
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}
