// Home page: search any place (search.js), and the home forecast, chosen with the ⌂ button on any
// forecast page, as a card with its next 15 days (snowbars.js) above the Resorts and Backcountry tiles.
(async () => {
  const box = document.getElementById('home-fc');
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const id = homeId();
  if (!id) {
    box.innerHTML = `<p class="home-hint">Search a place or open a resort, then tap ${ICON.home} to see its forecast here first.</p>`;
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
