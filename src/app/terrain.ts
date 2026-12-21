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
/** The button's tilt. */
const TILT = 60;
/** Terrain comes on past this pitch (degrees)... */
const ON_ABOVE = 1;
/** ...and a tilt left below this one is taken as "flat": it levels out and goes. */
const FLAT_BELOW = 8;
/** The most the map can be tilted grows steadily from none at MIN_ZOOM to
 * MAX_PITCH at FULL_TILT_ZOOM (degrees). So zooming out of 3D turns the view
 * steadily back to looking straight down, flat before the globe (which
 * looks wrong tilted) begins to curve away; and below MIN_ZOOM there's no
 * 3D at all, nor the button. */
const MIN_ZOOM = 10;
const FULL_TILT_ZOOM = 14;
const MAX_PITCH = 80;

function maxPitchAt(zoom: number): number {
  return MAX_PITCH * Math.min(1, Math.max(0, (zoom - MIN_ZOOM) / (FULL_TILT_ZOOM - MIN_ZOOM)));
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

  /** Level out with north up; the terrain goes once it's flat. */
  const flatten = () => map.easeTo({ pitch: 0, bearing: 0, duration: 600 });

  const zoomedOut = () => map.getZoom() < MIN_ZOOM;

  map.on('pitch', () => { if (map.getPitch() > ON_ABOVE && !zoomedOut()) setOn(true); });
  /** Turned out of 3D by zooming out: north goes back up once the zoom ends. */
  let northPending = false;
  map.on('moveend', () => {
    if (map.isMoving()) return;
    if (northPending && zoomedOut()) {
      northPending = false;
      if (map.getBearing() !== 0) map.easeTo({ bearing: 0, duration: 400 });
    }
    if (!on) return;
    const pitch = map.getPitch();
    if (pitch === 0) {
      setOn(false);
      if (map.getBearing() !== 0) map.easeTo({ bearing: 0, duration: 400 });
    } else if (pitch < FLAT_BELOW) flatten();
  });

  function place(): void {
    button.hidden = !on && zoomedOut();
  }
  function onZoom(): void {
    const zoom = map.getZoom();
    const max = maxPitchAt(zoom);
    // Clamps the tilt without stopping a zoom under way. Only when it changes
    // by a step worth seeing, or reaches either end.
    const current = map.getMaxPitch();
    if (Math.abs(max - current) > 0.5 || (max !== current && (max === 0 || max === MAX_PITCH))) map.setMaxPitch(max);
    if (zoomedOut() && on) {
      setOn(false);
      northPending = true;
    }
    place();
  }
  map.on('zoom', onZoom);
  onZoom();
  button.addEventListener('click', () => {
    if (on) flatten();
    else map.easeTo({ pitch: TILT, duration: 800 });
  });
}
