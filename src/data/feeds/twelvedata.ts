// Twelve Data WebSocket feed: one shared connection, heartbeat every 10 s, reconnect with backoff.
// wss://ws.twelvedata.com/v1/quotes/price?apikey=...
import type { Platform, WSLike } from '../platform';
import { every } from '../platform';
import { BaseFeed, type FeedOpts } from './base';

export interface SubscribeInfo {
  ok: string[];
  fails: string[];
  error?: string;
}

interface WsMessage {
  event?: string;
  symbol?: string;
  timestamp?: number;
  price?: number;
  day_volume?: number;
  status?: string;
  message?: string;
  success?: { symbol: string }[];
  fails?: { symbol: string }[] | null;
}

export class TwelveDataFeed extends BaseFeed {
  private ws: WSLike | null = null;
  private gen = 0; // guards against events from a socket we already replaced
  private stopHeartbeat: (() => void) | null = null;
  private lastMsgAt = 0;
  private up = false;
  onInfo: (info: SubscribeInfo) => void = () => {};

  constructor(
    p: Platform,
    o: FeedOpts,
    private url: string,
  ) {
    super(p, o);
  }

  protected open(): void {
    const gen = ++this.gen;
    let ws: WSLike;
    try {
      ws = this.p.createSocket(this.url);
    } catch {
      this.p.setTimeout(() => gen === this.gen && this.dropped('could not open socket'), 0);
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (gen !== this.gen) return;
      this.lastMsgAt = this.p.now();
      this.up = true;
      // One subscribe with every watched symbol.
      if (this.symbols.size) this.send({ action: 'subscribe', params: { symbols: Array.from(this.symbols).join(',') } });
      this.stopHeartbeat?.();
      this.stopHeartbeat = every(this.p, 10_000, () => this.heartbeat());
      this.opened();
    };
    ws.onmessage = (e) => {
      if (gen !== this.gen) return;
      this.lastMsgAt = this.p.now();
      let m: WsMessage;
      try {
        m = JSON.parse(String(e.data)) as WsMessage;
      } catch {
        return;
      }
      if (m.event === 'price' && m.symbol && typeof m.price === 'number' && typeof m.timestamp === 'number') {
        this.emitTick({
          symbol: m.symbol,
          ts: m.timestamp * 1000, // UNIX seconds -> UTC ms
          price: m.price,
          dayVolume: typeof m.day_volume === 'number' ? m.day_volume : undefined,
          receivedAt: this.lastMsgAt,
        });
      } else if (m.event === 'subscribe-status') {
        this.onInfo({ ok: (m.success ?? []).map((s) => s.symbol), fails: (m.fails ?? []).map((s) => s.symbol) });
      } else if (m.status === 'error' && m.message) {
        this.onInfo({ ok: [], fails: [], error: m.message });
      }
    };
    ws.onclose = () => {
      if (gen !== this.gen) return;
      this.ws = null;
      this.dropped('socket closed');
    };
    ws.onerror = () => {
      if (gen !== this.gen) return;
      this.dropped('socket error');
    };
  }

  protected shutdown(): void {
    this.gen++;
    this.up = false;
    this.stopHeartbeat?.();
    this.stopHeartbeat = null;
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onopen = ws.onclose = ws.onerror = ws.onmessage = null;
      try {
        ws.close();
      } catch {
        /* already closed */
      }
    }
  }

  protected sendSubscribe(symbols: string[]): void {
    this.send({ action: 'subscribe', params: { symbols: symbols.join(',') } });
  }

  protected sendUnsubscribe(symbols: string[]): void {
    this.send({ action: 'unsubscribe', params: { symbols: symbols.join(',') } });
  }

  /** Is the socket currently open? (For the leak test.) */
  isOpen(): boolean {
    return this.ws !== null && this.up;
  }

  nudge(): void {
    // Background tabs throttle timers, so the heartbeat may be overdue: check it now.
    if (this.ws && this.p.now() - this.lastMsgAt > 25_000) this.dropped('heartbeat overdue after tab sleep');
    else super.nudge();
  }

  private heartbeat(): void {
    if (!this.ws) return;
    if (this.p.now() - this.lastMsgAt > 25_000) {
      this.dropped('heartbeat failed');
      return;
    }
    this.send({ action: 'heartbeat' });
  }

  private send(obj: unknown): void {
    if (!this.ws || !this.up) return;
    try {
      this.ws.send(JSON.stringify(obj));
    } catch {
      /* the close handler will reconnect */
    }
  }
}
