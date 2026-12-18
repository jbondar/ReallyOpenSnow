// Offline shell: the app's own pages and scripts are kept in a cache made for each deploy and served
// straight from it, so the app opens at once, even with one bar, instead of asking the network first.
// worker/index.js adds the deploy's version to CACHE when it serves this file, so a deploy installs
// the new files as one set, and the next page (or a page opened seconds before) switches to it.
// /api (live forecasts, avalanche data and place search) is never cached here; the pages keep their own last copy.
// Map tiles and map fonts go in a second cache, cache-first, so a tour viewed (or saved with "Save
// this tour's map") at home still draws with no signal on the skin track. The app's own terrain-class
// tiles (/tiles/) go in a third, kept across deploys too (in the shell cache a deploy wiped them):
// bump TERRAIN when tools/terrain_wasatch.py rebuilds them, so phones drop the old ones.
const CACHE = 'atlas-shell-v32';
const TILES = 'atlas-tiles-v1';
const TERRAIN = 'atlas-terrain-v2';
const TILE_MAX = 12000;          // entries kept; the oldest go first past this
const SHELL = [
  './', 'index.html', 'home.css', 'backcountry.html', 'backcountry.css', 'app.css', 'app.js', 'dem.js', 'tile-worker.js',
  'risk.js', 'avalanche.js', 'forecast.html', 'forecast.css', 'forecast.js', 'forecast-data.js', 'snow.js',
  'snowbars.js', 'theme.js', 'resorts.html', 'resorts.css', 'resorts.js', 'data/resorts.json', 'search.js', 'home.js',
  'settings.html', 'settings.css', 'settings.js',
  'resorts', 'forecast', 'backcountry', 'scorecard', 'settings',   // the short addresses the links use
  'scorecard.html', 'scorecard.js', 'badge.svg', 'alta-mountain.svg', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png',
  'data/alta_calibration.json', 'data/snowbird_calibration.json', 'data/brighton_calibration.json', 'data/solitude_calibration.json', 'data/palisades_calibration.json',
  'data/avalanche_paths.geojson', 'data/uac_zones.geojson', 'data/uac_routes.json',
  'data/tours.geojson', 'data/osm_routes.geojson', 'data/nhd_streams.geojson', 'lib/maplibre-gl-5.24.0.js', 'lib/maplibre-gl-5.24.0.css',
];
const isTile = u => u.hostname === 'basemap.nationalmap.gov' || u.hostname === 'demotiles.maplibre.org'
  || (u.hostname === 's3.amazonaws.com' && u.pathname.startsWith('/elevation-tiles-prod/'))
  || (u.origin === location.origin && u.pathname.startsWith('/photo/'))    // the aerial photo (worker/index.js)
  || (u.origin === location.origin && u.pathname.startsWith('/dem/'));     // elevation (worker/index.js)
const isTerrain = u => u.origin === location.origin && u.pathname.startsWith('/tiles/');

// The site answers a page's .html address with a redirect to its short one (/resorts.html -> /resorts),
// and Safari won't show a page a service worker hands it with a redirect inside ("Response served by
// service worker has redirections"), so the cache keeps a plain copy without it
// Powder alerts (worker/alerts.js): show the message; a tap opens its forecast, in an open window if there is one
self.addEventListener('push', e => {
  let m = {};
  try { m = e.data ? e.data.json() : {}; } catch { m = { title: e.data?.text() }; }
  e.waitUntil(self.registration.showNotification(m.title || 'ReallyOpenSnow', {
    body: m.body || '', tag: m.tag || 'powder', icon: 'icon-192.png', badge: 'icon-192.png', data: { url: m.url || '/' },
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', location.origin);
  if (url.origin !== location.origin) return;
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(ws => {
    const w = ws.find(w => new URL(w.url).origin === location.origin);
    return w ? w.navigate(url.href).then(w2 => (w2 || w).focus()) : clients.openWindow(url.href);
  }));
});

const bare = async r => new Response(await r.blob(), { status: r.status, statusText: r.statusText, headers: r.headers });
const plain = r => r.redirected ? bare(r) : r;

self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(async path => {
  const r = await fetch(path, { cache: 'no-cache' });
  if (!r.ok) throw new Error(`${path}: ${r.status}`);
  await c.put(path, await plain(r));
}))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== TILES && k !== TERRAIN).map(k => caches.delete(k)))).then(() => self.clients.claim())));

let puts = 0;
// The map's terrain sources and the tile workers ask for the same tile at once; one fetch serves them all
const inflight = new Map();
async function trim(c) {
  const keys = await c.keys();
  if (keys.length > TILE_MAX) await Promise.all(keys.slice(0, keys.length - TILE_MAX + 1000).map(k => c.delete(k)));
}
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const u = new URL(e.request.url);
  const tiles = isTile(u) ? TILES : isTerrain(u) ? TERRAIN : null;
  if (tiles) {
    e.respondWith(caches.open(tiles).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const k = e.request.url;
      if (!inflight.has(k)) inflight.set(k, fetch(e.request).then(async r => {
        if (r.ok) { await c.put(k, r.clone()); if (tiles === TILES && ++puts % 300 === 0) trim(c); }
        return r;
      }).finally(() => inflight.delete(k)));
      return (await inflight.get(k)).clone();
    }));
    return;
  }
  if (u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  // A page's address can carry ?r=alta etc., so pages match their cached copy without it; a page is
  // handed over as a fresh response so the address bar keeps the address asked for
  const nav = e.request.mode === 'navigate';
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const hit = await c.match(e.request, { ignoreSearch: nav });
    if (hit) return nav ? bare(hit) : hit;
    // Not saved yet (a logo, a terrain tile): from the network, kept for next time
    try {
      const r = await fetch(e.request);
      if (r.ok) await c.put(e.request, await plain(r.clone())).catch(() => {});
      return r;
    } catch {
      return Response.error();
    }
  })());
});
