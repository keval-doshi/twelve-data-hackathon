// Settings, price alerts and the destroy() leak test.
import { formatPrice } from '../../core/format';
import { counters } from '../../render/track';
import { createChart, type PriceAlert } from '../chart';
import { openModal, type App } from '../context';
import { el, esc } from '../browser';
import { resetSettings } from '../store';

export function openSettings(app: App, focusKey = false): void {
  const m = openModal('Settings');
  const s = app.settings;
  const envKey = (import.meta.env.VITE_TWELVE_DATA_KEY as string | undefined) ?? '';
  m.body.innerHTML = `
    <div class="field">
      <label for="set-key">Twelve Data API key</label>
      <div class="inline"><input id="set-key" type="password" autocomplete="off" spellcheck="false" placeholder="${envKey ? 'using the key from .env' : 'paste your key'}" value="${esc(
        s.apiKey,
      )}"><button class="btn primary" data-a="key">Save &amp; connect</button></div>
      <div class="help">Stored only in this browser. You can also put it in <code>.env</code> as <code>VITE_TWELVE_DATA_KEY</code>. Without a key the app runs on the replay feed.</div>
    </div>
    <div class="field">
      <label>Detector sensitivity: return / range z-score ≥ <span data-k="zv">${s.detectorZ}</span></label>
      <input type="range" min="2" max="5" step="0.5" value="${s.detectorZ}" data-a="z">
      <label style="margin-top:8px">Unusual volume: ≥ <span data-k="vv">${s.detectorVol}</span>× the 50-candle average</label>
      <input type="range" min="2" max="6" step="0.5" value="${s.detectorVol}" data-a="vol">
      <div class="help">These are heuristics, not certainties, which is why labels say "looks like". Lower values flag more candles.</div>
    </div>
    <div class="field">
      <label>Keyboard and mouse</label>
      <div class="keys">
        <span><span class="kbd">drag</span></span><span>pan through history</span>
        <span><span class="kbd">wheel</span> / pinch</span><span>zoom at the pointer</span>
        <span><span class="kbd">←</span> <span class="kbd">→</span> <span class="kbd">+</span> <span class="kbd">−</span></span><span>pan and zoom</span>
        <span><span class="kbd">double-click</span></span><span>reset the view</span>
        <span><span class="kbd">Shift</span> + drag</span><span>select a stretch, find where it happened before</span>
        <span><span class="kbd">Alt</span> + click</span><span>price alert at that level</span>
        <span><span class="kbd">Ctrl</span> + <span class="kbd">Z</span> / <span class="kbd">Y</span></span><span>undo / redo a trendline</span>
      </div>
    </div>
    <div class="field">
      <label>destroy() leak test</label>
      <div class="inline"><button class="btn" data-a="leak">Destroy / Recreate × 100</button><span class="muted" data-k="leak-state"></span></div>
      <div class="leak-out" data-k="leak" hidden></div>
    </div>
    <div class="field" style="margin-bottom:0">
      <button class="btn" data-a="reset">Reset saved settings</button>
    </div>`;
  const keyInput = m.body.querySelector<HTMLInputElement>('#set-key')!;
  if (focusKey) setTimeout(() => keyInput.focus(), 30);

  m.body.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.a === 'z') {
      s.detectorZ = +t.value;
      m.body.querySelector('[data-k="zv"]')!.textContent = t.value;
    } else if (t.dataset.a === 'vol') {
      s.detectorVol = +t.value;
      m.body.querySelector('[data-k="vv"]')!.textContent = t.value;
    } else return;
    app.chart.setDetector({ z: s.detectorZ, volRatio: s.detectorVol });
    app.save();
  });

  m.body.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('[data-a]');
    if (!t) return;
    if (t.dataset.a === 'key') {
      s.apiKey = keyInput.value.trim();
      s.mode = s.apiKey || envKey ? 'live' : 'replay';
      app.save();
      app.hub.setApiKey(s.apiKey || envKey);
      if (s.apiKey || envKey) app.hub.setMode('live');
      app.toast(s.apiKey || envKey ? 'Key saved. Connecting to Twelve Data.' : 'Key cleared. Staying on the replay feed.');
      m.close();
    } else if (t.dataset.a === 'reset') {
      resetSettings();
      location.reload();
    } else if (t.dataset.a === 'leak') {
      void runLeakTest(app, m.body.querySelector<HTMLElement>('[data-k="leak"]')!, m.body.querySelector<HTMLElement>('[data-k="leak-state"]')!);
    }
  });
}

/** Mount and destroy the chart 100 times. Listeners, observers, frames and DOM nodes must return to where they started. */
async function runLeakTest(app: App, out: HTMLElement, state: HTMLElement): Promise<void> {
  const frame = () => new Promise((r) => requestAnimationFrame(() => r(null)));
  const host = el('div');
  host.style.cssText = 'position:fixed;left:-2000px;top:0;width:640px;height:420px';
  document.body.appendChild(host);
  const heap = () => (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
  await frame();
  // the main chart keeps drawing while this runs: its own pending frame is not part of the measurement
  const snap = () => ({ ...counters, frames: counters.frames - app.chart.debugResources().raf });
  const before = snap();
  const t0 = performance.now();
  const heapBefore = heap();
  const st = app.chart.getState();
  out.hidden = false;
  let threw = false;
  for (let i = 1; i <= 100; i++) {
    const c = createChart(host, { hub: app.hub, symbol: st.symbol, timeframe: st.timeframe, renderer: i % 2 ? 'canvas' : 'svg' });
    c.addIndicator({ type: 'sma', period: 50 });
    c.addIndicator({ type: 'rsi', period: 14 });
    c.on('data', () => {});
    if (i % 5 === 0) await frame(); // let some of them actually draw
    c.destroy();
    if (i === 100) {
      try {
        c.setTimeframe('5m');
      } catch (err) {
        threw = /chart destroyed/.test((err as Error).message);
      }
    }
    if (i % 10 === 0) state.textContent = `${i} / 100`;
  }
  await frame();
  await frame();
  const after = snap();
  const heapAfter = heap();
  const row = (name: string, a: number, b: number) => `${name.padEnd(22)} ${String(a).padStart(4)} → ${String(b).padStart(4)}  ${a === b ? 'OK' : 'LEAK'}`;
  const leftover = host.childElementCount;
  const lines = [
    row('event listeners', before.listeners, after.listeners),
    row('resize observers', before.observers, after.observers),
    row('animation frames', before.frames, after.frames),
    row('charts alive', before.charts, after.charts),
    row('open sockets', before.sockets, after.sockets),
    `${'DOM nodes left behind'.padEnd(22)} ${String(leftover).padStart(11)}  ${leftover === 0 ? 'OK' : 'LEAK'}`,
    `${'call after destroy()'.padEnd(22)} ${(threw ? 'throws "chart destroyed"' : 'did not throw').padStart(11)}  ${threw ? 'OK' : 'FAIL'}`,
  ];
  if (heapBefore !== undefined && heapAfter !== undefined) lines.push(`JS heap                ${(heapBefore / 1e6).toFixed(1)} MB → ${(heapAfter / 1e6).toFixed(1)} MB (before GC)`);
  const pass = before.listeners === after.listeners && before.observers === after.observers && before.frames === after.frames && before.charts === after.charts && leftover === 0 && threw;
  out.textContent = lines.join('\n') + `\n\n${pass ? `PASS: 100 charts created and destroyed in ${((performance.now() - t0) / 1000).toFixed(1)} s with nothing left behind.` : 'FAIL: something was left behind.'}`;
  state.textContent = pass ? 'passed' : 'failed';
  host.remove();
}

export function openAlerts(app: App): void {
  const m = openModal('Price alerts');
  const st = app.chart.getState();
  const dec = st.decimals;
  m.body.innerHTML = `
    <p class="an-note">One-shot alerts for ${esc(st.symbol)}. You get a toast and, if you allow it, a browser notification when the live price crosses the level. Tip: <span class="kbd">Alt</span> + click on the chart adds one at that price.</p>
    <div class="inline" style="margin-bottom:12px">
      <input type="number" step="any" placeholder="Price level" data-k="price" style="flex:1;height:36px;border:1px solid var(--line);border-radius:8px;padding:0 10px">
      <button class="btn primary" data-a="add">Add alert</button>
    </div>
    <div data-k="list"></div>`;
  const list = m.body.querySelector<HTMLElement>('[data-k="list"]')!;
  const input = m.body.querySelector<HTMLInputElement>('[data-k="price"]')!;
  const last = st.candles.length ? st.candles[st.candles.length - 1].c : 0;
  if (last) input.value = (last * 1.005).toFixed(dec);

  const render = (alerts: PriceAlert[]) => {
    list.innerHTML = '';
    if (!alerts.length) {
      list.innerHTML = '<div class="empty" style="padding:8px 0">No alerts set.</div>';
      return;
    }
    for (const a of alerts) {
      const row = el('div', 'alert-row');
      row.innerHTML = `<span>${a.side === 'above' ? '▲ rises to' : '▼ falls to'}</span><b>${formatPrice(a.price, dec)}</b><button class="btn small" data-rm="${a.id}">Remove</button>`;
      list.appendChild(row);
    }
  };
  render(app.settings.alerts[st.symbol] ?? []);
  const off = app.chart.on('alerts', render);
  m.body.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button');
    if (!t) return;
    if (t.dataset.rm) app.chart.removeAlert(t.dataset.rm);
    else if (t.dataset.a === 'add') {
      const v = +input.value;
      if (!(v > 0)) return;
      app.chart.addAlert(v);
      if ('Notification' in window && Notification.permission === 'default') void Notification.requestPermission();
    }
  });
  const obs = new MutationObserver(() => {
    if (!document.body.contains(m.body)) {
      off();
      obs.disconnect();
    }
  });
  obs.observe(document.body, { childList: true });
}
