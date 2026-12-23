/**
 * POS-11 — customer discounts, non-drug offers and institutional quotations
 * (offer/rule half; quotations live in `quotations.ts`).
 *
 * An *offer* is an owner-managed, effective-dated pricing rule. It can be
 * restricted by customer (specific customer / customer type / customer
 * category), product / product category / sale unit, minimum sale units and
 * validity dates; it carries a percent or flat-per-unit discount, an optional
 * per-line cap, a priority, and a stacking (combine) or exclusivity flag.
 *
 * Kinds:
 * - `customer_discount` — a customer-specific or category discount. May target
 *   any non-blocked product (H/H1 allowed; the Rx gate is untouched — a
 *   discount never bypasses prescription verification). Blocked Schedule X /
 *   NDPS / unverified lines can never receive an offer.
 * - `non_drug_promotion` — applies only to non-drug lines (effective rule
 *   `schedule='otc'` and no prescription requirement). A product-specific
 *   non-drug promotion may only be created for such a product.
 *
 * Determinism where rules overlap, per line:
 * 1. Only active rules whose validity window covers the store business date
 *    and whose selectors all match (customer requires a saved customer row)
 *    and whose product/unit/min-qty constraints match are candidates.
 * 2. If any candidate is exclusive (`stackable=false`), the single best
 *    exclusive candidate applies — sorted by priority DESC, then computed
 *    discount DESC, then code ASC, then id ASC. Stackable candidates do not
 *    combine with an exclusive one.
 * 3. Otherwise every stackable candidate applies (priority DESC, code ASC),
 *    each capped by its own cap and the line's remaining discountable amount
 *    (`gross − manual discount`). Discounts never exceed line gross.
 * 4. Percent discounts round half up to whole paise; flat discounts are
 *    `flatPerUnitPaise × qtyUnits`; both are then capped per line.
 *
 * Selection: a caller may pass `offerIds` (explicit selection — every selected
 * rule must be eligible; an expired / ineligible / wrong-customer selection is
 * rejected with 409 `OFFER_NOT_ELIGIBLE` and alters no price), or omit it for
 * auto-application of the deterministic best eligible offers. An explicit
 * empty array means "no offers".
 *
 * Authorized offer amounts are fed through the normal `priceBill` engine as
 * part of the line discount (`offerDiscountPaise` marks the authorized
 * portion), so GST, round-off, COGS and return reversal follow the existing
 * pricing path exactly. Cashier discount thresholds apply only to the manual
 * (non-offer) part; an offer is pre-authorized by its owner-managed rule.
 * Below-cost policy (`sales.blockBelowCost`) and all price/MRP caps still
 * apply. Offers never read or infer treatment needs from purchase history.
 */
import { z } from 'zod'
import type { Db } from '../db'
import { newId, toJson, withImmediate, pagination } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { writeAudit } from '../audit'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { getCustomerRow, normalizeCustomerCategory, type CustomerRow } from './customers'
import { getProduct, getProductUnit, getRuleForDate } from './inventory-core'

export const OFFER_KINDS = ['customer_discount', 'non_drug_promotion'] as const
export type OfferKind = (typeof OFFER_KINDS)[number]
const OFFER_STATUSES = ['active', 'archived'] as const
type OfferStatus = (typeof OFFER_STATUSES)[number]

export interface DiscountOfferRow {
  id: string
  store_id: string
  code: string
  name: string
  kind: OfferKind
  description: string | null
  customer_id: string | null
  customer_type: 'individual' | 'business' | null
  customer_category: string | null
  product_id: string | null
  product_category: string | null
  unit_code: string | null
  min_qty_units: number
  discount_bp: number
  flat_per_unit_paise: number
  max_discount_paise: number | null
  priority: number
  stackable: number
  valid_from: string
  valid_to: string
  status: OfferStatus
  created_by: string
  created_at: string
  updated_at: string
}

export type OfferState = 'active' | 'scheduled' | 'expired' | 'archived'

export interface OfferView {
  id: string
  code: string
  name: string
  kind: OfferKind
  description: string | null
  state: OfferState
  status: OfferStatus
  customerId: string | null
  customerType: 'individual' | 'business' | null
  customerCategory: string | null
  productId: string | null
  productCategory: string | null
  unitCode: string | null
  minQtyUnits: number
  discountBp: number
  flatPerUnitPaise: number
  maxDiscountPaise: number | null
  priority: number
  stackable: boolean
  validFrom: string
  validTo: string
  why: string
  createdBy: string
  createdAt: string
  updatedAt: string
}

export function offerState(offer: Pick<DiscountOfferRow, 'status' | 'valid_from' | 'valid_to'>, bizDate: string): OfferState {
  if (offer.status === 'archived') return 'archived'
  if (bizDate < offer.valid_from) return 'scheduled'
  if (bizDate > offer.valid_to) return 'expired'
  return 'active'
}

export function describeOffer(offer: Pick<DiscountOfferRow, 'kind' | 'discount_bp' | 'flat_per_unit_paise' | 'max_discount_paise' | 'customer_id' | 'customer_type' | 'customer_category' | 'product_id' | 'product_category' | 'unit_code' | 'min_qty_units' | 'priority' | 'stackable' | 'valid_from' | 'valid_to'>): string {
  const parts: string[] = []
  parts.push(offer.kind === 'non_drug_promotion' ? 'Non-drug promotion' : 'Customer discount')
  parts.push(offer.discount_bp > 0 ? `${(offer.discount_bp / 100).toFixed(2).replace(/\.00$/, '')}% off eligible lines` : `₹${(offer.flat_per_unit_paise / 100).toFixed(2)} off per sale unit`)
  if (offer.max_discount_paise) parts.push(`capped at ₹${(offer.max_discount_paise / 100).toFixed(2)} per line`)
  if (offer.customer_id) parts.push('specific customer')
  if (offer.customer_type) parts.push(`customer type ${offer.customer_type}`)
  if (offer.customer_category) parts.push(`customer category “${offer.customer_category}”`)
  if (offer.product_id) parts.push('specific product')
  if (offer.product_category) parts.push(`product category “${offer.product_category}”`)
  if (offer.unit_code) parts.push(`sale unit ${offer.unit_code}`)
  if (offer.min_qty_units > 0) parts.push(`min ${offer.min_qty_units} sale unit${offer.min_qty_units === 1 ? '' : 's'}`)
  parts.push(offer.stackable ? 'stackable' : 'exclusive')
  parts.push(`priority ${offer.priority}`)
  parts.push(`valid ${offer.valid_from} to ${offer.valid_to}`)
  return parts.join(' · ')
}

export function mapOfferView(row: DiscountOfferRow, bizDate: string): OfferView {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    kind: row.kind,
    description: row.description,
    state: offerState(row, bizDate),
    status: row.status,
    customerId: row.customer_id,
    customerType: row.customer_type,
    customerCategory: row.customer_category,
    productId: row.product_id,
    productCategory: row.product_category,
    unitCode: row.unit_code,
    minQtyUnits: Number(row.min_qty_units),
    discountBp: Number(row.discount_bp),
    flatPerUnitPaise: Number(row.flat_per_unit_paise),
    maxDiscountPaise: row.max_discount_paise === null ? null : Number(row.max_discount_paise),
    priority: Number(row.priority),
    stackable: row.stackable === 1,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    why: describeOffer(row),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// ───────────────────────────── Input validation ─────────────────────────────

const isoDate = z.string().trim().refine((v) => isIsoDate(v), 'Must be a real ISO date (YYYY-MM-DD)')

export const offerCreateSchema = z.object({
  code: z.string().trim().min(2).max(40),
  name: z.string().trim().min(1).max(120),
  kind: z.enum(OFFER_KINDS),
  description: z.string().trim().max(500).optional().nullable(),
  customerId: z.string().trim().min(1).optional().nullable(),
  customerType: z.enum(['individual', 'business']).optional().nullable(),
  customerCategory: z.string().trim().max(60).optional().nullable(),
  productId: z.string().trim().min(1).optional().nullable(),
  productCategory: z.string().trim().max(80).optional().nullable(),
  unitCode: z.string().trim().min(1).max(40).optional().nullable(),
  minQtyUnits: z.number().int().min(0).max(100000).optional(),
  discountBp: z.number().int().min(0).max(10000).optional(),
  flatPerUnitPaise: z.number().int().min(0).max(100_000_000).optional(),
  maxDiscountPaise: z.number().int().positive().max(1_000_000_000).optional().nullable(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  stackable: z.boolean().optional(),
  validFrom: isoDate,
  validTo: isoDate,
})

export const offerUpdateSchema = offerCreateSchema.partial().omit({ kind: true })

export type OfferCreateInput = z.infer<typeof offerCreateSchema>
export type OfferUpdateInput = z.infer<typeof offerUpdateSchema>

interface NormalizedOffer {
  code: string
  name: string
  kind: OfferKind
  description: string | null
  customerId: string | null
  customerType: 'individual' | 'business' | null
  customerCategory: string | null
  productId: string | null
  productCategory: string | null
  unitCode: string | null
  minQtyUnits: number
  discountBp: number
  flatPerUnitPaise: number
  maxDiscountPaise: number | null
  priority: number
  stackable: number
  validFrom: string
  validTo: string
}

function nonDrugRule(db: Db, storeId: string, productId: string, bizDate: string): { ok: boolean; schedule: string | null; reason: string } {
  const rule = getRuleForDate(db, storeId, productId, bizDate)
  if (!rule) return { ok: false, schedule: null, reason: 'No effective classification rule' }
  if (rule.schedule === 'x' || rule.schedule === 'ndps') return { ok: false, schedule: rule.schedule, reason: `Schedule ${rule.schedule.toUpperCase()} is blocked` }
  if (rule.schedule === 'unverified' || !rule.classification_verified) return { ok: false, schedule: rule.schedule, reason: 'Classification is unverified' }
  const nonDrug = rule.schedule === 'otc' && rule.prescription_required !== 1
  return { ok: nonDrug, schedule: rule.schedule, reason: nonDrug ? '' : 'Requires a prescription (not a non-drug product)' }
}

function normalizeOfferInput(
  db: Db,
  storeId: string,
  bizDate: string,
  input: OfferCreateInput,
  existing?: DiscountOfferRow,
): NormalizedOffer {
  const kind = input.kind ?? existing?.kind
  if (!kind) throw badRequest('VALIDATION_ERROR', 'kind is required')
  const code = (input.code ?? existing?.code ?? '').trim().toUpperCase()
  if (code.length < 2 || !/^[A-Z0-9][A-Z0-9._-]{1,39}$/.test(code)) {
    throw badRequest('VALIDATION_ERROR', 'Offer code must be 2–40 uppercase letters, digits, dot, dash or underscore (e.g. SENIOR10)')
  }
  const name = (input.name ?? existing?.name ?? '').trim()
  if (!name) throw badRequest('VALIDATION_ERROR', 'Offer name is required')
  const validFrom = input.validFrom ?? existing?.valid_from ?? ''
  const validTo = input.validTo ?? existing?.valid_to ?? ''
  if (!isIsoDate(validFrom) || !isIsoDate(validTo)) throw badRequest('VALIDATION_ERROR', 'validFrom/validTo must be real ISO dates (YYYY-MM-DD)')
  if (validTo < validFrom) throw badRequest('OFFER_INVALID_RANGE', 'validTo must be on or after validFrom', { validFrom, validTo })

  const customerId = input.customerId === undefined ? (existing?.customer_id ?? null) : input.customerId || null
  const customerType = input.customerType === undefined ? (existing?.customer_type ?? null) : input.customerType || null
  // Same normalizer/validation as the customer profile (trim + lowercase + allowed characters),
  // so an offer's customer category and customers.customer_category always compare consistently.
  const customerCategory = input.customerCategory === undefined ? (existing?.customer_category ?? null) : normalizeCustomerCategory(input.customerCategory)
  let customerRow: CustomerRow | null = null
  if (customerId) {
    try {
      customerRow = getCustomerRow(db, storeId, customerId)
    } catch {
      throw notFound('Customer')
    }
    if (customerType && customerRow.customer_type !== customerType) {
      throw badRequest('OFFER_CUSTOMER_SELECTOR_CONFLICT', 'customerType does not match the selected customer', { customerId, customerType, actualType: customerRow.customer_type })
    }
    if (customerCategory && (customerRow.customer_category ?? '') !== customerCategory) {
      throw badRequest('OFFER_CUSTOMER_SELECTOR_CONFLICT', 'customerCategory does not match the selected customer', { customerId, customerCategory, actualCategory: customerRow.customer_category ?? null })
    }
  }

  const productId = input.productId === undefined ? (existing?.product_id ?? null) : input.productId || null
  const productCategory = input.productCategory === undefined ? (existing?.product_category ?? null) : (input.productCategory ?? '').trim() || null
  const unitCode = input.unitCode === undefined ? (existing?.unit_code ?? null) : input.unitCode || null
  if (productId) {
    let product
    try {
      product = getProduct(db, storeId, productId)
    } catch {
      throw notFound('Product')
    }
    if (product.status !== 'active') throw conflict('PRODUCT_ARCHIVED', `"${product.name}" is archived and cannot be targeted by an offer`, { productId })
    if (unitCode) {
      const unit = getProductUnit(db, productId, unitCode)
      if (!unit.can_sell) throw conflict('UNIT_NOT_SELLABLE', `Unit "${unitCode}" cannot be sold for "${product.name}"`, { productId, unitCode })
    }
    if (kind === 'non_drug_promotion') {
      const nd = nonDrugRule(db, storeId, productId, bizDate)
      if (!nd.ok) throw conflict('OFFER_PRODUCT_NOT_NON_DRUG', `A non-drug promotion cannot target "${product.name}": ${nd.reason}`, { productId, schedule: nd.schedule, reason: nd.reason })
    } else {
      const rule = getRuleForDate(db, storeId, productId, bizDate)
      if (!rule || rule.schedule === 'x' || rule.schedule === 'ndps' || rule.schedule === 'unverified' || !rule.classification_verified) {
        throw conflict('OFFER_PRODUCT_BLOCKED', `"${product.name}" cannot be targeted by a discount (blocked or unverified classification)`, { productId })
      }
    }
  }

  const discountBp = input.discountBp === undefined ? Number(existing?.discount_bp ?? 0) : input.discountBp
  const flatPerUnitPaise = input.flatPerUnitPaise === undefined ? Number(existing?.flat_per_unit_paise ?? 0) : input.flatPerUnitPaise
  if (!Number.isInteger(discountBp) || discountBp < 0 || discountBp > 10000) throw badRequest('INVALID_OFFER', 'discountBp must be an integer between 0 and 10000 (0–100%)')
  if (!Number.isInteger(flatPerUnitPaise) || flatPerUnitPaise < 0) throw badRequest('INVALID_OFFER', 'flatPerUnitPaise must be a non-negative integer paise amount')
  if ((discountBp > 0) === (flatPerUnitPaise > 0)) throw badRequest('INVALID_OFFER', 'Select exactly one of percent discount (discountBp) or flat per-unit discount (flatPerUnitPaise)')
  const maxDiscountPaise = input.maxDiscountPaise === undefined ? (existing?.max_discount_paise ?? null) : input.maxDiscountPaise ?? null
  const minQtyUnits = input.minQtyUnits === undefined ? Number(existing?.min_qty_units ?? 0) : input.minQtyUnits
  if (!Number.isInteger(minQtyUnits) || minQtyUnits < 0) throw badRequest('INVALID_OFFER', 'minQtyUnits must be a non-negative whole number')
  const priority = input.priority === undefined ? Number(existing?.priority ?? 0) : input.priority
  if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) throw badRequest('INVALID_OFFER', 'priority must be an integer between -1000 and 1000 (higher wins)')
  const stackable = input.stackable === undefined ? (existing ? existing.stackable === 1 : true) : input.stackable
  const description = input.description === undefined ? (existing?.description ?? null) : (input.description ?? '').trim() || null

  // Keep the offer's kind and its product validity consistent on updates.
  if (existing && kind === 'non_drug_promotion' && productId && !input.productId && existing.product_id) {
    const nd = nonDrugRule(db, storeId, productId, bizDate)
    if (!nd.ok) throw conflict('OFFER_PRODUCT_NOT_NON_DRUG', `A non-drug promotion cannot target this product: ${nd.reason}`, { productId })
  }
  return {
    code,
    name,
    kind: kind as OfferKind,
    description,
    customerId,
    customerType,
    customerCategory,
    productId,
    productCategory,
    unitCode,
    minQtyUnits,
    discountBp,
    flatPerUnitPaise,
    maxDiscountPaise,
    priority,
    stackable: stackable ? 1 : 0,
    validFrom,
    validTo,
  }
}

// ───────────────────────────────── CRUD ────────────────────────────────────

function getOfferRow(db: Db, storeId: string, offerId: string): DiscountOfferRow {
  const row = db.prepare('SELECT * FROM discount_offers WHERE id = ? AND store_id = ?').get(offerId, storeId) as DiscountOfferRow | undefined
  if (!row) throw notFound('Offer')
  return row
}

export interface OfferFilters {
  status?: string
  kind?: string
  q?: string
  limit?: number
  offset?: number
}

export function listOffers(ctx: ServiceContext, filters: OfferFilters = {}): { items: OfferView[]; total: number; limit: number; offset: number; businessDate: string } {
  assertPermission(ctx, 'catalog.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bizDate = businessDate(ctx)
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    if (!(OFFER_STATUSES as readonly string[]).includes(filters.status)) throw badRequest('VALIDATION_ERROR', 'status must be active or archived')
    where.push('status = ?')
    params.push(filters.status)
  }
  if (filters.kind) {
    if (!(OFFER_KINDS as readonly string[]).includes(filters.kind)) throw badRequest('VALIDATION_ERROR', 'kind must be customer_discount or non_drug_promotion')
    where.push('kind = ?')
    params.push(filters.kind)
  }
  if (filters.q && filters.q.trim()) {
    const like = `%${filters.q.trim().replace(/[\\%_]/g, '\\$&')}%`
    where.push("(code LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')")
    params.push(like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM discount_offers WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const { limit, offset } = pagination({ limit: filters.limit, offset: filters.offset })
  const rows = db
    .prepare(`SELECT * FROM discount_offers WHERE ${whereSql} ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, priority DESC, code ASC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as DiscountOfferRow[]
  return { items: rows.map((r) => mapOfferView(r, bizDate)), total, limit, offset, businessDate: bizDate }
}

export function getOffer(ctx: ServiceContext, offerId: string): OfferView {
  assertPermission(ctx, 'catalog.read')
  return mapOfferView(getOfferRow(ctx.db, ctx.actor.storeId, offerId), businessDate(ctx))
}

export function createOffer(ctx: ServiceContext, input: OfferCreateInput): OfferView {
  assertPermission(ctx, 'offer.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const nowStr = now.toISOString()
    const norm = normalizeOfferInput(db, storeId, bizDate, input)
    const duplicate = db.prepare('SELECT id FROM discount_offers WHERE store_id = ? AND code = ?').get(storeId, norm.code)
    if (duplicate) throw conflict('OFFER_CODE_EXISTS', `An offer with code ${norm.code} already exists`, { code: norm.code })
    const id = newId()
    db.prepare(
      `INSERT INTO discount_offers(id, store_id, code, name, kind, description, customer_id, customer_type, customer_category, product_id, product_category, unit_code,
         min_qty_units, discount_bp, flat_per_unit_paise, max_discount_paise, priority, stackable, valid_from, valid_to, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    ).run(
      id, storeId, norm.code, norm.name, norm.kind, norm.description, norm.customerId, norm.customerType, norm.customerCategory,
      norm.productId, norm.productCategory, norm.unitCode, norm.minQtyUnits, norm.discountBp, norm.flatPerUnitPaise, norm.maxDiscountPaise,
      norm.priority, norm.stackable, norm.validFrom, norm.validTo, ctx.actor.userId, nowStr, nowStr,
    )
    const row = getOfferRow(db, storeId, id)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'offer.created',
      entityType: 'discount_offer',
      entityId: id,
      after: offerAuditSnapshot(row),
      now,
    })
    return mapOfferView(row, bizDate)
  })
}

function offerAuditSnapshot(row: DiscountOfferRow): Record<string, unknown> {
  return {
    code: row.code,
    name: row.name,
    kind: row.kind,
    status: row.status,
    customerId: row.customer_id,
    customerType: row.customer_type,
    customerCategory: row.customer_category,
    productId: row.product_id,
    productCategory: row.product_category,
    unitCode: row.unit_code,
    minQtyUnits: Number(row.min_qty_units),
    discountBp: Number(row.discount_bp),
    flatPerUnitPaise: Number(row.flat_per_unit_paise),
    maxDiscountPaise: row.max_discount_paise === null ? null : Number(row.max_discount_paise),
    priority: Number(row.priority),
    stackable: row.stackable === 1,
    validFrom: row.valid_from,
    validTo: row.valid_to,
  }
}

export function updateOffer(ctx: ServiceContext, offerId: string, input: OfferUpdateInput): OfferView {
  assertPermission(ctx, 'offer.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const before = getOfferRow(db, storeId, offerId)
    if (before.status === 'archived') throw conflict('OFFER_ARCHIVED', 'Archived offers cannot be edited; create a new offer instead', { offerId })
    const merged: OfferCreateInput = {
      ...input,
      kind: before.kind,
      code: input.code ?? before.code,
      name: input.name ?? before.name,
      validFrom: input.validFrom ?? before.valid_from,
      validTo: input.validTo ?? before.valid_to,
    }
    const norm = normalizeOfferInput(db, storeId, bizDate, merged, before)
    if (norm.code !== before.code) {
      const duplicate = db.prepare('SELECT id FROM discount_offers WHERE store_id = ? AND code = ? AND id <> ?').get(storeId, norm.code, offerId)
      if (duplicate) throw conflict('OFFER_CODE_EXISTS', `An offer with code ${norm.code} already exists`, { code: norm.code })
    }
    db.prepare(
      `UPDATE discount_offers SET code = ?, name = ?, description = ?, customer_id = ?, customer_type = ?, customer_category = ?, product_id = ?, product_category = ?, unit_code = ?,
         min_qty_units = ?, discount_bp = ?, flat_per_unit_paise = ?, max_discount_paise = ?, priority = ?, stackable = ?, valid_from = ?, valid_to = ?, updated_at = ?
       WHERE id = ? AND store_id = ?`,
    ).run(
      norm.code, norm.name, norm.description, norm.customerId, norm.customerType, norm.customerCategory, norm.productId, norm.productCategory,
      norm.unitCode, norm.minQtyUnits, norm.discountBp, norm.flatPerUnitPaise, norm.maxDiscountPaise, norm.priority, norm.stackable, norm.validFrom,
      norm.validTo, now.toISOString(), offerId, storeId,
    )
    const after = getOfferRow(db, storeId, offerId)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'offer.updated',
      entityType: 'discount_offer',
      entityId: offerId,
      before: offerAuditSnapshot(before),
      after: offerAuditSnapshot(after),
      now,
    })
    return mapOfferView(after, bizDate)
  })
}

export function archiveOffer(ctx: ServiceContext, offerId: string): OfferView {
  assertPermission(ctx, 'offer.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const before = getOfferRow(db, storeId, offerId)
    if (before.status === 'archived') return mapOfferView(before, bizDate)
    db.prepare("UPDATE discount_offers SET status = 'archived', updated_at = ? WHERE id = ? AND store_id = ?").run(now.toISOString(), offerId, storeId)
    const after = getOfferRow(db, storeId, offerId)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'offer.archived',
      entityType: 'discount_offer',
      entityId: offerId,
      before: { code: before.code, status: before.status },
      after: { code: after.code, status: after.status },
      now,
    })
    return mapOfferView(after, bizDate)
  })
}

// ──────────────────────── Evaluation (pure, deterministic) ──────────────────

export interface OfferLineInput {
  index: number
  productId: string
  productName: string
  category: string | null
  schedule: string
  requiresPrescription: boolean
  unitCode: string
  qtyUnits: number
  qtyBase: number
  grossPaise: number
  manualDiscountPaise: number
}

export interface OfferCustomerInput {
  id: string | null
  type: string | null
  category: string | null
}

export interface OfferApplicationLine {
  lineIndex: number
  productId: string
  productName: string
  discountPaise: number
  reason: string
}

export interface AppliedOfferView {
  offerId: string
  code: string
  name: string
  kind: OfferKind
  priority: number
  exclusive: boolean
  discountPaise: number
  why: string
  lines: OfferApplicationLine[]
}

export interface AvailableOfferView {
  offerId: string
  code: string
  name: string
  kind: OfferKind
  priority: number
  stackable: boolean
  validFrom: string
  validTo: string
  /** Discount this offer would give on its own for the current cart (informational). */
  potentialDiscountPaise: number
  eligibleLineIndexes: number[]
  applied: boolean
  why: string
}

export interface RejectedOfferView {
  offerId: string
  code: string | null
  name: string | null
  reasons: string[]
  message: string
}

export interface OfferEvaluation {
  mode: 'auto' | 'selected'
  offerIds: string[] | null
  applied: AppliedOfferView[]
  available: AvailableOfferView[]
  rejected: RejectedOfferView[]
  lineDiscounts: number[]
  totalOfferDiscountPaise: number
  businessDate: string
  /** True when an explicit selection contained at least one ineligible offer. */
  hasIneligibleSelection: boolean
}

const INELIGIBLE_LABELS: Record<string, string> = {
  offer_archived: 'offer is archived',
  offer_not_yet_valid: 'offer is not yet valid',
  offer_expired: 'offer has expired',
  customer_required: 'offer needs a saved customer profile',
  customer_mismatch: 'offer is for a different customer',
  customer_type_mismatch: 'customer type does not match',
  customer_category_mismatch: 'customer category does not match',
  product_mismatch: 'offer is for a different product',
  product_category_mismatch: 'product category does not match',
  unit_mismatch: 'sale unit does not match',
  min_qty_not_met: 'minimum quantity not met',
  not_non_drug: 'non-drug promotion cannot apply to a prescription-only/scheduled medicine',
  product_blocked: 'product classification is blocked or unverified',
  offer_not_found: 'offer was not found',
  discount_amount_zero: 'discount amount is zero for these lines',
  no_applicable_lines: 'no eligible order lines for this offer',
}

function lineReasons(offer: DiscountOfferRow, line: OfferLineInput, customer: OfferCustomerInput, bizDate: string): string[] {
  const reasons: string[] = []
  if (offer.status === 'archived') reasons.push('offer_archived')
  if (bizDate < offer.valid_from) reasons.push('offer_not_yet_valid')
  if (bizDate > offer.valid_to) reasons.push('offer_expired')
  const hasCustomerSelector = Boolean(offer.customer_id || offer.customer_type || offer.customer_category)
  if (hasCustomerSelector && !customer.id) {
    // Any customer selector (specific customer, type or category) needs a saved customer profile;
    // walk-in callers only ever receive generic offers.
    reasons.push('customer_required')
  } else {
    if (offer.customer_id && customer.id !== offer.customer_id) reasons.push('customer_mismatch')
    if (offer.customer_type && customer.type !== offer.customer_type) reasons.push('customer_type_mismatch')
    if (offer.customer_category && (customer.category ?? '') !== offer.customer_category) reasons.push('customer_category_mismatch')
  }
  if (offer.product_id && line.productId !== offer.product_id) reasons.push('product_mismatch')
  if (offer.product_category && (line.category ?? '') !== offer.product_category) reasons.push('product_category_mismatch')
  if (offer.unit_code && line.unitCode !== offer.unit_code) reasons.push('unit_mismatch')
  if (Number(offer.min_qty_units) > 0 && line.qtyUnits < Number(offer.min_qty_units)) reasons.push('min_qty_not_met')
  if (offer.kind === 'non_drug_promotion' && !(line.schedule === 'otc' && !line.requiresPrescription)) reasons.push('not_non_drug')
  if (offer.kind === 'customer_discount' && (line.schedule === 'x' || line.schedule === 'ndps' || line.schedule === 'unverified')) reasons.push('product_blocked')
  return reasons
}

function rawOfferDiscount(offer: DiscountOfferRow, line: OfferLineInput): number {
  let disc = Number(offer.discount_bp) > 0 ? Math.round((line.grossPaise * Number(offer.discount_bp)) / 10000) : Number(offer.flat_per_unit_paise) * line.qtyUnits
  if (offer.max_discount_paise !== null && offer.max_discount_paise !== undefined) disc = Math.min(disc, Number(offer.max_discount_paise))
  disc = Math.max(0, Math.min(disc, line.grossPaise - line.manualDiscountPaise))
  return disc
}

function byPriorityThenAmountThenCode(a: { offer: DiscountOfferRow; lineDiscount: number }, b: { offer: DiscountOfferRow; lineDiscount: number }): number {
  if (b.offer.priority !== a.offer.priority) return Number(b.offer.priority) - Number(a.offer.priority)
  if (b.lineDiscount !== a.lineDiscount) return b.lineDiscount - a.lineDiscount
  if (a.offer.code !== b.offer.code) return a.offer.code < b.offer.code ? -1 : 1
  return a.offer.id < b.offer.id ? -1 : a.offer.id > b.offer.id ? 1 : 0
}

/**
 * Pure evaluation. `offers` should contain the store's offers (all statuses are
 * inspected; archived ones are ineligible). Throws nothing for ineligible
 * explicit selections — returns them in `rejected` and sets `hasIneligibleSelection`.
 */
export function evaluateOffers(params: {
  businessDate: string
  customer: OfferCustomerInput
  lines: OfferLineInput[]
  offers: DiscountOfferRow[]
  offerIds?: string[] | null
}): OfferEvaluation {
  const { businessDate: bizDate, customer, lines, offers } = params
  const selected = params.offerIds === undefined || params.offerIds === null ? null : Array.from(new Set(params.offerIds))
  const mode: 'auto' | 'selected' = selected ? 'selected' : 'auto'
  const candidates = mode === 'auto' ? offers : offers.filter((o) => selected!.includes(o.id))
  const appliedMap = new Map<string, AppliedOfferView>()
  const lineDiscounts = lines.map(() => 0)

  const addApplication = (offer: DiscountOfferRow, line: OfferLineInput, discountPaise: number) => {
    if (discountPaise <= 0) return
    lineDiscounts[line.index] += discountPaise
    let entry = appliedMap.get(offer.id)
    if (!entry) {
      entry = {
        offerId: offer.id,
        code: offer.code,
        name: offer.name,
        kind: offer.kind,
        priority: Number(offer.priority),
        exclusive: offer.stackable !== 1,
        discountPaise: 0,
        why: describeOffer(offer),
        lines: [],
      }
      appliedMap.set(offer.id, entry)
    }
    entry.discountPaise += discountPaise
    entry.lines.push({
      lineIndex: line.index,
      productId: line.productId,
      productName: line.productName,
      discountPaise,
      reason: `${offer.name} (${offer.code}) — ${describeOffer(offer)}`,
    })
  }

  for (const line of lines) {
    let remaining = line.grossPaise - line.manualDiscountPaise
    if (remaining <= 0) continue
    // eligible offers for this line, best-first by the deterministic order
    const eligible = candidates
      .filter((offer) => lineReasons(offer, line, customer, bizDate).length === 0)
      .map((offer) => ({ offer, lineDiscount: rawOfferDiscount(offer, line) }))
      .filter((c) => c.lineDiscount > 0)
      .sort(byPriorityThenAmountThenCode)
    if (eligible.length === 0) continue
    const exclusive = eligible.filter((c) => c.offer.stackable !== 1).sort(byPriorityThenAmountThenCode)
    if (exclusive.length > 0) {
      // Exclusive offer wins over every stackable candidate; highest priority exclusive first.
      const winner = exclusive[0]
      const disc = Math.max(0, Math.min(winner.lineDiscount, remaining))
      addApplication(winner.offer, line, disc)
      continue
    }
    for (const cand of eligible) {
      if (remaining <= 0) break
      const disc = Math.max(0, Math.min(cand.lineDiscount, remaining))
      if (disc <= 0) continue
      addApplication(cand.offer, line, disc)
      remaining -= disc
    }
  }

  const applied = Array.from(appliedMap.values()).sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0
  })

  // Available = ALL offers that are eligible for at least one line for this customer/cart
  // (before exclusivity resolution), regardless of explicit selection — the UI shows every
  // eligible offer as a tick-box and marks the applied ones. In auto mode this is the same
  // set the deterministic selection considered.
  const available: AvailableOfferView[] = []
  for (const offer of offers) {
    const eligibleLineIndexes: number[] = []
    let potential = 0
    for (const line of lines) {
      if (lineReasons(offer, line, customer, bizDate).length > 0) continue
      const d = rawOfferDiscount(offer, line)
      if (d > 0) {
        eligibleLineIndexes.push(line.index)
        potential += d
      }
    }
    if (eligibleLineIndexes.length > 0) {
      available.push({
        offerId: offer.id,
        code: offer.code,
        name: offer.name,
        kind: offer.kind,
        priority: Number(offer.priority),
        stackable: offer.stackable === 1,
        validFrom: offer.valid_from,
        validTo: offer.valid_to,
        potentialDiscountPaise: potential,
        eligibleLineIndexes,
        applied: applied.some((a) => a.offerId === offer.id),
        why: describeOffer(offer),
      })
    }
  }
  available.sort((a, b) => b.priority - a.priority || a.code.localeCompare(b.code))

  // Rejected explicit selections: ONLY unknown offers, offers ineligible for every line, or
  // offers with zero effective discount on every line. An eligible offer that is merely
  // SUPPRESSED by overlap resolution is NOT rejected: if an exclusive winner (or a second
  // selected exclusive, or another stackable's cap) took the line, the overlap is resolved
  // deterministically by priority/exclusivity (the exclusive wins; two exclusives → higher
  // priority, then larger discount, then code). Selecting an exclusive together with a
  // stackable therefore applies just the exclusive, and selecting two exclusives applies
  // the winner — it must not 409. Eligible-but-unapplied offers remain visible in
  // `available` with applied:false so the UI can explain why they did not apply.
  const availableIds = new Set(available.map((a) => a.offerId))
  const rejected: RejectedOfferView[] = []
  if (selected) {
    for (const offerId of selected) {
      const offer = offers.find((o) => o.id === offerId)
      if (!offer) {
        rejected.push({ offerId, code: null, name: null, reasons: ['offer_not_found'], message: `${offerId}: offer was not found` })
        continue
      }
      if (availableIds.has(offer.id)) continue // eligible for >=1 line (applied or suppressed by overlap/cap)
      const reasonSet = new Set<string>()
      for (const line of lines) for (const r of lineReasons(offer, line, customer, bizDate)) reasonSet.add(r)
      // Eligible for some line(s) but the computed discount is zero everywhere it could apply.
      if (reasonSet.size === 0) reasonSet.add('discount_amount_zero')
      const reasons = Array.from(reasonSet)
      rejected.push({
        offerId: offer.id,
        code: offer.code,
        name: offer.name,
        reasons,
        message: `${offer.code} (${offer.name}): ${reasons.map((r) => INELIGIBLE_LABELS[r] ?? r).join('; ')}`,
      })
    }
  }

  return {
    mode,
    offerIds: selected,
    applied,
    available,
    rejected,
    lineDiscounts,
    totalOfferDiscountPaise: lineDiscounts.reduce((sum, d) => sum + d, 0),
    businessDate: bizDate,
    hasIneligibleSelection: rejected.length > 0,
  }
}

/**
 * Load offers and evaluate for a sale/quote. On an explicit selection that has
 * any ineligible/unknown offer (or no line it can discount), throws
 * `409 OFFER_NOT_ELIGIBLE` with the reasons — no price is altered.
 */
export function evaluateOffersForSale(
  ctx: Pick<ServiceContext, 'db' | 'actor'>,
  params: {
    bizDate: string
    customerRow: (Pick<CustomerRow, 'id' | 'customer_type'> & { customer_category?: string | null }) | null
    customerId: string | null
    lines: OfferLineInput[]
    offerIds?: string[] | null
  },
): OfferEvaluation {
  const db = ctx.db as Db
  const storeId = ctx.actor.storeId
  const offers = db.prepare('SELECT * FROM discount_offers WHERE store_id = ? ORDER BY priority DESC, code ASC').all(storeId) as unknown as DiscountOfferRow[]
  const customer: OfferCustomerInput = {
    id: params.customerRow?.id ?? params.customerId ?? null,
    type: params.customerRow?.customer_type ?? null,
    category: params.customerRow?.customer_category ?? null,
  }
  const evaluation = evaluateOffers({ businessDate: params.bizDate, customer, lines: params.lines, offers, offerIds: params.offerIds })
  if (evaluation.mode === 'selected' && evaluation.hasIneligibleSelection) {
    throw conflict('OFFER_NOT_ELIGIBLE', 'The selected offer cannot be applied to this customer/cart (expired, ineligible or not applicable); the price is unchanged', {
      selections: evaluation.rejected,
      rejectedOfferIds: evaluation.rejected.map((r) => r.offerId),
    })
  }
  return evaluation
}
