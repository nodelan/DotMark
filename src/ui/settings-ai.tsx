import { useId, useRef, useState } from 'react';
import {
  DEFAULT_AI_PRESETS, isAiConfigReady, isLocalhostUrl, normalizeAiConfig, requestAiHostPermission,
  testAiConnection, type AiConfig, type AiProviderKind,
} from '../core/ai';
import { changeSettings, clearAiSecret, getAiSecret, logDiagnostic, saveAiSecret } from '../core/db/library';
import type { Language, LocalSecret, Settings } from '../core/db/types';
import { settingsMessages } from './board-messages';
import { useLiveSubscription, useMountedRef } from './library-hooks';
import { SegmentedChoice, SettingsFeedbackLine, SettingsInsetCard, SettingsRow } from './settings-confirm-modal';
import type { SettingsFeedback } from './settings-transfer-helpers';

const AI_PROVIDERS: readonly AiProviderKind[] = ['openai', 'anthropic', 'gemini', 'chrome'];
const CLASSIFY_MODES = ['manual', 'auto'] as const;
const BINARY_MODES = ['on', 'off'] as const;
const DEFAULT_BASE_URLS = new Set(Object.values(DEFAULT_AI_PRESETS).map(preset => preset.baseUrl));
const DEFAULT_MODELS = new Set(Object.values(DEFAULT_AI_PRESETS).map(preset => preset.model));

type AiTestResult = { ok: boolean; errorCode?: string; detail?: string };
type RuntimeTestReply = { ok: true; data: AiTestResult } | { ok: false; error: string };

async function runConnectionTest(config: AiConfig): Promise<AiTestResult> {
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'DOTMARK_AI_TEST', config }) as RuntimeTestReply | undefined;
      if (reply && typeof reply === 'object' && 'ok' in reply) {
        return reply.ok ? reply.data : { ok: false, errorCode: reply.error, detail: reply.error };
      }
    } catch {
      // Fall back to direct testAiConnection when the background listener is unavailable.
    }
  }
  return testAiConnection(config);
}

export function SettingsAi({ locale, settings }: { locale: Language; settings?: Settings }) {
  const t = settingsMessages[locale];
  const providerId = useId();
  const apiKeyId = useId();
  const baseUrlId = useId();
  const modelId = useId();
  const mountedRef = useMountedRef();
  const hydratedRef = useRef(false);
  const featureSeqRef = useRef(0);

  const [storedSecret, setStoredSecret] = useState<LocalSecret>();
  const [provider, setProvider] = useState<AiProviderKind>('openai');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(DEFAULT_AI_PRESETS.openai.baseUrl);
  const [model, setModel] = useState(DEFAULT_AI_PRESETS.openai.model);
  const [busy, setBusy] = useState<'save' | 'test' | 'clear'>();
  const [feedback, setFeedback] = useState<SettingsFeedback>();
  const [featureFailed, setFeatureFailed] = useState(false);

  useLiveSubscription(getAiSecret, [], {
    onNext: secret => {
      setStoredSecret(secret);
      if (hydratedRef.current) return;
      hydratedRef.current = true;
      if (!secret) return;
      const preset = DEFAULT_AI_PRESETS[secret.provider];
      setProvider(secret.provider);
      setApiKey(secret.apiKey);
      setBaseUrl(secret.provider === 'chrome' ? '' : (secret.baseUrl || preset.baseUrl));
      setModel(secret.model || preset.model);
    },
  });

  const configured = isAiConfigReady(storedSecret);
  const draftConfig = normalizeAiConfig({ provider, apiKey, baseUrl, model });
  const draftReady = isAiConfigReady(draftConfig);
  const isChrome = provider === 'chrome';
  const showLocalOptional = provider === 'openai' && isLocalhostUrl(baseUrl);

  function handleProviderChange(next: AiProviderKind) {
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
    setFeedback(undefined);
  }

  async function handleSave() {
    if (busy || !draftReady) return;
    const normalized = normalizeAiConfig({ provider, apiKey, baseUrl, model });
    // Request optional host permission synchronously in the click turn to preserve user gesture.
    const permissionPromise = requestAiHostPermission(normalized);
    setBusy('save');
    setFeedback(undefined);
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
      setStoredSecret(saved);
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
    const normalized = normalizeAiConfig({ provider, apiKey, baseUrl, model });
    const permissionPromise = requestAiHostPermission(normalized);
    setBusy('test');
    setFeedback(undefined);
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
      if (result.ok) {
        setFeedback({ kind: 'ok', text: t.aiTestSuccess });
      } else {
        setFeedback({
          kind: 'error',
          text: result.errorCode === 'AI_PERMISSION_DENIED'
            ? t.aiPermissionDenied
            : t.aiTestFailed(result.detail || result.errorCode),
        });
      }
    } catch (error) {
      if (mountedRef.current) {
        setFeedback({ kind: 'error', text: t.aiTestFailed(error instanceof Error ? error.message : undefined) });
      }
    } finally {
      if (mountedRef.current) setBusy(undefined);
    }
  }

  async function handleClear() {
    if (busy) return;
    setBusy('clear');
    setFeedback(undefined);
    try {
      await clearAiSecret();
      if (!mountedRef.current) return;
      setStoredSecret(undefined);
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
    const seq = ++featureSeqRef.current;
    setFeatureFailed(false);
    void changeSettings({ aiFeatures: patch }).catch(() => {
      if (mountedRef.current && seq === featureSeqRef.current) setFeatureFailed(true);
      void logDiagnostic('settings', 'save-failed');
    });
  }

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
        <span className="settings-status" data-testid="ai-status-badge" data-active={configured || undefined}>
          {configured ? t.aiConfiguredBadge : t.aiNotConfiguredBadge}
        </span>
      </div>

      <SettingsInsetCard testId="ai-config-card" title={t.aiConnection}>
        <p className="settings-muted settings-meta-line">{t.aiDescription}</p>
        <div className="settings-ai-form">
          <div className="settings-field">
            <label htmlFor={providerId}>{t.aiProvider}</label>
            <select
              id={providerId}
              data-testid="ai-provider-select"
              className="settings-input"
              value={provider}
              disabled={Boolean(busy)}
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
                onChange={event => { setApiKey(event.currentTarget.value); setFeedback(undefined); }}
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
                  onChange={event => { setBaseUrl(event.currentTarget.value); setFeedback(undefined); }}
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
                onChange={event => { if (!isChrome) { setModel(event.currentTarget.value); setFeedback(undefined); } }}
              />
            </div>
          </div>

          <p className="settings-hint settings-meta-line" role="note">{t.aiLocalOnlyPrivacy}</p>

          <div className="settings-ai-actions">
            <button
              className="settings-button settings-primary"
              type="button"
              data-testid="ai-save-btn"
              disabled={Boolean(busy) || !draftReady}
              onClick={() => void handleSave()}
            >
              {t.aiSaveConfig}
            </button>
            <button
              className="settings-button"
              type="button"
              data-testid="ai-test-btn"
              disabled={Boolean(busy) || !draftReady}
              onClick={() => void handleTest()}
            >
              {busy === 'test' ? t.aiTesting : t.aiTestConnection}
            </button>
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
          </div>
          <SettingsFeedbackLine feedback={feedback} />
        </div>
      </SettingsInsetCard>

      <div className="settings-rows">
        <SettingsRow label={t.hostedCredits}>
          <span className="settings-muted">{t.noHostedCredits}</span>
        </SettingsRow>
        <SettingsRow testId="ai-feature-classify" label={t.classify} description={t.classifyDescription}>
          <SegmentedChoice
            label={t.classify}
            value={features?.autoClassify ?? 'manual'}
            values={CLASSIFY_MODES}
            labelFor={mode => (mode === 'auto' ? t.automatic : t.manual)}
            onChange={settings && (autoClassify => updateFeature({ autoClassify }))}
          />
        </SettingsRow>
        {binaryToggles.map(item => (
          <SettingsRow key={item.key} testId={item.testId} label={item.label} description={item.description}>
            <SegmentedChoice
              label={item.label}
              value={item.enabled ? 'on' : 'off'}
              values={BINARY_MODES}
              labelFor={mode => (mode === 'on' ? t.on : t.off)}
              onChange={settings && (mode => updateFeature({ [item.key]: mode === 'on' }))}
            />
          </SettingsRow>
        ))}
      </div>
      {featureFailed && <p className="settings-error" role="alert">{t.saveFailed}</p>}
    </section>
  );
}
