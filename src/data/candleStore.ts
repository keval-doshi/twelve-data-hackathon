// Merging REST candles with tick-built candles, and deriving coarser timeframes.
// REST gives the official candles; ticks keep the last one moving. Where they disagree,
// REST wins and the candle is marked 'revised' so the chart can show it.
import { FLAG_PROVISIONAL, type Candle, type Ms } from '../core/types';
import type { Aux, Series } from './aggregator';
import { weekStart } from './market';

export interface MergeOpts {
  mode: 'initial' | 'older' | 'backfill';
  formingT?: Ms; // bucket that is still open right now
  formingAux?: Aux; // exact volume baseline for the forming candle, when the source knows it
  trustForming?: boolean; // replace the forming candle too (its ticks were flagged as a feed error)
}

export interface MergeStats {
  added: number; // candles that did not exist before
  backfilled: number; // of those, how many filled a gap
  revised: number; // tick-built candles REST disagreed with
  confirmed: number; // tick-built candles REST agreed with
}

const differs = (a: number, b: number) => Math.abs(a - b) > Math.abs(b) * 1e-4; // more than 0.01%

export function mergeRest(s: Series, rest: Candle[], o: MergeOpts): MergeStats {
  const st: MergeStats = { added: 0, backfilled: 0, revised: 0, confirmed: 0 };
  if (!rest.length) return st;
  const old = s.candles;
  const out: Candle[] = [];
  const firstOld = old.length ? old[0].t : Infinity;
  let i = 0;
  let j = 0;
  while (i < old.length || j < rest.length) {
    const a = old[i];
    const r = rest[j];
    if (r === undefined || (a !== undefined && a.t < r.t)) {
      out.push(a);
      i++;
      continue;
    }
    const forming = r.t === o.formingT;
    if (a === undefined || r.t < a.t) {
      const fills = o.mode === 'backfill' && r.t > firstOld;
      out.push({ ...r, origin: fills ? 'backfill' : 'rest', flags: 0 });
      st.added++;
      if (fills) st.backfilled++;
      if (forming && o.formingAux) s.aux.set(r.t, { ...o.formingAux });
      j++;
      continue;
    }
    // Same bucket in both.
    const ax = s.aux.get(a.t);
    if (forming && !o.trustForming) {
      // The forming candle: keep the widest range, close from whichever source is newer.
      a.o = r.o;
      if (r.h > a.h) a.h = r.h;
      if (r.l < a.l) a.l = r.l;
      if (r.lastTickTs >= a.lastTickTs) {
        a.c = r.c;
        a.lastTickTs = r.lastTickTs;
      }
      if (o.formingAux) {
        s.aux.set(a.t, { ...o.formingAux });
        a.v = r.v;
      } else if (r.v > a.v) {
        // REST knows more volume than we counted: restart our counting from REST's figure.
        const at = ax && ax.dvMax !== -Infinity ? ax.dvMax : Infinity;
        s.aux.set(a.t, { dvMin: at, dvMax: at === Infinity ? -Infinity : at, vOffset: r.v, firstTickTs: -Infinity, own: true });
        a.v = r.v;
      }
    } else {
      // A closed candle: REST replaces it.
      const touched = a.origin === 'ticks' || ax !== undefined;
      const changed = differs(a.o, r.o) || differs(a.h, r.h) || differs(a.l, r.l) || differs(a.c, r.c);
      a.o = r.o;
      a.h = r.h;
      a.l = r.l;
      a.c = r.c;
      a.v = r.v;
      a.lastTickTs = Math.max(a.lastTickTs, r.lastTickTs);
      a.flags &= ~FLAG_PROVISIONAL;
      if (touched && changed) {
        a.origin = 'revised';
        st.revised++;
      } else if (a.origin === 'ticks') {
        a.origin = 'rest';
        st.confirmed++;
      }
      if (forming && o.formingAux) s.aux.set(a.t, { ...o.formingAux });
      else if (ax) ax.locked = true;
    }
    out.push(a);
    i++;
    j++;
  }
  s.candles = out;
  for (let k = rest.length - 1; k >= 0; k--) {
    if (rest[k].t !== o.formingT) {
      s.lastRestT = Math.max(s.lastRestT ?? -Infinity, rest[k].t);
      break;
    }
  }
  s.historyStart = out[0].t;
  s.version++;
  return st;
}

/** Roll candles up into coarser buckets (used to derive 1W from the 1D base series). */
export function aggregateCandles(src: Candle[], bucketOf: (t: Ms) => Ms, fromIndex = 0): Candle[] {
  const out: Candle[] = [];
  let cur: Candle | null = null;
  for (let i = fromIndex; i < src.length; i++) {
    const c = src[i];
    const b = bucketOf(c.t);
    if (!cur || cur.t !== b) {
      cur = { t: b, o: c.o, h: c.h, l: c.l, c: c.c, v: c.v, lastTickTs: c.lastTickTs, origin: c.origin, flags: 0 };
      out.push(cur);
    } else {
      if (c.h > cur.h) cur.h = c.h;
      if (c.l < cur.l) cur.l = c.l;
      cur.c = c.c;
      cur.v += c.v;
      if (c.lastTickTs > cur.lastTickTs) cur.lastTickTs = c.lastTickTs;
      if (c.origin !== 'rest') cur.origin = c.origin;
    }
  }
  return out;
}

export const weeklyFromDaily = (daily: Candle[]): Candle[] => aggregateCandles(daily, weekStart);

/** Re-derive only the newest weekly candle after the daily series changed. Returns candles appended. */
export function updateWeeklyTail(weekly: Candle[], daily: Candle[]): number {
  if (!daily.length) return 0;
  const lastWeek = weekly.length ? weekly[weekly.length - 1].t : -Infinity;
  let i = daily.length - 1;
  while (i > 0 && weekStart(daily[i - 1].t) >= lastWeek) i--;
  if (weekStart(daily[i].t) < lastWeek) i++;
  const tail = aggregateCandles(daily, weekStart, Math.min(i, daily.length - 1));
  let appended = 0;
  for (const w of tail) {
    const lastIdx = weekly.length - 1;
    if (lastIdx >= 0 && weekly[lastIdx].t === w.t) weekly[lastIdx] = w;
    else if (lastIdx < 0 || w.t > weekly[lastIdx].t) {
      weekly.push(w);
      appended++;
    }
  }
  return appended;
}

export const cloneCandle = (c: Candle): Candle => ({ ...c });
