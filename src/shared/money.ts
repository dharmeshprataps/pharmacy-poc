/**
 * Integer money helpers. Everything is in paise (1/100 INR); no floating point
 * is ever used in a domain calculation.
 */
export type Paise = number
export type Micros = number

/** Deterministic half-up rounding for non-negative integers. */
export function roundHalfUp(numerator: bigint | number, denominator: bigint | number): number {
  const n = BigInt(numerator)
  const d = BigInt(denominator)
  if (d <= 0n) throw new RangeError('denominator must be positive')
  if (n < 0n) return -roundHalfUp(-n, d)
  return Number((n * 2n + d) / (2n * d))
}

/** Round to nearest integer paise from a rational; negative values are symmetric. */
export function divRound(numerator: bigint | number, denominator: bigint | number): number {
  const n = BigInt(numerator)
  const d = BigInt(denominator)
  if (d <= 0n) throw new RangeError('denominator must be positive')
  if (n < 0n) return -roundHalfUp(-n, d)
  return roundHalfUp(n, d)
}

/**
 * Apply a proportion (e.g. qty/totalQty) to an integer amount with half-up
 * rounding. Used to allocate discounts, invoice round-off and return credits.
 */
export function allocateProportional(amount: number, numerator: number | bigint, denominator: number | bigint): number {
  if (denominator === 0 || denominator === 0n) throw new RangeError('denominator must not be zero')
  return divRound(BigInt(amount) * BigInt(numerator), denominator)
}

/**
 * Split an integer amount into shares that sum exactly to `amount`.
 * Weights must be non-negative. Remainder paise are assigned in order to the
 * largest fractional remainders (stable by index), so results are deterministic.
 */
export function allocateByWeights(amount: number, weights: number[]): number[] {
  if (!Number.isInteger(amount)) throw new RangeError('amount must be integer paise')
  if (weights.some((w) => w < 0 || !Number.isInteger(w))) throw new RangeError('weights must be non-negative integers')
  const total = weights.reduce((a, b) => a + b, 0)
  if (total === 0) return weights.map(() => 0)
  const negative = amount < 0
  const abs = Math.abs(amount)
  const base = weights.map((w) => Math.floor((abs * w) / total))
  let remainder = abs - base.reduce((a, b) => a + b, 0)
  const order = weights
    .map((w, i) => ({ i, frac: (abs * w) % total }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i)
  for (const { i } of order) {
    if (remainder <= 0) break
    base[i] += 1
    remainder -= 1
  }
  return negative ? base.map((v) => -v) : base
}

/** Parse a user-entered rupee string ("12.50", "1,234.5") into integer paise. */
export function parseRupeesToPaise(input: string | number): number {
  const raw = typeof input === 'number' ? String(input) : input.replace(/[₹,\s]/g, '')
  if (!/^-?\d+(\.\d{1,2})?$/.test(raw)) throw new Error('Enter a rupee amount with at most two decimal places')
  const negative = raw.startsWith('-')
  const [whole, frac = ''] = raw.replace('-', '').split('.')
  const paise = Number(whole) * 100 + Number((frac + '00').slice(0, 2))
  if (!Number.isSafeInteger(paise)) throw new Error('Amount is too large')
  return negative ? -paise : paise
}

/** Format paise as a rupee string: 123456 -> "1,234.56". */
export function formatPaise(paise: number): string {
  const negative = paise < 0
  const abs = Math.abs(paise)
  const whole = Math.floor(abs / 100).toLocaleString('en-IN')
  const frac = String(abs % 100).padStart(2, '0')
  return `${negative ? '-' : ''}₹${whole}.${frac}`
}

export function formatPaisePlain(paise: number): string {
  const negative = paise < 0
  const abs = Math.abs(paise)
  return `${negative ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

/** 1200 basis points = 12.00% */
export function formatRateBp(rateBp: number): string {
  return `${(rateBp / 100).toFixed(2)}%`
}

export function microsToPaise(micros: number): number {
  return divRound(micros, 1_000_000)
}

export function paiseToMicros(paise: number): number {
  return paise * 1_000_000
}
