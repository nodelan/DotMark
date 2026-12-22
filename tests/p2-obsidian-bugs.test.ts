import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db/database';
import {
  createProject, getItemNote, resolveItemNoteConflict, saveItemNote, savePage, savePageWithNote,
  setSavedPageReadState, setSavedPagesDashboard, updateSavedPage,
} from '../src/core/db/library';
import {
  acquireVaultLock, combineOutsideUserContent, exportObsidianZip, exportToObsidianDirectory,
  flushObsidianAutoSync, initObsidianAutoSync, OBSIDIAN_PENDING_SYNC_ID, OBSIDIAN_STATE_FILE,
  resetObsidianAutoSyncState, type VaultDirectoryHandle, type VaultFileHandle,
} from '../src/core/sync/obsidian';
import { normalizeSubdir, safeVaultSegment } from '../src/core/sync/obsidian-markdown';

interface MemDir { kind: 'directory'; name: string; children: Map<string, MemDir | MemFile> }
interface MemFile { kind: 'file'; name: string; content: string; lastModified: number }

interface VaultHooks {
  beforeRead?: (name: string) => Promise<void>;
  beforeOpen?: (name: string) => Promise<void>;
}

function createVault(hooks: VaultHooks = {}) {
  const root: MemDir = { kind: 'directory', name: 'Vault', children: new Map() };
  let writes = 0;
  const wrapFile = (file: MemFile): VaultFileHandle => ({
    kind: 'file',
    name: file.name,
    async getFile() {
      await hooks.beforeRead?.(file.name);
      return { lastModified: file.lastModified, text: async () => file.content };
    },
    async createWritable() {
      let buffer = '';
      return {
        async write(data: string) { buffer += data; },
        async close() {
          file.content = buffer;
          file.lastModified = Date.now();
          if (!file.name.startsWith('.dotmark-lock-')) writes++;
        },
      };
    },
  });
  const wrapDir = (dir: MemDir): VaultDirectoryHandle => ({
    kind: 'directory',
    name: dir.name,
    queryPermission: async () => 'granted',
    requestPermission: async () => 'granted',
    async getDirectoryHandle(name, opts) {
      const existing = dir.children.get(name);
      if (existing?.kind === 'directory') return wrapDir(existing);
      if (!opts?.create) throw new Error('NOT_FOUND');
      const created: MemDir = { kind: 'directory', name, children: new Map() };
      dir.children.set(name, created);
      return wrapDir(created);
    },
    async getFileHandle(name, opts) {
      if (opts?.create) await hooks.beforeOpen?.(name);
      const existing = dir.children.get(name);
      if (existing?.kind === 'file') return wrapFile(existing);
      if (!opts?.create) throw new Error('NOT_FOUND');
      const created: MemFile = { kind: 'file', name, content: '', lastModified: Date.now() };
      dir.children.set(name, created);
      return wrapFile(created);
    },
    async removeEntry(name) { dir.children.delete(name); },
    async *entries() {
      for (const [name, child] of [...dir.children.entries()]) {
        yield [name, child.kind === 'directory' ? wrapDir(child) : wrapFile(child)];
      }
    },
  });
  const dirAt = (path: string) => path.split('/').filter(Boolean)
    .reduce<MemDir | undefined>((dir, part) => {
      const next = dir?.children.get(part);
      return next?.kind === 'directory' ? next : undefined;
    }, root);
  return {
    handle: wrapDir(root),
    list: (path: string) => [...(dirAt(path)?.children.keys() ?? [])],
    read: (path: string, name: string) => {
      const node = dirAt(path)?.children.get(name);
      return node?.kind === 'file' ? node.content : undefined;
    },
    write(path: string, name: string, content: string) {
      let dir = root;
      for (const part of path.split('/').filter(Boolean)) {
        let next = dir.children.get(part);
        if (next?.kind !== 'directory') {
          next = { kind: 'directory', name: part, children: new Map() };
          dir.children.set(part, next);
        }
        dir = next;
      }
      dir.children.set(name, { kind: 'file', name, content, lastModified: Date.now() });
    },
    writes: () => writes,
  };
}

const meta = { summary: 'Summary', siteName: 'example.org', coverUrl: '', faviconUrl: '' };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

afterEach(async () => {
  resetObsidianAutoSyncState();
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(), db.localHandles.clear(), db.diagnostics.clear(),
    db.outbox.clear(),
  ]);
});

describe('P2 obsidian regressions', () => {
  it('safeVaultSegment never leaves a trailing dot after truncation and is idempotent', () => {
    const raw = `${'a'.repeat(79)}.b`;
    const once = safeVaultSegment(raw, 'x');
    expect(once.endsWith('.')).toBe(false);
    expect(safeVaultSegment(once, 'x')).toBe(once);
    expect(normalizeSubdir(normalizeSubdir(raw))).toBe(normalizeSubdir(raw));
  });

  it('exportObsidianZip reports the same subdir that prefixes the zip entries', async () => {
    await savePage({ ...meta, url: 'https://example.org/zip', title: 'Zip page' }, null);
    const raw = `${'d'.repeat(79)}-x`;
    const { blob, subdir } = await exportObsidianZip(raw);
    const text = new TextDecoder().decode(new Uint8Array(await blob.arrayBuffer()));
    expect(text).toContain(`${subdir}/Index.md`);
    expect(subdir.endsWith('-')).toBe(false);
  });

  it('ignores malformed note anchors in the vault state file instead of failing the sync', async () => {
    const vault = createVault();
    const now = Date.now();
    vault.write('DotMark', OBSIDIAN_STATE_FILE, JSON.stringify({
      schemaVersion: 1,
      vaultSyncId: 'vault-1',
      updatedAt: now,
      updatedBy: 'other',
      projects: [],
      items: [{
        id: 'item-1', url: 'https://example.org/a', canonicalKey: 'https://example.org/a', title: 'A',
        savedAt: now, createdAt: now, updatedAt: now,
      }],
      notes: [{
        id: 'note-1', itemId: 'item-1', handwrittenMd: 'hello', createdAt: now, updatedAt: now,
        anchors: [
          null,
          {},
          {
            blockId: 'B1', point: 'p', exactQuote: 'q', textFragmentUrl: 'https://example.org/a',
            imageUrl: 'data:image/png;base64,AAAA',
          },
        ],
      }],
      purges: [],
    }));
    const result = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'c1' });
    expect(result.status).toBe('exported');
    const note = await db.notes.where('itemId').equals('item-1').first();
    expect(note?.anchors).toEqual([
      { blockId: 'B1', point: 'p', exactQuote: 'q', textFragmentUrl: 'https://example.org/a' },
    ]);
  });

  it('does not leave a renewed lock file behind after the sync releases its lock', async () => {
    let slowStateRead = true;
    const vault = createVault({
      async beforeRead(name) {
        if (name === OBSIDIAN_STATE_FILE && slowStateRead) {
          slowStateRead = false;
          await sleep(1100);
        }
      },
      async beforeOpen(name) {
        if (name.startsWith('.dotmark-lock-') && Date.now() - started > 900) await sleep(250);
      },
    });
    vault.write('DotMark', OBSIDIAN_STATE_FILE, JSON.stringify({
      schemaVersion: 1, vaultSyncId: 'v', updatedAt: 1, updatedBy: '', projects: [], items: [], notes: [], purges: [],
    }));
    const started = Date.now();
    const result = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'c1', lockTtlMs: 3000 });
    expect(result.status).toBe('exported');
    await sleep(400);
    expect(vault.list('DotMark').filter(name => name.startsWith('.dotmark-lock-'))).toEqual([]);
  }, 10_000);

  it('a repeated sync with rich item fields writes nothing', async () => {
    const vault = createVault();
    const project = await createProject('Research');
    const page = await savePageWithNote(
      { ...meta, url: 'https://example.org/rich', title: 'Rich' },
      { handwrittenMd: 'note body\n', displayMode: 'text' },
      project.id,
    );
    await updateSavedPage(page.item.id, { coverUrl: 'https://example.org/c.png' });
    await setSavedPagesDashboard([page.item.id], true);
    await setSavedPageReadState(page.item.id, 'read');
    await savePage({ ...meta, url: 'https://example.org/plain', title: 'Plain' }, null);
    await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'c1' });
    const before = vault.writes();
    const second = await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'c1' });
    expect(second).toMatchObject({ created: 0, updated: 0, moved: 0, indexesWritten: 0 });
    expect(vault.writes()).toBe(before);
  });

  it('does not delete a case-only renamed markdown file on a case-insensitive filesystem', async () => {
    // Simulate APFS / NTFS case-insensitive directory semantics.
    const root: MemDir = { kind: 'directory', name: 'CaseInsensitiveVault', children: new Map() };
    const findKey = (dir: MemDir, name: string) =>
      [...dir.children.keys()].find(k => k.toLocaleLowerCase() === name.toLocaleLowerCase());
    const wrapFile = (file: MemFile): VaultFileHandle => ({
      kind: 'file',
      name: file.name,
      async getFile() { return { lastModified: file.lastModified, text: async () => file.content }; },
      async createWritable() {
        let buf = '';
        return {
          async write(d: string) { buf += d; },
          async close() { file.content = buf; file.lastModified = Date.now(); },
        };
      },
    });
    const wrapDir = (dir: MemDir): VaultDirectoryHandle => ({
      kind: 'directory',
      name: dir.name,
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      async getDirectoryHandle(name, opts) {
        const key = findKey(dir, name);
        const existing = key ? dir.children.get(key) : undefined;
        if (existing?.kind === 'directory') return wrapDir(existing);
        if (!opts?.create) throw new Error('NOT_FOUND');
        const created: MemDir = { kind: 'directory', name, children: new Map() };
        dir.children.set(name, created);
        return wrapDir(created);
      },
      async getFileHandle(name, opts) {
        const key = findKey(dir, name);
        const existing = key ? dir.children.get(key) : undefined;
        if (existing?.kind === 'file') return wrapFile(existing);
        if (!opts?.create) throw new Error('NOT_FOUND');
        const created: MemFile = { kind: 'file', name, content: '', lastModified: Date.now() };
        dir.children.set(name, created);
        return wrapFile(created);
      },
      async removeEntry(name) {
        const key = findKey(dir, name);
        if (key) dir.children.delete(key);
      },
      async *entries() {
        for (const [n, child] of [...dir.children.entries()]) {
          yield [n, child.kind === 'directory' ? wrapDir(child) : wrapFile(child)];
        }
      },
    });

    const handle = wrapDir(root);
    const project = await createProject('Docs');
    const page = await savePage({ ...meta, url: 'https://example.org/case', title: 'hello world' }, project.id);
    await exportToObsidianDirectory(handle, 'DotMark', { clientId: 'c1' });
    await updateSavedPage(page.id, { title: 'Hello World' });
    await exportToObsidianDirectory(handle, 'DotMark', { clientId: 'c1' });

    const docsDir = (root.children.get('DotMark') as MemDir | undefined)?.children.get('Docs') as MemDir | undefined;
    const files = [...(docsDir?.children.keys() ?? [])];
    expect(files).toEqual(['Hello World.md']);
    const content = (docsDir?.children.get('Hello World.md') as MemFile | undefined)?.content;
    expect(content).toContain('# Hello World');
  });

  it('preserves pre-existing untracked user file content when moving a page onto the same filename', async () => {
    const vault = createVault();
    const boardA = await createProject('Board A');
    const boardB = await createProject('Board B');
    const page = await savePage({ ...meta, url: 'https://example.org/move', title: 'Shared Name' }, boardA.id);
    await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'c1' });

    // Pre-existing user markdown file at destination path.
    vault.write('DotMark/Board B', 'Shared Name.md', '# My Pre-Existing Notes\nDo not overwrite me.\n');
    await updateSavedPage(page.id, { projectId: boardB.id });
    await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'c1' });

    const merged = vault.read('DotMark/Board B', 'Shared Name.md')!;
    expect(merged).toContain('# Shared Name');
    expect(merged).toContain('Do not overwrite me.');
  });

  it('combineOutsideUserContent preserves custom YAML frontmatter from duplicate files', () => {
    const primary = '---\ndotmark_id: 1\n---\n\n<!-- dotmark:start -->\n# Primary\n<!-- dotmark:end -->\n';
    const dup = '---\ndotmark_id: 2\ntags:\n  - important\n---\n\n<!-- dotmark:start -->\n# Dup\n<!-- dotmark:end -->\n';
    const combined = combineOutsideUserContent(primary, dup);
    expect(combined).toContain('tags:\n  - important');
  });

  it('updates .dotmark-sync-state.json when note metadata (displayMode / conflictCopyMd) changes without changing markdown', async () => {
    const vault = createVault();
    const { item, note } = await savePageWithNote(
      { ...meta, url: 'https://example.org/meta', title: 'Meta Note' },
      { handwrittenMd: 'Same body', displayMode: 'text' },
      null,
    );
    await db.notes.update(note.id, { conflictCopyMd: 'Old conflict draft' });
    await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'c1' });

    // Resolve conflict and switch displayMode while keeping handwrittenMd identical.
    await resolveItemNoteConflict(item.id, { displayMode: 'rich' });
    await saveItemNote(item.id, { handwrittenMd: 'Same body', displayMode: 'rich' });
    const localNote = await getItemNote(item.id);
    expect(localNote?.displayMode).toBe('rich');
    expect(localNote?.conflictCopyMd).toBeNull();

    await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'c1' });
    const state = JSON.parse(vault.read('DotMark', OBSIDIAN_STATE_FILE)!);
    expect(state.notes[0].displayMode).toBe('rich');
    expect(state.notes[0].conflictCopyMd).toBeNull();
  });

  it('acquireVaultLock cleans up its own lock file if verification fails and wait budget expires', async () => {
    const vault = createVault();
    const rootDir = await vault.handle.getDirectoryHandle('DotMark', { create: true });
    let entriesCalls = 0;
    const flakyDir: VaultDirectoryHandle = {
      ...rootDir,
      async *entries() {
        entriesCalls++;
        // First scan succeeds (sees no locks), verification scan after write fails transiently.
        if (entriesCalls >= 2) throw new Error('TRANSIENT_FS_ERROR');
        yield* rootDir.entries();
      },
    };

    const acquired = await acquireVaultLock(flakyDir, 'flaky-client', {
      lockTtlMs: 30_000,
      maxLockWaitMs: 30,
      lockRetryMs: 10,
      lockSettleMs: 5,
    });
    expect(acquired).toBe(false);
    expect(vault.list('DotMark').filter(n => n.startsWith('.dotmark-lock-'))).toEqual([]);
  });

  it('initObsidianAutoSync does not schedule a sync after dispose() when startup pending check resolves late', async () => {
    const vault = createVault();
    await db.localHandles.put({ id: OBSIDIAN_PENDING_SYNC_ID, value: '1' });
    await createProject('Pending Board');

    const dispose = initObsidianAutoSync('window', { delayMs: 10, handle: vault.handle, subdir: 'DotMark' });
    dispose();

    await sleep(60);
    await flushObsidianAutoSync();
    expect(vault.writes()).toBe(0);
  });
});
