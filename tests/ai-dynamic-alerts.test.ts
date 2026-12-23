import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAiHealth, recordAiHealthSuccess } from '../src/core/ai';
import { db } from '../src/core/db/database';
import {
  changeSettings, createProject, listDiagnostics, saveAiSecret, savePage, savePageWithNote,
  trashSavedPage, updateSavedPage,
} from '../src/core/db/library';
import background from '../src/entrypoints/background';
import { AiOrganizeModal } from '../src/ui/ai-organize-modal';
import { BoardDialogs, type useBoardDirectoryMenu } from '../src/ui/board-dialogs';
import { boardMessages } from '../src/ui/board-messages';
import { Collection } from '../src/ui/collection';
import { messages } from '../src/ui/messages';

afterEach(async () => {
  await Promise.all([
    db.settings.clear(), db.items.clear(), db.projects.clear(), db.notes.clear(),
    db.bookmarkMap.clear(), db.localHandles.clear(), db.localSecrets.clear(), db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setupDom(lang: 'en' | 'zh-CN' = 'zh-CN') {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', { language: lang, platform: 'MacIntel' });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0));
  vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  if (!window.HTMLElement.prototype.scrollIntoView) {
    window.HTMLElement.prototype.scrollIntoView = () => {};
  }
  const DialogProto = (window as unknown as { HTMLDialogElement?: { prototype: Record<string, unknown> } }).HTMLDialogElement?.prototype
    ?? window.HTMLElement.prototype as unknown as Record<string, unknown>;
  DialogProto.showModal ??= function showModal(this: HTMLElement) { this.setAttribute('open', ''); };
  DialogProto.close ??= function close(this: HTMLElement) { this.removeAttribute('open'); };
  return { document, window, container: document.getElementById('root')! };
}

async function flushUi() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  }
}

const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });

describe('Background AI health tracking, probe, lens cache, and webpage error toast', () => {
  function bootBackground(options: { fetchSpy: ReturnType<typeof vi.fn>; executeScript?: ReturnType<typeof vi.fn>; hostPermitted?: () => boolean }) {
    const extensionId = 'dotmark-ai-health-test';
    const extensionOrigin = `chrome-extension://${extensionId}/`;
    type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
    let onMessage: MessageListener | undefined;
    const articleTab = { id: 77, windowId: 1, url: 'https://docs.example/lens', title: 'Lens Guide', active: true } as chrome.tabs.Tab;
    const executeScript = options.executeScript ?? vi.fn().mockResolvedValue([{ frameId: 0, documentId: 'doc-77' }]);

    vi.stubGlobal('fetch', options.fetchSpy);
    vi.stubGlobal('chrome', {
      runtime: {
        id: extensionId,
        getURL: (path: string) => `${extensionOrigin}${path}`,
        onInstalled: noopEvent(),
        onStartup: noopEvent(),
        sendMessage: vi.fn().mockResolvedValue(undefined),
        onMessage: { addListener: (listener: MessageListener) => { onMessage = listener; } },
      },
      action: { onClicked: noopEvent() },
      sidePanel: {
        open: vi.fn().mockResolvedValue(undefined),
        close: vi.fn().mockResolvedValue(undefined),
        setOptions: vi.fn().mockResolvedValue(undefined),
        setPanelBehavior: vi.fn().mockResolvedValue(undefined),
        onOpened: noopEvent(),
        onClosed: noopEvent(),
      },
      commands: { onCommand: noopEvent() },
      contextMenus: { onClicked: noopEvent() },
      alarms: { create: vi.fn().mockResolvedValue(undefined), onAlarm: noopEvent() },
      tabs: {
        query: vi.fn().mockResolvedValue([articleTab]),
        get: vi.fn().mockResolvedValue(articleTab),
        update: vi.fn().mockResolvedValue(undefined),
        create: vi.fn().mockResolvedValue(articleTab),
        sendMessage: vi.fn().mockResolvedValue({ ok: true, blocks: [] }),
        onCreated: noopEvent(),
        onUpdated: noopEvent(),
        onRemoved: noopEvent(),
        onAttached: noopEvent(),
        onActivated: noopEvent(),
      },
      windows: { update: vi.fn().mockResolvedValue(undefined) },
      storage: {
        session: {
          get: vi.fn().mockResolvedValue({}),
          set: vi.fn().mockResolvedValue(undefined),
          remove: vi.fn().mockResolvedValue(undefined),
        },
      },
      scripting: { executeScript },
      permissions: {
        contains: vi.fn(async () => (options.hostPermitted ? options.hostPermitted() : true)),
        onAdded: noopEvent(),
        onRemoved: noopEvent(),
      },
      omnibox: { onInputStarted: noopEvent(), onInputChanged: noopEvent(), onInputCancelled: noopEvent(), onInputEntered: noopEvent() },
    });

    background.main();
    const sendBg = (message: object, senderUrl = `${extensionOrigin}board.html`) =>
      new Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string; detail?: string }>((resolve, reject) => {
        const handled = onMessage?.(message, { id: extensionId, url: senderUrl }, resolve as (r: unknown) => void);
        if (!handled) reject(new Error('NOT_HANDLED'));
      });
    return { sendBg, executeScript, articleTab };
  }

  it('caches DOTMARK_AI_BOARD_LENS by fingerprint, records health, supports DOTMARK_AI_PROBE_HEALTH, and sanitizes quota/context errors with webpage toast', async () => {
    const fetchSpy = vi.fn();
    const executeScript = vi.fn().mockResolvedValue([]);
    const { sendBg } = bootBackground({ fetchSpy, executeScript });

    // Unconfigured -> AI_NOT_CONFIGURED with 0 outbound calls.
    expect(await sendBg({ type: 'DOTMARK_AI_PROBE_HEALTH' })).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(await sendBg({ type: 'DOTMARK_AI_BOARD_LENS', scopeKey: 'all', items: [] })).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(fetchSpy).not.toHaveBeenCalled();

    const testSecret = {
      provider: 'openai' as const,
      apiKey: 'sk-super-secret-token-999',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };
    await saveAiSecret(testSecret);
    await changeSettings({ language: 'en', aiFeatures: { summary: true } });

    // 1. DOTMARK_AI_PROBE_HEALTH hits GET /models (zero chat tokens) and never bypasses verification gate on unverified config.
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ data: [] }), { status: 200 }));
    const probeReply = await sendBg({ type: 'DOTMARK_AI_PROBE_HEALTH' });
    expect(probeReply.ok).toBe(true);
    expect(probeReply.data).toMatchObject({ ok: true, zeroToken: true });
    expect(String(fetchSpy.mock.calls[0]![0])).toBe('https://api.openai.com/v1/models');
    expect(await getAiHealth()).toBeNull();

    // Unverified config must be blocked at the background gate before outbound completion requests.
    expect(await sendBg({ type: 'DOTMARK_AI_BOARD_LENS', scopeKey: 'inbox', items: [] })).toEqual({ ok: false, error: 'AI_NOT_CONFIGURED' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Mark config verified (as Test connection does) before running live AI features.
    await recordAiHealthSuccess(testSecret);

    // 2. DOTMARK_AI_BOARD_LENS calls provider once, maps existingAssignments + virtualFolders, caches by fingerprint, and returns fromCache: true on repeat.
    const lensProjects = [{ id: 'proj-eng', name: 'Engineering', description: 'Docs and architecture' }];
    const lensItems = [
      {
        id: 'item-1', title: 'Lens Guide', url: 'https://docs.example/lens', summary: 'Overview',
        projectId: null, readState: 'unread', updatedAt: 1000,
      },
      {
        id: 'item-2', title: 'Glass Tokens', url: 'https://design.example/glass', summary: 'Monochrome UI tokens',
        projectId: null, readState: 'unread', updatedAt: 1001,
      },
    ];
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', projectId: 'P1', reason: 'Matches Engineering docs' },
              { itemId: 'I2', projectId: null, newFolderName: 'Design Systems', reason: 'UI styling references' },
            ],
            folderReasons: [{ name: 'Design Systems', reason: 'UI styling references' }],
            itemNotes: [{ itemId: 'I1', summary: 'Core guide' }],
          }),
        },
      }],
    }), { status: 200 }));

    const firstLens = await sendBg({
      type: 'DOTMARK_AI_BOARD_LENS', scopeKey: 'inbox', items: lensItems, projects: lensProjects,
    });
    expect(firstLens.ok).toBe(true);
    expect(firstLens.data?.fromCache).toBe(false);
    expect(firstLens.data?.plan).toMatchObject({
      scopeKey: 'inbox',
      existingAssignments: { 'item-1': 'proj-eng' },
      virtualFolders: [{
        id: 'ai-folder-1',
        name: 'Design Systems',
        reason: 'UI styling references',
        itemIds: ['item-2'],
      }],
      itemNotes: {
        'item-1': { summary: 'Core guide', reason: 'Matches Engineering docs' },
        'item-2': { reason: 'UI styling references' },
      },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((await getAiHealth())?.healthStatus).toBe('healthy');

    const cachedLens = await sendBg({
      type: 'DOTMARK_AI_BOARD_LENS', scopeKey: 'inbox', items: lensItems, projects: lensProjects,
    });
    expect(cachedLens.ok).toBe(true);
    expect(cachedLens.data?.fromCache).toBe(true);
    expect(cachedLens.data?.plan).toMatchObject({
      existingAssignments: { 'item-1': 'proj-eng' },
      virtualFolders: [{ name: 'Design Systems', itemIds: ['item-2'] }],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // 2b. When projects are omitted, background falls back to listProjects() from local DB.
    const dbProject = await createProject('Platform');
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', projectId: 'P1', reason: 'Platform docs' },
              { itemId: 'I2', projectId: null, newFolderName: 'Visual Guides' },
            ],
          }),
        },
      }],
    }), { status: 200 }));
    const fallbackLens = await sendBg({
      type: 'DOTMARK_AI_BOARD_LENS', scopeKey: 'inbox-db', items: lensItems,
    });
    expect(fallbackLens.ok).toBe(true);
    expect(fallbackLens.data?.fromCache).toBe(false);
    expect(fallbackLens.data?.plan).toMatchObject({
      scopeKey: 'inbox-db',
      existingAssignments: { 'item-1': dbProject.id },
      virtualFolders: [{ name: 'Visual Guides', itemIds: ['item-2'] }],
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);

    // 3. Quota error on summarize records quota_exceeded health, logs quota-exceeded diagnostic, redacts secret, and injects webpage toast.
    const saved = await savePage({
      url: 'https://docs.example/lens', title: 'Lens Guide', summary: '',
      siteName: 'docs.example', coverUrl: '', faviconUrl: '',
    });
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { message: 'insufficient_quota for Bearer sk-super-secret-token-999' },
    }), { status: 429 }));

    const quotaReply = await sendBg({ type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: saved.id, url: saved.url });
    expect(quotaReply.ok).toBe(false);
    expect(quotaReply.error).toBe('AI_QUOTA_EXCEEDED');
    expect(quotaReply.detail).toBeDefined();
    expect(quotaReply.detail).not.toContain('sk-super-secret-token-999');
    expect((await getAiHealth())?.healthStatus).toBe('quota_exceeded');
    expect((await listDiagnostics()).some(entry => entry.event === 'ai' && entry.detail === 'quota-exceeded')).toBe(true);

    await vi.waitFor(() => {
      expect(executeScript).toHaveBeenCalledWith(expect.objectContaining({
        target: { tabId: 77 },
        args: [expect.objectContaining({ tone: 'error', message: expect.stringContaining('quota') })],
      }));
    });

    // 4. Context-too-long error on board lens records context_too_long health and logs context-too-long diagnostic.
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { message: 'This model maximum context length is 8192 tokens' },
    }), { status: 400 }));
    const ctxReply = await sendBg({
      type: 'DOTMARK_AI_BOARD_LENS', scopeKey: 'inbox', items: lensItems, projects: lensProjects, force: true,
    });
    expect(ctxReply.ok).toBe(false);
    expect(ctxReply.error).toBe('AI_CONTEXT_TOO_LONG');
    expect((await getAiHealth())?.healthStatus).toBe('context_too_long');
    expect((await listDiagnostics()).some(entry => entry.event === 'ai' && entry.detail === 'context-too-long')).toBe(true);

    // 5. Empty items returns an empty plan with 0 fetch calls and preserves existing context_too_long health.
    const callsBeforeEmpty = fetchSpy.mock.calls.length;
    const emptyLens = await sendBg({ type: 'DOTMARK_AI_BOARD_LENS', scopeKey: 'inbox', items: [] });
    expect(emptyLens.ok).toBe(true);
    expect(emptyLens.data).toMatchObject({
      fromCache: false,
      plan: { scopeKey: 'inbox', existingAssignments: {}, virtualFolders: [], itemNotes: {} },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(callsBeforeEmpty);
    expect((await getAiHealth())?.healthStatus).toBe('context_too_long');
  });

  it('skips post-capture AI regeneration for manually edited active items, but regenerates after delete + re-save', async () => {
    const aiResponses: Response[] = [];
    const aiRequests: string[] = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith('https://api.openai.com/')) {
        aiRequests.push(url);
        return aiResponses.shift() ?? new Response('{}', { status: 200 });
      }
      return new Response('<html><head><title>Fresh Live Title</title><meta name="description" content="Fresh live description"></head></html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });
    const executeScript = vi.fn().mockResolvedValue([{
      frameId: 0,
      result: {
        title: 'Fresh Live Title',
        summary: 'Fresh live description',
        siteName: 'docs.example',
        coverUrl: 'https://docs.example/cover.png',
        faviconUrl: 'https://docs.example/favicon.ico',
      },
    }]);
    const { sendBg, articleTab } = bootBackground({ fetchSpy, executeScript });

    const project = await createProject('Engineering');
    const postCaptureSecret = {
      provider: 'openai' as const,
      apiKey: 'sk-test-ai-guard-1234',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };
    await saveAiSecret(postCaptureSecret);
    await recordAiHealthSuccess(postCaptureSecret);
    await changeSettings({
      language: 'en',
      aiFeatures: { summary: true, autoClassify: 'auto' },
    });

    // 1. Active item with manual edits (titleEdited) -> post-capture AI must NOT auto-regenerate summary or classify.
    const edited = await savePage({
      url: articleTab.url!,
      title: 'Original Title',
      summary: 'Original Summary',
      siteName: 'docs.example',
      coverUrl: 'https://docs.example/cover.png',
      faviconUrl: '',
    });
    await updateSavedPage(edited.id, { title: 'My Manual Title' });

    const resaveActive = await sendBg({
      type: 'DOTMARK_SAVE_CURRENT', tabId: articleTab.id, url: articleTab.url, windowId: articleTab.windowId,
    });
    expect(resaveActive.ok).toBe(true);
    await flushUi();
    expect(aiRequests).toHaveLength(0);
    expect(await db.items.get(edited.id)).toMatchObject({
      title: 'My Manual Title',
      titleEdited: true,
      summary: 'Original Summary',
      projectId: null,
    });

    // 2. Delete the item and re-save it -> manual-edit flags reset and post-capture AI regenerates summary & classification.
    await trashSavedPage(edited.id);
    aiResponses.push(
      new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ summary: 'Fresh AI generated summary for re-saved page.' }) } }],
      }), { status: 200 }),
      new Response(JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ projectId: project.id, confidence: 0.92, reason: 'Matches Engineering' }) } }],
      }), { status: 200 }),
    );

    const resaveDeleted = await sendBg({
      type: 'DOTMARK_SAVE_CURRENT', tabId: articleTab.id, url: articleTab.url, windowId: articleTab.windowId,
    });
    expect(resaveDeleted.ok).toBe(true);

    await vi.waitFor(async () => {
      const refreshed = await db.items.get(edited.id);
      expect(refreshed?.deletedAt).toBeNull();
      expect(refreshed?.titleEdited).toBe(false);
      expect(refreshed?.summaryEdited).toBe(false);
      expect(refreshed?.summary).toBe('Fresh AI generated summary for re-saved page.');
      expect(refreshed?.projectId).toBe(project.id);
    });
    expect(aiRequests).toHaveLength(2);
  });
});

describe('Dynamic non-blocking AI alerts in sidepanel & board', () => {
  it('shows specific quota/token error copy and clickable Check API button in Sidepanel', async () => {
    await createProject('Engineering');
    const saved = await savePage({
      url: 'https://example.com/quota-page', title: 'Quota Test', summary: '',
      siteName: 'example.com', coverUrl: '', faviconUrl: '',
    });
    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);
    await changeSettings({ language: 'zh-CN', aiFeatures: { autoClassify: 'manual' } });

    const { document, container } = setupDom('zh-CN');
    const tabsCreate = vi.fn().mockResolvedValue({});
    let classifyCall = 0;
    const sendMessage = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.type === 'DOTMARK_AI_CLASSIFY_ITEM') {
        classifyCall += 1;
        return { ok: false, error: classifyCall === 1 ? 'AI_QUOTA_EXCEEDED' : 'AI_CONTEXT_TOO_LONG' };
      }
      return { ok: false, error: 'NO_WEB_PAGE' };
    });
    const tab = { id: 12, windowId: 1, url: saved.url, title: saved.title, active: true } as chrome.tabs.Tab;

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'dotmark-test',
        getURL: (path: string) => `chrome-extension://dotmark-test/${path}`,
        sendMessage,
        onMessage: noopEvent(),
      },
      tabs: {
        query: vi.fn().mockResolvedValue([tab]),
        create: tabsCreate,
        onActivated: noopEvent(),
        onRemoved: noopEvent(),
        onDetached: noopEvent(),
        onAttached: noopEvent(),
        onUpdated: noopEvent(),
      },
      permissions: { contains: vi.fn().mockResolvedValue(false), onAdded: noopEvent(), onRemoved: noopEvent() },
      storage: { session: { get: vi.fn().mockResolvedValue({}), set: vi.fn().mockResolvedValue(undefined), remove: vi.fn().mockResolvedValue(undefined) }, onChanged: noopEvent() },
    });

    const root = createRoot(container);
    try {
      await act(async () => { root.render(createElement(Collection)); });
      await flushUi();

      const classifyBtn = document.querySelector<HTMLButtonElement>('.popup-classify')!;
      await act(async () => { classifyBtn.click(); });
      await flushUi();

      expect(document.querySelector('.popup-feedback')?.textContent).toContain(messages['zh-CN'].aiErrorQuotaExceeded);
      const checkBtn = document.querySelector<HTMLButtonElement>('[data-testid="ai-error-check-api-btn"]')!;
      expect(checkBtn).not.toBeNull();
      expect(checkBtn.textContent).toBe(messages['zh-CN'].aiCheckApi);
      await act(async () => { checkBtn.click(); });
      expect(tabsCreate).toHaveBeenCalledWith({ url: 'chrome-extension://dotmark-test/options.html#ai' });

      // Context too long maps to its own specific localized message.
      await act(async () => { classifyBtn.click(); });
      await flushUi();
      expect(document.querySelector('.popup-feedback')?.textContent).toContain(messages['zh-CN'].aiErrorContextTooLong);
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('shows specific actionable error + Check API button in AiOrganizeModal and BoardDialogs', async () => {
    const { item, note } = await savePageWithNote({
      url: 'https://example.com/board-ai-err', title: 'Board AI Err', summary: '',
      siteName: 'example.com', coverUrl: '', faviconUrl: '',
    }, { handwrittenMd: '', displayMode: 'text' });
    const aiCfg = { provider: 'openai' as const, apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' };
    await saveAiSecret(aiCfg);
    await recordAiHealthSuccess(aiCfg);
    await changeSettings({ language: 'en', aiFeatures: { noteGen: true, summary: true } });

    const { document, container } = setupDom('en');
    const tabsCreate = vi.fn().mockResolvedValue({});
    const sendMessage = vi.fn().mockResolvedValue({ ok: false, error: 'AI_QUOTA_EXCEEDED' });
    vi.stubGlobal('chrome', {
      runtime: {
        id: 'dotmark-test',
        getURL: (path: string) => `chrome-extension://dotmark-test/${path}`,
        sendMessage,
        onMessage: noopEvent(),
      },
      tabs: { create: tabsCreate },
    });

    const root = createRoot(container);
    try {
      // 1. AiOrganizeModal error state with actionable errorCode shows detail and Check API button.
      await act(async () => root.render(createElement(AiOrganizeModal, {
        state: {
          status: 'error',
          mode: 'board',
          message: boardMessages.en.aiOrganizeFailed,
          detail: boardMessages.en.aiErrorContextTooLong,
          errorCode: 'AI_CONTEXT_TOO_LONG',
        },
        messages: boardMessages.en,
        onClose: vi.fn(),
      })));
      expect(document.querySelector('[data-testid="ai-organize-error-detail"]')?.textContent).toBe(boardMessages.en.aiErrorContextTooLong);
      const modalCheckBtn = document.querySelector<HTMLButtonElement>('[data-testid="ai-error-check-api-btn"]')!;
      expect(modalCheckBtn.textContent).toBe('API settings');
      await act(async () => { modalCheckBtn.click(); });
      expect(tabsCreate).toHaveBeenCalledWith({ url: 'chrome-extension://dotmark-test/options.html#ai' });

      // 2. BoardDialogs surfaces actionable quota error toast with Check API button when AI note generation fails.
      tabsCreate.mockClear();
      const directory = {
        directoryMenu: undefined, directoryEdit: undefined,
        showMenu: vi.fn(), closeMenu: vi.fn(), chooseAction: vi.fn(), openAction: vi.fn(), closeDialog: vi.fn(), saveChange: vi.fn(),
      } as unknown as ReturnType<typeof useBoardDirectoryMenu>;

      await act(async () => root.render(createElement(BoardDialogs, {
        view: 'boards', locale: 'en', messages: boardMessages.en, busy: false,
        projects: [], boardGroups: [], directory, creating: false, creatingGroup: false,
        noteItem: item, note, aiNoteEnabled: true,
        run: vi.fn().mockResolvedValue(true),
        onSetFeedback: vi.fn(), onRestoreItems: vi.fn(), onRestoreArchived: vi.fn(), onRestoreBookmarks: vi.fn(),
        onCloseCreate: vi.fn(), onCloseCreateGroup: vi.fn(), onSelectBookmarkFolder: vi.fn(), onSelectProject: vi.fn(),
        onCloseEditItem: vi.fn(), onCloseEditBookmark: vi.fn(), onCloseConfirmation: vi.fn(),
        onAfterTrashItems: vi.fn(), onAfterPurge: vi.fn(), onCloseRestoreTarget: vi.fn(), onCloseNote: vi.fn(), onOpenUrl: vi.fn(),
      })));
      await flushUi();

      await act(async () => { document.querySelector<HTMLButtonElement>('[data-testid="board-note-ai-gen-btn"]')!.click(); });
      await flushUi();

      const alert = document.querySelector('[data-testid="board-ai-error-alert"]')!;
      expect(alert).not.toBeNull();
      expect(alert.textContent).toContain(boardMessages.en.aiErrorQuotaExceeded);
      await act(async () => { alert.querySelector<HTMLButtonElement>('[data-testid="ai-error-check-api-btn"]')!.click(); });
      expect(tabsCreate).toHaveBeenCalledWith({ url: 'chrome-extension://dotmark-test/options.html#ai' });
    } finally {
      await act(async () => { root.unmount(); });
    }
  });
});
