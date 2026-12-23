/**
 * SYS-12 (#82) local print profiles, print/reprint attempts and keyboard-wedge
 * scanner resolution — real HTTP routes/services on synthetic fixtures.
 *
 * Covered:
 *  1. configurable templates (paper 58/80/A4/10×12/10×6, copies, margins,
 *     columns, options) + validation + owner-only manage RBAC + audit;
 *  2. physical-mm render: page size CSS, copy labels, configured columns,
 *     stockist invoice/challan/order/collection statement fields, existing
 *     receipt renderer reuse;
 *  3. print attempt lifecycle (prepared → attempted → confirmed/failed),
 *     honest browser boundary, idempotency key, reprint of original snapshot,
 *     template snapshot immutability, no duplicate billing/stock/ledger;
 *  4. scanner resolution: exact barcode, shared-barcode ambiguity, internal
 *     label (SKU/lot), unknown-code recovery + suggestions, audit trail.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import request from 'supertest'

vi.setConfig({ testTimeout: 120000, hookTimeout: 120000 })

import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'
import { BUSINESS_DATE, count, createCustomer, createTestProduct, para80, stateQty, type TestProduct } from './sales-fixtures'
import { createOrderProduct } from './staff-orders-fixtures'
import { lotCanonicalLabelCode, skuCanonicalLabelCode } from '../../src/shared/labels'
import { documentSnapshotHash } from '../../src/server/services/print'
import { ensurePrintTemplatesForStore } from '../../src/server/services/print'

const cleanups: Array<() => void> = []
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
})

function harness(): TestHarness {
  const h = makeHarness()
  cleanups.push(h.close)
  ensurePrintTemplatesForStore(h.db, storeIdOf(h), h.now())
  return h
}

type Session = Awaited<ReturnType<typeof login>>
type RoleKey = 'owner' | 'pharmacist' | 'cashier' | 'stock' | 'accountant'

async function sessions(h: TestHarness, roles: RoleKey[]): Promise<Record<RoleKey, Session>> {
  const out = {} as Record<RoleKey, Session>
  for (const role of roles) {
    const creds = DEMO[role] as readonly [string, string]
    out[role] = await login(h.app, creds[0], creds[1])
  }
  return out
}

async function sale(h: TestHarness, session: Session, body: Record<string, unknown>) {
  const res = await request(h.app).post('/api/sales').set(authHeaders(session)).send(body)
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return res.body
}

function cashSaleBody(productId: string, qtyUnits: number, amountPaise: number, extra: Record<string, unknown> = {}) {
  return {
    idempotencyKey: `sale-${Math.random().toString(36).slice(2, 10)}`,
    items: [{ productId, unitCode: 'tablet', qtyUnits }],
    tenders: [{ mode: 'cash', amountPaise, tenderedPaise: amountPaise }],
    ...extra,
  }
}

/** Stable business write counters: printing must never move any of these. */
function businessSnapshot(h: TestHarness) {
  return {
    sales: count(h.db, 'SELECT COUNT(*) FROM sales'),
    saleLines: count(h.db, 'SELECT COUNT(*) FROM sale_lines'),
    stockMovements: count(h.db, 'SELECT COUNT(*) FROM stock_movements'),
    ledgerEntries: count(h.db, 'SELECT COUNT(*) FROM ledger_entries'),
    tenders: count(h.db, 'SELECT COUNT(*) FROM tenders'),
    cashMovements: count(h.db, 'SELECT COUNT(*) FROM cash_movements'),
    invoiceSeries: (h.db.prepare('SELECT next_number FROM invoice_series').get() as { next_number: number }).next_number,
    auditEvents: count(h.db, 'SELECT COUNT(*) FROM audit_events'),
  }
}

function storeIdOf(h: TestHarness): string {
  return (h.db.prepare('SELECT id FROM stores LIMIT 1').get() as { id: string }).id
}

function attempts(h: TestHarness, documentType?: string, documentId?: string) {
  return h.db
    .prepare(`SELECT * FROM print_attempts WHERE store_id = ? ${documentType ? 'AND document_type = ?' : ''} ${documentId ? 'AND document_id = ?' : ''} ORDER BY attempt_no`)
    .all(storeIdOf(h), ...(documentType ? [documentType] : []), ...(documentId ? [documentId] : [])) as Array<Record<string, any>>
}

function templateByPaper(h: TestHarness, documentType: string, paper: string) {
  return h.db.prepare('SELECT * FROM print_templates WHERE store_id = ? AND document_type = ? AND paper = ? ORDER BY is_builtin DESC LIMIT 1').get(storeIdOf(h), documentType, paper) as Record<string, any>
}

describe('SYS-12 print templates — configurable profiles, validation, RBAC, audit', () => {
  it('seeds built-in templates for every document type & paper, with exactly one default per type', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const res = await request(h.app).get('/api/print/templates').set(authHeaders(s.owner))
    expect(res.status).toBe(200)
    const templates = res.body.templates as Array<Record<string, any>>
    expect(templates.length).toBeGreaterThanOrEqual(12)
    const byType = new Map<string, Array<Record<string, any>>>()
    for (const t of templates) {
      if (!byType.has(t.documentType)) byType.set(t.documentType, [])
      byType.get(t.documentType)!.push(t)
    }
    expect(byType.get('receipt')!.map((t) => t.paper).sort()).toEqual(['a4', 'thermal_58', 'thermal_80'])
    expect(byType.get('invoice')!.map((t) => t.paper).sort()).toEqual(['a4', 'stockist_10x12', 'stockist_10x6'])
    expect(byType.get('challan')!.map((t) => t.paper).sort()).toEqual(['a4', 'stockist_10x12', 'stockist_10x6'])
    expect(byType.get('order')!.map((t) => t.paper).sort()).toEqual(['a4', 'stockist_10x12', 'stockist_10x6'])
    expect(byType.get('collection_statement')!.map((t) => t.paper).sort()).toEqual(['a4', 'stockist_10x12', 'stockist_10x6'])
    for (const [type, list] of byType) {
      expect(list.filter((t) => t.isDefault), `${type} default`).toHaveLength(1)
    }
    const invoiceDefault = templates.find((t) => t.documentType === 'invoice' && t.isDefault)!
    expect(invoiceDefault).toMatchObject({ paper: 'stockist_10x12', copies: 2, isBuiltin: true })
    expect(invoiceDefault.columns).toEqual(['sr', 'item', 'batch', 'expiry', 'qty', 'free', 'rate', 'discount', 'tax', 'amount'])
    // Cashier can read templates/preview, but only the owner may manage templates.
    expect((await request(h.app).get('/api/print/templates').set(authHeaders(s.cashier))).status).toBe(200)
    const denied = await request(h.app)
      .post('/api/print/templates')
      .set(authHeaders(s.cashier))
      .send({ name: 'Cashier custom', documentType: 'invoice', paper: 'stockist_10x6' })
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe('FORBIDDEN')
    const builtin = templates.find((t) => t.isBuiltin)!
    expect((await request(h.app).patch(`/api/print/templates/${builtin.id}`).set(authHeaders(s.cashier)).send({ copies: 3 })).status).toBe(403)
    expect((await request(h.app).delete(`/api/print/templates/${builtin.id}`).set(authHeaders(s.cashier))).status).toBe(403)
  })

  it('creates/updates/deletes a custom template with margins, columns, options, default promotion and audit rows', async () => {
    const h = harness()
    const s = await sessions(h, ['owner'])
    const create = await request(h.app)
      .post('/api/print/templates')
      .set(authHeaders(s.owner))
      .send({
        name: 'Stockist invoice 10×12 — 3 copies',
        documentType: 'invoice',
        paper: 'stockist_10x12',
        printerName: 'TVS RP 3230 — counter',
        copies: 3,
        marginTopMm: 8,
        marginRightMm: 7,
        marginBottomMm: 8,
        marginLeftMm: 7,
        columns: ['sr', 'item', 'batch', 'expiry', 'qty', 'free', 'rate', 'amount'],
        options: { showTaxBreakup: true, showTenders: false, showAmountInWords: true, showPartyGstin: true, showSignature: true, showTerms: true },
        notes: 'Trial against the owner’s 10×12 format.',
      })
    expect(create.status, JSON.stringify(create.body)).toBe(200)
    const id = create.body.id as string
    expect(create.body).toMatchObject({ name: 'Stockist invoice 10×12 — 3 copies', documentType: 'invoice', paper: 'stockist_10x12', copies: 3, marginTopMm: 8, marginLeftMm: 7, isDefault: false, isBuiltin: false, printerName: 'TVS RP 3230 — counter' })
    expect(create.body.options).toEqual({ showPartyGstin: true, showTaxBreakup: true, showAmountInWords: true, showTenders: false, showSignature: true, showTerms: true })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'print.template.created' AND entity_id = ?", id)).toBe(1)

    // Make it the default: the previous built-in default is demoted in the same transaction.
    const updated = await request(h.app)
      .patch(`/api/print/templates/${id}`)
      .set(authHeaders(s.owner))
      .send({ isDefault: true, copies: 2, columns: ['sr', 'item', 'batch', 'expiry', 'qty', 'rate', 'amount'] })
    expect(updated.status).toBe(200)
    expect(updated.body).toMatchObject({ copies: 2, isDefault: true })
    const invoiceDefaults = h.db.prepare("SELECT COUNT(*) AS c FROM print_templates WHERE store_id = ? AND document_type = 'invoice' AND is_default = 1").get(storeIdOf(h)) as { c: number }
    expect(invoiceDefaults.c).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM print_templates WHERE store_id = ? AND document_type = 'invoice' AND is_default = 1 AND id = ?", storeIdOf(h), id)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'print.template.updated' AND entity_id = ?", id)).toBe(1)

    // Delete the custom default: a remaining template is promoted so a default always exists.
    const del = await request(h.app).delete(`/api/print/templates/${id}`).set(authHeaders(s.owner))
    expect(del.status).toBe(200)
    expect(del.body).toMatchObject({ deleted: true })
    const promoted = del.body.promotedDefaultId as string
    expect(promoted).toBeTruthy()
    expect(count(h.db, "SELECT COUNT(*) FROM print_templates WHERE store_id = ? AND document_type = 'invoice' AND is_default = 1 AND id = ?", storeIdOf(h), promoted)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'print.template.deleted' AND entity_id = ?", id)).toBe(1)
  })

  it('rejects invalid paper/columns/margins/copies, duplicate names, type change, and built-in deletion', async () => {
    const h = harness()
    const s = await sessions(h, ['owner'])
    const post = (body: Record<string, unknown>) => request(h.app).post('/api/print/templates').set(authHeaders(s.owner)).send(body)
    const base = { name: 'Validation probe', documentType: 'invoice', paper: 'stockist_10x12' }

    expect((await post({ ...base, paper: 'thermal_58' })).body.error.code).toBe('PAPER_NOT_ALLOWED')
    expect((await post({ ...base, copies: 6 })).body.error.code).toBe('INVALID_PRINT_COPIES')
    expect((await post({ ...base, copies: 0 })).body.error.code).toBe('INVALID_PRINT_COPIES')
    expect((await post({ ...base, columns: ['sr', 'item', 'not_a_column'] })).body.error.code).toBe('INVALID_PRINT_COLUMNS')
    expect((await post({ ...base, columns: ['sr', 'item', 'item'] })).body.error.code).toBe('INVALID_PRINT_COLUMNS')
    expect((await post({ ...base, columns: [] })).body.error.code).toBe('INVALID_PRINT_COLUMNS')
    expect((await post({ ...base, marginLeftMm: 120, marginRightMm: 120 })).body.error.code).toBe('INVALID_PRINT_MARGIN')
    expect((await post({ ...base, marginTopMm: 300 })).body.error.code).toBe('INVALID_PRINT_MARGIN')
    expect((await post({ ...base, options: { notARealOption: true } })).body.error.code).toBe('INVALID_PRINT_OPTIONS')
    expect((await post({ ...base, name: 'Validation receipt', documentType: 'receipt', paper: 'a4', columns: ['sr'] })).status).toBe(200) // receipt ignores columns
    expect((await post({ ...base })).status).toBe(200)
    const duplicate = await post({ ...base })
    expect(duplicate.status).toBe(409)
    expect(duplicate.body.error.code).toBe('PRINT_TEMPLATE_NAME_TAKEN')

    // A built-in template cannot be deleted, but can be edited.
    const builtin = templateByPaper(h, 'invoice', 'stockist_10x12')
    const del = await request(h.app).delete(`/api/print/templates/${builtin.id}`).set(authHeaders(s.owner))
    expect(del.status).toBe(409)
    expect(del.body.error.code).toBe('BUILTIN_TEMPLATE_PROTECTED')
    const edited = await request(h.app).patch(`/api/print/templates/${builtin.id}`).set(authHeaders(s.owner)).send({ copies: 2, notes: 'Edited in place' })
    expect(edited.status).toBe(200)
    expect(edited.body).toMatchObject({ copies: 2, isBuiltin: true, notes: 'Edited in place' })
    // The document type is immutable: changing it must create a new template.
    const typeChange = await request(h.app).patch(`/api/print/templates/${builtin.id}`).set(authHeaders(s.owner)).send({ documentType: 'challan' })
    expect(typeChange.status).toBe(409)
    expect(typeChange.body.error.code).toBe('PRINT_TEMPLATE_TYPE_IMMUTABLE')
  })
})

describe('SYS-12 print rendering — physical-mm pages, columns, copies, document fields', () => {
  it('renders a stockist 10×12 invoice from the immutable sale snapshot with batch/expiry, qty, PTR, discount, tax, party and total', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const cust = createCustomer(h.db, { name: 'Synthetic Stockist Buyer', gstin: '27AAACD1234E1Z5', stateCode: '27', customerType: 'business', creditLimitPaise: 500000 })
    const created = await sale(h, s.cashier, {
      idempotencyKey: 'print-invoice-sale',
      customerId: cust,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [
        { mode: 'cash', amountPaise: 1000, tenderedPaise: 1000 },
        { mode: 'credit', amountPaise: 1400 },
      ],
    })
    const saleId = created.sale.id as string
    const invoiceNo = created.sale.invoice_no as string

    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')
    const preview = await request(h.app).post('/api/print/preview').set(authHeaders(s.owner)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    const html = preview.body.html as string
    // Physical page: 10 × 12 in = 254 × 305 mm, with 6 mm margins in the .sheet padding.
    expect(html).toContain('@page { size: 254mm 305mm; margin: 0; }')
    expect(html).toContain('width: 254mm;')
    expect(html).toContain('padding: 6mm 6mm 6mm 6mm;')
    expect(html).toContain('data-paper-width-mm="254"')
    expect(html).toContain('data-paper-height-mm="305"')
    expect(html).toContain('data-document-type="invoice"')
    // Document fields from the sale snapshot (not mutable master data).
    expect(html).toContain('TAX INVOICE')
    expect(html).toContain(invoiceNo)
    expect(html).toContain('Synthetic Stockist Buyer')
    expect(html).toContain('27AAACD1234E1Z5')
    expect(html).toContain('Test Para 80') // para80 product name? checked below via product name from DB
    expect(html).toContain('Batch')
    expect(html).toContain('Expiry')
    expect(html).toContain('Rate')
    expect(html).toContain('Grand total')
    expect(html).toContain('Amount in words:')
    expect(html).toContain('Credit (on account)')
    expect(html).toContain('ORIGINAL FOR BUYER')
    expect(html).toContain('OFFICE COPY')
    // Built-in 10×12 template defaults to 2 copies.
    expect(html).toContain('data-copies="2"')
    expect((html.match(/class="sheet"/g) ?? []).length).toBe(2)
    // A preview is not a print attempt: nothing is recorded.
    expect(attempts(h)).toHaveLength(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action LIKE 'print.job.%'")).toBe(0)
    expect(html).toContain('PREVIEW only')
  })

  it('renders challan without amounts, order from the staff order view, and collection statement from the party ledger; receipt reuses the existing renderer', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier', 'accountant'])
    const para = para80(h.db)
    const cust = createCustomer(h.db, { name: 'Synthetic Ledger Party', gstin: '27AAACD1234E1Z5', stateCode: '27', customerType: 'business', creditLimitPaise: 500000 })
    const created = await sale(h, s.cashier, {
      idempotencyKey: 'print-doc-sale',
      customerId: cust,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'credit', amountPaise: 2400 }],
    })
    const saleId = created.sale.id as string
    const invoiceNo = created.sale.invoice_no as string

    // --- Delivery challan (10×12): goods movement copy, no amounts/hidden controls by default
    const challanTpl = templateByPaper(h, 'challan', 'stockist_10x12')
    const challan = await request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send({ documentType: 'challan', documentId: saleId, templateId: challanTpl.id })
    expect(challan.status, JSON.stringify(challan.body)).toBe(200)
    const chtml = challan.body.html as string
    expect(chtml).toContain('DELIVERY CHALLAN')
    expect(chtml).toContain('NOT A TAX INVOICE')
    expect(chtml).toContain('Against invoice')
    expect(chtml).toContain(invoiceNo)
    expect(chtml).toContain('Synthetic Ledger Party')
    expect(chtml).toContain('Batch')
    expect(chtml).not.toContain('Grand total')
    expect(chtml).not.toContain('Amount in words')

    // --- Sale order (10×6) from the existing customer order
    const op = createOrderProduct(h, { sku: 'TEST-PRINT-ORD', name: 'Synthetic Order Tablets', lotQtyBase: 20 })
    const orderRes = await request(h.app)
      .post('/api/staff-orders')
      .set(authHeaders(s.cashier))
      .send({ idempotencyKey: 'print-order-1', source: 'phone', customerName: 'Synthetic Order Caller', customerPhone: '9000000201', consentContact: true, fulfillmentType: 'pickup', lines: [{ productId: op.productId, unitCode: 'tablet', qtyUnits: 2 }] })
    expect(orderRes.status, JSON.stringify(orderRes.body)).toBe(200)
    const orderId = orderRes.body.id as string
    const orderTpl = templateByPaper(h, 'order', 'stockist_10x6')
    const orderPreview = await request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send({ documentType: 'order', documentId: orderId, templateId: orderTpl.id })
    expect(orderPreview.status, JSON.stringify(orderPreview.body)).toBe(200)
    const ohtml = orderPreview.body.html as string
    expect(ohtml).toContain('@page { size: 254mm 152mm; margin: 0; }')
    expect(ohtml).toContain('SALE ORDER')
    expect(ohtml).toContain('NOT A TAX INVOICE')
    expect(ohtml).toContain(orderRes.body.orderNo as string)
    expect(ohtml).toContain('Synthetic Order Caller')
    expect(ohtml).toContain('Synthetic Order Tablets')
    expect(ohtml).toContain('Fulfilment')
    expect(ohtml).toContain('Fulfilment: pickup at the shop')
    expect(ohtml).not.toContain('Grand total')

    // --- Collection statement (10×12) from the party ledger
    const stmtTpl = templateByPaper(h, 'collection_statement', 'stockist_10x12')
    const stmtPreview = await request(h.app).post('/api/print/preview').set(authHeaders(s.accountant)).send({ documentType: 'collection_statement', documentId: cust, templateId: stmtTpl.id })
    expect(stmtPreview.status, JSON.stringify(stmtPreview.body)).toBe(200)
    const shtml = stmtPreview.body.html as string
    expect(shtml).toContain('COLLECTION STATEMENT')
    expect(shtml).toContain('Synthetic Ledger Party')
    expect(shtml).toContain(invoiceNo)
    expect(shtml).toContain('Invoice')
    expect(shtml).toContain('Debit')
    expect(shtml).toContain('Credit')
    expect(shtml).toContain('Balance')
    expect(shtml).toContain('Closing balance')
    expect(shtml).toContain('Outstanding')
    expect(shtml).toContain('₹24.00')
    // Cashier lacks ledger.read → no collection statement (server gate, not just hidden UI).
    const cashierStmt = await request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send({ documentType: 'collection_statement', documentId: cust, templateId: stmtTpl.id })
    expect(cashierStmt.status).toBe(403)

    // --- Receipt reuses the existing receipt renderer (80 mm thermal), with template margins applied.
    const receiptTpl = templateByPaper(h, 'receipt', 'thermal_80')
    const receipt = await request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send({ documentType: 'receipt', documentId: saleId, templateId: receiptTpl.id })
    expect(receipt.status, JSON.stringify(receipt.body)).toBe(200)
    const rhtml = receipt.body.html as string
    expect(rhtml).toContain('@page { size: 80mm auto; margin: 3mm 3mm 3mm 3mm; }')
    expect(rhtml).toContain('Tax Invoice')
    expect(rhtml).toContain(invoiceNo)
    expect(rhtml).toContain('Test Para 80')
    expect(rhtml).toContain('data-format="thermal"')
    expect(rhtml).toContain('data-width="80mm"')
    expect(rhtml).toContain('PREVIEW only')
  })

  it('applies configured columns/copies to the template sample preview and honours A4/PDF page size', async () => {
    const h = harness()
    const s = await sessions(h, ['owner'])
    const res = await request(h.app)
      .post('/api/print/sample-preview')
      .set(authHeaders(s.owner))
      .send({
        name: 'Draft 10×6 invoice',
        documentType: 'invoice',
        paper: 'stockist_10x6',
        copies: 2,
        marginTopMm: 5,
        marginRightMm: 5,
        marginBottomMm: 5,
        marginLeftMm: 5,
        columns: ['sr', 'item', 'batch', 'qty', 'amount'],
        options: { showTaxBreakup: false, showAmountInWords: false, showSignature: false, showTerms: false, showPartyGstin: false, showTenders: false },
      })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    const html = res.body.html as string
    expect(html).toContain('@page { size: 254mm 152mm; margin: 0; }')
    expect(html).toContain('data-copies="2"')
    expect((html.match(/class="sheet"/g) ?? []).length).toBe(2)
    expect(html).toContain('Synthetic Stockist Pharma (Sample)')
    expect(html).toContain('Synthetic Paracetamol 500 mg') // sample item
    // Only the chosen columns appear in the header row of the item table.
    const headerRow = html.match(/<thead><tr>(.*?)<\/tr><\/thead>/)![1]
    for (const label of ['#', 'Item', 'Batch', 'Qty', 'Amount']) expect(headerRow).toContain(label)
    for (const absent of ['Expiry', 'HSN', 'MRP', 'Disc', 'GST', 'Free']) expect(headerRow).not.toContain(absent)
    // Options off: no tax breakup, no amount in words, no signature / terms.
    expect(html).not.toContain('Amount in words')
    expect(html).not.toContain('CGST')
    expect(html).not.toContain('Authorised signatory')
    expect(html).toContain('PREVIEW only')
    expect(html).toContain('data-preview="true"')

    // A4 tax invoice preview (PDF via browser dialog; page is A4).
    const a4 = await request(h.app).post('/api/print/sample-preview').set(authHeaders(s.owner)).send({ documentType: 'invoice', paper: 'a4', copies: 1, marginTopMm: 10, marginRightMm: 10, marginBottomMm: 10, marginLeftMm: 10, columns: ['sr', 'item', 'hsn', 'batch', 'expiry', 'qty', 'free', 'rate', 'mrp', 'discount', 'tax', 'amount'] })
    expect(a4.status, JSON.stringify(a4.body)).toBe(200)
    expect(a4.body.html).toContain('@page { size: 210mm 297mm; margin: 0; }')
    expect(a4.body.html).toContain('data-paper="a4"')
  })
})

describe('SYS-12 print attempts — honest status, idempotency, original reprint, no business writes', () => {
  it('records prepared → attempted → confirmed, is idempotent per key, blocks edits after a final status, and never changes sales/stock/ledger', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')

    const job = await request(h.app)
      .post('/api/print/jobs')
      .set(authHeaders(s.cashier))
      .send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id, idempotencyKey: 'print-job-1' })
    expect(job.status, JSON.stringify(job.body)).toBe(200)
    expect(job.body.attempt).toMatchObject({ documentType: 'invoice', documentId: saleId, documentNo: created.sale.invoice_no, action: 'print', attemptNo: 1, status: 'prepared', copies: 2, paper: 'stockist_10x12', templateName: tpl.name })
    expect(job.body.duplicate).toBe(false)
    expect(job.body.html).toContain('data-copies="2"')
    expect(job.body.html).not.toContain('REPRINT')
    const attemptId = job.body.attempt.id as string
    // Prepared only: audit trail gets print.job.prepared, but print_events is NOT mirrored yet
    // (the dialog has not opened; prepared-only/failed-before-dialog attempts stay out of RPT-03).
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE id = ?", attemptId)).toBe(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'print.job.prepared' AND entity_id = ?", attemptId)).toBe(1)

    // Same idempotency key: returns the same attempt and creates no second row/audit/print_event.
    const replay = await request(h.app)
      .post('/api/print/jobs')
      .set(authHeaders(s.cashier))
      .send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id, idempotencyKey: 'print-job-1' })
    expect(replay.status).toBe(200)
    expect(replay.body.duplicate).toBe(true)
    expect(replay.body.attempt.id).toBe(attemptId)
    expect(attempts(h)).toHaveLength(1)
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE sale_id = ? AND kind = 'invoice'", saleId)).toBe(0)
    // Reusing the key for a different document is a conflict.
    const other = await sale(h, s.cashier, cashSaleBody(para.productId, 1, 800, { idempotencyKey: 'other-sale' }))
    const reused = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: other.sale.id, templateId: tpl.id, idempotencyKey: 'print-job-1' })
    expect(reused.status).toBe(409)
    expect(reused.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    // From here on the second sale exists; printing must not move any business counter.
    const before = businessSnapshot(h)
    const stockBefore = stateQty(h.db, para.lotIds[0], 'saleable')

    // Browser boundary: attempted means the dialog was opened; confirm is staff-confirmed.
    const attempted = await request(h.app).post(`/api/print/attempts/${attemptId}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    expect(attempted.status).toBe(200)
    expect(attempted.body.status).toBe('attempted')
    expect(attempted.body.attemptedAt).toBeTruthy()
    // First transition to `attempted` mirrors exactly one append-only print_events row (same id).
    const pe = h.db.prepare("SELECT * FROM print_events WHERE id = ?").get(attemptId) as Record<string, any>
    expect(pe).toMatchObject({ sale_id: saleId, kind: 'invoice', format: 'stockist_10x12', action: 'print' })
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE sale_id = ? AND kind = 'invoice'", saleId)).toBe(1)
    // Repeating attempted is idempotent (network retry).
    const attemptedAgain = await request(h.app).post(`/api/print/attempts/${attemptId}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    expect(attemptedAgain.status).toBe(200)
    expect(attemptedAgain.body.attemptedAt).toBe(attempted.body.attemptedAt)
    const confirmed = await request(h.app).post(`/api/print/attempts/${attemptId}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })
    expect(confirmed.status).toBe(200)
    expect(confirmed.body.status).toBe('confirmed')
    expect(confirmed.body.confirmedAt).toBeTruthy()
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'print.job.confirmed' AND entity_id = ?", attemptId)).toBe(1)
    // Confirming does not add a second print_events row for the same attempt.
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE sale_id = ? AND kind = 'invoice'", saleId)).toBe(1)
    const finalEdit = await request(h.app).post(`/api/print/attempts/${attemptId}/status`).set(authHeaders(s.cashier)).send({ status: 'failed', reason: 'changed my mind' })
    expect(finalEdit.status).toBe(409)
    expect(finalEdit.body.error.code).toBe('PRINT_ATTEMPT_FINAL')
    expect((await request(h.app).post(`/api/print/attempts/${attemptId}/status`).set(authHeaders(s.cashier)).send({ status: 'prepared' })).status).toBe(400)

    // History lists the attempt with actor + status; filters work.
    const hist = await request(h.app).get(`/api/print/attempts?documentType=invoice&documentId=${saleId}`).set(authHeaders(s.cashier))
    expect(hist.status).toBe(200)
    expect(hist.body.total).toBe(1)
    expect(hist.body.items[0]).toMatchObject({ id: attemptId, status: 'confirmed', action: 'print', attemptNo: 1, copies: 2, paper: 'stockist_10x12' })
    expect(hist.body.items[0].actorName).toBeTruthy()

    // Nothing in sales/stock/ledger/tax changed across all print actions (only 2 new audit rows after the snapshot: attempted, confirmed; prepared was before it).
    const after = businessSnapshot(h)
    expect({ ...after, auditEvents: 0 }).toEqual({ ...before, auditEvents: 0 })
    expect(after.auditEvents).toBe(before.auditEvents + 2)
    expect(stateQty(h.db, para.lotIds[0], 'saleable')).toBe(stockBefore)
  })

  it('reprints the original snapshot with same number/values, is visibly marked REPRINT, keeps the original template snapshot after edits, and entitles no new billing', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const invoiceNo = created.sale.invoice_no as string
    const before = businessSnapshot(h)
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')

    const first = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id, idempotencyKey: 'r1' })
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const firstId = first.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })

    // Edit the template after the first print: the reprint must use the stored template snapshot.
    const edited = await request(h.app).patch(`/api/print/templates/${tpl.id}`).set(authHeaders(s.owner)).send({ copies: 1, columns: ['sr', 'item', 'qty', 'amount'], notes: 'changed after first print' })
    expect(edited.status).toBe(200)

    // Reprint without a reason is rejected (reprints are separately audited).
    const noReason = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })
    expect(noReason.status).toBe(400)
    expect(noReason.body.error.code).toBe('REPRINT_REASON_REQUIRED')

    const reprint = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, reprintOf: firstId, reason: 'Customer lost the first copy' })
    expect(reprint.status, JSON.stringify(reprint.body)).toBe(200)
    expect(reprint.body.attempt).toMatchObject({ action: 'reprint', attemptNo: 2, reprintOf: firstId, reason: 'Customer lost the first copy', paper: 'stockist_10x12', copies: 2 })
    expect(reprint.body.originalSnapshotMatches).toBe(true)
    const rh = reprint.body.html as string
    expect(rh).toContain('REPRINT')
    expect(rh).toContain('REPRINT of original print attempt #1')
    expect(rh).toContain(invoiceNo)
    expect(rh).toContain('Test Para 80')
    // Original template snapshot survives the later template edit: still 2 copies + the old columns.
    expect(rh).toContain('data-copies="2"')
    expect((rh.match(/class="sheet"/g) ?? []).length).toBe(2)
    expect(rh).toContain('Expiry')
    expect(rh).toContain('Rate')
    expect(rh).toContain('OFFICE COPY')
    // Same document snapshot hash as the original attempt.
    const rows = attempts(h, 'invoice', saleId)
    expect(rows).toHaveLength(2)
    expect(rows[1].action).toBe('reprint')
    expect(rows[1].document_snapshot_sha256).toBe(rows[0].document_snapshot_sha256)
    expect(rows[1].template_snapshot_json).toBe(rows[0].template_snapshot_json)
    expect(rows[1].document_no).toBe(invoiceNo)
    expect(rows[1].document_snapshot_json).toBe(rows[0].document_snapshot_json)
    // Sales/stock/ledger remain exactly as before; only print_attempts/audit/print_events grew.
    expect(businessSnapshot(h)).toEqual({ ...before, auditEvents: before.auditEvents + 4 })
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(attempts(h, 'invoice', saleId).length).toBe(2)
  })

  it('handles printer unavailable without changing the invoice: failed attempt → reprint same invoice, no duplicate billing, same invoice number', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier', 'stock'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const invoiceNo = created.sale.invoice_no as string
    const before = businessSnapshot(h)
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')

    // First print: dialog opened, but the printer was offline / paper out.
    const first = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id, idempotencyKey: 'fail-1' })
    const firstId = first.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    const failed = await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.cashier)).send({ status: 'failed', reason: 'Printer offline — paper out' })
    expect(failed.status).toBe(200)
    expect(failed.body).toMatchObject({ status: 'failed', failureReason: 'Printer offline — paper out' })
    expect(failed.body.failureReason).toContain('paper out')

    // Reprint the original after reconnecting: reprintOf the failed attempt, reason defaults to the printer retry,
    // same invoice number/document, no new sale, and the failed attempt itself stays immutable.
    const reprint = await request(h.app)
      .post('/api/print/jobs')
      .set(authHeaders(s.cashier))
      .send({ documentType: 'invoice', documentId: saleId, reprintOf: firstId, idempotencyKey: 'fail-1-reprint' })
    expect(reprint.status, JSON.stringify(reprint.body)).toBe(200)
    expect(reprint.body.attempt).toMatchObject({ action: 'reprint', attemptNo: 2, reprintOf: firstId, status: 'prepared', reason: 'Printer error — reprint original', documentNo: invoiceNo })
    expect(reprint.body.attempt.id).not.toBe(firstId)
    expect(reprint.body.html).toContain('REPRINT of original print attempt #1')
    expect(reprint.body.html).toContain(invoiceNo)
    const secondId = reprint.body.attempt.id as string
    const ok = await request(h.app).post(`/api/print/attempts/${secondId}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    expect(ok.status).toBe(200)
    const done = await request(h.app).post(`/api/print/attempts/${secondId}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })
    expect(done.status).toBe(200)
    // Retrying the failed status POST after terminal rejection still fails, and the first attempt stays failed.
    expect((await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })).status).toBe(409)
    const rows = attempts(h, 'invoice', saleId)
    expect(rows.map((r) => [r.attempt_no, r.action, r.status])).toEqual([
      [1, 'print', 'failed'],
      [2, 'reprint', 'confirmed'],
    ])
    // Exactly one sale/invoice number/stock movement; printing never re-posted anything.
    // Audit: prepared, attempted, failed, reprinted, attempted, confirmed = 6 new events.
    const after = businessSnapshot(h)
    expect({ ...after, auditEvents: 0 }).toEqual({ ...before, auditEvents: 0 })
    expect(after.auditEvents).toBe(before.auditEvents + 6)
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'print.job.failed' AND entity_id = ?", firstId)).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'print.job.confirmed' AND entity_id = ?", secondId)).toBe(1)
    // Legacy print_events has both attempts (kind invoice); receipt print count is unaffected because kind != receipt.
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE sale_id = ? AND kind = 'invoice'", saleId)).toBe(2)
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE sale_id = ? AND kind = 'receipt'", saleId)).toBe(0)
  })

  it('reprints the stored original snapshot of a mutable document (collection statement) even after new ledger entries, and a fresh print reflects current ledger', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier', 'accountant'])
    const para = para80(h.db)
    const cust = createCustomer(h.db, { name: 'Synthetic Running Ledger', creditLimitPaise: 500000 })
    const firstSale = await sale(h, s.cashier, {
      idempotencyKey: 'stmt-sale-1',
      customerId: cust,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [{ mode: 'credit', amountPaise: 2400 }],
    })
    expect(firstSale.sale.invoice_no).toBe('DEMO0001')
    const tpl = templateByPaper(h, 'collection_statement', 'stockist_10x12')
    const job1 = await request(h.app).post('/api/print/jobs').set(authHeaders(s.accountant)).send({ documentType: 'collection_statement', documentId: cust, templateId: tpl.id, idempotencyKey: 'stmt-1' })
    expect(job1.status, JSON.stringify(job1.body)).toBe(200)
    expect(job1.body.html).toContain('₹24.00')
    expect(job1.body.html).toContain('Closing balance')
    const firstId = job1.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.accountant)).send({ status: 'confirmed' })

    // New credit sale for the same party after the first statement print.
    const secondSale = await sale(h, s.cashier, {
      idempotencyKey: 'stmt-sale-2',
      customerId: cust,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 2 }],
      tenders: [{ mode: 'credit', amountPaise: 1600 }],
    })
    expect(secondSale.sale.invoice_no).toBe('DEMO0002')

    // Original reprint (reprintOf the first attempt): same original rows/closing balance, and tells us the live source moved.
    const original = await request(h.app).post('/api/print/jobs').set(authHeaders(s.accountant)).send({ documentType: 'collection_statement', documentId: cust, reprintOf: firstId, reason: 'Party asked for the earlier statement' })
    expect(original.status, JSON.stringify(original.body)).toBe(200)
    expect(original.body.originalSnapshotMatches).toBe(false)
    expect(original.body.html).toContain('REPRINT of original print attempt #1')
    expect(original.body.html).toContain('DEMO0001')
    expect(original.body.html).not.toContain('DEMO0002')
    expect(original.body.html).toContain('₹24.00')
    expect(original.body.attempt).toMatchObject({ action: 'reprint', reprintOf: firstId, attemptNo: 2 })

    // A fresh print (no reprintOf) uses the current ledger and shows both invoices.
    const fresh = await request(h.app).post('/api/print/jobs').set(authHeaders(s.accountant)).send({ documentType: 'collection_statement', documentId: cust, templateId: tpl.id, reason: 'Updated statement after second invoice' })
    expect(fresh.status, JSON.stringify(fresh.body)).toBe(200)
    expect(fresh.body.originalSnapshotMatches).toBeNull()
    expect(fresh.body.attempt).toMatchObject({ action: 'reprint', attemptNo: 3 })
    expect(fresh.body.html).toContain('DEMO0001')
    expect(fresh.body.html).toContain('DEMO0002')
    expect(fresh.body.html).toContain('₹40.00')
    // Original attempt's stored snapshot is untouched.
    expect(attempts(h, 'collection_statement', cust)).toHaveLength(3)
  })

  it('enforces document/role guards, store scoping and auth at the API boundary', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'pharmacist', 'cashier', 'stock', 'accountant'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const cust = createCustomer(h.db, { name: 'Synthetic Guard Party', creditLimitPaise: 500000 })
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')
    const stmtTpl = templateByPaper(h, 'collection_statement', 'stockist_10x12')

    // No session → 401.
    expect((await request(h.app).post('/api/print/jobs').send({ documentType: 'invoice', documentId: saleId })).status).toBe(401)
    // Stock clerk can print a delivery challan (print.use) but cannot print the tax invoice (needs sale.reprint).
    const stockChallan = await request(h.app).post('/api/print/preview').set(authHeaders(s.stock)).send({ documentType: 'challan', documentId: saleId })
    expect(stockChallan.status).toBe(200)
    const stockInvoice = await request(h.app).post('/api/print/jobs').set(authHeaders(s.stock)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })
    expect(stockInvoice.status).toBe(403)
    // Accountant has print.use + ledger.read but not sale.reprint → statement/challan yes, invoice no.
    expect((await request(h.app).post('/api/print/preview').set(authHeaders(s.accountant)).send({ documentType: 'collection_statement', documentId: cust, templateId: stmtTpl.id })).status).toBe(200)
    expect((await request(h.app).post('/api/print/jobs').set(authHeaders(s.accountant)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })).status).toBe(403)
    // Cashier can print the invoice but not the party statement (no ledger.read).
    expect((await request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })).status).toBe(200)
    expect((await request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send({ documentType: 'collection_statement', documentId: cust, templateId: stmtTpl.id })).status).toBe(403)
    // Pharmacist has sale.reprint → invoice allowed.
    expect((await request(h.app).post('/api/print/preview').set(authHeaders(s.pharmacist)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })).status).toBe(200)
    // Unknown/nonexistent document → 404; template with the wrong document type → 400.
    expect((await request(h.app).post('/api/print/jobs').set(authHeaders(s.owner)).send({ documentType: 'invoice', documentId: 'no-such-sale', templateId: tpl.id })).status).toBe(404)
    expect((await request(h.app).post('/api/print/jobs').set(authHeaders(s.owner)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id, copies: 9 })).body.error.code).toBe('INVALID_PRINT_COPIES')
    const wrongTpl = templateByPaper(h, 'challan', 'stockist_10x12')
    const mismatch = await request(h.app).post('/api/print/jobs').set(authHeaders(s.owner)).send({ documentType: 'invoice', documentId: saleId, templateId: wrongTpl.id })
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe('TEMPLATE_DOCUMENT_MISMATCH')
    // Cross-store document lookup is impossible: another harness's sale id is simply not found.
    const otherHarness = harness()
    const otherPara = para80(otherHarness.db)
    const otherSale = await sale(otherHarness, (await sessions(otherHarness, ['cashier'])).cashier, cashSaleBody(otherPara.productId, 1, 800))
    const cross = await request(h.app).post('/api/print/jobs').set(authHeaders(s.owner)).send({ documentType: 'invoice', documentId: otherSale.sale.id, templateId: tpl.id })
    expect(cross.status).toBe(404)
    // Unauthenticated history/template reads are rejected.
    expect((await request(h.app).get('/api/print/attempts')).status).toBe(401)
    expect((await request(h.app).get('/api/print/templates')).status).toBe(401)
  })
})

describe('SYS-12 keyboard-wedge scanner — focused input API, unknown-code recovery, label reuse, audit', () => {
  it('resolves an exact manufacturer barcode to one product, a shared barcode to an explicit choice, and an unknown code to recovery suggestions without selecting anything', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const product = para80(h.db)
    h.db.prepare('UPDATE products SET barcode = ? WHERE id = ?').run('8901234567890', product.productId)
    const before = businessSnapshot(h)

    const hit = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: ' 8901234567890\r\n' })
    expect(hit.status, JSON.stringify(hit.body)).toBe(200)
    expect(hit.body).toMatchObject({ kind: 'product', code: '8901234567890', requiresExplicitSelection: false })
    expect(hit.body.product).toMatchObject({ productId: product.productId, barcode: '8901234567890' })
    expect(hit.body.auditAction).toBe('scan.code.resolved')
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'scan.code.resolved' AND after_json LIKE '%8901234567890%'")).toBeGreaterThanOrEqual(1)

    // Unknown code — no product selected, recovery payload + audit row; suggestions when a name-ish code is typed.
    const unknown = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: 'ZXCV-UNKNOWN-999' })
    expect(unknown.status).toBe(200)
    expect(unknown.body).toMatchObject({ kind: 'unknown', code: 'ZXCV-UNKNOWN-999', auditAction: 'scan.code.unknown' })
    expect(unknown.body.product).toBeUndefined()
    expect(unknown.body.recovery).toMatchObject({ kind: 'unknown', actions: ['scan_again', 'search_by_name'] })
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'scan.code.unknown' AND after_json LIKE '%ZXCV-UNKNOWN-999%'")).toBe(1)
    const recoverable = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: 'Test Para' })
    expect(recoverable.status).toBe(200)
    expect(recoverable.body.kind).toBe('unknown')
    expect(recoverable.body.suggestions.length).toBeGreaterThan(0)
    expect(recoverable.body.suggestions[0].productId).toBeTruthy()
    // Unknown scans never create a sale, stock movement or reservation.
    const afterScans = businessSnapshot(h)
    expect(afterScans).toMatchObject({ sales: before.sales, saleLines: before.saleLines, stockMovements: before.stockMovements, ledgerEntries: before.ledgerEntries, tenders: before.tenders, cashMovements: before.cashMovements, invoiceSeries: before.invoiceSeries })
    expect(afterScans.auditEvents).toBe(before.auditEvents + 3)

    // Shared barcode → ambiguity with both variants, requires explicit selection.
    const second = para80(h.db, 'TEST-PARA-80-B')
    h.db.prepare('UPDATE products SET barcode = ? WHERE id = ?').run('8901234567890', second.productId)
    const ambiguous = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: '8901234567890' })
    expect(ambiguous.status).toBe(200)
    expect(ambiguous.body.kind).toBe('ambiguous')
    expect(ambiguous.body.requiresExplicitSelection).toBe(true)
    expect(ambiguous.body.items).toHaveLength(2)
    expect(ambiguous.body.product).toBeUndefined()
    // Empty scan input is a validation error (the focused input refuses to submit empty too).
    const empty = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: '   \t ' })
    expect(empty.status).toBe(400)
    expect(empty.body.error.code).toBe('INVALID_SCAN_CODE')
  })

  it('resolves internal SKU and lot label codes through the existing label resolver; a broken label code never becomes a product', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const product = para80(h.db)
    const lotId = product.lotIds[0]
    // Mark it as a label-resolvable product/lot (INV-07 short tokens).
    const skuCode = skuCanonicalLabelCode(product.productId)
    const lotCode = lotCanonicalLabelCode(lotId)

    const sku = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: skuCode })
    expect(sku.status, JSON.stringify(sku.body)).toBe(200)
    expect(sku.body.kind).toBe('label')
    expect(sku.body.label).toMatchObject({ level: 'sku', requiresLotConfirmation: true })
    expect(sku.body.product.productId).toBe(product.productId)
    expect(sku.body.label.candidateLots.length).toBeGreaterThan(0)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'scan.code.resolved' AND entity_type = 'scan' AND after_json LIKE '%\"kind\":\"label\"%'")).toBe(1)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE action = 'inventory.label.resolved'")).toBeGreaterThanOrEqual(1)

    const lot = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: lotCode })
    expect(lot.status, JSON.stringify(lot.body)).toBe(200)
    expect(lot.body.kind).toBe('label')
    expect(lot.body.label).toMatchObject({ level: 'lot' })
    expect(lot.body.label.lot.id).toBe(lotId)

    // A malformed/unknown internal label code is an explicit unknown recovery, not a silent product match.
    const broken = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: 'PSKU-NOT-A-REAL-CODE' })
    expect(broken.status).toBe(200)
    expect(broken.body.kind).toBe('unknown')
    expect(broken.body.product).toBeUndefined()
    expect(broken.body.recovery.actions).toContain('scan_again')

    // Recent scanner history (audit trail) returns newest first with codes/kinds; no stock/sale writes.
    const history = await request(h.app).get('/api/scan/history?limit=10').set(authHeaders(s.cashier))
    expect(history.status).toBe(200)
    expect(history.body.items.length).toBeGreaterThanOrEqual(3)
    expect(history.body.items[0]).toMatchObject({ action: 'scan.code.unknown', kind: 'unknown', code: 'PSKU-NOT-A-REAL-CODE' })
    expect(history.body.items.some((item: Record<string, any>) => item.kind === 'label' && item.productId === product.productId)).toBe(true)
    // Label resolution and history reads create no sale, stock movement or reservation.
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(0)
    expect(count(h.db, 'SELECT COUNT(*) FROM reservations')).toBe(0)
    // Unauthenticated scanner calls rejected.
    expect((await request(h.app).post('/api/scan/resolve').send({ code: '1234' })).status).toBe(401)
    expect((await request(h.app).get('/api/scan/history')).status).toBe(401)
  })
})


describe('SYS-12 review hardening — DB guards, request-bound idempotency, mirror timing, void/pending/hash integrity, replay, XSS, scanner cap', () => {
  it('DB guards: identity/snapshot columns are immutable, final attempts cannot change, rows cannot be deleted (direct SQL)', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')

    // A first attempt with no idempotency key / no reprint reference (nullable identity columns start NULL).
    const job = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })
    expect(job.status, JSON.stringify(job.body)).toBe(200)
    const firstId = job.body.attempt.id as string
    // Prepared (non-final): allowed workflow columns can change.
    expect(() => h.db.prepare("UPDATE print_attempts SET note = 'allowed note', failure_reason = NULL, updated_at = '2026-12-22T09:00:01.000Z' WHERE id = ?").run(firstId)).not.toThrow()
    // Identity/snapshot/action/numbering/hash/actor/created/reason/template/paper/copies columns are immutable.
    const identityPatches: Array<[string, unknown]> = [
      ['store_id', 'other-store'],
      ['document_type', 'receipt'],
      ['document_id', 'other-sale'],
      ['document_no', 'HACKED-0001'],
      ['document_date', '1999-01-01'],
      ['template_id', 'other-template'],
      ['template_name', 'Tampered template'],
      ['template_snapshot_json', '{}'],
      ['document_snapshot_json', '{"documentType":"invoice"}'],
      ['paper', 'a4'],
      ['copies', 1],
      ['action', 'reprint'],
      ['attempt_no', 99],
      ['request_fingerprint', 'tampered'],
      ['reason', 'tampered reason'],
      ['document_snapshot_sha256', '0'.repeat(64)],
      ['actor_user_id', 'other-user'],
      ['created_at', '1999-01-01T00:00:00.000Z'],
    ]
    for (const [column, value] of identityPatches) {
      expect(() => h.db.prepare(`UPDATE print_attempts SET ${column} = ? WHERE id = ?`).run(value as never, firstId), column).toThrowError(/identity and snapshot columns are immutable/)
    }
    // Nullable identity columns: NULL → value is rejected too (IS NOT, not <>).
    const anotherSale = await sale(h, s.cashier, cashSaleBody(para.productId, 1, 800, { idempotencyKey: 'trigger-nullable-guard' }))
    const second = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: anotherSale.sale.id, templateId: tpl.id })
    const secondId = second.body.attempt.id as string
    expect(() => h.db.prepare('UPDATE print_attempts SET reprint_of = ? WHERE id = ?').run(firstId, secondId)).toThrowError(/identity and snapshot columns are immutable/)
    expect(() => h.db.prepare("UPDATE print_attempts SET idempotency_key = 'late-key' WHERE id = ?").run(secondId)).toThrowError(/identity and snapshot columns are immutable/)
    expect(() => h.db.prepare('DELETE FROM print_attempts WHERE id = ?').run(secondId)).toThrowError(/history is retained/)

    // Drive the first attempt to a final status through the service, then nothing may change and it cannot be deleted.
    await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    const confirmed = await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })
    expect(confirmed.status).toBe(200)
    expect(() => h.db.prepare("UPDATE print_attempts SET status = 'failed' WHERE id = ?").run(firstId)).toThrowError(/final attempts are immutable/)
    expect(() => h.db.prepare("UPDATE print_attempts SET note = 'after final' WHERE id = ?").run(firstId)).toThrowError(/final attempts are immutable/)
    expect(() => h.db.prepare("UPDATE print_attempts SET failure_reason = 'x' WHERE id = ?").run(firstId)).toThrowError(/final attempts are immutable/)
    expect(() => h.db.prepare('DELETE FROM print_attempts WHERE id = ?').run(firstId)).toThrowError(/history is retained/)
    expect((h.db.prepare('SELECT status, note FROM print_attempts WHERE id = ?').get(firstId) as Record<string, unknown>)).toMatchObject({ status: 'confirmed', note: 'allowed note' })

    // Attempt-level audit trail stays readable (the guard only blocks UPDATE/DELETE).
    expect(attempts(h, 'invoice', saleId)).toHaveLength(1)
  })

  it('binds the idempotency key to the whole requested action (document, template, copies, reason, note, reprint reference)', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const tpl10x12 = templateByPaper(h, 'invoice', 'stockist_10x12')
    const tpl10x6 = templateByPaper(h, 'invoice', 'stockist_10x6')
    const job = (body: Record<string, unknown>) => request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send(body)
    const base = { documentType: 'invoice', documentId: saleId, templateId: tpl10x12.id, copies: 2, idempotencyKey: 'bind-key-1' }

    const first = await job(base)
    expect(first.status, JSON.stringify(first.body)).toBe(200)
    const firstId = first.body.attempt.id as string

    // Identical request → same attempt (idempotent retry).
    const identical = await job({ ...base })
    expect(identical.status).toBe(200)
    expect(identical.body.duplicate).toBe(true)
    expect(identical.body.attempt.id).toBe(firstId)
    expect(attempts(h)).toHaveLength(1)

    // Same key + same document but any different request field → 409 IDEMPOTENCY_KEY_REUSED (never a silent old attempt).
    const mismatches: Array<[string, Record<string, unknown>]> = [
      ['template', { ...base, templateId: tpl10x6.id }],
      ['copies', { ...base, copies: 1 }],
      ['action/reprint reference', { ...base, reprintOf: firstId, reason: 'Reprint with the same key' }],
      ['reason', { ...base, reason: 'Different reason' }],
      ['note', { ...base, note: 'Different note' }],
    ]
    for (const [label, body] of mismatches) {
      const res = await job(body)
      expect(res.status, label).toBe(409)
      expect(res.body.error.code, label).toBe('IDEMPOTENCY_KEY_REUSED')
      expect(attempts(h), label).toHaveLength(1)
      expect(count(h.db, 'SELECT COUNT(*) FROM audit_events'), label).toBeGreaterThan(0)
    }
    // A new key is accepted: because an attempt already exists this is a reprint and needs a reason.
    const newKeyNoReason = await job({ documentType: 'invoice', documentId: saleId, templateId: tpl10x12.id, copies: 2, idempotencyKey: 'bind-key-2' })
    expect(newKeyNoReason.status).toBe(400)
    expect(newKeyNoReason.body.error.code).toBe('REPRINT_REASON_REQUIRED')
    expect(attempts(h)).toHaveLength(1)
    const newKey = await job({ documentType: 'invoice', documentId: saleId, templateId: tpl10x12.id, copies: 2, idempotencyKey: 'bind-key-2', reason: 'Customer copy' })
    expect(newKey.status, JSON.stringify(newKey.body)).toBe(200)
    expect(newKey.body.attempt).toMatchObject({ action: 'reprint', attemptNo: 2 })
    expect(attempts(h)).toHaveLength(2)
  })

  it('mirrors print_events only when the dialog opens: prepared-only / prepared→failed = 0 rows; attempted attempts = exactly 1 row each; RPT-03 shows one row per attempt', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const saleA = (await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400, { idempotencyKey: 'mirror-sale-a' }))).sale.id as string
    const saleB = (await sale(h, s.cashier, cashSaleBody(para.productId, 2, 1600, { idempotencyKey: 'mirror-sale-b' }))).sale.id as string
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')
    const job = (saleId: string, key: string, extra: Record<string, unknown> = {}) => request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id, idempotencyKey: key, ...extra })
    const status = (id: string, body: Record<string, unknown>) => request(h.app).post(`/api/print/attempts/${id}/status`).set(authHeaders(s.cashier)).send(body)
    const events = (saleId: string) => h.db.prepare('SELECT * FROM print_events WHERE sale_id = ? ORDER BY rowid').all(saleId) as Array<Record<string, any>>

    // A: prepared, then failed directly (dialog never opened) → no print_events row at all.
    const a = await job(saleA, 'mirror-a')
    expect(a.status, JSON.stringify(a.body)).toBe(200)
    const aId = a.body.attempt.id as string
    expect(events(saleA)).toHaveLength(0)
    const aFailed = await status(aId, { status: 'failed', reason: 'Browser print dialog could not open' })
    expect(aFailed.status).toBe(200)
    expect(aFailed.body.status).toBe('failed')
    expect(events(saleA)).toHaveLength(0)

    // B: prepared → attempted → confirmed → exactly one print_events row (same id), even after confirm.
    const b = await job(saleB, 'mirror-b')
    expect(b.status, JSON.stringify(b.body)).toBe(200)
    const bId = b.body.attempt.id as string
    expect(events(saleB)).toHaveLength(0)
    expect((await status(bId, { status: 'attempted' })).status).toBe(200)
    expect(events(saleB)).toHaveLength(1)
    expect(events(saleB)[0]).toMatchObject({ id: bId, sale_id: saleB, kind: 'invoice', action: 'print' })
    // Repeating attempted is idempotent: no second event.
    expect((await status(bId, { status: 'attempted' })).status).toBe(200)
    expect(events(saleB)).toHaveLength(1)
    expect((await status(bId, { status: 'confirmed' })).status).toBe(200)
    expect(events(saleB)).toHaveLength(1)

    // C: reprint of B: prepared adds nothing; attempted adds the second event; failed after attempted keeps it at 2.
    const c = await job(saleB, 'mirror-c', { reprintOf: bId, reason: 'Customer copy' })
    expect(c.status, JSON.stringify(c.body)).toBe(200)
    const cId = c.body.attempt.id as string
    expect(events(saleB)).toHaveLength(1)
    expect((await status(cId, { status: 'attempted' })).status).toBe(200)
    expect(events(saleB)).toHaveLength(2)
    expect(events(saleB)[1]).toMatchObject({ id: cId, sale_id: saleB, kind: 'invoice', action: 'reprint' })
    expect((await status(cId, { status: 'failed', reason: 'Paper out' })).status).toBe(200)
    expect(events(saleB)).toHaveLength(2)

    // History still shows the prepared→failed attempt A (print_events is not the attempt log).
    const hist = await request(h.app).get(`/api/print/attempts?documentType=invoice&documentId=${saleA}&limit=50`).set(authHeaders(s.cashier))
    expect(hist.body.total).toBe(1)
    expect(hist.body.items[0]).toMatchObject({ id: aId, status: 'failed', failureReason: 'Browser print dialog could not open' })
    // Legacy receipt reprint counter is unaffected: no kind='receipt' events exist for either sale.
    expect(count(h.db, "SELECT COUNT(*) FROM print_events WHERE sale_id IN (?, ?) AND kind = 'receipt'", saleA, saleB)).toBe(0)
    // The full lifecycle still exists in audit_events.
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE entity_id = ? AND action LIKE 'print.job.%'", aId)).toBe(2)
    expect(count(h.db, "SELECT COUNT(*) FROM audit_events WHERE entity_id = ? AND action LIKE 'print.job.%'", bId)).toBe(3)
    // RPT-03 operator feed: one row per attempt —
    //  • dialog-opened attempts (B print, C reprint) are represented once by their print_events row;
    //  • the failed-before-dialog attempt (A) has no print_events row and appears once via its print.job.failed audit row
    //    (never three lifecycle rows, never silently missing from the combined feed).
    const audit = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&limit=500').set(authHeaders(s.owner))
    expect(audit.status).toBe(200)
    const allFeed = audit.body.items as Array<Record<string, any>>
    const feed = allFeed.filter((i) => i.source === 'print')
    expect(feed.filter((i) => i.entityId === saleA)).toHaveLength(0)
    expect(feed.filter((i) => i.entityId === saleB).map((i) => i.action).sort()).toEqual(['print.print', 'print.reprint'])
    // Lifecycle audit rows are keyed by attempt id (entityType print_attempt), print_events rows by sale id.
    const aLifecycle = allFeed.filter((i) => i.entityType === 'print_attempt' && i.entityId === aId)
    expect(aLifecycle).toHaveLength(1)
    expect(aLifecycle[0]).toMatchObject({ action: 'print.job.failed', source: 'audit', entityType: 'print_attempt', entityId: aId })
    const saleBPrint = allFeed.filter((i) => i.source === 'print' && i.entityId === saleB)
    expect(saleBPrint.map((i) => i.action).sort()).toEqual(['print.print', 'print.reprint'])
    // Dialog-opened attempts B and C have no print.job.* row in the combined feed (their print_events row is the one representation).
    expect(allFeed.filter((i) => i.entityType === 'print_attempt' && (i.entityId === bId || i.entityId === cId))).toHaveLength(0)

    // F6: an explicit action filter is a faithful audit view — print.job.* lifecycle rows are returned, never zeroed.
    const failedAudit = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=print.job.failed&limit=500').set(authHeaders(s.owner))
    expect(failedAudit.status).toBe(200)
    expect(failedAudit.body.items.every((i: Record<string, any>) => i.action === 'print.job.failed' && i.source === 'audit')).toBe(true)
    expect(failedAudit.body.items.map((i: Record<string, any>) => i.entityId).sort()).toEqual([aId, cId].sort())
    const preparedAudit = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=print.job.prepared&limit=500').set(authHeaders(s.owner))
    expect(preparedAudit.status).toBe(200)
    expect(preparedAudit.body.items.map((i: Record<string, any>) => i.entityId).sort()).toEqual([aId, bId].sort())
    const confirmedAudit = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=print.job.confirmed&limit=500').set(authHeaders(s.owner))
    expect(confirmedAudit.status).toBe(200)
    expect(confirmedAudit.body.items).toHaveLength(1)
    expect(confirmedAudit.body.items[0]).toMatchObject({ action: 'print.job.confirmed', entityId: bId })
    const attemptedAudit = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=print.job.attempted&limit=500').set(authHeaders(s.owner))
    expect(attemptedAudit.status).toBe(200)
    expect(attemptedAudit.body.items.map((i: Record<string, any>) => i.entityId).sort()).toEqual([bId, cId].sort())
    // The print.* action filters still return the dialog-opened attempt rows (unchanged).
    const printOnly = await request(h.app).get('/api/reports/audit?from=2026-12-22&to=2026-12-22&action=print.reprint&limit=500').set(authHeaders(s.owner))
    expect(printOnly.body.items).toHaveLength(1)
    expect(printOnly.body.items[0]).toMatchObject({ action: 'print.reprint', source: 'print', entityId: saleB })
  })

  it('replays an idempotent reprint with the same REPRINT reference and snapshot comparison (invoice + receipt)', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')
    const receiptTpl = templateByPaper(h, 'receipt', 'thermal_80')

    // Invoice: print #1 → confirmed; reprint with a key; replay the identical request.
    const first = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })
    const firstId = first.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    await request(h.app).post(`/api/print/attempts/${firstId}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })
    const reprintBody = { documentType: 'invoice', documentId: saleId, reprintOf: firstId, reason: 'Customer lost the first copy', idempotencyKey: 'replay-reprint-invoice' }
    const reprint = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send(reprintBody)
    expect(reprint.status, JSON.stringify(reprint.body)).toBe(200)
    expect(reprint.body.attempt).toMatchObject({ action: 'reprint', attemptNo: 2, reprintOf: firstId })
    expect(reprint.body.originalSnapshotMatches).toBe(true)
    expect(reprint.body.html).toContain('REPRINT of original print attempt #1')
    const replay = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send(reprintBody)
    expect(replay.status).toBe(200)
    expect(replay.body.duplicate).toBe(true)
    expect(replay.body.attempt.id).toBe(reprint.body.attempt.id)
    // Replay HTML is identical to the original reprint response: REPRINT badge + banner + same hash comparison.
    expect(replay.body.html).toContain('REPRINT of original print attempt #1')
    expect(replay.body.html).toContain('REPRINT')
    expect(replay.body.html).toBe(reprint.body.html)
    expect(replay.body.originalSnapshotMatches).toBe(true)

    // Receipt: first print → confirmed; reprintOf → HTML references the original attempt; replay identical.
    const r1 = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'receipt', documentId: saleId, templateId: receiptTpl.id })
    expect(r1.status, JSON.stringify(r1.body)).toBe(200)
    const r1Id = r1.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${r1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    await request(h.app).post(`/api/print/attempts/${r1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })
    const rBody = { documentType: 'receipt', documentId: saleId, reprintOf: r1Id, reason: 'Duplicate receipt', idempotencyKey: 'replay-reprint-receipt' }
    const r2 = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send(rBody)
    expect(r2.status, JSON.stringify(r2.body)).toBe(200)
    expect(r2.body.html).toContain('REPRINT of original print attempt #1')
    const r2Replay = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send(rBody)
    expect(r2Replay.status).toBe(200)
    expect(r2Replay.body.duplicate).toBe(true)
    expect(r2Replay.body.html).toBe(r2.body.html)
    expect(r2Replay.body.html).toContain('REPRINT of original print attempt #1')
    expect(r2Replay.body.originalSnapshotMatches).toBe(true)
  })

  it('voided sales: invoice/challan preview & print are blocked; receipts are marked VOIDED; reprint of a pre-void attempt is blocked', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')
    const challanTpl = templateByPaper(h, 'challan', 'stockist_10x12')
    const receiptTpl = templateByPaper(h, 'receipt', 'thermal_80')
    const preview = (body: Record<string, unknown>) => request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send(body)
    const job = (body: Record<string, unknown>) => request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send(body)
    const voidSale = (saleIdValue: string, key: string) => request(h.app).post(`/api/sales/${saleIdValue}/void`).set(authHeaders(s.owner)).send({ idempotencyKey: key, reason: 'Entered by mistake — synthetic void test' })

    // Before void: invoice & challan preview fine; print invoice #1 → attempted → confirmed (and a receipt attempt too).
    expect((await preview({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })).status).toBe(200)
    expect((await preview({ documentType: 'challan', documentId: saleId, templateId: challanTpl.id })).status).toBe(200)
    const inv1 = await job({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })
    const inv1Id = inv1.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${inv1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    await request(h.app).post(`/api/print/attempts/${inv1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })

    const voided = await voidSale(saleId, 'void-after-print-1')
    expect(voided.status, JSON.stringify(voided.body)).toBe(200)

    // After void: invoice/challan preview + new jobs rejected with 409 SALE_NOT_POSTED.
    const pInv = await preview({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })
    expect(pInv.status).toBe(409)
    expect(pInv.body.error.code).toBe('SALE_NOT_POSTED')
    const pCh = await preview({ documentType: 'challan', documentId: saleId, templateId: challanTpl.id })
    expect(pCh.status).toBe(409)
    expect(pCh.body.error.code).toBe('SALE_NOT_POSTED')
    const jInv = await job({ documentType: 'invoice', documentId: saleId, templateId: tpl.id, idempotencyKey: 'void-new-invoice-job' })
    expect(jInv.status).toBe(409)
    expect(jInv.body.error.code).toBe('SALE_NOT_POSTED')
    const jCh = await job({ documentType: 'challan', documentId: saleId, templateId: challanTpl.id, idempotencyKey: 'void-new-challan-job' })
    expect(jCh.status).toBe(409)
    expect(jCh.body.error.code).toBe('SALE_NOT_POSTED')

    // A reprint of the pre-void invoice attempt must not re-present the old snapshot as a valid tax invoice.
    const reprintVoided = await job({ documentType: 'invoice', documentId: saleId, reprintOf: inv1Id, reason: 'Should be blocked' })
    expect(reprintVoided.status).toBe(409)
    expect(reprintVoided.body.error.code).toBe('SALE_VOIDED')

    // Receipt for a voided sale is allowed but clearly tagged VOIDED (existing receipt renderer), never a normal receipt.
    const pRc = await preview({ documentType: 'receipt', documentId: saleId, templateId: receiptTpl.id })
    expect(pRc.status, JSON.stringify(pRc.body)).toBe(200)
    expect(pRc.body.html).toContain('Voided')
    const jRc = await job({ documentType: 'receipt', documentId: saleId, templateId: receiptTpl.id, idempotencyKey: 'void-receipt-job' })
    expect(jRc.status).toBe(200)
    expect(jRc.body.html).toContain('Voided')

    // Separate sale: print a normal receipt before voiding, then a reprintOf that receipt is blocked.
    const second = await sale(h, s.cashier, cashSaleBody(para.productId, 1, 800, { idempotencyKey: 'void-second-sale' }))
    const secondId = second.sale.id as string
    const r1 = await job({ documentType: 'receipt', documentId: secondId, templateId: receiptTpl.id })
    expect(r1.status).toBe(200)
    const r1Id = r1.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${r1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    expect((await voidSale(secondId, 'void-after-receipt-1')).status).toBe(200)
    const rVoid = await job({ documentType: 'receipt', documentId: secondId, reprintOf: r1Id, reason: 'Pre-void receipt reprint' })
    expect(rVoid.status).toBe(409)
    expect(rVoid.body.error.code).toBe('SALE_VOIDED')
  })

  it('blocks invoice/challan printing while a digital tender is pending; after confirmation the original invoice reprints with a matching hash; receipt qualification is explicit', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const q = await request(h.app).post('/api/sales/quote').set(authHeaders(s.cashier)).send({ items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }] })
    const total = q.body.totals.totalPaise as number
    expect(total).toBe(2400)
    const created = await sale(h, s.cashier, {
      idempotencyKey: 'pending-tender-sale',
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 3 }],
      tenders: [
        { mode: 'cash', amountPaise: 1000, tenderedPaise: 1000 },
        { mode: 'upi', amountPaise: 1400, reference: 'UPI-PENDING-1' },
      ],
    })
    const saleId = created.sale.id as string
    const upiTender = (created.tenders as Array<Record<string, any>>).find((t) => t.mode === 'upi')!
    expect(upiTender.status).toBe('pending')
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')
    const receiptTpl = templateByPaper(h, 'receipt', 'thermal_80')
    const preview = (body: Record<string, unknown>) => request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send(body)
    const job = (body: Record<string, unknown>) => request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send(body)

    // Pending UPI: invoice/challan blocked (settlement is not final yet).
    for (const [documentType, templateId] of [['invoice', tpl.id], ['challan', templateByPaper(h, 'challan', 'stockist_10x12').id]] as Array<[string, string]>) {
      const p = await preview({ documentType, documentId: saleId, templateId })
      expect(p.status, documentType).toBe(409)
      expect(p.body.error.code, documentType).toBe('PENDING_TENDER')
      const j = await job({ documentType, documentId: saleId, templateId, idempotencyKey: `pending-${documentType}-job` })
      expect(j.status, documentType).toBe(409)
      expect(j.body.error.code, documentType).toBe('PENDING_TENDER')
    }
    // Receipt is allowed while pending (it shows the pending tender/settlement as at print time).
    const rc1 = await job({ documentType: 'receipt', documentId: saleId, templateId: receiptTpl.id, idempotencyKey: 'pending-receipt-1' })
    expect(rc1.status, JSON.stringify(rc1.body)).toBe(200)
    const rc1Id = rc1.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${rc1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    await request(h.app).post(`/api/print/attempts/${rc1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })

    // Confirm the pending UPI tender → the invoice becomes printable.
    const confirm = await request(h.app).post(`/api/tenders/${upiTender.id}/confirm`).set(authHeaders(s.cashier)).send({ note: 'Bank SMS matched — synthetic' })
    expect(confirm.status, JSON.stringify(confirm.body)).toBe(200)
    expect((await preview({ documentType: 'invoice', documentId: saleId, templateId: tpl.id })).status).toBe(200)
    const inv1 = await job({ documentType: 'invoice', documentId: saleId, templateId: tpl.id, idempotencyKey: 'confirmed-invoice-1' })
    expect(inv1.status, JSON.stringify(inv1.body)).toBe(200)
    const inv1Id = inv1.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${inv1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    await request(h.app).post(`/api/print/attempts/${inv1Id}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })
    const invReprint = await job({ documentType: 'invoice', documentId: saleId, reprintOf: inv1Id, reason: 'Customer copy after UPI confirmation' })
    expect(invReprint.status, JSON.stringify(invReprint.body)).toBe(200)
    // Invoice printed after confirmation is stable: the reprint's live-source hash still matches.
    expect(invReprint.body.originalSnapshotMatches).toBe(true)
    expect(invReprint.body.html).toContain('REPRINT of original print attempt #1')

    // Receipt printed while pending is explicitly NOT hash-stable after tender confirmation:
    // its stored snapshot keeps the pending state, the live source now has confirmed settlement → false, and the
    // stored snapshot is unchanged (original reprint still shows the original pending settlement).
    const rcReprint = await job({ documentType: 'receipt', documentId: saleId, reprintOf: rc1Id, reason: 'Original receipt copy' })
    expect(rcReprint.status, JSON.stringify(rcReprint.body)).toBe(200)
    expect(rcReprint.body.originalSnapshotMatches).toBe(false)
    expect(rcReprint.body.html).toContain('REPRINT of original print attempt #1')
    const rcRow = h.db.prepare('SELECT document_snapshot_json, document_snapshot_sha256 FROM print_attempts WHERE id = ?').get(rc1Id) as { document_snapshot_json: string; document_snapshot_sha256: string }
    expect(documentSnapshotHash(JSON.parse(rcRow.document_snapshot_json))).toBe(rcRow.document_snapshot_sha256)
  })

  it('stores a document_snapshot_sha256 that always equals hash(document_snapshot_json) for receipt/invoice/challan/order/statement (print + reprint)', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier', 'accountant'])
    const para = para80(h.db)
    const created = await sale(h, s.cashier, cashSaleBody(para.productId, 3, 2400))
    const saleId = created.sale.id as string
    const cust = createCustomer(h.db, { name: 'Synthetic Hash Party', creditLimitPaise: 500000 })
    const credit = await sale(h, s.cashier, { idempotencyKey: 'hash-credit-sale', customerId: cust, items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'credit', amountPaise: 800 }] })
    const op = createOrderProduct(h, { sku: 'TEST-PRINT-HASH', name: 'Synthetic Hash Order Item', lotQtyBase: 20 })
    const order = await request(h.app).post('/api/staff-orders').set(authHeaders(s.cashier)).send({ idempotencyKey: 'hash-order-1', source: 'phone', customerName: 'Hash Order Customer', customerPhone: '9000000201', consentContact: false, fulfillmentType: 'pickup', lines: [{ productId: op.productId, unitCode: 'tablet', qtyUnits: 1 }] })
    expect(order.status).toBe(200)

    const job = (body: Record<string, unknown>, session = s.cashier) => request(h.app).post('/api/print/jobs').set(authHeaders(session)).send(body)
    const tplFor = (documentType: string, paper: string) => templateByPaper(h, documentType, paper).id as string

    const r1 = await job({ documentType: 'receipt', documentId: saleId, templateId: tplFor('receipt', 'thermal_80') })
    expect(r1.status, JSON.stringify(r1.body)).toBe(200)
    const r1Id = r1.body.attempt.id as string
    const r2 = await job({ documentType: 'receipt', documentId: saleId, reprintOf: r1Id, reason: 'Receipt reprint for hash test' })
    expect(r2.status, JSON.stringify(r2.body)).toBe(200)
    expect(r2.body.originalSnapshotMatches).toBe(true)
    const inv = await job({ documentType: 'invoice', documentId: saleId, templateId: tplFor('invoice', 'stockist_10x12') })
    expect(inv.status).toBe(200)
    const invId = inv.body.attempt.id as string
    const invRe = await job({ documentType: 'invoice', documentId: saleId, reprintOf: invId, reason: 'Invoice reprint for hash test' })
    expect(invRe.status).toBe(200)
    expect(invRe.body.originalSnapshotMatches).toBe(true)
    const ch = await job({ documentType: 'challan', documentId: saleId, templateId: tplFor('challan', 'stockist_10x12') })
    expect(ch.status).toBe(200)
    const ord = await job({ documentType: 'order', documentId: order.body.id, templateId: tplFor('order', 'stockist_10x12') })
    expect(ord.status).toBe(200)
    const ordId = ord.body.attempt.id as string
    const ordRe = await job({ documentType: 'order', documentId: order.body.id, reprintOf: ordId, reason: 'Order reprint for hash test' })
    expect(ordRe.status).toBe(200)
    const stmt = await job({ documentType: 'collection_statement', documentId: cust, templateId: tplFor('collection_statement', 'stockist_10x12') }, s.accountant)
    expect(stmt.status, JSON.stringify(stmt.body)).toBe(200)
    const stmtId = stmt.body.attempt.id as string
    const stmtRe = await job({ documentType: 'collection_statement', documentId: cust, reprintOf: stmtId, reason: 'Statement reprint for hash test' }, s.accountant)
    expect(stmtRe.status).toBe(200)

    const rows = h.db.prepare('SELECT id, document_type, action, document_snapshot_json, document_snapshot_sha256 FROM print_attempts WHERE store_id = ? ORDER BY rowid').all(storeIdOf(h)) as Array<Record<string, any>>
    expect(rows.length).toBeGreaterThanOrEqual(9)
    for (const row of rows) {
      const stored = JSON.parse(row.document_snapshot_json)
      expect(documentSnapshotHash(stored), `${row.document_type}/${row.action}/${row.id}`).toBe(row.document_snapshot_sha256)
    }
    // Receipt stored snapshots are render-free: the render-only reprint flags never leak into the stored model.
    const receiptStored = rows.filter((r) => r.document_type === 'receipt')
    expect(receiptStored.length).toBe(2)
    for (const row of receiptStored) {
      const stored = JSON.parse(row.document_snapshot_json)
      expect(stored.receiptModel).toMatchObject({ reprint: false, reprintCount: 0 })
    }
    // Invoice/challan/order/statement snapshots are stable for an unchanged source.
    expect(invRe.body.originalSnapshotMatches).toBe(true)
    // A new credit sale changes the ledger statement's live source: a fresh statement print differs from the stored one.
    await sale(h, s.cashier, { idempotencyKey: 'hash-credit-sale-2', customerId: cust, items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }], tenders: [{ mode: 'credit', amountPaise: 800 }] })
    const stmtRe2 = await job({ documentType: 'collection_statement', documentId: cust, reprintOf: stmtId, reason: 'Earlier statement copy' }, s.accountant)
    expect(stmtRe2.status).toBe(200)
    expect(stmtRe2.body.originalSnapshotMatches).toBe(false)
    // No business write from any of the above.
    expect(count(h.db, 'SELECT COUNT(*) FROM sales')).toBe(3)
  })

  it('escapes hostile text in every printable field (API-level customer name + sale note, invoice preview)', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)
    const hostileName = '<img src=x onerror=alert(1)> "Rogue & Sons"'
    const hostileNote = '<script>alert("note")</script>'
    const cust = createCustomer(h.db, { name: hostileName, creditLimitPaise: 500000 })
    const q = await request(h.app).post('/api/sales/quote').set(authHeaders(s.cashier)).send({ customerId: cust, items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }] })
    const created = await sale(h, s.cashier, {
      idempotencyKey: 'xss-sale-1',
      customerId: cust,
      notes: hostileNote,
      items: [{ productId: para.productId, unitCode: 'tablet', qtyUnits: 1 }],
      tenders: [{ mode: 'credit', amountPaise: q.body.totals.totalPaise }],
    })
    const tpl = templateByPaper(h, 'invoice', 'stockist_10x12')
    const preview = await request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: created.sale.id, templateId: tpl.id })
    expect(preview.status, JSON.stringify(preview.body)).toBe(200)
    const html = preview.body.html as string
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('&lt;script&gt;alert(&quot;note&quot;)&lt;/script&gt;')
    // Template name/notes/printer hint are not injected into the document HTML.
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script')
  })

  it('caps a shared barcode with more than 20 active variants: explicit ambiguity, first 20 shown, truthful count, audit', async () => {
    const h = harness()
    const s = await sessions(h, ['cashier'])
    const barcode = '8900000099999'
    for (let i = 0; i < 21; i++) {
      const p = createTestProduct(h.db, { sku: `TEST-SHARED-${String(i).padStart(2, '0')}`, name: `Synthetic Shared Barcode ${i}`, packSizeBase: 1, lots: [{ batch: `SB-${i}`, expiry: '2027-06-30', qty: 5, mrpPaise: 1000, costMicros: 500_000_000 }] })
      h.db.prepare('UPDATE products SET barcode = ? WHERE id = ?').run(barcode, p.productId)
    }
    const before = businessSnapshot(h)
    const res = await request(h.app).post('/api/scan/resolve').set(authHeaders(s.cashier)).send({ code: barcode })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.kind).toBe('ambiguous')
    expect(res.body.requiresExplicitSelection).toBe(true)
    expect(res.body.product).toBeUndefined()
    expect(res.body.totalMatches).toBe(21)
    expect(res.body.truncated).toBe(true)
    expect(res.body.items).toHaveLength(20)
    expect(res.body.message).toContain('21')
    expect(res.body.message).toContain('only the first 20 are shown')
    expect(res.body.message).toContain('nothing was selected automatically')
    const audit = h.db.prepare("SELECT after_json FROM audit_events WHERE action = 'scan.code.resolved' ORDER BY rowid DESC LIMIT 1").get() as { after_json: string }
    expect(JSON.parse(audit.after_json)).toMatchObject({ kind: 'ambiguous', matchCount: 21, shownCount: 20, truncated: true })
    // Still no sale/stock/reservation from scanning.
    const after = businessSnapshot(h)
    expect({ ...after, auditEvents: 0 }).toEqual({ ...before, auditEvents: 0 })
  })
})

describe('SYS-12 × STK-01 — wholesale paid/free snapshots in printed invoice/challan/receipt', () => {
  it('prints paid quantity, free quantity and the wholesale basis from the STK-01 sale snapshots (invoice, challan, receipt, reprint)', async () => {
    const h = harness()
    const s = await sessions(h, ['owner', 'cashier'])
    const para = para80(h.db)

    // STK-01 setup: record the synthetic zero-value free-supply policy, a wholesale rate rule and a 1+1 pack scheme.
    const put = await request(h.app).put('/api/wholesale/settings').set(authHeaders(s.owner)).send({ schemeGstPolicy: 'zero_value_free_supply', policyReference: 'SYNTH-PRINT-2026-12-23', attestation: true })
    expect(put.status, JSON.stringify(put.body)).toBe(200)
    const rule = await request(h.app).post('/api/wholesale/price-rules').set(authHeaders(s.owner)).send({ code: 'PRINT-WR', name: 'Print wholesale rate', basis: 'wholesale_rate', ratePaise: 5000, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' })
    expect(rule.status, JSON.stringify(rule.body)).toBe(200)
    const scheme = await request(h.app).post('/api/wholesale/schemes').set(authHeaders(s.owner)).send({ code: 'PRINT1+1', name: 'Print 1 paid + 1 free pack', productId: para.productId, applyUnitCode: 'pack', paidQtyUnits: 1, freeQtyUnits: 1, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' })
    expect(scheme.status, JSON.stringify(scheme.body)).toBe(200)

    const cust = createCustomer(h.db, { name: 'Synthetic Wholesale Print Party', creditLimitPaise: 500000, customerType: 'business' })
    const items = [{ productId: para.productId, unitCode: 'pack', qtyUnits: 1, tradeSchemeId: scheme.body.id, freeQtyUnits: 1 }]
    const quote = await request(h.app).post('/api/sales/quote').set(authHeaders(s.cashier)).send({ saleMode: 'wholesale', customerId: cust, items })
    expect(quote.status, JSON.stringify(quote.body)).toBe(200)
    expect(quote.body.wholesale.lines[0]).toMatchObject({ paidQtyUnits: 1, freeQtyUnits: 1, paidQtyBase: 10, freeQtyBase: 10 })
    const total = quote.body.totals.totalPaise as number
    const created = await sale(h, s.cashier, { saleMode: 'wholesale', idempotencyKey: 'wholesale-print-sale', customerId: cust, items, tenders: [{ mode: 'credit', amountPaise: total }] })
    const saleId = created.sale.id as string
    expect(created.sale.sale_mode).toBe('wholesale')

    const invoiceTpl = templateByPaper(h, 'invoice', 'stockist_10x12')
    const challanTpl = templateByPaper(h, 'challan', 'stockist_10x12')
    const receiptTpl = templateByPaper(h, 'receipt', 'thermal_80')
    const preview = (body: Record<string, unknown>) => request(h.app).post('/api/print/preview').set(authHeaders(s.cashier)).send(body)

    // Invoice: paid Qty 1 pack, Free 1 (real STK-01 free quantity, no longer "—"); charged value is paid-only.
    const inv = await preview({ documentType: 'invoice', documentId: saleId, templateId: invoiceTpl.id })
    expect(inv.status, JSON.stringify(inv.body)).toBe(200)
    const invHtml = inv.body.html as string
    const invRow = invHtml.split('<tr>').find((r) => r.includes('Test Para 80') && r.includes('item-name'))
    expect(invRow, 'invoice item row').toBeTruthy()
    expect(invRow).toContain('<td class="num">1 <span class="unit">pack</span></td><td class="num">1</td>')
    expect(invRow).toContain('₹50.00') // wholesale_rate 5000 paise per pack
    expect(invHtml).toContain('Grand total')
    expect(invHtml).not.toContain('>—</td><td class="num">1</td>') // free cell is a real quantity, not the "—" placeholder

    // Delivery challan: same paid + free quantities, no amounts.
    const ch = await preview({ documentType: 'challan', documentId: saleId, templateId: challanTpl.id })
    expect(ch.status, JSON.stringify(ch.body)).toBe(200)
    const chRow = (ch.body.html as string).split('<tr>').find((r) => r.includes('Test Para 80') && r.includes('item-name'))
    expect(chRow, 'challan item row').toBeTruthy()
    expect(chRow).toContain('<td class="num">1 <span class="unit">pack</span></td><td class="num">1</td>')
    expect(ch.body.html).toContain('NOT A TAX INVOICE')

    // Receipt: reuses the STK-01 receipt renderer, which prints “+ 1 free” and the price-basis/scheme snapshot.
    const rc = await preview({ documentType: 'receipt', documentId: saleId, templateId: receiptTpl.id })
    expect(rc.status, JSON.stringify(rc.body)).toBe(200)
    const rcHtml = rc.body.html as string
    expect(rcHtml).toContain('Test Para 80')
    expect(rcHtml).toContain('+ 1 free')
    expect(rcHtml).toContain('Basis Wholesale rate')
    expect(rcHtml).toContain('Scheme PRINT1+1')
    expect(rcHtml).toContain('zero-value free supply')

    // Print job stores the paid/free snapshot and the reprint keeps it.
    const job = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, templateId: invoiceTpl.id, idempotencyKey: 'wholesale-print-1' })
    expect(job.status, JSON.stringify(job.body)).toBe(200)
    const jobId = job.body.attempt.id as string
    await request(h.app).post(`/api/print/attempts/${jobId}/status`).set(authHeaders(s.cashier)).send({ status: 'attempted' })
    await request(h.app).post(`/api/print/attempts/${jobId}/status`).set(authHeaders(s.cashier)).send({ status: 'confirmed' })
    const stored = h.db.prepare('SELECT document_snapshot_json, document_snapshot_sha256 FROM print_attempts WHERE id = ?').get(jobId) as { document_snapshot_json: string; document_snapshot_sha256: string }
    const storedDoc = JSON.parse(stored.document_snapshot_json)
    expect(storedDoc.items[0]).toMatchObject({ qty: 1, freeQty: 1, unitLabel: 'pack' })
    expect(documentSnapshotHash(storedDoc)).toBe(stored.document_snapshot_sha256)
    const rep = await request(h.app).post('/api/print/jobs').set(authHeaders(s.cashier)).send({ documentType: 'invoice', documentId: saleId, reprintOf: jobId, reason: 'Wholesale customer copy' })
    expect(rep.status, JSON.stringify(rep.body)).toBe(200)
    const repRow = (rep.body.html as string).split('<tr>').find((r) => r.includes('Test Para 80') && r.includes('item-name'))
    expect(repRow).toContain('<td class="num">1 <span class="unit">pack</span></td><td class="num">1</td>')
    expect(rep.body.originalSnapshotMatches).toBe(true)

    // Retail path is unchanged: 0 free qty and the historical unit label (already covered by the other tests).
    const retail = await preview({ documentType: 'invoice', documentId: (await sale(h, s.cashier, cashSaleBody(para.productId, 2, 1600, { idempotencyKey: 'retail-after-wholesale' }))).sale.id, templateId: invoiceTpl.id })
    expect(retail.status).toBe(200)
    expect(retail.body.html).not.toContain('+ 1 free')
  })
})
