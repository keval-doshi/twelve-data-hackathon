// Exchange calendars and time buckets. All stored time is UTC epoch ms;
// exchange-local time is only used to decide which day a tick belongs to and whether a market is open.
import { DAY, TF_MS, type Ms, type Timeframe } from '../core/types';

export type AssetType = 'stock' | 'crypto' | 'forex';

export interface SymbolInfo {
  symbol: string;
  name: string;
  type: AssetType;
  tz: string; // IANA zone of the exchange
  alwaysOpen?: boolean; // replay feed: the simulated market never closes
}

const CRYPTO = new Set(['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'BNB', 'LTC', 'DOT', 'AVAX', 'LINK', 'MATIC', 'TRX', 'SHIB']);

export function guessInfo(symbol: string): SymbolInfo {
  if (symbol.includes('/')) {
    const base = symbol.split('/')[0].toUpperCase();
    const type: AssetType = CRYPTO.has(base) ? 'crypto' : 'forex';
    return { symbol, name: symbol, type, tz: 'UTC' };
  }
  return { symbol, name: symbol, type: 'stock', tz: 'America/New_York' };
}

interface Local {
  y: number;
  m: number;
  d: number;
  wd: number; // 0 = Sunday
  mins: number; // minutes since local midnight
}

const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const fmts = new Map<string, Intl.DateTimeFormat | null>();
const memo = new Map<string, Map<number, Local>>();

function local(ts: Ms, tz: string): Local {
  if (tz === 'UTC') {
    const d = new Date(ts);
    return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), wd: d.getUTCDay(), mins: d.getUTCHours() * 60 + d.getUTCMinutes() };
  }
  let cache = memo.get(tz);
  if (!cache) memo.set(tz, (cache = new Map()));
  const key = Math.floor(ts / 60_000);
  const hit = cache.get(key);
  if (hit) return hit;
  let fmt = fmts.get(tz);
  if (fmt === undefined) {
    try {
      fmt = new Intl.DateTimeFormat('en-US', {
        timeZone: tz,
        hourCycle: 'h23',
        year: 'numeric',
        month: 'numeric',
        day: 'numeric',
        hour: 'numeric',
        minute: 'numeric',
        weekday: 'short',
      });
    } catch {
      fmt = null; // unknown zone: fall back to UTC
    }
    fmts.set(tz, fmt);
  }
  if (!fmt) return local(ts, 'UTC');
  const out: Local = { y: 0, m: 0, d: 0, wd: 0, mins: 0 };
  let hour = 0;
  let minute = 0;
  for (const part of fmt.formatToParts(new Date(ts))) {
    if (part.type === 'year') out.y = +part.value;
    else if (part.type === 'month') out.m = +part.value;
    else if (part.type === 'day') out.d = +part.value;
    else if (part.type === 'weekday') out.wd = WD[part.value] ?? 0;
    else if (part.type === 'hour') hour = +part.value % 24;
    else if (part.type === 'minute') minute = +part.value;
  }
  out.mins = hour * 60 + minute;
  if (cache.size > 20_000) cache.clear();
  cache.set(key, out);
  return out;
}

/** The exchange-local calendar day of `ts`, represented as UTC midnight of that date. */
export function dayStart(ts: Ms, tz: string): Ms {
  if (tz === 'UTC') return Math.floor(ts / DAY) * DAY;
  const l = local(ts, tz);
  return Date.UTC(l.y, l.m - 1, l.d);
}

/** Monday of the week containing a day-start value. */
export function weekStart(dayStartMs: Ms): Ms {
  const dow = (Math.floor(dayStartMs / DAY) + 3) % 7; // epoch day 0 was a Thursday
  return dayStartMs - dow * DAY;
}

/** t = floor(ts / intervalMs) * intervalMs; 1D and 1W use the exchange session day. */
export function bucketStart(ts: Ms, tf: Timeframe, tz: string): Ms {
  if (tf === '1D') return dayStart(ts, tz);
  if (tf === '1W') return weekStart(dayStart(ts, tz));
  const ms = TF_MS[tf];
  return Math.floor(ts / ms) * ms;
}

/** Regular hours only; holidays are not modelled. Used so a closed market is never shown as stale. */
export function isMarketOpen(info: SymbolInfo, ts: Ms): boolean {
  if (info.alwaysOpen || info.type === 'crypto') return true;
  if (info.type === 'forex') {
    const l = local(ts, 'UTC');
    if (l.wd === 6) return false;
    if (l.wd === 0) return l.mins >= 22 * 60;
    if (l.wd === 5) return l.mins < 22 * 60;
    return true;
  }
  const l = local(ts, info.tz);
  if (l.wd === 0 || l.wd === 6) return false;
  return l.mins >= 9 * 60 + 30 && l.mins < 16 * 60;
}
