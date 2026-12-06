import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { BoardMessages } from './board-messages';
import { PopupDialog } from './popup-panels';
import { PopupIcon } from './popup-parts';

export type DirectoryTarget = { kind: 'project' | 'bookmark'; id: string; title: string };
export type DirectoryAnchor = { target: DirectoryTarget; trigger: HTMLButtonElement; x: number; y: number };
export type DirectoryAction = 'rename' | 'delete';

export function BoardDirectoryMenu({ anchor, messages: t, onClose, onChoose }: {
  anchor: DirectoryAnchor;
  messages: BoardMessages;
  onClose: (restoreFocus: boolean) => void;
  onChoose: (action: DirectoryAction) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const { width, height } = element.getBoundingClientRect();
    const inset = 8;
    element.style.left = `${Math.max(inset, Math.min(anchor.x, window.innerWidth - width - inset))}px`;
    element.style.top = `${Math.max(inset, Math.min(anchor.y, window.innerHeight - height - inset))}px`;
    element.querySelector('button')?.focus({ preventScroll: true });
  }, [anchor]);

  useEffect(() => {
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) onClose(false);
    }
    const viewportChanged = () => onClose(true);
    window.addEventListener('pointerdown', outside, true);
    window.addEventListener('scroll', viewportChanged, true);
    window.addEventListener('resize', viewportChanged);
    return () => {
      window.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('scroll', viewportChanged, true);
      window.removeEventListener('resize', viewportChanged);
    };
  }, [onClose]);

  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      if (event.key === 'Escape') event.preventDefault();
      event.stopPropagation();
      onClose(true);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const rows = Array.from(event.currentTarget.querySelectorAll('button'));
    const index = rows.findIndex(button => button === document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : (index + rows.length + (event.key === 'ArrowDown' ? 1 : -1)) % rows.length;
    rows[next]?.focus();
  }

  return <div ref={menu} className="board-menu board-directory-menu liquid-glass-panel" role="menu"
    aria-label={anchor.target.title} onKeyDown={keys} onContextMenu={event => event.preventDefault()}>
    <button type="button" role="menuitem" tabIndex={-1} onClick={() => onChoose('rename')}>
      <PopupIcon name="edit" />{t.renameAction}
    </button>
    <button type="button" role="menuitem" tabIndex={-1} onClick={() => onChoose('delete')}>
      <PopupIcon name="delete" />{t.deleteAction}
    </button>
  </div>;
}

export function BoardDirectoryDialog({ target, action, messages: t, onSave, onClose }: {
  target: DirectoryTarget;
  action: DirectoryAction;
  messages: BoardMessages;
  onSave: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState(target.title);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const isRename = action === 'rename';
  const isProject = target.kind === 'project';

  useEffect(() => {
    if (input.current) {
      input.current.focus();
      input.current.select();
    } else {
      cancel.current?.focus();
    }
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || (isRename && !name.trim())) return;
    setBusy(true);
    setFailure('');
    try {
      await onSave(name.trim());
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      setFailure(reason === 'PROJECT_NAME_TAKEN' ? t.projectNameTaken
        : reason === 'INVALID_PROJECT_NAME' ? t.invalidProjectName : t.directoryUpdateFailed);
    } finally {
      setBusy(false);
    }
  }

  return <PopupDialog id="board-directory-dialog" title={isRename
    ? (isProject ? t.renameBoard : t.renameFolder) : (isProject ? t.deleteBoard : t.deleteFolder)}
    closeLabel={t.close} busy={busy} onClose={onClose}>
    <form className="popup-dialog-stack" onSubmit={event => void submit(event)}>
      <div className="popup-dialog-field">
        {isRename ? <>
          <label htmlFor="board-directory-name">{isProject ? t.boardName : t.folderName}</label>
          <input id="board-directory-name" ref={input} className="popup-edit-input" value={name} required disabled={busy}
            onChange={event => { setName(event.currentTarget.value); setFailure(''); }} />
        </> : <>
          <p>{isProject ? t.deleteBoardDescription : t.deleteFolderDescription}</p>
          <p className="popup-delete-target">{target.title}</p>
        </>}
      </div>
      {failure && <p className="popup-panel-error" role="alert">{failure}</p>}
      <div className="popup-panel-actions">
        <button type="button" ref={cancel} className="popup-panel-button popup-panel-secondary" disabled={busy} onClick={onClose}>{t.cancel}</button>
        <button type="submit" className={`popup-panel-button ${isRename ? 'popup-panel-primary' : 'popup-panel-danger'}`}
          disabled={busy || (isRename && !name.trim())}>{isRename ? t.saveChanges : t.deleteAction}</button>
      </div>
    </form>
  </PopupDialog>;
}
