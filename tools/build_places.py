#!/usr/bin/env python3
"""Build data/places.tsv: the search index for "forecast anywhere" (search.js).

One line per place:  name | kind | lat | lon | ft | state | area | extra
  kind  r ski area (OpenSkiMap), n SNOTEL station (USDA), s summit, g pass/gap,
        b bowl/basin, d ridge, t town (USGS GNIS)
  ft    elevation in feet, 0 if unknown (the forecast then uses the model's terrain)
  area  county, or "" for ski areas
  extra SNOTEL station triplet, for its readings

Sources, all public domain or ODbL:
  USGS GNIS Domestic Names, the 2021 archive, the last release with elevations:
    https://prd-tnm.s3.amazonaws.com/StagedProducts/GeographicNames/Archive/MainDomestic/<ST>_Features_20210825.txt
  OpenSkiMap ski areas (OpenStreetMap contributors, ODbL):
    https://tiles.openskimap.org/geojson/ski_areas.geojson
  USDA NRCS AWDB stations:
    https://wcc.sc.egov.usda.gov/awdbRestApi/services/v1/stations?networkCds=SNTL&activeOnly=true

Usage: build_places.py <gnis dir> <ski_areas.geojson> <stations.json> <out.tsv>
"""
import glob
import json
import os
import sys

# Lowest elevation kept per state, in feet: snow terrain starts much lower near the coast and north.
MIN_FT = {'AK': 0, 'WA': 1500, 'OR': 1500, 'CA': 3000}
MIN_FT_DEFAULT = 4000
KINDS = {'Summit': 's', 'Gap': 'g', 'Basin': 'b', 'Ridge': 'd', 'Populated Place': 't'}
# Populated places that are rarely what anyone searches a snow forecast for
TOWN_SKIP = ('Subdivision', 'Mobile Home', 'Trailer', 'Estates', 'Addition', 'Apartments', 'RV Park')


def clean(s):
    return s.replace('|', '/').replace('\t', ' ').replace('\n', ' ').strip()


def gnis(path):
    out = []
    for fn in sorted(glob.glob(os.path.join(path, '*_2021.txt'))):
        with open(fn, encoding='utf-8-sig') as f:
            head = f.readline().rstrip('\n').split('|')
            ix = {k: i for i, k in enumerate(head)}
            for line in f:
                c = line.rstrip('\n').split('|')
                kind = KINDS.get(c[ix['FEATURE_CLASS']])
                if not kind:
                    continue
                st, ft = c[ix['STATE_ALPHA']], c[ix['ELEV_IN_FT']]
                if not ft or int(ft) < MIN_FT.get(st, MIN_FT_DEFAULT):
                    continue
                name = clean(c[ix['FEATURE_NAME']])
                if kind == 't' and any(w in name for w in TOWN_SKIP):
                    continue
                lat, lon = float(c[ix['PRIM_LAT_DEC']]), float(c[ix['PRIM_LONG_DEC']])
                if not lat or not lon:
                    continue
                out.append((name, kind, lat, lon, int(ft), st, clean(c[ix['COUNTY_NAME']]), ''))
    return out


def centroid(geom):
    if geom['type'] == 'Point':
        return geom['coordinates']
    ring = geom['coordinates'][0] if geom['type'] == 'Polygon' else max((p[0] for p in geom['coordinates']), key=len)
    xs, ys = [p[0] for p in ring], [p[1] for p in ring]
    return [sum(xs) / len(xs), sum(ys) / len(ys)]


def ski_areas(fn):
    out = []
    for f in json.load(open(fn))['features']:
        p = f['properties']
        place = (p.get('places') or [{}])[0]
        if place.get('iso3166_1Alpha2') != 'US' or not p.get('name') or p.get('status') in ('abandoned', 'disused'):
            continue
        lon, lat = centroid(f['geometry'])
        s = p.get('statistics') or {}
        lo, hi = s.get('minElevation'), s.get('maxElevation')
        # The forecast point sits mid-mountain, as the hand-made resorts' do
        ft = round((lo + hi) / 2 * 3.28084) if lo and hi else 0
        st = (place.get('iso3166_2') or 'US-').split('-')[1]
        out.append((clean(p['name']), 'r', lat, lon, ft, st, '', ''))
    return out


def snotel(fn):
    out = []
    for s in json.load(open(fn)):
        if s.get('networkCode') != 'SNTL' or s.get('latitude') is None:
            continue
        out.append((clean(s['name']) + ' SNOTEL', 'n', s['latitude'], s['longitude'], round(s.get('elevation') or 0),
                    s.get('stateCode', ''), clean(s.get('countyName') or ''), s['stationTriplet']))
    return out


def main(gdir, ski, sta, out):
    rows = ski_areas(ski) + snotel(sta) + gnis(gdir)
    seen, lines = set(), []
    for name, kind, lat, lon, ft, st, area, extra in rows:
        key = (name.lower(), round(lat, 2), round(lon, 2))
        if key in seen:
            continue
        seen.add(key)
        lines.append(f'{name}|{kind}|{lat:.4f}|{lon:.4f}|{ft}|{st}|{area}|{extra}')
    with open(out, 'w') as f:
        f.write('\n'.join(lines) + '\n')
    counts = {}
    for l in lines:
        counts[l.split('|')[1]] = counts.get(l.split('|')[1], 0) + 1
    print(f'{len(lines)} places, {os.path.getsize(out) / 1e6:.2f} MB:', counts)


if __name__ == '__main__':
    main(*sys.argv[1:5])
