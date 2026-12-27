import { useEffect, useRef, useState } from 'react';
import { changeSettings, logDiagnostic } from '../core/db/library';
import type { Language, Settings, Theme } from '../core/db/types';
import { boardMessages, settingsMessages } from './board-messages';
import { listenEvents, useMountedRef, useSettingsDocumentSync } from './library-hooks';
import { browserLanguage, messages, sidePanelSortModes } from './messages';
import { isMacPlatform } from './popup-parts';
import { SettingsAi } from './settings-ai';
import { SegmentedChoice, SettingsDropdown, SettingsFeedbackLine, SettingsRow } from './settings-confirm-modal';
import { SettingsDiagnostics } from './settings-diagnostics';
import { SettingsMcpCard } from './settings-mcp';
import { SettingsPrivacyLockCard } from './settings-privacy-lock';
import { SettingsProjectBoards } from './settings-sync-methods';
import { hasAllSitePermissions, removeAllSitePermissions, requestAllSitePermissions } from './site-permissions';

type Preferences = Pick<Settings, 'language' | 'theme' | 'defaultSort'>;

const languageOptions = [
  { value: 'zh-CN', label: '简体中文' },
  { value: 'zh-TW', label: '繁體中文' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: '日本語' },
  { value: 'es', label: 'Español' },
] as const;
const themes: readonly Theme[] = ['light', 'dark', 'system'];

function BrowserShortcuts({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const [commands, setCommands] = useState<chrome.commands.Command[]>();
  const [readFailed, setReadFailed] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const mountedRef = useMountedRef();
  const modifier = isMacPlatform() ? '⌘' : 'Ctrl+';

  useEffect(() => {
    let request = 0;
    async function refresh() {
      const current = ++request;
      try {
        const registered = await chrome.commands.getAll();
        if (current === request) { setCommands(registered); setReadFailed(false); }
      } catch {
        if (current === request) { setReadFailed(true); void logDiagnostic('settings', 'shortcut-read-failed'); }
      }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    return () => { request++; window.removeEventListener('focus', refresh); };
  }, []);

  function openBrowserShortcuts() {
    setOpenFailed(false);
    void chrome.tabs.create({ url: import.meta.env.EDGE ? 'edge://extensions/shortcuts' : 'chrome://extensions/shortcuts' }).catch(() => {
      if (mountedRef.current) setOpenFailed(true);
      void logDiagnostic('settings', 'shortcut-open-failed');
    });
  }

  const binding = (name: string) => (readFailed ? '—' : commands ? commands.find(c => c.name === name)?.shortcut || t.unassigned : t.loading);
  const items = [
    [t.toggleSidePanel, binding('toggle-side-panel')],
    [t.saveCurrent, binding('save-current')],
    [t.search, `${modifier}K`],
    [t.quickSave, `${modifier}S`],
  ] as const;

  return (
    <section className="settings-card liquid-glass-card" aria-labelledby="settings-shortcuts">
      <div className="settings-section-heading">
        <h2 id="settings-shortcuts">{t.shortcuts}</h2>
        <button className="settings-button" type="button" onClick={openBrowserShortcuts}>{t.editShortcuts}<span aria-hidden="true">↗</span></button>
      </div>
      <dl className="settings-shortcut-grid">
        {items.map(([label, action]) => <div className="settings-inset settings-shortcut" key={label}><dt>{label}</dt><dd><kbd>{action}</kbd></dd></div>)}
      </dl>
      {readFailed && <p className="settings-error" role="alert">{t.shortcutLoadFailed}</p>}
      {openFailed && <p className="settings-error" role="alert">{t.shortcutOpenFailed}</p>}
    </section>
  );
}

export function SettingsPage() {
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveState, setSaveState] = useState<'saved' | 'failed'>();
  const [autoFetchGranted, setAutoFetchGranted] = useState(false);
  const [autoFetchBusy, setAutoFetchBusy] = useState(false);
  const [autoFetchFeedback, setAutoFetchFeedback] = useState<boolean>();
  const mountedRef = useMountedRef();
  const saveSeqRef = useRef(0);
  const settings = useSettingsDocumentSync({
    titleFor: lang => `DotMark · ${boardMessages[lang].settings}`,
    onError: () => { setLoadFailed(true); void logDiagnostic('settings', 'read-failed'); },
  });
  const locale = settings?.language ?? browserLanguage();
  const shared = messages[locale];
  const t = settingsMessages[locale];
  const title = boardMessages[locale].settings;
  const sort = settings?.defaultSort ?? 'custom';
  const sortModes = sidePanelSortModes.includes(sort) ? sidePanelSortModes : [...sidePanelSortModes, sort];

  useEffect(() => { if (window.location.hash === '#ai') document.getElementById('ai')?.scrollIntoView?.({ block: 'start' }); }, []);

  useEffect(() => {
    let alive = true;
    let seq = 0;
    async function syncSitePermission() {
      const current = ++seq;
      const granted = await hasAllSitePermissions();
      if (alive && current === seq) {
        setAutoFetchGranted(granted);
        setAutoFetchFeedback(prev => (prev === granted ? prev : undefined));
      }
    }
    const stop = listenEvents([chrome.permissions?.onAdded, chrome.permissions?.onRemoved], () => { void syncSitePermission(); });
    void syncSitePermission();
    return () => { alive = false; seq++; stop(); };
  }, []);

  async function toggleAutoFetch(enabled: boolean) {
    if (autoFetchBusy) return;
    const change = enabled ? requestAllSitePermissions() : removeAllSitePermissions();
    setAutoFetchBusy(true);
    setAutoFetchFeedback(undefined);
    try {
      if (await change && mountedRef.current) {
        setAutoFetchGranted(enabled);
        setAutoFetchFeedback(enabled);
      }
    } finally {
      if (mountedRef.current) setAutoFetchBusy(false);
    }
  }

  function save(changes: Partial<Preferences>) {
    const seq = ++saveSeqRef.current;
    setSaveState(undefined);
    void changeSettings(changes).then(() => {
      if (mountedRef.current && seq === saveSeqRef.current) setSaveState('saved');
    }, () => {
      if (mountedRef.current && seq === saveSeqRef.current) setSaveState('failed');
      void logDiagnostic('settings', 'save-failed');
    });
  }

  return (
    <main className="settings-shell">
      <header className="settings-header">
        <div className="settings-row-copy"><h1>{title}</h1><p>{t.settingsDescription}</p></div>
        <a className="settings-button" href="board.html"><span aria-hidden="true">←</span>{t.returnToBoard}</a>
      </header>
      <section className="settings-card liquid-glass-card" aria-labelledby="settings-appearance">
        <div className="settings-section-heading">
          <h2 id="settings-appearance">{t.appearance}</h2>
          <span className="settings-muted" role="status">{saveState === 'saved' ? t.saved : ''}</span>
        </div>
        <div className="settings-rows">
          <SettingsRow label={t.language} description={t.languageDescription}>
            <SettingsDropdown
              testId="settings-language-select"
              label={t.language}
              value={locale}
              options={languageOptions}
              optionDataAttr="data-language"
              disabled={!settings}
              onChange={language => save({ language })}
            />
          </SettingsRow>
          <SettingsRow label={t.theme} description={t.themeDescription}>
            <SegmentedChoice label={t.theme} value={settings?.theme ?? 'system'} values={themes} labelFor={v => shared.themeOptions[v]} onChange={settings && (theme => save({ theme }))} />
          </SettingsRow>
          <SettingsRow label={t.sidePanelSort} description={t.sortDescription}>
            <SegmentedChoice label={t.sidePanelSort} value={sort} values={sortModes} labelFor={v => t.sortOptions[v]} onChange={settings && (defaultSort => save({ defaultSort }))} />
          </SettingsRow>
          <div className="settings-row" data-testid="bookmark-auto-fetch-card">
            <div className="settings-row-copy">
              <div className="settings-inline">
                <span>{t.autoFetchBookmarkMeta}</span>
                <span className="settings-status" data-active={autoFetchGranted || undefined}>
                  {autoFetchGranted ? t.autoFetchStatusOn : t.autoFetchStatusOff}
                </span>
              </div>
              <p>{t.autoFetchBookmarkMetaHint}</p>
              <SettingsFeedbackLine feedback={autoFetchFeedback === undefined ? undefined : { kind: 'ok', text: autoFetchFeedback ? t.autoFetchEnabled : t.autoFetchDisabled }} />
            </div>
            <div className="settings-actions">
              <input
                className="settings-switch"
                type="checkbox"
                role="switch"
                aria-label={t.autoFetchBookmarkMeta}
                checked={autoFetchGranted}
                disabled={autoFetchBusy}
                onChange={event => void toggleAutoFetch(event.currentTarget.checked)}
              />
            </div>
          </div>
        </div>
        {loadFailed && <p className="settings-error" role="alert">{t.loadFailed}</p>}
        {saveState === 'failed' && <p className="settings-error" role="alert">{t.saveFailed}</p>}
      </section>
      <BrowserShortcuts locale={locale} />
      <SettingsAi locale={locale} settings={settings} />
      <SettingsProjectBoards locale={locale} settings={settings} />
      <SettingsPrivacyLockCard locale={locale} />
      <SettingsMcpCard locale={locale} />
      <SettingsDiagnostics locale={locale} />
    </main>
  );
}
