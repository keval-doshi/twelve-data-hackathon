import type { DataHub } from '../data/hub';
import type { Quote } from '../data/rest';
import type { Chart } from './chart';
import type { Settings } from './store';
import { el, icons } from './browser';
import { listen } from '../render/track';

export interface Modal {
  body: HTMLElement;
  close(): void;
}

export interface App {
  hub: DataHub;
  chart: Chart;
  settings: Settings;
  quotes: Map<string, Quote>;
  save(): void;
  toast(text: string, level?: 'info' | 'warn' | 'error'): void;
  setSymbol(symbol: string): void;
  addWatch(symbol: string): boolean;
  openAnalysis(range?: { from: number; to: number }): void;
  openSettings(focusKey?: boolean): void;
}

/** A plain DOM modal. `side` docks it to the right so the chart stays visible behind it. */
export function openModal(title: string, opts: { side?: boolean; onClose?: () => void } = {}): Modal {
  const overlay = el('div', 'overlay' + (opts.side ? ' side' : ''));
  const modal = el('div', 'modal');
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', title);
  const head = el('div', 'modal-head', `<h2></h2><button class="icon-btn" aria-label="Close">${icons.close}</button>`);
  head.querySelector('h2')!.textContent = title;
  const body = el('div', 'modal-body');
  modal.append(head, body);
  overlay.appendChild(modal);
  document.body.appendChild(overlay);
  let closed = false;
  const offs: (() => void)[] = [];
  const close = () => {
    if (closed) return;
    closed = true;
    for (const off of offs) off();
    overlay.remove();
    opts.onClose?.();
  };
  offs.push(listen(head.querySelector('button')!, 'click', close));
  offs.push(listen(overlay, 'pointerdown', (e) => e.target === overlay && close()));
  offs.push(listen(document, 'keydown', (e) => (e as KeyboardEvent).key === 'Escape' && close()));
  return { body, close };
}
