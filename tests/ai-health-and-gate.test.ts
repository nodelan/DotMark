import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_BOARD_LENS_CACHE_HANDLE_ID,
  AI_HEALTH_HANDLE_ID,
  buildBoardLensMessages,
  clearAiHealth,
  clearCachedBoardLens,
  computeAiConfigFingerprint,
  computeBoardLensFingerprint,
  createAiProvider,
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
  type AiBoardLensPlan,
  type AiBoardLensProjectInput,
  type AiConfig,
  type AiProviderKind,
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
      scopeKey: 'ai-perspective',
      fingerprint: 'abc',
      generatedAt: 1_700_000_040_000,
      existingAssignments: {},
      virtualFolders: [],
      itemNotes: {},
    });
    expect(await db.localHandles.get(AI_BOARD_LENS_CACHE_HANDLE_ID)).toBeDefined();

    // Legacy 'chrome' provider is rejected cleanly by saveAiSecret
    await expect(saveAiSecret({
      provider: 'chrome' as unknown as AiProviderKind,
      apiKey: '',
      baseUrl: '',
      model: 'gemini-nano',
    })).rejects.toThrow('INVALID_AI_PROVIDER');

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

    // Coding Plan presets that do not expose GET /models skip cleanly with 0 fetch calls
    expect(await probeAiHealthLightweight({
      provider: 'openai',
      apiKey: 'id.secret-zhipu',
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      model: 'glm-5.3-flash',
    })).toEqual({ ok: true, zeroToken: true, skipped: true });
    expect(await probeAiHealthLightweight({
      provider: 'openai',
      apiKey: 'ark-key-123',
      baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
      model: 'ark-code-latest',
    })).toEqual({ ok: true, zeroToken: true, skipped: true });
    expect(fetchMock).toHaveBeenCalledTimes(callCountBeforeSkip);

    // HTTP 501 Not Implemented on GET /models also skips cleanly
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'Not implemented' } }, 501));
    expect(await probeAiHealthLightweight(baseOpenAiConfig)).toEqual({ ok: true, zeroToken: true, skipped: true });

    // Legacy 'chrome' config fails cleanly as AI_NOT_CONFIGURED with 0 fetch calls
    expect(await probeAiHealthLightweight({
      provider: 'chrome' as unknown as AiProviderKind,
      apiKey: '',
      baseUrl: '',
      model: 'gemini-nano',
    })).toMatchObject({ ok: false, zeroToken: true, errorCode: 'AI_NOT_CONFIGURED' });
    expect(fetchMock).toHaveBeenCalledTimes(callCountBeforeSkip + 1);
  });
});

describe('Non-destructive Board AI Perspective engine and local cache', () => {
  const sampleProjects: AiBoardLensProjectInput[] = [
    { id: 'proj-eng', name: 'Engineering', description: 'Web dev & tooling' },
    { id: 'proj-travel', name: 'Travel', description: 'Trips and itineraries' },
  ];

  const sampleItems: AiBoardLensItemInput[] = [
    { id: 'item-1', title: 'React 19 Release', url: 'https://react.dev', summary: 'React docs', projectId: null, readState: 'unread', updatedAt: 100 },
    { id: 'item-2', title: 'Vitest Guide', url: 'https://vitest.dev', summary: 'Testing framework', projectId: null, readState: 'reading', updatedAt: 200 },
    { id: 'item-3', title: 'Kyoto Travel Map', url: 'https://example.com/kyoto', summary: 'Places to visit', projectId: null, readState: 'unread', updatedAt: 300 },
    { id: 'item-4', title: 'Liquid Glass UI Spec', url: 'https://example.com/glass', summary: 'Design language', projectId: null, readState: 'unread', updatedAt: 400 },
    { id: 'item-5', title: 'Typography Scale', url: 'https://example.com/type', summary: 'Font hierarchy', projectId: null, readState: 'unread', updatedAt: 500 },
  ];

  it('returns an empty plan with 0 fetch calls when there are 0 unsorted items', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const plan = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'ai-perspective',
      items: [],
      projects: sampleProjects,
      language: 'en',
    });

    expect(fetchMock).toHaveBeenCalledTimes(0);
    expect(plan).toMatchObject({
      scopeKey: 'ai-perspective',
      fingerprint: computeBoardLensFingerprint([], sampleProjects, 'en'),
      existingAssignments: {},
      virtualFolders: [],
      itemNotes: {},
    });
  });

  it('prefers existing projects via short aliases and name matching, creates cohesive virtualFolders, ensures 100% coverage, and never mutates DB', async () => {
    const built = buildBoardLensMessages(sampleItems, sampleProjects, 'en');
    expect(built.itemAliasMap.get('I1')).toBe('item-1');
    expect(built.projectAliasMap.get('P1')).toEqual(sampleProjects[0]);
    expect(JSON.parse(built.messages[1]!.content)).toMatchObject({
      projects: [
        { id: 'P1', name: 'Engineering', description: 'Web dev & tooling' },
        { id: 'P2', name: 'Travel', description: 'Trips and itineraries' },
      ],
      items: expect.arrayContaining([
        expect.objectContaining({ id: 'I1', title: 'React 19 Release' }),
        expect.objectContaining({ id: 'I5', title: 'Typography Scale' }),
      ]),
    });

    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              // Short alias P1
              { itemId: 'I1', projectId: 'P1', reason: 'React web framework' },
              // Bracketed alias [I2] + case-insensitive existing project name in newFolderName
              { itemId: '[I2]', projectId: null, newFolderName: 'engineering', reason: 'Testing tool' },
              // Raw UUIDs
              { itemId: 'item-3', projectId: 'proj-travel', reason: 'Japan trip' },
              // Unmatched item -> new virtual folder
              { itemId: 'I4', projectId: null, newFolderName: 'Design Systems', reason: 'UI specs' },
              // Case-insensitive dedup + placeholder projectId "new" -> merges into Design Systems
              { itemId: 'I5', projectId: 'new', newFolderName: 'design systems', reason: 'Typography' },
              // Hallucinated & duplicate IDs -> ignored
              { itemId: 'I99', projectId: 'P1', reason: 'Fake' },
              { itemId: 'I1', projectId: 'P2', reason: 'Duplicate' },
            ],
            folderReasons: [
              { name: 'Design Systems', reason: 'Visual & typography references' },
            ],
          }),
        },
      }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const plan = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'ai-perspective',
      items: sampleItems,
      projects: sampleProjects,
      language: 'en',
    });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body)).max_tokens).toBe(4_096);

    expect(plan.scopeKey).toBe('ai-perspective');
    expect(plan.fingerprint).toBe(computeBoardLensFingerprint(sampleItems, sampleProjects, 'en'));
    expect(plan.existingAssignments).toEqual({
      'item-1': 'proj-eng',
      'item-2': 'proj-eng',
      'item-3': 'proj-travel',
    });
    expect(plan.virtualFolders).toEqual([
      {
        id: 'ai-folder-1',
        name: 'Design Systems',
        reason: 'Visual & typography references',
        itemIds: ['item-4', 'item-5'],
      },
    ]);
    expect(plan.itemNotes['item-1']).toEqual({ reason: 'React web framework' });
    expect(plan.itemNotes['item-4']).toEqual({ reason: 'UI specs' });

    // Zero writes to primary DB tables
    expect(await db.items.count()).toBe(0);
    expect(await db.projects.count()).toBe(0);
    expect(await db.boardGroups.count()).toBe(0);
  });

  it('never generates catch-all/triage folders, leaves omitted or disallowed items untouched in Inbox, and drops >5 singleton folders instead of creating Other Projects', async () => {
    // Case A: LLM returns disallowed triage/catch-all folder names ('待整理收藏', '【未整理】', 'null') or omits items -> stay untouched (no fallback folder)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', projectId: 'P1', reason: '工程文档' },
              { itemId: 'I2', projectId: null, newFolderName: '待整理收藏' },
              { itemId: 'I3', projectId: null, newFolderName: '【未整理】' },
            ],
          }),
        },
      }],
    })));

    const zhPlan = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'ai-perspective',
      items: sampleItems.slice(0, 3),
      projects: sampleProjects,
      language: 'zh-CN',
    });
    expect(zhPlan.existingAssignments).toEqual({ 'item-1': 'proj-eng' });
    expect(zhPlan.virtualFolders).toEqual([]);
    expect(zhPlan.evaluatedItemIds).toEqual(['item-1', 'item-2', 'item-3']);

    // Case B: LLM fragments 7 items into 7 tiny 1-item folders -> keeps at most 5 singletons and leaves excess items untouched (never creates 'Other Projects')
    const sevenItems: AiBoardLensItemInput[] = Array.from({ length: 7 }, (_, i) => ({
      id: `u-${i + 1}`,
      title: `Topic ${i + 1}`,
      url: `https://example.com/${i + 1}`,
      summary: `Summary ${i + 1}`,
      projectId: null,
      readState: 'unread',
      updatedAt: 100 + i,
    }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: sevenItems.map((_, i) => ({
              itemId: `I${i + 1}`,
              projectId: null,
              newFolderName: `Folder ${i + 1}`,
            })),
          }),
        },
      }],
    })));

    const mergedPlan = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'ai-perspective',
      items: sevenItems,
      projects: [],
      language: 'en',
    });
    const singletonCount = mergedPlan.virtualFolders.filter(f => f.itemIds.length === 1).length;
    expect(singletonCount).toBe(5);
    expect(mergedPlan.virtualFolders.find(f => f.name === 'Other Projects')).toBeUndefined();
    expect(mergedPlan.virtualFolders.flatMap(f => f.itemIds)).toEqual(['u-1', 'u-2', 'u-3', 'u-4', 'u-5']);

    // Case C: Omitted items are NOT forcibly stuffed into an unrelated virtual folder
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              { itemId: 'I1', projectId: null, newFolderName: 'Design' },
              { itemId: 'I2', projectId: null, newFolderName: 'Design' },
              { itemId: 'I3', projectId: null, newFolderName: 'Finance' },
              // I4 and I5 omitted by LLM
            ],
          }),
        },
      }],
    })));

    const absorbedPlan = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'ai-perspective',
      items: sampleItems,
      projects: [],
      language: 'en',
    });
    expect(absorbedPlan.virtualFolders.map(f => ({ name: f.name, itemIds: f.itemIds }))).toEqual([
      { name: 'Design', itemIds: ['item-1', 'item-2'] },
      { name: 'Finance', itemIds: ['item-3'] },
    ]);
  });

  it('assigns matching existing project sub-groups (G#) and leaves non-matching or cross-project sub-groups ungrouped', async () => {
    const projectsWithGroups: AiBoardLensProjectInput[] = [
      {
        id: 'proj-eng',
        name: 'Engineering',
        groups: [
          { id: 'grp-frameworks', name: 'Frameworks' },
          { id: 'grp-perf', name: 'Performance' },
        ],
      },
      {
        id: 'proj-design',
        name: 'Design',
        groups: [{ id: 'grp-tokens', name: 'Tokens' }],
      },
    ];

    const fpWithGroups = computeBoardLensFingerprint(sampleItems.slice(0, 3), projectsWithGroups, 'en');
    const fpWithoutGroups = computeBoardLensFingerprint(sampleItems.slice(0, 3), sampleProjects, 'en');
    expect(fpWithGroups).not.toBe(fpWithoutGroups);

    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse({
      choices: [{
        message: {
          content: JSON.stringify({
            assignments: [
              // Valid G1 alias belonging to P1 -> assigned to grp-frameworks
              { itemId: 'I1', projectId: 'P1', groupId: 'G1', reason: 'React framework docs' },
              // Non-existent group name -> must stay ungrouped (omitted from existingGroupAssignments)
              { itemId: 'I2', projectId: 'P1', groupId: null, groupName: 'Invented Group', reason: 'TypeScript ref' },
              // Cross-project group G3 (belongs to P2, not P1) -> must be rejected and stay ungrouped
              { itemId: 'I3', projectId: 'P1', groupId: 'G3', reason: 'Wrong project group' },
            ],
          }),
        },
      }],
    }));
    vi.stubGlobal('fetch', fetchMock);

    const plan = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'ai-perspective',
      items: sampleItems.slice(0, 3),
      projects: projectsWithGroups,
      language: 'en',
    });

    expect(plan.existingAssignments).toEqual({
      'item-1': 'proj-eng',
      'item-2': 'proj-eng',
      'item-3': 'proj-eng',
    });
    expect(plan.existingGroupAssignments).toEqual({
      'item-1': 'grp-frameworks',
    });

    await saveCachedBoardLens(plan);
    const cached = await getCachedBoardLens('ai-perspective', plan.fingerprint);
    expect(cached?.existingGroupAssignments).toEqual({ 'item-1': 'grp-frameworks' });
  });

  it('gracefully handles alternate moves/groups keys from quirky models', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              moves: [
                { itemId: 'I1', toProjectId: 'P1', toProjectName: 'Engineering', reason: 'React' },
                { itemId: 'I2', toProjectId: null, toProjectName: 'Design', reason: 'UI' },
              ],
            }),
          },
        }],
      }))
      .mockResolvedValueOnce(jsonResponse({
        choices: [{
          message: {
            content: JSON.stringify({
              groups: [
                { name: 'Engineering', reason: 'Dev docs', itemIds: ['I1'] },
                { title: 'UI Specs', reason: 'Visuals', itemIds: ['I2'] },
              ],
            }),
          },
        }],
      })));

    const twoItems = sampleItems.slice(0, 2);
    const fromMoves = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'ai-perspective',
      items: twoItems,
      projects: sampleProjects,
      language: 'en',
    });
    expect(fromMoves.existingAssignments).toEqual({ 'item-1': 'proj-eng' });
    expect(fromMoves.virtualFolders).toEqual([
      { id: 'ai-folder-1', name: 'Design', reason: 'UI', itemIds: ['item-2'] },
    ]);

    const fromGroups = await generateBoardLens(baseOpenAiConfig, {
      scopeKey: 'ai-perspective',
      items: twoItems,
      projects: sampleProjects,
      language: 'en',
    });
    expect(fromGroups.existingAssignments).toEqual({ 'item-1': 'proj-eng' });
    expect(fromGroups.virtualFolders).toEqual([
      { id: 'ai-folder-1', name: 'UI Specs', reason: 'Visuals', itemIds: ['item-2'] },
    ]);
  });

  it('safely ignores legacy v0.1.73 cache shape, hits on matching (items, projects, language) fingerprint, and bounds cache to 16 scopes', async () => {
    const fp1 = computeBoardLensFingerprint(sampleItems, sampleProjects, 'en');

    // Seed legacy v0.1.73 cache shape ({ groups, itemNotes }) -> must safely miss
    await db.localHandles.put({
      id: AI_BOARD_LENS_CACHE_HANDLE_ID,
      value: JSON.stringify({
        'ai-perspective': {
          scopeKey: 'ai-perspective',
          fingerprint: fp1,
          generatedAt: 1_700_000_000_000,
          groups: [{ id: 'lens-group-1', title: 'Old', reason: 'Legacy', itemIds: ['item-1'] }],
          itemNotes: {},
        },
      }),
    });
    expect(await getCachedBoardLens('ai-perspective', fp1)).toBeNull();

    const plan: AiBoardLensPlan = {
      scopeKey: 'ai-perspective',
      fingerprint: fp1,
      generatedAt: 1_700_000_000_000,
      existingAssignments: { 'item-1': 'proj-eng' },
      virtualFolders: [{ id: 'ai-folder-1', name: 'Design', reason: 'UI', itemIds: ['item-4', 'item-5'] }],
      itemNotes: { 'item-1': { reason: 'Cached rationale' } },
    };

    await saveCachedBoardLens(plan);
    expect(await getCachedBoardLens('ai-perspective', fp1)).toEqual(plan);

    // Changing only volatile updatedAt preserves fingerprint (cache hit!); changing title or adding items changes fingerprint.
    const churnedItems = sampleItems.map(item => (item.id === 'item-1' ? { ...item, updatedAt: 999 } : item));
    expect(computeBoardLensFingerprint(churnedItems, sampleProjects, 'en')).toBe(fp1);
    const updatedItems = sampleItems.map(item => (item.id === 'item-1' ? { ...item, title: 'Renamed Item' } : item));
    const fp2 = computeBoardLensFingerprint(updatedItems, sampleProjects, 'en');
    expect(fp2).not.toBe(fp1);
    expect(await getCachedBoardLens('ai-perspective', fp2)).toBeNull();

    // Changing any project name or adding a project changes fingerprint -> cache miss
    const renamedProjects = sampleProjects.map(p => (p.id === 'proj-eng' ? { ...p, name: 'Platform' } : p));
    const fp3 = computeBoardLensFingerprint(sampleItems, renamedProjects, 'en');
    expect(fp3).not.toBe(fp1);
    expect(await getCachedBoardLens('ai-perspective', fp3)).toBeNull();

    // Order of items and projects does not change fingerprint
    const reversedFp = computeBoardLensFingerprint([...sampleItems].reverse(), [...sampleProjects].reverse(), 'en');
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
