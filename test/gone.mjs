// Wait until a process is gone (ESRCH). A killed process can take a moment to
// vanish on a loaded machine, so poll with a bound instead of checking once.
export async function waitGone(pid, ms = 10_000) {
  const end = Date.now() + ms
  for (;;) {
    try { process.kill(pid, 0) } catch (e) { if (e.code === 'ESRCH') return; throw e }
    if (Date.now() >= end) throw new Error(`process ${pid} still alive after ${ms} ms`)
    await new Promise((r) => setTimeout(r, 25))
  }
}
