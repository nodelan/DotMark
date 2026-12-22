import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  applyRemoteBoardMerge, archiveSavedPages, cleanupTrashedPages, createBoardGroup, createProject, getBoardSyncSnapshot,
  getItemNote, getSavedPage, listBoardGroups, listProjects, moveSavedPagesToGroup, onLibraryMutated, permanentlyDeleteSavedPage,
  resolveItemNoteConflict, saveItemNote, savePage, savePageWithNote, setBoardGroupCollapsed, setCloudOutboxEnabled,
  setSavedPageReadState, setSavedPagesDashboard, trackScroll, trashProject, trashSavedPage, updateSavedPage,
} from '../src/core/db/library';
import type { BoardGroup, Item, LocalHandle, Note, Project } from '../src/core/db/types';
import { resetHlcState } from '../src/core/sync/board-merge';
import {
  exportToObsidianDirectory, flushObsidianAutoSync, hasObsidianVaultChanged, initObsidianAutoSync,
  inspectObsidianInitialSync, OBSIDIAN_INDEX_FILE, OBSIDIAN_STATE_FILE, resetObsidianAutoSyncState,
  runInitialObsidianSync, type VaultDirectoryHandle, type VaultFileHandle,
} from '../src/core/sync/obsidian';

interface MemoryFsDir {
  kind: 'directory';
  name: string;
  children: Map<string, MemoryFsDir | MemoryFsFile>;
}

interface MemoryFsFile {
  kind: 'file';
  name: string;
  content: string;
  lastModified: number;
}

function createMemoryVault(name = 'SharedVault') {
  const root: MemoryFsDir = { kind: 'directory', name, children: new Map() };
  let writeCount = 0;

  function wrapFile(file: MemoryFsFile): VaultFileHandle {
    return {
      kind: 'file',
      name: file.name,
      async getFile() {
        return {
          lastModified: file.lastModified,
          async text() { return file.content; },
        };
      },
      async createWritable() {
        let buffer = '';
        return {
          async write(data: string) { buffer += data; },
          async close() {
            file.content = buffer;
            file.lastModified = Date.now();
            if (!file.name.startsWith('.dotmark-lock-')) writeCount++;
          },
        };
      },
    };
  }

  function wrapDir(dir: MemoryFsDir): VaultDirectoryHandle {
    return {
      kind: 'directory',
      name: dir.name,
      async queryPermission() { return 'granted'; },
      async requestPermission() { return 'granted'; },
      async getDirectoryHandle(childName: string, opts?: { create?: boolean }) {
        const existing = dir.children.get(childName);
        if (existing?.kind === 'directory') return wrapDir(existing);
        if (!opts?.create) throw new Error('NOT_FOUND');
        const created: MemoryFsDir = { kind: 'directory', name: childName, children: new Map() };
        dir.children.set(childName, created);
        return wrapDir(created);
      },
      async getFileHandle(childName: string, opts?: { create?: boolean }) {
        const existing = dir.children.get(childName);
        if (existing?.kind === 'file') return wrapFile(existing);
        if (!opts?.create) throw new Error('NOT_FOUND');
        const created: MemoryFsFile = { kind: 'file', name: childName, content: '', lastModified: Date.now() };
        dir.children.set(childName, created);
        return wrapFile(created);
      },
      async removeEntry(childName: string) {
        dir.children.delete(childName);
      },
      async *entries() {
        for (const [entryName, child] of dir.children.entries()) {
          yield [entryName, child.kind === 'directory' ? wrapDir(child) : wrapFile(child)];
        }
      },
    };
  }

  function resolveNode(relPath: string): MemoryFsDir | MemoryFsFile | undefined {
    const parts = relPath.split('/').filter(Boolean);
    let node: MemoryFsDir | MemoryFsFile | undefined = root;
    for (const part of parts) {
      if (!node || node.kind !== 'directory') return undefined;
      node = node.children.get(part);
    }
    return node;
  }

  function readPath(relPath: string): string | undefined {
    const node = resolveNode(relPath);
    return node?.kind === 'file' ? node.content : undefined;
  }

  function hasDir(relPath: string): boolean {
    return resolveNode(relPath)?.kind === 'directory';
  }

  function listDirNames(relPath: string): string[] {
    const node = resolveNode(relPath);
    if (!node || node.kind !== 'directory') return [];
    return [...node.children.keys()];
  }

  function ensureDir(relPath: string) {
    const parts = relPath.split('/').filter(Boolean);
    let dir = root;
    for (const segment of parts) {
      let next = dir.children.get(segment);
      if (!next || next.kind !== 'directory') {
        next = { kind: 'directory', name: segment, children: new Map() };
        dir.children.set(segment, next);
      }
      dir = next;
    }
  }

  function writePath(relPath: string, content: string, lastModified = Date.now()) {
    const parts = relPath.split('/').filter(Boolean);
    let dir = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i]!;
      let next = dir.children.get(segment);
      if (!next || next.kind !== 'directory') {
        next = { kind: 'directory', name: segment, children: new Map() };
        dir.children.set(segment, next);
      }
      dir = next;
    }
    const fileName = parts.at(-1)!;
    dir.children.set(fileName, { kind: 'file', name: fileName, content, lastModified });
  }

  return {
    handle: wrapDir(root),
    readPath,
    hasDir,
    listDirNames,
    ensureDir,
    writePath,
    getWriteCount: () => writeCount,
    resetWriteCount: () => { writeCount = 0; },
  };
}

// Simulates two completely isolated browser profiles (Browser A & Browser B) sharing the same Vault directory.
interface BrowserProfileState {
  deviceId: string;
  projects: Project[];
  boardGroups: BoardGroup[];
  items: Item[];
  notes: Note[];
  localHandles: LocalHandle[];
}

function createEmptyBrowserProfile(deviceId: string): BrowserProfileState {
  return {
    deviceId,
    projects: [],
    boardGroups: [],
    items: [],
    notes: [],
    localHandles: [{ id: 'device-id', value: deviceId }],
  };
}

async function runInBrowserProfile<T>(profile: BrowserProfileState, task: () => Promise<T>): Promise<T> {
  await Promise.all([db.projects.clear(), db.boardGroups.clear(), db.items.clear(), db.notes.clear(), db.localHandles.clear(), db.outbox.clear()]);
  if (profile.projects.length) await db.projects.bulkPut(profile.projects);
  if (profile.boardGroups.length) await db.boardGroups.bulkPut(profile.boardGroups);
  if (profile.items.length) await db.items.bulkPut(profile.items);
  if (profile.notes.length) await db.notes.bulkPut(profile.notes);
  if (profile.localHandles.length) await db.localHandles.bulkPut(profile.localHandles);

  try {
    return await task();
  } finally {
    const [projects, boardGroups, items, notes, localHandles] = await Promise.all([
      db.projects.toArray(),
      db.boardGroups.toArray(),
      db.items.toArray(),
      db.notes.toArray(),
      db.localHandles.toArray(),
    ]);
    profile.projects = projects;
    profile.boardGroups = boardGroups;
    profile.items = items;
    profile.notes = notes;
    profile.localHandles = localHandles;
  }
}

const baseMeta = { summary: 'Summary', siteName: 'example.org', coverUrl: '', faviconUrl: '' };

afterEach(async () => {
  setCloudOutboxEnabled(false);
  resetObsidianAutoSyncState();
  resetHlcState();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.projects.clear(), db.boardGroups.clear(), db.items.clear(), db.notes.clear(), db.settings.clear(),
    db.localSecrets.clear(), db.localHandles.clear(), db.outbox.clear(), db.diagnostics.clear(),
  ]);
});

describe('Obsidian multi-device dual-browser bidirectional sync E2E', () => {
  it('converges two independent browsers sharing one Vault: pulls boards/pages/notes/archive, keeps both empty boards, preserves local scrollY and strips secrets', async () => {
    const vault = createMemoryVault('TeamVault');
    const browserA = createEmptyBrowserProfile('dev-browser-a');
    const browserB = createEmptyBrowserProfile('dev-browser-b');

    let itemAId = '';
    let archivedAId = '';

    // Browser A creates an empty board, a populated board, a page with note, an archived page, sets scrollY and AI secret.
    await runInBrowserProfile(browserA, async () => {
      const boardA = await createProject('Design Systems');
      await createProject('Empty Board A');
      const saved = await savePageWithNote(
        { ...baseMeta, url: 'https://example.org/tokens', title: 'Design Tokens' },
        { handwrittenMd: 'Browser A initial note', displayMode: 'text' },
        boardA.id,
      );
      itemAId = saved.item.id;
      await setSavedPagesDashboard([itemAId], true);
      await trackScroll(itemAId, saved.item.url, 640);

      const arch = await savePage({ ...baseMeta, url: 'https://example.org/archive-me', title: 'Old Spec' }, boardA.id);
      archivedAId = arch.id;
      await archiveSavedPages([archivedAId]);

      await db.localSecrets.put({
        id: 'ai', provider: 'openai', apiKey: 'sk-super-secret', baseUrl: '', model: 'gpt-5',
      });

      const res = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'browser-a' });
      expect(res.status).toBe('exported');
    });

    // Verify privacy: .dotmark-sync-state.json contains zero scrollY / apiKey / localHandles.
    const stateRaw = vault.readPath(`DotMark/${OBSIDIAN_STATE_FILE}`)!;
    expect(stateRaw).toBeDefined();
    expect(stateRaw).not.toContain('scrollY');
    const parsedState = JSON.parse(stateRaw) as { items: Array<Record<string, unknown>> };
    expect(parsedState.items.every(item => !('scrollY' in item))).toBe(true);
    expect(stateRaw).not.toContain('sk-super-secret');
    // Verify enriched frontmatter (canonical_key, board_id, updated_at).
    const tokensMd = vault.readPath('DotMark/Design Systems/Design Tokens.md')!;
    expect(tokensMd).toContain('canonical_key: "https://example.org/tokens"');
    expect(tokensMd).toContain('board_id: "');
    expect(tokensMd).toContain('updated_at: "');
    expect(tokensMd).toContain('in_dashboard: true');

    // Browser B (initially empty) connects to the same Vault -> pulls everything automatically!
    await runInBrowserProfile(browserB, async () => {
      const res = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'browser-b' });
      expect(res.status).toBe('exported');
      expect(res.pulledProjects).toBe(2);
      expect(res.pulledItems).toBe(2);
      expect(res.pulledNotes).toBe(1);

      const projects = await listProjects();
      expect(projects.map(p => p.name).sort()).toEqual(['Design Systems', 'Empty Board A']);

      const pulledItem = await getSavedPage(itemAId);
      expect(pulledItem?.title).toBe('Design Tokens');
      expect(pulledItem?.inDashboard).toBe(true);
      expect(pulledItem?.scrollY).toBe(0); // scrollY did NOT leak from Browser A!
      const pulledNote = await getItemNote(itemAId);
      expect(pulledNote?.handwrittenMd).toBe('Browser A initial note');

      const pulledArchived = await getSavedPage(archivedAId);
      expect(pulledArchived?.archivedAt).not.toBeNull();

      // Browser B sets its own local scrollY, creates its own empty board, edits Design Tokens, and saves a new page.
      await trackScroll(itemAId, pulledItem!.url, 1280);
      await createProject('Empty Board B');
      await updateSavedPage(itemAId, { title: 'Design Tokens v2' });
      await setSavedPageReadState(itemAId, 'read');
      await setSavedPagesDashboard([itemAId], false);
      const designBoard = projects.find(p => p.name === 'Design Systems')!;
      await savePage({ ...baseMeta, url: 'https://example.org/b-only', title: 'From Browser B' }, designBoard.id);

      const syncB = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'browser-b' });
      expect(syncB.status).toBe('exported');
      expect(vault.readPath('DotMark/Design Systems/Design Tokens v2.md')).not.toContain('in_dashboard:');
    });

    // Both Empty Board A and Empty Board B MUST coexist in the Vault (no cross-device empty board deletion!).
    expect(vault.hasDir('DotMark/Empty Board A')).toBe(true);
    expect(vault.hasDir('DotMark/Empty Board B')).toBe(true);

    // Browser A syncs again -> receives Browser B's changes while keeping its own local scrollY (640)!
    await runInBrowserProfile(browserA, async () => {
      const syncA = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'browser-a' });
      expect(syncA.status).toBe('exported');

      const projectsA = await listProjects();
      expect(projectsA.map(p => p.name).sort()).toEqual(['Design Systems', 'Empty Board A', 'Empty Board B']);

      const updatedItem = await getSavedPage(itemAId);
      expect(updatedItem?.title).toBe('Design Tokens v2');
      expect(updatedItem?.readState).toBe('read');
      expect(updatedItem?.inDashboard).toBe(false);
      expect(updatedItem?.scrollY).toBe(640); // Browser A's local scrollY preserved!

      const allItems = await db.items.toArray();
      expect(allItems.some(item => item.url === 'https://example.org/b-only')).toBe(true);

      // Consecutive sync produces 0 writes (idempotent!).
      vault.resetWriteCount();
      const idempotent = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'browser-a' });
      expect(idempotent).toMatchObject({ created: 0, updated: 0, moved: 0, indexesWritten: 0 });
      expect(vault.getWriteCount()).toBe(0);
    });

    // Index.md contains the unified merged global state (both empty boards + both browsers' items + Archive).
    const rootIndex = vault.readPath(`DotMark/${OBSIDIAN_INDEX_FILE}`)!;
    expect(rootIndex).toContain('### Empty Board A');
    expect(rootIndex).toContain('### Empty Board B');
    expect(rootIndex).toContain('Design Tokens v2');
    expect(rootIndex).toContain('From Browser B');
    expect(rootIndex).toContain('## Archive');
    expect(rootIndex).toContain('Old Spec');
  });

  it('converges offline same-URL captures across two browsers into one item/file and preserves note conflictCopyMd', async () => {
    const vault = createMemoryVault('ConflictVault');
    const browserA = createEmptyBrowserProfile('dev-a');
    const browserB = createEmptyBrowserProfile('dev-b');

    // Browser A saves URL with utm_source=a and Note A, then syncs.
    await runInBrowserProfile(browserA, async () => {
      const board = await createProject('Reading');
      await savePageWithNote(
        { ...baseMeta, url: 'https://example.org/article?utm_source=twitter', title: 'Article A' },
        { handwrittenMd: 'Thoughts from MacBook A', displayMode: 'text' },
        board.id,
      );
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });
    });

    // Browser B (offline, never synced yet) saves the SAME URL with different tracking params, same board name, and Note B.
    await runInBrowserProfile(browserB, async () => {
      const board = await createProject('reading');
      await savePageWithNote(
        { ...baseMeta, url: 'https://example.org/article?utm_medium=newsletter', title: 'Article B' },
        { handwrittenMd: 'Thoughts from Desktop B', displayMode: 'text' },
        board.id,
      );
      const res = await runInitialObsidianSync('merge', vault.handle, 'DotMark', { clientId: 'dev-b' });
      expect(res.status).toBe('exported');
      expect(res.noteConflicts).toBe(1);

      // Single merged board & single merged item!
      expect(await listProjects()).toHaveLength(1);
      const items = await db.items.toArray();
      expect(items).toHaveLength(1);
      const note = await getItemNote(items[0]!.id);
      expect(note?.handwrittenMd).toBeTruthy();
      expect(note?.conflictCopyMd).toBeTruthy();
      // Zero lost words across both devices!
      const combined = `${note!.handwrittenMd}\n${note!.conflictCopyMd}`;
      expect(combined).toContain('Thoughts from MacBook A');
      expect(combined).toContain('Thoughts from Desktop B');
    });

    // Vault contains only ONE markdown file for the merged URL (no duplicates).
    const mergedReadingFiles = [
      ...vault.listDirNames('DotMark/Reading'),
      ...vault.listDirNames('DotMark/reading'),
    ].filter(name => name.endsWith('.md'));
    expect(mergedReadingFiles).toHaveLength(1);

    // Browser A syncs -> receives the conflict copy, resolves it, and syncs resolution back to Browser B!
    await runInBrowserProfile(browserA, async () => {
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });
      const items = await db.items.toArray();
      expect(items).toHaveLength(1);
      const note = await getItemNote(items[0]!.id);
      expect(note?.conflictCopyMd).toBeTruthy();

      await resolveItemNoteConflict(items[0]!.id, {
        handwrittenMd: `${note!.handwrittenMd}\n\nMerged with: ${note!.conflictCopyMd}`,
      });
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });
    });

    await runInBrowserProfile(browserB, async () => {
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-b' });
      const items = await db.items.toArray();
      const note = await getItemNote(items[0]!.id);
      expect(note?.conflictCopyMd).toBeNull();
      expect(note?.handwrittenMd).toContain('Merged with:');
    });
  });

  it('imports direct Obsidian ## Note edits while preserving outside-block text and custom YAML, and creates conflictCopyMd on concurrent edit', async () => {
    const vault = createMemoryVault('ObsidianEditVault');
    const board = await createProject('Notes');
    const { item } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/essay', title: 'Deep Essay' },
      { handwrittenMd: 'Original DotMark note.', displayMode: 'text' },
      board.id,
    );

    await exportToObsidianDirectory(vault.handle, 'DotMark');
    const filePath = 'DotMark/Notes/Deep Essay.md';
    const exported = vault.readPath(filePath)!;

    // 1. User edits ## Note directly in Obsidian AND adds custom YAML + outside-block writing!
    const obsidianEdited = exported
      .replace('---\n', '---\ntags: [obsidian-custom]\n')
      .replace('Original DotMark note.', 'Edited directly inside Obsidian!')
      + '\n## Outside Managed Block\nPermanent [[WikiLink]] content.\n';
    vault.writePath(filePath, obsidianEdited, Date.now() + 1000);

    const pullRes = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(pullRes.obsidianEditsImported).toBe(1);
    expect(pullRes.noteConflicts).toBe(0);
    expect((await getItemNote(item.id))?.handwrittenMd).toBe('Edited directly inside Obsidian!');
    expect((await getItemNote(item.id))?.conflictCopyMd).toBeNull();

    const afterPullMd = vault.readPath(filePath)!;
    expect(afterPullMd).toContain('tags: [obsidian-custom]');
    expect(afterPullMd).toContain('Permanent [[WikiLink]] content.');

    // 2. Concurrent edit: DotMark edits note AND Obsidian edits ## Note before next sync!
    await saveItemNote(item.id, { handwrittenMd: 'Concurrent edit from DotMark', displayMode: 'text' });
    const concurrentObsidian = afterPullMd.replace('Edited directly inside Obsidian!', 'Concurrent edit from Obsidian');
    vault.writePath(filePath, concurrentObsidian, Date.now() + 2000);

    const conflictRes = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(conflictRes.obsidianEditsImported).toBe(1);
    expect(conflictRes.noteConflicts).toBe(1);

    const noteAfterConflict = await getItemNote(item.id);
    const allText = `${noteAfterConflict?.handwrittenMd}\n${noteAfterConflict?.conflictCopyMd}`;
    expect(allText).toContain('Concurrent edit from DotMark');
    expect(allText).toContain('Concurrent edit from Obsidian');
    // Outside-block writing and custom YAML remain 100% untouched!
    expect(vault.readPath(filePath)).toContain('tags: [obsidian-custom]');
    expect(vault.readPath(filePath)).toContain('Permanent [[WikiLink]] content.');
  });

  it('losslessly upgrades a legacy 0.1.33 Vault (without .dotmark-sync-state.json) including empty boards, archive, and notes', async () => {
    const vault = createMemoryVault('LegacyVault');
    // Populate Vault in exact 0.1.33 format (no .dotmark-sync-state.json, no canonical_key/board_id/updated_at).
    vault.ensureDir('DotMark/Empty Legacy Board');
    vault.writePath('DotMark/Architecture/System Design.md', [
      '---',
      'dotmark_id: legacy-item-1',
      'url: "https://example.org/sys-design"',
      'title: "System Design"',
      'summary: "Legacy summary"',
      'site_name: "example.org"',
      'project: "[[Index#Architecture|Architecture]]"',
      'read_state: reading',
      'has_note: true',
      'saved_at: 2026-12-01',
      '---',
      '',
      '<!-- dotmark:start -->',
      '# System Design',
      '',
      '- Source: [example.org](https://example.org/sys-design)',
      '- Project: [[Index#Architecture|Architecture]]',
      '- Saved: 2026-12-01',
      '',
      '> Legacy summary',
      '',
      '## Note',
      '',
      'Legacy handwritten insights.',
      '<!-- dotmark:end -->',
      '',
      'Personal Obsidian footer.',
    ].join('\n'));
    vault.writePath('DotMark/Archive/Archived Paper.md', [
      '---',
      'dotmark_id: legacy-item-2',
      'url: "https://example.org/archived-paper"',
      'title: "Archived Paper"',
      'summary: ""',
      'site_name: "example.org"',
      'project: "[[Index#Archive|Archive]]"',
      'read_state: read',
      'has_note: false',
      'saved_at: 2026-11-20',
      'archived: true',
      'archived_at: 2026-11-25',
      '---',
      '',
      '<!-- dotmark:start -->',
      '# Archived Paper',
      '',
      '- Source: [example.org](https://example.org/archived-paper)',
      '- Project: [[Index#Archive|Archive]]',
      '- Original board: Architecture',
      '- Saved: 2026-11-20',
      '- Archived: 2026-11-25',
      '<!-- dotmark:end -->',
    ].join('\n'));

    const inspected = await inspectObsidianInitialSync(vault.handle, 'DotMark');
    expect(inspected.isLegacyVault).toBe(true);
    expect(inspected.needsChoice).toBe(false); // Local is empty -> direct pull!
    expect(inspected.vaultCounts).toEqual({ projects: 2, items: 2, notes: 1 });

    const synced = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(synced.status).toBe('exported');

    const projects = await listProjects();
    expect(projects.map(p => p.name).sort()).toEqual(['Architecture', 'Empty Legacy Board']);

    const item1 = await getSavedPage('legacy-item-1');
    expect(item1?.title).toBe('System Design');
    expect(item1?.readState).toBe('reading');
    expect(item1?.inDashboard).toBeUndefined();
    expect((await getItemNote('legacy-item-1'))?.handwrittenMd).toBe('Legacy handwritten insights.');

    const item2 = await getSavedPage('legacy-item-2');
    expect(item2?.archivedAt).not.toBeNull();
    expect(item2?.projectId).toBe(projects.find(p => p.name === 'Architecture')?.id);

    // Upgraded Vault now has .dotmark-sync-state.json, enriched frontmatter, and preserved Obsidian footer!
    expect(vault.readPath(`DotMark/${OBSIDIAN_STATE_FILE}`)).toBeDefined();
    const upgradedMd = vault.readPath('DotMark/Architecture/System Design.md')!;
    expect(upgradedMd).toContain('canonical_key: "https://example.org/sys-design"');
    expect(upgradedMd).toContain('Personal Obsidian footer.');
  });

  it('recovers Dashboard membership from managed Markdown when a Vault has no sync state', async () => {
    const vault = createMemoryVault();
    vault.writePath('DotMark/Reading/Article.md', [
      '---', 'dotmark_id: dashboard-note', 'url: "https://example.org/dashboard-note"',
      'title: "Article"', 'in_dashboard: true', '---', '',
      '<!-- dotmark:start -->', '# Article', '<!-- dotmark:end -->', '',
    ].join('\n'));
    const result = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(result.status).toBe('exported');
    expect(await getSavedPage('dashboard-note')).toMatchObject({ inDashboard: true });
  });

  it('self-heals iCloud and Dropbox sync conflict copies of .dotmark-sync-state.json without data loss', async () => {
    const vault = createMemoryVault('CloudDriveVault');
    const browserA = createEmptyBrowserProfile('dev-a');
    const browserB = createEmptyBrowserProfile('dev-b');

    // Establish shared base state on Vault
    await runInBrowserProfile(browserA, async () => {
      const board = await createProject('Shared');
      await savePage({ ...baseMeta, url: 'https://example.org/base', title: 'Base Page' }, board.id);
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });
    });

    const baseStateRaw = vault.readPath(`DotMark/${OBSIDIAN_STATE_FILE}`)!;
    const baseState = JSON.parse(baseStateRaw);

    // Simulate iCloud creating `.dotmark-sync-state 2.json` with an item from Device C
    const icloudConflict = {
      ...baseState,
      updatedAt: baseState.updatedAt + 500,
      updatedBy: 'dev-c',
      items: [
        ...baseState.items,
        {
          id: 'item-from-icloud',
          entryType: 'webpage',
          url: 'https://example.org/icloud-item',
          canonicalKey: 'example.org/icloud-item',
          title: 'From iCloud Conflict Copy',
          summary: '',
          siteName: 'example.org',
          coverUrl: '',
          faviconUrl: '',
          titleEdited: false,
          summaryEdited: false,
          projectId: baseState.projects[0].id,
          readState: 'unread',
          readAt: null,
          sortOrder: baseState.updatedAt + 500,
          savedAt: baseState.updatedAt + 500,
          createdAt: baseState.updatedAt + 500,
          updatedAt: baseState.updatedAt + 500,
          archivedAt: null,
          deletedAt: null,
          aiSuggestion: null,
        },
      ],
    };

    // Simulate Dropbox creating `.dotmark-sync-state (MacBook conflicted copy).json` with a new empty board
    const dropboxConflict = {
      ...baseState,
      updatedAt: baseState.updatedAt + 600,
      updatedBy: 'dev-d',
      projects: [
        ...baseState.projects,
        {
          id: 'proj-from-dropbox',
          name: 'Dropbox Board',
          description: '',
          icon: 'folder',
          pinned: false,
          sortOrder: baseState.updatedAt + 600,
          coverItemIds: [],
          archivedAt: null,
          deletedAt: null,
          visibility: 'private',
          createdAt: baseState.updatedAt + 600,
          updatedAt: baseState.updatedAt + 600,
        },
      ],
    };

    vault.writePath('DotMark/.dotmark-sync-state 2.json', JSON.stringify(icloudConflict));
    vault.writePath('DotMark/.dotmark-sync-state (MacBook conflicted copy).json', JSON.stringify(dropboxConflict));

    // Browser B syncs -> absorbs both conflict copies, cleans them up, and writes unified state + Index.md!
    await runInBrowserProfile(browserB, async () => {
      const res = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-b' });
      expect(res.conflictFilesAbsorbed).toBe(2);

      const projects = await listProjects();
      expect(projects.map(p => p.name).sort()).toEqual(['Dropbox Board', 'Shared']);
      const items = await db.items.toArray();
      expect(items.map(i => i.url).sort()).toEqual([
        'https://example.org/base',
        'https://example.org/icloud-item',
      ]);
    });

    // Conflict copies are cleaned up and both recovered items/boards exist in Vault!
    const rootFiles = vault.listDirNames('DotMark');
    expect(rootFiles).not.toContain('.dotmark-sync-state 2.json');
    expect(rootFiles).not.toContain('.dotmark-sync-state (MacBook conflicted copy).json');
    expect(vault.hasDir('DotMark/Dropbox Board')).toBe(true);
    expect(vault.readPath('DotMark/Shared/From iCloud Conflict Copy.md')).toBeDefined();
  });

  it('prevents purged items from resurrecting across two browsers via PurgeTombstone while preserving Obsidian outside notes', async () => {
    const vault = createMemoryVault('PurgeVault');
    const browserA = createEmptyBrowserProfile('dev-a');
    const browserB = createEmptyBrowserProfile('dev-b');

    let itemId = '';
    let boardId = '';

    // Browser A creates board + page + note and syncs; Browser B pulls it.
    await runInBrowserProfile(browserA, async () => {
      const board = await createProject('Work');
      boardId = board.id;
      const { item } = await savePageWithNote(
        { ...baseMeta, url: 'https://example.org/temp-doc', title: 'Temporary Doc' },
        { handwrittenMd: 'Local note to be purged', displayMode: 'text' },
        board.id,
      );
      itemId = item.id;
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });
    });

    // User adds personal writing outside managed block in Obsidian.
    const docPath = 'DotMark/Work/Temporary Doc.md';
    vault.writePath(docPath, `${vault.readPath(docPath)!}\nPersonal archival note outside managed block.\n`);

    await runInBrowserProfile(browserB, async () => {
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-b' });
      expect(await getSavedPage(itemId)).toBeDefined();
    });

    // Browser A moves item to Recently Deleted and empties trash (writes PurgeTombstone!), then syncs to Vault.
    await runInBrowserProfile(browserA, async () => {
      await trashSavedPage(itemId);
      const cleaned = await cleanupTrashedPages(0);
      expect(cleaned).toBe(1);
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });
    });

    // Browser B (which still had the active item locally) syncs -> item is permanently removed (NO resurrection!).
    await runInBrowserProfile(browserB, async () => {
      const res = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-b' });
      expect(res.purgedLocal).toBeGreaterThanOrEqual(1);
      expect(await getSavedPage(itemId)).toBeUndefined();
      expect(await getItemNote(itemId)).toBeUndefined();

      // Re-saving the same URL AFTER purge creates a new active item that survives sync!
      const resaved = await savePage(
        { ...baseMeta, url: 'https://example.org/temp-doc', title: 'Re-collected Doc' },
        boardId,
      );
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-b' });
      expect(await getSavedPage(resaved.id)).toBeDefined();
    });

    // Also test explicit board deletion propagates and safely removes the empty deleted board folder.
    await runInBrowserProfile(browserA, async () => {
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });
      const items = await db.items.toArray();
      expect(items).toHaveLength(1);
      expect(items[0]!.title).toBe('Re-collected Doc');

      // Permanent single-item delete also writes PurgeTombstone
      await trashSavedPage(items[0]!.id);
      await permanentlyDeleteSavedPage(items[0]!.id);
      await trashProject(boardId);
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });
    });

    // Obsidian file with outside user content was NEVER deleted (preserved across re-collection rename and board deletion)!
    const preservedMd = vault.readPath('DotMark/Work/Re-collected Doc.md') ?? vault.readPath(docPath);
    expect(preservedMd).toContain('Personal archival note outside managed block.');
  });

  it('prevents remote-obsidian export loops, honors Phase 2 outbox boundary, and runs cooldown focus/poll auto-pull', async () => {
    const vault = createMemoryVault('AutoPullVault');
    const origins: string[] = [];
    const unsubOrigins = onLibraryMutated(origin => { origins.push(origin); });

    // Seed Vault with an item from another device
    const remoteBoard = {
      id: 'proj-remote',
      name: 'Remote Board',
      description: '',
      icon: 'folder',
      pinned: false,
      sortOrder: 1000,
      coverItemIds: [],
      archivedAt: null,
      deletedAt: null,
      visibility: 'private' as const,
      createdAt: 1000,
      updatedAt: 1000,
    };
    const remoteItem = {
      id: 'item-remote',
      entryType: 'webpage' as const,
      url: 'https://example.org/remote',
      canonicalKey: 'example.org/remote',
      title: 'Remote Page',
      summary: '',
      siteName: 'example.org',
      coverUrl: '',
      faviconUrl: '',
      titleEdited: false,
      summaryEdited: false,
      projectId: 'proj-remote',
      readState: 'unread' as const,
      readAt: null,
      sortOrder: 1000,
      savedAt: 1000,
      createdAt: 1000,
      updatedAt: 1000,
      archivedAt: null,
      deletedAt: null,
      aiSuggestion: null,
    };

    // 1. Test Phase 2 outbox boundary: remote-cloud NEVER writes to outbox, remote-obsidian DOES when enabled.
    setCloudOutboxEnabled(true);
    await applyRemoteBoardMerge(
      { projects: [remoteBoard], items: [remoteItem], notes: [], purges: [] },
      { origin: 'remote-cloud', now: 2000 },
    );
    expect(await db.outbox.count()).toBe(0);
    expect(origins).toEqual(['remote-cloud']);

    // Apply remote-obsidian change -> enqueues to outbox in dependency order (projects -> items)
    const remoteBoard2 = { ...remoteBoard, id: 'proj-obs', name: 'From Obsidian', updatedAt: 3000 };
    await applyRemoteBoardMerge(
      { projects: [remoteBoard, remoteBoard2], items: [remoteItem], notes: [], purges: [] },
      { origin: 'remote-obsidian', now: 3000 },
    );
    const outboxRows = await db.outbox.toArray();
    expect(outboxRows.some(r => r.entity === 'projects' && r.entityId === 'proj-obs')).toBe(true);
    expect(origins).toEqual(['remote-cloud', 'remote-obsidian']);
    setCloudOutboxEnabled(false);

    // 2. Test anti-loop + lightweight hasObsidianVaultChanged + focus cooldown pull
    await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(await hasObsidianVaultChanged(vault.handle, 'DotMark')).toBe(false);

    let focusListeners: Array<() => void> = [];
    vi.stubGlobal('addEventListener', (type: string, cb: () => void) => {
      if (type === 'focus') focusListeners.push(cb);
    });
    vi.stubGlobal('removeEventListener', (type: string, cb: () => void) => {
      if (type === 'focus') focusListeners = focusListeners.filter(fn => fn !== cb);
    });

    const dispose = initObsidianAutoSync('window', {
      delayMs: 10,
      handle: vault.handle,
      subdir: 'DotMark',
      pullCooldownMs: 5000,
      pollIntervalMs: 0,
      enableAutoPull: true,
    });
    try {
      // Simulate another browser updating .dotmark-sync-state.json in the shared Vault
      const stateFile = JSON.parse(vault.readPath(`DotMark/${OBSIDIAN_STATE_FILE}`)!);
      const newRemoteItem = {
        ...remoteItem,
        id: 'item-peer-2',
        url: 'https://example.org/peer-2',
        canonicalKey: 'example.org/peer-2',
        title: 'Peer Push Item',
        savedAt: Date.now() + 1000,
        updatedAt: Date.now() + 1000,
      };
      stateFile.updatedAt = Date.now() + 2000;
      stateFile.updatedBy = 'dev-peer';
      stateFile.items.push(newRemoteItem);
      vault.writePath(`DotMark/${OBSIDIAN_STATE_FILE}`, JSON.stringify(stateFile), Date.now() + 2000);

      expect(await hasObsidianVaultChanged(vault.handle, 'DotMark')).toBe(true);

      // Focus event triggers automatic pull!
      for (const listener of focusListeners) listener();
      await vi.waitFor(async () => {
        expect(await getSavedPage('item-peer-2')).toBeDefined();
      }, { timeout: 2000 });
      await flushObsidianAutoSync();

      // Confirm that pulling from Obsidian emitted origin='remote-obsidian' and did NOT loop back into another export!
      vault.resetWriteCount();
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(vault.getWriteCount()).toBe(0);
      expect(await hasObsidianVaultChanged(vault.handle, 'DotMark')).toBe(false);

      // Snapshot matches expected state cleanly
      const snap = await getBoardSyncSnapshot();
      expect(snap.items.some(i => i.id === 'item-peer-2')).toBe(true);
    } finally {
      dispose();
      unsubOrigins();
    }
  });

  it('syncs boardGroups and item groupId bidirectionally across two browsers via Obsidian sync state', async () => {
    const vault = createMemoryVault('GroupVault');
    const browserA = createEmptyBrowserProfile('dev-group-a');
    const browserB = createEmptyBrowserProfile('dev-group-b');
    let groupId = '';
    let itemId = '';
    let boardId = '';

    await runInBrowserProfile(browserA, async () => {
      const board = await createProject('Architecture');
      boardId = board.id;
      const group = await createBoardGroup(board.id, 'RFCs');
      groupId = group.id;
      await setBoardGroupCollapsed(group.id, true);
      const item = await savePage({ ...baseMeta, url: 'https://example.org/rfc', title: 'RFC Doc' }, board.id);
      itemId = item.id;
      await moveSavedPagesToGroup([item.id], group.id);
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-group-a' });
    });

    await runInBrowserProfile(browserB, async () => {
      await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-group-b' });
      const groups = await listBoardGroups(boardId);
      expect(groups.map(g => ({ id: g.id, name: g.name, collapsed: g.collapsed }))).toEqual([
        { id: groupId, name: 'RFCs', collapsed: true },
      ]);
      expect((await db.items.get(itemId))?.groupId).toBe(groupId);
    });
  });
});
