# StockView

A live candlestick chart engine written from scratch in TypeScript on HTML Canvas, fed by Twelve Data, that tells you when to trust what it draws.

![StockView flagging a suspect print on the replay feed, with the data health panel open](docs/screenshot.png)

**Live demo:** https://stockview-wheat-iota.vercel.app (replay feed; paste a Twelve Data key in Settings for live data) · **Demo video:** [docs/stockview-demo.mp4](docs/stockview-demo.mp4) (4 min 24 s)

No charting library, no UI framework, zero runtime dependencies. It ships two ways:

- **A library**: `dist/stockview.js`, 27 kB gzipped, with a small API (`createChart`, `setHistory`, `pushUpdate`, `resize`, `destroy`). It knows nothing about Twelve Data.
- **A demo app** built on the same engine: watchlist, health panel, Chaos lab, anomaly detector.

## How to run

```bash
npm install
cp .env.example .env      # then set VITE_TWELVE_DATA_KEY=your_key  (VITE_TWELVEDATA_KEY also works)
npm run dev               # http://localhost:5173
```

- `.env` is in `.gitignore`; the key never reaches git. You can also paste the key in **Settings** (stored in this browser only).
- Without a key the app runs on its built-in **replay feed** (a seeded simulated exchange), so everything works offline.
- It opens on BTC/USD with a crypto watchlist, because crypto streams around the clock. US stocks work the same way during market hours.
- Leave `VITE_FIXTURES` empty unless you have saved fixtures with `npm run fixtures`.
- **Keep the app open in one tab only in live mode.** Twelve Data allows one WebSocket per key and closes the older one.

| Command | What it does |
| --- | --- |
| `npm run dev` | Dev server for the demo app |
| `npm run harness` | Build the library and open the test harness (`/examples/harness.html`) |
| `npm run build:lib` | Library build: `dist/stockview.js`, `dist/stockview-twelvedata.js`, `.d.ts` files, gzipped sizes printed |
| `npm test` | 70 tests (aggregator, scales, viewport, detector, chaos ground truth, rate limiter, library API, 100× create / destroy) |
| `npm run check` | `check-pure` (no DOM in `src/core` or `src/data`, and no imports from render, app or adapters) plus two type-checks, one of them without DOM types |
| `npm run build` | Check, then the app build and the library build to `dist/` |
| `npm run fixtures -- BTC/USD` | Save real history to `public/fixtures` for zero-credit development |
| `npm run record -- BTC/USD 600` | Record real ticks; the replay feed then follows that price path |

## Use it as a library

```html
<div id="chart" style="height: 420px"></div>
<script type="module">
  import { createChart } from './dist/stockview.js';

  const chart = createChart(document.getElementById('chart'), { interval: '1m' });

  // The chart asks for data; you answer. It also fires on every timeframe switch.
  chart.on('needHistory', async ({ interval }) => chart.setHistory(await myCandles(interval), interval));
  chart.on('needOlder', async ({ interval, before }) => chart.mergeHistory(await myCandles(interval, before), interval));

  mySocket.onmessage = (m) => chart.pushUpdate({ ts: m.ts, price: m.price });   // a tick
  // or a whole candle: chart.pushUpdate({ t, o, h, l, c, v })

  chart.resize();            // optional: the chart also follows its container
  chart.destroy();           // every later call throws "chart destroyed"
</script>
```

| Call | What it does |
| --- | --- |
| `createChart(el, opts?)` | `opts`: `interval`, `renderer` (`canvas` / `svg`), `indicators`, `scale`, `markGaps` |
| `setHistory(candles, interval?)` | Replace history. Input may be unsorted and contain repeats (last one wins) |
| `mergeHistory(candles, interval?)` | Add older history or fill a gap after a reconnect. Supplied closed candles win over tick-built ones |
| `pushUpdate(tickOrCandle)` | Live data. Duplicates are dropped, out-of-order updates land where their time says |
| `setTimeframe(interval)` | Switch; emits `needHistory` if that interval was never supplied |
| `resize(w?, h?)` | Redraws in the same frame, so there is no blank flash |
| `on(event, fn)` | `needHistory`, `needOlder`, `crosshair`, `anomaly`, `health`, `interval`. Returns a remover |
| `health()` | Candles, ticks applied, duplicates, out of order, too old, rejected, gaps |
| `debugResources()` | Live listeners, timers, animation frames, observers, sockets. All 0 after `destroy()` |
| `destroy()` | Removes everything the chart created, including its DOM nodes |

Time is always UTC epoch milliseconds. Raw candles live inside the chart instance: nothing is put on `window` or stored on DOM nodes.

**Twelve Data is one optional file.** `src/adapters/twelvedata.ts` (8 kB gzipped) is the only code that knows the provider, and it uses the public API above and nothing else:

```js
import { connectTwelveData } from './dist/stockview-twelvedata.js';
const disconnect = connectTwelveData(chart, { apiKey, symbol: 'BTC/USD' });
```

### Test harness

`npm run harness`, or `npm run build:lib` and open any of these from the dev server:

| Page | What it shows |
| --- | --- |
| `/examples/harness.html` | Plain HTML and one script importing only `dist/stockview.js`. Buttons: load 500 candles, start a 1 tick/s feed, duplicate, shuffle, skip 3 minutes, switch timeframe, resize to 400 px and back, destroy, recreate, destroy / recreate × 100. Panels show health counters and resource counts before and after destroy |
| `/examples/embed.html` | The harness inside two iframes (900 px and 390 px), as an embedded view |
| `/examples/twelvedata.html` | `createChart` + `connectTwelveData` with a key you type in (kept in memory only) |

Touch: one finger pans, two fingers pinch-zoom, a long press (300 ms) shows the crosshair and it hides when the finger lifts. The chart sets `touch-action: none` on itself, so the page does not scroll under it.

## Architecture

Three layers with one-way dependencies. Only the top two know a browser exists.

```
                Twelve Data                         Replay feed
        REST /time_series /quote                (seeded simulation,
        WebSocket /quotes/price                  chaos injectors)
                    │                                   │
┌───────────────────▼───────────────────────────────────▼──────────────────┐
│ src/data     DATA LAYER  (no DOM: time, timers, fetch, sockets injected) │
│   rate limiter → REST provider ─┐                                        │
│   one shared socket → feed state machine → dedupe → tick aggregator      │
│   candle store: REST merge, backfill, provenance, health counters  (hub) │
└───────────────────────────────────┬──────────────────────────────────────┘
                                    │ candles, ticks, status
┌───────────────────────────────────▼──────────────────────────────────────┐
│ src/core     ENGINE  (pure functions, no DOM)                            │
│   viewport · price and time scales · layout · indicators                 │
│   detector · similarity · scene builder → flat list of primitives        │
└───────────────────────────────────┬──────────────────────────────────────┘
                                    │ scene (rect, segs, path, text ...)
┌───────────────────────────────────▼──────────────────────────────────────┐
│ src/render   RENDERERS + INPUT          src/app   CHART ENGINE + SHELL   │
│   Canvas 2D (two canvases) · SVG          chart class, panels, plain     │
│   pointer, touch, wheel, keyboard         DOM and CSS                    │
└──────────────────────────────────────────────────────────────────────────┘

src/index.ts               the public library API (data pushed in by the host)
src/adapters/twelvedata.ts the only file that knows Twelve Data
```

The chart reads from a small `ChartSource` interface. The library gives it a `LocalSource` (the host pushes data in); the demo app gives it its `DataHub` (five symbols on one socket, quotes, rate limiter, replay feed with ground truth). Same engine, same renderers, same `destroy()`. The demo app is therefore not built on `connectTwelveData`: the hub does more than one chart needs. The outside-user path is what the harness and `examples/twelvedata.html` exercise.

`npm run check` fails the build if anything in `src/core` or `src/data` names `window`, `document`, Canvas or any other browser API. Because the scene is a plain list of primitives, a renderer only replays it: Canvas and SVG are about 200 lines each, and a Flutter port needs a new renderer and nothing else.

## Design decisions

- **Index-based x-axis.** Candles sit at index positions, not at time positions, so nights, weekends and holidays leave no gaps. The viewport is two numbers (`barSpacing`, `rightOffset`), zoom keeps the candle under the pointer fixed, and prepending older history needs no adjustment because indices count from the right.
- **Two canvases.** Candles, axes and indicators go on a base canvas; crosshair, tooltip and callouts go on an overlay. Moving the mouse redraws only the overlay. Under 3 px per candle only wicks are drawn; under 1 px each pixel column becomes one min-max line, so 10,000+ candles draw in 2 to 4 ms.
- **Ticks into candles, in any order.** Each candle remembers its first and last tick time and its volume counter range, so duplicated, shuffled or late ticks produce the identical candle. The close follows the newest tick by timestamp; ties go by arrival order. Twelve Data stamps live ticks to the whole minute and sends no volume for crypto, so such ticks are never dropped as duplicates.
- **REST wins on merge.** Tick-built candles are provisional. When REST history arrives, closed candles take REST values: more than 0.01% apart is counted as *revised*, a filled hole as *backfilled*. Only the forming candle keeps tick data (widest range, newest close). Provenance is drawn under the time axis and counted in the health panel.
- **Missing intervals are shown, not invented.** If no trade happened in an interval, no candle is made up for it. Candles keep their index spacing, so every time label still names the candle it sits on, and a `//` break mark on the time axis shows where time is missing (on by default for the library; in the app only for markets that never close, where a hole is always a real hole). `health().gaps` counts them.
- **One Disposer per chart.** Every listener, timer, animation frame, observer and socket is registered with it, which is what lets `debugResources()` count them and `destroy()` prove it removed them.
- **One shared socket.** All symbols ride one WebSocket through a state machine (`connecting → live → stale → reconnecting → backfilling → live`) with backoff of 1, 2, 4, 8, 16, 30 s plus jitter. Ticks are held for at most 6 s while REST fills a gap. A socket that is closed seconds after opening (another tab using the key) keeps backing off and says why.
- **Every REST call goes through one rate limiter**: 8 credits per rolling minute (it survives a page reload), a daily cap, a priority queue, and shared in-flight requests. Quotes are cached for 10 minutes.
- **Replay feed as a first-class source.** A hidden second aggregator on the clean stream is the ground truth, so the Chaos lab can prove candles still match after duplicates, shuffles and drops.
- **Honest limitation: the detector is a heuristic.** It compares each candle's return, range and volume with the previous 50 candles and calls a spike that reverts a *suspect print* and one that holds a *confirmed move*. It can be wrong in both directions, which is why every label says "looks like", thresholds are adjustable in Settings, and a suspect candle is only left out of auto-scale, never deleted. The analogs panel is likewise a look at history, not a forecast.
- **Other known limits.** The live feed runs roughly half a minute behind with minute-level timestamps, so feed delay is shown as n/a in live mode. Live stock ticks and a real reconnect against Twelve Data were not observed (tested on a Sunday, crypto only); those paths are covered by the replay feed and unit tests.

## How each requirement is met

| Requirement | Where and how |
| --- | --- |
| No charting library or framework | Zero runtime dependencies; `check-pure` also scans `package.json` for banned libraries |
| Candles, axes, volume pane | `core/scene.ts` builds primitives; `render/canvas.ts` draws them |
| History + live last candle | `data/rest.ts` loads history; `data/aggregator.ts` folds ticks into the forming candle |
| Pan and zoom at the pointer | `core/viewport.ts` (`pan`, `zoomAt`); `render/input.ts` for drag, wheel, pinch, keys |
| Crosshair, OHLC box, last-price pill | Overlay canvas, `buildOverlay` in `core/scene.ts` |
| Timeframes 1m to 1W, range buttons | `chart.setTimeframe`, `chart.setRange`; 1W is derived from 1D |
| Reconnect, backoff, REST backfill | `data/feeds/base.ts` state machine; `hub.runBackfill` |
| Duplicates and out-of-order ticks | `TickDeduper` and the order-independent `applyTick` |
| Clear API: init, history, live updates, resize, destroy | `src/index.ts`; exercised by `examples/harness.html` and `tests/library.test.ts` |
| Works in TS, vanilla JS, embedded views, touch | ESM bundle + `.d.ts`; `examples/embed.html`; pointer events in `render/input.ts` |
| Missing intervals | `gapIndices` in `core/timeScale.ts`; harness *Skip 3 minutes*, Chaos lab *Missing interval* |
| `destroy()` without leaks | `render/track.ts` Disposer; `debugResources()` is all 0 after destroy; a test and the harness do it 100 times |
| Live badge and data health panel | `panels/hud.ts`, fed by `hub.health()` |
| Bad print vs real move | `core/detector.ts` (candle z-scores plus a per-tick guard) |
| Pattern similarity | `core/similarity.ts`, shown by `panels/analogs.ts` |
| Chaos mode with ground truth | `data/feeds/replay.ts` injectors; `replayProvider.groundTruth()` |
| Search, watchlist of 5, price header, stats, trades, insights | `app/main.ts` shell |
| SMA(50), RSI(14), auto / % / log scales | `core/indicators.ts`, `core/priceScale.ts` |
| Provenance markers | Candle `origin` set in `data/candleStore.ts`, drawn under the time axis |
| Second renderer | `render/svg.ts` replays the same scene |
| Fullscreen, saved settings, compare, line chart, trendlines with undo, price alerts | `app/chart.ts`, `app/store.ts` |
| All time in UTC epoch ms; data and engine free of DOM | `scripts/check-pure.ts` and `tsconfig.pure.json` |
| At most 8 credits a minute | `data/rateLimiter.ts`, with tests |

## Features

Candles, volume pane, RSI(14) pane, SMA(50), crosshair with OHLC box, last-price pill, timeframes 1m to 1W, range buttons, auto / % / log scales, line chart toggle, compare overlay, trendlines with undo and redo, price alerts, symbol search, watchlist of 5 with live % change, stats panel with sparkline, key insights, recent trades, fullscreen, saved settings, SVG renderer toggle, `destroy()` with a 100-chart leak test in Settings.

| Input | Action |
| --- | --- |
| drag | pan |
| wheel / pinch | zoom at the pointer |
| ← → + − | pan and zoom |
| double-click | reset view |
| Shift + drag | select a stretch and find analogs |
| Alt + click | price alert at that level |
| Ctrl + Z / Y | undo / redo trendline |
| / | focus search |

## Public API

See *Use it as a library* above for the core calls. The rest of the surface:

```ts
chart.setScaleMode('log');                 // 'auto' | 'percent' | 'log'
chart.setChartType('line');
chart.setRenderer('svg');
chart.addIndicator({ type: 'sma', period: 50 });
chart.pan(-120);                           // pixels
chart.zoomAt(400, 1.2);                    // keep the candle at x = 400 px fixed
chart.resetView();
const analogs = chart.findSimilar({ window: 30, top: 3 });
const off = chart.on('anomaly', (e) => console.log(e));   // returns a remover
```

## Demo script (3 minutes)

1. **Live chart.** Pan, zoom at the pointer, crosshair. Switch 1m → 1D → 1W. Zoom all the way out on 1m: 10,000 candles, frame time in the HUD.
2. **"Would you trust this candle?"** Open *Chaos lab*, set speed 20×, 1m timeframe. Fire **Scam wick**: the candle is flagged *Suspect print* and auto-scale ignores it. Fire **Real move**: flagged *Confirmed*.
3. **Break the feed.** Turn on **Duplicate ticks** and **Shuffle order**, then **Network drop**. The badge goes Reconnecting → Backfilling → Live; the HUD counts duplicates dropped and gaps backfilled; the lab still reads *Candles match ground truth N / N*.
4. **Silent stale feed.** The badge turns amber after a few seconds with no ticks instead of pretending to be live.
5. **View Analysis.** Three historical analogs and what followed.
6. **Library harness.** Open `/examples/harness.html`: load, feed, duplicate, shuffle, skip 3 minutes, resize, destroy. Resource counts go to 0.
7. **Canvas → SVG** in the bottom bar: same engine, different renderer. Then Settings → *Destroy / Recreate × 100*: 100 charts in under a second, nothing left behind.

Useful URL parameters for rehearsal: `?mode=replay&symbol=BTC/USD&tf=1m&speed=20&demo=chaos,scam`.
