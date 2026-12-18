// Home page: search any place (search.js); the home forecast, chosen with the ⌂ button on any forecast
// page or in Settings, as a card with its next 15 days (snowbars.js); and your places, the starred
// resorts and saved spots, each a link to its forecast.
const homeEsc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
(async () => {
  const box = document.getElementById('home-fc'), esc = homeEsc;
  const id = homeId();
  if (!id) {
    box.innerHTML = `<p class="home-hint">No home forecast yet. Search a place or open a resort and tap ${ICON.home}, or pick one in <a href="settings#home">Settings</a>.</p>`;
    return;
  }
  let r;
  try { r = await resortById(id); } catch (e) { box.innerHTML = `<p class="home-hint">Couldn't load your home forecast: ${esc(e.message)}</p>`; return; }
  const head = `<a class="home-link" href="${esc(forecastHref(r))}"><span class="home-name"><b>${esc(r.name)}</b><small>${r.point.ft ? `${Math.round(r.point.ft).toLocaleString('en-US')}\u00a0ft · ` : ''}${esc(r.canyon || '')}</small></span><span class="go">${ICON.chev}</span></a>`;
  const draw = raw => { box.innerHTML = head + next15(build(raw), pastDays(raw, build(raw)), { stacked: true }); fitStrips(); };
  box.innerHTML = head + '<div class="skeleton" style="height:180px"></div>';
  try { draw(await fetchAll(false, r.id, draw)); }
  catch (e) { if (!box.querySelector('.st-scroll')) box.innerHTML = head + `<p class="home-hint">Forecast unavailable: ${esc(e.message)}</p>`; }
})();
(async () => {
  const el = document.getElementById('home-places'), esc = homeEsc;
  let favIds = [];
  try { favIds = JSON.parse(localStorage.getItem('wbca.favResorts')) || []; } catch { /* none */ }
  const resorts = favIds.length ? await loadResorts().catch(() => []) : [];
  const rows = [
    ...favIds.map(id => resorts.find(r => r.id === id)).filter(Boolean).map(r => ({ href: forecastHref(r), name: r.name, sub: r.canyon || 'Resort' })),
    ...savedSpots().map(sp => ({ href: spotHref(sp), name: sp.name || sp.id, sub: [sp.ft ? `${Math.round(sp.ft).toLocaleString('en-US')} ft` : '', sp.area].filter(Boolean).join(' · ') || 'Spot' })),
  ];
  if (!rows.length) return;
  el.innerHTML = `<h2>Your places <a href="settings#places">Edit</a></h2>` + rows.map(p => `<a class="place-row" href="${esc(p.href)}"><b>${esc(p.name)}</b><small>${esc(p.sub)}</small>${ICON.chev}</a>`).join('');
  el.hidden = false;
})();
