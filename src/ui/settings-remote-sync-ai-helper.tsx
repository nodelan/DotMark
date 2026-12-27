import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { Language } from '../core/db/types';
import {
  buildRemoteSyncAiPrompt,
  parseAiRemoteSyncConfig,
  type AiSetupPromptDraft,
  type AiSetupSyncProvider,
  type AiSyncFieldKey,
  type AiSyncSecretField,
  type ParsedAiSyncConfig,
} from '../core/sync/ai-setup-prompt';
import type { GitProviderKind, RemoteProviderKind } from '../core/sync/remote-types';
import { useMountedRef } from './library-hooks';
import { InlineSvg, isSaveShortcut, LockIcon, PopupIcon } from './popup-parts';
import { settingsSyncPromptMessages } from './settings-sync-prompt-messages';
import type { SettingsFeedback } from './settings-transfer-helpers';

const CopyIcon = () => (
  <InlineSvg className="settings-ai-helper-btn-icon" strokeWidth={1.85}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
  </InlineSvg>
);

const PasteIcon = () => (
  <InlineSvg className="settings-ai-helper-btn-icon" strokeWidth={1.85}>
    <path d="M9 4h6a1 1 0 0 1 1 1v2H8V5a1 1 0 0 1 1-1Z" />
    <path d="M8 6H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-2" />
    <line x1="9" y1="12" x2="15" y2="12" />
    <line x1="9" y1="16" x2="13" y2="16" />
  </InlineSvg>
);

export interface SettingsRemoteSyncAiHelperProps {
  provider: RemoteProviderKind;
  gitProvider: GitProviderKind;
  locale: Language;
  busy: boolean;
  header?: ReactNode;
  draft?: AiSetupPromptDraft;
  existingSecrets: Readonly<Record<AiSyncSecretField, boolean>>;
  canExportConfig?: boolean;
  configCopiedSignal?: number;
  resetSignal?: number;
  onApplyParsed: (parsed: ParsedAiSyncConfig) => AiSyncFieldKey[];
  onRequestExportConfig?: (targetLabel: string, trigger: HTMLButtonElement) => void;
}

export function SettingsRemoteSyncAiHelper({
  provider,
  gitProvider,
  locale,
  busy,
  header,
  draft,
  existingSecrets,
  canExportConfig = false,
  configCopiedSignal = 0,
  resetSignal = 0,
  onApplyParsed,
  onRequestExportConfig,
}: SettingsRemoteSyncAiHelperProps) {
  const m = settingsSyncPromptMessages[locale];
  const pasteInputId = useId();
  const fallbackInputId = useId();
  const mountedRef = useMountedRef();
  const pasteSeqRef = useRef(0);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const configCopiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const [copied, setCopied] = useState(false);
  const [configCopied, setConfigCopied] = useState(false);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [fallbackPrompt, setFallbackPrompt] = useState<string>();
  const [feedback, setFeedback] = useState<SettingsFeedback>();

  const activeTarget: AiSetupSyncProvider = provider === 'webdav' ? 'webdav' : gitProvider;
  const activeTargetLabel = m.providerLabels[activeTarget];
  const copyFeedbackRef = useRef({ m, activeTargetLabel });
  copyFeedbackRef.current = { m, activeTargetLabel };

  useEffect(() => {
    pasteSeqRef.current += 1;
    setCopied(false);
    setConfigCopied(false);
    setPasteOpen(false);
    setPasteText('');
    setFallbackPrompt(undefined);
    setFeedback(undefined);
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = undefined;
    }
    if (configCopiedTimerRef.current) {
      clearTimeout(configCopiedTimerRef.current);
      configCopiedTimerRef.current = undefined;
    }
  }, [provider]);

  useEffect(() => {
    pasteSeqRef.current += 1;
    setCopied(false);
    setConfigCopied(false);
    setFallbackPrompt(undefined);
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = undefined;
    }
    if (configCopiedTimerRef.current) {
      clearTimeout(configCopiedTimerRef.current);
      configCopiedTimerRef.current = undefined;
    }
  }, [gitProvider]);

  useEffect(() => {
    if (resetSignal > 0) {
      setFeedback(undefined);
    }
  }, [resetSignal]);

  useEffect(() => {
    if (configCopiedSignal <= 0) return;
    setConfigCopied(true);
    const { m: latestM, activeTargetLabel: latestLabel } = copyFeedbackRef.current;
    setFeedback({ kind: 'ok', text: latestM.copiedConfigFeedback(latestLabel) });
    if (configCopiedTimerRef.current) clearTimeout(configCopiedTimerRef.current);
    configCopiedTimerRef.current = setTimeout(() => {
      setConfigCopied(false);
      configCopiedTimerRef.current = undefined;
    }, 2400);
  }, [configCopiedSignal]);

  useEffect(() => () => {
    pasteSeqRef.current += 1;
    if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
    if (configCopiedTimerRef.current) clearTimeout(configCopiedTimerRef.current);
  }, []);

  async function handleCopyPrompt() {
    if (busy) return;
    const promptText = buildRemoteSyncAiPrompt(activeTarget, locale, draft);
    try {
      const clipboard = globalThis.navigator?.clipboard;
      if (!clipboard || typeof clipboard.writeText !== 'function') {
        throw new Error('CLIPBOARD_UNAVAILABLE');
      }
      await clipboard.writeText(promptText);
      setFallbackPrompt(undefined);
      setCopied(true);
      setFeedback({ kind: 'ok', text: m.copiedFeedback(activeTargetLabel) });
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        setCopied(false);
        copiedTimerRef.current = undefined;
      }, 2400);
    } catch {
      setCopied(false);
      setFallbackPrompt(promptText);
      setFeedback({ kind: 'ok', text: m.copyFallbackFeedback });
    }
  }

  function applyRawConfigText(rawText: string, closePasteOnSuccess: boolean): boolean {
    const parsed = parseAiRemoteSyncConfig(rawText, provider);

    if (!parsed.ok) {
      const invalidUrlLabels = parsed.warnings
        .filter(warning => warning.code === 'INVALID_URL_REJECTED')
        .map(warning => m.fieldLabels[warning.field]);

      if (parsed.errorCode === 'EMPTY_INPUT') {
        setFeedback({ kind: 'error', text: m.errorEmptyInput });
      } else if (parsed.errorCode === 'PROVIDER_MISMATCH') {
        setFeedback({ kind: 'error', text: m.errorProviderMismatch(m.tabLabels[provider]) });
      } else if (parsed.errorCode === 'NO_VALID_FIELDS' && invalidUrlLabels.length > 0) {
        setFeedback({ kind: 'error', text: m.errorInvalidUrlOnly(invalidUrlLabels) });
      } else if (parsed.errorCode === 'NO_VALID_FIELDS') {
        setFeedback({ kind: 'error', text: m.errorNoValidFields });
      } else {
        setFeedback({ kind: 'error', text: m.errorNoConfigFound });
      }
      return false;
    }

    const appliedFields = onApplyParsed(parsed);
    if (appliedFields.length === 0) {
      setFeedback({ kind: 'error', text: m.errorNoValidFields });
      return false;
    }

    const filledLabels = appliedFields.map(field => m.fieldLabels[field]);
    const pendingSecretLabels = parsed.requiredSecrets
      .filter(secretField => !existingSecrets[secretField])
      .map(secretField => m.fieldLabels[secretField]);
    const missingFieldLabels = parsed.missingFields.map(field => m.fieldLabels[field]);
    const invalidUrlLabels = parsed.warnings
      .filter(warning => warning.code === 'INVALID_URL_REJECTED')
      .map(warning => m.fieldLabels[warning.field]);

    setFeedback({
      kind: 'ok',
      text: m.filledSummary(filledLabels, pendingSecretLabels, missingFieldLabels, invalidUrlLabels),
    });
    if (closePasteOnSuccess) {
      setPasteOpen(false);
      setPasteText('');
    }
    return true;
  }

  function handleApplyPaste() {
    if (busy) return;
    applyRawConfigText(pasteText, true);
  }

  async function handleQuickPaste() {
    if (busy) return;
    setFallbackPrompt(undefined);
    if (pasteOpen) {
      setPasteOpen(false);
      setFeedback(undefined);
      return;
    }
    const seq = ++pasteSeqRef.current;
    try {
      const readText = globalThis.navigator?.clipboard?.readText;
      if (typeof readText === 'function') {
        const clipText = await readText.call(globalThis.navigator.clipboard);
        if (!mountedRef.current || pasteSeqRef.current !== seq) return;
        if (clipText && clipText.trim().length > 0) {
          if (applyRawConfigText(clipText, true)) return;
          setPasteOpen(true);
          return;
        }
      }
    } catch {
      if (!mountedRef.current || pasteSeqRef.current !== seq) return;
      // Clipboard read denied or unavailable — fall back to manual paste box.
    }
    if (!mountedRef.current || pasteSeqRef.current !== seq) return;
    setPasteOpen(true);
    setFeedback(undefined);
  }

  return (
    <div className="settings-ai-helper settings-sync-quickbar" data-testid="remote-sync-ai-helper">
      {header}
      <div className="settings-ai-helper-actions">
        <button
          className="settings-button"
          type="button"
          data-testid="remote-ai-paste-toggle-btn"
          aria-expanded={pasteOpen}
          disabled={busy}
          onClick={() => void handleQuickPaste()}
        >
          <PasteIcon />
          {pasteOpen ? m.hidePasteButton : m.pasteToggleButton}
        </button>

        {onRequestExportConfig && (
          <button
            className="settings-button"
            type="button"
            data-testid="remote-sync-copy-config-btn"
            disabled={busy || !canExportConfig}
            title={canExportConfig ? undefined : m.copyConfigDisabledHint}
            onClick={event => {
              setFallbackPrompt(undefined);
              onRequestExportConfig(activeTargetLabel, event.currentTarget);
            }}
          >
            {configCopied ? <PopupIcon name="check" /> : <LockIcon className="settings-ai-helper-btn-icon" />}
            {configCopied ? m.copiedConfigButton : m.copyConfigButton}
          </button>
        )}

        <button
          className="settings-button settings-ai-tonal"
          type="button"
          data-testid="remote-ai-copy-prompt-btn"
          disabled={busy}
          onClick={() => void handleCopyPrompt()}
        >
          {copied ? <PopupIcon name="check" /> : <CopyIcon />}
          {copied ? m.copiedPromptButton : m.copyPromptButton}
        </button>
      </div>

      {fallbackPrompt && (
        <div className="settings-ai-helper-panel" data-testid="remote-ai-prompt-fallback-panel">
          <div className="settings-field">
            <label htmlFor={fallbackInputId}>{m.copyFallbackLabel}</label>
            <textarea
              id={fallbackInputId}
              data-testid="remote-ai-prompt-fallback"
              className="settings-input settings-ai-helper-textarea"
              rows={5}
              readOnly
              value={fallbackPrompt}
              onFocus={event => event.currentTarget.select()}
            />
          </div>
        </div>
      )}

      {pasteOpen && (
        <div className="settings-ai-helper-panel" data-testid="remote-ai-paste-panel">
          <div className="settings-field">
            <label htmlFor={pasteInputId}>{m.pasteLabel}</label>
            <textarea
              id={pasteInputId}
              data-testid="remote-ai-paste-input"
              className="settings-input settings-ai-helper-textarea"
              rows={4}
              value={pasteText}
              placeholder={m.pastePlaceholder}
              spellCheck={false}
              disabled={busy}
              onChange={event => {
                setPasteText(event.currentTarget.value);
                setFeedback(undefined);
              }}
              onPaste={event => {
                const pasted = event.clipboardData?.getData('text');
                if (pasted && pasted.trim().length > 0) {
                  event.preventDefault();
                  setPasteText(pasted);
                  applyRawConfigText(pasted, true);
                }
              }}
              onKeyDown={event => {
                if (isSaveShortcut(event)) {
                  event.preventDefault();
                  handleApplyPaste();
                }
              }}
            />
          </div>
          <div className="settings-ai-helper-panel-actions">
            {pasteText.trim().length > 0 && (
              <button
                className="settings-button"
                type="button"
                data-testid="remote-ai-clear-btn"
                disabled={busy}
                onClick={() => {
                  setPasteText('');
                  setFeedback(undefined);
                }}
              >
                {m.clearButton}
              </button>
            )}
            <button
              className="settings-button settings-ai-tonal"
              type="button"
              data-testid="remote-ai-apply-btn"
              disabled={busy}
              onClick={handleApplyPaste}
            >
              {m.applyButton}
            </button>
          </div>
        </div>
      )}

      {feedback && (
        <p
          className={`settings-meta-line settings-ai-helper-feedback ${feedback.kind === 'error' ? 'settings-error' : 'settings-muted'}`}
          data-testid="remote-ai-helper-feedback"
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          {feedback.text}
        </p>
      )}
    </div>
  );
}
