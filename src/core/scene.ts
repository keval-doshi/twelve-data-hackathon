// buildScene: state + viewport + size + theme -> a plain list of drawing commands.
// Nothing here touches the DOM or Canvas, so any renderer (Canvas, SVG, Flutter) can replay it.
import {
  FLAG_SUSPECT,
  TF_MS,
  type Candle,
  type Hot,
  type Ms,
  type Prim,
  type Scene,
  type Size,
  type Timeframe,
} from './types';
import { visibleRange, xOfIndex, type Viewport } from './viewport';
import { autoRange, priceTicks, priceToY, yToPrice, type PriceScale, type ScaleMode } from './priceScale';
import { gapIndices, indexOfTime, timeTicks } from './timeScale';
import { computeLayout, inRect, type Layout } from './layout';
import { fmtFull, formatPct, formatPrice, formatVolume, textWidth } from './format';
import type { Anomaly, AnomalyKind } from './detector';

export interface Theme {
  bg: string;
  grid: string;
  axis: string;
  text: string;
  muted: string;
  up: string;
  down: string;
  upSolid: string;
  downSolid: string;
  upVol: string;
  downVol: string;
  accent: string;
  accentSoft: string;
  crosshair: string;
  pill: string;
  compare: string;
  drawing: string;
  alert: string;
}

export const lightTheme: Theme = {
  bg: '#ffffff',
  grid: '#eef0f4',
  axis: '#e2e5ea',
  text: '#0f172a',
  muted: '#64748b',
  up: 'rgba(34,197,94,0.85)',
  down: 'rgba(239,68,68,0.85)',
  upSolid: '#16a34a',
  downSolid: '#dc2626',
  upVol: 'rgba(34,197,94,0.42)',
  downVol: 'rgba(239,68,68,0.42)',
  accent: '#7c3aed',
  accentSoft: 'rgba(124,58,237,0.09)',
  crosshair: '#64748b',
  pill: '#1e293b',
  compare: '#f59e0b',
  drawing: '#2563eb',
  alert: '#d97706',
};

export interface Drawing {
  t1: Ms;
  p1: number;
  t2: Ms;
  p2: number;
}

export interface ChartState {
  symbol: string;
  timeframe: Timeframe;
  candles: Candle[];
  decimals: number;
  hasVolume: boolean;
  chartType: 'candles' | 'line';
  scaleMode: ScaleMode;
  sma: { period: number; values: ArrayLike<number> } | null;
  rsi: { period: number; values: ArrayLike<number> } | null;
  compare: { symbol: string; values: ArrayLike<number> } | null; // closes aligned to candles
  anomalies: Anomaly[];
  activeAnomaly: Anomaly | null;
  crosshair: { x: number; y: number } | null;
  highlight: { t1: Ms; t2: Ms; label: string } | null;
  selection: { x1: number; x2: number } | null;
  drawings: Drawing[];
  draft: Drawing | null;
  alerts: { id: string; price: number }[];
  message: string | null;
  markGaps?: boolean; // mark missing intervals on the time axis (markets that never close)
}

export interface Frame {
  state: ChartState;
  vp: Viewport;
  layout: Layout;
  last: number;
  from: number;
  to: number;
  price: PriceScale;
  volMax: number;
  cmpBase: number;
  bodyW: number;
  x: (i: number) => number;
}

const KIND_COLORS: Record<AnomalyKind, { fill: string; border: string; ink: string }> = {
  suspect: { fill: '#fff1ec', border: '#f97316', ink: '#7c2d12' },
  volume: { fill: '#fff1ec', border: '#f97316', ink: '#7c2d12' },
  confirmed: { fill: '#ecfdf5', border: '#16a34a', ink: '#14532d' },
  pending: { fill: '#fffbeb', border: '#f59e0b', ink: '#78350f' },
  faded: { fill: '#f8fafc', border: '#94a3b8', ink: '#334155' },
  'feed-error': { fill: '#fef2f2', border: '#dc2626', ink: '#7f1d1d' },
};

const ORIGIN_LABEL: Record<string, string> = {
  rest: 'REST (official)',
  ticks: 'built from live ticks',
  backfill: 'backfilled after a gap',
  revised: 'revised by REST',
};

/** Everything derived from state + viewport + size. Shared by scene building and hit-testing. */
export function computeFrame(s: ChartState, vp: Viewport, size: Size): Frame {
  const n = s.candles.length;
  const last = n - 1;
  const mode: ScaleMode = s.compare ? 'percent' : s.scaleMode;
  const sample = mode === 'percent' ? '+100.00%' : formatPrice((n ? s.candles[last].c : 0) * 1.2, s.decimals);
  const axisW = Math.max(62, Math.ceil(textWidth(sample, 12)) + 22);
  const layout = computeLayout(size, { volume: s.hasVolume, rsi: !!s.rsi, axisW });
  const pw = layout.plotW;
  const { from, to } = visibleRange(vp, last, pw);
  const x = (i: number) => xOfIndex(vp, i, last, pw);

  const base = to >= from && n ? s.candles[from].c : 1;
  let cmpBase = NaN;
  let extra: { min: number; max: number } | undefined;
  if (s.compare && to >= from) {
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = from; i <= to; i++) {
      const v = s.compare.values[i];
      if (!isFinite(v)) continue;
      if (isNaN(cmpBase)) cmpBase = v;
      const eq = (base * v) / cmpBase;
      if (eq < mn) mn = eq;
      if (eq > mx) mx = eq;
    }
    if (mn !== Infinity) extra = { min: mn, max: mx };
  }
  const range = to >= from ? autoRange(s.candles, from, to, mode, extra) : { min: 0, max: 1 };
  const price: PriceScale = { mode, min: range.min, max: range.max, top: layout.main.y, height: layout.main.h, base };

  let volMax = 0;
  for (let i = from; i <= to; i++) if (s.candles[i].v > volMax) volMax = s.candles[i].v;

  const bs = vp.barSpacing;
  let bodyW = 1;
  if (bs >= 3) {
    bodyW = Math.max(1, Math.floor(bs * 0.72));
    if (bodyW > 1 && bodyW % 2 === 0) bodyW -= 1;
  }
  return { state: s, vp, layout, last, from, to, price, volMax: volMax || 1, cmpBase, bodyW, x };
}

// ---------- base layer: grid, candles, volume, indicators, axes ----------

function seriesPrims(f: Frame, th: Theme, P: Prim[]): void {
  const s = f.state;
  const cs = s.candles;
  const ps = f.price;
  const bs = f.vp.barSpacing;
  const L = f.layout;

  if (s.chartType === 'line') {
    const pts: number[] = [];
    for (let i = f.from; i <= f.to; i++) pts.push(f.x(i), priceToY(ps, cs[i].c));
    if (pts.length >= 4) {
      const bottom = L.main.y + L.main.h;
      P.push({ k: 'path', pts: [pts[0], bottom, ...pts, pts[pts.length - 2], bottom], fill: 'rgba(37,99,235,0.07)', close: true });
      P.push({ k: 'path', pts, stroke: '#2563eb', width: 1.6 });
    }
    return;
  }

  if (bs < 1) {
    // Level of detail: merge all candles in a pixel column into one min-max line.
    const up: number[] = [];
    const dn: number[] = [];
    let col = NaN;
    let lo = 0;
    let hi = 0;
    let o = 0;
    let c = 0;
    const flush = () => {
      if (isNaN(col)) return;
      const y1 = priceToY(ps, hi);
      const y2 = priceToY(ps, lo);
      (c >= o ? up : dn).push(col, y1, col, Math.max(y2, y1 + 1));
    };
    for (let i = f.from; i <= f.to; i++) {
      const cd = cs[i];
      const sus = (cd.flags & FLAG_SUSPECT) !== 0;
      const h = sus ? Math.max(cd.o, cd.c) : cd.h;
      const l = sus ? Math.min(cd.o, cd.c) : cd.l;
      const x = Math.round(f.x(i));
      if (x !== col) {
        flush();
        col = x;
        lo = l;
        hi = h;
        o = cd.o;
      } else {
        if (l < lo) lo = l;
        if (h > hi) hi = h;
      }
      c = cd.c;
    }
    flush();
    if (up.length) P.push({ k: 'segs', d: up, stroke: th.up, width: 1 });
    if (dn.length) P.push({ k: 'segs', d: dn, stroke: th.down, width: 1 });
    return;
  }

  // Batching: every rising wick in one prim, every rising body in another, same for falling.
  const upW: number[] = [];
  const dnW: number[] = [];
  const susW: number[] = [];
  const upB: number[] = [];
  const dnB: number[] = [];
  const half = f.bodyW / 2;
  const bodies = bs >= 3; // under 3 px per candle, draw wicks only
  for (let i = f.from; i <= f.to; i++) {
    const cd = cs[i];
    const x = f.x(i);
    const up = cd.c >= cd.o;
    const yH = priceToY(ps, cd.h);
    const yL = priceToY(ps, cd.l);
    if (cd.flags & FLAG_SUSPECT) susW.push(x, yH, x, yL);
    else (up ? upW : dnW).push(x, yH, x, Math.max(yL, yH + 1));
    if (bodies) {
      const yO = priceToY(ps, cd.o);
      const yC = priceToY(ps, cd.c);
      (up ? upB : dnB).push(x - half, Math.min(yO, yC), f.bodyW, Math.max(1, Math.abs(yO - yC)));
    }
  }
  if (upW.length) P.push({ k: 'segs', d: upW, stroke: th.up, width: 1 });
  if (dnW.length) P.push({ k: 'segs', d: dnW, stroke: th.down, width: 1 });
  // Suspect wicks are drawn dashed and faded, and are left out of auto-scale.
  if (susW.length) P.push({ k: 'segs', d: susW, stroke: 'rgba(249,115,22,0.9)', width: 1.5, dash: [4, 3] });
  if (upB.length) P.push({ k: 'rects', d: upB, fill: th.up });
  if (dnB.length) P.push({ k: 'rects', d: dnB, fill: th.down });
}

function linePath(f: Frame, values: ArrayLike<number>, toY: (v: number) => number, stroke: string, width: number, P: Prim[]): void {
  let pts: number[] = [];
  const step = f.vp.barSpacing < 0.5 ? Math.ceil(0.5 / f.vp.barSpacing) : 1; // no need for sub-pixel points
  for (let i = f.from; i <= f.to; i += step) {
    const v = values[i];
    if (!isFinite(v)) {
      if (pts.length >= 4) P.push({ k: 'path', pts, stroke, width });
      pts = [];
      continue;
    }
    pts.push(f.x(i), toY(v));
  }
  if (pts.length >= 4) P.push({ k: 'path', pts, stroke, width });
}

export function buildBase(f: Frame, th: Theme = lightTheme): { prims: Prim[]; hot: Hot[] } {
  const s = f.state;
  const cs = s.candles;
  const L = f.layout;
  const ps = f.price;
  const pw = L.plotW;
  const bs = f.vp.barSpacing;
  const P: Prim[] = [];
  const hot: Hot[] = [];

  P.push({ k: 'rect', x: 0, y: 0, w: L.width, h: L.height, fill: th.bg });
  if (!cs.length || f.to < f.from) {
    P.push({ k: 'text', x: L.width / 2, y: L.height / 2, s: s.message ?? 'No data', color: th.muted, align: 'center', size: 13 });
    return { prims: P, hot };
  }

  // grid
  const pticks = priceTicks(ps, s.decimals);
  const tticks = timeTicks(cs, f.from, f.to, f.x);
  const grid: number[] = [];
  for (const t of pticks) if (t.y > L.main.y + 2 && t.y < L.main.y + L.main.h - 2) grid.push(0, t.y, pw, t.y);
  for (const t of tticks) if (t.x >= 0 && t.x <= pw) grid.push(t.x, 0, t.x, L.timeAxis.y);
  if (grid.length) P.push({ k: 'segs', d: grid, stroke: th.grid, width: 1 });

  // ----- main pane -----
  P.push({ k: 'clip', x: 0, y: L.main.y, w: pw, h: L.main.h });
  if (s.highlight) {
    const i1 = indexOfTime(cs, s.highlight.t1);
    const i2 = indexOfTime(cs, s.highlight.t2);
    if (i1 >= 0 && i2 >= i1) {
      const x1 = f.x(i1) - bs / 2;
      const x2 = f.x(i2) + bs / 2;
      P.push({ k: 'rect', x: x1, y: L.main.y, w: x2 - x1, h: L.main.h, fill: 'rgba(124,58,237,0.10)' });
      P.push({ k: 'segs', d: [x1, L.main.y, x1, L.main.y + L.main.h, x2, L.main.y, x2, L.main.y + L.main.h], stroke: 'rgba(124,58,237,0.5)', width: 1, dash: [4, 3] });
      P.push({ k: 'text', x: (x1 + x2) / 2, y: L.main.y + L.main.h - 12, s: s.highlight.label, color: th.accent, align: 'center', size: 11, weight: 600 });
    }
  }
  seriesPrims(f, th, P);
  if (s.sma) linePath(f, s.sma.values, (v) => priceToY(ps, v), th.accent, 1.5, P);
  if (s.compare && isFinite(f.cmpBase)) {
    const k = ps.base / f.cmpBase;
    linePath(f, s.compare.values, (v) => priceToY(ps, v * k), th.compare, 1.6, P);
  }
  const drawLine = (d: Drawing, stroke: string, dash?: number[]) => {
    const i1 = indexOfTime(cs, d.t1);
    const i2 = indexOfTime(cs, d.t2);
    if (i1 < 0 || i2 < 0) return;
    const x1 = f.x(i1);
    const y1 = priceToY(ps, d.p1);
    const x2 = f.x(i2);
    const y2 = priceToY(ps, d.p2);
    P.push({ k: 'line', x1, y1, x2, y2, stroke, width: 1.6, dash });
    P.push({ k: 'circle', x: x1, y: y1, r: 3, fill: '#fff', stroke });
    P.push({ k: 'circle', x: x2, y: y2, r: 3, fill: '#fff', stroke });
  };
  for (const d of s.drawings) drawLine(d, th.drawing);
  for (const a of s.alerts) {
    const y = priceToY(ps, a.price);
    P.push({ k: 'line', x1: 0, y1: y, x2: pw, y2: y, stroke: th.alert, width: 1, dash: [6, 4] });
  }
  // anomaly markers above the flagged candles
  if (bs >= 3) {
    for (const a of s.anomalies) {
      if (a.kind === 'faded' && bs < 7) continue;
      const i = indexOfTime(cs, a.t);
      if (i < f.from || i > f.to || cs[i].t !== a.t) continue;
      const x = f.x(i);
      const sus = (cs[i].flags & FLAG_SUSPECT) !== 0;
      const y = Math.max(L.main.y + 8, priceToY(ps, sus ? Math.max(cs[i].o, cs[i].c) : cs[i].h) - 9);
      const col = KIND_COLORS[a.kind].border;
      P.push({ k: 'path', pts: [x - 4, y - 3, x + 4, y - 3, x, y + 4], fill: col, close: true });
      hot.push({ id: 'anom:' + a.t, x: x - 8, y: y - 8, w: 16, h: 16 });
    }
  }
  P.push({ k: 'unclip' });

  // ----- volume pane -----
  if (L.volume) {
    const V = L.volume;
    const bottom = V.y + V.h;
    const usable = V.h - 6;
    const up: number[] = [];
    const dn: number[] = [];
    const w = bs >= 3 ? f.bodyW : Math.max(1, bs * 0.8);
    const activeT = s.activeAnomaly ? s.activeAnomaly.t : NaN;
    if (bs < 1) {
      let col = NaN;
      let mx = 0;
      let rising = true;
      const flush = () => {
        if (isNaN(col)) return;
        const h = Math.max(1, (mx / f.volMax) * usable);
        (rising ? up : dn).push(col, bottom - h, 1, h);
      };
      for (let i = f.from; i <= f.to; i++) {
        const x = Math.round(f.x(i));
        if (x !== col) {
          flush();
          col = x;
          mx = 0;
        }
        if (cs[i].v > mx) mx = cs[i].v;
        rising = cs[i].c >= cs[i].o;
      }
      flush();
    } else {
      for (let i = f.from; i <= f.to; i++) {
        const cd = cs[i];
        if (!(cd.v > 0)) continue;
        const h = Math.max(1, (cd.v / f.volMax) * usable);
        const x = f.x(i) - w / 2;
        (cd.c >= cd.o ? up : dn).push(x, bottom - h, w, h);
        if (cd.t === activeT) {
          P.push({ k: 'rect', x: x - 2.5, y: bottom - h - 3, w: w + 5, h: h + 3, fill: 'rgba(239,68,68,0.14)', stroke: '#ef4444', r: 2 });
        }
      }
    }
    if (up.length) P.push({ k: 'rects', d: up, fill: th.upVol });
    if (dn.length) P.push({ k: 'rects', d: dn, fill: th.downVol });
    P.push({ k: 'line', x1: 0, y1: V.y, x2: pw, y2: V.y, stroke: th.grid, width: 1 });
  }

  // ----- RSI pane -----
  if (L.rsi && s.rsi) {
    const R = L.rsi;
    const y = (v: number) => R.y + 6 + ((100 - v) / 100) * (R.h - 12);
    P.push({ k: 'line', x1: 0, y1: R.y, x2: L.width, y2: R.y, stroke: th.axis, width: 1 });
    P.push({ k: 'rect', x: 0, y: y(70), w: pw, h: y(30) - y(70), fill: th.accentSoft });
    P.push({ k: 'segs', d: [0, y(70), pw, y(70), 0, y(30), pw, y(30)], stroke: 'rgba(124,58,237,0.45)', width: 1, dash: [4, 4] });
    P.push({ k: 'clip', x: 0, y: R.y, w: pw, h: R.h });
    linePath(f, s.rsi.values, y, th.accent, 1.4, P);
    P.push({ k: 'unclip' });
    const lastV = s.rsi.values[Math.min(f.to, f.last)];
    P.push({ k: 'circle', x: 14, y: R.y + 13, r: 4, fill: th.accent });
    P.push({ k: 'text', x: 24, y: R.y + 13, s: `RSI (${s.rsi.period})`, color: th.text, align: 'left', size: 11.5, weight: 500 });
    if (isFinite(lastV)) {
      P.push({ k: 'text', x: 24 + textWidth(`RSI (${s.rsi.period})`, 11.5) + 8, y: R.y + 13, s: lastV.toFixed(2), color: th.accent, align: 'left', size: 11.5, weight: 600 });
    }
  }

  // ----- axes -----
  P.push({ k: 'rect', x: pw, y: 0, w: L.axisW, h: L.timeAxis.y, fill: th.bg });
  P.push({ k: 'rect', x: 0, y: L.timeAxis.y, w: L.width, h: L.timeAxis.h, fill: th.bg });
  P.push({ k: 'segs', d: [pw, 0, pw, L.timeAxis.y, 0, L.timeAxis.y, L.width, L.timeAxis.y], stroke: th.axis, width: 1 });
  for (const t of pticks) {
    if (t.y < L.main.y + 8 || t.y > L.main.y + L.main.h - 8) continue;
    P.push({ k: 'text', x: pw + 9, y: t.y, s: t.label, color: th.muted, align: 'left', size: 12 });
  }
  if (L.volume) {
    P.push({ k: 'text', x: pw + 9, y: L.volume.y + 10, s: formatVolume(f.volMax), color: th.muted, align: 'left', size: 10.5 });
  }
  if (L.rsi && s.rsi) {
    const R = L.rsi;
    const y = (v: number) => R.y + 6 + ((100 - v) / 100) * (R.h - 12);
    P.push({ k: 'text', x: pw + 9, y: y(70), s: '70', color: th.muted, align: 'left', size: 12 });
    P.push({ k: 'text', x: pw + 9, y: y(30), s: '30', color: th.muted, align: 'left', size: 12 });
  }
  for (const a of s.alerts) {
    const y = priceToY(ps, a.price);
    if (y < L.main.y + 8 || y > L.main.y + L.main.h - 8) continue;
    P.push({ k: 'rect', x: pw + 1, y: y - 9, w: L.axisW - 2, h: 18, fill: '#fef3c7', stroke: th.alert, r: 4 });
    P.push({ k: 'text', x: pw + 9, y, s: formatPrice(a.price, s.decimals), color: '#92400e', align: 'left', size: 11.5, weight: 600 });
  }
  for (const t of tticks) {
    if (t.x < 16 || t.x > pw - 10) continue;
    P.push({ k: 'text', x: t.x, y: L.timeAxis.y + 16, s: t.label, color: t.major ? th.text : th.muted, align: 'center', size: 12, weight: t.major ? 600 : 400 });
  }

  // Candle provenance: small markers under the time axis line for candles that are not plain REST.
  if (bs >= 2) {
    const marks: Record<string, number[]> = { ticks: [], backfill: [], revised: [] };
    const w = Math.max(2, Math.min(bs - 1, 9));
    for (let i = f.from; i <= f.to; i++) {
      const o = cs[i].origin;
      if (o === 'rest') continue;
      const x = f.x(i);
      if (x < 0 || x > pw) continue;
      marks[o].push(x - w / 2, L.timeAxis.y + 1, w, 3);
    }
    if (marks.ticks.length) P.push({ k: 'rects', d: marks.ticks, fill: '#86efac' });
    if (marks.backfill.length) P.push({ k: 'rects', d: marks.backfill, fill: '#3b82f6' });
    if (marks.revised.length) P.push({ k: 'rects', d: marks.revised, fill: '#f97316' });
  }
  // Missing intervals: index spacing is kept (no invented candles); a break mark on the time axis and a
  // faint dashed line show where time is missing.
  if (s.markGaps && bs >= 2) {
    const lines: number[] = [];
    const marks: number[] = [];
    for (const i of gapIndices(cs, f.from, f.to, TF_MS[s.timeframe])) {
      const x = f.x(i) - bs / 2;
      if (x < 2 || x > pw - 2) continue;
      lines.push(x, L.main.y, x, L.timeAxis.y);
      marks.push(x - 3, L.timeAxis.y + 5, x - 1, L.timeAxis.y - 3, x + 1, L.timeAxis.y + 5, x + 3, L.timeAxis.y - 3);
    }
    if (lines.length) P.push({ k: 'segs', d: lines, stroke: 'rgba(100,116,139,0.35)', width: 1, dash: [2, 4] });
    if (marks.length) P.push({ k: 'segs', d: marks, stroke: '#64748b', width: 1.5 });
  }
  return { prims: P, hot };
}

// ---------- overlay layer: crosshair, pills, tooltip, callout ----------

function pill(P: Prim[], x: number, y: number, w: number, label: string, fill: string, align: 'left' | 'center' = 'left'): void {
  P.push({ k: 'rect', x, y: y - 10, w, h: 20, fill, r: 4 });
  P.push({ k: 'text', x: align === 'left' ? x + 8 : x + w / 2, y, s: label, color: '#ffffff', align, size: 12, weight: 600 });
}

export function axisLabel(f: Frame, price: number): string {
  const ps = f.price;
  if (ps.mode === 'percent' && ps.base > 0) return formatPct((price / ps.base - 1) * 100);
  return formatPrice(price, f.state.decimals);
}

export function buildOverlay(f: Frame, th: Theme = lightTheme): { prims: Prim[]; hot: Hot[] } {
  const s = f.state;
  const cs = s.candles;
  const L = f.layout;
  const ps = f.price;
  const pw = L.plotW;
  const bs = f.vp.barSpacing;
  const P: Prim[] = [];
  const hot: Hot[] = [];
  if (!cs.length || f.to < f.from) return { prims: P, hot };
  const mainBottom = L.main.y + L.main.h;

  if (s.message) {
    const w = textWidth(s.message, 12) + 24;
    P.push({ k: 'rect', x: pw / 2 - w / 2, y: mainBottom - 40, w, h: 26, fill: 'rgba(30,41,59,0.9)', r: 6 });
    P.push({ k: 'text', x: pw / 2, y: mainBottom - 27, s: s.message, color: '#fff', align: 'center', size: 12 });
  }

  if (s.selection) {
    const x1 = Math.min(s.selection.x1, s.selection.x2);
    const x2 = Math.max(s.selection.x1, s.selection.x2);
    P.push({ k: 'rect', x: x1, y: L.main.y, w: x2 - x1, h: L.main.h, fill: 'rgba(37,99,235,0.10)', stroke: 'rgba(37,99,235,0.5)' });
    P.push({ k: 'text', x: (x1 + x2) / 2, y: L.main.y + 14, s: 'Find where this happened before', color: '#1d4ed8', align: 'center', size: 11, weight: 600 });
  }

  if (s.draft) {
    const i1 = indexOfTime(cs, s.draft.t1);
    const i2 = indexOfTime(cs, s.draft.t2);
    if (i1 >= 0 && i2 >= 0) {
      P.push({ k: 'line', x1: f.x(i1), y1: priceToY(ps, s.draft.p1), x2: f.x(i2), y2: priceToY(ps, s.draft.p2), stroke: th.drawing, width: 1.6, dash: [5, 4] });
    }
  }

  // last price line + pill
  const lastC = cs[f.last];
  const upLast = lastC.c >= lastC.o;
  const yLast = priceToY(ps, lastC.c);
  if (yLast > L.main.y && yLast < mainBottom) {
    P.push({ k: 'line', x1: 0, y1: yLast, x2: pw, y2: yLast, stroke: upLast ? 'rgba(22,163,74,0.55)' : 'rgba(220,38,38,0.55)', width: 1, dash: [2, 3] });
  }
  const yPill = Math.min(mainBottom - 10, Math.max(L.main.y + 10, yLast));
  pill(P, pw + 1, yPill, L.axisW - 2, axisLabel(f, lastC.c), upLast ? th.upSolid : th.downSolid);

  // anomaly callout: card + red line to the flagged candle and its volume bar
  const a = s.activeAnomaly;
  if (a) {
    const i = indexOfTime(cs, a.t);
    if (i >= f.from && i <= f.to && cs[i].t === a.t) {
      const col = KIND_COLORS[a.kind];
      const x = f.x(i);
      const cd = cs[i];
      const title = a.title;
      const reason = a.reason.length > 62 ? a.reason.slice(0, 60) + '…' : a.reason;
      const w = Math.min(Math.max(textWidth(title, 12.5) + 62, textWidth(reason, 11) + 26), Math.max(160, pw - 16));
      const h = 46;
      const cx = Math.min(Math.max(8, pw - w - 8), Math.max(8, x - w / 2));
      const cy = L.main.y + 38;
      const sus = (cd.flags & FLAG_SUSPECT) !== 0;
      const yHigh = priceToY(ps, sus ? Math.max(cd.o, cd.c) : cd.h);
      const yLow = Math.min(mainBottom - 2, priceToY(ps, sus ? Math.min(cd.o, cd.c) : cd.l));
      const ax = Math.min(cx + w - 14, Math.max(cx + 14, x));
      const red = '#ef4444';
      if (yHigh - 6 > cy + h + 4) {
        P.push({ k: 'path', pts: [ax, cy + h, x, yHigh - 7], stroke: red, width: 1.3 });
        P.push({ k: 'path', pts: [x - 4, yHigh - 12, x + 4, yHigh - 12, x, yHigh - 5], fill: red, close: true });
      }
      if (L.volume && cd.v > 0 && !sus) {
        const vTop = L.volume.y + L.volume.h - Math.max(1, (cd.v / f.volMax) * (L.volume.h - 6));
        if (vTop - 6 > yLow + 6) {
          P.push({ k: 'line', x1: x, y1: yLow + 4, x2: x, y2: vTop - 9, stroke: red, width: 1.3 });
          P.push({ k: 'path', pts: [x - 4, vTop - 11, x + 4, vTop - 11, x, vTop - 4], fill: red, close: true });
        }
      }
      P.push({ k: 'rect', x: cx, y: cy, w, h, fill: col.fill, stroke: col.border, r: 8 });
      P.push({ k: 'circle', x: cx + 17, y: cy + 15, r: 8, fill: col.border });
      P.push({ k: 'text', x: cx + 17, y: cy + 15.5, s: a.kind === 'confirmed' ? '✓' : '!', color: '#fff', align: 'center', size: 11, weight: 700 });
      P.push({ k: 'text', x: cx + 32, y: cy + 15.5, s: title, color: th.text, align: 'left', size: 12.5, weight: 600 });
      P.push({ k: 'text', x: cx + 13, y: cy + 33, s: reason, color: col.ink, align: 'left', size: 11 });
      P.push({ k: 'text', x: cx + w - 14, y: cy + 14, s: '×', color: th.muted, align: 'center', size: 15 });
      hot.push({ id: 'callout', x: cx, y: cy, w, h });
      hot.push({ id: 'callout-close', x: cx + w - 28, y: cy, w: 28, h: 28 });
    }
  }

  // crosshair
  const ch = s.crosshair;
  if (ch && ch.x >= 0 && ch.x <= pw && ch.y >= 0 && ch.y < L.timeAxis.y) {
    const hi = Math.round(f.last + f.vp.rightOffset - (pw - ch.x - bs / 2) / bs);
    const idx = Math.max(0, Math.min(f.last, hi));
    const x = f.x(idx); // x snaps to the candle centre, y follows the pointer
    const cd = cs[idx];
    P.push({ k: 'line', x1: x, y1: 0, x2: x, y2: L.timeAxis.y, stroke: th.crosshair, width: 1, dash: [4, 4] });
    P.push({ k: 'line', x1: 0, y1: ch.y, x2: pw, y2: ch.y, stroke: th.crosshair, width: 1, dash: [4, 4] });
    P.push({ k: 'segs', d: [x - 7, ch.y, x + 7, ch.y, x, ch.y - 7, x, ch.y + 7], stroke: th.text, width: 1.5 });

    let paneLine: string | null = null;
    let yLabel: string | null = null;
    if (inRect(L.main, ch.x, ch.y)) yLabel = axisLabel(f, yToPrice(ps, ch.y));
    else if (inRect(L.volume, ch.x, ch.y) && L.volume) {
      const V = L.volume;
      yLabel = formatVolume(Math.max(0, ((V.y + V.h - ch.y) / (V.h - 6)) * f.volMax));
    } else if (inRect(L.rsi, ch.x, ch.y) && L.rsi && s.rsi) {
      const R = L.rsi;
      yLabel = (100 - ((ch.y - R.y - 6) / (R.h - 12)) * 100).toFixed(1);
      const rv = s.rsi.values[idx];
      if (isFinite(rv)) paneLine = `RSI (${s.rsi.period}): ${rv.toFixed(2)}`;
    }
    if (yLabel) pill(P, pw + 1, ch.y, L.axisW - 2, yLabel, th.pill);

    const intraday = TF_MS[s.timeframe] < TF_MS['1D'];
    const tl = fmtFull(cd.t, intraday);
    const tw = textWidth(tl, 12) + 18;
    const tx = Math.min(Math.max(0, L.width - tw), Math.max(0, x - tw / 2));
    pill(P, tx, L.timeAxis.y + 15, tw, tl, th.pill, 'center');

    // OHLC + volume box, top-left
    const d = s.decimals;
    const lines: { s: string; color: string; weight?: number }[] = [
      { s: tl, color: th.muted },
      { s: `O: ${formatPrice(cd.o, d)}   H: ${formatPrice(cd.h, d)}`, color: th.text },
      { s: `L: ${formatPrice(cd.l, d)}   C: ${formatPrice(cd.c, d)}`, color: th.text },
    ];
    if (s.hasVolume) lines.push({ s: `Vol: ${formatVolume(cd.v)}`, color: th.text });
    if (s.sma && isFinite(s.sma.values[idx])) lines.push({ s: `SMA (${s.sma.period}): ${formatPrice(s.sma.values[idx], d)}`, color: th.accent });
    if (paneLine) lines.push({ s: paneLine, color: th.accent });
    if (cd.origin !== 'rest') {
      lines.push({ s: 'Source: ' + ORIGIN_LABEL[cd.origin], color: cd.origin === 'revised' ? '#c2410c' : cd.origin === 'backfill' ? '#1d4ed8' : th.upSolid });
    }
    const an = s.anomalies.find((q) => q.t === cd.t);
    if (an) lines.push({ s: `${an.title}: looks like ${an.kind === 'suspect' ? 'a bad print' : an.kind === 'confirmed' ? 'a real move' : an.kind.replace('-', ' ')}`, color: KIND_COLORS[an.kind].ink, weight: 600 });
    let bw = 0;
    for (const ln of lines) bw = Math.max(bw, textWidth(ln.s, 11.5));
    bw = Math.min(bw + 22, pw - 16);
    const bh = lines.length * 17 + 12;
    const bx = 10;
    const by = L.main.y + 36;
    P.push({ k: 'rect', x: bx, y: by, w: bw, h: bh, fill: '#ffffff', stroke: '#e2e8f0', r: 8 });
    lines.forEach((ln, k) => {
      P.push({ k: 'text', x: bx + 11, y: by + 15 + k * 17, s: ln.s, color: ln.color, align: 'left', size: 11.5, weight: ln.weight ?? (k === 0 ? 400 : 500) });
    });
  }
  return { prims: P, hot };
}

/** The public contract: state in, drawing commands out. */
export function buildScene(state: ChartState, viewport: Viewport, size: Size, theme: Theme = lightTheme): Scene {
  const f = computeFrame(state, viewport, size);
  const base = buildBase(f, theme);
  const overlay = buildOverlay(f, theme);
  return { base: base.prims, overlay: overlay.prims, hot: base.hot.concat(overlay.hot) };
}
