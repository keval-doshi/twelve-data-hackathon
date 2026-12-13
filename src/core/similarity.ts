// Special feature 2: "when did this happen before?"
// Slide a stretch over all loaded history, score each position with Pearson correlation
// against the query (z-scored closes, so shape matters and price level does not).

export interface AnalogMatch {
  start: number; // index of the first candle of the match
  end: number; // index of the last candle of the match
  score: number; // Pearson r, 1 = identical shape
  shape: number[]; // closes of the matched stretch
  after: number[]; // closes of the candles that followed
  afterPct: number | null; // move over those candles, in percent
}

export interface AnalogResult {
  qStart: number;
  qLen: number;
  horizon: number;
  query: number[];
  matches: AnalogMatch[];
}

export interface SimilarOptions {
  len: number; // candles in the pattern
  top: number;
  horizon?: number;
  qStart?: number; // default: the last `len` candles
}

export function findSimilar(closes: ArrayLike<number>, opts: SimilarOptions): AnalogResult {
  const n = closes.length;
  const w = Math.max(3, Math.min(opts.len, n));
  const horizon = opts.horizon ?? 15;
  const qStart = Math.max(0, Math.min(opts.qStart ?? n - w, n - w));
  const query: number[] = [];
  for (let i = 0; i < w; i++) query.push(closes[qStart + i]);
  const result: AnalogResult = { qStart, qLen: w, horizon, query, matches: [] };

  // z-score the query once
  let qm = 0;
  for (const v of query) qm += v;
  qm /= w;
  let qss = 0;
  const qz = new Float64Array(w);
  for (let i = 0; i < w; i++) {
    qz[i] = query[i] - qm;
    qss += qz[i] * qz[i];
  }
  if (qss <= 0) return result;

  const scores: { s: number; r: number }[] = [];
  for (let s = 0; s + w <= n; s++) {
    if (Math.abs(s - qStart) < w) continue; // at least one stretch away from the query
    if (s + w >= n) continue; // must have at least one candle after it
    let mean = 0;
    for (let i = 0; i < w; i++) mean += closes[s + i];
    mean /= w;
    let dot = 0;
    let ss = 0;
    for (let i = 0; i < w; i++) {
      const d = closes[s + i] - mean;
      dot += d * qz[i];
      ss += d * d;
    }
    if (ss <= 0) continue;
    scores.push({ s, r: dot / Math.sqrt(ss * qss) });
  }
  scores.sort((a, b) => b.r - a.r);

  const picked: number[] = [];
  for (const cand of scores) {
    if (picked.length >= opts.top) break;
    if (picked.some((p) => Math.abs(p - cand.s) < w)) continue; // at least one stretch apart
    picked.push(cand.s);
    const end = cand.s + w - 1;
    const after: number[] = [];
    const shape: number[] = [];
    for (let i = cand.s; i <= end; i++) shape.push(closes[i]);
    for (let i = end + 1; i < n && after.length < horizon; i++) after.push(closes[i]);
    result.matches.push({
      start: cand.s,
      end,
      score: cand.r,
      shape,
      after,
      afterPct: after.length ? (after[after.length - 1] / closes[end] - 1) * 100 : null,
    });
  }
  return result;
}
