// "When did this happen before?" The three most similar past stretches and what followed each.
// The picture is drawn by our own engine: a scene of primitives replayed on a canvas.
import { TF_MS } from '../../core/types';
import { fmtFull, formatPct } from '../../core/format';
import { ANALOG_COLORS, buildAnalogScene } from '../../core/miniScenes';
import { paintScene } from '../../render/canvas';
import type { AnalogView } from '../chart';
import { openModal, type App } from '../context';
import { el } from '../browser';

let current: { close(): void } | null = null;

export function openAnalogs(app: App, range?: { from: number; to: number }): void {
  current?.close();
  let len = 30;
  let focus: number | null = null;
  let view: AnalogView | null = null;
  const modal = openModal('Historical analogs — not a forecast', { side: true, onClose: () => (current = null) });
  current = modal;
  const body = modal.body;
  body.innerHTML = `
    <p class="an-note" data-k="note"></p>
    <div class="inline" style="margin-bottom:10px" data-k="lens">
      <span class="muted">Pattern length</span>
      <div class="seg"><button data-len="20">20</button><button data-len="30">30</button><button data-len="60">60</button></div>
      <span class="muted" style="margin-left:auto">Shift + drag on the chart to pick your own stretch</span>
    </div>
    <canvas class="an-canvas"></canvas>
    <div data-k="rows" style="margin-top:8px"></div>
    <div class="an-sum" data-k="sum"></div>`;
  const canvas = body.querySelector('canvas')!;
  const rows = body.querySelector<HTMLElement>('[data-k="rows"]')!;
  const sum = body.querySelector<HTMLElement>('[data-k="sum"]')!;
  const note = body.querySelector<HTMLElement>('[data-k="note"]')!;
  const lens = body.querySelector<HTMLElement>('[data-k="lens"]')!;

  const paint = () => {
    if (!view) return;
    const w = canvas.clientWidth || 560;
    const h = canvas.clientHeight || 230;
    paintScene(canvas, buildAnalogScene(view, { width: w, height: h }, focus), w, h);
  };

  const run = () => {
    view = app.chart.findSimilar(range ? { range, top: 3 } : { window: len, top: 3 });
    lens.querySelectorAll<HTMLElement>('[data-len]').forEach((b) => b.classList.toggle('on', !range && +b.dataset.len! === len));
    rows.innerHTML = '';
    if (!view || !view.matches.length) {
      note.textContent = 'Not enough loaded history to search yet. Scroll left to load more, or pick a finer timeframe.';
      sum.textContent = '';
      return;
    }
    const intraday = TF_MS[view.timeframe] < TF_MS['1D'];
    const st = app.chart.getState();
    note.textContent = `The ${range ? 'selected' : 'last'} ${view.qLen} candles of ${view.symbol} (${view.timeframe}, bold line) compared by shape with every stretch of the ${st.candles.length.toLocaleString(
      'en-US',
    )} candles loaded. Price level is ignored. Dashed lines show what followed each match.`;
    view.matches.forEach((m, i) => {
      const row = el('button', 'an-row');
      const then = m.afterPct;
      row.innerHTML = `<i style="background:${ANALOG_COLORS[i]}"></i><span class="when"></span><span class="sim"></span><span class="then ${then === null ? '' : then >= 0 ? 'up' : 'down'}"></span>`;
      row.querySelector('.when')!.textContent = `${fmtFull(view!.times[i].t1, intraday)} → ${fmtFull(view!.times[i].t2, intraday)}`;
      row.querySelector('.sim')!.textContent = `${(Math.max(0, m.score) * 100).toFixed(1)}% similar`;
      row.querySelector('.then')!.textContent = then === null ? '–' : `then ${formatPct(then)}`;
      row.title = 'Jump to this stretch on the chart';
      row.addEventListener('mouseenter', () => {
        focus = i;
        paint();
      });
      row.addEventListener('mouseleave', () => {
        focus = null;
        paint();
      });
      row.addEventListener('click', () => app.chart.goTo(view!.times[i].t1, view!.times[i].t2, `match ${i + 1} · ${(m.score * 100).toFixed(0)}% similar`));
      rows.appendChild(row);
    });
    const moves = view.matches.map((m) => m.afterPct).filter((v): v is number => v !== null);
    const ups = moves.filter((v) => v > 0).length;
    const sorted = moves.slice().sort((a, b) => a - b);
    const median = sorted.length ? sorted[sorted.length >> 1] : 0;
    sum.textContent = moves.length
      ? `After the ${moves.length} closest matches, price was higher ${ups} time${ups === 1 ? '' : 's'} and lower ${moves.length - ups} over the next ${view.horizon} candles (median ${formatPct(
          median,
        )}). Three past cases are a look at history, not a prediction.`
      : '';
    paint();
  };

  lens.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLElement>('[data-len]');
    if (!b) return;
    len = +b.dataset.len!;
    range = undefined;
    run();
  });
  run();
  requestAnimationFrame(paint); // the canvas has its real size once the modal is laid out
}
