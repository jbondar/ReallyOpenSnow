// Avalanche sheet on the backcountry map. It follows the forecast zone in the middle of the map
// (app.js followZone): any US avalanche center's zone gets its rating, danger by elevation band today
// and tomorrow, each avalanche problem with a danger rose, and the bottom line (worker/avy.js), where
// the center publishes them through avalanche.org. UAC Salt Lake keeps the sheet below:
// today's UAC Salt Lake rating, the last 7 days, four
// numbers that are red flags when they cross avalanche.org's lines, the link to the full UAC
// forecast, and UAC's own YouTube videos.
//
// Sources: danger and history from the Utah Avalanche Center via /api/avalanche (avalanche.org public
// API). New snow: Atwater SNOTEL, the latest day's rise in depth. Wind: NWS station HDP (Hidden Peak,
// 11,000 ft), hours at FLAGS.windMph+ saved nightly by the worker. Today's snow and high: the Alta
// forecast blend (forecast-data.js), 9,895 ft, 6 pm-6 pm. Thresholds and their sources: avalanche.js.

// First sentence of the travel advice on the North American Public Avalanche Danger Scale (avalanche.org)
const TRAVEL_ADVICE = [
  null,
  'Generally safe avalanche conditions.',
  'Heightened avalanche conditions on specific terrain features.',
  'Dangerous avalanche conditions.',
  'Very dangerous avalanche conditions.',
  'Avoid all avalanche terrain.',
];
// UAC's YouTube channel; UU… is the channel's uploads playlist (its id with UC swapped for UU)
const UAC_YOUTUBE = 'https://www.youtube.com/@UtahAvalancheCenter';
const UAC_UPLOADS = 'UUUWI0rsRTgGKvqFVETvyOsA';

const risk = { avy: null, avyErr: null, fc: null, zone: undefined, forecasts: {} };
// UAC Salt Lake (or no zone known yet) gets the detailed Salt Lake sheet; any other zone the general one
const isSaltLake = z => z === undefined || (z?.center_id === 'UAC' && z?.name === 'Salt Lake');
function setAvyZone(z) {
  if (risk.zone !== undefined && (risk.zone?.id ?? null) === (z?.id ?? null)) return;
  risk.zone = z;
  paintButton(); renderRisk();
}
globalThis.setAvyZone = setAvyZone;
// One zone's full forecast (worker/avy.js), kept for the visit
function avyForecastFor(z) {
  const k = `${z.center_id}:${z.id}`;
  risk.forecasts[k] ||= fetch(`api/avyforecast?center=${z.center_id}&zone=${z.id}`, { signal: AbortSignal.timeout(15000) })
    .then(r => r.json()).then(d => { if (d.error) throw new Error(d.error); return d; })
    .catch(e => { delete risk.forecasts[k]; throw e; });
  return risk.forecasts[k];
}
globalThis.avyForecastFor = avyForecastFor;

// Danger rose: N at the top, the upper elevation band in the middle ring, the lower outside; a problem's
// aspects and bands filled
const ROSE_ASP = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
function roseSvg(location, color = '#f7941e') {
  const ring = [[7, 17, 'upper'], [17, 27, 'middle'], [27, 37, 'lower']];
  const pt = (r, a) => `${(r * Math.sin(a)).toFixed(2)} ${(-r * Math.cos(a)).toFixed(2)}`;
  let paths = '';
  ROSE_ASP.forEach((asp, i) => {
    const a0 = (i * 45 - 22.5) * Math.PI / 180, a1 = (i * 45 + 22.5) * Math.PI / 180;
    for (const [r0, r1, band] of ring) {
      const on = location.includes(`${asp} ${band}`);
      paths += `<path d="M${pt(r0, a0)} L${pt(r1, a0)} A${r1} ${r1} 0 0 1 ${pt(r1, a1)} L${pt(r0, a1)} A${r0} ${r0} 0 0 0 ${pt(r0, a0)}Z" fill="${on ? color : 'rgba(255,255,255,0.07)'}"/>`;
    }
  });
  return `<svg class="prob-rose" viewBox="-46 -46 92 92" role="img" aria-label="Aspects and elevations: ${escR(location.join(', ') || 'none')}">${paths}<g class="rose-l"><text y="-39">N</text><text x="41" y="3">E</text><text y="45">S</text><text x="-41" y="3">W</text></g></svg>`;
}
const LIKELY = ['unlikely', 'possible', 'likely', 'very likely', 'certain'];
async function renderZone(body, z) {
  const lvl = z?.level, g = DANGER[lvl];
  $r('avy-title').nextElementSibling.textContent = z ? `${z.center_id} · ${z.name}` : 'No forecast zone here';
  $r('uac-yt').closest('.avy-video').hidden = z?.center_id !== 'UAC';
  if (!z) { body.innerHTML = '<p class="muted">The middle of the map is outside every US avalanche center\'s forecast zones. Move the map over a zone to see its forecast.</p>'; return; }
  const src = `<a class="avy-orig" href="${escR(avySource(z))}" target="_blank" rel="noopener">Original: ${escR(z.center)} forecast ${ICON.external}</a>`;
  let h = z.expired ? `<div class="avy-hero none stale"><span class="avy-num">!</span><span class="avy-name">Forecast expired</span><span class="avy-adv">${escR(z.center)} · no current rating here</span></div>`
    : z.off ? `<div class="avy-hero none"><span class="avy-num">–</span><span class="avy-name">Off season</span><span class="avy-adv">${escR(z.center)}</span></div>`
    : g ? `<div class="avy-hero" style="${chipStyle(lvl)}"><span class="avy-num">${lvl}</span><span class="avy-name">${g.name}</span><span class="avy-adv">${TRAVEL_ADVICE[lvl]}</span></div>`
    : `<div class="avy-hero none"><span class="avy-num">–</span><span class="avy-name">No rating</span><span class="avy-adv">${escR(z.center)}</span></div>`;
  if (avyStatus(z)) h += `<div class="avy-saved old">${ICON.alert}<b>${escR(avyStatus(z))}</b></div>`;
  if (z.warning) h += `<div class="avy-warn">${ICON.alert}<b>Avalanche warning</b></div>`;
  h += src;
  const tail = `<a class="cta primary" href="${escR(z.link)}" target="_blank" rel="noopener">Full ${escR(z.center)} forecast ${ICON.external}</a>
    <button class="cta" data-act="safe">${ICON.mountain}Low-angle terrain</button>`;
  const paint = mid => {
    body.innerHTML = h + mid + tail;
    body.querySelectorAll('[data-act]').forEach(b => b.onclick = () => { closeAvalanche(); setMode('safe'); if (map.getZoom() < 12) map.easeTo({ zoom: 12.5 }); });
  };
  // an expired rating's details aren't shown at all: only the way to the center's current page
  if (z.expired) { paint(''); return; }
  paint('<div class="skeleton" style="height:120px"></div>');
  let f;
  try { f = await avyForecastFor(z); } catch (e) { if (risk.zone === z) paint(`<p class="muted">Couldn't load the full forecast: ${escR(e.message)}</p>`); return; }
  if (risk.zone !== z || $r('avy-sheet').hidden) return;
  // the full forecast is past its own expiry: its details aren't shown as today's
  if (f.expires && Date.now() > avyTime(f.expires)) { paint(`<p class="avy-saved old">${ICON.alert}<b>The last ${escR(z.center)} forecast for this zone expired ${escR(avyWhen(f.expires))}. Check the center's site for today's.</b></p>`); return; }
  if (!f.detail) { paint(`<p class="muted">${escR(z.center)} publishes only the rating through avalanche.org; its problems and discussion are on its own site.</p>`); return; }
  const chip = v => DANGER[v] ? `<i style="${chipStyle(v)}">${v}</i>` : '<i>–</i>';
  const days = ['current', 'tomorrow'].map(d => f.danger.find(x => x.day === d)).filter(Boolean);
  let mid = days.length ? `<table class="avy-bands"><tr><th></th>${days.map(d => `<th>${d.day === 'current' ? 'Today' : 'Tomorrow'}</th>`).join('')}</tr>${['upper', 'middle', 'lower'].map(k =>
    `<tr><td>${escR(f.bands[k]?.name || k)}</td>${days.map(d => `<td>${chip(d[k])}</td>`).join('')}</tr>`).join('')}</table>` : '';
  if (f.bottom) mid += `<div class="avy-bottom"><b>Bottom line</b>${f.bottom.split('\n').map(p => `<p>${escR(p)}</p>`).join('')}</div>`;
  mid += f.problems.map(pr => `<details class="avy-prob"><summary>${roseSvg(pr.location)}<span><b>${escR(pr.name)}</b><small>${escR(pr.likelihood || '')}${pr.size.length ? ` · size ${pr.size.join('–')}` : ''}</small></span></summary>${pr.text ? pr.text.split('\n').map(p => `<p>${escR(p)}</p>`).join('') : ''}</details>`).join('');
  if (!f.problems.length) mid += '<p class="muted">No avalanche problems listed today.</p>';
  else mid += `<p class="avy-by muted">Roses: N at the top; inner ring ${escR(f.bands.upper?.name || 'upper')}, outer ring ${escR(f.bands.lower?.name || 'lower')}. Tap a problem for the forecaster's notes.</p>`;
  if (f.discussion) mid += `<details class="avy-disc"><summary>Forecast discussion</summary>${f.discussion.split('\n').map(p => `<p>${escR(p)}</p>`).join('')}</details>`;
  mid += `<p class="avy-by muted">${escR(f.author ? `${f.author}, ` : '')}${escR(z.center)} · issued ${escR(avyWhen(f.published))}${f.expires ? `, expires ${escR(avyWhen(f.expires))}` : ''} · shown here as published, through avalanche.org's public API. The center's own page is the forecast of record.</p>`;
  paint(mid);
}


// Alta forecast, shared with the route checks (Plan tab)
// (also the Alta marker on the map). With no signal it's the last saved forecast (up to SAVED_MAX_H old).
let fcPromise = null;
function altaForecast() {
  let saved = null;
  const use = raw => { try { return { raw, b: build(raw) }; } catch (e) { if (saved && raw !== saved) return use(saved); throw e; } };
  fcPromise ||= fetchAll(false, 'alta', s => { saved = s; })
    .catch(e => { if (saved) return saved; throw e; })
    .then(use)
    .catch(e => { fcPromise = null; throw e; });
  return fcPromise;
}
globalThis.altaForecast = altaForecast;
async function altaToday() {
  try {
    const { b } = await altaForecast();
    const p = b.periods.find(x => x.isDay && x.date === b.today) || b.periods.find(x => x.isDay);
    return { highF: p?.tempF ?? null, fz: p?.fz ?? null, snow: b.days[0]?.snow ?? 0 };
  } catch { return null; }
}
globalThis.altaToday = altaToday;

// Today's forecast: snow, water, rain (water not falling as snow) and the daytime high
function forecastToday(b) {
  const d = b.days[0];
  if (!d) return null;
  const hs = b.allHours.filter(h => skiDay(h.t) === d.date);
  const rain = hs.reduce((s, h) => s + (h.water || 0) * (1 - (h.frac ?? 1)), 0);
  const day = b.periods.find(p => p.isDay && p.date === d.date);
  return { snow: d.snow ?? 0, water: d.water ?? 0, rain, high: day?.tempF ?? null };
}

const $r = id => document.getElementById(id);
const escR = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const compass8 = deg => deg == null ? '' : ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8];
const chipStyle = lvl => { const g = DANGER[lvl]; return g ? `background:${g.color};color:${g.ink}${g.border ? `;box-shadow:inset 0 0 0 2px ${g.border}` : ''}` : ''; };

async function loadRisk() {
  // The last saved rating draws at once, and stays when there's no signal to fetch today's
  risk.avy = savedAvalanche(); risk.avyErr = null;
  if (risk.avy) paintButton();
  try { risk.avy = await fetchAvalanche(); } catch (e) { risk.avyErr = e.message; }
  try { risk.fc = await altaForecast(); } catch { risk.fc = null; }
  paintButton();
  renderRisk();
}

function paintButton() {
  const el = $r('avy-level');
  if (!isSaltLake(risk.zone)) {
    const z = risk.zone, lvl = z?.level;
    el.classList.toggle('stale', !!(z?.expired || z?.savedAt));
    if (z && !z.off && DANGER[lvl]) { el.textContent = `${lvl} ${DANGER[lvl].name}${z.savedAt ? ' · saved' : ''}`; el.style.cssText = chipStyle(lvl); }
    else { el.textContent = !z ? 'No zone' : z.off ? 'Off season' : z.expired ? 'Expired' : 'No rating'; el.style.cssText = ''; }
    $r('avy-btn').title = z ? `${z.center}: ${z.name}` : 'No forecast zone here';
    return;
  }
  $r('avy-btn').title = 'Utah Avalanche Center: Salt Lake';
  const lvl = risk.avy?.zone?.level;
  el.classList.toggle('stale', avyExpired(risk.avy));
  if (DANGER[lvl]) { el.textContent = `${lvl} ${DANGER[lvl].name}`; el.style.cssText = chipStyle(lvl); }
  else { el.textContent = risk.avyErr ? 'Offline' : 'No rating'; el.style.cssText = ''; }
}

function renderRisk() {
  const body = $r('avy-body');
  if (!body || $r('avy-sheet').hidden) return;
  if (!isSaltLake(risk.zone)) { renderZone(body, risk.zone); return; }
  $r('avy-title').nextElementSibling.textContent = 'UAC · Salt Lake';
  $r('uac-yt').closest('.avy-video').hidden = false;
  const z = risk.avy?.zone, lvl = z?.level, g = DANGER[lvl], old = avyExpired(risk.avy);
  let h = g
    ? `<div class="avy-hero${old ? ' stale' : ''}" style="${chipStyle(lvl)}"><span class="avy-num">${lvl}</span><span class="avy-name">${g.name}</span><span class="avy-adv">${TRAVEL_ADVICE[lvl]}</span></div>`
    : `<div class="avy-hero none"><span class="avy-num">–</span><span class="avy-name">${risk.avyErr ? 'Offline' : 'No rating'}</span><span class="avy-adv">Salt Lake zone</span></div>`;
  // a saved copy (no signal): when it was saved, or the day it was for once that's over
  const at = risk.avy?.savedAt;
  if (at && g) {
    const t = new Date(at), today = new Date().toDateString() === t.toDateString();
    const when = `${today ? '' : t.toLocaleDateString([], { weekday: 'short' }) + ' '}${t.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    const day = z.start ? new Date(Date.parse(/[Z+]/.test(z.start.slice(10)) ? z.start : z.start + 'Z')).toLocaleDateString([], { weekday: 'short' }) : '';
    h += `<div class="avy-saved${old ? ' old' : ''}">${ICON.wifiOff}<b>${old ? `${day}'s rating · expired` : `Saved ${when}`}</b></div>`;
  }
  if (z?.warning) h += `<div class="avy-warn">${ICON.alert}<b>Avalanche warning</b></div>`;

  const hist = (risk.avy?.history || []).slice(-7);
  if (hist.length) h += `<div class="avy-week">${hist.map((d, i) => `<div class="${i === hist.length - 1 ? 'today' : ''}"><i style="${chipStyle(d.rating)}">${d.rating ?? '–'}</i><span>${dow(d.date).slice(0, 2)}</span></div>`).join('')}</div>`;

  // four numbers, orange when they cross the red-flag line
  const tile = (hot, v, label) => `<div class="avy-stat${hot ? ' hot' : ''}"><b>${v}</b><span>${label}</span></div>`;
  const last = snotelDaily(risk.fc?.raw?.data?.snotel).at(-1);
  const w = [...(risk.avy?.wind || [])].reverse().find(x => x.hours > 0);
  const f0 = risk.fc ? forecastToday(risk.fc.b) : null;
  const tiles = [
    last ? tile(last.gain >= FLAGS.newSnowIn || last.water >= FLAGS.waterIn, `${last.gain}"`, 'New snow 24 h') : '',
    w ? tile(w.loadingHours >= 3, `${w.loadingHours} h${w.loadingHours && w.loadingDir != null ? ` <small>${compass8(w.loadingDir)}</small>` : ''}`, `Wind ${FLAGS.windMph}+ mph`) : '',
    f0 ? tile(f0.snow >= FLAGS.newSnowIn || f0.water >= FLAGS.waterIn, `${Math.round(f0.snow)}"`, 'Snow today') : '',
    f0 && f0.rain >= 0.05 ? tile(true, `${f0.rain.toFixed(2)}"`, 'Rain today')
      : f0 ? tile(f0.high != null && f0.high > 32, f0.high == null ? '–' : `${Math.round(f0.high)}°`, 'High today') : '',
  ].join('');
  if (tiles) h += `<div class="avy-stats">${tiles}</div>`;

  h += `<a class="cta primary" href="${escR(z?.link || UAC_SALT_LAKE)}" target="_blank" rel="noopener">Full UAC forecast ${ICON.external}</a>`;
  h += `<button class="cta" data-act="safe">${ICON.mountain}Low-angle terrain</button>`;
  body.innerHTML = h;
  body.querySelectorAll('[data-act]').forEach(b => b.onclick = () => {
    closeAvalanche();
    if (b.dataset.act === 'safe') { setMode('safe'); if (map.getZoom() < 12) map.easeTo({ zoom: 12.5 }); }
  });
}

// UAC's latest videos, in YouTube's own player; built the first time the sheet opens
function loadVideos() {
  const box = $r('uac-yt');
  if (!box || box.firstChild) return;
  // No signal: no player (it would be a blank box) until the signal's back
  const sec = box.closest('.avy-video');
  if (navigator.onLine === false) {
    sec.hidden = true;
    if (!sec.dataset.wait) { sec.dataset.wait = '1'; addEventListener('online', () => { delete sec.dataset.wait; sec.hidden = false; loadVideos(); }, { once: true }); }
    return;
  }
  const f = document.createElement('iframe');
  f.src = `https://www.youtube-nocookie.com/embed/videoseries?list=${UAC_UPLOADS}&playsinline=1&rel=0`;
  f.title = 'Utah Avalanche Center videos';
  f.allow = 'autoplay; encrypted-media; picture-in-picture; fullscreen';
  f.allowFullscreen = true;
  f.loading = 'lazy';
  box.appendChild(f);
}

function openAvalanche() {
  $r('avy-sheet').hidden = false;
  document.documentElement.classList.add('avy-open');
  renderRisk();
  loadVideos();
  $r('avy-close').focus();
}
function closeAvalanche() {
  $r('avy-sheet').hidden = true;
  document.documentElement.classList.remove('avy-open');
  if (location.hash === '#avalanche') history.replaceState(null, '', location.pathname);
  $r('avy-btn').focus();
}
globalThis.openAvalanche = openAvalanche;

$r('avy-btn').onclick = openAvalanche;
$r('avy-close').onclick = closeAvalanche;
$r('avy-sheet').addEventListener('click', e => { if (e.target.id === 'avy-sheet') closeAvalanche(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$r('avy-sheet').hidden) closeAvalanche(); });
$r('uac-yt-link').href = UAC_YOUTUBE;
loadRisk();
if (location.hash === '#avalanche') openAvalanche();
