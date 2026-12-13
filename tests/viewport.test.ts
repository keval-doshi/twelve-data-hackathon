import { describe, expect, it } from 'vitest';
import { clampViewport, defaultViewport, indexOfX, isLastVisible, onAppend, pan, visibleRange, xOfIndex, zoomAt } from '../src/core/viewport';
import { computeFrame, buildScene, type ChartState } from '../src/core/scene';
import { hitTest } from '../src/core/hitTest';
import { syntheticCandles } from '../src/data/synthetic';

const W = 1000;

describe('viewport', () => {
  it('index <-> x round-trips', () => {
    const vp = { barSpacing: 7.3, rightOffset: 4.2 };
    for (const i of [0, 17, 250, 999]) expect(indexOfX(vp, xOfIndex(vp, i, 999, W), 999, W)).toBeCloseTo(i, 9);
  });

  it('zooming at x keeps the same index under x', () => {
    const last = 4999;
    let vp = { barSpacing: 8, rightOffset: -300 };
    for (const x of [120, 500, 873]) {
      for (const factor of [1.1, 1.1, 0.8, 1.6, 0.5]) {
        const before = indexOfX(vp, x, last, W);
        vp = zoomAt(vp, x, factor, last, W);
        expect(indexOfX(vp, x, last, W)).toBeCloseTo(before, 6);
      }
    }
  });

  it('prepending history does not move the view', () => {
    const vp = { barSpacing: 6, rightOffset: -120 };
    const last = 999;
    const before = [300, 640, 999].map((i) => xOfIndex(vp, i, last, W));
    const k = 5000; // older candles arrive on the left: every index shifts by k
    const after = [300, 640, 999].map((i) => xOfIndex(vp, i + k, last + k, W));
    expect(after).toEqual(before);
  });

  it('a new candle keeps a live view pinned and a panned view still', () => {
    const live = defaultViewport();
    expect(isLastVisible(live)).toBe(true);
    expect(onAppend(live, 1)).toEqual(live); // pinned to the right edge
    const panned = { barSpacing: 8, rightOffset: -200 };
    const x = xOfIndex(panned, 500, 999, W);
    const moved = onAppend(panned, 1);
    expect(xOfIndex(moved, 500, 1000, W)).toBeCloseTo(x, 9); // candle 500 has not moved
  });

  it('pan is clamped so at least 10 candles stay on screen', () => {
    const last = 999;
    const far = pan(defaultViewport(), 1e7, last, W);
    const r1 = visibleRange(far, last, W);
    expect(xOfIndex(far, 9, last, W)).toBeLessThanOrEqual(W);
    expect(r1.from).toBe(0);
    const future = pan(defaultViewport(), -1e7, last, W);
    expect(xOfIndex(future, last - 9, last, W)).toBeGreaterThanOrEqual(0);
  });

  it('bar spacing is clamped', () => {
    expect(clampViewport({ barSpacing: 900, rightOffset: 0 }, 100, W).barSpacing).toBe(50);
    expect(clampViewport({ barSpacing: 0, rightOffset: 0 }, 100, W).barSpacing).toBeGreaterThan(0);
  });
});

function stateFor(n: number): ChartState {
  return {
    symbol: 'AAPL',
    timeframe: '1m',
    candles: syntheticCandles('AAPL', '1m', Date.UTC(2026, 11, 14), n, 247.32),
    decimals: 2,
    hasVolume: true,
    chartType: 'candles',
    scaleMode: 'auto',
    sma: null,
    rsi: null,
    compare: null,
    anomalies: [],
    activeAnomaly: null,
    crosshair: { x: 400, y: 200 },
    highlight: null,
    selection: null,
    drawings: [],
    draft: null,
    alerts: [],
    message: null,
  };
}

describe('scene', () => {
  it('builds a scene from plain data with no browser at all', () => {
    const scene = buildScene(stateFor(500), defaultViewport(), { width: 1000, height: 600 });
    expect(scene.base.length).toBeGreaterThan(10);
    expect(scene.overlay.some((p) => p.k === 'text')).toBe(true);
    expect(JSON.parse(JSON.stringify(scene)).base.length).toBe(scene.base.length); // it is just data
  });

  it('the crosshair hit-test returns exactly the candle under the pointer', () => {
    const s = stateFor(500);
    const f = computeFrame(s, defaultViewport(), { width: 1000, height: 600 });
    for (const i of [f.from + 3, 420, f.to - 2]) {
      const hit = hitTest(f, f.x(i) + 1.5, 100);
      expect(hit.index).toBe(i);
      expect(hit.snappedX).toBeCloseTo(f.x(i), 9);
      expect(hit.pane).toBe('main');
    }
  });

  it('builds 10,000 candles within the frame budget at every zoom level', () => {
    const s = stateFor(10_000);
    s.crosshair = null;
    for (const barSpacing of [8, 2, 0.5, 0.09]) {
      const vp = { barSpacing, rightOffset: 3 };
      buildScene(s, vp, { width: 1400, height: 700 }); // warm up
      const t0 = performance.now();
      for (let k = 0; k < 20; k++) buildScene(s, vp, { width: 1400, height: 700 });
      const ms = (performance.now() - t0) / 20;
      expect(ms).toBeLessThan(8); // budget is 4 ms on a laptop; CI machines get slack
    }
  });
});

describe('viewport before the first measurement', () => {
  it('stays on the latest candle when the plot width is not known yet', () => {
    const vp = clampViewport(defaultViewport(), 4999, 1);
    expect(isLastVisible(vp)).toBe(true);
    // once the real width arrives the view is still on the latest candle
    expect(isLastVisible(clampViewport(vp, 4999, 900))).toBe(true);
  });
});
