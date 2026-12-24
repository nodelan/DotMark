import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export interface TreeConnectorLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  leftClipped?: boolean;
  rightClipped?: boolean;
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

function sameConnector(a: TreeConnectorLine | null, b: TreeConnectorLine | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x1 === b.x1
    && a.y1 === b.y1
    && a.x2 === b.x2
    && a.y2 === b.y2
    && a.leftClipped === b.leftClipped
    && a.rightClipped === b.rightClipped;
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
  leftAttr,
  rightAttr,
  layoutKey,
}: {
  stageRef: RefObject<HTMLDivElement | null>;
  leftBodyRef: RefObject<HTMLDivElement | null>;
  rightBodyRef: RefObject<HTMLDivElement | null>;
  selectedId: string | undefined;
  leftAttr: string;
  rightAttr: string;
  layoutKey: string;
}) {
  const [connector, setConnector] = useState<TreeConnectorLine | null>(null);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const rafCancelRef = useRef<(() => void) | null>(null);
  const scrollCancelRef = useRef<(() => void) | null>(null);

  const recomputeNow = useCallback(() => {
    const activeId = selectedIdRef.current;
    const stage = stageRef.current;
    const leftBody = leftBodyRef.current;
    const rightBody = rightBodyRef.current;
    if (!activeId || !stage || !leftBody || !rightBody) {
      setConnector(prev => (prev === null ? prev : null));
      return;
    }

    const escaped = escapeAttrValue(activeId);
    const leftEl = stage.querySelector<HTMLElement>(`[${leftAttr}="${escaped}"]`);
    const rightEl = stage.querySelector<HTMLElement>(`[${rightAttr}="${escaped}"]`);
    if (!leftEl || !rightEl) {
      setConnector(prev => (prev === null ? prev : null));
      return;
    }

    const stageRect = stage.getBoundingClientRect();
    const leftBodyRect = leftBody.getBoundingClientRect();
    const rightBodyRect = rightBody.getBoundingClientRect();
    const leftPaneRect = leftBody.closest<HTMLElement>('.ai-folder-pane')?.getBoundingClientRect() ?? leftBodyRect;
    const rightPaneRect = rightBody.closest<HTMLElement>('.ai-folder-pane')?.getBoundingClientRect() ?? rightBodyRect;
    const leftRect = leftEl.getBoundingClientRect();
    const rightRect = rightEl.getBoundingClientRect();

    if (stageRect.width === 0 || leftRect.height === 0 || rightRect.height === 0) {
      setConnector(prev => (prev === null ? prev : null));
      return;
    }

    const rawY1 = leftRect.top + leftRect.height / 2;
    const rawY2 = rightRect.top + rightRect.height / 2;
    const leftMinY = leftBodyRect.top + 6;
    const leftMaxY = Math.max(leftMinY, leftBodyRect.bottom - 6);
    const rightMinY = rightBodyRect.top + 6;
    const rightMaxY = Math.max(rightMinY, rightBodyRect.bottom - 6);

    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    const next: TreeConnectorLine = {
      x1: leftPaneRect.right - stageRect.left,
      y1: clamp(rawY1, leftMinY, leftMaxY) - stageRect.top,
      x2: rightPaneRect.left - stageRect.left,
      y2: clamp(rawY2, rightMinY, rightMaxY) - stageRect.top,
      leftClipped: rawY1 < leftMinY || rawY1 > leftMaxY,
      rightClipped: rawY2 < rightMinY || rawY2 > rightMaxY,
    };

    setConnector(prev => (sameConnector(prev, next) ? prev : next));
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
  }, [recomputeNow, selectedId, layoutKey]);

  useEffect(() => () => {
    rafCancelRef.current?.();
    rafCancelRef.current = null;
    scrollCancelRef.current?.();
    scrollCancelRef.current = null;
  }, []);

  useEffect(() => {
    if (!selectedId) return;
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
  }, [leftBodyRef, recompute, rightBodyRef, selectedId, stageRef]);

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

  return { connector, recompute, scrollCounterpartIntoView };
}
