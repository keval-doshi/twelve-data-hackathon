import { describe, expect, it } from 'vitest';
import { autoRange, niceStep, niceTicks, priceTicks, priceToY, yToPrice, type PriceScale } from '../src/core/priceScale';
import { timeTicks } from '../src/core/timeScale';
import { FLAG_SUSPECT } from '../src/core/types';
import { candle } from './helpers';

const isNice = (step: number) => {
  const m = step / Math.pow(10, Math.floor(Math.log10(step) + 1e-9));
  return [1, 2, 5, 10].some((k) => Math.abs(m - k) < 1e-6);
};

describe('price scale', () => {
  it('picks steps of 1, 2 or 5 x 10^k', () => {
    for (const raw of [0.00013, 0.004, 0.07, 0.3, 1.4, 7, 33, 180, 2600, 41000]) expect(isNice(niceStep(raw))).toBe(true);
  });

  it.each([
    [0.001, 1],
    [0.0412, 0.0467],
    [1, 100],
    [244.8, 250.3],
    [10_000, 100_000],
    [91_120, 91_480],
  ])('nice ticks for the range %f - %f', (min, max) => {
    const ticks = niceTicks(min, max, 8);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    expect(ticks.length).toBeLessThanOrEqual(20);
    for (const t of ticks) {
      expect(t).toBeGreaterThanOrEqual(min - 1e-9);
      expect(t).toBeLessThanOrEqual(max + 1e-9);
    }
    const step = ticks[1] - ticks[0];
    expect(isNice(step)).toBe(true);
    for (let i = 2; i < ticks.length; i++) expect(ticks[i] - ticks[i - 1]).toBeCloseTo(step, 9);
  });

  it('priceToY(yToPrice(y)) === y in every mode', () => {
    for (const mode of ['auto', 'percent', 'log'] as const) {
      const s: PriceScale = { mode, min: 91.3, max: 248.7, top: 12, height: 431, base: 100 };
      for (let y = 12; y <= 443; y += 7.3) expect(priceToY(s, yToPrice(s, y))).toBeCloseTo(y, 8);
      expect(priceToY(s, s.max)).toBeCloseTo(12, 8);
      expect(priceToY(s, s.min)).toBeCloseTo(443, 8);
    }
  });

  it('labels about one tick every 50 px, with enough decimals', () => {
    const s: PriceScale = { mode: 'auto', min: 1.1612, max: 1.1668, top: 0, height: 400, base: 1 };
    const ticks = priceTicks(s, 4);
    expect(ticks.length).toBeGreaterThanOrEqual(4);
    expect(new Set(ticks.map((t) => t.label)).size).toBe(ticks.length); // no two labels read the same
  });

  it('percent mode labels are relative to the first visible close', () => {
    const s: PriceScale = { mode: 'percent', min: 95, max: 110, top: 0, height: 300, base: 100 };
    const labels = priceTicks(s, 2).map((t) => t.label);
    expect(labels).toContain('+0%');
    expect(labels).toContain('+5%');
  });

  it('auto-range leaves suspect prints out so one bad wick cannot squash the chart', () => {
    const cs = [candle(0, 100, 101, 99, 100), candle(1, 100, 101, 60, 100), candle(2, 100, 102, 99, 101)];
    const squashed = autoRange(cs, 0, 2, 'auto');
    expect(squashed.min).toBeLessThan(60);
    cs[1].flags |= FLAG_SUSPECT;
    const clean = autoRange(cs, 0, 2, 'auto');
    expect(clean.min).toBeGreaterThan(98);
    expect(clean.max).toBeLessThan(103);
  });
});

describe('time scale', () => {
  it('keeps labels at least ~80 px apart and shows the date on a day boundary', () => {
    const start = Date.UTC(2026, 11, 13, 20, 0, 0);
    const cs = Array.from({ length: 600 }, (_, i) => candle(start + i * 60_000, 1, 1, 1, 1));
    const x = (i: number) => i * 4;
    const ticks = timeTicks(cs, 0, 599, x);
    expect(ticks.length).toBeGreaterThan(3);
    for (let i = 1; i < ticks.length; i++) expect(ticks[i].x - ticks[i - 1].x).toBeGreaterThanOrEqual(56);
    expect(ticks.some((t) => t.label === '14 Dec' && t.major)).toBe(true);
    expect(ticks.some((t) => /^\d\d:\d\d$/.test(t.label))).toBe(true);
  });
});

describe('missing intervals', () => {
  it('marks the gap and keeps time labels on the right candles', async () => {
    const { gapIndices, timeTicks } = await import('../src/core/timeScale');
    const MIN = 60_000;
    const t0 = Date.UTC(2026, 11, 14, 10, 0);
    // 60 one-minute candles, then 3 minutes with nothing (10:60..10:62 missing), then 60 more
    const cs = Array.from({ length: 120 }, (_, i) => ({ t: t0 + (i < 60 ? i : i + 3) * MIN }));
    expect(gapIndices(cs, 0, 119, MIN)).toEqual([60]);
    expect(gapIndices(cs, 61, 119, MIN)).toEqual([]);
    // every label still names the time of the candle it sits on: index spacing, no invented candles
    const x = (i: number) => i * 8;
    const ticks = timeTicks(cs as never, 0, 119, x);
    expect(ticks.length).toBeGreaterThan(2);
    for (const tk of ticks) {
      const i = Math.round(tk.x / 8);
      const d = new Date(cs[i].t);
      const hhmm = String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
      if (/^\d\d:\d\d$/.test(tk.label)) expect(tk.label).toBe(hhmm);
    }
  });
});
