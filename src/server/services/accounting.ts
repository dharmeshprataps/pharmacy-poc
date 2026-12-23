/**
 * FIN-06 — balanced accounting journals, chart/category mapping, trial balance and accountant export.
 *
 * Accounting model (POC policy — see docs/validation/fin06-accounting-journals.md and ARCHITECTURE §5):
 *  - The operational documents remain the authoritative source (sales, purchases, returns, voids,
 *    payments, expenses, shifts, corrections, stock counts, opening lots/balances). Journals are
 *    append-only double-entry rows derived from them; source rows and closed-shift snapshots are
 *    never edited.
 *  - Chart of accounts is a fixed, documented policy chart (ACCOUNTS below). Expense categories are
 *    free text on `expenses`; they resolve to expense accounts through built-in default mappings plus
 *    per-store overrides in `expense_category_mappings`. An unmapped category is NEVER posted as an
 *    incomplete journal: it is reported as an unmapped expense, the trial balance shows the gap, and
 *    the accountant export is refused until the category is mapped and the source is journaled.
 *  - Journals are generated idempotently by `postJournals`: `UNIQUE(store_id, source_type, source_id)`
 *    plus one BEGIN IMMEDIATE transaction means retries/regenerations never duplicate an entry. The
 *    generated entry id / number (JV-000001...) is stable; existing entries are never updated.
 *  - Reversals are new linked entries (sale voids reverse the original sale's consideration and book
 *    fresh inventory/COGS/tax reversal; returns are linked credit-note entries; failed digital
 *    tenders are reclassified from clearing to a shortfall asset). History is retained.
 *  - Inventory is at landed cost and telescopes to the FIN-05/valuation lot report exactly: each
 *    inventory-affecting stock movement's value delta is `round(cost*qty_after) - round(cost*qty_before)`
 *    in posting order, so Inventory GL = inventory report cost value at every asOf. COGS/revenue use
 *    the same persisted values as the FIN-05 profit report; paise-level differences and invoice
 *    round-off go to `5900 Rounding & Inventory Differences`.
 *  - Accounting periods are calendar months of `entry_date` (the source's business date where it has
 *    one; otherwise the UTC date of the source's created/closed/approved timestamp — documented).
 *    A period can be closed (blocking new journals and export requirements) and reopened by the
 *    owner; closed periods are recorded in `accounting_periods` and audited.
 */
import * as XLSX from 'xlsx'
import type { Db } from '../db'
import { newId, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { badRequest, conflict } from '../../shared/errors'
import { isIsoDate } from '../../shared/dates'
import { roundHalfUp } from '../../shared/money'
import { writeAudit } from '../audit'
import { assertAnyPermission } from './finance'
import { partyDuesSnapshot } from './ledger'
import { inventoryReport, profitReport, taxReport, storeInfo, toCsv } from './reports'
import {
  correctionAccountingDate,
  expenseAccountingDate,
  loadCashMovementAccountingDates,
  loadShiftAccountingDates,
  maxAccountingDate,
  returnAccountingDate,
  shiftOpeningAccountingDate,
  shiftVarianceAccountingDate,
  stockCountAccountingDate,
  supplierCreditNoteAccountingDate,
  utcDate,
  voidAccountingDate,
} from './accounting-dates'

/* ------------------------------------------------------------------ */
/* small query helpers                                                 */
/* ------------------------------------------------------------------ */

function all<T>(db: Db, sql: string, ...params: unknown[]): T[] {
  return db.prepare(sql).all(...(params as never[])) as unknown as T[]
}

function one<T>(db: Db, sql: string, ...params: unknown[]): T | undefined {
  return db.prepare(sql).get(...(params as never[])) as unknown as T | undefined
}

function num(value: unknown): number {
  const n = Number(value ?? 0)
  return Number.isFinite(n) ? n : 0
}

function periodOf(date: string): string {
  return date.slice(0, 7)
}

function validatePeriod(period: string): { period: string; from: string; to: string } {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw badRequest('INVALID_PERIOD', 'period must be YYYY-MM')
  const year = Number(period.slice(0, 4))
  const month = Number(period.slice(5, 7))
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return { period, from: `${period}-01`, to: `${period}-${String(lastDay).padStart(2, '0')}` }
}

function monthRange(period: string): { from: string; to: string } {
  return validatePeriod(period)
}

/* ------------------------------------------------------------------ */
/* chart of accounts (approved POC policy)                             */
/* ------------------------------------------------------------------ */

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense'

export interface AccountDef {
  code: string
  name: string
  type: AccountType
}

export const ACCOUNTS: readonly AccountDef[] = [
  // Assets
  { code: '1000', name: 'Cash in Drawer', type: 'asset' },
  { code: '1010', name: 'Bank & Digital Clearing', type: 'asset' },
  { code: '1060', name: 'Digital Payment Shortfall', type: 'asset' },
  { code: '1100', name: 'Accounts Receivable', type: 'asset' },
  { code: '1200', name: 'Inventory', type: 'asset' },
  { code: '1300', name: 'Input CGST Credit', type: 'asset' },
  { code: '1310', name: 'Input SGST Credit', type: 'asset' },
  { code: '1320', name: 'Input IGST Credit', type: 'asset' },
  // Liabilities
  { code: '2000', name: 'Accounts Payable', type: 'liability' },
  { code: '2100', name: 'Output CGST Payable', type: 'liability' },
  { code: '2110', name: 'Output SGST Payable', type: 'liability' },
  { code: '2120', name: 'Output IGST Payable', type: 'liability' },
  // Equity
  { code: '3000', name: 'Opening Balance Equity', type: 'equity' },
  // Income / contra-income
  { code: '4000', name: 'Sales Revenue', type: 'income' },
  { code: '4010', name: 'Sales Returns & Allowances', type: 'income' },
  { code: '4020', name: 'Purchase Returns & Allowances', type: 'income' },
  { code: '4900', name: 'Other Operating Income', type: 'income' },
  // Expense
  { code: '5000', name: 'Cost of Goods Sold', type: 'expense' },
  { code: '5100', name: 'Cleaning & Housekeeping', type: 'expense' },
  { code: '5110', name: 'Transport & Delivery', type: 'expense' },
  { code: '5120', name: 'Utilities & Communication', type: 'expense' },
  { code: '5130', name: 'Rent', type: 'expense' },
  { code: '5140', name: 'Salaries & Wages', type: 'expense' },
  { code: '5150', name: 'Stationery & Printing', type: 'expense' },
  { code: '5160', name: 'Repairs & Maintenance', type: 'expense' },
  { code: '5170', name: 'Marketing & Promotion', type: 'expense' },
  { code: '5180', name: 'Refreshments & Staff Welfare', type: 'expense' },
  { code: '5190', name: 'Miscellaneous Operating Expenses', type: 'expense' },
  { code: '5195', name: 'Professional & Legal Fees', type: 'expense' },
  { code: '5200', name: 'Inventory Adjustments', type: 'expense' },
  { code: '5250', name: 'Purchase Differences & Shortages', type: 'expense' },
  { code: '5900', name: 'Rounding & Inventory Differences', type: 'expense' },
  { code: '5910', name: 'Cash Over / Short', type: 'expense' },
  { code: '5920', name: 'Other Operating Expenses', type: 'expense' },
]

const ACCOUNT_MAP = new Map(ACCOUNTS.map((account) => [account.code, account]))

export function accountByCode(code: string): AccountDef {
  const account = ACCOUNT_MAP.get(code)
  if (!account) throw new Error(`Unknown accounting account code: ${code}`)
  return account
}

/** Accounts an expense category may be mapped to (operating expense categories only). */
export const EXPENSE_CATEGORY_ACCOUNT_CODES: readonly string[] = ACCOUNTS.filter(
  (account) => account.type === 'expense' && /^51\d\d$/.test(account.code),
).map((account) => account.code)

/** Built-in default expense category mapping (normalized lowercase key → account code). */
export const DEFAULT_EXPENSE_MAPPINGS: Record<string, string> = {
  cleaning: '5100',
  housekeeping: '5100',
  'cleaning & housekeeping': '5100',
  transport: '5110',
  delivery: '5110',
  freight: '5110',
  courier: '5110',
  utilities: '5120',
  electricity: '5120',
  water: '5120',
  internet: '5120',
  phone: '5120',
  rent: '5130',
  salary: '5140',
  salaries: '5140',
  wages: '5140',
  stationery: '5150',
  printing: '5150',
  repairs: '5160',
  maintenance: '5160',
  'repairs & maintenance': '5160',
  marketing: '5170',
  promotion: '5170',
  advertising: '5170',
  refreshments: '5180',
  tea: '5180',
  food: '5180',
  'staff welfare': '5180',
  miscellaneous: '5190',
  misc: '5190',
  other: '5190',
  others: '5190',
  'professional fees': '5195',
  'legal fees': '5195',
  'accounting fees': '5195',
  'audit fees': '5195',
}

export function expenseCategoryKey(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, ' ')
}

/* ------------------------------------------------------------------ */
/* journal draft types                                                 */
/* ------------------------------------------------------------------ */

const SOURCE_ORDER: Record<string, number> = {
  shift_opening: 10,
  opening_inventory: 20,
  opening_balance: 30,
  purchase: 40,
  sale: 50,
  tender_failed: 55,
  sale_return: 60,
  sale_void: 70,
  supplier_credit_note: 80,
  payment: 90,
  expense: 100,
  stock_count_adjustment: 110,
  shift_variance: 120,
  shift_correction: 130,
}

export const JOURNAL_SOURCE_TYPES = Object.keys(SOURCE_ORDER).sort((a, b) => SOURCE_ORDER[a] - SOURCE_ORDER[b])

const START_DATE = '2000-01-01'
const TENDER_ACCOUNTS = new Set(['1000', '1010', '1100'])

interface DraftLine {
  accountCode: string
  debitPaise: number
  creditPaise: number
  partyType: 'customer' | 'supplier' | null
  partyId: string | null
  partyName: string | null
  description: string | null
}

interface JournalDraft {
  id: string
  sourceType: string
  sourceId: string
  sourceRef: string | null
  entryDate: string
  period: string
  description: string
  reversesEntryId: string | null
  lines: DraftLine[]
}

interface UnmappedExpense {
  sourceId: string
  entryDate: string
  category: string
  categoryKey: string
  amountPaise: number
}

interface ExistingEntry {
  id: string
  entry_no: string
  entry_date: string
  period: string
  source_type: string
  source_id: string
  debit_total_paise: number
}

function makeDraft(sourceType: string, sourceId: string, entryDate: string, description: string, opts: { sourceRef?: string | null; reversesEntryId?: string | null; id?: string } = {}): JournalDraft {
  return {
    id: opts.id ?? newId(),
    sourceType,
    sourceId,
    sourceRef: opts.sourceRef ?? null,
    entryDate,
    period: periodOf(entryDate),
    description,
    reversesEntryId: opts.reversesEntryId ?? null,
    lines: [],
  }
}

function addLine(
  draft: JournalDraft,
  accountCode: string,
  debitPaise: number,
  creditPaise: number,
  opts: { partyType?: 'customer' | 'supplier' | null; partyId?: string | null; partyName?: string | null; description?: string | null } = {},
): void {
  const debit = Math.trunc(debitPaise)
  const credit = Math.trunc(creditPaise)
  if (debit === 0 && credit === 0) return
  if (debit < 0 || credit < 0) throw new Error(`Negative journal amount for ${accountCode}`)
  if ((debit > 0 && credit > 0) || (debit < 0 || credit < 0)) throw new Error(`Journal line must be debit OR credit: ${accountCode}`)
  draft.lines.push({
    accountCode,
    debitPaise: debit,
    creditPaise: credit,
    partyType: opts.partyType ?? null,
    partyId: opts.partyId ?? null,
    partyName: opts.partyName ?? null,
    description: opts.description ?? null,
  })
}

/** Add a line that may be a debit or credit based on the sign of a signed amount (+debit / -credit). */
function addSigned(draft: JournalDraft, accountCode: string, signedDebitMinusCredit: number, opts: Parameters<typeof addLine>[4] = {}): void {
  if (signedDebitMinusCredit === 0) return
  if (signedDebitMinusCredit > 0) addLine(draft, accountCode, signedDebitMinusCredit, 0, opts)
  else addLine(draft, accountCode, 0, -signedDebitMinusCredit, opts)
}

function draftTotals(draft: JournalDraft): { debitPaise: number; creditPaise: number } {
  return {
    debitPaise: draft.lines.reduce((sum, line) => sum + line.debitPaise, 0),
    creditPaise: draft.lines.reduce((sum, line) => sum + line.creditPaise, 0),
  }
}

/** Balance a draft: either absorb the residual in `plugAccount` (rounding/round-off) or fail loudly. */
function balanceDraft(draft: JournalDraft, plugAccount: string | null): JournalDraft {
  const { debitPaise, creditPaise } = draftTotals(draft)
  const diff = debitPaise - creditPaise
  if (diff !== 0) {
    if (plugAccount) {
      if (diff > 0) addLine(draft, plugAccount, 0, diff, { description: 'Rounding / round-off difference' })
      else addLine(draft, plugAccount, -diff, 0, { description: 'Rounding / round-off difference' })
    } else {
      throw new Error(`Unbalanced journal draft ${draft.sourceType}:${draft.sourceId} (debit ${debitPaise} vs credit ${creditPaise})`)
    }
  }
  const totals = draftTotals(draft)
  if (totals.debitPaise !== totals.creditPaise) throw new Error(`Journal draft ${draft.sourceType}:${draft.sourceId} did not balance after plug`)
  return draft
}

/* ------------------------------------------------------------------ */
/* expense category mappings                                           */
/* ------------------------------------------------------------------ */

interface MappingOverrideRow {
  category_key: string
  category_label: string
  account_code: string
  updated_by: string
  updated_at: string
}

export interface EffectiveMapping {
  categoryKey: string
  categoryLabel: string
  accountCode: string
  accountName: string
  source: 'default' | 'store'
}

function overrideMappings(db: Db, storeId: string): Map<string, MappingOverrideRow> {
  return new Map(all<MappingOverrideRow>(db, 'SELECT * FROM expense_category_mappings WHERE store_id = ? ORDER BY category_key', storeId).map((row) => [row.category_key, row]))
}

/** Effective mappings = store overrides (incl. overrides for default keys) + remaining defaults. */
export function listExpenseMappings(ctx: ServiceContext): { mappings: EffectiveMapping[]; storeOverrides: number; expenseAccounts: Array<{ code: string; name: string }> } {
  assertAnyPermission(ctx, ['report.financial', 'accounting.manage'], 'Viewing accounting mappings requires report.financial or accounting.manage')
  const overrides = overrideMappings(ctx.db, ctx.actor.storeId)
  const out = new Map<string, EffectiveMapping>()
  for (const [key, code] of Object.entries(DEFAULT_EXPENSE_MAPPINGS)) {
    out.set(key, { categoryKey: key, categoryLabel: key.replace(/\b\w/g, (c) => c.toUpperCase()), accountCode: code, accountName: accountByCode(code).name, source: 'default' })
  }
  for (const row of overrides.values()) {
    out.set(row.category_key, { categoryKey: row.category_key, categoryLabel: row.category_label, accountCode: row.account_code, accountName: accountByCode(row.account_code).name, source: 'store' })
  }
  return {
    mappings: [...out.values()].sort((a, b) => a.accountCode.localeCompare(b.accountCode) || a.categoryLabel.localeCompare(b.categoryLabel)),
    storeOverrides: overrides.size,
    expenseAccounts: EXPENSE_CATEGORY_ACCOUNT_CODES.map((code) => ({ code, name: accountByCode(code).name })),
  }
}

function resolveExpenseAccountCode(db: Db, storeId: string, category: string, overrides?: Map<string, MappingOverrideRow>): string | null {
  const key = expenseCategoryKey(category)
  const map = overrides ?? overrideMappings(db, storeId)
  const override = map.get(key)
  if (override) return override.account_code
  return DEFAULT_EXPENSE_MAPPINGS[key] ?? null
}

export interface SetExpenseMappingInput {
  category: string
  accountCode: string
}

/** Map (or re-map) one free-text expense category to an operating expense account. Append-only audit; existing journals untouched. */
export function setExpenseMapping(ctx: ServiceContext, input: SetExpenseMappingInput): { mapping: EffectiveMapping } {
  assertPermission(ctx, 'accounting.manage')
  const label = String(input.category ?? '').trim().replace(/\s+/g, ' ')
  if (!label) throw badRequest('VALIDATION_ERROR', 'category is required')
  if (label.length > 80) throw badRequest('VALIDATION_ERROR', 'category must be at most 80 characters')
  const code = String(input.accountCode ?? '').trim()
  if (!EXPENSE_CATEGORY_ACCOUNT_CODES.includes(code)) {
    throw badRequest('INVALID_EXPENSE_ACCOUNT', 'accountCode must be an operating expense account (5100–5195)', { allowed: EXPENSE_CATEGORY_ACCOUNT_CODES })
  }
  const key = expenseCategoryKey(label)
  const storeId = ctx.actor.storeId
  return withImmediate(ctx.db, () => {
    const beforeRow = one<MappingOverrideRow>(ctx.db, 'SELECT * FROM expense_category_mappings WHERE store_id = ? AND category_key = ?', storeId, key)
    const before = beforeRow ? { mapping: { categoryKey: beforeRow.category_key, categoryLabel: beforeRow.category_label, accountCode: beforeRow.account_code, previous: 'store' } } : { mapping: null, defaultAccountCode: DEFAULT_EXPENSE_MAPPINGS[key] ?? null }
    const now = ctx.now()
    ctx.db
      .prepare(
        `INSERT INTO expense_category_mappings(store_id, category_key, category_label, account_code, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(store_id, category_key) DO UPDATE SET category_label = excluded.category_label, account_code = excluded.account_code, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .run(storeId, key, label, code, ctx.actor.userId, now.toISOString())
    writeAudit(ctx.db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'accounting.mapping.updated',
      entityType: 'expense_category_mapping',
      entityId: key,
      before,
      after: { categoryKey: key, categoryLabel: label, accountCode: code, accountName: accountByCode(code).name },
      now,
    })
    return { mapping: { categoryKey: key, categoryLabel: label, accountCode: code, accountName: accountByCode(code).name, source: 'store' as const } }
  })
}

/** Remove a store override (falls back to the built-in default or stays unmapped). */
export function resetExpenseMapping(ctx: ServiceContext, category: string): { categoryKey: string; mapping: EffectiveMapping | null } {
  assertPermission(ctx, 'accounting.manage')
  const key = expenseCategoryKey(String(category ?? ''))
  if (!key) throw badRequest('VALIDATION_ERROR', 'category is required')
  const storeId = ctx.actor.storeId
  return withImmediate(ctx.db, () => {
    const beforeRow = one<MappingOverrideRow>(ctx.db, 'SELECT * FROM expense_category_mappings WHERE store_id = ? AND category_key = ?', storeId, key)
    if (beforeRow) {
      ctx.db.prepare('DELETE FROM expense_category_mappings WHERE store_id = ? AND category_key = ?').run(storeId, key)
      writeAudit(ctx.db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'accounting.mapping.reset',
        entityType: 'expense_category_mapping',
        entityId: key,
        before: { categoryKey: beforeRow.category_key, categoryLabel: beforeRow.category_label, accountCode: beforeRow.account_code },
        after: { defaultAccountCode: DEFAULT_EXPENSE_MAPPINGS[key] ?? null },
        now: ctx.now(),
      })
    }
    const code = DEFAULT_EXPENSE_MAPPINGS[key] ?? null
    return { categoryKey: key, mapping: code ? { categoryKey: key, categoryLabel: key.replace(/\b\w/g, (c) => c.toUpperCase()), accountCode: code, accountName: accountByCode(code).name, source: 'default' } : null }
  })
}

/* ------------------------------------------------------------------ */
/* inventory valuation deltas (telescoping lot value in posting order) */
/* ------------------------------------------------------------------ */

interface OpeningGroup {
  deltaPaise: number
  businessDate: string
  sourceType: string
  sourceId: string
}

interface InventoryDeltaIndex {
  bySource: Map<string, number>
  byOpeningGroup: Map<string, OpeningGroup>
}

function costValue(costMicros: number, qty: number): number {
  return roundHalfUp(BigInt(Math.max(0, Math.trunc(costMicros))) * BigInt(Math.max(0, Math.trunc(qty))), 1_000_000n)
}

/**
 * Value every inventory-affecting stock movement with the inventory report's rounding rule. Within
 * each lot the sum of deltas telescopes from 0 to round(cost * qty_at_asOf), so Inventory GL equals
 * the inventory report cost value exactly at every as-of / cut-off.
 */
function buildInventoryDeltaIndex(db: Db, storeId: string): InventoryDeltaIndex {
  const rows = all<{ id: string; lot_id: string; type: string; source_type: string; source_id: string | null; qty_delta: number; business_date: string; created_at: string; cost_micros: number }>(
    db,
    `SELECT m.id AS id, m.lot_id AS lot_id, m.type AS type, m.source_type AS source_type, m.source_id AS source_id, m.qty_delta AS qty_delta,
            m.business_date AS business_date, m.created_at AS created_at, l.landed_cost_micros AS cost_micros
     FROM stock_movements m JOIN lots l ON l.id = m.lot_id
     WHERE m.store_id = ?
     ORDER BY m.lot_id ASC, m.business_date ASC, m.created_at ASC, m.rowid ASC`,
    storeId,
  )
  const bySource = new Map<string, number>()
  const byOpeningGroup = new Map<string, OpeningGroup>()
  let currentLot = ''
  let qty = 0
  for (const row of rows) {
    if (row.lot_id !== currentLot) {
      currentLot = row.lot_id
      qty = 0
    }
    const before = qty
    qty = before + num(row.qty_delta)
    const delta = costValue(num(row.cost_micros), qty) - costValue(num(row.cost_micros), before)
    const key = `${row.type}|${row.source_id ?? ''}`
    bySource.set(key, (bySource.get(key) ?? 0) + delta)
    if (row.type === 'opening') {
      const groupKey = `${row.source_type}|${row.source_id ?? ''}`
      const group = byOpeningGroup.get(groupKey) ?? { deltaPaise: 0, businessDate: row.business_date, sourceType: row.source_type, sourceId: row.source_id ?? '' }
      group.deltaPaise += delta
      if (row.business_date < group.businessDate) group.businessDate = row.business_date
      byOpeningGroup.set(groupKey, group)
    }
  }
  return { bySource, byOpeningGroup }
}

/* ------------------------------------------------------------------ */
/* journal draft builders for every committed source document         */
/* ------------------------------------------------------------------ */

interface BuildResult {
  drafts: JournalDraft[]
  unmapped: UnmappedExpense[]
  existingByKey: Map<string, ExistingEntry>
  overrides: Map<string, MappingOverrideRow>
  inventory: InventoryDeltaIndex
}

function loadExistingEntries(db: Db, storeId: string): Map<string, ExistingEntry> {
  const rows = all<ExistingEntry>(db, 'SELECT id, entry_no, entry_date, period, source_type, source_id, debit_total_paise FROM journal_entries WHERE store_id = ?', storeId)
  return new Map(rows.map((row) => [`${row.source_type}|${row.source_id}`, row]))
}

function loadPartyMaps(db: Db, storeId: string): { customers: Map<string, string>; suppliers: Map<string, string>; supplierStates: Map<string, string | null> } {
  const customers = new Map(all<{ id: string; name: string }>(db, 'SELECT id, name FROM customers WHERE store_id = ?', storeId).map((row) => [row.id, row.name]))
  const supplierRows = all<{ id: string; name: string; state_code: string | null }>(db, 'SELECT id, name, state_code FROM suppliers WHERE store_id = ?', storeId)
  const suppliers = new Map(supplierRows.map((row) => [row.id, row.name]))
  const supplierStates = new Map(supplierRows.map((row) => [row.id, row.state_code]))
  return { customers, suppliers, supplierStates }
}

function splitPurchaseTax(taxPaise: number, supplierState: string | null, storeState: string | null): { cgstPaise: number; sgstPaise: number; igstPaise: number } {
  if (taxPaise <= 0) return { cgstPaise: 0, sgstPaise: 0, igstPaise: 0 }
  const interState = Boolean(supplierState && storeState && supplierState !== storeState)
  if (interState) return { cgstPaise: 0, sgstPaise: 0, igstPaise: taxPaise }
  const cgstPaise = roundHalfUp(taxPaise, 2)
  return { cgstPaise, sgstPaise: taxPaise - cgstPaise, igstPaise: 0 }
}

/**
 * Build every journal draft the committed documents imply (idempotent/in-memory; nothing is written).
 * Deterministic order: entry date, then source dependency order (sale before its void, etc.).
 */
function buildJournalDrafts(ctx: ServiceContext, asOf: string): BuildResult {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const store = storeInfo(db, storeId) as { stateCode?: string | null }
  const storeState = store.stateCode ?? null
  const parties = loadPartyMaps(db, storeId)
  const overrides = overrideMappings(db, storeId)
  const inventory = buildInventoryDeltaIndex(db, storeId)
  const existingByKey = loadExistingEntries(db, storeId)
  const drafts: JournalDraft[] = []
  const draftByKey = new Map<string, JournalDraft>()
  const seenDraftKeys = new Set<string>()
  const unmapped: UnmappedExpense[] = []

  const pushDraft = (draft: JournalDraft): JournalDraft => {
    if (!isIsoDate(draft.entryDate)) throw new Error(`Journal source ${draft.sourceType}:${draft.sourceId} has no valid entry date (${JSON.stringify(draft.entryDate)})`)
    const key = `${draft.sourceType}|${draft.sourceId}`
    if (seenDraftKeys.has(key)) throw new Error(`Duplicate journal draft for ${key}`)
    seenDraftKeys.add(key)
    drafts.push(draft)
    draftByKey.set(key, draft)
    return draft
  }
  const existingLinesFor = (entryId: string): Array<{ accountCode: string; debitPaise: number; creditPaise: number }> =>
    all<{ account_code: string; debit_paise: number; credit_paise: number }>(db, 'SELECT account_code, debit_paise, credit_paise FROM journal_lines WHERE entry_id = ? ORDER BY line_no', entryId).map((row) => ({
      accountCode: row.account_code,
      debitPaise: num(row.debit_paise),
      creditPaise: num(row.credit_paise),
    }))
  const customerName = (id: string | null | undefined): string | null => (id ? parties.customers.get(id) ?? null : null)
  const supplierName = (id: string | null | undefined): string | null => (id ? parties.suppliers.get(id) ?? null : null)

  /* 1. Shift opening cash: Dr Cash, Cr Opening Balance Equity (includes the seeded shift that has no opening movement row). */
  for (const shift of all<{ id: string; opened_at: string; opening_cash_paise: number; business_date: string | null }>(db, 'SELECT id, opened_at, opening_cash_paise, business_date FROM shifts WHERE store_id = ? ORDER BY opened_at ASC, rowid ASC', storeId)) {
    const amount = num(shift.opening_cash_paise)
    if (amount === 0) continue
    const draft = makeDraft('shift_opening', shift.id, shiftOpeningAccountingDate(shift.business_date, shift.opened_at), `Opening cash for shift ${shift.id.slice(0, 8)}`, { sourceRef: `SHIFT-${shift.id.slice(0, 8).toUpperCase()}` })
    addLine(draft, '1000', amount, 0)
    addLine(draft, '3000', 0, amount)
    pushDraft(balanceDraft(draft, null))
  }

  /* 2. Opening inventory: one entry per opening source group (seed / ON-02 import batch); value = lot valuation delta. */
  for (const group of [...inventory.byOpeningGroup.values()].sort((a, b) => a.businessDate.localeCompare(b.businessDate) || a.sourceType.localeCompare(b.sourceType) || a.sourceId.localeCompare(b.sourceId))) {
    if (group.deltaPaise === 0) continue
    const groupKey = `${group.sourceType}|${group.sourceId}`
    const draft = makeDraft('opening_inventory', groupKey, group.businessDate, `Opening inventory — ${group.sourceType}${group.sourceId ? ` ${group.sourceId.slice(0, 8)}` : ''}`, {
      sourceRef: `OPEN-STOCK-${group.sourceType.toUpperCase()}`,
    })
    addSigned(draft, '1200', group.deltaPaise)
    addSigned(draft, '3000', -group.deltaPaise)
    pushDraft(balanceDraft(draft, null))
  }

  /* 3. Opening party balances (ON-02 import): ledger_entries entry_type/doc_type='opening'. */
  for (const entry of all<{ id: string; party_type: 'customer' | 'supplier'; party_id: string; doc_no: string | null; doc_date: string; amount_paise: number; description: string | null }>(
    db,
    "SELECT id, party_type, party_id, doc_no, doc_date, amount_paise, description FROM ledger_entries WHERE store_id = ? AND entry_type = 'opening' AND doc_type = 'opening' ORDER BY doc_date ASC, created_at ASC, rowid ASC",
    storeId,
  )) {
    const amount = num(entry.amount_paise)
    if (amount === 0) continue
    const party = { partyType: entry.party_type, partyId: entry.party_id, partyName: entry.party_type === 'customer' ? customerName(entry.party_id) : supplierName(entry.party_id) }
    const draft = makeDraft('opening_balance', entry.id, entry.doc_date, entry.description ?? `Opening ${entry.party_type} balance`, { sourceRef: entry.doc_no ?? `OPEN-${entry.id.slice(0, 8).toUpperCase()}` })
    if (entry.party_type === 'customer') {
      if (amount > 0) {
        addLine(draft, '1100', amount, 0, party)
        addLine(draft, '3000', 0, amount)
      } else {
        addLine(draft, '3000', -amount, 0)
        addLine(draft, '1100', 0, -amount, party)
      }
    } else if (amount > 0) {
      addLine(draft, '3000', amount, 0)
      addLine(draft, '2000', 0, amount, party)
    } else {
      addLine(draft, '2000', -amount, 0, party)
      addLine(draft, '3000', 0, -amount)
    }
    pushDraft(balanceDraft(draft, null))
  }

  /* 4. Posted purchases: Dr Inventory (landed-cost delta) + Input GST, Cr Accounts Payable; difference to 5250. */
  for (const purchase of all<{
    id: string
    supplier_id: string
    invoice_no: string
    invoice_date: string
    taxable_paise: number
    tax_paise: number
    shipping_paise: number
    roundoff_paise: number
    total_paise: number
  }>(db, "SELECT id, supplier_id, invoice_no, invoice_date, taxable_paise, tax_paise, shipping_paise, roundoff_paise, total_paise FROM purchases WHERE store_id = ? AND status = 'posted' ORDER BY invoice_date ASC, created_at ASC, rowid ASC", storeId)) {
    const supplier = { partyType: 'supplier' as const, partyId: purchase.supplier_id, partyName: supplierName(purchase.supplier_id) }
    const draft = makeDraft('purchase', purchase.id, purchase.invoice_date, `Purchase ${purchase.invoice_no} from ${supplier.partyName ?? 'supplier'}`, { sourceRef: purchase.invoice_no })
    const invDebit = inventory.bySource.get(`purchase_receipt|${purchase.id}`) ?? 0
    const tax = num(purchase.tax_paise)
    const split = splitPurchaseTax(tax, parties.supplierStates.get(purchase.supplier_id) ?? null, storeState)
    const total = num(purchase.total_paise)
    addSigned(draft, '1200', invDebit)
    addSigned(draft, '1300', split.cgstPaise)
    addSigned(draft, '1310', split.sgstPaise)
    addSigned(draft, '1320', split.igstPaise)
    // total = taxable + tax + shipping + roundoff; inventory debit is the landed value. The remainder is
    // rejected/short goods + shipping/round-off differences and goes to 5250 (never silently to AP).
    const difference = total - tax - invDebit
    addSigned(draft, '5250', difference)
    addLine(draft, '2000', 0, total, supplier)
    pushDraft(balanceDraft(draft, null))
  }

  /* 5. Sales (posted AND voided: the original entry must exist so a later void can reverse/link to it). */
  const tendersBySale = new Map<string, Array<{ id: string; mode: string; amount_paise: number; status: string }>>()
  for (const tender of all<{ id: string; sale_id: string; mode: string; amount_paise: number; status: string }>(
    db,
    'SELECT t.id AS id, t.sale_id AS sale_id, t.mode AS mode, t.amount_paise AS amount_paise, t.status AS status FROM tenders t JOIN sales s ON s.id = t.sale_id WHERE s.store_id = ? ORDER BY t.created_at ASC, t.rowid ASC',
    storeId,
  )) {
    const list = tendersBySale.get(tender.sale_id) ?? []
    list.push(tender)
    tendersBySale.set(tender.sale_id, list)
  }
  for (const sale of all<{
    id: string
    invoice_no: string
    status: string
    business_date: string
    customer_id: string | null
    taxable_paise: number
    cgst_paise: number
    sgst_paise: number
    igst_paise: number
    roundoff_paise: number
    total_paise: number
    cogs_paise: number
  }>(db, 'SELECT id, invoice_no, status, business_date, customer_id, taxable_paise, cgst_paise, sgst_paise, igst_paise, roundoff_paise, total_paise, cogs_paise FROM sales WHERE store_id = ? ORDER BY business_date ASC, invoice_number ASC, rowid ASC', storeId)) {
    const customer = sale.customer_id ? { partyType: 'customer' as const, partyId: sale.customer_id, partyName: customerName(sale.customer_id) } : {}
    const draft = makeDraft('sale', sale.id, sale.business_date, `Sale invoice ${sale.invoice_no}${sale.status === 'voided' ? ' (subsequently voided)' : ''}`, { sourceRef: sale.invoice_no })
    // Tender consideration: all tenders are mapped by mode regardless of current status so the original
    // entry is stable; failed digital tenders are reclassified by a separate `tender_failed` entry.
    const tenderTotals = new Map<string, number>()
    for (const tender of tendersBySale.get(sale.id) ?? []) {
      const accountCode = tender.mode === 'cash' ? '1000' : tender.mode === 'credit' ? '1100' : '1010'
      tenderTotals.set(accountCode, (tenderTotals.get(accountCode) ?? 0) + num(tender.amount_paise))
    }
    for (const [accountCode, amount] of [...tenderTotals.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      addLine(draft, accountCode, amount, 0, accountCode === '1100' ? customer : {})
    }
    addSigned(draft, '5000', num(sale.cogs_paise))
    addSigned(draft, '1200', inventory.bySource.get(`sale|${sale.id}`) ?? 0)
    addLine(draft, '4000', 0, num(sale.taxable_paise), customer)
    addSigned(draft, '2100', -num(sale.cgst_paise))
    addSigned(draft, '2110', -num(sale.sgst_paise))
    addSigned(draft, '2120', -num(sale.igst_paise))
    pushDraft(balanceDraft(draft, '5900'))
  }

  /* 6. Failed digital tenders on posted sales: reclassify Bank & Digital Clearing → Digital Payment Shortfall. */
  for (const row of all<{ tender_id: string; amount_paise: number; mode: string; invoice_no: string; failed_at: string; sale_business_date: string }>(
    db,
    `SELECT t.id AS tender_id, t.amount_paise AS amount_paise, t.mode AS mode, s.invoice_no AS invoice_no, s.business_date AS sale_business_date,
            (SELECT MIN(e.created_at) FROM tender_events e WHERE e.tender_id = t.id AND e.action = 'failed') AS failed_at
     FROM tenders t JOIN sales s ON s.id = t.sale_id
     WHERE s.store_id = ? AND s.status = 'posted' AND t.mode IN ('upi', 'card')
       AND EXISTS (SELECT 1 FROM tender_events e WHERE e.tender_id = t.id AND e.action = 'failed')
     ORDER BY failed_at ASC, t.id ASC`,
    storeId,
  )) {
    const amount = num(row.amount_paise)
    if (amount <= 0) continue
    // A failed-tender reclassification belongs to the sale it reclassifies: never date it before the sale
    // (e.g. the failure event lands just after midnight UTC while the sale's business date is the next day).
    const failureDate = maxAccountingDate(row.sale_business_date, utcDate(row.failed_at))
    const draft = makeDraft('tender_failed', row.tender_id, failureDate, `Failed digital tender on invoice ${row.invoice_no} (${row.mode}) — moved from clearing to shortfall`, { sourceRef: row.invoice_no })
    addLine(draft, '1060', amount, 0)
    addLine(draft, '1010', 0, amount)
    pushDraft(balanceDraft(draft, null))
  }

  /* 7. Sales returns (credit notes): reverse revenue/tax/COGS, restore inventory, refund cash or AR. */
  for (const ret of all<{
    id: string
    return_no: string
    sale_id: string
    business_date: string
    refund_mode: string
    refund_total_paise: number
    taxable_reversed_paise: number
    cogs_reversed_paise: number
    invoice_no: string | null
    customer_id: string | null
    sale_business_date: string
  }>(
    db,
    `SELECT r.id AS id, r.return_no AS return_no, r.sale_id AS sale_id, r.business_date AS business_date, r.refund_mode AS refund_mode,
            r.refund_total_paise AS refund_total_paise, r.taxable_reversed_paise AS taxable_reversed_paise, r.cogs_reversed_paise AS cogs_reversed_paise,
            s.invoice_no AS invoice_no, s.customer_id AS customer_id, s.business_date AS sale_business_date
     FROM sale_returns r JOIN sales s ON s.id = r.sale_id WHERE r.store_id = ? ORDER BY r.business_date ASC, r.return_no ASC, r.rowid ASC`,
    storeId,
  )) {
    const lineTax = one<{ cgst: number; sgst: number; igst: number }>(
      db,
      'SELECT COALESCE(SUM(cgst_reversed_paise),0) AS cgst, COALESCE(SUM(sgst_reversed_paise),0) AS sgst, COALESCE(SUM(igst_reversed_paise),0) AS igst FROM sale_return_lines WHERE return_id = ?',
      ret.id,
    )
    const customer = ret.customer_id ? { partyType: 'customer' as const, partyId: ret.customer_id, partyName: customerName(ret.customer_id) } : {}
    const originalSaleEntry = existingByKey.get(`sale|${ret.sale_id}`) ?? draftByKey.get(`sale|${ret.sale_id}`)
    const draft = makeDraft('sale_return', ret.id, returnAccountingDate(ret.sale_business_date, ret.business_date), `Sales return ${ret.return_no} against invoice ${ret.invoice_no ?? ret.sale_id.slice(0, 8)}`, {
      sourceRef: ret.return_no,
      reversesEntryId: originalSaleEntry?.id ?? null,
    })
    addLine(draft, '4010', num(ret.taxable_reversed_paise), 0, customer)
    addSigned(draft, '2100', num(lineTax?.cgst))
    addSigned(draft, '2110', num(lineTax?.sgst))
    addSigned(draft, '2120', num(lineTax?.igst))
    addSigned(draft, '1200', inventory.bySource.get(`sale_return|${ret.id}`) ?? 0)
    addLine(draft, '5000', 0, num(ret.cogs_reversed_paise))
    // refund_mode cash → Cash in Drawer; credit (or legacy original) → Accounts Receivable.
    addLine(draft, ret.refund_mode === 'cash' ? '1000' : '1100', 0, num(ret.refund_total_paise), ret.refund_mode === 'cash' ? {} : customer)
    pushDraft(balanceDraft(draft, '5900'))
  }

  /* 8. Sale voids: linked reversal entries (never delete the original). Tender consideration mirrors the
   * original sale entry's tender debits so it cancels exactly; any earlier tender_failed reclassification
   * for these tenders is reversed too; inventory/COGS/tax/revenue use fresh persisted values. */
  const tenderFailedExisting = new Map<string, number>()
  for (const row of all<{ source_id: string; debit_total_paise: number }>(db, "SELECT source_id, debit_total_paise FROM journal_entries WHERE store_id = ? AND source_type = 'tender_failed'", storeId)) {
    tenderFailedExisting.set(row.source_id, num(row.debit_total_paise))
  }
  for (const voidRow of all<{
    void_id: string
    void_no: string
    reason: string
    created_at: string
    business_date: string | null
    sale_id: string
    invoice_no: string
    sale_business_date: string
    customer_id: string | null
    taxable_paise: number
    cgst_paise: number
    sgst_paise: number
    igst_paise: number
    cogs_paise: number
  }>(
    db,
    `SELECT v.id AS void_id, v.void_no AS void_no, v.reason AS reason, v.created_at AS created_at, v.business_date AS business_date, s.id AS sale_id, s.invoice_no AS invoice_no,
            s.customer_id AS customer_id, s.taxable_paise AS taxable_paise, s.cgst_paise AS cgst_paise, s.sgst_paise AS sgst_paise, s.igst_paise AS igst_paise, s.cogs_paise AS cogs_paise, s.business_date AS sale_business_date
     FROM sale_voids v JOIN sales s ON s.id = v.sale_id WHERE s.store_id = ? ORDER BY v.created_at ASC, v.rowid ASC`,
    storeId,
  )) {
    const saleDraft = draftByKey.get(`sale|${voidRow.sale_id}`)
    const originalExisting = existingByKey.get(`sale|${voidRow.sale_id}`)
    let originalLines: Array<{ accountCode: string; debitPaise: number; creditPaise: number }>
    if (originalExisting) originalLines = existingLinesFor(originalExisting.id)
    else if (saleDraft) originalLines = saleDraft.lines.map((line) => ({ accountCode: line.accountCode, debitPaise: line.debitPaise, creditPaise: line.creditPaise }))
    else throw new Error(`Cannot journal void ${voidRow.void_no}: original sale journal is missing for sale ${voidRow.sale_id}`)
    const customer = voidRow.customer_id ? { partyType: 'customer' as const, partyId: voidRow.customer_id, partyName: customerName(voidRow.customer_id) } : {}
    const draft = makeDraft('sale_void', voidRow.void_id, voidAccountingDate(voidRow.sale_business_date, voidRow.business_date, voidRow.created_at), `Void of invoice ${voidRow.invoice_no}: ${voidRow.reason}`, {
      sourceRef: voidRow.void_no,
      reversesEntryId: originalExisting?.id ?? saleDraft?.id ?? null,
    })
    addLine(draft, '4000', num(voidRow.taxable_paise), 0, customer)
    addSigned(draft, '2100', num(voidRow.cgst_paise))
    addSigned(draft, '2110', num(voidRow.sgst_paise))
    addSigned(draft, '2120', num(voidRow.igst_paise))
    addSigned(draft, '1200', inventory.bySource.get(`sale_void|${voidRow.void_id}`) ?? 0)
    addLine(draft, '5000', 0, num(voidRow.cogs_paise))
    // Mirror the original sale's tender debits (Cash / Bank & clearing / AR) as credits.
    const tenderCredit = new Map<string, number>()
    for (const line of originalLines) {
      if (TENDER_ACCOUNTS.has(line.accountCode) && line.debitPaise > 0) tenderCredit.set(line.accountCode, (tenderCredit.get(line.accountCode) ?? 0) + line.debitPaise)
    }
    for (const [accountCode, amount] of [...tenderCredit.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      addLine(draft, accountCode, 0, amount, accountCode === '1100' ? customer : {})
    }
    // Reverse any tender_failed reclassification that was journaled for this sale's tenders.
    const tenders = tendersBySale.get(voidRow.sale_id) ?? []
    for (const tender of tenders) {
      const failedAmount = tenderFailedExisting.get(tender.id)
      if (failedAmount && failedAmount > 0) {
        addLine(draft, '1010', failedAmount, 0)
        addLine(draft, '1060', 0, failedAmount)
      }
    }
    pushDraft(balanceDraft(draft, '5900'))
  }

  /* 9. Supplier credit notes (claims): Dr Accounts Payable, Cr Purchase Returns & Allowances.
   * Supplier returns do not change the inventory report's lot valuation (all states stay at landed cost),
   * so the credit is a contra-purchase account rather than an Inventory credit — Inventory GL keeps
   * reconciling to the stock report. Adjustment-mode payments are allocation links for these credit
   * notes and are not journaled separately (they would double count the payable reduction). */
  for (const event of all<{ id: string; return_no: string; supplier_id: string; amount_paise: number; reference: string | null; created_at: string; business_date: string | null }>(
    db,
    `SELECT e.id AS id, r.return_no AS return_no, r.supplier_id AS supplier_id, e.amount_paise AS amount_paise, e.reference AS reference, e.created_at AS created_at, e.business_date AS business_date
     FROM supplier_return_events e JOIN supplier_returns r ON r.id = e.return_id
     WHERE r.store_id = ? AND e.type = 'credit_note' AND e.amount_paise > 0 ORDER BY e.created_at ASC, e.rowid ASC`,
    storeId,
  )) {
    const amount = num(event.amount_paise)
    const supplier = { partyType: 'supplier' as const, partyId: event.supplier_id, partyName: supplierName(event.supplier_id) }
    const draft = makeDraft('supplier_credit_note', event.id, supplierCreditNoteAccountingDate(event.business_date, event.created_at), `Supplier credit note for return ${event.return_no}${event.reference ? ` (ref ${event.reference})` : ''}`, { sourceRef: event.return_no })
    addLine(draft, '2000', amount, 0, supplier)
    addLine(draft, '4020', 0, amount)
    pushDraft(balanceDraft(draft, null))
  }

  /* 10. Customer receipts and supplier payments (confirmed, non-adjustment): cash/bank against AR/AP. */
  for (const payment of all<{ id: string; party_type: 'customer' | 'supplier'; party_id: string; amount_paise: number; mode: string; reference: string | null; business_date: string }>(
    db,
    "SELECT id, party_type, party_id, amount_paise, mode, reference, business_date FROM payments WHERE store_id = ? AND status = 'confirmed' AND mode <> 'adjustment' ORDER BY business_date ASC, created_at ASC, rowid ASC",
    storeId,
  )) {
    const amount = num(payment.amount_paise)
    if (amount <= 0) continue
    const isCustomer = payment.party_type === 'customer'
    const party = isCustomer ? { partyType: 'customer' as const, partyId: payment.party_id, partyName: customerName(payment.party_id) } : { partyType: 'supplier' as const, partyId: payment.party_id, partyName: supplierName(payment.party_id) }
    const moneyAccount = payment.mode === 'cash' ? '1000' : '1010'
    const draft = makeDraft(
      'payment',
      payment.id,
      payment.business_date,
      isCustomer ? `Customer receipt from ${party.partyName ?? 'customer'} (${payment.mode})` : `Supplier payment to ${party.partyName ?? 'supplier'} (${payment.mode})`,
      { sourceRef: payment.reference ?? `PAY-${payment.id.slice(0, 8).toUpperCase()}` },
    )
    if (isCustomer) {
      addLine(draft, moneyAccount, amount, 0)
      addLine(draft, '1100', 0, amount, party)
    } else {
      addLine(draft, '2000', amount, 0, party)
      addLine(draft, moneyAccount, 0, amount)
    }
    pushDraft(balanceDraft(draft, null))
  }

  /* 11. Expenses: Dr mapped category expense account, Cr Cash in Drawer. Unmapped categories are
   * reported (never posted with a guessed/suspense account). */
  for (const expense of all<{ id: string; category: string; amount_paise: number; note: string | null; paid_to: string | null; created_at: string; business_date: string | null }>(
    db,
    'SELECT id, category, amount_paise, note, paid_to, created_at, business_date FROM expenses WHERE store_id = ? ORDER BY created_at ASC, rowid ASC',
    storeId,
  )) {
    const amount = num(expense.amount_paise)
    if (amount <= 0) continue
    const entryDate = expenseAccountingDate(expense.business_date, expense.created_at)
    const code = resolveExpenseAccountCode(db, storeId, expense.category, overrides)
    if (!code) {
      // B4: only NOT-YET-JOURNALED expenses count as unmapped. Once an expense was journaled (mapping +
      // posting), removing/resetting the mapping later must not re-flag it or block export/close; a new
      // unmapped expense does. Existing entries are append-only and never reclassified.
      if (!existingByKey.has(`expense|${expense.id}`)) {
        unmapped.push({ sourceId: expense.id, entryDate, category: expense.category, categoryKey: expenseCategoryKey(expense.category), amountPaise: amount })
      }
      continue
    }
    const draft = makeDraft('expense', expense.id, entryDate, `Expense: ${expense.category}${expense.paid_to ? ` — paid to ${expense.paid_to}` : ''}${expense.note ? ` (${expense.note})` : ''}`, {
      sourceRef: `EXP-${expense.id.slice(0, 8).toUpperCase()}`,
    })
    addLine(draft, code, amount, 0)
    addLine(draft, '1000', 0, amount)
    pushDraft(balanceDraft(draft, null))
  }

  /* 12. Approved stock count adjustments: inventory delta against 5200 Inventory Adjustments. */
  for (const countRow of all<{ id: string; approved_at: string; approved_business_date: string | null; reason: string | null; note: string | null }>(
    db,
    "SELECT id, approved_at, approved_business_date, reason, note FROM stock_counts WHERE store_id = ? AND status = 'approved' AND approved_at IS NOT NULL ORDER BY approved_at ASC, rowid ASC",
    storeId,
  )) {
    const delta = inventory.bySource.get(`count_adjustment|${countRow.id}`) ?? 0
    if (delta === 0) continue
    const draft = makeDraft('stock_count_adjustment', countRow.id, stockCountAccountingDate(countRow.approved_business_date, countRow.approved_at), `Stock count adjustment: ${countRow.reason ?? countRow.note ?? 'approved count'}`, {
      sourceRef: `COUNT-${countRow.id.slice(0, 8).toUpperCase()}`,
    })
    addSigned(draft, '1200', delta)
    addSigned(draft, '5200', -delta)
    pushDraft(balanceDraft(draft, null))
  }

  /* 13. Closed-shift cash variances: adjust Cash in Drawer to the counted amount via 5910 Cash Over/Short. */
  for (const shift of all<{ id: string; variance_paise: number; variance_reason: string | null; closed_at: string; business_date: string | null; closed_business_date: string | null }>(
    db,
    "SELECT id, variance_paise, variance_reason, closed_at, business_date, closed_business_date FROM shifts WHERE store_id = ? AND status = 'closed' AND COALESCE(variance_paise, 0) <> 0 ORDER BY closed_at ASC, rowid ASC",
    storeId,
  )) {
    const variance = num(shift.variance_paise)
    const draft = makeDraft('shift_variance', shift.id, shiftVarianceAccountingDate(shift.business_date, shift.closed_business_date, shift.closed_at), `Cash ${variance < 0 ? 'shortage' : 'overage'} on close of shift ${shift.id.slice(0, 8)}${shift.variance_reason ? `: ${shift.variance_reason}` : ''}`, {
      sourceRef: `SHIFT-${shift.id.slice(0, 8).toUpperCase()}`,
    })
    if (variance < 0) {
      addLine(draft, '5910', -variance, 0)
      addLine(draft, '1000', 0, -variance)
    } else {
      addLine(draft, '1000', variance, 0)
      addLine(draft, '5910', 0, variance)
    }
    pushDraft(balanceDraft(draft, null))
  }

  /* 14. FIN-01 post-close corrections: cash corrections move Cash against Other Operating Income/Expense;
   * ledger corrections move AR/AP against the same P&L accounts (dated by the ledger entry's doc_date). */
  for (const correction of all<{
    id: string
    correction_no: string
    original_shift_id: string
    kind: 'cash' | 'ledger'
    amount_paise: number
    reason: string
    reference: string
    ledger_entry_id: string | null
    party_type: 'customer' | 'supplier' | null
    party_id: string | null
    created_at: string
    business_date: string | null
  }>(db, 'SELECT id, correction_no, original_shift_id, kind, amount_paise, reason, reference, ledger_entry_id, party_type, party_id, created_at, business_date FROM shift_corrections WHERE store_id = ? ORDER BY created_at ASC, rowid ASC', storeId)) {
    const amount = num(correction.amount_paise)
    if (amount === 0) continue
    const ledgerDocDate = correction.ledger_entry_id ? one<{ doc_date: string }>(db, 'SELECT doc_date FROM ledger_entries WHERE id = ?', correction.ledger_entry_id)?.doc_date : undefined
    const entryDate = correctionAccountingDate(correction.business_date, ledgerDocDate, correction.created_at)
    const party = correction.party_id ? { partyType: correction.party_type as 'customer' | 'supplier', partyId: correction.party_id, partyName: correction.party_type === 'customer' ? customerName(correction.party_id) : supplierName(correction.party_id) } : {}
    const draft = makeDraft('shift_correction', correction.id, entryDate, `${correction.kind === 'cash' ? 'Cash' : 'Ledger'} post-close correction ${correction.correction_no} for shift ${correction.original_shift_id.slice(0, 8)}: ${correction.reason} (ref ${correction.reference})`, {
      sourceRef: correction.correction_no,
    })
    if (correction.kind === 'cash') {
      if (amount > 0) {
        addLine(draft, '1000', amount, 0)
        addLine(draft, '4900', 0, amount)
      } else {
        addLine(draft, '5900', -amount, 0)
        addLine(draft, '1000', 0, -amount)
      }
    } else if (correction.party_type === 'customer') {
      if (amount > 0) {
        addLine(draft, '1100', amount, 0, party)
        addLine(draft, '4900', 0, amount)
      } else {
        addLine(draft, '4900', -amount, 0)
        addLine(draft, '1100', 0, -amount, party)
      }
    } else {
      if (amount > 0) {
        addLine(draft, '5900', amount, 0)
        addLine(draft, '2000', 0, amount, party)
      } else {
        addLine(draft, '2000', -amount, 0, party)
        addLine(draft, '4900', 0, -amount)
      }
    }
    pushDraft(balanceDraft(draft, null))
  }

  // Only sources dated on/before the requested as-of are in scope (posting and reports cut off by entry date).
  const inScope = drafts.filter((draft) => draft.entryDate >= START_DATE && draft.entryDate <= asOf)
  const orderIndex = (draft: JournalDraft) => SOURCE_ORDER[draft.sourceType] ?? 999
  // Dependency depth: sale returns/voids link to (and reverse) the original sale entry, so a sale must
  // be inserted before its reversal on the same accounting date (B1 dependency-first insert).
  const dependencyDepth = (draft: JournalDraft) => (draft.sourceType === 'sale_void' || draft.sourceType === 'sale_return' ? 1 : 0)
  inScope.sort(
    (a, b) =>
      a.entryDate.localeCompare(b.entryDate) ||
      dependencyDepth(a) - dependencyDepth(b) ||
      orderIndex(a) - orderIndex(b) ||
      a.sourceId.localeCompare(b.sourceId),
  )
  return { drafts: inScope, unmapped: unmapped.filter((row) => row.entryDate >= START_DATE && row.entryDate <= asOf), existingByKey, overrides, inventory }
}

/* ------------------------------------------------------------------ */
/* journal posting (idempotent, append-only)                           */
/* ------------------------------------------------------------------ */

function run(db: Db, sql: string, ...params: unknown[]): number {
  return Number(db.prepare(sql).run(...(params as never[])).changes ?? 0)
}

function draftKey(draft: { sourceType: string; sourceId: string }): string {
  return `${draft.sourceType}|${draft.sourceId}`
}

interface UnmappedCategorySummary {
  category: string
  categoryKey: string
  count: number
  totalPaise: number
  expenseIds: string[]
}

export interface UnmappedSummary {
  count: number
  totalPaise: number
  categories: UnmappedCategorySummary[]
}

function summarizeUnmapped(rows: UnmappedExpense[]): UnmappedSummary {
  const map = new Map<string, UnmappedCategorySummary>()
  for (const row of rows) {
    const existing = map.get(row.categoryKey) ?? { category: row.category, categoryKey: row.categoryKey, count: 0, totalPaise: 0, expenseIds: [] }
    existing.count += 1
    existing.totalPaise += row.amountPaise
    existing.expenseIds.push(row.sourceId)
    map.set(row.categoryKey, existing)
  }
  const categories = [...map.values()].sort((a, b) => b.totalPaise - a.totalPaise || a.category.localeCompare(b.category))
  return { count: rows.length, totalPaise: rows.reduce((sum, row) => sum + row.amountPaise, 0), categories }
}

interface PendingSourceSummary {
  count: number
  bySourceType: Record<string, number>
  items: Array<{ sourceType: string; sourceId: string; sourceRef: string | null; entryDate: string; period: string; amountHintPaise: number | null }>
}

function summarizePending(drafts: JournalDraft[]): PendingSourceSummary {
  const bySourceType: Record<string, number> = {}
  for (const draft of drafts) bySourceType[draft.sourceType] = (bySourceType[draft.sourceType] ?? 0) + 1
  return {
    count: drafts.length,
    bySourceType,
    items: drafts.slice(0, 40).map((draft) => ({
      sourceType: draft.sourceType,
      sourceId: draft.sourceId,
      sourceRef: draft.sourceRef,
      entryDate: draft.entryDate,
      period: draft.period,
      amountHintPaise: draftTotals(draft).debitPaise,
    })),
  }
}

function closedPeriodMap(db: Db, storeId: string): Map<string, { status: string; closed_by: string | null; closed_at: string | null; reopened_by: string | null; reopened_at: string | null }> {
  return new Map(
    all<{ period: string; status: string; closed_by: string | null; closed_at: string | null; reopened_by: string | null; reopened_at: string | null }>(
      db,
      'SELECT period, status, closed_by, closed_at, reopened_by, reopened_at FROM accounting_periods WHERE store_id = ?',
      storeId,
    ).map((row) => [row.period, row]),
  )
}

/** Latest closed accounting period (YYYY-MM); everything at or before it is locked for new journals. */
function closedPeriodFrontier(db: Db, storeId: string): string | null {
  const row = one<{ m: string | null }>(db, "SELECT MAX(period) AS m FROM accounting_periods WHERE store_id = ? AND status = 'closed'", storeId)
  return row?.m ?? null
}

export interface PostJournalsInput {
  asOf?: string
}

/**
 * Idempotently generate all missing journal entries for sources dated on/before `asOf` (default: the
 * store business date). Existing entries are never touched; retrying posts 0 new entries. Unmapped
 * expense categories are skipped and reported (never guessed/suspense-posted). Any missing source in
 * a closed accounting period blocks the run (409 PERIOD_CLOSED) until the owner reopens the period.
 */
export function postJournals(ctx: ServiceContext, input: PostJournalsInput = {}): Record<string, unknown> {
  assertPermission(ctx, 'accounting.manage')
  const bd = businessDate(ctx)
  const asOf = input.asOf ?? bd
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  if (asOf > bd) throw badRequest('INVALID_DATE', 'asOf cannot be after the store business date')
  const storeId = ctx.actor.storeId
  return withImmediate(ctx.db, () => {
    const build = buildJournalDrafts(ctx, asOf)
    const pending = build.drafts.filter((draft) => !build.existingByKey.has(draftKey(draft)))
    // B2: closed-period FRONTIER. Closing period P locks P *and every earlier month* for new journals
    // (even if those earlier months have no accounting_periods row). The earliest unposted source's
    // period must be AFTER the latest closed period; otherwise nothing is posted (no partial writes).
    const frontier = closedPeriodFrontier(ctx.db, storeId)
    const blockedDrafts = frontier ? pending.filter((draft) => draft.period <= frontier) : []
    const blockedUnmapped = frontier ? build.unmapped.filter((row) => periodOf(row.entryDate) <= frontier) : []
    if (frontier && (blockedDrafts.length > 0 || blockedUnmapped.length > 0)) {
      const periods = [...new Set([frontier, ...blockedDrafts.map((d) => d.period), ...blockedUnmapped.map((u) => periodOf(u.entryDate))])].sort()
      throw conflict('PERIOD_CLOSED', `Accounting is locked through ${frontier}: a source dated in or before the latest closed period is not journaled. Reopen ${frontier} first (owner only); earlier months are then unlocked too.`, {
        frontier,
        closedThrough: frontier,
        periods,
        blockedSources: [
          ...blockedDrafts.map((d) => ({ sourceType: d.sourceType, sourceId: d.sourceId, entryDate: d.entryDate, period: d.period })),
          ...blockedUnmapped.map((u) => ({ sourceType: 'expense', sourceId: u.sourceId, entryDate: u.entryDate, period: periodOf(u.entryDate), category: u.category })),
        ],
        guidance: `Reopen the latest closed period (${frontier}) before posting; reopening an earlier month alone is not allowed while ${frontier} is closed.`,
      })
    }

    const existingCount = Number(one<{ c: number }>(ctx.db, 'SELECT COUNT(*) AS c FROM journal_entries WHERE store_id = ?', storeId)?.c ?? 0)
    const maxSeq = Number(one<{ m: number }>(ctx.db, 'SELECT COALESCE(MAX(CAST(substr(entry_no, 4) AS INTEGER)), 0) AS m FROM journal_entries WHERE store_id = ?', storeId)?.m ?? 0)
    let seq = Math.max(existingCount, maxSeq)
    const now = ctx.now()
    const nowIso = now.toISOString()
    const entryNos: string[] = []
    const bySourceType: Record<string, number> = {}

    for (const draft of pending) {
      const totals = draftTotals(draft)
      if (totals.debitPaise === 0 || totals.debitPaise !== totals.creditPaise) {
        throw new Error(`Refusing to post unbalanced/empty journal ${draft.sourceType}:${draft.sourceId}`)
      }
      seq += 1
      const entryNo = `JV-${String(seq).padStart(6, '0')}`
      run(
        ctx.db,
        `INSERT INTO journal_entries(id, store_id, entry_no, entry_date, period, source_type, source_id, source_ref, description, reverses_entry_id, debit_total_paise, credit_total_paise, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        draft.id,
        storeId,
        entryNo,
        draft.entryDate,
        draft.period,
        draft.sourceType,
        draft.sourceId,
        draft.sourceRef,
        draft.description,
        draft.reversesEntryId,
        totals.debitPaise,
        totals.creditPaise,
        ctx.actor.userId,
        nowIso,
      )
      draft.lines.forEach((line, index) => {
        const account = accountByCode(line.accountCode)
        run(
          ctx.db,
          `INSERT INTO journal_lines(id, store_id, entry_id, line_no, account_code, account_name, account_type, debit_paise, credit_paise, party_type, party_id, party_name, description, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          newId(),
          storeId,
          draft.id,
          index + 1,
          account.code,
          account.name,
          account.type,
          line.debitPaise,
          line.creditPaise,
          line.partyType,
          line.partyId,
          line.partyName,
          line.description,
          nowIso,
        )
      })
      // Post-insert guard inside the same transaction: header totals must equal the line sums (rollback on bug).
      const sums = one<{ d: number; c: number }>(ctx.db, 'SELECT COALESCE(SUM(debit_paise),0) AS d, COALESCE(SUM(credit_paise),0) AS c FROM journal_lines WHERE entry_id = ?', draft.id)
      if (num(sums?.d) !== totals.debitPaise || num(sums?.c) !== totals.creditPaise) {
        throw new Error(`Journal ${entryNo} line totals do not match header; rolled back`)
      }
      entryNos.push(entryNo)
      bySourceType[draft.sourceType] = (bySourceType[draft.sourceType] ?? 0) + 1
    }

    if (pending.length > 0) {
      writeAudit(ctx.db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'accounting.journals.posted',
        entityType: 'accounting_journals',
        entityId: storeId,
        after: { asOf, postedEntries: pending.length, postedBySourceType: bySourceType, entryNos },
        metadata: { asOf, postedEntries: pending.length, postedBySourceType: bySourceType },
        now,
      })
    }

    return {
      asOf,
      postedEntries: pending.length,
      postedBySourceType: bySourceType,
      entryNos,
      existingEntriesSkipped: build.drafts.length - pending.length,
      totalEntries: existingCount + pending.length,
      unmappedExpenses: summarizeUnmapped(build.unmapped),
    }
  })
}

/* ------------------------------------------------------------------ */
/* journal read views                                                  */
/* ------------------------------------------------------------------ */

interface JournalEntryRow {
  id: string
  store_id: string
  entry_no: string
  entry_date: string
  period: string
  source_type: string
  source_id: string
  source_ref: string | null
  description: string
  reverses_entry_id: string | null
  debit_total_paise: number
  credit_total_paise: number
  created_by: string | null
  created_at: string
}

interface JournalLineRow {
  id: string
  entry_id: string
  line_no: number
  account_code: string
  account_name: string
  account_type: string
  debit_paise: number
  credit_paise: number
  party_type: string | null
  party_id: string | null
  party_name: string | null
  description: string | null
}

function journalEntryViews(db: Db, entries: JournalEntryRow[]): Array<Record<string, unknown>> {
  if (entries.length === 0) return []
  const ids = entries.map((entry) => entry.id)
  const lines = all<JournalLineRow>(db, `SELECT * FROM journal_lines WHERE entry_id IN (${ids.map(() => '?').join(',')}) ORDER BY entry_id ASC, line_no ASC`, ...ids)
  const byEntry = new Map<string, JournalLineRow[]>()
  for (const line of lines) {
    const list = byEntry.get(line.entry_id) ?? []
    list.push(line)
    byEntry.set(line.entry_id, list)
  }
  return entries.map((entry) => ({
    id: entry.id,
    entryNo: entry.entry_no,
    entryDate: entry.entry_date,
    period: entry.period,
    sourceType: entry.source_type,
    sourceId: entry.source_id,
    sourceRef: entry.source_ref,
    description: entry.description,
    reversesEntryId: entry.reverses_entry_id,
    debitTotalPaise: num(entry.debit_total_paise),
    creditTotalPaise: num(entry.credit_total_paise),
    createdAt: entry.created_at,
    lines: (byEntry.get(entry.id) ?? []).map((line) => ({
      lineNo: line.line_no,
      accountCode: line.account_code,
      accountName: line.account_name,
      accountType: line.account_type,
      debitPaise: num(line.debit_paise),
      creditPaise: num(line.credit_paise),
      partyType: line.party_type,
      partyId: line.party_id,
      partyName: line.party_name,
      description: line.description,
    })),
  }))
}

function recentJournalViews(db: Db, storeId: string, asOf: string, limit = 60): Array<Record<string, unknown>> {
  const entries = all<JournalEntryRow>(db, 'SELECT * FROM journal_entries WHERE store_id = ? AND entry_date <= ? ORDER BY entry_date DESC, entry_no DESC LIMIT ?', storeId, asOf, limit)
  return journalEntryViews(db, entries)
}

export interface ListJournalsInput {
  from?: string
  to?: string
  period?: string
  sourceType?: string
  accountCode?: string
  limit?: number
  offset?: number
}

/** Bounded, filterable journal register (entry headers with their balanced lines). Read-only. */
export function listJournals(ctx: ServiceContext, input: ListJournalsInput = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['report.financial', 'accounting.manage'], 'Viewing accounting journals requires report.financial or accounting.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  let from = input.from
  let to = input.to
  if (input.period) {
    const range = validatePeriod(input.period)
    from = range.from
    to = range.to
  }
  if (from !== undefined && !isIsoDate(from)) throw badRequest('INVALID_DATE', 'from must be a real ISO date (YYYY-MM-DD)')
  if (to !== undefined && !isIsoDate(to)) throw badRequest('INVALID_DATE', 'to must be a real ISO date (YYYY-MM-DD)')
  if (from && to && from > to) throw badRequest('INVALID_DATE_RANGE', 'from must not be after to')
  if (input.sourceType && !SOURCE_ORDER[input.sourceType]) throw badRequest('VALIDATION_ERROR', `sourceType must be one of: ${JOURNAL_SOURCE_TYPES.join(', ')}`)
  if (input.accountCode && !ACCOUNT_MAP.has(input.accountCode)) throw badRequest('VALIDATION_ERROR', 'Unknown accountCode')
  const rawLimit = Number(input.limit ?? 50)
  const rawOffset = Number(input.offset ?? 0)
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200) : 50
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  const where: string[] = ['e.store_id = ?']
  const params: unknown[] = [storeId]
  if (from) {
    where.push('e.entry_date >= ?')
    params.push(from)
  }
  if (to) {
    where.push('e.entry_date <= ?')
    params.push(to)
  }
  if (input.sourceType) {
    where.push('e.source_type = ?')
    params.push(input.sourceType)
  }
  if (input.accountCode) {
    where.push('EXISTS (SELECT 1 FROM journal_lines l WHERE l.entry_id = e.id AND l.account_code = ?)')
    params.push(input.accountCode)
  }
  const whereSql = where.join(' AND ')
  const total = Number(one<{ c: number }>(db, `SELECT COUNT(*) AS c FROM journal_entries e WHERE ${whereSql}`, ...params)?.c ?? 0)
  const rows = all<JournalEntryRow>(db, `SELECT e.* FROM journal_entries e WHERE ${whereSql} ORDER BY e.entry_date ASC, e.entry_no ASC LIMIT ? OFFSET ?`, ...params, limit, offset)
  return {
    items: journalEntryViews(db, rows),
    total,
    limit,
    offset,
    filters: { from: from ?? null, to: to ?? null, period: input.period ?? null, sourceType: input.sourceType ?? null, accountCode: input.accountCode ?? null },
    definitions: {
      journals: 'Append-only double-entry entries generated from committed source documents; each entry has debit_total = credit_total and each line has exactly one of debit/credit > 0. Entry dates use the source business date, or the UTC date of the source created/closed/approved timestamp where the source has no business-date column.',
      sources: JOURNAL_SOURCE_TYPES.join(', '),
    },
  }
}

/* ------------------------------------------------------------------ */
/* trial balance                                                       */
/* ------------------------------------------------------------------ */

interface GlBalance {
  debitPaise: number
  creditPaise: number
}

function glBalances(db: Db, storeId: string, asOf: string): Map<string, GlBalance> {
  const rows = all<{ account_code: string; d: number; c: number }>(
    db,
    `SELECT l.account_code AS account_code, COALESCE(SUM(l.debit_paise),0) AS d, COALESCE(SUM(l.credit_paise),0) AS c
     FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
     WHERE e.store_id = ? AND e.entry_date <= ?
     GROUP BY l.account_code`,
    storeId,
    asOf,
  )
  return new Map(rows.map((row) => [row.account_code, { debitPaise: num(row.d), creditPaise: num(row.c) }]))
}

function balanceOf(balances: Map<string, GlBalance>, codes: string[]): number {
  let total = 0
  for (const code of codes) {
    const row = balances.get(code)
    if (row) total += row.debitPaise - row.creditPaise
  }
  return total
}

interface TrialBalanceRow {
  accountCode: string
  accountName: string
  accountType: AccountType
  debitPaise: number
  creditPaise: number
  balancePaise: number
  balanceSide: 'debit' | 'credit' | 'zero'
}

function trialBalanceCore(db: Db, storeId: string, asOf: string): Record<string, unknown> {
  const balances = glBalances(db, storeId, asOf)
  const rows: TrialBalanceRow[] = []
  for (const account of ACCOUNTS) {
    const row = balances.get(account.code)
    if (!row || (row.debitPaise === 0 && row.creditPaise === 0)) continue
    const balance = row.debitPaise - row.creditPaise
    rows.push({
      accountCode: account.code,
      accountName: account.name,
      accountType: account.type,
      debitPaise: row.debitPaise,
      creditPaise: row.creditPaise,
      balancePaise: balance,
      balanceSide: balance > 0 ? 'debit' : balance < 0 ? 'credit' : 'zero',
    })
  }
  const debitTotalPaise = rows.reduce((sum, row) => sum + row.debitPaise, 0)
  const creditTotalPaise = rows.reduce((sum, row) => sum + row.creditPaise, 0)
  const entryStats = one<{ entries: number; lines: number }>(
    db,
    `SELECT (SELECT COUNT(*) FROM journal_entries WHERE store_id = ? AND entry_date <= ?) AS entries,
            (SELECT COUNT(*) FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.store_id = ? AND e.entry_date <= ?) AS lines`,
    storeId,
    asOf,
    storeId,
    asOf,
  )
  const unbalanced = all<{ id: string; entry_no: string; debit_total_paise: number; credit_total_paise: number; line_debit: number; line_credit: number }>(
    db,
    `SELECT e.id AS id, e.entry_no AS entry_no, e.debit_total_paise AS debit_total_paise, e.credit_total_paise AS credit_total_paise,
            COALESCE(SUM(l.debit_paise),0) AS line_debit, COALESCE(SUM(l.credit_paise),0) AS line_credit
     FROM journal_entries e LEFT JOIN journal_lines l ON l.entry_id = e.id
     WHERE e.store_id = ? AND e.entry_date <= ?
     GROUP BY e.id
     HAVING e.debit_total_paise <> COALESCE(SUM(l.debit_paise),0) OR e.credit_total_paise <> COALESCE(SUM(l.credit_paise),0) OR e.debit_total_paise <> e.credit_total_paise`,
    storeId,
    asOf,
  )
  return {
    asOf,
    rows,
    totals: {
      debitPaise: debitTotalPaise,
      creditPaise: creditTotalPaise,
      differencePaise: debitTotalPaise - creditTotalPaise,
      accountsWithActivity: rows.length,
    },
    balanced: debitTotalPaise === creditTotalPaise && unbalanced.length === 0,
    entryCount: num(entryStats?.entries),
    lineCount: num(entryStats?.lines),
    integrity: { ok: unbalanced.length === 0, unbalancedEntries: unbalanced },
    definitions: {
      trialBalance: 'Cumulative debit/credit activity and net balance of every chart account from journal entries dated on or before asOf (entry_date <= asOf). balancePaise = debit - credit (+ = debit balance, − = credit balance). Debit and credit totals must be equal.',
      chart: 'Fixed POC chart of accounts (ACCOUNTS); operating expense categories map to 5100–5195 via built-in defaults and per-store mappings.',
      integrity: 'Every entry header must equal the sum of its lines and debit_total = credit_total. Any anomaly is listed in integrity.unbalancedEntries and makes balanced=false.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* reconciliation to source stock, parties, tax and profit reports     */
/* ------------------------------------------------------------------ */

interface ReconCheck {
  key: string
  label: string
  glPaise: number
  sourcePaise: number
  differencePaise: number
  reconciles: boolean
  basis: string
}

function reconCheck(key: string, label: string, glPaise: number, sourcePaise: number, basis: string): ReconCheck {
  return { key, label, glPaise, sourcePaise, differencePaise: glPaise - sourcePaise, reconciles: glPaise === sourcePaise, basis }
}

/** Reconcile trial-balance control accounts to the existing source reports and ledgers at asOf. */
function reconciliationCore(ctx: ServiceContext, asOf: string): Record<string, unknown> {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const balances = glBalances(db, storeId, asOf)
  const cashGl = balanceOf(balances, ['1000'])

  /* Cash in Drawer = shift opening cash + non-opening cash movements + closed-shift variances, bucketed
     by the SAME accounting dates as the journal builders (B3 shared accounting-date contract): persisted
     store business dates (sale/return/void/payment/expense/correction/open/close), with reversals clamped
     to the original sale date and deterministic fallbacks only for legacy rows. No UTC-vs-IST drift. */
  const shiftDates = loadShiftAccountingDates(db, storeId)
  const shiftOpening = shiftDates.filter((shift) => shift.openingDate && shift.openingDate <= asOf).reduce((sum, shift) => sum + shift.openingCashPaise, 0)
  const cashMovements = loadCashMovementAccountingDates(db, storeId)
    .filter((movement) => movement.type !== 'opening' && movement.accountingDate && movement.accountingDate <= asOf)
    .reduce((sum, movement) => sum + movement.amountPaise, 0)
  const cashVariances = shiftDates
    .filter((shift) => shift.status === 'closed' && shift.variancePaise !== null && shift.varianceDate !== null && shift.varianceDate <= asOf)
    .reduce((sum, shift) => sum + (shift.variancePaise as number), 0)
  const cashSource = shiftOpening + cashMovements + cashVariances

  const customerDues = partyDuesSnapshot(db, storeId, 'customer', asOf)
  const supplierDues = partyDuesSnapshot(db, storeId, 'supplier', asOf)

  const inventory = inventoryReport(ctx, { asOf }) as { totals?: { costValuePaise?: number } }
  const inventorySource = num(inventory.totals?.costValuePaise)

  const tax = taxReport(ctx, { from: START_DATE, to: asOf, maxDays: 20000 }) as {
    registers?: {
      purchases?: { rows?: Array<{ cgstPaise?: number; sgstPaise?: number; igstPaise?: number }>; totals?: { cgstPaise?: number; sgstPaise?: number; igstPaise?: number; taxPaise?: number } }
      sales?: { totals?: { cgstPaise?: number; sgstPaise?: number; igstPaise?: number; taxPaise?: number } }
      returns?: { totals?: { cgstPaise?: number; sgstPaise?: number; igstPaise?: number; taxPaise?: number } }
    }
  }
  const purchaseRows = tax.registers?.purchases?.rows ?? []
  const inputCgstSource = purchaseRows.reduce((sum, row) => sum + num(row.cgstPaise), 0)
  const inputSgstSource = purchaseRows.reduce((sum, row) => sum + num(row.sgstPaise), 0)
  const inputIgstSource = purchaseRows.reduce((sum, row) => sum + num(row.igstPaise), 0)
  const salesTotals = tax.registers?.sales?.totals ?? {}
  const returnTotals = tax.registers?.returns?.totals ?? {}
  const outputCgstSource = num(salesTotals.cgstPaise) - num(returnTotals.cgstPaise)
  const outputSgstSource = num(salesTotals.sgstPaise) - num(returnTotals.sgstPaise)
  const outputIgstSource = num(salesTotals.igstPaise) - num(returnTotals.igstPaise)
  const outputTaxSource = outputCgstSource + outputSgstSource + outputIgstSource

  const profit = profitReport(ctx, { from: START_DATE, to: asOf, maxDays: 20000 }) as { revenueExTaxPaise?: number; cogsPaise?: number }
  const revenueSource = num(profit.revenueExTaxPaise)
  const cogsSource = num(profit.cogsPaise)

  // Failed digital tenders on still-posted sales: GL 1060 should equal the failed tender amount (failure events <= asOf).
  const failedDigitalSource = num(
    one<{ v: number }>(
      db,
      `SELECT COALESCE(SUM(t.amount_paise),0) AS v FROM tenders t JOIN sales s ON s.id = t.sale_id
       WHERE s.store_id = ? AND s.status = 'posted' AND t.mode IN ('upi','card')
         AND EXISTS (SELECT 1 FROM tender_events e WHERE e.tender_id = t.id AND e.action = 'failed' AND MAX(s.business_date, substr(e.created_at, 1, 10)) <= ?)`,
      storeId,
      asOf,
    )?.v,
  )

  const checks: ReconCheck[] = [
    reconCheck('cash', 'Cash in Drawer (1000)', cashGl, cashSource, 'GL 1000 vs shift openings + non-opening cash movements + closed-shift variances, using the SAME accounting dates as GL (persisted business dates; void/return dates clamped to the original sale date)'),
    reconCheck('receivables', 'Accounts Receivable (1100)', balanceOf(balances, ['1100']), customerDues.ledgerBalancePaise, 'GL 1100 vs customer ledger balance (doc_date <= asOf)'),
    reconCheck('payables', 'Accounts Payable (2000)', -balanceOf(balances, ['2000']), supplierDues.ledgerBalancePaise, 'GL 2000 credit balance vs supplier ledger balance (doc_date <= asOf)'),
    reconCheck('inventory', 'Inventory (1200)', balanceOf(balances, ['1200']), inventorySource, 'GL 1200 vs FIN-05 inventory report cost value at asOf (lot cost × total qty across states)'),
    reconCheck('inputCgst', 'Input CGST Credit (1300)', balanceOf(balances, ['1300']), inputCgstSource, 'GL 1300 vs purchase register CGST rows (current supplier state; FIN-04)'),
    reconCheck('inputSgst', 'Input SGST Credit (1310)', balanceOf(balances, ['1310']), inputSgstSource, 'GL 1310 vs purchase register SGST rows (FIN-04)'),
    reconCheck('inputIgst', 'Input IGST Credit (1320)', balanceOf(balances, ['1320']), inputIgstSource, 'GL 1320 vs purchase register IGST rows (FIN-04)'),
    reconCheck('outputCgst', 'Output CGST Payable (2100)', -balanceOf(balances, ['2100']), outputCgstSource, 'GL 2100 credit balance vs sales register CGST − sales-credit-note CGST (FIN-04)'),
    reconCheck('outputSgst', 'Output SGST Payable (2110)', -balanceOf(balances, ['2110']), outputSgstSource, 'GL 2110 credit balance vs sales register SGST − sales-credit-note SGST (FIN-04)'),
    reconCheck('outputIgst', 'Output IGST Payable (2120)', -balanceOf(balances, ['2120']), outputIgstSource, 'GL 2120 credit balance vs sales register IGST − sales-credit-note IGST (FIN-04)'),
    reconCheck('revenue', 'Sales Revenue net of returns (4000 − 4010)', -balanceOf(balances, ['4000']) - balanceOf(balances, ['4010']), revenueSource, 'GL 4000 − GL 4010 vs FIN-05 profit report revenueExTaxPaise (posted sales − returns)'),
    reconCheck('cogs', 'Cost of Goods Sold (5000)', balanceOf(balances, ['5000']), cogsSource, 'GL 5000 vs FIN-05 profit report cogsPaise (sales COGS − return COGS)'),
    reconCheck('digitalShortfall', 'Digital Payment Shortfall (1060)', balanceOf(balances, ['1060']), failedDigitalSource, 'GL 1060 vs failed UPI/card tenders on posted sales (tender_events action=failed; date = max(sale business date, failure UTC date) ≤ asOf)'),
  ]
  const unreconciled = checks.filter((check) => !check.reconciles).map((check) => check.key)
  return {
    asOf,
    checks,
    reconciles: unreconciled.length === 0,
    unreconciled,
    basis: {
      dates: 'Shared accounting-date contract: each source has ONE accounting date used for both its journal and its cash movement. Persisted store business dates: sales, sale_returns, sale_voids, payments, expenses, shifts (opening date and closed date), stock-count approval, supplier credit-note events, shift corrections. A sale void is dated max(sale date, void date); a sales return max(sale date, return date); cash refund movements use the same clamped date. Legacy/fixture rows without a persisted date fall back deterministically to the linked document date or UTC created/closed/approved date.',
      period: `From ${START_DATE} to ${asOf}. Source reports (FIN-04 tax register, FIN-05 profit report, inventory report) are reused directly so definitions match.`,
      tax: 'The tax register and profit report apply current document status filtered by document date (voided sales are excluded; later voids can change an earlier period). Reconciliation is exact at asOf = current business date / latest state; historical asOf with later voids or master changes may differ and should be reviewed. A sale void dated after the original sale sits in the later accounting period; a backdated return is clamped to the sale date for the journal while its tax-register row stays on the return business date.',
      inventory: 'Inventory GL telescopes each lot movement with the inventory report rounding rule, so it matches the report at every asOf. A purchase journal/ledger/tax uses the invoice date while its stock movement uses the posting business date; if an invoice is backdated across an as-of boundary those views differ until the movement date.',
      rounding: 'Sale/purchase round-off and paise-level COGS/inventory rounding differences are booked to 5900 Rounding & Inventory Differences (purchases: 5250 Purchase Differences & Shortages), so control accounts reconcile exactly rather than absorbing differences.',
      unposted: 'Source reports include every committed document; the trial balance only includes posted journals. Any unposted source or unmapped expense therefore shows as a difference until it is mapped and journaled.',
    },
    definitions: {
      adjustments: 'Cash Over/Short (5910), Other Operating Income (4900), Other Operating Expenses (5900/5920), Inventory Adjustments (5200) and Purchase Differences & Shortages (5250) are ledger-only P&L adjustments not present in the FIN-05 profit report; revenue and COGS lines reconcile to that report, total profit does not.',
    },
  }
}

/* ------------------------------------------------------------------ */
/* accounting periods                                                  */
/* ------------------------------------------------------------------ */

export interface PeriodView {
  period: string
  status: 'open' | 'closed'
  closedAt: string | null
  closedBy: string | null
  reopenedAt: string | null
  reopenedBy: string | null
  entryCount: number
  debitTotalPaise: number
  creditTotalPaise: number
  balanced: boolean
  unpostedSources: number
  unmappedExpenses: number
  isCurrent: boolean
  /** True when this period is at or before the latest closed period (new journals are blocked). */
  locked: boolean
  /** True when an earlier month is implicitly locked only because a later period is closed. */
  lockedByLaterClosedPeriod: boolean
}

function listPeriodsCore(ctx: ServiceContext): PeriodView[] {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  const build = buildJournalDrafts(ctx, bd)
  const pending = build.drafts.filter((draft) => !build.existingByKey.has(draftKey(draft)))
  const entryGroups = new Map(
    all<{ period: string; c: number; d: number; c2: number }>(
      db,
      'SELECT period, COUNT(*) AS c, COALESCE(SUM(debit_total_paise),0) AS d, COALESCE(SUM(credit_total_paise),0) AS c2 FROM journal_entries WHERE store_id = ? GROUP BY period',
      storeId,
    ).map((row) => [row.period, row]),
  )
  const statusMap = closedPeriodMap(db, storeId)
  const frontier = closedPeriodFrontier(db, storeId)
  const pendingByPeriod = new Map<string, number>()
  for (const draft of pending) pendingByPeriod.set(draft.period, (pendingByPeriod.get(draft.period) ?? 0) + 1)
  const unmappedByPeriod = new Map<string, number>()
  for (const row of build.unmapped) {
    const period = periodOf(row.entryDate)
    unmappedByPeriod.set(period, (unmappedByPeriod.get(period) ?? 0) + 1)
  }
  const months = new Set<string>([periodOf(bd)])
  for (const period of entryGroups.keys()) months.add(period)
  for (const period of pendingByPeriod.keys()) months.add(period)
  for (const period of unmappedByPeriod.keys()) months.add(period)
  for (const [period, row] of statusMap) if (row.status === 'closed') months.add(period)
  const out: PeriodView[] = []
  for (const period of [...months].sort()) {
    const entries = entryGroups.get(period)
    const status = statusMap.get(period)
    const entryCount = num(entries?.c)
    const debitTotalPaise = num(entries?.d)
    const creditTotalPaise = num(entries?.c2)
    out.push({
      period,
      status: status?.status === 'closed' ? 'closed' : 'open',
      closedAt: status?.closed_at ?? null,
      closedBy: status?.closed_by ?? null,
      reopenedAt: status?.reopened_at ?? null,
      reopenedBy: status?.reopened_by ?? null,
      entryCount,
      debitTotalPaise,
      creditTotalPaise,
      balanced: debitTotalPaise === creditTotalPaise,
      unpostedSources: pendingByPeriod.get(period) ?? 0,
      unmappedExpenses: unmappedByPeriod.get(period) ?? 0,
      isCurrent: period === periodOf(bd),
      locked: frontier !== null && period <= frontier,
      lockedByLaterClosedPeriod: frontier !== null && period < frontier,
    })
  }
  return out
}

/** Close a period: only when every source up to period end is journaled, mapped, and the trial balance reconciles. */
export function closePeriod(ctx: ServiceContext, periodInput: string): Record<string, unknown> {
  assertPermission(ctx, 'accounting.manage')
  const { period, to } = validatePeriod(periodInput)
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  if (period > periodOf(bd)) throw badRequest('FUTURE_PERIOD', 'Cannot close an accounting period after the current business month', { period, currentPeriod: periodOf(bd) })
  return withImmediate(ctx.db, () => {
    const existing = one<{ status: string; closed_at: string | null; closed_by: string | null }>(ctx.db, 'SELECT status, closed_at, closed_by FROM accounting_periods WHERE store_id = ? AND period = ?', storeId, period)
    if (existing?.status === 'closed') {
      return { period, status: 'closed', alreadyClosed: true, closedAt: existing.closed_at, closedBy: existing.closed_by }
    }
    const build = buildJournalDrafts(ctx, to)
    const pending = build.drafts.filter((draft) => !build.existingByKey.has(draftKey(draft)))
    const unmapped = build.unmapped
    if (pending.length > 0 || unmapped.length > 0) {
      throw conflict('PERIOD_NOT_READY', 'Post and map every source up to the period end before closing this accounting period', {
        period,
        unpostedSources: summarizePending(pending),
        unmappedExpenses: summarizeUnmapped(unmapped),
      })
    }
    const tb = trialBalanceCore(ctx.db, storeId, to) as { balanced: boolean; integrity: { ok: boolean } }
    if (!tb.balanced || !tb.integrity.ok) throw conflict('PERIOD_NOT_READY', 'The trial balance is not balanced; the period cannot be closed', { period, balanced: tb.balanced })
    const recon = reconciliationCore(ctx, to) as { reconciles: boolean; unreconciled: string[] }
    if (!recon.reconciles) {
      throw conflict('PERIOD_NOT_READY', 'Control accounts do not reconcile at the period end; resolve the differences (or post missing journals) before closing', {
        period,
        reconciliation: { reconciles: false, unreconciled: recon.unreconciled },
      })
    }
    const now = ctx.now()
    const nowIso = now.toISOString()
    run(
      ctx.db,
      `INSERT INTO accounting_periods(store_id, period, status, closed_by, closed_at, updated_at) VALUES (?, ?, 'closed', ?, ?, ?)
       ON CONFLICT(store_id, period) DO UPDATE SET status = 'closed', closed_by = excluded.closed_by, closed_at = excluded.closed_at, updated_at = excluded.updated_at`,
      storeId,
      period,
      ctx.actor.userId,
      nowIso,
      nowIso,
    )
    writeAudit(ctx.db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'accounting.period.closed',
      entityType: 'accounting_period',
      entityId: period,
      after: { period, status: 'closed', entryCount: (tb as unknown as { entryCount?: number }).entryCount ?? null, reconciles: true },
      now,
    })
    return { period, status: 'closed', alreadyClosed: false, closedAt: nowIso, closedBy: ctx.actor.userId, reconciles: true }
  })
}

/** Reopen a closed period: owner-only (`store.manage`); audited. After reopening, new journals can post into it. */
export function reopenPeriod(ctx: ServiceContext, periodInput: string): Record<string, unknown> {
  assertPermission(ctx, 'store.manage')
  const { period } = validatePeriod(periodInput)
  const storeId = ctx.actor.storeId
  return withImmediate(ctx.db, () => {
    // B2: cannot reopen an earlier month while a later period is still closed (the later frontier locks it).
    const laterClosedPeriods = all<{ period: string }>(ctx.db, "SELECT period FROM accounting_periods WHERE store_id = ? AND status = 'closed' AND period > ? ORDER BY period ASC", storeId, period).map((row) => row.period)
    if (laterClosedPeriods.length > 0) {
      throw conflict('REOPEN_LATER_CLOSED_FIRST', `Reopen the later closed period first (${laterClosedPeriods.join(', ')}); an earlier month cannot be reopened while a later period is closed`, {
        period,
        laterClosedPeriods,
        latestClosedPeriod: laterClosedPeriods[laterClosedPeriods.length - 1],
      })
    }
    const existing = one<{ status: string }>(ctx.db, 'SELECT status FROM accounting_periods WHERE store_id = ? AND period = ?', storeId, period)
    if (!existing || existing.status !== 'closed') return { period, status: 'open', alreadyOpen: true }
    const now = ctx.now()
    const nowIso = now.toISOString()
    run(ctx.db, "UPDATE accounting_periods SET status = 'open', reopened_by = ?, reopened_at = ?, updated_at = ? WHERE store_id = ? AND period = ?", ctx.actor.userId, nowIso, nowIso, storeId, period)
    writeAudit(ctx.db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'accounting.period.reopened',
      entityType: 'accounting_period',
      entityId: period,
      before: { period, status: 'closed' },
      after: { period, status: 'open' },
      now,
    })
    return { period, status: 'open', alreadyOpen: false, reopenedAt: nowIso, reopenedBy: ctx.actor.userId }
  })
}

/** Period list for API/UI: months with journal activity/pending sources/closed state + the current business month. */
export function listAccountingPeriods(ctx: ServiceContext): Record<string, unknown> {
  assertAnyPermission(ctx, ['report.financial', 'accounting.manage'], 'Viewing accounting periods requires report.financial or accounting.manage')
  const storeId = ctx.actor.storeId
  return { currentPeriod: periodOf(businessDate(ctx)), closedThrough: closedPeriodFrontier(ctx.db, storeId), periods: listPeriodsCore(ctx) }
}

/* ------------------------------------------------------------------ */
/* overview (single read for the Accounting tab)                       */
/* ------------------------------------------------------------------ */

export interface AccountingOverviewInput {
  asOf?: string
  period?: string
}

export function accountingOverview(ctx: ServiceContext, input: AccountingOverviewInput = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['report.financial', 'accounting.manage'], 'Viewing accounting requires report.financial or accounting.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const bd = businessDate(ctx)
  let asOf = input.asOf ?? bd
  let periodFilter: string | null = null
  if (input.period) {
    const range = validatePeriod(input.period)
    asOf = range.to
    periodFilter = input.period
  }
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  const build = buildJournalDrafts(ctx, asOf)
  const pending = build.drafts.filter((draft) => !build.existingByKey.has(draftKey(draft)))
  const trialBalance = trialBalanceCore(db, storeId, asOf)
  const reconciliation = reconciliationCore(ctx, asOf)
  const periods = listPeriodsCore(ctx)
  const mappings = listExpenseMappings(ctx)
  const journalStats = one<{ entries: number; lines: number; min_date: string | null; max_date: string | null }>(
    db,
    `SELECT (SELECT COUNT(*) FROM journal_entries WHERE store_id = ? AND entry_date <= ?) AS entries,
            (SELECT COUNT(*) FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.store_id = ? AND e.entry_date <= ?) AS lines,
            (SELECT MIN(entry_date) FROM journal_entries WHERE store_id = ? AND entry_date <= ?) AS min_date,
            (SELECT MAX(entry_date) FROM journal_entries WHERE store_id = ? AND entry_date <= ?) AS max_date`,
    storeId,
    asOf,
    storeId,
    asOf,
    storeId,
    asOf,
    storeId,
    asOf,
  )
  const periodStatusRow = closedPeriodMap(db, storeId).get(periodOf(asOf))
  const frontier = closedPeriodFrontier(db, storeId)
  const periodLocked = frontier !== null && periodOf(asOf) <= frontier
  return {
    generatedAt: ctx.now().toISOString(),
    store: storeInfo(db, storeId),
    businessDate: bd,
    asOf,
    period: periodFilter ?? periodOf(asOf),
    periodFilter,
    periodStatus: periodStatusRow?.status === 'closed' ? 'closed' : 'open',
    periodLocked,
    closedThrough: frontier,
    chartOfAccounts: ACCOUNTS.map((account) => ({ ...account })),
    mappings: mappings.mappings,
    mappingAccounts: mappings.expenseAccounts,
    storeOverrides: mappings.storeOverrides,
    journalSummary: {
      entryCount: num(journalStats?.entries),
      lineCount: num(journalStats?.lines),
      firstEntryDate: journalStats?.min_date ?? null,
      lastEntryDate: journalStats?.max_date ?? null,
    },
    journals: {
      items: recentJournalViews(db, storeId, asOf, 60),
      total: num(journalStats?.entries),
      limit: 60,
      note: 'Shows up to the 60 newest entries up to asOf. Use GET /api/accounting/journals for the full filterable register and GET /api/accounting/export for the complete accountant workbook.',
    },
    trialBalance,
    reconciliation,
    periods,
    posting: {
      unpostedSources: summarizePending(pending),
      unmappedExpenses: summarizeUnmapped(build.unmapped),
      closedThrough: frontier,
      closedPeriodsBlocking: frontier
        ? [...new Set([...pending.filter((d) => d.period <= frontier).map((d) => d.period), ...build.unmapped.filter((u) => periodOf(u.entryDate) <= frontier).map((u) => periodOf(u.entryDate))])].sort()
        : [],
    },
    definitions: {
      workflow: '1) Map any unmapped expense categories. 2) Post missing journals (idempotent). 3) Review the trial balance and reconciliation. 4) Export the accountant workbook (blocked while sources are unposted or unmapped). 5) Close the period; reopen is owner-only.',
      sourceDates:
        'Entry date = the source business date where it exists (sale/return business_date, purchase invoice_date, payment business_date, opening ledger doc_date, ledger-correction ledger doc_date). Sources without a business-date column use the UTC date of created/closed/approved timestamp (expenses, voids, cash corrections, supplier credit notes, stock-count approvals, shift variance/opening). period = entry_date YYYY-MM.',
      adjustments:
        'Ledger-only P&L items not in FIN-05 profit report: 5900 Rounding & Inventory Differences (sale/purchase round-off + paise rounding + cash corrections), 5250 Purchase Differences & Shortages (rejected/short purchase goods, shipping/round-off), 5910 Cash Over/Short, 4920/4900 Other Operating Income, 5200 Inventory Adjustments, 5920 Other Operating Expenses. Revenue & COGS lines reconcile to the profit report; total profit is therefore not expected to equal the FIN-05 gross profit.',
      inventoryPolicy:
        'Inventory is valued at landed cost and telescopes to the inventory report across all lot states. Supplier credit notes do not change that report lot valuation (states move, total qty is unchanged), so they credit 4020 Purchase Returns & Allowances rather than Inventory.',
      periodPolicy:
        'Accounting periods are calendar months. Closing requires every source up to period end to be journaled/mapped, a balanced trial balance and reconciled control accounts. Closing period P sets the closed-period frontier = max(closed period): ANY new journal dated in P or any EARLIER month is rejected (409 PERIOD_CLOSED, no partial writes), even if that earlier month has no accounting_periods row. Reopening an earlier month is refused while a later closed period exists (REOPEN_LATER_CLOSED_FIRST): reopen the latest closed period first (owner-only store.manage), then earlier months. Closing an older month while a later closed period exists is allowed once all its sources are journaled.',
    },
    limitations: [
      'Fixed POC chart of accounts (not user-editable). Expense categories are freely mapped to operating expense accounts 5100–5195.',
      'No VAT/TDS, bank reconciliation, fixed assets, depreciation, or statutory filing. Journals are a local accounting record; an accountant must review before filing.',
      'Historical as-of reconciliation to the tax register and profit report depends on current document status (voids made later change earlier periods); reconcile at the current business date or period end after all known voids.',
      'A purchase journal uses the supplier invoice date (matching FIN-04 and the supplier ledger) while its stock movement uses the posting business date; a backdated invoice across an as-of cut-off can make inventory GL/report differ until that date.',
      'Supplier returns that are not credit notes (write-off/replacement/disposition) do not change the ledger and are not journaled; only credit_note events (with amount) are.',
      'Adjustment-mode payments are allocation links for supplier credit notes and are not journaled separately; the supplier credit-note event is.',
    ],
  }
}

/* ------------------------------------------------------------------ */
/* trial balance read + accountant export                              */
/* ------------------------------------------------------------------ */

export interface TrialBalanceInput {
  asOf?: string
  period?: string
  format?: 'json' | 'csv'
  report?: 'trial-balance' | 'journals'
}

function resolveAsOfInput(ctx: ServiceContext, asOfInput?: string, periodInput?: string): { asOf: string; from: string; to: string; period: string | null; scopeLabel: string } {
  if (periodInput) {
    const range = validatePeriod(periodInput)
    return { asOf: range.to, from: range.from, to: range.to, period: range.period, scopeLabel: range.period }
  }
  const asOf = asOfInput ?? businessDate(ctx)
  if (!isIsoDate(asOf)) throw badRequest('INVALID_DATE', 'asOf must be a real ISO date (YYYY-MM-DD)')
  return { asOf, from: START_DATE, to: asOf, period: null, scopeLabel: `to-${asOf}` }
}

/** Trial balance + reconciliation read (JSON or CSV). Cumulative as-of; `period` sets asOf to period end. */
export function trialBalanceReport(ctx: ServiceContext, input: TrialBalanceInput = {}): Record<string, unknown> | { __csv: true; filename: string; csv: string; rowCount: number } {
  assertAnyPermission(ctx, ['report.financial', 'accounting.manage'], 'Viewing the trial balance requires report.financial or accounting.manage')
  const format = input.format ?? 'json'
  if (format !== 'json' && format !== 'csv') throw badRequest('VALIDATION_ERROR', 'format must be json or csv')
  const scope = resolveAsOfInput(ctx, input.asOf, input.period)
  const trialBalance = trialBalanceCore(ctx.db, ctx.actor.storeId, scope.asOf)
  const reconciliation = reconciliationCore(ctx, scope.asOf)
  const periodRow = closedPeriodMap(ctx.db, ctx.actor.storeId).get(periodOf(scope.asOf))
  const frontier = closedPeriodFrontier(ctx.db, ctx.actor.storeId)
  const periodLocked = frontier !== null && periodOf(scope.asOf) <= frontier
  if (format === 'csv') {
    const rows: Array<{ accountCode: string; accountName: string; accountType: string; debitPaise: number; creditPaise: number; balancePaise: number; balanceSide: string }> = (trialBalance.rows as TrialBalanceRow[]).map((row) => ({
      accountCode: row.accountCode,
      accountName: row.accountName,
      accountType: row.accountType,
      debitPaise: row.debitPaise,
      creditPaise: row.creditPaise,
      balancePaise: row.balancePaise,
      balanceSide: row.balanceSide,
    }))
    const totals = trialBalance.totals as { debitPaise: number; creditPaise: number; differencePaise: number }
    rows.push({ accountCode: '', accountName: 'TOTAL', accountType: '', debitPaise: totals.debitPaise, creditPaise: totals.creditPaise, balancePaise: 0, balanceSide: 'zero' })
    const csv = toCsv(['accountCode', 'accountName', 'accountType', 'debitPaise', 'creditPaise', 'balancePaise', 'balanceSide'], rows as unknown as Array<Record<string, unknown>>)
    const rowCount = rows.length
    withImmediate(ctx.db, () => {
      writeAudit(ctx.db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'accounting.exported',
        entityType: 'accounting_export',
        entityId: `trial-balance:${scope.scopeLabel}`,
        metadata: { format: 'csv', report: 'trial-balance', asOf: scope.asOf, period: scope.period, rowCount },
        now: ctx.now(),
      })
    })
    return { __csv: true, filename: `accountant-trial-balance-${scope.scopeLabel}.csv`, csv, rowCount }
  }
  return {
    asOf: scope.asOf,
    period: scope.period ?? periodOf(scope.asOf),
    periodStatus: periodRow?.status === 'closed' ? 'closed' : 'open',
    periodLocked,
    closedThrough: frontier,
    ...trialBalance,
    reconciliation,
    definitions: {
      ...(trialBalance.definitions as Record<string, unknown>),
      reconciliation: 'Control accounts (cash, receivables, payables, inventory, input/output GST, revenue, COGS, digital shortfall) are compared with the existing source ledgers/reports at asOf; see reconciliation.checks.',
      accountingDates: 'One accounting date per source is shared by GL and cash: persisted store business dates (sale/return/void/payment/expense/shift/stock-count/credit-note/correction); void date = max(sale date, void date); return date = max(sale date, return date). See reconciliation.basis.dates.',
    },
  }
}

export interface AccountingExportInput {
  asOf?: string
  period?: string
  format?: 'csv' | 'xlsx' | 'json'
  report?: 'journals' | 'trial-balance'
}

export type AccountingExportResult =
  | { __csv: true; filename: string; csv: string; rowCount: number }
  | { __xlsx: true; filename: string; buffer: Uint8Array; rowCount: number }
  | Record<string, unknown>

interface ExportScope {
  asOf: string
  from: string
  to: string
  period: string | null
  scopeLabel: string
}

function buildExportBundle(ctx: ServiceContext, scope: ExportScope): {
  entries: Array<Record<string, unknown>>
  trialBalance: Record<string, unknown>
  reconciliation: Record<string, unknown>
  mappings: EffectiveMapping[]
  periods: PeriodView[]
} {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const entries = journalEntryViews(
    db,
    all<JournalEntryRow>(db, 'SELECT * FROM journal_entries WHERE store_id = ? AND entry_date >= ? AND entry_date <= ? ORDER BY entry_date ASC, entry_no ASC', storeId, scope.from, scope.to),
  )
  return {
    entries,
    trialBalance: trialBalanceCore(db, storeId, scope.asOf),
    reconciliation: reconciliationCore(ctx, scope.asOf),
    mappings: listExpenseMappings(ctx).mappings,
    periods: listPeriodsCore(ctx),
  }
}

interface FlatJournalLine {
  entryNo: string
  entryDate: string
  period: string
  sourceType: string
  sourceRef: string | null
  entryDescription: string
  lineNo: number
  accountCode: string
  accountName: string
  accountType: string
  debitPaise: number
  creditPaise: number
  partyType: string | null
  partyName: string | null
  lineDescription: string | null
  reversesEntryNo: string | null
}

function flattenJournalLines(entries: Array<Record<string, unknown>>): FlatJournalLine[] {
  const entryNoById = new Map(entries.map((entry) => [String(entry.id), String(entry.entryNo)]))
  const out: FlatJournalLine[] = []
  for (const entry of entries) {
    for (const line of (entry.lines as Array<Record<string, unknown>>) ?? []) {
      out.push({
        entryNo: String(entry.entryNo),
        entryDate: String(entry.entryDate),
        period: String(entry.period),
        sourceType: String(entry.sourceType),
        sourceRef: (entry.sourceRef as string | null) ?? null,
        entryDescription: String(entry.description),
        lineNo: num(line.lineNo),
        accountCode: String(line.accountCode),
        accountName: String(line.accountName),
        accountType: String(line.accountType),
        debitPaise: num(line.debitPaise),
        creditPaise: num(line.creditPaise),
        partyType: (line.partyType as string | null) ?? null,
        partyName: (line.partyName as string | null) ?? null,
        lineDescription: (line.description as string | null) ?? null,
        reversesEntryNo: entry.reversesEntryId ? entryNoById.get(String(entry.reversesEntryId)) ?? null : null,
      })
    }
  }
  return out
}

const JOURNAL_CSV_COLUMNS = [
  'entryNo',
  'entryDate',
  'period',
  'sourceType',
  'sourceRef',
  'entryDescription',
  'lineNo',
  'accountCode',
  'accountName',
  'accountType',
  'debitPaise',
  'creditPaise',
  'partyType',
  'partyName',
  'lineDescription',
  'reversesEntryNo',
]

/**
 * Accountant export: complete journal register CSV, a full multi-sheet XLSX workbook (Journal,
 * JournalLines, TrialBalance, ChartOfAccounts, Reconciliation, Mappings, Periods, About) or a JSON
 * bundle. Refused (409 ACCOUNTING_EXPORT_BLOCKED) while any source in scope is unposted or an
 * expense category is unmapped — an incomplete journal is never exported silently.
 */
/** Spreadsheet formula-injection guard for XLSX text cells (same rule as the CSV escaper). */
function xlsxSafeValue(value: unknown): unknown {
  if (typeof value === 'string' && (/^\s*[=+\-@]/.test(value) || /^[\t\r]/.test(value))) return `'${value}`
  return value
}

function xlsxSheet(rows: readonly object[]): XLSX.WorkSheet {
  const safe = rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, xlsxSafeValue(value)])))
  return XLSX.utils.json_to_sheet(safe)
}

export function exportAccounting(ctx: ServiceContext, input: AccountingExportInput = {}): AccountingExportResult {
  assertAnyPermission(ctx, ['report.financial', 'accounting.manage'], 'Exporting accounting requires report.financial or accounting.manage')
  assertPermission(ctx, 'report.export')
  const format = input.format ?? 'xlsx'
  if (!['csv', 'xlsx', 'json'].includes(format)) throw badRequest('VALIDATION_ERROR', 'format must be csv, xlsx or json')
  const report = input.report ?? 'journals'
  if (format === 'csv' && report !== 'journals' && report !== 'trial-balance') throw badRequest('VALIDATION_ERROR', 'report must be journals or trial-balance')
  if (format !== 'csv' && report === 'trial-balance') throw badRequest('VALIDATION_ERROR', 'report=trial-balance is only supported with format=csv')
  const scope = resolveAsOfInput(ctx, input.asOf, input.period)
  const storeId = ctx.actor.storeId

  // Export integrity gate: every committed source in scope must be journaled and every expense mapped.
  const build = buildJournalDrafts(ctx, scope.asOf)
  const pending = build.drafts.filter((draft) => !build.existingByKey.has(draftKey(draft)))
  const unmapped = build.unmapped
  if (pending.length > 0 || unmapped.length > 0) {
    throw conflict('ACCOUNTING_EXPORT_BLOCKED', 'The accountant export is blocked until every source in scope is journaled and every expense category is mapped', {
      asOf: scope.asOf,
      period: scope.period,
      unpostedSources: summarizePending(pending),
      unmappedExpenses: summarizeUnmapped(unmapped),
      guidance: 'Map the listed expense categories, then post missing journals, then export again.',
    })
  }

  const bundle = buildExportBundle(ctx, scope)
  const entries = bundle.entries
  const trialBalance = bundle.trialBalance
  const reconciliation = bundle.reconciliation
  const flat = flattenJournalLines(entries)
  const periodStatus = closedPeriodMap(ctx.db, storeId).get(periodOf(scope.asOf))?.status === 'closed' ? 'closed' : 'open'
  const frontier = closedPeriodFrontier(ctx.db, storeId)
  const periodLocked = frontier !== null && periodOf(scope.asOf) <= frontier
  const store = storeInfo(ctx.db, storeId)
  const tbRows = (trialBalance.rows as TrialBalanceRow[]).map((row) => ({ ...row }))
  const mappingsRows = bundle.mappings.map((mapping) => ({
    categoryKey: mapping.categoryKey,
    categoryLabel: mapping.categoryLabel,
    accountCode: mapping.accountCode,
    accountName: mapping.accountName,
    source: mapping.source,
  }))
  const periodRows = bundle.periods.map((period) => ({ ...period }))
  const reconciles = (reconciliation.checks as ReconCheck[]).map((check) => ({ ...check }))

  const auditExport = (meta: Record<string, unknown>): void => {
    withImmediate(ctx.db, () => {
      writeAudit(ctx.db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'accounting.exported',
        entityType: 'accounting_export',
        entityId: `${format}:${scope.scopeLabel}:${report}`,
        metadata: { format, report, asOf: scope.asOf, period: scope.period, from: scope.from, to: scope.to, entries: entries.length, lines: flat.length, ...meta },
        now: ctx.now(),
      })
    })
  }

  if (format === 'csv') {
    if (report === 'trial-balance') {
      const rows: Array<{ accountCode: string; accountName: string; accountType: string; debitPaise: number; creditPaise: number; balancePaise: number; balanceSide: string }> = tbRows.map((row) => ({
        accountCode: row.accountCode,
        accountName: row.accountName,
        accountType: row.accountType,
        debitPaise: row.debitPaise,
        creditPaise: row.creditPaise,
        balancePaise: row.balancePaise,
        balanceSide: row.balanceSide,
      }))
      const totals = trialBalance.totals as { debitPaise: number; creditPaise: number }
      rows.push({ accountCode: '', accountName: 'TOTAL', accountType: '', debitPaise: totals.debitPaise, creditPaise: totals.creditPaise, balancePaise: 0, balanceSide: 'zero' })
      const csv = toCsv(['accountCode', 'accountName', 'accountType', 'debitPaise', 'creditPaise', 'balancePaise', 'balanceSide'], rows as unknown as Array<Record<string, unknown>>)
      auditExport({ rowCount: rows.length, report: 'trial-balance' })
      return { __csv: true, filename: `accountant-trial-balance-${scope.scopeLabel}.csv`, csv, rowCount: rows.length }
    }
    const csv = toCsv(JOURNAL_CSV_COLUMNS, flat as unknown as Array<Record<string, unknown>>)
    auditExport({ rowCount: flat.length, report: 'journals' })
    return { __csv: true, filename: `accountant-journal-register-${scope.scopeLabel}.csv`, csv, rowCount: flat.length }
  }

  if (format === 'json') {
    auditExport({ report: 'journals', entries: entries.length, lines: flat.length })
    return {
      generatedAt: ctx.now().toISOString(),
      scope: { ...scope, periodStatus, periodLocked, closedThrough: frontier },
      store,
      chartOfAccounts: ACCOUNTS,
      mappings: mappingsRows,
      journals: entries,
      trialBalance,
      reconciliation,
      periods: periodRows,
      exportCsvColumns: JOURNAL_CSV_COLUMNS,
      definitions: {
        journalRegister: 'One row per journal line; entryNo groups lines into a balanced entry; reversesEntryNo links a sale-void reversal to the original sale entry. DebitPaise and CreditPaise are integer paise.',
        csvSafety: 'Text cells beginning with = + - @ (optionally after whitespace, or a tab/CR) are prefixed with an apostrophe; numeric cells remain numeric.',
        workbookSheets: 'Journal (entry headers), JournalLines, TrialBalance, ChartOfAccounts, Reconciliation, Mappings, Periods, About.',
      },
    }
  }

  // XLSX workbook: multi-sheet accountant handover.
  const wb = XLSX.utils.book_new()
  const aboutRows = [
    { field: 'Report', value: 'FIN-06 accounting journals & trial balance — accountant export' },
    { field: 'Store', value: String((store as { name?: string }).name ?? '') },
    { field: 'As of', value: scope.asOf },
    { field: 'Period', value: scope.period ?? '(as-of cumulative, from 2000-01-01)' },
    { field: 'Period status', value: periodStatus },
    { field: 'Closed through (frontier)', value: frontier ?? '—' },
    { field: 'Period locked', value: periodLocked ? 'yes' : 'no' },
    { field: 'From', value: scope.from },
    { field: 'To', value: scope.to },
    { field: 'Generated at', value: ctx.now().toISOString() },
    { field: 'Journal entries', value: entries.length },
    { field: 'Journal lines', value: flat.length },
    { field: 'Trial balance balanced', value: String((trialBalance as { balanced?: boolean }).balanced ?? false) },
    { field: 'Control accounts reconcile', value: String((reconciliation as { reconciles?: boolean }).reconciles ?? false) },
    { field: 'Basis', value: 'Fixed POC chart of accounts. Journals are append-only and generated idempotently from committed operational documents; source records and closed-shift snapshots are never edited.' },
    { field: 'Period convention', value: 'Entry date = the shared accounting date of the source: persisted store business date; a sale void = max(sale date, void date); a sales return = max(sale date, return date); legacy fallback = UTC date of created/closed/approved timestamp. Period = YYYY-MM of entry date. Closing a period locks it and every earlier month (closed-period frontier).' },
    { field: 'Adjustments not in FIN-05 profit', value: '5900 Rounding & Inventory Differences, 5250 Purchase Differences & Shortages, 5910 Cash Over/Short, 4900 Other Operating Income, 5200 Inventory Adjustments, 5920 Other Operating Expenses. Revenue and COGS lines reconcile to FIN-05; total profit does not include these adjustments.' },
    { field: 'Limitations', value: 'Local accounting record only; no statutory filing, VAT/TDS, fixed assets or bank reconciliation. Accountant review required before filing. Historical as-of tax/profit reconciliation depends on current void status.' },
  ]
  XLSX.utils.book_append_sheet(wb, xlsxSheet(aboutRows), 'About')
  XLSX.utils.book_append_sheet(
    wb,
    xlsxSheet(
      entries.map((entry) => ({
        entryNo: entry.entryNo,
        entryDate: entry.entryDate,
        period: entry.period,
        sourceType: entry.sourceType,
        sourceRef: entry.sourceRef,
        description: entry.description,
        debitTotalPaise: entry.debitTotalPaise,
        creditTotalPaise: entry.creditTotalPaise,
        reversesEntryNo: entry.reversesEntryId ? entries.find((candidate) => candidate.id === entry.reversesEntryId)?.entryNo ?? null : null,
        createdAt: entry.createdAt,
      })),
    ),
    'Journal',
  )
  XLSX.utils.book_append_sheet(wb, xlsxSheet(flat), 'JournalLines')
  XLSX.utils.book_append_sheet(
    wb,
    xlsxSheet([
      ...tbRows,
      {
        accountCode: '',
        accountName: 'TOTAL',
        accountType: '',
        debitPaise: (trialBalance.totals as { debitPaise: number }).debitPaise,
        creditPaise: (trialBalance.totals as { creditPaise: number }).creditPaise,
        balancePaise: (trialBalance.totals as { differencePaise: number }).differencePaise,
        balanceSide: (trialBalance.totals as { differencePaise: number }).differencePaise === 0 ? 'zero' : 'debit',
      },
    ]),
    'TrialBalance',
  )
  XLSX.utils.book_append_sheet(wb, xlsxSheet(ACCOUNTS.map((account) => ({ ...account }))), 'ChartOfAccounts')
  XLSX.utils.book_append_sheet(wb, xlsxSheet(mappingsRows), 'Mappings')
  XLSX.utils.book_append_sheet(wb, xlsxSheet(reconciles), 'Reconciliation')
  XLSX.utils.book_append_sheet(wb, xlsxSheet(periodRows), 'Periods')
  const buffer = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Uint8Array
  auditExport({ report: 'journals', rowCount: flat.length, entries: entries.length })
  return { __xlsx: true, filename: `accountant-export-${scope.scopeLabel}.xlsx`, buffer, rowCount: flat.length }
}
