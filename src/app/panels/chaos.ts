// Chaos lab: break the replay feed on purpose, then prove the chart still came out right
// against a hidden ground-truth aggregator. One button per real-world incident.
import { TF_MS } from '../../core/types';
import type { App } from '../context';
import { icons } from '../browser';

interface Preset {
  id: string;
  label: string;
  title: string;
  run(app: App): string;
}

const PRESETS: Preset[] = [
  {
    id: 'burst',
    label: 'Open-bell burst',
    title: 'Charts freezing at the open (Sierra Chart, thinkorswim reports): 500 ticks in 1 s',
    run: (app) => {
      app.hub.replay?.burst(500);
      return '500 ticks in one second. Watch the frame time in the health panel.';
    },
  },
  {
    id: 'stale',
    label: 'Silent stale feed',
    title: 'TradingView data stopped updating for an IG feed: the socket stays open but nothing arrives',
    run: (app) => {
      app.hub.replay?.setChaos({ paused: true });
      return 'Feed silenced. Badge goes Stale, then a forced reconnect and backfill.';
    },
  },
  {
    id: 'wrong',
    label: 'Wrong price shown',
    title: "Robinhood's crypto display error: the feed shows a price 4.5% off for a while",
    run: (app) => {
      app.hub.replay?.wrongPrice(-0.045, 36);
      return 'Feed is showing a price 4.5% too low. It will be flagged, then revised by REST.';
    },
  },
  {
    id: 'scam',
    label: 'Scam wick',
    title: 'Binance.US 87% wick: one wild print, then straight back',
    run: (app) => {
      app.hub.replay?.badPrint(app.settings.symbol, -0.08);
      return 'One tick printed 8% low. Suspect print: the scale does not jump.';
    },
  },
  {
    id: 'drop',
    label: 'Network drop',
    title: 'Any disconnect: reconnect with backoff, backfill, gap counted',
    run: (app) => {
      app.hub.replay?.drop(4500);
      return 'Connection dropped. Reconnecting → Backfilling → Live.';
    },
  },
  {
    id: 'gap',
    label: 'Missing interval',
    title: 'Three intervals with no trades at all: no candles are invented, the time axis marks the gap',
    run: (app) => {
      app.hub.replay?.skip(3 * TF_MS[app.chart.getState().timeframe]);
      return 'Three intervals skipped. Candles keep their spacing; a break mark on the time axis shows the missing time.';
    },
  },
  {
    id: 'dupshuffle',
    label: 'Duplicates + shuffle',
    title: 'Messages repeated or out of order: counters rise, candles still match',
    run: (app) => {
      app.hub.replay?.setChaos({ duplicates: true, shuffle: true });
      return '20% duplicates, order shuffled in 5-tick windows. Counters rise, candles still match.';
    },
  },
  {
    id: 'real',
    label: 'Real move',
    title: 'A genuine 2.5% move with heavy volume behind it',
    run: (app) => {
      app.hub.replay?.realMove(app.settings.symbol, 0.025);
      return 'A genuine +2.5% move on 6x volume. The detector should call it confirmed.';
    },
  },
];

export function initChaos(app: App, panel: HTMLElement, button: HTMLElement) {
  let open = false;
  panel.innerHTML = `
    <div class="chaos-head">
      <div>
        <h3>${icons.flask} Chaos lab</h3>
        <div class="sub">Break the feed on purpose. Ground truth is a hidden second aggregator on the clean stream.</div>
      </div>
      <button class="icon-btn" data-a="close" aria-label="Close chaos lab">${icons.close}</button>
    </div>
    <div class="row"><span class="lbl">Speed</span>
      <div class="seg" data-a="speed"><button data-v="1">1×</button><button data-v="5">5×</button><button data-v="20">20×</button></div>
    </div>
    <div class="row"><span class="lbl">Faults</span>
      <button class="btn small" data-t="duplicates" title="20% of ticks are delivered twice">Duplicate ticks</button>
      <button class="btn small" data-t="shuffle" title="Ticks are reordered within a 5-tick window">Shuffle order</button>
      <button class="btn small" data-t="paused" title="The socket stays open but no ticks arrive">Pause feed</button>
    </div>
    <div class="row"><span class="lbl">Inject</span>
      <button class="btn small" data-i="drop">Drop connection</button>
      <button class="btn small" data-i="scam">Bad print</button>
      <button class="btn small" data-i="burst">Burst 500</button>
    </div>
    <div class="row"><span class="lbl">Incidents</span>
      ${PRESETS.map((p) => `<button class="preset" data-p="${p.id}" title="${p.title}">${p.label}</button>`).join('')}
    </div>
    <div class="truth idle" data-k="truth">Switch to Replay to use the chaos lab.</div>
    <div class="sub" data-k="note" style="margin:8px 0 0"></div>`;

  const truth = panel.querySelector<HTMLElement>('[data-k="truth"]')!;
  const note = panel.querySelector<HTMLElement>('[data-k="note"]')!;

  const toggle = (v?: boolean) => {
    open = v ?? !open;
    panel.hidden = !open;
    button.classList.toggle('on', open);
    if (open) refresh();
  };  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && open) toggle(false);
  });

  button.addEventListener('click', () => {
    if (app.hub.mode !== 'replay') {
      app.toast('Chaos lab runs on the replay feed. Switch to Replay first.', 'info');
      return;
    }
    toggle();
  });

  const fire = (id: string, src: HTMLElement) => {
    const replay = app.hub.replay;
    if (!replay) return;
    const p = PRESETS.find((q) => q.id === id);
    if (!p) return;
    note.textContent = p.run(app);
    src.classList.add('fired');
    setTimeout(() => src.classList.remove('fired'), 900);
    refresh();
  };

  panel.addEventListener('click', (e) => {
    const t = (e.target as HTMLElement).closest<HTMLElement>('button');
    if (!t) return;
    const replay = app.hub.replay;
    if (t.dataset.a === 'close') return toggle(false);
    if (!replay) return;
    if (t.dataset.v) {
      replay.speed = +t.dataset.v;
      note.textContent = `Replay speed ${t.dataset.v}×: a 1-minute candle forms every ${Math.round(60 / +t.dataset.v)} s.`;
    } else if (t.dataset.t) {
      const key = t.dataset.t as 'duplicates' | 'shuffle' | 'paused';
      replay.setChaos({ [key]: !replay.chaos[key] });
    } else if (t.dataset.i) fire(t.dataset.i, t);
    else if (t.dataset.p) fire(t.dataset.p, t);
    refresh();
  });

  function refresh(): void {
    if (!open) return;
    const replay = app.hub.replay;
    if (!replay) {
      truth.className = 'truth idle';
      truth.textContent = 'Switch to Replay to use the chaos lab.';
      return;
    }
    panel.querySelectorAll<HTMLElement>('[data-a="speed"] button').forEach((b) => b.classList.toggle('on', +b.dataset.v! === replay.speed));
    panel.querySelectorAll<HTMLElement>('[data-t]').forEach((b) => b.classList.toggle('on', replay.chaos[b.dataset.t as 'duplicates']));
    const st = app.chart.getState();
    const r = app.hub.groundTruth(st.symbol, st.timeframe);
    if (!r || r.total === 0) {
      truth.className = 'truth idle';
      truth.innerHTML = `Ground truth: waiting for the first ${st.timeframe} candle to close<small>Tip: set speed to 20× and use the 1m timeframe.</small>`;
      return;
    }
    const ok = r.matched === r.total;
    truth.className = 'truth ' + (ok ? 'ok' : 'bad');
    const head = `Candles match ground truth: ${r.matched} / ${r.total}`;
    const state = app.hub.status(st.symbol).state;
    const tail = ok
      ? 'Every closed candle since the replay began equals the clean record (O, H, L, C and volume).'
      : `${r.mismatches.slice(0, 3).join(' · ')}${r.mismatches.length > 3 ? ` · +${r.mismatches.length - 3} more` : ''}${
          state === 'live' ? '' : ' (expected while ' + state + ': a backfill will repair it)'
        }`;
    truth.innerHTML = `${head} ${ok ? '✓' : '✗'}<small></small>`;
    truth.querySelector('small')!.textContent = tail;
  }

  return { refresh, toggle, fire: (id: string) => PRESETS.find((p) => p.id === id)?.run(app) };
}
