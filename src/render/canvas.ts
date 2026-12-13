// Canvas renderer: replays a Scene on two stacked canvases. It computes no prices and no times.
// Base (grid, candles, volume, indicators, axes) repaints only when data or the viewport change;
// the overlay (crosshair, pills, tooltip, callout) repaints on every pointer move and is cheap.
import type { Prim } from '../core/types';
import { FONT, type Renderer } from './track';

/** Replay drawing commands. Thin lines and rects are snapped to device pixels so they stay crisp on any DPR. */
export function drawPrims(ctx: CanvasRenderingContext2D, prims: Prim[], dpr: number): void {
  const snap = (v: number) => Math.round(v * dpr) / dpr;
  const lineW = (w: number) => Math.max(1, Math.round(w * dpr)) / dpr;
  const off = (w: number) => (Math.round(w * dpr) % 2 ? 0.5 / dpr : 0); // odd device widths sit on half-pixels
  let clips = 0;
  for (const p of prims) {
    switch (p.k) {
      case 'rect': {
        if (p.r) {
          const r = Math.min(p.r, p.w / 2, p.h / 2);
          const x = snap(p.x) + (p.stroke ? 0.5 / dpr : 0);
          const y = snap(p.y) + (p.stroke ? 0.5 / dpr : 0);
          const w = Math.max(0, snap(p.w));
          const h = Math.max(0, snap(p.h));
          ctx.beginPath();
          ctx.moveTo(x + r, y);
          ctx.arcTo(x + w, y, x + w, y + h, r);
          ctx.arcTo(x + w, y + h, x, y + h, r);
          ctx.arcTo(x, y + h, x, y, r);
          ctx.arcTo(x, y, x + w, y, r);
          ctx.closePath();
          if (p.fill) {
            ctx.fillStyle = p.fill;
            ctx.fill();
          }
          if (p.stroke) {
            ctx.strokeStyle = p.stroke;
            ctx.lineWidth = 1 / dpr < 0.75 ? lineW(1) : 1;
            ctx.stroke();
          }
        } else {
          const x = snap(p.x);
          const y = snap(p.y);
          const w = snap(p.x + p.w) - x;
          const h = snap(p.y + p.h) - y;
          if (p.fill) {
            ctx.fillStyle = p.fill;
            ctx.fillRect(x, y, w, h);
          }
          if (p.stroke) {
            ctx.strokeStyle = p.stroke;
            ctx.lineWidth = lineW(1);
            ctx.strokeRect(x + off(1), y + off(1), w, h);
          }
        }
        break;
      }
      case 'rects': {
        // One path, one fill: this is the batching that keeps 10,000 candles cheap.
        const d = p.d;
        ctx.fillStyle = p.fill;
        ctx.beginPath();
        const min = 1 / dpr;
        for (let i = 0; i < d.length; i += 4) {
          const x = snap(d[i]);
          const y = snap(d[i + 1]);
          ctx.rect(x, y, Math.max(min, snap(d[i] + d[i + 2]) - x), Math.max(min, snap(d[i + 1] + d[i + 3]) - y));
        }
        ctx.fill();
        break;
      }
      case 'line':
      case 'segs': {
        const w = lineW(p.width ?? 1);
        const o = off(p.width ?? 1);
        ctx.strokeStyle = p.stroke;
        ctx.lineWidth = w;
        if (p.dash) ctx.setLineDash(p.dash);
        ctx.beginPath();
        const d = p.k === 'line' ? [p.x1, p.y1, p.x2, p.y2] : p.d;
        for (let i = 0; i < d.length; i += 4) {
          let x1 = d[i];
          let y1 = d[i + 1];
          let x2 = d[i + 2];
          let y2 = d[i + 3];
          if (x1 === x2) {
            x1 = x2 = snap(x1) + o;
            y1 = snap(y1);
            y2 = snap(y2);
          } else if (y1 === y2) {
            y1 = y2 = snap(y1) + o;
            x1 = snap(x1);
            x2 = snap(x2);
          }
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
        }
        ctx.stroke();
        if (p.dash) ctx.setLineDash([]);
        break;
      }
      case 'path': {
        const pts = p.pts;
        if (pts.length < 4) break;
        ctx.beginPath();
        ctx.moveTo(pts[0], pts[1]);
        for (let i = 2; i < pts.length; i += 2) ctx.lineTo(pts[i], pts[i + 1]);
        if (p.close) ctx.closePath();
        if (p.fill) {
          ctx.fillStyle = p.fill;
          ctx.fill();
        }
        if (p.stroke) {
          ctx.strokeStyle = p.stroke;
          ctx.lineWidth = p.width ?? 1;
          ctx.lineJoin = 'round';
          ctx.lineCap = 'round';
          if (p.dash) ctx.setLineDash(p.dash);
          ctx.stroke();
          if (p.dash) ctx.setLineDash([]);
        }
        break;
      }
      case 'text': {
        ctx.font = `${p.weight ?? 400} ${p.size ?? 12}px ${FONT}`;
        ctx.fillStyle = p.color;
        ctx.textAlign = p.align;
        ctx.textBaseline = p.base ?? 'middle';
        ctx.fillText(p.s, p.x, p.y);
        break;
      }
      case 'circle': {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
        if (p.fill) {
          ctx.fillStyle = p.fill;
          ctx.fill();
        }
        if (p.stroke) {
          ctx.strokeStyle = p.stroke;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        break;
      }
      case 'clip': {
        ctx.save();
        ctx.beginPath();
        ctx.rect(p.x, p.y, p.w, p.h);
        ctx.clip();
        clips++;
        break;
      }
      case 'unclip': {
        if (clips > 0) {
          ctx.restore();
          clips--;
        }
        break;
      }
    }
  }
  while (clips-- > 0) ctx.restore();
}

function makeCanvas(z: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.style.cssText = `position:absolute;left:0;top:0;width:100%;height:100%;display:block;pointer-events:none;z-index:${z}`;
  return c;
}

export class CanvasRenderer implements Renderer {
  readonly kind = 'canvas' as const;
  private base: HTMLCanvasElement;
  private overlay: HTMLCanvasElement;
  private bctx: CanvasRenderingContext2D;
  private octx: CanvasRenderingContext2D;
  private dpr = 1;
  private w = 0;
  private h = 0;

  constructor(private host: HTMLElement) {
    this.base = makeCanvas(0);
    this.overlay = makeCanvas(1);
    this.bctx = this.base.getContext('2d', { alpha: false })!; // opaque base: cheaper compositing
    this.octx = this.overlay.getContext('2d')!;
    host.appendChild(this.base);
    host.appendChild(this.overlay);
  }

  resize(width: number, height: number): void {
    // HiDPI: backing size = CSS size x devicePixelRatio, then draw in CSS pixels.
    this.dpr = Math.max(1, window.devicePixelRatio || 1);
    this.w = width;
    this.h = height;
    for (const c of [this.base, this.overlay]) {
      c.width = Math.max(1, Math.round(width * this.dpr));
      c.height = Math.max(1, Math.round(height * this.dpr));
    }
  }

  drawBase(prims: Prim[]): void {
    const ctx = this.bctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    drawPrims(ctx, prims, this.dpr);
  }

  drawOverlay(prims: Prim[]): void {
    const ctx = this.octx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    drawPrims(ctx, prims, this.dpr);
  }

  destroy(): void {
    // Shrinking the backing store releases GPU memory right away instead of waiting for GC.
    this.base.width = this.base.height = 0;
    this.overlay.width = this.overlay.height = 0;
    this.base.remove();
    this.overlay.remove();
  }
}

/** Draw a small standalone scene (sparkline, analogs panel) on a single canvas. */
export function paintScene(canvas: HTMLCanvasElement, prims: Prim[], width: number, height: number): void {
  const dpr = Math.max(1, window.devicePixelRatio || 1);
  canvas.width = Math.max(1, Math.round(width * dpr));
  canvas.height = Math.max(1, Math.round(height * dpr));
  canvas.style.width = width + 'px';
  canvas.style.height = height + 'px';
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  drawPrims(ctx, prims, dpr);
}
