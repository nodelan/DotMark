import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_LIST_MODELS_TIMEOUT_MS,
  AI_PRESETS,
  DEFAULT_AI_PRESETS,
  findAiPresetByConfig,
  getAiPresetById,
  isAiModelsEndpointReady,
  isNonChatModelId,
  listAiModels,
  type AiProviderKind,
} from '../src/core/ai';
import * as aiConfigExports from '../src/core/ai/config';
import { db } from '../src/core/db/database';
import background from '../src/entrypoints/background';

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.localSecrets.clear(),
    db.localHandles.clear(),
    db.diagnostics.clear(),
  ]);
});

describe('AI provider & Coding Plan presets catalog', () => {
  it('re-exports presets, listAiModels, and backwards-compatible DEFAULT_AI_PRESETS from config and index', () => {
    expect(aiConfigExports.AI_PRESETS).toBe(AI_PRESETS);
    expect(aiConfigExports.getAiPresetById).toBe(getAiPresetById);
    expect(aiConfigExports.findAiPresetByConfig).toBe(findAiPresetByConfig);
    expect(aiConfigExports.listAiModels).toBe(listAiModels);
    expect(aiConfigExports.DEFAULT_AI_PRESETS).toEqual(DEFAULT_AI_PRESETS);
    expect(DEFAULT_AI_PRESETS).toEqual({
      openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
      anthropic: { baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-haiku-latest' },
      gemini: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-flash' },
    });
  });

  it('has unique IDs, valid URLs, non-colliding (provider, baseUrl) lookup keys, and defaultModel in suggestedModels', () => {
    const ids = new Set<string>();
    const configKeys = new Set<string>();

    for (const preset of AI_PRESETS) {
      expect(ids.has(preset.id)).toBe(false);
      ids.add(preset.id);

      if (preset.id === 'custom') {
        expect(preset.region).toBe('custom');
        expect(preset.baseUrl).toBe('');
        expect(preset.defaultModel).toBe('');
        expect(preset.suggestedModels).toEqual([]);
        continue;
      }

      expect(preset.baseUrl).toMatch(/^https?:\/\/.+/);
      expect(preset.baseUrl.endsWith('/')).toBe(false);
      expect(preset.defaultModel.length).toBeGreaterThan(0);
      expect(preset.suggestedModels).toContain(preset.defaultModel);

      for (const url of [preset.baseUrl, ...(preset.aliasBaseUrls ?? [])]) {
        const parsed = new URL(url);
        const key = `${preset.provider}|${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
        expect(configKeys.has(key), `Duplicate preset key: ${key}`).toBe(false);
        configKeys.add(key);
      }
    }

    // Covers unified Cloud (Global + China + Coding Plans), Local, and Custom.
    expect(AI_PRESETS.some(p => p.region === 'cloud' && !p.isCodingPlan)).toBe(true);
    expect(AI_PRESETS.some(p => p.region === 'cloud' && p.isCodingPlan)).toBe(true);
    expect(AI_PRESETS.some(p => p.region === 'local' && !p.requiresApiKey)).toBe(true);
    expect(AI_PRESETS.some(p => p.region === 'custom')).toBe(true);
  });

  it('resolves presets deterministically by ID and by (provider, baseUrl) including global/China plans and custom fallback', () => {
    expect(getAiPresetById('openai')?.baseUrl).toBe('https://api.openai.com/v1');
    expect(getAiPresetById('  dashscope-coding  ')?.apiKeyPlaceholder).toBe('sk-sp-...');
    expect(getAiPresetById('nonexistent')).toBeUndefined();
    expect(getAiPresetById(undefined)).toBeUndefined();

    // Exact & case/trailing-slash normalized matches
    expect(findAiPresetByConfig('openai', 'https://API.OpenAI.com/v1///').id).toBe('openai');
    expect(findAiPresetByConfig('anthropic', 'https://api.anthropic.com/v1/').id).toBe('anthropic');
    expect(findAiPresetByConfig('gemini', 'https://generativelanguage.googleapis.com/v1beta').id).toBe('gemini');
    expect(findAiPresetByConfig('openai', 'https://openrouter.ai/api/v1').id).toBe('openrouter');
    expect(findAiPresetByConfig('openai', 'https://api.x.ai/v1').id).toBe('xai');
    expect(findAiPresetByConfig('openai', 'https://api.grok.com/v1').id).toBe('xai');
    expect(findAiPresetByConfig('openai', 'https://api.groq.com/openai/v1').id).toBe('groq');

    // Global & China providers + Coding Plans resolve distinctly
    expect(findAiPresetByConfig('openai', 'https://api.deepseek.com').id).toBe('deepseek');
    expect(findAiPresetByConfig('openai', 'https://api.deepseek.com/v1').id).toBe('deepseek');
    expect(findAiPresetByConfig('openai', 'https://api.z.ai/api/paas/v4').id).toBe('zhipu-global');
    expect(findAiPresetByConfig('openai', 'https://open.bigmodel.cn/api/paas/v4').id).toBe('zhipu');
    expect(findAiPresetByConfig('openai', 'https://api.z.ai/api/coding/paas/v4').id).toBe('zhipu-coding-global');
    expect(findAiPresetByConfig('openai', 'https://open.bigmodel.cn/api/coding/paas/v4').id).toBe('zhipu-coding');
    expect(findAiPresetByConfig('openai', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1').id).toBe('dashscope-global');
    expect(findAiPresetByConfig('openai', 'https://dashscope.aliyuncs.com/compatible-mode/v1').id).toBe('dashscope');
    expect(findAiPresetByConfig('openai', 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1').id).toBe('dashscope-token-global');
    expect(findAiPresetByConfig('openai', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1').id).toBe('dashscope-token');
    expect(findAiPresetByConfig('openai', 'https://coding-intl.dashscope.aliyuncs.com/v1').id).toBe('dashscope-coding-global');
    expect(findAiPresetByConfig('openai', 'https://coding.dashscope.aliyuncs.com/v1').id).toBe('dashscope-coding');
    expect(findAiPresetByConfig('openai', 'https://ark.cn-beijing.volces.com/api/v3').id).toBe('volcengine');
    expect(findAiPresetByConfig('openai', 'https://ark.cn-beijing.volces.com/api/coding/v3').id).toBe('volcengine-coding');
    expect(findAiPresetByConfig('openai', 'https://api.moonshot.ai/v1').id).toBe('moonshot-global');
    expect(findAiPresetByConfig('openai', 'https://api.moonshot.cn/v1').id).toBe('moonshot');
    expect(findAiPresetByConfig('openai', 'https://api.kimi.ai/coding/v1').id).toBe('kimi-coding-global');
    expect(findAiPresetByConfig('openai', 'https://api.kimi.com/coding/v1').id).toBe('kimi-coding');
    expect(findAiPresetByConfig('openai', 'https://api.minimax.io/v1').id).toBe('minimax-global');
    expect(findAiPresetByConfig('openai', 'https://api.minimaxi.com/v1').id).toBe('minimax');
    expect(findAiPresetByConfig('anthropic', 'https://api.minimax.io/anthropic/v1').id).toBe('minimax-coding-global');
    expect(findAiPresetByConfig('anthropic', 'https://api.minimaxi.com/anthropic/v1').id).toBe('minimax-coding');
    expect(findAiPresetByConfig('openai', 'https://api.siliconflow.com/v1').id).toBe('siliconflow-global');
    expect(findAiPresetByConfig('openai', 'https://api.siliconflow.cn/v1').id).toBe('siliconflow');

    // Local Ollama aliases
    expect(findAiPresetByConfig('openai', 'http://localhost:11434/v1').id).toBe('ollama');
    expect(findAiPresetByConfig('openai', 'http://127.0.0.1:11434/v1/').id).toBe('ollama');
    expect(findAiPresetByConfig('openai', 'http://[::1]:11434/v1').id).toBe('ollama');

    // Wire-protocol mismatch or unknown/empty URL falls back to custom
    expect(findAiPresetByConfig('anthropic', 'https://api.openai.com/v1').id).toBe('custom');
    expect(findAiPresetByConfig('openai', 'https://api.minimaxi.com/anthropic/v1').id).toBe('custom');
    expect(findAiPresetByConfig('openai', 'https://custom-gateway.example/v1').id).toBe('custom');
    expect(findAiPresetByConfig('openai', '').id).toBe('custom');
    expect(findAiPresetByConfig(undefined, 'https://api.openai.com/v1').id).toBe('custom');
  });
});

describe('listAiModels remote model discovery', () => {
  it('enforces privacy redline: returns AI_NOT_CONFIGURED with 0 fetch calls when unconfigured or invalid', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect(AI_LIST_MODELS_TIMEOUT_MS).toBe(15_000);
    expect(isAiModelsEndpointReady({ provider: 'openai', apiKey: '', baseUrl: 'https://api.openai.com/v1' })).toBe(false);
    expect(isAiModelsEndpointReady({ provider: 'openai', apiKey: '', baseUrl: 'http://localhost:11434/v1' })).toBe(true);
    expect(isAiModelsEndpointReady({ provider: 'anthropic', apiKey: '', baseUrl: 'http://localhost:8000/v1' })).toBe(false);

    expect(await listAiModels({ provider: 'openai', apiKey: '   ', baseUrl: 'https://api.openai.com/v1' }))
      .toMatchObject({ ok: false, errorCode: 'AI_NOT_CONFIGURED' });
    expect(await listAiModels({ provider: 'anthropic', apiKey: '', baseUrl: 'https://api.anthropic.com/v1' }))
      .toMatchObject({ ok: false, errorCode: 'AI_NOT_CONFIGURED' });
    expect(await listAiModels({ provider: 'gemini', apiKey: '', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }))
      .toMatchObject({ ok: false, errorCode: 'AI_NOT_CONFIGURED' });
    expect(await listAiModels({ provider: 'chrome' as unknown as AiProviderKind, apiKey: 'sk-1', baseUrl: 'http://localhost:11434/v1' }))
      .toMatchObject({ ok: false, errorCode: 'AI_NOT_CONFIGURED' });
    expect(await listAiModels({ provider: 'openai', apiKey: 'sk-1', baseUrl: 'javascript:alert(1)' }))
      .toMatchObject({ ok: false, errorCode: 'AI_NOT_CONFIGURED' });

    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it('discovers OpenAI-compatible models, filters non-chat models, deduplicates, and sorts', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        data: [
          { id: 'gpt-4o-mini' },
          { id: 'text-embedding-3-large' },
          { id: 'tts-1-hd' },
          { id: 'whisper-1' },
          { id: 'dall-e-3' },
          { id: 'gpt-image-1' },
          { id: 'omni-moderation-latest' },
          { id: 'BAAI/bge-reranker-v2-m3' },
          { id: 'deepseek-ocr' },
          { id: 'gpt-4o-realtime-preview' },
          { id: 'gpt-4o-audio-preview' },
          { id: 'gpt-4.1' },
          { id: 'gpt-4o-mini' }, // duplicate
          { id: 'gpt-4.1-mini' },
          { id: 'o3-mini' },
        ],
      }))
      // Fallback: models[] shape when only non-chat models exist -> keeps them instead of returning empty
      .mockResolvedValueOnce(jsonResponse({
        models: [
          { id: 'text-embedding-3-small' },
          { id: 'text-embedding-3-large' },
        ],
      }))
      // Fallback: bare array response
      .mockResolvedValueOnce(jsonResponse(['qwen3:8b', 'llama3.2', 'qwen3:8b']));
    vi.stubGlobal('fetch', fetchMock);

    const openAiRes = await listAiModels({
      provider: 'openai',
      apiKey: 'sk-live-secret',
      baseUrl: 'https://api.openai.com/v1///',
    });
    expect(openAiRes).toEqual({
      ok: true,
      models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o-mini', 'o3-mini'],
    });
    expect(isNonChatModelId('text-embedding-3-large')).toBe(true);
    expect(isNonChatModelId('qwen-vl-max')).toBe(false);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/models');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(init.headers).toEqual({ authorization: 'Bearer sk-live-secret' });

    const onlyNonChat = await listAiModels({
      provider: 'openai',
      apiKey: 'sk-embed',
      baseUrl: 'https://embed.example/v1',
    });
    expect(onlyNonChat).toEqual({
      ok: true,
      models: ['text-embedding-3-large', 'text-embedding-3-small'],
    });

    // Localhost without API key omits Authorization header
    const ollamaRes = await listAiModels({
      provider: 'openai',
      apiKey: '',
      baseUrl: 'http://localhost:11434/v1',
    });
    expect(ollamaRes).toEqual({
      ok: true,
      models: ['llama3.2', 'qwen3:8b'],
    });
    const [ollamaUrl, ollamaInit] = fetchMock.mock.calls[2] as [string, RequestInit];
    expect(ollamaUrl).toBe('http://localhost:11434/v1/models');
    expect(ollamaInit.headers).toEqual({});
  });

  it('discovers Anthropic models with x-api-key, anthropic-version, and direct browser access headers', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({
      data: [
        { id: 'claude-sonnet-5-6' },
        { id: 'claude-haiku-5-5' },
        { id: 'claude-haiku-5-5' },
        { id: 'claude-opus-5-6' },
      ],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await listAiModels({
      provider: 'anthropic',
      apiKey: 'sk-ant-test-key',
      baseUrl: 'https://api.anthropic.com/v1/',
    });

    expect(res).toEqual({
      ok: true,
      models: ['claude-haiku-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6'],
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.anthropic.com/v1/models');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(init.headers).toEqual({
      'x-api-key': 'sk-ant-test-key',
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    });
  });

  it('discovers Gemini models via x-goog-api-key header (never query param), strips models/ prefix, and filters by generateContent', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({
      models: [
        { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent', 'countTokens'] },
        { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/aqa', supportedGenerationMethods: ['generateAnswer'] },
        { name: 'models/imagen-3.0-generate-002', supportedGenerationMethods: ['generateContent'] },
      ],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await listAiModels({
      provider: 'gemini',
      apiKey: 'AIzaSecretGeminiKey999',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/',
    });

    expect(res).toEqual({
      ok: true,
      models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(url).not.toContain('key=');
    expect(url).not.toContain('AIzaSecretGeminiKey999');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');
    expect(init.headers).toEqual({ 'x-goog-api-key': 'AIzaSecretGeminiKey999' });
  });

  it('classifies HTTP/envelope/JSON/network errors, enforces 15s timeout, and redacts API keys', async () => {
    const secretKey = 'xai-super-secret-token-777';
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: `Invalid key ${secretKey}` } }, 401, 'Unauthorized'))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Rate limit exceeded' } }, 429, 'Too Many Requests'))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Insufficient Balance' } }, 402, 'Payment Required'))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Not found' } }, 404, 'Not Found'))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Method not allowed' } }, 405, 'Method Not Allowed'))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Not implemented' } }, 501, 'Not Implemented'))
      .mockResolvedValueOnce(jsonResponse({ error: { message: `insufficient_quota for ${secretKey}` } }, 200))
      .mockResolvedValueOnce(new Response('<html>not json</html>', { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ unexpected: true }, 200))
      .mockRejectedValueOnce(new Error(`ECONNREFUSED with Bearer ${secretKey}`));
    vi.stubGlobal('fetch', fetchMock);

    const cfg = { provider: 'openai' as const, apiKey: secretKey, baseUrl: 'https://api.x.ai/v1' };

    const authErr = await listAiModels(cfg);
    expect(authErr).toMatchObject({ ok: false, errorCode: 'AI_AUTH_FAILED' });
    expect(!authErr.ok && authErr.detail).not.toContain(secretKey);

    expect(await listAiModels(cfg)).toMatchObject({ ok: false, errorCode: 'AI_RATE_LIMITED' });
    expect(await listAiModels(cfg)).toMatchObject({ ok: false, errorCode: 'AI_QUOTA_EXCEEDED' });
    expect(await listAiModels(cfg)).toMatchObject({ ok: false, errorCode: 'AI_UNAVAILABLE' });
    expect(await listAiModels(cfg)).toMatchObject({ ok: false, errorCode: 'AI_UNAVAILABLE' });
    expect(await listAiModels(cfg)).toMatchObject({ ok: false, errorCode: 'AI_UNAVAILABLE' });

    const envelopeErr = await listAiModels(cfg);
    expect(envelopeErr).toMatchObject({ ok: false, errorCode: 'AI_QUOTA_EXCEEDED' });
    expect(!envelopeErr.ok && envelopeErr.detail).not.toContain(secretKey);

    expect(await listAiModels(cfg)).toMatchObject({ ok: false, errorCode: 'AI_INVALID_RESPONSE' });
    expect(await listAiModels(cfg)).toMatchObject({ ok: false, errorCode: 'AI_INVALID_RESPONSE' });

    const netErr = await listAiModels(cfg);
    expect(netErr).toMatchObject({ ok: false, errorCode: 'AI_NETWORK_ERROR' });
    expect(!netErr.ok && netErr.detail).not.toContain(secretKey);

    // Timeout enforcement
    vi.useFakeTimers();
    const hungFetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }),
    );
    vi.stubGlobal('fetch', hungFetch);
    const pending = listAiModels(cfg);
    await vi.advanceTimersByTimeAsync(AI_LIST_MODELS_TIMEOUT_MS + 100);
    expect(await pending).toMatchObject({ ok: false, errorCode: 'AI_TIMEOUT' });
  });
});

describe('Background DOTMARK_AI_LIST_MODELS handler and security guards', () => {
  const noopEvent = () => ({ addListener: vi.fn(), removeListener: vi.fn() });

  function bootBackground(options: { fetchSpy: ReturnType<typeof vi.fn>; hostPermitted?: () => boolean }) {
    const extensionId = 'dotmark-ai-models-test';
    const extensionOrigin = `chrome-extension://${extensionId}/`;
    type MessageListener = Parameters<typeof chrome.runtime.onMessage.addListener>[0];
    let onMessage: MessageListener | undefined;
    const contains = vi.fn(async () => (options.hostPermitted ? options.hostPermitted() : true));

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
        query: vi.fn().mockResolvedValue([]),
        get: vi.fn().mockRejectedValue(new Error('missing')),
        update: vi.fn().mockResolvedValue(undefined),
        create: vi.fn().mockResolvedValue({ id: 1 }),
        sendMessage: vi.fn().mockResolvedValue(undefined),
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
      scripting: { executeScript: vi.fn().mockResolvedValue([]) },
      permissions: { contains, onAdded: noopEvent(), onRemoved: noopEvent() },
      omnibox: { onInputStarted: noopEvent(), onInputChanged: noopEvent(), onInputCancelled: noopEvent(), onInputEntered: noopEvent() },
    });

    background.main();

    const invokeRaw = (message: unknown, sender: chrome.runtime.MessageSender) => {
      let reply: unknown;
      const handled = onMessage?.(message, sender, response => { reply = response; });
      return { handled, reply };
    };

    const sendBg = (message: object, senderUrl = `${extensionOrigin}options.html`) =>
      new Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string; detail?: string }>((resolve, reject) => {
        const handled = onMessage?.(message, { id: extensionId, url: senderUrl }, resolve as (r: unknown) => void);
        if (!handled) reject(new Error('NOT_HANDLED'));
      });

    return { extensionId, extensionOrigin, contains, invokeRaw, sendBg };
  }

  it('rejects foreign sender.id and non-extension sender.url before touching permissions or fetch', () => {
    const fetchSpy = vi.fn();
    const { extensionId, contains, invokeRaw } = bootBackground({ fetchSpy });

    const foreignSender = invokeRaw(
      { type: 'DOTMARK_AI_LIST_MODELS', config: { provider: 'openai', apiKey: 'sk-1', baseUrl: 'https://api.openai.com/v1' } },
      { id: 'evil-extension-id', url: `chrome-extension://${extensionId}/options.html` },
    );
    expect(foreignSender.handled).toBeUndefined();

    const webPageSender = invokeRaw(
      { type: 'DOTMARK_AI_LIST_MODELS', config: { provider: 'openai', apiKey: 'sk-1', baseUrl: 'https://api.openai.com/v1' } },
      { id: extensionId, url: 'https://evil.example/inject.html' },
    );
    expect(webPageSender.handled).toBeUndefined();

    const missingUrlSender = invokeRaw(
      { type: 'DOTMARK_AI_LIST_MODELS', config: { provider: 'openai', apiKey: 'sk-1', baseUrl: 'https://api.openai.com/v1' } },
      { id: extensionId },
    );
    expect(missingUrlSender.handled).toBeUndefined();

    expect(contains).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('enforces config readiness, host permission, key redaction, and returns discovered models', async () => {
    let permitted = false;
    const fetchSpy = vi.fn();
    const { contains, sendBg } = bootBackground({ fetchSpy, hostPermitted: () => permitted });

    // Unconfigured remote provider -> AI_NOT_CONFIGURED (0 permission checks, 0 fetch calls)
    const notConfigured = await sendBg({
      type: 'DOTMARK_AI_LIST_MODELS',
      config: { provider: 'openai', apiKey: '', baseUrl: 'https://api.openai.com/v1' },
    });
    expect(notConfigured).toEqual({
      ok: true,
      data: { ok: false, errorCode: 'AI_NOT_CONFIGURED', detail: 'AI provider is not configured' },
    });
    expect(contains).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Missing host permission -> AI_PERMISSION_DENIED (0 fetch calls)
    const denied = await sendBg({
      type: 'DOTMARK_AI_LIST_MODELS',
      config: { provider: 'openai', apiKey: 'sk-secret-bg-123', baseUrl: 'https://api.deepseek.com' },
    });
    expect(denied).toEqual({
      ok: true,
      data: { ok: false, errorCode: 'AI_PERMISSION_DENIED', detail: 'Host permission not granted' },
    });
    expect(contains).toHaveBeenCalledWith({ origins: ['https://api.deepseek.com/*'] });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Granted permission -> fetches models cleanly
    permitted = true;
    fetchSpy.mockResolvedValueOnce(jsonResponse({
      data: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-flash' }],
    }));
    const success = await sendBg({
      type: 'DOTMARK_AI_LIST_MODELS',
      config: { provider: 'openai', apiKey: 'sk-secret-bg-123', baseUrl: 'https://api.deepseek.com' },
    });
    expect(success).toEqual({
      ok: true,
      data: { ok: true, models: ['deepseek-flash', 'deepseek-v4-pro'] },
    });

    // Localhost Ollama without API key and without model works when permitted
    fetchSpy.mockResolvedValueOnce(jsonResponse({ data: [{ id: 'qwen3:8b' }] }));
    const ollama = await sendBg({
      type: 'DOTMARK_AI_LIST_MODELS',
      config: { provider: 'openai', apiKey: '', baseUrl: 'http://localhost:11434/v1' },
    });
    expect(ollama).toEqual({
      ok: true,
      data: { ok: true, models: ['qwen3:8b'] },
    });

    // Error details have API key redacted
    fetchSpy.mockResolvedValueOnce(jsonResponse({
      error: { message: 'Unauthorized key sk-sp-very-secret-999' },
    }, 401));
    const authErr = await sendBg({
      type: 'DOTMARK_AI_LIST_MODELS',
      config: { provider: 'openai', apiKey: 'sk-sp-very-secret-999', baseUrl: 'https://coding.dashscope.aliyuncs.com/v1' },
    });
    expect(authErr.ok).toBe(true);
    expect(authErr.data).toMatchObject({ ok: false, errorCode: 'AI_AUTH_FAILED' });
    expect(String(authErr.data?.detail ?? '')).not.toContain('sk-sp-very-secret-999');
  });
});
