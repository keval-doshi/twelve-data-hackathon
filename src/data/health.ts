// Counters for the data health HUD: "can I trust this chart right now?"
import type { Ms } from '../core/types';

export interface HealthSnapshot {
  ticks: number;
  duplicates: number;
  late: number;
  tooOld: number;
  gapsBackfilled: number; // candles filled in by REST after a gap
  revised: number; // candles REST disagreed with
  confirmed: number; // tick-built candles REST agreed with
  delayMs: number | null; // arrival time minus tick timestamp, median of the last 50
  updatesPerSec: number;
  lastTickAt: Ms | null; // wall clock of the last tick
}

export class Health {
  gapsBackfilled = 0;
  revised = 0;
  confirmed = 0;
  lastTickAt: Ms | null = null;
  /** True when the feed stamps ticks to the whole minute (Twelve Data does): per-tick delay cannot be measured exactly. */
  coarse = false;
  private coarseAt: Ms | null = null;
  private delays: number[] = [];
  private arrivals: number[] = [];

  recordTick(delayMs: number, now: Ms, coarse = false): void {
    this.lastTickAt = now;
    if (coarse) this.coarseAt = now;
    // Minute-stamped once, minute-stamped for a while: an occasional polled price must not flip the reading back.
    this.coarse = this.coarseAt !== null && now - this.coarseAt < 5 * 60_000;
    if (coarse !== this.coarse) return void this.arrivals.push(now); // do not mix the two kinds of delay sample
    this.delays.push(delayMs);
    if (this.delays.length > 50) this.delays.shift();
    this.arrivals.push(now);
    if (this.arrivals.length > 4000) this.arrivals.splice(0, 2000);
  }

  delay(): number | null {
    if (!this.delays.length) return null;
    const s = this.delays.slice().sort((a, b) => a - b);
    // Minute-stamped ticks look up to 60 s older than they are. The smallest gap, seen right after the stamp rolls over, is the real delay.
    if (this.coarse) return s[0];
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  updatesPerSec(now: Ms): number {
    const windowMs = 3000;
    let n = 0;
    for (let i = this.arrivals.length - 1; i >= 0 && now - this.arrivals[i] <= windowMs; i--) n++;
    return n / (windowMs / 1000);
  }
}
