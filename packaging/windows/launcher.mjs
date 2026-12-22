// Portable launcher for the Pharmacy POC Windows package.
// Responsibilities: pick a free local port, start server.mjs with the persistent
// data directory, wait until /api/health responds, then open the default browser.
// Uses only Node built-ins so it runs on the bundled node.exe with no install.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const appDir = dirname(fileURLToPath(import.meta.url))
const isWindows = process.platform === 'win32'
const defaultDataDir = isWindows
  ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'PharmacyPOC', 'data')
  : join(homedir(), '.local', 'share', 'PharmacyPOC', 'data')
const dataDir = process.env.PHARMACY_DATA_DIR || defaultDataDir
const basePort = Number.parseInt(process.env.PHARMACY_PORT || '4310', 10)
const noBrowser = process.env.PHARMACY_NO_BROWSER === '1' || process.argv.includes('--no-browser')
const serverPath = join(appDir, 'server.mjs')

function portAvailable(port) {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    probe.listen(port, '127.0.0.1')
  })
}

async function pickPort(start) {
  const first = Number.isFinite(start) && start > 0 && start < 65535 ? start : 4310
  for (let offset = 0; offset < 40; offset += 1) {
    const candidate = first + offset
    if (candidate > 65535) break
    // eslint-disable-next-line no-await-in-loop
    if (await portAvailable(candidate)) return candidate
  }
  throw new Error(`No free local port found in range ${first}-${first + 39}. Set PHARMACY_PORT to choose one.`)
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitForHealth(url, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'no response yet'
  while (Date.now() < deadline) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) })
      if (res.ok) return true
      lastError = `HTTP ${res.status}`
    } catch (error) {
      lastError = String(error?.message ?? error)
    }
    // eslint-disable-next-line no-await-in-loop
    await wait(350)
  }
  console.error(`Server did not become healthy in time (${lastError}).`)
  return false
}

function openBrowser(url) {
  try {
    if (isWindows) {
      spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true, windowsHide: true }).unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).unref()
    } else {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
    }
  } catch (error) {
    console.error(`Could not open the browser automatically: ${error?.message ?? error}`)
    console.error(`Open ${url} manually.`)
  }
}

async function main() {
  if (!existsSync(serverPath)) {
    console.error(`Missing server.mjs next to launcher (${appDir}).`)
    process.exit(1)
  }
  mkdirSync(dataDir, { recursive: true })
  const port = await pickPort(basePort)
  const url = `http://127.0.0.1:${port}`
  const env = {
    ...process.env,
    PHARMACY_HOST: '127.0.0.1',
    PHARMACY_PORT: String(port),
    PHARMACY_DATA_DIR: dataDir,
  }
  console.log('Pharmacy POC - offline pharmacy workspace')
  console.log(`App folder:  ${appDir}`)
  console.log(`Data folder: ${dataDir}`)
  console.log(`Starting local server at ${url} ...`)
  const child = spawn(process.execPath, [serverPath], { cwd: appDir, env, stdio: 'inherit' })
  let closing = false
  const stop = () => {
    if (closing) return
    closing = true
    if (!child.killed) child.kill()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  child.on('exit', (code, signal) => {
    if (!closing && code !== 0 && code !== null) {
      console.error(`Server exited unexpectedly (code ${code}${signal ? `, signal ${signal}` : ''}).`)
    }
    process.exit(code ?? 0)
  })
  const healthy = await waitForHealth(url, 30000)
  if (!healthy) {
    stop()
    process.exit(1)
  }
  console.log(`Ready. Open ${url} in your browser. Keep this window open while using the app; press Ctrl+C to stop.`)
  if (!noBrowser) openBrowser(url)
}

main().catch((error) => {
  console.error(error?.stack ?? String(error))
  process.exit(1)
})
