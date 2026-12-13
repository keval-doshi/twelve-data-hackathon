// The chart's public API. The app talks to the chart only through this file, so the chart can be
// embedded anywhere and torn down cleanly. All chart maths lives in src/core; this file wires
// the data hub, the engine and a renderer together and owns the browser lifecycle.
import { DAY, FLAG_ANOMALY, FLAG_SUSPECT, TF_MS, TIMEFRAMES, type Candle, type Hot, type Ms, type Tick, type Timeframe } from '../core/types';
import { clampViewport, defaultViewport, fitCount, isLastVisible, onAppend, pan, zoomAt, type Viewport } from '../core/viewport';
import { buildBase, buildOverlay, computeFrame, lightTheme, type ChartState, type Drawing, type Frame } from '../core/scene';
import { hitHot, hitTest } from '../core/hitTest';
import { rsi, sma } from '../core/indicators';
import { defaultDetector, detectAnomalies, guardTick, newTickGuard, type Anomaly, type DetectorConfig, type TickAlert, type TickGuard } from '../core/detector';
import { findSimilar, type AnalogResult } from '../core/similarity';
import { indexOfTime } from '../core/timeScale';
import { decimalsFor } from '../core/format';
import type { ScaleMode } from '../core/priceScale';
import type { Series } from '../data/aggregator';
import type { HubEvent } from '../data/hub';
import type { ChartSource } from '../data/source';
import { CanvasRenderer } from '../render/canvas';
import { SvgRenderer } from '../render/svg';
import { attachInput, type KeyCommand, type Mods } from '../render/input';
import { counters, Disposer, type Renderer, type ResourceCounts } from '../render/track';

export type RangeKey = '1D' | '1W' | '1M' | '3M' | '1Y' | 'All';
export type RendererKind = 'canvas' | 'svg';
export type Tool = 'pan' | 'trendline';
export type IndicatorSpec = { type: 'sma'; period: number } | { type: 'rsi'; period: number };

export interface ChartOptions {
  hub: ChartSource; // where candles come from: a LocalSource (data pushed in) or the app's DataHub
  markGaps?: boolean; // mark missing intervals on the time axis (for markets that never close)
  symbol?: string;
  timeframe?: Timeframe;
  renderer?: RendererKind;
  detector?: Partial<DetectorConfig>;
}

export interface AnalogView extends AnalogResult {
  times: { t1: Ms; t2: Ms }[]; // time range of each match
  queryTimes: { t1: Ms; t2: Ms };
  symbol: string;
  timeframe: Timeframe;
}

export interface PriceAlert {
  id: string;
  price: number;
  side: 'above' | 'below';
}

export interface ChartEvents {
  crosshair: { index: number; candle: Candle; price: number | null } | null;
  anomaly: { list: Anomaly[]; active: Anomaly | null };
  health: { frameMs: number; buildMs: number; drawMs: number; candles: number; visible: number; renderer: RendererKind };
  viewport: { from: number; to: number; lastVisible: boolean; barSpacing: number };
  data: { symbol: string; timeframe: Timeframe; candles: Candle[] };
  status: { loading: boolean; error: string | null };
  analogs: AnalogView;
  selection: { from: number; to: number };
  alert: { alert: PriceAlert; price: number };
  timeframe: Timeframe;
  drawings: { count: number; canUndo: boolean; canRedo: boolean };
  alerts: PriceAlert[];
  anomalyClick: Anomaly;
}

type Listener<K extends keyof ChartEvents> = (e: ChartEvents[K]) => void;

interface Command {
  apply(): void;
  revert(): void;
}

const RANGE_MS: Record<Exclude<RangeKey, 'All'>, number> = { '1D': DAY, '1W': 7 * DAY, '1M': 30 * DAY, '3M': 91 * DAY, '1Y': 365 * DAY };
const RANGE_TF: Record<RangeKey, Timeframe> = { '1D': '5m', '1W': '15m', '1M': '1h', '3M': '1D', '1Y': '1D', All: '1W' };

export interface Chart {
  setSymbol(symbol: string): void;
  setTimeframe(tf: Timeframe): void;
  setRange(range: RangeKey): void;
  setScaleMode(mode: ScaleMode): void;
  addIndicator(spec: IndicatorSpec): void;
  removeIndicator(type: 'sma' | 'rsi'): void;
  setRenderer(kind: RendererKind): void;
  resize(w?: number, h?: number): void;
  debugResources(): ResourceCounts;
  setMarkGaps(on: boolean): void;
  setChartType(type: 'candles' | 'line'): void;
  setCompare(symbol: string | null): void;
  setTool(tool: Tool): void;
  setDetector(cfg: Partial<DetectorConfig>): void;
  findSimilar(opts?: { window?: number; top?: number; range?: { from: number; to: number } }): AnalogView | null;
  goTo(t1: Ms, t2: Ms, label?: string): void;
  jumpToNow(): void;
  resetView(): void;
  pan(dx: number): void;
  zoomAt(x: number, factor: number): void;
  undo(): void;
  redo(): void;
  addAlert(price: number): PriceAlert;
  removeAlert(id: string): void;
  setAlerts(alerts: PriceAlert[]): void;
  dismissAnomaly(): void;
  focusAnomaly(t: Ms): void;
  getState(): { symbol: string; timeframe: Timeframe; candles: Candle[]; anomalies: Anomaly[]; scaleMode: ScaleMode; renderer: RendererKind; decimals: number };
  stats(): ChartEvents['health'];
  on<K extends keyof ChartEvents>(event: K, cb: Listener<K>): () => void;
  destroy(): void;
}

class ChartImpl implements Chart {
  private hub: ChartSource;
  private root: HTMLDivElement;
  private jumpBtn: HTMLButtonElement;
  private renderer: Renderer;
  private rendererKind: RendererKind;
  private state: ChartState;
  private vp: Viewport = defaultViewport();
  private size = { width: 1, height: 1 };
  private frame: Frame | null = null;
  private plotW = 1;
  private baseHot: Hot[] = [];
  private overlayHot: Hot[] = [];
  private dataDirty = false;
  private baseDirty = true;
  private overlayDirty = true;
  private cancelFrame: (() => void) | null = null;
  private destroyed = false;
  private d = new Disposer(); // every listener, timer, frame and observer of this chart
  private listeners = new Map<string, Set<(e: unknown) => void>>();

  private series: Series | null = null;
  private release: (() => void) | null = null;
  private abort: AbortController | null = null;
  private loadSeq = 0;
  private loading = false;
  private pendingRange: RangeKey | null = null;

  private smaPeriod: number | null = null;
  private rsiPeriod: number | null = null;
  private detector: DetectorConfig;
  private candleAnoms: Anomaly[] = [];
  private tickAnoms = new Map<Ms, Anomaly>();
  private flagged: Candle[] = [];
  private needFullDetect = true;
  private dismissed = new Set<string>();
  private pinnedT: Ms | null = null;
  private jumpT: Ms | null = null;
  private guard: TickGuard = newTickGuard();
  private anomalySig = '';

  private compare: { symbol: string; series: Series | null; release: () => void } | null = null;
  private tool: Tool = 'pan';
  private dragMode: 'pan' | 'draw' | 'select' | null = null;
  private undoStack: Command[] = [];
  private redoStack: Command[] = [];
  private alerts: PriceAlert[] = [];
  private perf = { frameMs: 0, buildMs: 0, drawMs: 0 };

  constructor(container: HTMLElement, opts: ChartOptions) {
    this.hub = opts.hub;
    this.detector = { ...defaultDetector, ...opts.detector };
    this.rendererKind = opts.renderer ?? 'canvas';
    this.state = {
      symbol: opts.symbol ?? '',
      timeframe: opts.timeframe ?? '1h',
      candles: [],
      decimals: 2,
      hasVolume: true,
      chartType: 'candles',
      scaleMode: 'auto',
      sma: null,
      rsi: null,
      compare: null,
      anomalies: [],
      activeAnomaly: null,
      crosshair: null,
      highlight: null,
      selection: null,
      drawings: [],
      draft: null,
      alerts: [],
      message: null,
      markGaps: opts.markGaps ?? false,
    };

    this.root = document.createElement('div');
    this.root.className = 'sv-chart';
    this.root.tabIndex = 0;
    this.root.setAttribute('role', 'img');
    this.root.setAttribute('aria-label', 'Candlestick chart');
    this.root.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;outline:none;cursor:crosshair;user-select:none;-webkit-user-select:none';
    container.appendChild(this.root);

    this.jumpBtn = document.createElement('button');
    this.jumpBtn.type = 'button';
    this.jumpBtn.className = 'sv-jump';
    this.jumpBtn.textContent = 'Jump to now →';
    this.jumpBtn.style.cssText = 'display:none;position:absolute;z-index:6;height:28px;padding:0 10px;border:0;border-radius:8px;background:#1e293b;color:#fff;font:600 12px system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 12px rgba(15,23,42,.25)';
    this.root.appendChild(this.jumpBtn);
    this.d.listen(this.jumpBtn, 'click', () => this.jumpToNow());
    this.d.listen(this.jumpBtn, 'pointerdown', (e) => e.stopPropagation());

    this.renderer = this.makeRenderer(this.rendererKind);

    this.d.observeResize(this.root, () => this.measure(true));
    this.measure();

    attachInput(
      this.root,
      {
        hover: (x, y) => this.onHover(x, y),
        leave: () => this.onLeave(),
        dragStart: (x, y, m) => this.onDragStart(x, y, m),
        drag: (x, y, dx) => this.onDrag(x, y, dx),
        dragEnd: (x) => this.onDragEnd(x),
        click: (x, y, m) => this.onClick(x, y, m),
        dblclick: () => this.resetView(),
        zoomAt: (x, f) => this.zoomAt(x, f),
        pan: (dx) => this.pan(dx),
        key: (c) => this.onKey(c),
      },
      this.d,
    );
    this.d.add('listeners', this.hub.on((e) => this.onHub(e)), false);
    // Timers sleep in background tabs and sockets die with the network: re-check on both events.
    this.d.listen(window, 'online', () => this.hub.nudge());
    let hiddenAt = 0;
    this.d.listen(document, 'visibilitychange', () => {
        if (document.hidden) hiddenAt = Date.now();
        else {
          if (hiddenAt && Date.now() - hiddenAt > 30_000) this.hub.nudge();
          this.invalidate(true);
        }
    });
    counters.charts++;
    if (this.state.symbol) this.reload();
  }

  // ---------- public API ----------

  setSymbol(symbol: string): void {
    this.alive();
    if (symbol === this.state.symbol && this.series) return;
    this.state.symbol = symbol;
    this.state.drawings = [];
    this.undoStack = [];
    this.redoStack = [];
    this.emitDrawings();
    this.reload();
  }

  setTimeframe(tf: Timeframe): void {
    this.alive();
    if (tf === this.state.timeframe && this.series) return;
    this.state.timeframe = tf;
    this.reload();
    this.emit('timeframe', tf);
  }

  setRange(range: RangeKey): void {
    this.alive();
    const cs = this.state.candles;
    if (!cs.length || this.loading) {
      this.pendingRange = range;
      return;
    }
    const last = cs.length - 1;
    const tfIdx = TIMEFRAMES.indexOf(this.state.timeframe);
    const wantIdx = TIMEFRAMES.indexOf(RANGE_TF[range]);
    let count: number;
    if (range === 'All') {
      if (tfIdx < TIMEFRAMES.indexOf('1D')) return this.switchForRange(range, '1W');
      count = cs.length;
    } else {
      const from = cs[last].t - RANGE_MS[range];
      const covered = cs[0].t <= from;
      if (!covered && tfIdx < wantIdx) return this.switchForRange(range, RANGE_TF[range]);
      // Too many candles to read at this timeframe: step up to a coarser one.
      let i = indexOfTime(cs, from);
      if (i < 0) i = 0;
      count = last - i + 1;
      if (count > this.plotW * 2 && tfIdx < wantIdx) return this.switchForRange(range, RANGE_TF[range]);
    }
    this.vp = clampViewport(fitCount(count, this.plotW, 3), last, this.plotW);
    this.invalidate(true);
  }

  setScaleMode(mode: ScaleMode): void {
    this.alive();
    this.state.scaleMode = mode;
    this.invalidate(true);
  }

  addIndicator(spec: IndicatorSpec): void {
    this.alive();
    if (spec.type === 'sma') this.smaPeriod = spec.period;
    else this.rsiPeriod = spec.period;
    this.dataDirty = true;
    this.invalidate(true);
  }

  removeIndicator(type: 'sma' | 'rsi'): void {
    this.alive();
    if (type === 'sma') {
      this.smaPeriod = null;
      this.state.sma = null;
    } else {
      this.rsiPeriod = null;
      this.state.rsi = null;
    }
    this.invalidate(true);
  }

  setRenderer(kind: RendererKind): void {
    this.alive();
    if (kind === this.rendererKind) return;
    this.renderer.destroy();
    this.rendererKind = kind;
    this.renderer = this.makeRenderer(kind);
    this.renderer.resize(this.size.width, this.size.height);
    this.invalidate(true);
  }

  setChartType(type: 'candles' | 'line'): void {
    this.alive();
    this.state.chartType = type;
    this.invalidate(true);
  }

  setCompare(symbol: string | null): void {
    this.alive();
    this.compare?.release();
    this.compare = null;
    this.state.compare = null;
    if (symbol && symbol !== this.state.symbol) this.loadCompare(symbol);
    this.dataDirty = true;
    this.invalidate(true);
  }

  setTool(tool: Tool): void {
    this.alive();
    this.tool = tool;
    this.root.style.cursor = tool === 'trendline' ? 'copy' : 'crosshair';
  }

  setDetector(cfg: Partial<DetectorConfig>): void {
    this.alive();
    this.detector = { ...this.detector, ...cfg };
    this.needFullDetect = true;
    this.dataDirty = true;
    this.invalidate(true);
  }

  /** "When did this happen before?" Search all loaded history for stretches shaped like the query. */
  findSimilar(opts: { window?: number; top?: number; range?: { from: number; to: number } } = {}): AnalogView | null {
    this.alive();
    const cs = this.state.candles;
    if (cs.length < 80) return null;
    const closes = new Float64Array(cs.length);
    for (let i = 0; i < cs.length; i++) closes[i] = cs[i].c;
    let len = opts.window ?? 30;
    let qStart: number | undefined;
    if (opts.range) {
      const a = Math.max(0, Math.min(opts.range.from, opts.range.to));
      const b = Math.min(cs.length - 1, Math.max(opts.range.from, opts.range.to));
      len = Math.max(5, b - a + 1);
      qStart = a;
    }
    const r = findSimilar(closes, { len, top: opts.top ?? 3, qStart });
    const view: AnalogView = {
      ...r,
      times: r.matches.map((m) => ({ t1: cs[m.start].t, t2: cs[m.end].t })),
      queryTimes: { t1: cs[r.qStart].t, t2: cs[r.qStart + r.qLen - 1].t },
      symbol: this.state.symbol,
      timeframe: this.state.timeframe,
    };
    this.emit('analogs', view);
    return view;
  }

  /** Scroll to a time range and shade it. */
  goTo(t1: Ms, t2: Ms, label = 'match'): void {
    this.alive();
    const cs = this.state.candles;
    const i1 = indexOfTime(cs, t1);
    const i2 = indexOfTime(cs, t2);
    if (i1 < 0 || i2 < 0) return;
    const last = cs.length - 1;
    const span = i2 - i1 + 1;
    const barSpacing = Math.min(14, Math.max(4, this.plotW / (span * 3)));
    const centre = (i1 + i2) / 2 + span * 0.35; // leave room to see what followed
    const rightOffset = centre - last + this.plotW / 2 / barSpacing;
    this.vp = clampViewport({ barSpacing, rightOffset }, last, this.plotW);
    this.state.highlight = { t1, t2, label };
    this.invalidate(true);
  }

  jumpToNow(): void {
    this.alive();
    this.vp = clampViewport({ barSpacing: this.vp.barSpacing, rightOffset: 5 }, this.state.candles.length - 1, this.plotW);
    this.state.highlight = null;
    this.invalidate(true);
  }

  resetView(): void {
    this.alive();
    this.vp = clampViewport(defaultViewport(), this.state.candles.length - 1, this.plotW);
    this.state.highlight = null;
    this.state.selection = null;
    this.invalidate(true);
  }

  // Engine commands: the same two calls a Flutter host would send from its own gestures.
  pan(dx: number): void {
    this.alive();
    this.vp = pan(this.vp, dx, this.state.candles.length - 1, this.plotW);
    this.invalidate(true);
  }

  zoomAt(x: number, factor: number): void {
    this.alive();
    this.vp = zoomAt(this.vp, Math.min(x, this.plotW), factor, this.state.candles.length - 1, this.plotW);
    this.invalidate(true);
  }

  undo(): void {
    this.alive();
    const cmd = this.undoStack.pop();
    if (!cmd) return;
    cmd.revert();
    this.redoStack.push(cmd);
    this.emitDrawings();
    this.invalidate(true);
  }

  redo(): void {
    this.alive();
    const cmd = this.redoStack.pop();
    if (!cmd) return;
    cmd.apply();
    this.undoStack.push(cmd);
    this.emitDrawings();
    this.invalidate(true);
  }

  addAlert(price: number): PriceAlert {
    this.alive();
    const cs = this.state.candles;
    const last = cs.length ? cs[cs.length - 1].c : price;
    const alert: PriceAlert = { id: 'a' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36), price, side: price >= last ? 'above' : 'below' };
    this.alerts.push(alert);
    this.syncAlerts();
    return alert;
  }

  removeAlert(id: string): void {
    this.alive();
    this.alerts = this.alerts.filter((a) => a.id !== id);
    this.syncAlerts();
  }

  setAlerts(alerts: PriceAlert[]): void {
    this.alive();
    this.alerts = alerts.slice();
    this.syncAlerts(false);
  }

  dismissAnomaly(): void {
    this.alive();
    const a = this.state.activeAnomaly;
    if (a) this.dismissed.add(a.t + ':' + a.kind);
    this.pinnedT = null;
    this.invalidate(true);
  }

  focusAnomaly(t: Ms): void {
    this.alive();
    const cs = this.state.candles;
    const i = indexOfTime(cs, t);
    if (i < 0) return;
    this.pinnedT = cs[i].t;
    for (const key of Array.from(this.dismissed)) if (key.startsWith(cs[i].t + ':')) this.dismissed.delete(key);
    const f = this.frame;
    if (!f || i < f.from + 2 || i > f.to - 2) {
      const last = cs.length - 1;
      const barSpacing = Math.max(6, this.vp.barSpacing);
      this.vp = clampViewport({ barSpacing, rightOffset: i - last + this.plotW / 2 / barSpacing }, last, this.plotW);
    }
    this.invalidate(true);
  }

  getState() {
    this.alive();
    return {
      symbol: this.state.symbol,
      timeframe: this.state.timeframe,
      candles: this.state.candles,
      anomalies: this.state.anomalies,
      scaleMode: this.state.scaleMode,
      renderer: this.rendererKind,
      decimals: this.state.decimals,
    };
  }

  stats(): ChartEvents['health'] {
    const f = this.frame;
    return { ...this.perf, candles: this.state.candles.length, visible: f ? Math.max(0, f.to - f.from + 1) : 0, renderer: this.rendererKind };
  }

  on<K extends keyof ChartEvents>(event: K, cb: Listener<K>): () => void {
    this.alive();
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    set.add(cb as (e: unknown) => void);
    return () => set!.delete(cb as (e: unknown) => void); // every subscription returns its own remover
  }

  setMarkGaps(on: boolean): void {
    this.alive();
    this.state.markGaps = on;
    this.invalidate(true);
  }

  /** Fit the container now. With w or h, also sets the chart's own size in CSS pixels (omit both to fill the container). */
  resize(w?: number, h?: number): void {
    this.alive();
    this.root.style.width = w === undefined ? '100%' : w + 'px';
    this.root.style.height = h === undefined ? '100%' : h + 'px';
    this.measure(true);
  }

  /** Live listeners, timers, animation frames and observers owned by this chart. All 0 after destroy(). */
  debugResources(): ResourceCounts {
    return this.d.counts();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    // 1. this chart's symbols (the shared socket closes when the hub itself is destroyed)
    this.release?.();
    this.release = null;
    this.compare?.release();
    this.compare = null;
    // 2. animation frame
    this.cancelFrame = null;
    // 3. the frame, the resize observer, long-press timers and every pointer, wheel, key, online and
    //    visibilitychange listener: all registered in one Disposer
    this.d.dispose();
    // 4. in-flight REST
    this.abort?.abort();
    this.abort = null;
    // 5. canvases (or the SVG) out of the DOM, references to candle arrays dropped
    this.renderer.destroy();
    this.root.remove();
    this.series = null;
    this.state.candles = [];
    this.frame = null;
    this.flagged = [];
    this.candleAnoms = [];
    this.tickAnoms.clear();
    this.listeners.clear();
    counters.charts--;
  }

  // ---------- internals ----------

  private alive(): void {
    if (this.destroyed) throw new Error('chart destroyed: create a new chart with createChart()');
  }

  private emit<K extends keyof ChartEvents>(event: K, payload: ChartEvents[K]): void {
    const set = this.listeners.get(event);
    if (set) for (const cb of Array.from(set)) cb(payload);
  }

  private makeRenderer(kind: RendererKind): Renderer {
    return kind === 'svg' ? new SvgRenderer(this.root) : new CanvasRenderer(this.root);
  }

  private measure(sync = false): void {
    if (this.destroyed) return;
    const w = Math.max(1, Math.floor(this.root.clientWidth));
    const h = Math.max(1, Math.floor(this.root.clientHeight));
    if (sync && w === this.size.width && h === this.size.height) return;
    this.size = { width: w, height: h };
    this.renderer.resize(w, h);
    if (!sync) return this.invalidate(true);
    // Resizing clears a canvas. Redraw in the same frame so the chart never flashes blank.
    this.baseDirty = true;
    this.overlayDirty = true;
    this.cancelFrame?.();
    this.cancelFrame = null;
    this.draw();
  }

  private invalidate(base = false): void {
    if (this.destroyed) return;
    if (base) this.baseDirty = true;
    this.overlayDirty = true;
    if (!this.cancelFrame) {
      this.cancelFrame = this.d.frame(() => {
        this.cancelFrame = null;
        this.draw();
      });
    }
  }

  private reload(): void {
    const seq = ++this.loadSeq;
    this.abort?.abort();
    this.abort = new AbortController();
    this.release?.();
    const { symbol, timeframe } = this.state;
    this.release = this.hub.acquire(symbol, timeframe);
    this.series = null;
    this.state.candles = [];
    this.state.anomalies = [];
    this.state.activeAnomaly = null;
    this.state.highlight = null;
    this.state.selection = null;
    this.state.compare = null;
    this.state.message = `Loading ${symbol} ${timeframe}…`;
    this.candleAnoms = [];
    this.tickAnoms.clear();
    this.flagged = [];
    this.dismissed.clear();
    this.pinnedT = null;
    this.jumpT = null;
    this.guard = newTickGuard();
    this.needFullDetect = true;
    this.loading = true;
    this.emit('status', { loading: true, error: null });
    this.invalidate(true);
    this.hub
      .load(symbol, timeframe, { signal: this.abort.signal })
      .then((series) => {
        if (seq !== this.loadSeq || this.destroyed) return;
        this.series = series;
        this.loading = false;
        this.state.message = null;
        this.state.candles = series.candles;
        this.vp = clampViewport(defaultViewport(), series.candles.length - 1, this.plotW);
        this.dataDirty = true;
        this.emit('status', { loading: false, error: null });
        if (this.compare) this.loadCompare(this.compare.symbol);
        if (this.pendingRange) {
          const r = this.pendingRange;
          this.pendingRange = null;
          this.recompute();
          this.setRange(r);
        }
        this.invalidate(true);
      })
      .catch((e: Error) => {
        if (seq !== this.loadSeq || this.destroyed || e?.name === 'AbortError') return;
        this.loading = false;
        this.state.message = e?.message || 'Could not load history';
        this.emit('status', { loading: false, error: this.state.message });
        this.invalidate(true);
      });
  }

  private switchForRange(range: RangeKey, tf: Timeframe): void {
    this.pendingRange = range;
    this.setTimeframe(tf);
  }

  private loadCompare(symbol: string): void {
    this.compare?.release();
    const tf = this.state.timeframe;
    const entry = { symbol, series: null as Series | null, release: this.hub.acquire(symbol, tf) };
    this.compare = entry;
    this.hub
      .load(symbol, tf, { signal: this.abort?.signal })
      .then((s) => {
        if (this.compare !== entry || this.destroyed) return;
        entry.series = s;
        this.dataDirty = true;
        this.invalidate(true);
      })
      .catch(() => {
        if (this.compare === entry) this.setCompare(null);
      });
  }

  private onHub(e: HubEvent): void {
    if (this.destroyed) return;
    if (e.type === 'reset') {
      if (this.state.symbol) this.reload();
      return;
    }
    if (e.type === 'candles') {
      if (e.symbol === this.state.symbol && e.tf === this.state.timeframe && this.series) {
        if (e.reason !== 'tick') this.needFullDetect = true;
        if (e.appended > 0 && e.reason !== 'older') this.vp = onAppend(this.vp, e.appended);
        this.dataDirty = true;
        this.invalidate();
      } else if (this.compare && e.symbol === this.compare.symbol && e.tf === this.state.timeframe) {
        this.dataDirty = true;
        this.invalidate();
      }
      return;
    }
    if (e.type === 'tick' && e.tick.symbol === this.state.symbol && this.series) this.onTick(e.tick, e.late);
  }

  private onTick(tick: Tick, late: boolean): void {
    if (!late) {
      const alert = guardTick(this.guard, tick);
      if (alert) this.onGuard(alert);
      // price alerts: one-shot, fire when the price crosses the level
      if (this.alerts.length) {
        const hit = this.alerts.filter((a) => (a.side === 'above' ? tick.price >= a.price : tick.price <= a.price));
        if (hit.length) {
          this.alerts = this.alerts.filter((a) => !hit.includes(a));
          this.syncAlerts();
          for (const a of hit) this.emit('alert', { alert: a, price: tick.price });
        }
      }
    }
  }

  /** Tick-level guard verdicts become anomalies on the candle that holds the tick. */
  private onGuard(a: TickAlert): void {
    const cs = this.state.candles;
    const i = indexOfTime(cs, a.ts);
    if (i < 0) return;
    const t = cs[i].t;
    const pct = Math.abs(a.pct).toFixed(1);
    const dir: 1 | -1 = a.pct >= 0 ? 1 : -1;
    const mk = (kind: Anomaly['kind'], title: string, reason: string): Anomaly => ({ t, kind, title, reason, dir, pct: a.pct, zr: 0, zrange: 0, volRatio: 0, source: 'tick' });
    if (a.kind === 'jump') {
      this.jumpT = t; // under review: keep it out of auto-scale until the next ticks decide
    } else if (a.kind === 'suspect-print') {
      this.jumpT = null;
      this.tickAnoms.set(t, mk('suspect', 'Suspect print', `${dir < 0 ? 'low' : 'high'} ${pct}% ${dir < 0 ? 'under' : 'over'} neighbours, reverted next tick`));
    } else if (a.kind === 'sustained') {
      this.jumpT = null;
      this.tickAnoms.set(t, mk('feed-error', 'Sustained deviation', `price jumped ${a.pct >= 0 ? '+' : '-'}${pct}% in one tick and is holding, unconfirmed`));
    } else if (a.kind === 'feed-error') {
      this.tickAnoms.set(t, mk('feed-error', 'Wrong price shown', `${a.pct >= 0 ? '+' : '-'}${pct}% for ${a.ticks} ticks, then snapped back. Reconciled with REST`));
      // The ticks in these candles cannot be trusted: let REST replace them, forming candle included.
      void this.hub.reconcile(this.state.symbol, { trustForming: true, from: t }).catch(() => {});
    } else if (a.kind === 'accepted') {
      this.tickAnoms.set(t, mk('confirmed', 'Level shift', `${a.pct >= 0 ? '+' : '-'}${pct}% held for ${a.ticks} ticks, looks real`));
    }
    this.dataDirty = true;
    this.invalidate();
  }

  /** Everything derived from candles: indicators, detector output, flags. */
  private recompute(): void {
    const s = this.state;
    const cs = this.series ? this.series.candles : s.candles;
    s.candles = cs;
    const n = cs.length;
    if (!n) return;
    const last = cs[n - 1];
    s.decimals = decimalsFor(last.c, s.symbol.includes('/'));
    let hasVol = false;
    for (let i = n - 1; i >= Math.max(0, n - 300) && !hasVol; i--) hasVol = cs[i].v > 0;
    s.hasVolume = hasVol; // no dayVolume and no REST volume: the volume pane is hidden
    s.sma = this.smaPeriod ? { period: this.smaPeriod, values: sma(cs, this.smaPeriod) } : null;
    s.rsi = this.rsiPeriod ? { period: this.rsiPeriod, values: rsi(cs, this.rsiPeriod) } : null;

    const cmp = this.compare?.series?.candles;
    if (this.compare && cmp && cmp.length) {
      const values = new Float64Array(n).fill(NaN);
      let j = 0;
      for (let i = 0; i < n; i++) {
        while (j + 1 < cmp.length && cmp[j + 1].t <= cs[i].t) j++;
        if (cmp[j].t <= cs[i].t) values[i] = cmp[j].c;
      }
      s.compare = { symbol: this.compare.symbol, values };
    } else s.compare = null;

    // Detector: a full pass after loads and merges, otherwise only the live tail
    // (a candle's label can still change until three candles have followed it).
    if (this.needFullDetect) {
      this.candleAnoms = detectAnomalies(cs, this.detector, hasVol);
      this.needFullDetect = false;
    } else {
      const from = Math.max(0, n - 8);
      const cut = cs[from].t;
      this.candleAnoms = this.candleAnoms.filter((a) => a.t < cut).concat(detectAnomalies(cs, this.detector, hasVol, from));
    }
    const list: Anomaly[] = [];
    for (const a of this.candleAnoms) if (!this.tickAnoms.has(a.t)) list.push(a);
    for (const a of this.tickAnoms.values()) list.push(a);
    list.sort((a, b) => a.t - b.t);
    s.anomalies = list;

    for (const c of this.flagged) c.flags &= ~(FLAG_ANOMALY | FLAG_SUSPECT);
    this.flagged = [];
    const flag = (t: Ms, bits: number) => {
      const i = indexOfTime(cs, t);
      if (i >= 0 && cs[i].t === t) {
        cs[i].flags |= bits;
        this.flagged.push(cs[i]);
      }
    };
    for (const a of list) flag(a.t, a.kind === 'suspect' ? FLAG_ANOMALY | FLAG_SUSPECT : FLAG_ANOMALY);
    if (this.jumpT !== null) flag(this.jumpT, FLAG_SUSPECT);

    this.emit('data', { symbol: s.symbol, timeframe: s.timeframe, candles: cs });
  }

  private pickActive(f: Frame): Anomaly | null {
    const s = this.state;
    const cs = s.candles;
    if (this.pinnedT !== null) {
      const a = s.anomalies.find((q) => q.t === this.pinnedT);
      if (a) return a;
      this.pinnedT = null;
    }
    // Otherwise: the most recent notable anomaly on screen that has not been dismissed.
    for (let k = s.anomalies.length - 1; k >= 0; k--) {
      const a = s.anomalies[k];
      if (a.kind === 'faded') continue;
      const i = indexOfTime(cs, a.t);
      if (i > f.to) continue;
      if (i < f.from) break;
      const x = f.x(i);
      if (x < 40 || x > f.layout.plotW - 6) continue;
      if (this.dismissed.has(a.t + ':' + a.kind)) continue;
      return a;
    }
    return null;
  }

  private draw(): void {
    if (this.destroyed) return;
    const t0 = performance.now();
    const s = this.state;
    if (this.series) s.candles = this.series.candles;
    if (this.dataDirty) {
      this.dataDirty = false;
      this.recompute();
      this.baseDirty = true;
    }
    if (this.baseDirty) {
      this.baseDirty = false;
      const last = s.candles.length - 1;
      let f = computeFrame(s, this.vp, this.size);
      if (f.layout.plotW !== this.plotW) {
        this.plotW = f.layout.plotW;
        this.vp = clampViewport(this.vp, last, this.plotW);
        f = computeFrame(s, this.vp, this.size);
      }
      s.activeAnomaly = this.pickActive(f);
      const base = buildBase(f, lightTheme);
      const t1 = performance.now();
      this.renderer.drawBase(base.prims);
      this.frame = f;
      this.baseHot = base.hot;
      this.perf.buildMs = t1 - t0;
      this.perf.drawMs = performance.now() - t1;
      this.overlayDirty = true;

      const lastVisible = isLastVisible(this.vp);
      this.jumpBtn.style.display = lastVisible || !s.candles.length ? 'none' : 'block';
      this.jumpBtn.style.right = f.layout.axisW + 12 + 'px';
      this.jumpBtn.style.bottom = f.layout.height - f.layout.main.h + 12 + 'px';
      this.emit('viewport', { from: f.from, to: f.to, lastVisible, barSpacing: this.vp.barSpacing });
      const sig = s.anomalies.length + ':' + (s.anomalies.length ? s.anomalies[s.anomalies.length - 1].t + s.anomalies[s.anomalies.length - 1].kind : '') + ':' + (s.activeAnomaly ? s.activeAnomaly.t + s.activeAnomaly.kind + s.activeAnomaly.reason : '');
      if (sig !== this.anomalySig) {
        this.anomalySig = sig;
        this.emit('anomaly', { list: s.anomalies, active: s.activeAnomaly });
      }
      // Older history: within 50 candles of the left edge, fetch older bars.
      // Indices count from the right, so the view does not jump when they arrive.
      if (this.series && f.from < 50 && this.series.hasMore && !this.series.loadingOlder && s.candles.length < 60_000) {
        void this.hub.loadOlder(s.symbol, s.timeframe);
      }
    }
    if (this.overlayDirty && this.frame) {
      this.overlayDirty = false;
      const o = buildOverlay(this.frame, lightTheme);
      this.renderer.drawOverlay(o.prims);
      this.overlayHot = o.hot;
    }
    const ms = performance.now() - t0;
    this.perf.frameMs = this.perf.frameMs ? this.perf.frameMs * 0.8 + ms * 0.2 : ms;
  }

  // ---------- input ----------

  private onHover(x: number, y: number): void {
    const f = this.frame;
    this.state.crosshair = { x, y };
    this.invalidate();
    if (!f || !this.state.candles.length) return;
    const hot = hitHot(this.overlayHot, x, y) ?? hitHot(this.baseHot, x, y);
    this.root.style.cursor = hot ? 'pointer' : this.tool === 'trendline' ? 'copy' : 'crosshair';
    const hit = hitTest(f, x, y);
    if (hit.pane && hit.pane !== 'axis' && hit.pane !== 'time') this.emit('crosshair', { index: hit.index, candle: this.state.candles[hit.index], price: hit.price });
    else this.emit('crosshair', null);
  }

  private onLeave(): void {
    this.state.crosshair = null;
    this.emit('crosshair', null);
    this.invalidate();
  }

  private pointAt(x: number, y: number): { t: Ms; p: number } | null {
    const f = this.frame;
    const cs = this.state.candles;
    if (!f || !cs.length) return null;
    const hit = hitTest(f, x, Math.min(Math.max(y, f.layout.main.y), f.layout.main.y + f.layout.main.h - 1));
    const sc = f.price;
    const yy = Math.min(Math.max(y, f.layout.main.y), f.layout.main.y + f.layout.main.h);
    const frac = (yy - sc.top) / sc.height;
    const p = sc.mode === 'log' ? Math.exp(Math.log(sc.max) - frac * (Math.log(sc.max) - Math.log(sc.min))) : sc.max - frac * (sc.max - sc.min);
    return { t: cs[hit.index].t, p };
  }

  private onDragStart(x: number, y: number, m: Mods): void {
    const f = this.frame;
    if (!f || !this.state.candles.length) {
      this.dragMode = null;
      return;
    }
    if (hitHot(this.overlayHot, x, y)) {
      this.dragMode = null; // a click on the callout is not a pan
      return;
    }
    if (this.tool === 'trendline' && x < f.layout.plotW && y < f.layout.main.y + f.layout.main.h) {
      const pt = this.pointAt(x, y);
      if (pt) {
        this.dragMode = 'draw';
        this.state.draft = { t1: pt.t, p1: pt.p, t2: pt.t, p2: pt.p };
      }
    } else if (m.shift && x < f.layout.plotW) {
      this.dragMode = 'select';
      this.state.selection = { x1: x, x2: x };
    } else {
      this.dragMode = 'pan';
      this.root.style.cursor = 'grabbing';
    }
  }

  private onDrag(x: number, y: number, dx: number): void {
    if (this.dragMode === 'pan') this.pan(dx);
    else if (this.dragMode === 'draw' && this.state.draft) {
      const pt = this.pointAt(x, y);
      if (pt) {
        this.state.draft = { ...this.state.draft, t2: pt.t, p2: pt.p };
        this.invalidate();
      }
    } else if (this.dragMode === 'select' && this.state.selection) {
      this.state.selection = { x1: this.state.selection.x1, x2: Math.min(x, this.plotW) };
      this.invalidate();
    }
  }

  private onDragEnd(_x: number): void {
    const mode = this.dragMode;
    this.dragMode = null;
    this.root.style.cursor = this.tool === 'trendline' ? 'copy' : 'crosshair';
    const f = this.frame;
    if (mode === 'draw' && this.state.draft) {
      const d = this.state.draft;
      this.state.draft = null;
      if (d.t1 !== d.t2 || d.p1 !== d.p2) this.run(this.addDrawingCommand(d));
      this.invalidate(true);
    } else if (mode === 'select' && this.state.selection && f) {
      const sel = this.state.selection;
      const a = hitTest(f, Math.min(sel.x1, sel.x2), 1).index;
      const b = hitTest(f, Math.max(sel.x1, sel.x2), 1).index;
      this.state.selection = null;
      this.invalidate();
      if (b - a >= 4) this.emit('selection', { from: a, to: b });
    }
  }

  private onClick(x: number, y: number, m: Mods): void {
    const f = this.frame;
    if (!f) return;
    const hot = hitHot(this.overlayHot, x, y) ?? hitHot(this.baseHot, x, y);
    if (hot === 'callout-close') return this.dismissAnomaly();
    if (hot === 'callout') {
      if (this.state.activeAnomaly) this.emit('anomalyClick', this.state.activeAnomaly);
      return;
    }
    if (hot && hot.startsWith('anom:')) {
      const t = +hot.slice(5);
      this.pinnedT = t;
      for (const key of Array.from(this.dismissed)) if (key.startsWith(t + ':')) this.dismissed.delete(key);
      this.invalidate(true);
      return;
    }
    if (m.alt) {
      const hit = hitTest(f, x, y);
      if (hit.price !== null) this.addAlert(hit.price); // Alt + click: price alert at this level
      return;
    }
    if (this.state.highlight) {
      this.state.highlight = null;
      this.invalidate(true);
    }
  }

  private onKey(cmd: KeyCommand): void {
    const step = this.plotW * 0.12;
    if (cmd === 'left') this.pan(step);
    else if (cmd === 'right') this.pan(-step);
    else if (cmd === 'in') this.zoomAt(this.plotW / 2, 1.25);
    else if (cmd === 'out') this.zoomAt(this.plotW / 2, 0.8);
    else if (cmd === 'home') this.jumpToNow();
    else if (cmd === 'undo') this.undo();
    else if (cmd === 'redo') this.redo();
    else if (cmd === 'escape') {
      this.state.highlight = null;
      this.state.selection = null;
      this.state.draft = null;
      this.pinnedT = null;
      this.invalidate(true);
    }
  }

  // ---------- drawings (command stack) and alerts ----------

  private addDrawingCommand(d: Drawing): Command {
    return {
      apply: () => {
        this.state.drawings = this.state.drawings.concat([d]);
      },
      revert: () => {
        this.state.drawings = this.state.drawings.filter((q) => q !== d);
      },
    };
  }

  private run(cmd: Command): void {
    cmd.apply();
    this.undoStack.push(cmd);
    this.redoStack = [];
    this.emitDrawings();
  }

  private emitDrawings(): void {
    this.emit('drawings', { count: this.state.drawings.length, canUndo: this.undoStack.length > 0, canRedo: this.redoStack.length > 0 });
  }

  private syncAlerts(notify = true): void {
    this.state.alerts = this.alerts.map((a) => ({ id: a.id, price: a.price }));
    if (notify) this.emit('alerts', this.alerts.slice());
    this.invalidate(true);
  }
}

export function createChart(container: HTMLElement, options: ChartOptions): Chart {
  return new ChartImpl(container, options);
}

export { TF_MS };
