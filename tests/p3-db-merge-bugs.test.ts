import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  appendItemNoteAnchor, applyRemoteBoardMerge, archiveSavedPages, fillMissingCover,
  getBoardSyncSnapshot, getDeviceId, getItemNote, getSettings, onLibraryMutated,
  permanentlyDeleteSavedPage, removeItemNoteAnchor, saveItemNote, savePage, savePageWithNote,
  trashSavedPage,
} from '../src/core/db/library';
import type { NoteAnchor } from '../src/core/db/types';
import {
  formatHlc, hashNoteContent, mergeBoardSnapshots, resetHlcState,
} from '../src/core/sync/board-merge';
import type { BoardSyncSnapshot, SyncedItem, SyncedNote, SyncedProject } from '../src/core/sync/types';

const sampleMeta = {
  url: 'https://example.org/p3-bug',
  title: 'P3 Bug Page',
  summary: '',
  siteName: 'example.org',
  coverUrl: '',
  faviconUrl: '',
};

const sampleAnchor = (blockId: string): NoteAnchor => ({
  blockId,
  point: `Point ${blockId}`,
  exactQuote: `Quote ${blockId}`,
  textFragmentUrl: `https://example.org/p3-bug#:~:text=Quote%20${blockId}`,
});

function makeProject(overrides: Partial<SyncedProject> & { id: string; name: string }): SyncedProject {
  const ts = overrides.updatedAt ?? 1_700_000_000_000;
  const clk = formatHlc(ts, 0, 'dev-shared');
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
  const ts = overrides.updatedAt ?? 1_700_000_000_000;
  const clk = formatHlc(ts, 0, 'dev-shared');
  return {
    entryType: 'webpage',
    title: 'Title',
    summary: '',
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
  const ts = overrides.updatedAt ?? 1_700_000_000_000;
  const clk = formatHlc(ts, 0, 'dev-shared');
  return {
    sourceUrl: 'https://example.org/p3-bug',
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

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetHlcState();
  await Promise.all([
    db.projects.clear(),
    db.items.clear(),
    db.notes.clear(),
    db.settings.clear(),
    db.localHandles.clear(),
    db.diagnostics.clear(),
    db.outbox.clear(),
  ]);
});

describe('P3 db & board-merge bug regressions', () => {
  it('1. applyRemoteBoardMerge persists items when only inDashboard changes', async () => {
    const item = await savePage(sampleMeta);
    const snapshot = await getBoardSyncSnapshot();
    const updatedSnapshot: BoardSyncSnapshot = {
      ...snapshot,
      items: snapshot.items.map(row => ({ ...row, inDashboard: true })),
    };

    const applied = await applyRemoteBoardMerge(updatedSnapshot, { origin: 'remote-obsidian' });
    expect(applied.changed).toBe(true);
    expect(applied.itemsWritten).toBe(1);
    expect((await db.items.get(item.id))?.inDashboard).toBe(true);
  });

  it('2. mergeBoardSnapshots preserves note anchors when peer note lacks fieldClock.anchors and has newer updatedAt', () => {
    const item = makeItem({ id: 'i1', url: sampleMeta.url, canonicalKey: 'example.org/p3-bug' });
    const noteWithAnchors = makeNote({
      id: 'n1',
      itemId: 'i1',
      handwrittenMd: 'Initial note',
      anchors: [sampleAnchor('B1')],
      updatedAt: 1_700_000_001_000,
      fieldClock: {
        handwrittenMd: formatHlc(1_700_000_001_000, 0, 'dev-a'),
        aiSummaryMd: formatHlc(1_700_000_001_000, 0, 'dev-a'),
        displayMode: formatHlc(1_700_000_001_000, 0, 'dev-a'),
        anchors: formatHlc(1_700_000_001_000, 0, 'dev-a'),
        deletedAt: formatHlc(1_700_000_001_000, 0, 'dev-a'),
      },
    });
    const legacyOrObsidianNote = makeNote({
      id: 'n1',
      itemId: 'i1',
      handwrittenMd: 'Edited in Obsidian later',
      anchors: [],
      updatedAt: 1_700_000_005_000,
      fieldClock: {
        handwrittenMd: formatHlc(1_700_000_005_000, 0, 'obsidian'),
        aiSummaryMd: formatHlc(1_700_000_005_000, 0, 'obsidian'),
        displayMode: formatHlc(1_700_000_005_000, 0, 'obsidian'),
        deletedAt: formatHlc(1_700_000_005_000, 0, 'obsidian'),
      },
    });

    const snapA: BoardSyncSnapshot = { projects: [], items: [item], notes: [noteWithAnchors], purges: [] };
    const snapB: BoardSyncSnapshot = { projects: [], items: [item], notes: [legacyOrObsidianNote], purges: [] };
    const ab = mergeBoardSnapshots(snapA, snapB, { now: 1_700_000_010_000 });
    const ba = mergeBoardSnapshots(snapB, snapA, { now: 1_700_000_010_000 });

    expect(ab.snapshot.notes[0]?.anchors.map(a => a.blockId)).toEqual(['B1']);
    expect(ba.snapshot).toEqual(ab.snapshot);
  });

  it('3. mergeBoardSnapshots does not lose cross-browser distinct notes due to premature primaryNoteId rewrite', () => {
    const itemA = makeItem({ id: 'item-a', url: sampleMeta.url, canonicalKey: 'example.org/p3-bug', savedAt: 2000, updatedAt: 2000 });
    const itemB = makeItem({ id: 'item-b', url: sampleMeta.url, canonicalKey: 'example.org/p3-bug', savedAt: 1000, updatedAt: 1000 });
    // note-a sorts BEFORE note-b by id, while note-b is chosen as primaryNoteId (earlier createdAt=1000).
    const noteA = makeNote({
      id: 'note-a',
      itemId: 'item-a',
      handwrittenMd: 'Browser A independent note',
      createdAt: 2000,
      updatedAt: 2000,
      fieldClock: {
        handwrittenMd: formatHlc(2000, 0, 'dev-a'),
        aiSummaryMd: formatHlc(2000, 0, 'dev-a'),
        displayMode: formatHlc(2000, 0, 'dev-a'),
        deletedAt: formatHlc(2000, 0, 'dev-a'),
      },
    });
    const noteB = makeNote({
      id: 'note-b',
      itemId: 'item-b',
      handwrittenMd: 'Browser B independent note',
      createdAt: 1000,
      updatedAt: 3000,
      fieldClock: {
        handwrittenMd: formatHlc(3000, 0, 'dev-b'),
        aiSummaryMd: formatHlc(3000, 0, 'dev-b'),
        displayMode: formatHlc(3000, 0, 'dev-b'),
        deletedAt: formatHlc(3000, 0, 'dev-b'),
      },
    });

    const baselineNoteHashes = new Map([['example.org/p3-bug', hashNoteContent('Browser A independent note')]]);
    const snapA: BoardSyncSnapshot = { projects: [], items: [itemA], notes: [noteA], purges: [] };
    const snapB: BoardSyncSnapshot = { projects: [], items: [itemB], notes: [noteB], purges: [] };

    const merged = mergeBoardSnapshots(snapA, snapB, { now: 5000, baselineNoteHashes });
    expect(merged.stats.notesConflicted).toBe(1);
    expect(merged.snapshot.notes[0]?.handwrittenMd).toBe('Browser B independent note');
    expect(merged.snapshot.notes[0]?.conflictCopyMd).toBe('Browser A independent note');
  });

  it('4. mergeBoardSnapshots is strictly commutative on tied clocks for coverItemIds, aiSuggestion, conflictCopyMd, and baseVersion', () => {
    const pA = makeProject({ id: 'p1', name: 'Board', coverItemIds: ['a', 'b'] });
    const pB = makeProject({ id: 'p1', name: 'Board', coverItemIds: ['c', 'd'] });
    const iA = makeItem({
      id: 'i1', url: sampleMeta.url, canonicalKey: 'example.org/p3-bug',
      aiSuggestion: { summary: 'Alpha suggestion' },
    });
    const iB = makeItem({
      id: 'i1', url: sampleMeta.url, canonicalKey: 'example.org/p3-bug',
      aiSuggestion: { summary: 'Beta suggestion' },
    });
    const nA = makeNote({
      id: 'n1', itemId: 'i1', handwrittenMd: 'Same',
      conflictCopyMd: 'Conflict A', baseVersion: 'v1',
    });
    const nB = makeNote({
      id: 'n1', itemId: 'i1', handwrittenMd: 'Same',
      conflictCopyMd: 'Conflict B', baseVersion: 'v2',
    });

    const snapA: BoardSyncSnapshot = { projects: [pA], items: [iA], notes: [nA], purges: [] };
    const snapB: BoardSyncSnapshot = { projects: [pB], items: [iB], notes: [nB], purges: [] };

    const ab = mergeBoardSnapshots(snapA, snapB, { now: 1_700_000_010_000 });
    const ba = mergeBoardSnapshots(snapB, snapA, { now: 1_700_000_010_000 });
    expect(ab.snapshot).toEqual(ba.snapshot);
  });

  it('5. mergeBoardSnapshots obsidianNoteEdits does not resurrect soft-deleted note with unchanged Obsidian text', () => {
    const item = makeItem({ id: 'i1', url: sampleMeta.url, canonicalKey: 'example.org/p3-bug' });
    const baseText = 'Old exported note';
    const deletedNote = makeNote({
      id: 'n1',
      itemId: 'i1',
      handwrittenMd: baseText,
      deletedAt: 1_700_000_005_000,
      updatedAt: 1_700_000_005_000,
      lastExportedNoteHash: hashNoteContent(baseText),
    });

    const snap: BoardSyncSnapshot = { projects: [], items: [item], notes: [deletedNote], purges: [] };
    const merged = mergeBoardSnapshots(snap, { projects: [], items: [], notes: [], purges: [] }, {
      now: 1_700_000_010_000,
      obsidianNoteEdits: [{
        itemId: 'i1',
        handwrittenMd: baseText,
        editedAt: 1_700_000_002_000,
      }],
    });

    expect(merged.snapshot.notes[0]?.deletedAt).toBe(1_700_000_005_000);
    expect(merged.snapshot.notes[0]?.conflictCopyMd).toBeNull();
    expect(merged.stats.notesConflicted).toBe(0);
  });

  it('6. re-saving a URL within the same millisecond after permanent delete survives mergeBoardSnapshots', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_750_000_000_000);

    const first = await savePage(sampleMeta);
    await trashSavedPage(first.id);
    await permanentlyDeleteSavedPage(first.id);
    const resaved = await savePage(sampleMeta);

    const snapshot = await getBoardSyncSnapshot(1_750_000_000_000);
    const merged = mergeBoardSnapshots(snapshot, { projects: [], items: [], notes: [], purges: [] }, {
      now: 1_750_000_000_000,
    });

    expect(merged.snapshot.items.map(i => i.id)).toEqual([resaved.id]);
  });

  it('7. concurrent first-time getDeviceId calls converge to a single device ID', async () => {
    const ids = await Promise.all([getDeviceId(), getDeviceId(), getDeviceId()]);
    expect(new Set(ids).size).toBe(1);
    expect(await getDeviceId()).toBe(ids[0]);
  });

  it('8. getSettings handles navigator without language and validates corrupted read cleanup preferences', async () => {
    vi.stubGlobal('navigator', {});
    const initial = await getSettings();
    expect(initial.language).toBe('en');

    await db.settings.put({
      ...initial,
      readCleanDays: 999 as 90,
      readCleanupMode: 'bogus' as 'manual',
    });
    const recovered = await getSettings();
    expect(recovered.readCleanDays).toBe(90);
    expect(recovered.readCleanupMode).toBe('manual');
  });

  it('9. removeItemNoteAnchor does not emit library mutation when blockId is absent', async () => {
    const { item } = await savePageWithNote(sampleMeta, { handwrittenMd: 'hello', displayMode: 'text' });
    await appendItemNoteAnchor(item.id, sampleAnchor('B1'));

    const listener = vi.fn();
    const unsubscribe = onLibraryMutated(listener);
    try {
      await removeItemNoteAnchor(item.id, 'B_MISSING');
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it('10. fillMissingCover notifies library mutation listeners when cover is backfilled', async () => {
    const item = await savePage(sampleMeta);
    const listener = vi.fn();
    const unsubscribe = onLibraryMutated(listener);
    try {
      await fillMissingCover(item.url, 'https://example.org/cover.jpg');
      expect((await db.items.get(item.id))?.coverUrl).toBe('https://example.org/cover.jpg');
      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith('local');
    } finally {
      unsubscribe();
    }
  });

  it('11. appendItemNoteAnchor and saveItemNote clear stale fields of a soft-deleted note and refresh sourceUrl', async () => {
    const { item, note } = await savePageWithNote(sampleMeta, { handwrittenMd: 'Deleted draft', displayMode: 'rich' });
    await appendItemNoteAnchor(item.id, sampleAnchor('B1'));
    await db.notes.update(note.id, {
      deletedAt: Date.now(),
      aiSummaryMd: 'Old AI summary',
      conflictCopyMd: 'Old conflict',
    });
    await db.items.update(item.id, { url: 'https://example.org/p3-bug?v=2' });

    const recreated = await appendItemNoteAnchor(item.id, sampleAnchor('B2'));
    expect(recreated.handwrittenMd).toBe('');
    expect(recreated.aiSummaryMd).toBe('');
    expect(recreated.conflictCopyMd).toBeNull();
    expect(recreated.sourceUrl).toBe('https://example.org/p3-bug?v=2');
    expect(recreated.anchors.map(a => a.blockId)).toEqual(['B2']);

    await db.notes.update(recreated.id, { deletedAt: Date.now() });
    const saved = await saveItemNote(item.id, { handwrittenMd: 'Fresh note', displayMode: 'text' });
    expect(saved.anchors).toEqual([]);
    expect(saved.handwrittenMd).toBe('Fresh note');
    expect((await getItemNote(item.id))?.anchors).toEqual([]);
  });

  it('12. archiveSavedPages skips no-op items without resetting archivedAt or emitting mutation', async () => {
    const item = await savePage(sampleMeta);
    await archiveSavedPages([item.id], true);
    const originalArchivedAt = (await db.items.get(item.id))?.archivedAt;
    expect(originalArchivedAt).not.toBeNull();

    const listener = vi.fn();
    const unsubscribe = onLibraryMutated(listener);
    try {
      await archiveSavedPages([item.id], true);
      expect((await db.items.get(item.id))?.archivedAt).toBe(originalArchivedAt);
      expect(listener).not.toHaveBeenCalled();

      await archiveSavedPages([item.id], false);
      expect(listener).toHaveBeenCalledTimes(1);
      await archiveSavedPages([item.id], false);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
  });
});
