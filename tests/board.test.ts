import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import * as library from '../src/core/db/library';
import {
  archiveSavedPages, createProject, getItemNote, getSavedPage, listProjects, moveSavedPages, moveSavedPagesOrder,
  permanentlyDeleteSavedPage, recentPages, renameProject, saveItemNote, savePage, setSavedPageReadState,
  setSavedPagesDashboard, sortSavedPages, trashProject, trashSavedPage,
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

describe('board Dashboard navigation', () => {
  it('defaults to Dashboard, accepts multi-card drops, preserves directories, and supports removal', async () => {
    const project = await createProject('Research');
    const item = await savePage(page, project.id);
    const inbox = await savePage({ ...page, url: 'https://example.com/inbox', title: 'Inbox Card' });
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
    const permissionEvent = { addListener: vi.fn(), removeListener: vi.fn() };
    vi.stubGlobal('chrome', { permissions: {
      contains: async () => false, onAdded: permissionEvent, onRemoved: permissionEvent,
    } });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;
    const dashboard = () => document.querySelector<HTMLButtonElement>('[data-dashboard-drop]')!;
    const card = (id: string) => document.querySelector<HTMLElement>(`.board-card[data-card-id="${id}"]`);
    const pointer = (type: string, x: number, y: number) => Object.assign(
      new window.Event(type, { bubbles: true, cancelable: true }),
      { button: 0, pointerId: 1, clientX: x, clientY: y },
    );
    const clickButton = (label: string, scope = '') => [...document.querySelectorAll<HTMLButtonElement>(`${scope} button`)]
      .find(button => button.textContent?.endsWith(label))?.click();
    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector('.board-empty strong')?.textContent).toBe(t.emptyDashboard));
      expect(dashboard().getAttribute('aria-current')).toBe('page');
      expect(dashboard().querySelector('svg.dashboard-icon')).not.toBeNull();
      expect(document.querySelector('.board-empty svg.dashboard-icon')).not.toBeNull();
      expect(dashboard().querySelector('.board-nav-count')?.textContent).toBe('0');
      expect(document.querySelector('.board-project-tree .material-symbols-outlined')?.textContent).toBe('folder');
      expect(document.querySelector('.board-project-tree svg.project-home-icon')).toBeNull();

      await act(async () => clickButton(t.allProjects, '.board-empty'));
      expect(card(item.id)).not.toBeNull();
      expect(card(inbox.id)).not.toBeNull();
      await act(async () => clickButton(t.multiSelect, '.board-context-actions'));
      await act(async () => clickButton(t.selectAll, '.board-multi-actions'));
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [dashboard()], configurable: true });
      await act(async () => {
        card(item.id)!.dispatchEvent(pointer('pointerdown', 320, 50));
        window.dispatchEvent(pointer('pointermove', 20, 20));
      });
      expect(dashboard().getAttribute('data-drop-target')).toBe('true');
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 20, 20));
        window.dispatchEvent(new window.Event('click', { cancelable: true }));
        await vi.waitFor(async () => expect((await db.items.get(item.id))?.inDashboard).toBe(true));
      });
      expect(await db.items.get(item.id)).toMatchObject({ inDashboard: true, projectId: project.id });
      expect(await db.items.get(inbox.id)).toMatchObject({ inDashboard: true, projectId: null });
      expect(document.querySelector('.board-feedback')?.textContent).toContain(t.dashboardAdded);

      await act(async () => dashboard().click());
      await vi.waitFor(() => expect(dashboard().querySelector('.board-nav-count')?.textContent).toBe('2'));
      const itemBadges = [...card(item.id)!.querySelectorAll('.board-card-badges > span')];
      expect(itemBadges.map(node => node.className)).toEqual(['board-card-dashboard-badge', 'board-card-folder']);
      expect(itemBadges[0]?.querySelector('svg.dashboard-icon')).not.toBeNull();
      expect(itemBadges[1]?.textContent).toBe(project.name);
      expect(itemBadges[1]?.querySelector('svg, .material-symbols-outlined')).toBeNull();
      const inboxBadges = [...card(inbox.id)!.querySelectorAll('.board-card-badges > span')];
      expect(inboxBadges.map(node => node.className)).toEqual(['board-card-dashboard-badge']);
      expect(card(inbox.id)?.querySelector('.board-card-folder')).toBeNull();

      // Card inline actions in Dashboard are ordered: Edit -> Remove from Dashboard (custom icon) -> Archive -> Delete.
      const inlineButtons = [...card(item.id)!.querySelectorAll<HTMLButtonElement>('.board-inline-actions > button')];
      expect(inlineButtons.map(button => button.getAttribute('aria-label'))).toEqual([
        t.edit,
        t.dashboardRemove,
        t.archiveAction,
        t.deleteAction,
      ]);
      expect(inlineButtons[1]?.querySelector('svg.dashboard-remove-icon')).not.toBeNull();

      // Dashboard multi-select toolbar exposes a direct top-level Remove from Dashboard button.
      await act(async () => clickButton(t.multiSelect, '.board-context-actions'));
      await act(async () => clickButton(t.selectAll, '.board-multi-actions'));
      const multiRemoveBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-multi-actions > button')]
        .find(button => button.textContent?.includes(t.dashboardRemove));
      expect(multiRemoveBtn).toBeTruthy();
      expect(multiRemoveBtn?.querySelector('svg.dashboard-remove-icon')).not.toBeNull();
      await act(async () => {
        multiRemoveBtn!.click();
        await vi.waitFor(async () => expect((await db.items.get(inbox.id))?.inDashboard).toBe(false));
      });
      expect(await db.items.get(item.id)).toMatchObject({ projectId: project.id, deletedAt: null, inDashboard: false });
      expect(await db.items.get(inbox.id)).toMatchObject({ projectId: null, deletedAt: null, inDashboard: false });
      await vi.waitFor(() => expect(dashboard().querySelector('.board-nav-count')?.textContent).toBe('0'));

      // Re-add item and verify single-card Remove from Dashboard button still works.
      await setSavedPagesDashboard([item.id], true);
      await vi.waitFor(() => expect(card(item.id)).not.toBeNull());
      await act(async () => {
        card(item.id)?.querySelector<HTMLButtonElement>(`[aria-label="${t.dashboardRemove}"]`)?.click();
        await vi.waitFor(async () => expect((await db.items.get(item.id))?.inDashboard).toBe(false));
      });
      expect(await db.items.get(item.id)).toMatchObject({ projectId: project.id, deletedAt: null, inDashboard: false });
      await vi.waitFor(() => expect(card(item.id)).toBeNull());

      await act(async () => document.querySelector<HTMLButtonElement>('.board-all-projects')?.click());
      await act(async () => clickButton(t.viewFavorites, '.board-view-switch'));
      await act(async () => clickButton(t.viewBoards, '.board-view-switch'));
      expect(dashboard().getAttribute('aria-current')).toBe('page');
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('animates project folders, settles the preview through the write, and preserves navigation and the directory menu', async () => {
    const projects = [await createProject('Alpha'), await createProject('Beta'), await createProject('Gamma')];
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
    vi.stubGlobal('chrome', {});
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.getElementById('root')!);
    const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[data-project-order-id]')];
    const pointer = (type: string, y: number) => Object.assign(
      new window.Event(type, { bubbles: true, cancelable: true }),
      { button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, isPrimary: true, clientX: 10, clientY: y },
    );
    const moveTo = (y: number) => act(async () => window.dispatchEvent(pointer('pointermove', y)));
    const persist = library.moveProjectOrder;
    let completeWrite!: () => void;
    const writeGate = new Promise<void>(resolve => { completeWrite = resolve; });
    const moveProject = vi.spyOn(library, 'moveProjectOrder').mockImplementation(async (...args) => {
      await writeGate;
      await persist(...args);
    });
    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(rows()).toHaveLength(3));
      const [first, second] = rows() as [HTMLButtonElement, HTMLButtonElement, HTMLButtonElement];
      const tree = document.querySelector<HTMLElement>('.board-project-tree')!;
      const wrappers = rows().map(button => button.parentElement!);
      const visualOrder = () => [...wrappers].sort((a, b) => Number(a.style.order) - Number(b.style.order));
      const orders = () => wrappers.map(row => Number(row.style.order));
      const peer = second.parentElement!;
      let peerShift = 0;
      const cancel = vi.fn(() => { peerShift = 0; });
      const animate = vi.fn().mockReturnValue({ cancel });
      Object.defineProperty(peer, 'animate', { value: animate });
      Object.defineProperty(tree, 'getBoundingClientRect', { value: () => ({ top: 0, left: 0, right: 200 }) });
      for (const row of wrappers) {
        Object.defineProperties(row, {
          offsetTop: { get: () => visualOrder().indexOf(row) * 28 },
          offsetHeight: { value: 24 },
          getBoundingClientRect: { value: () => ({ top: row.offsetTop + (row === peer ? peerShift : 0), left: 0 }) },
        });
      }
      expect(first.dataset.projectDrop).toBe(projects[0]!.id);

      await act(async () => {
        first.dispatchEvent(pointer('pointerdown', 10));
        window.dispatchEvent(pointer('pointermove', 12));
        window.dispatchEvent(pointer('pointerup', 12));
        first.click();
      });
      expect(first.getAttribute('aria-current')).toBe('page');
      await act(async () => first.dispatchEvent(pointer('pointerdown', 10)));
      await moveTo(31);
      expect(orders()).toEqual([0, 0, 0]);
      expect(document.documentElement.dataset.dotmarkDragging).toBe('true');
      expect(first.getAttribute('data-directory-placeholder')).toBe('true');
      const ghost = document.querySelector<HTMLElement>('.board-drag-ghost-stack[data-kind="project"]')!;
      expect(ghost.dataset.visible).toBe('true');
      expect(ghost.dataset.compact).toBe('true');
      expect(ghost.textContent).toContain('Alpha');
      expect(ghost.querySelector('.material-symbols-outlined')?.textContent).toBe('folder');
      expect(ghost.style.transform).toBe('translate3d(10px, 31px, 0)');
      await moveTo(38);
      expect(orders()).toEqual([1, 0, 2]);
      expect(animate.mock.calls[0]?.[0]).toEqual([{ transform: 'translateY(28px)' }, { transform: 'none' }]);
      peerShift = 12;
      await moveTo(25);
      expect(orders()).toEqual([1, 0, 2]);
      expect(animate).toHaveBeenCalledTimes(1);
      await moveTo(10);
      expect(cancel).toHaveBeenCalledOnce();
      expect(animate.mock.calls[1]?.[0]).toEqual([{ transform: 'translateY(-16px)' }, { transform: 'none' }]);
      for (const type of ['keydown', 'blur', 'contextmenu', 'dragstart', 'pointercancel', 'pointerdown']) {
        await moveTo(69);
        expect(orders()).toEqual([2, 0, 1]);
        const event = Object.assign(pointer(type, 69), { key: 'Escape' });
        await act(async () => { window.dispatchEvent(event); });
        expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();
        expect(first.hasAttribute('data-directory-placeholder')).toBe(false);
        expect(orders()).toEqual([0, 0, 0]);
        expect(event.defaultPrevented).toBe(type === 'dragstart');
        await act(async () => first.dispatchEvent(pointer('pointerdown', 10)));
      }
      expect(moveProject).not.toHaveBeenCalled();
      Object.defineProperty(window, 'matchMedia', { value: () => ({ matches: true }), configurable: true });
      animate.mockClear();
      await moveTo(69);
      expect(orders()).toEqual([2, 0, 1]);
      expect(animate).not.toHaveBeenCalled();
      expect(document.querySelector('[data-directory-insertion]')).toBeNull();

      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 69));
        window.dispatchEvent(new window.Event('click', { cancelable: true }));
      });
      expect(moveProject).toHaveBeenCalledExactlyOnceWith(projects[0]!.id, projects[2]!.id, 'after');
      expect(orders()).toEqual([2, 0, 1]);
      expect(first.hasAttribute('data-directory-placeholder')).toBe(false);
      expect(ghost.isConnected).toBe(false);
      expect((await listProjects()).map(project => project.name)).toEqual(['Alpha', 'Beta', 'Gamma']);
      expect(document.querySelector('dialog')).toBeNull();
      expect(document.documentElement.dataset.dotmarkDragging).toBeUndefined();
      await act(async () => {
        completeWrite();
        await vi.waitFor(async () => expect((await listProjects()).at(-1)?.id).toBe(projects[0]!.id));
      });
      await vi.waitFor(() => expect(rows().at(-1)?.dataset.projectOrderId).toBe(projects[0]!.id));
      expect(orders()).toEqual([0, 0, 0]);
      await act(async () => first.dispatchEvent(Object.assign(new window.Event('keydown', {
        bubbles: true, cancelable: true,
      }), { key: 'F10', shiftKey: true })));
      expect(document.querySelector('.board-directory-menu')).not.toBeNull();
    } finally {
      completeWrite();
      moveProject.mockRestore();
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

  it('shows the top-left project folder badge for grouped active cards, including during multi-select', async () => {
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
          note: {
            id: 'n-preview',
            itemId: groupedItem.id,
            sourceUrl: groupedItem.url,
            handwrittenMd: '这是我设计的看板说明',
            aiSummaryMd: '',
            displayMode: 'text',
            anchors: [],
            createdAt: 1,
            updatedAt: 1,
            deletedAt: null,
          },
          projectName: project.name,
          section: 'active',
        }));
      });
      const notePreview = document.querySelector<HTMLButtonElement>('.board-note-preview');
      expect(notePreview).not.toBeNull();
      expect(notePreview?.querySelector('span:first-child')?.textContent).toBe('这是我设计的看板说明');
      expect(notePreview?.querySelector('strong')).toBeNull();
      expect(notePreview?.querySelector('.board-note-chip')?.textContent).toBe('笔记');

      const activeBadge = document.querySelector<HTMLSpanElement>('.board-card-cover .board-card-folder');
      expect(activeBadge).not.toBeNull();
      expect(activeBadge?.getAttribute('title')).toBe('设计参考');
      expect(activeBadge?.querySelector('.material-symbols-outlined, svg')).toBeNull();
      expect(activeBadge?.querySelector('span')?.textContent).toBe('设计参考');
      expect(document.querySelector('.board-card-dashboard-badge')).toBeNull();

      await act(async () => {
        root.render(createElement(BoardCard, {
          ...baseProps,
          item: { ...groupedItem, inDashboard: true },
          projectName: project.name,
          section: 'active',
        }));
      });
      const dualBadges = [...document.querySelectorAll<HTMLSpanElement>('.board-card-cover .board-card-badges > span')];
      expect(dualBadges.map(node => node.className)).toEqual(['board-card-dashboard-badge', 'board-card-folder']);
      expect(dualBadges[0]?.querySelector('svg.dashboard-icon')).not.toBeNull();
      expect(dualBadges[1]?.getAttribute('title')).toBe('设计参考');
      expect(dualBadges[1]?.querySelector('.material-symbols-outlined, svg')).toBeNull();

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
      expect(document.querySelector('.board-card-folder')?.textContent).toBe('设计参考');
      expect(document.querySelector('.board-select-button')).not.toBeNull();

      await act(async () => {
        root.render(createElement(BoardCard, {
          ...baseProps,
          item: { ...unsortedItem, inDashboard: true },
          projectName: undefined,
          section: 'active',
          selecting: true,
        }));
      });
      expect(document.querySelector('.board-card-dashboard-badge svg.dashboard-icon')).not.toBeNull();
      expect(document.querySelector('.board-card-folder')).toBeNull();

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

  it('adds a browser bookmark from full-screen Favorites directly to Unsorted without altering existing project items', async () => {
    const project = await createProject('设计参考');
    const existingItem = await savePage({ ...page, url: 'https://existing.example/guide', title: 'Existing Guide' }, project.id);
    const event = { addListener: vi.fn(), removeListener: vi.fn() };
    const bookmarkTree = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bookmarks bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [{
          id: 'folder-reading',
          parentId: '1',
          index: 0,
          title: 'Reading',
          syncing: false,
          children: [
            { id: 'bm-new', parentId: 'folder-reading', index: 0, title: 'Fresh Bookmark', url: 'https://fresh.example/article', syncing: false },
            { id: 'bm-existing', parentId: 'folder-reading', index: 1, title: 'Existing Guide', url: existingItem.url, syncing: false },
          ],
        }],
      }],
    }];

    const requestPermission = vi.fn().mockResolvedValue(true);
    const removePermission = vi.fn().mockResolvedValue(true);
    const containsPermission = vi.fn(async (permission?: chrome.permissions.Permissions) => Boolean(permission?.permissions?.includes('bookmarks')));
    const sendMessage = vi.fn(async (message: { type: string; url?: string; title?: string; projectId?: string | null }) => {
      if (message.type === 'DOTMARK_SAVE_BOOKMARK' && message.url) {
        const saved = await savePage({
          url: message.url,
          title: message.title || message.url,
          summary: '',
          siteName: 'fresh.example',
          coverUrl: '',
          faviconUrl: '',
        }, message.projectId ?? null);
        return { ok: true, data: { itemId: saved.id, alreadyInBoard: false } };
      }
      return { ok: true, data: {} };
    });

    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('navigator', { language: 'zh-CN', platform: 'MacIntel' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path: string) => `chrome-extension://dotmark/${path}`, sendMessage },
      permissions: { contains: containsPermission, request: requestPermission, remove: removePermission, onAdded: event, onRemoved: event },
      storage: { local: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) }, onChanged: event },
      bookmarks: {
        getTree: vi.fn().mockResolvedValue(bookmarkTree),
        onCreated: event, onRemoved: event, onChanged: event, onMoved: event, onChildrenReordered: event, onImportEnded: event,
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });

      // Switch to Favorites and open the Reading folder.
      const favoritesTab = [...document.querySelectorAll<HTMLButtonElement>('.board-view-switch button')]
        .find(button => button.textContent === '收藏夹')!;
      await act(async () => { favoritesTab.click(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      const folderButton = document.querySelector<HTMLButtonElement>('.board-bookmark-folder[data-bookmark-folder-id="folder-reading"]')!;
      await act(async () => { folderButton.click(); });

      const existingAddButton = document.querySelector<HTMLButtonElement>('[data-bookmark-id="bm-existing"] .pin-action-board')!;
      expect(existingAddButton.disabled).toBe(true);
      expect(existingAddButton.getAttribute('aria-label')).toBe('已在项目看板');

      const newAddButton = document.querySelector<HTMLButtonElement>('[data-bookmark-id="bm-new"] .pin-action-board')!;
      expect(newAddButton.disabled).toBe(false);
      expect(newAddButton.getAttribute('aria-label')).toBe('添加到项目看板');

      await act(async () => { newAddButton.click(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });

      // Adding a bookmark must NOT trigger a per-site permission prompt (A1 removed).
      expect(requestPermission).not.toHaveBeenCalled();
      expect(sendMessage).toHaveBeenCalledWith({
        type: 'DOTMARK_SAVE_BOOKMARK',
        url: 'https://fresh.example/article',
        title: 'Fresh Bookmark',
        projectId: null,
      });

      const items = await db.items.toArray();
      const added = items.find(item => item.url === 'https://fresh.example/article');
      expect(added).toBeDefined();
      expect(added?.title).toBe('Fresh Bookmark');
      expect(added?.projectId).toBeNull();
      expect(added?.deletedAt).toBeNull();
      expect(added?.archivedAt).toBeNull();

      // Existing item remains in its original project folder.
      expect((await db.items.get(existingItem.id))?.projectId).toBe(project.id);
      expect(document.querySelector('.board-feedback [role="status"]')?.textContent).toBe('已添加到项目看板「未整理」。');
      expect(document.querySelector<HTMLButtonElement>('[data-bookmark-id="bm-new"] .pin-action-board')?.disabled).toBe(true);

      // A2 one-time toggle in Favorites header requests and revokes all-site host permissions.
      const toggle = document.querySelector<HTMLButtonElement>('.board-permission-toggle[role="switch"]')!;
      expect(toggle).not.toBeNull();
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      await act(async () => { toggle.click(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      expect(requestPermission).toHaveBeenCalledWith({ origins: ['http://*/*', 'https://*/*'] });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(document.querySelector('.board-feedback [role="status"]')?.textContent).toBe('已开启自动获取书签封面与摘要。');

      await act(async () => { toggle.click(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      expect(removePermission).toHaveBeenCalledWith({ origins: ['http://*/*', 'https://*/*'] });
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(document.querySelector('.board-feedback [role="status"]')?.textContent).toBe('已关闭自动获取书签封面与摘要。');
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('falls back to Chrome local _favicon cache in display layer when cover and faviconUrl are empty', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path: string) => `chrome-extension://dotmark/${path}` },
    });

    const item = await savePage({
      url: 'https://nofavicon.example/docs',
      title: 'No Favicon',
      summary: '',
      siteName: 'nofavicon.example',
      coverUrl: '',
      faviconUrl: '',
    }, null);
    const noop = () => undefined;
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => {
        root.render(createElement(BoardCard, {
          item,
          locale: 'zh-CN',
          messages: boardMessages['zh-CN'],
          section: 'active',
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
          onRestore: noop,
          onPermanentDelete: noop,
        }));
      });
      const coverImg = document.querySelector<HTMLImageElement>('.board-card-cover .popup-cover-logo img');
      const sourceImg = document.querySelector<HTMLImageElement>('.board-source-icon img.source-favicon');
      expect(coverImg?.getAttribute('src')).toBe('chrome-extension://dotmark/_favicon/?pageUrl=https%3A%2F%2Fnofavicon.example%2Fdocs&size=64');
      expect(sourceImg?.getAttribute('src')).toBe('chrome-extension://dotmark/_favicon/?pageUrl=https%3A%2F%2Fnofavicon.example%2Fdocs&size=32');
      // IndexedDB record stays clean without extension URLs.
      expect((await db.items.get(item.id))?.faviconUrl).toBe('');
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('supports multi-select in Archive and Recently deleted (boards + bookmarks) and places Clear all left of Select and view switch', async () => {
    const archivedA = await savePage({ ...page, url: 'https://example.com/arch-a', title: 'Archived A' });
    const archivedB = await savePage({ ...page, url: 'https://example.com/arch-b', title: 'Archived B' });
    await archiveSavedPages([archivedA.id, archivedB.id], true);

    const trashedA = await savePage({ ...page, url: 'https://example.com/trash-a', title: 'Trash A' });
    const trashedB = await savePage({ ...page, url: 'https://example.com/trash-b', title: 'Trash B' });
    const trashedC = await savePage({ ...page, url: 'https://example.com/trash-c', title: 'Trash C' });
    await trashSavedPage(trashedA.id);
    await trashSavedPage(trashedB.id);
    await trashSavedPage(trashedC.id);

    const now = Date.now();
    let storedBookmarkTrash = [
      { id: 'bm-t1', originalId: 'b1', parentId: '1', parentTitle: 'Bar', index: 0, title: 'BM 1', url: 'https://bm1.example/', domain: 'bm1.example', deletedAt: now },
      { id: 'bm-t2', originalId: 'b2', parentId: '1', parentTitle: 'Bar', index: 1, title: 'BM 2', url: 'https://bm2.example/', domain: 'bm2.example', deletedAt: now - 1000 },
      { id: 'bm-t3', originalId: 'b3', parentId: '1', parentTitle: 'Bar', index: 2, title: 'BM 3', url: 'https://bm3.example/', domain: 'bm3.example', deletedAt: now - 2000 },
    ];
    const storageListeners: Array<(changes: Record<string, { newValue?: unknown }>, area: string) => void> = [];
    const bookmarkCreate = vi.fn().mockResolvedValue({ id: 'restored-bm' });
    const event = { addListener: vi.fn(), removeListener: vi.fn() };

    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('navigator', { language: 'zh-CN', platform: 'MacIntel' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path: string) => `chrome-extension://dotmark/${path}` },
      permissions: { contains: vi.fn().mockResolvedValue(false), onAdded: event, onRemoved: event },
      storage: {
        local: {
          get: vi.fn(async () => ({ 'dotmark.bookmark-trash': storedBookmarkTrash })),
          set: vi.fn(async (patch: Record<string, unknown>) => {
            if ('dotmark.bookmark-trash' in patch) {
              storedBookmarkTrash = patch['dotmark.bookmark-trash'] as typeof storedBookmarkTrash;
              for (const listener of storageListeners) {
                listener({ 'dotmark.bookmark-trash': { newValue: storedBookmarkTrash } }, 'local');
              }
            }
          }),
        },
        onChanged: {
          addListener: (listener: (changes: Record<string, { newValue?: unknown }>, area: string) => void) => storageListeners.push(listener),
          removeListener: vi.fn(),
        },
      },
      bookmarks: {
        get: vi.fn().mockResolvedValue([{ id: '1', title: 'Bookmarks bar', syncing: false }]),
        getChildren: vi.fn().mockResolvedValue([]),
        create: bookmarkCreate,
        getTree: vi.fn().mockResolvedValue([{ id: '0', title: '', children: [{ id: '1', title: 'Bar', folderType: 'bookmarks-bar', children: [] }] }]),
        onCreated: event, onRemoved: event, onChanged: event, onMoved: event, onChildrenReordered: event, onImportEnded: event,
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });

      // 1. Archive multi-select: select Archived A and restore it.
      const archiveNav = [...document.querySelectorAll<HTMLButtonElement>('.board-sidebar-footer .board-nav-item')]
        .find(btn => btn.textContent?.includes('归档'))!;
      await act(async () => { archiveNav.click(); });
      const archiveSelectToggle = [...document.querySelectorAll<HTMLButtonElement>('.board-context-actions button')]
        .find(btn => btn.textContent?.includes('多选'))!;
      await act(async () => { archiveSelectToggle.click(); });
      expect(document.querySelectorAll('.board-card .board-select-button')).toHaveLength(2);
      expect(document.querySelector('.board-card .board-card-actions')).toBeNull();
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-card-id="${archivedA.id}"] .board-select-button`)!.click();
      });
      const archiveRestoreBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-multi-actions button')]
        .find(btn => btn.textContent?.includes('恢复'))!;
      await act(async () => { archiveRestoreBtn.click(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect((await db.items.get(archivedA.id))?.archivedAt).toBeNull();
      expect((await db.items.get(archivedB.id))?.archivedAt).not.toBeNull();

      // 2. Trash toolbar layout order (left -> right): [全部清除] -> [多选] -> [项目看板|浏览器书签].
      const trashNav = [...document.querySelectorAll<HTMLButtonElement>('.board-sidebar-footer .board-nav-item')]
        .find(btn => btn.textContent?.includes('近期删除'))!;
      await act(async () => { trashNav.click(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      const contextChildren = [...document.querySelectorAll<HTMLElement>('.board-context-actions > *')];
      expect(contextChildren.map(el => el.textContent?.trim())).toEqual([
        '全部清除',
        '多选',
        expect.stringContaining('项目看板'),
      ]);
      expect(contextChildren[2]?.className).toContain('board-trash-switch');

      // Board trash multi-select: permanently delete Trash A + Trash B, then Clear all removes Trash C.
      await act(async () => { (contextChildren[1] as HTMLButtonElement).click(); });
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-card-id="${trashedA.id}"] .board-select-button`)!.click();
        document.querySelector<HTMLButtonElement>(`[data-card-id="${trashedB.id}"] .board-select-button`)!.click();
      });
      const permanentBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-multi-actions button')]
        .find(btn => btn.textContent?.includes('彻底删除'))!;
      await act(async () => { permanentBtn.click(); });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#board-confirm-dialog .popup-panel-danger')!.click();
      });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect(await db.items.get(trashedA.id)).toBeUndefined();
      expect(await db.items.get(trashedB.id)).toBeUndefined();
      expect(await db.items.get(trashedC.id)).toBeDefined();

      const clearAllBoardsBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-context-actions > button')]
        .find(btn => btn.textContent === '全部清除')!;
      await act(async () => { clearAllBoardsBtn.click(); });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#board-confirm-dialog .popup-panel-danger')!.click();
      });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect(await db.items.get(trashedC.id)).toBeUndefined();
      expect(clearAllBoardsBtn.disabled).toBe(true);

      // 3. Browser bookmarks trash multi-select: restore BM 1, permanently delete BM 2, then Clear all removes BM 3.
      const bmSwitchBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-trash-switch button')]
        .find(btn => btn.textContent?.includes('浏览器书签'))!;
      await act(async () => { bmSwitchBtn.click(); });
      const bmSelectToggle = [...document.querySelectorAll<HTMLButtonElement>('.board-context-actions > button')]
        .find(btn => btn.textContent?.includes('多选'))!;
      await act(async () => { bmSelectToggle.click(); });
      const bmCheckboxes = [...document.querySelectorAll<HTMLButtonElement>('.board-bookmark-select-button')];
      expect(bmCheckboxes).toHaveLength(3);
      await act(async () => { bmCheckboxes[0]!.click(); });
      const bmRestoreBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-multi-actions button')]
        .find(btn => btn.textContent?.includes('恢复'))!;
      await act(async () => { bmRestoreBtn.click(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect(bookmarkCreate).toHaveBeenCalledTimes(1);
      expect(storedBookmarkTrash.map(entry => entry.id)).toEqual(['bm-t2', 'bm-t3']);

      await act(async () => { bmSelectToggle.click(); });
      await act(async () => {
        document.querySelectorAll<HTMLButtonElement>('.board-bookmark-select-button')[0]!.click();
      });
      const bmDeleteBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-multi-actions button')]
        .find(btn => btn.textContent?.includes('彻底删除'))!;
      await act(async () => { bmDeleteBtn.click(); });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#board-confirm-dialog .popup-panel-danger')!.click();
      });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect(storedBookmarkTrash.map(entry => entry.id)).toEqual(['bm-t3']);

      const clearAllBmBtn = [...document.querySelectorAll<HTMLButtonElement>('.board-context-actions > button')]
        .find(btn => btn.textContent === '全部清除')!;
      await act(async () => { clearAllBmBtn.click(); });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#board-confirm-dialog .popup-panel-danger')!.click();
      });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect(storedBookmarkTrash).toEqual([]);
      expect(clearAllBmBtn.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it('prompts to restore from Trash (to Unsorted) or Archive (to original folder) when adding a bookmark in Favorites', async () => {
    const project = await createProject('设计参考');
    const trashedItem = await savePage({ ...page, url: 'https://trashed.example/page', title: 'Trashed Page' }, project.id);
    await trashSavedPage(trashedItem.id);
    const archivedItem = await savePage({ ...page, url: 'https://archived.example/page', title: 'Archived Page' }, project.id);
    await archiveSavedPages([archivedItem.id], true);

    const event = { addListener: vi.fn(), removeListener: vi.fn() };
    const sendMessage = vi.fn().mockResolvedValue({ ok: true, data: {} });
    const bookmarkTree = [{
      id: '0',
      title: '',
      syncing: false,
      children: [{
        id: '1',
        parentId: '0',
        title: 'Bookmarks bar',
        folderType: 'bookmarks-bar',
        syncing: false,
        children: [{
          id: 'folder-work',
          parentId: '1',
          index: 0,
          title: 'Work',
          syncing: false,
          children: [
            { id: 'bm-trashed', parentId: 'folder-work', index: 0, title: 'Trashed Page', url: trashedItem.url, syncing: false },
            { id: 'bm-archived', parentId: 'folder-work', index: 1, title: 'Archived Page', url: archivedItem.url, syncing: false },
          ],
        }],
      }],
    }];

    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('navigator', { language: 'zh-CN', platform: 'MacIntel' });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('chrome', {
      runtime: { getURL: (path: string) => `chrome-extension://dotmark/${path}`, sendMessage },
      permissions: { contains: vi.fn().mockResolvedValue(true), onAdded: event, onRemoved: event },
      storage: { local: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined) }, onChanged: event },
      bookmarks: {
        getTree: vi.fn().mockResolvedValue(bookmarkTree),
        onCreated: event, onRemoved: event, onChanged: event, onMoved: event, onChildrenReordered: event, onImportEnded: event,
      },
    });

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => { root.render(createElement(Board)); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });

      const favoritesTab = [...document.querySelectorAll<HTMLButtonElement>('.board-view-switch button')]
        .find(button => button.textContent === '收藏夹')!;
      await act(async () => { favoritesTab.click(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('.board-bookmark-folder[data-bookmark-folder-id="folder-work"]')!.click();
      });

      // 1. Trashed bookmark prompts restore -> confirm restores to Unsorted (projectId: null).
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-id="bm-trashed"] .pin-action-board')!.click();
      });
      const trashModal = document.getElementById('restore-pin-modal')!;
      expect(trashModal).not.toBeNull();
      expect(trashModal.querySelector('h2')?.textContent).toBe('从近期删除中恢复？');
      expect(trashModal.querySelector('.popup-delete-description')?.textContent).toBe('该网页已收藏，目前位于「近期删除」中。是否立即恢复？');
      expect(trashModal.querySelector('.popup-delete-target')?.textContent).toBe('Trashed Page');
      expect(sendMessage).not.toHaveBeenCalled();

      // Cancel keeps it in Trash.
      await act(async () => {
        trashModal.querySelector<HTMLButtonElement>('.popup-panel-secondary')!.click();
      });
      expect(document.getElementById('restore-pin-modal')).toBeNull();
      expect((await db.items.get(trashedItem.id))?.deletedAt).not.toBeNull();

      // Re-click and confirm restore -> moved to Unsorted.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-id="bm-trashed"] .pin-action-board')!.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#restore-pin-modal .popup-panel-primary')!.click();
      });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect(await db.items.get(trashedItem.id)).toMatchObject({ deletedAt: null, archivedAt: null, projectId: null });
      expect(sendMessage).not.toHaveBeenCalled();

      // 2. Archived bookmark prompts restore -> confirm restores to original project folder.
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-bookmark-id="bm-archived"] .pin-action-board')!.click();
      });
      const archiveModal = document.getElementById('restore-pin-modal')!;
      expect(archiveModal).not.toBeNull();
      expect(archiveModal.querySelector('h2')?.textContent).toBe('从归档中恢复？');
      expect(archiveModal.querySelector('.popup-delete-description')?.textContent).toBe('该网页已收藏，目前位于「归档」中。是否立即恢复？');
      expect(archiveModal.querySelector('.popup-delete-target')?.textContent).toBe('Archived Page');
      await act(async () => {
        archiveModal.querySelector<HTMLButtonElement>('.popup-panel-primary')!.click();
      });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
      expect(await db.items.get(archivedItem.id)).toMatchObject({ deletedAt: null, archivedAt: null, projectId: project.id });
      expect(sendMessage).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });
});
