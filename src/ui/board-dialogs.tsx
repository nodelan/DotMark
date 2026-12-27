import { useCallback, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent, type RefObject } from 'react';
import { getAiHealth, isAiActionableErrorCode, isAiHealthVerified } from '../core/ai/health';
import {
  clearTrashedBookmarks, removeTrashedBookmarks, trashBrowserBookmark, trashBrowserBookmarkFolder,
} from '../core/bookmark-trash';
import {
  archiveSavedPages, cleanupTrashedPages, createBoardGroup, createProject, getAiSecret, getSettings,
  permanentlyDeleteSavedPages, removeItemNoteAnchor, renameBoardGroup, renameProject, resolveItemNoteConflict,
  restoreTrashedPageToInbox, saveItemNote, trashBoardGroup, trashProject, trashSavedPages,
  updateSavedPage,
} from '../core/db/library';
import type { BoardGroup, Item, Language, Note, Project } from '../core/db/types';
import { youtubeThumbnailUrls } from '../core/lateron/url';
import { stripLockedPrivateBookmarkNodes } from '../core/privacy-lock';
import {
  BoardDirectoryDialog, BoardDirectoryMenu, type DirectoryAction, type DirectoryAnchor, type DirectoryTarget,
} from './board-directory-menu';
import type { BoardMessages } from './board-messages';
import { BoardNoteDrawer } from './board-note';
import type { BoardConfirmation, BoardFeedback, BoardGhostItem, BoardRestoreTarget, BoardView } from './board-types';
import {
  browserFavicon, editableBookmarkFolderOptions, type BrowserBookmarkItem, type useBoardBookmarkDrag,
} from './browser-bookmarks';
import {
  jumpToNoteAnchor, requireRuntimeMessage, toBookmarkTrashInput, updateBrowserBookmark, useAutoDismiss,
  useDialogSubmit, useLiveSubscription, type BoardCategory,
} from './library-hooks';
import { DialogFooter, PopupBookmarkEditDialog, PopupDialog, PopupEditDialog, PopupRestoreDialog } from './popup-panels';
import { Cover, PopupIcon, SourceMark } from './popup-parts';

function openAiSettingsPage() {
  const url = typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function'
    ? chrome.runtime.getURL('options.html#ai')
    : 'options.html#ai';
  if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
    void chrome.tabs.create({ url }).catch(() => {
      void chrome.runtime?.openOptionsPage?.();
    });
    return;
  }
  void chrome.runtime?.openOptionsPage?.();
}

function actionableAiErrorCopy(error: unknown, t: BoardMessages): string | undefined {
  const code = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  if (!isAiActionableErrorCode(code)) return undefined;
  return code === 'AI_QUOTA_EXCEEDED' ? t.aiErrorQuotaExceeded
    : code === 'AI_CONTEXT_TOO_LONG' ? t.aiErrorContextTooLong
    : code === 'AI_AUTH_FAILED' ? t.aiErrorAuthFailed
    : t.aiErrorRateLimited;
}

function confirmationCopy(c: BoardConfirmation, t: BoardMessages, retentionDays = 30) {
  if (c.kind === 'trash') return { title: t.deleteTitle, description: t.deleteDescriptionForDays(retentionDays), action: t.deleteConfirm };
  if (c.kind === 'trash-bookmark') return { title: t.bookmarkDeleteTitle, description: t.bookmarkDeleteDescriptionForDays(retentionDays), action: t.deleteConfirm };
  if (c.kind === 'permanent' || c.kind === 'permanent-bookmark') {
    const one = c.ids.length === 1;
    const bm = c.kind === 'permanent-bookmark';
    return {
      title: bm ? (one ? t.bookmarkPermanentDeleteTitle : t.bookmarksPermanentDeleteTitle) : (one ? t.permanentDeleteTitle : t.pagesPermanentDeleteTitle),
      description: bm ? (one ? t.bookmarkPermanentDeleteDescription : t.bookmarksPermanentDeleteDescription) : (one ? t.permanentDeleteDescription : t.pagesPermanentDeleteDescription),
      action: t.permanentDelete,
    };
  }
  const boards = c.kind === 'clear-trash-boards';
  return {
    title: boards ? t.clearBoardTrashTitle : t.clearBookmarkTrashTitle,
    description: boards ? t.clearBoardTrashDescription : t.clearBookmarkTrashDescription,
    action: t.permanentDelete,
  };
}

function CreateItemDialog({ mode, messages: t, onClose, onCreate }: {
  mode: BoardView; messages: BoardMessages; onClose: () => void; onCreate: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const { busy, problem, run } = useDialogSubmit();
  const boards = mode === 'boards';

  function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim()) void run(() => onCreate(name), t.createFailed, onClose);
  }

  return (
    <PopupDialog id="create-item-modal" title={boards ? t.newBoard : t.newFolder} closeLabel={t.close} busy={busy} onClose={onClose}>
      <form className="popup-dialog-stack" onSubmit={submit}>
        <div className="popup-dialog-field">
          <label htmlFor="create-item-name">{boards ? t.boardName : t.folderName}</label>
          <input id="create-item-name" className="popup-edit-input" value={name} required maxLength={boards ? 28 : 80} autoFocus
            placeholder={boards ? t.boardNamePlaceholder : t.folderNamePlaceholder} disabled={busy}
            onChange={event => setName(event.currentTarget.value)} />
          <p className="board-create-hint">{boards ? t.boardCreateHint : t.folderCreateHint}</p>
        </div>
        {problem && <p className="popup-panel-error" role="alert">{problem}</p>}
        <DialogFooter cancelLabel={t.cancel} submitLabel={busy ? t.saving : boards ? t.createBoard : t.createFolder}
          busy={busy} submitDisabled={!name.trim()} onCancel={onClose} />
      </form>
    </PopupDialog>
  );
}

function CreateGroupDialog({ messages: t, onClose, onCreate }: {
  messages: BoardMessages; onClose: () => void; onCreate: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState('');
  const { busy, problem, setProblem, run } = useDialogSubmit();

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim()) return;
    void run(() => onCreate(name), error => {
      const reason = error instanceof Error ? error.message : '';
      return reason === 'GROUP_NAME_TAKEN' ? t.groupNameTaken : reason === 'INVALID_GROUP_NAME' ? t.invalidGroupName : t.createFailed;
    }, onClose);
  }

  return (
    <PopupDialog id="create-group-modal" title={t.newGroup} closeLabel={t.close} busy={busy} onClose={onClose}>
      <form className="popup-dialog-stack" onSubmit={submit}>
        <div className="popup-dialog-field">
          <label htmlFor="create-group-name">{t.groupName}</label>
          <input id="create-group-name" className="popup-edit-input" value={name} required maxLength={28} autoFocus
            placeholder={t.groupNamePlaceholder} disabled={busy}
            onChange={event => { setName(event.currentTarget.value); setProblem(''); }} />
          <p className="board-create-hint">{t.groupCreateHint}</p>
        </div>
        {problem && <p className="popup-panel-error" role="alert">{problem}</p>}
        <DialogFooter cancelLabel={t.cancel} submitLabel={busy ? t.saving : t.createGroup}
          busy={busy} submitDisabled={!name.trim()} onCancel={onClose} />
      </form>
    </PopupDialog>
  );
}

export function useBoardDirectoryMenu({
  projectId, bookmarkFolder, searchRef, messages: t, onClearMenus, onSelectProject, onClearBookmarkFolder,
  onSelectBookmarkFolder, onToggleBookmarkPrivacy, onToggleProjectPrivacy, onGuardAction, onFeedback,
}: {
  projectId?: string; bookmarkFolder?: string; searchRef: RefObject<HTMLInputElement | null>; messages: BoardMessages;
  onClearMenus: () => void; onSelectProject: (next: BoardCategory) => void;
  onClearBookmarkFolder: () => void; onSelectBookmarkFolder?: (folderId: string) => void;
  onToggleBookmarkPrivacy?: (folderId: string) => void | Promise<void>;
  onToggleProjectPrivacy?: (projectId: string) => void | Promise<void>;
  onGuardAction?: (anchor: DirectoryAnchor, action: DirectoryAction) => boolean;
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

  const closeMenu = (restoreFocus: boolean) => {
    if (restoreFocus) directoryMenu?.trigger.focus({ preventScroll: true });
    setDirectoryMenu(undefined);
  };
  const executeAction = (anchor: DirectoryAnchor, action: DirectoryAction) => {
    if (action === 'toggle-private') {
      const { id: targetId, kind } = anchor.target;
      if (kind === 'project') void onToggleProjectPrivacy?.(targetId);
      else if (kind === 'bookmark') void onToggleBookmarkPrivacy?.(targetId);
      return;
    }
    setDirectoryEdit({ anchor, action });
  };

  const chooseAction = (action: DirectoryAction) => {
    if (!directoryMenu) return;
    const anchor = directoryMenu;
    if (onGuardAction && !onGuardAction(anchor, action)) {
      closeMenu(false);
      return;
    }
    if (action === 'toggle-private') {
      closeMenu(true);
      executeAction(anchor, action);
      return;
    }
    executeAction(anchor, action);
    closeMenu(false);
  };
  const openAction = (trigger: HTMLButtonElement, target: DirectoryTarget, action: DirectoryAction) => {
    onClearMenus();
    const rect = trigger.getBoundingClientRect();
    setDirectoryEdit({ anchor: { target, trigger, x: rect.left, y: rect.bottom }, action });
  };
  const closeDialog = (removed = false) => {
    const trigger = directoryEdit?.anchor.trigger;
    setDirectoryEdit(undefined);
    window.requestAnimationFrame(() => (!removed && trigger?.isConnected ? trigger : searchRef.current)?.focus({ preventScroll: true }));
  };

  async function saveChange(name: string) {
    if (!directoryEdit) return;
    const { anchor: { target }, action } = directoryEdit;
    if (target.kind === 'project') {
      if (action === 'rename') await renameProject(target.id, name);
      else { await trashProject(target.id); if (projectId === target.id) onSelectProject(null); }
    } else if (target.kind === 'group') {
      if (action === 'rename') await renameBoardGroup(target.id, name);
      else await trashBoardGroup(target.id);
    } else if (action === 'create-subfolder') {
      const [parent] = await chrome.bookmarks.get(target.id);
      if (!parent || parent.url !== undefined || parent.unmodifiable) {
        throw new Error('BOOKMARK_FOLDER_UNAVAILABLE');
      }
      const created = await chrome.bookmarks.create({ parentId: target.id, title: name });
      onSelectBookmarkFolder?.(created.id);
      onFeedback({ text: t.folderCreated });
      closeDialog(false);
      return;
    } else {
      const [folder] = await chrome.bookmarks.get(target.id);
      if (!folder || folder.url !== undefined || !folder.parentId || folder.parentId === '0' || folder.folderType || folder.unmodifiable) {
        throw new Error('BOOKMARK_FOLDER_UNAVAILABLE');
      }
      if (action === 'rename') await chrome.bookmarks.update(target.id, { title: name });
      else { await trashBrowserBookmarkFolder(target.id); if (bookmarkFolder === target.id) onClearBookmarkFolder(); }
    }
    const doneText = target.kind === 'project' ? t.updated
      : target.kind === 'group' ? (action === 'rename' ? t.groupUpdated : t.groupDeleted) : t.folderUpdated;
    onFeedback({ text: doneText });
    closeDialog(action === 'delete');
  }

  const closeAll = useCallback(() => {
    setDirectoryMenu(undefined);
    setDirectoryEdit(undefined);
  }, []);

  return { directoryMenu, directoryEdit, showMenu, closeMenu, closeAll, chooseAction, executeAction, openAction, closeDialog, saveChange };
}

export function BoardDialogs({
  view, locale, messages: t, busy, projects, boardGroups, privateProjectIds, privateBookmarkFolderIds, privacyLocked = false,
  visibleTrashedItemIds, visibleTrashedBookmarkIds, trashRetentionDays = 30, currentProjectId, bookmarkBarId, bookmarkRoots, feedback, directory, creating, creatingGroup,
  editingItem, editingBookmark, confirmation, restoreTarget, noteItem, note, aiNoteEnabled, run,
  onSetFeedback, onRestoreItems, onRestoreArchived, onRestoreBookmarks, onCloseCreate, onCloseCreateGroup,
  onSelectBookmarkFolder, onSelectProject, onCloseEditItem, onCloseEditBookmark,
  onCloseConfirmation, onAfterTrashItems, onAfterPurge, onCloseRestoreTarget, onCloseNote, onOpenUrl,
}: {
  view: BoardView; locale: Language; messages: BoardMessages; busy: boolean; projects: Project[]; boardGroups: BoardGroup[];
  privateProjectIds?: ReadonlySet<string>; privateBookmarkFolderIds?: ReadonlySet<string>; privacyLocked?: boolean;
  visibleTrashedItemIds?: readonly string[]; visibleTrashedBookmarkIds?: readonly string[];
  trashRetentionDays?: number;
  currentProjectId?: string; bookmarkBarId?: string; bookmarkRoots?: chrome.bookmarks.BookmarkTreeNode[]; feedback?: BoardFeedback;
  directory: ReturnType<typeof useBoardDirectoryMenu>; creating: boolean; creatingGroup: boolean; editingItem?: Item;
  editingBookmark?: BrowserBookmarkItem; confirmation?: BoardConfirmation; restoreTarget?: BoardRestoreTarget;
  noteItem?: Item; note?: Note; aiNoteEnabled?: boolean; run: (work: () => Promise<unknown>, success?: string) => Promise<boolean>;
  onSetFeedback: (feedback: BoardFeedback | undefined) => void; onRestoreItems: (ids: string[]) => Promise<void>;
  onRestoreArchived: (ids: string[]) => Promise<void>; onRestoreBookmarks: (ids: string[]) => Promise<void>;
  onCloseCreate: () => void; onCloseCreateGroup: () => void; onSelectBookmarkFolder: (id: string) => void; onSelectProject: (next: BoardCategory) => void;
  onCloseEditItem: () => void; onCloseEditBookmark: () => void; onCloseConfirmation: () => void;
  onAfterTrashItems: () => void; onAfterPurge: () => void; onCloseRestoreTarget: () => void;
  onCloseNote: () => void; onOpenUrl: (url: string) => void;
}) {
  useAutoDismiss(feedback, () => onSetFeedback(undefined));
  const [aiErrorAlert, setAiErrorAlert] = useState<string>();
  useAutoDismiss(aiErrorAlert, () => setAiErrorAlert(undefined), 8000);
  const [resolvedAiFeatures, setResolvedAiFeatures] = useState({ noteGen: false, summary: false });
  useLiveSubscription(async () => {
    const [settings, secret, aiHealth] = await Promise.all([getSettings(), getAiSecret(), getAiHealth()]);
    const ready = isAiHealthVerified(secret, aiHealth);
    return {
      noteGen: Boolean(ready && settings.aiFeatures.noteGen),
      summary: Boolean(ready && settings.aiFeatures.summary),
    };
  }, [], {
    enabled: Boolean(editingItem || (aiNoteEnabled === undefined && noteItem)),
    onNext: next => setResolvedAiFeatures(prev => (prev.noteGen === next.noteGen && prev.summary === next.summary ? prev : next)),
  });
  const effectiveAiNoteEnabled = aiNoteEnabled ?? resolvedAiFeatures.noteGen;

  async function confirmRemoval(target: BoardConfirmation) {
    if (target.kind === 'trash') {
      if (!await run(() => trashSavedPages(target.ids))) return;
      onCloseConfirmation();
      onAfterTrashItems();
      onSetFeedback({ text: t.removed, restoreIds: target.ids });
      return;
    }
    if (target.kind === 'trash-bookmark') {
      let trashedId: string | undefined;
      if (!await run(async () => { trashedId = (await trashBrowserBookmark(toBookmarkTrashInput(target.bookmark)))?.id; })) return;
      onCloseConfirmation();
      onSetFeedback({ text: t.bookmarkRemoved, restoreBookmarkId: trashedId });
      return;
    }
    const work = target.kind === 'permanent' ? () => permanentlyDeleteSavedPages(target.ids)
      : target.kind === 'permanent-bookmark' ? () => removeTrashedBookmarks(target.ids)
      : target.kind === 'clear-trash-boards'
        ? () => (privacyLocked && visibleTrashedItemIds ? permanentlyDeleteSavedPages([...visibleTrashedItemIds]) : cleanupTrashedPages(0))
        : () => (privacyLocked && visibleTrashedBookmarkIds ? removeTrashedBookmarks([...visibleTrashedBookmarkIds]) : clearTrashedBookmarks());
    const success = target.kind === 'permanent' || target.kind === 'permanent-bookmark' ? t.updated : t.trashCleared;
    if (!await run(work, success)) return;
    onCloseConfirmation();
    onAfterPurge();
  }

  const confirmCopy = confirmation && confirmationCopy(confirmation, t, trashRetentionDays);
  const undoAction = feedback?.restoreIds ? () => void onRestoreItems(feedback.restoreIds!)
    : feedback?.unarchiveIds ? () => void onRestoreArchived(feedback.unarchiveIds!)
    : feedback?.restoreBookmarkId ? () => void onRestoreBookmarks([feedback.restoreBookmarkId!]) : undefined;

  const editProjects = privacyLocked && privateProjectIds?.size
    ? projects.filter(project => !privateProjectIds.has(project.id))
    : projects;
  const editBoardGroups = privacyLocked && privateProjectIds?.size
    ? boardGroups.filter(group => !privateProjectIds.has(group.projectId))
    : boardGroups;
  const safeBookmarkRoots = privacyLocked && privateBookmarkFolderIds?.size
    ? stripLockedPrivateBookmarkNodes(bookmarkRoots ?? [], privateBookmarkFolderIds, true)
    : (bookmarkRoots ?? []);

  return <>
    {feedback && !aiErrorAlert && (
      <div className="board-feedback liquid-glass-panel" data-error={feedback.error || undefined} inert={Boolean(noteItem)}>
        <span role="status">{feedback.text}</span>
        {undoAction && <button type="button" onClick={undoAction}>{t.undo}</button>}
        <button type="button" aria-label={t.close} title={t.close} onClick={() => onSetFeedback(undefined)}><PopupIcon name="close" /></button>
      </div>
    )}
    {aiErrorAlert && (
      <div className="board-feedback liquid-glass-panel" data-error="true" data-testid="board-ai-error-alert">
        <span role="alert">{aiErrorAlert}</span>
        <button type="button" data-testid="ai-error-check-api-btn" onClick={openAiSettingsPage}>{t.aiCheckApi}</button>
        <button type="button" aria-label={t.close} title={t.close} onClick={() => setAiErrorAlert(undefined)}><PopupIcon name="close" /></button>
      </div>
    )}
    {directory.directoryMenu && <BoardDirectoryMenu anchor={directory.directoryMenu} messages={t} onClose={directory.closeMenu} onChoose={directory.chooseAction} />}
    {directory.directoryEdit && <BoardDirectoryDialog target={directory.directoryEdit.anchor.target} action={directory.directoryEdit.action} messages={t} onSave={directory.saveChange} onClose={() => directory.closeDialog()} />}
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
    {creatingGroup && currentProjectId && <CreateGroupDialog messages={t} onClose={onCloseCreateGroup} onCreate={async name => {
      await createBoardGroup(currentProjectId, name);
      onSetFeedback({ text: t.groupCreated });
    }} />}
    {editingItem && <PopupEditDialog key={editingItem.id} item={editingItem} projects={editProjects} groups={editBoardGroups} locale={locale}
      coverCandidates={youtubeThumbnailUrls(editingItem.url)} onClose={onCloseEditItem}
      aiSummaryEnabled={resolvedAiFeatures.summary && !(editingItem.projectId && privateProjectIds?.has(editingItem.projectId))}
      onGenerateSummary={async () => {
        try {
          const data = await requireRuntimeMessage<{ summary: string }>({
            type: 'DOTMARK_AI_SUMMARIZE_ITEM', itemId: editingItem.id, url: editingItem.url, apply: false,
          });
          setAiErrorAlert(undefined);
          return data.summary;
        } catch (error) {
          const actionable = actionableAiErrorCopy(error, t);
          if (actionable) setAiErrorAlert(actionable);
          throw error;
        }
      }}
      onSave={async values => { await updateSavedPage(editingItem.id, values); onSetFeedback({ text: t.updated }); }} />}
    {editingBookmark && <PopupBookmarkEditDialog key={editingBookmark.id} bookmark={editingBookmark}
      folders={editableBookmarkFolderOptions(safeBookmarkRoots)} locale={locale} onClose={onCloseEditBookmark}
      onSave={async values => { await updateBrowserBookmark(editingBookmark, values); onSetFeedback({ text: t.bookmarkUpdated }); }} />}
    {confirmation && confirmCopy && (
      <PopupDialog id="board-confirm-dialog" title={confirmCopy.title} closeLabel={t.close} busy={busy} onClose={onCloseConfirmation}>
        <div className="popup-dialog-field">
          <p>{confirmCopy.description}</p>
          {confirmation.title && <p className="popup-delete-target">{confirmation.title}</p>}
        </div>
        <DialogFooter cancelLabel={t.cancel} submitLabel={confirmCopy.action} variant="danger" busy={busy}
          onCancel={onCloseConfirmation} onConfirm={() => void confirmRemoval(confirmation)} />
      </PopupDialog>
    )}
    {restoreTarget && <PopupRestoreDialog key={restoreTarget.item.id} item={restoreTarget.item} locale={locale}
      source={restoreTarget.source} onClose={onCloseRestoreTarget} onConfirm={async () => {
        if (restoreTarget.source === 'trash') await restoreTrashedPageToInbox(restoreTarget.item.id);
        else await archiveSavedPages([restoreTarget.item.id], false);
        onSetFeedback({ text: t.restored });
      }} />}
    {noteItem && <BoardNoteDrawer key={noteItem.id} item={noteItem} note={note} messages={t} onClose={onCloseNote} onOpen={onOpenUrl}
      aiNoteEnabled={effectiveAiNoteEnabled && !(noteItem.projectId && privateProjectIds?.has(noteItem.projectId))}
      onSave={(handwrittenMd, displayMode) => saveItemNote(noteItem.id, { handwrittenMd, displayMode })}
      onResolveConflict={(handwrittenMd, displayMode) => resolveItemNoteConflict(noteItem.id, { handwrittenMd, displayMode })}
      onJumpAnchor={anchor => jumpToNoteAnchor(anchor, { itemId: noteItem.id, url: noteItem.url, fallbackOpen: onOpenUrl })}
      onRemoveAnchor={blockId => removeItemNoteAnchor(noteItem.id, blockId)}
      onGenerateAiNote={async () => {
        try {
          const data = await requireRuntimeMessage<{ item: Item; note: Note; generatedMd?: string; verifiedCount: number; droppedCount: number }>({
            type: 'DOTMARK_AI_GENERATE_NOTE', itemId: noteItem.id, url: noteItem.url,
          });
          setAiErrorAlert(undefined);
          return {
            verifiedCount: data.verifiedCount, droppedCount: data.droppedCount,
            generatedMd: data.generatedMd, note: data.note,
          };
        } catch (error) {
          const actionable = actionableAiErrorCopy(error, t);
          if (actionable) setAiErrorAlert(actionable);
          throw error;
        }
      }} />}
  </>;
}

export function useBoardDragGhost() {
  const [compact, setCompact] = useState(false);
  const [visible, setVisible] = useState(false);
  const ghostRef = useRef<HTMLDivElement>(null);
  const pointerRef = useRef({ x: -9999, y: -9999 });
  return {
    compact, visible, setCompact, setVisible, ghostRef, pointerRef,
    recordPointer: (x: number, y: number) => { pointerRef.current = { x, y }; },
    onDragMove: (frame: { x: number; y: number; inSidebar: boolean }) => {
      pointerRef.current = { x: frame.x, y: frame.y };
      if (ghostRef.current) ghostRef.current.style.transform = `translate3d(${frame.x}px, ${frame.y}px, 0)`;
      setVisible(true);
      setCompact(current => (current === frame.inSidebar ? current : frame.inSidebar));
    },
  };
}

export function BoardDragGhost({
  controller, draggedItem, dragCount, draggedBookmark, draggedProject, projectPointer, bookmarkPointer, messages: t,
}: {
  controller: ReturnType<typeof useBoardDragGhost>; draggedItem?: Item; dragCount: number;
  draggedBookmark?: NonNullable<ReturnType<typeof useBoardBookmarkDrag>>['dragged']; draggedProject?: Project;
  projectPointer?: RefObject<{ pointerId: number; x: number; y: number } | undefined>;
  bookmarkPointer?: RefObject<{ pointerId: number; x: number; y: number } | undefined>;
  messages: BoardMessages;
}) {
  const { compact, visible, setCompact, setVisible, ghostRef, pointerRef } = controller;
  const ghost: BoardGhostItem | undefined = draggedItem
    ? { kind: 'card', title: draggedItem.title, url: draggedItem.url, coverUrl: draggedItem.coverUrl, coverEdited: draggedItem.coverEdited, faviconUrl: draggedItem.faviconUrl, count: dragCount }
    : draggedBookmark
      ? { kind: 'bookmark', title: draggedBookmark.title, url: 'url' in draggedBookmark ? draggedBookmark.url : undefined, faviconUrl: 'url' in draggedBookmark ? browserFavicon(draggedBookmark.url) : undefined, count: 1 }
      : draggedProject ? { kind: 'project', title: draggedProject.name, count: 1 } : undefined;
  const ghostKind = ghost?.kind;
  const directoryPointer = ghostKind === 'project' ? projectPointer : bookmarkPointer;

  useLayoutEffect(() => {
    if (!ghostKind) { setCompact(false); setVisible(false); return; }
    const position = ghostKind === 'card' ? pointerRef.current : directoryPointer?.current;
    if (ghostRef.current && position) {
      ghostRef.current.style.transform = `translate3d(${position.x}px, ${position.y}px, 0)`;
      setVisible(true);
    }
    if (ghostKind === 'card') return;
    const onPointerMove = (event: PointerEvent) => {
      if (event.pointerId === directoryPointer?.current?.pointerId && ghostRef.current) {
        ghostRef.current.style.transform = `translate3d(${event.clientX}px, ${event.clientY}px, 0)`;
      }
    };
    window.addEventListener('pointermove', onPointerMove);
    return () => window.removeEventListener('pointermove', onPointerMove);
  }, [directoryPointer, ghostKind, ghostRef, pointerRef, setCompact, setVisible]);

  if (!ghost) return null;
  return (
    <div ref={ghostRef} className="board-drag-ghost-stack" data-kind={ghost.kind}
      data-compact={(ghost.kind === 'project' || compact) || undefined}
      data-stacked={ghost.count > 1 || undefined} data-visible={visible || undefined} aria-hidden="true">
      {ghost.count >= 3 && <div className="board-drag-ghost-layer board-drag-ghost-layer-2 liquid-glass-panel" />}
      {ghost.count >= 2 && <div className="board-drag-ghost-layer board-drag-ghost-layer-1 liquid-glass-panel" />}
      <div className="board-drag-ghost-card liquid-glass-panel">
        {ghost.kind === 'card' && !compact && (
          <div className="board-drag-ghost-cover">
            <Cover url={ghost.url} coverUrl={ghost.coverUrl} coverEdited={ghost.coverEdited} faviconUrl={ghost.faviconUrl} variant="card" />
          </div>
        )}
        <div className="board-drag-ghost-body">
          <span className="board-drag-ghost-icon">
            {ghost.kind !== 'project' && ghost.url ? <SourceMark url={ghost.url} faviconUrl={ghost.faviconUrl} /> : <PopupIcon name="folder" />}
          </span>
          <span className="board-drag-ghost-title">{ghost.title}</span>
          {ghost.count > 1 && <span className="board-drag-ghost-count">{t.draggingCount(ghost.count)}</span>}
        </div>
        {ghost.kind === 'bookmark' && <span className="bookmark-drag-warning">{t.bookmarkDragWarning}</span>}
      </div>
    </div>
  );
}
