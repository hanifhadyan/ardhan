// The ship preview's file list (the final diff) feeds the MR description: Out entries that name a changed path are marked.
// A rename counts at both ends (its source is removed by the MR), and a failed read of the list refuses the preview.
// Origin is a real bare repo on disk; the forge is a fake runner. Nothing touches the network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { Engine } from '../src/engine.js'
import { Store, newRun, parseCriteria } from '../src/store.js'
import { resolveRoles } from '../src/models.js'

const real = nodeRunner()
const catalog = { claude: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'], codex: ['gpt-6.1-sol'] }
const MR_URL = 'https://gitlab.example.com/g/p/-/merge_requests/7'
const MARK = ' (changed in this MR: see What changed)'
const BODY = Array.from({ length: 30 }, (_, i) => `export const line${i} = ${i}\n`).join('') // long enough for git to see a rename
const SPEC = `# Move a
## Goal
Move legacy/a.js to src/a.js.
## Acceptance criteria
- [ ] AC1: src/a.js exists
## Scope
- In: src/a.js
- Out: \`legacy/a.js\`; \`legacy/\`; \`docs/\`
`

async function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-shipfiles-'))
  await git(real, dir, ['init', '-q', '-b', 'main'])
  await git(real, dir, ['config', 'user.email', 't@t'])
  await git(real, dir, ['config', 'user.name', 't'])
  mkdirSync(join(dir, '.ardhan'))
  mkdirSync(join(dir, 'legacy'))
  writeFileSync(join(dir, 'check.mjs'), 'process.exit(0)')
  writeFileSync(join(dir, '.ardhan', 'project.json'), JSON.stringify({ checks: { unit: 'node check.mjs' }, maxRounds: 3, lessons: false }))
  writeFileSync(join(dir, 'legacy', 'a.js'), BODY)
  await git(real, dir, ['add', '-A'])
  await git(real, dir, ['commit', '-q', '-m', 'init'])
  const bare = mkdtempSync(join(tmpdir(), 'ardhan-origin-'))
  await git(real, bare, ['init', '-q', '--bare', '-b', 'main'])
  await git(real, dir, ['remote', 'add', 'origin', bare])
  await git(real, dir, ['push', '-q', 'origin', 'main'])
  return dir
}

async function ready({ failList = () => false } = {}) {
  const dir = await makeRepo()
  process.env.ARDHAN_HOME = mkdtempSync(join(tmpdir(), 'ardhan-home-'))
  const runner = (argv, opts) => {
    if (argv[0] === 'glab' || argv[0] === 'gh') return Promise.resolve({ code: 0, stdout: `${MR_URL}\n`, stderr: '' })
    if (argv.includes('--name-only') && argv.includes('-z') && failList()) return Promise.resolve({ code: 128, stdout: '', stderr: 'fatal: bad object', ms: 0 })
    return real(argv, opts)
  }
  const subagents = {
    async startActivation(spec) {
      const role = spec.label.replace('ardhan ', '')
      if (role === 'implementer') { mkdirSync(join(spec.request.cwd, 'src')); renameSync(join(spec.request.cwd, 'legacy', 'a.js'), join(spec.request.cwd, 'src', 'a.js')) }
      const structured = { ready: true, summary: 'ok', criteria: [{ id: 'AC1', met: true, evidence: 'src/a.js:1' }], findings: [] }
      return { childId: 'c', result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], structured }), dispose: async () => {} }
    },
  }
  const store = new Store()
  const engine = new Engine({ run: runner, store, subagents, roles: () => resolveRoles(catalog), remoteUrl: 'https://gitlab.example.com/g/p.git', notify: () => {} })
  const r = store.save({ ...newRun(store, { sessionId: 's', repo: dir, goal: 'move a' }), spec: { title: 'Move a', text: SPEC, sha256: 'x' }, criteria: parseCriteria(SPEC) })
  const out = await engine.execute(r.id, {})
  assert.equal(out.stage, 'ready', JSON.stringify(out.blocked ?? out.notes))
  return { engine, id: r.id }
}

test('shipPreview: a rename lists both its source and destination, so an Out entry naming the source or its folder is marked', async () => {
  const t = await ready()
  const pre = await t.engine.shipPreview(t.id)
  assert.deepEqual([...pre.files].sort(), ['legacy/a.js', 'src/a.js'])
  const out = pre.body.split('## Out of scope\n\n')[1]
  assert.equal(out, `\`legacy/a.js\`${MARK}; \`legacy/\`${MARK}; \`docs/\``)
})

test('shipPreview: a failed read of the changed files refuses the preview with the error, and stores none', async () => {
  let fail = false
  const t = await ready({ failList: () => fail })
  const prepared = t.engine.d.store.get(t.id).shipPreview // READY prepared it
  assert.ok(prepared)
  fail = true
  await assert.rejects(t.engine.shipPreview(t.id), /changed files cannot be listed for the preview: fatal: bad object/)
  assert.deepEqual(t.engine.d.store.get(t.id).shipPreview, prepared) // the refused call stored nothing: the READY one stays
})
