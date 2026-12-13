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

export const FONT = 'Inter, "Segoe UI", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif';

export interface Renderer {
  readonly kind: 'canvas' | 'svg';
  resize(width: number, height: number): void;
  drawBase(prims: import('../core/types').Prim[]): void;
  drawOverlay(prims: import('../core/types').Prim[]): void;
  destroy(): void;
}
