import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchLibrary, suggestion } from '../src/background/omnibox';
import { db } from '../src/core/db/database';
import {
  appendItemNoteAnchor, applyAiSummary, archiveSavedPages, changeSettings, cleanupReadPages, cleanupTrashedPages,
  clearAiSecret, createProject, exportLibraryData, getAiSecret, getBoardSyncSnapshot, getItemNote, getReadCleanupStats,
  getSavedPage, getSettings, getTrashCleanupStats, importLibraryData, listDiagnostics, listProjects, logDiagnostic,
  moveProjectOrder, moveSavedPage, onLibraryMutated, recentPages, restoreSavedPage, runAutoReadCleanup,
  runAutoTrashCleanup, saveAiGeneratedNote, saveAiSecret, savePage, savePageWithAiNote, savePageWithNote,
  setItemNoteDisplayMode, setSavedPageAiSuggestion, setSavedPageReadState, setSavedPagesDashboard, sortSavedPages,
  trackScroll, trashProject, trashSavedPage, updateSavedPage,
} from '../src/core/db/library';
import { getReadingPosition } from '../src/core/reading-positions';
import { resetHlcState } from '../src/core/sync/board-merge';

const page = {
  url: 'https://example.com/article?utm_source=first',
  title: 'Original',
  summary: '',
  siteName: 'Example',
  coverUrl: '',
  faviconUrl: '',
};

afterEach(async () => {
  resetHlcState();
  await Promise.all([
    db.items.clear(), db.notes.clear(), db.projects.clear(), db.boardGroups.clear(), db.settings.clear(), db.diagnostics.clear(),
    db.localHandles.clear(), db.localSecrets.clear(),
  ]);
});

describe('local library', () => {
  it('deduplicates simultaneous saves without moving the original saved date', async () => {
    const [first, second] = await Promise.all([
      savePage(page),
      savePage({ ...page, url: 'https://www.example.com/article?utm_source=second' }),
    ]);

    expect(first.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first.id).toBe(second.id);
    expect(first.savedAt).toBe(second.savedAt);
    expect(await recentPages()).toHaveLength(1);
  });

  it('fills missing metadata while preserving edits and rejecting embedded covers', async () => {
    const item = await savePage(page);
    await db.items.update(item.id, { title: 'My title', titleEdited: true, summaryEdited: true });
    const saved = await savePage({
      ...page,
      title: 'Replacement title',
      summary: 'Replacement summary',
      coverUrl: 'data:image/png;base64,AAAA',
      faviconUrl: 'blob:https://example.com/fixture',
    });

    expect(saved).toMatchObject({ title: 'My title', summary: '', coverUrl: '', faviconUrl: '' });
    expect(await savePage({ ...page, coverUrl: 'https://example.com/cover.jpg' })).toMatchObject({
      id: item.id,
      coverUrl: 'https://example.com/cover.jpg',
    });
  });

  it('associates a scroll report with its own canonical page across URL variants', async () => {
    const first = await savePage(page);
    expect(await trackScroll(first.id, 'https://example.com/unrelated', 550)).toBe(false);
    expect(await trackScroll(first.id, 'https://example.com/article#footnote', 300)).toBe(true);
    const stored = await db.items.get(first.id);
    expect(stored?.scrollY).toBe(0);
    expect(await getReadingPosition(stored!)).toBe(300);
    expect(await getSavedPage(first.id)).toMatchObject({ scrollY: 300 });
  });

  it('ranks matching titles before descriptions and escapes Chrome suggestion markup', async () => {
    const best = await savePage({ ...page, title: 'React <Notes> & references' });
    const other = await savePage({ ...page, url: 'https://example.com/other', summary: 'React notes' });
    const archived = await savePage({ ...page, url: 'https://example.com/archived', title: 'React notes archive' });
    await db.items.update(archived.id, { archivedAt: Date.now() });

    expect((await searchLibrary('react notes')).map(item => item.id)).toEqual([best.id, other.id]);
    expect(suggestion(best).description).toContain('React &lt;Notes&gt; &amp; references');
  });

  it('creates a usable project and remembers an explicit choice across ordinary recapture', async () => {
    const project = await createProject(' Architecture ');
    expect(await createProject('architecture')).toEqual(project);
    expect(await listProjects()).toEqual([project]);

    const saved = await savePage(page, project.id);
    expect(saved.projectId).toBe(project.id);
    expect((await savePage(page)).projectId).toBe(project.id);
    expect((await updateSavedPage(saved.id, { projectId: null })).projectId).toBeNull();
  });

  it('keeps project ordering stable when assigning pages to later projects', async () => {
    const first = await createProject('First');
    const second = await createProject('Second');
    const third = await createProject('Third');
    await db.projects.bulkUpdate([
      { key: first.id, changes: { sortOrder: 100, updatedAt: 100 } },
      { key: second.id, changes: { sortOrder: 200, updatedAt: 100 } },
      { key: third.id, changes: { sortOrder: 300, updatedAt: 100 } },
    ]);

    const saved = await savePage(page, first.id);
    await updateSavedPage(saved.id, { projectId: third.id });
    expect((await listProjects()).map(project => project.id)).toEqual([first.id, second.id, third.id]);
  });

  it('moves active projects across pinned entries and tied ranks, stamping only the order', async () => {
    const first = await createProject('Alpha');
    const second = await createProject('Beta');
    const third = await createProject('Gamma');
    const deleted = await createProject('Deleted');
    await trashProject(deleted.id);
    await db.projects.bulkUpdate([first, second, third].map(row => ({
      key: row.id, changes: { sortOrder: 5, pinned: row.id === first.id },
    })));
    const listener = vi.fn();
    const unsubscribe = onLibraryMutated(listener);
    try {
      await moveProjectOrder(third.id, second.id, 'before');
      const reordered = await listProjects();
      expect(reordered.map(project => project.id)).toEqual([first.id, third.id, second.id]);
      expect(reordered[1]?.fieldClock?.sortOrder).not.toBe(third.fieldClock?.sortOrder);
      expect(reordered[1]?.fieldClock?.name).toBe(third.fieldClock?.name);
      await moveProjectOrder(first.id, second.id, 'after');
      expect((await listProjects()).map(row => [row.id, row.pinned])).toEqual([
        [third.id, false], [second.id, false], [first.id, true],
      ]);
      await moveProjectOrder(deleted.id, first.id, 'before');
      await moveProjectOrder(first.id, second.id, 'after');
      expect(listener).toHaveBeenCalledTimes(2);
      expect(listener).toHaveBeenCalledWith('local');
    } finally {
      unsubscribe();
    }
  });

  it('sets and clears Dashboard membership atomically while preserving projects and legacy imports', async () => {
    const project = await createProject('Reading');
    const grouped = await savePage(page, project.id);
    const unsorted = await savePage({ ...page, url: 'https://example.com/unsorted' });
    expect(grouped.inDashboard).toBeUndefined();
    const listener = vi.fn();
    const unsubscribe = onLibraryMutated(listener);
    try {
      await expect(setSavedPagesDashboard([grouped.id, 'missing'], true)).rejects.toThrow('NO_WEB_PAGE');
      expect((await db.items.get(grouped.id))?.inDashboard).toBeUndefined();
      await setSavedPagesDashboard([grouped.id, unsorted.id, grouped.id], true);
      const added = await db.items.get(grouped.id);
      expect(added).toMatchObject({ inDashboard: true, projectId: project.id, fieldClock: { inDashboard: expect.any(String) } });
      expect(added?.fieldClock?.projectId).toBe(grouped.fieldClock?.projectId);
      expect(added?.updatedAt).toBeGreaterThanOrEqual(grouped.updatedAt);
      expect(await db.items.get(unsorted.id)).toMatchObject({ inDashboard: true, projectId: null });
      await setSavedPagesDashboard([grouped.id], true);
      await setSavedPagesDashboard([grouped.id], false);
      expect(await db.items.get(grouped.id)).toMatchObject({ inDashboard: false, projectId: project.id });
      expect((await db.items.get(grouped.id))?.fieldClock?.inDashboard).not.toBe(added?.fieldClock?.inDashboard);
      expect(listener.mock.calls).toEqual([['local'], ['local']]);
      await importLibraryData({ projects: [], items: [{ url: unsorted.url }] });
      expect((await db.items.get(unsorted.id))?.inDashboard).toBe(true);
      await importLibraryData({ projects: [], items: [
        { url: unsorted.url, inDashboard: false }, { url: 'https://example.com/imported', inDashboard: true },
      ] });
      expect((await db.items.get(unsorted.id))?.inDashboard).toBe(false);
      expect(await db.items.filter(item => item.url === 'https://example.com/imported').first()).toMatchObject({ inDashboard: true });
    } finally {
      unsubscribe();
    }
  });

  it('persists custom order across tied legacy ranks while keeping date and domain sorts independent', async () => {
    const alpha = await savePage({ ...page, url: 'https://www.alpha.example' });
    const middle = await savePage({ ...page, url: 'https://middle.example' });
    const zeta = await savePage({ ...page, url: 'https://zeta.example' });
    await db.items.bulkUpdate([alpha, middle, zeta].map((item, index) => ({
      key: item.id, changes: { sortOrder: 1, savedAt: index + 1 },
    })));

    await moveSavedPage(alpha.id, zeta.id, 'after');
    const rows = await recentPages();
    expect(sortSavedPages(rows, 'custom').map(item => item.id)).toEqual([zeta.id, alpha.id, middle.id]);
    expect(sortSavedPages(rows, 'time').map(item => item.id)).toEqual([zeta.id, middle.id, alpha.id]);
    expect(sortSavedPages(rows, 'domain').map(item => item.id)).toEqual([alpha.id, middle.id, zeta.id]);

    await moveSavedPage(middle.id, alpha.id, 'before');
    expect(sortSavedPages(await recentPages(), 'custom').map(item => item.id)).toEqual([zeta.id, middle.id, alpha.id]);
  });

  it('keeps user edits through recapture, including intentionally cleared covers and summaries', async () => {
    const original = await savePage({ ...page, summary: 'Old summary', coverUrl: 'https://example.com/cover.jpg' });
    await updateSavedPage(original.id, { title: 'Edited title', summary: '', coverUrl: '' });
    await expect(updateSavedPage(original.id, { coverUrl: 'data:image/png;base64,AAAA' })).rejects.toThrow('INVALID_COVER');
    const saved = await savePage({ ...page, title: 'Scraped', summary: 'New summary', coverUrl: 'https://example.com/new.jpg' });
    expect(saved).toMatchObject({
      id: original.id, savedAt: original.savedAt, title: 'Edited title', summary: '', coverUrl: '',
    });
  });

  it('upserts the note without replacing generated content, and restores it with the soft-deleted page', async () => {
    const { item, note } = await savePageWithNote(page, { handwrittenMd: '# Original note', displayMode: 'text' });
    await db.notes.update(note.id, { aiSummaryMd: 'Retained summary' });
    const revised = await savePageWithNote({ ...page, url: 'https://example.com/article' }, {
      handwrittenMd: '**Revised**', displayMode: 'rich',
    });
    expect(revised.item.id).toBe(item.id);
    expect(revised.note).toMatchObject({
      id: note.id, handwrittenMd: '**Revised**', displayMode: 'rich', aiSummaryMd: 'Retained summary',
    });
    expect(await trashSavedPage(item.id)).toBe(true);
    expect(await recentPages()).toHaveLength(0);
    expect(await restoreSavedPage(item.id)).toBe(true);
    expect(await recentPages()).toHaveLength(1);
    expect(await getItemNote(item.id)).toEqual(revised.note);
  });

  it('does not create an item or note if its selected project is unavailable', async () => {
    const project = await createProject('Archive');
    await db.projects.update(project.id, { archivedAt: Date.now() });
    await expect(savePageWithNote(page, { handwrittenMd: 'Draft', displayMode: 'text' }, project.id))
      .rejects.toThrow('NO_PROJECT');
    expect(await db.items.count()).toBe(0);
    expect(await db.notes.count()).toBe(0);
  });

  it('permanently deletes recently deleted pages and their notes by threshold without touching archived or active pages', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now() + 60_000;
    const oldTrashed = await savePageWithNote(
      { ...page, url: 'https://example.com/old-trashed', title: 'Old Trashed' },
      { handwrittenMd: 'Note to remove', displayMode: 'text' },
    );
    const recentTrashed = await savePage({ ...page, url: 'https://example.com/new-trashed', title: 'New Trashed' });
    const archived = await savePage({ ...page, url: 'https://example.com/archived', title: 'Archived' });
    const active = await savePage({ ...page, url: 'https://example.com/active', title: 'Active' });

    await archiveSavedPages([archived.id]);
    await db.items.update(archived.id, { archivedAt: now - 60 * dayMs });
    await trashSavedPage(oldTrashed.item.id);
    await trashSavedPage(recentTrashed.id);
    await db.items.update(oldTrashed.item.id, { deletedAt: now - 35 * dayMs });
    await db.items.update(recentTrashed.id, { deletedAt: now - 5 * dayMs });

    expect(await getTrashCleanupStats(30, now)).toEqual({ matched: 1, total: 2 });
    expect(await getTrashCleanupStats(7, now)).toEqual({ matched: 1, total: 2 });

    const mutated = vi.fn();
    const unsub = onLibraryMutated(mutated);
    try {
      expect(await cleanupTrashedPages(30, now)).toBe(1);
      expect(mutated).toHaveBeenCalledTimes(1);
      expect(await getSavedPage(oldTrashed.item.id)).toBeUndefined();
      expect(await getItemNote(oldTrashed.item.id)).toBeUndefined();
      expect((await getSavedPage(recentTrashed.id))?.deletedAt).toBe(now - 5 * dayMs);
      // Archived and active pages are never touched by trash cleanup.
      expect((await getSavedPage(archived.id))?.deletedAt).toBeNull();
      expect((await getSavedPage(active.id))?.deletedAt).toBeNull();

      // Re-running with nothing older than 30 days does not mutate.
      expect(await cleanupTrashedPages(30, now)).toBe(0);
      expect(mutated).toHaveBeenCalledTimes(1);

      // runAutoTrashCleanup respects settings.trashCleanDays (lowering to 7 days cleans 10-day-old item & logs diagnostic).
      const tenDayTrashed = await savePage({ ...page, url: 'https://example.com/ten-day', title: 'Ten Day Trashed' });
      await trashSavedPage(tenDayTrashed.id);
      await db.items.update(tenDayTrashed.id, { deletedAt: now - 10 * dayMs });
      await changeSettings({ trashCleanDays: 7 });
      expect(await runAutoTrashCleanup(now)).toBe(1);
      expect(await getSavedPage(tenDayTrashed.id)).toBeUndefined();
      expect((await getSavedPage(recentTrashed.id))?.deletedAt).toBe(now - 5 * dayMs);
      expect(await listDiagnostics(now)).toContainEqual(expect.objectContaining({ event: 'cleanup', detail: 'auto-trash-cleaned' }));

      // Passing days = 0 permanently deletes all remaining recently deleted pages.
      expect(await cleanupTrashedPages(0, now)).toBe(1);
      expect(await getSavedPage(recentTrashed.id)).toBeUndefined();
      expect((await getSavedPage(archived.id))?.deletedAt).toBeNull();
      expect((await getSavedPage(active.id))?.deletedAt).toBeNull();
    } finally {
      unsub();
    }
  });

  it('cleans active read pages by threshold, ignores archived/unread pages, and respects auto mode', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = Date.now() + 60_000;
    const oldRead = await savePage({ ...page, url: 'https://example.com/old-read', title: 'Old Read' });
    const recentRead = await savePage({ ...page, url: 'https://example.com/recent-read', title: 'Recent Read' });
    const unread = await savePage({ ...page, url: 'https://example.com/unread', title: 'Unread' });
    const archivedRead = await savePage({ ...page, url: 'https://example.com/archived-read', title: 'Archived Read' });

    await setSavedPageReadState(oldRead.id, 'read');
    await setSavedPageReadState(recentRead.id, 'read');
    await setSavedPageReadState(archivedRead.id, 'read');
    await archiveSavedPages([archivedRead.id]);

    await db.items.update(oldRead.id, { readAt: now - 100 * dayMs });
    await db.items.update(recentRead.id, { readAt: now - 15 * dayMs });
    await db.items.update(archivedRead.id, { readAt: now - 120 * dayMs });

    expect(await getReadCleanupStats(90, now)).toEqual({ matched: 1, total: 2 });
    expect(await getReadCleanupStats(30, now)).toEqual({ matched: 1, total: 2 });

    // Default mode is manual -> auto cleanup does nothing.
    expect(await runAutoReadCleanup(now)).toBe(0);
    expect((await getSavedPage(oldRead.id))?.deletedAt).toBeNull();

    // Turning on auto mode cleans expired read pages and records a diagnostic entry.
    await changeSettings({ readCleanupMode: 'auto', readCleanDays: 90 });
    expect(await runAutoReadCleanup(now)).toBe(1);
    expect((await getSavedPage(oldRead.id))?.deletedAt).toBe(now);
    expect((await getSavedPage(recentRead.id))?.deletedAt).toBeNull();
    expect((await getSavedPage(unread.id))?.deletedAt).toBeNull();
    expect((await getSavedPage(archivedRead.id))?.deletedAt).toBeNull();
    expect(await listDiagnostics(now)).toContainEqual(expect.objectContaining({ event: 'cleanup', detail: 'auto-read-cleaned' }));

    // Manual clear all (days = 0) cleans remaining active read pages without touching unread or archived.
    expect(await cleanupReadPages(0, now)).toBe(1);
    expect((await getSavedPage(recentRead.id))?.deletedAt).toBe(now);
    expect((await getSavedPage(unread.id))?.deletedAt).toBeNull();
    expect((await getSavedPage(archivedRead.id))?.deletedAt).toBeNull();
  });

  it('keeps Item.updatedAt unchanged when tracking local-only scrollY', async () => {
    const saved = await savePage({ ...page, url: 'https://example.com/scroll-only', title: 'Scroll Only' });
    const originalUpdatedAt = saved.updatedAt - 5000;
    await db.items.update(saved.id, { updatedAt: originalUpdatedAt });

    expect(await trackScroll(saved.id, saved.url, 420)).toBe(true);
    const raw = await db.items.get(saved.id);
    expect(raw?.scrollY).toBe(0);
    expect(raw?.updatedAt).toBe(originalUpdatedAt);
    expect(await getReadingPosition(raw!)).toBe(420);
    const updated = await getSavedPage(saved.id);
    expect(updated?.scrollY).toBe(420);
    expect(updated?.updatedAt).toBe(originalUpdatedAt);
  });

  it('stores local-only AI secrets without emitting sync mutations or leaking into exports/snapshots', async () => {
    const mutated = vi.fn();
    const unsub = onLibraryMutated(mutated);
    try {
      expect(await getAiSecret()).toBeUndefined();
      await expect(saveAiSecret({
        provider: 'unknown' as never,
        apiKey: 'sk-invalid',
        baseUrl: '',
        model: '',
      })).rejects.toThrow('INVALID_AI_PROVIDER');

      const saved = await saveAiSecret({
        provider: 'openai',
        apiKey: '  sk-super-secret-byok-key-999  ',
        baseUrl: '  https://api.openai.com/v1  ',
        model: '  gpt-4o-mini  ',
      });
      expect(saved).toEqual({
        id: 'ai',
        provider: 'openai',
        apiKey: 'sk-super-secret-byok-key-999',
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
      });
      expect(await getAiSecret()).toEqual(saved);
      expect(mutated).not.toHaveBeenCalled();

      await savePage(page);
      const exported = await exportLibraryData({ includePreferences: true, includeNotes: true });
      const snapshot = await getBoardSyncSnapshot();
      const exportedJson = JSON.stringify(exported);
      const snapshotJson = JSON.stringify(snapshot);
      expect(exportedJson).not.toContain('sk-super-secret-byok-key-999');
      expect(exportedJson).not.toContain('localSecrets');
      expect(snapshotJson).not.toContain('sk-super-secret-byok-key-999');
      expect(snapshotJson).not.toContain('localSecrets');

      await clearAiSecret();
      expect(await getAiSecret()).toBeUndefined();
    } finally {
      unsub();
    }
  });

  it('merges partial aiFeatures updates and normalizes legacy stored settings rows', async () => {
    // Legacy stored row missing aiFeatures gets safe defaults.
    await db.settings.put({
      id: 'preferences',
      language: 'en',
      theme: 'dark',
      defaultSort: 'time',
      askFolderOnSingle: false,
      askFolderOnBatch: true,
      autoMarkReading: true,
      trashCleanDays: 30,
      readCleanupMode: 'manual',
      readCleanDays: 90,
    } as never);
    expect((await getSettings()).aiFeatures).toEqual({
      autoClassify: 'manual',
      summary: false,
      noteGen: false,
      organizeBookmarks: false,
      organizeBoard: false,
    });

    await changeSettings({ aiFeatures: { summary: true, autoClassify: 'auto' } });
    expect((await getSettings()).aiFeatures).toEqual({
      autoClassify: 'auto',
      summary: true,
      noteGen: false,
      organizeBookmarks: false,
      organizeBoard: false,
    });

    await changeSettings({ aiFeatures: { noteGen: true } });
    expect((await getSettings()).aiFeatures).toEqual({
      autoClassify: 'auto',
      summary: true,
      noteGen: true,
      organizeBookmarks: false,
      organizeBoard: false,
    });
  });

  it('applies AI summaries while prioritizing user-edited summaries and recording aiSuggestion clocks', async () => {
    const project = await createProject('Research');
    const autoItem = await savePage({ ...page, url: 'https://example.com/auto-summary' });
    const editedItem = await savePage({ ...page, url: 'https://example.com/edited-summary' });
    await updateSavedPage(editedItem.id, { summary: 'User handwritten summary' });

    const withSuggestion = await setSavedPageAiSuggestion(autoItem.id, { projectId: project.id });
    expect(withSuggestion?.aiSuggestion).toEqual({ projectId: project.id });
    expect(withSuggestion?.fieldClock?.aiSuggestion).toEqual(expect.any(String));

    const longSummary = `  ${'A'.repeat(1100)}  `;
    const appliedAuto = await applyAiSummary(autoItem.id, longSummary);
    expect(appliedAuto?.summary).toHaveLength(1000);
    expect(appliedAuto?.summaryEdited).toBe(false);
    expect(appliedAuto?.aiSuggestion).toEqual({ projectId: project.id, summary: 'A'.repeat(1000) });
    expect(appliedAuto?.fieldClock?.summary).not.toBe(autoItem.fieldClock?.summary);
    expect(appliedAuto?.fieldClock?.aiSuggestion).not.toBe(withSuggestion?.fieldClock?.aiSuggestion);

    const beforeEdited = await db.items.get(editedItem.id);
    const appliedEdited = await applyAiSummary(editedItem.id, 'AI generated summary');
    expect(appliedEdited?.summary).toBe('User handwritten summary');
    expect(appliedEdited?.summaryEdited).toBe(true);
    expect(appliedEdited?.aiSuggestion).toEqual({ summary: 'AI generated summary' });
    expect(appliedEdited?.fieldClock?.summary).toBe(beforeEdited?.fieldClock?.summary);
    expect(appliedEdited?.fieldClock?.aiSuggestion).toEqual(expect.any(String));

    expect(await applyAiSummary(autoItem.id, '   ')).toBeUndefined();
    await trashSavedPage(autoItem.id);
    expect(await applyAiSummary(autoItem.id, 'Ignored on trash')).toBeUndefined();
    expect(await setSavedPageAiSuggestion(autoItem.id, null)).toBeUndefined();
  });

  it('saves AI notes without clobbering handwritten notes or manual anchors, and toggles displayMode cleanly', async () => {
    const manualAnchor = {
      blockId: 'M-user-1',
      point: 'User highlight',
      exactQuote: 'Important manual quote',
      textFragmentUrl: 'https://example.com/article#:~:text=Important%20manual%20quote',
    };
    const aiAnchor = {
      blockId: 'B1',
      point: 'AI key takeaway',
      exactQuote: 'Generated takeaway quote',
      textFragmentUrl: 'https://example.com/article#:~:text=Generated%20takeaway%20quote',
    };

    const { item, note } = await savePageWithNote(page, { handwrittenMd: 'My private thoughts', displayMode: 'text' });
    await db.notes.update(note.id, { conflictCopyMd: 'Preserved conflict copy' });
    await appendItemNoteAnchor(item.id, manualAnchor);

    const beforeAi = await getItemNote(item.id);
    const aiSaved = await saveAiGeneratedNote(item.id, {
      generatedMd: '## AI Summary\n- Point 1',
      anchors: [aiAnchor],
      displayMode: 'rich',
    });
    expect(aiSaved.handwrittenMd).toBe('## AI Summary\n- Point 1');
    expect(aiSaved.conflictCopyMd).toBe('Preserved conflict copy');
    expect(aiSaved.aiSummaryMd).toBe('');
    expect(aiSaved.displayMode).toBe('rich');
    expect(aiSaved.anchors.map(a => a.blockId)).toEqual(['M-user-1', 'B1']);
    expect(aiSaved.fieldClock?.handwrittenMd).not.toBe(beforeAi?.fieldClock?.handwrittenMd);
    expect(aiSaved.fieldClock?.anchors).not.toBe(beforeAi?.fieldClock?.anchors);
    expect(aiSaved.fieldClock?.displayMode).not.toBe(beforeAi?.fieldClock?.displayMode);

    // Toggle displayMode back to text and verify no-op does not emit extra mutation.
    const mutated = vi.fn();
    const unsub = onLibraryMutated(mutated);
    try {
      const toggled = await setItemNoteDisplayMode(item.id, 'text');
      expect(toggled?.displayMode).toBe('text');
      expect(toggled?.handwrittenMd).toBe('## AI Summary\n- Point 1');
      expect(toggled?.fieldClock?.displayMode).not.toBe(aiSaved.fieldClock?.displayMode);
      expect(mutated).toHaveBeenCalledTimes(1);

      const noop = await setItemNoteDisplayMode(item.id, 'text');
      expect(noop?.displayMode).toBe('text');
      expect(mutated).toHaveBeenCalledTimes(1);
    } finally {
      unsub();
    }

    // savePageWithAiNote creates/updates page + AI note in a single transaction while recording fixed AI diagnostics.
    const created = await savePageWithAiNote(
      { ...page, url: 'https://example.com/ai-fresh', title: 'Fresh AI Page' },
      { generatedMd: 'Fresh AI note', anchors: [aiAnchor] },
    );
    expect(created.item.title).toBe('Fresh AI Page');
    expect(created.note.handwrittenMd).toBe('Fresh AI note');
    expect(created.note.aiSummaryMd).toBe('');
    expect(created.note.displayMode).toBe('text');
    expect(created.note.anchors).toHaveLength(1);

    await logDiagnostic('ai', 'note-gen');
    expect(await listDiagnostics()).toContainEqual(expect.objectContaining({ event: 'ai', detail: 'note-gen' }));
  });

  it('regenerates fresh metadata and resets manual-edit flags when re-saving a soft-deleted item', async () => {
    const project = await createProject('Old Project');
    const original = await savePage({
      ...page,
      url: 'https://example.com/resave-after-delete',
      title: 'Original Title',
      summary: 'Original Summary',
      coverUrl: 'https://example.com/old-cover.png',
    }, project.id);
    await updateSavedPage(original.id, {
      title: 'Hand-Edited Title',
      summary: 'Hand-Edited Summary',
      coverUrl: 'https://example.com/manual-cover.png',
    });
    await setSavedPageAiSuggestion(original.id, { projectId: project.id, summary: 'Stale AI Summary' });
    await trashSavedPage(original.id);

    const resaved = await savePage({
      ...page,
      url: 'https://example.com/resave-after-delete',
      title: 'Freshly Captured Title',
      summary: 'Freshly Captured Summary',
      coverUrl: 'https://example.com/new-cover.png',
    }, null);

    expect(resaved.id).toBe(original.id);
    expect(resaved).toMatchObject({
      title: 'Freshly Captured Title',
      summary: 'Freshly Captured Summary',
      coverUrl: 'https://example.com/new-cover.png',
      titleEdited: false,
      summaryEdited: false,
      coverEdited: false,
      deletedAt: null,
      archivedAt: null,
      projectId: null,
      groupId: null,
      aiSuggestion: null,
      readState: 'unread',
    });
  });
});
