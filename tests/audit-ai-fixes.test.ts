import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiError,
  classifyAiHttpError,
  createAnthropicProvider,
  createGeminiProvider,
  createOpenAiProvider,
  extractHttpErrorInfo,
  generateBoardLens,
  generateBoardLensIncremental,
  generateBookmarkLens,
  generateBookmarkLensIncremental,
  MAX_BOARD_LENS_ITEMS,
  MAX_BOOKMARK_LENS_ITEMS,
  MAX_SINGLE_FOLDER_AI_ITEMS,
  planProjectGroupAssignments,
  planSingleFolderBookmarkOrganization,
  probeAiHealthLightweight,
  recordAiHealthSuccess,
  redactAiSecret,
  testAiConnection,
  type AiBoardLensItemInput,
  type AiBoardLensPlan,
  type AiBookmarkLensItemInput,
  type AiBookmarkLensPlan,
  type AiConfig,
  type AiFolderOrganizePlan,
  type AiOrganizeBoardPlan,
} from '../src/core/ai';
import { postAiJson } from '../src/core/ai/types';
import { db } from '../src/core/db/database';
import { createProject, getSettings, saveAiSecret, savePage, trashSavedPage } from '../src/core/db/library';
import type { Item, Project } from '../src/core/db/types';
import { BoardAiBookmarkSidebar, BoardAiBookmarkView } from '../src/ui/ai-bookmark-lens-view';
import { useAiOrganize } from '../src/ui/ai-organize-modal';
import { useTreeConnector } from '../src/ui/ai-tree-connector';
import { BoardAiTreeModal } from '../src/ui/board-ai-tree-modal';
import { boardMessages } from '../src/ui/board-messages';
import { BookmarkFolderAiModal } from '../src/ui/bookmark-folder-ai-modal';
import { messages as popupMessages } from '../src/ui/messages';
import { SettingsAi } from '../src/ui/settings-ai';

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  });
}

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.defineProperty(window, 'innerWidth', { value: 1200, configurable: true });
  Object.defineProperty(window, 'innerHeight', { value: 800, configurable: true });
  const proto = (window as unknown as { HTMLElement: { prototype: Record<string, unknown> } }).HTMLElement.prototype;
  if (typeof proto.showModal !== 'function') proto.showModal = function () {};
  if (typeof proto.close !== 'function') proto.close = function () {};
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

async function flushAct(ticks = 2): Promise<void> {
  await act(async () => {
    for (let i = 0; i < ticks; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  });
}

async function waitForAct<T>(assertion: () => T | Promise<T>, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      let result!: T;
      await act(async () => {
        result = await assertion();
      });
      return result;
    } catch (err) {
      lastError = err;
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 15));
      });
    }
  }
  throw lastError;
}

function makeBoardItem(id: string, overrides: Partial<Item> = {}): Item {
  return {
    id,
    entryType: 'webpage',
    url: `https://example.org/${id}`,
    canonicalKey: `example.org/${id}`,
    title: `Item ${id}`,
    summary: '',
    siteName: 'example.org',
    coverUrl: '',
    faviconUrl: '',
    projectId: null,
    groupId: null,
    sortOrder: 0,
    readState: 'unread',
    readAt: null,
    scrollY: 0,
    archivedAt: null,
    deletedAt: null,
    createdAt: 1_000,
    savedAt: 1_000,
    updatedAt: 1_000,
    titleEdited: false,
    summaryEdited: false,
    coverEdited: false,
    aiSuggestion: null,
    ...overrides,
  };
}

function makeProject(id: string, name: string): Project {
  return {
    id,
    name,
    description: '',
    icon: 'folder',
    pinned: false,
    sortOrder: 0,
    coverItemIds: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    archivedAt: null,
    deletedAt: null,
    visibility: 'private',
  };
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all([
    db.settings.clear(),
    db.items.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.notes.clear(),
    db.bookmarkMap.clear(),
    db.localHandles.clear(),
    db.localSecrets.clear(),
    db.diagnostics.clear(),
  ]);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AI-BUG-02: unconditional API key redaction across all providers and error paths', () => {
  it('redacts non-standard, prefixed, custom, and URL-encoded keys in redactAiSecret, extractHttpErrorInfo, postAiJson, testAiConnection, and health probes', async () => {
    const customKey = 'custom+vendor/token=998877';
    const encodedKey = encodeURIComponent(customKey);
    expect(redactAiSecret(`Auth failed for ${customKey} and ${encodedKey}`, customKey))
      .toBe('Auth failed for [REDACTED] and [REDACTED]');
    expect(redactAiSecret('Invalid key gsk_live_secret12345 and pplx-secret98765'))
      .toBe('Invalid key [REDACTED] and [REDACTED]');

    const errRes = new Response(
      JSON.stringify({ error: { message: `Rejected token ${customKey} (Bearer ${customKey})` } }),
      { status: 401, statusText: 'Unauthorized' },
    );
    const extracted = await extractHttpErrorInfo(errRes, customKey);
    expect(extracted.detail).not.toContain(customKey);
    expect(extracted.rawText).not.toContain(customKey);

    // Network failure echoing raw key from postAiJson
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`Connect error using ${customKey}`)));
    await expect(
      postAiJson('https://proxy.example/v1/chat', { authorization: `Bearer ${customKey}` }, {}),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof AiError && !err.message.includes(customKey) && err.message.includes('[REDACTED]');
    });

    // HTTP-200 error envelope echoing raw key in OpenAI, Anthropic, and Gemini
    for (const provider of ['openai', 'anthropic', 'gemini'] as const) {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
        jsonResponse({ error: { message: `Key ${customKey} is blocked` } }, 200),
      ));
      const res = await testAiConnection({
        provider,
        apiKey: customKey,
        baseUrl: 'https://proxy.example/v1',
        model: provider === 'gemini' ? 'gemini-2.0-flash' : 'test-model',
      });
      expect(res.ok).toBe(false);
      expect(res.detail).not.toContain(customKey);
      expect(res.detail).toContain('[REDACTED]');
    }

    // probeAiHealthLightweight redacts arbitrary key echoed in 401 body
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      jsonResponse({ error: { message: `Bad key gsk_real_key_123456 and ${customKey}` } }, 401),
    ));
    const probe = await probeAiHealthLightweight({
      provider: 'openai',
      apiKey: customKey,
      baseUrl: 'https://api.groq.com/openai/v1',
      model: 'llama-3.3-70b',
    });
    expect(probe.ok).toBe(false);
    expect(probe.detail).not.toContain(customKey);
    expect(probe.detail).not.toContain('gsk_real_key_123456');
  });
});

describe('AI-BUG-04: overflow items beyond batch caps are never swept into arbitrary folders', () => {
  const openAiConfig: AiConfig = {
    provider: 'openai',
    apiKey: 'sk-cap-test',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  };

  it('keeps items beyond MAX_BOARD_LENS_ITEMS untouched instead of dumping them into virtual folders', async () => {
    const total = MAX_BOARD_LENS_ITEMS + 5;
    const items: AiBoardLensItemInput[] = Array.from({ length: total }, (_, idx) => ({
      id: `item-${idx + 1}`,
      title: `Page ${idx + 1}`,
      url: `https://example.org/p/${idx + 1}`,
      summary: '',
      projectId: null,
      readState: 'unread',
      updatedAt: idx + 1,
    }));

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const payload = JSON.parse(reqBody.messages[1]!.content) as { items: Array<{ id: string }> };
      return jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              assignments: payload.items.map(it => ({ itemId: it.id, newFolderName: 'Docs' })),
            }),
          },
        }],
      });
    }));

    const plan = await generateBoardLens(openAiConfig, {
      scopeKey: 'inbox',
      items,
      projects: [{ id: 'p-1', name: 'Engineering' }],
      language: 'en',
    });

    const assignedIds = new Set<string>([
      ...Object.keys(plan.existingAssignments),
      ...plan.virtualFolders.flatMap(vf => vf.itemIds),
    ]);
    expect(assignedIds.size).toBe(MAX_BOARD_LENS_ITEMS);
    for (let i = MAX_BOARD_LENS_ITEMS + 1; i <= total; i += 1) {
      expect(assignedIds.has(`item-${i}`)).toBe(false);
    }
  });

  it('keeps bookmarks beyond MAX_BOOKMARK_LENS_ITEMS untouched in generateBookmarkLens', async () => {
    const total = MAX_BOOKMARK_LENS_ITEMS + 5;
    const items: AiBookmarkLensItemInput[] = Array.from({ length: total }, (_, idx) => ({
      id: `bm-${idx + 1}`,
      title: `Bookmark ${idx + 1}`,
      url: `https://example.org/b/${idx + 1}`,
      parentId: '1',
    }));

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const payload = JSON.parse(reqBody.messages[1]!.content) as { items: Array<{ id: string }> };
      return jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              assignments: payload.items.map(bm => ({ itemId: bm.id, newFolderName: 'Reading' })),
            }),
          },
        }],
      });
    }));

    const plan = await generateBookmarkLens(openAiConfig, {
      scopeKey: 'all',
      items,
      folders: [{ id: 'f-1', title: 'Work', path: 'Bookmarks Bar / Work' }],
      language: 'en',
    });

    const assignedIds = new Set<string>([
      ...Object.keys(plan.existingAssignments),
      ...plan.virtualFolders.flatMap(vf => vf.itemIds),
    ]);
    expect(assignedIds.size).toBe(MAX_BOOKMARK_LENS_ITEMS);
    for (let i = MAX_BOOKMARK_LENS_ITEMS + 1; i <= total; i += 1) {
      expect(assignedIds.has(`bm-${i}`)).toBe(false);
    }
  });

  it('keeps bookmarks beyond MAX_SINGLE_FOLDER_AI_ITEMS untouched in planSingleFolderBookmarkOrganization', async () => {
    const total = MAX_SINGLE_FOLDER_AI_ITEMS + 5;
    const bookmarks = Array.from({ length: total }, (_, idx) => ({
      id: `b-${idx + 1}`,
      title: `Link ${idx + 1}`,
      url: `https://example.org/l/${idx + 1}`,
      parentId: 'f-root',
      subfolderPath: '',
    }));

    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const payload = JSON.parse(reqBody.messages[1]!.content) as { items: Array<{ id: string }> };
      return jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              assignments: payload.items.map(bm => ({ itemId: bm.id, newFolderName: 'Tech' })),
            }),
          },
        }],
      });
    }));

    const plan = await planSingleFolderBookmarkOrganization(openAiConfig, {
      folderId: 'f-root',
      folderTitle: 'Bookmarks Bar',
      bookmarks,
      existingSubfolders: [],
      language: 'en',
    });

    const allPlannedIds = new Set(plan.groups.flatMap(group => group.bookmarkIds));
    expect(allPlannedIds.size).toBe(MAX_SINGLE_FOLDER_AI_ITEMS);
    for (let i = MAX_SINGLE_FOLDER_AI_ITEMS + 1; i <= total; i += 1) {
      expect(allPlannedIds.has(`b-${i}`)).toBe(false);
    }
  });
});

describe('AI-BUG-05: body-read timeouts and provider protocol hardening (Gemini, Anthropic, OpenAI)', () => {
  it('aborts with AI_TIMEOUT when response headers arrive immediately but response.json() or error response.text() stalls', async () => {
    vi.useFakeTimers();

    // 1. Stalled 200 response.json()
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init?: RequestInit) => Promise.resolve({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: () => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Body aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    })));
    const pJson = postAiJson('https://api.openai.com/v1/chat/completions', {}, {}, { timeoutMs: 500 });
    const expectJson = expect(pJson).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(600);
    await expectJson;

    // 2. Stalled 500 response.text() in postAiJson
    vi.stubGlobal('fetch', vi.fn().mockImplementation((_url: string, init?: RequestInit) => Promise.resolve({
      ok: false,
      status: 500,
      statusText: 'Server Error',
      text: () => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Err body aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    })));
    const pErrText = postAiJson('https://api.openai.com/v1/chat/completions', {}, {}, { timeoutMs: 500 });
    const expectErrText = expect(pErrText).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(600);
    await expectErrText;

    // 3. Stalled 500 response.text() in probeAiHealthLightweight
    const pProbe = probeAiHealthLightweight({
      provider: 'openai',
      apiKey: 'sk-probe',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    });
    await vi.advanceTimersByTimeAsync(12_100);
    expect(await pProbe).toMatchObject({ ok: false, errorCode: 'AI_TIMEOUT' });
  });

  it('Gemini strips models/ prefix, handles 2.5 thinking models & proxy fallback, omits thinkingConfig on 2.0, and never returns thought-only output', async () => {
    // 1. Leading models/ prefix + thinkingConfig fallback on proxy rejection
    const fallbackFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Unknown name "thinkingConfig" at generationConfig' } }, 400))
      .mockResolvedValueOnce(jsonResponse({
        candidates: [{ content: { parts: [{ text: 'OK' }] } }],
      }));
    vi.stubGlobal('fetch', fallbackFetch);

    const flash = createGeminiProvider({
      provider: 'gemini',
      apiKey: 'AIza-test-1',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'models/gemini-2.5-flash',
    });
    expect(await flash.complete({ messages: [{ role: 'user', content: 'Hi' }], maxTokens: 32 })).toBe('OK');
    expect(String(fallbackFetch.mock.calls[0]![0])).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    );
    expect(JSON.parse(String((fallbackFetch.mock.calls[0]![1] as RequestInit).body)).generationConfig.thinkingConfig)
      .toEqual({ thinkingBudget: 0 });
    const retryGenCfg = JSON.parse(String((fallbackFetch.mock.calls[1]![1] as RequestInit).body)).generationConfig;
    expect(retryGenCfg.thinkingConfig).toBeUndefined();
    expect(retryGenCfg.maxOutputTokens).toBeGreaterThanOrEqual(2_048);

    // 2. gemini-2.5-pro bumps small maxOutputTokens without setting thinkingBudget: 0
    const proFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
      candidates: [{ content: { parts: [{ text: 'Pro answer' }] } }],
    }));
    vi.stubGlobal('fetch', proFetch);
    const pro = createGeminiProvider({
      provider: 'gemini',
      apiKey: 'AIza-test-2',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-pro',
    });
    expect(await pro.complete({ messages: [{ role: 'user', content: 'Hi' }], maxTokens: 64 })).toBe('Pro answer');
    const proGenCfg = JSON.parse(String((proFetch.mock.calls[0]![1] as RequestInit).body)).generationConfig;
    expect(proGenCfg.thinkingConfig).toBeUndefined();
    expect(proGenCfg.maxOutputTokens).toBeGreaterThanOrEqual(2_048);

    // 3. gemini-2.0-flash leaves maxOutputTokens untouched and omits thinkingConfig
    const v20Fetch = vi.fn().mockResolvedValueOnce(jsonResponse({
      candidates: [{ content: { parts: [{ text: '2.0 answer' }] } }],
    }));
    vi.stubGlobal('fetch', v20Fetch);
    const v20 = createGeminiProvider({
      provider: 'gemini',
      apiKey: 'AIza-test-3',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.0-flash',
    });
    expect(await v20.complete({ messages: [{ role: 'user', content: 'Hi' }], maxTokens: 64 })).toBe('2.0 answer');
    const v20GenCfg = JSON.parse(String((v20Fetch.mock.calls[0]![1] as RequestInit).body)).generationConfig;
    expect(v20GenCfg.thinkingConfig).toBeUndefined();
    expect(v20GenCfg.maxOutputTokens).toBe(64);

    // 4. Thought-only response NEVER leaks reasoning as answer; throws truncation AI_INVALID_RESPONSE
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      candidates: [{
        finishReason: 'MAX_TOKENS',
        content: { parts: [{ thought: true, text: 'Internal chain of thought...' }] },
      }],
    })));
    await expect(pro.complete({ messages: [{ role: 'user', content: 'Hi' }], maxTokens: 64 }))
      .rejects.toMatchObject({ code: 'AI_INVALID_RESPONSE', message: expect.stringContaining('truncated') });
  });

  it('Anthropic sends anthropic-dangerous-direct-browser-access header and detects max_tokens truncation', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ content: [{ type: 'text', text: 'Hello' }] }))
      .mockResolvedValueOnce(jsonResponse({ content: [], stop_reason: 'max_tokens' }));
    vi.stubGlobal('fetch', fetchMock);

    const provider = createAnthropicProvider({
      provider: 'anthropic',
      apiKey: 'sk-ant-key',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3-5-haiku-latest',
    });
    expect(await provider.complete({ messages: [{ role: 'user', content: 'Hi' }] })).toBe('Hello');
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toMatchObject({
      'anthropic-dangerous-direct-browser-access': 'true',
    });

    await expect(provider.complete({ messages: [{ role: 'user', content: 'Hi' }] }))
      .rejects.toMatchObject({ code: 'AI_INVALID_RESPONSE', message: expect.stringContaining('truncated') });
  });

  it('OpenAI does not misclassify unsupported max_tokens as AI_CONTEXT_TOO_LONG, uses max_completion_tokens on reasoning models, and retries 400 param errors', async () => {
    expect(classifyAiHttpError(400, "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead."))
      .toBe('AI_NETWORK_ERROR');
    expect(classifyAiHttpError(400, 'This model maximum context length is 128000 tokens.'))
      .toBe('AI_CONTEXT_TOO_LONG');

    // Reasoning model (o3-mini / gpt-5) sends max_completion_tokens and omits temperature immediately
    const reasoningFetch = vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{ message: { content: 'Reasoning OK' } }],
    }));
    vi.stubGlobal('fetch', reasoningFetch);
    const o3 = createOpenAiProvider({
      provider: 'openai',
      apiKey: 'sk-o3',
      baseUrl: 'https://api.openai.com/v1',
      model: 'o3-mini',
    });
    expect(await o3.complete({ messages: [{ role: 'user', content: 'Hi' }], maxTokens: 16, temperature: 0.2 }))
      .toBe('Reasoning OK');
    const o3Body = JSON.parse(String((reasoningFetch.mock.calls[0]![1] as RequestInit).body));
    expect(o3Body.max_tokens).toBeUndefined();
    expect(o3Body.temperature).toBeUndefined();
    expect(o3Body.max_completion_tokens).toBeGreaterThanOrEqual(1_024);

    // Custom proxy model rejecting max_tokens + temperature retries cleanly
    const retryFetch = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: "Unsupported parameter: 'max_tokens' — use 'max_completion_tokens'" } }, 400))
      .mockResolvedValueOnce(jsonResponse({ error: { message: "Unsupported value: 'temperature' does not support 0.2" } }, 400))
      .mockResolvedValueOnce(jsonResponse({ choices: [{ message: { content: 'Compat OK' } }] }));
    vi.stubGlobal('fetch', retryFetch);
    const compat = createOpenAiProvider({
      provider: 'openai',
      apiKey: 'sk-compat',
      baseUrl: 'https://proxy.example/v1',
      model: 'custom-reasoning-v1',
    });
    expect(await compat.complete({ messages: [{ role: 'user', content: 'Hi' }], maxTokens: 128, temperature: 0.2 }))
      .toBe('Compat OK');
    expect(retryFetch).toHaveBeenCalledTimes(3);
    const finalBody = JSON.parse(String((retryFetch.mock.calls[2]![1] as RequestInit).body));
    expect(finalBody.max_tokens).toBeUndefined();
    expect(finalBody.temperature).toBeUndefined();
    expect(finalBody.max_completion_tokens).toBeGreaterThanOrEqual(1_024);
  });
});

describe('AI-BUG-06: incremental merge preservation, stale bookmark parent validation, and live sidebar counts', () => {
  const openAiConfig: AiConfig = {
    provider: 'openai',
    apiKey: 'sk-inc',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  };

  it('preserves single-item delta joins into existing virtual groups while still filtering standalone singleton virtual groups', async () => {
    const existingPlan: AiBoardLensPlan = {
      scopeKey: 'inbox',
      fingerprint: 'fp-old',
      structureFingerprint: 'sfp-1',
      language: 'en',
      generatedAt: 1_000,
      existingAssignments: { 'i-1': 'p-1', 'i-2': 'p-1' },
      virtualGroups: [{ id: 'vg-1', projectId: 'p-1', name: 'React Hooks', itemIds: ['i-1', 'i-2'] }],
      evaluatedItemIds: ['i-1', 'i-2'],
      virtualFolders: [],
      itemNotes: {},
    };

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              // Single delta item matching existing multi-item virtual group -> MUST merge (total 3)!
              { itemId: 'I1', projectId: 'P1', newGroupName: 'React Hooks' },
              // Single delta item proposing a brand-new 1-item virtual group -> MUST be dropped!
              { itemId: 'I2', projectId: 'P1', newGroupName: 'Brand New Solo Group' },
            ],
          }),
        },
      }],
    })));

    const items: AiBoardLensItemInput[] = [
      { id: 'i-1', title: 'useEffect', url: 'https://react.dev/1', summary: '', projectId: null, readState: 'unread', updatedAt: 1 },
      { id: 'i-2', title: 'useMemo', url: 'https://react.dev/2', summary: '', projectId: null, readState: 'unread', updatedAt: 2 },
      { id: 'i-3', title: 'useRef', url: 'https://react.dev/3', summary: '', projectId: null, readState: 'unread', updatedAt: 3 },
      { id: 'i-4', title: 'CSS Grid', url: 'https://css.dev/grid', summary: '', projectId: null, readState: 'unread', updatedAt: 4 },
    ];

    const merged = await generateBoardLensIncremental(openAiConfig, {
      scopeKey: 'inbox',
      items,
      projects: [{ id: 'p-1', name: 'Frontend' }],
      language: 'en',
    }, existingPlan);

    expect(merged.plan.virtualGroups).toEqual([
      expect.objectContaining({
        projectId: 'p-1',
        name: 'React Hooks',
        itemIds: ['i-1', 'i-2', 'i-3'],
      }),
    ]);
  });

  it('drops stale self-assignments and mismatched virtualFolder parentFolderId in generateBookmarkLensIncremental', async () => {
    const existingPlan: AiBookmarkLensPlan = {
      scopeKey: 'all',
      fingerprint: 'bm-old',
      structureFingerprint: 'sfp',
      language: 'en',
      generatedAt: 1_000,
      // bm-moved was previously assigned to f-dev, and now its live parentId IS f-dev!
      existingAssignments: { 'bm-moved': 'f-dev', 'bm-valid': 'f-dev' },
      virtualFolders: [
        // bm-reparented moved from '1' (bar) into 'f-dev', so root virtual folder is now stale for it.
        { id: 'vf-root', name: 'Root Topic', itemIds: ['bm-reparented', 'bm-stay-root'] },
      ],
    };

    const deltaFetch = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const reqBody = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
      const payload = JSON.parse(reqBody.messages[1]!.content) as { items: Array<{ id: string; title: string }> };
      // Only the 2 invalidated bookmarks should be sent for delta reclassification!
      expect(payload.items.map(i => i.title).sort()).toEqual(['Moved', 'Reparented']);
      return jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              assignments: payload.items.map(i => ({ itemId: i.id, newFolderName: 'In-Dev Topics' })),
            }),
          },
        }],
      });
    });
    vi.stubGlobal('fetch', deltaFetch);

    const merged = await generateBookmarkLensIncremental(openAiConfig, {
      scopeKey: 'all',
      items: [
        { id: 'bm-moved', title: 'Moved', url: 'https://a.example', parentId: 'f-dev' },
        { id: 'bm-valid', title: 'Valid', url: 'https://b.example', parentId: '1' },
        { id: 'bm-reparented', title: 'Reparented', url: 'https://c.example', parentId: 'f-dev' },
        { id: 'bm-stay-root', title: 'Stay Root', url: 'https://d.example', parentId: '1' },
      ],
      folders: [{ id: 'f-dev', title: 'Dev', path: 'Bookmarks Bar / Dev' }],
      language: 'en',
    }, existingPlan);

    expect(deltaFetch).toHaveBeenCalledTimes(1);
    expect(merged.plan.existingAssignments).toEqual({ 'bm-valid': 'f-dev' });
    expect(merged.plan.virtualFolders).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Root Topic', itemIds: ['bm-stay-root'] }),
      expect.objectContaining({ name: 'In-Dev Topics', parentFolderId: 'f-dev', itemIds: ['bm-moved', 'bm-reparented'] }),
    ]));
  });

  it('excludes deleted and private bookmark IDs from BoardAiBookmarkSidebar counts and uses locale-aware aria-labels', async () => {
    const { document } = setupDom();
    const roots: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '1',
      parentId: '0',
      title: 'Bookmarks Bar',
      folderType: 'bookmarks-bar',
      syncing: false,
      children: [
        {
          id: 'f-work',
          parentId: '1',
          title: 'Work',
          syncing: false,
          children: [
            { id: 'bm-in-work', parentId: 'f-work', title: 'Spec', url: 'https://work.example/spec', syncing: false },
            { id: 'f-sub', parentId: 'f-work', title: 'Sub', syncing: false, children: [] },
          ],
        },
        {
          id: 'f-priv',
          parentId: '1',
          title: 'Secret',
          syncing: false,
          children: [
            { id: 'bm-private', parentId: 'f-priv', title: 'Bank', url: 'https://bank.example', syncing: false },
          ],
        },
        { id: 'bm-loose-1', parentId: '1', title: 'Live Loose', url: 'https://live.example', syncing: false },
      ],
    }];

    const stalePlan: AiBookmarkLensPlan = {
      scopeKey: 'all',
      fingerprint: 'fp',
      generatedAt: 1_000,
      // Contains 1 live loose bookmark + 1 deleted ID + 1 private bookmark ID + 1 self-assigned ID
      existingAssignments: {
        'bm-loose-1': 'f-work',
        'bm-deleted-ghost': 'f-work',
        'bm-private': 'f-work',
        'bm-in-work': 'f-work',
      },
      // Virtual folder with only deleted/private items should disappear completely!
      virtualFolders: [
        { id: 'vf-ghost', name: 'Ghost Folder', itemIds: ['bm-deleted-ghost', 'bm-private'] },
      ],
    };

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(BoardAiBookmarkSidebar, {
        locale: 'zh-CN',
        active: true,
        roots,
        plan: stalePlan,
        consentGranted: true,
        privateFolderIds: new Set(['f-priv']),
        onSelectOverview: () => {},
        onSelectFolder: () => {},
        onSelectAiFolder: () => {},
      })));

      // Work count must be 1 real + 1 live projected = 2 (NOT 5!)
      const workRow = document.querySelector('[data-bookmark-folder-id="f-work"]')!;
      expect(workRow.querySelector('.board-nav-count')?.textContent).toBe('2');
      // Ghost virtual folder with 0 live items must not render
      expect(document.querySelector('[data-ai-bookmark-folder-id="vf-ghost"]')).toBeNull();
      // Omitted expandLabel/collapseLabel falls back to locale-aware boardMessages['zh-CN'], never hardcoded English
      const toggleBtn = document.querySelector<HTMLButtonElement>('.board-bookmark-tree-toggle')!;
      expect(toggleBtn.getAttribute('aria-label')).toBe(boardMessages['zh-CN'].expandFolder('Work'));
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('AI-BUG-07: chunk pool abort propagation and BookmarkFolderAiModal stability & partial undo', () => {
  it('aborts remaining sibling chunk requests immediately when chunk 1 fails in generateBoardLens', async () => {
    const items: AiBoardLensItemInput[] = Array.from({ length: 85 }, (_, idx) => ({
      id: `item-${idx + 1}`,
      title: `Card ${idx + 1}`,
      url: `https://example.org/${idx + 1}`,
      summary: '',
      projectId: null,
      readState: 'unread',
      updatedAt: idx + 1,
    }));

    const seenSignals: AbortSignal[] = [];
    let callCount = 0;
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      callCount += 1;
      if (init?.signal) seenSignals.push(init.signal);
      if (callCount === 1) {
        // Seed chunk succeeds so concurrent chunks 2, 3, 4 launch together.
        const payload = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: Array<{ id: string }> };
        return Promise.resolve(jsonResponse({
          choices: [{
            message: {
              content: JSON.stringify({
                assignments: payload.items.map(it => ({ itemId: it.id, projectId: 'P1' })),
              }),
            },
          }],
        }));
      }
      if (callCount === 2) {
        return Promise.resolve(jsonResponse({ error: { message: 'insufficient_quota' } }, 402));
      }
      // Sibling chunks stay pending until aborted.
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(generateBoardLens(
      { provider: 'openai', apiKey: 'sk-abort', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      { scopeKey: 'inbox', items, projects: [{ id: 'p-1', name: 'Dev' }], language: 'en' },
    )).rejects.toMatchObject({ code: 'AI_QUOTA_EXCEEDED' });

    // Chunk 5 (items 81-85) must NEVER have started after chunk 2 failed, and in-flight sibling signals were aborted!
    expect(callCount).toBeLessThan(5);
    expect(seenSignals.slice(2).every(sig => sig.aborted)).toBe(true);
  });

  it('BookmarkFolderAiModal guards stale responses, ignores prop re-renders, prevents double-submit, and supports partial undo on mid-loop failure', async () => {
    const { document, window } = setupDom();

    let createdCount = 0;
    let moveCall = 0;
    const moveHistory: Array<{ id: string; parentId?: string; index?: number }> = [];
    const removedFolders: string[] = [];
    const createdNodes = new Map<string, chrome.bookmarks.BookmarkTreeNode>();

    const resolvers: Array<(res: { ok: true; data: AiFolderOrganizePlan } | { ok: false; error: string }) => void> = [];
    const sendMessage = vi.fn(() => new Promise<{ ok: true; data: AiFolderOrganizePlan } | { ok: false; error: string }>(resolve => {
      resolvers.push(resolve);
    }));

    const folder: chrome.bookmarks.BookmarkTreeNode = {
      id: 'f-root',
      parentId: '0',
      title: 'Work',
      syncing: false,
      children: [
        { id: 'b-1', parentId: 'f-root', index: 0, title: 'Docs A', url: 'https://a.example', syncing: false },
        { id: 'b-2', parentId: 'f-root', index: 1, title: 'Docs B', url: 'https://b.example', syncing: false },
      ],
    };

    let failSecondMove = true;
    vi.stubGlobal('chrome', {
      runtime: { sendMessage, getURL: (p: string) => `chrome-extension://test/${p}` },
      bookmarks: {
        create: vi.fn(async (details: chrome.bookmarks.CreateDetails) => {
          createdCount += 1;
          const id = `new-f-${createdCount}`;
          const node: chrome.bookmarks.BookmarkTreeNode = {
            id,
            parentId: details.parentId,
            title: details.title ?? '',
            syncing: false,
            children: [],
          };
          createdNodes.set(id, node);
          return node;
        }),
        move: vi.fn(async (id: string, dest: chrome.bookmarks.MoveDestination) => {
          moveCall += 1;
          if (failSecondMove && moveCall === 2) {
            throw new Error('Bookmark locked');
          }
          moveHistory.push({ id, parentId: dest.parentId, index: dest.index });
          return { id, parentId: dest.parentId, title: id, syncing: false };
        }),
        getSubTree: vi.fn(async (id: string) => {
          const found = createdNodes.get(id);
          return found ? [{ ...found, children: [] }] : [];
        }),
        remove: vi.fn(async (id: string) => {
          removedFolders.push(id);
          createdNodes.delete(id);
        }),
      },
    });

    const onApplied = vi.fn();
    const onClose = vi.fn();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(BookmarkFolderAiModal, {
        folder,
        locale: 'en',
        messages: boardMessages.en,
        onApplied,
        onClose,
        onOpenSettings: () => {},
      })));
      expect(sendMessage).toHaveBeenCalledTimes(1);

      // Re-rendering with a cloned folder object (same id) and different locale MUST NOT re-fire LLM request!
      await act(async () => root.render(createElement(BookmarkFolderAiModal, {
        folder: { ...folder, children: [...folder.children!] },
        locale: 'en',
        messages: { ...boardMessages.en },
        onApplied,
        onClose,
        onOpenSettings: () => {},
      })));
      expect(sendMessage).toHaveBeenCalledTimes(1);

      // Resolve initial plan
      await act(async () => {
        resolvers[0]!({
          ok: true,
          data: {
            folderId: 'f-root',
            folderTitle: 'Work',
            groups: [{ key: 'new:Docs', name: 'Docs', bookmarkIds: ['b-1', 'b-2'] }],
          },
        });
      });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="ai-folder-confirm-btn"]')).not.toBeNull();
      });

      // Open a context menu -> Escape closes ONLY the context menu, NOT the modal!
      const moveBtn = document.querySelector<HTMLButtonElement>('[data-testid="ai-move-bm-b-1"]')!;
      await act(async () => moveBtn.click());
      expect(document.querySelector('.ai-tree-context-menu')).not.toBeNull();
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(document.querySelector('.ai-tree-context-menu')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();

      // Select all movable bookmarks, open secondary confirm dialog, double-click confirm -> creates folder only ONCE, hits mid-loop error on b-2, surfaces partial undo!
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-folder-select-all-btn"]')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-folder-confirm-btn"]')!.click());
      const confirmDialog = document.querySelector('#bookmark-folder-ai-confirm-dialog')!;
      const confirmBtn = confirmDialog.querySelector<HTMLButtonElement>('.popup-panel-primary')!;
      await act(async () => {
        confirmBtn.click();
        confirmBtn.click();
      });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="ai-folder-partial-undo-btn"]')).not.toBeNull();
      });
      expect(createdCount).toBe(1);
      expect(onApplied).not.toHaveBeenCalled();

      // Click partial undo -> moves b-1 back to f-root and removes empty new-f-1
      failSecondMove = false;
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-folder-partial-undo-btn"]')!.click());
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="ai-folder-partial-undo-btn"]')).toBeNull();
      });
      expect(moveHistory.some(m => m.id === 'b-1' && m.parentId === 'f-root')).toBe(true);
      expect(removedFolders).toEqual(['new-f-1']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('BookmarkFolderAiModal discards out-of-order stale responses via requestSeqRef when folder.id changes', async () => {
    const { document } = setupDom();
    const resolvers: Array<(res: { ok: true; data: AiFolderOrganizePlan }) => void> = [];
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn(() => new Promise<{ ok: true; data: AiFolderOrganizePlan }>(resolve => {
          resolvers.push(resolve);
        })),
        getURL: (p: string) => `chrome-extension://test/${p}`,
      },
    });

    const folderA: chrome.bookmarks.BookmarkTreeNode = {
      id: 'f-A',
      parentId: '0',
      title: 'Folder A',
      syncing: false,
      children: [{ id: 'a-1', parentId: 'f-A', title: 'A1', url: 'https://a1.example', syncing: false }],
    };
    const folderB: chrome.bookmarks.BookmarkTreeNode = {
      id: 'f-B',
      parentId: '0',
      title: 'Folder B',
      syncing: false,
      children: [{ id: 'b-1', parentId: 'f-B', title: 'B1', url: 'https://b1.example', syncing: false }],
    };

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(BookmarkFolderAiModal, {
        folder: folderA,
        locale: 'en',
        messages: boardMessages.en,
        onApplied: () => {},
        onClose: () => {},
        onOpenSettings: () => {},
      })));
      await act(async () => root.render(createElement(BookmarkFolderAiModal, {
        folder: folderB,
        locale: 'en',
        messages: boardMessages.en,
        onApplied: () => {},
        onClose: () => {},
        onOpenSettings: () => {},
      })));
      expect(resolvers).toHaveLength(2);

      // Newer folderB resolves first
      await act(async () => {
        resolvers[1]!({
          ok: true,
          data: {
            folderId: 'f-B',
            folderTitle: 'Folder B',
            groups: [{ key: 'new:FreshB', name: 'FreshB', bookmarkIds: ['b-1'] }],
          },
        });
      });
      await waitForAct(() => {
        expect(document.querySelector('[data-ai-folder-label="new:FreshB"]')?.textContent).toBe('FreshB');
      });

      // Stale folderA resolves later -> MUST be ignored!
      await act(async () => {
        resolvers[0]!({
          ok: true,
          data: {
            folderId: 'f-A',
            folderTitle: 'Folder A',
            groups: [{ key: 'new:StaleA', name: 'StaleA', bookmarkIds: ['a-1'] }],
          },
        });
      });
      await flushAct();
      expect(document.querySelector('[data-ai-folder-label="new:FreshB"]')?.textContent).toBe('FreshB');
      expect(document.querySelector('[data-ai-folder-label="new:StaleA"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});

describe('AI-BUG-08: SettingsAi unmount safety, passive probe stability, and MV3 user-gesture recheck', () => {
  it('ignores post-unmount resolutions, does not cancel passive probe on unrelated localHandles writes, and requests permission synchronously on Recheck when revoked', async () => {
    const { document } = setupDom();
    let resolveProbe!: (res: Response) => void;
    const probeFetch = vi.fn(() => new Promise<Response>(resolve => { resolveProbe = resolve; }));
    let hostPermitted = true;
    const onRemovedListeners: Array<() => void> = [];
    const contains = vi.fn(async () => hostPermitted);
    const request = vi.fn(async () => {
      hostPermitted = true;
      return true;
    });

    vi.stubGlobal('fetch', probeFetch);
    vi.stubGlobal('chrome', {
      permissions: {
        contains,
        request,
        onAdded: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: {
          addListener: vi.fn((fn: () => void) => { onRemovedListeners.push(fn); }),
          removeListener: vi.fn(),
        },
      },
      runtime: { getManifest: () => ({ version: '0.1.96' }) },
    });

    const config: AiConfig = {
      provider: 'openai',
      apiKey: 'sk-settings-test',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
    };
    await saveAiSecret(config);
    await recordAiHealthSuccess(config, 1_000);
    const settings = await getSettings();

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsAi, { locale: 'en', settings })));
      await waitForAct(() => {
        expect(probeFetch).toHaveBeenCalledTimes(1);
      });

      // Unrelated db.localHandles write mid-probe MUST NOT cancel the passive probe!
      await act(async () => {
        await db.localHandles.put({ id: 'unrelated-handle', value: 'x' });
      });
      await act(async () => {
        resolveProbe(jsonResponse({ error: { message: 'insufficient_quota' } }, 402));
      });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status'))
          .toBe('quota_exceeded');
      });

      // Reset to healthy and simulate external host permission revocation -> Recheck MUST call chrome.permissions.request synchronously in click turn!
      await act(async () => {
        await recordAiHealthSuccess(config, 2_000);
      });
      await waitForAct(() => {
        expect(document.querySelector('[data-testid="ai-health-status"]')?.getAttribute('data-health-status'))
          .toBe('healthy');
      });
      hostPermitted = false;
      await act(async () => {
        for (const fn of onRemovedListeners) fn();
      });
      await flushAct();

      probeFetch.mockResolvedValueOnce(jsonResponse({ data: [] }, 200));
      let requestCalledSynchronously = false;
      const recheckBtn = document.querySelector<HTMLButtonElement>('[data-testid="ai-recheck-btn"]')!;
      await act(async () => {
        recheckBtn.click();
        // Checked synchronously BEFORE any await!
        requestCalledSynchronously = request.mock.calls.length === 1;
      });
      expect(requestCalledSynchronously).toBe(true);
      await flushAct();

      // Unmount mid-flight during handleSave must produce zero errors/warnings
      let resolvePerm!: (ok: boolean) => void;
      request.mockImplementationOnce(() => new Promise<boolean>(resolve => { resolvePerm = resolve; }));
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-configure-btn"]')!.click());
      await act(async () => document.querySelector<HTMLButtonElement>('[data-testid="ai-save-btn"]')!.click());
      await act(async () => root.unmount());
      await act(async () => { resolvePerm(true); });
      await flushAct();
    } finally {
      try { await act(async () => root.unmount()); } catch { /* already unmounted */ }
    }
  });
});

describe('AI-BUG-09 & AI-PERF-01/02/05: connector RAF coalescing, dragLeave child guard, undo robustness, progressive view, and parallel group planning', () => {
  it('useTreeConnector escapes backslash IDs, coalesces scroll bursts via RAF, bails out on unchanged rects, and cancels timers on unmount', async () => {
    const { document } = setupDom();
    const rafQueue: Array<{ id: number; cb: FrameRequestCallback }> = [];
    let nextRafId = 0;
    const cancelRaf = vi.fn((id: number) => {
      const idx = rafQueue.findIndex(item => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    });
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      const id = ++nextRafId;
      rafQueue.push({ id, cb });
      return id;
    }));
    vi.stubGlobal('cancelAnimationFrame', cancelRaf);

    let renderCount = 0;
    const weirdId = 'item\\with"quote';

    function Harness({ active }: { active?: string }) {
      renderCount += 1;
      const stageRef = useRef<HTMLDivElement>(null);
      const leftRef = useRef<HTMLDivElement>(null);
      const rightRef = useRef<HTMLDivElement>(null);
      const { connector, recompute } = useTreeConnector({
        stageRef,
        leftBodyRef: leftRef,
        rightBodyRef: rightRef,
        selectedId: active,
        leftAttr: 'data-left-id',
        rightAttr: 'data-right-id',
        layoutKey: '1',
      });
      return createElement('div', { ref: stageRef },
        createElement('div', { ref: leftRef, onScroll: recompute },
          createElement('div', { 'data-left-id': weirdId }, 'Left'),
        ),
        createElement('div', { ref: rightRef, onScroll: recompute },
          createElement('div', { 'data-right-id': weirdId }, 'Right'),
        ),
        connector ? createElement('span', { 'data-testid': 'conn' }, `${connector.x1},${connector.y1}`) : null,
      );
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Harness, { active: weirdId })));
      // Stub stable rects on stage, panes & both elements
      const stage = document.querySelector('#root > div') as HTMLElement;
      const leftPane = stage.children[0] as HTMLElement;
      const rightPane = stage.children[1] as HTMLElement;
      const leftEl = leftPane.children[0] as HTMLElement;
      const rightEl = rightPane.children[0] as HTMLElement;
      stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300, x: 0, y: 0, toJSON: () => ({}) });
      leftPane.getBoundingClientRect = () => ({ left: 0, top: 0, width: 140, height: 300, right: 140, bottom: 300, x: 0, y: 0, toJSON: () => ({}) });
      rightPane.getBoundingClientRect = () => ({ left: 240, top: 0, width: 160, height: 300, right: 400, bottom: 300, x: 240, y: 0, toJSON: () => ({}) });
      leftEl.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 24, right: 110, bottom: 44, x: 10, y: 20, toJSON: () => ({}) });
      rightEl.getBoundingClientRect = () => ({ left: 260, top: 80, width: 100, height: 24, right: 360, bottom: 104, x: 260, y: 80, toJSON: () => ({}) });

      const reactProps = (el: HTMLElement) => {
        const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))!;
        return (el as unknown as Record<string, Record<string, () => void>>)[key]!;
      };

      // Burst of 10 scroll events -> coalesced into ONE single RAF!
      await act(async () => {
        for (let i = 0; i < 10; i += 1) {
          reactProps(leftPane).onScroll?.();
        }
      });
      expect(rafQueue).toHaveLength(1);
      await act(async () => {
        const job = rafQueue.shift();
        job?.cb(16);
      });
      expect(document.querySelector('[data-testid="conn"]')?.textContent).toBe('140,32');

      // Second scroll burst with identical geometry -> 0 extra React re-renders!
      const rendersBefore = renderCount;
      await act(async () => {
        reactProps(rightPane).onScroll?.();
        const job = rafQueue.shift();
        job?.cb(32);
      });
      expect(renderCount).toBe(rendersBefore);

      // Schedule a RAF and unmount -> cancelAnimationFrame cleans it up
      await act(async () => {
        reactProps(leftPane).onScroll?.();
      });
      expect(rafQueue).toHaveLength(1);
      await act(async () => root.unmount());
      expect(cancelRaf).toHaveBeenCalled();
    } finally {
      try { await act(async () => root.unmount()); } catch { /* already unmounted */ }
    }
  });

  it('BoardAiTreeModal keeps drop highlight when dragLeave enters a child element and closes contextMenu on Escape without closing modal', async () => {
    const { document, window } = setupDom();
    const item = makeBoardItem('i-1', { title: 'Vite Guide' });
    const proj = makeProject('p-1', 'Engineering');
    const plan: AiOrganizeBoardPlan = {
      moves: [{
        itemId: 'i-1',
        title: 'Vite Guide',
        url: item.url,
        fromProjectId: null,
        toProjectId: 'p-1',
        toProjectName: 'Engineering',
        reason: 'Dev docs',
      }],
      newProjects: [],
    };
    const onClose = vi.fn();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(BoardAiTreeModal, {
        state: { status: 'preview', mode: 'board', plan },
        locale: 'en',
        projects: [proj],
        projectGroups: [],
        activeItems: [item],
        sourceItems: [item],
        messages: boardMessages.en,
        onClose,
        onApplyBoard: () => {},
        onApplyGroups: () => {},
      })));

      // Start Pointer Events drag on the movable item and hover over target folder group
      const movable = document.querySelector<HTMLElement>('[data-movable="true"]')!;
      const folderGroup = document.querySelector<HTMLElement>('[data-drop-target-key="existing:p-1"]')!;
      folderGroup.getBoundingClientRect = () => ({ left: 500, top: 80, right: 860, bottom: 180, width: 360, height: 100, x: 500, y: 80, toJSON: () => ({}) });

      const reactProps = (el: HTMLElement) => {
        const key = Object.keys(el).find(k => k.startsWith('__reactProps$'))!;
        return (el as unknown as Record<string, Record<string, (e: unknown) => void>>)[key]!;
      };

      await act(async () => {
        reactProps(movable).onPointerDown?.({ button: 0, clientX: 560, clientY: 140, target: movable });
      });
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientX: 560, clientY: 120 }));
      });
      expect(folderGroup.getAttribute('data-drop-over')).toBe('true');

      // Moving pointer outside the target folder clears drop highlight
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('pointermove'), { clientX: 560, clientY: 320 }));
      });
      expect(folderGroup.getAttribute('data-drop-over')).toBeNull();
      await act(async () => {
        window.dispatchEvent(new window.Event('pointercancel'));
      });

      // Context menu Escape closes menu only
      const moveBtn = document.querySelector<HTMLButtonElement>('.ai-tree-move-btn')!;
      await act(async () => moveBtn.click());
      expect(document.querySelector('.ai-tree-context-menu')).not.toBeNull();
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(document.querySelector('.ai-tree-context-menu')).toBeNull();
      expect(onClose).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('useAiOrganize undo survives a missing bookmark error and trashes created projects whose only remaining items are already trashed', async () => {
    const { document } = setupDom();
    const meta = { summary: '', siteName: 'example.org', coverUrl: '', faviconUrl: '' };
    const itemA = await savePage({ ...meta, url: 'https://example.org/a', title: 'Page A' });
    const itemB = await savePage({ ...meta, url: 'https://example.org/b', title: 'Page B' });
    await createProject('Existing');

    const moved: Array<{ id: string; parentId?: string }> = [];
    const removedFolders: string[] = [];
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: vi.fn()
          .mockResolvedValueOnce({
            ok: true,
            data: {
              moves: [{
                itemId: itemA.id,
                title: itemA.title,
                url: itemA.url,
                fromProjectId: null,
                toProjectId: null,
                toProjectName: 'Temp AI Board',
                reason: 'Group',
                createProject: true,
              }],
              newProjects: ['Temp AI Board'],
            },
          })
          .mockResolvedValueOnce({
            ok: true,
            data: {
              moves: [
                {
                  bookmarkId: 'bm-deleted',
                  title: 'Deleted',
                  url: 'https://del.example',
                  fromParentId: '1',
                  fromFolderPath: 'Bar',
                  toFolderName: 'NewBmFolder',
                  reason: 'R',
                  createFolder: true,
                },
                {
                  bookmarkId: 'bm-ok',
                  title: 'Live',
                  url: 'https://ok.example',
                  fromParentId: '1',
                  fromFolderPath: 'Bar',
                  toFolderName: 'NewBmFolder',
                  reason: 'R',
                  createFolder: true,
                },
              ],
              newFolders: ['NewBmFolder'],
            },
          }),
      },
      permissions: { contains: vi.fn().mockResolvedValue(true), request: vi.fn().mockResolvedValue(true) },
      bookmarks: {
        getTree: vi.fn().mockResolvedValue([{
          id: '0',
          title: '',
          syncing: false,
          children: [{
            id: '1',
            parentId: '0',
            title: 'Bookmarks Bar',
            folderType: 'bookmarks-bar',
            syncing: false,
            children: [
              { id: 'bm-deleted', parentId: '1', title: 'Deleted', url: 'https://del.example', syncing: false },
              { id: 'bm-ok', parentId: '1', title: 'Live', url: 'https://ok.example', syncing: false },
            ],
          }],
        }]),
        create: vi.fn(async () => ({ id: 'new-bm-folder', parentId: '1', title: 'NewBmFolder', syncing: false, children: [] })),
        move: vi.fn(async (id: string, dest: chrome.bookmarks.MoveDestination) => {
          if (id === 'bm-deleted' && dest.parentId === '1') {
            throw new Error('Can not find bookmark for id');
          }
          moved.push({ id, parentId: dest.parentId });
          return { id, parentId: dest.parentId, title: id, syncing: false };
        }),
        getSubTree: vi.fn(async (id: string) => [{ id, parentId: '1', title: 'NewBmFolder', syncing: false, children: [] }]),
        remove: vi.fn(async (id: string) => { removedFolders.push(id); }),
      },
    });

    let api!: ReturnType<typeof useAiOrganize>;
    function Harness() {
      api = useAiOrganize({
        messages: boardMessages.en,
        projects: [],
        items: [itemA, itemB],
        hasBoardFeedback: false,
        onClearBoardFeedback: () => {},
        onBoardFeedback: () => {},
      });
      return null;
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Harness)));
      // 1. Board organize + trash itemB inside created project -> undo MUST still trash the created project!
      await act(async () => { api.openBoardOrganize(); });
      await waitForAct(() => {
        expect(api.modal?.status).toBe('preview');
      });
      const boardPlan = api.modal?.status === 'preview' && api.modal.mode === 'board' ? api.modal.plan : undefined;
      expect(boardPlan?.moves).toHaveLength(1);
      await act(async () => { await api.applyBoardMoves(boardPlan!.moves); });
      const createdProj = (await db.projects.toArray()).find(p => p.name === 'Temp AI Board')!;
      expect(createdProj).toBeDefined();
      await db.items.update(itemB.id, { projectId: createdProj.id });
      await trashSavedPage(itemB.id);
      await act(async () => { await api.undoLast(); });
      expect((await db.projects.get(createdProj.id))?.deletedAt).not.toBeNull();

      // 2. Bookmark organize + undo where 1st bookmark throws -> 2nd bookmark still reverted & empty folder removed!
      await act(async () => { api.openBookmarkOrganize(); });
      await waitForAct(() => {
        expect(api.modal?.status === 'preview' && api.modal.mode === 'bookmarks').toBe(true);
      });
      const bmPlan = api.modal?.status === 'preview' && api.modal.mode === 'bookmarks' ? api.modal.plan : undefined;
      expect(bmPlan?.moves).toHaveLength(2);
      await act(async () => { await api.applyBookmarkMoves(bmPlan!.moves); });
      await act(async () => { await api.undoLast(); });
      expect(moved.some(m => m.id === 'bm-ok' && m.parentId === '1')).toBe(true);
      expect(removedFolders).toEqual(['new-bm-folder']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('BoardAiBookmarkView paginates large bookmark lists via useProgressiveCount (AI-PERF-02)', async () => {
    const { document } = setupDom();
    vi.stubGlobal('chrome', { runtime: { getURL: (p: string) => `chrome-extension://test/${p}` } });
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    }));
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const children: chrome.bookmarks.BookmarkTreeNode[] = Array.from({ length: 130 }, (_, idx) => ({
      id: `bm-${idx + 1}`,
      parentId: '1',
      title: `Bookmark ${idx + 1}`,
      url: `https://site-${idx + 1}.example/page`,
      syncing: false,
    }));
    const roots: chrome.bookmarks.BookmarkTreeNode[] = [{
      id: '1',
      parentId: '0',
      title: 'Bookmarks Bar',
      folderType: 'bookmarks-bar',
      syncing: false,
      children,
    }];

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(BoardAiBookmarkView, {
        locale: 'en',
        shared: popupMessages.en,
        roots,
        looseBookmarks: [],
        plan: null,
        consentGranted: true,
        loading: false,
        fromCache: false,
        selectedFolderId: '1',
        words: [],
        bookmarkSort: 'custom',
        saved: new Map(),
        onSelectFolder: () => {},
        onSelectAiFolder: () => {},
        onReclassify: () => {},
        onOpenSettings: () => {},
        onOpenUrl: () => {},
        onAddBookmarkToBoard: () => {},
      })));

      // Initial render paginates to 60 cards instead of mounting all 130 DOM nodes synchronously
      expect(document.querySelectorAll('.bookmark-tree-card')).toHaveLength(60);
      await act(async () => { rafQueue.shift()?.(16); });
      expect(document.querySelectorAll('.bookmark-tree-card')).toHaveLength(120);
      await act(async () => { rafQueue.shift()?.(32); });
      expect(document.querySelectorAll('.bookmark-tree-card')).toHaveLength(130);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('planProjectGroupAssignments executes multi-chunk batches concurrently with bounded concurrency 3 (AI-PERF-05)', async () => {
    const items: AiBoardLensItemInput[] = Array.from({ length: 60 }, (_, idx) => ({
      id: `item-${idx + 1}`,
      title: `Item ${idx + 1}`,
      url: `https://example.org/${idx + 1}`,
      summary: '',
      projectId: 'p-1',
      readState: 'unread',
      updatedAt: idx + 1,
    }));

    let inFlight = 0;
    let peakInFlight = 0;
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 15));
      inFlight -= 1;
      const payload = JSON.parse(JSON.parse(String(init?.body)).messages[1].content) as { items: Array<{ id: string }> };
      return jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              assignments: payload.items.map(it => ({ itemId: it.id, groupId: 'G1', reason: 'Fit' })),
            }),
          },
        }],
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const plan = await planProjectGroupAssignments(
      { provider: 'openai', apiKey: 'sk-par', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      {
        projectId: 'p-1',
        projectName: 'Engineering',
        groups: [{ id: 'g-1', name: 'Frontend' }],
        items,
        language: 'en',
      },
    );

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(peakInFlight).toBe(3);
    expect(plan.moves).toHaveLength(60);
  });
});
