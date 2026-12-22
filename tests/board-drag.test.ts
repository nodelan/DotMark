import 'fake-indexeddb/auto';
import { parseHTML } from 'linkedom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { db } from '../src/core/db/database';
import { savePage } from '../src/core/db/library';
import type { Item } from '../src/core/db/types';
import { startPointerDragSession, useBoardCardDrag } from '../src/ui/board-drag';

const basePage = {
  url: 'https://example.com/item',
  title: 'Item',
  summary: 'Summary',
  siteName: 'Example',
  coverUrl: '',
  faviconUrl: '',
};

afterEach(async () => {
  await Promise.all([db.items.clear(), db.notes.clear(), db.projects.clear(), db.boardGroups.clear()]);
  vi.unstubAllGlobals();
});

function createRafHarness() {
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();
  const requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  const cancelAnimationFrame = vi.fn((id: number) => {
    queue.delete(id);
  });
  const flushNext = () => {
    const entry = queue.entries().next().value as [number, FrameRequestCallback] | undefined;
    if (!entry) return false;
    const [id, cb] = entry;
    queue.delete(id);
    cb(performance.now());
    return true;
  };
  return { queue, requestAnimationFrame, cancelAnimationFrame, flushNext };
}

describe('startPointerDragSession', () => {
  it('throttles pointermove hit-testing to once per animation frame and flushes pending move on pointerup', () => {
    const { window } = parseHTML('<!doctype html><html><body></body></html>');
    const raf = createRafHarness();
    vi.stubGlobal('window', window);
    vi.stubGlobal('requestAnimationFrame', raf.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', raf.cancelAnimationFrame);

    const onActivate = vi.fn(() => true);
    const onMoveThrottled = vi.fn();
    const onMoveFrame = vi.fn();
    const onDrop = vi.fn();
    const onAbort = vi.fn();

    const pointer = (type: string, x: number, y: number) => Object.assign(
      new window.Event(type, { bubbles: true, cancelable: true }),
      { pointerId: 1, button: 0, buttons: type === 'pointerup' ? 0 : 1, clientX: x, clientY: y },
    );

    startPointerDragSession({
      pointerId: 1,
      startX: 10,
      startY: 10,
      onActivate,
      onMoveThrottled,
      onMoveFrame,
      onDrop,
      onAbort,
    });

    // Below threshold: does not activate.
    window.dispatchEvent(pointer('pointermove', 11, 11));
    expect(onActivate).not.toHaveBeenCalled();

    // Crosses threshold: activates and runs leading-edge frame immediately.
    window.dispatchEvent(pointer('pointermove', 20, 20));
    expect(onActivate).toHaveBeenCalledTimes(1);
    expect(onMoveFrame).toHaveBeenCalledTimes(1);
    expect(onMoveThrottled).not.toHaveBeenCalled();

    // 5 rapid moves within the same animation frame coalesce to 0 extra onMoveFrame calls.
    for (let i = 1; i <= 5; i += 1) {
      window.dispatchEvent(pointer('pointermove', 20 + i * 10, 20 + i * 5));
    }
    expect(onMoveFrame).toHaveBeenCalledTimes(1);
    expect(onMoveThrottled).toHaveBeenCalledTimes(5);

    // Flushing rAF processes only the latest pending coordinates once.
    expect(raf.flushNext()).toBe(true);
    expect(onMoveFrame).toHaveBeenCalledTimes(2);
    expect(onMoveFrame.mock.calls[1]?.[0].clientX).toBe(70);

    // Move again in same frame, then release immediately before rAF fires.
    window.dispatchEvent(pointer('pointermove', 120, 90));
    expect(onMoveFrame).toHaveBeenCalledTimes(2);
    window.dispatchEvent(pointer('pointerup', 120, 90));

    // Pending rAF cancelled, latest move flushed before onDrop.
    expect(raf.cancelAnimationFrame).toHaveBeenCalled();
    expect(onMoveFrame).toHaveBeenCalledTimes(3);
    expect(onMoveFrame.mock.calls[2]?.[0].clientX).toBe(120);
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onAbort).not.toHaveBeenCalled();
  });

  it('cancels pending rAF cleanly when aborted via Escape or blur', () => {
    const { window } = parseHTML('<!doctype html><html><body></body></html>');
    const raf = createRafHarness();
    vi.stubGlobal('window', window);
    vi.stubGlobal('requestAnimationFrame', raf.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', raf.cancelAnimationFrame);

    const onMoveFrame = vi.fn();
    const onAbort = vi.fn();
    const pointer = (type: string, x: number, y: number) => Object.assign(
      new window.Event(type, { bubbles: true, cancelable: true }),
      { pointerId: 1, button: 0, buttons: 1, clientX: x, clientY: y },
    );

    startPointerDragSession({
      pointerId: 1,
      startX: 0,
      startY: 0,
      onActivate: () => true,
      onMoveFrame,
      onDrop: vi.fn(),
      onAbort,
    });

    window.dispatchEvent(pointer('pointermove', 20, 20));
    window.dispatchEvent(pointer('pointermove', 40, 40));
    expect(raf.queue.size).toBe(1);

    window.dispatchEvent(Object.assign(new window.Event('keydown', { cancelable: true }), { key: 'Escape' }));
    expect(raf.cancelAnimationFrame).toHaveBeenCalledTimes(1);
    expect(raf.queue.size).toBe(0);
    expect(onAbort).toHaveBeenCalledTimes(1);
    expect(onMoveFrame).toHaveBeenCalledTimes(1);
  });
});

describe('useBoardCardDrag rAF throttling and container rect caching', () => {
  it('throttles hit-testing per frame, updates ghost immediately, and caches grid DOMRect until scroll/resize', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const raf = createRafHarness();
    vi.stubGlobal('window', window);
    vi.stubGlobal('document', document);
    vi.stubGlobal('HTMLElement', window.HTMLElement);
    vi.stubGlobal('Element', window.Element);
    vi.stubGlobal('Node', window.Node);
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    vi.stubGlobal('requestAnimationFrame', raf.requestAnimationFrame);
    vi.stubGlobal('cancelAnimationFrame', raf.cancelAnimationFrame);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);

    const itemA = await savePage({ ...basePage, url: 'https://example.com/1', title: 'One' });
    const itemB = await savePage({ ...basePage, url: 'https://example.com/2', title: 'Two' });
    const itemC = await savePage({ ...basePage, url: 'https://example.com/3', title: 'Three' });
    const onReorder = vi.fn().mockResolvedValue(undefined);
    const onDragMove = vi.fn();

    function Harness({ items }: { items: Item[] }) {
      const drag = useBoardCardDrag({ onReorder, onDragMove, axis: 'grid' });
      return createElement('div', { ref: drag.grid, id: 'grid' }, items.map(item => createElement('article', {
        key: item.id,
        'data-card-id': item.id,
        onPointerDown: (event: React.PointerEvent<HTMLElement>) => drag.start(event, item, { ids: [item.id], canReorder: true }),
      })));
    }

    const root = createRoot(document.getElementById('root')!);
    try {
      await act(async () => root.render(createElement(Harness, { items: [itemA, itemB, itemC] })));
      const grid = document.getElementById('grid')!;
      const cards = [...grid.querySelectorAll<HTMLElement>('[data-card-id]')];
      cards.forEach((card, index) => {
        Object.defineProperties(card, {
          offsetLeft: { value: index * 220, configurable: true },
          offsetTop: { value: 0, configurable: true },
          offsetWidth: { value: 200, configurable: true },
          offsetHeight: { value: 300, configurable: true },
        });
      });

      const gridRectSpy = vi.fn(() => ({
        left: 0, top: 0, right: 660, bottom: 300, width: 660, height: 300, x: 0, y: 0, toJSON: () => ({}),
      }));
      Object.defineProperty(grid, 'getBoundingClientRect', { value: gridRectSpy, configurable: true });

      const elementsFromPointSpy = vi.fn(() => [grid]);
      Object.defineProperty(document, 'elementsFromPoint', { value: elementsFromPointSpy, configurable: true });

      const pointer = (type: string, x: number, y: number) => Object.assign(
        new window.Event(type, { bubbles: true, cancelable: true }),
        { button: 0, buttons: type === 'pointerup' ? 0 : 1, pointerId: 1, clientX: x, clientY: y },
      );

      await act(async () => {
        cards[0]!.dispatchEvent(pointer('pointerdown', 20, 20));
        // Burst 8 pointermoves within slot 0 inside a single animation frame.
        for (let step = 1; step <= 8; step += 1) {
          window.dispatchEvent(pointer('pointermove', 20 + step * 10, 40));
        }
      });

      // Only the activating leading-edge move ran hit-testing; ghost still tracked all 8 moves.
      expect(elementsFromPointSpy).toHaveBeenCalledTimes(1);
      expect(onDragMove).toHaveBeenCalledTimes(8);
      expect(onDragMove.mock.calls.at(-1)?.[0]).toMatchObject({ x: 100, y: 40 });
      expect(gridRectSpy).toHaveBeenCalledTimes(1);

      // Next animation frame flushes the coalesced move (still in slot 0), reusing cached grid DOMRect.
      await act(async () => { raf.flushNext(); });
      expect(elementsFromPointSpy).toHaveBeenCalledTimes(2);
      expect(gridRectSpy).toHaveBeenCalledTimes(1);

      // Dispatching scroll invalidates the cached grid rect so the following frame re-measures it.
      await act(async () => {
        window.dispatchEvent(new window.Event('scroll'));
        window.dispatchEvent(pointer('pointermove', 110, 50));
        raf.flushNext();
      });
      expect(gridRectSpy).toHaveBeenCalledTimes(2);

      // Move over card C (x=460 -> slot index 2) and drop -> commits reorder to itemC ('after').
      await act(async () => {
        window.dispatchEvent(pointer('pointermove', 460, 50));
        window.dispatchEvent(pointer('pointerup', 460, 50));
      });
      expect(onReorder).toHaveBeenCalledWith([itemA.id], itemC.id, 'after');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
