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
type ActiveSession = PendingSession & {
  slots: Slot[];
  source: number;
  slot: number;
  project: ProjectDrop | undefined;
};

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
    if (!before || window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return;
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

  return (list: HTMLElement, source: HTMLElement, axis: DragAxis) => {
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

function slotFromPoint(grid: HTMLDivElement, axis: DragAxis, clientX: number, clientY: number, slots: Slot[]) {
  const bounds = grid.getBoundingClientRect();
  if (axis === 'vertical') {
    return verticalSlotAt(slots, clientY - bounds.top + grid.scrollTop);
  }
  return boardSlotAt(slots, clientX - bounds.left + grid.scrollLeft, clientY - bounds.top + grid.scrollTop);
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
  const pending = useRef<PendingSession>(undefined);
  const session = useRef<ActiveSession>(undefined);
  const cleanupRef = useRef<(() => void) | undefined>(undefined);
  const callbacksRef = useRef({ onReorder, onMove, onDragMove, axis, ignoreSelector });
  callbacksRef.current = { onReorder, onMove, onDragMove, axis, ignoreSelector };

  const lastPositions = useRef<Map<HTMLElement, DOMRect>>(undefined);
  const animations = useRef(new Map<HTMLElement, Animation>());
  const [preview, setPreview] = useState<Preview>();
  const [draggedItem, setDraggedItem] = useState<Item>();
  const [project, setProject] = useState<ProjectDrop>();

  useEffect(() => () => {
    cleanupRef.current?.();
    setDocumentDragging(false);
  }, []);

  useLayoutEffect(() => {
    const positions = lastPositions.current;
    lastPositions.current = undefined;
    if (!positions || typeof matchMedia !== 'function' || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const [card, previous] of positions) {
      animations.current.get(card)?.cancel();
      if (!card.isConnected) continue;
      const current = card.getBoundingClientRect();
      const x = axis === 'vertical' ? 0 : previous.left - current.left;
      const y = previous.top - current.top;
      if (!x && !y) continue;
      if (typeof card.animate !== 'function') continue;
      const animation = card.animate(
        [{ translate: `${x}px ${y}px` }, { translate: '0px 0px' }],
        { duration: 180, easing: 'cubic-bezier(.2, 0, 0, 1)' },
      );
      animations.current.set(card, animation);
      animation.onfinish = animation.oncancel = () => {
        if (animations.current.get(card) === animation) animations.current.delete(card);
      };
    }
  }, [axis, preview]);

  function capturePositions() {
    if (grid.current) lastPositions.current = new Map(gridCards(grid.current).map(card => [card, card.getBoundingClientRect()]));
  }

  function showSlot(drag: ActiveSession, slot: number) {
    if (slot < 0 || slot === drag.slot) return;
    capturePositions();
    drag.slot = slot;
    setPreview({ id: drag.slots[drag.source]!.id, ids: drag.ids, slot, placeholder: true });
  }

  function finish(restore: boolean) {
    cleanupRef.current?.();
    cleanupRef.current = undefined;
    pending.current = undefined;
    const drag = session.current;
    session.current = undefined;
    setDocumentDragging(false);
    setProject(undefined);
    setDraggedItem(undefined);
    if (!drag) return;
    if (restore) {
      if (drag.slot !== drag.source) capturePositions();
      setPreview(undefined);
    }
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

    cleanupRef.current?.();
    pending.current = initial;

    const handleMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== initial.pointerId) return;
      let active = session.current;
      if (!active) {
        const currentPending = pending.current;
        if (!currentPending) return;
        const distance = Math.hypot(moveEvent.clientX - currentPending.startX, moveEvent.clientY - currentPending.startY);
        if (distance < DRAG_THRESHOLD_PX) return;
        if (!grid.current) {
          finish(true);
          return;
        }
        const slots = measureSlots(grid.current, callbacksRef.current.axis);
        const source = slots.findIndex(slot => slot.id === currentPending.item.id);
        if (source < 0) {
          finish(true);
          return;
        }
        active = {
          ...currentPending,
          slots,
          source,
          slot: source,
          project: undefined,
        };
        pending.current = undefined;
        session.current = active;
        setDocumentDragging(true);
        setPreview({ id: active.item.id, ids: active.ids, slot: source, placeholder: active.canReorder });
        setDraggedItem(active.item);
      }

      moveEvent.preventDefault();
      const { projectId, inSidebar } = projectDropTargetAt(moveEvent.clientX, moveEvent.clientY);
      callbacksRef.current.onDragMove?.({
        x: moveEvent.clientX,
        y: moveEvent.clientY,
        inSidebar,
        offsetX: active.offsetX,
        offsetY: active.offsetY,
        cardLeft: active.cardLeft,
        cardTop: active.cardTop,
        cardWidth: active.cardWidth,
        cardHeight: active.cardHeight,
      });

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
      const nextSlot = slotFromPoint(grid.current, callbacksRef.current.axis, moveEvent.clientX, moveEvent.clientY, active.slots);
      showSlot(active, nextSlot);
    };

    const handleUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== initial.pointerId) return;
      const active = session.current;
      if (!active) {
        finish(true);
        return;
      }
      suppressNextClick();
      const dropProject = active.project;
      const { ids: draggedIds, canReorder: allowReorder, slot, source, slots } = active;
      if (dropProject !== undefined) {
        finish(true);
        callbacksRef.current.onMove?.(draggedIds, dropProject);
        return;
      }
      const targetId = slots[slot]?.id;
      if (!allowReorder || slot === source || slot < 0 || !targetId || draggedIds.includes(targetId)) {
        finish(true);
        return;
      }
      const movedId = slots[source]!.id;
      finish(false);
      setPreview({ id: movedId, ids: draggedIds, slot, placeholder: false });
      void Promise.resolve(callbacksRef.current.onReorder(draggedIds, targetId, slot > source ? 'after' : 'before'))
        .finally(() => {
          setPreview(undefined);
        });
    };

    const handleCancel = () => { finish(true); };
    const handleKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') finish(true);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('pointercancel', handleCancel);
    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('blur', handleCancel);
    cleanupRef.current = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('pointercancel', handleCancel);
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('blur', handleCancel);
    };
  }

  return {
    grid,
    preview,
    draggedItem,
    project,
    start,
    end: () => finish(true),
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

    const preview = (next: number) => {
      if (slot === next) return;
      capturePositions(tree, sourceRow, 'vertical');
      slot = next;
      setOrder(next === sourceIndex ? undefined : new Map(slots.map((entry, index) =>
        [entry.id, boardDragOrder(index, sourceIndex, next)])));
    };

    function targetAt({ clientX: x, clientY: y }: PointerEvent) {
      const bounds = tree.getBoundingClientRect();
      if (x < bounds.left || x > bounds.right) return sourceIndex;
      return stableVerticalSlot(slots, y - bounds.top, slot);
    }

    const move = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (next.buttons === 0 || !sourceRow.isConnected) { stop(); return; }
      if (sourceIndex < 0) {
        if (Math.hypot(next.clientX - clientX, next.clientY - clientY) < DRAG_THRESHOLD_PX) return;
        slots = Array.from(tree.children).flatMap(child => child instanceof HTMLElement && child.dataset.projectRowId
          ? [measureDragSlot(child, child.dataset.projectRowId)] : []);
        sourceIndex = slots.findIndex(entry => entry.id === projectId);
        if (sourceIndex < 0) { stop(); return; }
        slot = sourceIndex;
        setDocumentDragging(true);
        setSource(projectId);
      }
      next.preventDefault();
      pointer.current = { x: next.clientX, y: next.clientY, pointerId };
      preview(targetAt(next));
    };
    const up = (next: PointerEvent) => {
      if (next.pointerId !== pointerId) return;
      if (sourceIndex < 0) { stop(); return; }
      suppressNextClick();
      const targetIndex = sourceRow.isConnected ? targetAt(next) : sourceIndex;
      const target = slots[targetIndex];
      if (!target || targetIndex === sourceIndex) { stop(); return; }
      preview(targetIndex);
      stop(true);
      saving.current = true;
      const clearOrder = () => {
        saving.current = false;
        setOrder(undefined);
      };
      void onMove(projectId, target.id, targetIndex > sourceIndex ? 'after' : 'before').then(clearOrder, clearOrder);
    };
    const abort = () => stop();
    const cancelPointer = (next: PointerEvent) => { if (next.pointerId === pointerId) stop(); };
    const newPress = (next: PointerEvent) => {
      if (next !== nativeEvent && next.button === 0 && next.isPrimary !== false) stop();
    };
    const key = (next: KeyboardEvent) => { if (next.key === 'Escape') stop(); };
    const nativeDrag = (next: DragEvent) => { next.preventDefault(); stop(); };
    function stop(settled = false) {
      window.removeEventListener('pointermove', move, true);
      window.removeEventListener('pointerup', up, true);
      window.removeEventListener('pointercancel', cancelPointer, true);
      window.removeEventListener('pointerdown', newPress, true);
      window.removeEventListener('keydown', key, true);
      window.removeEventListener('contextmenu', abort, true);
      window.removeEventListener('dragstart', nativeDrag, true);
      window.removeEventListener('blur', abort);
      cancel.current = undefined;
      if (sourceIndex < 0) return;
      if (!settled) preview(sourceIndex);
      setDocumentDragging(false);
      setSource(undefined);
      pointer.current = undefined;
    }

    window.addEventListener('pointermove', move, true);
    window.addEventListener('pointerup', up, true);
    window.addEventListener('pointercancel', cancelPointer, true);
    window.addEventListener('pointerdown', newPress, true);
    window.addEventListener('keydown', key, true);
    window.addEventListener('contextmenu', abort, true);
    window.addEventListener('dragstart', nativeDrag, true);
    window.addEventListener('blur', abort);
    cancel.current = abort;
  }

  return { source, order, pointer, start, end: () => cancel.current?.() };
}
