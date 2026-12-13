// Shared plain-data types. No browser APIs anywhere in src/core or src/data.

export type Ms = number; // UTC epoch milliseconds

export type Timeframe = '1m' | '5m' | '15m' | '1h' | '1D' | '1W';
export const TIMEFRAMES: Timeframe[] = ['1m', '5m', '15m', '1h', '1D', '1W'];

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

export const TF_MS: Record<Timeframe, number> = {
  '1m': MINUTE,
  '5m': 5 * MINUTE,
  '15m': 15 * MINUTE,
  '1h': HOUR,
  '1D': DAY,
  '1W': 7 * DAY,
};

export interface Tick {
  symbol: string;
  ts: Ms;
  price: number;
  dayVolume?: number;
  receivedAt: Ms;
}

export type Origin = 'rest' | 'ticks' | 'backfill' | 'revised';

export interface Candle {
  t: Ms;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
  lastTickTs: Ms; // newest tick applied, decides the close
  origin: Origin;
  flags: number; // bit flags below
}

export const FLAG_ANOMALY = 1;
export const FLAG_SUSPECT = 2;
export const FLAG_PROVISIONAL = 4;

export type FeedState =
  | 'idle'
  | 'connecting'
  | 'live'
  | 'stale'
  | 'reconnecting'
  | 'backfilling'
  | 'closed'; // market closed: no ticks expected, never shown as stale

export interface FeedStatus {
  state: FeedState;
  since: Ms;
  attempt?: number;
  flapping?: boolean; // the socket keeps opening and being closed again within seconds
  retryAt?: Ms;
  detail?: string;
}

export interface FeedAdapter {
  connect(): void;
  subscribe(symbols: string[]): void;
  unsubscribe(symbols: string[]): void;
  onTick(cb: (t: Tick) => void): () => void;
  onState(cb: (s: FeedStatus) => void): () => void;
  close(): void;
}

// The scene: a plain list of drawing commands. Any renderer can replay it.
export type Align = 'left' | 'center' | 'right';
export type Prim =
  | { k: 'rect'; x: number; y: number; w: number; h: number; fill?: string; stroke?: string; r?: number }
  | { k: 'rects'; d: number[]; fill: string } // batched x,y,w,h quads, one fill
  | { k: 'line'; x1: number; y1: number; x2: number; y2: number; stroke: string; width?: number; dash?: number[] }
  | { k: 'segs'; d: number[]; stroke: string; width: number; dash?: number[] } // batched x1,y1,x2,y2
  | { k: 'path'; pts: number[]; stroke?: string; width?: number; fill?: string; dash?: number[]; close?: boolean }
  | { k: 'text'; x: number; y: number; s: string; color: string; align: Align; size?: number; weight?: number; base?: 'middle' | 'top' | 'bottom' }
  | { k: 'circle'; x: number; y: number; r: number; fill?: string; stroke?: string }
  | { k: 'clip'; x: number; y: number; w: number; h: number }
  | { k: 'unclip' };

export interface Hot {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Scene {
  base: Prim[];
  overlay: Prim[];
  hot: Hot[];
}

export interface Size {
  width: number;
  height: number;
}
