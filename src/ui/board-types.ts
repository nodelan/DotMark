import type { PointerEvent as ReactPointerEvent } from 'react';
import type { Item, Language, Note, ReadState } from '../core/db/types';
import { getItemSearchHaystack } from '../core/search';
import type { BrowserBookmarkItem } from './browser-bookmarks';
import type { messages } from './messages';

export type SharedMessages = (typeof messages)[Language];
export type Reply<T> = { ok: true; data: T } | { ok: false; error: string };
export type BoardView = 'boards' | 'bookmarks';
export type BoardReadFilter = ReadState | undefined;
export type BoardMenu = 'sort' | 'move';
export type BoardConfirmation =
  | { kind: 'trash' | 'permanent' | 'permanent-bookmark'; ids: string[]; title: string }
  | { kind: 'trash-bookmark'; bookmark: BrowserBookmarkItem; title: string }
  | { kind: 'clear-trash-boards' | 'clear-trash-bookmarks'; title?: never };
export type BoardFeedback = {
  text: string;
  error?: boolean;
  restoreIds?: string[];
  unarchiveIds?: string[];
  restoreBookmarkId?: string;
};
export type BoardRestoreTarget = { item: Item; source: 'trash' | 'archive' };
export type BoardActiveCounts = {
  dashboardCount: number;
  inboxCount: number;
  byProject: Map<string, number>;
};
export type BoardDragPreview = {
  id: string;
  ids: string[];
  slot: number;
  placeholder: boolean;
};
export type BoardGhostItem =
  | {
    kind: 'card';
    title: string;
    url: string;
    coverUrl?: string;
    coverEdited?: boolean;
    faviconUrl?: string;
    count: number;
  }
  | {
    kind: 'bookmark';
    title: string;
    url?: string;
    faviconUrl?: string;
    count: number;
  }
  | {
    kind: 'project';
    title: string;
    count: number;
  };
export type BoardGridActions = {
  open: (item: Item) => void;
  openNote: (item: Item) => void;
  toggleSelect: (id: string) => void;
  toggleStatus: (item: Item) => void;
  readState: (state: ReadState, item: Item) => void;
  dragPointerDown: (event: ReactPointerEvent<HTMLElement>, item: Item) => void;
  edit: (item: Item) => void;
  archive: (item: Item) => void;
  removeFromDashboard: (item: Item) => void;
  deleteItem: (item: Item) => void;
  restore: (item: Item) => void;
  permanentDelete: (item: Item) => void;
};

export function getBoardItemHaystack(item: Item, projectName: string, locale: Language): string {
  return getItemSearchHaystack(item, projectName, locale);
}

export function computeActiveItemCounts(activeItems: readonly Item[]): BoardActiveCounts {
  let dashboardCount = 0;
  let inboxCount = 0;
  const byProject = new Map<string, number>();
  for (const item of activeItems) {
    if (item.inDashboard) dashboardCount += 1;
    if (item.projectId === null) inboxCount += 1;
    else byProject.set(item.projectId, (byProject.get(item.projectId) ?? 0) + 1);
  }
  return { dashboardCount, inboxCount, byProject };
}

export function partitionBoardItems(allItems: readonly Item[], trashRetentionDays: number) {
  const activeItems: Item[] = [];
  const archivedItems: Item[] = [];
  const trashedItems: Item[] = [];
  const savedByUrl = new Map<string, Item>();
  const archivedByUrl = new Map<string, Item>();
  const trashedByUrl = new Map<string, Item>();
  const cutoff = Date.now() - trashRetentionDays * 24 * 60 * 60 * 1000;
  for (const item of allItems) {
    if (item.deletedAt !== null) {
      if (item.deletedAt >= cutoff) {
        trashedItems.push(item);
        trashedByUrl.set(item.canonicalKey, item);
      }
    } else if (item.archivedAt === null) {
      activeItems.push(item);
      savedByUrl.set(item.canonicalKey, item);
    } else {
      archivedItems.push(item);
      archivedByUrl.set(item.canonicalKey, item);
    }
  }
  return { activeItems, archivedItems, trashedItems, savedByUrl, archivedByUrl, trashedByUrl };
}

function sameNoteRecord(left: Note | undefined, right: Note): boolean {
  if (!left) return false;
  return left.id === right.id
    && left.itemId === right.itemId
    && left.updatedAt === right.updatedAt
    && left.handwrittenMd === right.handwrittenMd
    && left.aiSummaryMd === right.aiSummaryMd
    && left.conflictCopyMd === right.conflictCopyMd
    && left.displayMode === right.displayMode
    && left.sourceUrl === right.sourceUrl
    && left.deletedAt === right.deletedAt
    && left.anchors.length === right.anchors.length;
}

export function reconcileNotesMap(previous: Map<string, Note>, rows: Note[]): Map<string, Note> {
  let changed = previous.size !== rows.length;
  const next = new Map<string, Note>();
  for (const row of rows) {
    const existing = previous.get(row.itemId);
    if (sameNoteRecord(existing, row)) {
      next.set(row.itemId, existing!);
    } else {
      changed = true;
      next.set(row.itemId, row);
    }
  }
  return changed ? next : previous;
}
