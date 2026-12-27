import { useEffect, useRef, useState } from 'react';
import type { Language } from '../core/db/types';
import {
  getAiKnowledgePrivacySummary,
  type AiKnowledgePrivacySummary,
} from '../core/sync/ai-knowledge-export';
import { useLiveSubscription, useMountedRef } from './library-hooks';
import { PopupIcon } from './popup-parts';
import { SettingsFeedbackLine, SettingsInsetCard, SettingsRow } from './settings-confirm-modal';
import { settingsMcpMessages } from './settings-mcp-messages';
import { downloadTextFile, type SettingsFeedback } from './settings-transfer-helpers';

export const AI_KNOWLEDGE_EXPORT_FILENAME = 'dotmark-ai-knowledge.json';
export const SKILL_DOWNLOAD_FILENAME = 'SKILL.md';
export const GITHUB_SKILL_RAW_URL = 'https://raw.githubusercontent.com/nodelan/DotMark/main/skills/dotmark-knowledge/SKILL.md';
export const GITHUB_SKILL_PAGE_URL = 'https://github.com/nodelan/DotMark/blob/main/skills/dotmark-knowledge/SKILL.md';
export const GITHUB_MCP_README_URL = 'https://github.com/nodelan/DotMark/blob/main/mcp/README.md';
const SKILL_DOWNLOAD_TIMEOUT_MS = 10_000;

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

export function SettingsMcpCard({ locale }: { locale: Language }) {
  const t = settingsMcpMessages[locale];
  const mountedRef = useMountedRef();
  const [privacySummary, setPrivacySummary] = useState<AiKnowledgePrivacySummary>();
  const [showPreview, setShowPreview] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<SettingsFeedback>();
  const [downloadingSkill, setDownloadingSkill] = useState(false);
  const [skillFeedback, setSkillFeedback] = useState<SettingsFeedback>();
  const copyTimerRef = useRef<number | undefined>(undefined);
  const skillAbortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => () => {
    if (copyTimerRef.current !== undefined) window.clearTimeout(copyTimerRef.current);
    skillAbortRef.current?.abort();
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

  async function handleDownloadSkill() {
    if (downloadingSkill) return;
    setSkillFeedback(undefined);
    setDownloadingSkill(true);
    const controller = typeof AbortController === 'function' ? new AbortController() : undefined;
    skillAbortRef.current = controller;
    const timer = controller ? window.setTimeout(() => controller.abort(), SKILL_DOWNLOAD_TIMEOUT_MS) : undefined;
    try {
      const response = await fetch(GITHUB_SKILL_RAW_URL, {
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        ...(controller ? { signal: controller.signal } : {}),
      });
      if (!response.ok) throw new Error(`HTTP_${response.status}`);
      const content = await response.text();
      if (!content.trim()) throw new Error('EMPTY_SKILL_CONTENT');
      if (!mountedRef.current) return;
      downloadTextFile(content, 'text/markdown;charset=utf-8', SKILL_DOWNLOAD_FILENAME);
      setSkillFeedback({ kind: 'ok', text: t.skillDownloadSuccess });
    } catch {
      if (!mountedRef.current) return;
      setSkillFeedback({ kind: 'error', text: t.skillDownloadFailed });
    } finally {
      if (timer !== undefined) window.clearTimeout(timer);
      if (skillAbortRef.current === controller) skillAbortRef.current = undefined;
      if (mountedRef.current) setDownloadingSkill(false);
    }
  }

  return (
    <section id="mcp" className="settings-card liquid-glass-card" aria-labelledby="settings-mcp" data-testid="settings-mcp-card">
      <div className="settings-section-heading">
        <div className="settings-row-copy">
          <h2 id="settings-mcp">{t.sectionTitle}</h2>
          <p>{t.sectionDescription}</p>
        </div>
        <span
          className="settings-status"
          data-active={hasSkippedPrivate || undefined}
          data-testid="mcp-privacy-badge"
        >
          {privacyBadgeText}
        </span>
      </div>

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

      <SettingsInsetCard
        testId="mcp-skill-card"
        icon="description"
        title={t.skillCardTitle}
        badge={t.skillCardBadge}
      >
        <SettingsRow label={t.skillRowLabel} description={t.skillRowDescription}>
          <a
            className="settings-button"
            href={GITHUB_SKILL_PAGE_URL}
            target="_blank"
            rel="noreferrer"
            data-testid="mcp-skill-github-link"
          >
            {t.viewSkillOnGithubButton}
            <span aria-hidden="true">↗</span>
          </a>
          <button
            type="button"
            className="settings-button settings-primary"
            data-testid="mcp-download-skill-button"
            disabled={downloadingSkill}
            onClick={() => void handleDownloadSkill()}
          >
            {downloadingSkill ? t.downloadingSkillButton : t.downloadSkillButton}
          </button>
        </SettingsRow>
        <SettingsFeedbackLine feedback={skillFeedback} spaced />
      </SettingsInsetCard>

      <div className="settings-hint" role="note">
        <PopupIcon name="help" className="settings-hint-icon" />
        <span>
          {t.docsHintPrefix}
          <a
            className="settings-hint-link"
            href={GITHUB_MCP_README_URL}
            target="_blank"
            rel="noreferrer"
            data-testid="mcp-readme-link"
          >
            {t.docsHintLinkLabel}
            <span aria-hidden="true"> ↗</span>
          </a>
          {t.docsHintSuffix}
        </span>
      </div>
    </section>
  );
}
