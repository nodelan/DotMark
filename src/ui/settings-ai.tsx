import { useEffect, useId, useRef, useState } from 'react';
import {
  DEFAULT_AI_PRESETS, hasAiHostPermission, isAiConfigReady, isLocalhostUrl, normalizeAiConfig,
  requestAiHostPermission,
} from '../core/ai/config';
import {
  computeAiConfigFingerprint, getAiHealth, isAiHealthVerified, probeAiHealthLightweight,
  recordAiHealthFailure, recordAiHealthSuccess, type AiHealthProbeResult, type AiHealthRecord, type AiHealthStatus,
} from '../core/ai/health';
import type { AiConfig, AiErrorCode, AiProviderKind } from '../core/ai/types';
import { changeSettings, clearAiSecret, getAiSecret, logDiagnostic, saveAiSecret } from '../core/db/library';
import type { AiLocalSecret, Language, Settings } from '../core/db/types';
import { settingsMessages } from './board-messages';
import { listenEvents, useLiveSubscription, useMountedRef } from './library-hooks';
import { SegmentedChoice, SettingsDropdown, SettingsFeedbackLine, SettingsModalShell, SettingsRow } from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

const AI_PROVIDERS: readonly AiProviderKind[] = ['openai', 'anthropic', 'gemini'];
const CLASSIFY_MODES = ['manual', 'auto'] as const;
const DEFAULT_BASE_URLS = new Set(Object.values(DEFAULT_AI_PRESETS).map(preset => preset.baseUrl));
const DEFAULT_MODELS = new Set(Object.values(DEFAULT_AI_PRESETS).map(preset => preset.model));

type AiTestResult = { ok: boolean; errorCode?: AiErrorCode | string; detail?: string };
type RuntimeTestReply = { ok: true; data: AiTestResult } | { ok: false; error: string; detail?: string };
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
  const apiKeyId = useId();
  const baseUrlId = useId();
  const modelId = useId();
  const mountedRef = useMountedRef();
  const configureTriggerRef = useRef<HTMLButtonElement>(null);
  const dirtyRef = useRef(false);
  const featureSeqRef = useRef(0);
  const verifiedDraftFingerprintRef = useRef('');
  const passiveProbeRanRef = useRef(false);
  const storedSecretRef = useRef<AiLocalSecret | undefined>(undefined);
  const hostPermittedRef = useRef<boolean | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [storedSecret, setStoredSecret] = useState<AiLocalSecret>();
  const [aiHealth, setAiHealth] = useState<AiHealthRecord | null>(null);
  const [provider, setProvider] = useState<AiProviderKind>('openai');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(DEFAULT_AI_PRESETS.openai.baseUrl);
  const [model, setModel] = useState(DEFAULT_AI_PRESETS.openai.model);
  const [busy, setBusy] = useState<'save' | 'test' | 'clear'>();
  const [rechecking, setRechecking] = useState(false);
  const [recheckNotice, setRecheckNotice] = useState<SettingsFeedback>();
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const [featureFailed, setFeatureFailed] = useState(false);

  storedSecretRef.current = storedSecret;

  function hydrateDraft(secret?: AiLocalSecret) {
    const nextProvider: AiProviderKind = secret?.provider && secret.provider in DEFAULT_AI_PRESETS
      ? secret.provider
      : 'openai';
    const preset = DEFAULT_AI_PRESETS[nextProvider];
    setProvider(prev => (prev === nextProvider ? prev : nextProvider));
    setApiKey(prev => (prev === (secret?.apiKey ?? '') ? prev : (secret?.apiKey ?? '')));
    setBaseUrl(prev => (prev === (secret?.baseUrl || preset.baseUrl) ? prev : (secret?.baseUrl || preset.baseUrl)));
    setModel(prev => (prev === (secret?.model || preset.model) ? prev : (secret?.model || preset.model)));
  }

  function openConfigModal() {
    dirtyRef.current = false;
    verifiedDraftFingerprintRef.current = isAiHealthVerified(storedSecret, aiHealth)
      ? computeAiConfigFingerprint(storedSecret)
      : '';
    hydrateDraft(storedSecret);
    setFeedback(undefined);
    setModalOpen(true);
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

  const draftConfig = normalizeAiConfig({ provider, apiKey, baseUrl, model });
  const draftReady = isAiConfigReady(draftConfig);
  const showLocalOptional = provider === 'openai' && isLocalhostUrl(baseUrl);
  const connectionDescription = configured && storedSecret
    ? `${t.aiProviders[storedSecret.provider]} · ${storedSecret.model}`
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

  // One-time silent zero-token passive probe on Settings mount (strictly for verified openai with existing host permission).
  const passiveProbeKey = storedSecret && verified
    && storedSecret.provider === 'openai'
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
  }

  function handleProviderChange(next: AiProviderKind) {
    markDraftModified();
    const preset = DEFAULT_AI_PRESETS[next];
    setProvider(next);
    setBaseUrl(current => {
      const trimmed = current.trim().replace(/\/+$/, '');
      return !trimmed || DEFAULT_BASE_URLS.has(trimmed) ? preset.baseUrl : current;
    });
    setModel(current => {
      const trimmed = current.trim();
      return !trimmed || DEFAULT_MODELS.has(trimmed) ? preset.model : current;
    });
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
      setApiKey(saved.apiKey);
      setBaseUrl(saved.baseUrl);
      setModel(saved.model);
      setFeedback({ kind: 'ok', text: t.aiConfigSaved });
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
        setFeedback({ kind: 'error', text: testErrorFeedbackText(result) });
      }
    } catch (error) {
      verifiedDraftFingerprintRef.current = '';
      if (mountedRef.current) {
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
        onClose={() => setModalOpen(false)}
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
              value={provider}
              options={AI_PROVIDERS.map(kind => ({ value: kind, label: t.aiProviders[kind] }))}
              fullWidth
              disabled={Boolean(busy)}
              onChange={handleProviderChange}
            />
          </div>

          <div className="settings-field">
            <label htmlFor={apiKeyId}>{t.aiApiKey}</label>
            <input
              id={apiKeyId}
              data-testid="ai-api-key-input"
              className="settings-input"
              type="password"
              value={apiKey}
              placeholder={showLocalOptional ? t.aiApiKeyLocalOptional : t.aiApiKeyPlaceholder}
              autoComplete="off"
              spellCheck={false}
              disabled={Boolean(busy)}
              onChange={event => { markDraftModified(); setApiKey(event.currentTarget.value); }}
            />
            {showLocalOptional && <p className="settings-meta-line settings-muted">{t.aiApiKeyLocalOptional}</p>}
          </div>

          <div className="settings-ai-grid">
            <div className="settings-field">
              <label htmlFor={baseUrlId}>{t.aiBaseUrl}</label>
              <input
                id={baseUrlId}
                data-testid="ai-base-url-input"
                className="settings-input"
                type="url"
                value={baseUrl}
                placeholder={DEFAULT_AI_PRESETS[provider].baseUrl}
                autoComplete="off"
                spellCheck={false}
                disabled={Boolean(busy)}
                onChange={event => { markDraftModified(); setBaseUrl(event.currentTarget.value); }}
              />
            </div>

            <div className="settings-field">
              <label htmlFor={modelId}>{t.aiModel}</label>
              <input
                id={modelId}
                data-testid="ai-model-input"
                className="settings-input"
                type="text"
                value={model}
                placeholder={DEFAULT_AI_PRESETS[provider].model}
                autoComplete="off"
                spellCheck={false}
                disabled={Boolean(busy)}
                onChange={event => { markDraftModified(); setModel(event.currentTarget.value); }}
              />
            </div>
          </div>

          <p className="settings-hint settings-meta-line" role="note">{t.aiLocalOnlyPrivacy}</p>
          <SettingsFeedbackLine feedback={feedback} />
        </div>
      </SettingsModalShell>
    </section>
  );
}
