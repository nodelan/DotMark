import {
  useEffect, useLayoutEffect, useRef, useState,
  type FormEvent, type KeyboardEvent, type MouseEvent, type RefObject,
} from 'react';
import {
  clearTrashedBookmarks, removeTrashedBookmarks, trashBrowserBookmark, trashBrowserBookmarkFolder,
} from '../core/bookmark-trash';
import {
  archiveSavedPages, cleanupTrashedPages, createProject, permanentlyDeleteSavedPages, removeItemNoteAnchor, renameProject,
  resolveItemNoteConflict, restoreTrashedPageToInbox, saveItemNote, trashProject, trashSavedPage, updateSavedPage,
} from '../core/db/library';
import type { Item, Language, Note, NoteAnchor, Project } from '../core/db/types';
import { youtubeThumbnailUrls } from '../core/lateron/url';
import {
  BoardDirectoryDialog, BoardDirectoryMenu, type DirectoryAction, type DirectoryAnchor, type DirectoryTarget,
} from './board-directory-menu';
import type { BoardMessages } from './board-messages';
import { BoardNoteDrawer } from './board-note';
import type {
  BoardConfirmation, BoardFeedback, BoardGhostItem, BoardRestoreTarget, BoardView,
} from './board-types';
import {
  browserFavicon, editableBookmarkFolderOptions, type BrowserBookmarkItem, type useBoardBookmarkDrag,
} from './browser-bookmarks';
import { toBookmarkTrashInput, updateBrowserBookmark, type BoardCategory } from './library-hooks';
import { PopupBookmarkEditDialog, PopupDialog, PopupEditDialog, PopupRestoreDialog } from './popup-panels';
import { Cover, PopupIcon, SourceMark } from './popup-parts';

export function confirmationCopy(confirmation: BoardConfirmation, t: BoardMessages) {
  switch (confirmation.kind) {
    case 'trash':
      return { title: t.deleteTitle, description: t.deleteDescription, action: t.deleteConfirm };
    case 'trash-bookmark':
      return { title: t.bookmarkDeleteTitle, description: t.bookmarkDeleteDescription, action: t.deleteConfirm };
    case 'permanent':
      return {
        title: confirmation.ids.length === 1 ? t.permanentDeleteTitle : t.pagesPermanentDeleteTitle,
        description: confirmation.ids.length === 1 ? t.permanentDeleteDescription : t.pagesPermanentDeleteDescription,
        action: t.permanentDelete,
      };
    case 'permanent-bookmark':
      return {
        title: confirmation.ids.length === 1 ? t.bookmarkPermanentDeleteTitle : t.bookmarksPermanentDeleteTitle,
        description: confirmation.ids.length === 1 ? t.bookmarkPermanentDeleteDescription : t.bookmarksPermanentDeleteDescription,
        action: t.permanentDelete,
      };
    case 'clear-trash-boards':
      return { title: t.clearBoardTrashTitle, description: t.clearBoardTrashDescription, action: t.permanentDelete };
    case 'clear-trash-bookmarks':
      return { title: t.clearBookmarkTrashTitle, description: t.clearBookmarkTrashDescription, action: t.permanentDelete };
  }
}

export function CreateItemDialog({ mode, messages: t, onClose, onCreate }: {
  mode: BoardView;
  messages: BoardMessages;
  onClose: () => void;
  onCreate: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const boards = mode === 'boards';

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      await onCreate(name);
      onClose();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return <PopupDialog id="create-item-modal" title={boards ? t.newBoard : t.newFolder} closeLabel={t.close} busy={busy} onClose={onClose}>
    <form className="popup-dialog-stack" onSubmit={event => void submit(event)}>
      <div className="popup-dialog-field">
        <label htmlFor="create-item-name">{boards ? t.boardName : t.folderName}</label>
        <input id="create-item-name" className="popup-edit-input" value={name} required maxLength={boards ? 28 : 80} autoFocus
          placeholder={boards ? t.boardNamePlaceholder : t.folderNamePlaceholder} disabled={busy}
          onChange={event => setName(event.currentTarget.value)} />
        <p className="board-create-hint">{boards ? t.boardCreateHint : t.folderCreateHint}</p>
      </div>
      {failed && <p className="popup-panel-error" role="alert">{t.createFailed}</p>}
      <div className="popup-panel-actions">
        <button type="button" className="popup-panel-button popup-panel-secondary" disabled={busy} onClick={onClose}>{t.cancel}</button>
        <button type="submit" className="popup-panel-button popup-panel-primary" disabled={busy || !name.trim()}>
          {busy ? t.saving : boards ? t.createBoard : t.createFolder}
        </button>
      </div>
    </form>
  </PopupDialog>;
}

export function useBoardDirectoryMenu({
  projectId, bookmarkFolder, searchRef, messages: t, onClearMenus, onSelectProject, onClearBookmarkFolder, onFeedback,
}: {
  projectId?: string;
  bookmarkFolder?: string;
  searchRef: RefObject<HTMLInputElement | null>;
  messages: BoardMessages;
  onClearMenus: () => void;
  onSelectProject: (next: BoardCategory) => void;
  onClearBookmarkFolder: () => void;
  onFeedback: (feedback: BoardFeedback) => void;
}) {
  const [directoryMenu, setDirectoryMenu] = useState<DirectoryAnchor>();
  const [directoryEdit, setDirectoryEdit] = useState<{ anchor: DirectoryAnchor; action: DirectoryAction }>();

  function showMenu(event: MouseEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>, target: DirectoryTarget) {
    if ('key' in event && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    event.preventDefault();
    event.stopPropagation();
    const trigger = event.currentTarget;
    const rect = trigger.getBoundingClientRect();
    const pointer = 'clientX' in event && (event.clientX !== 0 || event.clientY !== 0);
    onClearMenus();
    setDirectoryMenu({ target, trigger, x: pointer ? event.clientX : rect.left, y: pointer ? event.clientY : rect.bottom });
  }

  function closeMenu(restoreFocus: boolean) {
    if (restoreFocus) directoryMenu?.trigger.focus({ preventScroll: true });
    setDirectoryMenu(undefined);
  }

  function chooseAction(action: DirectoryAction) {
    if (!directoryMenu) return;
    setDirectoryEdit({ anchor: directoryMenu, action });
    closeMenu(false);
  }

  function closeDialog(removed = false) {
    const trigger = directoryEdit?.anchor.trigger;
    setDirectoryEdit(undefined);
    window.requestAnimationFrame(() => {
      const next = !removed && trigger?.isConnected ? trigger : searchRef.current;
      next?.focus({ preventScroll: true });
    });
  }

  async function saveChange(name: string) {
    if (!directoryEdit) return;
    const { anchor: { target }, action } = directoryEdit;
    if (target.kind === 'project') {
      if (action === 'rename') await renameProject(target.id, name);
      else {
        await trashProject(target.id);
        if (projectId === target.id) onSelectProject(null);
      }
    } else {
      const [folder] = await chrome.bookmarks.get(target.id);
      if (!folder || folder.url !== undefined || !folder.parentId || folder.parentId === '0' || folder.folderType || folder.unmodifiable) {
        throw new Error('BOOKMARK_FOLDER_UNAVAILABLE');
      }
      if (action === 'rename') await chrome.bookmarks.update(target.id, { title: name });
      else {
        await trashBrowserBookmarkFolder(target.id);
        if (bookmarkFolder === target.id) onClearBookmarkFolder();
      }
    }
    onFeedback({ text: target.kind === 'project' ? t.updated : t.folderUpdated });
    closeDialog(action === 'delete');
  }

  return { directoryMenu, directoryEdit, showMenu, closeMenu, chooseAction, closeDialog, saveChange };
}

export interface BoardDialogsProps {
  view: BoardView;
  locale: Language;
  messages: BoardMessages;
  busy: boolean;
  projects: Project[];
  bookmarkBarId?: string;
  bookmarkRoots?: chrome.bookmarks.BookmarkTreeNode[];
  feedback?: BoardFeedback;
  directory: ReturnType<typeof useBoardDirectoryMenu>;
  creating: boolean;
  editingItem?: Item;
  editingBookmark?: BrowserBookmarkItem;
  confirmation?: BoardConfirmation;
  restoreTarget?: BoardRestoreTarget;
  noteItem?: Item;
  note?: Note;
  run: (work: () => Promise<unknown>, success?: string) => Promise<boolean>;
  onSetFeedback: (feedback: BoardFeedback | undefined) => void;
  onRestoreItems: (ids: string[]) => Promise<void>;
  onRestoreArchived: (ids: string[]) => Promise<void>;
  onRestoreBookmarks: (ids: string[]) => Promise<void>;
  onCloseCreate: () => void;
  onSelectBookmarkFolder: (id: string) => void;
  onSelectProject: (next: BoardCategory) => void;
  onCloseEditItem: () => void;
  onCloseEditBookmark: () => void;
  onCloseConfirmation: () => void;
  onAfterTrashItems: () => void;
  onAfterPurge: () => void;
  onCloseRestoreTarget: () => void;
  onCloseNote: () => void;
  onOpenUrl: (url: string) => void;
}

export function BoardDialogs({
  view, locale, messages: t, busy, projects, bookmarkBarId, bookmarkRoots, feedback, directory, creating,
  editingItem, editingBookmark, confirmation, restoreTarget, noteItem, note, run,
  onSetFeedback, onRestoreItems, onRestoreArchived, onRestoreBookmarks, onCloseCreate,
  onSelectBookmarkFolder, onSelectProject, onCloseEditItem, onCloseEditBookmark,
  onCloseConfirmation, onAfterTrashItems, onAfterPurge, onCloseRestoreTarget, onCloseNote, onOpenUrl,
}: BoardDialogsProps) {
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => onSetFeedback(undefined), 5200);
    return () => window.clearTimeout(timer);
  }, [feedback, onSetFeedback]);

  async function confirmRemoval(target: BoardConfirmation) {
    if (target.kind === 'trash') {
      const succeeded = await run(async () => { for (const id of target.ids) await trashSavedPage(id); });
      if (!succeeded) return;
      onCloseConfirmation();
      onAfterTrashItems();
      onSetFeedback({ text: t.removed, restoreIds: target.ids });
      return;
    }
    if (target.kind === 'trash-bookmark') {
      let trashedId: string | undefined;
      const succeeded = await run(async () => {
        const trashed = await trashBrowserBookmark(toBookmarkTrashInput(target.bookmark));
        trashedId = trashed?.id;
      });
      if (!succeeded) return;
      onCloseConfirmation();
      onSetFeedback({ text: t.bookmarkRemoved, restoreBookmarkId: trashedId });
      return;
    }
    const work = target.kind === 'permanent' ? () => permanentlyDeleteSavedPages(target.ids)
      : target.kind === 'permanent-bookmark' ? () => removeTrashedBookmarks(target.ids)
      : target.kind === 'clear-trash-boards' ? () => cleanupTrashedPages(0)
      : () => clearTrashedBookmarks();
    const success = target.kind === 'permanent' || target.kind === 'permanent-bookmark' ? t.updated : t.trashCleared;
    const succeeded = await run(work, success);
    if (!succeeded) return;
    onCloseConfirmation();
    onAfterPurge();
  }

  const confirmCopy = confirmation && confirmationCopy(confirmation, t);

  return <>
    {feedback && <div className="board-feedback liquid-glass-panel" data-error={feedback.error || undefined} inert={Boolean(noteItem)}>
      <span role="status">{feedback.text}</span>
      {feedback.restoreIds && <button type="button" onClick={() => void onRestoreItems(feedback.restoreIds!)}>{t.undo}</button>}
      {feedback.unarchiveIds && <button type="button" onClick={() => void onRestoreArchived(feedback.unarchiveIds!)}>{t.undo}</button>}
      {feedback.restoreBookmarkId && <button type="button" onClick={() => void onRestoreBookmarks([feedback.restoreBookmarkId!])}>{t.undo}</button>}
      <button type="button" aria-label={t.close} title={t.close} onClick={() => onSetFeedback(undefined)}><PopupIcon name="close" /></button>
    </div>}
    {directory.directoryMenu && <BoardDirectoryMenu anchor={directory.directoryMenu} messages={t}
      onClose={directory.closeMenu} onChoose={directory.chooseAction} />}
    {directory.directoryEdit && <BoardDirectoryDialog target={directory.directoryEdit.anchor.target}
      action={directory.directoryEdit.action} messages={t} onSave={directory.saveChange} onClose={() => directory.closeDialog()} />}
    {creating && <CreateItemDialog mode={view} messages={t} onClose={onCloseCreate} onCreate={async name => {
      if (view === 'bookmarks') {
        if (!bookmarkBarId) throw new Error('BOOKMARKS_BAR_UNAVAILABLE');
        const folder = await chrome.bookmarks.create({ parentId: bookmarkBarId, title: name.trim() });
        onSelectBookmarkFolder(folder.id);
        onSetFeedback({ text: t.folderCreated });
      } else {
        const project = await createProject(name);
        onSelectProject({ projectId: project.id });
        onSetFeedback({ text: t.boardCreated });
      }
    }} />}
    {editingItem && <PopupEditDialog key={editingItem.id} item={editingItem} projects={projects} locale={locale}
      coverCandidates={youtubeThumbnailUrls(editingItem.url)}
      onClose={onCloseEditItem}
      onSave={async values => {
        await updateSavedPage(editingItem.id, values);
        onSetFeedback({ text: t.updated });
      }} />}
    {editingBookmark && <PopupBookmarkEditDialog key={editingBookmark.id} bookmark={editingBookmark}
      folders={editableBookmarkFolderOptions(bookmarkRoots ?? [])} locale={locale}
      onClose={onCloseEditBookmark} onSave={async values => {
        await updateBrowserBookmark(editingBookmark, values);
        onSetFeedback({ text: t.bookmarkUpdated });
      }} />}
    {confirmation && confirmCopy && <PopupDialog id="board-confirm-dialog" title={confirmCopy.title}
      closeLabel={t.close} busy={busy} onClose={onCloseConfirmation}>
      <div className="popup-dialog-field">
        <p>{confirmCopy.description}</p>
        {confirmation.title && <p className="popup-delete-target">{confirmation.title}</p>}
      </div>
      <div className="popup-panel-actions">
        <button type="button" className="popup-panel-button popup-panel-secondary" disabled={busy} onClick={onCloseConfirmation}>{
          t.cancel
        }</button>
        <button type="button" className="popup-panel-button popup-panel-danger" disabled={busy}
          onClick={() => void confirmRemoval(confirmation)}>{confirmCopy.action}</button>
      </div>
    </PopupDialog>}
    {restoreTarget && <PopupRestoreDialog key={restoreTarget.item.id} item={restoreTarget.item} locale={locale}
      source={restoreTarget.source} onClose={onCloseRestoreTarget} onConfirm={async () => {
        if (restoreTarget.source === 'trash') await restoreTrashedPageToInbox(restoreTarget.item.id);
        else await archiveSavedPages([restoreTarget.item.id], false);
        onSetFeedback({ text: t.restored });
      }} />}
    {noteItem && <BoardNoteDrawer key={noteItem.id} item={noteItem} note={note} messages={t}
      onClose={onCloseNote} onOpen={onOpenUrl} onSave={async (handwrittenMd, displayMode) => {
        await saveItemNote(noteItem.id, { handwrittenMd, displayMode });
      }} onResolveConflict={async (handwrittenMd, displayMode) => {
        await resolveItemNoteConflict(noteItem.id, { handwrittenMd, displayMode });
      }} onJumpAnchor={async (anchor: NoteAnchor) => {
        try {
          const reply = await chrome.runtime?.sendMessage?.({
            type: 'DOTMARK_JUMP_TO_ANCHOR',
            itemId: noteItem.id,
            url: noteItem.url,
            anchor,
          }) as { ok: true; data: { degraded: boolean } } | { ok: false; error: string } | undefined;
          if (reply?.ok) return reply.data;
        } catch { /* Fallback to opening textFragmentUrl directly. */ }
        onOpenUrl(anchor.textFragmentUrl || noteItem.url);
        return undefined;
      }} onRemoveAnchor={async blockId => {
        await removeItemNoteAnchor(noteItem.id, blockId);
      }} />}
  </>;
}

export function useBoardDragGhost() {
  const [compact, setCompact] = useState(false);
  const [visible, setVisible] = useState(false);
  const ghostRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef<{ x: number; y: number }>({ x: -9999, y: -9999 });

  function recordPointer(x: number, y: number) {
    pointerRef.current = { x, y };
  }

  function onDragMove(frame: { x: number; y: number; inSidebar: boolean }) {
    pointerRef.current = { x: frame.x, y: frame.y };
    if (ghostRef.current) ghostRef.current.style.transform = `translate3d(${frame.x}px, ${frame.y}px, 0)`;
    setVisible(true);
    setCompact(current => current === frame.inSidebar ? current : frame.inSidebar);
  }

  return { compact, visible, setCompact, setVisible, ghostRef, pointerRef, recordPointer, onDragMove };
}

export interface BoardDragGhostProps {
  controller: ReturnType<typeof useBoardDragGhost>;
  draggedItem?: Item;
  dragCount: number;
  draggedBookmark?: NonNullable<ReturnType<typeof useBoardBookmarkDrag>>['dragged'];
  draggedProject?: Project;
  projectPointer?: RefObject<{ pointerId: number; x: number; y: number } | undefined>;
  bookmarkPointer?: RefObject<{ pointerId: number; x: number; y: number } | undefined>;
  messages: BoardMessages;
}

export function BoardDragGhost({
  controller, draggedItem, dragCount, draggedBookmark, draggedProject, projectPointer, bookmarkPointer, messages: t,
}: BoardDragGhostProps) {
  const { compact, visible, setCompact, setVisible, ghostRef, pointerRef } = controller;
  const ghost: BoardGhostItem | undefined = draggedItem
    ? {
      kind: 'card',
      title: draggedItem.title,
      url: draggedItem.url,
      coverUrl: draggedItem.coverUrl,
      coverEdited: draggedItem.coverEdited,
      faviconUrl: draggedItem.faviconUrl,
      count: dragCount,
    }
    : draggedBookmark
    ? {
      kind: 'bookmark',
      title: draggedBookmark.title,
      url: 'url' in draggedBookmark ? draggedBookmark.url : undefined,
      faviconUrl: 'url' in draggedBookmark ? browserFavicon(draggedBookmark.url) : undefined,
      count: 1,
    }
    : draggedProject ? { kind: 'project', title: draggedProject.name, count: 1 } : undefined;
  const ghostKind = ghost?.kind;
  const directoryPointer = ghostKind === 'project' ? projectPointer : bookmarkPointer;

  useLayoutEffect(() => {
    if (!ghostKind) {
      setCompact(false);
      setVisible(false);
      return;
    }
    const position = ghostKind === 'card' ? pointerRef.current : directoryPointer?.current;
    if (ghostRef.current && position) {
      ghostRef.current.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`;
      setVisible(true);
    }
    if (ghostKind === 'card') return;
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerId !== directoryPointer?.current?.pointerId || !ghostRef.current) return;
      ghostRef.current.style.transform = `translate3d(${event.clientX}px, ${event.clientY}px, 0)`;
    };
    window.addEventListener('pointermove', onPointerMove);
    return () => { window.removeEventListener('pointermove', onPointerMove); };
  }, [directoryPointer, ghostKind, ghostRef, pointerRef, setCompact, setVisible]);

  if (!ghost) return null;

  return (
    <div
      ref={ghostRef}
      className="board-drag-ghost-stack"
      data-kind={ghost.kind}
      data-compact={(ghost.kind === 'project' || compact) || undefined}
      data-stacked={ghost.count > 1 || undefined}
      data-visible={visible || undefined}
      aria-hidden="true"
    >
      {ghost.count >= 3 && <div className="board-drag-ghost-layer board-drag-ghost-layer-2 liquid-glass-panel" />}
      {ghost.count >= 2 && <div className="board-drag-ghost-layer board-drag-ghost-layer-1 liquid-glass-panel" />}
      <div className="board-drag-ghost-card liquid-glass-panel">
        {ghost.kind === 'card' && !compact && <div className="board-drag-ghost-cover">
          <Cover url={ghost.url} coverUrl={ghost.coverUrl} coverEdited={ghost.coverEdited}
            faviconUrl={ghost.faviconUrl} variant="card" />
        </div>}
        <div className="board-drag-ghost-body">
          <span className="board-drag-ghost-icon">
            {ghost.kind !== 'project' && ghost.url ? <SourceMark url={ghost.url} faviconUrl={ghost.faviconUrl} />
              : <PopupIcon name="folder" />}
          </span>
          <span className="board-drag-ghost-title">{ghost.title}</span>
          {ghost.count > 1 && <span className="board-drag-ghost-count">{t.draggingCount(ghost.count)}</span>}
        </div>
        {ghost.kind === 'bookmark' && <span className="bookmark-drag-warning">{t.bookmarkDragWarning}</span>}
      </div>
    </div>
  );
}
