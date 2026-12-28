// `ardhan install`: every host, with a temporary HOME (the real ~/.hermes, ~/.claude, ~/.codex and ~/.agents are never
// touched) and a fake `hermes` on PATH.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { install } from '../src/install.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const win = process.platform === 'win32'
const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const tmp = (p) => mkdtempSync(join(tmpdir(), p))
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))
const isLink = (p, target) => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() && readlinkSync(p) === target
/** The CLI on PATH: a link, on Windows a script that runs it. */
const isCli = (p) => (win ? /^#!\/bin\/sh\nexec node \S+\/bin\/ardhan\.mjs "\$@"\n$/.test(readFileSync(p, 'utf8')) : isLink(p, join(root, 'bin/ardhan.mjs')))

/** A temporary HOME and a PATH holding a fake `hermes` that records its arguments and the HOME it ran with. */
function setup({ withHermes = true } = {}) {
  const home = tmp('ardhan-install-home-')
  const bin = tmp('ardhan-install-bin-')
  const calls = join(bin, 'calls.txt')
  if (withHermes && win) writeFileSync(join(bin, 'hermes.cmd'), `@>>"${calls}" echo %* HOME=%HOME% HERMES_HOME=%HERMES_HOME%\r\n`) // Windows runs no extensionless script
  else if (withHermes) {
    writeFileSync(join(bin, 'hermes'), `#!/bin/sh\necho "$* HOME=$HOME HERMES_HOME=$HERMES_HOME" >> ${JSON.stringify(calls)}\n`)
    chmodSync(join(bin, 'hermes'), 0o755)
  }
  const env = { PATH: bin }
  return { home, env, calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split(/\r?\n/) : []), opts: (extra) => ({ home, env, ...extra }) }
}

const ardhanCommands = (data) => Object.entries(data.hooks ?? {}).flatMap(([event, groups]) => groups.flatMap((g) => (g.hooks ?? []).filter((h) => h.command.includes('bin/ardhan.mjs hook')).map((h) => ({ event, matcher: g.matcher, command: h.command, timeout: h.timeout }))))
const tree = (dir) => readdirSync(dir, { recursive: true }).sort()

test('hermes: links the plugin and skill, enables it, a second install changes nothing, uninstall removes the links', () => {
  const t = setup()
  const first = install('hermes', t.opts())
  assert.equal(first.ok, true)
  assert.ok(isLink(join(t.home, '.hermes/plugins/ardhan'), join(root, 'hosts/hermes/ardhan')))
  assert.ok(isLink(join(t.home, '.hermes/skills/software-development/ardhan'), join(root, 'skills/ardhan')))
  assert.ok(isCli(join(t.home, '.local/bin/ardhan')))
  assert.deepEqual(t.calls(), [`plugins enable ardhan HOME=${t.home} HERMES_HOME=${join(t.home, '.hermes')}`]) // the temp home, never the real one
  assert.match(first.lines.join('\n'), /restart the Hermes gateway/)
  const before = tree(t.home)
  const second = install('hermes', t.opts())
  assert.deepEqual(tree(t.home), before)
  assert.match(second.lines.join('\n'), /already linked .*plugins[\\/]ardhan/)
  const out = install('hermes', t.opts({ uninstall: true }))
  assert.equal(out.ok, true)
  assert.equal(lstatSync(join(t.home, '.hermes/plugins/ardhan'), { throwIfNoEntry: false }), undefined)
  assert.equal(lstatSync(join(t.home, '.hermes/skills/software-development/ardhan'), { throwIfNoEntry: false }), undefined)
  assert.match(t.calls().at(-1), /^plugins disable ardhan /)
  assert.ok(isCli(join(t.home, '.local/bin/ardhan')), 'the shared CLI stays while other hosts may use it')
})

test('hermes: without --home the links go to HERMES_HOME (Windows keeps it in %LOCALAPPDATA%); an explicit home ignores it', () => {
  const t = setup({ withHermes: false })
  const hermesHome = tmp('ardhan-install-hermes-home-')
  const env = { ...t.env, HERMES_HOME: hermesHome }
  const dry = install('hermes', { env, dry: true })
  assert.ok(dry.lines.some((l) => l.includes(`linked ${join(hermesHome, 'plugins', 'ardhan')} `)), dry.lines.join('\n'))
  install('hermes', { home: t.home, env })
  assert.ok(isLink(join(t.home, '.hermes/plugins/ardhan'), join(root, 'hosts/hermes/ardhan')))
  assert.deepEqual(readdirSync(hermesHome), [])
})

test('hermes: without `hermes` on PATH the enable step is skipped and said so', () => {
  const t = setup({ withHermes: false })
  const r = install('hermes', t.opts())
  assert.equal(r.ok, true)
  assert.match(r.lines.join('\n'), /skipped `hermes plugins enable ardhan`: hermes is not on PATH/)
  assert.ok(isLink(join(t.home, '.hermes/plugins/ardhan'), join(root, 'hosts/hermes/ardhan')))
})

test('claude-code: hooks in settings.json (foreign ones kept), skill and command links, backup, idempotent, exact uninstall', () => {
  const t = setup()
  const file = join(t.home, '.claude/settings.json')
  mkdirSync(dirname(file), { recursive: true })
  const original = {
    theme: 'dark',
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk hook claude' }] }],
      // an Ardhan entry from a checkout that has since moved: replaced, not duplicated
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node /old/place/bin/ardhan.mjs hook prompt --host claude-code', timeout: 30 }, { type: 'command', command: 'echo mine' }] }],
    },
  }
  writeFileSync(file, JSON.stringify(original, null, 2))
  install('claude-code', t.opts())
  const data = readJson(file)
  assert.equal(data.theme, 'dark')
  const mine = ardhanCommands(data)
  assert.deepEqual(mine.map((m) => [m.event, m.matcher]), [['PreToolUse', 'Bash'], ['UserPromptSubmit', undefined], ['Stop', undefined]])
  for (const m of mine) assert.match(m.command, new RegExp(`^node ${reEscape(root.replaceAll('\\', '/'))}/bin/ardhan.mjs hook (prompt|tool|stop) --host claude-code$`))
  assert.deepEqual(mine.map((m) => m.timeout > 0), [true, true, true])
  assert.ok(data.hooks.PreToolUse.some((g) => g.hooks.some((h) => h.command === 'rtk hook claude')), 'foreign hook kept')
  assert.ok(data.hooks.UserPromptSubmit.some((g) => g.hooks.some((h) => h.command === 'echo mine')), 'foreign hook in the same group kept')
  assert.ok(!JSON.stringify(data).includes('/old/place'))
  // backup of the file as it was, before the change
  const backups = readdirSync(join(t.home, '.ardhan/backups'))
  assert.equal(backups.length, 1)
  assert.deepEqual(readJson(join(t.home, '.ardhan/backups', backups[0], '.claude/settings.json')), original)
  assert.ok(isLink(join(t.home, '.claude/skills/ardhan'), join(root, 'skills/ardhan')))
  assert.ok(isLink(join(t.home, '.claude/commands/ardhan.md'), join(root, 'hosts/claude-code/commands/ardhan.md')))
  assert.equal(t.calls().length, 0, 'claude-code never runs hermes')

  // second install: no byte changes, no new backup
  const bytes = readFileSync(file, 'utf8')
  const again = install('claude-code', t.opts({ now: new Date(Date.now() + 5000) }))
  assert.equal(readFileSync(file, 'utf8'), bytes)
  assert.equal(readdirSync(join(t.home, '.ardhan/backups')).length, 1)
  assert.match(again.lines.join('\n'), /hooks already in/)

  // uninstall: only Ardhan's entries and links go
  install('claude-code', t.opts({ uninstall: true }))
  assert.deepEqual(readJson(file), { theme: 'dark', hooks: { PreToolUse: original.hooks.PreToolUse, UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } })
  assert.equal(lstatSync(join(t.home, '.claude/skills/ardhan'), { throwIfNoEntry: false }), undefined)
  assert.equal(lstatSync(join(t.home, '.claude/commands/ardhan.md'), { throwIfNoEntry: false }), undefined)
})

test('an older Windows install\'s hook (a `\\\\`-escaped backslash path) is recognised: replaced on install, removed on uninstall', () => {
  const t = setup({ withHermes: false })
  const file = join(t.home, '.codex/hooks.json')
  mkdirSync(dirname(file), { recursive: true })
  const old = 'node E:\\\\Work\\\\agent-ardhan\\\\bin\\\\ardhan.mjs hook stop --host codex'
  writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: old, timeout: 600 }] }] } }))
  install('codex', t.opts())
  const stops = readJson(file).hooks.Stop.flatMap((g) => g.hooks.map((h) => h.command))
  assert.equal(stops.length, 1, stops.join('\n'))
  assert.ok(!stops[0].includes('\\'), stops[0])
  writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: old, timeout: 600 }] }] } }))
  install('codex', t.opts({ uninstall: true }))
  assert.deepEqual(readJson(file), {})
})

test('codex: creates hooks.json (no backup of a file that did not exist), skill in ~/.agents/skills, uninstall empties it', () => {
  const t = setup()
  install('codex', t.opts())
  const file = join(t.home, '.codex/hooks.json')
  const mine = ardhanCommands(readJson(file))
  assert.deepEqual(mine.map((m) => m.event), ['UserPromptSubmit', 'PreToolUse', 'Stop'])
  assert.equal(mine[1].matcher, 'Bash')
  assert.ok(mine.every((m) => m.command.endsWith('--host codex')))
  assert.ok(isLink(join(t.home, '.agents/skills/ardhan'), join(root, 'skills/ardhan')))
  assert.equal(existsSync(join(t.home, '.ardhan/backups')), false)
  const bytes = readFileSync(file, 'utf8')
  install('codex', t.opts())
  assert.equal(readFileSync(file, 'utf8'), bytes)
  install('codex', t.opts({ uninstall: true }))
  assert.deepEqual(readJson(file), {})
  assert.equal(lstatSync(join(t.home, '.agents/skills/ardhan'), { throwIfNoEntry: false }), undefined)
})

test('a foreign file or link at a link path is left alone and reported, on install and uninstall', () => {
  const t = setup()
  const skill = join(t.home, '.claude/skills/ardhan')
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'mine.md'), 'keep')
  mkdirSync(join(t.home, '.local/bin'), { recursive: true })
  writeFileSync(join(t.home, '.local/bin/ardhan'), 'a different tool')
  for (const uninstall of [false, true]) {
    const r = install('claude-code', t.opts({ uninstall }))
    assert.match(r.lines.join('\n'), new RegExp(`left alone ${reEscape(skill)}`))
    assert.equal(readFileSync(join(skill, 'mine.md'), 'utf8'), 'keep')
  }
  install('all', t.opts()) // a file where the CLI link goes
  assert.equal(readFileSync(join(t.home, '.local/bin/ardhan'), 'utf8'), 'a different tool')
  install('all', t.opts({ uninstall: true }))
  assert.equal(readFileSync(join(t.home, '.local/bin/ardhan'), 'utf8'), 'a different tool')
})

test('--dry-run prints the actions and changes nothing', () => {
  const t = setup()
  mkdirSync(join(t.home, '.claude'), { recursive: true })
  writeFileSync(join(t.home, '.claude/settings.json'), '{"a":1}')
  const before = tree(t.home)
  const r = install('all', t.opts({ dry: true }))
  assert.deepEqual(tree(t.home), before)
  assert.equal(readFileSync(join(t.home, '.claude/settings.json'), 'utf8'), '{"a":1}')
  assert.equal(t.calls().length, 0)
  assert.ok(r.lines.length > 8 && r.lines.every((l) => l.startsWith('[dry-run] ')))
  assert.match(r.lines.join('\n'), /would run: hermes plugins enable ardhan/)
  assert.match(r.lines.join('\n'), /added UserPromptSubmit, PreToolUse and Stop hooks to .*settings\.json/)
})

test('every host links the same shared skills from this repo, so their rules match on every host; uninstall removes them', () => {
  const t = setup()
  install('all', t.opts())
  for (const s of ['ardhan-run-ops', 'coding-agent-harness']) {
    const paths = [`.hermes/skills/software-development/${s}`, `.claude/skills/${s}`, `.agents/skills/${s}`]
    for (const p of paths) assert.ok(isLink(join(t.home, p), join(root, 'skills', s)), p)
    assert.ok(existsSync(join(root, 'skills', s, 'SKILL.md')))
  }
  install('all', t.opts({ uninstall: true }))
  for (const s of ['ardhan-run-ops', 'coding-agent-harness'])
    for (const p of [`.hermes/skills/software-development/${s}`, `.claude/skills/${s}`, `.agents/skills/${s}`])
      assert.equal(lstatSync(join(t.home, p), { throwIfNoEntry: false }), undefined, p)
})

test('all: every host, one CLI link; `all --uninstall` removes it', () => {
  const t = setup()
  install('all', t.opts())
  for (const p of ['.hermes/plugins/ardhan', '.claude/skills/ardhan', '.agents/skills/ardhan']) assert.ok(lstatSync(join(t.home, p)).isSymbolicLink(), p)
  assert.ok(isCli(join(t.home, '.local/bin/ardhan')))
  assert.ok(existsSync(join(t.home, '.claude/settings.json')) && existsSync(join(t.home, '.codex/hooks.json')))
  install('all', t.opts({ uninstall: true }))
  for (const p of ['.hermes/plugins/ardhan', '.claude/skills/ardhan', '.agents/skills/ardhan', '.local/bin/ardhan']) assert.equal(lstatSync(join(t.home, p), { throwIfNoEntry: false }), undefined, p)
})

test('Windows: folders get junctions (no privilege needed) and ardhan.cmd runs the CLI, since PowerShell opens an extensionless file in its editor', { skip: process.platform !== 'win32' }, () => {
  const t = setup({ withHermes: false })
  install('codex', t.opts())
  assert.ok(isLink(join(t.home, '.agents/skills/ardhan'), join(root, 'skills/ardhan')))
  const shim = join(t.home, '.local/bin/ardhan.cmd')
  const r = spawnSync('cmd.exe', ['/d', '/c', shim, 'help'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /ardhan install hermes\|claude-code\|codex\|all/)
  assert.match(install('codex', t.opts()).lines.join('\n'), /already written .*ardhan\.cmd/)
  install('all', t.opts({ uninstall: true }))
  assert.equal(existsSync(shim), false)
  assert.equal(lstatSync(join(t.home, '.agents/skills/ardhan'), { throwIfNoEntry: false }), undefined)
})

test('Windows: ardhan runs in a bash with path conversion off; the link of an older install is replaced and the CLI behind it is not touched', { skip: !win }, (ctx) => {
  const t = setup({ withHermes: false })
  const target = join(root, 'bin/ardhan.mjs')
  const cli = join(t.home, '.local/bin/ardhan')
  const before = readFileSync(target, 'utf8')
  mkdirSync(dirname(cli), { recursive: true })
  try { symlinkSync(target, cli, 'file') } catch (e) { if (e.code !== 'EPERM') throw e; ctx.diagnostic('no file link without Developer Mode: only a fresh install is tested') }
  const linked = Boolean(lstatSync(cli, { throwIfNoEntry: false }))
  install('codex', t.opts({ dry: true }))
  assert.equal(Boolean(lstatSync(cli, { throwIfNoEntry: false })?.isSymbolicLink()), linked, 'a dry run leaves the old link')
  install('codex', t.opts())
  assert.ok(!lstatSync(cli).isSymbolicLink() && isCli(cli))
  assert.equal(readFileSync(target, 'utf8'), before)
  assert.match(install('codex', t.opts()).lines.join('\n'), /already written .*bin[\\/]ardhan\n/)
  const bash = join(process.env.ProgramFiles ?? 'C:/Program Files', 'Git/bin/bash.exe')
  if (existsSync(bash)) {
    const r = spawnSync(bash, ['-c', 'PATH="$(cygpath "$1"):$PATH" ardhan help', 'sh', dirname(cli)], { encoding: 'utf8', env: { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' } })
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /ardhan install hermes/)
  } else ctx.diagnostic('no Git Bash here: the script was not run')
  install('all', t.opts({ uninstall: true }))
  assert.equal(existsSync(cli), false)
  assert.equal(readFileSync(target, 'utf8'), before)
})

test('a settings file that is not valid JSON is never overwritten; an unknown host is refused', () => {
  const t = setup()
  mkdirSync(join(t.home, '.codex'), { recursive: true })
  writeFileSync(join(t.home, '.codex/hooks.json'), '{ not json')
  assert.throws(() => install('codex', t.opts()), /not valid JSON.*nothing was changed/)
  assert.equal(readFileSync(join(t.home, '.codex/hooks.json'), 'utf8'), '{ not json')
  assert.throws(() => install('vim', t.opts()), /install needs one of/)
})

test('command line: install --home DIR, and the ~/.local/bin/ardhan link it makes runs the CLI', () => {
  const t = setup()
  const env = { ...process.env, HOME: t.home, PATH: [dirname(process.execPath), join(t.home, '.local/bin'), t.env.PATH].join(delimiter) }
  const r = spawnSync(process.execPath, [join(root, 'bin/ardhan.mjs'), 'install', 'codex', '--home', t.home, '--dry-run'], { encoding: 'utf8', env })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /\[dry-run\] added UserPromptSubmit/)
  assert.equal(existsSync(join(t.home, '.codex')), false)
  assert.equal(spawnSync(process.execPath, [join(root, 'bin/ardhan.mjs'), 'install', 'codex', '--home', t.home], { encoding: 'utf8', env }).status, 0)
  // Windows runs the CLI through ardhan.cmd beside the link (an .mjs link is not executable there)
  const cli = join(t.home, '.local/bin/ardhan')
  const viaLink = win ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', `${cli}.cmd`, 'help'], { encoding: 'utf8', env }) : spawnSync(cli, ['help'], { encoding: 'utf8', env })
  assert.equal(viaLink.status, 0, viaLink.stderr || String(viaLink.error))
  assert.match(viaLink.stdout, /ardhan install hermes\|claude-code\|codex\|all/)
  assert.equal(existsSync(join(t.home, '.ardhan')), false, 'install and help never create ~/.ardhan')
})
