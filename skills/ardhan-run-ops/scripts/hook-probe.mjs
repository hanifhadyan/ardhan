// Probe the Ardhan host hook with a table of commands.
// Usage: copy into a repo root (run worktree or ~/agent-ardhan main), `node hook-probe.mjs`, then delete it.
// Run it on both trees and compare. guardedCommand takes a hook payload, not a bare string.
import { guardedCommand } from './src/hook.js';

const cases = {
  allow: [
    'ardhan plan "goal mentions ship and resolve"',
    'ardhan plan --repo . "x self-fix approve"',
    'timeout 60 ardhan plan "ship it"',
    'node bin/ardhan.mjs plan "ardhan ship A-1 in prose"',
    'nohup ardhan plan "ship"',
    'ardhan proof-preview A-1 --file r.html --note x',
  ],
  block: [
    'ardhan plan "x" && ardhan ship A-1',
    'ardhan plan "$(ardhan ship A-1)"',
    'ardhan plan "`ardhan ship A-1`"',
    'X=$(ardhan ship A-1) ardhan plan "x"',
    'node -e "require(\'child_process\').execSync(\'ardhan ship A-1\')" bin/ardhan.mjs plan x',
    'bash -c "ardhan ship A-1"',
    'sh -c "ardhan plan x; ardhan ship A-1"',
    'watch ardhan plan "x; ardhan ship A-1"',
    'eval ardhan plan "x; ardhan ship A-1"',
    'su -c "ardhan ship A-1"',
    'ssh h ardhan plan "x; ardhan ship A-1"',
    'echo A-1 | xargs ardhan ship',
    'script -c "ardhan ship A-1"',
    'env ardhan ship A-1',
    'timeout 5 ardhan ship A-1',
    'ardhan plan x | ardhan ship A-1',
    'ardhan proof A-1 --file r.html --note x',
    'ardhan proof-preview A-1 --file f --note x && ardhan proof A-1 --file f --note x',
  ],
};

let bad = 0;
for (const [want, list] of Object.entries(cases)) {
  for (const command of list) {
    const got = guardedCommand({ tool_name: 'Bash', tool_input: { command } });
    const ok = want === 'allow' ? !got : !!got;
    if (!ok) bad++;
    console.log(ok ? 'OK  ' : 'FAIL', want.padEnd(5), JSON.stringify(command), '->', JSON.stringify(got));
  }
}
console.log(bad ? `${bad} unexpected` : 'all as expected');
process.exitCode = bad ? 1 : 0;
