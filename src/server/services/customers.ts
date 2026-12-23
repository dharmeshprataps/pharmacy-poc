/**
 * Customer profiles, purchase/credit history (CRM-01) and customer requests (CRM-02).
 *
 * Data minimisation: customer profiles hold only permitted contact/identifier fields.
 * Purchase history always exposes minimal invoice metadata; line items (which may reveal
 * medicines/schedules) are included only for actors holding `rx.read`. Prescription
 * details and attachments are never returned by this module.
 *
 * Customer ledger convention: `ledger_entries` is a signed party ledger (customer invoice
 * +, refund/payment -). `outstandingPaise = max(0, SUM(ledger_entries.amount_paise))`.
 * Allocations are bill-wise settlement links and do not change the signed balance; they
 * are returned so the UI can show per-invoice outstanding amounts.
 *
 * Customer requests: waiting -> partially_ready | ready -> completed | cancelled.
 * Readiness reserves saleable stock (saleable -> reserved; reservations.source_type =
 * 'customer_request'), completion links exactly one posted sale and closes any active
 * reservation rows as consumed (the invoice posting is the only stock-out), and cancel
 * releases only this request's reservations back to saleable (never touching other
 * requests). A request is never treated as a sale by itself.
 */
import type { Db } from '../db'
import { newId } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate, nowIso } from '../context'
import { badRequest, conflict, notFound } from '../../shared/errors'
import { writeAudit } from '../audit'
import { getProduct, listEligibleLots, moveStockState } from './inventory-core'
import { expireStaleReservations } from './inventory'
import { assertAnyPermission, createShortage } from './reorder'

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/
const PHONE_RE = /^[+0-9()\-\s]{6,20}$/

// ---------------------------------------------------------------------------
// Customer profiles (CRM-01)
// ---------------------------------------------------------------------------

export interface CustomerRow {
  id: string
  store_id: string
  name: string
  phone: string | null
  gstin: string | null
  customer_type: 'individual' | 'business'
  customer_category: string | null
  state_code: string | null
  address: string | null
  credit_limit_paise: number
  active: number
  consent_reminders: number
  notes: string | null
  created_at: string
  updated_at: string
}

export interface CustomerSummary {
  id: string
  name: string
  phone: string | null
  gstin: string | null
  type: 'individual' | 'business'
  customerCategory: string | null
  stateCode: string | null
  active: boolean
  creditLimitPaise: number
  consentReminders: boolean
  balancePaise: number
  outstandingPaise: number
  createdAt: string
  updatedAt: string
}

export interface CustomerLedgerEntry {
  id: string
  entryType: string
  docType: string
  docId: string | null
  docNo: string | null
  docDate: string
  amountPaise: number
  allocatedPaise: number
  outstandingPaise: number
  description: string | null
  createdAt: string
}

export interface CustomerAllocationView {
  id: string
  paymentId: string
  entryId: string
  amountPaise: number
  createdAt: string
  payment: { id: string; mode: string; reference: string | null; status: string; businessDate: string; amountPaise: number }
}

export interface CustomerSaleItemView {
  id: string
  productId: string
  productName: string
  unitCode: string
  qtyUnits: number
  qtyBase: number
  schedule: string | null
  lineTotalPaise: number
}

export interface CustomerSaleView {
  id: string
  invoiceNo: string
  businessDate: string
  soldAt: string
  status: string
  totalPaise: number
  itemCount: number
  items?: CustomerSaleItemView[]
}

export interface CustomerDetail extends CustomerSummary {
  address: string | null
  notes: string | null
  /** True when line-item/Rx-adjacent detail was included (actor holds rx.read). */
  rxDetailsIncluded: boolean
  ledger: {
    balancePaise: number
    outstandingPaise: number
    debitsPaise: number
    creditsPaise: number
    allocatedPaise: number
    unallocatedCreditPaise: number
    entries: CustomerLedgerEntry[]
    allocations: CustomerAllocationView[]
  }
  payments: Array<{ id: string; entryId: string; amountPaise: number; mode: string; reference: string | null; status: string; businessDate: string; createdAt: string }>
  sales: CustomerSaleView[]
  salesTotal: number
}

export interface CustomerFilters {
  q?: string
  active?: boolean
  limit?: number
  offset?: number
}

interface CustomerLedgerTotals {
  balancePaise: number
  outstandingPaise: number
  debitsPaise: number
  creditsPaise: number
  allocatedPaise: number
  unallocatedCreditPaise: number
}

function customerLedgerTotals(db: Db, storeId: string, customerId: string): CustomerLedgerTotals {
  const entries = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN amount_paise > 0 THEN amount_paise ELSE 0 END), 0) AS debits,
              COALESCE(SUM(CASE WHEN amount_paise < 0 THEN -amount_paise ELSE 0 END), 0) AS credits,
              COALESCE(SUM(amount_paise), 0) AS balance
       FROM ledger_entries WHERE store_id = ? AND party_type = 'customer' AND party_id = ?`,
    )
    .get(storeId, customerId) as { debits: number; credits: number; balance: number }
  const allocated = db
    .prepare(
      `SELECT COALESCE(SUM(a.amount_paise), 0) AS allocated
       FROM allocations a JOIN ledger_entries e ON e.id = a.entry_id
       WHERE e.store_id = ? AND e.party_type = 'customer' AND e.party_id = ?`,
    )
    .get(storeId, customerId) as { allocated: number }
  const balance = Number(entries.balance ?? 0)
  const credits = Number(entries.credits ?? 0)
  const allocatedPaise = Number(allocated.allocated ?? 0)
  return {
    balancePaise: balance,
    outstandingPaise: Math.max(0, balance),
    debitsPaise: Number(entries.debits ?? 0),
    creditsPaise: credits,
    allocatedPaise,
    unallocatedCreditPaise: Math.max(0, credits - allocatedPaise),
  }
}

export function getCustomerRow(db: Db, storeId: string, id: string): CustomerRow {
  const row = db.prepare('SELECT * FROM customers WHERE id = ? AND store_id = ?').get(id, storeId) as CustomerRow | undefined
  if (!row) throw notFound('Customer')
  return row
}

function mapCustomerSummary(row: CustomerRow, totals: CustomerLedgerTotals): CustomerSummary {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    gstin: row.gstin,
    type: row.customer_type,
    customerCategory: row.customer_category ?? null,
    stateCode: row.state_code,
    active: row.active === 1,
    creditLimitPaise: Number(row.credit_limit_paise),
    consentReminders: row.consent_reminders === 1,
    balancePaise: totals.balancePaise,
    outstandingPaise: totals.outstandingPaise,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function normalizePhoneForCompare(phone: string | null): string | null {
  if (!phone) return null
  const digits = phone.replace(/\D/g, '')
  return digits.length > 10 ? digits.slice(-10) : digits || null
}

function validatePhone(phone: string | null | undefined): string | null {
  if (phone === null || phone === undefined) return null
  const trimmed = phone.trim()
  if (!trimmed) return null
  if (!PHONE_RE.test(trimmed)) throw badRequest('INVALID_PHONE', 'Phone may contain digits, spaces, +, - and parentheses (6-20 characters)')
  return trimmed
}

export function normalizeCustomerCategory(value: string | null | undefined): string | null {
  const trimmed = (value ?? '').trim().toLowerCase()
  if (!trimmed) return null
  if (trimmed.length > 60) throw badRequest('VALIDATION_ERROR', 'Customer category must be at most 60 characters')
  if (!/^[a-z0-9][a-z0-9 _-]*$/.test(trimmed)) throw badRequest('INVALID_CUSTOMER_CATEGORY', 'Customer category may contain lowercase letters, digits, spaces, dashes and underscores')
  return trimmed
}

function normalizeGstin(gstin: string | null | undefined): string | null {
  if (gstin === null || gstin === undefined) return null
  const trimmed = gstin.trim().toUpperCase()
  if (!trimmed) return null
  if (!GSTIN_RE.test(trimmed)) throw badRequest('INVALID_GSTIN', 'GSTIN must be a valid 15-character GSTIN')
  return trimmed
}

function validateStateCode(state: string | null | undefined): string | null {
  if (state === null || state === undefined) return null
  const trimmed = state.trim()
  if (!trimmed) return null
  if (!/^\d{2}$/.test(trimmed) || trimmed === '00' || trimmed === '99') throw badRequest('INVALID_STATE_CODE', 'State code must be a two-digit GST state code')
  return trimmed
}

function validateCustomerFields(fields: {
  name: string
  phone: string | null
  gstin: string | null
  type: 'individual' | 'business'
  stateCode: string | null
  address: string | null
  creditLimitPaise: number
  notes: string | null
}): void {
  if (!fields.name || fields.name.trim().length < 1) throw badRequest('VALIDATION_ERROR', 'Customer name is required')
  if (fields.name.length > 120) throw badRequest('VALIDATION_ERROR', 'Customer name must be at most 120 characters')
  if (!['individual', 'business'].includes(fields.type)) throw badRequest('INVALID_CUSTOMER_TYPE', 'Customer type must be individual or business')
  if (fields.address && fields.address.length > 500) throw badRequest('VALIDATION_ERROR', 'Address must be at most 500 characters')
  if (fields.notes && fields.notes.length > 1000) throw badRequest('VALIDATION_ERROR', 'Notes must be at most 1000 characters')
  if (!Number.isInteger(fields.creditLimitPaise) || fields.creditLimitPaise < 0) throw badRequest('INVALID_CREDIT_LIMIT', 'Credit limit must be a non-negative integer paise amount')
  if (fields.gstin && fields.stateCode && fields.gstin.slice(0, 2) !== fields.stateCode) {
    throw badRequest('GSTIN_STATE_MISMATCH', 'The first two GSTIN digits must match the customer state code')
  }
  if (fields.gstin && !fields.stateCode) {
    // inferred from GSTIN in callers; nothing to validate here
  }
}

interface DuplicateMatch {
  id: string
  name: string
  matchedOn: string
}

function findDuplicateCustomer(
  db: Db,
  storeId: string,
  candidate: { name: string; phone: string | null; gstin: string | null; excludeId?: string },
): DuplicateMatch | null {
  const rows = db.prepare('SELECT id, name, phone, gstin FROM customers WHERE store_id = ?').all(storeId) as Array<{ id: string; name: string; phone: string | null; gstin: string | null }>
  const phoneKey = normalizePhoneForCompare(candidate.phone)
  const gstinKey = candidate.gstin?.toUpperCase() ?? null
  const nameKey = candidate.name.trim().toLowerCase()
  for (const row of rows) {
    if (candidate.excludeId && row.id === candidate.excludeId) continue
    if (phoneKey && normalizePhoneForCompare(row.phone) === phoneKey) return { id: row.id, name: row.name, matchedOn: 'phone' }
    if (gstinKey && row.gstin && row.gstin.toUpperCase() === gstinKey) return { id: row.id, name: row.name, matchedOn: 'gstin' }
    if (!phoneKey && !gstinKey && row.name.trim().toLowerCase() === nameKey && (!row.phone || !candidate.phone)) {
      // Names alone are not unique, but warn on an exact same-name, no-contact duplicate.
      return { id: row.id, name: row.name, matchedOn: 'name' }
    }
  }
  return null
}

export function listCustomers(ctx: ServiceContext, filters: CustomerFilters = {}): { items: CustomerSummary[]; total: number; q: string | null } {
  assertPermission(ctx, 'customer.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.q) {
    const like = `%${filters.q}%`
    where.push('(id = ? OR name LIKE ? OR phone LIKE ? OR COALESCE(gstin, \'\') LIKE ?)')
    params.push(filters.q, like, like, like)
  }
  if (filters.active !== undefined) {
    where.push('active = ?')
    params.push(filters.active ? 1 : 0)
  }
  const whereSql = where.join(' AND ')
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM customers WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
  const offset = Math.max(filters.offset ?? 0, 0)
  const rows = db.prepare(`SELECT * FROM customers WHERE ${whereSql} ORDER BY name COLLATE NOCASE, id LIMIT ? OFFSET ?`).all(...(params as never[]), limit, offset) as unknown as CustomerRow[]
  const items = rows.map((row) => mapCustomerSummary(row, customerLedgerTotals(db, storeId, row.id)))
  return { items, total, q: filters.q ?? null }
}

export function getCustomerDetail(ctx: ServiceContext, id: string): CustomerDetail {
  assertPermission(ctx, 'customer.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const row = getCustomerRow(db, storeId, id)
  const totals = customerLedgerTotals(db, storeId, id)
  const base = mapCustomerSummary(row, totals)
  const canViewRx = ctx.actor.permissions.has('rx.read')

  const entryRows = db
    .prepare(
      `SELECT e.*, COALESCE((SELECT SUM(a.amount_paise) FROM allocations a WHERE a.entry_id = e.id), 0) AS allocated_paise
       FROM ledger_entries e WHERE e.store_id = ? AND e.party_type = 'customer' AND e.party_id = ?
       ORDER BY e.doc_date ASC, e.created_at ASC, e.rowid ASC`,
    )
    .all(storeId, id) as Array<{
    id: string
    entry_type: string
    doc_type: string
    doc_id: string | null
    doc_no: string | null
    doc_date: string
    amount_paise: number
    description: string | null
    created_at: string
    allocated_paise: number
  }>
  const entries: CustomerLedgerEntry[] = entryRows.map((e) => ({
    id: e.id,
    entryType: e.entry_type,
    docType: e.doc_type,
    docId: e.doc_id,
    docNo: e.doc_no,
    docDate: e.doc_date,
    amountPaise: Number(e.amount_paise),
    allocatedPaise: Number(e.allocated_paise),
    outstandingPaise: Math.max(0, Number(e.amount_paise) - Number(e.allocated_paise)),
    description: e.description,
    createdAt: e.created_at,
  }))

  const allocationRows = db
    .prepare(
      `SELECT a.id, a.payment_id, a.entry_id, a.amount_paise, a.created_at,
              p.mode, p.reference, p.status, p.business_date, p.amount_paise AS payment_amount_paise
       FROM allocations a
       JOIN payments p ON p.id = a.payment_id
       JOIN ledger_entries e ON e.id = a.entry_id
       WHERE e.store_id = ? AND e.party_type = 'customer' AND e.party_id = ?
       ORDER BY a.created_at ASC, a.rowid ASC`,
    )
    .all(storeId, id) as Array<{
    id: string
    payment_id: string
    entry_id: string
    amount_paise: number
    created_at: string
    mode: string
    reference: string | null
    status: string
    business_date: string
    payment_amount_paise: number
  }>
  const allocations: CustomerAllocationView[] = allocationRows.map((a) => ({
    id: a.id,
    paymentId: a.payment_id,
    entryId: a.entry_id,
    amountPaise: Number(a.amount_paise),
    createdAt: a.created_at,
    payment: {
      id: a.payment_id,
      mode: a.mode,
      reference: a.reference,
      status: a.status,
      businessDate: a.business_date,
      amountPaise: Number(a.payment_amount_paise),
    },
  }))

  const paymentRows = db
    .prepare(
      `SELECT id, entry_id, amount_paise, mode, reference, status, business_date, created_at
       FROM payments WHERE store_id = ? AND party_type = 'customer' AND party_id = ? ORDER BY created_at ASC, rowid ASC`,
    )
    .all(storeId, id) as Array<{ id: string; entry_id: string; amount_paise: number; mode: string; reference: string | null; status: string; business_date: string; created_at: string }>

  const saleRows = db
    .prepare(
      `SELECT id, invoice_no, business_date, sold_at, status, total_paise
       FROM sales WHERE store_id = ? AND customer_id = ? AND status = 'posted'
       ORDER BY business_date DESC, sold_at DESC, rowid DESC LIMIT 200`,
    )
    .all(storeId, id) as Array<{ id: string; invoice_no: string; business_date: string; sold_at: string; status: string; total_paise: number }>
  const itemCountRows = db
    .prepare('SELECT sale_id, COUNT(*) AS c FROM sale_lines WHERE sale_id IN (SELECT id FROM sales WHERE store_id = ? AND customer_id = ? AND status = \'posted\') GROUP BY sale_id')
    .all(storeId, id) as Array<{ sale_id: string; c: number }>
  const itemCountBySale = new Map(itemCountRows.map((r) => [r.sale_id, Number(r.c)]))
  let itemsBySale: Map<string, CustomerSaleItemView[]> = new Map()
  if (canViewRx && saleRows.length > 0) {
    const saleIds = saleRows.map((s) => s.id)
    const placeholders = saleIds.map(() => '?').join(',')
    const itemRows = db
      .prepare(
        `SELECT sl.id, sl.sale_id, sl.product_id, sl.unit_code, sl.qty_units, sl.qty_base, sl.schedule, sl.line_total_paise, p.name AS product_name
         FROM sale_lines sl JOIN products p ON p.id = sl.product_id WHERE sl.sale_id IN (${placeholders}) ORDER BY sl.sale_id, sl.line_no`,
      )
      .all(...(saleIds as never[])) as Array<{
      id: string
      sale_id: string
      product_id: string
      unit_code: string
      qty_units: number
      qty_base: number
      schedule: string | null
      line_total_paise: number
      product_name: string
    }>
    itemsBySale = new Map()
    for (const item of itemRows) {
      const list = itemsBySale.get(item.sale_id) ?? []
      list.push({
        id: item.id,
        productId: item.product_id,
        productName: item.product_name,
        unitCode: item.unit_code,
        qtyUnits: Number(item.qty_units),
        qtyBase: Number(item.qty_base),
        schedule: item.schedule,
        lineTotalPaise: Number(item.line_total_paise),
      })
      itemsBySale.set(item.sale_id, list)
    }
  }
  const sales: CustomerSaleView[] = saleRows.map((s) => ({
    id: s.id,
    invoiceNo: s.invoice_no,
    businessDate: s.business_date,
    soldAt: s.sold_at,
    status: s.status,
    totalPaise: Number(s.total_paise),
    itemCount: itemCountBySale.get(s.id) ?? 0,
    ...(canViewRx ? { items: itemsBySale.get(s.id) ?? [] } : {}),
  }))
  const salesTotalRow = db
    .prepare("SELECT COUNT(*) AS c FROM sales WHERE store_id = ? AND customer_id = ? AND status = 'posted'")
    .get(storeId, id) as { c: number }

  return {
    ...base,
    address: row.address,
    notes: canViewRx ? row.notes : null,
    rxDetailsIncluded: canViewRx,
    ledger: {
      ...totals,
      entries,
      allocations,
    },
    payments: paymentRows.map((p) => ({
      id: p.id,
      entryId: p.entry_id,
      amountPaise: Number(p.amount_paise),
      mode: p.mode,
      reference: p.reference,
      status: p.status,
      businessDate: p.business_date,
      createdAt: p.created_at,
    })),
    sales,
    salesTotal: Number(salesTotalRow.c ?? 0),
  }
}

export interface CustomerInput {
  name: string
  phone?: string | null
  gstin?: string | null
  type?: 'individual' | 'business'
  /** POS-11 customer category used by offer eligibility (e.g. senior_citizen, institution, staff). */
  customerCategory?: string | null
  state?: string | null
  address?: string | null
  creditLimitPaise?: number
  consent?: boolean
  notes?: string | null
  allowDuplicate?: boolean
}

export function createCustomer(ctx: ServiceContext, input: CustomerInput): CustomerDetail {
  assertPermission(ctx, 'customer.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const name = (input.name ?? '').trim()
  const phone = validatePhone(input.phone)
  const gstin = normalizeGstin(input.gstin)
  let stateCode = validateStateCode(input.state)
  if (gstin && !stateCode) stateCode = gstin.slice(0, 2)
  const type = input.type ?? 'individual'
  const customerCategory = normalizeCustomerCategory(input.customerCategory)
  const address = input.address?.trim() || null
  const notes = input.notes?.trim() || null
  const creditLimitPaise = input.creditLimitPaise ?? 0
  validateCustomerFields({ name, phone, gstin, type, stateCode, address, creditLimitPaise, notes })
  const duplicate = findDuplicateCustomer(db, storeId, { name, phone, gstin })
  if (duplicate && !input.allowDuplicate) {
    throw conflict('DUPLICATE_CUSTOMER', `A customer with the same ${duplicate.matchedOn} already exists: ${duplicate.name}`, {
      existingId: duplicate.id,
      existingName: duplicate.name,
      matchedOn: duplicate.matchedOn,
      hint: 'Resubmit with allowDuplicate: true only if this is genuinely a different customer.',
    })
  }
  const id = newId()
  const now = nowIso(ctx)
  db.prepare(
    `INSERT INTO customers(id, store_id, name, phone, gstin, customer_type, customer_category, state_code, address, credit_limit_paise, active, consent_reminders, notes, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  ).run(id, storeId, name, phone, gstin, type, customerCategory, stateCode, address, creditLimitPaise, input.consent ? 1 : 0, notes, now, now)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'customer.created',
    entityType: 'customer',
    entityId: id,
    after: { name, phone, gstin, type, customerCategory, stateCode, creditLimitPaise, consent: Boolean(input.consent), allowDuplicate: Boolean(input.allowDuplicate) },
    now: ctx.now(),
  })
  return getCustomerDetail(ctx, id)
}

export interface CustomerUpdateInput {
  name?: string
  phone?: string | null
  gstin?: string | null
  type?: 'individual' | 'business'
  customerCategory?: string | null
  state?: string | null
  address?: string | null
  creditLimitPaise?: number
  consent?: boolean
  notes?: string | null
  active?: boolean
  allowDuplicate?: boolean
}

export function updateCustomer(ctx: ServiceContext, id: string, input: CustomerUpdateInput): CustomerDetail {
  assertPermission(ctx, 'customer.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const before = getCustomerRow(db, storeId, id)
  const name = input.name === undefined ? before.name : input.name.trim()
  const phone = input.phone === undefined ? before.phone : validatePhone(input.phone)
  const gstin = input.gstin === undefined ? before.gstin : normalizeGstin(input.gstin)
  let stateCode = input.state === undefined ? before.state_code : validateStateCode(input.state)
  if (gstin && !stateCode) stateCode = gstin.slice(0, 2)
  const type = input.type ?? before.customer_type
  const customerCategory = input.customerCategory === undefined ? (before.customer_category ?? null) : normalizeCustomerCategory(input.customerCategory)
  const address = input.address === undefined ? before.address : input.address?.trim() || null
  const notes = input.notes === undefined ? before.notes : input.notes?.trim() || null
  const creditLimitPaise = input.creditLimitPaise === undefined ? Number(before.credit_limit_paise) : input.creditLimitPaise
  const consent = input.consent === undefined ? before.consent_reminders === 1 : input.consent
  const active = input.active === undefined ? before.active === 1 : input.active
  validateCustomerFields({ name, phone, gstin, type, stateCode, address, creditLimitPaise, notes })
  // Only changed contact identifiers can create a new duplicate; renaming an already-shared contact
  // (created with an explicit allowDuplicate override) must remain editable.
  const contactChanged = phone !== before.phone || gstin !== before.gstin
  if (contactChanged) {
    const duplicate = findDuplicateCustomer(db, storeId, { name, phone, gstin, excludeId: id })
    if (duplicate && !input.allowDuplicate) {
      throw conflict('DUPLICATE_CUSTOMER', `Another customer with the same ${duplicate.matchedOn} already exists: ${duplicate.name}`, {
        existingId: duplicate.id,
        existingName: duplicate.name,
        matchedOn: duplicate.matchedOn,
      })
    }
  }
  const now = nowIso(ctx)
  db.prepare(
    `UPDATE customers SET name = ?, phone = ?, gstin = ?, customer_type = ?, customer_category = ?, state_code = ?, address = ?, credit_limit_paise = ?, active = ?, consent_reminders = ?, notes = ?, updated_at = ?
     WHERE id = ? AND store_id = ?`,
  ).run(name, phone, gstin, type, customerCategory, stateCode, address, creditLimitPaise, active ? 1 : 0, consent ? 1 : 0, notes, now, id, storeId)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: active !== (before.active === 1) ? (active ? 'customer.restored' : 'customer.archived') : 'customer.updated',
    entityType: 'customer',
    entityId: id,
    before: { name: before.name, phone: before.phone, gstin: before.gstin, type: before.customer_type, customerCategory: before.customer_category ?? null, stateCode: before.state_code, address: before.address, creditLimitPaise: Number(before.credit_limit_paise), active: before.active === 1, consent: before.consent_reminders === 1 },
    after: { name, phone, gstin, type, customerCategory, stateCode, address, creditLimitPaise, active, consent },
    now: ctx.now(),
  })
  return getCustomerDetail(ctx, id)
}

export function archiveCustomer(ctx: ServiceContext, id: string): CustomerDetail {
  assertPermission(ctx, 'customer.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const before = getCustomerRow(db, storeId, id)
  if (before.active === 1) {
    const now = nowIso(ctx)
    db.prepare('UPDATE customers SET active = 0, updated_at = ? WHERE id = ? AND store_id = ?').run(now, id, storeId)
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'customer.archived',
      entityType: 'customer',
      entityId: id,
      before: { active: true },
      after: { active: false },
      now: ctx.now(),
    })
  }
  return getCustomerDetail(ctx, id)
}

// ---------------------------------------------------------------------------
// Customer requests (CRM-02)
// ---------------------------------------------------------------------------

export type CustomerRequestStatus = 'waiting' | 'partially_ready' | 'ready' | 'completed' | 'cancelled'

export interface CustomerRequestRow {
  id: string
  store_id: string
  customer_id: string | null
  customer_name: string | null
  customer_phone: string | null
  product_id: string
  qty_base: number
  status: CustomerRequestStatus
  source: string
  shortage_id: string | null
  reservation_id: string | null
  notes: string | null
  created_by: string
  created_at: string
  updated_at: string
  completed_sale_id: string | null
}

interface ReservationRow {
  id: string
  store_id: string
  lot_id: string
  product_id: string
  qty_base: number
  status: 'active' | 'released' | 'consumed' | 'expired'
  source_type: string
  source_id: string | null
  expires_at: string | null
  created_by: string | null
  created_at: string
  released_at: string | null
  consumed_at: string | null
}

export interface CustomerRequestReservationView {
  id: string
  lotId: string
  batchNo: string
  expiryDate: string
  qtyBase: number
  status: string
  createdAt: string
}

export interface CustomerRequestView {
  id: string
  customerId: string | null
  customerName: string | null
  customerPhone: string | null
  productId: string
  productName: string
  skuCode: string
  baseUnitLabel: string
  qtyBase: number
  status: CustomerRequestStatus
  source: string
  shortageId: string | null
  shortageStatus: string | null
  reservationId: string | null
  readyQtyBase: number
  /** Units of the request already covered by posted request-linked sales (or the linked completion sale). */
  fulfilledQtyBase: number
  /** Requested units not yet covered by a posted sale (qtyBase - fulfilledQtyBase). */
  remainingQtyBase: number
  reservations: CustomerRequestReservationView[]
  completedSaleId: string | null
  sale: { id: string; invoiceNo: string; businessDate: string; totalPaise: number; status: string } | null
  notes: string | null
  createdBy: string
  createdAt: string
  updatedAt: string
  /** Currently eligible saleable quantity for this product (not including this request's reservation). */
  availableSaleableBase: number
}

function getRequestRow(db: Db, storeId: string, id: string): CustomerRequestRow {
  const row = db.prepare('SELECT * FROM customer_requests WHERE id = ? AND store_id = ?').get(id, storeId) as CustomerRequestRow | undefined
  if (!row) throw notFound('Customer request')
  return row
}

function activeReservationsForRequest(db: Db, storeId: string, requestId: string): ReservationRow[] {
  return db
    .prepare("SELECT * FROM reservations WHERE store_id = ? AND source_type = 'customer_request' AND source_id = ? AND status = 'active' ORDER BY created_at ASC, rowid ASC")
    .all(storeId, requestId) as unknown as ReservationRow[]
}

function availableSaleableBase(db: Db, storeId: string, productId: string, bd: string): number {
  return listEligibleLots(db, storeId, productId, bd).reduce((sum, lot) => sum + lot.saleable, 0)
}

function buildCustomerRequestView(ctx: ServiceContext, row: CustomerRequestRow): CustomerRequestView {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const product = db.prepare('SELECT name, sku_code, base_unit_label FROM products WHERE id = ? AND store_id = ?').get(row.product_id, storeId) as
    | { name: string; sku_code: string; base_unit_label: string }
    | undefined
  const reservationRows = db
    .prepare(
      `SELECT r.id, r.lot_id, r.qty_base, r.status, r.created_at, l.batch_no, l.expiry_date
       FROM reservations r JOIN lots l ON l.id = r.lot_id
       WHERE r.store_id = ? AND r.source_type = 'customer_request' AND r.source_id = ?
       ORDER BY r.created_at ASC, r.rowid ASC`,
    )
    .all(storeId, row.id) as Array<{ id: string; lot_id: string; qty_base: number; status: string; created_at: string; batch_no: string; expiry_date: string }>
  const active = reservationRows.filter((r) => r.status === 'active')
  const readyQtyBase = active.reduce((sum, r) => sum + Number(r.qty_base), 0)
  // Fulfilment is derived from posted sales explicitly linked to this request (`sales.customer_request_id`),
  // plus the legacy `completed_sale_id` link when a request was completed through the manual endpoint.
  const fulfilledRow = db
    .prepare(
      `SELECT COALESCE(SUM(sl.qty_base), 0) AS qty
       FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
       WHERE s.store_id = ? AND s.status = 'posted' AND sl.product_id = ? AND (s.customer_request_id = ? OR s.id = ?)`,
    )
    .get(storeId, row.product_id, row.id, row.completed_sale_id ?? '') as { qty: number }
  const fulfilledQtyBase = Math.min(Number(row.qty_base), Number(fulfilledRow.qty ?? 0))
  const remainingQtyBase = Math.max(0, Number(row.qty_base) - fulfilledQtyBase)
  const shortage = row.shortage_id
    ? (db.prepare('SELECT id, status, qty_base FROM shortages WHERE id = ? AND store_id = ?').get(row.shortage_id, storeId) as { id: string; status: string; qty_base: number } | undefined)
    : undefined
  const sale = row.completed_sale_id
    ? (db.prepare('SELECT id, invoice_no, business_date, total_paise, status FROM sales WHERE id = ? AND store_id = ?').get(row.completed_sale_id, storeId) as
        | { id: string; invoice_no: string; business_date: string; total_paise: number; status: string }
        | undefined)
    : undefined
  return {
    id: row.id,
    customerId: row.customer_id,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    productId: row.product_id,
    productName: product?.name ?? '',
    skuCode: product?.sku_code ?? '',
    baseUnitLabel: product?.base_unit_label ?? '',
    qtyBase: Number(row.qty_base),
    status: row.status,
    source: row.source,
    shortageId: row.shortage_id,
    shortageStatus: shortage?.status ?? null,
    reservationId: row.reservation_id,
    readyQtyBase,
    fulfilledQtyBase,
    remainingQtyBase,
    reservations: reservationRows.map((r) => ({
      id: r.id,
      lotId: r.lot_id,
      batchNo: r.batch_no,
      expiryDate: r.expiry_date,
      qtyBase: Number(r.qty_base),
      status: r.status,
      createdAt: r.created_at,
    })),
    completedSaleId: row.completed_sale_id,
    sale: sale ? { id: sale.id, invoiceNo: sale.invoice_no, businessDate: sale.business_date, totalPaise: Number(sale.total_paise), status: sale.status } : null,
    notes: row.notes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    availableSaleableBase: availableSaleableBase(db, storeId, row.product_id, bd),
  }
}

export function getCustomerRequest(ctx: ServiceContext, id: string): CustomerRequestView {
  assertAnyPermission(ctx, ['customer.read', 'customer.manage', 'shortage.manage', 'reorder.manage'])
  // Sweep-on-read: elapsed holds are expired (and the request state downgraded) before the view is built.
  expireStaleReservations(ctx)
  return buildCustomerRequestView(ctx, getRequestRow(ctx.db, ctx.actor.storeId, id))
}

export interface CustomerRequestFilters {
  status?: string
  productId?: string
  customerId?: string
  q?: string
  limit?: number
  offset?: number
}

export function listCustomerRequests(ctx: ServiceContext, filters: CustomerRequestFilters = {}): { items: CustomerRequestView[]; total: number } {
  assertAnyPermission(ctx, ['customer.read', 'customer.manage', 'shortage.manage', 'reorder.manage'])
  expireStaleReservations(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const where: string[] = ['cr.store_id = ?']
  const params: unknown[] = [storeId]
  if (filters.status) {
    if (!['waiting', 'partially_ready', 'ready', 'completed', 'cancelled'].includes(filters.status)) throw badRequest('INVALID_STATUS_FILTER', 'Unknown customer request status filter')
    where.push('cr.status = ?')
    params.push(filters.status)
  }
  if (filters.productId) {
    where.push('cr.product_id = ?')
    params.push(filters.productId)
  }
  if (filters.customerId) {
    where.push('cr.customer_id = ?')
    params.push(filters.customerId)
  }
  if (filters.q) {
    const like = `%${filters.q}%`
    where.push("(COALESCE(cr.customer_name, '') LIKE ? OR COALESCE(cr.customer_phone, '') LIKE ? OR COALESCE(p.name, '') LIKE ?)")
    params.push(like, like, like)
  }
  const whereSql = where.join(' AND ')
  const total = (
    db
      .prepare(`SELECT COUNT(*) AS c FROM customer_requests cr JOIN products p ON p.id = cr.product_id WHERE ${whereSql}`)
      .get(...(params as never[])) as { c: number }
  ).c
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
  const offset = Math.max(filters.offset ?? 0, 0)
  const rows = db
    .prepare(`SELECT cr.* FROM customer_requests cr JOIN products p ON p.id = cr.product_id WHERE ${whereSql} ORDER BY cr.created_at DESC, cr.rowid DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as CustomerRequestRow[]
  return { items: rows.map((row) => buildCustomerRequestView(ctx, row)), total }
}

export interface CreateCustomerRequestInput {
  customerId?: string | null
  customerName?: string | null
  customerPhone?: string | null
  productId: string
  qtyBase: number
  source?: string
  notes?: string | null
  /** Default true: create a linked open shortage row so the request appears in the reorder book. */
  createShortage?: boolean
}

export function createCustomerRequest(ctx: ServiceContext, input: CreateCustomerRequestInput): CustomerRequestView {
  assertAnyPermission(ctx, ['customer.manage', 'shortage.manage'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const product = getProduct(db, storeId, input.productId)
  if (product.status !== 'active') throw conflict('PRODUCT_ARCHIVED', 'Archived products cannot be requested')
  if (!Number.isInteger(input.qtyBase) || input.qtyBase <= 0) throw badRequest('INVALID_QUANTITY', 'Request quantity must be a positive whole number of base units')
  let customerId: string | null = null
  let customerName: string | null = input.customerName?.trim() || null
  let customerPhone: string | null = validatePhone(input.customerPhone)
  if (input.customerId) {
    const customer = getCustomerRow(db, storeId, input.customerId)
    customerId = customer.id
    if (!customerName) customerName = customer.name
    if (!customerPhone) customerPhone = customer.phone
  }
  const source = (input.source ?? 'counter').trim() || 'counter'
  if (source.length > 40) throw badRequest('VALIDATION_ERROR', 'source must be at most 40 characters')
  const now = nowIso(ctx)
  const id = newId()
  db.prepare(
    `INSERT INTO customer_requests(id, store_id, customer_id, customer_name, customer_phone, product_id, qty_base, status, source, shortage_id, reservation_id, notes, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, NULL, NULL, ?, ?, ?, ?)`,
  ).run(id, storeId, customerId, customerName, customerPhone, input.productId, input.qtyBase, source, input.notes ?? null, ctx.actor.userId, now, now)
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'customer_request.created',
    entityType: 'customer_request',
    entityId: id,
    after: { customerId, customerName, customerPhone, productId: input.productId, qtyBase: input.qtyBase, status: 'waiting', source },
    now: ctx.now(),
  })
  if (input.createShortage !== false) {
    // createShortage validates access, links back to this request and audits shortage.created.
    createShortage(ctx, {
      productId: input.productId,
      qtyBase: input.qtyBase,
      reason: 'customer_request',
      source: source === 'lookup' ? 'lookup' : 'manual',
      customerRequestId: id,
      notes: input.notes ?? null,
    })
  }
  return buildCustomerRequestView(ctx, getRequestRow(db, storeId, id))
}

/** Release every active reservation for this request back to saleable. Only this request's rows. */
function releaseRequestReservations(ctx: ServiceContext, request: CustomerRequestRow, now: Date): number {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const reservations = activeReservationsForRequest(db, storeId, request.id)
  let released = 0
  for (const reservation of reservations) {
    moveStockState(db, {
      storeId,
      lotId: reservation.lot_id,
      productId: reservation.product_id,
      type: 'reservation_release',
      from: 'reserved',
      to: 'saleable',
      qtyBase: Number(reservation.qty_base),
      sourceType: 'customer_request',
      sourceId: request.id,
      reason: `Customer request ${request.id} cancelled/released`,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
    })
    db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(now.toISOString(), reservation.id)
    released += Number(reservation.qty_base)
  }
  return released
}

/**
 * Replace this request's active reservations with a fresh FEFO reservation of `qty`.
 * Reserves saleable -> reserved and writes one reservation row per lot. `qty` must be 0..request qty.
 */
function setRequestReservation(
  ctx: ServiceContext,
  request: CustomerRequestRow,
  qty: number,
  now: Date,
  expiresAt: string | null = null,
): { reservationIds: string[]; reservedQty: number } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  if (qty < 0 || qty > Number(request.qty_base)) throw badRequest('INVALID_READY_QTY', 'Ready quantity must be between 0 and the requested quantity')
  releaseRequestReservations(ctx, request, now)
  if (qty === 0) {
    db.prepare('UPDATE customer_requests SET reservation_id = NULL, updated_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), request.id, storeId)
    return { reservationIds: [], reservedQty: 0 }
  }
  const lots = listEligibleLots(db, storeId, request.product_id, bd)
  const available = lots.reduce((sum, lot) => sum + lot.saleable, 0)
  if (available < qty) {
    // Restore nothing: this function is called inside a transaction, so throwing rolls back the release.
    throw conflict('INSUFFICIENT_STOCK', `Only ${available} eligible saleable base units are available for this product`, {
      productId: request.product_id,
      available,
      requested: qty,
    })
  }
  let remaining = qty
  const reservationIds: string[] = []
  for (const lot of lots) {
    if (remaining <= 0) break
    const take = Math.min(remaining, lot.saleable)
    if (take <= 0) continue
    const reservationId = newId()
    moveStockState(db, {
      storeId,
      lotId: lot.id,
      productId: request.product_id,
      type: 'reservation',
      from: 'saleable',
      to: 'reserved',
      qtyBase: take,
      sourceType: 'customer_request',
      sourceId: request.id,
      reason: `Reserved for customer request ${request.id}`,
      actorUserId: ctx.actor.userId,
      businessDate: bd,
      now,
    })
    db.prepare(
      `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', 'customer_request', ?, ?, ?, ?)`,
    ).run(reservationId, storeId, lot.id, request.product_id, take, request.id, expiresAt, ctx.actor.userId, now.toISOString())
    reservationIds.push(reservationId)
    remaining -= take
  }
  db.prepare('UPDATE customer_requests SET reservation_id = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(reservationIds[0] ?? null, now.toISOString(), request.id, storeId)
  return { reservationIds, reservedQty: qty }
}

/**
 * Close reservation rows when a request is completed through the manual endpoint.
 *
 * With consume-on-sale, a request-linked invoice has already consumed its reserved units inside
 * the sale transaction (reservations are marked consumed with consumed_sale_id and the ledger
 * outflow came from the reserved state). In that case any still-active hold belongs to the
 * unfulfilled remainder and is released back to saleable rather than consumed a second time.
 * For legacy/fixture sales that moved units out of the reserved state without reservation
 * bookkeeping (no consumed rows for this sale), the original rule applies: consume up to the
 * sold quantity and release the excess. A sale billed entirely from saleable stock never touched
 * the holds, so all active holds are released.
 */
function consumeRequestReservations(
  ctx: ServiceContext,
  request: CustomerRequestRow,
  saleId: string,
  soldQtyBase: number,
  now: Date,
): { releasedQtyBase: number; consumedQtyBase: number; mode: 'sale_consumed' | 'legacy_reserved' | 'release_all' } {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const nowStr = now.toISOString()
  const reservations = activeReservationsForRequest(db, storeId, request.id)
  const releaseAll = (): number => {
    let released = 0
    for (const reservation of reservations) {
      moveStockState(db, {
        storeId,
        lotId: reservation.lot_id,
        productId: reservation.product_id,
        type: 'reservation_release',
        from: 'reserved',
        to: 'saleable',
        qtyBase: Number(reservation.qty_base),
        sourceType: 'customer_request',
        sourceId: request.id,
        reason: `Reservation released on completion of customer request ${request.id}`,
        actorUserId: ctx.actor.userId,
        businessDate: bd,
        now,
      })
      db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(nowStr, reservation.id)
      released += Number(reservation.qty_base)
    }
    return released
  }

  const alreadyConsumed = Number(
    (
      db
        .prepare("SELECT COALESCE(SUM(qty_base), 0) AS q FROM reservations WHERE store_id = ? AND source_type = 'customer_request' AND source_id = ? AND status = 'consumed' AND consumed_sale_id = ?")
        .get(storeId, request.id, saleId) as { q: number }
    ).q,
  )
  if (alreadyConsumed > 0) {
    const releasedQtyBase = releaseAll()
    return { releasedQtyBase, consumedQtyBase: alreadyConsumed, mode: 'sale_consumed' }
  }

  const reservedMoved = Number(
    (
      db
        .prepare("SELECT COALESCE(SUM(-qty_delta), 0) AS q FROM stock_movements WHERE store_id = ? AND source_type = 'sale' AND source_id = ? AND state = 'reserved'")
        .get(storeId, saleId) as { q: number }
    ).q,
  )
  if (reservedMoved > 0) {
    const reserved = reservations.reduce((sum, r) => sum + Number(r.qty_base), 0)
    let excess = Math.max(0, reserved - soldQtyBase)
    let releasedQtyBase = 0
    for (const reservation of [...reservations].reverse()) {
      if (excess <= 0) {
        db.prepare("UPDATE reservations SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'active'").run(nowStr, reservation.id)
        continue
      }
      const resQty = Number(reservation.qty_base)
      const releaseQty = Math.min(resQty, excess)
      moveStockState(db, {
        storeId,
        lotId: reservation.lot_id,
        productId: reservation.product_id,
        type: 'reservation_release',
        from: 'reserved',
        to: 'saleable',
        qtyBase: releaseQty,
        sourceType: 'customer_request',
        sourceId: request.id,
        reason: `Excess reservation released on completion of customer request ${request.id}`,
        actorUserId: ctx.actor.userId,
        businessDate: bd,
        now,
      })
      excess -= releaseQty
      releasedQtyBase += releaseQty
      if (releaseQty === resQty) {
        db.prepare("UPDATE reservations SET status = 'released', released_at = ? WHERE id = ? AND status = 'active'").run(nowStr, reservation.id)
      } else {
        // Partial release: shrink the active row and record the released part as its own closed row.
        const remainingQty = resQty - releaseQty
        db.prepare('UPDATE reservations SET qty_base = ? WHERE id = ?').run(remainingQty, reservation.id)
        db.prepare(
          `INSERT INTO reservations(id, store_id, lot_id, product_id, qty_base, status, source_type, source_id, expires_at, created_by, created_at, released_at)
           VALUES (?, ?, ?, ?, ?, 'released', 'customer_request', ?, NULL, ?, ?, ?)`,
        ).run(newId(), storeId, reservation.lot_id, reservation.product_id, releaseQty, request.id, ctx.actor.userId, nowStr, nowStr)
        db.prepare("UPDATE reservations SET status = 'consumed', consumed_at = ? WHERE id = ? AND status = 'active'").run(nowStr, reservation.id)
      }
    }
    return { releasedQtyBase, consumedQtyBase: Math.max(0, reserved - releasedQtyBase), mode: 'legacy_reserved' }
  }

  // The sale did not take reserved stock: release the holds instead of pretending they were consumed.
  const releasedQtyBase = releaseAll()
  return { releasedQtyBase, consumedQtyBase: 0, mode: 'release_all' }
}

/**
 * Reconcile a linked customer request after a sale posts (consume-on-sale, CRM-02).
 *
 * Runs inside the sale transaction. Fulfilment is the sum of product base qty on posted sales
 * linked to the request (`sales.customer_request_id`), so partial sales accumulate and a retry
 * cannot double count. States: completed when fulfilled >= requested qty (completed_sale_id is
 * the sale that reached it); otherwise ready/partially_ready when active holds remain, or waiting
 * when nothing is held. A completed request fulfils its linked shortage. Emits
 * `customer_request.completed` or `customer_request.reservation_consumed` audit rows.
 */
export function reconcileCustomerRequestAfterSale(
  ctx: ServiceContext,
  input: { requestId: string; saleId: string; now?: Date },
): {
  requestId: string
  fromStatus: CustomerRequestStatus
  toStatus: CustomerRequestStatus
  fulfilledQtyBase: number
  remainingQtyBase: number
  readyQtyBase: number
  completed: boolean
  shortageFulfilled: boolean
} {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = input.now ?? ctx.now()
  const nowStr = now.toISOString()
  const request = getRequestRow(db, storeId, input.requestId)
  if (request.status === 'cancelled') throw conflict('REQUEST_CANCELLED', 'Cancelled customer requests cannot be linked to a sale', { requestId: request.id })
  if (request.status === 'completed') {
    if (request.completed_sale_id === input.saleId) {
      return { requestId: request.id, fromStatus: request.status, toStatus: request.status, fulfilledQtyBase: Number(request.qty_base), remainingQtyBase: 0, readyQtyBase: 0, completed: true, shortageFulfilled: false }
    }
    throw conflict('REQUEST_ALREADY_COMPLETED', 'This customer request is already completed', { requestId: request.id, completedSaleId: request.completed_sale_id })
  }
  const qtyBase = Number(request.qty_base)
  const soldRow = db
    .prepare(
      `SELECT COALESCE(SUM(sl.qty_base), 0) AS qty FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
       WHERE s.store_id = ? AND s.status = 'posted' AND s.customer_request_id = ? AND sl.product_id = ?`,
    )
    .get(storeId, request.id, request.product_id) as { qty: number }
  const soldQtyBase = Number(soldRow.qty ?? 0)
  const fulfilledQtyBase = Math.min(qtyBase, soldQtyBase)
  const remainingQtyBase = Math.max(0, qtyBase - fulfilledQtyBase)
  const active = activeReservationsForRequest(db, storeId, request.id)
  const readyQtyBase = active.reduce((sum, r) => sum + Number(r.qty_base), 0)
  const nextStatus: CustomerRequestStatus =
    soldQtyBase >= qtyBase ? 'completed' : readyQtyBase >= qtyBase ? 'ready' : readyQtyBase > 0 ? 'partially_ready' : 'waiting'
  const completedSaleId = nextStatus === 'completed' ? input.saleId : request.completed_sale_id
  const nextReservationId = active[0]?.id ?? null
  db.prepare('UPDATE customer_requests SET status = ?, reservation_id = ?, completed_sale_id = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(
    nextStatus,
    nextReservationId,
    completedSaleId,
    nowStr,
    request.id,
    storeId,
  )
  let shortageFulfilled = false
  if (nextStatus === 'completed' && request.shortage_id) {
    const shortage = db.prepare('SELECT id, status FROM shortages WHERE id = ? AND store_id = ?').get(request.shortage_id, storeId) as { id: string; status: string } | undefined
    if (shortage && ['open', 'ordered'].includes(shortage.status)) {
      db.prepare("UPDATE shortages SET status = 'fulfilled', updated_at = ? WHERE id = ? AND store_id = ?").run(nowStr, shortage.id, storeId)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'shortage.fulfilled',
        entityType: 'shortage',
        entityId: shortage.id,
        before: { status: shortage.status },
        after: { status: 'fulfilled', customerRequestId: request.id, saleId: input.saleId },
        now,
      })
      shortageFulfilled = true
    }
  }
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: nextStatus === 'completed' ? 'customer_request.completed' : 'customer_request.reservation_consumed',
    entityType: 'customer_request',
    entityId: request.id,
    before: { status: request.status, reservationId: request.reservation_id, completedSaleId: request.completed_sale_id },
    after: {
      status: nextStatus,
      reservationId: nextReservationId,
      completedSaleId,
      saleId: input.saleId,
      soldQtyBase,
      fulfilledQtyBase,
      remainingQtyBase,
      readyQtyBase,
      linkedBy: 'sale',
    },
    now,
  })
  return { requestId: request.id, fromStatus: request.status, toStatus: nextStatus, fulfilledQtyBase, remainingQtyBase, readyQtyBase, completed: nextStatus === 'completed', shortageFulfilled }
}

export function completeCustomerRequest(ctx: ServiceContext, id: string, input: { saleId: string }): CustomerRequestView & { duplicate?: boolean } {
  assertAnyPermission(ctx, ['customer.manage', 'shortage.manage', 'sale.create'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  // Expire elapsed holds first so completion reconciles the current reservation rows.
  expireStaleReservations(ctx)
  if (!input.saleId || typeof input.saleId !== 'string') throw badRequest('SALE_REQUIRED', 'A posted saleId is required to complete a customer request')
  const row = getRequestRow(db, storeId, id)
  if (row.status === 'cancelled') throw conflict('REQUEST_CANCELLED', 'Cancelled customer requests cannot be completed', { status: row.status })
  if (row.status === 'completed') {
    if (row.completed_sale_id === input.saleId) return { ...buildCustomerRequestView(ctx, row), duplicate: true }
    throw conflict('ALREADY_COMPLETED', 'This customer request is already completed with a different sale', { completedSaleId: row.completed_sale_id })
  }
  const sale = db.prepare('SELECT id, status, customer_id, invoice_no FROM sales WHERE id = ? AND store_id = ?').get(input.saleId, storeId) as
    | { id: string; status: string; customer_id: string | null; invoice_no: string }
    | undefined
  if (!sale) throw notFound('Sale')
  if (sale.status !== 'posted') throw conflict('SALE_NOT_POSTED', 'Only a posted sale can complete a customer request', { status: sale.status })
  if (row.customer_id && sale.customer_id !== row.customer_id) {
    throw conflict('SALE_CUSTOMER_MISMATCH', 'The sale belongs to a different customer than this request', { requestCustomerId: row.customer_id, saleCustomerId: sale.customer_id })
  }
  const soldRow = db
    .prepare('SELECT COALESCE(SUM(qty_base), 0) AS qty FROM sale_lines WHERE sale_id = ? AND product_id = ?')
    .get(sale.id, row.product_id) as { qty: number }
  const soldQty = Number(soldRow.qty ?? 0)
  if (soldQty <= 0) throw conflict('SALE_PRODUCT_MISMATCH', 'The sale does not contain the requested product', { productId: row.product_id, saleId: sale.id })

  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const reservationClose = consumeRequestReservations(ctx, row, sale.id, soldQty, nowDate)
  db.prepare("UPDATE customer_requests SET status = 'completed', completed_sale_id = ?, updated_at = ? WHERE id = ? AND store_id = ?").run(sale.id, now, id, storeId)
  if (row.shortage_id) {
    const shortage = db.prepare('SELECT id, status FROM shortages WHERE id = ? AND store_id = ?').get(row.shortage_id, storeId) as { id: string; status: string } | undefined
    if (shortage && ['open', 'ordered'].includes(shortage.status)) {
      db.prepare("UPDATE shortages SET status = 'fulfilled', updated_at = ? WHERE id = ? AND store_id = ?").run(now, shortage.id, storeId)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'shortage.fulfilled',
        entityType: 'shortage',
        entityId: shortage.id,
        before: { status: shortage.status },
        after: { status: 'fulfilled', customerRequestId: id, saleId: sale.id },
        now: nowDate,
      })
    }
  }
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'customer_request.completed',
    entityType: 'customer_request',
    entityId: id,
    before: { status: row.status },
    after: {
      status: 'completed',
      completedSaleId: sale.id,
      invoiceNo: sale.invoice_no,
      soldQtyBase: soldQty,
      reservationMode: reservationClose.mode,
      consumedQtyBase: reservationClose.consumedQtyBase,
      releasedQtyBase: reservationClose.releasedQtyBase,
    },
    now: nowDate,
  })
  return buildCustomerRequestView(ctx, getRequestRow(db, storeId, id))
}

export function cancelCustomerRequest(ctx: ServiceContext, id: string, input: { reason?: string | null } = {}): CustomerRequestView & { duplicate?: boolean } {
  assertAnyPermission(ctx, ['customer.manage', 'shortage.manage'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  expireStaleReservations(ctx)
  const row = getRequestRow(db, storeId, id)
  if (row.status === 'cancelled') return { ...buildCustomerRequestView(ctx, row), duplicate: true }
  if (row.status === 'completed') throw conflict('REQUEST_COMPLETED', 'Completed customer requests cannot be cancelled', { completedSaleId: row.completed_sale_id })
  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const released = releaseRequestReservations(ctx, row, nowDate)
  db.prepare("UPDATE customer_requests SET status = 'cancelled', reservation_id = NULL, updated_at = ? WHERE id = ? AND store_id = ?").run(now, id, storeId)
  if (row.shortage_id) {
    const shortage = db.prepare('SELECT id, status FROM shortages WHERE id = ? AND store_id = ?').get(row.shortage_id, storeId) as { id: string; status: string } | undefined
    if (shortage && ['open', 'ordered'].includes(shortage.status)) {
      db.prepare("UPDATE shortages SET status = 'cancelled', updated_at = ? WHERE id = ? AND store_id = ?").run(now, shortage.id, storeId)
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'shortage.cancelled',
        entityType: 'shortage',
        entityId: shortage.id,
        reason: input.reason ?? 'customer_request_cancelled',
        before: { status: shortage.status },
        after: { status: 'cancelled', customerRequestId: id },
        now: nowDate,
      })
    }
  }
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'customer_request.cancelled',
    entityType: 'customer_request',
    entityId: id,
    reason: input.reason ?? null,
    before: { status: row.status, reservedQtyBase: released },
    after: { status: 'cancelled', releasedToSaleable: released },
    now: nowDate,
  })
  return buildCustomerRequestView(ctx, getRequestRow(db, storeId, id))
}

export interface UpdateCustomerRequestInput {
  status?: CustomerRequestStatus
  readyQtyBase?: number
  /** Optional hold expiry for the reserved units (ISO timestamp; omitted/null = no expiry). */
  expiresAt?: string | null
  notes?: string | null
  customerName?: string | null
  customerPhone?: string | null
  saleId?: string
  reason?: string | null
}

export function updateCustomerRequest(ctx: ServiceContext, id: string, input: UpdateCustomerRequestInput): CustomerRequestView & { duplicate?: boolean } {
  assertAnyPermission(ctx, ['customer.manage', 'shortage.manage'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  // Expire elapsed holds before recomputing readiness/reservations from current active rows.
  expireStaleReservations(ctx)
  const row = getRequestRow(db, storeId, id)
  if (row.status === 'completed' || row.status === 'cancelled') {
    throw conflict('REQUEST_CLOSED', `A ${row.status} customer request cannot be edited`, { status: row.status })
  }
  if (input.status && !['waiting', 'partially_ready', 'ready', 'completed', 'cancelled'].includes(input.status)) {
    throw badRequest('INVALID_STATUS', 'Unknown customer request status')
  }
  if (input.status === 'completed') {
    if (!input.saleId) throw badRequest('SALE_REQUIRED', 'saleId is required to complete a customer request')
    return completeCustomerRequest(ctx, id, { saleId: input.saleId })
  }
  if (input.status === 'cancelled') return cancelCustomerRequest(ctx, id, { reason: input.reason ?? null })

  const nowDate = ctx.now()
  const now = nowDate.toISOString()
  const requestedQty = Number(row.qty_base)
  const oldReserved = activeReservationsForRequest(db, storeId, id).reduce((sum, r) => sum + Number(r.qty_base), 0)
  const explicitReady = input.readyQtyBase !== undefined
  // Setting/clearing an expiry on an existing hold re-reserves it with the new deadline.
  const expiringHolds = input.expiresAt !== undefined && oldReserved > 0
  let expiresAtIso: string | null = null
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== '') {
    const parsed = new Date(String(input.expiresAt))
    if (Number.isNaN(parsed.getTime())) throw badRequest('VALIDATION_ERROR', 'expiresAt must be an ISO date/time')
    expiresAtIso = parsed.toISOString()
    if (expiresAtIso <= nowDate.toISOString()) {
      throw badRequest('INVALID_EXPIRY', 'expiresAt must be in the future so the hold is not immediately stale', { expiresAt: expiresAtIso, now: nowDate.toISOString() })
    }
  } else if (input.expiresAt === undefined) {
    // Re-reserving a ready request (e.g. quantity edit or status touch) must not
    // silently drop an existing hold deadline. Only an explicit expiresAt value
    // (including null) changes the deadline.
    const existingExpiries = activeReservationsForRequest(db, storeId, id)
      .map((r) => r.expires_at)
      .filter((value): value is string => Boolean(value))
      .sort()
    if (existingExpiries.length > 0) expiresAtIso = existingExpiries[0]
  }
  const wantsReady = input.status === 'partially_ready' || input.status === 'ready' || explicitReady || expiringHolds
  const wantsWaiting = input.status === 'waiting'
  let nextStatus: CustomerRequestStatus = input.status ?? row.status
  let released = 0
  let reservedQty = oldReserved

  if (input.readyQtyBase !== undefined) {
    if (!Number.isInteger(input.readyQtyBase) || input.readyQtyBase < 0) throw badRequest('INVALID_READY_QTY', 'readyQtyBase must be a non-negative whole number of base units')
    if (input.readyQtyBase > requestedQty) throw badRequest('READY_QTY_EXCEEDS_REQUEST', `readyQtyBase cannot exceed the requested quantity of ${requestedQty}`)
  }

  if (wantsWaiting && !explicitReady) {
    released = releaseRequestReservations(ctx, row, nowDate)
    reservedQty = 0
    nextStatus = 'waiting'
  } else if (wantsReady) {
    let desired: number
    const expiryOnlyUpdate = input.expiresAt !== undefined && input.readyQtyBase === undefined && input.status === undefined && oldReserved > 0
    if (input.readyQtyBase !== undefined) desired = input.readyQtyBase
    else if (input.status === 'ready') desired = requestedQty
    else if (expiryOnlyUpdate) desired = oldReserved
    else {
      const available = availableSaleableBase(db, storeId, row.product_id, businessDate(ctx))
      // Current reservation units are released and re-reserved, so both newly available stock and
      // the existing reservation count towards the quantity that can be made ready.
      desired = Math.min(requestedQty, available + oldReserved)
    }
    if (desired === 0) {
      if (input.status === 'ready') throw conflict('INSUFFICIENT_STOCK', 'No eligible saleable stock is available to mark this request ready', { productId: row.product_id })
      released = releaseRequestReservations(ctx, row, nowDate)
      reservedQty = 0
      nextStatus = 'waiting'
    } else {
      const result = setRequestReservation(ctx, row, desired, nowDate, expiresAtIso)
      reservedQty = result.reservedQty
      if (input.status === 'ready' && desired < requestedQty) {
        throw conflict('READY_QTY_MISMATCH', 'A fully ready request must reserve the full requested quantity', { readyQtyBase: desired, qtyBase: requestedQty })
      }
      nextStatus = desired >= requestedQty ? 'ready' : 'partially_ready'
    }
  }

  // Apply optional metadata edits.
  const now2 = nowIso(ctx)
  db.prepare('UPDATE customer_requests SET status = ?, notes = ?, customer_name = ?, customer_phone = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(
    nextStatus,
    input.notes === undefined ? row.notes : input.notes,
    input.customerName === undefined ? row.customer_name : input.customerName?.trim() || null,
    input.customerPhone === undefined ? row.customer_phone : validatePhone(input.customerPhone),
    now2,
    id,
    storeId,
  )
  writeAudit(db, {
    storeId,
    actorUserId: ctx.actor.userId,
    action: 'customer_request.updated',
    entityType: 'customer_request',
    entityId: id,
    before: { status: row.status, reservedQtyBase: oldReserved, notes: row.notes },
    after: { status: nextStatus, reservedQtyBase: reservedQty, releasedToSaleable: released, notes: input.notes === undefined ? row.notes : input.notes },
    now: nowDate,
  })
  return buildCustomerRequestView(ctx, getRequestRow(db, storeId, id))
}
