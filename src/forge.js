// Every call to the code host (GitLab `glab`, GitHub `gh`) and the MR description. The functions take the runner
// (`this.d.run` in the engine, a fake in tests), return { ok, url?, error? } and never throw: a forge that is down
// must not fail a run. `mrBody` is pure: it builds the description from the run record.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { git } from './proc.js'
import { regressionText } from './store.js'
import { securityTable } from './security-checks.js'
import { securityMarkdown, SECURITY_SECTION } from './proof-report.js'

export const BODY_MAX = 60_000

/** The host of an origin URL (https, ssh:// or scp-like `git@host:group/name.git`), lower-cased; '' when there is none. */
export const hostOf = (remoteUrl) =>
  (/^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)/i.exec(String(remoteUrl ?? '').trim())?.[1] ?? '').toLowerCase()

/**
 * `gitlab`, `github` or null (no remote, or another host), from the origin URL's host.
 * A self-hosted GitLab whose host name has no "gitlab" in it reads as null here; the project's `forge` setting names it.
 */
export function forgeOf(remoteUrl) {
  const host = hostOf(remoteUrl)
  if (/gitlab/i.test(host)) return 'gitlab'
  if (/github/i.test(host)) return 'github'
  return null
}

/** The forge of a repo: from its origin URL, else the project's `forge` setting (a self-hosted GitLab named otherwise). */
export const repoForge = (remoteUrl, setting) => forgeOf(remoteUrl) ?? (['gitlab', 'github'].includes(setting) ? setting : null)

/**
 * The one-line warning for a run that will stay local only: origin exists, its host is not named by `repoForge` and the
 * project has no `forge` setting (a self-hosted GitLab without "gitlab" in its host). `file`: the settings file to edit. Else null.
 */
export const localOnlyWarning = (remoteUrl, forgeSetting, file) => (String(remoteUrl ?? '').trim() && !forgeSetting && !repoForge(remoteUrl, forgeSetting)
  ? `warning: origin${hostOf(remoteUrl) ? ` (${hostOf(remoteUrl)})` : ''} is not on a known code host, so this run stays local-only (nothing is pushed, no MR). A self-hosted GitLab needs {"forge": "gitlab"} in ${file}`
  : null)

const URL_RE = /https?:\/\/[^\s"'<>)]+/
const MR_URL_RE = /\/(pull|merge_requests)\/\d+/
const urlOf = (r) => URL_RE.exec(r.stdout ?? '')?.[0] ?? URL_RE.exec(r.stderr ?? '')?.[0]

async function call(run, argv, cwd, { urlCounts = false } = {}) {
  try {
    const r = await run(argv, { cwd, timeoutMs: 120_000 })
    const url = urlOf(r)
    const text = `${r.stderr ?? ''}\n${r.stdout ?? ''}`
    if (r.code === 0) return { ok: true, ...(url && { url }) }
    // `create` for a branch that already has an MR fails but names it: that MR url is what the caller wants.
    // Any other failed exit (an API url in a 403 text, say) is a failure, not an MR.
    if (urlCounts && url && MR_URL_RE.test(url) && /already exists/i.test(text)) return { ok: true, url, existing: true }
    return { ok: false, error: String(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(-300) }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }
}

/** The optional MR fields as argv (`--label X` repeated, `--reviewer`, `--assignee`, `--milestone`); empty ones are left out. */
const extraArgs = ({ labels = [], reviewer, assignee, milestone }) => [
  ...labels.flatMap((l) => ['--label', l]),
  ...(reviewer ? ['--reviewer', reviewer] : []),
  ...(assignee ? ['--assignee', assignee] : []),
  ...(milestone ? ['--milestone', milestone] : []),
]
// the words in a host error that tie it to one optional field; "user" (unknown user) can be the reviewer or the assignee
const FIELD_ERROR = { labels: /label/i, reviewer: /reviewer|user|member/i, assignee: /assignee|user|member/i, milestone: /milestone/i }

/**
 * Open an MR (GitLab) or PR (GitHub) for `branch` into `base`; a draft unless `draft: false`.
 * Optional `labels` [], `reviewer`, `assignee`, `milestone`. When the host refuses one of them (an unknown user or
 * label), it retries without the fields that error names so the MR is still opened; the result then has `dropped` (the field names).
 * When the branch already has an open MR (opened by hand, or its record was lost) the result is that MR with
 * `existing: true`; glab names it only as `!20`, so its url is read from the host.
 */
export async function createMr(run, forge, opts) {
  const res = await createOnce(run, forge, opts)
  if (res.ok || !/already exists/i.test(res.error ?? '')) return res
  const found = await readBody(run, forge, opts)
  return found.ok && found.url ? { ok: true, url: found.url, existing: true } : res
}

async function createOnce(run, forge, { cwd, branch, base, title, body, draft = true, ...fields }) {
  const make = (extra) => forge === 'gitlab'
    ? ['glab', 'mr', 'create', ...(draft ? ['--draft'] : []), '--source-branch', branch, '--target-branch', base, '--title', title, '--description', body, ...extra, '--yes']
    : ['gh', 'pr', 'create', ...(draft ? ['--draft'] : []), '--head', branch, '--base', base, '--title', title, '--body', body, ...extra]
  const rest = { ...fields }
  const dropped = []
  for (;;) {
    const res = await call(run, make(extraArgs(rest)), cwd, { urlCounts: true })
    if (res.ok) return dropped.length ? { ...res, dropped } : res
    // only the fields the error names are given up: a refused label must not cost the assignee
    const bad = Object.keys(FIELD_ERROR).filter((k) => (Array.isArray(rest[k]) ? rest[k].length : rest[k]) && FIELD_ERROR[k].test(res.error))
    if (!bad.length) return res
    for (const k of bad) delete rest[k]
    dropped.push(...bad)
  }
}
export const createDraft = (run, forge, opts) => createMr(run, forge, { ...opts, draft: true })

export const updateBody = (run, forge, { cwd, branch, body }) =>
  call(run, forge === 'gitlab' ? ['glab', 'mr', 'update', branch, '--description', body] : ['gh', 'pr', 'edit', branch, '--body', body], cwd)

/**
 * The open MR of `branch` as it is on the host now → { ok, url, body, assignees } | { ok: false, error }. Never throws.
 * `assignees`: the logins on the MR, or undefined when the host's answer has no list (unknown, not "none").
 */
export async function readBody(run, forge, { cwd, branch }) {
  try {
    const argv = forge === 'gitlab' ? ['glab', 'mr', 'view', branch, '--output', 'json'] : ['gh', 'pr', 'view', branch, '--json', 'body,url,assignees']
    const r = await run(argv, { cwd, timeoutMs: 60_000 })
    if (r.code !== 0) return { ok: false, error: String(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(-300) }
    const j = JSON.parse(r.stdout)
    const url = forge === 'gitlab' ? j.web_url : j.url
    const body = forge === 'gitlab' ? j.description : j.body
    const assignees = Array.isArray(j.assignees) ? j.assignees.map((a) => a?.username ?? a?.login).filter(Boolean) : undefined
    return typeof url === 'string' ? { ok: true, url, body: body ?? '', assignees } : { ok: false, error: 'no MR in the answer' }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }
}

/** A description's fingerprint; hosts trim trailing space and may store CRLF. */
export const bodyHash = (body) => createHash('sha256').update(String(body ?? '').replace(/\r\n/g, '\n').trim()).digest('hex').slice(0, 16)

const ARDHAN_BEGIN = '<!-- ardhan:begin -->'
const ARDHAN_END = '<!-- ardhan:end -->'

/**
 * `current` (the description on the host) with `section` as Ardhan's marker-delimited block: appended once, replaced
 * after that. The text outside the markers is kept byte for byte. → the new description, or null when the markers
 * are not a clean pair (one without the other, or reversed): then the text is not safe to splice and must be kept.
 * Marker text inside `section` (a spec that talks about them) is broken up so it can never be taken for ours.
 * `key`: a continued run's id. Its block has its own markers (`<!-- ardhan:begin KEY -->`), so a later phase adds a block
 * beside the earlier ones and never replaces them. The security table is the one exception: an MR has one, so a section that
 * brings a table takes the earlier one out of `current`.
 */
export function spliceSection(current, section, key) {
  const begin = key === undefined ? ARDHAN_BEGIN : `<!-- ardhan:begin ${key} -->`
  const end = key === undefined ? ARDHAN_END : `<!-- ardhan:end ${key} -->`
  let text = String(current ?? '')
  if (String(section).match(SECURITY_SECTION)) text = text.replace(SECURITY_SECTION, '')
  const block = `${begin}\n${String(section).replaceAll('<!-- ardhan:', '<!-- ardhan :')}\n${end}`
  const b = text.indexOf(begin)
  const e = text.indexOf(end)
  if (b === -1 && e === -1) return text ? `${text}${text.endsWith('\n') ? '\n' : '\n\n'}${block}\n` : `${block}\n`
  if (b === -1 || e < b) return null
  return `${text.slice(0, b)}${block}${text.slice(e + end.length)}`
}

export const markReady = (run, forge, { cwd, branch }) =>
  call(run, forge === 'gitlab' ? ['glab', 'mr', 'update', branch, '--ready'] : ['gh', 'pr', 'ready', branch], cwd)

/** Add `login` to the MR's reviewers without removing the ones already set (glab: the `+` prefix; gh: `--add-reviewer`). */
export const addReviewer = (run, forge, { cwd, branch, login }) =>
  call(run, forge === 'gitlab' ? ['glab', 'mr', 'update', branch, '--reviewer', `+${login}`] : ['gh', 'pr', 'edit', branch, '--add-reviewer', login], cwd)

/** Add `login` to the MR's assignees without removing the ones already set (glab: the `+` prefix; gh: `--add-assignee`). */
export const addAssignee = (run, forge, { cwd, branch, login }) =>
  call(run, forge === 'gitlab' ? ['glab', 'mr', 'update', branch, '--assignee', `+${login}`] : ['gh', 'pr', 'edit', branch, '--add-assignee', login], cwd)

// ---------------------------------------------------------------- reading MRs (review)

const SEG_RE = /^[A-Za-z0-9._-]+$/
const segsOk = (p) => p.length >= 2 && p.every((s) => SEG_RE.test(s) && s !== '.' && s !== '..')

/**
 * An MR / PR reference: `!20`, `20`, `#20` → { iid }; a GitLab MR URL (`https://<host>/<group>/<name>/-/merge_requests/20`)
 * or a GitHub PR URL (`https://<host>/<owner>/<repo>/pull/20`) → { iid, forge, host, project }. Else { error }.
 * The project path is validated here; it is only ever compared with a clone's origin, never put in a command.
 */
export function parseMrRef(ref) {
  const text = String(ref ?? '').trim()
  const bare = /^[!#]?(\d{1,9})$/.exec(text)?.[1]
  if (bare && Number(bare) > 0) return { iid: Number(bare) }
  let m
  let u
  try { u = new URL(text) } catch { u = null }
  if (u && /^https?:$/.test(u.protocol)) {
    const host = u.hostname.toLowerCase()
    const found = (forge, rx) => {
      const [, path, n] = rx.exec(u.pathname) ?? []
      return path && segsOk(path.split('/')) && Number(n) > 0 ? { iid: Number(n), forge, host, project: path } : null
    }
    if ((m = found('github', /^\/([^/]+\/[^/]+)\/pull\/(\d{1,9})(?:\/|$)/) ?? found('gitlab', /^\/(.+?)(?:\/-)?\/merge_requests\/(\d{1,9})(?:\/|$)/))) return m
  }
  return { error: `not an MR reference: ${JSON.stringify(text.slice(0, 80))}. Accepted: !20, 20, #20, a GitLab MR URL (https://<host>/<group>/<name>/-/merge_requests/20) or a GitHub PR URL (https://github.com/<owner>/<repo>/pull/20)` }
}

/**
 * The identity of an MR across clones and forges' url forms: `host/project!iid`, lower-cased, from its web url (`.../-/merge_requests/20`,
 * `.../pull/20`, with or without a trailing path); null for anything else. The earlier-round lookup of a review and its run record both use it.
 */
export function mrKey(webUrl) {
  const p = parseMrRef(webUrl)
  return p.project ? `${p.host}/${p.project}!${p.iid}`.toLowerCase() : null
}

/** The values of every JSON array in `text`, flattened. `glab api --paginate` prints one array per page back to back. Throws on broken JSON. */
function pagesOf(text) {
  const out = []
  let depth = 0
  let start = 0
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (c === '\\') escaped = true
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '[' || c === '{') { if (!depth++) start = i }
    else if (c === ']' || c === '}') {
      if (--depth < 0) throw new Error('unbalanced JSON')
      if (!depth) { const v = JSON.parse(text.slice(start, i + 1)); out.push(...(Array.isArray(v) ? v : [v])) }
    }
  }
  if (depth || inString) throw new Error('truncated JSON')
  return out
}

/** Run a read `api` call and parse its answer with `parse(stdout)` → { ok: true, ...parsed } | { ok: false, error }. Never throws. */
async function readApi(run, argv, cwd, parse, opts = {}) {
  try {
    const r = await run(argv, { cwd, timeoutMs: 120_000, ...opts })
    if (r.code !== 0) return { ok: false, error: String(r.stderr || r.stdout || `exit ${r.code}`).trim().slice(0, 300) } // the head: its first line names the cause
    return { ok: true, ...parse(r.stdout ?? '') }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e).slice(0, 300) }
  }
}

/** The logged-in user's login on the host (glab `api user` → username, gh → login) → { ok: true, login } | { ok: false, error }. Never throws. */
export const currentUser = (run, forge, { cwd }) => readApi(run, [forge === 'gitlab' ? 'glab' : 'gh', 'api', 'user'], cwd, (out) => {
  const j = JSON.parse(out)
  const login = forge === 'gitlab' ? j?.username : j?.login
  if (typeof login !== 'string' || !login) throw new Error(`${forge === 'gitlab' ? 'glab' : 'gh'} api user named no login`)
  return { login }
})

const BOT_LOGIN = /(\[bot\]|bot)$/i
// service accounts that are not people (a name that does not end in "bot"), with or without `[bot]`
const SERVICE_LOGINS = new Set(['dependabot', 'renovate', 'github-actions', 'copilot', 'coderabbitai'])
const isBot = (u, login) => u?.bot === true || u?.is_bot === true || u?.isBot === true || u?.__typename === 'Bot' || u?.type === 'Bot'
  || BOT_LOGIN.test(login) || SERVICE_LOGINS.has(login.toLowerCase().replace(/\[bot\]$/, ''))

/**
 * Who reviewed the last 30 merged MRs / PRs of the project of `cwd` → { ok: true, reviewers: [{ login, count }] } (most frequent first,
 * ties in the order seen; a login counts once per MR) | { ok: false, error }. GitLab: each MR's `reviewers`. GitHub: the login of each
 * `latestReviews` author and `reviewRequests` user (a team has no login and is left out). `self` (the user), bots (a login ending in `bot`, an account the
 * forge flags as a bot, the service logins in SERVICE_LOGINS) are left out. Read-only; never throws.
 */
export const recentReviewers = (run, forge, { cwd, self }) => readApi(run,
  forge === 'gitlab' ? ['glab', 'api', 'projects/:id/merge_requests?state=merged&order_by=updated_at&per_page=30'] : ['gh', 'pr', 'list', '--state', 'merged', '--limit', '30', '--json', 'latestReviews,reviewRequests'],
  cwd, (out) => {
    const list = JSON.parse(out)
    if (!Array.isArray(list)) throw new Error('no list in the answer')
    const me = String(self ?? '').toLowerCase()
    const loginOf = (u) => String((forge === 'gitlab' ? u?.username : u?.login) ?? '')
    const lists = list.map((mr) => (forge === 'gitlab' ? mr?.reviewers ?? [] : [...(mr?.latestReviews ?? []).map((r) => r?.author), ...(mr?.reviewRequests ?? [])]))
    // an account is a bot in every entry once any entry shows it is one (a request names only a login, a review carries the forge's flag)
    const bots = new Set(lists.flat().filter((u) => loginOf(u) && isBot(u, loginOf(u))).map((u) => loginOf(u).toLowerCase()))
    const counts = new Map()
    for (const users of lists) {
      const logins = users.map(loginOf).filter((login) => login && login.toLowerCase() !== me && !bots.has(login.toLowerCase()))
      for (const login of new Set(logins)) counts.set(login, (counts.get(login) ?? 0) + 1)
    }
    return { reviewers: [...counts].map(([login, count]) => ({ login, count })).sort((a, b) => b.count - a.count) }
  })

// `:id` (glab) and `{owner}/{repo}` (gh) are filled in from the origin of `cwd`.
const mrPath = (forge, iid) => forge === 'gitlab' ? `projects/:id/merge_requests/${Number(iid)}` : `repos/{owner}/{repo}/pulls/${Number(iid)}`
const apiArgv = (forge, path, paginate = false) => [forge === 'gitlab' ? 'glab' : 'gh', 'api', ...(paginate ? ['--paginate'] : []), path]

const mrOf = (forge, j) => forge === 'gitlab'
  ? {
    ...((j.head_pipeline?.status ?? j.pipeline?.status) && { pipelineStatus: j.head_pipeline?.status ?? j.pipeline?.status }), // only when the MR has a pipeline
    iid: j.iid, title: j.title ?? '', description: j.description ?? '', state: j.state, draft: Boolean(j.draft ?? j.work_in_progress),
    author: j.author?.username ?? '', sourceBranch: j.source_branch, targetBranch: j.target_branch,
    headSha: j.diff_refs?.head_sha ?? j.sha ?? null, baseSha: j.diff_refs?.base_sha ?? null, startSha: j.diff_refs?.start_sha ?? null, webUrl: j.web_url,
    ...(j.source_project_id && j.target_project_id && j.source_project_id !== j.target_project_id && { fork: true }), // its branch is not on origin
  }
  : {
    iid: j.number, title: j.title ?? '', description: j.body ?? '', state: j.merged_at ? 'merged' : j.state === 'open' ? 'opened' : j.state, draft: Boolean(j.draft),
    author: j.user?.login ?? '', sourceBranch: j.head?.ref, targetBranch: j.base?.ref,
    // shortcut: GitHub's base.sha is the base branch tip, not the merge base; the engine takes the merge base from git. GitHub needs no start sha.
    headSha: j.head?.sha ?? null, baseSha: j.base?.sha ?? null, startSha: j.base?.sha ?? null, webUrl: j.html_url,
    ...(j.head?.repo && j.base?.repo && j.head.repo.full_name !== j.base.repo.full_name && { fork: true }),
  }

/**
 * One MR / PR as it is on the host now → { ok: true, iid, title, description, state ('opened' | 'closed' | 'merged'), draft,
 * author, sourceBranch, targetBranch, headSha, baseSha, startSha, webUrl } | { ok: false, error }. Read-only; never throws.
 * `cwd` is a clone of the project: glab / gh read the project from its origin.
 */
export const readMr = (run, forge, { cwd, iid, timeoutMs }) => readApi(run, apiArgv(forge, mrPath(forge, iid)), cwd, (out) => {
  const j = JSON.parse(out)
  if (!j || typeof j !== 'object' || !(j.iid ?? j.number)) throw new Error('no MR in the answer')
  return mrOf(forge, j)
}, timeoutMs ? { timeoutMs } : {})

const CI_FAILED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale'])

/**
 * The forge's CI verdict for the head of `mr` (readMr output): 'none' (no pipeline or no check runs), 'unknown' (the read failed),
 * else GitLab's `head_pipeline.status` (fallback `pipeline.status`) as it is, or GitHub's combined check runs of the head commit:
 * 'failure' when any run failed, else 'pending' when any is not finished, else 'success'. Never throws, never fails a review.
 */
export async function readCiStatus(run, forge, { cwd, mr }) {
  if (forge === 'gitlab') return mr.pipelineStatus ?? 'none'
  if (!/^[0-9a-f]{7,64}$/i.test(mr.headSha ?? '')) return 'unknown'
  const r = await readApi(run, apiArgv(forge, `repos/{owner}/{repo}/commits/${mr.headSha}/check-runs?per_page=100`, true), cwd, (out) => ({ runs: pagesOf(out).flatMap((p) => p.check_runs ?? []) }))
  if (!r.ok) return 'unknown'
  if (!r.runs.length) return 'none'
  if (r.runs.some((c) => c.status === 'completed' && CI_FAILED.has(c.conclusion))) return 'failure'
  return r.runs.some((c) => c.status !== 'completed') ? 'pending' : 'success'
}

const noteOf = (n, discussionId, over = {}) => ({
  id: n.id, discussionId, author: n.author?.username ?? n.user?.login ?? '', time: n.created_at ?? n.submitted_at ?? '', body: n.body ?? '',
  file: null, line: null, resolvable: false, resolved: false, ...over,
})

const THREADS_QUERY = 'query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100,after:$endCursor){pageInfo{hasNextPage endCursor}nodes{isResolved comments(first:1){nodes{databaseId}}}}}}}'

/**
 * Every human note of an MR / PR, all pages → { ok: true, notes: [{ id, discussionId, author, time, body, file, line,
 * resolvable, resolved }] } | { ok: false, error }. GitLab: the discussions (system notes left out). GitHub: the
 * review comments (inline), the issue comments and the review bodies. GitHub's REST API does not say whether an inline thread
 * is resolved, so that comes from one GraphQL call (`reviewThreads`, keyed by the thread's first comment).
 */
export async function readDiscussions(run, forge, { cwd, iid }) {
  if (forge === 'gitlab') {
    return readApi(run, apiArgv(forge, `${mrPath(forge, iid)}/discussions?per_page=100`, true), cwd, (out) => ({
      notes: pagesOf(out).flatMap((d) => (d.notes ?? []).filter((n) => !n.system).map((n) => noteOf(n, d.id, {
        file: n.position?.new_path ?? n.position?.old_path ?? null, line: n.position?.new_line ?? n.position?.old_line ?? null,
        resolvable: Boolean(n.resolvable), resolved: Boolean(n.resolved),
      }))),
    }))
  }
  const part = (path, make) => readApi(run, apiArgv(forge, `${mrPath(forge, iid)}${path}?per_page=100`, true), cwd, (out) => ({ notes: pagesOf(out).map(make) }))
  const issuePath = `repos/{owner}/{repo}/issues/${Number(iid)}/comments?per_page=100`
  const [inline, general, reviews, threads] = await Promise.all([
    part('/comments', (n) => noteOf(n, n.in_reply_to_id ?? n.id, { file: n.path ?? null, line: n.line ?? n.original_line ?? null, resolvable: true, resolved: null })),
    readApi(run, apiArgv(forge, issuePath, true), cwd, (out) => ({ notes: pagesOf(out).map((n) => noteOf(n, n.id)) })),
    part('/reviews', (n) => noteOf(n, n.id)),
    readApi(run, ['gh', 'api', 'graphql', '--paginate', '-F', 'owner={owner}', '-F', 'repo={repo}', '-F', `number=${Number(iid)}`, '-f', `query=${THREADS_QUERY}`], cwd, (out) => {
      const resolved = new Map() // the thread's first comment (its REST id) → isResolved
      for (const page of pagesOf(out)) {
        if (page.errors?.length) throw new Error(`GraphQL: ${String(page.errors[0]?.message ?? 'error').slice(0, 200)}`)
        for (const t of page.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []) resolved.set(t.comments?.nodes?.[0]?.databaseId, Boolean(t.isResolved))
      }
      return { resolved }
    }),
  ])
  const bad = [inline, general, reviews, threads].find((r) => !r.ok)
  if (bad) return bad
  for (const n of inline.notes) n.resolved = threads.resolved.get(n.discussionId) ?? null // null: the thread is not in the answer (it is unknown, not open)
  const notes = [...inline.notes, ...general.notes, ...reviews.notes.filter((n) => n.body.trim())].sort((a, b) => String(a.time).localeCompare(String(b.time)))
  return { ok: true, notes }
}

/**
 * The open MRs / PRs of the project of `cwd` → { ok: true, mrs: [{ iid, title, sourceBranch, headSha, webUrl }] } | { ok: false, error }.
 * shortcut: no `files` (the list calls do not carry them; one call per MR would); add it when a caller needs it.
 */
export const listOpenMrs = (run, forge, { cwd }) => readApi(run, apiArgv(forge,
  forge === 'gitlab' ? 'projects/:id/merge_requests?state=opened&per_page=100' : 'repos/{owner}/{repo}/pulls?state=open&per_page=100', true), cwd,
(out) => ({ mrs: pagesOf(out).map((j) => { const m = mrOf(forge, j); return { iid: m.iid, title: m.title, sourceBranch: m.sourceBranch, headSha: m.headSha, webUrl: m.webUrl } }) }))

/**
 * The open MRs / PRs of the project of `cwd` that the logged-in user opened → { ok: true, mrs: [readMr fields] } | { ok: false, error }.
 * GitLab: `scope=created_by_me`. GitHub: the open PRs whose author is `gh api user`'s login. Read-only; never throws.
 */
export async function listMyOpenMrs(run, forge, { cwd }) {
  const list = (path) => readApi(run, apiArgv(forge, path, true), cwd, (out) => ({ mrs: pagesOf(out).map((j) => mrOf(forge, j)) }))
  if (forge === 'gitlab') return list('projects/:id/merge_requests?state=opened&scope=created_by_me&per_page=100')
  const me = await currentUser(run, forge, { cwd })
  if (!me.ok) return me
  const all = await list('repos/{owner}/{repo}/pulls?state=open&per_page=100')
  return all.ok ? { ok: true, mrs: all.mrs.filter((m) => m.author === me.login) } : all
}

const KEY_RE = /[A-Z][A-Z0-9]+-\d+/g
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * The open MRs of the same ticket in the sibling git folders of `repo` (same parent folder, origin on the same host)
 * → [{ dir, iid, title, sourceBranch, headSha, webUrl }]. The ticket keys come from the title and the source branch of
 * `mr` (`PROJ-123`, `#12`); a sibling MR counts when its title or branch holds one of them. [] without a key.
 * `forge` is optional: the forge of `repo`'s origin by default. A sibling that cannot be read is left out.
 */
export async function findPairedMrs(run, { repo, mr, forge }) {
  const text = `${mr?.title ?? ''}\n${mr?.sourceBranch ?? ''}`
  const keys = [...new Set([...(text.match(KEY_RE) ?? []), ...[...text.matchAll(/#(\d+)/g)].map((m) => m[0])])]
  if (!keys.length) return []
  const originOf = async (dir) => (await git(run, dir, ['remote', 'get-url', 'origin'])).stdout.trim()
  const origin = await originOf(repo)
  const host = hostOf(origin)
  const kind = forge ?? forgeOf(origin)
  if (!host || !kind) return []
  const holds = (s) => keys.some((k) => new RegExp(`(?<![A-Za-z0-9])${escapeRe(k)}(?!\\d)`, 'i').test(s))
  const self = resolve(repo)
  const dirs = readdirSync(dirname(self), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dirname(self), e.name)).sort()
  const found = []
  for (const dir of dirs) {
    if (dir === self || !existsSync(join(dir, '.git'))) continue
    try {
      const theirs = await originOf(dir)
      if (hostOf(theirs) !== host) continue
      if (sameProject(theirs, projectOf(origin))) continue // a second clone or run worktree of the reviewed project: its MRs include the reviewed one
      const open = await listOpenMrs(run, kind, { cwd: dir })
      for (const m of open.ok ? open.mrs : []) if (holds(m.title) || holds(m.sourceBranch)) found.push({ dir, ...m })
    } catch { /* a sibling that cannot be read is not a pair */ }
  }
  return found
}

// ---------------------------------------------------------------- finding a clone, posting a review

/** `{ host, project }` of an origin URL (https, ssh:// or scp-like `git@host:group/name.git`), host lower-cased; null for a local path. */
export function projectOf(remoteUrl) {
  const m = /^(?:[a-z+]+:\/\/)?(?:[^@/]+@)?([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/i.exec(String(remoteUrl ?? '').trim())
  return m && segsOk(m[2].split('/')) ? { host: m[1].toLowerCase(), project: m[2] } : null
}

/** Do an origin URL and a `{ host, project }` name the same project (project path compared case-insensitively)? */
export const sameProject = (remoteUrl, want) => {
  const p = projectOf(remoteUrl)
  return Boolean(p && want && p.host === String(want.host).toLowerCase() && p.project.toLowerCase() === String(want.project).toLowerCase())
}

/** The lines of the new side that a unified diff shows (added or context lines; `onlyAdded`: the added ones), ascending, as a Set. */
export function newLinesOf(patch, onlyAdded = false) {
  const lines = new Set()
  let n = 0
  for (const l of String(patch ?? '').replace(/\n$/, '').split('\n')) {
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(l)
    if (h) n = Number(h[1])
    else if (n && !l.startsWith('-') && !l.startsWith('\\')) { if (!onlyAdded || l.startsWith('+')) lines.add(n); n++ }
  }
  return lines
}

/**
 * Where a new-side `line` sits in a unified diff `patch` (hunk headers give the old line numbers): an added line →
 * { new_line }, an unchanged line inside a hunk → { old_line, new_line }, a line outside every hunk (or no patch) → null.
 */
export function diffPosition(patch, line) {
  let o = 0
  let n = 0
  let inHunk = false
  for (const l of String(patch ?? '').replace(/\n$/, '').split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l)
    if (h) { o = Number(h[1]); n = Number(h[2]); inHunk = true; continue }
    if (!inHunk || l.startsWith('\\')) continue
    if (l.startsWith('-')) { o++; continue }
    if (n === line) return l.startsWith('+') ? { new_line: line } : { old_line: o, new_line: line }
    n++
    if (!l.startsWith('+')) o++
  }
  return null
}

/**
 * The changed files of an MR with their diffs → { ok: true, files: Map(new path → { oldPath, diff }) } | { ok: false, error }. All pages. Read-only.
 * GitLab: a file the API left out of the diff (too large) has an empty `diff`. GitHub: a file without a `patch` (binary, too large) is left out.
 */
export const readMrDiffs = (run, forge, { cwd, iid }) =>
  forge === 'gitlab'
    ? readApi(run, apiArgv(forge, `${mrPath(forge, iid)}/diffs?per_page=100`, true), cwd, (out) => ({ files: new Map(pagesOf(out).map((d) => [d.new_path, { oldPath: d.old_path ?? d.new_path, diff: d.diff ?? '' }])) }))
    : readApi(run, apiArgv(forge, `${mrPath(forge, iid)}/files?per_page=100`, true), cwd, (out) => ({ files: new Map(pagesOf(out).filter((f) => f.patch !== undefined).map((f) => [f.filename, { oldPath: f.previous_filename ?? f.filename, diff: f.patch }])) }))

// One note's limit. GitHub refuses 65536 characters, GitLab 1,000,000; this one leaves room for the sentence that says why a thread is not inline.
export const NOTE_MAX = 60_000
const NOT_INLINE_ROOM = 300
/**
 * Nothing is cut after the user read the draft: a draft whose bodies would not fit is refused instead, before it is shown and
 * again before anything is posted. → '' when every note fits, else a sentence naming what is too long.
 * Only the threads are posted (the summary stays in the local draft). GitLab: each thread is its own note. GitHub: each thread is
 * a line comment, but the threads that are not inline share the review body, so the worst case (none inline) must fit too.
 */
export function reviewTooLong(forge, { threads = [] }) {
  const bodies = threads.map((t) => [`thread ${t.id}`, t.body])
  const over = bodies.filter(([, text]) => String(text).length + NOT_INLINE_ROOM > NOTE_MAX).map(([what, text]) => `${what} (${String(text).length} characters)`)
  if (!over.length && forge !== 'gitlab') {
    const joined = bodies.reduce((n, [, text]) => n + String(text).length + NOT_INLINE_ROOM + 7, 0)
    if (joined > NOTE_MAX) over.push(`the review body, every thread that is not inline, together (${joined} characters)`)
  }
  return over.length ? `the review is too long to post as it is: ${over.join('; ')} over the ${NOTE_MAX} character limit of one note. Shorten it (fewer or shorter findings) and review again; nothing was posted` : ''
}

/** `body` with `note` put before its hidden marker (the marker stays the last line). */
const withNote = (body, note) => {
  const i = body.lastIndexOf('<!-- ardhan-review:')
  return i < 0 ? `${body}\n\n${note}` : `${body.slice(0, i)}${note}\n\n${body.slice(i)}`
}
const at = (t) => `${t.file}${t.line ? `:${t.line}` : ''}`

/**
 * Post a rendered review (review.js renderReview: { summary, threads }) → { ok: true, posted } | { ok: false, error, posted }.
 * Only the threads go up, one per finding; the summary stays in the local draft. `posted`: { <thread id>: { id, inline? } }
 * (GitHub: `review`). Keys in `done` are skipped, so a second call after a failure posts only the rest; `onPosted(key, value)`
 * fires after each one. `mr`: { headSha, baseSha, startSha } as the review read them.
 * Nothing is read or posted when there is nothing to post. Otherwise the live MR head must still be `mr.headSha`: the diff that
 * places a thread is the live one, so a draft of an older head is refused (review again) instead of anchored to unrelated code.
 * A thread is inline on its `file:line` when that line is in the diff; else on the nearest changed (added) line of the same
 * file, with a sentence saying so; only when the finding names no file, or the file has no added line, is it a general thread,
 * with a sentence saying why. A refused inline thread is an error (never a general thread): the run stops there and a retry
 * posts the rest. GitLab: each thread a resolvable discussion (the position uses the MR's three shas). GitHub: one PR review,
 * its comments the inline threads and its body the general ones.
 * The only call that writes to the host; the CLI runs it after the user's yes (hook.js).
 */
export async function postReview(run, forge, { cwd, iid, mr, rendered, done = {}, onPosted = () => {} }) {
  const posted = { ...done }
  const record = (key, value) => { posted[key] = value; onPosted(key, value) }
  const fail = (error) => ({ ok: false, error, posted })
  if (!(forge === 'gitlab' ? rendered.threads.some((t) => !posted[t.id]) : !posted.review && rendered.threads.length)) return { ok: true, posted }
  const tooLong = reviewTooLong(forge, rendered)
  if (tooLong) return fail(tooLong) // before the first note: a part of a review is not posted
  if (!mr?.headSha || (forge === 'gitlab' && !(mr.baseSha && mr.startSha))) return fail('the saved review has no MR commit ids to place its threads on; review again. Nothing was posted')
  const live = await readMr(run, forge, { cwd, iid })
  if (!live.ok) return fail(`could not read the MR before posting: ${live.error}`)
  if (live.headSha !== mr.headSha) return fail(`the MR head moved from ${mr.headSha.slice(0, 8)} to ${String(live.headSha).slice(0, 8)} since the review, so its lines may have moved; review again. Nothing was posted`)
  const read = await readMrDiffs(run, forge, { cwd, iid })
  if (!read.ok) return fail(`could not read the MR diff: ${read.error}`)
  /** GitLab: the position fields of a thread's line (null: not in the diff). A file the API left out of the diff has an empty one: it is outside every hunk. */
  const glPosition = (t) => {
    const d = read.files.get(t.file)
    const p = d && diffPosition(d.diff, t.line)
    return p && { old_path: d.oldPath, ...p }
  }
  const inDiff = (t) => Boolean(t.file && t.line && (forge === 'gitlab' ? glPosition(t) : newLinesOf(read.files.get(t.file)?.diff).has(t.line)))
  /** The thread moved to the nearest added line of its file (the lower one on a tie) when its own line is not in the diff. */
  const anchored = (t) => {
    if (!t.file || inDiff(t)) return t
    const lines = [...newLinesOf(read.files.get(t.file)?.diff, true)]
    return lines.length ? { ...t, line: lines.reduce((best, l) => (Math.abs(l - (t.line ?? 0)) < Math.abs(best - (t.line ?? 0)) ? l : best)) } : t
  }
  const moved = (a, t) => (a.line === t.line ? t.body : withNote(t.body, `_Anchored to the nearest changed line \`${at(a)}\`; the finding is at \`${at(t)}\`._`))
  const general = (t) => withNote(t.body, `_Not attached to ${t.file ? `\`${at(t)}\`` : 'a file'} (${t.file ? 'the file has no added line in the diff' : 'the finding names no file'}); posted as a general thread._`)

  if (forge === 'gitlab') {
    // a JSON body through stdin: the nested `position` object cannot be built from `-f` fields
    const post = (path, body) => readApi(run, ['glab', 'api', '-X', 'POST', path, '-H', 'Content-Type: application/json', '--input', '-'], cwd, (out) => {
      const j = JSON.parse(out)
      if (j?.id === undefined) throw new Error('no note in the answer')
      return { id: j.id }
    }, { stdin: JSON.stringify(body) })
    for (const t of rendered.threads) {
      if (posted[t.id]) continue
      const a = anchored(t)
      const inline = inDiff(a)
      const body = inline
        ? { body: moved(a, t), position: { position_type: 'text', base_sha: mr.baseSha, start_sha: mr.startSha, head_sha: mr.headSha, new_path: a.file, ...glPosition(a) } }
        : { body: general(t) }
      const r = await post(`${mrPath(forge, iid)}/discussions`, body)
      if (!r.ok) return fail(`thread ${t.id}: ${r.error}`)
      record(t.id, { id: r.id, inline })
    }
    return { ok: true, posted }
  }

  // GitHub: one review
  const placed = rendered.threads.map((t) => [t, anchored(t)])
  const inline = placed.filter(([, a]) => inDiff(a))
  const body = placed.filter(([, a]) => !inDiff(a)).map(([t]) => general(t)).join('\n\n---\n\n')
  const payload = { commit_id: mr.headSha, body, event: 'COMMENT', comments: inline.map(([t, a]) => ({ path: a.file, line: a.line, side: 'RIGHT', body: moved(a, t) })) }
  const r = await readApi(run, ['gh', 'api', '-X', 'POST', `${mrPath(forge, iid)}/reviews`, '--input', '-'], cwd, (out) => {
    const j = JSON.parse(out)
    if (j?.id === undefined) throw new Error('no review in the answer')
    return { id: j.id }
  }, { stdin: JSON.stringify(payload) })
  if (!r.ok) return fail(`the review: ${r.error}`)
  record('review', { id: r.id, inline: inline.map(([t]) => t.id) })
  return { ok: true, posted }
}

// ---------------------------------------------------------------- the description

/** The text of a `## <name>` section of the spec ('' when missing). */
const section = (text, name) => String(text ?? '').split(new RegExp(`^## ${name}[^\\n]*\\n`, 'm'))[1]?.split(/^## /m)[0].trim() ?? ''
const short = (sha) => String(sha).slice(0, 8)

/**
 * The closing line for the run's ticket: `Closes <group/name>#N` for a ticket with a url (it may live in another project
 * than this MR, and a bare `#N` would close that project's own issue N instead), `Closes #N` for a bare number.
 * Nothing when `ticket.closes` is false (a ticket of another forge than the MR's: no reference can reach it).
 */
function closes(run) {
  const t = run.ticket
  const n = /^#?(\d+)$/.exec(String(t?.number ?? t ?? '').trim())?.[1]
  if (!n || t?.closes === false) return ''
  if (!t?.url) return `Closes #${n}`
  const project = /^https:\/\/[^/]+\/(.+?)(?:\/-)?\/issues\/\d+\/?$/.exec(t.url)?.[1]
  return project ? `Closes ${project}#${n}` : ''
}

/** The goal's first paragraph (at most 3 lines); the ticket link; the Closes line; Related. */
function summary(run, related = []) {
  const goal = (section(run.spec?.text, 'Goal') || run.goal || '').split(/\n\s*\n/)[0].split('\n').filter((l) => l.trim()).map((l) => l.trim())
  const url = run.ticket?.url
  const urls = related.filter(Boolean)
  return ['## Summary', goal.slice(0, 3).join('\n'), typeof url === 'string' && /^https?:\/\//i.test(url) ? `Ticket: ${url}` : '', closes(run), urls.length ? `Related: ${urls.join(', ')}` : ''].filter(Boolean).join('\n\n')
}

// a task not yet checked still has the spec's planned `files` as a list: those are not changed files
const changedOf = (files) => (files && !Array.isArray(files) ? Object.keys(files) : [])
const names = (paths) => (paths.length ? ` · ${paths.map((p) => `\`${p}\``).join(', ')}` : '')

const TITLE_MAX = 90
const trimEnd = (t) => t.replace(/[\s,;:]+$/, '')

/**
 * The ranges [start, end] of the Markdown code spans of `text`: a run of N backticks, up to the next run of exactly N. A run with no
 * closing run is plain text. A position p is inside a span when start < p < end.
 */
const codeSpans = (text) => [...text.matchAll(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g)].map((m) => [m.index, m.index + m[0].length - 1])
const inside = (spans, p) => spans.some(([s, e]) => p > s && p < e)

/**
 * `id` and the first sentence of `text` (no trailing ".", `,;:`), at most TITLE_MAX characters; a longer one is cut at the last space,
 * loses a trailing `,;:` again, and ends in "…" (the "…" counts in the TITLE_MAX). A sentence end and a cut are never inside a code span.
 */
function titleOf(id, text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  const flatSpans = codeSpans(flat)
  const end = [...flat.matchAll(/[.!?]\s/g)].find((m) => !inside(flatSpans, m.index))
  const first = trimEnd((end ? flat.slice(0, end.index + 1) : flat).replace(/\.$/, ''))
  const full = [id, first].filter(Boolean).join(' ')
  if (full.length <= TITLE_MAX) return full
  // the cut text is at most TITLE_MAX - 1, so the "…" keeps the whole title within TITLE_MAX
  const spans = codeSpans(full)
  const room = TITLE_MAX - 1
  let at = full.lastIndexOf(' ', room)
  while (at > 0 && inside(spans, at)) at = full.lastIndexOf(' ', at - 1)
  if (at <= 0) at = spans.find(([s, e]) => room > s && room < e)?.[0] ?? room // no usable space: the whole word, or up to the span it would split
  return `${trimEnd(full.slice(0, at))}…`
}

/**
 * One item per task (`[x]` when merged), else one per criterion (`[x]` when done): its id and a short title (`titleOf`), then ` · ` and the
 * files it changed: a task's own `files`; for a criterion the changed files of the run that its evidence cites. Nothing when the run has neither.
 * shortcut: a criterion's files come from a substring match of its evidence, so a criterion whose evidence names only a test gets no source file;
 * the files suffix is not capped, so a task that changed many files has a long line.
 */
function todo(run) {
  const rows = run.tasks?.length
    ? run.tasks.map((t) => `- [${t.state === 'merged' ? 'x' : ' '}] ${titleOf(t.id, t.title)}${names(changedOf(t.files))}`)
    : (run.criteria ?? []).map((c) => `- [${c.status === 'done' ? 'x' : ' '}] ${titleOf(c.id, c.text)}${names(Object.keys(run.files ?? {}).filter((p) => String(c.evidence ?? '').includes(p)))}`)
  return rows.length ? ['## To-do', '', ...rows].join('\n') : ''
}

// sentences of a review that are about the review itself, not the change: its range, the merged PR it also covers, what it could not run
const INTERNAL_SENTENCE = /^Reviewed only\b|\balso\s+includes\s+merged\s+(?:PR|MR)\b|\bcould(?:\s+not|n't)\s+(?:run|check)\b|\bI\s+ran\b/i
// "read-only" is about the change unless the sentence is about the review ("this review is read-only", "I am read-only")
// shortcut: a change note that also says "review" or "I" and "read-only" is dropped too; a reviewer that words its limits otherwise slips through
const reviewLimit = (s) => /\bread-only\b/i.test(s) && (/\b(?:I|I'm|my)\b/.test(s) || /\b(?:review(?:er|ed)?|cross-check)\b/i.test(s))
// a sentence ends at ". " (also over a line break); a blank line or a list bullet starts a new one
const SENTENCE_BREAK = /((?<=[.!?])\s+|\n\s*\n|\n(?=\s*(?:[-*]|\d+[.)])\s))/
/** `text` without the sentences about the review itself, whole even when wrapped over lines; the line breaks around the kept ones stay. */
function publicSentences(text) {
  const parts = String(text ?? '').split(SENTENCE_BREAK) // sentence, break, sentence, ...
  let out = ''
  let gap = []
  for (let i = 0; i < parts.length; i += 2) {
    if (i) gap.push(parts[i - 1])
    if (!parts[i].trim() || INTERNAL_SENTENCE.test(parts[i]) || reviewLimit(parts[i])) continue
    out += (out ? gap.find((g) => g.includes('\n')) ?? gap.at(-1) : '') + parts[i]
    gap = []
  }
  return out.trim()
}

const TITLE_STOP = new Set(['a', 'an', 'the', 'is', 'are', 'has', 'no', 'not', 'and', 'or', 'of', 'in', 'on', 'to', 'with', 'for'])
/** A title's words, lowercased, without stop words; `code` are those that look like code (`sr-only`, `a.b`, `fooBar`). */
function titleWords(title) {
  const words = String(title ?? '').split(/\s+/).map((w) => w.replace(/^[^\w$]+|[^\w$]+$/g, '')).filter(Boolean)
  const kept = words.filter((w) => !TITLE_STOP.has(w.toLowerCase()))
  return { all: new Set(kept.map((w) => w.toLowerCase())), code: new Set(kept.filter((w) => /[-_.]|[a-z0-9][A-Z]/.test(w)).map((w) => w.toLowerCase())) }
}
/** Whether two titles name one nit: they share a code-like word, or at least half the words of the shorter one. */
export function sameNit(a, b) {
  const x = titleWords(a)
  const y = titleWords(b)
  const shared = [...x.all].filter((w) => y.all.has(w))
  if (shared.some((w) => x.code.has(w) || y.code.has(w))) return true
  const shorter = Math.min(x.all.size, y.all.size)
  return shorter > 0 && shared.length * 2 >= shorter
}

/**
 * The open MINOR findings ({ title, file, from }) of one unit (run or task): what the engine recorded for the code reviewer and the
 * cross-check (`reviewedMinor`, else an older record's last round; `from: 'code'`), plus the MINORs the specialists (security, UI, UX)
 * last reported (`specialists[kind].findings`; `from` is the kind). A UX MINOR that the UI reviewer reported too (same file, same nit
 * by `sameNit`) is dropped and the UI one kept; nothing else merges or drops: not within one reviewer, not security, not the code
 * reviewer, and an equal file and title from two reviewers stay two entries (`from` tells them apart: use `minorKey`).
 * shortcut: title words decide, so two different UI/UX nits on one file that share a class name merge; upgrade when that shows up.
 */
export function openMinors(unit) {
  const minor = (fs, from) => (fs ?? []).filter((f) => f.severity === 'MINOR').map((f) => ({ ...f, from }))
  const code = Array.isArray(unit.reviewedMinor) ? unit.reviewedMinor.map((f) => ({ ...f, from: 'code' })) : minor((unit.history ?? []).findLast((h) => Array.isArray(h.findings))?.findings, 'code')
  const specialists = unit.specialists ?? {}
  const ui = minor(specialists.ui?.findings, 'ui')
  const dup = (f) => Boolean(f.file) && ui.some((u) => u.file === f.file && sameNit(u.title, f.title))
  return [...code, ...Object.entries(specialists).flatMap(([kind, sp]) => (kind === 'ux' ? minor(sp.findings, kind).filter((f) => !dup(f)) : minor(sp.findings, kind)))]
}

/** What makes two open MINORs one list entry across a run and its tasks: the same reviewer, file and title. */
export const minorKey = (f) => `${f.from}|${f.file}|${f.title}`

/**
 * The reviewer's reading guide, `fresh` ({ file, check } items) merged into `prev`: a file reviewed again replaces its text where it
 * stands, a new file goes last, so the order is that of first appearance. An item without a text file and check is dropped (a malformed
 * answer never breaks the list); a leading `./` on a file is not part of it.
 */
export function mergeGuide(prev, fresh) {
  const out = []
  for (const g of [...(Array.isArray(prev) ? prev : []), ...(Array.isArray(fresh) ? fresh : [])]) {
    const file = typeof g?.file === 'string' ? g.file.trim().replace(/^\.\//, '') : ''
    const check = typeof g?.check === 'string' ? g.check.replace(/\s+/g, ' ').trim() : ''
    if (!file || !check) continue
    const i = out.findIndex((e) => e.file === file)
    if (i < 0) out.push({ file, check })
    else out[i] = { file, check }
  }
  return out
}

/** The Reviewer guide's caps: entries listed, and characters in one entry's line. */
const GUIDE_MAX = 30
const GUIDE_LINE_MAX = 200

/**
 * The Reviewer guide's text: one `- \`file\`: what to check` line per file the code reviewer listed (the tasks' guides, then the run's;
 * `mergeGuide`), only the files of the final diff (`files`: an exact path, or a folder the file is under; all when there is no list;
 * an entry that names an area instead of a path stays, after the file entries), at most GUIDE_MAX lines of GUIDE_LINE_MAX characters
 * with a last line that counts the entries left out, then
 * the open MINOR findings of each unit (`openMinors`, at most 8). With no guide the text is the reviewers' summary of the first round the
 * reviewer answered in (it judged the whole branch; after a repair the later rounds' summaries are the follow-up's log of the repair),
 * even when that summary is empty: the choice is by round, never by a non-empty text.
 */
function reviewNotes(run, files) {
  const first = (run.history ?? []).find((h) => typeof h.review === 'string')
  const seen = new Set()
  const minor = []
  let guide = []
  for (const u of [...(run.tasks ?? []), run]) guide = mergeGuide(guide, u.reviewGuide)
  if (Array.isArray(files)) {
    // an entry is a path when it has a `/` or a `.` or is a file or folder of the diff; any other entry names an area ('Sessions',
    // 'the ship preview') and is kept after the file entries, in first-seen order
    const inDiff = (g) => files.some((f) => f === g.file || f.startsWith(`${g.file.replace(/\/+$/, '')}/`))
    const area = (g) => !/[/.]/.test(g.file) && !inDiff(g)
    guide = [...guide.filter((g) => !area(g) && inDiff(g)), ...guide.filter(area)]
  }
  const cut = Math.max(0, guide.length - GUIDE_MAX)
  const lines = guide.slice(0, GUIDE_MAX).map((g) => {
    const line = `- \`${g.file.replaceAll('`', '')}\`: ${g.check}`
    return line.length > GUIDE_LINE_MAX ? `${line.slice(0, GUIDE_LINE_MAX - 1)}…` : line
  })
  if (cut) lines.push(`- ${cut} more file${cut === 1 ? '' : 's'} not shown`)
  const summary = guide.length
    ? [lines.join('\n')]
    : [first?.review, run.crossChecked && first?.cross].map(publicSentences).filter(Boolean)
  // the same MINOR from two units is listed once, the run's entry kept (it comes first): a leading "Still open:" is not part of the
  // title, and the same file with the same nit (`sameNit`) is one entry. Within one unit nothing merges but an equal `minorKey`.
  const stripped = (t) => String(t ?? '').replace(/^\s*still open:\s*/i, '')
  const kept = []
  for (const u of [run, ...(run.tasks ?? [])]) {
    const mine = []
    for (const f of openMinors(u)) {
      const key = minorKey(f)
      if (seen.has(key)) continue
      seen.add(key)
      const title = stripped(f.title)
      if (f.file && kept.some((k) => k.file === f.file && sameNit(k.title, title))) continue
      mine.push({ file: f.file, title })
      minor.push(`- ${title}${f.file ? ` (\`${f.file}\`)` : ''}`)
    }
    kept.push(...mine)
  }
  return { summary, minor: minor.slice(0, 8) }
}

const sha = (run) => run.verified?.head ?? run.ready?.head

/** The draft: summary and to-do only. */
const draftBody = (run, related) => [summary(run, related), todo(run)].filter(Boolean).join('\n\n')

/** `git diff --stat` lines as one line per top folder (files and lines changed), at most 12 lines. */
function whatChanged(stat) {
  const byDir = new Map()
  for (const line of String(stat ?? '').split('\n')) {
    const m = /^\s*(\S.*?)\s+\|\s+(\d+|Bin\b)/.exec(line)
    if (!m) continue
    const dir = m[1].includes('/') ? `${m[1].split('/')[0]}/` : '(root)'
    const d = byDir.get(dir) ?? { files: 0, lines: 0 }
    d.files += 1
    d.lines += Number(m[2]) || 0
    byDir.set(dir, d)
  }
  const rows = [...byDir].map(([dir, d]) => `- \`${dir}\`: ${d.files} file${d.files === 1 ? '' : 's'}, ${d.lines} line${d.lines === 1 ? '' : 's'} changed`)
  return rows.length > 12 ? [...rows.slice(0, 11), `- ${rows.length - 11} more folders`] : rows
}

const RISK_WORDS = /\b(?:migrat|config|env|deploy|roll-?back)/i

/** The spec's `## Risks` bullets (a bullet and its continuation lines) that name a migration, config, env, deploy or rollback concern. */
function risks(spec) {
  const bullets = []
  for (const l of section(spec, 'Risks').split('\n')) {
    if (/^[-*]\s/.test(l)) bullets.push(l)
    else if (bullets.length && l.trim()) bullets[bullets.length - 1] += `\n${l}`
  }
  const kept = bullets.filter((b) => RISK_WORDS.test(b))
  return kept.length ? ['## Risk and rollback', '', ...kept].join('\n') : ''
}

const CHANGED_HERE = ' (changed in this MR: see What changed)'

/** `text` split on `;` where it is not inside a backtick span (a path such as `src/semi;colon.js` stays whole). */
function splitOutside(text) {
  const parts = ['']
  let tick = false
  for (const c of text) {
    if (c === '`') tick = !tick
    if (c === ';' && !tick) parts.push('')
    else parts[parts.length - 1] += c
  }
  return parts
}

/**
 * The spec's `- Out:` line of `## Scope`, with its nested bullets (dedented). An entry (a nested bullet, or a `;`-separated part of the
 * Out line) that names, in backticks, a file of the final diff (`files`) or a folder with one under it gets CHANGED_HERE at its end: the
 * spec said "out", the MR changed it anyway. No file list (an old record): nothing is marked. shortcut: no globs, only exact paths and folders.
 */
function outOfScope(spec, files) {
  const lines = section(spec, 'Scope').split('\n')
  const i = lines.findIndex((l) => /^[-*]\s+Out:/i.test(l))
  if (i < 0) return ''
  const nested = []
  for (const l of lines.slice(i + 1)) { if (l.trim() && !/^\s/.test(l)) break; nested.push(l) }
  const indent = Math.min(...nested.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length))
  const touched = (entry) => [...entry.matchAll(/`([^`\n]+)`/g)].some(([, tok]) => {
    const t = tok.trim().replace(/^\.\//, '').replace(/\/+$/, '')
    return t && files.some((f) => f === t || f.startsWith(`${t}/`))
  })
  const mark = (entry) => (Array.isArray(files) && files.length && touched(entry) ? entry.trimEnd() + CHANGED_HERE : entry)
  // an entry is a nested bullet with its continuation lines (a deeper bullet, a wrapped line), marked once; the inline Out line splits on `;` outside backticks
  const bullets = []
  for (const l of nested.map((l) => l.slice(indent))) {
    if (/^[-*]\s/.test(l) || !bullets.length) bullets.push(l)
    else bullets[bullets.length - 1] += `\n${l}`
  }
  const inline = splitOutside(lines[i].replace(/^[-*]\s+Out:\s*/i, '').trim()).map(mark).join(';')
  const text = [inline, ...bullets.map(mark)].join('\n').trim()
  return text ? `## Out of scope\n\n${text}` : ''
}

function finalBody(run, stat, related, proof, files) {
  const base = run.baseFailures ?? {}
  const checks = Object.entries(run.checks ?? {})
  const pre = checks.filter(([n, c]) => c.status === 'FAIL' && base[n])
  const verdict = { PASS: 'pass', FAIL: 'fail', SKIP: 'skipped', ERROR: 'error' }
  const head = sha(run)
  const list = files ?? run.shipPreview?.files
  const review = reviewNotes(run, list)
  const changed = whatChanged(stat ?? run.shipPreview?.stat)
  const spec = run.spec?.text
  const security = securityTable(run.security, head)
  return [
    summary(run, related),
    todo(run),
    pre.length ? ['## Before merge', ...pre.map(([n]) => `- [ ] \`${n}\` fails on the base commit too; it is not caused by this change`)].join('\n') : '',
    changed.length ? ['## What changed', ...changed].join('\n') : '',
    review.summary.length || review.minor.length ? ['## Reviewer guide', ...review.summary, ...review.minor].join('\n\n') : '',
    checks.length || run.regression ? ['## Tests',
      ...(checks.length ? ['| Check | Result | Commit | vs base |', '|---|---|---|---|',
        ...checks.map(([n, c]) => `| ${n} | ${verdict[c.status] ?? 'not run'} | ${head ? `\`${short(head)}\`` : ''} | ${base[n] && c.status === 'FAIL' ? 'fails on base too' : ''} |`)] : []),
      ...(run.regression ? [`${checks.length ? '\n' : ''}Regression test: ${regressionText(run.regression, head)}`] : [])].join('\n') : '',
    security ? securityMarkdown(security) : '',
    String(proof ?? '').trim() || '## Real test proof\n\nReal test: not run',
    risks(spec),
    outOfScope(spec, list),
  ].filter(Boolean).join('\n\n')
}

// A destination ship accepts in the proof: an https URL, or the project-relative `/uploads/<secret>/<file>` that GitLab answers an upload with.
const REMOTE_DEST = /^(?:https?:\/\/|\/uploads\/[\w-]+\/[^/\s]+$)/i
// Text that shows markup instead of being it: fenced code, <pre> and <code> blocks (the proof inlines JSON in <pre>), code spans.
const LITERAL = /```[\s\S]*?```|~~~[\s\S]*?~~~|<pre[\s\S]*?<\/pre>|<code[\s\S]*?<\/code>|(?<!\\)`[^`\n]*(?<!\\)`/gi
// markdown `](dest)` (also on the next line or in <angle brackets>), a reference definition `[x]: dest`, and an HTML src / href
const DEST_RE = /\]\(\s*(?:<([^>\n]+)>|([^)\s]+))|^\s*\[[^\]\n]+\]:\s*(?:<([^>\n]+)>|(\S+))|<(?:img|a|video|source)\b[^>]*?\b(?:src|href)=["']([^"']+)["']/gim

/**
 * Every link or image destination in `section` (the real-test `mr-section.md`) that is not an https URL or a GitLab
 * `/uploads/<secret>/<file>` one, each once, in order. Only real markup counts: a `\[` or `\]` the report escaped, JSON in a
 * <pre> block and code are text, not attachments. The destination may sit alone on the next line (proof-report.js) or in <angle brackets>.
 */
export function localMediaPaths(section) {
  const text = String(section ?? '').replace(LITERAL, ' ')
  const found = new Set()
  for (const m of text.matchAll(DEST_RE)) {
    if (m[0].startsWith(']') && (/\\*$/.exec(text.slice(0, m.index))[0].length % 2)) continue // `\]`: the report escaped it, so it is text
    const dest = m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]
    if (!REMOTE_DEST.test(dest)) found.add(dest)
  }
  return [...found]
}

const REVIEWER_FROM = { config: 'mr.reviewer in the project settings', recent: 'the most frequent reviewer of the last 30 merged MRs', asked: 'the login you asked for' }

/** The ship preview's reviewer line: who and why, or what ship needs (and why none was found: a failed lookup says so). */
export const reviewerLine = (p) => (p.reviewer
  ? `Reviewer: ${p.reviewer} (${REVIEWER_FROM[p.reviewerFrom] ?? 'chosen'})`
  : p.noReviewer
    ? 'Reviewer: none (--no-reviewer)'
    : p.reviewerError
      ? `Reviewer: reviewer lookup failed: ${p.reviewerError}; ship needs --reviewer <login>`
      : 'Reviewer: none found, ship needs --reviewer <login>')

/** The ship preview's line when the MR's own description is kept (a human edited it): what is shown is not what ship writes. */
export const descriptionLine = (p) => (p.descriptionKept
  ? 'Description: kept. It was edited outside Ardhan, so ship writes none: the text below is what the MR has now, and the full body with the real-test proof is NOT added to it.'
  : '')

/** The ship preview's warning about local paths left in the real-test proof ('' when there are none): ship refuses until they are URLs. */
export const proofWarning = (p, file) => {
  const local = localMediaPaths(p.proof)
  return local.length ? `Warning: the real-test proof still names local paths: ${local.join(', ')}. Ship refuses until each is an https URL (or the /uploads/<secret>/<file> path GitLab answers an upload with): upload the files, replace the paths in ${file}, then run ship-preview again.` : ''
}

/**
 * The MR description from the run record. Draft form: `## Summary` (the goal, the first approach bullet, the ticket link and
 * Closes line) and `## To-do` (one item per task, else per criterion, with its changed files). `final` (ship): Summary, To-do,
 * Before merge, What changed, Reviewer guide, Tests, Security checks (`run.security`), Real test proof (`proof`: the text of
 * mr-section.md, else "Real test: not run"),
 * Risk and rollback (the spec's matching Risks bullets), Out of scope (the spec's `- Out:` line); a section with no content is left out.
 * `stat`: `git diff --stat` text for the final form (default: the ship preview's). `files`: the final diff's file paths (default: the ship
 * preview's); they keep the Reviewer guide to files that are still in the diff and mark the Out of scope entries the MR changed anyway.
 * The draft is cut to BODY_MAX; the final form never
 * is (its proof is what the user approved): the caller refuses one over BODY_MAX (`tooLong`).
 * `related`: MR urls of the linked runs (those that have one yet); they make the `Related:` line.
 */
export function mrBody(run, { final = false, stat, related = [], proof, files } = {}) {
  return final ? finalBody(run, stat, related, proof, files) : draftBody(run, related).slice(0, BODY_MAX)
}

/** '' when `body` fits the host's limit, else the sentence that says so and what to shorten. Nothing is ever cut. */
export const tooLong = (body) => (String(body).length > BODY_MAX
  ? `the MR description would be ${String(body).length} characters, over the ${BODY_MAX} the host takes. Shorten the real-test proof (fewer cases marked "mr": true, smaller JSON in the manifest), run proof-report again, then ship-preview. Nothing was cut or written`
  : '')

// ---------------------------------------------------------------- the title

/**
 * The MR title from the project's `mr.title` template, or the spec title (as before) without one.
 * Placeholders: {area} the first of `mr.labels` that the ticket carries (else the first of `mr.labels`), upper-cased;
 * {tag} the epic (`E<n>` at the start of the ticket's milestone, else E<n>, NFR or CMS in the ticket title, else BUG);
 * {sentence} the spec title; {iid} the ticket number. An empty ` (#)` and doubled ` · ` are cleaned; at most 200 chars.
 */
export function mrTitle(run, config) {
  const sentence = run.spec?.title || String(run.goal ?? '').split('\n')[0].slice(0, 72)
  const template = config?.mr?.title
  if (!template) return sentence
  const t = run.ticket && typeof run.ticket === 'object' ? run.ticket : {}
  const mine = (config.mr.labels ?? []).map(String)
  const has = new Set((t.labels ?? []).map((l) => String(l).toLowerCase()))
  const area = (mine.find((l) => has.has(l.toLowerCase())) ?? mine[0] ?? '').toUpperCase()
  const tag = /^E\d+/.exec(t.milestone ?? '')?.[0] ?? /\b(?:E\d+|NFR|CMS)\b/.exec(t.title ?? '')?.[0] ?? 'BUG'
  const iid = /^#?(\d+)$/.exec(String(t.number ?? run.ticket ?? '').trim())?.[1] ?? ''
  const vars = { area, tag, sentence, iid }
  return template.replace(/\{(area|tag|sentence|iid)\}/g, (_, k) => vars[k]) // one pass: a value is never read as a placeholder
    .replaceAll(' (#)', '').replace(/( · ){2,}/g, ' · ').trim().replace(/^(· )+|( ·)+$/g, '').slice(0, 200)
}
