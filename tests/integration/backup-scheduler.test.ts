import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import { count, firstStoreId } from './sales-fixtures'
import { computeDueBackupKinds, createBackupScheduler, localDateKey, localHourKey } from '../../src/server/services/backup-scheduler'
import { getBackupSettings, getBackupStatus, getPendingRestoreInfo, type BackupStatus } from '../../src/server/services/backup'

vi.setConfig({ testTimeout: 180000, hookTimeout: 180000 })

const PASS = 'Synthetic-Backup-Passphrase-2026'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Local wall-clock date in December 2026 — the scheduler works in server local time. */
function at(hour: number, minute: number, day = 22): Date {
  return new Date(2026, 11, day, hour, minute, 0, 0)
}

type Session = Awaited<ReturnType<typeof login>>

async function ownerLogin(h: ReturnType<typeof makeHarness>): Promise<Session> {
  return login(h.app, DEMO.owner[0], DEMO.owner[1])
}

async function configure(h: ReturnType<typeof makeHarness>, owner: Session, dest: string, extra: Record<string, unknown> = {}): Promise<void> {
  const pass = await request(h.app).post('/api/backups/passphrase').set(authHeaders(owner)).send({ passphrase: PASS })
  expect(pass.status).toBe(200)
  const settings = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: dest, retainCount: 10, ...extra })
  expect(settings.status).toBe(200)
}

function runKinds(h: ReturnType<typeof makeHarness>): string[] {
  return (h.db.prepare('SELECT kind FROM backups ORDER BY created_at, rowid').all() as Array<{ kind: string }>).map((r) => r.kind)
}

function runStatuses(h: ReturnType<typeof makeHarness>): string[] {
  return (h.db.prepare('SELECT status FROM backups ORDER BY created_at, rowid').all() as Array<{ status: string }>).map((r) => r.status)
}

describe('SYS-14 backup scheduler determinism', () => {
  it('runs the daily slot at the configured local time and the optional hourly slot once per hour, with no duplicates on repeated ticks', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-sched-dest-')
    const owner = await ownerLogin(h)
    h.setNow(at(20, 0))
    await configure(h, owner, dest, { dailyEnabled: true, dailyTime: '21:00', hourlyEnabled: true, retainCount: 10 })
    const scheduler = createBackupScheduler({ db: h.db, dataDir: h.dir, now: () => h.now() })

    // Before the daily time, the hourly slot covers the open hour.
    const first = scheduler.tick(at(20, 30))
    expect(first).toHaveLength(1)
    expect(first[0]).toMatchObject({ kind: 'scheduled-hourly', status: 'verified' })
    expect(existsSync(first[0].archivePath ?? '')).toBe(true)
    // Ticking again in the same hour must not create a second archive.
    expect(scheduler.tick(at(20, 35))).toEqual([])
    expect(scheduler.tick(at(20, 59))).toEqual([])
    expect(runKinds(h)).toEqual(['scheduled-hourly'])

    // 21:00 local → the daily slot runs (and covers that hour's hourly slot).
    const daily = scheduler.tick(at(21, 0))
    expect(daily).toHaveLength(1)
    expect(daily[0]).toMatchObject({ kind: 'scheduled-daily', status: 'verified' })
    expect(scheduler.tick(at(21, 1))).toEqual([])
    expect(scheduler.tick(at(21, 45))).toEqual([])
    expect(runKinds(h)).toEqual(['scheduled-hourly', 'scheduled-daily'])

    // Later open hours each get exactly one hourly snapshot.
    expect(scheduler.tick(at(22, 0)).map((o) => o.kind)).toEqual(['scheduled-hourly'])
    expect(scheduler.tick(at(22, 20))).toEqual([])
    expect(scheduler.tick(at(23, 5)).map((o) => o.kind)).toEqual(['scheduled-hourly'])
    expect(scheduler.tick(at(23, 55))).toEqual([])

    // Next day: yesterday's runs must not suppress today's slots.
    expect(scheduler.tick(at(20, 59, 23)).map((o) => o.kind)).toEqual(['scheduled-hourly'])
    expect(scheduler.tick(at(21, 0, 23)).map((o) => o.kind)).toEqual(['scheduled-daily'])
    expect(scheduler.tick(at(21, 15, 23))).toEqual([])

    expect(runKinds(h)).toEqual([
      'scheduled-hourly', // day 22 20:30
      'scheduled-daily', // day 22 21:00
      'scheduled-hourly', // day 22 22:00
      'scheduled-hourly', // day 22 23:05
      'scheduled-hourly', // day 23 20:59
      'scheduled-daily', // day 23 21:00
    ])
    expect(runStatuses(h).every((s) => s === 'verified')).toBe(true)
    // Deterministic local slot keys used for the decision.
    expect(localDateKey(at(21, 0))).toBe('2026-12-22')
    expect(localHourKey(at(21, 0))).toBe('2026-12-22T21')
    // Retention 10 → all six archives remain on the destination.
    expect(readdirSync(dest).filter((f) => f.endsWith('.phb'))).toHaveLength(6)
  })

  it('attempts a failed slot once (no per-tick retry loop), records the failure, warns, and recovers at the next slot', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await ownerLogin(h)
    const blockerDir = tempDir('pharmacy-sched-blocker-')
    const blocker = join(blockerDir, 'regular-file')
    writeFileSync(blocker, 'blocks mkdir')
    const badDest = join(blocker, 'backups')
    const goodDest = tempDir('pharmacy-sched-good-')
    h.setNow(at(10, 0))
    await configure(h, owner, badDest, { hourlyEnabled: true, dailyEnabled: false })
    const scheduler = createBackupScheduler({ db: h.db, dataDir: h.dir, now: () => h.now() })
    const storeId = firstStoreId(h.db)

    const failed = scheduler.tick(at(10, 5))
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ kind: 'scheduled-hourly', status: 'failed', errorCode: 'DESTINATION_UNAVAILABLE' })
    expect(runStatuses(h)).toEqual(['failed'])
    // Same hour: no retry storm. The owner sees one failed run + the warning.
    expect(scheduler.tick(at(10, 10))).toEqual([])
    expect(scheduler.tick(at(10, 55))).toEqual([])
    expect(runStatuses(h)).toEqual(['failed'])

    const warned = getBackupStatus({ db: h.db, dataDir: h.dir, storeId, now: at(10, 15) })
    expect(warned.lastFailure).toMatchObject({ status: 'failed', errorCode: 'DESTINATION_UNAVAILABLE' })
    expect(warned.lastSuccess).toBeNull()
    expect(warned.warnings.find((w) => w.code === 'LAST_BACKUP_FAILED')).toMatchObject({ severity: 'error' })
    expect(warned.ok).toBe(false)

    // Next hour: a fresh attempt is allowed; still failing while the drive is unavailable.
    const failedAgain = scheduler.tick(at(11, 0))
    expect(failedAgain[0]).toMatchObject({ status: 'failed' })
    expect(runStatuses(h)).toEqual(['failed', 'failed'])

    // "Reconnect the drive": fix the destination, next slot succeeds.
    const fixed = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: goodDest, hourlyEnabled: true, dailyEnabled: false, retainCount: 10 })
    expect(fixed.status).toBe(200)
    const recovered = scheduler.tick(at(12, 0))
    expect(recovered).toHaveLength(1)
    expect(recovered[0]).toMatchObject({ kind: 'scheduled-hourly', status: 'verified' })
    expect(readdirSync(goodDest).filter((f) => f.endsWith('.phb'))).toHaveLength(1)

    const status = getBackupStatus({ db: h.db, dataDir: h.dir, storeId, now: at(12, 5) }) as BackupStatus
    expect(status.lastSuccess?.id).toBe(recovered[0].runId)
    expect(status.lastFailure?.errorCode).toBe('DESTINATION_UNAVAILABLE')
    expect(status.warnings.map((w) => w.code)).not.toContain('LAST_BACKUP_FAILED')
    expect(status.ok).toBe(true)
  })

  it('does not run when disabled, when the passphrase/key is missing, or while a restore is staged for the next restart', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-sched-guards-')
    const owner = await ownerLogin(h)
    const storeId = firstStoreId(h.db)
    const scheduler = createBackupScheduler({ db: h.db, dataDir: h.dir, now: () => h.now() })

    // Disabled by default → nothing due.
    expect(computeDueBackupKinds(h.db, storeId, getBackupSettings(h.db, storeId), at(12, 0))).toEqual([])
    expect(scheduler.tick(at(12, 0))).toEqual([])
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(0)

    h.setNow(at(9, 0))
    await configure(h, owner, dest, { hourlyEnabled: true, dailyEnabled: true, dailyTime: '21:00' })

    // Missing derived key: the scheduler refuses to write an unencrypted archive.
    rmSync(join(h.dir, 'backup.key'), { force: true })
    expect(scheduler.tick(at(10, 0))).toEqual([])
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(0)
    const noKey = getBackupStatus({ db: h.db, dataDir: h.dir, storeId, now: at(10, 5) })
    expect(noKey.passphraseConfigured).toBe(false)
    expect(noKey.warnings.map((w) => w.code)).toContain('BACKUP_PASSPHRASE_NOT_SET')

    // Restore the passphrase/key; a tick is now allowed at the next slot.
    await configure(h, owner, dest, { hourlyEnabled: true, dailyEnabled: true, dailyTime: '21:00' })
    // Stage a restore: while pending, the old DB must not be backed up again.
    const preflight = await request(h.app).post('/api/restore/preflight').set(authHeaders(owner)).send({ archivePath: join(dest, 'nonexistent.phb'), passphrase: PASS })
    expect(preflight.status).toBe(400) // no archive yet — first create one manually
    const manual = await request(h.app).post('/api/backups').set(authHeaders(owner)).send({})
    expect(manual.status).toBe(200)
    const pf2 = await request(h.app).post('/api/restore/preflight').set(authHeaders(owner)).send({ archivePath: manual.body.archivePath, passphrase: PASS })
    expect(pf2.status).toBe(200)
    const activated = await request(h.app).post('/api/restore/activate').set(authHeaders(owner)).send({
      archivePath: manual.body.archivePath,
      passphrase: PASS,
      preflightToken: pf2.body.token,
      confirmation: 'RESTORE',
    })
    expect(activated.status).toBe(200)
    expect(getPendingRestoreInfo(h.dir)).not.toBeNull()
    const runsBeforeTick = count(h.db, 'SELECT COUNT(*) FROM backups')
    expect(scheduler.tick(at(11, 0))).toEqual([])
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(runsBeforeTick)
    const pendingStatus = getBackupStatus({ db: h.db, dataDir: h.dir, storeId, now: at(11, 5) })
    expect(pendingStatus.pendingRestore?.restoreId).toBe(activated.body.restoreId)
    expect(pendingStatus.warnings.map((w) => w.code)).toContain('RESTORE_PENDING')

    // Cancel the staged restore: the schedule can run again.
    const cancelled = await request(h.app).post('/api/restore/cancel').set(authHeaders(owner)).send({})
    expect(cancelled.status).toBe(200)
    const resumed = scheduler.tick(at(11, 10))
    expect(resumed.map((o) => o.kind)).toEqual(['scheduled-hourly'])
    expect(resumed[0].status).toBe('verified')

    // start()/stop() lifecycle is explicit and does nothing when not started.
    const s2 = createBackupScheduler({ db: h.db, dataDir: h.dir, now: () => h.now(), intervalMs: 3_600_000 })
    expect(s2.isRunning()).toBe(false)
    s2.start({ runOnStart: false })
    expect(s2.isRunning()).toBe(true)
    s2.stop()
    expect(s2.isRunning()).toBe(false)
  })

  it('skips the daily slot until the configured time and reports the next run times', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-sched-time-')
    const owner = await ownerLogin(h)
    h.setNow(at(20, 0))
    await configure(h, owner, dest, { dailyEnabled: true, dailyTime: '21:00', hourlyEnabled: false })
    const storeId = firstStoreId(h.db)
    const settings = getBackupSettings(h.db, storeId)
    expect(computeDueBackupKinds(h.db, storeId, settings, at(20, 59))).toEqual([])
    expect(computeDueBackupKinds(h.db, storeId, settings, at(21, 0))).toEqual(['scheduled-daily'])
    const status = getBackupStatus({ db: h.db, dataDir: h.dir, storeId, now: at(20, 30) })
    expect(status.schedule.nextDailyAt).toBe(at(21, 0).toISOString())
    expect(status.schedule.nextHourlyAt).toBeNull()

    const scheduler = createBackupScheduler({ db: h.db, dataDir: h.dir, now: () => h.now() })
    expect(scheduler.tick(at(20, 59))).toEqual([])
    expect(scheduler.tick(at(21, 0)).map((o) => o.kind)).toEqual(['scheduled-daily'])
    // No hourly slot is configured, so 22:00 does nothing.
    expect(scheduler.tick(at(22, 0))).toEqual([])
    expect(runKinds(h)).toEqual(['scheduled-daily'])
  })
})
