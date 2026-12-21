// 3D terrain from Mapterhorn (Copernicus GLO-30, with national lidar where
// it's open), tied to the tilt: tilting the map (two fingers, or Ctrl- or
// right-drag) drapes everything over the terrain, and levelling it out takes
// the terrain away and turns north back up. So a tilted map is always a 3D
// one. The 3D button does the same in one tap, and shows that tilting exists.
// Hillshade from the same data is on the flat map too, from zoom 6 (below
// that it can't be seen).
//
// Both use one source, so the elevation under the view is already loaded
// when the terrain comes on: started without it, MapLibre holds the camera
// at sea level, and when the data lands it lurches the zoom (zoomed in over
// Bunia, from 17 out to 14.5 and back). Its tiles stop at 12 and are
// stretched beyond: Mapterhorn's finer levels exist only where there's
// national lidar (elsewhere they're 404s), and 30 m data has no more to give.
import type { Map as MlMap } from 'maplibre-gl';

const SOURCE = 'terrain-dem';
const HILLSHADE = 'terrain-hillshade';
const MAPTERHORN = 'https://tiles.mapterhorn.com';
/** Terrain comes on past this pitch (degrees)... */
const ON_ABOVE = 1;
/** ...and a tilt left below this one is taken as "flat": it levels out and goes. */
const FLAT_BELOW = 8;
/** The most the map can be tilted grows from none at MIN_ZOOM to MAX_PITCH at
 * FULL_TILT_ZOOM (degrees): quickly at first, then easing in, so a fair
 * tilt is there soon after 3D starts. Zooming out of 3D turns the view
 * steadily back to looking straight down, flat before the globe (which
 * looks wrong tilted) curves away; below MIN_ZOOM there's no 3D at all,
 * nor the button. */
const MIN_ZOOM = 7;
const FULL_TILT_ZOOM = 13;
const MAX_PITCH = 75;

function maxPitchAt(zoom: number): number {
  const t = Math.min(1, Math.max(0, (zoom - MIN_ZOOM) / (FULL_TILT_ZOOM - MIN_ZOOM)));
  return MAX_PITCH * (1 - (1 - t) ** 1.5);
}

// One exaggeration everywhere: enough to lift rolling hills (as around the
// DRC's Ebola images) without making the Himalaya absurd. Fixed, because
// MapLibre rebuilds its terrain whenever this changes, so it can't follow
// the view while the map moves.
const EXAGGERATION = 1.5;

export function addTerrain(map: MlMap, button: HTMLButtonElement): void {
  let on = false;

  map.addSource(SOURCE, {
    type: 'raster-dem', tiles: [`${MAPTERHORN}/{z}/{x}/{y}.webp`], encoding: 'terrarium', tileSize: 512, maxzoom: 12,
    attribution: "<a href='https://mapterhorn.com/attribution'>© Mapterhorn</a>",
  });
  // Over the basemap's land, water and landuse, under its lines (roads stay
  // crisp), labels, the footprints and the imagery.
  const below = map.getStyle().layers.find((l) => l.type === 'line' || l.type === 'symbol' || l.type === 'raster' || l.id.startsWith('fp-'));
  map.addLayer({
    id: HILLSHADE, type: 'hillshade', source: SOURCE, minzoom: 6,
    paint: {
      // Faded in over a zoom level, rather than popping.
      'hillshade-exaggeration': ['interpolate', ['linear'], ['zoom'], 6, 0, 7, 0.28],
      'hillshade-shadow-color': '#5a6470', 'hillshade-highlight-color': '#ffffff',
    },
  }, below?.id);

  function setOn(value: boolean): void {
    if (value === on) return;
    on = value;
    button.classList.toggle('on', on);
    button.setAttribute('aria-pressed', String(on));
    place();
    if (on) {
      map.setTerrain({ source: SOURCE, exaggeration: EXAGGERATION });
    } else map.setTerrain(null);
  }

  /** The tilt asked for (the button's, or where a hand tilt was left).
   * Where the zoom allows less, the map tilts as far as it can, and further
   * as you zoom in, until it gets there. */
  let wanted = 0;
  /** Tilting by hand: the tilt isn't held up then, so it can go back down. */
  let tiltingByHand = false;

  /** Level out with north up; the terrain goes once it's flat. */
  const flatten = () => {
    wanted = 0;
    updateLimits();
    map.easeTo({ pitch: 0, bearing: 0, duration: 600 });
  };

  const zoomedOut = () => map.getZoom() < MIN_ZOOM;

  map.on('pitchstart', (e) => {
    if (!('originalEvent' in e && e.originalEvent)) return;
    tiltingByHand = true;
    updateLimits();
  });
  map.on('pitch', () => { if (map.getPitch() > ON_ABOVE && !zoomedOut()) setOn(true); });
  map.on('pitchend', (e) => {
    if (!tiltingByHand || !('originalEvent' in e && e.originalEvent)) return;
    tiltingByHand = false;
    wanted = map.getPitch();
  });
  /** Turned out of 3D by zooming out: north goes back up once the zoom ends. */
  let northPending = false;
  map.on('moveend', () => {
    if (map.isMoving()) return;
    if (northPending && zoomedOut()) {
      northPending = false;
      if (map.getBearing() !== 0) map.easeTo({ bearing: 0, duration: 400 });
    }
    if (!on || wanted >= FLAT_BELOW) return; // held low by the zoom, it rises as you zoom in
    const pitch = map.getPitch();
    // Tilted some other way (the app restoring a view): that's the tilt wanted.
    if (pitch >= FLAT_BELOW) wanted = pitch;
    // Left nearly flat: level out and leave 3D.
    else if (pitch === 0) {
      setOn(false);
      if (map.getBearing() !== 0) map.easeTo({ bearing: 0, duration: 400 });
    } else flatten();
  });

  function place(): void {
    button.hidden = !on && zoomedOut();
  }

  /** Sets the tilt range for the zoom. MapLibre clamps the tilt into it
   * without stopping a zoom under way, which a camera move would: the top
   * levels the map out on the way out, the bottom lifts it towards the
   * wanted tilt on the way in (by at most a couple of degrees a step, so a
   * tilt that's further off catches up smoothly). Only by steps worth
   * seeing, or to either end. */
  function updateLimits(): void {
    const max = maxPitchAt(map.getZoom());
    const min = on && !tiltingByHand ? Math.min(wanted, max, Math.max(map.getMinPitch(), map.getPitch() + 2)) : 0;
    const changed = (next: number, current: number) =>
      Math.abs(next - current) > 0.5 || (next !== current && (next === 0 || next === MAX_PITCH || next === max));
    const setMax = () => { if (changed(max, map.getMaxPitch())) map.setMaxPitch(max); };
    const setMin = () => { if (changed(min, map.getMinPitch())) map.setMinPitch(min); };
    // The order that keeps the bottom at or under the top throughout.
    if (max < map.getMinPitch()) { setMin(); setMax(); } else { setMax(); setMin(); }
  }

  function onZoom(): void {
    if (zoomedOut() && on) {
      setOn(false);
      wanted = 0;
      northPending = true;
    }
    updateLimits();
    place();
  }
  map.on('zoom', onZoom);
  onZoom();
  button.addEventListener('click', () => {
    if (on) return flatten();
    // As steep as the zoom allows, and steeper as you zoom in.
    wanted = MAX_PITCH;
    setOn(true);
    map.easeTo({ pitch: MAX_PITCH, duration: 800 });
  });
}
