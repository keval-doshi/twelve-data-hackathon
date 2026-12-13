// What the chart needs from wherever its candles come from. Two implementations:
// LocalSource (the host pushes data in: the public library API) and DataHub (the demo app's Twelve Data + replay hub).
import type { Ms, Timeframe } from '../core/types';
import type { Series } from './aggregator';
import type { HubEvent } from './hub';
import type { AbortSignalLike } from './platform';

export interface ChartSource {
  on(cb: (e: HubEvent) => void): () => void;
  /** Mark (symbol, timeframe) as on screen. Returns the release function. */
  acquire(symbol: string, tf: Timeframe): () => void;
  load(symbol: string, tf: Timeframe, o?: { signal?: AbortSignalLike }): Promise<Series>;
  loadOlder(symbol: string, tf: Timeframe): Promise<unknown>;
  reconcile(symbol: string, opts?: { trustForming?: boolean; from?: Ms }): Promise<void>;
  nudge(): void;
}
