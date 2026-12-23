/**
 * INV-07 local SKU/lot label contract (pure helpers shared by server, client
 * types and unit tests).
 *
 * Internal label identity is deliberately separate from the manufacturer
 * barcode (`products.barcode`, never written by this feature):
 *  - QR labels encode a canonical URI: `pharmapoc://label/v1/sku/<productId>`
 *    or `pharmapoc://label/v1/lot/<lotId>`.
 *  - Code 39 labels encode a short, deterministic token derived from the
 *    canonical id: `PSKU-<12 hex>` / `PLOT-<12 hex>` (see server labels.ts).
 * The resolver accepts either form and always maps back to the canonical
 * product/lot id in this store; unknown or malformed codes never substitute a
 * product. QR payloads carry the canonical id only (no mutable batch/expiry
 * fields) so the server remains authoritative for the human-readable text.
 */
import { isIsoDate } from './dates'

export type LabelKind = 'sku' | 'lot'
export type LabelSymbology = 'qr' | 'code39'
/** single = one label per page (roll/label printer); a4 = grid on an A4 sheet. */
export type LabelSheet = 'single' | 'a4'

export interface LabelTemplate {
  id: string
  name: string
  kind: LabelKind
  symbology: LabelSymbology
  widthMm: number
  heightMm: number
  description: string
}

export const LABEL_TEMPLATES: readonly LabelTemplate[] = [
  {
    id: 'sku-qr-50x25',
    name: 'SKU label · QR · 50 × 25 mm',
    kind: 'sku',
    symbology: 'qr',
    widthMm: 50,
    heightMm: 25,
    description: 'Product-level shelf/bin label with QR canonical SKU code, product name, pack, SKU and rack. Never selects a lot — confirm the physical pack/lot.',
  },
  {
    id: 'sku-code39-70x30',
    name: 'SKU label · Code 39 · 70 × 30 mm',
    kind: 'sku',
    symbology: 'code39',
    widthMm: 70,
    heightMm: 30,
    description: 'Product-level shelf/bin label with a Code 39 internal SKU token (PSKU-…), product name, pack, SKU and rack.',
  },
  {
    id: 'lot-qr-50x35',
    name: 'Lot label · QR · 50 × 35 mm',
    kind: 'lot',
    symbology: 'qr',
    widthMm: 50,
    heightMm: 35,
    description: 'Batch/lot label with QR canonical lot code, product, SKU, batch, expiry, MRP and rack. Resolves the exact lot; verify the physical pack.',
  },
  {
    id: 'lot-code39-100x50',
    name: 'Lot label · Code 39 · 100 × 50 mm',
    kind: 'lot',
    symbology: 'code39',
    widthMm: 100,
    heightMm: 50,
    description: 'Batch/lot label with a Code 39 internal lot token (PLOT-…), product, SKU, batch, expiry, MRP and rack. Wider stock for reliable scanning.',
  },
]

export const LABEL_URI_PREFIX = 'pharmapoc://label/v1'
export const SKU_SHORT_PREFIX = 'PSKU-'
export const LOT_SHORT_PREFIX = 'PLOT-'
export const SHORT_TOKEN_LENGTH = 12
export const MAX_LABEL_ITEMS = 50
export const MAX_LABEL_COPIES = 50
export const MAX_TOTAL_LABELS = 300

export function findLabelTemplate(templateId: string): LabelTemplate | undefined {
  return LABEL_TEMPLATES.find((template) => template.id === templateId)
}

/** Canonical SKU label payload (QR). The product id is the stable internal SKU label identity. */
export function skuCanonicalLabelCode(productId: string): string {
  return `${LABEL_URI_PREFIX}/sku/${encodeURIComponent(productId)}`
}

/** Canonical lot label payload (QR). The lot id is the stable internal lot label identity. */
export function lotCanonicalLabelCode(lotId: string): string {
  return `${LABEL_URI_PREFIX}/lot/${encodeURIComponent(lotId)}`
}

export type ParsedCanonicalLabelCode = { kind: 'sku'; productId: string } | { kind: 'lot'; lotId: string }
export type ParsedShortLabelCode = { kind: 'sku'; token: string } | { kind: 'lot'; token: string }
export type ParsedLabelCode = ParsedCanonicalLabelCode | ParsedShortLabelCode

const CANONICAL_RE = /^pharmapoc:\/\/label\/v1\/(sku|lot)\/([A-Za-z0-9_.:-]{1,80})$/
const SHORT_RE = /^(PSKU|PLOT)-([0-9A-Fa-f]{12})$/i

/** Parse a QR canonical payload. Returns null for anything not exactly in our namespace. */
export function parseCanonicalLabelCode(raw: string): ParsedCanonicalLabelCode | null {
  const match = CANONICAL_RE.exec(raw.trim())
  if (!match) return null
  const id = decodeURIComponent(match[2])
  if (match[1] === 'sku') return { kind: 'sku', productId: id }
  return { kind: 'lot', lotId: id }
}

/** Parse a Code 39 short token (PSKU-xxxxxxxxxxxx / PLOT-xxxxxxxxxxxx). */
export function parseShortLabelCode(raw: string): ParsedShortLabelCode | null {
  const match = SHORT_RE.exec(raw.trim())
  if (!match) return null
  const token = match[2].toUpperCase()
  return match[1].toUpperCase() === 'PSKU' ? { kind: 'sku', token } : { kind: 'lot', token }
}

/** Parse either internal label format. Manufacturer barcodes / arbitrary text return null. */
export function parseLabelCode(raw: string): ParsedLabelCode | null {
  return parseCanonicalLabelCode(raw) ?? parseShortLabelCode(raw)
}

export function isInternalLabelCode(raw: string): boolean {
  return parseLabelCode(raw) !== null
}

export interface LabelSelectionItem {
  kind: LabelKind
  productId?: string
  lotId?: string
  copies: number
}

export interface LabelSelection {
  templateId: string
  sheet: LabelSheet
  items: LabelSelectionItem[]
}

export interface SheetLayout {
  sheet: LabelSheet
  templateId: string
  columns: number
  rows: number
  labelsPerPage: number
  labelCount: number
  pageCount: number
  pageWidthMm: number
  pageHeightMm: number
  marginMm: number
  gapMm: number
}

/** A4 media is 210×297 mm; 6 mm margin and 2 mm gap keep a quiet border for most printers. */
export const A4_PAGE = { widthMm: 210, heightMm: 297, marginMm: 6, gapMm: 2 } as const

/**
 * Compute the physical sheet layout for a template and label count. `single`
 * puts one label per page at the template's own size (roll/label printer);
 * `a4` fits a non-overlapping grid on an A4 page.
 */
export function computeSheetLayout(template: LabelTemplate, sheet: LabelSheet, labelCount: number): SheetLayout {
  const count = Math.max(0, Math.trunc(labelCount))
  if (sheet === 'single') {
    return {
      sheet,
      templateId: template.id,
      columns: 1,
      rows: 1,
      labelsPerPage: 1,
      labelCount: count,
      pageCount: count,
      pageWidthMm: template.widthMm,
      pageHeightMm: template.heightMm,
      marginMm: 0,
      gapMm: 0,
    }
  }
  const usableW = A4_PAGE.widthMm - A4_PAGE.marginMm * 2
  const usableH = A4_PAGE.heightMm - A4_PAGE.marginMm * 2
  const columns = Math.max(1, Math.floor((usableW + A4_PAGE.gapMm) / (template.widthMm + A4_PAGE.gapMm)))
  const rows = Math.max(1, Math.floor((usableH + A4_PAGE.gapMm) / (template.heightMm + A4_PAGE.gapMm)))
  const labelsPerPage = columns * rows
  return {
    sheet,
    templateId: template.id,
    columns,
    rows,
    labelsPerPage,
    labelCount: count,
    pageCount: count === 0 ? 0 : Math.ceil(count / labelsPerPage),
    pageWidthMm: A4_PAGE.widthMm,
    pageHeightMm: A4_PAGE.heightMm,
    marginMm: A4_PAGE.marginMm,
    gapMm: A4_PAGE.gapMm,
  }
}

// ---------------------------------------------------------------------------
// Code 39 barcode (local, dependency-free; uppercase alphabet + - . space $ / + %)
// ---------------------------------------------------------------------------

/**
 * Standard Code 39 element patterns: 9 elements per character alternating
 * bar, space, bar, space, bar, space, bar, space, bar; `n` = narrow (1 module),
 * `w` = wide (3 modules). `*` is the start/stop character. Characters outside
 * the Code 39 basic set are rejected (our tokens use A-Z, 0-9 and `-` only).
 */
const CODE39_PATTERNS: Record<string, string> = {
  '0': 'nnnwwnwnn',
  '1': 'wnnwnnnnw',
  '2': 'nnwwnnnnw',
  '3': 'wnwwnnnnn',
  '4': 'nnnwwnnnw',
  '5': 'wnnwwnnnn',
  '6': 'nnwwwnnnn',
  '7': 'nnnwnnwnw',
  '8': 'wnnwnnwnn',
  '9': 'nnwwnnwnn',
  A: 'wnnnnwnnw',
  B: 'nnwnnwnnw',
  C: 'wnwnnwnnn',
  D: 'nnnnwwnnw',
  E: 'wnnnwwnnn',
  F: 'nnwnwwnnn',
  G: 'nnnnnwwnw',
  H: 'wnnnnwwnn',
  I: 'nnwnnwwnn',
  J: 'nnnnwwwnn',
  K: 'wnnnnnnww',
  L: 'nnwnnnnww',
  M: 'wnwnnnnwn',
  N: 'nnnnwnnww',
  O: 'wnnnwnnwn',
  P: 'nnwnwnnwn',
  Q: 'nnnnnnwww',
  R: 'wnnnnnwwn',
  S: 'nnwnnnwwn',
  T: 'nnnnwnwwn',
  U: 'wwnnnnnnw',
  V: 'nwwnnnnnw',
  W: 'wwwnnnnnn',
  X: 'nwnnwnnnw',
  Y: 'wwnnwnnnn',
  Z: 'nwwnwnnnn',
  '-': 'nwnnnnwnw',
  '.': 'wwnnnnwnn',
  ' ': 'nwwnnnwnn',
  $: 'nwnwnwnnn',
  '/': 'nwnwnnnwn',
  '+': 'nwnnnwnwn',
  '%': 'nnnwnwnwn',
  '*': 'nwnnwnwnn',
}

export const CODE39_ALPHABET = Object.freeze(Object.keys(CODE39_PATTERNS))

export interface Code39Run {
  x: number
  width: number
}

export interface Code39Encoding {
  text: string
  /** Rendered payload with start/stop guards: `*<TEXT>*`. */
  guarded: string
  totalModules: number
  /** Black bar runs in module coordinates (narrow = 1, wide = 3). */
  bars: Code39Run[]
}

const CODE39_WIDE = 3
const CODE39_NARROW = 1
const CODE39_INTERCHAR = 1

function code39Pattern(char: string): string {
  const pattern = CODE39_PATTERNS[char.toUpperCase()]
  if (!pattern) {
    throw new Error(`Code 39 cannot encode ${JSON.stringify(char)}; allowed: A-Z, 0-9, space, - . $ / + %`)
  }
  return pattern
}

/** Encode text (auto-uppercased, start/stop `*` added) as Code 39 bar runs. */
export function encodeCode39(input: string): Code39Encoding {
  const text = String(input ?? '').trim().toUpperCase()
  if (!text) throw new Error('Code 39 payload cannot be empty')
  if (text.includes('*')) throw new Error('Code 39 payload must not contain the start/stop guard *')
  const guarded = `*${text}*`
  const bars: Code39Run[] = []
  let cursor = 0
  for (let i = 0; i < guarded.length; i++) {
    const pattern = code39Pattern(guarded[i])
    for (let element = 0; element < pattern.length; element++) {
      const width = pattern[element] === 'w' ? CODE39_WIDE : CODE39_NARROW
      // Elements alternate bar, space, bar, ... starting with a bar (even index).
      if (element % 2 === 0) bars.push({ x: cursor, width })
      cursor += width
    }
    // One narrow inter-character space (also after the stop guard; harmless quiet zone).
    cursor += CODE39_INTERCHAR
  }
  return { text, guarded, totalModules: cursor, bars }
}

/**
 * Render a self-contained inline SVG Code 39 barcode. The SVG scales to its
 * container (`preserveAspectRatio="none"`), so the physical width is controlled
 * by the label CSS; bars are pure black on white for scanner contrast.
 */
export function renderCode39Svg(input: string, options: { heightMm?: number; className?: string } = {}): string {
  const encoding = encodeCode39(input)
  const heightMm = options.heightMm ?? 10
  const className = options.className ?? 'label-barcode'
  const rects = encoding.bars
    .map((bar) => `<rect x="${bar.x}" y="0" width="${bar.width}" height="40" fill="#000"/>`)
    .join('')
  return (
    `<svg class="${escapeHtml(className)}" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${encoding.totalModules} 40" ` +
    `preserveAspectRatio="none" role="img" aria-label="Code 39 barcode ${escapeHtml(encoding.guarded)}" style="height:${heightMm}mm">${rects}</svg>`
  )
}

// ---------------------------------------------------------------------------
// Small formatting / escaping helpers
// ---------------------------------------------------------------------------

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/** Format paise as a rupee string with two decimals (e.g. 12345 → ₹123.45). */
export function formatLabelMoney(paise: number | null | undefined): string {
  const value = Number(paise ?? 0)
  const sign = value < 0 ? '-' : ''
  const abs = Math.abs(Math.trunc(value))
  return `${sign}₹${Math.floor(abs / 100).toLocaleString('en-IN')}.${String(abs % 100).padStart(2, '0')}`
}

/** Human-readable expiry for a label: ISO day stays unambiguous; month precision is shown as MM/YYYY. */
export function labelExpiryText(expiryDate: string, precision?: string | null): string {
  if (!expiryDate) return '—'
  if (precision === 'month' && isIsoDate(expiryDate)) return expiryDate.slice(0, 7)
  return expiryDate
}

export function isLabelSheet(value: unknown): value is LabelSheet {
  return value === 'single' || value === 'a4'
}
