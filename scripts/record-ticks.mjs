// Records real WebSocket ticks to public/fixtures/ticks.json. The replay feed then follows
// this real price path instead of its simulated one.
//   npm run record -- BTC/USD 600      (symbol, seconds)
// Uses one WebSocket connection: close the app first, because Twelve Data drops older connections.
import { mkdir, writeFile } from 'node:fs/promises';

const key = process.env.VITE_TWELVE_DATA_KEY ?? process.env.VITE_TWELVEDATA_KEY;
if (!key) {
  console.error('Set VITE_TWELVE_DATA_KEY in .env first.');
  process.exit(1);
}
const symbol = process.argv[2] ?? 'BTC/USD';
const seconds = Number(process.argv[3] ?? 600);
const ticks = [];

const ws = new WebSocket(`wss://ws.twelvedata.com/v1/quotes/price?apikey=${key}`);
let beat;
ws.onopen = () => {
  ws.send(JSON.stringify({ action: 'subscribe', params: { symbols: symbol } }));
  beat = setInterval(() => ws.send(JSON.stringify({ action: 'heartbeat' })), 10_000);
  console.log(`Recording ${symbol} for ${seconds} s...`);
};
ws.onmessage = (m) => {
  const d = JSON.parse(String(m.data));
  if (d.event === 'price') {
    ticks.push({ ts: d.timestamp * 1000, price: Number(d.price), dayVolume: d.day_volume });
    if (ticks.length % 25 === 0) console.log(`${ticks.length} ticks`);
  } else if (d.event === 'subscribe-status' && d.fails?.length) {
    console.error('Subscribe failed (is this symbol on your plan?):', JSON.stringify(d.fails));
  }
};
ws.onerror = () => console.error('WebSocket error');

setTimeout(async () => {
  clearInterval(beat);
  ws.close();
  await mkdir('public/fixtures', { recursive: true });
  await writeFile('public/fixtures/ticks.json', JSON.stringify({ symbol, ticks }));
  console.log(`Saved ${ticks.length} ticks to public/fixtures/ticks.json`);
  process.exit(0);
}, seconds * 1000);
