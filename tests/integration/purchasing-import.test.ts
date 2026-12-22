import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import * as XLSX from 'xlsx'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { sha256Hex } from '../../src/server/db'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function setup(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  return h
}

function storeIdOf(h: TestHarness): string {
  return (h.db.prepare('SELECT id FROM stores LIMIT 1').get() as { id: string }).id
}

function supplierIdOf(h: TestHarness, code: string): string {
  return (h.db.prepare('SELECT id FROM suppliers WHERE store_id = ? AND code = ?').get(storeIdOf(h), code) as { id: string }).id
}

function productIdOf(h: TestHarness, sku: string): string {
  return (h.db.prepare('SELECT id FROM products WHERE store_id = ? AND sku_code = ?').get(storeIdOf(h), sku) as { id: string }).id
}

function count(h: TestHarness, sql: string, ...params: unknown[]): number {
  return Number((h.db.prepare(sql).get(...(params as never[])) as { c: number }).c)
}

function addSupplierMapping(h: TestHarness, supplierCode: string, supplierCodeOnBill: string, supplierName: string | null, sku: string, unitCode = 'pack'): void {
  const ts = new Date().toISOString()
  h.db
    .prepare(
      `INSERT INTO supplier_products(id, store_id, supplier_id, supplier_code, supplier_name, product_id, unit_code, pack_description, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(`map-${supplierCode}-${supplierCodeOnBill}-${sku}`, storeIdOf(h), supplierIdOf(h, supplierCode), supplierCodeOnBill, supplierName, productIdOf(h, sku), unitCode, null, ts, ts)
}

function addAlias(h: TestHarness, alias: string, sku: string, kind = 'supplier_code'): void {
  h.db
    .prepare('INSERT INTO product_aliases(id, store_id, product_id, alias, kind, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`alias-${alias}-${sku}`, storeIdOf(h), productIdOf(h, sku), alias, kind, new Date().toISOString())
}

function toCsv(rows: unknown[][]): Buffer {
  const body = rows
    .map((row) =>
      row
        .map((value) => {
          const s = String(value ?? '')
          return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
        })
        .join(','),
    )
    .join('\r\n')
  return Buffer.from(`${body}\r\n`, 'utf8')
}

function toXlsx(rows: unknown[][]): Buffer {
  const wb = XLSX.utils.book_new()
  const ws = XLSX.utils.aoa_to_sheet(rows)
  XLSX.utils.book_append_sheet(wb, ws, 'Invoice')
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer
}

function preview(h: TestHarness, session: Awaited<ReturnType<typeof login>>, body: Record<string, unknown>) {
  return request(h.app).post('/api/purchases/import-preview').set(authHeaders(session)).send(body)
}

function b64(buf: Buffer): string {
  return buf.toString('base64')
}

const CSV_HEADER = ['Product', 'SupplierCode', 'Batch', 'Expiry', 'Qty', 'Free', 'PTR', 'MRP', 'Tax%', 'HSN', 'Discount', 'Total', 'Unit']

describe('PUR-03 CSV import preview: column detection, supplier mappings/aliases and review queue', () => {
  it('maps known supplier codes/aliases, flags unknown/ambiguous/malformed rows, preserves row evidence and never posts', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const supplier1 = supplierIdOf(h, 'SUP-01')
    addSupplierMapping(h, 'SUP-01', 'DP500', 'Demo Para 500', 'DEMO-PARA-500')
    addAlias(h, 'Vit-C 500', 'DEMO-VITC-500')
    // Same alias mapped to two products → ambiguous, never guessed.
    addAlias(h, 'Shared Alias', 'DEMO-PARA-500', 'name')
    addAlias(h, 'Shared Alias', 'DEMO-PARA-650', 'name')

    const csv = toCsv([
      CSV_HEADER,
      ['Demo Para 500', 'DP500', 'IMP-A', '02/2027', '10', '2', '60.00', '80.00', '0', '30049099', '0', '600.00', 'pack'],
      ['Vit-C 500', '', 'IMP-B', '10/2027', '5', '0', '35.00', '42.00', '12', '30049099', '0', '196.00', 'pack'],
      ['Mystery Tonic 100ml', '', 'IMP-C', '12/2027', '2', '0', '50.00', '75.00', '12', '', '0', '112.00', ''],
      ['Demo Para 500', '', 'IMP-D', 'bad-date', '1', '0', '60.00', '80.00', '0', '', '0', '', 'pack'],
      ['Shared Alias', '', 'IMP-E', '12/2027', '1', '0', '10.00', '20.00', '0', '', '0', '10.00', 'pack'],
      ['Grand Total', '', '', '', '', '', '', '', '', '', '', '978.00', ''],
    ])
    const contentHash = sha256Hex(csv)

    const before = {
      purchases: count(h, 'SELECT COUNT(*) AS c FROM purchases'),
      lots: count(h, 'SELECT COUNT(*) AS c FROM lots'),
      movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements'),
      ledger: count(h, 'SELECT COUNT(*) AS c FROM ledger_entries'),
    }

    const res = await preview(h, owner, {
      supplierId: supplier1,
      filename: 'demo-distributors-june.csv',
      contentBase64: b64(csv),
      invoiceNo: 'IMP/2026/001',
      invoiceDate: '2026-12-22',
    })
    expect(res.status).toBe(200)
    expect(res.body.noPosting).toBe(true)
    expect(res.body.format).toBe('csv')
    expect(res.body.contentHash).toBe(contentHash)
    expect(res.body.supplier).toMatchObject({ id: supplier1, code: 'SUP-01', name: 'Demo Distributors', active: true })
    expect(res.body.header).toMatchObject({ invoiceNo: 'IMP/2026/001', invoiceDate: '2026-12-22', declaredTotalPaise: 97800 })
    expect(res.body.mappingSource).toBe('auto-detect')
    expect(res.body.columns).toMatchObject({ product: 'Product', batchNo: 'Batch', expiryDate: 'Expiry', qtyUnits: 'Qty', ptrPaise: 'PTR', mrpPaise: 'MRP' })
    expect(res.body.counts).toMatchObject({ total: 5, matched: 2, ambiguous: 1, unmatched: 1, error: 1 })
    expect(res.body.duplicates).toEqual({ posted: [], drafts: [] })
    expect(res.body.canImport).toBe(true)

    const [matched1, matched2, unmatched, badRow, ambiguous] = res.body.rows
    expect(matched1.outcome).toBe('matched')
    expect(matched1.productId).toBe(productIdOf(h, 'DEMO-PARA-500'))
    expect(matched1.matchedBy).toBe('supplier_product')
    expect(matched1.line).toMatchObject({
      productId: productIdOf(h, 'DEMO-PARA-500'),
      batchNo: 'IMP-A',
      expiryDate: '2027-02-28',
      expiryPrecision: 'month',
      qtyUnits: 10,
      freeUnits: 2,
      unitCode: 'pack',
      ptrPaise: 6000,
      mrpPaise: 8000,
      taxRateBp: 0,
      hsn: '30049099',
      discountPaise: 0,
    })
    // Source row evidence is retained on the line (sheet row, raw cell values, positions).
    expect(matched1.line.sourceRowJson.rowNo).toBe(1)
    expect(matched1.line.sourceRowJson.sheetRow).toBe(2)
    expect(matched1.line.sourceRowJson.raw).toMatchObject({ product: 'Demo Para 500', batchNo: 'IMP-A', ptrPaise: '60.00', sheetRow: 2 })
    expect(matched2.outcome).toBe('matched')
    expect(matched2.matchedBy).toMatch(/^product_alias_/)
    expect(matched2.productId).toBe(productIdOf(h, 'DEMO-VITC-500'))
    expect(matched2.line).toMatchObject({ ptrPaise: 3500, mrpPaise: 4200, taxRateBp: 1200, qtyUnits: 5, freeUnits: 0 })

    expect(unmatched.outcome).toBe('unmatched')
    expect(unmatched.productId).toBeNull()
    expect(unmatched.issues.map((i: { code: string }) => i.code)).toContain('PRODUCT_UNMATCHED')
    expect(unmatched.line).toMatchObject({ productId: null, productNameText: 'Mystery Tonic 100ml', ptrPaise: 5000 })
    expect(badRow.outcome).toBe('error')
    expect(badRow.issues.map((i: { code: string }) => i.code)).toContain('INVALID_EXPIRY')
    expect(badRow.productId).toBe(productIdOf(h, 'DEMO-PARA-500'))
    expect(ambiguous.outcome).toBe('ambiguous')
    expect(ambiguous.productId).toBeNull()
    expect(ambiguous.candidates).toHaveLength(2)
    expect(ambiguous.issues.map((i: { code: string }) => i.code)).toContain('PRODUCT_AMBIGUOUS')
    expect(res.body.issues.map((i: { code: string }) => i.code)).toEqual(expect.arrayContaining(['PRODUCT_UNMATCHED', 'INVALID_EXPIRY', 'PRODUCT_AMBIGUOUS']))

    // Suggested draft keeps every row (unmatched/ambiguous remain review lines).
    expect(res.body.suggestedDraft.lines).toHaveLength(5)
    expect(res.body.suggestedDraft).toMatchObject({
      supplierId: supplier1,
      invoiceNo: 'IMP/2026/001',
      paymentMode: 'credit',
      source: 'csv_import',
      sourceFingerprint: contentHash,
      sourceFilename: 'demo-distributors-june.csv',
      declaredTotalPaise: 97800,
    })
    expect(res.body.suggestedDraft.lines[2].productId).toBeNull()

    // Preview is read-only: no purchase, lot, movement or ledger row was written.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(before.ledger)

    // Preview → normal POST /api/purchases keeps source evidence + fingerprint and
    // stays blocked by the review lines until they are corrected.
    const draft = await request(h.app).post('/api/purchases').set(authHeaders(owner)).send(res.body.suggestedDraft)
    expect(draft.status).toBe(200)
    expect(draft.body.purchase).toMatchObject({
      source: 'csv_import',
      source_filename: 'demo-distributors-june.csv',
      source_fingerprint: contentHash,
      declared_total_paise: 97800,
      status: 'draft',
    })
    expect(draft.body.lines).toHaveLength(5)
    expect(draft.body.lines[0].sourceEvidence).toMatchObject({ rowNo: 1, sheetRow: 2 })
    expect(draft.body.validation.valid).toBe(false)
    const draftCodes = draft.body.validation.errors.map((e: { code: string }) => e.code)
    expect(draftCodes).toEqual(expect.arrayContaining(['PRODUCT_UNMATCHED', 'EXPIRY_REQUIRED']))
    expect(draft.body.lines[2].validationErrors.map((e: { code: string }) => e.code)).toContain('PRODUCT_UNMATCHED')
    expect(draft.body.lines[3].validationErrors.map((e: { code: string }) => e.code)).toContain('EXPIRY_REQUIRED')
    expect(draft.body.lines[4].validationErrors.map((e: { code: string }) => e.code)).toContain('PRODUCT_UNMATCHED')
    // Posting the blocked import draft cannot touch stock.
    const blocked = await request(h.app).post(`/api/purchases/${draft.body.purchase.id}/post`).set(authHeaders(owner)).send({ idempotencyKey: 'import-blocked' })
    expect(blocked.status).toBe(400)
    expect(blocked.body.error.code).toBe('PURCHASE_INVALID')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)

    // The corrected rows need valid product/unit pairs; simplest is a clean, fully
    // matched replacement set that keeps the same header/source fields. This also
    // proves the source fingerprint survives correction.
    const fixed = await request(h.app)
      .patch(`/api/purchases/${draft.body.purchase.id}`)
      .set(authHeaders(owner))
      .send({
        lines: [
          { productId: productIdOf(h, 'DEMO-PARA-500'), batchNo: 'IMP-A', expiryDate: '2027-02-28', expiryPrecision: 'month', qtyUnits: 10, freeUnits: 2, unitCode: 'pack', ptrPaise: 6000, mrpPaise: 8000, taxRateBp: 0 },
          { productId: productIdOf(h, 'DEMO-VITC-500'), batchNo: 'IMP-B', expiryDate: '2027-10-31', expiryPrecision: 'month', qtyUnits: 5, freeUnits: 0, unitCode: 'pack', ptrPaise: 3500, mrpPaise: 4200, taxRateBp: 1200 },
        ],
        declaredTotalPaise: 79600,
      })
    expect(fixed.body.validation.valid).toBe(true)
    expect(fixed.body.purchase.source_fingerprint).toBe(contentHash)
    const posted = await request(h.app).post(`/api/purchases/${draft.body.purchase.id}/post`).set(authHeaders(owner)).send({ idempotencyKey: 'import-post' })
    expect(posted.status).toBe(200)
    expect(posted.body.purchase.status).toBe('posted')
    expect(posted.body.purchase.source).toBe('csv_import')
    expect(posted.body.purchase.source_fingerprint).toBe(contentHash)
    expect(posted.body.lots).toHaveLength(2)
    expect(count(h, "SELECT COALESCE(SUM(qty_delta),0) AS c FROM stock_movements WHERE product_id = ? AND state = 'saleable'", productIdOf(h, 'DEMO-PARA-500'))).toBeGreaterThanOrEqual(120)
  }, 60000)
})

describe('PUR-03 duplicate detection on re-import with a renamed file', () => {
  it('prefills a clean draft, posts it, then flags the same content/invoice as a duplicate even after renaming', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    addSupplierMapping(h, 'SUP-01', 'DP500', 'Demo Para 500', 'DEMO-PARA-500')
    addAlias(h, 'Vit-C 500', 'DEMO-VITC-500')
    const csv = toCsv([
      CSV_HEADER,
      ['Demo Para 500', 'DP500', 'DUP-A', '02/2027', '10', '2', '60.00', '80.00', '0', '30049099', '0', '600.00', 'pack'],
      ['Vit-C 500', '', 'DUP-B', '10/2027', '5', '0', '35.00', '42.00', '12', '30049099', '0', '196.00', 'pack'],
      ['Grand Total', '', '', '', '', '', '', '', '', '', '', '796.00', ''],
    ])
    const contentHash = sha256Hex(csv)

    const first = await preview(h, owner, { supplierId: supplierIdOf(h, 'SUP-01'), filename: 'june-bill.csv', contentBase64: b64(csv), invoiceNo: 'IMP-2026-0100', invoiceDate: '2026-12-22' })
    expect(first.status).toBe(200)
    expect(first.body.counts).toMatchObject({ total: 2, matched: 2, blocked: 0 })
    expect(first.body.canImport).toBe(true)
    expect(first.body.suggestedDraft.sourceFingerprint).toBe(contentHash)
    expect(first.body.suggestedDraft.declaredTotalPaise).toBe(79600)

    const draft = await request(h.app).post('/api/purchases').set(authHeaders(owner)).send(first.body.suggestedDraft)
    expect(draft.body.validation.valid).toBe(true)
    const posted = await request(h.app).post(`/api/purchases/${draft.body.purchase.id}/post`).set(authHeaders(owner)).send({ idempotencyKey: 'import-clean-post' })
    expect(posted.status).toBe(200)
    expect(posted.body.lots).toHaveLength(2)
    // 10+2 packs = 120 base; 5 packs = 50 base.
    expect(posted.body.lots.map((l: { received_base_qty: number }) => l.received_base_qty).sort((a: number, b: number) => a - b)).toEqual([50, 120])
    expect(posted.body.lots.find((l: { received_base_qty: number }) => l.received_base_qty === 120).landed_cost_micros).toBe(500000000)

    // Re-import the SAME bytes from a renamed file with a different invoice number:
    // duplicate is identified before committing (content fingerprint), so the
    // suggested draft cannot post duplicate stock.
    const renamed = await preview(h, owner, {
      supplierId: supplierIdOf(h, 'SUP-01'),
      filename: 'totally-different-name.xlsx.csv',
      contentBase64: b64(csv),
      invoiceNo: 'RENAMED-0001',
      invoiceDate: '2026-12-22',
    })
    expect(renamed.status).toBe(200)
    expect(renamed.body.contentHash).toBe(contentHash)
    expect(renamed.body.duplicates.posted).toHaveLength(1)
    expect(renamed.body.duplicates.posted[0].id).toBe(draft.body.purchase.id)
    expect(renamed.body.issues.map((i: { code: string }) => i.code)).toContain('DUPLICATE_PURCHASE')
    expect(renamed.body.canImport).toBe(false)
    expect(renamed.body.suggestedDraft.invoiceNo).toBe('RENAMED-0001')
    expect(renamed.body.suggestedDraft.sourceFingerprint).toBe(contentHash)

    const dupDraft = await request(h.app).post('/api/purchases').set(authHeaders(owner)).send(renamed.body.suggestedDraft)
    expect(dupDraft.status).toBe(200)
    expect(dupDraft.body.validation.duplicates.posted).toHaveLength(1)
    expect(dupDraft.body.validation.duplicates.posted[0].matchedOn).toBe('fingerprint')
    const beforeStock = count(h, 'SELECT COUNT(*) AS c FROM stock_movements')
    const beforeLots = count(h, 'SELECT COUNT(*) AS c FROM lots')
    const dupPost = await request(h.app).post(`/api/purchases/${dupDraft.body.purchase.id}/post`).set(authHeaders(owner)).send({ idempotencyKey: 'import-dup-post' })
    expect(dupPost.status).toBe(409)
    expect(dupPost.body.error.code).toBe('DUPLICATE_PURCHASE')
    expect(dupPost.body.error.details.matchedOn).toBe('fingerprint')
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(beforeStock)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(beforeLots)

    // The content fingerprint is store-wide (unique posted source fingerprint), so
    // the same file assigned to another supplier is still flagged as a duplicate.
    const otherSupplier = await preview(h, owner, {
      supplierId: supplierIdOf(h, 'SUP-02'),
      filename: 'june-bill.csv',
      contentBase64: b64(csv),
      invoiceNo: 'IMP-2026-0100',
      invoiceDate: '2026-12-22',
    })
    expect(otherSupplier.body.duplicates.posted).toHaveLength(1)
    expect(otherSupplier.body.issues.map((i: { code: string }) => i.code)).toContain('DUPLICATE_PURCHASE')
    expect(otherSupplier.body.canImport).toBe(false)
  })
})

describe('PUR-03 XLSX import with custom column mapping and saved supplier template', () => {
  it('maps unknown column headers, auto-detects supplier/invoice metadata, saves and reuses a supplier template', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const supplier2 = supplierIdOf(h, 'SUP-02')
    addSupplierMapping(h, 'SUP-02', 'AZ250', 'Demo Azith 250', 'DEMO-AZITH-250')
    addSupplierMapping(h, 'SUP-02', 'DP650', 'Demo Para 650', 'DEMO-PARA-650')

    const xlsx = toXlsx([
      ['TAX INVOICE', '', '', '', '', '', '', '', '', ''],
      ['Supplier', 'Sample Pharma Agencies', '', '', '', '', '', '', '', ''],
      ['Bill No', 'SP-7700', '', '', '', '', '', '', '', ''],
      ['Bill Date', '20-12-2026', '', '', '', '', '', '', '', ''],
      [],
      ['Our Ref', 'Description', 'Lot', 'Use By', 'Billed Qty', 'Free Qty', 'Rate Rs', 'MRP Rs', 'GST %', 'Line Amt'],
      ['AZ250', 'Demo Azith 250', 'AZB-1', '05/2027', 4, 1, '120.00', '180.00', '12', '537.60'],
      ['DP650', 'Demo Para 650', 'DPB-1', '18/06/2027', 6, 0, '30.00', '36.00', '12', '201.60'],
      ['Grand Total', '', '', '', '', '', '', '', '', '739.20'],
    ])
    const contentHash = sha256Hex(xlsx)
    const mapping = { batchNo: 'Lot', expiryDate: 'Use By', ptrPaise: 'Rate Rs', lineTotalPaise: 'Line Amt' }

    // Without a mapping the custom headers are not automatically understood (recoverable 422).
    const unmapped = await preview(h, owner, { filename: 'sample-pharma-june.xlsx', contentBase64: b64(xlsx) })
    expect(unmapped.status).toBe(422)
    expect(unmapped.body.error.code).toBe('IMPORT_HEADERS_UNRECOGNIZED')
    expect(unmapped.body.error.details.missingColumns).toEqual(expect.arrayContaining(['batchNo', 'expiryDate']))
    expect(unmapped.body.error.details.detectedColumns).toMatchObject({ product: 'Description', qtyUnits: 'Billed Qty', freeUnits: 'Free Qty', mrpPaise: 'MRP Rs', taxRateBp: 'GST %' })

    // Supply the mapping and save it as a per-supplier template. Supplier is
    // auto-detected from the sheet's Supplier row; invoice fields from Bill No/Bill Date/Grand Total.
    const mapped = await preview(h, owner, {
      filename: 'sample-pharma-june.xlsx',
      contentBase64: b64(xlsx),
      mapping,
      saveTemplate: true,
    })
    expect(mapped.status).toBe(200)
    expect(mapped.body.format).toBe('xlsx')
    expect(mapped.body.contentHash).toBe(contentHash)
    expect(mapped.body.mappingSource).toBe('request')
    expect(mapped.body.supplier).toMatchObject({ id: supplier2, code: 'SUP-02', name: 'Sample Pharma Agencies' })
    expect(mapped.body.header).toMatchObject({ invoiceNo: 'SP-7700', invoiceDate: '2026-12-20', declaredTotalPaise: 73920, supplierName: 'Sample Pharma Agencies' })
    expect(mapped.body.counts).toMatchObject({ total: 2, matched: 2, blocked: 0 })
    expect(mapped.body.rows[0]).toMatchObject({ outcome: 'matched', productId: productIdOf(h, 'DEMO-AZITH-250') })
    expect(mapped.body.rows[0].line).toMatchObject({
      expiryDate: '2027-05-31',
      expiryPrecision: 'month',
      qtyUnits: 4,
      freeUnits: 1,
      unitCode: 'pack',
      ptrPaise: 12000,
      mrpPaise: 18000,
      taxRateBp: 1200,
      discountPaise: 0,
    })
    expect(mapped.body.rows[1].line).toMatchObject({ expiryDate: '2027-06-18', expiryPrecision: 'day', ptrPaise: 3000, mrpPaise: 3600 })
    expect(mapped.body.suggestedDraft).toMatchObject({
      supplierId: supplier2,
      invoiceNo: 'SP-7700',
      invoiceDate: '2026-12-20',
      declaredTotalPaise: 73920,
      source: 'xlsx_import',
      sourceFingerprint: contentHash,
      sourceFilename: 'sample-pharma-june.xlsx',
    })
    // Template + audit persisted to store settings.
    const savedTemplate = h.db.prepare('SELECT value_json FROM store_settings WHERE store_id = ? AND key = ?').get(storeIdOf(h), `purchase.import.template.${supplier2}`) as { value_json: string }
    expect(JSON.parse(savedTemplate.value_json)).toMatchObject(mapping)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'purchase.import.template.saved'")).toBe(1)

    // Re-preview with NO mapping, NO supplierId and NO invoice overrides: supplier
    // and header are auto-detected and the saved supplier template is reused.
    const reused = await preview(h, owner, { filename: 'sample-pharma-june-copy.xlsx', contentBase64: b64(xlsx) })
    expect(reused.status).toBe(200)
    expect(reused.body.mappingSource).toBe('supplier-template')
    expect(reused.body.supplier.id).toBe(supplier2)
    expect(reused.body.header.invoiceNo).toBe('SP-7700')
    expect(reused.body.counts).toMatchObject({ total: 2, matched: 2 })
    expect(reused.body.duplicates.posted).toHaveLength(0)

    // Stock clerk can import; cashier/accountant cannot; CSRF is required.
    expect((await preview(h, stock, { filename: 'sample-pharma-june-copy.xlsx', contentBase64: b64(xlsx) })).status).toBe(200)
    expect((await preview(h, await login(h.app, ...DEMO.cashier), { filename: 'sample-pharma-june-copy.xlsx', contentBase64: b64(xlsx) })).status).toBe(403)
    expect((await preview(h, await login(h.app, ...DEMO.accountant), { filename: 'sample-pharma-june-copy.xlsx', contentBase64: b64(xlsx) })).status).toBe(403)
    const noCsrf = await request(h.app).post('/api/purchases/import-preview').set('Cookie', owner.cookie).send({ filename: 'sample-pharma-june-copy.xlsx', contentBase64: b64(xlsx) })
    expect(noCsrf.status).toBe(403)

    // Draft from suggested payload validates and posts with source evidence.
    const draft = await request(h.app).post('/api/purchases').set(authHeaders(owner)).send(mapped.body.suggestedDraft)
    expect(draft.status).toBe(200)
    expect(draft.body.validation.valid).toBe(true)
    expect(draft.body.purchase).toMatchObject({ source: 'xlsx_import', source_filename: 'sample-pharma-june.xlsx', source_fingerprint: contentHash })
    expect(draft.body.lines[0].sourceEvidence).toMatchObject({ rowNo: 1, sheetRow: 7 })
    expect(draft.body.lines[0].sourceEvidence.raw).toMatchObject({ product: 'Demo Azith 250', ptrPaise: '120.00', lineTotalPaise: '537.60' })
    const posted = await request(h.app).post(`/api/purchases/${draft.body.purchase.id}/post`).set(authHeaders(owner)).send({ idempotencyKey: 'xlsx-post-1' })
    expect(posted.status).toBe(200)
    expect(posted.body.lots).toHaveLength(2)
    expect(posted.body.lots.map((l: { received_base_qty: number }) => l.received_base_qty).sort((a: number, b: number) => a - b)).toEqual([30, 60])
    // AZ250: 4 paid + 1 free packs ×6 = 30 base; taxable 4×12000=48000 → 48000e6/30 = 1600e6 micros.
    const azLot = posted.body.lots.find((l: { received_base_qty: number }) => l.received_base_qty === 30)
    expect(azLot.landed_cost_micros).toBe(1600000000)
    expect(azLot.expiry_date).toBe('2027-05-31')
    // Second preview now flags the invoice as already posted (same invoice identity).
    const afterPost = await preview(h, owner, { filename: 'sample-pharma-june-copy.xlsx', contentBase64: b64(xlsx) })
    expect(afterPost.body.duplicates.posted).toHaveLength(1)
    expect(afterPost.body.issues.map((i: { code: string }) => i.code)).toContain('DUPLICATE_PURCHASE')
    expect(afterPost.body.canImport).toBe(false)
  })

  it('returns recoverable 422/400 errors for malformed, empty, unsupported or headerless files without crashing or writing', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const before = {
      purchases: count(h, 'SELECT COUNT(*) AS c FROM purchases'),
      lots: count(h, 'SELECT COUNT(*) AS c FROM lots'),
      movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements'),
    }
    const corrupt = await preview(h, owner, { supplierId: supplierIdOf(h, 'SUP-01'), filename: 'corrupt.xlsx', contentBase64: b64(Buffer.from('PK\x03\x04garbagegarbagegarbage')) })
    expect(corrupt.status).toBe(422)
    expect(corrupt.body.error.code).toBe('MALFORMED_IMPORT_FILE')

    const blank = await preview(h, owner, { supplierId: supplierIdOf(h, 'SUP-01'), filename: 'blank.csv', contentBase64: b64(Buffer.from('   \r\n  ')) })
    expect(blank.status).toBe(422)
    expect(blank.body.error.code).toBe('MALFORMED_IMPORT_FILE')

    const unsupported = await preview(h, owner, { supplierId: supplierIdOf(h, 'SUP-01'), filename: 'bill.pdf', contentBase64: b64(Buffer.from('%PDF-1.4 synthetic')) })
    expect(unsupported.status).toBe(422)
    expect(unsupported.body.error.code).toBe('UNSUPPORTED_IMPORT_FORMAT')

    const noHeaders = await preview(h, owner, { supplierId: supplierIdOf(h, 'SUP-01'), filename: 'random.csv', contentBase64: b64(toCsv([['foo', 'bar', 'baz'], ['1', '2', '3']])) })
    expect(noHeaders.status).toBe(422)
    expect(noHeaders.body.error.code).toBe('IMPORT_HEADERS_UNRECOGNIZED')

    const noRows = await preview(h, owner, { supplierId: supplierIdOf(h, 'SUP-01'), filename: 'headers-only.csv', contentBase64: b64(toCsv([CSV_HEADER])) })
    expect(noRows.status).toBe(422)
    expect(noRows.body.error.code).toBe('IMPORT_NO_ROWS')

    // Invalid mapping label does not silently succeed when a required column is still missing.
    const badMapping = await preview(h, owner, {
      supplierId: supplierIdOf(h, 'SUP-01'),
      filename: 'headers-only.csv',
      contentBase64: b64(toCsv([['Our Ref', 'Description', 'Lot', 'Use By', 'Billed Qty', 'Free Qty', 'Rate Rs', 'MRP Rs', 'GST %', 'Line Amt'], ['x', 'Demo Para 500', 'B', '02/2027', '1', '0', '60.00', '80.00', '0', '60.00']])),
      mapping: { batchNo: 'Not A Real Column', expiryDate: 'Use By', ptrPaise: 'Rate Rs' },
    })
    expect(badMapping.status).toBe(422)
    expect(badMapping.body.error.code).toBe('IMPORT_HEADERS_UNRECOGNIZED')
    expect(badMapping.body.error.details.missingColumns).toContain('batchNo')

    // Missing supplier gives a preview with a header issue (not a crash); the
    // supplier-less file cannot become a draft.
    const noSupplier = await preview(h, owner, {
      filename: 'no-supplier.csv',
      contentBase64: b64(toCsv([CSV_HEADER, ['Demo Para 500', 'DP500', 'NS-1', '02/2027', '1', '0', '60.00', '80.00', '0', '', '0', '60.00', 'pack']])),
      invoiceNo: 'NS-001',
      invoiceDate: '2026-12-22',
    })
    expect(noSupplier.status).toBe(200)
    expect(noSupplier.body.supplier).toBeNull()
    expect(noSupplier.body.canImport).toBe(false)
    expect(noSupplier.body.issues.map((i: { code: string }) => i.code)).toContain('SUPPLIER_REQUIRED')
    expect(noSupplier.body.suggestedDraft).toBeNull()

    // Archiving a supplier makes preview warn and block import.
    const archived = supplierIdOf(h, 'SUP-03')
    h.db.prepare('UPDATE suppliers SET active = 0 WHERE id = ?').run(archived)
    const archivedPreview = await preview(h, owner, {
      supplierId: archived,
      filename: 'archived.csv',
      contentBase64: b64(toCsv([CSV_HEADER, ['Demo Para 500', '', 'AR-1', '02/2027', '1', '0', '60.00', '80.00', '0', '', '0', '60.00', 'pack']])),
      invoiceNo: 'AR-001',
      invoiceDate: '2026-12-22',
    })
    expect(archivedPreview.body.issues.map((i: { code: string }) => i.code)).toContain('SUPPLIER_ARCHIVED')
    expect(archivedPreview.body.canImport).toBe(false)

    // None of the failed previews wrote purchase/stock rows.
    expect(count(h, 'SELECT COUNT(*) AS c FROM purchases')).toBe(before.purchases)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
  })
})
