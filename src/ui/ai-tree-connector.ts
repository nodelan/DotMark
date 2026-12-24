import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from 'react';

export interface TreeConnectorLine {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  active?: boolean;
  dimmed?: boolean;
  leftClipped?: boolean;
  rightClipped?: boolean;
}

export interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface RightPaneDragState {
  ids: string[];
  label: string;
  x: number;
  y: number;
  overTargetKey?: string;
}

export function computeTreeMultiSelect(
  current: ReadonlySet<string>,
  anchorId: string | undefined,
  clickedId: string,
  orderedIds: readonly string[],
  mode: 'single' | 'toggle' | 'range',
): Set<string> {
  if (mode === 'single') return new Set([clickedId]);
  if (mode === 'toggle') {
    const next = new Set(current);
    if (next.has(clickedId)) next.delete(clickedId);
    else next.add(clickedId);
    return next;
  }
  const anchorIndex = anchorId ? orderedIds.indexOf(anchorId) : -1;
  const targetIndex = orderedIds.indexOf(clickedId);
  if (anchorIndex === -1 || targetIndex === -1) return new Set([...current, clickedId]);
  const [start, end] = anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
  const next = new Set(current);
  for (let i = start; i <= end; i += 1) next.add(orderedIds[i]!);
  return next;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function sameConnector(a: TreeConnectorLine, b: TreeConnectorLine): boolean {
  return a.id === b.id
    && a.x1 === b.x1
    && a.y1 === b.y1
    && a.x2 === b.x2
    && a.y2 === b.y2
    && a.active === b.active
    && a.dimmed === b.dimmed
    && a.leftClipped === b.leftClipped
    && a.rightClipped === b.rightClipped;
}

function sameConnectorList(a: readonly TreeConnectorLine[], b: readonly TreeConnectorLine[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameConnector(a[i]!, b[i]!)) return false;
  }
  return true;
}

function scheduleNextFrame(cb: () => void): () => void {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    const id = globalThis.requestAnimationFrame(cb);
    return () => globalThis.cancelAnimationFrame?.(id);
  }
  const id = globalThis.setTimeout(cb, 0);
  return () => globalThis.clearTimeout(id);
}

export function useTreeConnector({
  stageRef,
  leftBodyRef,
  rightBodyRef,
  selectedId,
  selectedIds,
  hoveredId,
  leftAttr,
  rightAttr,
  layoutKey,
}: {
  stageRef: RefObject<HTMLDivElement | null>;
  leftBodyRef: RefObject<HTMLDivElement | null>;
  rightBodyRef: RefObject<HTMLDivElement | null>;
  selectedId: string | undefined;
  selectedIds?: ReadonlySet<string>;
  hoveredId?: string;
  leftAttr: string;
  rightAttr: string;
  layoutKey: string;
}) {
  const [connectors, setConnectors] = useState<TreeConnectorLine[]>([]);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const selectedIdsRef = useRef(selectedIds);
  selectedIdsRef.current = selectedIds;
  const hoveredIdRef = useRef(hoveredId);
  hoveredIdRef.current = hoveredId;
  const rafCancelRef = useRef<(() => void) | null>(null);
  const scrollCancelRef = useRef<(() => void) | null>(null);

  const selectionSignature = selectedIds && selectedIds.size > 0
    ? `${selectedId ?? ''}|${hoveredId ?? ''}|${[...selectedIds].join(',')}`
    : `${selectedId ?? ''}|${hoveredId ?? ''}`;

  const recomputeNow = useCallback(() => {
    const activeId = selectedIdRef.current;
    const rawSet = selectedIdsRef.current;
    const currentHover = hoveredIdRef.current;
    const targetIds = rawSet && rawSet.size > 0
      ? [...rawSet]
      : (activeId ? [activeId] : []);
    const focusId = currentHover && targetIds.includes(currentHover) ? currentHover : activeId;
    // Draw the active/hovered connector last so it sits on top in SVG order.
    if (focusId && targetIds.length > 1) {
      const idx = targetIds.indexOf(focusId);
      if (idx >= 0 && idx < targetIds.length - 1) {
        targetIds.splice(idx, 1);
        targetIds.push(focusId);
      }
    }

    const stage = stageRef.current;
    const leftBody = leftBodyRef.current;
    const rightBody = rightBodyRef.current;
    if (targetIds.length === 0 || !stage || !leftBody || !rightBody) {
      setConnectors(prev => (prev.length === 0 ? prev : []));
      return;
    }

    const stageRect = stage.getBoundingClientRect();
    const leftBodyRect = leftBody.getBoundingClientRect();
    const rightBodyRect = rightBody.getBoundingClientRect();
    if (stageRect.width === 0) {
      setConnectors(prev => (prev.length === 0 ? prev : []));
      return;
    }

    const leftPaneRect = leftBody.closest<HTMLElement>('.ai-folder-pane')?.getBoundingClientRect() ?? leftBodyRect;
    const rightPaneRect = rightBody.closest<HTMLElement>('.ai-folder-pane')?.getBoundingClientRect() ?? rightBodyRect;
    const leftMinY = leftBodyRect.top + 6;
    const leftMaxY = Math.max(leftMinY, leftBodyRect.bottom - 6);
    const rightMinY = rightBodyRect.top + 6;
    const rightMaxY = Math.max(rightMinY, rightBodyRect.bottom - 6);
    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    const isDense = targetIds.length > 8;
    const hasHoveredFocus = Boolean(currentHover && targetIds.includes(currentHover));

    const next: TreeConnectorLine[] = [];
    for (const id of targetIds) {
      const escaped = escapeAttrValue(id);
      const leftEl = stage.querySelector<HTMLElement>(`[${leftAttr}="${escaped}"]`);
      const rightEl = stage.querySelector<HTMLElement>(`[${rightAttr}="${escaped}"]`);
      if (!leftEl || !rightEl) continue;
      const leftRect = leftEl.getBoundingClientRect();
      const rightRect = rightEl.getBoundingClientRect();
      if (leftRect.height === 0 || rightRect.height === 0) continue;

      const rawY1 = leftRect.top + leftRect.height / 2;
      const rawY2 = rightRect.top + rightRect.height / 2;
      const leftClipped = rawY1 < leftMinY || rawY1 > leftMaxY;
      const rightClipped = rawY2 < rightMinY || rawY2 > rightMaxY;
      const isActive = id === focusId || targetIds.length === 1;
      // Avoid dense clutter when both ends of a non-active line are scrolled off-screen.
      if (targetIds.length > 1 && !isActive && leftClipped && rightClipped) continue;
      const dimmed = !isActive && (hasHoveredFocus || (isDense && (leftClipped || rightClipped)));

      next.push({
        id,
        x1: leftPaneRect.right - stageRect.left,
        y1: clamp(rawY1, leftMinY, leftMaxY) - stageRect.top,
        x2: rightPaneRect.left - stageRect.left,
        y2: clamp(rawY2, rightMinY, rightMaxY) - stageRect.top,
        active: isActive,
        dimmed,
        leftClipped,
        rightClipped,
      });
    }

    setConnectors(prev => (sameConnectorList(prev, next) ? prev : next));
  }, [leftAttr, leftBodyRef, rightAttr, rightBodyRef, stageRef]);

  const recompute = useCallback(() => {
    if (rafCancelRef.current) return;
    rafCancelRef.current = scheduleNextFrame(() => {
      rafCancelRef.current = null;
      recomputeNow();
    });
  }, [recomputeNow]);

  useLayoutEffect(() => {
    rafCancelRef.current?.();
    rafCancelRef.current = null;
    recomputeNow();
  }, [recomputeNow, selectionSignature, layoutKey]);

  useEffect(() => () => {
    rafCancelRef.current?.();
    rafCancelRef.current = null;
    scrollCancelRef.current?.();
    scrollCancelRef.current = null;
  }, []);

  useEffect(() => {
    if (!selectionSignature) return;
    const onResize = () => recompute();
    window.addEventListener('resize', onResize);

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => recompute());
      if (stageRef.current) observer.observe(stageRef.current);
      if (leftBodyRef.current) observer.observe(leftBodyRef.current);
      if (rightBodyRef.current) observer.observe(rightBodyRef.current);
    }

    return () => {
      window.removeEventListener('resize', onResize);
      observer?.disconnect();
    };
  }, [leftBodyRef, recompute, rightBodyRef, selectionSignature, stageRef]);

  const scrollCounterpartIntoView = useCallback((id: string, side: 'left' | 'right') => {
    scrollCancelRef.current?.();
    scrollCancelRef.current = scheduleNextFrame(() => {
      scrollCancelRef.current = null;
      if (selectedIdRef.current !== id) return;
      const stage = stageRef.current;
      if (!stage) return;
      const escaped = escapeAttrValue(id);
      const attr = side === 'left' ? rightAttr : leftAttr;
      const counterpart = stage.querySelector<HTMLElement>(`[${attr}="${escaped}"]`);
      if (counterpart && typeof counterpart.scrollIntoView === 'function') {
        counterpart.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
      recomputeNow();
    });
  }, [leftAttr, recomputeNow, rightAttr, stageRef]);

  const connector = connectors.find(line => line.active) ?? connectors[connectors.length - 1] ?? null;
  return { connectors, connector, recompute, scrollCounterpartIntoView };
}

export function usePaneMarqueeSelect({
  paneRef,
  rowAttr,
  baseSelectedIds,
  disabled = false,
  onSelectChange,
}: {
  paneRef: RefObject<HTMLDivElement | null>;
  rowAttr: string;
  baseSelectedIds?: ReadonlySet<string>;
  disabled?: boolean;
  onSelectChange: (ids: string[], lastSelectedId: string | undefined, finished: boolean) => void;
}) {
  const [marquee, setMarquee] = useState<MarqueeRect | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const onSelectRef = useRef(onSelectChange);
  onSelectRef.current = onSelectChange;
  const baseSelectedRef = useRef(baseSelectedIds);
  baseSelectedRef.current = baseSelectedIds;

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, input, a, [role="checkbox"]')) return;
    const pane = paneRef.current;
    if (!pane) return;

    const startClientX = event.clientX;
    const startClientY = event.clientY;
    const initialPaneRect = pane.getBoundingClientRect();
    const startScrollLeft = pane.scrollLeft || 0;
    const startScrollTop = pane.scrollTop || 0;
    const startContentX = startClientX - initialPaneRect.left + startScrollLeft;
    const startContentY = startClientY - initialPaneRect.top + startScrollTop;
    const additive = Boolean(event.metaKey || event.ctrlKey || event.shiftKey);
    const initialIds = additive && baseSelectedRef.current ? [...baseSelectedRef.current] : [];
    let active = false;
    let lastMergedIds: string[] = initialIds;
    let lastAnchorId: string | undefined;

    const computeHits = (clientX: number, clientY: number) => {
      const paneRect = pane.getBoundingClientRect();
      if (paneRect.height > 0 && typeof pane.scrollTop === 'number') {
        if (clientY < paneRect.top + 32) pane.scrollTop = Math.max(0, pane.scrollTop - 14);
        else if (clientY > paneRect.bottom - 32) pane.scrollTop += 14;
      }
      const scrollLeft = pane.scrollLeft || 0;
      const scrollTop = pane.scrollTop || 0;
      const curContentX = clientX - paneRect.left + scrollLeft;
      const curContentY = clientY - paneRect.top + scrollTop;
      const boxLeft = Math.min(startContentX, curContentX);
      const boxRight = Math.max(startContentX, curContentX);
      const boxTop = Math.min(startContentY, curContentY);
      const boxBottom = Math.max(startContentY, curContentY);

      setMarquee({
        left: Math.max(0, boxLeft),
        top: Math.max(0, boxTop),
        width: Math.max(2, boxRight - boxLeft),
        height: Math.max(2, boxBottom - boxTop),
      });

      const rows = pane.querySelectorAll<HTMLElement>(`[${rowAttr}]`);
      const hits: string[] = [];
      for (const row of rows) {
        const id = row.getAttribute(rowAttr);
        if (!id) continue;
        const rect = row.getBoundingClientRect();
        if (rect.height === 0) continue;
        const rowLeft = rect.left - paneRect.left + scrollLeft;
        const rowRight = rect.right - paneRect.left + scrollLeft;
        const rowTop = rect.top - paneRect.top + scrollTop;
        const rowBottom = rect.bottom - paneRect.top + scrollTop;
        const overlapsY = rowBottom >= boxTop && rowTop <= boxBottom;
        const overlapsX = rowRight >= boxLeft && rowLeft <= boxRight;
        if (overlapsY && (overlapsX || Math.abs(curContentY - startContentY) >= 8)) {
          hits.push(id);
        }
      }
      const draggingUp = curContentY < startContentY;
      const merged = additive ? [...new Set([...initialIds, ...hits])] : hits;
      lastMergedIds = merged;
      lastAnchorId = hits.length > 0
        ? (draggingUp ? hits[0] : hits[hits.length - 1])
        : (merged.length > 0 ? merged[merged.length - 1] : undefined);
      return { merged, anchorId: lastAnchorId };
    };

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startClientX;
      const dy = moveEvent.clientY - startClientY;
      if (!active && Math.hypot(dx, dy) < 6) return;
      if (!active) {
        active = true;
        suppressClickRef.current = true;
      }
      moveEvent.preventDefault();
      const { merged, anchorId } = computeHits(moveEvent.clientX, moveEvent.clientY);
      onSelectRef.current(merged, anchorId, false);
    };

    const onStop = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onStop);
      window.removeEventListener('pointercancel', onStop);
      cleanupRef.current = null;
      if (active) {
        setMarquee(null);
        if (lastMergedIds.length > 0) onSelectRef.current(lastMergedIds, lastAnchorId, true);
        globalThis.setTimeout(() => { suppressClickRef.current = false; }, 0);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onStop);
    window.addEventListener('pointercancel', onStop);
    cleanupRef.current = onStop;
  }, [disabled, paneRef, rowAttr]);

  const consumeSuppressedClick = useCallback(() => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    return true;
  }, []);

  return { marquee, handlePointerDown, consumeSuppressedClick };
}

function resolveDropTargetKey(pane: HTMLElement, clientX: number, clientY: number): string | undefined {
  if (typeof document.elementsFromPoint === 'function') {
    const stack = document.elementsFromPoint(clientX, clientY);
    for (const el of stack) {
      if (!(el instanceof Element) || !pane.contains(el)) continue;
      const target = el.closest<HTMLElement>('[data-drop-target-key]');
      if (target && pane.contains(target)) {
        const key = target.getAttribute('data-drop-target-key');
        if (key) return key;
      }
    }
  }
  const candidates = pane.querySelectorAll<HTMLElement>('[data-drop-target-key]');
  let matched: string | undefined;
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
      const key = el.getAttribute('data-drop-target-key');
      if (key) matched = key;
    }
  }
  return matched;
}

export function useRightPaneMultiDrag({
  paneRef,
  disabled = false,
  onDrop,
}: {
  paneRef: RefObject<HTMLDivElement | null>;
  disabled?: boolean;
  onDrop: (ids: string[], targetKey: string) => void;
}) {
  const [dragState, setDragState] = useState<RightPaneDragState | null>(null);
  const suppressClickRef = useRef(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const onDropRef = useRef(onDrop);
  onDropRef.current = onDrop;

  useEffect(() => () => {
    cleanupRef.current?.();
    cleanupRef.current = null;
  }, []);

  const startRowDrag = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    itemId: string,
    label: string,
    selectedIds: ReadonlySet<string>,
  ) => {
    if (disabled || event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('button, input, a, [role="checkbox"]')) return;
    const pane = paneRef.current;
    if (!pane) return;

    cleanupRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    const dragIds = selectedIds.has(itemId) && selectedIds.size > 1 ? [...selectedIds] : [itemId];
    let active = false;
    let latestOverKey: string | undefined;

    const finish = (commit: boolean) => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      cleanupRef.current = null;
      if (active) {
        delete document.documentElement.dataset.dotmarkDragging;
        setDragState(null);
        if (commit && latestOverKey) onDropRef.current(dragIds, latestOverKey);
        globalThis.setTimeout(() => { suppressClickRef.current = false; }, 0);
      }
    };

    const onMove = (moveEvent: PointerEvent) => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!active && Math.hypot(dx, dy) < 6) return;
      if (!active) {
        active = true;
        suppressClickRef.current = true;
        document.documentElement.dataset.dotmarkDragging = 'true';
      }
      moveEvent.preventDefault();
      const paneRect = pane.getBoundingClientRect();
      if (paneRect.height > 0) {
        if (moveEvent.clientY < paneRect.top + 36) pane.scrollTop = Math.max(0, pane.scrollTop - 14);
        else if (moveEvent.clientY > paneRect.bottom - 36) pane.scrollTop += 14;
      }
      latestOverKey = resolveDropTargetKey(pane, moveEvent.clientX, moveEvent.clientY);
      setDragState({
        ids: dragIds,
        label,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
        overTargetKey: latestOverKey,
      });
    };

    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== 'Escape' || !active) return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      finish(false);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
    cleanupRef.current = () => finish(false);
  }, [disabled, paneRef]);

  const consumeSuppressedClick = useCallback(() => {
    if (!suppressClickRef.current) return false;
    suppressClickRef.current = false;
    return true;
  }, []);

  return { dragState, startRowDrag, consumeSuppressedClick };
}
