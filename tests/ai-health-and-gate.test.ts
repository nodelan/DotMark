import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_BOARD_LENS_CACHE_HANDLE_ID,
  AI_HEALTH_HANDLE_ID,
  checkChromeNanoAvailability,
  clearAiHealth,
  clearCachedBoardLens,
  computeAiConfigFingerprint,
  computeBoardLensFingerprint,
  createAiProvider,
  downloadChromeNanoModel,
  generateBoardLens,
  getAiHealth,
  getCachedBoardLens,
  isAiActionableErrorCode,
  isAiHealthVerified,
  mapAiErrorToHealthStatus,
  probeAiHealthLightweight,
  recordAiHealthFailure,
  recordAiHealthSuccess,
  saveCachedBoardLens,
  type AiBoardLensItemInput,
  type AiConfig,
} from '../src/core/ai';
import { db } from '../src/core/db/database';
import { clearAiSecret, saveAiSecret } from '../src/core/db/library';
import { isDiagnosticCode } from '../src/core/diagnostics';
import { loadLibraryMeta } from '../src/ui/library-hooks';

function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(async () => {
  await Promise.all([
    db.localSecrets.clear(),
    db.localHandles.clear(),
    db.items.clear(),
    db.projects.clear(),
    db.boardGroups.clear(),
    db.notes.clear(),
  ]);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const baseOpenAiConfig: AiConfig = {
  provider: 'openai',
  apiKey: 'sk-super-secret-value-98765',
  baseUrl: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
};

describe('Granular AI HTTP error classification', () => {
  it('classifies 402 and quota/balance payloads as AI_QUOTA_EXCEEDED', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Payment required' } }, 402, 'Payment Required'))
      .mockResolvedValueOnce(jsonResponse({
        error: { code: 'insufficient_quota', message: 'You exceeded your current quota' },
      }, 429, 'Too Many Requests'))
      .mockResolvedValueOnce(jsonResponse({
        error: { message: 'Insufficient Balance for request' },
      }, 400, 'Bad Request'))
      .mockResolvedValueOnce(jsonResponse({
        error: { status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for metric' },
      }, 429, 'Too Many Requests'))
      .mockResolvedValueOnce(jsonResponse({
        error: { message: '账户余额不足，请充值' },
      }, 403, 'Forbidden'));
    vi.stubGlobal('fetch', fetchMock);

    const provider = createAiProvider(baseOpenAiConfig);
    for (let i = 0; i < 5; i++) {
      await expect(provider.complete({ messages: [{ role: 'user', content: `Quota case ${i}` }] }))
        .rejects.toMatchObject({ name: 'AiError', code: 'AI_QUOTA_EXCEEDED' });
    }
  });

  it('classifies context-length and token-limit errors as AI_CONTEXT_TOO_LONG', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        error: { code: 'context_length_exceeded', message: 'This model maximum context length is 8192 tokens' },
      }, 400, 'Bad Request'))
      .mockResolvedValueOnce(jsonResponse({
        error: { message: 'Prompt is too long: 210000 tokens > 200000 maximum' },
      }, 400, 'Bad Request'))
      .mockResolvedValueOnce(jsonResponse({
        error: { message: 'Payload has too many tokens for this model' },
      }, 413, 'Payload Too Large'))
      .mockResolvedValueOnce(jsonResponse({
        error: { message: 'Input exceeds token limit' },
      }, 422, 'Unprocessable Entity'));
    vi.stubGlobal('fetch', fetchMock);

    const provider = createAiProvider(baseOpenAiConfig);
    for (let i = 0; i < 4; i++) {
      await expect(provider.complete({ messages: [{ role: 'user', content: `Context case ${i}` }] }))
        .rejects.toMatchObject({ name: 'AiError', code: 'AI_CONTEXT_TOO_LONG' });
    }
  });

  it('preserves existing 401/403 auth, 429 rate-limit, and 408/504 timeout classifications', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Invalid API key' } }, 401))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Forbidden resource' } }, 403))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Rate limit reached' } }, 429))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Gateway timeout' } }, 504));
    vi.stubGlobal('fetch', fetchMock);

    const provider = createAiProvider(baseOpenAiConfig);
    await expect(provider.complete({ messages: [{ role: 'user', content: '1' }] })).rejects.toMatchObject({ code: 'AI_AUTH_FAILED' });
    await expect(provider.complete({ messages: [{ role: 'user', content: '2' }] })).rejects.toMatchObject({ code: 'AI_AUTH_FAILED' });
    await expect(provider.complete({ messages: [{ role: 'user', content: '3' }] })).rejects.toMatchObject({ code: 'AI_RATE_LIMITED' });
    await expect(provider.complete({ messages: [{ role: 'user', content: '4' }] })).rejects.toMatchObject({ code: 'AI_TIMEOUT' });
  });
});

describe('Local AI health, verification gate, and secret invalidation', () => {
  it('computes non-secret fingerprints and maps error codes to health statuses', () => {
    const fp = computeAiConfigFingerprint(baseOpenAiConfig);
    expect(fp).not.toBe('');
    expect(fp).not.toContain(baseOpenAiConfig.apiKey);
    expect(computeAiConfigFingerprint({ ...baseOpenAiConfig, apiKey: '' })).toBe('');
    expect(computeAiConfigFingerprint({ ...baseOpenAiConfig, apiKey: 'sk-other-key' })).not.toBe(fp);
    expect(computeAiConfigFingerprint({ ...baseOpenAiConfig, model: 'gpt-4.1-mini' })).not.toBe(fp);
    expect(computeAiConfigFingerprint({ ...baseOpenAiConfig, baseUrl: 'https://api.deepseek.com/v1' })).not.toBe(fp);
    expect(computeAiConfigFingerprint({ ...baseOpenAiConfig, provider: 'anthropic' })).not.toBe(fp);

    expect(mapAiErrorToHealthStatus('AI_QUOTA_EXCEEDED')).toBe('quota_exceeded');
    expect(mapAiErrorToHealthStatus('AI_CONTEXT_TOO_LONG')).toBe('context_too_long');
    expect(mapAiErrorToHealthStatus('AI_AUTH_FAILED')).toBe('auth_failed');
    expect(mapAiErrorToHealthStatus('AI_RATE_LIMITED')).toBe('rate_limited');
    expect(mapAiErrorToHealthStatus('AI_UNAVAILABLE')).toBe('unavailable');
    expect(mapAiErrorToHealthStatus('AI_NETWORK_ERROR')).toBe('network_error');
    expect(mapAiErrorToHealthStatus(undefined)).toBe('unverified');

    expect(isAiActionableErrorCode('AI_QUOTA_EXCEEDED')).toBe(true);
    expect(isAiActionableErrorCode('AI_CONTEXT_TOO_LONG')).toBe(true);
    expect(isAiActionableErrorCode('AI_AUTH_FAILED')).toBe(true);
    expect(isAiActionableErrorCode('AI_RATE_LIMITED')).toBe(true);
    expect(isAiActionableErrorCode('AI_NETWORK_ERROR')).toBe(false);
    expect(isAiActionableErrorCode(undefined)).toBe(false);
  });

  it('enforces verification gate and invalidates immediately when secret fields change or are cleared', async () => {
    await saveAiSecret(baseOpenAiConfig);
    let meta = await loadLibraryMeta();
    expect(meta.aiConfigured).toBe(true);
    expect(meta.aiVerified).toBe(false);
    expect(meta.aiHealth).toBeNull();
    expect(isAiHealthVerified(baseOpenAiConfig, await getAiHealth())).toBe(false);

    // Verify connection
    const verified = await recordAiHealthSuccess(baseOpenAiConfig, 1_700_000_000_000);
    expect(verified.healthStatus).toBe('healthy');
    expect(verified.verifiedAt).toBe(1_700_000_000_000);
    expect(await db.localHandles.get(AI_HEALTH_HANDLE_ID)).toBeDefined();

    meta = await loadLibraryMeta();
    expect(meta.aiVerified).toBe(true);
    expect(meta.aiHealth?.healthStatus).toBe('healthy');

    // Saving identical secret preserves verification
    await saveAiSecret({ ...baseOpenAiConfig, apiKey: `  ${baseOpenAiConfig.apiKey}  ` });
    expect((await loadLibraryMeta()).aiVerified).toBe(true);

    // Changing apiKey invalidates immediately
    await saveAiSecret({ ...baseOpenAiConfig, apiKey: 'sk-rotated-key-111' });
    expect(await getAiHealth()).toBeNull();
    expect((await loadLibraryMeta()).aiVerified).toBe(false);

    // Re-verify then change model -> invalidates
    const rotated = { ...baseOpenAiConfig, apiKey: 'sk-rotated-key-111' };
    await recordAiHealthSuccess(rotated, 1_700_000_010_000);
    expect((await loadLibraryMeta()).aiVerified).toBe(true);
    await saveAiSecret({ ...rotated, model: 'gpt-4o' });
    expect(await getAiHealth()).toBeNull();
    expect((await loadLibraryMeta()).aiVerified).toBe(false);

    // Re-verify then change baseUrl -> invalidates
    const reModel = { ...rotated, model: 'gpt-4o' };
    await recordAiHealthSuccess(reModel, 1_700_000_020_000);
    await saveAiSecret({ ...reModel, baseUrl: 'https://openrouter.ai/api/v1' });
    expect(await getAiHealth()).toBeNull();

    // Re-verify then change provider -> invalidates
    const reUrl = { ...reModel, baseUrl: 'https://openrouter.ai/api/v1' };
    await recordAiHealthSuccess(reUrl, 1_700_000_030_000);
    await saveAiSecret({ provider: 'anthropic', apiKey: 'sk-ant-1', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-3-5-haiku-latest' });
    expect(await getAiHealth()).toBeNull();

    // Re-verify and seed lens cache, then clearAiSecret removes both health & cache
    const antConfig: AiConfig = {
      provider: 'anthropic',
      apiKey: 'sk-ant-1',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3-5-haiku-latest',
    };
    await recordAiHealthSuccess(antConfig, 1_700_000_040_000);
    await saveCachedBoardLens({
      scopeKey: 'all',
      fingerprint: 'abc',
      generatedAt: 1_700_000_040_000,
      groups: [],
      itemNotes: {},
    });
    expect(await db.localHandles.get(AI_BOARD_LENS_CACHE_HANDLE_ID)).toBeDefined();

    await clearAiSecret();
    expect(await getAiHealth()).toBeNull();
    expect(await db.localHandles.get(AI_BOARD_LENS_CACHE_HANDLE_ID)).toBeUndefined();
    expect((await loadLibraryMeta()).aiConfigured).toBe(false);
    expect((await loadLibraryMeta()).aiVerified).toBe(false);
  });

  it('sanitizes apiKey in recordAiHealthFailure, preserves verifiedAt on transient errors, and invalidates on auth failure', async () => {
    await recordAiHealthSuccess(baseOpenAiConfig, 1_700_000_000_000);

    // Transient rate-limit error preserves verifiedAt and strips raw key + truncates
    const longDetail = `Rate limited for key ${baseOpenAiConfig.apiKey} with Authorization Bearer ${baseOpenAiConfig.apiKey} ${'x'.repeat(240)}`;
    const rateLimited = await recordAiHealthFailure(baseOpenAiConfig, 'AI_RATE_LIMITED', longDetail, 1_700_000_005_000);
    expect(rateLimited.verifiedAt).toBe(1_700_000_000_000);
    expect(rateLimited.healthStatus).toBe('rate_limited');
    expect(rateLimited.errorCode).toBe('AI_RATE_LIMITED');
    expect(rateLimited.errorDetail).not.toContain(baseOpenAiConfig.apiKey);
    expect(rateLimited.errorDetail!.length).toBeLessThanOrEqual(160);
    expect(isAiHealthVerified(baseOpenAiConfig, rateLimited)).toBe(true);

    // Auth failure invalidates verifiedAt
    const authFailed = await recordAiHealthFailure(baseOpenAiConfig, 'AI_AUTH_FAILED', `Invalid key ${baseOpenAiConfig.apiKey}`, 1_700_000_010_000);
    expect(authFailed.verifiedAt).toBeNull();
    expect(authFailed.healthStatus).toBe('auth_failed');
    expect(authFailed.errorDetail).not.toContain(baseOpenAiConfig.apiKey);
    expect(isAiHealthVerified(baseOpenAiConfig, authFailed)).toBe(false);

    await clearAiHealth();
    expect(await getAiHealth()).toBeNull();
  });

  it('probeAiHealthLightweight uses GET /models with zero /chat/completions calls and handles provider specifics', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ data: [{ id: 'gpt-4o-mini' }] }, 200))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Not found' } }, 404))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Insufficient Balance' } }, 402))
      .mockResolvedValueOnce(jsonResponse({ error: { message: 'Invalid API key' } }, 401));
    vi.stubGlobal('fetch', fetchMock);

    const okRes = await probeAiHealthLightweight(baseOpenAiConfig);
    expect(okRes).toEqual({ ok: true, zeroToken: true });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/models');
    expect(url).not.toContain('/chat/completions');
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('omit');
    expect(init.referrerPolicy).toBe('no-referrer');

    const notFoundRes = await probeAiHealthLightweight(baseOpenAiConfig);
    expect(notFoundRes).toEqual({ ok: true, zeroToken: true, skipped: true });

    const quotaRes = await probeAiHealthLightweight(baseOpenAiConfig);
    expect(quotaRes).toMatchObject({ ok: false, zeroToken: true, errorCode: 'AI_QUOTA_EXCEEDED' });

    const authRes = await probeAiHealthLightweight(baseOpenAiConfig);
    expect(authRes).toMatchObject({ ok: false, zeroToken: true, errorCode: 'AI_AUTH_FAILED' });

    // Anthropic and Gemini skip cleanly with 0 additional fetch calls
    const callCountBeforeSkip = fetchMock.mock.calls.length;
    expect(await probeAiHealthLightweight({
      provider: 'anthropic',
      apiKey: 'sk-ant-1',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-3-5-haiku-latest',
    })).toEqual({ ok: true, zeroToken: true, skipped: true });
    expect(await probeAiHealthLightweight({
      provider: 'gemini',
      apiKey: 'AIza-123',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-2.5-flash',
    })).toEqual({ ok: true, zeroToken: true, skipped: true });
    expect(fetchMock).toHaveBeenCalledTimes(callCountBeforeSkip);

    // Chrome Nano delegates to availability check with 0 fetch calls
    vi.stubGlobal('LanguageModel', {
      availability: vi.fn().mockResolvedValue('available'),
      create: vi.fn(),
    });
    expect(await probeAiHealthLightweight({ provider: 'chrome', apiKey: '', baseUrl: '', model: 'gemini-nano' }))
      .toEqual({ ok: true, zeroToken: true, detail: 'available' });
    expect(fetchMock).toHaveBeenCalledTimes(callCountBeforeSkip);
  });
});

describe('Chrome Built-in AI (Gemini Nano) download & environment polish', () => {
  it('reports downloadable/downloading flags, streams download progress, and destroys session in finally', async () => {
    let status = 'downloadable';
    const destroy = vi.fn();
    const create = vi.fn().mockImplementation(async (options?: { monitor?: (m: unknown) => void }) => {
      const listeners: Array<(e: { loaded?: number }) => void> = [];
      options?.monitor?.({
        addEventListener(_type: string, listener: (e: { loaded?: number }) => void) {
          listeners.push(listener);
        },
      });
      for (const listener of listeners) {
        listener({ loaded: 0.25 });
        listener({ loaded: 0.8 });
        listener({ loaded: 1 });
      }
      status = 'available';
      return { prompt: vi.fn(), destroy };
    });

    vi.stubGlobal('LanguageModel', {
      availability: vi.fn().mockImplementation(async () => status),
      create,
    });

    const before = await checkChromeNanoAvailability();
    expect(before).toMatchObject({
      available: false,
      status: 'downloadable',
      downloadable: true,
      downloading: false,
      inServiceWorker: true,
    });

    const progress: number[] = [];
    const after = await downloadChromeNanoModel(ratio => progress.push(ratio));
    expect(progress).toEqual([0.25, 0.8, 1]);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(after).toMatchObject({
      available: true,
      status: 'available',
      downloadable: false,
      downloading: false,
    });

    // When API is absent, returns unsupported cleanly
    vi.stubGlobal('LanguageModel', undefined);
    vi.stubGlobal('ai', undefined);
    expect(await downloadChromeNanoModel()).toMatchObject({
      available: false,
      status: 'unsupported',
    });
  });
});

describe('Non-destructive Board AI Lens engine and local cache', () => {
  const sampleItems: AiBoardLensItemInput[] = [
    { id: 'item-1', title: 'React 19 Release', url: 'https://react.dev', summary: 'React docs', projectId: null, readState: 'unread', updatedAt: 100 },
    { id: 'item-2', title: 'Vitest Guide', url: 'https://vitest.dev', summary: 'Testing framework', projectId: null, readState: 'reading', updatedAt: 200 },
    { id: 'item-3', title: 'Kyoto Travel Map', url: 'https://example.com/kyoto', summary: 'Places to visit', projectId: 'p-1', readState: 'unread', updatedAt: 300 },
  ];

  it('drops hallucinated IDs, deduplicates items, places ungrouped items in fallback bucket, and never mutates DB', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            groups: [
              {
                title: 'Frontend Tooling',
                reason: 'Core web engineering docs',
                itemIds: ['item-1', 'item-999-hallucinated', 'item-1'],
              },
              {
                title: 'Duplicate Only Group',
                reason: 'Should be skipped because item-1 is already assigned',
                itemIds: ['item-1', 'ghost-id'],
              },
            ],
            itemNotes: [
              { itemId: 'item-1', summary: 'Official React 19 release overview.', reason: 'Core frontend library' },
              { itemId: 'item-999-hallucinated', summary: 'Should be dropped', reason: 'Fake' },
            ],
          }),
        },
      }],
    })));

    const plan = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'project:all',
      items: sampleItems,
      language: 'en',
    });

    expect(plan.scopeKey).toBe('project:all');
    expect(plan.fingerprint).toBe(computeBoardLensFingerprint(sampleItems, 'en'));
    expect(plan.groups).toEqual([
      {
        id: 'lens-group-1',
        title: 'Frontend Tooling',
        reason: 'Core web engineering docs',
        itemIds: ['item-1'],
      },
      {
        id: 'lens-group-other',
        title: 'Other pages',
        reason: 'Remaining pages not placed into a specific thematic group',
        itemIds: ['item-2', 'item-3'],
      },
    ]);
    expect(plan.itemNotes).toEqual({
      'item-1': {
        summary: 'Official React 19 release overview.',
        reason: 'Core frontend library',
      },
    });

    // Zero writes to primary DB tables
    expect(await db.items.count()).toBe(0);
    expect(await db.projects.count()).toBe(0);
    expect(await db.boardGroups.count()).toBe(0);
  });

  it('uses Chinese fallback title for ungrouped items when language is zh-CN', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            groups: [{ title: '前端框架', reason: '前端相关文档', itemIds: ['item-1'] }],
            itemNotes: [],
          }),
        },
      }],
    })));

    const plan = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'project:p-1',
      items: sampleItems,
      language: 'zh-CN',
    });
    expect(plan.groups[1]).toMatchObject({
      id: 'lens-group-other',
      title: '其他相关',
      itemIds: ['item-2', 'item-3'],
    });
  });

  it('hits local cache on matching fingerprint, misses on item changes, and bounds cache to 16 scopes', async () => {
    const fp1 = computeBoardLensFingerprint(sampleItems, 'en');
    const plan = {
      scopeKey: 'all',
      fingerprint: fp1,
      generatedAt: 1_700_000_000_000,
      groups: [{ id: 'lens-group-1', title: 'Tech', reason: 'Docs', itemIds: ['item-1', 'item-2', 'item-3'] }],
      itemNotes: { 'item-1': { summary: 'Cached summary' } },
    };

    await saveCachedBoardLens(plan);
    expect(await getCachedBoardLens('all', fp1)).toEqual(plan);

    // Changing any item's updatedAt or title changes fingerprint -> cache miss
    const updatedItems = sampleItems.map(item => (item.id === 'item-1' ? { ...item, updatedAt: 999 } : item));
    const fp2 = computeBoardLensFingerprint(updatedItems, 'en');
    expect(fp2).not.toBe(fp1);
    expect(await getCachedBoardLens('all', fp2)).toBeNull();

    // Order of items does not change fingerprint
    const reversedFp = computeBoardLensFingerprint([...sampleItems].reverse(), 'en');
    expect(reversedFp).toBe(fp1);

    // Bounded to 16 most recent scopes
    for (let i = 0; i < 20; i++) {
      await saveCachedBoardLens({
        ...plan,
        scopeKey: `scope-${i}`,
        fingerprint: `fp-${i}`,
        generatedAt: 1_700_000_100_000 + i * 1_000,
      });
    }
    expect(await getCachedBoardLens('scope-0', 'fp-0')).toBeNull();
    expect(await getCachedBoardLens('scope-19', 'fp-19')).not.toBeNull();

    await clearCachedBoardLens('scope-19');
    expect(await getCachedBoardLens('scope-19', 'fp-19')).toBeNull();

    await clearCachedBoardLens();
    expect(await db.localHandles.get(AI_BOARD_LENS_CACHE_HANDLE_ID)).toBeUndefined();
  });

  it('registers new AI diagnostic detail codes', () => {
    expect(isDiagnosticCode('ai', 'quota-exceeded')).toBe(true);
    expect(isDiagnosticCode('ai', 'context-too-long')).toBe(true);
    expect(isDiagnosticCode('ai', 'board-lens')).toBe(true);
    expect(isDiagnosticCode('ai', 'health-probe')).toBe(true);
  });
});
