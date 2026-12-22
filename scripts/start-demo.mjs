#!/usr/bin/env node
// Local demo launcher: always points the server at this checkout's .data
// directory (the reset guard only permits test/demo directories), seeds the
// synthetic demonstration store, resets it, and serves the built app.
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { existsSync } from 'node:fs'

const root = process.cwd()
const server = resolve(root, 'dist', 'server.mjs')
if (!existsSync(server)) {
  console.error('dist/server.mjs is missing. Run "npm run build" first (npm run demo does this for you).')
  process.exit(1)
}
const child = spawn(process.execPath, [server], {
  stdio: 'inherit',
  cwd: root,
  env: {
    ...process.env,
    PHARMACY_DATA_DIR: resolve(root, '.data'),
    PHARMACY_SEED_DEMO: '1',
    PHARMACY_RESET_DATA: '1',
  },
})
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal))
}
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal)
  else process.exit(code ?? 0)
})
