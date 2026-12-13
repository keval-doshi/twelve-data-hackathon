// Small scenes drawn with the same primitives: the right-panel sparkline and the analogs panel.
import type { Prim, Size } from './types';
import type { AnalogResult } from './similarity';

export const ANALOG_COLORS = ['#7c3aed', '#0ea5e9', '#f59e0b'];

export function buildSparkScene(values: number[], size: Size, up: boolean): Prim[] {
  const P: Prim[] = [];
  if (values.length < 2) return P;
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min || 1;
  const pts: number[] = [];
  const h = size.height - 6;
  values.forEach((v, i) => {
    pts.push((i / (values.length - 1)) * size.width, 3 + (1 - (v - min) / span) * h);
  });
  P.push({
    k: 'path',
    pts: [0, size.height, ...pts, size.width, size.height],
    fill: up ? 'rgba(34,197,94,0.14)' : 'rgba(239,68,68,0.12)',
    close: true,
  });
  P.push({ k: 'path', pts, stroke: up ? '#16a34a' : '#dc2626', width: 1.5 });
  return P;
}

/**
 * Query as a bold line, the matches overlaid and aligned at their end,
 * each match's following candles dashed. Everything is z-scored so only shape is compared.
 */
export function buildAnalogScene(r: AnalogResult, size: Size, focus: number | null = null): Prim[] {
  const P: Prim[] = [];
  const W = size.width;
  const H = size.height;
  const padL = 10;
  const padR = 10;
  const padT = 12;
  const padB = 24;
  const total = r.qLen + r.horizon;
  const x = (k: number) => padL + (k / Math.max(1, total - 1)) * (W - padL - padR);

  const norm = (win: number[], extra: number[]) => {
    let m = 0;
    for (const v of win) m += v;
    m /= win.length;
    let ss = 0;
    for (const v of win) ss += (v - m) * (v - m);
    const sd = Math.sqrt(ss / win.length) || 1;
    return { win: win.map((v) => (v - m) / sd), extra: extra.map((v) => (v - m) / sd) };
  };

  const q = norm(r.query, []);
  P.push({ k: 'rect', x: 0, y: 0, w: W, h: H, fill: '#ffffff' });
  P.push({ k: 'rect', x: x(r.qLen - 1), y: padT - 6, w: W - padR - x(r.qLen - 1) + 6, h: H - padT - padB + 12, fill: '#f8fafc' });
  P.push({ k: 'line', x1: x(r.qLen - 1), y1: padT - 6, x2: x(r.qLen - 1), y2: H - padB + 6, stroke: '#94a3b8', width: 1, dash: [4, 4] });
  P.push({ k: 'text', x: x(r.qLen - 1) - 6, y: H - 10, s: 'pattern', color: '#64748b', align: 'right', size: 11 });
  P.push({ k: 'text', x: x(r.qLen - 1) + 6, y: H - 10, s: `what followed (next ${r.horizon} candles)`, color: '#64748b', align: 'left', size: 11 });

  const normed = r.matches.map((m) => norm(m.shape, m.after));
  let min = Infinity;
  let max = -Infinity;
  const scan = (a: number[]) => {
    for (const v of a) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
  };
  scan(q.win);
  for (const nm of normed) {
    scan(nm.win);
    scan(nm.extra);
  }
  if (!isFinite(min)) return P;
  const span = max - min || 1;
  const y = (v: number) => padT + (1 - (v - min) / span) * (H - padT - padB);

  normed.forEach((nm, i) => {
    const col = ANALOG_COLORS[i % ANALOG_COLORS.length];
    const dim = focus !== null && focus !== i;
    const stroke = dim ? col + '55' : col;
    const pts: number[] = [];
    nm.win.forEach((v, k) => pts.push(x(k), y(v)));
    if (pts.length >= 4) P.push({ k: 'path', pts, stroke, width: dim ? 1 : 1.5 });
    if (nm.extra.length && nm.win.length) {
      const fut: number[] = [x(r.qLen - 1), y(nm.win[nm.win.length - 1])];
      nm.extra.forEach((v, k) => fut.push(x(r.qLen + k), y(v)));
      P.push({ k: 'path', pts: fut, stroke, width: dim ? 1 : 1.8, dash: [5, 4] });
      P.push({ k: 'circle', x: fut[fut.length - 2], y: fut[fut.length - 1], r: 3, fill: stroke });
    }
  });
  const qp: number[] = [];
  q.win.forEach((v, k) => qp.push(x(k), y(v)));
  P.push({ k: 'path', pts: qp, stroke: '#0f172a', width: 2.6 });
  P.push({ k: 'circle', x: qp[qp.length - 2], y: qp[qp.length - 1], r: 3.5, fill: '#0f172a' });
  return P;
}
