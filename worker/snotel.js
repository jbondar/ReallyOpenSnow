// Every SNOTEL station's latest daily reading, for the map's Snow stations layer: snow depth, its change
// over 1 and 3 days, and snow water against the station's median for the date (USDA NRCS AWDB).
// AWDB answers about 150 stations a request in ~20 s, so the morning job collects them all and keeps
// the result in KV ('snotel:latest'); the page reads that.

const AWDB = 'https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1';
const BATCH = 100;

const day = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400e3).toISOString().slice(0, 10);
async function getJSON(url, UA, ms = 60000) {
  const r = await fetch(url, { headers: { ...UA, Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`AWDB ${r.status}`);
  return r.json();
}

export async function collectSnotel(UA) {
  // The plain list: AWDB's firewall has refused activeOnly and returnStationElements (403, 2026-12-18),
  // so closed stations (an end date before today) are dropped here
  const today = new Date().toISOString().slice(0, 10);
  const stations = (await getJSON(`${AWDB}/stations?stationTriplets=*:*:SNTL`, UA)).filter(s => !s.endDate || s.endDate.slice(0, 10) >= today);
  const meta = new Map(stations.map(s => [s.stationTriplet, s]));
  const triplets = [...meta.keys()];
  const end = new Date().toISOString().slice(0, 10), begin = day(end, -5);
  const out = [];
  let failed = 0;
  const batches = [];
  for (let i = 0; i < triplets.length; i += BATCH) batches.push(triplets.slice(i, i + BATCH));
  // Three at a time: polite to USDA, and the whole set in a minute or two
  for (let i = 0; i < batches.length; i += 3) {
    await Promise.all(batches.slice(i, i + 3).map(async b => {
      // AWDB sometimes doesn't answer a batch in time: one more try
      const url = `${AWDB}/data?stationTriplets=${b.join(',')}&elements=SNWD,WTEQ&duration=DAILY&beginDate=${begin}&endDate=${end}&centralTendencyType=MEDIAN&returnFlags=false`;
      let data;
      try { data = await getJSON(url, UA, 90000); } catch {
        try { data = await getJSON(url, UA, 90000); } catch { failed += b.length; return; }
      }
      for (const s of data) {
        const m = meta.get(s.stationTriplet);
        if (!m) continue;
        const series = code => (s.data || []).find(x => x.stationElement?.elementCode === code)?.values?.filter(v => v.value != null) || [];
        const sd = series('SNWD'), we = series('WTEQ');
        const last = sd.at(-1), lastWe = we.at(-1);
        if (!last && !lastWe) continue;
        const at = d => sd.find(v => v.date === d)?.value;
        const change = n => last && at(day(last.date, -n)) != null ? last.value - at(day(last.date, -n)) : null;
        out.push({
          t: s.stationTriplet, n: m.name, lat: +m.latitude.toFixed(4), lon: +m.longitude.toFixed(4), ft: Math.round(m.elevation), st: m.stateCode,
          date: (last || lastWe).date, d: last?.value ?? null, d1: change(1), d3: change(3),
          swe: lastWe?.value ?? null, med: lastWe?.median ?? null,
        });
      }
    }));
  }
  if (!out.length) throw new Error('no SNOTEL readings');
  return { at: new Date().toISOString(), stations: out, failed };
}

export async function refreshSnotel(env, UA) {
  const d = await collectSnotel(UA);
  await env.SCORE.put('snotel:latest', JSON.stringify(d));
  return { stations: d.stations.length, failed: d.failed };
}
