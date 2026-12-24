// The skills a run brief carries, read from the bundled skills/run/ folder and inlined in the brief by briefs.js
// `skillsBlock`. The agent needs no skill tool and no file outside its worktree.
//   tier 1, core: chosen by role and risk.
//   tier 2, stack: at most MAX_STACK, chosen from the spec's Scope paths, or from the repo's manifest files when the scope
//   names no path; a per-project override (`skills: { add, remove }` in the project settings) can add or remove them.
//   tier 3, design: at most MAX_DESIGN, for the implementer and the repairer only, when the work is UI (a Scope path or the
//   goal's design images); picked by the order in `design`, or by `skills: { design }` in the project settings. With it comes
//   design/ui-principles, which is not counted against MAX_DESIGN and is never picked by `skills: { design }`.
//   tier 4, review: at most MAX_REVIEW, for the UI and UX specialist reviewers and the real-test tester (skills/run/review/); the UI
//   reviewer also gets the one design skill `design` picks for the paths it reviews.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SKILLS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'skills', 'run')

export const MAX_CORE = 3 // most core skills one brief carries
export const CORE_MAX_CHARS = 4000 // longest core skill file
export const MAX_STACK = 2 // most stack skills one brief carries
export const STACK_MAX_CHARS = 8000 // longest stack skill file
export const MAX_DESIGN = 1 // most design skills one brief carries
export const DESIGN_MAX_CHARS = 8000 // longest design skill file
export const MAX_REVIEW = 1 // most review-tier skills one brief carries
export const REVIEW_MAX_CHARS = 8000 // longest review-tier skill file
export const BRIEF_MAX_CHARS = 28000 // most skill text one brief carries

const REFACTOR = ['core/minimal-implementation', 'core/safe-refactor', 'core/review-lenses'] // an implementer whose goal is a refactor, not a role of its own
const REVIEW = ['core/review-lenses']
const REVIEWING = new Set(['reviewer', 'cross-check', 'mr-reviewer']) // these add core/security-review when risky
const STACKED = new Set(['implementer', 'repairer', 'debugger', 'reviewer', 'cross-check', 'mr-reviewer']) // the planner and the specialist reviewers get no stack skills
const DESIGNED = new Set(['implementer', 'repairer', 'ui-reviewer']) // the only roles that get a design skill
/** Role → core skill files. */
const CORE = Object.freeze({
  planner: ['core/acceptance-criteria', 'core/search-first'],
  implementer: ['core/tdd', 'core/minimal-implementation', ...REVIEW], // the builders self-check against the reviewer's own lenses
  repairer: ['core/surgical-patch', 'core/tdd', ...REVIEW],
  debugger: ['core/debugging'],
  resolver: ['core/resolve-conflicts'], // not in STACKED or DESIGNED: the merge-conflict resolver gets no stack or design skill
  reviewer: REVIEW,
  'cross-check': REVIEW,
  'mr-reviewer': REVIEW,
  'security-reviewer': ['core/security-review'], // a specialist: the whole-branch security review, whatever `risky` says
  'ui-reviewer': ['review/ui'],
  'ux-reviewer': ['review/ux'],
  tester: ['review/tester'], // the real-test agent: no stack or design skill, whatever the paths
})

const NATIVE = ['expo', 'react-native']
const hasAny = (deps, names) => names.some((n) => deps.has(n))
const isNative = (deps) => hasAny(deps, NATIVE)
const WEB = /\.(tsx|jsx)$/
const dirIn = (p, names) => new RegExp(`(^|/)(${names})(/|$)`).test(p)

/**
 * The stack skills, in table order (ties rank by it). `scope(path, native)`: does a Scope path signal this skill; `native(path)`
 * says whether the nearest package.json above a path has expo or react-native. `manifest(m)`: the fallback for a scope with no
 * path, from the repo's manifest files (`m`, see `probe`). Skills with no manifest row (sql-migrations, api, deploy) come from paths only.
 */
const STACK = Object.freeze([
  { name: 'stack/go', scope: (p) => /\.go$/.test(p), manifest: (m) => m.has('go.mod') },
  { name: 'stack/vue', scope: (p) => /\.vue$/.test(p), manifest: (m) => m.pkgs().some((d) => d.has('vue')) },
  { name: 'stack/python', scope: (p) => /\.py$/.test(p), manifest: (m) => m.has('pyproject.toml') || m.has('requirements.txt') },
  { name: 'stack/react', scope: (p, native) => WEB.test(p) && !native(p), manifest: (m) => m.pkgs().some((d) => !isNative(d) && hasAny(d, ['react', 'next'])) },
  { name: 'stack/react-native', scope: (p, native) => WEB.test(p) && native(p), manifest: (m) => m.pkgs().some(isNative) },
  { name: 'stack/sql-migrations', scope: (p) => /\.sql$/.test(p) || dirIn(p, 'migrations|drizzle|prisma'), manifest: () => false },
  { name: 'stack/api', scope: (p) => dirIn(p, 'routes|handlers|controllers|api'), manifest: () => false },
  { name: 'stack/deploy', scope: (p) => /(^|\/)(Dockerfile[\w.-]*|\.dockerignore|(docker-)?compose[\w.-]*\.ya?ml|\.gitlab-ci\.ya?ml|Jenkinsfile|azure-pipelines\.ya?ml)$/.test(p) || dirIn(p, '\\.github/workflows|\\.circleci'), manifest: () => false },
  { name: 'stack/e2e', scope: (p) => /(^|\/)e2e\/(.*\/)?[^/]*\.spec\.ts$/.test(p), manifest: (m) => m.pkgs().some((d) => d.has('@playwright/test')) },
  { name: 'stack/laravel', scope: (p) => /\.php$/.test(p), manifest: (m) => m.has('composer.json') },
  { name: 'stack/dotnet', scope: (p) => /\.cs$/.test(p), manifest: (m) => m.dotnet() },
])
const STACK_NAMES = new Set(STACK.map((r) => r.name)) // the only names an override may use
const DESIGN_NAMES = new Set(['design/craft-floor', 'design/expo-native-ui', 'design/shadcn', 'design/match-existing-ui']) // the only names `skills.design` may use
const UI_PRINCIPLES = 'design/ui-principles' // added after the picked design skill, never chosen through `skills.design`
const UI_FILE = /\.(vue|tsx|jsx|css|scss)$/
const BACKEND_FILE = /\.(php|py|go|rb|cs|java|sql)$/ // a backend file under app/ (Laravel, Python) is not UI
const NEW_SURFACE = /\b(new page|landing page|redesign|revamp)/i

/**
 * Is a Scope or changed-file path UI? With its `{a,b}` groups expanded, a UI file (`.vue .tsx .jsx .css .scss`) or a file under
 * components/, pages/, screens/ or app/ that is not a backend source file. The one rule `design` and the engine's UI-review gate share.
 */
export const isUiPath = (p) => typeof p === 'string' && expand(p).some((e) => UI_FILE.test(e) || (dirIn(e, 'components|pages|screens|app') && !BACKEND_FILE.test(e)))

/**
 * Reads of the repo's manifest files, cached for one runSkills call. Nothing outside the repo is read: a file whose real path
 * leaves the repo (a symlink) counts as missing, and any read error means no match.
 */
function probe(repo) {
  const root = typeof repo === 'string' && repo ? resolve(repo) : null
  let real = null
  try { real = root && realpathSync(root) } catch { /* no repo folder: no signal */ }
  const cache = new Map()
  const inRepo = (p) => { const r = relative(real, p); return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r) }
  /**
   * The dependency names of the package.json in `dir` (inside the repo): a Set; null when there is no such file; false when there
   * is one that cannot be used (unreadable, not JSON, a symlink out of the repo), so the caller does not look further up.
   */
  const deps = (dir) => {
    if (!cache.has(dir)) {
      let out
      try {
        const file = realpathSync(join(dir, 'package.json'))
        if (!inRepo(file)) out = false
        else {
          const json = JSON.parse(readFileSync(file, 'utf8'))
          out = new Set(['dependencies', 'devDependencies', 'peerDependencies'].flatMap((k) => (json?.[k] && typeof json[k] === 'object' ? Object.keys(json[k]) : [])))
        }
      } catch (e) { out = e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? null : false }
      cache.set(dir, out)
    }
    return cache.get(dir)
  }
  let all
  return {
    has: (name) => Boolean(real) && existsSync(join(root, name)),
    /** Is there a file `name` (not a folder) in the repo root or in a direct child of apps/ or packages/? (shortcut: no other workspace layout) */
    hasInWorkspace: (name) => {
      if (!real) return false
      const isFile = (p) => { try { return statSync(p).isFile() } catch { return false } }
      if (isFile(join(root, name))) return true
      for (const top of ['apps', 'packages']) {
        try { for (const e of readdirSync(join(root, top), { withFileTypes: true })) if (e.isDirectory() && isFile(join(root, top, e.name, name))) return true } catch { /* no such folder */ }
      }
      return false
    },
    dotnet: () => { try { return Boolean(real) && readdirSync(root).some((f) => /\.(csproj|sln)$/.test(f)) } catch { return false } },
    /** The root package.json and that of each direct child of apps/ and packages/ (shortcut: no other workspace layout; the override covers it). */
    pkgs: () => {
      if (!all) {
        all = [real && deps(root)]
        for (const top of ['apps', 'packages']) {
          try { for (const e of real ? readdirSync(join(root, top), { withFileTypes: true }) : []) if (e.isDirectory()) all.push(deps(join(root, top, e.name))) } catch { /* no such folder */ }
        }
        all = all.filter(Boolean)
      }
      return all
    },
    /**
     * The dependencies of the nearest package.json above `path` (for a directory path, in the directory itself first), searched up
     * to the repo root and no further; null when there is none, when the nearest one cannot be read (an ancestor's does not
     * stand in for it), or when `path` is not inside the repo.
     */
    nearest: (path) => {
      if (!real || isAbsolute(path)) return null
      const file = resolve(root, path)
      const rel = relative(root, file)
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null // outside the repo, or the repo itself
      let isDir = /\/$/.test(path)
      if (!isDir) { try { isDir = statSync(file).isDirectory() } catch { /* not on disk: a file path */ } }
      for (let dir = isDir ? file : dirname(file); ; dir = dirname(dir)) {
        const d = deps(dir)
        if (d !== null) return d || null
        if (dir === root) return null
      }
    },
  }
}

/**
 * A path with its `{a,b}` groups expanded (`*.{ts,tsx}` → `*.ts`, `*.tsx`), in order; at most 1024 results.
 * shortcut: a path with more than 1024 alternatives loses the rest; raise the cap if a real scope needs it.
 */
const expand = (p) => {
  const out = []
  for (const todo = [p]; todo.length && out.length < 1024;) {
    const q = todo.pop()
    const m = /\{([^{}]*)\}/.exec(q)
    if (!m) out.push(q)
    else todo.push(...m[1].split(',').reverse().map((o) => q.slice(0, m.index) + o + q.slice(m.index + m[0].length)))
  }
  return out
}

/** The distinct scope paths, without a leading `./`; anything that is not a non-empty string is dropped. */
const scopeList = (paths) => [...new Set((Array.isArray(paths) ? paths : []).filter((p) => typeof p === 'string' && p).map((p) => p.replace(/^\.\//, '')))]
/** Does the nearest package.json above `p` (searched up to the repo root) have expo or react-native? */
const nativeAt = (m, p) => { const d = m.nearest(p); return Boolean(d && isNative(d)) }

/** The stack skill names for a scope, best first: by paths (most matching paths first, ties by table order), else by manifests. */
function detect(paths, m) {
  const list = scopeList(paths)
  const native = (p) => nativeAt(m, p)
  return STACK
    .map((row) => [row.name, list.length ? list.filter((p) => expand(p).some((e) => row.scope(e, native))).length : row.manifest(m) ? 1 : 0])
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1]) // stable: ties keep table order
    .map(([name]) => name)
}

/** The override `config.skills = { add, remove }`: only known stack names count; anything else is ignored. */
function override(config) {
  const o = config && !config.error ? config.skills : null
  const known = (v) => (Array.isArray(v) ? v.filter((n) => typeof n === 'string' && STACK_NAMES.has(n)) : [])
  return o && typeof o === 'object' && !Array.isArray(o) ? { add: known(o.add), remove: new Set(known(o.remove)) } : { add: [], remove: new Set() }
}

/**
 * The design skill for one brief, or undefined: only the implementer, the repairer and the UI reviewer get one, and only with a UI
 * signal: `images` (the goal names design images) or a path that is `isUiPath`. Then the first row that matches wins: a valid `config.skills.design`; a
 * path in an Expo or React Native app (with no path, a native package in the manifests); a goal that asks for a new surface;
 * `components.json` in the workspace; else design/match-existing-ui.
 */
function design(role, { paths, images, goal, config, m }) {
  if (!DESIGNED.has(role)) return undefined
  const list = scopeList(paths)
  if (images !== true && !list.some(isUiPath)) return undefined
  const chosen = config && !config.error && config.skills && typeof config.skills === 'object' ? config.skills.design : undefined
  if (typeof chosen === 'string' && DESIGN_NAMES.has(chosen)) return chosen
  if (list.length ? list.some((p) => expand(p).some((e) => nativeAt(m, e))) : m.pkgs().some(isNative)) return 'design/expo-native-ui'
  if (NEW_SURFACE.test(String(goal ?? ''))) return 'design/craft-floor'
  return m.hasInWorkspace('components.json') ? 'design/shadcn' : 'design/match-existing-ui'
}

/**
 * The skills for one brief: `[{ name, text }]`, core first, then at most MAX_STACK stack skills. `role`: planner, implementer,
 * repairer, debugger, resolver, reviewer, cross-check, mr-reviewer, security-reviewer, ui-reviewer, ux-reviewer or tester (any other role
 * gets none). An implementer whose `goal` mentions a
 * refactor gets the refactor pair, then core/review-lenses; the reviewing roles add `core/security-review` when `risky`. Every role but the planner gets
 * stack skills from `paths` (the spec's Scope paths, or the MR's changed files), or from the manifests of `repo` when `paths` is
 * empty; `config.skills` ({ add, remove }) is applied before the cap: removed names go, added names rank first. A file that is
 * missing or unreadable is dropped: a skill never blocks a run.
 * The implementer, the repairer and the UI reviewer add at most one design skill last, then design/ui-principles, see `design`; `images`: the goal names design
 * images. The specialist reviewers get no stack skills: `security-reviewer` core/security-review, `ui-reviewer` review/ui,
 * `ux-reviewer` review/ux, `tester` review/tester, whatever `risky` says; `risky` adds core/security-review for reviewer, cross-check and mr-reviewer only.
 * @param {string} role
 * @param {{ risky?: boolean, goal?: string, paths?: string[], images?: boolean, repo?: string, config?: object, dir?: string }} [opts] `dir`: the skills/run folder (tests)
 * @returns {{ name: string, text: string }[]}
 */
export function runSkills(role, { risky = false, goal = '', paths = [], images = false, repo, config, dir = SKILLS_DIR } = {}) {
  const refactor = role === 'implementer' && /\brefactor/i.test(String(goal ?? ''))
  const names = refactor ? [...REFACTOR] : Object.hasOwn(CORE, role) ? [...CORE[role]] : []
  if (risky && REVIEWING.has(role)) names.push('core/security-review')
  if (STACKED.has(role) || DESIGNED.has(role)) {
    const m = probe(repo)
    if (STACKED.has(role)) {
      const { add, remove } = override(config)
      names.push(...[...new Set([...add, ...detect(paths, m)])].filter((n) => !remove.has(n)).slice(0, MAX_STACK))
    }
    const d = design(role, { paths, images, goal, config, m })
    if (d) names.push(d, UI_PRINCIPLES)
  }
  const out = []
  for (const name of names) {
    try { out.push({ name, text: readFileSync(join(dir, `${name}.md`), 'utf8').trim() }) } catch { /* missing or unreadable: skipped */ }
  }
  return out
}
