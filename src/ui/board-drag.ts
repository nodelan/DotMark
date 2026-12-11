import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Item } from '../core/db/types';

export type DragAxis = 'grid' | 'vertical';

export interface DragPointerFrame {
  x: number;
  y: number;
  inSidebar: boolean;
  offsetX: number;
  offsetY: number;
  cardLeft: number;
  cardTop: number;
  cardWidth: number;
  cardHeight: number;
}

type Slot = { id: string; left: number; right: number; top: number; bottom: number };
type Preview = { id: string; ids: string[]; slot: number; placeholder: boolean };
export const DASHBOARD_DROP = Symbol('dashboard');
type ProjectDrop = string | null | typeof DASHBOARD_DROP;
type PendingSession = {
  pointerId: number;
  startX: number;
  startY: number;
  offsetX: number;
  offsetY: number;
  cardLeft: number;
  cardTop: number;
  cardWidth: number;
  cardHeight: number;
  item: Item;
  ids: string[];
  canReorder: boolean;
};
type ContainerMetrics = {
  rect: () => DOMRect;
  scrollLeft: () => number;
  scrollTop: () => number;
  dispose: () => void;
};
type ActiveSession = PendingSession & {
  slots: Slot[];
  source: number;
  slot: number;
  project: ProjectDrop | undefined;
  lastInSidebar: boolean;
  sourceElement?: HTMLElement;
  metrics: ContainerMetrics;
};

export interface PointerDragSessionOptions {
  pointerId: number;
  startX: number;
  startY: number;
  thresholdPx?: number;
  capture?: boolean;
  initialEvent?: Event;
  abortOnSecondaryInterrupt?: boolean;
  onActivate: (event: PointerEvent) => boolean;
  onMoveThrottled?: (event: PointerEvent) => void;
  onMoveFrame: (event: PointerEvent) => void;
  onDrop: (event: PointerEvent) => void;
  onAbort: () => void;
}

export const DRAG_THRESHOLD_PX = 4;
const DEFAULT_IGNORE_SELECTOR = 'input, textarea, select, .board-card-actions, .board-inline-actions, .board-status, .board-note-preview, .board-select-button, .pin-actions, .pin-reorder';

export function setDocumentDragging(active: boolean) {
  if (typeof document === 'undefined') return;
  if (active) document.documentElement.dataset.dotmarkDragging = 'true';
  else delete document.documentElement.dataset.dotmarkDragging;
}

export function suppressNextClick() {
  const view = globalThis.window;
  if (!view) return;
  const stop = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
  };
  view.addEventListener('click', stop, { capture: true, once: true });
  globalThis.setTimeout(() => {
    view.removeEventListener('click', stop, { capture: true });
  }, 120);
}

export function elementsAtPoint(x: number, y: number): Element[] {
  if (typeof document === 'undefined') return [];
  if (typeof document.elementsFromPoint === 'function') {
    return document.elementsFromPoint(x, y);
  }
  if (typeof document.elementFromPoint === 'function') {
    const single = document.elementFromPoint(x, y);
    return single ? [single] : [];
  }
  return [];
}

function distanceToRange(point: number, start: number, end: number) {
  return Math.max(start - point, point - end, 0);
}

export function verticalSlotAt(slots: Pick<Slot, 'top' | 'bottom'>[], y: number): number {
  let index = -1;
  let best = Infinity;
  slots.forEach((slot, position) => {
    const distance = distanceToRange(y, slot.top, slot.bottom);
    if (distance < best) {
      index = position;
      best = distance;
    }
  });
  return index;
}

export function stableVerticalSlot(slots: Pick<Slot, 'top' | 'bottom'>[], y: number, current: number) {
  const candidate = verticalSlotAt(slots, y);
  const active = slots[current];
  if (!active || candidate === current) return candidate;
  const direction = Math.sign(candidate - current);
  const next = slots[current + direction];
  if (!next) return candidate;
  const hysteresis = 8;
  const boundary = candidate > current ? (active.bottom + next.top) / 2 : (next.bottom + active.top) / 2;
  return direction * (y - boundary) < hysteresis ? current : candidate;
}

export function boardSlotAt(slots: Slot[], x: number, y: number) {
  let index = -1;
  let bestRow = Infinity;
  let bestColumn = Infinity;
  slots.forEach((slot, position) => {
    const row = distanceToRange(y, slot.top, slot.bottom);
    const column = distanceToRange(x, slot.left, slot.right);
    if (row < bestRow || (row === bestRow && column < bestColumn)) {
      index = position;
      bestRow = row;
      bestColumn = column;
    }
  });
  return index;
}

export function boardDragOrder(index: number, source: number, slot: number) {
  if (index === source) return slot;
  if (source < index && index <= slot) return index - 1;
  if (slot <= index && index < source) return index + 1;
  return index;
}

export function measureDragSlot(row: HTMLElement, id: string): Slot {
  const { offsetTop: top, offsetLeft: left, offsetWidth, offsetHeight } = row;
  return { id, top, bottom: top + offsetHeight, left, right: left + offsetWidth };
}

function createContainerMetrics(element: HTMLElement): ContainerMetrics {
  let cachedRect: DOMRect | undefined;
  let cachedScrollLeft: number | undefined;
  let cachedScrollTop: number | undefined;
  const invalidate = () => {
    cachedRect = undefined;
    cachedScrollLeft = undefined;
    cachedScrollTop = undefined;
  };
  window.addEventListener('scroll', invalidate, { capture: true, passive: true });
  window.addEventListener('resize', invalidate, { passive: true });
  return {
    rect() {
      cachedRect ??= element.getBoundingClientRect();
      return cachedRect;
    },
    scrollLeft() {
      cachedScrollLeft ??= element.scrollLeft || 0;
      return cachedScrollLeft;
    },
    scrollTop() {
      cachedScrollTop ??= element.scrollTop || 0;
      return cachedScrollTop;
    },
    dispose() {
      window.removeEventListener('scroll', invalidate, { capture: true });
      window.removeEventListener('resize', invalidate);
    },
  };
}

export function startPointerDragSession({
  pointerId,
  startX,
  startY,
  thresholdPx = DRAG_THRESHOLD_PX,
  capture = false,
  initialEvent,
  abortOnSecondaryInterrupt = false,
  onActivate,
  onMoveThrottled,
  onMoveFrame,
  onDrop,
  onAbort,
}: PointerDragSessionOptions): () => void {
  let active = false;
  let ended = false;
  let rafId: number | undefined;
  let pendingMove: PointerEvent | undefined;

  const requestFrame = () =>
    typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame : undefined;
  const cancelFrame = () =>
    typeof globalThis.cancelAnimationFrame === 'function' ? globalThis.cancelAnimationFrame : undefined;

  const clearScheduledFrame = () => {
    if (rafId !== undefined) {
      cancelFrame()?.(rafId);
      rafId = undefined;
    }
    pendingMove = undefined;
  };

  const teardown = () => {
    if (ended) return false;
    ended = true;
    clearScheduledFrame();
    window.removeEventListener('pointermove', handleMove, capture);
    window.removeEventListener('pointerup', handleUp, capture);
    window.removeEventListener('pointercancel', handleCancel, capture);
    window.removeEventListener('keydown', handleKeyDown, capture);
    window.removeEventListener('blur', abort);
    if (abortOnSecondaryInterrupt) {
      window.removeEventListener('pointerdown', handleSecondaryDown, capture);
      window.removeEventListener('contextmenu', abort, capture);
      window.removeEventListener('dragstart', handleNativeDrag, capture);
    }
    return true;
  };

  const abort = () => {
    if (!teardown()) return;
    onAbort();
  };

  const scheduleFrame = () => {
    const raf = requestFrame();
    if (!raf || rafId !== undefined) return;
    rafId = raf(() => {
      rafId = undefined;
      if (ended || !active) return;
      const next = pendingMove;
      pendingMove = undefined;
      if (!next) return;
      onMoveFrame(next);
      scheduleFrame();
    });
  };

  const handleMove = (event: PointerEvent) => {
    if (ended || event.pointerId !== pointerId) return;
    if (event.buttons === 0) {
      abort();
      return;
    }
    if (!active) {
      if (Math.hypot(event.clientX - startX, event.clientY - startY) < thresholdPx) return;
      if (!onActivate(event)) {
        abort();
        return;
      }
      active = true;
      event.preventDefault();
      onMoveFrame(event);
      scheduleFrame();
      return;
    }
    event.preventDefault();
    if (!requestFrame()) {
      onMoveFrame(event);
      return;
    }
    if (rafId === undefined) {
      onMoveFrame(event);
      scheduleFrame();
      return;
    }
    pendingMove = event;
    onMoveThrottled?.(event);
  };

  const handleUp = (event: PointerEvent) => {
    if (ended || event.pointerId !== pointerId) return;
    if (!active) {
      abort();
      return;
    }
    const finalMove = pendingMove;
    if (!teardown()) return;
    if (finalMove) onMoveFrame(finalMove);
    onDrop(event);
  };

  const handleCancel = (event: PointerEvent) => {
    if (event.pointerId === pointerId) abort();
  };
  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') abort();
  };
  const handleSecondaryDown = (event: PointerEvent) => {
    if (event !== initialEvent && event.button === 0 && event.isPrimary !== false) abort();
  };
  const handleNativeDrag = (event: DragEvent) => {
    event.preventDefault();
    abort();
  };

  window.addEventListener('pointermove', handleMove, capture);
  window.addEventListener('pointerup', handleUp, capture);
  window.addEventListener('pointercancel', handleCancel, capture);
  window.addEventListener('keydown', handleKeyDown, capture);
  window.addEventListener('blur', abort);
  if (abortOnSecondaryInterrupt) {
    window.addEventListener('pointerdown', handleSecondaryDown, capture);
    window.addEventListener('contextmenu', abort, capture);
    window.addEventListener('dragstart', handleNativeDrag, capture);
  }

  return abort;
}

export function useSiblingDragFlip() {
  const snapshot = useRef<{
    list: HTMLElement;
    axis: DragAxis;
    positions: Map<HTMLElement, { top: number; left: number; x: number; y: number }>;
  }>(undefined);
  const animations = useRef(new WeakMap<HTMLElement, Animation>());

  useLayoutEffect(() => {
    const before = snapshot.current;
    snapshot.current = undefined;
    const match = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia.bind(window)
      : typeof globalThis.matchMedia === 'function' ? globalThis.matchMedia.bind(globalThis) : undefined;
    if (!before || match?.('(prefers-reduced-motion: reduce)')?.matches) return;
    const { list, axis, positions } = before;
    const bounds = list.getBoundingClientRect();
    for (const [row, from] of positions) {
      if (row.parentElement !== list || typeof row.animate !== 'function'
        || (row.offsetTop === from.top && (axis === 'vertical' || row.offsetLeft === from.left))) continue;
      animations.current.get(row)?.cancel();
      const current = row.getBoundingClientRect();
      const y = from.y - (current.top - bounds.top);
      const x = axis === 'grid' ? from.x - (current.left - bounds.left) : 0;
      if (!x && !y) continue;
      const transform = axis === 'grid' ? `translate(${x}px, ${y}px)` : `translateY(${y}px)`;
      const animation = row.animate([{ transform }, { transform: 'none' }],
        { duration: 180, easing: 'cubic-bezier(.2, 0, 0, 1)' });
      if (animation) animations.current.set(row, animation);
    }
  });

  return (list: HTMLElement, source: HTMLElement | undefined, axis: DragAxis) => {
    const positions = new Map<HTMLElement, { top: number; left: number; x: number; y: number }>();
    const bounds = list.getBoundingClientRect();
    for (const row of list.children) {
      if (!(row instanceof HTMLElement) || row === source) continue;
      const visual = row.getBoundingClientRect();
      positions.set(row, { top: row.offsetTop, left: row.offsetLeft, x: visual.left - bounds.left, y: visual.top - bounds.top });
    }
    snapshot.current = { list, axis, positions };
  };
}

function gridCards(grid: HTMLDivElement) {
  return Array.from(grid.children).filter((node): node is HTMLElement => node instanceof HTMLElement && Boolean(node.dataset.cardId));
}

function measureSlots(grid: HTMLDivElement, axis: DragAxis) {
  const rowBottoms = new Map<number, number>();
  const slots = gridCards(grid).map(card => {
    const slot = measureDragSlot(card, card.dataset.cardId!);
    const { top, bottom } = slot;
    if (axis === 'grid') rowBottoms.set(top, Math.max(rowBottoms.get(top) ?? 0, bottom));
    return slot;
  });
  if (axis === 'vertical') return slots;
  return slots.map(slot => ({ ...slot, bottom: rowBottoms.get(slot.top) ?? slot.bottom }));
}

function slotFromPoint(
  metrics: ContainerMetrics,
  axis: DragAxis,
  clientX: number,
  clientY: number,
  slots: Slot[],
) {
  const bounds = metrics.rect();
  if (axis === 'vertical') {
    return verticalSlotAt(slots, clientY - bounds.top + metrics.scrollTop());
  }
  return boardSlotAt(
    slots,
    clientX - bounds.left + metrics.scrollLeft(),
    clientY - bounds.top + metrics.scrollTop(),
  );
}

function projectDropTargetAt(x: number, y: number): { projectId: ProjectDrop | undefined; inSidebar: boolean } {
  const stack = elementsAtPoint(x, y);
  let projectId: ProjectDrop | undefined;
  let inSidebar = false;
  for (const node of stack) {
    if (!inSidebar && node.closest('.board-sidebar')) inSidebar = true;
    if (projectId === undefined) {
      const target = node.closest<HTMLElement>('[data-project-drop]');
      if (target) {
        const raw = target.dataset.projectDrop;
        projectId = target.hasAttribute('data-dashboard-drop') ? DASHBOARD_DROP
          : raw === 'inbox' && !target.hasAttribute('data-project-order-id') ? null : raw;
      }
    }
  }
  return { projectId, inSidebar };
}

export function useBoardCardDrag({
  onReorder,
  onMove,
  onDragMove,
  axis = 'grid',
  ignoreSelector,
}: {
  onReorder: (ids: string[], target: string, direction: 'before' | 'after') => Promise<unknown>;
  onMove?: (ids: string[], project: ProjectDrop) => void;
  onDragMove?: (frame: DragPointerFrame) => void;
  axis?: DragAxis;
  ignoreSelector?: string;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const session = useRef<ActiveSession>(undefined);
  const stopSessionRef = useRef<(() => void) | undefined>(undefined);
  const callbacksRef = useRef({ onReorder, onMove, onDragMove, axis, ignoreSelector });
  callbacksRef.current = { onReorder, onMove, onDragMove, axis, ignoreSelector };
  const capturePositions = useSiblingDragFlip();

  const [preview, setPreview] = useState<Preview>();
  const [draggedItem, setDraggedItem] = useState<Item>();
  const [project, setProject] = useState<ProjectDrop>();

  useEffect(() => () => {
    stopSessionRef.current?.();
    session.current?.metrics.dispose();
    session.current = undefined;
    setDocumentDragging(false);
  }, []);

  function showSlot(drag: ActiveSession, slot: number) {
    if (slot < 0 || slot === drag.slot) return;
    if (grid.current) capturePositions(grid.current, drag.sourceElement, callbacksRef.current.axis);
    drag.slot = slot;
    setPreview({ id: drag.slots[drag.source]!.id, ids: drag.ids, slot, placeholder: true });
  }

  function clearActive(restore: boolean) {
    stopSessionRef.current = undefined;
    const drag = session.current;
    session.current = undefined;
    drag?.metrics.dispose();
    setDocumentDragging(false);
    setProject(undefined);
    setDraggedItem(undefined);
    if (!drag) return;
    if (restore) {
      if (drag.slot !== drag.source && grid.current) {
        capturePositions(grid.current, drag.sourceElement, callbacksRef.current.axis);
      }
      setPreview(undefined);
    }
  }

  function emitDragMove(active: ActiveSession, x: number, y: number, inSidebar: boolean) {
    callbacksRef.current.onDragMove?.({
      x,
      y,
      inSidebar,
      offsetX: active.offsetX,
      offsetY: active.offsetY,
      cardLeft: active.cardLeft,
      cardTop: active.cardTop,
      cardWidth: active.cardWidth,
      cardHeight: active.cardHeight,
    });
  }

  function start(event: ReactPointerEvent<HTMLElement>, item: Item, options?: { ids?: string[]; canReorder?: boolean }) {
    if (event.button !== 0) return;
    const selector = callbacksRef.current.ignoreSelector ?? DEFAULT_IGNORE_SELECTOR;
    if (!grid.current || (selector && event.target instanceof Element && event.target.closest(selector))) {
      return;
    }
    const ids = options?.ids?.includes(item.id) && options.ids.length > 0 ? options.ids : [item.id];
    const canReorder = options?.canReorder ?? true;
    const bounds = event.currentTarget.getBoundingClientRect();
    const initial: PendingSession = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      offsetX: event.clientX - bounds.left,
      offsetY: event.clientY - bounds.top,
      cardLeft: bounds.left,
      cardTop: bounds.top,
      cardWidth: bounds.width,
      cardHeight: bounds.height,
      item,
      ids,
      canReorder,
    };

    stopSessionRef.current?.();
    stopSessionRef.current = startPointerDragSession({
      pointerId: initial.pointerId,
      startX: initial.startX,
      startY: initial.startY,
      onActivate: () => {
        if (!grid.current) return false;
        const cards = gridCards(grid.current);
        const slots = measureSlots(grid.current, callbacksRef.current.axis);
        const source = slots.findIndex(slot => slot.id === initial.item.id);
        if (source < 0) return false;
        const active: ActiveSession = {
          ...initial,
          slots,
          source,
          slot: source,
          project: undefined,
          lastInSidebar: false,
          sourceElement: cards[source],
          metrics: createContainerMetrics(grid.current),
        };
        session.current = active;
        setDocumentDragging(true);
        setPreview({ id: active.item.id, ids: active.ids, slot: source, placeholder: active.canReorder });
        setDraggedItem(active.item);
        return true;
      },
      onMoveThrottled: moveEvent => {
        const active = session.current;
        if (!active) return;
        emitDragMove(active, moveEvent.clientX, moveEvent.clientY, active.lastInSidebar);
      },
      onMoveFrame: moveEvent => {
        const active = session.current;
        if (!active) return;
        const { projectId, inSidebar } = projectDropTargetAt(moveEvent.clientX, moveEvent.clientY);
        active.lastInSidebar = inSidebar;
        emitDragMove(active, moveEvent.clientX, moveEvent.clientY, inSidebar);

        if (projectId !== undefined) {
          active.project = projectId;
          setProject(projectId);
          if (active.canReorder) showSlot(active, active.source);
          return;
        }

        if (active.project !== undefined) {
          active.project = undefined;
          setProject(undefined);
        }

        if (!active.canReorder || !grid.current) return;
        const nextSlot = slotFromPoint(active.metrics, callbacksRef.current.axis, moveEvent.clientX, moveEvent.clientY, active.slots);
        showSlot(active, nextSlot);
      },
      onDrop: () => {
        const active = session.current;
        if (!active) {
          clearActive(true);
          return;
        }
        suppressNextClick();
        const dropProject = active.project;
        const { ids: draggedIds, canReorder: allowReorder, slot, source, slots } = active;
        if (dropProject !== undefined) {
          clearActive(true);
          callbacksRef.current.onMove?.(draggedIds, dropProject);
          return;
        }
        const targetId = slots[slot]?.id;
        if (!allowReorder || slot === source || slot < 0 || !targetId || draggedIds.includes(targetId)) {
          clearActive(true);
          return;
        }
        const movedId = slots[source]!.id;
        clearActive(false);
        setPreview({ id: movedId, ids: draggedIds, slot, placeholder: false });
        void Promise.resolve(callbacksRef.current.onReorder(draggedIds, targetId, slot > source ? 'after' : 'before'))
          .finally(() => {
            setPreview(undefined);
          });
      },
      onAbort: () => {
        clearActive(true);
      },
    });
  }

  return {
    grid,
    preview,
    draggedItem,
    project,
    start,
    end: () => {
      if (stopSessionRef.current) stopSessionRef.current();
      else clearActive(true);
    },
  };
}

export function useProjectOrderDrag(onMove: (source: string, target: string, direction: 'before' | 'after') => Promise<unknown>) {
  const cancel = useRef<() => void>(undefined);
  const saving = useRef(false);
  const pointer = useRef<{ x: number; y: number; pointerId: number }>(undefined);
  const [source, setSource] = useState<string>();
  const [order, setOrder] = useState<Map<string, number>>();
  const capturePositions = useSiblingDragFlip();

  useEffect(() => () => cancel.current?.(), []);

  function start(event: ReactPointerEvent<HTMLButtonElement>, projectId: string) {
    if (event.button !== 0 || event.isPrimary === false || saving.current) return;
    cancel.current?.();
    const { pointerId, clientX, clientY, currentTarget, nativeEvent } = event;
    const sourceRow = currentTarget.parentElement;
    if (!sourceRow?.parentElement?.matches('.board-project-tree')) return;
    const tree = sourceRow.parentElement;
    let slots: Slot[] = [];
    let sourceIndex = -1;
    let slot = -1;
    let metrics: ContainerMetrics | undefined;

    const preview = (next: number) => {
      if (slot === next) return;
      capturePositions(tree, sourceRow, 'vertical');
      slot = next;
      setOrder(next === sourceIndex ? undefined : new Map(slots.map((entry, index) =>
        [entry.id, boardDragOrder(index, sourceIndex, next)])));
    };

    const targetAt = ({ clientX: x, clientY: y }: PointerEvent) => {
      const bounds = metrics ? metrics.rect() : tree.getBoundingClientRect();
      if (x < bounds.left || x > bounds.right) return sourceIndex;
      return stableVerticalSlot(slots, y - bounds.top, slot);
    };

    const cleanupDrag = (settled: boolean) => {
      cancel.current = undefined;
      metrics?.dispose();
      metrics = undefined;
      if (sourceIndex < 0) return;
      if (!settled) preview(sourceIndex);
      setDocumentDragging(false);
      setSource(undefined);
      pointer.current = undefined;
    };

    cancel.current = startPointerDragSession({
      pointerId,
      startX: clientX,
      startY: clientY,
      capture: true,
      initialEvent: nativeEvent,
      abortOnSecondaryInterrupt: true,
      onActivate: () => {
        if (!sourceRow.isConnected) return false;
        slots = Array.from(tree.children).flatMap(child => child instanceof HTMLElement && child.dataset.projectRowId
          ? [measureDragSlot(child, child.dataset.projectRowId)] : []);
        sourceIndex = slots.findIndex(entry => entry.id === projectId);
        if (sourceIndex < 0) return false;
        slot = sourceIndex;
        metrics = createContainerMetrics(tree);
        setDocumentDragging(true);
        setSource(projectId);
        return true;
      },
      onMoveThrottled: next => {
        pointer.current = { x: next.clientX, y: next.clientY, pointerId };
      },
      onMoveFrame: next => {
        if (!sourceRow.isConnected) {
          cancel.current?.();
          return;
        }
        pointer.current = { x: next.clientX, y: next.clientY, pointerId };
        preview(targetAt(next));
      },
      onDrop: next => {
        suppressNextClick();
        const targetIndex = sourceRow.isConnected ? targetAt(next) : sourceIndex;
        const target = slots[targetIndex];
        if (!target || targetIndex === sourceIndex) {
          cleanupDrag(false);
          return;
        }
        preview(targetIndex);
        cleanupDrag(true);
        saving.current = true;
        const clearOrder = () => {
          saving.current = false;
          setOrder(undefined);
        };
        void onMove(projectId, target.id, targetIndex > sourceIndex ? 'after' : 'before').then(clearOrder, clearOrder);
      },
      onAbort: () => {
        cleanupDrag(false);
      },
    });
  }

  return { source, order, pointer, start, end: () => cancel.current?.() };
}
