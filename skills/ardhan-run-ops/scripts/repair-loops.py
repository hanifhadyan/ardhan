#!/usr/bin/env python3
"""Repair-loop audit over Ardhan run records: how often build runs go back into repair, and on what.

Usage: repair-loops.py --since YYYY-MM-DD [--home ~/.ardhan] [--worst 10]

Per side (client repos vs agent-ardhan, and client runs split bug-like / feature by goal keywords):
runs, READY in round 1, mean rounds, runs with >= 3 rounds, runs where an item came back after a repair,
debugger steps, and open items by kind (ac:, cross:, check:, review:, test:, ...). Then the worst client runs.

Caveats: `len(history)` also counts no-op re-checks, re-reviews and rounds after a resume, so a high count is
not proof of a repair loop: read ~/.ardhan/logs/<RUN>.log for the worst runs, and `git log -S` in agent-ardhan for a
fix that already landed. The bug / feature split is a keyword guess on the goal text: label it as rough.
"""
import argparse, collections, datetime, glob, json, os, re

ap = argparse.ArgumentParser()
ap.add_argument('--since', required=True)
ap.add_argument('--home', default=os.path.expanduser('~/.ardhan'))
ap.add_argument('--worst', type=int, default=10)
a = ap.parse_args()
cut = datetime.datetime.strptime(a.since, '%Y-%m-%d').timestamp() * 1000
BUG = re.compile(r'\b(fix|bug|broken|error|crash|regress|fails?|wrong|not working|issue)\b', re.I)


def kind(t):
    m = re.match(r'\s*([a-z]+):', t or '')
    return m.group(1) if m else 'other'


rows = []
for f in glob.glob(os.path.join(a.home, 'runs', '*.json')):
    try:
        d = json.load(open(f))
    except Exception:
        continue
    if d.get('kind') in ('review', 'resolve') or not d.get('history') or (d.get('execStartedAt') or 0) < cut:
        continue
    h = d['history']
    seen, repeats = set(), 0
    for r in h:
        cur = {(t or '')[:80] for t in (r.get('items') or [])}
        repeats += len(cur & seen)
        seen |= cur
    repo = os.path.basename(d.get('repo', '').rstrip('/'))
    rows.append(dict(
        id=d['id'], repo=repo, self=repo == 'agent-ardhan', bug=bool(BUG.search(d.get('goal', '')[:300])),
        rounds=len(h), repeats=repeats,
        kinds=collections.Counter(kind(t) for r in h for t in (r.get('items') or [])),
        dbg=sum(1 for s in d.get('steps', []) if (s.get('key') or '').startswith('debugger')),
        title=((d.get('spec') or {}).get('title') or d.get('goal', ''))[:70]))


def summ(rs, label):
    if not rs:
        print(f'{label}: no runs')
        return
    n = len(rs)
    r1 = sum(r['rounds'] == 1 for r in rs)
    tot = collections.Counter()
    for r in rs:
        tot.update(r['kinds'])
    print(f"{label}: n={n} READY-round1={r1} ({100 * r1 // n}%) mean rounds={sum(r['rounds'] for r in rs) / n:.2f} "
          f">=3 rounds={sum(r['rounds'] >= 3 for r in rs)} repeat-item runs={sum(bool(r['repeats']) for r in rs)} "
          f"debugger steps={sum(r['dbg'] for r in rs)} items={dict(tot.most_common())}")


client = [r for r in rows if not r['self']]
summ(client, 'client all')
summ([r for r in client if r['bug']], 'client bug-like (rough)')
summ([r for r in client if not r['bug']], 'client feature (rough)')
summ([r for r in rows if r['self']], 'agent-ardhan')
print('\nworst client runs (read their logs before naming a lever):')
for r in sorted(client, key=lambda r: -r['rounds'])[:a.worst]:
    print(r['id'], r['repo'], 'bug' if r['bug'] else 'feat', 'rounds', r['rounds'], 'repeats', r['repeats'],
          'dbg', r['dbg'], dict(r['kinds']), '|', r['title'])
