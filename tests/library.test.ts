// @vitest-environment happy-dom
// The public library API, used the way a host page uses it: createChart, setHistory, pushUpdate, resize, destroy.
import { beforeAll, describe, expect, it } from 'vitest';
import { createChart, type CandleInput } from '../src/index';
import { counters } from '../src/render/track';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 14, 10, 0);
const history = (n: number, end = T0): CandleInput[] =>
  Array.from({ length: n }, (_, i) => {
    const p = 100 + Math.sin(i / 7) * 3;
    return { t: end - (n - i) * MIN, o: p, h: p + 0.4, l: p - 0.4, c: p + 0.1, v: 100 + i };
  });
const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
const total = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);

beforeAll(() => {
  // happy-dom has no canvas drawing and no layout: give the chart a no-op 2D context and a size.
  const ctx = new Proxy({}, { get: (_t, k) => (k === 'measureText' ? () => ({ width: 10 }) : () => {}), set: () => true });
  (HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }).getContext = () => ctx;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 800 });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 480 });
  if (!('ResizeObserver' in globalThis)) {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
  }
});

function host(): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
}

describe('library API', () => {
  it('asks for history, takes it unsorted with repeats, and builds live candles from ticks', async () => {
    const chart = createChart(host(), { interval: '1m' });
    const asked: string[] = [];
    chart.on('needHistory', (e) => asked.push(e.interval));
    await Promise.resolve();
    expect(asked).toEqual(['1m']); // the request made inside createChart is repeated for a late listener

    const h = history(200);
    chart.setHistory([...h.slice(100), ...h.slice(0, 100), h[5], h[5]], '1m'); // shuffled halves + a repeat
    expect(chart.health().candles).toBe(200);
    expect(chart.lastTime()).toBe(T0 - MIN);

    chart.pushUpdate({ ts: T0 + 1000, price: 101 });
    chart.pushUpdate({ ts: T0 + 3000, price: 103, volume: 10 });
    chart.pushUpdate({ ts: T0 + 3000, price: 103, volume: 10 }); // duplicate
    chart.pushUpdate({ ts: T0 + 2000, price: 99, volume: 5 }); // out of order: must not become the close
    chart.pushUpdate({ ts: NaN, price: 5 }); // rejected
    const k = chart.health();
    expect(k.candles).toBe(201);
    expect(k.duplicates).toBe(1);
    expect(k.late).toBe(1);
    expect(k.rejected).toBe(1);
    await frame();
    chart.destroy();
  });

  it('accepts whole-candle updates: replace, append, out of order, duplicate', () => {
    const chart = createChart(host());
    chart.setHistory(history(50));
    const c = { t: T0, o: 100, h: 101, l: 99, c: 100.5, v: 7 };
    chart.pushUpdate(c);
    chart.pushUpdate({ ...c, c: 100.8, h: 101.2 }); // same candle, new values
    chart.pushUpdate({ ...c, c: 100.8, h: 101.2 }); // identical again
    chart.pushUpdate({ t: T0 + 5 * MIN, o: 101, h: 102, l: 100, c: 101, v: 3 }); // 4 intervals missing before it
    chart.pushUpdate({ t: T0 + 2 * MIN, o: 100, h: 100, l: 100, c: 100, v: 1 }); // arrives late, lands in between
    const k = chart.health();
    expect(k.candles).toBe(53);
    expect(k.duplicates).toBe(1);
    expect(k.late).toBe(1);
    expect(k.gaps).toBe(2); // T0 -> T0+2m and T0+2m -> T0+5m: holes are counted, never filled with invented candles
    chart.destroy();
  });

  it('emits needHistory on a timeframe switch and needOlder is answered by mergeHistory', async () => {
    const chart = createChart(host());
    const asked: string[] = [];
    chart.on('needHistory', (e) => asked.push(e.interval));
    chart.setHistory(history(120));
    chart.setTimeframe('5m');
    expect(asked).toContain('5m');
    expect(chart.interval).toBe('5m');
    chart.setTimeframe('1m'); // already loaded: no new request
    expect(asked.filter((x) => x === '1m').length).toBeLessThanOrEqual(1);
    chart.mergeHistory(history(100, T0 - 120 * MIN), '1m');
    await frame();
    expect(chart.health().candles).toBe(220);
    chart.destroy();
  });

  it('resize() and every call after destroy()', () => {
    const el = host();
    const chart = createChart(el);
    chart.setHistory(history(30));
    chart.resize(400, 300);
    chart.resize();
    chart.destroy();
    expect(el.childElementCount).toBe(0);
    for (const call of [() => chart.setHistory([]), () => chart.pushUpdate({ ts: 1, price: 1 }), () => chart.resize(), () => chart.setTimeframe('5m'), () => chart.on('health', () => {}), () => chart.health()]) {
      expect(call).toThrow(/chart destroyed/);
    }
    chart.destroy(); // a second destroy is harmless
  });
});

describe('destroy() leaves nothing behind', () => {
  it('100 charts created, fed, drawn and destroyed: every resource count returns to 0', async () => {
    const el = host();
    const start = { ...counters };
    for (let i = 0; i < 100; i++) {
      const chart = createChart(el, { renderer: i % 2 ? 'svg' : 'canvas', indicators: [{ type: 'sma', period: 20 }, { type: 'rsi', period: 14 }] });
      chart.on('crosshair', () => {});
      chart.setHistory(history(120));
      chart.pushUpdate({ ts: T0 + i * 1000, price: 100 + i / 50 });
      const live = chart.debugResources();
      expect(live.listeners).toBeGreaterThan(5);
      expect(live.observers).toBe(1);
      if (i % 10 === 0) await frame(); // some of them really draw
      chart.destroy();
      expect(chart.debugResources()).toEqual({ listeners: 0, timers: 0, raf: 0, observers: 0, sockets: 0 });
    }
    expect(el.childElementCount).toBe(0);
    expect(total(counters as unknown as Record<string, number>)).toBe(total(start as unknown as Record<string, number>));
  });
});
