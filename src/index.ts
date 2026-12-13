// StockView: the library entry. The chart only takes data in. It never fetches anything itself:
// a host (or an adapter such as ./adapters/twelvedata) calls setHistory() and pushUpdate().
//
//   const chart = createChart(el, { interval: '1m' });
//   chart.on('needHistory', ({ interval }) => loadCandles(interval).then((c) => chart.setHistory(c, interval)));
//   socket.onmessage = (m) => chart.pushUpdate({ ts: m.ts, price: m.price });
//   chart.destroy();
import { createChart as createEngine, type ChartEvents, type IndicatorSpec, type RendererKind } from './app/chart';
import type { DetectorConfig } from './core/detector';
import type { ScaleMode } from './core/priceScale';
import type { Candle, Timeframe } from './core/types';
import { LocalSource, type CandleInput, type NeedEvent, type SourceHealth, type TickInput } from './data/localSource';
import type { ResourceCounts } from './render/track';

export type Interval = Timeframe; // '1m' | '5m' | '15m' | '1h' | '1D' | '1W'
export type { CandleInput, TickInput, NeedEvent, ResourceCounts, RendererKind, IndicatorSpec, ScaleMode };
export type { Anomaly } from './core/detector';
export type { AnalogView } from './app/chart';

export interface ChartOptions {
  interval?: Interval; // default '1m'
  symbol?: string; // a label only: the chart never looks it up anywhere
  renderer?: RendererKind; // 'canvas' (default) or 'svg'
  indicators?: IndicatorSpec[];
  scale?: ScaleMode; // 'auto' | 'percent' | 'log'
  markGaps?: boolean; // mark missing intervals on the time axis. Default true
  detector?: Partial<DetectorConfig>;
}

export interface ChartHealth extends SourceHealth {
  frameMs: number; // last frame, smoothed
  visible: number; // candles in view
  renderer: RendererKind;
}

export interface EventMap {
  /** The chart has no candles for this interval yet: answer with setHistory(candles, interval). */
  needHistory: NeedEvent;
  /** The user scrolled to the left edge: answer with mergeHistory(olderCandles, interval), or endOfHistory(interval). */
  needOlder: NeedEvent;
  crosshair: ChartEvents['crosshair'];
  anomaly: ChartEvents['anomaly'];
  health: ChartHealth;
  interval: Interval;
}

/** Something an adapter owns on the chart's behalf (a socket, timers): counted by debugResources(), closed by destroy(). */
export interface Attachment {
  resources(): ResourceCounts;
  dispose(): void;
}

export interface Chart {
  /** Replace the history of an interval. Input is sorted and de-duplicated for you. */
  setHistory(candles: CandleInput[], interval?: Interval): void;
  /** Merge older history, a filled gap or corrections into what is loaded, without moving the view. */
  mergeHistory(candles: CandleInput[], interval?: Interval): void;
  /** There is no older history for this interval: stop emitting needOlder. */
  endOfHistory(interval?: Interval): void;
  /** One live update: a tick ({ ts, price, volume? }) or a candle ({ t, o, h, l, c, v? }). Duplicates and out-of-order updates are handled inside. */
  pushUpdate(update: TickInput | CandleInput): void;
  /** Fit the container now (also automatic through ResizeObserver). Pass a size in CSS pixels to fix it; pass nothing to fill the container. */
  resize(width?: number, height?: number): void;
  /** Switch interval. Emits 'needHistory' when that interval has no candles yet. */
  setTimeframe(interval: Interval): void;
  readonly interval: Interval;
  /** Time of the newest loaded candle of the current interval, or null. */
  lastTime(): number | null;
  setScaleMode(mode: ScaleMode): void;
  setChartType(type: 'candles' | 'line'): void;
  setRenderer(kind: RendererKind): void;
  addIndicator(spec: IndicatorSpec): void;
  removeIndicator(type: IndicatorSpec['type']): void;
  /** Engine commands, the same ones a non-browser host would send from its own gestures. */
  pan(dxPixels: number): void;
  zoomAt(xPixel: number, factor: number): void;
  resetView(): void;
  /** The closest historical matches to the latest stretch of candles. */
  findSimilar(opts?: { window?: number; top?: number }): ReturnType<ReturnType<typeof createEngine>['findSimilar']>;
  health(): ChartHealth;
  /** Live listeners, timers, animation frames, observers and sockets, adapters included. All 0 after destroy(). */
  debugResources(): ResourceCounts;
  attach(a: Attachment): () => void;
  on<K extends keyof EventMap>(event: K, cb: (e: EventMap[K]) => void): () => void;
  /** Removes every listener, timer, frame, observer, socket and DOM node. Any call after this throws "chart destroyed". */
  destroy(): void;
}

const ZERO: ResourceCounts = { listeners: 0, timers: 0, raf: 0, observers: 0, sockets: 0 };

export function createChart(el: HTMLElement, opts: ChartOptions = {}): Chart {
  const source = new LocalSource(() => Date.now(), opts.symbol ?? 'series');
  const subs = new Map<string, Set<(e: never) => void>>();
  const attachments = new Set<Attachment>();
  let destroyed = false;
  let final: ResourceCounts | null = null;

  const emit = <K extends keyof EventMap>(event: K, e: EventMap[K]) => {
    const set = subs.get(event);
    if (set) for (const cb of Array.from(set)) (cb as (e: EventMap[K]) => void)(e);
  };
  const alive = () => {
    if (destroyed) throw new Error('chart destroyed');
  };

  source.onNeed = (kind, e) => emit(kind === 'history' ? 'needHistory' : 'needOlder', e);

  const engine = createEngine(el, {
    hub: source,
    symbol: source.symbol,
    timeframe: opts.interval ?? '1m',
    renderer: opts.renderer,
    detector: opts.detector,
    markGaps: opts.markGaps ?? true,
  });
  for (const spec of opts.indicators ?? []) engine.addIndicator(spec);
  if (opts.scale) engine.setScaleMode(opts.scale);

  const offEngine = [
    engine.on('crosshair', (e) => emit('crosshair', e)),
    engine.on('anomaly', (e) => emit('anomaly', e)),
    engine.on('timeframe', (e) => emit('interval', e)),
    engine.on('viewport', () => subs.get('health')?.size && emit('health', chart.health())),
  ];

  const interval = () => engine.getState().timeframe;

  const chart: Chart = {
    setHistory(candles, iv) {
      alive();
      source.setHistory(candles, iv ?? interval());
    },
    mergeHistory(candles, iv) {
      alive();
      source.mergeHistory(candles, iv ?? interval());
    },
    endOfHistory(iv) {
      alive();
      source.endOfHistory(iv ?? interval());
    },
    pushUpdate(update) {
      alive();
      source.pushUpdate(update, interval());
    },
    resize(width, height) {
      engine.resize(width, height);
    },
    setTimeframe(iv) {
      engine.setTimeframe(iv);
    },
    get interval() {
      return interval();
    },
    lastTime() {
      alive();
      return source.lastTime(interval());
    },
    setScaleMode: (mode) => engine.setScaleMode(mode),
    setChartType: (type) => engine.setChartType(type),
    setRenderer: (kind) => engine.setRenderer(kind),
    addIndicator: (spec) => engine.addIndicator(spec),
    removeIndicator: (type) => engine.removeIndicator(type),
    pan: (dx) => engine.pan(dx),
    zoomAt: (x, factor) => engine.zoomAt(x, factor),
    resetView: () => engine.resetView(),
    findSimilar: (o) => engine.findSimilar(o),
    health() {
      alive();
      const s = engine.stats();
      return { ...source.health(), frameMs: s.frameMs, visible: s.visible, renderer: s.renderer };
    },
    debugResources() {
      if (final) return { ...final };
      const total = engine.debugResources();
      for (const a of attachments) {
        const r = a.resources();
        for (const k of Object.keys(total) as (keyof ResourceCounts)[]) total[k] += r[k];
      }
      return total;
    },
    attach(a) {
      alive();
      attachments.add(a);
      return () => attachments.delete(a);
    },
    on(event, cb) {
      alive();
      let set = subs.get(event);
      if (!set) subs.set(event, (set = new Set()));
      set.add(cb as (e: never) => void);
      // A request made before anyone was listening (the first one happens inside createChart) is repeated now.
      if (event === 'needHistory') {
        const pending = source.pending();
        if (pending.length) queueMicrotask(() => !destroyed && set!.has(cb as (e: never) => void) && pending.forEach((iv) => !source.has(iv) && (cb as (e: NeedEvent) => void)({ interval: iv })));
      }
      return () => set!.delete(cb as (e: never) => void);
    },
    destroy() {
      if (destroyed) return;
      const owned = Array.from(attachments);
      for (const a of owned) a.dispose(); // adapters first: sockets and their timers
      for (const off of offEngine) off();
      engine.destroy();
      source.destroy();
      subs.clear();
      // Measured after the teardown, not assumed: anything still alive would show up here.
      final = { ...ZERO, ...engine.debugResources() };
      for (const a of owned) {
        const r = a.resources();
        for (const k of Object.keys(final) as (keyof ResourceCounts)[]) final[k] += r[k];
      }
      attachments.clear();
      destroyed = true;
    },
  };
  return chart;
}

export type { Candle };
