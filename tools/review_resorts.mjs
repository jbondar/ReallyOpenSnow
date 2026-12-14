// Review the snow forecast at every resort: replays each morning's forecast with the site's own code
// (snow.js, forecast-data.js, as backtest_snow.mjs does for Alta), the clock set back and fed with
// what each model forecast then (Open-Meteo Previous Runs) at the resort's own forecast point, and
// scores the days 1 and 3 ahead against what was measured on the same 6 pm-to-6 pm days.
//
// Measured:
//   every resort  its SNOTEL (data/resorts.json): water from the hourly precipitation gauge, and the
//                 depth's rise over the day (a floor for new snow: fresh snow settles as it falls)
//   Alta          also NWS co-op ALTA (420072, 8,710 ft) via ACIS, new snow and water at 6 pm
// Alta's mid-mountain plot (what Alta reports) dates its days differently, so it's scored by storm
// in the private forecast log rather than here.
//
// The replay uses today's code, so it scores the method as it stands, not what the site said then.
// Alta gets its nightly temperature correction (rollingTempBias, as live); the others have none, as live.
//
// Run:  node tools/review_resorts.mjs 2026-11-29 2026-12-12 [out.json]
// (first and last morning; the measurements must reach 3 days past the last)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [first, last, outPath] = process.argv.slice(2);
if (!first || !last) throw new Error('usage: node tools/review_resorts.mjs <first morning> <last morning> [out.json]');

const RealDate = Date;
let fakeNow = RealDate.now();
globalThis.Date = class extends RealDate {
  constructor(...a) { super(...(a.length ? a : [fakeNow])); }
  static now() { return fakeNow; }
};
await import(pathToFileURL(path.join(root, 'snow.js')));
await import(pathToFileURL(path.join(root, 'forecast-data.js')));
const { MODELS, ATWATER, TZ, build, leadOf, addDays, rollingTempBias, localKey } = globalThis;
const ids = MODELS.map(m => m.id);
const { resorts } = JSON.parse(fs.readFileSync(path.join(root, 'data/resorts.json'), 'utf8'));
const LEADS = [1, 3];

async function get(url, tries = 3) {
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'wasatch-bc-atlas review' }, signal: AbortSignal.timeout(90000) });
      if (r.ok) return r.json();
      if (i >= tries - 1) throw new Error(`${r.status} ${url.slice(0, 120)}`);
    } catch (e) { if (i >= tries - 1) throw e; }
    await new Promise(res => setTimeout(res, 5000));
  }
}
const end = addDays(last, 9);
const prevRuns = (pt, tz, v, unit) => get('https://previous-runs-api.open-meteo.com/v1/forecast?' + new URLSearchParams({
  latitude: pt.lat, longitude: pt.lon, elevation: pt.elevM, start_date: first, end_date: end, timezone: tz,
  hourly: [1, 2, 3, 4, 5, 6, 7].map(n => `${v}_previous_day${n}`).join(','), models: ids.join(','), ...unit,
}));

// SNOTEL hourly readings are in the station's standard time; the day is the 24 h to 6 pm
async function snotelDays(triplet) {
  const j = await get(`https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets=${triplet}`
    + `&elements=PREC,SNWD&duration=HOURLY&beginDate=${addDays(first, -1)}%2000:00&endDate=${addDays(last, 4)}%2023:00`, 2);
  const el = code => Object.fromEntries((j[0].data.find(e => e.stationElement.elementCode === code)?.values || [])
    .filter(v => v.value != null).map(v => [v.date.slice(0, 16), v.value]));
  const P = el('PREC'), D = el('SNWD');
  // depth sensors glitch (Brighton read +51" in an hour on 2026-12-12): drop readings that jump more
  // than 12" from the last kept one
  { let prev = null; for (const k of Object.keys(D).sort()) { if (prev != null && Math.abs(D[k] - prev) > 12) delete D[k]; else prev = D[k]; } }
  const at = (S, day, hh) => { for (const dh of [0, -1, 1, -2, 2]) { const k = `${day} ${String(hh + dh).padStart(2, '0')}:00`; if (S[k] != null) return S[k]; } return null; };
  const out = {};
  for (let d = first; d <= addDays(last, 3); d = addDays(d, 1)) {
    const p0 = at(P, addDays(d, -1), 18), p1 = at(P, d, 18), d0 = at(D, addDays(d, -1), 18);
    // depth: highest reading in the day less the reading at its start (settling makes it a floor)
    const inDay = Object.entries(D).filter(([k]) => (k > `${addDays(d, -1)} 18:00` && k <= `${d} 18:00`)).map(([, v]) => v);
    out[d] = {
      water: p0 != null && p1 != null ? Math.max(0, Math.round((p1 - p0) * 100) / 100) : null,
      depthRise: d0 != null && inDay.length ? Math.max(0, Math.max(...inDay) - d0) : null,
    };
  }
  return out;
}

const num = v => v === 'T' ? 0 : v == null || /[MS]/.test(v) ? null : parseFloat(v);
const coop = await get(`https://data.rcc-acis.org/StnData?sid=420072&elems=snow,pcpn&sdate=${first}&edate=${addDays(last, 3)}`);
const coopDays = Object.fromEntries(coop.data.map(([d, s, w]) => [d, { snow: num(s), water: num(w) }]));

// Alta's nightly temperature correction, rebuilt for each morning as the worker does
const rollStart = addDays(first, -16);
const [prevAtw, tobsData] = await Promise.all([
  get('https://previous-runs-api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude: ATWATER.lat, longitude: ATWATER.lon, elevation: ATWATER.elevM, start_date: rollStart, end_date: addDays(last, 3), timezone: 'GMT',
    hourly: [1, 2, 3, 4, 5, 6, 7].map(n => `temperature_2m_previous_day${n}`).join(','), models: ids.join(','), temperature_unit: 'fahrenheit',
  })),
  get('https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/data?stationTriplets=1308:UT:SNTL&elements=TOBS&duration=HOURLY'
    + `&beginDate=${rollStart}%2000:00&endDate=${addDays(last, 3)}%2001:00`),
]);
const tobsUtc = {};
{
  let prevV = null;
  for (const { date, value } of tobsData[0].data[0].values) {
    if (value == null || value <= -40 || value >= 85 || (prevV != null && Math.abs(value - prevV) > 15)) { if (value != null) prevV = value; continue; }
    prevV = value;
    tobsUtc[new RealDate(RealDate.parse(date.replace(' ', 'T') + ':00Z') + 7 * 3600e3).toISOString().slice(0, 13) + ':00'] = value;
  }
}

const r1 = v => v == null ? null : Math.round(v * 10) / 10;
const r2 = v => v == null ? null : Math.round(v * 100) / 100;
const report = { period: [first, last], resorts: {} };
for (const r of resorts) {
  const tz = r.tz || TZ;
  const pt = { ...r.point, elevM: Math.round(r.point.ft * 0.3048) };
  const calib = JSON.parse(fs.readFileSync(path.join(root, `data/${r.id}_calibration.json`), 'utf8'));
  const [precip, temp, flow, obs] = await Promise.all([
    prevRuns(pt, tz, 'precipitation', { precipitation_unit: 'inch' }),
    prevRuns(pt, tz, 'temperature_2m', { temperature_unit: 'fahrenheit' }),
    get('https://historical-forecast-api.open-meteo.com/v1/forecast?' + new URLSearchParams({
      latitude: pt.lat, longitude: pt.lon, start_date: first, end_date: end, timezone: tz,
      hourly: 'wind_direction_700hPa,wind_speed_700hPa,temperature_700hPa', models: 'gfs_global', temperature_unit: 'fahrenheit',
    })),
    snotelDays(r.snotel.triplet).catch(e => { console.error(`${r.id} SNOTEL: ${e.message}`); return {}; }),
  ]);
  const idx = Object.fromEntries(precip.hourly.time.map((t, i) => [t, i]));
  const detFor = made => {
    const startI = idx[`${made}T00:00`], nowI = idx[`${made}T06:00`];
    const hourly = { time: precip.hourly.time.slice(startI, startI + 24 * 9) };
    for (const m of ids) {
      hourly[`precipitation_${m}`] = hourly.time.map((t, j) => precip.hourly[`precipitation_previous_day${leadOf(startI + j - nowI)}_${m}`]?.[idx[t]] ?? null);
      hourly[`temperature_2m_${m}`] = hourly.time.map((t, j) => temp.hourly[`temperature_2m_previous_day${leadOf(startI + j - nowI)}_${m}`]?.[idx[t]] ?? null);
      hourly[`temperature_700hPa_${m}`] = hourly.time.map(t => flow.hourly.temperature_700hPa?.[idx[t]] ?? null);
    }
    hourly.wind_direction_700hPa_gfs_global = hourly.time.map(t => flow.hourly.wind_direction_700hPa[idx[t]] ?? null);
    hourly.wind_speed_700hPa_gfs_global = hourly.time.map(t => flow.hourly.wind_speed_700hPa[idx[t]] ?? null);
    return { hourly, hourly_units: {}, timezone: tz };
  };

  const days = {};
  for (let made = first; made <= last; made = addDays(made, 1)) {
    // 5:30 am Mountain (4:30 am Pacific): the morning forecast
    fakeNow = new RealDate(`${made}T12:30:00Z`).getTime();
    const corrections = r.id === 'alta' ? { temperature: { bias: rollingTempBias(prevAtw.hourly, tobsUtc, fakeNow) } } : undefined;
    const b = build({ data: { calib, corrections, det: detFor(made) } });
    for (const lead of LEADS) {
      const d = b.days[lead];
      if (!d) continue;
      const o = days[d.date] ||= { date: d.date, snotel: obs[d.date] || null, ...(r.id === 'alta' ? { coop: coopDays[d.date] || null } : {}) };
      o[`lead${lead}`] = { snow: r1(d.snow), water: r2(d.water), sector: d.sector };
    }
  }
  const rows = Object.values(days).sort((a, b) => a.date < b.date ? -1 : 1);
  // Totals over the days with a day-ahead forecast and a SNOTEL reading
  const tot = (lead, pick) => r2(rows.filter(x => x[`lead${lead}`] && x.snotel?.water != null).reduce((s, x) => s + (pick(x) ?? 0), 0));
  const sum = {};
  for (const lead of LEADS) {
    sum[`lead${lead}`] = {
      snow: tot(lead, x => x[`lead${lead}`].snow), water: tot(lead, x => x[`lead${lead}`].water),
      measuredWater: tot(lead, x => x.snotel.water), measuredDepthRise: tot(lead, x => x.snotel.depthRise),
      ...(r.id === 'alta' ? { coopSnow: tot(lead, x => x.coop?.snow), coopWater: tot(lead, x => x.coop?.water) } : {}),
    };
  }
  report.resorts[r.id] = { name: r.name, snotel: `${r.snotel.name} ${r.snotel.ft} ft`, point: `${r.point.ft} ft`, totals: sum, days: rows };
  console.error(`${r.id} done`);
}
if (outPath) fs.writeFileSync(outPath, JSON.stringify(report, null, 1));
for (const [id, x] of Object.entries(report.resorts)) {
  console.log(`\n${x.name} (point ${x.point}; SNOTEL ${x.snotel})`);
  console.log('date        1-day snow/water   3-day snow/water   SNOTEL water / depth rise' + (id === 'alta' ? '   co-op snow/water' : ''));
  for (const d of x.days) {
    const f = l => d[l] ? `${String(d[l].snow).padStart(5)}" ${String(d[l].water).padStart(5)} ${(d[l].sector || '').padEnd(2)}` : '      –         ';
    console.log(`${d.date}  ${f('lead1')}      ${f('lead3')}      ${String(d.snotel?.water ?? '–').padStart(5)} / ${String(d.snotel?.depthRise ?? '–').padStart(3)}"`
      + (id === 'alta' ? `      ${d.coop?.snow ?? '–'}" / ${d.coop?.water ?? '–'}` : ''));
  }
  console.log('totals', JSON.stringify(x.totals));
}
