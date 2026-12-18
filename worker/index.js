// Cloudflare Worker for the atlas: serves the static site, and every morning saves the Alta
// forecast and what actually happened so /scorecard can show how accurate it has been.
//
// KV keys (binding SCORE):
//   snap:<date>  forecast made that morning: per-day water/snow (as the page shows it: corrected blend,
//                ensemble average from day 5 since 2026-11-13, `ensemble` false if it fell back; raw models),
//                Atwater high/low (corrected and raw), and hourly raw wind for the next 8 days
//   obs:<date>   Atwater SNOTEL: water, depth gain, and high/low from the hourly readings (the same
//                on-the-hour sampling as the forecast; SNOTEL's own daily TMAX runs ~1°F higher)
//   wind:<date>  Hidden Peak hourly wind and gust (mph), kept because NWS only holds about a week
//   (wind entries are [mean speed, max gust, mean direction°]; direction added 2026-10-26)
//   corrections  { temperature: rolling 14-day bias at Atwater, wind: factors learned from snap + wind },
//                read by the forecast page and by tomorrow's snapshot

import '../snow.js';
import '../forecast-data.js';
import calib from '../data/alta_calibration.json';
import resortsCfg from '../data/resorts.json';
import { searchPlaces, spotInfo, spotCoords, norm } from './places.js';
import { avyZones, avyForecast, avyAt } from './avy.js';
import { refreshSnotel } from './snotel.js';
import { cleanSubscription, saveSubscription, dropSubscription, confirmPush, publicKey, powderAlerts } from './alerts.js';
import calibBrighton from '../data/brighton_calibration.json';
import calibPalisades from '../data/palisades_calibration.json';
import calibSnowbird from '../data/snowbird_calibration.json';
import calibSolitude from '../data/solitude_calibration.json';
const CALIBS = { alta: calib, brighton: calibBrighton, palisades: calibPalisades, snowbird: calibSnowbird, solitude: calibSolitude };

const { MODELS, ENSEMBLES, POINT, ATWATER, TZ, HOURLY_VARS, omQuery, getJSON, getForecast, build, rollingTempBias, localKey, dateOf, addDays, skiDay } = globalThis;
const LEADS = [1, 2, 3, 4, 5, 6, 7];
const WIND_STATION = 'HDP';     // Hidden Peak, 11,000 ft, the nearest ridgetop wind in the NWS feed
const WIND_MIN_DAYS = 14;       // matched days before the wind correction switches on
const KMH_TO_MPH = 0.621371;

const json = (body, maxAge = 0) => new Response(JSON.stringify(body), {
  headers: { 'content-type': 'application/json', 'cache-control': maxAge ? `public, max-age=${maxAge}` : 'no-store' },
});
const round = (v, d = 2) => v == null ? null : Math.round(v * 10 ** d) / 10 ** d;
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/sw.js') return stampedServiceWorker(request, env);
    if (url.pathname === '/forecast') return namedForecastPage(request, env, url);
    if (url.pathname === '/api/scorecard') {
      const rid = url.searchParams.get('r') || 'alta';
      if (rid !== 'alta' && !SCORED.includes(rid)) return json({ error: 'unknown resort' });
      return json(await scorecard(env, rid), 600);
    }
    if (url.pathname === '/api/avalanche') return avalancheCached(request, env, url.searchParams.get('asOf'));
    if (url.pathname === '/api/uphill') return uphillCached(request);
    if (url.pathname === '/api/corrections') return json((await env.SCORE.get('corrections', 'json')) || {}, 1800);
    const om = url.pathname.match(/^\/api\/om\/(forecast|ensemble|previous)$/);
    if (om) return openMeteo(request, url, om[1]);
    const ph = url.pathname.match(/^\/photo\/(\d+)\/(\d+)\/(\d+)\.jpg$/);
    if (ph) return photoTile(request, +ph[1], +ph[2], +ph[3]);
    const dm = url.pathname.match(/^\/dem\/(\d+)\/(\d+)\/(\d+)\.png$/);
    if (dm) return elevationTile(request, +dm[1], +dm[2], +dm[3]);
    // Every US avalanche center (worker/avy.js): zones with today's rating, and one zone's forecast
    if (url.pathname === '/api/avyzones') return edgeCached(request, '/api/avyzones', 900, () => avyZones(UA));
    if (url.pathname === '/api/avyat') {
      const c = spotCoords(url.searchParams.get('lat'), url.searchParams.get('lon'));
      if (!c) return json({ error: 'lat and lon must be a place in the US' });
      return edgeCached(request, `/api/avyat?lat=${c.lat}&lon=${c.lon}`, 900, () => avyAt(c.lat, c.lon, UA));
    }
    if (url.pathname === '/api/avyforecast') {
      const c = url.searchParams.get('center') || '', z = url.searchParams.get('zone') || '';
      if (!/^[A-Z]{2,8}$/.test(c) || !/^\d{1,6}$/.test(z)) return json({ error: 'center and zone are needed' });
      return edgeCached(request, `/api/avyforecast?center=${c}&zone=${z}`, 900, () => avyForecast(c, z, UA));
    }
    if (url.pathname === '/api/wpcsnow') {
      const day = +url.searchParams.get('day'), inch = +url.searchParams.get('in');
      if (![1, 2, 3].includes(day) || ![4, 8, 12].includes(inch)) return json({ error: 'day 1-3 and in 4, 8 or 12' });
      return edgeCached(request, `/api/wpcsnow?day=${day}&in=${inch}`, 1800, () => wpcSnow(day, inch));
    }
    if (url.pathname === '/api/snotel') return snotelLatest(env, ctx);
    if (url.pathname === '/api/runs') return edgeCached(request, '/api/runs', 600, modelRuns);
    if (url.pathname === '/api/places') {
      const q = norm(url.searchParams.get('q') || '').slice(0, 60);
      // The deploy's id in the key: a new index or ranking isn't hidden behind a day of old answers
      return edgeCached(request, `/api/places?v=${(env.VERSION?.id || 'dev').slice(0, 8)}&q=${encodeURIComponent(q)}`, 86400, () => searchPlaces(env, url.origin, q));
    }
    if (url.pathname === '/api/spot') {
      const c = spotCoords(url.searchParams.get('lat'), url.searchParams.get('lon'));
      if (!c) return json({ error: 'lat and lon must be a place in the US' });
      return edgeCached(request, `/api/spot?lat=${c.lat}&lon=${c.lon}`, 7 * 86400, () => spotInfo(env, url.origin, c.lat, c.lon, UA));
    }
    const resort = RESORTS[url.searchParams.get('r') || 'alta'];
    if (url.pathname === '/api/report') return edgeCached(request, '/api/report', 900, altaReport);
    if (url.pathname === '/api/widget') return edgeCached(request, '/api/widget', 1800, () => widgetData(env));
    if (url.pathname === '/api/camtimes' && resort) return edgeCached(request, `/api/camtimes?r=${resort.id}`, 60, () => camTimes(resort));
    if (url.pathname === '/api/local' && resort?.local) return edgeCached(request, `/api/local?r=${resort.id}`, 1800, () => localPosts(resort.local));
    if (url.pathname === '/api/video' && resort?.video) return edgeCached(request, `/api/video?r=${resort.id}`, 1800, () => latestVideos(resort.video));
    // Powder alerts (worker/alerts.js): the site's push key, and a phone's choice of places and amount
    if (url.pathname === '/api/push/key') return json({ key: await publicKey(env) });
    if (url.pathname === '/api/push/subscribe' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      const c = cleanSubscription(body, RESORTS);
      if (c.error) return json(c);
      const saved = await saveSubscription(env, c);
      if (saved.isNew) await confirmPush(env, c.sub, c.places.length).catch(() => {});
      return json(saved);
    }
    if (url.pathname === '/api/push/unsubscribe' && request.method === 'POST') {
      const body = await request.json().catch(() => null);
      return json(await dropSubscription(env, body?.endpoint));
    }
    if (url.pathname === '/api/alerts' && request.method === 'POST') {
      if (!env.RUN_KEY || request.headers.get('x-run-key') !== env.RUN_KEY) return new Response('Forbidden', { status: 403 });
      const out = await powderAlerts(env, RESORTS, CALIBS);
      // SNOTEL's daily readings can land after the morning job; the evening run picks up the rest
      out.snotel = await refreshSnotel(env, UA).catch(e => `failed: ${e.message}`);
      return json(out);
    }
    if (url.pathname === '/api/run' && request.method === 'POST') {
      if (!env.RUN_KEY || request.headers.get('x-run-key') !== env.RUN_KEY) return new Response('Forbidden', { status: 403 });
      return json(await nightly(env));
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(nightly(env));
  },
};

// A link to a forecast, pasted into a message, previews with the place's name: link previewers don't run
// the page's script, so the worker writes the name into the title and Open Graph tags
async function namedForecastPage(request, env, url) {
  const page = await env.ASSETS.fetch(request);
  if (!page.ok || !(page.headers.get('content-type') || '').includes('text/html')) return page;
  const id = url.searchParams.get('r') || '';
  let name = null;
  if (id.startsWith('@')) name = (url.searchParams.get('n') || '').slice(0, 80) || null;
  else if (id) {
    try {
      const all = await env.ASSETS.fetch(new Request(new URL('/data/resorts.json', url))).then(r => r.json());
      name = all.resorts.find(r => r.id === id)?.name || null;
    } catch { /* falls back to the page's own title */ }
  }
  if (!name) return page;
  const title = `${name} Snow Forecast · ReallyOpenSnow`;
  const desc = `${name}: 15-day snow forecast, hour by hour, cams, local reports and the avalanche forecast, each linked to its source.`;
  const set = (attr, value) => ({ element(el) { el.setAttribute(attr, value); } });
  return new HTMLRewriter()
    .on('title', { element(el) { el.setInnerContent(title); } })
    .on('meta[property="og:title"]', set('content', title))
    .on('meta[property="og:description"]', set('content', desc))
    .on('meta[name="description"]', set('content', desc))
    .transform(page);
}

// The offline copy (sw.js) serves the app's files from its own cache without asking the network, so
// each deploy must give that cache a new name: the deploy's version id goes on the end of CACHE.
// Phones see a changed sw.js, download the new files as one set, and switch to them.
async function stampedServiceWorker(request, env) {
  const r = await env.ASSETS.fetch(request);
  if (!r.ok) return r;
  const id = (env.VERSION?.id || 'dev').slice(0, 8);
  const body = (await r.text()).replace(/const CACHE = '([^']+)'/, (m, name) => `const CACHE = '${name}-${id}'`);
  return new Response(body, { headers: { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' } });
}

// ---------- nightly ----------
async function nightly(env) {
  const today = dateOf(localKey(new Date()));
  const settle = async (name, p) => { try { report[name] = await p; } catch (e) { report[name] = `failed: ${e.message || e}`; } };
  const report = {};
  // The temperature correction is re-learned first so this morning's snapshot uses it
  await Promise.all([settle('temperature', learnTemp(env, today)), settle('observed', observed(env, today)), settle('wind', windObs(env))]);
  await settle('snapshot', snapshot(env, today));
  await settle('corrections', learnWind(env));
  // The other resorts' forecasts and SNOTEL readings, for their Forecast Accuracy (water and snow only)
  for (const id of SCORED) {
    await settle(`snapshot:${id}`, snapshotResort(env, id, today));
    await settle(`observed:${id}`, observedResort(env, id, today));
  }
  await settle('alerts', powderAlerts(env, RESORTS, CALIBS));
  await settle('snotel', refreshSnotel(env, UA));
  return report;
}

// Today's forecast, kept small: days 1–8 only use the deterministic models, so no ensembles
async function snapshot(env, today) {
  const corrections = (await env.SCORE.get('corrections', 'json')) || {};
  const models = MODELS.map(m => m.id).join(',');
  // The ensembles too, so days 5–7 are scored as the page shows them (their average, not the blend);
  // if they don't answer the day still gets saved, from the blend, and says so
  const [det, detAtw, ens] = await Promise.all([
    getForecast(omQuery({ hourly: HOURLY_VARS.join(','), models, forecast_days: 9 })),
    getForecast(omQuery({ hourly: 'temperature_2m', models, forecast_days: 9 }, ATWATER)),
    getJSON('https://ensemble-api.open-meteo.com/v1/ensemble?' + omQuery({ hourly: 'precipitation,temperature_2m', models: ENSEMBLES.map(e => e.id).join(','), forecast_days: 9 })).catch(() => null),
  ]);
  const b = build({ data: { calib, det, ens, corrections } });
  const atw = build({ data: { calib, det: detAtw } });

  const byDate = (hours, f) => {
    const out = {};
    for (const h of hours) {
      const v = f(h);
      if (v != null) (out[dateOf(h.t)] ||= []).push(v);
    }
    return out;
  };
  // Calendar days (midnight to midnight) to match SNOTEL's daily readings
  const water = byDate(b.allHours, h => h.water);
  const raw = Object.fromEntries(MODELS.map(m => [m.id, byDate(b.allHours, h => h.per[m.id].water)]));
  const snow = byDate(b.allHours, h => h.snow);
  const tC = byDate(atw.allHours, h => h.tempF), tR = byDate(atw.allHours, h => h.tempRaw);
  const days = [];
  for (const lead of LEADS) {
    const d = addDays(today, lead);
    if ((water[d] || []).length < 24) continue;
    days.push({
      date: d, lead,
      water: round(water[d].reduce((s, v) => s + v, 0)),
      snow: round(snow[d].reduce((s, v) => s + v, 0), 1),
      raw: Object.fromEntries(MODELS.map(m => [m.id, (raw[m.id][d] || []).length >= 24 ? round(raw[m.id][d].reduce((s, v) => s + v, 0)) : null])),
      hi: round(Math.max(...(tC[d] || [NaN])), 1), lo: round(Math.min(...(tC[d] || [NaN])), 1),
      hiRaw: round(Math.max(...(tR[d] || [NaN])), 1), loRaw: round(Math.min(...(tR[d] || [NaN])), 1),
    });
  }
  const windHours = b.allHours.filter(h => h.wsRaw != null && dateOf(h.t) > today && dateOf(h.t) <= addDays(today, 8));
  const snap = {
    made: today, at: new Date().toISOString(), days, ensemble: !!ens,
    wind: { t0: windHours[0]?.t, ws: windHours.map(h => round(h.wsRaw, 1)), wg: windHours.map(h => round(h.wgRaw, 1)) },
  };
  await env.SCORE.put(`snap:${today}`, JSON.stringify(snap));
  return { days: days.length, windHours: windHours.length };
}

// Atwater SNOTEL readings for the last 10 days (rewritten each night in case of late fixes)
async function observed(env, today) {
  const [d, h] = await Promise.all([
    getJSON('https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets=1308:UT:SNTL'
      + `&elements=PREC,SNWD&duration=DAILY&beginDate=${addDays(today, -11)}&endDate=${addDays(today, -1)}`),
    getJSON('https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets=1308:UT:SNTL'
      + `&elements=TOBS&duration=HOURLY&beginDate=${addDays(today, -11)}%2000:00&endDate=${today}%2001:00`),
  ]);
  const series = code => Object.fromEntries((d[0].data.find(e => e.stationElement.elementCode === code)?.values || [])
    .map(v => [v.date.slice(0, 10), v.value]));
  const P = series('PREC'), D = series('SNWD');
  const { hi: HI, lo: LO } = hourlyHiLo(snotelHourlyUtc(h[0].data[0].values));
  const dates = Object.keys(P).sort();
  let n = 0;
  for (let i = 1; i < dates.length; i++) {
    const day = dates[i], prev = dates[i - 1];
    const w = P[day] != null && P[prev] != null ? P[day] - P[prev] : null;
    const g = D[day] != null && D[prev] != null ? D[day] - D[prev] : null;
    await env.SCORE.put(`obs:${day}`, JSON.stringify({
      date: day, water: w != null && w >= 0 && w < 6 ? round(w) : null, depthGain: g == null ? null : Math.max(0, g),
      hi: HI[day] ?? null, lo: LO[day] ?? null,
    }));
    n++;
  }
  return { days: n };
}

// Hidden Peak hourly wind, merged into per-day keys
async function windObs(env) {
  // The NWS refuses requests without a User-Agent, which Workers don't send by default
  const r = await fetch(`https://api.weather.gov/stations/${WIND_STATION}/observations?limit=200`, {
    headers: { 'User-Agent': 'ReallyOpenSnow (https://snow.jakebondar.com)', Accept: 'application/geo+json' },
  });
  if (!r.ok) throw new Error(`${r.status} from api.weather.gov`);
  const d = await r.json();
  const hours = {};
  for (const f of d.features || []) {
    const p = f.properties, ws = p.windSpeed?.value, wg = p.windGust?.value, wd = p.windDirection?.value;
    if (ws == null) continue;
    const k = localKey(new Date(p.timestamp));
    const h = (hours[k] ||= { ws: [], wg: [], x: 0, y: 0 });
    h.ws.push(ws * KMH_TO_MPH);
    if (wg != null) h.wg.push(wg * KMH_TO_MPH);
    if (wd != null) { h.x += ws * Math.sin(wd * Math.PI / 180); h.y += ws * Math.cos(wd * Math.PI / 180); }
  }
  const byDay = {};
  for (const [k, v] of Object.entries(hours)) {
    const wd = v.x || v.y ? Math.round((Math.atan2(v.x, v.y) * 180 / Math.PI + 360) % 360) : null;
    (byDay[dateOf(k)] ||= {})[k] = [round(mean(v.ws), 1), v.wg.length ? round(Math.max(...v.wg), 1) : null, wd];
  }
  for (const [day, hrs] of Object.entries(byDay)) {
    const old = (await env.SCORE.get(`wind:${day}`, 'json')) || {};
    await env.SCORE.put(`wind:${day}`, JSON.stringify({ ...old, ...hrs }));
  }
  return { hours: Object.keys(hours).length };
}

// Rolling 14-day temperature bias at Atwater: each model's forecasts 1–7 days ahead vs the sensor
async function learnTemp(env, today) {
  const start = addDays(today, -16);
  const [prev, tobs] = await Promise.all([
    getJSON('https://previous-runs-api.open-meteo.com/v1/forecast?' + new URLSearchParams({
      latitude: ATWATER.lat, longitude: ATWATER.lon, elevation: ATWATER.elevM, start_date: start, end_date: today,
      hourly: [1, 2, 3, 4, 5, 6, 7].map(n => `temperature_2m_previous_day${n}`).join(','),
      models: MODELS.map(m => m.id).join(','), temperature_unit: 'fahrenheit', timezone: 'GMT',
    })),
    getJSON('https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets=1308:UT:SNTL&elements=TOBS&duration=HOURLY'
      + `&beginDate=${start}%2000:00&endDate=${today}%2023:00`),
  ]);
  const obs = snotelHourlyUtc(tobs[0].data[0].values);
  const bias = rollingTempBias(prev.hourly, obs, Date.now());
  await mergeCorrections(env, { temperature: { bias, days: 14, station: 'Atwater SNOTEL', updated: new Date().toISOString() } });
  return { hours: Object.keys(obs).length };
}

// SNOTEL hourly readings are in Mountain Standard Time all year; key them by UTC hour, dropping glitches
function snotelHourlyUtc(values) {
  const out = {};
  let prev = null;
  for (const { date, value } of values) {
    if (value == null || value <= -40 || value >= 85 || (prev != null && Math.abs(value - prev) > 15)) { if (value != null) prev = value; continue; }
    prev = value;
    out[new Date(Date.parse(date.replace(' ', 'T') + ':00Z') + 7 * 3600e3).toISOString().slice(0, 13) + ':00'] = value;
  }
  return out;
}

// Daily high and low of the hourly readings, by local calendar day like the forecast (needs 20+ hours)
function hourlyHiLo(obsUtc) {
  const byDay = {};
  for (const [k, v] of Object.entries(obsUtc)) (byDay[dateOf(localKey(new Date(k + ':00Z')))] ||= []).push(v);
  const hi = {}, lo = {};
  for (const [day, v] of Object.entries(byDay)) if (v.length >= 20) { hi[day] = Math.max(...v); lo[day] = Math.min(...v); }
  return { hi, lo };
}

async function mergeCorrections(env, patch) {
  const c = (await env.SCORE.get('corrections', 'json')) || {};
  await env.SCORE.put('corrections', JSON.stringify({ ...c, ...patch }));
}

// Compare stored raw forecast wind (1–7 days ahead) with what Hidden Peak measured
async function learnWind(env) {
  const snaps = await getAll(env, 'snap:');
  const winds = await getAll(env, 'wind:');
  const obs = Object.assign({}, ...Object.values(winds));
  let so = 0, sf = 0, go = 0, gf = 0, hours = 0;
  const days = new Set();
  for (const s of Object.values(snaps)) {
    const t0 = s.wind?.t0;
    if (!t0) continue;
    const start = Date.parse(t0 + ':00Z');
    s.wind.ws.forEach((fc, i) => {
      const k = new Date(start + i * 3600e3).toISOString().slice(0, 13) + ':00';  // same local-key format
      const o = obs[k];
      if (!o || o[0] == null || fc == null) return;
      so += o[0]; sf += fc; hours++; days.add(dateOf(k));
      const fg = s.wind.wg[i];
      if (o[1] != null && fg != null) { go += o[1]; gf += fg; }
    });
  }
  const wind = {
    station: 'Hidden Peak (HDP), 11,000 ft', days: days.size, hours,
    active: days.size >= WIND_MIN_DAYS && sf > 0,
    speed: sf ? round(so / sf, 3) : null, gust: gf ? round(go / gf, 3) : null,
    needDays: WIND_MIN_DAYS, updated: new Date().toISOString(),
  };
  await mergeCorrections(env, { wind });
  return wind;
}

async function getAll(env, prefix) {
  const out = {};
  let cursor;
  do {
    const page = await env.SCORE.list({ prefix, cursor });
    const vals = await Promise.all(page.keys.map(k => env.SCORE.get(k.name, 'json')));
    page.keys.forEach((k, i) => { out[k.name.slice(prefix.length)] = vals[i]; });
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}

// ---------- scorecard ----------
async function scorecard(env, rid = 'alta') {
  const alta = rid === 'alta';
  const [snaps, obs, corr] = await Promise.all(alta ? [getAll(env, 'snap:'), getAll(env, 'obs:'), env.SCORE.get('corrections', 'json')]
    : [getAll(env, `rsnap:${rid}:`), getAll(env, `robs:${rid}:`), null]);
  // forecasts[date][lead] = that day's forecast made `lead` days earlier
  const forecasts = {};
  for (const s of Object.values(snaps)) for (const d of s.days) (forecasts[d.date] ||= {})[d.lead] = { ...d, reconstructed: !!s.reconstructed };

  const leads = LEADS.map(lead => {
    const pairs = Object.values(obs).filter(o => o.water != null && forecasts[o.date]?.[lead]).map(o => [o, forecasts[o.date][lead]]);
    const err = f => pairs.map(([o, fc]) => f(o, fc)).filter(v => v != null && !Number.isNaN(v));
    const mae = f => round(mean(err((o, fc) => { const v = f(o, fc); return v == null ? null : Math.abs(v); })));
    const wet = pairs.filter(([o, fc]) => o.water >= 0.1 || fc.water >= 0.1);
    // Scored the way OpenSnow scores PEAKS 2.0: share of "significant errors" (water: a miss, a false
    // alarm or more than 0.5" off; temperature: more than 3°F off) and how often each forecast was best
    const sigW = (o, w) => w == null ? null : (Math.abs(w - o.water) > 0.5 || (o.water >= 0.1 && w < 0.02) || (w >= 0.1 && o.water < 0.02)) ? 1 : 0;
    const rate = f => { const v = err(f); return v.length ? round(100 * mean(v), 0) : null; };
    const contenders = [['blend', fc => fc.water], ...MODELS.map(m => [m.id, fc => fc.raw[m.id]])];
    const bestCount = Object.fromEntries(contenders.map(([id]) => [id, 0]));
    let bestDays = 0;
    for (const [o, fc] of pairs) {
      const vals = contenders.map(([id, g]) => [id, g(fc)]).filter(([, v]) => v != null);
      if (vals.length < 2 || (o.water < 0.02 && vals.every(([, v]) => v < 0.02))) continue;   // dry and everyone right: no contest
      const errs = vals.map(([id, v]) => [id, Math.abs(v - o.water)]);
      const min = Math.min(...errs.map(e => e[1]));
      const winners = errs.filter(e => e[1] - min < 0.005);
      winners.forEach(([id]) => { bestCount[id] += 1 / winners.length; });
      bestDays++;
    }
    return {
      lead, days: pairs.length, wetDays: wet.length, reconstructedDays: pairs.filter(([, fc]) => fc.reconstructed).length,
      water: {
        blend: mae((o, fc) => fc.water - o.water),
        bias: round(mean(err((o, fc) => fc.water - o.water))),
        raw: Object.fromEntries(MODELS.map(m => [m.id, mae((o, fc) => fc.raw[m.id] == null ? null : fc.raw[m.id] - o.water)])),
        sig: { blend: rate((o, fc) => sigW(o, fc.water)), raw: Object.fromEntries(MODELS.map(m => [m.id, rate((o, fc) => sigW(o, fc.raw[m.id]))])) },
        best: { days: bestDays, share: Object.fromEntries(Object.entries(bestCount).map(([id, n]) => [id, bestDays ? round(100 * n / bestDays, 0) : null])) },
      },
      temp: {
        hi: mae((o, fc) => o.hi == null ? null : fc.hi - o.hi), hiRaw: mae((o, fc) => o.hi == null ? null : fc.hiRaw - o.hi),
        lo: mae((o, fc) => o.lo == null ? null : fc.lo - o.lo), loRaw: mae((o, fc) => o.lo == null ? null : fc.loRaw - o.lo),
        sig: rate((o, fc) => o.hi == null || o.lo == null ? null : (Math.abs(fc.hi - o.hi) > 3) + (Math.abs(fc.lo - o.lo) > 3) > 0 ? 1 : 0),
        sigRaw: rate((o, fc) => o.hi == null || o.lo == null ? null : (Math.abs(fc.hiRaw - o.hi) > 3) + (Math.abs(fc.loRaw - o.lo) > 3) > 0 ? 1 : 0),
      },
    };
  });
  const recent = Object.values(obs).sort((a, b) => b.date.localeCompare(a.date)).slice(0, 21).map(o => ({
    ...o, f1: pick(forecasts[o.date]?.[1]), f3: pick(forecasts[o.date]?.[3]), f5: pick(forecasts[o.date]?.[5]),
  }));
  return {
    since: Object.keys(snaps).sort()[0] || null, snapshots: Object.keys(snaps).length,
    liveSince: Object.keys(snaps).filter(k => !snaps[k].reconstructed).sort()[0] || null,
    reconstructed: Object.values(snaps).filter(x => x.reconstructed).length,
    models: MODELS.map(m => ({ id: m.id, name: m.name })), leads, recent, wind: corr?.wind || null,
    point: alta ? POINT : RESORTS[rid].point, resort: { id: rid, name: RESORTS[rid].name, snotel: RESORTS[rid].snotel },
    resorts: [{ id: 'alta', name: RESORTS.alta.name }, ...SCORED.map(id => ({ id, name: RESORTS[id].name }))],
  };
}
const pick = d => d ? { water: d.water, snow: d.snow, hi: d.hi, lo: d.lo, reconstructed: d.reconstructed } : null;

// ---------- resort extras: Alta's own report, cam picture times, weather video ----------
const RESORTS = Object.fromEntries(resortsCfg.resorts.map(r => [r.id, r]));
const UA = { 'User-Agent': 'ReallyOpenSnow (https://snow.jakebondar.com)' };

// Aerial photo for the backcountry map's deep zooms: USGS NAIP Plus, the National Map's mosaic of NAIP
// and high-resolution orthoimagery (public domain; over the Cottonwoods a winter, snow-on flight). Its
// image server draws each image on request in about 5 s whatever the size, so each tile is one
// 1024 px image (the map shows it as a sharp 512 px tile; zoom 17 is about 0.25 m a pixel, past the
// photo's own detail), and a drawn tile is kept in Cloudflare's cache for 30 days. Zooms 15-17, over
// the Central Wasatch only.
const PHOTO = 'https://imagery.nationalmap.gov/arcgis/rest/services/USGSNAIPPlus/ImageServer/exportImage';
const PHOTO_Z = [15, 17], PHOTO_PX = 1024, PHOTO_BOX = [-111.95, 40.45, -111.45, 40.75];   // W S E N
const MERC = 20037508.342789244;
// AWS Terrain Tiles (Terrarium), unchanged since 2017. S3 answers with no Cache-Control, so browsers
// refetched the same tile for each consumer; from here it is cached forever, in the browser and here.
const TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
async function elevationTile(request, z, x, y) {
  const n = 2 ** z;
  if (z > 15 || x >= n || y >= n) return new Response('Not found', { status: 404 });
  const cache = caches.default, key = new Request(new URL(`/dem/${z}/${x}/${y}.png`, request.url));
  const hit = await cache.match(key);
  if (hit) return hit;
  const r = await fetch(`${TERRARIUM}/${z}/${x}/${y}.png`);
  if (!r.ok) return new Response('Elevation unavailable', { status: r.status === 404 ? 404 : 502, headers: { 'cache-control': 'no-store' } });
  const res = new Response(r.body, { headers: { 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000, immutable', 'access-control-allow-origin': '*' } });
  await cache.put(key, res.clone());
  return res;
}

async function photoTile(request, z, x, y) {
  const n = 2 ** z, lon = (x + 0.5) / n * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 0.5) / n))) * 180 / Math.PI;
  if (z < PHOTO_Z[0] || z > PHOTO_Z[1] || lon < PHOTO_BOX[0] || lon > PHOTO_BOX[2] || lat < PHOTO_BOX[1] || lat > PHOTO_BOX[3]) return new Response('Not found', { status: 404 });
  const cache = caches.default, key = new Request(new URL(`/photo/${z}/${x}/${y}.jpg?px=${PHOTO_PX}`, request.url));
  const hit = await cache.match(key);
  if (hit) return hit;
  const w = 2 * MERC / n, bbox = [-MERC + x * w, MERC - (y + 1) * w, -MERC + (x + 1) * w, MERC - y * w].map(v => v.toFixed(2)).join(',');
  const r = await fetch(`${PHOTO}?bbox=${bbox}&bboxSR=3857&imageSR=3857&size=${PHOTO_PX},${PHOTO_PX}&format=jpg&compressionQuality=80&f=image`, { headers: UA });
  if (!r.ok || !(r.headers.get('content-type') || '').startsWith('image/')) return new Response('Photo unavailable', { status: 502, headers: { 'cache-control': 'no-store' } });
  const res = new Response(r.body, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=2592000, immutable' } });
  await cache.put(key, res.clone());
  return res;
}

// Open-Meteo for the forecast pages, when it doesn't answer a phone directly (forecast-data.js tries it
// first): Open-Meteo's free service limits each internet address, and a phone network or a busy home
// connection shares one address among many people. Each answer is kept 15 minutes in Cloudflare's
// cache, so everyone looking at the same resort shares one request. Only the resorts' own points.
const OM_UP = {
  forecast: 'https://api.open-meteo.com/v1/forecast',
  ensemble: 'https://ensemble-api.open-meteo.com/v1/ensemble',
  previous: 'https://previous-runs-api.open-meteo.com/v1/forecast',
};
const OM_MAX_AGE = 900;
async function openMeteo(request, url, kind) {
  const lat = +url.searchParams.get('latitude'), lon = +url.searchParams.get('longitude');
  // The resorts' points, and searched places (forecast?r=@lat,lon), which the pages write to three
  // decimals: that keeps the cache to one copy per place
  const resortPt = resortsCfg.resorts.some(r => Math.abs(r.point.lat - lat) < 0.001 && Math.abs(r.point.lon - lon) < 0.001);
  const spot = spotCoords(lat, lon);
  if (!resortPt && !(spot && spot.lat === lat && spot.lon === lon)) return new Response('Not found', { status: 404 });
  const cache = caches.default, key = new Request(url.toString());
  const hit = await cache.match(key);
  if (hit) return hit;
  let r;
  try { r = await fetch(`${OM_UP[kind]}?${url.searchParams}`, { headers: UA, signal: AbortSignal.timeout(20000) }); }
  catch (e) { return new Response(`Open-Meteo didn't answer: ${e.message || e}`, { status: 504, headers: { 'cache-control': 'no-store' } }); }
  if (!r.ok) return new Response(`${r.status} from Open-Meteo`, { status: 502, headers: { 'cache-control': 'no-store' } });
  const res = new Response(r.body, { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${OM_MAX_AGE}` } });
  await cache.put(key, res.clone());
  return res;
}

// Saves each answer in Cloudflare's cache for maxAge seconds; failures aren't cached
async function edgeCached(request, path, maxAge, make) {
  const cache = caches.default;
  const key = new Request(new URL(path, request.url));
  const hit = await cache.match(key);
  if (hit) return hit;
  let body;
  try { body = await make(); } catch (e) { return json({ error: String(e.message || e) }); }
  const res = json(body, maxAge);
  await cache.put(key, res.clone());
  return res;
}

// Alta's snow report, from the data alta.com/weather builds its page from (window.Alta): snow in the
// last 12 and 24 h, storm total, base depth and season total, the temperatures and wind at report
// time (base 8,560 ft, mid 9,662 ft, top of Collins 10,443 ft), Alta's road status, lifts and runs
// open, its daily snow history (new snow and water per day, the last 17 days), and the mid-mountain plot's last day
// hour by hour (new snow and water in each hour, ending at t, Alta's local time)
const ALTA_WEATHER = 'https://www.alta.com/weather';
async function altaReport() {
  const r = await fetch(ALTA_WEATHER, { headers: UA });
  if (!r.ok) throw new Error(`${r.status} from alta.com`);
  const html = await r.text();
  const i = html.indexOf('window.Alta =');
  if (i < 0) throw new Error('No report on alta.com/weather');
  const s = html.indexOf('{', i);
  const A = JSON.parse(html.slice(s, html.indexOf('</script>', s)).trim().replace(/;$/, ''));
  const c = A.conditions || {};
  const num = v => v == null || v === '' || isNaN(+v) ? null : +v;
  const road = (A.alerts || []).find(a => a.type === 'road-status' || /road/i.test(a.name || ''));
  return {
    at: c.dated_at || null,                       // Alta's local time, e.g. 2026-12-02 15:00:00
    last12: num(c.last12), last24: num(c.last24), storm: num(c.storm_total), base: num(c.base_depth), season: num(c.year_to_date),
    temp: { base: num(c.base_temp), mid: num(c.mid_temp), top: num(c.top_temp) },
    wind: { dir: num(c.wind_direction), mph: num(c.wind_speed) },
    sky: c.sky_cover || null,
    road: road ? { status: road.status || null, message: road.message ? String(road.message).replace(/<[^>]+>/g, '') : null } : null,
    lifts: A.operations?.lifts || null, runs: A.operations?.runs || null,
    history: (A.weather?.snowfall?.history || []).slice(-17).map(h => ({ date: h.reported_at, snow: num(h.new_snow), water: num(h.new_water) })),
    hourly: (A.weather?.observation?.weather || []).filter(o => o.location?.slug === 'mid_mountain' && /^\d{4}-\d\d-\d\d \d\d:00/.test(o.dated_at || ''))
      .map(o => ({ t: o.dated_at.slice(0, 16).replace(' ', 'T'), snow: num(o.snow), water: num(o.water), temp: num(o.temperature) })),
    url: ALTA_WEATHER,
  };
}

// For the iPhone widget, in one small reply: Alta's ski days (6 pm to 6 pm) from the one under way,
// built as the Alta page builds them (same models, nightly corrections and mid-mountain plot hours,
// minus the NWS grids, which only add their own line on the page), Alta's report and the Salt Lake
// avalanche rating
async function widgetData(env) {
  const models = MODELS.map(m => m.id).join(',');
  const [corrections, report, det, ens, avy] = await Promise.all([
    env.SCORE.get('corrections', 'json').catch(() => null),
    altaReport().catch(() => null),
    getForecast(omQuery({ hourly: HOURLY_VARS.join(','), models, past_days: 1 })),
    getJSON('https://ensemble-api.open-meteo.com/v1/ensemble?' + omQuery({ hourly: 'precipitation,temperature_2m', models: ENSEMBLES.map(e => e.id).join(','), past_days: 1 })).catch(() => null),
    avalanche(env).catch(() => null),
  ]);
  const b = build({ data: { calib, det, ens, corrections: corrections || {}, report } });
  const from = b.days.findIndex(d => d.date === skiDay(b.nowKey));
  const z = avy?.zone;
  return {
    at: new Date().toISOString(), today: b.today,
    days: b.days.slice(Math.max(0, from), Math.max(0, from) + 8)
      .map(d => ({ date: d.date, snow: round(d.snow, 1), water: round(d.water) })),
    report: report && { at: report.at, last24: report.last24, storm: report.storm, base: report.base, season: report.season },
    avy: z && { level: z.level ?? null, danger: z.danger || null, end: z.end || null, link: z.link || null, offSeason: !!z.offSeason },
  };
}

// When each cam picture was taken, from its Last-Modified header (the pictures themselves come
// straight from the cam hosts). A time ahead of the clock is a host with a wrong clock: dropped.
async function camTimes(r) {
  const imgs = r.cams?.images || [];
  const now = Date.now();
  const times = await Promise.all(imgs.map(async v => {
    try {
      // One byte is enough for the headers (HDRelay answers HEAD with an error)
      const res = await fetch(v.src, { headers: { ...UA, Range: 'bytes=0-0' } });
      res.body?.cancel();
      const t = Date.parse(res.headers.get('last-modified') || '');
      return res.ok && t && t <= now + 120e3 ? new Date(t).toISOString() : null;
    } catch { return null; }
  }));
  return { times, checked: new Date(now).toISOString() };
}

// Newest uploads of the resort's weather-video channel (resorts.json video), from YouTube's public feed
async function latestVideos(v) {
  const r = await fetch(`https://www.youtube.com/feeds/videos.xml?channel_id=${v.channel}`, { headers: UA });
  if (!r.ok) throw new Error(`${r.status} from YouTube`);
  const xml = await r.text();
  const tag = (e, t) => (e.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`)) || [])[1] || null;
  const unent = s => s && s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  const videos = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, 5).map(([, e]) => ({
    id: tag(e, 'yt:videoId'), title: unent(tag(e, 'title')), published: tag(e, 'published'),
  })).filter(x => x.id && /^[\w-]{11}$/.test(x.id));
  return { name: v.name, url: v.url, videos };
}

// ---------- avalanche ----------
// UAC Salt Lake zone danger from avalanche.org's public API (today's rating, travel advice, and the
// daily overall rating history), plus Hidden Peak wind history from KV for the wind-loading view.
// UAC's own feed (danger rose, problems, bottom line) needs an API token; avalanche.org only
// carries UAC's overall rating per day.
const AVY_ZONE = 'Salt Lake';
const WIND_LOADING_MPH = 15;   // Avalanche Canada: moderate winds, 25–40 km/h (~15–25 mph), build wind slabs best

// Alta's uphill-travel status, read off alta.com/uphill-travel (the page's own wording, plus its "Updated" stamp)
const ALTA_UPHILL = 'https://www.alta.com/uphill-travel';
async function uphillCached(request) {
  const cache = caches.default;
  const key = new Request(new URL('/api/uphill', request.url));
  const hit = await cache.match(key);
  if (hit) return hit;
  let body;
  try {
    const r = await fetch(ALTA_UPHILL, { headers: { 'User-Agent': 'ReallyOpenSnow (https://snow.jakebondar.com)' } });
    if (!r.ok) throw new Error(`${r.status} from alta.com`);
    const text = (await r.text()).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#0?39;|&rsquo;/g, "'").replace(/\s+/g, ' ');
    const status = text.match(/Alta Ski Area is (?:currently )?(open|closed) (?:to|for) Uphill Travel[^.]*\./i);
    const updated = text.match(/Updated\s+([0-9/]+\s*@?\s*[0-9:]+\s*[ap]m)/i);
    const road = text.match(/The Summer Road is[^.]*\./i);
    body = { status: status ? status[1].toLowerCase() : 'unknown', text: status?.[0] || null, updated: updated?.[1] || null,
             summerRoad: road?.[0] || null, url: ALTA_UPHILL, fetched: new Date().toISOString() };
  } catch (e) {
    return json({ status: 'unknown', error: String(e.message || e), url: ALTA_UPHILL });
  }
  const res = json(body, 1800);
  await cache.put(key, res.clone());
  return res;
}

async function avalancheCached(request, env, asOf) {
  const cache = caches.default;
  const key = new Request(new URL(`/api/avalanche${asOf ? '?asOf=' + asOf : ''}`, request.url));
  const hit = await cache.match(key);
  if (hit) return hit;
  let body;
  try { body = await avalanche(env, asOf); } catch (e) { return json({ error: String(e.message || e) }); }
  const res = json(body, 1800);
  await cache.put(key, res.clone());
  return res;
}

async function avalanche(env, asOf) {
  const today = dateOf(localKey(new Date()));
  const end = asOf && /^\d{4}-\d{2}-\d{2}$/.test(asOf) && asOf <= today ? asOf : today;
  const start = addDays(end, -30);
  const [layer, list] = await Promise.all([
    end === today ? getJSON('https://api.avalanche.org/v2/public/products/map-layer/UAC') : null,
    // date_end is exclusive
    getJSON(`https://api.avalanche.org/v2/public/products?avalanche_center_id=UAC&date_start=${start}&date_end=${addDays(end, 1)}`),
  ]);
  const byDate = {};
  for (const p of list || []) {
    if (p.product_type !== 'forecast' || !p.forecast_zone?.some(z => z.name === AVY_ZONE) || !p.start_date) continue;
    const date = dateOf(localKey(new Date(p.start_date)));
    if (date < start || date > end) continue;
    const prev = byDate[date];
    if (!prev || p.published_time > prev.published) {
      byDate[date] = { date, rating: p.danger_rating >= 1 && p.danger_rating <= 5 ? p.danger_rating : null, published: p.published_time, id: p.id };
    }
  }
  const history = [];
  for (let d = start; d <= end; d = addDays(d, 1)) history.push(byDate[d] || { date: d, rating: null });

  let zone = null;
  const f = layer?.features?.find(x => x.properties?.name === AVY_ZONE);
  if (f) {
    const p = f.properties;
    zone = {
      name: p.name, danger: p.danger, level: p.danger_level >= 1 ? p.danger_level : null, color: p.color,
      travelAdvice: p.travel_advice, link: p.link, start: p.start_date, end: p.end_date, offSeason: p.off_season,
      warning: p.warning?.product || null,
    };
  } else {
    const h = byDate[end];
    zone = { name: AVY_ZONE, level: h?.rating ?? null, link: 'https://utahavalanchecenter.org/forecast/salt-lake', historical: true };
  }

  // Hidden Peak: daily max wind, max gust, hours at or above the loading speed and their mean direction
  const wind = [];
  const days = history.map(h => h.date);
  const stored = await Promise.all(days.map(d => env.SCORE.get(`wind:${d}`, 'json')));
  days.forEach((d, i) => {
    const hrs = Object.values(stored[i] || {});
    if (!hrs.length) { wind.push({ date: d, hours: 0 }); return; }
    let x = 0, y = 0, loading = 0;
    for (const [ws, , wd] of hrs) {
      if (ws >= WIND_LOADING_MPH) {
        loading++;
        if (wd != null) { x += ws * Math.sin(wd * Math.PI / 180); y += ws * Math.cos(wd * Math.PI / 180); }
      }
    }
    wind.push({
      date: d, hours: hrs.length, loadingHours: loading,
      maxWs: round(Math.max(...hrs.map(h => h[0] ?? 0)), 0),
      maxGust: round(Math.max(...hrs.map(h => h[1] ?? 0)), 0) || null,
      loadingDir: x || y ? Math.round((Math.atan2(x, y) * 180 / Math.PI + 360) % 360) : null,
    });
  });

  return {
    asOf: end, zone, history, wind,
    sources: {
      danger: 'Utah Avalanche Center via avalanche.org public API',
      wind: 'NWS station HDP (Hidden Peak, 11,000 ft), saved nightly',
      windLoading: `${WIND_LOADING_MPH} mph+ (Avalanche Canada glossary, wind transport)`,
    },
  };
}

// The latest run of each model Open-Meteo has, for the forecast pages' "Where this comes from": the
// time the run started (UTC) and when Open-Meteo had it. GEM's first two days are its 2.5 km HRDPS.
const RUN_MODELS = { ncep_nbm_conus: 'NBM', ecmwf_ifs025: 'ECMWF', ncep_gfs013: 'GFS', cmc_gem_hrdps: 'GEM', ecmwf_ifs025_ensemble: 'ECMWF ensemble', ncep_gefs025: 'GFS ensemble' };
async function modelRuns() {
  const out = await Promise.all(Object.entries(RUN_MODELS).map(([id, name]) =>
    fetch(`https://api.open-meteo.com/data/${id}/static/meta.json`, { headers: UA, signal: AbortSignal.timeout(8000) })
      .then(r => r.ok ? r.json() : null)
      .then(d => [name, d?.last_run_initialisation_time ? { run: d.last_run_initialisation_time * 1000, ready: d.last_run_availability_time * 1000 } : null])
      .catch(() => [name, null])));
  return Object.fromEntries(out);
}

// A resort's local forecasters (data/resorts.json "local"): the latest post titles, dates and links from
// the free blogs' public feeds (Blogger JSON). Only feeds listed there are read; paid ones are only linked.
async function localPosts(local) {
  return Promise.all(local.map(async l => {
    const out = { name: l.name, by: l.by, url: l.url, paid: !!l.paid, posts: [] };
    if (!l.feed) return out;
    try {
      const r = await fetch(l.feed, { headers: UA, signal: AbortSignal.timeout(10000) });
      const d = await r.json();
      out.posts = (d.feed?.entry || []).slice(0, 3).map(e => ({
        title: String(e.title?.$t || '').slice(0, 200), date: e.published?.$t?.slice(0, 10) || null,
        url: e.link?.find(x => x.rel === 'alternate')?.href || l.url,
      }));
    } catch { /* the link still shows */ }
    return out;
  }));
}

// WPC's winter weather outlook: where there's at least a 10% / 40% / 70% chance of 4, 8 or 12 inches
// of snow, for each of the next three days (00Z to 00Z), from NOAA's map service as plain polygons
async function wpcSnow(day, inch) {
  const layer = (day - 1) * 5 + { 4: 1, 8: 2, 12: 3 }[inch];
  const url = `https://mapservices.weather.noaa.gov/vector/rest/services/precip/wpc_prob_winter_precip/MapServer/${layer}/query?where=1%3D1&outFields=outlook,dn,issue_time,start_time,end_time&f=geojson&geometryPrecision=3&outSR=4326`;
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`WPC: ${r.status}`);
  const d = await r.json();
  const f0 = d.features?.[0]?.properties;
  const utc = s => s ? s.replace(' ', 'T') + 'Z' : null;
  return {
    type: 'FeatureCollection', day, inch,
    issued: utc(f0?.issue_time), start: utc(f0?.start_time), end: utc(f0?.end_time),
    features: (d.features || []).map(f => ({ type: 'Feature', geometry: f.geometry, properties: { level: f.properties.dn } })),
  };
}

// The Snow stations layer: the saved SNOTEL readings (worker/snotel.js). A copy older than 12 hours,
// or none yet, is refreshed in the background (at most one refresh every 10 minutes); the page gets
// what's saved meanwhile.
async function snotelLatest(env, ctx) {
  const d = await env.SCORE.get('snotel:latest', 'json');
  if (!d || Date.now() - Date.parse(d.at) > 12 * 3600e3) {
    const busy = await env.SCORE.get('snotel:busy');
    if (!busy || Date.now() - +busy > 600e3) {
      await env.SCORE.put('snotel:busy', String(Date.now()));
      ctx?.waitUntil(refreshSnotel(env, UA).catch(() => {}));
    }
  }
  return json(d || { at: null, stations: [], pending: true }, d ? 900 : 0);
}

// ---------- the other resorts' Forecast Accuracy (water and snow; temperature and wind are Alta's) ----------
// rsnap:<resort>:<date>  the forecast made that morning (as the page draws it: the resort's calibration,
//                        NWS grid and ensembles), per day: water, snow, each model's raw water
// robs:<resort>:<date>   the resort's SNOTEL: water (precipitation gauge) and depth gain
const SCORED = ['snowbird', 'brighton', 'solitude', 'palisades'];
async function snapshotResort(env, id, today) {
  const r = RESORTS[id], tz = r.tz || TZ;
  const point = { ...r.point, elevM: Math.round(r.point.ft * 0.3048), tz };
  const models = MODELS.map(m => m.id).join(',');
  const [det, ens, nws] = await Promise.all([
    getForecast(omQuery({ hourly: HOURLY_VARS.join(','), models, forecast_days: 9 }, point)),
    getJSON('https://ensemble-api.open-meteo.com/v1/ensemble?' + omQuery({ hourly: 'precipitation,temperature_2m', models: ENSEMBLES.map(e => e.id).join(','), forecast_days: 9 }, point)).catch(() => null),
    r.nws ? getJSON(`https://api.weather.gov/gridpoints/${r.nws}`).then(d => d.properties).catch(() => null) : null,
  ]);
  const b = build({ data: { calib: CALIBS[id], det, ens, nws } });
  const byDate = f => {
    const out = {};
    for (const h of b.allHours) { const v = f(h); if (v != null) (out[dateOf(h.t)] ||= []).push(v); }
    return out;
  };
  const water = byDate(h => h.water), snow = byDate(h => h.snow);
  const raw = Object.fromEntries(MODELS.map(m => [m.id, byDate(h => h.per[m.id].water)]));
  const sum = a => a.reduce((s, v) => s + v, 0);
  const days = [];
  for (const lead of LEADS) {
    const d = addDays(today, lead);
    if ((water[d] || []).length < 24) continue;
    days.push({
      date: d, lead, water: round(sum(water[d])), snow: round(sum(snow[d] || []), 1),
      raw: Object.fromEntries(MODELS.map(m => [m.id, (raw[m.id][d] || []).length >= 24 ? round(sum(raw[m.id][d])) : null])),
    });
  }
  await env.SCORE.put(`rsnap:${id}:${today}`, JSON.stringify({ made: today, at: new Date().toISOString(), days, ensemble: !!ens }));
  return { days: days.length };
}
async function observedResort(env, id, today) {
  const t = RESORTS[id].snotel?.triplet;
  if (!t) return 'no SNOTEL';
  const d = await getJSON(`https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets=${t}`
    + `&elements=PREC,SNWD&duration=DAILY&beginDate=${addDays(today, -11)}&endDate=${addDays(today, -1)}`);
  const series = code => Object.fromEntries((d[0]?.data?.find(e => e.stationElement.elementCode === code)?.values || []).map(v => [v.date.slice(0, 10), v.value]));
  const P = series('PREC'), D = series('SNWD');
  const dates = Object.keys(P).sort();
  let n = 0;
  for (let i = 1; i < dates.length; i++) {
    const day = dates[i], prev = dates[i - 1];
    const w = P[day] != null && P[prev] != null ? P[day] - P[prev] : null;
    const g = D[day] != null && D[prev] != null ? D[day] - D[prev] : null;
    await env.SCORE.put(`robs:${id}:${day}`, JSON.stringify({ date: day, water: w != null && w >= 0 && w < 6 ? round(w) : null, depthGain: g == null ? null : Math.max(0, g) }));
    n++;
  }
  return { days: n };
}
