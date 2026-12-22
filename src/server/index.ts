import { existsSync, mkdirSync, rmSync, statfsSync } from 'node:fs'
import { resolve } from 'node:path'
import { openDatabase, runMigrations, assertIntegrity } from './db'
import { createApp } from './app'
import { setupStatus } from './services/platform'

const port = Number(process.env.PHARMACY_PORT ?? 4310)
const host = process.env.PHARMACY_HOST ?? '127.0.0.1'
const dataDir = resolve(process.env.PHARMACY_DATA_DIR ?? resolve(process.cwd(), 'data'))
const dbPath = resolve(process.env.PHARMACY_DB_PATH ?? resolve(dataDir, 'pharmacy.db'))

if (process.env.PHARMACY_RESET_DATA === '1') {
  if (!dataDir.includes('.e2e-data') && !dataDir.includes('.data') && !dataDir.includes('/tmp/')) {
    console.error(`Refusing to reset data outside a test/demo directory: ${dataDir}`)
    process.exit(2)
  }
  for (const suffix of ['', '-wal', '-shm']) rmSync(resolve(dataDir, 'pharmacy.db' + suffix), { force: true })
  rmSync(resolve(dataDir, 'attachments'), { recursive: true, force: true })
}

mkdirSync(dataDir, { recursive: true })
try {
  if (existsSync(dataDir) && statfsSync(dataDir).bavail * statfsSync(dataDir).bsize < 20 * 1024 * 1024) {
    console.warn('Low disk space: less than 20 MB available in the data directory.')
  }
} catch {
  /* statfs is best effort */
}

const db = openDatabase(dbPath)
runMigrations(db)
assertIntegrity(db)

if (process.env.PHARMACY_SEED_DEMO === '1' && setupStatus(db).needsSetup) {
  const { seedDemo } = await import('./seed')
  seedDemo(db, { dataDir, now: new Date() })
  console.log('Seeded synthetic demo store and users (development only).')
}

const app = createApp({ db, dataDir, listenHost: host, listenPort: port })

const server = app.listen(port, host, () => {
  console.log(`Pharmacy POC listening at http://${host}:${port}`)
  console.log(`Data directory: ${dataDir}`)
})

function shutdown(): void {
  server.close(() => {
    try {
      db.close()
    } catch {}
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
