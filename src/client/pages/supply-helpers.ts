/**
 * Small presentation helpers shared by the receiving / scanner screens.
 * Pure formatting and parsing only — no data fetching, no fixtures.
 */

/** Format an integer paise amount as Indian rupees, e.g. 123456 → ₹1,234.56. */
export function formatINR(paise: number | null | undefined): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—'
  const negative = paise < 0
  const abs = Math.abs(Math.trunc(paise))
  const rupees = Math.floor(abs / 100)
  const fraction = String(abs % 100).padStart(2, '0')
  const grouped = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(rupees)
  return `${negative ? '−' : ''}₹${grouped}.${fraction}`
}

/** Parse a rupee input ("24", "24.5", "24.50") to integer paise; null when blank or invalid. */
export function parseRupeesToPaise(raw: string): number | null {
  const value = raw.trim()
  if (value === '') return null
  if (!/^\d{1,9}(\.\d{0,2})?$/.test(value)) return null
  const [whole, fraction = ''] = value.split('.')
  return Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
}

export function shortId(id: string | null | undefined, length = 8): string {
  if (!id) return '—'
  return id.length <= length ? id : id.slice(0, length)
}

export type PurchaseStatus = 'draft' | 'posted' | 'cancelled'

export function purchaseStatusLabel(status: string): string {
  if (status === 'draft') return 'Draft'
  if (status === 'posted') return 'Posted'
  if (status === 'cancelled') return 'Cancelled'
  return status
}

export function purchaseStatusTone(status: string): 'neutral' | 'good' | 'warn' | 'bad' | 'info' {
  if (status === 'draft') return 'warn'
  if (status === 'posted') return 'good'
  if (status === 'cancelled') return 'neutral'
  return 'info'
}

export type ScanStatus = 'received' | 'parsed' | 'draft_created' | 'rejected'

export function scanStatusLabel(status: string): string {
  if (status === 'received') return 'Received'
  if (status === 'parsed') return 'Parsed · needs review'
  if (status === 'draft_created') return 'Draft created'
  if (status === 'rejected') return 'Rejected'
  return status
}

export function scanStatusTone(status: string): 'neutral' | 'good' | 'warn' | 'bad' | 'info' {
  if (status === 'parsed') return 'warn'
  if (status === 'draft_created') return 'good'
  if (status === 'rejected') return 'bad'
  return 'info'
}

export function channelLabel(channel: string): string {
  if (channel === 'lan') return 'Wi-Fi (device)'
  if (channel === 'usb') return 'USB / local file'
  return channel
}

export interface EvidenceValue {
  text: string
  confidence?: number
  bbox?: { x: number; y: number; w: number; h: number }
}

/** Min / mean confidence across the observed OCR evidence for a parsed row. */
export function rowConfidence(evidence: Record<string, EvidenceValue> | null | undefined): number | null {
  if (!evidence) return null
  const values = Object.values(evidence)
    .map((item) => item?.confidence)
    .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  if (values.length === 0) return null
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

export function formatConfidence(value: number | null): string {
  if (value === null) return '—'
  return `${Math.round(value * 100)}%`
}

/** Short “N min ago / in N min” label for challenge expiry countdowns. */
export function secondsUntil(iso: string, nowMs: number): number {
  const target = new Date(iso).getTime()
  if (!Number.isFinite(target)) return 0
  return Math.max(0, Math.ceil((target - nowMs) / 1000))
}

export function countdownLabel(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}
