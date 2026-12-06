import { useEffect, useLayoutEffect, useRef, useState, type DragEvent } from 'react';
import type { Item } from '../core/db/types';

export type DragAxis = 'grid' | 'vertical';

type Slot = { id: string; left: number; right: number; top: number; bottom: number };
type Preview = { id: string; slot: number; placeholder: boolean };
type Session = { slots: Slot[]; source: number; slot: number; frame: number };

const DEFAULT_IGNORE_SELECTOR = 'input, textarea, select, .board-card-actions, .board-status, .board-note-preview, .board-select-button';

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

function gridCards(grid: HTMLDivElement) {
  return Array.from(grid.children).filter((node): node is HTMLElement => node instanceof HTMLElement && Boolean(node.dataset.cardId));
}

function measureSlots(grid: HTMLDivElement, axis: DragAxis) {
  const rowBottoms = new Map<number, number>();
  const slots = gridCards(grid).map(card => {
    const top = card.offsetTop;
    const bottom = top + card.offsetHeight;
    if (axis === 'grid') rowBottoms.set(top, Math.max(rowBottoms.get(top) ?? 0, bottom));
    return { id: card.dataset.cardId!, top, bottom, left: card.offsetLeft, right: card.offsetLeft + card.offsetWidth };
  });
  if (axis === 'vertical') return slots;
  return slots.map(slot => ({ ...slot, bottom: rowBottoms.get(slot.top) ?? slot.bottom }));
}

export function useBoardCardDrag({
  onReorder,
  onMove,
  axis = 'grid',
  ignoreSelector,
}: {
  onReorder: (id: string, target: string, direction: 'before' | 'after') => Promise<unknown>;
  onMove?: (id: string, project: string | null) => void;
  axis?: DragAxis;
  ignoreSelector?: string;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const session = useRef<Session>(undefined);
  const lastPositions = useRef<Map<HTMLElement, DOMRect>>(undefined);
  const animations = useRef(new Map<HTMLElement, Animation>());
  const [preview, setPreview] = useState<Preview>();
  const [project, setProject] = useState<string | null>();

  useEffect(() => () => {
    if (session.current) cancelAnimationFrame(session.current.frame);
  }, []);

  useLayoutEffect(() => {
    const positions = lastPositions.current;
    lastPositions.current = undefined;
    if (!positions || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const [card, previous] of positions) {
      animations.current.get(card)?.cancel();
      if (!card.isConnected) continue;
      const current = card.getBoundingClientRect();
      const x = axis === 'vertical' ? 0 : previous.left - current.left;
      const y = previous.top - current.top;
      if (!x && !y) continue;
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

  function showSlot(drag: Session, slot: number) {
    if (slot === drag.slot) return;
    capturePositions();
    drag.slot = slot;
    setPreview({ id: drag.slots[drag.source]!.id, slot, placeholder: true });
  }

  function finish(restore: boolean) {
    const drag = session.current;
    if (!drag) return;
    cancelAnimationFrame(drag.frame);
    session.current = undefined;
    setProject(undefined);
    if (restore) {
      if (drag.slot !== drag.source) capturePositions();
      setPreview(undefined);
    }
  }

  function start(event: DragEvent<HTMLElement>, item: Item) {
    const selector = ignoreSelector ?? DEFAULT_IGNORE_SELECTOR;
    if (!grid.current || (selector && event.target instanceof Element && event.target.closest(selector))) {
      event.preventDefault();
      return;
    }
    const slots = measureSlots(grid.current, axis);
    const source = slots.findIndex(slot => slot.id === item.id);
    if (source < 0) {
      event.preventDefault();
      return;
    }
    event.dataTransfer.effectAllowed = 'copyMove';
    event.dataTransfer.setData('text/plain', item.url);
    event.dataTransfer.setData('text/uri-list', item.url);
    event.dataTransfer.setData('application/x-dotmark-item', item.id);
    const bounds = event.currentTarget.getBoundingClientRect();
    event.dataTransfer.setDragImage(event.currentTarget, event.clientX - bounds.left, event.clientY - bounds.top);

    // Keep the original card visible while Chromium captures the native drag image.
    const frame = requestAnimationFrame(() => {
      if (session.current?.slot === source) setPreview({ id: item.id, slot: source, placeholder: true });
    });
    session.current = { slots, source, slot: source, frame };
  }

  function slotFromEvent(event: DragEvent<HTMLDivElement>, drag: Session) {
    const bounds = event.currentTarget.getBoundingClientRect();
    if (axis === 'vertical') {
      return verticalSlotAt(drag.slots, event.clientY - bounds.top + event.currentTarget.scrollTop);
    }
    return boardSlotAt(drag.slots, event.clientX - bounds.left, event.clientY - bounds.top);
  }

  function overGrid(event: DragEvent<HTMLDivElement>) {
    const drag = session.current;
    if (!drag) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setProject(undefined);
    showSlot(drag, slotFromEvent(event, drag));
  }

  async function dropGrid(event: DragEvent<HTMLDivElement>) {
    const drag = session.current;
    if (!drag) return;
    event.preventDefault();
    const slot = slotFromEvent(event, drag);
    if (slot === drag.source || slot < 0) {
      finish(true);
      return;
    }
    const id = drag.slots[drag.source]!.id;
    finish(false);
    setPreview({ id, slot, placeholder: false });
    try {
      await onReorder(id, drag.slots[slot]!.id, slot > drag.source ? 'after' : 'before');
    } finally {
      setPreview(undefined);
    }
  }

  function overProject(event: DragEvent, id: string | null) {
    const drag = session.current;
    if (!drag) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    showSlot(drag, drag.source);
    setProject(id);
  }

  function leaveProject(event: DragEvent, id: string | null) {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setProject(current => current === id ? undefined : current);
  }

  function dropProject(event: DragEvent, projectId: string | null) {
    const drag = session.current;
    if (!drag) return;
    event.preventDefault();
    finish(true);
    onMove?.(drag.slots[drag.source]!.id, projectId);
  }

  return { grid, preview, project, start, overGrid, dropGrid, overProject, leaveProject, dropProject, end: () => finish(true) };
}
