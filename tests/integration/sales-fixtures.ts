/**
 * Synthetic fixtures shared by the sales / returns / prescriptions integration
 * tests. Demo users, shift and customers come from `seedDemo`; the exact
 * pricing fixtures (a ₹80 strip of 10, cost ₹5/unit; a 2+10 FEFO pair; H/H1/X
 * products) are inserted directly because the seeded demo catalogue is
 * pack-only. All data is fictional.
 */
import type { Db } from '../../src/server/db'
import { newId, toJson } from '../../src/server/db'

export const BUSINESS_DATE = '2026-12-22'
export const NOW_ISO = '2026-12-22T09:00:00.000Z'
export const NEW_ISO = NOW_ISO

export interface TestLotInput {
  batch: string
  expiry: string
  qty: number
  /** Lot MRP per pack (paise). */
  mrpPaise: number
  /** Landed cost in micro-paise per base unit. */
  costMicros: number
}

export interface TestProductInput {
  sku: string
  name?: string
  strength?: string | null
  schedule?: 'otc' | 'h' | 'h1' | 'x' | 'ndps' | 'unverified'
  rxRequired?: boolean
  classificationVerified?: boolean
  gstRateBp?: number
  taxInclusive?: boolean
  hsn?: string
  packSizeBase?: number
  /** Whether the loose base unit (`tablet`) can be sold. Default true. */
  looseSellable?: boolean
  /** Whether the `pack` unit can be sold (only exists when packSizeBase > 1). Default true. */
  packSellable?: boolean
  splittable?: boolean
  lots: TestLotInput[]
}

export interface TestProduct {
  productId: string
  sku: string
  lotIds: string[]
}

export function firstStoreId(db: Db): string {
  return (db.prepare('SELECT id FROM stores LIMIT 1').get() as { id: string }).id
}

export function ownerId(db: Db): string {
  return (db.prepare("SELECT id FROM users WHERE username = 'owner'").get() as { id: string }).id
}

/**
 * Insert a complete synthetic product: base + pack units, effective rule,
 * lots and opening saleable movements. Unit codes are `tablet` (factor 1) and
 * `pack` (factor = packSizeBase); the products are tablets for simplicity.
 */
export function createTestProduct(db: Db, input: TestProductInput): TestProduct {
  const storeId = firstStoreId(db)
  const actorId = ownerId(db)
  const ts = NEW_ISO
  const productId = newId()
  const packSize = input.packSizeBase ?? 10
  const name = input.name ?? `Test ${input.sku}`
  const sku = input.sku
  db.prepare(
    `INSERT INTO products(id, store_id, sku_code, name, brand, generic_name, strength, dosage_form, route, release_type, manufacturer, pack_size_base, pack_label,
       base_unit_label, barcode, category, default_rack, splittable, status, composition_json, provenance_json, version, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'Test Brand', 'Synthetic active', ?, 'Tablet', 'Oral', 'Immediate', 'Test Labs (synthetic)', ?, ?, 'tablet', NULL, 'Synthetic',
       'T-01', ?, 'active', ?, ?, 1, ?, ?)`,
  ).run(
    productId,
    storeId,
    sku,
    name,
    input.strength ?? '500 mg',
    packSize,
    packSize > 1 ? `Strip of ${packSize} tablets` : 'Unit',
    input.splittable === false ? 0 : 1,
    toJson([{ ingredient: 'Synthetic active', strength: input.strength ?? '500 mg' }]),
    toJson({ source: 'synthetic integration fixture' }),
    ts,
    ts,
  )
  // Base loose unit.
  db.prepare(
    `INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at)
     VALUES (?, ?, 'tablet', 'tablet', 1, ?, 1, ?, 0, ?)`,
  ).run(newId(), productId, input.looseSellable === false ? 0 : 1, packSize === 1 ? 1 : 0, ts)
  if (packSize > 1) {
    db.prepare(
      `INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at)
       VALUES (?, ?, 'pack', ?, ?, ?, 1, 1, 0, ?)`,
    ).run(newId(), productId, `Strip of ${packSize}`, packSize, input.packSellable === false ? 0 : 1, ts)
  }
  db.prepare(
    `INSERT INTO product_rules(id, store_id, product_id, effective_from, effective_to, hsn, gst_rate_bp, tax_inclusive, schedule, prescription_required,
       classification_verified, storage_class, source, verified_at, created_by, created_at)
     VALUES (?, ?, ?, '2020-01-01', NULL, ?, ?, ?, ?, ?, ?, 'room', 'synthetic test fixture', ?, ?, ?)`,
  ).run(
    newId(),
    storeId,
    productId,
    input.hsn ?? '30049099',
    input.gstRateBp ?? 1200,
    input.taxInclusive === false ? 0 : 1,
    input.schedule ?? 'otc',
    input.rxRequired ? 1 : 0,
    input.classificationVerified === false ? 0 : 1,
    ts,
    actorId,
    ts,
  )
  const lotIds: string[] = []
  for (const lot of input.lots) {
    const lotId = newId()
    lotIds.push(lotId)
    db.prepare(
      `INSERT INTO lots(id, store_id, product_id, supplier_id, batch_no, expiry_date, expiry_precision, mrp_paise, pack_size_base, rack,
         landed_cost_micros, received_base_qty, is_opening, created_by, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, 'day', ?, ?, 'T-01', ?, ?, 1, ?, ?)`,
    ).run(lotId, storeId, productId, lot.batch, lot.expiry, lot.mrpPaise, packSize, lot.costMicros, lot.qty, actorId, ts)
    db.prepare(
      `INSERT INTO stock_movements(id, store_id, lot_id, product_id, movement_group_id, type, state, qty_delta, source_type, source_id, reason, actor_user_id, business_date, created_at)
       VALUES (?, ?, ?, ?, ?, 'opening', 'saleable', ?, 'opening', ?, 'Synthetic opening stock', ?, ?, ?)`,
    ).run(newId(), storeId, lotId, productId, newId(), lot.qty, productId.slice(0, 8), actorId, BUSINESS_DATE, ts)
  }
  return { productId, sku, lotIds }
}

/** The exact ₹80 / 10-tablet strip at ₹5 landed cost per tablet fixture. */
export function para80(db: Db, sku = 'TEST-PARA-80'): TestProduct {
  return createTestProduct(db, {
    sku,
    name: 'Test Para 80',
    strength: '500 mg',
    packSizeBase: 10,
    lots: [{ batch: `${sku}-A`, expiry: '2027-02-28', qty: 120, mrpPaise: 8000, costMicros: 500_000_000 }],
  })
}

export function productRow(db: Db, sku: string): { id: string; name: string; pack_size_base: number } {
  return db.prepare('SELECT id, name, pack_size_base FROM products WHERE sku_code = ?').get(sku) as { id: string; name: string; pack_size_base: number }
}

export function lotByBatch(db: Db, batch: string): { id: string; product_id: string; expiry_date: string } {
  return db.prepare('SELECT id, product_id, expiry_date FROM lots WHERE batch_no = ?').get(batch) as { id: string; product_id: string; expiry_date: string }
}

export function customerId(db: Db, name: string): string {
  return (db.prepare('SELECT id FROM customers WHERE name = ?').get(name) as { id: string }).id
}

export function createCustomer(db: Db, input: { name: string; creditLimitPaise?: number; stateCode?: string | null; gstin?: string | null; customerType?: string }): string {
  const id = newId()
  const ts = NOW_ISO
  db.prepare(
    `INSERT INTO customers(id, store_id, name, phone, gstin, customer_type, state_code, address, credit_limit_paise, active, created_at, updated_at)
     VALUES (?, ?, ?, '9000000199', ?, ?, ?, '1 Synthetic Street', ?, 1, ?, ?)`,
  ).run(id, firstStoreId(db), input.name, input.gstin ?? null, input.customerType ?? 'individual', input.stateCode ?? '27', input.creditLimitPaise ?? 0, ts, ts)
  return id
}

export function openShiftId(db: Db): string {
  return (db.prepare("SELECT id FROM shifts WHERE status = 'open' ORDER BY opened_at DESC LIMIT 1").get() as { id: string }).id
}

export function userId(db: Db, username: string): string {
  return (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: string }).id
}

export function count(db: Db, sql: string, ...params: unknown[]): number {
  const row = db.prepare(sql).get(...(params as never[])) as Record<string, unknown> | undefined
  return Number(row ? Object.values(row)[0] : 0)
}

/** Saleable balance of a lot, derived from the append-only ledger. */
export function stateQty(db: Db, lotId: string, state: string): number {
  return count(db, 'SELECT COALESCE(SUM(qty_delta), 0) FROM stock_movements WHERE lot_id = ? AND state = ?', lotId, state)
}

export function ledgerBalance(db: Db, customerIdValue: string): number {
  return count(
    db,
    "SELECT COALESCE(SUM(amount_paise), 0) FROM ledger_entries WHERE party_type = 'customer' AND party_id = ?",
    customerIdValue,
  )
}

export function saleMovements(db: Db, saleId: string): number {
  return count(db, "SELECT COUNT(*) FROM stock_movements WHERE source_type = 'sale' AND source_id = ?", saleId)
}

/** Set a store setting for a test (keys are read by the sale/prescription services). */
export function setSetting(db: Db, key: string, value: unknown): void {
  db.prepare(
    `INSERT INTO store_settings(store_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(store_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
  ).run(firstStoreId(db), key, toJson(value), NOW_ISO)
}

/** Minimal valid 1x1 PNG used by prescription attachment tests. */
export const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
