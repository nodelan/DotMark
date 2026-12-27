import { liveQuery } from 'dexie';
import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type RefObject } from 'react';
import { isAiConfigReady } from '../core/ai/config';
import { getAiHealth, isAiHealthVerified, type AiHealthRecord } from '../core/ai/health';
import type { BookmarkTrashInput } from '../core/bookmark-trash';
import { db } from '../core/db/database';
import { findSavedPage, getAiSecret, getItemNote, getSettings, listBoardGroups, listProjects, webUrl } from '../core/db/library';
import type { BoardGroup, Item, Language, Note, NoteAnchor, Project, Settings } from '../core/db/types';
import { canonicalKey } from '../core/lateron/url';
import type { BrowserBookmarkItem } from './browser-bookmarks';
import { browserLanguage } from './messages';
import type { SettingsFeedback } from './settings-transfer-helpers';

export type BoardCategory = 'dashboard' | 'all' | null | { projectId: string };
export type RuntimeReply<T> = { ok: true; data: T } | { ok: false; error: string };
export interface LibraryMeta {
  projects: Project[];
  boardGroups: BoardGroup[];
  aiConfigured: boolean;
  aiVerified: boolean;
  aiHealth: AiHealthRecord | null;
}
export interface CurrentPageState {
  ready: boolean; key: string; item: Item | undefined; current: Item | undefined;
  archived: Item | undefined; trashed: Item | undefined; noteOwner: Item | undefined;
  note: Note | undefined; setNote: (note: Note | undefined) => void;
}
interface QueryOptions { enabled?: boolean; retry?: number; onError?: (error: unknown) => void; }
type FocusableTarget = { focus?: () => void; isConnected?: boolean };
type ChromeEvent<F> = { addListener(fn: F): void; removeListener(fn: F): void } | undefined;

const EMPTY_NOTE_IDS: ReadonlySet<string> = new Set();

export function listenEvents<F>(events: readonly [ChromeEvent<F>], handler: F): () => void;
export function listenEvents<F>(events: readonly ChromeEvent<NoInfer<F>>[], handler: F): () => void;
export function listenEvents<F>(events: readonly ChromeEvent<F>[], handler: F) {
  for (const event of events) event?.addListener(handler);
  return () => { for (const event of events) event?.removeListener(handler); };
}

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

export function formatNotePreview(note: Note | undefined): string {
  if (!note || note.deletedAt !== null) return '';
  const raw = note.handwrittenMd.trim() || note.aiSummaryMd.trim();
  if (raw) {
    const firstLine = raw.split('\n').map(line => line.trim()).find(Boolean) ?? '';
    return firstLine.replace(/^(?:#{1,6}\s+|>\s+|[-*]\s+)/, '').replace(/[*`]/g, '').trim() || raw;
  }
  const first = note.anchors[0];
  return first ? (first.point || first.exactQuote || first.heading || '') : '';
}

export const hasNoteContent = (note: Note | undefined): boolean =>
  Boolean(note && note.deletedAt === null && (note.handwrittenMd.trim() || note.aiSummaryMd.trim() || note.anchors.length > 0));

export function useMountedRef() {
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  return mountedRef;
}

export function useStableCallback<Args extends unknown[], Return>(fn: (...args: Args) => Return) {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: Args) => ref.current(...args), []);
}

export function scheduleFrame(callback: () => void) {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    const id = globalThis.requestAnimationFrame(callback);
    return () => globalThis.cancelAnimationFrame?.(id);
  }
  const id = globalThis.setTimeout(callback, 0);
  return () => globalThis.clearTimeout(id);
}

export function useProgressiveCount(
  total: number, initialBatch: number, resetKey: string,
  { enabled = true, step = initialBatch }: { enabled?: boolean; step?: number } = {},
) {
  const [state, setState] = useState({ key: resetKey, count: initialBatch });
  const count = state.key === resetKey ? state.count : initialBatch;
  useEffect(() => {
    if (!enabled || count >= total) return;
    return scheduleFrame(() => setState(prev => {
      const next = Math.min(total, (prev.key === resetKey ? prev.count : initialBatch) + step);
      return prev.key === resetKey && prev.count === next ? prev : { key: resetKey, count: next };
    }));
  }, [enabled, resetKey, count, total, initialBatch, step]);
  return count;
}

export function useOutsidePointerDismiss(
  open: boolean, target: string | readonly RefObject<Node | null>[], onClose: () => void,
  options?: { capture?: boolean; onViewportChange?: () => void },
) {
  const isInside = useEffectEvent((node: EventTarget | null) => (
    typeof target === 'string'
      ? !(node instanceof Element) || Boolean(node.closest(target))
      : !(node instanceof Node) || target.some(ref => ref.current?.contains(node))
  ));
  const handleClose = useEffectEvent(onClose);
  const handleViewport = useEffectEvent(() => options?.onViewportChange?.());
  const capture = options?.capture ?? false;
  const watchViewport = Boolean(options?.onViewportChange);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => { if (!isInside(event.target)) handleClose(); };
    window.addEventListener('pointerdown', onPointerDown, capture);
    if (watchViewport) {
      window.addEventListener('resize', handleViewport);
      window.addEventListener('scroll', handleViewport, true);
    }
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, capture);
      if (watchViewport) {
        window.removeEventListener('resize', handleViewport);
        window.removeEventListener('scroll', handleViewport, true);
      }
    };
  }, [open, capture, watchViewport]);
}

export function useEscapeToClose(open: boolean, onClose: () => void, disabled = false) {
  const handleClose = useEffectEvent(onClose);
  useEffect(() => {
    if (!open || disabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, disabled]);
}

export function useReturnFocus(open: boolean, returnFocusRef?: RefObject<HTMLElement | null>) {
  const previousFocusRef = useRef<FocusableTarget | null>(null);
  const wasOpenRef = useRef(false);
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const active = typeof document !== 'undefined' ? (document.activeElement as FocusableTarget | null) : null;
      previousFocusRef.current = returnFocusRef?.current ?? (typeof active?.focus === 'function' ? active : null);
    } else if (!open && wasOpenRef.current) {
      const target = previousFocusRef.current;
      previousFocusRef.current = null;
      if (target && target.isConnected !== false) target.focus?.();
    }
    wasOpenRef.current = open;
  }, [open, returnFocusRef]);
}

export function useBackdropClose(onClose: () => void, disabled = false) {
  const downInsideRef = useRef(false);
  return {
    onPointerDown: (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
      downInsideRef.current = event.target !== event.currentTarget;
    },
    onMouseDown: (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
      downInsideRef.current = event.target !== event.currentTarget;
    },
    onClick: (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => {
      const downInside = downInsideRef.current;
      downInsideRef.current = false;
      if (!disabled && !downInside && event.target === event.currentTarget) onClose();
    },
  };
}

export function useAutoDismiss(value: unknown, onClear: () => void, delayMs = 5200) {
  const clear = useEffectEvent(onClear);
  useEffect(() => {
    if (!value) return;
    const timer = window.setTimeout(clear, delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
}

export function useGlobalShortcut(handler: (event: KeyboardEvent) => void, enabled = true) {
  const onShortcut = useEffectEvent(handler);
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => onShortcut(event);
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [enabled]);
}

export function sendRuntimeMessage<T = unknown>(message: Record<string, unknown>): Promise<RuntimeReply<T>> {
  try { return Promise.resolve(chrome.runtime.sendMessage(message) as Promise<RuntimeReply<T>>); }
  catch (error) { return Promise.reject(error); }
}

export async function requireRuntimeMessage<T>(message: Record<string, unknown>, fallbackError = 'CAPTURE_FAILED'): Promise<T> {
  const reply = await sendRuntimeMessage<T>(message);
  if (!reply?.ok) throw new Error(reply?.error || fallbackError);
  return reply.data;
}

export async function jumpToNoteAnchor(
  anchor: NoteAnchor,
  options: { itemId?: string; url?: string; windowId?: number; fallbackOpen?: (url: string) => void },
): Promise<{ mode?: string; tier?: string; degraded?: boolean } | undefined> {
  const message = {
    type: 'DOTMARK_JUMP_TO_ANCHOR', itemId: options.itemId, url: options.url, anchor,
    ...(options.windowId === undefined ? {} : { windowId: options.windowId }),
  };
  if (!options.fallbackOpen) return requireRuntimeMessage(message);
  try {
    const reply = await chrome.runtime?.sendMessage?.(message) as RuntimeReply<{ degraded: boolean }> | undefined;
    if (reply?.ok) return reply.data;
  } catch { /* Fallback to opening textFragmentUrl directly. */ }
  const fallbackUrl = webUrl(anchor.textFragmentUrl)?.href ?? webUrl(options.url)?.href;
  if (fallbackUrl) options.fallbackOpen(fallbackUrl);
  return undefined;
}

export function useBusyTask() {
  const [busy, setBusy] = useState(false);
  const activeCountRef = useRef(0);
  const busyRef = useRef(false);
  const mountedRef = useMountedRef();
  const run = useCallback(async <T>(
    work: () => Promise<T>,
    options?: {
      onStart?: () => void; onSuccess?: (result: T) => void; onError?: (error: unknown) => void;
      onFinally?: () => void; allowConcurrent?: boolean;
    },
  ): Promise<boolean> => {
    if (!options?.allowConcurrent && activeCountRef.current > 0) return false;
    activeCountRef.current += 1;
    busyRef.current = true;
    setBusy(true);
    options?.onStart?.();
    try {
      const result = await work();
      if (mountedRef.current) options?.onSuccess?.(result);
      return true;
    } catch (error) {
      if (mountedRef.current) options?.onError?.(error);
      return false;
    } finally {
      activeCountRef.current = Math.max(0, activeCountRef.current - 1);
      busyRef.current = activeCountRef.current > 0;
      if (mountedRef.current) {
        if (activeCountRef.current === 0) setBusy(false);
        options?.onFinally?.();
      }
    }
  }, [mountedRef]);
  return { busy, busyRef, mountedRef, run };
}

export function useDialogSubmit() {
  const { busy, run: runBusy } = useBusyTask();
  const [problem, setProblem] = useState('');
  const run = useCallback((
    action: () => Promise<unknown>,
    fallbackError: string | ((error: unknown) => string),
    onSuccess?: () => void,
  ) => runBusy(action, {
    onStart: () => setProblem(''),
    onSuccess: () => onSuccess?.(),
    onError: error => setProblem(typeof fallbackError === 'function' ? fallbackError(error) : fallbackError),
  }), [runBusy]);
  return { busy, problem, setProblem, run };
}

export function useBusyFeedbackTask() {
  const { busy, mountedRef, run: runBusy } = useBusyTask();
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const run = useCallback((
    work: () => Promise<void>, errorText: string, shouldIgnoreError?: (error: unknown) => boolean,
  ) => runBusy(work, {
    allowConcurrent: false,
    onStart: () => setFeedback(undefined),
    onError: error => { if (!shouldIgnoreError?.(error)) setFeedback({ kind: 'error', text: errorText }); },
  }), [runBusy]);
  return { busy, mountedRef, feedback, setFeedback, run };
}

export function useLiveSubscription<T>(
  querier: () => T | PromiseLike<T>, deps: readonly unknown[],
  { enabled = true, onNext, onError }: { enabled?: boolean; onNext: (value: T) => void; onError?: (error: unknown) => void },
) {
  const runQuery = useEffectEvent(querier);
  const handleNext = useEffectEvent(onNext);
  const handleError = useEffectEvent((error: unknown) => onError?.(error));
  useEffect(() => {
    if (!enabled) return;
    const subscription = liveQuery(async () => await runQuery()).subscribe({ next: handleNext, error: handleError });
    return () => subscription.unsubscribe();
  }, [enabled, ...deps]);
}

export const matchesBoardCategory = (item: Item, category: BoardCategory) =>
  (category === 'dashboard' ? item.inDashboard === true : category === 'all' || item.projectId === (category?.projectId ?? null));

export async function loadLibraryMeta(): Promise<LibraryMeta> {
  const [projects, boardGroups, ai, aiHealth] = await Promise.all([
    listProjects(),
    listBoardGroups(),
    getAiSecret(),
    getAiHealth(),
  ]);
  const aiConfigured = isAiConfigReady(ai);
  const aiVerified = isAiHealthVerified(ai, aiHealth);
  return { projects, boardGroups, aiConfigured, aiVerified, aiHealth };
}

export async function loadLibraryBase() {
  const [meta, notes] = await Promise.all([loadLibraryMeta(), db.notes.filter(note => note.deletedAt === null).toArray()]);
  return {
    projects: meta.projects,
    boardGroups: meta.boardGroups,
    aiConfigured: meta.aiConfigured,
    notes: new Map(notes.map(note => [note.itemId, note])),
  };
}

export const loadActiveItems = (): Promise<Item[]> =>
  db.items.orderBy('savedAt').reverse().filter(item => item.deletedAt === null && item.archivedAt === null).toArray();

export async function loadItemNotePresence(itemIds?: readonly string[]): Promise<Set<string>> {
  const ids = new Set<string>();
  const notes = itemIds !== undefined
    ? (itemIds.length ? await db.notes.where('itemId').anyOf([...new Set(itemIds)]).toArray() : [])
    : await db.notes.toArray();
  for (const note of notes) if (hasNoteContent(note)) ids.add(note.itemId);
  return ids;
}

const ITEM_SCALAR_KEYS: (keyof Item)[] = [
  'id', 'entryType', 'url', 'canonicalKey', 'title', 'summary', 'siteName', 'coverUrl', 'faviconUrl',
  'titleEdited', 'summaryEdited', 'coverEdited', 'projectId', 'groupId', 'inDashboard',
  'readState', 'readAt', 'scrollY', 'sortOrder', 'savedAt', 'createdAt', 'updatedAt', 'archivedAt', 'deletedAt',
];

const sameAiSuggestion = (a: Item['aiSuggestion'], b: Item['aiSuggestion']): boolean =>
  a === b || (Boolean(a && b) && a!.projectId === b!.projectId && a!.summary === b!.summary);

export const sameItemRecord = (left: Item | undefined, right: Item): boolean => Boolean(left)
  && ITEM_SCALAR_KEYS.every(key => left![key] === right[key])
  && sameAiSuggestion(left!.aiSuggestion, right.aiSuggestion);

export function reconcileItemsArray(previous: Item[] | undefined, next: Item[]): Item[] {
  if (!previous) return next;
  if (previous.length === 0 && next.length === 0) return previous;
  const byId = new Map<string, Item>();
  for (const item of previous) byId.set(item.id, item);
  let changed = previous.length !== next.length;
  const result = new Array<Item>(next.length);
  for (let i = 0; i < next.length; i++) {
    const incoming = next[i]!;
    const existing = byId.get(incoming.id);
    if (existing && sameItemRecord(existing, incoming)) {
      result[i] = existing;
      if (previous[i] !== existing) changed = true;
    } else {
      result[i] = incoming;
      changed = true;
    }
  }
  return changed ? result : previous;
}

const sameAiHealth = (a: AiHealthRecord | null, b: AiHealthRecord | null): boolean =>
  a === b || (Boolean(a && b)
    && a!.configFingerprint === b!.configFingerprint
    && a!.verifiedAt === b!.verifiedAt
    && a!.healthStatus === b!.healthStatus
    && a!.errorCode === b!.errorCode
    && a!.errorDetail === b!.errorDetail
    && a!.checkedAt === b!.checkedAt);

const sameProjects = (a: Project[], b: Project[]): boolean =>
  a.length === b.length && a.every((p, i) => {
    const q = b[i]!;
    return p.id === q.id && p.name === q.name && p.description === q.description
      && p.icon === q.icon && p.pinned === q.pinned && p.sortOrder === q.sortOrder
      && p.updatedAt === q.updatedAt && p.archivedAt === q.archivedAt && p.deletedAt === q.deletedAt;
  });

const sameBoardGroups = (a: BoardGroup[], b: BoardGroup[]): boolean =>
  a.length === b.length && a.every((g, i) => {
    const h = b[i]!;
    return g.id === h.id && g.projectId === h.projectId && g.name === h.name
      && g.sortOrder === h.sortOrder && g.collapsed === h.collapsed
      && g.updatedAt === h.updatedAt && g.deletedAt === h.deletedAt;
  });

const sameLibraryMeta = (prev: LibraryMeta | undefined, next: LibraryMeta): boolean =>
  Boolean(prev)
  && prev!.aiConfigured === next.aiConfigured
  && prev!.aiVerified === next.aiVerified
  && sameAiHealth(prev!.aiHealth, next.aiHealth)
  && sameProjects(prev!.projects, next.projects)
  && sameBoardGroups(prev!.boardGroups, next.boardGroups);

export function useLibraryMeta({ enabled = true, retry = 0, onError }: QueryOptions = {}) {
  const [meta, setMeta] = useState<LibraryMeta>();
  useLiveSubscription(loadLibraryMeta, [retry], {
    enabled,
    onNext: next => setMeta(prev => (sameLibraryMeta(prev, next) ? prev : next)),
    onError,
  });
  return meta;
}

export function useActiveItems({ enabled = true, retry = 0, onSuccess, onError }: QueryOptions & { onSuccess?: () => void } = {}) {
  const [items, setItems] = useState<Item[]>();
  useLiveSubscription(loadActiveItems, [retry], {
    enabled,
    onNext: value => { setItems(prev => reconcileItemsArray(prev, value)); onSuccess?.(); },
    onError,
  });
  return items;
}

export function useItemNote(itemId: string | undefined, { enabled = true, retry = 0, onError }: QueryOptions = {}) {
  const [state, setState] = useState<{ itemId: string; note: Note | undefined }>();
  useLiveSubscription(() => getItemNote(itemId!), [itemId, retry], {
    enabled: enabled && Boolean(itemId), onNext: note => setState({ itemId: itemId!, note }), onError,
  });
  const setNote = useCallback((note: Note | undefined) => { if (itemId) setState({ itemId, note }); }, [itemId]);
  return { note: itemId && state?.itemId === itemId ? state.note : undefined, setNote };
}

export function useCurrentPageState(currentUrl: string, { enabled = true, retry = 0, onError }: QueryOptions = {}): CurrentPageState {
  const key = canonicalKey(currentUrl) ?? '';
  const [itemState, setItemState] = useState<{ key: string; item: Item | undefined }>();
  const [noteState, setNoteState] = useState<{ itemId?: string; optimisticKey?: string; note: Note | undefined }>();
  useLiveSubscription(() => findSavedPage(currentUrl), [key, currentUrl, retry], {
    enabled: enabled && Boolean(key), onNext: item => setItemState({ key, item }), onError,
  });
  const matchedItem = key && itemState?.key === key ? itemState.item : undefined;
  const ready = !key || itemState?.key === key;
  const current = matchedItem && matchedItem.deletedAt === null && matchedItem.archivedAt === null ? matchedItem : undefined;
  const archived = matchedItem && matchedItem.deletedAt === null && matchedItem.archivedAt !== null ? matchedItem : undefined;
  const trashed = matchedItem && matchedItem.deletedAt !== null ? matchedItem : undefined;
  const noteOwner = current ?? archived;
  const noteOwnerId = noteOwner?.id;

  useLiveSubscription(() => getItemNote(noteOwnerId!), [noteOwnerId, retry], {
    enabled: enabled && Boolean(noteOwnerId), onNext: note => setNoteState({ itemId: noteOwnerId, note }), onError,
  });
  const setNote = useCallback((note: Note | undefined) => {
    if (key) setNoteState({ itemId: note?.itemId ?? noteOwnerId, optimisticKey: noteOwnerId ? undefined : key, note });
  }, [key, noteOwnerId]);
  const note = !key || trashed ? undefined
    : noteOwnerId ? (noteState?.itemId === noteOwnerId ? noteState.note : undefined)
    : (noteState?.optimisticKey === key ? noteState.note : undefined);

  return useMemo(() => ({
    ready, key, item: matchedItem, current, archived, trashed, noteOwner, note, setNote,
  }), [ready, key, matchedItem, current, archived, trashed, noteOwner, note, setNote]);
}

export function useItemNotePresence(itemIds?: readonly string[], { enabled = true, retry = 0, onError }: QueryOptions = {}): ReadonlySet<string> {
  const [noteIds, setNoteIds] = useState<ReadonlySet<string>>(EMPTY_NOTE_IDS);
  const noteIdsRef = useRef<ReadonlySet<string>>(EMPTY_NOTE_IDS);
  const idsKey = itemIds === undefined ? undefined : [...new Set(itemIds)].sort().join('\0');
  useEffect(() => {
    if (enabled && idsKey === '' && noteIdsRef.current.size > 0) { noteIdsRef.current = EMPTY_NOTE_IDS; setNoteIds(EMPTY_NOTE_IDS); }
  }, [enabled, idsKey]);
  useLiveSubscription(() => loadItemNotePresence(idsKey === undefined ? undefined : idsKey.split('\0')), [idsKey, retry], {
    enabled: enabled && idsKey !== '',
    onNext: next => { if (!setsEqual(noteIdsRef.current, next)) { noteIdsRef.current = next; setNoteIds(next); } },
    onError,
  });
  return noteIds;
}

export function useSettingsDocumentSync({ titleFor, onError }: {
  titleFor?: (language: Language) => string; onError?: (error: unknown) => void;
} = {}) {
  const [settings, setSettings] = useState<Settings>();
  const getTitle = useEffectEvent((language: Language) => titleFor?.(language));
  const hasTitle = Boolean(titleFor);
  useLiveSubscription(getSettings, [], {
    onNext: value => {
      document.documentElement.lang = value.language;
      document.documentElement.dataset.theme = value.theme;
      if (hasTitle) document.title = getTitle(value.language) ?? document.title;
      setSettings(value);
    },
    onError,
  });
  useEffect(() => {
    if (settings || !hasTitle) return;
    const fallback = browserLanguage();
    document.documentElement.lang = fallback;
    const nextTitle = getTitle(fallback);
    if (nextTitle) document.title = nextTitle;
  }, [settings, hasTitle]);
  return settings;
}

export async function updateBrowserBookmark(
  bookmark: BrowserBookmarkItem, { title, url, parentId }: { title: string; url: string; parentId?: string },
) {
  await chrome.bookmarks.update(bookmark.id, { title, url });
  if (parentId && parentId !== bookmark.parentId) await chrome.bookmarks.move(bookmark.id, { parentId });
}

export const toBookmarkTrashInput = (bookmark: BrowserBookmarkItem): BookmarkTrashInput => ({
  id: bookmark.id, parentId: bookmark.parentId, parentTitle: bookmark.parentTitle,
  index: bookmark.index, title: bookmark.title, url: bookmark.url, dateAdded: bookmark.added,
});
