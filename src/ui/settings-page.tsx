import { liveQuery } from 'dexie';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { changeSettings, getSettings, logDiagnostic } from '../core/db/library';
import type { Language, Settings, Theme } from '../core/db/types';
import { boardMessages, settingsMessages } from './board-messages';
import { browserLanguage, messages, sidePanelSortModes } from './messages';
import { SettingsCollection } from './settings-collection';
import { SettingsDiagnostics } from './settings-diagnostics';
import { SettingsProjectBoards } from './settings-sync-methods';

type Preferences = Pick<Settings, 'language' | 'theme' | 'defaultSort'>;
const languages: readonly Language[] = ['zh-CN', 'en'];
const languageNames: Record<Language, string> = { 'zh-CN': '简体中文', en: 'English' };
const themes: readonly Theme[] = ['light', 'dark', 'system'];
const plans = [
  { id: 'pro', name: 'Pro', price: 15, perSeat: false, featured: true },
  { id: 'max', name: 'Max', price: 24, perSeat: false, featured: false },
  { id: 'team', name: 'Team', price: 20, perSeat: true, featured: false },
] as const;
type SettingsWords = typeof settingsMessages.en;

function SettingsRow({ label, description, children }: { label: string; description?: string; children: ReactNode }) {
  return <div className="settings-row">
    <div className="settings-row-copy">
      <span>{label}</span>
      {description && <p>{description}</p>}
    </div>
    <div className="settings-actions">{children}</div>
  </div>;
}

function SegmentedChoice<Value extends string>({ label, value, values, labelFor, onChange }: {
  label: string;
  value?: Value;
  values: readonly Value[];
  labelFor: (value: Value) => string;
  onChange?: (value: Value) => void;
}) {
  return <div className="settings-segments" role="group" aria-label={label}>
    {values.map(option => <button key={option} type="button" value={option} aria-pressed={value === option} disabled={!onChange}
      onClick={() => onChange?.(option)}>{labelFor(option)}</button>)}
  </div>;
}

function AccountPlans({ t }: { t: SettingsWords }) {
  return <section className="settings-card liquid-glass-card" aria-labelledby="settings-account">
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
        {plans.map(plan => <li className="settings-inset settings-plan" key={plan.id} data-featured={plan.featured || undefined}>
          <div className="settings-section-heading"><h4>{plan.name}</h4><span className="settings-price">{t.planPriceUsd(plan.price, plan.perSeat)}</span></div>
          <ul className="settings-plan-details">
            {t.planFeatures[plan.id].map(feature => <li key={feature}>{feature}</li>)}
          </ul>
          <button className={`settings-button${plan.featured ? ' settings-primary' : ''}`} type="button" disabled>
            {t.selectPlan(plan.name)}
          </button>
        </li>)}
      </ul>
    </div>
  </section>;
}

function AiSettings({ t }: { t: SettingsWords }) {
  return <section id="ai" className="settings-card liquid-glass-card" aria-labelledby="settings-ai">
    <div className="settings-section-heading"><h2 id="settings-ai">{t.ai}</h2><span className="settings-status">{t.comingLater}</span></div>
    <div className="settings-rows">
      <SettingsRow label={t.aiConnection} description={t.aiDescription}>
        <button className="settings-button" type="button" disabled>{t.configureApi}</button>
      </SettingsRow>
      <SettingsRow label={t.hostedCredits}><span className="settings-muted">{t.noHostedCredits}</span></SettingsRow>
      <SettingsRow label={t.classify} description={t.classifyDescription}>
        <SegmentedChoice label={t.classify} values={[t.manual, t.automatic]} labelFor={value => value} />
      </SettingsRow>
      {([
        [t.aiSummary, t.aiSummaryDescription],
        [t.aiNote, t.aiNoteDescription],
        [t.aiOrganize, t.aiOrganizeDescription],
      ] as const).map(([label, description]) => <SettingsRow key={label} label={label} description={description}>
        <SegmentedChoice label={label} values={[t.on, t.off]} value={t.off} labelFor={value => value} />
      </SettingsRow>)}
    </div>
  </section>;
}

function BrowserShortcuts({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const [commands, setCommands] = useState<chrome.commands.Command[]>();
  const [readFailed, setReadFailed] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const mountedRef = useRef(true);
  const modifier = /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    let request = 0;
    async function refresh() {
      const current = ++request;
      try {
        const registered = await chrome.commands.getAll();
        if (current !== request) return;
        setCommands(registered);
        setReadFailed(false);
      } catch {
        if (current === request) {
          setReadFailed(true);
          void logDiagnostic('settings', 'shortcut-read-failed');
        }
      }
    }
    void refresh();
    window.addEventListener('focus', refresh);
    return () => {
      request++;
      window.removeEventListener('focus', refresh);
    };
  }, []);

  function openBrowserShortcuts() {
    const url = import.meta.env.EDGE ? 'edge://extensions/shortcuts' : 'chrome://extensions/shortcuts';
    setOpenFailed(false);
    void chrome.tabs.create({ url }).catch(() => {
      if (mountedRef.current) setOpenFailed(true);
      void logDiagnostic('settings', 'shortcut-open-failed');
    });
  }

  function binding(name: string) {
    if (readFailed) return '—';
    return commands ? commands.find(command => command.name === name)?.shortcut || t.unassigned : t.loading;
  }

  return <section className="settings-card liquid-glass-card" aria-labelledby="settings-shortcuts">
    <div className="settings-section-heading">
      <h2 id="settings-shortcuts">{t.shortcuts}</h2>
      <button className="settings-button" type="button" onClick={openBrowserShortcuts}>
        {t.editShortcuts}<span aria-hidden="true">↗</span>
      </button>
    </div>
    <dl className="settings-shortcut-grid">
      {[
        [t.toggleSidePanel, binding('toggle-side-panel')],
        [t.saveCurrent, binding('save-current')],
        [t.saveWindow, binding('save-window')],
        [t.search, `${modifier}K`],
        [t.saveNote, `${modifier}↵`],
        [t.quickSave, `${modifier}S`],
      ].map(([label, action]) => <div className="settings-inset settings-shortcut" key={label}><dt>{label}</dt><dd><kbd>{action}</kbd></dd></div>)}
    </dl>
    {readFailed && <p className="settings-error" role="alert">{t.shortcutLoadFailed}</p>}
    {openFailed && <p className="settings-error" role="alert">{t.shortcutOpenFailed}</p>}
  </section>;
}

export function SettingsPage() {
  const [settings, setSettings] = useState<Settings>();
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveState, setSaveState] = useState<'saved' | 'failed'>();
  const mountedRef = useRef(true);
  const locale = settings?.language ?? browserLanguage();
  const shared = messages[locale];
  const t = settingsMessages[locale];
  const title = boardMessages[locale].settings;
  const sort = settings?.defaultSort ?? 'custom';
  const sortModes = sidePanelSortModes.includes(sort) ? sidePanelSortModes : [...sidePanelSortModes, sort];

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    const preferences = liveQuery(getSettings).subscribe({
      next(value) {
        document.documentElement.dataset.theme = value.theme;
        setSettings(value);
      },
      error: () => {
        setLoadFailed(true);
        void logDiagnostic('settings', 'read-failed');
      },
    });
    return () => {
      preferences.unsubscribe();
    };
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = `DotMark · ${title}`;
  }, [locale, title]);

  useEffect(() => {
    if (window.location.hash === '#ai') document.getElementById('ai')?.scrollIntoView?.({ block: 'start' });
  }, []);

  function save(changes: Partial<Preferences>) {
    setSaveState(undefined);
    void changeSettings(changes).then(() => {
      if (mountedRef.current) setSaveState('saved');
    }, () => {
      if (mountedRef.current) setSaveState('failed');
      void logDiagnostic('settings', 'save-failed');
    });
  }

  return <main className="settings-shell">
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
          <SegmentedChoice label={t.language} value={locale} values={languages} labelFor={value => languageNames[value]}
            onChange={settings && (language => save({ language }))} />
        </SettingsRow>
        <SettingsRow label={t.theme} description={t.themeDescription}>
          <SegmentedChoice label={t.theme} value={settings?.theme ?? 'system'} values={themes} labelFor={value => shared.themeOptions[value]}
            onChange={settings && (theme => save({ theme }))} />
        </SettingsRow>
        <SettingsRow label={t.sidePanelSort} description={t.sortDescription}>
          <SegmentedChoice label={t.sidePanelSort} value={sort} values={sortModes} labelFor={value => t.sortOptions[value]}
            onChange={settings && (defaultSort => save({ defaultSort }))} />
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
  </main>;
}
