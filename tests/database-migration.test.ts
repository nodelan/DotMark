import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it } from 'vitest';
import { DotMarkDatabase } from '../src/core/db/database';
import type { BookmarkMap, Item, LocalHandle, Note, Project, Settings } from '../src/core/db/types';

class LegacyV1Database extends Dexie {
  constructor(name: string) {
    super(name);
    this.version(1).stores({
      projects: 'id, sortOrder, updatedAt, deletedAt, archivedAt',
      items: 'id, &canonicalKey, projectId, readState, savedAt, updatedAt, deletedAt, archivedAt, *tags',
      notes: 'id, &itemId, updatedAt, deletedAt',
      settings: 'id',
      bookmarkMap: '[profileKey+chromeBookmarkId], itemId, targetFolderId, updatedAt',
      localSecrets: 'id',
      localHandles: 'id',
      outbox: 'id, changedAt',
      diagnostics: '++id, at',
    });
  }
}

const createdDbNames: string[] = [];

function isolatedDbName(): string {
  const name = `dotmark-migration-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  createdDbNames.push(name);
  return name;
}

afterEach(async () => {
  while (createdDbNames.length > 0) {
    const name = createdDbNames.pop()!;
    await Dexie.delete(name);
  }
});

describe('DotMarkDatabase v1 -> v2 migration', () => {
  it('drops the dead *tags index on items while preserving all v1 records intact', async () => {
    const dbName = isolatedDbName();
    const now = 1_765_000_000_000;

    const project: Project = {
      id: 'proj-1',
      name: 'Research',
      description: 'Investigations',
      icon: 'folder',
      pinned: true,
      sortOrder: 0,
      coverItemIds: ['item-1'],
      archivedAt: null,
      visibility: 'private',
      createdAt: now - 10_000,
      updatedAt: now - 5_000,
      deletedAt: null,
      fieldClock: { name: '1765000000000:0000:dev-1' },
    };

    const legacyItem = {
      id: 'item-1',
      entryType: 'webpage' as const,
      url: 'https://example.org/article',
      canonicalKey: 'https://example.org/article',
      title: 'Example Article',
      summary: 'A concise summary',
      siteName: 'example.org',
      coverUrl: 'https://example.org/cover.png',
      faviconUrl: 'https://example.org/favicon.ico',
      titleEdited: false,
      summaryEdited: false,
      coverEdited: false,
      projectId: 'proj-1',
      inDashboard: true,
      readState: 'reading' as const,
      readAt: null,
      scrollY: 420,
      sortOrder: 1,
      savedAt: now - 8_000,
      archivedAt: null,
      aiSuggestion: null,
      createdAt: now - 8_000,
      updatedAt: now - 4_000,
      deletedAt: null,
      tags: ['legacy-tag', 'research'],
    };

    const note: Note = {
      id: 'note-1',
      itemId: 'item-1',
      sourceUrl: 'https://example.org/article',
      handwrittenMd: '## Key Takeaway\n\nPreserved across v2 upgrade.',
      aiSummaryMd: '',
      displayMode: 'text',
      anchors: [],
      createdAt: now - 7_000,
      updatedAt: now - 3_000,
      deletedAt: null,
    };

    const settings: Settings = {
      id: 'preferences',
      language: 'en',
      theme: 'dark',
      defaultSort: 'custom',
      askFolderOnSingle: false,
      askFolderOnBatch: true,
      autoMarkReading: true,
      trashCleanDays: 30,
      readCleanupMode: 'manual',
      readCleanDays: 90,
      aiFeatures: {
        autoClassify: 'manual',
        summary: false,
        noteGen: false,
        organizeBookmarks: false,
        organizeBoard: false,
      },
      updatedAt: now - 2_000,
    };

    const bookmarkMap: BookmarkMap = {
      profileKey: 'default',
      itemId: 'item-1',
      chromeBookmarkId: 'bm-42',
      targetFolderId: '1',
      lastSyncedHash: 'hash-abc',
      updatedAt: now - 1_000,
    };

    const localHandle: LocalHandle = {
      id: 'obsidian-subdir',
      value: 'DotMark',
    };

    // 1. Seed v1 database with legacy *tags index
    const v1 = new LegacyV1Database(dbName);
    await v1.open();
    expect(v1.verno).toBe(1);
    expect(v1.table('items').schema.indexes.map(index => index.name)).toContain('tags');

    await v1.table('projects').put(project);
    await v1.table('items').put(legacyItem);
    await v1.table('notes').put(note);
    await v1.table('settings').put(settings);
    await v1.table('bookmarkMap').put(bookmarkMap);
    await v1.table('localHandles').put(localHandle);
    v1.close();

    // 2. Reopen with v2 DotMarkDatabase and verify schema + data preservation
    const v2 = new DotMarkDatabase(dbName);
    try {
      await v2.open();
      expect(v2.verno).toBe(2);

      const itemIndexes = v2.items.schema.indexes.map(index => index.name);
      expect(itemIndexes).not.toContain('tags');
      expect(itemIndexes).toEqual([
        'canonicalKey',
        'projectId',
        'readState',
        'savedAt',
        'updatedAt',
        'deletedAt',
        'archivedAt',
      ]);

      expect(await v2.projects.toArray()).toEqual([project]);
      const migratedItems = await v2.items.toArray();
      expect(migratedItems).toHaveLength(1);
      expect(migratedItems[0]).toEqual(legacyItem as Item & { tags: string[] });
      expect(await v2.items.where('canonicalKey').equals(legacyItem.canonicalKey).first()).toEqual(legacyItem);
      expect(await v2.items.where('projectId').equals('proj-1').count()).toBe(1);

      expect(await v2.notes.toArray()).toEqual([note]);
      expect(await v2.settings.toArray()).toEqual([settings]);
      expect(await v2.bookmarkMap.toArray()).toEqual([bookmarkMap]);
      expect(await v2.localHandles.toArray()).toEqual([localHandle]);
    } finally {
      v2.close();
    }
  });
});
