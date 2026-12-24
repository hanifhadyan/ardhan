// A fake `learn` first on PATH, for tests that reach a READY through the real host wiring (makeHost, src/index.js): they
// must never start the machine's installed learn-your-project. It logs each call's argv, one per line, and prints
// nothing (no block), or with `block` a block that names its call number.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function stubLearn({ block = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ardhan-learnbin-'))
  const log = join(dir, 'learn.log')
  const calls = JSON.stringify(log)
  // String.raw: the \n below are for the stub's own source
  const show = String.raw`console.log('New in app (call ' + fs.readFileSync(${calls}, 'utf8').trim().split('\n').length + '):\n• step')`
  writeFileSync(join(dir, 'learn'), String.raw`#!/usr/bin/env node
const fs = require('node:fs')
fs.appendFileSync(${calls}, process.argv.slice(2).join(' ') + '\n')
${block ? show : ''}
`)
  chmodSync(join(dir, 'learn'), 0o755)
  process.env.PATH = `${dir}:${process.env.PATH}`
  return { dir, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) }
}
