import { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { changeSettings, logDiagnostic } from '../core/db/library';
import type { Language, Settings, Theme } from '../core/db/types';
import { boardMessages, settingsMessages } from './board-messages';
import { useEscapeToClose, useMountedRef, useOutsidePointerDismiss, useSettingsDocumentSync } from './library-hooks';
import { browserLanguage, messages, sidePanelSortModes } from './messages';
import { isMacPlatform, PopupIcon } from './popup-parts';
import { SettingsAi } from './settings-ai';
import { SettingsCollection } from './settings-collection';
import { SegmentedChoice, SettingsRow } from './settings-confirm-modal';
import { SettingsDiagnostics } from './settings-diagnostics';
import { SettingsProjectBoards } from './settings-sync-methods';

type Preferences = Pick<Settings, 'language' | 'theme' | 'defaultSort'>;

const languages = ['zh-CN', 'en', 'ja', 'es'] as const;
const languageNames: Record<Language, string> = {
  'zh-CN': '简体中文',
  en: 'English',
  ja: '日本語',
  es: 'Español',
};
const themes: readonly Theme[] = ['light', 'dark', 'system'];

function LanguageDropdown({
  label,
  value,
  disabled,
  onChange,
}: {
  label: string;
  value: Language;
  disabled?: boolean;
  onChange?: (value: Language) => void;
}) {
  const [open, setOpen] = useState(false);
  const [focusedIndex, setFocusedIndex] = useState(() => Math.max(0, languages.indexOf(value)));
  const listboxId = useId();
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const pendingFocusRef = useRef<number | null>(null);
  const isOpen = open && !disabled;
  const selectedIndex = Math.max(0, languages.indexOf(value));

  function closeMenu(returnFocus = false) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  useOutsidePointerDismiss(isOpen, [containerRef], () => closeMenu(false), { capture: true });
  useEscapeToClose(isOpen, () => closeMenu(true));

  useEffect(() => {
    if (!isOpen) return;
    const target = pendingFocusRef.current;
    pendingFocusRef.current = null;
    if (target !== null) optionRefs.current[target]?.focus({ preventScroll: true });
  }, [isOpen, focusedIndex]);

  function openMenu(index = selectedIndex, focusOption = false) {
    if (disabled) return;
    setFocusedIndex(index);
    pendingFocusRef.current = focusOption ? index : null;
    setOpen(true);
  }

  function selectLanguage(language: Language) {
    if (disabled) return;
    onChange?.(language);
    closeMenu(true);
  }

  function focusOptionAt(index: number) {
    const next = (index + languages.length) % languages.length;
    setFocusedIndex(next);
    optionRefs.current[next]?.focus({ preventScroll: true });
  }

  function handleTriggerKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    if (event.key === 'Escape' && isOpen) {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!isOpen) openMenu(selectedIndex, true);
      else focusOptionAt(focusedIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!isOpen) openMenu(selectedIndex, true);
      else focusOptionAt(focusedIndex - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      if (!isOpen) openMenu(0, true);
      else focusOptionAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      if (!isOpen) openMenu(languages.length - 1, true);
      else focusOptionAt(languages.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (isOpen) closeMenu(true);
      else openMenu(selectedIndex, true);
    }
  }

  function handleListboxKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (disabled) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
    } else if (event.key === 'Tab') {
      closeMenu(false);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusOptionAt(focusedIndex + 1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusOptionAt(focusedIndex - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusOptionAt(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusOptionAt(languages.length - 1);
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      const target = languages[focusedIndex];
      if (target) selectLanguage(target);
    }
  }

  return (
    <div ref={containerRef} className="settings-select" data-testid="settings-language-select">
      <button
        ref={triggerRef}
        type="button"
        className="settings-select-trigger"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? listboxId : undefined}
        aria-label={label}
        disabled={disabled}
        onClick={() => { if (isOpen) closeMenu(false); else openMenu(selectedIndex, false); }}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="settings-select-label">{languageNames[value] ?? value}</span>
        <PopupIcon name="expand_more" className="settings-select-chevron" />
      </button>
      {isOpen && (
        <div
          id={listboxId}
          className="settings-select-menu liquid-glass-panel"
          role="listbox"
          aria-label={label}
          onKeyDown={handleListboxKeyDown}
        >
          {languages.map((option, index) => {
            const selected = option === value;
            return (
              <button
                key={option}
                ref={node => { optionRefs.current[index] = node; }}
                type="button"
                className="settings-select-option"
                role="option"
                aria-selected={selected}
                data-language={option}
                tabIndex={focusedIndex === index ? 0 : -1}
                onFocus={() => setFocusedIndex(index)}
                onClick={() => selectLanguage(option)}
              >
                <span className="settings-select-option-label">{languageNames[option]}</span>
                {selected && <PopupIcon name="check" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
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
      <section className="settings-card liquid-glass-card" aria-labelledby="settings-appearance">
        <div className="settings-section-heading">
          <h2 id="settings-appearance">{t.appearance}</h2>
          <span className="settings-muted" role="status">{saveState === 'saved' ? t.saved : ''}</span>
        </div>
        <div className="settings-rows">
          <SettingsRow label={t.language} description={t.languageDescription}>
            <LanguageDropdown
              label={t.language}
              value={locale}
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
        </div>
        {loadFailed && <p className="settings-error" role="alert">{t.loadFailed}</p>}
        {saveState === 'failed' && <p className="settings-error" role="alert">{t.saveFailed}</p>}
      </section>
      <BrowserShortcuts locale={locale} />
      <SettingsAi locale={locale} settings={settings} />
      <SettingsCollection locale={locale} />
      <SettingsProjectBoards locale={locale} settings={settings} />
      <SettingsDiagnostics locale={locale} />
    </main>
  );
}
