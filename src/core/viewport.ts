// The viewport is two numbers. Candles are placed by index, not by time,
// so nights and weekends leave no gaps and zoom maths stays simple.

export interface Viewport {
  barSpacing: number; // pixels per candle
  rightOffset: number; // empty candle slots right of the last candle (negative = panned into history)
}

export const MIN_BAR_SPACING = 0.05; // below 1 px the scene merges candles per pixel column
export const MAX_BAR_SPACING = 50;
export const MIN_VISIBLE = 10;

export const defaultViewport = (): Viewport => ({ barSpacing: 8, rightOffset: 5 });

/** Centre x of candle i. `last` is the index of the newest candle. */
export function xOfIndex(vp: Viewport, i: number, last: number, width: number): number {
  return width - (last - i + vp.rightOffset) * vp.barSpacing - vp.barSpacing / 2;
}

/** Fractional candle index under pixel x (inverse of xOfIndex). */
export function indexOfX(vp: Viewport, x: number, last: number, width: number): number {
  return last + vp.rightOffset - (width - x - vp.barSpacing / 2) / vp.barSpacing;
}

export function visibleRange(vp: Viewport, last: number, width: number): { from: number; to: number } {
  if (last < 0) return { from: 0, to: -1 };
  const from = Math.floor(last + vp.rightOffset - width / vp.barSpacing) - 1;
  const to = Math.ceil(last + vp.rightOffset) + 1;
  return { from: Math.max(0, from), to: Math.min(last, to) };
}

export function clampViewport(vp: Viewport, last: number, width: number): Viewport {
  const barSpacing = Math.min(MAX_BAR_SPACING, Math.max(MIN_BAR_SPACING, vp.barSpacing));
  const keep = Math.min(MIN_VISIBLE, last + 1);
  const minOffset = keep - 1 - last; // at least `keep` candles stay on the left side
  // ...and on the right side. A plot that has not been measured yet (width 1 before the first frame, for
  // example when the tab loads in the background) must not clamp at all, or the view would open in the past.
  const maxOffset = width < 40 ? Infinity : Math.max(minOffset, width / barSpacing - keep);
  const rightOffset = Math.min(maxOffset, Math.max(minOffset, vp.rightOffset));
  return { barSpacing, rightOffset };
}

/** Zoom by `factor`, keeping the candle under pixel x under pixel x. */
export function zoomAt(vp: Viewport, x: number, factor: number, last: number, width: number): Viewport {
  const idx = indexOfX(vp, x, last, width);
  // Zooming out stops once every loaded candle fits in most of the plot, so the data never shrinks into a corner.
  const floor = Math.max(MIN_BAR_SPACING, Math.min(vp.barSpacing, (width * 0.85) / (last + 1)));
  const barSpacing = Math.min(MAX_BAR_SPACING, Math.max(floor, vp.barSpacing * factor));
  let rightOffset = idx - last + (width - x - barSpacing / 2) / barSpacing;
  const bars = width / barSpacing;
  if (factor < 1) {
    // Zooming out must not open a growing empty gap on the right: the pointer anchor gives way first.
    const gapPx = Math.max(vp.rightOffset * vp.barSpacing, width * 0.12);
    rightOffset = Math.min(rightOffset, gapPx / barSpacing);
    if (last + rightOffset - bars < 0) rightOffset = Math.min(rightOffset, Math.max(bars * 0.1, bars - last - 1)); // no empty space on both sides
  }
  return clampViewport({ barSpacing, rightOffset }, last, width);
}

/** Drag by dx pixels: positive dx moves candles right and reveals history. */
export function pan(vp: Viewport, dx: number, last: number, width: number): Viewport {
  return clampViewport({ barSpacing: vp.barSpacing, rightOffset: vp.rightOffset - dx / vp.barSpacing }, last, width);
}

/** Show the newest `count` candles across the full width. */
export function fitCount(count: number, width: number, margin = 3): Viewport {
  const barSpacing = Math.min(MAX_BAR_SPACING, Math.max(MIN_BAR_SPACING, width / (Math.max(1, count) + margin)));
  return { barSpacing, rightOffset: margin };
}

export function isLastVisible(vp: Viewport): boolean {
  return vp.rightOffset > -1;
}

/**
 * New candles arrived at the right. If the user is following live, the view stays pinned
 * (rightOffset is relative to the last candle). If they panned away, shift so the view stays put.
 * Prepending history needs nothing at all, because indices are counted from the right.
 */
export function onAppend(vp: Viewport, appended: number): Viewport {
  if (isLastVisible(vp)) return vp;
  return { barSpacing: vp.barSpacing, rightOffset: vp.rightOffset - appended };
}
