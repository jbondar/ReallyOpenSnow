/* ReallyOpenSnow backcountry map — MapLibre GL 5.24
 * Every number shown comes from a cited source: AWS Terrain Tiles (USGS 3DEP)
 * for elevation, slope and aspect; UGRC/SGID for avalanche paths and zones;
 * UAC route pages for route ratings.
 */
'use strict';

const USGS = 'https://basemap.nationalmap.gov/arcgis/rest/services';

/* ---------- storage (best effort) ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem('wbca.' + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('wbca.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

/* ---------- when the map can't draw, say why instead of leaving a dark screen ---------- */
function mapError(html) {
  const el = document.getElementById('map-error');
  el.innerHTML = html + '<button type="button" onclick="location.reload()">Reload</button>';
  el.hidden = false;
}
const WEBGL_HELP = `<b>The map can't draw: 3D graphics (WebGL) are switched off in this browser for this page.</b>
  <p>Chrome switches WebGL off for a site after a graphics crash; quitting and reopening Chrome clears that.
  If the map is still blank, turn on Settings → System → <i>Use graphics acceleration when available</i> and relaunch.
  <code>chrome://gpu</code> should list WebGL as “Hardware accelerated”.</p>`;
if (typeof maplibregl === 'undefined') {
  mapError('<b>The map library didn’t load.</b><p>You may be offline, or an extension or network filter blocked it.</p>');
  throw new Error('MapLibre did not load');
}

/* ---------- analysis tiles: wbca://mode/z/x/y?k=mask&s=minSlope, rendered in workers ---------- */
// Slope shading is worked out here, a tile per job, so it is bound by how many cores it gets. Phones
// keep 4 (battery, and their cores are few); a desktop gets one per core but one, up to 12.
const WORKER_CAP = matchMedia('(pointer: coarse)').matches ? 4 : 12;
const workers = Array.from({ length: Math.min(WORKER_CAP, Math.max(2, (navigator.hardwareConcurrency || 4) - 1)) }, () => new Worker('tile-worker.js'));
const pending = new Map();
let jobId = 0;
workers.forEach(w => w.onmessage = ({ data }) => {
  const p = pending.get(data.id);
  if (!p) return;
  pending.delete(data.id);
  data.error ? p.reject(new Error(data.error)) : p.resolve({ data: data.png });
});
maplibregl.addProtocol('wbca', (params, abort) => {
  const u = new URL(params.url.replace('wbca://', 'http://x/'));
  const [, mode, z, x, y] = u.pathname.split('/');
  const id = ++jobId;
  // same tile column/row always goes to the same worker so its DEM cache gets reused
  const w = workers[(+x * 7 + +y * 13) % workers.length];
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    abort.signal.addEventListener('abort', () => { pending.delete(id); reject(new DOMException('aborted', 'AbortError')); });
    w.postMessage({ id, mode, z: +z, x: +x, y: +y, mask: +(u.searchParams.get('k') || 0), minSlope: +(u.searchParams.get('s') || 30), size: +(u.searchParams.get('p') || 256) });
  });
});

/* ---------- point sampling ---------- */
function lngLatToTile(lng, lat, z) {
  const n = 2 ** z, lr = lat * Math.PI / 180;
  const fx = (lng + 180) / 360 * n;
  const fy = (1 - Math.log(Math.tan(lr) + 1 / Math.cos(lr)) / Math.PI) / 2 * n;
  const x = Math.floor(fx), y = Math.floor(fy);
  return { x, y, q: Math.min(255, Math.floor((fx - x) * 256)), r: Math.min(255, Math.floor((fy - y) * 256)) };
}

async function sampleAt(lng, lat, z = SAMPLE_Z) {
  const t = lngLatToTile(lng, lat, z);
  const g = await paddedGrid(z, t.x, t.y);
  if (!g) return null;
  const i = (t.r + 1) * 258 + (t.q + 1);
  const [slope, aspect] = hornAt(g, i, cellSize(z, t.y, t.r));
  return { elev: g[i], slope, aspect };
}

/* ---------- geometry helpers ---------- */
function haversine(a, b) {
  const R = 6371008.8, toR = Math.PI / 180;
  const dLat = (b[1] - a[1]) * toR, dLng = (b[0] - a[0]) * toR;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * toR) * Math.cos(b[1] * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function densify(coords, step = 15) {
  const out = [];
  for (let i = 0; i < coords.length; i++) {
    if (i === 0) { out.push(coords[0]); continue; }
    const a = coords[i - 1], b = coords[i], d = haversine(a, b);
    const n = Math.max(1, Math.ceil(d / step));
    for (let k = 1; k <= n; k++) out.push([a[0] + (b[0] - a[0]) * k / n, a[1] + (b[1] - a[1]) * k / n]);
  }
  return out;
}

function inRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inPolygon(pt, geom) {
  const polys = geom.type === 'Polygon' ? [geom.coordinates] : geom.type === 'MultiPolygon' ? geom.coordinates : [];
  return polys.some(p => inRing(pt, p[0]) && !p.slice(1).some(h => inRing(pt, h)));
}
function bboxOf(geom) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = c => { if (typeof c[0] === 'number') { b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1]); b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1]); } else c.forEach(walk); };
  walk(geom.coordinates);
  return b;
}

const fmt = (n, d = 0) => n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d });
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const aspectLabel = a => isNaN(a) ? 'flat' : `${ASPECTS[sectorOf(a)]} (${fmt(a)}°)`;

/* ---------- state ---------- */
const state = {
  mode: store.get('mode', 'slope'),
  mask: store.get('mask', 0),
  minSlope: store.get('minSlope', 30),
  route: store.get('route', []),
  routeName: store.get('routeName', null),
  tours: null,
  streams: null,
  avyPaths: null,
  zones: null,
};

/* ---------- map ---------- */
// Two base maps. Topo: USGS topo, tiles to zoom 16. Photo: USGS imagery (over the Cottonwoods a
// winter, snow-on flight), its cached tiles to zoom 16 asked for one zoom deeper than usual so they're
// sharp on phone screens, then from zoom 16 the full-resolution aerial photo (USGS NAIP Plus) through
// the worker's /photo/ route, which keeps each drawn tile (worker/index.js).
const BASEMAP = `${USGS}/USGSTopo/MapServer/tile/{z}/{y}/{x}`;
const IMAGERY = `${USGS}/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}`;
const PHOTO = `${location.origin}/photo/{z}/{x}/{y}.jpg`, PHOTO_MIN_Z = 15, PHOTO_MAX_Z = 17;   // 1024 px images (worker/index.js)
const BASE_LAYERS = { topo: ['base'], photo: ['imagery', 'photo'] };
const TERRAIN_EXAG = 1.4, ANALYSIS_OPACITY = 0.6, MAX_ZOOM = 19;
// Shading tiles are drawn at 512 px on sharp screens so they stay crisp
const TILE_PX = devicePixelRatio >= 1.5 ? 512 : 256;
const basemap = () => store.get('basemap', 'photo');

// backcountry?at=lat,lon (a forecast page's avalanche link) opens the map there
const AT = (() => { const m = new URLSearchParams(location.search).get('at')?.match(/^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/); return m ? [+m[1], +m[2]] : null; })();
let map;
try { map = new maplibregl.Map({
  container: 'map',
  center: AT ? [AT[1], AT[0]] : store.get('center', [-111.655, 40.595]),
  zoom: AT ? 12.5 : store.get('zoom', 12.3),
  pitch: store.get('pitch', 55),
  bearing: store.get('bearing', 15),
  maxPitch: 80,
  maxZoom: MAX_ZOOM,
  hash: false,
  attributionControl: { compact: true },
  style: {
    version: 8,
    glyphs: 'https://demotiles.maplibre.org/font/{fontstack}/{range}.pbf',
    sources: {
      base: { type: 'raster', tiles: [BASEMAP], tileSize: 256, maxzoom: 16, attribution: '<a href="https://www.usgs.gov/programs/national-geospatial-program/national-map" target="_blank">USGS The National Map</a>' },
      imagery: { type: 'raster', tiles: [IMAGERY], tileSize: 128, maxzoom: 16 },
      photo: { type: 'raster', tiles: [PHOTO], tileSize: 512, minzoom: PHOTO_MIN_Z, maxzoom: PHOTO_MAX_Z, bounds: [-111.95, 40.45, -111.45, 40.75] },
      dem: { type: 'raster-dem', tiles: [DEM_URL], encoding: 'terrarium', tileSize: 256, maxzoom: DEM_MAX_Z, attribution: '<a href="https://registry.opendata.aws/terrain-tiles/" target="_blank">AWS Terrain Tiles / USGS 3DEP</a>' },
      demhs: { type: 'raster-dem', tiles: [DEM_URL], encoding: 'terrarium', tileSize: 256, maxzoom: DEM_MAX_Z },
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#1a2028' } },
      { id: 'base', type: 'raster', source: 'base', layout: { visibility: basemap() === 'topo' ? 'visible' : 'none' } },
      { id: 'imagery', type: 'raster', source: 'imagery', layout: { visibility: basemap() === 'photo' ? 'visible' : 'none' } },
      { id: 'photo', type: 'raster', source: 'photo', layout: { visibility: basemap() === 'photo' ? 'visible' : 'none' }, paint: { 'raster-fade-duration': 150 } },
      { id: 'hillshade', type: 'hillshade', source: 'demhs', paint: { 'hillshade-exaggeration': 0.35, 'hillshade-shadow-color': '#26303a' } },
    ],
    sky: { 'sky-color': '#9cc3e6', 'horizon-color': '#dfe9f2', 'fog-color': '#dfe9f2', 'sky-horizon-blend': 0.5, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.85 },
  },
}); } catch (e) {
  mapError(/webgl/i.test(e.message) ? WEBGL_HELP : `<b>The map couldn’t start.</b><p>${esc(e.message)}</p>`);
  throw e;
}
// The graphics card can drop the map mid-session (out of memory, a GPU reset). MapLibre 5.24's own
// recovery throws and comes back without the slope shading, so ask for a reload instead.
map.on('webglcontextlost', () => mapError('<b>The graphics card dropped the map.</b><p>Reload to redraw it. Your route, tour, pins and view are kept.</p>'));
// Turning the map: a quarter turn either way and a slow full turn (tap again, or touch the map, to
// stop). With a mouse, twisting the map otherwise takes a right-drag; on a phone, two fingers do it,
// so there only the full turn shows (backcountry.css).
class RotateControl {
  onAdd(m) {
    const el = document.createElement('div');
    el.className = 'maplibregl-ctrl maplibregl-ctrl-group rotate-ctrl';
    const arrow = flip => `<svg viewBox="0 0 24 24" aria-hidden="true"${flip ? ' style="transform:scaleX(-1)"' : ''}><path d="M9 7H4V2"/><path d="M4.6 7A8.5 8.5 0 1 1 3.5 13"/></svg>`;
    el.innerHTML = `<button type="button" class="rot-turn" data-turn="-90" aria-label="Turn left" title="Turn left">${arrow(false)}</button>`
      + '<button type="button" class="rot-spin" aria-label="Spin 360°" title="Spin 360°" aria-pressed="false">360°</button>'
      + `<button type="button" class="rot-turn" data-turn="90" aria-label="Turn right" title="Turn right">${arrow(true)}</button>`;
    const spinBtn = el.querySelector('.rot-spin');
    let left = 0;   // degrees of the full turn still to go
    const spin = on => {
      left = on ? 360 : 0;
      spinBtn.setAttribute('aria-pressed', String(on)); spinBtn.classList.toggle('on', on);
      if (on) step(); else m.stop();
    };
    const step = () => {
      if (left <= 0) return spin(false);
      const d = Math.min(45, left); left -= d;
      m.easeTo({ bearing: m.getBearing() + d, duration: 1500 * d / 45, easing: t => t });
    };
    m.on('moveend', () => { if (left > 0) step(); else if (spinBtn.classList.contains('on')) spin(false); });
    for (const ev of ['mousedown', 'touchstart', 'wheel']) m.getCanvasContainer().addEventListener(ev, () => { if (left > 0) spin(false); }, { passive: true });
    spinBtn.onclick = () => spin(!spinBtn.classList.contains('on'));
    el.querySelectorAll('.rot-turn').forEach(b => b.onclick = () => { spin(false); m.easeTo({ bearing: m.getBearing() + +b.dataset.turn, duration: 600 }); });
    return el;
  }
  onRemove() {}
}
map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
map.addControl(new RotateControl(), 'top-right');
map.addControl(new maplibregl.ScaleControl({ unit: 'imperial' }), 'bottom-right');
map.addControl(new maplibregl.GeolocateControl({ positionOptions: { enableHighAccuracy: true } }), 'top-right');
// The map credits start folded to their (i) button instead of covering the map
map.once('idle', () => document.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact-show')?.classList.remove('maplibregl-compact-show'));

/* ---------- tour styling ---------- */
const TOUR_COLOR = '#2ee6ff';
// Chevron and objective pin, drawn once on a canvas so they need no icon sprite (works offline)
function addTourImages() {
  const px = 2, mk = (w, h, draw) => {
    const c = document.createElement('canvas'); c.width = w * px; c.height = h * px;
    const g = c.getContext('2d'); g.scale(px, px); draw(g);
    return g.getImageData(0, 0, w * px, h * px);
  };
  if (!map.hasImage('tour-chev')) map.addImage('tour-chev', mk(18, 18, g => {
    g.lineCap = 'round'; g.lineJoin = 'round';
    const path = () => { g.beginPath(); g.moveTo(6, 4); g.lineTo(12, 9); g.lineTo(6, 14); };
    g.strokeStyle = '#06121c'; g.lineWidth = 5.5; path(); g.stroke();
    g.strokeStyle = '#ffffff'; g.lineWidth = 2.4; path(); g.stroke();
  }), { pixelRatio: px });
  if (!map.hasImage('tour-pin')) map.addImage('tour-pin', mk(34, 42, g => {
    g.beginPath(); g.arc(17, 16, 14, Math.PI * 0.82, Math.PI * 2.18); g.lineTo(17, 40); g.closePath();
    g.fillStyle = '#06121c'; g.fill();
    g.beginPath(); g.arc(17, 16, 11.5, 0, Math.PI * 2); g.fillStyle = TOUR_COLOR; g.fill();
    g.beginPath(); g.moveTo(9, 22); g.lineTo(15, 11); g.lineTo(18, 16); g.lineTo(20, 13); g.lineTo(25, 22); g.closePath();
    g.fillStyle = '#06121c'; g.fill();
  }), { pixelRatio: px });
}
// With a tour picked, the others step back so the picked one (drawn as the yellow route) stands out
function styleTours(selectedId) {
  if (!map.getLayer('tours-line')) return;
  // No tour picked: every line at full strength. A tour picked: it is drawn as the yellow route,
  // so its cyan copy hides and the rest step back.
  const v = (full, picked, others) => selectedId ? ['case', ['==', ['get', 'id'], selectedId], picked, others] : full;
  map.setPaintProperty('tours-glow', 'line-opacity', v(0.32, 0, 0.12));
  map.setPaintProperty('tours-casing', 'line-opacity', v(0.95, 0, 0.45));
  map.setPaintProperty('tours-line', 'line-opacity', v(1, 0, 0.5));
  map.setPaintProperty('tours-arrows', 'icon-opacity', v(1, 0, 0.4));
  map.setPaintProperty('tours-pin', 'icon-opacity', v(1, 1, 0.55));
  map.setPaintProperty('tours-pin', 'text-opacity', v(1, 1, 0.6));
}
// Focus: fade every shading layer so the lines read at a glance; the toggle is remembered
const FOCUS_FADE = { analysis: ['raster-opacity', 0.18], ates: ['raster-opacity', 0.2], runout: ['raster-opacity', 0.2], 'avy-fill': ['fill-opacity', 0.04], 'avy-line': ['line-opacity', 0.25], 'zones-line': ['line-opacity', 0.25], hillshade: ['hillshade-exaggeration', 0.15], base: ['raster-saturation', -0.55], imagery: ['raster-saturation', -0.55], photo: ['raster-saturation', -0.55] };
function applyFocus(on) {
  state.focus = on; store.set('focus', on);
  const b = document.getElementById('focus-btn');
  if (b) { b.setAttribute('aria-pressed', String(on)); b.classList.toggle('on', on); }
  if (!map.getLayer('analysis')) return;
  for (const [id, [prop, v]] of Object.entries(FOCUS_FADE)) {
    if (!map.getLayer(id)) continue;
    if (on) map.setPaintProperty(id, prop, v);
    else if (id === 'analysis') map.setPaintProperty(id, prop, ANALYSIS_OPACITY);
    else map.setPaintProperty(id, prop, { ates: 0.55, runout: 0.55, 'avy-line': 0.85, 'zones-line': 0.8, hillshade: 0.35, base: 0, imagery: 0, photo: 0 }[id] ?? null);
  }
  if (!on && map.getLayer('avy-fill')) map.setPaintProperty('avy-fill', 'fill-opacity', ['case', ['boolean', ['feature-state', 'hover'], false], 0.35, 0.14]);
}

function analysisTiles() {
  const q = state.mode === 'match' ? `&k=${state.mask}&s=${state.minSlope}` : '';
  return [`wbca://${state.mode}/{z}/{x}/{y}?p=${TILE_PX}${q}`];
}

map.once('style.load', async () => {
  map.setTerrain({ source: 'dem', exaggeration: TERRAIN_EXAG });

  // Shading is worked out to zoom 18, past the elevation data's 15, by blending its gradient (dem.js sampleGrad)
  map.addSource('analysis', { type: 'raster', tiles: analysisTiles(), tileSize: 256, minzoom: 11, maxzoom: 18 });
  map.addLayer({ id: 'analysis', type: 'raster', source: 'analysis', paint: { 'raster-opacity': ANALYSIS_OPACITY, 'raster-fade-duration': 0, 'raster-resampling': 'linear' } });
  // Avalanche terrain tiles from tools/terrain_wasatch.py (data to zoom 13, drawn smooth to 18 by dem.js terrainGrid)
  for (const id of ['ates', 'runout']) {
    map.addSource(id, { type: 'raster', tiles: [`wbca://${id}/{z}/{x}/{y}?p=${TILE_PX}`], tileSize: 256, minzoom: RUNOUT_MIN_Z, maxzoom: 18 });
    map.addLayer({ id, type: 'raster', source: id, layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.55, 'raster-fade-duration': 0, 'raster-resampling': 'linear' } });
  }

  addWeatherLayers();
  addDrawLayers();

  const [paths, zones] = await Promise.all([
    fetch('data/avalanche_paths.geojson').then(r => r.json()),
    loadAvyZones(),
  ]);
  state.avyPaths = paths;
  state.zones = zones;
  paths.features.forEach(f => { f.bbox = bboxOf(f.geometry); });
  zones.features.forEach(f => { f.bbox = bboxOf(f.geometry); });

  map.addSource('zones', { type: 'geojson', data: zones });
  // Each zone tinted with today's rating: plain from far out, a faint wash once you're in the terrain
  map.addLayer({ id: 'zones-fill', type: 'fill', source: 'zones', paint: { 'fill-color': DANGER_FILL, 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.38, 9, 0.22, 12, 0.05] } });
  map.addLayer({ id: 'zones-line', type: 'line', source: 'zones', paint: { 'line-color': ['match', ['get', 'level'], 1, '#50b848', 2, '#fff200', 3, '#f7941e', 4, '#ed1c24', 5, '#ed1c24', '#5fb3ff'], 'line-width': 2, 'line-dasharray': [3, 2], 'line-opacity': 0.85 } });
  map.addSource('zone-labels', { type: 'geojson', data: { type: 'FeatureCollection', features: zones.features.map(f => ({ type: 'Feature', properties: f.properties, geometry: { type: 'Point', coordinates: labelPoint(f) } })) } });
  map.addLayer({ id: 'zones-label', type: 'symbol', source: 'zone-labels', layout: { 'text-field': ['concat', ['get', 'name'], '\n', ['get', 'rating']], 'text-font': ['Open Sans Semibold'], 'text-size': 13 }, paint: { 'text-color': '#cfe6ff', 'text-halo-color': '#0b1a2a', 'text-halo-width': 1.5 } });

  map.addSource('avy', { type: 'geojson', data: paths, generateId: true });
  map.addLayer({ id: 'avy-fill', type: 'fill', source: 'avy', paint: { 'fill-color': '#ff3b6b', 'fill-opacity': ['case', ['boolean', ['feature-state', 'hover'], false], 0.35, 0.14] } });
  map.addLayer({ id: 'avy-line', type: 'line', source: 'avy', paint: { 'line-color': '#ff3b6b', 'line-width': 1.2, 'line-opacity': 0.85 } });
  map.addLayer({ id: 'avy-label', type: 'symbol', source: 'avy', minzoom: 13, filter: ['any', ['has', 'name'], ['has', 'pathName']], layout: { 'text-field': ['coalesce', ['get', 'name'], ['get', 'pathName']], 'text-font': ['Open Sans Semibold'], 'text-size': 11, 'symbol-placement': 'point' }, paint: { 'text-color': '#ffd6df', 'text-halo-color': '#3a0010', 'text-halo-width': 1.2 } });

  map.on('moveend', loadCaicPaths); loadCaicPaths();

  // Tours, drawn the onX way and then some: a soft glow, a dark casing, a bright dashed core and
  // direction chevrons, with a pin and name at each objective. Cyan because every warm and purple hue
  // is already taken by slope shading (yellow to purple), avalanche paths (pink) and the route (yellow).
  addTourImages();
  map.addSource('tours', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addSource('tour-ends', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  const W = (a, b) => ['interpolate', ['linear'], ['zoom'], 10, a, 15, b];
  map.addLayer({ id: 'tours-glow', type: 'line', source: 'tours', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': TOUR_COLOR, 'line-width': W(10, 22), 'line-blur': W(4, 8), 'line-opacity': 0.32 } });
  map.addLayer({ id: 'tours-casing', type: 'line', source: 'tours', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#06121c', 'line-width': W(5, 9), 'line-opacity': 0.95 } });
  map.addLayer({ id: 'tours-line', type: 'line', source: 'tours', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': TOUR_COLOR, 'line-width': W(2.6, 5), 'line-dasharray': [2.2, 1.1], 'line-opacity': 1 } });
  map.addLayer({ id: 'tours-arrows', type: 'symbol', source: 'tours', minzoom: 12, layout: { 'symbol-placement': 'line', 'symbol-spacing': ['interpolate', ['linear'], ['zoom'], 12, 60, 16, 110], 'icon-image': 'tour-chev', 'icon-size': W(0.7, 1), 'icon-rotation-alignment': 'map', 'icon-allow-overlap': true, 'icon-ignore-placement': true } });
  map.addLayer({ id: 'tours-hit', type: 'line', source: 'tours', paint: { 'line-color': '#000', 'line-width': 22, 'line-opacity': 0 } });
  map.addLayer({ id: 'tours-pin', type: 'symbol', source: 'tour-ends', layout: { 'icon-image': 'tour-pin', 'icon-anchor': 'bottom', 'icon-size': W(0.75, 1), 'icon-allow-overlap': true, 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': W(12, 15), 'text-anchor': 'top', 'text-offset': [0, 0.3], 'text-max-width': 8, 'text-optional': true }, paint: { 'text-color': '#ffffff', 'text-halo-color': '#06121c', 'text-halo-width': 2.2, 'text-halo-blur': 0.3 } });

  // Ski routes mapped in OpenStreetMap, beyond the Wasatch (tools/osm_routes.py): white, thinner than the
  // curated tours, skin tracks dashed and descents solid, named along the line
  map.addSource('osmroutes', { type: 'geojson', data: 'data/osm_routes.geojson', attribution: '<a href="https://www.openstreetmap.org/copyright" target="_blank">© OpenStreetMap contributors</a>' });
  map.addLayer({ id: 'osmr-casing', type: 'line', source: 'osmroutes', minzoom: 10, layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#06121c', 'line-width': W(3.5, 7), 'line-opacity': 0.85 } });
  map.addLayer({ id: 'osmr-line', type: 'line', source: 'osmroutes', minzoom: 10, filter: ['==', ['get', 'kind'], 'down'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#f4f8ff', 'line-width': W(1.6, 3.4) } });
  map.addLayer({ id: 'osmr-up', type: 'line', source: 'osmroutes', minzoom: 10, filter: ['==', ['get', 'kind'], 'up'], layout: { 'line-join': 'round', 'line-cap': 'butt' }, paint: { 'line-color': '#f4f8ff', 'line-width': W(1.6, 3.4), 'line-dasharray': [2, 1.4] } });
  map.addLayer({ id: 'osmr-label', type: 'symbol', source: 'osmroutes', minzoom: 12.5, filter: ['has', 'name'], layout: { 'symbol-placement': 'line', 'text-field': ['get', 'name'], 'text-font': ['Open Sans Semibold'], 'text-size': 12, 'text-offset': [0, -0.9] }, paint: { 'text-color': '#ffffff', 'text-halo-color': '#06121c', 'text-halo-width': 1.8 } });
  map.addLayer({ id: 'osmr-hit', type: 'line', source: 'osmroutes', minzoom: 10, paint: { 'line-color': '#000', 'line-width': 18, 'line-opacity': 0 } });

  map.addSource('tour-marks', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'tour-marks-dot', type: 'circle', source: 'tour-marks', paint: { 'circle-radius': ['match', ['get', 'kind'], 'death', 4, 5], 'circle-color': ['match', ['get', 'kind'], 'death', '#2b0a12', 'place', '#ffcf4a', '#ffffff'], 'circle-stroke-color': ['match', ['get', 'kind'], 'death', '#ff6b8a', 'place', '#0b0f14', '#7c3aed'], 'circle-stroke-width': 2 } });
  map.addLayer({ id: 'tour-marks-label', type: 'symbol', source: 'tour-marks', layout: { 'text-field': ['case', ['==', ['get', 'kind'], 'death'], ['concat', '† ', ['get', 'name']], ['get', 'name']], 'text-font': ['Open Sans Semibold'], 'text-size': ['match', ['get', 'kind'], 'death', 10, 12], 'text-offset': [0, 1.1], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': ['match', ['get', 'kind'], 'death', '#ffb3c2', '#ffffff'], 'text-halo-color': '#1a0a2a', 'text-halo-width': 1.5 } });

  map.addSource('route', { type: 'geojson', data: routeGeoJSON() });
  map.addLayer({ id: 'route-casing', type: 'line', source: 'route', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0b0f14', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 7, 15, 11] } });
  map.addLayer({ id: 'route-line', type: 'line', source: 'route', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ffcf4a', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3.5, 15, 6] } });
  // a recorded track (Start tour, or one picked from Past tours) and where you are while recording
  map.addSource('track', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  map.addLayer({ id: 'track-casing', type: 'line', source: 'track', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#1a0420', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 6, 15, 10] } });
  map.addLayer({ id: 'track-line', type: 'line', source: 'track', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ff5ad1', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3, 15, 5] } });
  map.addLayer({ id: 'track-me', type: 'circle', source: 'track', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': 7, 'circle-color': '#ff5ad1', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2.5 } });

  bindUI();
  applyLayerToggles();
  followZone();
  refreshAnalysis();
  renderLegend();
  updateRoute();
  loadUacRoutes();
  loadTours();
  loadAltaSnow();
  fetch('data/nhd_streams.geojson').then(r => r.json()).then(g => {
    state.streams = g.features.flatMap(f => (f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates])
      .map(line => ({ name: f.properties.name, line, bbox: bboxOf({ coordinates: line }) })));
    if (state.route.length > 1) updateRoute();
  }).catch(() => {});
  if (location.hash === '#avalanche') globalThis.openAvalanche?.();
});

/* hover / click on avalanche paths and zones */
let hoverId = null;
map.on('mousemove', 'avy-fill', e => {
  map.getCanvas().style.cursor = 'pointer';
  const id = e.features[0].id;
  if (hoverId !== null && hoverId !== id) map.setFeatureState({ source: 'avy', id: hoverId }, { hover: false });
  hoverId = id;
  map.setFeatureState({ source: 'avy', id }, { hover: true });
});
map.on('mouseleave', 'avy-fill', () => {
  map.getCanvas().style.cursor = '';
  if (hoverId !== null) map.setFeatureState({ source: 'avy', id: hoverId }, { hover: false });
  hoverId = null;
});

map.on('click', e => {
  if (draw.on) { setDraw([...draw.pts, [+e.lngLat.lng.toFixed(6), +e.lngLat.lat.toFixed(6)]]); return; }
  const tourHit = map.getLayer('tours-hit') && map.queryRenderedFeatures([[e.point.x - 8, e.point.y - 8], [e.point.x + 8, e.point.y + 8]], { layers: ['tours-pin', 'tours-hit'] })[0];
  if (tourHit) { selectTour(tourHit.properties.id); return; }
  const osmHit = map.getLayer('osmr-hit') && map.getLayoutProperty('osmr-hit', 'visibility') !== 'none' && map.queryRenderedFeatures([[e.point.x - 6, e.point.y - 6], [e.point.x + 6, e.point.y + 6]], { layers: ['osmr-hit'] })[0];
  if (osmHit) { osmRoutePopup(osmHit, e.lngLat); return; }
  const feats = map.queryRenderedFeatures(e.point, { layers: ['avy-fill', 'zones-line'].filter(l => map.getLayer(l) && map.getLayoutProperty(l, 'visibility') !== 'none') });
  const st = map.getLayer('snotel-pt') && map.getLayoutProperty('snotel-pt', 'visibility') !== 'none'
    && map.queryRenderedFeatures([[e.point.x - 10, e.point.y - 10], [e.point.x + 10, e.point.y + 10]], { layers: ['snotel-pt'] })[0];
  if (st) { snotelPopup(st); return; }
  const avy = feats.find(f => f.layer.id === 'avy-fill');
  if (avy) keyFold();   // the key would cover the popup
  if (avy && avy.properties.src === 'caic') {
    const p = avy.properties, val = v => String(v ?? '').trim();
    const rows = [['Path code', p.pathCode], ['Also called', p.pathAlias], ['Highway milepost', p.MilePost], ['Notes', p.pathComments]]
      .filter(([, v]) => val(v)).map(([k, v]) => `<div>${k}: <b>${esc(val(v))}</b></div>`).join('');
    keepInView(new maplibregl.Popup({ maxWidth: '280px' }).setLngLat(e.lngLat)
      .setHTML(`<b>${esc(val(p.pathName) || 'Unnamed avalanche path')}</b>${rows}<div class="muted small" style="margin-top:6px">Source: <a href="${CAIC_ITEM}" target="_blank" rel="noopener">Colorado Avalanche Information Center, Colorado Highway Avalanche Paths ↗</a> (© 2025, CC BY-NC-ND 4.0), shown as published. Highway paths only: CAIC's layer leaves out the backcountry and ski areas, and its outlines are estimates.</div>`)
      .addTo(map));
    return;
  }
  if (avy) {
    const p = avy.properties;
    const rows = [['Size', p.size], ['Return interval', p.return_interval], ['Start zone elev', p.start_elev], ['Vertical fall', p.vertical_fall], ['Start zone aspect', p.start_aspect]]
      .filter(([, v]) => v).map(([k, v]) => `<div>${k}: <b>${esc(v)}</b></div>`).join('');
    keepInView(new maplibregl.Popup({ maxWidth: '260px' }).setLngLat(e.lngLat)
      .setHTML(`<b>${esc(p.name || 'Unnamed avalanche path')}</b>${rows || '<div class="muted">No more attributes in the source data.</div>'}<div class="muted small" style="margin-top:4px">Source: <a href="https://gis.utah.gov/products/sgid/geoscience/avalanche-paths/" target="_blank" rel="noopener">Utah SGID Avalanche Paths ↗</a> (1989 survey)</div>`)
      .addTo(map));
    return;
  }
  if (!sheetOpenAtTap && !e.originalEvent?.target?.closest?.('.maplibregl-marker')) identify(e.lngLat);
});
// one label per zone: the centre of the bbox if it falls inside, else the widest horizontal chord through it
// Every US avalanche center's zones with today's rating (worker/avy.js); the last copy when there's no
// signal; UAC's outlines from the app itself if neither
const DANGER_FILL = ['match', ['get', 'level'], 1, '#50b848', 2, '#fff200', 3, '#f7941e', 4, '#ed1c24', 5, '#231f20', 'rgba(0,0,0,0)'];
async function loadAvyZones() {
  let z = null, savedAt = null;
  try {
    const r = await fetch('api/avyzones', { signal: AbortSignal.timeout(15000) });
    z = await r.json();
    if (!z.features?.length) throw new Error(z.error || 'no zones');
    store.set('avyzones', { at: Date.now(), z });
  } catch {
    const s = store.get('avyzones', null);
    z = s?.z; savedAt = s?.at || null;
    if (!z) {
      z = await fetch('data/uac_zones.geojson').then(r => r.json());
      z.features.forEach(f => Object.assign(f.properties, { center_id: 'UAC', center: 'Utah Avalanche Center', level: null }));
    }
  }
  z.features.forEach(f => {
    const p = f.properties;
    // A rating past its end time is never shown as current: no colour, and "Expired" in its place
    p.expired = !p.off && DANGER[p.level] && zoneExpired(p);
    if (p.expired) { p.was = p.level; p.level = null; }
    if (savedAt) p.savedAt = savedAt;
    p.rating = p.off ? 'Off season' : p.expired ? 'Expired: check the center' : DANGER[p.level] ? `${p.level} ${DANGER[p.level].name}${savedAt ? ' (saved)' : ''}` : 'No rating';
  });
  return z;
}
const zoneAt = (lng, lat) => state.zones?.features.find(f => inBbox([lng, lat], f.bbox) && inPolygon([lng, lat], f.geometry));
// The Avalanche button follows the zone in the middle of the map (risk.js)
function followZone() {
  const c = map.getCenter();
  globalThis.setAvyZone?.(zoneAt(c.lng, c.lat)?.properties || null);
}
function labelPoint(f) {
  const b = f.bbox, c = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  if (inPolygon(c, f.geometry)) return c;
  let best = c, bestW = 0;
  for (let k = 1; k < 20; k++) {
    const lat = b[1] + (b[3] - b[1]) * k / 20;
    let run = 0, start = null;
    for (let j = 0; j <= 100; j++) {
      const lng = b[0] + (b[2] - b[0]) * j / 100, on = inPolygon([lng, lat], f.geometry);
      if (on && start === null) start = lng;
      if ((!on || j === 100) && start !== null) { const w = lng - start; if (w > bestW) { bestW = w; best = [(start + lng) / 2, lat]; } start = null; }
    }
  }
  return best;
}
const inBbox = (pt, b) => pt[0] >= b[0] && pt[0] <= b[2] && pt[1] >= b[1] && pt[1] <= b[3];

/* cursor readout */
const readout = document.getElementById('readout');
let readoutSeq = 0, readoutTimer = null;
map.on('mousemove', e => {
  clearTimeout(readoutTimer);
  readoutTimer = setTimeout(async () => {
    const seq = ++readoutSeq;
    const s = await sampleAt(e.lngLat.lng, e.lngLat.lat);
    if (seq !== readoutSeq || !s) return;
    const zone = zoneAt(e.lngLat.lng, e.lngLat.lat);
    readout.textContent = `${fmt(s.elev * FT)} ft · ${fmt(s.slope)}° · ${aspectLabel(s.aspect)}${zone ? ` · ${zone.properties.center_id} ${zone.properties.name}: ${zone.properties.rating}` : ''}`;
  }, 60);
});
map.on('mouseout', () => { readout.textContent = ''; });

map.on('moveend', () => {
  followZone();
  const c = map.getCenter();
  store.set('center', [+c.lng.toFixed(5), +c.lat.toFixed(5)]);
  store.set('zoom', +map.getZoom().toFixed(2));
  store.set('pitch', +map.getPitch().toFixed(1));
  store.set('bearing', +map.getBearing().toFixed(1));
});

/* ---------- UI ---------- */
function bindUI() {
  const $ = id => document.getElementById(id);

  bindMenu();
  bindKey();
  bindTrackpad();
  bindSearch();

  // base map, shading and layers: the menu's option rows
  document.querySelectorAll('[data-mode]').forEach(b => b.onclick = () => setMode(b.dataset.mode));
  setMode(state.mode);
  document.querySelectorAll('[data-base]').forEach(b => b.onclick = () => setBasemap(b.dataset.base));
  setBasemap(basemap());
  document.querySelectorAll('[data-layer]').forEach(b => {
    b.setAttribute('aria-pressed', String(store.get('layer.' + b.dataset.layer, b.getAttribute('aria-pressed') === 'true')));
    b.onclick = () => { const on = b.getAttribute('aria-pressed') !== 'true'; b.setAttribute('aria-pressed', String(on)); store.set('layer.' + b.dataset.layer, on); applyLayerToggles(); menuValues(); };
  });
  const fb = $('focus-btn');
  if (fb) fb.onclick = () => applyFocus(!state.focus);
  applyFocus(store.get('focus', false));

  // rose: min slope stepper, All / Clear
  const slope = d => { state.minSlope = Math.min(50, Math.max(20, state.minSlope + d)); $('minslope').textContent = `${state.minSlope}°`; store.set('minSlope', state.minSlope); refreshAnalysis(); updateRoute(); };
  $('minslope').textContent = `${state.minSlope}°`;
  $('ms-down').onclick = () => slope(-1);
  $('ms-up').onclick = () => slope(1);
  buildRose();
  document.querySelectorAll('[data-rose]').forEach(b => b.onclick = () => { state.mask = b.dataset.rose === 'all' ? 0xffffff : 0; roseChanged(); });

  bindTourCard();
}

/* ---------- the menu: closed until asked for, so the map has the whole screen ----------
   One page at a time, each opening the next: Menu › Tours › a canyon › a tour; Base map; Shading › Rose;
   Layers. Back steps up a page; on phones it rises from the bottom and drags down to close. */
const PAGE_TITLE = { root: 'Menu', tours: 'Tours', plan: 'Tour', base: 'Base map', shade: 'Shading', rose: 'Avalanche rose', layers: 'Layers' };
const MODE_NAME = { none: 'Off', slope: 'Slope', aspect: 'Aspect', match: 'Rose', safe: 'Low-angle' };
const LAYER_NAME = { avypaths: 'Slide paths', osmroutes: 'Ski routes (OpenStreetMap)', ates: 'ATES', runout: 'Runout', zones: 'Avalanche danger', radar: 'Radar', sun: 'Sun and shade', snowfc: 'Heavy snow chance', snowdepth: 'Snow depth', snotel: 'Snow stations' };
let menuStack = ['root'];
function showPage() {
  const cur = menuStack.at(-1);
  document.querySelectorAll('#panel .tab').forEach(t => { t.hidden = t.id !== 'pg-' + cur; });
  document.getElementById('pnl-title').textContent = cur === 'area' ? AREA_NAME[state.area] || state.area || 'Tours'
    : PAGE_TITLE[cur];
  document.getElementById('pnl-back').hidden = menuStack.length < 2;
  document.getElementById('pg-' + cur).scrollTop = 0;
  if (cur === 'area') renderTours();
}
function openMenu(...pages) {
  menuStack = pages.length ? pages : ['root'];
  menuValues();
  showPage();
  setSheet('open');
}
function goPage(name) { menuStack.push(name); showPage(); }
function goBack() { if (menuStack.length > 1) { menuStack.pop(); showPage(); } else closeMenu(); }
function closeMenu() { setSheet('closed'); }
function setSheet(st) {
  document.getElementById('panel').dataset.state = st;
  document.getElementById('menu-btn').setAttribute('aria-expanded', String(st === 'open'));
}
// what each Menu row is set to, beside it
function menuValues() {
  const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
  const f = state.tourId && tourById(state.tourId);
  set('m-tours', state.tours ? String(state.tours.features.length) : '');
  document.getElementById('m-plan-row').hidden = !f;
  set('m-plan', f ? f.properties.name : '');
  set('m-base', basemap() === 'topo' ? 'Topo' : 'Photo');
  set('m-shade', MODE_NAME[state.mode] || '');
  set('m-rose', state.mask ? `${popcount(state.mask)}/24` : '');
  const on = [...document.querySelectorAll('[data-layer]')].filter(b => b.getAttribute('aria-pressed') === 'true').map(b => LAYER_NAME[b.dataset.layer]);
  set('m-layers', on.length ? on.join(', ') : 'Off');
}
function bindMenu() {
  const $ = id => document.getElementById(id);
  $('menu-btn').onclick = () => $('panel').dataset.state === 'open' ? closeMenu() : openMenu();
  $('pnl-back').onclick = goBack;
  $('pnl-close').onclick = closeMenu;
  document.querySelectorAll('#panel [data-go]').forEach(b => b.addEventListener('click', () => goPage(b.dataset.go)));
  $('tm-open').onclick = () => openMenu('root', 'tours', 'area', 'plan');
  $('tm-clear').onclick = clearTour;
  addEventListener('keydown', e => { if (e.key === 'Escape' && $('panel').dataset.state === 'open') closeMenu(); });
  map.on('click', () => { if (!matchMedia('(min-width: 900px)').matches) closeMenu(); });
  bindSheet();
  menuValues();
}
// Phones: drag the menu down by its handle or title row, or by its page when that's scrolled to the top
function bindSheet() {
  const sheet = document.getElementById('panel'), grips = [document.getElementById('sheet-handle'), sheet.querySelector('.pnl-head')];
  const phone = () => innerWidth < 900;
  let drag = null;   // { y0, on: moving the sheet }
  const move = y => {
    if (!drag.on) { drag.on = true; sheet.classList.add('dragging'); }
    sheet.style.transform = `translateY(${Math.max(0, y - drag.y0)}px)`;
  };
  const end = y => {
    const d = drag; drag = null;
    if (!d?.on) return false;
    sheet.classList.remove('dragging'); sheet.style.transform = '';
    if (y - d.y0 > 70) closeMenu();
    return true;
  };
  // handle and title row: pointer events, followed on the window so the drag holds wherever the finger goes
  let swallowUntil = 0;
  for (const el of grips) {
    el.addEventListener('pointerdown', e => {
      if (!phone() || e.button) return;
      drag = { y0: e.clientY, on: false };
      const mv = ev => { if (ev.pointerId === e.pointerId && drag && (drag.on || ev.clientY - drag.y0 > 6)) move(ev.clientY); };
      const up = ev => {
        if (ev.pointerId !== e.pointerId) return;
        removeEventListener('pointermove', mv); removeEventListener('pointerup', up); removeEventListener('pointercancel', up);
        if (drag && end(ev.clientY)) swallowUntil = performance.now() + 400;
        drag = null;
      };
      addEventListener('pointermove', mv); addEventListener('pointerup', up); addEventListener('pointercancel', up);
    });
  }
  // a drag that ends on Back or Close doesn't also press it
  sheet.querySelector('.pnl-head').addEventListener('click', e => { if (performance.now() < swallowUntil) { e.stopPropagation(); e.preventDefault(); } }, true);
  // the page: touch events, so it still scrolls natively unless it's at the top and pulled down
  let t = null;   // { y0, el, mode: null | 'sheet' | 'scroll' }
  sheet.addEventListener('touchstart', e => {
    if (!phone() || e.touches.length !== 1 || !e.target.closest('.tab') || e.target.closest('#rose, input, select, canvas')) { t = null; return; }
    t = { y0: e.touches[0].clientY, el: e.target.closest('.tab'), mode: null };
  }, { passive: true });
  sheet.addEventListener('touchmove', e => {
    if (!t) return;
    const y = e.touches[0].clientY, dy = y - t.y0;
    if (!t.mode) {
      if (Math.abs(dy) < 6) return;
      t.mode = dy > 0 && t.el.scrollTop <= 0 ? 'sheet' : 'scroll';
      if (t.mode === 'sheet') drag = { y0: t.y0, on: false };
    }
    if (t.mode === 'sheet') { e.preventDefault(); move(y); }
  }, { passive: false });
  const tEnd = e => { if (t?.mode === 'sheet') end(e.changedTouches[0].clientY); t = null; };
  sheet.addEventListener('touchend', tEnd);
  sheet.addEventListener('touchcancel', tEnd);
}

/* ---------- draw a route (also the measure tool), and GPX in and out ---------- */
// Tap to add points; the bar shows distance, gain and loss, time at your pace, the steepest slope and
// how much is 30°+, from the same elevation data as the shading (every 15 m along the line).
const draw = { on: false, pts: store.get('draw', []), name: store.get('drawName', ''), seq: 0, st: null };
const drawGeoJSON = () => ({ type: 'FeatureCollection', features: [
  ...(draw.pts.length > 1 ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: draw.pts }, properties: {} }] : []),
  // every point while drawing (up to 80), otherwise the two ends
  ...draw.pts.map((p, i) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: p }, properties: { end: i === 0 || i === draw.pts.length - 1 } }))
    .filter(f => (draw.on && draw.pts.length <= 80) || f.properties.end),
] });
function addDrawLayers() {
  map.addSource('draw', { type: 'geojson', data: drawGeoJSON() });
  map.addLayer({ id: 'draw-casing', type: 'line', source: 'draw', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0b0f14', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 6, 15, 10] } });
  map.addLayer({ id: 'draw-line', type: 'line', source: 'draw', filter: ['==', '$type', 'LineString'], layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#ff9f1c', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 3, 15, 5] } });
  map.addLayer({ id: 'draw-pt', type: 'circle', source: 'draw', filter: ['==', '$type', 'Point'], paint: { 'circle-radius': ['case', ['get', 'end'], 6, 4.5], 'circle-color': '#ffffff', 'circle-stroke-color': '#ff9f1c', 'circle-stroke-width': 2.5 } });
  document.getElementById('draw-row').onclick = () => { closeMenu(); drawMode(true); };
  const file = document.getElementById('gpx-file');
  document.getElementById('gpx-row').onclick = () => file.click();
  file.onchange = async () => {
    const f = file.files[0]; file.value = '';
    if (!f) return;
    closeMenu();
    try {
      if (f.size > 20e6) throw new Error('That file is over 20 MB');
      const g = parseGpx(await f.text());
      draw.name = g.name || f.name.replace(/\.[^.]+$/, '');
      drawMode(false); setDraw(g.pts);
      const b = g.pts.reduce((b, c) => [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])], [180, 90, -180, -90]);
      map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: { top: 110, bottom: 190, left: 30, right: 74 }, duration: 900 });
    } catch (e) { draw.err = e.message; renderDraw(); }
  };
  if (draw.pts.length) renderDraw();
}
function setDraw(pts) {
  draw.pts = pts; draw.err = null;
  if (!pts.length) draw.name = '';
  store.set('draw', pts.length <= 3000 ? pts : []); store.set('drawName', draw.name);
  map.getSource('draw')?.setData(drawGeoJSON());
  drawOnTop();
  renderDraw(); drawStats();
}
// Over the tour lines, which load after it
const drawOnTop = () => ['draw-casing', 'draw-line', 'draw-pt'].forEach(id => map.getLayer(id) && map.moveLayer(id));
function drawMode(on) {
  draw.on = on;
  map.getCanvas().style.cursor = on ? 'crosshair' : '';
  map.getSource('draw')?.setData(drawGeoJSON());
  drawOnTop();
  renderDraw();
}
async function drawStats() {
  const seq = ++draw.seq;
  if (draw.pts.length < 2) { draw.st = null; renderDraw(); return; }
  let len = 0; for (let i = 1; i < draw.pts.length; i++) len += haversine(draw.pts[i - 1], draw.pts[i]);
  const pts = densify(draw.pts, Math.max(15, len / 800));
  const ss = await Promise.all(pts.map(p => sampleAt(p[0], p[1]).catch(() => null)));
  if (seq !== draw.seq) return;
  let dist = 0, gain = 0, loss = 0, hi = -Infinity, lo = Infinity, steep = 0, max = 0;
  const prof = [];
  for (let i = 0; i < pts.length; i++) {
    const d = i ? haversine(pts[i - 1], pts[i]) : 0; dist += d;
    const s = ss[i]; if (!s) continue;
    const prev = ss[i - 1];
    if (prev) { const dz = s.elev - prev.elev; if (dz > 0) gain += dz; else loss -= dz; }
    hi = Math.max(hi, s.elev); lo = Math.min(lo, s.elev);
    if (s.slope > max) max = s.slope;
    if (s.slope >= 30) steep += d;
    prof.push([dist, s.elev, s.slope]);
  }
  draw.st = { dist, gain, loss, hi, lo, steep, max, prof };
  renderDraw();
}
function drawProfile(prof) {
  if (prof.length < 2) return '';
  const W = 300, H = 46, maxD = prof.at(-1)[0] || 1;
  const es = prof.map(p => p[1]), lo = Math.min(...es), span = Math.max(Math.max(...es) - lo, 15);
  const X = d => (d / maxD * W).toFixed(1), Y = e => (H - 3 - (e - lo) / span * (H - 6)).toFixed(1);
  // the line coloured by slope: under 30° plain, 30°+ in the shading's colours
  const segs = prof.slice(1).map((p, i) => {
    const sl = p[2], c = sl < 30 ? '#ffd08a' : sl < 35 ? 'rgb(255,120,0)' : sl < 40 ? 'rgb(230,30,30)' : 'rgb(150,0,170)';
    return `<line x1="${X(prof[i][0])}" y1="${Y(prof[i][1])}" x2="${X(p[0])}" y2="${Y(p[1])}" stroke="${c}"/>`;
  }).join('');
  return `<svg class="db-prof" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-label="Elevation profile">${segs}</svg>`;
}
function renderDraw() {
  const bar = document.getElementById('draw-bar');
  const show = draw.on || draw.pts.length > 0 || draw.err;
  bar.hidden = !show;
  document.getElementById('tour-mini').classList.toggle('under-draw', !!show);
  if (!show) return;
  const s = draw.st, pace = store.get('pace', 1000);
  const top = draw.err ? `<span class="db-err">${esc(draw.err)}</span>`
    : draw.pts.length < 2 ? `<span class="muted">${draw.on ? 'Tap the map to add points' : 'No route'}</span>`
    : !s ? `<span class="muted">Measuring…</span>`
    : `<b>${mi(s.dist)} mi</b><span>+${fmt(s.gain * FT)} ft</span><span>−${fmt(s.loss * FT)} ft</span><span>${hm(s.gain * FT / pace)}</span>`;
  const sub = s && draw.pts.length > 1 ? `<small>${draw.name ? `${esc(draw.name)} · ` : ''}${fmt(s.lo * FT)}–${fmt(s.hi * FT)} ft · steepest ${fmt(s.max)}°${s.steep > 15 ? ` · ${mi(s.steep)} mi at 30°+` : ''}</small>` : '';
  bar.innerHTML = `<div class="db-top">${top}</div>${sub}${s ? drawProfile(s.prof) : ''}
    <div class="db-acts">
      ${draw.on ? `<button data-d="undo"${draw.pts.length ? '' : ' disabled'}>Undo</button><button data-d="done" class="on">Done</button>` : `<button data-d="edit">${draw.pts.length ? 'Add points' : 'Draw'}</button>`}
      <button data-d="gpx"${draw.pts.length > 1 ? '' : ' disabled'}>GPX</button>
      <button data-d="clear" aria-label="Clear the route">${ICON.close}</button>
    </div>`;
  bar.querySelectorAll('[data-d]').forEach(b => b.onclick = async () => {
    const d = b.dataset.d;
    if (d === 'undo') setDraw(draw.pts.slice(0, -1));
    else if (d === 'done') drawMode(false);
    else if (d === 'edit') drawMode(true);
    else if (d === 'clear') { drawMode(false); setDraw([]); }
    else if (d === 'gpx') {
      const eles = await Promise.all(draw.pts.map(p => sampleAt(p[0], p[1]).then(s => s?.elev ?? null).catch(() => null)));
      exportGpx(draw.pts, draw.name || 'Route', eles);
    }
  });
}
// GPX: a track (or a route) in, thinned to a point every 20 m and at most 3,000
function parseGpx(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error("That file isn't GPX");
  let els = [...doc.getElementsByTagName('trkpt')];
  if (!els.length) els = [...doc.getElementsByTagName('rtept')];
  if (!els.length) throw new Error('No track or route in that file');
  const c = els.map(p => [+p.getAttribute('lon'), +p.getAttribute('lat')]).filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) <= 180 && Math.abs(y) <= 90);
  if (c.length < 2) throw new Error('No track or route in that file');
  let out = [c[0]];
  for (const p of c.slice(1)) if (haversine(out.at(-1), p) >= 20) out.push(p);
  if (out.at(-1) !== c.at(-1)) out.push(c.at(-1));
  const k = Math.ceil(out.length / 3000);
  if (k > 1) out = out.filter((_, i) => i % k === 0 || i === out.length - 1);
  const name = (doc.getElementsByTagName('trk')[0] || doc.getElementsByTagName('rte')[0])?.getElementsByTagName('name')[0]?.textContent?.trim().slice(0, 80);
  return { name, pts: out.map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]) };
}
// GPX out: shared as a file where the phone can (iPhone: Save to Files, or straight to another app), else downloaded
async function exportGpx(pts, name, eles, times) {
  const x = v => String(v).replace(/[<>&"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="ReallyOpenSnow (snow.jakebondar.com)" xmlns="http://www.topografix.com/GPX/1/1">
<metadata><name>${x(name)}</name></metadata>
<trk><name>${x(name)}</name><trkseg>
${pts.map((p, i) => `<trkpt lat="${p[1].toFixed(6)}" lon="${p[0].toFixed(6)}">${eles?.[i] != null ? `<ele>${(+eles[i]).toFixed(1)}</ele>` : ''}${times?.[i] ? `<time>${new Date(times[i]).toISOString()}</time>` : ''}</trkpt>`).join('\n')}
</trkseg></trk>
</gpx>
`;
  const file = new File([xml], `${(name || 'route').replace(/[^\w -]+/g, '').trim().replace(/\s+/g, '-') || 'route'}.gpx`, { type: 'application/gpx+xml' });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/* ---------- weather on the map: radar, WPC's heavy-snow chance, snow depth ---------- */
const wx = { radarAt: null, radarCheck: 0, fc: null, fcDay: store.get('wpcDay', 1), fcIn: store.get('wpcIn', 8) };
const fmtTime = t => new Date(t).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
const RADAR_TILES = t => [`https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/nexrad-n0q-900913/{z}/{x}/{y}.png?t=${t}`];
function addWeatherLayers() {
  map.addLayer({ id: 'sun', type: 'hillshade', source: 'demhs', layout: { visibility: 'none' }, paint: {
    'hillshade-illumination-anchor': 'map', 'hillshade-illumination-direction': 180, 'hillshade-illumination-altitude': 30, 'hillshade-exaggeration': 1,
    'hillshade-highlight-color': 'rgba(255, 214, 120, 0.85)', 'hillshade-shadow-color': 'rgba(8, 18, 52, 0.85)', 'hillshade-accent-color': 'rgba(0, 0, 0, 0)' } }, 'analysis');
  // NEXRAD composite, every 5 minutes: Iowa Environmental Mesonet's public tiles (CORS open)
  map.addSource('radar', { type: 'raster', tiles: RADAR_TILES(0), tileSize: 256, maxzoom: 10, attribution: '<a href="https://mesonet.agron.iastate.edu/" target="_blank">NEXRAD via IEM</a>' });
  map.addLayer({ id: 'radar', type: 'raster', source: 'radar', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.7, 'raster-fade-duration': 0 } });
  // NOHRSC's daily modelled snow depth (SNODAS), drawn by NOAA's map service for each tile
  map.addSource('snowdepth', { type: 'raster', tileSize: 256, maxzoom: 11, attribution: '<a href="https://www.nohrsc.noaa.gov/" target="_blank">NOAA NOHRSC</a>',
    tiles: ['https://mapservices.weather.noaa.gov/raster/rest/services/snow/NOHRSC_Snow_Analysis/MapServer/export?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true&layers=show:3&f=image'] });
  map.addLayer({ id: 'snowdepth', type: 'raster', source: 'snowdepth', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.6, 'raster-fade-duration': 0 } });
  // WPC: where there's at least a 10 / 40 / 70% chance of the chosen amount that day (worker/index.js wpcSnow)
  map.addSource('snowfc', { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, attribution: '<a href="https://www.wpc.ncep.noaa.gov/wwd/winter_wx.shtml" target="_blank">NOAA WPC</a>' });
  map.addLayer({ id: 'snowfc-fill', type: 'fill', source: 'snowfc', layout: { visibility: 'none' }, paint: { 'fill-color': ['match', ['get', 'level'], 1, '#9ecbff', 2, '#3d7bff', '#b04bff'], 'fill-opacity': ['interpolate', ['linear'], ['zoom'], 5, 0.45, 11, 0.2] } });
  map.addLayer({ id: 'snowfc-line', type: 'line', source: 'snowfc', layout: { visibility: 'none' }, paint: { 'line-color': ['match', ['get', 'level'], 1, '#9ecbff', 2, '#3d7bff', '#b04bff'], 'line-width': 1.2 } });
  map.addSource('snotel', { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, attribution: '<a href="https://www.nrcs.usda.gov/resources/data-and-reports/snow-and-water-interactive-map" target="_blank">USDA NRCS SNOTEL</a>' });
  map.addLayer({ id: 'snotel-pt', type: 'circle', source: 'snotel', layout: { visibility: 'none' }, paint: {
    'circle-radius': ['interpolate', ['linear'], ['zoom'], 4, 3.5, 8, 6, 12, 8],
    'circle-color': ['step', ['get', 'd3'], '#8796a8', 1, '#9ecbff', 6, '#3d7bff', 12, '#b04bff'],
    'circle-stroke-color': '#0b0f14', 'circle-stroke-width': 1.5, 'circle-opacity': ['case', ['<', ['get', 'd'], 0], 0.4, 1] } });
  map.addLayer({ id: 'snotel-label', type: 'symbol', source: 'snotel', minzoom: 6.5, layout: { visibility: 'none', 'text-field': ['get', 'label'], 'text-font': ['Open Sans Semibold'], 'text-size': 12, 'text-offset': [0, 1.1], 'text-anchor': 'top' },
    paint: { 'text-color': '#ffffff', 'text-halo-color': '#0b0f14', 'text-halo-width': 1.6 } });
  document.querySelectorAll('[data-wpcday]').forEach(b => b.onclick = () => { wx.fcDay = +b.dataset.wpcday; store.set('wpcDay', wx.fcDay); loadSnowFc(); });
  document.querySelectorAll('[data-wpcin]').forEach(b => b.onclick = () => { wx.fcIn = +b.dataset.wpcin; store.set('wpcIn', wx.fcIn); loadSnowFc(); });
}
// A popup wider than half the map (a phone) can be placed partly off screen: MapLibre picks its side
// from half its width. Pan just enough to show all of it.
function keepInView(pop) {
  requestAnimationFrame(() => {
    const el = pop.getElement?.(); if (!el || !pop.isOpen()) return;
    const r = el.getBoundingClientRect(), m = map.getContainer().getBoundingClientRect(), pad = 8;
    const dx = r.left < m.left + pad ? r.left - m.left - pad : r.right > m.right - pad ? r.right - m.right + pad : 0;
    const dy = r.top < m.top + 70 ? r.top - m.top - 70 : r.bottom > m.bottom - pad ? r.bottom - m.bottom + pad : 0;
    if (dx || dy) map.panBy([dx, dy], { duration: 250 });
  });
  return pop;
}
// SNOTEL: each station's latest daily reading (worker/snotel.js), coloured by new snow in 3 days
async function loadSnotel() {
  if (wx.snotelAt && Date.now() - wx.snotelAt < 30 * 60e3) return;
  wx.snotelAt = Date.now();
  try {
    const d = await fetch('api/snotel').then(r => r.json());
    if (!d.stations?.length) { wx.snotelAt = Date.now() - 29 * 60e3; return; }   // being collected: ask again in a minute
    wx.snotelDate = d.stations.map(s => s.date).sort().at(-1);
    map.getSource('snotel').setData({ type: 'FeatureCollection', features: d.stations.map(s => ({
      type: 'Feature', geometry: { type: 'Point', coordinates: [s.lon, s.lat] },
      properties: { ...s, d1: s.d1 ?? -99, d3: s.d3 ?? -99, d: s.d ?? -1, label: s.d == null ? '' : `${s.d}"${s.d3 > 0 ? ` +${s.d3}` : ''}` },
    })) });
    renderKeyList();
  } catch { wx.snotelAt = 0; }
}
function snotelPopup(f) {
  const p = f.properties, [lon, lat] = f.geometry.coordinates;
  const sgn = v => v === -99 ? '–' : `${v > 0 ? '+' : ''}${v}"`;
  const pct = p.swe != null && p.med > 0 ? Math.round(100 * p.swe / p.med) : null;
  const id = String(p.t).split(':')[0];
  const sp = { id: spotId(lat, lon), name: `${p.n} SNOTEL`, k: 'n', ft: p.ft, area: p.st, lat: +lat.toFixed(3), lon: +lon.toFixed(3) };
  const pop = new maplibregl.Popup({ maxWidth: '280px', className: 'id-pop' }).setLngLat([lon, lat]).setHTML(`<b>${esc(p.n)} SNOTEL</b>
    <div class="muted">${fmt(p.ft)} ft · ${esc(p.st)} · #${esc(id)}</div>
    <div>Snow depth <b>${p.d >= 0 ? `${p.d}"` : '–'}</b> · 24 h ${sgn(p.d1)} · 3 days ${sgn(p.d3)}</div>
    ${p.swe != null ? `<div>Snow water <b>${p.swe}"</b>${pct != null ? ` · <b>${pct}%</b> of the median for the date (${p.med}")` : ''}</div>` : ''}
    <div class="id-src">USDA NRCS SNOTEL daily reading of ${esc(new Date(p.date + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }))}</div>
    <div class="id-acts"><a class="id-act" href="https://wcc.sc.egov.usda.gov/nwcc/site?sitenum=${encodeURIComponent(id)}" target="_blank" rel="noopener">Station page</a><a class="id-act" href="${esc(spotHref(sp))}">Snow forecast</a></div>`).addTo(map);
  keepInView(pop);
}
// Sun and shade: a second hillshade lit from where the sun is (azimuth and height at the map's centre)
// at a time picked today. It shows how squarely each slope faces the sun, not shadows cast by ridges.
function sunPosition(t, lat, lon) {
  const r = Math.PI / 180, d = t / 86400000 - 10957.5;   // days from J2000.0
  const g = (357.529 + 0.98560028 * d) * r, q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * r, e = (23.439 - 0.00000036 * d) * r;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)), dec = Math.asin(Math.sin(e) * Math.sin(L));
  const H = ((18.697374558 + 24.06570982441908 * d) * 15 + lon) * r - ra, la = lat * r;
  const alt = Math.asin(Math.sin(la) * Math.sin(dec) + Math.cos(la) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H), Math.tan(dec) * Math.cos(la) - Math.sin(la) * Math.cos(H));
  return { alt: alt / r, az: (az / r + 360) % 360 };
}
function sunDay() {
  // Today's daylight at the map's centre, as the slider's range: sunrise to sunset in 10-minute steps
  const c = map.getCenter(), d0 = new Date(); d0.setHours(4, 0, 0, 0);
  const steps = [];
  for (let m = 0; m <= 18 * 60; m += 10) { const t = d0.getTime() + m * 60e3; if (sunPosition(t, c.lat, c.lng).alt > 0) steps.push(t); }
  return steps;
}
function paintSun() {
  const input = document.getElementById('sun-time');
  const steps = sunDay();
  if (!steps.length) { document.getElementById('sun-label').textContent = 'No sun here today'; return; }
  if (!wx.sunBound) {
    wx.sunBound = true;
    // starts at now, or midday when it's dark
    const now = Date.now(), i = steps.findIndex(t => t >= now);
    input.value = String(Math.round(100 * (i > 0 ? i : steps.length / 2) / (steps.length - 1)));
    input.oninput = () => paintSun();
    map.on('moveend', () => { if (map.getLayoutProperty('sun', 'visibility') === 'visible') paintSun(); });
  }
  const at = steps[Math.round(+input.value / 100 * (steps.length - 1))];
  const c = map.getCenter(), s = sunPosition(at, c.lat, c.lng);
  wx.sun = { at, ...s };
  map.setPaintProperty('sun', 'hillshade-illumination-direction', s.az);
  map.setPaintProperty('sun', 'hillshade-illumination-altitude', Math.max(1, s.alt));
  document.getElementById('sun-label').textContent = `${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · sun ${Math.round(s.alt)}° up, from the ${ASPECTS[sectorOf(s.az)]}`;
  renderKeyList();
}
async function loadSnowFc() {
  document.querySelectorAll('[data-wpcday]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.wpcday === wx.fcDay)));
  document.querySelectorAll('[data-wpcin]').forEach(b => b.setAttribute('aria-pressed', String(+b.dataset.wpcin === wx.fcIn)));
  const key = `${wx.fcDay}/${wx.fcIn}`;
  if (wx.fcKey === key && Date.now() - wx.fcAt < 30 * 60e3) return;
  wx.fcKey = key; wx.fcAt = Date.now();
  try {
    const d = await fetch(`api/wpcsnow?day=${wx.fcDay}&in=${wx.fcIn}`).then(r => r.json());
    if (d.error) throw new Error(d.error);
    if (wx.fcKey !== key) return;
    wx.fc = d; map.getSource('snowfc').setData(d); renderKeyList();
  } catch { wx.fcKey = null; }
}
// The radar's time, and new tiles when a newer scan is out (checked at most every 2 minutes)
async function radarTime() {
  if (Date.now() - wx.radarCheck < 120e3) return;
  wx.radarCheck = Date.now();
  try {
    const m = await fetch('https://mesonet.agron.iastate.edu/data/gis/images/4326/USCOMP/n0q_0.json').then(r => r.json());
    const at = m.meta?.valid;
    if (at && at !== wx.radarAt) { wx.radarAt = at; map.getSource('radar').setTiles(RADAR_TILES(Date.parse(at) / 1000)); renderKeyList(); }
  } catch { /* the tiles still show */ }
}
setInterval(() => { if (document.visibilityState === 'visible' && map.getLayer('radar') && map.getLayoutProperty('radar', 'visibility') === 'visible') radarTime(); }, 150e3);

function applyLayerToggles() {
  const on = id => document.querySelector(`[data-layer="${id}"]`)?.getAttribute('aria-pressed') === 'true';
  const vis = (ids, v) => ids.forEach(id => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', v ? 'visible' : 'none'));
  vis(['avy-fill', 'avy-line', 'avy-label'], on('avypaths'));
  vis(['osmr-casing', 'osmr-line', 'osmr-up', 'osmr-label', 'osmr-hit'], on('osmroutes'));
  if (on('avypaths')) loadCaicPaths();
  vis(['zones-fill', 'zones-line', 'zones-label'], on('zones'));
  vis(['ates'], on('ates'));
  vis(['radar'], on('radar'));
  vis(['snowdepth'], on('snowdepth'));
  vis(['sun'], on('sun'));
  document.getElementById('sun-opts').hidden = !on('sun');
  if (on('sun')) paintSun();
  vis(['snotel-pt', 'snotel-label'], on('snotel'));
  if (on('snotel')) loadSnotel();
  vis(['snowfc-fill', 'snowfc-line'], on('snowfc'));
  document.getElementById('snowfc-opts').hidden = !on('snowfc');
  if (on('snowfc')) loadSnowFc();
  if (on('radar')) radarTime();
  vis(['runout'], on('runout'));
  document.getElementById('ates-key').hidden = !on('ates');
  document.getElementById('runout-key').hidden = !on('runout');
}

function refreshAnalysis() {
  map.setLayoutProperty('analysis', 'visibility', state.mode === 'none' ? 'none' : 'visible');
  if (state.mode !== 'none') map.getSource('analysis').setTiles(analysisTiles());
  renderLegend();
}

// The shading's colours, on the map under the top bar: slope and aspect as a strip, Rose and Low-angle as one swatch
function renderLegend() {
  const el = document.getElementById('legend');
  const rgb = c => `rgb(${c.join(',')})`;
  const ramp = items => { el.className = 'key-row ramp'; el.innerHTML = items.map(([c, l]) => `<span><i style="background:${rgb(c)}"></i>${l}</span>`).join(''); };
  el.className = 'key-row';
  // Each strip says what it is: a bare row of numbers doesn't
  const titled = (t, items) => { ramp(items); el.insertAdjacentHTML('afterbegin', `<b class="key-t">${t}</b>`); };
  if (state.mode === 'slope') titled('Slope<br>angle', SLOPE_CLASSES.map(([lo, , c], i) => [c, i === SLOPE_CLASSES.length - 1 ? `${lo}°+` : `${lo}°`]));
  else if (state.mode === 'aspect') titled('Facing', ASPECTS.map((a, i) => [ASPECT_COLORS[i], a]));
  else if (state.mode === 'match') el.innerHTML = `<span><i style="background:${rgb(MATCH_COLOR)}"></i>Rose ${state.minSlope}°+ · ${popcount(state.mask)}/24</span>`;
  else if (state.mode === 'safe') el.innerHTML = `<span><i style="background:${rgb(SAFE_COLOR)}"></i>Under ${SAFE_MAX_SLOPE}° · no runout above</span>`;
  else el.innerHTML = '';
  renderKeyList();
}

// "What's on the map": a swatch and a plain name for each thing drawn, only the ones showing now.
// Open on a first visit on a big screen (on a phone it would cover a third of the map); after that it
// stays as it was left. It folds away when a tap or a search opens a place's card.
function renderKeyList() {
  const el = document.getElementById('key-list');
  if (!el) return;
  const on = id => map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== 'none';
  // only what's actually drawn in this view, not every layer that's switched on somewhere
  const seen = id => on(id) && map.queryRenderedFeatures({ layers: [id] }).length > 0;
  const fine = matchMedia('(pointer: fine)').matches;
  const rows = [
    seen('tours-line') && ['<i class="sw-line" style="background:#2ee6ff"></i>', 'Ski tours (tap one for its card)'],
    seen('tours-pin') && ['<i class="sw-pin"></i>', 'Tour objective'],
    (seen('osmr-line') || seen('osmr-up')) && ['<i class="sw-line" style="background:#f4f8ff"></i>', 'Ski routes mapped in OpenStreetMap: dashed up, solid down (tap one)'],
    state.route?.length > 1 && ['<i class="sw-line" style="background:#ffcf4a"></i>', 'Your picked tour'],
    seen('avy-line') && ['<i class="sw-box" style="border-color:#ff3b6b;background:rgba(255,59,107,.18)"></i>', `Avalanche paths: ${[...new Set(map.queryRenderedFeatures({ layers: ['avy-line'] }).map(f => f.properties.src || 'sgid'))].map(k => AVY_PATH_SRC[k] || k).join('; ')} (tap one)`],
    (on('ates') || on('runout') || state.mode === 'safe') && (() => {
      const c = map.getCenter(), r = runoutRegionAt(c.lng, c.lat);
      return ['<i class="sw-tap">◬</i>', r ? `Terrain class and runout: ${r[0]} (AutoATES method, modelled, not field-checked)`
        : 'No terrain class or runout model here. Modelled: Central Wasatch, Lake Tahoe, and Colorado (Front Range and Summit County, Cameron Pass, Steamboat, Aspen, Crested Butte, Red Mountain Pass, Wolf Creek Pass)'];
    })(),
    on('zones-line') && ['<i class="sw-dash"></i>', "Avalanche forecast zone, tinted with today's rating (every US center)"],
    on('radar') && ['<i class="sw-ramp" style="background:linear-gradient(90deg,#04e9e7,#01c501,#fdf802,#fd9500,#fd0000)"></i>', `Radar, light to heavy (NEXRAD via Iowa Environmental Mesonet${wx.radarAt ? `, ${fmtTime(wx.radarAt)}` : ''})`],
    on('snowfc-fill') && ['<i class="sw-ramp" style="background:linear-gradient(90deg,#9ecbff,#3d7bff,#b04bff)"></i>', `Chance of ${wx.fcIn}"+ snow, ${wx.fc?.start ? `${fmtTime(wx.fc.start)} to ${fmtTime(wx.fc.end)}` : `day ${wx.fcDay}`}: 10%, 40%, 70% (NOAA WPC)`],
    on('snotel-pt') && ['<i class="sw-ramp" style="background:linear-gradient(90deg,#8796a8,#9ecbff,#3d7bff,#b04bff)"></i>', `SNOTEL stations: depth, and new snow in 3 days (0, 1", 6", 12"+)${wx.snotelDate ? `, readings of ${new Date(wx.snotelDate + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}` : ''}; tap one`],
    on('sun') && wx.sun && ['<i class="sw-ramp" style="background:linear-gradient(90deg,#0c1a3c,#5a6270,#ffd27a)"></i>', wx.sun.alt > 0 ? `Sun at ${fmtTime(wx.sun.at)}: ${Math.round(wx.sun.alt)}° up from the ${ASPECTS[sectorOf(wx.sun.az)]}; bright = facing it (ridges' shadows not drawn)` : `Sun down at ${fmtTime(wx.sun.at)}`],
    on('snowdepth') && ['<i class="sw-ramp" style="background:linear-gradient(90deg,#abc1bf,#63a9cb,#3c3fc2,#7d01bb,#b404b1,#8b4545)"></i>', 'Snow depth: 2", 10", 3 ft, 8 ft, 16 ft+ (NOAA NOHRSC model, daily, ~1 km)'],
    document.querySelector('.alta-marker') && map.getBounds().contains([POINT.lon, POINT.lat]) && ['<b class="am-mono">AL</b>', 'Alta: snow forecast, next 5 days (tap)'],
    on('track-line') && map.querySourceFeatures('track').length > 0 && ['<i class="sw-line" style="background:#ff5a5a"></i>', 'Your recorded track'],
    ['<i class="sw-tap">☝</i>', `${fine ? 'Click' : 'Tap'} anywhere: height, slope, aspect, zone`],
    fine && ['<i class="sw-tap">⟲</i>', 'Rotate: Shift + scroll, or right-drag · Tilt: Alt/⌥ + scroll · Mac Safari: twist'],
  ].filter(Boolean);
  el.innerHTML = rows.map(([sw, t]) => `<span>${sw}${t}</span>`).join('');
}
// A route mapped in OpenStreetMap: what it is, a link to the way itself, and "Measure" to load it into
// the route tools (distance, gain, steepest slope, profile, GPX)
async function osmRoutePopup(f, at) {
  keyFold();
  const p = f.properties, id = String(p.id).replace(/^w/, '');
  const full = (await fetch('data/osm_routes.geojson').then(r => r.json()).catch(() => null))?.features.find(x => x.properties.id === p.id);
  const kind = p.kind === 'up' ? 'Skin track (mapped as a ski tour)' : 'Backcountry descent (mapped)';
  const pop = new maplibregl.Popup({ maxWidth: '280px' }).setLngLat(at).setHTML(`<b>${esc(p.name || 'Unnamed route')}</b>
    <div>${kind} · ${(p.m / 1609.34).toFixed(1)} mi${p.difficulty ? ` · rated ${esc(p.difficulty)}` : ''}</div>
    <div class="muted small" style="margin-top:4px">Drawn by OpenStreetMap contributors, not checked by this app: conditions, closures and avalanche terrain along it are yours to judge. <a href="https://www.openstreetmap.org/way/${encodeURIComponent(id)}" target="_blank" rel="noopener">OpenStreetMap way ${esc(id)} ↗</a></div>
    ${full ? '<div class="id-acts"><button class="id-act" data-measure>Measure: gain, slope, profile</button></div>' : ''}`).addTo(map);
  keepInView(pop);
  pop.getElement().querySelector('[data-measure]')?.addEventListener('click', () => {
    pop.remove();
    draw.name = p.name || `OSM way ${id}`;
    setDraw(full.geometry.coordinates.map(c => [c[0], c[1]]));
  });
}
// Where each avalanche-path outline comes from, by the feature's src (Utah's have none: SGID)
const AVY_PATH_SRC = { sgid: 'Utah SGID, 1989 survey', caic: "CAIC's Colorado highway paths (highways only)" };
// Colorado: CAIC's highway avalanche paths, read straight from CAIC's own map service each session and
// drawn as published (its licence, CC BY-NC-ND 4.0, allows that with credit, not altered copies), only
// once the map is over Colorado with slide paths on. CAIC: highway corridors only, outlines estimated.
const CAIC_PATHS = 'https://services3.arcgis.com/8qvQwgoMDmNYx8L0/arcgis/rest/services/Colorado_Highway_Avalanche_Paths/FeatureServer/0/query?where=1%3D1&outFields=pathName,pathCode,pathAlias,MilePost,pathComments&outSR=4326&f=geojson';
const CAIC_ITEM = 'https://www.arcgis.com/home/item.html?id=dfb863f741db4a9eada18e0881cd2c8f';
let caicP = null;
function loadCaicPaths() {
  if (caicP || !state.avyPaths || !map.getSource('avy') || map.getLayoutProperty('avy-fill', 'visibility') === 'none') return;
  const b = map.getBounds();
  if (b.getEast() < -109.1 || b.getWest() > -102 || b.getNorth() < 36.9 || b.getSouth() > 41.1) return;
  caicP = fetch(CAIC_PATHS, { signal: AbortSignal.timeout(30000) }).then(r => r.json()).then(d => {
    if (!d.features?.length) throw new Error('no paths');
    const add = d.features.map(f => { const g = { ...f, properties: { ...f.properties, src: 'caic' } }; g.bbox = bboxOf(g.geometry); return g; });
    state.avyPaths = { ...state.avyPaths, features: [...state.avyPaths.features, ...add] };
    map.getSource('avy').setData(state.avyPaths);
  }).catch(() => { caicP = null; });   // tried again on the next move
}
// Rotating and tilting with a Mac trackpad: browsers don't hand a two-finger twist to web pages
// (Safari alone, as its own gesture events), so Shift + scroll rotates and Alt/Option + scroll tilts,
// in any browser; in Safari a twist rotates too. Plain scroll and pinch still zoom.
function bindTrackpad() {
  const host = map.getContainer().parentElement;
  host.addEventListener('wheel', e => {
    if (!e.shiftKey && !e.altKey) return;
    e.preventDefault(); e.stopPropagation();
    // Shift turns a vertical wheel into a horizontal one in some browsers: take whichever moved
    const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    const k = e.deltaMode === 1 ? 16 : 1;
    if (e.shiftKey) map.setBearing(map.getBearing() + d * k * 0.25);
    else map.setPitch(Math.max(0, Math.min(map.getMaxPitch(), map.getPitch() - d * k * 0.15)));
  }, { capture: true, passive: false });
  let b0 = null;
  host.addEventListener('gesturestart', e => { e.preventDefault(); b0 = map.getBearing(); }, { capture: true });
  // a pinch always twists a little: only a deliberate turn (over 6°) rotates
  host.addEventListener('gesturechange', e => { if (b0 == null) return; e.preventDefault(); if (Math.abs(e.rotation) > 6) map.setBearing(b0 - (e.rotation - Math.sign(e.rotation) * 6)); }, { capture: true });
  host.addEventListener('gestureend', () => { b0 = null; }, { capture: true });
}
function bindKey() {
  const btn = document.getElementById('key-btn'), list = document.getElementById('key-list');
  const set = open => { list.hidden = !open; btn.setAttribute('aria-expanded', open); btn.textContent = open ? 'Hide key' : "What's on the map"; store.set('keyOpen', open); };
  set(store.get('keyOpen', !matchMedia('(pointer: coarse)').matches));
  btn.onclick = () => set(list.hidden);
  keyFold = () => { if (!list.hidden) set(false); };
  // after each move and each source that finishes loading (a busy 3D map can go a long time without 'idle')
  let keyT = 0; const keyLater = () => { clearTimeout(keyT); keyT = setTimeout(renderKeyList, 350); };
  map.on('idle', renderKeyList); map.on('moveend', keyLater); map.on('sourcedata', e => { if (e.isSourceLoaded) keyLater(); });
}

/* ---------- search, and tap anywhere for what's there ---------- */
let pickMarker = null, sheetOpenAtTap = false, keyFold = () => {};
async function identify(lngLat, place) {
  const { lng, lat } = lngLat;
  keyFold();
  const title = `<b>${esc(place?.name || 'This spot')}</b>`;
  const pop = new maplibregl.Popup({ maxWidth: '300px', className: 'id-pop' }).setLngLat([lng, lat])
    .setHTML(`${title}<div class="muted">Reading the terrain…</div>`).addTo(map);
  const s = await sampleAt(lng, lat).catch(() => null);
  const z = zoneAt(lng, lat)?.properties;
  const ft = s ? Math.round(s.elev * FT) : place?.ft;
  const sp = { id: spotId(lat, lng), name: place?.name, k: place?.k, ft: place?.ft || ft, area: [place?.area, place?.st].filter(Boolean).join(', ') || undefined, lat: +lat.toFixed(3), lon: +lng.toFixed(3) };
  const chip = lvl => DANGER[lvl] ? `<i class="id-chip" style="${chipStyle(lvl)}">${lvl} ${DANGER[lvl].name}</i>` : '';
  const zoneLine = z ? `${esc(z.center)} · ${esc(z.name)}: ${z.off ? 'off season' : z.expired ? '<b>forecast expired</b>' : chip(z.level) || 'no rating'}` : 'Outside every US avalanche forecast zone';
  const zoneSrc = z ? `<a class="id-orig" href="${esc(avySource(z))}" target="_blank" rel="noopener">Read the original ${esc(z.center_id)} forecast ↗</a>${avyStatus(z) ? `<div class="id-stale">${esc(avyStatus(z))}</div>` : ''}` : '';
  // The modelled terrain class here (only where tools/terrain_wasatch.py has been run)
  const tr = runoutRegionAt(lng, lat) ? await terrainAt(lng, lat).catch(() => null) : null;
  const terrLine = tr ? `<div class="id-terr">Terrain class (modelled): <b>${['Non-avalanche', 'Simple', 'Challenging', 'Complex', 'Extreme'][tr.ates]}</b>${tr.runout === 3 ? ' · start zone' : tr.runout === 2 ? ' · in typical runout reach' : tr.runout === 1 ? ' · in big-event runout reach' : ''}. <a href="https://github.com/jbondar/ReallyOpenSnow#data-rule" target="_blank" rel="noopener">A computer model (AutoATES method), not a field-checked ATES map ↗</a></div>` : '';
  const draw = avyHtml => pop.setHTML(`${title}
    ${s ? `<div>${fmt(ft)} ft · <b>${fmt(s.slope)}°</b> slope · faces ${aspectLabel(s.aspect)}</div>` : ''}
    <div class="id-zone">${zoneLine}</div>${avyHtml || ''}${zoneSrc}${terrLine}
    <div class="id-src">Terrain: USGS 3DEP elevation (AWS Terrain Tiles), slope from its ~7 m grid${z?.level ? ` · rating: ${esc(z.center)} via avalanche.org, valid from ${esc(avyWhen(z.start))} to ${esc(avyWhen(z.end) || 'a time not given')}` : ''}</div>
    <div class="id-acts"><a class="id-act" href="${esc(spotHref(sp))}">Snow forecast</a><button class="id-act" data-save>${isSaved(sp.id) ? 'Saved ✓' : 'Save spot'}</button></div>`)
    .getElement().querySelector('[data-save]')?.addEventListener('click', ev => { saveSpot(sp); ev.currentTarget.textContent = 'Saved ✓'; });
  draw(); keepInView(pop);
  if (!z || z.off || z.expired || !s || typeof avyForecastFor !== 'function') return;
  // The zone's problems that include this slope's aspect (and its elevation band, where the center
  // gives the band's range in feet)
  const f = await avyForecastFor(z).catch(() => null);
  if (!f?.detail || !pop.isOpen() || (f.expires && Date.now() > avyTime(f.expires))) return;
  const asp = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'][sectorOf(s.aspect)];
  const band = ['upper', 'middle', 'lower'].find(k => f.bands[k]?.lo != null && ft >= f.bands[k].lo && ft <= f.bands[k].hi);
  const today = f.danger.find(d => d.day === 'current') || f.danger[0];
  const hits = f.problems.map(pr => ({ pr, at: ['upper', 'middle', 'lower'].filter(k => pr.location.includes(`${asp} ${k}`)) }))
    .filter(x => x.at.length && (!band || x.at.includes(band)));
  setTimeout(() => keepInView(pop), 0);
  const bandTxt = k => f.bands[k]?.name?.split(' · ')[0] || k;
  draw(`${band && today ? `<div>Its band (${esc(bandTxt(band))}): ${chip(today[band])}</div>` : ''}
    <div class="id-probs">${s.slope < 20 ? `<span class="muted">Under 20°: avalanches rarely start here, but check what's above.</span><br>` : ''}${hits.length
      ? `Problems the forecast's roses put on ${ASPECTS[sectorOf(s.aspect)]}-facing slopes${band ? ' at this height' : ''}: ${hits.map(({ pr, at }) => `<b>${esc(pr.name)}</b> (${esc(pr.likelihood || '')}${pr.size.length ? `, size ${pr.size.join('–')}` : ''}${band ? '' : `; ${at.map(bandTxt).map(esc).join(', ')}`})`).join(' · ')}`
      : f.problems.length ? `None of the forecast's ${f.problems.length} listed problem${f.problems.length > 1 ? 's are' : ' is'} on ${ASPECTS[sectorOf(s.aspect)]}-facing slopes${band ? ' at this height' : ''}. That doesn't make it safe: read the forecast.` : 'No avalanche problems listed today.'}<br><small class="muted">Matched by this app from ${esc(f.author ? `${f.author}'s` : 'the')} forecast issued ${esc(avyWhen(f.published))}.</small></div>`);
}
function bindSearch() {
  const btn = document.getElementById('find-btn'), bar = document.getElementById('bc-search');
  const box = bar.querySelector('[data-search]');
  btn.onclick = () => {
    const open = bar.hidden;
    bar.hidden = !open; btn.setAttribute('aria-expanded', open);
    if (open) box.querySelector('input')?.focus();
  };
  box.onPick = p => {
    bar.hidden = true; btn.setAttribute('aria-expanded', 'false');
    pickMarker?.remove();
    pickMarker = new maplibregl.Marker({ color: '#ffcf4a' }).setLngLat([p.lon, p.lat]).addTo(map);
    map.flyTo({ center: [p.lon, p.lat], zoom: Math.max(map.getZoom(), 13.5), duration: 1800 });
    map.once('moveend', () => identify({ lng: p.lon, lat: p.lat }, p));
  };
  // A tap that only closes the menu doesn't also drop a pin
  map.getCanvasContainer().addEventListener('pointerdown', () => { sheetOpenAtTap = document.getElementById('panel').dataset.state !== 'closed'; }, true);
}
function setBasemap(name) {
  store.set('basemap', name);
  document.querySelectorAll('[data-base]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.base === name)));
  for (const [k, ids] of Object.entries(BASE_LAYERS)) ids.forEach(id => map.getLayer(id) && map.setLayoutProperty(id, 'visibility', k === name ? 'visible' : 'none'));
  menuValues();
}
function setMode(mode) {
  state.mode = mode; store.set('mode', mode);
  document.querySelectorAll('[data-mode]').forEach(b => b.setAttribute('aria-checked', String(b.dataset.mode === mode)));
  if (map.getSource('analysis')) refreshAnalysis();
  else renderLegend();
  menuValues();
}
const popcount = m => { let n = 0; while (m) { n += m & 1; m >>>= 1; } return n; };

/* ---------- rose ---------- */
// 8 aspects × 3 elevation bands (UAC Salt Lake: below 8,000′, 8,000–9,500′, above 9,500′; outer ring
// lowest). Tap a petal, or slide a finger across several, to mark where today's problems are; the
// map then shades those slopes (Rose) and the tour card counts the miles in them.
function buildRose() {
  const svg = document.getElementById('rose');
  const radii = [[78, 108], [46, 78], [14, 46]];   // band 0 (low) outer … band 2 (upper) inner
  const toXY = (r, deg) => [r * Math.sin(deg * Math.PI / 180), -r * Math.cos(deg * Math.PI / 180)];
  let html = '';
  for (let band = 0; band < 3; band++) {
    const [r0, r1] = radii[band];
    for (let s = 0; s < 8; s++) {
      const a0 = s * 45 - 22.5 + 1.2, a1 = s * 45 + 22.5 - 1.2;
      const [x0, y0] = toXY(r1, a0), [x1, y1] = toXY(r1, a1), [x2, y2] = toXY(r0 + 1.5, a1), [x3, y3] = toXY(r0 + 1.5, a0);
      html += `<path data-bit="${band * 8 + s}" d="M${x0.toFixed(1)},${y0.toFixed(1)} A${r1},${r1} 0 0 1 ${x1.toFixed(1)},${y1.toFixed(1)} L${x2.toFixed(1)},${y2.toFixed(1)} A${r0 + 1.5},${r0 + 1.5} 0 0 0 ${x3.toFixed(1)},${y3.toFixed(1)} Z"><title>${ASPECTS[s]} · ${['<8,000′', '8–9,500′', '>9,500′'][band]}</title></path>`;
    }
  }
  ASPECTS.forEach((a, s) => { const [x, y] = toXY(117, s * 45); html += `<text x="${x.toFixed(1)}" y="${(y + 4).toFixed(1)}"${s === 0 ? ' class="n"' : ''}>${a}</text>`; });
  [['9.5k', 46], ['8k', 78]].forEach(([t, r]) => { const [x, y] = toXY(r, 22.5); html += `<text class="ring" x="${x.toFixed(1)}" y="${(y + 3).toFixed(1)}">${t}</text>`; });
  svg.innerHTML = html;
  // tap toggles; a drag paints every petal it crosses the same way as the first one
  let paint = null;
  const bitAt = e => { const el = document.elementFromPoint(e.clientX, e.clientY); return el?.closest?.('#rose path')?.dataset.bit; };
  const set = bit => { if (bit == null) return; const m = 1 << +bit, on = !!(state.mask & m); if (on !== paint) { state.mask = paint ? state.mask | m : state.mask & ~m; paintRose(); } };
  svg.addEventListener('pointerdown', e => {
    const bit = bitAt(e); if (bit == null) return;
    e.preventDefault();
    try { svg.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    paint = !(state.mask & (1 << +bit)); set(bit);
  });
  svg.addEventListener('pointermove', e => { if (paint != null) set(bitAt(e)); });
  const end = () => { if (paint == null) return; paint = null; state.mask >>>= 0; roseChanged(); };
  svg.addEventListener('pointerup', end);
  svg.addEventListener('pointercancel', end);
  paintRose();
}
function paintRose() {
  document.querySelectorAll('#rose path').forEach(p => p.classList.toggle('on', !!((state.mask >>> +p.dataset.bit) & 1)));
  const n = popcount(state.mask);
  document.getElementById('rose-count').textContent = n ? `${n}/24` : '';
  menuValues();
  renderLegend();
}
function roseChanged() {
  store.set('mask', state.mask);
  paintRose();
  setMode(state.mask ? 'match' : state.mode === 'match' ? 'slope' : state.mode);
  updateRoute();
}

/* ---------- the picked tour's line (drawn yellow) ---------- */
function routeGeoJSON() {
  return { type: 'FeatureCollection', features: state.route.length > 1 ? [{ type: 'Feature', geometry: { type: 'LineString', coordinates: state.route }, properties: {} }] : [] };
}

// Avalanche terrain at a point from the zoom-13 terrain tile: { runout, ates }, or null outside the model
async function terrainAt(lng, lat) {
  const t = lngLatToTile(lng, lat, RUNOUT_MAX_Z);
  const tile = await terrainTileRaw(RUNOUT_MAX_Z, t.x, t.y);
  if (!tile) return null;
  const v = tile[t.r * 256 + t.q];
  return { runout: v >> 3, ates: v & 7 };
}
// Name of an NHD stream within `m` metres of the point ('' for an unnamed one), or null
function nearStream(p, m = 25) {
  if (!state.streams) return null;
  const kx = Math.cos(p[1] * Math.PI / 180) * 111320, ky = 110540, pad = m / ky * 1.5;
  for (const s of state.streams) {
    const b = s.bbox;
    if (p[0] < b[0] - pad * 1.4 || p[0] > b[2] + pad * 1.4 || p[1] < b[1] - pad || p[1] > b[3] + pad) continue;
    for (let i = 1; i < s.line.length; i++) {
      const ax = (s.line[i - 1][0] - p[0]) * kx, ay = (s.line[i - 1][1] - p[1]) * ky;
      const bx = (s.line[i][0] - p[0]) * kx, by = (s.line[i][1] - p[1]) * ky;
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
      const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
      if (Math.hypot(ax + t * dx, ay + t * dy) <= m) return s.name || '';
    }
  }
  return null;
}
const mi = m => fmt(m / 1609.344, 2);
const hm = h => { const t = Math.round(h * 60); return t < 60 ? `${t} min` : `${Math.floor(t / 60)} h${t % 60 ? ' ' + (t % 60) + ' min' : ''}`; };

let routeSeq = 0;
async function updateRoute() {
  store.set('route', state.route);
  store.set('routeName', state.routeName);
  if (map.getSource('route')) map.getSource('route').setData(routeGeoJSON());
  const seq = ++routeSeq;
  const profEl = document.getElementById('profile'), checksEl = document.getElementById('route-checks');
  if (state.route.length < 2) { profEl.innerHTML = ''; checksEl.innerHTML = ''; return; }

  const pts = densify(state.route, 15);
  const [samples, terr] = await Promise.all([Promise.all(pts.map(p => sampleAt(p[0], p[1]))), Promise.all(pts.map(p => terrainAt(p[0], p[1])))]);
  if (seq !== routeSeq) return;

  const bins = [0, 0, 0, 0, 0];               // <25, 25–30, 30–35, 35–40, 40+
  const atesD = [0, 0, 0, 0, 0], bandD = [0, 0, 0];
  let dist = 0, gain = 0, maxSlope = 0, maxSlopeAt = 0;
  let near30 = 0, covered = 0, overhead = 0, trap = 0, southSteep = 0, roseHit = 0;
  const trapNames = new Set();
  const prof = [];
  for (let i = 0; i < pts.length; i++) {
    const s = samples[i], tr = terr[i];
    const d = i ? haversine(pts[i - 1], pts[i]) : 0;
    dist += d;
    if (!s) continue;
    if (i && samples[i - 1]) { const dz = s.elev - samples[i - 1].elev; if (dz > 0) gain += dz; }
    if (s.slope > maxSlope) { maxSlope = s.slope; maxSlopeAt = dist; }
    bins[s.slope < 25 ? 0 : s.slope < 30 ? 1 : s.slope < 35 ? 2 : s.slope < 40 ? 3 : 4] += d;
    if (s.slope >= 27 && s.slope < 30) near30 += d;
    bandD[bandOf(s.elev)] += d;
    if (s.slope >= 28 && !isNaN(s.aspect) && [3, 4, 5].includes(sectorOf(s.aspect))) southSteep += d;
    if (state.mask && s.slope >= state.minSlope && !isNaN(s.aspect) && (state.mask >>> (bandOf(s.elev) * 8 + sectorOf(s.aspect))) & 1) roseHit += d;
    if (tr) {
      covered += d; atesD[tr.ates] += d;
      // under slopes that can slide: inside the typical reach, not a start zone itself, and not
      // protected by forest (AutoATES still rates it challenging or worse)
      if (tr.runout === 2 && tr.ates >= 2) {
        overhead += d;
        const st = nearStream(pts[i]);
        if (st != null) { trap += d; if (st) trapNames.add(st); }
      }
    }
    prof.push([dist, s.elev, s.slope]);
  }

  const crossed = new Map();
  if (state.avyPaths) {
    for (const f of state.avyPaths.features) {
      for (const p of pts) {
        if (inBbox(p, f.bbox) && inPolygon(p, f.geometry)) {
          const n = f.properties.name || f.properties.pathName || 'Unnamed path';
          crossed.set(n, (crossed.get(n) || 0) + 1);
          break;
        }
      }
    }
  }
  const nCrossed = [...crossed.values()].reduce((a, b) => a + b, 0);
  const names = [...crossed.entries()].map(([n, c]) => c > 1 ? `${n} ×${c}` : n);
  const hours = gain * FT / (store.get('pace', 1000) || 1000);
  renderProfile(prof);

  // Hazard rows, numbers only. Where each comes from:
  //  terrain class and overhead: AutoATES v2.0 method on 10 m 3DEP (tools/terrain_wasatch.py), typical
  //  (24° alpha) runout reach outside dense trees; slide paths: Utah SGID Avalanche Paths (1989);
  //  terrain trap: USGS NHD streams within 25 m under overhead hazard; slope: 3DEP z14, every 15 m;
  //  SE–SW 28°+: the slopes that warm first; bands: UAC Salt Lake elevation bands; today: Alta blend.
  const rows = [];
  const row = (level, label, value, extra = '') => rows.push(`<div class="hz ${level}"><span>${label}</span><b>${value}</b>${extra}</div>`);
  const binColors = [[110, 120, 130], ...SLOPE_CLASSES.slice(1, 4).map(c => c[2]), [90, 0, 160]];
  if (covered > dist * 0.5) {
    const worst = atesD.reduce((w, v, k) => v > 15 ? k : w, 0);
    const bar = atesD.map((v, k) => v > 0 && ATES_COLORS[k] ? `<i style="width:${100 * v / covered}%;background:rgb(${ATES_COLORS[k].join(',')})"></i>` : '').join('');
    row(worst >= 3 ? 'bad' : worst === 2 ? 'warn' : 'ok', 'Terrain class', ATES_NAMES[worst], `<div class="ates-bar">${bar}</div>`);
    row(overhead > 400 ? 'bad' : overhead > 15 ? 'warn' : 'ok', 'Overhead hazard', overhead > 15 ? `${mi(overhead)} mi · ${hm(hours * overhead / dist)}` : '0');
    if (trap > 15) row('bad', 'Terrain trap', `${mi(trap)} mi`, trapNames.size ? `<small>${esc([...trapNames].join(', '))}</small>` : '');
  }
  row(nCrossed ? 'warn' : 'ok', 'Slide paths crossed', String(nCrossed), names.length ? `<small>${esc(names.join(', '))}</small>` : '');
  row(maxSlope >= 30 ? 'warn' : 'ok', 'Steepest', `${fmt(maxSlope)}° at ${mi(maxSlopeAt)} mi`,
    `<div class="slope-bins">${bins.map((v, k) => v > 0 ? `<i style="width:${100 * v / dist}%;background:rgb(${binColors[k].join(',')})"></i>` : '').join('')}</div>`);
  row(bins[2] + bins[3] + bins[4] > 15 ? 'warn' : 'ok', '30°+', `${mi(bins[2] + bins[3] + bins[4])} mi`);
  if (near30 > 30) row('warn', '27–30°', `${mi(near30)} mi`);
  row(southSteep > 30 ? 'warn' : 'ok', 'SE–SW 28°+', `${mi(southSteep)} mi`);
  if (state.mask) row(roseHit > 15 ? 'bad' : 'ok', 'On your rose', `${mi(roseHit)} mi`);
  row('info', '<8k · 8–9.5k · >9.5k', `${mi(bandD[0])} · ${mi(bandD[1])} · ${mi(bandD[2])} mi`);
  const today = await (globalThis.altaToday?.() ?? null);
  if (seq !== routeSeq) return;
  if (today) row(today.highF > 32 ? 'warn' : 'info', 'Alta today', `${Math.round(today.highF)}°${today.fz ? ` · FzL ${fmt(Math.round(today.fz / 100) * 100)}′` : ''}${today.snow >= 0.5 ? ` · ${Math.round(today.snow)}"` : ''}`);
  checksEl.innerHTML = rows.join('');
}

function renderProfile(prof) {
  const el = document.getElementById('profile');
  if (prof.length < 2) { el.innerHTML = ''; return; }
  const W = 300, H = 110, pad = { l: 34, r: 4, t: 6, b: 16 };
  const maxD = prof[prof.length - 1][0];
  const es = prof.map(p => p[1] * FT), lo = Math.min(...es), hi = Math.max(...es), span = Math.max(hi - lo, 50);
  const X = d => pad.l + (d / maxD) * (W - pad.l - pad.r);
  const Y = e => pad.t + (1 - (e - lo) / span) * (H - pad.t - pad.b);
  let bars = '';
  for (let i = 1; i < prof.length; i++) {
    const c = slopeColor(prof[i][2]);
    if (c) bars += `<rect x="${X(prof[i - 1][0])}" y="${pad.t}" width="${Math.max(0.6, X(prof[i][0]) - X(prof[i - 1][0]))}" height="${H - pad.t - pad.b}" fill="rgb(${c.join(',')})" opacity="0.35"/>`;
  }
  const line = prof.map(p => `${X(p[0]).toFixed(1)},${Y(p[1] * FT).toFixed(1)}`).join(' ');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="Elevation profile">
    ${bars}
    <polyline points="${line}" fill="none" stroke="#ffcf4a" stroke-width="1.6" vector-effect="non-scaling-stroke"/>
    <text x="2" y="${pad.t + 8}">${fmt(lo + span)}′</text><text x="2" y="${H - pad.b}">${fmt(lo)}′</text>
    <text x="${W - pad.r}" y="${H - 3}" text-anchor="end">${fmt(maxD / 1609.344, 2)} mi</text>
  </svg>`;
}

/* ---------- UAC route ratings (the chip on a tour) ---------- */
let uac = null;
async function loadUacRoutes() {
  uac = await fetch('data/uac_routes.json').then(r => r.json());
  renderTours();
  renderCard();
}

/* ---------- Tours (data/tours.geojson, built by tools/terrain_wasatch.py from tools/tours.json) ---------- */
const AREA_ORDER = ['LCC', 'LCC → BCC', 'LCC (Alta)', 'BCC', 'BCC → Summit Co.', 'Mill Creek'];
const AREA_NAME = { 'LCC': 'Little Cottonwood', 'LCC → BCC': 'From Alta into Big Cottonwood', 'LCC (Alta)': 'Inside Alta Ski Area', 'BCC': 'Big Cottonwood', 'BCC → Summit Co.': 'Big Cottonwood to the Park City ridge', 'Mill Creek': 'Mill Creek' };
const SRC_SHORT = { wbs: 'WBSkiing', 'wbs-db': 'WBSkiing list', pp: 'Powder Project', uaco: 'UAC', 'uac-route': 'UAC route', 'uac-list': 'UAC list', onx: 'onX', reddit: 'Reddit', whitecloud: 'White Cloud', 'alta-uphill': 'Alta', 'alta-policy': 'Alta policy', 'slco-millcreek': 'SL County', 'trailsutah-millcreek': 'Trails Utah', sgid: 'SGID', osm: 'OSM' };
const tourById = id => state.tours?.features.find(x => x.properties.id === id);
state.tourId = store.get('tourId', null);

async function loadTours() {
  const list = document.getElementById('tour-list');
  try {
    state.tours = await fetch('data/tours.geojson').then(r => r.json());
  } catch (e) {
    list.innerHTML = `<li class="muted">Tours didn't load (${esc(e.message)}).</li>`;
    return;
  }
  // the map only needs the line and its name; the guide reads the rest from state.tours
  map.getSource('tours')?.setData({ type: 'FeatureCollection', features: state.tours.features.map(f => ({ type: 'Feature', geometry: f.geometry, properties: { id: f.properties.id, name: f.properties.name } })) });
  map.getSource('tour-ends')?.setData({ type: 'FeatureCollection', features: state.tours.features.map(f => ({ type: 'Feature', geometry: { type: 'Point', coordinates: f.geometry.coordinates.at(-1) }, properties: { id: f.properties.id, name: f.properties.name } })) });
  styleTours(state.tourId);
  if (state.tourId && !tourById(state.tourId)) state.tourId = null;
  renderTours();
  renderCard();
  resumeRecording();
}
function uacChip(p) {
  const u = p.uac && uac?.routes.find(r => r.name === p.uac);
  if (!u) return '';
  const part = p.uac_match === 'approach';
  return `<span class="uac-chip ${u.rating}${part ? ' part' : ''}" title="UAC route rating: ${esc(u.name)}${part ? ' (approach only)' : ''}">UAC</span>`;
}
// Tours › the canyons, each with its count › that canyon's tours
function renderTours() {
  if (!state.tours) return;
  const pace = store.get('pace', 1000);
  const list = document.getElementById('tour-list');
  const byArea = {};
  state.tours.features.forEach(f => (byArea[f.properties.area] ||= []).push(f));
  const areas = AREA_ORDER.filter(a => byArea[a]).concat(Object.keys(byArea).filter(a => !AREA_ORDER.includes(a)));
  const pickedArea = tourById(state.tourId)?.properties.area;
  document.getElementById('area-list').innerHTML = areas.map(a => `<button class="mrow" data-area="${esc(a)}"><span>${esc(AREA_NAME[a] || a)}</span>${a === pickedArea ? '<i class="dot" aria-label="Your tour"></i>' : ''}<em>${byArea[a].length}</em></button>`).join('');
  document.querySelectorAll('#area-list [data-area]').forEach(b => b.onclick = () => { state.area = b.dataset.area; goPage('area'); });
  if (!byArea[state.area]) state.area = pickedArea || areas[0];
  list.innerHTML = [state.area].map(area => (byArea[area] || []).map(f => {
    const p = f.properties, a = p.approx;
    const tot = a.ates_mi.reduce((x, y) => x + y, 0) || 1;
    const bar = a.ates_mi.map((v, k) => v > 0 && ATES_COLORS[k] ? `<i style="width:${100 * v / tot}%;background:rgb(${ATES_COLORS[k].join(',')})"></i>` : '').join('');
    const n = trips().filter(t => t.tourId === p.id).length;
    return `<li class="tour${state.tourId === p.id ? ' selected' : ''}" tabindex="0" role="button" data-id="${p.id}">
      <div class="tour-top"><b>${esc(p.name)}</b>${uacChip(p)}</div>
      <div class="tour-stats"><span><b>${fmt(a.distance_mi, 1)}</b> mi</span><span><b>${fmt(a.gain_ft)}</b> ft</span><span><b>${hm(a.gain_ft / pace)}</b></span>${n ? `<span class="done">${ICON.history}${n}</span>` : ''}</div>
      <div class="ates-bar">${bar}</div>
    </li>`;
  }).join('')).join('');
  list.querySelectorAll('.tour').forEach(li => {
    li.onclick = () => selectTour(li.dataset.id);
    li.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectTour(li.dataset.id); } };
  });
}
function markTour(id) {
  styleTours(id);
  document.querySelectorAll('.tour').forEach(li => li.classList.toggle('selected', !!id && li.dataset.id === id));
}
function selectTour(id) {
  const f = tourById(id);
  if (!f) return;
  state.route = f.geometry.coordinates.map(c => [c[0], c[1]]);
  state.routeName = f.properties.name;
  state.tourId = id;
  state.area = f.properties.area;
  markTour(id);
  updateRoute();
  shownTrip = null; baseTrack();
  pane = null;
  renderCard();
  closeMenu();
  const b = state.route.concat((f.properties.runs || []).map(r => [r.lon, r.lat]))
    .reduce((b, c) => [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])], [180, 90, -180, -90]);
  const wide = matchMedia('(min-width: 900px)').matches;
  map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: wide ? { top: 90, bottom: 110, left: 80, right: 90 } : { top: 110, bottom: 110, left: 30, right: 74 }, pitch: map.getPitch(), duration: 900 });
}
// The × on the picked-tour card: back to every line at full strength
function clearTour() {
  if (rec) return;
  state.tourId = null; state.route = []; state.routeName = '';
  markTour(null);
  updateRoute();
  shownTrip = null; baseTrack();
  pane = null;
  renderCard();
  renderTours();
}

/* the selected tour's start and turn-offs, nearby landmarks, runs and avalanche-death locations, on the map
   (the objective already has the tour's pin) */
function showTourMarks(p) {
  const src = map.getSource('tour-marks');
  if (!src) return;
  const place = (name, q) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [q.lon, q.lat] }, properties: { kind: 'place', name } });
  const feats = p ? [
    ...Object.entries(p.points || {}).filter(([name]) => name !== p.to).map(([name, q]) => place(name, q)),
    ...(p.landmarks || []).map(q => place(q.name, q)),
    ...(p.runs || []).map(r => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [r.lon, r.lat] }, properties: { kind: 'run', name: r.name } })),
    ...(p.deaths_near || []).map(d => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [d.lon, d.lat] }, properties: { kind: 'death', name: d.name } })),
  ] : [];
  src.setData({ type: 'FeatureCollection', features: feats });
}

function srcLinks(keys, p) {
  const all = state.tours?.sources || {};
  return (keys || []).map(k => {
    let url = all[k]?.url, title = all[k]?.title || k;
    if (k === 'uac-route') { const u = uac?.routes.find(r => r.name === p.uac); url = u?.url; title = `UAC route rating: ${p.uac}`; }
    const label = SRC_SHORT[k] || SRC_SHORT[k.split(':')[0]] || k;
    return url ? `<a class="src" href="${esc(url)}" target="_blank" rel="noopener" title="${esc(title)}">${esc(label)}</a>` : `<span class="src" title="${esc(title)}">${esc(label)}</span>`;
  }).join('');
}

/* Save a tour's map for offline use: fetch every basemap, elevation and terrain-class tile around its
   line and runs. The service worker keeps them (sw.js), so the map draws with no signal. */
const tileXY = (lon, lat, z) => {
  const n = 2 ** z, r = lat * Math.PI / 180;
  return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)];
};
function offlineTiles(p, f) {
  const pts = f.geometry.coordinates.concat((p.runs || []).map(r => [r.lon, r.lat]));
  const b = pts.reduce((b, c) => [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])], [180, 90, -180, -90]);
  const pad = [0.008, 0.006];                                  // about 650 m around everything
  const W = b[0] - pad[0], S = b[1] - pad[1], E = b[2] + pad[0], N = b[3] + pad[1];
  const urls = [];
  const add = (tpl, z0, z1) => {
    for (let z = z0; z <= z1; z++) {
      const [x0, y0] = tileXY(W, N, z), [x1, y1] = tileXY(E, S, z);
      for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) urls.push(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y));
    }
  };
  if (basemap() === 'topo') add(BASEMAP, 11, 16);
  else { add(IMAGERY, 12, 16); add(PHOTO, PHOTO_MIN_Z, PHOTO_MIN_Z); }   // the deeper photo zooms load as you look
  add(DEM_URL, 10, DEM_MAX_Z);
  add(location.href.replace(/[?#].*$/, '').replace(/[^/]*$/, '') + RUNOUT_URL, RUNOUT_MIN_Z, RUNOUT_MAX_Z);   // same URL the tile worker asks for
  return urls;
}
async function saveOffline(btn, p, f) {
  const label = btn.querySelector('span');
  if (!navigator.serviceWorker?.controller) { label.textContent = 'Reload once, then save'; return; }
  navigator.storage?.persist?.().catch(() => {});   // ask the browser not to clear saved maps when space runs low
  const urls = offlineTiles(p, f);
  let done = 0, bad = 0, i = 0;
  btn.disabled = true;
  const worker = async () => {
    while (i < urls.length) {
      const u = urls[i++];
      try { const r = await fetch(u); if (!r.ok) bad++; } catch { bad++; }
      done++;
      if (done % 10 === 0 || done === urls.length) label.textContent = `Saving map ${Math.round(100 * done / urls.length)}%`;
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  const saved = store.get('offline', {});
  saved[p.id] = { at: new Date().toISOString(), tiles: urls.length - bad, missing: bad };
  store.set('offline', saved);
  btn.disabled = false;
  renderCard();
}

/* ---------- the tour card (Tour tab): the four numbers, then Start tour, Past tours, Learn more ---------- */
let pane = null;   // 'rec' | 'past' | 'learn' | null
const PACES = [700, 1000, 1300, 1600];
function bindTourCard() {
  document.querySelectorAll('.tc-act').forEach(b => b.onclick = () => {
    const act = b.dataset.act, f = state.tourId && tourById(state.tourId);
    if (!f) return;
    if (act === 'start') {
      if (rec && rec.tourId !== f.properties.id) { selectTour(rec.tourId); return; }
      if (rec) { pane = 'rec'; } else { startRecording(f.properties); pane = 'rec'; }
    } else pane = pane === act ? null : act;
    if (act !== 'past') { shownTrip = null; baseTrack(); }
    renderCard();
  });
  document.getElementById('tour-gpx').onclick = () => { if (state.route.length > 1) exportGpx(state.route, state.routeName || 'Tour'); };
  document.getElementById('save-offline').onclick = e => { const f = tourById(state.tourId); if (f) saveOffline(e.currentTarget, f.properties, f); };
}
function renderCard() {
  const f = state.tourId && tourById(state.tourId);
  store.set('tourId', f ? state.tourId : null);
  showTourMarks(f?.properties);
  document.getElementById('tc-empty').hidden = !!f;
  document.getElementById('tc').hidden = !f;
  renderMini(f);
  menuValues();
  if (!f) { if (menuStack.at(-1) === 'plan') goBack(); return; }
  const p = f.properties, a = p.approx, pace = store.get('pace', 1000);
  document.getElementById('tc-name').textContent = p.name;
  document.getElementById('tc-chip').innerHTML = uacChip(p);
  // the four numbers: the tour line's own (tools/terrain_wasatch.py, 10 m 3DEP); time = gain ÷ pace
  document.getElementById('route-stats').innerHTML = `
    <div class="stat"><b>${fmt(a.distance_mi, 1)}<small> mi</small></b><span>Distance</span></div>
    <div class="stat"><b>${fmt(a.gain_ft)}<small> ft</small></b><span>Gain</span></div>
    <div class="stat"><b>${hm(a.gain_ft / pace)}</b><select id="pace" aria-label="Climbing pace">${PACES.map(v => `<option value="${v}"${v === pace ? ' selected' : ''}>${fmt(v)} ft/hr</option>`).join('')}</select></div>
    <div class="stat"><b>${fmt(a.high_ft)}<small> ft</small></b><span>High point</span></div>`;
  document.getElementById('pace').onchange = e => { store.set('pace', +e.target.value); renderCard(); renderTours(); updateRoute(); };

  const mine = rec && rec.tourId === p.id, n = trips().filter(t => t.tourId === p.id).length;
  const start = document.querySelector('.tc-act[data-act="start"]');
  start.classList.toggle('live', !!rec);
  start.innerHTML = rec ? `${ICON.stop}<span>${mine ? fmtClock(Date.now() - rec.start) : 'Recording'}</span>` : `${ICON.play}<span>Start tour</span>`;
  document.querySelector('.tc-act[data-act="past"] span').innerHTML = `Past tours${n ? ` <em>${n}</em>` : ''}`;
  if (pane === 'rec' && !mine) pane = null;
  document.querySelectorAll('.tc-act').forEach(b => b.setAttribute('aria-pressed', String(pane === b.dataset.act || (b.dataset.act === 'start' && pane === 'rec'))));
  document.getElementById('tc-rec').hidden = pane !== 'rec';
  document.getElementById('tc-past').hidden = pane !== 'past';
  document.getElementById('tc-learn').hidden = pane !== 'learn';
  if (pane === 'rec') renderRec();
  if (pane === 'past') renderPast(p);
  if (pane === 'learn') renderLearn(p);

  const o = store.get('offline', {})[p.id];
  const btn = document.getElementById('save-offline');
  if (!btn.disabled) btn.querySelector('span').textContent = o ? `Map saved ${new Date(o.at).toLocaleDateString([], { month: 'short', day: 'numeric' })}` : "Save this tour's map";
  btn.classList.toggle('saved', !!o);
  renderStatus(p);
}

// The picked tour on the map's bottom edge: name, distance, gain, time; tap for the whole tour card
function renderMini(f) {
  const box = document.getElementById('tour-mini');
  box.hidden = !f;
  if (!f) return;
  const p = f.properties, a = p.approx, pace = store.get('pace', 1000), mine = rec && rec.tourId === p.id;
  document.getElementById('tm-open').innerHTML = `<b>${mine ? '<i class="rec-dot" aria-label="Recording"></i>' : ''}<span>${esc(p.name)}</span>${uacChip(p)}</b>`
    + `<small><strong>${fmt(a.distance_mi, 1)}</strong> mi · <strong>${fmt(a.gain_ft)}</strong> ft · <strong>${hm(a.gain_ft / pace)}</strong></small>`;
  document.getElementById('tm-clear').hidden = !!rec;
}

// Access status for tours that need it, as one short line
async function renderStatus(p) {
  const box = document.getElementById('tc-status');
  box.innerHTML = '';
  if (p.status === 'millcreek-road') {
    box.innerHTML = `<div class="tc-pill warn">Mill Creek road ${srcLinks(['slco-millcreek', 'trailsutah-millcreek'], p)}</div>`;
    return;
  }
  if (p.status !== 'alta-uphill' && p.status !== 'alta-summer-road') return;
  // Summer Road tours (Catherine Pass, Grizzly Gulch) go by Alta's Summer Road line, which can be
  // open while the rest of the ski area is closed to uphill travel. Status read off alta.com/uphill-travel.
  const road = p.status === 'alta-summer-road';
  try {
    const u = await fetch('/api/uphill').then(r => r.json());
    if (state.tourId !== p.id) return;
    const open = road ? (u.summerRoad ? /is (?:currently )?open/i.test(u.summerRoad) : null) : u.status === 'open' ? true : u.status === 'closed' ? false : null;
    box.innerHTML = `<a class="tc-pill ${open == null ? 'info' : open ? 'ok' : 'bad'}" href="${esc(u.url || 'https://www.alta.com/uphill-travel')}" target="_blank" rel="noopener">${road ? 'Summer Road' : 'Alta uphill'} ${open == null ? '?' : open ? 'open' : 'closed'} ${ICON.external}</a>`;
  } catch {
    box.innerHTML = `<a class="tc-pill info" href="https://www.alta.com/uphill-travel" target="_blank" rel="noopener">${road ? 'Summer Road' : 'Alta uphill'} ? ${ICON.external}</a>`;
  }
}

// Learn more: the profile and hazard rows (updateRoute), then what's known about the tour, all folded
function renderLearn(p) {
  const el = document.getElementById('tour-guide');
  const items = list => (list || []).map(n => `<li>${esc(n.t)} ${srcLinks(n.src, p)}</li>`).join('');
  const runs = (p.runs || []).map((r, i) => {
    const pub = [r.difficulty, r.slope ? `${r.slope}°` : null, r.aspect, r.ski_vert_ft ? `${fmt(r.ski_vert_ft)} ft` : null].filter(Boolean).join(' · ');
    return `<li><button class="linkish run-go" data-i="${i}">${esc(r.name)}</button> ${srcLinks([r.src], p)}
      <div class="run-line">${pub ? `<span>${esc(pub)}</span>` : ''}<span class="muted">${r.map.slope_med}° (max ${r.map.slope_max}°) · ${r.map.aspect} · ${fmt(r.map.elev_ft)} ft</span></div></li>`;
  }).join('');
  const slides = (p.slides || []).slice().sort((x, y) => y.date.localeCompare(x.date)).map(s => `<tr><td>${esc(s.date)}</td><td>${esc(s.place)}</td><td>${esc(s.trigger)}</td><td>${esc([s.aspect, s.elev_ft ? fmt(s.elev_ft) + "'" : null].filter(Boolean).join(' ') || '–')}</td><td>${srcLinks([s.src], p)}</td></tr>`).join('');
  const byName = {};
  (p.deaths_near || []).forEach(d => { const g = (byName[d.name] ||= { n: 0, m: d.m }); g.n++; g.m = Math.min(g.m, d.m); });
  const deaths = Object.entries(byName).map(([n, g]) => `<li>† ${esc(n)}${g.n > 1 ? ` ×${g.n}` : ''} · ${g.m} m ${srcLinks(['wbs-db'], p)}</li>`).join('');
  const used = [...new Set([...(p.notes || []), ...(p.warn || [])].flatMap(n => n.src).concat((p.runs || []).map(r => r.src), (p.slides || []).map(s => s.src), (p.published || []).map(x => x.src), p.start ? [p.start.src] : []))];
  el.innerHTML = `
    ${p.warn?.length || deaths ? `<details><summary>Watch out</summary><ul class="guide-list warn">${items(p.warn)}${deaths}</ul></details>` : ''}
    ${runs ? `<details><summary>Runs <span class="muted">${p.runs.length}</span></summary><ul class="guide-list runs">${runs}</ul></details>` : ''}
    ${slides ? `<details><summary>UAC slides <span class="muted">${p.slides.length}</span></summary><table class="mini slides"><tr><th>Date</th><th>Where</th><th>Trigger</th><th>Aspect</th><th></th></tr>${slides}</table></details>` : ''}
    <details><summary>Sources <span class="muted">${used.length}</span></summary><ul class="guide-list">${used.map(k => {
      const s = state.tours.sources[k] || (k === 'uac-route' ? { title: `UAC route rating: ${p.uac}`, url: uac?.routes.find(r => r.name === p.uac)?.url } : { title: k });
      return `<li>${s.url ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.title)}</a>` : esc(s.title)}</li>`;
    }).join('')}</ul></details>`;
  el.querySelectorAll('.run-go').forEach(b => {
    b.onclick = () => { const r = p.runs[+b.dataset.i]; map.flyTo({ center: [r.lon, r.lat], zoom: Math.max(map.getZoom(), 14.5), duration: 900 }); };
  });
}

/* ---------- Start tour: record the GPS track while the app is open, saved on this phone ---------- */
// GPS fixes come from the browser (watchPosition) while the page is on screen; the screen is kept on
// (Wake Lock) while recording. Climb is summed from the 3DEP elevation under each fix (sampleAt), with
// a 5 m dead band so jitter doesn't add up. A fix is kept every 8 m or more, if accurate to 50 m.
let rec = store.get('rec', null), recWatch = null, recTick = null, wakeLock = null, recErr = '';
const trips = () => store.get('trips', []);
const fmtClock = ms => { const t = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(t / 3600)}:${String(Math.floor(t / 60) % 60).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`; };
function startRecording(p) {
  rec = { tourId: p.id, name: p.name, start: Date.now(), dist: 0, gain: 0, hi: null, ref: null, pts: [] };
  store.set('rec', rec);
  watchRecording();
}
function resumeRecording() {
  if (!rec || recWatch != null) return;
  if (state.tourId !== rec.tourId) selectTour(rec.tourId);
  pane = 'rec';
  watchRecording();
  renderCard();
}
function watchRecording() {
  recErr = '';
  if (!navigator.geolocation) { recErr = 'No GPS'; return; }
  recWatch = navigator.geolocation.watchPosition(onFix, e => { recErr = e.code === 1 ? 'Location blocked' : 'No GPS fix'; renderRec(); }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 60000 });
  clearInterval(recTick);
  recTick = setInterval(() => { if (rec) { renderRec(); const s = document.querySelector('.tc-act.live span'); if (s && rec.tourId === state.tourId) s.textContent = fmtClock(Date.now() - rec.start); } }, 1000);
  keepAwake();
  showTrack(rec.pts, true);
}
async function keepAwake() { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { wakeLock = null; } }
document.addEventListener('visibilitychange', () => { if (rec && document.visibilityState === 'visible') keepAwake(); });
async function onFix(pos) {
  if (!rec) return;
  const { longitude: lng, latitude: lat, accuracy } = pos.coords;
  recErr = '';
  if (accuracy > 50) return;
  const last = rec.pts.at(-1), d = last ? haversine(last, [lng, lat]) : 0;
  if (last && d < 8) return;
  const s = await sampleAt(lng, lat);
  if (!rec) return;
  const e = s?.elev ?? pos.coords.altitude ?? null;
  if (e != null) {
    if (rec.ref == null) rec.ref = e;
    else if (e - rec.ref >= 5) { rec.gain += e - rec.ref; rec.ref = e; }
    else if (rec.ref - e >= 5) rec.ref = e;
    rec.hi = Math.max(rec.hi ?? e, e);
  }
  rec.dist += d;
  rec.pts.push([+lng.toFixed(6), +lat.toFixed(6), Math.round((pos.timestamp - rec.start) / 1000), e == null ? null : Math.round(e)]);
  store.set('rec', rec);
  if (!shownTrip) showTrack(rec.pts, true);
  renderRec();
}
function stopRecording(save) {
  if (recWatch != null) navigator.geolocation.clearWatch(recWatch);
  recWatch = null; clearInterval(recTick); wakeLock?.release?.(); wakeLock = null;
  if (save && rec && rec.pts.length > 1) {
    const all = trips();
    all.push({ id: rec.start.toString(36), tourId: rec.tourId, name: rec.name, start: rec.start, end: Date.now(), dist: Math.round(rec.dist), gain: Math.round(rec.gain * 10) / 10, hi: rec.hi == null ? null : Math.round(rec.hi), pts: rec.pts });
    store.set('trips', all);
  }
  rec = null; store.set('rec', null);
  shownTrip = null; baseTrack();
  pane = save ? 'past' : null;
  renderCard(); renderTours();
}
function renderRec() {
  const el = document.getElementById('tc-rec');
  if (!rec || el.hidden) return;
  const f = tourById(rec.tourId), plan = f?.properties.approx.gain_ft || 0, up = rec.gain * FT;
  const pct = plan ? Math.min(100, Math.round(100 * up / plan)) : 0;
  el.innerHTML = `<div class="rec-grid">
      <div class="stat big"><b>${fmtClock(Date.now() - rec.start)}</b><span>Time</span></div>
      <div class="stat"><b>${mi(rec.dist)}<small> mi</small></b><span>Distance</span></div>
      <div class="stat"><b>${fmt(up)}<small> ft</small></b><span>Climbed</span></div>
      <div class="stat"><b>${rec.pts.at(-1)?.[3] != null ? fmt(rec.pts.at(-1)[3] * FT) : '–'}<small> ft</small></b><span>Now</span></div>
    </div>
    <div class="rec-prog"><i style="width:${pct}%"></i><span>${pct}% of ${fmt(plan)} ft</span></div>
    ${recErr ? `<div class="tc-pill bad">${esc(recErr)}</div>` : rec.pts.length ? '' : '<div class="tc-pill info">Finding GPS…</div>'}
    <div class="rec-btns"><button class="cta primary" id="rec-save">${ICON.stop}Finish</button><button class="cta" id="rec-drop">Discard</button></div>`;
  el.querySelector('#rec-save').onclick = () => stopRecording(true);
  el.querySelector('#rec-drop').onclick = () => { if (confirm('Discard this recording?')) stopRecording(false); };
}

/* ---------- Past tours: the recordings for this tour; tap one to see its track ---------- */
let shownTrip = null;
function renderPast(p) {
  const el = document.getElementById('tc-past');
  const list = trips().filter(t => t.tourId === p.id).sort((a, b) => b.start - a.start);
  if (!list.length) { el.innerHTML = '<div class="tc-none">None yet</div>'; return; }
  el.innerHTML = `<ul class="trips">${list.map(t => {
    const d = new Date(t.start);
    return `<li class="${shownTrip === t.id ? 'on' : ''}"><button class="trip" data-id="${t.id}">
        <span class="trip-when"><b>${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}</b><small>${d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + ' · ' : ''}${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</small></span>
        <span><b>${hm((t.end - t.start) / 3600e3)}</b><small>time</small></span><span><b>${mi(t.dist)}</b><small>mi</small></span><span><b>${fmt(t.gain * FT)}</b><small>ft</small></span>
      </button><button class="trip-gpx" data-gpx="${t.id}" aria-label="Save as GPX">GPX</button><button class="trip-del" data-del="${t.id}" aria-label="Delete">${ICON.close}</button></li>`;
  }).join('')}</ul>`;
  el.querySelectorAll('.trip').forEach(b => b.onclick = () => {
    const t = trips().find(x => x.id === b.dataset.id);
    if (!t) return;
    shownTrip = shownTrip === t.id ? null : t.id;
    if (shownTrip) showTrack(t.pts); else baseTrack();
    if (shownTrip) {
      const bb = t.pts.reduce((b, c) => [Math.min(b[0], c[0]), Math.min(b[1], c[1]), Math.max(b[2], c[0]), Math.max(b[3], c[1])], [180, 90, -180, -90]);
      map.fitBounds([[bb[0], bb[1]], [bb[2], bb[3]]], { padding: { top: 70, bottom: 300, left: 40, right: 50 }, pitch: map.getPitch(), duration: 800 });
    }
    renderPast(p);
  });
  el.querySelectorAll('.trip-gpx').forEach(b => b.onclick = () => {
    const t = trips().find(x => x.id === b.dataset.gpx);
    if (t?.pts?.length > 1) exportGpx(t.pts.map(q => [q[0], q[1]]), `${t.name || 'Tour'} ${new Date(t.start).toISOString().slice(0, 10)}`, t.pts.map(q => q[3]), t.pts.map(q => t.start + q[2] * 1000));
  });
  el.querySelectorAll('.trip-del').forEach(b => b.onclick = () => {
    if (!confirm('Delete this tour from this phone?')) return;
    store.set('trips', trips().filter(x => x.id !== b.dataset.del));
    if (shownTrip === b.dataset.del) { shownTrip = null; baseTrack(); }
    renderCard(); renderTours();
  });
}
// The live recording when there is one, else nothing
const baseTrack = () => showTrack(rec?.pts ?? null, !!rec);
function showTrack(pts, me = false) {
  const src = map.getSource('track');
  if (!src) return;
  const feats = [];
  if (pts?.length > 1) feats.push({ type: 'Feature', geometry: { type: 'LineString', coordinates: pts.map(c => [c[0], c[1]]) }, properties: {} });
  if (me && pts?.length) feats.push({ type: 'Feature', geometry: { type: 'Point', coordinates: pts.at(-1).slice(0, 2) }, properties: {} });
  src.setData({ type: 'FeatureCollection', features: feats });
}

/* ---------- Alta snow forecast (data and maths in forecast-data.js) ---------- */
async function loadAltaSnow() {
  const el = document.getElementById('alta-mini');   // the map panel no longer has the mini chart; marker only
  const marker = document.createElement('a');
  marker.className = 'alta-marker'; marker.href = 'forecast?r=alta'; marker.title = 'Alta forecast point, 9,895 ft';
  marker.innerHTML = '<b class="am-mono">AL</b><span>Alta</span>';
  new maplibregl.Marker({ element: marker, anchor: 'bottom' }).setLngLat([POINT.lon, POINT.lat]).addTo(map);
  try {
    const { b } = await altaForecast();
    const max = Math.max(4, ...b.days.map(d => d.snow || 0));
    const tot = (a, z) => Math.round(b.days.slice(a, z).reduce((s, d) => s + (d.snow || 0), 0));
    const next5 = tot(0, 5);
    marker.querySelector('span').textContent = `Alta ${next5}"`;
    marker.title = `Alta: ${next5}" in the next 5 days. Open the full forecast.`;
    if (!el) return;
    el.innerHTML = `<div class="alta-tots">${[[0, 5, '1–5 days'], [5, 10, '6–10'], [10, 15, '11–15']].map(([a, z, l]) => `<div><b>${tot(a, z)}"</b><span>${l}</span></div>`).join('')}</div>
      <div class="alta-bars">${b.days.map(d => {
        const v = d.snow || 0;
        const tip = `${dow(d.date)} ${dom(d.date)}: ${v.toFixed(1)}"${d.ens ? ` · ${Math.round(d.ens.pPowder)}% chance of ${POWDER_IN}"+` : ''}`;
        return `<div title="${esc(tip)}"><i class="${v >= POWDER_IN - 0.5 ? 'powder' : ''}" style="height:${Math.max(2, 100 * v / max)}%"></i><span>${dow(d.date)[0]}</span></div>`;
      }).join('')}</div>`;
    document.getElementById('alta-updated').textContent = `· next 15 days`;
  } catch (e) {
    if (el) el.innerHTML = `<p class="hint">Forecast didn't load (${esc(e.message)}).</p>`;
  }
}

