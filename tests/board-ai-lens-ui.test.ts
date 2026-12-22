import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AiBoardLensVirtualFolder } from '../src/core/ai';
import type { Language } from '../src/core/db/types';
import {
  BoardAiPerspectiveBar,
  type BoardAiPerspectiveBarProps,
} from '../src/ui/board-ai-lens';
import { boardAiLensMessages } from '../src/ui/board-ai-lens-messages';
import { AiFolderIcon } from '../src/ui/popup-parts';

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

function makeBaseBarProps(overrides: Partial<BoardAiPerspectiveBarProps> = {}): BoardAiPerspectiveBarProps {
  return {
    locale: 'en',
    unsortedCount: 3,
    assignedCount: 3,
    virtualFolderCount: 1,
    loading: false,
    fromCache: false,
    onReclassify: vi.fn(),
    onAdoptAll: vi.fn(),
    onAdoptFolder: vi.fn(),
    onOpenSettings: vi.fn(),
    ...overrides,
  };
}

describe('AiFolderIcon', () => {
  it('renders a monochrome folder outline SVG with geometric AI letters centered inside', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);

    try {
      await act(async () => root.render(createElement(AiFolderIcon)));
      const svg = document.querySelector<SVGSVGElement>('svg.board-ai-folder-icon');
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute('aria-hidden')).toBe('true');
      const paths = svg?.querySelectorAll('path') ?? [];
      expect(paths).toHaveLength(3);
      expect(paths[0]?.getAttribute('fill')).toBe('none');
      expect(paths[1]?.getAttribute('fill')).toBe('none');
      expect(paths[2]?.getAttribute('fill')).toBe('none');
      expect(svg?.querySelector('text')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('BoardAiPerspectiveBar', () => {
  it('renders loading, ready, cached, virtual-folder adoption, and empty-unsorted states cleanly', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);

    const virtualFolder: AiBoardLensVirtualFolder = {
      id: 'ai-folder-1',
      name: 'Design Research',
      reason: 'UX & typography references',
      itemIds: ['item-1', 'item-2'],
    };

    try {
      // Loading state
      await act(async () => root.render(createElement(BoardAiPerspectiveBar, makeBaseBarProps({
        locale: 'zh-CN',
        loading: true,
        assignedCount: 0,
        virtualFolderCount: 0,
      }))));
      const tZh = boardAiLensMessages['zh-CN'];
      const bar = () => document.querySelector('[data-testid="board-ai-lens-banner"]')!;
      expect(bar().getAttribute('data-state')).toBe('loading');
      expect(document.querySelector('[data-testid="board-ai-lens-loading"]')).not.toBeNull();
      expect(bar().textContent).toContain(tZh.loadingUnsorted);
      const regenBtn = () => document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')!;
      expect(regenBtn().disabled).toBe(true);
      expect(regenBtn().textContent).toContain(tZh.reclassifying);
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-all"]')).toBeNull();

      // Ready + cached + selected virtual folder
      const onReclassify = vi.fn();
      const onAdoptAll = vi.fn();
      const onAdoptFolder = vi.fn();
      await act(async () => root.render(createElement(BoardAiPerspectiveBar, makeBaseBarProps({
        locale: 'zh-CN',
        unsortedCount: 4,
        assignedCount: 4,
        virtualFolderCount: 2,
        selectedVirtualFolder: virtualFolder,
        loading: false,
        fromCache: true,
        onReclassify,
        onAdoptAll,
        onAdoptFolder,
      }))));
      expect(bar().getAttribute('data-state')).toBe('ready');
      expect(bar().textContent).toContain(tZh.aiPerspectiveNotice(4));
      expect(document.querySelector('[data-testid="board-ai-lens-folder-count"]')?.textContent).toContain(tZh.aiFolderCount(2));
      expect(document.querySelector('[data-testid="board-ai-lens-cached"]')?.textContent).toContain(tZh.cachedHint);

      await act(async () => regenBtn().click());
      expect(onReclassify).toHaveBeenCalledTimes(1);

      const adoptFolderBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-folder"]')!;
      expect(adoptFolderBtn).not.toBeNull();
      expect(adoptFolderBtn.textContent).toContain(tZh.adoptFolderLabel);
      await act(async () => adoptFolderBtn.click());
      expect(onAdoptFolder).toHaveBeenCalledWith(virtualFolder);

      const adoptAllBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-all"]')!;
      expect(adoptAllBtn).not.toBeNull();
      expect(adoptAllBtn.textContent).toContain(tZh.adoptAllLabel);
      await act(async () => adoptAllBtn.click());
      expect(onAdoptAll).toHaveBeenCalledTimes(1);

      // Adopting disables all action buttons and shows adopting copy
      await act(async () => root.render(createElement(BoardAiPerspectiveBar, makeBaseBarProps({
        locale: 'en',
        selectedVirtualFolder: virtualFolder,
        adoptingAll: true,
      }))));
      expect(regenBtn().disabled).toBe(true);
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-folder"]')?.disabled).toBe(true);
      expect(document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-adopt-all"]')?.textContent)
        .toContain(boardAiLensMessages.en.adopting);

      // 0 unsorted items -> organized notice, reclassify disabled, no adopt button or cache pill
      await act(async () => root.render(createElement(BoardAiPerspectiveBar, makeBaseBarProps({
        locale: 'en',
        unsortedCount: 0,
        assignedCount: 0,
        virtualFolderCount: 0,
        fromCache: true,
      }))));
      expect(bar().textContent).toContain(boardAiLensMessages.en.aiPerspectiveNotice(0));
      expect(regenBtn().disabled).toBe(true);
      expect(document.querySelector('[data-testid="board-ai-lens-adopt-all"]')).toBeNull();
      expect(document.querySelector('[data-testid="board-ai-lens-cached"]')).toBeNull();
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
  ])('maps error code %s (%s) and exposes Check API and Reclassify buttons', async (code, messageKey, locale) => {
    const { document, container } = setupDom();
    const root = createRoot(container);
    const onOpenSettings = vi.fn();
    const onReclassify = vi.fn();

    try {
      await act(async () => root.render(createElement(BoardAiPerspectiveBar, makeBaseBarProps({
        locale,
        error: { code, detail: 'HTTP 429 from upstream provider' },
        onOpenSettings,
        onReclassify,
      }))));

      const t = boardAiLensMessages[locale];
      const bar = document.querySelector('[data-testid="board-ai-lens-banner"]')!;
      expect(bar.getAttribute('data-state')).toBe('error');
      const errorEl = document.querySelector('[data-testid="board-ai-lens-error"]')!;
      expect(errorEl).not.toBeNull();
      expect(errorEl.textContent).toContain(t[messageKey] as string);
      expect(errorEl.textContent).toContain('HTTP 429 from upstream provider');

      const checkApiBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-check-api"]')!;
      expect(checkApiBtn).not.toBeNull();
      expect(checkApiBtn.textContent).toContain(t.checkApiAction);
      await act(async () => checkApiBtn.click());
      expect(onOpenSettings).toHaveBeenCalledTimes(1);

      const retryBtn = document.querySelector<HTMLButtonElement>('[data-testid="board-ai-lens-regenerate"]')!;
      expect(retryBtn.disabled).toBe(false);
      await act(async () => retryBtn.click());
      expect(onReclassify).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
