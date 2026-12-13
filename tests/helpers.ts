import type { Candle, Tick } from '../src/core/types';
import type { Platform } from '../src/data/platform';
import { mulberry32 } from '../src/data/synthetic';

/** A platform with a virtual clock: timers only fire when the test advances time. */
export class FakePlatform implements Platform {
  t = Date.UTC(2026, 11, 14, 15, 0, 0);
  private timers: { at: number; fn: () => void; id: number }[] = [];
  private id = 0;
  private rnd = mulberry32(42);
  fetchCalls: string[] = [];

  now(): number {
    return this.t;
  }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.id;
    this.timers.push({ at: this.t + Math.max(0, ms), fn, id });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== h);
  }
  fetch(url: string): Promise<never> {
    this.fetchCalls.push(url);
    return Promise.reject(new Error('no network in tests'));
  }
  createSocket(): never {
    throw new Error('no sockets in tests');
  }
  random(): number {
    return this.rnd();
  }
  pending(): number {
    return this.timers.length;
  }

  /** Advance the clock, firing timers in order and letting promises settle in between. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await flush();
      let next: { at: number; fn: () => void; id: number } | null = null;
      for (const x of this.timers) if (x.at <= end && (!next || x.at < next.at || (x.at === next.at && x.id < next.id))) next = x;
      if (!next) break;
      this.timers = this.timers.filter((x) => x !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
    await flush();
  }
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

export function shuffled<T>(arr: T[], rnd: () => number): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** A clean tick stream: unique timestamps, a cumulative day_volume counter that resets at UTC midnight. */
export function makeTicks(n: number, opts: { start?: number; stepMs?: number; seed?: number } = {}): Tick[] {
  const rnd = mulberry32(opts.seed ?? 7);
  const step = opts.stepMs ?? 7000;
  let ts = opts.start ?? Date.UTC(2026, 11, 14, 14, 30, 0);
  let price = 100;
  let dv = 0;
  let day = Math.floor(ts / 86_400_000);
  const out: Tick[] = [];
  for (let i = 0; i < n; i++) {
    ts += step + Math.floor(rnd() * 500);
    price = Math.round(price * (1 + (rnd() - 0.5) * 0.004) * 100) / 100;
    const d = Math.floor(ts / 86_400_000);
    if (d !== day) {
      day = d;
      dv = 0;
    }
    dv += 1 + Math.floor(rnd() * 500);
    out.push({ symbol: 'TEST', ts, price, dayVolume: dv, receivedAt: ts + 30 });
  }
  return out;
}

export const candle = (t: number, o: number, h: number, l: number, c: number, v = 1000): Candle => ({ t, o, h, l, c, v, lastTickTs: 0, origin: 'rest', flags: 0 });

export const strip = (cs: Candle[]) => cs.map((c) => ({ t: c.t, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v }));
