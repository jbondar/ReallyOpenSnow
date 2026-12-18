// Avalanche forecasts for every US avalanche center, from avalanche.org's public API.
//   avyZones():  every forecast zone's outline and today's rating (the national map layer)
//   avyForecast(center, zone): one zone's forecast: danger by elevation band today and tomorrow,
//     each avalanche problem with the aspects and elevations it's on, how likely and how big, and the
//     bottom line. Most centers publish all of it here; the Utah Avalanche Center publishes only the
//     rating (its full forecast is on its own API, which needs a token), so for UAC `detail` is false.
// The centers write their text as HTML; it reaches the pages as plain text, so nothing from a feed is
// ever put on a page as markup.

const AVY = 'https://api.avalanche.org/v2/public';

const r4 = v => Math.round(v * 1e4) / 1e4;   // ~10 m: plenty for a zone outline, a third of the size
const roundCoords = c => typeof c[0] === 'number' ? [r4(c[0]), r4(c[1])] : c.map(roundCoords);

async function getJSON(url, UA) {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${r.status} from avalanche.org`);
  return r.json();
}

// The zone a point is in (ray casting on each ring; holes count as outside), with today's rating
const inRing = (x, y, ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
const inPoly = (x, y, rings) => inRing(x, y, rings[0]) && !rings.slice(1).some(h => inRing(x, y, h));
export async function avyAt(lat, lon, UA) {
  const z = await avyZones(UA);
  const f = z.features.find(f => f.geometry.type === 'Polygon' ? inPoly(lon, lat, f.geometry.coordinates) : f.geometry.coordinates.some(p => inPoly(lon, lat, p)));
  return { zone: f ? f.properties : null };
}

export async function avyZones(UA) {
  const d = await getJSON(`${AVY}/products/map-layer`, UA);
  return {
    type: 'FeatureCollection',
    features: d.features.map(f => {
      const p = f.properties, lvl = +p.danger_level;
      return {
        type: 'Feature', id: f.id,
        properties: {
          id: f.id, center: p.center, center_id: p.center_id, name: p.name, state: p.state,
          level: lvl >= 1 && lvl <= 5 ? lvl : null, link: p.link, start: p.start_date, end: p.end_date,
          off: String(p.off_season).toLowerCase() === 'true', advice: p.travel_advice || null, warning: !!p.warning?.product,
        },
        geometry: { type: f.geometry.type, coordinates: roundCoords(f.geometry.coordinates) },
      };
    }),
  };
}

// HTML to plain paragraphs: block ends become line breaks, tags go, entities are decoded
export function htmlText(h) {
  if (!h) return '';
  return String(h)
    .replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&rsquo;|&lsquo;/g, "'").replace(/&rdquo;|&ldquo;/g, '"').replace(/&ndash;/g, '–').replace(/&mdash;/g, '—').replace(/&deg;/g, '°')
    .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n))
    .split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

const centers = new Map();   // center id -> { at, zones }, its elevation band names, a day at a time
async function bandNames(center, zoneId, UA) {
  let c = centers.get(center);
  if (!c || Date.now() - c.at > 86400e3) {
    try { c = { at: Date.now(), zones: (await getJSON(`${AVY}/avalanche-center/${center}`, UA)).zones || [] }; centers.set(center, c); } catch { c = { zones: [] }; }
  }
  const z = c.zones.find(z => String(z.id) === String(zoneId));
  const names = z?.config?.elevation_band_names || { upper: 'Above Treeline', middle: 'Near Treeline', lower: 'Below Treeline' };
  // Some centers put the band's range in its name ("Upper Elevations <br>7500-6000ft"): kept as numbers
  // too, so a point's height says which band it's in
  return Object.fromEntries(['upper', 'middle', 'lower'].map(k => {
    const name = htmlText(String(names[k] || '').replace(/<br\s*\/?>/gi, ' · ')) || k;
    const m = name.match(/(\d[\d,]*)\s*[-–]\s*(\d[\d,]*)\s*(?:ft|')/i);
    const [a, b] = m ? [m[1], m[2]].map(v => +v.replace(/,/g, '')) : [];
    return [k, { name, ...(m ? { lo: Math.min(a, b), hi: Math.max(a, b) } : {}) }];
  }));
}

export async function avyForecast(center, zone, UA) {
  const [p, bands] = await Promise.all([
    getJSON(`${AVY}/product?type=forecast&center_id=${center}&zone_id=${zone}`, UA),
    bandNames(center, zone, UA),
  ]);
  const lvl = v => (v >= 1 && v <= 5 ? v : null);
  const danger = (p.danger || []).map(d => ({ day: d.valid_day, upper: lvl(d.upper), middle: lvl(d.middle), lower: lvl(d.lower) }));
  const problems = (p.forecast_avalanche_problems || []).sort((a, b) => (a.rank ?? 9) - (b.rank ?? 9)).map(x => ({
    name: x.name, likelihood: x.likelihood, size: (x.size || []).map(Number).filter(Number.isFinite),
    location: (x.location || []).map(s => String(s).toLowerCase()), text: htmlText(x.discussion),
  }));
  return {
    center, zone: +zone, name: p.forecast_zone?.find(z => String(z.id) === String(zone))?.name || p.forecast_zone?.[0]?.name || null,
    link: p.forecast_zone?.find(z => String(z.id) === String(zone))?.url || null,
    published: p.published_time, expires: p.expires_time, author: p.author || null, bands,
    detail: danger.length > 0 || problems.length > 0 || !!p.bottom_line,
    danger, problems, bottom: htmlText(p.bottom_line), discussion: htmlText(p.hazard_discussion),
  };
}
