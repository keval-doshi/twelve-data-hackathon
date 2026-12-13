// SVG renderer: the portability proof. It replays exactly the same Scene the Canvas renderer does,
// with no knowledge of candles, prices or time. A Flutter CustomPainter would do the same.
import type { Prim } from '../core/types';
import { FONT, type Renderer } from './track';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const n = (v: number) => (Math.round(v * 100) / 100).toString();

let clipSeq = 0;

export function primsToSvg(prims: Prim[]): string {
  const out: string[] = [];
  let open = 0;
  for (const p of prims) {
    switch (p.k) {
      case 'rect':
        out.push(
          `<rect x="${n(p.x)}" y="${n(p.y)}" width="${n(Math.max(0, p.w))}" height="${n(Math.max(0, p.h))}"${p.r ? ` rx="${p.r}"` : ''} fill="${p.fill ?? 'none'}"${
            p.stroke ? ` stroke="${p.stroke}"` : ''
          }/>`,
        );
        break;
      case 'rects': {
        let d = '';
        for (let i = 0; i < p.d.length; i += 4) d += `M${n(p.d[i])} ${n(p.d[i + 1])}h${n(Math.max(0.5, p.d[i + 2]))}v${n(Math.max(0.5, p.d[i + 3]))}h${n(-Math.max(0.5, p.d[i + 2]))}z`;
        out.push(`<path d="${d}" fill="${p.fill}"/>`);
        break;
      }
      case 'line':
        out.push(
          `<line x1="${n(p.x1)}" y1="${n(p.y1)}" x2="${n(p.x2)}" y2="${n(p.y2)}" stroke="${p.stroke}" stroke-width="${p.width ?? 1}"${
            p.dash ? ` stroke-dasharray="${p.dash.join(' ')}"` : ''
          }${p.x1 === p.x2 || p.y1 === p.y2 ? ' shape-rendering="crispEdges"' : ''}/>`,
        );
        break;
      case 'segs': {
        let d = '';
        for (let i = 0; i < p.d.length; i += 4) d += `M${n(p.d[i])} ${n(p.d[i + 1])}L${n(p.d[i + 2])} ${n(p.d[i + 3])}`;
        out.push(`<path d="${d}" stroke="${p.stroke}" stroke-width="${p.width}" fill="none" shape-rendering="crispEdges"${p.dash ? ` stroke-dasharray="${p.dash.join(' ')}"` : ''}/>`);
        break;
      }
      case 'path': {
        if (p.pts.length < 4) break;
        let d = `M${n(p.pts[0])} ${n(p.pts[1])}`;
        for (let i = 2; i < p.pts.length; i += 2) d += `L${n(p.pts[i])} ${n(p.pts[i + 1])}`;
        if (p.close) d += 'z';
        out.push(
          `<path d="${d}" fill="${p.fill ?? 'none'}"${
            p.stroke ? ` stroke="${p.stroke}" stroke-width="${p.width ?? 1}" stroke-linejoin="round" stroke-linecap="round"` : ''
          }${p.dash ? ` stroke-dasharray="${p.dash.join(' ')}"` : ''}/>`,
        );
        break;
      }
      case 'text': {
        const anchor = p.align === 'center' ? 'middle' : p.align === 'right' ? 'end' : 'start';
        const base = p.base === 'top' ? 'hanging' : p.base === 'bottom' ? 'auto' : 'central';
        out.push(
          `<text x="${n(p.x)}" y="${n(p.y)}" fill="${p.color}" font-size="${p.size ?? 12}" font-weight="${p.weight ?? 400}" text-anchor="${anchor}" dominant-baseline="${base}">${esc(
            p.s,
          )}</text>`,
        );
        break;
      }
      case 'circle':
        out.push(`<circle cx="${n(p.x)}" cy="${n(p.y)}" r="${p.r}" fill="${p.fill ?? 'none'}"${p.stroke ? ` stroke="${p.stroke}" stroke-width="1.5"` : ''}/>`);
        break;
      case 'clip': {
        const id = 'svc' + ++clipSeq;
        out.push(`<clipPath id="${id}"><rect x="${n(p.x)}" y="${n(p.y)}" width="${n(p.w)}" height="${n(p.h)}"/></clipPath><g clip-path="url(#${id})">`);
        open++;
        break;
      }
      case 'unclip':
        if (open > 0) {
          out.push('</g>');
          open--;
        }
        break;
    }
  }
  while (open-- > 0) out.push('</g>');
  return out.join('');
}

const NS = 'http://www.w3.org/2000/svg';

export class SvgRenderer implements Renderer {
  readonly kind = 'svg' as const;
  private svg: SVGSVGElement;
  private base: SVGGElement;
  private overlay: SVGGElement;

  constructor(host: HTMLElement) {
    this.svg = document.createElementNS(NS, 'svg');
    this.svg.setAttribute('font-family', FONT);
    this.svg.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;display:block;pointer-events:none;user-select:none';
    this.base = document.createElementNS(NS, 'g');
    this.overlay = document.createElementNS(NS, 'g');
    this.svg.appendChild(this.base);
    this.svg.appendChild(this.overlay);
    host.appendChild(this.svg);
  }

  resize(width: number, height: number): void {
    this.svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    this.svg.setAttribute('width', String(width));
    this.svg.setAttribute('height', String(height));
  }

  drawBase(prims: Prim[]): void {
    this.base.innerHTML = primsToSvg(prims);
  }

  drawOverlay(prims: Prim[]): void {
    this.overlay.innerHTML = primsToSvg(prims);
  }

  destroy(): void {
    this.svg.remove();
  }
}
