import type { Item, NoteAnchor } from '../db/types';
import { canonicalKey } from '../lateron/url';
import { compareCodeUnits } from './shared';
import type {
  BoardMergeOptions, BoardMergeResult, BoardSyncSnapshot, PurgeTombstone, SyncedItem, SyncedNote, SyncedProject,
} from './types';

export { compareCodeUnits };

export const PURGE_TOMBSTONE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const HLC_PATTERN = /^(\d{13}):(\d{4}):([^\s:]+)$/;

let localHlcLastMs = 0;
let localHlcCounter = 0;

export function sanitizeDeviceId(deviceId: string | undefined): string {
  const cleaned = (deviceId ?? '').trim().replace(/[\s:]+/g, '-').slice(0, 64);
  return cleaned || 'local';
}

export function formatHlc(epochMs: number, counter: number, deviceId: string): string {
  const safeMs = Number.isFinite(epochMs) ? Math.max(0, Math.floor(epochMs)) : 0;
  const safeCounter = Number.isFinite(counter) ? Math.max(0, Math.min(9999, Math.floor(counter))) : 0;
  return `${String(safeMs).padStart(13, '0')}:${String(safeCounter).padStart(4, '0')}:${sanitizeDeviceId(deviceId)}`;
}

export function parseHlc(clock: string | undefined): { epochMs: number; counter: number; deviceId: string } | undefined {
  if (typeof clock !== 'string') return undefined;
  const match = HLC_PATTERN.exec(clock);
  if (!match) return undefined;
  return {
    epochMs: Number(match[1]),
    counter: Number(match[2]),
    deviceId: match[3]!,
  };
}

export function compareHlc(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  const validA = Boolean(parseHlc(a));
  const validB = Boolean(parseHlc(b));
  if (validA && validB) return compareCodeUnits(a!, b!);
  if (validA) return 1;
  if (validB) return -1;
  return compareCodeUnits(a ?? '', b ?? '');
}

export function effectiveFieldClock(clock: string | undefined, fallbackUpdatedAt: number, fallbackId: string): string {
  if (parseHlc(clock)) return clock!;
  return formatHlc(fallbackUpdatedAt, 0, fallbackId || 'legacy');
}

export function nextHlcTick(
  deviceId: string,
  wallMs = Date.now(),
  minMs = 0,
): { timestamp: number; clock: string } {
  const physical = Math.max(
    Number.isFinite(wallMs) ? Math.floor(wallMs) : 0,
    Number.isFinite(minMs) ? Math.floor(minMs) : 0,
  );
  if (physical > localHlcLastMs) {
    localHlcLastMs = physical;
    localHlcCounter = 0;
  } else {
    localHlcCounter++;
    if (localHlcCounter > 9999) {
      localHlcLastMs++;
      localHlcCounter = 0;
    }
  }
  return {
    timestamp: localHlcLastMs,
    clock: formatHlc(localHlcLastMs, localHlcCounter, deviceId),
  };
}

export function observeRemoteHlc(remoteMs: number, remoteClock?: string): number {
  const parsed = parseHlc(remoteClock);
  const seenMs = Math.max(
    Number.isFinite(remoteMs) ? Math.floor(remoteMs) : 0,
    parsed?.epochMs ?? 0,
  );
  if (seenMs > localHlcLastMs) {
    localHlcLastMs = seenMs;
    localHlcCounter = parsed && parsed.epochMs === seenMs ? parsed.counter : 0;
  } else if (seenMs === localHlcLastMs && parsed && parsed.counter > localHlcCounter) {
    localHlcCounter = parsed.counter;
  }
  return Math.max(localHlcLastMs, seenMs) + 1;
}

export function resetHlcState(): void {
  localHlcLastMs = 0;
  localHlcCounter = 0;
}

export function stampFieldClock(
  existing: Record<string, string> | undefined,
  fields: readonly string[],
  clock: string,
): Record<string, string> {
  const next: Record<string, string> = { ...(existing ?? {}) };
  for (const field of fields) {
    next[field] = clock;
  }
  return next;
}

export function maxClockTimestamp(fieldClock: Record<string, string> | undefined, fallback = 0): number {
  let max = Number.isFinite(fallback) ? fallback : 0;
  if (!fieldClock) return max;
  for (const value of Object.values(fieldClock)) {
    const parsed = parseHlc(value);
    if (parsed && parsed.epochMs > max) max = parsed.epochMs;
  }
  return max;
}

export function hashNoteContent(md: string): string {
  const normalized = md.replace(/\r\n/g, '\n').trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}:${normalized.length}`;
}

export function stripLocalOnlyItemFields(item: Item | SyncedItem): SyncedItem {
  const copy = { ...item } as Partial<Item>;
  delete copy.scrollY;
  return copy as SyncedItem;
}

export function appendConflictCopy(existingCopy: string | null | undefined, displaced: string): string | null {
  const trimmed = displaced.trim();
  if (!trimmed) return existingCopy ?? null;
  if (!existingCopy?.trim()) return displaced;
  if (existingCopy.includes(trimmed)) return existingCopy;
  return `${existingCopy.trimEnd()}\n\n---\n\n${displaced}`;
}

function mergeNoteAnchors(a: NoteAnchor[], b: NoteAnchor[]): NoteAnchor[] {
  if (!b.length) return [...a].sort((x, y) => compareCodeUnits(x.blockId, y.blockId));
  if (!a.length) return [...b].sort((x, y) => compareCodeUnits(x.blockId, y.blockId));
  const byBlock = new Map<string, NoteAnchor>();
  // Sort deterministically so anchor selection is commutative on identical blockId.
  for (const anchor of [...a, ...b].sort((x, y) => compareCodeUnits(x.blockId, y.blockId)
    || compareCodeUnits(x.exactQuote, y.exactQuote))) {
    byBlock.set(anchor.blockId, anchor);
  }
  return [...byBlock.values()].sort((x, y) => compareCodeUnits(x.blockId, y.blockId));
}

function pickField<T>(
  aVal: T,
  aClock: string,
  bVal: T,
  bClock: string,
  tieBreakValue?: (x: T, y: T) => number,
): { value: T; clock: string } {
  const cmp = compareHlc(aClock, bClock);
  if (cmp > 0) return { value: aVal, clock: aClock };
  if (cmp < 0) return { value: bVal, clock: bClock };
  if (tieBreakValue && tieBreakValue(aVal, bVal) < 0) {
    return { value: bVal, clock: bClock };
  }
  return { value: aVal, clock: aClock };
}

function mergePurgeTombstones(
  a: PurgeTombstone[],
  b: PurgeTombstone[],
  now: number,
): { purges: PurgeTombstone[]; pruned: number } {
  const cutoff = now - PURGE_TOMBSTONE_TTL_MS;
  const byKey = new Map<string, PurgeTombstone>();
  let pruned = 0;

  for (const entry of [...a, ...b]) {
    if (!entry || !entry.id || !Number.isFinite(entry.purgedAt) || entry.purgedAt <= 0) continue;
    if (entry.purgedAt < cutoff) {
      pruned++;
      continue;
    }
    const key = `${entry.entity}:${entry.id}`;
    const existing = byKey.get(key);
    if (!existing
      || entry.purgedAt > existing.purgedAt
      || (entry.purgedAt === existing.purgedAt && compareCodeUnits(entry.purgedBy, existing.purgedBy) > 0)) {
      byKey.set(key, {
        entity: entry.entity,
        id: entry.id,
        ...(entry.canonicalKey ? { canonicalKey: entry.canonicalKey } : {}),
        purgedAt: entry.purgedAt,
        purgedBy: entry.purgedBy || 'local',
      });
    }
  }

  const purges = [...byKey.values()].sort((x, y) => x.purgedAt - y.purgedAt
    || compareCodeUnits(x.entity, y.entity)
    || compareCodeUnits(x.id, y.id));
  return { purges, pruned };
}

function mergeProjectPair(primaryId: string, a: SyncedProject, b: SyncedProject): SyncedProject {
  const clk = (p: SyncedProject, field: string) => effectiveFieldClock(p.fieldClock?.[field], p.updatedAt, p.id);
  const name = pickField(a.name, clk(a, 'name'), b.name, clk(b, 'name'), compareCodeUnits);
  const description = pickField(a.description, clk(a, 'description'), b.description, clk(b, 'description'), compareCodeUnits);
  const icon = pickField(a.icon, clk(a, 'icon'), b.icon, clk(b, 'icon'), compareCodeUnits);
  const pinned = pickField(a.pinned, clk(a, 'pinned'), b.pinned, clk(b, 'pinned'), (x, y) => Number(x) - Number(y));
  const sortOrder = pickField(a.sortOrder, clk(a, 'sortOrder'), b.sortOrder, clk(b, 'sortOrder'), (x, y) => x - y);
  const coverItemIds = pickField(a.coverItemIds, clk(a, 'coverItemIds'), b.coverItemIds, clk(b, 'coverItemIds'));
  const archivedAt = pickField(a.archivedAt, clk(a, 'archivedAt'), b.archivedAt, clk(b, 'archivedAt'), (x, y) => (x ?? -1) - (y ?? -1));
  const deletedAt = pickField(a.deletedAt, clk(a, 'deletedAt'), b.deletedAt, clk(b, 'deletedAt'), (x, y) => (x ?? -1) - (y ?? -1));
  const visibility = pickField(a.visibility, clk(a, 'visibility'), b.visibility, clk(b, 'visibility'), compareCodeUnits);

  const fieldClock: Record<string, string> = {
    name: name.clock,
    description: description.clock,
    icon: icon.clock,
    pinned: pinned.clock,
    sortOrder: sortOrder.clock,
    coverItemIds: coverItemIds.clock,
    archivedAt: archivedAt.clock,
    deletedAt: deletedAt.clock,
    visibility: visibility.clock,
  };

  return {
    id: primaryId,
    name: name.value,
    description: description.value,
    icon: icon.value,
    pinned: pinned.value,
    sortOrder: sortOrder.value,
    coverItemIds: coverItemIds.value,
    archivedAt: archivedAt.value,
    deletedAt: deletedAt.value,
    visibility: visibility.value,
    createdAt: Math.min(a.createdAt, b.createdAt),
    updatedAt: Math.max(a.updatedAt, b.updatedAt, maxClockTimestamp(fieldClock)),
    fieldClock,
  };
}

function mergeEditedField(
  aVal: string,
  aEdited: boolean,
  aClock: string,
  bVal: string,
  bEdited: boolean,
  bClock: string,
  preferNonEmptyWhenAuto = false,
): { value: string; edited: boolean; clock: string } {
  const edited = aEdited || bEdited;
  if (aEdited && !bEdited) {
    return { value: aVal, edited: true, clock: compareHlc(aClock, bClock) >= 0 ? aClock : bClock };
  }
  if (bEdited && !aEdited) {
    return { value: bVal, edited: true, clock: compareHlc(bClock, aClock) >= 0 ? bClock : aClock };
  }
  if (preferNonEmptyWhenAuto && !edited && Boolean(aVal) !== Boolean(bVal)) {
    return aVal
      ? { value: aVal, edited: false, clock: compareHlc(aClock, bClock) >= 0 ? aClock : bClock }
      : { value: bVal, edited: false, clock: compareHlc(bClock, aClock) >= 0 ? bClock : aClock };
  }
  const picked = pickField(aVal, aClock, bVal, bClock, compareCodeUnits);
  return { value: picked.value, edited, clock: picked.clock };
}

function mergeItemPair(primaryId: string, a: SyncedItem, b: SyncedItem): SyncedItem {
  const clk = (item: SyncedItem, field: string) => effectiveFieldClock(item.fieldClock?.[field], item.updatedAt, item.id);

  const url = pickField(a.url, clk(a, 'url'), b.url, clk(b, 'url'), compareCodeUnits);
  const title = mergeEditedField(a.title, Boolean(a.titleEdited), clk(a, 'title'), b.title, Boolean(b.titleEdited), clk(b, 'title'));
  const summary = mergeEditedField(
    a.summary, Boolean(a.summaryEdited), clk(a, 'summary'),
    b.summary, Boolean(b.summaryEdited), clk(b, 'summary'),
    true,
  );
  const cover = mergeEditedField(
    a.coverUrl, Boolean(a.coverEdited), clk(a, 'coverUrl'),
    b.coverUrl, Boolean(b.coverEdited), clk(b, 'coverUrl'),
    true,
  );
  const siteName = pickField(a.siteName, clk(a, 'siteName'), b.siteName, clk(b, 'siteName'), compareCodeUnits);
  const faviconUrl = pickField(a.faviconUrl, clk(a, 'faviconUrl'), b.faviconUrl, clk(b, 'faviconUrl'), compareCodeUnits);
  const projectId = pickField(a.projectId, clk(a, 'projectId'), b.projectId, clk(b, 'projectId'), (x, y) => compareCodeUnits(x ?? '', y ?? ''));
  // A legacy record has no opinion about Dashboard membership, even after unrelated edits.
  const inDashboard = pickField(
    a.inDashboard, a.inDashboard === undefined ? '' : clk(a, 'inDashboard'),
    b.inDashboard, b.inDashboard === undefined ? '' : clk(b, 'inDashboard'),
    (x, y) => Number(Boolean(x)) - Number(Boolean(y)),
  );
  const readPair = pickField(
    { readState: a.readState, readAt: a.readAt },
    clk(a, 'readState'),
    { readState: b.readState, readAt: b.readAt },
    clk(b, 'readState'),
    (x, y) => compareCodeUnits(x.readState, y.readState) || (x.readAt ?? -1) - (y.readAt ?? -1),
  );
  const sortOrder = pickField(a.sortOrder, clk(a, 'sortOrder'), b.sortOrder, clk(b, 'sortOrder'), (x, y) => x - y);
  const archivedAt = pickField(a.archivedAt, clk(a, 'archivedAt'), b.archivedAt, clk(b, 'archivedAt'), (x, y) => (x ?? -1) - (y ?? -1));
  const deletedAt = pickField(a.deletedAt, clk(a, 'deletedAt'), b.deletedAt, clk(b, 'deletedAt'), (x, y) => (x ?? -1) - (y ?? -1));
  const entryType = pickField(a.entryType, clk(a, 'entryType'), b.entryType, clk(b, 'entryType'), compareCodeUnits);
  const aiSuggestion = pickField(a.aiSuggestion, clk(a, 'aiSuggestion'), b.aiSuggestion, clk(b, 'aiSuggestion'));

  const fieldClock: Record<string, string> = {
    url: url.clock,
    title: title.clock,
    summary: summary.clock,
    siteName: siteName.clock,
    coverUrl: cover.clock,
    faviconUrl: faviconUrl.clock,
    projectId: projectId.clock,
    ...(inDashboard.clock ? { inDashboard: inDashboard.clock } : {}),
    readState: readPair.clock,
    readAt: readPair.clock,
    sortOrder: sortOrder.clock,
    archivedAt: archivedAt.clock,
    deletedAt: deletedAt.clock,
    entryType: entryType.clock,
  };

  return {
    id: primaryId,
    entryType: entryType.value,
    url: url.value,
    canonicalKey: a.canonicalKey || b.canonicalKey || canonicalKey(url.value) || '',
    title: title.value,
    summary: summary.value,
    siteName: siteName.value,
    coverUrl: cover.value,
    faviconUrl: faviconUrl.value,
    titleEdited: title.edited,
    summaryEdited: summary.edited,
    ...(cover.edited ? { coverEdited: true } : {}),
    projectId: projectId.value,
    ...(inDashboard.value !== undefined ? { inDashboard: inDashboard.value } : {}),
    readState: readPair.value.readState,
    readAt: readPair.value.readState === 'read' ? readPair.value.readAt : null,
    sortOrder: sortOrder.value,
    savedAt: Math.min(a.savedAt, b.savedAt),
    createdAt: Math.min(a.createdAt, b.createdAt),
    updatedAt: Math.max(a.updatedAt, b.updatedAt, maxClockTimestamp(fieldClock)),
    archivedAt: archivedAt.value,
    deletedAt: deletedAt.value,
    aiSuggestion: aiSuggestion.value,
    fieldClock,
  };
}

function mergeNotePair(
  primaryId: string,
  targetItemId: string,
  targetSourceUrl: string,
  a: SyncedNote,
  b: SyncedNote,
  baseHash?: string,
): { note: SyncedNote; conflicted: boolean } {
  const clk = (note: SyncedNote, field: string) => effectiveFieldClock(note.fieldClock?.[field], note.updatedAt, note.id);
  const clockA = clk(a, 'handwrittenMd');
  const clockB = clk(b, 'handwrittenMd');
  const effectiveBaseHash = a.id === b.id
    ? (baseHash ?? (
      a.lastExportedNoteHash && b.lastExportedNoteHash && a.lastExportedNoteHash === b.lastExportedNoteHash
        ? a.lastExportedNoteHash
        : undefined
    ))
    : undefined;

  // Merge existing conflictCopyMd first (respecting explicit conflict resolution via fieldClock.conflictCopyMd).
  let mergedConflictCopy: string | null = null;
  const hasExplicitConflictClockA = Boolean(parseHlc(a.fieldClock?.conflictCopyMd));
  const hasExplicitConflictClockB = Boolean(parseHlc(b.fieldClock?.conflictCopyMd));
  let conflictClock: string | undefined;

  if (hasExplicitConflictClockA || hasExplicitConflictClockB) {
    const pickedConflict = pickField(
      a.conflictCopyMd ?? null,
      clk(a, 'conflictCopyMd'),
      b.conflictCopyMd ?? null,
      clk(b, 'conflictCopyMd'),
      (x, y) => compareCodeUnits(x ?? '', y ?? ''),
    );
    mergedConflictCopy = pickedConflict.value;
    conflictClock = pickedConflict.clock;
  } else {
    mergedConflictCopy = a.conflictCopyMd ?? null;
    if (b.conflictCopyMd) {
      mergedConflictCopy = appendConflictCopy(mergedConflictCopy, b.conflictCopyMd);
    }
  }

  const normA = a.handwrittenMd.replace(/\r\n/g, '\n').trim();
  const normB = b.handwrittenMd.replace(/\r\n/g, '\n').trim();
  let nextHandwritten = a.handwrittenMd;
  let nextHandwrittenClock = clockA;
  let conflicted = false;

  if (normA === normB) {
    const picked = pickField(a.handwrittenMd, clockA, b.handwrittenMd, clockB, compareCodeUnits);
    nextHandwritten = picked.value;
    nextHandwrittenClock = picked.clock;
  } else if (!normA || !normB) {
    // Check if the empty side intentionally cleared the note after the non-empty side's baseline.
    const emptyIsA = !normA;
    const nonEmptyHash = hashNoteContent(emptyIsA ? b.handwrittenMd : a.handwrittenMd);
    const emptyClock = emptyIsA ? clockA : clockB;
    const nonEmptyClock = emptyIsA ? clockB : clockA;
    if (effectiveBaseHash && nonEmptyHash === effectiveBaseHash && compareHlc(emptyClock, nonEmptyClock) > 0) {
      nextHandwritten = '';
      nextHandwrittenClock = emptyClock;
    } else {
      nextHandwritten = emptyIsA ? b.handwrittenMd : a.handwrittenMd;
      nextHandwrittenClock = compareHlc(nonEmptyClock, emptyClock) >= 0 ? nonEmptyClock : emptyClock;
    }
  } else {
    const hashA = hashNoteContent(a.handwrittenMd);
    const hashB = hashNoteContent(b.handwrittenMd);
    if (effectiveBaseHash && hashA === effectiveBaseHash && hashB !== effectiveBaseHash) {
      // Only B modified since last sync baseline.
      nextHandwritten = b.handwrittenMd;
      nextHandwrittenClock = clockB;
    } else if (effectiveBaseHash && hashB === effectiveBaseHash && hashA !== effectiveBaseHash) {
      // Only A modified since last sync baseline.
      nextHandwritten = a.handwrittenMd;
      nextHandwrittenClock = clockA;
    } else {
      // Concurrent offline edits on both sides: preserve newer in handwrittenMd and loser in conflictCopyMd (zero data loss).
      const cmp = compareHlc(clockA, clockB) || compareCodeUnits(a.handwrittenMd, b.handwrittenMd);
      if (cmp >= 0) {
        nextHandwritten = a.handwrittenMd;
        nextHandwrittenClock = clockA;
        mergedConflictCopy = appendConflictCopy(mergedConflictCopy, b.handwrittenMd);
        conflictClock = clockA;
      } else {
        nextHandwritten = b.handwrittenMd;
        nextHandwrittenClock = clockB;
        mergedConflictCopy = appendConflictCopy(mergedConflictCopy, a.handwrittenMd);
        conflictClock = clockB;
      }
      conflicted = true;
    }
  }

  const aiSummary = pickField(a.aiSummaryMd, clk(a, 'aiSummaryMd'), b.aiSummaryMd, clk(b, 'aiSummaryMd'), compareCodeUnits);
  const displayMode = pickField(a.displayMode, clk(a, 'displayMode'), b.displayMode, clk(b, 'displayMode'), compareCodeUnits);
  const deletedAt = pickField(a.deletedAt, clk(a, 'deletedAt'), b.deletedAt, clk(b, 'deletedAt'), (x, y) => (x ?? -1) - (y ?? -1));
  const aHasAnchorClock = Boolean(a.fieldClock?.anchors);
  const bHasAnchorClock = Boolean(b.fieldClock?.anchors);
  const aAnchorClock = clk(a, 'anchors');
  const bAnchorClock = clk(b, 'anchors');
  const anchorCmp = compareHlc(aAnchorClock, bAnchorClock);
  let anchors: NoteAnchor[];
  let anchorsClock: string | undefined;
  if ((aHasAnchorClock || bHasAnchorClock) && anchorCmp !== 0) {
    const winner = anchorCmp > 0 ? a : b;
    anchors = [...(winner.anchors ?? [])].sort((x, y) => compareCodeUnits(x.blockId, y.blockId));
    anchorsClock = anchorCmp > 0 ? aAnchorClock : bAnchorClock;
  } else {
    anchors = mergeNoteAnchors(a.anchors ?? [], b.anchors ?? []);
    if (aHasAnchorClock || bHasAnchorClock) {
      anchorsClock = anchorCmp >= 0 ? aAnchorClock : bAnchorClock;
    }
  }

  const fieldClock: Record<string, string> = {
    handwrittenMd: nextHandwrittenClock,
    aiSummaryMd: aiSummary.clock,
    displayMode: displayMode.clock,
    ...(anchorsClock ? { anchors: anchorsClock } : {}),
    deletedAt: deletedAt.clock,
    ...(conflictClock ? { conflictCopyMd: conflictClock } : {}),
  };

  const merged: SyncedNote = {
    id: primaryId,
    itemId: targetItemId,
    sourceUrl: targetSourceUrl,
    handwrittenMd: nextHandwritten,
    aiSummaryMd: aiSummary.value,
    displayMode: displayMode.value,
    anchors,
    conflictCopyMd: mergedConflictCopy,
    baseVersion: a.baseVersion ?? b.baseVersion ?? null,
    createdAt: Math.min(a.createdAt, b.createdAt),
    updatedAt: Math.max(a.updatedAt, b.updatedAt, maxClockTimestamp(fieldClock)),
    deletedAt: deletedAt.value,
    fieldClock,
    ...(effectiveBaseHash ? { lastExportedNoteHash: effectiveBaseHash } : {}),
  };

  return { note: merged, conflicted };
}

function isEntityPurged(
  entityCreatedOrSavedAt: number,
  entityUpdatedAt: number,
  purge: PurgeTombstone | undefined,
): boolean {
  if (!purge) return false;
  // If re-created / re-collected AFTER the purge timestamp, the new active entity wins.
  if (entityCreatedOrSavedAt > purge.purgedAt) return false;
  return purge.purgedAt >= entityUpdatedAt;
}

export function mergeBoardSnapshots(
  local: BoardSyncSnapshot,
  remote: BoardSyncSnapshot,
  options: BoardMergeOptions = {},
): BoardMergeResult {
  const now = options.now ?? Date.now();
  const { purges, pruned: tombstonesPruned } = mergePurgeTombstones(local.purges ?? [], remote.purges ?? [], now);

  const projectPurgeById = new Map<string, PurgeTombstone>();
  const itemPurgeById = new Map<string, PurgeTombstone>();
  const itemPurgeByKey = new Map<string, PurgeTombstone>();
  const notePurgeById = new Map<string, PurgeTombstone>();

  for (const purge of purges) {
    if (purge.entity === 'projects') {
      projectPurgeById.set(purge.id, purge);
    } else if (purge.entity === 'items') {
      itemPurgeById.set(purge.id, purge);
      if (purge.canonicalKey) {
        const existing = itemPurgeByKey.get(purge.canonicalKey);
        if (!existing || purge.purgedAt > existing.purgedAt) {
          itemPurgeByKey.set(purge.canonicalKey, purge);
        }
      }
    } else if (purge.entity === 'notes') {
      notePurgeById.set(purge.id, purge);
    }
  }

  let purgedCount = 0;
  let projectsMerged = 0;
  let itemsMergedByUrl = 0;
  let notesConflicted = 0;
  let obsidianNoteEditsApplied = 0;
  const projectIdRemap = new Map<string, string>();
  const itemIdRemap = new Map<string, string>();

  // 1. Merge Projects by ID first
  const projectsById = new Map<string, SyncedProject>();
  const allProjects = [...(local.projects ?? []), ...(remote.projects ?? [])]
    .sort((x, y) => compareCodeUnits(x.id, y.id) || x.updatedAt - y.updatedAt);

  for (const project of allProjects) {
    const existing = projectsById.get(project.id);
    projectsById.set(project.id, existing ? mergeProjectPair(project.id, existing, project) : { ...project });
  }

  // Filter purged projects
  const survivingProjects: SyncedProject[] = [];
  for (const project of projectsById.values()) {
    if (isEntityPurged(project.createdAt, project.updatedAt, projectPurgeById.get(project.id))) {
      purgedCount++;
      continue;
    }
    survivingProjects.push(project);
  }

  // Merge active same-name projects (case & whitespace normalized) deterministically by earliest createdAt -> smallest id
  const activeProjectsByName = new Map<string, SyncedProject[]>();
  const nonActiveProjects: SyncedProject[] = [];
  for (const project of survivingProjects) {
    if (project.deletedAt === null && project.archivedAt === null) {
      const nameKey = project.name.trim().toLocaleLowerCase();
      const group = activeProjectsByName.get(nameKey) ?? [];
      group.push(project);
      activeProjectsByName.set(nameKey, group);
    } else {
      nonActiveProjects.push(project);
    }
  }

  const mergedProjects: SyncedProject[] = [...nonActiveProjects];
  for (const group of activeProjectsByName.values()) {
    if (group.length === 1) {
      mergedProjects.push(group[0]!);
      continue;
    }
    const sorted = [...group].sort((x, y) => x.createdAt - y.createdAt || compareCodeUnits(x.id, y.id));
    const primary = sorted[0]!;
    let acc = primary;
    for (let i = 1; i < sorted.length; i++) {
      const secondary = sorted[i]!;
      projectIdRemap.set(secondary.id, primary.id);
      acc = mergeProjectPair(primary.id, acc, secondary);
      projectsMerged++;
    }
    mergedProjects.push(acc);
  }

  mergedProjects.sort((x, y) => x.sortOrder - y.sortOrder || compareCodeUnits(x.id, y.id));
  const mergedProjectsById = new Map(mergedProjects.map(project => [project.id, project]));

  // 2. Merge Items by canonicalKey
  const itemsByKey = new Map<string, SyncedItem[]>();
  for (const rawItem of [...(local.items ?? []), ...(remote.items ?? [])]) {
    const clean = stripLocalOnlyItemFields(rawItem);
    const key = clean.canonicalKey || canonicalKey(clean.url);
    if (!key) continue;
    const remappedProjectId = clean.projectId ? (projectIdRemap.get(clean.projectId) ?? clean.projectId) : null;
    const normalized: SyncedItem = {
      ...clean,
      canonicalKey: key,
      projectId: remappedProjectId,
    };
    const group = itemsByKey.get(key) ?? [];
    group.push(normalized);
    itemsByKey.set(key, group);
  }

  const mergedItems: SyncedItem[] = [];
  const itemByCanonicalKey = new Map<string, SyncedItem>();

  for (const [key, candidates] of itemsByKey.entries()) {
    const keyPurge = itemPurgeByKey.get(key);
    const surviving = candidates.filter(item => {
      const idPurge = itemPurgeById.get(item.id);
      const effectivePurge = idPurge && keyPurge
        ? (idPurge.purgedAt >= keyPurge.purgedAt ? idPurge : keyPurge)
        : (idPurge ?? keyPurge);
      return !isEntityPurged(item.savedAt, item.updatedAt, effectivePurge);
    });

    if (surviving.length === 0) {
      purgedCount++;
      continue;
    }

    // Deduplicate identical IDs first so fold is strictly deterministic
    const byId = new Map<string, SyncedItem>();
    for (const item of surviving.sort((x, y) => compareCodeUnits(x.id, y.id) || x.updatedAt - y.updatedAt)) {
      const existing = byId.get(item.id);
      byId.set(item.id, existing ? mergeItemPair(item.id, existing, item) : item);
    }

    const distinctItems = [...byId.values()];
    // Choose deterministic primary ID:
    // 1) preferredItemIds (if specified, e.g., already present in Vault/cloud)
    // 2) earliest savedAt
    // 3) smallest id (code-unit order)
    const primarySorted = [...distinctItems].sort((x, y) => {
      const prefX = options.preferredItemIds?.has(x.id) ? 0 : 1;
      const prefY = options.preferredItemIds?.has(y.id) ? 0 : 1;
      return prefX - prefY || x.savedAt - y.savedAt || compareCodeUnits(x.id, y.id);
    });
    const primaryId = primarySorted[0]!.id;

    if (distinctItems.length > 1) {
      itemsMergedByUrl += distinctItems.length - 1;
    }
    for (const candidate of candidates) {
      if (candidate.id !== primaryId) {
        itemIdRemap.set(candidate.id, primaryId);
      }
    }

    // Fold in sorted ID order for strict associativity & commutativity
    const foldOrder = [...distinctItems].sort((x, y) => compareCodeUnits(x.id, y.id));
    let acc = { ...foldOrder[0]!, id: primaryId };
    for (let i = 1; i < foldOrder.length; i++) {
      acc = mergeItemPair(primaryId, acc, foldOrder[i]!);
    }

    // Ensure projectId does not dangle onto a deleted/purged project
    if (acc.projectId !== null) {
      const targetProject = mergedProjectsById.get(acc.projectId);
      if (!targetProject) {
        acc = { ...acc, projectId: null };
      } else if (targetProject.deletedAt !== null) {
        const projDelClock = effectiveFieldClock(targetProject.fieldClock?.deletedAt, targetProject.deletedAt, targetProject.id);
        const itemProjClock = effectiveFieldClock(acc.fieldClock?.projectId, acc.updatedAt, acc.id);
        if (compareHlc(projDelClock, itemProjClock) >= 0) {
          acc = {
            ...acc,
            projectId: null,
            fieldClock: { ...(acc.fieldClock ?? {}), projectId: projDelClock },
            updatedAt: Math.max(acc.updatedAt, targetProject.deletedAt),
          };
        }
      }
    }

    mergedItems.push(acc);
    itemByCanonicalKey.set(key, acc);
  }

  mergedItems.sort((x, y) => x.savedAt - y.savedAt || compareCodeUnits(x.id, y.id));
  const survivingItemsById = new Map(mergedItems.map(item => [item.id, item]));

  // 3. Merge Notes by remapped itemId
  const notesByItemId = new Map<string, SyncedNote[]>();
  for (const rawNote of [...(local.notes ?? []), ...(remote.notes ?? [])]) {
    const mappedItemId = itemIdRemap.get(rawNote.itemId) ?? rawNote.itemId;
    if (!survivingItemsById.has(mappedItemId)) {
      continue;
    }
    if (isEntityPurged(rawNote.createdAt, rawNote.updatedAt, notePurgeById.get(rawNote.id))) {
      purgedCount++;
      continue;
    }
    const group = notesByItemId.get(mappedItemId) ?? [];
    group.push({ ...rawNote, itemId: mappedItemId });
    notesByItemId.set(mappedItemId, group);
  }

  const mergedNotesByItemId = new Map<string, SyncedNote>();
  for (const [itemId, group] of notesByItemId.entries()) {
    const targetItem = survivingItemsById.get(itemId)!;
    // Choose deterministic primary note ID: earliest createdAt -> smallest id
    const primarySorted = [...group].sort((x, y) => x.createdAt - y.createdAt || compareCodeUnits(x.id, y.id));
    const primaryNoteId = primarySorted[0]!.id;
    const baseHash = options.baselineNoteHashes?.get(itemId) ?? options.baselineNoteHashes?.get(targetItem.canonicalKey);

    const foldOrder = [...group].sort((x, y) => compareCodeUnits(x.id, y.id) || x.updatedAt - y.updatedAt);
    let acc: SyncedNote = {
      ...foldOrder[0]!,
      id: primaryNoteId,
      itemId,
      sourceUrl: targetItem.url,
    };
    for (let i = 1; i < foldOrder.length; i++) {
      const { note, conflicted } = mergeNotePair(primaryNoteId, itemId, targetItem.url, acc, foldOrder[i]!, baseHash);
      acc = note;
      if (conflicted) notesConflicted++;
    }
    mergedNotesByItemId.set(itemId, acc);
  }

  // 4. Apply direct Obsidian ## Note edits (with conflict protection if DotMark also edited concurrently)
  const obsidianDeviceId = sanitizeDeviceId(options.deviceId ?? 'obsidian');
  for (const edit of options.obsidianNoteEdits ?? []) {
    const resolvedItem = (edit.itemId ? survivingItemsById.get(itemIdRemap.get(edit.itemId) ?? edit.itemId) : undefined)
      ?? (edit.canonicalKey ? itemByCanonicalKey.get(edit.canonicalKey) : undefined);
    if (!resolvedItem || resolvedItem.deletedAt !== null) continue;

    const existing = mergedNotesByItemId.get(resolvedItem.id);
    const incomingText = edit.handwrittenMd.replace(/\r\n/g, '\n').trim();
    const incomingHash = hashNoteContent(incomingText);
    const existingText = existing && existing.deletedAt === null ? existing.handwrittenMd.replace(/\r\n/g, '\n').trim() : '';
    const existingHash = hashNoteContent(existingText);

    if (incomingHash === existingHash) continue;

    const baseHash = edit.baseHash ?? existing?.lastExportedNoteHash
      ?? options.baselineNoteHashes?.get(resolvedItem.id)
      ?? options.baselineNoteHashes?.get(resolvedItem.canonicalKey);

    const baseEmpty = !baseHash || baseHash === hashNoteContent('');
    const dotmarkUnchanged = existing
      ? (existingHash === baseHash || (!existingText && baseEmpty))
      : baseEmpty;

    const editTs = Math.max(edit.editedAt || now, (existing?.updatedAt ?? 0) + 1);
    const editClock = formatHlc(editTs, 0, obsidianDeviceId);

    if (!existing) {
      if (!incomingText) continue;
      mergedNotesByItemId.set(resolvedItem.id, {
        id: `note-obs-${resolvedItem.id}`,
        itemId: resolvedItem.id,
        sourceUrl: resolvedItem.url,
        handwrittenMd: incomingText,
        aiSummaryMd: '',
        displayMode: 'text',
        anchors: [],
        conflictCopyMd: null,
        baseVersion: null,
        createdAt: editTs,
        updatedAt: editTs,
        deletedAt: null,
        fieldClock: {
          handwrittenMd: editClock,
          aiSummaryMd: editClock,
          displayMode: editClock,
          deletedAt: editClock,
        },
        lastExportedNoteHash: incomingHash,
      });
      obsidianNoteEditsApplied++;
      continue;
    }

    if (dotmarkUnchanged) {
      mergedNotesByItemId.set(resolvedItem.id, {
        ...existing,
        handwrittenMd: incomingText,
        deletedAt: null,
        updatedAt: editTs,
        fieldClock: {
          ...(existing.fieldClock ?? {}),
          handwrittenMd: editClock,
          deletedAt: editClock,
        },
        lastExportedNoteHash: incomingHash,
      });
      obsidianNoteEditsApplied++;
      continue;
    }

    // Both DotMark and Obsidian modified the note since last export: preserve both without data loss!
    const existingClock = effectiveFieldClock(existing.fieldClock?.handwrittenMd, existing.updatedAt, existing.id);
    const obsidianWins = (edit.editedAt || 0) > existing.updatedAt;
    const winnerText = obsidianWins ? incomingText : existing.handwrittenMd;
    const displacedText = obsidianWins ? existing.handwrittenMd : incomingText;
    const winnerClock = obsidianWins ? editClock : existingClock;
    const nextConflict = appendConflictCopy(existing.conflictCopyMd, displacedText);

    mergedNotesByItemId.set(resolvedItem.id, {
      ...existing,
      handwrittenMd: winnerText,
      conflictCopyMd: nextConflict,
      deletedAt: null,
      updatedAt: Math.max(existing.updatedAt, editTs),
      fieldClock: {
        ...(existing.fieldClock ?? {}),
        handwrittenMd: winnerClock,
        conflictCopyMd: editClock,
        deletedAt: editClock,
      },
    });
    obsidianNoteEditsApplied++;
    notesConflicted++;
  }

  const mergedNotes = [...mergedNotesByItemId.values()]
    .sort((x, y) => x.createdAt - y.createdAt || compareCodeUnits(x.id, y.id));

  let maxTimestamp = 0;
  for (const p of mergedProjects) {
    maxTimestamp = Math.max(maxTimestamp, p.updatedAt, maxClockTimestamp(p.fieldClock));
  }
  for (const item of mergedItems) {
    maxTimestamp = Math.max(maxTimestamp, item.updatedAt, maxClockTimestamp(item.fieldClock));
  }
  for (const note of mergedNotes) {
    maxTimestamp = Math.max(maxTimestamp, note.updatedAt, maxClockTimestamp(note.fieldClock));
  }
  for (const purge of purges) {
    maxTimestamp = Math.max(maxTimestamp, purge.purgedAt);
  }

  return {
    snapshot: {
      projects: mergedProjects,
      items: mergedItems,
      notes: mergedNotes,
      purges,
    },
    stats: {
      projectsMerged,
      itemsMergedByUrl,
      notesConflicted,
      obsidianNoteEditsApplied,
      purgedCount,
      tombstonesPruned,
    },
    maxTimestamp,
    projectIdRemap,
    itemIdRemap,
  };
}
