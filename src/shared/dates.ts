const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

export function isIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

export function toUtcDate(iso: string): Date {
  if (!isIsoDate(iso)) throw new Error(`Invalid ISO date: ${iso}`)
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d))
}

export function fromUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10)
}

export function addDays(iso: string, days: number): string {
  const d = toUtcDate(iso)
  d.setUTCDate(d.getUTCDate() + days)
  return fromUtcDate(d)
}

/** Whole calendar days from `from` to `to` (positive when to is later). */
export function daysBetween(from: string, to: string): number {
  return Math.round((toUtcDate(to).getTime() - toUtcDate(from).getTime()) / 86_400_000)
}

export function monthEnd(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month, 0))
  return fromUtcDate(d)
}

/**
 * Interpret a month-only expiry (MM/YYYY or YYYY-MM) conservatively as the last
 * day of that month. Day-precision dates pass through unchanged.
 */
export function normalizeExpiry(input: string, precision: 'day' | 'month' = 'day'): string {
  const raw = input.trim()
  if (precision === 'day') {
    if (!isIsoDate(raw)) throw new Error('Expiry must be a real ISO date (YYYY-MM-DD)')
    return raw
  }
  // A full date supplied with month precision (for example a value already
  // normalized by an import/purchase draft) is still interpreted as the
  // conservative month end; month labels accept YYYY-MM or MM/YYYY.
  if (isIsoDate(raw)) {
    const [year, month] = raw.split('-').map(Number)
    return monthEnd(year, month)
  }
  let m = /^(\d{4})-(\d{2})$/.exec(raw)
  if (!m) m = /^(\d{2})\/(\d{4})$/.exec(raw)
  if (!m) throw new Error('Month expiry must be YYYY-MM, MM/YYYY or a real ISO date')
  const year = m[1].length === 4 ? Number(m[1]) : Number(m[2])
  const month = m[1].length === 4 ? Number(m[2]) : Number(m[1])
  if (month < 1 || month > 12) throw new Error('Invalid expiry month')
  return monthEnd(year, month)
}

/**
 * Indian fiscal year for a date (1 April – 31 March). Returns inclusive
 * start/end ISO dates and a stable label such as "2026-27".
 */
export function fiscalYearFor(dateIso: string): { start: string; end: string; label: string } {
  const d = toUtcDate(dateIso)
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth() + 1
  const startYear = m >= 4 ? y : y - 1
  const endYear = startYear + 1
  return {
    start: `${startYear}-04-01`,
    end: `${endYear}-03-31`,
    label: `${startYear}-${String(endYear).slice(-2)}`,
  }
}

export function validateFiscalYear(start: string, end: string): { label: string } {
  if (!isIsoDate(start) || !isIsoDate(end)) throw new Error('Fiscal year must use real ISO dates')
  const d = toUtcDate(start)
  if (d.getUTCMonth() !== 3 || d.getUTCDate() !== 1) throw new Error('Fiscal year must start on 1 April')
  const expectedEnd = `${d.getUTCFullYear() + 1}-03-31`
  if (end !== expectedEnd) throw new Error('Fiscal year must end on 31 March of the following year')
  return { label: `${d.getUTCFullYear()}-${String(d.getUTCFullYear() + 1).slice(-2)}` }
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function isWithinRange(dateIso: string, startIso: string, endIso: string): boolean {
  return dateIso >= startIso && dateIso <= endIso
}
