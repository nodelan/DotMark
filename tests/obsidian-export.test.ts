import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db/database';
import {
  createProject, saveItemNote, savePage, savePageWithNote, setSavedPageReadState, trackScroll, trashSavedPage,
  updateSavedPage,
} from '../src/core/db/library';
import {
  buildObsidianNewUri, exportObsidianZip, exportToObsidianDirectory, mergeManagedMarkdown,
  type VaultDirectoryHandle, type VaultFileHandle,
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
}

function createMemoryVault(name = 'MyVault', permission: PermissionState = 'granted') {
  const root: MemoryFsDir = { kind: 'directory', name, children: new Map() };
  let currentPermission = permission;

  function wrapFile(file: MemoryFsFile): VaultFileHandle {
    return {
      kind: 'file',
      name: file.name,
      async getFile() {
        return { async text() { return file.content; } };
      },
      async createWritable() {
        let buffer = '';
        return {
          async write(data: string) { buffer += data; },
          async close() { file.content = buffer; },
        };
      },
    };
  }

  function wrapDir(dir: MemoryFsDir): VaultDirectoryHandle {
    return {
      kind: 'directory',
      name: dir.name,
      async queryPermission() { return currentPermission; },
      async requestPermission() {
        currentPermission = 'granted';
        return currentPermission;
      },
      async getDirectoryHandle(childName: string, options?: { create?: boolean }) {
        const existing = dir.children.get(childName);
        if (existing?.kind === 'directory') return wrapDir(existing);
        if (!options?.create) throw new Error('NOT_FOUND');
        const created: MemoryFsDir = { kind: 'directory', name: childName, children: new Map() };
        dir.children.set(childName, created);
        return wrapDir(created);
      },
      async getFileHandle(childName: string, options?: { create?: boolean }) {
        const existing = dir.children.get(childName);
        if (existing?.kind === 'file') return wrapFile(existing);
        if (!options?.create) throw new Error('NOT_FOUND');
        const created: MemoryFsFile = { kind: 'file', name: childName, content: '' };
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

  function readPath(relPath: string): string | undefined {
    const parts = relPath.split('/');
    let node: MemoryFsDir | MemoryFsFile | undefined = root;
    for (const part of parts) {
      if (!node || node.kind !== 'directory') return undefined;
      node = node.children.get(part);
    }
    return node?.kind === 'file' ? node.content : undefined;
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

  return { handle: wrapDir(root), readPath, writePath, setPermission: (p: PermissionState) => { currentPermission = p; } };
}

afterEach(async () => {
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(),
    db.localSecrets.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
});

const baseMeta = { summary: 'A concise summary', siteName: 'example.org', coverUrl: '', faviconUrl: '' };

describe('Obsidian one-way incremental export', () => {
  it('exports associated Markdown notes inside managed block, preserves Obsidian text outside markers, and excludes scrollY/secrets', async () => {
    const vault = createMemoryVault('KnowledgeVault');
    const project = await createProject('AI Agents');
    const { item, note } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/agents', title: 'Agent Architecture' },
      { handwrittenMd: '### Reading Notes\n\n- Use explicit state machines', displayMode: 'text' },
      project.id,
    );
    await db.notes.update(note.id, { aiSummaryMd: 'Synthesized architecture overview.' });
    await savePage({ ...baseMeta, url: 'https://example.org/plain', title: 'Plain Page' }, project.id);
    await trackScroll(item.id, item.url, 920);
    await db.localSecrets.put({
      id: 'ai', provider: 'gemini', apiKey: 'AIza-secret-key', baseUrl: '', model: 'gemini-2.5',
    });

    const first = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(first).toMatchObject({
      status: 'exported', vaultName: 'KnowledgeVault', created: 2, updated: 0, moved: 0, unchanged: 0, indexesWritten: 1,
    });

    const exportedItem = vault.readPath('DotMark/AI Agents/Agent Architecture.md')!;
    const exportedPlain = vault.readPath('DotMark/AI Agents/Plain Page.md')!;
    const exportedIndex = vault.readPath('DotMark/AI Agents.md')!;
    expect(exportedItem).toContain(`dotmark_id: ${item.id}`);
    expect(exportedItem).toContain('has_note: true');
    expect(exportedItem).toContain('<!-- dotmark:start -->');
    expect(exportedItem).toContain('## Note\n\n### Reading Notes\n\n- Use explicit state machines');
    expect(exportedItem).toContain('## AI Summary\n\nSynthesized architecture overview.');
    expect(exportedItem).toContain('<!-- dotmark:end -->');
    expect(exportedItem).not.toContain('AIza-secret-key');
    expect(exportedItem).not.toContain('920');
    expect(exportedPlain).toContain('has_note: false');
    expect(exportedPlain).not.toContain('## Note');
    expect(exportedIndex).toContain('[[AI Agents/Agent Architecture|Agent Architecture]]');

    // Second export without changes rewrites nothing.
    const second = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(second).toMatchObject({ created: 0, updated: 0, moved: 0, unchanged: 2, indexesWritten: 0, indexesUnchanged: 1 });

    // User adds personal notes outside managed markers in Obsidian.
    vault.writePath(
      'DotMark/AI Agents/Agent Architecture.md',
      `${exportedItem}\n## My Obsidian Thoughts\nKeep this paragraph forever.\n`,
    );
    vault.writePath('DotMark/AI Agents.md', `${exportedIndex}\nPersonal index footer.\n`);

    // Updating the DotMark note updates the managed block while preserving Obsidian's outside text!
    await saveItemNote(item.id, { handwrittenMd: 'Updated DotMark note body.', displayMode: 'text' });
    const updatedExport = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(updatedExport).toMatchObject({ created: 0, updated: 1, moved: 0, unchanged: 1 });
    const afterNoteUpdate = vault.readPath('DotMark/AI Agents/Agent Architecture.md')!;
    expect(afterNoteUpdate).toContain('## Note\n\nUpdated DotMark note body.');
    expect(afterNoteUpdate).toContain('## My Obsidian Thoughts\nKeep this paragraph forever.');

    // Renaming title + changing project migrates the file while keeping user's Obsidian writing intact!
    const nextProject = await createProject('Systems');
    await updateSavedPage(item.id, { title: 'Agent Architecture v2', projectId: nextProject.id });

    const third = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(third).toMatchObject({ created: 0, moved: 1, unchanged: 1 });
    expect(vault.readPath('DotMark/AI Agents/Agent Architecture.md')).toBeUndefined();
    const migrated = vault.readPath('DotMark/Systems/Agent Architecture v2.md')!;
    expect(migrated).toContain('# Agent Architecture v2');
    expect(migrated).toContain('## Note\n\nUpdated DotMark note body.');
    expect(migrated).toContain('## My Obsidian Thoughts\nKeep this paragraph forever.');

    // Cleaning up read or trashed pages in DotMark never deletes exported Obsidian notes.
    await setSavedPageReadState(item.id, 'read');
    await trashSavedPage(item.id);
    await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(vault.readPath('DotMark/Systems/Agent Architecture v2.md')).toContain('Keep this paragraph forever.');
  });

  it('reports permission-needed when directory handle is not granted', async () => {
    const vault = createMemoryVault('LockedVault', 'prompt');
    const result = await exportToObsidianDirectory(vault.handle, 'DotMark');
    expect(result.status).toBe('permission-needed');
  });

  it('builds a valid UTF-8 .zip fallback including associated notes and excluding scrollY and secrets', async () => {
    const project = await createProject('前端架构');
    const { item, note } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/cn', title: '液态玻璃规范' },
      { handwrittenMd: '我的前端笔记要点', displayMode: 'text' },
      project.id,
    );
    await db.notes.update(note.id, { aiSummaryMd: '液态玻璃核心总结' });
    await trackScroll(item.id, item.url, 1337);
    await db.localSecrets.put({
      id: 'ai', provider: 'openai', apiKey: 'sk-zip-secret', baseUrl: '', model: 'gpt-4o',
    });
    await savePage({ ...baseMeta, url: 'https://example.org/dup', title: '液态玻璃规范' }, project.id);

    const { blob, fileCount } = await exportObsidianZip('DotMark');
    expect(blob.type).toBe('application/zip');
    expect(fileCount).toBe(3); // 1 project index + 2 items (with unique suffix)
    const bytes = new Uint8Array(await blob.arrayBuffer());
    // Standard ZIP Local File Header signature PK\x03\x04
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);
    const decoded = new TextDecoder().decode(bytes);
    expect(decoded).toContain('DotMark/前端架构.md');
    expect(decoded).toContain('DotMark/前端架构/液态玻璃规范.md');
    expect(decoded).toContain('has_note: true');
    expect(decoded).toContain('我的前端笔记要点');
    expect(decoded).toContain('液态玻璃核心总结');
    expect(decoded).not.toContain('sk-zip-secret');
    expect(decoded).not.toContain('1337');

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
});
