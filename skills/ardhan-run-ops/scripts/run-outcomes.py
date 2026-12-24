#!/usr/bin/env python3
"""Outcome audit over Ardhan run records: client repos vs agent-ardhan, before vs after a split date.

Usage: run-outcomes.py --split YYYY-MM-DD [--home ~/.ardhan] [--self agent-ardhan]

Rules (see the coding-agent-harness skill, references/improving-ardhan.md):
- build runs only; goals starting "Review !" or "Resolve the conflicts" are counted apart
- shipped = `ship` set, or a note with "MR merged" / "MR ready:"
- READY then cancelled = ready-not-shipped (usually replaced by a follow-up on the same MR), not a failure
- new tokens = input - cacheRead + output
"""
import argparse, collections, datetime, glob, json, os, statistics

ap = argparse.ArgumentParser()
ap.add_argument('--split', required=True, help='YYYY-MM-DD; runs created on or before this day are "before"')
ap.add_argument('--home', default=os.path.expanduser('~/.ardhan'))
ap.add_argument('--self', default='agent-ardhan', help='repo folder name of Ardhan itself')
a = ap.parse_args()
split = datetime.datetime.strptime(a.split, '%Y-%m-%d').date()

rows = []
for f in glob.glob(os.path.join(a.home, 'runs', '*.json')):
    try:
        rows.append(json.load(open(f)))
    except Exception:
        pass

def repo(d): return os.path.basename(str(d.get('repo', '')).rstrip('/'))
def day(ms): return datetime.datetime.fromtimestamp(ms / 1000).date()
def kind(d):
    g = str(d.get('goal'))
    return 'review' if g.startswith('Review !') else 'resolve' if g.startswith('Resolve the conflicts') else 'build'
def notes(d): return ' '.join(str(n.get('text', n) if isinstance(n, dict) else n) for n in (d.get('notes') or []))
def cls(d):
    t = notes(d)
    if d.get('ship') or 'MR merged' in t or 'MR ready:' in t: return 'shipped'
    if d.get('outcome') == 'READY': return 'ready-not-shipped'
    if d.get('outcome') == 'BLOCKED': return 'blocked'
    if 'MR closed' in t: return 'closed'
    if d.get('round') is None and d.get('stage') == 'cancelled': return 'cancelled-before-build'
    return f"other:{d.get('stage')}/{d.get('outcome')}"
def new(d):
    u = d.get('usage') or {}
    return u.get('input', 0) - u.get('cacheRead', 0) + u.get('output', 0)
def noops(d): return sum(1 for x in (d.get('history') or []) if isinstance(x, dict) and x.get('noop'))
def med(v): return round(statistics.median(v)) if v else '-'

if not rows:
    raise SystemExit(f'no run records under {a.home}/runs')
c = [d['createdAt'] for d in rows if isinstance(d.get('createdAt'), (int, float))]
print(f'{len(rows)} records, {day(min(c))} to {day(max(c))}, split after {split}')

for side in ('client', 'self'):
    for half, keep in (('before', lambda d: day(d['createdAt']) <= split), ('after', lambda d: day(d['createdAt']) > split)):
        grp = [d for d in rows if isinstance(d.get('createdAt'), (int, float)) and keep(d)
               and ((repo(d) == a.self) == (side == 'self'))]
        b = [d for d in grp if kind(d) == 'build']
        sc = [d for d in b if cls(d) == 'shipped']
        tok = sum(map(new, b)) / 1e6
        plan = [(d['execStartedAt'] - d['createdAt']) / 6e4 for d in sc if d.get('execStartedAt')]
        build = [(d['ready']['at'] - d['execStartedAt']) / 6e4 for d in sc
                 if d.get('execStartedAt') and isinstance(d.get('ready'), dict) and d['ready'].get('at')]
        wait = [(d['ship']['at'] - d['ready']['at']) / 6e4 for d in sc
                if isinstance(d.get('ship'), dict) and d['ship'].get('at') and isinstance(d.get('ready'), dict) and d['ready'].get('at')]
        print(f'\n[{side} {half}] build runs {len(b)}: ' + ', '.join(f'{k} {v}' for k, v in collections.Counter(map(cls, b)).most_common()))
        print(f'  repos: ' + ', '.join(f'{k} {v}' for k, v in collections.Counter(map(repo, b)).most_common()))
        print(f'  no-change rounds {sum(map(noops, b))} | new tokens {tok:.1f}M | per shipped {tok / max(1, len(sc)):.2f}M')
        print(f'  medians min (shipped via ship): plan->start {med(plan)}, build->READY {med(build)}, READY->ship {med(wait)} (n={len(wait)})')
        o = [d for d in grp if kind(d) != 'build']
        if o:
            print(f'  reviews/resolves {len(o)}, new tokens {sum(map(new, o)) / 1e6:.1f}M')
