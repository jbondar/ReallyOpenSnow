// Powder alerts: a phone that turned them on (forecast page, bell) is told when a place it chose shows
// at least its amount of new snow in the next 48 hours, in the same blend the forecast page draws.
// Checked by the morning job and again in the evening (POST /api/alerts, entrypoint in web-services).
//
// KV (binding SCORE): alert:<hash of the push endpoint> = { sub, places: [...], min, last: { id: { at, snow } } }

import { pushAllowed, sendPush, subKey, vapidKeys } from './push.js';

const MAX_SUBS = 500, MAX_PLACES = 20, PLACE_LIMIT = 120;
const SUBJECT = 'https://snow.jakebondar.com';
const AGAIN_H = 30;       // the same place isn't announced again within this, unless the total grows a lot

const str = (v, n) => typeof v === 'string' && v.length <= n ? v : null;

// What a phone sends; everything is checked, so a stored record is only ever these fields
export function cleanSubscription(body, resorts) {
  const sub = body?.sub;
  if (!pushAllowed(sub?.endpoint) || sub.endpoint.length > 1000) return { error: 'not a browser push subscription' };
  const p256dh = str(sub.keys?.p256dh, 200), auth = str(sub.keys?.auth, 100);
  if (!p256dh || !auth || !/^[\w-]+$/.test(p256dh + auth)) return { error: 'missing keys' };
  const min = Number(body.min);
  if (!(min >= 1 && min <= 36)) return { error: 'min must be 1 to 36 inches' };
  if (!Array.isArray(body.places) || body.places.length > MAX_PLACES) return { error: `up to ${MAX_PLACES} places` };
  const places = [];
  for (const p of body.places) {
    if (resorts[p?.id]) { places.push({ id: p.id }); continue; }
    const m = String(p?.id || '').match(/^@(-?\d{1,2}\.\d{3}),(-?\d{1,3}\.\d{3})$/);
    if (!m || +m[1] < 18 || +m[1] > 72 || +m[2] < -180 || +m[2] > -60) continue;
    const ft = Number(p.ft);
    let tz = str(p.tz, 40);
    try { if (tz) new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { tz = null; }
    places.push({
      id: p.id, lat: +m[1], lon: +m[2], name: (str(p.name, 80) || p.id).replace(/[\u0000-\u001f]/g, ''),
      ft: ft > 0 && ft < 21000 ? Math.round(ft) : null, tz, nws: /^[A-Z]{3}\/\d{1,3},\d{1,3}$/.test(p.nws || '') ? p.nws : null,
    });
  }
  return { sub: { endpoint: sub.endpoint, keys: { p256dh, auth } }, places, min };
}

export async function saveSubscription(env, clean) {
  const key = 'alert:' + (await subKey(clean.sub.endpoint)).slice(5);
  const old = await env.SCORE.get(key, 'json');
  if (!old) {
    const { keys } = await env.SCORE.list({ prefix: 'alert:', limit: MAX_SUBS });
    if (keys.length >= MAX_SUBS) return { error: 'too many subscriptions' };
  }
  if (!clean.places.length) { await env.SCORE.delete(key); return { ok: true, places: 0 }; }
  await env.SCORE.put(key, JSON.stringify({ ...clean, last: old?.last || {}, since: old?.since || new Date().toISOString() }));
  return { ok: true, places: clean.places.length, isNew: !old };
}

export async function dropSubscription(env, endpoint) {
  if (!pushAllowed(endpoint)) return { error: 'not a browser push subscription' };
  await env.SCORE.delete('alert:' + (await subKey(endpoint)).slice(5));
  return { ok: true };
}

export const confirmPush = (env, sub, n) => sendPush(env.SCORE, sub, {
  title: 'Powder alerts are on', body: `For ${n} place${n > 1 ? 's' : ''}. You'll hear from us when a storm is on the way.`, url: '/', tag: 'alerts-on',
}, SUBJECT);

export const publicKey = async env => (await vapidKeys(env.SCORE)).publicKey;

// New snow in the next 48 hours at a place, from the page's own blend (forecast-data.js build)
async function placeSnow(p, resorts, calibs) {
  const { omQuery, getForecast, getJSON, build, MODELS, ENSEMBLES, HOURLY_VARS, TZ } = globalThis;
  const r = resorts[p.id];
  const tz = r ? r.tz || TZ : p.tz || TZ;
  const point = r ? { ...r.point, elevM: Math.round(r.point.ft * 0.3048), tz }
    : { lat: p.lat, lon: p.lon, ...(p.ft ? { elevM: Math.round(p.ft * 0.3048), ft: p.ft } : {}), tz };
  const nwsId = r ? r.nws : p.nws;
  const [det, ens, nws] = await Promise.all([
    getForecast(omQuery({ hourly: HOURLY_VARS.join(','), models: MODELS.map(m => m.id).join(','), forecast_days: 4 }, point)),
    getJSON('https://ensemble-api.open-meteo.com/v1/ensemble?' + omQuery({ hourly: 'precipitation,temperature_2m', models: ENSEMBLES.map(e => e.id).join(','), forecast_days: 4 }, point)).catch(() => null),
    nwsId ? getJSON(`https://api.weather.gov/gridpoints/${nwsId}`).then(d => d.properties).catch(() => null) : null,
  ]);
  const b = build({ data: { calib: r ? calibs[p.id] : null, det, ens, nws } });
  // The 12-hour periods: the one we're in, then the next three (about 48 hours)
  const ps = b.periods.slice(0, 4);
  return { snow: ps.reduce((s, x) => s + (x.snow || 0), 0), periods: ps.map(x => ({ key: x.key, date: x.date, isDay: x.isDay, snow: x.snow || 0 })) };
}

const periodName = x => {
  const d = new Date(x.date + 'T12:00:00Z');
  const wd = d.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  return x.isDay ? wd : `${wd} night`;
};
const inches = v => v < 1 ? '<1"' : `${Math.round(v)}"`;

export async function powderAlerts(env, resorts, calibs) {
  const report = { subscriptions: 0, places: 0, sent: 0, gone: 0, failed: 0 };
  const subs = [];
  let cursor;
  do {
    const page = await env.SCORE.list({ prefix: 'alert:', cursor });
    for (const k of page.keys) { const v = await env.SCORE.get(k.name, 'json'); if (v) subs.push({ key: k.name, ...v }); }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  report.subscriptions = subs.length;
  if (!subs.length) return report;

  // Each place once, however many phones follow it
  const want = new Map();
  for (const s of subs) for (const p of s.places) if (!want.has(p.id) && want.size < PLACE_LIMIT) want.set(p.id, p);
  const snow = new Map();
  const ids = [...want.keys()];
  for (let i = 0; i < ids.length; i += 4) {   // four at a time: Open-Meteo's free tier is per address
    await Promise.all(ids.slice(i, i + 4).map(id => placeSnow(want.get(id), resorts, calibs).then(v => snow.set(id, v)).catch(() => {})));
  }
  report.places = snow.size;
  report.totals = Object.fromEntries([...snow].map(([id, v]) => [id, Math.round(v.snow * 10) / 10]));

  const now = Date.now();
  for (const s of subs) {
    const hits = [];
    for (const p of s.places) {
      const f = snow.get(p.id);
      if (!f || f.snow < s.min) continue;
      const last = s.last?.[p.id];
      if (last && now - Date.parse(last.at) < AGAIN_H * 3600e3 && f.snow < last.snow + Math.max(s.min / 2, 3)) continue;
      const name = resorts[p.id]?.name || p.name;
      const when = f.periods.filter(x => x.snow >= 0.5).map(x => `${periodName(x)} ${inches(x.snow)}`).join(', ');
      hits.push({ p, name, f, when });
    }
    if (!hits.length) continue;
    hits.sort((a, b) => b.f.snow - a.f.snow);
    const top = hits[0];
    const href = top.p.id.startsWith('@') ? `/forecast?r=${encodeURIComponent(top.p.id)}&n=${encodeURIComponent(top.name)}${top.p.ft ? `&ft=${top.p.ft}` : ''}` : `/forecast?r=${top.p.id}`;
    const msg = {
      title: `❄️ ${inches(top.f.snow)} at ${top.name} in the next 48 h`,
      body: [top.when, ...hits.slice(1, 4).map(h => `${h.name} ${inches(h.f.snow)}`)].filter(Boolean).join(' · '),
      url: href, tag: 'powder',
    };
    try {
      const status = await sendPush(env.SCORE, s.sub, msg, SUBJECT);
      if (status === 404 || status === 410) { await env.SCORE.delete(s.key); report.gone++; continue; }
      if (status >= 300) { report.failed++; continue; }
      report.sent++;
      const last = { ...(s.last || {}) };
      for (const h of hits) last[h.p.id] = { at: new Date(now).toISOString(), snow: Math.round(h.f.snow * 10) / 10 };
      const { key, ...rec } = s;
      await env.SCORE.put(key, JSON.stringify({ ...rec, last }));
    } catch { report.failed++; }
  }
  return report;
}
