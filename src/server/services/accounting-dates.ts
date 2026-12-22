/**
 * FIN-06 shared accounting-date contract (B1/B3).
 *
 * One accounting date per operational source is used BOTH for its journal entry date and for every
 * cash movement / reconciliation bucket derived from it. This avoids UTC-vs-store-business-date drift
 * (e.g. 00:30 IST is still the previous UTC day) and guarantees:
 *  - a reversal (sale void, sales return) is never dated before its original sale;
 *  - persisted business dates win over timestamps where the service wrote one;
 *  - legacy/backfilled or fixture rows with no business date fall back deterministically to the linked
 *    document date or the UTC created/closed/approved timestamp (`substr(iso, 1, 10)`).
 * Cash reconciliation and journal builders both call these helpers (no duplicated date joins).
 */
import type { Db } from '../db'

export function utcDate(iso: string | null | undefined): string {
  return String(iso ?? '').slice(0, 10)
}

/** The later of two/three ISO dates; empty/nullish values are ignored. */
export function maxAccountingDate(...dates: Array<string | null | undefined>): string {
  let best = ''
  for (const date of dates) {
    const value = String(date ?? '').slice(0, 10)
    if (!value) continue
    if (!best || value > best) best = value
  }
  return best
}

/** Shift opening cash: the shift's opening business date, else the UTC date of opened_at. */
export function shiftOpeningAccountingDate(businessDate: string | null | undefined, openedAt: string | null | undefined): string {
  return utcDate(businessDate) || utcDate(openedAt)
}

/** Closed-shift variance: closing business date, else opening business date, else UTC closed_at. */
export function shiftVarianceAccountingDate(
  businessDate: string | null | undefined,
  closedBusinessDate: string | null | undefined,
  closedAt: string | null | undefined,
): string {
  return utcDate(closedBusinessDate) || utcDate(businessDate) || utcDate(closedAt)
}

/** Sale void: max(original sale business date, void accounting business date or UTC created_at). Never before the sale. */
export function voidAccountingDate(saleBusinessDate: string, voidBusinessDate: string | null | undefined, voidCreatedAt: string | null | undefined): string {
  return maxAccountingDate(saleBusinessDate, utcDate(voidBusinessDate) || utcDate(voidCreatedAt))
}

/** Sales return: max(original sale business date, return business_date). A backdated return is clamped to the sale date. */
export function returnAccountingDate(saleBusinessDate: string | null | undefined, returnBusinessDate: string | null | undefined): string {
  return maxAccountingDate(saleBusinessDate, returnBusinessDate)
}

/** Expense: persisted business date, else UTC created_at. */
export function expenseAccountingDate(businessDate: string | null | undefined, createdAt: string | null | undefined): string {
  return utcDate(businessDate) || utcDate(createdAt)
}

/** Supplier credit note event: persisted event business date, else UTC created_at. */
export function supplierCreditNoteAccountingDate(businessDate: string | null | undefined, createdAt: string | null | undefined): string {
  return utcDate(businessDate) || utcDate(createdAt)
}

/** FIN-01 post-close correction: persisted correction business date, else ledger doc_date, else UTC created_at. */
export function correctionAccountingDate(
  businessDate: string | null | undefined,
  ledgerDocDate: string | null | undefined,
  createdAt: string | null | undefined,
): string {
  return utcDate(businessDate) || utcDate(ledgerDocDate) || utcDate(createdAt)
}

/** Approved stock count adjustment: approved business date, else UTC date of approved_at. */
export function stockCountAccountingDate(approvedBusinessDate: string | null | undefined, approvedAt: string | null | undefined): string {
  return utcDate(approvedBusinessDate) || utcDate(approvedAt)
}

export interface CashMovementAccountingRow {
  id: string
  type: string
  amountPaise: number
  accountingDate: string
}

/**
 * Every cash movement with its accounting date, resolved with the same rules as the journal builders.
 * Stored `cash_movements.business_date` (written by all services, backfilled for legacy rows) is
 * authoritative; the SQL fallback mirrors the source document / reversal-clamping rules, and the final
 * fallback is the UTC created_at date.
 */
export function loadCashMovementAccountingDates(db: Db, storeId: string): CashMovementAccountingRow[] {
  const rows = db
    .prepare(
      `SELECT cm.id AS id, cm.type AS type, cm.amount_paise AS amount_paise, cm.created_at AS created_at,
              COALESCE(
                cm.business_date,
                CASE cm.type
                  WHEN 'cash_sale' THEN (SELECT s.business_date FROM sales s WHERE s.id = cm.reference_id)
                  WHEN 'sale_refund' THEN (SELECT CASE WHEN s.business_date >= r.business_date THEN s.business_date ELSE r.business_date END FROM sale_returns r JOIN sales s ON s.id = r.sale_id WHERE r.id = cm.reference_id)
                  WHEN 'sale_void_refund' THEN (SELECT CASE WHEN s.business_date >= COALESCE(v.business_date, substr(v.created_at, 1, 10)) THEN s.business_date ELSE COALESCE(v.business_date, substr(v.created_at, 1, 10)) END FROM sale_voids v JOIN sales s ON s.id = v.sale_id WHERE v.id = cm.reference_id)
                  WHEN 'receipt' THEN (SELECT p.business_date FROM payments p WHERE p.id = cm.reference_id)
                  WHEN 'supplier_payment' THEN (SELECT p.business_date FROM payments p WHERE p.id = cm.reference_id OR p.reference = 'purchase:' || cm.reference_id LIMIT 1)
                  WHEN 'expense' THEN (SELECT e.business_date FROM expenses e WHERE e.id = cm.reference_id)
                  WHEN 'shift_correction' THEN (SELECT sc.business_date FROM shift_corrections sc WHERE sc.id = cm.reference_id)
                  WHEN 'opening' THEN (SELECT COALESCE(sh.business_date, substr(sh.opened_at, 1, 10)) FROM shifts sh WHERE sh.id = cm.shift_id)
                END,
                substr(cm.created_at, 1, 10)
              ) AS accounting_date
       FROM cash_movements cm WHERE cm.store_id = ? ORDER BY cm.created_at ASC, cm.rowid ASC`,
    )
    .all(storeId) as Array<{ id: string; type: string; amount_paise: number; accounting_date: string; created_at: string }>
  return rows.map((row) => ({
    id: row.id,
    type: row.type,
    amountPaise: Number(row.amount_paise),
    accountingDate: utcDate(row.accounting_date) || utcDate(row.created_at),
  }))
}

export interface ShiftAccountingRow {
  id: string
  status: string
  openingCashPaise: number
  variancePaise: number | null
  openingDate: string
  varianceDate: string | null
}

/** Shift opening/variance cash amounts with the accounting date used by both GL and reconciliation. */
export function loadShiftAccountingDates(db: Db, storeId: string): ShiftAccountingRow[] {
  const rows = db
    .prepare(
      'SELECT id, status, opening_cash_paise, variance_paise, business_date, closed_business_date, opened_at, closed_at FROM shifts WHERE store_id = ? ORDER BY opened_at ASC, rowid ASC',
    )
    .all(storeId) as Array<{
    id: string
    status: string
    opening_cash_paise: number
    variance_paise: number | null
    business_date: string | null
    closed_business_date: string | null
    opened_at: string
    closed_at: string | null
  }>
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    openingCashPaise: Number(row.opening_cash_paise),
    variancePaise: row.variance_paise === null ? null : Number(row.variance_paise),
    openingDate: shiftOpeningAccountingDate(row.business_date, row.opened_at),
    varianceDate: row.closed_at ? shiftVarianceAccountingDate(row.business_date, row.closed_business_date, row.closed_at) : null,
  }))
}
