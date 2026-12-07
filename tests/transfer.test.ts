import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db/database';
import {
  changeSettings, createProject, getItemNote, getSettings, savePage, savePageWithNote, trackScroll, updateSavedPage,
} from '../src/core/db/library';
import {
  exportBookmarkHtml, exportDotMarkJson, importBookmarkHtml, importDotMarkJson, parseBookmarkHtml, parseDotMarkJson,
} from '../src/core/sync/transfer';

afterEach(async () => {
  await Promise.all([
    db.projects.clear(), db.items.clear(), db.notes.clear(),
    db.settings.clear(), db.localSecrets.clear(), db.localHandles.clear(), db.diagnostics.clear(),
  ]);
});

const baseMeta = { summary: 'Intro summary', siteName: 'example.org', coverUrl: 'https://example.org/cover.jpg', faviconUrl: '' };

describe('DotMark JSON and HTML transfer', () => {
  it('exports .dotmark.json without notes, scrollY or secrets and imports idempotently', async () => {
    const project = await createProject('Design Systems', 'Tokens & guidelines');
    const { item } = await savePageWithNote(
      { ...baseMeta, url: 'https://example.org/article?utm_medium=email', title: 'Liquid Glass' },
      { handwrittenMd: 'SUPER_SECRET_LOCAL_NOTE', displayMode: 'text' },
      project.id,
    );
    await trackScroll(item.id, item.url, 1480);
    await db.localSecrets.put({
      id: 'ai', provider: 'openai', apiKey: 'sk-never-export-me', baseUrl: 'https://api.openai.com', model: 'gpt-4o',
    });
    await changeSettings({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });

    const snapshot = await exportDotMarkJson({ includePreferences: true });
    const serialized = JSON.stringify(snapshot);
    expect(snapshot.format).toBe('dotmark-export');
    expect(snapshot.version).toBe(1);
    expect(snapshot.projects).toHaveLength(1);
    expect(snapshot.items).toHaveLength(1);
    expect(snapshot.settings).toEqual({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });
    expect(serialized).not.toContain('SUPER_SECRET_LOCAL_NOTE');
    expect(serialized).not.toContain('sk-never-export-me');
    expect(serialized).not.toContain('scrollY');
    expect(serialized).not.toContain('1480');

    // Re-importing the exact same snapshot preserves existing note, scrollY and creates zero duplicates.
    const repeat = await importDotMarkJson(serialized);
    expect(repeat).toMatchObject({ projectsAdded: 0, projectsMatched: 1, itemsAdded: 0, itemsUpdated: 0, itemsSkipped: 1 });
    expect(await db.items.count()).toBe(1);
    expect((await db.items.get(item.id))?.scrollY).toBe(1480);
    expect((await getItemNote(item.id))?.handwrittenMd).toBe('SUPER_SECRET_LOCAL_NOTE');

    // Clear and restore into a fresh library, then import again to verify idempotency.
    await Promise.all([db.projects.clear(), db.items.clear(), db.notes.clear(), db.settings.clear()]);
    const restored = await importDotMarkJson(serialized);
    expect(restored).toMatchObject({ projectsAdded: 1, itemsAdded: 1, preferencesApplied: true });
    expect(await getSettings()).toMatchObject({ language: 'zh-CN', theme: 'dark', defaultSort: 'domain' });

    // Edit title manually, then re-import — manual edit must survive.
    const restoredItem = (await db.items.toArray())[0]!;
    await updateSavedPage(restoredItem.id, { title: 'My Edited Title' });
    await importDotMarkJson(serialized);
    expect((await db.items.get(restoredItem.id))?.title).toBe('My Edited Title');
  });

  it('rejects malformed or unsupported JSON payloads cleanly', () => {
    expect(() => parseDotMarkJson('{bad json')).toThrow('INVALID_JSON');
    expect(() => parseDotMarkJson(JSON.stringify({ format: 'other', version: 1 }))).toThrow('INVALID_FORMAT');
    expect(() => parseDotMarkJson(JSON.stringify({ format: 'dotmark-export', version: 99, projects: [], items: [] })))
      .toThrow('UNSUPPORTED_VERSION');
  });

  it('round-trips Netscape HTML bookmarks and skips wrapper folders and non-web URLs', async () => {
    const project = await createProject('Docs & Tools');
    await savePage({ ...baseMeta, url: 'https://example.org/a?x=1&y=2', title: 'A & <B> "Quoted"' }, project.id);
    await savePage({ ...baseMeta, url: 'https://example.org/inbox', title: 'Loose Link' });

    const html = await exportBookmarkHtml();
    expect(html).toContain('<!DOCTYPE NETSCAPE-Bookmark-file-1>');
    expect(html).toContain('Docs &amp; Tools');
    expect(html).toContain('A &amp; &lt;B&gt; &quot;Quoted&quot;');

    // Immediate re-import into the same DB ignores sub-second ADD_DATE rounding.
    const sameDb = await importBookmarkHtml(html);
    expect(sameDb).toMatchObject({ projectsAdded: 0, itemsAdded: 0, itemsUpdated: 0, itemsSkipped: 2 });

    await Promise.all([db.projects.clear(), db.items.clear()]);
    const first = await importBookmarkHtml(html);
    expect(first).toMatchObject({ projectsAdded: 1, itemsAdded: 2 });
    const items = await db.items.toArray();
    expect(items.find(item => item.url.includes('x=1&y=2'))?.title).toBe('A & <B> "Quoted"');

    // Second import is completely idempotent.
    const second = await importBookmarkHtml(html);
    expect(second).toMatchObject({ projectsAdded: 0, itemsAdded: 0, itemsSkipped: 2 });
    expect(await db.items.count()).toBe(2);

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
    expect(parsed.projects.map(p => p.name)).toEqual(['Reading List']);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]).toMatchObject({ url: 'https://example.org/root', projectId: null, savedAt: 1700000000000 });
    expect(parsed.items[1]).toMatchObject({ url: 'https://example.org/nested', projectId: 'html-folder:1' });
  });
});
