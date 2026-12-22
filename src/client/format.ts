/** Shared formatting helpers for the finance (daily close) and reports screens. */

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', minimumFractionDigits: 2, maximumFractionDigits: 2 })
const qtyFormat = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 })
const countFormat = new Intl.NumberFormat('en-IN')

/** Format an integer paise amount as INR. Null/undefined render as an em dash, never as zero. */
export function formatPaise(paise: number | null | undefined): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—'
  return inr.format(paise / 100)
}

/** Signed money for a variance (e.g. +₹10.00 / -₹10.00); zero is plain ₹0.00. */
export function formatVariancePaise(paise: number | null | undefined): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—'
  if (paise === 0) return formatPaise(0)
  return `${paise > 0 ? '+' : '-'}${formatPaise(Math.abs(paise))}`
}

export function formatQty(qty: number | null | undefined): string {
  if (qty === null || qty === undefined || !Number.isFinite(qty)) return '—'
  return qtyFormat.format(qty)
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return countFormat.format(value)
}

/** Basis points (1/100 of a percent) to a compact percentage string. */
export function formatBp(bp: number | null | undefined): string {
  if (bp === null || bp === undefined || !Number.isFinite(bp)) return '—'
  const pct = bp / 100
  return `${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`
}

/** Parse a rupee input (up to 2 decimals, commas tolerated) into integer paise. Returns null when invalid. */
export function parseRupeesToPaise(raw: string): number | null {
  const cleaned = raw.replace(/,/g, '').replace(/\s+/g, '').trim()
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return null
  const [whole, fraction = ''] = cleaned.split('.')
  const paise = Number(whole) * 100 + Number(`${fraction}00`.slice(0, 2))
  return Number.isSafeInteger(paise) ? paise : null
}

export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

/** Add (or subtract) whole days to/from an ISO date, in UTC so the business date never drifts. */
export function isoAddDays(iso: string, days: number): string {
  const date = new Date(`${iso}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

/** Client-generated idempotency key for a money posting. Retried submits reuse the same key. */
export function newIdempotencyKey(prefix: string): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`
  return `${prefix}-${random}`
}

/** Normalise a human role/status/action token (e.g. `shift.closed`) for display. */
export function humanToken(token: string): string {
  return token
    .replace(/[._-]/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
}

export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/* ── ON-02 opening import reconciliation copy ─────────────────────────── */

export interface OpeningLotMathRow {
  outcome: string
  resolved: Record<string, unknown> | null
}

function openingUnitNoun(unitCode: string, qty: number): string {
  const code = unitCode.trim().toLowerCase()
  if (!code) return qty === 1 ? 'unit' : 'units'
  if (code === 'box') return qty === 1 ? 'box' : 'boxes'
  if (/s$/.test(code)) return code
  return qty === 1 ? code : `${code}s`
}

/**
 * Derive the actual unit math for the opening lots in THIS batch from the
 * preview rows' resolved values (never from a hardcoded example). Only rows
 * whose resolved qtyBase agrees with qtyUnits × unitFactor are shown; any
 * inconsistent/missing row is omitted so the caller falls back to the batch
 * total rather than displaying a misleading equation.
 */
export function openingLotMathLines(rows: OpeningLotMathRow[]): string[] {
  const lines: string[] = []
  for (const row of rows) {
    if (row.outcome !== 'valid' || !row.resolved) continue
    const r = row.resolved
    const qtyUnits = Number(r.qtyUnits)
    const unitFactor = Number(r.unitFactor)
    const qtyBase = Number(r.qtyBase)
    if (!Number.isFinite(qtyUnits) || !Number.isFinite(unitFactor) || !Number.isFinite(qtyBase)) continue
    if (!Number.isInteger(qtyUnits) || !Number.isInteger(unitFactor) || !Number.isInteger(qtyBase)) continue
    if (qtyUnits <= 0 || unitFactor <= 0 || qtyBase <= 0) continue
    if (qtyUnits * unitFactor !== qtyBase) continue
    lines.push(`${formatCount(qtyUnits)} ${openingUnitNoun(String(r.unitCode ?? ''), qtyUnits)} × ${formatCount(unitFactor)} = ${formatCount(qtyBase)} base units`)
  }
  return lines
}

/**
 * Reconciliation card copy for the opening-stock lots in this batch. The
 * quantity/unit math is always derived from the rows being previewed/approved;
 * if no consistent per-row math is available it states the batch total instead
 * of an unrelated example.
 */
export function openingLotReconciliationText(input: { rows: OpeningLotMathRow[]; qtyBase: number; lotCount: number; approved?: boolean }): string {
  const prefix = `${input.approved ? 'Posted' : 'Will post'} as opening movements (type opening, is_opening=1).`
  const lines = openingLotMathLines(input.rows)
  if (lines.length > 0) return `${prefix} This batch: ${lines.join('; ')}.`
  const lotWord = input.lotCount === 1 ? 'lot' : 'lots'
  return `${prefix} ${formatCount(input.lotCount)} ${lotWord} totalling ${formatCount(input.qtyBase)} base units.`
}
