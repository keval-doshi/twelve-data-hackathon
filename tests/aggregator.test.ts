import { describe, expect, it } from 'vitest';
import { applyTick, newSeries, TickDeduper, TickPipeline } from '../src/data/aggregator';
import { mergeRest } from '../src/data/candleStore';
import { mulberry32 } from '../src/data/synthetic';
import type { Tick, Timeframe } from '../src/core/types';
import { candle, makeTicks, shuffled, strip } from './helpers';

function build(ticks: Tick[], tf: Timeframe = '1m') {
  const s = newSeries('TEST', tf, 'UTC');
  const pipe = new TickPipeline();
  for (const t of ticks) pipe.ingest(t, [s]);
  return { s, pipe };
}

describe('tick aggregator', () => {
  const ticks = makeTicks(600);

  it('gives identical candles for the same ticks in any order (100 random shuffles)', () => {
    const want = strip(build(ticks).s.candles);
    expect(want.length).toBeGreaterThan(50);
    const rnd = mulberry32(99);
    for (let k = 0; k < 100; k++) {
      const got = strip(build(shuffled(ticks, rnd)).s.candles);
      expect(got).toEqual(want);
    }
  });

  it('stays identical across timeframes when shuffled, including a day_volume reset', () => {
    const overnight = makeTicks(900, { start: Date.UTC(2026, 11, 14, 23, 20, 0), stepMs: 6000 });
    const rnd = mulberry32(5);
    for (const tf of ['1m', '5m', '15m', '1h', '1D'] as Timeframe[]) {
      const want = strip(build(overnight, tf).s.candles);
      for (let k = 0; k < 10; k++) expect(strip(build(shuffled(overnight, rnd), tf).s.candles)).toEqual(want);
      for (const c of want) expect(c.v).toBeGreaterThanOrEqual(0);
    }
  });

  it('never counts a tick twice: every tick sent twice gives identical candles', () => {
    const want = strip(build(ticks).s.candles);
    const doubled: Tick[] = [];
    for (const t of ticks) doubled.push(t, { ...t });
    const { s, pipe } = build(doubled);
    expect(strip(s.candles)).toEqual(want);
    expect(pipe.counters.duplicates).toBe(ticks.length);
    expect(pipe.counters.ticks).toBe(ticks.length);
  });

  it('a late tick updates the high and low but not the close', () => {
    const t0 = Date.UTC(2026, 11, 14, 15, 0, 0);
    const s = newSeries('TEST', '1m', 'UTC');
    const pipe = new TickPipeline();
    const mk = (sec: number, price: number, dv: number): Tick => ({ symbol: 'TEST', ts: t0 + sec * 1000, price, dayVolume: dv, receivedAt: 0 });
    pipe.ingest(mk(5, 100, 10), [s]);
    pipe.ingest(mk(40, 101, 40), [s]);
    pipe.ingest(mk(65, 102, 70), [s]); // next candle
    pipe.ingest(mk(20, 105, 25), [s]); // late, belongs to the first candle
    expect(pipe.counters.late).toBe(1);
    expect(s.candles).toHaveLength(2);
    expect(s.candles[0].h).toBe(105);
    expect(s.candles[0].c).toBe(101); // close still comes from the newest tick in that bucket
    expect(s.candles[0].o).toBe(100);
    expect(s.candles[1].c).toBe(102);
    expect(s.candles[0].v + s.candles[1].v).toBe(60); // 70 - 10
  });

  it('a late tick that is the earliest in its bucket becomes the open', () => {
    const t0 = Date.UTC(2026, 11, 14, 15, 0, 0);
    const s = newSeries('TEST', '1m', 'UTC');
    applyTick(s, { symbol: 'TEST', ts: t0 + 30_000, price: 50, receivedAt: 0 });
    applyTick(s, { symbol: 'TEST', ts: t0 + 2_000, price: 49, receivedAt: 0 });
    expect(s.candles[0].o).toBe(49);
    expect(s.candles[0].c).toBe(50);
  });

  it('a day_volume reset gives no negative volume', () => {
    const t0 = Date.UTC(2026, 11, 14, 23, 58, 0);
    const s = newSeries('TEST', '1m', 'UTC');
    const mk = (sec: number, dv: number): Tick => ({ symbol: 'TEST', ts: t0 + sec * 1000, price: 10, dayVolume: dv, receivedAt: 0 });
    for (const t of [mk(5, 9000), mk(50, 9400), mk(70, 9900), mk(125, 300), mk(170, 800)]) applyTick(s, t);
    expect(s.candles.map((c) => c.v)).toEqual([400, 500, 800]);
  });

  it('drops ticks older than loaded history instead of making a hole', () => {
    const t0 = Date.UTC(2026, 11, 14, 15, 0, 0);
    const s = newSeries('TEST', '1m', 'UTC');
    mergeRest(s, [candle(t0, 10, 11, 9, 10), candle(t0 + 60_000, 10, 12, 10, 11)], { mode: 'initial' });
    const pipe = new TickPipeline();
    pipe.ingest({ symbol: 'TEST', ts: t0 - 600_000, price: 99, receivedAt: 0 }, [s]);
    expect(pipe.counters.tooOld).toBe(1);
    expect(s.candles).toHaveLength(2);
    expect(s.candles[0].h).toBe(11);
  });

  it('never edits a bad price: the print is kept as it came', () => {
    const t0 = Date.UTC(2026, 11, 14, 15, 0, 0);
    const s = newSeries('TEST', '1m', 'UTC');
    applyTick(s, { symbol: 'TEST', ts: t0 + 1000, price: 100, receivedAt: 0 });
    applyTick(s, { symbol: 'TEST', ts: t0 + 2000, price: 92, receivedAt: 0 });
    applyTick(s, { symbol: 'TEST', ts: t0 + 3000, price: 100.1, receivedAt: 0 });
    expect(s.candles[0].l).toBe(92);
  });
});

describe('REST merge', () => {
  const t0 = Date.UTC(2026, 11, 14, 15, 0, 0);
  const tick = (sec: number, price: number): Tick => ({ symbol: 'TEST', ts: t0 + sec * 1000, price, receivedAt: 0 });

  it('REST wins for a closed candle and marks it revised when it differs by more than 0.01%', () => {
    const s = newSeries('TEST', '1m', 'UTC');
    for (const t of [tick(1, 100), tick(30, 96), tick(61, 100.2), tick(121, 100.3)]) applyTick(s, t);
    const st = mergeRest(s, [candle(t0, 100, 100.4, 99.8, 100.1), candle(t0 + 60_000, 100.2, 100.2, 100.2, 100.2)], { mode: 'backfill', formingT: t0 + 120_000 });
    expect(st.revised).toBe(1);
    expect(st.confirmed).toBe(1);
    expect(s.candles[0].origin).toBe('revised');
    expect(s.candles[0].l).toBe(99.8);
    expect(s.candles[1].origin).toBe('rest');
    expect(s.candles[2].origin).toBe('ticks');
  });

  it('fills a gap and labels the new candles as backfilled', () => {
    const s = newSeries('TEST', '1m', 'UTC');
    mergeRest(s, [candle(t0, 10, 11, 9, 10)], { mode: 'initial' });
    applyTick(s, tick(5 * 60 + 1, 10.5)); // ticks resume four candles later
    const rest = [0, 1, 2, 3, 4].map((i) => candle(t0 + i * 60_000, 10, 11, 9, 10));
    const st = mergeRest(s, rest, { mode: 'backfill', formingT: t0 + 5 * 60_000 });
    expect(st.backfilled).toBe(4);
    expect(s.candles.map((c) => c.origin)).toEqual(['rest', 'backfill', 'backfill', 'backfill', 'backfill', 'ticks']);
    for (let i = 1; i < s.candles.length; i++) expect(s.candles[i].t - s.candles[i - 1].t).toBe(60_000); // no hole
  });

  it('the forming candle keeps the widest range and the newer close', () => {
    const s = newSeries('TEST', '1m', 'UTC');
    for (const t of [tick(1, 100), tick(20, 103), tick(50, 101)]) applyTick(s, t);
    const r = candle(t0, 100, 102, 98, 99);
    r.lastTickTs = t0 + 10_000; // REST snapshot is older than our last tick
    mergeRest(s, [r], { mode: 'backfill', formingT: t0 });
    expect(s.candles[0]).toMatchObject({ h: 103, l: 98, c: 101 });
  });
});

describe('minute-stamped ticks (Twelve Data live feed)', () => {
  it('keeps a repeated price inside one minute, so the close is right', () => {
    const d = new TickDeduper();
    const s = newSeries('BTC/USD', '1m', 'UTC');
    const ts = 1_797_158_160_000; // a whole minute, no volume: the shape of a real Twelve Data crypto tick
    const prices = [100, 101, 100, 100, 99, 100];
    let dropped = 0;
    for (const price of prices) {
      const t = { symbol: 'BTC/USD', ts, price, receivedAt: ts + 30_000 };
      if (d.seen(t)) dropped++;
      else applyTick(s, t);
    }
    expect(dropped).toBe(0);
    expect(s.candles).toHaveLength(1);
    expect(s.candles[0]).toMatchObject({ o: 100, h: 101, l: 99, c: 100 });
  });

  it('still drops exact duplicates of ticks that carry a real timestamp', () => {
    const d = new TickDeduper();
    const t = { symbol: 'AAPL', ts: 1_797_158_163_000, price: 10, dayVolume: 500, receivedAt: 0 };
    expect(d.seen(t)).toBe(false);
    expect(d.seen({ ...t })).toBe(true);
  });
});
