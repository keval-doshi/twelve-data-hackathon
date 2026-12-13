// Every REST call goes through here, with no exceptions.
// 8 credits in any rolling 60 s (a bucket of 8 that refills as old spends age out), a daily
// counter that stops at 790, a priority queue, and identical in-flight requests share one promise.
import { AbortError, type AbortSignalLike, type KV, type Platform } from './platform';
import { DAY } from '../core/types';

export interface LimiterUsage {
  minute: number; // credits spent in the last 60 s
  perMinute: number;
  day: number;
  perDay: number;
  queued: number;
  dayBlocked: boolean;
}

export class RateLimitError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = 'RateLimitError';
  }
}

interface Job {
  run: () => Promise<unknown>;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  priority: number;
  cost: number;
  seq: number;
  signal?: AbortSignalLike;
}

export const PRIORITY = { chart: 0, watchlist: 1, prefetch: 2 } as const;

export class RateLimiter {
  readonly perMinute: number;
  readonly perDay = 800;
  readonly dailyCap: number;
  private spends: number[] = []; // timestamps, one per credit
  private queue: Job[] = [];
  private timer: unknown = null;
  private seq = 0;
  private dayKey = 0;
  private dayUsed = 0;
  private inflight = new Map<string, Promise<unknown>>();

  constructor(
    private p: Platform,
    private storage?: KV,
    opts: { perMinute?: number; dailyCap?: number } = {},
  ) {
    this.perMinute = opts.perMinute ?? 8;
    this.dailyCap = opts.dailyCap ?? 790;
    this.dayKey = Math.floor(p.now() / DAY);
    try {
      const raw = storage?.get('sv.credits');
      if (raw) {
        const saved = JSON.parse(raw) as { day: number; used: number; spends?: number[] };
        if (saved.day === this.dayKey) this.dayUsed = saved.used;
        // The rolling minute survives a page reload: Twelve Data counts credits per key, not per page load.
        const now = p.now();
        if (Array.isArray(saved.spends)) this.spends = saved.spends.filter((t) => typeof t === 'number' && t <= now && now - t < 60_000).sort((a, b) => a - b);
      }
    } catch {
      /* corrupt storage: start from zero */
    }
  }

  /**
   * Queue a REST call. `key` de-duplicates: identical requests in flight share one promise.
   * Lower priority number runs first: visible chart, then watchlist, then prefetch.
   */
  schedule<T>(key: string, run: () => Promise<T>, opts: { priority?: number; cost?: number; signal?: AbortSignalLike } = {}): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;
    const pr = new Promise<T>((resolve, reject) => {
      this.queue.push({
        run,
        resolve: resolve as (v: unknown) => void,
        reject,
        priority: opts.priority ?? 0,
        cost: opts.cost ?? 1,
        seq: this.seq++,
        signal: opts.signal,
      });
      this.queue.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
    });
    this.inflight.set(key, pr);
    const done = () => this.inflight.delete(key);
    pr.then(done, done);
    this.pump();
    return pr;
  }

  usage(): LimiterUsage {
    this.trim();
    return {
      minute: this.spends.length,
      perMinute: this.perMinute,
      day: this.dayUsed,
      perDay: this.perDay,
      queued: this.queue.length,
      dayBlocked: this.dayUsed >= this.dailyCap,
    };
  }

  destroy(): void {
    if (this.timer !== null) this.p.clearTimeout(this.timer);
    this.timer = null;
    for (const j of this.queue) j.reject(new AbortError());
    this.queue = [];
  }

  private trim(): void {
    const now = this.p.now();
    while (this.spends.length && now - this.spends[0] >= 60_000) this.spends.shift();
    const day = Math.floor(now / DAY);
    if (day !== this.dayKey) {
      this.dayKey = day;
      this.dayUsed = 0;
    }
  }

  private pump(): void {
    this.trim();
    while (this.queue.length) {
      const job = this.queue[0];
      if (job.signal?.aborted) {
        this.queue.shift();
        job.reject(new AbortError()); // cancelled while waiting: no credit spent
        continue;
      }
      if (this.dayUsed + job.cost > this.dailyCap) {
        this.queue.shift();
        job.reject(new RateLimitError(`Daily credit budget reached (${this.dayUsed}/${this.perDay}). Using cached data.`));
        continue;
      }
      if (this.spends.length + job.cost > this.perMinute) break;
      this.queue.shift();
      const now = this.p.now();
      for (let i = 0; i < job.cost; i++) this.spends.push(now);
      this.dayUsed += job.cost;
      try {
        this.storage?.set('sv.credits', JSON.stringify({ day: this.dayKey, used: this.dayUsed, spends: this.spends }));
      } catch {
        /* storage full or blocked */
      }
      job.run().then(job.resolve, job.reject);
    }
    if (this.queue.length && this.timer === null && this.spends.length) {
      const wait = Math.max(50, this.spends[0] + 60_000 - this.p.now() + 20);
      this.timer = this.p.setTimeout(() => {
        this.timer = null;
        this.pump();
      }, wait);
    }
  }
}
