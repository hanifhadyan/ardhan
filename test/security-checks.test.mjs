import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { homeProjectFile } from '../src/checks.js'
import { mergeFixed, renderReview } from '../src/review.js'
import { secretRule, clientSecretRule, rlsRule, ciRule, depRule, securityGate, securityHits, maskKeys, itemOf, oneEdit, npmLookup, sqlStatements, pushBlocker, securityRows, securityTable } from '../src/security-checks.js'

const run = nodeRunner()
const L = (...texts) => texts.map((text, i) => ({ line: i + 1, text }))
const KEY = 'sk_live_' + '4eC39HqLyjWDarjtT1zdp7dc' // split so this file holds no whole key literal
const rules = (hits) => hits.map((h) => h.rule)

test('SEC-SECRET: a provider key or a quoted secret literal hits, with file and line', () => {
  const hits = secretRule('src/pay.js', L('const a = 1', `const k = '${KEY}'`, "const pw = { password: 'hunter2hunter2' }", "const h = { Authorization: 'Bearer abc123def456ghi' }"))
  assert.deepEqual(hits.map((h) => h.line), [2, 3, 4])
  assert.deepEqual([...new Set(rules(hits))], ['SEC-SECRET'])
  for (const t of ['ghp_' + 'a'.repeat(36), 'AKIA' + 'IOSFODNN7EXAMPLE', 'xoxb-' + '1234567890-abcdef', '-----BEGIN RSA PRIVATE KEY-----']) {
    assert.equal(secretRule('a.js', L(`x = "${t}"`)).length, 1, t.slice(0, 6))
  }
})

test('SEC-SECRET: env reads, headers read from a request and placeholders stay quiet', () => {
  const safe = L('const password = process.env.DB_PASSWORD', 'const token = req.headers.authorization', "const k = 'sk_live_'", 'const t = `Bearer ${token}`',
    "const p = { password: `${process.env.PW}` }", "const name = { api_key: 'MY_API_KEY_NAME' }", "if (!password) throw new Error('password is required')", "password = ''", '// curl -H "Authorization: Bearer abc123def456"',
    "json.dump({'token': val}, open(sj, 'w'))", "f'JSON token={val!r}'", '{ "token_type": "Bearer", "access_token": make() }')
  assert.deepEqual(secretRule('src/pay.js', safe), [])
  assert.equal(secretRule('src/pay.js', L(`// old: ${KEY}`)).length, 1) // a key by prefix is found in a comment too
})

test('SEC-SECRET: test, fixture and agent-folder paths are skipped', () => {
  const bad = L(`const k = '${KEY}'`)
  for (const f of ['test/pay.test.js', 'src/__tests__/a.js', 'fixtures/k.js', 'a.spec.ts', 'internal/http/router_test.go', '.ardhan/x.js']) assert.deepEqual(secretRule(f, bad), [], f)
  for (const f of ['internal/http/router.go', 'latest.go', 'a_test.go.js']) assert.equal(secretRule(f, bad).length, bad.length, f) // only Go's own test suffix is skipped
})

test('SEC-SECRET: a key by prefix hits in docs, text and lockfiles; prose and lockfile words do not', () => {
  for (const f of ['README.md', 'docs/setup.md', 'keys.txt', 'package-lock.json', 'yarn.lock']) {
    assert.equal(secretRule(f, L(`key: ${KEY}`)).length, 1, f)
    assert.equal(secretRule(f, L('AKIA' + 'IOSFODNN7EXAMPLE')).length, 1, f)
    assert.deepEqual(secretRule(f, L('set password = "correcthorsebatterystaple" here')), [], f)
  }
})

test('SEC-SECRET: a lowercase passphrase hits, and so does one far along a long line or after many literals', () => {
  const pass = "password = 'correcthorsebatterystaple'"
  assert.equal(secretRule('src/a.js', L(pass)).length, 1)
  assert.equal(secretRule('src/a.js', L(`const s = '${'x'.repeat(3000)}'; const ${pass}`)).length, 1)
  assert.equal(secretRule('src/a.js', L(`${"f('a');".repeat(50)}const ${pass}`)).length, 1)
  assert.equal(secretRule('src/a.js', L(`const s = "${'y '.repeat(200)}; ${pass}"`)).length, 1)
  assert.deepEqual(secretRule('package.json', L('  "jsonwebtoken": "^9.0.0",')), [])
  assert.deepEqual(secretRule('src/a.js', L("type=\"password\"", "const h = 'Authorization'; const s = 'Bearer'", "t('auth.password.label')", "const url = '/api/token'")), [])
  assert.deepEqual(secretRule('src/a.js', L("const SLUG = { 'SEC-SECRET': 'secret' }", '"id_token_signing_alg_values_supported": ["RS256"],', "send(one('Authorization: Bearer ' + fake))")), [])
})

test('SEC-SECRET: a label equal to its key, a type name and a key or header name stay quiet', () => {
  assert.deepEqual(secretRule('src/locales/en.json', L('  "password": "Password",', '  "auth.apiKey": "ApiKey:",', '  "clientSecret": "ClientSecret"')), [])
  assert.deepEqual(secretRule('src/a.ts', L("const TOKEN_KEY = 'authToken'", "const cfg = { apiKeyHeader: 'x-api-key' }", "const shape = { token: 'string' }",
    "const t = { password: 'String', secret: 'boolean' }", "const csrf = { csrfToken: 'X-CSRF-Token' }", "const TOKEN_KEY: string = 'shop_auth_token'",
    "const o = { apiKeyHeaderName: 'Ocp-Apim-Api-Key' }", "const g = { apiKey: 'x-goog-api-key' }")), [])
})

test('SEC-SECRET: a passphrase stays a hit beside the label and name exemptions', () => {
  for (const line of ["password = 'correcthorsebatterystaple'", "const secret = 'my-secret-key'", "const password = 'super-secret-password'",
    "const jwtSecret = 'SuperSecret'", "const apiKey = 'mySecretApiKey'", "const TOKEN_KEY = 'hunter-two-hunter'", "const password = 'Password1'", "const password = 'Password!'",
    "const apiKeyHeader = 'sk-proj-a8Kd02mZq'"]) assert.equal(secretRule('src/a.js', L(line)).length, 1, line)
})

test('SEC-SECRET: a space-separated list of plain lowercase words is no secret', () => {
  const list = "const NAME_WORDS = new Set('x api auth oauth authorization bearer jwt token secret password passwd key header cookie'.split(' '))"
  assert.deepEqual(secretRule('src/a.js', L(list, "const scopes = \"read write bearer jwt\"")), [])
  // a value after a scheme that is no plain word is still a hit: a long letter run, digits, a capital
  for (const v of ['bearer qhzkvmwpdjtrxnbgslfa', 'bearer abc123def456ghi', 'Bearer abcDEFghiJKL']) assert.equal(secretRule('src/a.js', L(`const h = '${v}'`)).length, 1, v)
})

test('SEC-CLIENT-SECRET: a server-only key under a public prefix hits; anon, publishable and maps keys do not', () => {
  const bad = L('NEXT_PUBLIC_SERVICE_ROLE_KEY=', 'const k = import.meta.env.VITE_OPENAI_API_KEY', 'EXPO_PUBLIC_STRIPE_SECRET=x', 'PUBLIC_DB_PASSWORD=1')
  assert.deepEqual(clientSecretRule('.env.example', bad).map((h) => h.line), [1, 2, 3, 4])
  const ok = L('NEXT_PUBLIC_SUPABASE_ANON_KEY=', 'VITE_STRIPE_PUBLISHABLE_KEY=', 'NEXT_PUBLIC_GOOGLE_MAPS_KEY=', 'SERVICE_ROLE_KEY=', 'NEXT_PUBLIC_API_URL=')
  assert.deepEqual(clientSecretRule('.env.example', ok), [])
  assert.deepEqual(clientSecretRule('test/env.test.js', bad), [])
})

test('SEC-CLIENT-SECRET: any key or token name under a public prefix hits; only a whole public-key name is let through', () => {
  const bad = ['VITE_GITHUB_TOKEN', 'NEXT_PUBLIC_GITHUB_TOKEN', 'NEXT_PUBLIC_SENDGRID_API_KEY', 'VITE_SENDGRID_API_KEY', 'VITE_STRIPE_KEY', 'REACT_APP_STRIPE_KEY', 'VITE_API_KEY',
    'NEXT_PUBLIC_APIKEY', 'NEXT_PUBLIC_MAPS_SECRET', 'PUBLIC_MAPS_SECRET', 'NEXT_PUBLIC_ANON_SECRET', 'VITE_PUBLISHABLE_PRIVATE_KEY', 'NEXT_PUBLIC_MAPS_ADMIN_TOKEN']
  for (const n of bad) assert.equal(clientSecretRule('src/a.js', L(`process.env.${n}`)).length, 1, n)
  const ok = ['NEXT_PUBLIC_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_DEFAULT_KEY', 'NEXT_PUBLIC_GOOGLE_MAPS_API_KEY', 'VITE_FIREBASE_API_KEY', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY',
    'PUBLIC_KEY', 'NEXT_PUBLIC_VAPID_PUBLIC_KEY', 'NEXT_PUBLIC_KEYCLOAK_URL', 'NEXT_PUBLIC_TOKENIZER_URL']
  for (const n of ok) assert.deepEqual(clientSecretRule('src/a.js', L(`process.env.${n}`)), [], n)
})

test('SEC-RLS: a new table with no RLS hits; RLS in the same diff, another schema and a temp table do not', () => {
  const bad = { 'supabase/migrations/1.sql': L('-- notes', 'create table public.notes (', '  id int', ');') }
  const hits = rlsRule(bad)
  assert.equal(hits.length, 1)
  assert.equal(hits[0].line, 2)
  assert.equal(hits[0].what, 'table notes has no row level security')
  const ok = { 'm/1.sql': L('create table notes (id int);'), 'm/2.sql': L('alter table public.notes enable row level security;', 'create table app.x (id int);', 'create temp table t (id int);') }
  assert.deepEqual(rlsRule(ok), [])
  assert.deepEqual(rlsRule({ 'test/1.sql': bad['supabase/migrations/1.sql'] }), [])
})

test('SEC-RLS: a table only MySQL can create is skipped; anything PostgreSQL would accept still hits', () => {
  const hits = (...s) => rlsRule({ 'm.sql': L(...s) }).length
  assert.equal(hits('CREATE TABLE IF NOT EXISTS wines_before LIKE wines;'), 0)
  assert.equal(hits('create table added (', '  id varchar(64) not null,', '  primary key (id)', ') ENGINE=InnoDB CHARACTER SET utf8mb4;'), 0)
  assert.equal(hits('create table copy (like notes including all);'), 1)
  assert.equal(hits('create table notes (engine text, id int);'), 1)
  assert.equal(hits("create table notes (id int, note text default ') engine=InnoDB');"), 1)
  assert.equal(hits('create table notes (id int); -- ) engine=InnoDB'), 1)
  // one MySQL table does not clear the next one
  assert.equal(hits('create table a like b;', 'create table notes (id int);'), 1)
})

test('SEC-RLS: true policies hit except for select; security definer needs search_path', () => {
  const sql = (s) => rlsRule({ 'm.sql': L(...s.split('\n')) }).map((h) => h.line)
  assert.deepEqual(sql('create policy p on notes for select using (true);'), [])
  assert.deepEqual(sql('create policy p on notes for update using (true);'), [1])
  assert.deepEqual(sql('create policy p on notes using (true);'), [1]) // no command means ALL
  assert.deepEqual(sql('create policy p on notes for select\n  using (auth.uid() = user_id) with check (true);'), [1])
  assert.deepEqual(sql('create policy p on notes for insert with check ( true );'), [1])
  assert.deepEqual(sql('create policy p on notes for insert with check (auth.uid() = user_id);'), [])
  assert.deepEqual(sql('create function f() returns int language sql security definer as $$ select 1; $$;'), [1])
  assert.deepEqual(sql("create function f() returns int language sql security definer set search_path = '' as $$ select 1; $$;"), [])
})

test('SEC-RLS: a clause added to an existing statement is judged with that statement', () => {
  const judge = (before, line, text) => {
    const full = L(...before.split('\n'))
    full[line - 1] = { line, text }
    return rlsRule({ 'm.sql': [full[line - 1]] }, { 'm.sql': full }).map((h) => h.line)
  }
  assert.deepEqual(judge('create policy p on notes for update\n  using (auth.uid() = user_id);', 2, '  using (true);'), [1])
  assert.deepEqual(judge('create policy p on notes for select\n  using (true);', 1, 'create policy p on notes for all'), [1])
  assert.deepEqual(judge('create function f() returns int\n  language sql\n  as $$ select 1; $$;', 2, '  language sql security definer'), [1])
  assert.deepEqual(judge('create table public.notes (\n  id int\n);', 2, '  id bigint'), []) // an old table: not this rule's business
})

test('SEC-RLS: a quoted table name keeps its case and characters; schema and quoting are compared as PostgreSQL does', () => {
  const sql = (...s) => rlsRule({ 'm.sql': L(...s) }).map((h) => h.what)
  assert.deepEqual(sql('create table public."Notes" (id int);', 'alter table public.notes enable row level security;'), ['table "Notes" has no row level security'])
  assert.deepEqual(sql('create table "user-notes" (id int);'), ['table "user-notes" has no row level security'])
  assert.deepEqual(sql('create table "public"."user-notes" (id int);', 'alter table "user-notes" enable row level security;'), [])
  assert.deepEqual(sql('create table Notes (id int);', 'alter table if exists only public."notes" enable row level security;'), [])
  assert.deepEqual(sql('create table "a;b" (id int);', 'alter table "a;b" enable row level security;'), [])
})

test('sqlStatements: comments are blanked and a ; inside a $$ body or a string does not split', () => {
  const st = sqlStatements(L('-- create table a (x int);', "select 'a;b';", '/* create table c (x int);', ' */ create function f() as $$ begin; end; $$;'))
  assert.deepEqual(st.map((s) => s.line), [2, 4])
})

test('SEC-CI: pull_request_target and event text in a run step hit; env hand-off and pull_request do not', () => {
  const f = '.github/workflows/pr.yml'
  const lines = L('on: pull_request_target', 'jobs:', '  a:', '    steps:', '      - run: echo ${{ github.event.pull_request.title }}', '      - run: |', '          echo "${{ github.head_ref }}"', '      - env:', '          TITLE: ${{ github.event.pull_request.title }}', '        run: echo "$TITLE"')
  const hits = ciRule(f, lines)
  assert.deepEqual(hits.map((h) => h.line), [1, 5, 7])
  assert.deepEqual(ciRule(f, L('on: pull_request', '      - run: echo ${{ github.event.pull_request.number }}', '# pull_request_target')), [])
  assert.deepEqual(ciRule('test/fixtures/pr.yml', lines), [])
})

test('SEC-CI: an added line inside an older run block is found when the whole file is given', () => {
  const full = ['steps:', '  - run: |', '      echo hi', '      echo ${{ github.event.issue.title }}', ''].join('\n')
  const added = [{ line: 4, text: '      echo ${{ github.event.issue.title }}' }]
  assert.equal(ciRule('.github/workflows/a.yml', added, full).length, 1)
  assert.equal(ciRule('.github/workflows/a.yml', added).length, 0)
})

test('SEC-CI: permissions: write-all hits at workflow and job level, quoted too; narrower permissions do not', () => {
  const f = '.github/workflows/a.yml'
  for (const bad of ['permissions: write-all', '    permissions: write-all # all', 'permissions: "write-all"', "  'permissions': 'write-all'", 'jobs: { a: { permissions: write-all } }']) {
    assert.equal(ciRule(f, L(bad)).length, 1, bad)
  }
  assert.equal(ciRule(f, L('permissions:', '  # everything', '  write-all')).length, 1)
  assert.deepEqual(ciRule(f, L('permissions: read-all', 'permissions:', '  contents: write', '# permissions: write-all', 'name: write-all')), [])
})

test('SEC-CI: a CRLF workflow is read like an LF one', () => {
  const full = ['steps:', '  - run: |', '      echo ${{ github.event.issue.title }}', '  - run: echo ${{ github.event.issue.body }}', ''].join('\r\n')
  const added = [{ line: 3, text: '      echo ${{ github.event.issue.title }}' }, { line: 4, text: '  - run: echo ${{ github.event.issue.body }}' }]
  assert.deepEqual(ciRule('.github/workflows/a.yml', added, full).map((h) => h.line), [3, 4])
})

test('oneEdit: insert, delete, substitute and swap are one edit; the same name and far names are not', () => {
  assert.equal(oneEdit('reacct', 'react'), true)
  assert.equal(oneEdit('reat', 'react'), true)
  assert.equal(oneEdit('rxact', 'react'), true)
  assert.equal(oneEdit('raect', 'react'), true)
  assert.equal(oneEdit('react', 'react'), false)
  assert.equal(oneEdit('reactive', 'react'), false)
})

// ---------------------------------------------------------------- dependencies, on a real throwaway repo

async function repoWith(files) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-sec-'))
  await git(run, dir, ['init', '-q', '-b', 'main'])
  await git(run, dir, ['config', 'user.email', 't@t'])
  await git(run, dir, ['config', 'user.name', 't'])
  const put = (m) => { for (const [p, t] of Object.entries(m)) { mkdirSync(dirname(join(dir, p)), { recursive: true }); writeFileSync(join(dir, p), t) } }
  put(files)
  await git(run, dir, ['add', '-A'])
  await git(run, dir, ['commit', '-q', '-m', 'init'])
  const base = (await git(run, dir, ['rev-parse', 'HEAD'])).stdout.trim()
  return { dir, base, put }
}
const pkg = (deps) => JSON.stringify({ name: 'x', dependencies: deps })
const DAY = 86_400_000
const created = (days) => new Date(Date.now() - days * DAY).toISOString()
const stub = (table) => { const seen = []; const fn = async (n) => { seen.push(n); const v = table[n]; if (v instanceof Error) throw v; return v }; fn.seen = seen; return fn }
const gate = async (r, lookup) => { const { items, notes } = await securityGate({ run, cwd: r.dir, base: r.base, lookup }); return { items, notes } }

test('SEC-DEP: a name missing from npm, a young one and a look-alike hit; an old one and a popular one do not', async () => {
  const r = await repoWith({ 'package.json': pkg({ lodash: '4' }), 'package-lock.json': '{}' })
  try {
    r.put({ 'package.json': pkg({ lodash: '4', 'ghost-pkg-xyz': '1', 'fresh-pkg': '1', 'old-pkg': '1', reacct: '1', react: '1' }), 'package-lock.json': '{"a":1}' })
    const lookup = stub({ 'ghost-pkg-xyz': null, 'fresh-pkg': { created: created(3) }, 'old-pkg': { created: created(400) }, react: { created: created(4000) } })
    const { items, notes } = await gate(r, lookup)
    assert.deepEqual(notes, [])
    assert.deepEqual(items.map((i) => i.fp), ['sec:dep:package.json', 'sec:dep:package.json', 'sec:dep:package.json'])
    assert.match(items[0].text, /"reacct" is one edit from the popular package "react"/) // judged without a lookup
    assert.match(items[1].text, /^sec: package\.json:\d+ SEC-DEP dependency "ghost-pkg-xyz" is not on npm — /)
    assert.match(items[2].text, /"fresh-pkg" is under 30 days old/)
    assert.deepEqual(lookup.seen, ['ghost-pkg-xyz', 'fresh-pkg', 'old-pkg', 'react']) // a popular name must exist like any other
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: a lookup that fails gives the note for that name and no item', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    r.put({ 'package.json': pkg({ 'a-pkg': '1', 'b-pkg': '1' }) })
    const lookup = stub({ 'a-pkg': new Error('timed out after 15 s'), 'b-pkg': { created: created(400) } })
    const { items, notes } = await gate(r, lookup)
    assert.deepEqual(items, [])
    assert.deepEqual(notes, ['dependency check: not checked (timed out after 15 s)'])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: a registry that answers nothing gives one note and no item, and the names after the first batch are not tried', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    const names = Array.from({ length: 10 }, (_, i) => `down-pkg-${i}`)
    r.put({ 'package.json': pkg(Object.fromEntries(names.map((n) => [n, '1']))) })
    const lookup = stub(Object.fromEntries(names.map((n) => [n, new Error('timed out after 15 s')])))
    const { items, notes } = await gate(r, lookup)
    assert.deepEqual(items, [])
    assert.deepEqual(notes, ['dependency check: not checked (timed out after 15 s)', 'dependency check: not checked (2 more names were not looked up)'])
    assert.equal(lookup.seen.length, 8)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: every new name is looked up, past the 25th too', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    const names = Array.from({ length: 40 }, (_, i) => `many-pkg-${i}`)
    r.put({ 'package.json': pkg(Object.fromEntries(names.map((n) => [n, '1']))) })
    const table = Object.fromEntries(names.map((n) => [n, { created: created(400) }]))
    const lookup = stub({ ...table, 'many-pkg-39': null })
    const { items, notes } = await gate(r, lookup)
    assert.equal(lookup.seen.length, 40)
    assert.deepEqual(notes, [])
    assert.match(items[0].text, /"many-pkg-39" is not on npm/)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: a retargeted npm alias and a local dependency that becomes a registry one are new packages', async () => {
  const r = await repoWith({ 'package.json': pkg({ a: 'npm:old-target@1', b: 'file:../b', c: 'npm:kept-target@1' }) })
  try {
    r.put({ 'package.json': pkg({ a: 'npm:new-target@1', b: '^1.0.0', c: 'npm:kept-target@2' }) })
    const lookup = stub({ 'new-target': null, b: null })
    const { items } = await gate(r, lookup)
    assert.deepEqual(lookup.seen, ['new-target', 'b'])
    assert.equal(items.length, 2)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: a sibling workspace package is not asked of npm', async () => {
  const root = JSON.stringify({ name: 'mono', workspaces: ['packages/*'] })
  const r = await repoWith({ 'package.json': root, 'packages/ui/package.json': JSON.stringify({ name: '@app/ui' }), 'packages/web/package.json': pkg({}) })
  try {
    r.put({ 'packages/web/package.json': pkg({ '@app/ui': '*', '@app/new': '^1.0.0' }), 'packages/new/package.json': JSON.stringify({ name: '@app/new' }) })
    const lookup = stub({})
    assert.deepEqual(await gate(r, lookup), { items: [], notes: [] })
    assert.deepEqual(lookup.seen, [])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: a move between dependency sections with an unchanged npm lockfile hits; yarn.lock records no sections', async () => {
  const before = JSON.stringify({ name: 'x', dependencies: { 'old-pkg': '1' } })
  const after = JSON.stringify({ name: 'x', devDependencies: { 'old-pkg': '1' } })
  for (const [lock, hits] of [['package-lock.json', 1], ['pnpm-lock.yaml', 1], ['yarn.lock', 0]]) {
    const r = await repoWith({ 'package.json': before, [lock]: '{}' })
    try {
      r.put({ 'package.json': after })
      assert.equal((await gate(r, stub({}))).items.length, hits, lock)
    } finally { rmSync(r.dir, { recursive: true, force: true }) }
  }
})

test('SEC-DEP: a manifest edit that only deletes a line is still checked against the lockfile', async () => {
  const text = (...deps) => ['{', '  "dependencies": {', ...deps, '  }', '}', ''].join('\n')
  const r = await repoWith({ 'package.json': text('    "drop-pkg": "1",', '    "keep-pkg": "1"'), 'package-lock.json': '{}' })
  try {
    r.put({ 'package.json': text('    "keep-pkg": "1"') })
    const { items } = await gate(r, stub({}))
    assert.match(items[0].text, /dependencies changed but package-lock\.json did not/)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: the registry answer is kept within one run only', async () => {
  const answers = [{ code: 1, stderr: 'npm error code E404' }, { code: 0, stdout: JSON.stringify({ 'time.created': '2020-01-02T00:00:00.000Z' }) }]
  const registry = npmRun({})
  const npm = async (argv, opts) => (argv.includes('view') ? { ...(await registry(argv, opts)), ...answers[Math.min(registry.calls.length - 1, 1)] } : run(argv, opts))
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    r.put({ 'package.json': pkg({ 'late-pkg': '1' }) })
    const one = new Map()
    const at = (seen) => securityGate({ run: npm, cwd: r.dir, base: r.base, seen })
    assert.equal((await at(one)).items.length, 1)
    assert.equal((await at(one)).items.length, 1) // the same run: not asked again
    assert.equal(registry.calls.length, 1)
    assert.deepEqual((await at(new Map())).items, []) // a later run asks, and the name is registered by now
    assert.equal(registry.calls.length, 2)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: non-registry specs, names already at base and a clean manifest edit give nothing', async () => {
  const r = await repoWith({ 'package.json': pkg({ 'old-pkg': '1' }), 'yarn.lock': '' })
  try {
    r.put({ 'package.json': pkg({ 'old-pkg': '1', local: 'file:../local', git: 'github:a/b', w: 'workspace:*' }), 'yarn.lock': 'x' })
    const lookup = stub({})
    assert.deepEqual(await gate(r, lookup), { items: [], notes: [] })
    assert.deepEqual(lookup.seen, [])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: deps changed while the lockfile did not hits; a manifest with no lockfile, or a lockfile change, does not', async () => {
  const r = await repoWith({ 'package.json': pkg({}), 'package-lock.json': '{}', 'web/package.json': pkg({}) })
  try {
    r.put({ 'package.json': pkg({ 'old-pkg': '1' }), 'web/package.json': pkg({ 'old-pkg': '1' }) })
    const lookup = stub({ 'old-pkg': { created: created(400) } })
    const { items } = await gate(r, lookup)
    assert.equal(items.length, 2) // web/ finds the lockfile of the root
    assert.match(items[0].text, /^sec: package\.json:\d+ SEC-DEP dependencies changed but package-lock\.json did not — /)
    r.put({ 'package-lock.json': '{"changed":1}' })
    assert.deepEqual((await gate(r, lookup)).items, [])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
  const none = await repoWith({ 'package.json': pkg({}) })
  try {
    none.put({ 'package.json': pkg({ 'old-pkg': '1' }) })
    assert.deepEqual((await gate(none, stub({ 'old-pkg': { created: created(400) } }))).items, [])
  } finally { rmSync(none.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: removing a dep whose lockfile change only deletes lines is not a hit', async () => {
  const lock = 'a@1:\n  v 1\n\nb@1:\n  v 1\n'
  const r = await repoWith({ 'package.json': pkg({ 'old-pkg': '1', 'keep-pkg': '1' }), 'yarn.lock': lock })
  try {
    r.put({ 'package.json': pkg({ 'keep-pkg': '1' }), 'yarn.lock': 'a@1:\n  v 1\n\n' }) // npm uninstall / yarn remove shape
    assert.deepEqual((await gate(r, stub({}))).items, [])
    await git(run, r.dir, ['checkout', '-q', r.base, '--', 'yarn.lock']) // lockfile back to base: the dep removal is now unmatched
    assert.match((await gate(r, stub({}))).items[0].text, /dependencies changed but yarn\.lock did not/)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('SEC-DEP: an invalid name is a hit and never reaches the lookup; a missing base is a note', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    r.put({ 'package.json': pkg({ '--registry=http://x': '1' }) })
    const lookup = stub({})
    const { items } = await gate(r, lookup)
    assert.match(items[0].text, /SEC-DEP dependency name is not a valid npm name/)
    assert.deepEqual(lookup.seen, [])
    const out = await securityGate({ run, cwd: r.dir, base: 'nope', lookup })
    assert.deepEqual(out.notes, ['dependency check: not checked (no base commit to compare with)'])
    assert.deepEqual(out.items, [])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('depRule: a package.json that is not JSON is a note, not a crash', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    r.put({ 'package.json': '{ nope' })
    const out = await depRule({ run, cwd: r.dir, base: r.base, added: { 'package.json': L('{ nope') }, lookup: stub({}) })
    assert.deepEqual(out, { hits: [], notes: ['dependency check: not checked (package.json is not readable JSON)'], read: { manifests: 0, packages: 0 } })
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- the gate

test('securityGate: a bad branch gives one item per rule with file:line, and the secret value is in none', async () => {
  const r = await repoWith({ 'README.md': 'x\n', 'package.json': pkg({}), 'package-lock.json': '{}' })
  try {
    r.put({
      'src/pay.js': `const a = 1\nconst k = '${KEY}'\n`,
      '.env.example': 'NEXT_PUBLIC_SERVICE_ROLE_KEY=\n',
      'supabase/migrations/1.sql': 'create table public.notes (id int);\n',
      '.github/workflows/pr.yml': 'on: pull_request_target\njobs:\n  a:\n    steps:\n      - run: echo ${{ github.event.pull_request.title }}\n',
      'package.json': pkg({ 'ghost-pkg-xyz': '1' }),
      'package-lock.json': '{"a":1}',
    })
    const { items, notes } = await gate(r, stub({ 'ghost-pkg-xyz': null }))
    assert.deepEqual(notes, [])
    const by = (rule) => items.filter((i) => i.text.includes(` ${rule} `))
    assert.match(by('SEC-SECRET')[0].text, /^sec: src\/pay\.js:2 SEC-SECRET /)
    assert.equal(by('SEC-SECRET')[0].fp, 'sec:secret:src/pay.js')
    assert.match(by('SEC-CLIENT-SECRET')[0].text, /^sec: \.env\.example:1 /)
    assert.match(by('SEC-RLS')[0].text, /^sec: supabase\/migrations\/1\.sql:1 /)
    assert.deepEqual(by('SEC-CI').map((i) => i.text.match(/pr\.yml:(\d+)/)[1]), ['1', '5'])
    assert.equal(by('SEC-DEP').length, 1)
    assert.equal(items.length, 6)
    assert.equal(JSON.stringify(items).includes(KEY.slice(0, 12) + KEY.slice(12)), false)
    assert.equal(JSON.stringify(items).includes('4eC39'), false)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('securityGate: a clean branch gives no item', async () => {
  const r = await repoWith({ 'package.json': pkg({}), 'package-lock.json': '{}' })
  try {
    r.put({
      'src/pay.js': 'const k = process.env.STRIPE_KEY\n',
      'supabase/migrations/1.sql': 'create table public.notes (id int);\nalter table public.notes enable row level security;\ncreate policy r on public.notes for select using (true);\n',
      '.github/workflows/pr.yml': 'on: pull_request\njobs:\n  a:\n    steps:\n      - run: npm test\n',
      'test/pay.test.js': `const k = '${KEY}'\n`,
    })
    assert.deepEqual(await gate(r, stub({})), { items: [], notes: [] })
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('securityGate: reads the added lines itself when none are given, untracked files included', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  try {
    r.put({ 'src/new.js': `const k = '${KEY}'\n` })
    const { items } = await securityGate({ run, cwd: r.dir, base: r.base, lookup: stub({}) })
    assert.equal(items.length, 1)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- the table of what ran

const rowsOf = async (r, lookup = stub({})) => (await securityGate({ run, cwd: r.dir, base: r.base, lookup })).checks
const results = (rows) => rows.map((x) => [x.rule, x.result, x.read])
const SHA = 'a'.repeat(40)
const BASE = 'b'.repeat(40)
const NEXT = 'c'.repeat(40)
const record = (rows, reviewer) => ({ head: SHA, base: BASE, checks: rows, ...(reviewer && { reviewer }) })
const cells = (table) => table.map((r) => [r.check, r.result])

test('security rows: a docs-only change passes the secret check on its file and gives the other four nothing to check', async () => {
  const r = await repoWith({ 'README.md': 'x\n' })
  try {
    r.put({ 'README.md': 'x\nmore\n' })
    assert.deepEqual(results(await rowsOf(r)), [['SEC-SECRET', 'passed', 1], ['SEC-CLIENT-SECRET', 'none', 0], ['SEC-RLS', 'none', 0], ['SEC-CI', 'none', 0], ['SEC-DEP', 'none', 0]])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('security rows: each check passes with the files and packages it read, and CI has nothing to check', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    r.put({ 'src/a.js': 'export const a = 1\n', 'db/1.sql': 'create table t (id int);\nalter table t enable row level security;\n', 'package.json': pkg({ 'old-pkg': '1' }) })
    const rows = await rowsOf(r, stub({ 'old-pkg': { created: created(400) } }))
    assert.deepEqual(results(rows), [['SEC-SECRET', 'passed', 3], ['SEC-CLIENT-SECRET', 'passed', 3], ['SEC-RLS', 'passed', 1], ['SEC-CI', 'none', 0], ['SEC-DEP', 'passed', 1]])
    assert.equal(rows[4].packages, 1)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('security rows: one of three lookups without an answer makes dependencies not checked, with the reason, never passed', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    r.put({ 'package.json': pkg({ 'a-pkg': '1', 'b-pkg': '1', 'c-pkg': '1' }) })
    const old = { created: created(400) }
    const rows = await rowsOf(r, stub({ 'a-pkg': old, 'b-pkg': new Error('timed out after 15 s'), 'c-pkg': old }))
    assert.deepEqual([rows[4].result, rows[4].packages, rows[4].why], ['not-checked', 2, 'timed out after 15 s'])
    assert.equal(rows[0].result, 'passed')
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('security rows: an untracked file that cannot be read is not checked for every check that would read it', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  try {
    writeFileSync(join(outside, 'q.sql'), 'select 1;\n')
    symlinkSync(join(outside, 'q.sql'), join(r.dir, 'q.sql'))
    const rows = await rowsOf(r)
    assert.deepEqual(results(rows).map(([rule, result]) => [rule, result]), [['SEC-SECRET', 'not-checked'], ['SEC-CLIENT-SECRET', 'not-checked'], ['SEC-RLS', 'not-checked'], ['SEC-CI', 'none'], ['SEC-DEP', 'none']])
    assert.equal(rows[2].why, 'q.sql: a link, or no regular file')
  } finally { rmSync(r.dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})

test('security rows: a hit is found something, and neither the row nor the table holds the value or the finding', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  try {
    r.put({ 'src/pay.js': `const k = '${KEY}'\n` })
    const rows = await rowsOf(r)
    assert.deepEqual([rows[0].result, rows[0].found], ['found', 1])
    const all = JSON.stringify([rows, securityTable(record(rows), SHA)])
    assert.ok(!all.includes(KEY) && !all.includes('secret literal') && !all.includes('pay.js'), all)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

const DOCS_ONLY = securityRows([], [], { 'SEC-SECRET': 1 })

test('security table: check, result and proof with the commit, six rows with the reviewer', () => {
  const table = securityTable(record(DOCS_ONLY, { head: SHA, result: 'not-needed' }), SHA)
  assert.deepEqual(cells(table), [
    ['No secret in the code (SEC-SECRET)', 'passed'], ['No secret in the client bundle (SEC-CLIENT-SECRET)', 'nothing to check'],
    ['No open database table (SEC-RLS)', 'nothing to check'], ['Safe CI workflows (SEC-CI)', 'nothing to check'],
    ['Safe dependencies (SEC-DEP)', 'nothing to check'], ['Security reviewer', 'not needed'],
  ])
  assert.equal(table[0].proof, 'read the added lines of 1 file since bbbbbbbb, at aaaaaaaa')
  assert.match(table[5].proof, /no risky path or code, at aaaaaaaa$/)
})

test('security table: a record of another commit is not checked for this one, reviewer line too', () => {
  const table = securityTable(record(DOCS_ONLY, { head: SHA, result: 'passed', judged: SHA }), NEXT)
  assert.deepEqual([...new Set(table.map((r) => r.result))], ['not checked'])
  assert.equal(table[0].proof, 'last read at aaaaaaaa, not at cccccccc')
  assert.equal(table[5].proof, 'last judged at aaaaaaaa, not at cccccccc')
})

test('security table: the reviewer line says passed or open findings with the commit it judged, or that no answer came', () => {
  const line = (reviewer) => securityTable(record(DOCS_ONLY, reviewer), SHA)[5]
  assert.deepEqual([line({ head: SHA, result: 'passed', judged: SHA }).result, line({ head: SHA, result: 'passed', judged: SHA }).proof], ['passed', 'judged aaaaaaaa'])
  assert.equal(line({ head: SHA, result: 'passed', judged: NEXT, minor: 1 }).proof, 'judged cccccccc; still stands at aaaaaaaa; 1 minor finding open')
  assert.deepEqual([line({ head: SHA, result: 'found', judged: SHA, open: 2 }).result, line({ head: SHA, result: 'found', judged: SHA, open: 2 }).proof], ['open findings', '2 open findings, judged aaaaaaaa'])
  assert.deepEqual([line({ head: SHA, result: 'not-checked' }).result, line({ head: SHA, result: 'not-checked' }).proof], ['not checked', 'needed, but no answer was recorded at aaaaaaaa'])
  assert.equal(line(undefined).result, 'not checked')
})

test('security table: no record, or one with no checks, gives no table; a missing or unknown row is never passed', () => {
  for (const none of [undefined, null, {}, { head: SHA }, { head: SHA, checks: 'x' }]) assert.equal(securityTable(none, SHA), null)
  const table = securityTable(record([{ rule: 'SEC-SECRET', result: 'fine' }]), SHA)
  assert.deepEqual([...new Set(table.map((r) => r.result))], ['not checked'])
  assert.deepEqual([...new Set(securityTable(record(DOCS_ONLY), undefined).map((r) => r.result))], ['not checked'])
})

test('security table: a file name with a line break stays on one line', () => {
  const rows = securityRows([{ rule: 'SEC-SECRET', file: 'a|`b\nc\u2028d.sql', line: 1, unscanned: 'unreadable (EACCES)', unread: true }], [], {})
  for (const r of securityTable(record(rows), SHA)) assert.ok(!/[\r\n\u2028]/.test(r.proof), r.proof)
})

test('security rows: a UTF-16 SQL file is not read, so no check that would read it passes or has nothing to check', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  try {
    const sql = Buffer.from('\ufeffcreate table public.pay (id int);\n', 'utf16le')
    r.put({ 'a.sql': sql, 'b.js': 'export const b = 1\n', 'logo.png': Buffer.from([137, 80, 0, 1]) })
    const expected = [['SEC-SECRET', 'not-checked'], ['SEC-CLIENT-SECRET', 'not-checked'], ['SEC-RLS', 'not-checked'], ['SEC-CI', 'none'], ['SEC-DEP', 'none']]
    const untracked = await rowsOf(r)
    await git(run, r.dir, ['add', '-A'])
    await git(run, r.dir, ['commit', '-q', '-m', 'utf16'])
    const committed = await securityGate({ run, cwd: r.dir, base: r.base, lookup: stub({}) })
    for (const rows of [untracked, committed.checks]) {
      assert.deepEqual(rows.map((x) => [x.rule, x.result]), expected)
      assert.equal(rows[2].why, 'a.sql: binary or UTF-16, not read') // the picture is no reason
    }
    assert.deepEqual(committed.items, [])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('security rows: an empty new file, tracked or not, is nothing a check read', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  try {
    r.put({ 'tracked.sql': '' })
    await git(run, r.dir, ['add', '-A'])
    r.put({ 'untracked.sql': '' })
    assert.deepEqual(results(await rowsOf(r)).map(([, result, read]) => [result, read]), Array(5).fill(['none', 0]))
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('security gate: a row that rests on a file differing from HEAD is not checked, a lockfile for dependencies too', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  try {
    r.put({ 'src/a.js': 'export const a = 1\n' })
    const at = (uncommitted) => securityGate({ run, cwd: r.dir, base: r.base, lookup: stub({}), uncommitted })
    const sql = await at(['db/1.sql', 'shot.png', '__pycache__/a.pyc'])
    assert.deepEqual(sql.checks.map((x) => x.result), ['not-checked', 'not-checked', 'not-checked', 'none', 'none'])
    assert.equal(sql.checks[2].why, 'db/1.sql: differs from the commit')
    assert.deepEqual(sql.uncommitted, ['db/1.sql'])
    assert.equal((await at(['package-lock.json'])).checks[4].result, 'not-checked')
    assert.deepEqual((await at(['shot.png', 'test/a.test.js'])).uncommitted, [])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('security rows: a deleted package.json is not said to be unchanged', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    rmSync(join(r.dir, 'package.json'))
    assert.match(securityTable(record(await rowsOf(r)), SHA)[4].proof, /^no changed package\.json left to read /)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('npmLookup: a failed lookup says its error code only, never npm\'s own text or a local path', async () => {
  const fail = (stderr) => npmLookup(async () => ({ code: 1, stdout: '', stderr, timedOut: false }))('some-pkg')
  const leak = 'npm error request to https://bob:hunter2pass@proxy.local/some-pkg failed'
  await assert.rejects(fail(`${leak}\nnpm error code ECONNRESET`), { message: 'npm view exited 1: npm error code ECONNRESET' })
  await assert.rejects(fail(leak), { message: 'npm view exited 1' })
  await assert.rejects(npmLookup(async () => { throw Object.assign(new Error('EBUSY: D:\\scratch\\bob\\x'), { code: 'EBUSY' }) })('some-pkg'), { message: 'npm view could not run (EBUSY)' })
})

test('security table: a stale reviewer record says it judged only when it did', () => {
  const stale = (reviewer) => securityTable(record(DOCS_ONLY, { head: SHA, ...reviewer }), NEXT)[5].proof
  assert.equal(stale({ result: 'passed', judged: BASE }), 'last judged at bbbbbbbb, not at cccccccc')
  assert.equal(stale({ result: 'not-needed' }), 'last recorded at aaaaaaaa, not at cccccccc')
  assert.equal(stale({ result: 'not-checked' }), 'last recorded at aaaaaaaa, not at cccccccc')
})

// ---------------------------------------------------------------- structured hits, for `ardhan review`

test('securityHits: rule, file and line per hit; only the lockfile hit is major, an unreadable file is marked unscanned', async () => {
  const r = await repoWith({ 'package.json': pkg({}), 'package-lock.json': '{}' })
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  try {
    writeFileSync(join(outside, 'w.yml'), 'on: push\n')
    mkdirSync(join(r.dir, '.github', 'workflows'), { recursive: true })
    symlinkSync(join(outside, 'w.yml'), join(r.dir, '.github', 'workflows', 'ci.yml'))
    await git(run, r.dir, ['add', '-A'])
    r.put({ 'src/pay.js': `const k = '${KEY}'\n`, 'package.json': pkg({ 'old-pkg': '1' }) })
    const { hits, notes } = await securityHits({ run, cwd: r.dir, base: r.base, lookup: stub({ 'old-pkg': { created: created(400) } }) })
    assert.deepEqual(notes, [])
    assert.deepEqual(hits.map((h) => [h.rule, h.file, h.line, Boolean(h.major), Boolean(h.unscanned)]).sort(), [
      ['SEC-CI', '.github/workflows/ci.yml', 1, false, true],
      ['SEC-DEP', 'package.json', 1, true, false],
      ['SEC-SECRET', 'src/pay.js', 1, false, false],
    ])
    assert.deepEqual(hits.filter((h) => h.fileLevel).map((h) => h.rule), ['SEC-DEP']) // about the manifest, not the line shown
    assert.equal(hits.find((h) => h.unscanned).unscanned, 'a link, or no regular file')
  } finally { rmSync(r.dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})

test('securityHits files: what the checks wrote beside the change neither hits nor hides a hit', async () => {
  const lookup = stub({ 'old-pkg': { created: created(400) } })
  const at = (r, files) => securityHits({ run, cwd: r.dir, base: r.base, files, lookup })
  // a repo with no lockfile: one a check's install wrote is not the change's lockfile
  const none = await repoWith({ 'package.json': pkg({}) })
  try {
    none.put({ 'package.json': pkg({ 'old-pkg': '1' }), 'package-lock.json': '{}', 'out/gen.js': `const k = '${KEY}'\n` })
    assert.deepEqual((await at(none, ['package.json'])).hits, [])
  } finally { rmSync(none.dir, { recursive: true, force: true }) }
  // a tracked lockfile a check rewrote does not count as changed by the MR
  const locked = await repoWith({ 'package.json': pkg({}), 'package-lock.json': '{}' })
  try {
    locked.put({ 'package.json': pkg({ 'old-pkg': '1' }), 'package-lock.json': '{"rewritten":1}' })
    assert.deepEqual((await at(locked, ['package.json'])).hits.map((h) => h.what), ['dependencies changed but package-lock.json did not'])
    assert.deepEqual((await at(locked, ['package.json', 'package-lock.json'])).hits, [])
  } finally { rmSync(locked.dir, { recursive: true, force: true }) }
})

test('securityHits files: a dependency check that fails keeps the other hits and is one note; a build run still throws', async () => {
  const r = await repoWith({ 'package.json': pkg({}), 'package-lock.json': '{}' })
  try {
    r.put({ 'src/pay.js': `const k = '${KEY}'\n`, 'package.json': pkg({ 'old-pkg': '1' }) })
    const broken = (argv, o) => (argv.includes('ls-files') && argv.some((a) => a.endsWith('yarn.lock')) ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal', ms: 0 }) : run(argv, o))
    const { hits, notes } = await securityHits({ run: broken, cwd: r.dir, base: r.base, files: ['src/pay.js', 'package.json'], lookup: stub({}) })
    assert.deepEqual(rules(hits), ['SEC-SECRET'])
    assert.deepEqual(notes, ['dependency check: not checked (git ls-files failed (exit 128))'])
    const noDiff = (argv, o) => (argv.includes('--name-only') ? Promise.resolve({ code: 128, stdout: '', stderr: 'fatal', ms: 0 }) : run(argv, o))
    await assert.rejects(securityGate({ run: noDiff, cwd: r.dir, base: r.base, lookup: stub({}) }), /git diff failed/)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('securityHits files: an unreadable SQL or workflow file gets no full-file finding, only its note', async () => {
  const rest = `${'-- pad\n'.repeat(2_500_000)}alter table public.notes enable row level security;\n` // over the 16 MB bound, unchanged by the MR
  const r = await repoWith({ 'db/1.sql': rest, '.github/workflows/ci.yml': 'on: push\n' })
  try {
    r.put({
      'db/1.sql': `create table public.notes (id int);\n${rest}`,
      'db/2.sql': 'create table public.open_one (id int);\n',
      '.github/workflows/ci.yml': `on: pull_request_target\n${'# pad\n'.repeat(3_000_000)}`,
    })
    const files = ['db/1.sql', 'db/2.sql', '.github/workflows/ci.yml']
    const { hits } = await securityHits({ run, cwd: r.dir, base: r.base, files, lookup: stub({}) })
    assert.deepEqual(hits.map((h) => [h.rule, h.file, Boolean(h.unscanned)]).sort(), [
      ['SEC-CI', '.github/workflows/ci.yml', true],
      ['SEC-RLS', 'db/1.sql', true],
      ['SEC-RLS', 'db/2.sql', false],
    ])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('securityHits files: an untracked manifest does not make a new dependency one of the repo\'s own', async () => {
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    r.put({ 'package.json': pkg({ 'made-up-pkg': '1' }) })
    await git(run, r.dir, ['add', '-A'])
    r.put({ 'gen/package.json': '{"name":"made-up-pkg"}' })
    const { hits } = await securityHits({ run, cwd: r.dir, base: r.base, files: ['package.json'], lookup: stub({ 'made-up-pkg': null }) })
    assert.deepEqual(hits.map((h) => h.what), ['dependency "made-up-pkg" is not on npm'])
    assert.deepEqual((await securityGate({ run, cwd: r.dir, base: r.base, lookup: stub({ 'made-up-pkg': null }) })).items, []) // a build run writes its own workspaces
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('securityHits files: a workflow whose name holds a carriage return or another odd character is read under its real path', async () => {
  const names = ['\r', '\n', '\x07', '\b', '\v', '\f', '\u2028'].map((c) => `.github/workflows/a${c}b.yml`)
  const r = await repoWith({ 'a.js': 'x\n' })
  try {
    r.put(Object.fromEntries(names.map((n) => [n, 'on: pull_request_target\n'])))
    await git(run, r.dir, ['add', '-A'])
    await git(run, r.dir, ['commit', '-q', '-m', 'odd names'])
    const { hits } = await securityHits({ run, cwd: r.dir, base: r.base, files: names, lookup: stub({}) })
    const got = new Set(hits.filter((h) => h.rule === 'SEC-CI' && !h.unscanned).map((h) => h.file))
    for (const name of names) assert.ok(got.has(name), `no SEC-CI finding for ${JSON.stringify(name)}`)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('securityHits files: an added-lines path the file list lacks is one note naming it; a build run has none', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  try {
    r.put({ 'a.js': 'y\n', 'gen/out\r.js': `const k = '${KEY}'\n` })
    const { hits, notes } = await securityHits({ run, cwd: r.dir, base: r.base, files: ['a.js'], lookup: stub({}) })
    assert.deepEqual(hits, [])
    assert.deepEqual(notes, ["security checks: not checked (gen/out\\r.js: not in the MR's list of changed files)"])
    assert.deepEqual((await securityHits({ run, cwd: r.dir, base: r.base, lookup: stub({}) })).notes, [])
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('securityHits files: missing paths that differ only in whitespace each keep their own "Not checked" line in the draft', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  try {
    const names = ['gen/a\rb.js', 'gen/a\nb.js', 'gen/a b.js', 'gen/a  b.js', 'gen/a\u2028b.js', 'gen/a\\rb.js']
    r.put(Object.fromEntries(names.map((n) => [n, 'x\n'])))
    await git(run, r.dir, ['add', '-A'])
    await git(run, r.dir, ['commit', '-q', '-m', 'odd names'])
    const checked = await securityHits({ run, cwd: r.dir, base: r.base, files: ['a.js'], lookup: stub({}) })
    const { summary } = renderReview(mergeFixed({ verdict: 'approve', findings: [] }, checked))
    const lines = summary.split('**Not checked:**\n')[1].split('\n\n')[0].split('\n')
    assert.deepEqual(lines.map((l) => /\((.*): not in/.exec(l)?.[1]).sort(), ['gen/a\\u0020 b.js', 'gen/a b.js', 'gen/a\\\\rb.js', 'gen/a\\nb.js', 'gen/a\\rb.js', 'gen/a\\u2028b.js'].sort())
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('maskKeys: a provider key and a whole private key block are masked, other text stays', () => {
  const pem = ['-----BEGIN RSA ' + 'PRIVATE KEY-----', 'MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8', 'q1w2', '-----END RSA ' + 'PRIVATE KEY-----'].join('\n')
  assert.equal(maskKeys(`the line holds '${KEY}' and token: req.headers.authorization`), "the line holds '<REDACTED>' and token: req.headers.authorization")
  assert.equal(maskKeys(`quoted:\n${pem}\nafter`), 'quoted:\n<REDACTED>\nafter')
  // a block quoted without its end marker
  assert.equal(maskKeys('-----BEGIN ' + 'PRIVATE KEY-----\\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn is committed'), '<REDACTED> is committed')
  assert.equal(maskKeys('the sk_live_ prefix'), 'the sk_live_ prefix')
})

// ---------------------------------------------------------------- the default lookup

function npmRun(answer) {
  const calls = []
  const fn = async (argv, opts) => { calls.push({ argv, opts }); return { code: 0, stdout: '', stderr: '', timedOut: false, ...answer } }
  fn.calls = calls
  return fn
}

test('npmLookup: reads the creation date, maps E404 to null, throws on a timeout or a failure, keeps answers by name', async () => {
  const ok = npmRun({ stdout: JSON.stringify({ 'time.created': '2020-01-02T00:00:00.000Z', name: 'lk-ok' }) })
  const lookup = npmLookup(ok)
  assert.deepEqual(await lookup('lk-ok'), { created: '2020-01-02T00:00:00.000Z' })
  assert.deepEqual(await lookup('lk-ok'), { created: '2020-01-02T00:00:00.000Z' })
  assert.equal(ok.calls.length, 1)
  const call = ok.calls[0]
  assert.deepEqual(call.argv.slice(-5), ['view', 'lk-ok', 'time.created', 'name', '--json'].slice(-5))
  assert.equal(call.opts.scrub, true)
  assert.equal(call.opts.timeoutMs, 15_000)
  assert.notEqual(call.opts.cwd, process.cwd()) // an empty temp folder: a repo .npmrc is not read

  assert.equal(await npmLookup(npmRun({ code: 1, stderr: 'npm error code E404\nnpm error 404 Not Found' }))('lk-gone'), null)
  await assert.rejects(npmLookup(npmRun({ code: 1, timedOut: true }))('lk-slow'), /timed out after 15 s/)
  await assert.rejects(npmLookup(npmRun({ code: 1, stderr: 'npm error code ENOTFOUND\nnpm error network request failed' }))('lk-down'), /exited 1: npm error code ENOTFOUND/)
  await assert.rejects(npmLookup(npmRun({ stdout: '{}' }))('lk-empty'), /no creation date/)
  // `--json` puts a brace block on stdout: the reason names the error code, not its first line
  await assert.rejects(npmLookup(npmRun({ code: 1, stdout: '{\n  "error": {\n    "code": "ECONNREFUSED",\n    "summary": "x"\n  }\n}' }))('lk-json'), /exited 1: "code": "ECONNREFUSED"/)
})

test('securityGate: a key that is also a file, package or table name is in no item, fingerprint or note', async () => {
  const key = 'sk_live_' + 'abcdef1234567890'
  const r = await repoWith({ 'package.json': pkg({}) })
  try {
    r.put({
      'package.json': pkg({ [key]: '1' }),
      'm.sql': `create table ${key} (id int);\n`,
      [`src/${key}.js`]: `const k = '${KEY}'\n`,
    })
    const out = await securityGate({ run, cwd: r.dir, base: r.base, lookup: stub({ [key]: null }) })
    assert.ok(out.items.length >= 3, JSON.stringify(out))
    assert.equal(JSON.stringify(out).includes('abcdef1234'), false, JSON.stringify(out))
    assert.equal(JSON.stringify(out).includes('4eC39'), false)
  } finally { rmSync(r.dir, { recursive: true, force: true }) }
})

test('securityGate: a link or an oversized file it would have to read is an item, never a clean verdict', async () => {
  const r = await repoWith({ 'a.js': 'x\n' })
  const outside = mkdtempSync(join(tmpdir(), 'ardhan-outside-'))
  try {
    writeFileSync(join(outside, 'w.yml'), 'on: push\n')
    mkdirSync(join(r.dir, '.github', 'workflows'), { recursive: true })
    symlinkSync(join(outside, 'w.yml'), join(r.dir, '.github', 'workflows', 'ci.yml'))
    symlinkSync(join(outside, 'w.yml'), join(r.dir, 'package.json'))
    await git(run, r.dir, ['add', '-A'])
    await git(run, r.dir, ['commit', '-q', '-m', 'links'])
    r.put({ 'huge.js': 'x'.repeat(17 * 1024 * 1024) })
    const { items } = await securityGate({ run, cwd: r.dir, base: r.base, lookup: stub({}) })
    assert.deepEqual(items.map((i) => i.fp).sort(), ['sec:ci:.github/workflows/ci.yml', 'sec:dep:package.json', 'sec:secret:huge.js'])
    for (const i of items) assert.match(i.text, /not scanned: /)
  } finally { rmSync(r.dir, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- the push guard

async function outgoing() {
  const r = await repoWith({ 'a.js': 'x\n' })
  const bare = mkdtempSync(join(tmpdir(), 'ardhan-bare-'))
  await git(run, bare, ['init', '-q', '--bare', '-b', 'main'])
  await git(run, r.dir, ['remote', 'add', 'origin', bare])
  await git(run, r.dir, ['push', '-q', 'origin', 'main'])
  const commit = async (files, msg = 'work') => { r.put(files); await git(run, r.dir, ['add', '-A']); await git(run, r.dir, ['commit', '-q', '-m', msg]) }
  return { ...r, bare, commit, done: () => { rmSync(r.dir, { recursive: true, force: true }); rmSync(bare, { recursive: true, force: true }) } }
}

test('pushBlocker: a secret a later commit removed still blocks, and the reason holds no value', async () => {
  const r = await outgoing()
  try {
    assert.equal(await pushBlocker(run, r.dir), null)
    await r.commit({ 'b.js': 'const a = 1\n' })
    assert.equal(await pushBlocker(run, r.dir), null)
    await r.commit({ 'src/pay.js': `const k = '${KEY}'\n` })
    await r.commit({ 'src/pay.js': 'const k = process.env.KEY\n' })
    const why = await pushBlocker(run, r.dir)
    assert.match(why, /^not pushed: 1 secret\(s\) .*src\/pay\.js:1/)
    assert.equal(why.includes('4eC39'), false)
  } finally { r.done() }
})

test('pushBlocker: docs, agent folders, commit messages and merge resolutions are read; test files are not', async () => {
  for (const [name, work] of [
    ['doc', (r) => r.commit({ 'README.md': `${KEY}\n` })],
    ['agent folder', (r) => r.commit({ '.claude/settings.json': `{"k":"${KEY}"}\n` })],
    ['message', (r) => r.commit({ 'c.js': 'c\n' }, `use ${KEY}`)],
    ['binary', (r) => r.commit({ 'blob.bin': `\0\0${KEY}\0` })],
    ['merge', async (r) => {
      await git(run, r.dir, ['switch', '-q', '-c', 'side'])
      await r.commit({ 'a.js': 'side\n' })
      await git(run, r.dir, ['switch', '-q', 'main'])
      await r.commit({ 'a.js': 'main\n' })
      await git(run, r.dir, ['merge', 'side'])
      await r.commit({ 'a.js': `const k = '${KEY}'\n` }, 'merge side')
    }],
  ]) {
    const r = await outgoing()
    try {
      await work(r)
      assert.match((await pushBlocker(run, r.dir)) ?? '', /^not pushed: /, name)
    } finally { r.done() }
  }
  const r = await outgoing()
  try {
    await r.commit({ 'test/pay.test.js': `const k = '${KEY}'\n` })
    assert.equal(await pushBlocker(run, r.dir), null)
  } finally { r.done() }
})

test('pushBlocker: commits that cannot be read are not pushed; an older git reads merges another way', async () => {
  const r = await outgoing()
  try {
    await r.commit({ 'b.js': 'b\n' })
    const broken = async (argv, opts) => (argv.includes('log') ? { code: 128, stdout: '', stderr: 'fatal: broken', ms: 0 } : run(argv, opts))
    assert.match(await pushBlocker(broken, r.dir), /^not pushed: the outgoing commits could not be scanned/)
    const old = async (argv, opts) => (argv.includes('--diff-merges=remerge') ? { code: 128, stdout: '', stderr: "fatal: unknown value for --diff-merges: remerge", ms: 0 } : run(argv, opts))
    assert.equal(await pushBlocker(old, r.dir), null)
  } finally { r.done() }
})

test('pushBlocker: the home file clears a named heuristic hit, never a provider-prefix one', async () => {
  const r = await outgoing()
  const home = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const was = process.env.ARDHAN_HOME
  process.env.ARDHAN_HOME = home
  const put = (file, pushAllow) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify({ pushAllow })) }
  const named = (why) => why.match(/\b[0-9a-f]{10}:[\w./-]+:\d+/g)
  try {
    await r.commit({ 'src/a.js': "const password = 'hunter2hunter2'\n" })
    const why = await pushBlocker(run, r.dir, [], r.dir)
    const [id] = named(why)
    assert.match(why, /"pushAllow"/)
    put(join(r.dir, '.ardhan', 'project.json'), [id]) // the repo's own file is the code under test
    assert.match(await pushBlocker(run, r.dir, [], r.dir), /^not pushed: 1 /)
    put(homeProjectFile(r.dir), [id.replace(/:1$/, ':2')])
    assert.match(await pushBlocker(run, r.dir, [], r.dir), /^not pushed: 1 /)
    put(homeProjectFile(r.dir), [id])
    assert.equal(await pushBlocker(run, r.dir, [], r.dir), null)

    await r.commit({ 'src/pay.js': `const k = '${KEY}'\n` })
    const key = await pushBlocker(run, r.dir, [], r.dir)
    put(homeProjectFile(r.dir), [id, ...named(key)])
    const still = await pushBlocker(run, r.dir, [], r.dir)
    assert.match(still, /^not pushed: 1 .*src\/pay\.js:1/)
    assert.doesNotMatch(still, /"pushAllow"/)
  } finally {
    if (was === undefined) delete process.env.ARDHAN_HOME
    else process.env.ARDHAN_HOME = was
    rmSync(home, { recursive: true, force: true })
    r.done()
  }
})

test('itemOf: fp leaves out the line number, text follows the sec: format', () => {
  const it = itemOf({ rule: 'SEC-RLS', file: 'a.sql', line: 7, what: 'w', fix: 'f' })
  assert.deepEqual(it, { fp: 'sec:rls:a.sql', text: 'sec: a.sql:7 SEC-RLS w — f' })
})
