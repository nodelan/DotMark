import { isDiagnosticCode, type DiagnosticDetail, type DiagnosticEvent } from '../diagnostics';
import { deleteReadingPositions } from '../reading-positions';
import { stampFieldClock } from '../sync/board-merge';
import { allocateBoardClock, emitLibraryMutated } from './clock';
import { db } from './database';
import { purgeTrashedItemsInTx } from './items';
import type { BookmarkMap, Settings } from './types';

export const trashCleanupDayOptions = [7, 30, 90] as const;
export const trashCleanupAlarm = 'auto-trash-cleanup';
export const trashCleanupIntervalMinutes = 12 * 60;
export const readCleanupDayOptions = [30, 90, 180] as const;
export const readCleanupAlarm = 'auto-read-cleanup';
export const readCleanupIntervalMinutes = 12 * 60;
const cleanupDayMs = 24 * 60 * 60 * 1000;

export interface CleanupStats {
  matched: number;
  total: number;
}

export type EditableSettings = Pick<
  Settings,
  'language' | 'theme' | 'defaultSort' | 'trashCleanDays' | 'readCleanupMode' | 'readCleanDays'
>;

export async function getSettings(): Promise<Settings> {
  const defaults: Settings = {
    id: 'preferences',
    language: globalThis.navigator?.language.startsWith('zh') ? 'zh-CN' : 'en',
    theme: 'system',
    defaultSort: 'custom',
    askFolderOnSingle: false,
    askFolderOnBatch: true,
    autoMarkReading: true,
    trashCleanDays: 30,
    readCleanupMode: 'manual',
    readCleanDays: 90,
    aiFeatures: { autoClassify: 'manual', summary: false, noteGen: false, organizeBookmarks: false, organizeBoard: false },
  };
  const stored = await db.settings.get('preferences');
  if (!stored) return defaults;
  return {
    ...defaults,
    ...stored,
    trashCleanDays: trashCleanupDayOptions.includes(stored.trashCleanDays) ? stored.trashCleanDays : defaults.trashCleanDays,
  };
}

export function changeSettings(changes: Partial<EditableSettings>) {
  return db.transaction('rw', db.settings, async () => {
    const current = await getSettings();
    await db.settings.put({ ...current, ...changes });
  });
}

export async function getTrashCleanupStats(days: number, now = Date.now()): Promise<CleanupStats> {
  const trashed = await db.items
    .filter(item => item.deletedAt !== null)
    .toArray();
  const cutoff = now - days * cleanupDayMs;
  const matched = days <= 0
    ? trashed.length
    : trashed.filter(item => item.deletedAt !== null && item.deletedAt <= cutoff).length;
  return { matched, total: trashed.length };
}

export async function cleanupTrashedPages(days: number, now = Date.now()): Promise<number> {
  const tick = await allocateBoardClock(now);
  const deletedIds = await db.transaction('rw', db.items, db.notes, db.localHandles, async () => {
    const cutoff = now - days * cleanupDayMs;
    const targets = await db.items
      .filter(item => item.deletedAt !== null
        && (days <= 0 || item.deletedAt <= cutoff))
      .toArray();
    const purgedAt = Math.max(now, tick.timestamp);
    await purgeTrashedItemsInTx(targets, purgedAt, tick.deviceId);
    return targets.map(item => item.id);
  });
  if (deletedIds.length > 0) {
    await deleteReadingPositions(deletedIds);
    emitLibraryMutated('local');
  }
  return deletedIds.length;
}

export async function getReadCleanupStats(days: number, now = Date.now()): Promise<CleanupStats> {
  const readItems = await db.items
    .filter(item => item.deletedAt === null && item.archivedAt === null && item.readState === 'read')
    .toArray();
  const cutoff = now - days * cleanupDayMs;
  const matched = days <= 0
    ? readItems.length
    : readItems.filter(item => item.readAt !== null && item.readAt > 0 && item.readAt <= cutoff).length;
  return { matched, total: readItems.length };
}

export async function cleanupReadPages(days: number, now = Date.now()): Promise<number> {
  const tick = await allocateBoardClock(now);
  const count = await db.transaction('rw', db.items, async () => {
    const cutoff = now - days * cleanupDayMs;
    const targets = await db.items
      .filter(item => item.deletedAt === null
        && item.archivedAt === null
        && item.readState === 'read'
        && (days <= 0 || (item.readAt !== null && item.readAt > 0 && item.readAt <= cutoff)))
      .toArray();
    if (!targets.length) return 0;
    const at = Math.max(now, tick.timestamp);
    await db.items.bulkUpdate(targets.map(item => ({
      key: item.id,
      changes: {
        deletedAt: at,
        updatedAt: at,
        fieldClock: stampFieldClock(item.fieldClock, ['deletedAt'], tick.clock),
      },
    })));
    return targets.length;
  });
  if (count > 0) emitLibraryMutated('local');
  return count;
}

export async function runAutoTrashCleanup(now = Date.now()): Promise<number> {
  const settings = await getSettings();
  const count = await cleanupTrashedPages(settings.trashCleanDays, now);
  if (count > 0) await logDiagnostic('cleanup', 'auto-trash-cleaned');
  return count;
}

export async function runAutoReadCleanup(now = Date.now()): Promise<number> {
  const settings = await getSettings();
  if (settings.readCleanupMode !== 'auto') return 0;
  const count = await cleanupReadPages(settings.readCleanDays, now);
  if (count > 0) await logDiagnostic('cleanup', 'auto-read-cleaned');
  return count;
}

export const diagnosticLimit = 100;
export const diagnosticRetentionDays = 7;
export const diagnosticRetentionMs = diagnosticRetentionDays * 24 * 60 * 60 * 1000;

export function pruneExpiredDiagnostics(now = Date.now()): Promise<number> {
  const cutoff = now - diagnosticRetentionMs;
  return db.diagnostics.where('at').below(cutoff).delete();
}

export async function logDiagnostic<Event extends DiagnosticEvent>(event: Event, detail: DiagnosticDetail<Event>) {
  if (!isDiagnosticCode(event, detail)) return;
  await db.transaction('rw', db.diagnostics, async () => {
    const now = Date.now();
    await pruneExpiredDiagnostics(now);
    await db.diagnostics.add({ at: now, event, detail });
    const count = await db.diagnostics.count();
    if (count > diagnosticLimit) {
      const oldest = await db.diagnostics.orderBy('id').limit(count - diagnosticLimit).primaryKeys();
      await db.diagnostics.bulkDelete(oldest);
    }
  }).catch(() => {});
}

export function logCapture(coverSource: DiagnosticDetail<'capture'>) {
  return logDiagnostic('capture', coverSource);
}

export async function listDiagnostics(now = Date.now()) {
  const cutoff = now - diagnosticRetentionMs;
  const entries = await db.diagnostics
    .orderBy('id')
    .reverse()
    .filter(({ at, event, detail }) => typeof at === 'number'
      && Number.isFinite(at)
      && Number.isFinite(new Date(at).getTime())
      && at >= cutoff
      && isDiagnosticCode(event, detail))
    .limit(diagnosticLimit)
    .toArray();
  return entries.map(({ at, event, detail }) => ({ at, event, detail }));
}

export function logRuntimeErrors(context: 'background' | 'board' | 'side-panel' | 'settings') {
  for (const type of ['error', 'unhandledrejection']) {
    globalThis.addEventListener?.(type, () => { void logDiagnostic(context, 'runtime-error'); });
  }
}

export function listBookmarkMaps(profileKey: string): Promise<BookmarkMap[]> {
  return db.bookmarkMap.where('[profileKey+chromeBookmarkId]')
    .between([profileKey, ''], [profileKey, '\uffff'])
    .toArray();
}

export async function putBookmarkMaps(records: BookmarkMap[]): Promise<void> {
  if (!records.length) return;
  await db.bookmarkMap.bulkPut(records);
}

export async function deleteBookmarkMaps(keys: Array<[string, string]>): Promise<void> {
  if (!keys.length) return;
  await db.bookmarkMap.bulkDelete(keys);
}
