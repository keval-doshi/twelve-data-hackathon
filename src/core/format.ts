import type { Ms } from './types';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => (n < 10 ? '0' + n : '' + n);

export function formatPrice(p: number, decimals = 2): string {
  if (!isFinite(p)) return '–';
  const s = Math.abs(p).toFixed(decimals);
  const dot = s.indexOf('.');
  const int = dot < 0 ? s : s.slice(0, dot);
  const frac = dot < 0 ? '' : s.slice(dot);
  let out = '';
  for (let i = 0; i < int.length; i++) {
    if (i > 0 && (int.length - i) % 3 === 0) out += ',';
    out += int[i];
  }
  return (p < 0 ? '-' : '') + out + frac;
}

export function formatVolume(v: number): string {
  if (!isFinite(v)) return '–';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(2) + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(1) + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(1) + 'K';
  return a >= 10 || a === 0 ? v.toFixed(0) : v.toFixed(2);
}

export function formatPct(p: number, digits = 2): string {
  if (!isFinite(p)) return '–';
  return (p >= 0 ? '+' : '') + p.toFixed(digits) + '%';
}

export function formatSigned(p: number, decimals = 2): string {
  return (p >= 0 ? '+' : '-') + formatPrice(Math.abs(p), decimals);
}

/** Decimal places for a price level: 2 for stocks and large prices, more for small quotes. */
export function decimalsFor(price: number, isPair: boolean): number {
  if (!isPair) return 2;
  if (price >= 20) return 2;
  if (price >= 1) return 4;
  return 6;
}

export const fmtTime = (t: Ms): string => {
  const d = new Date(t);
  return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes());
};
export const fmtTimeSec = (t: Ms): string => {
  const d = new Date(t);
  return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds());
};
export const fmtDay = (t: Ms): string => {
  const d = new Date(t);
  return d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()];
};
export const fmtMonth = (t: Ms): string => MONTHS[new Date(t).getUTCMonth()];
export const fmtYear = (t: Ms): string => '' + new Date(t).getUTCFullYear();
export const fmtFull = (t: Ms, withTime: boolean): string => {
  const d = new Date(t);
  const day = d.getUTCDate() + ' ' + MONTHS[d.getUTCMonth()] + ' ' + d.getUTCFullYear();
  return withTime ? day + ', ' + fmtTime(t) : day;
};

/** Approximate text width. The engine cannot measure text (no canvas), so pills size from this. */
export function textWidth(s: string, size = 12): number {
  return s.length * size * 0.58;
}
