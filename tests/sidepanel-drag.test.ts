import { describe, expect, it } from 'vitest';
import { boardDragOrder, verticalSlotAt } from '../src/ui/board-drag';

describe('side panel vertical drag', () => {
  const uniformSlots = [
    { top: 0, bottom: 112 },
    { top: 120, bottom: 232 },
    { top: 240, bottom: 352 },
  ];

  it('returns -1 when the slot list is empty', () => {
    expect(verticalSlotAt([], 0)).toBe(-1);
    expect(verticalSlotAt([], 150)).toBe(-1);
  });

  it('resolves slots above the top, inside each card, and below the bottom', () => {
    expect(verticalSlotAt(uniformSlots, -40)).toBe(0);
    expect(verticalSlotAt(uniformSlots, 0)).toBe(0);
    expect(verticalSlotAt(uniformSlots, 56)).toBe(0);
    expect(verticalSlotAt(uniformSlots, 112)).toBe(0);
    expect(verticalSlotAt(uniformSlots, 180)).toBe(1);
    expect(verticalSlotAt(uniformSlots, 300)).toBe(2);
    expect(verticalSlotAt(uniformSlots, 600)).toBe(2);
  });

  it('resolves gaps between cards to the nearest vertical slot', () => {
    expect(verticalSlotAt(uniformSlots, 115)).toBe(0);
    expect(verticalSlotAt(uniformSlots, 116)).toBe(0);
    expect(verticalSlotAt(uniformSlots, 117)).toBe(1);
    expect(verticalSlotAt(uniformSlots, 235)).toBe(1);
    expect(verticalSlotAt(uniformSlots, 237)).toBe(2);
  });

  it('handles cards with varying heights accurately', () => {
    const variedSlots = [
      { top: 0, bottom: 80 },
      { top: 88, bottom: 248 },
      { top: 256, bottom: 316 },
      { top: 324, bottom: 484 },
    ];
    expect(verticalSlotAt(variedSlots, -10)).toBe(0);
    expect(verticalSlotAt(variedSlots, 83)).toBe(0);
    expect(verticalSlotAt(variedSlots, 85)).toBe(1);
    expect(verticalSlotAt(variedSlots, 200)).toBe(1);
    expect(verticalSlotAt(variedSlots, 253)).toBe(2);
    expect(verticalSlotAt(variedSlots, 319)).toBe(2);
    expect(verticalSlotAt(variedSlots, 321)).toBe(3);
    expect(verticalSlotAt(variedSlots, 900)).toBe(3);
  });

  it('reorders indices vertically without affecting untouched cards', () => {
    expect([0, 1, 2, 3].map(index => boardDragOrder(index, 0, 3))).toEqual([3, 0, 1, 2]);
    expect([0, 1, 2, 3].map(index => boardDragOrder(index, 3, 0))).toEqual([1, 2, 3, 0]);
    expect([0, 1, 2, 3].map(index => boardDragOrder(index, 1, 2))).toEqual([0, 2, 1, 3]);
    expect([0, 1, 2, 3].map(index => boardDragOrder(index, 2, 1))).toEqual([0, 2, 1, 3]);
    expect([0, 1, 2, 3].map(index => boardDragOrder(index, 1, 1))).toEqual([0, 1, 2, 3]);
  });
});
