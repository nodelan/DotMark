import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Item, Language, Note } from '../src/core/db/types';
import {
  BoardAiLensToggle,
  BoardAiLensView,
  type BoardAiLensGroup,
  type BoardAiLensPlan,
  type BoardAiLensViewProps,
} from '../src/ui/board-ai-lens';
import { boardAiLensMessages } from '../src/ui/board-ai-lens-messages';

afterEach(() => {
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
  return { document, window, container: document.getElementById('root')! };
}

function makeItem(overrides: Partial<Item> & { id: string; title: string; url: string }): Item {
  const now = Date.UTC(2026, 11, 15, 10, 0, 0);
  return {
    id: overrides.id,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    entryType: 'webpage',
    url: overrides.url,
    canonicalKey: overrides.url,
    title: overrides.title,
    summary: overrides.summary ?? 'Fallback original page summary',
    siteName: overrides.siteName ?? 'Example',
    coverUrl: overrides.coverUrl ?? '',
    faviconUrl: overrides.faviconUrl ?? '',
    titleEdited: false,
    summaryEdited: false,
    projectId: overrides.projectId ?? null,
    groupId: overrides.groupId ?? null,
    readState: overrides.readState ?? 'unread',
    readAt: null,
    scrollY: 0,
    sortOrder: overrides.sortOrder ?? 100,
    savedAt: overrides.savedAt ?? now,
    archivedAt: null,
    aiSuggestion: overrides.aiSuggestion ?? null,
  };
}

function makeNote(itemId: string, sourceUrl: string): Note {
  const now = Date.UTC(2026, 11, 15, 11, 0, 0);
  return {
    id: `note-${itemId}`,
    itemId,
    sourceUrl,
    handwrittenMd: 'My key takeaway',
    aiSummaryMd: '',
    displayMode: 'text',
    anchors: [],
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
  };
}

function makeBaseViewProps(overrides: Partial<BoardAiLensViewProps> = {}): BoardAiLensViewProps {
  return {
    locale: 'en',
    items: [],
    notes: new Map(),
    projectNames: new Map(),
    plan: null,
    loading: false,
    fromCache: false,
    canAdoptAsSubGroups: true,
    onRegenerate: vi.fn(),
    onExit: vi.fn(),
    onAdoptGroup: vi.fn(),
    onAdoptAll: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenItem: vi.fn(),
    onOpenNote: vi.fn(),
    ...overrides,
  };
}

describe('BoardAiLensToggle', () => {
  it('renders locked, enabled, active, and busy states with localized labels and tooltips', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    const onToggle = vi.fn();

    try {
      // Locked state (zh-CN)
      await act(async () => root.render(createElement(BoardAiLensToggle, {
        active: false,
        enabled: false,
        locale: 'zh-CN',
        onToggle,
      })));
      const lockedBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!;
      expect(lockedBtn).not.toBeNull();
      expect(lockedBtn.disabled).toBe(true);
      expect(lockedBtn.getAttribute('aria-pressed')).toBe('false');
      expect(lockedBtn.title).toBe(boardAiLensMessages['zh-CN'].toggleLockedTooltip);
      expect(lockedBtn.textContent).toContain(boardAiLensMessages['zh-CN'].toggleLabel);

      await act(async () => lockedBtn.click());
      expect(onToggle).not.toHaveBeenCalled();

      // Enabled, inactive state (en)
      await act(async () => root.render(createElement(BoardAiLensToggle, {
        active: false,
        enabled: true,
        locale: 'en',
        onToggle,
      })));
      const enabledBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!;
      expect(enabledBtn.disabled).toBe(false);
      expect(enabledBtn.getAttribute('aria-pressed')).toBe('false');
      expect(enabledBtn.title).toBe(boardAiLensMessages.en.toggleTooltip);
      expect(enabledBtn.textContent).toContain(boardAiLensMessages.en.toggleLabel);

      await act(async () => enabledBtn.click());
      expect(onToggle).toHaveBeenCalledTimes(1);

      // Active state
      await act(async () => root.render(createElement(BoardAiLensToggle, {
        active: true,
        enabled: true,
        locale: 'en',
        onToggle,
      })));
      const activeBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!;
      expect(activeBtn.disabled).toBe(false);
      expect(activeBtn.getAttribute('aria-pressed')).toBe('true');

      // Busy state disables toggle
      await act(async () => root.render(createElement(BoardAiLensToggle, {
        active: true,
        enabled: true,
        busy: true,
        locale: 'en',
        onToggle,
      })));
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-toggle"]')!.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('BoardAiLensView', () => {
  it('renders banner, cached badge, dashed thematic groups, summary priority, rationale, and callbacks', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);

    const item1 = makeItem({
      id: 'item-1',
      title: 'Attention Is All You Need',
      url: 'https://arxiv.org/abs/1706.03762',
      summary: 'Original abstract fallback',
      projectId: 'proj-ml',
      aiSuggestion: { summary: 'Item-level AI summary' },
    });
    const item2 = makeItem({
      id: 'item-2',
      title: 'Transformers Explained',
      url: 'https://www.example.com/transformers',
      summary: 'Original blog summary',
      aiSuggestion: { summary: 'Suggested two-line summary from item' },
    });
    const item3 = makeItem({
      id: 'item-3',
      title: 'SQLite FTS5 Internals',
      url: 'https://sqlite.org/fts5.html',
      summary: 'Plain saved summary only',
    });

    const groupA: BoardAiLensGroup = {
      id: 'grp-ai',
      title: 'Transformer Foundations',
      reason: 'Core papers and explainers on attention mechanisms.',
      itemIds: [item1.id, item2.id, 'non-existent-id'],
    };
    const groupB: BoardAiLensGroup = {
      id: 'grp-db',
      title: 'Local Storage & Search',
      reason: 'Embedded database indexing notes.',
      itemIds: [item3.id],
    };

    const plan: BoardAiLensPlan = {
      scopeKey: 'project:proj-ml',
      fingerprint: 'fp-123',
      generatedAt: Date.UTC(2026, 11, 20),
      groups: [groupA, groupB],
      itemNotes: {
        [item1.id]: {
          summary: 'Lens-level crisp two-line summary for Attention paper.',
          reason: 'Introduces the foundational self-attention architecture.',
        },
        [item2.id]: {
          reason: 'Visual walk-through paired with the original paper.',
        },
      },
    };

    const props = makeBaseViewProps({
      locale: 'zh-CN',
      items: [item1, item2, item3],
      notes: new Map([[item1.id, makeNote(item1.id, item1.url)]]),
      projectNames: new Map([['proj-ml', 'AI 研究']]),
      plan,
      fromCache: true,
      canAdoptAsSubGroups: true,
    });

    try {
      await act(async () => root.render(createElement(BoardAiLensView, props)));

      const t = boardAiLensMessages['zh-CN'];
      const banner = document.querySelector('[data-testid="board-ai-lens-banner"]')!;
      expect(banner.textContent).toContain(t.bannerBadge);
      expect(banner.textContent).toContain(t.bannerNotice);
      expect(document.querySelector('[data-testid="board-ai-lens-cached"]')?.textContent).toContain(t.cachedHint);

      // Groups rendered with dashed containers & skipped unknown item IDs
      const groups = document.querySelectorAll('[data-testid="board-ai-lens-group"]');
      expect(groups).toHaveLength(2);
      expect(groups[0]!.textContent).toContain(groupA.title);
      expect(groups[0]!.textContent).toContain(groupA.reason);
      expect(groups[0]!.textContent).toContain(t.itemCount(2));
      expect(groups[1]!.textContent).toContain(groupB.title);
      expect(groups[1]!.textContent).toContain(t.itemCount(1));

      // Summary priority check:
      // item1: itemNotes.summary > item.aiSuggestion.summary > item.summary
      const card1 = document.querySelector(`[data-testid="board-ai-lens-card"][data-item-id="${item1.id}"]`)!;
      expect(card1.querySelector('[data-testid="board-ai-lens-summary"]')?.textContent)
        .toBe('Lens-level crisp two-line summary for Attention paper.');
      expect(card1.querySelector('[data-testid="board-ai-lens-reason"]')?.textContent)
        .toContain('Introduces the foundational self-attention architecture.');
      expect(card1.querySelector('[data-testid="board-ai-lens-project-badge"]')?.textContent).toBe('AI 研究');
      expect(card1.querySelector('[data-testid="board-ai-lens-open-note"]')?.getAttribute('data-has-note')).toBe('true');

      // item2: no itemNotes.summary -> falls back to item.aiSuggestion.summary
      const card2 = document.querySelector(`[data-testid="board-ai-lens-card"][data-item-id="${item2.id}"]`)!;
      expect(card2.querySelector('[data-testid="board-ai-lens-summary"]')?.textContent)
        .toBe('Suggested two-line summary from item');
      expect(card2.querySelector('[data-testid="board-ai-lens-reason"]')?.textContent)
        .toContain('Visual walk-through paired with the original paper.');
      expect(card2.querySelector('[data-testid="board-ai-lens-open-note"]')?.getAttribute('data-has-note')).toBeNull();

      // item3: no itemNotes, no aiSuggestion -> falls back to item.summary, no reason pill
      const card3 = document.querySelector(`[data-testid="board-ai-lens-card"][data-item-id="${item3.id}"]`)!;
      expect(card3.querySelector('[data-testid="board-ai-lens-summary"]')?.textContent)
        .toBe('Plain saved summary only');
      expect(card3.querySelector('[data-testid="board-ai-lens-reason"]')).toBeNull();

      // Strictly read-only: no draggable cards
      expect(card1.getAttribute('data-draggable')).toBeNull();
      expect(card1.getAttribute('draggable')).toBeNull();

      // Click item title & note button
      await act(async () => card1.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-open-item"]')?.click());
      expect(props.onOpenItem).toHaveBeenCalledWith(item1);

      await act(async () => card2.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-open-note"]')?.click());
      expect(props.onOpenNote).toHaveBeenCalledWith(item2);

      // Banner & group callbacks
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')?.click());
      expect(props.onRegenerate).toHaveBeenCalledTimes(1);

      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-all"]')?.click());
      expect(props.onAdoptAll).toHaveBeenCalledTimes(1);

      const adoptButtons = document.querySelectorAll<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-group"]');
      expect(adoptButtons).toHaveLength(2);
      await act(async () => adoptButtons[1]!.click());
      expect(props.onAdoptGroup).toHaveBeenCalledWith(groupB);

      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-exit"]')?.click());
      expect(props.onExit).toHaveBeenCalledTimes(1);

      // When fromCache is false and canAdoptAsSubGroups is false, cached badge disappears and scope hint appears
      await act(async () => root.render(createElement(BoardAiLensView, {
        ...props,
        fromCache: false,
        canAdoptAsSubGroups: false,
      })));
      expect(document.querySelector('[data-testid="board-ai-lens-cached"]')).toBeNull();
      expect(document.querySelector('[data-testid="board-ai-lens-scope-hint"]')?.textContent)
        .toBe(t.adoptAllUnavailableHint);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders empty and loading states cleanly', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    const sampleItem = makeItem({ id: 'item-1', title: 'Sample', url: 'https://example.org/1' });

    try {
      // Empty items state
      await act(async () => root.render(createElement(BoardAiLensView, makeBaseViewProps({
        locale: 'en',
        items: [],
      }))));
      expect(document.querySelector('[data-testid="board-ai-lens-empty"]')?.textContent)
        .toContain(boardAiLensMessages.en.empty);
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')?.disabled).toBe(true);
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-all"]')).toBeNull();

      // Loading state without plan
      await act(async () => root.render(createElement(BoardAiLensView, makeBaseViewProps({
        locale: 'en',
        items: [sampleItem],
        loading: true,
        plan: null,
      }))));
      const loadingEl = document.querySelector('[data-testid="board-ai-lens-loading"]')!;
      expect(loadingEl.textContent).toContain(boardAiLensMessages.en.loading);
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')?.disabled).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each<[string, keyof typeof boardAiLensMessages.en, Language]>([
    ['AI_QUOTA_EXCEEDED', 'errorQuota', 'en'],
    ['AI_QUOTA_EXCEEDED', 'errorQuota', 'zh-CN'],
    ['AI_CONTEXT_TOO_LONG', 'errorContext', 'en'],
    ['AI_CONTEXT_TOO_LONG', 'errorContext', 'zh-CN'],
    ['AI_AUTH_FAILED', 'errorAuth', 'en'],
    ['AI_AUTH_FAILED', 'errorAuth', 'zh-CN'],
    ['AI_RATE_LIMITED', 'errorRateLimit', 'en'],
    ['UNKNOWN_ERROR', 'errorDefault', 'en'],
  ])('maps error code %s (%s) and exposes Check API and Retry buttons', async (code, messageKey, locale) => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    const sampleItem = makeItem({ id: 'item-1', title: 'Doc', url: 'https://example.org/doc' });
    const onOpenSettings = vi.fn();
    const onRegenerate = vi.fn();

    try {
      await act(async () => root.render(createElement(BoardAiLensView, makeBaseViewProps({
        locale,
        items: [sampleItem],
        plan: null,
        error: { code, detail: 'HTTP 429 from upstream provider' },
        onOpenSettings,
        onRegenerate,
      }))));

      const t = boardAiLensMessages[locale];
      const errorBox = document.querySelector('[data-testid="board-ai-lens-error"]')!;
      expect(errorBox).not.toBeNull();
      expect(errorBox.textContent).toContain(t[messageKey] as string);
      expect(errorBox.textContent).toContain('HTTP 429 from upstream provider');

      const checkApiBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-check-api"]')!;
      expect(checkApiBtn).not.toBeNull();
      expect(checkApiBtn.textContent).toContain(t.checkApiAction);
      await act(async () => checkApiBtn.click());
      expect(onOpenSettings).toHaveBeenCalledTimes(1);

      const retryBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-retry"]')!;
      expect(retryBtn).not.toBeNull();
      await act(async () => retryBtn.click());
      expect(onRegenerate).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('disables adoption buttons while adopting and preserves plan alongside inline regeneration errors', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    const item = makeItem({ id: 'item-1', title: 'Design Spec', url: 'https://example.org/spec' });
    const group: BoardAiLensGroup = {
      id: 'grp-1',
      title: 'Specs',
      reason: 'Architecture documents.',
      itemIds: [item.id],
    };
    const plan: BoardAiLensPlan = {
      scopeKey: 'project:p1',
      fingerprint: 'fp-1',
      generatedAt: Date.UTC(2026, 11, 20),
      groups: [group],
      itemNotes: {},
    };
    const onOpenSettings = vi.fn();

    try {
      await act(async () => root.render(createElement(BoardAiLensView, makeBaseViewProps({
        locale: 'en',
        items: [item],
        plan,
        adoptingGroupId: group.id,
        error: { code: 'AI_QUOTA_EXCEEDED' },
        onOpenSettings,
      }))));

      const adoptGroupBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-group"]')!;
      expect(adoptGroupBtn.disabled).toBe(true);
      expect(adoptGroupBtn.textContent).toContain(boardAiLensMessages.en.adopting);
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-all"]')?.disabled).toBe(true);

      // Existing plan remains visible while inline error exposes Check API
      expect(document.querySelectorAll('[data-testid="board-ai-lens-group"]')).toHaveLength(1);
      const inlineError = document.querySelector('[data-testid="board-ai-lens-error"]')!;
      expect(inlineError.textContent).toContain(boardAiLensMessages.en.errorQuota);
      await act(async () => inlineError.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-check-api"]')?.click());
      expect(onOpenSettings).toHaveBeenCalledTimes(1);

      // Adopting all disables buttons and formats adoptedGroup helper in both locales
      await act(async () => root.render(createElement(BoardAiLensView, makeBaseViewProps({
        locale: 'en',
        items: [item],
        plan,
        adoptingAll: true,
      }))));
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-all"]')?.textContent)
        .toContain(boardAiLensMessages.en.adopting);
      expect(boardAiLensMessages.en.adoptedGroup('Specs', 1)).toBe('Adopted “Specs” (1 page).');
      expect(boardAiLensMessages.en.adoptedGroup('Specs', 3)).toBe('Adopted “Specs” (3 pages).');
      expect(boardAiLensMessages['zh-CN'].adoptedGroup('规范', 2)).toBe('已采纳「规范」（2 篇）。');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
