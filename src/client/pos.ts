/**
 * Shared formatting, tender-draft and contract helpers for the connected POS
 * screens (counter billing, invoices & returns, prescription workspace).
 * All money is integer paise at the API boundary; operator input is rupees.
 */
import { ApiError } from './api'

export function formatMoney(paise: number | null | undefined): string {
  const value = Number(paise)
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(
    (Number.isFinite(value) ? value : 0) / 100,
  )
}

export function paiseToInput(paise: number | null | undefined): string {
  const value = Number(paise)
  return ((Number.isFinite(value) ? value : 0) / 100).toFixed(2)
}

/** Parse a rupee amount typed by the operator into integer paise, or null when malformed. */
export function parseRupeesToPaise(raw: string): number | null {
  const cleaned = raw.trim().replace(/,/g, '')
  if (!cleaned) return 0
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null
  const [whole, fraction = ''] = cleaned.split('.')
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
}

export function newIdempotencyKey(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}-${random}`
}

export function shortId(id: string | null | undefined): string {
  if (!id) return '—'
  return id.length > 10 ? `${id.slice(0, 8)}…` : id
}

export function titleCase(value: string | null | undefined): string {
  if (!value) return '—'
  const text = value.replace(/_/g, ' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export function statusTone(status: string | null | undefined): 'neutral' | 'good' | 'warn' | 'bad' | 'info' {
  switch (status) {
    case 'posted':
    case 'verified':
    case 'saleable':
    case 'confirmed':
      return 'good'
    case 'partially_fulfilled':
    case 'captured':
    case 'pending':
    case 'quarantined':
      return 'warn'
    case 'voided':
    case 'rejected':
    case 'mismatch':
    case 'disposed':
      return 'bad'
    case 'fulfilled':
    case 'supplier_return':
      return 'info'
    default:
      return 'neutral'
  }
}

export function modeLabel(mode: string): string {
  return (
    {
      cash: 'Cash',
      upi: 'UPI',
      card: 'Card',
      credit: 'Credit',
    }[mode] ?? titleCase(mode)
  )
}

export function dispositionLabel(value: string | null | undefined): string {
  return (
    {
      quarantined: 'Quarantined — awaiting pharmacist',
      saleable: 'Returned to saleable stock',
      disposed: 'Disposed / destroyed',
      supplier_return: 'Held for supplier return',
    }[value ?? ''] ?? titleCase(value)
  )
}

/** Fetch a server-rendered receipt (HTML) with the session cookie; surfaces JSON errors. */
export async function fetchReceiptHtml(path: string): Promise<string> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, { credentials: 'same-origin', headers: { Accept: 'text/html, application/json' } })
  } catch {
    throw new ApiError(0, 'LOCAL_SERVER_UNREACHABLE', 'The local workspace server is not reachable. Check that the Pharmacy app is running on this PC.')
  }
  const text = await response.text()
  if (!response.ok) {
    let code = `HTTP_${response.status}`
    let message = 'The receipt could not be rendered.'
    try {
      const payload = JSON.parse(text) as { error?: { code?: string; message?: string } }
      if (payload.error?.code) code = payload.error.code
      if (payload.error?.message) message = payload.error.message
    } catch {
      /* leave the generic message */
    }
    throw new ApiError(response.status, code, message)
  }
  return text
}

// ── Tender drafts ───────────────────────────────────────────────────────────

export type TenderMode = 'cash' | 'upi' | 'card' | 'credit'
export const TENDER_MODES: TenderMode[] = ['cash', 'upi', 'card', 'credit']

export interface TenderDraft {
  amount: string
  tendered: string
  reference: string
  confirmed: boolean
}

export type TenderDrafts = Record<TenderMode, TenderDraft>

export function emptyTenderDrafts(): TenderDrafts {
  return {
    cash: { amount: '', tendered: '', reference: '', confirmed: true },
    upi: { amount: '', tendered: '', reference: '', confirmed: true },
    card: { amount: '', tendered: '', reference: '', confirmed: true },
    credit: { amount: '', tendered: '', reference: '', confirmed: true },
  }
}

export interface TenderPayload {
  mode: TenderMode
  amountPaise: number
  tenderedPaise?: number
  reference?: string
  status?: 'pending' | 'confirmed'
}

export interface TenderSummary {
  payload: TenderPayload[]
  issue: string
  allocatedPaise: number
  changePaise: number
}

/**
 * Turn the four tender rows into the API's explicit allocation list. The server
 * remains authoritative (tenders must total the invoice); this only catches
 * obvious mistakes before a round-trip.
 */
export function summariseTenders(drafts: TenderDrafts, totalPaise: number | null, customerId: string): TenderSummary {
  const payload: TenderPayload[] = []
  let issue = ''
  let allocatedPaise = 0
  let changePaise = 0
  for (const mode of TENDER_MODES) {
    const draft = drafts[mode]
    const raw = draft.amount.trim()
    if (!raw) continue
    const amount = parseRupeesToPaise(raw)
    if (amount === null) {
      issue = issue || `${modeLabel(mode)} amount must be rupees with up to 2 decimals.`
      continue
    }
    if (amount <= 0) continue
    allocatedPaise += amount
    if (mode === 'cash') {
      let tendered = amount
      if (draft.tendered.trim()) {
        const parsed = parseRupeesToPaise(draft.tendered)
        if (parsed === null) {
          issue = issue || 'Cash tendered must be rupees with up to 2 decimals.'
          continue
        }
        tendered = parsed
      }
      if (tendered < amount) {
        issue = issue || 'Cash tendered cannot be less than the cash amount allocated to the bill.'
        continue
      }
      changePaise += tendered - amount
      payload.push({ mode, amountPaise: amount, tenderedPaise: tendered })
    } else if (mode === 'credit') {
      payload.push({ mode, amountPaise: amount, ...(draft.reference.trim() ? { reference: draft.reference.trim() } : {}) })
    } else {
      payload.push({
        mode,
        amountPaise: amount,
        ...(draft.reference.trim() ? { reference: draft.reference.trim() } : {}),
        status: draft.confirmed ? 'confirmed' : 'pending',
      })
    }
  }
  if (!issue && payload.length === 0) issue = 'Enter at least one tender allocation.'
  if (!issue && totalPaise !== null && allocatedPaise !== totalPaise) {
    const diff = totalPaise - allocatedPaise
    issue =
      diff > 0
        ? `Tenders are short by ${formatMoney(diff)}; allocated ${formatMoney(allocatedPaise)} of ${formatMoney(totalPaise)}.`
        : `Tenders exceed the bill total by ${formatMoney(-diff)}; allocated ${formatMoney(allocatedPaise)} of ${formatMoney(totalPaise)}.`
  }
  if (!issue && payload.some((t) => t.mode === 'credit') && !customerId) {
    issue = 'Credit sales need a saved customer with an approved credit limit.'
  }
  return { payload, issue, allocatedPaise, changePaise }
}

// ── Shared read contracts used by more than one screen ──────────────────────

export interface SaleLineLot {
  id: string
  lot_id: string
  qty_base: number
  mrp_snapshot_paise: number
  cogs_paise: number
  expiry_snapshot: string
  batch_snapshot: string
}

export interface SaleLine {
  id: string
  line_no: number
  product_id: string
  product: { name?: string; strength?: string | null; packLabel?: string; unitLabel?: string; baseUnitLabel?: string; schedule?: string }
  unit_code: string
  qty_units: number
  qty_base: number
  unit_mrp_paise: number
  unit_price_paise: number
  gross_paise: number
  discount_paise: number
  taxable_paise: number
  cgst_paise: number
  sgst_paise: number
  igst_paise: number
  line_total_paise: number
  tax_rate_bp: number
  hsn?: string
  schedule?: string | null
  /** STK-01 wholesale snapshots (undefined/null on retail lines). */
  paid_qty_units?: number | null
  free_qty_units?: number | null
  paid_qty_base?: number | null
  free_qty_base?: number | null
  price_basis?: string | null
  price_rule_code?: string | null
  price_rule_name?: string | null
  price_rule_rate_paise?: number | null
  price_rule_rate_unit?: string | null
  price_rule_discount_bp?: number | null
  trade_scheme_code?: string | null
  trade_scheme_name?: string | null
  scheme_gst_policy?: string | null
  override_reason?: string | null
  override_by?: string | null
  lots: SaleLineLot[]
  /** MD-06: retained Rx substitution reference (original request + chosen product + approval document + verification), invoice-safe. */
  substitution?: {
    id: string
    prescriptionId: string
    prescriptionLineId: string
    originalProductId: string
    originalProductName: string
    originalProductStrength: string | null
    originalSkuCode: string | null
    replacementProductId: string
    replacementProductName: string
    prescriberApproval: { method: string; reference: string; approvedAt: string }
    verifiedAt: string | null
    verifiedByName: string | null
    requestedAt: string
  } | null
  substitution_id?: string | null
  substituted_for_product_id?: string | null
}

export interface SaleTender {
  id: string
  mode: string
  amount_paise: number
  tendered_paise: number
  change_paise: number
  reference: string | null
  status: string
  events?: Array<Record<string, unknown>>
}

export interface ReturnLot {
  id: string
  return_line_id: string
  lot_id: string
  sale_line_lot_id: string
  product_id: string
  qty_base: number
  disposition: string
  disposition_by: string | null
  disposition_at: string | null
  disposition_reason: string | null
}

export interface ReturnLine {
  id: string
  sale_line_id: string
  product_id: string
  unit_code: string
  qty_units: number
  qty_base: number
  total_reversed_paise: number
  /** STK-01: 'free' returns reverse COGS/stock only and refund ₹0; retail rows default 'paid'. */
  return_kind?: 'paid' | 'free' | null
  cogs_reversed_paise?: number
  taxable_reversed_paise?: number
  lots: ReturnLot[]
}

export interface SaleReturnView {
  return: {
    id: string
    return_no: string
    sale_id: string
    business_date: string
    reason: string
    notes: string | null
    refund_mode: string
    refund_total_paise: number
    taxable_reversed_paise: number
    tax_reversed_paise: number
    cogs_reversed_paise: number
    roundoff_reversed_paise: number
    created_by: string
    created_at: string
  }
  lines: ReturnLine[]
  sale: Record<string, unknown> | null
  auditEvents: Array<Record<string, unknown>>
}

export interface SaleDetail {
  sale: Record<string, any>
  lines: SaleLine[]
  tenders: SaleTender[]
  returns: SaleReturnView[]
  void: Record<string, any> | null
  auditEvents: Array<Record<string, any>>
  printEvents: Array<Record<string, any>>
}

export interface SaleListItem {
  id: string
  invoice_no: string
  invoice_number: number
  invoice_series: string
  status: string
  business_date: string
  sold_at: string
  customer_id: string | null
  customerSnapshot: Record<string, any>
  total_paise: number
  gross_paise: number
  discount_paise: number
  voided_at: string | null
  void_reason: string | null
  tenderSummary?: { cashPaise: number; pendingPaise: number }
}
