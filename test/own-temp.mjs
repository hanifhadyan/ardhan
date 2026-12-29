// Import first in a test file that imports the CLI or src/host.js, or reads the temp folder. `ardhan clean`, `_exec` and
// foreground runs prune old `ardhan-*` entries, and no test may delete from the machine's own temp folder.
import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ARDHAN_SYSTEM_TMP beside a temp folder that is no `ardhan-tmp` also keeps useTempDir off the drive folder (src/temp.js)
process.env.TMPDIR = process.env.TEMP = process.env.TMP = process.env.ARDHAN_SYSTEM_TMP = realpathSync(mkdtempSync(join(tmpdir(), 'ardhan-test-')))
