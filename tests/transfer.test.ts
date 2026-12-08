import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  changeSettings, createProject, getItemNote, getSettings, saveItemNote, savePage, savePageWithNote,
  trackScroll, updateSavedPage,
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
  it('exports .dotmark.json v2 with Markdown notes while excluding scrollY and localSecrets, and imports idempotently', async () => {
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

    // Re-importing the exact same snapshot creates zero duplicates and preserves scrollY.
    const repeat = await importDotMarkJson(serialized);
    expect(repeat).toMatchObject({
      projectsAdded: 0, projectsMatched: 1, itemsAdded: 0, itemsUpdated: 0, itemsSkipped: 1,
      notesAdded: 0, notesUpdated: 0, notesSkipped: 1,
    });
    expect(await db.items.count()).toBe(1);
    expect(await db.notes.count()).toBe(1);
    expect((await db.items.get(item.id))?.scrollY).toBe(1480);

    // Clear and restore into a fresh library — projects, items, notes AND preferences all restore.
    await Promise.all([db.projects.clear(), db.items.clear(), db.notes.clear(), db.settings.clear()]);
    const restored = await importDotMarkJson(serialized);
    expect(restored).toMatchObject({
      projectsAdded: 1, itemsAdded: 1, notesAdded: 1, preferencesApplied: true,
    });
    const restoredItem = (await db.items.toArray())[0]!;
    const restoredNote = await getItemNote(restoredItem.id);
    expect(restoredNote?.handwrittenMd).toContain('Contrast first');
    expect(restoredNote?.aiSummaryMd).toBe('Concise AI summary of Liquid Glass.');
    expect(restoredNote?.anchors).toHaveLength(1);
    expect(await getSettings()).toMatchObject({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });

    // Importing a snapshot with an empty incoming note MUST NOT erase an existing handwritten note.
    const emptyNoteSnapshot = {
      ...snapshot,
      notes: [{ ...snapshot.notes[0]!, handwrittenMd: '   ', aiSummaryMd: '', anchors: [] }],
    };
    await importDotMarkJson(JSON.stringify(emptyNoteSnapshot));
    expect((await getItemNote(restoredItem.id))?.handwrittenMd).toContain('Contrast first');

    // Manual title edit survives re-import; older backup preserves newer local note and keeps backup in conflictCopyMd.
    await updateSavedPage(restoredItem.id, { title: 'My Edited Title' });
    await saveItemNote(restoredItem.id, { handwrittenMd: 'Local draft (newer)', displayMode: 'text' });
    const olderBackupResult = await importDotMarkJson(serialized);
    expect(olderBackupResult.notesUpdated).toBe(1);
    expect((await db.items.get(restoredItem.id))?.title).toBe('My Edited Title');
    const afterOlderImport = await getItemNote(restoredItem.id);
    expect(afterOlderImport?.handwrittenMd).toBe('Local draft (newer)');
    expect(afterOlderImport?.conflictCopyMd).toContain('Contrast first');

    // Importing a strictly newer backup note updates primary body while preserving local draft in conflictCopyMd.
    const newerSnapshot = {
      ...snapshot,
      notes: [{
        ...snapshot.notes[0]!,
        handwrittenMd: 'Updated backup note (newest)',
        updatedAt: (afterOlderImport?.updatedAt ?? Date.now()) + 10_000,
      }],
    };
    const newerBackupResult = await importDotMarkJson(JSON.stringify(newerSnapshot));
    expect(newerBackupResult.notesUpdated).toBe(1);
    const afterNewerImport = await getItemNote(restoredItem.id);
    expect(afterNewerImport?.handwrittenMd).toBe('Updated backup note (newest)');
    expect(afterNewerImport?.conflictCopyMd).toContain('Local draft (newer)');
  });

  it('restores trashed items as archived when backup marks them archived and preserves nested user folder names in HTML', async () => {
    const saved = await savePage({ ...baseMeta, url: 'https://example.org/archived-restore', title: 'Archived Restore' });
    await db.items.update(saved.id, { archivedAt: 1_750_000_000_000 });
    const exported = await exportDotMarkJson();
    await db.items.update(saved.id, { deletedAt: 1_750_000_050_000 });

    const restored = await importDotMarkJson(JSON.stringify(exported));
    expect(restored.itemsUpdated).toBe(1);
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
    const v1Raw = JSON.stringify({
      format: 'dotmark-export',
      version: 1,
      exportedAt: '2026-12-07T00:00:00.000Z',
      projects: [{ id: 'p1', name: 'Legacy Board' }],
      items: [{ id: 'i1', url: 'https://example.org/legacy', title: 'Legacy Page', projectId: 'p1' }],
    });
    const result = await importDotMarkJson(v1Raw);
    expect(result).toMatchObject({ projectsAdded: 1, itemsAdded: 1, notesAdded: 0 });
    expect(await db.items.count()).toBe(1);

    expect(() => parseDotMarkJson('{bad json')).toThrow('INVALID_JSON');
    expect(() => parseDotMarkJson(JSON.stringify({ format: 'other', version: 2 }))).toThrow('INVALID_FORMAT');
    expect(() => parseDotMarkJson(JSON.stringify({ format: 'dotmark-export', version: 99, projects: [], items: [] })))
      .toThrow('UNSUPPORTED_VERSION');
  });

  it('operates Browser Bookmarks HTML import/export on the independent local bookmark store, decoupled from Project Boards', async () => {
    // Seed a Project Board item that must NEVER leak into HTML bookmark export.
    const project = await createProject('Private Project Board');
    await savePage({ ...baseMeta, url: 'https://board-only.example.org/card', title: 'Board Secret Card' }, project.id);

    // Seed local bookmark store with nested folders and HTML entities.
    await mergeIntoLocalBookmarksStore([
      { title: 'A & <B> "Quoted"', url: 'https://example.org/a?x=1&y=2', folderPath: ['Docs & Tools', 'Specs'] },
      { title: 'Loose Bookmark', url: 'https://example.org/loose', folderPath: [] },
    ]);

    const html = await exportBookmarkHtml();
    expect(html).toContain('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(html).toContain('Docs &amp; Tools');
    expect(html).toContain('Specs');
    expect(html).toContain('A &amp; &lt;B&gt; &quot;Quoted&quot;');
    expect(html).not.toContain('board-only.example.org');
    expect(html).not.toContain('Board Secret Card');

    // Immediate re-import into the same local bookmark store is 100% idempotent and ignores sub-second rounding.
    const sameStore = await importBookmarkHtml(html);
    expect(sameStore).toMatchObject({ added: 0, updated: 0, skipped: 2, total: 2 });

    // Clear local bookmark store and import HTML — Project Boards remain untouched (still 1 item, 1 project).
    await db.localHandles.clear();
    const first = await importBookmarkHtml(html);
    expect(first).toMatchObject({ added: 2, updated: 0, skipped: 0, total: 2 });
    const store = await getLocalBookmarksStore();
    expect(store.bookmarks.find(entry => entry.url.includes('x=1&y=2'))).toMatchObject({
      title: 'A & <B> "Quoted"',
      folderPath: ['Docs & Tools', 'Specs'],
    });
    expect(await db.items.count()).toBe(1);
    expect(await db.projects.count()).toBe(1);

    // Second import is completely idempotent.
    const second = await importBookmarkHtml(html);
    expect(second).toMatchObject({ added: 0, updated: 0, skipped: 2, total: 2 });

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
});
