// The connection state machine shared by the Twelve Data feed and the replay feed:
// Connecting -> Live <-> Stale -> Reconnecting (1, 2, 4, 8, 16, 30 s + jitter) -> Backfilling -> Live.
// A drop never jumps straight back to Live: it always passes through Backfilling.
import type { FeedAdapter, FeedState, FeedStatus, Tick } from '../../core/types';
import { every, type Platform } from '../platform';

export interface FeedOpts {
  staleMs: number; // no tick for this long on an open market -> Stale
  forceMs: number; // this much more silence -> force a reconnect
  expectTicks: () => boolean; // false when every subscribed market is closed
}

const STEPS = [1, 2, 4, 8, 16, 30];

/** Wait 1, 2, 4, 8, 16 then 30 s, plus up to 30% random jitter. */
export function backoffDelay(attempt: number, rnd: () => number, scale = 1): number {
  const base = STEPS[Math.min(Math.max(attempt, 1), STEPS.length) - 1] * 1000 * scale;
  return base + base * 0.3 * rnd();
}

export abstract class BaseFeed implements FeedAdapter {
  protected symbols = new Set<string>();
  protected status: FeedStatus;
  protected attempt = 0;
  private openedAt: number | null = null;
  private flaps = 0; // sessions in a row that opened and were closed again within seconds
  protected lastTickAt = 0;
  protected hadSession = false;
  protected started = false;
  protected backoffScale = 1;
  private tickCbs = new Set<(t: Tick) => void>();
  private stateCbs = new Set<(s: FeedStatus) => void>();
  private retryTimer: unknown = null;
  private stopWatch: (() => void) | null = null;

  constructor(
    protected p: Platform,
    protected o: FeedOpts,
  ) {
    this.status = { state: 'idle', since: p.now() };
  }

  getStatus(): FeedStatus {
    return this.status;
  }

  connect(): void {
    if (this.started) return;
    this.started = true;
    this.setState('connecting');
    this.stopWatch = every(this.p, 1000, () => this.watchdog());
    this.open();
  }

  subscribe(symbols: string[]): void {
    const fresh = symbols.filter((s) => !this.symbols.has(s));
    for (const s of fresh) this.symbols.add(s);
    if (fresh.length) this.sendSubscribe(fresh);
  }

  unsubscribe(symbols: string[]): void {
    const gone = symbols.filter((s) => this.symbols.has(s));
    for (const s of gone) this.symbols.delete(s);
    if (gone.length) this.sendUnsubscribe(gone);
  }

  onTick(cb: (t: Tick) => void): () => void {
    this.tickCbs.add(cb);
    return () => this.tickCbs.delete(cb);
  }

  onState(cb: (s: FeedStatus) => void): () => void {
    this.stateCbs.add(cb);
    return () => this.stateCbs.delete(cb);
  }

  close(): void {
    this.started = false;
    if (this.retryTimer !== null) this.p.clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.stopWatch?.();
    this.stopWatch = null;
    this.shutdown();
    this.setState('idle');
    this.tickCbs.clear();
    this.stateCbs.clear();
  }

  /** The consumer finished its REST backfill and replayed buffered ticks. */
  backfillDone(): void {
    if (this.status.state !== 'backfilling') return;
    this.lastTickAt = this.p.now();
    this.setState(this.o.expectTicks() ? 'live' : 'closed');
  }

  /** Called on the `online` event and when the tab becomes visible again: timers may have slept. */
  nudge(): void {
    if (!this.started) return;
    if (this.status.state === 'reconnecting') {
      if (this.retryTimer !== null) this.p.clearTimeout(this.retryTimer);
      this.retryTimer = null;
      this.open();
    } else this.watchdog();
  }

  forceReconnect(reason: string): void {
    this.dropped(reason);
  }

  // ----- for subclasses -----
  protected abstract open(): void; // open the transport; call opened() or dropped()
  protected abstract shutdown(): void; // close the transport without triggering dropped()
  protected sendSubscribe(_symbols: string[]): void {}
  protected sendUnsubscribe(_symbols: string[]): void {}

  protected setState(state: FeedState, extra: Partial<FeedStatus> = {}): void {
    this.status = { state, since: this.p.now(), ...extra };
    for (const cb of Array.from(this.stateCbs)) cb(this.status);
  }

  protected emitTick(t: Tick): void {
    this.lastTickAt = this.p.now();
    const st = this.status.state;
    if (st === 'stale' || st === 'closed') this.setState('live');
    for (const cb of Array.from(this.tickCbs)) cb(t);
  }

  protected opened(): void {
    // The retry count is only forgiven once a session has lasted (see dropped): a socket that opens and is
    // closed again within seconds, for example because another tab holds the same key, must keep backing off.
    this.openedAt = this.p.now();
    this.lastTickAt = this.p.now();
    if (this.hadSession) this.setState('backfilling');
    else {
      this.hadSession = true;
      this.setState(this.o.expectTicks() ? 'live' : 'closed');
    }
  }

  protected dropped(reason: string): void {
    if (!this.started) return;
    this.hadSession = true; // whatever happens next, a backfill is due
    this.shutdown();
    const lived = this.openedAt === null ? null : this.p.now() - this.openedAt;
    this.openedAt = null;
    if (lived !== null && lived >= 10_000 * this.backoffScale) {
      this.attempt = 0; // it was a healthy session: start the backoff from the beginning
      this.flaps = 0;
    } else if (lived !== null) this.flaps++;
    this.attempt++;
    const delay = backoffDelay(this.attempt, () => this.p.random(), this.backoffScale);
    this.setState('reconnecting', { attempt: this.attempt, retryAt: this.p.now() + delay, detail: reason, flapping: this.flaps >= 3 });
    if (this.retryTimer !== null) this.p.clearTimeout(this.retryTimer);
    this.retryTimer = this.p.setTimeout(() => {
      this.retryTimer = null;
      if (this.started) this.open();
    }, delay);
  }

  private watchdog(): void {
    const st = this.status.state;
    const quiet = this.p.now() - this.lastTickAt;
    const expect = this.o.expectTicks();
    if (st === 'live') {
      if (!expect) this.setState('closed');
      else if (quiet > this.o.staleMs) this.setState('stale', { since: this.lastTickAt + this.o.staleMs });
    } else if (st === 'closed') {
      if (expect) {
        this.lastTickAt = this.p.now();
        this.setState('live');
      }
    } else if (st === 'stale') {
      if (!expect) this.setState('closed');
      else if (quiet > this.o.staleMs + this.o.forceMs) this.dropped(`silent for ${Math.round(quiet / 1000)} s, forcing a reconnect`);
    }
  }
}
