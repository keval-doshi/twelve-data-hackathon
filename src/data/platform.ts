// Everything the data layer needs from its host, injected. The data layer itself never names
// window, document, fetch, WebSocket or timers, so it runs unchanged in a browser, in Node tests,
// or behind a Flutter bridge.

export interface WSLike {
  send(data: string): void;
  close(): void;
  onopen: (() => void) | null;
  onclose: ((e?: unknown) => void) | null;
  onerror: ((e?: unknown) => void) | null;
  onmessage: ((e: { data: unknown }) => void) | null;
}

export interface AbortSignalLike {
  readonly aborted: boolean;
  addEventListener(type: 'abort', cb: () => void): void;
}

export interface ResponseLike {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export interface Platform {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  fetch(url: string, init?: { signal?: AbortSignalLike }): Promise<ResponseLike>;
  createSocket(url: string): WSLike;
  random(): number;
}

/** Key-value storage (localStorage in the browser, a Map in tests). */
export interface KV {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export const sleep = (p: Platform, ms: number): Promise<void> => new Promise((res) => p.setTimeout(res, ms));

/** Repeating timer built on the platform's setTimeout. Returns a canceller. */
export function every(p: Platform, ms: number, fn: () => void): () => void {
  let handle: unknown = null;
  let stopped = false;
  const loop = () => {
    if (stopped) return;
    handle = p.setTimeout(() => {
      if (stopped) return;
      fn();
      loop();
    }, ms);
  };
  loop();
  return () => {
    stopped = true;
    if (handle !== null) p.clearTimeout(handle);
  };
}

export class AbortError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortError';
  }
}
