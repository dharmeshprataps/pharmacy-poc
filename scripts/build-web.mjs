// The API/domain PRs land before the UI PR. Until the SPA entry exists, a
// server-only build is still valid; once src/client/index.html is present this
// runs the real Vite build.
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'

if (!existsSync('src/client/index.html')) {
  console.log('No src/client/index.html yet — skipping web build (API-only branch).')
  process.exit(0)
}
const result = spawnSync(process.execPath, ['node_modules/vite/bin/vite.js', 'build'], { stdio: 'inherit' })
process.exit(result.status ?? 1)
