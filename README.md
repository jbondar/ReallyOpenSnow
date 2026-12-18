# ReallyOpenSnow

Snow forecasts for ski resorts and any spot, avalanche danger from every US center, and a 3D backcountry map (deepest in the Central Wasatch, with terrain models for Tahoe and Colorado). Static site with no build step.

## Run locally

```bash
python3 -m http.server 8080 -d ~/wasatch-bc-atlas
```

Then open http://localhost:8080.

## Files

- `index.html`, `home.css`: home screen, two tiles (Resorts, Backcountry) and a small radar button in the corner for Forecast Accuracy. Every other page has a tab bar with Home and the same three (`theme.js`; the Backcountry map hides it and has the same links in its menu); a tab or back arrow for the page you're on scrolls to the top, and one for the page you just came from steps back to it rather than stacking another copy. Pages cross-fade where the browser supports view transitions
- `resorts.html`, `resorts.css`, `resorts.js`: the resorts as cards, each with the same next 15 days as its forecast page (swipe back for the last 15; each day's date sits under its weekday) and opening day, over its mountains in shaded relief; a card with a 6"+ day in the next 5 glows orange and its 6"+ days snow. Starred ones sort first, each opens its forecast
- `img/relief/`: the shaded-relief pictures behind the resort cards, from `tools/resort_relief.py`
- `snowbars.js`: the Next 15 days, on a forecast page and the resorts list (each ski day's total on top of a night and a day bar; what fell on the 15 days before off to the left, one muted bar a day, the strip opening at today), the snow colours (snow, mix, rain, 6"+ day) and the weather glyphs
- `backcountry.html`, `backcountry.css`, `app.css`: the 3D map, full screen (no tab bar on this page). Photo or Topo base, zoom to 19; turn ±90° and a 360° spin beside the zoom buttons (the turn buttons on mouse screens only); the shading's colour key on the map. A Menu button opens one page at a time: Tours › a canyon › its tours, the picked tour (also a card beside the Menu button), Base map, Shading › Avalanche rose, Layers, and Home / Resorts / Accuracy. On phones the menu rises from the bottom and drags down to close; on wide screens it pops up from its button
- `app.js`: map, layers, avalanche rose, tours, and the tour card (distance, gain, time, high point; Start tour records your GPS track on the phone, Past tours lists those recordings, Learn more folds the profile, hazard numbers, runs, UAC slides and sources)
- `risk.js`, `avalanche.js`: the Avalanche sheet (today's UAC rating, the last 7 days, four red-flag numbers, UAC's YouTube videos) and its red-flag thresholds
- `tools/terrain_wasatch.py`: AutoATES-method terrain class and runout reach tiles (`tiles/runout/`) for the Central Wasatch, Lake Tahoe and seven Colorado areas (`--region`; the list is `REGIONS`, mirrored in `dem.js`), the tours (`data/tours.geojson`, from `tools/tours.json`: computed lines, map slope/aspect at each named run, avalanche-death locations nearby) and NHD streams. Needs `tools/requirements.txt`
- `manifest.webmanifest`, `sw.js`, `icon-*.png`: add-to-home-screen app and offline shell. The app's own files are served from a cache made for each deploy, so pages open without waiting on the network; the worker stamps the deploy's version into `sw.js`, and a deploy reaches phones as one set (a page opened in the seconds before it switches over reloads once). With no signal: map tiles and the app's terrain tiles come from caches kept across deploys (a tour viewed, or saved with "Save this tour's map", draws on the skin track; bump `TERRAIN` in `sw.js` after rebuilding `tiles/`), the map shows the last saved UAC rating (up to 3 days, marked with when it was saved, or as expired once its day is over) and the last saved Alta forecast (up to 48 hours), and the UAC video player waits for signal
- `dem.js`: terrain maths shared by the page and workers (Terrarium decode, Horn slope/aspect). Past the elevation data's zoom 15, and for 512 px tiles on sharp screens, slope is worked out at the data's own pixels and the gradient blended between them, so the slope bands stay smooth to zoom 18; ATES and runout classes are drawn the same way from their zoom-13 tiles, each pixel taking the class with the most weight among its four nearest data pixels
- `tile-worker.js`: renders slope / aspect / rose-match / ATES / runout tiles off the main thread
- `lib/`: MapLibre GL JS 5.24.0, unchanged from the npm package (BSD-3 licence alongside), served with the app so the map doesn't depend on a CDN
- `forecast.html`, `forecast.css`, `forecast.js`: one resort's snow forecast, `forecast.html?r=alta|snowbird|brighton|solitude|palisades` (next 15 days with a night/day bar per ski day; day/night, weather video, UDOT Cottonwoods' newest Instagram posts (Alta), hourly, live cams with picture age, trail map, observed, NWS discussion, models)
- `forecast-data.js`: fetches and blends the forecast data for a resort; shared by the forecast, resorts and home pages and the map panel
- `data/resorts.json`: each resort's forecast point, SNOTEL, NWS grid, base/peak, opening day and cams, with sources
- `snow.js`: snow maths (Alta's measured snow-to-water ratio, rain/snow split, Kuchera for Palisades Tahoe, weighted blends)
- `tools/calibrate.py <resort>`: measures each model's corrections at that resort's SNOTEL (water by lead day, storm direction, temperature by month and in storm hours); writes `data/<resort>_calibration.json`
- `scorecard.html`, `scorecard.js`: Forecast Accuracy, how each resort's forecast has done against its SNOTEL (`?r=<resort>`). Alta also scores temperature and the wind correction; since 2026-12-18 the morning job saves the other resorts' forecasts (`rsnap:<resort>:<date>`) and readings (`robs:<resort>:<date>`) too, scored on water and snow
- `worker/index.js`, `wrangler.jsonc`: Cloudflare Worker that serves the site and, each morning, saves the forecast, Atwater readings and Hidden Peak wind (KV), learns the wind correction, and serves `/api/scorecard`, `/api/corrections`, `/api/avalanche` (UAC Salt Lake danger and history from avalanche.org, plus saved Hidden Peak wind) `/api/uphill` (Alta's uphill-travel status, read off alta.com/uphill-travel), `/api/report` (Alta's snow report), `/api/widget` (for the iPhone widget: Alta's ski days for the coming week built as the Alta page builds them, minus the NWS line, with Alta's report and the Salt Lake danger, cached 30 min), `/api/video?r=` (newest weather videos) and `/api/camtimes?r=` (when each cam picture was taken) `/photo/{z}/{x}/{y}.jpg` (the map's aerial photo at zooms 15–17, kept in Cloudflare's cache) and `/api/om/forecast|ensemble|previous` (Open-Meteo for the resorts' own points, kept 15 min in Cloudflare's cache; the forecast pages use it when Open-Meteo doesn't answer the phone directly, as it limits each internet address). It also serves `sw.js` with the deploy's version added to the cache name
- `data/`: data snapshots, each with its source recorded inside the file
- `tools/osm_routes.py`: ski routes mapped in OpenStreetMap for Tahoe and the Colorado areas, minus in-bounds ones (`data/osm_routes.geojson`)
- `settings.html`, `settings.js`, `settings.css`: Settings (the gear in the tab bar, which becomes a rail down the left on a wide screen): home forecast, your places, powder alerts, theme, uphill pace, how to move the map (Shift + scroll rotates, Alt + scroll tilts, a twist in Safari), offline storage, and a reset. Everything is kept on the device
- `search.js`, `home.js`, `worker/places.js`: search any place, and the home forecast. The search box (home, Resorts, and the magnifier on a forecast page) asks `api/places`, which searches `data/places.tsv` in the worker: 57,000 ski areas, SNOTEL stations, and the western states' summits, passes, bowls, ridges and towns. A place opens as a spot, `forecast?r=@lat,lon`; a searched ski area within 4 km of a resort opens that resort. `api/spot` gives a spot its NWS grid and time zone (api.weather.gov), terrain height (Open-Meteo) and nearest SNOTEL within 40 km. The ☆ by a forecast's name saves a spot to the Resorts list (or stars a resort); ⌂ makes it the home forecast, the card at the top of the home screen
- `worker/avy.js`: every US avalanche center through avalanche.org's public API: the national zones with today's rating (`api/avyzones`, the map's Avalanche danger layer), the zone a point is in (`api/avyat`, the strip on forecast pages) and one zone's forecast (`api/avyforecast`: danger by band, problems with their aspects and elevations, bottom line, discussion; HTML turned into plain text). UAC gives only the rating there, so UAC Salt Lake keeps its own sheet
- `worker/alerts.js`, `worker/push.js`: powder alerts. The bell on a forecast page follows that place; the morning job and an evening run (`POST /api/alerts`, same `x-run-key`) work out the next 48 hours with the page's own blend and send a Web Push message when a followed place shows the chosen amount. Web Push is done with Web Crypto only (VAPID and aes128gcm); the key pair is made on first use and kept in KV. Subscriptions are accepted only for the browser makers' push services. On iPhone, alerts need the app added to the Home Screen
- Weather on the map (Layers › Weather): radar (NEXRAD composite as Iowa Environmental Mesonet's public tiles, refreshed when a new scan is out), heavy snow chance (NOAA WPC's chance of 4, 8 or 12 inches for days 1–3, `api/wpcsnow`), and snow depth (NOAA NOHRSC's daily snow analysis, drawn by NOAA's map service); Sun and shade (a hillshade lit from the sun's real azimuth and height at the map's centre for a time picked today, sunrise to sunset; it shows how squarely each slope faces the sun, not shadows cast by ridges); and Snow stations (`worker/snotel.js`): every active SNOTEL station's latest daily depth, its 1- and 3-day change, and snow water against the station's median for the date, collected from USDA's AWDB by the morning job and the evening run (about 900 stations in batches of 100, a minute or so) and kept in KV
- Draw a route (Menu): tap to add points; the bar shows distance, gain and loss, time at your pace, high and low, the steepest slope and how much is 30°+, with a profile coloured by slope (the same 3DEP data as the shading). It doubles as the measure tool. GPX: open a file (Menu › Open a GPX file; thinned to a point every 20 m), and save the drawn route, a tour line or a recorded trip as GPX (shared as a file on phones, downloaded elsewhere)
- Local reports (Report tab): the avalanche center's bottom line, and each resort's `local` forecasters in `data/resorts.json`. Free blogs' newest post titles come from their public feeds (`api/local`, only feeds listed there); OpenSnow's Daily Snows are a paid product and are linked, not copied
- `tools/build_places.py`: builds `data/places.tsv` from USGS GNIS (the 2021 archive, the last with elevations), OpenSkiMap's ski areas (© OpenStreetMap contributors, ODbL) and USDA's station list; sources and usage in the file

## Deploy

Live at https://wasatch-bc-atlas.mattsanford.workers.dev (Cloudflare Workers, static assets plus `worker/index.js`).

```bash
npx wrangler@4 deploy
```

`.assetsignore` keeps the worker, tools and git files off the public site. The nightly job runs at 12:30 UTC; `POST /api/run` with the `x-run-key` header (the `RUN_KEY` worker secret) runs it by hand.

## Data rule

No invented data. Every number comes from one of these sources:

Avalanche information has a stricter rule, because a mistake there can kill someone:
- Every danger rating, problem and bottom line shown links to the avalanche center's own forecast page (the forecast of record), and says when it was issued and when it expires.
- A rating past its end time is never drawn as current: the zone loses its colour, and the map button, sheet, tap popup and forecast pages say "Expired" and send you to the center. A copy saved for no signal says when it was saved.
- Anything this app works out itself is labelled as such: which of the forecast's problems fall on a tapped slope ("matched by this app"), and the terrain class and runout model ("a computer model, not a field-checked ATES map"). Where the model hasn't been run, the map says so and draws nothing (Low-angle mode included), rather than showing ground as free of avalanche terrain.


| Data | Source |
|---|---|
| Elevation, slope, aspect, route stats | AWS Terrain Tiles (Terrarium; USGS 3DEP in the US), calculated in the browser |
| Basemaps | USGS The National Map: Topo, and Imagery Only to zoom 16; past that, USGS NAIP Plus (imagery.nationalmap.gov, public domain; a winter, snow-on flight over the Cottonwoods) drawn as 1024 px images by the worker |
| Avalanche paths | Utah SGID Avalanche Paths (1989 Wasatch Canyons Master Plan), State of Utah UPLAN copy, snapshot 2026-10-12 |
| Forecast zones | UGRC SGID, UAC Forecast Zones |
| Route ratings and stats | Utah Avalanche Center route pages (`data/uac_routes.json`) |
| Elevation bands | UAC Salt Lake advisories: <8,000′, 8,000–9,500′, >9,500′ |
| Snow per inch of water (Utah resorts) | Shape: NWS co-op station ALTA (420072, 8,710 ft) daily new snow and water via ACIS, by the Atwater SNOTEL's hourly temperature while it fell, every day with 0.20"+ of water since October 2022. Level: moved to Alta's mid-mountain study plot (9,662 ft, the snow Alta reports), daily new snow and water from alta.com/weather (`tools/alta_plot_history.py`, kept out of the repo), fitted on 90 whole storms: the table read 1.5°F warmer and 14% higher (`tools/snow_ratio.py`, written into `data/<resort>_calibration.json`). Checked by replaying past forecasts (`tools/backtest_snow.mjs`): over 52 storms from Nov 2024 to Nov 2026, the day-ahead forecast came to 97% of the plot's snow (the co-op-only table 78%, Kuchera 134%) |
| Resort forecast models | Open-Meteo forecast and ensemble APIs (NBM, ECMWF, GFS, GEM; ECMWF and GFS ensembles), fetched live |
| Correction factors | Open-Meteo Previous Runs API vs each resort's SNOTEL, winters 2024–25 and 2025–26 (`data/<resort>_calibration.json`): 1308 Atwater (Alta), 766 Snowbird, 366 Brighton (Brighton and Solitude, which has none of its own) |
| Resort forecast points | Alta: the original point (40.5884, −111.6386, 9,895 ft). Others: on the OpenStreetMap ski-area outline at the height halfway between base and peak, from AWS Terrain Tiles |
| Base and peak heights, opening days | Ski Utah resort pages and its 2026–27 opening-dates list (Oct 1, 2026) |
| Live cams | Alta's and Snowbird's own cam pictures (Alta: alta.com/weather, its DigitalOcean and PrismCam feeds; Snowbird: snowbird.com webcams, HDRelay), shown as published and reloaded every minute; Brighton's and Solitude's own YouTube live streams, in YouTube's player; Palisades Tahoe's cams load inside its own page, so the app links there |
| Snow level, NWS snow, alerts, forecast discussion | NWS api.weather.gov, each resort's grid cell (Alta SLC 108,167; Snowbird 107,166; Brighton 110,166; Solitude 109,167) |
| Observed snow | Each resort's SNOTEL (above), fetched live |
| Past 15 days (swipe back on Next 15 days) | Alta: its mid-mountain plot's daily new snow (Alta's report, `/api/report`). Other resorts: their SNOTEL's daily snow-depth gain, as on What fell (fresh snow settles, so it can run under what fell) |
| Resort card backgrounds | Shaded relief from AWS Terrain Tiles (Terrarium; USGS 3DEP in the US), zoom 13 around each forecast point, lit from the northwest (`tools/resort_relief.py`) |
| Alta snow report (24 h on What fell, Report tab) | Alta's own report on alta.com/weather (the `window.Alta` data its page is built from): 24 h snow, storm total, base, season total, mid (9,662 ft) and top-of-Collins (10,443 ft) temperatures, wind, road status, lifts and runs open, and the mid-mountain plot's new snow and water hour by hour for the last 25 hours (step 9 below); read by the worker (`/api/report`), cached 15 min. Other resorts: their SNOTEL and the forecast's current hour |
| Trail map (Alta) | Alta's 2026–27 trail map as published on alta.com/plan-your-trip (the image shown there, and the PDF it links to), loaded from Alta's own image host |
| Weather video (Alta) | Meteorologist Chris Tomer's daily Mountain Weather Update (YouTube @TheChristomer): newest uploads from the channel's public YouTube feed via the worker (`/api/video`, cached 30 min), played in YouTube's player |
| Cam picture age | Each cam picture's Last-Modified header, read by the worker (`/api/camtimes`); PrismCam's clock runs ahead, so Alta's Mount Baldy and Albion Basin show none |
| Temperature and storm-direction corrections | Open-Meteo Previous Runs (temperature, and precipitation to find storm hours) and archived GFS 700 mb wind vs each resort's SNOTEL, winters 2024–25 and 2025–26 |
| Wind correction (Alta only) | Learned nightly from NWS station HDP (Hidden Peak) vs saved Alta forecasts |
| Avalanche danger and history | Utah Avalanche Center via the avalanche.org public API (overall rating only; the rose and problems need a UAC API token). The line under the rating is the first sentence of the danger scale's travel advice (avalanche.org) |
| Avalanche videos | Utah Avalanche Center's YouTube channel (@UtahAvalancheCenter), its uploads playlist in YouTube's player |
| Road status (Alta page) | UDOT Cottonwoods on Instagram (@udotcottonwoods): Instagram's own profile embed (instagram.com/udotcottonwoods/embed), cropped to its row of newest posts, and a link |
| Red-flag thresholds | avalanche.org "Loading / Loading Rate" (12" new snow or 1" water in 24 h); Avalanche Canada glossary, wind transport (25–40 km/h ≈ 15 mph+) |
| Terrain class (ATES) and runout reach | AutoATES v2.0 method and default thresholds (Toft et al. 2024, github.com/AutoATES/AutoATES-v2.0), simplified; USFS/NLCD Tree Canopy Cover 2025. Central Wasatch; Lake Tahoe (Castle Peak to Carson Pass and Mt Rose); Colorado: Front Range and Summit County, Cameron Pass and RMNP, Steamboat and Rabbit Ears, Aspen and Independence Pass, Crested Butte and Kebler, Red Mountain Pass and Silverton, Wolf Creek Pass. Modelled with the same thresholds everywhere and not field-checked in any of them |
| Tour endpoints | OpenStreetMap (© OpenStreetMap contributors, ODbL), USGS GNIS, the WBSkiing.com location list, Powder Project; ids in `tools/tours.json`. A few objectives are the highest ground within 250–450 m of a sourced point (labelled so). Lines are computed, not surveyed, except Suicide Chute (OpenStreetMap way 1382646254) |
| Tour names | Matt's photos: onX Backcountry screenshots, a Reddit comment, White Cloud Concierge's list; plus UAC route pages. Names only; onX lines were never traced |
| Tour guides | WBSkiing Guide (wbsguide.com) route pages: trailheads, skin tracks, vertical, distance, run difficulty/slope/aspect; Powder Project line stats; UAC route ratings; UAC avalanche reports read one by one (linked on each row). Paraphrased, each note linked to its page |
| Avalanche deaths near a tour | WBSkiing.com location list, entries of type AvalancheFatality (`data/avalanche_deaths_wbs.json`) |
| Access status | Alta uphill travel (alta.com, live); Mill Creek road (Salt Lake County 3/15/2026 update, Trails Utah) |
| Avalanche paths, Colorado | Colorado Avalanche Information Center, Colorado Highway Avalanche Paths (© 2025, CC BY-NC-ND 4.0; arcgis.com item dfb863f741db4a9eada18e0881cd2c8f). Read from CAIC's own map service in the browser when the map is over Colorado and drawn as published, not stored or altered here. Highway corridors only: CAIC's layer leaves out the backcountry and ski areas. No public slide-path map was found for Tahoe; the Runout layer is the substitute there |
| Ski routes beyond the Wasatch | OpenStreetMap ways tagged piste:type=skitour, or piste:type=downhill with piste:grooming=backcountry, outside mapped ski areas (`tools/osm_routes.py` → `data/osm_routes.geojson`; © OpenStreetMap contributors, ODbL 1.0). Shown as mapped, each linked to its way; not checked by this app |
| Streams (terrain traps) | USGS National Hydrography Dataset, large-scale flowlines |
| Route-planning rules of thumb | Cody Townsend's route-planning talk: vertical ÷ hourly pace, overhead hazard time, creek-bed traps, low-angle terrain (~20–25°) with nothing above on high-danger days, map slope misses micro-features |
| Recorded tours | Your phone's GPS (browser Geolocation API) while the app is open; climb from the 3DEP elevation under each fix with a 5 m dead band; kept only on the phone (localStorage) |

## How the snow forecast is made

The app shows the numbers only; this is the method behind them (it used to sit behind the Models tab).

1. **Water.** Hourly precipitation from NBM, ECMWF, GFS and GEM at the resort's forecast point, via Open-Meteo.
2. **Resort correction.** Each model's water is multiplied by its factor for that lead day (1–7; days 8–15 use day 7's), measured over two winters (Nov 15 – Apr 15) against the resort's SNOTEL. Models with smaller day-to-day error after correction get more weight in the blend.
3. **Storm direction.** Each day is labelled by its 700 mb wind (NW, W, SW, other); each model's water is scaled again for that direction, pulled toward no change where there were few wet days.
4. **Temperature.** Each model's temperature is corrected against the SNOTEL in 3-hour blocks: a table by calendar month, averaged (Alta only) with a rolling 14-day bias re-measured each morning, plus a storm-hour adjustment in hours with precipitation.
5. **Snow per inch of water.** Utah resorts: Alta's measured table by temperature (row above), applied at the SNOTEL's height (forecast-point temperature plus `offset_f`), giving snow as Alta's mid-mountain plot measures it. Rain counts as no snow, so this covers the rain/snow split and the density in one step. Palisades Tahoe: rain/snow split from 32°F (all snow) to 37.4°F (all rain), Jennings et al. 2018, and the Kuchera ratio.
6. **Days 5–15.** The average of the 82 ECMWF and GFS ensemble runs, corrected the same way, instead of the four-model blend.
7. **Odds and ranges.** The same steps on all 82 ensemble runs give the chance of 6"+; the likely range is the middle half of the runs centred on the blend, widened by running the forecast 1.8°F warmer and colder (`TEMP_SPREAD_F`).
8. **Everything else** (temperature, feels like, wind, cloud, freezing level) is the weighted blend of the four models; snow level is the NWS grid's, for about 7 days. Wind at Alta is corrected nightly against Hidden Peak.
9. **Hours already gone (Alta).** Each hour Alta's mid-mountain plot (9,662 ft) has measured counts its new snow and water instead of the forecast's, for every model, ensemble run and the NWS line alike, so a day under way is what fell so far plus the forecast for the rest. The plot's last 25 hours come with Alta's report (`/api/report`, `hourly`); the models are fetched from the day before so today's evening before (6 pm to midnight) is in it.

**Spots** (any searched place) get the same blend uncorrected: no resort calibration (steps 2, 3 and 4's monthly table), and snow from the rain/snow split and the Kuchera ratio, as Palisades Tahoe. The page marks this as a generic snow ratio.

Bars are blue when at least 85% of the water falls as snow, green when at most 15% does, purple in between, orange for any 6"+ day. Days run 6 pm to 6 pm.

## Checked and not used

- **PEAKS 2.0-style inversion correction** (2026-10-26). OpenSnow says models run too warm in valleys on calm, clear nights. At Atwater, after the month and hour temperature table, calm (≤5 mph), clear (≤25% cloud) nights show no consistent leftover bias: NBM was 5.5°F too warm in 2024–25 but 2°F too cold in 2025–26, GFS flips sign too, and ECMWF runs about 1–2°F too cold rather than warm. Alta's basin drains cold air rather than pooling it, so the correction isn't applied.

## Run your own copy

The live site deploys only from the maintainer's machine; no Cloudflare credentials live in this repo or on GitHub. To run the Worker yourself, on your own Cloudflare account:

```bash
npx wrangler@4 kv namespace create SCORE      # put the id it prints into wrangler.jsonc
npx wrangler@4 secret put RUN_KEY             # any long random string; guards POST /api/run
npx wrangler@4 deploy
```

The pages work without the Worker too (see Run locally); the scorecard and saved wind just stay empty.

## Contributing

Fork the repo and open a pull request against `main`. Keep to the data rule above: any new number needs a source in the table. Never commit keys, tokens or `.dev.vars`.

## License

The code is MIT licensed (`LICENSE`). MapLibre GL JS in `lib/` keeps its own BSD-3 licence. The files in `data/` and `tiles/` are derived from the sources in the table above and stay under those sources' terms, including OpenStreetMap data (© OpenStreetMap contributors, ODbL). Tour notes paraphrase and link the pages they came from. Resort logos are each resort's trademark, so they aren't in the repo: `logos/` is git-ignored, and without it the app shows each resort's initials instead. The home-screen app icon is Alta's own (alta.com/icons/android-chrome-512x512.png, saved as `logos/app-icon-512.png` and scaled to 192 and 180); a copy without `logos/` can point the `apple-touch-icon` links and `manifest.webmanifest` back at the plain `icon-*.png` files. The home page's Resorts and Backcountry tiles use pictures Matt supplied, also kept in `logos/`: the two photos (`tile-resorts-photo.webp`, `tile-backcountry-photo.webp`), the Alta mountain sticker (`tile-alta-sticker.png`) and the Cottonwood Canyons "Roads to Recreation" seal (`tile-cottonwood.png`), each cut out of its background; without them the tiles show their plain art.

This is a planning aid, not an avalanche forecast. Check the Utah Avalanche Center and make your own decisions in the field.
