#!/usr/bin/env node
// Install Ardhan on this machine:
//   1. add this checkout to a dsh profile (`dsh plugin --profile web add link:<this dir>`)
//   2. link the global skill into ~/.agents/skills/ardhan
//   3. (optional, --sync-models) allow Ardhan's role models for subagents in the profile patch
//   4. (optional, --rtk) install RTK when it is missing (winget on Windows, brew on macOS)
// Every file it edits is backed up first (<file>.bak-ardhan-<stamp>). Run with --dry-run to see the plan.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, symlinkSync, lstatSync, cpSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const args = new Set(process.argv.slice(2))
const dry = args.has('--dry-run')
const profile = [...args].find((a) => a.startsWith('--profile='))?.split('=')[1] || 'web'
const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
const agentsHome = process.env.DSH_AGENTS_HOME || join(homedir(), '.agents')
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)

const step = (msg) => console.log(`${dry ? '[dry-run] ' : ''}• ${msg}`)
const backup = (file) => { if (existsSync(file) && !dry) copyFileSync(file, `${file}.bak-ardhan-${stamp}`) }

// 1. plugin
const profileDir = join(dshHome, 'profiles', profile)
step(`add agent-ardhan (${HERE}) to dsh profile "${profile}"`)
if (!dry) {
  const pkg = join(profileDir, 'package.json')
  if (!existsSync(pkg)) {
    console.error(`  no dsh profile at ${profileDir}: start dsh once (dsh web) and rerun`)
    process.exit(1)
  }
  backup(pkg)
  const r = spawnSync(process.platform === 'win32' ? 'dsh.cmd' : 'dsh', ['plugin', '--profile', profile, 'add', `link:${HERE}`], { stdio: 'inherit', shell: process.platform === 'win32' })
  if (r.status !== 0) {
    console.error('  `dsh plugin add` failed. Add it from the GUI instead: Plugins → Add plugin → enter the path above.')
    process.exit(1)
  }
}

// 2. global skill
const skillSrc = join(HERE, 'skills', 'ardhan')
const skillDst = join(agentsHome, 'skills', 'ardhan')
step(`link skill ${skillDst} → ${skillSrc}`)
if (!dry) {
  mkdirSync(join(agentsHome, 'skills'), { recursive: true })
  let present = false
  try { lstatSync(skillDst); present = true } catch { /* absent */ }
  if (!present) {
    try { symlinkSync(skillSrc, skillDst, 'junction') } catch { cpSync(skillSrc, skillDst, { recursive: true }); console.log('  (copied: no link permission; rerun install after updating)') }
  } else {
    console.log('  already present, left as is')
  }
}

// 3. models for subagents
if (args.has('--sync-models')) {
  const patch = join(profileDir, 'cordis.patch.yml')
  const routes = (process.env.ARDHAN_MODELS || 'claude/claude-opus-5-5,claude/claude-sonnet-5-5,claude/claude-haiku-5-5,claude/claude-fable-5-2,codex/gpt-6.1-sol')
    .split(',').map((s) => s.trim().split('/'))
  step(`allow subagent models in ${patch}: ${routes.map((r) => r.join('/')).join(', ')}`)
  if (!dry) {
    backup(patch)
    let text = existsSync(patch) ? readFileSync(patch, 'utf8') : ''
    const block = `- id: subagent-model-selection-settings\n  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"\n  config:\n    enabled: true\n    allowedModels:\n${routes.map(([p, m]) => `      - { provider: ${p}, model: ${m} }`).join('\n')}\n`
    if (/- id: subagent-model-selection-settings[\s\S]*?(?=\n- id: |$)/.test(text)) {
      // merge: keep existing routes, add missing ones
      const existing = new Set([...text.matchAll(/provider:\s*([\w-]+),\s*model:\s*([\w.-]+)/g)].map((m) => `${m[1]}/${m[2]}`))
      const add = routes.filter(([p, m]) => !existing.has(`${p}/${m}`))
      text = text.replace(/(allowedModels:\n)/, `$1${add.map(([p, m]) => `      - { provider: ${p}, model: ${m} }\n`).join('')}`)
    } else {
      text = `${text.trimEnd()}\n${block}`
    }
    writeFileSync(patch, text)
  }
}

// 4. RTK (optional token saver). Ardhan works without it; --rtk installs it with the platform's package manager.
{
  const ver = spawnSync('rtk', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' })
  const have = ver.status === 0 && /^rtk \d/.test(ver.stdout.trim()) ? ver.stdout.trim() : null
  if (have) step(`RTK found: ${have} (Ardhan uses it automatically)`)
  else if (args.has('--rtk')) {
    const cmd = process.platform === 'win32' ? ['winget', ['install', '--id', 'rtk-ai.rtk', '--exact', '--silent', '--accept-source-agreements', '--accept-package-agreements']]
      : process.platform === 'darwin' ? ['brew', ['install', 'rtk']]
      : null
    if (!cmd) step('RTK: install it from https://github.com/rtk-ai/rtk/releases (no package manager step for this OS)')
    else {
      step(`installing RTK: ${cmd[0]} ${cmd[1].join(' ')}`)
      if (!dry) {
        const r = spawnSync(cmd[0], cmd[1], { stdio: 'inherit', shell: process.platform === 'win32' })
        if (r.status !== 0) console.log('  RTK install failed; Ardhan still works without it')
        else console.log('  done. Open a new terminal (PATH), then optionally `rtk init -g` for the Claude Code hook')
      }
    }
  } else step('RTK not found: optional. `node install.mjs --rtk` installs it (saves tokens on check output)')
}

console.log(`\nDone. Restart dsh (or reload the web page) and type /ardhan in any session.${dry ? ' (dry run: nothing was written)' : ''}`)
console.log('Signing in stays yours: Settings → Subscriptions (Claude, ChatGPT) on each device.')
