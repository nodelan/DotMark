import Dexie, { type EntityTable, type Table } from 'dexie';
import type {
  BookmarkMap, Diagnostic, Item, LocalHandle, LocalSecret, Note, OutboxRecord, Project, Settings,
} from './types';

export class DotMarkDatabase extends Dexie {
  projects!: EntityTable<Project, 'id'>;
  items!: EntityTable<Item, 'id'>;
  notes!: EntityTable<Note, 'id'>;
  settings!: EntityTable<Settings, 'id'>;
  bookmarkMap!: Table<BookmarkMap, [string, string]>;
  localSecrets!: EntityTable<LocalSecret, 'id'>;
  localHandles!: EntityTable<LocalHandle, 'id'>;
  outbox!: EntityTable<OutboxRecord, 'id'>;
  diagnostics!: EntityTable<Diagnostic, 'id'>;

  constructor(name = 'dotmark') {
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
    this.version(2).stores({
      items: 'id, &canonicalKey, projectId, readState, savedAt, updatedAt, deletedAt, archivedAt',
    });
  }
}

export const db = new DotMarkDatabase();
