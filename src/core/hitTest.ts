import type { Hot } from './types';
import { inRect } from './layout';
import { yToPrice } from './priceScale';
import type { Frame } from './scene';

export type PaneId = 'main' | 'volume' | 'rsi' | 'time' | 'axis' | null;

export interface HitResult {
  index: number; // nearest candle, clamped to loaded data
  exact: number; // unclamped fractional index under the pointer
  onCandle: boolean; // the pointer is over a real candle slot
  snappedX: number;
  pane: PaneId;
  price: number | null; // price under the pointer when over the main pane
}

/** Pointer position -> candle, pane and price. Pure maths on the frame. */
export function hitTest(f: Frame, x: number, y: number): HitResult {
  const L = f.layout;
  const bs = f.vp.barSpacing;
  const exact = f.last + f.vp.rightOffset - (L.plotW - x - bs / 2) / bs;
  const rounded = Math.round(exact);
  const index = Math.max(0, Math.min(f.last, rounded));
  let pane: PaneId = null;
  if (x >= L.plotW) pane = 'axis';
  else if (y >= L.timeAxis.y) pane = 'time';
  else if (inRect(L.main, x, y)) pane = 'main';
  else if (inRect(L.volume, x, y)) pane = 'volume';
  else if (inRect(L.rsi, x, y)) pane = 'rsi';
  return {
    index,
    exact,
    onCandle: rounded >= 0 && rounded <= f.last,
    snappedX: f.x(index),
    pane,
    price: pane === 'main' ? yToPrice(f.price, y) : null,
  };
}

/** Topmost hotspot under the pointer (later hotspots sit on top). */
export function hitHot(hot: Hot[], x: number, y: number): string | null {
  for (let i = hot.length - 1; i >= 0; i--) {
    const h = hot[i];
    if (x >= h.x && x <= h.x + h.w && y >= h.y && y <= h.y + h.h) return h.id;
  }
  return null;
}
