/**
 * Synthetic SQL fixtures for the operations integration tests. Other modules
 * (purchasing, sales, finance) are not merged into this branch, so these helpers
 * insert their schema rows directly while using the real inventory-core primitives
 * for every stock movement. All names/numbers are fictional test data.
 */
import type { TestHarness } from '../helpers/app'
import { newId, toJson } from '../../src/server/db'
import { appendStockMovement, createLot, getProduct, type StockState } from '../../src/server/services/inventory-core'

export function storeIdOf(h: TestHarness): string {
  return (h.db.prepare('SELECT id FROM stores ORDER BY created_at LIMIT 1').get() as { id: string }).id
}

export function businessDateOf(h: TestHarness): string {
  return (h.db.prepare('SELECT business_date FROM stores ORDER BY created_at LIMIT 1').get() as { business_date: string }).business_date
}

export function ownerIdOf(h: TestHarness): string {
  return (h.db.prepare("SELECT id FROM users WHERE username = 'owner' LIMIT 1").get() as { id: string }).id
}

export function createSupplier(
  h: TestHarness,
  o: { code: string; name?: string; leadTimeDays?: number; returnWindowDays?: number; termsVerified?: boolean; active?: boolean },
): string {
  const id = newId()
  const now = h.now().toISOString()
  h.db
    .prepare(
      `INSERT INTO suppliers(id, store_id, code, name, gstin, contact_person, phone, state, state_code, payment_terms_days, credit_limit_paise, lead_time_days, return_window_days, return_terms_verified, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, 'Fixture Contact', '9000000000', 'Maharashtra', '27', 0, 0, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      storeIdOf(h),
      o.code,
      o.name ?? `Fixture Supplier ${o.code}`,
      o.leadTimeDays ?? 0,
      o.returnWindowDays ?? 30,
      o.termsVerified ? 1 : 0,
      o.active === false ? 0 : 1,
      now,
      now,
    )
  return id
}

/** Create an active product with a base unit and one purchasable pack unit. */
export function createProduct(
  h: TestHarness,
  o: { sku: string; name?: string; packSize?: number; purchaseFactor?: number; rack?: string },
): string {
  const id = newId()
  const storeId = storeIdOf(h)
  const now = h.now().toISOString()
  const packSize = o.packSize ?? 10
  const purchaseFactor = o.purchaseFactor ?? packSize
  const rack = o.rack ?? 'FIX-01'
  h.db
    .prepare(
      `INSERT INTO products(id, store_id, sku_code, name, brand, generic_name, strength, dosage_form, route, release_type, manufacturer, pack_size_base, pack_label, base_unit_label, boxes_per_case, barcode, category, default_rack, splittable, composition_json, provenance_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'FixtureBrand', 'Synthetic ingredient', '10 mg', 'Tablet', 'Oral', 'Immediate', 'Fixture Labs (synthetic)', ?, ?, 'tablet', NULL, NULL, 'Fixture', ?, 1, '[]', '{}', ?, ?)`,
    )
    .run(id, storeId, o.sku, o.name ?? `Fixture Product ${o.sku}`, packSize, `Pack of ${packSize}`, rack, now, now)
  h.db
    .prepare(
      `INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at)
       VALUES (?, ?, 'unit', 'tablet', 1, 1, 1, ?, ?, ?)`,
    )
    .run(newId(), id, purchaseFactor === 1 ? 1 : 0, purchaseFactor === 1 ? 1 : 0, now)
  if (purchaseFactor > 1) {
    h.db
      .prepare(
        `INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at)
         VALUES (?, ?, 'pack', ?, ?, 1, 1, 1, 1, ?)`,
      )
      .run(newId(), id, `Pack of ${purchaseFactor}`, purchaseFactor, now)
  }
  return id
}

export function setPolicy(
  h: TestHarness,
  productId: string,
  o: { safetyStockBase?: number; targetStockBase?: number; minStockBase?: number; defaultSupplierId?: string | null },
): void {
  h.db
    .prepare(
      `INSERT INTO stock_policies(product_id, store_id, min_stock_base, target_stock_base, safety_stock_base, default_supplier_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(product_id) DO UPDATE SET min_stock_base = excluded.min_stock_base, target_stock_base = excluded.target_stock_base,
         safety_stock_base = excluded.safety_stock_base, default_supplier_id = excluded.default_supplier_id, updated_at = excluded.updated_at`,
    )
    .run(productId, storeIdOf(h), o.minStockBase ?? 0, o.targetStockBase ?? 0, o.safetyStockBase ?? 0, o.defaultSupplierId ?? null, h.now().toISOString())
}

/** Insert a lot at a known landed cost (paise per base unit) and open `qtyBase` in `state`. */
export function addLot(
  h: TestHarness,
  o: {
    productId: string
    supplierId?: string | null
    purchaseId?: string | null
    purchaseLineId?: string | null
    batchNo?: string
    expiryDate: string
    qtyBase: number
    costPaisePerBase?: number
    rack?: string
    mrpPaise?: number
    state?: StockState
    createdBy?: string
  },
): string {
  const product = getProduct(h.db, storeIdOf(h), o.productId)
  const now = h.now()
  const lot = createLot(h.db, {
    storeId: storeIdOf(h),
    productId: o.productId,
    supplierId: o.supplierId ?? null,
    purchaseId: o.purchaseId ?? null,
    purchaseLineId: o.purchaseLineId ?? null,
    batchNo: o.batchNo ?? `BATCH-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
    expiryDate: o.expiryDate,
    mrpPaise: o.mrpPaise ?? 5000,
    packSizeBase: product.pack_size_base,
    rack: o.rack ?? product.default_rack ?? 'FIX-01',
    landedCostMicros: (o.costPaisePerBase ?? 0) * 1_000_000,
    receivedBaseQty: o.qtyBase,
    isOpening: true,
    createdBy: o.createdBy ?? ownerIdOf(h),
    now,
  })
  appendStockMovement(h.db, {
    storeId: storeIdOf(h),
    lotId: lot.id,
    productId: o.productId,
    type: 'fixture_open',
    state: o.state ?? 'saleable',
    qtyDelta: o.qtyBase,
    sourceType: 'fixture',
    sourceId: null,
    reason: 'Synthetic fixture lot',
    actorUserId: ownerIdOf(h),
    businessDate: businessDateOf(h),
    now,
  })
  return lot.id
}

export interface FixturePurchaseLine {
  productId: string
  qtyBase: number
  batchNo?: string
  expiryDate?: string
}

/** Insert a purchase (default posted) with optional lines and a supplier payable ledger entry. */
export function addPurchase(
  h: TestHarness,
  o: {
    supplierId: string
    invoiceNo?: string
    invoiceDate?: string
    totalPaise?: number
    status?: 'draft' | 'posted'
    lines?: FixturePurchaseLine[]
    ledger?: boolean
  },
): { purchaseId: string; invoiceNo: string; ledgerEntryId: string | null; lineIds: string[] } {
  const db = h.db
  const storeId = storeIdOf(h)
  const now = h.now().toISOString()
  const count = (db.prepare("SELECT COUNT(*) AS c FROM purchases WHERE store_id = ? AND invoice_no LIKE 'FIX-PINV-%'").get(storeId) as { c: number }).c
  const invoiceNo = o.invoiceNo ?? `FIX-PINV-${String(count + 1).padStart(4, '0')}`
  const invoiceDate = o.invoiceDate ?? businessDateOf(h)
  const totalPaise = o.totalPaise ?? 0
  const status = o.status ?? 'posted'
  const purchaseId = newId()
  db.prepare(
    `INSERT INTO purchases(id, store_id, supplier_id, invoice_no, invoice_no_normalized, invoice_date, status, source, notes, payment_mode, subtotal_paise, total_paise, created_by, created_at, updated_at, posted_by, posted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'manual', 'Synthetic fixture purchase', 'credit', ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    purchaseId,
    storeId,
    o.supplierId,
    invoiceNo,
    invoiceNo.toLowerCase(),
    invoiceDate,
    status,
    totalPaise,
    totalPaise,
    ownerIdOf(h),
    now,
    now,
    status === 'posted' ? ownerIdOf(h) : null,
    status === 'posted' ? now : null,
  )
  const lineIds: string[] = []
  for (const [index, line] of (o.lines ?? []).entries()) {
    const lineId = newId()
    db.prepare(
      `INSERT INTO purchase_lines(id, purchase_id, line_no, product_id, batch_no, expiry_date, qty_units, qty_base, accepted_units, accepted_base, unit_code, unit_factor, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unit', 1, ?, ?)`,
    ).run(
      lineId,
      purchaseId,
      index + 1,
      line.productId,
      line.batchNo ?? null,
      line.expiryDate ?? null,
      line.qtyBase,
      line.qtyBase,
      line.qtyBase,
      line.qtyBase,
      now,
      now,
    )
    lineIds.push(lineId)
  }
  let ledgerEntryId: string | null = null
  if (status === 'posted' && o.ledger !== false && totalPaise > 0) {
    ledgerEntryId = addLedgerEntry(h, {
      partyType: 'supplier',
      partyId: o.supplierId,
      entryType: 'purchase',
      docType: 'purchase',
      docId: purchaseId,
      docNo: invoiceNo,
      docDate: invoiceDate,
      amountPaise: totalPaise,
      description: `Fixture purchase ${invoiceNo}`,
    })
  }
  return { purchaseId, invoiceNo, ledgerEntryId, lineIds }
}

export function addLedgerEntry(
  h: TestHarness,
  o: {
    partyType: 'customer' | 'supplier'
    partyId: string
    entryType: string
    docType: string
    docId?: string | null
    docNo?: string | null
    docDate?: string
    amountPaise: number
    description?: string | null
  },
): string {
  const id = newId()
  const now = h.now().toISOString()
  h.db
    .prepare(
      `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      storeIdOf(h),
      o.partyType,
      o.partyId,
      o.entryType,
      o.docType,
      o.docId ?? null,
      o.docNo ?? null,
      o.docDate ?? businessDateOf(h),
      o.amountPaise,
      o.description ?? null,
      ownerIdOf(h),
      now,
    )
  return id
}

/**
 * Insert a posted (or voided) sale and its lines. Stock is not changed unless `stockOut`
 * entries are supplied (sales posting is another module's responsibility).
 */
export function addSale(
  h: TestHarness,
  o: {
    customerId?: string | null
    businessDate?: string
    soldAt?: string
    status?: 'posted' | 'voided'
    lines: Array<{ productId: string; qtyBase: number; lineTotalPaise?: number }>
    totalPaise?: number
    stockOut?: Array<{ lotId: string; state: 'saleable' | 'reserved'; qtyBase: number }>
  },
): { saleId: string; invoiceNo: string } {
  const db = h.db
  const storeId = storeIdOf(h)
  const now = h.now().toISOString()
  const businessDate = o.businessDate ?? businessDateOf(h)
  const seq = (db.prepare('SELECT COALESCE(MAX(invoice_number), 0) + 1 AS n FROM sales WHERE store_id = ?').get(storeId) as { n: number }).n
  const invoiceNo = `FIX-INV-${String(seq).padStart(4, '0')}`
  const saleId = newId()
  const total = o.totalPaise ?? o.lines.reduce((sum, line) => sum + (line.lineTotalPaise ?? line.qtyBase * 1000), 0)
  db.prepare(
    `INSERT INTO sales(id, store_id, invoice_series, invoice_number, invoice_no, status, business_date, sold_at, customer_id, customer_snapshot_json, seller_snapshot_json, gross_paise, taxable_paise, total_paise, cogs_paise, created_by, created_at)
     VALUES (?, ?, 'MAIN', ?, ?, ?, ?, ?, ?, '{}', '{}', ?, ?, ?, 0, ?, ?)`,
  ).run(saleId, storeId, seq, invoiceNo, o.status ?? 'posted', businessDate, o.soldAt ?? now, o.customerId ?? null, total, total, total, ownerIdOf(h), now)
  for (const [index, line] of o.lines.entries()) {
    const product = db.prepare('SELECT id, name, sku_code FROM products WHERE id = ?').get(line.productId) as { id: string; name: string; sku_code: string } | undefined
    const lineTotal = line.lineTotalPaise ?? line.qtyBase * 1000
    db.prepare(
      `INSERT INTO sale_lines(id, sale_id, line_no, product_id, product_snapshot_json, unit_code, qty_units, qty_base, unit_mrp_paise, unit_price_paise, gross_paise, taxable_paise, line_total_paise, cogs_paise, schedule, created_at)
       VALUES (?, ?, ?, ?, ?, 'unit', ?, ?, 0, 0, ?, ?, ?, 0, 'otc', ?)`,
    ).run(
      newId(),
      saleId,
      index + 1,
      line.productId,
      toJson({ id: product?.id, name: product?.name ?? 'Fixture', skuCode: product?.sku_code ?? 'FIX' }),
      line.qtyBase,
      line.qtyBase,
      lineTotal,
      lineTotal,
      lineTotal,
      now,
    )
  }
  for (const movement of o.stockOut ?? []) {
    appendStockMovement(db, {
      storeId,
      lotId: movement.lotId,
      productId: (db.prepare('SELECT product_id FROM lots WHERE id = ?').get(movement.lotId) as { product_id: string }).product_id,
      type: 'sale',
      state: movement.state,
      qtyDelta: -movement.qtyBase,
      sourceType: 'sale',
      sourceId: saleId,
      reason: 'Synthetic fixture sale stock-out',
      actorUserId: ownerIdOf(h),
      businessDate,
      now: h.now(),
    })
  }
  return { saleId, invoiceNo }
}

/** Insert a sale return (used to verify net demand = sold - returned). */
export function addReturn(
  h: TestHarness,
  o: { saleId: string; productId: string; qtyBase: number; businessDate?: string },
): { returnId: string; returnNo: string } {
  const db = h.db
  const storeId = storeIdOf(h)
  const now = h.now().toISOString()
  const saleLine = db.prepare('SELECT id FROM sale_lines WHERE sale_id = ? AND product_id = ? LIMIT 1').get(o.saleId, o.productId) as { id: string } | undefined
  if (!saleLine) throw new Error('Fixture return needs a sale line for the product')
  const count = (db.prepare("SELECT COUNT(*) AS c FROM sale_returns WHERE store_id = ? AND return_no LIKE 'FIX-RET-%'").get(storeId) as { c: number }).c
  const returnNo = `FIX-RET-${String(count + 1).padStart(4, '0')}`
  const returnId = newId()
  db.prepare(
    `INSERT INTO sale_returns(id, store_id, return_no, sale_id, business_date, reason, refund_mode, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'customer_return', 'cash', ?, ?)`,
  ).run(returnId, storeId, returnNo, o.saleId, o.businessDate ?? businessDateOf(h), ownerIdOf(h), now)
  db.prepare(
    `INSERT INTO sale_return_lines(id, return_id, sale_line_id, sale_id, product_id, unit_code, qty_units, qty_base, created_at)
     VALUES (?, ?, ?, ?, ?, 'unit', ?, ?, ?)`,
  ).run(newId(), returnId, saleLine.id, o.saleId, o.productId, o.qtyBase, o.qtyBase, now)
  return { returnId, returnNo }
}

/** Insert a confirmed customer payment (negative signed ledger entry + payment row + allocation). */
export function addCustomerPayment(
  h: TestHarness,
  o: { customerId: string; amountPaise: number; allocateToEntryId?: string; reference?: string; mode?: string; businessDate?: string },
): { paymentId: string; entryId: string; allocationId: string | null } {
  const db = h.db
  const now = h.now().toISOString()
  const bd = o.businessDate ?? businessDateOf(h)
  const paymentId = newId()
  const entryId = addLedgerEntry(h, {
    partyType: 'customer',
    partyId: o.customerId,
    entryType: 'payment',
    docType: 'payment',
    docId: paymentId,
    docNo: o.reference ?? null,
    docDate: bd,
    amountPaise: -o.amountPaise,
    description: `Fixture payment ${o.reference ?? ''}`.trim(),
  })
  db.prepare(
    `INSERT INTO payments(id, store_id, party_type, party_id, entry_id, amount_paise, mode, reference, status, business_date, shift_id, created_by, created_at)
     VALUES (?, ?, 'customer', ?, ?, ?, ?, ?, 'confirmed', ?, NULL, ?, ?)`,
  ).run(paymentId, storeIdOf(h), o.customerId, entryId, o.amountPaise, o.mode ?? 'upi', o.reference ?? null, bd, ownerIdOf(h), now)
  let allocationId: string | null = null
  if (o.allocateToEntryId) {
    allocationId = newId()
    db.prepare('INSERT INTO allocations(id, payment_id, entry_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)').run(allocationId, paymentId, o.allocateToEntryId, o.amountPaise, now)
  }
  return { paymentId, entryId, allocationId }
}

export function createRecall(h: TestHarness, o: { productId: string; batchNo: string }): string {
  const id = newId()
  const now = h.now().toISOString()
  h.db
    .prepare(
      `INSERT INTO recalls(id, store_id, product_id, batch_no, reason, source, recalled_at, recalled_by, status, created_at)
       VALUES (?, ?, ?, ?, 'Synthetic fixture recall', 'fixture', ?, ?, 'active', ?)`,
    )
    .run(id, storeIdOf(h), o.productId, o.batchNo, now, ownerIdOf(h), now)
  return id
}

/** Insert a second store (used only for store-scope isolation tests). */
export function createOtherStore(h: TestHarness, code: string): string {
  const id = newId()
  const now = h.now().toISOString()
  h.db
    .prepare(
      `INSERT INTO stores(id, code, name, fiscal_year_start, fiscal_year_end, business_date, setup_complete, created_at, updated_at)
       VALUES (?, ?, ?, '2026-04-01', '2027-03-31', '2026-12-22', 1, ?, ?)`,
    )
    .run(id, code, `Other Store ${code}`, now, now)
  return id
}

export function saleableOf(h: TestHarness, lotId: string): number {
  return Number((h.db.prepare("SELECT COALESCE(SUM(qty_delta), 0) AS q FROM stock_movements WHERE lot_id = ? AND state = 'saleable'").get(lotId) as { q: number }).q)
}

export function stateBalance(h: TestHarness, lotId: string, state: string): number {
  return Number((h.db.prepare('SELECT COALESCE(SUM(qty_delta), 0) AS q FROM stock_movements WHERE lot_id = ? AND state = ?').get(lotId, state) as { q: number }).q)
}

export function movementCount(h: TestHarness): number {
  return Number((h.db.prepare('SELECT COUNT(*) AS c FROM stock_movements WHERE store_id = ?').get(storeIdOf(h)) as { c: number }).c)
}
