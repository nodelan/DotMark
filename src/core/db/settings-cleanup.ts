import { isDiagnosticCode, type DiagnosticDetail, type DiagnosticEvent } from '../diagnostics';
import { deleteReadingPositions } from '../reading-positions';
import { stampFieldClock } from '../sync/board-merge';
import { DAY_MS } from '../sync/shared';
import { allocateBoardClock, emitLibraryMutated } from './clock';
import { db } from './database';
import { purgeTrashedItemsInTx } from './items';
import type { BookmarkMap, Item, Settings } from './types';

export const trashCleanupDayOptions = [7, 30, 90] as const;
export const trashCleanupAlarm = 'auto-trash-cleanup';
export const trashCleanupIntervalMinutes = 12 * 60;
export const readCleanupDayOptions = [30, 90, 180] as const;
export const readCleanupAlarm = 'auto-read-cleanup';
export const readCleanupIntervalMinutes = 12 * 60;
export const diagnosticLimit = 100;
export const diagnosticRetentionDays = 7;
export const diagnosticRetentionMs = diagnosticRetentionDays * DAY_MS;

export interface CleanupStats { matched: number; total: number }
export type EditableSettings = Pick<Settings, 'language' | 'theme' | 'defaultSort' | 'trashCleanDays' | 'readCleanupMode' | 'readCleanDays'>;

export async function getSettings(): Promise<Settings> {
  const defaults: Settings = {
    id: 'preferences', language: globalThis.navigator?.language?.startsWith('zh') ? 'zh-CN' : 'en',
    theme: 'system', defaultSort: 'custom', askFolderOnSingle: false, askFolderOnBatch: true, autoMarkReading: true,
    trashCleanDays: 30, readCleanupMode: 'manual', readCleanDays: 90,
    aiFeatures: { autoClassify: 'manual', summary: false, noteGen: false, organizeBookmarks: false, organizeBoard: false },
  };
  const stored = await db.settings.get('preferences');
  if (!stored) return defaults;
  return {
    ...defaults, ...stored,
    trashCleanDays: trashCleanupDayOptions.includes(stored.trashCleanDays) ? stored.trashCleanDays : defaults.trashCleanDays,
    readCleanDays: readCleanupDayOptions.includes(stored.readCleanDays) ? stored.readCleanDays : defaults.readCleanDays,
    readCleanupMode: stored.readCleanupMode === 'auto' || stored.readCleanupMode === 'manual' ? stored.readCleanupMode : defaults.readCleanupMode,
  };
}

export const changeSettings = (changes: Partial<EditableSettings>) =>
  db.transaction('rw', db.settings, async () => { await db.settings.put({ ...(await getSettings()), ...changes }); });

const isTrashed = (item: Item) => item.deletedAt !== null;
const isExpiredTrash = (item: Item, days: number, cutoff: number) => isTrashed(item) && (days <= 0 || item.deletedAt! <= cutoff);
const isActiveRead = (item: Item) => item.deletedAt === null && item.archivedAt === null && item.readState === 'read';
const isExpiredRead = (item: Item, days: number, cutoff: number) =>
  isActiveRead(item) && (days <= 0 || (item.readAt !== null && item.readAt > 0 && item.readAt <= cutoff));

async function collectCleanupStats(
  scope: (item: Item) => boolean, match: (item: Item, days: number, cutoff: number) => boolean, days: number, now: number,
): Promise<CleanupStats> {
  const items = await db.items.filter(scope).toArray();
  const cutoff = now - days * DAY_MS;
  return { matched: items.filter(item => match(item, days, cutoff)).length, total: items.length };
}

export const getTrashCleanupStats = (days: number, now = Date.now()) => collectCleanupStats(isTrashed, isExpiredTrash, days, now);
export const getReadCleanupStats = (days: number, now = Date.now()) => collectCleanupStats(isActiveRead, isExpiredRead, days, now);

export async function cleanupTrashedPages(days: number, now = Date.now()): Promise<number> {
  const tick = await allocateBoardClock(now);
  const cutoff = now - days * DAY_MS;
  const deletedIds = await db.transaction('rw', db.items, db.notes, db.localHandles, async () => {
    const targets = await db.items.filter(item => isExpiredTrash(item, days, cutoff)).toArray();
    await purgeTrashedItemsInTx(targets, Math.max(now, tick.timestamp), tick.deviceId);
    return targets.map(item => item.id);
  });
  if (deletedIds.length) {
    await deleteReadingPositions(deletedIds);
    emitLibraryMutated('local');
  }
  return deletedIds.length;
}

export async function cleanupReadPages(days: number, now = Date.now()): Promise<number> {
  const tick = await allocateBoardClock(now);
  const cutoff = now - days * DAY_MS;
  const count = await db.transaction('rw', db.items, async () => {
    const targets = await db.items.filter(item => isExpiredRead(item, days, cutoff)).toArray();
    if (!targets.length) return 0;
    const at = Math.max(now, tick.timestamp);
    await db.items.bulkUpdate(targets.map(item => ({
      key: item.id,
      changes: { deletedAt: at, updatedAt: at, fieldClock: stampFieldClock(item.fieldClock, ['deletedAt'], tick.clock) },
    })));
    return targets.length;
  });
  if (count > 0) emitLibraryMutated('local');
  return count;
}

export async function runAutoTrashCleanup(now = Date.now()): Promise<number> {
  const count = await cleanupTrashedPages((await getSettings()).trashCleanDays, now);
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

export const pruneExpiredDiagnostics = (now = Date.now()): Promise<number> =>
  db.diagnostics.where('at').below(now - diagnosticRetentionMs).delete();

export async function logDiagnostic<Event extends DiagnosticEvent>(event: Event, detail: DiagnosticDetail<Event>) {
  if (!isDiagnosticCode(event, detail)) return;
  await db.transaction('rw', db.diagnostics, async () => {
    const now = Date.now();
    await pruneExpiredDiagnostics(now);
    await db.diagnostics.add({ at: now, event, detail });
    const count = await db.diagnostics.count();
    if (count > diagnosticLimit) {
      await db.diagnostics.bulkDelete(await db.diagnostics.orderBy('id').limit(count - diagnosticLimit).primaryKeys());
    }
  }).catch(() => {});
}

export const logCapture = (coverSource: DiagnosticDetail<'capture'>) => logDiagnostic('capture', coverSource);

export async function listDiagnostics(now = Date.now()) {
  const cutoff = now - diagnosticRetentionMs;
  const entries = await db.diagnostics.orderBy('id').reverse()
    .filter(({ at, event, detail }) => typeof at === 'number' && Number.isFinite(at)
      && Number.isFinite(new Date(at).getTime()) && at >= cutoff && isDiagnosticCode(event, detail))
    .limit(diagnosticLimit).toArray();
  return entries.map(({ at, event, detail }) => ({ at, event, detail }));
}

export function logRuntimeErrors(context: 'background' | 'board' | 'side-panel' | 'settings') {
  for (const type of ['error', 'unhandledrejection']) {
    globalThis.addEventListener?.(type, () => { void logDiagnostic(context, 'runtime-error'); });
  }
}

export const listBookmarkMaps = (profileKey: string): Promise<BookmarkMap[]> =>
  db.bookmarkMap.where('[profileKey+chromeBookmarkId]').between([profileKey, ''], [profileKey, '\uffff']).toArray();
export const putBookmarkMaps = async (records: BookmarkMap[]): Promise<void> => { if (records.length) await db.bookmarkMap.bulkPut(records); };
export const deleteBookmarkMaps = async (keys: Array<[string, string]>): Promise<void> => { if (keys.length) await db.bookmarkMap.bulkDelete(keys); };
