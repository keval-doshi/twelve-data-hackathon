// The data hub: one shared feed, one rate limiter, one candle store per symbol.
// REST gives the official candles, ticks keep the last one moving, and every reconnect
// passes through a backfill so no gap is left behind.
import { MINUTE, type Candle, type FeedStatus, type Ms, type Tick, type Timeframe } from '../core/types';
import { isCoarse, newSeries, TickPipeline, type Series } from './aggregator';
import { loadCandles, loadJSON, saveCandles, saveJSON, TTLCache } from './cache';
import { mergeRest, updateWeeklyTail, weeklyFromDaily } from './candleStore';
import type { BaseFeed } from './feeds/base';
import { ReplayFeed } from './feeds/replay';
import { TwelveDataFeed } from './feeds/twelvedata';
import { Health, type HealthSnapshot } from './health';
import { bucketStart, guessInfo, isMarketOpen, type SymbolInfo } from './market';
import { AbortError, every, sleep, type AbortSignalLike, type KV, type Platform } from './platform';
import { PRIORITY, RateLimiter, type LimiterUsage } from './rateLimiter';
import { ReplayProvider, type TruthReport } from './replayProvider';
import { RestProvider, type HistoryProvider, type Quote, type SearchHit } from './rest';
import { KNOWN } from './synthetic';

export type Mode = 'live' | 'replay';

export interface HubConfig {
  platform: Platform;
  storage?: KV;
  apiKey: string;
  fixtures: boolean;
  mode: Mode;
}

export type HubEvent =
  | { type: 'tick'; tick: Tick; late: boolean }
  | { type: 'candles'; symbol: string; tf: Timeframe; appended: number; reason: 'tick' | 'merge' | 'older' }
  | { type: 'status'; status: FeedStatus }
  | { type: 'reset' }
  | { type: 'notice'; level: 'info' | 'warn' | 'error'; text: string };

export interface HubHealth extends HealthSnapshot {
  status: FeedStatus;
  credits: LimiterUsage;
  mode: Mode;
  polling: boolean;
  delayApprox: boolean; // ticks are stamped per minute, so the delay is an estimate
}

interface SymbolState {
  info: SymbolInfo;
  refs: number;
  active: Map<Timeframe, number>;
  series: Map<Timeframe, Series>;
  loading: Map<Timeframe, Promise<Series>>;
  pipeline: TickPipeline;
  health: Health;
  recent: Tick[];
  buffer: Tick[] | null; // ticks held back while a backfill is running
  lastPrice: number | null;
  wsFailed: boolean;
}

const WS_URL = 'wss://ws.twelvedata.com/v1/quotes/price';

export class DataHub {
  mode: Mode;
  replay: ReplayFeed | null = null;
  private p: Platform;
  private storage?: KV;
  private apiKey: string;
  private fixtures: boolean;
  private limiter: RateLimiter;
  private feed!: BaseFeed;
  private provider!: HistoryProvider;
  private replayProvider: ReplayProvider | null = null;
  private symbols = new Map<string, SymbolState>();
  private listeners = new Set<(e: HubEvent) => void>();
  private quotes: TTLCache<Quote>;
  private snapshots = new Map<string, Candle[]>(); // live history captured for the replay feed to continue from
  private gen = 0;
  private backfillRun = 0;
  private stopPoll: (() => void) | null = null;
  private prevState: FeedStatus;
  private destroyed = false;

  constructor(cfg: HubConfig) {
    this.p = cfg.platform;
    this.storage = cfg.storage;
    this.apiKey = cfg.apiKey;
    this.fixtures = cfg.fixtures;
    this.mode = cfg.mode;
    this.limiter = new RateLimiter(this.p, this.storage);
    this.quotes = new TTLCache<Quote>(this.p);
    this.prevState = { state: 'idle', since: this.p.now() };
    this.build();
  }

  // ---------- events ----------

  on(cb: (e: HubEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(e: HubEvent): void {
    for (const cb of Array.from(this.listeners)) cb(e);
  }

  // ---------- mode ----------

  hasKey(): boolean {
    return !!this.apiKey || this.fixtures;
  }

  private build(): void {
    this.gen++;
    if (this.mode === 'replay') {
      const feed = new ReplayFeed(this.p, { staleMs: 4000, forceMs: 4000, expectTicks: () => true });
      this.replay = feed;
      this.feed = feed;
      this.replayProvider = new ReplayProvider(this.p, feed, (symbol, tf) => this.snapshots.get(symbol + '|' + tf));
      this.provider = this.replayProvider;
    } else {
      this.replay = null;
      this.replayProvider = null;
      const feed = new TwelveDataFeed(this.p, { staleMs: 15_000, forceMs: 30_000, expectTicks: () => this.anyMarketOpen() }, `${WS_URL}?apikey=${encodeURIComponent(this.apiKey)}`);
      feed.onInfo = (info) => {
        for (const s of info.fails) {
          const ss = this.symbols.get(s);
          if (ss) ss.wsFailed = true;
        }
        if (info.fails.length) this.emit({ type: 'notice', level: 'warn', text: `Not streamable on this plan: ${info.fails.join(', ')}. Falling back to REST polling.` });
        if (info.error) this.emit({ type: 'notice', level: 'warn', text: 'Feed: ' + info.error });
      };
      this.feed = feed;
      this.provider = new RestProvider(this.p, this.limiter, { apiKey: this.apiKey, fixtures: this.fixtures });
    }
    this.feed.onTick((t) => this.onTick(t));
    this.feed.onState((s) => this.onState(s));
    const subs = Array.from(this.symbols.entries())
      .filter(([, ss]) => ss.refs > 0)
      .map(([s]) => s);
    if (subs.length) this.feed.subscribe(subs);
    if (this.mode === 'replay' || this.apiKey) this.feed.connect();
    this.stopPoll?.();
    this.stopPoll = this.mode === 'live' && this.apiKey ? every(this.p, 20_000, () => this.poll()) : null;
  }

  private teardown(): void {
    this.feed.close();
    this.replayProvider?.destroy();
    this.stopPoll?.();
    this.stopPoll = null;
  }

  /** Switch between the Twelve Data feed and the replay feed. Charts reload on the 'reset' event. */
  setMode(mode: Mode): void {
    if (mode === this.mode || this.destroyed) return;
    if (this.mode === 'live') {
      // Let the replay continue from the real history that is on screen right now.
      this.snapshots.clear();
      for (const [sym, ss] of this.symbols) {
        for (const [tf, s] of ss.series) if (tf !== '1W' && s.candles.length) this.snapshots.set(sym + '|' + tf, s.candles.map((c) => ({ ...c })));
      }
    }
    this.teardown();
    this.mode = mode;
    this.resetSymbols();
    this.build();
    this.emit({ type: 'reset' });
  }

  setApiKey(key: string): void {
    this.apiKey = key.trim();
    if (this.mode !== 'live') return;
    this.teardown();
    this.resetSymbols();
    this.build();
    this.emit({ type: 'reset' });
  }

  private resetSymbols(): void {
    for (const [symbol, ss] of this.symbols) {
      ss.series.clear();
      ss.loading.clear();
      ss.pipeline = new TickPipeline();
      ss.health = new Health();
      ss.recent = [];
      ss.buffer = null;
      ss.lastPrice = null;
      ss.wsFailed = false;
      ss.info = this.defaultInfo(symbol);
    }
    this.quotes.clear();
  }

  private defaultInfo(symbol: string): SymbolInfo {
    const info = guessInfo(symbol);
    const known = KNOWN[symbol];
    if (known) info.name = known.name;
    if (this.mode === 'replay') {
      info.tz = 'UTC';
      info.alwaysOpen = true;
    }
    return info;
  }

  // ---------- symbols ----------

  private sym(symbol: string): SymbolState {
    let ss = this.symbols.get(symbol);
    if (!ss) {
      ss = {
        info: this.defaultInfo(symbol),
        refs: 0,
        active: new Map(),
        series: new Map(),
        loading: new Map(),
        pipeline: new TickPipeline(),
        health: new Health(),
        recent: [],
        buffer: null,
        lastPrice: null,
        wsFailed: false,
      };
      this.symbols.set(symbol, ss);
    }
    return ss;
  }

  info(symbol: string): SymbolInfo {
    return this.sym(symbol).info;
  }

  /** Subscribe to live ticks for a symbol (watchlist). Returns the release function. */
  watch(symbol: string): () => void {
    const ss = this.sym(symbol);
    if (ss.refs++ === 0) this.feed.subscribe([symbol]);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--ss.refs === 0) this.feed.unsubscribe([symbol]);
    };
  }

  /** A chart is showing (symbol, timeframe): subscribe and keep that series backfilled. */
  acquire(symbol: string, tf: Timeframe): () => void {
    const ss = this.sym(symbol);
    const unwatch = this.watch(symbol);
    ss.active.set(tf, (ss.active.get(tf) ?? 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const n = (ss.active.get(tf) ?? 1) - 1;
      if (n <= 0) ss.active.delete(tf);
      else ss.active.set(tf, n);
      unwatch();
    };
  }

  series(symbol: string, tf: Timeframe): Series | undefined {
    return this.symbols.get(symbol)?.series.get(tf);
  }

  recentTicks(symbol: string): Tick[] {
    return this.symbols.get(symbol)?.recent ?? [];
  }

  lastPrice(symbol: string): number | null {
    return this.symbols.get(symbol)?.lastPrice ?? null;
  }

  // ---------- history ----------

  /** Load a symbol and timeframe. Cached per (symbol, interval); identical loads share one promise. */
  async load(symbol: string, tf: Timeframe, o: { signal?: AbortSignalLike; priority?: number } = {}): Promise<Series> {
    const ss = this.sym(symbol);
    if (tf === '1W') {
      // 1W is built from the 1D base series: no extra credit, and the two can never disagree.
      const daily = await this.load(symbol, '1D', o);
      let w = ss.series.get('1W');
      if (!w) {
        w = newSeries(symbol, '1W', ss.info.tz);
        w.candles = weeklyFromDaily(daily.candles);
        w.hasMore = daily.hasMore;
        w.syncedAt = daily.syncedAt;
        ss.series.set('1W', w);
      }
      return w;
    }
    const have = ss.series.get(tf);
    if (have) return have;
    const pending = ss.loading.get(tf);
    if (pending) return pending;
    const gen = this.gen;
    const key = symbol + '|' + tf;
    const pr = (async () => {
      let res;
      try {
        res = await this.provider.candles(symbol, tf, { count: 5000 }, { signal: o.signal, priority: o.priority ?? PRIORITY.chart });
      } catch (e) {
        if (e instanceof AbortError || (e as Error)?.name === 'AbortError') throw e;
        const saved = this.mode === 'live' ? loadCandles(this.storage, key) : null;
        if (!saved) throw e;
        const mins = Math.round((this.p.now() - saved.savedAt) / MINUTE);
        this.emit({ type: 'notice', level: 'warn', text: `${(e as Error).message || 'History unavailable'} Showing the last saved load (${mins} min old).` });
        res = { candles: saved.candles, asOf: saved.savedAt, more: false };
      }
      if (gen !== this.gen) throw new AbortError();
      if (res.info) Object.assign(ss.info, res.info);
      const s = newSeries(symbol, tf, ss.info.tz);
      mergeRest(s, res.candles, { mode: 'initial', formingT: bucketStart(res.asOf, tf, ss.info.tz), formingAux: res.formingAux });
      s.hasMore = res.more ?? res.candles.length >= 200;
      s.syncedAt = this.p.now();
      if (!s.candles.length) throw new Error(`No history returned for ${symbol} (${tf}).`);
      ss.series.set(tf, s);
      if (ss.lastPrice === null) ss.lastPrice = s.candles[s.candles.length - 1].c;
      if (this.mode === 'live' && !this.fixtures) saveCandles(this.storage, key, s.candles, s.syncedAt);
      return s;
    })();
    ss.loading.set(tf, pr);
    const clear = () => {
      if (ss.loading.get(tf) === pr) ss.loading.delete(tf);
    };
    pr.then(clear, clear);
    return pr;
  }

  /** Fetch older bars (end_date = first loaded candle). Returns how many candles were prepended. */
  async loadOlder(symbol: string, tf: Timeframe): Promise<number> {
    const ss = this.sym(symbol);
    const s = ss.series.get(tf);
    if (!s || !s.hasMore || s.loadingOlder || !s.candles.length) return 0;
    if (tf === '1W') {
      const before = s.candles.length;
      s.loadingOlder = true;
      try {
        await this.loadOlder(symbol, '1D');
        const d = ss.series.get('1D');
        if (d) {
          s.candles = weeklyFromDaily(d.candles);
          s.hasMore = d.hasMore;
          s.version++;
        }
      } finally {
        s.loadingOlder = false;
      }
      const added = s.candles.length - before;
      if (added > 0) this.emit({ type: 'candles', symbol, tf, appended: 0, reason: 'older' });
      return added;
    }
    s.loadingOlder = true;
    const gen = this.gen;
    try {
      const first = s.candles[0];
      const res = await this.provider.candles(symbol, tf, { end: first.t, endPrice: first.o, count: 5000 }, { priority: PRIORITY.prefetch });
      if (gen !== this.gen) return 0;
      const older = res.candles.filter((c) => c.t < first.t);
      if (!older.length) {
        s.hasMore = false;
        return 0;
      }
      mergeRest(s, older, { mode: 'older' });
      s.hasMore = res.more ?? older.length > 50;
      this.emit({ type: 'candles', symbol, tf, appended: 0, reason: 'older' });
      return older.length;
    } catch {
      s.hasMore = false; // do not hammer the API from the scroll handler
      return 0;
    } finally {
      s.loadingOlder = false;
    }
  }

  /**
   * Fetch /time_series from the last REST-confirmed candle (inclusive) and merge.
   * Used after every reconnect, after a stale spell, and when ticks were flagged as a feed error.
   */
  async reconcile(symbol: string, opts: { trustForming?: boolean; from?: Ms } = {}): Promise<void> {
    const ss = this.symbols.get(symbol);
    if (!ss) return;
    const gen = this.gen;
    const jobs: Promise<void>[] = [];
    for (const [tf, s] of Array.from(ss.series)) {
      if (tf === '1W' || !s.candles.length) continue;
      if (this.mode === 'live' && !ss.active.has(tf) && !(tf === '1D' && ss.active.has('1W'))) {
        // Not on screen: drop it rather than spend a credit. It reloads fresh when next opened.
        ss.series.delete(tf);
        if (tf === '1D') ss.series.delete('1W');
        continue;
      }
      const start = Math.min(opts.from ?? Infinity, s.lastRestT ?? s.candles[s.candles.length - 1].t);
      jobs.push(
        this.provider.candles(symbol, tf, { start, count: 5000 }, { priority: PRIORITY.chart }).then((res) => {
          if (gen !== this.gen || ss.series.get(tf) !== s) return;
          const before = s.candles.length;
          const st = mergeRest(s, res.candles, {
            mode: 'backfill',
            formingT: bucketStart(res.asOf, tf, ss.info.tz),
            formingAux: res.formingAux,
            trustForming: opts.trustForming,
          });
          s.syncedAt = this.p.now();
          ss.health.gapsBackfilled += st.backfilled;
          ss.health.revised += st.revised;
          ss.health.confirmed += st.confirmed;
          let appended = s.candles.length - before;
          this.emit({ type: 'candles', symbol, tf, appended, reason: 'merge' });
          const w = ss.series.get('1W');
          if (tf === '1D' && w) {
            appended = updateWeeklyTail(w.candles, s.candles);
            w.version++;
            this.emit({ type: 'candles', symbol, tf: '1W', appended, reason: 'merge' });
          }
        }),
      );
    }
    await Promise.all(jobs);
  }

  // ---------- live ticks ----------

  private onTick(tick: Tick): void {
    const ss = this.symbols.get(tick.symbol);
    if (!ss) return;
    if (ss.buffer) {
      ss.buffer.push(tick); // backfilling: hold new ticks, replay them after the merge
      return;
    }
    this.process(ss, tick);
  }

  private process(ss: SymbolState, tick: Tick): void {
    const lateBefore = ss.pipeline.counters.late;
    const base: Series[] = [];
    for (const [tf, s] of ss.series) if (tf !== '1W') base.push(s);
    const res = ss.pipeline.ingest(tick, base);
    if (!res) return; // duplicate: counted, never applied twice
    const late = ss.pipeline.counters.late > lateBefore;
    ss.health.recordTick(Math.max(0, tick.receivedAt - tick.ts), this.p.now(), isCoarse(tick));
    if (!late) ss.lastPrice = tick.price;
    ss.recent.push(tick);
    if (ss.recent.length > 40) ss.recent.splice(0, ss.recent.length - 40);
    this.emit({ type: 'tick', tick, late });
    for (const [s, kind] of res) {
      if (kind === 'too-old') continue;
      this.emit({ type: 'candles', symbol: tick.symbol, tf: s.tf, appended: kind === 'append' ? 1 : 0, reason: 'tick' });
      if (s.tf === '1D') {
        const w = ss.series.get('1W');
        if (w) {
          const appended = updateWeeklyTail(w.candles, s.candles);
          w.version++;
          this.emit({ type: 'candles', symbol: tick.symbol, tf: '1W', appended, reason: 'tick' });
        }
      }
    }
  }

  private onState(status: FeedStatus): void {
    const prev = this.prevState;
    this.prevState = status;
    this.emit({ type: 'status', status });
    if (this.mode === 'live' && status.state === 'reconnecting' && status.attempt === 3) {
      const text = status.flapping
        ? 'The live socket keeps being closed right after it opens. Twelve Data allows one connection per key: close other tabs or devices using this key. Retrying more slowly.'
        : 'The WebSocket keeps failing (does this key\'s plan include streaming?). Polling REST prices every 20 s until it connects.';
      this.emit({ type: 'notice', level: 'warn', text });
    }
    if (status.state === 'backfilling') void this.runBackfill();
    else if (prev.state === 'stale' && status.state === 'live') {
      // Ticks are flowing again, but whatever happened during the silence was missed.
      const minGap = this.mode === 'replay' ? 0 : 20_000;
      if (this.p.now() - prev.since >= minGap) for (const [symbol, ss] of this.symbols) if (ss.series.size) void this.reconcile(symbol).catch(() => {});
    }
  }

  private async runBackfill(): Promise<void> {
    const run = ++this.backfillRun;
    const gen = this.gen;
    const current = () => gen === this.gen && run === this.backfillRun && !this.destroyed;
    for (const ss of this.symbols.values()) if (!ss.buffer) ss.buffer = [];
    const work = (async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await Promise.all(Array.from(this.symbols.entries()).map(([symbol, ss]) => (ss.series.size ? this.reconcile(symbol) : Promise.resolve())));
          return;
        } catch {
          await sleep(this.p, 2000);
        }
        if (!current()) return;
      }
      this.emit({ type: 'notice', level: 'warn', text: 'Backfill failed: a gap may remain until the next sync.' });
    })();
    // Ticks are held back while REST fills the gap, but never for long: if REST is slow or out of credits,
    // the chart goes live again after 6 s and the gap is merged in when the answer arrives.
    await Promise.race([work, sleep(this.p, 6000)]);
    if (!current()) return;
    for (const ss of this.symbols.values()) {
      const buf = ss.buffer;
      ss.buffer = null;
      if (buf) for (const t of buf) this.process(ss, t); // the dedupe set removes any overlap
    }
    this.feed.backfillDone();
  }

  /** REST polling for symbols the WebSocket cannot stream on this plan (or while it stays down). */
  private poll(): void {
    if (this.mode !== 'live' || !this.provider.price) return;
    const st = this.feed.getStatus();
    const feedDown = st.state === 'reconnecting' && (st.attempt ?? 0) >= 3;
    for (const [symbol, ss] of this.symbols) {
      if (!ss.active.size || !(ss.wsFailed || feedDown)) continue;
      if (!isMarketOpen(ss.info, this.p.now())) continue;
      this.provider
        .price(symbol, { priority: PRIORITY.watchlist })
        .then((price) => {
          const now = this.p.now();
          if (isFinite(price)) this.process(ss, { symbol, ts: Math.floor(now / 1000) * 1000, price, receivedAt: now });
        })
        .catch(() => {});
    }
  }

  private anyMarketOpen(): boolean {
    const now = this.p.now();
    for (const ss of this.symbols.values()) if (ss.refs > 0 && !ss.wsFailed && isMarketOpen(ss.info, now)) return true;
    return false;
  }

  // ---------- status and health ----------

  /** The state shown for one symbol. A closed market is never shown as stale. */
  status(symbol: string): FeedStatus {
    const st = this.feed.getStatus();
    if (this.mode !== 'live') return st;
    const ss = this.symbols.get(symbol);
    if (!ss) return st;
    if (st.state === 'idle' && this.fixtures) return { ...st, detail: 'fixtures' };
    if (st.state !== 'live' && st.state !== 'stale' && st.state !== 'closed') return st;
    const now = this.p.now();
    const last = ss.health.lastTickAt;
    if (!isMarketOpen(ss.info, now)) return last !== null && now - last < 60_000 ? { ...st, state: 'live' } : { state: 'closed', since: st.since };
    if (ss.wsFailed) return { state: 'live', since: st.since, detail: 'polling' };
    const quietSince = last ?? st.since;
    if (now - quietSince > 15_000) return { state: 'stale', since: quietSince + 15_000 };
    return { ...st, state: 'live' };
  }

  health(symbol: string): HubHealth {
    const ss = this.sym(symbol);
    const now = this.p.now();
    const c = ss.pipeline.counters;
    return {
      ticks: c.ticks,
      duplicates: c.duplicates,
      late: c.late,
      tooOld: c.tooOld,
      gapsBackfilled: ss.health.gapsBackfilled,
      revised: ss.health.revised,
      confirmed: ss.health.confirmed,
      delayMs: ss.health.delay(),
      delayApprox: ss.health.coarse,
      updatesPerSec: ss.health.updatesPerSec(now),
      lastTickAt: ss.health.lastTickAt,
      status: this.status(symbol),
      credits: this.limiter.usage(),
      mode: this.mode,
      polling: ss.wsFailed,
    };
  }

  /** Chaos mode: compare the chart's candles with the hidden clean aggregator. */
  groundTruth(symbol: string, tf: Timeframe): TruthReport | null {
    if (!this.replayProvider) return null;
    const base = tf === '1W' ? '1D' : tf;
    const s = this.series(symbol, base);
    if (!s) return null;
    return this.replayProvider.groundTruth(symbol, base, s.candles);
  }

  // ---------- quotes and search ----------

  async quote(symbol: string): Promise<Quote> {
    const hit = this.quotes.get(symbol);
    if (hit) return hit;
    const key = 'sv.quote.' + symbol;
    if (this.mode === 'live') {
      const saved = loadJSON<Quote>(this.storage, key);
      if (saved && this.p.now() - saved.asOf < 10 * MINUTE) {
        this.quotes.set(symbol, saved, 5 * MINUTE);
        return saved;
      }
    }
    const gen = this.gen;
    const q = await this.provider.quote(symbol, { priority: PRIORITY.watchlist });
    if (gen !== this.gen) throw new AbortError();
    this.quotes.set(symbol, q, 5 * MINUTE);
    const ss = this.sym(symbol);
    if (q.name && q.name !== symbol) ss.info.name = q.name;
    if (ss.lastPrice === null) ss.lastPrice = q.price;
    if (this.mode === 'live') saveJSON(this.storage, key, q); // a reload inside 10 minutes costs no quote credits
    return q;
  }

  search(query: string, signal?: AbortSignalLike): Promise<SearchHit[]> {
    return this.provider.search(query, { signal, priority: PRIORITY.chart });
  }

  // ---------- lifecycle ----------

  /** The `online` event fired, or the tab became visible after being hidden. */
  nudge(): void {
    this.feed.nudge();
  }

  socketsOpen(): number {
    if (this.feed instanceof TwelveDataFeed) return this.feed.isOpen() ? 1 : 0;
    return 0;
  }

  destroy(): void {
    this.destroyed = true;
    this.gen++;
    this.teardown();
    this.limiter.destroy();
    this.listeners.clear();
    this.symbols.clear();
  }
}
