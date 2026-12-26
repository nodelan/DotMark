import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  createProject, getItemNote, listProjects, resolveItemNoteConflict, savePage, savePageWithNote,
} from '../src/core/db/library';
import {
  exportToObsidianDirectory, getPreObsidianSyncSafetyBackup, OBSIDIAN_STATE_FILE,
  resetObsidianAutoSyncState, type VaultDirectoryHandle, type VaultFileHandle,
} from '../src/core/sync/obsidian';
import { boardMessages } from '../src/ui/board-messages';
import { BoardNoteDrawer } from '../src/ui/board-note';
import { messages } from '../src/ui/messages';
import { PureNotePanel } from '../src/ui/pure-note-panel';
import { SettingsProjectBoards } from '../src/ui/settings-sync-methods';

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

function createMemoryVault(name = 'ExistingVault') {
  const root: MemoryFsDir = { kind: 'directory', name, children: new Map() };

  function wrapFile(file: MemoryFsFile): VaultFileHandle {
    return {
      kind: 'file',
      name: file.name,
      async getFile() { return { async text() { return file.content; } }; },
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
    const parts = relPath.split('/').filter(Boolean);
    let node: MemoryFsDir | MemoryFsFile | undefined = root;
    for (const part of parts) {
      if (!node || node.kind !== 'directory') return undefined;
      node = node.children.get(part);
    }
    return node?.kind === 'file' ? node.content : undefined;
  }

  return { handle: wrapDir(root), readPath };
}

// Node's structuredClone (used by fake-indexeddb) cannot clone plain JS functions on mock VaultDirectoryHandle
// (unlike Chrome's native FileSystemDirectoryHandle), so intercept only the 'obsidian-vault' handle row in tests.
function stubVaultHandleStorage() {
  let storedHandle: VaultDirectoryHandle | undefined;
  const origPut = db.localHandles.put.bind(db.localHandles);
  const origGet = db.localHandles.get.bind(db.localHandles);
  const origDelete = db.localHandles.delete.bind(db.localHandles);
  vi.spyOn(db.localHandles, 'put').mockImplementation(((item: { id: string; value: unknown }) => {
    if (item.id === 'obsidian-vault') {
      storedHandle = item.value as VaultDirectoryHandle;
      return Promise.resolve('obsidian-vault');
    }
    return origPut(item as never);
  }) as typeof db.localHandles.put);
  vi.spyOn(db.localHandles, 'get').mockImplementation(((key: string) => {
    if (key === 'obsidian-vault') {
      return Promise.resolve(storedHandle ? { id: 'obsidian-vault', value: storedHandle } : undefined);
    }
    return origGet(key as never);
  }) as typeof db.localHandles.get);
  vi.spyOn(db.localHandles, 'delete').mockImplementation(((key: string) => {
    if (key === 'obsidian-vault') {
      storedHandle = undefined;
      return Promise.resolve();
    }
    return origDelete(key as never);
  }) as typeof db.localHandles.delete);
}

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

const baseMeta = { summary: 'Summary', siteName: 'example.org', coverUrl: '', faviconUrl: '' };

afterEach(async () => {
  resetObsidianAutoSyncState();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(), db.settings.clear(),
    db.localHandles.clear(), db.diagnostics.clear(),
  ]);
});

describe('Initial Obsidian Vault connection modal, auto-backup, and note conflict UI', () => {
  it('shows 3-choice modal when both local and Vault have data, auto-downloads .dotmark.json backup before Vault overwrite, and supports Smart merge', async () => {
    const vault = createMemoryVault('SharedVault');

    // Seed Vault as Device A
    const boardA = await createProject('Vault Board');
    await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/vault-page', title: 'Vault Page' },
      { handwrittenMd: 'Vault note', displayMode: 'text' },
      boardA.id,
    );
    await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });

    // Switch to clean Device B with its own local board/page
    await Promise.all([db.projects.clear(), db.items.clear(), db.notes.clear(), db.localHandles.clear()]);
    const boardB = await createProject('Local Board');
    await savePage({ ...baseMeta, url: 'https://example.org/local-page', title: 'Local Page' }, boardB.id);

    const { document, window } = setupDom();
    stubVaultHandleStorage();
    vi.stubGlobal('showDirectoryPicker', vi.fn().mockResolvedValue(vault.handle));
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:obsidian-backup');
    const downloadedFiles: string[] = [];
    vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadedFiles.push(this.download);
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));

      // Open Data sync modal -> switch to Obsidian tab (last tab after GitHub / Git / WebDAV)
      const configureBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-sync-card"] button')!;
      await act(async () => configureBtn.click());
      const obsidianTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Obsidian')!;
      await act(async () => obsidianTab.click());

      // Click Choose Vault folder -> triggers initial choice modal because both sides have data!
      const chooseBtn = [...document.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Choose Vault')!;
      await act(async () => chooseBtn.click());

      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="initial-obsidian-sync-modal"]')).not.toBeNull();
      }, { timeout: 5000 });

      const modal = document.querySelector('[data-testid="initial-obsidian-sync-modal"]')!;
      // Default selection is Smart merge ('merge')
      const mergeRadio = modal.querySelector<HTMLInputElement>('input[value="merge"]')!;
      const vaultRadio = modal.querySelector<HTMLInputElement>('input[value="vault"]')!;
      const localRadio = modal.querySelector<HTMLInputElement>('input[value="local"]')!;
      expect(mergeRadio.checked).toBe(true);
      expect(vaultRadio.checked).toBe(false);
      expect(localRadio.checked).toBe(false);

      // Select 'Use Obsidian Vault' -> warning + 2-step backup-before-sync flow appears!
      await act(async () => vaultRadio.click());
      expect(modal.textContent).toContain('dotmark-pre-obsidian-sync-');
      expect(modal.textContent).toContain('.dotmark.json');
      expect(modal.textContent).toContain('Step 1:');

      const backupBtn = modal.querySelector<HTMLButtonElement>('[data-testid="sync-choice-backup-btn"]')!;
      const confirmBtn = modal.querySelector<HTMLButtonElement>('[data-testid="sync-choice-confirm-btn"]')!;
      expect(backupBtn.textContent).toBe('1. Download backup');
      expect(confirmBtn.textContent).toBe('2. Start sync');
      expect(confirmBtn.disabled).toBe(true);

      // Step 1: Download backup ONLY — must NOT run sync or close modal simultaneously.
      await act(async () => backupBtn.click());
      await vi.waitFor(() => {
        expect(modal.querySelector('[data-testid="sync-choice-backup-done"]')).not.toBeNull();
        expect(confirmBtn.disabled).toBe(false);
      }, { timeout: 5000 });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(downloadedFiles[0]).toMatch(/^dotmark-pre-obsidian-sync-.*\.dotmark\.json$/);
      // Local DB is STILL untouched prior to Step 2!
      expect((await listProjects()).map(p => p.name)).toEqual(['Local Board']);
      expect(document.querySelector('[data-testid="initial-obsidian-sync-modal"]')).not.toBeNull();

      // Step 2: Now click Start sync -> overwrites local DB without downloading backup a second time.
      await act(async () => confirmBtn.click());

      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="initial-obsidian-sync-modal"]')).toBeNull();
      }, { timeout: 5000 });

      // Verified: pre-sync .dotmark.json safety backup of local boards was downloaded once & persisted!
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      const safetyBackup = JSON.parse((await getPreObsidianSyncSafetyBackup())!);
      expect(safetyBackup.format).toBe('dotmark-export');
      expect(safetyBackup.items.map((i: { url: string }) => i.url)).toEqual(['https://example.org/local-page']);

      // Local DB now matches Vault baseline!
      expect((await listProjects()).map(p => p.name)).toEqual(['Vault Board']);
      expect((await db.items.toArray()).map(i => i.url)).toEqual(['https://example.org/vault-page']);
      expect(document.body.textContent).toContain(downloadedFiles[0]!);
      expect(document.body.textContent).toContain('Saved backup');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('supports Smart merge choice in initial Vault modal without deleting either side', async () => {
    const vault = createMemoryVault('MergeVault');

    const boardA = await createProject('Vault Board');
    await savePage({ ...baseMeta, url: 'https://example.org/v1', title: 'Vault Item' }, boardA.id);
    await exportToObsidianDirectory(vault.handle, 'DotMark', { clientId: 'dev-a' });

    await Promise.all([db.projects.clear(), db.items.clear(), db.notes.clear(), db.localHandles.clear()]);
    const boardB = await createProject('Local Board');
    await savePage({ ...baseMeta, url: 'https://example.org/l1', title: 'Local Item' }, boardB.id);

    const { document, window } = setupDom();
    stubVaultHandleStorage();
    vi.stubGlobal('showDirectoryPicker', vi.fn().mockResolvedValue(vault.handle));

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'zh-CN' })));
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="board-sync-card"] button')!.click());
      const obsidianTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Obsidian')!;
      await act(async () => obsidianTab.click());
      const chooseBtn = [...document.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === '选择 Vault')!;
      await act(async () => chooseBtn.click());

      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="initial-obsidian-sync-modal"]')).not.toBeNull();
      }, { timeout: 5000 });

      const modal = document.querySelector('[data-testid="initial-obsidian-sync-modal"]')!;
      expect(modal.textContent).toContain('智能合并（推荐）');

      // Pressing Escape dismisses only the initial-sync choice modal while keeping the outer Sync methods dialog open.
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(document.querySelector('[data-testid="initial-obsidian-sync-modal"]')).toBeNull();
      expect(document.querySelector('[aria-labelledby="sync-methods-modal-title"]')).not.toBeNull();

      // Re-trigger via Choose Vault folder and confirm Smart merge.
      await act(async () => chooseBtn.click());
      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="initial-obsidian-sync-modal"]')).not.toBeNull();
      }, { timeout: 5000 });

      const reopenedModal = document.querySelector('[data-testid="initial-obsidian-sync-modal"]')!;
      const confirmBtn = [...reopenedModal.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === '合并并同步')!;
      await act(async () => confirmBtn.click());

      await vi.waitFor(() => {
        expect(document.querySelector('[data-testid="initial-obsidian-sync-modal"]')).toBeNull();
      }, { timeout: 5000 });

      // Both Vault and Local boards & items are preserved!
      expect((await listProjects()).map(p => p.name).sort()).toEqual(['Local Board', 'Vault Board']);
      expect((await db.items.toArray()).map(i => i.url).sort()).toEqual([
        'https://example.org/l1',
        'https://example.org/v1',
      ]);
      const state = JSON.parse(vault.readPath(`DotMark/${OBSIDIAN_STATE_FILE}`)!);
      expect(state.items).toHaveLength(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('displays conflictCopyMd banner in BoardNoteDrawer and PureNotePanel and lets user append or dismiss it', async () => {
    const { item, note } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/conflict-note', title: 'Conflict Note' },
      { handwrittenMd: 'Primary version', displayMode: 'text' },
    );
    await db.notes.update(note.id, { conflictCopyMd: 'Displaced version from peer' });
    const conflicted = (await getItemNote(item.id))!;

    const { document } = setupDom();
    const root = createRoot(document.getElementById('root')!);
    try {
      // 1. Test BoardNoteDrawer append resolution
      await act(async () => root.render(createElement(BoardNoteDrawer, {
        item,
        note: conflicted,
        messages: boardMessages.en,
        onClose: () => {},
        onOpen: () => {},
        onSave: async () => {},
        onResolveConflict: async (handwrittenMd, displayMode) => {
          await resolveItemNoteConflict(item.id, { handwrittenMd, displayMode });
        },
      })));

      const banner = document.querySelector('[data-testid="note-conflict-banner"]')!;
      expect(banner).not.toBeNull();
      expect(banner.textContent).toContain('Displaced version from peer');

      const appendBtn = [...banner.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Append')!;
      await act(async () => appendBtn.click());

      const afterAppend = (await getItemNote(item.id))!;
      expect(afterAppend.conflictCopyMd).toBeNull();
      expect(afterAppend.handwrittenMd).toContain('Primary version');
      expect(afterAppend.handwrittenMd).toContain('Displaced version from peer');
      expect(afterAppend.fieldClock?.conflictCopyMd).toBeTruthy();

      // 2. Test PureNotePanel dismiss resolution
      await db.notes.update(note.id, { conflictCopyMd: 'Another conflict copy' });
      const conflicted2 = (await getItemNote(item.id))!;
      await act(async () => root.render(createElement(PureNotePanel, {
        note: conflicted2,
        messages: messages['zh-CN'],
        onBack: () => {},
        onSave: async () => {},
        onResolveConflict: async (handwrittenMd, displayMode) => {
          await resolveItemNoteConflict(item.id, { handwrittenMd, displayMode });
        },
      })));

      const pureBanner = document.querySelector('[data-testid="note-conflict-banner"]')!;
      expect(pureBanner.textContent).toContain('Another conflict copy');
      const dismissBtn = [...pureBanner.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === '忽略副本')!;
      await act(async () => dismissBtn.click());

      const afterDismiss = (await getItemNote(item.id))!;
      expect(afterDismiss.conflictCopyMd).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('ignores late async Obsidian Vault resolution and rejection after SettingsProjectBoards unmounts', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const vault = createMemoryVault('PendingVault');
    let resolvePicker!: (handle: VaultDirectoryHandle) => void;
    let rejectPicker!: (error: Error) => void;

    try {
      stubVaultHandleStorage();

      // 1. Resolve pending showDirectoryPicker after unmount & DOM teardown
      const pendingResolve = new Promise<VaultDirectoryHandle>(resolve => {
        resolvePicker = resolve;
      });
      const { document } = setupDom();
      vi.stubGlobal('showDirectoryPicker', vi.fn().mockReturnValue(pendingResolve));

      const root = createRoot(document.getElementById('root')!);
      await act(async () => root.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="board-sync-card"] button')!.click());
      await act(async () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Obsidian')!.click());
      const chooseBtn = [...document.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Choose Vault')!;
      await act(async () => chooseBtn.click());

      // Unmount and tear down DOM globals while picker promise is still in flight
      await act(async () => root.unmount());
      vi.unstubAllGlobals();

      resolvePicker(vault.handle);
      await new Promise(resolve => setTimeout(resolve, 30));

      // 2. Reject pending showDirectoryPicker after unmount & DOM teardown (exercises catch + finally guards)
      const pendingReject = new Promise<VaultDirectoryHandle>((_resolve, reject) => {
        rejectPicker = reject;
      });
      const dom2 = setupDom();
      vi.stubGlobal('showDirectoryPicker', vi.fn().mockReturnValue(pendingReject));

      const root2 = createRoot(dom2.document.getElementById('root')!);
      await act(async () => root2.render(createElement(SettingsProjectBoards, { locale: 'en' })));
      await act(async () => dom2.document.querySelector<HTMLButtonElement>('[data-testid="board-sync-card"] button')!.click());
      await act(async () => [...dom2.document.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        .find(btn => btn.textContent === 'Obsidian')!.click());
      const chooseBtn2 = [...dom2.document.querySelectorAll<HTMLButtonElement>('button')]
        .find(btn => btn.textContent === 'Choose Vault')!;
      await act(async () => chooseBtn2.click());

      await act(async () => root2.unmount());
      vi.unstubAllGlobals();

      rejectPicker(new Error('late vault failure'));
      await new Promise(resolve => setTimeout(resolve, 30));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
