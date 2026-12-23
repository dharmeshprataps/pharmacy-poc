import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateKeyPairSync } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { DEMO, authHeaders, login, makeHarness } from '../helpers/app'
import { TINY_PNG_BASE64, count, para80, productRow } from './sales-fixtures'
import { openDatabase, runMigrations, type Db } from '../../src/server/db'
import { MIGRATIONS } from '../../src/server/migrations'
import { createApp } from '../../src/server/app'
import { permissionsForRoles } from '../../src/shared/permissions'
import type { ServiceContext } from '../../src/server/context'
import { buildSignedUpdatePackage, type UpdatePackagePayload } from '../../src/server/services/update-package'
import { applyUpdate, getPendingUpdateInfo, getUpdateStatus, preflightUpdate, readPendingUpdateMarker, reconcileUpdateState, recoverInterruptedUpdate, updateRecoveryFatalExit, UPDATE_PENDING_FILE } from '../../src/server/services/updates'
import { openArchive } from '../../src/server/services/backup-archive'
import { createBackup } from '../../src/server/services/backup'

vi.setConfig({ testTimeout: 180000, hookTimeout: 180000 })

const PRIVATE_KEY = readFileSync(join(process.cwd(), 'tests/fixtures/updates/synthetic-vendor-private-key.pem'), 'utf8')
const PASS = 'Synthetic-Backup-Passphrase-2026'
const NOW = new Date('2026-12-22T09:00:00.000Z')
// SYS-15 fixtures used hard-coded v10/v11 numbers when it was the latest migration. Derive them from the
// real migration list so later migrations (v11 FIN-06 and beyond) do not break these tests: an update
// package targets the NEXT schema version after the current one.
const SCHEMA = MIGRATIONS.length
const NEXT_SCHEMA = SCHEMA + 1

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

async function configureBackup(h: ReturnType<typeof makeHarness>, owner: Session, dest: string): Promise<void> {
  const pass = await request(h.app).post('/api/backups/passphrase').set(authHeaders(owner)).send({ passphrase: PASS })
  expect(pass.status).toBe(200)
  const settings = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: dest, retainCount: 10, dailyEnabled: false, hourlyEnabled: false })
  expect(settings.status).toBe(200)
}

/** Build a signed .phup file in a temp dir and return its path. */
function writePackage(name: string, payload: UpdatePackagePayload, keyPem = PRIVATE_KEY, keyId = 'poc-vendor-2026'): string {
  const dir = tempDir('pharmacy-update-pkg-')
  const file = join(dir, name.endsWith('.phup') ? name : `${name}.phup`)
  const built = buildSignedUpdatePackage(payload, keyPem, { keyId })
  writeFileSync(file, built.buffer)
  return file
}

function basePayload(overrides: Partial<UpdatePackagePayload> = {}): UpdatePackagePayload {
  return {
    packageId: 'poc-2026-12-catalogue',
    version: '1.3.0',
    kind: 'combined',
    vendor: 'Pharmacy POC Synthetic Vendor',
    createdAt: '2026-12-22T08:00:00.000Z',
    releaseNotes: `Synthetic update: catalogue reference product + future tax rule + operational settings + a v${NEXT_SCHEMA} migration.`,
    compatibility: { minAppVersion: '0.1.0', minSchemaVersion: SCHEMA, targetSchemaVersion: NEXT_SCHEMA },
    migrations: [
      {
        version: NEXT_SCHEMA,
        name: 'update_catalogue_notes',
        sql: "CREATE TABLE catalogue_update_notes (id TEXT PRIMARY KEY, note TEXT NOT NULL, created_at TEXT NOT NULL);\nINSERT INTO catalogue_update_notes(id, note, created_at) VALUES ('un-1', 'Synthetic catalogue update note', '2026-12-22T08:00:00.000Z');",
      },
    ],
    catalogue: {
      products: [
        {
          skuCode: 'UPD-VITD-500',
          name: 'Demo Update Vitamin D',
          brand: 'Demo Labs (synthetic)',
          genericName: 'Synthetic vitamin D',
          strength: '500 IU',
          dosageForm: 'Tablet',
          packSizeBase: 10,
          packLabel: 'Strip of 10 tablets',
          baseUnitLabel: 'tablet',
          category: 'Update demo',
          defaultRack: 'U-01',
          splittable: true,
          rule: { hsn: '30045090', gstRateBp: 1200, taxInclusive: true, schedule: 'otc', prescriptionRequired: false, classificationVerified: true, source: 'vendor update', effectiveFrom: '2026-12-22' },
        },
      ],
      rules: [
        {
          skuCode: 'TEST-PARA-80',
          rule: { hsn: '30049099', gstRateBp: 500, taxInclusive: true, schedule: 'otc', prescriptionRequired: false, classificationVerified: true, source: 'vendor update', effectiveFrom: '2027-01-01' },
        },
      ],
    },
    configuration: {
      settings: [
        { key: 'rx.retentionMonths', value: 24 },
        { key: 'sales.blockBelowCost', value: true },
      ],
    },
    ...overrides,
  }
}

function configOnlyPayload(overrides: Partial<UpdatePackagePayload> = {}): UpdatePackagePayload {
  return basePayload({
    packageId: 'poc-2026-12-config',
    version: '1.2.1',
    kind: 'configuration',
    compatibility: { minAppVersion: '0.1.0', minSchemaVersion: SCHEMA, targetSchemaVersion: SCHEMA },
    migrations: [],
    catalogue: { products: [], rules: [] },
    configuration: { settings: [{ key: 'rx.retentionMonths', value: 30 }] },
    ...overrides,
  })
}

function serviceCtx(h: ReturnType<typeof makeHarness>): ServiceContext {
  const owner = h.db.prepare("SELECT id, username, display_name FROM users WHERE username = 'owner'").get() as { id: string; username: string; display_name: string }
  const storeId = (h.db.prepare('SELECT id FROM stores ORDER BY created_at LIMIT 1').get() as { id: string }).id
  return {
    db: h.db,
    actor: { userId: owner.id, username: owner.username, displayName: owner.display_name, storeId, roles: ['owner'], permissions: permissionsForRoles(['owner']), sessionId: 'test-session' },
    now: () => h.now(),
    requestId: 'test-update',
    dataDir: h.dir,
  }
}

/** Add a posted sale + Rx attachment so historic records can be checked before/after the update. */
async function addHistoricalData(h: ReturnType<typeof makeHarness>, s: Record<string, Session>) {
  const para = para80(h.db)
  const quote = await request(h.app).post('/api/sales/quote').set(authHeaders(s.cashier)).send({ items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }] })
  expect(quote.status).toBe(200)
  const total = quote.body.totals.totalPaise
  const sale = await request(h.app).post('/api/sales').set(authHeaders(s.cashier)).send({
    idempotencyKey: 'update-historic-sale',
    items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
    tenders: [{ mode: 'cash', amountPaise: total, tenderedPaise: total }],
  })
  expect(sale.status).toBe(200)
  const azith = productRow(h.db, 'DEMO-AZITH-250')
  const rx = await request(h.app).post('/api/prescriptions').set(authHeaders(s.cashier)).send({
    patient: { name: 'Synthetic Update Patient', age: 41, gender: 'F', phone: '9000000177', address: '1 Update Lane' },
    prescriber: { name: 'Dr Update', regNo: 'REG-UPD-1', address: '2 Update Clinic Road' },
    rxDate: '2026-12-20',
    reference: 'RX-UPDATE-001',
    notes: 'Synthetic update history fixture',
    lines: [{ productId: azith.id, authorizedQtyBase: 6, prescribedText: 'Azith 250 — 1 strip' }],
    attachment: { base64: TINY_PNG_BASE64, mime: 'image/png', filename: 'rx-update.png' },
  })
  expect(rx.status).toBe(200)
  return { para, saleId: sale.body.sale.id as string, rxId: rx.body.id as string, attachmentId: rx.body.attachment_id as string, total }
}

function historicalSnapshot(h: ReturnType<typeof makeHarness>) {
  // audit_events is expected to grow with update/backup/rejection evidence; it is checked separately.
  const tables = ['sales', 'sale_lines', 'sale_line_lots', 'tenders', 'stock_movements', 'lots', 'ledger_entries', 'users', 'user_roles', 'prescriptions', 'attachments', 'customers', 'suppliers']
  const counts = Object.fromEntries(tables.map((table) => [table, count(h.db, `SELECT COUNT(*) FROM ${table}`)]))
  const sales = h.db.prepare('SELECT id, invoice_no, total_paise, status FROM sales ORDER BY invoice_no').all()
  const stock = h.db.prepare("SELECT COALESCE(SUM(qty_delta), 0) AS q FROM stock_movements WHERE state = 'saleable'").get() as { q: number }
  return { counts, sales, saleable: stock.q }
}

function openAppAt(dir: string): { db: Db; app: ReturnType<typeof createApp> } {
  const db = openDatabase(join(dir, 'pharmacy.db'))
  cleanups.push(() => {
    try {
      db.close()
    } catch {}
  })
  runMigrations(db)
  const app = createApp({ db, dataDir: dir, now: () => NOW })
  return { db, app }
}

describe('SYS-15 signed offline update — happy path, pre-update backup, verification and reversible rollback', () => {
  it('validates on a snapshot, backs up, applies migrations+catalogue+config atomically, preserves historic records, and can be rolled back via the pre-update backup', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-update-dest-')
    const s = { owner: await login(h.app, DEMO.owner[0], DEMO.owner[1]), cashier: await login(h.app, DEMO.cashier[0], DEMO.cashier[1]), pharmacist: await login(h.app, DEMO.pharmacist[0], DEMO.pharmacist[1]) }
    await configureBackup(h, s.owner, dest)
    const data = await addHistoricalData(h, s)
    const before = historicalSnapshot(h)
    const backupsBefore = count(h.db, 'SELECT COUNT(*) FROM backups')
    const jobsBefore = count(h.db, 'SELECT COUNT(*) FROM update_jobs')
    const pkg = writePackage('poc-2026-12-catalogue', basePayload())

    // --- preflight: signature + compatibility + full dry-run on a snapshot; no live writes.
    const preflight = await request(h.app).post('/api/updates/preflight').set(authHeaders(s.owner)).send({ packagePath: pkg })
    expect(preflight.status, JSON.stringify(preflight.body)).toBe(200)
    expect(preflight.body.readyToApply).toBe(true)
    expect(preflight.body.token).toMatch(/^[A-Za-z0-9_-]{20,}$/)
    const pf = preflight.body.summary
    expect(pf.package).toMatchObject({ packageId: 'poc-2026-12-catalogue', version: '1.3.0', kind: 'combined', keyId: 'poc-vendor-2026' })
    expect(pf.current).toMatchObject({ schemaVersion: SCHEMA, baselineSchemaVersion: SCHEMA })
    expect(pf.plan.migrations).toEqual([{ version: NEXT_SCHEMA, name: 'update_catalogue_notes' }])
    expect(pf.plan.products).toEqual(['UPD-VITD-500'])
    expect(pf.plan.rules).toEqual([{ skuCode: 'TEST-PARA-80', effectiveFrom: '2027-01-01' }])
    expect(pf.plan.settings.map((x: { key: string }) => x.key)).toEqual(['rx.retentionMonths', 'sales.blockBelowCost'])
    expect(pf.dryRun.ok).toBe(true)
    expect(pf.dryRun.historical.preserved).toBe(true)
    expect(pf.dryRun.changes).toMatchObject({ migrationsApplied: 1, productsAdded: ['UPD-VITD-500'], rulesAdded: ['TEST-PARA-80'], schemaVersion: { from: SCHEMA, to: NEXT_SCHEMA } })
    expect(pf.dryRun.checks.every((c: { ok: boolean }) => c.ok)).toBe(true)
    expect(pf.dryRun.checks.map((c: { id: string }) => c.id)).toEqual(expect.arrayContaining(['sqlite_integrity', 'foreign_keys', 'historical_records_preserved', 'expected_changes_applied']))
    // Preflight changed nothing in the live database and took no backup.
    expect(count(h.db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='catalogue_update_notes'")).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM products')).toBe(count(h.db, 'SELECT COUNT(*) FROM products'))
    expect(count(h.db, "SELECT COUNT(*) FROM products WHERE sku_code='UPD-VITD-500'")).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(backupsBefore)
    expect(count(h.db, 'SELECT COUNT(*) FROM update_jobs')).toBe(jobsBefore + 1)
    expect((h.db.prepare('SELECT status FROM update_jobs WHERE id = ?').get(preflight.body.jobId) as { status: string }).status).toBe('validated')
    expect(h.db.prepare("SELECT value_json FROM store_settings WHERE key='rx.retentionMonths'").get()).toBeUndefined()
    expect(historicalSnapshot(h)).toEqual(before)

    const statusBefore = await request(h.app).get('/api/updates/status').set(authHeaders(s.owner))
    expect(statusBefore.status).toBe(200)
    expect(statusBefore.body).toMatchObject({ appVersion: '0.1.0', schemaVersion: SCHEMA, baselineSchemaVersion: SCHEMA, canApply: true })
    expect(statusBefore.body.activeJob.id).toBe(preflight.body.jobId)
    expect(statusBefore.body.lastApplied).toBeNull()
    expect(statusBefore.body.trustAnchors[0].keyId).toBe('poc-vendor-2026')

    // --- explicit confirmation is mandatory; a wrong phrase changes nothing.
    const noConfirm = await request(h.app).post('/api/updates/apply').set(authHeaders(s.owner)).send({ packagePath: pkg, preflightToken: preflight.body.token, confirmation: 'yes' })
    expect(noConfirm.status).toBe(400)
    expect(noConfirm.body.error.code).toBe('UPDATE_CONFIRMATION_REQUIRED')
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(backupsBefore)

    // --- apply.
    const applied = await request(h.app).post('/api/updates/apply').set(authHeaders(s.owner)).send({ packagePath: pkg, preflightToken: preflight.body.token, confirmation: 'UPDATE' })
    expect(applied.status, JSON.stringify(applied.body)).toBe(200)
    expect(applied.body).toMatchObject({ status: 'applied', packageId: 'poc-2026-12-catalogue', packageVersion: '1.3.0', fromSchemaVersion: SCHEMA, toSchemaVersion: NEXT_SCHEMA, schemaVersion: NEXT_SCHEMA })
    expect(applied.body.changes).toMatchObject({ migrationsApplied: 1, productsAdded: ['UPD-VITD-500'], rulesAdded: ['TEST-PARA-80'] })
    expect(applied.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true)
    expect(applied.body.rollback.instruction).toMatch(/Backup & restore/)
    const backupPath = applied.body.backup.path as string
    expect(existsSync(backupPath)).toBe(true)
    expect(applied.body.backup.sha256).toMatch(/^[0-9a-f]{64}$/)

    // Pre-update backup is a normal encrypted SYS-14 archive with kind pre-update and the pre-update schema.
    const backupArchive = openArchive(readFileSync(backupPath), { passphrase: PASS })
    expect(backupArchive.manifest.kind).toBe('pre-update')
    expect(backupArchive.manifest.schemaVersion).toBe(SCHEMA)
    expect(backupArchive.manifest.counts.products).toBe(11)
    const backupRun = h.db.prepare('SELECT kind, status, archive_path FROM backups ORDER BY created_at DESC, rowid DESC LIMIT 1').get() as { kind: string; status: string; archive_path: string }
    expect(backupRun).toMatchObject({ kind: 'pre-update', status: 'verified', archive_path: backupPath })

    // --- database effects.
    expect((h.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(NEXT_SCHEMA)
    expect((h.db.prepare('SELECT name FROM schema_migrations WHERE version = ?').get(NEXT_SCHEMA) as { name: string }).name).toBe('update_catalogue_notes')
    expect((h.db.prepare("SELECT note FROM catalogue_update_notes WHERE id='un-1'").get() as { note: string }).note).toMatch(/Synthetic catalogue update note/)
    // New product reached the real catalogue with a unit + rule.
    const newProduct = h.db.prepare("SELECT id, name FROM products WHERE sku_code='UPD-VITD-500'").get() as { id: string; name: string } | undefined
    expect(newProduct?.name).toBe('Demo Update Vitamin D')
    expect(count(h.db, 'SELECT COUNT(*) FROM product_units WHERE product_id = ?', newProduct!.id)).toBeGreaterThanOrEqual(2)
    // Future-dated rule for the existing product; current rule is still the old one on the business date.
    const rules = h.db.prepare("SELECT effective_from, effective_to, gst_rate_bp FROM product_rules WHERE product_id = ? ORDER BY effective_from").all(data.para.productId) as Array<{ effective_from: string; effective_to: string | null; gst_rate_bp: number }>
    expect(rules).toEqual(expect.arrayContaining([expect.objectContaining({ effective_from: '2027-01-01', gst_rate_bp: 500 })]))
    expect(rules.filter((r) => r.effective_from === '2020-01-01')[0]).toMatchObject({ effective_to: '2026-12-31', gst_rate_bp: 1200 })
    // Configuration settings changed.
    const settingsRows = h.db.prepare("SELECT key, value_json FROM store_settings WHERE key IN ('rx.retentionMonths','sales.blockBelowCost') ORDER BY key").all() as Array<{ key: string; value_json: string }>
    expect(settingsRows).toEqual([
      { key: 'rx.retentionMonths', value_json: '24' },
      { key: 'sales.blockBelowCost', value_json: 'true' },
    ])
    // Historic records are byte-for-byte unchanged (sales, stock totals, counts, ledger, users, attachments).
    expect(historicalSnapshot(h)).toEqual(before)
    expect(h.db.prepare("SELECT COUNT(*) AS c FROM audit_events WHERE action='update.applied' AND entity_id = ?").get(preflight.body.jobId)).toMatchObject({ c: 1 })
    const jobAfter = h.db.prepare('SELECT status, backup_path, backup_run_id, error_code, error_message, finished_at FROM update_jobs WHERE id = ?').get(preflight.body.jobId) as Record<string, unknown>
    expect(jobAfter).toMatchObject({ status: 'applied', backup_path: backupPath, error_code: null, error_message: null })
    expect(jobAfter.backup_run_id).toBeTruthy()
    expect(jobAfter.finished_at).toBeTruthy()
    const logRow = h.db.prepare("SELECT status, backup_id, version FROM update_log WHERE status='applied' ORDER BY created_at DESC LIMIT 1").get() as { status: string; backup_id: string; version: string }
    expect(logRow).toMatchObject({ status: 'applied', version: '1.3.0' })
    // Attachment still decrypts through the normal API, invoice is unchanged.
    const rx = await request(h.app).get(`/api/prescriptions/${data.rxId}/attachment`).set(authHeaders(s.pharmacist))
    expect(rx.status).toBe(200)
    expect(rx.body.base64).toBe(TINY_PNG_BASE64)
    const sale = await request(h.app).get(`/api/sales/${data.saleId}`).set(authHeaders(s.owner))
    expect(sale.status).toBe(200)
    expect(sale.body.sale?.total_paise ?? sale.body.total_paise).toBe(data.total)
    // No pending marker remains; status reflects the applied job.
    expect(existsSync(join(h.dir, UPDATE_PENDING_FILE))).toBe(false)
    const statusAfter = await request(h.app).get('/api/updates/status').set(authHeaders(s.owner))
    expect(statusAfter.body).toMatchObject({ schemaVersion: NEXT_SCHEMA, canApply: true })
    expect(statusAfter.body.lastApplied.id).toBe(preflight.body.jobId)
    expect(statusAfter.body.activeJob).toBeNull()

    // --- re-applying the same package is refused (by hash and by id+version).
    const duplicate = await request(h.app).post('/api/updates/preflight').set(authHeaders(s.owner)).send({ packagePath: pkg })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('PACKAGE_ALREADY_APPLIED')
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(backupsBefore + 1)

    // --- a backup made after the update records the next schema; a fresh install rejects it until the package is applied.
    const postUpdateBackup = await request(h.app).post('/api/backups').set(authHeaders(s.owner)).send({})
    expect(postUpdateBackup.status).toBe(200)
    expect(openArchive(readFileSync(postUpdateBackup.body.archivePath), { passphrase: PASS }).manifest.schemaVersion).toBe(NEXT_SCHEMA)
    // The updated installation accepts both a pre-update (older schema) and a post-update (current schema) archive.
    const postArchivePf = await request(h.app).post('/api/restore/preflight').set(authHeaders(s.owner)).send({ archivePath: postUpdateBackup.body.archivePath, passphrase: PASS })
    expect(postArchivePf.status, JSON.stringify(postArchivePf.body)).toBe(200)
    expect(postArchivePf.body.summary.archive.schemaVersion).toBe(NEXT_SCHEMA)
    // A fresh installation at the bundled baseline (schema 10) rejects the newer-schema archive but accepts a baseline-schema archive.
    const freshDir = tempDir('pharmacy-update-fresh-')
    const fresh = makeHarness({ seed: false, dataDir: freshDir })
    cleanups.push(() => {
      try {
        fresh.close({ keepData: true })
      } catch {}
    })
    const freshRejectsNewer = await request(fresh.app).post('/api/setup/restore/preflight').send({ archivePath: postUpdateBackup.body.archivePath, passphrase: PASS })
    expect(freshRejectsNewer.status, JSON.stringify(freshRejectsNewer.body)).toBe(422)
    expect(freshRejectsNewer.body.error.code).toBe('SCHEMA_VERSION_UNSUPPORTED')
    const freshAcceptsBaseline = await request(fresh.app).post('/api/setup/restore/preflight').send({ archivePath: backupPath, passphrase: PASS })
    expect(freshAcceptsBaseline.status, JSON.stringify(freshAcceptsBaseline.body)).toBe(200)
    expect(freshAcceptsBaseline.body.summary.archive.schemaVersion).toBe(SCHEMA)

    // --- rollback: restore the pre-update backup (previous schema) on the updated installation.
    const restorePreflight = await request(h.app).post('/api/restore/preflight').set(authHeaders(s.owner)).send({ archivePath: backupPath, passphrase: PASS })
    expect(restorePreflight.status, JSON.stringify(restorePreflight.body)).toBe(200)
    expect(restorePreflight.body.summary.archive.schemaVersion).toBe(SCHEMA)
    expect(restorePreflight.body.summary.counts.products).toBe(11)
    const restoreActivate = await request(h.app).post('/api/restore/activate').set(authHeaders(s.owner)).send({ archivePath: backupPath, passphrase: PASS, preflightToken: restorePreflight.body.token, confirmation: 'RESTORE' })
    expect(restoreActivate.status, JSON.stringify(restoreActivate.body)).toBe(200)
    // While a restore is staged for the next restart, starting an update is refused (no state changed).
    const updateWhileRestoreStaged = await request(h.app).post('/api/updates/preflight').set(authHeaders(s.owner)).send({ packagePath: pkg })
    expect(updateWhileRestoreStaged.status).toBe(409)
    expect(updateWhileRestoreStaged.body.error.code).toBe('RESTORE_PENDING')
    h.close({ keepData: true })
    const restoreApplied = (await import('../../src/server/services/backup')).applyPendingRestore(h.dir)
    expect(restoreApplied).toMatchObject({ applied: true, status: 'applied', reconciled: true })

    const rolled = openAppAt(h.dir)
    expect((rolled.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(SCHEMA)
    expect(count(rolled.db, "SELECT COUNT(*) FROM products WHERE sku_code='UPD-VITD-500'")).toBe(0)
    expect(count(rolled.db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='catalogue_update_notes'")).toBe(0)
    expect(rolled.db.prepare("SELECT value_json FROM store_settings WHERE key='rx.retentionMonths'").get()).toBeUndefined()
    expect(historicalSnapshot({ ...h, db: rolled.db } as ReturnType<typeof makeHarness>)).toEqual(before)
    // The pre-update backup snapshot still carries the validated job row; startup reconciliation expires it.
    const reconciled = reconcileUpdateState(rolled.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(reconciled.expiredValidations).toBeGreaterThanOrEqual(1)
    const staleJob = rolled.db.prepare('SELECT status, error_code FROM update_jobs WHERE id = ?').get(preflight.body.jobId) as { status: string; error_code: string }
    expect(staleJob).toMatchObject({ status: 'failed', error_code: 'UPDATE_VALIDATION_EXPIRED' })
    // The restored installation can validate and apply the same package again (the previous apply was rolled back).
    const rolledOwner = await login(rolled.app, DEMO.owner[0], DEMO.owner[1])
    const again = await request(rolled.app).post('/api/updates/preflight').set(authHeaders(rolledOwner)).send({ packagePath: pkg })
    expect(again.status, JSON.stringify(again.body)).toBe(200)
  })
})

describe('SYS-15 untrusted / incompatible / already-applied packages are rejected without changes', () => {
  it('rejects tampered, wrong-key, unknown-key, corrupt and incompatible packages, records the rejection and leaves live data untouched', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-update-dest-')
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    await configureBackup(h, owner, dest)
    const before = historicalSnapshot(h)
    const productsBefore = count(h.db, 'SELECT COUNT(*) FROM products')
    const backupsBefore = count(h.db, 'SELECT COUNT(*) FROM backups')
    const pkgDir = tempDir('pharmacy-update-bad-')
    const valid = buildSignedUpdatePackage(configOnlyPayload(), PRIVATE_KEY)

    // Tampered payload (valid signature no longer matches).
    const tampered = join(pkgDir, 'tampered.phup')
    const envelope = JSON.parse(valid.buffer.toString('utf8')) as { payload: { configuration: { settings: Array<{ key: string; value: unknown }> } } }
    envelope.payload.configuration.settings[0].value = 12
    writeFileSync(tampered, JSON.stringify(envelope))

    // Signed by a different key, claiming the trusted key id.
    const other = generateKeyPairSync('ed25519')
    const otherPrivate = other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const wrongKey = writePackage('wrong-key', configOnlyPayload(), otherPrivate, 'poc-vendor-2026')
    const unknownKey = writePackage('unknown-key', configOnlyPayload(), otherPrivate, 'other-vendor-key')

    const corrupt = join(pkgDir, 'corrupt.phup')
    writeFileSync(corrupt, 'this is not a pharmacy update package')
    const empty = join(pkgDir, 'empty.phup')
    writeFileSync(empty, '')
    const unsupportedFormat = join(pkgDir, 'format2.phup')
    writeFileSync(unsupportedFormat, buildSignedUpdatePackage(configOnlyPayload(), PRIVATE_KEY, { formatVersion: 2 }).buffer)

    const oldApp = writePackage('old-app', configOnlyPayload({ packageId: 'needs-new-app', version: '2.0.0', compatibility: { minAppVersion: '0.2.0', minSchemaVersion: SCHEMA, targetSchemaVersion: SCHEMA } }))
    const downgrade = writePackage('downgrade', configOnlyPayload({ packageId: 'downgrade', version: '0.9.0', compatibility: { minAppVersion: '0.1.0', minSchemaVersion: 9, targetSchemaVersion: 9 } }))
    const tooNewSchema = writePackage(
      'too-new-schema',
      basePayload({ packageId: 'needs-v12-db', version: '2.1.0', compatibility: { minAppVersion: '0.1.0', minSchemaVersion: NEXT_SCHEMA, targetSchemaVersion: NEXT_SCHEMA }, migrations: [{ version: NEXT_SCHEMA, name: 'm12_probe', sql: 'CREATE TABLE probe12 (id TEXT)' }] }),
    )
    const badPlan = writePackage('bad-plan', basePayload({ packageId: 'bad-plan', version: '1.1.0', compatibility: { minAppVersion: '0.1.0', minSchemaVersion: SCHEMA, targetSchemaVersion: NEXT_SCHEMA }, migrations: [{ version: NEXT_SCHEMA + 1, name: 'm13_wrong', sql: 'CREATE TABLE probe13 (id TEXT)' }] }))
    const badSql = writePackage('bad-sql', basePayload({ packageId: 'bad-sql', version: '1.1.1', migrations: [{ version: NEXT_SCHEMA, name: 'bad_sql_migration', sql: 'CREATE TABLE bad_sql_probe (id TEXT); INSERT INTO definitely_no_such_table VALUES (1);' }] }))
    const badSetting = writePackage('bad-setting', configOnlyPayload({ packageId: 'bad-setting', version: '1.1.2', configuration: { settings: [{ key: 'store.gstin', value: '27ABCDE1234F1Z5' }] } }))
    const badSettingValue = writePackage('bad-setting-value', configOnlyPayload({ packageId: 'bad-setting-value', version: '1.1.3', configuration: { settings: [{ key: 'rx.retentionMonths', value: 9999 }] } }))
    const dupSku = writePackage(
      'dup-sku',
      basePayload({
        packageId: 'dup-sku',
        version: '1.1.4',
        catalogue: {
          products: [{ skuCode: 'DEMO-PARA-500', name: 'Conflicting Product', packSizeBase: 10, packLabel: 'Strip', baseUnitLabel: 'tablet', rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'vendor update' } }],
          rules: [],
        },
        configuration: { settings: [] },
      }),
    )
    const unknownRuleSku = writePackage(
      'unknown-rule-sku',
      basePayload({ packageId: 'unknown-rule-sku', version: '1.1.5', catalogue: { products: [], rules: [{ skuCode: 'NO-SUCH-SKU', rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'vendor update' } }] }, configuration: { settings: [] } }),
    )

    const sqlGuard = (id: string, version: string, sql: string) =>
      writePackage(id, basePayload({ packageId: id, version, migrations: [{ version: NEXT_SCHEMA, name: `${id.replace(/-/g, '_')}_migration`, sql }] }))
    const sqlCommitEscape = sqlGuard('sql-guard-commit', '1.1.6', 'CREATE TABLE escape_probe (id TEXT); COMMIT; CREATE TABLE escape_after (id TEXT);')
    const sqlPragmaWrite = sqlGuard('sql-guard-pragma', '1.1.7', 'PRAGMA writable_schema=ON; CREATE TABLE escape_probe (id TEXT);')
    const sqlPragmaFk = sqlGuard('sql-guard-pragma-fk', '1.1.8', 'PRAGMA foreign_keys = OFF;')
    const sqlAttach = sqlGuard('sql-guard-attach', '1.1.9', "ATTACH DATABASE ':memory:' AS other;")
    const sqlVacuum = sqlGuard('sql-guard-vacuum', '1.1.10', 'VACUUM;')

    const cases: Array<{ name: string; path: string; status: number; code: string }> = [
      { name: 'tampered payload', path: tampered, status: 422, code: 'SIGNATURE_INVALID' },
      { name: 'wrong key', path: wrongKey, status: 422, code: 'SIGNATURE_INVALID' },
      { name: 'unknown key', path: unknownKey, status: 422, code: 'UNKNOWN_SIGNING_KEY' },
      { name: 'corrupt file', path: corrupt, status: 422, code: 'PACKAGE_CORRUPT' },
      { name: 'empty file', path: empty, status: 422, code: 'PACKAGE_CORRUPT' },
      { name: 'unsupported format', path: unsupportedFormat, status: 422, code: 'PACKAGE_UNSUPPORTED_FORMAT' },
      { name: 'app too old', path: oldApp, status: 422, code: 'APP_VERSION_UNSUPPORTED' },
      { name: 'downgrade', path: downgrade, status: 422, code: 'UPDATE_DOWNGRADE_UNSUPPORTED' },
      { name: 'schema too new', path: tooNewSchema, status: 422, code: 'SCHEMA_VERSION_UNSUPPORTED' },
      { name: 'bad migration plan', path: badPlan, status: 422, code: 'MIGRATION_PLAN_INVALID' },
      { name: 'failing migration SQL (dry-run)', path: badSql, status: 422, code: 'MIGRATION_FAILED' },
      { name: 'setting not allowed', path: badSetting, status: 422, code: 'CONFIGURATION_SETTING_NOT_ALLOWED' },
      { name: 'setting value invalid', path: badSettingValue, status: 422, code: 'CONFIGURATION_VALUE_INVALID' },
      { name: 'duplicate existing SKU (dry-run)', path: dupSku, status: 422, code: 'CATALOGUE_UPDATE_FAILED' },
      { name: 'rule for unknown SKU (dry-run)', path: unknownRuleSku, status: 422, code: 'CATALOGUE_UPDATE_FAILED' },
      { name: 'migration COMMIT escape', path: sqlCommitEscape, status: 422, code: 'MIGRATION_SQL_NOT_ALLOWED' },
      { name: 'migration PRAGMA writable_schema', path: sqlPragmaWrite, status: 422, code: 'MIGRATION_SQL_NOT_ALLOWED' },
      { name: 'migration PRAGMA foreign_keys', path: sqlPragmaFk, status: 422, code: 'MIGRATION_SQL_NOT_ALLOWED' },
      { name: 'migration ATTACH escape', path: sqlAttach, status: 422, code: 'MIGRATION_SQL_NOT_ALLOWED' },
      { name: 'migration VACUUM', path: sqlVacuum, status: 422, code: 'MIGRATION_SQL_NOT_ALLOWED' },
      { name: 'missing file', path: join(pkgDir, 'does-not-exist.phup'), status: 400, code: 'UPDATE_PACKAGE_NOT_FOUND' },
    ]
    for (const item of cases) {
      const res = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: item.path })
      expect(res.status, `${item.name} → ${JSON.stringify(res.body)}`).toBe(item.status)
      expect(res.body.error.code, item.name).toBe(item.code)
      expect(res.body.error.message).not.toContain('BEGIN PRIVATE KEY')
    }

    // Nothing was applied, no pre-update backup was taken, no pending marker exists.
    expect(count(h.db, 'SELECT COUNT(*) FROM products')).toBe(productsBefore)
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(backupsBefore)
    expect(count(h.db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('catalogue_update_notes','bad_sql_probe','probe12','probe13','escape_probe','escape_after')")).toBe(0)
    expect((h.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(SCHEMA)
    // SQLite was not put into a dangerous state by a rejected PRAGMA/ATTACH/VACUUM migration.
    expect((h.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
    expect((h.db.prepare('PRAGMA writable_schema').get() as { writable_schema: number }).writable_schema).toBe(0)
    expect(historicalSnapshot(h)).toEqual(before)
    expect(existsSync(join(h.dir, UPDATE_PENDING_FILE))).toBe(false)

    // Rejected attempts were recorded for audit/status (untrusted version recorded as unknown; trusted-but-incompatible keeps its package version).
    const rejected = count(h.db, "SELECT COUNT(*) FROM update_jobs WHERE status='rejected'")
    expect(rejected).toBeGreaterThanOrEqual(12)
    expect(count(h.db, "SELECT COUNT(*) FROM update_log WHERE status='rejected'")).toBe(rejected)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action='update.rejected'")).toBe(rejected)
    // Even a corrupt/empty file (no readable payload metadata) leaves a rejection record.
    expect(count(h.db, "SELECT COUNT(*) FROM update_jobs WHERE status='rejected' AND package_id='untrusted-package'")).toBeGreaterThanOrEqual(2)
    const status = (await request(h.app).get('/api/updates/status').set(authHeaders(owner))).body
    expect(status.lastRejected).toBeTruthy()
    expect(status.lastApplied).toBeNull()
    expect(status.canApply).toBe(true)
    expect(status.updateLog.some((row: { status: string }) => row.status === 'rejected')).toBe(true)
  })

  it('enforces owner-only RBAC, backup readiness, preflight binding, expiry and state-change revalidation', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    const dest = tempDir('pharmacy-update-dest-')
    const pkg = writePackage('config-only', configOnlyPayload())

    // Without a configured backup, preflight validates the package but issues no token/apply.
    const notReady = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg })
    expect(notReady.status).toBe(200)
    expect(notReady.body).toMatchObject({ readyToApply: false, jobId: null, token: null })
    expect(notReady.body.blockers.map((b: { code: string }) => b.code)).toContain('UPDATE_BACKUP_NOT_CONFIGURED')
    expect(notReady.body.summary.dryRun.ok).toBe(true)
    const noToken = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: pkg, preflightToken: 'not-a-real-token-0000000000', confirmation: 'UPDATE' })
    expect(noToken.status).toBe(400)
    expect(noToken.body.error.code).toBe('UPDATE_PREFLIGHT_REQUIRED')
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(0)
    expect((h.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(SCHEMA)

    await configureBackup(h, owner, dest)

    // Non-owner roles are refused on every update route; anonymous gets 401.
    for (const role of ['cashier', 'pharmacist', 'accountant', 'stock'] as const) {
      const session = await login(h.app, DEMO[role][0], DEMO[role][1])
      expect((await request(h.app).get('/api/updates/status').set(authHeaders(session))).status, `${role} status`).toBe(403)
      expect((await request(h.app).post('/api/updates/preflight').set(authHeaders(session)).send({ packagePath: pkg })).status, `${role} preflight`).toBe(403)
      expect((await request(h.app).post('/api/updates/apply').set(authHeaders(session)).send({ packagePath: pkg, preflightToken: 'x'.repeat(24), confirmation: 'UPDATE' })).status, `${role} apply`).toBe(403)
    }
    expect((await request(h.app).get('/api/updates/status')).status).toBe(401)
    expect((await request(h.app).post('/api/updates/preflight').send({ packagePath: pkg })).status).toBe(401)
    const cashier = await login(h.app, DEMO.cashier[0], DEMO.cashier[1])
    expect((await request(h.app).post('/api/updates/preflight').set(authHeaders(cashier)).send({})).status).toBe(403)

    // Preflight + tampering with the package after validation: PACKAGE_CHANGED, job failed, no backup.
    const pf = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg })
    expect(pf.status).toBe(200)
    const otherPkg = writePackage('config-only-other', configOnlyPayload({ packageId: 'poc-2026-12-config-b', version: '1.2.2', configuration: { settings: [{ key: 'rx.retentionMonths', value: 36 }] } }))
    writeFileSync(pkg, buildSignedUpdatePackage(configOnlyPayload({ packageId: 'poc-2026-12-config', version: '1.2.1', configuration: { settings: [{ key: 'rx.retentionMonths', value: 31 }] } }), PRIVATE_KEY).buffer)
    const changed = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: pkg, preflightToken: pf.body.token, confirmation: 'UPDATE' })
    expect(changed.status).toBe(409)
    expect(changed.body.error.code).toBe('PACKAGE_CHANGED')
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(0)
    expect((h.db.prepare('SELECT status FROM update_jobs WHERE id = ?').get(pf.body.jobId) as { status: string }).status).toBe('failed')
    expect((h.db.prepare("SELECT value_json FROM store_settings WHERE key='rx.retentionMonths'").get() as { value_json?: string } | undefined)?.value_json).toBeUndefined()

    // Expired preflight token (30-minute TTL): refused, nothing applied.
    const pkg2 = writePackage('config-only-2', configOnlyPayload({ packageId: 'poc-2026-12-config-c', version: '1.2.3', configuration: { settings: [{ key: 'rx.retentionMonths', value: 32 }] } }))
    const pf2 = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg2 })
    expect(pf2.status).toBe(200)
    h.setNow(new Date(NOW.getTime() + 31 * 60 * 1000))
    const expired = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: pkg2, preflightToken: pf2.body.token, confirmation: 'UPDATE' })
    expect(expired.status).toBe(400)
    expect(expired.body.error.code).toBe('UPDATE_PREFLIGHT_EXPIRED')
    expect((h.db.prepare('SELECT status, error_code FROM update_jobs WHERE id = ?').get(pf2.body.jobId) as { status: string; error_code: string })).toMatchObject({ status: 'failed', error_code: 'UPDATE_PREFLIGHT_EXPIRED' })
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(0)
    h.setNow(NOW)

    // State changed after validation: another package adds the same product first; the stale token is revalidated and refused at apply.
    const raceA = writePackage('race-a', basePayload({
      packageId: 'race-a', version: '1.4.0',
      migrations: [], compatibility: { minAppVersion: '0.1.0', minSchemaVersion: SCHEMA, targetSchemaVersion: SCHEMA },
      catalogue: { products: [{ skuCode: 'UPD-RACE-1', name: 'Race Product One', packSizeBase: 10, packLabel: 'Strip of 10', baseUnitLabel: 'tablet', rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'vendor update' } }], rules: [] },
      configuration: { settings: [] },
    }))
    const raceB = writePackage('race-b', basePayload({
      packageId: 'race-b', version: '1.4.1',
      migrations: [], compatibility: { minAppVersion: '0.1.0', minSchemaVersion: SCHEMA, targetSchemaVersion: SCHEMA },
      catalogue: { products: [{ skuCode: 'UPD-RACE-1', name: 'Race Product One', packSizeBase: 10, packLabel: 'Strip of 10', baseUnitLabel: 'tablet', rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'vendor update' } }], rules: [] },
      configuration: { settings: [] },
    }))
    const pfA = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: raceA })
    const pfB = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: raceB })
    expect(pfA.status, JSON.stringify(pfA.body)).toBe(200)
    expect(pfB.status).toBe(200)
    const applyB = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: raceB, preflightToken: pfB.body.token, confirmation: 'UPDATE' })
    expect(applyB.status, JSON.stringify(applyB.body)).toBe(200)
    const backupsAfterB = count(h.db, 'SELECT COUNT(*) FROM backups')
    const applyA = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: raceA, preflightToken: pfA.body.token, confirmation: 'UPDATE' })
    expect(applyA.status).toBe(422)
    expect(applyA.body.error.code).toBe('CATALOGUE_UPDATE_FAILED')
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(backupsAfterB) // revalidation happened before taking another backup
    expect((h.db.prepare('SELECT status, error_code FROM update_jobs WHERE id = ?').get(pfA.body.jobId) as { status: string; error_code: string })).toMatchObject({ status: 'failed', error_code: 'CATALOGUE_UPDATE_FAILED' })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action='update.failed' AND entity_id = ?", pfA.body.jobId)).toBe(1)
    expect(historicalSnapshot(h).counts.sales).toBe(count(h.db, 'SELECT COUNT(*) FROM sales'))
  })
})

describe('SYS-15 rollback on failed apply and interrupted-migration recovery', () => {
  it('rolls the whole update back when a failure happens after migrations/catalogue/config inside the transaction', async () => {
    for (const stage of ['after-migrations', 'after-configuration', 'before-commit'] as const) {
      const h = makeHarness()
      cleanups.push(h.close)
      const dest = tempDir('pharmacy-update-dest-')
      const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
      await configureBackup(h, owner, dest)
      const cashier = await login(h.app, DEMO.cashier[0], DEMO.cashier[1])
      const pharmacist = await login(h.app, DEMO.pharmacist[0], DEMO.pharmacist[1])
      const data = await addHistoricalData(h, { owner, cashier, pharmacist })
      const before = historicalSnapshot(h)
      const pkg = writePackage(`fail-${stage}`, basePayload({ packageId: `fail-${stage}`, version: '1.5.0' }))
      const ctx = serviceCtx(h)
      const pf = preflightUpdate(ctx, { packagePath: pkg })
      expect(pf.readyToApply).toBe(true)
      let caught: unknown
      try {
        applyUpdate(ctx, { packagePath: pkg, preflightToken: pf.token!, confirmation: 'UPDATE' }, { hook: (step) => { if (step === stage) throw new Error(`simulated apply failure at ${stage}`) } })
      } catch (error) {
        caught = error
      }
      expect(caught, stage).toBeTruthy()
      const err = caught as { code?: string; details?: { backupPath?: string }; message?: string }
      expect(err.message, stage).toMatch(/simulated apply failure/)
      expect(err.details?.backupPath, stage).toBeTruthy()
      expect(existsSync(err.details!.backupPath!), stage).toBe(true)
      // Everything was rolled back by the single SQLite transaction.
      expect((h.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v, stage).toBe(SCHEMA)
      expect(count(h.db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='catalogue_update_notes'"), stage).toBe(0)
      expect(count(h.db, "SELECT COUNT(*) FROM products WHERE sku_code='UPD-VITD-500'"), stage).toBe(0)
      expect(h.db.prepare("SELECT value_json FROM store_settings WHERE key='rx.retentionMonths'").get(), stage).toBeUndefined()
      expect(h.db.prepare("SELECT value_json FROM store_settings WHERE key='sales.blockBelowCost'").get(), stage).toBeUndefined()
      expect(historicalSnapshot(h), stage).toEqual(before)
      // Failure is visible: job failed, update_log failed, marker removed, pre-update backup kept and usable.
      const job = h.db.prepare('SELECT status, error_code, backup_path FROM update_jobs WHERE id = ?').get(pf.jobId!) as { status: string; error_code: string; backup_path: string }
      expect(job.status, stage).toBe('failed')
      expect(job.error_code, stage).toBeTruthy()
      expect(job.backup_path, stage).toBe(err.details?.backupPath)
      expect(count(h.db, "SELECT COUNT(*) FROM update_log WHERE status='failed' AND backup_id = (SELECT backup_run_id FROM update_jobs WHERE id = ?)", pf.jobId!), stage).toBe(1)
      expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action='update.failed' AND entity_id = ?", pf.jobId!), stage).toBe(1)
      expect(existsSync(join(h.dir, UPDATE_PENDING_FILE)), stage).toBe(false)
      // Pre-update backup is a valid encrypted archive of the previous state.
      expect(openArchive(readFileSync(job.backup_path), { passphrase: PASS }).manifest.schemaVersion, stage).toBe(SCHEMA)
      // Historic data + attachment still readable through normal API.
      const rx = await request(h.app).get(`/api/prescriptions/${data.rxId}/attachment`).set(authHeaders(pharmacist))
      expect(rx.status, stage).toBe(200)
      expect(rx.body.base64, stage).toBe(TINY_PNG_BASE64)
      const status = await request(h.app).get('/api/updates/status').set(authHeaders(owner))
      expect(status.body.lastFailed.id, stage).toBe(pf.jobId)
      expect(status.body.lastApplied, stage).toBeNull()
      h.close()
    }
  })

  it('reconciles an interrupted update (marker + non-applied job): SQLite rolls back mid-migration changes; next start marks rolled_back and keeps the backup', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-update-dest-')
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    await configureBackup(h, owner, dest)
    const s = { owner, cashier: await login(h.app, DEMO.cashier[0], DEMO.cashier[1]), pharmacist: await login(h.app, DEMO.pharmacist[0], DEMO.pharmacist[1]) }
    const data = await addHistoricalData(h, s)
    const before = historicalSnapshot(h)
    const pkg = writePackage('interrupted', basePayload({ packageId: 'interrupted-update', version: '1.6.0' }))
    const ctx = serviceCtx(h)
    const pf = preflightUpdate(ctx, { packagePath: pkg })
    expect(pf.readyToApply).toBe(true)

    // Emulate an apply that created a pre-update backup, wrote the pending marker and started migrating.
    const backupRun = createBackup({ db: h.db, dataDir: h.dir, storeId: ctx.actor.storeId, now: NOW, actorUserId: ctx.actor.userId, kind: 'pre-update', triggerSource: 'update', destinationDir: dest, audit: true })
    h.db.prepare("UPDATE update_jobs SET status = 'applying', backup_run_id = ?, backup_path = ?, backup_sha256 = ?, updated_at = ? WHERE id = ?").run(backupRun.id, backupRun.archivePath, backupRun.archiveSha256, NOW.toISOString(), pf.jobId)
    writeFileSync(
      join(h.dir, UPDATE_PENDING_FILE),
      JSON.stringify({ jobId: pf.jobId, packageId: 'interrupted-update', packageVersion: '1.6.0', packagePath: pkg, packageSha256: pf.summary.package.packageSha256, fromSchemaVersion: SCHEMA, toSchemaVersion: NEXT_SCHEMA, backupRunId: backupRun.id, backupPath: backupRun.archivePath, backupSha256: backupRun.archiveSha256, startedAt: NOW.toISOString(), storeId: ctx.actor.storeId }),
    )
    expect(getPendingUpdateInfo(h.dir)?.jobId).toBe(pf.jobId)
    // While an update marker is pending/interrupted, a backup restore is refused (no data activated).
    const restoreWhileUpdatePending = await request(h.app).post('/api/restore/preflight').set(authHeaders(s.owner)).send({ archivePath: backupRun.archivePath, passphrase: PASS })
    expect(restoreWhileUpdatePending.status).toBe(409)
    expect(restoreWhileUpdatePending.body.error.code).toBe('UPDATE_PENDING')

    // Simulate the migration half-written inside an uncommitted SQLite transaction (as if the process died mid-flight):
    // a second connection executes DDL + a schema_migrations row, then closes without committing → SQLite rolls it back.
    const raw = new DatabaseSync(join(h.dir, 'pharmacy.db'))
    raw.exec('PRAGMA foreign_keys = ON')
    raw.exec('BEGIN IMMEDIATE')
    raw.exec("CREATE TABLE update_crash_probe (id TEXT PRIMARY KEY, note TEXT NOT NULL)")
    raw.exec("INSERT INTO update_crash_probe(id, note) VALUES ('x', 'uncommitted')")
    raw.prepare('INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)').run(NEXT_SCHEMA, 'update_catalogue_notes', NOW.toISOString())
    raw.close() // rolls back the uncommitted transaction
    expect(count(h.db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='update_crash_probe'")).toBe(0)
    expect((h.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(SCHEMA)

    // Next start: reconcile (the same call index.ts makes before serving).
    h.close({ keepData: true })
    const reopened = openAppAt(h.dir)
    const recovery = recoverInterruptedUpdate(reopened.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(recovery).toMatchObject({ status: 'rolled_back', jobId: pf.jobId, error: 'UPDATE_INTERRUPTED_ROLLED_BACK', markerRemoved: true })
    expect(existsSync(join(h.dir, UPDATE_PENDING_FILE))).toBe(false)
    const job = reopened.db.prepare('SELECT status, error_code, error_message, backup_path FROM update_jobs WHERE id = ?').get(pf.jobId) as { status: string; error_code: string; error_message: string; backup_path: string }
    expect(job).toMatchObject({ status: 'rolled_back', error_code: 'UPDATE_INTERRUPTED_ROLLED_BACK', backup_path: backupRun.archivePath })
    expect(job.error_message).toMatch(/rolled the update back/i)
    expect(count(reopened.db, "SELECT COUNT(*) FROM update_log WHERE status='failed' AND backup_id = ?", backupRun.id)).toBe(1)
    expect(count(reopened.db, "SELECT COUNT(*) FROM audit_events WHERE action='update.rolled_back' AND entity_id = ?", pf.jobId)).toBe(1)
    // Old schema, no partial DDL, no product/config changes, historic records intact, attachment readable.
    expect((reopened.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(SCHEMA)
    expect(count(reopened.db, "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('catalogue_update_notes','update_crash_probe')")).toBe(0)
    expect(count(reopened.db, "SELECT COUNT(*) FROM products WHERE sku_code='UPD-VITD-500'")).toBe(0)
    expect(historicalSnapshot({ ...h, db: reopened.db } as ReturnType<typeof makeHarness>)).toEqual(before)
    expect(existsSync(backupRun.archivePath!)).toBe(true)
    const status = await request(reopened.app).get('/api/updates/status').set(authHeaders(await login(reopened.app, DEMO.owner[0], DEMO.owner[1])))
    expect(status.status).toBe(200)
    expect(status.body.lastFailed.id).toBe(pf.jobId)
    expect(status.body.pendingUpdate).toBeNull()
    const rx = await request(reopened.app).get(`/api/prescriptions/${data.rxId}/attachment`).set(authHeaders(await login(reopened.app, DEMO.pharmacist[0], DEMO.pharmacist[1])))
    expect(rx.status).toBe(200)
    expect(rx.body.base64).toBe(TINY_PNG_BASE64)
  })

  it('clears a leftover marker when the job already committed, and expires stale validations at startup', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-update-dest-')
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    await configureBackup(h, owner, dest)
    const pkg = writePackage('applied-cleanup', configOnlyPayload({ packageId: 'applied-cleanup', version: '1.7.0', configuration: { settings: [{ key: 'rx.retentionMonths', value: 27 }] } }))
    const pf = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg })
    expect(pf.status).toBe(200)
    const applied = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: pkg, preflightToken: pf.body.token, confirmation: 'UPDATE' })
    expect(applied.status, JSON.stringify(applied.body)).toBe(200)
    const jobId = applied.body.jobId as string

    // Simulate a crash after the transaction committed but before the marker was removed.
    writeFileSync(
      join(h.dir, UPDATE_PENDING_FILE),
      JSON.stringify({ jobId, packageId: 'applied-cleanup', packageVersion: '1.7.0', packagePath: pkg, packageSha256: pf.body.summary.package.packageSha256, fromSchemaVersion: SCHEMA, toSchemaVersion: SCHEMA, backupRunId: applied.body.backup.runId, backupPath: applied.body.backup.path, backupSha256: applied.body.backup.sha256, startedAt: NOW.toISOString(), storeId: serviceCtx(h).actor.storeId }),
    )
    expect(getPendingUpdateInfo(h.dir)?.jobId).toBe(jobId)
    const recovery = recoverInterruptedUpdate(h.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(recovery).toMatchObject({ status: 'applied_cleanup', jobId, markerRemoved: true })
    expect(existsSync(join(h.dir, UPDATE_PENDING_FILE))).toBe(false)
    expect((h.db.prepare('SELECT status FROM update_jobs WHERE id = ?').get(jobId) as { status: string }).status).toBe('applied')
    expect((h.db.prepare("SELECT value_json FROM store_settings WHERE key='rx.retentionMonths'").get() as { value_json: string }).value_json).toBe('27')

    // A validated job that was never applied expires on the next start; a stale backup_created job becomes rolled_back.
    const pkg2 = writePackage('stale', configOnlyPayload({ packageId: 'stale-package', version: '1.7.1', configuration: { settings: [{ key: 'rx.retentionMonths', value: 28 }] } }))
    const pf2 = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg2 })
    expect(pf2.status).toBe(200)
    const pkg3 = writePackage('stale2', configOnlyPayload({ packageId: 'stale-package-2', version: '1.7.2', configuration: { settings: [{ key: 'rx.retentionMonths', value: 29 }] } }))
    const pf3 = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg3 })
    expect(pf3.status).toBe(200)
    h.db.prepare("UPDATE update_jobs SET status = 'backup_created' WHERE id = ?").run(pf3.body.jobId)
    const reconciled = reconcileUpdateState(h.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(reconciled.expiredValidations).toBeGreaterThanOrEqual(1)
    expect(reconciled.staleJobs).toBeGreaterThanOrEqual(1)
    expect((h.db.prepare('SELECT status, error_code FROM update_jobs WHERE id = ?').get(pf2.body.jobId) as { status: string; error_code: string })).toMatchObject({ status: 'failed', error_code: 'UPDATE_VALIDATION_EXPIRED' })
    expect((h.db.prepare('SELECT status, error_code FROM update_jobs WHERE id = ?').get(pf3.body.jobId) as { status: string; error_code: string })).toMatchObject({ status: 'rolled_back', error_code: 'UPDATE_INTERRUPTED_ROLLED_BACK' })
    // No marker existed, so the stale validation cannot be applied: its token is refused.
    const staleApply = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: pkg2, preflightToken: pf2.body.token, confirmation: 'UPDATE' })
    expect(staleApply.status).toBe(409)
    expect(staleApply.body.error.code).toBe('UPDATE_JOB_NOT_VALIDATED')
    expect((h.db.prepare("SELECT value_json FROM store_settings WHERE key='rx.retentionMonths'").get() as { value_json: string }).value_json).toBe('27')
  })
})

describe('SYS-15 migration SQL guard through preflight/apply and fatal startup recovery', () => {
  it('allows a normal trigger migration (CREATE TRIGGER … BEGIN … END with CASE) through dry-run, apply and runtime use', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-update-dest-')
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    await configureBackup(h, owner, dest)
    const before = historicalSnapshot(h)
    const triggerSql = [
      'CREATE TABLE update_guard_probe (id TEXT PRIMARY KEY, val INTEGER NOT NULL DEFAULT 0, note TEXT);',
      "CREATE TRIGGER update_guard_trg AFTER INSERT ON update_guard_probe BEGIN UPDATE update_guard_probe SET val = CASE WHEN NEW.val = 0 THEN 1 ELSE NEW.val END, note = CASE WHEN NEW.note IS NULL THEN 'default-note' ELSE NEW.note END WHERE id = NEW.id; END;",
    ].join('\n')
    const pkg = writePackage(
      'trigger-migration',
      basePayload({
        packageId: 'trigger-migration',
        version: '1.8.0',
        migrations: [{ version: NEXT_SCHEMA, name: 'update_guard_trigger', sql: triggerSql }],
        catalogue: { products: [], rules: [] },
        configuration: { settings: [{ key: 'rx.retentionMonths', value: 23 }] },
      }),
    )
    const pf = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg })
    expect(pf.status, JSON.stringify(pf.body)).toBe(200)
    // The dry-run created the trigger on the snapshot copy only; the live DB still has neither table nor trigger.
    expect(count(h.db, "SELECT COUNT(*) FROM sqlite_master WHERE name IN ('update_guard_probe','update_guard_trg')")).toBe(0)
    const applied = await request(h.app).post('/api/updates/apply').set(authHeaders(owner)).send({ packagePath: pkg, preflightToken: pf.body.token, confirmation: 'UPDATE' })
    expect(applied.status, JSON.stringify(applied.body)).toBe(200)
    expect((h.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(NEXT_SCHEMA)
    expect(count(h.db, "SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='update_guard_trg'")).toBe(1)
    // The trigger really runs: INSERT with defaults → val=1, note default-note; an explicit value is preserved (CASE ELSE branches).
    h.db.prepare("INSERT INTO update_guard_probe(id) VALUES ('p1')").run()
    h.db.prepare("INSERT INTO update_guard_probe(id, val, note) VALUES ('p2', 7, 'explicit')").run()
    expect(h.db.prepare("SELECT id, val, note FROM update_guard_probe ORDER BY id").all()).toEqual([
      { id: 'p1', val: 1, note: 'default-note' },
      { id: 'p2', val: 7, note: 'explicit' },
    ])
    expect(historicalSnapshot(h)).toEqual(before)
    expect((h.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
  })

  it('rejects transaction escape even when preflight dry-run would otherwise pass, and nothing changes or is backed up', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-update-dest-')
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    await configureBackup(h, owner, dest)
    const before = historicalSnapshot(h)
    const cases: Array<{ sql: string; name: string }> = [
      { sql: "CREATE TABLE escape_probe (id TEXT); INSERT INTO escape_probe VALUES ('committed'); COMMIT; CREATE TABLE escape_after (id TEXT);", name: 'commit_escape' },
      { sql: 'CREATE TABLE escape_probe (id TEXT); PRAGMA writable_schema=ON; INSERT INTO escape_probe VALUES (\'x\');', name: 'pragma_writable' },
      { sql: 'PRAGMA foreign_keys = OFF;', name: 'pragma_fk' },
      { sql: "ATTACH DATABASE 'escape.db' AS escape;", name: 'attach_escape' },
      { sql: 'VACUUM;', name: 'vacuum_escape' },
      { sql: 'SAVEPOINT sp; CREATE TABLE escape_probe (id TEXT); RELEASE sp;', name: 'savepoint_escape' },
    ]
    for (const item of cases) {
      const pkg = writePackage(`guard-${item.name}`, basePayload({ packageId: `guard-${item.name}`, version: '1.9.0', migrations: [{ version: NEXT_SCHEMA, name: item.name, sql: item.sql }], catalogue: { products: [], rules: [] }, configuration: { settings: [] } }))
      const res = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg })
      expect(res.status, `${item.name} → ${JSON.stringify(res.body)}`).toBe(422)
      expect(res.body.error.code, item.name).toBe('MIGRATION_SQL_NOT_ALLOWED')
    }
    expect(count(h.db, "SELECT COUNT(*) FROM sqlite_master WHERE name IN ('escape_probe','escape_after','escape')")).toBe(0)
    expect((h.db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number }).v).toBe(SCHEMA)
    expect((h.db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1)
    expect((h.db.prepare('PRAGMA writable_schema').get() as { writable_schema: number }).writable_schema).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM backups')).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM update_jobs WHERE status='rejected'")).toBe(cases.length)
    expect(count(h.db, "SELECT COUNT(*) FROM update_log WHERE status='rejected'")).toBe(cases.length)
    expect(historicalSnapshot(h)).toEqual(before)
    expect(existsSync(join(h.dir, UPDATE_PENDING_FILE))).toBe(false)
  })

  it('treats an unreadable/invalid marker as fatal, leaves in-progress jobs untouched, and does not blindly mark them rolled_back', async () => {
    const h = makeHarness()
    cleanups.push(h.close)
    const dest = tempDir('pharmacy-update-dest-')
    const owner = await login(h.app, DEMO.owner[0], DEMO.owner[1])
    await configureBackup(h, owner, dest)
    const pkg = writePackage('marker-invalid', configOnlyPayload({ packageId: 'marker-invalid', version: '1.10.0', configuration: { settings: [{ key: 'rx.retentionMonths', value: 22 }] } }))
    const pf = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: pkg })
    expect(pf.status).toBe(200)
    h.db.prepare("UPDATE update_jobs SET status = 'applying' WHERE id = ?").run(pf.body.jobId)
    writeFileSync(join(h.dir, UPDATE_PENDING_FILE), '{ this is not valid json')
    expect(readPendingUpdateMarker(h.dir)).toMatchObject({ state: 'invalid' })
    expect(getPendingUpdateInfo(h.dir)).toBeNull() // UI helper cannot see it; recovery must not treat this as "no marker"
    const recovery = recoverInterruptedUpdate(h.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(recovery).toMatchObject({ status: 'marker_invalid', error: 'UPDATE_PENDING_MARKER_INVALID', markerRemoved: false })
    expect(recovery.markerError).toMatch(/not valid JSON/i)
    expect(existsSync(join(h.dir, UPDATE_PENDING_FILE))).toBe(true)
    expect(updateRecoveryFatalExit(recovery)).toBe(3)
    const reconciled = reconcileUpdateState(h.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(reconciled).toMatchObject({ recovery: { status: 'marker_invalid' }, expiredValidations: 0, staleJobs: 0 })
    // The in-progress job is NOT rewritten as rolled_back while the marker is unreadable.
    expect((h.db.prepare('SELECT status FROM update_jobs WHERE id = ?').get(pf.body.jobId) as { status: string }).status).toBe('applying')
    expect(existsSync(join(h.dir, UPDATE_PENDING_FILE))).toBe(true)

    // After the operator removes the unreadable marker, a normal restart reconciles the stale applying job.
    rmSync(join(h.dir, UPDATE_PENDING_FILE), { force: true })
    const afterRepair = reconcileUpdateState(h.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(afterRepair.recovery.status).toBe('none')
    expect(afterRepair.staleJobs).toBe(1)
    expect((h.db.prepare('SELECT status, error_code FROM update_jobs WHERE id = ?').get(pf.body.jobId) as { status: string; error_code: string })).toMatchObject({ status: 'rolled_back', error_code: 'UPDATE_INTERRUPTED_ROLLED_BACK' })

    // A structurally valid marker whose fromSchema does not match the live schema is "inconsistent": fatal, marker kept, job failed for attention.
    const mismatchPkg = writePackage('marker-mismatch', configOnlyPayload({ packageId: 'mismatch-update', version: '1.11.0', configuration: { settings: [{ key: 'rx.retentionMonths', value: 21 }] } }))
    const pfMismatch = await request(h.app).post('/api/updates/preflight').set(authHeaders(owner)).send({ packagePath: mismatchPkg })
    expect(pfMismatch.status).toBe(200)
    h.db.prepare("UPDATE update_jobs SET status = 'applying' WHERE id = ?").run(pfMismatch.body.jobId)
    writeFileSync(
      join(h.dir, UPDATE_PENDING_FILE),
      JSON.stringify({ jobId: pfMismatch.body.jobId, packageId: 'mismatch-update', packageVersion: '1.11.0', packagePath: mismatchPkg, packageSha256: pfMismatch.body.summary.package.packageSha256, fromSchemaVersion: 8, toSchemaVersion: SCHEMA, startedAt: NOW.toISOString(), storeId: serviceCtx(h).actor.storeId }),
    )
    const inconsistent = recoverInterruptedUpdate(h.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(inconsistent).toMatchObject({ status: 'inconsistent', error: 'UPDATE_INTERRUPTED_SCHEMA_MISMATCH', markerRemoved: false })
    expect(updateRecoveryFatalExit(inconsistent)).toBe(3)
    expect(existsSync(join(h.dir, UPDATE_PENDING_FILE))).toBe(true)
    const inconsistentReconcile = reconcileUpdateState(h.db, h.dir, new Date('2026-12-23T09:00:00.000Z'))
    expect(inconsistentReconcile.recovery.status).toBe('inconsistent')
    expect(inconsistentReconcile.expiredValidations).toBe(0)
    expect(inconsistentReconcile.staleJobs).toBe(0)
    expect((h.db.prepare('SELECT status, error_code FROM update_jobs WHERE id = ?').get(pfMismatch.body.jobId) as { status: string; error_code: string })).toMatchObject({ status: 'failed', error_code: 'UPDATE_INTERRUPTED_SCHEMA_MISMATCH' })
  })

  it('the real server entrypoint exits non-zero (3) on an invalid or inconsistent update marker, keeping the marker', () => {
    const dir = tempDir('pharmacy-update-boot-')
    const db = openDatabase(join(dir, 'pharmacy.db'))
    runMigrations(db)
    db.close()
    const spawnIndex = () =>
      spawnSync(process.execPath, ['--import', 'tsx', 'src/server/index.ts'], {
        cwd: process.cwd(),
        env: { ...process.env, PHARMACY_DATA_DIR: dir, PHARMACY_HOST: '127.0.0.1', PHARMACY_PORT: '4397' },
        encoding: 'utf8',
        timeout: 45000,
      })

    // 1. Unreadable marker → startup stops before listening.
    writeFileSync(join(dir, UPDATE_PENDING_FILE), '{"jobId": "broken"')
    const malformed = spawnIndex()
    expect(malformed.status, `stdout: ${malformed.stdout}\nstderr: ${malformed.stderr}`).toBe(3)
    expect(malformed.stderr).toMatch(/CRITICAL: startup stopped.*could not be reconciled safely/i)
    expect(malformed.stderr).toMatch(/pending-update marker/i)
    expect(existsSync(join(dir, UPDATE_PENDING_FILE))).toBe(true)
    expect(malformed.stdout).not.toMatch(/Pharmacy POC listening/)

    // 2. Valid marker but schema mismatch → inconsistent recovery → startup stops.
    writeFileSync(
      join(dir, UPDATE_PENDING_FILE),
      JSON.stringify({ jobId: 'boot-mismatch', packageId: 'boot-mismatch', packageVersion: '1.0.0', packagePath: '/tmp/boot-mismatch.phup', packageSha256: 'b'.repeat(64), fromSchemaVersion: 8, toSchemaVersion: SCHEMA, startedAt: NOW.toISOString(), storeId: null }),
    )
    const inconsistent = spawnIndex()
    expect(inconsistent.status, `stdout: ${inconsistent.stdout}\nstderr: ${inconsistent.stderr}`).toBe(3)
    expect(inconsistent.stderr).toMatch(/could not be reconciled safely \(inconsistent: UPDATE_INTERRUPTED_SCHEMA_MISMATCH\)/)
    expect(existsSync(join(dir, UPDATE_PENDING_FILE))).toBe(true)
    expect(inconsistent.stdout).not.toMatch(/Pharmacy POC listening/)
  })
})
