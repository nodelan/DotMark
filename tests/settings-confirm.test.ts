import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { SettingsConfirmModal, type SettingsConfirmModalProps } from '../src/ui/settings-confirm-modal';
import {
  DOWNLOAD_REVOKE_DELAY_MS,
  dateStamp,
  downloadBlob,
  previewBookmarkHtmlFile,
  previewDotMarkJsonFile,
} from '../src/ui/settings-transfer-helpers';

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([
    db.settings.clear(),
    db.items.clear(),
    db.projects.clear(),
    db.notes.clear(),
    db.localHandles.clear(),
  ]);
});

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window };
}

describe('settings transfer helpers', () => {
  it('formats dateStamp as YYYY-MM-DD', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-08T15:45:00.000Z'));
    expect(dateStamp()).toBe('2026-12-08');
  });

  it('downloads via <a download>, removes the anchor, and revokes the blob URL after 60s', () => {
    vi.useFakeTimers();
    const { document, window } = setupDom();
    const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:dotmark-backup');
    const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    let clickedHref = '';
    let clickedDownload = '';
    let clickedDisplay = '';
    let wasInBodyDuringClick = false;
    const clickSpy = vi.spyOn(window.HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clickedHref = this.href;
      clickedDownload = this.download;
      clickedDisplay = this.style.display;
      wasInBodyDuringClick = document.body.contains(this);
    });

    const blob = new Blob(['{"ok":true}'], { type: 'application/json' });
    downloadBlob(blob, 'dotmark-backup.json');

    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledWith(blob);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(clickedHref).toBe('blob:dotmark-backup');
    expect(clickedDownload).toBe('dotmark-backup.json');
    expect(clickedDisplay).toBe('none');
    expect(wasInBodyDuringClick).toBe(true);
    expect(document.body.querySelectorAll('a')).toHaveLength(0);

    vi.advanceTimersByTime(1000);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(DOWNLOAD_REVOKE_DELAY_MS - 1001);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(revokeObjectURL).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:dotmark-backup');
  });

  it('previews bookmark HTML counts in memory without writing to localHandles and propagates INVALID_HTML', async () => {
    const html = `
      <!DOCTYPE NETSCAPE-Bookmark-file-1>
      <DL><p>
        <DT><H3 PERSONAL_TOOLBAR_FOLDER="true">Bookmarks Bar</H3>
        <DL><p>
          <DT><A HREF="https://example.org/top">Top Level</A>
          <DT><H3>Work</H3>
          <DL><p>
            <DT><A HREF="https://example.org/work-1">Work 1</A>
            <DT><H3>Specs</H3>
            <DL><p>
              <DT><A HREF="https://example.org/spec-1">Spec 1</A>
            </DL><p>
          </DL><p>
          <DT><H3>work</H3>
          <DL><p>
            <DT><A HREF="https://example.org/work-2">Work 2 (same folder case-insensitive)</A>
          </DL><p>
        </DL><p>
        <DT><H3>Other Bookmarks</H3>
        <DL><p>
          <DT><H3>Work</H3>
          <DL><p>
            <DT><A HREF="https://example.org/other-work">Other Work</A>
          </DL><p>
        </DL><p>
      </DL><p>
    `;

    const preview = previewBookmarkHtmlFile(html);
    expect(preview).toEqual({
      bookmarkCount: 5,
      folderCount: 3, // bookmarks-bar/work, bookmarks-bar/work/specs, other/work
    });
    expect(await db.localHandles.count()).toBe(0);

    expect(() => previewBookmarkHtmlFile('not a bookmark file at all')).toThrow('INVALID_HTML');
    expect(await db.localHandles.count()).toBe(0);
  });

  it('previews .dotmark.json counts in memory without writing to IndexedDB and propagates validation errors', async () => {
    const withPrefs = JSON.stringify({
      format: 'dotmark-export',
      version: 2,
      exportedAt: '2026-12-08T00:00:00.000Z',
      projects: [
        { id: 'p1', name: 'Research' },
        { id: 'p2', name: 'Reading' },
      ],
      items: [
        { id: 'i1', url: 'https://example.org/1', title: 'One', projectId: 'p1' },
        { id: 'i2', url: 'https://example.org/2', title: 'Two', projectId: 'p2' },
        { id: 'i3', url: 'https://example.org/3', title: 'Three', projectId: null },
      ],
      notes: [
        { id: 'n1', itemId: 'i1', handwrittenMd: 'Note content', displayMode: 'text' },
      ],
      settings: { language: 'en', theme: 'dark', defaultSort: 'time' },
    });

    expect(previewDotMarkJsonFile(withPrefs)).toEqual({
      projectCount: 2,
      itemCount: 3,
      noteCount: 1,
      hasPreferences: true,
    });

    const withoutPrefs = JSON.stringify({
      format: 'dotmark-export',
      version: 1,
      exportedAt: '2026-12-08T00:00:00.000Z',
      projects: [{ id: 'p1', name: 'Legacy' }],
      items: [{ id: 'i1', url: 'https://example.org/legacy', title: 'Legacy' }],
    });

    expect(previewDotMarkJsonFile(withoutPrefs)).toEqual({
      projectCount: 1,
      itemCount: 1,
      noteCount: 0,
      hasPreferences: false,
    });

    expect(await db.projects.count()).toBe(0);
    expect(await db.items.count()).toBe(0);
    expect(await db.notes.count()).toBe(0);
    expect(await db.settings.count()).toBe(0);

    expect(() => previewDotMarkJsonFile('{broken')).toThrow('INVALID_JSON');
    expect(() => previewDotMarkJsonFile(JSON.stringify({ format: 'wrong', version: 2, projects: [], items: [] })))
      .toThrow('INVALID_FORMAT');
    expect(() => previewDotMarkJsonFile(JSON.stringify({ format: 'dotmark-export', version: 99, projects: [], items: [] })))
      .toThrow('UNSUPPORTED_VERSION');

    expect(await db.projects.count()).toBe(0);
    expect(await db.items.count()).toBe(0);
    expect(await db.notes.count()).toBe(0);
  });
});

describe('SettingsConfirmModal', () => {
  function baseProps(overrides: Partial<SettingsConfirmModalProps> = {}): SettingsConfirmModalProps {
    return {
      open: true,
      title: 'Confirm import',
      description: 'Review the file summary before importing.',
      details: ['3 pages', '2 projects', '1 note'],
      confirmLabel: 'Import now',
      cancelLabel: 'Cancel',
      closeLabel: 'Close',
      busy: false,
      onConfirm: vi.fn(),
      onCancel: vi.fn(),
      ...overrides,
    };
  }

  it('renders null when closed', async () => {
    const { document } = setupDom();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsConfirmModal, baseProps({ open: false }))));
      expect(document.getElementById('root')?.innerHTML).toBe('');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('renders accessible dialog content, details list, and circular X icon close button', async () => {
    const { document } = setupDom();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsConfirmModal, baseProps())));

      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      expect(dialog.getAttribute('aria-modal')).toBe('true');

      const titleId = dialog.getAttribute('aria-labelledby');
      const descId = dialog.getAttribute('aria-describedby');
      expect(titleId).toBeTruthy();
      expect(descId).toBeTruthy();
      expect(document.getElementById(titleId!)?.textContent).toBe('Confirm import');
      expect(document.getElementById(descId!)?.textContent).toBe('Review the file summary before importing.');

      const closeBtn = dialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      expect(closeBtn).not.toBeNull();
      expect(closeBtn.getAttribute('aria-label')).toBe('Close');
      expect(closeBtn.getAttribute('title')).toBe('Close');
      expect(closeBtn.querySelector('.material-symbols-outlined')?.textContent).toBe('close');
      expect(closeBtn.textContent).not.toContain('Close');

      const detailItems = [...dialog.querySelectorAll('.settings-inset .settings-confirm-details li')].map(el => el.textContent);
      expect(detailItems).toEqual(['3 pages', '2 projects', '1 note']);

      // Re-render without details -> inset block should not render.
      await act(async () => root.render(createElement(SettingsConfirmModal, baseProps({ details: [] }))));
      expect(document.querySelector('.settings-confirm-details')).toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('fires onConfirm on confirm click and onCancel on cancel button, X button, backdrop click, and Escape key', async () => {
    const { document, window } = setupDom();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsConfirmModal, baseProps({ onConfirm, onCancel }))));

      const backdrop = document.querySelector<HTMLDivElement>('.settings-modal-backdrop')!;
      const dialog = document.querySelector<HTMLDivElement>('.settings-modal')!;
      const closeBtn = dialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      const footerButtons = [...dialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')];
      const cancelBtn = footerButtons[0]!;
      const confirmBtn = footerButtons[1]!;

      await act(async () => confirmBtn.click());
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(onCancel).not.toHaveBeenCalled();

      await act(async () => cancelBtn.click());
      expect(onCancel).toHaveBeenCalledTimes(1);

      await act(async () => closeBtn.click());
      expect(onCancel).toHaveBeenCalledTimes(2);

      // Clicking inside dialog must not cancel.
      await act(async () => dialog.click());
      expect(onCancel).toHaveBeenCalledTimes(2);

      // Clicking backdrop directly cancels.
      await act(async () => backdrop.click());
      expect(onCancel).toHaveBeenCalledTimes(3);

      // Pressing Escape cancels.
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });
      expect(onCancel).toHaveBeenCalledTimes(4);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('blocks dismiss and confirm actions while busy', async () => {
    const { document, window } = setupDom();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(SettingsConfirmModal, baseProps({ busy: true, onConfirm, onCancel }))));

      const backdrop = document.querySelector<HTMLDivElement>('.settings-modal-backdrop')!;
      const dialog = document.querySelector<HTMLDivElement>('.settings-modal')!;
      const closeBtn = dialog.querySelector<HTMLButtonElement>('button.settings-icon-button')!;
      const footerButtons = [...dialog.querySelectorAll<HTMLButtonElement>('.settings-modal-footer button')];
      const cancelBtn = footerButtons[0]!;
      const confirmBtn = footerButtons[1]!;

      expect(closeBtn.disabled).toBe(true);
      expect(cancelBtn.disabled).toBe(true);
      expect(confirmBtn.disabled).toBe(true);

      await act(async () => {
        confirmBtn.click();
        cancelBtn.click();
        closeBtn.click();
        backdrop.click();
        window.dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' }));
      });

      expect(onConfirm).not.toHaveBeenCalled();
      expect(onCancel).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
