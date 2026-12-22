import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
    expect(issueCodes(secondDetail)).toEqual(expect.arrayContaining(['DUPLICATE_STAGED_MIGRATION', 'PRE_MIGRATION_BACKUP_REQUIRED']))
    expect(secondDetail.canApprove).toBe(false)
    // The later staged duplicate is blocked with a specific 409 before any backup or canApprove work.
    const blockedSecond = await approveMigration(h, owner, secondId, 'dup-source-second')
    expect(blockedSecond.status).toBe(409)
    expect(blockedSecond.body.error.code).toBe('DUPLICATE_STAGED_MIGRATION')
    expect(blockedSecond.body.error.details.otherStagedMigrationId).toBe(firstId)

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
    const afterFirstApproveAttempt = await approveMigration(h, owner, secondId, 'dup-source-second')
    expect(afterFirstApproveAttempt.status).toBe(409)
    expect(afterFirstApproveAttempt.body.error.code).toBe('DUPLICATE_SOURCE_DOCUMENT')
    expect(afterFirstApproveAttempt.body.error.details.approvedMigrationId).toBe(firstId)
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

describe('ON-03 duplicate-source policy, fingerprint stability and approval replay conflicts', () => {
  it('lets the earliest staged duplicate win, unblocks the later run when it is cancelled, keeps the fingerprint independent of filename/columnMap, and returns MIGRATION_ALREADY_APPROVED for a different key', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)
    const small = smallMigration('WIN')

    // Two staged runs with the same bytes: the later one is blocked; cancelling the earliest lets it proceed.
    const first = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const firstId = (first.body as MigrationDetail).migration.id
    const second = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(second.status, JSON.stringify(second.body)).toBe(200)
    const secondId = (second.body as MigrationDetail).migration.id
    let secondDetail = second.body as MigrationDetail
    expect(secondDetail.reconciliation!.duplicateSourceDocument.otherStagedMigrationId).toBe(firstId)
    expect(issueCodes(secondDetail)).toContain('DUPLICATE_STAGED_MIGRATION')
    const blocked = await approveMigration(h, owner, secondId, 'win-second-key')
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('DUPLICATE_STAGED_MIGRATION')
    expect(blocked.body.error.details.otherStagedMigrationId).toBe(firstId)

    const cancelledFirst = await request(h.app).post(`/api/migrations/${firstId}/cancel`).set(authHeaders(stock)).send({ reason: 'Duplicate staged run — let the later one proceed' })
    expect(cancelledFirst.status, JSON.stringify(cancelledFirst.body)).toBe(200)
    expect(cancelledFirst.body.migration.status).toBe('cancelled')
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', (first.body as MigrationDetail).migration.importBatchId)).toEqual({ status: 'cancelled' })
    secondDetail = (await getMigration(h, owner, secondId)).body as MigrationDetail
    expect(secondDetail.reconciliation!.duplicateSourceDocument).toMatchObject({ approvedMigrationId: null, otherStagedMigrationId: null })
    expect(issueCodes(secondDetail)).not.toContain('DUPLICATE_STAGED_MIGRATION')
    expect(issueCodes(secondDetail)).not.toContain('DUPLICATE_SOURCE_DOCUMENT')
    expect(issueCodes(secondDetail)).toEqual(['PRE_MIGRATION_BACKUP_REQUIRED'])

    // Backup the now-earliest staged run, approve it, then reject a different key with the migration-specific code.
    expect((await preBackup(h, owner, secondId)).status).toBe(200)
    const approved = await approveMigration(h, owner, secondId, 'win-second-key')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.migration.status).toBe('approved')
    const snapshot = { products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events'), batches: count(h, 'import_batches') }
    const differentKey = await approveMigration(h, owner, secondId, 'win-different-key')
    expect(differentKey.status).toBe(409)
    expect(differentKey.body.error.code).toBe('MIGRATION_ALREADY_APPROVED')
    expect(differentKey.body.error.details).toMatchObject({ migrationId: secondId, importBatchId: approved.body.migration.importBatchId })
    expect(differentKey.body.error.details.approvedAt).toBe(approved.body.migration.approvedAt)
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events'), batches: count(h, 'import_batches') }).toEqual(snapshot)
    // Same-key replay returns the stored report bytes/audit id without writes.
    const replay = await approveMigration(h, owner, secondId, 'win-second-key')
    expect(replay.status).toBe(200)
    expect(replay.body.report).toEqual(approved.body.report)
    expect(replay.body.report.cutover.migrationAuditEventId).toBe(approved.body.report.cutover.migrationAuditEventId)
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events'), batches: count(h, 'import_batches') }).toEqual(snapshot)

    // Fingerprint is independent of filename and columnMap: same bytes, renamed files + an explicit full mapping still duplicate.
    const productLabels = Object.fromEntries(IMPORT_TEMPLATES.products.columns.map((c) => [c.key, c.label]))
    const supplierLabels = Object.fromEntries(IMPORT_TEMPLATES.suppliers.columns.map((c) => [c.key, c.label]))
    const lotLabels = Object.fromEntries(IMPORT_TEMPLATES.opening_lots.columns.map((c) => [c.key, c.label]))
    const balanceLabels = Object.fromEntries(IMPORT_TEMPLATES.opening_balances.columns.map((c) => [c.key, c.label]))
    const renamed = [
      { ...small.files[0], filename: 'renamed-products-export.csv', columnMap: productLabels },
      { ...small.files[1], filename: 'renamed-suppliers-export.csv', columnMap: supplierLabels },
      { ...small.files[2], filename: 'renamed-lots-export.csv', columnMap: lotLabels },
      { ...small.files[3], filename: 'renamed-balances-export.csv', columnMap: balanceLabels },
    ]
    const renamedDuplicate = await createMigration(h, stock, { files: renamed, asOfDate: '2026-12-22', expected: small.expected })
    expect(renamedDuplicate.status).toBe(409)
    expect(renamedDuplicate.body.error.code).toBe('DUPLICATE_SOURCE_DOCUMENT')
    expect(renamedDuplicate.body.error.details.approvedMigrationId).toBe(secondId)

    // Changed source bytes are a different document (not falsely colliding).
    const changedProbe = smallMigration('WIN2')
    const changed = await createMigration(h, stock, { files: changedProbe.files, asOfDate: '2026-12-22', expected: changedProbe.expected })
    expect(changed.status, JSON.stringify(changed.body)).toBe(200)
    const changedDetail = changed.body as MigrationDetail
    expect(changedDetail.migration.sourceFingerprint).not.toBe(approved.body.migration.sourceFingerprint)
    expect(changedDetail.migration.status).toBe('staged')
  })
})

describe('ON-03 / ON-02 boundary: migration-managed batches cannot bypass the gate via direct ON-02 endpoints', () => {
  it('blocks direct ON-02 approve/mapping/cancel for a staged migration batch, keeps ON-03 approval working, and preserves the approved/duplicate directions', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)
    const small = smallMigration('BYP')
    const created = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const detail = created.body as MigrationDetail
    const migrationId = detail.migration.id
    const batchId = detail.migration.importBatchId
    const before = { products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), applied: count(h, 'import_applied_items'), idempotency: count(h, 'idempotency_keys'), audit: count(h, 'audit_events') }

    // Direct ON-02 approve is blocked (owner has store.manage, but the batch is managed by the staged migration).
    const directApprove = await request(h.app).post(`/api/imports/${batchId}/approve`).set(authHeaders(owner)).send({ idempotencyKey: 'bypass-direct-approve' })
    expect(directApprove.status, JSON.stringify(directApprove.body)).toBe(409)
    expect(directApprove.body.error.code).toBe('MIGRATION_MANAGED_BATCH')
    expect(directApprove.body.error.details).toMatchObject({ code: 'USE_MIGRATION_WORKFLOW', action: 'approve', migrationId, batchId, workflow: `/api/migrations/${migrationId}/approve` })
    // Direct ON-02 mapping change is blocked.
    const directMapping = await request(h.app).patch(`/api/imports/${batchId}/mapping`).set(authHeaders(stock)).send({ mapping: { products: { 'BYP-P': 'DEMO-PARA-500' } } })
    expect(directMapping.status, JSON.stringify(directMapping.body)).toBe(409)
    expect(directMapping.body.error.code).toBe('MIGRATION_MANAGED_BATCH')
    expect(directMapping.body.error.details.action).toBe('mapping')
    // Direct ON-02 cancel is blocked.
    const directCancel = await request(h.app).post(`/api/imports/${batchId}/cancel`).set(authHeaders(stock)).send({ reason: 'bypass attempt' })
    expect(directCancel.status, JSON.stringify(directCancel.body)).toBe(409)
    expect(directCancel.body.error.code).toBe('MIGRATION_MANAGED_BATCH')
    expect(directCancel.body.error.details.action).toBe('cancel')
    // Nothing changed: no applied/posted rows, no import approval, migration and batch still staged, mapping unchanged.
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), applied: count(h, 'import_applied_items'), idempotency: count(h, 'idempotency_keys') }).toEqual({ products: before.products, lots: before.lots, movements: before.movements, ledger: before.ledger, applied: before.applied, idempotency: before.idempotency })
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(0)
    expect(one(h, 'SELECT status FROM migration_runs WHERE id = ?', migrationId)).toEqual({ status: 'staged' })
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', batchId)).toEqual({ status: 'staged' })
    expect((await getMigration(h, owner, migrationId)).body.canApprove).toBe(false) // still needs backup
    expect((await request(h.app).get(`/api/imports/${batchId}`).set(authHeaders(stock))).body.batch.mapping.products).toEqual({})

    // The migration workflow still works after the blocked bypass attempts: backup + approve via /api/migrations.
    expect((await preBackup(h, owner, migrationId)).status).toBe(200)
    const approved = await approveMigration(h, owner, migrationId, 'bypass-migration-key')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.migration.status).toBe('approved')
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', batchId)).toEqual({ status: 'approved' })
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(1)
    const afterApproval = { products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), applied: count(h, 'import_applied_items') }

    // After approval, direct ON-02 paths are still refused by batch status (approved rows stay immutable).
    const directApproveAgain = await request(h.app).post(`/api/imports/${batchId}/approve`).set(authHeaders(owner)).send({ idempotencyKey: 'bypass-direct-approve-2' })
    expect(directApproveAgain.status).toBe(409)
    expect(directApproveAgain.body.error.code).toBe('BATCH_ALREADY_APPROVED')
    const directMapApproved = await request(h.app).patch(`/api/imports/${batchId}/mapping`).set(authHeaders(stock)).send({ mapping: { products: { 'BYP-P': 'DEMO-PARA-500' } } })
    expect(directMapApproved.status).toBe(409)
    expect(directMapApproved.body.error.code).toBe('BATCH_NOT_EDITABLE')
    const directCancelApproved = await request(h.app).post(`/api/imports/${batchId}/cancel`).set(authHeaders(stock)).send({ reason: 'after approval' })
    expect(directCancelApproved.status).toBe(409)
    expect(directCancelApproved.body.error.code).toBe('BATCH_ALREADY_APPROVED')
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), applied: count(h, 'import_applied_items') }).toEqual(afterApproval)
    expect(one(h, 'SELECT status FROM migration_runs WHERE id = ?', migrationId)).toEqual({ status: 'approved' })

    // A different unlinked ON-02 batch with the same bytes is still blocked by ON-02's approved content-hash guard.
    const stagedDuplicate = await request(h.app).post('/api/imports').set(authHeaders(stock)).send({ files: small.files, sourceLabel: 'non-migration duplicate attempt' })
    expect(stagedDuplicate.status, JSON.stringify(stagedDuplicate.body)).toBe(200)
    expect(stagedDuplicate.body.batch.contentHash).toBe(detail.migration.sourceFingerprint)
    expect(stagedDuplicate.body.preview.duplicates.approvedBatchId).toBe(batchId)
    const duplicateOn02Approve = await request(h.app).post(`/api/imports/${stagedDuplicate.body.batch.id}/approve`).set(authHeaders(owner)).send({ idempotencyKey: 'on02-duplicate-after-migration' })
    expect(duplicateOn02Approve.status).toBe(409)
    expect(duplicateOn02Approve.body.error.code).toBe('DUPLICATE_IMPORT')
    expect(duplicateOn02Approve.body.error.details.approvedBatchId).toBe(batchId)
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), applied: count(h, 'import_applied_items') }).toEqual(afterApproval)

    // ON-03 cancellation still cancels its own linked ON-02 batch.
    const smallCancel = smallMigration('BYP2')
    const cancelStage = await createMigration(h, stock, { files: smallCancel.files, asOfDate: '2026-12-22', expected: smallCancel.expected })
    expect(cancelStage.status).toBe(200)
    const cancelMigrationId = (cancelStage.body as MigrationDetail).migration.id
    const cancelBatchId = (cancelStage.body as MigrationDetail).migration.importBatchId
    const cancelledViaOn03 = await request(h.app).post(`/api/migrations/${cancelMigrationId}/cancel`).set(authHeaders(stock)).send({ reason: 'ON-03 cancel must work' })
    expect(cancelledViaOn03.status, JSON.stringify(cancelledViaOn03.body)).toBe(200)
    expect(one(h, 'SELECT status FROM import_batches WHERE id = ?', cancelBatchId)).toEqual({ status: 'cancelled' })
    expect(one(h, 'SELECT status FROM migration_runs WHERE id = ?', cancelMigrationId)).toEqual({ status: 'cancelled' })
    // After cancellation the linked batch cannot be approved directly either (ON-02 BATCH_CANCELLED).
    const approveCancelled = await request(h.app).post(`/api/imports/${cancelBatchId}/approve`).set(authHeaders(owner)).send({ idempotencyKey: 'cancelled-batch-approve' })
    expect(approveCancelled.status).toBe(409)
    expect(approveCancelled.body.error.code).toBe('BATCH_CANCELLED')
  })
})

describe('ON-03 ON-02 columnMap validation and provenance', () => {
  const customHeaders = 'PROD_KEY,PROD_CODE,PROD_NAME,PACK_N,STRIP_LABEL,BASE_UOM,HSN_CODE,GST_PCT,DRUG_CLASS,VERIFIED,SOURCE,ALT_TITLE'
  const customRow = 'CM-001,SKU-CM-1,Custom Mapped Product,10,Strip of 10 tablets,tablet,30049099,12,otc,Yes,synthetic custom mapping,Alternate Title'
  const customCsv = `${customHeaders}\r\n${customRow}\r\n`
  const customFile = (): { dataset: 'products'; filename: string; contentBase64: string } => ({ dataset: 'products', filename: 'custom-mapped.csv', contentBase64: Buffer.from(customCsv, 'utf8').toString('base64') })
  const fullMapping = {
    sourceId: 'PROD_KEY', skuCode: 'PROD_CODE', name: 'PROD_NAME', packSizeBase: 'PACK_N', packLabel: 'STRIP_LABEL', baseUnitLabel: 'BASE_UOM',
    hsn: 'HSN_CODE', gstRateBp: 'GST_PCT', schedule: 'DRUG_CLASS', classificationVerified: 'VERIFIED', classificationSource: 'SOURCE',
  }

  it('accepts a full valid remap, records the effective columnMap in batch files_json, and leaves contentHash bytes-only and auto-detection intact', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)

    // Valid explicit remap for arbitrary headers: stages, preview valid, effective mapping recorded.
    const staged = await request(h.app).post('/api/imports').set(authHeaders(stock)).send({ files: [{ ...customFile(), columnMap: fullMapping }] })
    expect(staged.status, JSON.stringify(staged.body)).toBe(200)
    const fileRecord = staged.body.batch.files[0] as { columnMap: Record<string, string>; sha256: string; filename: string }
    expect(fileRecord.columnMap).toMatchObject({ sourceId: 'PROD_KEY', skuCode: 'PROD_CODE', name: 'PROD_NAME', packSizeBase: 'PACK_N', packLabel: 'STRIP_LABEL', baseUnitLabel: 'BASE_UOM', hsn: 'HSN_CODE', gstRateBp: 'GST_PCT', schedule: 'DRUG_CLASS', classificationVerified: 'VERIFIED', classificationSource: 'SOURCE' })
    expect(staged.body.preview.counts).toMatchObject({ total: 1, valid: 1, error: 0, unmatched: 0 })
    expect(staged.body.batch.contentHash).toMatch(/^[0-9a-f]{64}$/)
    // The same bytes using only name → ALT_TITLE plus auto-detection for the canonical headers: one explicit override must not disturb the others.
    const mixedHeaders = 'Source ID,SKU,Name,Pack Size,Pack,Base Unit,HSN,GST Rate %,Schedule,Classification Verified,Classification Source,Alt Name'
    const mixedCsv = `${mixedHeaders}\r\nMX-001,SKU-MX-1,Canonical Header Product,10,Strip of 10 tablets,tablet,30049099,12,otc,Yes,synthetic mixed mapping,Alternative Name\r\n`
    const mixed = await request(h.app).post('/api/imports').set(authHeaders(stock)).send({
      files: [{ dataset: 'products', filename: 'mixed.csv', contentBase64: Buffer.from(mixedCsv, 'utf8').toString('base64'), columnMap: { name: 'Alt Name' } }],
    })
    expect(mixed.status, JSON.stringify(mixed.body)).toBe(200)
    expect(mixed.body.batch.files[0].columnMap).toMatchObject({ sourceId: 'Source ID', skuCode: 'SKU', name: 'Alt Name', packSizeBase: 'Pack Size', packLabel: 'Pack', baseUnitLabel: 'Base Unit', hsn: 'HSN', gstRateBp: 'GST Rate %', schedule: 'Schedule' })
    expect(mixed.body.preview.counts).toMatchObject({ total: 1, valid: 1 })
    // Auto-detection unchanged with no columnMap: effective mapping is still recorded.
    const auto = await request(h.app).post('/api/imports').set(authHeaders(stock)).send({ files: [canonicalFile('products', [{ sourceId: 'AUTO-1', skuCode: 'SKU-AUTO-1', name: 'Auto Detected Product', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc', classificationVerified: 'Yes', classificationSource: 'synthetic auto mapping' }])] })
    expect(auto.status, JSON.stringify(auto.body)).toBe(200)
    expect(auto.body.batch.files[0].columnMap).toMatchObject({ sourceId: 'Source ID', skuCode: 'SKU', name: 'Name', packSizeBase: 'Pack Size', packLabel: 'Pack Label', baseUnitLabel: 'Base Unit', hsn: 'HSN', gstRateBp: 'GST Rate %', schedule: 'Schedule' })
    expect(auto.body.preview.counts).toMatchObject({ total: 1, valid: 1 })
    // contentHash is independent of filename and columnMap (same custom bytes, renamed + different map).
    const renamed = await request(h.app).post('/api/imports').set(authHeaders(stock)).send({ files: [{ ...customFile(), filename: 'renamed-custom-export.csv', columnMap: { ...fullMapping, name: 'ALT_TITLE' } }] })
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200)
    expect(renamed.body.batch.contentHash).toBe(staged.body.batch.contentHash)
    expect(renamed.body.batch.files[0].filename).toBe('renamed-custom-export.csv')
    expect(renamed.body.batch.files[0].columnMap.name).toBe('ALT_TITLE')
    expect(renamed.body.preview.counts).toMatchObject({ total: 1, valid: 1 })
  })

  it('rejects duplicate normalized source headers, mapped headers absent from the file, ambiguous duplicate headers, unknown canonical fields and missing required fields without staging a batch', async () => {
    const h = setup()
    const stock = await login(h.app, ...DEMO.stock)
    const product = { sourceId: 'V-1', skuCode: 'SKU-V-1', name: 'Validation Product', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc', classificationVerified: 'Yes', classificationSource: 'synthetic validation' }
    const file = (rows: Array<Record<string, unknown>> = [product], filename = 'products.csv') => canonicalFile('products', rows, filename)
    const base = { sourceId: 'Source ID', skuCode: 'SKU', name: 'Name', packSizeBase: 'Pack Size', packLabel: 'Pack Label', baseUnitLabel: 'Base Unit', hsn: 'HSN', gstRateBp: 'GST Rate %', schedule: 'Schedule', classificationVerified: 'Classification Verified', classificationSource: 'Classification Source' }
    const stage = (columnMap: Record<string, string>, inputFile = file()) => request(h.app).post('/api/imports').set(authHeaders(stock)).send({ files: [{ ...inputFile, columnMap }] })

    // Duplicate normalized source header: "Name" and "name " are the same column for two canonical fields.
    const duplicateHeader = await stage({ ...base, name: 'Name', brand: 'name ' })
    expect(duplicateHeader.status, JSON.stringify(duplicateHeader.body)).toBe(400)
    expect(duplicateHeader.body.error.code).toBe('INVALID_COLUMN_MAPPING')
    expect(duplicateHeader.body.error.details).toMatchObject({ reason: 'DUPLICATE_SOURCE_HEADER', fields: ['name', 'brand'] })

    // Mapped required header is absent from the file's header row.
    const absentRequired = await stage({ ...base, name: 'No Such Name Column' })
    expect(absentRequired.status).toBe(400)
    expect(absentRequired.body.error.code).toBe('INVALID_COLUMN_MAPPING')
    expect(absentRequired.body.error.details).toMatchObject({ reason: 'MAPPED_HEADER_NOT_FOUND', field: 'name', sourceLabel: 'No Such Name Column' })
    expect(absentRequired.body.error.details.detectedRawHeaders).toContain('Name')

    // Mapped optional header absent → error, not silently "not checked".
    const absentOptional = await stage({ ...base, brand: 'No Such Brand Column' })
    expect(absentOptional.status).toBe(400)
    expect(absentOptional.body.error.code).toBe('INVALID_COLUMN_MAPPING')
    expect(absentOptional.body.error.details).toMatchObject({ reason: 'MAPPED_HEADER_NOT_FOUND', field: 'brand', sourceLabel: 'No Such Brand Column' })

    // Ambiguous duplicate source header in the file itself (two "Name" columns) mapped to `name`.
    const duplicateFileCsv = 'Source ID,SKU,Name,Name,Pack Size,Pack,Base Unit,HSN,GST Rate %,Schedule,Classification Verified,Classification Source\r\nDUP-H-1,SKU-DUP-H,First,Second,10,Strip of 10 tablets,tablet,30049099,12,otc,Yes,synthetic duplicate header\r\n'
    const ambiguous = await stage(base, { dataset: 'products', filename: 'duplicate-header.csv', contentBase64: Buffer.from(duplicateFileCsv, 'utf8').toString('base64') })
    expect(ambiguous.status).toBe(400)
    expect(ambiguous.body.error.code).toBe('INVALID_COLUMN_MAPPING')
    expect(ambiguous.body.error.details).toMatchObject({ reason: 'MAPPED_HEADER_AMBIGUOUS', field: 'name', matches: 2 })

    // Unknown canonical field.
    const unknown = await stage({ ...base, notAField: 'Name' })
    expect(unknown.status).toBe(400)
    expect(unknown.body.error.code).toBe('INVALID_COLUMN_MAPPING')
    expect(unknown.body.error.details).toMatchObject({ reason: 'UNKNOWN_FIELD', field: 'notAField' })

    // Missing required canonical mapping (skuCode omitted on custom headers that have no canonical SKU header) → header error with missingFields, not an invalid-column-map.
    const missingBase: Record<string, string> = { ...fullMapping }
    delete missingBase.skuCode
    const missing = await stage(missingBase, customFile())
    expect(missing.status).toBe(422)
    expect(missing.body.error.code).toBe('IMPORT_HEADERS_UNRECOGNIZED')
    expect(missing.body.error.details.missingFields).toContain('skuCode')
    expect(missing.body.error.details.detectedRawHeaders).toContain('PROD_CODE')

    // None of the rejected attempts staged a batch or posted anything.
    expect(count(h, 'import_batches')).toBe(0)
    expect(count(h, 'import_rows')).toBe(0)
    expect(count(h, 'products')).toBe(10)

    // Inspect reports an absent explicit mapping as not stageable / unmatched (instead of silently dropping it)...
    const inspectAbsent = await request(h.app).post('/api/migrations/inspect').set(authHeaders(stock)).send({ files: [{ ...file(), columnMap: { ...base, brand: 'No Such Brand Column' } }] })
    expect(inspectAbsent.status).toBe(200)
    expect(inspectAbsent.body.files[0].unmatchedExplicitFields).toEqual([{ field: 'brand', label: 'No Such Brand Column' }])
    expect(inspectAbsent.body.files[0].canStage).toBe(false)
    expect(inspectAbsent.body.canStage).toBe(false)
    // ...and duplicate normalized source headers are rejected by inspect too.
    const inspectDuplicate = await request(h.app).post('/api/migrations/inspect').set(authHeaders(stock)).send({ files: [{ ...file(), columnMap: { ...base, brand: 'name ' } }] })
    expect(inspectDuplicate.status).toBe(400)
    expect(inspectDuplicate.body.error.code).toBe('INVALID_COLUMN_MAPPING')
    expect(inspectDuplicate.body.error.details).toMatchObject({ reason: 'DUPLICATE_SOURCE_HEADER' })
    // Creating a migration with an absent mapped optional header is INVALID_COLUMN_MAPPING (400), not a silently ignored field, and stages nothing.
    const migrationInvalid = await createMigration(h, stock, { files: [{ ...file(), columnMap: { ...base, brand: 'No Such Brand Column' } }], asOfDate: '2026-12-22' })
    expect(migrationInvalid.status).toBe(400)
    expect(migrationInvalid.body.error.code).toBe('INVALID_COLUMN_MAPPING')
    expect(migrationInvalid.body.error.details).toMatchObject({ reason: 'MAPPED_HEADER_NOT_FOUND', field: 'brand' })
    expect(count(h, 'migration_runs')).toBe(0)
    expect(count(h, 'import_batches')).toBe(0)
  })
})

describe('ON-03 pre-migration backup gate: archive integrity, freshness and stale-data rejection', () => {
  it('blocks a missing, truncated, modified or unbacked archive and a non-normal backup kind; a fresh backup re-arms approval', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)
    const small = smallMigration('ARC')
    const created = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const id = (created.body as MigrationDetail).migration.id
    const initial = await preBackup(h, owner, id)
    expect(initial.status, JSON.stringify(initial.body)).toBe(200)
    let snapshot = (initial.body as MigrationDetail).migration.preMigrationBackup!
    expect(initial.body.canApprove).toBe(true)

    const issue = async (code: string, reason: string) => {
      const detail = (await getMigration(h, owner, id)).body as MigrationDetail
      const found = detail.blockingIssues.find((item) => item.code === code)
      expect(found, JSON.stringify(detail.blockingIssues)).toBeTruthy()
      expect(found!.details).toMatchObject({ reason })
      expect(detail.canApprove).toBe(false)
      return detail
    }
    const blockedApprove = async () => {
      const attempt = await approveMigration(h, owner, id, 'arc-key')
      expect(attempt.status).toBe(409)
      expect(attempt.body.error.code).toBe('MIGRATION_NOT_READY')
      expect(attempt.body.error.details.blockingIssues.map((item: { code: string }) => item.code)).toContain('PRE_MIGRATION_BACKUP_INVALID')
      expect(count(h, 'lots')).toBe(11)
      expect(count(h, 'ledger_entries')).toBe(0)
      expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(0)
      expect(one(h, 'SELECT status FROM migration_runs WHERE id = ?', id)).toEqual({ status: 'staged' })
    }

    // 1) Archive file deleted → invalid; fresh backup re-arms.
    rmSync(snapshot.archivePath!, { force: true })
    await issue('PRE_MIGRATION_BACKUP_INVALID', 'BACKUP_ARCHIVE_MISSING')
    await blockedApprove()
    let fresh = await preBackup(h, owner, id)
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200)
    expect(fresh.body.canApprove).toBe(true)
    expect(fresh.body.migration.preMigrationBackup.runId).not.toBe(snapshot.runId)
    snapshot = fresh.body.migration.preMigrationBackup

    // 2) Archive truncated (size mismatch) → invalid; fresh backup re-arms.
    writeFileSync(snapshot.archivePath!, readFileSync(snapshot.archivePath!).subarray(0, 64))
    await issue('PRE_MIGRATION_BACKUP_INVALID', 'BACKUP_ARCHIVE_SIZE_MISMATCH')
    await blockedApprove()
    fresh = await preBackup(h, owner, id)
    expect(fresh.body.canApprove).toBe(true)
    snapshot = fresh.body.migration.preMigrationBackup

    // 3) Archive modified bytes with the same size (SHA-256 mismatch) → invalid; fresh backup re-arms.
    const tampered = readFileSync(snapshot.archivePath!)
    tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 0xff
    writeFileSync(snapshot.archivePath!, tampered)
    await issue('PRE_MIGRATION_BACKUP_INVALID', 'BACKUP_ARCHIVE_HASH_MISMATCH')
    await blockedApprove()
    fresh = await preBackup(h, owner, id)
    expect(fresh.body.canApprove).toBe(true)
    snapshot = fresh.body.migration.preMigrationBackup

    // 4) Backup row deleted → invalid; fresh backup re-arms.
    h.db.prepare('DELETE FROM backups WHERE id = ?').run(snapshot.runId)
    await issue('PRE_MIGRATION_BACKUP_INVALID', 'BACKUP_ROW_MISSING')
    await blockedApprove()
    fresh = await preBackup(h, owner, id)
    expect(fresh.body.canApprove).toBe(true)
    snapshot = fresh.body.migration.preMigrationBackup

    // 5) Non-normal backup kind (pre-restore safety archive) → invalid; fresh normal backup re-arms.
    h.db.prepare("UPDATE backups SET kind = 'pre-restore' WHERE id = ?").run(snapshot.runId)
    await issue('PRE_MIGRATION_BACKUP_INVALID', 'UNSUPPORTED_BACKUP_KIND')
    await blockedApprove()
    fresh = await preBackup(h, owner, id)
    expect(fresh.body.canApprove).toBe(true)
    snapshot = fresh.body.migration.preMigrationBackup

    // Multiple backups while staged are allowed; older archives remain on disk. The final fresh one is what the report records.
    expect(count(h, 'backups')).toBeGreaterThanOrEqual(5)
    const approved = await approveMigration(h, owner, id, 'arc-key')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    expect(approved.body.report!.cutover.preMigrationBackup!.runId).toBe(snapshot.runId)
    expect(approved.body.report!.cutover.preMigrationBackup!.archiveSha256).toBe(snapshot.archiveSha256)
    expect(approved.body.report!.cutover.preMigrationBackup!.status).toMatch(/completed|verified/)
    expect(count(h, 'lots')).toBe(12)
    expect(count(h, 'ledger_entries')).toBe(1)
  })

  it('invalidates the backup on any mapping/reconciliation/as-of edit and marks it stale when business data changes after the backup', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)

    // ---- input edits invalidate the recorded backup (mapping + reconciliation) ----
    const legacy = await createMigration(h, stock, { presetId: 'legacy-erp-export', files: legacyErpFiles(), asOfDate: '2026-12-22', expected: expectedTotals() })
    expect(legacy.status, JSON.stringify(legacy.body)).toBe(200)
    const legacyId = (legacy.body as MigrationDetail).migration.id
    expect((await patchMapping(h, stock, legacyId, legacyMapping())).status).toBe(200)
    let detail = (await preBackup(h, owner, legacyId)).body as MigrationDetail
    expect(detail.canApprove).toBe(true)
    const firstBackup = detail.migration.preMigrationBackup!
    // Recon PATCH that changes expected totals clears pre_backup_json → backup required again.
    let patched = await patchReconciliation(h, stock, legacyId, { expected: { openingStockValuePaise: 241501 } })
    expect(patched.status, JSON.stringify(patched.body)).toBe(200)
    detail = patched.body as MigrationDetail
    expect(detail.migration.preMigrationBackup).toBeNull()
    expect(issueCodes(detail)).toEqual(expect.arrayContaining(['PRE_MIGRATION_BACKUP_REQUIRED', 'RECONCILIATION_DISCREPANCY_UNRESOLVED']))
    expect(detail.canApprove).toBe(false)
    expect(countWhere(h, 'audit_events', "action = 'migration.reconciliation_updated' AND entity_id = ?", legacyId)).toBe(1)
    expect(JSON.parse(one<{ after_json: string }>(h, "SELECT after_json FROM audit_events WHERE action = 'migration.reconciliation_updated' AND entity_id = ? ORDER BY rowid DESC LIMIT 1", legacyId).after_json).backupInvalidated).toBe(true)
    // Restore expected; backup still absent until a fresh backup is taken.
    patched = await patchReconciliation(h, stock, legacyId, { expected: { openingStockValuePaise: 241500 } })
    expect(patched.body.migration.preMigrationBackup).toBeNull()
    expect(issueCodes(patched.body as MigrationDetail)).toEqual(['PRE_MIGRATION_BACKUP_REQUIRED'])
    detail = (await preBackup(h, owner, legacyId)).body as MigrationDetail
    expect(detail.canApprove).toBe(true)
    const secondBackup = detail.migration.preMigrationBackup!
    expect(secondBackup.runId).not.toBe(firstBackup.runId)
    // Mapping edit after a backup clears it again; alt existing product target keeps totals matched.
    const altProduct = await request(h.app).post('/api/products').set(authHeaders(owner)).send({
      skuCode: 'MIG-MAP-ALT', name: 'MIG Map Alternate Product', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', barcode: null,
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic ON-03 mapping-invalidation master' },
    })
    expect(altProduct.status, JSON.stringify(altProduct.body)).toBe(200)
    const remapped = await patchMapping(h, stock, legacyId, { products: { 'ERP-P-EXIST': 'MIG-MAP-ALT' } })
    expect(remapped.status, JSON.stringify(remapped.body)).toBe(200)
    detail = remapped.body as MigrationDetail
    expect(detail.migration.preMigrationBackup).toBeNull()
    expect(issueCodes(detail)).toEqual(['PRE_MIGRATION_BACKUP_REQUIRED'])
    expect(JSON.parse(one<{ after_json: string }>(h, "SELECT after_json FROM audit_events WHERE action = 'migration.mapping_updated' AND entity_id = ? ORDER BY rowid DESC LIMIT 1", legacyId).after_json).backupInvalidated).toBe(true)
    detail = (await preBackup(h, owner, legacyId)).body as MigrationDetail
    expect(detail.canApprove).toBe(true)
    const thirdBackup = detail.migration.preMigrationBackup!
    expect(thirdBackup.runId).not.toBe(secondBackup.runId)
    const approvedLegacy = await approveMigration(h, owner, legacyId, 'legacy-freshness-key')
    expect(approvedLegacy.status, JSON.stringify(approvedLegacy.body)).toBe(200)
    expect(approvedLegacy.body.report!.cutover.preMigrationBackup!.runId).toBe(thirdBackup.runId)

    // ---- business data posting after the backup makes it stale; fresh backup passes ----
    const small = smallMigration('STALE')
    const created = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(created.status).toBe(200)
    const staleId = (created.body as MigrationDetail).migration.id
    const staleBackup = (await preBackup(h, owner, staleId)).body as MigrationDetail
    expect(staleBackup.canApprove).toBe(true)
    const staleRunId = staleBackup.migration.preMigrationBackup!.runId
    // A post-backup business master change (new product) changes the data stamp.
    const extra = await request(h.app).post('/api/products').set(authHeaders(owner)).send({
      skuCode: 'POST-BACKUP-BUSINESS', name: 'Post Backup Business Product', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', barcode: null,
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic post-backup business data' },
    })
    expect(extra.status, JSON.stringify(extra.body)).toBe(200)
    const stale = (await getMigration(h, owner, staleId)).body as MigrationDetail
    const staleIssue = stale.blockingIssues.find((item) => item.code === 'PRE_MIGRATION_BACKUP_STALE')
    expect(staleIssue, JSON.stringify(stale.blockingIssues)).toBeTruthy()
    expect(staleIssue!.details).toMatchObject({ reason: 'BUSINESS_DATA_CHANGED', backupRunId: staleRunId })
    expect(stale.migration.preMigrationBackup!.runId).toBe(staleRunId)
    expect(stale.canApprove).toBe(false)
    const staleApprove = await approveMigration(h, owner, staleId, 'stale-key')
    expect(staleApprove.status).toBe(409)
    expect(staleApprove.body.error.code).toBe('MIGRATION_NOT_READY')
    expect(staleApprove.body.error.details.blockingIssues.some((item: { code: string }) => item.code === 'PRE_MIGRATION_BACKUP_STALE')).toBe(true)
    expect(countWhere(h, 'products', "sku_code = 'MIG-STALE-SKU'")).toBe(0)
    expect(count(h, 'lots')).toBe(16)
    const fresh = (await preBackup(h, owner, staleId)).body as MigrationDetail
    expect(fresh.canApprove).toBe(true)
    expect(fresh.migration.preMigrationBackup!.runId).not.toBe(staleRunId)
    expect(fresh.migration.preMigrationBackup!.dataStamp).not.toBe(staleBackup.migration.preMigrationBackup!.dataStamp)
    const approvedStale = await approveMigration(h, owner, staleId, 'stale-key')
    expect(approvedStale.status, JSON.stringify(approvedStale.body)).toBe(200)
    expect(approvedStale.body.report!.cutover.preMigrationBackup!.runId).toBe(fresh.migration.preMigrationBackup!.runId)
    expect(countWhere(h, 'products', "sku_code = 'MIG-STALE-SKU'")).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'migration.approved' AND entity_id = ?", staleId)).toBe(1)
  })
})

describe('ON-03 approved-row immutability and stored-report replay', () => {
  it('aborts direct SQL UPDATE/DELETE on approved migration runs, permits staged edits, and replays the stored report without re-checking a deleted backup archive', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)
    const small = smallMigration('IMM')
    const created = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(created.status).toBe(200)
    const id = (created.body as MigrationDetail).migration.id

    // Staged rows remain editable and the approval trigger must not fire before approval.
    expect((await patchReconciliation(h, stock, id, { expected: { customerDuesPaise: 0 } })).status).toBe(200)
    expect((await preBackup(h, owner, id)).status).toBe(200)
    const approved = await approveMigration(h, owner, id, 'imm-key')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    const storedReport = one<{ report_json: string; status: string }>(h, 'SELECT report_json, status FROM migration_runs WHERE id = ?', id)
    expect(storedReport.status).toBe('approved')
    const approvedAuditId = JSON.parse(storedReport.report_json).cutover.migrationAuditEventId
    expect(approvedAuditId).toBe(approved.body.report!.cutover.migrationAuditEventId)
    expect(countWhere(h, 'audit_events', "action = 'migration.approved' AND entity_id = ?", id)).toBe(1)
    expect(one(h, 'SELECT id FROM audit_events WHERE id = ?', approvedAuditId)).toEqual({ id: approvedAuditId })
    // The migration approval audit's after payload carries the final report details; the stored report has the audit id filled in.
    const after = JSON.parse(one<{ after_json: string }>(h, 'SELECT after_json FROM audit_events WHERE id = ?', approvedAuditId).after_json)
    expect(after.status).toBe('approved')
    expect(after.report.cutover.approvedAt).toBe(approved.body.migration.approvedAt)
    expect(after.report.cutover.migrationAuditEventId).toBeNull() // its own id is filled into the stored report, not its own after payload
    expect(after.preMigrationBackup.runId).toBe(approved.body.report!.cutover.preMigrationBackup!.runId)
    // DB triggers exist.
    expect(one(h, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'migration_runs_approved_no_update'")).toBeTruthy()
    expect(one(h, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'migration_runs_approved_no_delete'")).toBeTruthy()
    // Direct SQL updates/deletes of the approved run/report abort atomically; stored report bytes unchanged.
    expect(() => h.db.prepare("UPDATE migration_runs SET report_json = '{}' WHERE id = ?").run(id)).toThrowError(/MIGRATION_RUN_IMMUTABLE/)
    expect(() => h.db.prepare("UPDATE migration_runs SET status = 'staged' WHERE id = ?").run(id)).toThrowError(/MIGRATION_RUN_IMMUTABLE/)
    expect(() => h.db.prepare("UPDATE migration_runs SET pre_backup_json = NULL WHERE id = ?").run(id)).toThrowError(/MIGRATION_RUN_IMMUTABLE/)
    expect(() => h.db.prepare('DELETE FROM migration_runs WHERE id = ?').run(id)).toThrowError(/MIGRATION_RUN_IMMUTABLE/)
    expect(one<{ report_json: string }>(h, 'SELECT report_json FROM migration_runs WHERE id = ?', id).report_json).toBe(storedReport.report_json)

    // Same-key replay does not re-require the backup archive (approved run): delete it and still replay the stored report bytes.
    const backupPath = JSON.parse(storedReport.report_json).cutover.preMigrationBackup.archivePath as string
    rmSync(backupPath, { force: true })
    const before = { products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events') }
    const replay = await approveMigration(h, owner, id, 'imm-key')
    expect(replay.status, JSON.stringify(replay.body)).toBe(200)
    expect(replay.body.report).toEqual(approved.body.report)
    expect(JSON.stringify(replay.body.report)).toBe(storedReport.report_json)
    expect({ products: count(h, 'products'), lots: count(h, 'lots'), movements: count(h, 'stock_movements'), ledger: count(h, 'ledger_entries'), audit: count(h, 'audit_events') }).toEqual(before)
    // Approved GET/CSV still serve the stored report even with the archive removed (no recompute/rewrite).
    const getAfter = (await getMigration(h, owner, id)).body as MigrationDetail
    expect(getAfter.canApprove).toBe(false)
    expect(issueCodes(getAfter)).toEqual([])
    expect(getAfter.report).toEqual(approved.body.report)
    // A different key is MIGRATION_ALREADY_APPROVED, not a backup-invalid error.
    const different = await approveMigration(h, owner, id, 'imm-other-key')
    expect(different.status).toBe(409)
    expect(different.body.error.code).toBe('MIGRATION_ALREADY_APPROVED')
  })
})

describe('ON-03 backup/restore round-trip with an approved migration', () => {
  it('preserves the approved migration row, report, immutability trigger and duplicate-source index across a post-approval backup/restore', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)
    const small = smallMigration('RST')
    const created = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(created.status, JSON.stringify(created.body)).toBe(200)
    const id = (created.body as MigrationDetail).migration.id
    const batchId = (created.body as MigrationDetail).migration.importBatchId
    expect((await preBackup(h, owner, id)).status).toBe(200)
    const approved = await approveMigration(h, owner, id, 'rst-key')
    expect(approved.status, JSON.stringify(approved.body)).toBe(200)
    const storedReport = one<{ report_json: string; status: string; source_fingerprint: string }>(h, 'SELECT report_json, status, source_fingerprint FROM migration_runs WHERE id = ?', id)
    const approvedAt = approved.body.migration.approvedAt

    // Take a post-approval backup (contains the approved migration row, report, approved batch + pre-migration backup metadata).
    const postBackup = await request(h.app).post('/api/backups').set(authHeaders(owner)).send({})
    expect(postBackup.status, JSON.stringify(postBackup.body)).toBe(200)
    const archivePath = postBackup.body.archivePath as string
    expect(existsSync(archivePath)).toBe(true)
    // Dirty data after the backup proves the restore actually replaces the DB.
    const dirty = await request(h.app).post('/api/products').set(authHeaders(owner)).send({
      skuCode: 'POST-APPROVAL-DIRTY', name: 'Post-Approval Dirty Product', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', barcode: null,
      rule: { hsn: '30049099', gstRateBp: 1200, schedule: 'otc', classificationVerified: true, source: 'synthetic post-approval dirty row' },
    })
    expect(dirty.status, JSON.stringify(dirty.body)).toBe(200)
    expect(countWhere(h, 'products', "sku_code = 'POST-APPROVAL-DIRTY'")).toBe(1)

    // Existing local restore workflow: preflight → activate → restart apply.
    const preflight = await request(h.app).post('/api/restore/preflight').set(authHeaders(owner)).send({ archivePath, passphrase: BACKUP_PASS })
    expect(preflight.status, JSON.stringify(preflight.body)).toBe(200)
    const activated = await request(h.app).post('/api/restore/activate').set(authHeaders(owner)).send({ archivePath, passphrase: BACKUP_PASS, preflightToken: preflight.body.token, confirmation: 'RESTORE' })
    expect(activated.status, JSON.stringify(activated.body)).toBe(200)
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
    const stock2 = await login(app2, ...DEMO.stock)

    // Dirty row gone; approved migration + report + batch survive byte-for-byte; schema/index/triggers survive restore.
    expect(countWhere(rh, 'products', "sku_code = 'POST-APPROVAL-DIRTY'")).toBe(0)
    const restoredRun = one<{ status: string; report_json: string; source_fingerprint: string; approved_at: string | null }>(rh, 'SELECT status, report_json, source_fingerprint, approved_at FROM migration_runs WHERE id = ?', id)
    expect(restoredRun.status).toBe('approved')
    expect(restoredRun.report_json).toBe(storedReport.report_json)
    expect(restoredRun.source_fingerprint).toBe(storedReport.source_fingerprint)
    expect(restoredRun.approved_at).toBe(approvedAt)
    expect(one(rh, 'SELECT status FROM import_batches WHERE id = ?', batchId)).toEqual({ status: 'approved' })
    expect(one(rh, "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'uq_migration_runs_approved_fingerprint'")).toBeTruthy()
    expect(one(rh, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'migration_runs_approved_no_update'")).toBeTruthy()
    expect(one(rh, "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'migration_runs_approved_no_delete'")).toBeTruthy()
    expect(() => restoredDb.prepare("UPDATE migration_runs SET report_json = '{}' WHERE id = ?").run(id)).toThrowError(/MIGRATION_RUN_IMMUTABLE/)
    const reportAfter = await request(app2).get(`/api/migrations/${id}/report`).set(authHeaders(owner2))
    expect(reportAfter.status).toBe(200)
    expect(reportAfter.body.report).toEqual(approved.body.report)
    // Duplicate-source guard still holds after restore: re-uploading the same bytes is rejected against the restored approved row.
    const duplicate = await request(app2).post('/api/migrations').set(authHeaders(stock2)).send({ files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(duplicate.status, JSON.stringify(duplicate.body)).toBe(409)
    expect(duplicate.body.error.code).toBe('DUPLICATE_SOURCE_DOCUMENT')
    expect(duplicate.body.error.details.approvedMigrationId).toBe(id)
    // And a fresh different migration can still be staged after the restore.
    const other = smallMigration('RST2')
    const next = await request(app2).post('/api/migrations').set(authHeaders(stock2)).send({ files: other.files, asOfDate: '2026-12-22', expected: other.expected })
    expect(next.status, JSON.stringify(next.body)).toBe(200)
    expect(next.body.migration.status).toBe('staged')
  })
})

describe('ON-03 approval concurrency and database uniqueness backstop', () => {
  it('serialises concurrent approvals: exactly one cutover wins, the other gets MIGRATION_ALREADY_APPROVED, and the partial unique index backs the source fingerprint', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    await configureBackup(h, owner)

    // Two different keys racing on the same staged migration: one 200, one MIGRATION_ALREADY_APPROVED; exactly one set of rows/report/audit.
    const small = smallMigration('RACE')
    const created = await createMigration(h, stock, { files: small.files, asOfDate: '2026-12-22', expected: small.expected })
    expect(created.status).toBe(200)
    const id = (created.body as MigrationDetail).migration.id
    expect((await preBackup(h, owner, id)).status).toBe(200)
    const [first, second] = await Promise.all([approveMigration(h, owner, id, 'race-key-a'), approveMigration(h, owner, id, 'race-key-b')])
    const statuses = [first.status, second.status].sort((a, b) => a - b)
    expect(statuses).toEqual([200, 409])
    const winner = first.status === 200 ? first : second
    const loser = first.status === 409 ? first : second
    expect(winner.body.migration.status).toBe('approved')
    expect(loser.body.error.code).toBe('MIGRATION_ALREADY_APPROVED')
    expect(loser.body.error.details.migrationId).toBe(id)
    expect(countWhere(h, 'migration_runs', 'id = ?', id)).toBe(1)
    expect(countWhere(h, 'import_batches', "status = 'approved' AND id = ?", winner.body.migration.importBatchId)).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'migration.approved' AND entity_id = ?", id)).toBe(1)
    expect(countWhere(h, 'audit_events', "action = 'import.approved'")).toBe(1)
    expect(countWhere(h, 'products', "sku_code = 'MIG-RACE-SKU'")).toBe(1)
    expect(countWhere(h, 'lots', "batch_no = 'RACE-B1'")).toBe(1)
    // Same-key concurrent replay: both succeed with the same stored report, still no extra rows/audit.
    const sameKey = await Promise.all([approveMigration(h, owner, id, 'race-key-a'), approveMigration(h, owner, id, 'race-key-a')])
    expect(sameKey.map((response) => response.status)).toEqual([200, 200])
    expect(sameKey[0].body.report.cutover.migrationAuditEventId).toBe(winner.body.report.cutover.migrationAuditEventId)
    expect(sameKey[1].body.report).toEqual(sameKey[0].body.report)
    expect(countWhere(h, 'audit_events', "action = 'migration.approved' AND entity_id = ?", id)).toBe(1)

    // Partial unique index backstop: a raw second approved migration row for the same store+fingerprint is rejected by SQLite.
    const otherBatch = await request(h.app).post('/api/imports').set(authHeaders(stock)).send({ files: [canonicalFile('products', [{ sourceId: 'RACE-OTHER', skuCode: 'RACE-OTHER-SKU', name: 'Race Other Product', packSizeBase: 10, packLabel: 'Strip of 10 tablets', baseUnitLabel: 'tablet', hsn: '30049099', gstRateBp: '12', schedule: 'otc', classificationVerified: 'Yes', classificationSource: 'synthetic race batch' }])] })
    expect(otherBatch.status).toBe(200)
    const ts = new Date().toISOString()
    expect(() =>
      h.db
        .prepare(
          `INSERT INTO migration_runs(id, store_id, import_batch_id, status, preset_id, preset_name, source_label, as_of_date, source_fingerprint, files_json, expected_json, notes, created_by, created_at, updated_at, approved_by, approved_at, report_json)
           VALUES (?, ?, ?, 'approved', NULL, 'Raw duplicate', NULL, '2026-12-22', ?, '[]', '{}', NULL, 'raw-test', ?, ?, 'raw-test', ?, '{}')`,
        )
        .run(newId(), (winner.body.migration as { storeId?: string }).storeId ?? (JSON.parse(one<{ report_json: string }>(h, 'SELECT report_json FROM migration_runs WHERE id = ?', id).report_json).storeId as string), otherBatch.body.batch.id, winner.body.migration.sourceFingerprint, ts, ts, ts),
    ).toThrowError(/UNIQUE constraint failed|uq_migration_runs_approved_fingerprint|migration_runs\.store_id, migration_runs\.source_fingerprint|migration_runs\.store_id, migration_runs\.source_fingerprint/i)
    expect(countWhere(h, 'migration_runs', "preset_name = 'Raw duplicate'")).toBe(0)
    expect(countWhere(h, 'migration_runs', "status = 'approved'")).toBe(1)
  })
})
