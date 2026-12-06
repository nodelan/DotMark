import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db/database';
import {
  archiveSavedPages, createProject, getItemNote, getSavedPage, listProjects, moveSavedPages, moveSavedPagesOrder,
  permanentlyDeleteSavedPage, recentPages, renameProject, saveItemNote, savePage, setSavedPageReadState,
  sortSavedPages, trashProject, trashSavedPage,
} from '../src/core/db/library';
import { boardDragOrder, boardSlotAt } from '../src/ui/board-drag';

const page = {
  url: 'https://example.com/article',
  title: 'Article',
  summary: 'Summary',
  siteName: 'Example',
  coverUrl: '',
  faviconUrl: '',
};

afterEach(async () => {
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear()]);
});

describe('full-screen board data', () => {
  it('changes reading state and saves notes without replacing generated content', async () => {
    const item = await savePage(page);
    await db.notes.add({
      id: 'existing-note', itemId: item.id, sourceUrl: item.url, handwrittenMd: '', aiSummaryMd: 'Generated',
      displayMode: 'rich', anchors: [], createdAt: 1, updatedAt: 1, deletedAt: null,
    });

    const note = await saveItemNote(item.id, { handwrittenMd: '# Mine', displayMode: 'text' });
    await setSavedPageReadState(item.id, 'read');

    expect(note).toMatchObject({ id: 'existing-note', handwrittenMd: '# Mine', aiSummaryMd: 'Generated', displayMode: 'text' });
    expect(await getItemNote(item.id)).toEqual(note);
    expect(await getSavedPage(item.id)).toMatchObject({ readState: 'read', readAt: expect.any(Number) });

    await setSavedPageReadState(item.id, 'unread');
    expect((await getSavedPage(item.id))?.readAt).toBeNull();
  });

  it('moves and archives multiple pages while preserving their notes and saved dates', async () => {
    const project = await createProject('Research', 'Papers and tools');
    const first = await savePage(page);
    const second = await savePage({ ...page, url: 'https://example.com/other' });
    await saveItemNote(first.id, { handwrittenMd: 'Keep this', displayMode: 'text' });

    await moveSavedPages([first.id, second.id, first.id], project.id);
    expect((await getSavedPage(first.id))?.projectId).toBe(project.id);
    expect((await getSavedPage(second.id))?.projectId).toBe(project.id);

    await archiveSavedPages([first.id, second.id]);
    expect(await recentPages()).toHaveLength(0);
    expect((await getSavedPage(first.id))?.savedAt).toBe(first.savedAt);
    expect((await getItemNote(first.id))?.handwrittenMd).toBe('Keep this');

    await archiveSavedPages([first.id, second.id], false);
    expect(await recentPages()).toHaveLength(2);
  });

  it('restores trashed pages and permanently deletes their associated note only on explicit purge', async () => {
    const item = await savePage(page);
    await saveItemNote(item.id, { handwrittenMd: 'Note', displayMode: 'text' });

    await expect(permanentlyDeleteSavedPage(item.id)).rejects.toThrow('NOT_IN_TRASH');
    await trashSavedPage(item.id);
    await permanentlyDeleteSavedPage(item.id);

    expect(await getSavedPage(item.id)).toBeUndefined();
    expect(await getItemNote(item.id)).toBeUndefined();
    expect(await db.notes.count()).toBe(0);
  });

  it('renames the same project and rejects duplicate or invalid names without moving its pages', async () => {
    const project = await createProject('Research');
    const item = await savePage(page, project.id);
    await createProject('Archive');

    await expect(renameProject(project.id, ' archive ')).rejects.toThrow('PROJECT_NAME_TAKEN');
    await expect(renameProject(project.id, '   ')).rejects.toThrow('INVALID_PROJECT_NAME');
    await renameProject(project.id, '  RESEARCH  ');
    await renameProject(project.id, 'New name');

    expect(await db.projects.get(project.id)).toMatchObject({ id: project.id, name: 'New name' });
    expect((await getSavedPage(item.id))?.projectId).toBe(project.id);
  });

  it('removes a project from the active list and preserves saved, archived and trashed pages and notes', async () => {
    const project = await createProject('Research');
    const current = await savePage(page, project.id);
    const archived = await savePage({ ...page, url: 'https://example.com/archive' }, project.id);
    const trashed = await savePage({ ...page, url: 'https://example.com/trash' }, project.id);
    await archiveSavedPages([archived.id]);
    await trashSavedPage(trashed.id);
    const note = await saveItemNote(current.id, { handwrittenMd: 'Keep', displayMode: 'text' });

    await trashProject(project.id);
    await trashProject(project.id);

    expect(await listProjects()).toEqual([]);
    expect(await db.projects.get(project.id)).toMatchObject({ deletedAt: expect.any(Number) });
    expect(await db.items.get(current.id)).toMatchObject({ projectId: null, savedAt: current.savedAt, deletedAt: null, archivedAt: null });
    expect(await db.items.get(archived.id)).toMatchObject({ projectId: null, deletedAt: null, archivedAt: expect.any(Number) });
    expect(await db.items.get(trashed.id)).toMatchObject({ projectId: null, deletedAt: expect.any(Number) });
    expect(await getItemNote(current.id)).toEqual(note);
    await expect(renameProject(project.id, 'Restored')).rejects.toThrow('NO_PROJECT');
  });

  it('reorders multiple selected pages together while preserving their relative order', async () => {
    const first = await savePage({ ...page, url: 'https://example.com/1', title: 'One' });
    const second = await savePage({ ...page, url: 'https://example.com/2', title: 'Two' });
    const third = await savePage({ ...page, url: 'https://example.com/3', title: 'Three' });
    const fourth = await savePage({ ...page, url: 'https://example.com/4', title: 'Four' });
    await db.items.bulkUpdate([
      { key: first.id, changes: { sortOrder: 40 } },
      { key: second.id, changes: { sortOrder: 30 } },
      { key: third.id, changes: { sortOrder: 20 } },
      { key: fourth.id, changes: { sortOrder: 10 } },
    ]);

    await moveSavedPagesOrder([first.id, third.id], fourth.id, 'after');
    const ordered = sortSavedPages(await db.items.toArray(), 'custom');
    expect(ordered.map(item => item.id)).toEqual([second.id, fourth.id, first.id, third.id]);
  });

  it('sorts saved pages by title when sort mode is name', async () => {
    const zeta = await savePage({ ...page, url: 'https://example.com/z', title: 'Zeta guide' });
    const alpha = await savePage({ ...page, url: 'https://example.com/a', title: 'Alpha guide' });
    const beta = await savePage({ ...page, url: 'https://example.com/b', title: 'Beta guide' });

    const ordered = sortSavedPages([zeta, alpha, beta], 'name', 'en');
    expect(ordered.map(item => item.id)).toEqual([alpha.id, beta.id, zeta.id]);
  });
});

describe('full-screen drag preview', () => {
  const slots = [
    { id: 'a', left: 0, right: 100, top: 0, bottom: 200 },
    { id: 'b', left: 116, right: 216, top: 0, bottom: 200 },
    { id: 'c', left: 0, right: 100, top: 216, bottom: 376 },
  ];

  it('resolves destinations by row and column, including gaps between cards', () => {
    expect(boardSlotAt(slots, 150, 160)).toBe(1);
    expect(boardSlotAt(slots, 110, 40)).toBe(1);
    expect(boardSlotAt(slots, 150, 240)).toBe(2);
  });

  it('places the source in the target slot and shifts only cards it passes', () => {
    expect([0, 1, 2, 3].map(index => boardDragOrder(index, 0, 2))).toEqual([2, 0, 1, 3]);
    expect([0, 1, 2, 3].map(index => boardDragOrder(index, 3, 1))).toEqual([0, 2, 3, 1]);
    expect([0, 1, 2, 3].map(index => boardDragOrder(index, 2, 2))).toEqual([0, 1, 2, 3]);
  });
});
