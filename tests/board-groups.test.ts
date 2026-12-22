import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import {
  createBoardGroup, createProject, listBoardGroups, listProjects, moveBoardGroupOrder, moveSavedPages,
  moveSavedPagesToGroup, renameBoardGroup, savePage, setBoardGroupCollapsed, shiftBoardGroupOrder,
  trashBoardGroup, trashProject, updateSavedPage,
} from '../src/core/db/library';
import { resetHlcState } from '../src/core/sync/board-merge';
import { Board } from '../src/ui/board';
import { boardMessages } from '../src/ui/board-messages';
import { PopupEditDialog } from '../src/ui/popup-panels';

const basePage = {
  summary: 'Summary',
  siteName: 'Example',
  coverUrl: '',
  faviconUrl: '',
};

afterEach(async () => {
  resetHlcState();
  await Promise.all([
    db.projects.clear(), db.boardGroups.clear(), db.items.clear(), db.notes.clear(),
    db.settings.clear(), db.localSecrets.clear(), db.localHandles.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('chrome', {});
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(window.HTMLElement.prototype, 'showModal', {
    value: function showModal(this: HTMLElement) { this.setAttribute('open', ''); },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'close', {
    value: function close(this: HTMLElement) { this.removeAttribute('open'); },
    configurable: true,
  });
  Object.defineProperty(window.HTMLElement.prototype, 'select', {
    value: () => {},
    configurable: true,
  });
  return { document, window };
}

function setInputValue(window: { Event: typeof Event }, input: HTMLInputElement, text: string) {
  input.value = text;
  const propsKey = Object.keys(input).find(key => key.startsWith('__reactProps$'));
  const props = propsKey
    ? (input as unknown as Record<string, { onChange?: (e: { currentTarget: HTMLInputElement; target: HTMLInputElement }) => void }>)[propsKey]
    : undefined;
  if (props?.onChange) props.onChange({ currentTarget: input, target: input });
  else input.dispatchEvent(new window.Event('input', { bubbles: true }));
}

describe('BoardGroup DB domain layer', () => {
  it('validates names, enforces per-project uniqueness, reorders safely, and releases items on delete', async () => {
    const projectA = await createProject('Alpha');
    const projectB = await createProject('Beta');

    await expect(createBoardGroup(projectA.id, '   ')).rejects.toThrow('INVALID_GROUP_NAME');
    await expect(createBoardGroup(projectA.id, 'x'.repeat(29))).rejects.toThrow('INVALID_GROUP_NAME');

    const g1 = await createBoardGroup(projectA.id, 'Refs');
    await expect(createBoardGroup(projectA.id, 'refs')).rejects.toThrow('GROUP_NAME_TAKEN');
    // Same group name is allowed inside a different project board.
    const gOther = await createBoardGroup(projectB.id, 'Refs');
    expect(gOther.projectId).toBe(projectB.id);

    const g2 = await createBoardGroup(projectA.id, 'Deep Dive');
    const g3 = await createBoardGroup(projectA.id, 'Archive Picks');
    expect((await listBoardGroups(projectA.id)).map(g => g.id)).toEqual([g1.id, g2.id, g3.id]);

    await renameBoardGroup(g2.id, 'Reading List');
    await expect(renameBoardGroup(g2.id, 'REFS')).rejects.toThrow('GROUP_NAME_TAKEN');
    expect((await db.boardGroups.get(g2.id))?.name).toBe('Reading List');

    await setBoardGroupCollapsed(g1.id, true);
    expect((await db.boardGroups.get(g1.id))?.collapsed).toBe(true);

    await shiftBoardGroupOrder(g3.id, 'up');
    expect((await listBoardGroups(projectA.id)).map(g => g.id)).toEqual([g1.id, g3.id, g2.id]);
    await moveBoardGroupOrder(g2.id, g1.id, 'before');
    expect((await listBoardGroups(projectA.id)).map(g => g.id)).toEqual([g2.id, g1.id, g3.id]);

    // Deleting a group must NEVER delete its items; it releases them back to ungrouped (groupId: null).
    const item = await savePage({ ...basePage, url: 'https://example.org/a', title: 'A' }, projectA.id);
    await moveSavedPagesToGroup([item.id], g1.id);
    expect((await db.items.get(item.id))?.groupId).toBe(g1.id);

    await trashBoardGroup(g1.id);
    expect((await db.boardGroups.get(g1.id))?.deletedAt).not.toBeNull();
    expect(await db.items.get(item.id)).toMatchObject({ projectId: projectA.id, groupId: null, deletedAt: null });
    expect((await listBoardGroups(projectA.id)).map(g => g.id)).toEqual([g2.id, g3.id]);
  });

  it('clears groupId across project moves/project deletion and supports atomic placement when moving across groups', async () => {
    const pA = await createProject('Project A');
    const pB = await createProject('Project B');
    const g1 = await createBoardGroup(pA.id, 'Group 1');
    const g2 = await createBoardGroup(pA.id, 'Group 2');
    const i1 = await savePage({ ...basePage, url: 'https://example.org/1', title: 'One' }, pA.id);
    const i2 = await savePage({ ...basePage, url: 'https://example.org/2', title: 'Two' }, pA.id);
    const i3 = await savePage({ ...basePage, url: 'https://example.org/3', title: 'Three' }, pA.id);
    await db.items.bulkUpdate([
      { key: i1.id, changes: { sortOrder: 300 } },
      { key: i2.id, changes: { sortOrder: 200 } },
      { key: i3.id, changes: { sortOrder: 100 } },
    ]);

    await moveSavedPagesToGroup([i1.id], g1.id);
    await moveSavedPagesToGroup([i2.id, i3.id], g2.id);
    // Insert i1 between i2 (200) and i3 (100) inside Group 2.
    await moveSavedPagesToGroup([i1.id], g2.id, { targetId: i2.id, direction: 'after' });
    const moved = await db.items.get(i1.id);
    expect(moved?.groupId).toBe(g2.id);
    expect(moved!.sortOrder).toBeLessThan(200);
    expect(moved!.sortOrder).toBeGreaterThan(100);

    // Reject assigning a group belonging to a different project in updateSavedPage.
    await expect(updateSavedPage(i1.id, { projectId: pB.id, groupId: g2.id })).rejects.toThrow('INVALID_GROUP');

    // Moving item to another project clears groupId automatically.
    await moveSavedPages([i1.id], pB.id);
    expect(await db.items.get(i1.id)).toMatchObject({ projectId: pB.id, groupId: null });

    // Trashing a project soft-deletes its sub-groups and resets items to inbox with groupId: null.
    await trashProject(pA.id);
    expect((await listProjects()).map(p => p.id)).toEqual([pB.id]);
    expect(await listBoardGroups(pA.id)).toEqual([]);
    expect((await db.boardGroups.get(g1.id))?.deletedAt).not.toBeNull();
    expect((await db.boardGroups.get(g2.id))?.deletedAt).not.toBeNull();
    expect(await db.items.get(i2.id)).toMatchObject({ projectId: null, groupId: null, deletedAt: null });
  });
});

describe('Board dashed sub-groups UI & cross-group drag', () => {
  it('shows New group only inside specific projects, supports create/collapse/inline-rename/reorder/safe-delete, multi-select move, and cross-group drag', async () => {
    const project = await createProject('Research');
    const itemA = await savePage({ ...basePage, url: 'https://example.org/a', title: 'Alpha Doc' }, project.id);
    const itemB = await savePage({ ...basePage, url: 'https://example.org/b', title: 'Beta Doc' }, project.id);

    const { document, window } = setupDom();
    const root = createRoot(document.getElementById('root')!);
    const t = boardMessages.en;
    const pointer = (type: string, x: number, y: number) => Object.assign(
      new window.Event(type, { bubbles: true, cancelable: true }),
      { button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, isPrimary: true, clientX: x, clientY: y },
    );

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector('[data-dashboard-drop]')).not.toBeNull());
      // Dashboard must stay clean (no New group button).
      expect(document.querySelector('[data-testid="create-board-group-btn"]')).toBeNull();

      // Switch to All projects: still no New group button.
      await act(async () => document.querySelector<HTMLButtonElement>('.board-all-projects')?.click());
      expect(document.querySelector('[data-testid="create-board-group-btn"]')).toBeNull();

      // Switch to Inbox: still no New group button.
      await act(async () => document.querySelector<HTMLButtonElement>('[data-project-drop="inbox"]')?.click());
      expect(document.querySelector('[data-testid="create-board-group-btn"]')).toBeNull();

      // Open the specific project board: New group button appears.
      await act(async () => document.querySelector<HTMLButtonElement>(`[data-project-order-id="${project.id}"]`)?.click());
      await vi.waitFor(() => expect(document.querySelector('[data-testid="create-board-group-btn"]')).not.toBeNull());

      // Create Group 1 via dialog.
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="create-board-group-btn"]')?.click());
      const input = document.querySelector<HTMLInputElement>('#create-group-name')!;
      await act(async () => setInputValue(window, input, 'References'));
      await act(async () => document.querySelector('#create-group-modal form')?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
      await vi.waitFor(async () => expect(await listBoardGroups(project.id)).toHaveLength(1));
      const [g1] = await listBoardGroups(project.id);
      await vi.waitFor(() => expect(document.querySelector(`.board-group-section[data-group-id="${g1!.id}"]`)).not.toBeNull());

      // Create Group 2 directly in DB to test reorder & cross-group drag.
      const g2 = await createBoardGroup(project.id, 'Highlights');
      await vi.waitFor(() => expect(document.querySelector(`.board-group-section[data-group-id="${g2.id}"]`)).not.toBeNull());

      // Drag Alpha Doc from ungrouped grid into Group 1 dashed container.
      const group1Section = () => document.querySelector<HTMLElement>(`.board-group-section[data-group-id="${g1!.id}"]`)!;
      const cardEl = (id: string) => document.querySelector<HTMLElement>(`.board-card[data-card-id="${id}"]`)!;
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [group1Section()], configurable: true });
      await act(async () => {
        cardEl(itemA.id).dispatchEvent(pointer('pointerdown', 100, 100));
        window.dispatchEvent(pointer('pointermove', 160, 260));
      });
      expect(group1Section().getAttribute('data-drop-target')).toBe('true');
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 160, 260));
        window.dispatchEvent(new window.Event('click', { cancelable: true }));
        await vi.waitFor(async () => expect((await db.items.get(itemA.id))?.groupId).toBe(g1!.id));
      });

      // Multi-select Beta Doc and move it into Group 2 via the Move to menu.
      await act(async () => {
        [...document.querySelectorAll<HTMLButtonElement>('.board-context-actions button')]
          .find(b => b.textContent?.includes(t.multiSelect))?.click();
      });
      await act(async () => cardEl(itemB.id).querySelector<HTMLButtonElement>('.board-select-button')?.click());
      await act(async () => {
        [...document.querySelectorAll<HTMLButtonElement>('.board-multi-actions button')]
          .find(b => b.textContent?.includes(t.moveTo))?.click();
      });
      await act(async () => document.querySelector<HTMLButtonElement>(`[data-move-group-id="${g2.id}"]`)?.click());
      await vi.waitFor(async () => expect((await db.items.get(itemB.id))?.groupId).toBe(g2.id));

      // Collapse & expand Group 1 (wait for previous move's busy state to clear).
      const toggleBtn = () => group1Section().querySelector<HTMLButtonElement>('.board-group-toggle')!;
      await vi.waitFor(() => expect(toggleBtn().disabled).toBe(false));
      await act(async () => toggleBtn().click());
      await vi.waitFor(() => expect(toggleBtn().getAttribute('aria-expanded')).toBe('false'));
      expect((await db.boardGroups.get(g1!.id))?.collapsed).toBe(true);
      await vi.waitFor(() => expect(toggleBtn().disabled).toBe(false));
      await act(async () => toggleBtn().click());
      await vi.waitFor(() => expect(toggleBtn().getAttribute('aria-expanded')).toBe('true'));

      // Inline rename Group 1.
      const renameBtn = () => group1Section().querySelector<HTMLButtonElement>(`[aria-label="${t.renameGroup}"]`)!;
      await vi.waitFor(() => expect(renameBtn().disabled).toBe(false));
      await act(async () => renameBtn().click());
      const inlineInput = group1Section().querySelector<HTMLInputElement>('.board-group-inline-input')!;
      await act(async () => setInputValue(window, inlineInput, 'Key Refs'));
      await act(async () => inlineInput.closest('form')?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
      await vi.waitFor(async () => expect((await db.boardGroups.get(g1!.id))?.name).toBe('Key Refs'));

      // Move Group 2 up above Group 1.
      const moveG2UpBtn = () => document.querySelector<HTMLButtonElement>(`.board-group-section[data-group-id="${g2.id}"] [aria-label="${t.moveGroupUp}"]`)!;
      await vi.waitFor(() => expect(moveG2UpBtn().disabled).toBe(false));
      await act(async () => {
        moveG2UpBtn().click();
        await vi.waitFor(async () => expect((await listBoardGroups(project.id)).map(g => g.id)).toEqual([g2.id, g1!.id]));
      });

      // Drag Alpha Doc out to the ungrouped drop strip when there are no ungrouped cards.
      await vi.waitFor(() => expect(cardEl(itemA.id).getAttribute('data-draggable')).not.toBe('false'));
      await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-testid="create-board-group-btn"]')?.disabled).toBe(false));
      await act(async () => {
        cardEl(itemA.id).dispatchEvent(pointer('pointerdown', 100, 100));
        Object.defineProperty(document, 'elementsFromPoint', { value: () => [], configurable: true });
        window.dispatchEvent(pointer('pointermove', 160, 140));
      });
      const ungroupedStrip = document.querySelector<HTMLElement>('.board-ungrouped-section[data-group-drop="ungrouped"]');
      expect(ungroupedStrip).not.toBeNull();
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [ungroupedStrip!], configurable: true });
      await act(async () => window.dispatchEvent(pointer('pointermove', 160, 120)));
      expect(ungroupedStrip!.getAttribute('data-drop-target')).toBe('true');
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 160, 120));
        window.dispatchEvent(new window.Event('click', { cancelable: true }));
        await vi.waitFor(async () => expect((await db.items.get(itemA.id))?.groupId).toBeNull());
      });

      // Switch sort to Time (non-custom) and verify cross-group drag still assigns groupId.
      await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-testid="create-board-group-btn"]')?.disabled).toBe(false));
      await act(async () => document.querySelector<HTMLButtonElement>(`.board-sort button[aria-label="${t.sorting}"]`)?.click());
      await act(async () => {
        [...document.querySelectorAll<HTMLButtonElement>('.board-sort-menu button')]
          .find(b => b.textContent?.includes(t.sortOptions.time))?.click();
      });
      Object.defineProperty(document, 'elementsFromPoint', { value: () => [group1Section()], configurable: true });
      await act(async () => {
        cardEl(itemA.id).dispatchEvent(pointer('pointerdown', 100, 100));
        window.dispatchEvent(pointer('pointermove', 160, 260));
      });
      expect(group1Section().getAttribute('data-drop-target')).toBe('true');
      await act(async () => {
        window.dispatchEvent(pointer('pointerup', 160, 260));
        window.dispatchEvent(new window.Event('click', { cancelable: true }));
        await vi.waitFor(async () => expect((await db.items.get(itemA.id))?.groupId).toBe(g1!.id));
      });

      // Delete Group 2 via confirmation dialog -> Beta Doc stays alive and moves to ungrouped.
      const deleteG2Btn = () => document.querySelector<HTMLButtonElement>(`.board-group-section[data-group-id="${g2.id}"] [aria-label="${t.deleteGroup}"]`)!;
      await vi.waitFor(() => expect(deleteG2Btn().disabled).toBe(false));
      await act(async () => {
        deleteG2Btn().click();
      });
      await act(async () => {
        document.querySelector('#board-directory-dialog form')?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
        await vi.waitFor(async () => expect((await db.boardGroups.get(g2.id))?.deletedAt).not.toBeNull());
      });
      expect(await db.items.get(itemB.id)).toMatchObject({ projectId: project.id, groupId: null, deletedAt: null });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('links Sub-group dropdown to selected project inside PopupEditDialog and resets groupId when project changes', async () => {
    const p1 = await createProject('P1');
    const p2 = await createProject('P2');
    const g1 = await createBoardGroup(p1.id, 'G1');
    const g2 = await createBoardGroup(p2.id, 'G2');
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { document, window } = setupDom();
    const root = createRoot(document.getElementById('root')!);

    try {
      await act(async () => root.render(createElement(PopupEditDialog, {
        item: { title: 'Card', summary: '', coverUrl: '', projectId: p1.id, groupId: g1.id },
        projects: [p1, p2],
        groups: [g1, g2],
        locale: 'en',
        onSave,
        onClose: vi.fn(),
      })));
      expect(document.querySelector('#edit-pin-group-select')?.getAttribute('data-value')).toBe(g1.id);

      // Change project to P2 -> groupId resets to ungrouped ('').
      await act(async () => document.querySelector<HTMLButtonElement>('#edit-pin-project-select')?.click());
      await act(async () => document.querySelector<HTMLButtonElement>(`[data-option-value="${p2.id}"]`)?.click());
      expect(document.querySelector('#edit-pin-group-select')?.getAttribute('data-value')).toBe('');

      // Pick G2 and save.
      await act(async () => document.querySelector<HTMLButtonElement>('#edit-pin-group-select')?.click());
      await act(async () => document.querySelector<HTMLButtonElement>(`[data-option-value="${g2.id}"]`)?.click());
      await act(async () => document.querySelector('#edit-pin-form')?.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })));
      await vi.waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ projectId: p2.id, groupId: g2.id })));
    } finally {
      await act(async () => root.unmount());
    }
  });
});
