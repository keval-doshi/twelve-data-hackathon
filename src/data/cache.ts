// Memory cache with TTL, plus compact persistence of the last load so the chart can open offline.
import type { Candle } from '../core/types';
import type { KV, Platform } from './platform';

export class TTLCache<T> {
  private map = new Map<string, { v: T; exp: number }>();
  constructor(private p: Platform) {}
  get(key: string): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.exp < this.p.now()) {
      this.map.delete(key);
      return undefined;
    }
    return e.v;
  }
  set(key: string, v: T, ttlMs: number): void {
    this.map.set(key, { v, exp: this.p.now() + ttlMs });
  }
  clear(): void {
    this.map.clear();
  }
}

export class MemoryKV implements KV {
  private m = new Map<string, string>();
  get(k: string): string | null {
    return this.m.get(k) ?? null;
  }
  set(k: string, v: string): void {
    this.m.set(k, v);
  }
  remove(k: string): void {
    this.m.delete(k);
  }
}

const MAX_SAVED = 1500;

export function saveCandles(kv: KV | undefined, key: string, candles: Candle[], savedAt: number): void {
  if (!kv) return;
  try {
    const tail = candles.slice(-MAX_SAVED);
    const rows = tail.map((c) => [c.t, c.o, c.h, c.l, c.c, c.v]);
    kv.set('sv.series.' + key, JSON.stringify({ savedAt, rows }));
  } catch {
    /* quota exceeded: persistence is best effort */
  }
}

export function loadCandles(kv: KV | undefined, key: string): { savedAt: number; candles: Candle[] } | null {
  if (!kv) return null;
  try {
    const raw = kv.get('sv.series.' + key);
    if (!raw) return null;
    const data = JSON.parse(raw) as { savedAt: number; rows: number[][] };
    const candles: Candle[] = data.rows.map((r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5], lastTickTs: 0, origin: 'rest', flags: 0 }));
    return candles.length ? { savedAt: data.savedAt, candles } : null;
  } catch {
    return null;
  }
}

export function saveJSON(kv: KV | undefined, key: string, value: unknown): void {
  try {
    kv?.set(key, JSON.stringify(value));
  } catch {
    /* best effort */
  }
}

export function loadJSON<T>(kv: KV | undefined, key: string): T | null {
  try {
    const raw = kv?.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
