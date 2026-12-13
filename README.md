# StockView

A live candlestick chart engine written from scratch in TypeScript on HTML Canvas, fed by Twelve Data.

**The pitch: a live chart that tells you when to trust it.** Every chart draws candles. This one also says when a candle looks wrong, when the feed is stale, which candles were repaired, and proves under deliberate failure that what it draws is correct.

No charting library. No UI framework. Zero runtime dependencies: 51 kB gzipped.

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
```

With no API key the app runs on its built-in **replay feed** (a seeded simulated exchange), so everything works offline. For live data:

```bash
cp .env.example .env     # then set VITE_TWELVE_DATA_KEY=your_key
```

or paste the key in **Settings** in the app (stored in this browser only). The key never goes into git: `.env` is ignored.

| Command | What it does |
| --- | --- |
| `npm run dev` | Dev server |
| `npm test` | 62 unit tests (aggregator, scales, viewport, detector, chaos ground truth, rate limiter) |
| `npm run check` | Purity check + type-check (twice: once with DOM types, once without for `core` and `data`) |
| `npm run build` | Check, then production build to `dist/` |
| `npm run fixtures -- AAPL BTC/USD` | Save real history to `public/fixtures` (set `VITE_FIXTURES=1` to develop on zero credits) |
| `npm run record -- BTC/USD 600` | Record real WebSocket ticks; the replay feed then follows that real price path |

## Architecture

Three layers with one-way dependencies. The data layer and the engine never touch `window`, `document` or Canvas. `npm run check` fails the build if they do.

```
src/data    Twelve Data REST + WebSocket, replay feed, rate limiter, cache, tick aggregator, hub
src/core    Pure functions: viewport, scales, layout, indicators, detector, similarity, scene builder
src/render  Canvas 2D renderer, SVG renderer, pointer/keyboard input
src/app     Chart public API, shell (plain DOM + CSS), panels
```

**The scene is the seam.** `core` turns state into a flat list of drawing primitives (`rect`, `segs`, `path`, `text`, ...). A renderer only replays that list. The Canvas and SVG renderers are each about 200 lines and share nothing but the scene, which is also why a Flutter port needs a new renderer and nothing else: the engine and data layer have no browser in them (time, timers, fetch and sockets are injected through a `Platform` object).

### Data correctness

- **Order-independent aggregation.** Each candle keeps enough bookkeeping (first tick time, last tick time, cumulative-volume min and max) that ticks can arrive duplicated, shuffled or late and the candle comes out identical. Duplicates are dropped by key (`symbol | timestamp | price | day volume`).
- **One socket, shared.** All symbols ride one WebSocket. Twelve Data silently closes older connections, so hot reload closes the old one first.
- **Feed state machine.** `connecting → live → stale → reconnecting → backfilling → live`, with backoff 1, 2, 4, 8, 16, 30 s plus jitter. On reconnect, ticks are buffered while REST fills the gap, then replayed over it. A closed market is never shown as stale.
- **REST is the referee.** When REST history disagrees with a tick-built closed candle by more than 0.01%, REST wins and the candle is marked *revised*. Provenance (live / backfilled / revised) is drawn under the time axis and counted in the HUD.
- **Rate limiter.** A sliding window of 8 credits per rolling 60 seconds and 790 per day, with a priority queue and in-flight request sharing. Every REST call goes through it. If the plan has no streaming, the hub falls back to polling `/price`.

### Rendering

- Index-based viewport (`barSpacing`, `rightOffset`), zoom anchored at the pointer.
- Two canvases: base (candles, axes) and overlay (crosshair, tooltips), so moving the mouse never redraws candles.
- Level of detail: under 3 px per candle draws wicks only; under 1 px merges each pixel column into one min-max line. 10,000 candles build and draw in about 2 ms.
- HiDPI: backing store scaled by `devicePixelRatio`, 1 px lines snapped to device pixels.

### The trust features

- **Bad print vs real move detector.** Z-scores of return, range and volume against the previous 50 candles. A spike that reverts inside its own candle on thin volume is called a *suspect print* and left out of auto-scale; a move that holds or comes with volume is called *confirmed*. Labels say "looks like" because these are heuristics; thresholds are in Settings.
- **Historical analogs.** Pearson correlation of the last N closes against every earlier stretch; the three best non-overlapping matches are drawn with what happened next. Labelled as history, not a forecast. Shift + drag picks your own stretch.
- **Data health HUD.** Feed delay, updates per second, duplicates dropped, late ticks merged, gaps backfilled, candles revised, API credits used, frame time, and a plain verdict.
- **Chaos lab.** The replay feed can duplicate, shuffle, pause, drop the connection, send bad prints and bursts. A hidden second aggregator on the clean stream is the ground truth; the lab shows how many closed candles match it. The target is always 100%.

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

```ts
const chart = createChart(container, { hub, symbol: 'AAPL', timeframe: '1h' });
chart.setSymbol('BTC/USD');
chart.setTimeframe('5m');
chart.setRange('3M');
chart.setScaleMode('log');
chart.addIndicator({ type: 'sma', period: 50 });
chart.setRenderer('svg');
const analogs = chart.findSimilar({ window: 30, top: 3 });
const off = chart.on('anomaly', (e) => console.log(e));   // returns a remover
chart.destroy();                                           // later calls throw "chart destroyed"
```

## Demo script (3 minutes)

1. **Live chart.** Pan, zoom at the pointer, crosshair. Switch 1m → 1D → 1W. Zoom all the way out on 1m: 10,000 candles, frame time in the HUD.
2. **"Would you trust this candle?"** Open *Chaos lab*, set speed 20×, 1m timeframe. Fire **Scam wick**: the candle is flagged *Suspect print* and auto-scale ignores it. Fire **Real move**: flagged *Confirmed*.
3. **Break the feed.** Turn on **Duplicate ticks** and **Shuffle order**, then **Network drop**. The badge goes Reconnecting → Backfilling → Live; the HUD counts duplicates dropped and gaps backfilled; the lab still reads *Candles match ground truth N / N*.
4. **Silent stale feed.** The badge turns amber after a few seconds with no ticks instead of pretending to be live.
5. **View Analysis.** Three historical analogs and what followed.
6. **Canvas → SVG** in the bottom bar: same engine, different renderer. Then Settings → *Create and destroy 100 charts*: nothing left behind.

Useful URL parameters for rehearsal: `?mode=replay&symbol=BTC/USD&tf=1m&speed=20&demo=chaos,scam`.

## Decisions and trade-offs

- **Replay feed as a first-class source**, not a mock. US markets are closed on weekends and a demo must not depend on Wi-Fi. Switching Live → Replay continues from the real candles on screen.
- **Index-based x-axis** (no gaps for nights and weekends) over a time-proportional axis: simpler hit-testing and what traders expect.
- **Regex purity check** rather than an ESLint setup: one small script, no dependencies, plus a second `tsc` pass without DOM types as the real guarantee.
- **1W is derived from 1D** locally to save API credits.
- **Twelve Data stamps live ticks to the whole minute, about 27 s behind real time** (measured on the live WebSocket), and sends no volume for crypto. So minute-stamped ticks are never treated as duplicates (the same price twice in a minute is normal), ties are resolved by arrival order, and the HUD reports the delay as an estimate and says so.
- **One live connection per key.** Twelve Data closes a socket when the same key connects elsewhere, so two tabs kick each other out, and every reconnect costs a backfill credit. A socket that is closed within seconds of opening keeps backing off (up to 30 s) and the app says why. Keep one tab open during the demo.
- **The credit window survives a reload.** The rolling minute is saved, so reloading the page cannot spend past the limit.
- **Fixtures first, API second.** With `VITE_FIXTURES=1`, a symbol with no saved fixture falls through to the live API when a key is present.
- **Rate limiter is set for the free plan** (8 credits a minute) even on a larger plan: slower first load of a full watchlist, but it can never trip the limit on stage.
