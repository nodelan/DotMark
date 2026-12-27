import { useEffect, useId, useRef, useState } from 'react';
import {
  AI_PRESETS,
  findAiPresetByConfig,
  getAiPresetById,
  hasAiHostPermission,
  isAiConfigReady,
  isAiModelsEndpointReady,
  isLocalhostUrl,
  listAiModels,
  normalizeAiConfig,
  requestAiHostPermission,
  type AiListModelsConfig,
  type AiListModelsResult,
  type AiPresetId,
} from '../core/ai/config';
import {
  computeAiConfigFingerprint, getAiHealth, isAiHealthVerified, probeAiHealthLightweight,
  recordAiHealthFailure, recordAiHealthSuccess, type AiHealthProbeResult, type AiHealthRecord, type AiHealthStatus,
} from '../core/ai/health';
import type { AiConfig, AiErrorCode, AiProviderKind } from '../core/ai/types';
import { changeSettings, clearAiSecret, getAiSecret, logDiagnostic, saveAiSecret } from '../core/db/library';
import type { AiLocalSecret, Language, Settings } from '../core/db/types';
import { webUrl } from '../core/sync/shared';
import { settingsMessages } from './board-messages';
import { listenEvents, useLiveSubscription, useMountedRef } from './library-hooks';
import { SegmentedChoice, SettingsDropdown, SettingsFeedbackLine, SettingsModalShell, SettingsRow } from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

const AI_PROTOCOLS: readonly AiProviderKind[] = ['openai', 'anthropic', 'gemini'];
const CLASSIFY_MODES = ['manual', 'auto'] as const;
const DEFAULT_PRESET = getAiPresetById('openai')!;
const CUSTOM_PRESET = getAiPresetById('custom')!;

type AiTestResult = { ok: boolean; errorCode?: AiErrorCode | string; detail?: string };
type RuntimeTestReply = { ok: true; data: AiTestResult } | { ok: false; error: string; detail?: string };
type RuntimeListModelsReply = { ok: true; data: AiListModelsResult } | { ok: false; error: string; detail?: string };
type ProbePayload = AiHealthProbeResult & { health?: AiHealthRecord | null };
type RuntimeProbeReply = { ok: true; data: ProbePayload } | { ok: false; error: string; detail?: string };

const ERROR_HEALTH_STATUSES = new Set<AiHealthStatus>([
  'quota_exceeded',
  'context_too_long',
  'auth_failed',
  'rate_limited',
  'unavailable',
  'network_error',
]);

function sameSecret(a: AiLocalSecret | undefined, b: AiLocalSecret | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.provider === b.provider
    && a.apiKey === b.apiKey
    && a.baseUrl === b.baseUrl
    && a.model === b.model;
}

function sameAiHealth(a: AiHealthRecord | null, b: AiHealthRecord | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.configFingerprint === b.configFingerprint
    && a.verifiedAt === b.verifiedAt
    && a.healthStatus === b.healthStatus
    && a.errorCode === b.errorCode
    && a.errorDetail === b.errorDetail
    && a.checkedAt === b.checkedAt;
}

function formatHealthClock(timestamp: number): string {
  const date = new Date(timestamp);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

async function runConnectionTest(config: AiConfig): Promise<AiTestResult> {
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'DOTMARK_AI_TEST', config }) as RuntimeTestReply | undefined;
      if (reply && typeof reply === 'object' && 'ok' in reply) {
        return reply.ok
          ? reply.data
          : { ok: false, errorCode: reply.error, detail: reply.detail || reply.error };
      }
    } catch {
      // Fall back to direct testAiConnection when the background listener is unavailable.
    }
  }
  const { testAiConnection } = await import('../core/ai/provider');
  return testAiConnection(config);
}

async function runListModels(config: AiListModelsConfig): Promise<AiListModelsResult> {
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
    try {
      const reply = await chrome.runtime.sendMessage({
        type: 'DOTMARK_AI_LIST_MODELS',
        config,
      }) as RuntimeListModelsReply | undefined;
      if (reply && typeof reply === 'object' && 'ok' in reply) {
        return reply.ok
          ? reply.data
          : { ok: false, errorCode: (reply.error as AiErrorCode) || 'AI_NETWORK_ERROR', detail: reply.detail || reply.error };
      }
    } catch {
      // Fall back to direct listAiModels when the background listener is unavailable.
    }
  }
  return listAiModels(config);
}

async function runLightweightProbe(config: AiConfig): Promise<ProbePayload> {
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'DOTMARK_AI_PROBE_HEALTH' }) as RuntimeProbeReply | undefined;
      if (reply && typeof reply === 'object' && 'ok' in reply) {
        return reply.ok
          ? reply.data
          : { ok: false, zeroToken: true, errorCode: reply.error as AiErrorCode, detail: reply.detail };
      }
    } catch {
      // Fall back to direct lightweight probe when background listener is unavailable.
    }
  }
  return probeAiHealthLightweight(config);
}

export function SettingsAi({ locale, settings }: { locale: Language; settings?: Settings }) {
  const t = settingsMessages[locale];
  const modalTitleId = useId();
  const providerId = useId();
  const protocolId = useId();
  const apiKeyId = useId();
  const baseUrlId = useId();
  const modelId = useId();
  const mountedRef = useMountedRef();
  const configureTriggerRef = useRef<HTMLButtonElement>(null);
  const dirtyRef = useRef(false);
  const featureSeqRef = useRef(0);
  const detectSeqRef = useRef(0);
  const verifiedDraftFingerprintRef = useRef('');
  const passiveProbeRanRef = useRef(false);
  const storedSecretRef = useRef<AiLocalSecret | undefined>(undefined);
  const hostPermittedRef = useRef<boolean | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [storedSecret, setStoredSecret] = useState<AiLocalSecret>();
  const [aiHealth, setAiHealth] = useState<AiHealthRecord | null>(null);
  const [presetId, setPresetId] = useState<AiPresetId>(DEFAULT_PRESET.id);
  const [provider, setProvider] = useState<AiProviderKind>(DEFAULT_PRESET.provider);
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(DEFAULT_PRESET.baseUrl);
  const [model, setModel] = useState(DEFAULT_PRESET.defaultModel);
  const [detectedModels, setDetectedModels] = useState<string[]>([]);
  const [manualModelMode, setManualModelMode] = useState(false);
  const [detectFeedback, setDetectFeedback] = useState<SettingsFeedback>();
  const [busy, setBusy] = useState<'save' | 'test' | 'clear' | 'detect'>();
  const [rechecking, setRechecking] = useState(false);
  const [recheckNotice, setRecheckNotice] = useState<SettingsFeedback>();
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const [suggestCustomFallback, setSuggestCustomFallback] = useState(false);
  const [featureFailed, setFeatureFailed] = useState(false);

  storedSecretRef.current = storedSecret;

  function resetDetectedModels() {
    detectSeqRef.current += 1;
    setDetectedModels([]);
    setManualModelMode(false);
    setDetectFeedback(undefined);
  }

  function hydrateDraft(secret?: AiLocalSecret) {
    if (!secret) {
      setPresetId(prev => (prev === DEFAULT_PRESET.id ? prev : DEFAULT_PRESET.id));
      setProvider(prev => (prev === DEFAULT_PRESET.provider ? prev : DEFAULT_PRESET.provider));
      setApiKey(prev => (prev === '' ? prev : ''));
      setBaseUrl(prev => (prev === DEFAULT_PRESET.baseUrl ? prev : DEFAULT_PRESET.baseUrl));
      setModel(prev => (prev === DEFAULT_PRESET.defaultModel ? prev : DEFAULT_PRESET.defaultModel));
      return;
    }
    const matched = findAiPresetByConfig(secret.provider, secret.baseUrl);
    const nextBaseUrl = secret.baseUrl || matched.baseUrl;
    const nextModel = secret.model || matched.defaultModel;
    setPresetId(prev => (prev === matched.id ? prev : matched.id));
    setProvider(prev => (prev === secret.provider ? prev : secret.provider));
    setApiKey(prev => (prev === (secret.apiKey ?? '') ? prev : (secret.apiKey ?? '')));
    setBaseUrl(prev => (prev === nextBaseUrl ? prev : nextBaseUrl));
    setModel(prev => (prev === nextModel ? prev : nextModel));
  }

  function openConfigModal() {
    dirtyRef.current = false;
    verifiedDraftFingerprintRef.current = isAiHealthVerified(storedSecret, aiHealth)
      ? computeAiConfigFingerprint(storedSecret)
      : '';
    resetDetectedModels();
    hydrateDraft(storedSecret);
    setFeedback(undefined);
    setSuggestCustomFallback(false);
    setModalOpen(true);
  }

  function closeConfigModal() {
    detectSeqRef.current += 1;
    setModalOpen(false);
  }

  useLiveSubscription(getAiSecret, [], {
    onNext: secret => {
      const changed = !sameSecret(storedSecretRef.current, secret);
      storedSecretRef.current = secret;
      if (changed) setStoredSecret(secret);
      if (!dirtyRef.current && changed) hydrateDraft(secret);
    },
  });

  useLiveSubscription(getAiHealth, [], {
    onNext: next => setAiHealth(prev => (sameAiHealth(prev, next) ? prev : next)),
  });

  const configured = isAiConfigReady(storedSecret);
  const verified = isAiHealthVerified(storedSecret, aiHealth);
  const storedFingerprint = storedSecret ? computeAiConfigFingerprint(storedSecret) : '';
  const matchingHealth = configured && aiHealth && storedFingerprint && aiHealth.configFingerprint === storedFingerprint
    ? aiHealth
    : null;
  const effectiveHealthStatus: AiHealthStatus = matchingHealth
    ? matchingHealth.healthStatus
    : 'unverified';

  const currentPreset = getAiPresetById(presetId) ?? CUSTOM_PRESET;
  const isCustom = currentPreset.id === 'custom';
  const trimmedBaseUrl = baseUrl.trim();
  const trimmedModel = model.trim();
  const customBaseUrlReady = !isCustom || Boolean(trimmedBaseUrl && webUrl(trimmedBaseUrl));
  const draftReady = customBaseUrlReady
    && trimmedModel.length > 0
    && isAiConfigReady({ provider, apiKey, baseUrl, model });
  const endpointConfig: AiListModelsConfig = {
    provider,
    apiKey: apiKey.trim(),
    baseUrl: trimmedBaseUrl || currentPreset.baseUrl,
  };
  const canDetectModels = customBaseUrlReady && isAiModelsEndpointReady(endpointConfig);
  const showLocalOptional = (!isCustom && !currentPreset.requiresApiKey)
    || (provider === 'openai' && isLocalhostUrl(baseUrl));
  const usingModelDropdown = detectedModels.length > 0 && !manualModelMode;

  const storedPreset = configured && storedSecret
    ? findAiPresetByConfig(storedSecret.provider, storedSecret.baseUrl)
    : undefined;
  const storedProviderLabel = storedPreset && storedPreset.id !== 'custom'
    ? t.aiPresets[storedPreset.id]
    : storedSecret
      ? `${t.aiPresets.custom} (${t.aiProviders[storedSecret.provider]})`
      : '';
  const connectionDescription = configured && storedSecret
    ? `${storedProviderLabel} · ${storedSecret.model}`
    : t.aiDescription;
  const statusBadgeText = verified
    ? t.aiConnectedBadge
    : configured
      ? t.aiUnverifiedBadge
      : t.aiNotConfiguredBadge;

  // Keep cached host-permission flag synced so Recheck can invoke permissions.request synchronously in the click turn when needed.
  useEffect(() => {
    const secret = storedSecretRef.current;
    if (!storedFingerprint || !secret) {
      hostPermittedRef.current = null;
      return;
    }
    let stale = false;
    const normalized = normalizeAiConfig(secret);
    const syncPermission = () => {
      void hasAiHostPermission(normalized).then(allowed => {
        if (!stale) hostPermittedRef.current = allowed;
      }).catch(() => {
        if (!stale) hostPermittedRef.current = false;
      });
    };
    syncPermission();
    const stop = listenEvents(
      [globalThis.chrome?.permissions?.onAdded, globalThis.chrome?.permissions?.onRemoved],
      syncPermission,
    );
    return () => {
      stale = true;
      stop();
    };
  }, [storedFingerprint]);

  // One-time silent zero-token passive probe on Settings mount (strictly for verified openai endpoints that support /models).
  const passiveProbeKey = storedSecret && verified
    && storedSecret.provider === 'openai'
    && (!storedPreset || storedPreset.id === 'custom' || storedPreset.supportsModelList)
    && aiHealth?.healthStatus !== 'quota_exceeded'
    && aiHealth?.healthStatus !== 'context_too_long'
    ? storedFingerprint
    : '';

  useEffect(() => {
    if (!passiveProbeKey || passiveProbeRanRef.current) return;
    const secretSnapshot = storedSecretRef.current;
    if (!secretSnapshot || !isAiConfigReady(secretSnapshot)) return;
    passiveProbeRanRef.current = true;
    let cancelled = false;
    void (async () => {
      const normalized = normalizeAiConfig(secretSnapshot);
      const allowed = await hasAiHostPermission(normalized);
      if (cancelled || !mountedRef.current) return;
      hostPermittedRef.current = allowed;
      if (!allowed) return;
      const probe = await runLightweightProbe(normalized);
      if (cancelled || !mountedRef.current) return;
      if (probe.health !== undefined) {
        setAiHealth(prev => (sameAiHealth(prev, probe.health!) ? prev : probe.health!));
      } else if (!probe.ok && probe.errorCode) {
        const updated = await recordAiHealthFailure(normalized, probe.errorCode, probe.detail);
        if (!cancelled && mountedRef.current) {
          setAiHealth(prev => (sameAiHealth(prev, updated) ? prev : updated));
        }
      } else if (probe.ok && !probe.skipped) {
        const latest = await getAiHealth();
        if (cancelled || !mountedRef.current) return;
        const hasCompletionFailure = latest?.healthStatus === 'quota_exceeded' || latest?.healthStatus === 'context_too_long';
        if (isAiHealthVerified(secretSnapshot, latest) && !hasCompletionFailure) {
          const updated = await recordAiHealthSuccess(normalized);
          if (!cancelled && mountedRef.current) {
            setAiHealth(prev => (sameAiHealth(prev, updated) ? prev : updated));
          }
        }
      }
    })().catch(() => {});
    return () => { cancelled = true; };
  }, [passiveProbeKey, mountedRef]);

  function markDraftModified() {
    dirtyRef.current = true;
    verifiedDraftFingerprintRef.current = '';
    setFeedback(undefined);
    setSuggestCustomFallback(false);
  }

  function handleSwitchToCustom() {
    dirtyRef.current = true;
    verifiedDraftFingerprintRef.current = '';
    resetDetectedModels();
    setFeedback(undefined);
    setSuggestCustomFallback(false);
    setPresetId('custom');
  }

  function handlePresetChange(nextId: AiPresetId) {
    const nextPreset = getAiPresetById(nextId) ?? CUSTOM_PRESET;
    const wasCustom = presetId === 'custom';
    markDraftModified();
    resetDetectedModels();
    setPresetId(nextPreset.id);
    if (nextPreset.id === 'custom') {
      if (!wasCustom) {
        setBaseUrl('');
        setModel('');
      }
      return;
    }
    setProvider(nextPreset.provider);
    setBaseUrl(nextPreset.baseUrl);
    setModel(nextPreset.defaultModel);
  }

  function handleProtocolChange(next: AiProviderKind) {
    markDraftModified();
    resetDetectedModels();
    setProvider(next);
  }

  function handleBaseUrlChange(next: string) {
    markDraftModified();
    resetDetectedModels();
    setBaseUrl(next);
  }

  function testErrorFeedbackText(result: AiTestResult): string {
    switch (result.errorCode) {
      case 'AI_PERMISSION_DENIED':
        return t.aiPermissionDenied;
      case 'AI_QUOTA_EXCEEDED':
        return t.aiHealthQuotaExceeded;
      case 'AI_CONTEXT_TOO_LONG':
        return t.aiHealthContextTooLong;
      case 'AI_AUTH_FAILED':
        return t.aiHealthAuthFailed;
      case 'AI_RATE_LIMITED':
        return t.aiHealthRateLimited;
      default:
        return t.aiTestFailed(result.detail || result.errorCode);
    }
  }

  function detectErrorFeedbackText(errorCode?: AiErrorCode): string {
    switch (errorCode) {
      case 'AI_PERMISSION_DENIED':
        return t.aiPermissionDenied;
      case 'AI_AUTH_FAILED':
        return t.aiModelsDetectAuthFailed;
      case 'AI_QUOTA_EXCEEDED':
        return t.aiHealthQuotaExceeded;
      case 'AI_RATE_LIMITED':
        return t.aiHealthRateLimited;
      case 'AI_NETWORK_ERROR':
      case 'AI_TIMEOUT':
        return t.aiModelsDetectNetworkFailed;
      default:
        return t.aiModelsDetectUnsupported;
    }
  }

  async function handleDetectModels() {
    if (busy || !canDetectModels) return;
    const requestConfig: AiListModelsConfig = {
      provider,
      apiKey: apiKey.trim(),
      baseUrl: trimmedBaseUrl || currentPreset.baseUrl,
    };
    const presetDefaultModel = currentPreset.defaultModel;
    const currentModel = trimmedModel;
    // Request optional host permission synchronously in the click turn to preserve MV3 user gesture.
    const permissionPromise = requestAiHostPermission(requestConfig);
    const seq = ++detectSeqRef.current;
    setBusy('detect');
    setDetectFeedback(undefined);
    setFeedback(undefined);
    setSuggestCustomFallback(false);
    try {
      const granted = await permissionPromise;
      if (!mountedRef.current || seq !== detectSeqRef.current) return;
      if (!granted) {
        setDetectedModels([]);
        setManualModelMode(false);
        setDetectFeedback({ kind: 'error', text: t.aiPermissionDenied });
        void logDiagnostic('ai', 'permission-denied');
        return;
      }
      const result = await runListModels(requestConfig);
      if (!mountedRef.current || seq !== detectSeqRef.current) return;
      if (result.ok && result.models.length > 0) {
        setDetectedModels(result.models);
        setManualModelMode(false);
        setSuggestCustomFallback(false);
        if (!result.models.includes(currentModel)) {
          const preferred = presetDefaultModel && result.models.includes(presetDefaultModel)
            ? presetDefaultModel
            : result.models[0]!;
          markDraftModified();
          setModel(preferred);
        }
        setDetectFeedback({ kind: 'ok', text: t.aiModelsDetected(result.models.length) });
      } else if (result.ok) {
        setDetectedModels([]);
        setManualModelMode(false);
        if (!isCustom) setSuggestCustomFallback(true);
        setDetectFeedback({ kind: 'error', text: t.aiModelsEmpty });
      } else {
        setDetectedModels([]);
        setManualModelMode(false);
        if (!isCustom && result.errorCode !== 'AI_PERMISSION_DENIED') setSuggestCustomFallback(true);
        setDetectFeedback({ kind: 'error', text: detectErrorFeedbackText(result.errorCode) });
      }
    } catch {
      if (mountedRef.current && seq === detectSeqRef.current) {
        setDetectedModels([]);
        setManualModelMode(false);
        if (!isCustom) setSuggestCustomFallback(true);
        setDetectFeedback({ kind: 'error', text: t.aiModelsDetectNetworkFailed });
      }
    } finally {
      if (mountedRef.current) setBusy(undefined);
    }
  }

  async function handleSave() {
    if (busy || !draftReady) return;
    passiveProbeRanRef.current = true;
    const normalized = normalizeAiConfig({ provider, apiKey, baseUrl, model });
    // Request optional host permission synchronously in the click turn to preserve user gesture.
    const permissionPromise = requestAiHostPermission(normalized);
    setBusy('save');
    setFeedback(undefined);
    setRecheckNotice(undefined);
    try {
      const granted = await permissionPromise;
      if (!mountedRef.current) return;
      if (!granted) {
        setFeedback({ kind: 'error', text: t.aiPermissionDenied });
        void logDiagnostic('ai', 'permission-denied');
        return;
      }
      hostPermittedRef.current = true;
      const saved = await saveAiSecret(normalized);
      if (!mountedRef.current) return;
      const savedFp = computeAiConfigFingerprint(saved);
      if (verifiedDraftFingerprintRef.current && verifiedDraftFingerprintRef.current === savedFp) {
        const nextHealth = await recordAiHealthSuccess(saved);
        if (!mountedRef.current) return;
        setAiHealth(prev => (sameAiHealth(prev, nextHealth) ? prev : nextHealth));
      } else {
        const latestHealth = await getAiHealth();
        if (!mountedRef.current) return;
        setAiHealth(prev => (sameAiHealth(prev, latestHealth) ? prev : latestHealth));
      }
      storedSecretRef.current = saved;
      setStoredSecret(saved);
      dirtyRef.current = false;
      setPresetId(findAiPresetByConfig(saved.provider, saved.baseUrl).id);
      setApiKey(saved.apiKey);
      setBaseUrl(saved.baseUrl);
      setModel(saved.model);
      setRecheckNotice({ kind: 'ok', text: t.aiConfigSaved });
      closeConfigModal();
    } catch {
      if (mountedRef.current) setFeedback({ kind: 'error', text: t.saveFailed });
      void logDiagnostic('settings', 'save-failed');
    } finally {
      if (mountedRef.current) setBusy(undefined);
    }
  }

  async function handleTest() {
    if (busy || !draftReady) return;
    passiveProbeRanRef.current = true;
    const normalized = normalizeAiConfig({ provider, apiKey, baseUrl, model });
    const permissionPromise = requestAiHostPermission(normalized);
    setBusy('test');
    setFeedback(undefined);
    setSuggestCustomFallback(false);
    setRecheckNotice(undefined);
    try {
      const granted = await permissionPromise;
      if (!mountedRef.current) return;
      if (!granted) {
        setFeedback({ kind: 'error', text: t.aiPermissionDenied });
        void logDiagnostic('ai', 'permission-denied');
        return;
      }
      const result = await runConnectionTest(normalized);
      if (!mountedRef.current) return;
      const draftFp = computeAiConfigFingerprint(normalized);
      const matchesSaved = Boolean(storedSecret && computeAiConfigFingerprint(storedSecret) === draftFp);
      if (matchesSaved) hostPermittedRef.current = true;
      if (result.ok) {
        verifiedDraftFingerprintRef.current = draftFp;
        setSuggestCustomFallback(false);
        if (matchesSaved) {
          const nextHealth = await recordAiHealthSuccess(normalized);
          if (!mountedRef.current) return;
          setAiHealth(prev => (sameAiHealth(prev, nextHealth) ? prev : nextHealth));
        }
        setFeedback({ kind: 'ok', text: t.aiTestSuccess });
      } else {
        verifiedDraftFingerprintRef.current = '';
        if (matchesSaved && result.errorCode) {
          const nextHealth = await recordAiHealthFailure(normalized, result.errorCode as AiErrorCode, result.detail);
          if (!mountedRef.current) return;
          setAiHealth(prev => (sameAiHealth(prev, nextHealth) ? prev : nextHealth));
        }
        if (!isCustom && result.errorCode !== 'AI_PERMISSION_DENIED') setSuggestCustomFallback(true);
        setFeedback({ kind: 'error', text: testErrorFeedbackText(result) });
      }
    } catch (error) {
      verifiedDraftFingerprintRef.current = '';
      if (mountedRef.current) {
        if (!isCustom) setSuggestCustomFallback(true);
        setFeedback({ kind: 'error', text: t.aiTestFailed(error instanceof Error ? error.message : undefined) });
      }
    } finally {
      if (mountedRef.current) setBusy(undefined);
    }
  }

  async function handleRecheck() {
    if (busy || rechecking || !storedSecret || !verified) return;
    passiveProbeRanRef.current = true;
    const normalized = normalizeAiConfig(storedSecret);
    const hasCompletionFailure = aiHealth?.healthStatus === 'quota_exceeded' || aiHealth?.healthStatus === 'context_too_long';
    // Invoke permissions.request synchronously in the click turn whenever permission isn't already known granted (MV3 gesture requirement).
    const permissionPromise = hostPermittedRef.current === true
      ? hasAiHostPermission(normalized)
      : requestAiHostPermission(normalized);
    setRechecking(true);
    setRecheckNotice(undefined);
    try {
      const granted = await permissionPromise;
      if (!mountedRef.current) return;
      hostPermittedRef.current = granted;
      if (!granted) {
        setRecheckNotice({ kind: 'error', text: t.aiPermissionDenied });
        void logDiagnostic('ai', 'permission-denied');
        return;
      }
      const probe = await runLightweightProbe(normalized);
      if (!mountedRef.current) return;
      if (probe.skipped || (probe.ok && hasCompletionFailure)) {
        setRecheckNotice({ kind: 'ok', text: t.aiRecheckSkipped });
        return;
      }
      if (probe.health !== undefined) {
        setAiHealth(prev => (sameAiHealth(prev, probe.health!) ? prev : probe.health!));
      } else if (!probe.ok && probe.errorCode) {
        const updated = await recordAiHealthFailure(normalized, probe.errorCode, probe.detail);
        if (!mountedRef.current) return;
        setAiHealth(prev => (sameAiHealth(prev, updated) ? prev : updated));
      } else if (probe.ok) {
        const updated = await recordAiHealthSuccess(normalized);
        if (!mountedRef.current) return;
        setAiHealth(prev => (sameAiHealth(prev, updated) ? prev : updated));
      }
    } catch {
      if (mountedRef.current) setRecheckNotice({ kind: 'error', text: t.aiHealthNetworkError });
    } finally {
      if (mountedRef.current) setRechecking(false);
    }
  }

  async function handleClear() {
    if (busy) return;
    setBusy('clear');
    setFeedback(undefined);
    setRecheckNotice(undefined);
    try {
      await clearAiSecret();
      if (!mountedRef.current) return;
      verifiedDraftFingerprintRef.current = '';
      hostPermittedRef.current = null;
      storedSecretRef.current = undefined;
      setStoredSecret(undefined);
      setAiHealth(null);
      dirtyRef.current = false;
      resetDetectedModels();
      setApiKey('');
      setFeedback({ kind: 'ok', text: t.aiConfigCleared });
    } catch {
      if (mountedRef.current) setFeedback({ kind: 'error', text: t.saveFailed });
      void logDiagnostic('settings', 'save-failed');
    } finally {
      if (mountedRef.current) setBusy(undefined);
    }
  }

  function updateFeature(patch: Partial<Settings['aiFeatures']>) {
    if (!verified) return;
    const seq = ++featureSeqRef.current;
    setFeatureFailed(false);
    void changeSettings({ aiFeatures: patch }).catch(() => {
      if (mountedRef.current && seq === featureSeqRef.current) setFeatureFailed(true);
      void logDiagnostic('settings', 'save-failed');
    });
  }

  function healthStatusCopy(): { text: string; isError: boolean } {
    switch (effectiveHealthStatus) {
      case 'healthy':
        return {
          text: verified && matchingHealth
            ? t.aiHealthHealthy(formatHealthClock(matchingHealth.checkedAt))
            : t.aiHealthUnverified,
          isError: false,
        };
      case 'quota_exceeded':
        return { text: t.aiHealthQuotaExceeded, isError: true };
      case 'context_too_long':
        return { text: t.aiHealthContextTooLong, isError: true };
      case 'auth_failed':
        return { text: t.aiHealthAuthFailed, isError: true };
      case 'rate_limited':
        return { text: t.aiHealthRateLimited, isError: true };
      case 'unavailable':
        return { text: t.aiHealthUnavailable, isError: true };
      case 'network_error':
        return { text: t.aiHealthNetworkError, isError: true };
      default:
        return { text: t.aiHealthUnverified, isError: false };
    }
  }

  const healthCopy = configured ? healthStatusCopy() : undefined;
  const healthIsError = Boolean(healthCopy?.isError || ERROR_HEALTH_STATUSES.has(effectiveHealthStatus));
  const featuresLocked = !settings || !verified;
  const features = settings?.aiFeatures;
  const binaryToggles: Array<{
    key: 'summary' | 'noteGen';
    testId: string;
    label: string;
    description: string;
    enabled: boolean;
  }> = [
    { key: 'summary', testId: 'ai-feature-summary', label: t.aiSummary, description: t.aiSummaryDescription, enabled: Boolean(features?.summary) },
    { key: 'noteGen', testId: 'ai-feature-note', label: t.aiNote, description: t.aiNoteDescription, enabled: Boolean(features?.noteGen) },
  ];

  const presetOptions = AI_PRESETS.map(preset => ({
    value: preset.id,
    label: t.aiPresets[preset.id],
  }));

  const protocolOptions = AI_PROTOCOLS.map(kind => ({
    value: kind,
    label: t.aiProviders[kind],
  }));

  return (
    <section id="ai" className="settings-card liquid-glass-card" aria-labelledby="settings-ai">
      <div className="settings-section-heading">
        <h2 id="settings-ai">{t.ai}</h2>
        <span className="settings-status" data-testid="ai-status-badge" data-active={verified || undefined}>
          {statusBadgeText}
        </span>
      </div>

      <div className="settings-rows">
        <div className="settings-row" data-testid="ai-config-row">
          <div className="settings-row-copy">
            <span>{t.aiConnection}</span>
            <p>{connectionDescription}</p>
            {healthCopy && (
              <p
                className={`settings-meta-line settings-ai-health ${healthIsError ? 'settings-error' : 'settings-muted'}`}
                data-testid="ai-health-status"
                data-health-status={effectiveHealthStatus}
                role={healthIsError ? 'alert' : 'status'}
              >
                {healthCopy.text}
              </p>
            )}
            <SettingsFeedbackLine feedback={recheckNotice} />
          </div>
          <div className="settings-actions">
            {verified && (
              <button
                className="settings-button"
                type="button"
                data-testid="ai-recheck-btn"
                disabled={rechecking || Boolean(busy)}
                onClick={() => void handleRecheck()}
              >
                {rechecking ? t.aiRechecking : t.aiRecheck}
              </button>
            )}
            <button
              ref={configureTriggerRef}
              className="settings-button"
              type="button"
              data-testid="ai-configure-btn"
              onClick={openConfigModal}
            >
              {t.configureApi}
            </button>
          </div>
        </div>
        {!verified && (
          <p className="settings-hint settings-meta-line settings-ai-gate-hint" data-testid="ai-gate-hint" role="note">
            {t.aiGateHint}
          </p>
        )}
        <SettingsRow testId="ai-feature-classify" label={t.classify} description={t.classifyDescription}>
          <SegmentedChoice
            label={t.classify}
            value={features?.autoClassify ?? 'manual'}
            values={CLASSIFY_MODES}
            disabled={featuresLocked}
            labelFor={mode => (mode === 'auto' ? t.automatic : t.manual)}
            onChange={!featuresLocked ? (autoClassify => updateFeature({ autoClassify })) : undefined}
          />
        </SettingsRow>
        {binaryToggles.map(item => (
          <SettingsRow key={item.key} testId={item.testId} label={item.label} description={item.description}>
            <input
              className="settings-switch"
              type="checkbox"
              role="switch"
              aria-label={item.label}
              checked={item.enabled}
              disabled={featuresLocked}
              onChange={event => updateFeature({ [item.key]: event.currentTarget.checked })}
            />
          </SettingsRow>
        ))}
      </div>
      {featureFailed && <p className="settings-error" role="alert">{t.saveFailed}</p>}

      <SettingsModalShell
        open={modalOpen}
        title={t.aiConnection}
        titleId={modalTitleId}
        titleBadge={statusBadgeText}
        titleBadgeActive={verified}
        testId="ai-config-modal"
        closeLabel={t.close}
        busy={Boolean(busy)}
        returnFocusRef={configureTriggerRef}
        onClose={closeConfigModal}
        footer={
          <>
            {configured && (
              <button
                className="settings-button"
                type="button"
                data-testid="ai-clear-btn"
                disabled={Boolean(busy)}
                onClick={() => void handleClear()}
              >
                {t.aiClearConfig}
              </button>
            )}
            <button
              className="settings-button"
              type="button"
              data-testid="ai-test-btn"
              disabled={Boolean(busy) || !draftReady}
              onClick={() => void handleTest()}
            >
              {busy === 'test' ? t.aiTesting : t.aiTestConnection}
            </button>
            <button
              className="settings-button settings-primary"
              type="button"
              data-testid="ai-save-btn"
              disabled={Boolean(busy) || !draftReady}
              onClick={() => void handleSave()}
            >
              {t.aiSaveConfig}
            </button>
          </>
        }
      >
        <div className="settings-ai-form">
          <div className="settings-field">
            <label htmlFor={providerId}>{t.aiProvider}</label>
            <SettingsDropdown
              id={providerId}
              testId="ai-provider-select"
              label={t.aiProvider}
              value={presetId}
              options={presetOptions}
              fullWidth
              solid
              disabled={Boolean(busy)}
              onChange={handlePresetChange}
            />
            {!isCustom && (
              <p className="settings-ai-endpoint" data-testid="ai-preset-endpoint">
                {baseUrl}
              </p>
            )}
          </div>

          {isCustom && (
            <div className="settings-ai-custom-grid">
              <div className="settings-field">
                <label htmlFor={protocolId}>{t.aiProtocol}</label>
                <SettingsDropdown
                  id={protocolId}
                  testId="ai-protocol-select"
                  label={t.aiProtocol}
                  value={provider}
                  options={protocolOptions}
                  fullWidth
                  solid
                  disabled={Boolean(busy)}
                  onChange={handleProtocolChange}
                />
              </div>

              <div className="settings-field">
                <label htmlFor={baseUrlId}>{t.aiBaseUrl}</label>
                <input
                  id={baseUrlId}
                  data-testid="ai-base-url-input"
                  className="settings-input"
                  type="url"
                  value={baseUrl}
                  placeholder={t.aiBaseUrlPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={Boolean(busy)}
                  onChange={event => handleBaseUrlChange(event.currentTarget.value)}
                />
              </div>
            </div>
          )}

          <div className="settings-field">
            <label htmlFor={apiKeyId}>{t.aiApiKey}</label>
            <input
              id={apiKeyId}
              data-testid="ai-api-key-input"
              className="settings-input"
              type="password"
              value={apiKey}
              placeholder={showLocalOptional ? t.aiApiKeyLocalOptional : (currentPreset.apiKeyPlaceholder || t.aiApiKeyPlaceholder)}
              autoComplete="off"
              spellCheck={false}
              disabled={Boolean(busy)}
              onChange={event => { markDraftModified(); setApiKey(event.currentTarget.value); }}
            />
            {showLocalOptional && <p className="settings-meta-line settings-muted">{t.aiApiKeyLocalOptional}</p>}
          </div>

          <div className="settings-field">
            <div className="settings-field-header">
              <label htmlFor={modelId}>{t.aiModel}</label>
              <div className="settings-field-actions">
                {detectedModels.length > 0 && (
                  <button
                    className="settings-mini-button"
                    type="button"
                    data-testid="ai-model-manual-toggle"
                    disabled={Boolean(busy)}
                    onClick={() => setManualModelMode(prev => !prev)}
                  >
                    {manualModelMode ? t.aiModelListToggle : t.aiModelManualToggle}
                  </button>
                )}
                <button
                  className="settings-mini-button"
                  type="button"
                  data-testid="ai-detect-models-btn"
                  disabled={Boolean(busy) || !canDetectModels}
                  onClick={() => void handleDetectModels()}
                >
                  {busy === 'detect' ? t.aiDetectingModels : t.aiDetectModels}
                </button>
              </div>
            </div>

            {usingModelDropdown ? (
              <SettingsDropdown
                id={modelId}
                testId="ai-model-select"
                label={t.aiModel}
                value={model}
                options={detectedModels.map(id => ({ value: id, label: id }))}
                fullWidth
                solid
                disabled={Boolean(busy)}
                onChange={next => { markDraftModified(); setModel(next); }}
              />
            ) : (
              <>
                <input
                  id={modelId}
                  data-testid="ai-model-input"
                  className="settings-input"
                  type="text"
                  value={model}
                  placeholder={currentPreset.defaultModel || t.aiModelPlaceholder}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={Boolean(busy)}
                  onChange={event => { markDraftModified(); setModel(event.currentTarget.value); }}
                />
                {currentPreset.suggestedModels.length > 0 && (
                  <div className="settings-ai-model-chips" data-testid="ai-model-suggestions">
                    {currentPreset.suggestedModels.map(suggestion => (
                      <button
                        key={suggestion}
                        type="button"
                        className="settings-ai-model-chip"
                        aria-pressed={trimmedModel === suggestion}
                        disabled={Boolean(busy)}
                        onClick={() => { markDraftModified(); setModel(suggestion); }}
                      >
                        {suggestion}
                      </button>
                    ))}
                  </div>
                )}
              </>
            )}

            {detectFeedback && (
              <div className="settings-ai-detect-feedback" data-testid="ai-detect-feedback">
                <SettingsFeedbackLine feedback={detectFeedback} />
              </div>
            )}
          </div>

          <p className="settings-hint settings-meta-line" role="note">{t.aiLocalOnlyPrivacy}</p>
          <SettingsFeedbackLine feedback={feedback} />
          {!isCustom && suggestCustomFallback && (
            <div className="settings-ai-custom-fallback" data-testid="ai-custom-fallback-hint" role="note">
              <p className="settings-meta-line settings-muted">{t.aiPresetFallbackHint}</p>
              <button
                className="settings-mini-button"
                type="button"
                data-testid="ai-switch-custom-btn"
                disabled={Boolean(busy)}
                onClick={handleSwitchToCustom}
              >
                {t.aiSwitchToCustomAction}
              </button>
            </div>
          )}
        </div>
      </SettingsModalShell>
    </section>
  );
}
