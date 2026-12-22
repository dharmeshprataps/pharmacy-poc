import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { newId, openDatabase, runMigrations } from '../../src/server/db'
import { createApp } from '../../src/server/app'
import { applyPendingRestore } from '../../src/server/services/backup'
import { IMPORT_DATASETS, IMPORT_TEMPLATES, type ImportDataset } from '../../src/server/services/imports'
import type { MigrationDetail, MigrationInspectResult } from '../../src/server/services/erp-migration'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

type Session = Awaited<ReturnType<typeof login>>
const FIXTURE_DIR = resolve(process.cwd(), 'tests/fixtures/erp-migration')
const BACKUP_PASS = 'Migration#Backup2026'

function fixtureFile(dataset: ImportDataset, filename: string) {
  return { dataset, filename, contentBase64: readFileSync(resolve(FIXTURE_DIR, filename)).toString('base64') }
}

function legacyErpFiles() {
  return [
    fixtureFile('products', 'legacy-erp-products.csv'),
    fixtureFile('suppliers', 'legacy-erp-suppliers.csv'),
    fixtureFile('customers', 'legacy-erp-customers.csv'),
    fixtureFile('opening_lots', 'legacy-erp-lots.csv'),
    fixtureFile('opening_balances', 'legacy-erp-balances.csv'),
  ]
}

function expectedTotals(): Record<string, number> {
  return JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'expected-totals.json'), 'utf8'))
}

function legacyMapping() {
  return {
    products: { 'ERP-P-EXIST': 'DEMO-PARA-500' },
    suppliers: { 'ERP-V-EXIST': 'SUP-01' },
    customers: { 'ERP-C-EXIST': '9000000101' },
  }
}

function count(h: TestHarness, table: string): number {
  return Number((h.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c)
}

function countWhere(h: TestHarness, table: string, where: string, ...params: unknown[]): number {
  return Number((h.db.prepare(`SELECT COUNT(*) AS c FROM ${table} WHERE ${where}`).get(...(params as never[])) as { c: number }).c)
}

function one<T = Record<string, unknown>>(h: TestHarness, sql: string, ...params: unknown[]): T {
  return h.db.prepare(sql).get(...(params as never[])) as T
}

function all<T = Record<string, unknown>>(h: TestHarness, sql: string, ...params: unknown[]): T[] {
  return h.db.prepare(sql).all(...(params as never[])) as T[]
}

async function configureBackup(h: TestHarness, owner: Session): Promise<string> {
  const dest = mkdtempSync(join(tmpdir(), 'pharmacy-migration-backup-'))
  cleanups.push(() => rmSync(dest, { recursive: true, force: true }))
  const pass = await request(h.app).post('/api/backups/passphrase').set(authHeaders(owner)).send({ passphrase: BACKUP_PASS })
  expect(pass.status, JSON.stringify(pass.body)).toBe(200)
  const settings = await request(h.app).put('/api/backups/settings').set(authHeaders(owner)).send({ destinationDir: dest, retainCount: 10 })
  expect(settings.status, JSON.stringify(settings.body)).toBe(200)
  return dest
}

function createMigration(h: TestHarness, session: Session, body: Record<string, unknown>) {
  return request(h.app).post('/api/migrations').set(authHeaders(session)).send(body)
}

function getMigration(h: TestHarness, session: Session, id: string) {
  return request(h.app).get(`/api/migrations/${id}`).set(authHeaders(session))
}

function patchReconciliation(h: TestHarness, session: Session, id: string, body: Record<string, unknown>) {
  return request(h.app).patch(`/api/migrations/${id}/reconciliation`).set(authHeaders(session)).send(body)
}

function patchMapping(h: TestHarness, session: Session, id: string, mapping: Record<string, unknown>) {
  return request(h.app).patch(`/api/migrations/${id}/mapping`).set(authHeaders(session)).send({ mapping })
}

function preBackup(h: TestHarness, session: Session, id: string, body: Record<string, unknown> = {}) {
  return request(h.app).post(`/api/migrations/${id}/backup`).set(authHeaders(session)).send(body)
}

function approveMigration(h: TestHarness, session: Session, id: string, key?: string) {
  return request(h.app).post(`/api/migrations/${id}/approve`).set(authHeaders(session)).send(key === undefined ? {} : { idempotencyKey: key })
}

function issueCodes(detail: MigrationDetail): string[] {
  return detail.blockingIssues.map((issue) => issue.code)
}

/** Canonical CSV builder for small self-contained migrations (no preset mapping needed). */
function csvFromObjects(dataset: ImportDataset, rows: Array<Record<string, unknown>>): string {
  const def = IMPORT_TEMPLATES[dataset]
  const esc = (value: unknown): string => {
    const s = String(value ?? '')
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  return `${[def.columns.map((c) => esc(c.label)).join(','), ...rows.map((row) => def.columns.map((c) => esc(row[c.key] ?? '')).join(','))].join('\r\n')}\r\n`
}

function canonicalFile(dataset: ImportDataset, rows: Array<Record<string, unknown>>, filename = `${dataset}.csv`) {
  return { dataset, filename, contentBase64: Buffer.from(csvFromObjects(dataset, rows), 'utf8').toString('base64') }
}

describe('ON-03 guided legacy ERP migration — preset, mapping and reconciliation happy path', () => {
  it('inspects synthetic legacy exports, maps aliases/unmatched IDs, reconciles totals side-by-side, requires a pre-migration backup and posts an immutable cutover report exactly once', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const dest = await configureBackup(h, owner)
    const before = {
      products: count(h, 'products'), suppliers: count(h, 'suppliers'), customers: count(h, 'customers'), lots: count(h, 'lots'),
      movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events'),
    }
    const summaryBefore = (await request(h.app).get('/api/inventory/summary').set(authHeaders(owner))).body

    // ---- presets & inspection (guided mapping, no credentials, no persistence) ----
    expect((await request(h.app).get('/api/migrations/presets')).status).toBe(401)
    expect((await request(h.app).get('/api/migrations/presets').set(authHeaders(cashier))).status).toBe(403)
    const presets = await request(h.app).get('/api/migrations/presets').set(authHeaders(stock))
    expect(presets.status).toBe(200)
    expect(presets.body.items.map((p: { id: string }) => p.id)).toEqual(['legacy-erp-export', 'legacy-chemist-suite'])
    expect(presets.body.items.every((p: { notes: string[] }) => p.notes.join(' ').toLowerCase().includes('synthetic'))).toBe(true)
    expect(presets.body.fields.products.find((f: { key: string }) => f.key === 'sourceId')).toMatchObject({ label: 'Source ID', required: true })
    expect(presets.body.fields.opening_lots.filter((f: { required: boolean }) => f.required).map((f: { key: string }) => f.key)).toEqual(expect.arrayContaining(['lotSourceId', 'productSourceId', 'batchNo', 'expiry', 'qtyUnits', 'mrpPaise', 'totalCostPaise']))

    const inspected = await request(h.app).post('/api/migrations/inspect').set(authHeaders(stock)).send({ presetId: 'legacy-erp-export', files: legacyErpFiles() })
    expect(inspected.status, JSON.stringify(inspected.body)).toBe(200)
    const inspectBody = inspected.body as MigrationInspectResult
    expect(inspectBody.canStage).toBe(true)
    expect(inspectBody.files).toHaveLength(5)
    for (const file of inspectBody.files) {
      expect(file.canStage, JSON.stringify(file)).toBe(true)
      expect(file.missingRequiredFields).toEqual([])
    }
    const productInspect = inspectBody.files.find((f) => f.dataset === 'products')!
    expect(productInspect.mapping).toMatchObject({ sourceId: 'Item ID', skuCode: 'Item Code', name: 'Item Name', packSizeBase: 'Pack Size', packLabel: 'Pack', baseUnitLabel: 'Unit', hsn: 'HSN', gstRateBp: 'GST %', schedule: 'Schedule' })
    expect(productInspect.unmappedSourceHeaders).toEqual([])
    const lotInspect = inspectBody.files.find((f) => f.dataset === 'opening_lots')!
    expect(lotInspect.mapping).toMatchObject({ lotSourceId: 'Lot Key', productSourceId: 'Item Ref', batchNo: 'Batch No', expiry: 'Expiry', qtyUnits: 'Qty', unitCode: 'Unit', mrpPaise: 'MRP', totalCostPaise: 'Total Cost', supplierSourceId: 'Vendor Ref' })
    // Inspection does not stage or post anything.
    expect(count(h, 'migration_runs')).toBe(0)
    expect(count(h, 'import_batches')).toBe(0)
    expect(count(h, 'products')).toBe(before.products)

    // Without a preset, legacy headers are not recognized: guide the user to map or choose a preset.
    const noPreset = await request(h.app).post('/api/migrations/inspect').set(authHeaders(stock)).send({ files: [fixtureFile('products', 'legacy-erp-products.csv')] })
    expect(noPreset.status).toBe(200)
    expect(noPreset.body.canStage).toBe(false)
    expect(noPreset.body.files[0].missingRequiredFields.length).toBeGreaterThan(0)
    expect(noPreset.body.files[0].missingRequiredFields).toEqual(expect.arrayContaining(['skuCode']))
    expect(noPreset.body.files[0].headers).toContain('Item ID')
    // A second synthetic preset maps different concatenated headers.
    const suite = await request(h.app).post('/api/migrations/inspect').set(authHeaders(owner)).send({ presetId: 'legacy-chemist-suite', files: [fixtureFile('products', 'chemist-suite-products.csv')] })
    expect(suite.status).toBe(200)
    expect(suite.body.canStage).toBe(true)
    expect(suite.body.files[0].mapping).toMatchObject({ sourceId: 'LegacyProductId', skuCode: 'ProductCode', name: 'ProductName', packSizeBase: 'PackSize', hsn: 'HSNCode', gstRateBp: 'GSTRate', schedule: 'DrugSchedule' })
    // Custom headers: unmapped by default, but editable field mapping makes it stageable.
    const customNoMap = await request(h.app).post('/api/migrations/inspect').set(authHeaders(owner)).send({ files: [fixtureFile('products', 'custom-products.csv')] })
    expect(customNoMap.status).toBe(200)
    expect(customNoMap.body.canStage).toBe(false)
    expect(customNoMap.body.files[0].unmappedSourceHeaders).toContain('PROD_KEY')
    const customMapping = { sourceId: 'PROD_KEY', skuCode: 'PROD_CODE', name: 'PROD_NAME', packSizeBase: 'PACK_N', packLabel: 'STRIP_LABEL', baseUnitLabel: 'BASE_UOM', hsn: 'HSN_CODE', gstRateBp: 'GST_PCT', schedule: 'DRUG_CLASS', classificationVerified: 'CLASS_SOURCE' }
    const customMapped = await request(h.app).post('/api/migrations/inspect').set(authHeaders(owner)).send({ files: [{ ...fixtureFile('products', 'custom-products.csv'), columnMap: customMapping }] })
    expect(customMapped.status).toBe(200)
    expect(customMapped.body.canStage).toBe(true)
    expect(customMapped.body.files[0].mapping).toMatchObject({ sourceId: 'PROD_KEY', skuCode: 'PROD_CODE', name: 'PROD_NAME', packSizeBase: 'PACK_N', hsn: 'HSN_CODE', gstRateBp: 'GST_PCT' })
    expect(customMapped.body.files[0].missingRequiredFields).toEqual([])
    expect((await request(h.app).post('/api/migrations/inspect').set(authHeaders(owner)).send({ presetId: 'no-such-preset', files: legacyErpFiles() })).status).toBe(400)
    expect((await request(h.app).post('/api/migrations/inspect').set(authHeaders(owner)).send({ files: [{ ...fixtureFile('products', 'legacy-erp-products.csv'), columnMap: { nope: 'x' } }] })).status).toBe(400)

    // ---- stage migration with preset mapping + expected legacy totals ----
    const expected = expectedTotals()
    const created = await createMigration(h, stock, {
      presetId: 'legacy-erp-export',
      files: legacyErpFiles(),
      asOfDate: '2026-12-22',
      sourceLabel: 'Legacy ERP cutover — synthetic fixture',
      notes: 'ON-03 acceptance: aliases + unmatched IDs',
      expected,
    })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    let detail = created.body as MigrationDetail
    const migrationId = detail.migration.id
    expect(detail.migration).toMatchObject({ status: 'staged', presetId: 'legacy-erp-export', presetName: 'Legacy ERP export — synthetic generic layout', asOfDate: '2026-12-22', sourceLabel: 'Legacy ERP cutover — synthetic fixture' })
    expect(detail.migration.sourceFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(detail.migration.files).toHaveLength(5)
    expect(detail.migration.files.find((f) => f.dataset === 'products')!.columnMap).toMatchObject({ sourceId: 'Item ID', skuCode: 'Item Code' })
    expect(detail.migration.files.every((f) => f.presetId === 'legacy-erp-export')).toBe(true)

    // Before source-ID mapping: legacy aliases are unresolved, so actual totals are lower than the expected cutover totals.
    expect(detail.preview!.counts).toEqual({ total: 14, valid: 11, mapped: 0, error: 0, duplicate: 0, unmatched: 3 })
    expect(detail.preview!.datasets.opening_lots!.rows.find((r) => r.sourceId === 'LEG-LOT-5')!.outcome).toBe('unmatched')
    expect(detail.preview!.datasets.opening_balances!.rows.find((r) => r.sourceId === 'LEG-BAL-3')!.outcome).toBe('unmatched')
    expect(detail.preview!.datasets.opening_balances!.rows.find((r) => r.sourceId === 'LEG-BAL-4')!.outcome).toBe('unmatched')
    expect(detail.canApprove).toBe(false)
    expect(detail.reconciliation).toMatchObject({ asOfDate: '2026-12-22', expectedComplete: true, matchedCount: 2, discrepancyCount: 4, resolvedDiscrepancyCount: 0, unresolvedDiscrepancyCount: 4 })
    const rowsBefore = new Map(detail.reconciliation!.rows.map((row) => [row.key, row]))
    expect(rowsBefore.get('openingStockValuePaise')).toMatchObject({ expected: 241500, actual: 229500, difference: -12000, status: 'discrepancy', resolved: false })
    expect(rowsBefore.get('customerDuesPaise')).toMatchObject({ expected: 270000, actual: 240000, difference: -30000, status: 'discrepancy', resolved: false })
    expect(rowsBefore.get('supplierDuesPaise')).toMatchObject({ expected: 1330000, actual: 1250000, difference: -80000, status: 'discrepancy', resolved: false })
    expect(rowsBefore.get('openingStockBaseQty')).toMatchObject({ expected: 410, actual: 390, difference: -20, status: 'discrepancy', resolved: false })
    expect(rowsBefore.get('supplierAdvancesPaise')).toMatchObject({ expected: 0, actual: 0, difference: 0, status: 'matched', resolved: true })
    expect(rowsBefore.get('customerAdvancesPaise')).toMatchObject({ expected: 10000, actual: 10000, difference: 0, status: 'matched', resolved: true })
    expect(issueCodes(detail)).toEqual(expect.arrayContaining(['UNRESOLVED_IMPORT_ROWS', 'RECONCILIATION_DISCREPANCY_UNRESOLVED', 'PRE_MIGRATION_BACKUP_REQUIRED']))
    expect(issueCodes(detail)).not.toContain('RECONCILIATION_INCOMPLETE')
    // Dry run: no business rows created by staging/reconciliation.
    expect({ products: count(h, 'products'), suppliers: count(h, 'suppliers'), customers: count(h, 'customers'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries') }).toEqual({ products: before.products, suppliers: before.suppliers, customers: before.customers, lots: before.lots, movements: before.movements, ledger: before.ledger })

    // Approval is blocked before mapping/reconciliation/backup; nothing posts.
    const earlyApprove = await approveMigration(h, owner, migrationId, 'erp-happy-1')
    expect(earlyApprove.status).toBe(409)
    expect(earlyApprove.body.error.code).toBe('MIGRATION_NOT_READY')
    expect(earlyApprove.body.error.details.blockingIssues.map((i: { code: string }) => i.code)).toEqual(expect.arrayContaining(['UNRESOLVED_IMPORT_ROWS', 'RECONCILIATION_DISCREPANCY_UNRESOLVED', 'PRE_MIGRATION_BACKUP_REQUIRED']))
    expect(count(h, 'lots')).toBe(before.lots)
    expect(count(h, 'ledger_entries')).toBe(before.ledger)

    // ---- map legacy alias IDs to existing internal masters ----
    const mapped = await patchMapping(h, stock, migrationId, legacyMapping())
    expect(mapped.status, JSON.stringify(mapped.body)).toBe(200)
    detail = mapped.body as MigrationDetail
    expect(detail.preview!.counts).toEqual({ total: 14, valid: 14, mapped: 0, error: 0, duplicate: 0, unmatched: 0 })
    expect(detail.preview!.summary.canApprove).toBe(true)
    expect(detail.reconciliation).toMatchObject({ expectedComplete: true, matchedCount: 6, discrepancyCount: 0, resolvedDiscrepancyCount: 0, unresolvedDiscrepancyCount: 0 })
    expect(detail.reconciliation!.rows.every((row) => row.status === 'matched' && row.resolved)).toBe(true)
    expect(detail.reconciliation!.stockValuation).toEqual({ lotCount: 5, qtyBase: 410, totalCostPaise: 241500, valuationPaise: 241500 })
    // Opening totals side-by-side: expected === actual for every required control.
    expect(detail.reconciliation!.rows.filter((r) => r.required).map((r) => [r.key, r.expected, r.actual, r.difference])).toEqual([
      ['openingStockValuePaise', 241500, 241500, 0],
      ['customerDuesPaise', 270000, 270000, 0],
      ['supplierDuesPaise', 1330000, 1330000, 0],
    ])
    // Bill-level liabilities (5 opening ledger references, incl. mapped existing supplier/customer).
    const bills = detail.reconciliation!.billLevelLiabilities
    expect(bills).toHaveLength(5)
    expect(bills.find((b) => b.document === 'LEG-OPEN-SUP-002')).toMatchObject({ partyType: 'supplier', partyName: 'Demo Distributors', document: 'LEG-OPEN-SUP-002', docDate: '2026-12-22', amountPaise: 80000, direction: 'supplier_payable', reference: 'LEG-OPEN-SUP-002' })
    expect(bills.find((b) => b.document === 'LEG-OPEN-CUST-002')).toMatchObject({ partyType: 'customer', partyName: 'Demo Customer', docDate: '2026-12-21', amountPaise: 30000, direction: 'customer_receivable' })
    expect(bills.find((b) => b.document === 'LEG-ADV-CUST-001')).toMatchObject({ partyType: 'customer', amountPaise: -10000, direction: 'customer_advance' })
    // Still blocked only by the missing required pre-migration backup; no business rows yet.
    expect(issueCodes(detail)).toEqual(['PRE_MIGRATION_BACKUP_REQUIRED'])
    expect(detail.canApprove).toBe(false)
    expect(count(h, 'lots')).toBe(before.lots)

    // ---- required pre-migration backup ----
    expect((await preBackup(h, stock, migrationId)).status).toBe(403)
    expect((await preBackup(h, cashier, migrationId)).status).toBe(403)
    const backup = await preBackup(h, owner, migrationId, {})
    expect(backup.status, JSON.stringify(backup.body)).toBe(200)
    detail = backup.body as MigrationDetail
    const backupSnapshot = detail.migration.preMigrationBackup!
    expect(backupSnapshot).toMatchObject({ kind: 'manual', status: expect.stringMatching(/completed|verified/), createdBy: (owner.body as { user: { id: string } }).user.id })
    expect(backupSnapshot.filename).toMatch(/^backup-pharmacy-manual-.*\.phb$/)
    expect(backupSnapshot.archivePath && existsSync(backupSnapshot.archivePath)).toBe(true)
    expect(backupSnapshot.archivePath!.startsWith(dest)).toBe(true)
    expect(backupSnapshot.archiveSha256).toMatch(/^[0-9a-f]{64}$/)
    expect(detail.reconciliation!.preMigrationBackup!.runId).toBe(backupSnapshot.runId)
    expect(issueCodes(detail)).toEqual([])
    expect(detail.canApprove).toBe(true)
    expect(one(h, 'SELECT status FROM backups WHERE id = ?', backupSnapshot.runId)).toEqual({ status: 'verified' })

    // ---- approval: owner only, required idempotency key ----
    for (const session of [stock, cashier, await login(h.app, ...DEMO.pharmacist), await login(h.app, ...DEMO.accountant)]) {
      expect((await approveMigration(h, session, migrationId, 'erp-happy-1')).status).toBe(403)
    }
    expect((await approveMigration(h, owner, migrationId)).status).toBe(400)
    expect(count(h, 'lots')).toBe(before.lots)

    const approved = await approveMigration(h, owner, migrationId, 'erp-happy-1')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    detail = approved.body as MigrationDetail
    expect(detail.migration.status).toBe('approved')
    expect(detail.canApprove).toBe(false)
    expect(issueCodes(detail)).toEqual([])
    expect(detail.report!.status).toBe('approved')
    expect(detail.report!).toMatchObject({ migrationId, asOfDate: '2026-12-22', sourceFingerprint: detail.migration.sourceFingerprint, sourceLabel: 'Legacy ERP cutover — synthetic fixture', appliedPreview: false })
    expect(detail.report!.cutover).toMatchObject({ approvedBy: (owner.body as { user: { id: string } }).user.id, approvedByDisplayName: 'Demo Owner' })
    expect(detail.report!.cutover.approvedAt).toBe(detail.migration.approvedAt)
    expect(detail.report!.cutover.migrationAuditEventId).toMatch(/^[0-9a-f-]{36}$/)
    expect(detail.report!.cutover.importApprovalAuditEventId).toMatch(/^[0-9a-f-]{36}$/)
    expect(detail.report!.cutover.preMigrationBackup!.runId).toBe(backupSnapshot.runId)
    expect(detail.report!.cutover.noUndoPolicy).toMatch(/immutable|cannot be undone/i)
    expect(detail.report!.reconciliation.rows.every((r) => r.status === 'matched' && r.resolved)).toBe(true)
    expect(detail.report!.reconciliation.billLevelLiabilities).toHaveLength(5)
    expect(detail.report!.files).toHaveLength(5)
    expect(detail.report!.appliedPreview).toBe(false)

    // ---- posted state: exact once, consistent stock + ledger + audit ----
    expect(count(h, 'products')).toBe(before.products + 2)
    expect(count(h, 'suppliers')).toBe(before.suppliers + 1)
    expect(count(h, 'customers')).toBe(before.customers + 1)
    expect(count(h, 'lots')).toBe(before.lots + 5)
    expect(count(h, 'stock_movements')).toBe(before.movements + 5)
    expect(count(h, 'ledger_entries')).toBe(before.ledger + 5)
    expect(count(h, 'payments')).toBe(0)
    expect(count(h, 'cash_movements')).toBe(0)
    const newA = one<{ id: string }>(h, "SELECT id FROM products WHERE sku_code = 'LEGACY-A-10'")
    const newB = one<{ id: string }>(h, "SELECT id FROM products WHERE sku_code = 'LEGACY-B-20'")
    const existingPara = one<{ id: string }>(h, "SELECT id FROM products WHERE sku_code = 'DEMO-PARA-500'")
    const newSupplier = one<{ id: string }>(h, "SELECT id FROM suppliers WHERE code = 'ERP-V-001'")
    const newCustomer = one<{ id: string }>(h, "SELECT id FROM customers WHERE phone = '9000000801'")
    const existingSupplier = one<{ id: string }>(h, "SELECT id FROM suppliers WHERE code = 'SUP-01'")
    const existingCustomer = one<{ id: string }>(h, "SELECT id FROM customers WHERE phone = '9000000101'")
    // New products, lots and opening movements.
    const lots = all<Record<string, unknown>>(h, "SELECT * FROM lots WHERE batch_no LIKE 'LEG-%' ORDER BY batch_no")
    expect(lots).toHaveLength(5)
    expect(lots.every((lot) => lot.is_opening === 1 && Number(lot.received_base_qty) > 0)).toBe(true)
    const lotByBatch = new Map(lots.map((lot) => [String(lot.batch_no), lot]))
    expect(lotByBatch.get('LEG-A-1')).toMatchObject({ product_id: newA.id, supplier_id: newSupplier.id, expiry_date: '2027-06-30', expiry_precision: 'day', mrp_paise: 8000, received_base_qty: 120, landed_cost_micros: 500_000_000, rack: 'L-01' })
    expect(lotByBatch.get('LEG-A-2')).toMatchObject({ product_id: newA.id, expiry_date: '2027-10-31', expiry_precision: 'month', received_base_qty: 50, landed_cost_micros: 550_000_000 })
    expect(lotByBatch.get('LEG-B-2')).toMatchObject({ product_id: newB.id, expiry_date: '2027-09-30', received_base_qty: 100, landed_cost_micros: 1_000_000_000 })
    expect(lotByBatch.get('LEG-PARA-1')).toMatchObject({ product_id: existingPara.id, supplier_id: existingSupplier.id, expiry_date: '2027-11-30', received_base_qty: 20, landed_cost_micros: 600_000_000, rack: 'L-03' })
    const movements = all<Record<string, unknown>>(h, "SELECT * FROM stock_movements WHERE type = 'opening' AND source_type = 'import_opening' AND source_id = ?", detail.migration.importBatchId)
    expect(movements).toHaveLength(5)
    expect(movements.reduce((sum, m) => sum + Number(m.qty_delta), 0)).toBe(410)
    // Ledger dues: 5 dated opening references attached to mapped new/existing parties.
    const entries = all<Record<string, unknown>>(h, "SELECT * FROM ledger_entries WHERE doc_type = 'opening' AND doc_id = ? ORDER BY doc_no", detail.migration.importBatchId)
    expect(entries).toHaveLength(5)
    expect(entries.find((e) => e.doc_no === 'LEG-OPEN-SUP-002')).toMatchObject({ party_type: 'supplier', party_id: existingSupplier.id, doc_date: '2026-12-22', amount_paise: 80000, entry_type: 'opening' })
    expect(entries.find((e) => e.doc_no === 'LEG-OPEN-CUST-002')).toMatchObject({ party_type: 'customer', party_id: existingCustomer.id, doc_date: '2026-12-21', amount_paise: 30000 })
    expect(entries.find((e) => e.doc_no === 'LEG-ADV-CUST-001')).toMatchObject({ party_type: 'customer', party_id: newCustomer.id, amount_paise: -10000 })
    expect((await request(h.app).get(`/api/ledger/supplier/${newSupplier.id}`).set(authHeaders(owner))).body.totalBalancePaise).toBe(1250000)
    expect((await request(h.app).get(`/api/ledger/supplier/${existingSupplier.id}`).set(authHeaders(owner))).body.totalBalancePaise).toBe(80000)
    expect((await request(h.app).get(`/api/ledger/customer/${newCustomer.id}`).set(authHeaders(owner))).body.totalBalancePaise).toBe(230000)
    expect((await request(h.app).get(`/api/ledger/customer/${existingCustomer.id}`).set(authHeaders(owner))).body.totalBalancePaise).toBe(30000)
    // Inventory summary reconciles: +410 base units and +241500 paise opening valuation.
    const summaryAfter = (await request(h.app).get('/api/inventory/summary').set(authHeaders(owner))).body
    expect(summaryAfter.totals.saleableQtyBase).toBe(summaryBefore.totals.saleableQtyBase + 410)
    expect(summaryAfter.totals.saleableValuePaise).toBe(summaryBefore.totals.saleableValuePaise + 241500)
    const availabilityExisting = await request(h.app).get(`/api/products/${existingPara.id}/availability`).set(authHeaders(owner))
    expect(availabilityExisting.body.totalEligibleBase).toBe(240)

    // Audit + provenance: staging, mapping, backup, approval, ON-02 approval and master/lot events all exist once.
    expect(countWhere(h, 'audit_events', "action = 'migration.created' AND entity_id = ?", migrationId)).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'migration.mapping_updated' AND entity_id = ?", migrationId)).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'migration.pre_migration_backup_created' AND entity_id = ?", migrationId)).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'migration.approved' AND entity_id = ?", migrationId)).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'catalog.product.created'")).toBe(2)
    expect(one<{ after_json: string; id: string }>(h, "SELECT id, after_json FROM audit_events WHERE action = 'migration.approved' AND entity_id = ?", migrationId).id).toBe(detail.report!.cutover.migrationAuditEventId)
    const approvedAudit = JSON.parse(one<{ after_json: string }>(h, "SELECT after_json FROM audit_events WHERE action = 'migration.approved' AND entity_id = ?", migrationId).after_json)
    expect(approvedAudit).toMatchObject({ status: 'approved', sourceFingerprint: detail.migration.sourceFingerprint, counts: { total: 14, valid: 14, mapped: 0 } })
    expect(approvedAudit.reconciliation.find((r: { key: string }) => r.key === 'openingStockValuePaise')).toMatchObject({ expected: 241500, actual: 241500, difference: 0, status: 'matched' })
    expect(approvedAudit.preMigrationBackup.runId).toBe(backupSnapshot.runId)
    expect(approvedAudit.billLevelLiabilities).toHaveLength(5)

    // ---- report download: JSON stored, CSV local evidence ----
    const reportJson = await request(h.app).get(`/api/migrations/${migrationId}/report`).set(authHeaders(owner))
    expect(reportJson.status).toBe(200)
    expect(reportJson.body.report).toEqual(detail.report)
    const reportCsv = await request(h.app).get(`/api/migrations/${migrationId}/report?format=csv`).set(authHeaders(owner))
    expect(reportCsv.status).toBe(200)
    expect(reportCsv.headers['content-type']).toContain('text/csv')
    expect(reportCsv.headers['content-disposition']).toContain('migration-cutover-report')
    const csvText = reportCsv.text
    expect(csvText).toContain('Status,APPROVED')
    expect(csvText).toContain('Opening stock valuation')
    expect(csvText).toContain('2415.00')
    expect(csvText).toContain('2700.00')
    expect(csvText).toContain('13300.00')
    expect(csvText).toContain('LEG-OPEN-SUP-002')
    expect(csvText).toContain('Source fingerprint')
    expect(csvText).toContain('No-undo policy')
    expect(csvText).toContain('Bill-level liabilities')
    expect(csvText).not.toBe('')
    expect(csvText.split('\r\n').length).toBeGreaterThan(40)

    // ---- replay, immutable cutover and no-undo policy ----
    const snapshot = { products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events') }
    const replay = await approveMigration(h, owner, migrationId, 'erp-happy-1')
    expect(replay.status, JSON.stringify(replay.body)).toBe(200)
    expect(replay.body.report!.cutover.migrationAuditEventId).toBe(detail.report!.cutover.migrationAuditEventId)
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events') }).toEqual(snapshot)
    expect((await approveMigration(h, owner, migrationId, 'erp-happy-different-key')).status).toBe(409)
    expect((await patchReconciliation(h, owner, migrationId, { expected: { openingStockValuePaise: 1 } })).status).toBe(409)
    expect((await patchMapping(h, owner, migrationId, legacyMapping())).status).toBe(409)
    expect((await preBackup(h, owner, migrationId)).status).toBe(409)
    const cancelApproved = await request(h.app).post(`/api/migrations/${migrationId}/cancel`).set(authHeaders(owner)).send({ reason: 'should not be allowed' })
    expect(cancelApproved.status).toBe(409)
    expect(cancelApproved.body.error.code).toBe('MIGRATION_ALREADY_APPROVED')

    // ---- duplicate source document rejected on re-upload ----
    const duplicate = await createMigration(h, stock, { presetId: 'legacy-erp-export', files: legacyErpFiles(), asOfDate: '2026-12-22', expected })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('DUPLICATE_SOURCE_DOCUMENT')
    expect(duplicate.body.error.details.approvedMigrationId).toBe(migrationId)
    expect(duplicate.body.error.details.sourceFingerprint).toBe(detail.migration.sourceFingerprint)
    expect(count(h, 'migration_runs')).toBe(1)
    expect(count(h, 'lots')).toBe(snapshot.lots)
  })
})

/** Small self-contained canonical migration (no preset, no source-ID mapping needed). */
function smallMigration(tag: string) {
  const sku = `MIG-${tag}-SKU`
  const files = [
    canonicalFile('products', [{ sourceId: `${tag}-P`, skuCode: sku, name: `Migration ${tag} Product`, packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc', classificationVerified: 'Yes', classificationSource: 'synthetic migration test', defaultRack: `M-${tag}` }]),
    canonicalFile('suppliers', [{ sourceId: `${tag}-SUP`, name: `Migration ${tag} Supplier`, gstin: '27AAACX1234E1Z5', stateCode: '27', paymentTermsDays: '30' }]),
    canonicalFile('opening_lots', [{ lotSourceId: `${tag}-LOT`, productSourceId: `${tag}-P`, batchNo: `${tag}-B1`, expiry: '30/06/2027', qtyUnits: '2', unitCode: 'pack', mrpPaise: '80.00', totalCostPaise: '100.00', rack: `M-${tag}`, supplierSourceId: `${tag}-SUP` }]),
    canonicalFile('opening_balances', [{ sourceId: `${tag}-BAL`, partyType: 'supplier', partySourceId: `${tag}-SUP`, balancePaise: '50.00', asOfDate: '2026-12-22', reference: `${tag}-REF-1`, notes: 'Synthetic opening payable' }]),
  ]
  return { sku, files, expected: { openingStockValuePaise: 10000, customerDuesPaise: 0, supplierDuesPaise: 5000, openingStockBaseQty: 20 } }
}

describe('ON-03 incomplete/inconsistent balances, explicit discrepancy resolution and cutover as-of date', () => {
  it('blocks missing expected totals and unresolved discrepancies, accepts explicit resolutions, enforces the cutover as-of date and reports resolutions in the approved cutover report', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)

    // Stage with NO expected totals, then map aliases so only reconciliation blocks.
    const created = await createMigration(h, stock, { presetId: 'legacy-erp-export', files: legacyErpFiles(), asOfDate: '2026-12-22', sourceLabel: 'Legacy reconciliation fixture' })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    let detail = created.body as MigrationDetail
    const id = detail.migration.id
    expect(detail.reconciliation).toMatchObject({ expectedComplete: false, matchedCount: 0, discrepancyCount: 0, unresolvedDiscrepancyCount: 3 })
    const incomplete = detail.reconciliation!.rows.filter((r) => r.status === 'incomplete')
    expect(incomplete.map((r) => r.key)).toEqual(['openingStockValuePaise', 'customerDuesPaise', 'supplierDuesPaise'])
    expect(incomplete.every((r) => r.expected === null && r.difference === null && r.resolved === false)).toBe(true)
    expect(detail.reconciliation!.rows.find((r) => r.key === 'openingStockBaseQty')).toMatchObject({ status: 'not_checked', expected: null, actual: 390, resolved: true })
    expect(issueCodes(detail)).toEqual(expect.arrayContaining(['RECONCILIATION_INCOMPLETE', 'UNRESOLVED_IMPORT_ROWS', 'PRE_MIGRATION_BACKUP_REQUIRED']))
    expect(detail.canApprove).toBe(false)
    expect((await approveMigration(h, owner, id, 'erp-recon-1')).body.error.code).toBe('MIGRATION_NOT_READY')

    const mapped = await patchMapping(h, stock, id, legacyMapping())
    expect(mapped.status, JSON.stringify(mapped.body)).toBe(200)
    detail = mapped.body as MigrationDetail
    expect(detail.preview!.summary.blockingRows).toBe(0)
    expect(issueCodes(detail)).toEqual(expect.arrayContaining(['RECONCILIATION_INCOMPLETE', 'PRE_MIGRATION_BACKUP_REQUIRED']))
    expect(issueCodes(detail)).not.toContain('UNRESOLVED_IMPORT_ROWS')

    // Partial expected totals remain incomplete: supplier dues missing.
    const partial = await patchReconciliation(h, stock, id, { expected: { openingStockValuePaise: 241500, customerDuesPaise: 270000 } })
    expect(partial.status, JSON.stringify(partial.body)).toBe(200)
    detail = partial.body as MigrationDetail
    const incompleteIssue = detail.blockingIssues.find((i) => i.code === 'RECONCILIATION_INCOMPLETE')!
    expect(incompleteIssue.details).toMatchObject({ missingKeys: ['supplierDuesPaise'], missingLabels: ['Supplier dues (payable)'] })
    expect(detail.reconciliation!.rows.find((r) => r.key === 'supplierDuesPaise')).toMatchObject({ status: 'incomplete', expected: null, actual: 1330000 })
    const partialApprove = await approveMigration(h, owner, id, 'erp-recon-1')
    expect(partialApprove.status).toBe(409)
    expect(partialApprove.body.error.details.blockingIssues.map((i: { code: string }) => i.code)).toContain('RECONCILIATION_INCOMPLETE')

    // Deliberately inconsistent expected totals (legacy report vs actual) + optional base quantity mismatch.
    const mismatched = await patchReconciliation(h, stock, id, {
      expected: { openingStockValuePaise: 240000, customerDuesPaise: 260000, supplierDuesPaise: 1300000, openingStockBaseQty: 400 },
    })
    expect(mismatched.status, JSON.stringify(mismatched.body)).toBe(200)
    detail = mismatched.body as MigrationDetail
    expect(detail.reconciliation).toMatchObject({ expectedComplete: true, matchedCount: 0, discrepancyCount: 4, resolvedDiscrepancyCount: 0, unresolvedDiscrepancyCount: 4 })
    expect(detail.reconciliation!.rows.find((r) => r.key === 'openingStockValuePaise')).toMatchObject({ expected: 240000, actual: 241500, difference: 1500, status: 'discrepancy', resolved: false })
    expect(detail.reconciliation!.rows.find((r) => r.key === 'customerDuesPaise')).toMatchObject({ expected: 260000, actual: 270000, difference: 10000, status: 'discrepancy', resolved: false })
    expect(detail.reconciliation!.rows.find((r) => r.key === 'supplierDuesPaise')).toMatchObject({ expected: 1300000, actual: 1330000, difference: 30000, status: 'discrepancy', resolved: false })
    expect(detail.reconciliation!.rows.find((r) => r.key === 'openingStockBaseQty')).toMatchObject({ expected: 400, actual: 410, difference: 10, status: 'discrepancy', resolved: false })
    const unresolvedCodes = detail.blockingIssues.filter((i) => i.code === 'RECONCILIATION_DISCREPANCY_UNRESOLVED')
    expect(unresolvedCodes).toHaveLength(4)
    expect(unresolvedCodes.map((i) => (i.details as { key: string }).key).sort()).toEqual(['customerDuesPaise', 'openingStockBaseQty', 'openingStockValuePaise', 'supplierDuesPaise'])
    const inconsistentApprove = await approveMigration(h, owner, id, 'erp-recon-1')
    expect(inconsistentApprove.status).toBe(409)
    expect(inconsistentApprove.body.error.code).toBe('MIGRATION_NOT_READY')
    expect(inconsistentApprove.body.error.details.blockingIssues.filter((i: { code: string }) => i.code === 'RECONCILIATION_DISCREPANCY_UNRESOLVED')).toHaveLength(4)

    // Cutover as-of date cannot precede an opening balance bill date; moving it back to cutover clears the block.
    const earlyAsOf = await patchReconciliation(h, stock, id, { asOfDate: '2026-12-20' })
    expect(earlyAsOf.status, JSON.stringify(earlyAsOf.body)).toBe(200)
    detail = earlyAsOf.body as MigrationDetail
    expect(detail.migration.asOfDate).toBe('2026-12-20')
    const asOfIssue = detail.blockingIssues.find((i) => i.code === 'BALANCE_AS_OF_AFTER_CUTOVER')!
    expect(asOfIssue.message).toContain('5 opening balance bill(s) are dated after')
    expect((asOfIssue.details as { bills: unknown[] }).bills).toHaveLength(5)
    expect(detail.reconciliation!.asOfDate).toBe('2026-12-20')
    expect((await approveMigration(h, owner, id, 'erp-recon-1')).body.error.details.blockingIssues.map((i: { code: string }) => i.code)).toContain('BALANCE_AS_OF_AFTER_CUTOVER')
    expect((await patchReconciliation(h, stock, id, { asOfDate: '2026-12-23' })).status).toBe(400) // after business date
    expect((await patchReconciliation(h, stock, id, { asOfDate: 'not-a-date' })).status).toBe(400)
    const restoredAsOf = await patchReconciliation(h, stock, id, { asOfDate: '2026-12-22' })
    expect(restoredAsOf.body.migration.asOfDate).toBe('2026-12-22')
    expect(issueCodes(restoredAsOf.body as MigrationDetail)).not.toContain('BALANCE_AS_OF_AFTER_CUTOVER')

    // Partial resolutions: unresolved discrepancies still block approval.
    const partialRes = await patchReconciliation(h, stock, id, {
      resolutions: {
        openingStockValuePaise: 'Legacy report used pre-rounding cost; invoice-level rounding explains ₹15.00. Verified against stock ledger printout.',
        customerDuesPaise: 'Legacy report includes ₹100 customer advance netted; reclassified to customer advances. Verified with party statement.',
      },
    })
    expect(partialRes.status, JSON.stringify(partialRes.body)).toBe(200)
    detail = partialRes.body as MigrationDetail
    expect(detail.reconciliation).toMatchObject({ discrepancyCount: 4, resolvedDiscrepancyCount: 2, unresolvedDiscrepancyCount: 2 })
    expect(detail.reconciliation!.rows.find((r) => r.key === 'openingStockValuePaise')).toMatchObject({ resolved: true })
    expect(detail.reconciliation!.rows.find((r) => r.key === 'supplierDuesPaise')).toMatchObject({ resolved: false })
    expect(detail.blockingIssues.filter((i) => i.code === 'RECONCILIATION_DISCREPANCY_UNRESOLVED').map((i) => (i.details as { key: string }).key).sort()).toEqual(['openingStockBaseQty', 'supplierDuesPaise'])
    expect((await approveMigration(h, owner, id, 'erp-recon-1')).body.error.code).toBe('MIGRATION_NOT_READY')

    // Complete explicit resolutions for the remaining discrepancies.
    const resolved = await patchReconciliation(h, stock, id, {
      resolutions: {
        supplierDuesPaise: 'Legacy vendor ledger omitted one bill (LEG-OPEN-SUP-002 ₹800); confirmed with supplier statement and included.',
        openingStockBaseQty: 'Legacy quantity control used strips only; boxes converted to base units (1 box × 100 = 100). Confirmed by physical count.',
      },
    })
    expect(resolved.status, JSON.stringify(resolved.body)).toBe(200)
    detail = resolved.body as MigrationDetail
    expect(detail.reconciliation).toMatchObject({ expectedComplete: true, discrepancyCount: 4, resolvedDiscrepancyCount: 4, unresolvedDiscrepancyCount: 0 })
    expect(detail.reconciliation!.rows.every((r) => r.resolved)).toBe(true)
    expect(issueCodes(detail)).toEqual(['PRE_MIGRATION_BACKUP_REQUIRED'])
    expect(detail.canApprove).toBe(false)
    expect((await approveMigration(h, owner, id, 'erp-recon-1')).body.error.code).toBe('MIGRATION_NOT_READY')

    // Invalid resolution field / overlong text are rejected.
    expect((await patchReconciliation(h, stock, id, { resolutions: { notAMetric: 'x' } })).status).toBe(400)
    expect((await patchReconciliation(h, stock, id, { resolutions: { customerDuesPaise: 'x'.repeat(501) } })).status).toBe(400)
    expect((await patchReconciliation(h, stock, id, { expected: { supplierDuesPaise: -1 } })).status).toBe(400)
    expect((await patchReconciliation(h, stock, id, { expected: { supplierDuesPaise: 1.5 } })).status).toBe(400)

    // Backup, then approve; the approved report keeps the explicit resolutions + discrepancy evidence.
    const backup = await preBackup(h, owner, id)
    expect(backup.status, JSON.stringify(backup.body)).toBe(200)
    detail = backup.body as MigrationDetail
    expect(detail.canApprove).toBe(true)
    const approved = await approveMigration(h, owner, id, 'erp-recon-1')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    detail = approved.body as MigrationDetail
    expect(detail.migration.status).toBe('approved')
    expect(detail.report!.status).toBe('approved')
    expect(detail.report!.reconciliation.discrepancyCount).toBe(4)
    expect(detail.report!.reconciliation.resolvedDiscrepancyCount).toBe(4)
    expect(detail.report!.reconciliation.unresolvedDiscrepancyCount).toBe(0)
    const reportRows = new Map(detail.report!.reconciliation.rows.map((r) => [r.key, r]))
    expect(reportRows.get('supplierDuesPaise')).toMatchObject({ status: 'discrepancy', expected: 1300000, actual: 1330000, difference: 30000, resolved: true })
    expect(reportRows.get('supplierDuesPaise')!.resolution).toContain('omitted one bill')
    expect(reportRows.get('openingStockBaseQty')!.resolution).toContain('boxes converted')
    expect(detail.report!.statement).toContain('4/4 provided controls resolved')
    const csv = await request(h.app).get(`/api/migrations/${id}/report?format=csv`).set(authHeaders(owner))
    expect(csv.status).toBe(200)
    expect(csv.text).toContain('Discrepancies,4')
    expect(csv.text).toContain('Resolved discrepancies,4')
    expect(csv.text).toContain('Unresolved discrepancies,0')
    expect(csv.text).toContain('omitted one bill')
    expect(csv.text).toContain('boxes converted')
    const audit = JSON.parse(one<{ after_json: string }>(h, "SELECT after_json FROM audit_events WHERE action = 'migration.approved' AND entity_id = ?", id).after_json)
    expect(audit.reconciliation.find((r: { key: string }) => r.key === 'supplierDuesPaise')).toMatchObject({ status: 'discrepancy', resolved: true })
    expect(audit.resolutions.supplierDuesPaise).toContain('omitted one bill')
  })

  it('rejects duplicate opening-balance references and a duplicate source document (staged or post-cutover)', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)

    // Duplicate opening reference for the same party within one balances file → row duplicate; blocked; no ledger row.
    const dupBalances = canonicalFile('opening_balances', [
      { sourceId: 'DUP-BAL-1', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '100.00', asOfDate: '2026-12-22', reference: 'DUP-REF-1', notes: 'First duplicate-reference row' },
      { sourceId: 'DUP-BAL-2', partyType: 'supplier', partySourceId: 'SUP-01', balancePaise: '200.00', asOfDate: '2026-12-22', reference: 'DUP-REF-1', notes: 'Second duplicate-reference row' },
    ])
    const dupRefMigration = await createMigration(h, stock, { files: [dupBalances], asOfDate: '2026-12-22', expected: { openingStockValuePaise: 0, customerDuesPaise: 0, supplierDuesPaise: 10000 } })
    expect(dupRefMigration.status, JSON.stringify(dupRefMigration.body)).toBe(200)
    const dupRefDetail = dupRefMigration.body as MigrationDetail
    expect(dupRefDetail.preview!.datasets.opening_balances!.counts).toEqual({ total: 2, valid: 1, mapped: 0, error: 0, duplicate: 1, unmatched: 0 })
    expect(dupRefDetail.preview!.datasets.opening_balances!.rows[1]).toMatchObject({ outcome: 'duplicate', issues: [{ code: 'DUPLICATE_OPENING_REFERENCE' }] })
    expect(dupRefDetail.reconciliation!.rows.find((r) => r.key === 'supplierDuesPaise')).toMatchObject({ expected: 10000, actual: 10000, difference: 0, status: 'matched' })
    expect(issueCodes(dupRefDetail)).toEqual(expect.arrayContaining(['UNRESOLVED_IMPORT_ROWS', 'PRE_MIGRATION_BACKUP_REQUIRED']))
    expect(dupRefDetail.canApprove).toBe(false)
    const dupApprove = await approveMigration(h, owner, dupRefDetail.migration.id, 'dup-ref-key')
    expect(dupApprove.status).toBe(409)
    expect(dupApprove.body.error.code).toBe('MIGRATION_NOT_READY')
    expect(count(h, 'ledger_entries')).toBe(0)

    // Two staged migrations with the SAME source files: the second is flagged as a staged duplicate; once the first is cut over, the second cannot be approved.
    const small = smallMigration('DUP')
    const first = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const firstId = (first.body as MigrationDetail).migration.id
    const second = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    const secondDetail = second.body as MigrationDetail
    const secondId = secondDetail.migration.id
    expect(secondDetail.migration.sourceFingerprint).toBe((first.body as MigrationDetail).migration.sourceFingerprint)
    expect(secondDetail.reconciliation!.duplicateSourceDocument).toMatchObject({ approvedMigrationId: null, otherStagedMigrationId: firstId })
    expect(issueCodes(secondDetail)).toEqual(['PRE_MIGRATION_BACKUP_REQUIRED'])

    // Cut over the first (backup + approval); the second's preview now reports DUPLICATE_SOURCE_DOCUMENT and approval is refused.
    expect((await preBackup(h, owner, firstId)).status).toBe(200)
    const firstApproved = await approveMigration(h, owner, firstId, 'dup-source-first')
    expect(firstApproved.status, JSON.stringify(firstApproved.body)).toBe(200)
    const secondPreview = await getMigration(h, owner, secondId)
    expect(secondPreview.status).toBe(200)
    const afterFirst = secondPreview.body as MigrationDetail
    expect(afterFirst.reconciliation!.duplicateSourceDocument).toMatchObject({ approvedMigrationId: firstId, otherStagedMigrationId: null })
    expect(issueCodes(afterFirst)).toContain('DUPLICATE_SOURCE_DOCUMENT')
    expect(afterFirst.canApprove).toBe(false)
    expect((await approveMigration(h, owner, secondId, 'dup-source-second')).body.error.code).toBe('MIGRATION_NOT_READY')
    // Re-uploading the same files as a new migration is rejected outright with the previous migration id.
    const reupload = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(reupload.status).toBe(409)
    expect(reupload.body.error.code).toBe('DUPLICATE_SOURCE_DOCUMENT')
    expect(reupload.body.error.details).toMatchObject({ approvedMigrationId: firstId, sourceFingerprint: (first.body as MigrationDetail).migration.sourceFingerprint })
    // Exactly one source document posted: 1 product, 1 supplier, 1 lot, 1 movement, 1 ledger entry.
    expect(count(h, 'products')).toBe(11)
    expect(count(h, 'suppliers')).toBe(4)
    expect(count(h, 'lots')).toBe(12)
    expect(count(h, 'stock_movements')).toBe(12)
    expect(count(h, 'ledger_entries')).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'migration.approved'")).toBe(1)
  })
})


describe('ON-03 failed cutover, pre-migration backup restore and retry without duplication', () => {
  it('rolls back an interrupted cutover, restores the pre-migration backup before retrying, then posts exactly once', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)
    const before = { products: count(h, 'products'), suppliers: count(h, 'suppliers'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events') }
    const small = smallMigration('RB')
    const created = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected, sourceLabel: 'Failed cutover / restore fixture' })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const id = (created.body as MigrationDetail).migration.id
    const backup = await preBackup(h, owner, id)
    expect(backup.status, JSON.stringify(backup.body)).toBe(200)
    const snapshot = (backup.body as MigrationDetail).migration.preMigrationBackup!
    const archivePath = snapshot.archivePath!
    expect(existsSync(archivePath)).toBe(true)

    // Interrupt the cutover at the very end (after ON-02 rows/lot/ledger writes, before the migration approval audit).
    h.db.exec("CREATE TRIGGER test_interrupt_migration_approval BEFORE INSERT ON audit_events WHEN NEW.action = 'migration.approved' BEGIN SELECT RAISE(ABORT, 'simulated interruption during migration cutover'); END;")
    const failed = await approveMigration(h, owner, id, 'mig-restore-key')
    expect(failed.status).toBe(500)
    expect(failed.body.error.code).toBe('INTERNAL_ERROR')
    // Atomic rollback: no product/supplier/lot/movement/ledger/applied/idempotency row or import approval audit survives.
    expect({ products: count(h, 'products'), suppliers: count(h, 'suppliers'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries') }).toEqual({ products: before.products, suppliers: before.suppliers, lots: before.lots, movements: before.movements, ledger: before.ledger })
    expect(count(h, 'import_applied_items')).toBe(0)
    expect(count(h, 'idempotency_keys')).toBe(0)
    expect(countWhere(h, 'audit_events', "action = 'migration.approved'")).toBe(0)
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(0)
    expect(one(h, 'SELECT status FROM migration_runs WHERE id = ?', id)).toEqual({ status: 'staged' })
    expect(one(h, 'SELECT status FROM import_batches WHERE id = (SELECT import_batch_id FROM migration_runs WHERE id = ?)', id)).toEqual({ status: 'staged' })
    // The pre-migration backup and its recorded reference are intact; the migration is still ready apart from the retry.
    expect(count(h, 'backups')).toBe(1)
    expect(existsSync(archivePath)).toBe(true)
    expect((await getMigration(h, owner, id)).body.canApprove).toBe(true)
    h.db.exec('DROP TRIGGER test_interrupt_migration_approval')

    // Simulate operator-level dirty data created after the backup (a wrong manual product) before noticing the failed cutover.
    const dirty = await request(h.app).post('/api/products').set(authHeaders(owner)).send({
      skuCode: 'POST-BACKUP-DIRTY', name: 'Post-backup dirty product', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', barcode: null,
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic post-backup dirty row' },
    })
    expect(dirty.status, JSON.stringify(dirty.body)).toBe(200)
    expect(count(h, 'products')).toBe(before.products + 1)
    expect(countWhere(h, 'products', "sku_code = 'POST-BACKUP-DIRTY'")).toBe(1)

    // Restore the pre-migration backup through the normal local restore workflow, then reopen the restored DB/app.
    const preflight = await request(h.app).post('/api/restore/preflight').set(authHeaders(owner)).send({ archivePath, passphrase: BACKUP_PASS })
    expect(preflight.status, JSON.stringify(preflight.body)).toBe(200)
    const activated = await request(h.app).post('/api/restore/activate').set(authHeaders(owner)).send({ archivePath, passphrase: BACKUP_PASS, preflightToken: preflight.body.token, confirmation: 'RESTORE' })
    expect(activated.status, JSON.stringify(activated.body)).toBe(200)
    expect(activated.body.status).toBe('restart_required')
    h.close({ keepData: true })
    const applied = applyPendingRestore(h.dir)
    expect(applied).toMatchObject({ applied: true, status: 'applied', reconciled: true })
    const restoredDb = openDatabase(join(h.dir, 'pharmacy.db'))
    cleanups.push(() => {
      try {
        restoredDb.close()
      } catch {}
    })
    runMigrations(restoredDb)
    const rh = { db: restoredDb } as unknown as TestHarness
    const app2 = createApp({ db: restoredDb, dataDir: h.dir, now: () => h.now() })
    const owner2 = await login(app2, 'owner', 'Owner#2026')

    // The restored state is exactly the pre-cutover snapshot: dirty product gone, migration still staged with its backup, nothing posted.
    expect(countWhere(rh, 'products', "sku_code = 'POST-BACKUP-DIRTY'")).toBe(0)
    expect({ products: count(rh, 'products'), suppliers: count(rh, 'suppliers'), lots: count(rh, 'lots'), movements: count(rh, 'stock_movements'), ledger: count(rh, 'ledger_entries') }).toEqual({ products: before.products, suppliers: before.suppliers, lots: before.lots, movements: before.movements, ledger: before.ledger })
    expect(one(rh, 'SELECT status FROM migration_runs WHERE id = ?', id)).toEqual({ status: 'staged' })
    expect(one(rh, 'SELECT status FROM import_batches WHERE id = (SELECT import_batch_id FROM migration_runs WHERE id = ?)', id)).toEqual({ status: 'staged' })
    // The restored snapshot predates the backup's own metadata record (the backup archive cannot contain the row created after it),
    // so the staged migration is back exactly as it was before cutover and needs a fresh pre-migration backup for the retry.
    expect(one<{ pre_backup_json: string | null }>(rh, 'SELECT pre_backup_json FROM migration_runs WHERE id = ?', id).pre_backup_json).toBeNull()
    expect(countWhere(rh, 'backups', 'id = ?', snapshot.runId)).toBe(0)
    expect(count(rh, 'import_applied_items')).toBe(0)
    expect(count(rh, 'idempotency_keys')).toBe(0)
    expect(countWhere(rh, 'audit_events', "action = 'migration.approved'")).toBe(0)
    const restoredPreview = await request(app2).get(`/api/migrations/${id}`).set(authHeaders(owner2))
    expect(restoredPreview.status).toBe(200)
    expect(restoredPreview.body.canApprove).toBe(false)
    expect(restoredPreview.body.migration.preMigrationBackup).toBeNull()
    expect(restoredPreview.body.blockingIssues.map((i: { code: string }) => i.code)).toEqual(['PRE_MIGRATION_BACKUP_REQUIRED'])
    // The pre-migration archive itself survived the restore and remains on disk.
    expect(existsSync(archivePath)).toBe(true)
    // Taking a fresh verified backup of the restored pre-cutover state re-arms the cutover gate.
    const freshBackup = await request(app2).post(`/api/migrations/${id}/backup`).set(authHeaders(owner2)).send({})
    expect(freshBackup.status, JSON.stringify(freshBackup.body)).toBe(200)
    const freshSnapshot = freshBackup.body.migration.preMigrationBackup as { runId: string; archivePath: string }
    expect(freshSnapshot.runId).not.toBe(snapshot.runId)
    expect(freshSnapshot.archivePath && existsSync(freshSnapshot.archivePath)).toBe(true)
    expect(freshBackup.body.canApprove).toBe(true)

    // Retry the cutover with the SAME idempotency key; it now posts exactly once.
    const retry = await request(app2).post(`/api/migrations/${id}/approve`).set(authHeaders(owner2)).send({ idempotencyKey: 'mig-restore-key' })
    expect(retry.status, JSON.stringify(retry.body)).toBe(200)
    expect(retry.body.migration.status).toBe('approved')
    expect(retry.body.report.status).toBe('approved')
    expect(retry.body.report.cutover.preMigrationBackup.runId).toBe(freshSnapshot.runId)
    expect({ products: count(rh, 'products'), suppliers: count(rh, 'suppliers'), lots: count(rh, 'lots'), movements: count(rh, 'stock_movements'), ledger: count(rh, 'ledger_entries') }).toEqual({ products: before.products + 1, suppliers: before.suppliers + 1, lots: before.lots + 1, movements: before.movements + 1, ledger: before.ledger + 1 })
    expect(countWhere(rh, 'products', "sku_code = 'POST-BACKUP-DIRTY'")).toBe(0)
    expect(countWhere(rh, 'products', "sku_code = 'MIG-RB-SKU'")).toBe(1)
    expect(count(rh, 'import_applied_items')).toBe(4) // product + supplier + lot + balance
    expect(count(rh, 'idempotency_keys')).toBe(1)
    expect(countWhere(rh, 'audit_events', "action = 'migration.approved'")).toBe(1)
    expect(countWhere(rh, 'audit_events', "action = 'import.approved'")).toBe(1)
    // Replay with the same key after the restored retry: same report audit id, no new rows.
    const replay = await request(app2).post(`/api/migrations/${id}/approve`).set(authHeaders(owner2)).send({ idempotencyKey: 'mig-restore-key' })
    expect(replay.status, JSON.stringify(replay.body)).toBe(200)
    expect(replay.body.report.cutover.migrationAuditEventId).toBe(retry.body.report.cutover.migrationAuditEventId)
    expect({ products: count(rh, 'products'), lots: count(rh, 'lots'), ledger: count(rh, 'ledger_entries'), audit: count(rh, 'audit_events') }).toEqual({ products: before.products + 1, lots: before.lots + 1, ledger: before.ledger + 1, audit: count(rh, 'audit_events') })
  })
})

describe('ON-03 RBAC, cancellation and tenant isolation', () => {
  it('enforces purchase.import staging/reconciliation vs owner-only backup/cutover, allows staged cancel, and scopes migrations/targets to the store', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)
    const pharmacist = await login(h.app, ...DEMO.pharmacist)
    await configureBackup(h, owner)
    const small = smallMigration('ACL')

    // Staging / inspect / presets / create / reconciliation need purchase.import; owner+stock only.
    expect((await request(h.app).get('/api/migrations/presets')).status).toBe(401)
    for (const session of [cashier, accountant, pharmacist]) {
      expect((await request(h.app).get('/api/migrations/presets').set(authHeaders(session))).status).toBe(403)
      expect((await request(h.app).post('/api/migrations/inspect').set(authHeaders(session)).send({ files: [small.files[0]] })).status).toBe(403)
      expect((await createMigration(h, session, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })).status).toBe(403)
    }
    const noCsrf = await request(h.app).post('/api/migrations').set('Cookie', stock.cookie).send({ files: small.files })
    expect(noCsrf.status).toBe(403)
    const created = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const id = (created.body as MigrationDetail).migration.id
    expect(one<{ created_by: string }>(h, 'SELECT created_by FROM migration_runs WHERE id = ?', id).created_by).toBe((stock.body as { user: { id: string } }).user.id)

    // Read/list/reconciliation/mapping: stock allowed, read-only roles denied.
    expect((await getMigration(h, stock, id)).status).toBe(200)
    for (const session of [cashier, accountant, pharmacist]) {
      expect((await getMigration(h, session, id)).status).toBe(403)
      expect((await request(h.app).get('/api/migrations').set(authHeaders(session))).status).toBe(403)
      expect((await patchReconciliation(h, session, id, { expected: { openingStockValuePaise: 10000 } })).status).toBe(403)
      expect((await request(h.app).post(`/api/migrations/${id}/cancel`).set(authHeaders(session)).send({})).status).toBe(403)
    }
    expect((await request(h.app).get('/api/migrations')).status).toBe(401)
    const ownList = await request(h.app).get('/api/migrations').set(authHeaders(stock))
    expect(ownList.status).toBe(200)
    expect(ownList.body.total).toBe(1)
    expect(ownList.body.items[0]).toMatchObject({ id, status: 'staged', presetName: 'Custom field mapping', fileCount: 4, rowCount: 4 })
    expect((await patchReconciliation(h, stock, id, { expected: { openingStockValuePaise: 10000 } })).status).toBe(200)

    // Pre-migration backup + cutover are owner-only; stock clerk cannot back up or approve.
    for (const session of [stock, cashier, accountant, pharmacist]) {
      expect((await preBackup(h, session, id)).status).toBe(403)
    }
    const backup = await preBackup(h, owner, id)
    expect(backup.status, JSON.stringify(backup.body)).toBe(200)
    for (const session of [stock, cashier, accountant, pharmacist]) {
      expect((await approveMigration(h, session, id, 'acl-key')).status).toBe(403)
    }
    expect((await approveMigration(h, owner, id)).status).toBe(400)
    const approved = await approveMigration(h, owner, id, 'acl-key')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.report.status).toBe('approved')
    const approvedAudit = JSON.parse(one<{ after_json: string }>(h, "SELECT after_json FROM audit_events WHERE action = 'migration.approved' AND entity_id = ?", id).after_json)
    expect(approvedAudit.approvedAt).toBe(approved.body.migration.approvedAt)
    // Approved cutover cannot be cancelled, re-reconciled or re-backed-up; report readable by purchase.import roles only.
    expect((await request(h.app).post(`/api/migrations/${id}/cancel`).set(authHeaders(owner)).send({})).status).toBe(409)
    expect((await patchReconciliation(h, owner, id, { asOfDate: '2026-12-21' })).status).toBe(409)
    expect((await preBackup(h, owner, id)).status).toBe(409)
    expect((await request(h.app).get(`/api/migrations/${id}/report`).set(authHeaders(stock))).status).toBe(200)
    expect((await request(h.app).get(`/api/migrations/${id}/report`).set(authHeaders(cashier))).status).toBe(403)
    expect((await request(h.app).get(`/api/migrations/${id}/report?format=xml`).set(authHeaders(owner))).status).toBe(400)
    expect((await getMigration(h, owner, 'missing-migration-id')).status).toBe(404)

    // Staged cancel: idempotent, no posting, immutable afterwards; cancelled can never approve/backup/edit.
    const cancelSmall = smallMigration('CAN')
    const cancelStage = await createMigration(h, stock, { files: cancelSmall.files, asOfDate: '2026-12-22', expected: cancelSmall.expected })
    expect(cancelStage.status, JSON.stringify(cancelStage.body)).toBe(200)
    const cancelId = (cancelStage.body as MigrationDetail).migration.id
    const cancelled = await request(h.app).post(`/api/migrations/${cancelId}/cancel`).set(authHeaders(stock)).send({ reason: 'Wrong export — retry with corrected file' })
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200)
    expect(cancelled.body.migration.status).toBe('cancelled')
    expect(cancelled.body.preview).toBeNull()
    expect(cancelled.body.report).toBeNull()
    expect(issueCodes(cancelled.body as MigrationDetail)).toEqual(['MIGRATION_CANCELLED'])
    expect((await request(h.app).post(`/api/migrations/${cancelId}/cancel`).set(authHeaders(stock)).send({})).status).toBe(200)
    expect((await approveMigration(h, owner, cancelId, 'cancel-key')).body.error.code).toBe('MIGRATION_CANCELLED')
    expect((await preBackup(h, owner, cancelId)).body.error.code).toBe('MIGRATION_CANCELLED')
    expect((await patchReconciliation(h, stock, cancelId, { expected: { customerDuesPaise: 1 } })).status).toBe(409)
    expect((await patchMapping(h, stock, cancelId, legacyMapping())).status).toBe(409)
    expect(countWhere(h, 'audit_events', "action = 'migration.cancelled' AND entity_id = ?", cancelId)).toBe(1)
    expect(countWhere(h, 'products', "sku_code = 'MIG-CAN-SKU'")).toBe(0)

    // Tenant isolation: another store's migration run is invisible and cannot be read/mapped/approved/cancelled/reported.
    const ownCount = count(h, 'migration_runs')
    const otherStoreId = newId()
    const ts = new Date().toISOString()
    h.db
      .prepare(`INSERT INTO stores(id, code, name, gst_mode, fiscal_year_start, fiscal_year_end, business_date, setup_complete, created_at, updated_at) VALUES (?, 'OTHER2', 'Other Synthetic Chemist', 'unregistered', '2026-04-01', '2027-03-31', '2026-12-22', 1, ?, ?)`)
      .run(otherStoreId, ts, ts)
    const otherBatchId = newId()
    h.db
      .prepare(`INSERT INTO import_batches(id, store_id, status, content_hash, files_json, mapping_json, source_label, notes, row_count, created_by, created_at, updated_at) VALUES (?, ?, 'staged', 'other-migration-hash', '[]', '{}', NULL, NULL, 0, 'other-user', ?, ?)`)
      .run(otherBatchId, otherStoreId, ts, ts)
    const otherMigrationId = newId()
    h.db
      .prepare(`INSERT INTO migration_runs(id, store_id, import_batch_id, status, preset_id, preset_name, source_label, as_of_date, source_fingerprint, files_json, expected_json, created_by, created_at, updated_at) VALUES (?, ?, ?, 'staged', NULL, 'Other store custom', NULL, '2026-12-22', 'other-migration-hash', '[]', '{}', 'other-user', ?, ?)`)
      .run(otherMigrationId, otherStoreId, otherBatchId, ts, ts)
    const otherProductId = newId()
    h.db
      .prepare(`INSERT INTO products(id, store_id, sku_code, name, pack_size_base, pack_label, base_unit_label, created_at, updated_at) VALUES (?, ?, 'OTHER-MIG-SKU', 'Other Store Migration Product', 10, 'Strip of 10', 'tablet', ?, ?)`)
      .run(otherProductId, otherStoreId, ts, ts)
    expect((await getMigration(h, owner, otherMigrationId)).status).toBe(404)
    expect((await request(h.app).get(`/api/migrations/${otherMigrationId}/report`).set(authHeaders(owner))).status).toBe(404)
    expect((await approveMigration(h, owner, otherMigrationId, 'tenant-key')).status).toBe(404)
    expect((await patchMapping(h, owner, otherMigrationId, legacyMapping())).status).toBe(404)
    expect((await request(h.app).post(`/api/migrations/${otherMigrationId}/cancel`).set(authHeaders(owner)).send({})).status).toBe(404)
    expect((await preBackup(h, owner, otherMigrationId)).status).toBe(404)
    const listAfter = await request(h.app).get('/api/migrations').set(authHeaders(owner))
    expect(listAfter.body.items.map((m: { id: string }) => m.id)).not.toContain(otherMigrationId)
    expect(count(h, 'migration_runs')).toBe(ownCount + 1)
    // A same-store migration cannot be mapped to another store's product.
    const tenantSmall = smallMigration('TEN')
    const tenantStage = await createMigration(h, stock, { files: tenantSmall.files, asOfDate: '2026-12-22', expected: tenantSmall.expected })
    expect(tenantStage.status).toBe(200)
    const tenantId = (tenantStage.body as MigrationDetail).migration.id
    const crossMap = await patchMapping(h, owner, tenantId, { products: { 'TEN-P': 'OTHER-MIG-SKU' } })
    expect(crossMap.status).toBe(400)
    expect(crossMap.body.error.code).toBe('INVALID_MAPPING')
    // The other store's migration is untouched.
    expect(one(h, 'SELECT status FROM migration_runs WHERE id = ?', otherMigrationId)).toEqual({ status: 'staged' })
  })
})
