/**
 * Supplier master and terms (PUR-01).
 *
 * Supplier rows are never deleted: archiving sets active = 0 so old purchases,
 * lots and claims keep their supplier reference. New purchase selection must
 * call assertSupplierSelectable() (or getActiveSupplierForPurchase()) so an
 * archived supplier is rejected until it is reactivated.
 *
 * Terms are returned from the current supplier row; purchase documents are
 * expected to snapshot the terms they were created with (purchasing module).
 */
import type { Db } from '../db'
import { newId, pagination, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission } from '../context'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { writeAudit } from '../audit'

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
const SUPPLIER_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,29}$/
const PHONE_RE = /^[0-9+()\-\s]{6,24}$/

export interface SupplierRow {
  id: string
  store_id: string
  code: string
  name: string
  gstin: string | null
  drug_licence_no: string | null
  drug_licence_expiry: string | null
  contact_person: string | null
  phone: string | null
  email: string | null
  address: string | null
  city: string | null
  state: string | null
  state_code: string | null
  payment_terms_days: number
  credit_limit_paise: number
  lead_time_days: number
  return_window_days: number
  return_terms_verified: number
  active: number
  notes: string | null
  created_at: string
  updated_at: string
}

export interface SupplierView {
  id: string
  code: string
  name: string
  gstin: string | null
  drugLicenceNo: string | null
  drugLicenceExpiry: string | null
  contactPerson: string | null
  phone: string | null
  email: string | null
  address: string | null
  city: string | null
  state: string | null
  stateCode: string | null
  paymentTermsDays: number
  creditLimitPaise: number
  leadTimeDays: number
  returnWindowDays: number
  returnTermsVerified: boolean
  active: boolean
  notes: string | null
  createdAt: string
  updatedAt: string
  /** Terms convenience block used by purchase/reorder/expiry screens. */
  terms: SupplierTerms
}

export interface SupplierTerms {
  supplierId: string
  code: string
  name: string
  active: boolean
  paymentTermsDays: number
  creditLimitPaise: number
  leadTimeDays: number
  returnWindowDays: number
  returnTermsVerified: boolean
}

export interface SupplierInput {
  code: string
  name: string
  gstin?: string | null
  drugLicenceNo?: string | null
  drugLicenceExpiry?: string | null
  contactPerson?: string | null
  phone?: string | null
  email?: string | null
  address?: string | null
  city?: string | null
  state?: string | null
  stateCode?: string | null
  paymentTermsDays?: number
  creditLimitPaise?: number
  leadTimeDays?: number
  returnWindowDays?: number
  returnTermsVerified?: boolean
  active?: boolean
  notes?: string | null
}

export interface SupplierProductRow {
  id: string
  store_id: string
  supplier_id: string
  supplier_code: string
  supplier_name: string | null
  product_id: string
  unit_code: string
  pack_description: string | null
  created_at: string
  updated_at: string
}

export interface SupplierProductView {
  id: string
  supplierId: string
  supplierCode: string
  supplierName: string | null
  productId: string
  unitCode: string
  packDescription: string | null
  createdAt: string
  updatedAt: string
  product?: {
    id: string
    skuCode: string
    name: string
    strength: string | null
    packLabel: string
    status: string
  }
}

function clean(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  const trimmed = String(value).trim()
  return trimmed === '' ? null : trimmed
}

function intField(value: unknown, field: string, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
    throw badRequest('INVALID_TERMS', `${field} must be a whole number between ${min} and ${max}`)
  }
  return value as number
}

export function mapSupplierRow(row: SupplierRow): SupplierView {
  const terms: SupplierTerms = {
    supplierId: row.id,
    code: row.code,
    name: row.name,
    active: Boolean(row.active),
    paymentTermsDays: row.payment_terms_days,
    creditLimitPaise: row.credit_limit_paise,
    leadTimeDays: row.lead_time_days,
    returnWindowDays: row.return_window_days,
    returnTermsVerified: Boolean(row.return_terms_verified),
  }
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    gstin: row.gstin,
    drugLicenceNo: row.drug_licence_no,
    drugLicenceExpiry: row.drug_licence_expiry,
    contactPerson: row.contact_person,
    phone: row.phone,
    email: row.email,
    address: row.address,
    city: row.city,
    state: row.state,
    stateCode: row.state_code,
    paymentTermsDays: row.payment_terms_days,
    creditLimitPaise: row.credit_limit_paise,
    leadTimeDays: row.lead_time_days,
    returnWindowDays: row.return_window_days,
    returnTermsVerified: Boolean(row.return_terms_verified),
    active: Boolean(row.active),
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    terms,
  }
}

/** Load a supplier in the store regardless of active state. */
export function getSupplierRow(db: Db, storeId: string, supplierId: string): SupplierRow {
  const row = db.prepare('SELECT * FROM suppliers WHERE id = ? AND store_id = ?').get(supplierId, storeId) as SupplierRow | undefined
  if (!row) throw notFound('Supplier')
  return row
}

/**
 * Enforce that a supplier may be used on a NEW purchase/receipt. Archived
 * suppliers stay valid on historic documents but are rejected here until
 * reactivated. Purchasing validation should call this helper.
 */
export function assertSupplierSelectable(db: Db, storeId: string, supplierId: string): SupplierRow {
  const row = getSupplierRow(db, storeId, supplierId)
  if (!row.active) {
    throw conflict('SUPPLIER_ARCHIVED', `Supplier ${row.code} (${row.name}) is archived and cannot be selected for a new purchase. Reactivate it first.`, {
      supplierId: row.id,
      code: row.code,
      name: row.name,
      guidance: 'Reactivate the supplier through PATCH /api/suppliers/:id { active: true } before creating a new receipt.',
    })
  }
  return row
}

/** Alias kept for purchasing callers: return the active supplier or throw SUPPLIER_ARCHIVED. */
export const getActiveSupplierForPurchase = assertSupplierSelectable

/** Terms helper for reorder / expiry / purchase logic. Uses current supplier terms. */
export function getSupplierTerms(db: Db, storeId: string, supplierId: string): SupplierTerms {
  return mapSupplierRow(getSupplierRow(db, storeId, supplierId)).terms
}

/** Supplier-proposed due date from a bill date and payment terms (integer days). */
export function paymentDueDate(terms: Pick<SupplierTerms, 'paymentTermsDays'>, invoiceDate: string): string {
  if (!isIsoDate(invoiceDate)) throw badRequest('VALIDATION_ERROR', 'invoiceDate must be a real ISO date (YYYY-MM-DD)')
  const [y, m, d] = invoiceDate.split('-').map(Number)
  const due = new Date(Date.UTC(y, m - 1, d))
  due.setUTCDate(due.getUTCDate() + terms.paymentTermsDays)
  return due.toISOString().slice(0, 10)
}

/** Supplier return deadline from expiry and verified return window; null when terms are unverified. */
export function supplierReturnDeadline(terms: Pick<SupplierTerms, 'returnTermsVerified' | 'returnWindowDays'>, expiryDate: string): string | null {
  if (!terms.returnTermsVerified) return null
  if (!isIsoDate(expiryDate)) throw badRequest('VALIDATION_ERROR', 'expiryDate must be a real ISO date (YYYY-MM-DD)')
  const [y, m, d] = expiryDate.split('-').map(Number)
  const deadline = new Date(Date.UTC(y, m - 1, d))
  deadline.setUTCDate(deadline.getUTCDate() - terms.returnWindowDays)
  return deadline.toISOString().slice(0, 10)
}

function validateSupplierFields(fields: {
  code: string
  name: string
  gstin: string | null
  drugLicenceExpiry: string | null
  stateCode: string | null
  phone: string | null
  email: string | null
  paymentTermsDays: number
  creditLimitPaise: number
  leadTimeDays: number
  returnWindowDays: number
  returnTermsVerified: boolean
}): void {
  if (!SUPPLIER_CODE_RE.test(fields.code)) throw badRequest('INVALID_SUPPLIER_CODE', 'Supplier code must be 2–30 letters, digits, dot, underscore or hyphen')
  if (fields.name.length < 2 || fields.name.length > 160) throw badRequest('VALIDATION_ERROR', 'Supplier name must be 2–160 characters')
  if (fields.gstin !== null && !GSTIN_RE.test(fields.gstin)) throw badRequest('INVALID_GSTIN', 'GSTIN must be a valid 15-character GSTIN')
  if (fields.stateCode !== null && !/^\d{2}$/.test(fields.stateCode)) throw badRequest('INVALID_STATE_CODE', 'State code must be two digits')
  if (fields.gstin !== null && fields.stateCode !== null && fields.gstin.slice(0, 2) !== fields.stateCode) {
    throw badRequest('GSTIN_STATE_MISMATCH', 'The first two GSTIN digits must match the supplier state code')
  }
  if (fields.drugLicenceExpiry !== null && !isIsoDate(fields.drugLicenceExpiry)) throw badRequest('INVALID_LICENCE_EXPIRY', 'Drug licence expiry must be a real ISO date (YYYY-MM-DD)')
  if (fields.phone !== null && !PHONE_RE.test(fields.phone)) throw badRequest('INVALID_PHONE', 'Phone number contains unsupported characters')
  if (fields.email !== null && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) throw badRequest('INVALID_EMAIL', 'Email address is not valid')
  intField(fields.paymentTermsDays, 'paymentTermsDays', 0, 365)
  intField(fields.creditLimitPaise, 'creditLimitPaise', 0, 10_000_000_000_00)
  intField(fields.leadTimeDays, 'leadTimeDays', 0, 365)
  intField(fields.returnWindowDays, 'returnWindowDays', 0, 365)
  if (fields.returnTermsVerified && fields.returnWindowDays === 0) {
    throw badRequest('INVALID_TERMS', 'Verified return terms require a return window of at least one day; unverify the terms if no returns are accepted')
  }
}

function assertSupplierCodeAvailable(ctx: ServiceContext, code: string, excludeId?: string): void {
  const existing = ctx.db
    .prepare('SELECT id, name FROM suppliers WHERE store_id = ? AND lower(code) = lower(?) AND id <> ?')
    .get(ctx.actor.storeId, code, excludeId ?? '') as { id: string; name: string } | undefined
  if (existing) throw conflict('SUPPLIER_CODE_EXISTS', `Supplier code ${code} is already in use`, { code, supplierId: existing.id, name: existing.name })
}

export interface SupplierSearchQuery {
  q?: string
  active?: boolean
  limit?: number
  offset?: number
}

export function listSuppliers(ctx: ServiceContext, query: SupplierSearchQuery = {}): { items: SupplierView[]; total: number; limit: number; offset: number; q: string | null; active: string } {
  assertPermission(ctx, 'supplier.read')
  const { limit, offset } = pagination({ limit: query.limit, offset: query.offset })
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.active !== undefined) {
    where.push('active = ?')
    params.push(query.active ? 1 : 0)
  }
  const q = String(query.q ?? '').trim()
  if (q) {
    const pattern = `%${q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`)}%`
    where.push(
      `(lower(code) LIKE ? ESCAPE '\\' OR lower(name) LIKE ? ESCAPE '\\' OR lower(COALESCE(gstin, '')) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(phone, '')) LIKE ? ESCAPE '\\' OR lower(COALESCE(contact_person, '')) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(city, '')) LIKE ? ESCAPE '\\')`,
    )
    params.push(pattern, pattern, pattern, pattern, pattern, pattern)
  }
  const whereSql = where.join(' AND ')
  const total = Number((ctx.db.prepare(`SELECT COUNT(*) AS c FROM suppliers WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c)
  const rows = ctx.db
    .prepare(`SELECT * FROM suppliers WHERE ${whereSql} ORDER BY active DESC, name COLLATE NOCASE ASC, code ASC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as SupplierRow[]
  return {
    items: rows.map(mapSupplierRow),
    total,
    limit,
    offset,
    q: q || null,
    active: query.active === undefined ? 'all' : query.active ? 'true' : 'false',
  }
}

export function getSupplier(ctx: ServiceContext, supplierId: string): { supplier: SupplierView; products: SupplierProductView[] } {
  assertPermission(ctx, 'supplier.read')
  const row = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
  return { supplier: mapSupplierRow(row), products: listSupplierProductRows(ctx, row.id) }
}

export function createSupplier(ctx: ServiceContext, input: SupplierInput): { supplier: SupplierView } {
  assertPermission(ctx, 'supplier.manage')
  return withImmediate(ctx.db, () => {
    const now = ctx.now()
    const iso = now.toISOString()
    const code = String(input.code ?? '').trim().toUpperCase()
    const name = String(input.name ?? '').trim()
    const gstin = clean(input.gstin)?.toUpperCase() ?? null
    const drugLicenceNo = clean(input.drugLicenceNo)
    const drugLicenceExpiry = clean(input.drugLicenceExpiry)
    const stateCode = clean(input.stateCode)
    const fields = {
      code,
      name,
      gstin,
      drugLicenceNo,
      drugLicenceExpiry,
      contactPerson: clean(input.contactPerson),
      phone: clean(input.phone),
      email: clean(input.email),
      address: clean(input.address),
      city: clean(input.city),
      state: clean(input.state),
      stateCode,
      paymentTermsDays: input.paymentTermsDays ?? 0,
      creditLimitPaise: input.creditLimitPaise ?? 0,
      leadTimeDays: input.leadTimeDays ?? 0,
      returnWindowDays: input.returnWindowDays ?? 30,
      returnTermsVerified: Boolean(input.returnTermsVerified),
      active: input.active !== false,
      notes: clean(input.notes),
    }
    validateSupplierFields(fields)
    assertSupplierCodeAvailable(ctx, code)
    const id = newId()
    ctx.db
      .prepare(
        `INSERT INTO suppliers(id, store_id, code, name, gstin, drug_licence_no, drug_licence_expiry, contact_person, phone, email, address, city, state, state_code,
           payment_terms_days, credit_limit_paise, lead_time_days, return_window_days, return_terms_verified, active, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        ctx.actor.storeId,
        code,
        name,
        gstin,
        drugLicenceNo,
        drugLicenceExpiry,
        fields.contactPerson,
        fields.phone,
        fields.email,
        fields.address,
        fields.city,
        fields.state,
        stateCode,
        fields.paymentTermsDays,
        fields.creditLimitPaise,
        fields.leadTimeDays,
        fields.returnWindowDays,
        fields.returnTermsVerified ? 1 : 0,
        fields.active ? 1 : 0,
        fields.notes,
        iso,
        iso,
      )
    const row = getSupplierRow(ctx.db, ctx.actor.storeId, id)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'supplier.created',
      entityType: 'supplier',
      entityId: id,
      after: mapSupplierRow(row),
      now,
    })
    return { supplier: mapSupplierRow(row) }
  })
}

export function updateSupplier(ctx: ServiceContext, supplierId: string, input: Partial<SupplierInput>): { supplier: SupplierView } {
  assertPermission(ctx, 'supplier.manage')
  return withImmediate(ctx.db, () => {
    const before = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    const now = ctx.now()
    const iso = now.toISOString()
    const pick = <T>(value: T | undefined, fallback: T): T => (value === undefined ? fallback : value)
    const code = input.code === undefined ? before.code : String(input.code).trim().toUpperCase()
    const name = input.name === undefined ? before.name : String(input.name).trim()
    const gstin = input.gstin === undefined ? before.gstin : (clean(input.gstin)?.toUpperCase() ?? null)
    const drugLicenceNo = input.drugLicenceNo === undefined ? before.drug_licence_no : clean(input.drugLicenceNo)
    const drugLicenceExpiry = input.drugLicenceExpiry === undefined ? before.drug_licence_expiry : clean(input.drugLicenceExpiry)
    const stateCode = input.stateCode === undefined ? before.state_code : clean(input.stateCode)
    const fields = {
      code,
      name,
      gstin,
      drugLicenceNo,
      drugLicenceExpiry,
      contactPerson: input.contactPerson === undefined ? before.contact_person : clean(input.contactPerson),
      phone: input.phone === undefined ? before.phone : clean(input.phone),
      email: input.email === undefined ? before.email : clean(input.email),
      address: input.address === undefined ? before.address : clean(input.address),
      city: input.city === undefined ? before.city : clean(input.city),
      state: input.state === undefined ? before.state : clean(input.state),
      stateCode,
      paymentTermsDays: pick(input.paymentTermsDays, before.payment_terms_days),
      creditLimitPaise: pick(input.creditLimitPaise, before.credit_limit_paise),
      leadTimeDays: pick(input.leadTimeDays, before.lead_time_days),
      returnWindowDays: pick(input.returnWindowDays, before.return_window_days),
      returnTermsVerified: input.returnTermsVerified === undefined ? Boolean(before.return_terms_verified) : input.returnTermsVerified,
      active: input.active === undefined ? Boolean(before.active) : input.active,
      notes: input.notes === undefined ? before.notes : clean(input.notes),
    }
    validateSupplierFields(fields)
    if (code !== before.code) assertSupplierCodeAvailable(ctx, code, supplierId)
    ctx.db
      .prepare(
        `UPDATE suppliers SET code = ?, name = ?, gstin = ?, drug_licence_no = ?, drug_licence_expiry = ?, contact_person = ?, phone = ?, email = ?, address = ?, city = ?, state = ?, state_code = ?,
           payment_terms_days = ?, credit_limit_paise = ?, lead_time_days = ?, return_window_days = ?, return_terms_verified = ?, active = ?, notes = ?, updated_at = ? WHERE id = ? AND store_id = ?`,
      )
      .run(
        code,
        name,
        gstin,
        drugLicenceNo,
        drugLicenceExpiry,
        fields.contactPerson,
        fields.phone,
        fields.email,
        fields.address,
        fields.city,
        fields.state,
        stateCode,
        fields.paymentTermsDays,
        fields.creditLimitPaise,
        fields.leadTimeDays,
        fields.returnWindowDays,
        fields.returnTermsVerified ? 1 : 0,
        fields.active ? 1 : 0,
        fields.notes,
        iso,
        supplierId,
        ctx.actor.storeId,
      )
    const after = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: Boolean(before.active) !== Boolean(fields.active) ? (fields.active ? 'supplier.reactivated' : 'supplier.archived') : 'supplier.updated',
      entityType: 'supplier',
      entityId: supplierId,
      before: mapSupplierRow(before),
      after: mapSupplierRow(after),
      now,
    })
    return { supplier: mapSupplierRow(after) }
  })
}

export function archiveSupplier(ctx: ServiceContext, supplierId: string, reason?: string): { supplier: SupplierView } {
  assertPermission(ctx, 'supplier.manage')
  return withImmediate(ctx.db, () => {
    const before = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    if (!before.active) return { supplier: mapSupplierRow(before) }
    const now = ctx.now()
    ctx.db.prepare('UPDATE suppliers SET active = 0, updated_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), supplierId, ctx.actor.storeId)
    const after = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'supplier.archived',
      entityType: 'supplier',
      entityId: supplierId,
      reason: clean(reason),
      before: { active: true },
      after: { active: false },
      now,
    })
    return { supplier: mapSupplierRow(after) }
  })
}

export function reactivateSupplier(ctx: ServiceContext, supplierId: string): { supplier: SupplierView } {
  assertPermission(ctx, 'supplier.manage')
  return withImmediate(ctx.db, () => {
    const before = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    if (before.active) return { supplier: mapSupplierRow(before) }
    const now = ctx.now()
    ctx.db.prepare('UPDATE suppliers SET active = 1, updated_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), supplierId, ctx.actor.storeId)
    const after = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'supplier.reactivated',
      entityType: 'supplier',
      entityId: supplierId,
      before: { active: false },
      after: { active: true },
      now,
    })
    return { supplier: mapSupplierRow(after) }
  })
}

// ---------------------------------------------------------------------------
// Supplier product mappings
// ---------------------------------------------------------------------------

function mapSupplierProduct(row: SupplierProductRow, product?: { id: string; sku_code: string; name: string; strength: string | null; pack_label: string; status: string }): SupplierProductView {
  return {
    id: row.id,
    supplierId: row.supplier_id,
    supplierCode: row.supplier_code,
    supplierName: row.supplier_name,
    productId: row.product_id,
    unitCode: row.unit_code,
    packDescription: row.pack_description,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(product
      ? {
          product: {
            id: product.id,
            skuCode: product.sku_code,
            name: product.name,
            strength: product.strength,
            packLabel: product.pack_label,
            status: product.status,
          },
        }
      : {}),
  }
}

function listSupplierProductRows(ctx: ServiceContext, supplierId: string): SupplierProductView[] {
  const rows = ctx.db
    .prepare(
      `SELECT sp.*, p.sku_code, p.name AS product_name, p.strength AS product_strength, p.pack_label AS product_pack_label, p.status AS product_status
       FROM supplier_products sp JOIN products p ON p.id = sp.product_id AND p.store_id = sp.store_id
       WHERE sp.store_id = ? AND sp.supplier_id = ? ORDER BY sp.supplier_code COLLATE NOCASE ASC, p.name ASC`,
    )
    .all(ctx.actor.storeId, supplierId) as unknown as Array<
    SupplierProductRow & { sku_code: string; product_name: string; product_strength: string | null; product_pack_label: string; product_status: string }
  >
  return rows.map((r) =>
    mapSupplierProduct(r, {
      id: r.product_id,
      sku_code: r.sku_code,
      name: r.product_name,
      strength: r.product_strength,
      pack_label: r.product_pack_label,
      status: r.product_status,
    }),
  )
}

export function listSupplierProducts(ctx: ServiceContext, supplierId: string): { items: SupplierProductView[]; supplier: SupplierView } {
  assertPermission(ctx, 'supplier.read')
  const supplier = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
  return { items: listSupplierProductRows(ctx, supplierId), supplier: mapSupplierRow(supplier) }
}

export interface SupplierProductInput {
  supplierCode: string
  supplierName?: string | null
  productId: string
  unitCode: string
  packDescription?: string | null
}

function validateMappingBase(ctx: ServiceContext, supplier: SupplierRow, input: { supplierCode: string; productId: string; unitCode: string; supplierName?: string | null; packDescription?: string | null }): {
  supplierCode: string
  supplierName: string | null
  productId: string
  unitCode: string
  packDescription: string | null
} {
  const supplierCode = String(input.supplierCode ?? '').trim()
  if (supplierCode.length < 1 || supplierCode.length > 60) throw badRequest('VALIDATION_ERROR', 'Supplier item code is required (max 60 characters)')
  const product = ctx.db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(input.productId, ctx.actor.storeId) as
    | { id: string; name: string; pack_label: string; status: string }
    | undefined
  if (!product) throw badRequest('UNKNOWN_PRODUCT', 'Product was not found in this store')
  const unit = ctx.db.prepare('SELECT * FROM product_units WHERE product_id = ? AND code = ?').get(input.productId, input.unitCode) as
    | { code: string; can_purchase: number }
    | undefined
  if (!unit) throw badRequest('UNKNOWN_UNIT', `Unit "${input.unitCode}" is not configured for product ${product.name}`)
  if (!unit.can_purchase) throw badRequest('UNIT_NOT_PURCHASABLE', `Unit "${input.unitCode}" cannot be purchased for this product`)
  void supplier
  return {
    supplierCode,
    supplierName: clean(input.supplierName),
    productId: input.productId,
    unitCode: input.unitCode,
    packDescription: clean(input.packDescription),
  }
}

export function createSupplierProduct(ctx: ServiceContext, supplierId: string, input: SupplierProductInput): { mapping: SupplierProductView } {
  assertPermission(ctx, 'supplier.manage')
  return withImmediate(ctx.db, () => {
    const supplier = getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    if (!supplier.active) throw conflict('SUPPLIER_ARCHIVED', 'Archived suppliers cannot receive new product mappings; reactivate the supplier first')
    const fields = validateMappingBase(ctx, supplier, input)
    const duplicateCode = ctx.db.prepare('SELECT id FROM supplier_products WHERE supplier_id = ? AND supplier_code = ?').get(supplierId, fields.supplierCode) as { id: string } | undefined
    if (duplicateCode) throw conflict('SUPPLIER_CODE_CONFLICT', `Supplier item code ${fields.supplierCode} is already mapped for this supplier`, { mappingId: duplicateCode.id })
    const duplicateMapping = ctx.db
      .prepare('SELECT id FROM supplier_products WHERE supplier_id = ? AND product_id = ? AND unit_code = ?')
      .get(supplierId, fields.productId, fields.unitCode) as { id: string } | undefined
    if (duplicateMapping) throw conflict('SUPPLIER_PRODUCT_EXISTS', 'This product/unit is already mapped for the supplier', { mappingId: duplicateMapping.id })
    const now = ctx.now()
    const id = newId()
    ctx.db
      .prepare(
        `INSERT INTO supplier_products(id, store_id, supplier_id, supplier_code, supplier_name, product_id, unit_code, pack_description, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, ctx.actor.storeId, supplierId, fields.supplierCode, fields.supplierName, fields.productId, fields.unitCode, fields.packDescription, now.toISOString(), now.toISOString())
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'supplier.product_mapped',
      entityType: 'supplier',
      entityId: supplierId,
      after: { mappingId: id, ...fields },
      now,
    })
    return { mapping: listSupplierProductRows(ctx, supplierId).find((m) => m.id === id)! }
  })
}

export function updateSupplierProduct(
  ctx: ServiceContext,
  supplierId: string,
  mappingId: string,
  input: { supplierCode?: string; supplierName?: string | null; unitCode?: string; packDescription?: string | null },
): { mapping: SupplierProductView } {
  assertPermission(ctx, 'supplier.manage')
  return withImmediate(ctx.db, () => {
    getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    const existing = ctx.db.prepare('SELECT * FROM supplier_products WHERE id = ? AND supplier_id = ? AND store_id = ?').get(mappingId, supplierId, ctx.actor.storeId) as
      | SupplierProductRow
      | undefined
    if (!existing) throw notFound('Supplier product mapping')
    const fields = validateMappingBase(ctx, getSupplierRow(ctx.db, ctx.actor.storeId, supplierId), {
      supplierCode: input.supplierCode === undefined ? existing.supplier_code : input.supplierCode,
      supplierName: input.supplierName === undefined ? existing.supplier_name : input.supplierName,
      productId: existing.product_id,
      unitCode: input.unitCode === undefined ? existing.unit_code : input.unitCode,
      packDescription: input.packDescription === undefined ? existing.pack_description : input.packDescription,
    })
    if (fields.supplierCode !== existing.supplier_code) {
      const clash = ctx.db.prepare('SELECT id FROM supplier_products WHERE supplier_id = ? AND supplier_code = ? AND id <> ?').get(supplierId, fields.supplierCode, mappingId) as
        | { id: string }
        | undefined
      if (clash) throw conflict('SUPPLIER_CODE_CONFLICT', `Supplier item code ${fields.supplierCode} is already mapped for this supplier`, { mappingId: clash.id })
    }
    const now = ctx.now()
    ctx.db
      .prepare('UPDATE supplier_products SET supplier_code = ?, supplier_name = ?, unit_code = ?, pack_description = ?, updated_at = ? WHERE id = ? AND supplier_id = ? AND store_id = ?')
      .run(fields.supplierCode, fields.supplierName, fields.unitCode, fields.packDescription, now.toISOString(), mappingId, supplierId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'supplier.product_mapping_updated',
      entityType: 'supplier',
      entityId: supplierId,
      before: { mappingId, supplierCode: existing.supplier_code, unitCode: existing.unit_code, packDescription: existing.pack_description },
      after: { mappingId, ...fields },
      now,
    })
    return { mapping: listSupplierProductRows(ctx, supplierId).find((m) => m.id === mappingId)! }
  })
}

export function deleteSupplierProduct(ctx: ServiceContext, supplierId: string, mappingId: string): { ok: true; mappingId: string } {
  assertPermission(ctx, 'supplier.manage')
  return withImmediate(ctx.db, () => {
    getSupplierRow(ctx.db, ctx.actor.storeId, supplierId)
    const existing = ctx.db.prepare('SELECT * FROM supplier_products WHERE id = ? AND supplier_id = ? AND store_id = ?').get(mappingId, supplierId, ctx.actor.storeId) as
      | SupplierProductRow
      | undefined
    if (!existing) throw notFound('Supplier product mapping')
    ctx.db.prepare('DELETE FROM supplier_products WHERE id = ? AND supplier_id = ? AND store_id = ?').run(mappingId, supplierId, ctx.actor.storeId)
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'supplier.product_mapping_deleted',
      entityType: 'supplier',
      entityId: supplierId,
      before: { mappingId, supplierCode: existing.supplier_code, productId: existing.product_id, unitCode: existing.unit_code },
      now: ctx.now(),
    })
    return { ok: true, mappingId }
  })
}
