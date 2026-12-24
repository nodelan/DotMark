import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getPrivateBookmarkFolderIds, getPrivateProjectIds, setPrivateBookmarkFolder, setPrivateProject,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  changeSettings, createBoardGroup, createProject, getAiSecret, getItemNote, getSettings, listBoardGroups, listProjects, listPurgeTombstones,
  moveSavedPage, moveSavedPagesToGroup, saveItemNote, savePage, savePageWithNote, setBoardGroupCollapsed,
  setSavedPagesDashboard, sortSavedPages, trackScroll, trashSavedPage, updateSavedPage,
} from '../src/core/db/library';
import { getLocalBookmarksStore, mergeIntoLocalBookmarksStore } from '../src/core/sync/bookmarks';
import {
  exportBookmarkHtml, exportDotMarkJson, importBookmarkHtml, importDotMarkJson, parseBookmarkHtml,
  parseBookmarkHtmlTree, parseDotMarkJson,
} from '../src/core/sync/transfer';
import { previewBookmarkHtmlFile } from '../src/ui/settings-transfer-helpers';

afterEach(async () => {
  await Promise.all([
    db.projects.clear(), db.boardGroups.clear(), db.items.clear(), db.notes.clear(),
    db.settings.clear(), db.localSecrets.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const baseMeta = { summary: 'Intro summary', siteName: 'example.org', coverUrl: 'https://example.org/cover.jpg', faviconUrl: '' };

describe('Project Board .dotmark.json v3 and Browser Bookmarks HTML transfer', () => {
  it('exports .dotmark.json v3 without scrollY/localSecrets and destructively clears & replaces boards on restore', async () => {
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
    await setSavedPagesDashboard([item.id], true);
    await db.localSecrets.put({
      id: 'ai', provider: 'openai', apiKey: 'sk-never-export-me', baseUrl: 'https://api.openai.com', model: 'gpt-4o',
    });
    await changeSettings({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });

    const snapshot = await exportDotMarkJson({ includePreferences: true });
    const serialized = JSON.stringify(snapshot);
    expect(snapshot.format).toBe('dotmark-export');
    expect(snapshot.version).toBe(3);
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.items[0]).toMatchObject({ inDashboard: true, projectId: project.id });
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
    await setSavedPagesDashboard([item.id], false);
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
    expect(restoredItem).toMatchObject({ inDashboard: true, projectId: project.id });
    expect(restoredItem.scrollY).toBe(0);
    const restoredNote = await getItemNote(restoredItem.id);
    expect(restoredNote?.handwrittenMd).toContain('Contrast first');
    expect(restoredNote?.aiSummaryMd).toBe('Concise AI summary of Liquid Glass.');
    expect(restoredNote?.anchors).toHaveLength(1);
    expect(restoredNote?.conflictCopyMd ?? null).toBeNull();
    expect(await getSettings()).toMatchObject({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });
    // Local secrets remain untouched by board restore.
    expect((await getAiSecret())?.apiKey).toBe('sk-never-export-me');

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
    expect((await db.items.toArray())[0]?.inDashboard).toBeUndefined();

    // Backward-compatible with v2 payloads (no boardGroups / groupId)
    const v2Raw = JSON.stringify({
      format: 'dotmark-export',
      version: 2,
      exportedAt: '2026-12-10T00:00:00.000Z',
      projects: [{ id: 'p2', name: 'V2 Board' }],
      items: [{ id: 'i2', url: 'https://example.org/v2', title: 'V2 Page', projectId: 'p2', inDashboard: true }],
    });
    const v2Res = await importDotMarkJson(v2Raw);
    expect(v2Res).toMatchObject({ projectsRestored: 1, itemsRestored: 1, groupsRestored: 0 });
    expect((await db.items.toArray())[0]).toMatchObject({ title: 'V2 Page', inDashboard: true });
    expect((await db.items.toArray())[0]?.groupId).toBeUndefined();
  });

  it('round-trips boardGroups (including 0/negative sortOrder, collapsed state, item groupId) and records group PurgeTombstones', async () => {
    const project = await createProject('Research');
    const g1 = await createBoardGroup(project.id, 'Core');
    const g2 = await createBoardGroup(project.id, 'Extra');
    await db.boardGroups.update(g1.id, { sortOrder: -5 });
    await db.boardGroups.update(g2.id, { sortOrder: 0 });
    await setBoardGroupCollapsed(g2.id, true);
    const item = await savePage({ ...baseMeta, url: 'https://example.org/grouped', title: 'Grouped Doc' }, project.id);
    await moveSavedPagesToGroup([item.id], g1.id);

    const exported = await exportDotMarkJson();
    expect(exported.version).toBe(3);
    expect(exported.boardGroups?.map(g => ({ id: g.id, sortOrder: g.sortOrder, collapsed: g.collapsed }))).toEqual([
      { id: g1.id, sortOrder: -5, collapsed: false },
      { id: g2.id, sortOrder: 0, collapsed: true },
    ]);
    expect(exported.items[0]?.groupId).toBe(g1.id);

    // Add an extra group not in the backup, then restore and verify purge tombstone + full structure fidelity.
    const extraGroup = await createBoardGroup(project.id, 'WillBeCleared');
    const restored = await importDotMarkJson(JSON.stringify(exported));
    expect(restored.groupsRestored).toBe(2);
    expect(restored.clearedGroups).toBe(3);
    const groupsAfter = await listBoardGroups(project.id);
    expect(groupsAfter.map(g => ({ id: g.id, name: g.name, sortOrder: g.sortOrder, collapsed: g.collapsed }))).toEqual([
      { id: g1.id, name: 'Core', sortOrder: -5, collapsed: false },
      { id: g2.id, name: 'Extra', sortOrder: 0, collapsed: true },
    ]);
    expect((await db.items.get(item.id))?.groupId).toBe(g1.id);
    const tombstones = await listPurgeTombstones();
    expect(tombstones.some(t => t.entity === 'boardGroups' && t.id === extraGroup.id)).toBe(true);
    expect(tombstones.some(t => t.entity === 'boardGroups' && t.id === g1.id)).toBe(false);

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

  it('imports real Chrome-exported HTML preserving exact interleaved folder/link order, empty folders, and Chrome Other Bookmarks layout, then re-exports in Chrome-standard HTML', async () => {
    type MockNode = chrome.bookmarks.BookmarkTreeNode & { children?: MockNode[] };
    const bar: MockNode = { id: '1', parentId: '0', title: '书签栏', folderType: 'bookmarks-bar', syncing: false, children: [] };
    const other: MockNode = { id: '2', parentId: '0', title: '其他书签', folderType: 'other', syncing: false, children: [] };
    const byId = new Map<string, MockNode>([['1', bar], ['2', other]]);
    let nextId = 200;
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

    // Authentic Chrome bookmark HTML export: localized Bookmarks Bar with PERSONAL_TOOLBAR_FOLDER="true",
    // ICON data URI, interleaved top/middle/bottom folders, empty folders, and Other Bookmarks children
    // emitted directly under outer <DL><p> (without an <H3>Other Bookmarks</H3> wrapper).
    const chromeExportHtml = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<!-- This is an automatically generated file.
     It will be read and overwritten.
     DO NOT EDIT! -->
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1700000000" LAST_MODIFIED="1700000500" PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
    <DL><p>
        <DT><A HREF="https://example.org/top" ADD_DATE="1700000010" ICON="data:image/png;base64,iVBORw0KGgo=">顶部书签</A>
        <DT><H3 ADD_DATE="1700000020" LAST_MODIFIED="1700000025">中间文件夹</H3>
        <DL><p>
            <DT><A HREF="https://example.org/mid-1" ADD_DATE="1700000021">中间1</A>
            <DT><H3 ADD_DATE="1700000022" LAST_MODIFIED="1700000022">空子文件夹</H3>
            <DL><p>
            </DL><p>
            <DT><A HREF="https://example.org/mid-2" ADD_DATE="1700000023">中间2</A>
        </DL><p>
        <DT><A HREF="https://example.org/between" ADD_DATE="1700000030">夹在中间的书签</A>
        <DT><H3 ADD_DATE="1700000040" LAST_MODIFIED="1700000040">底部空文件夹</H3>
        <DL><p>
        </DL><p>
        <DT><H3 ADD_DATE="1700000050" LAST_MODIFIED="1700000051">底部文件夹</H3>
        <DL><p>
            <DT><A HREF="https://example.org/bottom-nested" ADD_DATE="1700000051">底部内嵌</A>
        </DL><p>
        <DT><A HREF="https://example.org/bottom" ADD_DATE="1700000060">最底书签</A>
    </DL><p>
    <DT><A HREF="https://example.org/other-top" ADD_DATE="1700000070">其他根书签</A>
    <DT><H3 ADD_DATE="1700000080" LAST_MODIFIED="1700000081">其他中间文件夹</H3>
    <DL><p>
        <DT><A HREF="https://example.org/other-mid" ADD_DATE="1700000081">其他内嵌</A>
    </DL><p>
    <DT><A HREF="https://example.org/other-bottom" ADD_DATE="1700000090">其他底部书签</A>
</DL><p>`;

    // Preview counts all 9 bookmarks and all 5 folders (including the 2 empty folders).
    expect(previewBookmarkHtmlFile(chromeExportHtml)).toEqual({
      bookmarkCount: 9,
      folderCount: 5,
    });

    const result = await importBookmarkHtml(chromeExportHtml, { bookmarksApi });
    expect(result).toMatchObject({
      restored: 9,
      browserSynced: true,
      browserCreated: 9,
    });

    // Exact interleaved order + empty folders reconstructed in Bookmarks Bar.
    expect(bar.children?.map(node => node.title)).toEqual([
      '顶部书签',
      '中间文件夹',
      '夹在中间的书签',
      '底部空文件夹',
      '底部文件夹',
      '最底书签',
    ]);
    const middleFolder = bar.children?.[1];
    expect(middleFolder?.children?.map(node => node.title)).toEqual(['中间1', '空子文件夹', '中间2']);
    expect(middleFolder?.children?.[1]?.children).toEqual([]);
    expect(bar.children?.[3]?.children).toEqual([]);
    expect(bar.children?.[4]?.children?.map(node => node.title)).toEqual(['底部内嵌']);

    // Exact interleaved order reconstructed in Other Bookmarks (no extra "Other Bookmarks" wrapper folder).
    expect(other.children?.map(node => node.title)).toEqual([
      '其他根书签',
      '其他中间文件夹',
      '其他底部书签',
    ]);
    expect(other.children?.[1]?.children?.map(node => node.title)).toEqual(['其他内嵌']);

    // Re-exporting produces Chrome-standard HTML (no Base64 icon, no redundant Other Bookmarks wrapper)
    // and round-trips to the exact same ordered tree.
    const reExported = await exportBookmarkHtml(bookmarksApi);
    expect(reExported).toContain('PERSONAL_TOOLBAR_FOLDER="true"');
    expect(reExported).not.toContain('data:image/png;base64');
    expect(reExported).not.toContain('>Other Bookmarks</H3>');
    expect(reExported.indexOf('顶部书签')).toBeLessThan(reExported.indexOf('中间文件夹'));
    expect(reExported.indexOf('中间文件夹')).toBeLessThan(reExported.indexOf('夹在中间的书签'));
    expect(reExported.indexOf('夹在中间的书签')).toBeLessThan(reExported.indexOf('底部空文件夹'));
    expect(reExported.indexOf('底部空文件夹')).toBeLessThan(reExported.indexOf('底部文件夹'));
    expect(reExported.indexOf('底部文件夹')).toBeLessThan(reExported.indexOf('最底书签'));

    const reparsed = parseBookmarkHtmlTree(reExported);
    expect(reparsed.folderCount).toBe(5);
    expect(reparsed.tree.roots['bookmarks-bar']?.map(node => node.title)).toEqual([
      '顶部书签',
      '中间文件夹',
      '夹在中间的书签',
      '底部空文件夹',
      '底部文件夹',
      '最底书签',
    ]);
    expect(reparsed.tree.roots.other?.map(node => node.title)).toEqual([
      '其他根书签',
      '其他中间文件夹',
      '其他底部书签',
    ]);

    // Simulate user dragging a folder to the top in Chrome directly, then clicking Backup:
    // because sync is active and bookmarks permission is granted, exportBookmarkHtml captures live Chrome order.
    const movedBottomFolder = bar.children!.splice(4, 1)[0]!;
    bar.children!.unshift(movedBottomFolder);
    vi.stubGlobal('chrome', {
      permissions: { contains: vi.fn().mockResolvedValue(true) },
      bookmarks: bookmarksApi,
    });
    const liveExported = await exportBookmarkHtml();
    expect(parseBookmarkHtmlTree(liveExported).tree.roots['bookmarks-bar']?.map(node => node.title)).toEqual([
      '底部文件夹',
      '顶部书签',
      '中间文件夹',
      '夹在中间的书签',
      '底部空文件夹',
      '最底书签',
    ]);
  });

  it('preserves exact board order (pinned, empty, archived, zero/negative sortOrder) and custom card order across .dotmark.json backup and restore', async () => {
    const pinnedBoard = await createProject('Pinned First');
    const emptyBoard = await createProject('Empty Middle');
    const normalBoard = await createProject('Normal Last');
    const archivedBoard = await createProject('Archived Board');

    await db.projects.update(pinnedBoard.id, { pinned: true, sortOrder: 50 });
    await db.projects.update(emptyBoard.id, { pinned: false, sortOrder: 0 });
    await db.projects.update(normalBoard.id, { pinned: false, sortOrder: 10 });
    await db.projects.update(archivedBoard.id, { pinned: false, sortOrder: -5, archivedAt: 1_750_000_000_000 });

    const cardA = await savePage({ ...baseMeta, url: 'https://example.org/order-a', title: 'Card A' }, pinnedBoard.id);
    const cardB = await savePage({ ...baseMeta, url: 'https://example.org/order-b', title: 'Card B' }, normalBoard.id);
    const cardC = await savePage({ ...baseMeta, url: 'https://example.org/order-c', title: 'Card C' }, null);
    const cardArchived = await savePage({ ...baseMeta, url: 'https://example.org/order-archived', title: 'Card Archived' }, normalBoard.id);
    const cardTrashed = await savePage({ ...baseMeta, url: 'https://example.org/order-trashed', title: 'Card Trashed' }, normalBoard.id);

    // Explicitly assign edge-case sortOrder values (positive, 0, negative) and move cardC before cardA.
    await db.items.update(cardA.id, { sortOrder: 0 });
    await db.items.update(cardB.id, { sortOrder: -2.5 });
    await db.items.update(cardC.id, { sortOrder: -10 });
    await moveSavedPage(cardC.id, cardA.id, 'before');
    await db.items.update(cardArchived.id, { archivedAt: 1_750_000_100_000, sortOrder: -100 });
    await trashSavedPage(cardTrashed.id);

    const beforeProjects = await listProjects();
    const beforeActiveOrder = sortSavedPages(
      (await db.items.toArray()).filter(item => item.deletedAt === null && item.archivedAt === null),
      'custom',
    ).map(item => item.title);
    expect(beforeProjects.map(project => project.id)).toEqual([emptyBoard.id, normalBoard.id, pinnedBoard.id]);
    expect(beforeActiveOrder).toEqual(['Card C', 'Card A', 'Card B']);

    const exported = JSON.stringify(await exportDotMarkJson({ includePreferences: true, includeNotes: true }));

    // Scramble current database before restoring.
    await db.projects.clear();
    await db.items.clear();

    const restored = await importDotMarkJson(exported);
    expect(restored).toMatchObject({
      projectsRestored: 4,
      itemsRestored: 4, // Trashed card excluded by default
    });

    const afterProjects = await listProjects();
    expect(afterProjects.map(project => project.id)).toEqual(beforeProjects.map(project => project.id));
    expect(afterProjects.find(project => project.id === pinnedBoard.id)?.pinned).toBe(true);
    expect(afterProjects.find(project => project.id === emptyBoard.id)?.sortOrder).toBe(0);

    const restoredArchivedBoard = await db.projects.get(archivedBoard.id);
    expect(restoredArchivedBoard?.archivedAt).toBe(1_750_000_000_000);
    expect(restoredArchivedBoard?.sortOrder).toBe(-5);

    const afterItems = await db.items.toArray();
    const afterActive = sortSavedPages(
      afterItems.filter(item => item.deletedAt === null && item.archivedAt === null),
      'custom',
    );
    expect(afterActive.map(item => item.title)).toEqual(['Card C', 'Card A', 'Card B']);
    expect(afterActive.find(item => item.id === cardA.id)?.sortOrder).toBe(0);
    expect(afterActive.find(item => item.id === cardB.id)?.sortOrder).toBe(-2.5);
    expect(afterActive.find(item => item.id === cardC.id)?.projectId).toBeNull();
    expect(afterItems.find(item => item.id === cardArchived.id)?.archivedAt).toBe(1_750_000_100_000);
    expect(afterItems.find(item => item.id === cardTrashed.id)).toBeUndefined();

    // Backup files omitting sortOrder still preserve exact JSON array order on restore.
    const orderlessBackup = JSON.stringify({
      format: 'dotmark-export',
      version: 2,
      exportedAt: '2026-12-10T00:00:00.000Z',
      projects: [
        { id: 'p-1', name: 'Zeta First' },
        { id: 'p-2', name: 'Alpha Second' },
      ],
      items: [
        { id: 'i-1', url: 'https://example.org/first', title: 'First In File', projectId: 'p-1' },
        { id: 'i-2', url: 'https://example.org/second', title: 'Second In File', projectId: 'p-2' },
        { id: 'i-3', url: 'https://example.org/third', title: 'Third In File', projectId: null },
      ],
    });
    await importDotMarkJson(orderlessBackup);
    expect((await listProjects()).map(project => project.name)).toEqual(['Zeta First', 'Alpha Second']);
    expect(sortSavedPages(await db.items.toArray(), 'custom').map(item => item.title)).toEqual([
      'First In File',
      'Second In File',
      'Third In File',
    ]);
  });

  it('does not let bookmark or board privacy mode affect HTML bookmark export/import or .dotmark.json backup/restore', async () => {
    // 1. Browser bookmark tree with a private folder and nested private subfolder
    type Node = chrome.bookmarks.BookmarkTreeNode;
    let nextId = 100;
    const bar: Node = {
      id: '1',
      parentId: '0',
      title: 'Bookmarks Bar',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [
        {
          id: 'f-private',
          parentId: '1',
          title: 'Private Finance',
          syncing: false,
          children: [
            { id: 'bm-priv-1', parentId: 'f-private', title: 'Bank Portal', url: 'https://bank.example/home', dateAdded: 1_700_000_001_000, syncing: false },
            {
              id: 'f-private-sub',
              parentId: 'f-private',
              title: 'Tax Docs',
              syncing: false,
              children: [
                { id: 'bm-priv-2', parentId: 'f-private-sub', title: 'Tax Filing', url: 'https://tax.example/2026', dateAdded: 1_700_000_002_000, syncing: false },
              ],
            },
          ],
        },
        { id: 'bm-public', parentId: '1', title: 'Public News', url: 'https://news.example/', dateAdded: 1_700_000_003_000, syncing: false },
      ],
    };
    const other: Node = { id: '2', parentId: '0', title: 'Other Bookmarks', folderType: 'other', syncing: false, children: [] };
    const tree: Node[] = [{ id: '0', title: '', syncing: false, children: [bar, other] }];

    const findNode = (nodes: Node[], id: string): Node | undefined => {
      for (const n of nodes) {
        if (n.id === id) return n;
        if (n.children) {
          const hit = findNode(n.children, id);
          if (hit) return hit;
        }
      }
      return undefined;
    };
    const removeById = (nodes: Node[], id: string): boolean => {
      const idx = nodes.findIndex(n => n.id === id);
      if (idx >= 0) { nodes.splice(idx, 1); return true; }
      return nodes.some(n => (n.children ? removeById(n.children, id) : false));
    };

    const bookmarksApi = {
      getTree: vi.fn(async () => structuredClone(tree)),
      create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
        const parent = findNode(tree, details.parentId ?? '1');
        if (!parent) throw new Error('PARENT_NOT_FOUND');
        parent.children ??= [];
        const node: Node = {
          id: String(nextId++),
          parentId: parent.id,
          title: details.title ?? '',
          syncing: false,
          ...(details.url ? { url: details.url } : { children: [] }),
        };
        parent.children.push(node);
        return node;
      }),
      remove: vi.fn(async (id: string) => { removeById(tree, id); }),
      removeTree: vi.fn(async (id: string) => { removeById(tree, id); }),
    } as unknown as typeof chrome.bookmarks;

    await setPrivateBookmarkFolder('f-private', true);
    expect(await getPrivateBookmarkFolderIds()).toEqual(['f-private']);

    // Export HTML includes private folder, nested subfolder, and all their bookmarks with zero privacy leakage
    const exportedHtml = await exportBookmarkHtml(bookmarksApi);
    expect(exportedHtml).toContain('Private Finance');
    expect(exportedHtml).toContain('Tax Docs');
    expect(exportedHtml).toContain('https://bank.example/home');
    expect(exportedHtml).toContain('https://tax.example/2026');
    expect(exportedHtml).toContain('https://news.example/');
    expect(exportedHtml).not.toContain('ai-private-bookmark-folders');

    // Clear browser bookmarks and restore from HTML while privacy mode is still active
    bar.children = [];
    const importResult = await importBookmarkHtml(exportedHtml, { bookmarksApi });
    expect(importResult.restored).toBe(3);
    expect(importResult.browserSynced).toBe(true);
    expect(bar.children.map(n => n.title)).toEqual(['Private Finance', 'Public News']);
    expect(bar.children[0]?.children?.map(n => n.title)).toEqual(['Bank Portal', 'Tax Docs']);
    expect(bar.children[0]?.children?.[1]?.children?.map(n => n.title)).toEqual(['Tax Filing']);
    // Local privacy setting stays untouched in localHandles
    expect(await getPrivateBookmarkFolderIds()).toEqual(['f-private']);

    // 2. Board project privacy mode does not break .dotmark.json export/import and never leaks privacy flags
    const privateBoard = await createProject('Private Board');
    const publicBoard = await createProject('Public Board');
    await savePage({ ...baseMeta, url: 'https://secret-board.example/doc', title: 'Private Doc' }, privateBoard.id);
    await savePage({ ...baseMeta, url: 'https://public-board.example/doc', title: 'Public Doc' }, publicBoard.id);
    await setPrivateProject(privateBoard.id, true);
    expect(await getPrivateProjectIds()).toEqual([privateBoard.id]);

    const boardJson = JSON.stringify(await exportDotMarkJson({ includePreferences: true, includeNotes: true }));
    expect(boardJson).toContain('Private Board');
    expect(boardJson).toContain('https://secret-board.example/doc');
    expect(boardJson).not.toContain('ai-private-projects');
    expect(boardJson).not.toContain('isPrivate');

    await db.projects.clear();
    await db.items.clear();
    const restoredBoard = await importDotMarkJson(boardJson);
    expect(restoredBoard.projectsRestored).toBe(2);
    expect(restoredBoard.itemsRestored).toBe(2);
    expect((await listProjects()).map(p => p.name)).toEqual(['Private Board', 'Public Board']);
    expect(await getPrivateProjectIds()).toEqual([privateBoard.id]);
  });
});
