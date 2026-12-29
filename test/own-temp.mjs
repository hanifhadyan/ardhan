// Import first in a test file that reads the temp folder or runs `ardhan clean` or `_exec`: both prune old `ardhan-*` entries,
// and no test may delete from the machine's own temp folder.
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.TMPDIR = process.env.TEMP = process.env.TMP = realpathSync(mkdtempSync(join(tmpdir(), 'ardhan-test-')))
