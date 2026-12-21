import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode } from 'react';
import { webUrl } from '../core/db/library';
import type { Item, Language, NoteAnchor } from '../core/db/types';
import { messages } from './messages';
import { NoteAnchorList, QuoteArrowIcon } from './note-anchors';
import { PopupIcon } from './popup-parts';
import './popup-panels.css';

const panelLabels = {
  en: {
    note: 'My note',
    noteSection: 'Note for the current page',
    help: 'Use Markdown to format your note',
    notePlaceholder: 'Write in Markdown, such as # heading, - list, **bold**, or `code`…',
    preview: 'Markdown preview',
    noteModeRead: messages.en.noteModeRead,
    noteModeEdit: messages.en.noteModeEdit,
    noteModeSwitch: messages.en.noteModeSwitch,
    quoteSelection: messages.en.quoteSelection,
    quotingSelection: messages.en.quotingSelection,
    noteAnchorsTitle: messages.en.noteAnchorsTitle,
    jumpToAnchor: messages.en.jumpToAnchor,
    removeAnchor: messages.en.removeAnchor,
    anchorQuoted: messages.en.anchorQuoted,
    anchorCaptureFailed: messages.en.anchorCaptureFailed,
    anchorJumpDegraded: messages.en.anchorJumpDegraded,
    anchorJumpFailed: messages.en.anchorJumpFailed,
    ai: 'Generate with AI',
    aiUnavailable: 'AI generation is unavailable',
    saveNote: 'Save note',
    savePageAndNote: 'Save page and note',
    saving: 'Saving…',
    noteSaved: 'Saved',
    noteFailure: 'Could not save the note. Try again.',
    editPage: 'Edit page',
    close: 'Close',
    cover: 'Cover',
    coverPreview: 'Cover preview',
    coverPlaceholder: 'Enter a cover image URL or choose below',
    coverChoice: (position: number) => `Use cover ${position}`,
    invalidCover: 'Enter a valid HTTP or HTTPS image URL.',
    title: 'Title',
    titleRequired: 'Enter a title.',
    summary: 'Summary',
    projectFolder: 'Project folder',
    unsorted: 'Unsorted',
    cancel: 'Cancel',
    saveChanges: 'Save changes',
    editFailure: 'Could not save changes. Try again.',
    deleteTitle: 'Confirm deletion',
    deleteDescription: 'Move this saved page to Recently deleted?',
    deleteBookmarkDescription: 'Move this browser bookmark to Recently deleted?',
    deleteConfirm: 'Confirm deletion',
    deleteFailure: 'Could not delete the page. Try again.',
    restoreTrashTitle: 'Restore from Recently deleted?',
    restoreTrashDescription: 'This page is already saved and currently in Recently deleted. Restore it now?',
    restoreArchiveTitle: 'Restore from Archive?',
    restoreArchiveDescription: 'This page is already saved and currently in Archive. Restore it now?',
    restoreConfirm: 'Restore',
    restoreFailure: 'Could not restore the page. Try again.',
    editBookmark: 'Edit bookmark',
    bookmarkUrl: 'URL',
    bookmarkEditFolder: 'Folder',
    invalidBookmarkUrl: 'Enter a valid HTTP or HTTPS URL.',
    bookmarkTitle: 'Add bookmark',
    bookmarkFolder: 'Choose a folder',
    addBookmark: 'Add bookmark',
    bookmarkFailure: 'Could not add the bookmark. Try again.',
  },
  'zh-CN': {
    note: '我的笔记',
    noteSection: '当前网页笔记编辑区',
    help: '请使用 Markdown 格式进行记录',
    notePlaceholder: '使用 Markdown 记录（如 # 标题、- 列表、**加粗**、`代码`）...',
    preview: 'Markdown 阅读预览',
    noteModeRead: messages['zh-CN'].noteModeRead,
    noteModeEdit: messages['zh-CN'].noteModeEdit,
    noteModeSwitch: messages['zh-CN'].noteModeSwitch,
    quoteSelection: messages['zh-CN'].quoteSelection,
    quotingSelection: messages['zh-CN'].quotingSelection,
    noteAnchorsTitle: messages['zh-CN'].noteAnchorsTitle,
    jumpToAnchor: messages['zh-CN'].jumpToAnchor,
    removeAnchor: messages['zh-CN'].removeAnchor,
    anchorQuoted: messages['zh-CN'].anchorQuoted,
    anchorCaptureFailed: messages['zh-CN'].anchorCaptureFailed,
    anchorJumpDegraded: messages['zh-CN'].anchorJumpDegraded,
    anchorJumpFailed: messages['zh-CN'].anchorJumpFailed,
    ai: 'AI生成',
    aiUnavailable: 'AI 生成尚不可用',
    saveNote: '保存笔记',
    savePageAndNote: '收藏并保存笔记',
    saving: '正在保存…',
    noteSaved: '已保存',
    noteFailure: '笔记保存失败，请重试。',
    editPage: '编辑网页',
    close: '关闭',
    cover: '封面',
    coverPreview: '封面预览',
    coverPlaceholder: '输入封面图片网址或下方选择',
    coverChoice: (position: number) => `使用封面 ${position}`,
    invalidCover: '请输入有效的 HTTP 或 HTTPS 图片网址。',
    title: '标题',
    titleRequired: '请输入标题。',
    summary: '摘要',
    projectFolder: '项目文件夹',
    unsorted: '未整理',
    cancel: '取消',
    saveChanges: '保存修改',
    editFailure: '修改保存失败，请重试。',
    deleteTitle: '确认删除',
    deleteDescription: '确定将这条收藏网页移入近期删除吗？',
    deleteBookmarkDescription: '确定将这条浏览器书签移入近期删除吗？',
    deleteConfirm: '确认删除',
    deleteFailure: '删除失败，请重试。',
    restoreTrashTitle: '从近期删除中恢复？',
    restoreTrashDescription: '该网页已收藏，目前位于「近期删除」中。是否立即恢复？',
    restoreArchiveTitle: '从归档中恢复？',
    restoreArchiveDescription: '该网页已收藏，目前位于「归档」中。是否立即恢复？',
    restoreConfirm: '恢复',
    restoreFailure: '恢复失败，请重试。',
    editBookmark: '编辑书签',
    bookmarkUrl: '网址',
    bookmarkEditFolder: '文件夹',
    invalidBookmarkUrl: '请输入有效的 HTTP 或 HTTPS 网址。',
    bookmarkTitle: '添加书签',
    bookmarkFolder: '选择保存位置',
    addBookmark: '添加书签',
    bookmarkFailure: '书签添加失败，请重试。',
  },
} satisfies Record<Language, Record<string, string | ((position: number) => string)>>;

function inlineMarkdown(line: string) {
  return line.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith('`')) return <code key={index}>{part.slice(1, -1)}</code>;
    return <strong key={index}>{part.slice(2, -2)}</strong>;
  });
}

export function MarkdownPreview({ value, label }: { value: string; label: string }) {
  // The Stitch editor previews headings, list rows, block quotes, bold and inline code.
  // React text nodes keep pasted HTML inert.
  return (
    <div id="note-markdown-preview" className="popup-note-body popup-note-preview" aria-label={label} tabIndex={0}>
      {value.split('\n').map((raw, index) => {
        const line = raw.trim();
        if (!line) return <div key={index} className="popup-markdown-gap" aria-hidden="true" />;
        const heading = /^(#{1,3}) (.+)$/.exec(line);
        if (heading) {
          const Tag = heading[1] === '#' ? 'h3' : heading[1] === '##' ? 'h4' : 'h5';
          return <Tag key={index} className={heading[1] === '#' ? 'popup-markdown-heading-lg' : 'popup-markdown-heading'}>{inlineMarkdown(heading[2] ?? '')}</Tag>;
        }
        if (line.startsWith('> ')) return <blockquote key={index}>{inlineMarkdown(line.slice(2))}</blockquote>;
        if (/^[-*] /.test(line)) {
          return (
            <div key={index} className="popup-markdown-list-row">
              <span aria-hidden="true">•</span>
              <span>{inlineMarkdown(line.slice(2))}</span>
            </div>
          );
        }
        return <p key={index}>{inlineMarkdown(line)}</p>;
      })}
    </div>
  );
}

interface NoteModeSwitchProps {
  reading: boolean;
  label: string;
  readLabel: string;
  editLabel: string;
  onChange: (reading: boolean) => void;
}

export function NoteModeSwitch({ reading, label, readLabel, editLabel, onChange }: NoteModeSwitchProps) {
  return (
    <div className="popup-note-segments" role="group" aria-label={label}>
      <button type="button" data-note-mode="read" aria-pressed={reading} aria-label={readLabel} title={readLabel}
        onClick={() => onChange(true)}>
        <PopupIcon name="menu_book" />
      </button>
      <button type="button" data-note-mode="edit" aria-pressed={!reading} aria-label={editLabel} title={editLabel}
        onClick={() => onChange(false)}>
        <PopupIcon name="edit" />
      </button>
    </div>
  );
}

interface PopupNoteViewProps {
  locale: Language;
  value: string;
  savedValue?: string;
  hasSavedNote?: boolean;
  anchors?: readonly NoteAnchor[];
  onChange: (value: string) => void;
  saved: boolean;
  pageAvailable: boolean;
  onSave: () => Promise<unknown>;
  onCaptureAnchor?: () => Promise<unknown>;
  onJumpAnchor?: (anchor: NoteAnchor) => Promise<{ degraded?: boolean } | void>;
  onRemoveAnchor?: (blockId: string) => Promise<unknown>;
}

export function PopupNoteView({
  locale, value, savedValue = '', hasSavedNote = false, anchors = [], onChange, saved, pageAvailable, onSave,
  onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
}: PopupNoteViewProps) {
  const t = panelLabels[locale];
  const [reading, setReading] = useState(false);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [quoting, setQuoting] = useState(false);
  const [anchorNotice, setAnchorNotice] = useState<{ text: string; error?: boolean }>();
  const mountedRef = useRef(true);
  const saving = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const modifier = /Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl';
  const unchanged = value === savedValue;
  const isSaved = status !== 'saving' && status !== 'error' && saved && unchanged && (status === 'saved' || hasSavedNote);
  const isEmpty = value.trim().length === 0 && savedValue.trim().length === 0;
  const cannotSave = !pageAvailable || status === 'saving' || isSaved || isEmpty;

  const saveNote = useCallback(async () => {
    if (saving.current || cannotSave) return;
    saving.current = true;
    setStatus('saving');
    try {
      await onSave();
      setStatus('saved');
    } catch {
      setStatus('error');
    } finally {
      saving.current = false;
    }
  }, [onSave, cannotSave]);

  useEffect(() => {
    function handleShortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)
        || event.altKey || event.shiftKey || event.isComposing || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      if (!event.repeat) void saveNote();
    }
    document.addEventListener('keydown', handleShortcut);
    return () => document.removeEventListener('keydown', handleShortcut);
  }, [saveNote]);

  const saveLabel = status === 'saving' ? t.saving : isSaved ? t.noteSaved
    : saved ? t.saveNote : t.savePageAndNote;

  async function handleCaptureAnchor() {
    if (!onCaptureAnchor || !pageAvailable || quoting) return;
    setQuoting(true);
    setAnchorNotice(undefined);
    try {
      await onCaptureAnchor();
      if (mountedRef.current) setAnchorNotice({ text: t.anchorQuoted });
    } catch {
      if (mountedRef.current) setAnchorNotice({ text: t.anchorCaptureFailed, error: true });
    } finally {
      if (mountedRef.current) setQuoting(false);
    }
  }

  async function handleRemoveAnchor(blockId: string) {
    if (!onRemoveAnchor) return;
    setAnchorNotice(undefined);
    try {
      await onRemoveAnchor(blockId);
    } catch {
      if (mountedRef.current) setAnchorNotice({ text: t.noteFailure, error: true });
    }
  }

  async function handleJumpAnchor(anchor: NoteAnchor) {
    if (!onJumpAnchor) return;
    setAnchorNotice(undefined);
    try {
      const outcome = await onJumpAnchor(anchor);
      if (mountedRef.current && outcome?.degraded) {
        setAnchorNotice({ text: t.anchorJumpDegraded });
      }
    } catch {
      if (mountedRef.current) setAnchorNotice({ text: t.anchorJumpFailed, error: true });
    }
  }

  return (
    <section id="popup-note-view" className="popup-note-view liquid-glass-panel" aria-label={t.noteSection}>
      <div className="popup-panel-heading">
        <div className="popup-note-label">
          <h2 id="popup-note-title">{t.note}</h2>
          <div className="popup-note-help">
            <button type="button" className="popup-panel-icon popup-help-button" aria-label={t.help}>
              <PopupIcon name="help" />
            </button>
            <div role="tooltip" className="popup-note-tooltip">{t.help}</div>
          </div>
        </div>
        <NoteModeSwitch reading={reading} onChange={setReading} label={t.noteModeSwitch}
          readLabel={t.noteModeRead} editLabel={t.noteModeEdit} />
      </div>
      {onCaptureAnchor && (
        <div className="note-quote-bar">
          <button
            type="button"
            className="note-quote-button"
            data-testid="quote-anchor-btn"
            disabled={!pageAvailable || quoting}
            onClick={() => void handleCaptureAnchor()}
          >
            <QuoteArrowIcon />
            <span>{quoting ? t.quotingSelection : t.quoteSelection}</span>
          </button>
        </div>
      )}
      {anchorNotice && (
        <p className="note-anchor-notice" role={anchorNotice.error ? 'alert' : 'status'} data-error={anchorNotice.error || undefined}>
          {anchorNotice.text}
        </p>
      )}
      {onJumpAnchor && (
        <NoteAnchorList
          anchors={anchors}
          labels={{ title: t.noteAnchorsTitle, jump: t.jumpToAnchor, remove: t.removeAnchor }}
          busy={quoting}
          onJump={anchor => void handleJumpAnchor(anchor)}
          onRemove={onRemoveAnchor ? blockId => void handleRemoveAnchor(blockId) : undefined}
        />
      )}
      {reading ? <MarkdownPreview value={value} label={t.preview} /> : (
        <textarea
          id="note-handwritten-input"
          className="popup-note-body popup-note-input"
          aria-labelledby="popup-note-title"
          placeholder={t.notePlaceholder}
          disabled={!pageAvailable}
          value={value}
          onChange={(event) => {
            if (status !== 'saving') setStatus('idle');
            onChange(event.currentTarget.value);
          }}
        />
      )}
      <div className="popup-panel-actions popup-note-actions">
        {isSaved && <span className="sr-only" role="status">{t.noteSaved}</span>}
        <span title={t.aiUnavailable}>
          <button id="note-ai-gen-btn" type="button" className="popup-panel-button popup-panel-secondary" disabled>{t.ai}</button>
        </span>
        <button
          id="note-save-btn"
          type="button"
          className="popup-panel-button popup-panel-primary"
          aria-keyshortcuts={modifier === '⌘' ? 'Meta+Enter' : 'Control+Enter'}
          data-saved={isSaved || undefined}
          disabled={cannotSave}
          onClick={() => void saveNote()}
        >
          {saveLabel}
          {!isSaved && <kbd aria-hidden="true">{modifier === '⌘' ? '⌘↵' : 'Ctrl+↵'}</kbd>}
        </button>
      </div>
      {status === 'error' && <p className="popup-panel-error" role="alert">{t.noteFailure}</p>}
    </section>
  );
}

interface PopupDialogProps {
  id: string;
  title: string;
  closeLabel: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function PopupDialog({ id, title, closeLabel, busy, onClose, children }: PopupDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);

  const close = () => {
    if (busy) return;
    dialogRef.current?.close();
    onClose();
  };

  return (
    <dialog
      id={id}
      ref={dialogRef}
      className="popup-dialog liquid-glass-panel"
      aria-labelledby={`${id}-title`}
      aria-busy={busy}
      tabIndex={-1}
      onCancel={(event) => { event.preventDefault(); close(); }}
      onClick={(event) => { if (event.target === event.currentTarget) close(); }}
    >
      <div className="popup-dialog-inner">
        <div className="popup-panel-heading">
          <h2 id={`${id}-title`}>{title}</h2>
          <button type="button" className="popup-panel-icon popup-dialog-close" aria-label={closeLabel} title={closeLabel} onClick={close} disabled={busy}>
            <PopupIcon name="close" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}

interface PopupSelectOption {
  value: string;
  label: string;
}

interface PopupSelectProps {
  id: string;
  value: string;
  options: PopupSelectOption[];
  disabled?: boolean;
  onChange: (value: string) => void;
}

function PopupSelect({ id, value, options, disabled = false, onChange }: PopupSelectProps) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<{ top: number; left: number; width: number; maxHeight: number }>();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const selected = options.find(option => option.value === value) ?? options[0];

  const syncPosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const top = rect.bottom + 6;
    const viewportHeight = window.innerHeight || 600;
    const maxHeight = Math.max(96, viewportHeight - top - 16);
    setMenuStyle({ top, left: rect.left, width: rect.width, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
    const active = menuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    active?.scrollIntoView?.({ block: 'nearest' });
  }, [open, syncPosition]);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!(event.target instanceof Node)) return;
      if (triggerRef.current?.contains(event.target) || menuRef.current?.contains(event.target)) return;
      setOpen(false);
    }
    function onViewportChange() {
      syncPosition();
    }
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('resize', onViewportChange);
    window.addEventListener('scroll', onViewportChange, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('resize', onViewportChange);
      window.removeEventListener('scroll', onViewportChange, true);
    };
  }, [open, syncPosition]);

  function selectOption(nextValue: string) {
    onChange(nextValue);
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (disabled || !options.length) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      const index = Math.max(0, options.findIndex(option => option.value === value));
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = options[(index + delta + options.length) % options.length];
      if (next) onChange(next.value);
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    }
  }

  return (
    <div className="popup-select" onKeyDown={handleKeyDown}>
      <button
        id={id}
        ref={triggerRef}
        type="button"
        className="popup-edit-input popup-select-trigger"
        role="combobox"
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={`${id}-listbox`}
        data-value={value}
        disabled={disabled}
        onClick={() => { if (!disabled) setOpen(current => !current); }}
      >
        <span className="popup-select-label">{selected?.label ?? ''}</span>
        <PopupIcon name="expand_more" className="popup-select-chevron" />
      </button>
      {open && (
        <div
          id={`${id}-listbox`}
          ref={menuRef}
          className="popup-select-menu liquid-glass-panel"
          role="listbox"
          style={menuStyle ? {
            top: `${menuStyle.top}px`,
            left: `${menuStyle.left}px`,
            width: `${menuStyle.width}px`,
            maxHeight: `${menuStyle.maxHeight}px`,
          } : undefined}
        >
          {options.map(option => {
            const isSelected = option.value === value;
            return (
              <button
                key={option.value}
                type="button"
                className="popup-select-option"
                role="option"
                aria-selected={isSelected}
                data-option-value={option.value}
                onClick={() => selectOption(option.value)}
              >
                <span className="popup-select-option-label" title={option.label}>{option.label}</span>
                {isSelected && <PopupIcon name="check" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface PopupEditValues {
  title: string;
  summary: string;
  coverUrl: string;
  projectId: string | null;
}

interface PopupEditDialogProps {
  item: Pick<Item, 'title' | 'summary' | 'coverUrl' | 'projectId'>;
  projects?: { id: string; name: string }[];
  locale: Language;
  coverCandidates?: readonly string[];
  onSave: (values: PopupEditValues) => Promise<unknown>;
  onClose: () => void;
}

export function PopupEditDialog({ item, projects, locale, coverCandidates = [], onSave, onClose }: PopupEditDialogProps) {
  const t = panelLabels[locale];
  const [values, setValues] = useState<PopupEditValues>(() => ({
    title: item.title,
    summary: item.summary,
    coverUrl: item.coverUrl,
    projectId: item.projectId,
  }));
  const [coverPreview, setCoverPreview] = useState(() => webUrl(item.coverUrl)?.href);
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const choices = Array.from(new Set(
    [item.coverUrl, ...coverCandidates].flatMap((value) => webUrl(value)?.href ?? []),
  )).slice(0, 5);
  const projectOptions: PopupSelectOption[] | undefined = projects ? [
    { value: '', label: t.unsorted },
    ...projects.map(project => ({ value: project.id, label: project.name })),
  ] : undefined;

  function change<K extends keyof PopupEditValues>(key: K, value: PopupEditValues[K]) {
    setProblem('');
    setValues((current) => ({ ...current, [key]: value }));
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const title = values.title.trim();
    if (!title) {
      const input = event.currentTarget.querySelector<HTMLInputElement>('#edit-pin-title-input');
      input?.setCustomValidity(t.titleRequired);
      input?.reportValidity();
      return;
    }

    const coverUrl = values.coverUrl.trim();
    const parsed = webUrl(coverUrl);
    if (coverUrl && !parsed) {
      setProblem(t.invalidCover);
      event.currentTarget.querySelector<HTMLInputElement>('#edit-pin-cover-input')?.focus();
      return;
    }

    setBusy(true);
    setProblem('');
    try {
      await onSave({ title, summary: values.summary.trim(), coverUrl: parsed?.href ?? '', projectId: values.projectId });
      onClose();
    } catch {
      setProblem(t.editFailure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <PopupDialog id="edit-pin-modal" title={t.editPage} closeLabel={t.close} busy={busy} onClose={onClose}>
      <form id="edit-pin-form" className="popup-dialog-stack" onSubmit={(event) => void submit(event)}>
        <div className="popup-dialog-field">
          <label htmlFor="edit-pin-cover-input">{t.cover}</label>
          <div className="popup-edit-cover-row">
            <div className="popup-edit-cover-preview cover-placeholder">
              {coverPreview && (
                <img key={coverPreview} src={coverPreview} alt={t.coverPreview} referrerPolicy="no-referrer" onError={(event) => { event.currentTarget.hidden = true; }} />
              )}
            </div>
            <div className="popup-edit-cover-controls popup-dialog-field">
              <input
                id="edit-pin-cover-input"
                className="popup-edit-input popup-cover-input"
                type="text"
                inputMode="url"
                spellCheck={false}
                placeholder={t.coverPlaceholder}
                value={values.coverUrl}
                disabled={busy}
                aria-invalid={problem === t.invalidCover || undefined}
                aria-describedby={problem === t.invalidCover ? 'popup-edit-error' : undefined}
                onBlur={() => setCoverPreview(webUrl(values.coverUrl.trim())?.href)}
                onChange={(event) => change('coverUrl', event.currentTarget.value)}
              />
              {choices.length > 0 && <div className="popup-cover-choices">
                {choices.map((source, index) => (
                  <button
                    key={source}
                    type="button"
                    className="popup-cover-choice"
                    aria-label={t.coverChoice(index + 1)}
                    title={t.coverChoice(index + 1)}
                    disabled={busy}
                    onClick={() => { change('coverUrl', source); setCoverPreview(source); }}
                  >
                    <img src={source} alt="" referrerPolicy="no-referrer" onError={(event) => { event.currentTarget.hidden = true; }} />
                  </button>
                ))}
              </div>}
            </div>
          </div>
        </div>
        <div className="popup-dialog-field">
          <label htmlFor="edit-pin-title-input">{t.title}</label>
          <input
            id="edit-pin-title-input"
            className="popup-edit-input popup-title-input"
            type="text"
            required
            maxLength={500}
            value={values.title}
            disabled={busy}
            onChange={(event) => { event.currentTarget.setCustomValidity(''); change('title', event.currentTarget.value); }}
          />
        </div>
        <div className="popup-dialog-field">
          <label htmlFor="edit-pin-summary-input">{t.summary}</label>
          <textarea
            id="edit-pin-summary-input"
            className="popup-edit-input popup-summary-input"
            rows={3}
            maxLength={1000}
            value={values.summary}
            disabled={busy}
            onChange={(event) => change('summary', event.currentTarget.value)}
          />
        </div>
        {projectOptions && <div className="popup-dialog-field">
          <label htmlFor="edit-pin-project-select">{t.projectFolder}</label>
          <PopupSelect
            id="edit-pin-project-select"
            value={values.projectId ?? ''}
            options={projectOptions}
            disabled={busy}
            onChange={(nextValue) => change('projectId', nextValue || null)}
          />
        </div>}
        {problem && <p id="popup-edit-error" className="popup-panel-error" role="alert">{problem}</p>}
        <div className="popup-panel-actions">
          <button type="button" className="popup-panel-button popup-panel-secondary" onClick={onClose} disabled={busy}>{t.cancel}</button>
          <button type="submit" className="popup-panel-button popup-panel-primary" disabled={busy}>{busy ? t.saving : t.saveChanges}</button>
        </div>
      </form>
    </PopupDialog>
  );
}

interface PopupDeleteDialogProps {
  item: Pick<Item, 'title'>;
  locale: Language;
  kind?: 'page' | 'bookmark';
  description?: string;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}

export function PopupDeleteDialog({ item, locale, kind = 'page', description, onConfirm, onClose }: PopupDeleteDialogProps) {
  const t = panelLabels[locale];
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const quotedTitle = locale === 'zh-CN' ? `「${item.title}」` : `“${item.title}”`;
  const message = description ?? (kind === 'bookmark' ? t.deleteBookmarkDescription : t.deleteDescription);

  async function confirm() {
    setBusy(true);
    setFailed(false);
    try {
      await onConfirm();
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <PopupDialog id="delete-pin-modal" title={t.deleteTitle} closeLabel={t.close} busy={busy} onClose={onClose}>
      <div className="popup-dialog-field">
        <p className="popup-delete-description">{message}</p>
        <p className="popup-delete-target">{quotedTitle}</p>
      </div>
      {failed && <p className="popup-panel-error" role="alert">{t.deleteFailure}</p>}
      <div className="popup-panel-actions">
        <button type="button" className="popup-panel-button popup-panel-secondary" onClick={onClose} disabled={busy}>{t.cancel}</button>
        <button type="button" className="popup-panel-button popup-panel-danger" onClick={() => void confirm()} disabled={busy}>{t.deleteConfirm}</button>
      </div>
    </PopupDialog>
  );
}

interface PopupRestoreDialogProps {
  item: Pick<Item, 'title'>;
  locale: Language;
  source: 'trash' | 'archive';
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}

export function PopupRestoreDialog({ item, locale, source, onConfirm, onClose }: PopupRestoreDialogProps) {
  const t = panelLabels[locale];
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const title = source === 'trash' ? t.restoreTrashTitle : t.restoreArchiveTitle;
  const description = source === 'trash' ? t.restoreTrashDescription : t.restoreArchiveDescription;

  async function confirm() {
    setBusy(true);
    setFailed(false);
    try {
      await onConfirm();
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <PopupDialog id="restore-pin-modal" title={title} closeLabel={t.close} busy={busy} onClose={onClose}>
      <div className="popup-dialog-field">
        <p className="popup-delete-description">{description}</p>
        <p className="popup-delete-target">{item.title}</p>
      </div>
      {failed && <p className="popup-panel-error" role="alert">{t.restoreFailure}</p>}
      <div className="popup-panel-actions">
        <button type="button" className="popup-panel-button popup-panel-secondary" onClick={onClose} disabled={busy}>{t.cancel}</button>
        <button type="button" className="popup-panel-button popup-panel-primary" onClick={() => void confirm()} disabled={busy}>{t.restoreConfirm}</button>
      </div>
    </PopupDialog>
  );
}

interface PopupBookmarkEditDialogProps {
  bookmark: { title: string; url: string; parentId?: string };
  folders?: { id: string; label: string }[];
  locale: Language;
  onSave: (values: { title: string; url: string; parentId?: string }) => Promise<unknown>;
  onClose: () => void;
}

export function PopupBookmarkEditDialog({ bookmark, folders = [], locale, onSave, onClose }: PopupBookmarkEditDialogProps) {
  const t = panelLabels[locale];
  const [title, setTitle] = useState(bookmark.title);
  const [url, setUrl] = useState(bookmark.url);
  const [parentId, setParentId] = useState(bookmark.parentId ?? folders[0]?.id ?? '');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      const input = event.currentTarget.querySelector<HTMLInputElement>('#edit-bookmark-title-input');
      input?.setCustomValidity(t.titleRequired);
      input?.reportValidity();
      return;
    }
    const parsedUrl = webUrl(url.trim());
    if (!parsedUrl) {
      setProblem(t.invalidBookmarkUrl);
      event.currentTarget.querySelector<HTMLInputElement>('#edit-bookmark-url-input')?.focus();
      return;
    }
    setBusy(true);
    setProblem('');
    try {
      await onSave({ title: trimmedTitle, url: parsedUrl.href, parentId: parentId || bookmark.parentId });
      onClose();
    } catch {
      setProblem(t.editFailure);
    } finally {
      setBusy(false);
    }
  }

  return (
    <PopupDialog id="edit-bookmark-modal" title={t.editBookmark} closeLabel={t.close} busy={busy} onClose={onClose}>
      <form id="edit-bookmark-form" className="popup-dialog-stack" onSubmit={(event) => void submit(event)}>
        <div className="popup-dialog-field">
          <label htmlFor="edit-bookmark-title-input">{t.title}</label>
          <input
            id="edit-bookmark-title-input"
            className="popup-edit-input popup-title-input"
            type="text"
            required
            maxLength={500}
            value={title}
            disabled={busy}
            autoFocus
            onChange={(event) => {
              event.currentTarget.setCustomValidity('');
              setProblem('');
              setTitle(event.currentTarget.value);
            }}
          />
        </div>
        <div className="popup-dialog-field">
          <label htmlFor="edit-bookmark-url-input">{t.bookmarkUrl}</label>
          <input
            id="edit-bookmark-url-input"
            className="popup-edit-input"
            type="text"
            inputMode="url"
            spellCheck={false}
            required
            value={url}
            disabled={busy}
            aria-invalid={problem === t.invalidBookmarkUrl || undefined}
            aria-describedby={problem === t.invalidBookmarkUrl ? 'popup-bookmark-edit-error' : undefined}
            onChange={(event) => {
              setProblem('');
              setUrl(event.currentTarget.value);
            }}
          />
        </div>
        {folders.length > 0 && <div className="popup-dialog-field">
          <label htmlFor="edit-bookmark-folder-select">{t.bookmarkEditFolder}</label>
          <PopupSelect
            id="edit-bookmark-folder-select"
            value={parentId}
            options={folders.map(folder => ({ value: folder.id, label: folder.label }))}
            disabled={busy}
            onChange={(nextValue) => {
              setProblem('');
              setParentId(nextValue);
            }}
          />
        </div>}
        {problem && <p id="popup-bookmark-edit-error" className="popup-panel-error" role="alert">{problem}</p>}
        <div className="popup-panel-actions">
          <button type="button" className="popup-panel-button popup-panel-secondary" onClick={onClose} disabled={busy}>{t.cancel}</button>
          <button type="submit" className="popup-panel-button popup-panel-primary" disabled={busy}>{busy ? t.saving : t.saveChanges}</button>
        </div>
      </form>
    </PopupDialog>
  );
}


interface PopupBookmarkFolderDialogProps {
  title: string;
  folders: { id: string; label: string }[];
  locale: Language;
  onConfirm: (folderId: string) => Promise<unknown>;
  onClose: () => void;
}

export function PopupBookmarkFolderDialog({ title, folders, locale, onConfirm, onClose }: PopupBookmarkFolderDialogProps) {
  const t = panelLabels[locale];
  const [folderId, setFolderId] = useState(folders[0]?.id ?? '');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!folderId || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await onConfirm(folderId);
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <PopupDialog id="add-bookmark-modal" title={t.bookmarkTitle} closeLabel={t.close} busy={busy} onClose={onClose}>
      <form onSubmit={event => void confirm(event)}>
        <div className="popup-dialog-field">
          <p className="popup-delete-target">{title}</p>
          <label htmlFor="bookmark-folder-select">{t.bookmarkFolder}</label>
          <PopupSelect
            id="bookmark-folder-select"
            value={folderId}
            options={folders.map(folder => ({ value: folder.id, label: folder.label }))}
            disabled={busy}
            onChange={setFolderId}
          />
        </div>
        {failed && <p className="popup-panel-error" role="alert">{t.bookmarkFailure}</p>}
        <div className="popup-panel-actions">
          <button type="button" className="popup-panel-button popup-panel-secondary" onClick={onClose} disabled={busy}>{t.cancel}</button>
          <button type="submit" className="popup-panel-button popup-panel-primary" disabled={!folderId || busy}>
            {busy ? t.saving : t.addBookmark}
          </button>
        </div>
      </form>
    </PopupDialog>
  );
}
