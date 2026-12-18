// Search any place: peaks, passes, bowls, ski areas, SNOTEL stations and towns across the western US
// (worker/places.js, data/places.tsv). Fills every <div data-search> on the page with a search box.
// Choosing a place opens its forecast (forecast?r=@lat,lon). A ski area that is one of the hand-made
// resorts opens that resort's page instead, which has its cams, calibration and report. A page can
// take the place itself instead (the map flies to it): set box.onPick = place => …
(() => {
  const SEARCH_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>';
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ftStr = v => v ? `${Math.round(v).toLocaleString('en-US')} ft` : '';
  const RESORT_KM = 4;   // a searched ski area this close to a resort's point is that resort
  const kmApart = (a, b) => Math.hypot((a.lat - b.lat) * 111, (a.lon - b.lon) * 111 * Math.cos(a.lat * Math.PI / 180));

  async function hrefFor(p) {
    if (p.k === 'r' && typeof loadResorts === 'function') {
      try {
        const r = (await loadResorts()).find(r => kmApart(r.point, p) < RESORT_KM);
        if (r) return `forecast?r=${r.id}`;
      } catch { /* the resort list didn't load: the place's own forecast is fine */ }
    }
    return spotHref({ id: spotId(p.lat, p.lon), name: p.name, k: p.k, ft: p.ft, area: [p.area, p.st].filter(Boolean).join(', ') });
  }

  function mount(box) {
    const id = `sr-${Math.random().toString(36).slice(2, 8)}`;
    box.classList.add('search');
    box.innerHTML = `<label class="search-field">${SEARCH_SVG}
        <input type="search" placeholder="${esc(box.dataset.placeholder || 'Search any peak, pass, resort or town')}" autocomplete="off" spellcheck="false"
          role="combobox" aria-expanded="false" aria-controls="${id}" aria-autocomplete="list" aria-label="Search places"></label>
      <ul class="search-results" id="${id}" role="listbox" hidden></ul>`;
    const input = box.querySelector('input'), list = box.querySelector('ul');
    let results = [], active = -1, timer = 0, ctl = null;

    const close = () => { list.hidden = true; input.setAttribute('aria-expanded', 'false'); active = -1; };
    const paint = () => {
      list.innerHTML = results.length ? results.map((p, i) => `<li role="option" id="${id}-${i}" data-i="${i}" aria-selected="${i === active}">
          <span class="sr-kind k-${esc(p.k)}">${esc(p.kind)}</span>
          <span class="sr-name">${esc(p.name)}</span>
          <span class="sr-meta">${esc([p.area, p.st].filter(Boolean).join(', '))}${p.ft ? ` · ${ftStr(p.ft)}` : ''}</span></li>`).join('')
        : `<li class="sr-none">${esc(list.dataset.msg || 'No places found')}</li>`;
      list.hidden = false; input.setAttribute('aria-expanded', 'true');
      if (active >= 0) input.setAttribute('aria-activedescendant', `${id}-${active}`); else input.removeAttribute('aria-activedescendant');
    };
    const go = async i => {
      const p = results[i]; if (!p) return;
      input.blur(); close();
      if (box.onPick) { input.value = p.name; box.onPick(p); return; }
      location.href = await hrefFor(p);
    };

    async function query(q) {
      ctl?.abort(); ctl = new AbortController();
      try {
        const r = await fetch(`api/places?q=${encodeURIComponent(q)}`, { signal: ctl.signal });
        if (!r.ok) throw new Error(r.status);
        results = await r.json(); active = results.length ? 0 : -1; list.dataset.msg = 'No places found';
      } catch (e) {
        if (e.name === 'AbortError') return;
        results = []; list.dataset.msg = navigator.onLine === false ? 'Search needs a connection' : "Search isn't answering right now";
      }
      if (input.value.trim() === q) paint();
    }

    input.addEventListener('input', () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) { ctl?.abort(); results = []; close(); return; }
      timer = setTimeout(() => query(q), 120);
    });
    input.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') { close(); return; }
      if (!results.length || list.hidden) return;
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        active = (active + (ev.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
        paint();
      } else if (ev.key === 'Enter') { ev.preventDefault(); go(Math.max(0, active)); }
    });
    input.addEventListener('focus', () => { if (results.length && input.value.trim().length >= 2) paint(); });
    // pointerdown, not click: the input's blur would close the list before a click lands
    list.addEventListener('pointerdown', ev => { const li = ev.target.closest('[data-i]'); if (li) { ev.preventDefault(); go(+li.dataset.i); } });
    document.addEventListener('pointerdown', ev => { if (!box.contains(ev.target)) close(); });
    if (box.hasAttribute('data-autofocus')) input.focus();
    return input;
  }

  window.mountSearch = mount;
  document.querySelectorAll('[data-search]').forEach(mount);
})();
