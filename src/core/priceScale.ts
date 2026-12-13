import { FLAG_SUSPECT, type Candle } from './types';
import { formatPct, formatPrice } from './format';

export type ScaleMode = 'auto' | 'percent' | 'log';

export interface PriceScale {
  mode: ScaleMode;
  min: number; // price at the bottom of the pane
  max: number; // price at the top
  top: number; // pane y
  height: number; // pane height
  base: number; // percent mode: the first visible close
}

export function priceToY(s: PriceScale, p: number): number {
  if (s.mode === 'log') {
    const a = Math.log(s.max);
    const b = Math.log(s.min);
    return s.top + ((a - Math.log(Math.max(p, 1e-12))) / (a - b)) * s.height;
  }
  return s.top + ((s.max - p) / (s.max - s.min)) * s.height;
}

export function yToPrice(s: PriceScale, y: number): number {
  const f = (y - s.top) / s.height;
  if (s.mode === 'log') {
    const a = Math.log(s.max);
    const b = Math.log(s.min);
    return Math.exp(a - f * (a - b));
  }
  return s.max - f * (s.max - s.min);
}

/** Round a raw step up to 1, 2 or 5 × 10^k. */
export function niceStep(raw: number): number {
  if (!(raw > 0) || !isFinite(raw)) return 1;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / pow;
  const m = n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10;
  return m * pow;
}

export function niceTicks(min: number, max: number, target: number): number[] {
  if (!(max > min)) return [min];
  const step = niceStep((max - min) / Math.max(1, target));
  const out: number[] = [];
  const first = Math.ceil(min / step - 1e-9) * step;
  for (let v = first, i = 0; v <= max + step * 1e-9 && i < 200; v = first + ++i * step) {
    // strip float noise such as 0.30000000000000004
    out.push(Math.abs(v) < step * 1e-9 ? 0 : parseFloat(v.toPrecision(12)));
  }
  return out;
}

export interface PriceTick {
  y: number;
  price: number;
  label: string;
}

/** About one label every 50 px. */
export function priceTicks(s: PriceScale, decimals: number): PriceTick[] {
  const target = Math.max(2, Math.floor(s.height / 50));
  const out: PriceTick[] = [];
  if (s.mode === 'percent' && s.base > 0) {
    const lo = (s.min / s.base - 1) * 100;
    const hi = (s.max / s.base - 1) * 100;
    const step = niceStep((hi - lo) / target);
    const digits = step >= 1 ? 0 : step >= 0.1 ? 1 : 2;
    for (const pct of niceTicks(lo, hi, target)) {
      const price = s.base * (1 + pct / 100);
      out.push({ y: priceToY(s, price), price, label: formatPct(pct, digits) });
    }
    return out;
  }
  const step = niceStep((s.max - s.min) / target);
  const need = step >= 1 ? 0 : Math.min(8, Math.ceil(-Math.log10(step) - 1e-9));
  const dec = Math.max(decimals, need);
  let lastY = Infinity;
  for (const price of niceTicks(s.min, s.max, target)) {
    const y = priceToY(s, price);
    if (s.mode === 'log' && Math.abs(lastY - y) < 22) continue; // log bunches labels at the top
    lastY = y;
    out.push({ y, price, label: formatPrice(price, dec) });
  }
  return out;
}

/**
 * Min low and max high of the visible candles plus 8% margin.
 * Candles flagged as suspect prints are left out, so one bad wick cannot squash the chart.
 */
export function autoRange(
  candles: Candle[],
  from: number,
  to: number,
  mode: ScaleMode,
  extra?: { min: number; max: number },
): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (let i = from; i <= to; i++) {
    const c = candles[i];
    if (c.flags & FLAG_SUSPECT) continue;
    if (c.l < min) min = c.l;
    if (c.h > max) max = c.h;
  }
  if (min === Infinity) {
    // every visible candle is suspect: fall back to bodies
    for (let i = from; i <= to; i++) {
      const c = candles[i];
      min = Math.min(min, c.o, c.c);
      max = Math.max(max, c.o, c.c);
    }
  }
  if (extra && isFinite(extra.min) && isFinite(extra.max)) {
    min = Math.min(min, extra.min);
    max = Math.max(max, extra.max);
  }
  if (!isFinite(min) || !isFinite(max)) return { min: 0, max: 1 };
  if (max - min < Math.abs(max) * 1e-6 || max === min) {
    const pad = Math.abs(max) * 0.005 || 0.5;
    min -= pad;
    max += pad;
  }
  if (mode === 'log' && min > 0) {
    const a = Math.log(min);
    const b = Math.log(max);
    const m = (b - a) * 0.08;
    return { min: Math.exp(a - m), max: Math.exp(b + m) };
  }
  const m = (max - min) * 0.08;
  return { min: min - m, max: max + m };
}
