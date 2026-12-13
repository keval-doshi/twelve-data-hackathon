// Data health HUD: the live badge expands into a panel that answers
// "can I trust this chart right now?"
import type { FeedState } from '../../core/types';
import type { HubHealth } from '../../data/hub';
import type { App } from '../context';
import { $ } from '../browser';

const LABEL: Record<FeedState, string> = {
  idle: 'Offline',
  connecting: 'Connecting',
  live: 'Live',
  stale: 'Stale',
  reconnecting: 'Reconnecting',
  backfilling: 'Backfilling',
  closed: 'Market closed',
};

export function initHud(app: App, badge: HTMLElement, panel: HTMLElement) {
  let open = false;
  panel.innerHTML = `
    <h3>Data health</h3>
    <div class="sub" data-k="sub"></div>
    <dl class="hud-grid">
      <dt>State</dt><dd data-k="state"></dd>
      <dt>Feed delay (median of 50)</dt><dd data-k="delay"></dd>
      <dt>Updates per second</dt><dd data-k="ups"></dd>
      <div class="hud-sep"></div>
      <dt>Duplicates dropped</dt><dd data-k="dupes"></dd>
      <dt>Late ticks merged</dt><dd data-k="late"></dd>
      <dt>Ticks too old</dt><dd data-k="old"></dd>
      <dt>Gaps backfilled (candles)</dt><dd data-k="gaps"></dd>
      <dt>Candles revised by REST</dt><dd data-k="revised"></dd>
      <dt>Tick candles confirmed by REST</dt><dd data-k="confirmed"></dd>
      <div class="hud-sep"></div>
      <dt>API credits this minute</dt><dd data-k="cmin"></dd>
      <dt>API credits today</dt><dd data-k="cday"></dd>
      <div class="hud-sep"></div>
      <dt>Last frame</dt><dd data-k="frame"></dd>
      <dt>Candles loaded / on screen</dt><dd data-k="candles"></dd>
      <dt>Renderer</dt><dd data-k="renderer"></dd>
    </dl>
    <div class="verdict" data-k="verdict"></div>`;
  const set = (k: string, v: string) => {
    const node = panel.querySelector<HTMLElement>(`[data-k="${k}"]`);
    if (node && node.textContent !== v) node.textContent = v;
  };
  const toggle = (v?: boolean) => {
    open = v ?? !open;
    panel.hidden = !open;
    badge.setAttribute('aria-expanded', String(open));
  };
  badge.addEventListener('click', () => toggle());
  document.addEventListener('pointerdown', (e) => {
    if (open && !panel.contains(e.target as Node) && !badge.contains(e.target as Node)) toggle(false);
  });

  const lbl = $('.label', badge);
  const rate = $('.rate', badge);

  function refresh(): void {
    const sym = app.settings.symbol;
    const h: HubHealth = app.hub.health(sym);
    const st = h.status;
    const now = Date.now();
    const secs = Math.max(0, Math.round((now - st.since) / 1000));
    const replay = h.mode === 'replay';

    // badge
    badge.className = 'badge st-' + st.state;
    let text = LABEL[st.state];
    let sub = '';
    if (st.state === 'live') sub = st.detail === 'polling' ? 'REST polling' : `${h.updatesPerSec >= 10 ? Math.round(h.updatesPerSec) : +h.updatesPerSec.toFixed(1)} update${h.updatesPerSec === 1 ? '' : 's'}/sec`;
    else if (st.state === 'stale') sub = `no tick for ${secs + (replay ? 4 : 15)} s`;
    else if (st.state === 'reconnecting') sub = `attempt ${st.attempt ?? 1}, retry in ${Math.max(0, Math.ceil(((st.retryAt ?? now) - now) / 1000))} s`;
    else if (st.state === 'backfilling') sub = 'filling the gap from REST';
    else if (st.state === 'closed') sub = 'last official candles';
    else if (st.state === 'idle') {
      text = st.detail === 'fixtures' ? 'Fixtures' : 'Offline';
      sub = st.detail === 'fixtures' ? 'saved JSON, no stream' : 'no API key';
    }
    if (replay) text = 'Replay · ' + text;
    if (lbl.textContent !== text) lbl.textContent = text;
    if (rate.textContent !== sub) rate.textContent = sub;
    if (!open) return;

    const s = app.chart.stats();
    set('sub', `${sym} · ${replay ? 'replay feed (simulated exchange)' : 'Twelve Data WebSocket + REST'}`);
    set('state', sub ? `${LABEL[st.state]} (${sub})` : LABEL[st.state]);
    set('delay', h.delayMs === null ? '–' : h.delayApprox ? `about ${Math.round(h.delayMs / 1000)} s (minute-stamped ticks)` : `${Math.round(h.delayMs)} ms`);
    set('ups', h.updatesPerSec.toFixed(1));
    set('dupes', String(h.duplicates));
    set('late', String(h.late));
    set('old', String(h.tooOld));
    set('gaps', String(h.gapsBackfilled));
    set('revised', String(h.revised));
    set('confirmed', String(h.confirmed));
    set('cmin', replay ? '0 / 8 (replay spends none)' : `${h.credits.minute} / ${h.credits.perMinute}${h.credits.queued ? ` (+${h.credits.queued} queued)` : ''}`);
    set('cday', replay ? '0 / 800' : `${h.credits.day} / ${h.credits.perDay}${h.credits.dayBlocked ? ' (budget reached)' : ''}`);
    set('frame', `${s.frameMs.toFixed(1)} ms (build ${s.buildMs.toFixed(1)}, draw ${s.drawMs.toFixed(1)})`);
    set('candles', `${s.candles.toLocaleString('en-US')} / ${s.visible.toLocaleString('en-US')}`);
    set('renderer', s.renderer === 'svg' ? 'SVG (same scene)' : 'Canvas 2D');

    const v = panel.querySelector<HTMLElement>('[data-k="verdict"]')!;
    let cls = 'ok';
    let msg = 'Trust it: ticks are flowing and every candle is accounted for.';
    if (st.state === 'stale') {
      cls = 'warn';
      msg = 'Careful: the feed has gone quiet. The last candle may be out of date.';
    } else if (st.state === 'reconnecting') {
      cls = 'bad';
      msg = 'Do not trust the last candles: the connection is down. A backfill will run on reconnect.';
    } else if (st.state === 'backfilling') {
      cls = 'warn';
      msg = 'Almost: fetching the candles missed during the gap.';
    } else if (st.state === 'closed') {
      msg = 'Market closed: these are the last official candles. No ticks are expected.';
    } else if (st.state === 'idle' || st.state === 'connecting') {
      cls = 'warn';
      msg = st.state === 'connecting' ? 'Connecting to the feed.' : 'No live stream: showing history only.';
    } else if (h.delayMs !== null && h.delayMs > 5000 && !replay) {
      cls = h.delayApprox && h.delayMs < 90_000 ? 'ok' : 'warn';
      msg = h.delayApprox
        ? `Trust it, with one caveat: this feed runs about ${Math.round(h.delayMs / 1000)} s behind real time and stamps ticks to the minute.`
        : `Live, but ticks arrive about ${Math.round(h.delayMs / 1000)} s after they happen.`;
    }
    v.className = 'verdict ' + cls;
    if (v.textContent !== msg) v.textContent = msg;
  }

  return { refresh, toggle };
}
