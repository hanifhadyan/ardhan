import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { waitGone } from './gone.mjs'

test('waitGone: a process that exits a moment later counts as gone; one that stays is an error', async () => {
  const dying = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { stdio: 'ignore' })
  assert.doesNotThrow(() => process.kill(dying.pid, 0)) // a single check right now would say alive
  await waitGone(dying.pid)
  assert.throws(() => process.kill(dying.pid, 0), { code: 'ESRCH' })
  const staying = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  try { await assert.rejects(waitGone(staying.pid, 150), /still alive/) } finally { staying.kill('SIGKILL') }
})
