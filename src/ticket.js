// The ticket flow's own rules: the goal line of a run that starts from a ticket, and the paths its spec names.

/** The goal of a ticket run: one header line. The ticket's own text goes to the planner through plannerBrief's fence. */
export const ticketGoal = (t) => `Ticket ${t.ref}: ${String(t.title ?? '').replace(/\s+/g, ' ').trim()}`.slice(0, 200)

/** The text of the `- In:` line of the spec's `## Scope` section, with its indented lines, up to `- Out:`. */
function scopeIn(spec) {
  const scope = String(spec ?? '').split(/^## Scope[^\n]*\n/m)[1]?.split(/^## /m)[0] ?? ''
  return /^\s*[-*]\s*In:([\s\S]*)/m.exec(scope.split(/^\s*[-*]\s*Out:/m)[0])?.[1] ?? ''
}

/**
 * The path-like tokens of the Scope "In" text, for choosing stack skills: backticked or bare, files, directories and globs, in
 * order, once each; `[]` when there are none. A token is a run of path characters (letters, digits, `_ @ . - /`, glob
 * `* ? [] {a,b}`, route `[id]` `(group)` `+name` `$id`) with a slash, a file extension, or the name Dockerfile / Jenkinsfile; a
 * trailing `:` or `:line`, a trailing period and a leading `./` are dropped. A bare token ends at a comma, semicolon or
 * parenthesis outside braces; only a backticked one may hold parentheses. This is a hint, not a gate: a
 * prose word with a slash (`and/or`) becomes a path that matches nothing.
 * @param {string} spec the spec text
 * @returns {string[]}
 */
export function scopePaths(spec) {
  const out = new Set()
  for (const m of scopeIn(spec).matchAll(/`([^`\n]+)`|((?:[^\s,;()'"`{]|\{[^}\s]*\})+)/g)) {
    const token = (m[1] ?? m[2]).trim().replace(/\.+$/, '').replace(/:(\d+(-\d+)?)?$/, '').replace(/^\.\//, '')
    if (/^[\w@.*?+$!()[\]{},\/-]+$/.test(token) && (token.includes('/') || /\.(\w+|\{[^}]*\})$/.test(token) || /^(Dockerfile|Jenkinsfile)/.test(token))) out.add(token)
  }
  return [...out]
}
