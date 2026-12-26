import { useEffect, useRef, useState } from 'react';
import type { Language } from '../core/db/types';
import {
  exportAiKnowledgeSnapshot,
  getAiKnowledgePrivacySummary,
  type AiKnowledgePrivacySummary,
} from '../core/sync/ai-knowledge-export';
import { useBusyFeedbackTask, useLiveSubscription } from './library-hooks';
import { PopupIcon } from './popup-parts';
import { SettingsFeedbackLine, SettingsInsetCard, SettingsRow } from './settings-confirm-modal';
import { settingsMcpMessages } from './settings-mcp-messages';
import { downloadTextFile, type SettingsFeedback } from './settings-transfer-helpers';

export const AI_KNOWLEDGE_EXPORT_FILENAME = 'dotmark-ai-knowledge.json';

export function buildMcpClientConfigJson(
  serverPath = '/path/to/DotMark/mcp/dotmark-mcp-server.mjs',
  dataPath = '~/Downloads/dotmark-ai-knowledge.json',
): string {
  return JSON.stringify(
    {
      mcpServers: {
        dotmark: {
          command: 'node',
          args: [serverPath],
          env: {
            DOTMARK_DATA_PATH: dataPath,
          },
        },
      },
    },
    null,
    2,
  );
}

export function SettingsMcpCard({ locale, defaultExpanded = false }: { locale: Language; defaultExpanded?: boolean }) {
  const t = settingsMcpMessages[locale];
  const { busy: exportBusy, mountedRef, feedback: exportFeedback, setFeedback: setExportFeedback, run: runExport } = useBusyFeedbackTask();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [privacySummary, setPrivacySummary] = useState<AiKnowledgePrivacySummary>();
  const [showPreview, setShowPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<SettingsFeedback>();
  const copyTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
  }, []);

  useLiveSubscription(
    () => getAiKnowledgePrivacySummary(),
    [],
    {
      onNext: summary => setPrivacySummary(summary),
      onError: () => setPrivacySummary(undefined),
    },
  );

  const mcpConfigJson = buildMcpClientConfigJson();
  const hasSkippedPrivate = Boolean(
    privacySummary && (privacySummary.excludedPrivateBoardsCount > 0 || privacySummary.excludedPrivateBookmarkFoldersCount > 0),
  );
  const privacyBadgeText = hasSkippedPrivate && privacySummary
    ? t.privacyBadgeCounts(privacySummary.excludedPrivateBoardsCount, privacySummary.excludedPrivateBookmarkFoldersCount)
    : t.privacyBadgeDefault;

  function handleExportSnapshot() {
    void runExport(async () => {
      const snapshot = await exportAiKnowledgeSnapshot();
      if (!mountedRef.current) return;
      downloadTextFile(JSON.stringify(snapshot, null, 2), 'application/json', AI_KNOWLEDGE_EXPORT_FILENAME);
      setPrivacySummary({
        excludedPrivateBoardsCount: snapshot.excludedPrivateBoardsCount,
        excludedPrivateBookmarkFoldersCount: snapshot.excludedPrivateBookmarkFoldersCount,
      });
      const text = snapshot.bookmarksOmittedForPrivacy
        ? t.exportSuccessBookmarksOmitted(
          snapshot.stats.itemCount,
          snapshot.stats.projectCount,
          snapshot.stats.noteCount,
          snapshot.excludedPrivateBoardsCount,
          snapshot.excludedPrivateBookmarkFoldersCount,
        )
        : t.exportSuccess(
          snapshot.stats.itemCount,
          snapshot.stats.projectCount,
          snapshot.stats.noteCount,
          snapshot.stats.bookmarkCount,
          snapshot.excludedPrivateBoardsCount,
          snapshot.excludedPrivateBookmarkFoldersCount,
        );
      setExportFeedback({ kind: 'ok', text });
    }, t.exportFailed);
  }

  async function handleCopyConfig() {
    setCopyFeedback(undefined);
    try {
      const writeText = globalThis.navigator?.clipboard?.writeText;
      if (typeof writeText !== 'function') throw new Error('CLIPBOARD_UNAVAILABLE');
      await writeText.call(globalThis.navigator.clipboard, mcpConfigJson);
      if (!mountedRef.current) return;
      setCopied(true);
      setCopyFeedback({ kind: 'ok', text: t.copySuccess });
      if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = undefined;
        if (mountedRef.current) setCopied(false);
      }, 2_000);
    } catch {
      if (!mountedRef.current) return;
      setShowPreview(true);
      setCopyFeedback({ kind: 'error', text: t.copyFailed });
    }
  }

  return (
    <section id="mcp" className="settings-card liquid-glass-card" aria-labelledby="settings-mcp" data-testid="settings-mcp-card">
      <div className="settings-section-heading">
        <div className="settings-row-copy">
          <h2 id="settings-mcp">{t.sectionTitle}</h2>
          <p>{t.sectionDescription}</p>
        </div>
        <div className="settings-mcp-header-actions">
          <span
            className="settings-status"
            data-active={hasSkippedPrivate || undefined}
            data-testid="mcp-privacy-badge"
          >
            {privacyBadgeText}
          </span>
          <button
            type="button"
            className="settings-button"
            data-testid="mcp-expand-toggle"
            aria-expanded={expanded}
            onClick={() => setExpanded(prev => !prev)}
          >
            {expanded ? t.collapseSection : t.expandSection}
          </button>
        </div>
      </div>

      {expanded && (
        <>
          <SettingsInsetCard
            testId="mcp-export-card"
            icon="description"
            title={t.exportCardTitle}
            badge={t.exportCardBadge}
          >
            <SettingsRow label={t.exportRowLabel} description={t.exportRowDescription}>
              <button
                type="button"
                className="settings-button settings-primary"
                data-testid="mcp-export-button"
                disabled={exportBusy}
                onClick={handleExportSnapshot}
              >
                {exportBusy ? t.exportingButton : t.exportButton}
              </button>
            </SettingsRow>
            <SettingsFeedbackLine feedback={exportFeedback} spaced />
          </SettingsInsetCard>

          <SettingsInsetCard
            testId="mcp-config-card"
            icon="terminal"
            title={t.configCardTitle}
            badge={t.configCardBadge}
          >
            <SettingsRow label={t.configRowLabel} description={t.configRowDescription}>
              <button
                type="button"
                className="settings-button"
                data-testid="mcp-toggle-config-button"
                onClick={() => setShowPreview(prev => !prev)}
              >
                {showPreview ? t.hideConfigButton : t.showConfigButton}
              </button>
              <button
                type="button"
                className="settings-button settings-primary"
                data-testid="mcp-copy-config-button"
                onClick={() => void handleCopyConfig()}
              >
                {copied ? t.copiedConfigButton : t.copyConfigButton}
              </button>
            </SettingsRow>
            {showPreview && (
              <div className="settings-diff-panel" data-testid="mcp-config-preview">
                <pre className="settings-code-preview">
                  <code>{mcpConfigJson}</code>
                </pre>
              </div>
            )}
            <SettingsFeedbackLine feedback={copyFeedback} spaced />
          </SettingsInsetCard>

          <div className="settings-hint" role="note">
            <PopupIcon name="help" className="settings-hint-icon" />
            <span>{t.skillHint}</span>
          </div>
        </>
      )}
    </section>
  );
}
