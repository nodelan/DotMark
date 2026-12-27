import { AI_HEALTH_HANDLE_ID, computeAiConfigFingerprint, getAiHealth } from '../ai/health';
import { pruneTrashedBookmarks } from '../bookmark-trash';
import { isDiagnosticCode, type DiagnosticDetail, type DiagnosticEvent } from '../diagnostics';
import { deleteReadingPositions } from '../reading-positions';
import { stampFieldClock } from '../sync/board-merge';
import { DAY_MS } from '../sync/shared';
import { allocateBoardClockInTx, emitLibraryMutated } from './clock';
import { db } from './database';
import {
  AI_BOARD_LENS_CACHE_HANDLE_ID,
  AI_BOOKMARK_CONSENT_HANDLE_ID,
  AI_BOOKMARK_LENS_CACHE_HANDLE_ID,
} from './handle-ids';
import { purgeTrashedItemsInTx } from './items';
import {
  detectBrowserLanguage, isSupportedLanguage,
  type AiLocalSecret, type BookmarkMap, type Item, type LanguageSource, type PrivacyLockLocalSecret, type RemoteSyncSecret, type Settings,
} from './types';

export const trashCleanupDayOptions = [7, 30, 90] as const;
export const trashCleanupAlarm = 'auto-trash-cleanup';
export const trashCleanupIntervalMinutes = 12 * 60;
export const readCleanupDayOptions = [30, 90, 180] as const;
export const readCleanupAlarm = 'auto-read-cleanup';
export const readCleanupIntervalMinutes = 12 * 60;
export const diagnosticLimit = 100;
export const diagnosticRetentionDays = 7;
export const diagnosticRetentionMs = diagnosticRetentionDays * DAY_MS;

const defaultAiFeatures: Settings['aiFeatures'] = {
  autoClassify: 'manual', summary: false, noteGen: false, organizeBookmarks: false, organizeBoard: false,
};
const aiProviders = ['openai', 'anthropic', 'gemini'] as const satisfies readonly AiLocalSecret['provider'][];

function normalizeAiFeatures(raw: Partial<Settings['aiFeatures']> | undefined): Settings['aiFeatures'] {
  return {
    autoClassify: raw?.autoClassify === 'auto' || raw?.autoClassify === 'manual' ? raw.autoClassify : defaultAiFeatures.autoClassify,
    summary: typeof raw?.summary === 'boolean' ? raw.summary : defaultAiFeatures.summary,
    noteGen: typeof raw?.noteGen === 'boolean' ? raw.noteGen : defaultAiFeatures.noteGen,
    organizeBookmarks: typeof raw?.organizeBookmarks === 'boolean' ? raw.organizeBookmarks : defaultAiFeatures.organizeBookmarks,
    organizeBoard: typeof raw?.organizeBoard === 'boolean' ? raw.organizeBoard : defaultAiFeatures.organizeBoard,
  };
}

export interface CleanupStats { matched: number; total: number }
export type EditableSettings = Pick<
  Settings, 'language' | 'theme' | 'defaultSort' | 'trashCleanDays' | 'readCleanupMode' | 'readCleanDays'
> & { aiFeatures?: Partial<Settings['aiFeatures']> };

export async function getSettings(): Promise<Settings> {
  const defaults: Settings = {
    id: 'preferences', language: detectBrowserLanguage(), languageSource: 'auto',
    theme: 'system', defaultSort: 'custom', askFolderOnSingle: false, askFolderOnBatch: true, autoMarkReading: true,
    trashCleanDays: 30, readCleanupMode: 'manual', readCleanDays: 90,
    aiFeatures: { ...defaultAiFeatures },
  };
  const stored = await db.settings.get('preferences');
  if (!stored) return defaults;
  const isAutoLanguage = stored.languageSource === 'auto' || !isSupportedLanguage(stored.language);
  return {
    ...defaults, ...stored,
    language: isAutoLanguage ? defaults.language : stored.language,
    languageSource: isAutoLanguage ? 'auto' : 'manual',
    trashCleanDays: trashCleanupDayOptions.includes(stored.trashCleanDays) ? stored.trashCleanDays : defaults.trashCleanDays,
    readCleanDays: readCleanupDayOptions.includes(stored.readCleanDays) ? stored.readCleanDays : defaults.readCleanDays,
    readCleanupMode: stored.readCleanupMode === 'auto' || stored.readCleanupMode === 'manual' ? stored.readCleanupMode : defaults.readCleanupMode,
    aiFeatures: normalizeAiFeatures(stored.aiFeatures),
  };
}

const ALL_SETTINGS_CLOCK_FIELDS = [
  'language', 'theme', 'defaultSort', 'trashCleanDays', 'readCleanupMode', 'readCleanDays', 'aiFeatures',
] as const;

export const changeSettings = (changes: Partial<EditableSettings>) =>
  db.transaction('rw', [db.settings, db.localHandles], async () => {
    const current = await getSettings();
    const { aiFeatures, language, ...rest } = changes;
    const explicitLanguage = language !== undefined && isSupportedLanguage(language);
    const nextLanguage = explicitLanguage ? language : current.language;
    const nextLanguageSource: LanguageSource = explicitLanguage ? 'manual' : (current.languageSource ?? 'auto');
    const nextAiFeatures = aiFeatures
      ? normalizeAiFeatures({
        autoClassify: aiFeatures.autoClassify ?? current.aiFeatures.autoClassify,
        summary: aiFeatures.summary ?? current.aiFeatures.summary,
        noteGen: aiFeatures.noteGen ?? current.aiFeatures.noteGen,
        organizeBookmarks: aiFeatures.organizeBookmarks ?? current.aiFeatures.organizeBookmarks,
        organizeBoard: aiFeatures.organizeBoard ?? current.aiFeatures.organizeBoard,
      })
      : current.aiFeatures;
    const merged: Settings = {
      ...current, ...rest, language: nextLanguage, languageSource: nextLanguageSource, aiFeatures: nextAiFeatures,
    };
    const changedFields: string[] = [];
    for (const key of ['language', 'theme', 'defaultSort', 'trashCleanDays', 'readCleanupMode', 'readCleanDays'] as const) {
      if (merged[key] !== current[key]) changedFields.push(key);
    }
    if (explicitLanguage && current.languageSource !== 'manual' && !changedFields.includes('language')) {
      changedFields.push('language');
    }
    if (aiFeatures && (
      nextAiFeatures.autoClassify !== current.aiFeatures.autoClassify
      || nextAiFeatures.summary !== current.aiFeatures.summary
      || nextAiFeatures.noteGen !== current.aiFeatures.noteGen
      || nextAiFeatures.organizeBookmarks !== current.aiFeatures.organizeBookmarks
      || nextAiFeatures.organizeBoard !== current.aiFeatures.organizeBoard
    )) {
      changedFields.push('aiFeatures');
    }
    const tick = await allocateBoardClockInTx();
    const fieldClock = changedFields.length
      ? stampFieldClock(current.fieldClock, changedFields, tick.clock)
      : (current.fieldClock ?? stampFieldClock(undefined, ALL_SETTINGS_CLOCK_FIELDS, tick.clock));
    await db.settings.put({ ...merged, updatedAt: tick.timestamp, fieldClock });
  });

// Local-only BYOK AI secret CRUD; never synced to Obsidian or remote storage and never included in exports.
export async function getAiSecret(): Promise<AiLocalSecret | undefined> {
  const rec = await db.localSecrets.get('ai');
  return rec?.id === 'ai' ? rec : undefined;
}

export async function saveAiSecret(input: Omit<AiLocalSecret, 'id'> | AiLocalSecret): Promise<AiLocalSecret> {
  if (!aiProviders.includes(input.provider)) throw new Error('INVALID_AI_PROVIDER');
  const secret: AiLocalSecret = {
    id: 'ai',
    provider: input.provider,
    apiKey: typeof input.apiKey === 'string' ? input.apiKey.trim() : '',
    baseUrl: typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '',
    model: typeof input.model === 'string' ? input.model.trim() : '',
  };
  const nextFingerprint = computeAiConfigFingerprint(secret);
  await db.transaction('rw', [db.localSecrets, db.localHandles], async () => {
    await db.localSecrets.put(secret);
    const health = await getAiHealth();
    if (health && health.configFingerprint !== nextFingerprint) {
      await db.localHandles.delete(AI_HEALTH_HANDLE_ID);
    }
  });
  return secret;
}

export async function clearAiSecret(): Promise<void> {
  await db.transaction('rw', [db.localSecrets, db.localHandles], async () => {
    await db.localHandles.bulkDelete([
      AI_HEALTH_HANDLE_ID,
      AI_BOARD_LENS_CACHE_HANDLE_ID,
      AI_BOOKMARK_LENS_CACHE_HANDLE_ID,
      AI_BOOKMARK_CONSENT_HANDLE_ID,
    ]);
    await db.localSecrets.delete('ai');
  });
}

// Local-only remote sync credentials & E2EE passphrase CRUD; never synced or exported.
export async function getRemoteSyncSecret<K extends RemoteSyncSecret['id']>(
  id: K,
): Promise<Extract<RemoteSyncSecret, { id: K }> | undefined> {
  const rec = await db.localSecrets.get(id);
  return rec?.id === id ? (rec as Extract<RemoteSyncSecret, { id: K }>) : undefined;
}

export async function saveRemoteSyncSecret(secret: RemoteSyncSecret): Promise<void> {
  await db.localSecrets.put(secret);
}

export async function clearRemoteSyncSecret(id: RemoteSyncSecret['id']): Promise<void> {
  await db.localSecrets.delete(id);
}

// Local-only privacy mode password credential (PBKDF2-SHA256 salt + hash); never synced or exported.
export async function getPrivacyLockSecret(): Promise<PrivacyLockLocalSecret | undefined> {
  const rec = await db.localSecrets.get('privacy-lock-credential');
  return rec?.id === 'privacy-lock-credential' ? rec : undefined;
}

export async function savePrivacyLockSecret(
  secret: Omit<PrivacyLockLocalSecret, 'id'> | PrivacyLockLocalSecret,
): Promise<void> {
  await db.localSecrets.put({
    id: 'privacy-lock-credential',
    saltB64: secret.saltB64,
    hashB64: secret.hashB64,
    iterations: secret.iterations,
    updatedAt: secret.updatedAt,
  });
}

export async function clearPrivacyLockSecret(): Promise<void> {
  await db.localSecrets.delete('privacy-lock-credential');
}

const isActiveRead = (item: Item) => item.deletedAt === null && item.archivedAt === null && item.readState === 'read';
const isExpiredRead = (item: Item, days: number, cutoff: number) =>
  isActiveRead(item) && (days <= 0 || (item.readAt !== null && item.readAt > 0 && item.readAt <= cutoff));

export async function getTrashCleanupStats(days: number, now = Date.now()): Promise<CleanupStats> {
  if (days <= 0) {
    const total = await db.items.orderBy('deletedAt').count();
    return { matched: total, total };
  }
  const cutoff = now - days * DAY_MS;
  return db.transaction('r', db.items, async () => {
    const [total, matched] = await Promise.all([
      db.items.orderBy('deletedAt').count(),
      db.items.where('deletedAt').belowOrEqual(cutoff).count(),
    ]);
    return { matched: Math.min(matched, total), total };
  });
}

export async function getReadCleanupStats(days: number, now = Date.now()): Promise<CleanupStats> {
  const items = await db.items.where('readState').equals('read')
    .filter(item => item.deletedAt === null && item.archivedAt === null)
    .toArray();
  const cutoff = now - days * DAY_MS;
  return { matched: items.filter(item => isExpiredRead(item, days, cutoff)).length, total: items.length };
}

export async function cleanupTrashedPages(days: number, now = Date.now()): Promise<number> {
  const cutoff = now - days * DAY_MS;
  const deletedIds = await db.transaction('rw', [db.items, db.notes, db.localHandles], async () => {
    const targets = days <= 0
      ? await db.items.orderBy('deletedAt').toArray()
      : await db.items.where('deletedAt').belowOrEqual(cutoff).toArray();
    if (!targets.length) return [];
    const tick = await allocateBoardClockInTx(now);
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
  const cutoff = now - days * DAY_MS;
  const count = await db.transaction('rw', [db.items, db.localHandles], async () => {
    const targets = await db.items.where('readState').equals('read')
      .filter(item => isExpiredRead(item, days, cutoff))
      .toArray();
    if (!targets.length) return 0;
    const tick = await allocateBoardClockInTx(now);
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
  const { trashCleanDays } = await getSettings();
  const [count, prunedBookmarks] = await Promise.all([
    cleanupTrashedPages(trashCleanDays, now),
    pruneTrashedBookmarks(trashCleanDays, now).catch(() => 0),
  ]);
  if (count > 0 || prunedBookmarks > 0) await logDiagnostic('cleanup', 'auto-trash-cleaned');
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
