import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeBoardLensFingerprint,
  generateBoardLens,
  planProjectGroupAssignments,
  recordAiHealthSuccess,
  type AiBoardLensPlan,
  type AiConfig,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  changeSettings,
  createBoardGroup,
  createProject,
  listProjects,
  saveAiSecret,
  savePage,
  setSavedPagesDashboard,
} from '../src/core/db/library';
import { resetHlcState } from '../src/core/sync/board-merge';
import { Board } from '../src/ui/board';
import { boardAiLensMessages } from '../src/ui/board-ai-lens-messages';

const BASE_PAGE = {
  summary: 'Saved summary',
  siteName: 'Example',
  coverUrl: '',
  faviconUrl: '',
};

const TEST_AI_CONFIG: AiConfig = {
  provider: 'openai',
  apiKey: 'sk-test-1234567890',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
};

afterEach(async () => {
  resetHlcState();
  await Promise.all([
    db.projects.clear(),
    db.boardGroups.clear(),
    db.items.clear(),
    db.notes.clear(),
    db.settings.clear(),
    db.localSecrets.clear(),
    db.localHandles.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupDom(chromeOverrides: Record<string, unknown> = {}, language: 'en' | 'zh-CN' = 'zh-CN') {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('navigator', { language, platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

  const sendMessage = vi.fn();
  const tabsCreate = vi.fn().mockResolvedValue({});
  const getURL = vi.fn((path: string) => `chrome-extension://dotmark-test/${path}`);

  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage,
      getURL,
    },
    tabs: {
      create: tabsCreate,
    },
    ...chromeOverrides,
  });

  return {
    document,
    window,
    container: document.getElementById('root')!,
    sendMessage,
    tabsCreate,
    getURL,
  };
}

async function seedVerifiedAi(language: 'en' | 'zh-CN' = 'zh-CN') {
  await changeSettings({ language });
  await saveAiSecret(TEST_AI_CONFIG);
  await recordAiHealthSuccess(TEST_AI_CONFIG);
}

describe('Board AI Perspective redesign & integration', () => {
  it('removes .board-ai-hub & right AI toggle, places Classic|AI above Boards|Favorites, and aligns filters in context bar', async () => {
    const project = await createProject('Reading');
    await savePage({ ...BASE_PAGE, url: 'https://example.org/1', title: 'First Doc' }, project.id);
    await changeSettings({ language: 'zh-CN' });

    const { document, container } = setupDom();
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-mode-switch"]')).not.toBeNull());

      // Removed elements
      expect(document.querySelector('.board-ai-hub')).toBeNull();
      expect(document.querySelector('[data-ai-action="organize-board"]')).toBeNull();
      expect(document.querySelector('[data-ai-action="organize-bookmarks"]')).toBeNull();
      expect(document.querySelector('[data-testid="board-ai-lens-toggle"]')).toBeNull();

      // Left sidebar ordering: .board-brand -> [data-testid="board-mode-switch"] -> .board-view-switch
      const sidebarChildren = [...document.querySelectorAll<HTMLElement>('.board-sidebar-content > *')];
      expect(sidebarChildren[0]?.className).toContain('board-brand');
      expect(sidebarChildren[1]?.getAttribute('data-testid')).toBe('board-mode-switch');
      expect(sidebarChildren[2]?.className).toContain('board-view-switch');

      // Right topbar has search ONLY; read-state filters live in .board-context-actions alongside Multi-select & Sort
      const topbar = document.querySelector('.board-topbar')!;
      expect(topbar.querySelector('.board-search')).not.toBeNull();
      expect(topbar.querySelector('.board-filters')).toBeNull();
      const contextActions = document.querySelector('.board-context-bar .board-context-actions')!;
      expect(contextActions.querySelector('.board-filters')).not.toBeNull();
      expect(contextActions.querySelectorAll('.board-filter-chip')).toHaveLength(3);
      expect(contextActions.querySelector('.board-sort')).not.toBeNull();

      // Unconfigured AI -> AI mode button is disabled with locked tooltip
      const classicBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-classic"]')!;
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!;
      expect(classicBtn().getAttribute('aria-pressed')).toBe('true');
      expect(aiBtn().getAttribute('aria-pressed')).toBe('false');
      expect(aiBtn().disabled).toBe(true);
      expect(aiBtn().title).toBe(boardAiLensMessages['zh-CN'].toggleLockedTooltip);

      // Configure AI secret WITHOUT health verification -> still locked
      await act(async () => {
        await saveAiSecret(TEST_AI_CONFIG);
      });
      await vi.waitFor(() => expect(aiBtn().disabled).toBe(true));

      // Verify AI health -> unlocks immediately via liveQuery
      await act(async () => {
        await recordAiHealthSuccess(TEST_AI_CONFIG);
      });
      await vi.waitFor(() => expect(aiBtn().disabled).toBe(false));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('switches to AI perspective with zero DB writes, hides Inbox, merges counts & virtual folders, restores Classic, and hits local cache', async () => {
    await seedVerifiedAi('zh-CN');
    const engProject = await createProject('Engineering');
    const engExisting = await savePage({ ...BASE_PAGE, url: 'https://example.org/eng-0', title: 'Existing Eng Doc' }, engProject.id);
    const unsortedEng = await savePage({ ...BASE_PAGE, url: 'https://example.org/eng-1', title: 'TypeScript AST' }, null);
    const unsortedDesignA = await savePage({ ...BASE_PAGE, url: 'https://example.org/des-1', title: 'Liquid Glass Tokens' }, null);
    const unsortedDesignB = await savePage({ ...BASE_PAGE, url: 'https://example.org/des-2', title: 'Typography Grid' }, null);
    await setSavedPagesDashboard([engExisting.id], true);

    const unsortedSnapshot = (await Promise.all([
      db.items.get(unsortedEng.id),
      db.items.get(unsortedDesignA.id),
      db.items.get(unsortedDesignB.id),
    ])).map(item => item!);
    const projectsBefore = await db.projects.toArray();
    const groupsBefore = await db.boardGroups.toArray();

    const expectedFingerprint = computeBoardLensFingerprint(
      unsortedSnapshot.map(item => ({ id: item.id, title: item.title, updatedAt: item.updatedAt })),
      [{ id: engProject.id, name: engProject.name }],
      'zh-CN',
    );

    const firstPlan: AiBoardLensPlan = {
      scopeKey: 'ai-perspective',
      fingerprint: expectedFingerprint,
      generatedAt: Date.UTC(2026, 11, 22, 10, 0, 0),
      existingAssignments: {
        [unsortedEng.id]: engProject.id,
      },
      virtualFolders: [
        {
          id: 'ai-folder-1',
          name: '设计系统',
          reason: '排版与视觉材质参考',
          itemIds: [unsortedDesignA.id, unsortedDesignB.id],
        },
      ],
      itemNotes: {},
    };

    const regeneratedPlan: AiBoardLensPlan = {
      scopeKey: 'ai-perspective',
      fingerprint: expectedFingerprint,
      generatedAt: Date.UTC(2026, 11, 22, 10, 5, 0),
      existingAssignments: {},
      virtualFolders: [
        {
          id: 'ai-folder-regen-1',
          name: '综合灵感',
          reason: '合并后的全新主题文件夹',
          itemIds: [unsortedEng.id, unsortedDesignA.id, unsortedDesignB.id],
        },
      ],
      itemNotes: {},
    };

    const { document, container, sendMessage } = setupDom();
    sendMessage.mockImplementation(async (msg: { type: string; force?: boolean }) => {
      if (msg.type === 'DOTMARK_AI_BOARD_LENS') {
        return {
          ok: true,
          data: {
            plan: msg.force ? regeneratedPlan : firstPlan,
            fromCache: false,
          },
        };
      }
      return { ok: false, error: 'UNEXPECTED' };
    });

    const itemsWriteSpy = vi.spyOn(db.items, 'put');
    const itemsUpdateSpy = vi.spyOn(db.items, 'update');
    const itemsBulkUpdateSpy = vi.spyOn(db.items, 'bulkUpdate');
    const projectsAddSpy = vi.spyOn(db.projects, 'add');
    const groupsAddSpy = vi.spyOn(db.boardGroups, 'add');

    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector('[data-project-drop="inbox"]')).not.toBeNull());

      // Navigate into Inbox first to verify switching to AI hides Inbox and switches to All
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-project-drop="inbox"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelectorAll('.board-card')).toHaveLength(3));
      const inboxOrderBefore = [...document.querySelectorAll<HTMLElement>('.board-card')].map(
        el => el.getAttribute('data-card-id'),
      );

      // Click AI on the Classic | AI capsule
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!;
      const classicBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-classic"]')!;
      await vi.waitFor(() => expect(aiBtn().disabled).toBe(false));
      await act(async () => aiBtn().click());

      await vi.waitFor(() => expect(document.querySelector('[data-ai-folder="true"]')).not.toBeNull());

      // Verify message payload contains unsorted items + existing projects
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_AI_BOARD_LENS',
        scopeKey: 'ai-perspective',
        projects: [{ id: engProject.id, name: engProject.name }],
      }));
      const sentItems = (sendMessage.mock.calls[0]?.[0] as { items: Array<{ id: string }> }).items;
      expect(sentItems.map(i => i.id).sort()).toEqual([unsortedDesignA.id, unsortedDesignB.id, unsortedEng.id].sort());

      // Inbox is hidden in AI mode; Dashboard count stays 1; All Projects shows 4; Engineering shows 1 + 1 = 2
      expect(document.querySelector('[data-project-drop="inbox"]')).toBeNull();
      expect(document.querySelector('.board-all-projects .board-nav-count')?.textContent).toBe('4');
      expect(document.querySelector(`[data-project-order-id="${engProject.id}"] .board-nav-count`)?.textContent).toBe('2');

      // Virtual folder renders with custom <AiFolderIcon /> and item count 2
      const aiFolderBtn = document.querySelector<HTMLButtonElement>('[data-ai-folder="true"][data-ai-folder-id="ai-folder-1"]')!;
      expect(aiFolderBtn).not.toBeNull();
      expect(aiFolderBtn.querySelector('svg.board-ai-folder-icon')).not.toBeNull();
      expect(aiFolderBtn.textContent).toContain('设计系统');
      expect(aiFolderBtn.querySelector('.board-nav-count')?.textContent).toBe('2');

      // Clicking existing Engineering project in AI mode shows both classic + AI-classified unsorted card
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-order-id="${engProject.id}"]`)?.click();
      });
      await vi.waitFor(() => expect(document.querySelectorAll('.board-card')).toHaveLength(2));
      const engCardIds = [...document.querySelectorAll<HTMLElement>('.board-card')].map(el => el.getAttribute('data-card-id'));
      expect(engCardIds.sort()).toEqual([engExisting.id, unsortedEng.id].sort());

      // Clicking AI virtual folder shows its heading & 2 unsorted items
      await act(async () => aiFolderBtn.click());
      await vi.waitFor(() => expect(document.getElementById('board-view-title')?.textContent).toBe('设计系统'));
      const virtualCardIds = [...document.querySelectorAll<HTMLElement>('.board-card')].map(el => el.getAttribute('data-card-id'));
      expect(virtualCardIds.sort()).toEqual([unsortedDesignA.id, unsortedDesignB.id].sort());

      // Zero writes to classic DB tables
      expect(itemsWriteSpy).not.toHaveBeenCalled();
      expect(itemsUpdateSpy).not.toHaveBeenCalled();
      expect(itemsBulkUpdateSpy).not.toHaveBeenCalled();
      expect(projectsAddSpy).not.toHaveBeenCalled();
      expect(groupsAddSpy).not.toHaveBeenCalled();

      // Switch back to Classic -> restores Inbox & exact original cards
      await act(async () => classicBtn().click());
      await vi.waitFor(() => expect(document.querySelector('[data-project-drop="inbox"]')).not.toBeNull());
      expect(document.querySelector('[data-ai-folder="true"]')).toBeNull();
      expect(document.querySelector('[data-testid="board-ai-lens-banner"]')).toBeNull();
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-project-drop="inbox"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelectorAll('.board-card')).toHaveLength(3));
      const restoredInboxOrder = [...document.querySelectorAll<HTMLElement>('.board-card')].map(
        el => el.getAttribute('data-card-id'),
      );
      expect(restoredInboxOrder).toEqual(inboxOrderBefore);
      expect(await db.projects.toArray()).toEqual(projectsBefore);
      expect(await db.boardGroups.toArray()).toEqual(groupsBefore);

      // Switch back to AI -> hits local cache with 0 additional sendMessage calls
      await act(async () => aiBtn().click());
      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-cached"]')).not.toBeNull());
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-ai-folder-id="ai-folder-1"]')).not.toBeNull();

      // Click Reclassify -> sends force: true and updates virtual folder
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('[data-ai-folder-id="ai-folder-regen-1"]')).not.toBeNull());
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'DOTMARK_AI_BOARD_LENS',
        scopeKey: 'ai-perspective',
        force: true,
      }));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps AI mode strictly independent without adopt actions and offers AI Sort only in Classic Inbox with preview & Undo', async () => {
    await seedVerifiedAi('en');
    const existingProject = await createProject('Engineering');
    const unsortedA = await savePage({ ...BASE_PAGE, url: 'https://example.org/u1', title: 'Compiler Notes' }, null);
    const unsortedB = await savePage({ ...BASE_PAGE, url: 'https://example.org/u2', title: 'Color Theory' }, null);

    const plan: AiBoardLensPlan = {
      scopeKey: 'ai-perspective',
      fingerprint: 'fp-adopt',
      generatedAt: Date.UTC(2026, 11, 22, 12, 0, 0),
      existingAssignments: {
        [unsortedA.id]: existingProject.id,
      },
      virtualFolders: [
        {
          id: 'ai-folder-design',
          name: 'Design Craft',
          reason: 'Visual design guides',
          itemIds: [unsortedB.id],
        },
      ],
      itemNotes: {},
    };

    const { document, container, sendMessage } = setupDom({}, 'en');
    sendMessage.mockResolvedValue({ ok: true, data: { plan, fromCache: false } });
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!;
      const classicBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-classic"]')!;
      await vi.waitFor(() => expect(aiBtn().disabled).toBe(false));

      // 1. AI mode has NO adopt actions (strictly separate from Classic board)
      await act(async () => aiBtn().click());
      await vi.waitFor(() => expect(document.querySelector('[data-ai-folder-id="ai-folder-design"]')).not.toBeNull());
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-all"]')).toBeNull();
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-ai-folder-id="ai-folder-design"]')?.click();
      });
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-folder"]')).toBeNull();
      expect(document.querySelector('[data-testid="inbox-ai-classify-btn"]')).toBeNull();

      // 2. Classic mode: Dashboard and existing project folders do NOT show AI Sort
      await act(async () => classicBtn().click());
      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-banner"]')).toBeNull());
      expect(document.querySelector('[data-testid="inbox-ai-classify-btn"]')).toBeNull();
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-row-id="${existingProject.id}"] button`)?.click();
      });
      expect(document.querySelector('[data-testid="inbox-ai-classify-btn"]')).toBeNull();

      // 3. Classic mode Inbox (Unsorted) shows AI Sort -> opens preview modal -> applies moves & supports Undo
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-project-drop="inbox"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('[data-testid="inbox-ai-classify-btn"]')).not.toBeNull());
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="inbox-ai-classify-btn"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('#ai-organize-modal.ai-folder-modal[data-ai-organize-status="preview"]')).not.toBeNull());
      // Dual-tree board modal supports clicking a card on the left to highlight both sides for tracing.
      const leftCardA = document.querySelector<HTMLElement>(`[data-left-item-id="${unsortedA.id}"]`)!;
      expect(leftCardA).not.toBeNull();
      await act(async () => { leftCardA.click(); });
      expect(leftCardA.getAttribute('data-selected')).toBe('true');
      expect(document.querySelector(`[data-right-item-id="${unsortedA.id}"]`)?.getAttribute('data-selected')).toBe('true');
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="ai-board-select-all-btn"]')?.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#ai-organize-modal .popup-panel-primary')?.click();
      });

      await vi.waitFor(async () => {
        expect((await db.items.get(unsortedA.id))?.projectId).toBe(existingProject.id);
        expect((await listProjects()).some(p => p.name === 'Design Craft')).toBe(true);
      });
      const adoptedDesign = (await listProjects()).find(p => p.name === 'Design Craft')!;
      expect((await db.items.get(unsortedB.id))?.projectId).toBe(adoptedDesign.id);

      const toast = document.querySelector('[data-testid="board-ai-lens-toast"]')!;
      expect(toast).not.toBeNull();

      // Click Undo -> restores both items back to Inbox (projectId: null) and removes empty Design Craft
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-undo"]')?.click();
      });
      await vi.waitFor(async () => {
        expect((await db.items.get(unsortedA.id))?.projectId).toBeNull();
        expect((await db.items.get(unsortedB.id))?.projectId).toBeNull();
        expect((await listProjects()).some(p => p.id === adoptedDesign.id)).toBe(false);
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('makes 0 sendMessage calls when there are 0 unsorted items in AI mode', async () => {
    await seedVerifiedAi('zh-CN');
    const project = await createProject('Docs');
    await savePage({ ...BASE_PAGE, url: 'https://example.org/sorted', title: 'Already Sorted' }, project.id);

    const { document, container, sendMessage } = setupDom();
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!;
      await vi.waitFor(() => expect(aiBtn().disabled).toBe(false));
      await act(async () => aiBtn().click());

      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-banner"]')).not.toBeNull());
      expect(sendMessage).not.toHaveBeenCalled();
      expect(document.querySelector('[data-testid="board-ai-lens-banner"]')?.textContent)
        .toContain(boardAiLensMessages['zh-CN'].aiPerspectiveNotice(0));
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-all"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('displays localized quota error with Check API link and discards stale in-flight responses on Classic switch', async () => {
    await seedVerifiedAi('zh-CN');
    await savePage({ ...BASE_PAGE, url: 'https://example.org/err1', title: 'Unsorted Err Doc' }, null);

    const { document, container, sendMessage, tabsCreate, getURL } = setupDom();
    let resolvePending!: (value: unknown) => void;
    const pendingPromise = new Promise(resolve => { resolvePending = resolve; });

    sendMessage
      .mockResolvedValueOnce({
        ok: false,
        error: 'AI_QUOTA_EXCEEDED',
        detail: 'Insufficient quota on provider account',
      })
      .mockReturnValueOnce(pendingPromise);

    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!;
      const classicBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-classic"]')!;
      await vi.waitFor(() => expect(aiBtn().disabled).toBe(false));
      await act(async () => aiBtn().click());

      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-error"]')).not.toBeNull());
      const errorText = document.querySelector('[data-testid="board-ai-lens-error"]')!.textContent ?? '';
      expect(errorText).toContain(boardAiLensMessages['zh-CN'].errorQuota);
      expect(errorText).toContain('Insufficient quota on provider account');

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-check-api"]')?.click();
      });
      expect(getURL).toHaveBeenCalledWith('options.html#ai');
      expect(tabsCreate).toHaveBeenCalledWith({ url: 'chrome-extension://dotmark-test/options.html#ai' });

      // Trigger in-flight reclassify, then switch back to Classic before it resolves
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-loading"]')).not.toBeNull());

      await act(async () => classicBtn().click());
      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-banner"]')).toBeNull());

      await act(async () => {
        resolvePending({
          ok: true,
          data: {
            plan: {
              scopeKey: 'ai-perspective',
              fingerprint: 'stale-fp',
              generatedAt: Date.now(),
              existingAssignments: {},
              virtualFolders: [{ id: 'stale', name: 'Stale Folder', reason: '', itemIds: [] }],
              itemNotes: {},
            },
            fromCache: false,
          },
        });
        await Promise.resolve();
      });

      expect(document.querySelector('[data-testid="board-ai-lens-banner"]')).toBeNull();
      expect(document.querySelector('[data-ai-folder="true"]')).toBeNull();
      expect(classicBtn().getAttribute('aria-pressed')).toBe('true');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('projects AI-assigned unsorted items into matching existing project sub-groups, keeps unmatched ones in Ungrouped, and persists groups on Adopt with Undo', async () => {
    await seedVerifiedAi();
    const project = await createProject('Engineering');
    const frameworksGroup = await createBoardGroup(project.id, 'Frameworks');
    const matchedItem = await savePage({ ...BASE_PAGE, url: 'https://example.com/react', title: 'React Guide' });
    const unmatchedItem = await savePage({ ...BASE_PAGE, url: 'https://example.com/misc-eng', title: 'General Dev Notes' });

    const plan: AiBoardLensPlan = {
      scopeKey: 'ai-perspective',
      fingerprint: computeBoardLensFingerprint(
        [matchedItem, unmatchedItem].map(i => ({ id: i.id, title: i.title, updatedAt: i.updatedAt })),
        [{ id: project.id, name: project.name, groups: [{ id: frameworksGroup.id, name: frameworksGroup.name }] }],
        'en',
      ),
      generatedAt: Date.now(),
      existingAssignments: {
        [matchedItem.id]: project.id,
        [unmatchedItem.id]: project.id,
      },
      existingGroupAssignments: {
        [matchedItem.id]: frameworksGroup.id,
        [unmatchedItem.id]: 'non-existent-group',
      },
      virtualFolders: [],
      itemNotes: {},
    };

    const { document, container, sendMessage } = setupDom({}, 'en');
    sendMessage.mockResolvedValue({ ok: true, data: { plan, fromCache: false } });
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!;
      await vi.waitFor(() => expect(aiBtn().disabled).toBe(false));
      await act(async () => aiBtn().click());
      await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));

      // Verify project groups payload was sent to background
      const sentProjects = (sendMessage.mock.calls[0]![0] as { projects?: Array<{ id: string; groups?: Array<{ id: string; name: string }> }> }).projects;
      expect(sentProjects?.[0]?.groups).toEqual([{ id: frameworksGroup.id, name: 'Frameworks' }]);

      // Open the Engineering project board in AI mode
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-row-id="${project.id}"] button`)?.click();
      });

      await vi.waitFor(() => {
        const groupGrid = document.querySelector(`.board-group-section[data-group-id="${frameworksGroup.id}"] .board-grid`);
        expect(groupGrid?.querySelector(`[data-card-id="${matchedItem.id}"]`)).not.toBeNull();
        const ungroupedGrid = document.querySelector('.board-ungrouped-section .board-grid');
        expect(ungroupedGrid?.querySelector(`[data-card-id="${unmatchedItem.id}"]`)).not.toBeNull();
      });

      // Zero DB writes and zero adopt buttons in AI mode
      expect((await db.items.get(matchedItem.id))?.projectId).toBeNull();
      expect((await db.items.get(matchedItem.id))?.groupId ?? null).toBeNull();
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-all"]')).toBeNull();

      // Switch to Classic mode -> Inbox -> AI Sort -> persists both projectId and matching groupId; Undo restores both
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-mode-classic"]')?.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-project-drop="inbox"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('[data-testid="inbox-ai-classify-btn"]')).not.toBeNull());
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="inbox-ai-classify-btn"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('#ai-organize-modal[data-ai-organize-status="preview"]')).not.toBeNull());
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="ai-board-select-all-btn"]')?.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#ai-organize-modal .popup-panel-primary')?.click();
      });
      await vi.waitFor(async () => {
        expect((await db.items.get(matchedItem.id))?.projectId).toBe(project.id);
        expect((await db.items.get(matchedItem.id))?.groupId).toBe(frameworksGroup.id);
        expect((await db.items.get(unmatchedItem.id))?.projectId).toBe(project.id);
        expect((await db.items.get(unmatchedItem.id))?.groupId ?? null).toBeNull();
      });

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-undo"]')?.click();
      });
      await vi.waitFor(async () => {
        expect((await db.items.get(matchedItem.id))?.projectId).toBeNull();
        expect((await db.items.get(matchedItem.id))?.groupId ?? null).toBeNull();
        expect((await db.items.get(unmatchedItem.id))?.projectId).toBeNull();
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('strictly vets AI virtual sub-groups (>=2 items, drops singletons), places Reclassify on the left, and offers per-folder Classic AI Group with Undo', async () => {
    await seedVerifiedAi('zh-CN');
    const project = await createProject('开发');
    const existingGroup = await createBoardGroup(project.id, '前端');
    const itemA = await savePage({ ...BASE_PAGE, url: 'https://example.com/docker', title: 'Docker' }, project.id);
    const itemB = await savePage({ ...BASE_PAGE, url: 'https://example.com/k8s', title: 'Kubernetes' }, project.id);
    const itemC = await savePage({ ...BASE_PAGE, url: 'https://example.com/react', title: 'React 19' }, project.id);
    const itemD = await savePage({ ...BASE_PAGE, url: 'https://example.com/misc', title: 'Random Note' }, project.id);

    // 1. Engine check: generateBoardLens keeps >=2-item virtual group, maps existing group, drops 1-item virtual group.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', projectId: 'P1', newGroupName: '容器与运维' },
              { itemId: 'I2', projectId: 'P1', newGroupName: '容器与运维' },
              { itemId: 'I3', projectId: 'P1', groupId: 'G1' },
              { itemId: 'I4', projectId: 'P1', newGroupName: '孤立单卡组' },
            ],
          }),
        },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })));

    const generated = await generateBoardLens(TEST_AI_CONFIG, {
      scopeKey: 'ai-perspective',
      items: [itemA, itemB, itemC, itemD].map(i => ({
        id: i.id, title: i.title, url: i.url, summary: i.summary, projectId: i.projectId, readState: i.readState, updatedAt: i.updatedAt,
      })),
      projects: [{ id: project.id, name: project.name, groups: [{ id: existingGroup.id, name: existingGroup.name }] }],
      language: 'zh-CN',
    });
    expect(generated.projectGroupAssignments).toEqual({ [itemC.id]: existingGroup.id });
    expect(generated.virtualGroups).toEqual([
      { id: 'ai-group-1', projectId: project.id, name: '容器与运维', itemIds: [itemA.id, itemB.id] },
    ]);

    // 2. Engine check: Classic planProjectGroupAssignments only assigns matching existing groups and leaves unmatched items ungrouped.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I3', groupId: 'G1' },
              { itemId: 'I4', groupId: null },
            ],
          }),
        },
      }],
    }), { status: 200, headers: { 'content-type': 'application/json' } })));

    const classicGroupPlan = await planProjectGroupAssignments(TEST_AI_CONFIG, {
      projectId: project.id,
      projectName: project.name,
      items: [itemA, itemB, itemC, itemD].map(i => ({ id: i.id, title: i.title, url: i.url, summary: i.summary })),
      groups: [{ id: existingGroup.id, name: existingGroup.name }],
      language: 'zh-CN',
    });
    expect(classicGroupPlan.moves).toEqual([
      expect.objectContaining({ itemId: itemC.id, toGroupId: existingGroup.id, toGroupName: '前端' }),
    ]);

    // 3. UI check: AI Mode renders Reclassify button in .board-context-title (left) and virtual group [data-ai-group="true"];
    //    Classic Mode shows project-ai-group-btn ("AI 分组") on the left inside the project folder, applies & undoes cleanly.
    const { document, container, sendMessage } = setupDom({}, 'zh-CN');
    sendMessage.mockImplementation(async (msg: { type?: string }) => {
      if (msg.type === 'DOTMARK_AI_BOARD_LENS') return { ok: true, data: { plan: generated, fromCache: false } };
      if (msg.type === 'DOTMARK_AI_GROUP_PROJECT') return { ok: true, data: classicGroupPlan };
      return { ok: false, error: 'UNHANDLED' };
    });
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Board)));
      const aiBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-mode-ai"]')!;
      await vi.waitFor(() => expect(aiBtn().disabled).toBe(false));
      await act(async () => aiBtn().click());
      await vi.waitFor(() => expect(document.querySelector('.board-context-title [data-testid="board-ai-lens-regenerate"]')).not.toBeNull());
      expect(document.querySelector('.board-ai-perspective-bar [data-testid="board-ai-lens-regenerate"]')).toBeNull();

      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-row-id="${project.id}"] button`)?.click();
      });
      await vi.waitFor(() => {
        const aiGroup = document.querySelector('.board-group-section[data-ai-group="true"][data-group-id="ai-group-1"]');
        expect(aiGroup).not.toBeNull();
        expect(aiGroup?.querySelector('.board-group-title .ai-bookmark-added-badge')?.textContent).toBe('AI');
        expect(aiGroup?.querySelector('.board-group-title .board-group-name')?.textContent).toBe('容器与运维');
        expect(aiGroup?.querySelector('.board-ai-folder-icon')).toBeNull();
        expect(document.querySelector(`.board-group-section[data-group-id="${existingGroup.id}"] [data-card-id="${itemC.id}"]`)).not.toBeNull();
      });

      // Switch to Classic mode -> open project 开发 -> click AI 分组 -> apply -> Undo
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-mode-classic"]')?.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-row-id="${project.id}"] button`)?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('.board-context-title [data-testid="project-ai-group-btn"]')).not.toBeNull());
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="project-ai-group-btn"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('#ai-organize-modal[data-ai-organize-mode="groups"][data-ai-organize-status="preview"]')).not.toBeNull());
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="ai-board-select-all-btn"]')?.click();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>('#ai-organize-modal .popup-panel-primary')?.click();
      });
      await vi.waitFor(async () => {
        expect((await db.items.get(itemC.id))?.groupId).toBe(existingGroup.id);
        expect((await db.items.get(itemD.id))?.groupId ?? null).toBeNull();
        expect(document.querySelector('[data-testid="board-ai-lens-undo"]')).not.toBeNull();
      });

      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-undo"]')?.click();
      });
      await vi.waitFor(async () => {
        expect((await db.items.get(itemC.id))?.groupId ?? null).toBeNull();
      });
    } finally {
      await act(async () => root.unmount());
    }
  });
});
