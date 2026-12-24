# Real test of `ardhan proof-report` from a run worktree: one PASS/FAIL line per spec rule.
# Runs in an ISOLATED ardhan home (a copy of the run record): proofDir() follows that home, and other needs-you chats
# of the same run may be writing ~/.ardhan/proof/<RUN> at the same time, so never test in the shared folder.
# Before running: put real inputs in <S>/inputs/ (step1.png, step2.png: screenshots of public pages;
# api.json: a real JSON response without tokens, e.g. `gh api ... --jq`; rec.webm: a recording, may be generated with
# ffmpeg lavfi, about 3 s). Run from ~ (not inside the worktree). Afterwards: `git -C $WT status --short` must stay empty.
import json, os, re, shutil, subprocess

RUN = 'A-<project>-<n>'                     # the READY run's own id
WT = '<worktree.path from ~/.ardhan/runs/RUN.json>'
S = os.environ.get('S', os.path.expanduser(f'~/.hermes/cache/scratch/{RUN}-rt'))  # run-specific scratch
HOME = f'{S}/home'
P = f'{HOME}/proof/{RUN}'
IDX = f'{P}/index.html'
os.makedirs(f'{HOME}/runs', exist_ok=True); os.makedirs(f'{P}/rt', exist_ok=True)
shutil.copy(os.path.expanduser(f'~/.ardhan/runs/{RUN}.json'), f'{HOME}/runs/')
for f in ('step1.png', 'step2.png', 'api.json', 'rec.webm'):
    shutil.copy(f'{S}/inputs/{f}', f'{P}/rt/{f}')
os.environ['ARDHAN_HOME'] = HOME   # child processes inherit the isolated home
CLI = ['node', f'{WT}/bin/ardhan.mjs', 'proof-report', RUN]
res = []

def cli(manifest, ffmpeg=None, name='m'):
    path = f'{S}/{name}.json'
    json.dump(manifest, open(path, 'w'))
    if ffmpeg: os.environ['ARDHAN_FFMPEG'] = ffmpeg
    r = subprocess.run(CLI + ['--manifest', path, '--host', 'hermes'], capture_output=True, text=True, timeout=300, cwd=os.path.expanduser('~'))
    os.environ.pop('ARDHAN_FFMPEG', None)
    return r.returncode, (r.stdout + r.stderr).strip()

def row(name, ok, detail=''):
    res.append(ok); print(('PASS ' if ok else 'FAIL ') + name + (' | ' + detail if detail else ''))

def case(status='pass', **kw):
    c = dict(criterion='AC', surface='HTTP', input='GET /x', expected='200', actual='200', status=status); c.update(kw); return c

def dur(p):
    if not os.path.exists(p): return ''
    return subprocess.run(['ffprobe', '-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p], capture_output=True, text=True).stdout.strip()

r = subprocess.run(CLI + ['--host', 'hermes'], capture_output=True, text=True)
row('no --manifest: prints proof folder', r.returncode == 0 and P in r.stdout)

good = {'flows': [
  {'name': 'steps-flow', 'steps': [{'image': 'rt/step1.png', 'caption': 'one'}, {'image': 'rt/step2.png', 'caption': "two <b>x</b> it's"}],
   'cases': [case(criterion='plain pass', media=[{'path': 'rt/step1.png', 'caption': 'c'}]),
             case('fail', criterion='refused auth', input='token: missing', actual='500 <img src=x onerror=alert(1)>', media=[{'path': 'rt/api.json', 'caption': 'c'}]),
             case('not-run', criterion='tenant', reason='</script><script>alert(2)</script>'),
             case(criterion='mr case', mr=True, input='password: <REDACTED>', media=[{'path': 'rt/api.json', 'caption': 'c'}])]},
  {'name': 'rec-flow', 'recording': 'rt/rec.webm', 'steps': [{'image': 'rt/step1.png', 'caption': 'x'}, {'image': 'rt/step2.png', 'caption': 'y'}],
   'cases': [case(criterion='recording')]}]}

code, out = cli(good, name='good')
row('success: exit 0, paths printed', code == 0 and IDX in out and 'mr-section.md' in out)
html = open(IDX).read()
row('XSS escaped', '<img src=x onerror' not in html and '</script><script>alert(2)' not in html)
srcs = re.findall(r'src="([^"]*)"', html)
row('relative src only, no <link>/<script src>', all(not s.startswith(('http:', 'https:', '/')) for s in srcs) and '<link' not in html and not re.search(r'<script[^>]*src=', html))
row('filter aria-pressed + dark mode', 'aria-pressed' in html and 'prefers-color-scheme: dark' in html)
md = open(f'{P}/mr-section.md').read()
row('mr-section: no plain-pass media, has fail + mr cases, escaped', 'rt/step1.png' not in md and 'refused auth' in md and 'mr case' in md and '<img src=x onerror' not in md)
d = dur(f'{P}/video/steps-flow.mp4')
row(f'steps-flow.mp4 + gif (duration {d})', bool(d) and float(d) >= 4.0 and os.path.exists(f'{P}/video/steps-flow.gif'))
d, rec = dur(f'{P}/video/rec-flow.mp4'), dur(f'{P}/rt/rec.webm')
row(f'rec-flow.mp4 from the recording ({d}s vs webm {rec}s)', bool(d) and abs(float(d) - float(rec)) < 0.5 and os.path.exists(f'{P}/video/rec-flow.gif'))
shutil.copytree(P, f'{S}/good-report', dirs_exist_ok=True)  # the report to open in the browser and share

def refused(name, manifest, expect, secret=None):
    if os.path.exists(IDX): os.remove(IDX)
    code, out = cli(manifest, name='r')
    row(f'refuse {name}', code != 0 and not os.path.exists(IDX) and expect in out and (secret is None or secret not in out), f'exit {code}')

one = lambda **kw: {'flows': [{'name': 'f', 'cases': [case(**kw)]}]}
refused('../x.png', one(media=[{'path': '../x.png', 'caption': 'c'}]), '../x.png')
refused('absolute outside', one(media=[{'path': '/etc/hostname', 'caption': 'c'}]), '/etc/hostname')
lnk = f'{P}/rt/out.png'
if os.path.lexists(lnk): os.remove(lnk)
os.symlink('/etc/hostname', lnk); refused('symlink out', one(media=[{'path': 'rt/out.png', 'caption': 'c'}]), 'rt/out.png'); os.remove(lnk)
refused('missing file', one(media=[{'path': 'rt/nope.png', 'caption': 'c'}]), 'rt/nope.png')
fake_bearer = 'abcDEF' + '123456789xyz'
refused('bearer', one(input='Authorization: Bearer ' + fake_bearer), 'secret', fake_bearer)
refused('password value', one(input='password=' + 'hunter2' + 'realvalue'), 'secret', 'hunter2realvalue')
fake_gh = 'gh' + 'p_' + 'A1b2C3d4' * 5   # built at runtime: a fake GitHub-token shape
refused('GitHub token shape in actual', one(actual='token: ' + fake_gh), 'secret', fake_gh)

# JSON attachment: every value under a secret-named key must be refused, whatever word is in front of it.
sj = f'{P}/rt/secret.json'
for val in ['tk_live_' + '998877', 'hunter2', 12345678, 'Bearer ' + 'abc123def456ghi789', 'Token ' + 'abc123def456ghi789',
            'Basic ' + 'dXNlcjpwYXNzd29yZA==', 'token tk_live_' + '998877']:
    json.dump({'token': val}, open(sj, 'w'))
    refused(f'JSON token={val!r}', one(media=[{'path': 'rt/secret.json', 'caption': 'c'}]), 'token', str(val) if len(str(val)) > 8 else None)
# near-misses a refused-auth or validation case shows: must pass
for name, body in [('<REDACTED>', {'token': '<REDACTED>'}),
                   ('422 sentences with digits', {'status': 422, 'errors': {'password': 'must be at least 8 characters', 'token': 'Must be 8+ chars'}})]:
    json.dump(body, open(sj, 'w'))
    code, _ = cli(one(media=[{'path': 'rt/secret.json', 'caption': 'c'}]), name='p')
    row(f'pass JSON {name}', code == 0)
os.remove(sj)
code, _ = cli(one(input='token: missing', actual='password: invalid'), name='p')
row('pass refused-auth wording', code == 0)

code, _ = cli({'flows': []}, name='empty')
row('empty flows: exit 0, no cases line', code == 0 and re.search('no cases', open(IDX).read(), re.I) is not None)
shutil.rmtree(f'{P}/video', ignore_errors=True)
code, out = cli(good, ffmpeg='/nope/ffmpeg', name='noff')
row('missing ffmpeg: exit 0, CLI + page say skipped', code == 0 and 'video skipped: ffmpeg not found' in out and 'video skipped: ffmpeg not found' in open(IDX).read())
print(f'{sum(res)}/{len(res)} PASS  (report to open: {S}/good-report/index.html)')
