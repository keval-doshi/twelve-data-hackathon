// Saves real Twelve Data history as JSON fixtures so development and the demo cost no credits.
//   npm run fixtures -- AAPL BTC/USD
// Then set VITE_FIXTURES=1 in .env and the app reads public/fixtures instead of calling REST.
// Paced at one request every 8 seconds: 8 credits per minute is the free plan limit.
import { mkdir, writeFile } from 'node:fs/promises';

const key = process.env.VITE_TWELVE_DATA_KEY ?? process.env.VITE_TWELVEDATA_KEY;
if (!key) {
  console.error('Set VITE_TWELVE_DATA_KEY in .env first.');
  process.exit(1);
}
const symbols = process.argv.slice(2).length ? process.argv.slice(2) : ['AAPL', 'BTC/USD'];
const intervals = ['1min', '5min', '15min', '1h', '1day'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await mkdir('public/fixtures', { recursive: true });
let first = true;
for (const symbol of symbols) {
  for (const interval of intervals) {
    if (!first) await sleep(8000);
    first = false;
    const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${interval}&outputsize=5000&order=asc&timezone=UTC&apikey=${key}`;
    const res = await fetch(url);
    const body = await res.json();
    if (body.status === 'error' || !Array.isArray(body.values)) {
      console.error(`${symbol} ${interval}: ${body.message ?? 'no values'}`);
      continue;
    }
    const file = `public/fixtures/${symbol.replace(/\//g, '-')}_${interval}.json`;
    await writeFile(file, JSON.stringify(body));
    console.log(`${file}: ${body.values.length} candles`);
  }
}
