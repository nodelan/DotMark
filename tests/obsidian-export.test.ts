import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db/database';
import {
  archiveSavedPages, createProject, renameProject, saveItemNote, savePage, savePageWithNote,
  setSavedPageReadState, trackScroll, trashProject, trashSavedPage, updateSavedPage,
} from '../src/core/db/library';
import {
  OBSIDIAN_HANDLE_ID, OBSIDIAN_INDEX_FILE, OBSIDIAN_LOCK_FILE, buildObsidianNewUri, buildObsidianOpenUri,
  combineOutsideUserContent, exportObsidianZip, exportToObsidianDirectory, flushObsidianAutoSync,
  initObsidianAutoSync, mergeManagedMarkdown, planObsidianFiles, readVaultSyncState, resetObsidianAutoSyncState,
  scheduleObsidianAutoSync, type VaultDirectoryHandle, type VaultFileHandle,
} from '../src/core/sync/obsidian';
import * as obsidianMarkdown from '../src/core/sync/obsidian-markdown';
import * as obsidianVaultFs from '../src/core/sync/obsidian-vault-fs';

interface MemoryFsDir {
  kind: 'directory';
  name: string;
  children: Map<string, MemoryFsDir | MemoryFsFile>;
}

interface MemoryFsFile {
  kind: 'file';
  name: string;
  content: string;
}

function createMemoryVault(
  name = 'MyVault',
  permission: PermissionState = 'granted',
  options: { writeDelayMs?: number } = {},
) {
  const root: MemoryFsDir = { kind: 'directory', name, children: new Map() };
  let currentPermission = permission;
  const activeWritesByPath = new Map<string, number>();
  let maxConcurrentWritesPerFile = 0;

  function wrapFile(file: MemoryFsFile, fullPath: string): VaultFileHandle {
    return {
      kind: 'file',
      name: file.name,
      async getFile() {
        return { async text() { return file.content; } };
      },
      async createWritable() {
        let buffer = '';
        const count = (activeWritesByPath.get(fullPath) ?? 0) + 1;
        activeWritesByPath.set(fullPath, count);
        if (!file.name.startsWith('.') && count > maxConcurrentWritesPerFile) {
          maxConcurrentWritesPerFile = count;
        }
        return {
          async write(data: string) {
            if (options.writeDelayMs) {
              await new Promise(resolve => setTimeout(resolve, options.writeDelayMs));
            }
            buffer += data;
          },
          async close() {
            file.content = buffer;
            activeWritesByPath.set(fullPath, Math.max(0, (activeWritesByPath.get(fullPath) ?? 1) - 1));
          },
        };
      },
    };
  }

  function wrapDir(dir: MemoryFsDir, dirPath = ''): VaultDirectoryHandle {
    return {
      kind: 'directory',
      name: dir.name,
      async queryPermission() { return currentPermission; },
      async requestPermission() {
        currentPermission = 'granted';
        return currentPermission;
      },
      async getDirectoryHandle(childName: string, opts?: { create?: boolean }) {
        const existing = dir.children.get(childName);
        const nextPath = dirPath ? `${dirPath}/${childName}` : childName;
        if (existing?.kind === 'directory') return wrapDir(existing, nextPath);
        if (!opts?.create) throw new Error('NOT_FOUND');
        const created: MemoryFsDir = { kind: 'directory', name: childName, children: new Map() };
        dir.children.set(childName, created);
        return wrapDir(created, nextPath);
      },
      async getFileHandle(childName: string, opts?: { create?: boolean }) {
        const existing = dir.children.get(childName);
        const nextPath = dirPath ? `${dirPath}/${childName}` : childName;
        if (existing?.kind === 'file') return wrapFile(existing, nextPath);
        if (!opts?.create) throw new Error('NOT_FOUND');
        const created: MemoryFsFile = { kind: 'file', name: childName, content: '' };
        dir.children.set(childName, created);
        return wrapFile(created, nextPath);
      },
      async removeEntry(childName: string) {
        dir.children.delete(childName);
      },
      async *entries() {
        for (const [entryName, child] of dir.children.entries()) {
          const nextPath = dirPath ? `${dirPath}/${entryName}` : entryName;
          yield [entryName, child.kind === 'directory' ? wrapDir(child, nextPath) : wrapFile(child, nextPath)];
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

  function writePath(relPath: string, content: string) {
    const parts = relPath.split('/');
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
    dir.children.set(fileName, { kind: 'file', name: fileName, content });
  }

  return {
    handle: wrapDir(root),
    readPath,
    hasDir,
    listDirNames,
    writePath,
    getMaxConcurrentWritesPerFile: () => maxConcurrentWritesPerFile,
    setPermission: (p: PermissionState) => { currentPermission = p; },
  };
}

afterEach(async () => {
  resetObsidianAutoSyncState();
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(),
    db.localSecrets.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
});

const baseMeta = { summary: 'A concise summary', siteName: 'example.org', coverUrl: '', faviconUrl: '' };

describe('Obsidian tree export, single root index, and async real-time sync', () => {
  it('organizes folders by project board tree, generates only one root Index.md, syncs empty boards, and preserves Obsidian text', async () => {
    const vault = createMemoryVault('KnowledgeVault');
    const project = await createProject('AI Agents');
    const emptyBoard = await createProject('Fresh Whiteboard');
    expect(emptyBoard.name).toBe('Fresh Whiteboard');

    const { item, note } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/agents', title: 'Agent Architecture' },
      { handwrittenMd: '### Reading Notes\n\n- Use explicit state machines', displayMode: 'text' },
      project.id,
    );
    await db.notes.update(note.id, { aiSummaryMd: 'Synthesized architecture overview.' });
    await savePage({ ...baseMeta, url: 'https://example.org/plain', title: 'Plain Page' }, project.id);
    await savePage({ ...baseMeta, url: 'https://example.org/loose', title: 'Loose Page' }, null);
    await trackScroll(item.id, item.url, 987654);
    await db.localSecrets.put({
      id: 'ai', provider: 'gemini', apiKey: 'AIza-secret-key', baseUrl: '', model: 'gemini-2.5',
    });

    const first = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(first).toMatchObject({
      status: 'exported',
      vaultName: 'KnowledgeVault',
      created: 3,
      updated: 0,
      moved: 0,
      unchanged: 0,
      foldersCreated: 3,
      indexesWritten: 1,
    });

    // Only ONE markdown index file (Index.md) exists in the root directory; no scattered per-project index files!
    const rootEntries = vault.listDirNames('DotMark');
    const rootMdFiles = rootEntries.filter(name => name.endsWith('.md'));
    expect(rootMdFiles).toEqual([OBSIDIAN_INDEX_FILE]);
    // Lock file must be cleaned up after sync finishes.
    expect(rootEntries).not.toContain(OBSIDIAN_LOCK_FILE);

    // Newly added empty board folder MUST exist in Obsidian!
    expect(vault.hasDir('DotMark/Fresh Whiteboard')).toBe(true);
    expect(vault.hasDir('DotMark/AI Agents')).toBe(true);
    expect(vault.hasDir('DotMark/Unsorted')).toBe(true);

    const exportedItem = vault.readPath('DotMark/AI Agents/Agent Architecture.md')!;
    const exportedPlain = vault.readPath('DotMark/AI Agents/Plain Page.md')!;
    const exportedIndex = vault.readPath('DotMark/Index.md')!;
    expect(exportedItem).toContain(`dotmark_id: ${item.id}`);
    expect(exportedItem).toContain('has_note: true');
    expect(exportedItem).toContain('[[Index#AI Agents|AI Agents]]');
    expect(exportedItem).toContain('## Note\n\n### Reading Notes\n\n- Use explicit state machines');
    expect(exportedItem).toContain('## AI Summary\n\nSynthesized architecture overview.');
    expect(exportedItem).not.toContain('AIza-secret-key');
    expect(exportedItem).not.toContain('scroll');
    expect(exportedItem).not.toContain('987654');
    expect(exportedPlain).toContain('has_note: false');
    expect(exportedPlain).not.toContain('## Note');

    // Single root index mirrors the full project board tree (including empty boards and Unsorted).
    expect(exportedIndex).toContain('dotmark_index: true');
    expect(exportedIndex).toContain('project_count: 2');
    expect(exportedIndex).toContain('item_count: 3');
    expect(exportedIndex).toContain('### AI Agents');
    expect(exportedIndex).toContain('[[AI Agents/Agent Architecture|Agent Architecture]]');
    expect(exportedIndex).toContain('### Fresh Whiteboard');
    expect(exportedIndex).toContain('_No pages yet._');
    expect(exportedIndex).toContain('## Unsorted');
    expect(exportedIndex).toContain('[[Unsorted/Loose Page|Loose Page]]');

    // Second export without changes rewrites nothing.
    const second = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(second).toMatchObject({
      created: 0, updated: 0, moved: 0, unchanged: 3, foldersCreated: 0, indexesWritten: 0, indexesUnchanged: 1,
    });

    // User adds personal notes outside managed markers in Obsidian.
    vault.writePath(
      'DotMark/AI Agents/Agent Architecture.md',
      `${exportedItem}\n## My Obsidian Thoughts\nKeep this paragraph forever.\n`,
    );
    vault.writePath('DotMark/Index.md', `${exportedIndex}\nPersonal index footer.\n`);

    // Updating the DotMark note updates the managed block while preserving Obsidian's outside text.
    await saveItemNote(item.id, { handwrittenMd: 'Updated DotMark note body.', displayMode: 'text' });
    const updatedExport = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(updatedExport).toMatchObject({ created: 0, updated: 1, moved: 0, unchanged: 2 });
    const afterNoteUpdate = vault.readPath('DotMark/AI Agents/Agent Architecture.md')!;
    expect(afterNoteUpdate).toContain('## Note\n\nUpdated DotMark note body.');
    expect(afterNoteUpdate).toContain('## My Obsidian Thoughts\nKeep this paragraph forever.');

    // Renaming title + changing project migrates the file while keeping user's Obsidian writing intact.
    const nextProject = await createProject('Systems');
    await updateSavedPage(item.id, { title: 'Agent Architecture v2', projectId: nextProject.id });

    const third = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(third).toMatchObject({ created: 0, moved: 1, unchanged: 2 });
    expect(vault.readPath('DotMark/AI Agents/Agent Architecture.md')).toBeUndefined();
    const migrated = vault.readPath('DotMark/Systems/Agent Architecture v2.md')!;
    expect(migrated).toContain('# Agent Architecture v2');
    expect(migrated).toContain('## Note\n\nUpdated DotMark note body.');
    expect(migrated).toContain('## My Obsidian Thoughts\nKeep this paragraph forever.');
    expect(vault.readPath('DotMark/Index.md')).toContain('Personal index footer.');
    expect(vault.readPath('DotMark/Index.md')).toContain('### Systems');

    // Cleaning up read or trashed pages in DotMark never deletes exported Obsidian notes.
    await setSavedPageReadState(item.id, 'read');
    await trashSavedPage(item.id);
    await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(vault.readPath('DotMark/Systems/Agent Architecture v2.md')).toContain('Keep this paragraph forever.');
  });

  it('automatically syncs in real time asynchronously when a new board is added, renamed, or pages change (ignoring scrollY)', async () => {
    const vault = createMemoryVault('RealtimeVault');
    const dispose = initObsidianAutoSync('window', { delayMs: 15, handle: vault.handle, subdir: 'DotMark' });
    try {
      // Creating a brand new empty board automatically syncs its folder and root Index.md asynchronously.
      const board = await createProject('Roadmap 2026');
      const result1 = await flushObsidianAutoSync();
      expect(result1).toMatchObject({ status: 'exported', foldersCreated: 1, indexesWritten: 1 });
      expect(vault.hasDir('DotMark/Roadmap 2026')).toBe(true);
      expect(vault.readPath('DotMark/Index.md')).toContain('### Roadmap 2026');

      // Renaming the board triggers real-time async sync and removes the stale old folder.
      await renameProject(board.id, 'Roadmap Q1');
      const result2 = await flushObsidianAutoSync();
      expect(result2).toMatchObject({ status: 'exported', foldersCreated: 1, indexesWritten: 1 });
      expect(vault.hasDir('DotMark/Roadmap Q1')).toBe(true);
      expect(vault.hasDir('DotMark/Roadmap 2026')).toBe(false);
      expect(vault.readPath('DotMark/Index.md')).toContain('### Roadmap Q1');

      // Saving a page and tracking scroll: savePage syncs, trackScroll does NOT trigger extra sync.
      const saved = await savePage({ ...baseMeta, url: 'https://example.org/spec', title: 'Spec Doc' }, board.id);
      await flushObsidianAutoSync();
      expect(vault.readPath('DotMark/Roadmap Q1/Spec Doc.md')).toContain('# Spec Doc');

      const diagBeforeScroll = await db.diagnostics.count();
      await trackScroll(saved.id, saved.url, 640);
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(await db.diagnostics.count()).toBe(diagBeforeScroll);
    } finally {
      dispose();
    }
  });

  it('removes deleted board folders from Obsidian and syncs archived pages in Archive/ while hiding trashed pages from Index.md', async () => {
    const vault = createMemoryVault('LifecycleVault');
    const keepBoard = await createProject('Keep Board');
    const doomedBoard = await createProject('Doomed Board');
    const emptyDoomedBoard = await createProject('Empty Doomed');

    const keepPage = await savePage({ ...baseMeta, url: 'https://example.org/keep', title: 'Keep Page' }, keepBoard.id);
    const moveOnDelete = await savePage({ ...baseMeta, url: 'https://example.org/move-me', title: 'Move Me' }, doomedBoard.id);
    const trashedInsideDoomed = await savePage({ ...baseMeta, url: 'https://example.org/gone', title: 'Gone Page' }, doomedBoard.id);

    await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(vault.hasDir('DotMark/Keep Board')).toBe(true);
    expect(vault.hasDir('DotMark/Doomed Board')).toBe(true);
    expect(vault.hasDir('DotMark/Empty Doomed')).toBe(true);
    expect(vault.readPath('DotMark/Doomed Board/Move Me.md')).toContain('# Move Me');
    expect(vault.readPath('DotMark/Doomed Board/Gone Page.md')).toContain('# Gone Page');

    // Add personal Obsidian notes outside managed block on both pages.
    vault.writePath(
      'DotMark/Keep Board/Keep Page.md',
      `${vault.readPath('DotMark/Keep Board/Keep Page.md')!}\nMy archived thoughts.\n`,
    );
    vault.writePath(
      'DotMark/Doomed Board/Move Me.md',
      `${vault.readPath('DotMark/Doomed Board/Move Me.md')!}\nKeep across board delete.\n`,
    );

    // 1. Trash one page inside Doomed Board, then delete both Doomed Board and Empty Doomed.
    await trashSavedPage(trashedInsideDoomed.id);
    await trashProject(doomedBoard.id);
    await trashProject(emptyDoomedBoard.id);

    await exportToObsidianDirectory(vault.handle, 'DotMark');
    // Both deleted board directories and leftover managed files are removed.
    expect(vault.hasDir('DotMark/Doomed Board')).toBe(false);
    expect(vault.hasDir('DotMark/Empty Doomed')).toBe(false);
    // Active page from Doomed Board migrated safely to Unsorted/ with user text intact.
    expect(vault.readPath('DotMark/Unsorted/Move Me.md')).toContain('Keep across board delete.');
    // Trashed page does NOT appear in Index.md.
    expect(vault.readPath('DotMark/Index.md')).not.toContain('Gone Page');
    expect(vault.readPath('DotMark/Index.md')).not.toContain('Doomed Board');
    expect(vault.readPath('DotMark/Index.md')).not.toContain('Empty Doomed');
    expect(moveOnDelete.id).toBeTruthy();

    // 2. Archive Keep Page -> moves to Archive/ with archived frontmatter & Index.md ## Archive section.
    await archiveSavedPages([keepPage.id], true);
    await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(vault.readPath('DotMark/Keep Board/Keep Page.md')).toBeUndefined();
    const archivedFile = vault.readPath('DotMark/Archive/Keep Page.md')!;
    expect(archivedFile).toContain('archived: true');
    expect(archivedFile).toContain('- Original board: Keep Board');
    expect(archivedFile).toContain('My archived thoughts.');
    expect(vault.readPath('DotMark/Index.md')).toContain('## Archive');
    expect(vault.readPath('DotMark/Index.md')).toContain('[[Archive/Keep Page|Keep Page]]');

    // 3. Restore Keep Page from Archive -> moves back to Keep Board/ and removes empty Archive/ folder.
    await archiveSavedPages([keepPage.id], false);
    await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(vault.hasDir('DotMark/Archive')).toBe(false);
    const restoredFile = vault.readPath('DotMark/Keep Board/Keep Page.md')!;
    expect(restoredFile).not.toContain('archived: true');
    expect(restoredFile).toContain('My archived thoughts.');
    expect(vault.readPath('DotMark/Index.md')).not.toContain('## Archive');
  });

  it('serializes concurrent multi-client syncs asynchronously without simultaneous writes to the same file', async () => {
    const vault = createMemoryVault('SharedVault', 'granted', { writeDelayMs: 12 });
    const project = await createProject('Shared Board');
    await savePage({ ...baseMeta, url: 'https://example.org/shared', title: 'Shared Note' }, project.id);

    // Two distinct external clients attempt to sync the exact same Vault simultaneously.
    const [clientA, clientB] = await Promise.all([
      exportToObsidianDirectory(vault.handle, 'DotMark', {
        clientId: 'client-A',
        lockRetryMs: 10,
        maxLockWaitMs: 3_000,
      }),
      exportToObsidianDirectory(vault.handle, 'DotMark', {
        clientId: 'client-B',
        lockRetryMs: 10,
        maxLockWaitMs: 3_000,
      }),
    ]);

    expect(clientA.status).toBe('exported');
    expect(clientB.status).toBe('exported');
    // Crucial invariant: at no point did two writers write to the same Markdown file concurrently!
    expect(vault.getMaxConcurrentWritesPerFile()).toBe(1);
    expect(vault.listDirNames('DotMark')).not.toContain(OBSIDIAN_LOCK_FILE);

    // Reclaims an expired stale lock left behind by a crashed client.
    vault.writePath(
      `DotMark/${OBSIDIAN_LOCK_FILE}`,
      JSON.stringify({ clientId: 'crashed-client', acquiredAt: 1, expiresAt: Date.now() - 5000 }),
    );
    const recovered = await exportToObsidianDirectory(vault.handle, 'DotMark', {
      clientId: 'client-C',
      lockRetryMs: 10,
      maxLockWaitMs: 1_000,
    });
    expect(recovered.status).toBe('exported');
    expect(vault.listDirNames('DotMark')).not.toContain(OBSIDIAN_LOCK_FILE);

    // Returns busy (does not overwrite concurrently) if another client holds a fresh active lock past wait budget.
    vault.writePath(
      `DotMark/${OBSIDIAN_LOCK_FILE}`,
      JSON.stringify({ clientId: 'active-other-client', acquiredAt: Date.now(), expiresAt: Date.now() + 60_000 }),
    );
    const busyResult = await exportToObsidianDirectory(vault.handle, 'DotMark', {
      clientId: 'client-D',
      lockRetryMs: 10,
      maxLockWaitMs: 35,
    });
    expect(busyResult.status).toBe('busy');
    expect(vault.readPath(`DotMark/${OBSIDIAN_LOCK_FILE}`)).toContain('active-other-client');
  });

  it('reports permission-needed when directory handle is not granted', async () => {
    const vault = createMemoryVault('LockedVault', 'prompt');
    const result = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(result.status).toBe('permission-needed');
  });

  it('builds a valid UTF-8 .zip fallback with a single root Index.md, empty board folder, and notes (no secrets/scrollY)', async () => {
    const project = await createProject('前端架构');
    await createProject('空白看板');
    const { item, note } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/cn', title: '液态玻璃规范' },
      { handwrittenMd: '我的前端笔记要点', displayMode: 'text' },
      project.id,
    );
    await db.notes.update(note.id, { aiSummaryMd: '液态玻璃核心总结' });
    await trackScroll(item.id, item.url, 913379);
    await db.localSecrets.put({
      id: 'ai', provider: 'openai', apiKey: 'sk-zip-secret', baseUrl: '', model: 'gpt-4o',
    });
    await savePage({ ...baseMeta, url: 'https://example.org/dup', title: '液态玻璃规范' }, project.id);

    const { blob, fileCount } = await exportObsidianZip('DotMark');
    expect(blob.type).toBe('application/zip');
    expect(fileCount).toBe(3); // 1 single root Index.md + 2 items (with unique suffix)
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // Standard ZIP Local File Header signature PK\x03\x04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);
    const decoded = new TextDecoder().decode(bytes);
    expect(decoded).toContain('DotMark/Index.md');
    expect(decoded).not.toContain('DotMark/前端架构.md');
    expect(decoded).toContain('DotMark/空白看板/');
    expect(decoded).toContain('DotMark/前端架构/液态玻璃规范.md');
    expect(decoded).toContain('has_note: true');
    expect(decoded).toContain('我的前端笔记要点');
    expect(decoded).toContain('液态玻璃核心总结');
    expect(decoded).not.toContain('sk-zip-secret');
    expect(decoded).not.toContain('scroll');
    expect(decoded).not.toContain('913379');

    // Keep reference to OBSIDIAN_HANDLE_ID verified.
    expect(OBSIDIAN_HANDLE_ID).toBe('obsidian-vault');

    const uri = buildObsidianNewUri({ vault: 'MyVault', file: 'DotMark/Index', content: '# Hi' });
    expect(uri).toMatch(/^obsidian:\/\/new\?/);
    expect(uri).toContain('vault=MyVault');
    expect(uri).toContain('file=DotMark%2FIndex');
  });

  it('merges managed blocks cleanly even when existing files have no managed markers', () => {
    const merged = mergeManagedMarkdown('# User Draft\n\nExisting thoughts.', {
      frontmatter: '---\ndotmark_id: abc\n---',
      managedBody: '# Title',
    });
    expect(merged).toContain('<!-- dotmark:start -->\n# Title\n<!-- dotmark:end -->');
    expect(merged).toContain('# User Draft\n\nExisting thoughts.');
  });

  it('builds obsidian://open URIs with percent-encoded spaces and optional vault', () => {
    const withVault = buildObsidianOpenUri({ vault: 'My Vault', file: 'DotMark/Index.md' });
    expect(withVault).toBe('obsidian://open?vault=My%20Vault&file=DotMark%2FIndex.md');
    expect(withVault).not.toMatch(/^obsidian:\/\/new\?/);
    expect(withVault).not.toContain('+');

    const withSpacedSubdir = buildObsidianOpenUri({
      vault: '  Knowledge Base  ',
      file: 'DotMark Notes/Index.md',
    });
    expect(withSpacedSubdir).toBe('obsidian://open?vault=Knowledge%20Base&file=DotMark%20Notes%2FIndex.md');
    expect(withSpacedSubdir).not.toContain('+');

    expect(buildObsidianOpenUri({ file: 'DotMark/Index.md' }))
      .toBe('obsidian://open?file=DotMark%2FIndex.md');
    expect(buildObsidianOpenUri({ vault: '   ', file: 'DotMark/Index.md' }))
      .toBe('obsidian://open?file=DotMark%2FIndex.md');
  });

  it('preserves user-added frontmatter properties and never deletes trashed Obsidian files with user writing when renaming/deleting a board', async () => {
    const vault = createMemoryVault('ProtectUserVault');
    const board = await createProject('Research Notes');
    const page = await savePage({ ...baseMeta, url: 'https://example.org/deep', title: 'Deep Paper' }, board.id);
    await exportToObsidianDirectory(vault.handle, 'DotMark');

    const initial = vault.readPath('DotMark/Research Notes/Deep Paper.md')!;
    // User adds custom Obsidian YAML properties (tags, aliases) AND personal notes outside managed block.
    const customized = initial
      .replace('\n---\n', '\ntags:\n  - reading\n  - ai\naliases:\n  - Deep\n---\n')
      + '\n## Personal Reflections\nNever delete this user paragraph.\n';
    vault.writePath('DotMark/Research Notes/Deep Paper.md', customized);

    // Updating the item in DotMark preserves both custom frontmatter properties AND outside notes.
    await setSavedPageReadState(page.id, 'read');
    await exportToObsidianDirectory(vault.handle, 'DotMark');
    const afterUpdate = vault.readPath('DotMark/Research Notes/Deep Paper.md')!;
    expect(afterUpdate).toContain('read_state: read');
    expect(afterUpdate).toContain('tags:\n  - reading\n  - ai');
    expect(afterUpdate).toContain('aliases:\n  - Deep');
    expect(afterUpdate).toContain('Never delete this user paragraph.');

    // Trash the page, then rename (or delete) the board: the old trashed file with personal notes MUST survive!
    await trashSavedPage(page.id);
    await renameProject(board.id, 'Research Archive');
    await exportToObsidianDirectory(vault.handle, 'DotMark');

    const survived = vault.readPath('DotMark/Research Notes/Deep Paper.md');
    expect(survived).toBeDefined();
    expect(survived).toContain('Never delete this user paragraph.');
    expect(vault.hasDir('DotMark/Research Archive')).toBe(true);
  });

  it('skips redundant export when onlyIfPending is true and pending flag has already been drained', async () => {
    const vault = createMemoryVault('DedupVault');
    await createProject('Dedup Board');

    // No pending flag -> onlyIfPending skips work cleanly.
    const skipped = await exportToObsidianDirectory(vault.handle, 'DotMark', { source: 'auto', onlyIfPending: true });
    expect(skipped).toMatchObject({ status: 'exported', foldersCreated: 0, indexesWritten: 0 });
    expect(vault.hasDir('DotMark/Dedup Board')).toBe(false);
  });

  it('keeps obsidian-markdown and obsidian-vault-fs modular exports aligned with obsidian.ts re-exports', () => {
    expect(planObsidianFiles).toBe(obsidianMarkdown.planObsidianFiles);
    expect(mergeManagedMarkdown).toBe(obsidianMarkdown.mergeManagedMarkdown);
    expect(combineOutsideUserContent).toBe(obsidianMarkdown.combineOutsideUserContent);
    expect(readVaultSyncState).toBe(obsidianVaultFs.readVaultSyncState);
    expect(OBSIDIAN_INDEX_FILE).toBe(obsidianMarkdown.OBSIDIAN_INDEX_FILE);
    expect(OBSIDIAN_LOCK_FILE).toBe(obsidianVaultFs.OBSIDIAN_LOCK_FILE);

    const combined = obsidianMarkdown.combineOutsideUserContent(
      '---\ndotmark_id: 1\n---\n\n<!-- dotmark:start -->\n# Primary\n<!-- dotmark:end -->\n\nPrimary footer.\n',
      '---\ndotmark_id: 2\n---\n\n<!-- dotmark:start -->\n# Dup\n<!-- dotmark:end -->\n\nExtra note from dup.\n',
    );
    expect(combined).toContain('Primary footer.');
    expect(combined).toContain('Extra note from dup.');
  });

  it('coalesces onlyIfPending:false over onlyIfPending:true in scheduleObsidianAutoSync', async () => {
    const vault = createMemoryVault('CoalesceVault');
    await createProject('Coalesced Board');

    scheduleObsidianAutoSync({ delayMs: 30, handle: vault.handle, subdir: 'DotMark', onlyIfPending: false });
    scheduleObsidianAutoSync({ delayMs: 30, onlyIfPending: true });

    const res = await flushObsidianAutoSync();
    expect(res).toMatchObject({ status: 'exported', foldersCreated: 1, indexesWritten: 1 });
    expect(vault.hasDir('DotMark/Coalesced Board')).toBe(true);
  });
});
