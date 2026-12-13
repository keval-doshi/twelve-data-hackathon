// Ticks -> candles. Twelve Data streams single price ticks, so candles are built here.
// The rules are order-independent: the same ticks in any order give identical candles,
// which is what makes shuffled and duplicated feeds harmless.
import { FLAG_PROVISIONAL, type Candle, type Ms, type Tick, type Timeframe } from '../core/types';
import { bucketStart, dayStart } from './market';

/** Per-candle bookkeeping for ticks: which tick opened it, and the day-volume counter range seen. */
export interface Aux {
  dvMin: number; // smallest day_volume seen in this bucket
  dvMax: number; // largest day_volume seen in this bucket
  vOffset: number; // volume already known before ticks (REST value of a forming candle)
  firstTickTs: number; // earliest tick applied; -Infinity when the open came from REST
  own?: boolean; // baseline is this bucket's own first tick (previous bucket's counter unknown)
  fixedBase?: number; // explicit baseline day_volume (replay REST knows it exactly)
  locked?: boolean; // REST has confirmed this candle: ticks may still widen H/L, never change volume
}

export interface Series {
  symbol: string;
  tf: Timeframe;
  tz: string;
  candles: Candle[];
  aux: Map<Ms, Aux>;
  historyStart: Ms | null; // first REST-loaded candle; ticks older than this are dropped
  lastRestT: Ms | null; // newest closed candle confirmed by REST
  hasMore: boolean; // older history may exist
  loadingOlder: boolean;
  syncedAt: Ms;
  version: number;
}

export function newSeries(symbol: string, tf: Timeframe, tz: string): Series {
  return { symbol, tf, tz, candles: [], aux: new Map(), historyStart: null, lastRestT: null, hasMore: true, loadingOlder: false, syncedAt: 0, version: 0 };
}

export type ApplyKind = 'append' | 'update' | 'insert' | 'too-old';

/** Index of the candle with time t, or (-(insertion point) - 1) when absent. */
export function findCandle(cs: Candle[], t: Ms): number {
  let lo = 0;
  let hi = cs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const mt = cs[mid].t;
    if (mt === t) return mid;
    if (mt < t) lo = mid + 1;
    else hi = mid - 1;
  }
  return -(lo + 1);
}

function recomputeVolume(s: Series, i: number): void {
  const cs = s.candles;
  if (i < 0 || i >= cs.length) return;
  const a = s.aux.get(cs[i].t);
  if (!a || a.locked || a.dvMax === -Infinity) return;
  let base: number;
  if (a.fixedBase !== undefined) base = a.fixedBase;
  else if (a.own) base = a.dvMin;
  else {
    const p = i > 0 ? s.aux.get(cs[i - 1].t) : undefined;
    if (p && p.dvMax !== -Infinity) {
      // dv = dayVolume - lastDayVolume. A new day (or a counter that went backwards) means it reset.
      const sameDay = s.tf !== '1D' && dayStart(cs[i - 1].t, s.tz) === dayStart(cs[i].t, s.tz);
      base = sameDay && p.dvMax <= a.dvMin ? p.dvMax : 0;
    } else {
      base = s.tf === '1D' ? 0 : a.dvMin;
    }
  }
  cs[i].v = a.vOffset + Math.max(0, a.dvMax - base);
}

/** Apply one tick to one series. Never edits prices: a bad print is kept as it came. */
export function applyTick(s: Series, tick: Tick): ApplyKind {
  const cs = s.candles;
  const n = cs.length;
  const t = bucketStart(tick.ts, s.tf, s.tz);
  const p = tick.price;
  const dv = tick.dayVolume;

  // Older than loaded history: drop it, never create a hole in the middle.
  if (n && s.historyStart !== null && t < cs[0].t) return 'too-old';

  let i: number;
  let kind: ApplyKind = 'update';
  if (n && cs[n - 1].t === t) i = n - 1;
  else if (!n || t > cs[n - 1].t) {
    i = n;
    kind = 'append';
  } else {
    i = findCandle(cs, t);
    if (i < 0) {
      i = -(i + 1);
      kind = 'insert';
    }
  }

  if (kind !== 'update') {
    // New bucket: o = h = l = c = price, origin 'ticks', flagged provisional until REST confirms.
    const c: Candle = { t, o: p, h: p, l: p, c: p, v: 0, lastTickTs: tick.ts, origin: 'ticks', flags: FLAG_PROVISIONAL };
    if (kind === 'append') cs.push(c);
    else cs.splice(i, 0, c);
    s.aux.set(t, { dvMin: dv ?? Infinity, dvMax: dv ?? -Infinity, vOffset: 0, firstTickTs: tick.ts });
  } else {
    const c = cs[i];
    let a = s.aux.get(t);
    if (!a && i === n - 1) {
      // First tick into the forming candle that REST gave us: its open and volume so far are REST's.
      a = { dvMin: Infinity, dvMax: -Infinity, vOffset: c.v, firstTickTs: -Infinity, own: true };
      s.aux.set(t, a);
    }
    if (p > c.h) c.h = p;
    if (p < c.l) c.l = p;
    if (tick.ts >= c.lastTickTs) {
      c.c = p; // the close follows the newest tick only, so a late tick cannot move it
      c.lastTickTs = tick.ts;
    }
    if (a) {
      if (tick.ts < a.firstTickTs) {
        c.o = p; // an earlier tick arrived late: it is the true open
        a.firstTickTs = tick.ts;
      }
      if (dv !== undefined) {
        if (dv < a.dvMin) a.dvMin = dv;
        if (dv > a.dvMax) a.dvMax = dv;
      }
    }
  }
  if (dv !== undefined) {
    recomputeVolume(s, i);
    recomputeVolume(s, i + 1); // its baseline is this bucket's counter
  }
  s.version++;
  return kind;
}

/**
 * Twelve Data sends no sequence numbers, so a duplicate is a tick with the same
 * symbol, timestamp, price and day volume. The last 5,000 keys are remembered.
 */
/** Twelve Data stamps live ticks to the whole minute and sends no volume for crypto and forex. */
export function isCoarse(t: Tick): boolean {
  return t.dayVolume === undefined && t.ts % 60_000 === 0;
}

export class TickDeduper {
  private set = new Set<string>();
  private ring: string[] = [];
  private head = 0;
  constructor(private cap = 5000) {}

  /** Returns true when this exact tick was already seen. */
  seen(t: Tick): boolean {
    // Minute-stamped ticks without volume cannot be told apart from a real repeat of the same price
    // (A, B, A within one minute is normal), so they are never dropped. A true duplicate of one is harmless:
    // it cannot change open, high, low or close.
    if (isCoarse(t)) return false;
    const key = t.symbol + '|' + t.ts + '|' + t.price + '|' + (t.dayVolume ?? '');
    if (this.set.has(key)) return true;
    if (this.ring.length < this.cap) this.ring.push(key);
    else {
      this.set.delete(this.ring[this.head]);
      this.ring[this.head] = key;
      this.head = (this.head + 1) % this.cap;
    }
    this.set.add(key);
    return false;
  }
}

export interface PipelineCounters {
  ticks: number;
  duplicates: number;
  late: number;
  tooOld: number;
}

/**
 * One symbol's tick pipeline: dedupe, late detection, then fan out to every loaded timeframe,
 * so 5m and 1h can never disagree about the same tick.
 */
export class TickPipeline {
  readonly counters: PipelineCounters = { ticks: 0, duplicates: 0, late: 0, tooOld: 0 };
  private dedupe = new TickDeduper();
  private newest = -Infinity;

  /** Returns per-series results, or null when the tick was a duplicate. */
  ingest(tick: Tick, series: Iterable<Series>): Map<Series, ApplyKind> | null {
    if (this.dedupe.seen(tick)) {
      this.counters.duplicates++;
      return null;
    }
    this.counters.ticks++;
    if (tick.ts < this.newest) this.counters.late++;
    else this.newest = tick.ts;
    const out = new Map<Series, ApplyKind>();
    let dropped = false;
    for (const s of series) {
      const k = applyTick(s, tick);
      if (k === 'too-old') dropped = true;
      out.set(s, k);
    }
    if (dropped) this.counters.tooOld++;
    return out;
  }
}
