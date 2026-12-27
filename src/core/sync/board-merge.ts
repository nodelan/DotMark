import type { Item, NoteAnchor } from '../db/types';
import { canonicalKey } from '../lateron/url';
import { compareCodeUnits, DAY_MS, normalizeEol, pushGrouped, stableJson } from './shared';
import type {
  BoardMergeOptions, BoardMergeResult, BoardSyncSnapshot, PurgeTombstone, SyncedBoardGroup, SyncedItem, SyncedNote, SyncedProject,
} from './types';

export { compareCodeUnits };

export const PURGE_TOMBSTONE_TTL_MS = 90 * DAY_MS;
const HLC_PATTERN = /^(\d{13}):(\d{4}):([^\s:]+)$/;

let localHlcLastMs = 0;
let localHlcCounter = 0;

const normalizeText = (md: string) => normalizeEol(md).trim();
const nullableNumCmp = (x: number | null, y: number | null) => (x ?? -1) - (y ?? -1);
const nullableStrCmp = (x: string | null, y: string | null) => compareCodeUnits(x ?? '', y ?? '');
const sanitizeDeviceId = (deviceId: string | undefined): string =>
  (deviceId ?? '').trim().replace(/[\s:]+/g, '-').slice(0, 64) || 'local';

export function formatHlc(epochMs: number, counter: number, deviceId: string): string {
  const safeMs = Number.isFinite(epochMs) ? Math.max(0, Math.floor(epochMs)) : 0;
  const safeCounter = Number.isFinite(counter) ? Math.max(0, Math.min(9999, Math.floor(counter))) : 0;
  return `${String(safeMs).padStart(13, '0')}:${String(safeCounter).padStart(4, '0')}:${sanitizeDeviceId(deviceId)}`;
}

export function parseHlc(clock: string | undefined): { epochMs: number; counter: number; deviceId: string } | undefined {
  const match = typeof clock === 'string' ? HLC_PATTERN.exec(clock) : null;
  return match ? { epochMs: Number(match[1]), counter: Number(match[2]), deviceId: match[3]! } : undefined;
}

export function compareHlc(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  const validA = Boolean(parseHlc(a));
  const validB = Boolean(parseHlc(b));
  return validA !== validB ? (validA ? 1 : -1) : compareCodeUnits(a ?? '', b ?? '');
}

const effectiveFieldClock = (clock: string | undefined, fallbackUpdatedAt: number, fallbackId: string): string =>
  parseHlc(clock) ? clock! : formatHlc(fallbackUpdatedAt, 0, fallbackId || 'legacy');

export function nextHlcTick(deviceId: string, wallMs = Date.now(), minMs = 0): { timestamp: number; clock: string } {
  const physical = Math.max(
    Number.isFinite(wallMs) ? Math.floor(wallMs) : 0,
    Number.isFinite(minMs) ? Math.floor(minMs) : 0,
  );
  if (physical > localHlcLastMs) {
    localHlcLastMs = physical;
    localHlcCounter = 0;
  } else if (++localHlcCounter > 9999) {
    localHlcLastMs++;
    localHlcCounter = 0;
  }
  return { timestamp: localHlcLastMs, clock: formatHlc(localHlcLastMs, localHlcCounter, deviceId) };
}

export function observeRemoteHlc(remoteMs: number, remoteClock?: string): number {
  const parsed = parseHlc(remoteClock);
  const seenMs = Math.max(Number.isFinite(remoteMs) ? Math.floor(remoteMs) : 0, parsed?.epochMs ?? 0);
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
  for (const field of fields) next[field] = clock;
  return next;
}

function maxClockTimestamp(fieldClock: Record<string, string> | undefined, fallback = 0): number {
  let max = Number.isFinite(fallback) ? fallback : 0;
  for (const value of Object.values(fieldClock ?? {})) {
    const parsed = parseHlc(value);
    if (parsed && parsed.epochMs > max) max = parsed.epochMs;
  }
  return max;
}

export function maxSnapshotTimestamp(snapshot: BoardSyncSnapshot): number {
  let max = 0;
  for (const entity of [...snapshot.projects, ...(snapshot.boardGroups ?? []), ...snapshot.items, ...snapshot.notes]) {
    max = Math.max(max, entity.updatedAt, maxClockTimestamp(entity.fieldClock));
  }
  for (const purge of snapshot.purges ?? []) max = Math.max(max, purge.purgedAt);
  return max;
}

export function hashNoteContent(md: string): string {
  const normalized = normalizeText(md);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 0x01000193);
    h2 = Math.imul(h2 ^ (code + (i & 0xff)), 0x85ebca6b);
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
  return existingCopy.includes(trimmed) ? existingCopy : `${existingCopy.trimEnd()}\n\n---\n\n${displaced}`;
}

function mergeNoteAnchors(a: NoteAnchor[], b: NoteAnchor[]): NoteAnchor[] {
  const byBlock = new Map<string, NoteAnchor>();
  // Sort deterministically so anchor selection is commutative on identical blockId.
  for (const anchor of [...a, ...b].sort((x, y) =>
    compareCodeUnits(x.blockId, y.blockId) || compareCodeUnits(x.exactQuote, y.exactQuote))) {
    byBlock.set(anchor.blockId, anchor);
  }
  return [...byBlock.values()].sort((x, y) => compareCodeUnits(x.blockId, y.blockId));
}

function pickField<T>(
  aVal: T, aClock: string, bVal: T, bClock: string, tieBreakValue?: (x: T, y: T) => number,
): { value: T; clock: string } {
  const cmp = compareHlc(aClock, bClock);
  if (cmp > 0) return { value: aVal, clock: aClock };
  if (cmp < 0) return { value: bVal, clock: bClock };
  return tieBreakValue && tieBreakValue(aVal, bVal) < 0 ? { value: bVal, clock: bClock } : { value: aVal, clock: aClock };
}

function createFieldPicker<T extends { id: string; updatedAt: number; fieldClock?: Record<string, string> }>(
  a: T,
  b: T,
  fieldClock: Record<string, string>,
) {
  const clk = (entity: T, field: string) => effectiveFieldClock(entity.fieldClock?.[field], entity.updatedAt, entity.id);
  const pick = <K extends keyof T & string>(field: K, tie: (x: T[K], y: T[K]) => number, stamp = true) => {
    const res = pickField(a[field], clk(a, field), b[field], clk(b, field), tie);
    if (stamp) fieldClock[field] = res.clock;
    return res;
  };
  return { clk, pick };
}

function mergePurgeTombstones(a: PurgeTombstone[], b: PurgeTombstone[], now: number): { purges: PurgeTombstone[]; pruned: number } {
  const cutoff = now - PURGE_TOMBSTONE_TTL_MS;
  const byKey = new Map<string, PurgeTombstone>();
  let pruned = 0;

  for (const entry of [...a, ...b]) {
    if (!entry?.id || !Number.isFinite(entry.purgedAt) || entry.purgedAt <= 0) continue;
    if (entry.purgedAt < cutoff) { pruned++; continue; }
    const key = `${entry.entity}:${entry.id}`;
    const existing = byKey.get(key);
    const isPrivate = entry.isPrivate === true || existing?.isPrivate === true;
    if (!existing || entry.purgedAt > existing.purgedAt
      || (entry.purgedAt === existing.purgedAt && compareCodeUnits(entry.purgedBy, existing.purgedBy) > 0)) {
      byKey.set(key, {
        entity: entry.entity,
        id: entry.id,
        ...(entry.canonicalKey ? { canonicalKey: entry.canonicalKey } : {}),
        purgedAt: entry.purgedAt,
        purgedBy: entry.purgedBy || 'local',
        ...(isPrivate ? { isPrivate: true } : {}),
      });
    } else if (isPrivate && !existing.isPrivate) {
      byKey.set(key, { ...existing, isPrivate: true });
    }
  }
  const purges = [...byKey.values()].sort((x, y) =>
    x.purgedAt - y.purgedAt || compareCodeUnits(x.entity, y.entity) || compareCodeUnits(x.id, y.id));
  return { purges, pruned };
}

function mergeProjectPair(primaryId: string, a: SyncedProject, b: SyncedProject): SyncedProject {
  const fieldClock: Record<string, string> = {};
  const { pick } = createFieldPicker(a, b, fieldClock);
  const merged: SyncedProject = {
    id: primaryId, name: pick('name', compareCodeUnits).value, description: pick('description', compareCodeUnits).value,
    icon: pick('icon', compareCodeUnits).value, pinned: pick('pinned', (x, y) => Number(x) - Number(y)).value,
    sortOrder: pick('sortOrder', (x, y) => x - y).value,
    coverItemIds: pick('coverItemIds', (x, y) => compareCodeUnits(x.join('\0'), y.join('\0'))).value,
    archivedAt: pick('archivedAt', nullableNumCmp).value, deletedAt: pick('deletedAt', nullableNumCmp).value,
    visibility: pick('visibility', compareCodeUnits).value, createdAt: Math.min(a.createdAt, b.createdAt),
    updatedAt: 0, fieldClock,
  };
  merged.updatedAt = Math.max(a.updatedAt, b.updatedAt, maxClockTimestamp(fieldClock));
  return merged;
}

function mergeBoardGroupPair(primaryId: string, a: SyncedBoardGroup, b: SyncedBoardGroup): SyncedBoardGroup {
  const fieldClock: Record<string, string> = {};
  const { pick } = createFieldPicker(a, b, fieldClock);
  const merged: SyncedBoardGroup = {
    id: primaryId,
    projectId: pick('projectId', compareCodeUnits).value,
    name: pick('name', compareCodeUnits).value,
    sortOrder: pick('sortOrder', (x, y) => x - y).value,
    collapsed: pick('collapsed', (x, y) => Number(x) - Number(y)).value,
    createdAt: Math.min(a.createdAt, b.createdAt),
    updatedAt: 0,
    deletedAt: pick('deletedAt', nullableNumCmp).value,
    fieldClock,
  };
  merged.updatedAt = Math.max(a.updatedAt, b.updatedAt, maxClockTimestamp(fieldClock));
  return merged;
}

function mergeEditedField(
  aVal: string, aEdited: boolean, aClock: string,
  bVal: string, bEdited: boolean, bClock: string,
  preferNonEmptyWhenAuto = false,
): { value: string; edited: boolean; clock: string } {
  const edited = aEdited || bEdited;
  const maxClock = compareHlc(aClock, bClock) >= 0 ? aClock : bClock;
  if (aEdited !== bEdited) return { value: aEdited ? aVal : bVal, edited: true, clock: maxClock };
  if (preferNonEmptyWhenAuto && !edited && Boolean(aVal) !== Boolean(bVal)) {
    return { value: aVal || bVal, edited: false, clock: maxClock };
  }
  return { ...pickField(aVal, aClock, bVal, bClock, compareCodeUnits), edited };
}

function mergeItemPair(primaryId: string, a: SyncedItem, b: SyncedItem): SyncedItem {
  const fieldClock: Record<string, string> = {};
  const { clk, pick } = createFieldPicker(a, b, fieldClock);

  const title = mergeEditedField(a.title, Boolean(a.titleEdited), clk(a, 'title'), b.title, Boolean(b.titleEdited), clk(b, 'title'));
  const summary = mergeEditedField(a.summary, Boolean(a.summaryEdited), clk(a, 'summary'), b.summary, Boolean(b.summaryEdited), clk(b, 'summary'), true);
  const cover = mergeEditedField(a.coverUrl, Boolean(a.coverEdited), clk(a, 'coverUrl'), b.coverUrl, Boolean(b.coverEdited), clk(b, 'coverUrl'), true);
  Object.assign(fieldClock, { title: title.clock, summary: summary.clock, coverUrl: cover.clock });

  // A legacy record has no opinion about Dashboard membership, even after unrelated edits.
  const inDashboard = pickField(
    a.inDashboard, a.inDashboard === undefined ? '' : clk(a, 'inDashboard'),
    b.inDashboard, b.inDashboard === undefined ? '' : clk(b, 'inDashboard'),
    (x, y) => Number(Boolean(x)) - Number(Boolean(y)),
  );
  if (inDashboard.clock) fieldClock.inDashboard = inDashboard.clock;

  // A legacy record without groupId or fieldClock.groupId has no opinion about sub-group membership.
  const hasGroupA = a.groupId !== undefined || Boolean(parseHlc(a.fieldClock?.groupId));
  const hasGroupB = b.groupId !== undefined || Boolean(parseHlc(b.fieldClock?.groupId));
  const group = pickField(
    a.groupId, hasGroupA ? clk(a, 'groupId') : '',
    b.groupId, hasGroupB ? clk(b, 'groupId') : '',
    (x, y) => nullableStrCmp(x ?? null, y ?? null),
  );
  if (group.clock) fieldClock.groupId = group.clock;

  const readPair = pickField(
    { readState: a.readState, readAt: a.readAt }, clk(a, 'readState'),
    { readState: b.readState, readAt: b.readAt }, clk(b, 'readState'),
    (x, y) => compareCodeUnits(x.readState, y.readState) || nullableNumCmp(x.readAt, y.readAt),
  );
  fieldClock.readState = fieldClock.readAt = readPair.clock;

  const aHasAiClock = Boolean(parseHlc(a.fieldClock?.aiSuggestion));
  const bHasAiClock = Boolean(parseHlc(b.fieldClock?.aiSuggestion));
  const aAiClock = aHasAiClock ? a.fieldClock!.aiSuggestion! : (a.aiSuggestion ? clk(a, 'aiSuggestion') : '');
  const bAiClock = bHasAiClock ? b.fieldClock!.aiSuggestion! : (b.aiSuggestion ? clk(b, 'aiSuggestion') : '');
  const aiSuggestion = pickField(
    a.aiSuggestion, aAiClock,
    b.aiSuggestion, bAiClock,
    (x, y) => compareCodeUnits(stableJson(x ?? null), stableJson(y ?? null)),
  );
  if (aHasAiClock || bHasAiClock) fieldClock.aiSuggestion = aiSuggestion.clock;

  const url = pick('url', compareCodeUnits).value;
  const merged: SyncedItem = {
    id: primaryId, entryType: pick('entryType', compareCodeUnits).value, url,
    canonicalKey: a.canonicalKey || b.canonicalKey || canonicalKey(url) || '',
    title: title.value, summary: summary.value, siteName: pick('siteName', compareCodeUnits).value,
    coverUrl: cover.value, faviconUrl: pick('faviconUrl', compareCodeUnits).value,
    titleEdited: title.edited, summaryEdited: summary.edited, ...(cover.edited ? { coverEdited: true } : {}),
    projectId: pick('projectId', nullableStrCmp).value,
    ...(group.value !== undefined ? { groupId: group.value } : {}),
    ...(inDashboard.value !== undefined ? { inDashboard: inDashboard.value } : {}),
    readState: readPair.value.readState, readAt: readPair.value.readState === 'read' ? readPair.value.readAt : null,
    sortOrder: pick('sortOrder', (x, y) => x - y).value, savedAt: Math.min(a.savedAt, b.savedAt),
    createdAt: Math.min(a.createdAt, b.createdAt), updatedAt: 0,
    archivedAt: pick('archivedAt', nullableNumCmp).value, deletedAt: pick('deletedAt', nullableNumCmp).value,
    aiSuggestion: aiSuggestion.value,
    fieldClock,
  };
  merged.updatedAt = Math.max(a.updatedAt, b.updatedAt, maxClockTimestamp(fieldClock));
  return merged;
}

function mergeNotePair(
  primaryId: string,
  targetItemId: string,
  targetSourceUrl: string,
  a: SyncedNote,
  b: SyncedNote,
  baseHash?: string,
  sameNoteId = a.id === b.id,
): { note: SyncedNote; conflicted: boolean } {
  const fieldClock: Record<string, string> = {};
  const { clk, pick } = createFieldPicker(a, b, fieldClock);
  const clockA = clk(a, 'handwrittenMd');
  const clockB = clk(b, 'handwrittenMd');
  const effectiveBaseHash = sameNoteId
    ? (baseHash ?? (a.lastExportedNoteHash && a.lastExportedNoteHash === b.lastExportedNoteHash ? a.lastExportedNoteHash : undefined))
    : undefined;

  let mergedConflictCopy: string | null = null;
  let conflictClock: string | undefined;
  const aHasConflictClock = Boolean(parseHlc(a.fieldClock?.conflictCopyMd));
  const bHasConflictClock = Boolean(parseHlc(b.fieldClock?.conflictCopyMd));
  if (aHasConflictClock || bHasConflictClock) {
    // A peer that never touched conflictCopyMd has no opinion and must not wipe an unresolved conflict copy.
    const aConflictClock = aHasConflictClock ? a.fieldClock!.conflictCopyMd! : (a.conflictCopyMd?.trim() ? clk(a, 'conflictCopyMd') : '');
    const bConflictClock = bHasConflictClock ? b.fieldClock!.conflictCopyMd! : (b.conflictCopyMd?.trim() ? clk(b, 'conflictCopyMd') : '');
    const picked = pickField(a.conflictCopyMd ?? null, aConflictClock, b.conflictCopyMd ?? null, bConflictClock, nullableStrCmp);
    mergedConflictCopy = picked.value;
    conflictClock = picked.clock || undefined;
  } else {
    mergedConflictCopy = [a.conflictCopyMd, b.conflictCopyMd]
      .filter((v): v is string => Boolean(v?.trim()))
      .sort(compareCodeUnits)
      .reduce<string | null>((acc, part) => appendConflictCopy(acc, part), null);
  }

  const normA = normalizeText(a.handwrittenMd);
  const normB = normalizeText(b.handwrittenMd);
  let nextHandwritten = a.handwrittenMd;
  let nextHandwrittenClock = clockA;
  let conflicted = false;

  if (normA === normB) {
    const picked = pickField(a.handwrittenMd, clockA, b.handwrittenMd, clockB, compareCodeUnits);
    nextHandwritten = picked.value;
    nextHandwrittenClock = picked.clock;
  } else if (!normA || !normB) {
    const emptyIsA = !normA;
    const nonEmpty = emptyIsA ? b.handwrittenMd : a.handwrittenMd;
    const [emptyClock, nonEmptyClock] = emptyIsA ? [clockA, clockB] : [clockB, clockA];
    const parsedEmpty = parseHlc(emptyClock);
    const parsedNonEmpty = parseHlc(nonEmptyClock);
    const sameDeviceClear = sameNoteId
      && Boolean(parsedEmpty && parsedNonEmpty && parsedEmpty.deviceId === parsedNonEmpty.deviceId && parsedEmpty.deviceId !== 'legacy');
    if (
      compareHlc(emptyClock, nonEmptyClock) > 0
      && (sameDeviceClear || (effectiveBaseHash && hashNoteContent(nonEmpty) === effectiveBaseHash))
    ) {
      nextHandwritten = '';
      nextHandwrittenClock = emptyClock;
    } else {
      nextHandwritten = nonEmpty;
      nextHandwrittenClock = compareHlc(nonEmptyClock, emptyClock) >= 0 ? nonEmptyClock : emptyClock;
    }
  } else {
    const hashA = hashNoteContent(a.handwrittenMd);
    const hashB = hashNoteContent(b.handwrittenMd);
    const parsedClockA = parseHlc(clockA);
    const parsedClockB = parseHlc(clockB);
    const sameDeviceLinearEdit = sameNoteId
      && Boolean(parsedClockA && parsedClockB && parsedClockA.deviceId === parsedClockB.deviceId && parsedClockA.deviceId !== 'legacy');
    if (sameDeviceLinearEdit) {
      const aWins = (compareHlc(clockA, clockB) || compareCodeUnits(a.handwrittenMd, b.handwrittenMd)) >= 0;
      nextHandwritten = aWins ? a.handwrittenMd : b.handwrittenMd;
      nextHandwrittenClock = aWins ? clockA : clockB;
    } else if (effectiveBaseHash && hashA === effectiveBaseHash && hashB !== effectiveBaseHash) {
      nextHandwritten = b.handwrittenMd;
      nextHandwrittenClock = clockB;
    } else if (effectiveBaseHash && hashB === effectiveBaseHash && hashA !== effectiveBaseHash) {
      nextHandwritten = a.handwrittenMd;
      nextHandwrittenClock = clockA;
    } else {
      // Concurrent offline edits on both sides: preserve newer in handwrittenMd and loser in conflictCopyMd (zero data loss).
      const aWins = (compareHlc(clockA, clockB) || compareCodeUnits(a.handwrittenMd, b.handwrittenMd)) >= 0;
      nextHandwritten = aWins ? a.handwrittenMd : b.handwrittenMd;
      nextHandwrittenClock = aWins ? clockA : clockB;
      mergedConflictCopy = appendConflictCopy(mergedConflictCopy, aWins ? b.handwrittenMd : a.handwrittenMd);
      conflictClock = nextHandwrittenClock;
      conflicted = true;
    }
  }

  const aiSummary = pick('aiSummaryMd', compareCodeUnits).value;
  const displayMode = pick('displayMode', compareCodeUnits).value;
  const deletedAt = pick('deletedAt', nullableNumCmp).value;

  const aHasAnchorClock = Boolean(parseHlc(a.fieldClock?.anchors));
  const bHasAnchorClock = Boolean(parseHlc(b.fieldClock?.anchors));
  const [aAnchors, bAnchors] = [a.anchors ?? [], b.anchors ?? []];
  // A legacy/Obsidian note with no fieldClock.anchors and empty anchors has no opinion about anchors.
  const aAnchorClock = aHasAnchorClock ? a.fieldClock!.anchors! : (aAnchors.length ? clk(a, 'anchors') : '');
  const bAnchorClock = bHasAnchorClock ? b.fieldClock!.anchors! : (bAnchors.length ? clk(b, 'anchors') : '');
  const anchorCmp = compareHlc(aAnchorClock, bAnchorClock);
  const anchors = (aHasAnchorClock || bHasAnchorClock) && anchorCmp !== 0
    ? [...(anchorCmp > 0 ? aAnchors : bAnchors)].sort((x, y) => compareCodeUnits(x.blockId, y.blockId))
    : mergeNoteAnchors(aAnchors, bAnchors);

  fieldClock.handwrittenMd = nextHandwrittenClock;
  if (aHasAnchorClock || bHasAnchorClock) fieldClock.anchors = anchorCmp >= 0 ? aAnchorClock : bAnchorClock;
  if (conflictClock) fieldClock.conflictCopyMd = conflictClock;

  const baseVersion = a.baseVersion && b.baseVersion
    ? (compareCodeUnits(a.baseVersion, b.baseVersion) >= 0 ? a.baseVersion : b.baseVersion)
    : (a.baseVersion ?? b.baseVersion ?? null);

  return {
    note: {
      id: primaryId, itemId: targetItemId, sourceUrl: targetSourceUrl,
      handwrittenMd: nextHandwritten, aiSummaryMd: aiSummary, displayMode, anchors,
      conflictCopyMd: mergedConflictCopy, baseVersion,
      createdAt: Math.min(a.createdAt, b.createdAt),
      updatedAt: Math.max(a.updatedAt, b.updatedAt, maxClockTimestamp(fieldClock)),
      deletedAt,
      fieldClock,
      ...(effectiveBaseHash ? { lastExportedNoteHash: effectiveBaseHash } : {}),
    },
    conflicted,
  };
}

const isEntityPurged = (createdOrSavedAt: number, updatedAt: number, purge: PurgeTombstone | undefined): boolean =>
  Boolean(purge && createdOrSavedAt <= purge.purgedAt && purge.purgedAt >= updatedAt);

function foldById<T extends { id: string; updatedAt: number }>(records: T[], merge: (a: T, b: T) => T): Map<string, T> {
  const byId = new Map<string, T>();
  for (const record of [...records].sort((x, y) => compareCodeUnits(x.id, y.id) || x.updatedAt - y.updatedAt)) {
    const existing = byId.get(record.id);
    byId.set(record.id, existing ? merge(existing, record) : { ...record });
  }
  return byId;
}

function foldOrdered<T>(items: T[], merge: (acc: T, next: T) => T): T {
  let acc: T = items[0]!;
  for (let i = 1; i < items.length; i++) acc = merge(acc, items[i]!);
  return acc;
}

export function mergeBoardSnapshots(
  local: BoardSyncSnapshot,
  remote: BoardSyncSnapshot,
  options: BoardMergeOptions = {},
): BoardMergeResult {
  const now = options.now ?? Date.now();
  const { purges, pruned: tombstonesPruned } = mergePurgeTombstones(local.purges ?? [], remote.purges ?? [], now);

  const purgeByEntityId = new Map<string, PurgeTombstone>();
  const itemPurgeByKey = new Map<string, PurgeTombstone>();
  for (const purge of purges) {
    purgeByEntityId.set(`${purge.entity}:${purge.id}`, purge);
    if (purge.entity === 'items' && purge.canonicalKey && (itemPurgeByKey.get(purge.canonicalKey)?.purgedAt ?? -1) < purge.purgedAt) {
      itemPurgeByKey.set(purge.canonicalKey, purge);
    }
  }

  let purgedCount = 0;
  let projectsMerged = 0;
  let groupsMerged = 0;
  let itemsMergedByUrl = 0;
  let notesConflicted = 0;
  let obsidianNoteEditsApplied = 0;
  const projectIdRemap = new Map<string, string>();
  const boardGroupIdRemap = new Map<string, string>();
  const itemIdRemap = new Map<string, string>();

  // 1. Merge Projects by ID, filter purges, then converge active same-name boards deterministically.
  const projectsById = foldById([...(local.projects ?? []), ...(remote.projects ?? [])], (a, b) => mergeProjectPair(a.id, a, b));
  const activeProjectsByName = new Map<string, SyncedProject[]>();
  const mergedProjects: SyncedProject[] = [];
  for (const project of projectsById.values()) {
    if (isEntityPurged(project.createdAt, project.updatedAt, purgeByEntityId.get(`projects:${project.id}`))) { purgedCount++; continue; }
    if (project.deletedAt === null && project.archivedAt === null) {
      pushGrouped(activeProjectsByName, project.name.trim().toLocaleLowerCase(), project);
    } else {
      mergedProjects.push(project);
    }
  }
  for (const group of activeProjectsByName.values()) {
    const sorted = [...group].sort((x, y) => x.createdAt - y.createdAt || compareCodeUnits(x.id, y.id));
    mergedProjects.push(foldOrdered(sorted, (acc, next) => {
      projectIdRemap.set(next.id, acc.id);
      projectsMerged++;
      return mergeProjectPair(acc.id, acc, next);
    }));
  }
  mergedProjects.sort((x, y) => x.sortOrder - y.sortOrder || compareCodeUnits(x.id, y.id));
  const mergedProjectsById = new Map(mergedProjects.map(project => [project.id, project]));

  // 1.5. Merge BoardGroups by ID, filter purges/dangling projects, then converge same-name active groups per project.
  const rawGroups = [...(local.boardGroups ?? []), ...(remote.boardGroups ?? [])].map(group => ({
    ...group,
    projectId: projectIdRemap.get(group.projectId) ?? group.projectId,
  }));
  const groupsById = foldById(rawGroups, (a, b) => mergeBoardGroupPair(a.id, a, b));
  const activeGroupsByKey = new Map<string, SyncedBoardGroup[]>();
  const mergedGroups: SyncedBoardGroup[] = [];
  for (const rawGroup of groupsById.values()) {
    if (isEntityPurged(rawGroup.createdAt, rawGroup.updatedAt, purgeByEntityId.get(`boardGroups:${rawGroup.id}`))) {
      purgedCount++;
      continue;
    }
    const parentProject = mergedProjectsById.get(rawGroup.projectId);
    if (!parentProject) { purgedCount++; continue; }
    let group = rawGroup;
    if (parentProject.deletedAt !== null && group.deletedAt === null) {
      const projDelClock = effectiveFieldClock(parentProject.fieldClock?.deletedAt, parentProject.deletedAt, parentProject.id);
      const groupDelClock = effectiveFieldClock(group.fieldClock?.deletedAt, group.updatedAt, group.id);
      const cascadeClock = compareHlc(projDelClock, groupDelClock) >= 0 ? projDelClock : groupDelClock;
      group = {
        ...group,
        deletedAt: Math.max(parentProject.deletedAt, group.updatedAt),
        updatedAt: Math.max(group.updatedAt, parentProject.deletedAt),
        fieldClock: { ...(group.fieldClock ?? {}), deletedAt: cascadeClock },
      };
    }
    if (group.deletedAt === null) {
      pushGrouped(activeGroupsByKey, `${group.projectId}\0${group.name.trim().toLocaleLowerCase()}`, group);
    } else {
      mergedGroups.push(group);
    }
  }
  for (const groupList of activeGroupsByKey.values()) {
    const sorted = [...groupList].sort((x, y) => x.createdAt - y.createdAt || compareCodeUnits(x.id, y.id));
    mergedGroups.push(foldOrdered(sorted, (acc, next) => {
      boardGroupIdRemap.set(next.id, acc.id);
      groupsMerged++;
      return mergeBoardGroupPair(acc.id, acc, next);
    }));
  }
  mergedGroups.sort((x, y) =>
    compareCodeUnits(x.projectId, y.projectId) || x.sortOrder - y.sortOrder || compareCodeUnits(x.id, y.id));
  const mergedGroupsById = new Map(mergedGroups.map(group => [group.id, group]));

  // 2. Merge Items by canonicalKey.
  const itemsByKey = new Map<string, SyncedItem[]>();
  for (const rawItem of [...(local.items ?? []), ...(remote.items ?? [])]) {
    const clean = stripLocalOnlyItemFields(rawItem);
    const key = clean.canonicalKey || canonicalKey(clean.url);
    if (!key) continue;
    const remappedGroupId = clean.groupId === undefined ? undefined
      : clean.groupId ? (boardGroupIdRemap.get(clean.groupId) ?? clean.groupId) : null;
    pushGrouped(itemsByKey, key, {
      ...clean,
      canonicalKey: key,
      projectId: clean.projectId ? (projectIdRemap.get(clean.projectId) ?? clean.projectId) : null,
      ...(remappedGroupId !== undefined ? { groupId: remappedGroupId } : {}),
    });
  }

  const mergedItems: SyncedItem[] = [];
  const itemByCanonicalKey = new Map<string, SyncedItem>();
  for (const [key, candidates] of itemsByKey.entries()) {
    const keyPurge = itemPurgeByKey.get(key);
    const surviving = candidates.filter(item => {
      const idPurge = purgeByEntityId.get(`items:${item.id}`);
      const effectivePurge = idPurge && keyPurge ? (idPurge.purgedAt >= keyPurge.purgedAt ? idPurge : keyPurge) : (idPurge ?? keyPurge);
      return !isEntityPurged(item.savedAt, item.updatedAt, effectivePurge);
    });
    if (!surviving.length) { purgedCount++; continue; }

    const distinctItems = [...foldById(surviving, (a, b) => mergeItemPair(a.id, a, b)).values()];
    const primaryId = [...distinctItems].sort((x, y) =>
      (options.preferredItemIds?.has(x.id) ? 0 : 1) - (options.preferredItemIds?.has(y.id) ? 0 : 1)
      || x.savedAt - y.savedAt || compareCodeUnits(x.id, y.id))[0]!.id;
    if (distinctItems.length > 1) itemsMergedByUrl += distinctItems.length - 1;
    for (const candidate of candidates) if (candidate.id !== primaryId) itemIdRemap.set(candidate.id, primaryId);

    let acc = {
      ...foldOrdered([...distinctItems].sort((x, y) => compareCodeUnits(x.id, y.id)), (a, b) => mergeItemPair(a.id, a, b)),
      id: primaryId,
    };

    // Ensure projectId does not dangle onto a deleted/purged project.
    if (acc.projectId !== null) {
      const targetProject = mergedProjectsById.get(acc.projectId);
      if (!targetProject) {
        acc = { ...acc, projectId: null, ...(acc.groupId != null ? { groupId: null } : {}) };
      } else if (targetProject.deletedAt !== null) {
        const projDelClock = effectiveFieldClock(targetProject.fieldClock?.deletedAt, targetProject.deletedAt, targetProject.id);
        const itemProjClock = effectiveFieldClock(acc.fieldClock?.projectId, acc.updatedAt, acc.id);
        const clearClock = compareHlc(projDelClock, itemProjClock) >= 0 ? projDelClock : itemProjClock;
        const itemGroupClock = acc.groupId != null ? effectiveFieldClock(acc.fieldClock?.groupId, acc.updatedAt, acc.id) : undefined;
        const clearGroupClock = itemGroupClock && compareHlc(clearClock, itemGroupClock) < 0 ? itemGroupClock : clearClock;
        acc = {
          ...acc, projectId: null, ...(acc.groupId != null ? { groupId: null } : {}),
          fieldClock: {
            ...(acc.fieldClock ?? {}),
            projectId: clearClock,
            ...(acc.groupId != null ? { groupId: clearGroupClock } : {}),
          },
          updatedAt: Math.max(acc.updatedAt, targetProject.deletedAt),
        };
      }
    }

    // Ensure groupId does not dangle onto a deleted/purged/mismatched group or inbox item.
    if (acc.projectId === null && acc.groupId != null) {
      const clearClock = acc.fieldClock?.projectId ?? effectiveFieldClock(acc.fieldClock?.groupId, acc.updatedAt, acc.id);
      acc = { ...acc, groupId: null, fieldClock: { ...(acc.fieldClock ?? {}), groupId: clearClock } };
    } else if (typeof acc.groupId === 'string') {
      const targetGroup = mergedGroupsById.get(acc.groupId);
      if (!targetGroup || targetGroup.projectId !== acc.projectId) {
        acc = { ...acc, groupId: null };
      } else if (targetGroup.deletedAt !== null) {
        const groupDelClock = effectiveFieldClock(targetGroup.fieldClock?.deletedAt, targetGroup.deletedAt, targetGroup.id);
        const itemGroupClock = effectiveFieldClock(acc.fieldClock?.groupId, acc.updatedAt, acc.id);
        const clearClock = compareHlc(groupDelClock, itemGroupClock) >= 0 ? groupDelClock : itemGroupClock;
        acc = {
          ...acc, groupId: null,
          fieldClock: { ...(acc.fieldClock ?? {}), groupId: clearClock },
          updatedAt: Math.max(acc.updatedAt, targetGroup.deletedAt),
        };
      }
    }

    mergedItems.push(acc);
    itemByCanonicalKey.set(key, acc);
  }
  mergedItems.sort((x, y) => x.savedAt - y.savedAt || compareCodeUnits(x.id, y.id));
  const survivingItemsById = new Map(mergedItems.map(item => [item.id, item]));

  // 3. Merge Notes by remapped itemId: deduplicate same-ID copies first (with baseline), then fold distinct IDs.
  const notesByItemId = new Map<string, SyncedNote[]>();
  for (const rawNote of [...(local.notes ?? []), ...(remote.notes ?? [])]) {
    const mappedItemId = itemIdRemap.get(rawNote.itemId) ?? rawNote.itemId;
    if (!survivingItemsById.has(mappedItemId)) continue;
    if (isEntityPurged(rawNote.createdAt, rawNote.updatedAt, purgeByEntityId.get(`notes:${rawNote.id}`))) { purgedCount++; continue; }
    pushGrouped(notesByItemId, mappedItemId, { ...rawNote, itemId: mappedItemId });
  }

  const mergedNotesByItemId = new Map<string, SyncedNote>();
  for (const [itemId, group] of notesByItemId.entries()) {
    const targetItem = survivingItemsById.get(itemId)!;
    const baseHash = options.baselineNoteHashes?.get(itemId) ?? options.baselineNoteHashes?.get(targetItem.canonicalKey);
    const mergeStep = (sameId: boolean, bh?: string) => (a: SyncedNote, b: SyncedNote) => {
      const { note, conflicted } = mergeNotePair(a.id, itemId, targetItem.url, a, b, bh, sameId);
      if (conflicted) notesConflicted++;
      return note;
    };
    const distinctNotes = [...foldById(group, mergeStep(true, baseHash)).values()];
    const primaryNoteId = [...distinctNotes].sort((x, y) => x.createdAt - y.createdAt || compareCodeUnits(x.id, y.id))[0]!.id;
    const acc = foldOrdered([...distinctNotes].sort((x, y) => compareCodeUnits(x.id, y.id)), mergeStep(false));
    mergedNotesByItemId.set(itemId, { ...acc, id: primaryNoteId, itemId, sourceUrl: targetItem.url });
  }

  // 4. Apply direct Obsidian ## Note edits (with conflict protection if DotMark also edited concurrently).
  const obsidianDeviceId = sanitizeDeviceId(options.deviceId ?? 'obsidian');
  for (const edit of options.obsidianNoteEdits ?? []) {
    const resolvedItem = (edit.itemId ? survivingItemsById.get(itemIdRemap.get(edit.itemId) ?? edit.itemId) : undefined)
      ?? (edit.canonicalKey ? itemByCanonicalKey.get(edit.canonicalKey) : undefined);
    if (!resolvedItem || resolvedItem.deletedAt !== null) continue;

    const existing = mergedNotesByItemId.get(resolvedItem.id);
    const incomingText = normalizeText(edit.handwrittenMd);
    const incomingHash = hashNoteContent(incomingText);
    const existingText = existing?.deletedAt === null ? normalizeText(existing.handwrittenMd) : '';
    const existingHash = hashNoteContent(existingText);
    if (incomingHash === existingHash) continue;

    const baseHash = edit.baseHash ?? existing?.lastExportedNoteHash
      ?? options.baselineNoteHashes?.get(resolvedItem.id)
      ?? options.baselineNoteHashes?.get(resolvedItem.canonicalKey);
    const editTs = Math.max(edit.editedAt || now, (existing?.updatedAt ?? 0) + 1);
    const editClock = formatHlc(editTs, 0, obsidianDeviceId);

    if (!existing || existing.deletedAt !== null) {
      if (!incomingText || (existing && baseHash && incomingHash === baseHash)) continue;
      mergedNotesByItemId.set(resolvedItem.id, {
        id: existing?.id ?? `note-obs-${resolvedItem.id}`,
        itemId: resolvedItem.id,
        sourceUrl: resolvedItem.url,
        handwrittenMd: incomingText,
        aiSummaryMd: existing?.aiSummaryMd ?? '',
        displayMode: existing?.displayMode ?? 'text',
        anchors: existing?.anchors ?? [],
        conflictCopyMd: null,
        baseVersion: existing?.baseVersion ?? null,
        createdAt: existing?.createdAt ?? editTs,
        updatedAt: editTs,
        deletedAt: null,
        fieldClock: {
          ...(existing?.fieldClock ?? { aiSummaryMd: editClock, displayMode: editClock }),
          handwrittenMd: editClock,
          ...(existing ? { conflictCopyMd: editClock } : {}),
          deletedAt: editClock,
        },
        lastExportedNoteHash: incomingHash,
      });
      obsidianNoteEditsApplied++;
      continue;
    }

    const baseEmpty = !baseHash || baseHash === hashNoteContent('');
    if (existingHash === baseHash || (!existingText && baseEmpty)) {
      mergedNotesByItemId.set(resolvedItem.id, {
        ...existing, handwrittenMd: incomingText, deletedAt: null, updatedAt: editTs,
        fieldClock: { ...(existing.fieldClock ?? {}), handwrittenMd: editClock, deletedAt: editClock },
        lastExportedNoteHash: incomingHash,
      });
      obsidianNoteEditsApplied++;
      continue;
    }

    // Both DotMark and Obsidian modified the note since last export: preserve both without data loss.
    const existingClock = effectiveFieldClock(existing.fieldClock?.handwrittenMd, existing.updatedAt, existing.id);
    const obsidianWins = (edit.editedAt || 0) > existing.updatedAt;
    mergedNotesByItemId.set(resolvedItem.id, {
      ...existing,
      handwrittenMd: obsidianWins ? incomingText : existing.handwrittenMd,
      conflictCopyMd: appendConflictCopy(existing.conflictCopyMd, obsidianWins ? existing.handwrittenMd : incomingText),
      deletedAt: null,
      updatedAt: Math.max(existing.updatedAt, editTs),
      fieldClock: {
        ...(existing.fieldClock ?? {}),
        handwrittenMd: obsidianWins ? editClock : existingClock,
        conflictCopyMd: editClock,
        deletedAt: editClock,
      },
    });
    obsidianNoteEditsApplied++;
    notesConflicted++;
  }

  const snapshot: BoardSyncSnapshot = {
    projects: mergedProjects,
    boardGroups: mergedGroups,
    items: mergedItems,
    notes: [...mergedNotesByItemId.values()].sort((x, y) => x.createdAt - y.createdAt || compareCodeUnits(x.id, y.id)),
    purges,
  };
  return {
    snapshot,
    stats: { projectsMerged, groupsMerged, itemsMergedByUrl, notesConflicted, obsidianNoteEditsApplied, purgedCount, tombstonesPruned },
    maxTimestamp: maxSnapshotTimestamp(snapshot),
    projectIdRemap,
    boardGroupIdRemap,
    itemIdRemap,
  };
}
