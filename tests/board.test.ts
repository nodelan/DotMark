import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  archiveSavedPages, createProject, getItemNote, getSavedPage, listProjects, moveSavedPages, moveSavedPagesOrder,
  permanentlyDeleteSavedPage, recentPages, renameProject, saveItemNote, savePage, setSavedPageReadState,
  sortSavedPages, trashProject, trashSavedPage,
} from '../src/core/db/library';
import type { Item } from '../src/core/db/types';
import { Board } from '../src/ui/board';
import { archivedDaysElapsed, BoardCard, trashDaysRemaining } from '../src/ui/board-card';
import { boardDragOrder, boardSlotAt, useBoardCardDrag } from '../src/ui/board-drag';
import { boardMessages } from '../src/ui/board-messages';
import { PopupEditDialog } from '../src/ui/popup-panels';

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

describe('board search shortcut', () => {
  it('focuses search from the page body and leaves modal focus alone', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
    vi.stubGlobal('chrome', {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(Board)));
      const search = document.querySelector<HTMLInputElement>('.board-search input')!;
      const focus = vi.spyOn(search, 'focus');
      const pressSearch = () => document.body.dispatchEvent(Object.assign(
        new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'k', metaKey: true },
      ));

      expect(pressSearch()).toBe(false);
      expect(focus).toHaveBeenCalledTimes(1);

      const dialog = document.createElement('dialog');
      dialog.setAttribute('open', '');
      document.body.append(dialog);
      expect(pressSearch()).toBe(true);
      expect(focus).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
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

  it('exposes custom-default labels, concise sidebar view labels, and reading status tooltips in Chinese and English', () => {
    expect(boardMessages['zh-CN'].viewBoards).toBe('看板');
    expect(boardMessages['zh-CN'].viewFavorites).toBe('收藏夹');
    expect(boardMessages.en.viewBoards).toBe('Boards');
    expect(boardMessages.en.viewFavorites).toBe('Favorites');
    expect(boardMessages['zh-CN'].sortOptions.custom).toBe('自定义(默认)');
    expect(boardMessages.en.sortOptions.custom).toBe('Custom (Default)');
    expect(boardMessages['zh-CN'].statusTooltip(boardMessages['zh-CN'].stateOptions.unread)).toBe('未读');
    expect(boardMessages['zh-CN'].statusTooltip(boardMessages['zh-CN'].stateOptions.reading)).toBe('在读');
    expect(boardMessages['zh-CN'].statusTooltip(boardMessages['zh-CN'].stateOptions.read)).toBe('已读');
    expect(boardMessages.en.statusTooltip(boardMessages.en.stateOptions.reading)).toBe('Reading');
    expect(boardMessages['zh-CN'].bookmarkSortOptions).toEqual({
      custom: '自定义(默认)',
      date: '日期',
      kind: '种类',
    });
    expect(boardMessages.en.bookmarkSortOptions).toEqual({
      custom: 'Custom (Default)',
      date: 'Date',
      kind: 'Type',
    });
  });

  it('lets the page edit dialog choose and save a project folder via downward dropdown', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const proto = window.HTMLDialogElement?.prototype ?? window.HTMLElement.prototype;
    Object.defineProperty(proto, 'showModal', { value: vi.fn(), configurable: true });
    Object.defineProperty(proto, 'close', { value: vi.fn(), configurable: true });
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(PopupEditDialog, {
          item: { title: 'Article', summary: 'Summary', coverUrl: '', projectId: null },
          projects: [
            { id: 'proj-design', name: '设计' },
            { id: 'proj-dev', name: '开发' },
          ],
          locale: 'zh-CN',
          onSave,
          onClose,
        }));
      });
      const trigger = document.querySelector<HTMLButtonElement>('#edit-pin-project-select')!;
      expect(trigger.dataset.value).toBe('');
      await act(async () => { trigger.click(); });
      const option = document.querySelector<HTMLButtonElement>('[data-option-value="proj-dev"]')!;
      expect(option).not.toBeNull();
      await act(async () => { option.click(); });
      expect(trigger.dataset.value).toBe('proj-dev');

      const form = document.querySelector<HTMLFormElement>('#edit-pin-form')!;
      await act(async () => {
        form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(onSave).toHaveBeenCalledWith({
        title: 'Article',
        summary: 'Summary',
        coverUrl: '',
        projectId: 'proj-dev',
      });
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('renders archive between edit and delete on active cards and shows trash countdown & bottom-right actions on trashed cards', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const now = 1_700_000_000_000;
    expect(trashDaysRemaining(now, now)).toBe(30);
    expect(trashDaysRemaining(now - 10 * dayMs, now)).toBe(20);
    expect(trashDaysRemaining(now - 29.8 * dayMs, now)).toBe(1);
    expect(trashDaysRemaining(now - 35 * dayMs, now)).toBe(1);
    expect(trashDaysRemaining(now, now, 7)).toBe(7);
    expect(trashDaysRemaining(now - 3 * dayMs, now, 7)).toBe(4);
    expect(trashDaysRemaining(now - 10 * dayMs, now, 90)).toBe(80);

    expect(archivedDaysElapsed(now, now)).toBe(0);
    expect(archivedDaysElapsed(now - 0.5 * dayMs, now)).toBe(0);
    expect(archivedDaysElapsed(now - 1 * dayMs, now)).toBe(1);
    expect(archivedDaysElapsed(now - 12.7 * dayMs, now)).toBe(12);

    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const activeItem = await savePage({ ...page, url: 'https://example.com/active', title: 'Active Card' });
    const trashedItem: Item = { ...activeItem, id: 'trashed-1', deletedAt: Date.now() - 5 * dayMs };
    const onArchive = vi.fn();
    const onRestore = vi.fn();
    const onPermanentDelete = vi.fn();
    const noop = () => undefined;
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(BoardCard, {
          item: activeItem,
          locale: 'zh-CN',
          messages: boardMessages['zh-CN'],
          section: 'active',
          selecting: false,
          selected: false,
          statusOpen: false,
          draggable: true,
          dragPlaceholder: false,
          onOpen: noop,
          onNote: noop,
          onSelect: noop,
          onToggleStatus: noop,
          onReadState: noop,
          onDragPointerDown: noop,
          onEdit: noop,
          onArchive,
          onDelete: noop,
          onRestore: noop,
          onPermanentDelete: noop,
        }));
      });
      const inlineButtons = [...document.querySelectorAll<HTMLButtonElement>('.board-inline-actions > button')];
      expect(inlineButtons.map(button => button.getAttribute('aria-label'))).toEqual(['编辑', '归档', '删除']);
      await act(async () => { inlineButtons[1]!.click(); });
      expect(onArchive).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.render(createElement(BoardCard, {
          item: trashedItem,
          locale: 'zh-CN',
          messages: boardMessages['zh-CN'],
          section: 'trash',
          selecting: false,
          selected: false,
          statusOpen: false,
          draggable: false,
          dragPlaceholder: false,
          onOpen: noop,
          onNote: noop,
          onSelect: noop,
          onToggleStatus: noop,
          onReadState: noop,
          onDragPointerDown: noop,
          onDelete: noop,
          onRestore,
          onPermanentDelete,
        }));
      });
      const badge = document.querySelector('.board-card-cover .board-trash-days');
      expect(badge?.textContent).toBe('剩余 25 天');
      const meta = document.querySelector('.board-card-meta[data-has-meta-actions="true"]');
      expect(meta).not.toBeNull();
      const trashButtons = [...(meta?.querySelectorAll<HTMLButtonElement>('.board-card-actions > button') ?? [])];
      expect(trashButtons).toHaveLength(2);
      expect(trashButtons[1]?.className).toContain('board-danger');
      await act(async () => {
        trashButtons[0]!.click();
        trashButtons[1]!.click();
      });
      expect(onRestore).toHaveBeenCalledTimes(1);
      expect(onPermanentDelete).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('shows the top-left project folder badge on active and archived cards, hides it for unsorted, multi-select, and trashed cards', async () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const project = await createProject('设计参考');
    const groupedItem = await savePage({ ...page, url: 'https://example.com/grouped', title: 'Grouped Card' }, project.id);
    const unsortedItem = await savePage({ ...page, url: 'https://example.com/unsorted', title: 'Unsorted Card' });
    const archivedItem: Item = { ...groupedItem, id: 'archived-1', archivedAt: Date.now() };
    const trashedItem: Item = { ...groupedItem, id: 'trashed-2', deletedAt: Date.now() - 3 * dayMs };
    const noop = () => undefined;
    const baseProps = {
      locale: 'zh-CN' as const,
      messages: boardMessages['zh-CN'],
      selecting: false,
      selected: false,
      statusOpen: false,
      draggable: true,
      dragPlaceholder: false,
      onOpen: noop,
      onNote: noop,
      onSelect: noop,
      onToggleStatus: noop,
      onReadState: noop,
      onDragPointerDown: noop,
      onDelete: noop,
      onRestore: noop,
      onPermanentDelete: noop,
    };

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(BoardCard, {
          ...baseProps,
          item: groupedItem,
          projectName: project.name,
          section: 'active',
        }));
      });
      const activeBadge = document.querySelector<HTMLSpanElement>('.board-card-cover .board-card-folder');
      expect(activeBadge).not.toBeNull();
      expect(activeBadge?.getAttribute('title')).toBe('设计参考');
      expect(activeBadge?.querySelector('.material-symbols-outlined')?.textContent).toBe('folder');
      expect(activeBadge?.querySelector('span:last-child')?.textContent).toBe('设计参考');

      await act(async () => {
        root.render(createElement(BoardCard, {
          ...baseProps,
          item: { ...archivedItem, archivedAt: Date.now() - 5 * 24 * 60 * 60 * 1000 },
          projectName: project.name,
          section: 'archive',
          draggable: false,
        }));
      });
      expect(document.querySelector('.board-card-folder')).toBeNull();
      const archivedDaysBadge = document.querySelector<HTMLSpanElement>('.board-card-cover .board-archive-days');
      expect(archivedDaysBadge).not.toBeNull();
      expect(archivedDaysBadge?.textContent).toBe('已归档 5 天');
      expect(archivedDaysBadge?.getAttribute('title')).toBe('已在归档中放置 5 天');
      const archiveActionButtons = [...document.querySelectorAll<HTMLButtonElement>('.board-card-actions > button')];
      expect(archiveActionButtons).toHaveLength(2);
      expect(archiveActionButtons[1]?.className).toContain('board-card-action-delete');

      await act(async () => {
        root.render(createElement(BoardCard, {
          ...baseProps,
          item: { ...archivedItem, archivedAt: Date.now() - 2 * 60 * 60 * 1000 },
          projectName: project.name,
          section: 'archive',
          draggable: false,
        }));
      });
      expect(document.querySelector('.board-card-cover .board-archive-days')?.textContent).toBe('已归档 <1 天');

      await act(async () => {
        root.render(createElement(BoardCard, {
          ...baseProps,
          item: unsortedItem,
          projectName: undefined,
          section: 'active',
        }));
      });
      expect(document.querySelector('.board-card-folder')).toBeNull();

      await act(async () => {
        root.render(createElement(BoardCard, {
          ...baseProps,
          item: groupedItem,
          projectName: project.name,
          section: 'active',
          selecting: true,
        }));
      });
      expect(document.querySelector('.board-card-folder')).toBeNull();
      expect(document.querySelector('.board-select-button')).not.toBeNull();

      await act(async () => {
        root.render(createElement(BoardCard, {
          ...baseProps,
          item: trashedItem,
          projectName: project.name,
          section: 'trash',
          draggable: false,
        }));
      });
      expect(document.querySelector('.board-card-folder')).toBeNull();
      expect(document.querySelector('.board-card-cover .board-trash-days')?.textContent).toBe('剩余 27 天');
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('allows dragging a single card into sidebar folders without grid placeholder reordering when canReorder is false', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const onReorder = vi.fn().mockResolvedValue(undefined);
    const onMove = vi.fn();
    const itemA = await savePage({ ...page, url: 'https://example.com/a', title: 'Alpha' });
    const itemB = await savePage({ ...page, url: 'https://example.com/b', title: 'Beta' });

    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('Node', window.Node);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const flushFrames = () => {
      while (frames.length) frames.shift()?.(0);
    };

    let capturedDrag: ReturnType<typeof useBoardCardDrag> | undefined;
    function Harness({ items }: { items: Item[] }) {
      const drag = useBoardCardDrag({ onReorder, onMove });
      capturedDrag = drag;
      return createElement('div', null,
        createElement('button', {
          type: 'button',
          id: 'target-project',
          'data-project-drop': 'proj-1',
        }),
        createElement('div', {
          ref: drag.grid,
          id: 'grid',
        }, items.map(item => createElement('article', {
          key: item.id,
          'data-card-id': item.id,
          'data-draggable': true,
          onPointerDown: (event: React.PointerEvent<HTMLElement>) => drag.start(event, item, { ids: [item.id], canReorder: false }),
        }))),
      );
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(Harness, { items: [itemA, itemB] }));
      });
      const cardA = document.querySelector<HTMLElement>(`[data-card-id="${itemA.id}"]`)!;
      const grid = document.getElementById('grid')!;
      const targetProject = document.getElementById('target-project')!;
      const pointerEvent = (type: string, clientX: number, clientY: number) => Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        { button: 0, pointerId: 1, clientX, clientY },
      );

      let hitTarget: Element = grid;
      Object.defineProperty(document, 'elementsFromPoint', {
        value: () => [hitTarget],
        configurable: true,
      });

      await act(async () => {
        cardA.dispatchEvent(pointerEvent('pointerdown', 50, 50));
        window.dispatchEvent(pointerEvent('pointermove', 65, 50));
        flushFrames();
      });
      expect(document.documentElement.dataset.dotmarkDragging).toBe('true');
      expect(capturedDrag?.preview).toEqual({ id: itemA.id, ids: [itemA.id], slot: 0, placeholder: false });
      expect(capturedDrag?.draggedItem?.id).toBe(itemA.id);

      await act(async () => {
        window.dispatchEvent(pointerEvent('pointerup', 65, 50));
      });
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();
      expect(onReorder).not.toHaveBeenCalled();

      hitTarget = targetProject;
      await act(async () => {
        cardA.dispatchEvent(pointerEvent('pointerdown', 50, 50));
        window.dispatchEvent(pointerEvent('pointermove', 12, 12));
        window.dispatchEvent(pointerEvent('pointerup', 12, 12));
      });
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();
      expect(onMove).toHaveBeenCalledWith([itemA.id], 'proj-1');
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
