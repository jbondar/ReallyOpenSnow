#!/usr/bin/env python3
"""Backcountry ski routes mapped in OpenStreetMap, for the regions beyond the Wasatch's own tours.

What's kept, for each region in terrain_wasatch.REGIONS except the Wasatch (its tours are curated in
tools/tours.json):
  - ways tagged piste:type=skitour (a skin track up), and
  - ways tagged piste:type=downhill + piste:grooming=backcountry (a mapped backcountry descent),
  - but not ones that run mostly inside a ski area (landuse=winter_sports): those are in-bounds runs
    or uphill routes on the resort's own terrain, not backcountry,
  - and not unnamed scraps under 300 m.
Each line keeps its OpenStreetMap way id, so the app links back to the way. Lines and names are as
mapped; nothing is computed or renamed. Data © OpenStreetMap contributors, ODbL 1.0: the output file
is a derived database under the same licence.

Run:  python3 -I tools/osm_routes.py            (asks Overpass; a minute or two)
      python3 -I tools/osm_routes.py raw.json   (from a saved Overpass answer, {region: elements})
Output: data/osm_routes.geojson
"""
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'tools'))
OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.kumi.systems/api/interpreter']
MIN_UNNAMED_M = 300


def regions():
    # REGIONS lives in terrain_wasatch.py; read it without importing numpy and friends
    src = open(os.path.join(ROOT, 'tools', 'terrain_wasatch.py')).read()
    block = src[src.index('REGIONS = {'):src.index('\n}\n', src.index('REGIONS = {')) + 2]
    ns = {}
    exec(block, ns)
    return {k: v for k, v in ns['REGIONS'].items() if k != 'wasatch'}


def overpass(bbox):
    w, s, e, n = bbox
    bb = f'{s},{w},{n},{e}'
    q = (f'[out:json][timeout:120];(way["piste:type"="skitour"]({bb});way["piste:type"="downhill"]["piste:grooming"="backcountry"]({bb});'
         f'way["landuse"="winter_sports"]({bb});relation["landuse"="winter_sports"]({bb}););out geom tags;')
    for attempt in range(5):
        for host in OVERPASS:
            try:
                req = urllib.request.Request(host, data=urllib.parse.urlencode({'data': q}).encode(), headers={'User-Agent': 'reallyopensnow-build'})
                return json.load(urllib.request.urlopen(req, timeout=180))['elements']
            except Exception as e:
                print(f'  {host}: {e}', file=sys.stderr)
                time.sleep(5)
        time.sleep(20)
    raise SystemExit('Overpass kept failing')


def rings_of(el):
    """Ski-area outlines as lists of (lon, lat) rings: closed ways, and relations' outer members."""
    if el['type'] == 'way' and el.get('geometry') and len(el['geometry']) > 3:
        return [[(p['lon'], p['lat']) for p in el['geometry']]]
    if el['type'] == 'relation':
        return [[(p['lon'], p['lat']) for p in m['geometry']] for m in el.get('members', [])
                if m.get('role') in ('outer', '') and m.get('geometry') and len(m['geometry']) > 3]
    return []


def in_ring(x, y, ring):
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, yi = ring[i]
        xj, yj = ring[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def length_m(pts):
    d = 0.0
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        d += math.hypot((x2 - x1) * 111320 * math.cos(math.radians(y1)), (y2 - y1) * 110540)
    return d


def build(elements, region, bbox):
    areas = []
    for el in elements:
        if el.get('tags', {}).get('landuse') == 'winter_sports':
            for r in rings_of(el):
                xs, ys = [p[0] for p in r], [p[1] for p in r]
                areas.append((r, (min(xs), min(ys), max(xs), max(ys)), el.get('tags', {}).get('name')))
    out, dropped_in, dropped_short = [], 0, 0
    for el in elements:
        t = el.get('tags', {})
        if el['type'] != 'way' or t.get('landuse') == 'winter_sports' or not el.get('geometry'):
            continue
        pts = [(p['lon'], p['lat']) for p in el['geometry']]
        # inside the region (a way crossing its edge counts once, where most of it lies)
        if sum(bbox[0] <= x <= bbox[2] and bbox[1] <= y <= bbox[3] for x, y in pts) * 2 < len(pts):
            continue
        inside = sum(any(b[0] <= x <= b[2] and b[1] <= y <= b[3] and in_ring(x, y, r) for r, b, _ in areas) for x, y in pts)
        if inside * 2 > len(pts):
            dropped_in += 1
            continue
        name = t.get('name') or t.get('piste:name')
        m = length_m(pts)
        if not name and m < MIN_UNNAMED_M:
            dropped_short += 1
            continue
        out.append({'type': 'Feature', 'properties': {
            'id': f'w{el["id"]}', 'name': name, 'kind': 'up' if t.get('piste:type') == 'skitour' else 'down',
            'difficulty': t.get('piste:difficulty'), 'region': region, 'm': round(m),
        }, 'geometry': {'type': 'LineString', 'coordinates': [[round(x, 6), round(y, 6)] for x, y in pts]}})
    return out, dropped_in, dropped_short


def main():
    regs = regions()
    saved = json.load(open(sys.argv[1])) if len(sys.argv) > 1 else None
    feats = []
    for k, (name, bbox) in regs.items():
        els = saved[k] if saved and k in saved else overpass(bbox)
        f, din, dshort = build(els, k, bbox)
        feats += f
        print(f'{k:18} kept {len(f):3} ({sum(x["properties"]["kind"] == "up" for x in f)} up, {sum(x["properties"]["kind"] == "down" for x in f)} down); '
              f'dropped {din} inside ski areas, {dshort} short unnamed', file=sys.stderr)
    # a way that falls in two overlapping regions once
    seen, uniq = set(), []
    for f in feats:
        if f['properties']['id'] not in seen:
            seen.add(f['properties']['id'])
            uniq.append(f)
    with open(os.path.join(ROOT, 'data', 'osm_routes.geojson'), 'w') as fh:
        json.dump({'type': 'FeatureCollection',
                   'attribution': 'Data © OpenStreetMap contributors, ODbL 1.0 (openstreetmap.org/copyright). Built by tools/osm_routes.py on ' + time.strftime('%Y-%m-%d'),
                   'features': uniq}, fh, separators=(',', ':'))
    print(f'{len(uniq)} routes written', file=sys.stderr)


if __name__ == '__main__':
    main()
