// End-to-end over the pure data layer: the replay feed is broken on purpose and the candle
// store must still equal the hidden ground truth. No browser, no network.
import { describe, expect, it } from 'vitest';
import { DataHub } from '../src/data/hub';
import { MemoryKV } from '../src/data/cache';
import { RateLimiter } from '../src/data/rateLimiter';
import { backoffDelay } from '../src/data/feeds/base';
import type { FeedState, Timeframe } from '../src/core/types';
import { FakePlatform } from './helpers';

async function boot(tfs: Timeframe[] = ['1m']) {
  const p = new FakePlatform();
  const hub = new DataHub({ platform: p, storage: new MemoryKV(), apiKey: '', fixtures: false, mode: 'replay' });
  const states: FeedState[] = [];
  hub.on((e) => e.type === 'status' && states.push(e.status.state));
  const releases = tfs.map((tf) => hub.acquire('AAPL', tf));
  const loads = tfs.map((tf) => hub.load('AAPL', tf));
  await p.advance(1000);
  const series = await Promise.all(loads);
  hub.replay!.speed = 20; // a 1m candle every 3 s of wall time
  return { p, hub, states, series, releases };
}

const check = (hub: DataHub, tf: Timeframe = '1m') => hub.groundTruth('AAPL', tf)!;

describe('chaos mode', () => {
  it('a clean replay matches ground truth', async () => {
    const { p, hub, series } = await boot();
    expect(series[0].candles.length).toBeGreaterThanOrEqual(10_000);
    await p.advance(60_000);
    const r = check(hub);
    expect(r.total).toBeGreaterThan(15);
    expect(r.matched).toBe(r.total);
    expect(hub.health('AAPL').duplicates).toBe(0);
    hub.destroy();
  });

  it('duplicates + shuffle: counters rise, candles still match', async () => {
    const { p, hub } = await boot(['1m', '5m']);
    hub.replay!.setChaos({ duplicates: true, shuffle: true });
    await p.advance(90_000);
    const h = hub.health('AAPL');
    expect(h.duplicates).toBeGreaterThan(20);
    expect(h.late).toBeGreaterThan(20);
    for (const tf of ['1m', '5m'] as Timeframe[]) {
      const r = check(hub, tf);
      expect(r.total).toBeGreaterThan(3);
      expect(r.mismatches).toEqual([]);
    }
    hub.destroy();
  });

  it('network drop: Reconnecting -> Backfilling -> Live, gap filled, ground truth still matches', async () => {
    const { p, hub, states, series } = await boot();
    await p.advance(15_000);
    states.length = 0;
    hub.replay!.drop(8000);
    await p.advance(5000);
    expect(hub.status('AAPL').state).toBe('reconnecting');
    const during = check(hub);
    expect(during.matched).toBeLessThan(during.total); // candles really were missed
    await p.advance(25_000);
    expect(states.filter((s, i) => s !== states[i - 1])).toEqual(['reconnecting', 'backfilling', 'live']);
    const h = hub.health('AAPL');
    expect(h.gapsBackfilled).toBeGreaterThanOrEqual(2);
    const r = check(hub);
    expect(r.mismatches).toEqual([]);
    expect(r.total).toBeGreaterThan(10);
    const cs = series[0].candles;
    for (let i = cs.length - 12; i < cs.length; i++) expect(cs[i].t - cs[i - 1].t).toBe(60_000); // no gap left behind
    expect(cs.some((c) => c.origin === 'backfill')).toBe(true);
    hub.destroy();
  });

  it('duplicates + shuffle + drop together: ground truth still 100%', async () => {
    const { p, hub } = await boot(['1m', '15m']);
    hub.replay!.setChaos({ duplicates: true, shuffle: true });
    await p.advance(20_000);
    hub.replay!.drop(5000);
    await p.advance(20_000);
    hub.replay!.drop(3000);
    await p.advance(30_000);
    for (const tf of ['1m', '15m'] as Timeframe[]) expect(check(hub, tf).mismatches).toEqual([]);
    expect(check(hub).total).toBeGreaterThan(18);
    hub.destroy();
  });

  it('silent stale feed: Stale, forced reconnect, backfill, recovered', async () => {
    const { p, hub, states } = await boot();
    await p.advance(10_000);
    states.length = 0;
    hub.replay!.setChaos({ paused: true });
    await p.advance(6000);
    expect(hub.status('AAPL').state).toBe('stale');
    await p.advance(20_000);
    const seq = states.filter((s, i) => s !== states[i - 1]);
    expect(seq).toEqual(['stale', 'reconnecting', 'backfilling', 'live']);
    expect(check(hub).mismatches).toEqual([]);
    hub.destroy();
  });

  it('a bad print is kept as it came, on both sides', async () => {
    const { p, hub, series } = await boot();
    await p.advance(8000);
    const before = hub.lastPrice('AAPL')!;
    hub.replay!.badPrint('AAPL', -0.08);
    await p.advance(12_000);
    const lows = series[0].candles.slice(-8).map((c) => c.l);
    expect(Math.min(...lows)).toBeLessThan(before * 0.93); // the aggregator never edits prices
    expect(check(hub).mismatches).toEqual([]);
    hub.destroy();
  });

  it('wrong prices are revised away when REST is trusted over the forming candle', async () => {
    const { p, hub, series } = await boot();
    await p.advance(8000);
    hub.replay!.wrongPrice(-0.05, 30);
    await p.advance(10_000);
    expect(check(hub).matched).toBeLessThan(check(hub).total);
    await hubReconcile(hub, p);
    expect(check(hub).mismatches).toEqual([]);
    expect(hub.health('AAPL').revised).toBeGreaterThan(0);
    expect(series[0].candles.some((c) => c.origin === 'revised')).toBe(true);
    hub.destroy();
  });

  it('a burst of 500 ticks in one second is all merged', async () => {
    const { p, hub } = await boot();
    const before = hub.health('AAPL').ticks;
    hub.replay!.burst(500);
    await p.advance(3000);
    expect(hub.health('AAPL').ticks - before).toBeGreaterThanOrEqual(500);
    await p.advance(15_000);
    expect(check(hub).mismatches).toEqual([]);
    hub.destroy();
  });

  it('weekly candles are derived from daily and follow live ticks', async () => {
    const { p, hub, series } = await boot(['1W']);
    const w = series[0];
    const lastClose = () => w.candles[w.candles.length - 1].c;
    await p.advance(5000);
    expect(lastClose()).toBe(hub.lastPrice('AAPL'));
    expect(hub.series('AAPL', '1D')!.candles.length).toBeGreaterThan(w.candles.length);
    hub.destroy();
  });

  it('destroy leaves no timers behind', async () => {
    const { p, hub, releases } = await boot();
    await p.advance(3000);
    releases.forEach((r) => r());
    hub.destroy();
    await p.advance(100);
    expect(p.pending()).toBe(0);
  });
});

async function hubReconcile(hub: DataHub, p: FakePlatform) {
  const done = hub.reconcile('AAPL', { trustForming: true });
  await p.advance(600);
  await done;
}

describe('rate limiter', () => {
  it('never spends more than 8 credits in any rolling minute', async () => {
    const p = new FakePlatform();
    const lim = new RateLimiter(p);
    const stamps: number[] = [];
    const jobs = Array.from({ length: 30 }, (_, i) => lim.schedule('job' + i, async () => void stamps.push(p.now())));
    await p.advance(5 * 60_000);
    await Promise.all(jobs);
    expect(stamps).toHaveLength(30);
    for (let i = 0; i < stamps.length; i++) {
      const inWindow = stamps.filter((s) => s >= stamps[i] && s < stamps[i] + 60_000).length;
      expect(inWindow).toBeLessThanOrEqual(8);
    }
    expect(lim.usage().day).toBe(30);
  });

  it('runs the visible chart before the watchlist before prefetch, and shares identical requests', async () => {
    const p = new FakePlatform();
    const lim = new RateLimiter(p);
    const order: string[] = [];
    for (let i = 0; i < 8; i++) void lim.schedule('warm' + i, async () => {});
    void lim.schedule('prefetch', async () => void order.push('prefetch'), { priority: 2 });
    void lim.schedule('watch', async () => void order.push('watch'), { priority: 1 });
    const a = lim.schedule('chart', async () => (order.push('chart'), 1), { priority: 0 });
    const b = lim.schedule('chart', async () => (order.push('chart-again'), 2), { priority: 0 });
    expect(a).toBe(b);
    await p.advance(2 * 60_000);
    expect(order).toEqual(['chart', 'watch', 'prefetch']);
  });

  it('stops at the daily budget', async () => {
    const p = new FakePlatform();
    const lim = new RateLimiter(p, undefined, { perMinute: 1000, dailyCap: 5 });
    const results = await Promise.allSettled(Array.from({ length: 7 }, (_, i) => lim.schedule('d' + i, async () => i)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(5);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(2);
  });

  it('backs off 1, 2, 4, 8, 16 then 30 s with up to 30% jitter', () => {
    expect([1, 2, 3, 4, 5, 6, 9].map((a) => backoffDelay(a, () => 0))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(backoffDelay(3, () => 1)).toBeCloseTo(5200);
  });
});

describe('rate limiter across a page reload', () => {
  it('keeps the rolling minute, so a reload cannot spend past 8 credits', async () => {
    const p = new FakePlatform();
    const kv = new MemoryKV();
    const first = new RateLimiter(p, kv);
    for (let i = 0; i < 6; i++) void first.schedule('a' + i, async () => i);
    await p.advance(1000);
    expect(first.usage().minute).toBe(6);

    const second = new RateLimiter(p, kv); // the page reloaded: a new limiter, same key, same minute
    expect(second.usage().minute).toBe(6);
    let ran = 0;
    for (let i = 0; i < 6; i++) void second.schedule('b' + i, async () => ++ran);
    await p.advance(1000);
    expect(ran).toBe(2); // only 2 credits were left in this minute
    await p.advance(61_000);
    expect(ran).toBe(6);
  });
});

describe('shuffle with a full watchlist', () => {
  it('still reorders ticks of each symbol when five symbols share the feed', async () => {
    const { p, hub } = await boot();
    const others = ['MSFT', 'TSLA', 'GOOGL', 'BTC/USD'].map((s) => hub.watch(s));
    await p.advance(2000);
    hub.replay!.setChaos({ shuffle: true });
    await p.advance(60_000);
    expect(hub.health('AAPL').late).toBeGreaterThan(10);
    const r = check(hub);
    expect(r.mismatches).toEqual([]);
    others.forEach((off) => off());
    hub.destroy();
  });
});
