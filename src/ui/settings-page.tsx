import { liveQuery } from 'dexie';
import { useEffect, useState, type ReactNode } from 'react';
import { db } from '../core/db/database';
import { changeSettings, getSettings } from '../core/db/library';
import type { Language, Settings, Theme } from '../core/db/types';
import { boardMessages, settingsMessages } from './board-messages';
import { browserLanguage, messages, sidePanelSortModes } from './messages';
import { PopupIcon } from './popup-parts';

type Preferences = Pick<Settings, 'language' | 'theme' | 'defaultSort'>;
const languages: readonly Language[] = ['zh-CN', 'en'];
const languageNames: Record<Language, string> = { 'zh-CN': '简体中文', en: 'English' };
const themes: readonly Theme[] = ['light', 'dark', 'system'];
const plans = [
  { name: 'Plus', price: 19, pages: 1_000, credits: 500 },
  { name: 'Pro', price: 39, pages: 10_000, credits: 2_500 },
  { name: 'Ultra', price: 79, pages: null, credits: 10_000 },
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

function AccountPlans({ t, locale }: { t: SettingsWords; locale: Language }) {
  const number = new Intl.NumberFormat(locale);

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
        {plans.map(plan => <li className="settings-inset settings-plan" key={plan.name} data-featured={plan.name === 'Pro' || undefined}>
          <div className="settings-section-heading"><h4>{plan.name}</h4><span className="settings-price">{t.planPrice(plan.price)}</span></div>
          <ul className="settings-plan-details">
            <li>{plan.pages === null ? t.unlimitedPages : t.planPages(number.format(plan.pages))}</li>
            <li>{t.planCredits(number.format(plan.credits))}</li>
          </ul>
          <button className={`settings-button${plan.name === 'Pro' ? ' settings-primary' : ''}`} type="button" disabled>
            {t.selectPlan(plan.name)}
          </button>
        </li>)}
      </ul>
    </div>
  </section>;
}

function AiSettings({ t }: { t: SettingsWords }) {
  return <section id="ai" tabIndex={-1} className="settings-card liquid-glass-card" aria-labelledby="settings-ai">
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

function CollectionSettings({ t }: { t: SettingsWords }) {
  return <section className="settings-card liquid-glass-card" aria-labelledby="settings-collection">
    <div className="settings-section-heading">
      <div className="settings-row-copy"><h2 id="settings-collection">{t.collection}</h2><p>{t.collectionDescription}</p></div>
      <span className="settings-status">{t.comingLater}</span>
    </div>
    <div className="settings-inset">
      <h3><PopupIcon name="bookmark" />{t.bookmarkSync}</h3>
      <SettingsRow label={t.bookmarkSyncDescription}>
        <button className="settings-button" type="button" disabled>{t.previewChanges}</button>
        <button className="settings-button settings-primary" type="button" disabled>{t.syncNow}</button>
      </SettingsRow>
    </div>
    <div className="settings-inset">
      <h3><PopupIcon name="swap_vert" />{t.importExport}</h3>
      <div className="settings-transfer-grid">
        {[
          ['DotMark JSON', t.jsonDescription, t.importJson, t.exportJson],
          ['HTML', t.htmlDescription, t.importHtml, t.exportHtml],
        ].map(([format, description, importLabel, exportLabel]) => <div className="settings-inset settings-transfer" key={format}>
          <div className="settings-row-copy"><h4>{format}</h4><p>{description}</p></div>
          <div className="settings-actions">
            <button className="settings-button" type="button" disabled>{importLabel}</button>
            <button className="settings-button" type="button" disabled>{exportLabel}</button>
          </div>
        </div>)}
      </div>
    </div>
    <div className="settings-inset">
      <h3><PopupIcon name="folder" />{t.cloudSync}</h3>
      <SettingsRow label={t.cloudSyncDescription}>
        <input className="settings-switch" type="checkbox" role="switch" aria-label={t.cloudSync} disabled />
        <button className="settings-button" type="button" disabled>{t.syncNow}</button>
      </SettingsRow>
    </div>
    <p className="settings-hint"><PopupIcon name="help" />{t.browserSyncHint}</p>
  </section>;
}

function DataSettings({ t, settings }: { t: SettingsWords; settings?: Settings }) {
  return <section className="settings-card liquid-glass-card" aria-labelledby="settings-data">
    <div className="settings-section-heading"><h2 id="settings-data">{t.dataManagement}</h2><span className="settings-status">{t.comingLater}</span></div>
    <div className="settings-rows">
      <SettingsRow label={t.syncMethods} description={t.syncMethodsDescription}>
        <button className="settings-button" type="button" disabled>{t.configure}</button>
      </SettingsRow>
      <SettingsRow label={t.archiveCleanup} description={t.archiveCleanupDescription}>
        <select className="settings-period" aria-label={t.archiveCleanup} value={settings?.archiveCleanDays ?? 30} disabled>
          {[7, 30, 90].map(days => <option value={days} key={days}>{t.days(days)}</option>)}
        </select>
        <button className="settings-button" type="button" disabled>{t.clearNow}</button>
      </SettingsRow>
      <SettingsRow label={t.readCleanup} description={t.readCleanupDescription}>
        <select className="settings-period" aria-label={t.readCleanup} value={settings?.readCleanDays ?? 90} disabled>
          {[30, 90, 180].map(days => <option value={days} key={days}>{t.days(days)}</option>)}
        </select>
        <input className="settings-switch" type="checkbox" role="switch" aria-label={t.readCleanup} disabled />
      </SettingsRow>
      <SettingsRow label={t.backup} description={t.backupDescription}>
        <button className="settings-button" type="button" disabled>{t.importJson}</button>
        <button className="settings-button" type="button" disabled>{t.exportJson}</button>
      </SettingsRow>
      <SettingsRow label={t.clearAll} description={t.clearAllDescription}>
        <button className="settings-button settings-danger" type="button" disabled>{t.clearAll}</button>
      </SettingsRow>
      <SettingsRow label={t.reset} description={t.resetDescription}>
        <button className="settings-button settings-danger" type="button" disabled>{t.reset}</button>
      </SettingsRow>
    </div>
  </section>;
}

function BrowserShortcuts({ locale }: { locale: Language }) {
  const t = settingsMessages[locale];
  const [commands, setCommands] = useState<chrome.commands.Command[]>();
  const [readFailed, setReadFailed] = useState(false);
  const [openFailed, setOpenFailed] = useState(false);
  const modifier = /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl+';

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
        if (current === request) setReadFailed(true);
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
    void chrome.tabs.create({ url }).catch(() => setOpenFailed(true));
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
  const [pageCount, setPageCount] = useState<number | null>();
  const locale = settings?.language ?? browserLanguage();
  const shared = messages[locale];
  const t = settingsMessages[locale];
  const title = boardMessages[locale].settings;
  const sort = settings?.defaultSort ?? 'custom';
  const sortModes = sidePanelSortModes.includes(sort) ? sidePanelSortModes : [...sidePanelSortModes, sort];

  useEffect(() => {
    const preferences = liveQuery(getSettings).subscribe({
      next(value) {
        document.documentElement.dataset.theme = value.theme;
        setSettings(value);
      },
      error: () => setLoadFailed(true),
    });
    const count = liveQuery(() => db.items
      .filter(item => item.entryType === 'webpage' && item.deletedAt === null).count()).subscribe({
      next: setPageCount,
      error: () => setPageCount(null),
    });
    return () => {
      preferences.unsubscribe();
      count.unsubscribe();
    };
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = `DotMark · ${title}`;
  }, [locale, title]);

  useEffect(() => {
    if (window.location.hash === '#ai') document.getElementById('ai')?.focus();
  }, []);

  function save(changes: Partial<Preferences>) {
    setSaveState(undefined);
    void changeSettings(changes).then(() => setSaveState('saved'), () => setSaveState('failed'));
  }

  return <main className="settings-shell">
    <header className="settings-header">
      <div className="settings-row-copy"><h1>{title}</h1><p>{t.settingsDescription}</p></div>
      <a className="settings-button" href="board.html"><span aria-hidden="true">←</span>{t.returnToBoard}</a>
    </header>

    <AccountPlans t={t} locale={locale} />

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
    <CollectionSettings t={t} />
    <DataSettings t={t} settings={settings} />

    <details className="settings-card settings-diagnostics liquid-glass-card">
      <summary><PopupIcon name="help" />{t.diagnostics}<PopupIcon name="expand_more" className="settings-chevron" /></summary>
      <dl className="settings-rows">
        <div className="settings-row"><dt>{t.savedPages}</dt>
          <dd>{pageCount === null ? t.diagnosticsFailed : pageCount?.toLocaleString(locale) ?? t.loading}</dd></div>
        <div className="settings-row"><dt>{t.version}</dt><dd>{chrome.runtime.getManifest().version}</dd></div>
      </dl>
    </details>
  </main>;
}
