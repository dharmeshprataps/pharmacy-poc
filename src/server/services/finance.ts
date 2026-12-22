/**
 * Cash shifts, cash movements and expenses (FIN-01 / FIN-03 / RPT-03).
 *
 * Money model in this module:
 *  - `cash_movements.amount_paise` is signed: money into the drawer is positive,
 *    money out (refund, expense, supplier payment) is negative.
 *  - The opening cash is stored on `shifts.opening_cash_paise` AND mirrored as a
 *    `cash_movements` row of type `opening`. Expected cash is therefore
 *    `opening_cash_paise + SUM(non-opening cash movements)` which equals the
 *    sum of every cash movement row for the shift. Counting the opening row
 *    *and* the shift column would double count, so the opening row is excluded
 *    from the movement sum here.
 *  - Sales/purchasing code writes `cash_movements`, `tenders` and `sales` rows
 *    directly inside its own posting transaction; this module only reads them.
 *    `appendCashMovement` is the shared helper for receipts/payments/expenses
 *    and rejects any movement against a closed shift.
 */
import type { Db } from '../db'
import { newId, withIdempotentOperation, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict, forbidden, notFound } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import type { Permission } from '../../shared/permissions'
import { writeAudit } from '../audit'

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

/** Permission check when any one of a set of permissions is sufficient. */
export function assertAnyPermission(ctx: Pick<ServiceContext, 'actor'>, permissions: Permission[], what?: string): void {
  if (!permissions.some((p) => ctx.actor.permissions.has(p))) {
    throw forbidden(what ?? `Missing permission: one of ${permissions.join(', ')}`, { permissions })
  }
}

function page(input: { limit?: number; offset?: number }, defaultLimit = 50, max = 200): { limit: number; offset: number } {
  const rawLimit = Number(input.limit ?? defaultLimit)
  const rawOffset = Number(input.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), max) : defaultLimit
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  return { limit, offset }
}

/* ------------------------------------------------------------------ */
/* rows and views                                                      */
/* ------------------------------------------------------------------ */

export interface ShiftRow {
  id: string
  store_id: string
  status: 'open' | 'closed'
  opened_by: string
  opened_at: string
  opening_cash_paise: number
  closed_by: string | null
  closed_at: string | null
  counted_cash_paise: number | null
  expected_cash_paise: number | null
  variance_paise: number | null
  variance_reason: string | null
  notes: string | null
}

export interface CashMovementRow {
  id: string
  store_id: string
  shift_id: string | null
  type: string
  amount_paise: number
  reference_type: string | null
  reference_id: string | null
  note: string | null
  created_by: string | null
  created_at: string
}

export interface ExpenseRow {
  id: string
  store_id: string
  shift_id: string | null
  category: string
  amount_paise: number
  note: string | null
  paid_to: string | null
  created_by: string
  created_at: string
}

export function getShiftRow(db: Db, storeId: string, shiftId: string): ShiftRow {
  const row = one<ShiftRow>(db, 'SELECT * FROM shifts WHERE id = ? AND store_id = ?', shiftId, storeId)
  if (!row) throw notFound('Shift')
  return row
}

export function getOpenShiftRow(db: Db, storeId: string): ShiftRow | null {
  const row = one<ShiftRow>(db, "SELECT * FROM shifts WHERE store_id = ? AND status = 'open' ORDER BY opened_at DESC, rowid DESC LIMIT 1", storeId)
  return row ?? null
}

/**
 * Resolve the open shift a cash movement must be attached to. An explicit
 * shift id must exist in this store and still be open; otherwise the single
 * current open shift is used. Rejects post-close changes with SHIFT_CLOSED.
 */
export function resolveOpenShift(db: Db, storeId: string, shiftId?: string | null): ShiftRow {
  if (shiftId) {
    const shift = getShiftRow(db, storeId, shiftId)
    if (shift.status !== 'open') {
      throw conflict('SHIFT_CLOSED', 'This shift is closed; cash movements cannot be changed after close', { shiftId })
    }
    return shift
  }
  const current = getOpenShiftRow(db, storeId)
  if (!current) throw conflict('NO_OPEN_SHIFT', 'Open a cash shift before recording cash movements')
  return current
}

/**
 * Expected drawer cash for a shift: opening cash + every non-opening cash
 * movement (receipts, refunds, expenses, supplier payments, payouts).
 */
export function expectedCashForShift(db: Db, shift: Pick<ShiftRow, 'id' | 'opening_cash_paise'>): number {
  const row = one<{ net: number }>(
    db,
    "SELECT COALESCE(SUM(amount_paise), 0) AS net FROM cash_movements WHERE shift_id = ? AND type <> 'opening'",
    shift.id,
  )
  return Number(shift.opening_cash_paise) + Number(row?.net ?? 0)
}

function displayNames(db: Db, ids: Array<string | null | undefined>): Map<string, string> {
  const unique = [...new Set(ids.filter((x): x is string => typeof x === 'string' && x.length > 0))]
  if (unique.length === 0) return new Map()
  const rows = all<{ id: string; display_name: string }>(
    db,
    `SELECT id, display_name FROM users WHERE id IN (${unique.map(() => '?').join(',')})`,
    ...unique,
  )
  return new Map(rows.map((r) => [r.id, r.display_name]))
}

function shiftView(db: Db, row: ShiftRow, names?: Map<string, string>): Record<string, unknown> {
  const computed = expectedCashForShift(db, row)
  const expected = row.status === 'closed' && row.expected_cash_paise !== null ? row.expected_cash_paise : computed
  return {
    id: row.id,
    storeId: row.store_id,
    status: row.status,
    openedBy: row.opened_by,
    openedByName: names?.get(row.opened_by) ?? null,
    openedAt: row.opened_at,
    openingCashPaise: row.opening_cash_paise,
    closedBy: row.closed_by,
    closedByName: row.closed_by ? names?.get(row.closed_by) ?? null : null,
    closedAt: row.closed_at,
    countedCashPaise: row.counted_cash_paise,
    expectedCashPaise: expected,
    variancePaise: row.variance_paise,
    varianceReason: row.variance_reason,
    notes: row.notes,
  }
}

function expenseView(row: ExpenseRow): Record<string, unknown> {
  return {
    id: row.id,
    shiftId: row.shift_id,
    category: row.category,
    amountPaise: row.amount_paise,
    note: row.note,
    paidTo: row.paid_to,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

function cashMovementView(row: CashMovementRow): Record<string, unknown> {
  return {
    id: row.id,
    shiftId: row.shift_id,
    type: row.type,
    amountPaise: row.amount_paise,
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

/* ------------------------------------------------------------------ */
/* cash movement helper (shared by payments and expenses)              */
/* ------------------------------------------------------------------ */

export interface CashMovementInput {
  storeId: string
  shiftId: string
  type: string
  amountPaise: number
  referenceType?: string | null
  referenceId?: string | null
  note?: string | null
  createdBy?: string | null
  now: Date
}

/**
 * Append one cash movement, enforcing that the target shift is still open.
 * Use signed amounts: positive = cash in, negative = cash out.
 */
export function appendCashMovement(db: Db, input: CashMovementInput): string {
  if (!Number.isInteger(input.amountPaise)) throw badRequest('INVALID_AMOUNT', 'Cash movement amount must be an integer paise value')
  if (!input.type?.trim()) throw badRequest('VALIDATION_ERROR', 'Cash movement type is required')
  const shift = getShiftRow(db, input.storeId, input.shiftId)
  if (shift.status !== 'open') {
    throw conflict('SHIFT_CLOSED', 'This shift is closed; no further cash movements are allowed', { shiftId: shift.id })
  }
  const id = newId()
  run(
    db,
    `INSERT INTO cash_movements(id, store_id, shift_id, type, amount_paise, reference_type, reference_id, note, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.storeId,
    input.shiftId,
    input.type,
    input.amountPaise,
    input.referenceType ?? null,
    input.referenceId ?? null,
    input.note ?? null,
    input.createdBy ?? null,
    input.now.toISOString(),
  )
  return id
}

/* ------------------------------------------------------------------ */
/* shift services                                                      */
/* ------------------------------------------------------------------ */

export interface OpenShiftInput {
  openingCashPaise: number
  notes?: string | null
  /** Optional retry key (body or Idempotency-Key header): when supplied, an identical retry replays the original response. */
  idempotencyKey?: string
}

export function openShift(ctx: ServiceContext, input: OpenShiftInput): Record<string, unknown> {
  assertPermission(ctx, 'shift.open')
  if (!Number.isInteger(input.openingCashPaise) || input.openingCashPaise < 0) {
    throw badRequest('INVALID_AMOUNT', 'Opening cash must be a non-negative integer paise amount')
  }
  const notes = input.notes?.trim() || null
  const key = input.idempotencyKey?.trim()
  if (key && key.length > 200) throw badRequest('VALIDATION_ERROR', 'idempotencyKey must be at most 200 characters')
  const work = (): Record<string, unknown> => {
    const existing = getOpenShiftRow(ctx.db, ctx.actor.storeId)
    if (existing) {
      throw conflict('SHIFT_ALREADY_OPEN', 'A shift is already open for this store; close it before opening another', { shiftId: existing.id })
    }
    const now = ctx.now()
    const nowIso = now.toISOString()
    const id = newId()
    run(
      ctx.db,
      `INSERT INTO shifts(id, store_id, status, opened_by, opened_at, opening_cash_paise, notes)
       VALUES (?, ?, 'open', ?, ?, ?, ?)`,
      id,
      ctx.actor.storeId,
      ctx.actor.userId,
      nowIso,
      input.openingCashPaise,
      notes,
    )
    appendCashMovement(ctx.db, {
      storeId: ctx.actor.storeId,
      shiftId: id,
      type: 'opening',
      amountPaise: input.openingCashPaise,
      referenceType: 'shift',
      referenceId: id,
      note: 'Opening cash',
      createdBy: ctx.actor.userId,
      now,
    })
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'shift.opened',
      entityType: 'shift',
      entityId: id,
      after: { openingCashPaise: input.openingCashPaise, notes },
      now,
    })
    const shift = getShiftRow(ctx.db, ctx.actor.storeId, id)
    return { shift: shiftView(ctx.db, shift), expectedCashPaise: input.openingCashPaise }
  }
  if (!key) return withImmediate(ctx.db, work)
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key, operationType: 'shift.open', payload: { openingCashPaise: input.openingCashPaise, notes }, now: ctx.now() },
    work,
  )
}

export interface CloseShiftInput {
  countedCashPaise: number
  varianceReason?: string | null
  notes?: string | null
  /** Required for the money close (body or Idempotency-Key header): a retry replays; a different payload conflicts. */
  idempotencyKey?: string
}

export function closeShift(ctx: ServiceContext, shiftId: string, input: CloseShiftInput): Record<string, unknown> {
  assertPermission(ctx, 'shift.close')
  if (!Number.isInteger(input.countedCashPaise) || input.countedCashPaise < 0) {
    throw badRequest('INVALID_AMOUNT', 'Counted cash must be a non-negative integer paise amount')
  }
  const reason = input.varianceReason?.trim() || null
  const key = input.idempotencyKey?.trim()
  if (!key) throw badRequest('VALIDATION_ERROR', 'idempotencyKey is required for shift close')
  if (key.length > 200) throw badRequest('VALIDATION_ERROR', 'idempotencyKey must be at most 200 characters')

  const work = (): Record<string, unknown> => {
    const shift = getShiftRow(ctx.db, ctx.actor.storeId, shiftId)
    if (shift.status !== 'open') {
      throw conflict('SHIFT_ALREADY_CLOSED', 'This shift is already closed and cannot be closed again', { shiftId })
    }
    const now = ctx.now()
    const expected = expectedCashForShift(ctx.db, shift)
    const variance = input.countedCashPaise - expected
    if (variance !== 0 && !reason) {
      throw badRequest('VARIANCE_REASON_REQUIRED', 'A variance reason is required when counted cash differs from expected cash', {
        expectedCashPaise: expected,
        countedCashPaise: input.countedCashPaise,
        variancePaise: variance,
      })
    }
    const notes = input.notes === undefined ? shift.notes : (input.notes?.trim() || null)
    const changed = run(
      ctx.db,
      `UPDATE shifts SET status = 'closed', closed_by = ?, closed_at = ?, counted_cash_paise = ?, expected_cash_paise = ?, variance_paise = ?,
         variance_reason = ?, notes = ? WHERE id = ? AND store_id = ? AND status = 'open'`,
      ctx.actor.userId,
      now.toISOString(),
      input.countedCashPaise,
      expected,
      variance,
      variance === 0 ? null : reason,
      notes,
      shift.id,
      ctx.actor.storeId,
    )
    if (changed !== 1) throw conflict('SHIFT_ALREADY_CLOSED', 'This shift was closed concurrently')
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'shift.closed',
      entityType: 'shift',
      entityId: shift.id,
      before: { status: shift.status, openingCashPaise: shift.opening_cash_paise },
      after: {
        status: 'closed',
        expectedCashPaise: expected,
        countedCashPaise: input.countedCashPaise,
        variancePaise: variance,
        varianceReason: variance === 0 ? null : reason,
      },
      now,
    })
    const closed = getShiftRow(ctx.db, ctx.actor.storeId, shift.id)
    return shiftSummary(ctx.db, ctx.actor.storeId, closed, { includeCogs: actorCanSeeCogs(ctx) })
  }

  return withIdempotentOperation(
    ctx.db,
    {
      storeId: ctx.actor.storeId,
      key,
      operationType: 'shift.close',
      payload: { shiftId, countedCashPaise: input.countedCashPaise, varianceReason: reason, notes: input.notes ?? null },
      now: ctx.now(),
    },
    work,
  )
}

export function getCurrentShift(ctx: ServiceContext): Record<string, unknown> {
  // Cash in the drawer (opening/expected) is shift/financial data: only shift or financial-report
  // holders may read the current shift. Stock clerks and other roles without these permissions are denied.
  assertAnyPermission(ctx, ['shift.open', 'shift.close', 'report.financial'], 'Viewing the current shift requires shift.open, shift.close or report.financial')
  const row = getOpenShiftRow(ctx.db, ctx.actor.storeId)
  if (!row) return { shift: null, expectedCashPaise: null }
  const view = shiftView(ctx.db, row, displayNames(ctx.db, [row.opened_by]))
  return { shift: view, expectedCashPaise: view.expectedCashPaise as number }
}

/**
 * Full shift closing report: drawer cash reconciliation plus tender totals and
 * shift sales. Pending digital tenders are listed separately and never treated
 * as cash/settled. Also flags any cash rows inserted after a closed shift's
 * `closed_at` (post-close drift written outside the service boundary).
 */
export function shiftSummary(db: Db, storeId: string, shift: ShiftRow, options: { includeCogs?: boolean } = {}): Record<string, unknown> {
  const includeCogs = options.includeCogs === true
  const names = displayNames(db, [shift.opened_by, shift.closed_by])
  const cashRows = all<CashMovementRow>(db, 'SELECT * FROM cash_movements WHERE store_id = ? AND shift_id = ? ORDER BY created_at ASC, rowid ASC', storeId, shift.id)
  const openingRows = cashRows.filter((r) => r.type === 'opening')
  const nonOpeningRows = cashRows.filter((r) => r.type !== 'opening')
  const nonOpeningNet = nonOpeningRows.reduce((sum, r) => sum + Number(r.amount_paise), 0)
  const allMovementsTotal = cashRows.reduce((sum, r) => sum + Number(r.amount_paise), 0)
  const computedExpected = Number(shift.opening_cash_paise) + nonOpeningNet
  const expected = shift.status === 'closed' && shift.expected_cash_paise !== null ? Number(shift.expected_cash_paise) : computedExpected

  const byType = new Map<string, { type: string; count: number; amountPaise: number }>()
  for (const row of cashRows) {
    const entry = byType.get(row.type) ?? { type: row.type, count: 0, amountPaise: 0 }
    entry.count += 1
    entry.amountPaise += Number(row.amount_paise)
    byType.set(row.type, entry)
  }
  const cashByType = [...byType.values()].sort((a, b) => a.type.localeCompare(b.type))

  const isRefundType = (type: string) => /(refund|return)/i.test(type)
  const refundCashMovementPaise = cashRows.filter((r) => isRefundType(r.type)).reduce((sum, r) => sum + Number(r.amount_paise), 0)
  const expenseCashMovementPaise = cashRows.filter((r) => r.type === 'expense').reduce((sum, r) => sum + Number(r.amount_paise), 0)

  const expenseRows = all<ExpenseRow>(db, 'SELECT * FROM expenses WHERE store_id = ? AND shift_id = ? ORDER BY created_at ASC, rowid ASC', storeId, shift.id)
  const expenseRowsTotal = expenseRows.reduce((sum, r) => sum + Number(r.amount_paise), 0)

  const sales = one<{
    c: number
    gross: number
    discount: number
    taxable: number
    cgst: number
    sgst: number
    igst: number
    roundoff: number
    total: number
    cogs: number
  }>(
    db,
    `SELECT COUNT(*) AS c, COALESCE(SUM(gross_paise),0) AS gross, COALESCE(SUM(discount_paise),0) AS discount,
            COALESCE(SUM(taxable_paise),0) AS taxable, COALESCE(SUM(cgst_paise),0) AS cgst, COALESCE(SUM(sgst_paise),0) AS sgst,
            COALESCE(SUM(igst_paise),0) AS igst, COALESCE(SUM(roundoff_paise),0) AS roundoff, COALESCE(SUM(total_paise),0) AS total,
            COALESCE(SUM(cogs_paise),0) AS cogs
     FROM sales WHERE store_id = ? AND shift_id = ? AND status = 'posted'`,
    storeId,
    shift.id,
  )

  const tenderRows = all<{ mode: string; status: string; c: number; amount: number }>(
    db,
    `SELECT t.mode AS mode, t.status AS status, COUNT(*) AS c, COALESCE(SUM(t.amount_paise),0) AS amount
     FROM tenders t JOIN sales s ON s.id = t.sale_id
     WHERE s.store_id = ? AND s.shift_id = ? AND s.status = 'posted'
     GROUP BY t.mode, t.status
     ORDER BY t.mode, t.status`,
    storeId,
    shift.id,
  )
  const modeMap = new Map<string, { mode: string; count: number; totalPaise: number; confirmedPaise: number; pendingPaise: number; failedPaise: number; refundedPaise: number }>()
  for (const r of tenderRows) {
    const entry = modeMap.get(r.mode) ?? { mode: r.mode, count: 0, totalPaise: 0, confirmedPaise: 0, pendingPaise: 0, failedPaise: 0, refundedPaise: 0 }
    entry.count += Number(r.c)
    entry.totalPaise += Number(r.amount)
    if (r.status === 'confirmed') entry.confirmedPaise += Number(r.amount)
    else if (r.status === 'pending') entry.pendingPaise += Number(r.amount)
    else if (r.status === 'failed') entry.failedPaise += Number(r.amount)
    else if (r.status === 'refunded') entry.refundedPaise += Number(r.amount)
    modeMap.set(r.mode, entry)
  }
  const tenderTotals = [...modeMap.values()]

  let pendingDigitalPaise = 0
  let pendingDigitalCount = 0
  const pendingDigitalByMode: Array<{ mode: string; count: number; amountPaise: number }> = []
  for (const r of tenderRows) {
    if (r.status === 'pending' && (r.mode === 'upi' || r.mode === 'card')) {
      pendingDigitalPaise += Number(r.amount)
      pendingDigitalCount += Number(r.c)
      pendingDigitalByMode.push({ mode: r.mode, count: Number(r.c), amountPaise: Number(r.amount) })
    }
  }

  // Drift detection for closed shifts: nothing should be inserted after close.
  let postCloseCashMovements = 0
  let postCloseExpenseRows = 0
  if (shift.status === 'closed' && shift.closed_at) {
    postCloseCashMovements = cashRows.filter((r) => r.created_at > (shift.closed_at as string)).length
    postCloseExpenseRows = expenseRows.filter((r) => r.created_at > (shift.closed_at as string)).length
  }

  const variance = shift.status === 'closed' && shift.variance_paise !== null ? Number(shift.variance_paise) : null
  const counted = shift.counted_cash_paise === null ? null : Number(shift.counted_cash_paise)

  return {
    shift: shiftView(db, shift, names),
    openingCashPaise: Number(shift.opening_cash_paise),
    expectedCashPaise: expected,
    computedExpectedCashPaise: computedExpected,
    countedCashPaise: counted,
    variancePaise: variance,
    computedVariancePaise: counted === null ? null : counted - computedExpected,
    varianceReason: shift.variance_reason,
    cashMovements: cashRows.map(cashMovementView),
    cashByType,
    cashMovementsTotalPaise: allMovementsTotal,
    openingMovementRows: openingRows.length,
    netCashMovementsPaise: nonOpeningNet,
    refundsPaise: -refundCashMovementPaise,
    refundCashMovementPaise,
    expenses: expenseRows.map(expenseView),
    expensesTotalPaise: expenseRowsTotal,
    cashMovementExpensesPaise: -expenseCashMovementPaise,
    sales: {
      count: Number(sales?.c ?? 0),
      grossPaise: Number(sales?.gross ?? 0),
      discountPaise: Number(sales?.discount ?? 0),
      taxablePaise: Number(sales?.taxable ?? 0),
      cgstPaise: Number(sales?.cgst ?? 0),
      sgstPaise: Number(sales?.sgst ?? 0),
      igstPaise: Number(sales?.igst ?? 0),
      roundoffPaise: Number(sales?.roundoff ?? 0),
      totalPaise: Number(sales?.total ?? 0),
      ...(includeCogs ? { cogsPaise: Number(sales?.cogs ?? 0) } : {}),
    },
    // COGS/margin is owner/accountant/profit-report data: omitted (not zero) for e.g. a cashier closing the till.
    ...(includeCogs ? {} : { cogsRedacted: true }),
    totalSalesPaise: Number(sales?.total ?? 0),
    salesCount: Number(sales?.c ?? 0),
    tenderTotals,
    tenderTotalsByModeStatus: tenderRows.map((r) => ({ mode: r.mode, status: r.status, count: Number(r.c), amountPaise: Number(r.amount) })),
    pendingDigital: { count: pendingDigitalCount, amountPaise: pendingDigitalPaise, byMode: pendingDigitalByMode, excludedFromCash: true },
    pendingDigitalPaise,
    pendingDigitalCount,
    reconciliation: {
      expectedCashFormula: 'openingCashPaise + sum(cash_movements.amount_paise where type <> opening)',
      openingCashPaise: Number(shift.opening_cash_paise),
      netCashMovementsPaise: nonOpeningNet,
      cashMovementsTotalPaise: allMovementsTotal,
      expensesTotalPaise: expenseRowsTotal,
      cashMovementExpensesPaise: -expenseCashMovementPaise,
      expenseRowsMatchCashMovements: expenseRowsTotal === -expenseCashMovementPaise,
      pendingDigitalExcludedFromCash: true,
      postCloseCashMovements,
      postCloseExpenseRows,
      postCloseChangeDetected: postCloseCashMovements > 0 || postCloseExpenseRows > 0,
    },
  }
}

/** COGS on the shift closing report is visible to financial/profit report holders only (not plain shift.close). */
function actorCanSeeCogs(ctx: ServiceContext): boolean {
  return ctx.actor.permissions.has('report.financial') || ctx.actor.permissions.has('report.profit')
}

export function getShiftSummary(ctx: ServiceContext, shiftId: string): Record<string, unknown> {
  assertAnyPermission(ctx, ['shift.close', 'report.financial'], 'Viewing a shift summary requires shift.close or report.financial')
  const shift = getShiftRow(ctx.db, ctx.actor.storeId, shiftId)
  return shiftSummary(ctx.db, ctx.actor.storeId, shift, { includeCogs: actorCanSeeCogs(ctx) })
}

export interface ListShiftsInput {
  status?: 'open' | 'closed'
  from?: string
  to?: string
  openedBy?: string
  limit?: number
  offset?: number
}

export function listShifts(ctx: ServiceContext, input: ListShiftsInput = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['shift.close', 'report.financial'], 'Listing shifts requires shift.close or report.financial')
  const { limit, offset } = page(input)
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (input.status) {
    if (input.status !== 'open' && input.status !== 'closed') throw badRequest('VALIDATION_ERROR', 'status must be open or closed')
    where.push('status = ?')
    params.push(input.status)
  }
  if (input.from) {
    if (!isIsoDate(input.from)) throw badRequest('INVALID_DATE', 'from must be a real ISO date (YYYY-MM-DD)')
    where.push('substr(opened_at, 1, 10) >= ?')
    params.push(input.from)
  }
  if (input.to) {
    if (!isIsoDate(input.to)) throw badRequest('INVALID_DATE', 'to must be a real ISO date (YYYY-MM-DD)')
    where.push('substr(opened_at, 1, 10) <= ?')
    params.push(input.to)
  }
  if (input.openedBy) {
    where.push('opened_by = ?')
    params.push(input.openedBy)
  }
  const whereSql = where.join(' AND ')
  const total = Number(one<{ c: number }>(ctx.db, `SELECT COUNT(*) AS c FROM shifts WHERE ${whereSql}`, ...params)?.c ?? 0)
  const rows = all<ShiftRow>(ctx.db, `SELECT * FROM shifts WHERE ${whereSql} ORDER BY opened_at DESC, rowid DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
  const names = displayNames(ctx.db, rows.flatMap((r) => [r.opened_by, r.closed_by]))
  return {
    items: rows.map((r) => shiftView(ctx.db, r, names)),
    total,
    limit,
    offset,
    currentShiftId: getOpenShiftRow(ctx.db, ctx.actor.storeId)?.id ?? null,
    definitions: {
      dateFilter:
        'from/to filter on the UTC date of shifts.opened_at (not a business_date column; shifts have no business date). Reports and the dashboard filter by business_date.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* expense services                                                    */
/* ------------------------------------------------------------------ */

export interface CreateExpenseInput {
  category: string
  amountPaise: number
  note?: string | null
  paidTo?: string | null
  shiftId?: string | null
  /** Required for money postings: a retry with the same key returns the original response and posts nothing new. */
  idempotencyKey?: string
}

export function createExpense(ctx: ServiceContext, input: CreateExpenseInput): Record<string, unknown> {
  assertPermission(ctx, 'expense.manage')
  const category = input.category?.trim()
  if (!category) throw badRequest('VALIDATION_ERROR', 'Expense category is required')
  if (category.length > 80) throw badRequest('VALIDATION_ERROR', 'Expense category must be at most 80 characters')
  if (!Number.isInteger(input.amountPaise) || input.amountPaise <= 0) {
    throw badRequest('INVALID_AMOUNT', 'Expense amount must be a positive integer paise value')
  }
  const note = input.note?.trim() || null
  const paidTo = input.paidTo?.trim() || null
  const key = input.idempotencyKey?.trim()
  if (!key) throw badRequest('VALIDATION_ERROR', 'idempotencyKey is required for expense postings')
  if (key.length > 200) throw badRequest('VALIDATION_ERROR', 'idempotencyKey must be at most 200 characters')
  const payload = { category, amountPaise: input.amountPaise, note, paidTo, shiftId: input.shiftId ?? null }
  return withIdempotentOperation(
    ctx.db,
    { storeId: ctx.actor.storeId, key, operationType: 'expense.create', payload, now: ctx.now() },
    () => {
    const shift = resolveOpenShift(ctx.db, ctx.actor.storeId, input.shiftId)
    const now = ctx.now()
    const id = newId()
    run(
      ctx.db,
      `INSERT INTO expenses(id, store_id, shift_id, category, amount_paise, note, paid_to, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      ctx.actor.storeId,
      shift.id,
      category,
      input.amountPaise,
      note,
      paidTo,
      ctx.actor.userId,
      now.toISOString(),
    )
    appendCashMovement(ctx.db, {
      storeId: ctx.actor.storeId,
      shiftId: shift.id,
      type: 'expense',
      amountPaise: -input.amountPaise,
      referenceType: 'expense',
      referenceId: id,
      note: note ?? category,
      createdBy: ctx.actor.userId,
      now,
    })
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'expense.created',
      entityType: 'expense',
      entityId: id,
      after: { shiftId: shift.id, category, amountPaise: input.amountPaise, note, paidTo },
      now,
    })
    const row = one<ExpenseRow>(ctx.db, 'SELECT * FROM expenses WHERE id = ?', id) as ExpenseRow
    return { expense: expenseView(row), shiftId: shift.id, expectedCashPaise: expectedCashForShift(ctx.db, getShiftRow(ctx.db, ctx.actor.storeId, shift.id)) }
  },
  )
}

export interface ListExpensesInput {
  shiftId?: string
  category?: string
  from?: string
  to?: string
  limit?: number
  offset?: number
}

export function listExpenses(ctx: ServiceContext, input: ListExpensesInput = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['expense.manage', 'shift.close', 'report.financial'], 'Listing expenses requires expense.manage, shift.close or report.financial')
  const { limit, offset } = page(input)
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (input.shiftId) {
    where.push('shift_id = ?')
    params.push(input.shiftId)
  }
  if (input.category) {
    where.push('category = ?')
    params.push(input.category)
  }
  if (input.from) {
    if (!isIsoDate(input.from)) throw badRequest('INVALID_DATE', 'from must be a real ISO date (YYYY-MM-DD)')
    where.push('substr(created_at, 1, 10) >= ?')
    params.push(input.from)
  }
  if (input.to) {
    if (!isIsoDate(input.to)) throw badRequest('INVALID_DATE', 'to must be a real ISO date (YYYY-MM-DD)')
    where.push('substr(created_at, 1, 10) <= ?')
    params.push(input.to)
  }
  const whereSql = where.join(' AND ')
  const total = Number(one<{ c: number }>(ctx.db, `SELECT COUNT(*) AS c FROM expenses WHERE ${whereSql}`, ...params)?.c ?? 0)
  const rows = all<ExpenseRow>(ctx.db, `SELECT * FROM expenses WHERE ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`, ...params, limit, offset)
  return {
    items: rows.map(expenseView),
    total,
    limit,
    offset,
    definitions: {
      dateFilter:
        'from/to filter on the UTC date of expenses.created_at (expenses have no business_date column; the linked shift carries the business day). Reports and the dashboard filter by business_date.',
    },
  }
}

/** Exported for tests and other services that need the store's declared date. */
export { businessDate }
