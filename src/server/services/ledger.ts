/**
 * Party ledgers, bill-wise allocations and payments/receipts (FIN-02 / FIN-03).
 *
 * Ledger model (append-only `ledger_entries`):
 *  - positive `amount_paise` = a bill/charge (customer invoice, supplier purchase,
 *    opening balance): the party owes the store / the store owes the supplier.
 *  - negative `amount_paise` = a payment received/made or a credit note.
 *  - `allocations` links a payment (whose negative ledger entry is
 *    `payments.entry_id`) to one or more positive bills. A bill's outstanding is
 *    `amount - allocated`; a payment's unapplied amount is
 *    `payment.amount - allocated`. Credit notes are not allocated and reduce the
 *    party balance as unapplied credits.
 *  - `totalBalancePaise` = SUM(ledger_entries.amount_paise) = total outstanding
 *    bills - total unapplied payments/credits. `reconciles` proves the identity.
 *
 * Every write runs under `BEGIN IMMEDIATE` (via withImmediate /
 * withIdempotentOperation) and validates after acquiring the lock.
 */
import type { Db } from '../db'
import { newId, withIdempotentOperation, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { daysBetween, isIsoDate } from '../../shared/dates'
import { roundHalfUp } from '../../shared/money'
import { writeAudit } from '../audit'
import { assertAnyPermission, getShiftRow, resolveOpenShift } from './finance'

export type PartyType = 'customer' | 'supplier'
export const PAYMENT_MODES = ['cash', 'upi', 'card', 'bank', 'adjustment'] as const
export type PaymentMode = (typeof PAYMENT_MODES)[number]

/* ------------------------------------------------------------------ */
/* small local query helpers                                           */
/* ------------------------------------------------------------------ */

function all<T>(db: Db, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as unknown as T[]
}

function one<T>(db: Db, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as unknown as T | undefined
}

function run(db: Db, sql: string, ...params: unknown[]): number {
  return Number(db.prepare(sql).run(...(params as never[])).changes ?? 0)
}

function num(value: unknown): number {
  return Number(value ?? 0)
}

function page(input: { limit?: number; offset?: number }, defaultLimit = 50, max = 200): { limit: number; offset: number } {
  const rawLimit = Number(input.limit ?? defaultLimit)
  const rawOffset = Number(input.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), max) : defaultLimit
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  return { limit, offset }
}

function assertPartyType(value: string): asserts value is PartyType {
  if (value !== 'customer' && value !== 'supplier') throw badRequest('VALIDATION_ERROR', 'partyType must be customer or supplier')
}

function assertPaymentMode(value: string): asserts value is PaymentMode {
  if (!(PAYMENT_MODES as readonly string[]).includes(value)) {
    throw badRequest('VALIDATION_ERROR', `mode must be one of: ${PAYMENT_MODES.join(', ')}`)
  }
}

/* ------------------------------------------------------------------ */
/* rows                                                                */
/* ------------------------------------------------------------------ */

interface LedgerEntryRow {
  id: string
  store_id: string
  party_type: PartyType
  party_id: string
  entry_type: string
  doc_type: string
  doc_id: string | null
  doc_no: string | null
  doc_date: string
  amount_paise: number
  description: string | null
  created_by: string | null
  created_at: string
}

export interface PaymentRow {
  id: string
  store_id: string
  party_type: PartyType
  party_id: string
  entry_id: string
  amount_paise: number
  mode: PaymentMode
  reference: string | null
  status: 'pending' | 'confirmed' | 'failed'
  business_date: string
  shift_id: string | null
  created_by: string
  created_at: string
}

interface AllocationRow {
  id: string
  payment_id: string
  entry_id: string
  amount_paise: number
  created_at: string
}

interface AllocationJoinRow extends AllocationRow {
  mode: PaymentMode
  reference: string | null
  payment_business_date: string
  payment_entry_id: string
  payment_status: string
  shift_id: string | null
}

interface PartyInfo {
  partyType: PartyType
  id: string
  name: string
  gstin: string | null
  phone: string | null
  stateCode: string | null
  creditLimitPaise: number | null
  paymentTermsDays: number | null
  active: boolean
}

export function getParty(db: Db, storeId: string, partyType: PartyType, partyId: string): PartyInfo {
  assertPartyType(partyType)
  if (partyType === 'customer') {
    const row = one<{
      id: string
      name: string
      gstin: string | null
      phone: string | null
      state_code: string | null
      credit_limit_paise: number
      active: number
    }>(db, 'SELECT id, name, gstin, phone, state_code, credit_limit_paise, active FROM customers WHERE id = ? AND store_id = ?', partyId, storeId)
    if (!row) throw notFound('Customer')
    return {
      partyType,
      id: row.id,
      name: row.name,
      gstin: row.gstin,
      phone: row.phone,
      stateCode: row.state_code,
      creditLimitPaise: Number(row.credit_limit_paise),
      paymentTermsDays: null,
      active: Boolean(row.active),
    }
  }
  const row = one<{
    id: string
    name: string
    gstin: string | null
    phone: string | null
    state_code: string | null
    credit_limit_paise: number
    payment_terms_days: number
    active: number
  }>(
    db,
    'SELECT id, name, gstin, phone, state_code, credit_limit_paise, payment_terms_days, active FROM suppliers WHERE id = ? AND store_id = ?',
    partyId,
    storeId,
  )
  if (!row) throw notFound('Supplier')
  return {
    partyType,
    id: row.id,
    name: row.name,
    gstin: row.gstin,
    phone: row.phone,
    stateCode: row.state_code,
    creditLimitPaise: Number(row.credit_limit_paise),
    paymentTermsDays: Number(row.payment_terms_days),
    active: Boolean(row.active),
  }
}

/* ------------------------------------------------------------------ */
/* shared calculators                                                  */
/* ------------------------------------------------------------------ */

interface OutstandingEntry {
  id: string
  docDate: string
  createdAt: string
  amountPaise: number
  allocatedPaise: number
  outstandingPaise: number
}

/** Positive ledger entries for a party with their current outstanding, oldest first. Optionally only bills dated on/before `billDateMax`. */
function outstandingEntries(db: Db, storeId: string, partyType: PartyType, partyId: string, billDateMax?: string): OutstandingEntry[] {
  const rows = all<{ id: string; doc_date: string; created_at: string; amount_paise: number; allocated: number }>(
    db,
    `SELECT e.id AS id, e.doc_date AS doc_date, e.created_at AS created_at, e.amount_paise AS amount_paise,
            COALESCE((SELECT SUM(a.amount_paise) FROM allocations a WHERE a.entry_id = e.id), 0) AS allocated
     FROM ledger_entries e
     WHERE e.store_id = ? AND e.party_type = ? AND e.party_id = ? AND e.amount_paise > 0${billDateMax ? ' AND e.doc_date <= ?' : ''}
     ORDER BY e.doc_date ASC, e.created_at ASC, e.id ASC`,
    ...(billDateMax ? [storeId, partyType, partyId, billDateMax] : [storeId, partyType, partyId]),
  )
  return rows.map((r) => {
    const amount = Number(r.amount_paise)
    const allocated = Number(r.allocated)
    return {
      id: r.id,
      docDate: r.doc_date,
      createdAt: r.created_at,
      amountPaise: amount,
      allocatedPaise: allocated,
      outstandingPaise: Math.max(0, amount - allocated),
    }
  })
}

function balanceFor(db: Db, storeId: string, partyType: PartyType, partyId: string): number {
  const row = one<{ balance: number }>(
    db,
    'SELECT COALESCE(SUM(amount_paise), 0) AS balance FROM ledger_entries WHERE store_id = ? AND party_type = ? AND party_id = ?',
    storeId,
    partyType,
    partyId,
  )
  return Number(row?.balance ?? 0)
}

/**
 * Shared negative-entry classification (FIN-02). Every negative ledger entry is fully explained by
 * `unapplied = -amount - SUM(allocations)`. It is an unapplied CREDIT when it is a credit note, has no linked
 * payment, or is linked only to `adjustment` payments; otherwise its unapplied remainder is an unapplied
 * PAYMENT. The claims convention where `payment.amount` is only the allocated slice of a credit note
 * (`payment.amount != -entry.amount`) is the one sanctioned exception. Used by listLedger and dashboard dues.
 */
export function classifyNegativeEntry(entryType: string, linkedPaymentModes: string[]): 'credit' | 'payment' {
  if (linkedPaymentModes.length === 0) return 'credit'
  if (entryType === 'credit_note') return 'credit'
  if (linkedPaymentModes.every((mode) => mode === 'adjustment')) return 'credit'
  return 'payment'
}

export interface PartyDuesSnapshot {
  asOf: string
  scope: 'as-of-date'
  totalPaise: number
  grossOutstandingPaise: number
  unappliedPaymentsPaise: number
  unappliedCreditsPaise: number
  ledgerBalancePaise: number
  partiesWithDues: number
  reconciles: boolean
}

/**
 * Historical party-dues snapshot at `asOf` (FIN-02 / RPT-01) — the single helper behind the dashboard dues.
 *
 * Contract (same as listLedger?asOf and ledgerAging?asOf): entries with `doc_date <= asOf`; an allocation
 * counts only when its parent payment's `business_date <= asOf` AND the allocated bill entry's
 * `doc_date <= asOf`; `applied` for a negative entry is the sum of those in-snapshot allocations;
 * `unapplied = -amount - applied`, classified by classifyNegativeEntry. Identity:
 * `totalPaise = grossOutstanding - unappliedPayments - unappliedCredits = SUM(entries in snapshot)`.
 */
export function partyDuesSnapshot(db: Db, storeId: string, partyType: PartyType, asOf: string): PartyDuesSnapshot {
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  const positiveRows = all<{ outstanding: number }>(
    db,
    `SELECT COALESCE(SUM(e.amount_paise - COALESCE((SELECT SUM(a.amount_paise) FROM allocations a JOIN payments p ON p.id = a.payment_id
              WHERE a.entry_id = e.id AND p.business_date <= ?), 0)), 0) AS outstanding
     FROM ledger_entries e
     WHERE e.store_id = ? AND e.party_type = ? AND e.amount_paise > 0 AND e.doc_date <= ?`,
    asOf,
    storeId,
    partyType,
    asOf,
  )
  const negativeRows = all<{ id: string; entry_type: string; amount_paise: number; applied: number }>(
    db,
    `SELECT e.id AS id, e.entry_type AS entry_type, e.amount_paise AS amount_paise,
            COALESCE((SELECT SUM(a.amount_paise) FROM allocations a JOIN payments p ON p.id = a.payment_id JOIN ledger_entries be ON be.id = a.entry_id
              WHERE p.entry_id = e.id AND p.business_date <= ? AND be.doc_date <= ?), 0) AS applied
     FROM ledger_entries e
     WHERE e.store_id = ? AND e.party_type = ? AND e.amount_paise < 0 AND e.doc_date <= ?`,
    asOf,
    asOf,
    storeId,
    partyType,
    asOf,
  )
  const linkedModes = all<{ entry_id: string; mode: string }>(
    db,
    'SELECT p.entry_id AS entry_id, p.mode AS mode FROM payments p WHERE p.store_id = ? AND p.party_type = ? AND p.business_date <= ?',
    storeId,
    partyType,
    asOf,
  )
  const modesByEntry = new Map<string, string[]>()
  for (const row of linkedModes) {
    const list = modesByEntry.get(row.entry_id) ?? []
    list.push(row.mode)
    modesByEntry.set(row.entry_id, list)
  }
  const grossOutstandingPaise = Math.max(0, num(positiveRows[0]?.outstanding))
  let unappliedPaymentsPaise = 0
  let unappliedCreditsPaise = 0
  for (const row of negativeRows) {
    const left = Math.max(0, -num(row.amount_paise) - num(row.applied))
    if (left <= 0) continue
    if (classifyNegativeEntry(row.entry_type, modesByEntry.get(row.id) ?? []) === 'credit') unappliedCreditsPaise += left
    else unappliedPaymentsPaise += left
  }
  const ledgerBalancePaise = num(
    one<{ v: number }>(db, 'SELECT COALESCE(SUM(amount_paise), 0) AS v FROM ledger_entries WHERE store_id = ? AND party_type = ? AND doc_date <= ?', storeId, partyType, asOf)?.v,
  )
  const partiesWithDues = num(
    one<{ c: number }>(
      db,
      `SELECT COUNT(*) AS c FROM (SELECT party_id, SUM(amount_paise) AS balance FROM ledger_entries WHERE store_id = ? AND party_type = ? AND doc_date <= ? GROUP BY party_id HAVING balance > 0)`,
      storeId,
      partyType,
      asOf,
    )?.c,
  )
  const totalPaise = grossOutstandingPaise - unappliedPaymentsPaise - unappliedCreditsPaise
  return {
    asOf,
    scope: 'as-of-date',
    totalPaise,
    grossOutstandingPaise,
    unappliedPaymentsPaise,
    unappliedCreditsPaise,
    ledgerBalancePaise,
    partiesWithDues,
    reconciles: totalPaise === ledgerBalancePaise,
  }
}

/* ------------------------------------------------------------------ */
/* ledger read                                                         */
/* ------------------------------------------------------------------ */

export interface ListLedgerInput {
  limit?: number
  offset?: number
  /** Optional snapshot: only entries dated on/before this date (YYYY-MM-DD). */
  asOf?: string
}

export function listLedger(ctx: ServiceContext, partyType: PartyType, partyId: string, input: ListLedgerInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'ledger.read')
  assertPartyType(partyType)
  if (input.asOf && !isIsoDate(input.asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  const storeId = ctx.actor.storeId
  const party = getParty(ctx.db, storeId, partyType, partyId)
  const asOf = input.asOf ?? null

  const entries = asOf
    ? all<LedgerEntryRow>(
        ctx.db,
        'SELECT * FROM ledger_entries WHERE store_id = ? AND party_type = ? AND party_id = ? AND doc_date <= ? ORDER BY doc_date ASC, created_at ASC, rowid ASC',
        storeId,
        partyType,
        partyId,
        asOf,
      )
    : all<LedgerEntryRow>(
        ctx.db,
        'SELECT * FROM ledger_entries WHERE store_id = ? AND party_type = ? AND party_id = ? ORDER BY doc_date ASC, created_at ASC, rowid ASC',
        storeId,
        partyType,
        partyId,
      )

  const payments = asOf
    ? all<PaymentRow>(
        ctx.db,
        'SELECT * FROM payments WHERE store_id = ? AND party_type = ? AND party_id = ? AND business_date <= ? ORDER BY business_date ASC, created_at ASC, rowid ASC',
        storeId,
        partyType,
        partyId,
        asOf,
      )
    : all<PaymentRow>(
        ctx.db,
        'SELECT * FROM payments WHERE store_id = ? AND party_type = ? AND party_id = ? ORDER BY business_date ASC, created_at ASC, rowid ASC',
        storeId,
        partyType,
        partyId,
      )

  const allocationSql = `SELECT a.id AS id, a.payment_id AS payment_id, a.entry_id AS entry_id, a.amount_paise AS amount_paise, a.created_at AS created_at,
       p.mode AS mode, p.reference AS reference, p.business_date AS payment_business_date, p.entry_id AS payment_entry_id,
       p.status AS payment_status, p.shift_id AS shift_id
    FROM allocations a JOIN payments p ON p.id = a.payment_id JOIN ledger_entries be ON be.id = a.entry_id
    WHERE p.store_id = ? AND p.party_type = ? AND p.party_id = ?${asOf ? ' AND p.business_date <= ? AND be.doc_date <= ?' : ''}
    ORDER BY a.created_at ASC, a.rowid ASC`
  const allocationJoins = asOf
    ? all<AllocationJoinRow>(ctx.db, allocationSql, storeId, partyType, partyId, asOf, asOf)
    : all<AllocationJoinRow>(ctx.db, allocationSql, storeId, partyType, partyId)

  const allocationsByEntry = new Map<string, AllocationJoinRow[]>()
  const allocatedByPayment = new Map<string, number>()
  for (const a of allocationJoins) {
    const list = allocationsByEntry.get(a.entry_id) ?? []
    list.push(a)
    allocationsByEntry.set(a.entry_id, list)
    allocatedByPayment.set(a.payment_id, (allocatedByPayment.get(a.payment_id) ?? 0) + Number(a.amount_paise))
  }
  // A negative entry may be linked to several payments (claims allocates a credit note in slices, each slice
  // inserting an adjustment payment that references the same credit-note entry), so sum across all of them.
  const paymentsByEntry = new Map<string, PaymentRow[]>()
  const appliedByNegativeEntry = new Map<string, number>()
  for (const p of payments) {
    const list = paymentsByEntry.get(p.entry_id) ?? []
    list.push(p)
    paymentsByEntry.set(p.entry_id, list)
    appliedByNegativeEntry.set(p.entry_id, (appliedByNegativeEntry.get(p.entry_id) ?? 0) + (allocatedByPayment.get(p.id) ?? 0))
  }

  const views = entries.map((e) => {
    const amount = Number(e.amount_paise)
    const allocations = (allocationsByEntry.get(e.id) ?? []).map((a) => ({
      id: a.id,
      paymentId: a.payment_id,
      amountPaise: Number(a.amount_paise),
      createdAt: a.created_at,
      mode: a.mode,
      reference: a.reference,
      paymentBusinessDate: a.payment_business_date,
      paymentStatus: a.payment_status,
      shiftId: a.shift_id,
    }))
    if (amount > 0) {
      const allocated = allocations.reduce((sum, a) => sum + a.amountPaise, 0)
      return {
        id: e.id,
        entryType: e.entry_type,
        docType: e.doc_type,
        docId: e.doc_id,
        docNo: e.doc_no,
        docDate: e.doc_date,
        amountPaise: amount,
        description: e.description,
        createdAt: e.created_at,
        allocatedPaise: allocated,
        outstandingPaise: Math.max(0, amount - allocated),
        unappliedPaise: 0,
        allocations,
      }
    }
    const applied = appliedByNegativeEntry.get(e.id) ?? 0
    return {
      id: e.id,
      entryType: e.entry_type,
      docType: e.doc_type,
      docId: e.doc_id,
      docNo: e.doc_no,
      docDate: e.doc_date,
      amountPaise: amount,
      description: e.description,
      createdAt: e.created_at,
      allocatedPaise: applied,
      outstandingPaise: 0,
      unappliedPaise: Math.max(0, -amount - applied),
      allocations: [],
    }
  })

  // Classify an unapplied negative balance as a credit (not a payment) when it is a credit note or when it is
  // linked to an `adjustment` payments row. The claims code allocates supplier credit notes by inserting an
  // `adjustment` payment whose amount equals only the allocated slice; the unallocated remainder is still a credit.
  const entryTypeById = new Map(entries.map((e) => [e.id, e.entry_type]))
  const creditEntryIds = new Set<string>()
  for (const v of views) {
    if (v.amountPaise >= 0 || v.unappliedPaise <= 0) continue
    const linked = paymentsByEntry.get(v.id) ?? []
    if (classifyNegativeEntry(entryTypeById.get(v.id) ?? '', linked.map((p) => p.mode)) === 'credit') creditEntryIds.add(v.id)
  }

  const unappliedPayments = payments
    .map((p) => {
      const applied = allocatedByPayment.get(p.id) ?? 0
      return {
        paymentId: p.id,
        entryId: p.entry_id,
        amountPaise: Number(p.amount_paise),
        allocatedPaise: applied,
        unappliedPaise: Math.max(0, Number(p.amount_paise) - applied),
        mode: p.mode,
        reference: p.reference,
        businessDate: p.business_date,
        shiftId: p.shift_id,
        status: p.status,
        createdAt: p.created_at,
      }
    })
    .filter((p) => p.unappliedPaise > 0 && !creditEntryIds.has(p.entryId))

  const unappliedCredits = views
    .filter((v) => creditEntryIds.has(v.id))
    .map((v) => ({
      entryId: v.id,
      entryType: v.entryType,
      docType: v.docType,
      docNo: v.docNo,
      docDate: v.docDate,
      amountPaise: v.amountPaise,
      unappliedPaise: v.unappliedPaise,
      description: v.description,
    }))

  const totalOutstandingPaise = views.reduce((sum, v) => sum + v.outstandingPaise, 0)
  const totalUnappliedPaymentsPaise = unappliedPayments.reduce((sum, p) => sum + p.unappliedPaise, 0)
  const totalUnappliedCreditsPaise = unappliedCredits.reduce((sum, c) => sum + c.unappliedPaise, 0)
  const totalUnappliedPaise = totalUnappliedPaymentsPaise + totalUnappliedCreditsPaise
  const totalBalancePaise = views.reduce((sum, v) => sum + v.amountPaise, 0)

  const { limit, offset } = page(input, 200, 500)
  const pagedEntries = views.slice(offset, offset + limit)

  return {
    party,
    asOf,
    entries: pagedEntries,
    totalEntries: views.length,
    returnedEntries: pagedEntries.length,
    limit,
    offset,
    truncated: views.length > offset + limit,
    unappliedPayments,
    unappliedCredits,
    totalBalancePaise,
    totalOutstandingPaise,
    totalUnappliedPaise,
    totalUnappliedPaymentsPaise,
    totalUnappliedCreditsPaise,
    reconciles: totalBalancePaise === totalOutstandingPaise - totalUnappliedPaise,
    definitions: {
      asOf:
        'Snapshot contract: entries are included when doc_date <= asOf; payments and their allocations are included when payments.business_date <= asOf. A payment dated after asOf does not reduce an earlier snapshot (its bill stays outstanding and the balance still reconciles). Without asOf the response is the current all-time ledger.',
      totalBalancePaise: 'SUM(all ledger entries) = outstanding bills - unapplied payments/credits',
      totalOutstandingPaise: 'SUM(positive entry amount - allocations)',
      totalUnappliedPaise: 'SUM(unapplied payments) + SUM(unapplied credits)',
    },
  }
}

/* ------------------------------------------------------------------ */
/* aging                                                               */
/* ------------------------------------------------------------------ */

export const AGING_BUCKETS = ['0-30', '31-60', '61-90', '90+'] as const
export type AgingBucket = (typeof AGING_BUCKETS)[number]

export interface LedgerAgingInput {
  partyType?: PartyType
  partyId?: string
  asOf?: string
}

function bucketForDays(days: number): AgingBucket {
  if (days <= 30) return '0-30'
  if (days <= 60) return '31-60'
  if (days <= 90) return '61-90'
  return '90+'
}

/**
 * Overdue buckets derived from positive outstanding entries by `doc_date`.
 * Historical-snapshot contract (same as listLedger?asOf): entries are included
 * when `doc_date <= asOf`, and an allocation reduces a bill only when its
 * payment's `business_date <= asOf`. A bill paid after asOf is still
 * outstanding in an earlier as-of view. Buckets are inclusive: 0-30, 31-60,
 * 61-90 and >90 days old on the as-of date.
 */
export function ledgerAging(ctx: ServiceContext, input: LedgerAgingInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'ledger.read')
  const storeId = ctx.actor.storeId
  const asOf = input.asOf ?? businessDate(ctx)
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  if (input.partyType) assertPartyType(input.partyType)
  if (input.partyId && !input.partyType) throw badRequest('VALIDATION_ERROR', 'partyId requires partyType')

  const where: string[] = ['e.store_id = ?', 'e.amount_paise > 0', 'e.doc_date <= ?']
  // First placeholder is the as-of bound inside the allocated subquery.
  const params: unknown[] = [asOf, storeId, asOf]
  if (input.partyType) {
    where.push('e.party_type = ?')
    params.push(input.partyType)
  }
  if (input.partyId) {
    where.push('e.party_id = ?')
    params.push(input.partyId)
  }
  const rows = all<{
    id: string
    party_type: PartyType
    party_id: string
    doc_date: string
    doc_no: string | null
    entry_type: string
    amount_paise: number
    allocated: number
    party_name: string | null
  }>(
    ctx.db,
    `SELECT e.id AS id, e.party_type AS party_type, e.party_id AS party_id, e.doc_date AS doc_date, e.doc_no AS doc_no,
            e.entry_type AS entry_type, e.amount_paise AS amount_paise,
            COALESCE((SELECT SUM(a.amount_paise) FROM allocations a JOIN payments p ON p.id = a.payment_id
                      WHERE a.entry_id = e.id AND p.business_date <= ?), 0) AS allocated,
            COALESCE(c.name, s.name) AS party_name
     FROM ledger_entries e
     LEFT JOIN customers c ON e.party_type = 'customer' AND c.id = e.party_id AND c.store_id = e.store_id
     LEFT JOIN suppliers s ON e.party_type = 'supplier' AND s.id = e.party_id AND s.store_id = e.store_id
     WHERE ${where.join(' AND ')}
     ORDER BY e.doc_date ASC, e.created_at ASC, e.id ASC`,
    ...params,
  )

  type PartyAging = {
    partyType: PartyType
    partyId: string
    partyName: string
    buckets: Record<AgingBucket, number>
    totalOutstandingPaise: number
    entryCount: number
    oldestDocDate: string | null
    maxDaysOverdue: number
    drillDown: string
  }
  const parties = new Map<string, PartyAging>()
  const totals: Record<AgingBucket, number> = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 }
  let totalOutstandingPaise = 0

  for (const r of rows) {
    const outstanding = Number(r.amount_paise) - Number(r.allocated)
    if (outstanding <= 0) continue
    const days = daysBetween(r.doc_date, asOf)
    if (days < 0) continue
    const bucket = bucketForDays(days)
    const key = `${r.party_type}:${r.party_id}`
    let party = parties.get(key)
    if (!party) {
      party = {
        partyType: r.party_type,
        partyId: r.party_id,
        partyName: r.party_name ?? r.party_id,
        buckets: { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 },
        totalOutstandingPaise: 0,
        entryCount: 0,
        oldestDocDate: null,
        maxDaysOverdue: 0,
        drillDown: `/api/ledger/${r.party_type}/${r.party_id}`,
      }
      parties.set(key, party)
    }
    party.buckets[bucket] += outstanding
    party.totalOutstandingPaise += outstanding
    party.entryCount += 1
    if (!party.oldestDocDate || r.doc_date < party.oldestDocDate) party.oldestDocDate = r.doc_date
    if (days > party.maxDaysOverdue) party.maxDaysOverdue = days
    totals[bucket] += outstanding
    totalOutstandingPaise += outstanding
  }

  return {
    asOf,
    partyType: input.partyType ?? null,
    partyId: input.partyId ?? null,
    buckets: AGING_BUCKETS,
    bucketDefinitions: {
      '0-30': 'Outstanding bills 0 to 30 days old on asOf (inclusive)',
      '31-60': 'Outstanding bills 31 to 60 days old on asOf (inclusive)',
      '61-90': 'Outstanding bills 61 to 90 days old on asOf (inclusive)',
      '90+': 'Outstanding bills more than 90 days old on asOf',
    },
    totals,
    totalOutstandingPaise,
    definitions: {
      asOf:
        'Historical snapshot: positive bills with doc_date <= asOf, less allocations whose payment.business_date <= asOf. A payment dated after asOf does not reduce the as-of outstanding.',
      buckets: 'Aging by whole days from doc_date to asOf: 0-30, 31-60, 61-90, 90+ (more than 90 days).',
    },
    parties: [...parties.values()].sort((a, b) => b.totalOutstandingPaise - a.totalOutstandingPaise || a.partyName.localeCompare(b.partyName)),
  }
}

/* ------------------------------------------------------------------ */
/* payment views                                                       */
/* ------------------------------------------------------------------ */

function mapPayment(p: PaymentRow, allocatedPaise: number): Record<string, unknown> {
  const amount = Number(p.amount_paise)
  return {
    id: p.id,
    partyType: p.party_type,
    partyId: p.party_id,
    entryId: p.entry_id,
    amountPaise: amount,
    allocatedPaise,
    unappliedPaise: Math.max(0, amount - allocatedPaise),
    mode: p.mode,
    reference: p.reference,
    status: p.status,
    businessDate: p.business_date,
    shiftId: p.shift_id,
    createdBy: p.created_by,
    createdAt: p.created_at,
  }
}

function paymentAllocations(db: Db, paymentId: string): Array<{ entryId: string; amountPaise: number }> {
  return all<{ entry_id: string; amount_paise: number }>(db, 'SELECT entry_id, amount_paise FROM allocations WHERE payment_id = ? ORDER BY created_at ASC, rowid ASC', paymentId).map((a) => ({
    entryId: a.entry_id,
    amountPaise: Number(a.amount_paise),
  }))
}

export interface ListPaymentsInput {
  partyType?: PartyType
  partyId?: string
  mode?: PaymentMode
  status?: string
  from?: string
  to?: string
  shiftId?: string
  limit?: number
  offset?: number
}

export function listPayments(ctx: ServiceContext, input: ListPaymentsInput = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['ledger.read', 'payment.manage'], 'Listing payments requires ledger.read or payment.manage')
  const { limit, offset } = page(input)
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (input.partyType) {
    assertPartyType(input.partyType)
    where.push('party_type = ?')
    params.push(input.partyType)
  }
  if (input.partyId) {
    where.push('party_id = ?')
    params.push(input.partyId)
  }
  if (input.mode) {
    assertPaymentMode(input.mode)
    where.push('mode = ?')
    params.push(input.mode)
  }
  if (input.status) {
    if (!['pending', 'confirmed', 'failed'].includes(input.status)) throw badRequest('VALIDATION_ERROR', 'status must be pending, confirmed or failed')
    where.push('status = ?')
    params.push(input.status)
  }
  if (input.from) {
    if (!isIsoDate(input.from)) throw badRequest('INVALID_DATE', 'from must be a real ISO date (YYYY-MM-DD)')
    where.push('business_date >= ?')
    params.push(input.from)
  }
  if (input.to) {
    if (!isIsoDate(input.to)) throw badRequest('INVALID_DATE', 'to must be a real ISO date (YYYY-MM-DD)')
    where.push('business_date <= ?')
    params.push(input.to)
  }
  if (input.shiftId) {
    where.push('shift_id = ?')
    params.push(input.shiftId)
  }
  const whereSql = where.join(' AND ')
  const total = Number(one<{ c: number }>(ctx.db, `SELECT COUNT(*) AS c FROM payments WHERE ${whereSql}`, ...params)?.c ?? 0)
  const rows = all<PaymentRow>(ctx.db, `SELECT * FROM payments WHERE ${whereSql} ORDER BY business_date DESC, created_at DESC, rowid DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
  const items = rows.map((p) => {
    const allocations = paymentAllocations(ctx.db, p.id)
    const allocated = allocations.reduce((sum, a) => sum + a.amountPaise, 0)
    return { ...mapPayment(p, allocated), allocations }
  })
  return { items, total, limit, offset }
}

/* ------------------------------------------------------------------ */
/* payment posting                                                     */
/* ------------------------------------------------------------------ */

export interface PaymentAllocationInput {
  entryId: string
  amountPaise: number
}

export interface CreatePaymentInput {
  partyType: PartyType
  partyId: string
  amountPaise: number
  mode: PaymentMode
  reference?: string | null
  businessDate?: string
  allocations?: PaymentAllocationInput[]
  shiftId?: string | null
  idempotencyKey?: string
}

/**
 * Post a customer receipt or supplier payment atomically: negative ledger
 * entry + payments row + allocations + (cash only) an open-shift cash movement
 * + audit + idempotency record. `idempotencyKey` is required for this money
 * posting. When `allocations` is omitted/empty the payment is auto-allocated
 * oldest bill first; any remainder stays as an unapplied payment/advance.
 */
export function createPayment(ctx: ServiceContext, input: CreatePaymentInput): Record<string, unknown> {
  assertPermission(ctx, 'payment.manage')
  const storeId = ctx.actor.storeId
  assertPartyType(input.partyType)
  assertPaymentMode(input.mode)
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    throw badRequest('INVALID_AMOUNT', 'Payment amount must be a positive integer paise value')
  }
  if (input.shiftId !== undefined && input.shiftId !== null && typeof input.shiftId !== 'string') {
    throw badRequest('VALIDATION_ERROR', 'shiftId must be a string')
  }
  const storeDate = businessDate(ctx)
  const bd = input.businessDate ?? storeDate
  if (!isIsoDate(bd)) throw badRequest('INVALID_BUSINESS_DATE', 'businessDate must be a real ISO date (YYYY-MM-DD)')
  // Q1 ruling: payments/credits are included in snapshots by their business_date, and a payment may not be dated
  // after the store's current business date (otherwise a future payment could silently rewrite today's close).
  if (bd > storeDate) {
    throw badRequest('FUTURE_BUSINESS_DATE', 'A payment business date cannot be after the store business date', { businessDate: bd, storeBusinessDate: storeDate })
  }
  const reference = input.reference?.trim() || null
  // `adjustment` writes off dues without cash and is an internal/accountant convention (claims auto-allocate
  // supplier credit notes with adjustment payments). A public adjustment posting must be owner/accountant
  // (report.financial) and carry a reference/reason; cashiers and other payment.manage holders cannot use it.
  if (input.mode === 'adjustment') {
    if (!ctx.actor.permissions.has('report.financial') && !ctx.actor.permissions.has('claim.settle')) {
      throw forbidden('mode=adjustment postings are restricted to owner/accountant or claim.settle holders; use a cash/UPI/card/bank payment or a supplier credit note', {
        mode: 'adjustment',
        requiredPermissions: ['claim.settle', 'report.financial'],
      })
    }
    if (!reference) throw badRequest('ADJUSTMENT_REASON_REQUIRED', 'mode=adjustment requires a non-empty reference/reason')
  }
  const key = input.idempotencyKey?.trim()
  if (!key) throw badRequest('VALIDATION_ERROR', 'idempotencyKey is required for payment postings')
  if (key.length > 200) throw badRequest('VALIDATION_ERROR', 'idempotencyKey must be at most 200 characters')

  const requestedInput: PaymentAllocationInput[] = (input.allocations ?? []).map((a) => ({ entryId: a.entryId, amountPaise: Number(a.amountPaise) }))
  const payload = {
    partyType: input.partyType,
    partyId: input.partyId,
    amountPaise: input.amountPaise,
    mode: input.mode,
    reference,
    businessDate: input.businessDate ?? null,
    allocations: [...requestedInput].sort((a, b) => a.entryId.localeCompare(b.entryId)),
    shiftId: input.shiftId ?? null,
  }

  return withIdempotentOperation(
    ctx.db,
    { storeId, key, operationType: 'payment.create', payload, now: ctx.now() },
    () => {
      const party = getParty(ctx.db, storeId, input.partyType, input.partyId)
      // Q1: a payment may only settle bills dated on or before its own business date. Bills dated later stay
      // outstanding for an earlier payment (the payment's remainder stays unapplied).
      const allOutstanding = outstandingEntries(ctx.db, storeId, input.partyType, input.partyId)
      const outstanding = allOutstanding.filter((e) => e.docDate <= bd)
      const outMap = new Map(outstanding.map((e) => [e.id, e]))
      const laterBills = new Map(allOutstanding.filter((e) => e.docDate > bd).map((e) => [e.id, e]))

      let requested: PaymentAllocationInput[]
      if (requestedInput.length === 0) {
        let remaining = input.amountPaise
        requested = []
        for (const e of outstanding) {
          if (remaining <= 0) break
          const take = Math.min(remaining, e.outstandingPaise)
          if (take > 0) {
            requested.push({ entryId: e.id, amountPaise: take })
            remaining -= take
          }
        }
      } else {
        const seen = new Set<string>()
        let total = 0
        for (const a of requestedInput) {
          if (!a.entryId || typeof a.entryId !== 'string') throw badRequest('VALIDATION_ERROR', 'Each allocation requires entryId')
          if (!Number.isInteger(a.amountPaise) || a.amountPaise <= 0) {
            throw badRequest('VALIDATION_ERROR', 'Each allocation amount must be a positive integer paise value', { entryId: a.entryId })
          }
          if (seen.has(a.entryId)) throw conflict('DUPLICATE_ALLOCATION', 'Each bill may appear only once in a payment allocation', { entryId: a.entryId })
          seen.add(a.entryId)
          const entry = outMap.get(a.entryId)
          if (!entry) {
            const later = laterBills.get(a.entryId)
            if (later) {
              throw badRequest('BILL_AFTER_PAYMENT_DATE', 'A payment can only be allocated to bills dated on or before its business date', {
                entryId: a.entryId,
                billDocDate: later.docDate,
                paymentBusinessDate: bd,
              })
            }
            throw badRequest('INVALID_ALLOCATION', 'The allocation entry is not an outstanding bill for this party', { entryId: a.entryId })
          }
          if (a.amountPaise > entry.outstandingPaise) {
            throw conflict('OVER_ALLOCATION', 'Allocation exceeds the outstanding amount of the bill', {
              entryId: a.entryId,
              outstandingPaise: entry.outstandingPaise,
              requestedPaise: a.amountPaise,
            })
          }
          total += a.amountPaise
        }
        if (total > input.amountPaise) {
          throw conflict('OVER_ALLOCATION', 'Allocations exceed the payment amount', { paymentAmountPaise: input.amountPaise, allocationsTotalPaise: total })
        }
        requested = requestedInput
      }

      // Cash payments must land in an open shift drawer; other modes never
      // create a cash movement and do not need an open shift.
      let shiftId: string | null = null
      if (input.mode === 'cash') {
        shiftId = resolveOpenShift(ctx.db, storeId, input.shiftId ?? undefined).id
      } else if (input.shiftId) {
        shiftId = getShiftRow(ctx.db, storeId, input.shiftId).id
      }

      const now = ctx.now()
      const nowIso = now.toISOString()
      const paymentId = newId()
      const entryId = newId()
      const allocatedTotal = requested.reduce((sum, a) => sum + a.amountPaise, 0)
      const unapplied = input.amountPaise - allocatedTotal

      run(
        ctx.db,
        `INSERT INTO ledger_entries(id, store_id, party_type, party_id, entry_type, doc_type, doc_id, doc_no, doc_date, amount_paise, description, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'payment', ?, ?, ?, ?, ?, ?, ?)`,
        entryId,
        storeId,
        input.partyType,
        input.partyId,
        input.partyType === 'customer' ? 'payment_receipt' : 'payment_made',
        paymentId,
        reference,
        bd,
        -input.amountPaise,
        input.partyType === 'customer'
          ? `Payment received from ${party.name} (${input.mode})`
          : `Payment made to ${party.name} (${input.mode})`,
        ctx.actor.userId,
        nowIso,
      )

      run(
        ctx.db,
        `INSERT INTO payments(id, store_id, party_type, party_id, entry_id, amount_paise, mode, reference, status, business_date, shift_id, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?)`,
        paymentId,
        storeId,
        input.partyType,
        input.partyId,
        entryId,
        input.amountPaise,
        input.mode,
        reference,
        bd,
        shiftId,
        ctx.actor.userId,
        nowIso,
      )

      if (input.mode === 'cash') {
        const cashShiftId = shiftId as string
        run(
          ctx.db,
          `INSERT INTO cash_movements(id, store_id, shift_id, type, amount_paise, reference_type, reference_id, note, created_by, created_at, business_date)
           VALUES (?, ?, ?, ?, ?, 'payment', ?, ?, ?, ?, ?)`,
          newId(),
          storeId,
          cashShiftId,
          input.partyType === 'customer' ? 'receipt' : 'supplier_payment',
          input.partyType === 'customer' ? input.amountPaise : -input.amountPaise,
          paymentId,
          input.partyType === 'customer' ? `Customer receipt (${input.mode})` : `Supplier payment (${input.mode})`,
          ctx.actor.userId,
          nowIso,
          bd,
        )
      }

      for (const a of requested) {
        run(ctx.db, 'INSERT INTO allocations(id, payment_id, entry_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)', newId(), paymentId, a.entryId, a.amountPaise, nowIso)
      }

      writeAudit(ctx.db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'payment.created',
        entityType: 'payment',
        entityId: paymentId,
        after: {
          partyType: input.partyType,
          partyId: input.partyId,
          amountPaise: input.amountPaise,
          mode: input.mode,
          reference,
          businessDate: bd,
          shiftId,
          entryId,
          allocations: requested,
          unappliedPaise: unapplied,
        },
        now,
      })

      const payment = one<PaymentRow>(ctx.db, 'SELECT * FROM payments WHERE id = ?', paymentId) as PaymentRow
      return {
        payment: mapPayment(payment, allocatedTotal),
        entryId,
        allocations: requested,
        allocatedPaise: allocatedTotal,
        unappliedPaise: unapplied,
        ledgerBalancePaise: balanceFor(ctx.db, storeId, input.partyType, input.partyId),
        idempotencyKey: key,
      }
    },
  )
}

export interface ApplyAllocationsInput {
  allocations: PaymentAllocationInput[]
  /**
   * Optional retry key (body or Idempotency-Key header). When supplied, an identical retry replays the original
   * response instead of 409 DUPLICATE_ALLOCATION; a different payload under the same key is 409 IDEMPOTENCY_CONFLICT.
   */
  idempotencyKey?: string
}

/** Allocate a further slice of an already-posted payment's unapplied amount. */
export function applyPaymentAllocations(ctx: ServiceContext, paymentId: string, input: ApplyAllocationsInput): Record<string, unknown> {
  assertPermission(ctx, 'payment.manage')
  const storeId = ctx.actor.storeId
  const allocationsInf = input.allocations
  if (!Array.isArray(allocationsInf) || allocationsInf.length === 0) throw badRequest('VALIDATION_ERROR', 'At least one allocation is required')
  for (const a of allocationsInf) {
    if (!a.entryId || typeof a.entryId !== 'string') throw badRequest('VALIDATION_ERROR', 'Each allocation requires entryId')
    if (!Number.isInteger(a.amountPaise) || a.amountPaise <= 0) throw badRequest('VALIDATION_ERROR', 'Each allocation amount must be a positive integer paise value', { entryId: a.entryId })
  }
  const key = input.idempotencyKey?.trim()
  if (key && key.length > 200) throw badRequest('VALIDATION_ERROR', 'idempotencyKey must be at most 200 characters')

  const work = (): Record<string, unknown> => {
    const payment = one<PaymentRow>(ctx.db, 'SELECT * FROM payments WHERE id = ? AND store_id = ?', paymentId, storeId)
    if (!payment) throw notFound('Payment')
    if (payment.status !== 'confirmed') throw conflict('PAYMENT_NOT_CONFIRMED', 'Only confirmed payments can be allocated', { paymentId, status: payment.status })

    const existing = all<{ entry_id: string; amount_paise: number }>(ctx.db, 'SELECT entry_id, amount_paise FROM allocations WHERE payment_id = ?', paymentId)
    const existingByEntry = new Map(existing.map((a) => [a.entry_id, Number(a.amount_paise)]))
    const allocatedSoFar = existing.reduce((sum, a) => sum + Number(a.amount_paise), 0)
    const remaining = Number(payment.amount_paise) - allocatedSoFar
    if (remaining <= 0) throw conflict('PAYMENT_FULLY_ALLOCATED', 'This payment has no unapplied amount remaining', { paymentId })

    // Q1: only bills dated on/before the parent payment's business date can receive this payment's allocation.
    const allOutstanding = outstandingEntries(ctx.db, storeId, payment.party_type, payment.party_id)
    const outstanding = allOutstanding.filter((e) => e.docDate <= payment.business_date)
    const outMap = new Map(outstanding.map((e) => [e.id, e]))
    const laterBills = new Map(allOutstanding.filter((e) => e.docDate > payment.business_date).map((e) => [e.id, e]))
    const seen = new Set<string>()
    let total = 0
    for (const a of allocationsInf) {
      if (existingByEntry.has(a.entryId) || seen.has(a.entryId)) {
        throw conflict('DUPLICATE_ALLOCATION', 'This bill is already allocated from this payment', { paymentId, entryId: a.entryId })
      }
      seen.add(a.entryId)
      const entry = outMap.get(a.entryId)
      if (!entry) {
        const later = laterBills.get(a.entryId)
        if (later) {
          throw badRequest('BILL_AFTER_PAYMENT_DATE', 'A payment can only be allocated to bills dated on or before its business date', {
            entryId: a.entryId,
            billDocDate: later.docDate,
            paymentBusinessDate: payment.business_date,
          })
        }
        throw badRequest('INVALID_ALLOCATION', 'The allocation entry is not an outstanding bill for this payment party', { entryId: a.entryId })
      }
      if (a.amountPaise > entry.outstandingPaise) {
        throw conflict('OVER_ALLOCATION', 'Allocation exceeds the outstanding amount of the bill', {
          entryId: a.entryId,
          outstandingPaise: entry.outstandingPaise,
          requestedPaise: a.amountPaise,
        })
      }
      total += a.amountPaise
    }
    if (total > remaining) {
      throw conflict('OVER_ALLOCATION', 'Allocations exceed the unapplied amount remaining on this payment', {
        paymentId,
        unappliedPaise: remaining,
        allocationsTotalPaise: total,
      })
    }

    const now = ctx.now()
    const nowIso = now.toISOString()
    for (const a of allocationsInf) {
      run(ctx.db, 'INSERT INTO allocations(id, payment_id, entry_id, amount_paise, created_at) VALUES (?, ?, ?, ?, ?)', newId(), paymentId, a.entryId, a.amountPaise, nowIso)
    }
    const unappliedAfter = remaining - total
    writeAudit(ctx.db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'payment.allocated',
      entityType: 'payment',
      entityId: paymentId,
      after: { paymentId, allocations: allocationsInf.map((a) => ({ entryId: a.entryId, amountPaise: a.amountPaise })), unappliedAfterPaise: unappliedAfter },
      now,
    })
    const updated = one<PaymentRow>(ctx.db, 'SELECT * FROM payments WHERE id = ?', paymentId) as PaymentRow
    const allAllocations = paymentAllocations(ctx.db, paymentId)
    const allocated = allAllocations.reduce((sum, a) => sum + a.amountPaise, 0)
    return {
      payment: mapPayment(updated, allocated),
      allocations: allAllocations,
      allocatedNow: allocationsInf.map((a) => ({ entryId: a.entryId, amountPaise: a.amountPaise })),
      unappliedPaise: unappliedAfter,
      ledgerBalancePaise: balanceFor(ctx.db, storeId, payment.party_type, payment.party_id),
    }
  }

  if (!key) return withImmediate(ctx.db, work)
  const payload = { paymentId, allocations: [...allocationsInf].sort((a, b) => a.entryId.localeCompare(b.entryId)) }
  return withIdempotentOperation(ctx.db, { storeId, key, operationType: 'payment.allocate', payload, now: ctx.now() }, work)
}

/** Round helper re-exported so finance helpers stay the single money import path. */
export { roundHalfUp }
