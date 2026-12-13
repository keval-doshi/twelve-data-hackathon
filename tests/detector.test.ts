import { describe, expect, it } from 'vitest';
import { detectAnomalies, guardTick, newTickGuard } from '../src/core/detector';
import { findSimilar } from '../src/core/similarity';
import { rsi, sma } from '../src/core/indicators';
import { mulberry32 } from '../src/data/synthetic';
import type { Candle } from '../src/core/types';
import { candle } from './helpers';

/** Quiet random walk: about 0.05% per candle, steady volume. */
function quiet(n: number, seed = 3): Candle[] {
  const rnd = mulberry32(seed);
  const out: Candle[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    const o = p;
    const c = o * (1 + (rnd() - 0.5) * 0.001);
    out.push(candle(i * 60_000, o, Math.max(o, c) * 1.0002, Math.min(o, c) * 0.9998, c, 1000 + rnd() * 200));
    p = c;
  }
  return out;
}

describe('bad-print vs real-move detector', () => {
  it('flags a synthetic wick as a suspect print', () => {
    const cs = quiet(80);
    const k = 70;
    cs[k].l = cs[k].o * 0.96; // 4% wick, close back where it was, ordinary volume
    const found = detectAnomalies(cs).find((a) => a.t === cs[k].t);
    expect(found?.kind).toBe('suspect');
    expect(found?.title).toBe('Suspect print');
    expect(found?.reason).toMatch(/low 4\.\d% under neighbours, reverted same candle/);
  });

  it('flags a held 5% move as confirmed', () => {
    const cs = quiet(80);
    const k = 70;
    const jump = cs[k].o * 1.05;
    cs[k].c = jump;
    cs[k].h = jump * 1.001;
    let p = jump;
    for (let i = k + 1; i < cs.length; i++) {
      const c = p * 1.0002;
      cs[i] = candle(cs[i].t, p, c * 1.0002, p * 0.9998, c, 1100);
      p = c;
    }
    const found = detectAnomalies(cs).find((a) => a.t === cs[k].t);
    expect(found?.kind).toBe('confirmed');
    expect(found?.reason).toMatch(/held/);
  });

  it('labels a move pending until three candles have followed, then faded if it gives the move back', () => {
    const cs = quiet(72);
    const k = 70;
    cs[k].c = cs[k].o * 1.03;
    cs[k].h = cs[k].c;
    cs[k + 1] = candle(cs[k + 1].t, cs[k].c, cs[k].c, cs[k].o, cs[k].o * 1.001, 1000);
    expect(detectAnomalies(cs).find((a) => a.t === cs[k].t)?.kind).toBe('pending');
    const more = cs.concat([candle(72 * 60_000, 100, 100.1, 99.9, 100, 1000), candle(73 * 60_000, 100, 100.1, 99.9, 100, 1000)]);
    expect(detectAnomalies(more).find((a) => a.t === cs[k].t)?.kind).toBe('faded');
  });

  it('calls out a volume spike with a normal price move', () => {
    const cs = quiet(80);
    cs[70].v = 3600;
    const found = detectAnomalies(cs).find((a) => a.t === cs[70].t);
    expect(found?.kind).toBe('volume');
    expect(found?.reason).toMatch(/Volume is 3\.\dx higher than avg/);
  });

  it('stays quiet on a quiet series', () => {
    expect(detectAnomalies(quiet(400)).length).toBeLessThan(6);
  });

  it('re-checking only the live tail gives the same answer as a full pass', () => {
    const cs = quiet(300, 11);
    cs[296].l = cs[296].o * 0.95;
    const pick = (a: { t: number; kind: string; reason: string }) => [a.t, a.kind, a.reason];
    const full = detectAnomalies(cs).filter((a) => a.t >= cs[290].t).map(pick);
    expect(full.length).toBeGreaterThan(0);
    expect(detectAnomalies(cs, undefined, true, 290).map(pick)).toEqual(full);
  });
});

describe('tick-level guard', () => {
  const feed = (prices: number[]) => {
    const g = newTickGuard();
    const alerts = [];
    for (let i = 0; i < prices.length; i++) {
      const a = guardTick(g, { ts: i * 1000, price: prices[i] });
      if (a) alerts.push(a);
    }
    return alerts;
  };
  const calm = Array.from({ length: 25 }, (_, i) => 100 + (i % 3) * 0.01);

  it('one wild tick that reverts is a suspect print', () => {
    const alerts = feed([...calm, 92, 100.02, 100.01]);
    expect(alerts.map((a) => a.kind)).toEqual(['jump', 'suspect-print']);
    expect(alerts[1].pct).toBeCloseTo(-8, 0);
  });

  it('a deviation that holds is sustained, and a snap back looks like a feed error', () => {
    const alerts = feed([...calm, ...Array(12).fill(95.5), 100.01, 100.02]);
    expect(alerts.map((a) => a.kind)).toEqual(['jump', 'sustained', 'feed-error']);
  });

  it('ordinary noise raises nothing', () => {
    expect(feed([...calm, 100.3, 100.5, 100.2, 100.6])).toHaveLength(0);
  });
});

describe('pattern similarity', () => {
  it('finds a pasted copy of the query window first with similarity above 99%', () => {
    const rnd = mulberry32(21);
    const closes: number[] = [];
    let p = 50;
    for (let i = 0; i < 2000; i++) {
      p *= 1 + (rnd() - 0.5) * 0.02;
      closes.push(p);
    }
    const w = 30;
    const query = closes.slice(-w);
    // paste the same shape at a different price level, far back in history
    for (let i = 0; i < w; i++) closes[400 + i] = query[i] * 3.7 + 12;
    const r = findSimilar(closes, { len: w, top: 3 });
    expect(r.matches).toHaveLength(3);
    expect(r.matches[0].start).toBe(400);
    expect(r.matches[0].score).toBeGreaterThan(0.99);
    expect(r.matches[0].after).toHaveLength(15);
    // matches are at least one window from each other and from the query
    const starts = r.matches.map((m) => m.start).concat(r.qStart);
    for (let i = 0; i < starts.length; i++) for (let j = i + 1; j < starts.length; j++) expect(Math.abs(starts[i] - starts[j])).toBeGreaterThanOrEqual(w);
  });

  it('searches 5,000 candles well inside the frame budget', () => {
    const rnd = mulberry32(8);
    const closes = Array.from({ length: 5000 }, () => 100 + rnd() * 10);
    const t0 = performance.now();
    findSimilar(closes, { len: 30, top: 3 });
    expect(performance.now() - t0).toBeLessThan(50);
  });
});

describe('indicators', () => {
  it('SMA is the mean of the last N closes', () => {
    const cs = [1, 2, 3, 4, 5, 6].map((c, i) => candle(i, c, c, c, c));
    const out = sma(cs, 3);
    expect(Number.isNaN(out[1])).toBe(true);
    expect(out[2]).toBeCloseTo(2);
    expect(out[5]).toBeCloseTo(5);
  });

  it('RSI is 100 for a straight rise and near 50 for a zigzag', () => {
    const up = Array.from({ length: 40 }, (_, i) => candle(i, i + 1, i + 1, i + 1, i + 1));
    expect(rsi(up, 14)[39]).toBe(100);
    const zig = Array.from({ length: 200 }, (_, i) => candle(i, 100, 100, 100, 100 + (i % 2)));
    expect(rsi(zig, 14)[199]).toBeGreaterThan(40);
    expect(rsi(zig, 14)[199]).toBeLessThan(60);
  });
});
