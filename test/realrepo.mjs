// Manual end-to-end check of the automatic loop on a real repo (not part of npm test):
//   node test/realrepo.mjs <repo>
// Makes a throwaway worktree of the repo, records a baseline, (1) a harmless code edit → expect pass despite tests
// that already fail on the base; (2) a breaking edit → expect a repair with only the NEW failure listed.
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nodeRunner, git } from '../src/proc.js'
import { evaluateStop } from '../src/loop.js'
import { baseline } from '../src/repo.js'

const repo = process.argv[2]
const run = nodeRunner()
const wt = join(mkdtempSync(join(tmpdir(), 'ardhan-real-')), 'wt')
await git(run, repo, ['worktree', 'add', '--detach', wt, 'HEAD'])
if (existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(wt, 'node_modules'), 'junction')
const log = (e) => { if (e.type !== 'check' || e.status !== 'RUNNING') console.log('  ·', JSON.stringify(e).slice(0, 200)) }
try {
  const state = { base: await baseline(run, wt) }
  const target = process.argv[3] || 'packages/domain/src/index.ts'
  const original = readFileSync(join(wt, target), 'utf8')
  writeFileSync(join(wt, target), `${original}\n// ardhan harmless edit\n`)
  console.log('1) harmless edit')
  const a = await evaluateStop({ run, repo: wt, state, onEvent: log })
  console.log('   →', a.outcome, a.reason ?? '')
  const testFile = process.argv[4]
  if (testFile) {
    const t = readFileSync(join(wt, testFile), 'utf8')
    writeFileSync(join(wt, testFile), `${t}\nimport { test as __t, expect as __e } from 'vitest'\n__t('ardhan deliberately broken', () => __e(1).toBe(2))\n`)
    console.log('2) breaking edit')
    const b = await evaluateStop({ run, repo: wt, state, onEvent: log })
    console.log('   →', b.outcome)
    console.log(String(b.steer ?? '').split('\n').slice(0, 8).join('\n'))
  }
} finally {
  await git(run, repo, ['worktree', 'remove', '--force', wt])
}
