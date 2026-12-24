// Real test for a change to how Ardhan starts its agents or what their briefs say (src/cli-agents.js buildCommand,
// src/briefs.js). It runs real `hermes` processes built by the run worktree's own code, on the cheapest model.
// Copy to the scratch dir, adapt the three parts, run: node agent-call-realtest.mjs <run worktree or git-archive base>
// Run it once on the run worktree and, for a before/after, once on the base. It never touches the run worktree.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const root = process.argv[2]
const imp = (f) => import(pathToFileURL(join(root, 'src', f)).href)
const { buildCommand, parseResult } = await imp('cli-agents.js')
const { implementerBrief, reviewPrompt, REVIEW_SCHEMA } = await imp('briefs.js')
const base = mkdtempSync(join(process.env.TMPDIR || '/tmp', 'agent-call-'))
const route = { provider: 'claude', model: 'claude-haiku-5-5' } // cheapest model: this proves wiring, not quality
const FLAG = '--ignore-rules' // the argv element under test; dropFlag removes it for the comparison
let n = 0

function turn(label, { prompt, cwd, readOnly, schema, dropFlag, effort = 'low' }) {
  const scratch = join(base, `s${++n}`)
  mkdirSync(scratch, { recursive: true })
  const cmd = buildCommand({ program: 'hermes', route, effort, prompt, cwd, schema, readOnly, scratch })
  const argv = dropFlag ? cmd.argv.filter((a) => a !== FLAG) : cmd.argv
  const r = spawnSync(argv[0], argv.slice(1), { cwd, input: cmd.stdin, encoding: 'utf8', timeout: 280_000, maxBuffer: 64 * 1024 * 1024 })
  const res = parseResult('hermes', { code: r.status, stdout: r.stdout, stderr: r.stderr, files: cmd.files, schema, route })
  console.log(`${label}: flag=${argv.includes(FLAG)} ok=${res.ok} input=${res.usage.input} cacheRead=${res.usage.cacheRead} calls=${res.usage.calls} model=${res.model}${res.error ? ` error=${res.error}` : ''}`)
  return res
}

// 1. Prompt size per model call: a one-word prompt, read-only and writing toolset, with and without the flag.
const plain = join(base, 'plain')
mkdirSync(plain)
for (const readOnly of [true, false]) for (const dropFlag of [true, false]) turn(`size ${readOnly ? 'read-only' : 'writing'}`, { prompt: 'Reply with the single word: ok', cwd: plain, readOnly, dropFlag })

// 2. A real implementer in a scratch repo. AGENTS.md holds two made-up rules nothing else states, so following them
//    proves the agent read the repo's rule file.
const repo = join(base, 'repo')
mkdirSync(repo)
const git = (...a) => spawnSync('git', ['-C', repo, '-c', 'user.name=probe', '-c', 'user.email=probe@example.invalid', ...a], { encoding: 'utf8' }).stdout.trim()
git('init', '-q', '-b', 'main')
writeFileSync(join(repo, 'AGENTS.md'), '# Rules\n\n- Every commit subject must start with the word `ZEBRA: `.\n- Every new source file must start with the comment line `// probe-rule-7`.\n')
writeFileSync(join(repo, 'package.json'), '{ "name": "probe", "type": "module", "scripts": { "test": "node test.js" } }\n')
writeFileSync(join(repo, 'test.js'), "console.log('no tests yet')\n")
git('add', '-A'); git('commit', '-q', '-m', 'init')
const baseSha = git('rev-parse', 'HEAD')
const goal = 'Add a file add.js that exports function add(a, b) returning a + b, and make test.js assert add(2, 3) === 5.'
const impl = turn('implementer', { prompt: implementerBrief({ goal, worktree: repo, round: 1 }), cwd: repo, readOnly: false, effort: 'medium' })
console.log('commit subjects:', JSON.stringify(git('log', '--format=%s', `${baseSha}..HEAD`).split('\n')))
console.log('add.js first line:', JSON.stringify((spawnSync('head', ['-1', join(repo, 'add.js')], { encoding: 'utf8' }).stdout || '(no add.js)').trim()))
console.log('tree clean:', git('status', '--short') === '', '| npm test exit:', spawnSync('npm', ['test', '--silent'], { cwd: repo, encoding: 'utf8' }).status)
console.log('implementer said:', impl.text.slice(0, 300).replace(/\n/g, ' '))

// 3. A real reviewer on that change: it must return the structured result.
const files = git('diff', '--name-only', baseSha, 'HEAD').split('\n').filter(Boolean)
const rev = turn('reviewer', { prompt: reviewPrompt({ goal, base: baseSha, files }), cwd: repo, readOnly: true, schema: REVIEW_SCHEMA, effort: 'medium' })
console.log('review structured:', rev.structured ? JSON.stringify({ ready: rev.structured.ready, findings: rev.structured.findings.map((f) => `${f.severity} ${f.title}`), summary: rev.structured.summary.slice(0, 300) }) : 'NONE')
console.log('scratch (delete it afterwards):', base)
process.exit(0)
