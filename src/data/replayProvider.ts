// The replay feed's "REST": seed history plus the official record of what the simulated exchange
// actually traded. A hidden ground-truth aggregator receives the clean stream; its candles are
// what a backfill returns, and what the chart is checked against.
import { MINUTE, TF_MS, type Candle, type Ms, type Timeframe } from '../core/types';
import { fmtTime } from '../core/format';
import { applyTick, findCandle, newSeries, type Aux, type Series } from './aggregator';
import type { ReplayFeed } from './feeds/replay';
import { sleep, type Platform } from './platform';
import type { CandleQuery, CandleResponse, FetchOpts, HistoryProvider, Quote, SearchHit } from './rest';
import { basePrice, hashStr, KNOWN, mulberry32, syntheticCandles } from './synthetic';

export const BASE_TFS: Exclude<Timeframe, '1W'>[] = ['1m', '5m', '15m', '1h', '1D'];
const SEED_COUNT: Record<string, number> = { '1m': 10_000, '5m': 6000, '15m': 5000, '1h': 5000, '1D': 2500 };

interface SymState {
  t0: Ms; // where the simulation starts
  price0: number;
  volPerMin: number;
  seeds: Map<Timeframe, Candle[]>;
  real: Set<Timeframe>; // seeds that came from real history rather than the generator
  truth: Map<Timeframe, Series>;
  sinceNew: Map<Timeframe, number>; // clean ticks since the truth series last opened a candle
}

export interface TruthReport {
  total: number;
  matched: number;
  mismatches: string[];
}

export class ReplayProvider implements HistoryProvider {
  private st = new Map<string, SymState>();
  private off: () => void;

  constructor(
    private p: Platform,
    private feed: ReplayFeed,
    private snapshot: (symbol: string, tf: Timeframe) => Candle[] | undefined, // real history captured from live mode
  ) {
    this.off = feed.onClean((tick) => {
      const s = this.st.get(tick.symbol);
      if (!s) return;
      for (const tf of BASE_TFS) {
        const kind = applyTick(s.truth.get(tf)!, tick);
        s.sinceNew.set(tf, kind === 'append' ? 0 : (s.sinceNew.get(tf) ?? 0) + 1);
      }
    });
  }

  destroy(): void {
    this.off();
  }

  private ensure(symbol: string, prefer: Timeframe = '1m'): SymState {
    let s = this.st.get(symbol);
    if (s) return s;
    let t0 = Math.floor(this.p.now() / MINUTE) * MINUTE;
    let price0 = basePrice(symbol);
    for (const tf of [prefer, ...BASE_TFS]) {
      const snap = this.snapshot(symbol, tf);
      if (snap && snap.length > 50) {
        const last = snap[snap.length - 1];
        t0 = Math.ceil((last.t + TF_MS[tf]) / MINUTE) * MINUTE; // continue right after the real data
        price0 = last.c;
        break;
      }
    }
    s = { t0, price0, volPerMin: 20_000, seeds: new Map(), real: new Set(), truth: new Map(), sinceNew: new Map() };
    for (const tf of BASE_TFS) s.truth.set(tf, newSeries(symbol, tf, 'UTC'));
    this.st.set(symbol, s);
    // Match the simulation's volatility and volume to the seed it continues from.
    const seed = this.seed(symbol, prefer === '1W' ? '1D' : prefer, s);
    const tail = seed.slice(-120);
    let sigma = 0.0006;
    if (tail.length > 20) {
      let ss = 0;
      let vs = 0;
      for (let i = 1; i < tail.length; i++) {
        const r = Math.log(tail[i].c / tail[i - 1].c);
        ss += r * r;
        vs += tail[i].v;
      }
      const mins = TF_MS[prefer === '1W' ? '1D' : prefer] / MINUTE;
      sigma = Math.min(0.002, Math.max(0.0003, Math.sqrt(ss / (tail.length - 1) / mins)));
      const vpm = vs / (tail.length - 1) / mins;
      if (vpm > 0) s.volPerMin = vpm;
      // Real history without volume (Twelve Data sends none for crypto): the replay must not invent any,
      // or the new candles would look like a volume spike next to the old ones.
      else if (s.real.size) s.volPerMin = 0;
    }
    this.feed.initSymbol(symbol, { ts: t0, price: price0, sigma, volPerMin: s.volPerMin });
    return s;
  }

  private seed(symbol: string, tf: Timeframe, s: SymState): Candle[] {
    let seed = s.seeds.get(tf);
    if (seed) return seed;
    const snap = this.snapshot(symbol, tf);
    if (snap && snap.length > 50) {
      seed = snap.filter((c) => c.t < s.t0).map((c) => ({ ...c, origin: 'rest' as const, flags: 0 }));
      s.real.add(tf);
    } else {
      seed = syntheticCandles(symbol, tf, s.t0, SEED_COUNT[tf] ?? 5000, s.price0, s.volPerMin);
    }
    s.seeds.set(tf, seed);
    return seed;
  }

  /** Seed history followed by the official candles since the simulation began (seam merged). */
  private official(symbol: string, tf: Timeframe, s: SymState, fromT = -Infinity): { candles: Candle[]; seamT: Ms | null } {
    const seed = this.seed(symbol, tf, s);
    const truth = s.truth.get(tf)!.candles;
    const out: Candle[] = [];
    for (const c of seed) if (c.t >= fromT) out.push({ ...c });
    let seamT: Ms | null = null;
    for (const c of truth) {
      if (c.t < fromT) continue;
      const lastSeed = seed.length ? seed[seed.length - 1] : null;
      if (lastSeed && lastSeed.t === c.t) {
        // the bucket that was forming when the simulation took over
        seamT = c.t;
        const merged: Candle = { t: c.t, o: lastSeed.o, h: Math.max(lastSeed.h, c.h), l: Math.min(lastSeed.l, c.l), c: c.c, v: lastSeed.v + c.v, lastTickTs: c.lastTickTs, origin: 'rest', flags: 0 };
        if (out.length && out[out.length - 1].t === c.t) out[out.length - 1] = merged;
        else out.push(merged);
      } else if (!lastSeed || c.t > lastSeed.t) {
        out.push({ ...c, origin: 'rest', flags: 0 });
      }
    }
    return { candles: out, seamT };
  }

  async candles(symbol: string, tf: Timeframe, q: CandleQuery, _o?: FetchOpts): Promise<CandleResponse> {
    if (tf === '1W') throw new Error('1W is derived from 1D');
    await sleep(this.p, 90 + this.p.random() * 160); // simulated network latency
    const s = this.ensure(symbol, tf);
    if (q.end !== undefined) {
      if (s.real.has(tf)) return { candles: [], asOf: this.feed.simNow(symbol), more: false };
      const first = this.seed(symbol, tf, s)[0];
      const older = syntheticCandles(symbol, tf, q.end, 4000, q.endPrice ?? first.o, s.volPerMin);
      const stillPositive = older.length > 0 && older[0].l > 0;
      return { candles: older.filter((c) => c.t < q.end!), asOf: this.feed.simNow(symbol), more: stillPositive };
    }
    const { candles, seamT } = this.official(symbol, tf, s, q.start ?? -Infinity);
    const truthS = s.truth.get(tf)!;
    const tl = truthS.candles[truthS.candles.length - 1];
    let formingAux: Aux | undefined;
    if (tl) {
      const ta = truthS.aux.get(tl.t);
      if (ta && ta.dvMax !== -Infinity) {
        const seedV = seamT === tl.t ? candles[candles.length - 1].v - tl.v : 0;
        // truth volume = dvMax - base, so the exact baseline is dvMax - v
        formingAux = { dvMin: ta.dvMin, dvMax: ta.dvMax, vOffset: seedV, fixedBase: ta.dvMax - tl.v, firstTickTs: -Infinity };
      }
    }
    return { candles, asOf: this.feed.simNow(symbol), info: { tz: 'UTC', alwaysOpen: true }, formingAux, more: !s.real.has(tf) };
  }

  /** Compare the chart's candles with the clean record. Only candles since the replay began count. */
  groundTruth(symbol: string, tf: Timeframe, chart: Candle[]): TruthReport {
    const rep: TruthReport = { total: 0, matched: 0, mismatches: [] };
    const s = this.st.get(symbol);
    if (!s || tf === '1W') return rep;
    const truth = s.truth.get(tf)!.candles;
    if (!truth.length) return rep;
    const { candles, seamT } = this.official(symbol, tf, s, truth[0].t);
    // The forming candle is still moving; a candle that closed a moment ago may have ticks in flight.
    let end = candles.length - 1;
    if ((s.sinceNew.get(tf) ?? 0) < 8) end--;
    const eq = (a: number, b: number) => Math.abs(a - b) <= Math.abs(b) * 1e-9 + 1e-9;
    for (let i = 0; i < end; i++) {
      const e = candles[i];
      rep.total++;
      const k = findCandle(chart, e.t);
      const label = tf === '1D' ? new Date(e.t).toISOString().slice(0, 10) : fmtTime(e.t);
      if (k < 0) {
        rep.mismatches.push(`${label} missing`);
        continue;
      }
      const c = chart[k];
      const priceOk = eq(c.o, e.o) && eq(c.h, e.h) && eq(c.l, e.l) && eq(c.c, e.c);
      const volOk = e.t === seamT || Math.abs(c.v - e.v) < 0.5;
      if (priceOk && volOk) rep.matched++;
      else rep.mismatches.push(`${label} ${priceOk ? 'volume' : 'price'} differs`);
    }
    return rep;
  }

  async quote(symbol: string): Promise<Quote> {
    await sleep(this.p, 40 + this.p.random() * 80);
    const s = this.ensure(symbol);
    const rnd = mulberry32(hashStr(symbol + '|quote'));
    const pct = (rnd() - 0.45) * 3.2;
    const prevClose = s.price0 / (1 + pct / 100);
    const open = prevClose * (1 + (pct * 0.3) / 100);
    return {
      symbol,
      name: KNOWN[symbol]?.name ?? symbol,
      price: s.price0,
      open,
      high: Math.max(open, s.price0) * 1.004,
      low: Math.min(open, s.price0) * 0.996,
      volume: Math.round(s.volPerMin * 390 * (0.6 + rnd() * 0.6)), // 0 when the symbol has no volume
      prevClose,
      asOf: this.feed.simNow(symbol),
    };
  }

  async search(query: string): Promise<SearchHit[]> {
    await sleep(this.p, 60);
    const q = query.trim().toLowerCase();
    const out: SearchHit[] = [];
    for (const sym of Object.keys(KNOWN)) {
      const k = KNOWN[sym];
      if (sym.toLowerCase().includes(q) || k.name.toLowerCase().includes(q)) out.push({ symbol: sym, name: k.name, exchange: k.exchange, type: k.type, country: 'United States' });
    }
    if (!out.length && /^[a-z./]{1,8}$/.test(q)) out.push({ symbol: query.trim().toUpperCase(), name: 'Simulated instrument', exchange: 'Replay', type: 'Common Stock', country: '' });
    return out.slice(0, 8);
  }
}
