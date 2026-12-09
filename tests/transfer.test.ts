import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  changeSettings, createProject, getItemNote, getSettings, listPurgeTombstones, saveItemNote, savePage,
  savePageWithNote, trackScroll, updateSavedPage,
} from '../src/core/db/library';
import { getLocalBookmarksStore, mergeIntoLocalBookmarksStore } from '../src/core/sync/bookmarks';
import {
  exportBookmarkHtml, exportDotMarkJson, importBookmarkHtml, importDotMarkJson, parseBookmarkHtml, parseDotMarkJson,
} from '../src/core/sync/transfer';

afterEach(async () => {
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(),
    db.settings.clear(), db.localSecrets.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const baseMeta = { summary: 'Intro summary', siteName: 'example.org', coverUrl: 'https://example.org/cover.jpg', faviconUrl: '' };

describe('Project Board .dotmark.json v2 and Browser Bookmarks HTML transfer', () => {
  it('exports .dotmark.json v2 without scrollY/localSecrets and destructively clears & replaces boards on restore', async () => {
    const project = await createProject('Design Systems', 'Tokens & guidelines');
    const { item, note } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/article?utm_medium=email', title: 'Liquid Glass' },
      { handwrittenMd: '## Key Takeaways\n\n- Contrast first\n- Clean shadows', displayMode: 'rich' },
      project.id,
    );
    await db.notes.update(note.id, {
      aiSummaryMd: 'Concise AI summary of Liquid Glass.',
      anchors: [{
        blockId: 'b1',
        point: 'Contrast ratio',
        exactQuote: 'Contrast first',
        textFragmentUrl: 'https://example.org/article#:~:text=Contrast%20first',
      }],
    });
    await trackScroll(item.id, item.url, 1480);
    await db.localSecrets.put({
      id: 'ai', provider: 'openai', apiKey: 'sk-never-export-me', baseUrl: 'https://api.openai.com', model: 'gpt-4o',
    });
    await changeSettings({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });

    const snapshot = await exportDotMarkJson({ includePreferences: true });
    const serialized = JSON.stringify(snapshot);
    expect(snapshot.format).toBe('dotmark-export');
    expect(snapshot.version).toBe(2);
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.notes).toHaveLength(1);
    expect(snapshot.notes[0]).toMatchObject({
      itemId: item.id,
      handwrittenMd: '## Key Takeaways\n\n- Contrast first\n- Clean shadows',
      aiSummaryMd: 'Concise AI summary of Liquid Glass.',
      displayMode: 'rich',
    });
    expect(snapshot.notes[0]!.anchors).toHaveLength(1);
    expect(snapshot.settings).toEqual({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });
    expect(serialized).not.toContain('sk-never-export-me');
    expect(serialized).not.toContain('scrollY');
    expect(serialized).not.toContain('1480');

    // Mutate current library with extra data & edits that are NOT in the backup.
    const extraProject = await createProject('Temporary Project');
    const { item: extraItem, note: extraNote } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/extra-only', title: 'Extra Only' },
      { handwrittenMd: 'Will be cleared on restore', displayMode: 'text' },
      extraProject.id,
    );
    await updateSavedPage(item.id, { title: 'Modified Title Before Restore' });
    await saveItemNote(item.id, { handwrittenMd: 'Local draft to overwrite', displayMode: 'text' });
    await changeSettings({ language: 'en', theme: 'light', defaultSort: 'time' });

    // Invalid payload MUST fail before clearing any existing data.
    await expect(importDotMarkJson('{bad json')).rejects.toThrow('INVALID_JSON');
    expect(await db.items.count()).toBe(2);
    expect(await db.projects.count()).toBe(2);

    // Restoring the backup clears all existing boards/items/notes and restores ONLY the backup contents.
    const restored = await importDotMarkJson(serialized);
    expect(restored).toMatchObject({
      projectsRestored: 1,
      itemsRestored: 1,
      itemsSkipped: 0,
      notesRestored: 1,
      clearedProjects: 2,
      clearedItems: 2,
      clearedNotes: 2,
      preferencesApplied: true,
    });
    expect(await db.projects.count()).toBe(1);
    expect(await db.items.count()).toBe(1);
    expect(await db.notes.count()).toBe(1);
    expect(await db.projects.get(extraProject.id)).toBeUndefined();
    expect(await db.items.get(extraItem.id)).toBeUndefined();
    expect(await db.notes.get(extraNote.id)).toBeUndefined();

    const restoredItem = (await db.items.toArray())[0]!;
    expect(restoredItem.title).toBe('Liquid Glass');
    expect(restoredItem.scrollY).toBe(0);
    const restoredNote = await getItemNote(restoredItem.id);
    expect(restoredNote?.handwrittenMd).toContain('Contrast first');
    expect(restoredNote?.aiSummaryMd).toBe('Concise AI summary of Liquid Glass.');
    expect(restoredNote?.anchors).toHaveLength(1);
    expect(restoredNote?.conflictCopyMd ?? null).toBeNull();
    expect(await getSettings()).toMatchObject({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });
    // Local secrets remain untouched by board restore.
    expect((await db.localSecrets.get('ai'))?.apiKey).toBe('sk-never-export-me');

    // PurgeTombstones were recorded for cleared entities not present in the backup, and NOT for restored entities.
    const tombstones = await listPurgeTombstones();
    expect(tombstones.some(t => t.entity === 'projects' && t.id === extraProject.id)).toBe(true);
    expect(tombstones.some(t => t.entity === 'items' && t.id === extraItem.id)).toBe(true);
    expect(tombstones.some(t => t.entity === 'notes' && t.id === extraNote.id)).toBe(true);
    expect(tombstones.some(t => t.entity === 'items' && t.id === item.id)).toBe(false);
    expect(tombstones.some(t => t.entity === 'projects' && t.id === project.id)).toBe(false);
  });

  it('restores archived state cleanly from backup and preserves nested user folder names in HTML', async () => {
    const saved = await savePage({ ...baseMeta, url: 'https://example.org/archived-restore', title: 'Archived Restore' });
    await db.items.update(saved.id, { archivedAt: 1_750_000_000_000 });
    const exported = await exportDotMarkJson();
    await db.items.update(saved.id, { deletedAt: 1_750_000_050_000 });

    const restored = await importDotMarkJson(JSON.stringify(exported));
    expect(restored.itemsRestored).toBe(1);
    const item = await db.items.get(saved.id);
    expect(item?.deletedAt).toBeNull();
    expect(item?.archivedAt).toBe(1_750_000_000_000);

    // Nested folders named "DotMark", "Bookmarks", or "Other Bookmarks" inside a user folder are preserved.
    const parsed = parseBookmarkHtml(`
      <!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">Bookmarks Bar</H3>
        <DL><p>
          <DT><H3>Work</H3>
          <DL><p>
            <DT><H3>DotMark</H3>
            <DL><p>
              <DT><A HREF="https://example.org/nested-dotmark">Nested DotMark</A>
            </DL><p>
            <DT><H3>Other Bookmarks</H3>
            <DL><p>
              <DT><A HREF="https://example.org/nested-other">Nested Other</A>
            </DL><p>
          </DL><p>
        </DL><p>
      </DL><p>
    `);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ rootFolder: 'bookmarks-bar', folderPath: ['Work', 'DotMark'] });
    expect(parsed[1]).toMatchObject({ rootFolder: 'bookmarks-bar', folderPath: ['Work', 'Other Bookmarks'] });
  });

  it('remains backward-compatible with v1 .dotmark.json payloads and rejects invalid payloads', async () => {
    await savePage({ ...baseMeta, url: 'https://example.org/to-be-cleared', title: 'Old Page' });
    const v1Raw = JSON.stringify({
      format: 'dotmark-export',
      version: 1,
      exportedAt: '2026-12-07T00:00:00.000Z',
      projects: [{ id: 'p1', name: 'Legacy Board' }],
      items: [{ id: 'i1', url: 'https://example.org/legacy', title: 'Legacy Page', projectId: 'p1' }],
    });
    const result = await importDotMarkJson(v1Raw);
    expect(result).toMatchObject({ projectsRestored: 1, itemsRestored: 1, notesRestored: 0, clearedItems: 1 });
    expect(await db.items.count()).toBe(1);
    expect((await db.items.toArray())[0]?.title).toBe('Legacy Page');

    expect(() => parseDotMarkJson('{bad json')).toThrow('INVALID_JSON');
    expect(() => parseDotMarkJson(JSON.stringify({ format: 'other', version: 2 }))).toThrow('INVALID_FORMAT');
    expect(() => parseDotMarkJson(JSON.stringify({ format: 'dotmark-export', version: 99, projects: [], items: [] })))
      .toThrow('UNSUPPORTED_VERSION');
  });

  it('destructively replaces local bookmark store on HTML restore with tombstones while keeping Project Boards isolated', async () => {
    // Seed a Project Board item that must NEVER leak into HTML bookmark export or be cleared by bookmark restore.
    const project = await createProject('Private Project Board');
    await savePage({ ...baseMeta, url: 'https://board-only.example.org/card', title: 'Board Secret Card' }, project.id);

    // Seed local bookmark store with nested folders and HTML entities.
    await mergeIntoLocalBookmarksStore([
      { title: 'A & <B> "Quoted"', url: 'https://example.org/a?x=1&y=2', folderPath: ['Docs & Tools', 'Specs'], chromeBookmarkId: 'cb-1' },
      { title: 'Loose Bookmark', url: 'https://example.org/loose', folderPath: [], chromeBookmarkId: 'cb-2' },
    ]);

    const html = await exportBookmarkHtml();
    expect(html).toContain('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(html).toContain('Docs &amp; Tools');
    expect(html).toContain('Specs');
    expect(html).toContain('A &amp; &lt;B&gt; &quot;Quoted&quot;');
    expect(html).not.toContain('board-only.example.org');
    expect(html).not.toContain('Board Secret Card');

    // Add an extra bookmark that is NOT in the exported HTML backup.
    await mergeIntoLocalBookmarksStore([
      { title: 'Extra Local Bookmark', url: 'https://example.org/extra', folderPath: [], chromeBookmarkId: 'cb-3' },
    ]);
    expect((await getLocalBookmarksStore()).bookmarks.filter(e => e.deletedAt === null)).toHaveLength(3);

    // Invalid HTML MUST fail without clearing existing bookmarks.
    await expect(importBookmarkHtml('<html><body>invalid</body></html>')).rejects.toThrow('INVALID_HTML');
    expect((await getLocalBookmarksStore()).bookmarks.filter(e => e.deletedAt === null)).toHaveLength(3);

    // Restoring the HTML backup clears Extra Local Bookmark (tombstoned for sync) and restores ONLY the 2 backed-up entries.
    const replaced = await importBookmarkHtml(html);
    expect(replaced).toMatchObject({ restored: 2, removed: 1, skipped: 0, total: 2 });

    const store = await getLocalBookmarksStore();
    const active = store.bookmarks.filter(entry => entry.deletedAt === null);
    expect(active).toHaveLength(2);
    expect(active.find(entry => entry.url.includes('x=1&y=2'))).toMatchObject({
      title: 'A & <B> "Quoted"',
      folderPath: ['Docs & Tools', 'Specs'],
      chromeBookmarkId: 'cb-1',
    });
    const tombstonedExtra = store.bookmarks.find(entry => entry.url === 'https://example.org/extra');
    expect(tombstonedExtra?.deletedAt).not.toBeNull();
    expect(tombstonedExtra?.chromeBookmarkId).toBe('cb-3');
    // Project Boards remain 100% untouched.
    expect(await db.items.count()).toBe(1);
    expect(await db.projects.count()).toBe(1);

    // Parses external browser HTML with standard wrapper roots and ignores javascript: links.
    const parsed = parseBookmarkHtml(`
      <!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><H3>Bookmarks Bar</H3>
        <DL><p>
          <DT><A HREF="javascript:alert(1)">Bad</A>
          <DT><A HREF="https://example.org/root" ADD_DATE="1700000000">Root Link</A>
          <DT><H3>Reading List</H3>
          <DL><p>
            <DT><A HREF="https://example.org/nested" ADD_DATE="1700000100">Nested Link</A>
          </DL><p>
        </DL><p>
      </DL><p>
    `);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ url: 'https://example.org/root', folderPath: [], addedAt: 1700000000000 });
    expect(parsed[1]).toMatchObject({ url: 'https://example.org/nested', folderPath: ['Reading List'] });
  });

  it('falls back to authorized Chrome bookmark tree when local bookmark store is empty during HTML export', async () => {
    await savePage({ ...baseMeta, url: 'https://board-only.example.org/x', title: 'Do Not Export' });
    const getTree = vi.fn().mockResolvedValue([{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bookmarks Bar',
        syncing: false,
        children: [
          { id: '10', parentId: '1', title: 'Chrome Home', url: 'https://chrome-tree.example.org', syncing: false },
          {
            id: '11',
            parentId: '1',
            title: 'Work',
            syncing: false,
            children: [
              { id: '12', parentId: '11', title: 'Work Doc', url: 'https://work.example.org/doc', syncing: false },
            ],
          },
        ],
      }],
    }]);
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockResolvedValue(true) },
      bookmarks: { getTree },
    });

    const html = await exportBookmarkHtml();
    expect(getTree).toHaveBeenCalledTimes(1);
    expect(html).toContain('Chrome Home');
    expect(html).toContain('Work Doc');
    expect(html).not.toContain('Do Not Export');
  });

  it('resets local bookmark store AND clears/overwrites browser bookmarks when bookmarksApi is provided to importBookmarkHtml', async () => {
    // Seed an existing local bookmark that is NOT in the backup, plus a board item that must stay untouched.
    await savePage({ ...baseMeta, url: 'https://board-only.example.org/stay', title: 'Stay On Board' });
    await mergeIntoLocalBookmarksStore([
      { title: 'Old Local Only', url: 'https://old-local.example.org', folderPath: [] },
    ]);

    // Build an in-memory Chrome bookmarks tree with existing bookmarks that must be deleted & overwritten.
    type MockNode = chrome.bookmarks.BookmarkTreeNode & { children?: MockNode[] };
    const bar: MockNode = {
      id: '1',
      parentId: '0',
      title: 'Bookmarks Bar',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [
        { id: 'old-1', parentId: '1', title: 'Old Chrome Root', url: 'https://old-chrome.example.org/1', syncing: false },
        {
          id: 'old-dir',
          parentId: '1',
          title: 'Legacy Folder',
          syncing: false,
          children: [
            { id: 'old-2', parentId: 'old-dir', title: 'Old Nested', url: 'https://old-chrome.example.org/2', syncing: false },
          ],
        },
      ],
    };
    const other: MockNode = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] };
    const byId = new Map<string, MockNode>([
      ['1', bar], ['2', other],
      ['old-1', bar.children![0]!],
      ['old-dir', bar.children![1]!],
      ['old-2', bar.children![1]!.children![0]!],
    ]);
    let nextId = 100;
    const removeNode = (id: string) => {
      const node = byId.get(id);
      if (!node) return;
      const parent = node.parentId ? byId.get(node.parentId) : undefined;
      if (parent?.children) parent.children = parent.children.filter(child => child.id !== id);
      const prune = (target: MockNode) => {
        byId.delete(target.id);
        for (const child of target.children ?? []) prune(child);
      };
      prune(node);
    };
    const bookmarksApi = {
      getTree: vi.fn(async () => [{ id: '0', title: '', syncing: false, children: [bar, other] }]),
      remove: vi.fn(async (id: string) => { removeNode(id); }),
      removeTree: vi.fn(async (id: string) => { removeNode(id); }),
      create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
        const id = String(++nextId);
        const parent = byId.get(details.parentId ?? '1')!;
        const created: MockNode = {
          id,
          parentId: parent.id,
          title: details.title ?? '',
          ...(details.url ? { url: details.url } : { children: [] }),
          syncing: false,
        };
        parent.children ??= [];
        parent.children.push(created);
        byId.set(id, created);
        return created;
      }),
    } as unknown as typeof chrome.bookmarks;

    const backupHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">Bookmarks Bar</H3>
        <DL><p>
          <DT><A HREF="https://restored.example.org/home">Restored Home</A>
          <DT><H3>Specs</H3>
          <DL><p>
            <DT><A HREF="https://restored.example.org/spec">Restored Spec</A>
          </DL><p>
        </DL><p>
      </DL><p>`;

    const result = await importBookmarkHtml(backupHtml, { bookmarksApi });
    expect(result).toMatchObject({
      restored: 2,
      removed: 1,
      skipped: 0,
      total: 2,
      browserSynced: true,
      browserRemoved: 2,
      browserCreated: 2,
    });

    // Step 1 verified: local bookmark store contains ONLY the 2 restored bookmarks (old local entry is tombstoned).
    const store = await getLocalBookmarksStore();
    const active = store.bookmarks.filter(entry => entry.deletedAt === null);
    expect(active).toHaveLength(2);
    expect(active.map(entry => entry.title)).toEqual(['Restored Home', 'Restored Spec']);
    expect(active.every(entry => Boolean(entry.chromeBookmarkId))).toBe(true);
    expect(store.bookmarks.find(entry => entry.url === 'https://old-local.example.org')?.deletedAt).not.toBeNull();

    // Step 2 verified: browser tree had old bookmarks/folders deleted and ONLY the restored bookmarks/folder created.
    expect(byId.has('old-1')).toBe(false);
    expect(byId.has('old-2')).toBe(false);
    expect(byId.has('old-dir')).toBe(false);
    expect(bar.children?.map(child => child.title)).toEqual(['Restored Home', 'Specs']);
    expect(bar.children?.[1]?.children?.map(child => child.title)).toEqual(['Restored Spec']);

    // Project Board item remains untouched.
    expect(await db.items.count()).toBe(1);
  });
});
