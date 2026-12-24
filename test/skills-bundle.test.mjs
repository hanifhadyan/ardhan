// `ardhan skills export|import`: temporary homes only (the real ~/.hermes, ~/.agents and ~/.claude are never touched).
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exportSkills, importSkills } from '../src/skills-bundle.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const tmp = (p) => mkdtempSync(join(tmpdir(), p))
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const skill = (dir, name, body = '') => put(join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n${body}`)
const now = new Date('2026-11-17T10:00:00Z')

/** A home like the Linux one: Hermes categories, hub state, links between roots, Ardhan's own link, a node_modules. */
function linuxHome() {
  const home = tmp('ardhan-bundle-src-')
  const outside = tmp('ardhan-bundle-kb-') // a skill that lives in another repo and is linked in
  skill(join(outside, 'kb-skill'), 'kb-skill')
  skill(join(home, '.hermes/skills/design/hallmark'), 'hallmark')
  put(join(home, '.hermes/skills/design/DESCRIPTION.md'), 'design skills')
  put(join(home, '.hermes/skills/.hub/lock.json'), '{}')
  put(join(home, '.hermes/skills/design/hallmark/node_modules/x/index.js'), '')
  mkdirSync(join(home, '.hermes/skills/software-development'), { recursive: true })
  symlinkSync(join(root, 'skills/ardhan'), join(home, '.hermes/skills/software-development/ardhan'))
  skill(join(home, '.agents/skills/tdd-workflow'), 'tdd-workflow')
  put(join(home, '.agents/skills/tdd-workflow/references/a.md'), 'ref')
  symlinkSync(join(outside, 'kb-skill'), join(home, '.agents/skills/kb-skill'))
  mkdirSync(join(home, '.claude/skills'), { recursive: true })
  symlinkSync('../../.agents/skills/tdd-workflow', join(home, '.claude/skills/tdd-workflow'))
  return home
}

test('export then import into an empty home: content arrives, links become files, machine state and Ardhan stay out', () => {
  const src = linuxHome()
  const file = join(tmp('ardhan-bundle-out-'), 'skills.tgz')
  const ex = exportSkills(file, { home: src })
  assert.equal(ex.ok, true, ex.lines.join('\n'))
  assert.match(ex.lines.join('\n'), /skipped .*ardhan: Ardhan's own skill/)

  const dst = tmp('ardhan-bundle-dst-')
  const im = importSkills(file, { home: dst, now })
  assert.equal(im.ok, true, im.lines.join('\n'))
  assert.equal(readFileSync(join(dst, '.claude/skills/tdd-workflow/SKILL.md'), 'utf8'), '---\nname: tdd-workflow\n---\n')
  assert.equal(lstatSync(join(dst, '.claude/skills/tdd-workflow')).isSymbolicLink(), false)
  assert.ok(existsSync(join(dst, '.agents/skills/kb-skill/SKILL.md')))
  assert.ok(existsSync(join(dst, '.agents/skills/tdd-workflow/references/a.md')))
  assert.ok(existsSync(join(dst, '.hermes/skills/design/DESCRIPTION.md')))
  assert.ok(existsSync(join(dst, '.hermes/skills/design/hallmark/SKILL.md')))
  for (const gone of ['.hermes/skills/.hub', '.hermes/skills/design/hallmark/node_modules', '.hermes/skills/software-development/ardhan']) {
    assert.equal(existsSync(join(dst, gone)), false, gone)
  }
  assert.match(im.lines.at(-2), /^5 added, 0 kept, 0 replaced/)
})

test('without --home the Hermes part goes to HERMES_HOME (Windows: %LOCALAPPDATA%\\hermes), the rest to the home folder', (t) => {
  const file = join(tmp('ardhan-bundle-out-'), 'skills.tgz')
  assert.equal(exportSkills(file, { home: linuxHome() }).ok, true)
  const home = tmp('ardhan-bundle-home-')
  const hermes = tmp('ardhan-bundle-hermes-')
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, HERMES_HOME: process.env.HERMES_HOME }
  t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v })
  Object.assign(process.env, { HOME: home, USERPROFILE: home, HERMES_HOME: hermes })
  const im = importSkills(file, { now })
  assert.equal(im.ok, true, im.lines.join('\n'))
  assert.ok(existsSync(join(hermes, 'skills/design/hallmark/SKILL.md')))
  assert.equal(existsSync(join(home, '.hermes')), false)
  assert.ok(existsSync(join(home, '.agents/skills/tdd-workflow/SKILL.md')))
  const back = join(tmp('ardhan-bundle-out-'), 'again.tgz')
  assert.match(exportSkills(back).lines.join('\n'), /\.hermes[\\/]skills: 1 skills/)
})

test('import keeps an existing skill; --replace backs it up first; --dry-run writes nothing', () => {
  const file = join(tmp('ardhan-bundle-out-'), 'skills.tgz')
  assert.equal(exportSkills(file, { home: linuxHome() }).ok, true)
  const dst = tmp('ardhan-bundle-dst-')
  skill(join(dst, '.agents/skills/tdd-workflow'), 'tdd-workflow', 'my Windows edit')
  const mine = readFileSync(join(dst, '.agents/skills/tdd-workflow/SKILL.md'), 'utf8')

  const dry = importSkills(file, { home: dst, replace: true, dry: true, now })
  assert.match(dry.lines.join('\n'), /\[dry-run\] replaced .*tdd-workflow/)
  assert.deepEqual(readdirSync(dst), ['.agents'])

  const kept = importSkills(file, { home: dst, now })
  assert.match(kept.lines.join('\n'), /kept existing .*agents.skills.tdd-workflow/)
  assert.equal(readFileSync(join(dst, '.agents/skills/tdd-workflow/SKILL.md'), 'utf8'), mine)

  const swapped = importSkills(file, { home: dst, replace: true, now })
  assert.match(swapped.lines.join('\n'), /replaced .*agents.skills.tdd-workflow/)
  assert.equal(readFileSync(join(dst, '.agents/skills/tdd-workflow/SKILL.md'), 'utf8'), '---\nname: tdd-workflow\n---\n')
  assert.equal(readFileSync(join(dst, '.ardhan/backups/2026-11-17T10-00-00-000Z/.agents/skills/tdd-workflow/SKILL.md'), 'utf8'), mine)
})

test('export refuses a skill that holds a secret and writes no file', () => {
  const home = tmp('ardhan-bundle-src-')
  skill(join(home, '.agents/skills/leaky'), 'leaky', `token: ghp_${'a'.repeat(36)}\n`)
  const file = join(tmp('ardhan-bundle-out-'), 'skills.tgz')
  const r = exportSkills(file, { home })
  assert.equal(r.ok, false)
  assert.match(r.lines.join('\n'), /Nothing was written[\s\S]*leaky.SKILL\.md/)
  assert.doesNotMatch(r.lines.join('\n'), /ghp_/)
  assert.equal(existsSync(file), false)
})

test('import refuses a bundle with a link or a path outside the skill folders, and changes nothing', () => {
  for (const make of [
    (d) => { mkdirSync(join(d, '.agents/skills'), { recursive: true }); symlinkSync('/etc', join(d, '.agents/skills/evil')) },
    (d) => put(join(d, '.ssh/authorized_keys'), 'x'),
  ]) {
    const d = tmp('ardhan-bundle-bad-')
    make(d)
    const file = join(tmp('ardhan-bundle-out-'), 'bad.tgz')
    assert.equal(spawnSync('tar', ['-czf', file, '-C', d, '.']).status, 0)
    const dst = tmp('ardhan-bundle-dst-')
    const r = importSkills(file, { home: dst })
    assert.equal(r.ok, false)
    assert.match(r.lines[0], /not a skills bundle/)
    assert.deepEqual(readdirSync(dst), [])
  }
})
