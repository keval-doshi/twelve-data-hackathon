// Special feature 1: bad-print vs real-move detector.
// Heuristics with stated thresholds. Wording says "looks like" on purpose.
import type { Candle, Ms } from './types';

export interface DetectorConfig {
  z: number; // z-score that makes a return or a range unusual
  volRatio: number; // volume / average volume that makes volume unusual
  lookback: number; // candles of context
  minWindow: number;
}

export const defaultDetector: DetectorConfig = { z: 3, volRatio: 3, lookback: 50, minWindow: 20 };

export type AnomalyKind = 'suspect' | 'volume' | 'confirmed' | 'pending' | 'faded' | 'feed-error';

export interface Anomaly {
  t: Ms; // candle time
  kind: AnomalyKind;
  title: string;
  reason: string;
  dir: 1 | -1;
  pct: number; // size of the move or wick, in percent
  zr: number;
  zrange: number;
  volRatio: number;
  source: 'candle' | 'tick';
}

const f1 = (x: number) => x.toFixed(1);
const signed = (x: number) => (x >= 0 ? '+' : '') + x.toFixed(Math.abs(x) < 1 ? 2 : 1);

/**
 * Flag unusual candles against the previous `lookback` candles and classify each one.
 * Only candles at index >= fromIndex are returned, so the live tail can be re-checked cheaply.
 */
export function detectAnomalies(
  candles: Candle[],
  cfg: DetectorConfig = defaultDetector,
  hasVolume = true,
  fromIndex = 0,
): Anomaly[] {
  const n = candles.length;
  const out: Anomaly[] = [];
  const start = Math.max(cfg.minWindow + 1, fromIndex);
  if (n <= start) return out;

  // Prefix sums from the first index we need, so every lookback is O(1).
  const lo = Math.max(1, start - cfg.lookback);
  const m = n - lo;
  const sr = new Float64Array(m + 1);
  const sr2 = new Float64Array(m + 1);
  const sg = new Float64Array(m + 1);
  const sg2 = new Float64Array(m + 1);
  const sv = new Float64Array(m + 1);
  const svn = new Float64Array(m + 1); // how many candles carry volume at all
  const rs = new Float64Array(m);
  const gs = new Float64Array(m);
  for (let i = lo; i < n; i++) {
    const prev = candles[i - 1].c || 1e-12;
    const r = Math.log(Math.max(candles[i].c, 1e-12) / prev);
    const g = (candles[i].h - candles[i].l) / prev;
    const k = i - lo;
    rs[k] = r;
    gs[k] = g;
    sr[k + 1] = sr[k] + r;
    sr2[k + 1] = sr2[k] + r * r;
    sg[k + 1] = sg[k] + g;
    sg2[k + 1] = sg2[k] + g * g;
    sv[k + 1] = sv[k] + candles[i].v;
    svn[k + 1] = svn[k] + (candles[i].v > 0 ? 1 : 0);
  }

  for (let i = start; i < n; i++) {
    const k = i - lo;
    const w = Math.min(cfg.lookback, k);
    if (w < cfg.minWindow) continue;
    const a = k - w;
    const meanR = (sr[k] - sr[a]) / w;
    const stdR = Math.sqrt(Math.max(0, (sr2[k] - sr2[a]) / w - meanR * meanR)) || 1e-9;
    const meanG = (sg[k] - sg[a]) / w;
    const stdG = Math.sqrt(Math.max(0, (sg2[k] - sg2[a]) / w - meanG * meanG)) || 1e-9;
    const avgV = (sv[k] - sv[a]) / w;

    const c = candles[i];
    const prev = candles[i - 1].c;
    const zr = (rs[k] - meanR) / stdR;
    const zrange = (gs[k] - meanG) / stdG;
    // Volume only counts when most of the lookback has volume. A history without it (crypto on Twelve Data)
    // next to a few candles with it would otherwise read as a spike.
    const volKnown = hasVolume && avgV > 0 && (svn[k] - svn[a]) / w >= 0.8;
    const volRatio = volKnown ? c.v / avgV : 0;
    const unusual = Math.abs(zr) >= cfg.z || zrange >= cfg.z || volRatio >= cfg.volRatio;
    if (!unusual) continue;

    const top = Math.max(c.o, c.c);
    const bot = Math.min(c.o, c.c);
    const upWick = c.h - top;
    const loWick = bot - c.l;
    const wick = Math.max(upWick, loWick);
    const body = top - bot;
    const sigP = Math.max(stdR * prev, prev * 1e-5);
    const wickZ = (wick / prev - meanG) / stdG;
    const after = n - 1 - i;
    const volSupport = volRatio >= 2;
    const near = (p: number) => Math.abs(p - prev) <= Math.max(1.5 * sigP, 0.25 * wick);
    const revertedSame = near(c.c);
    const revertedNext = after >= 1 && near(candles[i + 1].c);
    const movePct = (c.c / prev - 1) * 100;
    const dir: 1 | -1 = (Math.abs(movePct) > 1e-9 ? movePct > 0 : upWick > loWick) ? 1 : -1;
    const base = { t: c.t, zr, zrange, volRatio, source: 'candle' as const };

    if (wick >= 3 * sigP && wickZ >= cfg.z && wick >= 2 * body && (revertedSame || revertedNext) && !volSupport) {
      const low = loWick >= upWick;
      const pct = (wick / prev) * 100;
      out.push({
        ...base,
        kind: 'suspect',
        dir: low ? -1 : 1,
        pct,
        title: 'Suspect print',
        reason: `${low ? 'low' : 'high'} ${f1(pct)}% ${low ? 'under' : 'over'} neighbours, reverted ${
          revertedSame ? 'same candle' : 'next candle'
        }`,
      });
      continue;
    }
    if (volRatio >= cfg.volRatio && Math.abs(zr) < cfg.z && zrange < cfg.z) {
      out.push({
        ...base,
        kind: 'volume',
        dir,
        pct: movePct,
        title: 'Unusual Volume Spike',
        reason: `Volume is ${f1(volRatio)}x higher than avg`,
      });
      continue;
    }
    const move = c.c - prev;
    let held = after >= 3 && Math.abs(zr) >= 1;
    if (held) for (let j = 1; j <= 3; j++) if ((candles[i + j].c - prev) / move < 0.5) held = false;

    if (volSupport && Math.abs(zr) >= 1) {
      out.push({
        ...base,
        kind: 'confirmed',
        dir,
        pct: movePct,
        title: 'Confirmed move',
        reason: `${signed(movePct)}% on ${f1(volRatio)}x volume, looks real`,
      });
    } else if (held) {
      out.push({
        ...base,
        kind: 'confirmed',
        dir,
        pct: movePct,
        title: 'Confirmed move',
        reason: `${signed(movePct)}% held over the next 3 candles, looks real`,
      });
    } else if (after < 3) {
      out.push({
        ...base,
        kind: 'pending',
        dir,
        pct: movePct,
        title: 'Unusual move',
        reason: `${signed(movePct)}% in one candle, waiting for the next ${3 - after} to confirm`,
      });
    } else {
      out.push({
        ...base,
        kind: 'faded',
        dir,
        pct: movePct,
        title: Math.abs(zr) >= 1 ? 'Faded move' : 'Wide-range candle',
        reason:
          Math.abs(zr) >= 1
            ? `${signed(movePct)}% gave back more than half within 3 candles`
            : `range ${f1(gs[k] * 100)}% with a flat close and no volume support`,
      });
    }
  }
  return out;
}

// ---------- Tick-level guard ----------
// A tick more than 5 sigma (and over 1%) from the median of the last 20 ticks is held as a
// candidate. If the next ticks come back, it was a suspect print. If they stay, it is a
// sustained deviation; if they later snap back, it looks like a feed error.

export interface TickGuard {
  win: number[];
  jump: null | { ref: number; ts: Ms; price: number; pct: number; count: number };
}

export type TickAlertKind = 'jump' | 'suspect-print' | 'sustained' | 'feed-error' | 'accepted';

export interface TickAlert {
  kind: TickAlertKind;
  ts: Ms; // timestamp of the tick that started the deviation
  price: number;
  ref: number; // the median it deviated from
  pct: number; // signed, in percent
  ticks: number; // how many deviant ticks so far
}

export const newTickGuard = (): TickGuard => ({ win: [], jump: null });

function median(a: number[]): number {
  const s = a.slice().sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function guardTick(
  g: TickGuard,
  tick: { ts: Ms; price: number },
  cfg = { sigmas: 5, minPct: 0.01, sustainAfter: 6, acceptAfter: 240 },
): TickAlert | null {
  const p = tick.price;
  const j = g.jump;
  if (j) {
    const alert = (kind: TickAlertKind): TickAlert => ({
      kind,
      ts: j.ts,
      price: j.price,
      ref: j.ref,
      pct: j.pct * 100,
      ticks: j.count,
    });
    const dev = Math.abs(p - j.ref) / j.ref;
    if (dev < Math.abs(j.pct) * 0.4) {
      const a = alert(j.count < cfg.sustainAfter ? 'suspect-print' : 'feed-error');
      g.jump = null;
      g.win.push(p);
      if (g.win.length > 20) g.win.shift();
      return a;
    }
    j.count++;
    if (j.count === cfg.sustainAfter) return alert('sustained');
    if (j.count >= cfg.acceptAfter) {
      const a = alert('accepted');
      g.jump = null;
      g.win = [p];
      return a;
    }
    return null;
  }
  if (g.win.length >= 10) {
    const med = median(g.win);
    const mad = median(g.win.map((x) => Math.abs(x - med)));
    const sigma = Math.max(1.4826 * mad, med * 2e-4);
    const d = p - med;
    if (Math.abs(d) > cfg.sigmas * sigma && Math.abs(d) / med > cfg.minPct) {
      g.jump = { ref: med, ts: tick.ts, price: p, pct: d / med, count: 1 };
      return { kind: 'jump', ts: tick.ts, price: p, ref: med, pct: (d / med) * 100, ticks: 1 };
    }
  }
  g.win.push(p);
  if (g.win.length > 20) g.win.shift();
  return null;
}
