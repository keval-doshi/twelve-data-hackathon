import type { Size } from './types';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Layout {
  width: number;
  height: number;
  plotW: number; // width of the candle area, left of the price axis
  axisW: number;
  main: Rect;
  volume: Rect | null;
  rsi: Rect | null;
  timeAxis: Rect;
}

export const TIME_AXIS_H = 28;

/** Main pane about 65% of the height, volume 12%, RSI 18% (renormalised when a pane is hidden). */
export function computeLayout(size: Size, opts: { volume: boolean; rsi: boolean; axisW: number }): Layout {
  const width = Math.max(1, size.width);
  const height = Math.max(1, size.height);
  const axisW = Math.min(opts.axisW, Math.max(40, width * 0.3));
  const plotW = Math.max(1, width - axisW);
  const avail = Math.max(1, height - TIME_AXIS_H);
  const wMain = 65;
  const wVol = opts.volume ? 12 : 0;
  const wRsi = opts.rsi ? 18 : 0;
  const total = wMain + wVol + wRsi;
  const mainH = Math.round((avail * wMain) / total);
  const volH = Math.round((avail * wVol) / total);
  const rsiH = avail - mainH - volH;
  const main = { x: 0, y: 0, w: plotW, h: mainH };
  const volume = opts.volume ? { x: 0, y: mainH, w: plotW, h: opts.rsi ? volH : avail - mainH } : null;
  const rsi = opts.rsi ? { x: 0, y: mainH + volH, w: plotW, h: rsiH } : null;
  return { width, height, plotW, axisW, main, volume, rsi, timeAxis: { x: 0, y: avail, w: width, h: TIME_AXIS_H } };
}

export const inRect = (r: Rect | null, x: number, y: number): boolean =>
  !!r && x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
