// Film one real-test case so a person can follow it: a visible pointer, mouse moves a person can see, a pause before each
// action and after its result. The tester (or the main chat) loads this file from its own script and passes its Playwright
// browser in, so this file needs no Playwright of its own:
//
//   const { filmCase } = require('<agent-ardhan>/src/proof-film.cjs')
//   await filmCase(browser, { file: '<evidence>/AC1-1-menu.webm', url, viewport: { width: 390, height: 844 } }, async (f) => {
//     await f.tap(f.page.getByLabel('Open navigation'))
//     await f.tap(f.page.getByRole('button', { name: 'Specifications', exact: true }))
//   })
//
// One call is one video of what proves a case (cases it proves too name the same file), at most CLIP_SECONDS: proof-report cuts
// a longer one. Bulk checks (every entry, every
// viewport) belong in a context without a recording, before or after.
'use strict'
const { mkdtempSync, renameSync, rmSync } = require('node:fs')
const { dirname, join } = require('node:path')

const CLIP_SECONDS = 60 // the longest clip a person still watches; proof-report.js cuts a longer one
const BEFORE_MS = 1000 // the pointer rests on the target before the action
const AFTER_MS = 2000 // the result stays on screen after the action

/** Runs in the page: a dot that follows the mouse and grows while pressed (headless video shows no pointer). */
function pointer() {
  const add = () => {
    if (!document.body || document.getElementById('__ardhan_pointer')) return
    const d = document.createElement('div')
    d.id = '__ardhan_pointer'
    d.setAttribute('aria-hidden', 'true')
    d.style.cssText = 'position:fixed;z-index:2147483647;left:50%;top:70%;width:22px;height:22px;margin:-11px 0 0 -11px;border-radius:50%;background:rgba(229,0,40,.45);border:2px solid #e50028;pointer-events:none;transition:transform .15s'
    document.body.appendChild(d)
    addEventListener('mousemove', (e) => { d.style.left = `${e.clientX}px`; d.style.top = `${e.clientY}px` }, true)
    addEventListener('mousedown', () => { d.style.transform = 'scale(1.8)' }, true)
    addEventListener('mouseup', () => { d.style.transform = '' }, true)
  }
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', add)
  else add()
}

/**
 * Records `film(f)` in a new context at `viewport` and saves the video as `file` (a .webm). `url`: opened first, when given.
 * `context`: more newContext options (a `storageState` for a signed-in user). `f`: { page, tap, reach, scroll, pause }.
 * → { file, seconds } (seconds: as filmed; over CLIP_SECONDS, a warning is printed and the report cuts it).
 */
async function filmCase(browser, { file, url, viewport, context = {} }, film) {
  if (!/\.webm$/i.test(String(file))) throw new Error(`filmCase: file must end in .webm, got ${file}`)
  const tmp = mkdtempSync(join(dirname(file), '.film-'))
  const ctx = await browser.newContext({ ...context, viewport, recordVideo: { dir: tmp, size: viewport } })
  const started = Date.now()
  try {
    await ctx.addInitScript(pointer)
    const page = await ctx.newPage()
    const pause = (ms = AFTER_MS) => page.waitForTimeout(ms)
    const mid = { x: Math.round(viewport.width / 2), y: Math.round(viewport.height * 0.7) }
    /** Wheel-scrolls, as a person would, until `locator` sits in the middle band of the screen. */
    const reach = async (locator) => {
      await locator.waitFor({ state: 'attached' })
      await page.mouse.move(mid.x, mid.y, { steps: 12 })
      for (let i = 0; i < 100; i++) {
        const r = await locator.boundingBox()
        if (r && r.y >= viewport.height * 0.15 && r.y + r.height <= viewport.height * 0.85) return
        const dy = r ? r.y - viewport.height / 2 : 120
        await page.mouse.wheel(0, Math.max(-120, Math.min(120, dy)))
        await page.waitForTimeout(100)
      }
    }
    /** Scrolls into view, moves the pointer there, rests, clicks for real, then holds the result on screen. */
    const tap = async (locator, { after = AFTER_MS } = {}) => {
      await reach(locator)
      const r = await locator.boundingBox()
      if (!r) throw new Error('filmCase: the target has no box (hidden or gone)')
      await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2, { steps: 25 })
      await page.waitForTimeout(BEFORE_MS)
      await page.mouse.down()
      await page.waitForTimeout(150)
      await page.mouse.up()
      await pause(after)
    }
    /** A wheel scroll of `dy` pixels in small notches (negative: up), `dx` for sideways. */
    const scroll = async (dy, dx = 0) => {
      await page.mouse.move(mid.x, mid.y, { steps: 12 })
      const n = Math.max(1, Math.ceil(Math.max(Math.abs(dy), Math.abs(dx)) / 120))
      for (let i = 0; i < n; i++) { await page.mouse.wheel(dx / n, dy / n); await page.waitForTimeout(110) }
      await pause(BEFORE_MS)
    }
    if (url) { await page.goto(url, { waitUntil: 'networkidle' }); await pause(1500) }
    await film({ page, tap, reach, scroll, pause })
    await pause(1000)
    const video = page.video()
    await ctx.close() // the video file is complete only now
    renameSync(await video.path(), file)
  } catch (e) {
    await ctx.close().catch(() => {})
    throw e
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  const seconds = Math.round((Date.now() - started) / 100) / 10
  if (seconds > CLIP_SECONDS) console.warn(`filmCase: ${file} ran ${seconds} s; the report cuts it at ${CLIP_SECONDS} s: film less in one clip`)
  return { file, seconds }
}

module.exports = { filmCase, pointer, CLIP_SECONDS }
