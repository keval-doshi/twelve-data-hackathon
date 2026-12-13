// Replay feed: same interface as the Twelve Data feed, but the ticks come from a seeded
// simulation (or a recorded price path) and can be broken on purpose. The clean stream is
// also published separately so a hidden ground-truth aggregator can prove the chart is right.
import { DAY, type Ms, type Tick } from '../../core/types';
import { every, type Platform } from '../platform';
import { gauss, hashStr, mulberry32, priceDecimals } from '../synthetic';
import { BaseFeed, type FeedOpts } from './base';

export interface ChaosFlags {
  duplicates: boolean; // 20% of ticks are delivered twice
  shuffle: boolean; // ticks are reordered within a 5-tick window
  paused: boolean; // socket stays open but nothing arrives (silent stale feed)
}

interface Sim {
  symbol: string;
  ts: Ms; // simulated clock
  price: number;
  dayVol: number;
  dayKey: number;
  sigma: number; // per-minute volatility
  volPerMin: number;
  decimals: number;
  rnd: () => number;
  drift: number;
  driftLeft: number;
  volBoost: number;
  boostLeft: number;
  pendingBad: number; // one-tick bad print, as a fraction (e.g. -0.08)
  recording: number[] | null; // recorded prices: their returns drive the walk
  recIdx: number;
}

export interface SimInit {
  ts: Ms;
  price: number;
  sigma?: number;
  volPerMin?: number;
}

const TICK_MS = 250; // wall-clock spacing of generated ticks

export class ReplayFeed extends BaseFeed {
  speed = 5; // simulated ms per wall ms
  readonly chaos: ChaosFlags = { duplicates: false, shuffle: false, paused: false };
  private sims = new Map<string, Sim>();
  private cleanCbs = new Set<(t: Tick) => void>();
  private stopLoop: (() => void) | null = null;
  private down = false;
  private downUntil = 0;
  private shuffleBufs = new Map<string, Tick[]>(); // one window per symbol: mixing symbols would shuffle nothing
  private wrong: { factor: number; ticksLeft: number } | null = null;
  private burstTimers: unknown[] = [];
  private recordings = new Map<string, number[]>();

  constructor(p: Platform, o: FeedOpts) {
    super(p, o);
    this.backoffScale = 0.6; // keep the demo brisk: 0.6, 1.2, 2.4 s ...
  }

  // ----- simulation set-up -----

  initSymbol(symbol: string, init: SimInit): void {
    if (this.sims.has(symbol)) return;
    this.sims.set(symbol, {
      symbol,
      ts: init.ts,
      price: init.price,
      dayVol: 0,
      dayKey: Math.floor(init.ts / DAY),
      sigma: init.sigma ?? 0.0006,
      volPerMin: init.volPerMin ?? 20_000, // 0 = this symbol reports no volume
      decimals: priceDecimals(init.price),
      rnd: mulberry32(hashStr(symbol) ^ 0x9e3779b9),
      drift: 0,
      driftLeft: 0,
      volBoost: 1,
      boostLeft: 0,
      pendingBad: 0,
      recording: this.recordings.get(symbol) ?? null,
      recIdx: 0,
    });
  }

  hasSymbol(symbol: string): boolean {
    return this.sims.has(symbol);
  }

  /** Recorded prices (e.g. 30-60 minutes of BTC/USD): the replay follows their returns. */
  setRecording(symbol: string, prices: number[]): void {
    if (prices.length < 10) return;
    this.recordings.set(symbol, prices);
    const sim = this.sims.get(symbol);
    if (sim) sim.recording = prices;
  }

  simNow(symbol: string): Ms {
    return this.sims.get(symbol)?.ts ?? this.p.now();
  }

  simPrice(symbol: string): number | undefined {
    return this.sims.get(symbol)?.price;
  }

  /** The clean, in-order stream, before any transport fault is applied. */
  onClean(cb: (t: Tick) => void): () => void {
    this.cleanCbs.add(cb);
    return () => this.cleanCbs.delete(cb);
  }

  // ----- chaos injectors -----

  setChaos(flags: Partial<ChaosFlags>): void {
    Object.assign(this.chaos, flags);
    if (!this.chaos.shuffle) this.flushShuffle();
  }

  /** Kill the connection. Reconnect attempts fail until `ms` has passed. */
  drop(ms = 4000): void {
    this.down = true;
    this.downUntil = this.p.now() + ms;
    this.dropped('connection dropped (chaos)');
  }

  /** One wild tick, as the exchange itself printed it: it is part of the true record. */
  badPrint(symbol: string, pct = -0.08): void {
    const sim = this.sims.get(symbol);
    if (sim) sim.pendingBad = pct;
  }

  /** The feed shows a wrong price for a while (transport fault: the true record is unaffected). */
  wrongPrice(pct = -0.045, ticks = 36): void {
    this.wrong = { factor: 1 + pct, ticksLeft: ticks };
  }

  /** A genuine move: steady drift over about one candle with heavy volume behind it. */
  realMove(symbol: string, pct = 0.025): void {
    const sim = this.sims.get(symbol);
    if (!sim) return;
    const n = Math.max(12, Math.round(60_000 / (TICK_MS * this.speed)));
    sim.drift = Math.log(1 + pct) / n;
    sim.driftLeft = n;
    sim.volBoost = 6;
    sim.boostLeft = n * 2;
  }

  /** Missing interval: the market clock jumps ahead and nothing trades in between. No candles exist for that time. */
  skip(ms: number): void {
    for (const sim of this.sims.values()) sim.ts += ms;
  }

  /** Open-bell burst: `n` ticks in one second. */
  burst(n = 500): void {
    const batches = 10;
    const per = Math.ceil(n / batches);
    for (let b = 0; b < batches; b++) {
      const h = this.p.setTimeout(() => {
        const dt = Math.max(1, (100 * this.speed) / per);
        for (const sim of this.activeSims()) for (let i = 0; i < per; i++) this.deliver(this.generate(sim, dt));
      }, b * 100);
      this.burstTimers.push(h);
    }
  }

  // ----- transport -----

  protected open(): void {
    if (this.down && this.p.now() < this.downUntil) {
      // still unreachable: fail this attempt, backoff grows
      this.p.setTimeout(() => this.started && this.down && this.dropped('still unreachable'), 150);
      return;
    }
    this.down = false;
    this.chaos.paused = false; // a fresh connection clears a silent socket
    this.shuffleBufs.clear();
    if (!this.stopLoop) this.stopLoop = every(this.p, TICK_MS, () => this.step());
    this.p.setTimeout(() => this.started && !this.down && this.opened(), 120);
  }

  protected shutdown(): void {
    this.shuffleBufs.clear();
  }

  close(): void {
    this.stopLoop?.();
    this.stopLoop = null;
    for (const h of this.burstTimers) this.p.clearTimeout(h);
    this.burstTimers = [];
    this.cleanCbs.clear();
    super.close();
  }

  private activeSims(): Sim[] {
    const out: Sim[] = [];
    for (const s of this.symbols) {
      const sim = this.sims.get(s);
      if (sim) out.push(sim);
    }
    return out;
  }

  private step(): void {
    // The simulated exchange keeps trading even while our connection is down.
    for (const sim of this.activeSims()) this.deliver(this.generate(sim, TICK_MS * this.speed));
  }

  private generate(sim: Sim, dtMs: number): Tick {
    sim.ts += Math.max(1, Math.round(dtMs));
    const dtMin = dtMs / 60_000;
    let r: number;
    if (sim.recording) {
      const rec = sim.recording;
      const a = rec[sim.recIdx % rec.length];
      const b = rec[(sim.recIdx + 1) % rec.length];
      sim.recIdx++;
      r = sim.recIdx % rec.length === 0 ? 0 : Math.log(b / a);
    } else {
      r = sim.sigma * Math.sqrt(dtMin) * gauss(sim.rnd);
    }
    if (sim.driftLeft > 0) {
      r += sim.drift;
      sim.driftLeft--;
    }
    sim.price = sim.price * Math.exp(r);
    const f = Math.pow(10, sim.decimals);
    let price = Math.round(sim.price * f) / f;
    if (sim.pendingBad) {
      price = Math.round(sim.price * (1 + sim.pendingBad) * f) / f;
      sim.pendingBad = 0;
    }
    const day = Math.floor(sim.ts / DAY);
    if (day !== sim.dayKey) {
      sim.dayKey = day;
      sim.dayVol = 0; // the day_volume counter resets with the session
    }
    let boost = 1;
    if (sim.boostLeft > 0) {
      boost = sim.volBoost;
      sim.boostLeft--;
    }
    const noise = Math.exp(0.6 * gauss(sim.rnd)); // drawn either way, so the price path does not depend on volume
    const receivedAt = sim.ts + 20 + Math.round(sim.rnd() * 60);
    if (sim.volPerMin <= 0) return { symbol: sim.symbol, ts: sim.ts, price, receivedAt };
    sim.dayVol += Math.max(1, Math.round(sim.volPerMin * dtMin * boost * noise));
    return { symbol: sim.symbol, ts: sim.ts, price, dayVolume: sim.dayVol, receivedAt };
  }

  private deliver(clean: Tick): void {
    for (const cb of Array.from(this.cleanCbs)) cb(clean);
    const st = this.status.state;
    if (this.down || this.chaos.paused || st === 'reconnecting' || st === 'connecting' || st === 'idle') return; // lost in transit
    let t = clean;
    if (this.wrong) {
      const f = Math.pow(10, priceDecimals(clean.price));
      t = { ...clean, price: Math.round(clean.price * this.wrong.factor * f) / f };
      if (--this.wrong.ticksLeft <= 0) this.wrong = null;
    }
    if (this.chaos.shuffle) {
      let buf = this.shuffleBufs.get(t.symbol);
      if (!buf) this.shuffleBufs.set(t.symbol, (buf = []));
      buf.push(t);
      if (buf.length >= 5) this.flushShuffle(t.symbol);
      return;
    }
    this.emitWithDup(t);
  }

  private flushShuffle(symbol?: string): void {
    const keys = symbol ? [symbol] : Array.from(this.shuffleBufs.keys());
    for (const key of keys) {
      const buf = this.shuffleBufs.get(key);
      if (!buf || !buf.length) continue;
      this.shuffleBufs.set(key, []);
      for (let i = buf.length - 1; i > 0; i--) {
        const j = Math.floor(this.p.random() * (i + 1));
        [buf[i], buf[j]] = [buf[j], buf[i]];
      }
      buf.forEach((t, k) => this.emitWithDup({ ...t, receivedAt: t.receivedAt + k * 40 }));
    }
  }

  private emitWithDup(t: Tick): void {
    this.emitTick(t);
    if (this.chaos.duplicates && this.p.random() < 0.2) this.emitTick({ ...t });
  }
}
