import { nextHlcTick, stampFieldClock } from '../sync/board-merge';
import { sanitizeNoteAnchors } from '../sync/shared';
import { allocateBoardClock, emitLibraryMutated, uuidV7 } from './clock';
import { db } from './database';
import { type PageCaptureMetadata, putPage } from './items';
import { logDiagnostic } from './settings-cleanup';
import type { Item, Note, NoteAnchor } from './types';

export { sanitizeNoteAnchors };
export type ManualNoteEdits = Pick<Note, 'handwrittenMd' | 'displayMode'>;
export interface AiNoteUpdates {
  generatedMd?: string;
  aiSummaryMd?: string;
  baseHandwrittenMd?: string;
  anchors: NoteAnchor[];
  displayMode?: Note['displayMode'];
}
export const ALL_NOTE_CLOCK_FIELDS = ['handwrittenMd', 'aiSummaryMd', 'displayMode', 'anchors', 'deletedAt'] as const;

export function mergeGeneratedNoteMarkdown(existingMd: string, generatedMd: string): string {
  const incoming = generatedMd.trim();
  if (!incoming) return existingMd;
  const existing = existingMd.trimEnd();
  if (!existing.trim()) return incoming;
  return `${existing}\n\n${incoming}`;
}

type BoardTick = { timestamp: number; clock: string };

export function mergeNoteAnchors(existing: NoteAnchor[], incoming: NoteAnchor[]): NoteAnchor[] {
  if (!incoming.length) return existing;
  if (!existing.length) return incoming;
  const byBlock = new Map(existing.map(a => [a.blockId, a]));
  for (const a of incoming) byBlock.set(a.blockId, a);
  return [...byBlock.values()];
}

async function upsertNoteRecordInTx(
  item: Item, tick: BoardTick,
  buildPatch: (active: Note | undefined) => { patch: Partial<Note>; fields: readonly string[] },
): Promise<Note> {
  const existing = await db.notes.where('itemId').equals(item.id).first();
  const active = existing?.deletedAt === null ? existing : undefined;
  const { patch, fields } = buildPatch(active);
  const at = tick.timestamp;
  const clockFields = active
    ? [...fields, 'deletedAt']
    : [...ALL_NOTE_CLOCK_FIELDS, ...(existing?.conflictCopyMd != null ? ['conflictCopyMd'] : [])];

  const base: Note = active ?? {
    id: existing?.id ?? uuidV7(at), itemId: item.id, sourceUrl: item.url,
    handwrittenMd: '', aiSummaryMd: '', displayMode: 'text', anchors: [],
    ...(existing ? { conflictCopyMd: null } : {}), createdAt: existing?.createdAt ?? at, updatedAt: at, deletedAt: null,
  };
  const note: Note = {
    ...base, ...patch, sourceUrl: item.url, updatedAt: at, deletedAt: null,
    fieldClock: stampFieldClock((active ?? existing)?.fieldClock, clockFields, tick.clock),
  };
  await db.notes.put(note);
  return note;
}

const upsertItemNoteInTx = (item: Item, changes: ManualNoteEdits, tick: BoardTick) =>
  upsertNoteRecordInTx(item, tick, () => ({ patch: changes, fields: ['handwrittenMd', 'displayMode'] }));

function appendItemNoteAnchorInTx(item: Item, rawAnchor: NoteAnchor, tick: BoardTick): Promise<Note> {
  const sanitized = sanitizeNoteAnchors([rawAnchor])[0];
  if (!sanitized) throw new Error('CAPTURE_FAILED');
  return upsertNoteRecordInTx(item, tick, active => ({
    patch: { anchors: mergeNoteAnchors(active?.anchors ?? [], [sanitized]) }, fields: ['anchors'],
  }));
}

function upsertAiNoteInTx(item: Item, updates: AiNoteUpdates, tick: BoardTick): Promise<Note> {
  const sanitizedAnchors = sanitizeNoteAnchors(updates.anchors);
  const displayMode = updates.displayMode === 'rich' || updates.displayMode === 'text' ? updates.displayMode : undefined;
  const incomingMd = (updates.generatedMd ?? updates.aiSummaryMd ?? '').trim();
  return upsertNoteRecordInTx(item, tick, active => {
    const baseMd = updates.baseHandwrittenMd !== undefined ? updates.baseHandwrittenMd : (active?.handwrittenMd ?? '');
    const handwrittenMd = mergeGeneratedNoteMarkdown(baseMd, incomingMd);
    const patch: Partial<Note> = {
      handwrittenMd,
      anchors: mergeNoteAnchors(active?.anchors ?? [], sanitizedAnchors),
      ...(displayMode ? { displayMode } : {}),
    };
    const fields = ['handwrittenMd', 'anchors', ...(displayMode ? ['displayMode'] : [])];
    return { patch, fields };
  });
}

async function savePageWithNoteTx(
  metadata: PageCaptureMetadata, projectId: string | null | undefined, writeNote: (item: Item, tick: BoardTick) => Promise<Note>,
) {
  const itemTick = await allocateBoardClock();
  const noteTick = nextHlcTick(itemTick.deviceId, itemTick.timestamp);
  const result = await db.transaction('rw', db.items, db.projects, db.notes, async () => {
    const item = await putPage(metadata, projectId, itemTick);
    return { item, note: await writeNote(item, noteTick) };
  });
  emitLibraryMutated('local');
  return result;
}

export const savePageWithNote = (metadata: PageCaptureMetadata, changes: ManualNoteEdits, projectId?: string | null) =>
  savePageWithNoteTx(metadata, projectId, (item, tick) => upsertItemNoteInTx(item, changes, tick));

export const savePageWithAnchor = (metadata: PageCaptureMetadata, anchor: NoteAnchor, projectId?: string | null) =>
  savePageWithNoteTx(metadata, projectId, (item, tick) => appendItemNoteAnchorInTx(item, anchor, tick));

export const savePageWithAiNote = (metadata: PageCaptureMetadata, updates: AiNoteUpdates, projectId?: string | null): Promise<{ item: Item; note: Note }> =>
  savePageWithNoteTx(metadata, projectId, (item, tick) => upsertAiNoteInTx(item, updates, tick));

export async function getItemNote(itemId: string) {
  const note = await db.notes.where('itemId').equals(itemId).first();
  return note?.deletedAt === null ? note : undefined;
}

async function withActiveItemNoteTx<T>(
  itemId: string, run: (item: Item, tick: BoardTick) => Promise<{ result: T; changed: boolean }>,
): Promise<T> {
  const tick = await allocateBoardClock();
  const { result, changed } = await db.transaction('rw', db.items, db.notes, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    return run(item, tick);
  });
  if (changed) emitLibraryMutated('local');
  return result;
}

export async function saveItemNote(itemId: string, changes: ManualNoteEdits) {
  try {
    return await withActiveItemNoteTx(itemId, async (item, tick) => ({ result: await upsertItemNoteInTx(item, changes, tick), changed: true }));
  } catch (error: unknown) {
    void logDiagnostic('save-note', error instanceof Error && error.message === 'NO_WEB_PAGE' ? 'NO_WEB_PAGE' : 'CAPTURE_FAILED');
    throw error;
  }
}

export const appendItemNoteAnchor = (itemId: string, anchor: NoteAnchor) =>
  withActiveItemNoteTx(itemId, async (item, tick) => ({ result: await appendItemNoteAnchorInTx(item, anchor, tick), changed: true }));

export const saveAiGeneratedNote = (itemId: string, updates: AiNoteUpdates): Promise<Note> =>
  withActiveItemNoteTx(itemId, async (item, tick) => ({ result: await upsertAiNoteInTx(item, updates, tick), changed: true }));

export const setItemNoteDisplayMode = (itemId: string, displayMode: Note['displayMode']): Promise<Note | undefined> =>
  withActiveItemNoteTx<Note | undefined>(itemId, async (_item, tick) => {
    const existing = await db.notes.where('itemId').equals(itemId).first();
    if (!existing || existing.deletedAt !== null) return { result: undefined, changed: false };
    if (existing.displayMode === displayMode) return { result: existing, changed: false };
    const updated: Note = {
      ...existing,
      displayMode,
      updatedAt: tick.timestamp,
      fieldClock: stampFieldClock(existing.fieldClock, ['displayMode'], tick.clock),
    };
    await db.notes.put(updated);
    return { result: updated, changed: true };
  });

export const removeItemNoteAnchor = (itemId: string, blockId: string) =>
  withActiveItemNoteTx<Note | undefined>(itemId, async (_item, tick) => {
    const existing = await db.notes.where('itemId').equals(itemId).first();
    if (!existing || existing.deletedAt !== null) return { result: undefined, changed: false };
    const anchors = existing.anchors.filter(a => a.blockId !== blockId);
    if (anchors.length === existing.anchors.length) return { result: existing, changed: false };
    const updated: Note = {
      ...existing, anchors, updatedAt: tick.timestamp, deletedAt: null,
      fieldClock: stampFieldClock(existing.fieldClock, ['anchors', 'deletedAt'], tick.clock),
    };
    await db.notes.put(updated);
    return { result: updated, changed: true };
  });

export const resolveItemNoteConflict = (itemId: string, options: { handwrittenMd?: string; displayMode?: Note['displayMode'] } = {}) =>
  withActiveItemNoteTx<Note | undefined>(itemId, async (_item, tick) => {
    const existing = await db.notes.where('itemId').equals(itemId).first();
    if (!existing) return { result: undefined, changed: false };
    const fields = ['conflictCopyMd', 'deletedAt', ...(options.handwrittenMd !== undefined ? ['handwrittenMd'] : []), ...(options.displayMode !== undefined ? ['displayMode'] : [])];
    const nextNote: Note = {
      ...existing,
      ...(options.handwrittenMd !== undefined ? { handwrittenMd: options.handwrittenMd } : {}),
      ...(options.displayMode !== undefined ? { displayMode: options.displayMode } : {}),
      conflictCopyMd: null, updatedAt: tick.timestamp, deletedAt: null,
      fieldClock: stampFieldClock(existing.fieldClock, fields, tick.clock),
    };
    await db.notes.put(nextNote);
    return { result: nextNote, changed: true };
  });
