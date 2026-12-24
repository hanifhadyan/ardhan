// Host isolation for tests that run `main()` in this process and rely on config.host. detectHost reads the environment
// before config.host, so a session's own HERMES_*/CLAUDECODE/CODEX_* vars would win; clearHostEnv() removes them.
// NO_HERMES is an `exe.hermes` that does not exist: the quota read then fails fast and no test reaches the real
// `hermes` (or, through a quota-driven cross-check, the real `codex`).
export const NO_HERMES = '/nonexistent/ardhan-hermes'
const HOST_VARS = ['ARDHAN_HOST', 'HERMES_HOME', 'HERMES_SESSION_ID', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_HOME', 'CODEX_SANDBOX']

export function clearHostEnv() {
  for (const k of HOST_VARS) delete process.env[k]
}
