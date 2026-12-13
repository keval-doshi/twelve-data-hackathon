// Settings saved locally (localStorage in a try/catch via the storage wrapper).
import type { Timeframe } from '../core/types';
import type { ScaleMode } from '../core/priceScale';
import type { Mode } from '../data/hub';
import type { PriceAlert, RendererKind } from './chart';
import { storage } from './browser';

export interface Settings {
  symbol: string;
  timeframe: Timeframe;
  scaleMode: ScaleMode;
  chartType: 'candles' | 'line';
  sma: boolean;
  rsi: boolean;
  renderer: RendererKind;
  watchlist: string[];
  alerts: Record<string, PriceAlert[]>;
  apiKey: string;
  mode: Mode | null;
  detectorZ: number;
  detectorVol: number;
}

export const MAX_WATCH = 5; // free and Grow plans: one connection, up to 8 symbols

const defaults: Settings = {
  symbol: 'BTC/USD', // crypto trades around the clock, so the live feed always has ticks
  timeframe: '1m',
  scaleMode: 'auto',
  chartType: 'candles',
  sma: true,
  rsi: true,
  renderer: 'canvas',
  watchlist: ['BTC/USD', 'ETH/USD', 'SOL/USD', 'XRP/USD', 'BNB/USD'],
  alerts: {},
  apiKey: '',
  mode: null,
  detectorZ: 3,
  detectorVol: 3,
};

const KEY = 'sv.settings.v2'; // v2: crypto defaults
const OLD_KEYS = ['sv.settings']; // removed on load so nothing stale is left in storage

export function loadSettings(): Settings {
  for (const k of OLD_KEYS) storage.remove(k);
  try {
    const raw = storage.get(KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<Settings>;
      const s = { ...defaults, ...saved };
      if (!Array.isArray(s.watchlist) || !s.watchlist.length) s.watchlist = defaults.watchlist.slice();
      s.watchlist = s.watchlist.slice(0, MAX_WATCH);
      return s;
    }
  } catch {
    /* corrupt settings: fall back to defaults */
  }
  return { ...defaults, watchlist: defaults.watchlist.slice(), alerts: {} };
}

export function saveSettings(s: Settings): void {
  storage.set(KEY, JSON.stringify(s));
}

export function resetSettings(): void {
  storage.remove(KEY);
}
