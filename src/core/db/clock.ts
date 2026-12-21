import { nextHlcTick, PURGE_TOMBSTONE_TTL_MS } from '../sync/board-merge';
import { asRecord, createUuid, DEVICE_ID_HANDLE_ID } from '../sync/shared';
import type { MutationOrigin, PurgeTombstone } from '../sync/types';
import { db } from './database';

export type { MutationOrigin };
export { DEVICE_ID_HANDLE_ID };

export const BOARD_DEVICE_ID_HANDLE_ID = DEVICE_ID_HANDLE_ID;
export const BOARD_HLC_FLOOR_HANDLE_ID = 'board-hlc-floor';
export const BOARD_PURGED_TOMBSTONES_HANDLE_ID = 'board-purged-tombstones';

export type LibraryMutationListener = (origin: MutationOrigin) => void;
const libraryMutationListeners = new Set<LibraryMutationListener>();
let cloudOutboxEnabled = false;

export function isCloudOutboxEnabled(): boolean {
  return cloudOutboxEnabled;
}

export function setCloudOutboxEnabled(enabled: boolean): void {
  cloudOutboxEnabled = enabled;
}

export function onLibraryMutated(listener: LibraryMutationListener): () => void {
  libraryMutationListeners.add(listener);
  return () => { libraryMutationListeners.delete(listener); };
}

export function emitLibraryMutated(origin: MutationOrigin = 'local') {
  for (const listener of libraryMutationListeners) {
    try {
      listener(origin);
    } catch {
      // Mutation listeners must never disrupt primary IndexedDB writes.
    }
  }
}

export async function getLocalHandle<T extends string | FileSystemDirectoryHandle>(id: string): Promise<T | undefined> {
  const row = await db.localHandles.get(id);
  return row?.value as T | undefined;
}

export async function hasLocalHandle(id: string): Promise<boolean> {
  return (await db.localHandles.where('id').equals(id).count()) > 0;
}

export async function setLocalHandle(id: string, value: string | FileSystemDirectoryHandle): Promise<void> {
  await db.localHandles.put({ id, value });
}

export async function deleteLocalHandle(id: string): Promise<void> {
  await db.localHandles.delete(id);
}

export async function readJsonLocalHandle<T>(id: string): Promise<T | undefined> {
  const raw = await getLocalHandle<string>(id);
  if (typeof raw !== 'string' || !raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export async function writeJsonLocalHandle(id: string, value: unknown): Promise<void> {
  await setLocalHandle(id, JSON.stringify(value));
}

export async function getDeviceId(): Promise<string> {
  const existing = await getLocalHandle<string>(DEVICE_ID_HANDLE_ID);
  if (typeof existing === 'string' && existing.trim()) return existing.trim();
  const created = `dev-${createUuid()}`;
  await setLocalHandle(DEVICE_ID_HANDLE_ID, created);
  return created;
}

export const getBoardDeviceId = getDeviceId;

export async function getBoardHlcFloor(): Promise<number> {
  const raw = await getLocalHandle<string>(BOARD_HLC_FLOOR_HANDLE_ID);
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export async function allocateBoardClock(
  wallMs = Date.now(),
): Promise<{ timestamp: number; clock: string; deviceId: string }> {
  const [deviceId, floor] = await Promise.all([getBoardDeviceId(), getBoardHlcFloor()]);
  const { timestamp, clock } = nextHlcTick(deviceId, wallMs, floor);
  return { timestamp, clock, deviceId };
}

export function normalizePurgeTombstones(parsed: unknown, now = Date.now()): PurgeTombstone[] {
  if (!Array.isArray(parsed)) return [];
  const cutoff = now - PURGE_TOMBSTONE_TTL_MS;
  const valid: PurgeTombstone[] = [];
  for (const row of parsed) {
    const entry = asRecord(row);
    if (!entry) continue;
    if ((entry.entity === 'projects' || entry.entity === 'items' || entry.entity === 'notes')
      && typeof entry.id === 'string' && entry.id.trim()
      && typeof entry.purgedAt === 'number' && Number.isFinite(entry.purgedAt) && entry.purgedAt >= cutoff) {
      valid.push({
        entity: entry.entity,
        id: entry.id,
        ...(typeof entry.canonicalKey === 'string' && entry.canonicalKey ? { canonicalKey: entry.canonicalKey } : {}),
        purgedAt: entry.purgedAt,
        purgedBy: typeof entry.purgedBy === 'string' && entry.purgedBy ? entry.purgedBy : 'local',
      });
    }
  }
  return valid;
}

export async function listPurgeTombstones(now = Date.now()): Promise<PurgeTombstone[]> {
  const parsed = await readJsonLocalHandle<unknown>(BOARD_PURGED_TOMBSTONES_HANDLE_ID);
  return normalizePurgeTombstones(parsed, now);
}

export async function appendPurgeTombstonesInTx(entries: PurgeTombstone[], now = Date.now()): Promise<void> {
  if (!entries.length) return;
  const parsed = await readJsonLocalHandle<unknown>(BOARD_PURGED_TOMBSTONES_HANDLE_ID);
  const existing = normalizePurgeTombstones(parsed, now);
  const byKey = new Map(existing.map(entry => [`${entry.entity}:${entry.id}`, entry]));
  for (const entry of entries) {
    const key = `${entry.entity}:${entry.id}`;
    const prev = byKey.get(key);
    if (!prev || entry.purgedAt >= prev.purgedAt) {
      byKey.set(key, entry);
    }
  }
  await writeJsonLocalHandle(BOARD_PURGED_TOMBSTONES_HANDLE_ID, [...byKey.values()]);
}

export function webUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      return url;
    }
  } catch {
    // Browser's non-web URLs and incomplete values cannot be captured.
  }
}

export function pageOriginPattern(value: string | undefined) {
  const url = webUrl(value);
  return url ? `${url.protocol}//${url.hostname}/*` : undefined;
}

export function uuidV7(at: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let timestamp = BigInt(at);
  for (let index = 5; index >= 0; index--) {
    bytes[index] = Number(timestamp & 255n);
    timestamp >>= 8n;
  }
  bytes[6] = (bytes[6]! & 15) | 112;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
}
