import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import { TINY_PNG_BASE64, count, createCustomer, para80, productRow } from './sales-fixtures'
import { openDatabase, runMigrations } from '../../src/server/db'
import { MIGRATIONS } from '../../src/server/migrations'
import { createApp } from '../../src/server/app'
import {
  applyPendingRestore,
  BACKUP_KEY_FILE,
  computeAggregates,
  computeReconciliation,
  getPendingRestoreInfo,
  readRestoreLog,
  RESTORE_PENDING_FILE,
  type BackupStatus,
} from '../../src/server/services/backup'

// scrypt logins + FULL-sync SQLite on a shared host: keep generous limits.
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

async function sessions(h: ReturnType<typeof makeHarness>, roles: Array<'owner' | 'cashier' | 'pharmacist' | 'accountant' | 'stock'> = ['owner']): Promise<Record<string, Session>> {
  const out: Record<string, Session> = {}
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

async function configureBackup(h: ReturnType<typeof makeHarness>, owner: Session, dest: string): Promise<void> {
  const pass = await request(h.app).post('/api/backups/passphrase').set(authHeaders(owner)).send({ passphrase: PASS })
  expect(pass.status).toBe(200)
  const settings = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: dest, retainCount: 5, dailyEnabled: false, hourlyEnabled: false })
  expect(settings.status).toBe(200)
}

async function createBackupViaApi(h: ReturnType<typeof makeHarness>, owner: Session) {
  return request(h.app).post('/api/backups').set(authHeaders(owner)).send({})
}

/** Build the synthetic roundtrip dataset: stock movements, invoices, a credit balance, users, store settings and an Rx attachment. */
async function buildRoundtripDataset(h: ReturnType<typeof makeHarness>, s: Record<string, Session>) {
  const para = para80(h.db)
  const quote = await request(h.app).post('/api/sales/quote').set(authHeaders(s.cashier)).send({
    items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
  })
  expect(quote.status).toBe(200)
  const cashTotal = quote.body.totals.totalPaise
  const cashSale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
    idempotencyKey: 'backup-roundtrip-cash',
    items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
    tenders: [{ mode: 'cash', amountPaise: cashTotal, tenderedPaise: cashTotal }],
  })
  expect(cashSale.status).toBe(200)

  const customerId = createCustomer(h.db, { name: 'Backup Roundtrip Credit Customer', creditLimitPaise: 500000 })
  const creditQuote = await request(h.app).post('/api/sales/quote').set(authHeaders(s.cashier)).send({
    customerId,
    items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 2 }],
  })
  expect(creditQuote.status).toBe(200)
  const creditSale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
    idempotencyKey: 'backup-roundtrip-credit',
    customerId,
    items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 2 }],
    tenders: [{ mode: 'credit', amountPaise: creditQuote.body.totals.totalPaise }],
  })
  expect(creditSale.status).toBe(200)

  // Active prescription with an encrypted attachment (the protected Rx artefact
  // that must survive the roundtrip and stay readable by a pharmacist).
  const azith = productRow(h.db, 'DEMO-AZITH-250')
  const rx = await request(h.app).post('/api/prescriptions').set(authHeaders(s.cashier)).send({
    patient: { name: 'Synthetic Backup Patient', age: 40, gender: 'F', phone: '9000000198', address: '1 Backup Lane' },
    prescriber: { name: 'Dr Backup', regNo: 'REG-BK-1', address: '2 Backup Clinic Road' },
    rxDate: '2026-12-20',
    reference: 'RX-BACKUP-001',
    notes: 'Synthetic backup roundtrip fixture',
    lines: [{ productId: azith.id, authorizedQtyBase: 6, prescribedText: 'Azith 250 — 1 strip' }],
    attachment: { base64: TINY_PNG_BASE64, mime: 'image/png', filename: 'rx-backup.png' },
  })
  expect(rx.status).toBe(200)
  const verified = await request(h.app).post(`/api/prescriptions/${rx.body.id}/verify`).set(authHeaders(s.pharmacist)).send({})
  expect(verified.status).toBe(200)

  // Store setting + an extra owner account: both must be present after restore.
  const store = await request(h.app).put('/api/store').set(authHeaders(s.owner)).send({
    name: 'Backup Restore Chemist (Synthetic)',
    receiptPrinter: 'Backup Test Printer 80mm',
  })
  expect(store.status).toBe(200)
  const newOwner = await request(h.app).post('/api/users').set(authHeaders(s.owner)).send({
    username: 'backuprestoreowner',
    displayName: 'Backup Restore Owner',
    password: 'RestoreOwner#2026',
    roles: ['owner'],
  })
  expect(newOwner.status).toBe(200)

  return { para, customerId, rxId: rx.body.id, attachmentId: rx.body.attachment_id, cashSaleId: cashSale.body.sale.id, creditSaleId: creditSale.body.sale.id }
}

describe('SYS-14 consistent encrypted backup → guided restore on a fresh installation', () => {
  it('round-trips lots/stock, invoices, customer balances, users, settings and Rx attachments with reconciliation', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-backup-dest-')
    const s = await sessions(h, ['owner', 'cashier', 'pharmacist'])
    const stockBeforeSales = computeAggregates(h.db).stockSaleableBase
    const data = await buildRoundtripDataset(h, s)

    await configureBackup(h, s.owner, dest)

    const beforeSales = h.db.prepare('SELECT id, invoice_no, total_paise, status FROM sales ORDER BY invoice_no').all() as Array<{ id: string; invoice_no: string; total_paise: number; status: string }>
    const beforeLedger = h.db.prepare('SELECT party_id, amount_paise FROM ledger_entries ORDER BY created_at, id').all() as Array<{ party_id: string; amount_paise: number }>
    const beforeUsers = (h.db.prepare('SELECT username FROM users ORDER BY username').all() as Array<{ username: string }>).map((u) => u.username)
    const beforeSettings = h.db.prepare('SELECT key, value_json FROM store_settings ORDER BY key').all()
    expect(beforeSales).toHaveLength(2)
    expect(beforeLedger.length).toBeGreaterThanOrEqual(1)
    expect(beforeUsers).toContain('backuprestoreowner')

    const created = await createBackupViaApi(h, s.owner)
    expect(created.status).toBe(200)
    // The archive includes the backup's own run row + audit event, so capture
    // the expected state after creating the backup and before any restore.
    const before = computeReconciliation(h.db)
    expect(before.aggregates.invoiceTotalPaise).toBeGreaterThan(0)
    expect(before.aggregates.stockSaleableBase).toBe(stockBeforeSales + 120 - 3 - 2)
    expect(before.aggregates.rxAttachments).toBe(1)
    expect(before.aggregates.customerBalancePaise).toBeGreaterThan(0)
    expect(created.body).toMatchObject({ status: 'verified', kind: 'manual', triggerSource: 'manual' })
    expect(created.body.archivePath).toContain(dest)
    expect(created.body.filename).toMatch(/^backup-pharmacy-manual-.*\.phb$/)
    expect(created.body.archiveSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(existsSync(created.body.archivePath)).toBe(true)

    // The archive is encrypted, not a plaintext database copy.
    const archiveBytes = readFileSync(created.body.archivePath)
    expect(archiveBytes.subarray(0, 8).toString('ascii')).toBe('PHARMBK1')
    expect(archiveBytes.includes(Buffer.from('Backup Restore Chemist'))).toBe(false)
    expect(archiveBytes.includes(Buffer.from('backuprestoreowner'))).toBe(false)
    expect(archiveBytes.includes(Buffer.from('TEST-PARA-80'))).toBe(false)

    // Status shows the verified last success and no failure warning.
    const status = await request(h.app).get('/api/backups/status').set(authHeaders(s.owner))
    expect(status.status).toBe(200)
    const statusBody = status.body as BackupStatus
    expect(statusBody.lastSuccess?.id).toBe(created.body.id)
    expect(statusBody.lastFailure).toBeNull()
    expect(statusBody.passphraseConfigured).toBe(true)
    expect(statusBody.warnings.some((w) => w.code === 'LAST_BACKUP_FAILED')).toBe(false)
    expect(statusBody.pendingRestore).toBeNull()
    // The local derived-key file exists, but the passphrase itself is never written anywhere.
    expect(existsSync(join(h.dir, BACKUP_KEY_FILE))).toBe(true)
    expect(readFileSync(join(h.dir, BACKUP_KEY_FILE), 'utf8')).not.toContain(PASS)

    // ---- Fresh installation: no store, no users, no session ------------------
    const freshDir = tempDir('pharmacy-restore-fresh-')
    const fresh = makeHarness({ seed: false, dataDir: freshDir })
    cleanups.push(() => {
      try {
        fresh.close({ keepData: true })
      } catch {}
    })
    const freshStatus = await request(fresh.app).get('/api/setup/status')
    expect(freshStatus.body.needsSetup).toBe(true)

    const preflight = await request(fresh.app).post('/api/setup/restore/preflight').send({ archivePath: created.body.archivePath, passphrase: PASS })
    expect(preflight.status).toBe(200)
    expect(preflight.body.token).toMatch(/^[A-Za-z0-9_-]{20,}$/)
    const summary = preflight.body.summary
    expect(summary.freshInstallation).toBe(true)
    expect(summary.store.name).toBe('Backup Restore Chemist (Synthetic)')
    expect(summary.archive.sha256).toBe(created.body.archiveSha256)
    // The archive is stamped with the current schema version: v15 after ON-03 legacy ERP migration (v9 INV-08, v10 SYS-15, v11 FIN-06, v12 CRM-04, v13 SYS-16, v14 PUR-08 desktop extraction).
    // v16 is the latest migration (SYS-07 mobile owner reports access) after v15 ON-03.
    expect(MIGRATIONS.length).toBe(16)
    expect(summary.archive.schemaVersion).toBe(16)
    expect(summary.archive.schemaVersion).toBe(MIGRATIONS.length)
    // The snapshot is taken before the backup's own run row + audit event are
    // recorded, so the archive excludes exactly those two rows.
    expect(summary.counts).toEqual({ ...before.counts, backups: before.counts.backups - 1, audit_events: before.counts.audit_events - 1 })
    expect(summary.aggregates).toEqual(before.aggregates)
    expect(summary.checks.every((check: { ok: boolean }) => check.ok)).toBe(true)
    expect(summary.checks.map((check: { id: string }) => check.id)).toEqual(expect.arrayContaining(['sqlite_integrity', 'foreign_keys', 'stock_non_negative', 'invoice_totals', 'rx_attachments_linked', 'owner_account']))
    expect(summary.attachments).toMatchObject({ count: 1, rxCount: 1, verified: true })
    expect(summary.current).toBeNull()
    expect(summary.space.sufficient).toBe(true)
    expect(summary.expiresAt).toBeTruthy()

    // Explicit confirmation is required; an unconfirmed call changes nothing.
    const noConfirm = await request(fresh.app).post('/api/setup/restore/activate').send({
      archivePath: created.body.archivePath,
      passphrase: PASS,
      preflightToken: preflight.body.token,
      confirmation: 'yes',
    })
    expect(noConfirm.status).toBe(400)
    expect(noConfirm.body.error.code).toBe('RESTORE_CONFIRMATION_REQUIRED')
    expect(existsSync(join(freshDir, RESTORE_PENDING_FILE))).toBe(false)
    expect((await request(fresh.app).get('/api/setup/status')).body.needsSetup).toBe(true)

    // Activate: verify again, stage and mark pending. The live DB is untouched
    // until the restart, when the swap is applied.
    const activated = await request(fresh.app).post('/api/setup/restore/activate').send({
      archivePath: created.body.archivePath,
      passphrase: PASS,
      preflightToken: preflight.body.token,
      confirmation: 'RESTORE',
    })
    expect(activated.status).toBe(200)
    expect(activated.body).toMatchObject({ status: 'restart_required', restoreId: expect.any(String) })
    expect(activated.body.store.name).toBe('Backup Restore Chemist (Synthetic)')
    expect(activated.body.safetyBackupPath).toBeNull() // fresh install: no existing store data to protect
    expect(activated.body.guidance.join(' ')).toMatch(/restart/i)
    // Fresh installations have no owner session, so there is no UI cancel path:
    // the guidance says the restore is applied on next start and how to abandon it manually.
    expect(activated.body.guidance.join(' ')).toMatch(/delete restore-pending\.json and restore-staging\//)
    expect(activated.body.guidance.join(' ')).toMatch(/no owner session/i)
    expect(existsSync(join(freshDir, RESTORE_PENDING_FILE))).toBe(true)
    expect(getPendingRestoreInfo(freshDir)?.store?.name).toBe('Backup Restore Chemist (Synthetic)')
    // Before the restart the fresh installation is still unconfigured. A
    // staged restore blocks creating a workspace or starting another restore
    // (the staged backup would otherwise silently replace the new workspace).
    expect((await request(fresh.app).get('/api/setup/status')).body.needsSetup).toBe(true)
    const blockedSetup = await request(fresh.app).post('/api/setup').send({})
    expect(blockedSetup.status).toBe(409)
    expect(blockedSetup.body.error.code).toBe('RESTORE_PENDING')
    const blockedPreflight = await request(fresh.app).post('/api/setup/restore/preflight').send({ archivePath: created.body.archivePath, passphrase: PASS })
    expect(blockedPreflight.status).toBe(409)
    expect(blockedPreflight.body.error.code).toBe('RESTORE_PENDING')
    fresh.close({ keepData: true })

    // ---- "Restart": apply the staged restore before opening the DB ----------
    const applied = applyPendingRestore(freshDir)
    expect(applied).toMatchObject({ applied: true, status: 'applied', reconciled: true, restoreId: activated.body.restoreId })
    expect(existsSync(join(freshDir, RESTORE_PENDING_FILE))).toBe(false)
    expect(existsSync(join(freshDir, 'restore-staging')) === false || readdirSync(join(freshDir, 'restore-staging')).length === 0).toBe(true)
    expect(readRestoreLog(freshDir).at(-1)).toMatchObject({ status: 'applied', restoreId: activated.body.restoreId })

    // Reopen the restored database and verify before any login writes a session.
    const restoredDb = openDatabase(join(freshDir, 'pharmacy.db'))
    cleanups.push(() => {
      try {
        restoredDb.close()
      } catch {}
    })
    runMigrations(restoredDb)
    const after = computeReconciliation(restoredDb)
    expect(after.integrity).toBe('ok')
    expect(after.aggregates).toEqual(before.aggregates)
    const afterCounts = { ...after.counts }
    // The archived snapshot has no run row for this backup; applying it adds
    // one restore audit event, so audit_events returns to the pre-backup count.
    const expectedCounts = { ...before.counts, backups: before.counts.backups - 1 }
    expect(afterCounts).toEqual(expectedCounts)
    expect((restoredDb.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action = 'backup.restore.applied'").get() as { c: number }).c).toBe(1)
    const restoredSales = restoredDb.prepare('SELECT id, invoice_no, total_paise, status FROM sales ORDER BY invoice_no').all() as Array<{ id: string; invoice_no: string; total_paise: number; status: string }>
    expect(restoredSales).toEqual(beforeSales)
    const restoredLedger = restoredDb.prepare('SELECT party_id, amount_paise FROM ledger_entries ORDER BY created_at, id').all() as Array<{ party_id: string; amount_paise: number }>
    expect(restoredLedger).toEqual(beforeLedger)
    expect(restoredLedger.some((entry) => entry.party_id === data.customerId)).toBe(true)
    const restoredUsers = (restoredDb.prepare('SELECT username FROM users ORDER BY username').all() as Array<{ username: string }>).map((u) => u.username)
    expect(restoredUsers).toEqual(beforeUsers)
    expect(restoredDb.prepare('SELECT name FROM stores LIMIT 1').get()).toMatchObject({ name: 'Backup Restore Chemist (Synthetic)' })
    expect(restoredDb.prepare("SELECT COUNT(*) AS c FROM attachments WHERE kind = 'prescription'").get()).toMatchObject({ c: 1 })
    // INV-08 v9 tables, temperature-log/excursion triggers and the supplier-return hold link survive backup/restore.
    const restoredTables = (restoredDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name)
    for (const table of ['storage_locations', 'temperature_logs', 'temperature_excursions', 'temperature_excursion_lots', 'temperature_excursion_events']) {
      expect(restoredTables, table).toContain(table)
    }
    const restoredTriggers = (restoredDb.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as Array<{ name: string }>).map((r) => r.name)
    for (const trigger of ['temperature_excursion_events_no_update', 'temperature_excursion_events_no_delete', 'temperature_logs_no_delete', 'temperature_logs_no_measured_update']) {
      expect(restoredTriggers, trigger).toContain(trigger)
    }
    expect((restoredDb.prepare('PRAGMA table_info(supplier_returns)').all() as Array<{ name: string }>).map((c) => c.name)).toContain('excursion_hold_qty')

    // The restored app works through the normal API and the archived accounts.
    const app2 = createApp({ db: restoredDb, dataDir: freshDir, now: () => h.now() })
    const setupAfter = await request(app2).get('/api/setup/status')
    expect(setupAfter.body).toMatchObject({ needsSetup: false, hasStore: true, hasUsers: true })
    const owner2 = await login(app2, 'owner', 'Owner#2026')
    const extraOwner = await login(app2, 'backuprestoreowner', 'RestoreOwner#2026')
    const pharmacist2 = await login(app2, 'pharmacist', 'Pharmacist#2026')
    expect(owner2.body.user.roles).toContain('owner')
    expect(extraOwner.body.user.roles).toContain('owner')
    const store2 = await request(app2).get('/api/store').set(authHeaders(owner2))
    expect(store2.body.store).toMatchObject({ name: 'Backup Restore Chemist (Synthetic)' })
    expect(restoredDb.prepare('SELECT key, value_json FROM store_settings ORDER BY key').all()).toEqual(beforeSettings)
    const users2 = await request(app2).get('/api/users').set(authHeaders(owner2))
    expect(users2.body.items.map((u: { username: string }) => u.username)).toEqual(expect.arrayContaining(['owner', 'backuprestoreowner', 'cashier', 'pharmacist']))
    const sale2 = await request(app2).get(`/api/sales/${data.cashSaleId}`).set(authHeaders(owner2))
    expect(sale2.status).toBe(200)
    expect(sale2.body.sale ?? sale2.body).toMatchObject({ id: data.cashSaleId, status: 'posted' })
    const rx2 = await request(app2).get(`/api/prescriptions/${data.rxId}`).set(authHeaders(pharmacist2))
    expect(rx2.status).toBe(200)
    expect(rx2.body.patient_name).toBe('Synthetic Backup Patient')
    expect(rx2.body.attachment_id).toBe(data.attachmentId)
    const att2 = await request(app2).get(`/api/prescriptions/${data.rxId}/attachment`).set(authHeaders(pharmacist2))
    expect(att2.status).toBe(200)
    expect(att2.body.base64).toBe(TINY_PNG_BASE64)

    // The restored stock ledger reflects the two sales (3 + 2 base units sold).
    const lotRow = h.db.prepare('SELECT id FROM lots WHERE batch_no = ?').get('TEST-PARA-80-A') as { id: string }
    const qty = (restoredDb.prepare("SELECT COALESCE(SUM(qty_delta), 0) AS q FROM stock_movements WHERE lot_id = ? AND state = 'saleable'").get(lotRow.id) as { q: number }).q
    expect(qty).toBe(115)
  })

  it('rejects wrong passphrases, tampered, truncated and non-backup files at preflight and never activates them', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-backup-dest-')
    const s = await sessions(h, ['owner', 'cashier', 'pharmacist'])
    await buildRoundtripDataset(h, s)
    await configureBackup(h, s.owner, dest)
    const created = await createBackupViaApi(h, s.owner)
    expect(created.status).toBe(200)
    const archivePath = created.body.archivePath as string
    const original = readFileSync(archivePath)
    const before = computeReconciliation(h.db)

    const work = tempDir('pharmacy-backup-corrupt-')
    const wrongPass = join(work, 'wrong-pass.phb')
    writeFileSync(wrongPass, original)
    const tampered = join(work, 'tampered.phb')
    const tamperedBytes = Buffer.from(original)
    tamperedBytes[tamperedBytes.length - 20] ^= 0xff
    writeFileSync(tampered, tamperedBytes)
    const truncated = join(work, 'truncated.phb')
    writeFileSync(truncated, original.subarray(0, original.length - 60))
    const textFile = join(work, 'not-a-backup.txt')
    writeFileSync(textFile, 'This is not a backup archive. Synthetic test file.\n')
    const headerTampered = join(work, 'header-tampered.phb')
    const headerBytes = Buffer.from(original)
    const headerLen = headerBytes.readUInt32BE(9)
    const headerStart = 13
    const headerText = headerBytes.subarray(headerStart, headerStart + headerLen).toString('utf8')
    const mutated = headerText.replace('"createdAt":"2026-12-22T09:00:00.000Z"', '"createdAt":"2026-12-21T09:00:00.000Z"')
    expect(mutated).not.toBe(headerText)
    headerBytes.write(mutated, headerStart, 'utf8')
    writeFileSync(headerTampered, headerBytes)

    const cases: Array<{ path: string; passphrase?: string; expectedCode: string }> = [
      { path: wrongPass, passphrase: 'Completely-Wrong-Passphrase-2026', expectedCode: 'ARCHIVE_DECRYPT_FAILED' },
      { path: archivePath, passphrase: 'Completely-Wrong-Passphrase-2026', expectedCode: 'ARCHIVE_DECRYPT_FAILED' },
      { path: tampered, expectedCode: 'ARCHIVE_DECRYPT_FAILED' },
      { path: truncated, expectedCode: 'ARCHIVE_TRUNCATED' },
      { path: headerTampered, expectedCode: 'ARCHIVE_DECRYPT_FAILED' },
      { path: textFile, expectedCode: 'NOT_A_BACKUP_ARCHIVE' },
      { path: join(work, 'does-not-exist.phb'), expectedCode: 'ARCHIVE_NOT_FOUND' },
    ]
    for (const item of cases) {
      const res = await request(h.app).post('/api/restore/preflight').set(authHeaders(s.owner)).send({ archivePath: item.path, passphrase: item.passphrase ?? PASS })
      expect(res.status, `${item.path} → ${JSON.stringify(res.body)}`).toBeGreaterThanOrEqual(400)
      expect(res.body.error.code, `${item.path}`).toBe(item.expectedCode)
      expect(res.body.error.message).not.toContain(PASS)
    }
    // Nothing was staged and the live database is unchanged.
    expect(existsSync(join(h.dir, RESTORE_PENDING_FILE))).toBe(false)
    expect(computeReconciliation(h.db).counts).toEqual(before.counts)
    expect(computeAggregates(h.db)).toEqual(before.aggregates)

    // A valid preflight token is bound to the archive path and content hash.
    const copy = join(work, 'copy.phb')
    writeFileSync(copy, original)
    const preflight = await request(h.app).post('/api/restore/preflight').set(authHeaders(s.owner)).send({ archivePath: copy, passphrase: PASS })
    expect(preflight.status).toBe(200)
    const token = preflight.body.token as string
    // The successful preflight writes one audit event; snapshot that state.
    const afterPreflight = computeReconciliation(h.db)

    // Activation without a token is rejected.
    const noToken = await request(h.app).post('/api/restore/activate').set(authHeaders(s.owner)).send({ archivePath: copy, passphrase: PASS, preflightToken: 'not-a-real-token-0000000000', confirmation: 'RESTORE' })
    expect(noToken.status).toBe(400)
    expect(noToken.body.error.code).toBe('RESTORE_PREFLIGHT_REQUIRED')

    // Token for a different archive path is rejected.
    const otherPath = await request(h.app).post('/api/restore/activate').set(authHeaders(s.owner)).send({ archivePath, passphrase: PASS, preflightToken: token, confirmation: 'RESTORE' })
    expect(otherPath.status).toBe(409)
    expect(otherPath.body.error.code).toBe('ARCHIVE_CHANGED')

    // Replacing the verified archive with a tampered copy is detected on activation.
    writeFileSync(copy, tamperedBytes)
    const changed = await request(h.app).post('/api/restore/activate').set(authHeaders(s.owner)).send({ archivePath: copy, passphrase: PASS, preflightToken: token, confirmation: 'RESTORE' })
    expect(changed.status).toBe(422)
    expect(['ARCHIVE_DECRYPT_FAILED', 'ARCHIVE_CHANGED']).toContain(changed.body.error.code)
    expect(existsSync(join(h.dir, RESTORE_PENDING_FILE))).toBe(false)
    expect(existsSync(join(h.dir, 'restore-staging')) === false || readdirSync(join(h.dir, 'restore-staging')).length === 0).toBe(true)
    expect(computeReconciliation(h.db).counts).toEqual(afterPreflight.counts)
    expect(computeAggregates(h.db)).toEqual(afterPreflight.aggregates)
  })

  it('refuses restore activation on an already configured installation without an owner session', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const s = await sessions(h, ['owner'])
    const dest = tempDir('pharmacy-backup-dest-')
    await configureBackup(h, s.owner, dest)
    const created = await createBackupViaApi(h, s.owner)
    expect(created.status).toBe(200)
    const preflight = await request(h.app).post('/api/restore/preflight').set(authHeaders(s.owner)).send({ archivePath: created.body.archivePath, passphrase: PASS })
    expect(preflight.status).toBe(200)

    // The fresh-installation endpoints are closed once the store is configured.
    const freshPreflight = await request(h.app).post('/api/setup/restore/preflight').send({ archivePath: created.body.archivePath, passphrase: PASS })
    expect(freshPreflight.status).toBe(409)
    expect(freshPreflight.body.error.code).toBe('ALREADY_SETUP')
    const freshActivate = await request(h.app).post('/api/setup/restore/activate').send({ archivePath: created.body.archivePath, passphrase: PASS, preflightToken: preflight.body.token, confirmation: 'RESTORE' })
    expect(freshActivate.status).toBe(409)
    expect(freshActivate.body.error.code).toBe('ALREADY_SETUP')

    // Anonymous calls to owner endpoints are 401, other roles are 403.
    const anon = await request(h.app).get('/api/backups/status')
    expect(anon.status).toBe(401)
    for (const role of ['cashier', 'pharmacist', 'accountant', 'stock'] as const) {
      const session = await login(h.app, DEMO[role][0], DEMO[role][1])
      const validBodies: Record<string, Record<string, unknown>> = {
        'POST /api/backups': {},
        'PUT /api/backups/settings': { destinationDir: dest },
        'POST /api/backups/passphrase': { passphrase: PASS },
        'POST /api/restore/preflight': { archivePath: created.body.archivePath, passphrase: PASS },
        'POST /api/restore/activate': { archivePath: created.body.archivePath, passphrase: PASS, preflightToken: preflight.body.token, confirmation: 'RESTORE' },
        'POST /api/restore/cancel': {},
      }
      for (const [method, path] of [
        ['get', '/api/backups/status'],
        ['get', '/api/backups'],
        ['post', '/api/backups'],
        ['put', '/api/backups/settings'],
        ['post', '/api/backups/passphrase'],
        ['post', '/api/restore/preflight'],
        ['post', '/api/restore/activate'],
        ['post', '/api/restore/cancel'],
      ] as const) {
        const req = (request(h.app) as unknown as Record<string, (p: string) => any>)[method](path).set(authHeaders(session))
        const res = method === 'get' ? await req : await req.send(validBodies[`${method.toUpperCase()} ${path}`] ?? {})
        expect(res.status, `${role} ${method} ${path}`).toBe(403)
      }
    }
    // A non-owner cannot activate even with a valid token and passphrase.
    const cashier = await login(h.app, DEMO.cashier[0], DEMO.cashier[1])
    const denied = await request(h.app).post('/api/restore/activate').set(authHeaders(cashier)).send({ archivePath: created.body.archivePath, passphrase: PASS, preflightToken: preflight.body.token, confirmation: 'RESTORE' })
    expect(denied.status).toBe(403)
    expect(existsSync(join(h.dir, RESTORE_PENDING_FILE))).toBe(false)
  })
})
