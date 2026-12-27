import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveStyle, rtkFilter, rtkCompress, detectRtk } from '../src/style.js'
import { implementerBrief, reviewPrompt, plannerBrief } from '../src/briefs.js'
import { needsRealDeps } from '../src/engine.js'
import { checkItems } from '../src/runner.js'

test('style: defaults on, rtk only when installed, project can turn things off', () => {
  assert.deepEqual(resolveStyle('rtk 0.42.0'), { rtk: true, rtkVersion: 'rtk 0.42.0', caveman: 'full', ponytail: true })
  assert.equal(resolveStyle(null).rtk, false)
  const s = resolveStyle('rtk 1', { caveman: 'lite' }, { ponytail: false, rtk: false })
  assert.deepEqual([s.rtk, s.caveman, s.ponytail], [false, 'lite', false])
})

test('rtk filter is picked from the output, not the script name', () => {
  assert.equal(rtkFilter(' Test Files  4 failed | 46 passed (50)'), 'vitest')
  assert.equal(rtkFilter('src/a.ts(3,4): error TS2322: x'), 'tsc')
  assert.equal(rtkFilter('FAILED tests/a.py::test_x - assert'), 'pytest')
  assert.equal(rtkFilter('--- FAIL: TestX (0.00s)'), 'go-test')
  assert.equal(rtkFilter('some lint output'), null)
})

test('rtk compress keeps the plain output when rtk is missing or does not shrink it', async () => {
  const fail = async () => ({ code: 127, stdout: '', stderr: 'nope' })
  assert.equal(await rtkCompress(fail, 'Test Files 1 failed'), null)
  const echo = async (_argv, { stdin }) => ({ code: 0, stdout: stdin + ' more', stderr: '' })
  assert.equal(await rtkCompress(echo, 'Test Files 1 failed'), null)
  const shrink = async () => ({ code: 0, stdout: 'FAIL (1)', stderr: '' })
  assert.deepEqual(await rtkCompress(shrink, 'Test Files 1 failed\n'.repeat(20)), { filter: 'vitest', text: 'FAIL (1)' })
  assert.deepEqual(await detectRtk(async () => ({ code: 0, stdout: 'rtk 0.42.0\n' }), []), { exe: 'rtk', version: 'rtk 0.42.0' })
  assert.equal(await detectRtk(async () => ({ code: 0, stdout: 'Rust Type Kit 1' }), []), null) // name collision
  // not on PATH (server started before the install): found in an install folder
  const onlyFolder = async ([exe]) => (exe === 'C:\\x\\rtk.exe' ? { code: 0, stdout: 'rtk 1.2.0' } : { code: 127, stdout: '' })
  assert.deepEqual(await detectRtk(onlyFolder, ['C:\\x\\rtk.exe']), { exe: 'C:\\x\\rtk.exe', version: 'rtk 1.2.0' })
})

test('briefs carry Ponytail / RTK / Caveman only when on', () => {
  const on = { rtk: true, caveman: 'full', ponytail: true }
  const b = implementerBrief({ goal: 'g', worktree: '/w', style: on })
  assert.match(b, /Ponytail rules/)
  assert.match(b, /rtk git status/)
  assert.match(b, /Caveman style/)
  assert.match(b, /Conventional Commits/)
  const plain = implementerBrief({ goal: 'g', worktree: '/w' })
  assert.doesNotMatch(plain, /Ponytail|rtk |Caveman/)
  assert.match(reviewPrompt({ goal: 'g', base: 'b', files: [], style: on }), /overbuilding as MINOR/)
  assert.match(plannerBrief({ goal: 'g', repo: '/r', style: on }), /smallest version/)
})

test('implementer and repairer briefs ask for a todo_write list', () => {
  const rule = /Keep a todo list with todo_write.*in_progress.*completed/
  assert.match(implementerBrief({ goal: 'g', worktree: '/w' }), rule)
  assert.match(implementerBrief({ goal: 'g', worktree: '/w', round: 2, items: [{ text: 'fix it' }] }), rule)
})

test('a Next/Turbopack linked-node_modules build failure is recognised', () => {
  assert.ok(needsRealDeps('- Next.js is installed globally rather than as a project dependency. This is not supported'))
  assert.ok(needsRealDeps('Filesystem root used for resolution: C:\\x'))
  assert.ok(!needsRealDeps('Type error: x is not assignable'))
})

test('a module that does not resolve on a linked node_modules is recognised', () => {
  for (const out of [
    "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x' imported from /w/a.mjs",
    "Error: Cannot find module './y'",
    'Failed to resolve entry for package "y". The package may have incorrect main/module/exports',
    '> app@1 build\n> vite build\nsh: 1: vite: not found',
    '/bin/sh: vite: not found',
    'sh: vite: command not found',
  ]) assert.ok(needsRealDeps(out), out)
  for (const out of ['expected user not found', 'Type error: x is not assignable', 'FAIL a > b\n  AssertionError: route not found', '', undefined]) assert.ok(!needsRealDeps(out), String(out))
})

test('repair items use the rtk view when there is one', () => {
  const { items } = checkItems([{ name: 'unit', status: 'FAIL', fp: 'f', output: 'long raw', brief: 'FAIL (1)\n1. a > b', command: 'npm test' }])
  assert.match(items[0].text, /FAIL \(1\)/)
  assert.doesNotMatch(items[0].text, /long raw/)
})

test('a NEW failure shows only its own output block', async () => {
  const { excerpt } = await import('../src/runner.js')
  const out = [' FAIL  old.test > a', 'old detail', '⎯⎯⎯⎯⎯⎯[1/2]⎯', ' FAIL  new.test > b', 'AssertionError: expected true to be false', ' ❯ new.test:3', '⎯⎯⎯⎯⎯⎯[2/2]⎯', 'Tests 2 failed'].join('\n')
  const e = excerpt(out, ['new.test > b'])
  assert.match(e, /expected true to be false/)
  assert.doesNotMatch(e, /old detail|Tests 2/)
  assert.equal(excerpt(out, ['missing']), '')
})

test('the builder and tester briefs ask for todo items that start with the id the board matches', () => {
  assert.match(implementerBrief({ goal: 'g', worktree: '/w' }), /Start an item's text with its id when it has one \(AC1\)/)
  assert.match(implementerBrief({ goal: 'g', worktree: '/w', spec: 's', task: { id: 'T2', title: 't', files: ['a'], done: ['x'] } }), /with its id when it has one \(T2\.1\)/)
})
