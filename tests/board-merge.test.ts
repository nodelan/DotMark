import { afterEach, describe, expect, it } from 'vitest';
import {
  compareHlc, formatHlc, hashNoteContent, mergeBoardSnapshots, nextHlcTick, observeRemoteHlc, parseHlc,
  PURGE_TOMBSTONE_TTL_MS, resetHlcState, stripLocalOnlyItemFields,
} from '../src/core/sync/board-merge';
import type { BoardSyncSnapshot, SyncedItem, SyncedNote, SyncedProject } from '../src/core/sync/types';

afterEach(() => {
  resetHlcState();
});

function makeProject(overrides: Partial<SyncedProject> & { id: string; name: string }): SyncedProject {
  const ts = overrides.updatedAt ?? overrides.createdAt ?? 1_700_000_000_000;
  const clk = formatHlc(ts, 0, overrides.id);
  return {
    description: '',
    icon: 'folder',
    pinned: false,
    sortOrder: ts,
    coverItemIds: [],
    archivedAt: null,
    deletedAt: null,
    visibility: 'private',
    createdAt: ts,
    updatedAt: ts,
    fieldClock: {
      name: clk, description: clk, icon: clk, pinned: clk, sortOrder: clk,
      coverItemIds: clk, archivedAt: clk, deletedAt: clk, visibility: clk,
    },
    ...overrides,
  };
}

function makeItem(overrides: Partial<SyncedItem> & { id: string; url: string; canonicalKey: string }): SyncedItem {
  const ts = overrides.updatedAt ?? overrides.savedAt ?? 1_700_000_000_000;
  const clk = formatHlc(ts, 0, overrides.id);
  return {
    entryType: 'webpage',
    title: 'Default Title',
    summary: 'Default summary',
    siteName: 'example.org',
    coverUrl: '',
    faviconUrl: '',
    titleEdited: false,
    summaryEdited: false,
    projectId: null,
    readState: 'unread',
    readAt: null,
    sortOrder: ts,
    savedAt: ts,
    createdAt: ts,
    updatedAt: ts,
    archivedAt: null,
    deletedAt: null,
    aiSuggestion: null,
    fieldClock: {
      url: clk, title: clk, summary: clk, siteName: clk, coverUrl: clk, faviconUrl: clk,
      projectId: clk, readState: clk, readAt: clk, sortOrder: clk, archivedAt: clk, deletedAt: clk, entryType: clk,
    },
    ...overrides,
  };
}

function makeNote(overrides: Partial<SyncedNote> & { id: string; itemId: string; handwrittenMd: string }): SyncedNote {
  const ts = overrides.updatedAt ?? overrides.createdAt ?? 1_700_000_000_000;
  const clk = formatHlc(ts, 0, overrides.id);
  return {
    sourceUrl: 'https://example.org/page',
    aiSummaryMd: '',
    displayMode: 'text',
    anchors: [],
    baseVersion: null,
    conflictCopyMd: null,
    createdAt: ts,
    updatedAt: ts,
    deletedAt: null,
    fieldClock: {
      handwrittenMd: clk, aiSummaryMd: clk, displayMode: clk, deletedAt: clk,
    },
    ...overrides,
  };
}

describe('HLC field clocks and deterministic board merge engine', () => {
  it('merges Dashboard additions and removals by field clock without treating legacy absence as removal', () => {
    const initial = makeItem({ id: 'page', url: 'https://example.org/dashboard', canonicalKey: 'example.org/dashboard' });
    const addClock = formatHlc(1_750_000_000_000, 0, 'device-a');
    const removeClock = formatHlc(1_750_000_000_000, 1, 'device-b');
    const added = { ...initial, inDashboard: true, fieldClock: { ...initial.fieldClock, inDashboard: addClock } };
    const removed = { ...initial, inDashboard: false, fieldClock: { ...initial.fieldClock, inDashboard: removeClock } };
    const oldClient = { ...initial, updatedAt: 1_760_000_000_000 };
    const snapshot = (item: SyncedItem): BoardSyncSnapshot => ({ projects: [], items: [item], notes: [], purges: [] });
    const { snapshot: merged } = mergeBoardSnapshots(snapshot(oldClient), snapshot(added), { now: 1_770_000_000_000 });
    expect(merged.items[0]).toMatchObject({ inDashboard: true, fieldClock: { inDashboard: addClock } });
    const { snapshot: converged } = mergeBoardSnapshots(merged, snapshot(removed), { now: 1_770_000_000_000 });
    expect(converged.items[0]).toMatchObject({ inDashboard: false, fieldClock: { inDashboard: removeClock } });
    expect(mergeBoardSnapshots(snapshot(removed), merged, { now: 1_770_000_000_000 }).snapshot.items).toEqual(converged.items);
  });

  it('formats fixed-width lexicographically sortable HLC clocks and handles clock skew via observeRemoteHlc', () => {
    const t1 = nextHlcTick('dev-a', 1_700_000_000_000);
    const t2 = nextHlcTick('dev-a', 1_700_000_000_000);
    const t3 = nextHlcTick('dev-a', 1_699_000_000_000); // wall clock jumped backwards!

    expect(t1.clock).toBe('1700000000000:0000:dev-a');
    expect(t2.clock).toBe('1700000000000:0001:dev-a');
    expect(t3.clock).toBe('1700000000000:0002:dev-a');
    expect(compareHlc(t1.clock, t2.clock)).toBeLessThan(0);
    expect(compareHlc(t2.clock, t3.clock)).toBeLessThan(0);
    expect(parseHlc(t2.clock)).toEqual({ epochMs: 1_700_000_000_000, counter: 1, deviceId: 'dev-a' });

    // Remote device clock is 60 seconds ahead
    const floor = observeRemoteHlc(1_700_000_060_000, formatHlc(1_700_000_060_000, 3, 'dev-b'));
    expect(floor).toBe(1_700_000_060_001);
    const t4 = nextHlcTick('dev-a', 1_700_000_000_500, floor);
    expect(t4.timestamp).toBe(1_700_000_060_001);
    expect(compareHlc(t4.clock, formatHlc(1_700_000_060_000, 3, 'dev-b'))).toBeGreaterThan(0);
  });

  it('merges same-name active boards deterministically, remaps items, and converges cross-browser same-URL items', () => {
    const pA = makeProject({ id: 'proj-b', name: 'Research', createdAt: 2000, updatedAt: 2000 });
    const pB = makeProject({ id: 'proj-a', name: '  research ', createdAt: 1000, updatedAt: 1500 });

    const itemA = makeItem({
      id: 'item-browser-a',
      url: 'https://example.org/paper',
      canonicalKey: 'example.org/paper',
      title: 'Manual Edited Title',
      titleEdited: true,
      projectId: 'proj-b',
      savedAt: 5000,
      updatedAt: 5100,
      fieldClock: {
        ...makeItem({ id: 'item-browser-a', url: 'https://example.org/paper', canonicalKey: 'example.org/paper', updatedAt: 5100 }).fieldClock,
        title: formatHlc(5100, 0, 'dev-a'),
        readState: formatHlc(5000, 0, 'dev-a'),
      },
    });
    const itemB = makeItem({
      id: 'item-browser-b',
      url: 'https://example.org/paper',
      canonicalKey: 'example.org/paper',
      title: 'Auto Scraped Title Later',
      titleEdited: false,
      summary: 'Enriched summary',
      coverUrl: 'https://example.org/cover.jpg',
      projectId: 'proj-a',
      readState: 'read',
      readAt: 6000,
      savedAt: 4000,
      updatedAt: 6000,
      fieldClock: {
        ...makeItem({ id: 'item-browser-b', url: 'https://example.org/paper', canonicalKey: 'example.org/paper', updatedAt: 6000 }).fieldClock,
        title: formatHlc(6000, 0, 'dev-b'),
        readState: formatHlc(6000, 0, 'dev-b'),
        readAt: formatHlc(6000, 0, 'dev-b'),
      },
    });

    const noteA = makeNote({
      id: 'note-a',
      itemId: 'item-browser-a',
      handwrittenMd: 'Notes from Device A',
      anchors: [{ blockId: 'b1', point: 'P1', exactQuote: 'Q1', textFragmentUrl: 'https://example.org/paper#:~:text=Q1' }],
      createdAt: 5200,
      updatedAt: 5200,
    });
    const noteB = makeNote({
      id: 'note-b',
      itemId: 'item-browser-b',
      handwrittenMd: 'Notes from Device B (newer)',
      anchors: [{ blockId: 'b2', point: 'P2', exactQuote: 'Q2', textFragmentUrl: 'https://example.org/paper#:~:text=Q2' }],
      createdAt: 4500,
      updatedAt: 6200,
    });

    const snapA: BoardSyncSnapshot = { projects: [pA], items: [itemA], notes: [noteA], purges: [] };
    const snapB: BoardSyncSnapshot = { projects: [pB], items: [itemB], notes: [noteB], purges: [] };

    const ab = mergeBoardSnapshots(snapA, snapB, { now: 10_000 });
    const ba = mergeBoardSnapshots(snapB, snapA, { now: 10_000 });

    // Strictly commutative & idempotent!
    expect(ab.snapshot).toEqual(ba.snapshot);
    const idempotent = mergeBoardSnapshots(ab.snapshot, ab.snapshot, { now: 10_000 });
    expect(idempotent.snapshot).toEqual(ab.snapshot);
    expect(idempotent.stats.notesConflicted).toBe(0);

    // Same-name board merged into earliest createdAt ('proj-a')
    expect(ab.snapshot.projects).toHaveLength(1);
    expect(ab.snapshot.projects[0]!.id).toBe('proj-a');

    // Cross-browser same URL merged into single item with earliest savedAt (4000) and primary id ('item-browser-b')
    expect(ab.snapshot.items).toHaveLength(1);
    const mergedItem = ab.snapshot.items[0]!;
    expect(mergedItem.id).toBe('item-browser-b');
    expect(mergedItem.savedAt).toBe(4000);
    expect(mergedItem.projectId).toBe('proj-a');
    // *Edited protection: manual titleEdited=true beats later auto-scraped title!
    expect(mergedItem.title).toBe('Manual Edited Title');
    expect(mergedItem.titleEdited).toBe(true);
    // Independent field merge: Device B's readState='read' and auto coverUrl are ALSO kept!
    expect(mergedItem.readState).toBe('read');
    expect(mergedItem.readAt).toBe(6000);
    expect(mergedItem.coverUrl).toBe('https://example.org/cover.jpg');

    // Notes from both merged items converged onto primary itemId with ZERO lost words via conflictCopyMd
    expect(ab.snapshot.notes).toHaveLength(1);
    const mergedNote = ab.snapshot.notes[0]!;
    expect(mergedNote.itemId).toBe('item-browser-b');
    expect(mergedNote.handwrittenMd).toBe('Notes from Device B (newer)');
    expect(mergedNote.conflictCopyMd).toBe('Notes from Device A');
    expect(mergedNote.anchors.map(a => a.blockId)).toEqual(['b1', 'b2']);
    expect(ab.stats.notesConflicted).toBe(1);
  });

  it('satisfies associativity across 3 concurrent snapshots and avoids false note conflicts on single-side edits', () => {
    const baseText = 'Shared initial note';
    const baseHash = hashNoteContent(baseText);
    const item = makeItem({ id: 'i1', url: 'https://example.org/1', canonicalKey: 'example.org/1', savedAt: 1000, updatedAt: 1000 });

    const snapA: BoardSyncSnapshot = {
      projects: [],
      items: [{ ...item, title: 'Title A', titleEdited: true, updatedAt: 2000, fieldClock: { ...item.fieldClock, title: formatHlc(2000, 0, 'dev-a') } }],
      notes: [makeNote({ id: 'n1', itemId: 'i1', handwrittenMd: baseText, lastExportedNoteHash: baseHash, updatedAt: 1000 })],
      purges: [],
    };
    const snapB: BoardSyncSnapshot = {
      projects: [],
      items: [{ ...item, readState: 'read', readAt: 3000, updatedAt: 3000, fieldClock: { ...item.fieldClock, readState: formatHlc(3000, 0, 'dev-b') } }],
      notes: [makeNote({ id: 'n1', itemId: 'i1', handwrittenMd: 'Updated only by B', lastExportedNoteHash: baseHash, updatedAt: 3000 })],
      purges: [],
    };
    const snapC: BoardSyncSnapshot = {
      projects: [],
      items: [{ ...item, archivedAt: 4000, updatedAt: 4000, fieldClock: { ...item.fieldClock, archivedAt: formatHlc(4000, 0, 'dev-c') } }],
      notes: [makeNote({ id: 'n1', itemId: 'i1', handwrittenMd: baseText, lastExportedNoteHash: baseHash, updatedAt: 1000 })],
      purges: [],
    };

    const abThenC = mergeBoardSnapshots(mergeBoardSnapshots(snapA, snapB, { now: 5000 }).snapshot, snapC, { now: 5000 });
    const aThenBC = mergeBoardSnapshots(snapA, mergeBoardSnapshots(snapB, snapC, { now: 5000 }).snapshot, { now: 5000 });

    expect(abThenC.snapshot).toEqual(aThenBC.snapshot);
    expect(abThenC.snapshot.items[0]).toMatchObject({
      title: 'Title A',
      readState: 'read',
      archivedAt: 4000,
    });
    // Single-side edit adopted cleanly with NO conflict copy!
    expect(abThenC.snapshot.notes[0]!.handwrittenMd).toBe('Updated only by B');
    expect(abThenC.snapshot.notes[0]!.conflictCopyMd).toBeNull();
  });

  it('enforces 90-day PurgeTombstone anti-resurrection while allowing re-saving the same URL after purge', () => {
    const now = 1_800_000_000_000;
    const oldItem = makeItem({
      id: 'item-old',
      url: 'https://example.org/purged',
      canonicalKey: 'example.org/purged',
      savedAt: now - 5000,
      updatedAt: now - 3000,
    });
    const oldNote = makeNote({
      id: 'note-old',
      itemId: 'item-old',
      handwrittenMd: 'Note of purged item',
      createdAt: now - 5000,
      updatedAt: now - 3000,
    });
    const resavedItem = makeItem({
      id: 'item-resaved',
      url: 'https://example.org/resaved',
      canonicalKey: 'example.org/resaved',
      savedAt: now - 500, // saved AFTER purgeAt (now - 2000)!
      updatedAt: now - 500,
    });

    const local: BoardSyncSnapshot = {
      projects: [],
      items: [oldItem, resavedItem],
      notes: [oldNote],
      purges: [{
        entity: 'items',
        id: 'item-expired',
        canonicalKey: 'example.org/expired',
        purgedAt: now - PURGE_TOMBSTONE_TTL_MS - 10_000,
        purgedBy: 'dev-old',
      }],
    };
    const remote: BoardSyncSnapshot = {
      projects: [],
      items: [],
      notes: [],
      purges: [
        { entity: 'items', id: 'item-old', canonicalKey: 'example.org/purged', purgedAt: now - 2000, purgedBy: 'dev-b' },
        { entity: 'items', id: 'item-prev', canonicalKey: 'example.org/resaved', purgedAt: now - 2000, purgedBy: 'dev-b' },
      ],
    };

    const merged = mergeBoardSnapshots(local, remote, { now });
    // oldItem + oldNote are permanently eliminated (no resurrection!)
    expect(merged.snapshot.items.map(i => i.id)).toEqual(['item-resaved']);
    expect(merged.snapshot.notes).toHaveLength(0);
    // Expired (>90d) tombstone is pruned while recent tombstones survive
    expect(merged.stats.tombstonesPruned).toBe(1);
    expect(merged.snapshot.purges.map(p => p.id)).toEqual(['item-old', 'item-prev']);
  });

  it('strips local-only scrollY from synced items', () => {
    const withScroll = {
      ...makeItem({ id: 'i1', url: 'https://example.org/x', canonicalKey: 'example.org/x' }),
      scrollY: 1420,
    };
    const cleaned = stripLocalOnlyItemFields(withScroll);
    expect('scrollY' in cleaned).toBe(false);
  });

  it('merges boardGroups by HLC, deduplicates same-name active groups per project, clears dangling groupId, and enforces group PurgeTombstone', () => {
    const t0 = 1_750_000_000_000;
    const t1 = t0 + 1_000;
    const t2 = t0 + 2_000;
    const pA = makeProject({ id: 'p-1', name: 'Research', createdAt: t0, updatedAt: t0 });
    const gLocal = {
      id: 'g-a', projectId: 'p-1', name: 'References', sortOrder: 10, collapsed: false,
      createdAt: t0, updatedAt: t0, deletedAt: null,
      fieldClock: {
        projectId: formatHlc(t0, 0, 'a'), name: formatHlc(t0, 0, 'a'), sortOrder: formatHlc(t0, 0, 'a'),
        collapsed: formatHlc(t0, 0, 'a'), deletedAt: formatHlc(t0, 0, 'a'),
      },
    };
    const gRemoteDup = {
      id: 'g-b', projectId: 'p-1', name: 'references', sortOrder: 5, collapsed: true,
      createdAt: t0 + 100, updatedAt: t1, deletedAt: null,
      fieldClock: {
        projectId: formatHlc(t1, 0, 'b'), name: formatHlc(t1, 0, 'b'), sortOrder: formatHlc(t1, 0, 'b'),
        collapsed: formatHlc(t1, 0, 'b'), deletedAt: formatHlc(t0, 0, 'b'),
      },
    };
    const gDeleted = {
      id: 'g-del', projectId: 'p-1', name: 'Old', sortOrder: 20, collapsed: false,
      createdAt: t0, updatedAt: t2, deletedAt: t2,
      fieldClock: {
        projectId: formatHlc(t0, 0, 'a'), name: formatHlc(t0, 0, 'a'), sortOrder: formatHlc(t0, 0, 'a'),
        collapsed: formatHlc(t0, 0, 'a'), deletedAt: formatHlc(t2, 0, 'a'),
      },
    };
    const gPurged = {
      id: 'g-purged', projectId: 'p-1', name: 'Purged', sortOrder: 30, collapsed: false,
      createdAt: t0, updatedAt: t0, deletedAt: null,
      fieldClock: {
        projectId: formatHlc(t0, 0, 'a'), name: formatHlc(t0, 0, 'a'), sortOrder: formatHlc(t0, 0, 'a'),
        collapsed: formatHlc(t0, 0, 'a'), deletedAt: formatHlc(t0, 0, 'a'),
      },
    };
    const itemDupGroup = makeItem({
      id: 'i-1', url: 'https://example.org/1', canonicalKey: 'example.org/1', projectId: 'p-1', groupId: 'g-b',
      updatedAt: t1, fieldClock: { ...makeItem({ id: 'i-1', url: 'https://example.org/1', canonicalKey: 'example.org/1' }).fieldClock, groupId: formatHlc(t1, 0, 'b') },
    });
    const itemOldClient = makeItem({
      id: 'i-1', url: 'https://example.org/1', canonicalKey: 'example.org/1', projectId: 'p-1', updatedAt: t2,
    });
    const itemInDeletedGroup = makeItem({
      id: 'i-2', url: 'https://example.org/2', canonicalKey: 'example.org/2', projectId: 'p-1', groupId: 'g-del',
      updatedAt: t0, fieldClock: { ...makeItem({ id: 'i-2', url: 'https://example.org/2', canonicalKey: 'example.org/2' }).fieldClock, groupId: formatHlc(t0, 0, 'a') },
    });

    const local: BoardSyncSnapshot = {
      projects: [pA], boardGroups: [gLocal, gDeleted, gPurged], items: [itemOldClient, itemInDeletedGroup], notes: [], purges: [],
    };
    const remote: BoardSyncSnapshot = {
      projects: [pA], boardGroups: [gRemoteDup], items: [itemDupGroup], notes: [],
      purges: [{ entity: 'boardGroups', id: 'g-purged', purgedAt: t2, purgedBy: 'b' }],
    };
    const merged = mergeBoardSnapshots(local, remote, { now: t2 + 1000 });
    expect(merged.stats.groupsMerged).toBe(1);
    expect(merged.boardGroupIdRemap?.get('g-b')).toBe('g-a');
    expect(merged.snapshot.boardGroups?.map(g => g.id)).toEqual(['g-a', 'g-del']);
    const mergedDup = merged.snapshot.boardGroups?.find(g => g.id === 'g-a');
    expect(mergedDup).toMatchObject({ sortOrder: 5, collapsed: true });
    // Legacy client without groupId does not overwrite g-b (remapped to g-a)!
    expect(merged.snapshot.items.find(i => i.id === 'i-1')?.groupId).toBe('g-a');
    // Item in deleted group automatically clears dangling groupId.
    expect(merged.snapshot.items.find(i => i.id === 'i-2')?.groupId).toBeNull();
  });
});
