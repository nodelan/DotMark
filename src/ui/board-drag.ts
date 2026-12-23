import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Item } from '../core/db/types';

export type DragAxis = 'grid' | 'vertical';
type CardFrame = { offsetX: number; offsetY: number; cardLeft: number; cardTop: number; cardWidth: number; cardHeight: number };
export type DragPointerFrame = CardFrame & { x: number; y: number; inSidebar: boolean };

type Slot = { id: string; left: number; right: number; top: number; bottom: number };
type Preview = { id: string; ids: string[]; slot: number; placeholder: boolean };
export const DASHBOARD_DROP = Symbol('dashboard');
type ProjectDrop = string | null | typeof DASHBOARD_DROP;
export type GroupPlacement = { targetId: string; direction: 'before' | 'after' };
type PendingSession = CardFrame & {
  pointerId: number; startX: number; startY: number; item: Item; ids: string[]; canReorder: boolean; sourceElement: HTMLElement;
};
export type ContainerMetrics = { rect: () => DOMRect; scrollLeft: () => number; scrollTop: () => number; dispose: () => void };
type CachedGroupMetrics = { grid: HTMLElement; metrics: ContainerMetrics; slots: Slot[] };
type ActiveSession = PendingSession & {
  sourceGrid: HTMLElement; sourceGroupId: string | null | undefined;
  slots: Slot[]; source: number; slot: number; project: ProjectDrop | undefined;
  groupDrop: string | null | undefined; groupPlacement: GroupPlacement | undefined;
  lastInSidebar: boolean; metrics: ContainerMetrics; groupCache: Map<HTMLElement, CachedGroupMetrics | null>;
};

export interface PointerDragSessionOptions {
  pointerId: number; startX: number; startY: number; thresholdPx?: number; capture?: boolean;
  initialEvent?: Event; abortOnSecondaryInterrupt?: boolean; abortOnLifecycle?: boolean;
  captureTarget?: HTMLElement; deferFirstFrame?: boolean;
  onActivate: (event: PointerEvent) => boolean; onPointerMove?: (event: PointerEvent) => void;
  onMoveThrottled?: (event: PointerEvent) => void; onMoveFrame: (event: PointerEvent) => void;
  onDrop: (event: PointerEvent) => void; onAbort: () => void;
}

export const DRAG_THRESHOLD_PX = 4;
const DEFAULT_IGNORE_SELECTOR = 'input, textarea, select, .board-card-actions, .board-inline-actions, .board-status, .board-note-preview, .board-select-button, .pin-actions, .pin-reorder, .board-group-header';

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
  globalThis.setTimeout(() => view.removeEventListener('click', stop, { capture: true }), 120);
}

export function elementsAtPoint(x: number, y: number): Element[] {
  if (typeof document === 'undefined') return [];
  if (typeof document.elementsFromPoint === 'function') return document.elementsFromPoint(x, y);
  const single = typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null;
  return single ? [single] : [];
}

const distanceToRange = (point: number, start: number, end: number) => Math.max(start - point, point - end, 0);

export function verticalSlotAt(slots: Pick<Slot, 'top' | 'bottom'>[], y: number): number {
  let index = -1;
  let best = Infinity;
  slots.forEach((slot, i) => {
    const distance = distanceToRange(y, slot.top, slot.bottom);
    if (distance < best) { index = i; best = distance; }
  });
  return index;
}

export function stableVerticalSlot(slots: Pick<Slot, 'top' | 'bottom'>[], y: number, current: number) {
  const candidate = verticalSlotAt(slots, y);
  const active = slots[current];
  if (!active || candidate === current) return candidate;
  const dir = Math.sign(candidate - current);
  const next = slots[current + dir];
  if (!next) return candidate;
  const boundary = candidate > current ? (active.bottom + next.top) / 2 : (next.bottom + active.top) / 2;
  return dir * (y - boundary) < 8 ? current : candidate;
}

export function boardSlotAt(slots: Slot[], x: number, y: number) {
  let index = -1;
  let bestRow = Infinity;
  let bestColumn = Infinity;
  slots.forEach((slot, i) => {
    const row = distanceToRange(y, slot.top, slot.bottom);
    const col = distanceToRange(x, slot.left, slot.right);
    if (row < bestRow || (row === bestRow && col < bestColumn)) { index = i; bestRow = row; bestColumn = col; }
  });
  return index;
}

export function boardDragOrder(index: number, source: number, slot: number) {
  if (index === source) return slot;
  if (source < index && index <= slot) return index - 1;
  if (slot <= index && index < source) return index + 1;
  return index;
}

export const measureDragSlot = (row: HTMLElement, id: string): Slot => ({
  id, top: row.offsetTop, bottom: row.offsetTop + row.offsetHeight,
  left: row.offsetLeft, right: row.offsetLeft + row.offsetWidth,
});

export function createContainerMetrics(element: HTMLElement): ContainerMetrics {
  let rect: DOMRect | undefined;
  let scrollLeft: number | undefined;
  let scrollTop: number | undefined;
  const invalidate = () => { rect = scrollLeft = scrollTop = undefined; };
  window.addEventListener('scroll', invalidate, { capture: true, passive: true });
  window.addEventListener('resize', invalidate, { passive: true });
  return {
    rect: () => (rect ??= element.getBoundingClientRect()),
    scrollLeft: () => (scrollLeft ??= element.scrollLeft || 0),
    scrollTop: () => (scrollTop ??= element.scrollTop || 0),
    dispose: () => {
      window.removeEventListener('scroll', invalidate, { capture: true });
      window.removeEventListener('resize', invalidate);
    },
  };
}

export function startPointerDragSession({
  pointerId, startX, startY, thresholdPx = DRAG_THRESHOLD_PX, capture = false, initialEvent,
  abortOnSecondaryInterrupt = false, abortOnLifecycle = false, captureTarget, deferFirstFrame = false,
  onActivate, onPointerMove, onMoveThrottled, onMoveFrame, onDrop, onAbort,
}: PointerDragSessionOptions): () => void {
  let active = false;
  let ended = false;
  let rafId: number | undefined;
  let pendingMove: PointerEvent | undefined;
  const getRaf = () => (typeof globalThis.requestAnimationFrame === 'function' ? globalThis.requestAnimationFrame : undefined);
  const listeners: Array<[EventTarget, string, EventListener, boolean]> = [];
  const bind = (target: EventTarget, type: string, listener: EventListener, cap = capture) => {
    listeners.push([target, type, listener, cap]);
    target.addEventListener(type, listener, cap);
  };

  const teardown = () => {
    if (ended) return false;
    ended = true;
    if (rafId !== undefined) { globalThis.cancelAnimationFrame?.(rafId); rafId = undefined; }
    pendingMove = undefined;
    for (const [target, type, listener, cap] of listeners) target.removeEventListener(type, listener, cap);
    if (captureTarget?.hasPointerCapture?.(pointerId)) captureTarget.releasePointerCapture(pointerId);
    return true;
  };
  const abort = () => { if (teardown()) onAbort(); };

  const scheduleFrame = () => {
    const raf = getRaf();
    if (ended || !active || !raf || rafId !== undefined) return;
    let ranSync = false;
    const id = raf(() => {
      ranSync = true;
      rafId = undefined;
      if (ended || !active) return;
      const next = pendingMove;
      pendingMove = undefined;
      if (!next) return;
      onMoveFrame(next);
      if (!deferFirstFrame) scheduleFrame();
    });
    if (!ranSync && !ended) rafId = id;
  };

  const dispatchFrame = (event: PointerEvent, justActivated: boolean) => {
    if (!getRaf()) { onMoveFrame(event); return; }
    if (deferFirstFrame) { pendingMove = event; scheduleFrame(); return; }
    if (justActivated || rafId === undefined) { onMoveFrame(event); scheduleFrame(); return; }
    pendingMove = event;
    onMoveThrottled?.(event);
  };

  const handleMove = (event: PointerEvent) => {
    if (ended || event.pointerId !== pointerId) return;
    if (event.buttons === 0 || (captureTarget && !captureTarget.isConnected)) { abort(); return; }
    const justActivated = !active;
    if (justActivated) {
      if (Math.hypot(event.clientX - startX, event.clientY - startY) < thresholdPx) return;
      if (!onActivate(event)) { abort(); return; }
      active = true;
    }
    event.preventDefault();
    onPointerMove?.(event);
    dispatchFrame(event, justActivated);
  };

  const handleUp = (event: PointerEvent) => {
    if (ended || event.pointerId !== pointerId) return;
    if (!active) { abort(); return; }
    const finalMove = pendingMove;
    if (!teardown()) return;
    if (!deferFirstFrame && finalMove) onMoveFrame(finalMove);
    onDrop(event);
  };

  bind(window, 'pointermove', handleMove as EventListener);
  bind(window, 'pointerup', handleUp as EventListener);
  bind(window, 'pointercancel', (e => {
    if (abortOnSecondaryInterrupt || (e as PointerEvent).pointerId === pointerId) abort();
  }) as EventListener);
  bind(window, 'keydown', (e => { if ((e as KeyboardEvent).key === 'Escape') abort(); }) as EventListener);
  bind(window, 'blur', abort, false);
  if (abortOnSecondaryInterrupt) {
    bind(window, 'pointerdown', (e => {
      const pe = e as PointerEvent;
      if (pe !== initialEvent && pe.button === 0 && pe.isPrimary !== false) abort();
    }) as EventListener);
    bind(window, 'contextmenu', abort);
    bind(window, 'dragstart', (e => { e.preventDefault(); abort(); }) as EventListener);
  }
  if (abortOnLifecycle) {
    bind(window, 'pagehide', abort, false);
    if (typeof document !== 'undefined') bind(document, 'visibilitychange', () => { if (document.hidden) abort(); }, false);
  }
  if (captureTarget) {
    bind(captureTarget, 'lostpointercapture', (e => {
      if (e.target === captureTarget && (e as PointerEvent).pointerId === pointerId) abort();
    }) as EventListener, false);
  }
  return abort;
}

export function useSiblingDragFlip() {
  const snapshot = useRef<{
    list: HTMLElement; axis: DragAxis; positions: Map<HTMLElement, { top: number; left: number; x: number; y: number }>;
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
    const viewportHeight = typeof window !== 'undefined' ? (window.innerHeight || 0) : 0;
    const viewportWidth = typeof window !== 'undefined' ? (window.innerWidth || 0) : 0;
    const cullViewport = viewportHeight > 0 && viewportWidth > 0;

    // Phase 1: identify moved rows and cancel prior animations before reading fresh rects (no read/write thrash).
    const moved: Array<{ row: HTMLElement; from: { top: number; left: number; x: number; y: number } }> = [];
    for (const [row, from] of positions) {
      if (row.parentElement !== list || typeof row.animate !== 'function'
        || (row.offsetTop === from.top && (axis === 'vertical' || row.offsetLeft === from.left))) continue;
      moved.push({ row, from });
    }
    if (!moved.length) return;
    for (const { row } of moved) animations.current.get(row)?.cancel();

    // Phase 2: batch-read all layout rects together.
    const bounds = list.getBoundingClientRect();
    const pendingAnimations: Array<{ row: HTMLElement; x: number; y: number }> = [];
    for (const { row, from } of moved) {
      const current = row.getBoundingClientRect();
      if (cullViewport && current.width > 0 && current.height > 0) {
        const currentVisible = current.bottom >= -200 && current.top <= viewportHeight + 200;
        const fromTop = bounds.top + from.y;
        const fromVisible = fromTop + current.height >= -200 && fromTop <= viewportHeight + 200;
        if (!currentVisible && !fromVisible) continue;
      }
      const y = from.y - (current.top - bounds.top);
      const x = axis === 'grid' ? from.x - (current.left - bounds.left) : 0;
      if (x || y) pendingAnimations.push({ row, x, y });
    }

    // Phase 3: batch-start Web Animations together.
    for (const { row, x, y } of pendingAnimations) {
      const animation = row.animate(
        [{ transform: axis === 'grid' ? `translate(${x}px, ${y}px)` : `translateY(${y}px)` }, { transform: 'none' }],
        { duration: 180, easing: 'cubic-bezier(.2, 0, 0, 1)' },
      );
      if (animation) animations.current.set(row, animation);
    }
  });

  return useCallback((list: HTMLElement, source: HTMLElement | undefined, axis: DragAxis) => {
    const positions = new Map<HTMLElement, { top: number; left: number; x: number; y: number }>();
    const bounds = list.getBoundingClientRect();
    const viewportHeight = typeof window !== 'undefined' ? (window.innerHeight || 0) : 0;
    const viewportWidth = typeof window !== 'undefined' ? (window.innerWidth || 0) : 0;
    const cullViewport = viewportHeight > 0 && viewportWidth > 0;
    for (const row of list.children) {
      if (!(row instanceof HTMLElement) || row === source) continue;
      const visual = row.getBoundingClientRect();
      if (cullViewport && visual.width > 0 && visual.height > 0
        && (visual.bottom < -200 || visual.top > viewportHeight + 200)) continue;
      positions.set(row, { top: row.offsetTop, left: row.offsetLeft, x: visual.left - bounds.left, y: visual.top - bounds.top });
    }
    snapshot.current = { list, axis, positions };
  }, []);
}

const gridCards = (grid: HTMLElement) =>
  Array.from(grid.children).filter((node): node is HTMLElement => node instanceof HTMLElement && Boolean(node.dataset.cardId));

function measureSlots(grid: HTMLElement, axis: DragAxis) {
  const rowBottoms = new Map<number, number>();
  const slots = gridCards(grid).map(card => {
    const slot = measureDragSlot(card, card.dataset.cardId!);
    if (axis === 'grid') rowBottoms.set(slot.top, Math.max(rowBottoms.get(slot.top) ?? 0, slot.bottom));
    return slot;
  });
  return axis === 'vertical' ? slots : slots.map(slot => ({ ...slot, bottom: rowBottoms.get(slot.top) ?? slot.bottom }));
}

function parseGroupIdAttr(raw: string | undefined): string | null | undefined {
  if (raw === undefined) return undefined;
  return raw === 'ungrouped' ? null : raw;
}

function groupDropTargetInStack(stack: readonly Element[]): { groupId: string | null; element: HTMLElement } | undefined {
  for (const node of stack) {
    const target = node.closest<HTMLElement>('[data-group-drop]');
    if (!target) continue;
    const parsed = parseGroupIdAttr(target.dataset.groupDrop);
    if (parsed !== undefined) return { groupId: parsed, element: target };
  }
  return undefined;
}

export function groupDropTargetAt(x: number, y: number): { groupId: string | null; element: HTMLElement } | undefined {
  return groupDropTargetInStack(elementsAtPoint(x, y));
}

function getCachedGroupMetrics(container: HTMLElement, cache: Map<HTMLElement, CachedGroupMetrics | null>): CachedGroupMetrics | null {
  const existing = cache.get(container);
  if (existing !== undefined) {
    if (!existing || existing.grid.isConnected) return existing;
    existing.metrics.dispose();
  }
  const targetGrid = container.matches('.board-grid') ? container : container.querySelector<HTMLElement>('.board-grid');
  if (!targetGrid) {
    cache.set(container, null);
    return null;
  }
  const slots = measureSlots(targetGrid, 'grid');
  if (!slots.length) {
    cache.set(container, null);
    return null;
  }
  // If cards have layout dimensions (real DOM or offset* mocks), reuse cached offset slots + container rect metrics.
  const hasOffsetMetrics = slots.some(slot => slot.right > slot.left || slot.bottom > slot.top);
  if (!hasOffsetMetrics) {
    const cards = gridCards(targetGrid);
    const gridRect = targetGrid.getBoundingClientRect();
    const rowBottoms = new Map<number, number>();
    const rawSlots = cards.map(card => {
      const rect = card.getBoundingClientRect();
      const top = Math.round(rect.top - gridRect.top);
      const bottom = rect.bottom - gridRect.top;
      rowBottoms.set(top, Math.max(rowBottoms.get(top) ?? bottom, bottom));
      return {
        id: card.dataset.cardId!,
        left: rect.left - gridRect.left,
        right: rect.right - gridRect.left,
        top,
        bottom,
      };
    });
    const entry: CachedGroupMetrics = {
      grid: targetGrid,
      metrics: createContainerMetrics(targetGrid),
      slots: rawSlots.map(slot => ({ ...slot, bottom: rowBottoms.get(slot.top) ?? slot.bottom })),
    };
    cache.set(container, entry);
    return entry;
  }
  const entry: CachedGroupMetrics = { grid: targetGrid, metrics: createContainerMetrics(targetGrid), slots };
  cache.set(container, entry);
  return entry;
}

function groupPlacementAt(
  container: HTMLElement, x: number, y: number, cache: Map<HTMLElement, CachedGroupMetrics | null>,
): GroupPlacement | undefined {
  const cached = getCachedGroupMetrics(container, cache);
  if (!cached) return undefined;
  const bounds = cached.metrics.rect();
  const relX = x - bounds.left + cached.metrics.scrollLeft();
  const relY = y - bounds.top + cached.metrics.scrollTop();
  const index = boardSlotAt(cached.slots, relX, relY);
  const slot = cached.slots[index];
  if (!slot) return undefined;
  return { targetId: slot.id, direction: relX > (slot.left + slot.right) / 2 ? 'after' : 'before' };
}

function projectDropTargetInStack(stack: readonly Element[]): { projectId: ProjectDrop | undefined; inSidebar: boolean } {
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
  onReorder, onMove, onMoveGroup, onDragMove, axis = 'grid', ignoreSelector,
}: {
  onReorder: (ids: string[], target: string, direction: 'before' | 'after') => Promise<unknown>;
  onMove?: (ids: string[], project: ProjectDrop) => void;
  onMoveGroup?: (ids: string[], groupId: string | null, placement?: GroupPlacement) => Promise<unknown> | void;
  onDragMove?: (frame: DragPointerFrame) => void;
  axis?: DragAxis; ignoreSelector?: string;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const session = useRef<ActiveSession>(undefined);
  const stopSessionRef = useRef<(() => void) | undefined>(undefined);
  const cbRef = useRef({ onReorder, onMove, onMoveGroup, onDragMove, axis, ignoreSelector });
  cbRef.current = { onReorder, onMove, onMoveGroup, onDragMove, axis, ignoreSelector };
  const capturePositions = useSiblingDragFlip();
  const [preview, setPreview] = useState<Preview>();
  const [draggedItem, setDraggedItem] = useState<Item>();
  const [project, setProject] = useState<ProjectDrop>();
  const [groupDrop, setGroupDrop] = useState<string | null>();

  const disposeSession = (drag: ActiveSession | undefined) => {
    if (!drag) return;
    drag.metrics.dispose();
    for (const entry of drag.groupCache.values()) entry?.metrics.dispose();
    drag.groupCache.clear();
  };

  useEffect(() => () => {
    stopSessionRef.current?.();
    disposeSession(session.current);
    session.current = undefined;
    setDocumentDragging(false);
  }, []);

  function showSlot(drag: ActiveSession, slot: number) {
    if (slot < 0 || slot === drag.slot) return;
    capturePositions(drag.sourceGrid, drag.sourceElement, cbRef.current.axis);
    drag.slot = slot;
    setPreview({ id: drag.slots[drag.source]!.id, ids: drag.ids, slot, placeholder: true });
  }

  function clearActive(restore: boolean) {
    stopSessionRef.current = undefined;
    const drag = session.current;
    session.current = undefined;
    disposeSession(drag);
    setDocumentDragging(false);
    setProject(undefined);
    setGroupDrop(undefined);
    setDraggedItem(undefined);
    if (!drag || !restore) return;
    if (drag.slot !== drag.source && drag.sourceGrid.isConnected) capturePositions(drag.sourceGrid, drag.sourceElement, cbRef.current.axis);
    setPreview(undefined);
  }

  const emitDragMove = (a: ActiveSession, x: number, y: number, inSidebar: boolean) => cbRef.current.onDragMove?.({
    x, y, inSidebar, offsetX: a.offsetX, offsetY: a.offsetY,
    cardLeft: a.cardLeft, cardTop: a.cardTop, cardWidth: a.cardWidth, cardHeight: a.cardHeight,
  });

  function start(event: ReactPointerEvent<HTMLElement>, item: Item, options?: { ids?: string[]; canReorder?: boolean }) {
    if (event.button !== 0 || event.isPrimary === false) return;
    const selector = cbRef.current.ignoreSelector ?? DEFAULT_IGNORE_SELECTOR;
    if (!grid.current || (selector && event.target instanceof Element && event.target.closest(selector))) return;
    const ids = options?.ids?.includes(item.id) && options.ids.length > 0 ? options.ids : [item.id];
    const sourceElement = event.currentTarget;
    const bounds = sourceElement.getBoundingClientRect();
    const initial: PendingSession = {
      pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      offsetX: event.clientX - bounds.left, offsetY: event.clientY - bounds.top,
      cardLeft: bounds.left, cardTop: bounds.top, cardWidth: bounds.width, cardHeight: bounds.height,
      item, ids, canReorder: options?.canReorder ?? true, sourceElement,
    };

    stopSessionRef.current?.();
    stopSessionRef.current = startPointerDragSession({
      pointerId: initial.pointerId, startX: initial.startX, startY: initial.startY,
      capture: true, initialEvent: event.nativeEvent, abortOnSecondaryInterrupt: true, abortOnLifecycle: true,
      onActivate: () => {
        if (!grid.current) return false;
        const sourceGrid = (initial.sourceElement.closest<HTMLElement>('.board-grid') ?? grid.current);
        const cards = gridCards(sourceGrid);
        const slots = measureSlots(sourceGrid, cbRef.current.axis);
        const source = slots.findIndex(slot => slot.id === initial.item.id);
        if (source < 0) return false;
        const sourceGroupId = parseGroupIdAttr(sourceGrid.dataset.groupId);
        session.current = {
          ...initial, sourceGrid, sourceGroupId, slots, source, slot: source,
          project: undefined, groupDrop: undefined, groupPlacement: undefined, lastInSidebar: false,
          sourceElement: cards[source] ?? initial.sourceElement, metrics: createContainerMetrics(sourceGrid),
          groupCache: new Map(),
        };
        setDocumentDragging(true);
        setPreview({ id: initial.item.id, ids: initial.ids, slot: source, placeholder: initial.canReorder });
        setDraggedItem(initial.item);
        return true;
      },
      onMoveThrottled: e => { if (session.current) emitDragMove(session.current, e.clientX, e.clientY, session.current.lastInSidebar); },
      onMoveFrame: e => {
        const active = session.current;
        if (!active) return;
        const stack = elementsAtPoint(e.clientX, e.clientY);
        const { projectId, inSidebar } = projectDropTargetInStack(stack);
        active.lastInSidebar = inSidebar;
        emitDragMove(active, e.clientX, e.clientY, inSidebar);
        if (projectId !== undefined) {
          active.project = projectId;
          active.groupDrop = undefined;
          active.groupPlacement = undefined;
          setProject(projectId);
          setGroupDrop(undefined);
          if (active.canReorder) showSlot(active, active.source);
          return;
        }
        if (active.project !== undefined) { active.project = undefined; setProject(undefined); }
        if (active.sourceGroupId !== undefined) {
          const hitGroup = groupDropTargetInStack(stack);
          if (hitGroup && hitGroup.groupId !== active.sourceGroupId) {
            active.groupDrop = hitGroup.groupId;
            active.groupPlacement = active.canReorder ? groupPlacementAt(hitGroup.element, e.clientX, e.clientY, active.groupCache) : undefined;
            setGroupDrop(current => (current === hitGroup.groupId ? current : hitGroup.groupId));
            if (active.canReorder) showSlot(active, active.source);
            return;
          }
          if (active.groupDrop !== undefined) {
            active.groupDrop = undefined;
            active.groupPlacement = undefined;
            setGroupDrop(undefined);
          }
        }
        if (!active.canReorder || !active.sourceGrid.isConnected) return;
        const bounds = active.metrics.rect();
        const y = e.clientY - bounds.top + active.metrics.scrollTop();
        const nextSlot = cbRef.current.axis === 'vertical'
          ? verticalSlotAt(active.slots, y)
          : boardSlotAt(active.slots, e.clientX - bounds.left + active.metrics.scrollLeft(), y);
        showSlot(active, nextSlot);
      },
      onDrop: () => {
        const active = session.current;
        if (!active) { clearActive(true); return; }
        suppressNextClick();
        const { project: dropProject, groupDrop: dropGroup, groupPlacement, sourceGroupId, ids: draggedIds, canReorder: allowReorder, slot, source, slots } = active;
        if (dropProject !== undefined) { clearActive(true); cbRef.current.onMove?.(draggedIds, dropProject); return; }
        if (dropGroup !== undefined && dropGroup !== sourceGroupId) {
          clearActive(true);
          void cbRef.current.onMoveGroup?.(draggedIds, dropGroup, allowReorder ? groupPlacement : undefined);
          return;
        }
        const targetId = slots[slot]?.id;
        if (!allowReorder || slot === source || slot < 0 || !targetId || draggedIds.includes(targetId)) { clearActive(true); return; }
        const settled: Preview = { id: slots[source]!.id, ids: draggedIds, slot, placeholder: false };
        clearActive(false);
        setPreview(settled);
        const clearSettled = () => setPreview(current => (current === settled ? undefined : current));
        void Promise.resolve()
          .then(() => cbRef.current.onReorder(draggedIds, targetId, slot > source ? 'after' : 'before'))
          .then(clearSettled, clearSettled);
      },
      onAbort: () => clearActive(true),
    });
  }

  return {
    grid, preview, draggedItem, project, groupDrop, start,
    end: () => (stopSessionRef.current ? stopSessionRef.current() : clearActive(true)),
  };
}

export function useProjectOrderDrag(onMove: (source: string, target: string, direction: 'before' | 'after') => Promise<unknown>) {
  const cancel = useRef<() => void>(undefined);
  const saving = useRef(false);
  const onMoveRef = useRef(onMove);
  onMoveRef.current = onMove;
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
      setOrder(next === sourceIndex ? undefined : new Map(slots.map((entry, i) => [entry.id, boardDragOrder(i, sourceIndex, next)])));
    };
    const targetAt = ({ clientX: x, clientY: y }: PointerEvent) => {
      const bounds = metrics ? metrics.rect() : tree.getBoundingClientRect();
      return x < bounds.left || x > bounds.right ? sourceIndex : stableVerticalSlot(slots, y - bounds.top, slot);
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
      pointerId, startX: clientX, startY: clientY, capture: true, initialEvent: nativeEvent, abortOnSecondaryInterrupt: true,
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
      onPointerMove: next => { pointer.current = { x: next.clientX, y: next.clientY, pointerId }; },
      onMoveFrame: next => { if (!sourceRow.isConnected) cancel.current?.(); else preview(targetAt(next)); },
      onDrop: next => {
        suppressNextClick();
        const targetIndex = sourceRow.isConnected ? targetAt(next) : sourceIndex;
        const target = slots[targetIndex];
        if (!target || targetIndex === sourceIndex) { cleanupDrag(false); return; }
        preview(targetIndex);
        cleanupDrag(true);
        saving.current = true;
        const clearOrder = () => { saving.current = false; setOrder(undefined); };
        void Promise.resolve()
          .then(() => onMoveRef.current(projectId, target.id, targetIndex > sourceIndex ? 'after' : 'before'))
          .then(clearOrder, clearOrder);
      },
      onAbort: () => cleanupDrag(false),
    });
  }

  return { source, order, pointer, start, end: () => cancel.current?.() };
}
