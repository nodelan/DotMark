import { useEffect, useId, useRef, useState } from 'react';
import {
  checkChromeNanoAvailability, computeAiConfigFingerprint, DEFAULT_AI_PRESETS, downloadChromeNanoModel,
  getAiHealth, hasAiHostPermission, isAiConfigReady, isAiHealthVerified, isLocalhostUrl, normalizeAiConfig,
  probeAiHealthLightweight, recordAiHealthFailure, recordAiHealthSuccess, requestAiHostPermission,
  testAiConnection,
  type AiConfig, type AiErrorCode, type AiHealthProbeResult, type AiHealthRecord, type AiHealthStatus,
  type AiProviderKind, type ChromeNanoAvailability,
} from '../core/ai';
import { changeSettings, clearAiSecret, getAiSecret, logDiagnostic, saveAiSecret } from '../core/db/library';
import type { Language, LocalSecret, Settings } from '../core/db/types';
import { settingsMessages } from './board-messages';
import { useLiveSubscription, useMountedRef } from './library-hooks';
import { SegmentedChoice, SettingsFeedbackLine, SettingsModalShell, SettingsRow } from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

const AI_PROVIDERS: readonly AiProviderKind[] = ['openai', 'anthropic', 'gemini', 'chrome'];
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
        const result: AiTestResult = reply.ok
          ? reply.data
          : { ok: false, errorCode: reply.error, detail: reply.detail || reply.error };
        // Chrome's Prompt API (LanguageModel) is often exposed only in window contexts, not Service Workers.
        if (config.provider === 'chrome' && !result.ok && result.errorCode === 'AI_UNAVAILABLE') {
          return testAiConnection(config);
        }
        return result;
      }
    } catch {
      // Fall back to direct testAiConnection when the background listener is unavailable.
    }
  }
  return testAiConnection(config);
}

async function runLightweightProbe(config: AiConfig): Promise<ProbePayload> {
  if (config.provider === 'chrome') {
    return probeAiHealthLightweight(config);
  }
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

  const [modalOpen, setModalOpen] = useState(false);
  const [storedSecret, setStoredSecret] = useState<LocalSecret>();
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

  const [nanoStatus, setNanoStatus] = useState<ChromeNanoAvailability | null>(null);
  const [nanoProbing, setNanoProbing] = useState(false);
  const [nanoDownloading, setNanoDownloading] = useState(false);
  const [nanoProgress, setNanoProgress] = useState<number | null>(null);

  function hydrateDraft(secret?: LocalSecret) {
    const nextProvider = secret?.provider ?? 'openai';
    const preset = DEFAULT_AI_PRESETS[nextProvider];
    setProvider(nextProvider);
    setApiKey(secret?.apiKey ?? '');
    setBaseUrl(nextProvider === 'chrome' ? '' : (secret?.baseUrl || preset.baseUrl));
    setModel(secret?.model || preset.model);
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
      setStoredSecret(secret);
      if (!dirtyRef.current) hydrateDraft(secret);
    },
  });

  useLiveSubscription(getAiHealth, [], {
    onNext: setAiHealth,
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
  const isChrome = provider === 'chrome';
  const showLocalOptional = provider === 'openai' && isLocalhostUrl(baseUrl);
  const connectionDescription = configured && storedSecret
    ? `${t.aiProviders[storedSecret.provider]} · ${storedSecret.model}`
    : t.aiDescription;
  const statusBadgeText = verified
    ? t.aiConnectedBadge
    : configured
      ? t.aiUnverifiedBadge
      : t.aiNotConfiguredBadge;

  // One-time silent zero-token passive probe on Settings mount (strictly for verified openai/chrome with existing host permission).
  useEffect(() => {
    if (passiveProbeRanRef.current) return;
    if (!storedSecret || !isAiConfigReady(storedSecret) || !isAiHealthVerified(storedSecret, aiHealth)) return;
    if (aiHealth?.healthStatus === 'quota_exceeded' || aiHealth?.healthStatus === 'context_too_long') return;
    if (storedSecret.provider !== 'openai' && storedSecret.provider !== 'chrome') return;
    passiveProbeRanRef.current = true;
    let cancelled = false;
    void (async () => {
      const normalized = normalizeAiConfig(storedSecret);
      if (!await hasAiHostPermission(normalized)) return;
      if (cancelled || !mountedRef.current) return;
      const probe = await runLightweightProbe(normalized);
      if (cancelled || !mountedRef.current) return;
      if (probe.health !== undefined) {
        setAiHealth(probe.health);
      } else if (!probe.ok && probe.errorCode) {
        const updated = await recordAiHealthFailure(normalized, probe.errorCode, probe.detail);
        if (!cancelled && mountedRef.current) setAiHealth(updated);
      } else if (probe.ok && !probe.skipped) {
        const latest = await getAiHealth();
        const hasCompletionFailure = latest?.healthStatus === 'quota_exceeded' || latest?.healthStatus === 'context_too_long';
        if (isAiHealthVerified(storedSecret, latest) && !hasCompletionFailure) {
          const updated = await recordAiHealthSuccess(normalized);
          if (!cancelled && mountedRef.current) setAiHealth(updated);
        }
      }
    })().catch(() => {});
    return () => { cancelled = true; };
  }, [storedSecret, aiHealth, mountedRef]);

  // Probe Chrome built-in Gemini Nano availability in the window context when selected in the modal.
  useEffect(() => {
    if (!modalOpen || provider !== 'chrome') return;
    let cancelled = false;
    setNanoProbing(true);
    void checkChromeNanoAvailability().then(status => {
      if (!cancelled && mountedRef.current) {
        setNanoStatus(status);
        setNanoProbing(false);
      }
    }).catch(() => {
      if (!cancelled && mountedRef.current) {
        setNanoStatus({ available: false, status: 'unsupported', downloadable: false, downloading: false });
        setNanoProbing(false);
      }
    });
    return () => { cancelled = true; };
  }, [modalOpen, provider, mountedRef]);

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
      if (next === 'chrome') return '';
      const trimmed = current.trim().replace(/\/+$/, '');
      return !trimmed || DEFAULT_BASE_URLS.has(trimmed) ? preset.baseUrl : current;
    });
    setModel(current => {
      if (next === 'chrome') return preset.model;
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
      const saved = await saveAiSecret(normalized);
      if (!mountedRef.current) return;
      const savedFp = computeAiConfigFingerprint(saved);
      if (verifiedDraftFingerprintRef.current && verifiedDraftFingerprintRef.current === savedFp) {
        const nextHealth = await recordAiHealthSuccess(saved);
        if (mountedRef.current) setAiHealth(nextHealth);
      } else {
        const latestHealth = await getAiHealth();
        if (mountedRef.current) setAiHealth(latestHealth);
      }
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
      if (result.ok) {
        verifiedDraftFingerprintRef.current = draftFp;
        if (matchesSaved) {
          const nextHealth = await recordAiHealthSuccess(normalized);
          if (mountedRef.current) setAiHealth(nextHealth);
        }
        setFeedback({ kind: 'ok', text: t.aiTestSuccess });
      } else {
        verifiedDraftFingerprintRef.current = '';
        if (matchesSaved && result.errorCode) {
          const nextHealth = await recordAiHealthFailure(normalized, result.errorCode as AiErrorCode, result.detail);
          if (mountedRef.current) setAiHealth(nextHealth);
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
    setRechecking(true);
    setRecheckNotice(undefined);
    try {
      const granted = await hasAiHostPermission(normalized) || await requestAiHostPermission(normalized);
      if (!mountedRef.current) return;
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
        setAiHealth(probe.health);
      } else if (!probe.ok && probe.errorCode) {
        const updated = await recordAiHealthFailure(normalized, probe.errorCode, probe.detail);
        if (mountedRef.current) setAiHealth(updated);
      } else if (probe.ok) {
        const updated = await recordAiHealthSuccess(normalized);
        if (mountedRef.current) setAiHealth(updated);
      }
    } catch {
      if (mountedRef.current) setRecheckNotice({ kind: 'error', text: t.aiHealthNetworkError });
    } finally {
      if (mountedRef.current) setRechecking(false);
    }
  }

  async function handleDownloadNano() {
    if (nanoDownloading || busy) return;
    setNanoDownloading(true);
    setNanoProgress(0);
    setFeedback(undefined);
    try {
      const next = await downloadChromeNanoModel(ratio => {
        if (mountedRef.current) setNanoProgress(Math.round(ratio * 100));
      });
      if (!mountedRef.current) return;
      setNanoStatus(next);
      if (!next.available && next.status === 'error') {
        setFeedback({ kind: 'error', text: next.reason || t.aiNanoDownloadFailed });
      }
    } catch {
      if (mountedRef.current) setFeedback({ kind: 'error', text: t.aiNanoDownloadFailed });
    } finally {
      if (mountedRef.current) {
        setNanoDownloading(false);
        setNanoProgress(null);
      }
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

  function nanoStatusText(): string {
    if (nanoProbing) return t.aiNanoChecking;
    if (nanoDownloading) return t.aiNanoDownloading(nanoProgress ?? undefined);
    if (nanoStatus?.available) return t.aiNanoStatusAvailable;
    if (nanoStatus?.downloadable) return t.aiNanoStatusDownloadable;
    if (nanoStatus?.downloading) return t.aiNanoStatusDownloading;
    return t.aiNanoStatusUnsupported;
  }

  const healthCopy = configured ? healthStatusCopy() : undefined;
  const healthIsError = Boolean(healthCopy?.isError || ERROR_HEALTH_STATUSES.has(effectiveHealthStatus));
  const featuresLocked = !settings || !verified;
  const features = settings?.aiFeatures;
  const binaryToggles: Array<{
    key: 'summary' | 'noteGen' | 'organizeBoard' | 'organizeBookmarks';
    testId: string;
    label: string;
    description: string;
    enabled: boolean;
  }> = [
    { key: 'summary', testId: 'ai-feature-summary', label: t.aiSummary, description: t.aiSummaryDescription, enabled: Boolean(features?.summary) },
    { key: 'noteGen', testId: 'ai-feature-note', label: t.aiNote, description: t.aiNoteDescription, enabled: Boolean(features?.noteGen) },
    { key: 'organizeBoard', testId: 'ai-feature-organize-board', label: t.aiOrganize, description: t.aiOrganizeDescription, enabled: Boolean(features?.organizeBoard) },
    {
      key: 'organizeBookmarks',
      testId: 'ai-feature-organize-bookmarks',
      label: t.aiOrganizeBookmarks,
      description: t.aiOrganizeBookmarksDescription,
      enabled: Boolean(features?.organizeBookmarks),
    },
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
        testId="ai-config-modal"
        closeLabel={t.close}
        busy={Boolean(busy) || nanoDownloading}
        returnFocusRef={configureTriggerRef}
        onClose={() => setModalOpen(false)}
        footer={
          <>
            {configured && (
              <button
                className="settings-button"
                type="button"
                data-testid="ai-clear-btn"
                disabled={Boolean(busy) || nanoDownloading}
                onClick={() => void handleClear()}
              >
                {t.aiClearConfig}
              </button>
            )}
            <button
              className="settings-button"
              type="button"
              data-testid="ai-test-btn"
              disabled={Boolean(busy) || nanoDownloading || !draftReady}
              onClick={() => void handleTest()}
            >
              {busy === 'test' ? t.aiTesting : t.aiTestConnection}
            </button>
            <button
              className="settings-button settings-primary"
              type="button"
              data-testid="ai-save-btn"
              disabled={Boolean(busy) || nanoDownloading || !draftReady}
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
            <select
              id={providerId}
              data-testid="ai-provider-select"
              className="settings-input"
              value={provider}
              disabled={Boolean(busy) || nanoDownloading}
              onChange={event => handleProviderChange(event.currentTarget.value as AiProviderKind)}
            >
              {AI_PROVIDERS.map(kind => (
                <option key={kind} value={kind}>{t.aiProviders[kind]}</option>
              ))}
            </select>
          </div>

          {!isChrome && (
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
          )}

          <div className={isChrome ? 'settings-field' : 'settings-ai-grid'}>
            {!isChrome && (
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
            )}

            <div className="settings-field">
              <label htmlFor={modelId}>{t.aiModel}</label>
              <input
                id={modelId}
                data-testid="ai-model-input"
                className="settings-input"
                type="text"
                value={isChrome ? DEFAULT_AI_PRESETS.chrome.model : model}
                placeholder={DEFAULT_AI_PRESETS[provider].model}
                readOnly={isChrome}
                autoComplete="off"
                spellCheck={false}
                disabled={Boolean(busy)}
                onChange={event => { if (!isChrome) { markDraftModified(); setModel(event.currentTarget.value); } }}
              />
            </div>
          </div>

          {isChrome && (
            <div className="settings-inset settings-nano-callout" data-testid="ai-chrome-nano-info" role="note">
              <p className="settings-nano-status" data-testid="ai-chrome-nano-status">{nanoStatusText()}</p>
              <p className="settings-meta-line settings-muted">{t.aiNanoPrerequisites}</p>
              {(nanoStatus?.downloadable || nanoDownloading) && (
                <div className="settings-nano-actions">
                  <button
                    className="settings-button"
                    type="button"
                    data-testid="ai-nano-download-btn"
                    disabled={nanoDownloading || Boolean(busy)}
                    onClick={() => void handleDownloadNano()}
                  >
                    {nanoDownloading ? t.aiNanoDownloading(nanoProgress ?? undefined) : t.aiNanoDownload}
                  </button>
                </div>
              )}
            </div>
          )}

          <p className="settings-hint settings-meta-line" role="note">{t.aiLocalOnlyPrivacy}</p>
          <SettingsFeedbackLine feedback={feedback} />
        </div>
      </SettingsModalShell>
    </section>
  );
}
