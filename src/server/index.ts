import { existsSync, mkdirSync, rmSync, statfsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { openDatabase, runMigrations, assertIntegrity } from './db'
import { createApp } from './app'
import { setupStatus } from './services/platform'
import { applyPendingRestore, getBackupStatus } from './services/backup'
import { createBackupScheduler } from './services/backup-scheduler'
import { reconcileUpdateState, updateRecoveryFatalExit } from './services/updates'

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
  // A demo/test reset starts from a clean installation: stale staged restores,
  // derived backup keys, restore logs and safety backups must not leak across
  // runs. Only paths owned by the backup feature under the test data dir are
  // removed.
  for (const name of ['restore-pending.json', 'restore-staging', 'restore-requests', 'restore-rollback', 'restore-log.json', 'backup.key', 'safety-backups', 'update-pending.json']) {
    rmSync(resolve(dataDir, name), { recursive: true, force: true })
  }
}

mkdirSync(dataDir, { recursive: true })

// SYS-14: if a verified restore was staged before the last shutdown, apply it
// BEFORE opening the database. The swap is atomic (same-volume renames) and is
// reconciled against the backup manifest; a failure rolls back to the previous
// data and is recorded in restore-log.json. A failed rollback stops startup
// rather than risk running on a half-applied installation.
try {
  const restored = applyPendingRestore(dataDir)
  if (restored.status === 'applied') {
    console.log(
      `[restore] Applied staged restore ${restored.restoreId ?? ''} (${restored.store?.name ?? 'unknown store'}); reconciliation passed ` +
        `(${restored.counts?.lots ?? 0} lots, ${restored.counts?.sales ?? 0} invoices, ${restored.counts?.users ?? 0} users, ${restored.counts?.attachments ?? 0} attachments).` +
        (restored.rollbackDir ? ` Rollback copy: ${restored.rollbackDir}` : ''),
    )
  } else if (restored.status === 'rolled_back') {
    console.error(`[restore] Staged restore ${restored.restoreId ?? ''} failed (${restored.error ?? 'verification failed'}) and was rolled back. The previous database is active. See restore-log.json.`)
  } else if (restored.status === 'failed') {
    console.error(`[restore] Staged restore was NOT applied (${restored.error ?? 'verification failed'}). The existing database was left untouched. See restore-log.json.`)
  }
} catch (error) {
  console.error(`[restore] CRITICAL: ${(error as Error).message}`)
  console.error('[restore] Startup stopped because a restore could not be rolled back safely. Do not delete data files; recover from the pre-restore safety backup, then start again.')
  process.exit(3)
}

try {
  if (existsSync(dataDir) && statfsSync(dataDir).bavail * statfsSync(dataDir).bsize < 20 * 1024 * 1024) {
    console.warn('Low disk space: less than 20 MB available in the data directory. Backups and postings may fail; free space before continuing.')
  }
} catch {
  /* statfs is best effort */
}

const db = openDatabase(dbPath)
runMigrations(db)
try {
  assertIntegrity(db)
} catch (error) {
  console.error(`[startup] Database integrity check failed: ${(error as Error).message}`)
  console.error('[startup] The database was NOT reset or overwritten. Close the app, keep a copy of the data folder, and restore a verified backup (see docs/operations/BACKUP-RESTORE.md).')
  try {
    db.close()
  } catch {}
  process.exit(4)
}

// SYS-15: reconcile an interrupted update before serving requests. The
// transaction is all-or-nothing, so a non-applied job means SQLite rolled the
// update back; the previous data stays live and the pre-update backup path is
// kept. Stale preflight tokens from a previous run are expired here.
//
// If the marker is unreadable/invalid, or an interrupted update cannot be
// reconciled safely (inconsistent schema / recovery failure), startup STOPS
// with a non-zero exit code. The marker and pre-update backup are kept; never
// continue with a half-reconciled update state.
try {
  const reconciled = reconcileUpdateState(db, dataDir, new Date())
  const fatalExit = updateRecoveryFatalExit(reconciled.recovery)
  if (fatalExit !== null) {
    console.error(
      `[update] CRITICAL: startup stopped because an interrupted update could not be reconciled safely (${reconciled.recovery.status}${reconciled.recovery.error ? `: ${reconciled.recovery.error}` : ''}${reconciled.recovery.markerError ? ` — ${reconciled.recovery.markerError}` : ''}).`,
    )
    console.error(
      `[update] The pending-update marker (${join(dataDir, 'update-pending.json')}) and the pre-update backup were kept. Do not delete them. Inspect Settings → Offline updates history (or update_log/update_jobs); to recover, restore the pre-update backup through Settings → Backup & restore, or contact the vendor.`,
    )
    console.error('[update] The old installation is not served automatically while an update is in an unknown state.')
    try {
      db.close()
    } catch {}
    process.exit(fatalExit)
  }
  if (reconciled.recovery.status === 'rolled_back') {
    console.log(`[update] Interrupted update ${reconciled.recovery.jobId ?? ''} was rolled back by SQLite; previous data is live. Pre-update backup remains available.`)
  } else if (reconciled.recovery.status === 'applied_cleanup') {
    console.log(`[update] Update ${reconciled.recovery.jobId ?? ''} had already committed; cleared the leftover pending marker.`)
  }
  if (reconciled.expiredValidations > 0) console.log(`[update] Expired ${reconciled.expiredValidations} stale update validation(s) from a previous run.`)
  if (reconciled.staleJobs > 0) console.log(`[update] Marked ${reconciled.staleJobs} stale in-progress update job(s) as rolled_back (the app restarted before they committed).`)
} catch (error) {
  console.error('[update] CRITICAL: startup update reconciliation failed; stopping rather than serving a possibly half-reconciled update state:', error)
  console.error('[update] The pending-update marker and pre-update backup (if any) were kept. Inspect them and restore the pre-update backup if needed.')
  try {
    db.close()
  } catch {}
  process.exit(3)
}

if (process.env.PHARMACY_SEED_DEMO === '1' && setupStatus(db).needsSetup) {
  const { seedDemo } = await import('./seed')
  seedDemo(db, { dataDir, now: new Date() })
  console.log('Seeded synthetic demo store and users (development only).')
}

const app = createApp({ db, dataDir, listenHost: host, listenPort: port })

const server = app.listen(port, host, () => {
  console.log(`Pharmacy POC listening at http://${host}:${port}`)
  console.log(`Data directory: ${dataDir}`)
  try {
    const store = db.prepare('SELECT id FROM stores ORDER BY created_at LIMIT 1').get() as { id: string } | undefined
    if (store) {
      for (const warning of getBackupStatus({ db, dataDir, storeId: store.id, now: new Date() }).warnings) {
        if (warning.severity === 'error') console.warn(`[backup] ${warning.code}: ${warning.message}${warning.action ? ` — ${warning.action}` : ''}`)
      }
    }
  } catch {
    /* startup status is diagnostic only */
  }
})

// SYS-14 scheduler: unref'd background timer. The snapshot/encryption/write work is
// synchronous on the event loop, so a large backup briefly pauses HTTP handling, but
// there is no network wait and a failure never stops the server. The same deterministic
// tick() is used in tests.
const scheduler = createBackupScheduler({ db, dataDir, now: () => new Date() })
scheduler.start({ intervalMs: 60_000, runOnStart: true })

function shutdown(): void {
  scheduler.stop()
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
