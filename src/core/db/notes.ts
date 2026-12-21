import { stampFieldClock } from '../sync/board-merge';
import { decodeNoteAnchor } from '../sync/shared';
import { allocateBoardClock, emitLibraryMutated, uuidV7, webUrl } from './clock';
import { db } from './database';
import { type PageCaptureMetadata, putPage } from './items';
import { logDiagnostic } from './settings-cleanup';
import type { Item, Note, NoteAnchor } from './types';

export type ManualNoteEdits = Pick<Note, 'handwrittenMd' | 'displayMode'>;

export const ALL_NOTE_CLOCK_FIELDS = [
  'handwrittenMd', 'aiSummaryMd', 'displayMode', 'anchors', 'deletedAt',
] as const;

export function sanitizeNoteAnchors(value: unknown): NoteAnchor[] {
  if (!Array.isArray(value)) return [];
  const anchors: NoteAnchor[] = [];
  for (const entry of value) {
    const anchor = decodeNoteAnchor(entry);
    if (!anchor) continue;
    const { imageUrl, ...fields } = anchor;
    const normalizedImageUrl = webUrl(imageUrl)?.href;
    anchors.push(normalizedImageUrl ? { ...fields, imageUrl: normalizedImageUrl } : fields);
  }
  return anchors;
}

export function mergeNoteAnchors(existing: NoteAnchor[], incoming: NoteAnchor[]): NoteAnchor[] {
  if (!incoming.length) return existing;
  if (!existing.length) return incoming;
  const byBlock = new Map<string, NoteAnchor>();
  for (const anchor of existing) byBlock.set(anchor.blockId, anchor);
  for (const anchor of incoming) byBlock.set(anchor.blockId, anchor);
  return [...byBlock.values()];
}

async function upsertItemNoteInTx(
  item: Item,
  changes: ManualNoteEdits,
  tick: { timestamp: number; clock: string },
): Promise<Note> {
  const existing = await db.notes.where('itemId').equals(item.id).first();
  const at = tick.timestamp;
  const note: Note = {
    id: uuidV7(at),
    itemId: item.id,
    sourceUrl: item.url,
    aiSummaryMd: '',
    anchors: [],
    createdAt: at,
    ...existing,
    ...changes,
    updatedAt: at,
    deletedAt: null,
    fieldClock: stampFieldClock(
      existing?.fieldClock,
      existing ? ['handwrittenMd', 'displayMode', 'deletedAt'] : ALL_NOTE_CLOCK_FIELDS,
      tick.clock,
    ),
  };
  await db.notes.put(note);
  return note;
}

export async function savePageWithNote(metadata: PageCaptureMetadata, changes: ManualNoteEdits, projectId?: string | null) {
  const itemTick = await allocateBoardClock();
  const noteTick = await allocateBoardClock(itemTick.timestamp);
  const result = await db.transaction('rw', db.items, db.projects, db.notes, async () => {
    const item = await putPage(metadata, projectId, itemTick);
    const note = await upsertItemNoteInTx(item, changes, noteTick);
    return { item, note };
  });
  emitLibraryMutated('local');
  return result;
}

export async function getItemNote(itemId: string) {
  const note = await db.notes.where('itemId').equals(itemId).first();
  return note?.deletedAt === null ? note : undefined;
}

export async function saveItemNote(itemId: string, changes: ManualNoteEdits) {
  try {
    const tick = await allocateBoardClock();
    const note = await db.transaction('rw', db.items, db.notes, async () => {
      const item = await db.items.get(itemId);
      if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
      return upsertItemNoteInTx(item, changes, tick);
    });
    emitLibraryMutated('local');
    return note;
  } catch (error: unknown) {
    void logDiagnostic('save-note', error instanceof Error && error.message === 'NO_WEB_PAGE' ? 'NO_WEB_PAGE' : 'CAPTURE_FAILED');
    throw error;
  }
}

async function appendItemNoteAnchorInTx(
  item: Item,
  rawAnchor: NoteAnchor,
  tick: { timestamp: number; clock: string },
): Promise<Note> {
  const sanitized = sanitizeNoteAnchors([rawAnchor])[0];
  if (!sanitized) throw new Error('CAPTURE_FAILED');
  const existing = await db.notes.where('itemId').equals(item.id).first();
  const at = tick.timestamp;
  const previousAnchors = existing && existing.deletedAt === null ? existing.anchors : [];
  const nextAnchors = mergeNoteAnchors(previousAnchors, [sanitized]);
  const note: Note = {
    id: uuidV7(at),
    itemId: item.id,
    sourceUrl: item.url,
    handwrittenMd: '',
    aiSummaryMd: '',
    displayMode: 'text',
    createdAt: at,
    ...existing,
    anchors: nextAnchors,
    updatedAt: at,
    deletedAt: null,
    fieldClock: stampFieldClock(
      existing?.fieldClock,
      existing ? ['anchors', 'deletedAt'] : ALL_NOTE_CLOCK_FIELDS,
      tick.clock,
    ),
  };
  await db.notes.put(note);
  return note;
}

export async function savePageWithAnchor(
  metadata: PageCaptureMetadata,
  anchor: NoteAnchor,
  projectId?: string | null,
) {
  const itemTick = await allocateBoardClock();
  const noteTick = await allocateBoardClock(itemTick.timestamp);
  const result = await db.transaction('rw', db.items, db.projects, db.notes, async () => {
    const item = await putPage(metadata, projectId, itemTick);
    const note = await appendItemNoteAnchorInTx(item, anchor, noteTick);
    return { item, note };
  });
  emitLibraryMutated('local');
  return result;
}

export async function appendItemNoteAnchor(itemId: string, anchor: NoteAnchor) {
  const tick = await allocateBoardClock();
  const note = await db.transaction('rw', db.items, db.notes, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    return appendItemNoteAnchorInTx(item, anchor, tick);
  });
  emitLibraryMutated('local');
  return note;
}

export async function removeItemNoteAnchor(itemId: string, blockId: string) {
  const tick = await allocateBoardClock();
  const note = await db.transaction('rw', db.items, db.notes, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const existing = await db.notes.where('itemId').equals(itemId).first();
    if (!existing || existing.deletedAt !== null) return undefined;
    const nextAnchors = existing.anchors.filter(anchor => anchor.blockId !== blockId);
    if (nextAnchors.length === existing.anchors.length) return existing;
    const updated: Note = {
      ...existing,
      anchors: nextAnchors,
      updatedAt: tick.timestamp,
      deletedAt: null,
      fieldClock: stampFieldClock(existing.fieldClock, ['anchors', 'deletedAt'], tick.clock),
    };
    await db.notes.put(updated);
    return updated;
  });
  if (note) emitLibraryMutated('local');
  return note;
}

export async function resolveItemNoteConflict(
  itemId: string,
  options: { handwrittenMd?: string; displayMode?: Note['displayMode'] } = {},
) {
  const tick = await allocateBoardClock();
  const note = await db.transaction('rw', db.items, db.notes, async () => {
    const item = await db.items.get(itemId);
    if (!item || item.deletedAt !== null) throw new Error('NO_WEB_PAGE');
    const existing = await db.notes.where('itemId').equals(itemId).first();
    if (!existing) return undefined;
    const changedFields: string[] = ['conflictCopyMd', 'deletedAt'];
    if (options.handwrittenMd !== undefined) changedFields.push('handwrittenMd');
    if (options.displayMode !== undefined) changedFields.push('displayMode');
    const nextNote: Note = {
      ...existing,
      ...(options.handwrittenMd !== undefined ? { handwrittenMd: options.handwrittenMd } : {}),
      ...(options.displayMode !== undefined ? { displayMode: options.displayMode } : {}),
      conflictCopyMd: null,
      updatedAt: tick.timestamp,
      deletedAt: null,
      fieldClock: stampFieldClock(existing.fieldClock, changedFields, tick.clock),
    };
    await db.notes.put(nextNote);
    return nextNote;
  });
  if (note) emitLibraryMutated('local');
  return note;
}
