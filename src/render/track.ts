// Every listener, observer and animation frame the chart creates is counted here,
// so the leak test can prove destroy() brings the numbers back to where they started.
export const counters = { listeners: 0, observers: 0, frames: 0, timers: 0, sockets: 0, charts: 0 };

export function listen(target: EventTarget, type: string, fn: EventListenerOrEventListenerObject, opts?: AddEventListenerOptions | boolean): () => void {
  target.addEventListener(type, fn, opts);
  counters.listeners++;
  let off = false;
  return () => {
    if (off) return;
    off = true;
    target.removeEventListener(type, fn, opts);
    counters.listeners--;
  };
}

export type ResourceKind = 'listeners' | 'timers' | 'raf' | 'observers' | 'sockets';
export type ResourceCounts = Record<ResourceKind, number>;
const GLOBAL: Record<ResourceKind, keyof typeof counters> = { listeners: 'listeners', timers: 'timers', raf: 'frames', observers: 'observers', sockets: 'sockets' };

/**
 * One chart's (or one adapter's) every listener, timer, animation frame, observer and socket goes through
 * a Disposer. It counts what is live, so destroy() can be proven: after dispose() every count is 0.
 */
export class Disposer {
  private live = new Map<number, { kind: ResourceKind; undo: () => void; g: boolean }>();
  private seq = 0;
  private c: ResourceCounts = { listeners: 0, timers: 0, raf: 0, observers: 0, sockets: 0 };
  disposed = false;

  /** Register a resource with the function that releases it. Returns that release function (safe to call twice). */
  add(kind: ResourceKind, undo: () => void, countGlobal = true): () => void {
    const id = ++this.seq;
    this.live.set(id, { kind, undo, g: countGlobal });
    this.c[kind]++;
    if (countGlobal) counters[GLOBAL[kind]]++;
    return () => {
      if (!this.live.delete(id)) return;
      this.c[kind]--;
      if (countGlobal) counters[GLOBAL[kind]]--;
      undo();
    };
  }

  /** Like add(), for a resource that ends by itself (a fired timeout, a closed socket): call the result to forget it. */
  track(kind: ResourceKind, undo: () => void, countGlobal = true): { release: () => void; done: () => void } {
    let finished = false;
    const release = this.add(kind, () => !finished && undo(), countGlobal);
    return {
      release,
      done: () => {
        finished = true;
        release();
      },
    };
  }

  listen(target: EventTarget, type: string, fn: EventListenerOrEventListenerObject, opts?: AddEventListenerOptions | boolean): () => void {
    target.addEventListener(type, fn, opts);
    return this.add('listeners', () => target.removeEventListener(type, fn, opts));
  }

  timeout(fn: () => void, ms: number): () => void {
    const t = this.track('timers', () => clearTimeout(id));
    const id = setTimeout(() => {
      t.done();
      fn();
    }, ms);
    return t.release;
  }

  interval(fn: () => void, ms: number): () => void {
    const id = setInterval(fn, ms);
    return this.add('timers', () => clearInterval(id));
  }

  frame(fn: () => void): () => void {
    const t = this.track('raf', () => cancelAnimationFrame(id));
    const id = requestAnimationFrame(() => {
      t.done();
      fn();
    });
    return t.release;
  }

  observeResize(el: Element, fn: () => void): () => void {
    const ro = new ResizeObserver(fn);
    ro.observe(el);
    return this.add('observers', () => ro.disconnect());
  }

  counts(): ResourceCounts {
    return { ...this.c };
  }

  dispose(): void {
    this.disposed = true;
    for (const id of Array.from(this.live.keys()).reverse()) {
      const r = this.live.get(id);
      if (!r) continue;
      this.live.delete(id);
      this.c[r.kind]--;
      if (r.g) counters[GLOBAL[r.kind]]--;
      try {
        r.undo();
      } catch {
        /* a release that throws must not stop the rest */
      }
    }
  }
}

export const FONT = 'Inter, "Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif';

export interface Renderer {
  readonly kind: 'canvas' | 'svg';
  resize(width: number, height: number): void;
  drawBase(prims: import('../core/types').Prim[]): void;
  drawOverlay(prims: import('../core/types').Prim[]): void;
  destroy(): void;
}
