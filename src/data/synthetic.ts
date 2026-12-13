// Seeded synthetic market data for the replay feed. Used when no recording or real history
// is available, so the whole app (and the chaos demo) runs fully offline.
import { MINUTE, TF_MS, type Candle, type Ms, type Timeframe } from '../core/types';

export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(rnd: () => number): number {
  let u = 0;
  while (u === 0) u = rnd();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd());
}

export const KNOWN: Record<string, { name: string; price: number; exchange: string; type: string }> = {
  AAPL: { name: 'Apple Inc.', price: 247.32, exchange: 'NASDAQ', type: 'Common Stock' },
  TSLA: { name: 'Tesla, Inc.', price: 412.6, exchange: 'NASDAQ', type: 'Common Stock' },
  MSFT: { name: 'Microsoft Corporation', price: 478.15, exchange: 'NASDAQ', type: 'Common Stock' },
  GOOGL: { name: 'Alphabet Inc.', price: 312.4, exchange: 'NASDAQ', type: 'Common Stock' },
  AMZN: { name: 'Amazon.com, Inc.', price: 228.9, exchange: 'NASDAQ', type: 'Common Stock' },
  NVDA: { name: 'NVIDIA Corporation', price: 182.75, exchange: 'NASDAQ', type: 'Common Stock' },
  META: { name: 'Meta Platforms, Inc.', price: 655.2, exchange: 'NASDAQ', type: 'Common Stock' },
  NFLX: { name: 'Netflix, Inc.', price: 96.4, exchange: 'NASDAQ', type: 'Common Stock' },
  AMD: { name: 'Advanced Micro Devices, Inc.', price: 214.3, exchange: 'NASDAQ', type: 'Common Stock' },
  JPM: { name: 'JPMorgan Chase & Co.', price: 318.5, exchange: 'NYSE', type: 'Common Stock' },
  DIS: { name: 'The Walt Disney Company', price: 108.2, exchange: 'NYSE', type: 'Common Stock' },
  'BTC/USD': { name: 'Bitcoin US Dollar', price: 91250, exchange: 'Coinbase Pro', type: 'Digital Currency' },
  'ETH/USD': { name: 'Ethereum US Dollar', price: 3120.5, exchange: 'Coinbase Pro', type: 'Digital Currency' },
  'SOL/USD': { name: 'Solana US Dollar', price: 182.4, exchange: 'Coinbase Pro', type: 'Digital Currency' },
  'XRP/USD': { name: 'XRP US Dollar', price: 2.14, exchange: 'Coinbase Pro', type: 'Digital Currency' },
  'BNB/USD': { name: 'BNB US Dollar', price: 642.3, exchange: 'Binance', type: 'Digital Currency' },
  'EUR/USD': { name: 'Euro / US Dollar', price: 1.1642, exchange: 'Forex', type: 'Physical Currency' },
};

export function basePrice(symbol: string): number {
  const k = KNOWN[symbol];
  if (k) return k.price;
  return 20 + (hashStr(symbol) % 48000) / 100;
}

export const priceDecimals = (price: number): number => (price >= 20 ? 2 : price >= 1 ? 4 : 6);

/**
 * `count` candles whose last bucket is the one containing endT - 1, ending exactly at endPrice.
 * A random walk with a few planted volume spikes, real jumps and bad wicks so the detector
 * has history to talk about.
 */
export function syntheticCandles(symbol: string, tf: Timeframe, endT: Ms, count: number, endPrice: number, volPerMin = 20_000): Candle[] {
  const ms = TF_MS[tf];
  const rnd = mulberry32(hashStr(`${symbol}|${tf}|${Math.floor(endT / ms)}`));
  const mins = ms / MINUTE;
  const sigma = 0.0006 * Math.sqrt(mins) * (tf === '1D' ? 0.55 : 1);
  const lastT = Math.floor((endT - 1) / ms) * ms;
  const raw: { o: number; h: number; l: number; c: number; v: number }[] = [];
  let p = 1;
  let drift = 0;
  let driftLeft = 0;
  for (let i = 0; i < count; i++) {
    if (driftLeft <= 0 && rnd() < 0.01) {
      drift = (rnd() - 0.5) * sigma * 0.5; // a trend regime
      driftLeft = 20 + Math.floor(rnd() * 80);
    }
    driftLeft--;
    let r = sigma * gauss(rnd) + (driftLeft > 0 ? drift : 0);
    let volMul = Math.exp(0.45 * gauss(rnd)) * (1 + (Math.abs(r) / sigma) * 0.35);
    const roll = rnd();
    let wick = 0;
    if (roll < 0.004) volMul *= 3.2 + rnd() * 2.5; // unusual volume, normal price
    else if (roll < 0.007) {
      r += (rnd() < 0.5 ? -1 : 1) * sigma * (4 + rnd() * 3); // a real move with volume behind it
      volMul *= 3 + rnd() * 2;
      drift = Math.sign(r) * sigma * 0.15;
      driftLeft = 6;
    } else if (roll < 0.0085) wick = sigma * (7 + rnd() * 8); // a bad print: one wild wick, no volume
    const o = p;
    const c = o * Math.exp(r);
    let h = Math.max(o, c) * (1 + Math.abs(gauss(rnd)) * sigma * 0.55);
    let l = Math.min(o, c) * (1 - Math.abs(gauss(rnd)) * sigma * 0.55);
    if (wick) {
      if (rnd() < 0.7) l = Math.min(o, c) * (1 - wick);
      else h = Math.max(o, c) * (1 + wick);
    }
    raw.push({ o, h, l, c, v: volPerMin * mins * volMul });
    p = c;
  }
  const k = endPrice / p;
  const dec = priceDecimals(endPrice);
  const f = Math.pow(10, dec);
  const round = (x: number) => Math.round(x * f) / f;
  return raw.map((q, i) => {
    const o = round(q.o * k);
    const c = round(q.c * k);
    return {
      t: lastT - (count - 1 - i) * ms,
      o,
      c,
      h: Math.max(o, c, round(q.h * k)),
      l: Math.min(o, c, round(q.l * k)),
      v: Math.round(q.v),
      lastTickTs: 0,
      origin: 'rest' as const,
      flags: 0,
    };
  });
}
