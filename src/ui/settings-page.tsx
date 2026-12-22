import { useEffect, useRef, useState } from 'react';
import { changeSettings, logDiagnostic } from '../core/db/library';
import type { Language, Settings, Theme } from '../core/db/types';
import { boardMessages, settingsMessages } from './board-messages';
import { useMountedRef, useSettingsDocumentSync } from './library-hooks';
import { browserLanguage, messages, sidePanelSortModes } from './messages';
import { isMacPlatform } from './popup-parts';
import { SettingsCollection } from './settings-collection';
import { SegmentedChoice, SettingsRow } from './settings-confirm-modal';
import { SettingsDiagnostics } from './settings-diagnostics';
import { SettingsProjectBoards } from './settings-sync-methods';

type Preferences = Pick<Settings, 'language' | 'theme' | 'defaultSort'>;
type SettingsWords = typeof settingsMessages.en;

const languages: readonly Language[] = ['zh-CN', 'en'];
const languageNames: Record<Language, string> = { 'zh-CN': '简体中文', en: 'English' };
const themes: readonly Theme[] = ['light', 'dark', 'system'];
const plans = [
  { id: 'pro', name: 'Pro', price: 15, perSeat: false, featured: true },
  { id: 'max', name: 'Max', price: 24, perSeat: false, featured: false },
  { id: 'team', name: 'Team', price: 20, perSeat: true, featured: false },
] as const;

function AccountPlans({ t }: { t: SettingsWords }) {
  return (
    <section className="settings-card liquid-glass-card" aria-labelledby="settings-account">
      <div className="settings-section-heading">
        <div className="settings-account">
          <span className="settings-avatar" aria-hidden="true"><span className="dotmark-logo" /></span>
          <div className="settings-row-copy">
            <div className="settings-inline"><h2 id="settings-account">{t.user}</h2><span className="settings-status">{t.localEdition}</span></div>
            <p>{t.localEditionDescription}</p>
          </div>
        </div>
        <button className="settings-button settings-primary" type="button" disabled>{t.signIn}</button>
      </div>
      <div className="settings-plan-section">
        <div className="settings-section-heading"><h3>{t.plans}</h3><span className="settings-muted">{t.comingLater}</span></div>
        <ul className="settings-plans">
          {plans.map(plan => (
            <li className="settings-inset settings-plan" key={plan.id} data-featured={plan.featured || undefined}>
              <div className="settings-section-heading"><h4>{plan.name}</h4><span className="settings-price">{t.planPriceUsd(plan.price, plan.perSeat)}</span></div>
              <ul className="settings-plan-details">{t.planFeatures[plan.id].map(feature => <li key={feature}>{feature}</li>)}</ul>
              <button className={`settings-button${plan.featured ? ' settings-primary' : ''}`} type="button" disabled>{t.selectPlan(plan.name)}</button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function AiSettings({ t }: { t: SettingsWords }) {
  const toggles = [[t.aiSummary, t.aiSummaryDescription], [t.aiNote, t.aiNoteDescription], [t.aiOrganize, t.aiOrganizeDescription]] as const;
  return (
    <section id="ai" className="settings-card liquid-glass-card" aria-labelledby="settings-ai">
      <div className="settings-section-heading"><h2 id="settings-ai">{t.ai}</h2><span className="settings-status">{t.comingLater}</span></div>
      <div className="settings-rows">
        <SettingsRow label={t.aiConnection} description={t.aiDescription}><button className="settings-button" type="button" disabled>{t.configureApi}</button></SettingsRow>
        <SettingsRow label={t.hostedCredits}><span className="settings-muted">{t.noHostedCredits}</span></SettingsRow>
        <SettingsRow label={t.classify} description={t.classifyDescription}><SegmentedChoice label={t.classify} values={[t.manual, t.automatic]} labelFor={v => v} /></SettingsRow>
        {toggles.map(([label, description]) => (
          <SettingsRow key={label} label={label} description={description}><SegmentedChoice label={label} values={[t.on, t.off]} value={t.off} labelFor={v => v} /></SettingsRow>
        ))}
      </div>
    </section>
  );
}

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
    [t.toggleSidePanel, binding('toggle-side-panel')], [t.saveCurrent, binding('save-current')],
    [t.saveWindow, binding('save-window')], [t.search, `${modifier}K`],
    [t.saveNote, `${modifier}↵`], [t.quickSave, `${modifier}S`],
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
      <AccountPlans t={t} />
      <section className="settings-card liquid-glass-card" aria-labelledby="settings-appearance">
        <div className="settings-section-heading">
          <h2 id="settings-appearance">{t.appearance}</h2>
          <span className="settings-muted" role="status">{saveState === 'saved' ? t.saved : ''}</span>
        </div>
        <div className="settings-rows">
          <SettingsRow label={t.language} description={t.languageDescription}>
            <SegmentedChoice label={t.language} value={locale} values={languages} labelFor={v => languageNames[v]} onChange={settings && (language => save({ language }))} />
          </SettingsRow>
          <SettingsRow label={t.theme} description={t.themeDescription}>
            <SegmentedChoice label={t.theme} value={settings?.theme ?? 'system'} values={themes} labelFor={v => shared.themeOptions[v]} onChange={settings && (theme => save({ theme }))} />
          </SettingsRow>
          <SettingsRow label={t.sidePanelSort} description={t.sortDescription}>
            <SegmentedChoice label={t.sidePanelSort} value={sort} values={sortModes} labelFor={v => t.sortOptions[v]} onChange={settings && (defaultSort => save({ defaultSort }))} />
          </SettingsRow>
        </div>
        {loadFailed && <p className="settings-error" role="alert">{t.loadFailed}</p>}
        {saveState === 'failed' && <p className="settings-error" role="alert">{t.saveFailed}</p>}
      </section>
      <BrowserShortcuts locale={locale} />
      <AiSettings t={t} />
      <SettingsCollection locale={locale} />
      <SettingsProjectBoards locale={locale} settings={settings} />
      <SettingsDiagnostics locale={locale} />
    </main>
  );
}
