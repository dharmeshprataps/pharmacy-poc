/**
 * STK-01 — wholesale price-basis rules, paid/free trade schemes and the store
 * scheme-GST policy. Owner-managed (wholesale.rule.manage); all roles can read via
 * catalog.read. Sale pricing/posting calls `resolveWholesaleLinePricing`, which uses
 * the pure arithmetic in `wholesale-pricing.ts` and the shared POS-11 pricing engine.
 */
import { z } from 'zod'
import { newId, withImmediate, pagination, type Db } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { writeAudit } from '../audit'
import { AppError, badRequest, conflict, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { normalizeCustomerCategory } from './customers'
import {
  computeSchemeFreeUnits,
  convertRateToUnit,
  effectiveState,
  normalizeScopeText,
  resolveWholesaleRule,
  ruleDiscountPaise,
  schemeGstPolicyGate,
  sortEligibleSchemes,
  SUPPORTED_SCHEME_GST_POLICIES,
  SCHEME_GST_POLICY_LABEL,
  WHOLESALE_BASIS_LABELS,
  WHOLESALE_REASON_LABELS,
  wholesaleSchemeScopeMismatch,
  type SchemeGstPolicy,
  type WholesaleBasis,
  type WholesaleCustomerContext,
  type WholesaleIneligibleReason,
  type WholesaleProductContext,
  type WholesaleRuleLike,
  type WholesaleRuleState,
  type WholesaleSchemeLike,
} from './wholesale-pricing'

const BASIS = ['ptr', 'wholesale_rate', 'party_price'] as const
const CODE_RE = /^[A-Z0-9][A-Z0-9_.+-]{1,39}$/

function normalizeCode(value: string, what: string): string {
  const code = value.trim().toUpperCase()
  if (!CODE_RE.test(code)) throw badRequest('VALIDATION_ERROR', `${what} code must be 2–40 characters: letters, digits, dot, dash, plus or underscore`)
  return code
}

function optionalText(value: string | null | undefined): string | null {
  const v = (value ?? '').trim()
  return v ? v : null
}

function parseDate(value: string, field: string): string {
  if (!isIsoDate(value)) throw badRequest('VALIDATION_ERROR', `${field} must be a real ISO date (YYYY-MM-DD)`)
  return value
}

function validateWindow(from: string, to: string | null): void {
  if (to && to < from) throw conflict('WHOLESALE_INVALID_RANGE', 'Effective-to must be on or after effective-from', { effectiveFrom: from, effectiveTo: to })
}

// ─────────────────────────────── Zod schemas ─────────────────────────────────

export const wholesaleRuleCreateSchema = z.object({
  code: z.string().trim().min(2).max(40),
  name: z.string().trim().min(2).max(120),
  basis: z.enum(BASIS),
  customerId: z.string().trim().min(1).nullable().optional(),
  customerCategory: z.string().trim().max(60).nullable().optional(),
  productId: z.string().trim().min(1).nullable().optional(),
  productCategory: z.string().trim().max(80).nullable().optional(),
  company: z.string().trim().max(120).nullable().optional(),
  ratePaise: z.number().int().positive(),
  rateUnitCode: z.string().trim().min(1).max(40).default('pack'),
  discountBp: z.number().int().min(0).max(10000).default(0),
  priority: z.number().int().min(-1000).max(1000).default(100),
  effectiveFrom: z.string().trim().min(1),
  effectiveTo: z.string().trim().min(1).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
})
export type WholesaleRuleCreateInput = z.infer<typeof wholesaleRuleCreateSchema>
export const wholesaleRuleUpdateSchema = wholesaleRuleCreateSchema.partial()

export const wholesaleSchemeCreateSchema = z.object({
  code: z.string().trim().min(2).max(40),
  name: z.string().trim().min(2).max(120),
  customerId: z.string().trim().min(1).nullable().optional(),
  customerCategory: z.string().trim().max(60).nullable().optional(),
  productId: z.string().trim().min(1).nullable().optional(),
  productCategory: z.string().trim().max(80).nullable().optional(),
  company: z.string().trim().max(120).nullable().optional(),
  applyUnitCode: z.string().trim().min(1).max(40).default('pack'),
  paidQtyUnits: z.number().int().positive(),
  freeQtyUnits: z.number().int().positive(),
  priority: z.number().int().min(-1000).max(1000).default(100),
  effectiveFrom: z.string().trim().min(1),
  effectiveTo: z.string().trim().min(1).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
})
export type WholesaleSchemeCreateInput = z.infer<typeof wholesaleSchemeCreateSchema>
export const wholesaleSchemeUpdateSchema = wholesaleSchemeCreateSchema.partial()

export const wholesaleSettingsPutSchema = z.object({
  schemeGstPolicy: z.string().trim().max(80).nullable(),
  policyReference: z.string().trim().max(200).nullable().optional(),
  attestation: z.boolean().optional(),
})
export type WholesaleSettingsPutInput = z.infer<typeof wholesaleSettingsPutSchema>

// ─────────────────────────────── Row shapes ─────────────────────────────────

interface RuleRow {
  id: string
  store_id: string
  code: string
  name: string
  basis: WholesaleBasis
  customer_id: string | null
  customer_category: string | null
  product_id: string | null
  product_category: string | null
  company: string | null
  rate_paise: number
  rate_unit_code: string
  discount_bp: number
  priority: number
  effective_from: string
  effective_to: string | null
  status: 'active' | 'archived'
  notes: string | null
  created_by: string
  created_at: string
  updated_by: string
  updated_at: string
  customer_name?: string | null
  product_name?: string | null
}

interface SchemeRow {
  id: string
  store_id: string
  code: string
  name: string
  customer_id: string | null
  customer_category: string | null
  product_id: string | null
  product_category: string | null
  company: string | null
  apply_unit_code: string
  paid_qty_units: number
  free_qty_units: number
  priority: number
  effective_from: string
  effective_to: string | null
  status: 'active' | 'archived'
  notes: string | null
  created_by: string
  created_at: string
  updated_by: string
  updated_at: string
  customer_name?: string | null
  product_name?: string | null
}

export interface WholesaleRuleView {
  id: string
  code: string
  name: string
  basis: WholesaleBasis
  basisLabel: string
  customerId: string | null
  customerName: string | null
  customerCategory: string | null
  productId: string | null
  productName: string | null
  productCategory: string | null
  company: string | null
  ratePaise: number
  rateUnitCode: string
  discountBp: number
  priority: number
  effectiveFrom: string
  effectiveTo: string | null
  state: WholesaleRuleState
  status: 'active' | 'archived'
  notes: string | null
  why: string
  createdAt: string
  updatedAt: string
}

export interface WholesaleSchemeView {
  id: string
  code: string
  name: string
  customerId: string | null
  customerName: string | null
  customerCategory: string | null
  productId: string | null
  productName: string | null
  productCategory: string | null
  company: string | null
  applyUnitCode: string
  paidQtyUnits: number
  freeQtyUnits: number
  priority: number
  effectiveFrom: string
  effectiveTo: string | null
  state: WholesaleRuleState
  status: 'active' | 'archived'
  notes: string | null
  why: string
  createdAt: string
  updatedAt: string
}

export interface WholesalePolicyView {
  configured: boolean
  schemeGstPolicy: SchemeGstPolicy | null
  policyLabel: string | null
  policyReference: string | null
  policyAttestedBy: string | null
  policyAttestedAt: string | null
  supportedPolicies: Array<{ value: SchemeGstPolicy; label: string }>
  updatedAt: string | null
  message: string
}

function scopeText(party: { customerId: string | null; customerCategory: string | null; customerName?: string | null }, prod: { productId: string | null; productCategory: string | null; company: string | null; productName?: string | null }): string {
  const partyLabel = party.customerId ? `customer “${party.customerName ?? party.customerId}”` : party.customerCategory ? `customer category “${party.customerCategory}”` : 'any customer'
  const productLabel = prod.productId ? `product “${prod.productName ?? prod.productId}”` : prod.productCategory ? `product category “${prod.productCategory}”` : prod.company ? `company “${prod.company}”` : 'any product'
  return `${partyLabel} × ${productLabel}`
}

function ruleWhy(row: RuleRow, bizDate: string): string {
  const state = effectiveState({ status: row.status, effectiveFrom: row.effective_from, effectiveTo: row.effective_to }, bizDate)
  const rate = `${WHOLESALE_BASIS_LABELS[row.basis]} ₹${(row.rate_paise / 100).toFixed(2)} per ${row.rate_unit_code}`
  const discount = row.discount_bp > 0 ? ` · ${row.discount_bp / 100}% trade discount` : ' · no trade discount'
  const validity = row.effective_to ? `${row.effective_from} → ${row.effective_to}` : `${row.effective_from} → open-ended`
  return `${scopeText({ customerId: row.customer_id, customerCategory: row.customer_category, customerName: row.customer_name }, { productId: row.product_id, productCategory: row.product_category, company: row.company, productName: row.product_name })} · ${rate}${discount} · priority ${row.priority} · valid ${validity} · ${state}`
}

function schemeWhy(row: SchemeRow, bizDate: string): string {
  const state = effectiveState({ status: row.status, effectiveFrom: row.effective_from, effectiveTo: row.effective_to }, bizDate)
  const validity = row.effective_to ? `${row.effective_from} → ${row.effective_to}` : `${row.effective_from} → open-ended`
  return `${scopeText({ customerId: row.customer_id, customerCategory: row.customer_category, customerName: row.customer_name }, { productId: row.product_id, productCategory: row.product_category, company: row.company, productName: row.product_name })} · ${row.paid_qty_units} paid + ${row.free_qty_units} free in ${row.apply_unit_code} · priority ${row.priority} · valid ${validity} · ${state}`
}

function mapRuleView(row: RuleRow, bizDate: string): WholesaleRuleView {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    basis: row.basis,
    basisLabel: WHOLESALE_BASIS_LABELS[row.basis],
    customerId: row.customer_id,
    customerName: row.customer_name ?? null,
    customerCategory: row.customer_category,
    productId: row.product_id,
    productName: row.product_name ?? null,
    productCategory: row.product_category,
    company: row.company,
    ratePaise: Number(row.rate_paise),
    rateUnitCode: row.rate_unit_code,
    discountBp: Number(row.discount_bp),
    priority: Number(row.priority),
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    state: effectiveState({ status: row.status, effectiveFrom: row.effective_from, effectiveTo: row.effective_to }, bizDate),
    status: row.status,
    notes: row.notes,
    why: ruleWhy(row, bizDate),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapSchemeView(row: SchemeRow, bizDate: string): WholesaleSchemeView {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    customerId: row.customer_id,
    customerName: row.customer_name ?? null,
    customerCategory: row.customer_category,
    productId: row.product_id,
    productName: row.product_name ?? null,
    productCategory: row.product_category,
    company: row.company,
    applyUnitCode: row.apply_unit_code,
    paidQtyUnits: Number(row.paid_qty_units),
    freeQtyUnits: Number(row.free_qty_units),
    priority: Number(row.priority),
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    state: effectiveState({ status: row.status, effectiveFrom: row.effective_from, effectiveTo: row.effective_to }, bizDate),
    status: row.status,
    notes: row.notes,
    why: schemeWhy(row, bizDate),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const RULE_SELECT = `SELECT r.*, c.name AS customer_name, p.name AS product_name
  FROM wholesale_price_rules r
  LEFT JOIN customers c ON c.id = r.customer_id AND c.store_id = r.store_id
  LEFT JOIN products p ON p.id = r.product_id AND p.store_id = r.store_id`
const SCHEME_SELECT = `SELECT s.*, c.name AS customer_name, p.name AS product_name
  FROM wholesale_trade_schemes s
  LEFT JOIN customers c ON c.id = s.customer_id AND c.store_id = s.store_id
  LEFT JOIN products p ON p.id = s.product_id AND p.store_id = s.store_id`

function getRuleRow(db: Db, storeId: string, id: string): RuleRow {
  const row = db.prepare(`${RULE_SELECT} WHERE r.id = ? AND r.store_id = ?`).get(id, storeId) as RuleRow | undefined
  if (!row) throw notFound('Wholesale price rule')
  return row
}

function getSchemeRow(db: Db, storeId: string, id: string): SchemeRow {
  const row = db.prepare(`${SCHEME_SELECT} WHERE s.id = ? AND s.store_id = ?`).get(id, storeId) as SchemeRow | undefined
  if (!row) throw notFound('Wholesale trade scheme')
  return row
}

// ─────────────────────────────── Validation ─────────────────────────────────

interface NormalizedRule {
  code: string
  name: string
  basis: WholesaleBasis
  customerId: string | null
  customerCategory: string | null
  productId: string | null
  productCategory: string | null
  company: string | null
  ratePaise: number
  rateUnitCode: string
  discountBp: number
  priority: number
  effectiveFrom: string
  effectiveTo: string | null
  notes: string | null
}

function normalizeRuleInput(db: Db, storeId: string, input: WholesaleRuleCreateInput): NormalizedRule {
  const code = normalizeCode(input.code, 'Price rule')
  const name = input.name.trim()
  if (!name) throw badRequest('VALIDATION_ERROR', 'Rule name is required')
  if (!(BASIS as readonly string[]).includes(input.basis)) throw badRequest('VALIDATION_ERROR', 'basis must be ptr, wholesale_rate or party_price')
  const customerId = optionalText(input.customerId)
  const customerCategory = input.customerCategory === undefined ? null : normalizeCustomerCategory(input.customerCategory)
  if (customerId && customerCategory) throw conflict('WHOLESALE_SCOPE_CONFLICT', 'Use either a specific customer or a customer category on a rule, not both', { customerId, customerCategory })
  if (customerId) {
    const c = db.prepare('SELECT id FROM customers WHERE id = ? AND store_id = ?').get(customerId, storeId)
    if (!c) throw conflict('WHOLESALE_CUSTOMER_NOT_FOUND', 'The party (customer) for this rule does not exist in this store', { customerId })
  }
  const productId = optionalText(input.productId)
  const productCategory = optionalText(input.productCategory)
  const company = optionalText(input.company)
  if (productId && (productCategory || company)) throw conflict('WHOLESALE_SCOPE_CONFLICT', 'Use either a specific product, a product category or a company on a rule, not more than one', { productId, productCategory, company })
  if (productCategory && company) throw conflict('WHOLESALE_SCOPE_CONFLICT', 'Use either a product category or a company on a rule, not both', { productCategory, company })
  if (productId) {
    const p = db.prepare('SELECT id FROM products WHERE id = ? AND store_id = ?').get(productId, storeId)
    if (!p) throw conflict('WHOLESALE_PRODUCT_NOT_FOUND', 'The product for this rule does not exist in this store', { productId })
  }
  if (!Number.isInteger(input.ratePaise) || input.ratePaise <= 0) throw conflict('WHOLESALE_RATE_INVALID', 'Wholesale rate must be a positive integer number of paise (never zero, never MRP fallback)', { ratePaise: input.ratePaise })
  const rateUnitCode = input.rateUnitCode.trim().toLowerCase()
  if (!rateUnitCode) throw badRequest('VALIDATION_ERROR', 'Rate unit is required')
  if (productId) {
    const unit = db.prepare('SELECT can_sell FROM product_units WHERE product_id = ? AND code = ?').get(productId, rateUnitCode) as { can_sell: number } | undefined
    if (!unit || !unit.can_sell) throw conflict('WHOLESALE_RATE_UNIT_UNAVAILABLE', `Unit “${rateUnitCode}” is not a sellable pack/box/base unit of the selected product`, { productId, rateUnitCode })
  }
  const effectiveFrom = parseDate(input.effectiveFrom, 'effectiveFrom')
  const effectiveTo = input.effectiveTo ? parseDate(input.effectiveTo, 'effectiveTo') : null
  validateWindow(effectiveFrom, effectiveTo)
  return {
    code,
    name,
    basis: input.basis,
    customerId,
    customerCategory,
    productId,
    productCategory,
    company,
    ratePaise: input.ratePaise,
    rateUnitCode,
    discountBp: input.discountBp ?? 0,
    priority: input.priority ?? 100,
    effectiveFrom,
    effectiveTo,
    notes: optionalText(input.notes),
  }
}

interface NormalizedScheme {
  code: string
  name: string
  customerId: string | null
  customerCategory: string | null
  productId: string | null
  productCategory: string | null
  company: string | null
  applyUnitCode: string
  paidQtyUnits: number
  freeQtyUnits: number
  priority: number
  effectiveFrom: string
  effectiveTo: string | null
  notes: string | null
}

function normalizeSchemeInput(db: Db, storeId: string, input: WholesaleSchemeCreateInput): NormalizedScheme {
  const code = normalizeCode(input.code, 'Trade scheme')
  const name = input.name.trim()
  if (!name) throw badRequest('VALIDATION_ERROR', 'Scheme name is required')
  const customerId = optionalText(input.customerId)
  const customerCategory = input.customerCategory === undefined ? null : normalizeCustomerCategory(input.customerCategory)
  if (customerId && customerCategory) throw conflict('WHOLESALE_SCOPE_CONFLICT', 'Use either a specific customer or a customer category on a scheme, not both', { customerId, customerCategory })
  if (customerId) {
    const c = db.prepare('SELECT id FROM customers WHERE id = ? AND store_id = ?').get(customerId, storeId)
    if (!c) throw conflict('WHOLESALE_CUSTOMER_NOT_FOUND', 'The party (customer) for this scheme does not exist in this store', { customerId })
  }
  const productId = optionalText(input.productId)
  const productCategory = optionalText(input.productCategory)
  const company = optionalText(input.company)
  if (productId && (productCategory || company)) throw conflict('WHOLESALE_SCOPE_CONFLICT', 'Use either a specific product, a product category or a company on a scheme, not more than one', { productId, productCategory, company })
  if (productCategory && company) throw conflict('WHOLESALE_SCOPE_CONFLICT', 'Use either a product category or a company on a scheme, not both', { productCategory, company })
  if (productId) {
    const p = db.prepare('SELECT id FROM products WHERE id = ? AND store_id = ?').get(productId, storeId)
    if (!p) throw conflict('WHOLESALE_PRODUCT_NOT_FOUND', 'The product for this scheme does not exist in this store', { productId })
  }
  const applyUnitCode = input.applyUnitCode.trim().toLowerCase()
  if (!applyUnitCode) throw badRequest('VALIDATION_ERROR', 'Apply unit is required (e.g. pack or box)')
  if (productId) {
    const unit = db.prepare('SELECT can_sell FROM product_units WHERE product_id = ? AND code = ?').get(productId, applyUnitCode) as { can_sell: number } | undefined
    if (!unit || !unit.can_sell) throw conflict('WHOLESALE_SCHEME_UNIT_UNAVAILABLE', `Unit “${applyUnitCode}” is not a sellable unit of the selected product`, { productId, applyUnitCode })
  }
  if (!Number.isInteger(input.paidQtyUnits) || input.paidQtyUnits <= 0) throw conflict('WHOLESALE_SCHEME_INVALID_MULTIPLE', 'Paid quantity must be a positive whole number of apply units', { paidQtyUnits: input.paidQtyUnits })
  if (!Number.isInteger(input.freeQtyUnits) || input.freeQtyUnits <= 0) throw conflict('WHOLESALE_SCHEME_INVALID_MULTIPLE', 'Free quantity must be a positive whole number of apply units (free units are a trade scheme, never silent)', { freeQtyUnits: input.freeQtyUnits })
  if (input.freeQtyUnits > input.paidQtyUnits * 10) throw conflict('WHOLESALE_SCHEME_INVALID_MULTIPLE', 'Free quantity is unreasonably large relative to the paid quantity; review the scheme', { paidQtyUnits: input.paidQtyUnits, freeQtyUnits: input.freeQtyUnits })
  const effectiveFrom = parseDate(input.effectiveFrom, 'effectiveFrom')
  const effectiveTo = input.effectiveTo ? parseDate(input.effectiveTo, 'effectiveTo') : null
  validateWindow(effectiveFrom, effectiveTo)
  return {
    code,
    name,
    customerId,
    customerCategory,
    productId,
    productCategory,
    company,
    applyUnitCode,
    paidQtyUnits: input.paidQtyUnits,
    freeQtyUnits: input.freeQtyUnits,
    priority: input.priority ?? 100,
    effectiveFrom,
    effectiveTo,
    notes: optionalText(input.notes),
  }
}

// ─────────────────────────────── Price rules CRUD ────────────────────────────

export interface WholesaleListFilters {
  status?: string
  basis?: string
  q?: string
  limit?: number
  offset?: number
}
export interface WholesaleListResult<T> {
  items: T[]
  total: number
  limit: number
  offset: number
  businessDate: string
}

export function listWholesalePriceRules(ctx: ServiceContext, filters: WholesaleListFilters = {}): WholesaleListResult<WholesaleRuleView> {
  assertPermission(ctx, 'catalog.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bizDate = businessDate(ctx)
  const where: string[] = ['r.store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    if (filters.status !== 'active' && filters.status !== 'archived') throw badRequest('VALIDATION_ERROR', 'status must be active or archived')
    where.push('r.status = ?')
    params.push(filters.status)
  }
  if (filters.basis) {
    if (!(BASIS as readonly string[]).includes(filters.basis)) throw badRequest('VALIDATION_ERROR', 'basis must be ptr, wholesale_rate or party_price')
    where.push('r.basis = ?')
    params.push(filters.basis)
  }
  if (filters.q && filters.q.trim()) {
    const like = `%${filters.q.trim().replace(/[\\%_]/g, '\\$&')}%`
    where.push("(r.code LIKE ? ESCAPE '\\' OR r.name LIKE ? ESCAPE '\\' OR r.customer_category LIKE ? ESCAPE '\\' OR r.product_category LIKE ? ESCAPE '\\' OR r.company LIKE ? ESCAPE '\\')")
    params.push(like, like, like, like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM wholesale_price_rules r WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const { limit, offset } = pagination({ limit: filters.limit, offset: filters.offset })
  const rows = db.prepare(`${RULE_SELECT} WHERE ${whereSql} ORDER BY r.priority DESC, r.code ASC LIMIT ? OFFSET ?`).all(...(params as never[]), limit, offset) as unknown as RuleRow[]
  return { items: rows.map((r) => mapRuleView(r, bizDate)), total, limit, offset, businessDate: bizDate }
}

export function getWholesalePriceRule(ctx: ServiceContext, id: string): WholesaleRuleView {
  assertPermission(ctx, 'catalog.read')
  return mapRuleView(getRuleRow(ctx.db, ctx.actor.storeId, id), businessDate(ctx))
}

export function createWholesalePriceRule(ctx: ServiceContext, input: WholesaleRuleCreateInput): WholesaleRuleView {
  assertPermission(ctx, 'wholesale.rule.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const norm = normalizeRuleInput(db, storeId, input)
    if (db.prepare('SELECT id FROM wholesale_price_rules WHERE store_id = ? AND code = ?').get(storeId, norm.code)) {
      throw conflict('WHOLESALE_CODE_EXISTS', `A wholesale price rule with code ${norm.code} already exists`, { code: norm.code })
    }
    const id = newId()
    db.prepare(
      `INSERT INTO wholesale_price_rules(id, store_id, code, name, basis, customer_id, customer_category, product_id, product_category, company,
         rate_paise, rate_unit_code, discount_bp, priority, effective_from, effective_to, status, notes, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
    ).run(
      id, storeId, norm.code, norm.name, norm.basis, norm.customerId, norm.customerCategory, norm.productId, norm.productCategory, norm.company,
      norm.ratePaise, norm.rateUnitCode, norm.discountBp, norm.priority, norm.effectiveFrom, norm.effectiveTo, norm.notes, ctx.actor.userId, now.toISOString(), ctx.actor.userId, now.toISOString(),
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'wholesale.price_rule.created',
      entityType: 'wholesale_price_rule',
      entityId: id,
      metadata: { code: norm.code, name: norm.name, basis: norm.basis, ratePaise: norm.ratePaise, rateUnitCode: norm.rateUnitCode, discountBp: norm.discountBp, productId: norm.productId, productCategory: norm.productCategory, company: norm.company, customerId: norm.customerId, customerCategory: norm.customerCategory },
      now,
    })
    return mapRuleView(getRuleRow(db, storeId, id), bizDate)
  })
}

export function updateWholesalePriceRule(ctx: ServiceContext, id: string, input: Partial<WholesaleRuleCreateInput>): WholesaleRuleView {
  assertPermission(ctx, 'wholesale.rule.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const before = getRuleRow(db, storeId, id)
    if (before.status === 'archived') throw conflict('WHOLESALE_ARCHIVED', 'Archived wholesale price rules cannot be edited; create a new rule instead', { ruleId: id })
    const merged: WholesaleRuleCreateInput = {
      code: input.code ?? before.code,
      name: input.name ?? before.name,
      basis: input.basis ?? before.basis,
      customerId: input.customerId === undefined ? before.customer_id : input.customerId,
      customerCategory: input.customerCategory === undefined ? before.customer_category : input.customerCategory,
      productId: input.productId === undefined ? before.product_id : input.productId,
      productCategory: input.productCategory === undefined ? before.product_category : input.productCategory,
      company: input.company === undefined ? before.company : input.company,
      ratePaise: input.ratePaise ?? Number(before.rate_paise),
      rateUnitCode: input.rateUnitCode ?? before.rate_unit_code,
      discountBp: input.discountBp ?? Number(before.discount_bp),
      priority: input.priority ?? Number(before.priority),
      effectiveFrom: input.effectiveFrom ?? before.effective_from,
      effectiveTo: input.effectiveTo === undefined ? before.effective_to : input.effectiveTo,
      notes: input.notes === undefined ? before.notes : input.notes,
    }
    const norm = normalizeRuleInput(db, storeId, merged)
    if (norm.code !== before.code && db.prepare('SELECT id FROM wholesale_price_rules WHERE store_id = ? AND code = ? AND id != ?').get(storeId, norm.code, id)) {
      throw conflict('WHOLESALE_CODE_EXISTS', `A wholesale price rule with code ${norm.code} already exists`, { code: norm.code })
    }
    db.prepare(
      `UPDATE wholesale_price_rules SET code = ?, name = ?, basis = ?, customer_id = ?, customer_category = ?, product_id = ?, product_category = ?, company = ?,
         rate_paise = ?, rate_unit_code = ?, discount_bp = ?, priority = ?, effective_from = ?, effective_to = ?, notes = ?, updated_by = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND store_id = ?`,
    ).run(
      norm.code, norm.name, norm.basis, norm.customerId, norm.customerCategory, norm.productId, norm.productCategory, norm.company,
      norm.ratePaise, norm.rateUnitCode, norm.discountBp, norm.priority, norm.effectiveFrom, norm.effectiveTo, norm.notes, ctx.actor.userId, now.toISOString(), id, storeId,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'wholesale.price_rule.updated',
      entityType: 'wholesale_price_rule',
      entityId: id,
      metadata: { code: norm.code, before: { ratePaise: before.rate_paise, rateUnitCode: before.rate_unit_code, discountBp: before.discount_bp, priority: before.priority, effectiveFrom: before.effective_from, effectiveTo: before.effective_to, status: before.status }, after: { ratePaise: norm.ratePaise, rateUnitCode: norm.rateUnitCode, discountBp: norm.discountBp, priority: norm.priority, effectiveFrom: norm.effectiveFrom, effectiveTo: norm.effectiveTo } },
      now,
    })
    return mapRuleView(getRuleRow(db, storeId, id), bizDate)
  })
}

export function archiveWholesalePriceRule(ctx: ServiceContext, id: string): WholesaleRuleView {
  assertPermission(ctx, 'wholesale.rule.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const before = getRuleRow(db, storeId, id)
    if (before.status === 'archived') return mapRuleView(before, bizDate)
    db.prepare("UPDATE wholesale_price_rules SET status = 'archived', updated_by = ?, updated_at = ?, version = version + 1 WHERE id = ? AND store_id = ?").run(ctx.actor.userId, now.toISOString(), id, storeId)
    writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'wholesale.price_rule.archived', entityType: 'wholesale_price_rule', entityId: id, metadata: { code: before.code, name: before.name }, now })
    return mapRuleView(getRuleRow(db, storeId, id), bizDate)
  })
}

// ─────────────────────────────── Trade schemes CRUD ──────────────────────────

export function listWholesaleTradeSchemes(ctx: ServiceContext, filters: WholesaleListFilters = {}): WholesaleListResult<WholesaleSchemeView> {
  assertPermission(ctx, 'catalog.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bizDate = businessDate(ctx)
  const where: string[] = ['s.store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    if (filters.status !== 'active' && filters.status !== 'archived') throw badRequest('VALIDATION_ERROR', 'status must be active or archived')
    where.push('s.status = ?')
    params.push(filters.status)
  }
  if (filters.q && filters.q.trim()) {
    const like = `%${filters.q.trim().replace(/[\\%_]/g, '\\$&')}%`
    where.push("(s.code LIKE ? ESCAPE '\\' OR s.name LIKE ? ESCAPE '\\' OR s.product_category LIKE ? ESCAPE '\\' OR s.company LIKE ? ESCAPE '\\')")
    params.push(like, like, like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM wholesale_trade_schemes s WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const { limit, offset } = pagination({ limit: filters.limit, offset: filters.offset })
  const rows = db.prepare(`${SCHEME_SELECT} WHERE ${whereSql} ORDER BY s.priority DESC, s.code ASC LIMIT ? OFFSET ?`).all(...(params as never[]), limit, offset) as unknown as SchemeRow[]
  return { items: rows.map((r) => mapSchemeView(r, bizDate)), total, limit, offset, businessDate: bizDate }
}

export function getWholesaleTradeScheme(ctx: ServiceContext, id: string): WholesaleSchemeView {
  assertPermission(ctx, 'catalog.read')
  return mapSchemeView(getSchemeRow(ctx.db, ctx.actor.storeId, id), businessDate(ctx))
}

export function createWholesaleTradeScheme(ctx: ServiceContext, input: WholesaleSchemeCreateInput): WholesaleSchemeView {
  assertPermission(ctx, 'wholesale.rule.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const norm = normalizeSchemeInput(db, storeId, input)
    if (db.prepare('SELECT id FROM wholesale_trade_schemes WHERE store_id = ? AND code = ?').get(storeId, norm.code)) {
      throw conflict('WHOLESALE_CODE_EXISTS', `A trade scheme with code ${norm.code} already exists`, { code: norm.code })
    }
    const id = newId()
    db.prepare(
      `INSERT INTO wholesale_trade_schemes(id, store_id, code, name, customer_id, customer_category, product_id, product_category, company,
         apply_unit_code, paid_qty_units, free_qty_units, priority, effective_from, effective_to, status, notes, created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
    ).run(
      id, storeId, norm.code, norm.name, norm.customerId, norm.customerCategory, norm.productId, norm.productCategory, norm.company,
      norm.applyUnitCode, norm.paidQtyUnits, norm.freeQtyUnits, norm.priority, norm.effectiveFrom, norm.effectiveTo, norm.notes, ctx.actor.userId, now.toISOString(), ctx.actor.userId, now.toISOString(),
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'wholesale.trade_scheme.created',
      entityType: 'wholesale_trade_scheme',
      entityId: id,
      metadata: { code: norm.code, name: norm.name, paidQtyUnits: norm.paidQtyUnits, freeQtyUnits: norm.freeQtyUnits, applyUnitCode: norm.applyUnitCode, productId: norm.productId, productCategory: norm.productCategory, company: norm.company, customerId: norm.customerId, customerCategory: norm.customerCategory },
      now,
    })
    return mapSchemeView(getSchemeRow(db, storeId, id), bizDate)
  })
}

export function updateWholesaleTradeScheme(ctx: ServiceContext, id: string, input: Partial<WholesaleSchemeCreateInput>): WholesaleSchemeView {
  assertPermission(ctx, 'wholesale.rule.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const before = getSchemeRow(db, storeId, id)
    if (before.status === 'archived') throw conflict('WHOLESALE_ARCHIVED', 'Archived trade schemes cannot be edited; create a new scheme instead', { schemeId: id })
    const merged: WholesaleSchemeCreateInput = {
      code: input.code ?? before.code,
      name: input.name ?? before.name,
      customerId: input.customerId === undefined ? before.customer_id : input.customerId,
      customerCategory: input.customerCategory === undefined ? before.customer_category : input.customerCategory,
      productId: input.productId === undefined ? before.product_id : input.productId,
      productCategory: input.productCategory === undefined ? before.product_category : input.productCategory,
      company: input.company === undefined ? before.company : input.company,
      applyUnitCode: input.applyUnitCode ?? before.apply_unit_code,
      paidQtyUnits: input.paidQtyUnits ?? Number(before.paid_qty_units),
      freeQtyUnits: input.freeQtyUnits ?? Number(before.free_qty_units),
      priority: input.priority ?? Number(before.priority),
      effectiveFrom: input.effectiveFrom ?? before.effective_from,
      effectiveTo: input.effectiveTo === undefined ? before.effective_to : input.effectiveTo,
      notes: input.notes === undefined ? before.notes : input.notes,
    }
    const norm = normalizeSchemeInput(db, storeId, merged)
    if (norm.code !== before.code && db.prepare('SELECT id FROM wholesale_trade_schemes WHERE store_id = ? AND code = ? AND id != ?').get(storeId, norm.code, id)) {
      throw conflict('WHOLESALE_CODE_EXISTS', `A trade scheme with code ${norm.code} already exists`, { code: norm.code })
    }
    db.prepare(
      `UPDATE wholesale_trade_schemes SET code = ?, name = ?, customer_id = ?, customer_category = ?, product_id = ?, product_category = ?, company = ?,
         apply_unit_code = ?, paid_qty_units = ?, free_qty_units = ?, priority = ?, effective_from = ?, effective_to = ?, notes = ?, updated_by = ?, updated_at = ?, version = version + 1
       WHERE id = ? AND store_id = ?`,
    ).run(
      norm.code, norm.name, norm.customerId, norm.customerCategory, norm.productId, norm.productCategory, norm.company,
      norm.applyUnitCode, norm.paidQtyUnits, norm.freeQtyUnits, norm.priority, norm.effectiveFrom, norm.effectiveTo, norm.notes, ctx.actor.userId, now.toISOString(), id, storeId,
    )
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'wholesale.trade_scheme.updated',
      entityType: 'wholesale_trade_scheme',
      entityId: id,
      metadata: { code: norm.code, before: { paidQtyUnits: before.paid_qty_units, freeQtyUnits: before.free_qty_units, applyUnitCode: before.apply_unit_code, priority: before.priority, effectiveFrom: before.effective_from, effectiveTo: before.effective_to, status: before.status }, after: { paidQtyUnits: norm.paidQtyUnits, freeQtyUnits: norm.freeQtyUnits, applyUnitCode: norm.applyUnitCode, priority: norm.priority, effectiveFrom: norm.effectiveFrom, effectiveTo: norm.effectiveTo } },
      now,
    })
    return mapSchemeView(getSchemeRow(db, storeId, id), bizDate)
  })
}

export function archiveWholesaleTradeScheme(ctx: ServiceContext, id: string): WholesaleSchemeView {
  assertPermission(ctx, 'wholesale.rule.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const bizDate = businessDate(ctx)
    const now = ctx.now()
    const before = getSchemeRow(db, storeId, id)
    if (before.status === 'archived') return mapSchemeView(before, bizDate)
    db.prepare("UPDATE wholesale_trade_schemes SET status = 'archived', updated_by = ?, updated_at = ?, version = version + 1 WHERE id = ? AND store_id = ?").run(ctx.actor.userId, now.toISOString(), id, storeId)
    writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'wholesale.trade_scheme.archived', entityType: 'wholesale_trade_scheme', entityId: id, metadata: { code: before.code, name: before.name }, now })
    return mapSchemeView(getSchemeRow(db, storeId, id), bizDate)
  })
}

// ─────────────────────────────── Scheme GST policy ───────────────────────────

interface SettingsRow {
  store_id: string
  scheme_gst_policy: string | null
  policy_reference: string | null
  policy_attested_by: string | null
  policy_attested_at: string | null
  updated_by: string | null
  updated_at: string
}

export function getWholesaleSettingsRow(db: Db, storeId: string): SettingsRow | undefined {
  return db.prepare('SELECT * FROM wholesale_settings WHERE store_id = ?').get(storeId) as SettingsRow | undefined
}

export function getWholesalePolicyView(ctx: ServiceContext): WholesalePolicyView {
  assertPermission(ctx, 'catalog.read')
  const row = getWholesaleSettingsRow(ctx.db, ctx.actor.storeId)
  const policy = row?.scheme_gst_policy ?? null
  const supported = policy ? (SUPPORTED_SCHEME_GST_POLICIES as readonly string[]).includes(policy) : false
  return {
    configured: Boolean(policy) && supported,
    schemeGstPolicy: supported ? (policy as SchemeGstPolicy) : null,
    policyLabel: supported ? SCHEME_GST_POLICY_LABEL : null,
    policyReference: row?.policy_reference ?? null,
    policyAttestedBy: row?.policy_attested_by ?? null,
    policyAttestedAt: row?.policy_attested_at ?? null,
    supportedPolicies: SUPPORTED_SCHEME_GST_POLICIES.map((value) => ({ value, label: SCHEME_GST_POLICY_LABEL })),
    updatedAt: row?.updated_at ?? null,
    message: supported
      ? `Free trade-scheme units are enabled under the recorded synthetic policy (${SCHEME_GST_POLICY_LABEL}); ref ${row?.policy_reference ?? '—'}. This is not tax advice or a compliance determination.`
      : 'Scheme GST valuation/credit-note policy is not configured: free trade-scheme units are blocked. An owner must record the supported synthetic policy and a reference before free units can be billed.',
  }
}

export function putWholesaleSettings(ctx: ServiceContext, input: WholesaleSettingsPutInput): WholesalePolicyView {
  assertPermission(ctx, 'wholesale.rule.manage')
  return withImmediate(ctx.db, () => {
    const db = ctx.db
    const storeId = ctx.actor.storeId
    const now = ctx.now()
    const raw = input.schemeGstPolicy === null || input.schemeGstPolicy === undefined ? null : input.schemeGstPolicy.trim() || null
    if (raw !== null && !(SUPPORTED_SCHEME_GST_POLICIES as readonly string[]).includes(raw)) {
      throw conflict('WHOLESALE_SCHEME_GST_POLICY_UNSUPPORTED', `Scheme GST policy “${raw}” is not supported by this application. The only supported synthetic option is zero_value_free_supply; other treatments (e.g. credit-note modes) remain blocked until explicitly designed and validated.`, { schemeGstPolicy: raw, supported: SUPPORTED_SCHEME_GST_POLICIES })
    }
    const policy = raw as SchemeGstPolicy | null
    const reference = optionalText(input.policyReference)
    if (policy !== null) {
      if (!reference) throw conflict('WHOLESALE_POLICY_REFERENCE_REQUIRED', 'A policy reference (e.g. synthetic accountant approval note/date) is required when enabling the scheme GST policy', { schemeGstPolicy: policy })
      if (input.attestation !== true) throw conflict('WHOLESALE_POLICY_ATTESTATION_REQUIRED', 'Confirm the synthetic-policy attestation: the owner records that this is a configurable synthetic assumption, not tax advice or a compliance determination', {})
    }
    const existing = getWholesaleSettingsRow(db, storeId)
    if (existing) {
      db.prepare('UPDATE wholesale_settings SET scheme_gst_policy = ?, policy_reference = ?, policy_attested_by = ?, policy_attested_at = ?, updated_by = ?, updated_at = ? WHERE store_id = ?').run(
        policy, policy ? reference : null, policy ? ctx.actor.userId : null, policy ? now.toISOString() : null, ctx.actor.userId, now.toISOString(), storeId,
      )
    } else {
      db.prepare('INSERT INTO wholesale_settings(store_id, scheme_gst_policy, policy_reference, policy_attested_by, policy_attested_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        storeId, policy, policy ? reference : null, policy ? ctx.actor.userId : null, policy ? now.toISOString() : null, ctx.actor.userId, now.toISOString(),
      )
    }
    writeAudit(db, { storeId, actorUserId: ctx.actor.userId, action: 'wholesale.policy.updated', entityType: 'wholesale_settings', entityId: storeId, metadata: { before: existing?.scheme_gst_policy ?? null, after: policy, policyReference: policy ? reference : null, syntheticAttestation: policy !== null, note: 'Synthetic configurable policy gate; no tax advice/compliance claim' }, now })
    return getWholesalePolicyView(ctx)
  })
}

// ─────────────────────── Sale-line resolution (used by sales.ts) ─────────────

function loadRules(db: Db, storeId: string): RuleRow[] {
  return db.prepare(`${RULE_SELECT} WHERE r.store_id = ? ORDER BY r.rowid`).all(storeId) as unknown as RuleRow[]
}

function loadSchemes(db: Db, storeId: string): SchemeRow[] {
  return db.prepare(`${SCHEME_SELECT} WHERE s.store_id = ? ORDER BY s.rowid`).all(storeId) as unknown as SchemeRow[]
}

function ruleToLike(r: RuleRow): WholesaleRuleLike {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    basis: r.basis,
    customerId: r.customer_id,
    customerCategory: r.customer_category,
    productId: r.product_id,
    productCategory: r.product_category,
    company: r.company,
    ratePaise: Number(r.rate_paise),
    rateUnitCode: r.rate_unit_code,
    discountBp: Number(r.discount_bp),
    priority: Number(r.priority),
    effectiveFrom: r.effective_from,
    effectiveTo: r.effective_to,
    status: r.status,
  }
}

function schemeToLike(s: SchemeRow): WholesaleSchemeLike {
  return {
    id: s.id,
    code: s.code,
    name: s.name,
    customerId: s.customer_id,
    customerCategory: s.customer_category,
    productId: s.product_id,
    productCategory: s.product_category,
    company: s.company,
    applyUnitCode: s.apply_unit_code,
    paidQtyUnits: Number(s.paid_qty_units),
    freeQtyUnits: Number(s.free_qty_units),
    priority: Number(s.priority),
    effectiveFrom: s.effective_from,
    effectiveTo: s.effective_to,
    status: s.status,
  }
}

export interface WholesaleLineRequestFields {
  tradeSchemeId?: string
  freeQtyUnits?: number
  manualRatePaise?: number
  overrideReason?: string
}

export interface WholesaleEligibleSchemeView {
  id: string
  code: string
  name: string
  applyUnitCode: string
  paidQtyUnits: number
  freeQtyUnits: number
  computedFreeQtyUnits: number
  multiples: number
  why: string
  policyBlocked: boolean
}

export interface ResolvedWholesaleLine {
  paidQtyUnits: number
  freeQtyUnits: number
  paidQtyBase: number
  freeQtyBase: number
  totalQtyBase: number
  /** Price per line sale unit (paise), from the winning rule or a permitted manual override. */
  unitPricePaise: number
  basis: WholesaleBasis | 'manual_override'
  basisLabel: string
  rule: WholesaleRuleLike | null
  ruleDiscountBp: number
  /** Authorized trade discount on the paid gross (paise), computed by the caller from rate × paid qty. */
  scheme: WholesaleSchemeLike | null
  eligibleSchemes: WholesaleEligibleSchemeView[]
  policy: string | null
  policyConfigured: boolean
  override: { reason: string; by: string } | null
  why: string
}

export interface ResolveWholesaleLineArgs {
  storeId: string
  businessDate: string
  customerId: string | null
  customerCategory: string | null
  product: { id: string; name: string; category: string | null; manufacturer: string | null }
  unit: { code: string; factor_to_base: number }
  units: Array<{ code: string; factor_to_base: number; can_sell: number }>
  qtyUnits: number
  fields: WholesaleLineRequestFields
  actorUserId: string
  actorPermissions: ReadonlySet<string>
}

/**
 * Resolve wholesale pricing for one sale/quote line: winning price-basis rule (or permitted
 * manual override), explicit paid/free scheme (never auto-applied), eligible-scheme list for
 * UI selection, and the scheme GST policy gate. Throws actionable AppErrors; does not write.
 */
export function resolveWholesaleLinePricing(db: Db, args: ResolveWholesaleLineArgs): ResolvedWholesaleLine {
  const { storeId, businessDate: bizDate, product, unit, units, qtyUnits, fields } = args
  const customer: WholesaleCustomerContext = { id: args.customerId, customerCategory: args.customerCategory }
  const productCtx: WholesaleProductContext = { id: product.id, category: product.category, company: product.manufacturer }
  const unitByCode = new Map(units.map((u) => [u.code.toLowerCase(), u]))
  const allRules = loadRules(db, storeId).map(ruleToLike)
  const allSchemes = loadSchemes(db, storeId).map(schemeToLike)
  const policyRow = getWholesaleSettingsRow(db, storeId)
  const policy = policyRow?.scheme_gst_policy ?? null
  const policyConfigured = policy !== null && (SUPPORTED_SCHEME_GST_POLICIES as readonly string[]).includes(policy)

  // A rule is only usable when its rate unit is a real (sellable) unit of this product; otherwise
  // it is skipped so a lower-precedence valid rule can apply, and if none remains we block.
  const usableRules = allRules.filter((r) => {
    const ru = unitByCode.get(r.rateUnitCode.toLowerCase())
    return Boolean(ru && ru.can_sell)
  })
  const rule = resolveWholesaleRule(usableRules, { businessDate: bizDate, customer, product: productCtx })

  const overrideRequested = fields.manualRatePaise !== undefined
  let override: { reason: string; by: string } | null = null
  if (overrideRequested) {
    if (!args.actorPermissions.has('wholesale.override')) {
      throw new AppError(403, 'WHOLESALE_OVERRIDE_FORBIDDEN', 'Manual wholesale rate override needs the wholesale.override permission (owner only). Ask the owner to approve/adjust the rate or create a price rule.', { productId: product.id, permission: 'wholesale.override' })
    }
    const reason = (fields.overrideReason ?? '').trim()
    if (!reason) throw conflict('WHOLESALE_OVERRIDE_REASON_REQUIRED', 'A manual wholesale rate override requires a traceable rationale (overrideReason)', { productId: product.id })
    if (!Number.isInteger(fields.manualRatePaise) || (fields.manualRatePaise as number) <= 0) {
      throw conflict('WHOLESALE_RATE_INVALID', 'Manual wholesale rate must be a positive integer number of paise', { manualRatePaise: fields.manualRatePaise })
    }
    override = { reason, by: args.actorUserId }
  }

  // Price per line sale unit.
  let unitPricePaise: number
  if (override) {
    unitPricePaise = fields.manualRatePaise as number
  } else if (!rule) {
    throw conflict('WHOLESALE_RATE_UNRESOLVED', `No effective wholesale price rule matches ${product.name} (${unit.code}) for this party on ${bizDate}; wholesale pricing never falls back to MRP. Create an effective price rule or use a permitted manual override with a reason.`, {
      productId: product.id,
      productName: product.name,
      unitCode: unit.code,
      customerId: args.customerId,
      businessDate: bizDate,
      nextActions: ['Create an effective-dated wholesale price rule for this product/category/company and party scope', 'Or ask an owner (wholesale.override) to set a manual rate with a reason'],
    })
  } else {
    const rateUnit = unitByCode.get(rule.rateUnitCode.toLowerCase())!
    unitPricePaise = convertRateToUnit(rule.ratePaise, rateUnit.factor_to_base, unit.factor_to_base)
    if (!Number.isInteger(unitPricePaise) || unitPricePaise <= 0) {
      throw conflict('WHOLESALE_RATE_INVALID', 'The resolved wholesale rate converts to an invalid (zero) price for this sale unit', { productId: product.id, ruleId: rule.id, ratePaise: rule.ratePaise, rateUnitCode: rule.rateUnitCode, unitCode: unit.code })
    }
  }

  // Trade scheme is explicit opt-in only. Never silently add free quantity.
  const eligibleSchemes: WholesaleEligibleSchemeView[] = []
  for (const s of sortEligibleSchemes(allSchemes, { businessDate: bizDate, customer, product: productCtx })) {
    const su = unitByCode.get(s.applyUnitCode.toLowerCase())
    if (!su || !su.can_sell) continue
    const calc = computeSchemeFreeUnits({ paidQtyUnits: qtyUnits, lineUnitFactor: unit.factor_to_base, schemeUnitFactor: su.factor_to_base, schemePaidQtyUnits: s.paidQtyUnits, schemeFreeQtyUnits: s.freeQtyUnits })
    if (!calc.eligible) continue
    eligibleSchemes.push({
      id: s.id,
      code: s.code,
      name: s.name,
      applyUnitCode: s.applyUnitCode,
      paidQtyUnits: s.paidQtyUnits,
      freeQtyUnits: s.freeQtyUnits,
      computedFreeQtyUnits: calc.freeQtyUnits,
      multiples: calc.multiples,
      why: `${s.paidQtyUnits} paid + ${s.freeQtyUnits} free in ${s.applyUnitCode} → ${calc.freeQtyUnits} free ${unit.code} for ${qtyUnits} paid ${unit.code} (${calc.paidSchemeUnits} ${s.applyUnitCode} paid, ${calc.multiples}× scheme group${calc.multiples === 1 ? '' : 's'})`,
      policyBlocked: !policyConfigured,
    })
  }

  let scheme: WholesaleSchemeLike | null = null
  let freeQtyUnits = 0
  if (fields.tradeSchemeId) {
    const raw = allSchemes.find((s) => s.id === fields.tradeSchemeId)
    if (!raw) throw conflict('TRADE_SCHEME_NOT_ELIGIBLE', 'The selected trade scheme does not exist in this store', { tradeSchemeId: fields.tradeSchemeId, reasons: ['scheme_not_found'] })
    const scopeReason = wholesaleSchemeScopeMismatch(raw, { businessDate: bizDate, customer, product: productCtx })
    const fail = (reason: WholesaleIneligibleReason, extra: Record<string, unknown> = {}) =>
      conflict('TRADE_SCHEME_NOT_ELIGIBLE', `Trade scheme ${raw.code} is not eligible for this line: ${WHOLESALE_REASON_LABELS[reason]}`, { tradeSchemeId: raw.id, code: raw.code, name: raw.name, reasons: [reason], ...extra })
    if (scopeReason) throw fail(scopeReason)
    const su = unitByCode.get(raw.applyUnitCode.toLowerCase())
    if (!su || !su.can_sell) throw fail('scheme_unit_unavailable', { applyUnitCode: raw.applyUnitCode })
    const calc = computeSchemeFreeUnits({ paidQtyUnits: qtyUnits, lineUnitFactor: unit.factor_to_base, schemeUnitFactor: su.factor_to_base, schemePaidQtyUnits: raw.paidQtyUnits, schemeFreeQtyUnits: raw.freeQtyUnits })
    if (!calc.eligible) throw fail(calc.reason ?? 'scheme_min_paid_not_met', { paidQtyUnits: qtyUnits, paidSchemeUnits: calc.paidSchemeUnits, applyUnitCode: raw.applyUnitCode })
    if (fields.freeQtyUnits !== undefined && fields.freeQtyUnits !== calc.freeQtyUnits) {
      throw conflict('TRADE_SCHEME_FREE_MISMATCH', `Free quantity must equal the approved scheme multiple (${calc.freeQtyUnits} free ${unit.code} for ${qtyUnits} paid ${unit.code}); free goods are never rounded or added silently`, { tradeSchemeId: raw.id, expectedFreeQtyUnits: calc.freeQtyUnits, requestedFreeQtyUnits: fields.freeQtyUnits, multiples: calc.multiples })
    }
    scheme = raw
    freeQtyUnits = calc.freeQtyUnits
    // Policy gate: free units need the explicit, supported synthetic scheme GST policy.
    const gate = schemeGstPolicyGate(policy, freeQtyUnits > 0)
    if (!gate.allowed) {
      throw conflict(gate.code, gate.message, { tradeSchemeId: raw.id, tradeSchemeCode: raw.code, freeQtyUnits, schemeGstPolicy: policy, supportedPolicies: SUPPORTED_SCHEME_GST_POLICIES, nextAction: 'Owner: open Wholesale pricing → Scheme GST policy, record a policy reference and confirm the synthetic attestation; or bill the line without the free scheme.' })
    }
  } else if (fields.freeQtyUnits !== undefined && fields.freeQtyUnits !== 0) {
    throw conflict('TRADE_SCHEME_REQUIRED_FOR_FREE', 'Free units require an explicitly selected approved trade scheme (tradeSchemeId); the application never adds free goods silently', { requestedFreeQtyUnits: fields.freeQtyUnits })
  }

  const paidQtyBase = qtyUnits * unit.factor_to_base
  const freeQtyBase = freeQtyUnits * unit.factor_to_base
  const basis: WholesaleBasis | 'manual_override' = override ? 'manual_override' : rule!.basis
  const basisLabel = override ? 'Manual override' : WHOLESALE_BASIS_LABELS[rule!.basis]
  const rateText = override
    ? `manual override ₹${(unitPricePaise / 100).toFixed(2)}/${unit.code} (${override.reason})`
    : `${WHOLESALE_BASIS_LABELS[rule!.basis]} ₹${(unitPricePaise / 100).toFixed(2)}/${unit.code} from rule ${rule!.code} (${rule!.ratePaise} paise/${rule!.rateUnitCode}${rule!.discountBp ? `, ${rule!.discountBp / 100}% trade discount` : ''})`
  const schemeText = scheme ? ` · scheme ${scheme.code}: ${qtyUnits} paid + ${freeQtyUnits} free ${unit.code}` : ''
  return {
    paidQtyUnits: qtyUnits,
    freeQtyUnits,
    paidQtyBase,
    freeQtyBase,
    totalQtyBase: paidQtyBase + freeQtyBase,
    unitPricePaise,
    basis,
    basisLabel,
    rule: rule ?? null,
    ruleDiscountBp: override ? 0 : rule!.discountBp,
    scheme,
    eligibleSchemes,
    policy,
    policyConfigured,
    override,
    why: `${rateText}${schemeText}`,
  }
}

/** Exported for the owner screen / tests: compute the authorized rule discount for a resolved line. */
export function computeWholesaleRuleDiscount(unitPricePaise: number, paidQtyUnits: number, discountBp: number): number {
  return ruleDiscountPaise(unitPricePaise * paidQtyUnits, discountBp)
}

export { WHOLESALE_REASON_LABELS, normalizeScopeText }
