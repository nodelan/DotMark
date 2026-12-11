import { liveQuery } from 'dexie';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { BookmarkTrashInput } from '../core/bookmark-trash';
import { db } from '../core/db/database';
import { findSavedPage, getItemNote, getSettings, listProjects } from '../core/db/library';
import type { Item, Note, Project, Settings } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import type { BrowserBookmarkItem } from './browser-bookmarks';

export type BoardCategory = 'dashboard' | 'all' | null | { projectId: string };

export interface LibraryMeta {
  projects: Project[];
  aiConfigured: boolean;
}

export interface CurrentPageState {
  ready: boolean;
  key: string;
  item: Item | undefined;
  current: Item | undefined;
  archived: Item | undefined;
  trashed: Item | undefined;
  noteOwner: Item | undefined;
  note: Note | undefined;
  setNote: (note: Note | undefined) => void;
}

const EMPTY_NOTE_IDS: ReadonlySet<string> = new Set();

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

export function matchesBoardCategory(item: Item, category: BoardCategory) {
  if (category === 'dashboard') return item.inDashboard === true;
  return category === 'all' || item.projectId === (category?.projectId ?? null);
}

export async function loadLibraryMeta(): Promise<LibraryMeta> {
  const [projects, ai] = await Promise.all([
    listProjects(),
    db.localSecrets.get('ai'),
  ]);
  return {
    projects,
    aiConfigured: Boolean(ai && (ai.provider === 'chrome' || ai.apiKey)),
  };
}

export async function loadLibraryBase() {
  const [meta, notes] = await Promise.all([
    loadLibraryMeta(),
    db.notes.filter(note => note.deletedAt === null).toArray(),
  ]);
  return {
    ...meta,
    notes: new Map(notes.map(note => [note.itemId, note])),
  };
}

export async function loadActiveItems(): Promise<Item[]> {
  return db.items.orderBy('savedAt').reverse()
    .filter(item => item.deletedAt === null && item.archivedAt === null)
    .toArray();
}

export async function loadItemNotePresence(itemIds?: readonly string[]): Promise<Set<string>> {
  const ids = new Set<string>();
  if (itemIds !== undefined) {
    const unique = [...new Set(itemIds)];
    if (unique.length === 0) return ids;
    const notes = await db.notes.where('itemId').anyOf(unique).toArray();
    for (const note of notes) {
      if (note.deletedAt === null && Boolean(note.handwrittenMd)) ids.add(note.itemId);
    }
    return ids;
  }
  await db.notes.each(note => {
    if (note.deletedAt === null && Boolean(note.handwrittenMd)) ids.add(note.itemId);
  });
  return ids;
}

export function useLibraryMeta({ enabled = true, retry = 0, onError }: {
  enabled?: boolean;
  retry?: number;
  onError?: (error: unknown) => void;
} = {}) {
  const [meta, setMeta] = useState<LibraryMeta>();
  const handleError = useEffectEvent((error: unknown) => onError?.(error));

  useEffect(() => {
    if (!enabled) return;
    const subscription = liveQuery(loadLibraryMeta).subscribe({
      next: setMeta,
      error: handleError,
    });
    return () => subscription.unsubscribe();
  }, [enabled, retry]);

  return meta;
}

export function useActiveItems({ enabled = true, retry = 0, onSuccess, onError }: {
  enabled?: boolean;
  retry?: number;
  onSuccess?: () => void;
  onError?: (error: unknown) => void;
} = {}) {
  const [items, setItems] = useState<Item[]>();
  const handleNext = useEffectEvent((value: Item[]) => {
    setItems(value);
    onSuccess?.();
  });
  const handleError = useEffectEvent((error: unknown) => onError?.(error));

  useEffect(() => {
    if (!enabled) return;
    const subscription = liveQuery(loadActiveItems).subscribe({
      next: handleNext,
      error: handleError,
    });
    return () => subscription.unsubscribe();
  }, [enabled, retry]);

  return items;
}

export function useItemNote(itemId: string | undefined, { enabled = true, retry = 0, onError }: {
  enabled?: boolean;
  retry?: number;
  onError?: (error: unknown) => void;
} = {}) {
  const [state, setState] = useState<{ itemId: string; note: Note | undefined }>();
  const handleError = useEffectEvent((error: unknown) => onError?.(error));

  useEffect(() => {
    if (!enabled || !itemId) return;
    const subscription = liveQuery(() => getItemNote(itemId)).subscribe({
      next: note => setState({ itemId, note }),
      error: handleError,
    });
    return () => subscription.unsubscribe();
  }, [enabled, itemId, retry]);

  const setNote = useCallback((note: Note | undefined) => {
    if (!itemId) return;
    setState({ itemId, note });
  }, [itemId]);

  return {
    note: itemId && state?.itemId === itemId ? state.note : undefined,
    setNote,
  };
}

export function useCurrentPageState(currentUrl: string, { enabled = true, retry = 0, onError }: {
  enabled?: boolean;
  retry?: number;
  onError?: (error: unknown) => void;
} = {}): CurrentPageState {
  const key = canonicalKey(currentUrl) ?? '';
  const [itemState, setItemState] = useState<{ key: string; item: Item | undefined }>();
  const [noteState, setNoteState] = useState<{ itemId?: string; optimisticKey?: string; note: Note | undefined }>();
  const handleError = useEffectEvent((error: unknown) => onError?.(error));

  useEffect(() => {
    if (!enabled || !key) return;
    const subscription = liveQuery(async () => await findSavedPage(currentUrl)).subscribe({
      next: item => setItemState({ key, item }),
      error: handleError,
    });
    return () => subscription.unsubscribe();
  }, [enabled, key, currentUrl, retry]);

  const matchedItem = key && itemState?.key === key ? itemState.item : undefined;
  const ready = !key || itemState?.key === key;
  const current = matchedItem && matchedItem.deletedAt === null && matchedItem.archivedAt === null ? matchedItem : undefined;
  const archived = matchedItem && matchedItem.deletedAt === null && matchedItem.archivedAt !== null ? matchedItem : undefined;
  const trashed = matchedItem && matchedItem.deletedAt !== null ? matchedItem : undefined;
  const noteOwner = current ?? archived;
  const noteOwnerId = noteOwner?.id;

  useEffect(() => {
    if (!enabled || !noteOwnerId) return;
    const subscription = liveQuery(() => getItemNote(noteOwnerId)).subscribe({
      next: note => setNoteState({ itemId: noteOwnerId, note }),
      error: handleError,
    });
    return () => subscription.unsubscribe();
  }, [enabled, noteOwnerId, retry]);

  const setNote = useCallback((note: Note | undefined) => {
    if (!key) return;
    setNoteState({
      itemId: note?.itemId ?? noteOwnerId,
      optimisticKey: noteOwnerId ? undefined : key,
      note,
    });
  }, [key, noteOwnerId]);

  const note = !key || trashed
    ? undefined
    : noteOwnerId
      ? (noteState?.itemId === noteOwnerId ? noteState.note : undefined)
      : (noteState?.optimisticKey === key ? noteState.note : undefined);

  return useMemo(() => ({
    ready,
    key,
    item: matchedItem,
    current,
    archived,
    trashed,
    noteOwner,
    note,
    setNote,
  }), [ready, key, matchedItem, current, archived, trashed, noteOwner, note, setNote]);
}

export function useItemNotePresence(itemIds?: readonly string[], { enabled = true, retry = 0, onError }: {
  enabled?: boolean;
  retry?: number;
  onError?: (error: unknown) => void;
} = {}): ReadonlySet<string> {
  const [noteIds, setNoteIds] = useState<ReadonlySet<string>>(EMPTY_NOTE_IDS);
  const noteIdsRef = useRef<ReadonlySet<string>>(EMPTY_NOTE_IDS);
  const handleError = useEffectEvent((error: unknown) => onError?.(error));
  const idsKey = itemIds === undefined ? undefined : [...new Set(itemIds)].sort().join('\0');

  useEffect(() => {
    if (!enabled) return;
    if (idsKey === '') {
      if (noteIdsRef.current.size > 0) {
        noteIdsRef.current = EMPTY_NOTE_IDS;
        setNoteIds(EMPTY_NOTE_IDS);
      }
      return;
    }
    const targetIds = idsKey === undefined ? undefined : idsKey.split('\0');
    const subscription = liveQuery(() => loadItemNotePresence(targetIds)).subscribe({
      next: next => {
        if (setsEqual(noteIdsRef.current, next)) return;
        noteIdsRef.current = next;
        setNoteIds(next);
      },
      error: handleError,
    });
    return () => subscription.unsubscribe();
  }, [enabled, idsKey, retry]);

  return noteIds;
}

export function useSettingsDocumentSync({ titleFor, onError }: {
  titleFor?: (settings: Settings) => string;
  onError?: (error: unknown) => void;
} = {}) {
  const [settings, setSettings] = useState<Settings>();
  const applySettings = useEffectEvent((value: Settings) => {
    setSettings(value);
    document.documentElement.lang = value.language;
    document.documentElement.dataset.theme = value.theme;
    if (titleFor) document.title = titleFor(value);
  });
  const handleError = useEffectEvent((error: unknown) => onError?.(error));

  useEffect(() => {
    const subscription = liveQuery(getSettings).subscribe({
      next: applySettings,
      error: handleError,
    });
    return () => subscription.unsubscribe();
  }, []);

  return settings;
}

export async function updateBrowserBookmark(
  bookmark: BrowserBookmarkItem,
  { title, url, parentId }: { title: string; url: string; parentId?: string },
) {
  await chrome.bookmarks.update(bookmark.id, { title, url });
  if (parentId && parentId !== bookmark.parentId) {
    await chrome.bookmarks.move(bookmark.id, { parentId });
  }
}

export function toBookmarkTrashInput(bookmark: BrowserBookmarkItem): BookmarkTrashInput {
  return {
    id: bookmark.id,
    parentId: bookmark.parentId,
    parentTitle: bookmark.parentTitle,
    index: bookmark.index,
    title: bookmark.title,
    url: bookmark.url,
    dateAdded: bookmark.added,
  };
}
