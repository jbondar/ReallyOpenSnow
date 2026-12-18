// Forecast anywhere: the search behind the search box (search.js), and what a forecast for a searched
// place needs that a hand-made resort has in data/resorts.json (its NWS grid, time zone and nearest
// SNOTEL). The index is data/places.tsv (tools/build_places.py): ski areas, SNOTEL stations, and the
// western states' summits, passes, bowls, ridges and towns from USGS GNIS. It is 3 MB, too much for a
// phone to load for a search box, so the worker reads it once per isolate and answers each search with
// the best few.

const KIND_NAME = { r: 'Ski area', n: 'SNOTEL', s: 'Summit', g: 'Pass', b: 'Bowl', d: 'Ridge', t: 'Town' };
// Order among equally good name matches: what people search a snow forecast for comes first
const KIND_SCORE = { r: 35, s: 15, g: 14, b: 8, n: 6, d: 4, t: 2 };
// The home ranges: the Lake Tahoe Sierra and the central Wasatch, so "twin peaks" finds the Tahoe and
// Wasatch ones before Arizona's
const HOME = [
  { lat: [38.55, 39.65], lon: [-120.65, -119.75] },
  { lat: [40.3, 41.0], lon: [-112.0, -111.35] },
];
const ALIAS = { mt: 'mount', mtn: 'mountain', pk: 'peak', pt: 'point', lk: 'lake', st: 'saint' };
// Words a name may leave out: USGS calls the Wasatch's Mount Superior "Superior Peak"
const OPTIONAL = new Set(['mount', 'mountain', 'peak', 'the']);

export const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/['’.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const words = s => norm(s).split(' ').filter(Boolean).map(w => ALIAS[w] || w);

let indexP = null;
function loadIndex(env, origin) {
  indexP ||= env.ASSETS.fetch(new Request(origin + '/data/places.tsv')).then(async r => {
    if (!r.ok) throw new Error(`places index: ${r.status}`);
    return (await r.text()).split('\n').filter(Boolean).map(line => {
      const [name, k, lat, lon, ft, st, area, extra] = line.split('|');
      const p = { name, k, lat: +lat, lon: +lon, ft: +ft, st, area, extra };
      p.w = words(name);
      p.n = p.w.join(' ');
      p.where = words(`${st} ${area}`);
      p.home = HOME.some(b => p.lat >= b.lat[0] && p.lat <= b.lat[1] && p.lon >= b.lon[0] && p.lon <= b.lon[1]);
      return p;
    });
  }).catch(e => { indexP = null; throw e; });
  return indexP;
}

const out = p => ({
  name: p.name, kind: KIND_NAME[p.k], k: p.k, lat: p.lat, lon: p.lon, ft: p.ft || null,
  st: p.st, area: p.area || null, ...(p.k === 'n' ? { triplet: p.extra } : {}),
});

// Every word typed must start a word of the name, or of the state or county ("twin peaks ca"), and at
// least one must be in the name; "mount" and "peak" may be missing. Whole-name matches beat
// name-starts, which beat word matches, by less than a ski area beats a peak and a peak a town.
export async function searchPlaces(env, origin, q, limit = 12) {
  const qw = words(q || '');
  if (!qw.length || qw.join('').length < 2) return [];
  const qn = qw.join(' ');
  const idx = await loadIndex(env, origin);
  const hits = [];
  for (const p of idx) {
    let inName = 0, ok = true;
    for (const t of qw) {
      if (p.w.some(w => w.startsWith(t))) inName++;
      else if (!p.where.some(w => w.startsWith(t)) && !OPTIONAL.has(t)) { ok = false; break; }
    }
    if (!ok || !inName) continue;
    const score = (p.n === qn ? 70 : p.n.startsWith(qn) ? 40 : 30) + (inName === qw.length ? 10 : 0)
      + KIND_SCORE[p.k] + (p.home ? 30 : 0) + Math.min(p.ft, 14000) / 2000 - p.n.length / 10;
    hits.push([score, p]);
  }
  hits.sort((a, b) => b[0] - a[0]);
  return hits.slice(0, limit).map(([, p]) => out(p));
}

const km = (a, b) => {
  const R = 6371, rad = Math.PI / 180, dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};
// Farther than this, a station's snow says little about the place
const SNOTEL_MAX_KM = 40;

// For a place: its NWS grid and time zone (api.weather.gov/points), terrain height for places the
// index has none for (Open-Meteo's elevation API), and the nearest SNOTEL station. A part that fails
// is left out; the forecast does without it.
export async function spotInfo(env, origin, lat, lon, UA) {
  const [nws, elev, idx] = await Promise.allSettled([
    fetch(`https://api.weather.gov/points/${lat},${lon}`, { headers: { ...UA, Accept: 'application/geo+json' }, signal: AbortSignal.timeout(10000) })
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`${r.status} from api.weather.gov`))),
    fetch(`https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lon}`, { headers: UA, signal: AbortSignal.timeout(10000) })
      .then(r => r.ok ? r.json() : Promise.reject(new Error(`${r.status} from Open-Meteo`))),
    loadIndex(env, origin),
  ]);
  const info = { lat, lon };
  if (nws.status === 'fulfilled') {
    const p = nws.value.properties;
    info.nws = `${p.gridId}/${p.gridX},${p.gridY}`;
    info.tz = p.timeZone;
    const rl = p.relativeLocation?.properties;
    if (rl) info.near = `${rl.city}, ${rl.state}`;
  }
  if (elev.status === 'fulfilled' && elev.value.elevation?.[0] != null) info.ft = Math.round(elev.value.elevation[0] * 3.28084);
  if (idx.status === 'fulfilled') {
    let best = null, bestKm = Infinity;
    for (const p of idx.value) {
      if (p.k !== 'n') continue;
      const d = km({ lat, lon }, p);
      if (d < bestKm) { best = p; bestKm = d; }
    }
    if (best && bestKm <= SNOTEL_MAX_KM) {
      info.snotel = { triplet: best.extra, name: best.name.replace(/ SNOTEL$/, ''), ft: best.ft, lat: best.lat, lon: best.lon, km: Math.round(bestKm * 10) / 10 };
    }
  }
  if (!info.nws && !info.ft) throw new Error('Neither the NWS nor Open-Meteo answered for this place');
  return info;
}

// A place's coordinates, as the pages write them: three decimals (about 100 m), inside the US
export function spotCoords(lat, lon) {
  lat = +lat; lon = +lon;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 18 || lat > 72 || lon < -180 || lon > -64) return null;
  return { lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000 };
}
