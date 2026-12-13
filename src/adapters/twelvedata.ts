// The only file that knows Twelve Data. It talks to the chart through the public API alone:
// needHistory / needOlder in, setHistory / mergeHistory / pushUpdate out.
//
//   const chart = createChart(el);
//   const disconnect = connectTwelveData(chart, { apiKey, symbol: 'BTC/USD' });
import type { Chart, Interval } from '../index';
import type { Candle, FeedStatus } from '../core/types';
import { weeklyFromDaily } from '../data/candleStore';
import { TwelveDataFeed } from '../data/feeds/twelvedata';
import { guessInfo, isMarketOpen } from '../data/market';
import type { Platform, WSLike } from '../data/platform';
import { RateLimiter } from '../data/rateLimiter';
import { RestProvider } from '../data/rest';
import { Disposer } from '../render/track';

export interface TwelveDataConfig {
  apiKey: string;
  symbol: string;
  /** REST credits per rolling minute. Default 8, the free plan. */
  creditsPerMinute?: number;
  onStatus?: (s: FeedStatus) => void;
  onError?: (message: string) => void;
}

const WS_URL = 'wss://ws.twelvedata.com/v1/quotes/price';

/** Streams one symbol into a chart. Returns the disconnect function; chart.destroy() also disconnects. */
export function connectTwelveData(chart: Chart, cfg: TwelveDataConfig): () => void {
  const d = new Disposer(); // every timer and the socket of this connection
  let closed = false;

  const timers = new Map<number, () => void>();
  let timerSeq = 0;
  const platform: Platform = {
    now: () => Date.now(),
    setTimeout(fn, ms) {
      const id = ++timerSeq;
      timers.set(
        id,
        d.timeout(() => {
          timers.delete(id);
          fn();
        }, ms),
      );
      return id;
    },
    clearTimeout(handle) {
      timers.get(handle as number)?.();
      timers.delete(handle as number);
    },
    fetch: (url, init) => fetch(url, init as RequestInit),
    createSocket(url) {
      const ws = new WebSocket(url);
      const t = d.track('sockets', () => ws.close());
      ws.addEventListener('close', t.done, { once: true });
      return ws as unknown as WSLike;
    },
    random: Math.random,
  };

  const info = guessInfo(cfg.symbol);
  const limiter = new RateLimiter(platform, undefined, { perMinute: cfg.creditsPerMinute ?? 8 });
  const rest = new RestProvider(platform, limiter, { apiKey: cfg.apiKey, fixtures: false });
  const feed = new TwelveDataFeed(platform, { staleMs: 15_000, forceMs: 30_000, expectTicks: () => isMarketOpen(info, Date.now()) }, `${WS_URL}?apikey=${encodeURIComponent(cfg.apiKey)}`);

  const fail = (e: unknown) => {
    if (!closed && (e as { name?: string })?.name !== 'AbortError') cfg.onError?.((e as Error)?.message ?? String(e));
  };
  /** 1W has no endpoint of its own here: it is built from daily candles, so the two can never disagree. */
  const candles = async (interval: Interval, q: { start?: number; end?: number }): Promise<Candle[]> => {
    const res = await rest.candles(cfg.symbol, interval === '1W' ? '1D' : interval, { count: 5000, ...q });
    return interval === '1W' ? weeklyFromDaily(res.candles) : res.candles;
  };

  const offs = [
    chart.on('needHistory', ({ interval }) => {
      candles(interval, {})
        .then((cs) => !closed && chart.setHistory(cs, interval))
        .catch(fail);
    }),
    chart.on('needOlder', ({ interval, before }) => {
      candles(interval, { end: before })
        .then((cs) => {
          if (closed) return;
          const older = cs.filter((c) => before === undefined || c.t < before);
          if (older.length) chart.mergeHistory(older, interval);
          else chart.endOfHistory(interval);
        })
        .catch(fail);
    }),
    feed.onTick((t) => !closed && chart.pushUpdate({ ts: t.ts, price: t.price, volume: t.dayVolume })),
    feed.onState((s) => {
      if (closed) return;
      cfg.onStatus?.(s);
      if (s.state !== 'backfilling') return;
      // Reconnected: fetch what was missed, merge it (REST wins on closed candles), then go live again.
      const interval = chart.interval;
      const from = chart.lastTime();
      candles(interval, from === null ? {} : { start: from })
        .then((cs) => !closed && chart.mergeHistory(cs, interval))
        .catch(fail)
        .then(() => !closed && feed.backfillDone());
    }),
  ];
  feed.subscribe([cfg.symbol]);
  feed.connect();

  let detach: () => void = () => {};
  const disconnect = () => {
    if (closed) return;
    closed = true;
    for (const off of offs) off();
    feed.close();
    limiter.destroy();
    d.dispose();
    timers.clear();
    detach();
  };
  detach = chart.attach({ resources: () => d.counts(), dispose: disconnect });
  return disconnect;
}
