import { DAY, HOUR, MINUTE, type Candle, type Ms } from './types';
import { fmtDay, fmtMonth, fmtTime, fmtYear } from './format';

export interface TimeTick {
  index: number;
  x: number;
  label: string;
  major: boolean;
}

type Kind = 'time' | 'day' | 'month' | 'year';
interface Step {
  ms: number; // nominal duration, used to skip steps that are clearly too fine
  kind: Kind;
  key: (t: Ms) => number;
}

const monthKey = (t: Ms) => {
  const d = new Date(t);
  return d.getUTCFullYear() * 12 + d.getUTCMonth();
};
const fixed = (ms: number): Step => ({ ms, kind: 'time', key: (t) => Math.floor(t / ms) });

// 1m, 5m, 15m, 30m, 1h, 2h, 4h, 1D, 1W, 1M (+ quarter and year for very wide views)
const STEPS: Step[] = [
  fixed(MINUTE),
  fixed(5 * MINUTE),
  fixed(15 * MINUTE),
  fixed(30 * MINUTE),
  fixed(HOUR),
  fixed(2 * HOUR),
  fixed(4 * HOUR),
  { ms: DAY, kind: 'day', key: (t) => Math.floor(t / DAY) },
  { ms: 7 * DAY, kind: 'day', key: (t) => Math.floor((Math.floor(t / DAY) + 3) / 7) }, // Monday-based weeks
  { ms: 30 * DAY, kind: 'month', key: monthKey },
  { ms: 91 * DAY, kind: 'month', key: (t) => Math.floor(monthKey(t) / 3) },
  { ms: 365 * DAY, kind: 'year', key: (t) => new Date(t).getUTCFullYear() },
  { ms: 5 * 365 * DAY, kind: 'year', key: (t) => Math.floor(new Date(t).getUTCFullYear() / 5) },
];

const dayKey = (t: Ms) => Math.floor(t / DAY);
const yearKey = (t: Ms) => new Date(t).getUTCFullYear();

function labelFor(step: Step, t: Ms, prev: Ms): { label: string; major: boolean } {
  if (step.kind === 'time') {
    if (dayKey(t) !== dayKey(prev)) return { label: fmtDay(t), major: true };
    return { label: fmtTime(t), major: false };
  }
  if (step.kind === 'day') {
    if (yearKey(t) !== yearKey(prev)) return { label: fmtYear(t), major: true };
    return { label: fmtDay(t), major: monthKey(t) !== monthKey(prev) };
  }
  if (step.kind === 'month') {
    if (yearKey(t) !== yearKey(prev)) return { label: fmtYear(t), major: true };
    return { label: fmtMonth(t), major: false };
  }
  return { label: fmtYear(t), major: true };
}

/**
 * Pick the finest label step that keeps labels at least `minGap` px apart, then place a label
 * on every candle that crosses a boundary of that step. A label on a day boundary shows the date.
 */
export function timeTicks(
  candles: Candle[],
  from: number,
  to: number,
  xOf: (i: number) => number,
  minGap = 80,
): TimeTick[] {
  if (to - from < 1) return [];
  const span = xOf(to) - xOf(from);
  const maxLabels = Math.max(2, Math.floor(span / minGap));
  const pxPerMs = span / Math.max(1, candles[to].t - candles[from].t);

  let chosen = STEPS[STEPS.length - 1];
  for (const step of STEPS) {
    if (step.ms * pxPerMs < minGap / 4) continue; // far too fine, do not even count
    let count = 0;
    let prev = step.key(candles[from].t);
    for (let i = from + 1; i <= to && count <= maxLabels; i++) {
      const k = step.key(candles[i].t);
      if (k !== prev) {
        count++;
        prev = k;
      }
    }
    if (count <= maxLabels) {
      chosen = step;
      break;
    }
  }

  const out: TimeTick[] = [];
  let prevKey = chosen.key(candles[from].t);
  let lastX = -Infinity;
  for (let i = from + 1; i <= to; i++) {
    const t = candles[i].t;
    const k = chosen.key(t);
    if (k === prevKey) continue;
    prevKey = k;
    const x = xOf(i);
    if (x - lastX < minGap * 0.7) continue;
    lastX = x;
    out.push({ index: i, x, ...labelFor(chosen, t, candles[i - 1].t) });
  }
  return out;
}

/** Index of the candle whose bucket contains t (last candle with candle.t <= t), or -1. */
export function indexOfTime(candles: Candle[], t: Ms): number {
  let lo = 0;
  let hi = candles.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (candles[mid].t <= t) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/**
 * Missing intervals. The rule: never invent flat candles for time nobody traded (or the feed lost);
 * candles keep their index spacing and the hole is marked instead. Returns each index i in [from, to]
 * whose candle starts more than one interval after candle i - 1.
 */
export function gapIndices(candles: { t: number }[], from: number, to: number, intervalMs: number): number[] {
  const out: number[] = [];
  const limit = intervalMs * 1.5;
  for (let i = Math.max(1, from); i <= to && i < candles.length; i++) if (candles[i].t - candles[i - 1].t > limit) out.push(i);
  return out;
}
