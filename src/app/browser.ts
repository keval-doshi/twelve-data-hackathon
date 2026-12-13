// Browser glue for the app shell: the Platform the data layer runs on, storage, tiny DOM helpers, icons.
import type { KV, Platform, WSLike } from '../data/platform';
import { hashStr } from '../data/synthetic';
import { counters } from '../render/track';

const pending = new Set<number>();

export const browserPlatform: Platform = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const h = window.setTimeout(() => {
      pending.delete(h);
      counters.timers = pending.size;
      fn();
    }, ms);
    pending.add(h);
    counters.timers = pending.size;
    return h;
  },
  clearTimeout(h) {
    window.clearTimeout(h as number);
    pending.delete(h as number);
    counters.timers = pending.size;
  },
  fetch: (url, init) => fetch(url, init as RequestInit),
  createSocket(url) {
    const ws = new WebSocket(url);
    counters.sockets++;
    ws.addEventListener('close', () => counters.sockets--, { once: true });
    return ws as unknown as WSLike;
  },
  random: Math.random,
};

/** localStorage in a try/catch: private mode and full quotas must never break the app. */
export const storage: KV = {
  get(k) {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, v);
    } catch {
      /* ignore */
    }
  },
  remove(k) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* ignore */
    }
  },
};

export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document): T => {
  const el = root.querySelector<T>(sel);
  if (!el) throw new Error('missing element ' + sel);
  return el;
};

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

/** Ticker badges are coloured monograms, not company logos. */
export function monogram(symbol: string, size = 22): string {
  const hue = hashStr(symbol) % 360;
  const text = symbol.includes('/') ? symbol.split('/')[0].slice(0, 3) : symbol.slice(0, symbol.length > 4 ? 2 : Math.min(2, symbol.length));
  const fs = Math.round(size * (text.length > 2 ? 0.36 : 0.44));
  return `<span class="mono" style="width:${size}px;height:${size}px;font-size:${fs}px;background:hsl(${hue} 62% 42%)">${esc(text)}</span>`;
}

const svg = (body: string, size = 18) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  logo: `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="#7c3aed" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l5-6 4 4 8-10"/><path d="M15 5h5v5"/><path d="M5 21v-3M10 21v-6M15 21v-4M20 21v-8" stroke="#a78bfa" stroke-width="2"/></svg>`,
  search: svg('<circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/>'),
  home: svg('<path d="M3 11l9-8 9 8"/><path d="M5 10v10h5v-6h4v6h5V10"/>'),
  list: svg('<path d="M4 7h10M4 12h16M4 17h7"/><path d="M17 5v4M14 15v4"/>'),
  bell: svg('<path d="M6 16V11a6 6 0 1112 0v5l2 2H4l2-2z"/><path d="M10 21h4"/>'),
  gear: svg('<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1L7 17M17 7l2.1-2.1"/>'),
  candles: svg('<path d="M8 3v4M8 15v6M16 3v6M16 17v4"/><rect x="5.5" y="7" width="5" height="8" rx="1"/><rect x="13.5" y="9" width="5" height="8" rx="1"/>'),
  line: svg('<path d="M3 17l5-6 4 4 8-10"/>'),
  indicators: svg('<path d="M3 20h18"/><path d="M4 15l5-5 4 3 7-8"/>'),
  undo: svg('<path d="M8 6L4 10l4 4"/><path d="M4 10h10a6 6 0 010 12h-2"/>', 16),
  redo: svg('<path d="M16 6l4 4-4 4"/><path d="M20 10H10a6 6 0 000 12h2"/>', 16),
  pencil: svg('<path d="M4 20l1-4L16 5l3 3L8 19l-4 1z"/><path d="M14 7l3 3"/><path d="M3 22h18" stroke-width="1.4"/>'),
  expand: svg('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
  expand2: svg('<path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/>', 16),
  compare: svg('<path d="M3 18l5-7 4 3 8-9"/><path d="M3 12l4-3 5 5 8-3" opacity=".45"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>', 16),
  close: svg('<path d="M6 6l12 12M18 6L6 18"/>', 14),
  chevron: svg('<path d="M6 9l6 6 6-6"/>', 14),
  spark: svg('<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z" fill="#f59e0b" stroke="#f59e0b"/>', 16),
  bolt: svg('<path d="M13 2L5 14h6l-1 8 8-12h-6l1-8z" fill="#f59e0b" stroke="#f59e0b"/>', 16),
  flask: svg('<path d="M9 3h6M10 3v6l-5 9a2 2 0 002 3h10a2 2 0 002-3l-5-9V3"/><path d="M7.5 15h9"/>', 16),
  layers: svg('<path d="M12 3l9 5-9 5-9-5 9-5z"/><path d="M3 13l9 5 9-5"/>', 16),
};
