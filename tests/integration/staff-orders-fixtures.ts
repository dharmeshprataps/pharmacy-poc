/**
 * Synthetic fixtures for the CRM-04 staff-order integration tests. Demo users,
 * customers and most products come from `seedDemo`; custom products (a
 * "later stock" product, a non-splittable product, unverified/NDPS cases)
 * are inserted directly with a real product rule and stock lots so the tests
 * exercise the production service paths end to end. All data is fictional.
 */
import type { TestHarness } from '../helpers/app'
import { newId } from '../../src/server/db'
import { addLot, businessDateOf, ownerIdOf, storeIdOf } from './ops-fixtures'

export interface OrderProductInput {
  sku: string
  name?: string
  strength?: string | null
  schedule?: 'otc' | 'h' | 'h1' | 'x' | 'ndps' | 'unverified'
  rxRequired?: boolean
  classificationVerified?: boolean
  gstRateBp?: number
  packSize?: number
  mrpPaise?: number
  costPaisePerBase?: number
  /** Base units to open as saleable stock; 0/omitted = no lot yet ("later stock"). */
  lotQtyBase?: number
  looseSellable?: boolean
  packSellable?: boolean
  splittable?: boolean
  expiryDate?: string
  batchNo?: string
}

export interface OrderProductFixture {
  productId: string
  lotId: string | null
}

/** Insert a synthetic product + units + effective rule + optional opening lot. */
export function createOrderProduct(h: TestHarness, o: OrderProductInput): OrderProductFixture {
  const storeId = storeIdOf(h)
  const actorId = ownerIdOf(h)
  const now = h.now().toISOString()
  const productId = newId()
  const packSize = o.packSize ?? 10
  const packLabel = packSize > 1 ? `Strip of ${packSize} tablets` : 'Unit'
  h.db
    .prepare(
      `INSERT INTO products(id, store_id, sku_code, name, brand, generic_name, strength, dosage_form, route, release_type, manufacturer, pack_size_base, pack_label,
         base_unit_label, boxes_per_case, barcode, category, default_rack, splittable, status, composition_json, provenance_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'Test Brand', 'Synthetic active', ?, 'Tablet', 'Oral', 'Immediate', 'Test Labs (synthetic)', ?, ?, 'tablet', NULL, NULL, 'Synthetic', 'T-02', ?, 'active', '[]', '{}', ?, ?)`,
    )
    .run(productId, storeId, o.sku, o.name ?? `Test Order ${o.sku}`, o.strength ?? '500 mg', packSize, packLabel, o.splittable === false ? 0 : 1, now, now)
  h.db
    .prepare(
      `INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at)
       VALUES (?, ?, 'tablet', 'tablet', 1, ?, 1, ?, 0, ?)`,
    )
    .run(newId(), productId, o.looseSellable === false ? 0 : 1, packSize === 1 ? 1 : 0, now)
  if (packSize > 1) {
    h.db
      .prepare(
        `INSERT INTO product_units(id, product_id, code, label, factor_to_base, can_sell, can_purchase, is_default_sale, is_default_purchase, created_at)
         VALUES (?, ?, 'pack', ?, ?, ?, 1, 1, 0, ?)`,
      )
      .run(newId(), productId, packLabel, packSize, o.packSellable === false ? 0 : 1, now)
  }
  h.db
    .prepare(
      `INSERT INTO product_rules(id, store_id, product_id, effective_from, effective_to, hsn, gst_rate_bp, tax_inclusive, schedule, prescription_required,
         classification_verified, storage_class, source, verified_at, created_by, created_at)
       VALUES (?, ?, ?, '2020-01-01', NULL, '30049099', ?, 1, ?, ?, ?, 'room', 'synthetic order test fixture', ?, ?, ?)`,
    )
    .run(newId(), storeId, productId, o.gstRateBp ?? 1200, o.schedule ?? 'otc', o.rxRequired ? 1 : 0, o.classificationVerified === false ? 0 : 1, now, actorId, now)
  let lotId: string | null = null
  if (o.lotQtyBase && o.lotQtyBase > 0) {
    lotId = addLot(h, {
      productId,
      expiryDate: o.expiryDate ?? '2027-09-30',
      qtyBase: o.lotQtyBase,
      costPaisePerBase: o.costPaisePerBase ?? 300,
      mrpPaise: o.mrpPaise ?? 5000,
      batchNo: o.batchNo ?? `${o.sku}-A`,
    })
  }
  return { productId, lotId }
}

export function productBySku(h: TestHarness, sku: string): { id: string; name: string; pack_size_base: number } {
  return h.db.prepare('SELECT id, name, pack_size_base FROM products WHERE sku_code = ? AND store_id = ?').get(sku, storeIdOf(h)) as { id: string; name: string; pack_size_base: number }
}

export function lotIdByBatch(h: TestHarness, batchNo: string): string {
  return (h.db.prepare('SELECT id FROM lots WHERE batch_no = ? AND store_id = ?').get(batchNo, storeIdOf(h)) as { id: string }).id
}

export function countRows(h: TestHarness, sql: string, ...params: unknown[]): number {
  const row = h.db.prepare(sql).get(...(params as never[])) as Record<string, unknown> | undefined
  return Number(row ? Object.values(row)[0] : 0)
}

export function stateQty(h: TestHarness, lotId: string, state: string): number {
  return countRows(h, 'SELECT COALESCE(SUM(qty_delta), 0) FROM stock_movements WHERE lot_id = ? AND state = ?', lotId, state)
}

export function userIdByUsername(h: TestHarness, username: string): string {
  return (h.db.prepare('SELECT id FROM users WHERE username = ?').get(username) as { id: string }).id
}

export function customerIdByName(h: TestHarness, name: string): string {
  return (h.db.prepare('SELECT id FROM customers WHERE name = ? AND store_id = ?').get(name, storeIdOf(h)) as { id: string }).id
}

export { businessDateOf, storeIdOf }
