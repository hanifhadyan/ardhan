// `ardhan ui` page: ui/index.html is one file; its script runs here against a fake DOM in node:vm with a fake fetch, timer and
// clipboard. The server and the /proof/ route are tested in ui-server.test.mjs. The artwork never loads here: the page works without it.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { renderMrSection } from '../src/proof-report.js'

const PAGE = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8')
const NOW = 1_800_000_000_000

test('page is one file: no external request, no markup from data, two reads and one way to write, motion off on request', () => {
  assert.doesNotMatch(PAGE, /\b(src|href)\s*=\s*["']?(https?:)?\/\//i)
  assert.doesNotMatch(PAGE, /@import|\burl\(/i)
  assert.doesNotMatch(PAGE, /innerHTML|insertAdjacentHTML|document\.write|eval\(/)
  assert.doesNotMatch(PAGE, /<(link|img|iframe|script\s+src)\b/i)
  assert.equal([...PAGE.matchAll(/method:/g)].length, 1) // `post`
  assert.deepEqual([...PAGE.matchAll(/(?:post|send)\('([^']+)'/g)].map((m) => m[1]).sort(), ['/api/decide', '/api/roles', '/api/stop'])
  assert.deepEqual([...PAGE.matchAll(/fetch\(([^)]*)\)/g)].map((m) => m[1].split(',')[0]), ['path']) // `call`, the one way to the board
  assert.deepEqual([...PAGE.matchAll(/call\('([^']+)'/g)].map((m) => m[1]), ['/api/settings', '/api/board'])
  assert.match(PAGE, /target: '_blank', rel: 'noopener noreferrer'/)
  assert.match(PAGE, /@media \(prefers-reduced-motion: reduce\)[^}]*animation: none !important; transition: none !important/)
  assert.match(PAGE, /paused: reduced\.matches/)
  assert.match(PAGE, /<html lang="en">/)
})

/** A fake DOM just big enough for the page script. */
function runPage({ localStorage, fetchImpl, clipboard, art, orca, execCommand, date = Date, timeZone } = {}) {
  class Node {
    constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this._text = ''; this.listeners = {}; this.parent = null; this.dataset = {}; this.style = {}; this.value = ''; this.open = false; this.scrollTop = 0; this.clientWidth = this.clientHeight = this.offsetWidth = this.offsetHeight = this.scrollHeight = 0 }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v) }
    getAttribute(k) { return this.attrs[k] }
    set className(v) { this.attrs.class = v }
    get classList() { return { toggle: (c, on) => { this.attrs.class = [...(this.attrs.class ?? '').split(' ').filter((x) => x && x !== c), ...(on ? [c] : [])].join(' ') } } }
    get options() { return ['live', 'morning', 'afternoon', 'sunset', 'rain', 'midnight'].map((value) => ({ value })) }
    append(...k) { for (const c of k) { const n = typeof c === 'object' ? c : Object.assign(new Node('#text'), { _text: String(c) }); n.parent = this; this.children.push(n) } }
    replaceChildren(...k) { for (const c of this.children) c.parent = null; this.children = []; this.append(...k) }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) }
    fire(type, ev = {}) { return Promise.all((this.listeners[type] ?? []).map((fn) => fn({ target: this, preventDefault() {}, ...ev }))) }
    get isConnected() { let n = this; while (n.parent) n = n.parent; return n === root }
    contains(x) { for (let n = x; n; n = n.parent) if (n === this) return true; return false }
    focus() { doc.activeElement = this }
    showModal() { this.open = true }
    close() { this.open = false }
    getContext() { return art ? art.context : {} }
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 } }
    querySelectorAll(sel) { return find(this, (n) => n !== this && cls(n, sel.slice(1))) }
    closest(sel) { for (let n = this; n; n = n.parent) if (cls(n, sel.slice(1))) return n; return null }
    remove() { if (this.parent) { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null } }
    replaceWith(n) { if (this.parent) { n.parent = this.parent; this.parent.children[this.parent.children.indexOf(this)] = n; this.parent = null } }
    after(n) { n.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, n) }
    select() { doc.selected = this.value }
    set textContent(v) { this.children = []; this._text = v }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join('') }
    get outerHTML() { return `<${this.tag} ${JSON.stringify(this.attrs)}>${this._text}${this.children.map((c) => c.outerHTML).join('')}</>` }
  }
  const find = (n, pred, acc = []) => { if (pred(n)) acc.push(n); n.children.forEach((c) => find(c, pred, acc)); return acc }
  const cls = (n, c) => (n.attrs.class ?? '').split(' ').includes(c)
  const root = new Node('body')
  const main = new Node('main')
  root.append(main)
  for (const [, tag, id] of PAGE.split('<script>')[0].matchAll(/<(\w+)[^>]*? id="([\w-]+)"/g)) { const n = new Node(tag); n.setAttribute('id', id); main.append(n) }
  const doc = {
    getElementById: (id) => find(root, (n) => n.attrs.id === id)[0] ?? null, createElement: (t) => new Node(t), querySelector: () => main, querySelectorAll: (s) => root.querySelectorAll(s), activeElement: null, hidden: false,
    listeners: {}, addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) }, execCommand,
  }
  const timers = [], intervals = []
  vm.runInNewContext(PAGE.match(/<script>([\s\S]*)<\/script>/)[1], {
    ...(localStorage && { localStorage }), ...(orca && { orca }), document: doc, fetch: fetchImpl, setTimeout: (fn, ms) => timers.push({ fn, ms }), setInterval: (fn) => intervals.push(fn), requestAnimationFrame: (fn) => { if (art) art.frame = fn }, devicePixelRatio: 1, Date: date, console,
    ...(timeZone && { Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone }) }) } }),
    navigator: { clipboard }, TypeError, matchMedia: () => ({ matches: !art, addEventListener() {} }), ResizeObserver: class { observe() {} }, Image: class { decode() { return art ? Promise.resolve() : Promise.reject(new Error('no art')) } },
  })
  const $ = doc.getElementById
  const child = (box, key) => $(box).children.find((n) => n.dataset.key === key)
  const button = (label, box = root) => find(box, (n) => n.tag === 'button' && n.textContent === label)[0]
  return { doc, timers, intervals, find, cls, $, child, button, get panel() { return $('panel') }, run: (id) => child('runs', id).fire('click'), tab: (label) => { button(label, $('tabs')).fire('click'); return $('body').textContent },
    selected: () => $('tabs').children.find((b) => b.attrs['aria-pressed'] === 'true').textContent, keys: (box) => $(box).children.map((n) => n.dataset.key) }
}
const tick = () => new Promise((r) => setImmediate(r))
const ok = (b) => async () => ({ ok: true, json: async () => b })

const mk = (id, over = {}) => ({
  id, title: `Title of ${id.slice(2)}`, name: id, project: 'Shop', repo: 'shop', stage: 'implement', column: 'build', ref: null, followUp: false, repairs: 0, live: 'T1 Implement · Sonnet 5.5 · 1m30s',
  you: 'You: wait', startedAt: NOW - 600e3, updatedAt: NOW, timeline: [], proof: null, files: [], tasks: [], ...over,
})
const ANSWER = { kind: 'answer', ask: 'Answer 2 questions', questions: ['Which db?\nSQLite or PG', 'Keep the API?'], message: 'Ardhan, my answers for PROJ-109 (A-answer):\n1. \n2. ', does: 'Your words go to the planner as decisions.' }
const YES = { kind: 'yes', ask: 'Mark !67 ready?', questions: [], message: 'Ardhan, yes ship PROJ-112 (A-ship, MR !67).', does: 'Writes the full description. Never merges.' }
const BODY = [
  '## Summary', 'Fixes **login** &amp; the `cache` &lt;b&gt;', '',
  '| Check | Result |', '| --- | --- |', '| unit | 12 &gt; 10 |', '| e2e | pass |', '',
  '- one', '- two with [a link](https://example.test/x)', '1. first', '',
  '```', 'const a = "<script>x</script>"', '```', '',
  '<details>', '<summary>Proof &amp; notes</summary>', '', 'Inside **bold**', '', '<details><summary>Nested</summary>deep</details>', '', '</details>', '',
  '<details open><summary>Opened</summary>text</details>', '',
  '![shot](/uploads/aa/shot.png)', '![gone](/uploads/bb/gone.png)', '![out](https://evil.example/p.png)', '![up](/proof/A-ship/../../api/board)',
  '[bad](javascript:alert) <script>alert(1)</script>',
].join('\n')
const SHIP = {
  preview: { title: 'PROJ-112: fix login', body: BODY, commits: 'abc123 fix login', stat: ' a.js | 2 +-', reviewer: 'sam', noReviewer: false, mr: 'https://git.example.test/m/a/-/merge_requests/67',
    proofCounts: { pass: 6, fail: 0, 'not-run': 0 }, proofPage: '/proof/A-ship/index.html', prepared: true, localPathWarning: 'Local path in the proof', noReviewerWarning: null },
  images: { '/uploads/aa/shot.png': '/proof/A-ship/shot.png' },
}
const DRAFT = { markdown: '# Review of !64\n\n- finding one', verdict: 'approve', counts: { B: 0, H: 1, M: 2 }, prepared: true }
const RUNS = [
  mk('A-plan', { name: 'Work 3', stage: 'plan', column: 'plan', live: 'Planning' }),
  mk('A-build', { name: 'PROJ-77', ref: '!12', followUp: true, repairs: 2, tasks: [{ id: 'T1', state: 'merged', title: 'Board' }, { id: 'T2', state: 'running', title: 'Page' }],
    files: [{ path: 'src/a.js', lines: 12, check: 'the `loop` end' }],
    timeline: [{ title: 'Plan', state: 'pass', startedAt: NOW - 900e3, endedAt: NOW - 840e3, said: 'You approved it.', events: [] },
      { title: 'Round 1: check the work', round: 1, state: 'fail', startedAt: NOW - 600e3, endedAt: NOW - 300e3, said: '1 problem found.', small: [{ title: 'Long name', file: 'src/a.js' }], events: [
        { label: 'Code review', role: 'reviewer', state: 'fail', startedAt: NOW - 600e3, endedAt: NOW - 300e3, said: 'Found 1 problem to fix.', summary: 'One blocker.', tries: ['An earlier try failed: stalled'], problems: [{ title: 'Loses `a` row', file: 'src/a.js:12', why: 'Two come back.' }] }] },
      { title: 'Round 2: repair and check again', round: 2, state: 'running', startedAt: NOW - 200e3, endedAt: null, said: 'Running now.', small: [], events: [{ label: 'Checks', role: null, state: 'running', startedAt: NOW - 60e3, endedAt: null, said: 'Unit still running', tries: [], problems: [] }] }],
    proof: { head: 'abc1234', final: false, page: '/proof/A-build/index.html', checks: [{ name: 'unit', state: 'pass', ms: 1200 }], cases: [
      { criterion: 'AC1', surface: 'Web UI', input: 'open it', expected: 'a row', actual: 'a row', status: 'pass', media: [{ url: '/proof/A-build/a.png', caption: 'List', video: false }, { url: '/proof/A-build/v.webm', caption: 'Film', video: true }, { url: 'https://evil.example/x.png', caption: '', video: false }] },
      { criterion: 'AC9', surface: 'CLI', status: 'not-run', reason: 'no device', media: [] }] } }),
  mk('A-answer', { name: 'PROJ-109', project: 'Booking App', stage: 'approve', column: 'answer', at: NOW - 5e3, wait: ANSWER }),
  mk('A-ship', { name: 'PROJ-112', project: 'Booking App', stage: 'ready', column: 'approve', ref: '!67', at: NOW - 9e3, wait: YES, ...SHIP }),
  mk('A-review-64', { name: 'Work 5', project: 'Booking App', stage: 'ready', column: 'approve', kind: 'review', ref: '!64', at: NOW - 3e3, draft: DRAFT,
    wait: { kind: 'yes', ask: 'Post the review of !64?', questions: [], message: 'Ardhan, yes post the review of !64 (A-review-64).', does: 'Posts threads.' } }),
  mk('A-done', { name: 'PROJ-100', stage: 'done', column: 'done', live: '✅ DONE' }),
]
const BOARD = { at: NOW, needsYou: [], running: [], recent: [], runs: RUNS }



async function open(over = {}) {
  const pg = runPage({ fetchImpl: ok(BOARD), ...over })
  await tick()
  return pg
}

test('runs: every open run is listed, finished ones only in a search; the project filter narrows runs and asks', async () => {
  const pg = await open()
  assert.deepEqual(pg.keys('runs'), ['A-plan', 'A-build', 'A-answer', 'A-ship', 'A-review-64'])
  const type = (v) => { pg.$('search').value = v; pg.$('search').fire('input') }
  type('proj-100'); assert.deepEqual(pg.keys('runs'), ['A-done'])
  type('BOOKING !67'); assert.deepEqual(pg.keys('runs'), ['A-ship']) // every word has to match
  type('nothing here'); assert.deepEqual(pg.keys('runs'), [])
  type('')
  assert.deepEqual(pg.keys('project'), ['', 'Booking App', 'Shop'])
  pg.$('project').value = 'Shop'; pg.$('project').fire('change')
  assert.deepEqual([pg.keys('runs'), pg.keys('cards')], [['A-plan', 'A-build'], []])
  const pressed = []
  pg.doc.listeners.keydown[0]({ key: '/', target: { tagName: 'INPUT' }, preventDefault: () => pressed.push('typing') })
  pg.doc.listeners.keydown[0]({ key: '/', target: { tagName: 'BODY' }, preventDefault: () => pressed.push('page') })
  assert.deepEqual([pressed, pg.doc.activeElement === pg.$('search')], [['page'], true])
})

test('run view: the ask with its message on top; a run waiting to ship opens on Ship with what ship needs to be judged', async () => {
  const pg = await open()
  pg.run('A-ship')
  assert.match(pg.$('head').textContent, /Title of ship.*Booking App · PROJ-112 · !67.*A-ship/)
  assert.match(pg.$('ask').textContent, /Mark !67 ready\?.*Never merges/)
  assert.equal(pg.find(pg.$('ask'), (n) => n.tag === 'pre')[0].textContent, YES.message)
  assert.deepEqual(pg.$('tabs').children.map((b) => b.textContent), ['Tokens', 'To-do', 'Proof', 'Timeline', 'Files', 'Ship'])
  assert.equal(pg.selected(), 'Ship')
  for (const want of ['PROJ-112: fix login', 'Reviewer: sam', 'Real test: 6 pass · 0 fail · 0 not run', 'Local path in the proof', 'abc123 fix login', 'a.js | 2 +-']) assert.ok(pg.$('body').textContent.includes(want), want)
  const hrefs = pg.find(pg.panel, (n) => n.tag === 'a').map((a) => a.attrs.href)
  assert.ok(hrefs.includes('/proof/A-ship/index.html') && hrefs.includes('https://git.example.test/m/a/-/merge_requests/67'))
  assert.equal(pg.find(pg.doc.querySelector(), (n) => n.tag === 'button' && /^(approve|ship it|post|merge)\b/i.test(n.textContent)).length, 0)
  pg.button('← Live crew').fire('click')
  assert.ok(pg.$('plans') && !pg.$('tabs'))
})

test('run view: every tab tells its part; a draft opens on Review, an audit has nothing to review or ship', async () => {
  const audit = mk('A-audit', { kind: 'audit', stage: 'review', column: 'review' })
  const criteria = [{ id: 'AC1', text: 'adds', state: 'met', round: 1 }, { id: 'AC2', text: 'keeps', state: 'open', round: 1 }, { id: 'AC3', text: 'shows', state: 'todo' }]
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [...RUNS.map((r) => (r.id === 'A-build' ? { ...r, criteria } : r)), audit] }) })
  pg.run('A-review-64')
  assert.equal(pg.selected(), 'Review')
  assert.match(pg.$('body').textContent, /Verdict: approve · B 0 · H 1 · M 2.*Review of !64.*finding one/)
  pg.run('A-build')
  assert.equal(pg.selected(), 'Tokens')
  assert.deepEqual(pg.$('tabs').children.map((b) => b.textContent), ['Tokens', 'To-do', 'Proof', 'Timeline', 'Files'])
  assert.match(pg.$('head').textContent, /1 of 3 criteria met.*1 of 2 real tests passed.*2 rounds/)
  assert.match(pg.tab('Timeline'), /Plan.*You approved it\..*Round 1: check the work.*1 problem found\..*Code reviewPrism · 5m.*Found 1 problem to fix\..*An earlier try failed: stalled.*Loses a rowsrc\/a\.js:12Two come back\..*One blocker\..*1 small remark, not blocking.*Long name.*Round 2.*ChecksArdhan.*Unit still running/)
  const folds = () => pg.find(pg.$('body'), (n) => n.tag === 'details' && /^Round/.test(n.textContent.replace(/^\W+/, ''))).map((n) => 'open' in n.attrs)
  assert.deepEqual(folds(), [false, true]) // the newest part is open
  assert.match(pg.tab('Files'), /1 file changed.*src\/a\.jsthe loop end12 lines/)
  const todo = pg.tab('To-do')
  assert.match(todo, /AC1met in round 1adds.*Web UIpassed.*Expecteda row.*See 1 screenshot and 1 video.*AC2not met in round 1keeps.*AC3to doshows.*Other real tests.*CLInot run.*no device.*unitpassed · 1s/)
  assert.equal(pg.find(pg.$('body'), (n) => ['img', 'video'].includes(n.tag)).length, 0)
  pg.button('See 1 screenshot and 1 video', pg.$('body')).fire('click')
  assert.equal(pg.selected(), 'Proof')
  assert.match(pg.$('body').textContent, /1 screenshot and 1 video of commit abc1234\. The code may have changed since.*AC1 · Web UIpassedopen itListFilm$/)
  const sources = pg.find(pg.$('body'), (n) => ['img', 'video'].includes(n.tag)).map((n) => n.attrs.src)
  assert.deepEqual(sources.sort(), ['/proof/A-build/a.png', '/proof/A-build/v.webm#t=1']) // never another host
  assert.match(pg.tab('Tokens'), /No tokens recorded yet\./)
  pg.run('A-plan')
  assert.match(pg.$('none').textContent, /Planning/) // a run between two steps keeps its one line
  assert.match(pg.tab('Timeline'), /Nothing happened yet\./)
  assert.match(pg.tab('Proof'), /No screenshot or video yet/)
  pg.run('A-audit')
  assert.deepEqual(pg.$('tabs').children.map((b) => b.textContent), ['Tokens', 'Timeline'])
})

test('run view: a READY run with no preview still opens on Ship with the fallback; a waiting review with no draft opens on Review', async () => {
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [{ ...RUNS[3], preview: undefined, images: undefined }, { ...RUNS[4], draft: undefined }] }) })
  pg.run('A-ship')
  assert.equal(pg.selected(), 'Ship')
  assert.match(pg.$('body').textContent, /No preview prepared yet: ask Ardhan to show the preview first\./)
  pg.run('A-review-64')
  assert.equal(pg.selected(), 'Review')
})

test('finished runs: the shelf lists them and opens their details', async () => {
  const pg = await open()
  pg.$('shelf').fire('click')
  assert.match(pg.$('dialog').textContent, /Shop · PROJ-100/)
  pg.find(pg.$('dialog'), (n) => n.tag === 'button' && /PROJ-100/.test(n.textContent))[0].fire('click') // the whole row opens it
  assert.equal(pg.$('dialog').open, false)
  assert.match(pg.$('head').textContent, /PROJ-100/)
})

test('needs you: every question in full and the message; copy says when it could not', async () => {
  const written = []
  const pg = await open({ clipboard: { writeText: async (t) => { written.push(t) } } })
  assert.equal(pg.$('needs').textContent, 'Needs you · 3')
  pg.$('needs').fire('click')
  assert.match(pg.$('dialog').textContent, /1\. Which db\?\nSQLite or PG.*2\. Keep the API\?/s)
  const copy = pg.button('Copy message', pg.$('dialog'))
  await copy.fire('click')
  assert.deepEqual([written, copy.textContent], [[ANSWER.message], 'Copied'])
  const none = await open()
  none.run('A-ship')
  const b = none.button('Copy message', none.$('ask'))
  await b.fire('click')
  assert.equal(b.textContent, 'Select the text and copy it')
})

test('markdown: headings, lists, tables, code, details, entities and images come from DOM and text nodes', async () => {
  const pg = await open()
  pg.run('A-ship')
  const md = pg.find(pg.panel, (n) => pg.cls(n, 'md'))[0]
  const all = (tag, root = md) => pg.find(root, (n) => n.tag === tag)
  assert.equal(all('h4')[0].textContent, 'Summary') // `##` is h4: the panel's own headings are h2 and h3
  assert.equal(all('strong')[0].textContent, 'login')
  assert.match(md.textContent, /Fixes login & the cache <b>/) // entities decoded into text, never markup
  assert.deepEqual(all('b'), [])
  assert.deepEqual(all('th').map((n) => n.textContent), ['Check', 'Result'])
  assert.deepEqual(all('td').map((n) => n.textContent), ['unit', '12 > 10', 'e2e', 'pass'])
  assert.deepEqual(all('ul').map((u) => all('li', u).length), [2])
  assert.equal(all('ol')[0].textContent, 'first')
  assert.equal(all('pre')[0].textContent, 'const a = "<script>x</script>"')
  assert.deepEqual(all('script'), [])
  const by = (name) => all('details').find((d) => all('summary', d)[0].textContent === name)
  const [outer, opened] = [by('Proof & notes'), by('Opened')]
  assert.equal(all('summary', outer)[0].textContent, 'Proof & notes')
  assert.equal(outer.attrs.open, undefined)
  assert.equal(all('strong', outer)[0].textContent, 'bold')
  assert.equal(all('details', outer).length, 2) // the nested one is inside it
  assert.equal(all('summary', outer).at(-1).textContent, 'Nested')
  assert.equal(opened.attrs.open, '')
  assert.match(md.textContent, /Opened/)
})

test('markdown: only /proof/ images load; /uploads/ with no file is a link; href and src are http(s) or /proof/', async () => {
  const pg = await open()
  pg.run('A-ship')
  const imgs = pg.find(pg.panel, (n) => n.tag === 'img')
  assert.deepEqual(imgs.map((i) => [i.attrs.src, i.attrs.alt]), [['/proof/A-ship/shot.png', 'shot']])
  const links = pg.find(pg.panel, (n) => n.tag === 'a')
  const gone = links.find((a) => a.textContent === 'Image: gone')
  assert.equal(gone.attrs.href, 'https://git.example.test/m/a/uploads/bb/gone.png') // no local file: a link into the run's forge project, not an <img>
  assert.equal(imgs.length, 1)
  assert.equal(links.find((a) => a.textContent === 'Image: out').attrs.href, 'https://evil.example/p.png') // the page may not load it
  assert.equal(links.find((a) => a.textContent === 'Image: up').attrs.href, undefined) // `..` in a /proof/ path
  for (const a of links) if (a.attrs.href !== undefined) assert.match(a.attrs.href, /^(https?:\/\/|\/proof\/[^.])/)
  assert.deepEqual(links.filter((a) => /javascript/i.test(a.attrs.href ?? '')), [])
  assert.match(pg.panel.textContent, /bad <script>alert\(1\)<\/script>/) // an unsafe link keeps its text; raw html shows as text
})


test('markdown: the image markup Ardhan writes (opener, path and closer on lines of their own) is an <img> once mapped, a link when not', async () => {
  // the real producer output, its relative paths swapped for the upload paths the agent puts there
  const mr = renderMrSection({ flows: [{ name: 'Login', cases: [{ criterion: 'AC1', surface: 'web UI', input: 'i', expected: 'e', actual: 'a', status: 'pass', mr: true,
    media: [{ rel: 'head-587f3c7/ok.png', caption: 'ok' }, { rel: 'shots/my shot.png', caption: 'spaced' }, { rel: 'shots/lost.png', caption: 'lost' }] }] }] }, [], { id: 'A-ship', date: '2026-01-01', head: 'abc', mrUrl: 'https://git.example.test/m/a/-/merge_requests/67' })
    .replace('head-587f3c7/ok.png', '/uploads/aa/ok.png').replace('<shots/my shot.png>', '</uploads/bb/my shot.png>').replace('shots/lost.png', '/uploads/cc/lost.png')
  assert.match(mr, /!\[ok\]\(\n\/uploads\/aa\/ok\.png\n\)/)
  const images = { '/uploads/aa/ok.png': '/proof/A-ship/head-587f3c7/ok.png', '/uploads/bb/my shot.png': '/proof/A-ship/shots/my shot.png' }
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [{ ...RUNS[3], preview: { ...SHIP.preview, body: mr }, images }] }) })
  pg.run('A-ship')
  const imgs = pg.find(pg.panel, (n) => n.tag === 'img')
  assert.deepEqual(imgs.map((i) => [i.attrs.src, i.attrs.alt]), [['/proof/A-ship/head-587f3c7/ok.png', 'ok'], ['/proof/A-ship/shots/my shot.png', 'spaced']])
  assert.doesNotMatch(pg.panel.textContent, /!\[|\]\(/) // no raw markup left over
  const lost = pg.find(pg.panel, (n) => n.tag === 'a' && n.textContent === 'Image: lost')[0]
  assert.equal(lost.attrs.href, 'https://git.example.test/m/a/uploads/cc/lost.png') // a usable https link, no <img>
})

test('markdown: an /uploads/ link never gets an href from a path with `..`, a non-https MR, or no MR', async () => {
  const body = '![a](/uploads/x/../../api/board)\n![b](/uploads/x/%2e%2e/y.png)\n![c](/uploads/ok/y.png)'
  const show = async (run) => {
    const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [run] }) })
    pg.run('A-ship')
    return pg.find(pg.panel, (n) => n.tag === 'a' && n.textContent.startsWith('Image: ')).map((a) => a.attrs.href)
  }
  assert.deepEqual(await show({ ...RUNS[3], preview: { ...SHIP.preview, body } }), [undefined, undefined, 'https://git.example.test/m/a/uploads/ok/y.png'])
  assert.deepEqual(await show({ ...RUNS[3], preview: { ...SHIP.preview, mr: 'http://git.example.test/m/a/-/merge_requests/67', body } }), [undefined, undefined, undefined])
  assert.deepEqual(await show({ ...RUNS[3], preview: { ...SHIP.preview, mr: null, body } }), [undefined, undefined, undefined])
})


test('page: data is text, never markup', async () => {
  const bad = mk('A-x', { name: 'Fix <b>login</b>', live: '<img src=x>', title: '<script>x</script>', files: [{ path: '<i>a</i>', lines: 1 }] })
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [bad] }) })
  pg.run('A-x')
  pg.tab('Files')
  assert.match(pg.panel.textContent, /<script>x<\/script>.*Fix <b>login<\/b>.*<i>a<\/i>/)
  assert.deepEqual(pg.find(pg.panel, (n) => ['b', 'img', 'script', 'i'].includes(n.tag)), [])
})

test('sizes: a drag, the arrow keys and a double click resize the details and the office; the browser keeps it and a bad saved size is ignored', async () => {
  const saved = {}
  const localStorage = { getItem: () => saved.v ?? '{"sizes":{"side":95,"room":"x"}}', setItem: (k, v) => { saved.v = v } }
  const pg = await open({ localStorage })
  const main = pg.doc.querySelector('main'), grip = pg.$('side-grip')
  assert.equal(main.attrs.style, '')
  Object.assign(main, { clientWidth: 1000, clientHeight: 800, getBoundingClientRect: () => ({ left: 0, top: 50, right: 1000, bottom: 850, width: 1000, height: 800 }) })
  for (const g of [grip, pg.$('room-grip')]) { let held = false; Object.assign(g, { setPointerCapture: () => { held = true }, hasPointerCapture: () => held }) }
  grip.fire('pointermove', { clientX: 300 })
  assert.equal(main.attrs.style, '') // a hover is no drag
  grip.fire('pointerdown', { pointerId: 1 }); grip.fire('pointermove', { clientX: 400 }); grip.fire('lostpointercapture')
  pg.$('room-grip').fire('pointerdown', { pointerId: 1 }); pg.$('room-grip').fire('pointermove', { clientY: 5000 })
  assert.deepEqual([main.attrs.style, grip.attrs['aria-valuenow'], JSON.parse(saved.v).sizes], ['--side:60%;--room:90%', '60', { side: 60 }])
  pg.$('panel').offsetWidth = 600
  grip.fire('keydown', { key: 'ArrowRight' })
  assert.match(main.attrs.style, /--side:58%/)
  assert.match((await open({ localStorage })).doc.querySelector('main').attrs.style, /--side:58%;--room:90%/)
  grip.fire('dblclick')
  assert.equal(main.attrs.style, '--room:90%')
})

test('tokens: the size among finished runs, models and stages are drawn, and every bar has its number in words', async () => {
  const agent = { role: 'implementer', task: 'T1', model: 'Sonnet 5.5', color: 'sonnet', effort: 'high', new: 1500, cached: 9000, status: 'running' }
  const usage = { totals: { new: 1500, cached: 9000 }, rate: 300, band: { name: 'big', n: 12, fewer: 9, p25: 500, p75: 1000, p95: 2000 }, models: [{ name: 'Sonnet 5.5', color: 'sonnet', new: 1500, cached: 9000, pct: 100 }], stages: [{ name: 'Build', new: 1500, cached: 9000, band: { name: 'over', p25: 1000, p75: 3000, p95: 1 }, models: [{ name: 'Sonnet 5.5', color: 'sonnet', new: 1500 }], agents: [agent] }] }
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [mk('A-t', { usage }), mk('A-u', { usage: { ...usage, rate: null, band: null } })] }) })
  pg.run('A-t')
  assert.match(pg.tab('Tokens'), /1\.5k new tokens · big run · 300 per minute now.*more than 9 of your 12 finished runs.*Sonnet 5\.5100%.*Build1\.5kunusually bigBolt · T1implementer · Sonnet 5\.5 · high1\.5krunning9\.0k read again from cache/)
  assert.deepEqual(pg.find(pg.$('body'), (n) => /^m-|^usual$/.test(n.attrs.class ?? '')).map((n) => [n.attrs.class, n.attrs.style]), [['m-sonnet', 'width:100.00%'], ['usual', 'left:33.33%;width:66.67%'], ['m-sonnet', 'width:50.00%'], ['m-sonnet', 'width:50.00%']])
  assert.equal(pg.find(pg.$('body'), (n) => n.tag === 'u')[0].attrs.style, 'left:62.50%')
  pg.run('A-u')
  assert.match(pg.tab('Tokens'), /Fewer than 10 finished runs/)
})

test('plans: new tokens and limits per subscription; the bar is the longest window; an old reading says so; a malformed entry never breaks the page', async () => {
  const plans = [{ name: 'Claude Max', provider: 'claude', new: 2500, runs: 2, models: [{ name: 'Sonnet 5.5', pct: 75 }], windows: [{ name: 'seven_day', usedPercent: 85 }, { name: 'five_hour', usedPercent: 10 }], at: NOW - 3 * 3600e3 }, { name: 'ChatGPT Plus', provider: 'codex', new: 0, runs: 0, models: [] }, null]
  const pg = await open({ fetchImpl: ok({ ...BOARD, plans }) })
  assert.match(pg.child('plans', 'claude').textContent, /Claude Max2\.5k new in 24 h.*weekly 85% used · 5-hour 10% used · checked 3 h ago · Sonnet 5\.5 75%/)
  assert.deepEqual(pg.find(pg.child('plans', 'claude'), (n) => n.tag === 'i').map((n) => [n.attrs.class, n.attrs.style]), [['full', 'width:85%']])
  assert.match(pg.child('plans', 'codex').textContent, /limits unknown/)
  assert.deepEqual(pg.keys('runs').length, 5)
})

test('polling: every 3 s; a failed or malformed answer says so, keeps the last view and recovers; the same data redraws nothing', async () => {
  let answer = async () => { throw new Error('down') }
  const pg = runPage({ fetchImpl: (...a) => answer(...a) })
  const poll = async () => { pg.timers.at(-1).fn(); await tick() }
  await tick()
  assert.match(pg.$('status').textContent, /not reachable.*Start it with: ardhan ui/)
  assert.equal(pg.timers.at(-1).ms, 3000)
  answer = ok(BOARD); await poll()
  assert.equal(pg.$('status').textContent, '')
  pg.run('A-ship')
  const [body, pre] = [pg.$('body').children[0], pg.find(pg.$('ask'), (n) => n.tag === 'pre')[0]]
  await poll()
  assert.ok(pg.$('body').children[0] === body && pg.find(pg.$('ask'), (n) => n.tag === 'pre')[0] === pre)
  for (const bad of [async () => ({ ok: false, status: 500 }), ok({ at: NOW }), ok(null)]) {
    answer = bad; await poll()
    assert.match(pg.$('status').textContent, /not reachable.*last update/)
    assert.equal(pg.keys('runs').length, 5)
  }
  answer = ok({ ...BOARD, runs: RUNS.slice(0, 2) }); await poll() // the open run left the list
  assert.ok(pg.$('plans') && !pg.$('tabs'))
})

test('live crew: cards sit under a header per project that counts who works and what waits; the project filter keeps one group', async () => {
  const row = (role, label) => ({ role, label, model: 'Sonnet 5.5', verb: 'reading', log: [], startedAt: NOW })
  const runs = [mk('A-1', { now: [row('implementer', 'Implement')] }), mk('A-2', { project: 'Booking App', now: [row('tester', 'Real test')] }), mk('A-3', { now: [row('reviewer', 'Review')] }), RUNS[2], mk('A-4', { project: 'Idle' })]
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs }) })
  assert.deepEqual(pg.keys('cards'), ['project Booking App', 'A-2/Real test', 'A-answer', 'project Shop', 'A-1/Implement', 'A-3/Review'])
  assert.deepEqual(pg.find(pg.$('cards'), (n) => n.tag === 'h3').map((n) => n.textContent), ['Booking App1 working · 1 needs you', 'Shop2 working'])
  pg.$('project').value = 'Shop'; pg.$('project').fire('change')
  assert.deepEqual(pg.keys('cards'), ['project Shop', 'A-1/Implement', 'A-3/Review'])
  pg.$('project').value = ''; pg.$('project').fire('change')
  pg.child('cards', 'A-answer').fire('click')
  assert.match(pg.$('head').textContent, /PROJ-109/)
  assert.deepEqual(pg.keys('cards'), []) // the run's own view has no project header
})

const OPTIONS = [{ spec: 'claude/sonnet@latest', model: 'claude-sonnet-5-6' }, { spec: 'claude/opus@latest', model: 'claude-opus-5-6' }, { spec: 'claude/claude-opus-5-5@pin', model: 'claude-opus-5-5' }]
const SETTINGS = { revision: 'r1', source: 'x', tight: false, plans: [{ name: 'Claude Max', windows: [{ name: 'Current week', usedPercent: 5 }] }, { name: 'ChatGPT Plus', windows: [] }], crossCheck: { model: 'gpt-6.3-astra', reason: 'ok' }, projects: [],
  roles: [{ role: 'implementer', spec: 'claude/opus@latest', effort: 'high', options: OPTIONS, advice: { spec: 'claude/sonnet@latest', why: 'Runs often.' } }, { role: 'escalation', spec: 'claude/opus@latest', effort: 'medium', options: OPTIONS, advice: null }] }

/** The page with settings; `sent` collects what it posts and `reply` answers it. */
async function openSettings(reply) {
  const sent = []
  const pg = await open({ fetchImpl: async (url, o) => {
    if (url === '/api/roles') { sent.push(JSON.parse(o.body)); return reply() }
    return { ok: true, json: async () => (url === '/api/settings' ? SETTINGS : BOARD) }
  } })
  pg.$('settings').fire('click')
  await tick()
  return { pg, sent, dialog: pg.$('dialog') }
}

test('models: advice changes nothing by itself; only Save after the review sends the change, with the revision it was based on', async () => {
  const { pg, sent, dialog } = await openSettings(async () => ({ ok: true, json: async () => ({ backup: 'config-1.json' }) }))
  assert.match(dialog.textContent, /Claude Max: weekly 5% used.*ChatGPT Plus: usage unknown.*Advice: Runs often\./)
  assert.equal(pg.button('No changes yet', dialog).disabled, true)
  pg.button('Use Sonnet, always newest (claude-sonnet-5-6)', dialog).fire('click')
  pg.button('Review 1 change', dialog).fire('click')
  assert.match(dialog.textContent, /implementerOpus, always newest \(claude-opus-5-6\)Sonnet, always newest.*A run in progress keeps its models/)
  assert.deepEqual(sent, [])
  pg.button('Back', dialog).fire('click') // the choice is still there
  pg.button('Review 1 change', dialog).fire('click')
  await pg.button('Save', dialog).fire('click')
  await tick()
  assert.deepEqual(sent, [{ revision: 'r1', roles: { implementer: 'claude/sonnet@latest' } }])
  assert.match(dialog.textContent, /Saved\. The settings from before are in ~\/\.ardhan\/backup\/config-1\.json/)
})

test('models: choosing the current model again is no change; a refused or lost save says so', async () => {
  const replies = [async () => ({ ok: false, status: 400 }), async () => { throw new Error('down') }, async () => ({ ok: false, status: 409 })]
  const { pg, sent, dialog } = await openSettings(() => replies.shift()())
  const pick = pg.find(dialog, (n) => n.tag === 'select')[1]
  pick.fire('change', { target: { value: 'claude/sonnet@latest' } })
  pick.fire('change', { target: { value: 'claude/opus@latest' } })
  assert.ok(pg.button('No changes yet', dialog))
  pick.fire('change', { target: { value: 'claude/claude-opus-5-5@pin' } })
  pg.button('Review 1 change', dialog).fire('click')
  const save = pg.button('Save', dialog)
  await save.fire('click')
  assert.match(dialog.textContent, /Nothing was saved: Ardhan refused/)
  await save.fire('click')
  assert.match(dialog.textContent, /Open the settings again to see whether it was saved/)
  await save.fire('click')
  await tick()
  assert.match(dialog.textContent, /Nothing was saved: the settings changed in the meantime/)
  assert.deepEqual(sent.at(-1).roles, { escalation: 'claude/claude-opus-5-5@pin' })
})

const SPEC_RUN = mk('A-spec', { stage: 'approve', column: 'approve', spec: '# Login\n## Acceptance criteria\n- [ ] AC1: works', wait: { ...YES, ask: 'Approve the spec', decision: { action: 'approve', run: 'A-spec', sha: 'abcdef0123456789' } } })

test('pause and cancel: one question, then exactly that run and action is sent; "keep it" sends nothing; a refusal is shown', async () => {
  const sent = []
  const replies = [[false, { error: 'it is not working now' }], [true, { text: 'Paused A-run' }]]
  const working = mk('A-run', { stage: 'implement', column: 'build', can: ['pause', 'cancel'] })
  const pg = await open({ fetchImpl: async (url, o) => {
    if (!o?.method) return { ok: true, json: async () => ({ ...BOARD, runs: [working] }) }
    sent.push([url, JSON.parse(o.body)])
    const [okay, body] = replies.shift()
    return { ok: okay, json: async () => body }
  } })
  pg.$('runs').children[0].fire('click')
  const dialog = pg.$('dialog')
  pg.button('Cancel run', pg.$('panel')).fire('click')
  assert.match(dialog.textContent, /Cancel run\?.*Its worktree and branch are kept/)
  pg.button('Keep it as it is', dialog).fire('click')
  assert.deepEqual(sent, [])
  pg.button('Pause', pg.$('panel')).fire('click')
  await pg.button('Pause it', dialog).fire('click')
  assert.match(dialog.textContent, /it is not working now/)
  await pg.button('Pause it', dialog).fire('click')
  assert.deepEqual(sent, [['/api/stop', { run: 'A-run', action: 'pause' }], ['/api/stop', { run: 'A-run', action: 'pause' }]])
  assert.match(dialog.textContent, /Paused A-run/)
})

/** The page with its art on: `frames(n)` runs n animation frames, `crew()` tells what the tooltip says at each coworker's place in the last one. */
async function openArt(runs) {
  let clock = 0, at = [0, 0], drawn = []
  const context = new Proxy({}, { get: (_, k) => (k === 'translate' ? (x, y) => { at = [at[0] + x, at[1] + y] } : k === 'restore' ? () => { at = [0, 0] } : k === 'drawImage' ? (_i, sx, sy, w) => { if (w === 80) drawn[Math.floor(sy / 270)] = at } : () => {}), set: () => true })
  const art = { context }, board = { ...BOARD, runs }
  const pg = await open({ art, fetchImpl: async () => ({ ok: true, json: async () => board }) })
  Object.assign(pg.$('room'), { clientWidth: 1280, clientHeight: 972 }) // the art at its own size
  const floor = pg.$('floor')
  return { pg, crew: () => drawn, frames: (n) => { for (let i = 0; i < n; i++) { drawn = []; art.frame(clock += 50) } },
    says: (i) => { floor.fire('pointermove', { offsetX: drawn[i][0], offsetY: drawn[i][1] - 32 }); return pg.$('tip').textContent },
    work: async (next) => { board.runs = next; pg.timers.at(-1).fn(); await tick() } }
}

const WORKTREE = 'Making a separate copy of the project and installing its packages'

test('office: idle coworkers live away from every desk; work brings one back to its own and keeps it there; a pause puts everyone in place', async () => {
  const DESKS = [[496, 304], [396, 574], [478, 616], [536, 700], [618, 742], [880, 640], [924, 549], [308, 525], [535, 333]]
  const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1])
  const working = (role) => [mk('A-w', { now: [{ role, state: 'running', verb: 'edits', target: 'a.js', log: [], todos: [] }] })]
  const o = await openArt([])
  o.frames(1)
  const first = o.crew()
  assert.equal(first.length, 9)
  for (const p of first) for (const d of DESKS) assert.ok(p[1] === 652 || far(p, d) > 15, `${p} is at the desk ${d}`) // 652: the sofa, where Prism also works
  assert.equal(new Set(first.map(String)).size, 9) // nobody shares a spot
  assert.match(o.says(1), /idle, /)
  o.frames(1500)
  assert.ok(o.crew().some((p, i) => far(p, first[i]) > 50)) // they do not stay for ever
  await o.work(working('reviewer'))
  o.frames(1500)
  for (let n = 0; n < 40; n++) {
    o.frames(50)
    assert.ok(far(o.crew()[5], DESKS[5]) < 4) // Prism stays at work
    for (const i of [0, 1, 2, 3, 4, 6, 7, 8]) assert.ok(far(o.crew()[i], [890, 652]) > 4 , 'nobody sleeps beside working Prism')
  }
  await o.work([mk('A-w', { now: [{ label: 'Worktree + deps', phase: 'Setting up', does: WORKTREE, startedAt: NOW, model: null }] })])
  o.frames(1500)
  assert.ok(far(o.crew()[7], DESKS[7]) < 4) // a step of Ardhan's own is Echo's work, so a run that moves never shows an office where nobody works
  assert.equal(o.says(7), `Echo · A-w · Setting up · ${WORKTREE}`)
  assert.match(o.pg.child('cards', 'A-w/Worktree + deps').textContent, /^Setting up.*Echo · A-w · Ardhan itself/)
  o.pg.$('motion').fire('click') // pause
  await o.work(working('implementer'))
  o.frames(1)
  o.pg.$('light').fire('change')
  assert.ok(far(o.crew()[1], DESKS[1]) < 4) // at the desk at once, without a walk
  const still = o.crew().map(String)
  o.frames(100); o.pg.$('light').fire('change')
  assert.deepEqual(o.crew().map(String).filter((p, i) => p !== still[i]), [])
})

const UNIT = 'Running the unit tests on the new code'
const LIVE_ROWS = [
  { label: 'unit', phase: 'Testing', does: UNIT, startedAt: NOW - 35e3, model: null, effort: null, rate: null },
  { label: 'T2 Implement', phase: 'Building', does: 'Writing the code for task T2', task: 'T2', agent: 'i', role: 'implementer', model: 'Sonnet 5.5', effort: 'high', rate: null, verb: 'editing', target: 'src/a.js', log: [], items: [], startedAt: NOW - 90e3 },
  { label: 'Review', phase: 'Reviewing', does: 'Checking how the changed screens look', agent: 'r', role: 'reviewer', model: 'Opus 5.5', effort: 'high', rate: null, verb: 'working', target: '', log: [], items: [], startedAt: NOW - 20e3 },
]

test('now: card, run list, details and bubble say the same sentence; a step with no agent has no "right now" line', async () => {
  const o = await openArt([mk('A-w', { now: [LIVE_ROWS[0]] })])
  o.frames(1)
  const card = o.pg.child('cards', 'A-w/unit')
  assert.match(card.textContent, /^TestingRunning the unit tests on the new codeTitle of wEcho · A-w · Ardhan itself/)
  assert.deepEqual(o.pg.find(card, (n) => n.attrs.class === 'now'), [])
  assert.match(o.pg.child('runs', 'A-w').textContent, new RegExp(`Testing · ${UNIT}$`))
  assert.equal(o.pg.$('tags').children[0].textContent, `Echo Testing · ${UNIT}`)
  card.fire('click')
  const details = o.pg.$('jobs').textContent
  assert.match(details, /A-w · unitTestingRunning the unit tests on the new code/)
  assert.match(details, /Ardhan itself/)
  assert.deepEqual(o.pg.find(o.pg.$('jobs'), (n) => n.attrs.class === 'now'), [])
})

test('now: an agent step keeps its smaller "right now" line; several steps show the first and how many more', async () => {
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [mk('A-w', { now: LIVE_ROWS })] }) })
  const card = pg.child('cards', 'A-w/i')
  assert.match(card.textContent, /^BuildingWriting the code for task T2Title of wBolt · A-w · T2 · Sonnet 5\.5.*editingsrc\/a\.js/)
  assert.equal(pg.find(card, (n) => n.attrs.class === 'now').length, 1)
  assert.match(pg.child('runs', 'A-w').textContent, new RegExp(`Testing · ${UNIT} \\+2 more$`))
  assert.deepEqual(pg.keys('cards'), ['project Shop', 'A-w/unit', 'A-w/i', 'A-w/r']) // one card each
  const between = await open({ fetchImpl: ok({ ...BOARD, runs: [mk('A-b', { now: [] })] }) })
  assert.match(between.child('runs', 'A-b').textContent, /implement$/) // between two steps: the stage, as before
})

test('now: an older board with no phase and sentence still shows the step label, never "undefined"', async () => {
  const old = { label: 'Worktree + deps', startedAt: NOW, model: null, effort: null, rate: null, verb: 'running', target: 'Worktree + deps' }
  const o = await openArt([mk('A-w', { now: [old] })])
  o.frames(1)
  const seen = [o.pg.child('cards', 'A-w/Worktree + deps').textContent, o.pg.child('runs', 'A-w').textContent, o.pg.$('tags').textContent, o.says(7)]
  o.pg.child('cards', 'A-w/Worktree + deps').fire('click')
  seen.push(o.pg.$('jobs').textContent)
  for (const text of seen) { assert.match(text, /Worktree \+ deps/); assert.doesNotMatch(text, /undefined|running/) }
})

/** The page in Orca: `window.orca` with a worker that answers `reply(input)`, or the board; `asked` and `opened` collect. */
async function openInOrca({ reply, runs = RUNS, open: external, error, execCommand } = {}) {
  const asked = [], opened = []
  const answer = (b) => ({ port: 7399, status: 200, body: JSON.stringify(b) })
  const orca = {
    plugin: { request: async (name, input, options) => {
      asked.push([name, { ...input }, options && { ...options }]) // the page is another realm
      return (await reply?.(input, name)) ?? answer(input.path === '/api/settings' ? SETTINGS : { ...BOARD, runs })
    } },
    shell: { openExternal: async (url) => { opened.push(url); return (await external?.()) ?? { opened: true } } },
  }
  const pg = await open({ orca, execCommand, fetchImpl: async () => { throw new Error('a frame reaches no server') } })
  await tick()
  return { pg, asked, opened, answer, dialog: pg.$('dialog'), a: (words, box = pg.$('dialog')) => pg.find(box, (n) => n.tag === 'a' && n.textContent === words)[0] }
}

test('in Orca: reads and writes go through the worker, a POST may take 120 s, and a lost one is said and not repeated', async () => {
  const working = mk('A-run', { can: ['pause'] })
  const o = await openInOrca({ runs: [working], reply: (input) => (input.method === 'POST' ? { port: 7399, lost: true } : undefined) })
  assert.deepEqual(o.asked[0], ['board', { method: 'GET', path: '/api/board' }, undefined])
  assert.deepEqual(o.pg.keys('runs'), ['A-run'])
  o.pg.run('A-run')
  o.pg.button('Pause', o.pg.panel).fire('click')
  await o.pg.button('Pause it', o.dialog).fire('click')
  assert.match(o.dialog.textContent, /No clear answer from Ardhan\. Check the run before you try again\./)
  o.pg.$('settings').fire('click')
  await tick()
  o.pg.button('Use Sonnet, always newest (claude-sonnet-5-6)', o.dialog).fire('click')
  o.pg.button('Review 1 change', o.dialog).fire('click')
  await o.pg.button('Save', o.dialog).fire('click')
  assert.match(o.dialog.textContent, /No answer from Ardhan\. Open the settings again to see whether it was saved\./)
  assert.deepEqual(o.asked.filter(([, i]) => i.method === 'POST').map(([, i, options]) => [i.path, JSON.parse(i.body), options]), [
    ['/api/stop', { run: 'A-run', action: 'pause' }, { timeoutMs: 120_000 }],
    ['/api/roles', { revision: 'r1', roles: { implementer: 'claude/sonnet@latest' } }, { timeoutMs: 120_000 }]])
})

test('in Orca: why the board cannot be read is shown, and nobody is told to start `ardhan ui`', async () => {
  let reply = () => ({ error: 'Node.js was not found.' })
  const o = await openInOrca({ reply: (input) => reply(input) })
  assert.equal(o.pg.$('status').textContent, 'Ardhan is not reachable. Node.js was not found. ')
  o.pg.$('settings').fire('click')
  await tick()
  assert.match(o.dialog.textContent, /Node\.js was not found\./)
  const poll = async () => { o.pg.timers.at(-1).fn(); await tick() }
  reply = () => undefined
  await poll()
  assert.equal(o.pg.$('status').textContent, '')
  for (const [bad, want] of [[{ port: 7399, lost: true }, 'Ardhan is not reachable. What you see is the last update.'], [{ port: 7399, tooBig: true }, 'Ardhan is not reachable. This is too big to show in Orca. Open http://localhost:7399/ in your browser. What you see is the last update.']]) {
    reply = () => bad
    await poll()
    assert.equal(o.pg.$('status').textContent, want)
    assert.equal(o.pg.keys('runs').length, 5)
  }
})

const waits = (id, decision, over = {}, wait = {}) => mk(id, { stage: 'ready', column: 'approve', ...over, wait: { ...YES, ask: `Decide ${id}`, ...wait, decision: { run: id, ...decision } } })
const DECIDABLE = {
  approve: waits('A-spec', { action: 'approve', sha: 'abcdef0123456789' }, { stage: 'approve', spec: SPEC_RUN.spec }),
  answer: waits('A-ask', { action: 'answer', sha: 'q1' }, { stage: 'approve', column: 'answer' }, { kind: 'answer', questions: ['Which db?', 'Keep the API?'], does: 'Your words go to the planner.' }),
  ship: waits('A-ship', { action: 'ship', sha: 'preview0123456789' }, SHIP),
  resume: waits('A-paused', { action: 'resume', sha: 'stop1' }, { stage: 'paused' }),
  needsInfo: waits('A-info', { action: 'resume', sha: 'stop2', note: true }, { stage: 'blocked', column: 'answer' }, { detail: 'Which of the two tables?' }),
  post: waits('A-review-64', { action: 'post', sha: 'draft0123456789' }, { kind: 'review', draft: DRAFT }),
}

/**
 * The page in Orca with the decision dialog of `run` open. `decided(body)` answers a POST; `sent` holds their paths and bodies.
 * A board read waits for `read()` first.
 */
async function decision(run, decided = () => [200, { text: `${run.id} done` }], read) {
  const sent = [], runs = [run]
  const o = await openInOrca({ runs, reply: async (input) => {
    if (input.method !== 'POST') return read?.()
    sent.push([input.path, JSON.parse(input.body)])
    const out = await decided(JSON.parse(input.body))
    return Array.isArray(out) ? { port: 7399, status: out[0], body: JSON.stringify(out[1]) } : out
  } })
  const reopen = () => { o.pg.$('needs').fire('click'); o.pg.find(o.dialog, (n) => n.tag === 'button' && n.attrs.class === 'main')[0].fire('click') }
  reopen()
  const field = () => o.pg.find(o.dialog, (n) => n.tag === 'textarea' && n.attrs.rows)[0]
  const type = (words) => { const f = field(); f.value = words; f.fire('input') }
  const click = async (word) => { await o.pg.button(word, o.dialog).fire('click'); await tick() }
  const said = () => o.pg.find(o.dialog, (n) => n.attrs.role === 'alert').map((n) => n.textContent).join('')
  const poll = async () => { o.pg.timers.at(-1).fn(); await tick() }
  return { ...o, sent, runs, reopen, field, type, click, said, poll }
}

test('in Orca: each decision shows what is decided with its one button, sends exactly it once and shows the result', async () => {
  for (const [run, word, title, shows, words] of [
    [DECIDABLE.approve, 'Approve and start', 'Approved', /exactly this spec.*Login.*AC1: works.*Spec version abcdef012345/s],
    [DECIDABLE.answer, 'Send answers', 'Answer accepted', /1\. Which db\?2\. Keep the API\?.*Your words go to the planner/s, 'SQLite'],
    [DECIDABLE.ship, 'Mark ready', 'Marked ready', /PROJ-112: fix login.*Preview preview01234/s],
    [DECIDABLE.resume, 'Resume', 'Resumed', /spec you approved/],
    [DECIDABLE.post, 'Post review', 'Posted', /Verdict: approve.*finding one.*Draft draft0123456/s],
  ]) {
    let release
    const o = await decision(run, () => new Promise((r) => { release = r }))
    assert.match(o.dialog.textContent, shows, word)
    assert.equal(o.pg.find(o.dialog, (n) => n.tag === 'button' && n.attrs.class === 'main').length, 1, word)
    assert.deepEqual(o.sent, [])
    if (words) o.type(words)
    const button = o.pg.button(word, o.dialog)
    const clicked = button.fire('click')
    await tick()
    assert.equal(button.disabled, true, word)
    release([200, { text: `${run.id} done` }])
    await clicked
    await tick()
    assert.deepEqual(o.sent, [['/api/decide', { run: run.id, action: run.wait.decision.action, sha: run.wait.decision.sha, ...(words && { text: words }) }]])
    assert.match(o.dialog.textContent, new RegExp(`^${title}.*${run.id} done`), word)
  }
})

test('in Orca: a refused, failed or unanswered decision is said in the dialog, nothing is sent twice and the typed text stays', async () => {
  let reply = [409, { error: 'This changed since you read it, so nothing was done. Read it again.' }]
  const o = await decision(DECIDABLE.answer, () => reply)
  o.type('SQLite')
  await o.click('Send answers')
  assert.equal(o.said(), 'This changed since you read it, so nothing was done. Read it again.')
  assert.equal(o.pg.button('Send answers', o.dialog).disabled, false)
  // the questions changed: the reopened dialog shows the new ones with the typed text
  o.runs[0] = { ...DECIDABLE.answer, wait: { ...DECIDABLE.answer.wait, questions: ['Which cache?'], decision: { run: 'A-ask', action: 'answer', sha: 'q2' } } }
  await o.poll()
  o.dialog.close()
  o.reopen()
  assert.match(o.dialog.textContent, /1\. Which cache\?/)
  assert.equal(o.field().value, 'SQLite')
  reply = { port: 7399, lost: true }
  await o.click('Send answers')
  assert.equal(o.said(), 'No clear answer from Ardhan. Check the run before you try again.')
  assert.equal(o.field().value, 'SQLite')
  assert.deepEqual(o.sent.map(([, b]) => b.sha), ['q1', 'q2'])
  o.runs[0] = mk('A-ask')
  await o.poll()
  o.dialog.close()
  o.pg.$('needs').fire('click')
  assert.match(o.dialog.textContent, /Nothing waits for you/)
})

test('in Orca: after a refusal the decision is not offered again until the board is read anew, with no poll in between', async () => {
  let release, held
  const o = await decision(DECIDABLE.answer, () => {
    // the questions changed before the click: the board has the new ones, and answers the next read only after `release`
    o.runs[0] = { ...DECIDABLE.answer, wait: { ...DECIDABLE.answer.wait, questions: ['Which cache?'], decision: { run: 'A-ask', action: 'answer', sha: 'q2' } } }
    held = new Promise((r) => { release = r })
    return [409, { error: 'This changed since you read it, so nothing was done. Read it again.' }]
  }, () => held)
  o.type('SQLite')
  const clicked = o.pg.button('Send answers', o.dialog).fire('click')
  await tick()
  await tick()
  o.dialog.close()
  o.pg.$('needs').fire('click')
  assert.equal(o.pg.button('Answer', o.dialog), undefined, 'the old questions cannot be opened')
  o.dialog.close()
  release()
  await clicked
  await tick()
  o.reopen()
  assert.match(o.dialog.textContent, /1\. Which cache\?/)
  assert.equal(o.field().value, 'SQLite')
})

test('in Orca: answers and notes go unchanged, are kept over refreshes, and are checked before anything is sent', async () => {
  const o = await decision(DECIDABLE.needsInfo)
  assert.match(o.dialog.textContent, /Which of the two tables\?.*Your note \(needed/s)
  assert.equal(o.field().attrs.maxlength, undefined) // it would cut a pasted text without a word
  for (const blank of ['', ' \n ']) {
    o.type(blank)
    await o.click('Resume')
    assert.equal(o.said(), 'A note is needed: this run asked a question.')
  }
  o.type('x'.repeat(10_001))
  await o.click('Resume')
  assert.equal(o.said(), 'The text has 10001 characters; the limit is 10000. Shorten it.')
  assert.deepEqual(o.sent, [])
  const words = '--no "quotes" \'and\'\n  a second line'
  o.type(words)
  const field = o.field()
  await o.poll()
  await o.poll()
  assert.equal(o.field(), field) // a refresh does not rebuild the dialog
  assert.equal(field.value, words)
  await o.click('Resume')
  assert.equal(o.sent[0][1].text, words)
  o.dialog.close()
  o.reopen()
  assert.equal(o.field().value, '') // sent: not offered again

  const answer = await decision(DECIDABLE.answer)
  await answer.click('Send answers')
  assert.equal(answer.said(), 'Write your answers first.')
  const optional = await decision(DECIDABLE.resume)
  optional.type('  ')
  await optional.click('Resume')
  assert.deepEqual(optional.sent, [['/api/decide', { run: 'A-paused', action: 'resume', sha: 'stop1' }]])
  assert.deepEqual(answer.sent, [])
})

test('in a plain browser there is no decision button: the message to copy, what can be read, and where the buttons are', async () => {
  const words = Object.values(DECIDABLE).map((r) => r.wait.decision.action)
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs: Object.values(DECIDABLE) }) })
  pg.$('needs').fire('click')
  const dialog = pg.$('dialog')
  for (const word of ['Read and approve', 'Approve and start', 'Answer', 'Send answers', 'Read and ship', 'Mark ready', 'Resume', 'Read and post', 'Post review']) assert.equal(pg.button(word, dialog), undefined, word)
  assert.equal(dialog.textContent.match(/The buttons that decide this are in Orca/g).length, words.length)
  assert.equal(pg.find(dialog, (n) => n.tag === 'button' && n.textContent === 'Copy message').length, words.length)
  pg.button('Read the spec', dialog).fire('click')
  assert.match(dialog.textContent, /Login.*AC1: works.*The buttons that decide this are in Orca.*Ardhan, yes ship/s)
  assert.deepEqual(pg.find(dialog, (n) => n.tag === 'textarea' || (n.tag === 'button' && n.attrs.class === 'main')), [])
})

test('in Orca: links, proof pages and videos open in the browser with full addresses, and Copy message uses the frame', async () => {
  const copied = []
  let works = true
  const o = await openInOrca({ execCommand: (command) => { copied.push([command, o.pg.doc.selected]); return works } })
  o.pg.run('A-build')
  o.pg.tab('Proof')
  assert.equal(o.pg.find(o.pg.panel, (n) => n.tag === 'video').length, 0)
  o.a('Open the full proof page', o.pg.panel).fire('click')
  o.a('Open the video in your browser', o.pg.panel).fire('click')
  o.pg.run('A-ship')
  let stopped = 0
  o.a('Open the merge request', o.pg.panel).fire('click', { preventDefault: () => stopped++ })
  await tick()
  assert.equal(stopped, 1)
  assert.deepEqual(o.opened, ['http://localhost:7399/proof/A-build/index.html', 'http://localhost:7399/proof/A-build/v.webm', 'https://git.example.test/m/a/-/merge_requests/67'])
  const copy = o.pg.button('Copy message', o.pg.$('ask'))
  await copy.fire('click')
  assert.deepEqual([copied, copy.textContent], [[['copy', YES.message]], 'Copied'])
  assert.equal(o.pg.find(o.pg.$('ask'), (n) => n.tag === 'textarea').length, 0)
  works = false
  await copy.fire('click')
  assert.equal(copy.textContent, 'Select the text and copy it')
})

test('in Orca: a copy command that throws leaves no field behind and gives the focus back', async () => {
  const o = await openInOrca({ execCommand: () => { throw new Error('no clipboard') } })
  o.pg.run('A-ship')
  const copy = o.pg.button('Copy message', o.pg.$('ask'))
  await copy.fire('click')
  assert.equal(copy.textContent, 'Select the text and copy it')
  assert.equal(o.pg.find(o.pg.$('ask'), (n) => n.tag === 'textarea').length, 0)
  assert.equal(o.pg.doc.activeElement, copy)
})

test('in Orca: a lost board takes its port with it; no local link opens until an answer names the new one', async () => {
  let reply = () => undefined
  const runs = [SPEC_RUN, RUNS[1]]
  const o = await openInOrca({ runs, reply: (input) => reply(input) })
  const poll = async () => { o.pg.timers.at(-1).fn(); await tick() }
  const click = async (node) => { node.fire('click'); await tick() }
  o.pg.run('A-build')
  o.pg.tab('Proof')
  const go = o.a('Open the full proof page', o.pg.panel)
  const gone = Promise.reject(new Error('timeout'))
  gone.catch(() => {})
  for (const failed of [{ error: 'The board could not start: it ended with code 2' }, { port: 7399, lost: true }, gone]) {
    reply = () => undefined
    await poll()
    reply = () => failed
    await poll()
    await click(go)
    assert.equal(o.pg.$('status').textContent, 'The board is not reachable. Try again in a moment.')
    assert.deepEqual(o.opened, [])
  }
  reply = () => ({ port: 7400, status: 200, body: JSON.stringify({ ...BOARD, runs }) })
  await poll()
  await click(go)
  assert.deepEqual(o.opened, ['http://localhost:7400/proof/A-build/index.html'])
})

test('in Orca: a refused proof image keeps the port, so its link opens; a board that could not start takes it', async () => {
  const refusal = { error: 'The Orca plugin does not relay this request.', refused: true }
  const run = mk('A-p', { proof: { checks: [], final: true, cases: [{ criterion: 'AC1', status: 'pass', media: [{ url: '/proof/A-p/a.svg', caption: 'a', video: false }] }] } })
  let reply = (input) => (input.path.startsWith('/proof/') ? refusal : undefined)
  const o = await openInOrca({ runs: [run], reply: (input) => reply(input) })
  o.pg.run('A-p')
  o.pg.tab('Proof') // the good board answer came before this refusal
  await tick()
  const link = o.a('Open the image in your browser', o.pg.$('body'))
  link.fire('click'); await tick()
  assert.deepEqual(o.opened, ['http://localhost:7399/proof/A-p/a.svg'])
  reply = () => ({ error: 'The board could not start: it ended with code 2' })
  o.pg.timers.at(-1).fn(); await tick()
  link.fire('click'); await tick()
  assert.equal(o.opened.length, 1)
  assert.equal(o.pg.$('status').textContent, 'The board is not reachable. Try again in a moment.')
})

test('in Orca: a link that fails in a dialog says so inside it, next to the link', async () => {
  let opens = () => ({ opened: false, reason: 'consent-unavailable' })
  const o = await openInOrca({ open: () => opens() })
  o.pg.run('A-ship')
  o.pg.$('needs').fire('click')
  o.dialog.append(o.a('Open the merge request', o.pg.panel)) // any link of the page, in a dialog
  const a = o.a('Open the merge request')
  a.fire('click', { currentTarget: a }); await tick()
  const said = () => o.pg.find(o.dialog, (n) => n.attrs.role === 'alert').map((n) => n.textContent)
  assert.deepEqual([said(), o.dialog.children[o.dialog.children.indexOf(a) + 1].textContent, o.pg.$('status').textContent], [['Orca could not open the browser.'], 'Orca could not open the browser.', ''])
  opens = () => ({ opened: true })
  a.fire('click', { currentTarget: a }); await tick()
  assert.deepEqual(said(), ['']) // one line, emptied once it works
})

test('in Orca: proof images load as data once they are in the page; one too big is a link, and a failed one is asked again', async () => {
  const media = ['small', 'big', 'lost'].map((n) => ({ url: `/proof/A-p/${n} é.png`, caption: n, video: false }))
  const run = mk('A-p', { proof: { checks: [], final: true, cases: [{ criterion: 'AC1', status: 'pass', media }] } })
  const o = await openInOrca({ runs: [run], reply: (input) => (input.path.startsWith('/proof/') ? input.path.includes('small') ? { port: 7399, status: 200, data: 'data:image/png;base64,eA==' } : input.path.includes('big') ? { port: 7399, tooBig: true } : { port: 7399, status: 404 } : undefined) })
  const images = () => o.asked.map(([, i]) => i.path).filter((p) => p.startsWith('/proof/'))
  o.pg.run('A-p')
  assert.deepEqual(images(), []) // another tab: nothing is built into the page
  o.pg.tab('Proof')
  await tick()
  assert.deepEqual(images(), media.map((m) => m.url))
  const shots = o.pg.find(o.pg.$('body'), (n) => n.tag === 'img')
  assert.deepEqual(shots.map((n) => n.attrs.src), ['data:image/png;base64,eA=='])
  const links = o.pg.find(o.pg.$('body'), (n) => n.tag === 'a')
  assert.equal(links.length, 2)
  links[0].fire('click'); await tick()
  assert.deepEqual(o.opened, ['http://localhost:7399/proof/A-p/big%20%C3%A9.png'])
  o.pg.tab('Files'); o.pg.tab('Proof'); await tick()
  assert.deepEqual(images().slice(3), ['/proof/A-p/lost é.png']) // the others are kept
  shots[0].parent.fire('click') // enlarge: the kept picture again
  await tick()
  assert.deepEqual(o.pg.find(o.dialog, (n) => n.tag === 'img').map((n) => n.attrs.src), ['data:image/png;base64,eA=='])
})

test('"Open workspace": only in Orca, and it says in plain words when there is none', async () => {
  let reply = { error: 'No workspace for this run in Orca' }
  const o = await openInOrca({ reply: (input, name) => (name === 'open' ? reply : undefined) })
  o.pg.run('A-ship')
  await o.pg.button('Open workspace', o.pg.panel).fire('click')
  await tick()
  assert.deepEqual(o.asked.filter(([n]) => n === 'open').map(([, i]) => i), [{ run: 'A-ship' }])
  assert.match(o.dialog.textContent, /No workspace for this run in Orca/)
  o.dialog.close()
  reply = {}
  await o.pg.button('Open workspace', o.pg.panel).fire('click')
  await tick()
  assert.equal(o.dialog.open, false)
  reply = Promise.reject(new Error('timeout'))
  reply.catch(() => {})
  await o.pg.button('Open workspace', o.pg.panel).fire('click')
  await tick()
  assert.match(o.dialog.textContent, /No answer from the Orca plugin\./)
  const browser = await open()
  browser.run('A-ship')
  assert.equal(browser.button('Open workspace'), undefined)
})

test('runs: a card keeps its own height, so the list scrolls instead of squeezing three rows', () => {
  assert.match(PAGE, /#runs \{[^}]*grid-auto-rows: max-content;[^}]*overflow: auto/)
})

const PANES = [[298, 370, -1], [298, 298, -1], [254, 392, -1], [254, 320, -1], [196, 422, -1], [196, 350, -1], [152, 444, -1], [152, 372, -1], [864, 306, 1], [864, 236, 1], [902, 324, 1], [902, 254, 1]]
/** Every drop and star lies in the box of a window pane. */
// [196, 350] is behind the hanging plant: Live keeps off it
const inPanes = (marks) => marks.every(([x, y]) => PANES.some(([px, py, d]) => !(px === 196 && py === 350) && x >= (d < 0 ? px - 25 : px + 3) && x <= (d < 0 ? px - 3 : px + 25) && y >= py - 48 && y < py))

/**
 * The office with its art at a fixed local time in a time zone. `look(at)` moves the clock (when `at` is given), redraws as the
 * page does every second, and tells what is drawn: the picture, its railing, the tint, the drops and stars, and the control's words.
 */
async function openSky(at, { timeZone = 'Asia/Jakarta', saved, storage, fetchImpl } = {}) {
  let time = at.getTime(), log = [], frame = 0
  const date = class extends Date {
    constructor(...a) { super(...(a.length ? a : [time])) }
    static now() { return time }
  }
  const context = new Proxy({}, {
    get: (t, k) => (k === 'fillRect' ? (...box) => log.push([t.fillStyle, ...box, t.globalAlpha]) : k === 'drawImage' ? (i) => log.push(['image', i.src]) : k in t ? t[k] : () => {}),
    set: (t, k, v) => { t[k] = v; return true },
  })
  const art = { context }
  const kept = { v: saved && JSON.stringify(saved) }
  const localStorage = storage ?? { getItem: () => kept.v ?? null, setItem: (k, v) => { kept.v = v } }
  const pg = await open({ art, date, timeZone, localStorage, ...(fetchImpl && { fetchImpl }) })
  Object.assign(pg.$('room'), { clientWidth: 1280, clientHeight: 972 })
  const light = pg.$('light')
  const look = (next) => {
    if (next) time = next.getTime()
    log = []
    pg.intervals[0]()
    const images = log.filter((x) => x[0] === 'image').map((x) => x[1])
    const marks = (pick) => log.filter(pick).map((x) => [x[1], x[2], x[5]]) // where, and how bright
    return {
      picture: images[0], rail: images.find((x) => x.includes('rail')), tint: log.find((x) => x[0] !== 'image')[0], words: pg.$('light-live').textContent,
      drops: marks((x) => x[0] === '#d7eeff80' || x[0] === '#3d5f8ab0'), dark: log.some((x) => x[0] === '#3d5f8ab0'), stars: marks((x) => x[0] === '#fff2da' && x[3] === 3 && x[4] === 3),
    }
  }
  return { pg, light, look, kept, frames: (n) => { for (let i = 0; i < n; i++) art.frame((frame += 50)) } }
}
const july = (h, m = 0) => new Date(2027, 6, 15, h, m)
const january = (day, h, m = 0) => new Date(2027, 0, day, h, m) // the 8th has a shower at 15:00 and at 20:00, the 5th none at 15:00

test('atmosphere: Live is first and the default, also with the old saved "afternoon"; a choice is kept in a new field', async () => {
  assert.match(PAGE, /<select id="light" aria-label="Atmosphere"><option id="light-live" value="live">Live<\/option><option value="morning">/)
  const sky = await openSky(july(6, 30), { saved: { light: 'afternoon', looks: [{ name: 'Nova', species: 3, scarf: 'Berry' }], sizes: { side: 40 } } })
  assert.deepEqual([sky.light.value, sky.look().words], ['live', 'Live · morning'])
  sky.light.value = 'sunset'
  sky.light.fire('change')
  const kept = JSON.parse(sky.kept.v)
  assert.deepEqual([kept.atmosphere, 'light' in kept, kept.looks[0], kept.sizes], ['sunset', false, { name: 'Nova', species: 3, scarf: 'Berry' }, { side: 40 }])
  assert.equal((await openSky(july(6, 30), { saved: kept })).light.value, 'sunset') // the reload keeps it
  for (const saved of [{ atmosphere: 'noon' }, { atmosphere: 7 }, undefined]) assert.equal((await openSky(july(6), { saved })).light.value, 'live')
  const blocked = () => { throw new Error('blocked') }
  assert.equal((await openSky(july(6), { storage: { getItem: blocked, setItem: blocked } })).light.value, 'live')
})

test('atmosphere: Live follows the clock, with the night picture from 19:00 to 05:30', async () => {
  const sky = await openSky(july(0))
  for (const [h, m, words, picture, tint] of [
    [5, 29, 'night', 'rain', '#ffffff00'], [5, 30, 'morning', 'day', '#fff2bb20'], [9, 0, 'day', 'day', '#ffffff00'], [12, 0, 'afternoon', 'day', '#ffffff00'],
    [16, 30, 'golden hour', 'day', '#ffffff00'], [17, 45, 'sunset', 'day', null], [18, 0, 'sunset', 'day', '#ff6d292c'], [18, 59, 'sunset', 'day', null], [19, 0, 'night', 'rain', '#ffffff00'], [22, 0, 'night', 'rain', '#ffffff00'],
  ]) {
    const seen = sky.look(july(h, m))
    assert.deepEqual([seen.words, seen.picture, seen.rail], [`Live · ${words}`, `office/${picture}.png`, `office/rail-${picture}.png`], `${h}:${m}`)
    if (tint) assert.equal(seen.tint, tint, `${h}:${m}`)
    assert.deepEqual(seen.drops, [], `${h}:${m}`)
  }
})

test('atmosphere: from one minute to the next no channel of the tint moves more than 8, except at a picture change or a shower', async () => {
  const sky = await openSky(july(0))
  const channels = (hex) => [1, 3, 5, 7].map((i) => parseInt(hex.slice(i, i + 2), 16))
  for (const day of [july, (h, m) => january(8, h, m), (h, m) => january(5, h, m)]) {
    let before = sky.look(day(0, 0))
    for (let m = 1; m < 1440; m++) {
      const seen = sky.look(day(0, m))
      const jumps = m === 330 || m === 1140 || Boolean(seen.drops.length) !== Boolean(before.drops.length)
      if (!jumps) channels(seen.tint).forEach((c, i) => assert.ok(Math.abs(c - channels(before.tint)[i]) <= 8, `minute ${m}: ${before.tint} → ${seen.tint}`))
      before = seen
    }
  }
})

test('atmosphere: a wet month in the six zones has showers, on the panes only; a dry night has stars', async () => {
  const sky = await openSky(january(8, 15))
  const noon = sky.look()
  assert.deepEqual([noon.words, noon.picture, noon.drops.length > 0, noon.stars], ['Live · rainy afternoon', 'office/day.png', true, []])
  const evening = sky.look(january(8, 20))
  assert.deepEqual([evening.words, evening.picture, evening.drops.length > 0, evening.stars], ['Live · rainy evening', 'office/rain.png', true, []])
  assert.ok(inPanes(noon.drops) && inPanes(evening.drops))
  assert.deepEqual([noon.dark, evening.dark], [true, false]) // light drops do not show on the bright day glass
  assert.equal(sky.look(january(8, 20)).words, (await openSky(january(8, 20))).look().words) // a reload shows the same
  const dry = sky.look(july(22))
  assert.deepEqual([dry.words, dry.drops, dry.stars.length > 0, inPanes(dry.stars)], ['Live · night', [], true, true])
  assert.deepEqual(sky.look(january(5, 15)).drops, [])
  assert.deepEqual(sky.look(july(15)).stars, []) // no stars by day
  for (const timeZone of ['Asia/Jakarta', 'Asia/Pontianak', 'Asia/Makassar', 'Asia/Jayapura', 'Asia/Singapore', 'Asia/Kuala_Lumpur'])
    assert.equal((await openSky(january(8, 15), { timeZone })).look().words, 'Live · rainy afternoon', timeZone)
  for (const timeZone of ['Europe/London', 'Asia/Bangkok']) {
    const other = (await openSky(january(8, 15), { timeZone })).look()
    assert.deepEqual([other.words, other.drops], ['Live · afternoon', []], timeZone)
  }
  const wet = [0, 0], dry_ = []
  for (let day = new Date(2026, 10, 1); day < new Date(2027, 10, 1); day.setDate(day.getDate() + 1)) {
    for (let h = 0; h < 24; h++) {
      const rainy = sky.look(new Date(day.getFullYear(), day.getMonth(), day.getDate(), h)).words.includes('rainy')
      const season = (day.getMonth() >= 10 || day.getMonth() <= 3) && h >= 13 && h < 22
      if (season) { wet[0] += rainy; wet[1] += 1 } else if (rainy) dry_.push(`${day.toDateString()} ${h}`)
    }
  }
  assert.deepEqual(dry_, [])
  assert.ok(wet[0] / wet[1] > 0.4 && wet[0] / wet[1] < 0.6, `${wet[0]} of ${wet[1]}`)
})

test('atmosphere: with art paused the rain and stars stand still and the light still follows the clock', async () => {
  for (const at of [january(8, 20), july(22)]) {
    const sky = await openSky(at)
    const moving = sky.look()
    sky.frames(7)
    assert.notDeepEqual(sky.look(), moving) // the rain falls, the stars twinkle
    sky.pg.$('motion').fire('click') // pause
    const still = sky.look()
    sky.frames(100)
    assert.deepEqual(sky.look(), still)
    assert.deepEqual([sky.look(july(6, 30)).words, sky.look().picture], ['Live · morning', 'office/day.png'])
  }
})

/** The art's own pixels (8-bit RGB, not interlaced, as the office pictures are): `at(x, y)` is `rrggbb`. */
function pixels(name) {
  const file = readFileSync(new URL(`../ui/office/${name}`, import.meta.url)), data = []
  for (let i = 8; i < file.length; i += 12 + file.readUInt32BE(i)) if (file.toString('latin1', i + 4, i + 8) === 'IDAT') data.push(file.subarray(i + 8, i + 8 + file.readUInt32BE(i)))
  assert.deepEqual([...file.subarray(24, 29)], [8, 2, 0, 0, 0])
  const raw = inflateSync(Buffer.concat(data)), row = file.readUInt32BE(16) * 3, out = Buffer.alloc(row * file.readUInt32BE(20))
  for (let y = 0; y * row < out.length; y++) for (let x = 0; x < row; x++) {
    const filter = raw[y * (row + 1)], i = y * row + x, a = x >= 3 ? out[i - 3] : 0, b = y ? out[i - row] : 0, c = y && x >= 3 ? out[i - row - 3] : 0
    const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
    out[i] = raw[y * (row + 1) + 1 + x] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][filter]
  }
  return (x, y) => out.toString('hex', y * row + x * 3, y * row + x * 3 + 3)
}

test('atmosphere: over a whole animation cycle no Live drop or star covers a light or a window frame', async () => {
  const at = pixels('day.png') // the night picture has the same geometry
  /** A hanging bulb, or the brown wood of a frame. */
  const solid = (x, y) => { const c = at(x, y); return c === 'ffd773' || (parseInt(c.slice(2, 4), 16) < 150 && parseInt(c.slice(4), 16) < 120) }
  assert.deepEqual([solid(239, 278), solid(239, 290)], [true, false]) // the bulb of the left window, and the glass under it
  for (const [when, w, h] of [[january(8, 15), 1, 4], [january(8, 20), 1, 4], [july(22), 3, 3]]) {
    const sky = await openSky(when), hit = new Set()
    for (let f = 0; f < 240; f++) {
      const seen = sky.look()
      for (const [x, y] of seen.drops.length ? seen.drops : seen.stars) {
        for (let py = Math.floor(y); py < y + h; py++) for (let px = x; px < x + w; px++) if (solid(px, py)) hit.add(`${px},${py}`)
      }
      sky.frames(1)
    }
    assert.deepEqual([...hit], [], `${when}`)
  }
})

test('atmosphere: with art paused the light follows the clock also when the board never loaded', async () => {
  const sky = await openSky(july(5, 29), { fetchImpl: async () => { throw new TypeError('down') } })
  sky.pg.$('motion').fire('click') // pause, as reduced motion does
  assert.deepEqual([sky.look().words, sky.look().picture], ['Live · night', 'office/rain.png'])
  assert.deepEqual([sky.look(july(5, 30)).words, sky.look().picture], ['Live · morning', 'office/day.png'])
  assert.match(sky.pg.$('status').textContent, /not reachable/)
})

test('atmosphere: the five fixed looks keep their picture, tint and rain, whatever the clock says', async () => {
  const sky = await openSky(july(22))
  for (const [look, picture, tint, rain] of [['morning', 'day', '#fff2bb20', false], ['afternoon', 'day', '#ffffff00', false], ['sunset', 'day', '#ff6d292c', false], ['rain', 'rain', '#ffffff00', true], ['midnight', 'rain', '#1426504a', false]]) {
    sky.light.value = look
    const seen = sky.look()
    assert.deepEqual([seen.picture, seen.tint, seen.drops.length > 0, seen.stars], [`office/${picture}.png`, tint, rain, []], look)
    if (rain) assert.deepEqual([seen.drops.length, seen.dark], [PANES.length * 12, false]) // every pane, as before
  }
})

test('office: the talk bubble ends above its coworker\'s head, whatever its height', async () => {
  const o = await openArt([mk('A-w', { stage: 'plan', now: [{ label: 'Plan', phase: 'Planning', does: 'Reading the project and writing the plan', agent: 'p', role: 'planner', verb: 'reading', target: '', log: [], items: [] }] })])
  const [talk] = o.pg.$('tags').children
  for (const h of [28, 47, 80]) {
    talk.offsetWidth = 270; talk.offsetHeight = h
    o.frames(1)
    const feet = o.crew()[0][1] // the art at its own size: one art pixel is one page pixel
    assert.ok(signAt(talk).top + h / 2 <= feet - 78, `${h}: ${talk.style.transform}, feet at ${feet}`)
  }
})

/** Where the page put a sign: the middle of it. */
const signAt = (n) => { const [, left, top] = /translate\(([-\d.]+)px, ([-\d.]+)px\)/.exec(n.style.transform); return { left: Number(left), top: Number(top) } }

test('office: a tall bubble goes under "Needs you", never over it', async () => {
  const o = await openArt([RUNS[2], mk('A-w', { stage: 'plan', now: [{ label: 'Plan', phase: 'Planning', does: 'Reading the project and writing the plan', agent: 'p', role: 'planner', verb: 'reading', target: '', log: [], items: [] }] })])
  const [needs, talk] = o.pg.$('tags').children
  needs.offsetWidth = 94; needs.offsetHeight = 29; talk.offsetWidth = 270; talk.offsetHeight = 47
  o.pg.$('room').clientHeight = 560 // a small office: the two signs would meet
  o.frames(1)
  assert.ok(signAt(talk).top - 47 / 2 >= signAt(needs).top + 29 / 2, `${needs.style.transform} | ${talk.style.transform}`)
})

test('office: on a phone zoomed to the top, a tall bubble stays above the controls and off "Needs you"', async () => {
  const o = await openArt([RUNS[2], mk('A-w', { stage: 'plan', now: [{ label: 'Plan', phase: 'Planning', does: 'Reading the project and writing the plan', agent: 'p', role: 'planner', verb: 'reading', target: '', log: [], items: [] }] })])
  const [needs, talk] = o.pg.$('tags').children
  Object.assign(o.pg.$('room'), { clientWidth: 390, clientHeight: 193 }) // 390×568
  for (let i = 0; i < 6; i++) o.pg.$('in').fire('click') // 350%
  for (let i = 0; i < 20; i++) o.pg.$('floor').fire('keydown', { key: 'ArrowUp' })
  needs.offsetWidth = 94; needs.offsetHeight = 34; talk.offsetWidth = 180
  for (const h of [34, 55, 80, 99]) { // one to five lines
    talk.offsetHeight = h
    o.frames(1)
    const a = signAt(needs), b = signAt(talk), seen = `${h}: ${needs.style.transform} | ${talk.style.transform}`
    assert.ok(b.top - h / 2 >= 0 && b.top + h / 2 <= 193 - 52, seen)
    assert.ok(a.top - 17 >= 0 && a.top + 17 <= 193 - 52, seen)
    assert.ok(Math.abs(b.left - a.left) >= (180 + 94) / 2 || Math.abs(b.top - a.top) >= (h + 34) / 2, seen)
  }
})

