// The data-in source behind the public library API: the host calls setHistory() and pushUpdate(),
// this class keeps the candles right (sorted, de-duplicated, order-independent) and tells the chart.
// It never fetches anything and holds no timers, sockets or DOM: when it needs data it asks the host.
import { TF_MS, type Candle, type Ms, type Tick, type Timeframe } from '../core/types';
import { findCandle, newSeries, TickPipeline, type Series } from './aggregator';
import { mergeRest } from './candleStore';
import type { HubEvent } from './hub';
import { bucketStart } from './market';
import { AbortError } from './platform';
import type { ChartSource } from './source';

/** A candle as a host supplies it. Time is UTC epoch milliseconds of the bucket start. */
export interface CandleInput {
  t: Ms;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

/** A trade or quote as a host supplies it. `volume` is the cumulative session volume, if the feed has one. */
export interface TickInput {
  ts: Ms;
  price: number;
  volume?: number;
}

export interface NeedEvent {
  interval: Timeframe;
  /** Only for older history: load candles before this time. */
  before?: Ms;
}

export interface SourceHealth {
  candles: number; // loaded for the interval on screen
  ticks: number; // ticks applied
  duplicates: number; // identical updates dropped
  late: number; // out-of-order updates merged into the right place
  tooOld: number; // older than loaded history, dropped
  rejected: number; // not a usable number, dropped
  gaps: number; // missing intervals inside the loaded history
}

const isNum = (x: unknown): x is number => typeof x === 'number' && isFinite(x);

export class LocalSource implements ChartSource {
  private series = new Map<Timeframe, Series>();
  private pipeline = new TickPipeline();
  private waiting = new Map<Timeframe, { resolve: (s: Series) => void; reject: (e: unknown) => void }[]>();
  private cbs = new Set<(e: HubEvent) => void>();
  private active: Timeframe | null = null;
  private olderAsked = new Map<Timeframe, Ms>();
  private early: Tick[] = []; // ticks that arrived before any history
  private extra = { duplicates: 0, late: 0, rejected: 0 };
  private gapCache = { key: '', gaps: 0 };
  /** Set by the owner: called when the chart needs data the host has not supplied yet. */
  onNeed: (kind: 'history' | 'older', e: NeedEvent) => void = () => {};

  constructor(
    private now: () => Ms,
    readonly symbol = 'series',
    private tz = 'UTC',
  ) {}

  // ---------- host -> chart ----------

  /** Replace the history of one interval. Input may be unsorted and contain repeats: the last one wins. */
  setHistory(candles: CandleInput[], tf: Timeframe): void {
    const clean = this.normalize(candles, tf);
    const s = newSeries(this.symbol, tf, this.tz);
    if (clean.length) mergeRest(s, clean, { mode: 'initial', formingT: clean[clean.length - 1].t });
    s.syncedAt = this.now();
    const had = this.series.has(tf);
    this.series.set(tf, s);
    this.olderAsked.delete(tf);
    const early = this.early;
    this.early = [];
    for (const t of early) this.pipeline.ingest(t, [s]);
    const waiters = this.waiting.get(tf);
    this.waiting.delete(tf);
    if (waiters) for (const w of waiters) w.resolve(s);
    else if (had && tf === this.active) this.emit({ type: 'reset' }); // the chart reloads onto the new series
  }

  /**
   * Merge more candles into what is loaded: older history, a gap filled after a reconnect, or corrections.
   * Supplied candles win over tick-built ones, except for the newest (still forming) candle.
   */
  mergeHistory(candles: CandleInput[], tf: Timeframe): void {
    const s = this.series.get(tf);
    if (!s || !s.candles.length) return this.setHistory(candles, tf);
    const clean = this.normalize(candles, tf);
    const first = s.candles[0].t;
    const older = clean.filter((c) => c.t < first);
    const rest = clean.filter((c) => c.t >= first);
    if (this.olderAsked.has(tf)) {
      this.olderAsked.delete(tf);
      if (!older.length) s.hasMore = false; // the host answered a request for older history with nothing older
    }
    if (older.length) {
      mergeRest(s, older, { mode: 'older' });
      s.version++;
      this.emit({ type: 'candles', symbol: this.symbol, tf, appended: 0, reason: 'older' });
    }
    if (rest.length) {
      const before = s.candles.length;
      const lastT = Math.max(s.candles[s.candles.length - 1].t, rest[rest.length - 1].t);
      mergeRest(s, rest, { mode: 'backfill', formingT: lastT });
      s.version++;
      this.emit({ type: 'candles', symbol: this.symbol, tf, appended: s.candles.length - before, reason: 'merge' });
    }
    s.syncedAt = this.now();
  }

  /** The host has no older history for this interval: stop asking. */
  endOfHistory(tf: Timeframe): void {
    const s = this.series.get(tf);
    if (s) s.hasMore = false;
    this.olderAsked.delete(tf);
  }

  /** One live update: a tick (aggregated into every loaded interval) or a whole candle for one interval. */
  pushUpdate(u: TickInput | CandleInput, tf?: Timeframe): void {
    if ('price' in u) return this.pushTick(u);
    const interval = tf ?? this.active;
    if (interval) this.pushCandle(u, interval);
  }

  private pushTick(u: TickInput): void {
    if (!isNum(u.ts) || !isNum(u.price) || u.price <= 0) {
      this.extra.rejected++;
      return;
    }
    const tick: Tick = { symbol: this.symbol, ts: u.ts, price: u.price, dayVolume: isNum(u.volume) ? u.volume : undefined, receivedAt: this.now() };
    if (!this.series.size) {
      if (this.early.length < 500) this.early.push(tick); // applied when the first history arrives
      return;
    }
    const lateBefore = this.pipeline.counters.late;
    const res = this.pipeline.ingest(tick, this.series.values());
    if (!res) return; // duplicate: counted, never applied twice
    this.emit({ type: 'tick', tick, late: this.pipeline.counters.late > lateBefore });
    for (const [s, kind] of res) {
      if (kind !== 'too-old') this.emit({ type: 'candles', symbol: this.symbol, tf: s.tf, appended: kind === 'append' || kind === 'insert' ? 1 : 0, reason: 'tick' });
    }
  }

  private pushCandle(u: CandleInput, tf: Timeframe): void {
    const [c] = this.normalize([u], tf);
    const s = this.series.get(tf);
    if (!c || !s) {
      if (!c) this.extra.rejected++;
      return;
    }
    const cs = s.candles;
    const i = findCandle(cs, c.t);
    if (i >= 0) {
      const a = cs[i];
      if (a.o === c.o && a.h === c.h && a.l === c.l && a.c === c.c && a.v === c.v) {
        this.extra.duplicates++;
        return;
      }
      if (i < cs.length - 1) this.extra.late++; // a correction for a candle that already closed
      a.o = c.o;
      a.h = c.h;
      a.l = c.l;
      a.c = c.c;
      a.v = c.v;
      a.lastTickTs = this.now();
      s.aux.delete(a.t);
    } else {
      const at = -(i + 1);
      if (at < cs.length) this.extra.late++; // out of order: goes where its time says, never at the end
      cs.splice(at, 0, { ...c, origin: at < cs.length ? 'backfill' : 'ticks', lastTickTs: this.now() });
    }
    s.version++;
    this.emit({ type: 'candles', symbol: this.symbol, tf, appended: i >= 0 ? 0 : 1, reason: 'tick' });
  }

  /** Sort, drop unusable rows, snap times to the interval's bucket, keep the last of any repeated time. */
  private normalize(input: CandleInput[], tf: Timeframe): Candle[] {
    const byT = new Map<Ms, Candle>();
    for (const r of input) {
      if (!r || !isNum(r.t) || !isNum(r.o) || !isNum(r.h) || !isNum(r.l) || !isNum(r.c)) {
        this.extra.rejected++;
        continue;
      }
      const t = bucketStart(r.t, tf, this.tz);
      byT.set(t, { t, o: r.o, h: Math.max(r.h, r.o, r.c), l: Math.min(r.l, r.o, r.c), c: r.c, v: isNum(r.v) ? r.v : 0, lastTickTs: t, origin: 'rest', flags: 0 });
    }
    return Array.from(byT.values()).sort((a, b) => a.t - b.t);
  }

  // ---------- chart -> source (ChartSource) ----------

  on(cb: (e: HubEvent) => void): () => void {
    this.cbs.add(cb);
    return () => this.cbs.delete(cb);
  }

  acquire(_symbol: string, tf: Timeframe): () => void {
    this.active = tf;
    return () => {};
  }

  load(_symbol: string, tf: Timeframe): Promise<Series> {
    const s = this.series.get(tf);
    if (s) return Promise.resolve(s);
    return new Promise<Series>((resolve, reject) => {
      let list = this.waiting.get(tf);
      if (!list) this.waiting.set(tf, (list = []));
      list.push({ resolve, reject });
      this.onNeed('history', { interval: tf });
    });
  }

  loadOlder(_symbol: string, tf: Timeframe): Promise<void> {
    const s = this.series.get(tf);
    if (!s || !s.hasMore || !s.candles.length) return Promise.resolve();
    const asked = this.olderAsked.get(tf);
    const now = this.now();
    if (asked !== undefined && now - asked < 5000) return Promise.resolve(); // one request at a time
    this.olderAsked.set(tf, now);
    this.onNeed('older', { interval: tf, before: s.candles[0].t });
    return Promise.resolve();
  }

  reconcile(): Promise<void> {
    return Promise.resolve(); // corrections arrive when the host calls mergeHistory()
  }

  nudge(): void {}

  // ---------- inspection ----------

  /** Intervals the chart is waiting for. */
  pending(): Timeframe[] {
    return Array.from(this.waiting.keys());
  }

  has(tf: Timeframe): boolean {
    return this.series.has(tf);
  }

  lastTime(tf: Timeframe): Ms | null {
    const cs = this.series.get(tf)?.candles;
    return cs && cs.length ? cs[cs.length - 1].t : null;
  }

  health(): SourceHealth {
    const s = this.active ? this.series.get(this.active) : undefined;
    const c = this.pipeline.counters;
    return {
      candles: s ? s.candles.length : 0,
      ticks: c.ticks,
      duplicates: c.duplicates + this.extra.duplicates,
      late: c.late + this.extra.late,
      tooOld: c.tooOld,
      rejected: this.extra.rejected,
      gaps: s ? this.countGaps(s) : 0,
    };
  }

  private countGaps(s: Series): number {
    const key = s.tf + ':' + s.version + ':' + s.candles.length;
    if (this.gapCache.key === key) return this.gapCache.gaps;
    const step = TF_MS[s.tf] * 1.5;
    let gaps = 0;
    for (let i = 1; i < s.candles.length; i++) if (s.candles[i].t - s.candles[i - 1].t > step) gaps++;
    this.gapCache = { key, gaps };
    return gaps;
  }

  destroy(): void {
    for (const list of this.waiting.values()) for (const w of list) w.reject(new AbortError());
    this.waiting.clear();
    this.cbs.clear();
    this.series.clear();
    this.early = [];
    this.onNeed = () => {};
  }

  private emit(e: HubEvent): void {
    for (const cb of Array.from(this.cbs)) cb(e);
  }
}
