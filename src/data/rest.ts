// Twelve Data REST client: /time_series, /symbol_search, /quote, /price.
// Every call is queued through the rate limiter. VITE_FIXTURES serves saved JSON instead.
import { DAY, type Candle, type Ms, type Timeframe } from '../core/types';
import type { Aux } from './aggregator';
import type { AssetType, SymbolInfo } from './market';
import { AbortError, type AbortSignalLike, type Platform } from './platform';
import { PRIORITY, type RateLimiter } from './rateLimiter';

export interface CandleQuery {
  count?: number;
  start?: Ms; // inclusive
  end?: Ms; // older history: candles before this time
  endPrice?: number; // synthetic sources continue backwards from this price
}

export interface CandleResponse {
  candles: Candle[];
  asOf: Ms; // "now" in the source's clock
  info?: Partial<SymbolInfo>;
  formingAux?: Aux;
  more?: boolean;
}

export interface Quote {
  symbol: string;
  name: string;
  price: number;
  open: number;
  high: number;
  low: number;
  volume: number;
  prevClose: number;
  asOf: Ms;
}

export interface SearchHit {
  symbol: string;
  name: string;
  exchange: string;
  type: string;
  country: string;
}

export interface FetchOpts {
  signal?: AbortSignalLike;
  priority?: number;
}

/** Where candles come from: Twelve Data REST, saved fixtures, or the replay feed's own record. */
export interface HistoryProvider {
  candles(symbol: string, tf: Timeframe, q: CandleQuery, o?: FetchOpts): Promise<CandleResponse>;
  quote(symbol: string, o?: FetchOpts): Promise<Quote>;
  search(query: string, o?: FetchOpts): Promise<SearchHit[]>;
  price?(symbol: string, o?: FetchOpts): Promise<number>;
}

export class ApiError extends Error {
  constructor(
    public code: number,
    msg: string,
  ) {
    super(msg);
    this.name = 'ApiError';
  }
}

export const INTERVAL: Record<Exclude<Timeframe, '1W'>, string> = { '1m': '1min', '5m': '5min', '15m': '15min', '1h': '1h', '1D': '1day' };

const pad = (n: number) => (n < 10 ? '0' + n : '' + n);

/** "2026-12-11 15:30:00" (sent with timezone=UTC) or "2026-12-11" (daily bars: the exchange date). */
export function parseDatetime(s: string): Ms {
  const y = +s.slice(0, 4);
  const mo = +s.slice(5, 7) - 1;
  const d = +s.slice(8, 10);
  if (s.length <= 10) return Date.UTC(y, mo, d);
  return Date.UTC(y, mo, d, +s.slice(11, 13), +s.slice(14, 16), +s.slice(17, 19) || 0);
}

export function formatDatetime(t: Ms, dateOnly: boolean): string {
  const d = new Date(t);
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return dateOnly ? date : `${date} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

interface RawSeries {
  status?: string;
  code?: number;
  message?: string;
  meta?: { symbol?: string; exchange_timezone?: string; type?: string; exchange?: string };
  values?: { datetime: string; open: string; high: string; low: string; close: string; volume?: string }[];
}

export function parseSeries(raw: RawSeries): Candle[] {
  const out: Candle[] = [];
  for (const v of raw.values ?? []) {
    const o = +v.open;
    const c = +v.close;
    if (!isFinite(o) || !isFinite(c)) continue;
    out.push({ t: parseDatetime(v.datetime), o, h: +v.high, l: +v.low, c, v: v.volume ? +v.volume || 0 : 0, lastTickTs: 0, origin: 'rest', flags: 0 });
  }
  out.sort((a, b) => a.t - b.t); // order=asc is requested, but never trust it blindly
  return out;
}

function assetType(t: string | undefined): AssetType | undefined {
  if (!t) return undefined;
  const s = t.toLowerCase();
  if (s.includes('digital') || s.includes('crypto')) return 'crypto';
  if (s.includes('physical') || s.includes('forex')) return 'forex';
  return 'stock';
}

export class RestProvider implements HistoryProvider {
  private base = 'https://api.twelvedata.com';
  private missing = new Set<string>(); // fixtures that were looked for and not found
  constructor(
    private p: Platform,
    private limiter: RateLimiter,
    private cfg: { apiKey: string; fixtures: boolean; fixtureBase?: string },
  ) {}

  private async call<T>(path: string, params: Record<string, string>, o: FetchOpts | undefined, fixture: string): Promise<T> {
    if (this.cfg.fixtures && !this.missing.has(fixture)) {
      // Fixtures first. A missing file (dev servers answer with the HTML page) falls through to the API when there is a key.
      let found: T | null = null;
      try {
        const res = await this.p.fetch(`${this.cfg.fixtureBase ?? ''}/fixtures/${fixture}.json`, { signal: o?.signal });
        if (res.ok) found = (await res.json()) as T;
      } catch (e) {
        if (e instanceof AbortError || (e as { name?: string })?.name === 'AbortError') throw e;
      }
      if (found !== null) return found;
      this.missing.add(fixture);
      if (!this.cfg.apiKey) throw new ApiError(404, `No fixture saved for ${fixture}. Run "npm run fixtures" or turn VITE_FIXTURES off.`);
    } else if (this.cfg.fixtures && !this.cfg.apiKey) {
      throw new ApiError(404, `No fixture saved for ${fixture}. Run "npm run fixtures" or turn VITE_FIXTURES off.`);
    }
    if (!this.cfg.apiKey) throw new ApiError(401, 'No Twelve Data API key. Add one in Settings, or use Replay mode.');
    const qs = Object.keys(params)
      .map((k) => k + '=' + encodeURIComponent(params[k]))
      .join('&');
    const url = `${this.base}${path}?${qs}`;
    return this.limiter.schedule(
      url,
      async () => {
        if (o?.signal?.aborted) throw new AbortError();
        const res = await this.p.fetch(`${url}&apikey=${encodeURIComponent(this.cfg.apiKey)}`, { signal: o?.signal });
        const json = (await res.json()) as { status?: string; code?: number; message?: string };
        if (json && json.status === 'error') throw new ApiError(json.code ?? res.status, json.message ?? 'Twelve Data error');
        if (!res.ok) throw new ApiError(res.status, 'HTTP ' + res.status);
        return json as T;
      },
      { priority: o?.priority ?? PRIORITY.chart, signal: o?.signal },
    );
  }

  async candles(symbol: string, tf: Timeframe, q: CandleQuery, o?: FetchOpts): Promise<CandleResponse> {
    if (tf === '1W') throw new Error('1W is derived from 1D');
    const interval = INTERVAL[tf];
    const daily = tf === '1D';
    // Always order=asc and timezone=UTC. Daily bars ignore timezone and carry the exchange date.
    const params: Record<string, string> = { symbol, interval, outputsize: String(q.count ?? 5000), order: 'asc', timezone: 'UTC' };
    if (q.start !== undefined) params.start_date = formatDatetime(q.start, daily);
    if (q.end !== undefined) params.end_date = formatDatetime(daily ? q.end - DAY : q.end - 1000, daily);
    let raw: RawSeries;
    try {
      raw = await this.call<RawSeries>('/time_series', params, o, `${symbol.replace('/', '-')}_${interval}`);
    } catch (e) {
      // "No data is available on the specified dates" is an empty answer, not a failure.
      if (e instanceof ApiError && e.code === 400 && /no data/i.test(e.message) && (q.start !== undefined || q.end !== undefined)) {
        return { candles: [], asOf: this.p.now(), more: false };
      }
      throw e;
    }
    let candles = parseSeries(raw);
    if (q.start !== undefined) candles = candles.filter((c) => c.t >= q.start!);
    if (q.end !== undefined) candles = candles.filter((c) => c.t < q.end!);
    const now = this.p.now();
    // REST lags the stream by a few seconds: stamp it so fresh ticks keep deciding the forming close.
    for (const c of candles) c.lastTickTs = now - 5000;
    const info: Partial<SymbolInfo> = {};
    if (raw.meta?.exchange_timezone) info.tz = raw.meta.exchange_timezone;
    const type = assetType(raw.meta?.type);
    if (type) {
      info.type = type;
      if (type !== 'stock') info.tz = 'UTC';
    }
    return { candles, asOf: now, info, more: q.end !== undefined ? candles.length > 1 : candles.length >= 200 };
  }

  async quote(symbol: string, o?: FetchOpts): Promise<Quote> {
    const r = await this.call<Record<string, string>>('/quote', { symbol }, { priority: PRIORITY.watchlist, ...o }, `${symbol.replace('/', '-')}_quote`);
    const close = +r.close;
    return {
      symbol,
      name: r.name || symbol,
      price: close,
      open: +r.open,
      high: +r.high,
      low: +r.low,
      volume: +r.volume || 0,
      prevClose: +r.previous_close || close,
      asOf: this.p.now(),
    };
  }

  async price(symbol: string, o?: FetchOpts): Promise<number> {
    const r = await this.call<{ price: string }>('/price', { symbol }, o, `${symbol.replace('/', '-')}_price`);
    return +r.price;
  }

  async search(query: string, o?: FetchOpts): Promise<SearchHit[]> {
    const r = await this.call<{ data?: Record<string, string>[] }>('/symbol_search', { symbol: query, outputsize: '12' }, o, 'symbol_search');
    const seen = new Set<string>();
    const out: SearchHit[] = [];
    for (const d of r.data ?? []) {
      if (seen.has(d.symbol)) continue; // the same ticker lists once per exchange
      seen.add(d.symbol);
      out.push({ symbol: d.symbol, name: d.instrument_name, exchange: d.exchange, type: d.instrument_type, country: d.country });
    }
    return out.filter((h) => !this.cfg.fixtures || h.symbol.toLowerCase().includes(query.toLowerCase())).slice(0, 8);
  }
}
