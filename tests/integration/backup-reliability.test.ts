import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import { TINY_PNG_BASE64, count, para80, productRow } from './sales-fixtures'
import { openDatabase, runMigrations } from '../../src/server/db'
import { createApp } from '../../src/server/app'
import {
  applyPendingRestore,
  computeAggregates,
  getBackupStatus,
  getPendingRestoreInfo,
  readRestoreLog,
  RESTORE_PENDING_FILE,
  type BackupStatus,
} from '../../src/server/services/backup'
import { openArchive } from '../../src/server/services/backup-archive'
import { firstStoreId } from './sales-fixtures'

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

type Session = Awaited<ReturnType<typeof login>>

async function ownerLogin(h: ReturnType<typeof makeHarness>): Promise<Session> {
  return login(h.app, DEMO.owner[0], DEMO.owner[1])
}

async function configure(h: ReturnType<typeof makeHarness>, owner: Session, dest: string, extra: Record<string, unknown> = {}): Promise<void> {
  const pass = await request(h.app).post('/api/backups/passphrase').set(authHeaders(owner)).send({ passphrase: PASS })
  expect(pass.status).toBe(200)
  const settings = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: dest, retainCount: 5, ...extra })
  expect(settings.status).toBe(200)
}

async function backup(h: ReturnType<typeof makeHarness>, owner: Session) {
  return request(h.app).post('/api/backups').set(authHeaders(owner)).send({})
}

/** Capture an active prescription with an encrypted attachment (needed to exercise attachment rollback). */
async function addRxAttachment(h: ReturnType<typeof makeHarness>): Promise<string> {
  const cashier = await login(h.app, DEMO.cashier[0], DEMO.cashier[1])
  const azith = productRow(h.db, 'DEMO-AZITH-250')
  const rx = await request(h.app).post('/api/prescriptions').set(authHeaders(cashier)).send({
    patient: { name: 'Synthetic Rollback Patient', age: 33, gender: 'F', phone: '9000000188', address: '3 Rollback Lane' },
    prescriber: { name: 'Dr Rollback', regNo: 'REG-RB-1', address: '4 Rollback Clinic Road' },
    rxDate: '2026-12-20',
    reference: 'RX-ROLLBACK-001',
    notes: 'Synthetic rollback fixture',
    lines: [{ productId: azith.id, authorizedQtyBase: 6, prescribedText: 'Azith 250 — 1 strip' }],
    attachment: { base64: TINY_PNG_BASE64, mime: 'image/png', filename: 'rx-rollback.png' },
  })
  expect(rx.status).toBe(200)
  return rx.body.id as string
}

/** Add one more cash sale so the live DB can be distinguished from an earlier backup. */
async function addSale(h: ReturnType<typeof makeHarness>, key: string): Promise<string> {
  const cashier = await login(h.app, DEMO.cashier[0], DEMO.cashier[1])
  const existing = h.db.prepare("SELECT id FROM products WHERE sku_code = 'TEST-PARA-80'").get() as { id: string } | undefined
  const productId = existing?.id ?? para80(h.db).productId
  const quote = await request(h.app).post('/api/sales/quote').set(authHeaders(cashier)).send({ items: [{ productId, unitCode: 'tablet', qtyUnits: 1 }] })
  expect(quote.status).toBe(200)
  const sale = await request(h.app).post('/api/sales').set(authHeaders(cashier)).send({
    idempotencyKey: key,
    items: [{ productId, unitCode: 'tablet', qtyUnits: 1 }],
    tenders: [{ mode: 'cash', amountPaise: quote.body.totals.totalPaise, tenderedPaise: quote.body.totals.totalPaise }],
  })
  expect(sale.status).toBe(200)
  return sale.body.sale.id as string
}

describe('SYS-14 retention, status and failed-backup warning', () => {
  it('keeps the newest N dated archives, never deletes unrelated files, and records every run', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-retention-')
    const owner = await ownerLogin(h)
    await configure(h, owner, dest, { retainCount: 2 })
    writeFileSync(join(dest, 'unrelated-notes.txt'), 'do not delete me')

    // Advance the clock so generations have distinct names/timestamps.
    h.setNow(new Date('2026-12-22T09:00:00.000Z'))
    const b1 = await backup(h, owner)
    h.setNow(new Date('2026-12-22T09:05:00.000Z'))
    const b2 = await backup(h, owner)
    h.setNow(new Date('2026-12-22T09:10:00.000Z'))
    const b3 = await backup(h, owner)
    expect([b1.status, b2.status, b3.status]).toEqual([200, 200, 200])
    expect(b3.body.retention.deleted).toEqual([b1.body.filename])
    const files = readdirSync(dest).sort()
    expect(files).toEqual([b2.body.filename, b3.body.filename, 'unrelated-notes.txt'].sort())
    expect(existsSync(b1.body.archivePath)).toBe(false)
    expect(existsSync(b2.body.archivePath)).toBe(true)
    expect(existsSync(b3.body.archivePath)).toBe(true)
    expect(readFileSync(join(dest, 'unrelated-notes.txt'), 'utf8')).toBe('do not delete me')

    const list = await request(h.app).get('/api/backups?limit=10').set(authHeaders(owner))
    expect(list.status).toBe(200)
    expect(list.body.items).toHaveLength(3)
    expect(list.body.items.map((run: { id: string }) => run.id)).toEqual([b3.body.id, b2.body.id, b1.body.id])

    const status = await request(h.app).get('/api/backups/status').set(authHeaders(owner))
    expect(status.body.lastSuccess.id).toBe(b3.body.id)
    expect(status.body.lastFailure).toBeNull()
    // The test data dir and the temp destination are on the same volume.
    expect(status.body.warnings.map((w: { code: string }) => w.code)).toContain('DESTINATION_SAME_DEVICE')
    expect(status.body.warnings.map((w: { code: string }) => w.code)).not.toContain('LAST_BACKUP_FAILED')
  })

  it('records a failed destination run, surfaces an actionable warning, and clears the warning after a later success', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await ownerLogin(h)
    const blocker = join(tempDir('pharmacy-blocker-'), 'not-a-directory')
    writeFileSync(blocker, 'a regular file blocks mkdir')
    const badDest = join(blocker, 'pharmacy-backups')
    const goodDest = tempDir('pharmacy-good-dest-')
    await configure(h, owner, badDest)
    const beforeFailures = count(h.db, "SELECT COUNT(*) FROM backups WHERE status = 'failed'")

    const failed = await backup(h, owner)
    expect(failed.status).toBe(503)
    expect(failed.body.error.code).toBe('DESTINATION_UNAVAILABLE')
    expect(failed.body.error.details.hint).toMatch(/Connect the backup drive/i)
    expect(failed.body.error.details.runId).toBeTruthy()
    expect(count(h.db, "SELECT COUNT(*) FROM backups WHERE status = 'failed'")).toBe(beforeFailures + 1)

    const status1 = (await request(h.app).get('/api/backups/status').set(authHeaders(owner))).body as BackupStatus
    expect(status1.ok).toBe(false)
    expect(status1.lastSuccess).toBeNull()
    expect(status1.lastFailure).toMatchObject({ status: 'failed', errorCode: 'DESTINATION_UNAVAILABLE', kind: 'manual' })
    const warning = status1.warnings.find((w) => w.code === 'LAST_BACKUP_FAILED')
    expect(warning).toMatchObject({ severity: 'error' })
    expect(warning?.message).toMatch(/backup attempt failed/i)
    expect(warning?.action).toMatch(/Connect the backup drive/i)

    // Fix the destination and run a manual backup: it succeeds and the
    // last-failure warning is no longer the current state.
    const fixed = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: goodDest, retainCount: 5 })
    expect(fixed.status).toBe(200)
    const ok = await backup(h, owner)
    expect(ok.status).toBe(200)
    expect(ok.body.status).toBe('verified')
    const status2 = (await request(h.app).get('/api/backups/status').set(authHeaders(owner))).body as BackupStatus
    expect(status2.lastSuccess?.id).toBe(ok.body.id)
    expect(status2.lastFailure?.errorCode).toBe('DESTINATION_UNAVAILABLE')
    expect(status2.warnings.map((w) => w.code)).not.toContain('LAST_BACKUP_FAILED')
    expect(status2.ok).toBe(true)
  })

  it('validates schedule settings and the passphrase, without recording a failed backup for bad operator input', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await ownerLogin(h)
    const dest = tempDir('pharmacy-settings-')
    const storeId = firstStoreId(h.db)

    // Enabling a schedule before a passphrase exists is rejected with guidance.
    const noPass = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: dest, dailyEnabled: true, dailyTime: '21:00' })
    expect(noPass.status).toBe(400)
    expect(noPass.body.error.code).toBe('BACKUP_PASSPHRASE_NOT_SET')
    // Relative destination, bad time and bad retention are rejected.
    const weakPass = await request(h.app).post('/api/backups/passphrase').set(authHeaders(owner)).send({ passphrase: 'short' })
    expect(weakPass.status).toBe(422)
    expect(weakPass.body.error.code).toBe('BACKUP_PASSPHRASE_WEAK')
    for (const body of [
      { destinationDir: 'relative/backups' },
      { destinationDir: dest, dailyTime: '25:99' },
      { destinationDir: dest, retainCount: 0 },
      { destinationDir: dest, retainCount: 999 },
      { dailyEnabled: true },
    ]) {
      const res = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send(body)
      expect(res.status, JSON.stringify(body)).toBe(400)
    }
    expect(getBackupStatus({ db: h.db, dataDir: h.dir, storeId, now: h.now() }).settings.dailyEnabled).toBe(false)

    // No backup can start before the passphrase is set (destination configured).
    const destOnly = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: dest })
    expect(destOnly.status).toBe(200)
    const beforeNoPass = await request(h.app).post('/api/backups').set(authHeaders(owner)).send({})
    expect(beforeNoPass.status).toBe(409)
    expect(beforeNoPass.body.error.code).toBe('BACKUP_PASSPHRASE_NOT_SET')

    await configure(h, owner, dest, { dailyEnabled: true, dailyTime: '21:00', hourlyEnabled: true, retainCount: 7 })
    const saved = getBackupStatus({ db: h.db, dataDir: h.dir, storeId, now: h.now() })
    expect(saved.settings).toMatchObject({ destinationDir: dest, dailyEnabled: true, dailyTime: '21:00', hourlyEnabled: true, retainCount: 7 })
    expect(saved.schedule.nextDailyAt).toBeTruthy()
    expect(saved.schedule.nextHourlyAt).toBeTruthy()

    // A wrong passphrase on a manual backup is operator input, not a failed run.
    const failuresBefore = count(h.db, "SELECT COUNT(*) FROM backups WHERE status = 'failed'")
    const mismatch = await request(h.app).post('/api/backups').set(authHeaders(owner)).send({ passphrase: 'Wrong-Passphrase-2026' })
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe('BACKUP_PASSPHRASE_MISMATCH')
    expect(count(h.db, "SELECT COUNT(*) FROM backups WHERE status = 'failed'")).toBe(failuresBefore)
    // The configured passphrase still works when supplied explicitly.
    const ok = await request(h.app).post('/api/backups').set(authHeaders(owner)).send({ passphrase: PASS })
    expect(ok.status).toBe(200)
  })

  it('preflights disk space before backup and before restore, and refuses activation when space is insufficient', async () => {
    // First create a valid archive on a normal installation.
    const source = makeHarness()
    cleanups.push(source.close)
    const srcOwner = await ownerLogin(source)
    const srcDest = tempDir('pharmacy-disk-src-')
    await configure(source, srcOwner, srcDest)
    await addSale(source, 'disk-src-sale')
    const created = await backup(source, srcOwner)
    expect(created.status).toBe(200)
    const archivePath = created.body.archivePath as string
    source.close({ keepData: true })

    // Backup disk precheck: destination reports almost no free space.
    const lowBackup = makeHarness({ backupFreeBytes: () => 1024 * 1024 })
    cleanups.push(lowBackup.close)
    const lowOwner = await ownerLogin(lowBackup)
    const lowDest = tempDir('pharmacy-disk-low-')
    await configure(lowBackup, lowOwner, lowDest)
    const failed = await backup(lowBackup, lowOwner)
    expect(failed.status).toBe(503)
    expect(failed.body.error.code).toBe('DISK_SPACE_INSUFFICIENT')
    expect(failed.body.error.details).toMatchObject({ causeCode: 'DISK_SPACE_INSUFFICIENT' })
    expect(failed.body.error.details.hint).toMatch(/Free space/i)
    const lowStatus = (await request(lowBackup.app).get('/api/backups/status').set(authHeaders(lowOwner))).body as BackupStatus
    expect(lowStatus.lastFailure).toMatchObject({ errorCode: 'DISK_SPACE_INSUFFICIENT', status: 'failed' })
    expect(lowStatus.warnings.some((w) => w.code === 'LAST_BACKUP_FAILED' && w.severity === 'error')).toBe(true)
    expect(existsSync(lowDest) ? readdirSync(lowDest).filter((f) => f.endsWith('.phb')).length : 0).toBe(0)

    // Restore precheck: a fresh installation with almost no free space.
    const freshDir = tempDir('pharmacy-disk-fresh-')
    const lowFresh = makeHarness({ seed: false, dataDir: freshDir, backupFreeBytes: () => 1024 * 1024 })
    cleanups.push(() => {
      try {
        lowFresh.close({ keepData: true })
      } catch {}
    })
    const preflight = await request(lowFresh.app).post('/api/setup/restore/preflight').send({ archivePath, passphrase: PASS })
    expect(preflight.status).toBe(200)
    expect(preflight.body.summary.space.sufficient).toBe(false)
    expect(preflight.body.summary.space.freeBytes).toBe(1024 * 1024)
    expect(preflight.body.summary.space.requiredBytes).toBeGreaterThan(1024 * 1024)
    const activated = await request(lowFresh.app).post('/api/setup/restore/activate').send({
      archivePath,
      passphrase: PASS,
      preflightToken: preflight.body.token,
      confirmation: 'RESTORE',
    })
    expect(activated.status).toBe(409)
    expect(activated.body.error.code).toBe('DISK_SPACE_INSUFFICIENT')
    expect(existsSync(join(freshDir, RESTORE_PENDING_FILE))).toBe(false)
    expect((await request(lowFresh.app).get('/api/setup/status')).body.needsSetup).toBe(true)
  })
})

describe('SYS-14 guided restore on an existing installation: safety backup, cancel, restart apply and rollback', () => {
  it('takes an encrypted pre-restore safety backup, allows cancellation, then applies on restart and reconciles', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-existing-dest-')
    const owner = await ownerLogin(h)
    await addSale(h, 'existing-backup-sale')
    await configure(h, owner, dest)
    const backupA = await backup(h, owner)
    expect(backupA.status).toBe(200)
    const backupSales = count(h.db, 'SELECT COUNT(*) FROM sales')
    const backupAggregates = computeAggregates(h.db)

    // New data after the backup: this must be replaced by the restore.
    const laterSale = await addSale(h, 'existing-later-sale')
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(backupSales + 1)

    // Preflight + activate: stages and creates a safety backup, live DB untouched.
    const preflight = await request(h.app).post('/api/restore/preflight').set(authHeaders(owner)).send({ archivePath: backupA.body.archivePath, passphrase: PASS })
    expect(preflight.status).toBe(200)
    expect(preflight.body.summary.freshInstallation).toBe(false)
    expect(preflight.body.summary.current.counts.sales).toBe(backupSales + 1)
    expect(preflight.body.summary.countsDelta.find((row: { table: string }) => row.table === 'sales')).toMatchObject({ backup: backupSales, current: backupSales + 1, delta: -1 })
    expect(preflight.body.summary.countsDelta.find((row: { table: string }) => row.table === 'lots')).toMatchObject({ delta: 0 })

    const activated = await request(h.app).post('/api/restore/activate').set(authHeaders(owner)).send({
      archivePath: backupA.body.archivePath,
      passphrase: PASS,
      preflightToken: preflight.body.token,
      confirmation: 'RESTORE',
    })
    expect(activated.status).toBe(200)
    expect(activated.body.status).toBe('restart_required')
    expect(activated.body.safetyBackupPath).toBeTruthy()
    expect(existsSync(activated.body.safetyBackupPath)).toBe(true)
    const safetyBytes = readFileSync(activated.body.safetyBackupPath)
    const safety = openArchive(safetyBytes, { passphrase: PASS })
    expect(safety.manifest.kind).toBe('pre-restore')
    expect(safety.manifest.counts.sales).toBe(backupSales + 1) // safety backup protects the *current* data
    expect(safety.manifest.counts.sales).toBe(backupSales + 1)
    // Before the restart the live database still has the later sale.
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(backupSales + 1)
    expect(getPendingRestoreInfo(h.dir)?.safetyBackupPath).toBe(activated.body.safetyBackupPath)

    // Cancelling a staged restore removes the marker and leaves data untouched.
    const cancelled = await request(h.app).post('/api/restore/cancel').set(authHeaders(owner)).send({})
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.cancelled).toBe(true)
    expect(existsSync(join(h.dir, RESTORE_PENDING_FILE))).toBe(false)
    expect(getPendingRestoreInfo(h.dir)).toBeNull()
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(backupSales + 1)

    // Stage the restore again and apply it through the startup path.
    const preflight2 = await request(h.app).post('/api/restore/preflight').set(authHeaders(owner)).send({ archivePath: backupA.body.archivePath, passphrase: PASS })
    expect(preflight2.status).toBe(200)
    const activated2 = await request(h.app).post('/api/restore/activate').set(authHeaders(owner)).send({
      archivePath: backupA.body.archivePath,
      passphrase: PASS,
      preflightToken: preflight2.body.token,
      confirmation: 'RESTORE',
    })
    expect(activated2.status).toBe(200)
    h.close({ keepData: true })

    const applied = applyPendingRestore(h.dir)
    expect(applied).toMatchObject({ applied: true, status: 'applied', reconciled: true })
    expect(applied.safetyBackupPath).toBe(activated2.body.safetyBackupPath)
    expect(existsSync(join(h.dir, 'restore-rollback'))).toBe(true)
    const log = readRestoreLog(h.dir)
    expect(log.at(-1)).toMatchObject({ status: 'applied', restoreId: activated2.body.restoreId })

    const restoredDb = openDatabase(join(h.dir, 'pharmacy.db'))
    cleanups.push(() => {
      try {
        restoredDb.close()
      } catch {}
    })
    runMigrations(restoredDb)
    expect(count(restoredDb, 'SELECT COUNT(*) FROM sales')).toBe(backupSales)
    expect(computeAggregates(restoredDb)).toEqual(backupAggregates)
    expect(restoredDb.prepare('SELECT id FROM sales WHERE id = ?').get(laterSale)).toBeUndefined()
    expect(count(restoredDb, "SELECT COUNT(*) FROM audit_events WHERE action = 'backup.restore.applied'")).toBe(1)
    // The safety backup is still on disk for manual rollback.
    expect(existsSync(activated2.body.safetyBackupPath)).toBe(true)
    // The app works after the restart and the archived owner can sign in.
    const app2 = createApp({ db: restoredDb, dataDir: h.dir, now: () => h.now() })
    const owner2 = await login(app2, 'owner', 'Owner#2026')
    expect(owner2.body.user.roles).toContain('owner')
    const saleList = await request(app2).get('/api/sales').set(authHeaders(owner2))
    expect(saleList.status).toBe(200)
    expect(saleList.body.items.map((s: { id: string }) => s.id)).not.toContain(laterSale)
  })

  it('rolls back to the previous database when a staged restore fails verification after the file swap', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-rollback-dest-')
    const owner = await ownerLogin(h)
    await addSale(h, 'rollback-backup-sale')
    const rxId = await addRxAttachment(h)
    await configure(h, owner, dest)
    const backupA = await backup(h, owner)
    expect(backupA.status).toBe(200)
    const backupSales = count(h.db, 'SELECT COUNT(*) FROM sales')
    const laterSale = await addSale(h, 'rollback-later-sale')
    const liveSalesBefore = count(h.db, 'SELECT COUNT(*) FROM sales')
    expect(liveSalesBefore).toBe(backupSales + 1)

    const preflight = await request(h.app).post('/api/restore/preflight').set(authHeaders(owner)).send({ archivePath: backupA.body.archivePath, passphrase: PASS })
    expect(preflight.status).toBe(200)
    const activated = await request(h.app).post('/api/restore/activate').set(authHeaders(owner)).send({
      archivePath: backupA.body.archivePath,
      passphrase: PASS,
      preflightToken: preflight.body.token,
      confirmation: 'RESTORE',
    })
    expect(activated.status).toBe(200)

    // Simulate a staged attachment that is corrupt but still matches its marker
    // checksum, so the pre-swap checks pass and the post-swap reconciliation
    // must detect the bad attachment and roll back.
    const markerPath = join(h.dir, RESTORE_PENDING_FILE)
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as {
      restoreId: string
      stageDir: string
      files: Array<{ path: string; sha256: string; size: number }>
    }
    const attachment = marker.files.find((f) => f.path.startsWith('attachments/'))
    expect(attachment).toBeTruthy()
    const stagedAttachment = join(h.dir, marker.stageDir, attachment!.path)
    const tampered = Buffer.from(readFileSync(stagedAttachment))
    tampered[0] ^= 0xff
    writeFileSync(stagedAttachment, tampered)
    const { createHash } = await import('node:crypto')
    attachment!.sha256 = createHash('sha256').update(tampered).digest('hex')
    attachment!.size = tampered.length
    writeFileSync(markerPath, JSON.stringify(marker, null, 2))
    h.close({ keepData: true })

    const applied = applyPendingRestore(h.dir)
    expect(applied).toMatchObject({ applied: false, status: 'rolled_back', error: 'RESTORE_RECONCILIATION_FAILED' })
    expect(existsSync(markerPath)).toBe(false)
    expect(readRestoreLog(h.dir).at(-1)).toMatchObject({ status: 'rolled_back' })

    // The previous database is active again, with the later sale intact.
    const rolledBackDb = openDatabase(join(h.dir, 'pharmacy.db'))
    cleanups.push(() => {
      try {
        rolledBackDb.close()
      } catch {}
    })
    runMigrations(rolledBackDb)
    expect(count(rolledBackDb, 'SELECT COUNT(*) FROM sales')).toBe(liveSalesBefore)
    expect(rolledBackDb.prepare('SELECT id FROM sales WHERE id = ?').get(laterSale)).toBeDefined()
    expect(count(rolledBackDb, "SELECT COUNT(*) FROM audit_events WHERE action = 'backup.restore.applied'")).toBe(0)
    // And the restored (backup) data was not left in place.
    expect(existsSync(join(h.dir, 'restore-rollback', activated.body.restoreId))).toBe(true)
  })
})
