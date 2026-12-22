import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeBoardLensFingerprint,
  recordAiHealthSuccess,
  type AiBoardLensPlan,
  type AiConfig,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  changeSettings,
  createProject,
  listBoardGroups,
  listProjects,
  saveAiSecret,
  savePage,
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

describe('Board AI Lens full integration', () => {
  it('hides AI View toggle when unconfigured and disables it when configured but unverified', async () => {
    const project = await createProject('Reading');
    await savePage({ ...BASE_PAGE, url: 'https://example.org/1', title: 'First Doc' }, project.id);
    await changeSettings({ language: 'zh-CN' });

    const { document, container } = setupDom();
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector('[data-dashboard-drop]')).not.toBeNull());

      // Unconfigured AI -> zero distraction, toggle is completely omitted
      expect(document.querySelector('[data-testid="board-ai-lens-toggle"]')).toBeNull();

      // Configure AI secret WITHOUT verifying health -> toggle appears disabled with locked tooltip
      await act(async () => {
        await saveAiSecret(TEST_AI_CONFIG);
      });

      await vi.waitFor(() => {
        const toggle = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]');
        expect(toggle).not.toBeNull();
        expect(toggle!.disabled).toBe(true);
        expect(toggle!.title).toBe(boardAiLensMessages['zh-CN'].toggleLockedTooltip);
      });

      // Verify AI health -> toggle unlocks immediately via liveQuery
      await act(async () => {
        await recordAiHealthSuccess(TEST_AI_CONFIG);
      });

      await vi.waitFor(() => {
        const toggle = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]');
        expect(toggle).not.toBeNull();
        expect(toggle!.disabled).toBe(false);
        expect(toggle!.title).toBe(boardAiLensMessages['zh-CN'].toggleTooltip);
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('projects AI View with zero DB writes, restores classic grid on exit, hits local cache on re-enter, and regenerates with force: true', async () => {
    await seedVerifiedAi('zh-CN');
    const project = await createProject('Engineering');
    const itemA = await savePage({ ...BASE_PAGE, url: 'https://example.org/a', title: 'TypeScript AST' }, project.id);
    const itemB = await savePage({ ...BASE_PAGE, url: 'https://example.org/b', title: 'React Fiber' }, project.id);
    const itemC = await savePage({ ...BASE_PAGE, url: 'https://example.org/c', title: 'SQLite WAL' }, project.id);
    await db.items.bulkUpdate([
      { key: itemA.id, changes: { sortOrder: 300 } },
      { key: itemB.id, changes: { sortOrder: 200 } },
      { key: itemC.id, changes: { sortOrder: 100 } },
    ]);

    const itemsAfterSeed = await Promise.all([
      db.items.get(itemA.id),
      db.items.get(itemB.id),
      db.items.get(itemC.id),
    ]);
    const projectsBefore = await db.projects.toArray();
    const groupsBefore = await db.boardGroups.toArray();

    const expectedFingerprint = computeBoardLensFingerprint(
      itemsAfterSeed.map(item => ({ id: item!.id, title: item!.title, updatedAt: item!.updatedAt })),
      'zh-CN',
    );

    const firstPlan: AiBoardLensPlan = {
      scopeKey: `project:${project.id}`,
      fingerprint: expectedFingerprint,
      generatedAt: Date.UTC(2026, 11, 22, 10, 0, 0),
      groups: [
        {
          id: 'lens-group-1',
          title: '前端架构',
          reason: 'TypeScript 与 React 核心原理',
          itemIds: [itemA.id, itemB.id],
        },
        {
          id: 'lens-group-2',
          title: '存储引擎',
          reason: '数据库并发与持久化',
          itemIds: [itemC.id],
        },
      ],
      itemNotes: {
        [itemA.id]: { summary: '解析 TypeScript 编译器 AST 结构。', reason: '编译器基础' },
      },
    };

    const regeneratedPlan: AiBoardLensPlan = {
      scopeKey: `project:${project.id}`,
      fingerprint: expectedFingerprint,
      generatedAt: Date.UTC(2026, 11, 22, 10, 5, 0),
      groups: [
        {
          id: 'lens-group-regen-1',
          title: '系统精读',
          reason: '合并后的全新主题视图',
          itemIds: [itemC.id, itemA.id, itemB.id],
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
      await vi.waitFor(() => expect(document.querySelector(`[data-project-order-id="${project.id}"]`)).not.toBeNull());

      // Navigate into the specific project board
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-order-id="${project.id}"]`)?.click();
      });
      await vi.waitFor(() => expect(document.querySelectorAll('.board-card')).toHaveLength(3));

      const originalCardOrder = [...document.querySelectorAll<HTMLElement>('.board-card')].map(
        el => el.getAttribute('data-card-id'),
      );
      expect(originalCardOrder).toEqual([itemA.id, itemB.id, itemC.id]);

      // Toggle AI View ON
      const toggleBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!;
      await vi.waitFor(() => expect(toggleBtn().disabled).toBe(false));
      await act(async () => toggleBtn().click());

      await vi.waitFor(() => expect(document.querySelectorAll('[data-testid="board-ai-lens-group"]')).toHaveLength(2));
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_AI_BOARD_LENS',
        scopeKey: `project:${project.id}`,
      }));
      expect(document.querySelector('.board-grid')).toBeNull();
      expect(document.querySelectorAll('[data-testid="board-ai-lens-card"]')).toHaveLength(3);
      expect(toggleBtn().getAttribute('aria-pressed')).toBe('true');

      // Classic DB tables received ZERO writes while entering & browsing AI View
      expect(itemsWriteSpy).not.toHaveBeenCalled();
      expect(itemsUpdateSpy).not.toHaveBeenCalled();
      expect(itemsBulkUpdateSpy).not.toHaveBeenCalled();
      expect(projectsAddSpy).not.toHaveBeenCalled();
      expect(groupsAddSpy).not.toHaveBeenCalled();

      // Click "返回传统视图" -> restores classic BoardGrid with exact original order untouched
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-exit"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelectorAll('.board-card')).toHaveLength(3));
      expect(document.querySelector('[data-testid="board-ai-lens-view"]')).toBeNull();

      const restoredCardOrder = [...document.querySelectorAll<HTMLElement>('.board-card')].map(
        el => el.getAttribute('data-card-id'),
      );
      expect(restoredCardOrder).toEqual(originalCardOrder);
      expect(await db.projects.toArray()).toEqual(projectsBefore);
      expect(await db.boardGroups.toArray()).toEqual(groupsBefore);

      // Re-enter AI View -> hits local fingerprint cache with ZERO additional sendMessage calls
      await act(async () => toggleBtn().click());
      await vi.waitFor(() => expect(document.querySelectorAll('[data-testid="board-ai-lens-group"]')).toHaveLength(2));
      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(document.querySelector('[data-testid="board-ai-lens-cached"]')).not.toBeNull();

      // Click "重新生成" -> sends force: true and updates groups
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')?.click();
      });
      await vi.waitFor(() => {
        const groups = document.querySelectorAll('[data-testid="board-ai-lens-group"]');
        expect(groups).toHaveLength(1);
        expect(groups[0]!.textContent).toContain('系统精读');
      });
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        type: 'DOTMARK_AI_BOARD_LENS',
        scopeKey: `project:${project.id}`,
        force: true,
      }));
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('adopts a single AI group into a real BoardGroup inside a project board and supports one-click Undo', async () => {
    await seedVerifiedAi('zh-CN');
    const project = await createProject('Research');
    const itemA = await savePage({ ...BASE_PAGE, url: 'https://example.org/p1', title: 'Paper One' }, project.id);
    const itemB = await savePage({ ...BASE_PAGE, url: 'https://example.org/p2', title: 'Paper Two' }, project.id);
    const itemC = await savePage({ ...BASE_PAGE, url: 'https://example.org/p3', title: 'Paper Three' }, project.id);

    const plan: AiBoardLensPlan = {
      scopeKey: `project:${project.id}`,
      fingerprint: 'fp-project',
      generatedAt: Date.UTC(2026, 11, 22, 11, 0, 0),
      groups: [
        { id: 'g-1', title: '核心论文', reason: '必读基础文献', itemIds: [itemA.id, itemB.id] },
        { id: 'g-2', title: '延伸阅读', reason: '补充资料', itemIds: [itemC.id] },
      ],
      itemNotes: {},
    };

    const { document, container, sendMessage } = setupDom();
    sendMessage.mockResolvedValue({ ok: true, data: { plan, fromCache: false } });
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector(`[data-project-order-id="${project.id}"]`)).not.toBeNull());
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-order-id="${project.id}"]`)?.click();
      });

      const toggleBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!;
      await vi.waitFor(() => expect(toggleBtn().disabled).toBe(false));
      await act(async () => toggleBtn().click());
      await vi.waitFor(() => expect(document.querySelectorAll('[data-testid="board-ai-lens-group"]')).toHaveLength(2));

      // Click "采纳此分组" on the first AI group
      const firstAdoptBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-group"][data-group-id="g-1"]')!;
      await act(async () => firstAdoptBtn.click());

      await vi.waitFor(async () => expect(await listBoardGroups(project.id)).toHaveLength(1));
      const [createdGroup] = await listBoardGroups(project.id);
      expect(createdGroup!.name).toBe('核心论文');
      expect((await db.items.get(itemA.id))?.groupId).toBe(createdGroup!.id);
      expect((await db.items.get(itemB.id))?.groupId).toBe(createdGroup!.id);
      expect((await db.items.get(itemC.id))?.groupId ?? null).toBeNull();

      // Toast with Undo button appears
      const toast = document.querySelector('[data-testid="board-ai-lens-toast"]');
      expect(toast).not.toBeNull();
      expect(toast!.textContent).toContain('核心论文');
      const undoBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-undo"]')!;
      expect(undoBtn).not.toBeNull();

      // Click Undo -> items return to groupId: null and empty auto-created group is cleaned up
      await act(async () => undoBtn.click());
      await vi.waitFor(async () => {
        expect((await db.items.get(itemA.id))?.groupId).toBeNull();
        expect((await db.items.get(itemB.id))?.groupId).toBeNull();
        expect(await listBoardGroups(project.id)).toHaveLength(0);
      });

      // Also test "采纳为真实分组" (Adopt All) + Undo restores every item
      const adoptAllBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-all"]')!;
      await act(async () => adoptAllBtn.click());
      await vi.waitFor(async () => expect(await listBoardGroups(project.id)).toHaveLength(2));

      const undoAllBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-undo"]')!;
      await act(async () => undoAllBtn.click());
      await vi.waitFor(async () => {
        expect((await db.items.get(itemA.id))?.groupId).toBeNull();
        expect((await db.items.get(itemC.id))?.groupId).toBeNull();
        expect(await listBoardGroups(project.id)).toHaveLength(0);
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('adopts an AI group into a real Project in global All view and restores original projectId on Undo', async () => {
    await seedVerifiedAi('en');
    const existingProject = await createProject('Existing');
    const itemA = await savePage({ ...BASE_PAGE, url: 'https://example.org/g1', title: 'Alpha Guide' }, existingProject.id);
    const itemB = await savePage({ ...BASE_PAGE, url: 'https://example.org/g2', title: 'Beta Guide' }, null);

    const plan: AiBoardLensPlan = {
      scopeKey: 'all',
      fingerprint: 'fp-all',
      generatedAt: Date.UTC(2026, 11, 22, 12, 0, 0),
      groups: [
        { id: 'global-1', title: 'Design Systems', reason: 'Shared UI guides', itemIds: [itemA.id, itemB.id] },
      ],
      itemNotes: {},
    };

    const { document, container, sendMessage } = setupDom({}, 'en');
    sendMessage.mockResolvedValue({ ok: true, data: { plan, fromCache: false } });
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector('.board-all-projects')).not.toBeNull());

      // Switch to global "All" view
      await act(async () => document.querySelector<HTMLButtonElement>('.board-all-projects')?.click());
      await vi.waitFor(() => expect(document.querySelectorAll('.board-card')).toHaveLength(2));

      const toggleBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!;
      await vi.waitFor(() => expect(toggleBtn().disabled).toBe(false));
      await act(async () => toggleBtn().click());
      await vi.waitFor(() => expect(document.querySelectorAll('[data-testid="board-ai-lens-group"]')).toHaveLength(1));

      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        type: 'DOTMARK_AI_BOARD_LENS',
        scopeKey: 'all',
      }));

      // Adopt group -> creates real Project "Design Systems" and moves both items
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-group"]')?.click();
      });

      await vi.waitFor(async () => {
        const projects = await listProjects();
        expect(projects.some(p => p.name === 'Design Systems')).toBe(true);
      });
      const createdProject = (await listProjects()).find(p => p.name === 'Design Systems')!;
      expect((await db.items.get(itemA.id))?.projectId).toBe(createdProject.id);
      expect((await db.items.get(itemB.id))?.projectId).toBe(createdProject.id);

      // Click Undo -> restores itemA to existingProject and itemB to inbox (null), and trashes empty Design Systems
      const undoBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-undo"]')!;
      await act(async () => undoBtn.click());

      await vi.waitFor(async () => {
        expect((await db.items.get(itemA.id))?.projectId).toBe(existingProject.id);
        expect((await db.items.get(itemB.id))?.projectId).toBeNull();
        expect((await listProjects()).some(p => p.id === createdProject.id)).toBe(false);
      });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('displays localized quota error and opens options.html#ai when clicking Check API', async () => {
    await seedVerifiedAi('zh-CN');
    const project = await createProject('Docs');
    await savePage({ ...BASE_PAGE, url: 'https://example.org/err1', title: 'Error Doc' }, project.id);

    const { document, container, sendMessage, tabsCreate, getURL } = setupDom();
    sendMessage.mockResolvedValue({
      ok: false,
      error: 'AI_QUOTA_EXCEEDED',
      detail: 'Insufficient quota on provider account',
    });

    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector(`[data-project-order-id="${project.id}"]`)).not.toBeNull());
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-order-id="${project.id}"]`)?.click();
      });

      const toggleBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!;
      await vi.waitFor(() => expect(toggleBtn().disabled).toBe(false));
      await act(async () => toggleBtn().click());

      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-error"]')).not.toBeNull());
      const errorBox = document.querySelector('[data-testid="board-ai-lens-error"]')!;
      expect(errorBox.textContent).toContain(boardAiLensMessages['zh-CN'].errorQuota);
      expect(errorBox.textContent).toContain('Insufficient quota on provider account');

      const checkApiBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-check-api"]')!;
      await act(async () => checkApiBtn.click());

      expect(getURL).toHaveBeenCalledWith('options.html#ai');
      expect(tabsCreate).toHaveBeenCalledWith({ url: 'chrome-extension://dotmark-test/options.html#ai' });
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('discards stale in-flight AI Lens responses when exiting or switching views mid-request', async () => {
    await seedVerifiedAi('en');
    const project = await createProject('Race');
    const item = await savePage({ ...BASE_PAGE, url: 'https://example.org/race', title: 'Pending Item' }, project.id);

    let resolvePending!: (value: unknown) => void;
    const pendingPromise = new Promise(resolve => { resolvePending = resolve; });

    const { document, container, sendMessage } = setupDom({}, 'en');
    sendMessage.mockReturnValue(pendingPromise);
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(Board)));
      await vi.waitFor(() => expect(document.querySelector(`[data-project-order-id="${project.id}"]`)).not.toBeNull());
      await act(async () => {
        document.querySelector<HTMLButtonElement>(`[data-project-order-id="${project.id}"]`)?.click();
      });

      const toggleBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!;
      await vi.waitFor(() => expect(toggleBtn().disabled).toBe(false));
      await act(async () => toggleBtn().click());
      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-loading"]')).not.toBeNull());

      // Exit AI View while request is still in-flight
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-exit"]')?.click();
      });
      await vi.waitFor(() => expect(document.querySelector('[data-testid="board-ai-lens-view"]')).toBeNull());

      // Resolve stale response -> classic grid must remain active and unaffected
      await act(async () => {
        resolvePending({
          ok: true,
          data: {
            plan: {
              scopeKey: `project:${project.id}`,
              fingerprint: 'stale-fp',
              generatedAt: Date.now(),
              groups: [{ id: 'stale', title: 'Stale Group', reason: '', itemIds: [item.id] }],
              itemNotes: {},
            },
            fromCache: false,
          },
        });
        await Promise.resolve();
      });

      expect(document.querySelector('[data-testid="board-ai-lens-view"]')).toBeNull();
      expect(document.querySelectorAll('.board-card')).toHaveLength(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
