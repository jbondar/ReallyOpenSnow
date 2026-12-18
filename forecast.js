// Snow forecast page, for a resort (forecast.html?r=alta|snowbird|…) or any searched place, a spot
// (forecast.html?r=@lat,lon, search.js): renders the summary, day/night, cams, hourly, model and
// observed views. Data and maths come from forecast-data.js. A spot has no cams, trail map or
// calibration, and its SNOTEL is the nearest station within 40 km, if any.

// ---------- shared bits ----------
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const r0 = v => v == null ? '–' : Math.round(v).toString();
const in2 = v => v == null ? '–' : v.toFixed(2);
const isPowder = v => v != null && v >= POWDER_IN - 0.5;
const ft = v => Math.round(v).toLocaleString('en-US');
const RESORT_ID = new URLSearchParams(location.search).get('r') || 'alta';
let R = null;   // this page's resort, from data/resorts.json
const wind = (dir, spd) => spd == null ? '–' : `${SNOW.compass(dir)}${Math.round(spd)}`;
// Colour ramp for precip chance and snow cells (one hue, light to dark)
const chanceBg = c => c == null || c < 5 ? '' : `background: color-mix(in oklab, var(--s1) ${Math.round(c * 0.55)}%, transparent)`;

// ---------- renderers ----------
// Next 15 days (snowbars.js)
function renderSummary(b, res) {
  $('summary').innerHTML = next15(b, pastDays(res, b));
  $('legend').innerHTML = snowLegend();
  fitStrips();
}

// Day & night as a table you swipe sideways, one column per 12 hours under its date, with the row
// names pinned on the left: the snow as a bar under its likely range, what decides it, then
// weather, temperature and wind
function renderPeriods(b) {
  const ps = b.periods;
  const max = Math.max(2, ...ps.map(p => p.snow || 0));
  const lvl = p => p.snowLevel != null ? ft(Math.round(p.snowLevel / 100) * 100)
    : p.fz != null ? `<span title="Freezing level (models); NWS snow level runs out after ~7 days">${ft(Math.round(p.fz / 100) * 100)}<sup>FzL</sup></span>` : '–';
  const d0 = i => i === 0 || ps[i - 1].date !== ps[i].date ? ' class="d0"' : '';   // first column of a day draws the day's line
  const row = (label, unit, f, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}><th scope="row">${label}${unit ? ` <small>${unit}</small>` : ''}</th>${ps.map((p, i) => `<td${d0(i)}>${f(p)}</td>`).join('')}</tr>`;
  const snow = p => {
    const type = precipType(p), rain = type === 'rain' && (p.water || 0) >= 0.01;
    const hi = likelyRange(p)?.[1] ?? p.snow ?? 0, cls = rain ? 'rain' : snowClass(p);
    const txt = rain ? 'Rain' : hi >= 0.5 ? rangeText(p) : (p.snow || 0) > 0.05 ? 'T' : '0';
    return `<div class="dn-snow"><span class="${hi >= 0.5 || rain ? 'c-' + cls : 'zero'}" title="${PTYPE_NAME[type]}">${txt}</span><i class="t-${cls}" style="height:${rain ? 0 : Math.min(100, 100 * (p.snow || 0) / max)}%"></i></div>`;
  };
  const days = [];
  ps.forEach(p => { const g = days.at(-1); if (g && g.date === p.date) g.n++; else days.push({ date: p.date, n: 1 }); });
  $('periods').innerHTML = `<div class="dn-wrap"><table class="dn">
    <thead><tr><th></th>${days.map(g => `<th colspan="${g.n}" class="d0">${g.date === b.today ? 'Today' : `${dow(g.date)} <b>${dom(g.date)}</b>`}</th>`).join('')}</tr>
      <tr class="pn"><th></th>${ps.map((p, i) => `<th${d0(i)}>${p.isDay ? 'Day' : 'Night'}</th>`).join('')}</tr></thead>
    <tbody>
      ${row('Snow', 'in', snow, 'snowrow')}
      ${row('Ratio', '', p => p.slr ? `${Math.round(p.slr)}:1` : '–')}
      ${row('Snow level', 'ft', lvl)}
      ${row('Chance', '%', p => p.chance == null ? '–' : Math.round(p.chance))}
      ${row('Water', 'in', p => in2(p.water))}
      ${row('Weather', '', p => wxIcon(p) || '', 'sec')}
      ${row('Temp', '°F', p => `<b>${r0(p.tempF)}</b>`)}
      ${row('Feels like', '°F', p => r0(p.app))}
      ${row('Wind', 'mph', p => wind(p.wd, p.ws), 'sec')}
      ${row('Gusts', 'mph', p => r0(p.wg))}
    </tbody></table></div>`;
}

// Hourly: one day at a time (chips pick the day; Today is the next 24 hours). Its snow, high, low
// and top gust up top, then the hours as columns you swipe through: weather, a temperature line,
// snow bars, wind (arrow, speed, gust), chance and snow level. Row names stay pinned on the left.
let hourlyDay = null;
const HX_W = 46;   // px per hour column
function renderHourly(b) {
  const days = b.days.map(d => d.date);
  if (!hourlyDay || !days.includes(hourlyDay)) hourlyDay = b.today;
  $('jump').innerHTML = days.map(d => `<button role="tab" data-day="${d}" aria-selected="${d === hourlyDay}">${d === b.today ? 'Today' : dow(d) + ' ' + dom(d)}</button>`).join('');
  $('hourly-day').textContent = hourlyDay === b.today ? 'Next 24 h' : `${dow(hourlyDay)} ${dom(hourlyDay)}`;
  const hs = hourlyDay === b.today ? b.hours.filter(h => h.t >= b.nowKey).slice(0, 24) : b.hours.filter(h => dateOf(h.t) === hourlyDay);
  if (!hs.length) { $('hourly').innerHTML = '<p class="muted">No hourly data for this day.</p>'; centreJump(); return; }

  const temps = hs.map(h => h.tempF).filter(v => v != null), gusts = hs.map(h => h.wg).filter(v => v != null);
  const snowTot = hs.reduce((s, h) => s + (h.snow || 0), 0);
  const tile = (v, l, cls = '') => `<div${cls ? ` class="${cls}"` : ''}><b>${v}</b><span>${l}</span></div>`;
  const top = `<div class="nx-tiles hx-tiles">${tile(snowTot >= 0.05 ? `${snowTot < 0.95 ? snowTot.toFixed(1) : Math.round(snowTot)}"` : '0"', 'Snow', snowTot >= POWDER_IN - 0.5 ? 'pow' : 'snow')}${temps.length ? tile(`${Math.round(Math.max(...temps))}°`, 'High', 'hi') + tile(`${Math.round(Math.min(...temps))}°`, 'Low', 'lo') : ''}${gusts.length ? tile(Math.round(Math.max(...gusts)), 'Gusts', 'gust') : ''}</div>`;

  const n = hs.length, W = n * HX_W, cx = i => i * HX_W + HX_W / 2;
  const cols = f => hs.map((h, i) => `<div class="hx-c">${f(h, i)}</div>`).join('');
  const row = (title, cls, body) => `<div class="hx-t">${title}</div><div class="hx-r ${cls}">${body}</div>`;

  // temperature: a line through every hour, warm colour above freezing and cold below
  const tv = hs.map(h => h.tempF);
  const known = tv.filter(v => v != null);
  let tempRow = '';
  if (known.length) {
    const lo = Math.min(...known) - 2, hi = Math.max(...known) + 2, H = 66, T = 18, B = H - 6;
    const y = v => T + (B - T) * (hi - v) / Math.max(1, hi - lo);
    const pts = tv.map((v, i) => v == null ? null : [cx(i), y(v)]);
    let d = '', pen = false;
    pts.forEach(p => { if (!p) { pen = false; return; } d += `${pen ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`; pen = true; });
    const fz = y(32), off = Math.max(0, Math.min(1, (fz - T) / (B - T)));
    tempRow = `<svg class="hx-temp" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
      <defs><linearGradient id="hx-tg" gradientUnits="userSpaceOnUse" x1="0" y1="${T}" x2="0" y2="${B}"><stop offset="0" stop-color="#ffb067"/><stop offset="${off}" stop-color="#ffb067"/><stop offset="${off}" stop-color="#7cc0ff"/><stop offset="1" stop-color="#7cc0ff"/></linearGradient></defs>
      ${lo < 32 && hi > 32 ? `<line x1="0" x2="${W}" y1="${fz}" y2="${fz}" class="fz"/>` : ''}
      <path d="${d}" class="tl-line"/>
      ${pts.map((p, i) => p ? `<circle cx="${p[0]}" cy="${p[1].toFixed(1)}" r="2.6" class="${tv[i] > 32 ? 'w' : 'c'}"/><text x="${p[0]}" y="${(p[1] - 7).toFixed(1)}">${Math.round(tv[i])}°</text>` : '').join('')}
    </svg>`;
  }

  // snow: bars to the day's biggest hour (at least 0.3" tall), rain as green
  const smax = Math.max(0.3, ...hs.map(h => h.snow || 0));
  const snowCell = h => {
    const v = h.snow || 0, type = precipType(h), rain = type === 'rain' && (h.water || 0) >= 0.01;
    const lab = rain && v < 0.05 ? 'R' : v >= 0.05 ? v.toFixed(1) : '';
    return `<span class="${lab ? '' : 'zero'}">${lab || '·'}</span><i class="t-${rain ? 'rain' : snowClass(h)}" style="height:${rain && v < 0.05 ? 12 : v >= 0.05 ? Math.max(8, 100 * v / smax) : 0}%"></i>`;
  };
  // wind: arrow pointing where it blows, speed, gust; a red-flag speed (avalanche.js FLAGS) lights up
  const windCell = h => h.ws == null ? '–' : `<i style="transform:rotate(${(h.wd ?? 0) + 180}deg)"${h.wd == null ? ' hidden' : ''}>${ICON.arrow}</i><b>${Math.round(h.ws)}</b><small>${h.wg != null ? 'g' + Math.round(h.wg) : ''}</small>`;
  const hasLvl = hs.some(h => h.snowLevel != null);
  const lvlCell = h => { const v = hasLvl ? h.snowLevel : h.fz; return v == null ? '–' : `${(Math.round(v / 100) / 10).toFixed(1)}k`; };

  $('hourly').innerHTML = top + `<div class="st-scroll hx"><div class="hx-track" style="width:${W}px">
    <div class="hx-r hx-time">${cols((h, i) => i === 0 && h.t === b.nowKey ? '<b>Now</b>' : hourOf(h.t) === 0 && i ? `<b>${dow(dateOf(h.t))}</b>` : hourLabel(hourOf(h.t)))}</div>
    <div class="hx-r hx-wx">${cols(h => wxIcon({ ...h, isDay: hourOf(h.t) >= 7 && hourOf(h.t) < 19 }) || '')}</div>
    ${tempRow ? row('Temp °F', 'hx-tr', tempRow) : ''}
    ${row('Snow in', 'hx-snow', cols(snowCell))}
    ${row('Wind mph', 'hx-wind', hs.map(h => `<div class="hx-c${(h.ws || 0) >= FLAGS.windMph ? ' hot' : ''}">${windCell(h)}</div>`).join(''))}
    ${row('Chance %', 'hx-pc', cols(h => h.chance == null ? '–' : `<span style="${chanceBg(h.chance)}">${Math.round(h.chance)}</span>`))}
    ${row(hasLvl ? 'Snow level ft' : 'Freezing level ft', 'hx-lvl', cols(lvlCell))}
  </div></div>`;
  $('hourly').querySelector('.hx').scrollLeft = 0;
  fitStrips();
  centreJump();
}
// Centre the chosen day in the picker by scrolling the picker sideways only; scrollIntoView
// also scrolled the page. Runs again when the Hourly tab opens (a hidden picker has no width)
function centreJump() {
  const jump = $('jump'), sel = jump.querySelector('[aria-selected="true"]');
  if (sel) { const r = sel.getBoundingClientRect(), jr = jump.getBoundingClientRect(); jump.scrollLeft += r.left - jr.left - (jr.width - r.width) / 2; }
}

function renderModels(b) {
  const lastDay = b.days.length;
  const rows = MODELS.map(m => {
    const vals = b.days.map(d => d.byModel[m.id]);
    const tot = vals.reduce((s, v) => s + (v || 0), 0);
    const ends = vals.findIndex(v => v == null);
    return `<tr><th><i class="key" style="background:${m.color}"></i>${m.name}</th>
      ${vals.map(v => `<td class="${isPowder(v) ? 'pw' : ''}">${v == null ? '<span class="muted">·</span>' : v < 0.05 ? '0' : v.toFixed(1)}</td>`).join('')}
      <td class="tot">${Math.round(tot)}"${ends >= 0 ? `<small> to day ${ends}</small>` : ''}</td></tr>`;
  });
  const nwsTot = b.days.reduce((s, d) => s + (d.nws || 0), 0);
  rows.push(`<tr><th><i class="key" style="background:var(--s7)"></i>NWS</th>
    ${b.days.map(d => `<td>${d.nws == null ? '<span class="muted">·</span>' : d.nws < 0.05 ? '0' : d.nws.toFixed(1)}</td>`).join('')}<td class="tot">${Math.round(nwsTot)}"</td></tr>`);
  rows.push(`<tr class="ensrow"><th>Ensemble median</th>
    ${b.days.map(d => `<td>${d.ens ? d.ens.p50.toFixed(1) : '·'}</td>`).join('')}<td class="tot">${Math.round(b.days.reduce((s, d) => s + (d.ens?.p50 || 0), 0))}"</td></tr>`);
  rows.push(`<tr class="ensrow"><th>Storm flow</th>${b.days.map(d => `<td>${d.sector ? (d.sector === 'other' ? '·' : d.sector) : '·'}</td>`).join('')}<td></td></tr>`);
  rows.push(`<tr class="blendrow"><th>${esc(R.name)} blend</th>${b.days.map(d => `<td class="${isPowder(d.snow) ? 'pw' : ''}">${d.snow == null ? '·' : d.snow.toFixed(1)}</td>`).join('')}
    <td class="tot">${Math.round(b.days.reduce((s, d) => s + (d.snow || 0), 0))}"</td></tr>`);
  $('models').innerHTML = `<table class="mtable"><thead><tr><th>Snow by day</th>
    ${b.days.map(d => `<th>${dow(d.date)[0]}<small>${dom(d.date)}</small></th>`).join('')}<th>${lastDay} days</th></tr></thead><tbody>${rows.join('')}</tbody></table>`;
  renderCumulative(b);
}

// Redraw the models chart when its width changes (turning the phone, resizing the window)
let cumB = null;
if ('ResizeObserver' in window) { let w0 = 0; new ResizeObserver(([e]) => { const w = Math.round(e.contentRect.width); if (cumB && Math.abs(w - w0) > 2) { w0 = w; renderCumulative(cumB); } }).observe($('cumulative')); }
function renderCumulative(b) {
  cumB = b;
  const W = Math.max(280, Math.round($('cumulative').clientWidth) || 720), H = W < 500 ? 210 : 240, L = 34, R = 76, T = 12, B = 26;
  const n = b.days.length;
  const every = Math.max(2, Math.ceil(26 / ((W - L - R) / n)));   // a day label every 2nd or 3rd day, never touching
  const series = MODELS.map(m => {
    let s = 0; const pts = [];
    b.days.forEach((d, i) => { if (d.byModel[m.id] == null) return; s += d.byModel[m.id]; pts.push([i + 1, s]); });
    return { ...m, pts: [[0, 0], ...pts] };
  });
  let bs = 0; const blend = [[0, 0], ...b.days.map((d, i) => [i + 1, bs += d.snow || 0])];
  // Ensemble band: 10th–90th percentile of each run's running total
  const band = [[0, 0, 0], ...b.days.map((d, i) => d.cum && [i + 1, d.cum.p10, d.cum.p90]).filter(Boolean)];
  const hi = band.at(-1)[2];
  const ymax = Math.max(6, ...series.flatMap(s => s.pts.map(p => p[1])), bs, hi) * 1.08;
  const x = i => L + (W - L - R) * i / n, y = v => T + (H - T - B) * (1 - v / ymax);
  const path = pts => pts.map((p, i) => `${i ? 'L' : 'M'}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join('');
  const step = ymax > 60 ? 20 : ymax > 30 ? 10 : 5;
  const grid = []; for (let v = 0; v <= ymax; v += step) grid.push(v);
  const bandPath = band.length > 1 ? `M${band.map(p => `${x(p[0])},${y(p[2])}`).join('L')}L${band.slice().reverse().map(p => `${x(p[0])},${y(p[1])}`).join('L')}Z` : '';
  // Labels in a column at the right edge, level with each line's end and nudged apart so they don't collide
  // (NBM stops a few days early, so a label at its own end would sit on the other lines)
  const ends = [...series.map(s => ({ name: s.name, color: s.color, v: s.pts.at(-1)[1], i: s.pts.at(-1)[0] })), { name: 'Blend', color: 'var(--text)', v: bs, i: n }]
    .sort((a, b2) => b2.v - a.v);
  let lastY = -Infinity;
  ends.forEach(e => { e.y = Math.max(y(e.v), lastY + 13); lastY = e.y; });
  $('cumulative').innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Cumulative snow by model over ${n} days">
    ${grid.map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 3}" class="ax" text-anchor="end">${v}"</text>`).join('')}
    ${b.days.map((d, i) => (i % every === 0) ? `<text x="${x(i + 0.5)}" y="${H - 8}" class="ax" text-anchor="middle">${dow(d.date)[0]}${dom(d.date)}</text>` : '').join('')}
    ${bandPath ? `<path d="${bandPath}" class="band"/>` : ''}
    ${series.map(s => `<path d="${path(s.pts)}" fill="none" stroke="${s.color}" stroke-width="2"/>`).join('')}
    <path d="${path(blend)}" fill="none" stroke="var(--text)" stroke-width="3"/>
    ${ends.map(e => `<text x="${W - R + 6}" y="${e.y + 4}" class="lbl" fill="${e.color}">${e.name} ${Math.round(e.v)}"</text>`).join('')}
    <line id="cross" x1="0" x2="0" y1="${T}" y2="${H - B}" class="cross" visibility="hidden"/>
    <rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent" id="cum-hit"/>
  </svg>`;
  const svg = $('cumulative').querySelector('svg'), cross = svg.querySelector('#cross');
  svg.querySelector('#cum-hit').addEventListener('pointermove', ev => {
    const pt = svg.createSVGPoint(); pt.x = ev.clientX; pt.y = ev.clientY;
    const p = pt.matrixTransform(svg.getScreenCTM().inverse());
    const i = Math.max(1, Math.min(n, Math.round((p.x - L) / ((W - L - R) / n))));
    cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); cross.setAttribute('visibility', 'visible');
    const d = b.days[i - 1];
    const at = s => { const q = s.pts.find(pp => pp[0] === i); return q ? Math.round(q[1]) + '"' : '–'; };
    const bd = band.find(q => q[0] === i);
    showTip(ev, `<b>Through ${dow(d.date)} ${dom(d.date)}</b><br>Blend ${Math.round(blend[i][1])}"<br>${series.map(s => `<span style="color:${s.color}">■</span> ${s.name} ${at(s)}`).join('<br>')}${bd ? `<br><span class="muted">Ensemble 10–90% ${Math.round(bd[1])}–${Math.round(bd[2])}"</span>` : ''}`);
  });
  svg.querySelector('#cum-hit').addEventListener('pointerleave', () => { cross.setAttribute('visibility', 'hidden'); hideTip(); });
}

function renderObserved(data) {
  const el = $('observed');
  if (R.spot && !R.snotel) { el.innerHTML = '<p class="muted">No SNOTEL station within 40 km of this place.</p>'; return; }
  const d = data.snotel?.[0]?.data;
  if (!d) { el.innerHTML = '<p class="muted">SNOTEL data unavailable right now.</p>'; return; }
  // A spot's station is wherever the nearest one is: say which, how high and how far
  const from = R.spot ? `<p class="muted obs-from">${esc(R.snotel.name)} SNOTEL · ${ft(R.snotel.ft)} ft · ${R.snotel.km} km away</p>` : '';
  const series = code => (d.find(e => e.stationElement.elementCode === code)?.values || []);
  const depth = series('SNWD'), swe = series('WTEQ'), prec = series('PREC'), tobs = series('TOBS');
  const byDate = arr => Object.fromEntries(arr.map(v => [v.date.slice(0, 10), v.value]));
  const D = byDate(depth), P = byDate(prec), T = byDate(tobs), S = byDate(swe);
  // Season vs normal: the latest reading against the station's median for that date
  const vsMedian = arr => {
    const v = arr.filter(x => x.value != null).at(-1);
    if (!v) return '';
    // A station needs a long record for a median (Atwater, from 2022, has none yet)
    return v.median > 0 ? `<small class="vs ${v.value >= v.median ? 'up' : 'down'}">${Math.round(100 * v.value / v.median)}% of median</small>` : '<small class="vs">no median yet</small>';
  };
  const dates = Object.keys(D).sort();
  const daily = dates.slice(1).map((dt, i) => {
    const prev = dates[i];
    const dd = D[dt] != null && D[prev] != null ? D[dt] - D[prev] : null;
    const pw = P[dt] != null && P[prev] != null ? P[dt] - P[prev] : null;
    return { date: dt, depth: D[dt], gain: dd != null && dd > 0 ? dd : 0, change: dd, water: pw != null && pw >= 0 && pw < 6 ? pw : null, temp: T[dt] };
  });
  const last = daily.slice(-15);
  const sums = [[0, 5], [5, 10], [10, 15]].map(([a, z]) => last.slice(-z, a ? -a : undefined));
  const latest = daily.at(-1);
  const max = Math.max(4, ...last.map(x => x.gain));
  el.innerHTML = `${from}
    <div class="obs-tiles">
      <div class="tile"><b>${latest?.depth ?? '–'}"</b><span>Snow depth</span></div>
      <div class="tile"><b>${latest?.change == null ? '–' : (latest.change > 0 ? '+' : '') + latest.change + '"'}</b><span>24 h change</span></div>
      <div class="tile"><b>${S[dates.at(-1)] ?? '–'}"</b><span>Snow water</span>${vsMedian(swe)}</div>
      <div class="tile"><b>${P[dates.at(-1)] ?? '–'}"</b><span>Season precip</span>${vsMedian(prec)}</div>
    </div>
    <div class="obs-groups">${['Last 5 days', '6–10 days ago', '11–15 days ago'].map((lbl, i) => {
      const g = sums[i];
      return `<div><span>${lbl}</span><b>${g.reduce((s, x) => s + x.gain, 0)}"</b><small>${g.reduce((s, x) => s + (x.water || 0), 0).toFixed(2)}" water</small></div>`;
    }).join('')}</div>
    <div class="bars obs">${last.map(x => `<div class="bar" data-tip="${esc(`${dow(x.date)} ${dom(x.date)}: depth ${x.depth ?? '–'}" (${x.change == null ? '–' : (x.change > 0 ? '+' : '') + x.change}") · water ${x.water == null ? '–' : x.water.toFixed(2)}" · ${x.temp ?? '–'}°F`)}">
      <div class="area"><i style="height:${Math.max(2, 100 * x.gain / max)}%">${x.gain ? `<span class="bv">${x.gain}</span>` : ''}</i></div><span class="bd">${dow(x.date)[0]}<br>${dom(x.date)}</span></div>`).join('')}</div>
  `;
}

const NWS_OFFICE = { SLC: 'Salt Lake City', REV: 'Reno', STO: 'Sacramento', HNX: 'Hanford', MTR: 'San Francisco', EKA: 'Eureka', LOX: 'Los Angeles', SGX: 'San Diego', VEF: 'Las Vegas',
  MFR: 'Medford', PQR: 'Portland', PDT: 'Pendleton', SEW: 'Seattle', OTX: 'Spokane', BOI: 'Boise', PIH: 'Pocatello', MSO: 'Missoula', TFX: 'Great Falls', BYZ: 'Billings',
  RIW: 'Riverton', CYS: 'Cheyenne', BOU: 'Denver/Boulder', GJT: 'Grand Junction', PUB: 'Pueblo', ABQ: 'Albuquerque', FGZ: 'Flagstaff', LKN: 'Elko', AFC: 'Anchorage' };
function renderNws(data) {
  const al = (data.alerts?.features || []).filter(f => !SNOW_ALERT.test(f.properties.event));   // winter storm alerts are left out
  const until = t => t ? ` <span class="muted">until ${new Date(t).toLocaleString('en-US', { timeZone: R.tz, weekday: 'short', hour: 'numeric', minute: '2-digit' })}</span>` : '';
  $('alerts').innerHTML = al.map(({ properties: a }) => `<details class="alert"><summary><b>${esc(a.event)}</b>${until(a.ends || a.expires)}</summary>${a.description ? `<p>${esc(a.description)}</p>` : ''}<small>${esc(a.senderName || 'NWS')}</small></details>`).join('');
  const afd = data.afd?.productText;
  if (!afd) { $('afd').innerHTML = '<p class="muted">Forecast discussion unavailable.</p>'; return; }
  // Lead with the key messages / synopsis, then the full text
  const m = afd.match(/\.(KEY MESSAGES|SYNOPSIS)\.\.\.([\s\S]*?)(?=\n&&|\n\.[A-Z /]+\.\.\.)/);
  const issued = new Date(data.afd.issuanceTime).toLocaleString('en-US', { timeZone: R.tz, weekday: 'short', hour: 'numeric', minute: '2-digit' });
  $('afd').innerHTML = `${m ? `<p class="afd-lead"><b>${m[1] === 'KEY MESSAGES' ? 'Key messages' : 'Synopsis'}</b> <span class="muted">· NWS ${NWS_OFFICE[R.nws.split('/')[0]] || R.nws.split('/')[0]}, ${issued}</span></p><pre>${esc(m[2].trim())}</pre>` : ''}
    <details><summary>Full forecast discussion</summary><pre>${esc(afd)}</pre></details>`;
}


// Weather video (Alta): the channel's newest upload as a still frame that starts YouTube's player
// when tapped
function renderVideo(v) {
  const x = v.videos?.[0];
  $('s-video').hidden = !x;
  if (!x) return;
  const name = new RegExp(`,?\\s*(?:meteorologist\\s+)?${v.name}\\s*$`, 'i');
  $('video-src').textContent = v.name; $('video-src').href = v.url;
  $('video').innerHTML = `<button class="cam vid" data-yt="${esc(x.id)}" aria-label="Play ${esc(x.title)}">
      <img src="https://i.ytimg.com/vi/${esc(x.id)}/hqdefault.jpg" alt="" loading="lazy">
      <span class="cam-play" aria-hidden="true">${ICON.play}</span></button>
    <div class="vid-meta"><b>${esc(x.title.replace(name, ''))}</b></div>`;
}

// Trail map (Alta): pinch or wheel to zoom, drag to pan, double tap to zoom in. Opens zoomed out
// (most of the map's height on screen, centred); it never zooms out past the whole map.
const tm = { s: 0, x: 0, y: 0, min: 0, max: 0, ready: false };
function openMap() {
  const img = $('tm-img');
  if (!img.src) { img.src = R.trailMap.img; img.onload = () => { tm.ready = true; mapFit(true); }; }
  else if (tm.ready) mapFit(false);
}
// Fit limits to the panel; first time (or reset) centre the map at the starting zoom
function mapFit(reset) {
  const box = $('tm-scroll'), W = box.clientWidth, H = box.clientHeight, { w, h } = R.trailMap;
  if (!W || !H) return;
  tm.min = Math.min(W / w, H / h);           // whole map visible
  tm.max = Math.max(1.6, tm.min * 6);
  if (reset || !tm.s) { tm.s = Math.max(tm.min, (H / h) * 0.7); tm.x = (W - w * tm.s) / 2; tm.y = (H - h * tm.s) / 2; }
  mapApply();
}
// Keep the map on screen: centred along a side that fits, edges clamped along one that doesn't
function mapApply() {
  const box = $('tm-scroll'), W = box.clientWidth, H = box.clientHeight, { w, h } = R.trailMap;
  tm.s = Math.min(tm.max, Math.max(tm.min, tm.s));
  const sw = w * tm.s, sh = h * tm.s;
  tm.x = sw <= W ? (W - sw) / 2 : Math.min(0, Math.max(W - sw, tm.x));
  tm.y = sh <= H ? (H - sh) / 2 : Math.min(0, Math.max(H - sh, tm.y));
  $('tm-img').style.transform = `translate3d(${tm.x}px, ${tm.y}px, 0) scale(${tm.s})`;
}
// Zoom by factor k about a point in the panel (px from its top left)
function mapZoomAt(k, px, py) {
  const s0 = tm.s, s1 = Math.min(tm.max, Math.max(tm.min, s0 * k));
  tm.x = px - (px - tm.x) * s1 / s0; tm.y = py - (py - tm.y) * s1 / s0; tm.s = s1;
  mapApply();
}
{
  const box = $('tm-scroll'), pts = new Map();
  let last = null, lastTap = 0, moved = 0;
  const rel = e => { const r = box.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const pair = () => { const [a, b] = [...pts.values()]; return { d: Math.hypot(a[0] - b[0], a[1] - b[1]), m: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] }; };
  box.addEventListener('pointerdown', e => {
    if (!tm.ready) return;
    try { box.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
    pts.set(e.pointerId, rel(e));
    last = pts.size === 2 ? pair() : null;
    if (pts.size === 1) moved = 0;
  });
  box.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    const prev = pts.get(e.pointerId), cur = rel(e);
    pts.set(e.pointerId, cur);
    if (pts.size === 1) { tm.x += cur[0] - prev[0]; tm.y += cur[1] - prev[1]; moved += Math.hypot(cur[0] - prev[0], cur[1] - prev[1]); mapApply(); }
    else if (pts.size === 2 && last) {
      const now = pair();
      tm.x += now.m[0] - last.m[0]; tm.y += now.m[1] - last.m[1];
      mapZoomAt(now.d / Math.max(1, last.d), now.m[0], now.m[1]);
      last = now; moved = 99;
    }
  });
  const up = e => {
    if (!pts.has(e.pointerId)) return;
    const p = pts.get(e.pointerId);
    pts.delete(e.pointerId);
    last = pts.size === 2 ? pair() : null;
    if (e.type !== 'pointerup' || pts.size || moved > 10) { if (moved > 10) lastTap = 0; return; }
    const t = Date.now();
    if (t - lastTap < 320) { mapZoomAt(tm.s * 2.2 > tm.max ? tm.min / tm.s * 1.0001 : 2.2, p[0], p[1]); lastTap = 0; }
    else lastTap = t;
  };
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
  box.addEventListener('wheel', e => { if (!tm.ready) return; e.preventDefault(); const [x, y] = rel(e); mapZoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0025)), x, y); }, { passive: false });
  // Safari's own pinch gesture would zoom the whole page
  ['gesturestart', 'gesturechange'].forEach(t => box.addEventListener(t, e => e.preventDefault()));
  const zb = (k) => () => { const W = box.clientWidth, H = box.clientHeight; mapZoomAt(k, W / 2, H / 2); };
  $('tm-in').addEventListener('click', zb(1.6));
  $('tm-out').addEventListener('click', zb(1 / 1.6));
}
window.addEventListener('resize', () => { if (!$('t-map').hidden && tm.ready) mapFit(false); });

// Extras from the worker: Alta's report (its 24 h snow, on What fell) and the weather video (Alta
// only). Each draws on its own; one that fails leaves its part out.
function loadExtras() {
  renderSocial();
  // The avalanche forecast zone this point is in, with today's rating; opens the map there
  const avyP = getJSON(`api/avyat?lat=${R.point.lat.toFixed(3)}&lon=${R.point.lon.toFixed(3)}`);
  renderLocal(avyP);
  avyP.then(({ zone: z }) => {
    if (!z) return;
    const expired = !z.off && zoneExpired(z), g = expired ? null : DANGER[z.level];
    const rating = z.off ? 'Off season' : expired ? 'Expired' : g ? `${z.level} ${g.name}` : 'No rating';
    $('avy-strip').innerHTML = `<div class="avy-strip"><a class="avs-map" href="backcountry?at=${R.point.lat.toFixed(4)},${R.point.lon.toFixed(4)}#avalanche">
      <span class="avs-l">Avalanche</span><b style="${g && !z.off ? `background:${g.color};color:${g.ink}` : ''}">${rating}</b>
      <span class="avs-z">${esc(z.center_id)} · ${esc(z.name)}</span>${ICON.chev}</a>
      <a class="avs-orig" href="${esc(avySource(z))}" target="_blank" rel="noopener" title="${esc(z.center)}'s own forecast">${esc(z.center_id)} ${ICON.external}</a></div>`;
  }).catch(() => {});
  if (R.id === 'alta') getJSON('api/report').then(r => {
    if (r.error || r.last24 == null) return;
    $('alta24').innerHTML = `Alta 24 h <b>${Math.round(r.last24)}"</b>`;
    $('alta24').hidden = false;
  }).catch(() => {});
  if (R.video) getJSON(`api/video?r=${R.id}`).then(v => { if (!v.error) renderVideo(v); }).catch(() => {});
}

// Local reports (Report tab): the avalanche center's bottom line, shown in full (public, via avalanche.org);
// the resort's local forecasters: free blogs' latest post titles, paid ones (OpenSnow) linked only;
// and the NWS discussion below it. Text from feeds is escaped, never put on the page as markup.
async function renderLocal(avyP) {
  const el = $('local'), parts = [];
  const ext = ICON.external;
  const avy = (async () => {
    const { zone: z } = await avyP;
    if (!z) return '';
    const head = `<div class="loc-head"><b>${esc(z.center)}</b><span class="muted">${esc(z.name)}</span></div>`;
    try {
      const f = await getJSON(`api/avyforecast?center=${z.center_id}&zone=${z.id}`);
      const old = f.expires && Date.now() > avyTime(f.expires);
      if (old) return `<div class="loc">${head}<p><b>The last forecast here expired ${esc(avyWhen(f.expires))}.</b> Check the center for today's.</p><a href="${esc(avySource(z))}" target="_blank" rel="noopener">${esc(z.center)} ${ext}</a></div>`;
      if (f.detail && f.bottom) return `<div class="loc">${head}<p>${esc(f.bottom.split('\n')[0])}</p><a href="${esc(avySource(z))}" target="_blank" rel="noopener">Full original forecast · issued ${esc(avyWhen(f.published))} ${ext}</a></div>`;
    } catch { /* the link still shows */ }
    return `<div class="loc">${head}<a href="${esc(avySource(z))}" target="_blank" rel="noopener">Today's avalanche forecast ${ext}</a></div>`;
  })().catch(() => '');
  const local = R.local?.length ? getJSON(`api/local?r=${R.id}`).catch(() => R.local.map(l => ({ ...l, posts: [] }))) : Promise.resolve([]);
  const [a, ls] = await Promise.all([avy, local]);
  parts.push(a);
  for (const l of ls) {
    parts.push(`<div class="loc"><div class="loc-head"><b>${esc(l.name)}</b><span class="muted">${esc(l.by || '')}</span></div>${l.posts?.length
      ? `<ul class="loc-posts">${l.posts.map(p => `<li><a href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.title)}</a><small>${esc(p.date || '')}</small></li>`).join('')}</ul>` : ''}
      <a href="${esc(l.url)}" target="_blank" rel="noopener">${l.paid ? 'Read on OpenSnow (subscription)' : 'Open the blog'} ${ext}</a></div>`);
  }
  el.innerHTML = parts.filter(Boolean).join('') || '<p class="muted">No local reports for this place.</p>';
}

// UDOT Cottonwoods on Instagram (Alta): Instagram's own profile embed, cut down to its row of newest
// posts. Laid out 360 px wide, the embed's header is 146 px tall and each post 120 px square
// (measured 2026-12-02, steady from 325 to 390 px); the frame is scaled to the card's width.
const IG_W = 360, IG_HEAD = 146, IG_ROW = 120;
function renderSocial() {
  if (!R.instagram) return;
  const box = $('ig-strip');
  $('s-social').hidden = false;
  $('ig-src').href = R.instagram;
  box.innerHTML = `<iframe src="${esc(R.instagram)}embed/" title="UDOT Cottonwoods on Instagram" loading="lazy" scrolling="no"></iframe>`;
  new ResizeObserver(fitSocial).observe(box);
  fitSocial();
}
function fitSocial() {
  const box = $('ig-strip'), f = box.querySelector('iframe'), s = box.clientWidth / IG_W;
  if (!f || !s) return;
  box.style.height = `${Math.round(IG_ROW * s)}px`;
  f.style.transform = `translateY(${-IG_HEAD * s}px) scale(${s})`;
}

// ---------- resort header, opening day, cams ----------
function renderHeader() {
  document.title = `${R.name} Snow Forecast`;
  $('rname').textContent = R.name;
  // A spot's badge would only be its initials
  $('badge').innerHTML = R.spot ? '' : resortBadge(R);
  $('badge').hidden = !!R.spot;
  $('social').innerHTML = R.instagram ? `<a class="ig" href="${esc(R.instagram)}" target="_blank" rel="noopener" aria-label="UDOT Cottonwoods on Instagram" title="@udotcottonwoods">${ICON.instagram}</a>` : '';
  const today = localKey(new Date(), R.tz).slice(0, 10);
  $('opening').innerHTML = R.spot ? `<span class="pill" title="Snow from the models' rain/snow split and the Kuchera snow ratio. The resorts' pages use ratios measured at the resort; this place has none.">Generic snow ratio</span>`
    : R.opening && R.opening > today
    ? `<span class="pill warn">Opens ${new Date(R.opening + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}</span>`
    : R.opening ? '' : '<span class="pill">Opening TBA</span>';
  renderCams();
  document.querySelector('.tabs [data-tab="cams"]').hidden = !R.cams;
  document.querySelector('.tabs [data-tab="map"]').hidden = !R.trailMap;
  if (!R.cams && location.hash === '#cams') showTab('snow');
  renderMarks();
  if (R.trailMap) { $('tm-pdf').href = R.trailMap.pdf; $('tm-pdf').innerHTML = ICON.external; Object.assign($('tm-img'), { alt: `${R.name} trail map`, width: R.trailMap.w, height: R.trailMap.h }); }
  if (location.hash === '#map') showTab('map');
}

// Cams. Pictures (Alta, Snowbird) sit right on the page, reload every minute while the Cams tab is
// open, and open full screen on a tap. YouTube streams (Brighton, Solitude) show a still frame and
// start the player when tapped, so the page stays light. A resort with neither links to its page.
const CAM_REFRESH_MS = 60e3;
const camSrc = src => `${src}${src.includes('?') ? '&' : '?'}t=${Math.floor(Date.now() / CAM_REFRESH_MS)}`;
function renderCams() {
  if (!R.cams) return;
  const c = R.cams, imgs = c.images || [];
  const pics = imgs.map((v, i) => `<button class="cam pic${i === 0 ? ' hero' : ''}" data-cam="${i}" aria-label="${esc(v.name)}, full screen">
      <img src="${esc(camSrc(v.src))}" alt="" loading="${i < 4 ? 'eager' : 'lazy'}" decoding="async" onerror="this.closest('.cam').classList.add('down')">
      <span class="cam-name">${esc(v.name)}</span></button>`).join('');
  const yt = c.youtube.map(v => `<button class="cam" data-yt="${esc(v.id)}" aria-label="Play ${esc(v.name)} live">
      <img src="https://i.ytimg.com/vi/${esc(v.id)}/hqdefault_live.jpg" alt="" loading="lazy">
      <span class="cam-play" aria-hidden="true">${ICON.play}</span><span class="cam-name">${esc(v.name)}</span></button>`).join('');
  $('cams').innerHTML = pics || yt
    ? `<div class="cam-grid">${pics}${yt}</div>`
    : `<a class="cam-link" href="${esc(c.page)}" target="_blank" rel="noopener"><span><b>${esc(R.name)} cams</b></span>${ICON.external}</a>`;
  if (!$('t-cams').hidden) loadCamTimes();
}
// How old each picture is, from the cam host's Last-Modified (api/camtimes); none when unknown
let camTimes = null;
function camAge(i) {
  const t = camTimes?.[i]; if (!t) return null;
  const m = Math.max(0, Math.round((Date.now() - Date.parse(t)) / 60e3));
  return { text: m < 1 ? 'Now' : m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`, old: m > 60 };
}
function paintCamAges() {
  document.querySelectorAll('#cams .cam.pic').forEach(b => {
    const a = camAge(+b.dataset.cam);
    let el = b.querySelector('.cam-age');
    if (!a) { el?.remove(); return; }
    if (!el) { el = document.createElement('span'); el.className = 'cam-age'; b.appendChild(el); }
    el.textContent = a.text; el.classList.toggle('old', a.old);
  });
}
async function loadCamTimes() {
  if (!R.cams?.images?.length) return;
  try { const r = await getJSON(`api/camtimes?r=${R.id}`); if (r.error) return; camTimes = r.times; } catch { return; }
  paintCamAges();
}
function refreshCams() {
  loadCamTimes();
  document.querySelectorAll('#cams .cam.pic').forEach(b => {
    const v = R.cams.images[+b.dataset.cam], img = b.querySelector('img'), next = camSrc(v.src);
    if (img.src !== next) { b.classList.remove('down'); img.src = next; }
  });
  const lb = document.querySelector('.lightbox img');
  if (lb && !lb.closest('[hidden]')) lb.src = camSrc(R.cams.images[+lb.dataset.cam].src);
}
setInterval(() => { if (!document.hidden && !$('t-cams').hidden && R) refreshCams(); }, CAM_REFRESH_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('t-cams').hidden && R) refreshCams(); });

// Full-screen cam: swipe or arrow keys for the next one; the link opens the resort's own cam page
const lightbox = document.createElement('div');
lightbox.className = 'lightbox'; lightbox.hidden = true;
lightbox.setAttribute('role', 'dialog'); lightbox.setAttribute('aria-modal', 'true');
lightbox.innerHTML = `<img alt=""><div class="lb-bar"><b></b><span class="cam-age"></span><a class="icon-btn lb-link" target="_blank" rel="noopener">${ICON.external}</a><button class="icon-btn" aria-label="Close">${ICON.close}</button></div>`;
document.body.appendChild(lightbox);
function openCam(i) {
  const n = R.cams.images.length; i = (i + n) % n;
  const v = R.cams.images[i], img = lightbox.querySelector('img');
  img.dataset.cam = i; img.src = camSrc(v.src); img.alt = v.name;
  lightbox.querySelector('b').textContent = v.name;
  const a = camAge(i), ae = lightbox.querySelector('.cam-age');
  ae.textContent = a?.text || ''; ae.hidden = !a; ae.classList.toggle('old', !!a?.old);
  const ln = lightbox.querySelector('.lb-link');
  ln.href = R.cams.page; ln.setAttribute('aria-label', `${R.name} cams page`);
  lightbox.hidden = false; document.documentElement.classList.add('lb-open');
}
function closeCam() { lightbox.hidden = true; document.documentElement.classList.remove('lb-open'); }
lightbox.addEventListener('click', e => { if (e.target.closest('button') || e.target === lightbox) closeCam(); });
document.addEventListener('keydown', e => {
  if (lightbox.hidden) return;
  if (e.key === 'Escape') closeCam();
  if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') openCam(+lightbox.querySelector('img').dataset.cam + (e.key === 'ArrowRight' ? 1 : -1));
});
{
  let x0 = null;
  lightbox.addEventListener('touchstart', e => { x0 = e.touches.length === 1 ? e.touches[0].clientX : null; }, { passive: true });
  lightbox.addEventListener('touchend', e => {
    if (x0 == null) return;
    const dx = e.changedTouches[0].clientX - x0; x0 = null;
    if (Math.abs(dx) > 50) openCam(+lightbox.querySelector('img').dataset.cam + (dx < 0 ? 1 : -1));
  });
}
document.addEventListener('click', ev => {
  const pic = ev.target.closest('.cam[data-cam]');
  if (pic) { openCam(+pic.dataset.cam); return; }
  const b = ev.target.closest('.cam[data-yt]');
  if (!b) return;
  const f = document.createElement('iframe');
  // live cams start muted; the weather video plays with sound
  f.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(b.dataset.yt)}?autoplay=1${b.classList.contains('vid') ? '' : '&mute=1'}&playsinline=1`;
  f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  f.allowFullscreen = true;
  f.title = b.getAttribute('aria-label');
  f.className = 'cam-frame';
  b.replaceWith(f);
});

// ---------- tooltip ----------
const tip = document.createElement('div');
tip.className = 'tip'; tip.hidden = true; document.body.appendChild(tip);
function showTip(ev, html) {
  tip.innerHTML = html; tip.hidden = false;
  const r = tip.getBoundingClientRect();
  tip.style.left = Math.min(window.innerWidth - r.width - 8, ev.clientX + 14) + 'px';
  tip.style.top = Math.max(8, ev.clientY - r.height - 10) + 'px';
}
function hideTip() { tip.hidden = true; }
document.addEventListener('pointerover', ev => { const t = ev.target.closest('[data-tip]'); if (t) showTip(ev, esc(t.dataset.tip)); });
document.addEventListener('pointerout', ev => { if (ev.target.closest('[data-tip]')) hideTip(); });
document.addEventListener('focusin', ev => {
  const t = ev.target.closest('[data-tip]'); if (!t) return;
  const r = t.getBoundingClientRect(); showTip({ clientX: r.left, clientY: r.top }, esc(t.dataset.tip));
});
document.addEventListener('focusout', hideTip);

// ---------- boot ----------
async function load(force) {
  let saved = null;
  $('status').textContent = 'Loading…';
  $('refresh').classList.add('spin');
  try {
    if (!R) { R = await resortById(RESORT_ID); renderHeader(); loadExtras(); }
    const show = res => {
      const b = build(res);
      renderSummary(b, res); renderPeriods(b); renderHourly(b); renderModels(b);
      renderObserved(res.data); renderNws(res.data); renderSources(res);
      const errs = Object.entries(res.errors);
      const when = new Date(res.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      const down = errs.filter(([k]) => !OPTIONAL.includes(k));
      $('status').innerHTML = [`${ft(R.point.ft)} ft`, res.saved ? `saved ${when} · updating…` : `<span class="wide">updated </span>${when}`, ...(down.length ? [`<span class="warn">${down.length} source${down.length > 1 ? 's' : ''} down</span>`] : [])]
        .map(t => `<span class="part">${t}</span>`).join('');
      if (!res.saved) $('alerts').insertAdjacentHTML('beforeend', down.length ? `<div class="alert"><b>Some sources didn't answer:</b> ${esc(down.map(([k]) => k).join(', '))}. The rest of the blend is shown.</div>` : '');
      window.resortForecast = b; // handy for poking at numbers in the console
    };
    // A saved forecast too old to reuse is drawn at once, then replaced; if the fresh one fails it stays
    show(await fetchAll(force, R.id, s => { saved = s; show(s); }));
  } catch (e) {
    const off = navigator.onLine === false;
    if (saved) {
      const when = new Date(saved.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      $('status').innerHTML = [`${ft(R.point.ft)} ft`, `<span class="warn">saved ${when}, ${off ? 'no signal' : "couldn't update"}</span>`].map(t => `<span class="part">${t}</span>`).join('');
      return;
    }
    $('status').innerHTML = `<span class="warn">${off ? 'No signal' : 'Forecast unavailable'}</span>`;
    $('summary').innerHTML = `<div class="banner ${off ? 'info' : 'danger'}">${ICON[off ? 'wifiOff' : 'alert']}<div><b>${off ? 'No signal' : 'Forecast failed to load'}</b>${off ? 'This forecast loads when you are back in coverage.' : esc(e.message)}</div></div>`;
    ['periods', 'hourly'].forEach(id => { $(id).innerHTML = ''; });
    console.error(e);
  } finally {
    $('refresh').classList.remove('spin');
  }
}

// ---------- tabs: Snow, Hourly, Cams, Report, Models. The hash keeps the tab on reload; replacing it
// rather than adding history means Back still goes to the resort list ----------
const TABS = ['snow', 'hourly', 'cams', 'map', 'report', 'models'];
function showTab(id) {
  if (!TABS.includes(id) || (id === 'map' && !R?.trailMap) || (id === 'cams' && R && !R.cams)) id = 'snow';
  document.querySelectorAll('.tabs [data-tab]').forEach(t => t.setAttribute('aria-selected', t.dataset.tab === id));
  TABS.forEach(t => { $('t-' + t).hidden = t !== id; });
  if (id === 'snow') fitStrips();
  if (id === 'hourly') centreJump();
  if (id === 'cams' && R) refreshCams();
  if (id === 'map') openMap();
}
document.querySelector('.tabs').addEventListener('click', ev => {
  const t = ev.target.closest('[data-tab]'); if (!t) return;
  ev.preventDefault();
  history.replaceState(null, '', '#' + t.dataset.tab);
  showTab(t.dataset.tab);
  window.scrollTo(0, 0);
});
showTab(location.hash.slice(1));

$('refresh').addEventListener('click', () => load(true));

// ---------- where this comes from: every input, where it was taken, and how fresh it is ----------
let runs = null, lastRes = null;
getJSON('api/runs').then(r => { runs = r; if (lastRes) renderSources(lastRes); }).catch(() => {});
const ago = t => {
  const m = Math.round((Date.now() - t) / 60e3);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`;
};
const zrun = t => { const d = new Date(t); return `${String(d.getUTCHours()).padStart(2, '0')}Z ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' })}`; };
const runList = names => names.map(n => runs?.[n] ? `${n} ${zrun(runs[n].run)}` : null).filter(Boolean).join(' · ');
function renderSources(res) {
  lastRes = res;
  const d = res.data, c = d.calib, pt = R.point, rows = [];
  const row = (what, src, detail) => rows.push(`<div class="src-row"><b>${what}</b><span>${src}</span>${detail ? `<small>${detail}</small>` : ''}</div>`);
  const where = `${pt.lat.toFixed(3)}, ${pt.lon.toFixed(3)}${pt.ft ? ` at ${ft(pt.ft)} ft` : ''}`;
  const det = runList(['NBM', 'ECMWF', 'GFS', 'GEM']);
  row(`Snow and weather, days 1–${ENSEMBLE_FROM_DAY - 1}`, `Blend of ${MODELS.map(m => m.name).join(', ')} (via Open-Meteo) at ${where}`, det ? `Latest runs: ${det}` : '');
  const ens = runList(['ECMWF ensemble', 'GFS ensemble']);
  row(`Days ${ENSEMBLE_FROM_DAY}–15, odds and ranges`, `Average of the ECMWF and GFS ensembles (82 runs)`, ens ? `Latest runs: ${ens}` : '');
  if (c?.observed) {
    const st = R.snotel ? `the ${R.snotel.name} SNOTEL (${ft(R.snotel.ft)} ft)` : 'its SNOTEL';
    const day1 = Object.values(c.daily_mae_in || {}).map(m => m['1']).filter(v => v != null);
    row('Corrections', `Calibrated to this resort: each model's misses measured against ${esc(st)}`,
      `${(c.seasons || []).join(', ')}${c.observed_in ? ` · ${c.observed_in}" of water observed` : ''}${day1.length ? ` · typical next-day miss ${Math.min(...day1).toFixed(2)}–${Math.max(...day1).toFixed(2)}" water` : ''}`);
  } else if (R.spot) {
    row('Corrections', '<span class="warn">None.</span> Models as they come, snow from the rain/snow split and the Kuchera ratio (a generic one)', 'The resorts are calibrated against their SNOTEL; a searched place has no such record');
  }
  if (R.nws) {
    const [office, grid] = R.nws.split('/');
    row('Snow level, NWS line, alerts', `NWS ${NWS_OFFICE[office] || office} forecast grid ${grid}`, d.nws?.updateTime ? `Updated ${ago(Date.parse(d.nws.updateTime))}` : 'Not answering right now');
    if (d.afd?.issuanceTime) row('Forecast discussion', `NWS ${NWS_OFFICE[office] || office}`, `Issued ${ago(Date.parse(d.afd.issuanceTime))}`);
  }
  if (R.snotel) {
    const s = R.snotel, vals = d.snotel?.[0]?.data?.find(e => e.stationElement.elementCode === 'SNWD')?.values || [];
    const last = vals.filter(v => v.value != null).at(-1)?.date?.slice(0, 10);
    const dz = pt.ft && s.ft ? Math.round(s.ft - pt.ft) : null;
    row('What fell (Report tab)', `USDA SNOTEL ${esc(s.name)} (${esc(s.triplet)}), ${ft(s.ft)} ft${s.km != null ? `, ${s.km} km away` : ''}`,
      [dz != null ? `${ft(Math.abs(dz))} ft ${dz < 0 ? 'lower' : 'higher'} than the forecast point` : '', last ? `last reading ${last}` : d.snotel ? 'no recent readings' : "USDA's server didn't answer this time"].filter(Boolean).join(' · '));
  } else if (R.spot) row('What fell', 'No SNOTEL station within 40 km');
  if (R.id === 'alta') row('Alta extras', "Alta's mid-mountain plot (alta.com) for hours already gone; nightly temperature and wind corrections from Atwater and Hidden Peak");
  row('Fetched', res.saved ? `<span class="warn">Saved copy from ${ago(res.at)}</span>` : ago(res.at));
  $('sources').innerHTML = rows.join('') + `<p class="src-foot"><a href="https://github.com/jbondar/ReallyOpenSnow#how-the-snow-forecast-is-made" target="_blank" rel="noopener">How the blend is made</a></p>`;
}
document.addEventListener('click', ev => {
  if (!ev.target.closest('[data-src]')) return;
  showTab('snow'); history.replaceState(null, '', '#snow');
  $('s-sources').scrollIntoView({ behavior: 'smooth', block: 'start' });
});

// Star: a resort joins the starred ones at the top of the Resorts list; a spot is saved to it.
// Home: this forecast comes first on the home page and the Resorts list.
const FAV_KEY = 'wbca.favResorts';
const favs = () => { try { return JSON.parse(localStorage.getItem(FAV_KEY)) || []; } catch { return []; } };
const starred = () => R.spot ? isSaved(R.id) : favs().includes(R.id);
function renderMarks() {
  renderAlerts();
  const on = starred(), home = homeId() === R.id;
  $('save').classList.toggle('on', on); $('save').setAttribute('aria-pressed', on);
  $('save').setAttribute('aria-label', on ? 'Remove from my list' : 'Save to my list');
  $('sethome').classList.toggle('on', home); $('sethome').setAttribute('aria-pressed', home);
  $('sethome').setAttribute('aria-label', home ? 'Home forecast (tap to clear)' : 'Make this my home forecast');
}
$('save').addEventListener('click', () => {
  if (!R) return;
  if (R.spot) {
    if (isSaved(R.id)) unsaveSpot(R.id);
    else { const { id, name, k, ft, area, lat, lon } = R.spot; saveSpot({ id, name, k, ft, area, lat, lon }); }
  } else {
    const f = favs();
    try { localStorage.setItem(FAV_KEY, JSON.stringify(f.includes(R.id) ? f.filter(x => x !== R.id) : [...f, R.id])); } catch { /* private mode */ }
  }
  renderMarks();
});
$('sethome').addEventListener('click', () => {
  if (!R) return;
  const home = homeId() === R.id;
  setHome(home ? null : R.id);
  // A home spot is kept with the saved ones, so the home page knows its name
  if (!home && R.spot && !isSaved(R.id)) { const { id, name, k, ft, area, lat, lon } = R.spot; saveSpot({ id, name, k, ft, area, lat, lon }); }
  renderMarks();
});
// Powder alerts (worker/alerts.js): this phone is told when a followed place shows at least `min`
// inches in the next 48 hours. The followed places and amount are kept here and sent whole on each change.
const ALERTS_KEY = 'wbca.alerts';
const alertCfg = () => lstore.get(ALERTS_KEY, { min: 6, places: [] });
const following = () => alertCfg().places.some(p => p.id === R?.id);
const pushOK = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const b64uToBytes = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - s.length % 4) % 4)), c => c.charCodeAt(0));
async function pushSubscription(create) {
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub && create) {
    const { key } = await getJSON('api/push/key');
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(key) });
  }
  return sub;
}
async function sendAlertCfg(cfg) {
  const sub = await pushSubscription(cfg.places.length > 0);
  if (!sub) return;
  const r = await fetch('api/push/subscribe', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sub: sub.toJSON(), ...cfg }) }).then(r => r.json());
  if (r.error) throw new Error(r.error);
  if (!cfg.places.length) await sub.unsubscribe().catch(() => {});
}
function renderAlerts(msg) {
  const on = following();
  $('alertbtn').classList.toggle('on', on);
  $('alertbtn').setAttribute('aria-label', on ? 'Powder alerts: on' : 'Powder alerts');
  const pop = $('alert-pop');
  if (pop.hidden) return;
  const cfg = alertCfg(), name = esc(R.name);
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent), standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  let h = `<b>Powder alerts</b>`;
  if (!pushOK()) h += `<p>${ios && !standalone ? 'On iPhone, alerts need this app on your Home Screen: tap Share, then <b>Add to Home Screen</b>, and open it from there.' : "This browser can't receive notifications."}</p>`;
  else if (Notification.permission === 'denied') h += `<p>Notifications are blocked for this site. Allow them in your browser or phone settings, then come back.</p>`;
  else {
    h += `<p>Tell me when the next 48 hours show at least
      <select id="alert-min" aria-label="Inches of new snow">${[3, 6, 9, 12, 18, 24].map(v => `<option value="${v}"${v === cfg.min ? ' selected' : ''}>${v}"</option>`).join('')}</select>
      of new snow at <b>${name}</b>.</p>
      <button class="cta ${on ? '' : 'primary'}" id="alert-go">${on ? 'Stop alerts here' : 'Alert me'}</button>
      <p class="muted">Checked each morning and evening, from this page's forecast. ${cfg.places.length ? `Following ${cfg.places.length} place${cfg.places.length > 1 ? 's' : ''}${cfg.places.length > 1 || !on ? `: ${cfg.places.map(p => esc(p.name || p.id)).join(', ')}` : ''}.` : ''}</p>`;
  }
  if (msg) h += `<p class="alert-msg">${esc(msg)}</p>`;
  pop.innerHTML = h;
  $('alert-go')?.addEventListener('click', toggleAlert);
  $('alert-min')?.addEventListener('change', async ev => {
    const cfg = { ...alertCfg(), min: +ev.target.value };
    lstore.set(ALERTS_KEY, cfg);
    if (cfg.places.length) await sendAlertCfg(cfg).catch(e => renderAlerts(`Couldn't save: ${e.message}`));
  });
}
async function toggleAlert() {
  const cfg = alertCfg(), on = following();
  const me = { id: R.id, name: R.name, ...(R.spot ? { ft: R.point.ft || null, tz: R.tz, nws: R.nws } : {}) };
  const next = { min: +($('alert-min')?.value || cfg.min), places: on ? cfg.places.filter(p => p.id !== R.id) : [...cfg.places.filter(p => p.id !== R.id), me] };
  $('alert-go').disabled = true;
  try {
    if (!on && (await Notification.requestPermission()) !== 'granted') throw new Error('notifications were not allowed');
    await sendAlertCfg(next);
    lstore.set(ALERTS_KEY, next);
    renderAlerts(on ? `Alerts for ${R.name} are off.` : `Done. You'll get an alert when ${R.name} shows ${next.min}" or more.`);
  } catch (e) { renderAlerts(`Couldn't turn alerts ${on ? 'off' : 'on'}: ${e.message}`); }
}
$('alertbtn').addEventListener('click', () => {
  if (!R) return;
  const pop = $('alert-pop'), open = pop.hidden;
  pop.hidden = !open; $('alertbtn').setAttribute('aria-expanded', open);
  renderAlerts();
});

$('find').addEventListener('click', () => {
  const open = $('fc-search').hidden;
  $('fc-search').hidden = !open; $('find').setAttribute('aria-expanded', open);
  if (open) $('fc-search').querySelector('input').focus();
});
$('jump').addEventListener('click', ev => {
  const d = ev.target.closest('[data-day]')?.dataset.day; if (!d || !window.resortForecast) return;
  hourlyDay = d; renderHourly(window.resortForecast);
});
load(false);
