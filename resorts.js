// Resorts list: one card per resort, like a favourites page, each with the same next 15 days as its
// forecast page (snowbars.js), what fell before today off to the left, and its mountains in shaded
// relief behind (img/relief, tools/resort_relief.py). A card with a 6"+ day in the next 5 glows orange
// and its 6"+ days snow. Starred resorts sort to the top; each card opens that resort's full forecast
// (forecast?r=<id>). Saved spots, places starred from a search (search.js, forecast?r=@lat,lon), get
// cards here too, and the home forecast sorts first. Data and maths come from forecast-data.js.
const $ = id => document.getElementById(id);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ft = v => Math.round(v).toLocaleString('en-US');

const FAV_KEY = 'wbca.favResorts';
const favs = () => { try { return JSON.parse(localStorage.getItem(FAV_KEY)) || []; } catch { return []; } };
const setFavs = f => { try { localStorage.setItem(FAV_KEY, JSON.stringify(f)); } catch { /* private mode: stars just don't stick */ } };

let resorts = [];
const got = {};   // id -> { raw, b } or { error }

const order = () => {
  const f = favs(), h = homeId(), mark = r => (r.id === h ? 2 : 0) + (r.spot || f.includes(r.id) ? 1 : 0);
  return [...resorts].sort((a, b) => (mark(b) - mark(a)) || resorts.indexOf(a) - resorts.indexOf(b));
};
const shortDate = d => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });

function cardBody(r) {
  const x = got[r.id];
  if (!x) return '<div class="rc-wait" aria-busy="true"><div class="skeleton" style="height:200px"></div></div>';
  if (x.error) return `<div class="banner warn rc-wait">${ICON.alert}<div><b>Forecast unavailable</b>${esc(x.error)}</div></div>`;
  return next15(x.b, pastDays(x.raw, x.b), { stacked: true });
}
const powSoon = r => got[r.id]?.b?.days.slice(0, 5).some(d => (d.snow ?? 0) >= POWDER_IN - 0.5);

function render() {
  const f = favs(), today = localKey(new Date()).slice(0, 10);
  // A card redrawn when its forecast arrives keeps where its strip was swiped to
  const at = {};
  $('list').querySelectorAll('.st-scroll.has-past[data-opened]').forEach(s => { at[s.closest('.rcard').dataset.id] = s.scrollLeft; });
  const h = homeId();
  $('list').innerHTML = order().map(r => {
    const star = r.spot ? true : f.includes(r.id);
    const opening = r.spot ? '' : !r.opening ? 'Opening TBA' : r.opening > today ? `Opens ${shortDate(r.opening)}` : '';
    const pill = r.id === h ? '<span class="pill home">Home</span>' : opening ? `<span class="pill warn">${opening}</span>` : '';
    return `<article class="rcard nx${powSoon(r) ? ' pow' : ''}${r.spot ? ' spot' : ''}" data-id="${esc(r.id)}" data-href="${esc(forecastHref(r))}"${r.spot ? '' : ` style="--relief:url('img/relief/${r.id}.jpg')"`}>
      <a class="rc-link" href="${esc(forecastHref(r))}" aria-label="${esc(r.name)} full forecast"></a>
      <header>
        ${resortBadge(r)}
        <div class="rc-name"><div class="rc-title"><h2>${esc(r.name)}</h2>${pill}</div><p>${r.point.ft ? `${ft(r.point.ft)} ft · ` : ''}${esc(r.canyon)}</p></div>
        <button class="icon-btn star${star ? ' on' : ''}" data-star="${esc(r.id)}" aria-pressed="${star}" aria-label="${r.spot ? 'Remove' : star ? 'Unstar' : 'Star'} ${esc(r.name)}">${ICON.star}</button>
      </header>
      ${cardBody(r)}
    </article>`;
  }).join('');
  $('list').querySelectorAll('.st-scroll.has-past').forEach(s => { const v = at[s.closest('.rcard').dataset.id]; if (v != null) s.dataset.at = v; });
  fitStrips();
}

async function load(force) {
  $('status').textContent = 'Loading…';
  $('refresh').classList.add('spin');
  try { resorts = await loadResorts(); } catch (e) { $('status').textContent = `Couldn't load the resort list: ${e.message}`; $('refresh').classList.remove('spin'); return; }
  // Saved spots after the resorts; one that can't be looked up (no signal, first time) is left out
  const spots = await Promise.all(savedSpots().map(s => resortById(s.id).catch(() => null)));
  resorts = [...resorts, ...spots.filter(Boolean)];
  if (force) resorts.forEach(r => delete got[r.id]);
  render();
  // A saved forecast too old to reuse is drawn at once and replaced when the fresh one arrives; if
  // that fails, the saved one stays
  await Promise.all(resorts.map(r => fetchAll(force, r.id, s => { got[r.id] = { raw: s, b: build(s) }; render(); $('status').textContent = 'Saved forecasts · updating…'; })
    .then(raw => { got[r.id] = { raw, b: build(raw) }; })
    .catch(e => { if (!got[r.id]?.raw) got[r.id] = { error: e.message }; })
    .finally(render)));
  const ok = resorts.filter(r => got[r.id]?.raw);
  const at = Math.min(...ok.map(r => got[r.id].raw.at));
  const saved = ok.some(r => got[r.id].raw.saved);
  $('refresh').classList.remove('spin');
  $('status').innerHTML = ok.length ? `${saved ? 'Saved' : 'Updated'} ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}${saved ? ", couldn't update" : ''}` : 'Forecasts unavailable';
}

$('list').addEventListener('click', ev => {
  // The strip sits above the card's link so it can be swiped; a tap on it opens the forecast too
  const strip = ev.target.closest('.st-scroll');
  if (strip) { location.href = strip.closest('.rcard').dataset.href; return; }
  const btn = ev.target.closest('[data-star]');
  if (!btn) return;
  const id = btn.dataset.star, f = favs();
  // A spot's star removes it from the list (and as home); a resort's moves it up or back
  if (id.startsWith('@')) {
    unsaveSpot(id); if (homeId() === id) setHome(null);
    resorts = resorts.filter(r => r.id !== id);
  } else setFavs(f.includes(id) ? f.filter(x => x !== id) : [...f, id]);
  render();
});
$('refresh').onclick = () => load(true);
$('legend').innerHTML = snowLegend();
load(false);
