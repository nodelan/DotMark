import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from 'react';
import { webUrl } from '../core/db/library';
import type { BoardGroup, Item, Language, Note, NoteAnchor } from '../core/db/types';
import { useBackdropClose, useDialogSubmit, useGlobalShortcut, useMountedRef, useOutsidePointerDismiss } from './library-hooks';
import { messages } from './messages';
import { NoteAnchorList, NoteAnchorResizer, NoteUndoButton, QuoteArrowIcon, useNoteAnchorActions, useNoteAnchorSplit } from './note-anchors';
import { mergeConflictNoteDraft, NOTE_AUTO_SAVE_DELAY_MS, NoteConflictBanner, useNoteUndoHistory } from './note-conflict-banner';
import { InlineSvg, isSaveShortcut, PopupIcon } from './popup-parts';
import './popup-panels.css';

const enDialogLabels = {
  note: 'Note', noteSection: 'Current page note', help: 'Supports Markdown',
  notePlaceholder: 'Write in Markdown (# heading, - list, **bold**, `code`)…',
  preview: 'Preview', ai: 'AI Generate', aiUnavailable: 'Configure AI in Settings', back: 'Back',
  generateSummary: 'AI Summary', generatingSummary: 'Generating…',
  summaryAiFailure: 'Could not generate summary.',
  savePageAndNote: 'Save', editPage: 'Edit page', cover: 'Cover', coverPreview: 'Cover preview',
  coverPlaceholder: 'Image URL or pick below', coverChoice: (n: number) => `Cover ${n}`,
  invalidCover: 'Enter a valid HTTP(S) image URL.', title: 'Title', titleRequired: 'Enter a title.',
  summary: 'Summary', projectFolder: 'Board', subGroup: 'Group', ungrouped: 'Ungrouped', saveChanges: 'Save',
  editFailure: 'Could not save changes.', deleteTitle: 'Delete',
  deleteDescription: 'Move this page to Trash?',
  deleteBookmarkDescription: 'Move this bookmark to Trash?',
  deleteFailure: 'Could not delete.',
  restoreTrashTitle: 'Restore from Trash?',
  restoreTrashDescription: 'This page is in Trash. Restore it?',
  restoreArchiveTitle: 'Restore from Archive?',
  restoreArchiveDescription: 'This page is archived. Restore it?',
  restoreFailure: 'Could not restore.', editBookmark: 'Edit bookmark',
  bookmarkUrl: 'URL', bookmarkEditFolder: 'Folder', invalidBookmarkUrl: 'Enter a valid HTTP(S) URL.',
  bookmarkFolder: 'Folder', bookmarkFailure: 'Could not add bookmark.',
};

type DialogLabels = typeof enDialogLabels;

const dialogLabels = {
  en: enDialogLabels,
  'zh-CN': {
    note: '笔记', noteSection: '当前页笔记', help: '支持 Markdown 语法',
    notePlaceholder: '支持 Markdown（# 标题、- 列表、**加粗**、`代码`）…',
    preview: '阅读预览', ai: 'AI 生成', aiUnavailable: '请先在设置中配置 AI', back: '返回',
    generateSummary: 'AI 生成摘要', generatingSummary: '生成中…',
    summaryAiFailure: '摘要生成失败，请重试。',
    savePageAndNote: '保存', editPage: '编辑网页', cover: '封面', coverPreview: '封面预览',
    coverPlaceholder: '输入图片网址或下方选择', coverChoice: (n: number) => `封面 ${n}`,
    invalidCover: '请输入有效的 HTTP(S) 图片网址。', title: '标题', titleRequired: '请输入标题。',
    summary: '摘要', projectFolder: '所属看板', subGroup: '子分组', ungrouped: '未分组', saveChanges: '保存',
    editFailure: '保存失败，请重试。', deleteTitle: '删除',
    deleteDescription: '确定将此网页移入近期删除？',
    deleteBookmarkDescription: '确定将此书签移入近期删除？',
    deleteFailure: '删除失败，请重试。',
    restoreTrashTitle: '从近期删除恢复？',
    restoreTrashDescription: '该网页位于近期删除，是否恢复？',
    restoreArchiveTitle: '从归档恢复？',
    restoreArchiveDescription: '该网页已归档，是否恢复？',
    restoreFailure: '恢复失败，请重试。', editBookmark: '编辑书签',
    bookmarkUrl: '网址', bookmarkEditFolder: '文件夹', invalidBookmarkUrl: '请输入有效的 HTTP(S) 网址。',
    bookmarkFolder: '保存位置', bookmarkFailure: '添加书签失败，请重试。',
  },
  'zh-TW': {
    note: '筆記', noteSection: '目前頁面筆記', help: '支援 Markdown 語法',
    notePlaceholder: '支援 Markdown（# 標題、- 清單、**粗體**、`程式碼`）…',
    preview: '閱讀預覽', ai: 'AI 生成', aiUnavailable: '請先在設定中配置 AI', back: '返回',
    generateSummary: 'AI 生成摘要', generatingSummary: '生成中…',
    summaryAiFailure: '摘要生成失敗，請重試。',
    savePageAndNote: '儲存', editPage: '編輯網頁', cover: '封面', coverPreview: '封面預覽',
    coverPlaceholder: '輸入圖片網址或下方選擇', coverChoice: (n: number) => `封面 ${n}`,
    invalidCover: '請輸入有效的 HTTP(S) 圖片網址。', title: '標題', titleRequired: '請輸入標題。',
    summary: '摘要', projectFolder: '所屬看板', subGroup: '子分組', ungrouped: '未分組', saveChanges: '儲存',
    editFailure: '儲存失敗，請重試。', deleteTitle: '刪除',
    deleteDescription: '確定將此網頁移入近期刪除？',
    deleteBookmarkDescription: '確定將此書籤移入近期刪除？',
    deleteFailure: '刪除失敗，請重試。',
    restoreTrashTitle: '從近期刪除還原？',
    restoreTrashDescription: '該網頁位於近期刪除，是否還原？',
    restoreArchiveTitle: '從封存還原？',
    restoreArchiveDescription: '該網頁已封存，是否還原？',
    restoreFailure: '還原失敗，請重試。', editBookmark: '編輯書籤',
    bookmarkUrl: '網址', bookmarkEditFolder: '資料夾', invalidBookmarkUrl: '請輸入有效的 HTTP(S) 網址。',
    bookmarkFolder: '儲存位置', bookmarkFailure: '新增書籤失敗，請重試。',
  },
  ja: {
    note: 'メモ', noteSection: 'このページのメモ', help: 'Markdown 記法に対応',
    notePlaceholder: 'Markdown で入力（# 見出し、- リスト、**太字**、`コード`）…',
    preview: 'プレビュー', ai: 'AI 生成', aiUnavailable: '設定で AI を構成してください', back: '戻る',
    generateSummary: 'AI で要約', generatingSummary: '生成中…',
    summaryAiFailure: '要約を生成できませんでした。',
    savePageAndNote: '保存', editPage: 'ページを編集', cover: 'カバー', coverPreview: 'カバープレビュー',
    coverPlaceholder: '画像 URL を入力または下で選択', coverChoice: (n: number) => `カバー ${n}`,
    invalidCover: '有効な HTTP(S) 画像 URL を入力してください。', title: 'タイトル', titleRequired: 'タイトルを入力してください。',
    summary: '要約', projectFolder: 'ボード', subGroup: 'グループ', ungrouped: '未分類', saveChanges: '保存',
    editFailure: '変更を保存できませんでした。', deleteTitle: '削除',
    deleteDescription: 'このページをゴミ箱に移動しますか？',
    deleteBookmarkDescription: 'このブックマークをゴミ箱に移動しますか？',
    deleteFailure: '削除できませんでした。',
    restoreTrashTitle: 'ゴミ箱から復元しますか？',
    restoreTrashDescription: 'このページはゴミ箱にあります。復元しますか？',
    restoreArchiveTitle: 'アーカイブから復元しますか？',
    restoreArchiveDescription: 'このページはアーカイブ済みです。復元しますか？',
    restoreFailure: '復元できませんでした。', editBookmark: 'ブックマークを編集',
    bookmarkUrl: 'URL', bookmarkEditFolder: 'フォルダ', invalidBookmarkUrl: '有効な HTTP(S) URL を入力してください。',
    bookmarkFolder: '保存先フォルダ', bookmarkFailure: 'ブックマークを追加できませんでした。',
  },
  es: {
    note: 'Nota', noteSection: 'Nota de esta página', help: 'Compatible con Markdown',
    notePlaceholder: 'Escribe en Markdown (# título, - lista, **negrita**, `código`)…',
    preview: 'Vista previa', ai: 'Generar con IA', aiUnavailable: 'Configura la IA en Ajustes', back: 'Volver',
    generateSummary: 'Resumen IA', generatingSummary: 'Generando…',
    summaryAiFailure: 'No se pudo generar el resumen.',
    savePageAndNote: 'Guardar', editPage: 'Editar página', cover: 'Portada', coverPreview: 'Vista previa de portada',
    coverPlaceholder: 'URL de imagen o elige abajo', coverChoice: (n: number) => `Portada ${n}`,
    invalidCover: 'Introduce una URL de imagen HTTP(S) válida.', title: 'Título', titleRequired: 'Introduce un título.',
    summary: 'Resumen', projectFolder: 'Tablero', subGroup: 'Grupo', ungrouped: 'Sin grupo', saveChanges: 'Guardar',
    editFailure: 'No se pudieron guardar los cambios.', deleteTitle: 'Eliminar',
    deleteDescription: '¿Mover esta página a la papelera?',
    deleteBookmarkDescription: '¿Mover este marcador a la papelera?',
    deleteFailure: 'No se pudo eliminar.',
    restoreTrashTitle: '¿Restaurar de la papelera?',
    restoreTrashDescription: 'Esta página está en la papelera. ¿Restaurarla?',
    restoreArchiveTitle: '¿Restaurar del archivo?',
    restoreArchiveDescription: 'Esta página está archivada. ¿Restaurarla?',
    restoreFailure: 'No se pudo restaurar.', editBookmark: 'Editar marcador',
    bookmarkUrl: 'URL', bookmarkEditFolder: 'Carpeta', invalidBookmarkUrl: 'Introduce una URL HTTP(S) válida.',
    bookmarkFolder: 'Carpeta', bookmarkFailure: 'No se pudo añadir el marcador.',
  },
} satisfies Record<Language, DialogLabels>;

function requireTitleInput(form: HTMLFormElement, selector: string, raw: string, message: string): string | null {
  const trimmed = raw.trim();
  if (trimmed) return trimmed;
  const input = form.querySelector<HTMLInputElement>(selector);
  input?.setCustomValidity(message);
  input?.reportValidity();
  return null;
}

const DialogField = ({ id, label, children }: { id: string; label: string; children: ReactNode }) => (
  <div className="popup-dialog-field"><label htmlFor={id}>{label}</label>{children}</div>
);

export function DialogFooter({
  cancelLabel, submitLabel, busy, submitDisabled = false, variant = 'primary', cancelRef, onCancel, onConfirm,
}: {
  cancelLabel: string; submitLabel: string; busy: boolean; submitDisabled?: boolean;
  variant?: 'primary' | 'danger'; cancelRef?: RefObject<HTMLButtonElement | null>;
  onCancel: () => void; onConfirm?: () => void;
}) {
  return (
    <div className="popup-panel-actions">
      <button ref={cancelRef} type="button" className="popup-panel-button popup-panel-secondary" onClick={onCancel} disabled={busy}>
        {cancelLabel}
      </button>
      <button type={onConfirm ? 'button' : 'submit'} className={`popup-panel-button popup-panel-${variant}`}
        onClick={onConfirm} disabled={busy || submitDisabled}>{submitLabel}</button>
    </div>
  );
}

const inlineMarkdown = (line: string) => line.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/).map((part, index) => (
  index % 2 === 0 ? part
    : part.startsWith('`') ? <code key={index}>{part.slice(1, -1)}</code>
      : part.startsWith('**') ? <strong key={index}>{part.slice(2, -2)}</strong>
        : <em key={index}>{part.slice(1, -1)}</em>
));

export function MarkdownPreview({
  value, label, id = 'note-markdown-preview', className = 'popup-note-body popup-note-preview', onDoubleClick,
}: {
  value: string; label: string; id?: string | null; className?: string; onDoubleClick?: () => void;
}) {
  // React text nodes keep pasted HTML inert.
  const nodes: ReactNode[] = [];
  const lines = value.split('\n');
  let codeLines: string[] | null = null;
  let codeStart = 0;

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index] ?? '';
    const trimmed = raw.trim();
    if (trimmed.startsWith('```')) {
      if (codeLines === null) {
        codeLines = [];
        codeStart = index;
      } else {
        nodes.push(<pre key={`code-${codeStart}`} className="popup-markdown-code"><code>{codeLines.join('\n')}</code></pre>);
        codeLines = null;
      }
      continue;
    }
    if (codeLines !== null) {
      codeLines.push(raw);
      continue;
    }
    if (!trimmed) {
      nodes.push(<div key={index} className="popup-markdown-gap" aria-hidden="true" />);
      continue;
    }
    if (/^([-*_])\1{2,}$/.test(trimmed)) {
      nodes.push(<hr key={index} className="popup-markdown-hr" />);
      continue;
    }
    const heading = /^(#{1,3}) (.+)$/.exec(trimmed);
    if (heading) {
      const level = heading[1]!.length;
      const Tag = level === 1 ? 'h3' : level === 2 ? 'h4' : 'h5';
      const headingClass = level === 1 ? 'popup-markdown-heading-lg'
        : level === 2 ? 'popup-markdown-heading' : 'popup-markdown-heading-sm';
      nodes.push(<Tag key={index} className={headingClass}>{inlineMarkdown(heading[2] ?? '')}</Tag>);
      continue;
    }
    if (trimmed.startsWith('> ')) {
      nodes.push(<blockquote key={index}>{inlineMarkdown(trimmed.slice(2))}</blockquote>);
      continue;
    }
    const bullet = /^(\s*)[-*] (.+)$/.exec(raw);
    if (bullet) {
      const nested = (bullet[1]?.length ?? 0) >= 2;
      nodes.push(
        <div key={index} className={nested ? 'popup-markdown-list-row popup-markdown-list-nested' : 'popup-markdown-list-row'}>
          <span aria-hidden="true">{nested ? '◦' : '•'}</span>
          <span>{inlineMarkdown(bullet[2] ?? '')}</span>
        </div>,
      );
      continue;
    }
    const ordered = /^(\s*)(\d+)\. (.+)$/.exec(raw);
    if (ordered) {
      const nested = (ordered[1]?.length ?? 0) >= 2;
      nodes.push(
        <div key={index} className={nested ? 'popup-markdown-list-row popup-markdown-list-nested' : 'popup-markdown-list-row'}>
          <span aria-hidden="true">{ordered[2]}.</span>
          <span>{inlineMarkdown(ordered[3] ?? '')}</span>
        </div>,
      );
      continue;
    }
    nodes.push(<p key={index}>{inlineMarkdown(trimmed)}</p>);
  }
  if (codeLines !== null) {
    nodes.push(<pre key={`code-${codeStart}`} className="popup-markdown-code"><code>{codeLines.join('\n')}</code></pre>);
  }

  return (
    <div
      id={id || undefined}
      className={className}
      aria-label={label}
      tabIndex={0}
      data-editable-preview={onDoubleClick ? 'true' : undefined}
      onDoubleClick={onDoubleClick}
    >
      {nodes}
    </div>
  );
}

export function NoteEditorBody({
  reading, value, previewLabel, id, className, ariaLabel, ariaLabelledBy, placeholder, disabled, onChange, onEnterEdit,
}: {
  reading: boolean; value: string; previewLabel: string; id?: string; className: string;
  ariaLabel?: string; ariaLabelledBy?: string; placeholder: string; disabled?: boolean;
  onChange: (next: string) => void; onEnterEdit?: () => void;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const pendingFocusRef = useRef(false);

  useEffect(() => {
    if (!reading && pendingFocusRef.current) {
      pendingFocusRef.current = false;
      textareaRef.current?.focus?.();
    }
  }, [reading]);

  const handleDoubleClick = !disabled && onEnterEdit
    ? () => {
      pendingFocusRef.current = true;
      onEnterEdit();
    }
    : undefined;

  return reading ? <MarkdownPreview value={value} label={previewLabel} onDoubleClick={handleDoubleClick} /> : (
    <textarea ref={textareaRef} id={id} className={className} aria-label={ariaLabel} aria-labelledby={ariaLabelledBy}
      placeholder={placeholder} disabled={disabled} value={value} onChange={event => onChange(event.currentTarget.value)} />
  );
}

export function NoteModeSwitch({ reading, label, readLabel, editLabel, onChange }: {
  reading: boolean; label: string; readLabel: string; editLabel: string; onChange: (reading: boolean) => void;
}) {
  return (
    <div className="popup-note-segments" role="group" aria-label={label}>
      <button type="button" data-note-mode="read" aria-pressed={reading} aria-label={readLabel} title={readLabel} onClick={() => onChange(true)}>
        <InlineSvg className="popup-note-mode-icon" strokeWidth={1.7}>
          <path d="M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" />
          <circle cx="12" cy="12" r="2.75" />
        </InlineSvg>
      </button>
      <button type="button" data-note-mode="edit" aria-pressed={!reading} aria-label={editLabel} title={editLabel} onClick={() => onChange(false)}>
        <InlineSvg className="popup-note-mode-icon" strokeWidth={1.7}>
          <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4L16.5 3.5Z" />
        </InlineSvg>
      </button>
    </div>
  );
}

export function AiNoteOverwriteDialog({
  title, description, confirmLabel, cancelLabel, closeLabel, busy = false, onCancel, onConfirm,
}: {
  title: string; description: string; confirmLabel: string; cancelLabel: string; closeLabel: string;
  busy?: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  return (
    <PopupDialog id="ai-note-overwrite-modal" title={title} closeLabel={closeLabel} busy={busy} onClose={onCancel}>
      <p className="popup-delete-description">{description}</p>
      <DialogFooter cancelLabel={cancelLabel} submitLabel={confirmLabel} busy={busy} onCancel={onCancel} onConfirm={onConfirm} />
    </PopupDialog>
  );
}

export function PopupNoteView({
  locale, value, savedValue = '', hasSavedNote = false, anchors = [], conflictCopy = '',
  aiNoteEnabled = false, onChange, saved, pageAvailable, onSave, onResolveConflict, onBack, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
  onGenerateAiNote,
}: {
  locale: Language; value: string; savedValue?: string; hasSavedNote?: boolean; anchors?: readonly NoteAnchor[];
  conflictCopy?: string;
  aiNoteEnabled?: boolean;
  onChange: (value: string) => void; saved: boolean; pageAvailable: boolean; onSave: (content?: string) => Promise<unknown>;
  onResolveConflict?: (handwrittenMd?: string, displayMode?: Note['displayMode']) => Promise<unknown>;
  onBack?: () => void;
  onCaptureAnchor?: () => Promise<unknown>;
  onJumpAnchor?: (anchor: NoteAnchor) => Promise<{ degraded?: boolean } | void>;
  onRemoveAnchor?: (blockId: string) => Promise<unknown>;
  onGenerateAiNote?: () => Promise<{ verifiedCount: number; droppedCount: number; generatedMd?: string; note?: Note } | undefined | void>;
}) {
  const m = messages[locale];
  const t = dialogLabels[locale];
  const mountedRef = useMountedRef();
  const [reading, setReading] = useState(true);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [returning, setReturning] = useState(false);
  const [generatingAi, setGeneratingAi] = useState(false);
  const [resolvingConflict, setResolvingConflict] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  const [aiNotice, setAiNotice] = useState<{ text: string; error?: boolean }>();
  const panelRef = useRef<HTMLElement>(null);
  const undoHistory = useNoteUndoHistory();
  const anchorSplit = useNoteAnchorSplit(panelRef);

  const latestValueRef = useRef(value);
  const savedValueRef = useRef(savedValue);
  const savedRef = useRef(saved);
  const hasSavedNoteRef = useRef(hasSavedNote);
  const pageAvailableRef = useRef(pageAvailable);
  const onSaveRef = useRef(onSave);
  const onResolveConflictRef = useRef(onResolveConflict);
  const resolvingConflictRef = useRef(false);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inFlightRef = useRef<Promise<boolean> | null>(null);

  latestValueRef.current = value;
  savedValueRef.current = savedValue;
  savedRef.current = saved;
  hasSavedNoteRef.current = hasSavedNote;
  pageAvailableRef.current = pageAvailable;
  onSaveRef.current = onSave;
  onResolveConflictRef.current = onResolveConflict;

  const { quoting, anchorNotice, capture, jump, remove } = useNoteAnchorActions({
    messages: m, canCapture: pageAvailable && !returning, onCaptureAnchor, onJumpAnchor, onRemoveAnchor,
  });

  const cancelDebounce = useCallback(() => {
    if (debounceTimerRef.current !== undefined) {
      globalThis.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = undefined;
    }
  }, []);

  const needsPersist = useCallback((content: string) => {
    if (!pageAvailableRef.current) return false;
    if (content === savedValueRef.current && (savedRef.current || content.trim().length === 0)) return false;
    if (!savedRef.current && !hasSavedNoteRef.current && content.trim().length === 0 && savedValueRef.current.trim().length === 0) return false;
    return true;
  }, []);

  const persistNow = useCallback(async (showFeedback = true): Promise<boolean> => {
    cancelDebounce();
    if (inFlightRef.current) {
      const priorOk = await inFlightRef.current;
      if (!needsPersist(latestValueRef.current)) return priorOk;
    }
    if (!needsPersist(latestValueRef.current)) return true;
    const run = (async () => {
      while (needsPersist(latestValueRef.current)) {
        const content = latestValueRef.current;
        if (showFeedback && mountedRef.current) setStatus('saving');
        try {
          await onSaveRef.current(content);
          savedValueRef.current = content;
          savedRef.current = true;
          hasSavedNoteRef.current = true;
          if (latestValueRef.current === content) {
            if (showFeedback && mountedRef.current) setStatus('saved');
            return true;
          }
        } catch {
          if (mountedRef.current) setStatus('error');
          return false;
        }
      }
      return true;
    })();
    inFlightRef.current = run;
    try { return await run; }
    finally { if (inFlightRef.current === run) inFlightRef.current = null; }
  }, [cancelDebounce, mountedRef, needsPersist]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden' && !inFlightRef.current && needsPersist(latestValueRef.current)) {
        void persistNow(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelDebounce();
      document.removeEventListener('visibilitychange', onVisibility);
      if (!inFlightRef.current && needsPersist(latestValueRef.current)) {
        void Promise.resolve(onSaveRef.current(latestValueRef.current)).catch(() => {});
      }
    };
  }, [cancelDebounce, needsPersist, persistNow]);

  useGlobalShortcut(event => {
    if (!isSaveShortcut(event) || document.querySelector('dialog[open]')) return;
    event.preventDefault();
    if (!event.repeat) void persistNow(true);
  });

  function applyDraftChange(next: string, recordUndo = true, forceSnapshot = false) {
    const previous = latestValueRef.current;
    if (recordUndo && previous !== next) {
      undoHistory.record(previous, next, { force: forceSnapshot });
    }
    latestValueRef.current = next;
    onChange(next);
    cancelDebounce();
    if (!needsPersist(next)) {
      if (status !== 'saving') setStatus(saved && hasSavedNote ? 'saved' : 'idle');
      return;
    }
    if (status !== 'saving') setStatus('idle');
    debounceTimerRef.current = globalThis.setTimeout(() => {
      debounceTimerRef.current = undefined;
      void persistNow(true);
    }, NOTE_AUTO_SAVE_DELAY_MS);
  }

  function handleEditorChange(next: string) {
    applyDraftChange(next, true, false);
  }

  function handleUndo() {
    if (!pageAvailable || generatingAi || resolvingConflict) return;
    const previous = undoHistory.pop();
    if (previous === undefined) return;
    applyDraftChange(previous, false);
  }

  async function handleBack() {
    if (!onBack || returning) return;
    setReturning(true);
    try {
      if (!await persistNow(true)) return;
      onBack();
    } finally {
      if (mountedRef.current) setReturning(false);
    }
  }

  const resolveConflict = useCallback(async (append: boolean) => {
    if (!onResolveConflictRef.current || resolvingConflictRef.current) return;
    resolvingConflictRef.current = true;
    cancelDebounce();
    if (mountedRef.current) {
      setResolvingConflict(true);
      setStatus('saving');
    }
    try {
      if (inFlightRef.current) await inFlightRef.current;
      if (!mountedRef.current) return;
      const draftAtStart = latestValueRef.current;
      const isDirty = needsPersist(draftAtStart);
      const merged = append && conflictCopy ? mergeConflictNoteDraft(draftAtStart, conflictCopy) : undefined;
      const payloadMd = merged !== undefined ? merged : (isDirty ? draftAtStart : undefined);
      const run = (async () => {
        try {
          await onResolveConflictRef.current!(payloadMd);
          if (payloadMd !== undefined) {
            savedValueRef.current = payloadMd;
            savedRef.current = true;
            hasSavedNoteRef.current = true;
          }
          if (merged !== undefined && latestValueRef.current === draftAtStart) {
            latestValueRef.current = merged;
          }
          if (mountedRef.current) {
            setStatus(latestValueRef.current === (payloadMd ?? draftAtStart) ? 'saved' : 'idle');
          }
          return true;
        } catch {
          if (mountedRef.current) setStatus('error');
          return false;
        }
      })();
      inFlightRef.current = run;
      try { await run; }
      finally { if (inFlightRef.current === run) inFlightRef.current = null; }
    } finally {
      resolvingConflictRef.current = false;
      if (mountedRef.current) setResolvingConflict(false);
    }
  }, [cancelDebounce, conflictCopy, mountedRef, needsPersist]);

  const isSaved = status !== 'saving' && status !== 'error' && saved && value === savedValue && (status === 'saved' || hasSavedNote);
  const canGenerateAi = Boolean(aiNoteEnabled && pageAvailable && onGenerateAiNote);

  async function runGenerateAiNote() {
    if (!canGenerateAi || generatingAi || resolvingConflict || !onGenerateAiNote) return;
    cancelDebounce();
    setConfirmOverwrite(false);
    setGeneratingAi(true);
    setAiNotice(undefined);
    const beforeAiValue = latestValueRef.current;
    try {
      if (inFlightRef.current) await inFlightRef.current;
      if (!mountedRef.current) return;
      const result = await onGenerateAiNote();
      if (!mountedRef.current) return;
      const generatedMd = result?.note?.handwrittenMd ?? result?.generatedMd ?? latestValueRef.current;
      if (generatedMd !== beforeAiValue) {
        undoHistory.record(beforeAiValue, generatedMd, { force: true });
      }
      setStatus('saved');
      if (result && typeof result.verifiedCount === 'number') {
        setAiNotice({ text: m.aiGeneratedSummary(result.verifiedCount, result.droppedCount ?? 0) });
      }
    } catch {
      if (mountedRef.current) setAiNotice({ text: m.aiGenerateFailed, error: true });
    } finally {
      if (mountedRef.current) setGeneratingAi(false);
    }
  }

  function handleClickGenerateAi() {
    if (!canGenerateAi || generatingAi) return;
    if (latestValueRef.current.trim().length > 0) {
      setConfirmOverwrite(true);
      return;
    }
    void runGenerateAiNote();
  }

  const saveStatusText = status === 'saving' ? m.noteSaving : status === 'error' ? m.noteSaveFailed : isSaved ? m.noteSaved : '';
  return (
    <section id="popup-note-view" ref={panelRef} className="popup-note-view liquid-glass-panel" aria-label={t.noteSection}>
      <div className="popup-panel-heading">
        <div className="popup-note-label">
          <h2 id="popup-note-title">{t.note}</h2>
          <div className="popup-note-help">
            <button type="button" className="popup-panel-icon popup-help-button" aria-label={t.help}><PopupIcon name="help" /></button>
            <div role="tooltip" className="popup-note-tooltip">{t.help}</div>
          </div>
        </div>
        <div className="note-header-tools">
          <NoteUndoButton
            label={m.noteUndo}
            canUndo={undoHistory.canUndo}
            disabled={!pageAvailable || generatingAi || resolvingConflict}
            onUndo={handleUndo}
          />
          <NoteModeSwitch reading={reading} onChange={setReading} label={m.noteModeSwitch} readLabel={m.noteModeRead} editLabel={m.noteModeEdit} />
        </div>
      </div>
      {onCaptureAnchor && (
        <div className="note-quote-bar">
          <button type="button" className="note-quote-button" data-testid="quote-anchor-btn"
            disabled={!pageAvailable || quoting} onClick={() => void capture()}>
            <QuoteArrowIcon /><span>{quoting ? m.quotingSelection : m.quoteSelection}</span>
          </button>
        </div>
      )}
      {anchorNotice && (
        <p className="note-anchor-notice" role={anchorNotice.error ? 'alert' : 'status'} data-error={anchorNotice.error || undefined}>
          {anchorNotice.text}
        </p>
      )}
      {aiNotice && (
        <p className="note-anchor-notice note-ai-notice" data-testid="note-ai-notice"
          role={aiNotice.error ? 'alert' : 'status'} data-error={aiNotice.error || undefined}>
          {aiNotice.text}
        </p>
      )}
      {conflictCopy && (
        <NoteConflictBanner conflictCopy={conflictCopy} messages={m} compact
          busy={status === 'saving' || resolvingConflict || generatingAi}
          onResolve={onResolveConflict ? resolveConflict : undefined} />
      )}
      {anchors.length > 0 && (
        <>
          <NoteAnchorList anchors={anchors} labels={{ title: m.noteAnchorsTitle, jump: m.jumpToAnchor, remove: m.removeAnchor }}
            busy={quoting} listHeight={anchorSplit.height} onJump={anchor => void jump(anchor)}
            onRemove={onRemoveAnchor ? blockId => void remove(blockId) : undefined} />
          <NoteAnchorResizer
            label={m.noteAnchorResize}
            height={anchorSplit.height}
            minHeight={anchorSplit.minHeight}
            maxHeight={anchorSplit.maxHeight}
            dragging={anchorSplit.dragging}
            onPointerDown={anchorSplit.startResize}
            onKeyDown={anchorSplit.handleKeyDown}
            onDoubleClick={anchorSplit.reset}
          />
        </>
      )}
      <NoteEditorBody reading={reading} value={value} previewLabel={t.preview} id="note-handwritten-input"
        className="popup-note-body popup-note-input" ariaLabelledBy="popup-note-title" placeholder={t.notePlaceholder}
        disabled={!pageAvailable || generatingAi || resolvingConflict} onChange={handleEditorChange}
        onEnterEdit={() => setReading(false)} />
      <div className="popup-panel-actions popup-note-actions">
        {onBack && (
          <button id="note-back-btn" type="button" className="popup-panel-button popup-panel-secondary popup-note-back"
            data-testid="popup-note-back-btn" disabled={returning} onClick={() => void handleBack()}>
            {t.back}
          </button>
        )}
        <div className="popup-note-actions-end">
          <span className="popup-note-status" data-testid="note-save-status" role="status" data-error={status === 'error' || undefined}>
            {saveStatusText}
          </span>
          <span title={canGenerateAi ? undefined : t.aiUnavailable}>
            <button id="note-ai-gen-btn" type="button" className="popup-panel-button popup-panel-secondary"
              disabled={!canGenerateAi || generatingAi} title={canGenerateAi ? undefined : t.aiUnavailable}
              onClick={handleClickGenerateAi}>
              {generatingAi ? m.aiGeneratingNote : t.ai}
            </button>
          </span>
        </div>
      </div>
      {confirmOverwrite && (
        <AiNoteOverwriteDialog
          title={m.aiOverwriteTitle}
          description={m.aiOverwriteDescription}
          confirmLabel={m.aiOverwriteConfirm}
          cancelLabel={m.cancel}
          closeLabel={m.close}
          busy={generatingAi}
          onCancel={() => setConfirmOverwrite(false)}
          onConfirm={() => void runGenerateAiNote()}
        />
      )}
    </section>
  );
}

export function PopupDialog({ id, title, closeLabel, busy, onClose, children }: {
  id: string; title: string; closeLabel: string; busy: boolean; onClose: () => void; children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    dialog.focus({ preventScroll: true });
    return () => dialog.close();
  }, []);

  const close = () => { if (!busy) { dialogRef.current?.close(); onClose(); } };
  const backdropClose = useBackdropClose(close, busy);
  return (
    <dialog id={id} ref={dialogRef} className="popup-dialog liquid-glass-panel" aria-labelledby={`${id}-title`}
      aria-busy={busy} tabIndex={-1} onCancel={event => { event.preventDefault(); close(); }}
      {...backdropClose}>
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

function PopupSelect({ id, value, options, disabled = false, onChange }: {
  id: string; value: string; options: { value: string; label: string }[]; disabled?: boolean; onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [menuStyle, setMenuStyle] = useState<{ top: number; left: number; width: number; maxHeight: number }>();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const selected = options.find(option => option.value === value) ?? options[0];

  const syncPosition = useCallback(() => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const top = rect.bottom + 6;
    setMenuStyle({ top, left: rect.left, width: rect.width, maxHeight: Math.max(96, (window.innerHeight || 600) - top - 16) });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    syncPosition();
    menuRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [open, syncPosition]);

  useOutsidePointerDismiss(open, [triggerRef, menuRef], () => setOpen(false), { capture: true, onViewportChange: syncPosition });

  function handleKeyDown(event: ReactKeyboardEvent<HTMLElement>) {
    if (disabled || !options.length) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    } else if (event.key === 'Enter' && open) {
      const optionEl = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-option-value]') : null;
      if (optionEl?.dataset.optionValue !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        onChange(optionEl.dataset.optionValue);
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      } else if (event.target === triggerRef.current) {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus({ preventScroll: true });
      }
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) { setOpen(true); return; }
      const index = Math.max(0, options.findIndex(option => option.value === value));
      const next = options[(index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length];
      if (next) onChange(next.value);
    }
  }

  return (
    <div className="popup-select" onKeyDown={handleKeyDown}>
      <button id={id} ref={triggerRef} type="button" className="popup-edit-input popup-select-trigger"
        role="combobox" aria-expanded={open} aria-haspopup="listbox" aria-controls={`${id}-listbox`}
        data-value={value} disabled={disabled} onClick={() => { if (!disabled) setOpen(current => !current); }}>
        <span className="popup-select-label">{selected?.label ?? ''}</span>
        <PopupIcon name="expand_more" className="popup-select-chevron" />
      </button>
      {open && (
        <div id={`${id}-listbox`} ref={menuRef} className="popup-select-menu liquid-glass-panel" role="listbox"
          style={menuStyle && { top: `${menuStyle.top}px`, left: `${menuStyle.left}px`, width: `${menuStyle.width}px`, maxHeight: `${menuStyle.maxHeight}px` }}>
          {options.map(option => {
            const isSelected = option.value === value;
            return (
              <button key={option.value} type="button" className="popup-select-option" role="option"
                aria-selected={isSelected} data-option-value={option.value}
                onClick={() => { onChange(option.value); setOpen(false); triggerRef.current?.focus({ preventScroll: true }); }}>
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

interface PopupEditValues { title: string; summary: string; coverUrl: string; projectId: string | null; groupId?: string | null; }

export function PopupEditDialog({
  item, projects, groups, locale, coverCandidates = [], aiSummaryEnabled = false, onGenerateSummary, onSave, onClose,
}: {
  item: Pick<Item, 'title' | 'summary' | 'coverUrl' | 'projectId' | 'groupId'>; projects?: { id: string; name: string }[];
  groups?: Pick<BoardGroup, 'id' | 'projectId' | 'name'>[];
  locale: Language; coverCandidates?: readonly string[];
  aiSummaryEnabled?: boolean; onGenerateSummary?: () => Promise<string>;
  onSave: (values: PopupEditValues) => Promise<unknown>; onClose: () => void;
}) {
  const t = dialogLabels[locale];
  const m = messages[locale];
  const mountedRef = useMountedRef();
  const [values, setValues] = useState<PopupEditValues>(() => ({
    title: item.title, summary: item.summary, coverUrl: item.coverUrl, projectId: item.projectId, groupId: item.groupId ?? null,
  }));
  const [coverPreview, setCoverPreview] = useState(() => webUrl(item.coverUrl)?.href);
  const [generatingSummary, setGeneratingSummary] = useState(false);
  const { busy, problem, setProblem, run } = useDialogSubmit();
  const choices = Array.from(new Set([item.coverUrl, ...coverCandidates].flatMap(v => webUrl(v)?.href ?? []))).slice(0, 5);
  const projectOptions = projects && [{ value: '', label: m.inbox }, ...projects.map(p => ({ value: p.id, label: p.name }))];
  const availableGroups = values.projectId && groups ? groups.filter(g => g.projectId === values.projectId) : [];
  const groupOptions = availableGroups.length > 0
    ? [{ value: '', label: t.ungrouped }, ...availableGroups.map(g => ({ value: g.id, label: g.name }))]
    : undefined;
  const change = <K extends keyof PopupEditValues>(key: K, value: PopupEditValues[K]) => {
    setProblem('');
    setValues(current => ({ ...current, [key]: value }));
  };

  async function handleGenerateSummary() {
    if (!aiSummaryEnabled || !onGenerateSummary || busy || generatingSummary) return;
    setProblem('');
    setGeneratingSummary(true);
    try {
      const generated = (await onGenerateSummary()).trim();
      if (!mountedRef.current) return;
      if (generated) change('summary', generated);
      else setProblem(t.summaryAiFailure);
    } catch {
      if (mountedRef.current) setProblem(t.summaryAiFailure);
    } finally {
      if (mountedRef.current) setGeneratingSummary(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const title = requireTitleInput(event.currentTarget, '#edit-pin-title-input', values.title, t.titleRequired);
    if (!title) return;
    const coverUrl = values.coverUrl.trim();
    const parsed = webUrl(coverUrl);
    if (coverUrl && !parsed) {
      setProblem(t.invalidCover);
      event.currentTarget.querySelector<HTMLInputElement>('#edit-pin-cover-input')?.focus();
      return;
    }
    const nextGroupId = groupOptions && values.groupId ? values.groupId : null;
    const payload: PopupEditValues = {
      title, summary: values.summary.trim(), coverUrl: parsed?.href ?? '', projectId: values.projectId,
      ...(groups ? { groupId: nextGroupId } : {}),
    };
    void run(() => onSave(payload), t.editFailure, onClose);
  }

  return (
    <PopupDialog id="edit-pin-modal" title={t.editPage} closeLabel={m.close} busy={busy} onClose={onClose}>
      <form id="edit-pin-form" className="popup-dialog-stack" onSubmit={submit}>
        <DialogField id="edit-pin-cover-input" label={t.cover}>
          <div className="popup-edit-cover-row">
            <div className="popup-edit-cover-preview cover-placeholder">
              {coverPreview && (
                <img key={coverPreview} src={coverPreview} alt={t.coverPreview} referrerPolicy="no-referrer"
                  onError={event => { event.currentTarget.hidden = true; }} />
              )}
            </div>
            <div className="popup-edit-cover-controls popup-dialog-field">
              <input id="edit-pin-cover-input" className="popup-edit-input popup-cover-input" type="text" inputMode="url"
                spellCheck={false} placeholder={t.coverPlaceholder} value={values.coverUrl} disabled={busy}
                aria-invalid={problem === t.invalidCover || undefined}
                aria-describedby={problem === t.invalidCover ? 'popup-edit-error' : undefined}
                onBlur={() => setCoverPreview(webUrl(values.coverUrl.trim())?.href)}
                onChange={event => change('coverUrl', event.currentTarget.value)} />
              {choices.length > 0 && (
                <div className="popup-cover-choices">
                  {choices.map((source, index) => (
                    <button key={source} type="button" className="popup-cover-choice" disabled={busy}
                      aria-label={t.coverChoice(index + 1)} title={t.coverChoice(index + 1)}
                      onClick={() => { change('coverUrl', source); setCoverPreview(source); }}>
                      <img src={source} alt="" referrerPolicy="no-referrer" onError={event => { event.currentTarget.hidden = true; }} />
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </DialogField>
        <DialogField id="edit-pin-title-input" label={t.title}>
          <input id="edit-pin-title-input" className="popup-edit-input popup-title-input" type="text" required maxLength={500}
            value={values.title} disabled={busy}
            onChange={event => { event.currentTarget.setCustomValidity(''); change('title', event.currentTarget.value); }} />
        </DialogField>
        <div className="popup-dialog-field">
          <div className="popup-dialog-field-head">
            <label htmlFor="edit-pin-summary-input">{t.summary}</label>
            {aiSummaryEnabled && onGenerateSummary && (
              <button
                type="button"
                className="popup-panel-icon popup-summary-ai-button"
                data-testid="edit-pin-ai-summary-btn"
                aria-label={generatingSummary ? t.generatingSummary : t.generateSummary}
                title={generatingSummary ? t.generatingSummary : t.generateSummary}
                disabled={busy || generatingSummary}
                onClick={() => void handleGenerateSummary()}
              >
                <PopupIcon name="auto_awesome" />
              </button>
            )}
          </div>
          <textarea id="edit-pin-summary-input" className="popup-edit-input popup-summary-input" rows={3} maxLength={1000}
            value={values.summary} disabled={busy || generatingSummary} onChange={event => change('summary', event.currentTarget.value)} />
        </div>
        {projectOptions && (
          <DialogField id="edit-pin-project-select" label={t.projectFolder}>
            <PopupSelect id="edit-pin-project-select" value={values.projectId ?? ''} options={projectOptions}
              disabled={busy} onChange={nextValue => {
                setProblem('');
                setValues(current => ({ ...current, projectId: nextValue || null, groupId: null }));
              }} />
          </DialogField>
        )}
        {groupOptions && (
          <DialogField id="edit-pin-group-select" label={t.subGroup}>
            <PopupSelect id="edit-pin-group-select" value={values.groupId ?? ''} options={groupOptions}
              disabled={busy} onChange={nextValue => change('groupId', nextValue || null)} />
          </DialogField>
        )}
        {problem && <p id="popup-edit-error" className="popup-panel-error" role="alert">{problem}</p>}
        <DialogFooter cancelLabel={m.cancel} submitLabel={busy ? m.noteSaving : t.saveChanges} busy={busy} onCancel={onClose} />
      </form>
    </PopupDialog>
  );
}

function PopupConfirmDialog({ id, title, description, target, confirmLabel, confirmVariant, failureMessage, locale, onConfirm, onClose }: {
  id: string; title: string; description: string; target: string; confirmLabel: string;
  confirmVariant: 'danger' | 'primary'; failureMessage: string; locale: Language;
  onConfirm: () => Promise<unknown>; onClose: () => void;
}) {
  const m = messages[locale];
  const { busy, problem, run } = useDialogSubmit();
  return (
    <PopupDialog id={id} title={title} closeLabel={m.close} busy={busy} onClose={onClose}>
      <div className="popup-dialog-field">
        <p className="popup-delete-description">{description}</p>
        <p className="popup-delete-target">{target}</p>
      </div>
      {problem && <p className="popup-panel-error" role="alert">{problem}</p>}
      <DialogFooter cancelLabel={m.cancel} submitLabel={confirmLabel} variant={confirmVariant} busy={busy}
        onCancel={onClose} onConfirm={() => void run(onConfirm, failureMessage, onClose)} />
    </PopupDialog>
  );
}

export function PopupDeleteDialog({ item, locale, kind = 'page', description, onConfirm, onClose }: {
  item: Pick<Item, 'title'>; locale: Language; kind?: 'page' | 'bookmark'; description?: string;
  onConfirm: () => Promise<unknown>; onClose: () => void;
}) {
  const t = dialogLabels[locale];
  return (
    <PopupConfirmDialog id="delete-pin-modal" title={t.deleteTitle} locale={locale} confirmLabel={t.deleteTitle} confirmVariant="danger"
      description={description ?? (kind === 'bookmark' ? t.deleteBookmarkDescription : t.deleteDescription)}
      target={locale === 'zh-CN' || locale === 'zh-TW' || locale === 'ja' ? `「${item.title}」` : `“${item.title}”`} failureMessage={t.deleteFailure} onConfirm={onConfirm} onClose={onClose} />
  );
}

export function PopupRestoreDialog({ item, locale, source, onConfirm, onClose }: {
  item: Pick<Item, 'title'>; locale: Language; source: 'trash' | 'archive'; onConfirm: () => Promise<unknown>; onClose: () => void;
}) {
  const t = dialogLabels[locale];
  return (
    <PopupConfirmDialog id="restore-pin-modal" locale={locale} confirmLabel={messages[locale].restore} confirmVariant="primary"
      title={source === 'trash' ? t.restoreTrashTitle : t.restoreArchiveTitle}
      description={source === 'trash' ? t.restoreTrashDescription : t.restoreArchiveDescription}
      target={item.title} failureMessage={t.restoreFailure} onConfirm={onConfirm} onClose={onClose} />
  );
}

export function PopupBookmarkEditDialog({ bookmark, folders = [], locale, onSave, onClose }: {
  bookmark: { title: string; url: string; parentId?: string }; folders?: { id: string; label: string }[];
  locale: Language; onSave: (values: { title: string; url: string; parentId?: string }) => Promise<unknown>; onClose: () => void;
}) {
  const t = dialogLabels[locale];
  const m = messages[locale];
  const [title, setTitle] = useState(bookmark.title);
  const [url, setUrl] = useState(bookmark.url);
  const [parentId, setParentId] = useState(bookmark.parentId ?? folders[0]?.id ?? '');
  const { busy, problem, setProblem, run } = useDialogSubmit();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedTitle = requireTitleInput(event.currentTarget, '#edit-bookmark-title-input', title, t.titleRequired);
    if (!trimmedTitle) return;
    const parsedUrl = webUrl(url.trim());
    if (!parsedUrl) {
      setProblem(t.invalidBookmarkUrl);
      event.currentTarget.querySelector<HTMLInputElement>('#edit-bookmark-url-input')?.focus();
      return;
    }
    void run(() => onSave({ title: trimmedTitle, url: parsedUrl.href, parentId: parentId || bookmark.parentId }), t.editFailure, onClose);
  }

  return (
    <PopupDialog id="edit-bookmark-modal" title={t.editBookmark} closeLabel={m.close} busy={busy} onClose={onClose}>
      <form id="edit-bookmark-form" className="popup-dialog-stack" onSubmit={submit}>
        <DialogField id="edit-bookmark-title-input" label={t.title}>
          <input id="edit-bookmark-title-input" className="popup-edit-input popup-title-input" type="text" required maxLength={500}
            value={title} disabled={busy} autoFocus
            onChange={event => { event.currentTarget.setCustomValidity(''); setProblem(''); setTitle(event.currentTarget.value); }} />
        </DialogField>
        <DialogField id="edit-bookmark-url-input" label={t.bookmarkUrl}>
          <input id="edit-bookmark-url-input" className="popup-edit-input" type="text" inputMode="url" spellCheck={false} required
            value={url} disabled={busy} aria-invalid={problem === t.invalidBookmarkUrl || undefined}
            aria-describedby={problem === t.invalidBookmarkUrl ? 'popup-bookmark-edit-error' : undefined}
            onChange={event => { setProblem(''); setUrl(event.currentTarget.value); }} />
        </DialogField>
        {folders.length > 0 && (
          <DialogField id="edit-bookmark-folder-select" label={t.bookmarkEditFolder}>
            <PopupSelect id="edit-bookmark-folder-select" value={parentId}
              options={folders.map(f => ({ value: f.id, label: f.label }))} disabled={busy}
              onChange={nextValue => { setProblem(''); setParentId(nextValue); }} />
          </DialogField>
        )}
        {problem && <p id="popup-bookmark-edit-error" className="popup-panel-error" role="alert">{problem}</p>}
        <DialogFooter cancelLabel={m.cancel} submitLabel={busy ? m.noteSaving : t.saveChanges} busy={busy} onCancel={onClose} />
      </form>
    </PopupDialog>
  );
}

export function PopupBookmarkFolderDialog({ title, folders, locale, onConfirm, onClose }: {
  title: string; folders: { id: string; label: string }[]; locale: Language;
  onConfirm: (folderId: string) => Promise<unknown>; onClose: () => void;
}) {
  const t = dialogLabels[locale];
  const m = messages[locale];
  const [folderId, setFolderId] = useState(folders[0]?.id ?? '');
  const { busy, problem, run } = useDialogSubmit();

  return (
    <PopupDialog id="add-bookmark-modal" title={m.addBookmark} closeLabel={m.close} busy={busy} onClose={onClose}>
      <form onSubmit={event => { event.preventDefault(); if (folderId) void run(() => onConfirm(folderId), t.bookmarkFailure, onClose); }}>
        <div className="popup-dialog-field">
          <p className="popup-delete-target">{title}</p>
          <label htmlFor="bookmark-folder-select">{t.bookmarkFolder}</label>
          <PopupSelect id="bookmark-folder-select" value={folderId}
            options={folders.map(f => ({ value: f.id, label: f.label }))} disabled={busy} onChange={setFolderId} />
        </div>
        {problem && <p className="popup-panel-error" role="alert">{problem}</p>}
        <DialogFooter cancelLabel={m.cancel} submitLabel={busy ? m.noteSaving : m.addBookmark} busy={busy} submitDisabled={!folderId} onCancel={onClose} />
      </form>
    </PopupDialog>
  );
}
