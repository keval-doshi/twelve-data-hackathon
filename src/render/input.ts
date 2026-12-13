// Pointer, wheel, touch and keyboard -> engine commands. No chart maths here:
// a Flutter host would send the same commands (pan(dx), zoomAt(x, factor)) from its own gestures.
import type { Disposer } from './track';

const LONG_PRESS_MS = 300;

export interface Mods {
  shift: boolean;
  alt: boolean;
}

export type KeyCommand = 'left' | 'right' | 'in' | 'out' | 'home' | 'escape' | 'undo' | 'redo';

export interface InputHandlers {
  hover(x: number, y: number): void;
  leave(): void;
  dragStart(x: number, y: number, mods: Mods): void;
  drag(x: number, y: number, dx: number, dy: number): void;
  dragEnd(x: number, y: number): void;
  click(x: number, y: number, mods: Mods): void;
  dblclick(x: number, y: number): void;
  zoomAt(x: number, factor: number): void;
  pan(dx: number): void;
  key(cmd: KeyCommand): void;
}

export function attachInput(el: HTMLElement, h: InputHandlers, d: Disposer): () => void {
  const pts = new Map<number, { x: number; y: number }>();
  let dragging = false;
  let moved = false;
  let downX = 0;
  let downY = 0;
  let pinchDist = 0;
  let pinchMid = 0;
  // Touch has no hover: a long press (300 ms without moving) turns the finger into a crosshair until it lifts.
  let inspecting = false;
  let cancelPress: (() => void) | null = null;
  const endPress = () => {
    cancelPress?.();
    cancelPress = null;
  };

  const pos = (e: { clientX: number; clientY: number }) => {
    const r = el.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const mods = (e: { shiftKey: boolean; altKey: boolean }): Mods => ({ shift: e.shiftKey, alt: e.altKey });

  const onDown = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const p = pos(e);
    pts.set(e.pointerId, p);
    try {
      el.setPointerCapture(e.pointerId); // keep receiving moves when the pointer leaves the chart
    } catch {
      /* pointer already gone */
    }
    if (pts.size === 1) {
      dragging = true;
      moved = false;
      downX = p.x;
      downY = p.y;
      inspecting = false;
      endPress();
      if (e.pointerType === 'touch') {
        cancelPress = d.timeout(() => {
          cancelPress = null;
          if (!dragging || moved || pts.size !== 1) return;
          inspecting = true;
          const at = Array.from(pts.values())[0];
          h.hover(at.x, at.y);
        }, LONG_PRESS_MS);
      }
      h.dragStart(p.x, p.y, mods(e));
    } else if (pts.size === 2) {
      endPress();
      if (inspecting) h.leave();
      inspecting = false;
      const [a, b] = Array.from(pts.values());
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      pinchMid = (a.x + b.x) / 2;
    }
    el.focus({ preventScroll: true });
  };

  const onMove = (e: PointerEvent) => {
    const p = pos(e);
    const prev = pts.get(e.pointerId);
    if (prev && pts.size === 2) {
      // two-finger pinch: zoom around the midpoint and pan with it
      pts.set(e.pointerId, p);
      const [a, b] = Array.from(pts.values());
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = (a.x + b.x) / 2;
      if (pinchDist > 0 && dist > 0) h.zoomAt(mid, dist / pinchDist);
      h.pan(mid - pinchMid);
      pinchDist = dist;
      pinchMid = mid;
      moved = true;
      return;
    }
    if (prev && dragging) {
      const dx = p.x - prev.x;
      const dy = p.y - prev.y;
      pts.set(e.pointerId, p);
      if (inspecting) return h.hover(p.x, p.y); // long-press crosshair follows the finger, the chart stays put
      const slop = e.pointerType === 'touch' ? 8 : 3;
      if (!moved && Math.hypot(p.x - downX, p.y - downY) < slop) return; // tolerate a shaky click
      endPress();
      moved = true;
      h.drag(p.x, p.y, dx, dy);
      if (e.pointerType === 'mouse') h.hover(p.x, p.y);
      return;
    }
    if (e.pointerType !== 'touch') h.hover(p.x, p.y);
  };

  const onUp = (e: PointerEvent) => {
    const had = pts.delete(e.pointerId);
    try {
      el.releasePointerCapture(e.pointerId);
    } catch {
      /* not captured */
    }
    if (!had) return;
    if (pts.size === 0 && dragging) {
      dragging = false;
      endPress();
      const p = pos(e);
      h.dragEnd(p.x, p.y);
      if (!moved && !inspecting && e.type === 'pointerup') h.click(p.x, p.y, mods(e));
      inspecting = false;
      if (e.pointerType === 'touch') h.leave();
    }
  };

  const onLeave = () => {
    if (!dragging) h.leave();
  };

  const onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const p = pos(e);
    const unit = e.deltaMode === 1 ? 33 : 1; // lines -> pixels
    if (e.ctrlKey) {
      h.zoomAt(p.x, Math.exp(-e.deltaY * unit * 0.01)); // trackpad pinch arrives as wheel + ctrlKey
    } else if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      h.pan(-(Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit);
    } else {
      const steps = Math.max(-3, Math.min(3, (-e.deltaY * unit) / 100));
      h.zoomAt(p.x, Math.pow(1.1, steps)); // 1.1 per wheel step
    }
  };

  const onDbl = (e: MouseEvent) => {
    const p = pos(e);
    h.dblclick(p.x, p.y);
  };

  const onKey = (e: KeyboardEvent) => {
    let cmd: KeyCommand | null = null;
    if (e.key === 'ArrowLeft') cmd = 'left';
    else if (e.key === 'ArrowRight') cmd = 'right';
    else if (e.key === '+' || e.key === '=') cmd = 'in';
    else if (e.key === '-' || e.key === '_') cmd = 'out';
    else if (e.key === 'Home' || e.key === 'End') cmd = 'home';
    else if (e.key === 'Escape') cmd = 'escape';
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') cmd = e.shiftKey ? 'redo' : 'undo';
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') cmd = 'redo';
    if (cmd) {
      e.preventDefault();
      h.key(cmd);
    }
  };

  el.style.touchAction = 'none'; // the chart owns one-finger pan and two-finger pinch; the page does not scroll under it
  const offs = [
    d.listen(el, 'pointerdown', onDown as EventListener),
    d.listen(el, 'pointermove', onMove as EventListener),
    d.listen(el, 'pointerup', onUp as EventListener),
    d.listen(el, 'pointercancel', onUp as EventListener),
    d.listen(el, 'pointerleave', onLeave),
    d.listen(el, 'wheel', onWheel as EventListener, { passive: false }),
    d.listen(el, 'dblclick', onDbl as EventListener),
    d.listen(el, 'keydown', onKey as EventListener),
    d.listen(el, 'contextmenu', (e) => e.preventDefault()), // a long press must not open the browser menu
  ];
  return () => {
    endPress();
    for (const off of offs) off();
    pts.clear();
  };
}
