import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../src/core/db/database';
import {
  archiveSavedPages, createProject, getItemNote, getSavedPage, moveSavedPages, permanentlyDeleteSavedPage,
  recentPages, saveItemNote, savePage, setSavedPageReadState, trashSavedPage,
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
