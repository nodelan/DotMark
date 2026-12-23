import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { BoardMessages } from './board-messages';
import { handleRovingMenuKey } from './board-types';
import { useDialogSubmit, useOutsidePointerDismiss } from './library-hooks';
import { DialogFooter, PopupDialog } from './popup-panels';
import { LockIcon, PopupIcon } from './popup-parts';

export type DirectoryTarget = { kind: 'project' | 'bookmark' | 'group'; id: string; title: string; isPrivate?: boolean };
export type DirectoryAnchor = { target: DirectoryTarget; trigger: HTMLButtonElement; x: number; y: number };
export type DirectoryAction = 'rename' | 'delete' | 'toggle-private';

export function BoardDirectoryMenu({ anchor, messages: t, onClose, onChoose }: {
  anchor: DirectoryAnchor; messages: BoardMessages; onClose: (restoreFocus: boolean) => void; onChoose: (action: DirectoryAction) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    element.style.left = `${Math.max(8, Math.min(anchor.x, window.innerWidth - width - 8))}px`;
    element.style.top = `${Math.max(8, Math.min(anchor.y, window.innerHeight - height - 8))}px`;
    element.querySelector('button')?.focus({ preventScroll: true });
  }, [anchor]);

  useOutsidePointerDismiss(true, [menu], () => onClose(false), { capture: true, onViewportChange: () => onClose(true) });

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }
    handleRovingMenuKey(event, 'button', true);
  }

  return (
    <div ref={menu} className="board-menu board-directory-menu liquid-glass-panel" role="menu"
      aria-label={anchor.target.title} onKeyDown={keys} onContextMenu={event => event.preventDefault()}>
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => onChoose('rename')}><PopupIcon name="edit" />{t.renameAction}</button>
      {anchor.target.kind === 'bookmark' && (
        <button type="button" role="menuitem" tabIndex={-1} data-testid="directory-menu-privacy" onClick={() => onChoose('toggle-private')}>
          <LockIcon />
          {anchor.target.isPrivate ? t.unsetPrivateFolder : t.setPrivateFolder}
        </button>
      )}
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => onChoose('delete')}><PopupIcon name="delete" />{t.deleteAction}</button>
    </div>
  );
}

export function BoardDirectoryDialog({ target, action, messages: t, onSave, onClose }: {
  target: DirectoryTarget; action: DirectoryAction; messages: BoardMessages; onSave: (name: string) => Promise<void>; onClose: () => void;
}) {
  const [name, setName] = useState(target.title);
  const { busy, problem, setProblem, run } = useDialogSubmit();
  const input = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const isRename = action === 'rename';
  const isProject = target.kind === 'project';
  const isGroup = target.kind === 'group';

  useEffect(() => { if (input.current) { input.current.focus(); input.current.select(); } else cancel.current?.focus(); }, []);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isRename && !name.trim()) return;
    void run(() => onSave(name.trim()), error => {
      const reason = error instanceof Error ? error.message : '';
      if (reason === 'PROJECT_NAME_TAKEN') return t.projectNameTaken;
      if (reason === 'INVALID_PROJECT_NAME') return t.invalidProjectName;
      if (reason === 'GROUP_NAME_TAKEN') return t.groupNameTaken;
      if (reason === 'INVALID_GROUP_NAME') return t.invalidGroupName;
      return t.directoryUpdateFailed;
    });
  }

  const title = isRename
    ? (isProject ? t.renameBoard : isGroup ? t.renameGroup : t.renameFolder)
    : (isProject ? t.deleteBoard : isGroup ? t.deleteGroup : t.deleteFolder);
  const label = isProject ? t.boardName : isGroup ? t.groupName : t.folderName;
  const deleteDescription = isProject ? t.deleteBoardDescription : isGroup ? t.deleteGroupDescription : t.deleteFolderDescription;
  return (
    <PopupDialog id="board-directory-dialog" title={title} closeLabel={t.close} busy={busy} onClose={onClose}>
      <form className="popup-dialog-stack" onSubmit={submit}>
        <div className="popup-dialog-field">
          {isRename ? <>
            <label htmlFor="board-directory-name">{label}</label>
            <input id="board-directory-name" ref={input} className="popup-edit-input" value={name} required
              maxLength={isProject || isGroup ? 28 : undefined} disabled={busy}
              onChange={event => { setName(event.currentTarget.value); setProblem(''); }} />
          </> : <>
            <p>{deleteDescription}</p>
            <p className="popup-delete-target">{target.title}</p>
          </>}
        </div>
        {problem && <p className="popup-panel-error" role="alert">{problem}</p>}
        <DialogFooter cancelRef={cancel} cancelLabel={t.cancel} submitLabel={isRename ? t.saveChanges : t.deleteAction}
          variant={isRename ? 'primary' : 'danger'} busy={busy} submitDisabled={isRename && !name.trim()} onCancel={onClose} />
      </form>
    </PopupDialog>
  );
}
