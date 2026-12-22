/**
 * Reporting services: owner dashboard, inventory valuation, sales, GST tax
 * register, COGS/gross profit and operator audit (RPT-01..04, FIN-04/05).
 *
 * Conventions:
 *  - All money is integer paise; no floating point arithmetic is used for money.
 *  - Reports are read-only. CSV exports append one `report.exported` audit event
 *    (the only write) and carry the exported row count in `X-Report-Row-Count`.
 *  - Definitions for every metric are returned in the `definitions` block so a
 *    report figure can always be traced to its source rows.
 *  - Date filters are real ISO dates, inclusive, and capped at 366 days.
 */
import { withImmediate, type Db } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest } from '../../shared/errors'
import { addDays, daysBetween, isIsoDate } from '../../shared/dates'
import { allocateByWeights, roundHalfUp } from '../../shared/money'
import { writeAudit } from '../audit'
import { assertAnyPermission, expectedCashForShift, getOpenShiftRow } from './finance'
import { partyDuesSnapshot } from './ledger'
import { getStoreRow } from './platform'

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function all<T>(db: Db, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as unknown as T[]
}

function one<T>(db: Db, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as unknown as T | undefined
}

function num(value: unknown): number {
  return Number(value ?? 0)
}

function page(input: { limit?: number; offset?: number }, defaultLimit = 200, max = 1000): { limit: number; offset: number } {
  const rawLimit = Number(input.limit ?? defaultLimit)
  const rawOffset = Number(input.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), max) : defaultLimit
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  return { limit, offset }
}

export interface CsvExportResult {
  __csv: true
  filename: string
  csv: string
  rowCount: number
}

function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return ''
  let text: string
  if (typeof value === 'number' || typeof value === 'boolean') {
    text = String(value)
  } else {
    text = String(value)
    // CSV formula injection: user-controlled text cells beginning with = + - @ (optionally after
    // whitespace, or a tab/CR) are prefixed with an apostrophe so spreadsheet apps treat them as text.
    // Numeric cells are never prefixed, so negative money values stay numeric.
    if (/^\s*[=+\-@]/.test(text) || /^[\t\r]/.test(text)) text = `'${text}`
  }
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

function toCsv(columns: string[], rows: Array<Record<string, unknown>>): string {
  const lines = [columns.map(csvEscape).join(',')]
  for (const row of rows) lines.push(columns.map((c) => csvEscape(row[c])).join(','))
  return `${lines.join('\n')}\n`
}

function resolveRange(input: { from?: string; to?: string }, storeDate: string, maxDays = 366): { from: string; to: string } {
  const to = input.to ?? storeDate
  const from = input.from ?? `${to.slice(0, 8)}01`
  if (!isIsoDate(from)) throw badRequest('INVALID_DATE', 'from must be a real ISO date (YYYY-MM-DD)')
  if (!isIsoDate(to)) throw badRequest('INVALID_DATE', 'to must be a real ISO date (YYYY-MM-DD)')
  if (from > to) throw badRequest('INVALID_DATE_RANGE', 'from must not be after to')
  if (daysBetween(from, to) > maxDays) throw badRequest('DATE_RANGE_TOO_LARGE', `Date range must be at most ${maxDays} days`)
  return { from, to }
}

export function storeInfo(db: Db, storeId: string): Record<string, unknown> {
  const s = getStoreRow(db, storeId)
  return {
    id: s.id,
    name: s.name,
    legalName: s.legal_name,
    address: s.address,
    city: s.city,
    state: s.state,
    stateCode: s.state_code,
    pincode: s.pincode,
    phone: s.phone,
    gstin: s.gstin,
    gstMode: s.gst_mode,
    businessDate: s.business_date,
  }
}

function parseObj(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'string') return {}
  try {
    const value = JSON.parse(raw) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function pickString(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return null
}

function auditCsvExport(ctx: ServiceContext, report: string, rowCount: number, metadata: Record<string, unknown>): void {
  // The export audit event is written inside its own BEGIN IMMEDIATE transaction (Q7); it is append-only via the
  // existing audit_events triggers and is committed before the CSV response is sent.
  withImmediate(ctx.db, () => {
    writeAudit(ctx.db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'report.exported',
      entityType: 'report',
      entityId: report,
      metadata: { report, format: 'csv', rowCount, ...metadata },
      now: ctx.now(),
    })
  })
}

/* ------------------------------------------------------------------ */
/* RPT-01 dashboard                                                    */
/* ------------------------------------------------------------------ */

export interface DashboardInput {
  date?: string
}

export function dashboardReport(ctx: ServiceContext, input: DashboardInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'report.dashboard')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const date = input.date ?? businessDate(ctx)
  if (!isIsoDate(date)) throw badRequest('INVALID_DATE', 'date must be a real ISO date (YYYY-MM-DD)')
  const store = storeInfo(db, storeId)
  // RPT-01 field-level protection: cashier/pharmacist hold report.dashboard but not report.financial.
  // Cost/margin, dues, claim values and shift cash details are owner/accountant (report.financial) only.
  const canSeeFinancials = ctx.actor.permissions.has('report.financial')
  const canViewAudit = ctx.actor.permissions.has('report.audit') || ctx.actor.permissions.has('audit.read')

  /* ---- today's sales (posted, non-voided) ---- */
  const salesRow = one<{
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
     FROM sales WHERE store_id = ? AND business_date = ? AND status = 'posted'`,
    storeId,
    date,
  )
  const sales = {
    count: num(salesRow?.c),
    grossPaise: num(salesRow?.gross),
    discountPaise: num(salesRow?.discount),
    taxablePaise: num(salesRow?.taxable),
    cgstPaise: num(salesRow?.cgst),
    sgstPaise: num(salesRow?.sgst),
    igstPaise: num(salesRow?.igst),
    taxPaise: num(salesRow?.cgst) + num(salesRow?.sgst) + num(salesRow?.igst),
    roundoffPaise: num(salesRow?.roundoff),
    totalPaise: num(salesRow?.total),
    cogsPaise: num(salesRow?.cogs),
  }

  /* ---- tenders for the date (posted sales only) ---- */
  const tenderGroups = all<{ mode: string; status: string; c: number; amount: number }>(
    db,
    `SELECT t.mode AS mode, t.status AS status, COUNT(*) AS c, COALESCE(SUM(t.amount_paise),0) AS amount
     FROM tenders t JOIN sales s ON s.id = t.sale_id
     WHERE s.store_id = ? AND s.business_date = ? AND s.status = 'posted'
     GROUP BY t.mode, t.status ORDER BY t.mode, t.status`,
    storeId,
    date,
  )
  const tenderByMode: Record<string, { mode: string; count: number; totalPaise: number; confirmedPaise: number; pendingPaise: number; failedPaise: number; refundedPaise: number }> = {}
  const tenderByStatus: Record<string, { status: string; count: number; amountPaise: number }> = {}
  let tenderConfirmedCollectionsPaise = 0
  let confirmedCreditTendersPaise = 0
  let pendingDigitalPaise = 0
  let pendingDigitalCount = 0
  const pendingDigitalByMode: Record<string, { count: number; amountPaise: number }> = {}
  let failedDigitalPaise = 0
  for (const g of tenderGroups) {
    const amount = num(g.amount)
    const count = num(g.c)
    const mode = tenderByMode[g.mode] ?? { mode: g.mode, count: 0, totalPaise: 0, confirmedPaise: 0, pendingPaise: 0, failedPaise: 0, refundedPaise: 0 }
    mode.count += count
    mode.totalPaise += amount
    if (g.status === 'confirmed') mode.confirmedPaise += amount
    else if (g.status === 'pending') mode.pendingPaise += amount
    else if (g.status === 'failed') mode.failedPaise += amount
    else if (g.status === 'refunded') mode.refundedPaise += amount
    tenderByMode[g.mode] = mode

    const statusEntry = tenderByStatus[g.status] ?? { status: g.status, count: 0, amountPaise: 0 }
    statusEntry.count += count
    statusEntry.amountPaise += amount
    tenderByStatus[g.status] = statusEntry

    if (g.status === 'confirmed' && ['cash', 'upi', 'card'].includes(g.mode)) tenderConfirmedCollectionsPaise += amount
    if (g.status === 'confirmed' && g.mode === 'credit') confirmedCreditTendersPaise += amount
    if (g.status === 'pending' && ['upi', 'card'].includes(g.mode)) {
      pendingDigitalPaise += amount
      pendingDigitalCount += count
      const pd = pendingDigitalByMode[g.mode] ?? { count: 0, amountPaise: 0 }
      pd.count += count
      pd.amountPaise += amount
      pendingDigitalByMode[g.mode] = pd
    }
    if (g.status === 'failed' && ['upi', 'card'].includes(g.mode)) failedDigitalPaise += amount
  }

  /* ---- customer receipts recorded against dues for the date ---- */
  const customerPaymentRow = one<{ c: number; amount: number }>(
    db,
    `SELECT COUNT(*) AS c, COALESCE(SUM(p.amount_paise),0) AS amount
     FROM payments p WHERE p.store_id = ? AND p.party_type = 'customer' AND p.status = 'confirmed' AND p.business_date = ?
       AND p.mode IN ('cash','upi','card','bank')`,
    storeId,
    date,
  )
  const customerPaymentsPaise = num(customerPaymentRow?.amount)
  const collectionsPaise = tenderConfirmedCollectionsPaise + customerPaymentsPaise

  /* ---- party dues (all-time, net of allocations and credits) ---- */
  // Q1: dues use the SAME historical as-of helper as listLedger/ledgerAging, at asOf = the dashboard date.
  const supplierDues = partyDuesSnapshot(db, storeId, 'supplier', date)
  const customerDues = partyDuesSnapshot(db, storeId, 'customer', date)

  /* ---- open shortages ---- */
  const shortageRows = all<{ qty_base: number; cost_micros: number | null }>(
    db,
    `SELECT s.qty_base AS qty_base,
            (SELECT l.landed_cost_micros FROM lots l WHERE l.store_id = s.store_id AND l.product_id = s.product_id
             ORDER BY l.created_at DESC, l.id DESC LIMIT 1) AS cost_micros
     FROM shortages s WHERE s.store_id = ? AND s.status = 'open'`,
    storeId,
  )
  let shortageQtyBase = 0
  let shortageValuePaise = 0
  for (const r of shortageRows) {
    const qty = num(r.qty_base)
    shortageQtyBase += qty
    shortageValuePaise += roundHalfUp(BigInt(Math.max(0, num(r.cost_micros))) * BigInt(qty), 1_000_000n)
  }
  const openShortages = {
    count: shortageRows.length,
    qtyBase: shortageQtyBase,
    valuePaise: shortageValuePaise,
    valueBasis: 'qty_base * latest lot landed cost (micros) per product',
  }

  /* ---- expiry actions (saleable lots, as of the dashboard date) ---- */
  function emptyBucket(): { lots: number; qtyBase: number; valuePaise: number } {
    return { lots: 0, qtyBase: 0, valuePaise: 0 }
  }
  const expired = emptyBucket()
  const expiringWithin30 = emptyBucket()
  const expiringWithin60 = emptyBucket()
  const expiringWithin90 = emptyBucket()
  const returnable = emptyBucket()
  const returnWindowClosed = emptyBucket()
  const termsUnverified = emptyBucket()
  const expiryLotRows = all<{
    id: string
    expiry_date: string
    landed_cost_micros: number
    return_window_days: number
    return_terms_verified: number
    saleable: number
  }>(
    db,
    `SELECT l.id AS id, l.expiry_date AS expiry_date, l.landed_cost_micros AS landed_cost_micros,
            COALESCE(sup.return_window_days, 0) AS return_window_days, COALESCE(sup.return_terms_verified, 0) AS return_terms_verified,
            COALESCE(SUM(m.qty_delta), 0) AS saleable
     FROM lots l
     LEFT JOIN suppliers sup ON sup.id = l.supplier_id AND sup.store_id = l.store_id
     LEFT JOIN stock_movements m ON m.lot_id = l.id AND m.state = 'saleable' AND m.business_date <= ?
     WHERE l.store_id = ?
     GROUP BY l.id HAVING saleable > 0`,
    date,
    storeId,
  )
  const saleableLots = emptyBucket()
  for (const r of expiryLotRows) {
    const qty = num(r.saleable)
    const value = roundHalfUp(BigInt(Math.max(0, num(r.landed_cost_micros))) * BigInt(qty), 1_000_000n)
    const add = (bucket: { lots: number; qtyBase: number; valuePaise: number }) => {
      bucket.lots += 1
      bucket.qtyBase += qty
      bucket.valuePaise += value
    }
    add(saleableLots)
    if (r.expiry_date < date) {
      add(expired)
      continue
    }
    const days = daysBetween(date, r.expiry_date)
    if (days <= 30) add(expiringWithin30)
    if (days <= 60) add(expiringWithin60)
    if (days <= 90) add(expiringWithin90)
    if (num(r.return_terms_verified) === 1) {
      const returnBy = addDays(r.expiry_date, -num(r.return_window_days))
      if (returnBy >= date) add(returnable)
      else add(returnWindowClosed)
    } else {
      add(termsUnverified)
    }
  }
  const expiryActions = {
    asOf: date,
    expired,
    expiringWithin30,
    expiringWithin60,
    expiringWithin90,
    returnable,
    returnWindowClosed,
    termsUnverified,
    saleableLots,
    definitions: {
      expired: 'saleable lots with expiry_date before the dashboard date',
      expiringWithin30: 'saleable lots expiring on or before date + 30 days (cumulative)',
      expiringWithin60: 'saleable lots expiring on or before date + 60 days (cumulative)',
      expiringWithin90: 'saleable lots expiring on or before date + 90 days (cumulative)',
      returnable: 'expiring non-expired saleable lots whose supplier return-by date (expiry - return window) is on/after date and supplier terms are verified',
      returnWindowClosed: 'expiring non-expired saleable lots whose verified return-by date has passed',
      termsUnverified: 'expiring non-expired saleable lots whose supplier return terms are not verified (no assumed recoverable value)',
    },
  }

  /* ---- open supplier claims ---- */
  const claimRows = all<{ status: string; c: number; value: number }>(
    db,
    `SELECT status AS status, COUNT(*) AS c, COALESCE(SUM(expected_value_paise), 0) AS value
     FROM supplier_returns WHERE store_id = ? AND status IN ('draft','dispatched','partially_settled')
     GROUP BY status`,
    storeId,
  )
  const openClaimsByStatusFull = claimRows.map((r) => ({ status: r.status, count: num(r.c), expectedValuePaise: num(r.value) }))
  const openClaimsCount = openClaimsByStatusFull.reduce((s, r) => s + r.count, 0)
  const openClaimsExpectedValuePaise = openClaimsByStatusFull.reduce((s, r) => s + r.expectedValuePaise, 0)
  const openClaims = canSeeFinancials
    ? { count: openClaimsCount, expectedValuePaise: openClaimsExpectedValuePaise, byStatus: openClaimsByStatusFull }
    : { count: openClaimsCount, byStatus: openClaimsByStatusFull.map((r) => ({ status: r.status, count: r.count })), valueRedacted: true }

  /* ---- open shift ---- */
  const shiftRow = getOpenShiftRow(db, storeId)
  let openShift: Record<string, unknown> | null = null
  if (shiftRow) {
    const cashRows = one<{ c: number }>(db, "SELECT COUNT(*) AS c FROM cash_movements WHERE store_id = ? AND shift_id = ?", storeId, shiftRow.id)
    openShift = {
      id: shiftRow.id,
      openedBy: shiftRow.opened_by,
      openedAt: shiftRow.opened_at,
      ...(canSeeFinancials
        ? {
            openingCashPaise: num(shiftRow.opening_cash_paise),
            expectedCashPaise: expectedCashForShift(db, shiftRow),
            cashMovementsCount: num(cashRows?.c),
          }
        : { cashDetailsRedacted: true }),
    }
  }

  // Permission-aware drill-downs (Q4/Q6): every link exists at this head and is callable by the current role
  // (integration tests GET each listed link with the same session and check counts/amounts). Financial links
  // (sales report, tax register, dues aging, audit) are owner/accountant only; report.dashboard-only roles get
  // the operational links (collections, pending-digital tenders, shortages, expiry, claims, open shift).
  const drillDowns: Record<string, string> = {
    collections: `/api/payments?from=${date}&to=${date}`,
    pendingDigital: `/api/reports/tenders?date=${date}&status=pending&modes=upi,card`,
    openShortages: '/api/reports/shortages?status=open',
    expiry: `/api/reports/expiry-actions?asOf=${date}`,
    openClaims: '/api/reports/claims?status=open',
    openShift: shiftRow ? `/api/shifts/${shiftRow.id}/summary` : '/api/shifts/current',
    ...(canSeeFinancials
      ? {
          sales: `/api/reports/sales?from=${date}&to=${date}`,
          salesRegister: `/api/reports/tax?from=${date}&to=${date}`,
          supplierDues: `/api/ledger/aging?partyType=supplier&asOf=${date}`,
          customerDues: `/api/ledger/aging?partyType=customer&asOf=${date}`,
        }
      : {}),
    ...(canViewAudit ? { audit: `/api/reports/audit?from=${date}&to=${date}` } : {}),
  }

  const expiryBucketView = (bucket: { lots: number; qtyBase: number; valuePaise: number }) =>
    canSeeFinancials ? bucket : { lots: bucket.lots, qtyBase: bucket.qtyBase }
  const expiryActionsView = {
    asOf: expiryActions.asOf,
    scope: 'date' as const,
    expired: expiryBucketView(expiryActions.expired),
    expiringWithin30: expiryBucketView(expiryActions.expiringWithin30),
    expiringWithin60: expiryBucketView(expiryActions.expiringWithin60),
    expiringWithin90: expiryBucketView(expiryActions.expiringWithin90),
    returnable: expiryBucketView(expiryActions.returnable),
    returnWindowClosed: expiryBucketView(expiryActions.returnWindowClosed),
    termsUnverified: expiryBucketView(expiryActions.termsUnverified),
    saleableLots: expiryBucketView(expiryActions.saleableLots),
    definitions: expiryActions.definitions,
  }
  const openShortagesView = canSeeFinancials
    ? { ...openShortages, scope: 'current' as const }
    : { count: openShortages.count, qtyBase: openShortages.qtyBase, valueRedacted: true, scope: 'current' as const }
  const openClaimsView = { ...openClaims, scope: 'current' as const }
  const openShiftView = openShift ? { ...openShift, scope: 'current' as const } : null

  // Q4 field policy: owner/accountant only (report.financial) for the sales block + top-level aliases, dues,
  // COGS, claim/expiry/shortage valuations and the financial drill-downs. Non-financial dashboard holders get an
  // explicit redacted safe subset: omitted fields are absent, never zero.
  const redactedFields = [
    'sales (entire block) and salesCount/grossSalesPaise/taxableSalesPaise/salesTaxPaise/salesTotalPaise/salesCogsPaise',
    'dues',
    'supplierDues',
    'customerDues',
    'supplierDuesPaise',
    'customerDuesPaise',
    'openShortages.valuePaise',
    'openShortageValuePaise',
    'expiryActions.*.valuePaise',
    'openClaims.expectedValuePaise',
    'openClaims.byStatus[].expectedValuePaise',
    'openClaimValuePaise',
    'openShift.openingCashPaise',
    'openShift.expectedCashPaise',
    'openShift.cashMovementsCount',
    'financial drill-down links (sales, salesRegister, supplierDues, customerDues, audit)',
  ]
  const redaction = {
    financialFieldsRedacted: !canSeeFinancials,
    financialsRedacted: !canSeeFinancials,
    requiredPermission: 'report.financial',
    omitted: canSeeFinancials ? [] : redactedFields,
    note: canSeeFinancials
      ? 'Full dashboard; caller holds report.financial.'
      : 'Redacted for roles without report.financial (cashier/pharmacist). Omitted fields are absent, not zero. The safe subset keeps operational collections/tenders/pending digital, shortage/expiry quantities and counts, claim counts, open-shift identity (cash details redacted) and the drill-downs this role can call.',
  }

  return {
    date,
    store,
    generatedAt: ctx.now().toISOString(),
    ...(canSeeFinancials
      ? {
          sales,
          salesCount: sales.count,
          grossSalesPaise: sales.grossPaise,
          taxableSalesPaise: sales.taxablePaise,
          salesTaxPaise: sales.taxPaise,
          salesTotalPaise: sales.totalPaise,
          salesCogsPaise: sales.cogsPaise,
        }
      : {}),
    collections: {
      totalPaise: collectionsPaise,
      confirmedTenderCollectionsPaise: tenderConfirmedCollectionsPaise,
      customerPaymentsPaise,
      customerPaymentCount: num(customerPaymentRow?.c),
      confirmedCreditTendersPaise,
      creditIsNotCollection: true,
      scope: 'date' as const,
    },
    collectionsPaise,
    tenders: {
      byMode: Object.values(tenderByMode).sort((a, b) => a.mode.localeCompare(b.mode)),
      byStatus: Object.values(tenderByStatus).sort((a, b) => a.status.localeCompare(b.status)),
    },
    pendingDigital: {
      count: pendingDigitalCount,
      amountPaise: pendingDigitalPaise,
      byMode: Object.entries(pendingDigitalByMode).map(([mode, v]) => ({ mode, ...v })),
      excludedFromCollections: true,
      failedDigitalPaise,
      scope: 'date' as const,
    },
    pendingDigitalPaise,
    ...(canSeeFinancials
      ? {
          dues: { supplier: supplierDues, customer: customerDues },
          supplierDues,
          customerDues,
          supplierDuesPaise: supplierDues.totalPaise,
          customerDuesPaise: customerDues.totalPaise,
        }
      : {}),
    openShortages: openShortagesView,
    openShortageCount: openShortages.count,
    ...(canSeeFinancials ? { openShortageValuePaise: openShortages.valuePaise } : {}),
    expiryActions: expiryActionsView,
    openClaims: openClaimsView,
    openClaimCount: openClaims.count,
    ...(canSeeFinancials ? { openClaimValuePaise: openClaimsExpectedValuePaise } : {}),
    openShift: openShiftView,
    drillDowns,
    financialsRedacted: !canSeeFinancials,
    redactedFields: canSeeFinancials ? [] : redactedFields,
    redaction,
    scopes: {
      sales: 'date (sales block and aliases; owner/accountant only)',
      collections: 'date',
      pendingDigital: 'date',
      supplierDues: 'as-of-date (asOf = dashboard date; same helper as listLedger/ledgerAging)',
      customerDues: 'as-of-date (asOf = dashboard date; same helper as listLedger/ledgerAging)',
      openShortages: 'current (actionable queue, not date-scoped)',
      expiryActions: 'date',
      openClaims: 'current (actionable queue, not date-scoped)',
      openShift: 'current (the store\'s open shift now, not date-scoped)',
    },
    definitions: {
      sales: "Owner/accountant only: today's posted, non-voided sales for the business date (gross, discount, taxable, GST split, round-off, total, COGS). Omitted for roles without report.financial.",
      collections:
        'Confirmed cash/UPI/card tenders on posted sales dated the business date PLUS confirmed customer receipts (cash/UPI/card/bank) recorded with business_date = date. Credit tenders and supplier payments are excluded; pending digital is excluded.',
      pendingDigital: 'Pending UPI/card tenders on posted sales dated the business date. Never treated as settled cash or collections.',
      supplierDues:
        'Historical supplier net payable AS OF the dashboard date (asOf = date, same snapshot helper as listLedger?asOf and ledgerAging?asOf): positive supplier entries with doc_date <= date, less allocations whose parent payment business_date <= date and whose bill doc_date <= date, minus unapplied payments and unapplied credit notes; reconciles to SUM(supplier ledger entries in snapshot). Omitted for roles without report.financial.',
      customerDues:
        'Historical customer net receivable AS OF the dashboard date (asOf = date, same snapshot helper as listLedger?asOf and ledgerAging?asOf). Omitted for roles without report.financial.',
      openShortages: 'Current open shortage rows (status = open, not date-scoped); value is qty_base * latest lot landed cost per product and is shown only to report.financial holders.',
      expiryActions:
        'Saleable lot balances as of date (stock_movements.business_date <= date) bucketed by expiry; returnable/return-window-closed applies verified supplier return windows; unverified terms are reported separately with no assumed recovery. Cost values are shown only to report.financial holders; lots/quantities remain visible.',
      openClaims: 'Current supplier_returns rows in draft, dispatched or partially_settled (not date-scoped); expected value is shown only to report.financial holders.',
      openShift: "The store's current open shift (not date-scoped). Opening/expected drawer cash and cash-movement count are shown only to report.financial holders on the dashboard; the same data is available to shift.open/shift.close holders via /api/shifts/current and /api/shifts/:id/summary.",
      fieldProtection:
        'report.dashboard holders without report.financial (cashier, pharmacist) receive a redacted safe subset: the sales block and its aliases, dues, COGS, cost/claim/expiry valuations and shift cash details are omitted (financialsRedacted = true plus redactedFields), never replaced with zeros. Operational collections, tenders, pending digital, shortage/expiry counts+quantities, claim counts, open-shift identity and accessible drill-downs stay.',
      scopes:
        'date = scoped to the dashboard date (sales, collections, pendingDigital, expiryActions); as-of-date = historical snapshot at the dashboard date (dues); current = current actionable queue not date-scoped (openShortages, openClaims, openShift).',
      drillDowns:
        'Permission-aware source links: only routes existing at this head and callable by the current role are listed. Financial links (sales report, tax register, dues aging, audit) are present only for report.financial / audit roles. Integration tests GET every listed link with the same session and check the source rows/counts.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* RPT-02 inventory valuation, availability and movement               */
/* ------------------------------------------------------------------ */

const STOCK_STATES = ['saleable', 'reserved', 'quarantined', 'expired', 'recalled', 'returned', 'disposed', 'in_transit'] as const
type StockState = (typeof STOCK_STATES)[number]

export interface InventoryReportInput {
  asOf?: string
  productId?: string
  supplierId?: string
  rack?: string
  status?: string
  /** expired | within30 | within60 | within90 (relative to asOf) */
  expiryBucket?: string
  format?: 'json' | 'csv'
  limit?: number
  offset?: number
}

const INVENTORY_CSV_COLUMNS = [
  'productId',
  'skuCode',
  'productName',
  'lotId',
  'batchNo',
  'expiryDate',
  'rack',
  'stateSaleable',
  'stateReserved',
  'stateQuarantined',
  'stateExpired',
  'stateRecalled',
  'stateReturned',
  'stateDisposed',
  'stateInTransit',
  'totalQtyBase',
  'unitCostMicros',
  'costValuePaise',
  'saleableValuePaise',
  'quarantinedValuePaise',
  'otherValuePaise',
]

export function inventoryReport(ctx: ServiceContext, input: InventoryReportInput = {}): Record<string, unknown> | CsvExportResult {
  assertPermission(ctx, 'report.inventory')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const asOf = input.asOf ?? businessDate(ctx)
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  const format = input.format ?? 'json'
  if (format !== 'json' && format !== 'csv') throw badRequest('VALIDATION_ERROR', 'format must be json or csv')
  if (input.status) {
    const allowed = ['in_stock', 'empty', ...STOCK_STATES]
    if (!allowed.includes(input.status)) throw badRequest('VALIDATION_ERROR', `status must be one of: ${allowed.join(', ')}`)
  }
  if (input.expiryBucket) {
    if (!['expired', 'within30', 'within60', 'within90'].includes(input.expiryBucket)) {
      throw badRequest('VALIDATION_ERROR', 'expiryBucket must be expired, within30, within60 or within90')
    }
  }

  const stateSelect = STOCK_STATES.map((s) => `COALESCE(SUM(CASE WHEN m.state = '${s}' THEN m.qty_delta ELSE 0 END), 0) AS ${s}`).join(', ')
  const where: string[] = ['l.store_id = ?']
  const params: unknown[] = [asOf, storeId]
  if (input.productId) {
    where.push('l.product_id = ?')
    params.push(input.productId)
  }
  if (input.supplierId) {
    where.push('l.supplier_id = ?')
    params.push(input.supplierId)
  }
  if (input.rack) {
    where.push('COALESCE(l.rack, p.default_rack) = ?')
    params.push(input.rack)
  }
  const rows = all<Record<string, unknown> & { id: string; product_id: string; batch_no: string; expiry_date: string; landed_cost_micros: number; mrp_paise: number; sku_code: string; product_name: string; rack: string | null }>(
    db,
    `SELECT l.id AS id, l.product_id AS product_id, l.batch_no AS batch_no, l.expiry_date AS expiry_date,
            l.landed_cost_micros AS landed_cost_micros, l.mrp_paise AS mrp_paise, l.supplier_id AS supplier_id,
            p.sku_code AS sku_code, p.name AS product_name, COALESCE(l.rack, p.default_rack) AS rack,
            ${stateSelect}
     FROM lots l JOIN products p ON p.id = l.product_id
     LEFT JOIN stock_movements m ON m.lot_id = l.id AND m.business_date <= ?
     WHERE ${where.join(' AND ')}
     GROUP BY l.id
     ORDER BY p.sku_code ASC, l.expiry_date ASC, l.id ASC`,
    ...params,
  )

  const costValue = (micros: number, qty: number): number => roundHalfUp(BigInt(Math.max(0, Math.trunc(micros))) * BigInt(Math.trunc(qty)), 1_000_000n)

  interface LotReport {
    productId: string
    skuCode: string
    productName: string
    lotId: string
    batchNo: string
    expiryDate: string
    rack: string | null
    supplierId: string | null
    mrpPaise: number
    unitCostMicros: number
    states: Record<StockState, number>
    totalQtyBase: number
    costValuePaise: number
    saleableValuePaise: number
    quarantinedValuePaise: number
    otherValuePaise: number
    expired: boolean
  }

  const allLots: LotReport[] = rows.map((r) => {
    const states = Object.fromEntries(STOCK_STATES.map((s) => [s, num(r[s])])) as Record<StockState, number>
    const totalQty = STOCK_STATES.reduce((sum, s) => sum + states[s], 0)
    const micros = num(r.landed_cost_micros)
    const totalValue = costValue(micros, totalQty)
    const saleableValue = costValue(micros, states.saleable)
    const quarantinedValue = costValue(micros, states.quarantined)
    return {
      productId: String(r.product_id),
      skuCode: String(r.sku_code),
      productName: String(r.product_name),
      lotId: String(r.id),
      batchNo: String(r.batch_no),
      expiryDate: String(r.expiry_date),
      rack: r.rack === null || r.rack === undefined ? null : String(r.rack),
      supplierId: r.supplier_id === null || r.supplier_id === undefined ? null : String(r.supplier_id),
      mrpPaise: num(r.mrp_paise),
      unitCostMicros: micros,
      states,
      totalQtyBase: totalQty,
      costValuePaise: totalValue,
      saleableValuePaise: saleableValue,
      quarantinedValuePaise: quarantinedValue,
      otherValuePaise: totalValue - saleableValue - quarantinedValue,
      expired: String(r.expiry_date) < asOf,
    }
  })

  const filteredLots = allLots.filter((lot) => {
    if (input.expiryBucket) {
      const expired = lot.expiryDate < asOf
      const days = expired ? 0 : daysBetween(asOf, lot.expiryDate)
      if (input.expiryBucket === 'expired') {
        if (!expired) return false
      } else {
        if (expired) return false
        if (input.expiryBucket === 'within30' && days > 30) return false
        if (input.expiryBucket === 'within60' && days > 60) return false
        if (input.expiryBucket === 'within90' && days > 90) return false
      }
    }
    if (!input.status) return true
    if (input.status === 'in_stock') return lot.totalQtyBase > 0
    if (input.status === 'empty') return lot.totalQtyBase === 0
    return lot.states[input.status as StockState] > 0
  })

  const totals = {
    lots: filteredLots.length,
    qtyBase: filteredLots.reduce((s, l) => s + l.totalQtyBase, 0),
    costValuePaise: filteredLots.reduce((s, l) => s + l.costValuePaise, 0),
    saleableQtyBase: filteredLots.reduce((s, l) => s + l.states.saleable, 0),
    saleableValuePaise: filteredLots.reduce((s, l) => s + l.saleableValuePaise, 0),
    quarantinedQtyBase: filteredLots.reduce((s, l) => s + l.states.quarantined, 0),
    quarantinedValuePaise: filteredLots.reduce((s, l) => s + l.quarantinedValuePaise, 0),
    otherValuePaise: filteredLots.reduce((s, l) => s + l.otherValuePaise, 0),
  }

  /* ---- fast / slow movement: posted base units sold in the 30 / 90 days ending asOf ---- */
  const salesWindow30 = addDays(asOf, -30)
  const salesWindow90 = addDays(asOf, -90)
  const activityRows = all<{ product_id: string; qty30: number; qty90: number }>(
    db,
    `SELECT sl.product_id AS product_id,
            COALESCE(SUM(CASE WHEN s.business_date > ? THEN sl.qty_base ELSE 0 END), 0) AS qty30,
            COALESCE(SUM(sl.qty_base), 0) AS qty90
     FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
     WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date <= ? AND s.business_date > ?
     GROUP BY sl.product_id`,
    salesWindow30,
    storeId,
    asOf,
    salesWindow90,
  )
  const activityByProduct = new Map(activityRows.map((r) => [r.product_id, { qty30: num(r.qty30), qty90: num(r.qty90) }]))

  const skuMap = new Map<string, { productId: string; skuCode: string; productName: string; lots: number; qtyBase: number; saleableQtyBase: number; quarantinedQtyBase: number; costValuePaise: number; saleableValuePaise: number; quarantinedValuePaise: number; otherValuePaise: number; qtySold30Base: number; qtySold90Base: number; activity: 'fast' | 'slow' | 'none' }>()
  for (const lot of filteredLots) {
    const entry = skuMap.get(lot.productId) ?? {
      productId: lot.productId,
      skuCode: lot.skuCode,
      productName: lot.productName,
      lots: 0,
      qtyBase: 0,
      saleableQtyBase: 0,
      quarantinedQtyBase: 0,
      costValuePaise: 0,
      saleableValuePaise: 0,
      quarantinedValuePaise: 0,
      otherValuePaise: 0,
      qtySold30Base: 0,
      qtySold90Base: 0,
      activity: 'none' as const,
    }
    entry.lots += 1
    entry.qtyBase += lot.totalQtyBase
    entry.saleableQtyBase += lot.states.saleable
    entry.quarantinedQtyBase += lot.states.quarantined
    entry.costValuePaise += lot.costValuePaise
    entry.saleableValuePaise += lot.saleableValuePaise
    entry.quarantinedValuePaise += lot.quarantinedValuePaise
    entry.otherValuePaise += lot.otherValuePaise
    skuMap.set(lot.productId, entry)
  }
  for (const entry of skuMap.values()) {
    const sold = activityByProduct.get(entry.productId)
    entry.qtySold30Base = sold?.qty30 ?? 0
    entry.qtySold90Base = sold?.qty90 ?? 0
    entry.activity = entry.qtySold30Base > 0 ? 'fast' : entry.qtySold90Base > 0 ? 'slow' : 'none'
  }
  const skuSummary = [...skuMap.values()].sort((a, b) => a.skuCode.localeCompare(b.skuCode))

  /* ---- movement reconciliation for the same product/rack scope ---- */
  const mvWhere: string[] = ['m.store_id = ?', 'm.business_date <= ?']
  const mvParams: unknown[] = [storeId, asOf]
  if (input.productId) {
    mvWhere.push('m.product_id = ?')
    mvParams.push(input.productId)
  }
  if (input.supplierId) {
    mvWhere.push('l.supplier_id = ?')
    mvParams.push(input.supplierId)
  }
  if (input.rack) {
    mvWhere.push('COALESCE(l.rack, p.default_rack) = ?')
    mvParams.push(input.rack)
  }
  const mvRows = all<{ type: string; c: number; qty: number }>(
    db,
    `SELECT m.type AS type, COUNT(*) AS c, COALESCE(SUM(m.qty_delta), 0) AS qty
     FROM stock_movements m JOIN lots l ON l.id = m.lot_id JOIN products p ON p.id = m.product_id
     WHERE ${mvWhere.join(' AND ')}
     GROUP BY m.type ORDER BY m.type`,
    ...mvParams,
  )
  let openingQty = 0
  let inboundQty = 0
  let outboundQty = 0
  let closingQty = 0
  for (const r of mvRows) {
    const qty = num(r.qty)
    closingQty += qty
    if (r.type === 'opening') openingQty += qty
    else if (qty > 0) inboundQty += qty
    else outboundQty += qty
  }
  const lotQtyBeforeStatus = allLots.reduce((s, l) => s + l.totalQtyBase, 0)
  const netOtherQty = inboundQty + outboundQty
  const movementSummary = {
    asOf,
    scope: 'All movements dated on/before asOf for the selected product/rack (status filter is not applied to the movement ledger).',
    byType: mvRows.map((r) => ({ type: r.type, count: num(r.c), qtyDelta: num(r.qty) })),
    openingQty,
    inboundQty,
    outboundQty,
    netOtherQty,
    closingQty,
    formula: 'closingQty = openingQty + inboundQty + outboundQty (outbound is negative) and must equal the sum of on-hand states for the same product/rack scope',
    lotQtyBeforeStatusFilter: lotQtyBeforeStatus,
    reconciles: openingQty + netOtherQty === closingQty && closingQty === lotQtyBeforeStatus,
  }

  const { limit, offset } = page(input, 200, 1000)
  const pagedLots = filteredLots.slice(offset, offset + limit)

  if (format === 'csv') {
    const csvRows = filteredLots.map((lot) => ({
      productId: lot.productId,
      skuCode: lot.skuCode,
      productName: lot.productName,
      lotId: lot.lotId,
      batchNo: lot.batchNo,
      expiryDate: lot.expiryDate,
      rack: lot.rack ?? '',
      stateSaleable: lot.states.saleable,
      stateReserved: lot.states.reserved,
      stateQuarantined: lot.states.quarantined,
      stateExpired: lot.states.expired,
      stateRecalled: lot.states.recalled,
      stateReturned: lot.states.returned,
      stateDisposed: lot.states.disposed,
      stateInTransit: lot.states.in_transit,
      totalQtyBase: lot.totalQtyBase,
      unitCostMicros: lot.unitCostMicros,
      costValuePaise: lot.costValuePaise,
      saleableValuePaise: lot.saleableValuePaise,
      quarantinedValuePaise: lot.quarantinedValuePaise,
      otherValuePaise: lot.otherValuePaise,
    }))
    const csv = toCsv(INVENTORY_CSV_COLUMNS, csvRows)
    auditCsvExport(ctx, 'inventory', csvRows.length, {
      asOf,
      productId: input.productId ?? null,
      supplierId: input.supplierId ?? null,
      rack: input.rack ?? null,
      status: input.status ?? null,
      expiryBucket: input.expiryBucket ?? null,
    })
    return { __csv: true, filename: `inventory-valuation-${asOf}.csv`, csv, rowCount: csvRows.length }
  }

  return {
    asOf,
    store: storeInfo(db, storeId),
    generatedAt: ctx.now().toISOString(),
    filters: { productId: input.productId ?? null, supplierId: input.supplierId ?? null, rack: input.rack ?? null, status: input.status ?? null, expiryBucket: input.expiryBucket ?? null },
    lots: pagedLots.map((lot) => ({
      lotId: lot.lotId,
      productId: lot.productId,
      skuCode: lot.skuCode,
      productName: lot.productName,
      batchNo: lot.batchNo,
      expiryDate: lot.expiryDate,
      rack: lot.rack,
      supplierId: lot.supplierId,
      mrpPaise: lot.mrpPaise,
      unitCostMicros: lot.unitCostMicros,
      expiredAsOf: lot.expired,
      states: lot.states,
      totalQtyBase: lot.totalQtyBase,
      costValuePaise: lot.costValuePaise,
      saleableValuePaise: lot.saleableValuePaise,
      quarantinedValuePaise: lot.quarantinedValuePaise,
      otherValuePaise: lot.otherValuePaise,
    })),
    totalLots: filteredLots.length,
    returnedLots: pagedLots.length,
    limit,
    offset,
    truncated: filteredLots.length > offset + limit,
    totals,
    skuSummary,
    movementSummary,
    csvColumns: INVENTORY_CSV_COLUMNS,
    definitions: {
      asOf: 'On-hand states sum stock_movements with business_date <= asOf (accounting date of the movement).',
      costValuePaise: 'Per lot: round_half_up(landed_cost_micros * total_on_hand_qty / 1,000,000); totals are sums of per-lot rounded values.',
      saleableValuePaise: 'Per lot cost value of the saleable state only.',
      quarantinedValuePaise: 'Per lot cost value of the quarantined state only; otherValuePaise is the remaining non-saleable states.',
      movementSummary: 'Opening + inbound (+) + outbound (-) movements up to asOf must equal closing on-hand quantity for the same product/supplier/rack scope.',
      activity:
        'Per SKU: fast = posted base units sold in the last 30 days ending asOf > 0; slow = none in 30 days but sold in the last 90 days; none = no posted sale in the last 90 days. qtySold30Base / qtySold90Base expose the sold quantities.',
      expiryBucket: 'expired = expiry < asOf; within30/60/90 = expiry on/after asOf and at most 30/60/90 days after asOf (cumulative).',
      supplierId: 'Filters lots by lots.supplier_id (the supplier recorded on the receipt cost layer).',
    },
  }
}

/* ------------------------------------------------------------------ */
/* sales summary                                                       */
/* ------------------------------------------------------------------ */

export interface SalesReportInput {
  from?: string
  to?: string
}

export function salesReport(ctx: ServiceContext, input: SalesReportInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'report.financial')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const { from, to } = resolveRange(input, businessDate(ctx))

  const header = one<{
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
     FROM sales WHERE store_id = ? AND status = 'posted' AND business_date BETWEEN ? AND ?`,
    storeId,
    from,
    to,
  )
  const summary = {
    count: num(header?.c),
    grossPaise: num(header?.gross),
    discountPaise: num(header?.discount),
    taxablePaise: num(header?.taxable),
    cgstPaise: num(header?.cgst),
    sgstPaise: num(header?.sgst),
    igstPaise: num(header?.igst),
    taxPaise: num(header?.cgst) + num(header?.sgst) + num(header?.igst),
    roundoffPaise: num(header?.roundoff),
    totalPaise: num(header?.total),
    cogsPaise: num(header?.cogs),
  }

  const dayRows = all<Record<string, unknown>>(
    db,
    `SELECT business_date AS day, COUNT(*) AS c, COALESCE(SUM(gross_paise),0) AS gross, COALESCE(SUM(discount_paise),0) AS discount,
            COALESCE(SUM(taxable_paise),0) AS taxable, COALESCE(SUM(cgst_paise),0) AS cgst, COALESCE(SUM(sgst_paise),0) AS sgst,
            COALESCE(SUM(igst_paise),0) AS igst, COALESCE(SUM(roundoff_paise),0) AS roundoff, COALESCE(SUM(total_paise),0) AS total,
            COALESCE(SUM(cogs_paise),0) AS cogs
     FROM sales WHERE store_id = ? AND status = 'posted' AND business_date BETWEEN ? AND ?
     GROUP BY business_date ORDER BY business_date ASC`,
    storeId,
    from,
    to,
  )
  const byDay = dayRows.map((r) => ({
    date: String(r.day),
    count: num(r.c),
    grossPaise: num(r.gross),
    discountPaise: num(r.discount),
    taxablePaise: num(r.taxable),
    cgstPaise: num(r.cgst),
    sgstPaise: num(r.sgst),
    igstPaise: num(r.igst),
    taxPaise: num(r.cgst) + num(r.sgst) + num(r.igst),
    roundoffPaise: num(r.roundoff),
    totalPaise: num(r.total),
    cogsPaise: num(r.cogs),
  }))

  const modeRows = all<{ mode: string; status: string; c: number; amount: number }>(
    db,
    `SELECT t.mode AS mode, t.status AS status, COUNT(*) AS c, COALESCE(SUM(t.amount_paise), 0) AS amount
     FROM tenders t JOIN sales s ON s.id = t.sale_id
     WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date BETWEEN ? AND ?
     GROUP BY t.mode, t.status ORDER BY t.mode, t.status`,
    storeId,
    from,
    to,
  )
  const modeMap = new Map<string, { mode: string; count: number; totalPaise: number; confirmedPaise: number; pendingPaise: number; failedPaise: number; refundedPaise: number }>()
  const statusMap = new Map<string, { status: string; count: number; amountPaise: number }>()
  for (const r of modeRows) {
    const amount = num(r.amount)
    const entry = modeMap.get(r.mode) ?? { mode: r.mode, count: 0, totalPaise: 0, confirmedPaise: 0, pendingPaise: 0, failedPaise: 0, refundedPaise: 0 }
    entry.count += num(r.c)
    entry.totalPaise += amount
    if (r.status === 'confirmed') entry.confirmedPaise += amount
    else if (r.status === 'pending') entry.pendingPaise += amount
    else if (r.status === 'failed') entry.failedPaise += amount
    else if (r.status === 'refunded') entry.refundedPaise += amount
    modeMap.set(r.mode, entry)
    const st = statusMap.get(r.status) ?? { status: r.status, count: 0, amountPaise: 0 }
    st.count += num(r.c)
    st.amountPaise += amount
    statusMap.set(r.status, st)
  }

  const statusRows = all<{ status: string; c: number; total: number }>(
    db,
    `SELECT status AS status, COUNT(*) AS c, COALESCE(SUM(total_paise),0) AS total FROM sales
     WHERE store_id = ? AND business_date BETWEEN ? AND ? GROUP BY status ORDER BY status`,
    storeId,
    from,
    to,
  )

  const returnsRow = one<{ c: number; refund: number; taxable: number; tax: number; cogs: number }>(
    db,
    `SELECT COUNT(*) AS c, COALESCE(SUM(refund_total_paise),0) AS refund, COALESCE(SUM(taxable_reversed_paise),0) AS taxable,
            COALESCE(SUM(tax_reversed_paise),0) AS tax, COALESCE(SUM(cogs_reversed_paise),0) AS cogs
     FROM sale_returns WHERE store_id = ? AND business_date BETWEEN ? AND ?`,
    storeId,
    from,
    to,
  )
  const returnDayRows = all<{ day: string; c: number; refund: number; taxable: number; cogs: number }>(
    db,
    `SELECT business_date AS day, COUNT(*) AS c, COALESCE(SUM(refund_total_paise),0) AS refund,
            COALESCE(SUM(taxable_reversed_paise),0) AS taxable, COALESCE(SUM(cogs_reversed_paise),0) AS cogs
     FROM sale_returns WHERE store_id = ? AND business_date BETWEEN ? AND ? GROUP BY business_date ORDER BY business_date`,
    storeId,
    from,
    to,
  )
  const returns = {
    count: num(returnsRow?.c),
    refundTotalPaise: num(returnsRow?.refund),
    taxableReversedPaise: num(returnsRow?.taxable),
    taxReversedPaise: num(returnsRow?.tax),
    cogsReversedPaise: num(returnsRow?.cogs),
    byDay: returnDayRows.map((r) => ({ date: String(r.day), count: num(r.c), refundTotalPaise: num(r.refund), taxableReversedPaise: num(r.taxable), cogsReversedPaise: num(r.cogs) })),
  }

  const netRevenueExTaxPaise = summary.taxablePaise - returns.taxableReversedPaise
  const netCogsPaise = summary.cogsPaise - returns.cogsReversedPaise
  const net = {
    revenueExTaxPaise: netRevenueExTaxPaise,
    cogsPaise: netCogsPaise,
    grossProfitPaise: netRevenueExTaxPaise - netCogsPaise,
    netSalesValuePaise: summary.totalPaise - returns.refundTotalPaise,
    netTaxPaise: summary.taxPaise - returns.taxReversedPaise,
  }

  return {
    from,
    to,
    store: storeInfo(db, storeId),
    generatedAt: ctx.now().toISOString(),
    summary,
    byDay,
    byMode: [...modeMap.values()].sort((a, b) => a.mode.localeCompare(b.mode)),
    byTenderStatus: [...statusMap.values()].sort((a, b) => a.status.localeCompare(b.status)),
    salesStatus: statusRows.map((r) => ({ status: r.status, count: num(r.c), totalPaise: num(r.total) })),
    returns,
    net,
    definitions: {
      summary: 'Posted, non-voided sales with business_date in [from, to]; totals are the persisted sale header snapshots.',
      byDay: 'Same posted, non-voided sales grouped by business_date.',
      byMode: 'Tenders of posted sales in range grouped by mode and status; pending/failed/refunded are shown separately and are not settled collections.',
      returns: 'sale_returns (credit notes) with business_date in [from, to], each linked to its original sale; shown separately from sales.',
      net: 'revenueExTax = sales taxable - returned taxable; cogs = sales COGS - reversed COGS; grossProfit = revenueExTax - COGS. Accrual basis, not cash collection.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* FIN-04 tax register                                                 */
/* ------------------------------------------------------------------ */

export interface TaxReportInput {
  from?: string
  to?: string
  format?: 'json' | 'csv'
}

const TAX_CSV_COLUMNS = [
  'register',
  'documentType',
  'documentNo',
  'documentDate',
  'originalInvoiceNo',
  'storeGstin',
  'partyName',
  'partyGstin',
  'partyStateCode',
  'placeOfSupply',
  'hsn',
  'description',
  'taxRateBp',
  'taxablePaise',
  'cgstPaise',
  'sgstPaise',
  'igstPaise',
  'taxPaise',
  'totalPaise',
]

interface TaxRow {
  register: 'sales' | 'purchases' | 'sales_returns'
  documentType: 'sale_invoice' | 'purchase_invoice' | 'credit_note'
  documentNo: string
  documentDate: string
  originalInvoiceNo: string | null
  originalInvoiceDate: string | null
  storeGstin: string | null
  partyName: string
  partyGstin: string | null
  partyStateCode: string | null
  placeOfSupply: string | null
  hsn: string | null
  description: string | null
  taxRateBp: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  taxPaise: number
  totalPaise: number
}

function taxTotals(rows: TaxRow[]): Record<string, number | boolean> {
  const totals = { rows: rows.length, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, taxPaise: 0, totalPaise: 0 }
  const documents = new Set<string>()
  for (const r of rows) {
    totals.taxablePaise += r.taxablePaise
    totals.cgstPaise += r.cgstPaise
    totals.sgstPaise += r.sgstPaise
    totals.igstPaise += r.igstPaise
    totals.taxPaise += r.taxPaise
    totals.totalPaise += r.totalPaise
    documents.add(`${r.register}:${r.documentNo}`)
  }
  return { ...totals, documents: documents.size, reconciled: totals.taxablePaise + totals.taxPaise === totals.totalPaise }
}

export function taxReport(ctx: ServiceContext, input: TaxReportInput = {}): Record<string, unknown> | CsvExportResult {
  assertPermission(ctx, 'report.tax')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const { from, to } = resolveRange(input, businessDate(ctx))
  const format = input.format ?? 'json'
  if (format !== 'json' && format !== 'csv') throw badRequest('VALIDATION_ERROR', 'format must be json or csv')
  const store = getStoreRow(db, storeId)
  const storeGstin = store.gstin
  const storeStateCode = store.state_code

  /* ---- sales register ---- */
  const saleRowsRaw = all<{
    invoice_no: string
    business_date: string
    customer_snapshot_json: string
    seller_snapshot_json: string
    line_no: number
    product_id: string
    product_snapshot_json: string
    hsn: string | null
    tax_rate_bp: number
    taxable_paise: number
    cgst_paise: number
    sgst_paise: number
    igst_paise: number
    line_total_paise: number
    product_name: string | null
  }>(
    db,
    `SELECT s.invoice_no AS invoice_no, s.business_date AS business_date, s.customer_snapshot_json AS customer_snapshot_json,
            s.seller_snapshot_json AS seller_snapshot_json, sl.line_no AS line_no, sl.product_id AS product_id,
            sl.product_snapshot_json AS product_snapshot_json, sl.hsn AS hsn, sl.tax_rate_bp AS tax_rate_bp,
            sl.taxable_paise AS taxable_paise, sl.cgst_paise AS cgst_paise, sl.sgst_paise AS sgst_paise, sl.igst_paise AS igst_paise,
            sl.line_total_paise AS line_total_paise, p.name AS product_name
     FROM sales s JOIN sale_lines sl ON sl.sale_id = s.id LEFT JOIN products p ON p.id = sl.product_id
     WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date BETWEEN ? AND ?
     ORDER BY s.business_date ASC, s.invoice_no ASC, sl.line_no ASC`,
    storeId,
    from,
    to,
  )
  const salesRows: TaxRow[] = saleRowsRaw.map((r) => {
    const cust = parseObj(r.customer_snapshot_json)
    const seller = parseObj(r.seller_snapshot_json)
    const prod = parseObj(r.product_snapshot_json)
    const customerState = pickString(cust, ['stateCode', 'state_code', 'placeOfSupplyStateCode'])
    const sellerState = pickString(seller, ['stateCode', 'state_code']) ?? storeStateCode
    return {
      register: 'sales',
      documentType: 'sale_invoice',
      documentNo: r.invoice_no,
      documentDate: r.business_date,
      originalInvoiceNo: null,
      originalInvoiceDate: null,
      storeGstin: pickString(seller, ['gstin', 'GSTIN']) ?? storeGstin,
      partyName: pickString(cust, ['name', 'customerName', 'customer_name', 'legalName']) ?? 'Walk-in customer',
      partyGstin: pickString(cust, ['gstin', 'GSTIN', 'customerGstin']),
      partyStateCode: customerState,
      placeOfSupply: customerState ?? sellerState,
      hsn: r.hsn,
      description: pickString(prod, ['name', 'productName', 'product_name']) ?? r.product_name,
      taxRateBp: num(r.tax_rate_bp),
      taxablePaise: num(r.taxable_paise),
      cgstPaise: num(r.cgst_paise),
      sgstPaise: num(r.sgst_paise),
      igstPaise: num(r.igst_paise),
      taxPaise: num(r.cgst_paise) + num(r.sgst_paise) + num(r.igst_paise),
      totalPaise: num(r.line_total_paise),
    }
  })

  /* ---- purchase register ---- */
  const purchaseRowsRaw = all<{
    invoice_no: string
    invoice_date: string
    supplier_name: string
    supplier_gstin: string | null
    supplier_state_code: string | null
    line_no: number
    product_name_text: string | null
    product_name: string | null
    hsn: string | null
    tax_rate_bp: number
    taxable_paise: number
    tax_paise: number
    line_total_paise: number
  }>(
    db,
    `SELECT p.invoice_no AS invoice_no, p.invoice_date AS invoice_date, sup.name AS supplier_name, sup.gstin AS supplier_gstin,
            sup.state_code AS supplier_state_code, pl.line_no AS line_no, pl.product_name_text AS product_name_text,
            pr.name AS product_name, pl.hsn AS hsn, pl.tax_rate_bp AS tax_rate_bp, pl.taxable_paise AS taxable_paise,
            pl.tax_paise AS tax_paise, pl.line_total_paise AS line_total_paise
     FROM purchases p JOIN purchase_lines pl ON pl.purchase_id = p.id JOIN suppliers sup ON sup.id = p.supplier_id
     LEFT JOIN products pr ON pr.id = pl.product_id
     WHERE p.store_id = ? AND p.status = 'posted' AND p.invoice_date BETWEEN ? AND ?
     ORDER BY p.invoice_date ASC, p.invoice_no ASC, pl.line_no ASC`,
    storeId,
    from,
    to,
  )
  const purchaseRows: TaxRow[] = purchaseRowsRaw.map((r) => {
    const supplierState = r.supplier_state_code
    const interState = Boolean(supplierState && storeStateCode && supplierState !== storeStateCode)
    const tax = num(r.tax_paise)
    const cgst = interState ? 0 : roundHalfUp(tax, 2)
    const sgst = interState ? 0 : tax - cgst
    const igst = interState ? tax : 0
    return {
      register: 'purchases',
      documentType: 'purchase_invoice',
      documentNo: r.invoice_no,
      documentDate: r.invoice_date,
      originalInvoiceNo: null,
      originalInvoiceDate: null,
      storeGstin,
      partyName: r.supplier_name,
      partyGstin: r.supplier_gstin,
      partyStateCode: supplierState,
      placeOfSupply: storeStateCode,
      hsn: r.hsn,
      description: r.product_name_text ?? r.product_name,
      taxRateBp: num(r.tax_rate_bp),
      taxablePaise: num(r.taxable_paise),
      cgstPaise: cgst,
      sgstPaise: sgst,
      igstPaise: igst,
      taxPaise: tax,
      totalPaise: num(r.line_total_paise),
    }
  })

  /* ---- credit notes (sale returns) ---- */
  const returnRowsRaw = all<{
    return_no: string
    business_date: string
    invoice_no: string
    sale_business_date: string
    customer_snapshot_json: string
    seller_snapshot_json: string
    return_line_id: string
    sale_line_id: string
    product_id: string
    taxable_reversed_paise: number
    cgst_reversed_paise: number
    sgst_reversed_paise: number
    igst_reversed_paise: number
    total_reversed_paise: number
    tax_rate_bp: number
    hsn: string | null
    product_snapshot_json: string
    product_name: string | null
  }>(
    db,
    `SELECT r.return_no AS return_no, r.business_date AS business_date, s.invoice_no AS invoice_no,
            s.business_date AS sale_business_date, s.customer_snapshot_json AS customer_snapshot_json,
            s.seller_snapshot_json AS seller_snapshot_json, srl.id AS return_line_id, srl.sale_line_id AS sale_line_id,
            srl.product_id AS product_id, srl.taxable_reversed_paise AS taxable_reversed_paise,
            srl.cgst_reversed_paise AS cgst_reversed_paise, srl.sgst_reversed_paise AS sgst_reversed_paise,
            srl.igst_reversed_paise AS igst_reversed_paise, srl.total_reversed_paise AS total_reversed_paise,
            COALESCE(srl.tax_rate_bp, sl.tax_rate_bp) AS tax_rate_bp, sl.hsn AS hsn,
            sl.product_snapshot_json AS product_snapshot_json, p.name AS product_name
     FROM sale_returns r
     JOIN sale_return_lines srl ON srl.return_id = r.id
     JOIN sales s ON s.id = r.sale_id
     LEFT JOIN sale_lines sl ON sl.id = srl.sale_line_id
     LEFT JOIN products p ON p.id = srl.product_id
     WHERE r.store_id = ? AND r.business_date BETWEEN ? AND ?
     ORDER BY r.business_date ASC, r.return_no ASC, srl.id ASC`,
    storeId,
    from,
    to,
  )
  const returnRows: TaxRow[] = returnRowsRaw.map((r) => {
    const cust = parseObj(r.customer_snapshot_json)
    const seller = parseObj(r.seller_snapshot_json)
    const prod = parseObj(r.product_snapshot_json)
    const customerState = pickString(cust, ['stateCode', 'state_code', 'placeOfSupplyStateCode'])
    const sellerState = pickString(seller, ['stateCode', 'state_code']) ?? storeStateCode
    return {
      register: 'sales_returns',
      documentType: 'credit_note',
      documentNo: r.return_no,
      documentDate: r.business_date,
      originalInvoiceNo: r.invoice_no,
      originalInvoiceDate: r.sale_business_date,
      storeGstin: pickString(seller, ['gstin', 'GSTIN']) ?? storeGstin,
      partyName: pickString(cust, ['name', 'customerName', 'customer_name', 'legalName']) ?? 'Walk-in customer',
      partyGstin: pickString(cust, ['gstin', 'GSTIN', 'customerGstin']),
      partyStateCode: customerState,
      placeOfSupply: customerState ?? sellerState,
      hsn: r.hsn,
      description: pickString(prod, ['name', 'productName', 'product_name']) ?? r.product_name,
      taxRateBp: num(r.tax_rate_bp),
      taxablePaise: num(r.taxable_reversed_paise),
      cgstPaise: num(r.cgst_reversed_paise),
      sgstPaise: num(r.sgst_reversed_paise),
      igstPaise: num(r.igst_reversed_paise),
      taxPaise: num(r.cgst_reversed_paise) + num(r.sgst_reversed_paise) + num(r.igst_reversed_paise),
      totalPaise: num(r.total_reversed_paise),
    }
  })

  /* ---- reconciliation against document headers ---- */
  const salesHeader = one<{ c: number; taxable: number; cgst: number; sgst: number; igst: number; total: number; roundoff: number }>(
    db,
    `SELECT COUNT(*) AS c, COALESCE(SUM(taxable_paise),0) AS taxable, COALESCE(SUM(cgst_paise),0) AS cgst, COALESCE(SUM(sgst_paise),0) AS sgst,
            COALESCE(SUM(igst_paise),0) AS igst, COALESCE(SUM(total_paise),0) AS total, COALESCE(SUM(roundoff_paise),0) AS roundoff
     FROM sales WHERE store_id = ? AND status = 'posted' AND business_date BETWEEN ? AND ?`,
    storeId,
    from,
    to,
  )
  const purchaseHeader = one<{ c: number; taxable: number; tax: number; total: number; shipping: number; roundoff: number }>(
    db,
    `SELECT COUNT(*) AS c, COALESCE(SUM(taxable_paise),0) AS taxable, COALESCE(SUM(tax_paise),0) AS tax,
            COALESCE(SUM(total_paise),0) AS total, COALESCE(SUM(shipping_paise),0) AS shipping, COALESCE(SUM(roundoff_paise),0) AS roundoff
     FROM purchases WHERE store_id = ? AND status = 'posted' AND invoice_date BETWEEN ? AND ?`,
    storeId,
    from,
    to,
  )
  const returnHeader = one<{ c: number; taxable: number; tax: number; refund: number }>(
    db,
    `SELECT COUNT(*) AS c, COALESCE(SUM(taxable_reversed_paise),0) AS taxable, COALESCE(SUM(tax_reversed_paise),0) AS tax, COALESCE(SUM(refund_total_paise),0) AS refund
     FROM sale_returns WHERE store_id = ? AND business_date BETWEEN ? AND ?`,
    storeId,
    from,
    to,
  )

  const salesLineTotals = taxTotals(salesRows)
  const purchaseLineTotals = taxTotals(purchaseRows)
  const returnLineTotals = taxTotals(returnRows)

  const salesRecon = {
    documentCount: num(salesHeader?.c),
    lineCount: salesRows.length,
    lines: { taxablePaise: num(salesLineTotals.taxablePaise), cgstPaise: num(salesLineTotals.cgstPaise), sgstPaise: num(salesLineTotals.sgstPaise), igstPaise: num(salesLineTotals.igstPaise), taxPaise: num(salesLineTotals.taxPaise), totalPaise: num(salesLineTotals.totalPaise) },
    header: { taxablePaise: num(salesHeader?.taxable), cgstPaise: num(salesHeader?.cgst), sgstPaise: num(salesHeader?.sgst), igstPaise: num(salesHeader?.igst), taxPaise: num(salesHeader?.cgst) + num(salesHeader?.sgst) + num(salesHeader?.igst), roundoffPaise: num(salesHeader?.roundoff), totalPaise: num(salesHeader?.total) },
    differences: {
      taxablePaise: num(salesLineTotals.taxablePaise) - num(salesHeader?.taxable),
      taxPaise: num(salesLineTotals.taxPaise) - (num(salesHeader?.cgst) + num(salesHeader?.sgst) + num(salesHeader?.igst)),
      totalPaise: num(salesLineTotals.totalPaise) + num(salesHeader?.roundoff) - num(salesHeader?.total),
    },
    reconciles:
      num(salesLineTotals.taxablePaise) === num(salesHeader?.taxable) &&
      num(salesLineTotals.taxPaise) === num(salesHeader?.cgst) + num(salesHeader?.sgst) + num(salesHeader?.igst) &&
      num(salesLineTotals.totalPaise) + num(salesHeader?.roundoff) === num(salesHeader?.total),
  }
  const purchaseRecon = {
    documentCount: num(purchaseHeader?.c),
    lineCount: purchaseRows.length,
    lines: { taxablePaise: num(purchaseLineTotals.taxablePaise), taxPaise: num(purchaseLineTotals.taxPaise), totalPaise: num(purchaseLineTotals.totalPaise) },
    header: { taxablePaise: num(purchaseHeader?.taxable), taxPaise: num(purchaseHeader?.tax), totalPaise: num(purchaseHeader?.total), shippingPaise: num(purchaseHeader?.shipping), roundoffPaise: num(purchaseHeader?.roundoff) },
    differences: {
      taxablePaise: num(purchaseLineTotals.taxablePaise) - num(purchaseHeader?.taxable),
      taxPaise: num(purchaseLineTotals.taxPaise) - num(purchaseHeader?.tax),
      totalPaise: num(purchaseLineTotals.totalPaise) + num(purchaseHeader?.shipping) + num(purchaseHeader?.roundoff) - num(purchaseHeader?.total),
    },
    reconciles:
      num(purchaseLineTotals.taxablePaise) === num(purchaseHeader?.taxable) &&
      num(purchaseLineTotals.taxPaise) === num(purchaseHeader?.tax) &&
      num(purchaseLineTotals.totalPaise) + num(purchaseHeader?.shipping) + num(purchaseHeader?.roundoff) === num(purchaseHeader?.total),
  }
  const returnRecon = {
    documentCount: num(returnHeader?.c),
    lineCount: returnRows.length,
    lines: { taxablePaise: num(returnLineTotals.taxablePaise), taxPaise: num(returnLineTotals.taxPaise), totalPaise: num(returnLineTotals.totalPaise) },
    header: { taxablePaise: num(returnHeader?.taxable), taxPaise: num(returnHeader?.tax), refundTotalPaise: num(returnHeader?.refund) },
    differences: {
      taxablePaise: num(returnLineTotals.taxablePaise) - num(returnHeader?.taxable),
      taxPaise: num(returnLineTotals.taxPaise) - num(returnHeader?.tax),
      totalPaise: num(returnLineTotals.totalPaise) - num(returnHeader?.refund),
    },
    reconciles:
      num(returnLineTotals.taxablePaise) === num(returnHeader?.taxable) &&
      num(returnLineTotals.taxPaise) === num(returnHeader?.tax) &&
      num(returnLineTotals.totalPaise) === num(returnHeader?.refund),
  }

  if (format === 'csv') {
    const csvRows: Array<Record<string, unknown>> = [...salesRows, ...purchaseRows, ...returnRows].map((r) => ({ ...r }))
    const csv = toCsv(TAX_CSV_COLUMNS, csvRows)
    auditCsvExport(ctx, 'tax', csvRows.length, { from, to, registers: { sales: salesRows.length, purchases: purchaseRows.length, returns: returnRows.length } })
    return { __csv: true, filename: `tax-register-${from}-to-${to}.csv`, csv, rowCount: csvRows.length }
  }

  return {
    from,
    to,
    store: { ...storeInfo(db, storeId) },
    registrationMode: store.gst_mode,
    registration: {
      gstMode: store.gst_mode,
      gstin: store.gstin,
      stateCode: store.state_code,
      filing: 'Local register export only. This report does not file, submit or imply any online GST return; a tax professional must review it before real filing.',
    },
    generatedAt: ctx.now().toISOString(),
    registers: {
      sales: { rows: salesRows, totals: salesLineTotals },
      purchases: { rows: purchaseRows, totals: purchaseLineTotals },
      returns: { rows: returnRows, totals: returnLineTotals },
    },
    reconciliation: {
      sales: salesRecon,
      purchases: purchaseRecon,
      returns: returnRecon,
      reconciles: salesRecon.reconciles && purchaseRecon.reconciles && returnRecon.reconciles,
    },
    csvColumns: TAX_CSV_COLUMNS,
    definitions: {
      sales: 'Posted non-voided sale_lines dated by sales.business_date in range; HSN, rate, tax split, product description and customer/seller GSTIN/state come from persisted line/snapshot fields (not current masters).',
      purchases: 'Posted purchase_lines dated by purchases.invoice_date in range; supplier GSTIN/state use the current supplier master (no purchase snapshot column exists); intra-state split CGST/SGST, inter-state IGST based on supplier state vs store state.',
      returns: 'sale_returns / sale_return_lines (credit notes) dated by sale_returns.business_date in range, linked to the original invoice; tax amounts are the persisted reversed snapshots.',
      reconciliation: 'Line totals must equal persisted document header totals (sales: line total + round_off = header total; purchases: line total + shipping + round_off = header total; returns: line total = refund total).',
      csvColumns: 'UTF-8 CSV with header row: register,documentType,documentNo,documentDate,originalInvoiceNo,storeGstin,partyName,partyGstin,partyStateCode,placeOfSupply,hsn,description,taxRateBp,taxablePaise,cgstPaise,sgstPaise,igstPaise,taxPaise,totalPaise',
      csvSafety:
        'Text cells beginning with = + - @ (optionally after whitespace, or a tab/CR) are prefixed with an apostrophe to neutralize spreadsheet formula injection; numeric cells (including negative values) stay numeric.',
      registrationMode:
        'The store\'s configured GST registration mode (regular, composition or unregistered) is reported alongside the register. Composition/unregistered stores must not treat this as a regular GST return; the export is a local bookkeeping register only and is not filed online.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* FIN-05 COGS / gross profit                                          */
/* ------------------------------------------------------------------ */

export interface ProfitReportInput {
  from?: string
  to?: string
  format?: 'json' | 'csv'
}

const PROFIT_CSV_COLUMNS = [
  'productId',
  'skuCode',
  'productName',
  'qtySoldBase',
  'qtyReturnedBase',
  'qtyNetBase',
  'salesTaxablePaise',
  'returnsTaxablePaise',
  'revenuePaise',
  'salesCogsPaise',
  'returnsCogsPaise',
  'cogsPaise',
  'grossProfitPaise',
  'missingCost',
]

export function profitReport(ctx: ServiceContext, input: ProfitReportInput = {}): Record<string, unknown> | CsvExportResult {
  assertPermission(ctx, 'report.profit')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const { from, to } = resolveRange(input, businessDate(ctx))
  const format = input.format ?? 'json'
  if (format !== 'json' && format !== 'csv') throw badRequest('VALIDATION_ERROR', 'format must be json or csv')

  const soldLines = all<{
    sale_line_id: string
    sale_id: string
    invoice_no: string
    business_date: string
    product_id: string
    qty_base: number
    taxable_paise: number
    cogs_paise: number
    product_name: string | null
    sku_code: string | null
  }>(
    db,
    `SELECT sl.id AS sale_line_id, sl.sale_id AS sale_id, s.invoice_no AS invoice_no, s.business_date AS business_date,
            sl.product_id AS product_id, sl.qty_base AS qty_base, sl.taxable_paise AS taxable_paise, sl.cogs_paise AS cogs_paise,
            p.name AS product_name, p.sku_code AS sku_code
     FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id LEFT JOIN products p ON p.id = sl.product_id
     WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date BETWEEN ? AND ?
     ORDER BY s.business_date ASC, s.invoice_no ASC, sl.line_no ASC`,
    storeId,
    from,
    to,
  )
  const returnLines = all<{
    return_line_id: string
    return_id: string
    return_no: string
    sale_id: string
    invoice_no: string
    business_date: string
    product_id: string
    qty_base: number
    taxable_reversed_paise: number
    cogs_reversed_paise: number
    product_name: string | null
    sku_code: string | null
  }>(
    db,
    `SELECT srl.id AS return_line_id, r.id AS return_id, r.return_no AS return_no, srl.sale_id AS sale_id, s.invoice_no AS invoice_no,
            r.business_date AS business_date, srl.product_id AS product_id, srl.qty_base AS qty_base,
            srl.taxable_reversed_paise AS taxable_reversed_paise, srl.cogs_reversed_paise AS cogs_reversed_paise,
            p.name AS product_name, p.sku_code AS sku_code
     FROM sale_return_lines srl JOIN sale_returns r ON r.id = srl.return_id JOIN sales s ON s.id = srl.sale_id
     LEFT JOIN products p ON p.id = srl.product_id
     WHERE r.store_id = ? AND r.business_date BETWEEN ? AND ?
     ORDER BY r.business_date ASC, r.return_no ASC, srl.id ASC`,
    storeId,
    from,
    to,
  )

  const salesTaxable = soldLines.reduce((s, r) => s + num(r.taxable_paise), 0)
  const salesCogs = soldLines.reduce((s, r) => s + num(r.cogs_paise), 0)
  const returnsTaxable = returnLines.reduce((s, r) => s + num(r.taxable_reversed_paise), 0)
  const returnsCogs = returnLines.reduce((s, r) => s + num(r.cogs_reversed_paise), 0)
  const revenueExTaxPaise = salesTaxable - returnsTaxable
  const cogsPaise = salesCogs - returnsCogs
  const grossProfitPaise = revenueExTaxPaise - cogsPaise
  const grossMarginBp = revenueExTaxPaise > 0 ? roundHalfUp(BigInt(grossProfitPaise) * 10000n, BigInt(revenueExTaxPaise)) : null

  /* ---- by product ---- */
  interface ProductAgg {
    productId: string
    skuCode: string | null
    productName: string | null
    qtySoldBase: number
    qtyReturnedBase: number
    salesTaxablePaise: number
    returnsTaxablePaise: number
    salesCogsPaise: number
    returnsCogsPaise: number
  }
  const productMap = new Map<string, ProductAgg>()
  const ensureProduct = (productId: string, sku: string | null, name: string | null): ProductAgg => {
    let agg = productMap.get(productId)
    if (!agg) {
      agg = { productId, skuCode: sku, productName: name, qtySoldBase: 0, qtyReturnedBase: 0, salesTaxablePaise: 0, returnsTaxablePaise: 0, salesCogsPaise: 0, returnsCogsPaise: 0 }
      productMap.set(productId, agg)
    }
    return agg
  }
  for (const r of soldLines) {
    const agg = ensureProduct(r.product_id, r.sku_code, r.product_name)
    agg.qtySoldBase += num(r.qty_base)
    agg.salesTaxablePaise += num(r.taxable_paise)
    agg.salesCogsPaise += num(r.cogs_paise)
  }
  for (const r of returnLines) {
    const agg = ensureProduct(r.product_id, r.sku_code, r.product_name)
    agg.qtyReturnedBase += num(r.qty_base)
    agg.returnsTaxablePaise += num(r.taxable_reversed_paise)
    agg.returnsCogsPaise += num(r.cogs_reversed_paise)
  }
  const byProduct = [...productMap.values()]
    .map((a) => {
      const qtyNetBase = a.qtySoldBase - a.qtyReturnedBase
      const revenuePaise = a.salesTaxablePaise - a.returnsTaxablePaise
      const cogs = a.salesCogsPaise - a.returnsCogsPaise
      return {
        productId: a.productId,
        skuCode: a.skuCode,
        productName: a.productName,
        qtySoldBase: a.qtySoldBase,
        qtyReturnedBase: a.qtyReturnedBase,
        qtyNetBase,
        salesTaxablePaise: a.salesTaxablePaise,
        returnsTaxablePaise: a.returnsTaxablePaise,
        revenuePaise,
        salesCogsPaise: a.salesCogsPaise,
        returnsCogsPaise: a.returnsCogsPaise,
        cogsPaise: cogs,
        grossProfitPaise: revenuePaise - cogs,
        missingCost: cogs === 0 && qtyNetBase > 0,
      }
    })
    .sort((a, b) => b.revenuePaise - a.revenuePaise || String(a.skuCode ?? '').localeCompare(String(b.skuCode ?? '')))

  /* ---- by invoice ---- */
  interface InvoiceAgg {
    saleId: string
    invoiceNo: string
    businessDate: string
    qtySoldBase: number
    qtyReturnedBase: number
    salesTaxablePaise: number
    returnsTaxablePaise: number
    salesCogsPaise: number
    returnsCogsPaise: number
  }
  const invoiceMap = new Map<string, InvoiceAgg>()
  for (const r of soldLines) {
    const agg = invoiceMap.get(r.sale_id) ?? { saleId: r.sale_id, invoiceNo: r.invoice_no, businessDate: r.business_date, qtySoldBase: 0, qtyReturnedBase: 0, salesTaxablePaise: 0, returnsTaxablePaise: 0, salesCogsPaise: 0, returnsCogsPaise: 0 }
    agg.qtySoldBase += num(r.qty_base)
    agg.salesTaxablePaise += num(r.taxable_paise)
    agg.salesCogsPaise += num(r.cogs_paise)
    invoiceMap.set(r.sale_id, agg)
  }
  for (const r of returnLines) {
    const agg = invoiceMap.get(r.sale_id) ?? { saleId: r.sale_id, invoiceNo: r.invoice_no, businessDate: r.business_date, qtySoldBase: 0, qtyReturnedBase: 0, salesTaxablePaise: 0, returnsTaxablePaise: 0, salesCogsPaise: 0, returnsCogsPaise: 0 }
    agg.qtyReturnedBase += num(r.qty_base)
    agg.returnsTaxablePaise += num(r.taxable_reversed_paise)
    agg.returnsCogsPaise += num(r.cogs_reversed_paise)
    invoiceMap.set(r.sale_id, agg)
  }
  const byInvoice = [...invoiceMap.values()]
    .map((a) => {
      const revenuePaise = a.salesTaxablePaise - a.returnsTaxablePaise
      const cogs = a.salesCogsPaise - a.returnsCogsPaise
      return {
        saleId: a.saleId,
        invoiceNo: a.invoiceNo,
        businessDate: a.businessDate,
        qtyNetBase: a.qtySoldBase - a.qtyReturnedBase,
        revenuePaise,
        cogsPaise: cogs,
        grossProfitPaise: revenuePaise - cogs,
        hasReturns: a.returnsTaxablePaise !== 0 || a.returnsCogsPaise !== 0,
      }
    })
    .sort((a, b) => a.businessDate.localeCompare(b.businessDate) || a.invoiceNo.localeCompare(b.invoiceNo))

  /* ---- by lot (revenue allocated to lots in proportion to base qty within each line) ---- */
  interface LotAgg {
    lotId: string
    batchNo: string | null
    expiryDate: string | null
    productId: string | null
    skuCode: string | null
    productName: string | null
    supplierId: string | null
    qtySoldBase: number
    qtyReturnedBase: number
    revenuePaise: number
    cogsPaise: number
  }
  const lotMap = new Map<string, LotAgg>()
  const ensureLot = (r: { lot_id: string; batch_no: string | null; expiry_date: string | null; product_id: string | null; sku_code: string | null; product_name: string | null; supplier_id: string | null }): LotAgg => {
    let agg = lotMap.get(r.lot_id)
    if (!agg) {
      agg = {
        lotId: r.lot_id,
        batchNo: r.batch_no,
        expiryDate: r.expiry_date,
        productId: r.product_id,
        skuCode: r.sku_code,
        productName: r.product_name,
        supplierId: r.supplier_id,
        qtySoldBase: 0,
        qtyReturnedBase: 0,
        revenuePaise: 0,
        cogsPaise: 0,
      }
      lotMap.set(r.lot_id, agg)
    }
    return agg
  }
  const lotSoldGroups = new Map<string, typeof soldLotRows>()
  const soldLotRows = all<{ lot_id: string; sale_line_id: string; qty_base: number; cogs_paise: number; taxable_paise: number; batch_no: string; expiry_date: string; product_id: string; supplier_id: string | null; sku_code: string | null; product_name: string | null }>(
    db,
    `SELECT sll.lot_id AS lot_id, sll.sale_line_id AS sale_line_id, sll.qty_base AS qty_base, sll.cogs_paise AS cogs_paise,
            sl.taxable_paise AS taxable_paise, l.batch_no AS batch_no, l.expiry_date AS expiry_date, l.product_id AS product_id,
            l.supplier_id AS supplier_id, p.sku_code AS sku_code, p.name AS product_name
     FROM sale_line_lots sll JOIN sale_lines sl ON sl.id = sll.sale_line_id JOIN sales s ON s.id = sll.sale_id
     JOIN lots l ON l.id = sll.lot_id LEFT JOIN products p ON p.id = l.product_id
     WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date BETWEEN ? AND ?
     ORDER BY sll.sale_line_id, sll.id`,
    storeId,
    from,
    to,
  )
  for (const row of soldLotRows) {
    const list = lotSoldGroups.get(row.sale_line_id) ?? []
    list.push(row)
    lotSoldGroups.set(row.sale_line_id, list)
  }
  for (const group of lotSoldGroups.values()) {
    const weights = group.map((r) => num(r.qty_base))
    const shares = allocateByWeights(num(group[0].taxable_paise), weights)
    group.forEach((r, i) => {
      const agg = ensureLot(r)
      agg.qtySoldBase += num(r.qty_base)
      agg.revenuePaise += shares[i] ?? 0
      agg.cogsPaise += num(r.cogs_paise)
    })
  }
  const lotReturnRows = all<{ lot_id: string; return_line_id: string; qty_base: number; cogs_reversed_paise: number; taxable_reversed_paise: number; batch_no: string; expiry_date: string; product_id: string; supplier_id: string | null; sku_code: string | null; product_name: string | null }>(
    db,
    `SELECT srl.lot_id AS lot_id, srl.return_line_id AS return_line_id, srl.qty_base AS qty_base, srl.cogs_reversed_paise AS cogs_reversed_paise,
            sl.taxable_reversed_paise AS taxable_reversed_paise, l.batch_no AS batch_no, l.expiry_date AS expiry_date, l.product_id AS product_id,
            l.supplier_id AS supplier_id, p.sku_code AS sku_code, p.name AS product_name
     FROM sale_return_lots srl JOIN sale_return_lines sl ON sl.id = srl.return_line_id JOIN sale_returns r ON r.id = srl.return_id
     JOIN lots l ON l.id = srl.lot_id LEFT JOIN products p ON p.id = l.product_id
     WHERE r.store_id = ? AND r.business_date BETWEEN ? AND ?
     ORDER BY srl.return_line_id, srl.id`,
    storeId,
    from,
    to,
  )
  const lotReturnGroups = new Map<string, typeof lotReturnRows>()
  for (const row of lotReturnRows) {
    const list = lotReturnGroups.get(row.return_line_id) ?? []
    list.push(row)
    lotReturnGroups.set(row.return_line_id, list)
  }
  for (const group of lotReturnGroups.values()) {
    const weights = group.map((r) => num(r.qty_base))
    const shares = allocateByWeights(num(group[0].taxable_reversed_paise), weights)
    group.forEach((r, i) => {
      const agg = ensureLot(r)
      agg.qtyReturnedBase += num(r.qty_base)
      agg.revenuePaise -= shares[i] ?? 0
      agg.cogsPaise -= num(r.cogs_reversed_paise)
    })
  }
  const byLot = [...lotMap.values()]
    .map((a) => ({
      lotId: a.lotId,
      batchNo: a.batchNo,
      expiryDate: a.expiryDate,
      productId: a.productId,
      skuCode: a.skuCode,
      productName: a.productName,
      supplierId: a.supplierId,
      qtySoldBase: a.qtySoldBase,
      qtyReturnedBase: a.qtyReturnedBase,
      qtyNetBase: a.qtySoldBase - a.qtyReturnedBase,
      revenuePaise: a.revenuePaise,
      cogsPaise: a.cogsPaise,
      grossProfitPaise: a.revenuePaise - a.cogsPaise,
    }))
    .sort((a, b) => b.revenuePaise - a.revenuePaise || a.lotId.localeCompare(b.lotId))

  /* ---- by supplier (derived from lot-level COGS and qty-proportional revenue) ---- */
  const supplierNames = new Map(all<{ id: string; name: string }>(db, 'SELECT id, name FROM suppliers WHERE store_id = ?', storeId).map((s) => [s.id, s.name]))
  const supplierMap = new Map<string, { supplierId: string | null; supplierName: string; qtyNetBase: number; revenuePaise: number; cogsPaise: number; grossProfitPaise: number }>()
  for (const lot of byLot) {
    const key = lot.supplierId ?? 'unassigned'
    const agg = supplierMap.get(key) ?? { supplierId: lot.supplierId, supplierName: lot.supplierId ? supplierNames.get(lot.supplierId) ?? lot.supplierId : 'Unassigned', qtyNetBase: 0, revenuePaise: 0, cogsPaise: 0, grossProfitPaise: 0 }
    agg.qtyNetBase += lot.qtyNetBase
    agg.revenuePaise += lot.revenuePaise
    agg.cogsPaise += lot.cogsPaise
    agg.grossProfitPaise += lot.grossProfitPaise
    supplierMap.set(key, agg)
  }
  const bySupplier = [...supplierMap.values()].sort((a, b) => b.revenuePaise - a.revenuePaise)

  const missingCostLines = soldLines
    .filter((r) => num(r.cogs_paise) === 0 && num(r.qty_base) > 0)
    .map((r) => ({ saleLineId: r.sale_line_id, saleId: r.sale_id, invoiceNo: r.invoice_no, productId: r.product_id, qtyBase: num(r.qty_base), taxablePaise: num(r.taxable_paise) }))

  const returnsAgg = one<{ c: number; tax: number; refund: number }>(
    db,
    'SELECT COUNT(*) AS c, COALESCE(SUM(tax_reversed_paise),0) AS tax, COALESCE(SUM(refund_total_paise),0) AS refund FROM sale_returns WHERE store_id = ? AND business_date BETWEEN ? AND ?',
    storeId,
    from,
    to,
  )

  if (format === 'csv') {
    const csvRows = byProduct.map((p) => ({ ...p }))
    const csv = toCsv(PROFIT_CSV_COLUMNS, csvRows)
    auditCsvExport(ctx, 'profit', csvRows.length, { from, to })
    return { __csv: true, filename: `profit-by-product-${from}-to-${to}.csv`, csv, rowCount: csvRows.length }
  }

  return {
    from,
    to,
    store: storeInfo(db, storeId),
    generatedAt: ctx.now().toISOString(),
    basis: 'accrual',
    revenueExTaxPaise,
    cogsPaise,
    grossProfitPaise,
    grossMarginBp,
    drillDowns: {
      salesRegister: `/api/reports/tax?from=${from}&to=${to}`,
      salesSummary: `/api/reports/sales?from=${from}&to=${to}`,
      inventoryValuation: `/api/reports/inventory?asOf=${to}`,
      operatorAudit: `/api/reports/audit?from=${from}&to=${to}`,
    },
    sales: { lineCount: soldLines.length, taxablePaise: salesTaxable, cogsPaise: salesCogs },
    returns: {
      count: num(returnsAgg?.c),
      lineCount: returnLines.length,
      taxableReversedPaise: returnsTaxable,
      cogsReversedPaise: returnsCogs,
      taxReversedPaise: num(returnsAgg?.tax),
      refundTotalPaise: num(returnsAgg?.refund),
    },
    missingCost: { flag: missingCostLines.length > 0, lineCount: missingCostLines.length, lines: missingCostLines.slice(0, 100) },
    missingCostFlag: missingCostLines.length > 0,
    missingCostLineCount: missingCostLines.length,
    missingCostTreatment: 'included_at_zero_cost_flagged',
    byProduct,
    byLot,
    byInvoice,
    bySupplier,
    csvColumns: PROFIT_CSV_COLUMNS,
    definitions: {
      revenueExTaxPaise: 'SUM(sale_lines.taxable_paise for posted non-voided sales in range) - SUM(sale_return_lines.taxable_reversed_paise for returns in range). Output tax is excluded.',
      cogsPaise: 'SUM(sale_lines.cogs_paise) - SUM(sale_return_lines.cogs_reversed_paise); COGS is the persisted lot-cost snapshot, not a cash payment.',
      grossProfitPaise: 'revenueExTaxPaise - cogsPaise.',
      grossMarginBp: 'round_half_up(grossProfit * 10000 / revenueExTax) when revenue > 0, else null.',
      missingCost:
        'Sale lines in range with cogs_paise = 0 on a positive quantity; flagged for review (could be a zero-cost item or missing cost capture). These lines are still INCLUDED in revenue, COGS and gross profit at zero cost (so their margin appears as 100%); the flag is the warning and the figures are not silently adjusted. missingCostTreatment = included_at_zero_cost_flagged.',
      byLot: 'Lot-level COGS from sale_line_lots / sale_return_lots; line revenue is allocated across a line\'s lots in proportion to base quantity using allocateByWeights (remainder paise stable by lot order).',
      bySupplier: 'Derived from byLot: supplier from lots.supplier_id; revenue uses the lot-level proportional allocation.',
      basis: 'Accrual accounting view. Cash/tender collections are reported separately and are not revenue or profit.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* RPT-01 drill-down targets                                           */
/* ------------------------------------------------------------------ */

const TENDER_MODES = ['cash', 'upi', 'card', 'credit']
const TENDER_STATUSES = ['pending', 'confirmed', 'failed', 'refunded']

export interface TenderDrillDownInput {
  date?: string
  status?: string
  modes?: string
  limit?: number
  offset?: number
}

/**
 * RPT-01 pending-digital / collections drill-down: the actual tender rows for a business date (posted
 * sales only), optionally filtered by status and mode. Exists at this head so the dashboard's
 * `pendingDigital` (and non-financial `sales`) links are callable without waiting for POS/ops routes.
 */
export function tenderDrillDown(ctx: ServiceContext, input: TenderDrillDownInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'report.dashboard')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const date = input.date ?? businessDate(ctx)
  if (!isIsoDate(date)) throw badRequest('INVALID_DATE', 'date must be a real ISO date (YYYY-MM-DD)')

  let statuses: string[] = []
  if (input.status && input.status !== 'all') {
    statuses = input.status.split(',').map((s) => s.trim()).filter(Boolean)
    for (const s of statuses) if (!TENDER_STATUSES.includes(s)) throw badRequest('VALIDATION_ERROR', `status must be one of ${TENDER_STATUSES.join(', ')} or all`)
  }
  let modes: string[] = []
  if (input.modes && input.modes !== 'all') {
    modes = input.modes.split(',').map((s) => s.trim()).filter(Boolean)
    for (const m of modes) if (!TENDER_MODES.includes(m)) throw badRequest('VALIDATION_ERROR', `modes must be a comma list of ${TENDER_MODES.join(', ')} or all`)
  }

  const where: string[] = ["s.store_id = ?", "s.business_date = ?", "s.status = 'posted'"]
  const params: unknown[] = [storeId, date]
  if (statuses.length > 0) {
    where.push(`t.status IN (${statuses.map(() => '?').join(',')})`)
    params.push(...statuses)
  }
  if (modes.length > 0) {
    where.push(`t.mode IN (${modes.map(() => '?').join(',')})`)
    params.push(...modes)
  }
  const whereSql = where.join(' AND ')
  const { limit, offset } = page(input, 100, 500)
  const total = Number(one<{ c: number }>(db, `SELECT COUNT(*) AS c FROM tenders t JOIN sales s ON s.id = t.sale_id WHERE ${whereSql}`, ...params)?.c ?? 0)

  const rows = all<{
    tender_id: string
    sale_id: string
    invoice_no: string
    business_date: string
    mode: string
    amount_paise: number
    tendered_paise: number
    change_paise: number
    reference: string | null
    status: string
    provider_status: string | null
    manually_confirmed_by: string | null
    confirmed_at: string | null
    created_at: string
  }>(
    db,
    `SELECT t.id AS tender_id, t.sale_id AS sale_id, s.invoice_no AS invoice_no, s.business_date AS business_date, t.mode AS mode,
            t.amount_paise AS amount_paise, t.tendered_paise AS tendered_paise, t.change_paise AS change_paise, t.reference AS reference,
            t.status AS status, t.provider_status AS provider_status, t.manually_confirmed_by AS manually_confirmed_by,
            t.confirmed_at AS confirmed_at, t.created_at AS created_at
     FROM tenders t JOIN sales s ON s.id = t.sale_id
     WHERE ${whereSql} ORDER BY t.created_at ASC, t.rowid ASC LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  )

  const aggRows = all<{ mode: string; status: string; c: number; amount: number }>(
    db,
    `SELECT t.mode AS mode, t.status AS status, COUNT(*) AS c, COALESCE(SUM(t.amount_paise), 0) AS amount
     FROM tenders t JOIN sales s ON s.id = t.sale_id WHERE ${whereSql} GROUP BY t.mode, t.status ORDER BY t.mode, t.status`,
    ...params,
  )
  let pendingDigitalPaise = 0
  let pendingDigitalCount = 0
  for (const r of aggRows) {
    if (r.status === 'pending' && (r.mode === 'upi' || r.mode === 'card')) {
      pendingDigitalPaise += num(r.amount)
      pendingDigitalCount += num(r.c)
    }
  }

  return {
    date,
    filters: { status: statuses.length > 0 ? statuses : 'all', modes: modes.length > 0 ? modes : 'all' },
    items: rows.map((r) => ({
      tenderId: r.tender_id,
      saleId: r.sale_id,
      invoiceNo: r.invoice_no,
      businessDate: r.business_date,
      mode: r.mode,
      amountPaise: num(r.amount_paise),
      tenderedPaise: num(r.tendered_paise),
      changePaise: num(r.change_paise),
      reference: r.reference,
      status: r.status,
      providerStatus: r.provider_status,
      manuallyConfirmedBy: r.manually_confirmed_by,
      confirmedAt: r.confirmed_at,
      createdAt: r.created_at,
    })),
    total,
    limit,
    offset,
    truncated: total > offset + limit,
    summary: {
      count: aggRows.reduce((s, r) => s + num(r.c), 0),
      byMode: [...new Set(aggRows.map((r) => r.mode))].sort().map((mode) => ({
        mode,
        count: aggRows.filter((r) => r.mode === mode).reduce((s, r) => s + num(r.c), 0),
        byStatus: aggRows.filter((r) => r.mode === mode).map((r) => ({ status: r.status, count: num(r.c), amountPaise: num(r.amount) })),
      })),
      byStatus: [...new Set(aggRows.map((r) => r.status))].sort().map((status) => ({
        status,
        count: aggRows.filter((r) => r.status === status).reduce((s, r) => s + num(r.c), 0),
        amountPaise: aggRows.filter((r) => r.status === status).reduce((s, r) => s + num(r.amount), 0),
      })),
      pendingDigital: { count: pendingDigitalCount, amountPaise: pendingDigitalPaise },
    },
    definitions: {
      scope: "Tender rows for posted, non-voided sales dated `date`. Pending digital tenders are listed for reconciliation but never counted as settled cash or collections.",
      status: 'pending/confirmed/failed/refunded as recorded by POS; confirmed digital requires manual/provider confirmation in the POS workflow.',
    },
  }
}

const SHORTAGE_STATUSES = ['open', 'ordered', 'fulfilled', 'cancelled', 'all']

export interface ShortagesDrillDownInput {
  status?: string
  limit?: number
  offset?: number
}

/** RPT-01 open-shortages drill-down: the actual shortage rows behind the dashboard count/value. */
export function shortagesDrillDown(ctx: ServiceContext, input: ShortagesDrillDownInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'report.dashboard')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const status = input.status ?? 'open'
  if (!SHORTAGE_STATUSES.includes(status)) throw badRequest('VALIDATION_ERROR', `status must be one of ${SHORTAGE_STATUSES.join(', ')}`)
  const canFin = ctx.actor.permissions.has('report.financial')
  const where: string[] = ['s.store_id = ?']
  const params: unknown[] = [storeId]
  if (status !== 'all') {
    where.push('s.status = ?')
    params.push(status)
  }
  const whereSql = where.join(' AND ')
  const { limit, offset } = page(input, 100, 500)
  const total = Number(one<{ c: number }>(db, `SELECT COUNT(*) AS c FROM shortages s WHERE ${whereSql}`, ...params)?.c ?? 0)
  const rows = all<{
    id: string
    product_id: string
    qty_base: number
    reason: string | null
    source: string
    status: string
    customer_request_id: string | null
    notes: string | null
    created_by: string
    created_at: string
    updated_at: string
    sku_code: string | null
    product_name: string | null
    cost_micros: number | null
  }>(
    db,
    `SELECT s.id AS id, s.product_id AS product_id, s.qty_base AS qty_base, s.reason AS reason, s.source AS source, s.status AS status,
            s.customer_request_id AS customer_request_id, s.notes AS notes, s.created_by AS created_by, s.created_at AS created_at,
            s.updated_at AS updated_at, p.sku_code AS sku_code, p.name AS product_name,
            (SELECT l.landed_cost_micros FROM lots l WHERE l.store_id = s.store_id AND l.product_id = s.product_id ORDER BY l.created_at DESC, l.id DESC LIMIT 1) AS cost_micros
     FROM shortages s LEFT JOIN products p ON p.id = s.product_id
     WHERE ${whereSql} ORDER BY s.created_at ASC, s.id ASC LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  )
  const items = rows.map((r) => {
    const qty = num(r.qty_base)
    const base: Record<string, unknown> = {
      shortageId: r.id,
      productId: r.product_id,
      skuCode: r.sku_code,
      productName: r.product_name,
      qtyBase: qty,
      reason: r.reason,
      source: r.source,
      status: r.status,
      customerRequestId: r.customer_request_id,
      notes: r.notes,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
    if (canFin) base.valuePaise = roundHalfUp(BigInt(Math.max(0, num(r.cost_micros))) * BigInt(qty), 1_000_000n)
    return base
  })
  const qtyBase = rows.reduce((s, r) => s + num(r.qty_base), 0)
  const valuePaise = rows.reduce((s, r) => s + roundHalfUp(BigInt(Math.max(0, num(r.cost_micros))) * BigInt(num(r.qty_base)), 1_000_000n), 0)
  return {
    status,
    items,
    total,
    limit,
    offset,
    truncated: total > offset + limit,
    valuesRedacted: !canFin,
    totals: {
      count: total,
      pageQtyBase: qtyBase,
      ...(canFin ? { pageValuePaise: valuePaise } : {}),
    },
    definitions: {
      scope: 'Shortage rows (status filter, default open) behind the dashboard openShortages count and value.',
      value: 'valuePaise = qty_base * latest lot landed cost per product (shown only to report.financial holders).',
    },
  }
}

const EXPIRY_BUCKETS = ['all', 'expired', 'within30', 'within60', 'within90', 'returnable', 'returnWindowClosed', 'termsUnverified']

export interface ExpiryActionsDrillDownInput {
  asOf?: string
  bucket?: string
  limit?: number
  offset?: number
}

/**
 * RPT-01 expiry drill-down: saleable lots as of the date, with expiry and supplier return-window
 * classification identical to the dashboard expiryActions buckets (and optionally filtered to one bucket).
 */
export function expiryActionsDrillDown(ctx: ServiceContext, input: ExpiryActionsDrillDownInput = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['report.dashboard', 'report.inventory', 'expiry.read'], 'Viewing expiry actions requires report.dashboard, report.inventory or expiry.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const asOf = input.asOf ?? businessDate(ctx)
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  const bucket = input.bucket ?? 'all'
  if (!EXPIRY_BUCKETS.includes(bucket)) throw badRequest('VALIDATION_ERROR', `bucket must be one of ${EXPIRY_BUCKETS.join(', ')}`)
  const canFin = ctx.actor.permissions.has('report.financial')

  const rows = all<{
    id: string
    product_id: string
    batch_no: string
    expiry_date: string
    landed_cost_micros: number
    supplier_id: string | null
    sku_code: string | null
    product_name: string | null
    supplier_name: string | null
    return_window_days: number
    return_terms_verified: number
    saleable: number
  }>(
    db,
    `SELECT l.id AS id, l.product_id AS product_id, l.batch_no AS batch_no, l.expiry_date AS expiry_date, l.landed_cost_micros AS landed_cost_micros,
            l.supplier_id AS supplier_id, p.sku_code AS sku_code, p.name AS product_name, sup.name AS supplier_name,
            COALESCE(sup.return_window_days, 0) AS return_window_days, COALESCE(sup.return_terms_verified, 0) AS return_terms_verified,
            COALESCE(SUM(m.qty_delta), 0) AS saleable
     FROM lots l
     LEFT JOIN suppliers sup ON sup.id = l.supplier_id AND sup.store_id = l.store_id
     LEFT JOIN products p ON p.id = l.product_id
     LEFT JOIN stock_movements m ON m.lot_id = l.id AND m.state = 'saleable' AND m.business_date <= ?
     WHERE l.store_id = ?
     GROUP BY l.id HAVING saleable > 0
     ORDER BY l.expiry_date ASC, l.id ASC`,
    asOf,
    storeId,
  )

  const bucketNames = ['expired', 'expiringWithin30', 'expiringWithin60', 'expiringWithin90', 'returnable', 'returnWindowClosed', 'termsUnverified'] as const
  type BucketKey = (typeof bucketNames)[number]
  const emptyBuckets = (): Record<BucketKey, { lots: number; qtyBase: number; valuePaise: number }> => ({
    expired: { lots: 0, qtyBase: 0, valuePaise: 0 },
    expiringWithin30: { lots: 0, qtyBase: 0, valuePaise: 0 },
    expiringWithin60: { lots: 0, qtyBase: 0, valuePaise: 0 },
    expiringWithin90: { lots: 0, qtyBase: 0, valuePaise: 0 },
    returnable: { lots: 0, qtyBase: 0, valuePaise: 0 },
    returnWindowClosed: { lots: 0, qtyBase: 0, valuePaise: 0 },
    termsUnverified: { lots: 0, qtyBase: 0, valuePaise: 0 },
  })
  const bucketCounts = emptyBuckets()
  const addToBucket = (key: BucketKey, qty: number, value: number) => {
    bucketCounts[key].lots += 1
    bucketCounts[key].qtyBase += qty
    bucketCounts[key].valuePaise += value
  }

  interface ExpiryRow {
    lotId: string
    productId: string
    skuCode: string | null
    productName: string | null
    batchNo: string
    expiryDate: string
    supplierId: string | null
    supplierName: string | null
    qtyBase: number
    daysToExpiry: number | null
    expired: boolean
    returnBy: string | null
    returnTermsVerified: boolean
    returnWindow: 'expired' | 'returnable' | 'returnWindowClosed' | 'termsUnverified'
    bucketKeys: string[]
    costValuePaise?: number
  }

  const allItems: ExpiryRow[] = rows.map((r) => {
    const qty = num(r.saleable)
    const value = roundHalfUp(BigInt(Math.max(0, num(r.landed_cost_micros))) * BigInt(qty), 1_000_000n)
    const expired = r.expiry_date < asOf
    const days = expired ? 0 : daysBetween(asOf, r.expiry_date)
    const bucketKeys: string[] = []
    if (expired) {
      addToBucket('expired', qty, value)
      bucketKeys.push('expired')
    } else {
      if (days <= 30) {
        addToBucket('expiringWithin30', qty, value)
        bucketKeys.push('expiringWithin30')
      }
      if (days <= 60) {
        addToBucket('expiringWithin60', qty, value)
        bucketKeys.push('expiringWithin60')
      }
      if (days <= 90) {
        addToBucket('expiringWithin90', qty, value)
        bucketKeys.push('expiringWithin90')
      }
    }
    let returnWindow: ExpiryRow['returnWindow']
    let returnBy: string | null = null
    if (expired) {
      returnWindow = 'expired'
    } else if (num(r.return_terms_verified) === 1) {
      returnBy = addDays(r.expiry_date, -num(r.return_window_days))
      if (returnBy >= asOf) {
        returnWindow = 'returnable'
        addToBucket('returnable', qty, value)
        bucketKeys.push('returnable')
      } else {
        returnWindow = 'returnWindowClosed'
        addToBucket('returnWindowClosed', qty, value)
        bucketKeys.push('returnWindowClosed')
      }
    } else {
      returnWindow = 'termsUnverified'
      addToBucket('termsUnverified', qty, value)
      bucketKeys.push('termsUnverified')
    }
    const item: ExpiryRow = {
      lotId: r.id,
      productId: r.product_id,
      skuCode: r.sku_code,
      productName: r.product_name,
      batchNo: r.batch_no,
      expiryDate: r.expiry_date,
      supplierId: r.supplier_id,
      supplierName: r.supplier_name,
      qtyBase: qty,
      daysToExpiry: expired ? 0 : days,
      expired,
      returnBy,
      returnTermsVerified: num(r.return_terms_verified) === 1,
      returnWindow,
      bucketKeys,
    }
    if (canFin) item.costValuePaise = value
    return item
  })

  const bucketFilterMap: Record<string, string> = {
    expired: 'expired',
    within30: 'expiringWithin30',
    within60: 'expiringWithin60',
    within90: 'expiringWithin90',
    returnable: 'returnable',
    returnWindowClosed: 'returnWindowClosed',
    termsUnverified: 'termsUnverified',
  }
  const filterKey = bucket === 'all' ? null : bucketFilterMap[bucket]
  const filtered = filterKey ? allItems.filter((i) => i.bucketKeys.includes(filterKey)) : allItems
  const { limit, offset } = page(input, 100, 500)
  const paged = filtered.slice(offset, offset + limit)
  const bucketView = (b: { lots: number; qtyBase: number; valuePaise: number }) => (canFin ? b : { lots: b.lots, qtyBase: b.qtyBase })

  return {
    asOf,
    bucket,
    items: paged,
    total: filtered.length,
    returned: paged.length,
    limit,
    offset,
    truncated: filtered.length > offset + limit,
    valuesRedacted: !canFin,
    bucketCounts: Object.fromEntries(bucketNames.map((k) => [k, bucketView(bucketCounts[k])])),
    definitions: {
      scope: 'Saleable lot balances as of asOf (stock_movements.business_date <= asOf), the same rows and buckets as the dashboard expiryActions.',
      buckets:
        'expired = expiry < asOf; expiringWithin30/60/90 are cumulative (expiry on/after asOf and <= 30/60/90 days); returnable/returnWindowClosed use verified supplier return terms (return-by = expiry - return_window_days); termsUnverified = supplier terms not verified (no assumed recoverable value). An item may be in several cumulative buckets (bucketKeys).',
      values: 'costValuePaise = round_half_up(landed_cost_micros * qty / 1e6), shown only to report.financial holders; lots/quantities remain visible.',
    },
  }
}

const OPEN_CLAIM_STATUSES = ['draft', 'dispatched', 'partially_settled']
const CLAIM_STATUSES = ['open', 'all', ...OPEN_CLAIM_STATUSES, 'settled', 'rejected', 'cancelled']

export interface ClaimsDrillDownInput {
  status?: string
  limit?: number
  offset?: number
}

/** RPT-01 open-claims drill-down: the supplier_returns rows behind the dashboard openClaims metric. */
export function claimsDrillDown(ctx: ServiceContext, input: ClaimsDrillDownInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'report.dashboard')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const status = input.status ?? 'open'
  if (!CLAIM_STATUSES.includes(status)) throw badRequest('VALIDATION_ERROR', `status must be one of ${CLAIM_STATUSES.join(', ')}`)
  const canFin = ctx.actor.permissions.has('report.financial')
  const where: string[] = ['r.store_id = ?']
  const params: unknown[] = [storeId]
  if (status === 'open') {
    where.push(`r.status IN (${OPEN_CLAIM_STATUSES.map(() => '?').join(',')})`)
    params.push(...OPEN_CLAIM_STATUSES)
  } else if (status !== 'all') {
    where.push('r.status = ?')
    params.push(status)
  }
  const whereSql = where.join(' AND ')
  const { limit, offset } = page(input, 100, 500)
  const total = Number(one<{ c: number }>(db, `SELECT COUNT(*) AS c FROM supplier_returns r WHERE ${whereSql}`, ...params)?.c ?? 0)
  const rows = all<{
    id: string
    return_no: string
    supplier_id: string
    supplier_name: string | null
    purchase_id: string
    lot_id: string
    product_id: string
    sku_code: string | null
    product_name: string | null
    qty_base: number
    expected_value_paise: number
    reason: string
    status: string
    created_by: string
    created_at: string
    dispatched_at: string | null
  }>(
    db,
    `SELECT r.id AS id, r.return_no AS return_no, r.supplier_id AS supplier_id, sup.name AS supplier_name, r.purchase_id AS purchase_id,
            r.lot_id AS lot_id, r.product_id AS product_id, p.sku_code AS sku_code, p.name AS product_name, r.qty_base AS qty_base,
            r.expected_value_paise AS expected_value_paise, r.reason AS reason, r.status AS status, r.created_by AS created_by,
            r.created_at AS created_at, r.dispatched_at AS dispatched_at
     FROM supplier_returns r LEFT JOIN suppliers sup ON sup.id = r.supplier_id AND sup.store_id = r.store_id
     LEFT JOIN products p ON p.id = r.product_id
     WHERE ${whereSql} ORDER BY r.created_at ASC, r.id ASC LIMIT ? OFFSET ?`,
    ...params,
    limit,
    offset,
  )
  const items = rows.map((r) => {
    const base: Record<string, unknown> = {
      returnId: r.id,
      returnNo: r.return_no,
      supplierId: r.supplier_id,
      supplierName: r.supplier_name,
      purchaseId: r.purchase_id,
      lotId: r.lot_id,
      productId: r.product_id,
      skuCode: r.sku_code,
      productName: r.product_name,
      qtyBase: num(r.qty_base),
      reason: r.reason,
      status: r.status,
      createdBy: r.created_by,
      createdAt: r.created_at,
      dispatchedAt: r.dispatched_at,
    }
    if (canFin) base.expectedValuePaise = num(r.expected_value_paise)
    return base
  })
  const expectedValuePaise = rows.reduce((s, r) => s + num(r.expected_value_paise), 0)
  return {
    status,
    items,
    total,
    limit,
    offset,
    truncated: total > offset + limit,
    valuesRedacted: !canFin,
    totals: { count: total, ...(canFin ? { pageExpectedValuePaise: expectedValuePaise } : {}) },
    definitions: {
      scope: 'supplier_returns rows in draft, dispatched or partially_settled (status=open), the same rows behind the dashboard openClaims metric.',
      value: 'expectedValuePaise is expected_value_paise and is shown only to report.financial holders.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* RPT-03 operator audit report                                        */
/* ------------------------------------------------------------------ */

export interface AuditReportInput {
  from?: string
  to?: string
  actorUserId?: string
  action?: string
  format?: 'json' | 'csv'
  limit?: number
  offset?: number
}

interface AuditEventRow {
  id: string
  store_id: string
  actor_user_id: string | null
  action: string
  entity_type: string
  entity_id: string | null
  reason: string | null
  before_json: string | null
  after_json: string | null
  metadata_json: string | null
  created_at: string
}

const AUDIT_CSV_COLUMNS = ['source', 'action', 'createdAt', 'actorUserId', 'actorName', 'entityType', 'entityId', 'reason', 'amountPaise', 'details']
const AUDIT_ACTION_VALUES = ['print.print', 'print.reprint', 'sale.voided', 'shift.opened', 'shift.closed', 'inventory.adjusted', 'expense.created', 'sale.margin_alert', 'sale.discount_alert']

interface AuditItem {
  id: string
  source: 'audit' | 'print' | 'sale_void' | 'shift' | 'stock_adjustment' | 'expense' | 'margin_alert' | 'discount_alert'
  action: string
  actorUserId: string | null
  actorName?: string | null
  entityType: string
  entityId: string | null
  reason: string | null
  amountPaise: number | null
  createdAt: string
  details: Record<string, unknown> | null
}

export function auditReport(ctx: ServiceContext, input: AuditReportInput = {}): Record<string, unknown> | CsvExportResult {
  assertAnyPermission(ctx, ['report.audit', 'audit.read'], 'Viewing the operator audit report requires report.audit or audit.read')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const { from, to } = resolveRange(input, businessDate(ctx))
  const format = input.format ?? 'json'
  if (format !== 'json' && format !== 'csv') throw badRequest('VALIDATION_ERROR', 'format must be json or csv')
  const action = input.action?.trim() || undefined
  const actorUserId = input.actorUserId?.trim() || undefined
  const fromIso = `${from}T00:00:00.000Z`
  const toExclusiveIso = `${addDays(to, 1)}T00:00:00.000Z`

  /* de-dupe index: all audit events in range, regardless of action/actor filter */
  const auditIndex = all<{ action: string; entity_type: string; entity_id: string | null }>(
    db,
    'SELECT action, entity_type, entity_id FROM audit_events WHERE store_id = ? AND created_at >= ? AND created_at < ?',
    storeId,
    fromIso,
    toExclusiveIso,
  )
  const auditActionEntity = new Set(auditIndex.map((a) => `${a.action}:${a.entity_id ?? ''}`))
  const auditEntityIds = new Set(auditIndex.map((a) => a.entity_id).filter((id): id is string => Boolean(id)))

  const items: AuditItem[] = []

  /* 1. audit_events (primary operator trail) */
  const auditParams: unknown[] = [storeId, fromIso, toExclusiveIso]
  let auditWhere = 'store_id = ? AND created_at >= ? AND created_at < ?'
  if (actorUserId) {
    auditWhere += ' AND actor_user_id = ?'
    auditParams.push(actorUserId)
  }
  if (action) {
    auditWhere += ' AND action = ?'
    auditParams.push(action)
  }
  const auditEvents = all<AuditEventRow>(db, `SELECT * FROM audit_events WHERE ${auditWhere} ORDER BY created_at DESC, rowid DESC`, ...auditParams)
  for (const e of auditEvents) {
    items.push({
      id: e.id,
      source: 'audit',
      action: e.action,
      actorUserId: e.actor_user_id,
      entityType: e.entity_type,
      entityId: e.entity_id,
      reason: e.reason,
      amountPaise: null,
      createdAt: e.created_at,
      details: {
        before: e.before_json ? parseObj(e.before_json) : null,
        after: e.after_json ? parseObj(e.after_json) : null,
        metadata: e.metadata_json ? parseObj(e.metadata_json) : null,
      },
    })
  }

  /* 2. print events (reprints are authoritative in print_events) */
  if (!action || action.startsWith('print.')) {
    const printWhere = 'store_id = ? AND created_at >= ? AND created_at < ?' + (actorUserId ? ' AND actor_user_id = ?' : '') + (action ? ' AND action = ?' : '')
    const printParams: unknown[] = [storeId, fromIso, toExclusiveIso]
    if (actorUserId) printParams.push(actorUserId)
    if (action) printParams.push(action.slice('print.'.length))
    const printRows = all<{ id: string; store_id: string; sale_id: string | null; kind: string; format: string; action: string; actor_user_id: string | null; note: string | null; created_at: string }>(
      db,
      `SELECT * FROM print_events WHERE ${printWhere} ORDER BY created_at DESC, rowid DESC`,
      ...printParams,
    )
    for (const p of printRows) {
      if (auditActionEntity.has(`${action ?? `print.${p.action}`}:${p.id}`)) continue
      items.push({
        id: `print:${p.id}`,
        source: 'print',
        action: `print.${p.action}`,
        actorUserId: p.actor_user_id,
        entityType: 'sale',
        entityId: p.sale_id,
        reason: p.note,
        amountPaise: null,
        createdAt: p.created_at,
        details: { printEventId: p.id, kind: p.kind, format: p.format, printAction: p.action, note: p.note },
      })
    }
  }

  /* 3. sale voids */
  if (!action || action === 'sale.voided') {
    const voidParams: unknown[] = [storeId, fromIso, toExclusiveIso]
    // sale_voids has no store_id column: scope it through the parent sale.
    let voidWhere = 's.store_id = ? AND v.created_at >= ? AND v.created_at < ?'
    if (actorUserId) {
      voidWhere += ' AND v.created_by = ?'
      voidParams.push(actorUserId)
    }
    const voidRows = all<{ id: string; sale_id: string; void_no: string; reason: string; refund_total_paise: number; created_by: string; created_at: string }>(
      db,
      `SELECT v.* FROM sale_voids v JOIN sales s ON s.id = v.sale_id WHERE ${voidWhere} ORDER BY v.created_at DESC, v.rowid DESC`,
      ...voidParams,
    )
    for (const v of voidRows) {
      if (auditActionEntity.has(`sale.voided:${v.sale_id}`)) continue
      items.push({
        id: `void:${v.id}`,
        source: 'sale_void',
        action: 'sale.voided',
        actorUserId: v.created_by,
        entityType: 'sale',
        entityId: v.sale_id,
        reason: v.reason,
        amountPaise: num(v.refund_total_paise),
        createdAt: v.created_at,
        details: { voidNo: v.void_no, refundTotalPaise: num(v.refund_total_paise) },
      })
    }
  }

  /* 4. shift openings / closings */
  if (!action || action === 'shift.opened' || action === 'shift.closed') {
    const shiftWhere = 'store_id = ?' + (actorUserId ? ' AND (opened_by = ? OR closed_by = ?)' : '')
    const shiftParams: unknown[] = [storeId]
    if (actorUserId) shiftParams.push(actorUserId, actorUserId)
    const shiftRows = all<{ id: string; opened_by: string; opened_at: string; opening_cash_paise: number; closed_by: string | null; closed_at: string | null; counted_cash_paise: number | null; expected_cash_paise: number | null; variance_paise: number | null; variance_reason: string | null; notes: string | null }>(
      db,
      `SELECT * FROM shifts WHERE ${shiftWhere} ORDER BY opened_at DESC, rowid DESC`,
      ...shiftParams,
    )
    for (const s of shiftRows) {
      const openedInRange = s.opened_at >= fromIso && s.opened_at < toExclusiveIso
      const closedInRange = s.closed_at !== null && s.closed_at >= fromIso && s.closed_at < toExclusiveIso
      // When filtering by actor, emit only the event actually performed by that actor: a shift may have been
      // opened by A and closed by B, so the fallback must not leak A's opening to a B-only filter (or vice versa).
      if (openedInRange && (!actorUserId || s.opened_by === actorUserId) && (!action || action === 'shift.opened') && !auditActionEntity.has(`shift.opened:${s.id}`)) {
        items.push({
          id: `shift-opened:${s.id}`,
          source: 'shift',
          action: 'shift.opened',
          actorUserId: s.opened_by,
          entityType: 'shift',
          entityId: s.id,
          reason: null,
          amountPaise: null,
          createdAt: s.opened_at,
          details: { shiftId: s.id, openingCashPaise: num(s.opening_cash_paise), notes: s.notes, closingReport: false },
        })
      }
      if (closedInRange && (!actorUserId || s.closed_by === actorUserId) && (!action || action === 'shift.closed') && !auditActionEntity.has(`shift.closed:${s.id}`)) {
        items.push({
          id: `shift-closed:${s.id}`,
          source: 'shift',
          action: 'shift.closed',
          actorUserId: s.closed_by,
          entityType: 'shift',
          entityId: s.id,
          reason: s.variance_reason,
          amountPaise: s.variance_paise === null ? null : num(s.variance_paise),
          createdAt: s.closed_at as string,
          details: {
            shiftId: s.id,
            openingCashPaise: num(s.opening_cash_paise),
            expectedCashPaise: s.expected_cash_paise === null ? null : num(s.expected_cash_paise),
            countedCashPaise: s.counted_cash_paise === null ? null : num(s.counted_cash_paise),
            variancePaise: s.variance_paise === null ? null : num(s.variance_paise),
            varianceReason: s.variance_reason,
            notes: s.notes,
            closingReport: true,
          },
        })
      }
    }
  }

  /* 5. stock adjustments (count approvals / explicit adjustment movements) */
  if (!action || action === 'inventory.adjusted') {
    const adjParams: unknown[] = [storeId, fromIso, toExclusiveIso]
    let adjWhere = "m.store_id = ? AND m.created_at >= ? AND m.created_at < ? AND (m.type LIKE '%adjust%' OR m.source_type IN ('stock_count','stock_counts','adjustment','stock_adjustment'))"
    if (actorUserId) {
      adjWhere += ' AND m.actor_user_id = ?'
      adjParams.push(actorUserId)
    }
    const adjRows = all<{ id: string; lot_id: string; product_id: string; movement_group_id: string; type: string; state: string; qty_delta: number; source_type: string; source_id: string | null; reason: string | null; actor_user_id: string | null; business_date: string; created_at: string }>(
      db,
      `SELECT m.* FROM stock_movements m WHERE ${adjWhere} ORDER BY m.created_at DESC, m.rowid DESC`,
      ...adjParams,
    )
    for (const m of adjRows) {
      if ((m.source_id && auditEntityIds.has(m.source_id)) || auditEntityIds.has(m.id)) continue
      items.push({
        id: `adjustment:${m.id}`,
        source: 'stock_adjustment',
        action: 'inventory.adjusted',
        actorUserId: m.actor_user_id,
        entityType: 'lot',
        entityId: m.id,
        reason: m.reason,
        amountPaise: null,
        createdAt: m.created_at,
        details: {
          movementId: m.id,
          lotId: m.lot_id,
          productId: m.product_id,
          movementGroupId: m.movement_group_id,
          type: m.type,
          state: m.state,
          qtyDelta: num(m.qty_delta),
          sourceType: m.source_type,
          sourceId: m.source_id,
          businessDate: m.business_date,
        },
      })
    }
  }

  /* 6. expenses */
  if (!action || action === 'expense.created') {
    const expParams: unknown[] = [storeId, fromIso, toExclusiveIso]
    let expWhere = 'store_id = ? AND created_at >= ? AND created_at < ?'
    if (actorUserId) {
      expWhere += ' AND created_by = ?'
      expParams.push(actorUserId)
    }
    const expRows = all<{ id: string; shift_id: string | null; category: string; amount_paise: number; note: string | null; paid_to: string | null; created_by: string; created_at: string }>(
      db,
      `SELECT * FROM expenses WHERE ${expWhere} ORDER BY created_at DESC, rowid DESC`,
      ...expParams,
    )
    for (const e of expRows) {
      if (auditActionEntity.has(`expense.created:${e.id}`)) continue
      items.push({
        id: `expense:${e.id}`,
        source: 'expense',
        action: 'expense.created',
        actorUserId: e.created_by,
        entityType: 'expense',
        entityId: e.id,
        reason: e.note,
        amountPaise: num(e.amount_paise),
        createdAt: e.created_at,
        details: { category: e.category, shiftId: e.shift_id, paidTo: e.paid_to, note: e.note },
      })
    }
  }

  /* 7. below-cost (margin) alerts on posted sale lines */
  if (!action || action === 'sale.margin_alert') {
    const marginParams: unknown[] = [storeId, fromIso, toExclusiveIso]
    let marginWhere = "s.store_id = ? AND s.status = 'posted' AND s.created_at >= ? AND s.created_at < ? AND sl.cogs_paise > sl.taxable_paise"
    if (actorUserId) {
      marginWhere += ' AND s.created_by = ?'
      marginParams.push(actorUserId)
    }
    const marginRows = all<{
      line_id: string
      sale_id: string
      product_id: string
      qty_base: number
      taxable_paise: number
      cogs_paise: number
      line_no: number
      invoice_no: string
      created_at: string
      created_by: string
      product_name: string | null
    }>(
      db,
      `SELECT sl.id AS line_id, sl.sale_id AS sale_id, sl.product_id AS product_id, sl.qty_base AS qty_base,
              sl.taxable_paise AS taxable_paise, sl.cogs_paise AS cogs_paise, sl.line_no AS line_no,
              s.invoice_no AS invoice_no, s.created_at AS created_at, s.created_by AS created_by, p.name AS product_name
       FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id LEFT JOIN products p ON p.id = sl.product_id
       WHERE ${marginWhere} ORDER BY s.created_at DESC, sl.id DESC`,
      ...marginParams,
    )
    for (const a of marginRows) {
      if (auditActionEntity.has(`sale.margin_alert:${a.line_id}`)) continue
      const loss = num(a.cogs_paise) - num(a.taxable_paise)
      items.push({
        id: `margin-alert:${a.line_id}`,
        source: 'margin_alert',
        action: 'sale.margin_alert',
        actorUserId: a.created_by,
        entityType: 'sale_line',
        entityId: a.line_id,
        reason: `Below-cost sale on ${a.invoice_no}: taxable ${num(a.taxable_paise)} < COGS ${num(a.cogs_paise)}`,
        amountPaise: loss,
        createdAt: a.created_at,
        details: {
          saleId: a.sale_id,
          invoiceNo: a.invoice_no,
          productId: a.product_id,
          productName: a.product_name,
          lineNo: num(a.line_no),
          qtyBase: num(a.qty_base),
          taxablePaise: num(a.taxable_paise),
          cogsPaise: num(a.cogs_paise),
          lossPaise: loss,
        },
      })
    }
  }

  /* 8. discounted bills */
  if (!action || action === 'sale.discount_alert') {
    const discParams: unknown[] = [storeId, fromIso, toExclusiveIso]
    let discWhere = "s.store_id = ? AND s.status = 'posted' AND s.created_at >= ? AND s.created_at < ? AND s.discount_paise > 0"
    if (actorUserId) {
      discWhere += ' AND s.created_by = ?'
      discParams.push(actorUserId)
    }
    const discRows = all<{
      sale_id: string
      invoice_no: string
      business_date: string
      created_at: string
      created_by: string
      discount_paise: number
      gross_paise: number
      taxable_paise: number
      total_paise: number
      cogs_paise: number
      customer_name: string | null
    }>(
      db,
      `SELECT s.id AS sale_id, s.invoice_no AS invoice_no, s.business_date AS business_date, s.created_at AS created_at,
              s.created_by AS created_by, s.discount_paise AS discount_paise, s.gross_paise AS gross_paise,
              s.taxable_paise AS taxable_paise, s.total_paise AS total_paise, s.cogs_paise AS cogs_paise, c.name AS customer_name
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE ${discWhere} ORDER BY s.created_at DESC, s.id DESC`,
      ...discParams,
    )
    for (const d of discRows) {
      if (auditActionEntity.has(`sale.discount_alert:${d.sale_id}`)) continue
      items.push({
        id: `discount-alert:${d.sale_id}`,
        source: 'discount_alert',
        action: 'sale.discount_alert',
        actorUserId: d.created_by,
        entityType: 'sale',
        entityId: d.sale_id,
        reason: `Discount ${num(d.discount_paise)} paise on ${d.invoice_no}`,
        amountPaise: num(d.discount_paise),
        createdAt: d.created_at,
        details: {
          invoiceNo: d.invoice_no,
          businessDate: d.business_date,
          customerName: d.customer_name,
          grossPaise: num(d.gross_paise),
          discountPaise: num(d.discount_paise),
          taxablePaise: num(d.taxable_paise),
          totalPaise: num(d.total_paise),
          cogsPaise: num(d.cogs_paise),
        },
      })
    }
  }

  /* actor display names */
  const actorIds = [...new Set(items.map((i) => i.actorUserId).filter((id): id is string => Boolean(id)))]
  const names = new Map<string, string>()
  if (actorIds.length > 0) {
    const userRows = all<{ id: string; display_name: string }>(db, `SELECT id, display_name FROM users WHERE id IN (${actorIds.map(() => '?').join(',')})`, ...actorIds)
    for (const u of userRows) names.set(u.id, u.display_name)
  }
  for (const item of items) item.actorName = item.actorUserId ? names.get(item.actorUserId) ?? null : null

  items.sort((a, b) => (a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt < b.createdAt ? 1 : -1))

  const counts: Record<string, number> = { audit: 0, print: 0, sale_void: 0, shift: 0, stock_adjustment: 0, expense: 0, margin_alert: 0, discount_alert: 0 }
  for (const item of items) counts[item.source] += 1
  const actionValues = [...new Set([...AUDIT_ACTION_VALUES, ...items.map((i) => i.action)])].sort()

  if (format === 'csv') {
    const csvRows = items.map((i) => ({
      source: i.source,
      action: i.action,
      createdAt: i.createdAt,
      actorUserId: i.actorUserId ?? '',
      actorName: i.actorName ?? '',
      entityType: i.entityType,
      entityId: i.entityId ?? '',
      reason: i.reason ?? '',
      amountPaise: i.amountPaise === null ? '' : i.amountPaise,
      details: i.details ? JSON.stringify(i.details) : '',
    }))
    const csv = toCsv(AUDIT_CSV_COLUMNS, csvRows)
    auditCsvExport(ctx, 'audit', csvRows.length, { from, to, actorUserId: actorUserId ?? null, action: action ?? null, counts })
    return { __csv: true, filename: `audit-report-${from}-to-${to}.csv`, csv, rowCount: csvRows.length }
  }

  const { limit, offset } = page(input, 100, 500)
  const paged = items.slice(offset, offset + limit)

  return {
    from,
    to,
    store: storeInfo(db, storeId),
    generatedAt: ctx.now().toISOString(),
    filters: { actorUserId: actorUserId ?? null, action: action ?? null },
    actionValues,
    counts,
    total: items.length,
    limit,
    offset,
    items: paged,
    truncated: items.length > offset + limit,
    readOnly: true,
    csvColumns: AUDIT_CSV_COLUMNS,
    definitions: {
      combined:
        'Unified operator feed: audit_events (primary trail) plus print_events, sale_voids, shifts, stock adjustment movements, expenses, below-cost margin alerts and discounted-bill alerts that are not already represented by a matching audit event in range (de-duplicated by action + entity id).',
      audit: 'All audit_events in [from, to] filtered by actorUserId/action. Immutable append-only rows.',
      print: 'print_events in range mapped to action print.<action> (e.g. print.reprint). print_events is the authoritative print/reprint log.',
      sale_void: 'sale_voids in range mapped to sale.voided, with reason and refund total (only if no audit event with action sale.voided for that sale exists).',
      shift: 'Shift opening/closing report events from shifts (only if no matching shift.opened/shift.closed audit event exists); closing details include expected/counted/variance/reason.',
      stock_adjustment: 'stock_movements with adjustment/count types or sources in range mapped to inventory.adjusted (only if no audit event references the movement or its source id).',
      expense: 'expenses in range mapped to expense.created (only if no matching audit event exists).',
      margin_alert:
        'Posted sale lines created in range where taxable_paise < cogs_paise (below-cost / negative margin), mapped to sale.margin_alert with loss amount, invoice, product and qty. Not netted for returns in this alert view.',
      discount_alert: 'Posted sales created in range with discount_paise > 0, mapped to sale.discount_alert with the discount amount and bill totals.',
      dates: 'Date range is inclusive over created_at UTC dates; from = fromT00:00:00.000Z, to is exclusive at the next day 00:00:00.000Z.',
      export: 'CSV export appends one report.exported audit event after selecting rows; the CSV row count equals X-Report-Row-Count.',
      csvSafety:
        'Text cells beginning with = + - @ (optionally after whitespace, or a tab/CR) are prefixed with an apostrophe to neutralize spreadsheet formula injection; numeric cells (including negative values) stay numeric.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* RPT-04 ABC / dead stock / demand trend (P1)                         */
/* ------------------------------------------------------------------ */

export interface AbcReportInput {
  from?: string
  to?: string
  by?: 'value' | 'qty' | 'cogs'
  aThresholdBp?: number
  bThresholdBp?: number
}

export function abcReport(ctx: ServiceContext, input: AbcReportInput = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['report.financial', 'report.profit', 'report.inventory'], 'Viewing ABC analysis requires report.financial, report.profit or report.inventory')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const { from, to } = resolveRange(input, businessDate(ctx))
  const by = input.by ?? 'value'
  if (by !== 'value' && by !== 'qty' && by !== 'cogs') throw badRequest('VALIDATION_ERROR', 'by must be value, qty or cogs')
  const aBp = Number.isInteger(input.aThresholdBp) ? (input.aThresholdBp as number) : 7000
  const bBp = Number.isInteger(input.bThresholdBp) ? (input.bThresholdBp as number) : 9000
  if (aBp < 0 || bBp > 10000 || aBp > bBp) throw badRequest('VALIDATION_ERROR', 'Thresholds must satisfy 0 <= aThresholdBp <= bThresholdBp <= 10000')

  const rows = all<{ product_id: string; sku_code: string | null; product_name: string | null; qty_base: number; taxable_paise: number; cogs_paise: number }>(
    db,
    `SELECT sl.product_id AS product_id, p.sku_code AS sku_code, p.name AS product_name,
            COALESCE(SUM(sl.qty_base), 0) AS qty_base, COALESCE(SUM(sl.taxable_paise), 0) AS taxable_paise, COALESCE(SUM(sl.cogs_paise), 0) AS cogs_paise
     FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id LEFT JOIN products p ON p.id = sl.product_id
     WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date BETWEEN ? AND ?
     GROUP BY sl.product_id`,
    storeId,
    from,
    to,
  )
  const metric = (r: { qty_base: number; taxable_paise: number; cogs_paise: number }) => (by === 'qty' ? num(r.qty_base) : by === 'cogs' ? num(r.cogs_paise) : num(r.taxable_paise))
  const totalMetric = rows.reduce((s, r) => s + metric(r), 0)
  // Rank by the SELECTED metric (value|qty|cogs) descending; ties fall back to sales value then product id.
  const sortedRows = [...rows].sort((a, b) => metric(b) - metric(a) || num(b.taxable_paise) - num(a.taxable_paise) || a.product_id.localeCompare(b.product_id))
  let cumulativeBefore = 0
  const items = sortedRows.map((r) => {
    const value = metric(r)
    const shareBp = totalMetric > 0 ? roundHalfUp(BigInt(value) * 10000n, BigInt(totalMetric)) : 0
    const cumulativeShareBeforeBp = totalMetric > 0 ? roundHalfUp(BigInt(cumulativeBefore) * 10000n, BigInt(totalMetric)) : 0
    // Class boundary: decided from the cumulative share BEFORE this item. The item that crosses a threshold
    // stays in the lower class, so the largest item is always A and a single product is A (100% included).
    const cls =
      totalMetric <= 0
        ? 'C'
        : BigInt(cumulativeBefore) * 10000n < BigInt(aBp) * BigInt(totalMetric)
          ? 'A'
          : BigInt(cumulativeBefore) * 10000n < BigInt(bBp) * BigInt(totalMetric)
            ? 'B'
            : 'C'
    cumulativeBefore += value
    const cumulativeShareBp = totalMetric > 0 ? roundHalfUp(BigInt(cumulativeBefore) * 10000n, BigInt(totalMetric)) : 0
    return {
      productId: r.product_id,
      skuCode: r.sku_code,
      productName: r.product_name,
      qtyBase: num(r.qty_base),
      salesValuePaise: num(r.taxable_paise),
      cogsPaise: num(r.cogs_paise),
      grossProfitPaise: num(r.taxable_paise) - num(r.cogs_paise),
      metricValue: value,
      shareBp,
      cumulativeShareBeforeBp,
      cumulativeShareBp,
      class: cls,
    }
  })

  /* ---- dead stock: saleable lots with no sales in the window ---- */
  const soldProductIds = new Set(rows.map((r) => r.product_id))
  const deadStockRows = all<{ lot_id: string; product_id: string; sku_code: string | null; product_name: string | null; batch_no: string; expiry_date: string; landed_cost_micros: number; saleable: number }>(
    db,
    `SELECT l.id AS lot_id, l.product_id AS product_id, p.sku_code AS sku_code, p.name AS product_name, l.batch_no AS batch_no,
            l.expiry_date AS expiry_date, l.landed_cost_micros AS landed_cost_micros, COALESCE(SUM(m.qty_delta), 0) AS saleable
     FROM lots l JOIN products p ON p.id = l.product_id
     LEFT JOIN stock_movements m ON m.lot_id = l.id AND m.state = 'saleable' AND m.business_date <= ?
     WHERE l.store_id = ? AND l.expiry_date >= ? GROUP BY l.id HAVING saleable > 0`,
    to,
    storeId,
    to,
  )
  const deadStock = deadStockRows
    .filter((r) => !soldProductIds.has(r.product_id))
    .map((r) => ({
      lotId: r.lot_id,
      productId: r.product_id,
      skuCode: r.sku_code,
      productName: r.product_name,
      batchNo: r.batch_no,
      expiryDate: r.expiry_date,
      qtyBase: num(r.saleable),
      costValuePaise: roundHalfUp(BigInt(Math.max(0, num(r.landed_cost_micros))) * BigInt(num(r.saleable)), 1_000_000n),
    }))
    .sort((a, b) => b.costValuePaise - a.costValuePaise)

  /* ---- demand trend by day ---- */
  const trendRows = all<{ day: string; qty: number; value: number; invoices: number }>(
    db,
    `SELECT s.business_date AS day, COALESCE(SUM(sl.qty_base), 0) AS qty, COALESCE(SUM(sl.taxable_paise), 0) AS value, COUNT(DISTINCT s.id) AS invoices
     FROM sale_lines sl JOIN sales s ON s.id = sl.sale_id
     WHERE s.store_id = ? AND s.status = 'posted' AND s.business_date BETWEEN ? AND ?
     GROUP BY s.business_date ORDER BY s.business_date ASC`,
    storeId,
    from,
    to,
  )
  const demandTrend = trendRows.map((r) => ({ date: r.day, qtyBase: num(r.qty), taxablePaise: num(r.value), invoices: num(r.invoices) }))

  const classTotals: Record<string, { products: number; metricValue: number; salesValuePaise: number }> = {
    A: { products: 0, metricValue: 0, salesValuePaise: 0 },
    B: { products: 0, metricValue: 0, salesValuePaise: 0 },
    C: { products: 0, metricValue: 0, salesValuePaise: 0 },
  }
  for (const item of items) {
    classTotals[item.class].products += 1
    classTotals[item.class].metricValue += item.metricValue
    classTotals[item.class].salesValuePaise += item.salesValuePaise
  }

  return {
    from,
    to,
    store: storeInfo(db, storeId),
    generatedAt: ctx.now().toISOString(),
    by,
    ordering: 'metric_desc',
    thresholds: { aBp, bBp },
    classRule:
      'Class is assigned from the cumulative metric share BEFORE the item: A while cumulative-before < aThresholdBp, B while < bThresholdBp, otherwise C. The crossing item stays in the lower class; the largest item is always A and a single product is A.',
    totals: { products: items.length, metricValue: totalMetric, salesValuePaise: items.reduce((s, i) => s + i.salesValuePaise, 0) },
    classes: classTotals,
    items,
    deadStock: { count: deadStock.length, costValuePaise: deadStock.reduce((s, d) => s + d.costValuePaise, 0), lots: deadStock.slice(0, 500) },
    demandTrend,
    definitions: {
      by: 'Metric used to rank products: value = SUM(sale_lines.taxable_paise) excl. tax; qty = SUM(qty_base); cogs = SUM(cogs_paise). Products are ordered by the selected metric descending (ties: sales value desc, then product id). Returns are not netted in this P1 view.',
      class:
        'Class (A/B/C) is assigned from the cumulative share BEFORE the item: cumulative-before < aThresholdBp => A; else < bThresholdBp => B; else C. The item that crosses a threshold stays in the lower class (largest item always A; a single product is A). cumulativeShareBeforeBp and cumulativeShareBp (after including the item) are both reported.',
      deadStock: 'Saleable lots (as of to date) whose product has no posted sale lines in [from, to]; excludes already-expired lots.',
      demandTrend: 'Posted non-voided sale line quantity/value grouped by business_date in range.',
    },
  }
}
