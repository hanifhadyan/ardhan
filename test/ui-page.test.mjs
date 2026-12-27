// `ardhan ui` page (AC4): ui/index.html is one file; its script runs here against a fake DOM in node:vm with a fake fetch,
// timer, clipboard and execCommand. The server and /proof/ route are tested in ui-server.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { renderMrSection } from '../src/proof-report.js'

const PAGE = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8')
const NOW = 1_800_000_000_000
const hhmm = (ms) => new Date(ms).toTimeString().slice(0, 5)

test('page is one file: no external requests, no innerHTML, links open in a new tab', () => {
  assert.doesNotMatch(PAGE, /\b(src|href)\s*=\s*["']?(https?:)?\/\//i)
  assert.doesNotMatch(PAGE, /@import|\burl\(/i)
  assert.doesNotMatch(PAGE, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/)
  assert.doesNotMatch(PAGE, /<(link|img|iframe|script\s+src)\b/i)
  assert.match(PAGE, /<html lang="en">/)
  assert.match(PAGE, /<h1>/)
  assert.match(PAGE, /target: '_blank', rel: 'noopener noreferrer'/)
})

test('page: motion is off under prefers-reduced-motion; the page only reads: one fetch, no write method', () => {
  assert.match(PAGE, /@media \(prefers-reduced-motion: reduce\)[^}]*animation: none !important[^}]*transition: none !important/)
  assert.doesNotMatch(PAGE, /method:\s*['"](POST|PUT|DELETE|PATCH)/i)
  assert.equal([...PAGE.matchAll(/fetch\(([^)]*)\)/g)].length, 1) // the one read of /api/board
})

/** A fake DOM just big enough for the page script. */
function runPage({ fetchImpl, clipboard, execCommand, motion } = {}) {
  const animations = [] // every Element.animate() call: the page may only make one on a real change
  class Node {
    constructor(tag) { this.tag = tag; this.attrs = {}; this.children = []; this._text = ''; this.listeners = {}; this.value = ''; this.parent = null }
    setAttribute(k, v) { this.attrs[k] = String(v) }
    getAttribute(k) { return this.attrs[k] }
    removeAttribute(k) { delete this.attrs[k] }
    append(...k) { for (const c of k) c.parent = this; this.children.push(...k) }
    replaceChildren(...k) { k = k.map((c) => (typeof c === 'string' ? text(c) : c)); for (const c of k) c.parent = this; this.children = k }
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) }
    fire(type, ev = {}) { for (const fn of this.listeners[type] ?? []) fn({ target: this, preventDefault() { ev.prevented = true }, ...ev }); return ev }
    animate(frames, opts) { animations.push({ el: this, frames, opts }) }
    // a card's place is its column and its row, so a card that changes column has moved
    getBoundingClientRect() { const li = this.parent, ul = li?.parent, col = ul?.parent; return col && { left: byId.board.children.indexOf(col) * 100, top: ul.children.indexOf(li) * 50 } }
    closest(sel) { for (let n = this; n; n = n.parent) if ((n.attrs.class ?? '').split(' ').includes(sel.slice(1))) return n; return null }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this) }
    focus() { doc.activeElement = this }
    select() { this.selected = true }
    set textContent(v) { this._text = v; this.children = [] }
    get textContent() { return this._text + this.children.map((c) => c.textContent).join('') }
  }
  const text = (s) => Object.assign(new Node('#text'), { _text: String(s) })
  const byId = Object.fromEntries(['board', 'filters', 'project', 'search', 'updated', 'status', 'meter', 'pop'].map((id) => [id, new Node(id)]))
  byId.panel = new Node('aside')
  byId.panel.setAttribute('hidden', '')
  const timers = []
  const copied = []
  const doc = {
    getElementById: (id) => byId[id], createElement: (t) => new Node(t), createElementNS: (ns, t) => Object.assign(new Node(t), { ns }), createTextNode: text, body: new Node('body'), activeElement: null,
    listeners: {}, addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn) },
    execCommand: (c) => { copied.push({ c, text: doc.body.children.at(-1)?.value, selected: doc.body.children.at(-1)?.selected }); return execCommand ? execCommand() : true },
  }
  const key = (e) => { const ev = { prevented: false, target: { tagName: 'BODY' }, preventDefault() { ev.prevented = true }, ...e }; for (const fn of doc.listeners.keydown ?? []) fn(ev); return ev }
  const ctx = {
    document: doc, fetch: fetchImpl, setTimeout: (fn, ms) => timers.push({ fn, ms }), Date, String, Object, Error,
    navigator: clipboard ? { clipboard } : {},
    // no matchMedia = the page treats it as reduced motion; 'on' = motion allowed, 'reduced' = prefers-reduced-motion
    matchMedia: motion ? () => ({ matches: motion === 'reduced' }) : undefined,
  }
  vm.runInNewContext(PAGE.match(/<script>([\s\S]*)<\/script>/)[1], ctx)
  const find = (n, pred, acc = []) => { if (pred(n)) acc.push(n); n.children.forEach((c) => find(c, pred, acc)); return acc }
  const cls = (n, c) => (n.attrs.class ?? '').split(' ').includes(c)
  const card = (id) => find(byId.board, (n) => n.tag === 'button' && n.attrs['data-run'] === id)[0]
  const columns = () => find(byId.board, (n) => n.tag === 'section' && cls(n, 'col')).map((s) => s.attrs['aria-label'])
  const counts = () => Object.fromEntries(byId.filters.children.map((b) => [b.children[0].textContent, Number(b.children[1].textContent)]))
  const filterBtn = (label) => byId.filters.children.find((b) => b.children[0].textContent === label)
  return { ...byId, doc, timers, copied, animations, find, cls, card, counts, filterBtn, columns, key }
}
const tick = () => new Promise((r) => setImmediate(r))
const ok = (b) => async () => ({ ok: true, json: async () => b })

const mk = (id, over = {}) => ({
  id, title: `Title of ${id.slice(2)}`, name: id, project: 'Shop', repo: 'shop', stage: 'implement', column: 'build', ref: null, followUp: false, repairs: 0, live: 'T1 Implement · Sonnet 5.5 · 1m30s',
  you: 'You: wait', startedAt: NOW - 600e3, updatedAt: NOW, rounds: [], steps: [], files: [], tasks: [], ...over,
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
    steps: [{ key: 'review', label: 'Review', state: 'done', round: 2, startedAt: NOW - 120e3, endedAt: NOW - 60e3 }], files: [{ path: 'src/a.js', lines: 12 }],
    rounds: [{ round: 1, chips: [{ lane: 'code', label: 'Code', state: 'fail', open: 2, repaired: true }, { lane: 'cross', label: 'Cross', state: 'pass', open: 0 }], criteria: { total: 4, met: 3, open: ['AC2'] } },
      { round: 2, chips: [{ lane: 'code', label: 'Code', state: 'running', open: 0 }], criteria: null }] }),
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

test('flow board: one column per state, filters carry counts, cards carry the flow data', async () => {
  const pg = await open()
  assert.deepEqual(pg.columns(), ['Plan', 'Build', 'Review', 'Needs answer', 'Needs approval', 'Shipped'])
  assert.deepEqual(pg.counts(), { All: 6, Plan: 1, Build: 1, Review: 0, 'Needs answer': 1, 'Needs approval': 2, Shipped: 1 })
  const build = pg.card('A-build').textContent
  assert.match(build, /PROJ-77!12follow-up 2/)
  assert.equal(pg.find(pg.card('A-build'), (n) => n.tag === 'svg' && n.parent && pg.cls(n.parent, 'ico')).length, 2) // a Lucide rotate-ccw on the repairs tag and on the repaired chip
  assert.match(build, /R1Code2CrossR2Code/) // the chips; the criteria are the meter, not a line of text
  assert.doesNotMatch(build, /criteria/)
  assert.match(build, /T1 Implement · Sonnet 5\.5/) // the live line
  assert.match(pg.card('A-answer').textContent, /Needs your answer · Answer 2 questions/)
  assert.match(pg.card('A-answer').textContent, new RegExp(`since ${hhmm(NOW - 5e3)}`))
  assert.match(pg.card('A-ship').textContent, /Only needs a yes · Mark !67 ready\?/)
  assert.match(pg.card('A-done').textContent, /✅ DONE/)
  assert.match(pg.updated.textContent, new RegExp(`Updated ${hhmm(NOW)}`))
  assert.equal(pg.status.textContent, '')
})

test('flow board: every card says what the run is about, right under its name', async () => {
  const pg = await open()
  for (const r of RUNS) assert.deepEqual(pg.find(pg.card(r.id), (n) => pg.cls(n, 'title')).map((n) => n.textContent), [r.title])
  assert.match(pg.card('A-plan').textContent, /^Work 3Title of planShop/)
})

test('flow board: the run id is only the card tooltip, never card text; a waiting card is marked by kind', async () => {
  const pg = await open()
  for (const r of RUNS) {
    assert.equal(pg.card(r.id).attrs.title, r.id)
    assert.ok(!pg.card(r.id).textContent.includes(r.id), `${r.id} is visible on its card`)
  }
  assert.ok(pg.cls(pg.card('A-answer'), 'wait-answer') && pg.cls(pg.card('A-ship'), 'wait-yes'))
  assert.ok(pg.cls(pg.card('A-build'), 'working') && !pg.cls(pg.card('A-done'), 'working'))
})

test('page: the flow board look is dark with the mock palette; native controls and focus rings follow it', () => {
  assert.match(PAGE, /color-scheme: dark/)
  for (const c of ['#0b0b0d', '#131316', '#18181c', '#232328', '#2e2e35', '#ededef', '#a1a1aa', '#6b6b74', '#8b5cf6', '#f5a524', '#5eead4', '#2dd4bf', '#22c55e', '#ef4444']) assert.ok(PAGE.includes(c), c)
  assert.match(PAGE, /:focus-visible \{ outline: 2px solid/)
  assert.match(PAGE, /option \{ background: var\(--s2\)/)
  assert.match(PAGE, /\.dot\.run \{[^}]*animation: ring/) // the working pulse; the reduced-motion rule above turns it off
})

test('flow board: a filter shows only its column; the counts stay', async () => {
  const pg = await open()
  pg.filterBtn('Needs approval').fire('click')
  assert.deepEqual(pg.columns(), ['Needs approval'])
  assert.equal(pg.filterBtn('Needs approval').attrs['aria-pressed'], 'true')
  assert.equal(pg.filterBtn('All').attrs['aria-pressed'], 'false')
  assert.equal(pg.counts().All, 6)
  pg.filterBtn('All').fire('click')
  assert.equal(pg.columns().length, 6)
})

test('project picker and search narrow every count; no match is zero everywhere; Esc clears the search', async () => {
  const pg = await open()
  assert.deepEqual(pg.project.children.map((o) => o.textContent), ['All projects', 'Booking App', 'Shop'])
  pg.project.value = 'Booking App'
  pg.project.fire('change')
  assert.deepEqual(pg.counts(), { All: 3, Plan: 0, Build: 0, Review: 0, 'Needs answer': 1, 'Needs approval': 2, Shipped: 0 })
  pg.search.value = 'proj-112'
  pg.search.fire('input')
  assert.equal(pg.counts().All, 1)
  pg.search.value = 'zzz'
  pg.search.fire('input')
  assert.deepEqual(pg.counts(), { All: 0, Plan: 0, Build: 0, Review: 0, 'Needs answer': 0, 'Needs approval': 0, Shipped: 0 })
  assert.equal(pg.card('A-ship'), undefined)
  assert.match(pg.board.textContent, /No run matches/)
  pg.key({ key: 'Escape' })
  assert.equal(pg.search.value, '')
  assert.equal(pg.counts().All, 3) // the project still narrows
  pg.project.value = ''
  pg.project.fire('change')
  pg.search.value = 'review'
  pg.search.fire('input')
  assert.equal(pg.counts().All, 1)
})

test('"/" focuses the search unless you are typing; Esc closes the panel once the search is empty', async () => {
  const pg = await open()
  const slash = pg.key({ key: '/' })
  assert.equal(slash.prevented, true)
  assert.equal(pg.doc.activeElement, pg.search)
  assert.equal(pg.key({ key: '/', target: { tagName: 'INPUT' } }).prevented, false)
  assert.equal(pg.key({ key: '/', ctrlKey: true }).prevented, false)
  pg.card('A-ship').fire('click')
  pg.search.value = 'ship'
  pg.search.fire('input')
  pg.key({ key: 'Escape' }) // clears the search, panel stays
  assert.equal(pg.search.value, '')
  assert.equal(pg.panel.getAttribute('hidden'), undefined)
  pg.key({ key: 'Escape' })
  assert.equal(pg.panel.getAttribute('hidden'), '')
  assert.deepEqual(pg.panel.children, [])
})

const tabOf = (pg, label) => pg.find(pg.panel, (n) => n.attrs.role === 'tab' && n.textContent === label)[0].fire('click')
const tabs = (pg) => pg.find(pg.panel, (n) => n.attrs.role === 'tab').map((t) => [t.textContent, t.attrs['aria-selected']])
const selected = (pg) => tabs(pg).find(([, s]) => s === 'true')[0]

test('panel: the ask on top, then the six tabs; a run waiting to ship opens on Ship', async () => {
  const pg = await open()
  pg.card('A-ship').fire('click')
  const kids = pg.panel.children.map((c) => c.attrs.class ?? c.tag)
  assert.ok(kids.indexOf('ask') > -1 && kids.indexOf('ask') < kids.indexOf('tabs'), kids.join())
  assert.deepEqual(tabs(pg).map(([t]) => t), ['Tokens', 'To-do', 'Timeline', 'Files', 'Review', 'Ship'])
  assert.equal(selected(pg), 'Ship')
  const ask = pg.find(pg.panel, (n) => pg.cls(n, 'ask'))[0]
  assert.match(ask.textContent, /Only needs a yes.*Mark !67 ready\?/)
  assert.equal(pg.find(ask, (n) => n.tag === 'pre')[0].textContent, YES.message)
  const body = pg.find(pg.panel, (n) => n.attrs.role === 'tabpanel')[0].textContent
  for (const want of ['PROJ-112: fix login', 'Reviewer: sam', 'Real test: 6 pass · 0 fail · 0 not run', 'Prepared by Ardhan.', ' Local path in the proof', 'abc123 fix login', 'a.js | 2 +-']) assert.ok(body.includes(want), want)
  const hrefs = pg.find(pg.panel, (n) => n.tag === 'a').map((a) => a.attrs.href)
  assert.ok(hrefs.includes('/proof/A-ship/index.html') && hrefs.includes('https://git.example.test/m/a/-/merge_requests/67'))
  assert.equal(pg.card('A-ship').attrs['aria-pressed'], 'true')
})

test('panel: a review draft opens on Review with verdict and counts; other runs open on Tokens and every tab renders', async () => {
  const pg = await open()
  pg.card('A-review-64').fire('click')
  assert.equal(selected(pg), 'Review')
  const body = () => pg.find(pg.panel, (n) => n.attrs.role === 'tabpanel')[0]
  const tab = (label) => { pg.find(pg.panel, (n) => n.attrs.role === 'tab' && n.textContent === label)[0].fire('click'); return body().textContent }
  assert.match(body().textContent, /Verdict: approve · B 0 · H 1 · M 2/)
  assert.equal(pg.find(body(), (n) => n.tag === 'h3')[0].textContent, 'Review of !64')
  pg.card('A-build').fire('click')
  assert.equal(selected(pg), 'Tokens')
  assert.match(body().textContent, /No tokens recorded yet\./)
  tab('To-do')
  assert.match(body().textContent, /T1 Boardmerged.*T2 Pagerunning/)
  // a task has the same status icon as a chip: circle-check when merged, a spinning loader while it runs, with an aria-label; no glyph
  const boxes = pg.find(pg.find(body(), (n) => n.attrs['aria-label'] === 'Tasks')[0], (n) => n.tag === 'span' && pg.cls(n, 'si'))
  assert.deepEqual(boxes.map((b) => [b.attrs.class, b.attrs['aria-label'], b.textContent, b.children[0].tag]), [['si s-merged', 'merged', '', 'svg'], ['si s-running', 'running', '', 'svg']])
  assert.doesNotMatch(body().textContent, /[✔↻]/)
  assert.match(tab('Timeline'), /Review \(round 2\)/)
  assert.match(tab('Files'), /src\/a\.js 12 lines/)
  assert.match(tab('Review'), /R1.*Code2.*3\/4 criteria \(open: AC2\).*R2.*Code/)
  assert.match(tab('Ship'), /Nothing to ship yet\./)
  pg.card('A-plan').fire('click')
  assert.match(tab('Timeline'), /No steps yet\./)
  assert.match(tab('To-do'), /No tasks or acceptance criteria/)
})

test('panel: an answer run shows every question in full and the numbered blank message', async () => {
  const pg = await open()
  pg.card('A-answer').fire('click')
  const lis = pg.find(pg.panel, (n) => pg.cls(n, 'ask'))[0]
  assert.deepEqual(pg.find(lis, (n) => n.tag === 'li').map((l) => l.textContent), ANSWER.questions)
  assert.match(lis.textContent, /Needs your answer/)
  assert.equal(pg.find(lis, (n) => n.tag === 'pre')[0].textContent, 'Ardhan, my answers for PROJ-109 (A-answer):\n1. \n2. ')
})

test('panel: clicking the open card, or Close, closes it', async () => {
  const pg = await open()
  pg.card('A-ship').fire('click')
  pg.card('A-ship').fire('click')
  assert.equal(pg.panel.getAttribute('hidden'), '')
  pg.card('A-ship').fire('click')
  pg.find(pg.panel, (n) => pg.cls(n, 'close'))[0].fire('click')
  assert.equal(pg.panel.getAttribute('hidden'), '')
})

test('markdown: headings, lists, tables, code, details, entities and images come from DOM and text nodes', async () => {
  const pg = await open()
  pg.card('A-ship').fire('click')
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
  pg.card('A-ship').fire('click')
  const imgs = pg.find(pg.panel, (n) => n.tag === 'img')
  assert.deepEqual(imgs.map((i) => [i.attrs.src, i.attrs.alt]), [['/proof/A-ship/shot.png', 'shot']])
  const links = pg.find(pg.panel, (n) => n.tag === 'a')
  const gone = links.find((a) => a.textContent === ' gone')
  assert.equal(gone.attrs.href, 'https://git.example.test/m/a/uploads/bb/gone.png') // no local file: a link into the run's forge project, not an <img>
  assert.equal(imgs.length, 1)
  assert.equal(links.find((a) => a.textContent === ' out').attrs.href, 'https://evil.example/p.png') // the page may not load it
  assert.equal(links.find((a) => a.textContent === ' up').attrs.href, undefined) // `..` in a /proof/ path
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
  pg.card('A-ship').fire('click')
  const imgs = pg.find(pg.panel, (n) => n.tag === 'img')
  assert.deepEqual(imgs.map((i) => [i.attrs.src, i.attrs.alt]), [['/proof/A-ship/head-587f3c7/ok.png', 'ok'], ['/proof/A-ship/shots/my shot.png', 'spaced']])
  assert.doesNotMatch(pg.panel.textContent, /!\[|\]\(/) // no raw markup left over
  const lost = pg.find(pg.panel, (n) => n.tag === 'a' && n.textContent === ' lost')[0]
  assert.equal(lost.attrs.href, 'https://git.example.test/m/a/uploads/cc/lost.png') // a usable https link, no <img>
})

test('markdown: an /uploads/ link never gets an href from a path with `..`, a non-https MR, or no MR', async () => {
  const body = '![a](/uploads/x/../../api/board)\n![b](/uploads/x/%2e%2e/y.png)\n![c](/uploads/ok/y.png)'
  const show = async (run) => {
    const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [run] }) })
    pg.card('A-ship').fire('click')
    return pg.find(pg.panel, (n) => n.tag === 'a' && pg.find(n, (k) => pg.cls(k, 'ico')).length).map((a) => a.attrs.href)
  }
  assert.deepEqual(await show({ ...RUNS[3], preview: { ...SHIP.preview, body } }), [undefined, undefined, 'https://git.example.test/m/a/uploads/ok/y.png'])
  assert.deepEqual(await show({ ...RUNS[3], preview: { ...SHIP.preview, mr: 'http://git.example.test/m/a/-/merge_requests/67', body } }), [undefined, undefined, undefined])
  assert.deepEqual(await show({ ...RUNS[3], preview: { ...SHIP.preview, mr: null, body } }), [undefined, undefined, undefined])
})

test('panel: a READY run with no preview (before the engine prepared them, or preparation failed) still opens on Ship, with the fallback; a review run waiting opens on Review', async () => {
  const bare = { ...RUNS[3], preview: undefined, images: undefined }
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs: [bare, { ...RUNS[4], draft: undefined }] }) })
  pg.card('A-ship').fire('click')
  assert.equal(selected(pg), 'Ship')
  assert.match(pg.find(pg.panel, (n) => n.attrs.role === 'tabpanel')[0].textContent, /No preview prepared yet: ask Ardhan to show the preview first\./)
  pg.card('A-review-64').fire('click')
  assert.equal(selected(pg), 'Review')
})

test('page: data is text, never markup', async () => {
  const bad = mk('A-x', { name: 'Fix <b>login</b>', live: '<img src=x>' })
  const pg = runPage({ fetchImpl: ok({ ...BOARD, runs: [bad] }) })
  await tick()
  assert.match(pg.board.textContent, /Fix <b>login<\/b>/)
  assert.deepEqual(pg.find(pg.board, (n) => n.tag === 'b' || n.tag === 'img'), [])
})

test('copy: the clipboard when there is one, else a hidden textarea; a failed copy says so', async () => {
  const written = []
  const pg = await open({ clipboard: { writeText: async (t) => { written.push(t) } } })
  pg.card('A-ship').fire('click')
  const note = () => pg.find(pg.panel, (n) => pg.cls(n, 'copied'))[0]
  const press = async () => { pg.find(pg.panel, (n) => pg.cls(n, 'copy'))[0].fire('click'); await tick() }
  await press()
  assert.deepEqual(written, [YES.message])
  assert.equal(note().textContent, ' Copied')
  assert.equal(pg.find(note(), (n) => n.tag === 'svg').length, 1) // a Lucide check
  assert.deepEqual(pg.copied, [])
  pg.timers.findLast((t) => t.ms === 4000).fn() // the note clears itself
  assert.equal(note().textContent, '')

  const none = await open()
  none.card('A-ship').fire('click')
  none.find(none.panel, (n) => none.cls(n, 'copy'))[0].fire('click')
  await tick()
  assert.deepEqual(none.copied, [{ c: 'copy', text: YES.message, selected: true }])
  assert.deepEqual(none.doc.body.children, []) // the textarea is gone again
  assert.equal(none.find(none.panel, (n) => none.cls(n, 'copied'))[0].textContent, ' Copied')

  const rejects = await open({ clipboard: { writeText: async () => { throw new Error('denied') } } })
  rejects.card('A-ship').fire('click')
  rejects.find(rejects.panel, (n) => rejects.cls(n, 'copy'))[0].fire('click')
  await tick()
  assert.equal(rejects.copied.length, 1) // fell back

  const fails = await open({ execCommand: () => false })
  fails.card('A-ship').fire('click')
  fails.find(fails.panel, (n) => fails.cls(n, 'copy'))[0].fire('click')
  await tick()
  assert.match(fails.find(fails.panel, (n) => fails.cls(n, 'copied'))[0].textContent, /Could not copy/)
  assert.deepEqual(fails.doc.body.children, [])
})

test('polling: every 3 s; a failed fetch shows "not reachable" and keeps retrying; recovers; an HTTP error counts', async () => {
  let fail = true
  const pg = runPage({ fetchImpl: async () => { if (fail) throw new Error('down'); return { ok: true, json: async () => BOARD } } })
  await tick()
  assert.equal(pg.status.textContent, 'Ardhan board is not reachable')
  assert.deepEqual(pg.board.children, [])
  assert.equal(pg.timers.length, 1)
  assert.equal(pg.timers[0].ms, 3000)
  fail = false
  pg.timers[0].fn()
  await tick()
  assert.equal(pg.status.textContent, '')
  assert.equal(pg.columns().length, 6)
  assert.equal(pg.timers.length, 2)
  fail = true
  pg.timers[1].fn()
  await tick()
  assert.equal(pg.status.textContent, 'Ardhan board is not reachable')
  assert.equal(pg.columns().length, 6) // the last board stays, with the warning above it
  for (const f of [async () => ({ ok: false, status: 500 }), ok({ at: NOW }), ok(null)]) {
    const bad = runPage({ fetchImpl: f })
    await tick()
    assert.equal(bad.status.textContent, 'Ardhan board is not reachable')
  }
})

test('polling: a board that cannot be drawn says so and the next good one recovers', async () => {
  let b = { ...BOARD, runs: [null] }
  const pg = runPage({ fetchImpl: async () => ({ ok: true, json: async () => b }) })
  await tick()
  assert.equal(pg.status.textContent, 'Ardhan board could not draw this update')
  b = BOARD
  pg.timers[0].fn()
  await tick()
  assert.equal(pg.status.textContent, '')
  assert.equal(pg.columns().length, 6)
})

test('polling: nothing running shows the one line; the same data does not redraw the board or the open panel', async () => {
  const empty = runPage({ fetchImpl: ok({ at: NOW, runs: [] }) })
  await tick()
  assert.equal(empty.board.textContent, 'Nothing running. A plain request in chat is enough: /ardhan run <goal or ticket ref>. It starts when nothing is open (assumptions come with their sources), else it asks you first.')

  const pg = await open()
  pg.card('A-ship').fire('click')
  const [col, panelKid] = [pg.board.children[0], pg.panel.children[0]]
  pg.timers.at(-1).fn()
  await tick()
  assert.equal(pg.board.children[0], col)
  assert.equal(pg.panel.children[0], panelKid) // a <details> the user opened stays open
})

test('polling: a changed run redraws the panel; a run that is gone closes it; a project that is gone resets the picker', async () => {
  let runs = RUNS
  const pg = runPage({ fetchImpl: async () => ({ ok: true, json: async () => ({ at: NOW, runs }) }) })
  await tick()
  pg.card('A-ship').fire('click')
  pg.project.value = 'Booking App'
  pg.project.fire('change')
  const before = pg.panel.children[0]
  runs = RUNS.map((r) => (r.id === 'A-ship' ? { ...r, wait: { ...YES, message: 'new message' } } : r))
  pg.timers.at(-1).fn()
  await tick()
  assert.notEqual(pg.panel.children[0], before)
  assert.match(pg.panel.textContent, /new message/)
  runs = RUNS.filter((r) => r.id !== 'A-ship' && r.project !== 'Booking App')
  pg.timers.at(-1).fn()
  await tick()
  assert.equal(pg.panel.getAttribute('hidden'), '')
  assert.equal(pg.project.value, '')
  assert.equal(pg.counts().All, runs.length)
})

// ---- the approved card look (AC6) ----
const chipOf = (lane, label, state, open = 0, over = {}) => ({ lane, label, state, open, ...over })
const CRIT = (states) => states.map(([id, state, round]) => ({ id, text: `Text of ${id}`, state, ...(round && { round }) }))
const LOOK = mk('A-look', {
  name: 'PROJ-9', stage: 'review', column: 'review',
  rounds: [{ round: 1, chips: [chipOf('test', 'Test', 'running'), chipOf('code', 'Code', 'pass'), chipOf('sec', 'Security', 'fail', 3), chipOf('ux', 'UX', 'waiting'), chipOf('ui', 'UI', 'skipped')], criteria: null }],
  criteria: CRIT([['AC1', 'met', 1], ['AC2', 'open', 1], ['AC3', 'todo'], ['AC4', 'todo'], ['AC5', 'todo']]),
})
const NEW = mk('A-new', { name: 'PROJ-10', stage: 'implement', column: 'build', criteria: CRIT([['AC1', 'todo'], ['AC2', 'todo'], ['AC3', 'todo']]) })
const board = (...runs) => ({ ...BOARD, runs })
const kids = (pg, root, c) => pg.find(root, (n) => pg.cls(n, c))

test('card: a chip icon is a Lucide circle icon in the state colour: spinning loader, green check, red cross with the count, grey dashed, dim minus; each has an aria-label', async () => {
  const pg = await open({ fetchImpl: ok(board(LOOK)) })
  const chips = kids(pg, pg.card('A-look'), 'chip')
  const by = (label) => chips.find((c) => c.textContent.includes(label))
  const icon = (c) => pg.find(c, (n) => pg.cls(n, 'si'))[0]
  assert.deepEqual(chips.map((c) => c.attrs.class), ['chip chip-running', 'chip chip-pass', 'chip chip-fail', 'chip chip-waiting', 'chip chip-skipped'])
  assert.deepEqual(chips.map((c) => icon(c).attrs['aria-label']), ['running', 'pass', 'fail', 'waiting', 'skipped'])
  // one inline SVG per icon (no text glyph, no request), drawn with the state's Lucide shapes
  const svg = (c) => icon(c).children[0]
  assert.deepEqual(chips.map((c) => [svg(c).tag, svg(c).ns, svg(c).attrs.viewBox, svg(c).attrs['aria-hidden']]), chips.map(() => ['svg', 'http://www.w3.org/2000/svg', '0 0 24 24', 'true']))
  assert.deepEqual(chips.map((c) => svg(c).children.map((n) => n.tag).join('+')), ['path', 'circle+path', 'circle+path+path', Array(8).fill('path').join('+'), 'circle+path'])
  assert.equal(svg(by('Code')).children[1].attrs.d, 'm16 9-5.5 5.5L8 12') // lucide circle-check
  assert.deepEqual(chips.map((c) => icon(c).textContent), ['', '', '', '', ''])
  assert.equal(by('Security').textContent, 'Security3') // the blocking count
  assert.match(PAGE, /\.si\.s-running \{[^}]*animation: spin/) // the running loader spins
  assert.match(PAGE, /\.si \{ width: 13px; height: 13px;/) // one icon box for every state
  assert.match(PAGE, /\.ico svg, \.si svg \{[^}]*stroke: currentColor/)
  assert.match(PAGE, /\.si\.s-pass, [^{]*\{ color: var\(--ok\)/)
  assert.match(PAGE, /\.si\.s-fail, [^{]*\{ color: var\(--bad\)/)
  assert.doesNotMatch(PAGE, /\.si\.s-[^{]*\{[^}]*(background|border|width)/) // no state changes the icon's size or fills it
  // the chips sit in a flex row: as inline boxes they sat on the text baseline, and the glyph-less running ring raised its chip
  assert.match(PAGE, /\.round, \.card > \.round \{ display: flex;[^}]*align-items: center/)
})

test('card: an unknown chip state is a waiting ring, never a failure', async () => {
  const run = { ...LOOK, rounds: [{ round: 1, chips: [chipOf('code', 'Code', 'weird')], criteria: null }] }
  const pg = await open({ fetchImpl: ok(board(run)) })
  assert.equal(kids(pg, pg.card('A-look'), 'chip')[0].attrs.class, 'chip chip-waiting')
})

test('card: five stage pips on every card, filled up to the stage, with an aria-label', async () => {
  const pg = await open()
  for (const r of RUNS) {
    const pips = kids(pg, pg.card(r.id), 'pips')
    assert.equal(pips.length, 1, r.id)
    assert.equal(pips[0].children.length, 5, r.id)
    assert.match(pips[0].attrs['aria-label'], /^Stage \d of 5: \w+$/, r.id)
  }
  const on = (id) => pg.card(id).children.find((c) => pg.cls(c, 'pips')).children.map((i) => i.attrs.class ?? '')
  assert.deepEqual(on('A-build'), ['on', 'on cur', '', '', '']) // stage implement
  assert.deepEqual(on('A-done'), ['on', 'on', 'on', 'on', 'on'])
  // a blocked or paused run stands in the work: a current pip, labelled with why, red when blocked and teal when paused
  const stuck = await open({ fetchImpl: ok(board(
    mk('A-b', { stage: 'blocked', column: 'answer', wait: { ...ANSWER, kind: 'answer' } }),
    mk('A-p', { stage: 'paused', column: 'approve', wait: { ...YES, kind: 'yes' } }),
    mk('A-pr', { stage: 'paused', column: 'approve', wait: { ...YES, kind: 'yes' }, rounds: LOOK.rounds }))) })
  const pipsOf = (id) => stuck.card(id).children.find((c) => stuck.cls(c, 'pips'))
  assert.deepEqual(pipsOf('A-b').children.map((i) => i.attrs.class ?? ''), ['on', 'on cur', '', '', ''])
  assert.equal(pipsOf('A-b').attrs['aria-label'], 'Stage 2 of 5: Build (blocked)')
  assert.match(stuck.card('A-b').attrs.class, /\bblocked\b/)
  assert.equal(pipsOf('A-p').attrs['aria-label'], 'Stage 2 of 5: Build (paused)')
  assert.equal(pipsOf('A-pr').attrs['aria-label'], 'Stage 3 of 5: Review (paused)') // it had reached a review round
  assert.match(stuck.card('A-p').attrs.class, /wait-yes/)
  assert.match(PAGE, /\.card\.blocked \.pips i\.cur \{ background: var\(--bad\)/)
  assert.match(PAGE, /\.wait-yes \.pips i\.cur \{ background: var\(--yes\)/)
  assert.match(PAGE, /animation: sweep 1\.4s linear infinite/)
  assert.match(PAGE, /\.si\.s-running \{ color: var\(--ac2\); animation: spin \.9s linear infinite/)
  const unknown = await open({ fetchImpl: ok(board(mk('A-u', { stage: 'weird', column: 'build' }))) })
  assert.deepEqual(unknown.card('A-u').children.find((c) => unknown.cls(c, 'pips')).children.map((i) => i.attrs.class ?? ''), ['', '', '', '', ''])
  assert.equal(kids(unknown, unknown.card('A-u'), 'pips')[0].attrs['aria-label'], 'Stage: weird')
})

test('card: the criteria meter is one box per criterion (grey, green, amber) and met/total; no "x/y criteria" text', async () => {
  const pg = await open({ fetchImpl: ok(board(LOOK, NEW, mk('A-none'))) })
  const meter = kids(pg, pg.card('A-look'), 'acm')[0]
  const icons = (m) => pg.find(m, (n) => pg.cls(n, 'si')).map((i) => i.attrs.class)
  assert.deepEqual(icons(meter), ['si s-met', 'si s-open', 'si s-todo', 'si s-todo', 'si s-todo']) // circle-check, circle-alert, empty circle
  assert.equal(kids(pg, meter, 'acn')[0].textContent, '1/5')
  assert.equal(meter.attrs['aria-label'], 'Acceptance criteria: 1 of 5 met')
  const fresh = kids(pg, pg.card('A-new'), 'acm')[0]
  assert.deepEqual(icons(fresh), ['si s-todo', 'si s-todo', 'si s-todo'])
  assert.equal(kids(pg, fresh, 'acn')[0].textContent, '0/3')
  assert.deepEqual(kids(pg, pg.card('A-none'), 'acm'), []) // a run with no criteria has no meter
  assert.doesNotMatch(pg.card('A-look').textContent, /criteria/)
})

test('To-do: Acceptance criteria with met/total, a bar and one row each: mark, bold id, text, hint; team tasks follow', async () => {
  const run = { ...LOOK, tasks: [{ id: 'T1', state: 'running', title: 'Page' }] }
  const pg = await open({ fetchImpl: ok(board(run)) })
  pg.card('A-look').fire('click')
  tabOf(pg, 'To-do')
  const body = pg.find(pg.panel, (n) => n.attrs.role === 'tabpanel')[0]
  const head = kids(pg, body, 'todohead')[0]
  assert.equal(head.textContent, 'Acceptance criteria1/5')
  const bar = kids(pg, body, 'prog')[0]
  assert.deepEqual([bar.attrs['aria-valuenow'], bar.attrs['aria-valuemax'], bar.children[0].attrs.style], ['1', '5', 'width:20%'])
  const rows = pg.find(body, (n) => n.tag === 'li' && /crit-(met|open|todo)/.test(n.attrs.class))
  assert.equal(rows.length, 5)
  const mark = (row) => kids(pg, row, 'si')[0]
  assert.deepEqual(rows.map((r) => mark(r).attrs.class), ['si s-met', 'si s-open', 'si s-todo', 'si s-todo', 'si s-todo'])
  assert.deepEqual(rows.map((r) => mark(r).textContent), ['', '', '', '', '']) // an icon, not a glyph
  assert.deepEqual(rows.map((r) => mark(r).attrs['aria-label']), ['met', 'open', 'not checked yet', 'not checked yet', 'not checked yet'])
  assert.deepEqual(rows.map((r) => kids(pg, r, 'hint')[0].textContent), ['met · R1', 'open after R1', 'not checked yet', 'not checked yet', 'not checked yet'])
  assert.deepEqual(rows.map((r) => pg.find(r, (n) => n.tag === 'b')[0].textContent), ['AC1', 'AC2', 'AC3', 'AC4', 'AC5'])
  assert.equal(kids(pg, rows[1], 'cb')[0].textContent, 'AC2 Text of AC2')
  assert.match(body.textContent, /Text of AC5.*not checked yet.*T1 Page.*running/) // the tasks come after the criteria
  // settled (ready, ship, done) states have no round: the hint is plain
  const settled = await open({ fetchImpl: ok(board({ ...LOOK, criteria: CRIT([['AC1', 'met'], ['AC2', 'open']]) })) })
  settled.card('A-look').fire('click')
  tabOf(settled, 'To-do')
  assert.deepEqual(kids(settled, settled.panel, 'hint').map((h) => h.textContent), ['met', 'open'])
})

test('page: no ▶ is drawn anywhere, in the cards or in any tab', async () => {
  assert.ok(!PAGE.includes('▶'))
  const pg = await open({ fetchImpl: ok(board(LOOK, { ...RUNS[1], steps: [{ key: 'tester', label: 'Tester', state: 'running', startedAt: NOW - 60e3 }] })) })
  pg.card('A-build').fire('click')
  const seenTabs = [pg.board.textContent]
  for (const label of ['Tokens', 'To-do', 'Timeline', 'Files', 'Review', 'Ship']) {
    pg.find(pg.panel, (n) => n.attrs.role === 'tab' && n.textContent === label)[0].fire('click')
    seenTabs.push(pg.panel.textContent)
    if (label === 'Timeline') assert.equal(pg.find(pg.panel, (n) => pg.cls(n, 's-running') && n.attrs['aria-label'] === 'running').length, 1) // its running step spins
  }
  assert.match(seenTabs[3], /Tester/) // the Timeline's running step
  assert.ok(!seenTabs.join('').includes('▶'))
})

// ---- one-shot motion only on a real change (AC7) ----
const mover = (chip, { live = 'a', stage = 'review', column = 'review', crit = 'todo' } = {}) => mk('A-m', {
  stage, column, live, rounds: [{ round: 1, chips: [chipOf('code', 'Code', chip)], criteria: null }], criteria: CRIT([['AC1', crit], ['AC2', 'todo']]),
})
async function stream(first, motion = 'on') {
  let runs = [first]
  const pg = runPage({ fetchImpl: async () => ({ ok: true, json: async () => ({ at: NOW, runs }) }), motion })
  await tick()
  const refresh = async (...next) => { runs = next; pg.timers.at(-1).fn(); await tick() }
  const popped = () => pg.find(pg.board, (n) => pg.cls(n, 'pop') || pg.cls(n, 'tick') || pg.cls(n, 'flash'))
  return { pg, refresh, popped }
}

test('motion: a first load and a refresh with no change add no pop, tick or flash and call no animate()', async () => {
  const { pg, refresh, popped } = await stream(mover('running'))
  assert.deepEqual(popped(), [])
  const col = pg.board.children[0]
  await refresh(mover('running'))
  assert.equal(pg.board.children[0], col) // not even redrawn
  assert.deepEqual(popped(), [])
  await refresh(mover('running', { live: 'b' })) // redrawn (the live line changed) but nothing else did
  assert.notEqual(pg.board.children[0], col)
  assert.deepEqual(popped(), [])
  assert.deepEqual(pg.animations, [])
})

test('motion: a chip dot that turns pass or fail gets pop exactly once; the next identical refresh does not', async () => {
  const { pg, refresh, popped } = await stream(mover('running'))
  await refresh(mover('pass'))
  const pops = popped()
  assert.equal(pops.length, 1)
  assert.deepEqual([pops[0].tag, pops[0].attrs.class, pops[0].attrs['aria-label']], ['span', 'si s-pass pop', 'pass']) // the icon, not the whole chip
  assert.equal(pops[0].parent.attrs.class, 'chip chip-pass')
  await refresh(mover('pass', { live: 'b' })) // rebuilt, same state: no second pop
  assert.deepEqual(popped(), [])
  assert.deepEqual(pg.animations, []) // the card did not move
  await refresh(mover('fail', { live: 'c' }))
  assert.deepEqual(popped().map((n) => [n.attrs.class, n.attrs['aria-label']]), [['si s-fail pop', 'fail']])
})

test('motion: a chip that starts running, waits or is skipped does not pop; only pass and fail do', async () => {
  const { refresh, popped } = await stream(mover('waiting'))
  for (const next of ['running', 'skipped', 'waiting', 'running']) {
    await refresh(mover(next))
    assert.deepEqual(popped(), [], next)
  }
})

test('motion: an open To-do checklist pops the box of a criterion that turns met, once, and not an open one', async () => {
  const { pg, refresh, popped } = await stream(mover('pass'))
  pg.card('A-m').fire('click')
  tabOf(pg, 'To-do')
  const boxes = () => pg.find(pg.panel, (n) => n.tag === 'span' && pg.cls(n, 'si'))
  assert.deepEqual(boxes().map((b) => b.attrs.class), ['si s-todo', 'si s-todo']) // opening the panel pops nothing
  await refresh(mover('pass', { crit: 'met' }))
  assert.deepEqual(boxes().map((b) => b.attrs.class), ['si s-met pop', 'si s-todo'])
  assert.deepEqual(popped().map((n) => n.attrs.class), ['si s-met tick']) // the card's meter box too, from the same render
  await refresh(mover('pass', { crit: 'met', live: 'x' }))
  assert.deepEqual(boxes().map((b) => b.attrs.class), ['si s-met', 'si s-todo']) // the next refresh: no second pop
  await refresh(mover('pass', { crit: 'open', live: 'y' })) // turning open is not a pop
  assert.deepEqual(boxes().map((b) => b.attrs.class), ['si s-open', 'si s-todo'])
  assert.deepEqual(popped(), [])
  const tab = pg.find(pg.panel, (n) => n.attrs.role === 'tab' && n.textContent === 'Timeline')[0]
  tab.fire('click') // a tab switch re-renders the panel with the same data: nothing pops
  pg.find(pg.panel, (n) => n.attrs.role === 'tab' && n.textContent === 'To-do')[0].fire('click')
  assert.deepEqual(boxes().map((b) => b.attrs.class), ['si s-open', 'si s-todo'])
})

test('motion: the first run after an empty board fades in; the very first load animates nothing', async () => {
  let runs = []
  const pg = runPage({ fetchImpl: async () => ({ ok: true, json: async () => ({ at: NOW, runs }) }), motion: 'on' })
  await tick()
  assert.deepEqual(pg.animations, [])
  runs = [mover('running')]
  pg.timers.at(-1).fn(); await tick()
  assert.equal(pg.animations.length, 1) // a real new run on a board that was empty
  assert.equal(pg.animations[0].el, pg.card('A-m'))
  assert.equal(pg.animations[0].frames[0].opacity, 0)
  pg.timers.at(-1).fn(); await tick()
  assert.equal(pg.animations.length, 1) // not again
  const loaded = runPage({ fetchImpl: ok(board(mover('running'))), motion: 'on' })
  await tick()
  assert.deepEqual(loaded.animations, []) // first load with runs
})

test('motion: a criterion box ticks only when its state changes', async () => {
  const { pg, refresh, popped } = await stream(mover('pass'))
  await refresh(mover('pass', { live: 'b', crit: 'met' }))
  assert.deepEqual(popped().map((n) => [n.tag, n.attrs.class]), [['span', 'si s-met tick']])
  const boxes = pg.find(pg.board, (n) => pg.cls(n, 'si') && n.parent && pg.cls(n.parent, 'acb'))
  assert.deepEqual(boxes.map((b) => b.attrs.class), ['si s-met tick', 'si s-todo'])
  await refresh(mover('pass', { live: 'c', crit: 'met' }))
  assert.deepEqual(popped(), [])
})

test('motion: a run that changes stage flashes and glides to its new column, once; a run seen for the first time does not pop its chips', async () => {
  const { pg, refresh, popped } = await stream(mover('pass'))
  await refresh(mover('pass', { stage: 'ready', column: 'approve' }))
  assert.deepEqual(popped().map((n) => n.attrs.class.split(' ').at(-1)), ['flash'])
  assert.equal(pg.animations.length, 1)
  assert.equal(pg.animations[0].opts.duration, 520)
  await refresh(mover('pass', { stage: 'ready', column: 'approve', live: 'z' }))
  assert.equal(pg.animations.length, 1)
  assert.deepEqual(popped(), [])
  const other = { ...mover('running'), id: 'A-other' }
  await refresh(mover('pass', { stage: 'ready', column: 'approve', live: 'z' }), other)
  assert.deepEqual(popped(), []) // a new run fades in (animate), its chips do not pop
  assert.equal(pg.animations.length, 2)
})

test('motion: timings and keyframes are the goal and the mock: spin .9s, sweep 1.4s, pop .45s 0.4 > 1.25 > 1', () => {
  assert.match(PAGE, /animation: spin \.9s linear infinite/)
  assert.match(PAGE, /animation: sweep 1\.4s linear infinite/)
  assert.match(PAGE, /\.si\.pop, \.si\.tick \{ animation: pop \.45s /)
  assert.match(PAGE, /@keyframes pop \{ 0% \{ transform: scale\(\.4\); \} 60% \{ transform: scale\(1\.25\); \} 100% \{ transform: scale\(1\); \} \}/)
  assert.match(PAGE, /const EASE = \{ duration: 520,/)
})

test('motion: a chip dot pops only when it was seen before and turns pass or fail from another state', async () => {
  const withChips = (...chips) => mk('A-m', { stage: 'review', column: 'review', rounds: [{ round: 1, chips: chips.map(([lane, st]) => chipOf(lane, lane, st)), criteria: null }] })
  const first = await stream(withChips(['code', 'pass']))
  assert.deepEqual(first.popped(), []) // a first load with a passed chip
  await first.refresh(withChips(['code', 'pass'], ['cross', 'pass'])) // a chip that appears already passed
  assert.deepEqual(first.popped(), [])
  await first.refresh(withChips(['code', 'running'], ['cross', 'pass'])) // pass -> running
  assert.deepEqual(first.popped(), [])
  await first.refresh(withChips(['code', 'pass'], ['cross', 'pass'])) // running -> pass
  assert.deepEqual(first.popped().map((n) => n.attrs['aria-label']), ['pass'])
  await first.refresh(withChips(['code', 'pass'], ['cross', 'fail'])) // pass -> fail
  assert.deepEqual(first.popped().map((n) => n.attrs['aria-label']), ['fail'])
})

test('motion: a criterion that is new, or new on a refresh as met, never ticks; todo to met ticks once on the meter and the To-do row', async () => {
  const withCrit = (cs, live = 'a') => mk('A-m', { stage: 'review', column: 'review', live, criteria: CRIT(cs) })
  const { pg, refresh, popped } = await stream(withCrit([['AC1', 'todo']]))
  pg.card('A-m').fire('click')
  tabOf(pg, 'To-do')
  const marks = () => pg.find(pg.panel, (n) => n.tag === 'span' && pg.cls(n, 'si')).map((b) => b.attrs.class)
  await refresh(withCrit([['AC1', 'todo'], ['AC2', 'met']], 'b')) // AC2 is added later and already met
  assert.deepEqual(popped(), [])
  assert.deepEqual(marks(), ['si s-todo', 'si s-met'])
  await refresh(withCrit([['AC1', 'met'], ['AC2', 'met']], 'c')) // AC1 todo -> met
  assert.deepEqual(popped().map((n) => n.attrs.class), ['si s-met tick'])
  assert.deepEqual(marks(), ['si s-met pop', 'si s-met'])
  await refresh(withCrit([['AC1', 'met'], ['AC2', 'met']], 'd'))
  assert.deepEqual(popped(), [])
  assert.deepEqual(marks(), ['si s-met', 'si s-met'])
  // a run that is new on the board ticks nothing even when its criteria are met
  await refresh(withCrit([['AC1', 'met'], ['AC2', 'met']], 'd'), { ...withCrit([['AC1', 'met']]), id: 'A-new' })
  assert.deepEqual(popped(), [])
})

test('motion: a card that stays in its column does not glide when its position moves; one that changes column does', async () => {
  const a = mk('A-a', { stage: 'review', column: 'review' })
  const b = mk('A-b', { stage: 'review', column: 'review', live: 'x' })
  const { pg, refresh } = await stream(a)
  await refresh(a, b)
  assert.equal(pg.animations.length, 1) // b is new: it fades in
  await refresh(mk('A-a', { stage: 'review', column: 'review', live: 'a live line that now wraps onto two lines' }), b)
  assert.equal(pg.animations.length, 1) // a's line changed, nothing moved
  await refresh(b) // a left: b moved up in the same column (fake DOM: top 50 -> 0)
  assert.equal(pg.animations.length, 1)
  await refresh({ ...b, stage: 'ready', column: 'approve' }) // b changed column: it glides
  assert.deepEqual(pg.animations.map((x) => x.el.attrs['data-run']), ['A-b', 'A-b'])
  assert.equal(pg.animations[1].opts.duration, 520)
})

test('motion: under prefers-reduced-motion nothing animates: no animate(), no pop, tick or flash class', async () => {
  const { pg, refresh, popped } = await stream(mover('running'), 'reduced')
  await refresh(mover('pass', { stage: 'ready', column: 'approve', crit: 'met' }))
  assert.deepEqual(popped(), [])
  assert.deepEqual(pg.animations, [])
  assert.match(PAGE, /@media \(prefers-reduced-motion: reduce\)[^}]*animation: none !important/) // the CSS rule stops the spin, sweep and ring
  assert.equal([...PAGE.matchAll(/\.animate\(/g)].length, 3) // two in glide(), one in grow(): both stop first when reduced()
  assert.match(PAGE, /function glide\(before\) \{\n    if \(!prev\.loaded \|\| reduced\(\)\) return/)
  assert.match(PAGE, /const seen = \(r\) => !reduced\(\) && prev\.runs\.has\(r\.id\)/) // every pop, tick and flash goes through seen()
})

// ---- usage: the Tokens tab, the Now block, the card rows and the plan pills (AC6), their motion (AC7) ----
const ag = (role, model, n, cached, status = 'done', rate = null, task = null) => ({ role, task, model, effort: 'high', new: n, cached, all: n + cached, status, rate })
const USAGE = {
  totals: { new: 400, cached: 50, all: 450 },
  rate: null,
  models: [{ id: 'claude/claude-sonnet-5-5', name: 'Sonnet 5.5', color: 'sonnet', plan: 'Claude Max', new: 300, cached: 50, all: 350, pct: 75 }, { id: 'codex/gpt-5', name: 'GPT-5', color: 'gpt', plan: 'ChatGPT Plus', new: 100, cached: 0, all: 100, pct: 25 }],
  stages: [
    { name: 'Build', new: 300, cached: 50, all: 350, models: [{ id: 'claude/claude-sonnet-5-5', name: 'Sonnet 5.5', color: 'sonnet', new: 300, cached: 50, all: 350 }], agents: [ag('implementer', 'Sonnet 5.5', 300, 50, 'done', null, 'T1')], band: { name: 'big', p25: 100, p75: 200, p95: 280, n: 11, fewer: 9 } },
    { name: 'Review', new: 100, cached: 0, all: 100, models: [{ id: 'codex/gpt-5', name: 'GPT-5', color: 'gpt', new: 100, cached: 0, all: 100 }], agents: [ag('reviewer', 'GPT-5', 100, 0, 'done'), ag('tester', 'GPT-5', 0, 0, 'running')], band: null },
  ],
  band: { name: 'normal', p25: 200, p75: 500, p95: 900, n: 12, fewer: 7 },
}
const row = (label, verb, target, over = {}) => ({ label, startedAt: NOW - 90e3, model: 'Sonnet 5.5', effort: 'high', rate: 1500, verb, target, ...over })
const NOW_ROWS = [row('T1 Review', 'running', 'curl', { startedAt: NOW - 120e3 }), row('Tester', 'reading', 'src/a.js', { rate: null, effort: 'default' }), row('T2 Implement', 'engine check', 'Implement', { model: null, effort: null, rate: null })]
const live = (over = {}) => mk('A-live', { usage: USAGE, now: NOW_ROWS, live: '▶ NOW  T1 Review', ...over })
const board2 = (runs, extra = {}) => ({ at: NOW, needsYou: [], running: [], recent: [], runs, ...extra })
const texts = (pg, root, c) => pg.find(root, (n) => pg.cls(n, c)).map((n) => n.textContent)
const body = (pg) => pg.find(pg.panel, (n) => n.attrs.role === 'tabpanel')[0]
const segBtn = (pg, label) => pg.find(pg.panel, (n) => n.tag === 'button' && n.textContent === label)[0]

test('tokens tab: the first tab, open by default; New shows total, band chip, scale and the rank line; models and stages in order', async () => {
  const pg = await open({ fetchImpl: ok(board2([live({ now: [] })])) })
  pg.card('A-live').fire('click')
  assert.equal(selected(pg), 'Tokens')
  const b = body(pg)
  assert.deepEqual([texts(pg, b, 'big'), texts(pg, b, 'unit')], [['400'], ['new tokens']])
  assert.deepEqual(texts(pg, b, 'band'), ['Normal', 'Big', 'No baseline']) // the run, then Build and Review (fewer than 10 runs used it)
  assert.deepEqual(texts(pg, b, 'ticks')[0], 'Normal 200Big 500Over 900')
  assert.deepEqual(texts(pg, b, 'why'), ['So far: more than 58% of your 12 finished runs used fewer new tokens']) // the tester is still running
  assert.deepEqual(texts(pg, b, 'legend')[0], 'Sonnet 5.5Claude Max30075%GPT-5ChatGPT Plus10025%')
  assert.deepEqual(pg.find(b, (n) => pg.cls(n, 'srow')).map((n) => n.textContent), ['Build30075%Big', 'Review10025%No baseline'])
  assert.match(texts(pg, b, 'sides')[0], /\+ 50 cached reads.*▲ –\/min · 1 agent working/) // a running agent with no live count: a dash
  const needle = pg.find(b, (n) => pg.cls(n, 'needle'))[0]
  assert.equal(needle.attrs.style, 'left:29.62962962962963%') // 400 of the scale's 1350 (1.5 × p95)
})

test('tokens tab: a finished run says "More than N%", no "So far"; a run with no band shows no scale', async () => {
  const done = live({ now: [], stage: 'done', column: 'done', usage: { ...USAGE, stages: USAGE.stages.map((s) => ({ ...s, agents: s.agents.map((a) => ({ ...a, status: 'done' })) })) } })
  const pg = await open({ fetchImpl: ok(board2([done, mk('A-nb', { usage: { ...USAGE, band: null } })])) })
  pg.card('A-live').fire('click')
  assert.deepEqual(texts(pg, body(pg), 'why'), ['More than 58% of your 12 finished runs used fewer new tokens'])
  pg.card('A-nb').fire('click')
  assert.deepEqual([texts(pg, body(pg), 'why'), texts(pg, body(pg), 'band')[0]], [[], 'No baseline'])
})

test('tokens tab: Cached and All show no band, no scale and no rank line; the toggle changes every number', async () => {
  const pg = await open({ fetchImpl: ok(board2([live({ now: [] })])) })
  pg.card('A-live').fire('click')
  assert.deepEqual(pg.find(pg.panel, (n) => n.tag === 'button' && n.parent && pg.cls(n.parent, 'seg')).map((n) => [n.textContent, n.attrs['aria-pressed']]), [['New', 'true'], ['Cached', 'false'], ['All', 'false']])
  segBtn(pg, 'Cached').fire('click')
  let b = body(pg)
  assert.deepEqual([texts(pg, b, 'big'), texts(pg, b, 'unit'), texts(pg, b, 'sides')], [['50'], ['cached tokens'], ['new: 400']])
  for (const c of ['band', 'scale', 'why', 'needle', 'rate']) assert.deepEqual(texts(pg, b, c), [], c)
  assert.deepEqual(texts(pg, b, 'legend')[0], 'Sonnet 5.5Claude Max50100%GPT-5ChatGPT Plus00%')
  segBtn(pg, 'All').fire('click')
  b = body(pg)
  assert.deepEqual([texts(pg, b, 'big'), texts(pg, b, 'unit')], [['450'], ['tokens, new + cached']])
  for (const c of ['band', 'scale', 'why']) assert.deepEqual(texts(pg, b, c), [], c)
  assert.equal(segBtn(pg, 'All').attrs['aria-pressed'], 'true')
  segBtn(pg, 'New').fire('click')
  assert.deepEqual(texts(pg, body(pg), 'big'), ['400'])
})

test('tokens tab: a stage row lists its agents on click and again hides them; a running agent with no live count shows a dash', async () => {
  const pg = await open({ fetchImpl: ok(board2([live({ now: [] })])) })
  pg.card('A-live').fire('click')
  assert.deepEqual(pg.find(pg.panel, (n) => pg.cls(n, 'agents')), [])
  const review = () => pg.find(pg.panel, (n) => n.tag === 'button' && pg.cls(n, 'srow'))[1]
  assert.equal(review().attrs['aria-expanded'], 'false')
  review().fire('click')
  assert.equal(review().attrs['aria-expanded'], 'true')
  const agents = pg.find(pg.panel, (n) => pg.cls(n, 'agents'))[0]
  assert.deepEqual(pg.find(agents, (n) => n.tag === 'li').map((n) => n.textContent), ['reviewer · GPT-5 · highdone100', 'tester · GPT-5 · highrunning▲ –/min–']) // the status and the rate are two things
  review().fire('click')
  assert.deepEqual(pg.find(pg.panel, (n) => pg.cls(n, 'agents')), [])
  pg.find(pg.panel, (n) => n.tag === 'button' && pg.cls(n, 'srow'))[0].fire('click') // Build: one agent, with its task
  assert.deepEqual(pg.find(pg.panel, (n) => pg.cls(n, 'agents'))[0].children.map((n) => n.textContent), ['implementer T1 · Sonnet 5.5 · highdone300'])
})

test('tokens tab: a run with no usage says so; only the known model colours reach a style', async () => {
  const none = await open({ fetchImpl: ok(board2([mk('A-x')])) })
  none.card('A-x').fire('click')
  assert.match(body(none).textContent, /No tokens recorded yet\./)
  const odd = { ...USAGE, models: [{ ...USAGE.models[0], color: 'red;position:fixed' }, USAGE.models[1]] }
  const pg = await open({ fetchImpl: ok(board2([live({ now: [], usage: odd })])) })
  pg.card('A-live').fire('click')
  const styles = pg.find(body(pg), (n) => n.attrs.style).map((n) => n.attrs.style).join(' ')
  assert.doesNotMatch(styles, /position/)
  assert.match(styles, /background:var\(--tx3\)/) // any other model is grey
  assert.match(styles, /background:var\(--m-gpt\)/)
})

test('now block: sits above the tabs, replaces the NOW line, one row per running step with its words', async () => {
  const pg = await open({ fetchImpl: ok(board2([live()])) })
  pg.card('A-live').fire('click')
  const kids = pg.panel.children.map((c) => c.attrs.class ?? c.tag)
  assert.ok(kids.indexOf('now') > -1 && kids.indexOf('now') < kids.indexOf('tabs'), kids.join())
  assert.doesNotMatch(pg.panel.textContent, /▶ NOW/)
  const rows = pg.find(pg.panel, (n) => pg.cls(n, 'nrow'))
  assert.equal(rows.length, 3)
  assert.equal(texts(pg, pg.panel, 'now')[0].slice(0, 12), 'Now · 3 work')
  assert.deepEqual(rows.map((r) => [texts(pg, r, 'verb')[0], pg.find(r, (n) => n.tag === 'code').map((c) => c.textContent)[0]]), [['running', 'curl'], ['reading', 'src/a.js'], ['engine check', 'Implement']])
  assert.equal(texts(pg, rows[0], 'meta')[0], 'Sonnet 5.5 · high · 2m · ▲ 1.5k/min')
  assert.equal(texts(pg, rows[1], 'meta')[0], 'Sonnet 5.5 · default · 2m · ▲ –/min') // no live count: a dash
  assert.equal(texts(pg, rows[2], 'meta')[0], '2m') // an engine check has no model and no rate
  assert.deepEqual(rows.map((r) => pg.find(r, (n) => pg.cls(n, 'dot'))[0].attrs.class), ['dot run', 'dot run', 'dot chk'])
})

test('now block: four rows at most, then "+n more"; a run with no rows keeps its one line', async () => {
  const many = Array.from({ length: 6 }, (_, i) => row(`Step ${i}`, 'editing', `src/f${i}.js`))
  const pg = await open({ fetchImpl: ok(board2([live({ now: many }), mk('A-idle', { live: 'between steps', now: [] }), mk('A-done', { stage: 'done', column: 'done', live: '✅ DONE', now: [] })])) })
  pg.card('A-live').fire('click')
  assert.equal(pg.find(pg.panel, (n) => pg.cls(n, 'nrow')).length, 4)
  assert.deepEqual(texts(pg, pg.panel, 'nowidle'), ['+2 more'])
  pg.card('A-idle').fire('click')
  assert.deepEqual(pg.find(pg.panel, (n) => pg.cls(n, 'now')), [])
  assert.match(pg.panel.textContent, /between steps/)
  pg.card('A-done').fire('click')
  assert.match(pg.panel.textContent, /✅ DONE/)
})

test('card: a running card shows two live rows and "+n more · names"; waiting and done cards are unchanged', async () => {
  const wait = mk('A-w', { stage: 'ready', column: 'approve', at: NOW - 9e3, wait: YES, now: NOW_ROWS })
  const done = mk('A-d', { stage: 'done', column: 'done', live: '✅ DONE', now: NOW_ROWS })
  const pg = await open({ fetchImpl: ok(board2([live(), wait, done])) })
  const c = pg.card('A-live')
  const rows = pg.find(c, (n) => pg.cls(n, 'lrow'))
  assert.deepEqual(rows.map((r) => r.textContent), ['T1 Review running curl2m', 'Tester reading a.js2m'])
  assert.deepEqual(texts(pg, c, 'lmore'), ['+1 more · T2 Implement'])
  assert.deepEqual(pg.find(c, (n) => pg.cls(n, 'live')), []) // the one line is replaced
  assert.match(pg.card('A-w').textContent, /Only needs a yes/)
  assert.deepEqual(pg.find(pg.card('A-w'), (n) => pg.cls(n, 'lrows')), [])
  assert.match(pg.card('A-d').textContent, /✅ DONE/)
  assert.deepEqual(pg.find(pg.card('A-d'), (n) => pg.cls(n, 'lrows')), [])
  const two = await open({ fetchImpl: ok(board2([live({ now: NOW_ROWS.slice(0, 2) })])) })
  assert.deepEqual(texts(two, two.card('A-live'), 'lmore'), []) // two rows fit
  const deep = await open({ fetchImpl: ok(board2([live({ now: [row('Tester', 'editing', 'src/deep/er/b.js')] })])) })
  assert.deepEqual(deep.find(deep.card('A-live'), (n) => pg.cls(n, 'lrow')).map((r) => r.textContent), ['Tester editing b.js2m']) // file name only on the card
})

const PLANS = [
  { name: 'Claude Max', provider: 'claude', new: 123456, runs: 3, models: [{ name: 'Opus 5', color: 'opus', new: 100000, pct: 81 }, { name: 'Sonnet 5.5', color: 'sonnet', new: 23456, pct: 19 }],
    windows: [{ name: 'five_hour', usedPercent: 17 }, { name: 'seven_day', usedPercent: 33 }], at: NOW - 20 * 3600e3 },
  { name: 'ChatGPT Plus', provider: 'codex', new: 0, runs: 0, models: [] },
]
const pills = (pg) => pg.find(pg.meter, (n) => pg.cls(n, 'pill'))

test('pills: one per plan with the 24 h new tokens and the windows; 2 h or older says how old', async () => {
  const pg = await open({ fetchImpl: ok(board2([mk('A-x')], { plans: PLANS })) })
  assert.deepEqual(pills(pg).map((b) => b.attrs['data-plan']), ['claude', 'codex'])
  assert.deepEqual(texts(pg, pills(pg)[0], 'l1'), ['Claude Max123k'])
  assert.deepEqual(texts(pg, pills(pg)[0], 'l2'), ['5-hour 17% · weekly 33% · 20 h old'])
  assert.equal(pg.find(pills(pg)[0], (n) => pg.cls(n, 'q'))[0].children[0].attrs.style, 'width:33%;background:var(--ok)') // the longest window
  assert.deepEqual(texts(pg, pills(pg)[1], 'l2'), ['plan use unknown']) // no entry
  const fresh = await open({ fetchImpl: ok(board2([mk('A-x')], { plans: [{ ...PLANS[0], at: NOW - 3600e3 }, { ...PLANS[1], windows: [{ name: 'Session', usedPercent: 85 }], at: NOW - 3 * 3600e3 }] })) })
  assert.deepEqual(texts(fresh, pills(fresh)[0], 'l2'), ['5-hour 17% · weekly 33%']) // 1 h: no age
  assert.deepEqual(texts(fresh, pills(fresh)[1], 'l2'), ['session 85% · 3 h old'])
  assert.equal(fresh.find(pills(fresh)[1], (n) => pg.cls(n, 'q'))[0].children[0].attrs.style, 'width:85%;background:var(--bad)')
})

test('pills: a click opens the popover word for word; a second click, Esc or the other pill closes or swaps it', async () => {
  const pg = await open({ fetchImpl: ok(board2([mk('A-x')], { plans: PLANS })) })
  assert.equal(pg.pop.getAttribute('hidden'), '')
  pills(pg)[0].fire('click')
  assert.equal(pg.pop.getAttribute('hidden'), undefined)
  assert.equal(pills(pg)[0].attrs['aria-expanded'], 'true')
  assert.equal(pg.pop.textContent, "Claude Max · last 24 hoursNew tokens across 3 runs, split by model. % is each model's share of this plan's total."
    + 'Opus 5100k81%Sonnet 5.523.5k19%Plan used: 17% of the 5-hour limit · 33% of the weekly limit · checked 20 h ago, may be out of date')
  pills(pg)[1].fire('click') // the other pill: no codex entry
  assert.match(pg.pop.textContent, /^ChatGPT Plus · last 24 hoursNew tokens across 0 runs.*Plan use unknown$/)
  assert.doesNotMatch(pg.pop.textContent, /checked/)
  pills(pg)[1].fire('click')
  assert.equal(pg.pop.getAttribute('hidden'), '')
  pills(pg)[0].fire('click')
  pg.key({ key: 'Escape' })
  assert.equal(pg.pop.getAttribute('hidden'), '')
  assert.equal(pills(pg)[0].attrs['aria-expanded'], 'false')
  const fresh = await open({ fetchImpl: ok(board2([mk('A-x')], { plans: [{ ...PLANS[0], at: NOW - 3600e3 }] })) })
  pills(fresh)[0].fire('click')
  assert.match(fresh.pop.textContent, /checked 1 h ago$/) // under 2 h: no warning
})

const rule = (sel) => PAGE.match(new RegExp(`\\n\\s*${sel.replace(/[.[\]]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? ''

test('pills: the popover floats under the pill that opened it, out of the flow; an outside click closes it, an inside one does not', async () => {
  const pg = await open({ fetchImpl: ok(board2([mk('A-x')], { plans: PLANS })) })
  assert.match(rule('.pw'), /position: relative/) // the anchor
  assert.match(rule('.pop'), /position: absolute[^;]*;[^]*right: 0[^]*z-index: \d+/) // right-aligned to the pill, over the cards
  assert.match(rule('.top'), /z-index: \d+/) // the header, with the popover, sits over the board
  pills(pg)[0].fire('click')
  assert.equal(pg.pop.parent.attrs.class, 'pw') // not a sibling of the board: it hangs off its own pill
  assert.equal(pills(pg)[0].parent, pg.pop.parent)
  pills(pg)[1].fire('click')
  assert.equal(pills(pg)[1].parent, pg.pop.parent) // the other pill: it moves there
  pg.doc.listeners.click[0]({ target: pg.pop.children[0] }) // inside the popover
  assert.equal(pg.pop.getAttribute('hidden'), undefined)
  pg.doc.listeners.click[0]({ target: pg.board }) // outside
  assert.equal(pg.pop.getAttribute('hidden'), '')
  assert.equal(pills(pg)[1].attrs['aria-expanded'], 'false')
})

test('tokens tab: a stage row fits the 28rem panel at 1360 px; the band column holds "No baseline"', () => {
  const px = (v) => (v.endsWith('rem') ? 16 * parseFloat(v) : parseFloat(v))
  const cols = rule('.srow').match(/grid-template-columns: ([^;]*);/)[1].split(/\s+(?![^(]*\))/)
  const gap = px(rule('.srow').match(/gap: (\d+px)/)[1])
  const fixed = cols.filter((c) => !c.startsWith('minmax')).map(px)
  const inner = 28 * 16 - 2 * 16 - 2 // the panel's width less its padding and border
  assert.ok(inner - fixed.reduce((a, b) => a + b, 0) - gap * (cols.length - 1) >= 100, 'the bar keeps 100 px')
  assert.ok(fixed.at(-1) >= 11 * (6.02 + 0.8) + 12 + 2, 'NO BASELINE: 11 mono glyphs at 10px with .08em spacing, padding and border')
  assert.match(rule('#panel'), /overflow-x: hidden/)
})

test('tokens tab: the scale ticks never overlap; equal p75 and p95 stack on a second line', async () => {
  const tops = async (band) => {
    const pg = await open({ fetchImpl: ok(board2([live({ now: [], usage: { ...USAGE, band: { name: 'normal', n: 12, fewer: 7, ...band } } })])) })
    pg.card('A-live').fire('click')
    return pg.find(pg.panel, (n) => n.tag === 'span' && n.parent && pg.cls(n.parent, 'ticks')).map((n) => n.attrs.style.match(/top:(\d+)px/)?.[1])
  }
  assert.equal(new Set(await tops({ p25: 200, p75: 500, p95: 900 })).size, 1) // far apart: one line
  const equal = await tops({ p25: 100, p75: 200, p95: 200 })
  assert.notEqual(equal[1], equal[2])
  assert.equal(new Set(equal).size, 2)
  assert.equal(new Set(await tops({ p25: 200, p75: 200, p95: 200 })).size, 3)
})

test('pills: an older server with no plans, or a malformed entry, draws no pill and never breaks the board', async () => {
  const none = await open({ fetchImpl: ok(board2([mk('A-x')])) })
  assert.deepEqual(pills(none), [])
  const bad = await open({ fetchImpl: ok(board2([mk('A-x')], { plans: [null, 7, { name: 'Odd', provider: 'x', new: 5, runs: 1, models: [] }] })) })
  assert.deepEqual(pills(bad).map((b) => b.attrs['data-plan']), ['x'])
  assert.equal(bad.status.textContent, '')
  assert.ok(bad.card('A-x'))
})

// ---- motion only on a real change (AC7) ----
async function flow(first, motion = 'on', plans) {
  let runs = [first]
  const pg = runPage({ fetchImpl: async () => ({ ok: true, json: async () => board2(runs, { plans }) }), motion })
  await tick()
  const refresh = async (...next) => { runs = next; pg.timers.at(-1).fn(); await tick() }
  const entered = () => [...pg.find(pg.board, (n) => pg.cls(n, 'enter')), ...pg.find(pg.panel, (n) => pg.cls(n, 'enter'))]
  return { pg, refresh, entered }
}

test('motion: two polls with the same JSON add no enter class and no animate(), on a card or in the Now block', async () => {
  const { pg, refresh, entered } = await flow(live())
  pg.card('A-live').fire('click')
  assert.deepEqual(entered(), []) // a first load, then opening the panel
  await refresh(live())
  await refresh(live())
  assert.deepEqual(entered(), [])
  assert.deepEqual(pg.animations, [])
})

test('motion: a new running step gets the enter class on its own row, on the card and in the Now block, and no other', async () => {
  const { pg, refresh, entered } = await flow(live({ now: NOW_ROWS.slice(0, 1) }))
  pg.card('A-live').fire('click')
  await refresh(live({ now: NOW_ROWS.slice(0, 2) }))
  const hit = entered()
  assert.deepEqual(hit.map((n) => n.attrs.class), ['lrow enter', 'nrow enter'])
  assert.ok(hit.every((n) => n.textContent.includes('Tester')))
  assert.equal(pg.find(pg.panel, (n) => pg.cls(n, 'nrow')).length, 2)
  await refresh(live({ now: NOW_ROWS.slice(0, 2).map((x) => ({ ...x, rate: 9 })) })) // redrawn with a new rate: the rows are known now, so none enters again
  assert.deepEqual(entered(), [])
  await refresh(live({ now: [NOW_ROWS[1], row('T1 Review', 'running', 'curl', { startedAt: NOW - 5e3 })] })) // the same label, started again: a new step
  assert.deepEqual(entered().map((n) => n.attrs.class), ['lrow enter', 'nrow enter'])
})

test('motion: a run that is new on the board enters as a card, its rows do not; the first load adds no class', async () => {
  const { pg, refresh, entered } = await flow(mk('A-first', { now: [] }))
  await refresh(mk('A-first', { now: [] }), live())
  assert.deepEqual(entered(), [])
  assert.equal(pg.animations.length, 1) // the new card fades in
})

test('motion: under prefers-reduced-motion nothing enters or grows: no class, no animate()', async () => {
  const { pg, refresh, entered } = await flow(live({ now: NOW_ROWS.slice(0, 1) }), 'reduced')
  pg.card('A-live').fire('click')
  await refresh(live({ now: NOW_ROWS, usage: { ...USAGE, stages: [{ ...USAGE.stages[0], new: 380 }, USAGE.stages[1]] } }))
  assert.deepEqual(entered(), [])
  assert.deepEqual(pg.animations, [])
})

test('motion: a bar grows from where it was only when its share changed; a first load, an unchanged poll and a first look grow nothing', async () => {
  const more = { ...USAGE, totals: { new: 600, cached: 50, all: 650 }, stages: [{ ...USAGE.stages[0], new: 500 }, USAGE.stages[1]], models: [{ ...USAGE.models[0], new: 500 }, USAGE.models[1]] }
  const { pg, refresh } = await flow(live({ now: [] }))
  pg.card('A-live').fire('click')
  await refresh(live({ now: [] }))
  assert.deepEqual(pg.animations, []) // nothing changed
  await refresh(live({ now: [], usage: more }))
  const grew = pg.animations.map((a) => [a.el.tag, [...a.frames].map((f) => f.width ?? f.flexGrow)])
  assert.deepEqual(grew, [['i', ['75', '83.3']], ['i', ['25', '16.7']], ['div', ['75%', '83.3%']], ['div', ['25%', '16.7%']]]) // the two strip segments and the Build and Review stage bars
  await refresh(live({ now: [], usage: more }))
  assert.equal(pg.animations.length, 4)
})

// ---- repair: zero-token bands, expanded agent rows, card text, pill windows, stable bar keys, no page arithmetic ----

test('tokens tab: a valid band shows at zero new tokens; "So far" follows the run, not its agents', async () => {
  const zero = { ...USAGE, totals: { new: 0, cached: 0, all: 0 }, models: [], stages: [{ name: 'Build', new: 0, cached: 0, all: 0, models: [], agents: [ag('implementer', 'Sonnet 5.5', 0, 0, 'done')], band: { name: 'small', p25: 100, p75: 200, p95: 280, n: 11, fewer: 0 } }], band: { name: 'small', p25: 200, p75: 500, p95: 900, n: 12, fewer: 0 } }
  const pg = await open({ fetchImpl: ok(board2([live({ now: [], usage: zero }), live({ id: 'A-fin', name: 'A-fin', stage: 'done', column: 'done', now: [], usage: zero })])) })
  pg.card('A-live').fire('click')
  assert.deepEqual(texts(pg, body(pg), 'band'), ['Small', 'Small']) // the run and its stage
  assert.equal(pg.find(body(pg), (n) => pg.cls(n, 'scale')).length, 1)
  assert.deepEqual(texts(pg, body(pg), 'why'), ['So far: more than 0% of your 12 finished runs used fewer new tokens']) // no agent is running, the run is
  pg.card('A-fin').fire('click')
  assert.deepEqual(texts(pg, body(pg), 'why'), ['More than 0% of your 12 finished runs used fewer new tokens'])
})

test('tokens tab: an expanded agent row has its status and, while it works, its rate, in every view; the page adds nothing up', async () => {
  const usage = { ...USAGE, rate: 4200, totals: { new: 400, cached: 50, all: 999 }, stages: [{ ...USAGE.stages[0], agents: [ag('implementer', 'Sonnet 5.5', 300, 50, 'running', 1500), ag('reviewer', 'Sonnet 5.5', 5, 7, 'done')] }, USAGE.stages[1]] }
  const pg = await open({ fetchImpl: ok(board2([live({ now: [], usage })])) })
  pg.card('A-live').fire('click')
  assert.match(texts(pg, body(pg), 'sides')[0], /▲ 4\.2k\/min · 2 agents working/) // the run's rate is the board's, not a sum of the rows
  pg.find(pg.panel, (n) => n.tag === 'button' && pg.cls(n, 'srow'))[0].fire('click')
  const li = () => pg.find(pg.find(pg.panel, (n) => pg.cls(n, 'agents'))[0], (n) => n.tag === 'li').map((n) => n.textContent)
  assert.deepEqual(li(), ['implementer · Sonnet 5.5 · highrunning▲ 1.5k/min300', 'reviewer · Sonnet 5.5 · highdone5'])
  segBtn(pg, 'All').fire('click')
  assert.deepEqual(li(), ['implementer · Sonnet 5.5 · highrunning▲ 1.5k/min350', 'reviewer · Sonnet 5.5 · highdone12']) // `all` comes from the board
  assert.deepEqual(texts(pg, body(pg), 'big'), ['999'])
  segBtn(pg, 'Cached').fire('click')
  assert.deepEqual(li(), ['implementer · Sonnet 5.5 · highrunning▲ 1.5k/min50', 'reviewer · Sonnet 5.5 · highdone7'])
})

test('card: the tooltip of a live row shows what the card shows: the file name, or the program of a shell command', async () => {
  const pg = await open({ fetchImpl: ok(board2([live({ now: [row('Tester', 'editing', 'src/deep/er/b.js'), row('T1 Review', 'running', 'git diff')] })])) })
  const rows = pg.find(pg.card('A-live'), (n) => pg.cls(n, 'lrow'))
  assert.deepEqual(rows.map((r) => r.textContent), ['Tester editing b.js2m', 'T1 Review running git2m'])
  assert.deepEqual(rows.map((r) => pg.find(r, (n) => pg.cls(n, 'what'))[0].attrs.title), ['Tester · editing b.js', 'T1 Review · running git'])
  assert.doesNotMatch(pg.card('A-live').textContent, /deep|diff/)
  pg.card('A-live').fire('click')
  assert.deepEqual(pg.find(pg.panel, (n) => pg.cls(n, 'nrow')).map((r) => pg.find(r, (n) => n.tag === 'code')[0].textContent), ['src/deep/er/b.js', 'git diff']) // the panel keeps both
})

test('pills: the longest window is graphed whatever the order; 90 minutes is not yet old, 2 hours is', async () => {
  const windows = [{ name: 'seven_day', usedPercent: 33 }, { name: 'five_hour', usedPercent: 85 }] // weekly first
  const at = async (ms) => {
    const pg = await open({ fetchImpl: ok(board2([mk('A-x')], { plans: [{ ...PLANS[0], windows, at: NOW - ms }] })) })
    pills(pg)[0].fire('click')
    return pg
  }
  const ninety = await at(90 * 60e3)
  assert.equal(ninety.find(pills(ninety)[0], (n) => ninety.cls(n, 'q'))[0].children[0].attrs.style, 'width:33%;background:var(--ok)')
  assert.deepEqual(texts(ninety, pills(ninety)[0], 'l2'), ['weekly 33% · 5-hour 85%']) // no "2 h old" yet
  assert.match(ninety.pop.textContent, /checked 2 h ago$/)
  const two = await at(2 * 3600e3)
  assert.deepEqual(texts(two, pills(two)[0], 'l2'), ['weekly 33% · 5-hour 85% · 2 h old'])
  assert.match(two.pop.textContent, /checked 2 h ago, may be out of date$/)
})

test('motion: two model ids with one short name keep their own bar state: an unchanged redraw animates nothing, a changed one only its own', async () => {
  const two = (a, b) => ({ ...USAGE, models: [{ ...USAGE.models[0], id: 'claude/claude-sonnet-5-5-a', new: a, all: a }, { ...USAGE.models[0], id: 'claude/claude-sonnet-5-5-b', new: b, all: b }] })
  const { pg, refresh } = await flow(live({ now: [], usage: two(300, 100) }))
  pg.card('A-live').fire('click')
  await refresh(live({ now: [], usage: two(300, 100) }))
  assert.deepEqual(pg.animations, [])
  await refresh(live({ now: [], usage: two(300, 200) }))
  assert.deepEqual(pg.animations.map((a) => [a.el.tag, [...a.frames].map((f) => f.flexGrow)]), [['i', ['25', '50']]]) // the second segment only: 100 of 400 → 200 of 400
})

test('an audit card is called an audit: no change pips, no review or ship tab, and its column is Done', async () => {
  const runs = [mk('A-audit', { name: 'Audit', title: 'Codebase audit: shop', stage: 'done', column: 'done', kind: 'audit', live: '✅ AUDIT DONE · risky' })]
  const pg = await open({ fetchImpl: ok({ ...BOARD, runs }) })
  assert.deepEqual(pg.columns(), ['Plan', 'Build', 'Review', 'Needs answer', 'Needs approval', 'Done'])
  assert.equal(pg.find(pg.card('A-audit'), (n) => pg.cls(n, 'pips')).length, 0)
  assert.match(pg.card('A-audit').textContent, /Audit.*AUDIT DONE/)
})

test('the office page keeps the same rules: one file, no external request, data only as text, two reads and no write, motion off on request', () => {
  const page = readFileSync(new URL('../ui/office.html', import.meta.url), 'utf8')
  assert.doesNotMatch(page, /\b(src|href)\s*=\s*["']?(https?:)?\/\//i)
  assert.doesNotMatch(page, /@import|\burl\(/i)
  assert.doesNotMatch(page, /innerHTML|insertAdjacentHTML|document\.write|eval\(/)
  assert.doesNotMatch(page, /<(link|img|iframe|script\s+src)\b/i)
  assert.doesNotMatch(page, /method:\s*['"](POST|PUT|DELETE|PATCH)/i)
  assert.deepEqual([...page.matchAll(/fetch\('([^']*)'/g)].map((m) => m[1]), ['/api/settings', '/api/board'])
  assert.match(page, /@media \(prefers-reduced-motion: reduce\)[^}]*animation: none !important; transition: none !important/)
  assert.match(page, /paused: reduced\.matches/)
  new vm.Script(page.match(/<script>([\s\S]*)<\/script>/)[1]) // it parses
})
