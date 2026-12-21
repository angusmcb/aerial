/**
 * On phones the sidebar is a bottom sheet over the map, dragged by its
 * handle or by the list itself between three heights:
 *
 * - peek: the handle and the first card; the map gets the rest.
 * - half: the starting height; map and list share the screen.
 * - full: the list nearly to the top, over the map.
 *
 * The list shows the images in the map's view, so the map is resized only
 * between peek and half; above half the sheet covers it and the map (and so
 * the list) stays as it was. The height lives in --sheet on .layout, and
 * app.css places the map and the sheet from it.
 */
export type Stop = 'peek' | 'half' | 'full';

const PHONE = matchMedia('(max-width: 720px)');
const HALF = 0.48; // of the layout's height
const TOP_GAP = 64; // map left above the full sheet

export interface Sheet {
  /** Full drops to half, so a picked image is in sight. */
  lower(): void;
}

export function createSheet(layout: HTMLElement, sheet: HTMLElement, content: HTMLElement): Sheet {
  const handle = document.createElement('button');
  handle.type = 'button';
  handle.className = 'sheet-handle';
  handle.setAttribute('aria-label', 'Resize the list');
  sheet.prepend(handle);

  let stop: Stop = 'half';
  let height = 0;

  const total = () => layout.clientHeight;
  function heightOf(s: Stop): number {
    const h = total();
    if (s === 'full') return h - TOP_GAP;
    if (s === 'half') return Math.round(h * HALF);
    // The handle, the selection bar if shown, and the first card.
    const card = content.querySelector<HTMLElement>('.card');
    const top = content.getBoundingClientRect().top - sheet.getBoundingClientRect().top;
    return Math.min(Math.round(top + (card?.offsetHeight ?? 88)), Math.round(h * HALF));
  }
  function apply(h: number, animate: boolean): void {
    height = Math.max(heightOf('peek'), Math.min(h, heightOf('full')));
    layout.classList.toggle('sheet-dragging', !animate);
    layout.style.setProperty('--sheet', `${height}px`);
    layout.style.setProperty('--sheet-map', `${Math.min(height, heightOf('half'))}px`);
  }
  function settle(s: Stop): void {
    stop = s;
    layout.dataset.sheet = s;
    handle.setAttribute('aria-label', s === 'full' ? 'Shrink the list' : 'Expand the list');
    apply(heightOf(s), true);
  }
  /** A flick goes on to the next stop its way; a slow release, the nearest. */
  function release(velocity: number): void {
    const stops: Stop[] = ['peek', 'half', 'full'];
    if (Math.abs(velocity) > 0.3) {
      const ahead = velocity > 0
        ? stops.find((s) => heightOf(s) > height + 1)
        : [...stops].reverse().find((s) => heightOf(s) < height - 1);
      if (ahead) return settle(ahead);
    }
    settle(stops.reduce((a, b) => (Math.abs(heightOf(b) - height) < Math.abs(heightOf(a) - height) ? b : a)));
  }

  // ---------- dragging ----------
  let drag: { y: number; h: number; t: number; v: number } | null = null;
  function begin(y: number): void {
    drag = { y, h: height, t: performance.now(), v: 0 };
  }
  function move(y: number): void {
    if (!drag) return;
    const now = performance.now();
    const h = drag.h + (drag.y - y);
    // Velocity in px/ms, smoothed, upward positive.
    const dt = Math.max(1, now - drag.t);
    drag.v = 0.7 * ((h - height) / dt) + 0.3 * drag.v;
    drag.t = now;
    apply(h, false);
  }
  function end(): void {
    if (!drag) return;
    const v = drag.v;
    drag = null;
    release(v);
  }

  // The handle: drag it, or tap it to go up a stop (down from full).
  let moved = false;
  handle.addEventListener('pointerdown', (e) => {
    if (!PHONE.matches) return;
    handle.setPointerCapture(e.pointerId);
    moved = false;
    begin(e.clientY);
  });
  handle.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (Math.abs(drag.y - e.clientY) > 4) moved = true;
    if (moved) move(e.clientY);
  });
  handle.addEventListener('pointerup', () => {
    if (!drag) return;
    if (moved) return end();
    drag = null;
    settle(stop === 'peek' ? 'half' : stop === 'half' ? 'full' : 'half');
  });
  handle.addEventListener('pointercancel', end);

  // The list: an upward swipe raises the sheet until it is full, then
  // scrolls; a downward one at the top of the list lowers it.
  let touch: { y: number; x: number; decided: boolean; sheet: boolean } | null = null;
  content.addEventListener('touchstart', (e) => {
    if (!PHONE.matches || e.touches.length !== 1) return (touch = null, undefined);
    touch = { y: e.touches[0].clientY, x: e.touches[0].clientX, decided: false, sheet: false };
  }, { passive: true });
  content.addEventListener('touchmove', (e) => {
    if (!touch) return;
    const { clientX: x, clientY: y } = e.touches[0];
    if (!touch.decided) {
      const dy = y - touch.y;
      if (Math.abs(dy) < 2 && Math.abs(x - touch.x) < 2) return;
      touch.decided = true;
      touch.sheet = Math.abs(dy) >= Math.abs(x - touch.x)
        && (dy < 0 ? stop !== 'full' : content.scrollTop <= 0 && stop !== 'peek');
      if (touch.sheet) begin(touch.y);
    }
    if (!touch.sheet) return;
    e.preventDefault(); // the list doesn't scroll while the sheet moves
    move(y);
  }, { passive: false });
  const touchEnd = () => {
    if (touch?.sheet) end();
    touch = null;
  };
  content.addEventListener('touchend', touchEnd);
  content.addEventListener('touchcancel', touchEnd);

  // ---------- layout ----------
  // At peek, its height follows the first card and the selection bar.
  let remeasure = 0;
  new MutationObserver(() => {
    if (stop !== 'peek' || drag || remeasure) return;
    remeasure = requestAnimationFrame(() => {
      remeasure = 0;
      if (PHONE.matches && stop === 'peek' && !drag) apply(heightOf('peek'), true);
    });
  }).observe(sheet, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  function onPhoneChange(): void {
    if (PHONE.matches) settle(stop);
    else {
      layout.style.removeProperty('--sheet');
      layout.style.removeProperty('--sheet-map');
      delete layout.dataset.sheet;
    }
  }
  PHONE.addEventListener('change', onPhoneChange);
  window.addEventListener('resize', () => {
    if (PHONE.matches && !drag) settle(stop);
  });
  onPhoneChange();

  return {
    lower() {
      if (PHONE.matches && stop === 'full') settle('half');
    },
  };
}
