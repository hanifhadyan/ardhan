#!/usr/bin/env python3
"""Step-by-step flow data of finished Ardhan runs, for a board/dashboard mock-up that replays them.

Usage: run-flow-data.py <RUN> [<RUN> ...] > data.json
Reads ~/.ardhan/runs/<RUN>.json plus `git log baseCommit..ready.head` in the run's repo.
Only board-safe fields leave: titles, labels, step states, models, timings, tokens, file paths with +/- lines,
commit subjects, finding titles (the last two are reviewer/agent text: get the user's yes before a real board sends them).
Runs need `ready.head` and `worktree.baseCommit` (READY or done runs).
"""
import json, os, re, subprocess, sys

RUNS = os.path.expanduser('~/.ardhan/runs')
FILE_TOOLS = re.compile(r'^(Read|Edit|Write|MultiEdit|NotebookEdit|read_file|write_file|patch)$')  # = src/follow.js
COLUMN = {'worktree': 'implement', 'baseline': 'implement', 'implement': 'implement',
          'review': 'review', 'cross-check': 'review', 'review-ui': 'review', 'review-ux': 'review', 'review-security': 'review',
          'tester': 'test', 'repair': 'repair', 'debugger': 'repair'}
ROLE = {'implement': 'implementer', 'repair': 'repairer', 'debugger': 'debugger', 'review': 'reviewer',
        'cross-check': 'cross-check', 'tester': 'tester', 'review-ui': 'ui-reviewer', 'review-ux': 'ux-reviewer'}


def column(key):
    return 'checks' if key.startswith('check:') else COLUMN.get(key, 'implement')


def safe_activity(text):  # same rule as board.js safeActivity: tool name only, path only for file tools
    if not text:
        return None
    tool, *rest = str(text).split(' ')
    if FILE_TOOLS.match(tool):
        return f"{tool} {re.sub(r'^.*/[.]ardhan/worktrees/[^/]+/[^/]+/', '', ' '.join(rest))}".strip()
    return tool


def commits(repo, base, head):
    out = subprocess.run(['/usr/bin/git', '-C', repo, 'log', '--no-merges', '--reverse', '--format=@@%H\t%ct\t%s',
                          '--numstat', f'{base}..{head}'], capture_output=True, text=True, check=True).stdout
    res, cur = [], None
    for line in out.splitlines():
        if line.startswith('@@'):
            sha, ct, subj = line[2:].split('\t', 2)
            cur = {'sha': sha[:9], 'at': int(ct) * 1000, 'subject': subj, 'files': []}
            res.append(cur)
        elif line.strip() and cur:
            a, d, path = line.split('\t', 2)
            cur['files'].append({'path': path, 'add': int(a) if a.isdigit() else 0, 'del': int(d) if d.isdigit() else 0})
    return res


def build(run_id):
    r = json.load(open(f'{RUNS}/{run_id}.json'))
    wt, head = r['worktree'], r['ready']['head']
    steps = []
    for i, s in enumerate(r['steps']):
        if s['key'] == 'worktree' and i > 0:
            continue  # worktree re-entry after a resume
        steps.append({'i': len(steps), 'key': s['key'], 'label': s['label'], 'col': column(s['key']), 'state': s['state'],
                      'round': s.get('round'), 'task': s.get('task'), 'start': s.get('startedAt'), 'end': s.get('endedAt'),
                      'detail': (s.get('detail') or '').split('\n')[0][:160] or None, 'agents': [], 'commits': []})
    # agents carry no task id: match by role, start within 15 s, closest start+end, each step used once
    used = set()
    for a in r['agents']:
        cands = [s for s in steps if ROLE.get(s['key']) == a['role'] and s['start'] and s['i'] not in used
                 and abs(a['startedAt'] - s['start']) < 15000]
        best = min(cands, key=lambda s: abs(a['startedAt'] - s['start']) + abs((a.get('endedAt') or 0) - (s['end'] or 0)), default=None)
        if best:
            used.add(best['i'])
            t = a.get('tokens') or {}
            best['agents'].append({'role': a['role'], 'model': a['model'], 'effort': a.get('effort'), 'out': t.get('output', 0),
                                   'new': t.get('input', 0) + t.get('output', 0), 'cached': t.get('cacheRead', 0),
                                   'last': safe_activity(a.get('activity'))})
    # the record has no per-step files: a commit goes to the last implement/repair step that started before it,
    # restricted to the task whose tasks[].files hold all its paths (parallel tasks overlap in time)
    task_files = {t['id']: set((t.get('files') or {}).keys()) for t in (r.get('tasks') or [])}
    for c in commits(r['repo'], wt['baseCommit'], head):
        paths = {f['path'] for f in c['files']}
        task = next((tid for tid, fs in task_files.items() if paths and paths <= fs), None)
        owner = None
        for s in steps:
            if s['start'] and s['start'] <= c['at'] + 5000 and s['col'] in ('implement', 'repair') and (task is None or s['task'] in (task, None)):
                owner = s
        (owner or steps[0])['commits'].append(c)
    planners = [a for a in r['agents'] if a['role'] == 'planner']
    return {
        'id': r['id'], 'title': r['spec']['title'], 'repo': os.path.basename(r['repo']), 'branch': wt['branch'],
        'mr': (r.get('mr') or {}).get('url'), 'stage': r['stage'], 'created': r['createdAt'],
        't0': steps[0]['start'] if steps else r.get('execStartedAt'),  # execStartedAt moves on a resume; use the first step
        'readyAt': r['ready']['at'], 'head': head[:9],
        'plan': {'agents': len(planners), 'questions': len(r.get('questions') or []), 'assumptions': len(r.get('assumptions') or [])},
        'criteria': [{'id': c['id'], 'text': c['text'][:90], 'status': c['status']} for c in r.get('criteria', [])],
        'tasks': [{'id': t['id'], 'title': t['title'], 'state': t.get('state'),
                   'files': [{'path': p, 'lines': v['lines']} for p, v in (t.get('files') or {}).items()]} for t in (r.get('tasks') or [])],
        'files': [{'path': p, 'lines': v['lines']} for p, v in (r.get('files') or {}).items()],
        'checks': r.get('checks'), 'proof': r.get('proofCounts'),
        'usage': {k: (r.get('usage') or {}).get(k) for k in ('input', 'output', 'cacheRead', 'calls')},
        'rounds': [{'round': h.get('round'), 'findings': [{'sev': f['severity'], 'file': f['file'], 'title': f['title'][:110]}
                                                          for f in h.get('findings', [])]} for h in r.get('history', [])],
        'steps': steps,
    }


if __name__ == '__main__':
    json.dump([build(x) for x in sys.argv[1:]], sys.stdout)
