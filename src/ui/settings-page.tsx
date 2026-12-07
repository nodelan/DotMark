import { liveQuery } from 'dexie';
import { useEffect, useState } from 'react';
import { db } from '../core/db/database';
import { changeSettings, getSettings } from '../core/db/library';
import type { Language, Settings, Theme } from '../core/db/types';
import { boardMessages, settingsMessages } from './board-messages';
import { browserLanguage, messages, sidePanelSortModes } from './messages';
import { PopupIcon } from './popup-parts';

type Preferences = Pick<Settings, 'language' | 'theme' | 'defaultSort'>;
const languages: readonly Language[] = ['zh-CN', 'en'];
const languageNames: Record<Language, string> = { 'zh-CN': '简体中文', en: 'English' };
const themes: readonly Theme[] = ['system', 'light', 'dark'];

function PreferenceSelect<Value extends string>({ label, value, values, labels, disabled, onChange }: {
  label: string;
  value: Value;
  values: readonly Value[];
  labels: Record<Value, string>;
  disabled: boolean;
  onChange: (value: Value) => void;
}) {
  return <label className="settings-row">
    <span>{label}</span>
    <select value={value} disabled={disabled} onChange={event => {
      const selected = values[event.currentTarget.selectedIndex];
      if (selected !== undefined) onChange(selected);
    }}>
      {values.map(option => <option key={option} value={option}>{labels[option]}</option>)}
    </select>
  </label>;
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
      <h2 id="settings-shortcuts"><span className="settings-symbol" aria-hidden="true">⌨︎</span>{t.shortcuts}</h2>
      <button className="settings-button" type="button" onClick={openBrowserShortcuts}>
        {t.editShortcuts}<span aria-hidden="true">↗</span>
      </button>
    </div>
    <dl className="settings-rows">
      <div className="settings-row"><dt>{t.saveCurrent}</dt><dd><kbd>{binding('save-current')}</kbd></dd></div>
      <div className="settings-row"><dt>{t.saveWindow}</dt><dd><kbd>{binding('save-window')}</kbd></dd></div>
      <div className="settings-row"><dt>{t.quickSave}</dt><dd><kbd>{modifier}S</kbd></dd></div>
      <div className="settings-row"><dt>{t.search}</dt><dd><kbd>{modifier}K</kbd></dd></div>
      <div className="settings-row"><dt>{t.saveNote}</dt><dd><kbd>{modifier}↵</kbd></dd></div>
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
      <div className="settings-heading">
        <span className="settings-brand" aria-hidden="true"><span className="dotmark-logo" /></span>
        <div>
          <div className="settings-edition">DotMark · {t.localEdition}</div>
          <h1>{title}</h1>
        </div>
      </div>
      <a className="settings-button" href="board.html"><span aria-hidden="true">←</span>{t.returnToBoard}</a>
      <p>{t.settingsDescription}</p>
    </header>

    <section className="settings-card liquid-glass-card" aria-labelledby="settings-appearance">
      <div className="settings-section-heading">
        <h2 id="settings-appearance"><PopupIcon name="swap_vert" />{t.appearance}</h2>
        <span className="settings-muted" role="status">{saveState === 'saved' ? t.saved : ''}</span>
      </div>
      <div className="settings-rows">
        <PreferenceSelect label={t.language} value={locale} values={languages} labels={languageNames} disabled={!settings}
          onChange={language => save({ language })} />
        <PreferenceSelect label={t.theme} value={settings?.theme ?? 'system'} values={themes} labels={shared.themeOptions} disabled={!settings}
          onChange={theme => save({ theme })} />
        <PreferenceSelect label={t.sidePanelSort} value={sort} values={sortModes} labels={shared.sortOptions} disabled={!settings}
          onChange={defaultSort => save({ defaultSort })} />
      </div>
      {loadFailed && <p className="settings-error" role="alert">{t.loadFailed}</p>}
      {saveState === 'failed' && <p className="settings-error" role="alert">{t.saveFailed}</p>}
    </section>

    <BrowserShortcuts locale={locale} />

    <div className="settings-card settings-planned liquid-glass-card">
      {[
        { id: 'ai', icon: 'auto_awesome', heading: t.ai, description: t.aiDescription },
        { id: 'bookmark-sync', icon: 'bookmark', heading: t.bookmarkSync, description: t.bookmarkSyncDescription },
        { id: 'data-management', icon: 'description', heading: t.dataManagement, description: t.dataManagementDescription },
      ].map(section => <section key={section.id} id={section.id} tabIndex={-1} aria-labelledby={`${section.id}-title`}>
        <div>
          <h2 id={`${section.id}-title`}><PopupIcon name={section.icon} />{section.heading}</h2>
          <p>{section.description}</p>
        </div>
        <span className="settings-status">{t.comingLater}</span>
      </section>)}
    </div>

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
