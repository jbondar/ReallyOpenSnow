// Settings: everything this device remembers, in one place. Each part reads and writes the same
// storage the rest of the app uses (forecast-data.js: home, spots, alerts; app.js: 'wbca.*' map keys;
// theme.js: 'wbca.theme'), so a change here shows everywhere straight away.
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const FAV_KEY = 'wbca.favResorts';
const favs = () => lstore.get(FAV_KEY, []);
const setFavs = f => lstore.set(FAV_KEY, f);
const RESORT_KM = 4;
const kmApart = (a, b) => Math.hypot((a.lat - b.lat) * 111, (a.lon - b.lon) * 111 * Math.cos(a.lat * Math.PI / 180));
let resorts = [];

// A searched place as a resort (a ski area within 4 km of one), or a spot of its own
async function placeOf(p) {
  if (p.k === 'r') { const r = resorts.find(r => kmApart(r.point, p) < RESORT_KM); if (r) return { resort: r }; }
  return { spot: { id: spotId(p.lat, p.lon), name: p.name, k: p.k, ft: p.ft || null, area: [p.area, p.st].filter(Boolean).join(', ') || undefined, lat: +(+p.lat).toFixed(3), lon: +(+p.lon).toFixed(3) } };
}
const nameOf = id => resorts.find(r => r.id === id)?.name || savedSpots().find(s => s.id === id)?.name || id;
const hrefOf = id => resorts.some(r => r.id === id) ? `forecast?r=${id}` : (s => s ? spotHref(s) : `forecast?r=${encodeURIComponent(id)}`)(savedSpots().find(s => s.id === id));

/* ---------- home forecast ---------- */
function renderHome() {
  const id = homeId();
  $('home-now').innerHTML = id
    ? `<span><b><a href="${esc(hrefOf(id))}">${esc(nameOf(id))}</a></b><small>Your home forecast</small></span><button class="st-x" id="home-clear">Clear</button>`
    : `<span><b>None</b><small>Search below to pick one</small></span>`;
  $('home-clear')?.addEventListener('click', () => { setHome(null); renderHome(); });
}

/* ---------- your places ---------- */
function renderPlaces() {
  const rows = [
    ...favs().map(id => ({ id, kind: 'resort', name: nameOf(id), sub: resorts.find(r => r.id === id)?.canyon || 'Resort' })),
    ...savedSpots().map(s => ({ id: s.id, kind: 'spot', name: s.name || s.id, sub: [s.ft ? `${Math.round(s.ft).toLocaleString('en-US')} ft` : '', s.area].filter(Boolean).join(' · ') || 'Spot' })),
  ];
  $('places-list').innerHTML = rows.length ? rows.map(p => `<div class="st-row"><span><b><a href="${esc(hrefOf(p.id))}">${esc(p.name)}</a></b><small>${esc(p.sub)}</small></span>
      <button class="st-x" data-rm="${esc(p.id)}" data-kind="${p.kind}">Remove</button></div>`).join('')
    : '<p class="st-empty">Nothing saved yet.</p>';
  $('places-list').querySelectorAll('[data-rm]').forEach(b => b.onclick = () => {
    const id = b.dataset.rm;
    if (b.dataset.kind === 'resort') setFavs(favs().filter(x => x !== id));
    else { if (homeId() === id) { b.textContent = 'Home forecast: clear it first'; return; } unsaveSpot(id); }
    renderPlaces();
  });
}

/* ---------- powder alerts ---------- */
async function renderAlerts(msg, bad) {
  const cfg = alertCfg(), el = $('alerts-body');
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent), standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  let h = '<p class="muted">A notification when the next 48 hours show at least the amount below at a place you follow. Checked each morning and evening. Follow a place with the bell on its forecast page.</p>';
  if (!pushOK()) h += `<p class="st-empty">${ios && !standalone ? 'On iPhone, alerts need this app on your Home Screen: tap Share, then Add to Home Screen, and open it from there.' : "This browser can't receive notifications."}</p>`;
  else {
    if (Notification.permission === 'denied') h += '<p class="st-msg bad">Notifications are blocked for this site. Allow them in your browser or phone settings.</p>';
    h += `<label class="st-row"><span><b>Alert me at</b><small>New snow in 48 hours, every place you follow</small></span>
      <select id="alert-min">${[3, 6, 9, 12, 18, 24].map(v => `<option value="${v}"${v === cfg.min ? ' selected' : ''}>${v}" or more</option>`).join('')}</select></label>`;
    h += cfg.places.length ? cfg.places.map(p => `<div class="st-row"><span><b><a href="${esc(hrefOf(p.id))}">${esc(p.name || p.id)}</a></b><small>Following</small></span><button class="st-x" data-unfollow="${esc(p.id)}">Stop</button></div>`).join('')
      : '<p class="st-empty">Not following any places.</p>';
  }
  if (msg) h += `<p class="st-msg${bad ? ' bad' : ''}">${esc(msg)}</p>`;
  el.innerHTML = h;
  const save = async next => {
    try { await sendAlertCfg(next); lstore.set(ALERTS_KEY, next); renderAlerts('Saved.'); }
    catch (e) { renderAlerts(`Couldn't save: ${e.message}`, true); }
  };
  $('alert-min')?.addEventListener('change', ev => { const next = { ...alertCfg(), min: +ev.target.value }; next.places.length ? save(next) : (lstore.set(ALERTS_KEY, next), renderAlerts('Saved.')); });
  el.querySelectorAll('[data-unfollow]').forEach(b => b.onclick = () => save({ ...alertCfg(), places: alertCfg().places.filter(p => p.id !== b.dataset.unfollow) }));
}

/* ---------- appearance ---------- */
function renderTheme() {
  const glare = localStorage.getItem('wbca.theme') === 'glare';
  $('theme-now').textContent = glare ? 'Glare: high-contrast light, for bright sun on snow' : 'Dark';
  $('theme-btn').textContent = glare ? 'Use dark' : 'Use glare mode';
}
$('theme-btn').addEventListener('click', () => {
  // theme.js owns the theme: its own toggle handles the switch
  const t = document.createElement('button'); t.dataset.themeToggle = ''; t.hidden = true; document.body.appendChild(t); t.click(); t.remove();
  renderTheme();
});

/* ---------- map ---------- */
const PACES = [600, 800, 1000, 1200, 1500, 2000];
function renderPace() {
  const v = lstore.get('wbca.pace', 1000);
  $('pace').innerHTML = [...new Set([...PACES, v])].sort((a, b) => a - b).map(p => `<option value="${p}"${p === v ? ' selected' : ''}>${p.toLocaleString('en-US')} ft/hour${p === 1000 ? ' (typical)' : ''}</option>`).join('');
}
$('pace').addEventListener('change', ev => lstore.set('wbca.pace', +ev.target.value));

/* ---------- offline and storage ---------- */
const mb = b => b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(0.1, b / 1e6).toFixed(1)} MB`;
async function renderStorage(msg) {
  const el = $('storage-body');
  const est = await navigator.storage?.estimate?.().catch(() => null);
  let tiles = 0, terrain = 0;
  if ('caches' in window) for (const k of await caches.keys()) {
    const n = (await (await caches.open(k)).keys()).length;
    if (k.startsWith('atlas-tiles')) tiles += n; else if (k.startsWith('atlas-terrain')) terrain += n;
  }
  const tours = Object.keys(lstore.get('wbca.offline', {})).length, trips = lstore.get('wbca.trips', []).length;
  el.innerHTML = `
    <div class="st-row"><span><b>Saved for no signal</b><small>${tours ? `${tours} tour map${tours > 1 ? 's' : ''} saved, ` : ''}${tiles.toLocaleString('en-US')} map tiles and ${terrain.toLocaleString('en-US')} terrain tiles cached${est ? ` · this site uses ${mb(est.usage || 0)}` : ''}</small></span>
      <button class="st-x" id="clear-maps"${tiles + terrain ? '' : ' disabled'}>Delete maps</button></div>
    <div class="st-row"><span><b>Recorded trips</b><small>${trips ? `${trips} on this device` : 'None'}</small></span>${trips ? '<a class="st-x" href="backcountry" style="display:grid;place-items:center">Open</a>' : ''}</div>
    ${msg ? `<p class="st-msg">${esc(msg)}</p>` : ''}`;
  $('clear-maps')?.addEventListener('click', async () => {
    for (const k of await caches.keys()) if (k.startsWith('atlas-tiles') || k.startsWith('atlas-terrain')) await caches.delete(k);
    lstore.set('wbca.offline', {});
    renderStorage('Saved maps deleted. They download again as you use the map.');
  });
}

/* ---------- reset ---------- */
$('reset-all').addEventListener('click', async () => {
  if (!confirm('Forget your home forecast, places, alerts, saved maps, recorded trips and map settings on this device?')) return;
  try { if (alertCfg().places.length) await sendAlertCfg({ ...alertCfg(), places: [] }); } catch { /* the server drops dead subscriptions itself */ }
  Object.keys(localStorage).filter(k => k.startsWith('wbca.') || k.startsWith('avy-v1')).forEach(k => localStorage.removeItem(k));
  if ('caches' in window) for (const k of await caches.keys()) if (k.startsWith('atlas-tiles') || k.startsWith('atlas-terrain')) await caches.delete(k);
  location.reload();
});

/* ---------- searches: pick the home forecast, add a place ---------- */
function bindSearch(sel, pick) {
  const box = document.querySelector(sel);
  const wait = setInterval(() => { if (box.classList.contains('search')) { clearInterval(wait); box.onPick = async p => { await pick(await placeOf(p)); box.querySelector('input').value = ''; }; } }, 50);
}
bindSearch('#home [data-search]', ({ resort, spot }) => {
  if (spot && !isSaved(spot.id)) saveSpot(spot);
  setHome(resort ? resort.id : spot.id);
  renderHome(); renderPlaces();
});
bindSearch('#places [data-search]', ({ resort, spot }) => {
  if (resort) { if (!favs().includes(resort.id)) setFavs([...favs(), resort.id]); }
  else saveSpot(spot);
  renderPlaces();
});

(async () => {
  resorts = await loadResorts().catch(() => []);
  renderHome(); renderPlaces(); renderAlerts(); renderTheme(); renderPace(); renderStorage();
  if (location.hash) document.querySelector(location.hash)?.scrollIntoView();
})();
