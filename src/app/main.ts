// App shell: plain HTML and CSS around the chart. Nothing here draws on the chart canvas;
// every chart, pane, axis and sparkline is drawn by our own engine.
import './styles.css';
import { TF_MS, TIMEFRAMES, type Candle, type Timeframe } from '../core/types';
import { decimalsFor, fmtTime, fmtTimeSec, formatPct, formatPrice, formatSigned, formatVolume } from '../core/format';
import { buildSparkScene } from '../core/miniScenes';
import type { Anomaly } from '../core/detector';
import type { ScaleMode } from '../core/priceScale';
import { DataHub, type Mode } from '../data/hub';
import type { Quote, SearchHit } from '../data/rest';
import { KNOWN } from '../data/synthetic';
import { paintScene } from '../render/canvas';
import { $, browserPlatform, el, esc, icons, monogram, storage } from './browser';
import { createChart, type RangeKey } from './chart';
import type { App } from './context';
import { initChaos } from './panels/chaos';
import { initHud } from './panels/hud';
import { openAnalogs } from './panels/analogs';
import { openAlerts, openSettings } from './panels/settings';
import { loadSettings, MAX_WATCH, saveSettings } from './store';

const settings = loadSettings();
const params = new URLSearchParams(location.search);
const envKey = ((import.meta.env.VITE_TWELVE_DATA_KEY ?? import.meta.env.VITE_TWELVEDATA_KEY) as string | undefined) ?? ''; // either spelling works
const fixtures = import.meta.env.VITE_FIXTURES === '1';
const apiKey = settings.apiKey || envKey;
let mode: Mode = (params.get('mode') as Mode | null) ?? settings.mode ?? 'live';
if (mode !== 'replay' && !apiKey && !fixtures) mode = 'replay'; // no key: run fully offline on the replay feed
if (params.get('symbol')) settings.symbol = params.get('symbol')!.toUpperCase();
if (params.get('tf') && TIMEFRAMES.includes(params.get('tf') as Timeframe)) settings.timeframe = params.get('tf') as Timeframe;

// One hub, one socket. On Vite hot reload the dispose hook below closes it first,
// because Twelve Data closes older connections without warning when a new one opens.
const hub = new DataHub({ platform: browserPlatform, storage, apiKey, fixtures, mode });

const RANGES: RangeKey[] = ['1D', '1W', '1M', '3M', '1Y', 'All'];
const root = $('#app');
root.innerHTML = `
  <header class="topbar">
    <div class="logo">${icons.logo}<span>StockView</span></div>
    <div class="search">${icons.search}<input id="search" type="search" placeholder="Search symbols (e.g. BTC/USD, ETH/USD...)" autocomplete="off" spellcheck="false" aria-label="Search symbols"><div class="search-results" id="search-results" hidden></div></div>
    <div class="spacer"></div>
    <button class="banner" id="banner" hidden></button>
    <div class="seg" id="mode" role="group" aria-label="Data source"><button data-mode="live">Live</button><button data-mode="replay">Replay</button></div>
    <button class="btn" id="chaos-btn" title="Break the feed on purpose">${icons.flask}<span>Chaos lab</span></button>
    <button class="badge" id="live-badge" title="Data health" aria-expanded="false"><span class="dot"></span><span class="label">Connecting</span><span class="rate"></span></button>
    <button class="icon-btn" id="fs-btn" title="Fullscreen" aria-label="Fullscreen">${icons.expand2}</button>
    <div class="hud card" id="hud" hidden></div>
  </header>
  <div class="body">
    <aside class="sidebar card">
      <button class="nav-item on" data-nav="home">${icons.home}<span>Home</span></button>
      <button class="nav-item" data-nav="watchlist">${icons.list}<span>Watchlist</span></button>
      <button class="nav-item" data-nav="alerts">${icons.bell}<span>Alerts</span></button>
      <button class="nav-item" data-nav="settings">${icons.gear}<span>Settings</span></button>
      <div class="wl-head"><span>Watchlist</span><button class="icon-btn" id="wl-plus" title="Add a symbol" aria-label="Add a symbol" style="width:26px;height:26px">${icons.plus}</button></div>
      <div id="watchlist"></div>
      <form class="wl-add" id="wl-add" hidden><input id="wl-input" placeholder="Symbol" maxlength="12" aria-label="Symbol to add"><button class="btn small primary" type="submit">Add</button></form>
      <div class="wl-note" id="wl-note"></div>
    </aside>
    <main class="centre card" id="centre">
      <div class="toolbar">
        <button class="sym-btn" id="sym-btn" title="Switch symbol"><span id="sym-badge"></span><span id="sym-name"></span>${icons.chevron}</button>
        <span class="price" id="price">–</span>
        <span class="change" id="change"></span>
        <div class="tf" id="tf" role="group" aria-label="Timeframe">${TIMEFRAMES.map((t) => `<button data-tf="${t}">${t}</button>`).join('')}</div>
        <button class="icon-btn" id="type-btn" title="Chart type: candles / line" aria-label="Chart type">${icons.candles}</button>
        <span class="tool-sep"></span>
        <button class="btn" id="ind-btn" style="border:0;padding:0 8px">${icons.indicators}<span>Indicators</span></button>
        <button class="icon-btn" id="undo-btn" title="Undo (Ctrl+Z)" aria-label="Undo" disabled>${icons.undo}</button>
        <button class="icon-btn" id="redo-btn" title="Redo (Ctrl+Y)" aria-label="Redo" disabled>${icons.redo}</button>
        <button class="icon-btn" id="draw-btn" title="Draw a trendline" aria-label="Draw a trendline">${icons.pencil}</button>
        <button class="icon-btn" id="settings-btn" title="Settings" aria-label="Settings">${icons.gear}</button>
        <span class="spacer"></span>
        <button class="icon-btn" id="fs-chart-btn" title="Chart fullscreen" aria-label="Chart fullscreen">${icons.expand}</button>
      </div>
      <div class="chart-wrap"><div class="legend" id="legend"></div><div id="chart"></div></div>
      <div class="bottombar">
        <button class="flat" id="cmp-btn">${icons.compare}<span>Compare</span></button>
        <span id="cmp-chip"></span>
        <span class="tool-sep" style="margin:0 6px"></span>
        <div id="ranges" style="display:flex;gap:2px">${RANGES.map((r) => `<button class="flat" data-r="${r}">${r}</button>`).join('')}</div>
        <span class="spacer"></span>
        <button class="flat" id="svg-btn" title="Draw the same scene with a different renderer">${icons.layers}<span>Canvas</span></button>
        <span class="clock" id="clock"></span>
        <div class="scale" id="scale" style="display:flex"><button class="flat" data-m="percent">%</button><button class="flat" data-m="log">log</button><button class="flat" data-m="auto">auto</button></div>
      </div>
    </main>
    <aside class="right">
      <div class="card">
        <div class="st-head"><span id="st-badge"></span><div><div class="nm" id="st-sym"></div><div class="co" id="st-name"></div></div></div>
        <div class="st-price" id="st-price">–</div>
        <div class="st-chg" id="st-chg"></div>
        <dl class="st-rows"><dt>Open</dt><dd id="st-open">–</dd><dt>High</dt><dd id="st-high">–</dd><dt>Low</dt><dd id="st-low">–</dd><dt>Volume</dt><dd id="st-vol">–</dd></dl>
        <canvas class="spark" id="spark"></canvas>
      </div>
      <div class="card">
        <div class="card-title">${icons.spark}Key Insights</div>
        <div id="insights"><p class="insight empty">Loading…</p></div>
        <button class="view-btn" id="view-analysis">View Analysis →</button>
      </div>
      <div class="card">
        <div class="card-title">${icons.bolt}Recent Trades</div>
        <div class="trades" id="trades"></div>
      </div>
    </aside>
  </div>
  <div class="chaos card" id="chaos" hidden></div>
  <div id="toasts" aria-live="polite"></div>`;

// ---------- chart ----------
const chart = createChart($('#chart'), {
  hub,
  symbol: settings.symbol,
  timeframe: settings.timeframe,
  renderer: params.get('renderer') === 'svg' ? 'svg' : settings.renderer,
  detector: { z: settings.detectorZ, volRatio: settings.detectorVol },
});
if (settings.sma) chart.addIndicator({ type: 'sma', period: 50 });
if (settings.rsi) chart.addIndicator({ type: 'rsi', period: 14 });
chart.setScaleMode(settings.scaleMode);
chart.setChartType(settings.chartType);
chart.setAlerts(settings.alerts[settings.symbol] ?? []);
chart.setMarkGaps(!!hub.info(settings.symbol).alwaysOpen); // only for markets that never close: a stock's nights are not gaps

const quotes = new Map<string, Quote>();
// Day high / low. `pend` holds a tick that broke the range by more than 1% in one step: it only counts
// if the next tick stays near it, so a single bad print never becomes the day's low.
const dayStats = new Map<string, { high: number; low: number; vol: number | null; prev: number | null; pend: number | null }>();
let compareSymbol: string | null = null;
let activeRange: RangeKey | null = null;
let anomalies: Anomaly[] = [];

const app: App = {
  hub,
  chart,
  settings,
  quotes,
  save: () => saveSettings(settings),
  toast,
  setSymbol,
  addWatch,
  openAnalysis: (range) => openAnalogs(app, range),
  openSettings: (focusKey) => openSettings(app, focusKey),
};

function toast(text: string, level: 'info' | 'warn' | 'error' = 'info'): void {
  const box = $('#toasts');
  const t = el('div', 'toast ' + level);
  t.textContent = text;
  box.appendChild(t);
  while (box.childElementCount > 4) box.firstElementChild!.remove();
  setTimeout(() => t.remove(), level === 'info' ? 4200 : 7000);
}

/** The last tick received this session, or null when none has arrived (market closed, or still connecting). */
const livePrice = (symbol: string): number | null => (hub.recentTicks(symbol).length ? hub.lastPrice(symbol) : null);
const dec = (symbol: string, price: number) => decimalsFor(price, symbol.includes('/'));
const displayName = (symbol: string) => quotes.get(symbol)?.name || hub.info(symbol).name || KNOWN[symbol]?.name || symbol;

// ---------- symbol, quotes ----------
function fetchQuote(symbol: string): void {
  hub
    .quote(symbol)
    .then((q) => {
      quotes.set(symbol, q);
      if (!dayStats.has(symbol)) dayStats.set(symbol, { high: q.high, low: q.low, vol: null, prev: null, pend: null });
    })
    .catch(() => {
      /* the header falls back to candle data */
    });
}

function setSymbol(symbol: string): void {
  symbol = symbol.trim().toUpperCase();
  if (!symbol) return;
  if (compareSymbol === symbol) setCompare(null);
  settings.symbol = symbol;
  saveSettings(settings);
  chart.setSymbol(symbol);
  chart.setAlerts(settings.alerts[symbol] ?? []);
  chart.setMarkGaps(!!hub.info(symbol).alwaysOpen);
  fetchQuote(symbol);
  renderHeader();
  renderWatchlist();
  renderLegend();
  refresh();
}

function renderHeader(): void {
  const s = settings.symbol;
  $('#sym-badge').innerHTML = monogram(s, 26);
  $('#sym-name').textContent = s;
  $('#st-badge').innerHTML = monogram(s, 34);
  $('#st-sym').textContent = s;
  document.title = `${s} · StockView`;
}

// ---------- watchlist ----------
const watchRelease = new Map<string, () => void>();

function syncWatches(): void {
  for (const [s, rel] of Array.from(watchRelease)) {
    if (!settings.watchlist.includes(s)) {
      rel();
      watchRelease.delete(s);
    }
  }
  for (const s of settings.watchlist) {
    if (!watchRelease.has(s)) {
      watchRelease.set(s, hub.watch(s));
      fetchQuote(s);
    }
  }
}

function renderWatchlist(): void {
  const box = $('#watchlist');
  box.innerHTML = '';
  for (const s of settings.watchlist) {
    const row = el('div', 'wl-row' + (s === settings.symbol ? ' on' : ''));
    row.dataset.sym = s;
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.innerHTML = `${monogram(s)}<span class="sym">${esc(s)}</span><span class="pct num">–</span><button class="rm" title="Remove ${esc(s)}" aria-label="Remove ${esc(s)}">${icons.close}</button>`;
    box.appendChild(row);
  }
  $('#wl-note').textContent =
    hub.mode === 'live' ? `Up to ${MAX_WATCH} live symbols on one shared WebSocket. Only symbols your plan can stream will tick.` : 'Replay feed: every symbol ticks from a simulated exchange.';
}

function addWatch(symbol: string): boolean {
  symbol = symbol.trim().toUpperCase();
  if (!symbol || settings.watchlist.includes(symbol)) return false;
  if (settings.watchlist.length >= MAX_WATCH) {
    toast(`The watchlist is capped at ${MAX_WATCH} live symbols. Remove one first.`, 'warn');
    return false;
  }
  settings.watchlist.push(symbol);
  saveSettings(settings);
  syncWatches();
  renderWatchlist();
  return true;
}

$('#watchlist').addEventListener('click', (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>('.wl-row');
  if (!row) return;
  const s = row.dataset.sym!;
  if ((e.target as HTMLElement).closest('.rm')) {
    settings.watchlist = settings.watchlist.filter((x) => x !== s);
    saveSettings(settings);
    syncWatches();
    renderWatchlist();
  } else setSymbol(s);
});
$('#watchlist').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const row = (e.target as HTMLElement).closest<HTMLElement>('.wl-row');
  if (row) setSymbol(row.dataset.sym!);
});
$('#wl-plus').addEventListener('click', () => {
  const f = $('#wl-add');
  f.hidden = !f.hidden;
  if (!f.hidden) $<HTMLInputElement>('#wl-input').focus();
});
$('#wl-add').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $<HTMLInputElement>('#wl-input');
  if (addWatch(input.value)) {
    input.value = '';
    $('#wl-add').hidden = true;
  }
});

// ---------- navigation ----------
root.querySelector('.sidebar')!.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-nav]');
  if (!b) return;
  const nav = b.dataset.nav;
  if (nav === 'home') {
    chart.resetView();
    document.querySelector('.overlay')?.remove();
  } else if (nav === 'watchlist') {
    $('#wl-add').hidden = false;
    $<HTMLInputElement>('#wl-input').focus();
  } else if (nav === 'alerts') openAlerts(app);
  else if (nav === 'settings') openSettings(app);
});

// ---------- search ----------
{
  const input = $<HTMLInputElement>('#search');
  const box = $('#search-results');
  let hits: SearchHit[] = [];
  let active = 0;
  let timer = 0;
  let seq = 0;
  const close = () => {
    box.hidden = true;
  };
  const render = (msg?: string) => {
    box.hidden = false;
    if (msg) {
      box.innerHTML = `<div class="sr-empty">${esc(msg)}</div>`;
      return;
    }
    box.innerHTML = hits
      .map(
        (h, i) =>
          `<div class="sr-row${i === active ? ' active' : ''}" data-i="${i}">${monogram(h.symbol)}<b>${esc(h.symbol)}</b><span class="sr-name">${esc(h.name)}</span><span class="sr-ex">${esc(h.exchange)}</span><button class="sr-add" data-add="${i}" title="Add to watchlist" aria-label="Add ${esc(h.symbol)} to watchlist">${icons.plus}</button></div>`,
      )
      .join('');
  };
  const run = () => {
    const q = input.value.trim();
    if (!q) return close();
    const my = ++seq;
    render('Searching…');
    hub
      .search(q)
      .then((res) => {
        if (my !== seq) return;
        hits = res;
        active = 0;
        if (hits.length) render();
        else render(`No symbols match "${q}".`);
      })
      .catch((err: Error) => my === seq && render(err.message || 'Search failed'));
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = window.setTimeout(run, 350); // debounced: each search costs a credit on the live plan
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!hits.length) return;
      active = (active + (e.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length;
      render();
    } else if (e.key === 'Enter') {
      const pick = hits[active]?.symbol ?? input.value;
      if (pick.trim()) setSymbol(pick);
      input.value = '';
      hits = [];
      close();
      input.blur();
    } else if (e.key === 'Escape') {
      close();
      input.blur();
    }
  });
  box.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const add = (e.target as HTMLElement).closest<HTMLElement>('[data-add]');
    if (add) {
      const h = hits[+add.dataset.add!];
      if (addWatch(h.symbol)) toast(`${h.symbol} added to the watchlist.`);
      return;
    }
    const row = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
    if (!row) return;
    setSymbol(hits[+row.dataset.i!].symbol);
    input.value = '';
    close();
  });
  input.addEventListener('blur', () => setTimeout(close, 120));
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !(e.target instanceof HTMLInputElement)) {
      e.preventDefault();
      input.focus();
    }
  });
}

// ---------- menus ----------
let openMenu: { el: HTMLElement; anchor: HTMLElement } | null = null;
function popMenu(anchor: HTMLElement, build: (menu: HTMLElement, close: () => void) => void): void {
  if (openMenu) {
    const same = openMenu.anchor === anchor;
    openMenu.el.remove();
    openMenu = null;
    if (same) return;
  }
  const menu = el('div', 'menu');
  const close = () => {
    menu.remove();
    if (openMenu?.el === menu) openMenu = null;
  };
  build(menu, close);
  ($('#centre').matches(':fullscreen') ? $('#centre') : document.body).appendChild(menu);
  const r = anchor.getBoundingClientRect();
  const above = r.top > window.innerHeight * 0.6;
  menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = (above ? r.top - menu.offsetHeight - 6 : r.bottom + 6) + 'px';
  openMenu = { el: menu, anchor };
}
document.addEventListener('pointerdown', (e) => {
  if (openMenu && !openMenu.el.contains(e.target as Node) && !openMenu.anchor.contains(e.target as Node)) {
    openMenu.el.remove();
    openMenu = null;
  }
});

function menuItem(label: string, opts: { on?: boolean; check?: boolean; hint?: string; html?: string } = {}): HTMLButtonElement {
  const b = el('button', 'menu-item' + (opts.on ? ' on' : ''));
  b.innerHTML = `${opts.html ?? ''}${opts.check ? `<span class="check">${opts.on ? '✓' : ''}</span>` : ''}<span>${esc(label)}</span>${opts.hint ? `<span class="hint">${esc(opts.hint)}</span>` : ''}`;
  return b;
}

// ---------- toolbar ----------
$('#sym-btn').addEventListener('click', (e) => {
  popMenu(e.currentTarget as HTMLElement, (menu, close) => {
    for (const s of settings.watchlist) {
      const item = menuItem(s, { html: monogram(s, 20), on: s === settings.symbol, hint: displayName(s) === s ? '' : displayName(s).slice(0, 22) });
      item.addEventListener('click', () => {
        close();
        setSymbol(s);
      });
      menu.appendChild(item);
    }
    const more = menuItem('Search all symbols…', { hint: '/' });
    more.addEventListener('click', () => {
      close();
      $<HTMLInputElement>('#search').focus();
    });
    menu.appendChild(more);
  });
});

function renderTf(): void {
  const st = chart.getState();
  $('#tf')
    .querySelectorAll<HTMLElement>('[data-tf]')
    .forEach((b) => b.classList.toggle('on', b.dataset.tf === st.timeframe));
}
$('#tf').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-tf]');
  if (!b) return;
  activeRange = null;
  renderRanges();
  chart.setTimeframe(b.dataset.tf as Timeframe);
});

function renderType(): void {
  const line = settings.chartType === 'line';
  const b = $('#type-btn');
  b.innerHTML = line ? icons.line : icons.candles;
  b.classList.toggle('on', line);
  b.title = line ? 'Line chart (click for candles)' : 'Candles (click for a line chart)';
}
$('#type-btn').addEventListener('click', () => {
  settings.chartType = settings.chartType === 'line' ? 'candles' : 'line';
  chart.setChartType(settings.chartType);
  saveSettings(settings);
  renderType();
});

function setIndicator(type: 'sma' | 'rsi', on: boolean): void {
  settings[type] = on;
  if (on) chart.addIndicator(type === 'sma' ? { type: 'sma', period: 50 } : { type: 'rsi', period: 14 });
  else chart.removeIndicator(type);
  saveSettings(settings);
  renderLegend();
}
$('#ind-btn').addEventListener('click', (e) => {
  popMenu(e.currentTarget as HTMLElement, (menu, close) => {
    const add = (type: 'sma' | 'rsi', label: string, hint: string) => {
      const item = menuItem(label, { check: true, on: settings[type], hint });
      item.addEventListener('click', () => {
        setIndicator(type, !settings[type]);
        close();
      });
      menu.appendChild(item);
    };
    add('sma', 'SMA (50)', 'overlay');
    add('rsi', 'RSI (14)', 'own pane');
  });
});

$('#undo-btn').addEventListener('click', () => chart.undo());
$('#redo-btn').addEventListener('click', () => chart.redo());
$('#settings-btn').addEventListener('click', () => openSettings(app));
let drawing = false;
$('#draw-btn').addEventListener('click', (e) => {
  drawing = !drawing;
  chart.setTool(drawing ? 'trendline' : 'pan');
  (e.currentTarget as HTMLElement).classList.toggle('on', drawing);
  if (drawing) toast('Trendline tool on: drag on the chart to draw. Ctrl+Z undoes.');
});

function renderRenderer(): void {
  const svg = chart.getState().renderer === 'svg';
  const b = $('#svg-btn');
  b.querySelector('span')!.textContent = svg ? 'SVG' : 'Canvas';
  b.classList.toggle('on', svg);
  renderLegend();
}
$('#svg-btn').addEventListener('click', () => {
  const next = chart.getState().renderer === 'svg' ? 'canvas' : 'svg';
  chart.setRenderer(next);
  settings.renderer = next;
  saveSettings(settings);
  renderRenderer();
  toast(next === 'svg' ? 'Same engine, different renderer: this chart is now SVG elements replaying the same scene.' : 'Back to the Canvas renderer.');
});

const toggleFs = (target: HTMLElement) => {
  if (document.fullscreenElement) void document.exitFullscreen();
  else void target.requestFullscreen?.().catch(() => toast('Fullscreen is not available here.', 'warn'));
};
$('#fs-btn').addEventListener('click', () => toggleFs(document.documentElement));
$('#fs-chart-btn').addEventListener('click', () => toggleFs($('#centre')));

// ---------- legend ----------
function renderLegend(): void {
  const lg = $('#legend');
  const st = chart.getState();
  let html = `<span class="lg"><i style="background:#22c55e"></i>${esc(settings.symbol)}</span>`;
  if (settings.sma) html += `<span class="lg"><i style="background:#7c3aed"></i>SMA (50)<button data-x="sma" title="Remove SMA" aria-label="Remove SMA">${icons.close}</button></span>`;
  if (compareSymbol) html += `<span class="lg"><i style="background:#f59e0b"></i>${esc(compareSymbol)} (%)<button data-x="cmp" title="Remove comparison" aria-label="Remove comparison">${icons.close}</button></span>`;
  if (st.renderer === 'svg') html += '<span class="tag">SVG RENDERER</span>';
  lg.innerHTML = html;
}
$('#legend').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-x]');
  if (!b) return;
  if (b.dataset.x === 'sma') setIndicator('sma', false);
  else setCompare(null);
});

// ---------- bottom bar ----------
function setCompare(symbol: string | null): void {
  compareSymbol = symbol;
  chart.setCompare(symbol);
  $('#cmp-chip').innerHTML = symbol ? `<span class="cmp-chip">vs ${esc(symbol)}<button data-x="1" aria-label="Remove comparison" style="display:grid;place-items:center">${icons.close}</button></span>` : '';
  $('#cmp-btn').classList.toggle('on', !!symbol);
  renderScale();
  renderLegend();
}
$('#cmp-chip').addEventListener('click', (e) => (e.target as HTMLElement).closest('[data-x]') && setCompare(null));
$('#cmp-btn').addEventListener('click', (e) => {
  popMenu(e.currentTarget as HTMLElement, (menu, close) => {
    const options = settings.watchlist.filter((s) => s !== settings.symbol);
    for (const s of options) {
      const item = menuItem(s, { html: monogram(s, 20), on: s === compareSymbol, hint: '% based' });
      item.addEventListener('click', () => {
        close();
        setCompare(s === compareSymbol ? null : s);
      });
      menu.appendChild(item);
    }
    if (!options.length) menu.appendChild(menuItem('Add symbols to the watchlist to compare'));
    if (compareSymbol) {
      const none = menuItem('Remove comparison');
      none.addEventListener('click', () => {
        close();
        setCompare(null);
      });
      menu.appendChild(none);
    }
  });
});

function renderRanges(): void {
  $('#ranges')
    .querySelectorAll<HTMLElement>('[data-r]')
    .forEach((b) => b.classList.toggle('on', b.dataset.r === activeRange));
}
$('#ranges').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-r]');
  if (!b) return;
  activeRange = b.dataset.r as RangeKey;
  chart.setRange(activeRange);
  renderRanges();
});

function renderScale(): void {
  const m = compareSymbol ? 'percent' : settings.scaleMode;
  $('#scale')
    .querySelectorAll<HTMLElement>('[data-m]')
    .forEach((b) => b.classList.toggle('on', b.dataset.m === m));
}
$('#scale').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-m]');
  if (!b) return;
  if (compareSymbol && b.dataset.m !== 'percent') toast('Comparison is always shown in %. Remove it to change the scale.');
  settings.scaleMode = b.dataset.m as ScaleMode;
  chart.setScaleMode(settings.scaleMode);
  saveSettings(settings);
  renderScale();
});

// ---------- top bar: mode, HUD, chaos ----------
const hud = initHud(app, $('#live-badge'), $('#hud'));
const chaos = initChaos(app, $('#chaos'), $('#chaos-btn'));

function renderMode(): void {
  $('#mode')
    .querySelectorAll<HTMLElement>('[data-mode]')
    .forEach((b) => b.classList.toggle('on', b.dataset.mode === hub.mode));
  $('#chaos-btn').hidden = hub.mode !== 'replay';
  if (hub.mode !== 'replay') chaos.toggle(false);
  const banner = $('#banner');
  const noKey = !hub.hasKey();
  banner.hidden = !(hub.mode === 'replay' && noKey);
  banner.textContent = 'Replay feed · add an API key for live data';
}
$('#mode').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-mode]');
  if (!b || b.dataset.mode === hub.mode) return;
  const next = b.dataset.mode as Mode;
  if (next === 'live' && !hub.hasKey()) {
    toast('Live mode needs a Twelve Data API key.', 'warn');
    openSettings(app, true);
    return;
  }
  settings.mode = next;
  saveSettings(settings);
  hub.setMode(next);
  toast(next === 'replay' ? 'Replay feed: a simulated exchange continues from the candles on screen. Open the Chaos lab to break it.' : 'Live: Twelve Data WebSocket + REST.');
});
$('#banner').addEventListener('click', () => openSettings(app, true));
$('#view-analysis').addEventListener('click', () => openAnalogs(app));

// ---------- hub and chart events ----------
const offHub = hub.on((e) => {
  if (e.type === 'notice') toast(e.text, e.level);
  else if (e.type === 'reset') {
    quotes.clear();
    dayStats.clear();
    for (const s of new Set([settings.symbol, ...settings.watchlist])) fetchQuote(s);
    renderMode();
    renderWatchlist();
  } else if (e.type === 'tick' && !e.late) {
    const d = dayStats.get(e.tick.symbol);
    if (d) {
      const p = e.tick.price;
      const near = (a: number, b: number) => Math.abs(a / b - 1) < 0.01;
      if (d.pend !== null) {
        if (near(p, d.pend)) {
          d.high = Math.max(d.high, d.pend);
          d.low = Math.min(d.low, d.pend);
        }
        d.pend = null;
      }
      if (p > d.high || p < d.low) {
        if (d.prev === null || near(p, d.prev)) {
          d.high = Math.max(d.high, p);
          d.low = Math.min(d.low, p);
        } else d.pend = p;
      }
      d.prev = p;
      if (e.tick.dayVolume !== undefined) d.vol = e.tick.dayVolume;
    }
  }
});

chart.on('timeframe', (tf) => {
  settings.timeframe = tf;
  saveSettings(settings);
  renderTf();
});
chart.on('drawings', (d) => {
  $<HTMLButtonElement>('#undo-btn').disabled = !d.canUndo;
  $<HTMLButtonElement>('#redo-btn').disabled = !d.canRedo;
});
chart.on('status', (s) => s.error && toast(s.error, 'error'));
chart.on('selection', (r) => openAnalogs(app, r));
chart.on('anomaly', (a) => {
  anomalies = a.list;
  renderInsights();
});
chart.on('anomalyClick', (a) => toast(`${a.title}: ${a.reason}. Looks like, not certain: thresholds are in Settings.`));
chart.on('alerts', (list) => {
  settings.alerts[settings.symbol] = list;
  saveSettings(settings);
});
chart.on('alert', ({ alert, price }) => {
  const d = dec(settings.symbol, price);
  const msg = `${settings.symbol} ${alert.side === 'above' ? 'rose to' : 'fell to'} ${formatPrice(alert.price, d)} (now ${formatPrice(price, d)})`;
  toast('Price alert: ' + msg, 'warn');
  try {
    if ('Notification' in window && Notification.permission === 'granted') new Notification('StockView price alert', { body: msg });
  } catch {
    /* notifications blocked */
  }
});

// ---------- right panel ----------
function renderInsights(): void {
  const box = $('#insights');
  const st = chart.getState();
  const cs = st.candles;
  const n = cs.length;
  box.innerHTML = '';
  if (n < 60) {
    box.innerHTML = '<p class="insight empty">Waiting for history…</p>';
    return;
  }
  // Plain text from the detectors and simple statistics. No AI call.
  const mom = cs[n - 1].c / cs[n - 21].c - 1;
  let ss = 0;
  for (let i = n - 100 > 1 ? n - 100 : 1; i < n; i++) {
    const r = Math.log(cs[i].c / cs[i - 1].c);
    ss += r * r;
  }
  const sigma = Math.sqrt(ss / Math.min(100, n - 1)) * Math.sqrt(20) || 1e-9;
  const strength = Math.abs(mom) / sigma;
  let v10 = 0;
  let v50 = 0;
  for (let i = n - 10; i < n; i++) v10 += cs[i].v / 10;
  for (let i = n - 60; i < n - 10; i++) v50 += cs[i].v / 50;
  const volTxt = v50 > 0 ? (v10 / v50 > 1.25 ? ' with increased volume' : v10 / v50 < 0.75 ? ' on fading volume' : ' on average volume') : '';
  const trend = strength > 1.5 ? `Strong ${mom > 0 ? 'upward' : 'downward'} momentum${volTxt}.` : strength > 0.6 ? `Mild ${mom > 0 ? 'upward' : 'downward'} drift${volTxt}.` : `Moving sideways over the last 20 candles${volTxt}.`;
  const p1 = el('p', 'insight');
  p1.textContent = trend;
  box.appendChild(p1);

  const cutoff = cs[Math.max(0, n - 300)].t;
  const recent = anomalies.filter((a) => a.kind !== 'faded' && a.t >= cutoff);
  const a = recent[recent.length - 1];
  if (a) {
    const intraday = TF_MS[st.timeframe] < TF_MS['1D'];
    const when = intraday ? fmtTime(a.t) : new Date(a.t).toISOString().slice(0, 10);
    const lead =
      a.kind === 'suspect'
        ? `Looks like a bad print at ${when}`
        : a.kind === 'confirmed'
          ? `Looks like a real move at ${when}`
          : a.kind === 'volume'
            ? `Unusual volume at ${when}`
            : a.kind === 'feed-error'
              ? `${a.title} at ${when}`
              : `Unusual move at ${when}`;
    const p2 = el('p', 'insight flag' + (a.kind === 'confirmed' ? ' good' : a.kind === 'feed-error' ? ' err' : ''));
    p2.textContent = `${lead}: ${a.reason}.${a.kind === 'suspect' ? ' Left out of auto-scale.' : ''}`;
    p2.title = 'Show on the chart';
    p2.addEventListener('click', () => chart.focusAnomaly(a.t));
    box.appendChild(p2);
  }
}

let lastTradeSig = '';
function renderTrades(): void {
  const s = settings.symbol;
  const ticks = hub.recentTicks(s);
  const sig = ticks.length ? ticks.length + ':' + ticks[ticks.length - 1].ts : 'none:' + hub.status(s).state;
  if (sig === lastTradeSig) return;
  lastTradeSig = sig;
  const box = $('#trades');
  if (!ticks.length) {
    const st = hub.status(s).state;
    box.innerHTML = `<span class="empty" style="grid-column:1/-1">${st === 'closed' ? 'Market closed. No ticks expected.' : 'Waiting for the first tick…'}</span>`;
    return;
  }
  let html = '';
  const from = Math.max(1, ticks.length - 6);
  for (let i = ticks.length - 1; i >= from; i--) {
    const t = ticks[i];
    const up = t.price >= ticks[i - 1].price;
    // Twelve Data stamps ticks to the whole minute: show when the tick arrived instead.
    const when = t.ts % 60_000 === 0 && t.receivedAt ? t.receivedAt : t.ts;
    html += `<span class="tm">${fmtTimeSec(when)}</span><span class="px">${formatPrice(t.price, dec(s, t.price))}</span><span class="ar ${up ? 'up' : 'down'}">${up ? '▲' : '▼'}</span>`;
  }
  box.innerHTML = html;
}

let sparkSig = '';
function renderSpark(): void {
  const cs = chart.getState().candles;
  const canvas = $<HTMLCanvasElement>('#spark');
  const tail = cs.slice(-90);
  const sig = tail.length ? `${tail[0].t}:${tail[tail.length - 1].t}:${tail[tail.length - 1].c}:${canvas.clientWidth}` : '';
  if (sig === sparkSig) return;
  sparkSig = sig;
  const w = canvas.clientWidth || 230;
  const h = canvas.clientHeight || 46;
  const values = tail.map((c: Candle) => c.c);
  paintScene(canvas, buildSparkScene(values, { width: w, height: h }, values.length < 2 || values[values.length - 1] >= values[0]), w, h);
}

// ---------- the 4 Hz UI refresh ----------
const setText = (id: string, v: string) => {
  const n = $(id);
  if (n.textContent !== v) n.textContent = v;
};

function refresh(): void {
  const s = settings.symbol;
  const st = chart.getState();
  const cs = st.candles;
  const q = quotes.get(s);
  // One rule everywhere: the last live tick if any arrived this session, otherwise the official quote.
  // (With the market closed the chart's last candle can be an after-hours trade, so the header says "at close".)
  // The header reads the same number as the chart's price pill: the latest candle's close. That is ordered by
  // tick timestamp, so a tick that arrives late can never put an old price in the header.
  const fromChart = st.symbol === s && cs.length > 0;
  const last = fromChart ? cs[cs.length - 1].c : (livePrice(s) ?? q?.price);
  const d = last !== undefined ? dec(s, last) : 2;
  const prev = q?.prevClose;
  if (last !== undefined) {
    const priceTxt = (s.includes('/') ? '' : '$ ') + formatPrice(last, d);
    setText('#price', priceTxt);
    setText('#st-price', (s.includes('/') ? '' : '$') + formatPrice(last, d));
    if (prev) {
      const chg = last - prev;
      const pct = (chg / prev) * 100;
      const txt = `${chg >= 0 ? '▲' : '▼'} ${formatSigned(chg, d)} (${formatPct(pct)})`;
      for (const id of ['#change', '#st-chg']) {
        const n = $(id);
        if (n.textContent !== txt) n.textContent = txt;
        n.className = (id === '#change' ? 'change ' : 'st-chg ') + (chg >= 0 ? 'up' : 'down');
      }
    } else {
      setText('#change', '');
      setText('#st-chg', '');
    }
  }
  setText('#st-name', displayName(s) === s ? hub.info(s).type : displayName(s));
  const ds = dayStats.get(s);
  if (q) {
    setText('#st-open', formatPrice(q.open, d));
    setText('#st-high', formatPrice(Math.max(ds?.high ?? q.high, q.high), d));
    setText('#st-low', formatPrice(Math.min(ds?.low ?? q.low, q.low), d));
    const vol = hub.mode === 'replay' ? q.volume + (ds?.vol ?? 0) : Math.max(q.volume, ds?.vol ?? 0);
    setText('#st-vol', vol > 0 ? formatVolume(vol) : '–');
  } else if (cs.length) {
    const c = cs[cs.length - 1];
    setText('#st-open', formatPrice(c.o, d));
    setText('#st-high', formatPrice(c.h, d));
    setText('#st-low', formatPrice(c.l, d));
    setText('#st-vol', c.v > 0 ? formatVolume(c.v) : '–');
  }

  // watchlist: live % change against the previous close
  $('#watchlist')
    .querySelectorAll<HTMLElement>('.wl-row')
    .forEach((row) => {
      const sym = row.dataset.sym!;
      const wq = quotes.get(sym);
      const lp = livePrice(sym) ?? wq?.price;
      const cell = row.querySelector<HTMLElement>('.pct')!;
      if (wq && lp !== undefined && wq.prevClose) {
        const pct = (lp / wq.prevClose - 1) * 100;
        const txt = formatPct(pct);
        if (cell.textContent !== txt) cell.textContent = txt;
        cell.className = 'pct num ' + (pct >= 0 ? 'up' : 'down');
      }
    });

  setText('#clock', `${fmtTimeSec(Date.now())} (UTC+0)`);
  hud.refresh();
  chaos.refresh();
  renderTrades();
  renderSpark();
}

let insightTick = 0;
const uiTimer = window.setInterval(() => {
  refresh();
  if (++insightTick % 12 === 0) renderInsights();
}, 250);

// ---------- first paint ----------
renderHeader();
syncWatches();
renderWatchlist();
renderTf();
renderType();
renderRenderer();
renderRanges();
renderScale();
renderMode();
fetchQuote(settings.symbol);
refresh();
if (hub.mode === 'replay' && !hub.hasKey()) toast('No API key found, so StockView is running on the replay feed. Add a key in Settings for live Twelve Data.');

// A recorded tick file (npm run record) drives the replay feed's price path when present.
fetch('/fixtures/ticks.json')
  .then((r) => (r.ok && (r.headers.get('content-type') ?? '').includes('json') ? r.json() : null))
  .then((rec: { symbol: string; ticks: { price: number }[] } | null) => {
    if (rec && Array.isArray(rec.ticks) && rec.ticks.length > 50) hub.replay?.setRecording(rec.symbol, rec.ticks.map((t) => t.price));
  })
  .catch(() => {});

// ---------- demo hooks for screenshots and rehearsal: ?demo=hud,chaos,analogs,scam,drop,hover&speed=20 ----------
{
  const demo = (params.get('demo') ?? '').split(',').filter(Boolean);
  const speed = +(params.get('speed') ?? 0);
  if (speed && hub.replay) hub.replay.speed = speed;
  if (demo.length) {
    setTimeout(() => {
      if (demo.includes('hud')) hud.toggle(true);
      if (demo.includes('chaos')) chaos.toggle(true);
      if (demo.includes('analogs')) openAnalogs(app);
      if (demo.includes('settings')) openSettings(app);
      for (const id of ['scam', 'drop', 'wrong', 'burst', 'dupshuffle', 'real', 'stale', 'gap']) if (demo.includes(id)) chaos.fire(id);
      if (demo.includes('hover')) {
        const host = $('#chart').firstElementChild as HTMLElement;
        const r = host.getBoundingClientRect();
        host.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width * 0.42, clientY: r.top + r.height * 0.3, bubbles: true, pointerType: 'mouse' }));
      }
    }, +(params.get('delay') ?? 1500));
  }
}

// ---------- hot reload: exactly one socket ----------
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    clearInterval(uiTimer);
    offHub();
    for (const rel of watchRelease.values()) rel();
    chart.destroy();
    hub.destroy();
    document.querySelectorAll('.overlay, .menu').forEach((n) => n.remove());
  });
  import.meta.hot.accept();
}
