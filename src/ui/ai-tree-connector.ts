import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

export interface TreeConnectorLine {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  leftClipped?: boolean;
  rightClipped?: boolean;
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

  const recompute = useCallback(() => {
    const activeId = selectedIdRef.current;
    const stage = stageRef.current;
    const leftBody = leftBodyRef.current;
    const rightBody = rightBodyRef.current;
    if (!activeId || !stage || !leftBody || !rightBody) {
      setConnector(null);
      return;
    }

    const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(activeId) : activeId.replace(/"/g, '\\"');
    const leftEl = stage.querySelector<HTMLElement>(`[${leftAttr}="${escaped}"]`);
    const rightEl = stage.querySelector<HTMLElement>(`[${rightAttr}="${escaped}"]`);
    if (!leftEl || !rightEl) {
      setConnector(null);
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
      setConnector(null);
      return;
    }

    const rawY1 = leftRect.top + leftRect.height / 2;
    const rawY2 = rightRect.top + rightRect.height / 2;
    const leftMinY = leftBodyRect.top + 6;
    const leftMaxY = Math.max(leftMinY, leftBodyRect.bottom - 6);
    const rightMinY = rightBodyRect.top + 6;
    const rightMaxY = Math.max(rightMinY, rightBodyRect.bottom - 6);

    const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
    const y1 = clamp(rawY1, leftMinY, leftMaxY) - stageRect.top;
    const y2 = clamp(rawY2, rightMinY, rightMaxY) - stageRect.top;
    const x1 = leftPaneRect.right - stageRect.left;
    const x2 = rightPaneRect.left - stageRect.left;

    setConnector({
      x1,
      y1,
      x2,
      y2,
      leftClipped: rawY1 < leftMinY || rawY1 > leftMaxY,
      rightClipped: rawY2 < rightMinY || rawY2 > rightMaxY,
    });
  }, [leftAttr, leftBodyRef, rightAttr, rightBodyRef, stageRef]);

  useLayoutEffect(() => {
    recompute();
  }, [recompute, selectedId, layoutKey]);

  useEffect(() => {
    if (!selectedId) return;
    const onResize = () => recompute();
    window.addEventListener('resize', onResize);

    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === 'function' && stageRef.current) {
      observer = new ResizeObserver(() => recompute());
      observer.observe(stageRef.current);
    }

    return () => {
      window.removeEventListener('resize', onResize);
      observer?.disconnect();
    };
  }, [recompute, selectedId, stageRef]);

  const scrollCounterpartIntoView = useCallback((id: string, side: 'left' | 'right') => {
    const schedule = typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame
      : (cb: () => void) => setTimeout(cb, 0);
    schedule(() => {
      if (selectedIdRef.current !== id) return;
      const stage = stageRef.current;
      if (!stage) return;
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(id) : id.replace(/"/g, '\\"');
      const attr = side === 'left' ? rightAttr : leftAttr;
      const counterpart = stage.querySelector<HTMLElement>(`[${attr}="${escaped}"]`);
      if (counterpart && typeof counterpart.scrollIntoView === 'function') {
        counterpart.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
      recompute();
    });
  }, [leftAttr, recompute, rightAttr, stageRef]);

  return { connector, recompute, scrollCounterpartIntoView };
}
