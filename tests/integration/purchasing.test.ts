import { afterEach, describe, expect, it } from 'vitest'
import request from 'supertest'
import { DEMO, authHeaders, login, makeHarness, type TestHarness } from '../helpers/app'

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

function line(h: TestHarness, overrides: Record<string, unknown> = {}, sku = 'DEMO-PARA-500'): Record<string, unknown> {
  return {
    productId: productIdOf(h, sku),
    batchNo: 'BATCH-1',
    expiryDate: '2027-06-30',
    qtyUnits: 10,
    freeUnits: 0,
    unitCode: 'pack',
    ptrPaise: 6000,
    mrpPaise: 8000,
    taxRateBp: 0,
    ...overrides,
  }
}

function baseDraft(h: TestHarness, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    supplierId: supplierIdOf(h, 'SUP-01'),
    invoiceNo: 'PUR/2026/0001',
    invoiceDate: '2026-12-22',
    paymentMode: 'credit',
    lines: [line(h)],
    ...overrides,
  }
}

async function createDraft(h: TestHarness, owner: Awaited<ReturnType<typeof login>>, overrides: Record<string, unknown> = {}) {
  return request(h.app).post('/api/purchases').set(authHeaders(owner)).send(baseDraft(h, overrides))
}

async function postPurchase(
  h: TestHarness,
  owner: Awaited<ReturnType<typeof login>>,
  id: string,
  key: string,
  extra: Record<string, unknown> = {},
) {
  return request(h.app).post(`/api/purchases/${id}/post`).set(authHeaders(owner)).send({ idempotencyKey: key, ...extra })
}

describe('PUR-02/PUR-07 manual draft validation and atomic credit posting', () => {
  it('posts 10+2 strips @6000 paise into 120 base units at 500000000 micros/base with one lot, movement and payable', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const supplierId = supplierIdOf(h, 'SUP-01')
    const productId = productIdOf(h, 'DEMO-PARA-500')
    const beforeSaleable = count(h, "SELECT COALESCE(SUM(qty_delta),0) AS c FROM stock_movements WHERE product_id = ? AND state = 'saleable'", productId)

    const created = await createDraft(h, owner, {
      invoiceNo: 'DD/2026/0042',
      declaredTotalPaise: 60000,
      lines: [line(h, { batchNo: 'PUR-A', freeUnits: 2 })],
    })
    expect(created.status).toBe(200)
    expect(created.body.purchase.status).toBe('draft')
    expect(created.body.validation.valid).toBe(true)
    expect(created.body.purchase.total_paise).toBe(60000)
    expect(created.body.purchase.taxable_paise).toBe(60000)
    expect(created.body.purchase.tax_paise).toBe(0)
    const purchaseId = created.body.purchase.id as string
    const draftLine = created.body.lines[0]
    expect(draftLine).toMatchObject({
      product_name_text: 'Demo Para 500',
      qty_units: 10,
      free_units: 2,
      accepted_units: 10,
      rejected_units: 0,
      unit_code: 'pack',
      unit_factor: 10,
      qty_base: 100,
      free_base: 20,
      accepted_base: 100,
      ptr_paise: 6000,
      mrp_paise: 8000,
      taxable_paise: 60000,
      tax_paise: 0,
      line_total_paise: 60000,
      effective_unit_cost_micros: 500000000,
    })
    expect(created.body.lots).toHaveLength(0)

    // POST validates; posting is gated by purchase.post (owner) + idempotency key.
    const validated = await request(h.app).post(`/api/purchases/${purchaseId}/validate`).set(authHeaders(owner)).send({})
    expect(validated.status).toBe(200)
    expect(validated.body.validation.valid).toBe(true)

    const posted = await postPurchase(h, owner, purchaseId, 'post-key-1')
    expect(posted.status).toBe(200)
    expect(posted.body.purchase.status).toBe('posted')
    expect(posted.body.purchase.payment_amount_paise).toBe(0)
    expect(posted.body.purchase.total_paise).toBe(60000)
    expect(posted.body.purchase.posted_by).toBeTruthy()
    expect(posted.body.lots).toHaveLength(1)
    const lot = posted.body.lots[0]
    expect(lot).toMatchObject({
      batch_no: 'PUR-A',
      expiry_date: '2027-06-30',
      mrp_paise: 8000,
      pack_size_base: 10,
      landed_cost_micros: 500000000,
      received_base_qty: 120,
      supplier_id: supplierId,
      purchase_id: purchaseId,
    })
    expect(lot.rack).toBe('A-01') // product default rack

    const movements = h.db
      .prepare('SELECT type, state, qty_delta, source_type, source_id, business_date, actor_user_id FROM stock_movements WHERE lot_id = ?')
      .all(lot.id) as Array<Record<string, unknown>>
    expect(movements).toEqual([
      expect.objectContaining({
        type: 'purchase_receipt',
        state: 'saleable',
        qty_delta: 120,
        source_type: 'purchase',
        source_id: purchaseId,
        business_date: '2026-12-22',
      }),
    ])
    expect(count(h, "SELECT COALESCE(SUM(qty_delta),0) AS c FROM stock_movements WHERE product_id = ? AND state = 'saleable'", productId)).toBe(beforeSaleable + 120)

    // Credit purchase: one positive supplier ledger entry, no payment/allocation.
    const ledger = h.db.prepare("SELECT * FROM ledger_entries WHERE store_id = ? AND doc_type = 'purchase' AND doc_id = ?").all(storeIdOf(h), purchaseId) as Array<Record<string, unknown>>
    expect(ledger).toHaveLength(1)
    expect(ledger[0]).toMatchObject({ party_type: 'supplier', party_id: supplierId, entry_type: 'purchase', doc_no: 'DD/2026/0042', amount_paise: 60000 })
    expect(count(h, 'SELECT COUNT(*) AS c FROM payments WHERE reference = ?', `purchase:${purchaseId}`)).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM allocations WHERE entry_id = ?', ledger[0].id)).toBe(0)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'purchase.posted' AND entity_id = ?", purchaseId)).toBe(1)

    // Idempotent retry: same key + same request returns the same purchase and
    // creates no second lot/movement/ledger/audit row.
    const retry = await postPurchase(h, owner, purchaseId, 'post-key-1')
    expect(retry.status).toBe(200)
    expect(retry.body.purchase.id).toBe(purchaseId)
    expect(retry.body.purchase.status).toBe('posted')
    expect(retry.body.lots).toHaveLength(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots WHERE purchase_id = ?', purchaseId)).toBe(1)
    expect(count(h, "SELECT COUNT(*) AS c FROM stock_movements WHERE source_id = ? AND type = 'purchase_receipt'", purchaseId)).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_id = ?', purchaseId)).toBe(1)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'purchase.posted' AND entity_id = ?", purchaseId)).toBe(1)

    // A new key for an already posted purchase is rejected; the old key cannot
    // be reused for a different request.
    const newKey = await postPurchase(h, owner, purchaseId, 'post-key-2')
    expect(newKey.status).toBe(409)
    expect(newKey.body.error.code).toBe('PURCHASE_ALREADY_POSTED')
    // The same key cannot be reused for a different purchase.
    const otherDraft = await createDraft(h, owner, { invoiceNo: 'IDEM-OTHER-1', declaredTotalPaise: 60000 })
    const conflictKey = await postPurchase(h, owner, otherDraft.body.purchase.id, 'post-key-1')
    expect(conflictKey.status).toBe(409)
    expect(conflictKey.body.error.code).toBe('IDEMPOTENCY_CONFLICT')
    expect((h.db.prepare('SELECT status FROM purchases WHERE id = ?').get(otherDraft.body.purchase.id) as { status: string }).status).toBe('draft')

    // GET detail and list expose the posted document.
    const detail = await request(h.app).get(`/api/purchases/${purchaseId}`).set(authHeaders(owner))
    expect(detail.status).toBe(200)
    expect(detail.body.purchase.status).toBe('posted')
    expect(detail.body.lots).toHaveLength(1)
    expect(detail.body.validation.valid).toBe(true)
    const list = await request(h.app).get('/api/purchases?status=posted').set(authHeaders(owner))
    expect(list.status).toBe(200)
    expect(list.body.total).toBe(1)
    expect(list.body.items[0].invoice_no).toBe('DD/2026/0042')
    expect(list.body.items[0].supplier_name).toBe('Demo Distributors')
  }, 60000)

  it('computes tax-exclusive totals, validates declared total and derives month-end expiry', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    // 2 packs * 3000 paise = 6000 taxable; 12% GST = 720; total 6720.
    const created = await createDraft(h, owner, {
      invoiceNo: 'TAX-001',
      declaredTotalPaise: 6720,
      lines: [line(h, { productId: productIdOf(h, 'DEMO-PARA-650'), batchNo: 'TAX-A', expiryDate: '05/2027', expiryPrecision: 'month', qtyUnits: 2, ptrPaise: 3000, mrpPaise: 3600, taxRateBp: 1200, unitCode: 'pack' })],
    })
    expect(created.status).toBe(200)
    expect(created.body.validation.valid).toBe(true)
    expect(created.body.lines[0]).toMatchObject({
      expiry_date: '2027-05-31',
      expiry_precision: 'month',
      qty_units: 2,
      qty_base: 20,
      accepted_base: 20,
      taxable_paise: 6000,
      tax_paise: 720,
      line_total_paise: 6720,
      effective_unit_cost_micros: 300000000, // 6000 paise / 20 base = 300 paise = 300000000 micros; GST excluded
    })
    expect(created.body.purchase).toMatchObject({ subtotal_paise: 6000, taxable_paise: 6000, tax_paise: 720, total_paise: 6720 })

    // Declared total off by 2 paise (> 1) is a header-level TOTAL_MISMATCH.
    const mismatch = await createDraft(h, owner, {
      invoiceNo: 'TAX-002',
      declaredTotalPaise: 6722,
      lines: [line(h, { productId: productIdOf(h, 'DEMO-PARA-650'), batchNo: 'TAX-B', expiryDate: '2027-05-31', qtyUnits: 2, ptrPaise: 3000, mrpPaise: 3600, taxRateBp: 1200 })],
    })
    expect(mismatch.status).toBe(200)
    expect(mismatch.body.validation.valid).toBe(false)
    expect(mismatch.body.validation.headerErrors.map((e: { code: string }) => e.code)).toContain('TOTAL_MISMATCH')
    expect(mismatch.body.purchase.reconciliation_note).toContain('differs')
    const blocked = await postPurchase(h, owner, mismatch.body.purchase.id, 'blocked-mismatch')
    expect(blocked.status).toBe(400)
    expect(blocked.body.error.code).toBe('PURCHASE_INVALID')
    expect(blocked.body.error.details.errors.map((e: { code: string }) => e.code)).toContain('TOTAL_MISMATCH')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots WHERE purchase_id = ?', mismatch.body.purchase.id)).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM idempotency_keys WHERE key = ?', 'blocked-mismatch')).toBe(0)

    // A 1-paise difference is tolerated as rounding.
    const withinRounding = await createDraft(h, owner, {
      invoiceNo: 'TAX-003',
      declaredTotalPaise: 6721,
      lines: [line(h, { productId: productIdOf(h, 'DEMO-PARA-650'), batchNo: 'TAX-C', expiryDate: '2027-05-31', qtyUnits: 2, ptrPaise: 3000, mrpPaise: 3600, taxRateBp: 1200 })],
    })
    expect(withinRounding.body.validation.valid).toBe(true)
    // The 1-paise tolerance is auditable, not silent: warning + persisted
    // reconciliation note; the posted payable is the computed total (6720).
    expect(withinRounding.body.validation.headerErrors).toHaveLength(0)
    expect(withinRounding.body.validation.warnings.map((w: { code: string }) => w.code)).toContain('TOTAL_TOLERANCE_APPLIED')
    const toleranceWarning = withinRounding.body.validation.warnings.find((w: { code: string }) => w.code === 'TOTAL_TOLERANCE_APPLIED')
    expect(toleranceWarning).toMatchObject({ declaredTotalPaise: 6721, computedTotalPaise: 6720, differencePaise: 1 })
    expect(withinRounding.body.purchase.reconciliation_note).toMatch(/TOTAL_TOLERANCE_APPLIED/)
    expect(withinRounding.body.purchase.reconciliation_note).toContain('1 paise')
    const postedWithin = await postPurchase(h, owner, withinRounding.body.purchase.id, 'tax-within-post')
    expect(postedWithin.status).toBe(200)
    expect(postedWithin.body.purchase.total_paise).toBe(6720)
    expect(postedWithin.body.purchase.reconciliation_note).toMatch(/TOTAL_TOLERANCE_APPLIED/)
    expect(count(h, "SELECT amount_paise AS c FROM ledger_entries WHERE doc_type = 'purchase' AND doc_id = ?", withinRounding.body.purchase.id)).toBe(6720)

    // Fix the mismatching draft via PATCH, then post successfully.
    const patched = await request(h.app)
      .patch(`/api/purchases/${mismatch.body.purchase.id}`)
      .set(authHeaders(owner))
      .send({ declaredTotalPaise: 6720 })
    expect(patched.status).toBe(200)
    expect(patched.body.validation.valid).toBe(true)
    const posted = await postPurchase(h, owner, mismatch.body.purchase.id, 'tax-post-1')
    expect(posted.status).toBe(200)
    expect(posted.body.purchase.total_paise).toBe(6720)
  })

  it('posts a cash purchase with payment, negative ledger entry and allocation so supplier payable nets to zero', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const supplierId = supplierIdOf(h, 'SUP-01')
    const seedOpenShift = (h.db.prepare("SELECT id FROM shifts WHERE store_id = ? AND status = 'open' LIMIT 1").get(storeIdOf(h)) as { id: string }).id
    // 2 packs * 3000 = 6000 + 12% tax 720 = 6720.
    const created = await createDraft(h, owner, {
      invoiceNo: 'CASH-001',
      paymentMode: 'cash',
      declaredTotalPaise: 6720,
      lines: [line(h, { productId: productIdOf(h, 'DEMO-PARA-650'), batchNo: 'CASH-A', expiryDate: '2027-05-31', qtyUnits: 2, ptrPaise: 3000, mrpPaise: 3600, taxRateBp: 1200 })],
    })
    expect(created.body.validation.valid).toBe(true)
    const purchaseId = created.body.purchase.id as string
    const posted = await postPurchase(h, owner, purchaseId, 'cash-post-1')
    expect(posted.status).toBe(200)
    expect(posted.body.purchase.payment_mode).toBe('cash')
    expect(posted.body.purchase.payment_amount_paise).toBe(6720)

    const entries = h.db.prepare('SELECT * FROM ledger_entries WHERE store_id = ? AND party_type = ? AND party_id = ? ORDER BY created_at, id').all(storeIdOf(h), 'supplier', supplierId) as Array<Record<string, unknown>>
    expect(entries).toHaveLength(2)
    const purchaseEntry = entries.find((e) => e.doc_type === 'purchase')
    const paymentEntry = entries.find((e) => e.doc_type === 'payment')
    expect(purchaseEntry).toMatchObject({ entry_type: 'purchase', amount_paise: 6720, doc_id: purchaseId })
    expect(paymentEntry).toMatchObject({ entry_type: 'payment', amount_paise: -6720 })
    expect(entries.reduce((sum, e) => sum + Number(e.amount_paise), 0)).toBe(0)

    const payments = h.db.prepare('SELECT * FROM payments WHERE store_id = ? AND reference = ?').all(storeIdOf(h), `purchase:${purchaseId}`) as Array<Record<string, unknown>>
    expect(payments).toHaveLength(1)
    expect(payments[0]).toMatchObject({ party_type: 'supplier', party_id: supplierId, amount_paise: 6720, mode: 'cash', status: 'confirmed', entry_id: paymentEntry!.id, shift_id: seedOpenShift })
    const allocations = h.db.prepare('SELECT * FROM allocations WHERE payment_id = ?').all(String(payments[0].id)) as Array<Record<string, unknown>>
    expect(allocations).toHaveLength(1)
    expect(allocations[0]).toMatchObject({ entry_id: purchaseEntry!.id, amount_paise: 6720 })
    // Bill-wise outstanding = entry - allocations = 0; supplier net balance = 0.
    const outstanding = count(h, 'SELECT (SELECT amount_paise FROM ledger_entries WHERE id = ?) - COALESCE((SELECT SUM(amount_paise) FROM allocations WHERE entry_id = ?),0) AS c', purchaseEntry!.id, purchaseEntry!.id)
    expect(outstanding).toBe(0)
    const cash = h.db.prepare("SELECT * FROM cash_movements WHERE reference_type = 'purchase' AND reference_id = ?").all(purchaseId) as Array<Record<string, unknown>>
    expect(cash).toHaveLength(1)
    expect(cash[0]).toMatchObject({ type: 'supplier_payment', amount_paise: -6720, shift_id: seedOpenShift })

    // Retry does not duplicate payment/ledger rows.
    const retry = await postPurchase(h, owner, purchaseId, 'cash-post-1')
    expect(retry.status).toBe(200)
    expect(count(h, 'SELECT COUNT(*) AS c FROM payments WHERE reference = ?', `purchase:${purchaseId}`)).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_id = ?', purchaseId)).toBe(1)
    expect(count(h, "SELECT COUNT(*) AS c FROM cash_movements WHERE reference_type = 'purchase' AND reference_id = ?", purchaseId)).toBe(1)
  })

  it('B1 regression: a cash purchase cannot post with no open shift (409, zero side effects); once a shift is open it posts bound to that shift', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const storeId = storeIdOf(h)
    const ownerId = (h.db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as { id: string }).id
    // Close every open shift (the seed opens one for the cashier).
    h.db.prepare("UPDATE shifts SET status = 'closed' WHERE store_id = ? AND status = 'open'").run(storeId)
    expect(count(h, "SELECT COUNT(*) AS c FROM shifts WHERE store_id = ? AND status = 'open'", storeId)).toBe(0)

    // 10 packs × 6000 paise, tax 0 = 60000 paise cash purchase.
    const created = await createDraft(h, owner, { invoiceNo: 'CASH-NOSHIFT-001', paymentMode: 'cash', declaredTotalPaise: 60000 })
    expect(created.status).toBe(200)
    expect(created.body.validation.valid).toBe(true)
    const purchaseId = created.body.purchase.id as string
    const before = {
      lots: count(h, 'SELECT COUNT(*) AS c FROM lots'),
      movements: count(h, 'SELECT COUNT(*) AS c FROM stock_movements'),
      ledger: count(h, 'SELECT COUNT(*) AS c FROM ledger_entries'),
      payments: count(h, 'SELECT COUNT(*) AS c FROM payments'),
      allocations: count(h, 'SELECT COUNT(*) AS c FROM allocations'),
      cash: count(h, 'SELECT COUNT(*) AS c FROM cash_movements'),
      audits: count(h, 'SELECT COUNT(*) AS c FROM audit_events'),
    }

    const blocked = await postPurchase(h, owner, purchaseId, 'cash-noshift-1')
    expect(blocked.status).toBe(409)
    expect(blocked.body.error.code).toBe('NO_OPEN_SHIFT')
    expect(blocked.body.error.message).toMatch(/cash shift/i)

    // The whole posting transaction rolled back: draft untouched, no stock,
    // lot, ledger, payment, allocation, cash movement, posted-audit or
    // idempotency record — in particular no orphan cash_movements.shift_id NULL.
    expect((h.db.prepare('SELECT status FROM purchases WHERE id = ?').get(purchaseId) as { status: string }).status).toBe('draft')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(before.lots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(before.movements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(before.ledger)
    expect(count(h, 'SELECT COUNT(*) AS c FROM payments')).toBe(before.payments)
    expect(count(h, 'SELECT COUNT(*) AS c FROM allocations')).toBe(before.allocations)
    expect(count(h, 'SELECT COUNT(*) AS c FROM cash_movements')).toBe(before.cash)
    expect(count(h, 'SELECT COUNT(*) AS c FROM audit_events')).toBe(before.audits)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'purchase.posted'")).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM idempotency_keys')).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id IS NULL')).toBe(0)

    // Open a fresh shift. The failed idempotency key was not consumed, so the
    // same key now posts; payment + cash movement are bound to this shift id.
    const shiftId = 'shift-b1-open'
    h.db
      .prepare("INSERT INTO shifts(id, store_id, status, opened_by, opened_at, opening_cash_paise, notes) VALUES (?, ?, 'open', ?, ?, 500000, 'B1 regression shift')")
      .run(shiftId, storeId, ownerId, new Date().toISOString())
    const posted = await postPurchase(h, owner, purchaseId, 'cash-noshift-1')
    expect(posted.status).toBe(200)
    expect(posted.body.purchase.status).toBe('posted')
    expect(posted.body.purchase.payment_amount_paise).toBe(60000)
    const cash = h.db.prepare("SELECT shift_id, type, amount_paise FROM cash_movements WHERE reference_type = 'purchase' AND reference_id = ?").all(purchaseId) as Array<Record<string, unknown>>
    expect(cash).toEqual([{ shift_id: shiftId, type: 'supplier_payment', amount_paise: -60000 }])
    const payment = h.db.prepare('SELECT shift_id, mode, amount_paise FROM payments WHERE reference = ?').get(`purchase:${purchaseId}`) as Record<string, unknown>
    expect(payment).toMatchObject({ shift_id: shiftId, mode: 'cash', amount_paise: 60000 })
    expect(count(h, 'SELECT COUNT(*) AS c FROM cash_movements WHERE shift_id IS NULL')).toBe(0)
    // Finance-style shift expected cash: opening 500000 + net cash movements (-60000) = 440000.
    const net = count(h, "SELECT COALESCE(SUM(amount_paise), 0) AS c FROM cash_movements WHERE shift_id = ? AND type <> 'opening'", shiftId)
    expect(net).toBe(-60000)
  }, 60000)
})

describe('PUR-04 purchase validation, duplicate prevention and physical receipt', () => {
  it('flags line errors, blocks posting and touches no stock; fixing the draft allows posting', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const productId = productIdOf(h, 'DEMO-PARA-500')
    const beforeLots = count(h, 'SELECT COUNT(*) AS c FROM lots')
    const beforeMovements = count(h, 'SELECT COUNT(*) AS c FROM stock_movements')
    const beforeLedger = count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')

    // Bad pack: configure a unit whose factor (3) neither divides nor is a multiple of pack size 10;
    // and a sale-only unit (can_purchase = 0) to prove purchase-side unit validation.
    h.db.prepare(
      "INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at) VALUES (?, ?, 'strip3', 'Bad strip of 3', 3, 0, 1, 0, 0, ?)",
    ).run('bad-pack-unit', productId, new Date().toISOString())
    h.db.prepare(
      "INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at) VALUES (?, ?, 'saleonly', 'Sale only pack', 10, 1, 0, 0, 0, ?)",
    ).run('sale-only-unit', productId, new Date().toISOString())

    const created = await createDraft(h, owner, {
      invoiceNo: 'BAD-001',
      declaredTotalPaise: 12345,
      lines: [
        line(h, { batchNo: '', expiryDate: '', qtyUnits: 2 }), // BATCH_REQUIRED, EXPIRY_REQUIRED
        line(h, { batchNo: 'BAD-B', unitCode: 'saleonly', expiryDate: '2027-06-30' }), // UNIT_NOT_PURCHASABLE (sale-only unit)
        line(h, { batchNo: 'BAD-C', unitCode: 'strip3', expiryDate: '2027-06-30' }), // INVALID_PACK
        line(h, { batchNo: 'BAD-D', expiryDate: '2026-12-22', qtyUnits: 2 }), // EXPIRY_NOT_FUTURE (on business date)
        line(h, { batchNo: 'BAD-E', expiryDate: '2027-02-30', qtyUnits: 2 }), // invalid real date
        line(h, { batchNo: 'BAD-F', expiryDate: '2027-06-30', qtyUnits: 2, acceptedUnits: 2, rejectedUnits: 3 }), // accepted+rejected > billed
        line(h, { batchNo: 'BAD-G', expiryDate: '2027-06-30', qtyUnits: 0 }),
        line(h, { batchNo: 'BAD-H', expiryDate: '2027-06-30', mrpPaise: 3000, ptrPaise: 6000 }), // PTR_ABOVE_MRP (unit MRP for pack = 3000)
        line(h, { batchNo: 'BAD-I', expiryDate: '2027-06-30', discountPaise: -100 }), // INVALID_DISCOUNT (negative, not silently coerced)
        line(h, { batchNo: 'BAD-J', expiryDate: '2027-06-30', qtyUnits: 10, freeUnits: 2, acceptedUnits: 8, rejectedUnits: 3 }), // rejected/short cannot consume free units: 8+3 > paid qty 10
      ],
    })
    expect(created.status).toBe(200)
    expect(created.body.purchase.status).toBe('draft')
    expect(created.body.validation.valid).toBe(false)
    const byLine = new Map<number, string[]>()
    for (const lineRow of created.body.lines) {
      byLine.set(lineRow.line_no, lineRow.validationErrors.map((e: { code: string }) => e.code))
    }
    expect(byLine.get(1)).toEqual(expect.arrayContaining(['BATCH_REQUIRED', 'EXPIRY_REQUIRED']))
    expect(byLine.get(2)).toEqual(expect.arrayContaining(['UNIT_NOT_PURCHASABLE']))
    expect(byLine.get(3)).toEqual(expect.arrayContaining(['INVALID_PACK']))
    expect(byLine.get(4)).toEqual(expect.arrayContaining(['EXPIRY_NOT_FUTURE']))
    expect(byLine.get(5)).toEqual(expect.arrayContaining(['INVALID_EXPIRY']))
    expect(byLine.get(6)).toEqual(expect.arrayContaining(['QUANTITY_EXCEEDS_BILLED']))
    expect(byLine.get(7)).toEqual(expect.arrayContaining(['INVALID_QTY']))
    expect(byLine.get(8)).toEqual(expect.arrayContaining(['PTR_ABOVE_MRP']))
    expect(byLine.get(9)).toEqual(expect.arrayContaining(['INVALID_DISCOUNT']))
    expect(byLine.get(10)).toEqual(expect.arrayContaining(['QUANTITY_EXCEEDS_BILLED']))

    const purchaseId = created.body.purchase.id as string
    const validate = await request(h.app).post(`/api/purchases/${purchaseId}/validate`).set(authHeaders(owner)).send({})
    expect(validate.status).toBe(200)
    expect(validate.body.validation.valid).toBe(false)
    // Errors are persisted per line in validation_errors_json.
    const persisted = h.db.prepare('SELECT line_no, validation_errors_json FROM purchase_lines WHERE purchase_id = ? ORDER BY line_no').all(purchaseId) as Array<{ line_no: number; validation_errors_json: string }>
    expect(JSON.parse(persisted[0].validation_errors_json).map((e: { code: string }) => e.code)).toEqual(expect.arrayContaining(['BATCH_REQUIRED', 'EXPIRY_REQUIRED']))

    const blocked = await postPurchase(h, owner, purchaseId, 'bad-post-1')
    expect(blocked.status).toBe(400)
    expect(blocked.body.error.code).toBe('PURCHASE_INVALID')
    const codes = blocked.body.error.details.errors.map((e: { code: string }) => e.code)
    expect(codes).toEqual(expect.arrayContaining(['INVALID_PACK', 'EXPIRY_REQUIRED', 'EXPIRY_NOT_FUTURE', 'TOTAL_MISMATCH']))
    // Nothing touched: no lots, no movements, no ledger, no audit, no idempotency key.
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(beforeLots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(beforeMovements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(beforeLedger)
    expect(count(h, 'SELECT COUNT(*) AS c FROM idempotency_keys')).toBe(0)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'purchase.posted'")).toBe(0)

    // Replace invalid lines with a clean single line via PATCH, then post.
    const fixed = await request(h.app)
      .patch(`/api/purchases/${purchaseId}`)
      .set(authHeaders(owner))
      .send({
        lines: [line(h, { batchNo: 'FIXED-A', expiryDate: '2027-06-30', qtyUnits: 1 })],
        declaredTotalPaise: 6000,
      })
    expect(fixed.status).toBe(200)
    expect(fixed.body.validation.valid).toBe(true)
    const ok = await postPurchase(h, owner, purchaseId, 'fixed-post-1')
    expect(ok.status).toBe(200)
    expect(ok.body.purchase.status).toBe('posted')
    expect(ok.body.lots).toHaveLength(1)

    // Unmatched text-only product line stays on review and blocks posting.
    const unmatched = await createDraft(h, owner, {
      invoiceNo: 'UNMAPPED-1',
      lines: [{ productNameText: 'Mystery Tonic 100ml', batchNo: 'MT-1', expiryDate: '2027-06-30', qtyUnits: 1, ptrPaise: 1000, mrpPaise: 1500 }],
    })
    expect(unmatched.status).toBe(200)
    expect(unmatched.body.validation.valid).toBe(false)
    expect(unmatched.body.lines[0].validationErrors.map((e: { code: string }) => e.code)).toContain('PRODUCT_UNMATCHED')
    const unmatchedPost = await postPurchase(h, owner, unmatched.body.purchase.id, 'unmatched-post')
    expect(unmatchedPost.status).toBe(400)
    expect(unmatchedPost.body.error.details.errors.map((e: { code: string }) => e.code)).toContain('PRODUCT_UNMATCHED')
  })

  it('rejects duplicate posted supplier invoices under normalized invoice numbers and source fingerprints', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const supplier1 = supplierIdOf(h, 'SUP-01')
    const supplier2 = supplierIdOf(h, 'SUP-02')

    const first = await createDraft(h, owner, { invoiceNo: 'DUP/2026/001', declaredTotalPaise: 60000 })
    expect(first.body.validation.valid).toBe(true)
    const postedFirst = await postPurchase(h, owner, first.body.purchase.id, 'dup-first')
    expect(postedFirst.status).toBe(200)

    // Same supplier, differently formatted invoice number: draft may save with a
    // warning, but posting is 409 DUPLICATE_PURCHASE and creates no stock.
    const second = await createDraft(h, owner, { invoiceNo: 'dup 2026 001', declaredTotalPaise: 60000 })
    expect(second.status).toBe(200)
    expect(second.body.validation.duplicates.posted.map((d: { id: string }) => d.id)).toContain(first.body.purchase.id)
    expect(second.body.validation.duplicates.posted[0].matchedOn).toBe('invoice')
    const beforeLots = count(h, 'SELECT COUNT(*) AS c FROM lots')
    const dupPost = await postPurchase(h, owner, second.body.purchase.id, 'dup-second')
    expect(dupPost.status).toBe(409)
    expect(dupPost.body.error.code).toBe('DUPLICATE_PURCHASE')
    expect(dupPost.body.error.details.matchedOn).toBe('invoice')
    expect(dupPost.body.error.details.duplicateOf).toBe(first.body.purchase.id)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(beforeLots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM idempotency_keys WHERE key = ?', 'dup-second')).toBe(0)

    // Same invoice number for a DIFFERENT supplier is allowed.
    const otherSupplier = await createDraft(h, owner, { supplierId: supplier2, invoiceNo: 'DUP/2026/001', declaredTotalPaise: 60000 })
    expect(otherSupplier.body.validation.valid).toBe(true)
    const otherPost = await postPurchase(h, owner, otherSupplier.body.purchase.id, 'dup-other-supplier')
    expect(otherPost.status).toBe(200)
    expect(otherPost.body.purchase.status).toBe('posted')

    // Same source content fingerprint (e.g. re-imported file with renamed file /
    // changed invoice number) is rejected even when the invoice no differs.
    const fpA = await createDraft(h, owner, {
      invoiceNo: 'FP-001',
      sourceFingerprint: 'content-hash-same-file',
      sourceFilename: 'bill-a.csv',
      declaredTotalPaise: 60000,
    })
    expect((await postPurchase(h, owner, fpA.body.purchase.id, 'fp-a')).status).toBe(200)
    const fpB = await createDraft(h, owner, {
      invoiceNo: 'FP-RENAMED-002',
      sourceFingerprint: 'content-hash-same-file',
      sourceFilename: 'renamed-file.xlsx',
      declaredTotalPaise: 60000,
    })
    expect(fpB.body.validation.duplicates.posted[0].matchedOn).toBe('fingerprint')
    const fpPost = await postPurchase(h, owner, fpB.body.purchase.id, 'fp-b')
    expect(fpPost.status).toBe(409)
    expect(fpPost.body.error.code).toBe('DUPLICATE_PURCHASE')
    expect(fpPost.body.error.details.matchedOn).toBe('fingerprint')
    expect(count(h, "SELECT COUNT(*) AS c FROM lots WHERE purchase_id = ?", fpB.body.purchase.id)).toBe(0)

    // Supplier records are store-scoped in count: 3 posted (first, otherSupplier, fpA).
    expect(count(h, "SELECT COUNT(*) AS c FROM purchases WHERE status = 'posted'")).toBe(3)
    expect(supplier1).not.toBe(supplier2)
  })

  it('posts only physically accepted stock; rejected/short quantities are documented and linked PO receipts update partial → received', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const supplierId = supplierIdOf(h, 'SUP-01')
    const productId = productIdOf(h, 'DEMO-PARA-500')
    const orderId = 'po-test-1'
    const orderLineId = 'po-line-test-1'
    const ts = new Date().toISOString()
    h.db.prepare(
      "INSERT INTO purchase_orders(id, store_id, supplier_id, order_no, status, order_date, created_by, created_at, updated_at, placed_at) VALUES (?, ?, ?, 'ORDER-0001', 'placed', '2026-12-22', 'owner', ?, ?, ?)",
    ).run(orderId, storeIdOf(h), supplierId, ts, ts, ts)
    h.db.prepare(
      "INSERT INTO purchase_order_lines(id, order_id, product_id, qty_base, unit_code, qty_units, unit_cost_paise, expected_total_paise, created_at) VALUES (?, ?, ?, 100, 'pack', 10, 6000, 60000, ?)",
    ).run(orderLineId, orderId, productId, ts)

    // First receipt: 10 packs billed @6000; 8 accepted, 1 rejected (damaged),
    // 1 short. Physical accepted stock = 8 packs = 80 base; payable is for the
    // full bill (60000 paise). PO ordered 100 base: 80 received → partial.
    const created = await createDraft(h, owner, {
      invoiceNo: 'ACCEPT-001',
      declaredTotalPaise: 60000,
      notes: '1 damaged pack rejected at door; 1 pack short',
      lines: [line(h, {
        batchNo: 'ACC-A',
        qtyUnits: 10,
        freeUnits: 0,
        acceptedUnits: 8,
        rejectedUnits: 1,
        shortUnits: 1,
        purchaseOrderLineId: orderLineId,
      })],
    })
    expect(created.status).toBe(200)
    expect(created.body.validation.valid).toBe(true)
    expect(created.body.lines[0]).toMatchObject({ accepted_units: 8, accepted_base: 80, rejected_units: 1, rejected_base: 10, short_units: 1, short_base: 10, qty_base: 100, free_base: 0 })
    const detail = created.body
    // Effective cost = lineTaxable * 1e6 / (acceptedBase + freeBase) = 60000 * 1e6 / 80 = 750000000 micros.
    expect(detail.lines[0].effective_unit_cost_micros).toBe(750000000)

    const posted = await postPurchase(h, owner, detail.purchase.id, 'accept-post')
    expect(posted.status).toBe(200)
    expect(posted.body.lots).toHaveLength(1)
    expect(posted.body.lots[0]).toMatchObject({ received_base_qty: 80, batch_no: 'ACC-A' })
    const movement = h.db.prepare("SELECT qty_delta FROM stock_movements WHERE lot_id = ? AND type = 'purchase_receipt'").get(posted.body.lots[0].id) as { qty_delta: number }
    expect(movement.qty_delta).toBe(80)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements WHERE source_id = ?', detail.purchase.id)).toBe(1)
    // PO: 80 of 100 base received → partial.
    expect((h.db.prepare('SELECT status FROM purchase_orders WHERE id = ?').get(orderId) as { status: string }).status).toBe('partial')
    expect((h.db.prepare('SELECT received_base_qty FROM purchase_order_lines WHERE id = ?').get(orderLineId) as { received_base_qty: number }).received_base_qty).toBe(80)

    // Second order for partial receipt: 100 ordered, first receipt accepts 60 base → partial, then 40 → received.
    const order2 = 'po-test-2'
    const orderLine2 = 'po-line-test-2'
    h.db.prepare(
      "INSERT INTO purchase_orders(id, store_id, supplier_id, order_no, status, order_date, created_by, created_at, updated_at, placed_at) VALUES (?, ?, ?, 'ORDER-0002', 'placed', '2026-12-22', 'owner', ?, ?, ?)",
    ).run(order2, storeIdOf(h), supplierId, ts, ts, ts)
    h.db.prepare(
      "INSERT INTO purchase_order_lines(id, order_id, product_id, qty_base, unit_code, qty_units, unit_cost_paise, expected_total_paise, created_at) VALUES (?, ?, ?, 100, 'pack', 10, 6000, 60000, ?)",
    ).run(orderLine2, order2, productId, ts)

    const partialDraft = await createDraft(h, owner, {
      invoiceNo: 'PARTIAL-001',
      declaredTotalPaise: 36000,
      lines: [line(h, { batchNo: 'PART-A', qtyUnits: 6, freeUnits: 0, acceptedUnits: 6, purchaseOrderLineId: orderLine2 })],
    })
    expect(partialDraft.body.validation.valid).toBe(true)
    expect((await postPurchase(h, owner, partialDraft.body.purchase.id, 'partial-post')).status).toBe(200)
    expect((h.db.prepare('SELECT status FROM purchase_orders WHERE id = ?').get(order2) as { status: string }).status).toBe('partial')
    expect((h.db.prepare('SELECT received_base_qty FROM purchase_order_lines WHERE id = ?').get(orderLine2) as { received_base_qty: number }).received_base_qty).toBe(60)

    const restDraft = await createDraft(h, owner, {
      invoiceNo: 'PARTIAL-002',
      declaredTotalPaise: 24000,
      lines: [line(h, { batchNo: 'PART-B', qtyUnits: 4, freeUnits: 0, acceptedUnits: 4, purchaseOrderLineId: orderLine2 })],
    })
    expect(restDraft.body.validation.valid).toBe(true)
    expect((await postPurchase(h, owner, restDraft.body.purchase.id, 'rest-post')).status).toBe(200)
    expect((h.db.prepare('SELECT status FROM purchase_orders WHERE id = ?').get(order2) as { status: string }).status).toBe('received')
    expect((h.db.prepare('SELECT received_base_qty FROM purchase_order_lines WHERE id = ?').get(orderLine2) as { received_base_qty: number }).received_base_qty).toBe(100)

    // A bad PO link blocks validation/posting; a PO that is no longer open blocks too.
    const badLink = await createDraft(h, owner, {
      invoiceNo: 'PO-BAD-1',
      lines: [line(h, { batchNo: 'PO-BAD-A', purchaseOrderLineId: 'does-not-exist' })],
    })
    expect(badLink.body.validation.valid).toBe(false)
    expect(badLink.body.lines[0].validationErrors.map((e: { code: string }) => e.code)).toContain('PO_LINE_NOT_FOUND')
    const closedLink = await createDraft(h, owner, {
      invoiceNo: 'PO-BAD-2',
      lines: [line(h, { batchNo: 'PO-BAD-B', purchaseOrderLineId: orderLine2 })],
    })
    expect(closedLink.body.validation.valid).toBe(false)
    expect(closedLink.body.lines[0].validationErrors.map((e: { code: string }) => e.code)).toContain('PO_NOT_OPEN')

    // All-rejected line: no lot, no movement, but the bill/payable is still recorded.
    const rejectedOnly = await createDraft(h, owner, {
      invoiceNo: 'REJECT-001',
      declaredTotalPaise: 12000,
      lines: [line(h, { batchNo: 'REJ-A', qtyUnits: 2, acceptedUnits: 0, rejectedUnits: 2 })],
    })
    expect(rejectedOnly.body.validation.valid).toBe(true)
    expect(rejectedOnly.body.lines[0]).toMatchObject({ accepted_units: 0, accepted_base: 0, rejected_units: 2, effective_unit_cost_micros: 0 })
    const rejectedPost = await postPurchase(h, owner, rejectedOnly.body.purchase.id, 'reject-post')
    expect(rejectedPost.status).toBe(200)
    expect(rejectedPost.body.lots).toHaveLength(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements WHERE source_id = ?', rejectedOnly.body.purchase.id)).toBe(0)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_id = ?', rejectedOnly.body.purchase.id)).toBe(1)
  })

  it('enforces the accepted/free scheme policy: rejected/short are paid-unit quantities; free goods are received only with accepted paid units; effective cost divides by accepted+free base', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)

    // A) 10 paid + 2 free, accepted 8 / rejected 2: stock = 80 paid + 20 free = 100 base;
    //    effective cost = 60000 paise * 1e6 / 100 = 600000000 micros (free goods dilute cost).
    const a = await createDraft(h, owner, {
      invoiceNo: 'SCHEME-PARTIAL-1',
      declaredTotalPaise: 60000,
      lines: [line(h, { batchNo: 'SCHEME-A', qtyUnits: 10, freeUnits: 2, acceptedUnits: 8, rejectedUnits: 2 })],
    })
    expect(a.body.validation.valid).toBe(true)
    expect(a.body.lines[0]).toMatchObject({
      qty_units: 10,
      free_units: 2,
      accepted_units: 8,
      rejected_units: 2,
      qty_base: 100,
      free_base: 20,
      accepted_base: 80,
      rejected_base: 20,
      effective_unit_cost_micros: 600000000,
    })
    const postedA = await postPurchase(h, owner, a.body.purchase.id, 'scheme-partial-1')
    expect(postedA.status).toBe(200)
    expect(postedA.body.lots).toHaveLength(1)
    expect(postedA.body.lots[0]).toMatchObject({ received_base_qty: 100, landed_cost_micros: 600000000 })
    expect(count(h, "SELECT COALESCE(SUM(qty_delta),0) AS c FROM stock_movements WHERE source_id = ?", a.body.purchase.id)).toBe(100)
    expect(count(h, "SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_type = 'purchase' AND doc_id = ?", a.body.purchase.id)).toBe(1)

    // B) accepted=0 with free>0: no paid unit is accepted, so NO stock at all is
    //    posted for the line (free scheme units are not received without accepted
    //    paid units); warning recorded and the full computed bill stays payable.
    const b = await createDraft(h, owner, {
      invoiceNo: 'SCHEME-FREE-ONLY-1',
      declaredTotalPaise: 12000,
      lines: [line(h, { batchNo: 'SCHEME-B', qtyUnits: 2, freeUnits: 2, acceptedUnits: 0, rejectedUnits: 2 })],
    })
    expect(b.body.validation.valid).toBe(true)
    expect(b.body.lines[0]).toMatchObject({ accepted_base: 0, free_base: 20, effective_unit_cost_micros: 0 })
    expect(b.body.lines[0].warnings.map((w: { code: string }) => w.code)).toContain('NO_ACCEPTED_STOCK')
    const postedB = await postPurchase(h, owner, b.body.purchase.id, 'scheme-free-only-1')
    expect(postedB.status).toBe(200)
    expect(postedB.body.lots).toHaveLength(0)
    expect(count(h, "SELECT COUNT(*) AS c FROM stock_movements WHERE source_id = ?", b.body.purchase.id)).toBe(0)
    expect(postedB.body.purchase.total_paise).toBe(12000)
    expect(count(h, "SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_type = 'purchase' AND doc_id = ?", b.body.purchase.id)).toBe(1)

    // C) accepted=0 and free=0 (all paid units rejected): no lot/movement, payable still recorded.
    const c = await createDraft(h, owner, {
      invoiceNo: 'SCHEME-NONE-1',
      declaredTotalPaise: 60000,
      lines: [line(h, { batchNo: 'SCHEME-C', qtyUnits: 10, freeUnits: 0, acceptedUnits: 0, rejectedUnits: 10 })],
    })
    expect(c.body.validation.valid).toBe(true)
    expect(c.body.lines[0]).toMatchObject({ accepted_base: 0, free_base: 0, effective_unit_cost_micros: 0 })
    expect(c.body.lines[0].warnings.map((w: { code: string }) => w.code)).toContain('NO_ACCEPTED_STOCK')
    const postedC = await postPurchase(h, owner, c.body.purchase.id, 'scheme-none-1')
    expect(postedC.status).toBe(200)
    expect(postedC.body.lots).toHaveLength(0)
    expect(count(h, "SELECT COUNT(*) AS c FROM stock_movements WHERE source_id = ?", c.body.purchase.id)).toBe(0)
    expect(count(h, "SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_type = 'purchase' AND doc_id = ?", c.body.purchase.id)).toBe(1)

    // D) Rejected/short are PAID-unit quantities: free units cannot absorb them.
    //    10 paid + 2 free with accepted 8 + rejected 3 => 11 > paid qty 10 → blocked.
    const d = await createDraft(h, owner, {
      invoiceNo: 'SCHEME-OVER-1',
      declaredTotalPaise: 60000,
      lines: [line(h, { batchNo: 'SCHEME-D', qtyUnits: 10, freeUnits: 2, acceptedUnits: 8, rejectedUnits: 3 })],
    })
    expect(d.body.validation.valid).toBe(false)
    expect(d.body.lines[0].validationErrors.map((e: { code: string }) => e.code)).toContain('QUANTITY_EXCEEDS_BILLED')
    expect(d.body.purchase.total_paise).toBe(60000)
  }, 60000)

  it('rolls back the whole posting transaction on an injected database failure, then succeeds on retry with the same key', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const created = await createDraft(h, owner, { invoiceNo: 'ROLLBACK-001', declaredTotalPaise: 60000 })
    const purchaseId = created.body.purchase.id as string
    const beforeLots = count(h, 'SELECT COUNT(*) AS c FROM lots')
    const beforeMovements = count(h, 'SELECT COUNT(*) AS c FROM stock_movements')
    const beforeLedger = count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')
    const beforeAudit = count(h, 'SELECT COUNT(*) AS c FROM audit_events')

    // Force the lots INSERT (which happens after stock/payable bookkeeping has begun
    // in the same transaction) to abort. Everything must roll back.
    h.db.exec("CREATE TRIGGER test_fail_lots BEFORE INSERT ON lots BEGIN SELECT RAISE(ABORT, 'injected posting failure'); END")
    const failed = await postPurchase(h, owner, purchaseId, 'rollback-key')
    expect(failed.status).toBe(500)
    expect(failed.body.error.code).toBe('INTERNAL_ERROR')
    h.db.exec('DROP TRIGGER test_fail_lots')

    expect((h.db.prepare('SELECT status FROM purchases WHERE id = ?').get(purchaseId) as { status: string }).status).toBe('draft')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots')).toBe(beforeLots)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements')).toBe(beforeMovements)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries')).toBe(beforeLedger)
    expect(count(h, 'SELECT COUNT(*) AS c FROM audit_events')).toBe(beforeAudit)
    expect(count(h, 'SELECT COUNT(*) AS c FROM idempotency_keys')).toBe(0)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'purchase.posted'")).toBe(0)

    // Retrying with the SAME key after the failure is allowed and posts once.
    const retry = await postPurchase(h, owner, purchaseId, 'rollback-key')
    expect(retry.status).toBe(200)
    expect(retry.body.purchase.status).toBe('posted')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots WHERE purchase_id = ?', purchaseId)).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM stock_movements WHERE source_id = ?', purchaseId)).toBe(1)
    expect(count(h, 'SELECT COUNT(*) AS c FROM ledger_entries WHERE doc_id = ?', purchaseId)).toBe(1)
    expect(count(h, "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'purchase.posted' AND entity_id = ?", purchaseId)).toBe(1)
  })
})

describe('PUR-01 archive constraints and purchase permissions', () => {
  it('rejects archived suppliers for new purchases and posting, keeps old posted invoices readable, and restores on reactivation', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const supplierId = supplierIdOf(h, 'SUP-03')

    const first = await createDraft(h, owner, { supplierId, invoiceNo: 'ARCHIVE-OLD', declaredTotalPaise: 60000 })
    expect(first.status).toBe(200)
    expect((await postPurchase(h, owner, first.body.purchase.id, 'archive-old-post')).status).toBe(200)

    // Archive the supplier directly (supplier master CRUD is delivered by the
    // catalog PR; this schema-level fixture verifies the purchasing boundary).
    h.db.prepare('UPDATE suppliers SET active = 0 WHERE id = ?').run(supplierId)

    // Old posted invoice remains readable with its supplier snapshot.
    const oldDetail = await request(h.app).get(`/api/purchases/${first.body.purchase.id}`).set(authHeaders(owner))
    expect(oldDetail.status).toBe(200)
    expect(oldDetail.body.purchase.supplier).toMatchObject({ id: supplierId, name: 'Unverified Terms Trader', active: false })
    expect(oldDetail.body.purchase.status).toBe('posted')

    // New draft is rejected with 409 SUPPLIER_ARCHIVED.
    const blockedNew = await createDraft(h, owner, { supplierId, invoiceNo: 'ARCHIVE-NEW', declaredTotalPaise: 60000 })
    expect(blockedNew.status).toBe(409)
    expect(blockedNew.body.error.code).toBe('SUPPLIER_ARCHIVED')

    // A draft saved before archiving cannot post until the supplier is reactivated.
    const draftBefore = await createDraft(h, owner, { supplierId: supplierIdOf(h, 'SUP-02'), invoiceNo: 'ARCHIVE-DRAFT', declaredTotalPaise: 60000 })
    h.db.prepare('UPDATE suppliers SET active = 0 WHERE id = ?').run(supplierIdOf(h, 'SUP-02'))
    const postBlocked = await postPurchase(h, owner, draftBefore.body.purchase.id, 'archive-draft-post')
    expect(postBlocked.status).toBe(409)
    expect(postBlocked.body.error.code).toBe('SUPPLIER_ARCHIVED')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots WHERE purchase_id = ?', draftBefore.body.purchase.id)).toBe(0)
    h.db.prepare('UPDATE suppliers SET active = 1 WHERE id = ?').run(supplierIdOf(h, 'SUP-02'))
    const postOk = await postPurchase(h, owner, draftBefore.body.purchase.id, 'archive-draft-post')
    expect(postOk.status).toBe(200)

    // Archived product blocks line validation/posting.
    const productId = productIdOf(h, 'DEMO-VITC-500')
    const prodDraft = await createDraft(h, owner, {
      invoiceNo: 'ARCHIVE-PROD',
      declaredTotalPaise: 60000,
      lines: [line(h, { productId, batchNo: 'ARCH-P', expiryDate: '2027-10-31', unitCode: 'pack' })],
    })
    h.db.prepare("UPDATE products SET status = 'archived' WHERE id = ?").run(productId)
    const prodValidate = await request(h.app).post(`/api/purchases/${prodDraft.body.purchase.id}/validate`).set(authHeaders(owner)).send({})
    expect(prodValidate.body.validation.valid).toBe(false)
    expect(prodValidate.body.validation.lineErrors.map((e: { code: string }) => e.code)).toContain('PRODUCT_ARCHIVED')
    const prodPost = await postPurchase(h, owner, prodDraft.body.purchase.id, 'archive-prod-post')
    expect(prodPost.status).toBe(400)
    expect(prodPost.body.error.details.errors.map((e: { code: string }) => e.code)).toContain('PRODUCT_ARCHIVED')
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots WHERE purchase_id = ?', prodDraft.body.purchase.id)).toBe(0)
  })

  it('enforces purchase permissions and CSRF: cashier cannot draft; stock clerk drafts but cannot post; accountant reads only', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const stock = await login(h.app, ...DEMO.stock)
    const cashier = await login(h.app, ...DEMO.cashier)
    const accountant = await login(h.app, ...DEMO.accountant)

    // Cashier lacks purchase.manage/purchase.read.
    expect((await request(h.app).post('/api/purchases').set(authHeaders(cashier)).send(baseDraft(h))).status).toBe(403)
    expect((await request(h.app).get('/api/purchases').set(authHeaders(cashier))).status).toBe(403)

    // Missing CSRF on a mutating request is rejected.
    const noCsrf = await request(h.app).post('/api/purchases').set('Cookie', owner.cookie).send(baseDraft(h))
    expect(noCsrf.status).toBe(403)

    // Stock clerk can draft + validate, but lacks purchase.post.
    const drafted = await request(h.app).post('/api/purchases').set(authHeaders(stock)).send(baseDraft(h, { invoiceNo: 'PERM-001', declaredTotalPaise: 60000 }))
    expect(drafted.status).toBe(200)
    expect(drafted.body.purchase.status).toBe('draft')
    const purchaseId = drafted.body.purchase.id as string
    expect((await request(h.app).post(`/api/purchases/${purchaseId}/validate`).set(authHeaders(stock)).send({})).status).toBe(200)
    const stockPost = await postPurchase(h, stock, purchaseId, 'stock-post')
    expect(stockPost.status).toBe(403)
    expect(count(h, 'SELECT COUNT(*) AS c FROM lots WHERE purchase_id = ?', purchaseId)).toBe(0)

    // Accountant can read but cannot draft, post or validate.
    expect((await request(h.app).get(`/api/purchases/${purchaseId}`).set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).get(`/api/products/${productIdOf(h, 'DEMO-PARA-500')}/purchase-history`).set(authHeaders(accountant))).status).toBe(200)
    expect((await request(h.app).post('/api/purchases').set(authHeaders(accountant)).send(baseDraft(h))).status).toBe(403)
    expect((await postPurchase(h, accountant, purchaseId, 'accountant-post')).status).toBe(403)

    // Owner posts. Posting requires an idempotency key (body or header).
    const noKey = await request(h.app).post(`/api/purchases/${purchaseId}/post`).set(authHeaders(owner)).send({})
    expect(noKey.status).toBe(400)
    expect(noKey.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
    const viaHeader = await request(h.app).post(`/api/purchases/${purchaseId}/post`).set(authHeaders(owner)).set('Idempotency-Key', 'header-key-1').send({})
    expect(viaHeader.status).toBe(200)
    expect(viaHeader.body.purchase.status).toBe('posted')

    // Stock clerk cannot edit/validate/cancel a posted purchase.
    expect((await request(h.app).patch(`/api/purchases/${purchaseId}`).set(authHeaders(stock)).send({ notes: 'nope' })).status).toBe(409)
    expect((await request(h.app).post(`/api/purchases/${purchaseId}/cancel`).set(authHeaders(owner)).send({})).status).toBe(409)
  })
})

describe('PUR-02/PUR-04 draft lifecycle and persistence', () => {
  it('supports PATCH, cancel, list filters and persists a draft across an offline restart', async () => {
    const h = makeHarness()
    cleanups.push(() => h.close())
    const owner = await login(h.app, ...DEMO.owner)
    const created = await createDraft(h, owner, { invoiceNo: 'LIFE-001', declaredTotalPaise: 60000 })
    expect(created.status).toBe(200)
    const id = created.body.purchase.id as string

    // PATCH header fields and notes only.
    const patched = await request(h.app).patch(`/api/purchases/${id}`).set(authHeaders(owner)).send({ notes: 'Updated note', invoiceNo: 'LIFE-001-A' })
    expect(patched.status).toBe(200)
    expect(patched.body.purchase.notes).toBe('Updated note')
    expect(patched.body.purchase.invoice_no).toBe('LIFE-001-A')
    expect(patched.body.validation.valid).toBe(true)

    // Close and reopen the database ("restart offline"): the draft reopens intact.
    h.close({ keepData: true })
    const again = makeHarness({ dataDir: h.dir, seed: false, now: new Date('2026-12-22T11:00:00.000Z') })
    cleanups.push(again.close)
    const owner2 = await login(again.app, ...DEMO.owner)
    const reopened = await request(again.app).get(`/api/purchases/${id}`).set(authHeaders(owner2))
    expect(reopened.status).toBe(200)
    expect(reopened.body.purchase.invoice_no).toBe('LIFE-001-A')
    expect(reopened.body.purchase.notes).toBe('Updated note')
    expect(reopened.body.lines).toHaveLength(1)
    expect(reopened.body.lines[0].qty_base).toBe(100)
    expect(reopened.body.validation.valid).toBe(true)

    // A bill-level discount is allocated across lines proportionally to net
    // amounts and included in taxable/total (sum of line discounts = header).
    const discounted = await request(again.app)
      .patch(`/api/purchases/${id}`)
      .set(authHeaders(owner2))
      .send({
        billDiscountPaise: 1000,
        declaredTotalPaise: 69000,
        lines: [
          line(again, { batchNo: 'DISC-A', qtyUnits: 10, ptrPaise: 6000, mrpPaise: 8000, taxRateBp: 0 }),
          line(again, { productId: productIdOf(again, 'DEMO-VITC-500'), unitCode: 'pack', batchNo: 'DISC-B', expiryDate: '2027-10-31', qtyUnits: 5, ptrPaise: 2000, mrpPaise: 4200, taxRateBp: 0 }),
        ],
      })
    expect(discounted.status).toBe(200)
    expect(discounted.body.validation.valid).toBe(true)
    expect(discounted.body.purchase.subtotal_paise).toBe(60000 + 10000)
    expect(discounted.body.purchase.discount_paise).toBe(1000)
    expect(discounted.body.purchase.taxable_paise).toBe(69000)
    expect(discounted.body.lines.reduce((s: number, l: { discount_paise: number }) => s + l.discount_paise, 0)).toBe(1000)
    // 1000 allocated 60000:10000 → 857 + 143 (largest remainder deterministic).
    expect(discounted.body.lines.map((l: { discount_paise: number }) => l.discount_paise)).toEqual([857, 143])
    // Changing bill discount without lines is rejected.
    const noLines = await request(again.app).patch(`/api/purchases/${id}`).set(authHeaders(owner2)).send({ billDiscountPaise: 500 })
    expect(noLines.status).toBe(400)
    expect(noLines.body.error.code).toBe('LINES_REQUIRED_FOR_BILL_DISCOUNT')

    // Cancel a separate draft; cancelled cannot be edited or posted.
    const toCancel = await createDraft(again, owner2, { invoiceNo: 'LIFE-002', declaredTotalPaise: 60000 })
    const cancelled = await request(again.app).post(`/api/purchases/${toCancel.body.purchase.id}/cancel`).set(authHeaders(owner2)).send({})
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.purchase.status).toBe('cancelled')
    expect((await postPurchase(again, owner2, toCancel.body.purchase.id, 'cancelled-post')).status).toBe(409)
    expect((await request(again.app).patch(`/api/purchases/${toCancel.body.purchase.id}`).set(authHeaders(owner2)).send({ notes: 'x' })).status).toBe(409)

    // List filters: status + supplier + invoice search.
    const drafts = await request(again.app).get('/api/purchases?status=draft').set(authHeaders(owner2))
    expect(drafts.status).toBe(200)
    expect(drafts.body.items.map((x: { invoice_no: string }) => x.invoice_no)).toContain('LIFE-001-A')
    expect(drafts.body.items.map((x: { invoice_no: string }) => x.invoice_no)).not.toContain('LIFE-002')
    const search = await request(again.app).get('/api/purchases?q=LIFE-001').set(authHeaders(owner2))
    expect(search.body.total).toBe(1)
    expect((await request(again.app).get('/api/purchases?from=2026-13-99').set(authHeaders(owner2))).status).toBe(400)
  })
})

describe('PUR-05 deal history and effective cost comparison', () => {
  it('returns prior accepted deals and compares current deal effective cost with pack-mismatch/higher-cost warnings', async () => {
    const h = setup()
    const owner = await login(h.app, ...DEMO.owner)
    const productId = productIdOf(h, 'DEMO-PARA-500')
    const supplierId = supplierIdOf(h, 'SUP-01')

    // Deal 1: 10 paid + 2 free packs @6000 → 500000000 micros/base.
    const d1 = await createDraft(h, owner, { invoiceNo: 'HIST-001', declaredTotalPaise: 60000, lines: [line(h, { batchNo: 'HIST-A', freeUnits: 2 })] })
    expect((await postPurchase(h, owner, d1.body.purchase.id, 'hist-1')).status).toBe(200)

    // Deal 2: same supplier, 10 paid @6000 no free → 600000000 micros/base (higher).
    const d2 = await createDraft(h, owner, { invoiceNo: 'HIST-002', declaredTotalPaise: 60000, lines: [line(h, { qtyUnits: 10, freeUnits: 0, batchNo: 'HIST-B' })] })
    expect((await postPurchase(h, owner, d2.body.purchase.id, 'hist-2')).status).toBe(200)

    const history = await request(h.app).get(`/api/products/${productId}/purchase-history`).set(authHeaders(owner))
    expect(history.status).toBe(200)
    expect(history.body.history).toHaveLength(2)
    expect(history.body.history[0].invoice_no).toBe('HIST-002')
    expect(history.body.history[0].effective_unit_cost_micros).toBe(600000000)
    expect(history.body.history[1].effective_unit_cost_micros).toBe(500000000)
    expect(history.body.history[0]).toMatchObject({ supplier_name: 'Demo Distributors', unit_code: 'pack', qty_units: 10, free_units: 0 })
    expect(history.body.latestAny.invoice_no).toBe('HIST-002')

    // Comparable current deal equal to the 10+2 scheme → lower than latest, no warning.
    const good = await request(h.app)
      .get(`/api/products/${productId}/purchase-history?ptrPaise=6000&qtyUnits=10&freeUnits=2&unitCode=pack&supplierId=${supplierId}`)
      .set(authHeaders(owner))
    expect(good.status).toBe(200)
    expect(good.body.comparison.current.effectiveUnitCostMicros).toBe(500000000)
    const supplierBaseline = good.body.comparison.baselines.find((b: { key: string }) => b.key === 'lastSupplier')
    expect(supplierBaseline.baseline.effectiveUnitCostMicros).toBe(600000000)
    expect(supplierBaseline.higherThanBaseline).toBe(false)
    expect(good.body.warnings).toHaveLength(0)

    // Current deal 10 paid, no free @6500 → higher than both baselines.
    const higher = await request(h.app)
      .get(`/api/products/${productId}/purchase-history?ptrPaise=6500&qtyUnits=10&freeUnits=0&unitCode=pack&supplierId=${supplierId}`)
      .set(authHeaders(owner))
    expect(higher.body.comparison.current.effectiveUnitCostMicros).toBe(650000000)
    expect(higher.body.warnings.map((w: { code: string }) => w.code)).toEqual(expect.arrayContaining(['HIGHER_EFFECTIVE_COST']))
    const higherWarning = higher.body.warnings.find((w: { code: string }) => w.code === 'HIGHER_EFFECTIVE_COST')
    expect(higherWarning.deltaMicros).toBe(50000000)
    expect(higherWarning.deltaPercentBp).toBe(833) // 50/600 *10000 = 833.33 → 833

    // Comparing a loose-tablet deal against pack history warns PACK_MISMATCH.
    const mismatch = await request(h.app)
      .get(`/api/products/${productId}/purchase-history?ptrPaise=600&qtyUnits=100&freeUnits=0&unitCode=tablet&supplierId=${supplierId}`)
      .set(authHeaders(owner))
    expect(mismatch.body.comparison.current.unitFactor).toBe(1)
    expect(mismatch.body.warnings.map((w: { code: string }) => w.code)).toContain('PACK_MISMATCH')
    // Historic rows are never modified by comparisons.
    expect(count(h, "SELECT COUNT(*) AS c FROM purchase_lines WHERE product_id = ? AND ptr_paise = 6000 AND effective_unit_cost_micros = 500000000", productId)).toBe(1)

    // Unknown product → 404; invalid query → 400.
    expect((await request(h.app).get('/api/products/nope/purchase-history').set(authHeaders(owner))).status).toBe(404)
    expect((await request(h.app).get(`/api/products/${productId}/purchase-history?ptrPaise=abc&qtyUnits=1`).set(authHeaders(owner))).status).toBe(400)
  })
})
