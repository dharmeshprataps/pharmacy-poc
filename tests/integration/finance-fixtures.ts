/**
 * Synthetic SQL fixtures for finance/report integration tests. Other coders'
 * sales/purchasing services are not merged on this branch, so these helpers
 * write the schema rows those services will write in production (sales,
 * sale_lines, sale_line_lots, tenders, purchases, purchase_lines, returns,
 * stock movements). All data is fictional.
 */
import type { Db } from '../../src/server/db'
import { newId } from '../../src/server/db'

function get<T>(db: Db, sql: string, ...params: unknown[]): T {
  return db.prepare(sql).get(...(params as never[])) as unknown as T
}

export interface SeedLookup {
  storeId: string
  storeName: string
  storeGstin: string | null
  storeStateCode: string | null
  ownerId: string
  cashierId: string
  accountantId: string
  pharmacistId: string
  stockClerkId: string
  supplier1Id: string
  supplier2Id: string
  supplier3Id: string
  customer1Id: string
  customer2Id: string
  productIds: Record<string, string>
  lotIds: Record<string, string>
  openShiftId: string | null
}

export function seedLookup(db: Db): SeedLookup {
  const store = get<{ id: string; name: string; gstin: string | null; state_code: string | null }>(db, 'SELECT id, name, gstin, state_code FROM stores LIMIT 1')
  const userId = (username: string) => get<{ id: string }>(db, 'SELECT id FROM users WHERE username = ?', username).id
  const supplierId = (code: string) => get<{ id: string }>(db, 'SELECT id FROM suppliers WHERE code = ?', code).id
  const customerId = (name: string) => get<{ id: string }>(db, 'SELECT id FROM customers WHERE name = ?', name).id
  const products = db.prepare('SELECT id, sku_code FROM products').all() as Array<{ id: string; sku_code: string }>
  const lots = db.prepare('SELECT id, batch_no FROM lots').all() as Array<{ id: string; batch_no: string }>
  const shift = db.prepare("SELECT id FROM shifts WHERE status = 'open' ORDER BY opened_at DESC LIMIT 1").get() as { id: string } | undefined
  return {
    storeId: store.id,
    storeName: store.name,
    storeGstin: store.gstin,
    storeStateCode: store.state_code,
    ownerId: userId('owner'),
    cashierId: userId('cashier'),
    accountantId: userId('accountant'),
    pharmacistId: userId('pharmacist'),
    stockClerkId: userId('stockclerk'),
    supplier1Id: supplierId('SUP-01'),
    supplier2Id: supplierId('SUP-02'),
    supplier3Id: supplierId('SUP-03'),
    customer1Id: customerId('Demo Customer'),
    customer2Id: customerId('Demo Clinic (Synthetic)'),
    productIds: Object.fromEntries(products.map((p) => [p.sku_code, p.id])),
    lotIds: Object.fromEntries(lots.map((l) => [l.batch_no, l.id])),
    openShiftId: shift?.id ?? null,
  }
}

/** Close any open shifts directly so a test can exercise the open-shift flow from a clean state. */
export function closeOpenShifts(db: Db, whenIso = '2026-12-22T09:00:00.000Z'): Array<{ id: string; openingCashPaise: number }> {
  const rows = db.prepare("SELECT id, opening_cash_paise, opened_by FROM shifts WHERE status = 'open'").all() as Array<{ id: string; opening_cash_paise: number; opened_by: string }>
  for (const row of rows) {
    const expected = get<{ net: number }>(db, "SELECT COALESCE(SUM(amount_paise), 0) AS net FROM cash_movements WHERE shift_id = ? AND type <> 'opening'", row.id).net
    const expectedCash = Number(row.opening_cash_paise) + Number(expected)
    db.prepare(
      "UPDATE shifts SET status = 'closed', closed_by = ?, closed_at = ?, counted_cash_paise = ?, expected_cash_paise = ?, variance_paise = 0, variance_reason = NULL WHERE id = ? AND status = 'open'",
    ).run(row.opened_by, whenIso, expectedCash, expectedCash, row.id)
  }
  return rows.map((r) => ({ id: r.id, openingCashPaise: Number(r.opening_cash_paise) }))
}

/* ------------------------------------------------------------------ */
/* master data fixtures                                                */
/* ------------------------------------------------------------------ */

export function insertSupplier(
  db: Db,
  input: { storeId: string; code: string; name: string; gstin: string | null; state: string; stateCode: string; returnWindowDays?: number; returnTermsVerified?: number },
): string {
  const id = newId()
  const ts = '2026-12-01T00:00:00.000Z'
  db.prepare(
    `INSERT INTO suppliers(id, store_id, code, name, gstin, state, state_code, payment_terms_days, credit_limit_paise, lead_time_days, return_window_days, return_terms_verified, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 30, 50000000, 2, ?, ?, 1, ?, ?)`,
  ).run(id, input.storeId, input.code, input.name, input.gstin, input.state, input.stateCode, input.returnWindowDays ?? 45, input.returnTermsVerified ?? 1, ts, ts)
  return id
}

export function insertProduct(
  db: Db,
  input: { storeId: string; sku: string; name: string; packSizeBase?: number; hsn?: string; rack?: string },
): string {
  const id = newId()
  const ts = '2026-12-01T00:00:00.000Z'
  db.prepare(
    `INSERT INTO products(id, store_id, sku_code, name, brand, pack_size_base, pack_label, base_unit_label, default_rack, splittable, status, composition_json, provenance_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'tablet', ?, 1, 'active', '[]', '{"source":"synthetic test fixture"}', ?, ?)`,
  ).run(id, input.storeId, input.sku, input.name, input.name.split(' ')[0], input.packSizeBase ?? 10, `Strip of ${input.packSizeBase ?? 10} tablets`, input.rack ?? 'Z-01', ts, ts)
  return id
}

export function insertLot(
  db: Db,
  input: {
    storeId: string
    productId: string
    supplierId?: string | null
    batchNo: string
    expiryDate: string
    mrpPaise: number
    packSizeBase?: number
    landedCostMicros: number
    qtyBase: number
    businessDate: string
    createdAt?: string
    actorUserId?: string | null
  },
): string {
  const id = newId()
  const ts = input.createdAt ?? `${input.businessDate}T08:00:00.000Z`
  const packSize = input.packSizeBase ?? 10
  db.prepare(
    `INSERT INTO lots(id, store_id, product_id, supplier_id, batch_no, expiry_date, expiry_precision, mrp_paise, pack_size_base, rack, landed_cost_micros, received_base_qty, is_opening, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'day', ?, ?, 'Z-01', ?, ?, 1, ?, ?)`,
  ).run(id, input.storeId, input.productId, input.supplierId ?? null, input.batchNo, input.expiryDate, input.mrpPaise, packSize, input.landedCostMicros, input.qtyBase, input.actorUserId ?? null, ts)
  insertStockMovement(db, {
    storeId: input.storeId,
    lotId: id,
    productId: input.productId,
    type: 'opening',
    state: 'saleable',
    qtyDelta: input.qtyBase,
    businessDate: input.businessDate,
    sourceType: 'opening',
    reason: 'Opening fixture stock',
    actorUserId: input.actorUserId ?? null,
    createdAt: ts,
  })
  return id
}

/* ------------------------------------------------------------------ */
/* inventory / cash / ledger fixtures                                  */
/* ------------------------------------------------------------------ */

export interface StockMovementFixtureInput {
  storeId: string
  lotId: string
  productId: string
  type: string
  state: 'saleable' | 'reserved' | 'quarantined' | 'expired' | 'recalled' | 'returned' | 'disposed' | 'in_transit'
  qtyDelta: number
  businessDate: string
  sourceType?: string
  sourceId?: string | null
  reason?: string | null
  actorUserId?: string | null
  createdAt?: string
  movementGroupId?: string
}

export function insertStockMovement(db: Db, input: StockMovementFixtureInput): string {
  const id = newId()
  db.prepare(
    `INSERT INTO stock_movements(id, store_id, lot_id, product_id, movement_group_id, type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.storeId,
    input.lotId,
    input.productId,
    input.movementGroupId ?? newId(),
    input.type,
    input.state,
    input.qtyDelta,
    input.sourceType ?? 'fixture',
    input.sourceId ?? null,
    input.reason ?? null,
    input.actorUserId ?? null,
    input.businessDate,
    input.createdAt ?? `${input.businessDate}T10:00:00.000Z`,
  )
  return id
}

export function insertCashMovement(
  db: Db,
  input: { storeId: string; shiftId: string; type: string; amountPaise: number; referenceType?: string; referenceId?: string | null; note?: string | null; createdBy?: string | null; createdAt?: string },
): string {
  const id = newId()
  db.prepare(
    `INSERT INTO cash_movements(id, store_id, shift_id, type, amount_paise, reference_type, reference_id, note, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.storeId, input.shiftId, input.type, input.amountPaise, input.referenceType ?? null, input.referenceId ?? null, input.note ?? null, input.createdBy ?? null, input.createdAt ?? '2026-12-22T10:00:00.000Z')
  return id
}

export interface LedgerEntryFixtureInput {
  storeId: string
  partyType: 'customer' | 'supplier'
  partyId: string
  entryType: string
  docType: string
  docId?: string | null
  docNo?: string | null
  docDate: string
  amountPaise: number
  description?: string | null
  createdBy?: string | null
  createdAt?: string
}

export function insertLedgerEntry(db: Db, input: LedgerEntryFixtureInput): string {
  const id = newId()
  db.prepare(
    `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.storeId,
    input.partyType,
    input.partyId,
    input.entryType,
    input.docType,
    input.docId ?? null,
    input.docNo ?? null,
    input.docDate,
    input.amountPaise,
    input.description ?? null,
    input.createdBy ?? null,
    input.createdAt ?? `${input.docDate}T10:00:00.000Z`,
  )
  return id
}

/* ------------------------------------------------------------------ */
/* sales fixtures                                                      */
/* ------------------------------------------------------------------ */

export interface SaleLineFixture {
  productId: string
  productSnapshot?: Record<string, unknown>
  hsn?: string | null
  taxRateBp?: number
  qtyBase: number
  qtyUnits?: number
  unitPricePaise?: number
  grossPaise?: number
  discountPaise?: number
  taxablePaise: number
  cgstPaise?: number
  sgstPaise?: number
  igstPaise?: number
  lineTotalPaise: number
  cogsPaise?: number
  lotId?: string
  lotQtyBase?: number
  unitCostMicros?: number
  batchSnapshot?: string | null
  expirySnapshot?: string | null
}

export interface SaleFixtureInput {
  storeId: string
  invoiceNo: string
  invoiceNumber?: number
  businessDate: string
  status?: 'posted' | 'voided'
  customerId?: string | null
  customerSnapshot?: Record<string, unknown>
  sellerSnapshot?: Record<string, unknown>
  shiftId?: string | null
  notes?: string | null
  createdBy: string
  createdAt?: string
  /** Header-level invoice round-off adjustment (signed paise); total = SUM(line totals) + roundoff. Default 0. */
  roundoffPaise?: number
  tenders?: Array<{ mode: 'cash' | 'upi' | 'card' | 'credit'; amountPaise: number; status?: 'confirmed' | 'pending' | 'failed' | 'refunded'; reference?: string | null }>
  lines: SaleLineFixture[]
}

export interface InsertedSale {
  saleId: string
  lineIds: string[]
  lineLots: Array<{ saleLineId: string; saleLineLotId: string; lotId: string; qtyBase: number }>
}

export function insertSale(db: Db, input: SaleFixtureInput): InsertedSale {
  const saleId = newId()
  const createdAt = input.createdAt ?? `${input.businessDate}T09:00:00.000Z`
  const lines = input.lines
  const gross = lines.reduce((s, l) => s + (l.grossPaise ?? l.lineTotalPaise), 0)
  const discount = lines.reduce((s, l) => s + (l.discountPaise ?? 0), 0)
  const taxable = lines.reduce((s, l) => s + l.taxablePaise, 0)
  const cgst = lines.reduce((s, l) => s + (l.cgstPaise ?? 0), 0)
  const sgst = lines.reduce((s, l) => s + (l.sgstPaise ?? 0), 0)
  const igst = lines.reduce((s, l) => s + (l.igstPaise ?? 0), 0)
  const roundoff = input.roundoffPaise ?? 0
  const total = lines.reduce((s, l) => s + l.lineTotalPaise, 0) + roundoff
  const cogs = lines.reduce((s, l) => s + (l.cogsPaise ?? 0), 0)
  const invoiceNumber = input.invoiceNumber ?? Number(input.invoiceNo.replace(/\D/g, '') || 1)
  const store = get<{ name: string; gstin: string | null; state_code: string | null }>(db, 'SELECT name, gstin, state_code FROM stores WHERE id = ?', input.storeId)

  db.prepare(
    `INSERT INTO sales(id, store_id, invoice_series, invoice_number, invoice_no, status, business_date, sold_at, customer_id, customer_snapshot_json,
        seller_snapshot_json, shift_id, gross_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, roundoff_paise, total_paise,
        cogs_paise, notes, created_by, created_at)
     VALUES (?, ?, 'FIX', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    saleId,
    input.storeId,
    invoiceNumber,
    input.invoiceNo,
    input.status ?? 'posted',
    input.businessDate,
    createdAt,
    input.customerId ?? null,
    JSON.stringify(input.customerSnapshot ?? {}),
    JSON.stringify(input.sellerSnapshot ?? { name: store.name, gstin: store.gstin, stateCode: store.state_code }),
    input.shiftId ?? null,
    gross,
    discount,
    taxable,
    cgst,
    sgst,
    igst,
    roundoff,
    total,
    cogs,
    input.notes ?? null,
    input.createdBy,
    createdAt,
  )

  const lineIds: string[] = []
  const lineLots: InsertedSale['lineLots'] = []
  lines.forEach((line, index) => {
    const lineId = newId()
    lineIds.push(lineId)
    db.prepare(
      `INSERT INTO sale_lines(id, sale_id, line_no, product_id, product_snapshot_json, unit_code, qty_units, qty_base, unit_mrp_paise, unit_price_paise,
          gross_paise, discount_paise, taxable_paise, tax_rate_bp, tax_inclusive, cgst_paise, sgst_paise, igst_paise, line_total_paise, cogs_paise, hsn, schedule, created_at)
       VALUES (?, ?, ?, ?, ?, 'unit', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'otc', ?)`,
    ).run(
      lineId,
      saleId,
      index + 1,
      line.productId,
      JSON.stringify(line.productSnapshot ?? {}),
      line.qtyUnits ?? line.qtyBase,
      line.qtyBase,
      line.unitPricePaise ?? line.lineTotalPaise,
      line.unitPricePaise ?? line.lineTotalPaise,
      line.grossPaise ?? line.lineTotalPaise,
      line.discountPaise ?? 0,
      line.taxablePaise,
      line.taxRateBp ?? 0,
      line.cgstPaise ?? 0,
      line.sgstPaise ?? 0,
      line.igstPaise ?? 0,
      line.lineTotalPaise,
      line.cogsPaise ?? 0,
      line.hsn ?? null,
      createdAt,
    )
    if (line.lotId) {
      const saleLineLotId = newId()
      db.prepare(
        `INSERT INTO sale_line_lots(id, sale_line_id, sale_id, lot_id, product_id, qty_base, unit_cost_micros, cogs_paise, mrp_snapshot_paise, expiry_snapshot, batch_snapshot, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(saleLineLotId, lineId, saleId, line.lotId, line.productId, line.lotQtyBase ?? line.qtyBase, line.unitCostMicros ?? 0, line.cogsPaise ?? 0, 0, line.expirySnapshot ?? null, line.batchSnapshot ?? null, createdAt)
      lineLots.push({ saleLineId: lineId, saleLineLotId, lotId: line.lotId, qtyBase: line.lotQtyBase ?? line.qtyBase })
    }
  })

  for (const tender of input.tenders ?? []) {
    db.prepare(
      `INSERT INTO tenders(id, sale_id, mode, amount_paise, tendered_paise, change_paise, reference, status, confirmed_at, created_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    ).run(newId(), saleId, tender.mode, tender.amountPaise, tender.amountPaise, tender.reference ?? null, tender.status ?? 'confirmed', (tender.status ?? 'confirmed') === 'confirmed' ? createdAt : null, createdAt)
  }

  return { saleId, lineIds, lineLots }
}

export interface ReturnLineFixture {
  saleLineId: string
  productId: string
  qtyBase: number
  qtyUnits?: number
  unitPricePaise?: number
  grossReversedPaise?: number
  taxableReversedPaise: number
  cgstReversedPaise?: number
  sgstReversedPaise?: number
  igstReversedPaise?: number
  totalReversedPaise: number
  cogsReversedPaise?: number
  taxRateBp?: number
  lotAllocations?: Array<{ saleLineLotId: string; lotId: string; qtyBase: number; cogsReversedPaise: number }>
}

export interface ReturnFixtureInput {
  storeId: string
  returnNo: string
  saleId: string
  businessDate: string
  reason?: string
  refundMode?: 'cash' | 'credit' | 'original'
  createdBy: string
  createdAt?: string
  /** Header refund total. Defaults to SUM(line totals); set it to include a round-off reversal. */
  refundTotalPaise?: number
  lines: ReturnLineFixture[]
}

export function insertReturn(db: Db, input: ReturnFixtureInput): { returnId: string; lineIds: string[] } {
  const returnId = newId()
  const createdAt = input.createdAt ?? `${input.businessDate}T15:00:00.000Z`
  const taxable = input.lines.reduce((s, l) => s + l.taxableReversedPaise, 0)
  const cgst = input.lines.reduce((s, l) => s + (l.cgstReversedPaise ?? 0), 0)
  const sgst = input.lines.reduce((s, l) => s + (l.sgstReversedPaise ?? 0), 0)
  const igst = input.lines.reduce((s, l) => s + (l.igstReversedPaise ?? 0), 0)
  const total = input.refundTotalPaise ?? input.lines.reduce((s, l) => s + l.totalReversedPaise, 0)
  const cogs = input.lines.reduce((s, l) => s + (l.cogsReversedPaise ?? 0), 0)
  db.prepare(
    `INSERT INTO sale_returns(id, store_id, return_no, sale_id, business_date, reason, refund_mode, refund_total_paise, taxable_reversed_paise, tax_reversed_paise, cogs_reversed_paise, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(returnId, input.storeId, input.returnNo, input.saleId, input.businessDate, input.reason ?? 'Synthetic fixture return', input.refundMode ?? 'cash', total, taxable, cgst + sgst + igst, cogs, input.createdBy, createdAt)

  const lineIds: string[] = []
  for (const line of input.lines) {
    const lineId = newId()
    lineIds.push(lineId)
    db.prepare(
      `INSERT INTO sale_return_lines(id, return_id, sale_line_id, sale_id, product_id, unit_code, qty_units, qty_base, unit_price_paise, gross_reversed_paise, discount_reversed_paise,
          taxable_reversed_paise, cgst_reversed_paise, sgst_reversed_paise, igst_reversed_paise, total_reversed_paise, cogs_reversed_paise, tax_rate_bp, created_at)
       VALUES (?, ?, ?, ?, ?, 'unit', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      lineId,
      returnId,
      line.saleLineId,
      input.saleId,
      line.productId,
      line.qtyUnits ?? line.qtyBase,
      line.qtyBase,
      line.unitPricePaise ?? line.totalReversedPaise,
      line.grossReversedPaise ?? line.totalReversedPaise,
      line.taxableReversedPaise,
      line.cgstReversedPaise ?? 0,
      line.sgstReversedPaise ?? 0,
      line.igstReversedPaise ?? 0,
      line.totalReversedPaise,
      line.cogsReversedPaise ?? 0,
      line.taxRateBp ?? 0,
      createdAt,
    )
    for (const allocation of line.lotAllocations ?? []) {
      db.prepare(
        `INSERT INTO sale_return_lots(id, return_line_id, return_id, sale_id, sale_line_lot_id, lot_id, product_id, qty_base, cogs_reversed_paise, disposition, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'quarantined', ?)`,
      ).run(newId(), lineId, returnId, input.saleId, allocation.saleLineLotId, allocation.lotId, line.productId, allocation.qtyBase, allocation.cogsReversedPaise, createdAt)
    }
  }
  return { returnId, lineIds }
}

/* ------------------------------------------------------------------ */
/* purchases and claims fixtures                                       */
/* ------------------------------------------------------------------ */

export interface PurchaseLineFixture {
  productId: string
  productNameText?: string
  hsn?: string | null
  taxRateBp?: number
  taxablePaise: number
  taxPaise: number
  lineTotalPaise: number
  qtyUnits?: number
  qtyBase?: number
}

export interface PurchaseFixtureInput {
  storeId: string
  supplierId: string
  invoiceNo: string
  invoiceDate: string
  createdBy: string
  createdAt?: string
  status?: 'draft' | 'posted' | 'cancelled'
  shippingPaise?: number
  roundoffPaise?: number
  totalPaise?: number
  lines: PurchaseLineFixture[]
}

export function insertPurchase(db: Db, input: PurchaseFixtureInput): string {
  const id = newId()
  const createdAt = input.createdAt ?? `${input.invoiceDate}T09:00:00.000Z`
  const subtotal = input.lines.reduce((s, l) => s + l.taxablePaise, 0)
  const taxable = subtotal
  const tax = input.lines.reduce((s, l) => s + l.taxPaise, 0)
  const linesTotal = input.lines.reduce((s, l) => s + l.lineTotalPaise, 0)
  const shipping = input.shippingPaise ?? 0
  const roundoff = input.roundoffPaise ?? 0
  const total = input.totalPaise ?? linesTotal + shipping + roundoff
  db.prepare(
    `INSERT INTO purchases(id, store_id, supplier_id, invoice_no, invoice_no_normalized, invoice_date, status, source, payment_mode, subtotal_paise, taxable_paise, tax_paise,
        shipping_paise, roundoff_paise, total_paise, created_by, created_at, updated_at, posted_by, posted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', 'credit', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.storeId, input.supplierId, input.invoiceNo, input.invoiceNo.toUpperCase(), input.invoiceDate, input.status ?? 'posted', subtotal, taxable, tax, shipping, roundoff, total, input.createdBy, createdAt, createdAt, input.createdBy, createdAt)

  input.lines.forEach((line, index) => {
    db.prepare(
      `INSERT INTO purchase_lines(id, purchase_id, line_no, product_id, product_name_text, batch_no, expiry_date, qty_units, accepted_units, unit_code, unit_factor, qty_base, accepted_base,
          ptr_paise, mrp_paise, tax_rate_bp, hsn, taxable_paise, tax_paise, line_total_paise, computed_total_paise, effective_unit_cost_micros, validation_errors_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'PBATCH', '2028-01-31', ?, ?, 'unit', 1, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?, 0, '[]', ?, ?)`,
    ).run(
      newId(),
      id,
      index + 1,
      line.productId,
      line.productNameText ?? null,
      line.qtyUnits ?? line.qtyBase ?? 1,
      line.qtyUnits ?? line.qtyBase ?? 1,
      line.qtyBase ?? line.qtyUnits ?? 1,
      line.qtyBase ?? line.qtyUnits ?? 1,
      line.taxRateBp ?? 0,
      line.hsn ?? null,
      line.taxablePaise,
      line.taxPaise,
      line.lineTotalPaise,
      line.lineTotalPaise,
      createdAt,
      createdAt,
    )
  })
  return id
}

export function insertShortage(db: Db, input: { storeId: string; productId: string; qtyBase: number; status?: string; reason?: string | null; createdBy: string; createdAt?: string }): string {
  const id = newId()
  const ts = input.createdAt ?? '2026-12-22T09:00:00.000Z'
  db.prepare(
    `INSERT INTO shortages(id, store_id, product_id, qty_base, reason, source, status, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'manual', ?, ?, ?, ?)`,
  ).run(id, input.storeId, input.productId, input.qtyBase, input.reason ?? null, input.status ?? 'open', input.createdBy, ts, ts)
  return id
}

export function insertSupplierReturn(
  db: Db,
  input: { storeId: string; returnNo: string; supplierId: string; purchaseId: string; lotId: string; productId: string; qtyBase: number; expectedValuePaise: number; status: string; reason?: string; createdBy: string; createdAt?: string },
): string {
  const id = newId()
  const ts = input.createdAt ?? '2026-12-22T09:00:00.000Z'
  db.prepare(
    `INSERT INTO supplier_returns(id, store_id, return_no, supplier_id, purchase_id, lot_id, product_id, qty_base, expected_value_paise, reason, status, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.storeId, input.returnNo, input.supplierId, input.purchaseId, input.lotId, input.productId, input.qtyBase, input.expectedValuePaise, input.reason ?? 'Synthetic expiry claim', input.status, input.createdBy, ts)
  return id
}

/* ------------------------------------------------------------------ */
/* audit feed fixtures                                                 */
/* ------------------------------------------------------------------ */

export function insertPrintEvent(
  db: Db,
  input: { storeId: string; saleId: string | null; kind: string; format: string; action: string; actorUserId: string | null; note?: string | null; createdAt?: string },
): string {
  const id = newId()
  db.prepare(
    `INSERT INTO print_events(id, store_id, sale_id, kind, format, action, actor_user_id, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, input.storeId, input.saleId, input.kind, input.format, input.action, input.actorUserId, input.note ?? null, input.createdAt ?? '2026-12-22T11:00:00.000Z')
  return id
}

export function insertSaleVoid(
  db: Db,
  input: { storeId: string; saleId: string; voidNo: string; reason: string; refundTotalPaise: number; createdBy: string; createdAt?: string },
): string {
  const id = newId()
  db.prepare('INSERT INTO sale_voids(id, sale_id, void_no, reason, refund_total_paise, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    id,
    input.saleId,
    input.voidNo,
    input.reason,
    input.refundTotalPaise,
    input.createdBy,
    input.createdAt ?? '2026-12-22T11:00:00.000Z',
  )
  return id
}
