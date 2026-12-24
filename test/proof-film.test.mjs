// proof-film.cjs: one case filmed for a person (pointer, real mouse, pauses), saved as the asked .webm; no Playwright needed here.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { filmCase, pointer } from '../src/proof-film.cjs'

/** A fake Playwright browser: logs every call, writes the video file when the context closes. */
function fakeBrowser({ box = { x: 10, y: 400, width: 40, height: 20 } } = {}) {
  const log = []
  let opts
  const page = {
    mouse: { move: async (x, y) => log.push(['move', Math.round(x), Math.round(y)]), down: async () => log.push(['down']), up: async () => log.push(['up']), wheel: async (dx, dy) => log.push(['wheel', dx, dy]) },
    goto: async (url) => log.push(['goto', url]),
    waitForTimeout: async (ms) => log.push(['wait', ms]),
    video: () => ({ path: async () => join(opts.recordVideo.dir, 'raw.webm') }),
  }
  const browser = {
    newContext: async (o) => {
      opts = o
      return { addInitScript: async (fn) => log.push(['init', fn]), newPage: async () => page, close: async () => { log.push(['close']); writeFileSync(join(o.recordVideo.dir, 'raw.webm'), 'video') } }
    },
  }
  const locator = { waitFor: async () => {}, boundingBox: async () => box }
  return { browser, log, locator, opts: () => opts }
}

test('filmCase: pointer script, scroll to the target, move, rest, real click, hold; the video lands at `file` and the temp folder goes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'film-'))
  const { browser, log, locator, opts } = fakeBrowser()
  const file = join(dir, 'AC1-1-menu.webm')
  const r = await filmCase(browser, { file, url: 'http://127.0.0.1:1/x', viewport: { width: 390, height: 844 }, context: { storageState: 's.json' } }, async (f) => { await f.tap(locator) })
  assert.equal(r.file, file)
  assert.equal(readFileSync(file, 'utf8'), 'video')
  assert.deepEqual(readdirSync(dir), ['AC1-1-menu.webm'], 'the temp recording folder is removed')
  assert.equal(opts().storageState, 's.json')
  assert.deepEqual(opts().recordVideo.size, { width: 390, height: 844 })
  assert.equal(log[0][0], 'init')
  assert.equal(log[0][1], pointer)
  const i = log.findIndex((e) => e[0] === 'down')
  assert.deepEqual(log[i - 2], ['move', 30, 410], 'the pointer goes to the middle of the target')
  assert.deepEqual(log[i - 1], ['wait', 1000], 'it rests before the click')
  assert.deepEqual(log[i + 2], ['up'])
  assert.deepEqual(log[i + 3], ['wait', 2000], 'the result is held on screen')
  assert.ok(!log.some((e) => e[0] === 'wheel'), 'a target already in view is not scrolled to')
  assert.equal(log.at(-1)[0], 'close')
})

test('filmCase: a target below the screen is reached by wheel notches; a failed film closes the context and leaves no file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'film-'))
  let y = 2000
  const { browser, log } = fakeBrowser()
  const low = { waitFor: async () => {}, boundingBox: async () => ({ x: 10, y, width: 40, height: 20 }) }
  const orig = browser.newContext
  browser.newContext = async (o) => { const c = await orig(o); const p = await c.newPage(); const w = p.mouse.wheel; p.mouse.wheel = async (dx, dy) => { y -= dy; return w(dx, dy) }; return c }
  await filmCase(browser, { file: join(dir, 'a.webm'), viewport: { width: 390, height: 844 } }, async (f) => { await f.reach(low) })
  const notches = log.filter((e) => e[0] === 'wheel')
  assert.ok(notches.length >= 10 && notches.every((e) => e[2] <= 120), `small notches, got ${notches.length}`)
  await assert.rejects(filmCase(browser, { file: join(dir, 'b.webm'), viewport: { width: 390, height: 844 } }, async () => { throw new Error('boom') }), /boom/)
  assert.ok(!existsSync(join(dir, 'b.webm')))
  assert.deepEqual(readdirSync(dir), ['a.webm'])
  await assert.rejects(filmCase(browser, { file: join(dir, 'c.mp4'), viewport: { width: 1, height: 1 } }, async () => {}), /must end in \.webm/)
})
