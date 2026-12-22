import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { changeSettings } from '../src/core/db/library';
import type { Note, NoteAnchor } from '../src/core/db/types';
import { startPointerDragSession } from '../src/ui/board-drag';
import {
  jumpToNoteAnchor, requireRuntimeMessage, sendRuntimeMessage, useBusyTask, useDialogSubmit,
  useEscapeToClose, useOutsidePointerDismiss, useProgressiveCount, useReturnFocus, useSettingsDocumentSync,
} from '../src/ui/library-hooks';
import { useNoteDraftState } from '../src/ui/note-conflict-banner';

function setupDom() {
  const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', document);
  vi.stubGlobal('Element', window.Element);
  vi.stubGlobal('HTMLElement', window.HTMLElement);
  vi.stubGlobal('Node', window.Node);
  vi.stubGlobal('navigator', { language: 'en', platform: 'MacIntel' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return { document, window, container: document.getElementById('root')! };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all([db.settings.clear(), db.items.clear(), db.notes.clear(), db.projects.clear()]);
});

describe('Stage 2 shared UI hooks & helpers', () => {
  it('useOutsidePointerDismiss handles selector mode, ref mode, and viewport changes', async () => {
    const { document, window, container } = setupDom();
    const onClose = vi.fn();
    const onViewport = vi.fn();
    const root = createRoot(container);

    function Harness({ open, mode }: { open: boolean; mode: 'selector' | 'refs' }) {
      const boxRef = useRef<HTMLDivElement>(null);
      useOutsidePointerDismiss(
        open,
        mode === 'selector' ? '[data-scope]' : [boxRef],
        onClose,
        mode === 'refs' ? { capture: true, onViewportChange: onViewport } : undefined,
      );
      return createElement('div', null,
        createElement('div', { 'data-scope': '1', ref: boxRef }, createElement('button', { id: 'inside' }, 'In')),
        createElement('button', { id: 'outside' }, 'Out'),
      );
    }

    try {
      await act(async () => root.render(createElement(Harness, { open: true, mode: 'selector' })));
      await act(async () => {
        document.getElementById('inside')!.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
      });
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => {
        document.getElementById('outside')!.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      await act(async () => root.render(createElement(Harness, { open: true, mode: 'refs' })));
      await act(async () => {
        document.getElementById('inside')!.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      await act(async () => {
        window.dispatchEvent(new window.Event('resize'));
        document.getElementById('outside')!.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
      });
      expect(onViewport).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('useEscapeToClose and useReturnFocus coordinate modal dismissal and focus restoration', async () => {
    const { document, window, container } = setupDom();
    const onClose = vi.fn();
    const root = createRoot(container);

    function Harness({ open, disabled = false }: { open: boolean; disabled?: boolean }) {
      const triggerRef = useRef<HTMLButtonElement>(null);
      useEscapeToClose(open, onClose, disabled);
      useReturnFocus(open, triggerRef);
      return createElement('button', { id: 'trigger', ref: triggerRef }, 'Open');
    }

    try {
      await act(async () => root.render(createElement(Harness, { open: false })));
      const trigger = document.getElementById('trigger') as HTMLButtonElement;
      const focusSpy = vi.spyOn(trigger, 'focus');

      await act(async () => root.render(createElement(Harness, { open: true, disabled: true })));
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { cancelable: true }), { key: 'Escape' }));
      });
      expect(onClose).not.toHaveBeenCalled();

      await act(async () => root.render(createElement(Harness, { open: true, disabled: false })));
      await act(async () => {
        window.dispatchEvent(Object.assign(new window.Event('keydown', { cancelable: true }), { key: 'Escape' }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);

      await act(async () => root.render(createElement(Harness, { open: false })));
      expect(focusSpy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('useProgressiveCount advances by step per frame, pauses when disabled, and resets on key change', async () => {
    const { container } = setupDom();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    let latestCount = 0;
    function Harness({ total, resetKey, enabled = true }: { total: number; resetKey: string; enabled?: boolean }) {
      latestCount = useProgressiveCount(total, 10, resetKey, { enabled, step: 15 });
      return createElement('span', null, String(latestCount));
    }

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Harness, { total: 40, resetKey: 'a' })));
      expect(latestCount).toBe(10);
      expect(frames).toHaveLength(1);

      await act(async () => { frames.shift()!(16); });
      expect(latestCount).toBe(25);

      await act(async () => root.render(createElement(Harness, { total: 40, resetKey: 'b', enabled: false })));
      expect(latestCount).toBe(10);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('useBusyTask and useDialogSubmit prevent synchronous double-submits and ignore post-unmount updates', async () => {
    const { container } = setupDom();
    let resolveWork!: () => void;
    const work = vi.fn(() => new Promise<void>(resolve => { resolveWork = resolve; }));
    let api!: ReturnType<typeof useDialogSubmit>;
    let busyApi!: ReturnType<typeof useBusyTask>;

    function Harness() {
      api = useDialogSubmit();
      busyApi = useBusyTask();
      return null;
    }

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Harness)));
      const onSuccess = vi.fn();
      await act(async () => {
        void api.run(work, 'err', onSuccess);
        void api.run(work, 'err', onSuccess);
      });
      expect(work).toHaveBeenCalledTimes(1);
      expect(api.busy).toBe(true);

      await act(async () => { resolveWork(); });
      expect(onSuccess).toHaveBeenCalledTimes(1);
      expect(api.busy).toBe(false);

      // Post-unmount completion must not throw or call onSuccess.
      let resolveLate!: () => void;
      const lateSuccess = vi.fn();
      await act(async () => {
        void busyApi.run(() => new Promise<void>(r => { resolveLate = r; }), { onSuccess: lateSuccess });
      });
      await act(async () => root.unmount());
      resolveLate();
      await Promise.resolve();
      expect(lateSuccess).not.toHaveBeenCalled();
    } finally {
      // Already unmounted above.
    }
  });

  it('sendRuntimeMessage, requireRuntimeMessage, and jumpToNoteAnchor handle ok, error, and fallback', async () => {
    const sendMessage = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { count: 3 } })
      .mockResolvedValueOnce({ ok: false, error: 'NO_WEB_PAGE' })
      .mockRejectedValueOnce(new Error('disconnected'));
    vi.stubGlobal('chrome', { runtime: { sendMessage } });

    expect(await sendRuntimeMessage({ type: 'PING' })).toEqual({ ok: true, data: { count: 3 } });
    await expect(requireRuntimeMessage({ type: 'SAVE' })).rejects.toThrow('NO_WEB_PAGE');

    const fallbackOpen = vi.fn();
    const anchor: NoteAnchor = {
      blockId: 'B1',
      point: 'Point',
      exactQuote: 'Exact',
      textFragmentUrl: 'https://example.com/a#:~:text=Exact',
    };
    expect(await jumpToNoteAnchor(anchor, { itemId: 'i1', url: 'https://example.com/a', fallbackOpen })).toBeUndefined();
    expect(fallbackOpen).toHaveBeenCalledWith('https://example.com/a#:~:text=Exact');
  });

  it('useSettingsDocumentSync sets fallback language/title immediately and syncs Dexie updates', async () => {
    const { document, container } = setupDom();
    const root = createRoot(container);

    function Harness() {
      const settings = useSettingsDocumentSync({ titleFor: lang => `DotMark · ${lang}` });
      return createElement('span', null, settings?.theme ?? 'pending');
    }

    try {
      await act(async () => root.render(createElement(Harness)));
      expect(document.documentElement.lang).toBe('en');
      expect(document.title).toBe('DotMark · en');

      await act(async () => {
        await changeSettings({ language: 'zh-CN', theme: 'dark' });
        await new Promise(resolve => setTimeout(resolve, 25));
      });
      expect(document.documentElement.lang).toBe('zh-CN');
      expect(document.documentElement.dataset.theme).toBe('dark');
      expect(document.title).toBe('DotMark · zh-CN');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('useNoteDraftState queues edits made during in-flight save and preserves conflict copy on rejection', async () => {
    const { container } = setupDom();
    let resolveFirst!: () => void;
    const onSave = vi.fn()
      .mockImplementationOnce(() => new Promise<void>(r => { resolveFirst = r; }))
      .mockResolvedValueOnce(undefined);
    const onResolveConflict = vi.fn()
      .mockRejectedValueOnce(new Error('busy'))
      .mockResolvedValueOnce(undefined);

    const note: Note = {
      id: 'n1', itemId: 'i1', sourceUrl: 'https://example.com', handwrittenMd: 'v0',
      aiSummaryMd: '', conflictCopyMd: 'remote', displayMode: 'text', anchors: [],
      createdAt: 1, updatedAt: 1, deletedAt: null,
    };
    let state!: ReturnType<typeof useNoteDraftState>;

    function Harness() {
      state = useNoteDraftState({ note, onSave, onResolveConflict });
      return null;
    }

    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Harness)));
      await act(async () => { state.changeDraft('v1'); });
      let persistPromise!: Promise<boolean>;
      await act(async () => { persistPromise = state.persist(true); });
      await act(async () => { state.changeDraft('v2'); });
      await act(async () => { resolveFirst(); await persistPromise; });
      expect(onSave).toHaveBeenNthCalledWith(1, 'v1', 'text');
      expect(onSave).toHaveBeenNthCalledWith(2, 'v2', 'text');

      await act(async () => { await state.resolveConflict(true); });
      expect(state.value).toBe('v2');
      expect(state.status).toBe('error');

      await act(async () => { await state.resolveConflict(true); });
      expect(onResolveConflict).toHaveBeenNthCalledWith(2, 'v2\n\n---\n\nremote', 'text');
      expect(state.value).toBe('v2\n\n---\n\nremote');
      expect(state.status).toBe('saved');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('startPointerDragSession supports deferFirstFrame, abortOnLifecycle, and captureTarget', () => {
    const { document, window } = setupDom();
    const target = document.createElement('div');
    document.body.appendChild(target);
    target.hasPointerCapture = vi.fn(() => true);
    target.releasePointerCapture = vi.fn();

    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.push(cb); return frames.length; });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());

    const onPointerMove = vi.fn();
    const onMoveFrame = vi.fn();
    const onAbort = vi.fn();

    startPointerDragSession({
      pointerId: 7, startX: 0, startY: 0, capture: true,
      abortOnLifecycle: true, captureTarget: target, deferFirstFrame: true,
      onActivate: () => true, onPointerMove, onMoveFrame, onDrop: vi.fn(), onAbort,
    });

    const move = (x: number) => Object.assign(new window.Event('pointermove', { bubbles: true, cancelable: true }), {
      pointerId: 7, buttons: 1, clientX: x, clientY: 0,
    });
    window.dispatchEvent(move(15));
    window.dispatchEvent(move(25));
    expect(onPointerMove).toHaveBeenCalledTimes(2);
    expect(onMoveFrame).not.toHaveBeenCalled();
    expect(frames).toHaveLength(1);

    frames.shift()!(16);
    expect(onMoveFrame).toHaveBeenCalledTimes(1);

    target.dispatchEvent(Object.assign(new window.Event('lostpointercapture'), { pointerId: 7 }));
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(target.releasePointerCapture).toHaveBeenCalledWith(7);
  });
});
