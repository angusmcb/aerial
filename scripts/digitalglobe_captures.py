"""List DigitalGlobe/Maxar captures (catalog IDs) in the OAM STAC collection.

Usage: python3 scripts/digitalglobe_captures.py items.jsonl data/
items.jsonl: one STAC item per line ({id, bbox, p: properties, assets: {name: href}}).
Writes digitalglobe-captures.csv (one row per catalog ID) and
digitalglobe-no-id.csv (DG/Maxar-credited items whose title has no catalog ID).
viewer_groups approximates src/app/captures.ts for OAM: same upload folder,
title, capture date and sensor, resolution within 2%, touching (0.001 deg).
"""
import csv, collections, json, re, sys

ID = re.compile(r'(?<![0-9A-Za-z])([0-9A-F]{16})(?![0-9A-Za-z])')
DG = re.compile(r'digital\s*-?globe|maxar|worldview|geoeye|quickbird', re.I)
SAT = {'1010': 'QuickBird-2', '1020': 'WorldView-1', '1030': 'WorldView-2', '1040': 'WorldView-3',
       '104A': 'WorldView-3', '1050': 'GeoEye-1', '1060': 'IKONOS'}

def sat(cid): return SAT.get(cid[:4]) or ('Legion' if cid.startswith('B') else '?')
def date(p): return p.get('datetime') or p.get('start_datetime') or ''
def folder(r): return re.sub(r'/[^/]*$', '', (r['assets'].get('visual') or '').replace('http://', 'https://'))
def sensor(p): return ','.join(p.get('instruments') or [])
def provider(p): return '; '.join(x.get('name') or '' for x in p.get('providers') or [])

def touches(a, b, s=0.001):
    return a and b and a[0] <= b[2] + s and b[0] <= a[2] + s and a[1] <= b[3] + s and b[1] <= a[3] + s

def same_gsd(a, b): return not a or not b or abs(a / b - 1) < 0.02

def viewer_groups(items):
    keys = collections.defaultdict(list)
    for r in items:
        keys[(folder(r), r['p'].get('title'), date(r['p']), sensor(r['p']))].append(r)
    n = 0
    for run in keys.values():
        root = list(range(len(run)))
        def find(i):
            while root[i] != i: root[i] = root[root[i]]; i = root[i]
            return i
        for i in range(len(run)):
            for j in range(i + 1, len(run)):
                if same_gsd(run[i]['p'].get('gsd'), run[j]['p'].get('gsd')) and touches(run[i]['bbox'], run[j]['bbox']):
                    root[find(i)] = find(j)
        n += len({find(i) for i in range(len(run))})
    return n

def main(src, outdir):
    rows = [json.loads(l) for l in open(src)]
    by, noid = collections.defaultdict(list), []
    for r in rows:
        p = r['p']
        ids = set(ID.findall((p.get('title') or '').upper())) | set(ID.findall(' '.join(v or '' for v in r['assets'].values())))
        for i in ids: by[i].append(r)
        credit = provider(p) + ' ' + ' '.join(x.get('description') or '' for x in p.get('providers') or [])
        if not ids and DG.search(credit + ' ' + (p.get('title') or '')): noid.append(r)
    out = []
    for cid, items in by.items():
        dates = sorted({date(r['p'])[:10] for r in items})
        bb = [r['bbox'] for r in items if r['bbox']]
        out.append({
            'catalog_id': cid, 'satellite': sat(cid), 'capture_dates': ' '.join(dates),
            'items': len(items), 'uploads': len({folder(r) for r in items}),
            'titles': len({r['p'].get('title') for r in items}),
            'viewer_groups': viewer_groups(items),
            'gsd_m': ' '.join(sorted({f"{r['p']['gsd']:.2f}" for r in items if r['p'].get('gsd')})),
            'bbox': ','.join(f'{v:.4f}' for v in [min(b[0] for b in bb), min(b[1] for b in bb), max(b[2] for b in bb), max(b[3] for b in bb)]) if bb else '',
            'providers': ' | '.join(sorted({provider(r['p']) for r in items})),
            'licenses': ' '.join(sorted({r['p'].get('license') or '' for r in items})),
            'example_title': items[0]['p'].get('title'),
            'item_ids': ' '.join(sorted(r['id'] for r in items)),
        })
    out.sort(key=lambda x: (x['capture_dates'], x['catalog_id']))
    with open(f'{outdir}/digitalglobe-captures.csv', 'w', newline='') as f:
        w = csv.DictWriter(f, fieldnames=list(out[0])); w.writeheader(); w.writerows(out)
    with open(f'{outdir}/digitalglobe-no-id.csv', 'w', newline='') as f:
        w = csv.writer(f); w.writerow(['item_id', 'title', 'capture_date', 'provider', 'gsd_m', 'upload_folder'])
        for r in sorted(noid, key=lambda r: (folder(r), r['p'].get('title') or '')):
            p = r['p']; w.writerow([r['id'], p.get('title'), date(p)[:10], provider(p), f"{p.get('gsd') or 0:.2f}", folder(r)])
    split = [x for x in out if x['viewer_groups'] > 1]
    print(f"{len(out)} catalog IDs on {sum(x['items'] for x in out)} items; {len(split)} would show as more than one card "
          f"({sum(x['viewer_groups'] for x in split)} cards); {len(noid)} DG/Maxar items without an ID")
    return out

if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
