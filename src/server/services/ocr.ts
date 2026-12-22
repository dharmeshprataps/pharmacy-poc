/**
 * OCR intake, device pairing and supplier-table reconstruction (PUR-10..12
 * host side + SYS-16 transport receipt).
 *
 * Transport: the optional Android companion (or a USB file) sends a versioned
 * JSON scan package: original image (base64) + positioned OCR text blocks +
 * stable `scanId`. The host never lets OCR post stock directly: a scan is
 * parsed into positioned supplier-table rows, then `createDraftFromScan`
 * builds a normal editable purchase draft through the purchasing validator.
 * Only `POST /api/purchases/:id/post` (owner/purchase.post) can create stock.
 *
 * Supported layouts (synthetic fixtures under tests/fixtures/ocr):
 *  - `synthetic-a` "Demo Distributors":  Product | Batch | Expiry | Qty | Free | PTR | MRP | Tax% | Total
 *  - `synthetic-b` "Sample Pharma Agencies": Item | Batch No | Exp | Billed | FOC | Rate | MRP | GST% | Amount
 *  - `synthetic-c` "Unverified Terms Trader": Medicine | Exp. | Batch | Billed | FOC | P.T.R | MRP | GST % | Amount
 * Parsing is column-driven: a table header row is located by its labels
 * (y-row cluster), column centers are the header x-centres, row clusters are
 * blocks sharing a y-centre, and each cell is assigned to the nearest column
 * centre. Positions and observed text are preserved in `parsed_json` and in
 * each draft line's `source_row_json`. Unknown layouts yield a recoverable
 * `received` scan with `LAYOUT_UNRECOGNIZED`.
 *
 * Pairing (PUR-11): host generates an 8-char single-use code (5 min TTL,
 * stored only as sha256 hash). `POST /api/devices/pair` (public, no CSRF)
 * exchanges a valid code for a per-device bearer token (stored hashed, shown
 * once). Revoked devices are rejected on the next OCR call.
 *
 * Scan intake (PUR-11): `POST /api/ocr/scans` accepts a device Bearer token or
 * an authenticated ocr.review session. `POST /api/ocr/import` is the
 * authenticated USB/local-file channel (same validator, forced
 * sourceChannel=usb, CSRF protected). Both dedupe by `scanId`: the same
 * content returns the same scan; different content under the same scanId is
 * 409 SCAN_ID_CONFLICT. The original image is stored encrypted as an
 * `invoice_scan` attachment. The plaintext base64 image is NOT persisted in
 * `ocr_scans.payload_json`: only the OCR blocks/positions + image size/hash are
 * kept there (the image itself is only in the encrypted attachment), so a DB
 * copy or backup does not leak scan images.
 */
import { randomBytes } from 'node:crypto'
import type { Db } from '../db'
import { newId, toJson, fromJson, withImmediate, sha256Hex, stableStringify } from '../db'
import type { Actor, ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { AppError, badRequest, conflict, notFound, unprocessable } from '../../shared/errors'
import type { Permission } from '../../shared/permissions'
import { getAttachmentMeta, readAttachmentBytes, saveAttachment, type AttachmentMeta } from './attachments'
import {
  createPurchaseDraft,
  matchProductForSupplier,
  normalizeProductText,
  parseDateFlexible,
  parseExpiryFlexible,
  parseMoneyToPaise,
  parseQty,
  parseTaxRateToBp,
  type PurchaseDraftInput,
  type PurchaseLineInput,
  type ValidationIssue,
} from './purchasing'
import { writeAudit } from '../audit'
import { getRuleForDate } from './inventory-core'

// ---------------------------------------------------------------------------
// Types / schema constants
// ---------------------------------------------------------------------------

export interface OcrBbox {
  x: number
  y: number
  w: number
  h: number
}

export interface OcrBlock {
  text: string
  bbox: OcrBbox
  confidence?: number
  angle?: number
}

export interface OcrPageInput {
  pageNumber?: number
  width?: number
  height?: number
  blocks?: OcrBlock[]
}

export interface OcrLineInput {
  text: string
  bbox?: OcrBbox
  confidence?: number
  x?: number
  y?: number
  w?: number
  h?: number
}

/** Incoming scan package; unknown extra fields (textBlocks, rows, quality,
 * device, ...) are ignored so the Android client can add additive metadata. */
export interface OcrScanPayloadInput {
  schemaVersion?: number
  scanId: string
  capturedAt?: string | null
  supplierGuess?: string | null
  layoutId?: string | null
  sourceChannel?: string | null
  mime: string
  imageBase64: string
  imageHash?: string | null
  imageSha256?: string | null
  pages?: OcrPageInput[]
  lines?: OcrLineInput[]
  imageWidth?: number
  imageHeight?: number
  /** PUR-08 desktop fallback provenance (engine + job). Additive; ignored by device uploads. */
  desktopExtraction?: { engine: string; jobId: string; evidenceVersion?: number; textLayer?: boolean } | null
}

export interface NormalizedScanPayload {
  schemaVersion: number
  scanId: string
  capturedAt: string | null
  supplierGuess: string | null
  layoutId: string | null
  sourceChannel: 'lan' | 'usb'
  mime: string
  imageBase64: string
  imageSha256: string
  imageSizeBytes: number
  pages: Array<{ pageNumber: number; width: number; height: number; blocks: OcrBlock[] }>
  desktopExtraction?: { engine: string; jobId: string; evidenceVersion: number; textLayer: boolean }
}

export interface ParsedOcrRow {
  rowNo: number
  productText: string
  supplierCode: string | null
  batchNo: string | null
  expiryDate: string | null
  expiryPrecision: 'day' | 'month'
  qtyUnits: number | null
  freeUnits: number
  ptrPaise: number | null
  mrpPaise: number | null
  taxRateBp: number | null
  hsn: string | null
  discountPaise: number
  lineTotalPaise: number | null
  evidence: Record<string, { text: string; bbox: OcrBbox; confidence?: number }>
  source: {
    pageIndex: number
    yCenter: number
    tolerance: number
    blocks: Array<{ text: string; bbox: OcrBbox; confidence?: number; column: string | null }>
  }
}

export interface ParsedOcrScan {
  layoutId: string
  supplierName: string | null
  invoiceNo: string | null
  invoiceDate: string | null
  declaredTotalPaise: number | null
  rows: ParsedOcrRow[]
  totals: { linesSumPaise: number | null; rowCount: number }
  pageCount: number
}

export interface OcrScanRow {
  id: string
  store_id: string
  scan_id: string
  status: 'received' | 'parsed' | 'draft_created' | 'rejected'
  source_channel: 'lan' | 'usb'
  supplier_guess: string | null
  layout_id: string | null
  source_attachment_id: string | null
  payload_json: string
  parsed_json: string | null
  issues_json: string
  device_id: string | null
  received_at: string
  draft_purchase_id: string | null
  updated_at: string
}

export interface DeviceRow {
  id: string
  store_id: string
  name: string
  token_hash: string
  authorized_at: string
  revoked_at: string | null
  last_seen_at: string | null
  created_at: string
}

export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000
const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const MAX_SCAN_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_SCAN_BLOCKS = 5000
const ALLOWED_SCAN_MIME = new Set(['image/jpeg', 'image/png', 'image/webp'])
/** PDF source documents are accepted only from the trusted local desktop
 * extractor (PUR-08), via an explicit internal option — never from a
 * device/LAN scan package. */
const DESKTOP_SOURCE_MIME = 'application/pdf'

export const OCR_LAYOUTS = [
  {
    id: 'synthetic-a',
    supplierName: 'Demo Distributors',
    labels: ['Product', 'Batch', 'Expiry', 'Qty', 'Free', 'PTR', 'MRP', 'Tax%', 'Total'],
  },
  {
    id: 'synthetic-b',
    supplierName: 'Sample Pharma Agencies',
    labels: ['Item', 'Batch No', 'Exp', 'Billed', 'FOC', 'Rate', 'MRP', 'GST%', 'Amount'],
  },
  {
    id: 'synthetic-c',
    supplierName: 'Unverified Terms Trader',
    labels: ['Medicine', 'Exp.', 'Batch', 'Billed', 'FOC', 'P.T.R', 'MRP', 'GST %', 'Amount'],
  },
] as const

type ColumnKey =
  | 'product'
  | 'batchNo'
  | 'expiryDate'
  | 'qtyUnits'
  | 'freeUnits'
  | 'ptrPaise'
  | 'mrpPaise'
  | 'taxRateBp'
  | 'hsn'
  | 'discountPaise'
  | 'lineTotalPaise'

const OCR_COLUMN_ALIASES: Record<ColumnKey, string[]> = {
  product: ['product', 'item', 'medicine', 'productname', 'itemname', 'description', 'particulars', 'name'],
  batchNo: ['batch', 'batchno', 'bno', 'batchnumber', 'batchcode'],
  expiryDate: ['expiry', 'exp', 'expdate', 'expirydate', 'expirymonth'],
  qtyUnits: ['qty', 'billed', 'billedqty', 'quantity', 'qtypaid', 'billqty', 'paid', 'qtyunits'],
  freeUnits: ['free', 'foc', 'freeqty', 'freeunits', 'scheme', 'bonus'],
  ptrPaise: ['ptr', 'rate', 'purchaseptr', 'purchaserate', 'unitprice', 'prate', 'ptrrs'],
  mrpPaise: ['mrp', 'mrp.rs', 'mrpvalue', 'mrp(rs)'],
  taxRateBp: ['tax', 'tax%', 'gst', 'gst%', 'taxrate', 'gstrate', 'taxpercent'],
  hsn: ['hsn', 'hsncode', 'hsnsac', 'hsn/sac'],
  discountPaise: ['discount', 'disc', 'discountrs', 'linediscount'],
  lineTotalPaise: ['total', 'amount', 'linetotal', 'value', 'netamount', 'lineamount'],
}

function normalizeLabel(raw: unknown): string {
  return String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
}

const OCR_CANONICAL_BY_LABEL: Record<string, ColumnKey> = (() => {
  const out: Record<string, ColumnKey> = {}
  for (const [canonical, aliases] of Object.entries(OCR_COLUMN_ALIASES)) {
    for (const a of aliases) out[normalizeLabel(a)] = canonical as ColumnKey
  }
  return out
})()

function canonicalForOcrHeader(label: string): ColumnKey | undefined {
  const norm = normalizeLabel(label)
  if (!norm) return undefined
  if (OCR_CANONICAL_BY_LABEL[norm]) return OCR_CANONICAL_BY_LABEL[norm]
  return undefined
}

// ---------------------------------------------------------------------------
// Payload normalization / validation
// ---------------------------------------------------------------------------

function stripDataUrlPrefix(value: string): string {
  const idx = value.indexOf('base64,')
  if (/^data:[^;]+;base64,/.test(value) && idx >= 0) return value.slice(idx + 'base64,'.length)
  return value
}

function decodeImageBase64(input: string): Buffer {
  const raw = stripDataUrlPrefix(String(input ?? '').trim()).replace(/\s+/g, '')
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
    throw badRequest('INVALID_IMAGE_DATA', 'imageBase64 must be valid base64 image bytes')
  }
  const bytes = Buffer.from(raw, 'base64')
  if (bytes.length === 0) throw badRequest('INVALID_IMAGE_DATA', 'The scan image is empty')
  if (bytes.length > MAX_SCAN_IMAGE_BYTES) {
    throw new AppError(413, 'SCAN_IMAGE_TOO_LARGE', `Scan images are limited to ${MAX_SCAN_IMAGE_BYTES / 1024 / 1024} MB`, {
      sizeBytes: bytes.length,
    })
  }
  return bytes
}

function cleanBbox(bbox: unknown, fallback: OcrBbox): OcrBbox {
  if (!bbox || typeof bbox !== 'object') return fallback
  const b = bbox as Record<string, unknown>
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d)
  return { x: num(b.x, fallback.x), y: num(b.y, fallback.y), w: num(b.w, fallback.w), h: num(b.h, fallback.h) }
}

/**
 * Validate and canonicalize a scan package. Shared by the device/LAN path and
 * the USB import path. Throws 400/413 for schema/size/mime/hash problems.
 */
export function normalizeScanPayload(input: OcrScanPayloadInput, forcedChannel?: 'lan' | 'usb', options: { allowPdfSource?: boolean; trustedDesktop?: boolean } = {}): {
  normalized: NormalizedScanPayload
  bytes: Buffer
  scanId: string
  imageSha256: string
} {
  if (!input || typeof input !== 'object') throw badRequest('VALIDATION_ERROR', 'Scan payload is required')
  const scanId = String(input.scanId ?? '').trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{5,99}$/.test(scanId)) {
    throw badRequest('INVALID_SCAN_ID', 'scanId must be 6-100 characters of letters, digits, dot, underscore, colon or hyphen')
  }
  const mime = String(input.mime ?? '').trim().toLowerCase()
  const allowPdf = options.allowPdfSource === true && mime === DESKTOP_SOURCE_MIME
  if (!ALLOWED_SCAN_MIME.has(mime) && !allowPdf) throw badRequest('UNSUPPORTED_SCAN_MIME', 'Scan image mime must be image/jpeg, image/png or image/webp')
  const bytes = decodeImageBase64(input.imageBase64)
  const imageSha256 = sha256Hex(bytes)
  const claimedHash = (input.imageSha256 ?? input.imageHash ?? '').trim().toLowerCase()
  if (claimedHash && claimedHash !== imageSha256) {
    throw badRequest('IMAGE_HASH_MISMATCH', 'imageSha256 does not match the received image bytes', { claimedHash, actualHash: imageSha256 })
  }

  let pages: NormalizedScanPayload['pages']
  if (Array.isArray(input.pages) && input.pages.length > 0) {
    if (input.pages.length > 10) throw badRequest('TOO_MANY_PAGES', 'A scan may contain at most 10 pages')
    pages = input.pages.map((page, index) => {
      const width = typeof page?.width === 'number' && page.width > 0 ? page.width : 1000
      const height = typeof page?.height === 'number' && page.height > 0 ? page.height : 1000
      const blocks = Array.isArray(page?.blocks) ? page.blocks : []
      const cleaned: OcrBlock[] = []
      for (const block of blocks) {
        const text = String(block?.text ?? '').trim()
        if (!text) continue
        const confidence = typeof block.confidence === 'number' && Number.isFinite(block.confidence) ? Math.max(0, Math.min(1, block.confidence)) : undefined
        cleaned.push({ text, bbox: cleanBbox(block.bbox, { x: 0, y: 0, w: 1, h: 1 }), ...(confidence === undefined ? {} : { confidence }) })
      }
      return { pageNumber: typeof page?.pageNumber === 'number' ? page.pageNumber : index + 1, width, height, blocks: cleaned }
    })
  } else if (Array.isArray(input.lines) && input.lines.length > 0) {
    // Compatibility: a flat line list is treated as one page. Bbox/x,y,w,h are
    // in pixels; missing positions get a deterministic synthetic layout so the
    // parser can still cluster rows in input order.
    const lines = input.lines
    const maxX = Math.max(0, ...lines.map((l) => l.bbox?.x ?? l.x ?? 0))
    const maxY = Math.max(0, ...lines.map((l) => l.bbox?.y ?? l.y ?? 0))
    const width = typeof input.imageWidth === 'number' && input.imageWidth > 0 ? input.imageWidth : Math.max(1000, maxX + 200)
    const height = typeof input.imageHeight === 'number' && input.imageHeight > 0 ? input.imageHeight : Math.max(1000, maxY + 200)
    const blocks: OcrBlock[] = []
    lines.forEach((line, index) => {
      const text = String(line?.text ?? '').trim()
      if (!text) return
      const fallback: OcrBbox = { x: 20, y: 20 + index * 24, w: 300, h: 16 }
      const bbox = line.bbox ? cleanBbox(line.bbox, fallback) : cleanBbox({ x: line.x, y: line.y, w: line.w, h: line.h }, fallback)
      const confidence = typeof line.confidence === 'number' && Number.isFinite(line.confidence) ? Math.max(0, Math.min(1, line.confidence)) : undefined
      blocks.push({ text, bbox, ...(confidence === undefined ? {} : { confidence }) })
    })
    pages = [{ pageNumber: 1, width, height, blocks }]
  } else {
    throw badRequest('VALIDATION_ERROR', 'pages (or lines) with positioned OCR text blocks are required')
  }

  const totalBlocks = pages.reduce((sum, p) => sum + p.blocks.length, 0)
  if (totalBlocks === 0) throw badRequest('EMPTY_SCAN_PAGES', 'The scan payload contains no OCR text blocks')
  if (totalBlocks > MAX_SCAN_BLOCKS) throw badRequest('SCAN_TOO_MANY_BLOCKS', `A scan may contain at most ${MAX_SCAN_BLOCKS} OCR text blocks`, { blocks: totalBlocks })

  const sourceChannel: 'lan' | 'usb' = forcedChannel ?? (input.sourceChannel === 'usb' ? 'usb' : 'lan')
  // Provenance is integrity-sensitive: only the trusted local desktop extractor
  // may attach `desktopExtraction`. Device/LAN/USB packages pass through the
  // same payload schema (passthrough) but can never self-declare desktop
  // provenance — it is stripped unless this call came from the trusted path.
  const dx = options.trustedDesktop === true ? input.desktopExtraction : undefined
  const desktopExtraction =
    dx && typeof dx === 'object' && typeof dx.engine === 'string' && dx.engine.trim() !== '' && typeof dx.jobId === 'string' && dx.jobId.trim() !== ''
      ? {
          engine: dx.engine.trim().slice(0, 60),
          jobId: dx.jobId.trim().slice(0, 80),
          evidenceVersion: typeof dx.evidenceVersion === 'number' && Number.isInteger(dx.evidenceVersion) ? dx.evidenceVersion : 1,
          textLayer: dx.textLayer === true,
        }
      : undefined
  const normalized: NormalizedScanPayload = {
    schemaVersion: typeof input.schemaVersion === 'number' ? input.schemaVersion : 1,
    scanId,
    capturedAt: typeof input.capturedAt === 'string' && input.capturedAt.trim() !== '' ? input.capturedAt.trim() : null,
    supplierGuess: typeof input.supplierGuess === 'string' && input.supplierGuess.trim() !== '' ? input.supplierGuess.trim() : null,
    layoutId: typeof input.layoutId === 'string' && input.layoutId.trim() !== '' ? input.layoutId.trim() : null,
    sourceChannel,
    mime,
    imageBase64: bytes.toString('base64'),
    imageSha256,
    imageSizeBytes: bytes.length,
    pages,
    ...(desktopExtraction ? { desktopExtraction } : {}),
  }
  return { normalized, bytes, scanId, imageSha256 }
}

/** Content identity used for scanId dedupe. Channel, layout label and
 * supplier guess are metadata and do not change the scan content. */
export function scanContentHash(payload: Pick<NormalizedScanPayload, 'scanId' | 'imageSha256' | 'pages'>): string {
  return sha256Hex(stableStringify({ scanId: payload.scanId, imageSha256: payload.imageSha256, pages: payload.pages }))
}

// ---------------------------------------------------------------------------
// Layout parsing: positioned OCR blocks -> positioned supplier-table rows
// ---------------------------------------------------------------------------

interface HeaderColumn {
  canonical: ColumnKey
  label: string
  centerX: number
}

interface HeaderRowInfo {
  pageIndex: number
  yCenter: number
  tolerance: number
  columnCount: number
  columns: HeaderColumn[]
}

interface BlockWithCenter extends OcrBlock {
  cx: number
  cy: number
}

function withCenters(blocks: OcrBlock[]): BlockWithCenter[] {
  return blocks.map((b) => ({ ...b, cx: b.bbox.x + b.bbox.w / 2, cy: b.bbox.y + b.bbox.h / 2 }))
}

function median(values: number[]): number {
  if (values.length === 0) return 16
  const s = [...values].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid]
}

function pageTolerance(blocks: OcrBlock[]): number {
  return Math.max(8, median(blocks.map((b) => b.bbox.h || 16)) * 0.6)
}

function clusterByY(blocks: BlockWithCenter[], tolerance: number): BlockWithCenter[][] {
  const sorted = [...blocks].sort((a, b) => a.cy - b.cy || a.cx - b.cx)
  const clusters: BlockWithCenter[][] = []
  for (const block of sorted) {
    const last = clusters[clusters.length - 1]
    if (!last) {
      clusters.push([block])
      continue
    }
    const lastCenter = last.reduce((s, b) => s + b.cy, 0) / last.length
    if (Math.abs(block.cy - lastCenter) <= tolerance) last.push(block)
    else clusters.push([block])
  }
  return clusters
}

function detectHeaderRow(pages: NormalizedScanPayload['pages']): { header: HeaderRowInfo | null; blockCounts: Record<string, number> } {
  let best: HeaderRowInfo | null = null
  const blockCounts: Record<string, number> = {}
  pages.forEach((page, pageIndex) => {
    const tolerance = pageTolerance(page.blocks)
    const clusters = clusterByY(withCenters(page.blocks), tolerance)
    for (const cluster of clusters) {
      const cols = new Map<ColumnKey, HeaderColumn>()
      for (const block of cluster) {
        const canonical = canonicalForOcrHeader(block.text)
        if (!canonical || cols.has(canonical)) continue
        cols.set(canonical, { canonical, label: block.text.trim(), centerX: block.cx })
      }
      if (cols.size > 0) {
        for (const c of cols.keys()) blockCounts[c] = (blockCounts[c] ?? 0) + 1
      }
      const required: ColumnKey[] = ['product', 'batchNo', 'expiryDate', 'qtyUnits']
      const isCandidate =
        cols.size >= 5 &&
        required.every((c) => cols.has(c)) &&
        (cols.has('ptrPaise') || cols.has('mrpPaise') || cols.has('lineTotalPaise'))
      if (isCandidate && (!best || cols.size > best.columnCount)) {
        best = {
          pageIndex,
          yCenter: cluster.reduce((s, b) => s + b.cy, 0) / cluster.length,
          tolerance,
          columnCount: cols.size,
          columns: [...cols.values()].sort((a, b) => a.centerX - b.centerX),
        }
      }
    }
  })
  return { header: best, blockCounts }
}

function nearestColumn(cx: number, columns: HeaderColumn[]): HeaderColumn | null {
  let best: HeaderColumn | null = null
  let bestDist = Infinity
  for (const col of columns) {
    const d = Math.abs(cx - col.centerX)
    if (d < bestDist) {
      bestDist = d
      best = col
    }
  }
  return best
}

const TOTAL_ROW_PATTERN = /^(grand\s*total|net\s*total|bill\s*total|total|amount\s*payable|sub\s*total|taxable\s*value|round\s*off|roundoff|gst\s*total|tax\s*total|total\s*amount)\b/i

function extractHeaderMeta(allBlocks: OcrBlock[]): { invoiceNo: string | null; invoiceDate: string | null; supplierName: string | null } {
  let invoiceNo: string | null = null
  let invoiceDate: string | null = null
  let supplierName: string | null = null
  for (const block of allBlocks) {
    const text = block.text.trim()
    if (!invoiceNo) {
      const m = /(?:invoice|inv|bill)\s*(?:no\.?|number|#)\s*[:\-]?\s*([A-Za-z0-9][A-Za-z0-9\/\-_.]*)/i.exec(text)
      if (m && m[1]) invoiceNo = m[1].replace(/[.,;:]$/, '')
    }
    if (!invoiceDate) {
      const m = /(?:invoice|inv|bill)\s*date\s*[:\-]?\s*([0-9]{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}|\d{4}-\d{2}-\d{2})/i.exec(text)
      if (m && m[1]) invoiceDate = parseDateFlexible(m[1])
    }
    if (!supplierName) {
      const m = /supplier\s*[:\-]\s*(.+)$/i.exec(text)
      if (m && m[1]) supplierName = m[1].trim()
    }
  }
  return { invoiceNo, invoiceDate, supplierName }
}

function parseOcrPageRows(
  dataBlocks: BlockWithCenter[],
  columns: HeaderColumn[],
  tolerance: number,
  pageIndex: number,
  issues: ValidationIssue[],
  state: { declaredTotalPaise: number | null },
): ParsedOcrRow[] {
  const clusters = clusterByY(dataBlocks, tolerance)
  const rows: ParsedOcrRow[] = []
  for (const cluster of clusters) {
    const joined = cluster.map((b) => b.text.trim()).join(' ').trim()
    if (!joined) continue
    // Footer/total rows: record declared total from the right-most numeric cell.
    if (TOTAL_ROW_PATTERN.test(joined)) {
      const numeric = [...cluster]
        .sort((a, b) => b.cx - a.cx)
        .map((b) => parseMoneyToPaise(b.text))
        .find((v) => v !== null && v !== undefined)
      if (numeric !== undefined && numeric !== null) state.declaredTotalPaise = numeric
      continue
    }
    if (cluster.length < 2) continue
    const cellBlocks = new Map<ColumnKey, BlockWithCenter[]>()
    const assigned: Array<{ text: string; bbox: OcrBbox; confidence?: number; column: string | null }> = []
    for (const block of [...cluster].sort((a, b) => a.cx - b.cx)) {
      const col = nearestColumn(block.cx, columns)
      assigned.push({ text: block.text, bbox: block.bbox, ...(block.confidence === undefined ? {} : { confidence: block.confidence }), column: col?.canonical ?? null })
      if (!col) continue
      const list = cellBlocks.get(col.canonical) ?? []
      list.push(block)
      cellBlocks.set(col.canonical, list)
    }
    const cellText = (key: ColumnKey): string => (cellBlocks.get(key) ?? []).map((b) => b.text.trim()).filter(Boolean).join(' ').trim()
    const productText = cellText('product')
    if (!productText) continue
    const rowNo = rows.length + 1
    const evidence: ParsedOcrRow['evidence'] = {}
    for (const [key, blocks] of cellBlocks) {
      const first = blocks[0]
      if (!first) continue
      evidence[key] = { text: blocks.map((b) => b.text.trim()).join(' '), bbox: first.bbox, ...(first.confidence === undefined ? {} : { confidence: first.confidence }) }
    }
    const addRowIssue = (code: string, message: string, field: string) =>
      issues.push({ code, message, field, rowNo, scope: 'line' })

    const batchNo = cellText('batchNo') || null
    if (!batchNo) addRowIssue('ROW_FIELD_MISSING', 'Batch number was not found in this table row', 'batchNo')
    const expiryText = cellText('expiryDate')
    const expiry = expiryText ? parseExpiryFlexible(expiryText) : null
    if (!expiry) {
      addRowIssue(expiryText ? 'ROW_VALUE_UNPARSEABLE' : 'ROW_FIELD_MISSING', expiryText ? `Expiry "${expiryText}" is not a supported date` : 'Expiry was not found in this table row', 'expiryDate')
    }
    const qtyText = cellText('qtyUnits')
    const qty = qtyText ? parseQty(qtyText) : null
    if (qty === null || qty < 1) {
      addRowIssue(qtyText ? 'ROW_VALUE_UNPARSEABLE' : 'ROW_FIELD_MISSING', qtyText ? `Quantity "${qtyText}" is not a positive whole number` : 'Quantity was not found in this table row', 'qtyUnits')
    }
    const freeText = cellText('freeUnits')
    const free = freeText ? parseQty(freeText) : 0
    if (free === null || free < 0) addRowIssue('ROW_VALUE_UNPARSEABLE', `Free quantity "${freeText}" is not a non-negative whole number`, 'freeUnits')
    const ptrText = cellText('ptrPaise')
    const ptr = ptrText ? parseMoneyToPaise(ptrText) : null
    if (ptr === null || ptr < 0) {
      addRowIssue(ptrText ? 'ROW_VALUE_UNPARSEABLE' : 'ROW_FIELD_MISSING', ptrText ? `PTR "${ptrText}" is not a valid amount` : 'PTR was not found in this table row', 'ptrPaise')
    }
    const mrpText = cellText('mrpPaise')
    const mrp = mrpText ? parseMoneyToPaise(mrpText) : null
    if (mrp === null || mrp <= 0) {
      addRowIssue(mrpText ? 'ROW_VALUE_UNPARSEABLE' : 'ROW_FIELD_MISSING', mrpText ? `MRP "${mrpText}" is not a valid positive amount` : 'MRP was not found in this table row', 'mrpPaise')
    }
    const taxText = cellText('taxRateBp')
    let tax: number | null = null
    if (taxText) {
      tax = parseTaxRateToBp(taxText)
      if (tax === null) addRowIssue('ROW_VALUE_UNPARSEABLE', `Tax rate "${taxText}" is not a valid percentage`, 'taxRateBp')
    }
    const discountText = cellText('discountPaise')
    const discount = discountText ? parseMoneyToPaise(discountText) : 0
    if (discount === null || discount < 0) addRowIssue('ROW_VALUE_UNPARSEABLE', `Discount "${discountText}" is not a valid amount`, 'discountPaise')
    const totalText = cellText('lineTotalPaise')
    const lineTotal = totalText ? parseMoneyToPaise(totalText) : null
    if (totalText && lineTotal === null) addRowIssue('ROW_VALUE_UNPARSEABLE', `Line total "${totalText}" is not a valid amount`, 'lineTotalPaise')
    const hsn = cellText('hsn') || null
    const supplierCode: string | null = null

    rows.push({
      rowNo,
      productText,
      supplierCode,
      batchNo,
      expiryDate: expiry?.expiryDate ?? null,
      expiryPrecision: expiry?.expiryPrecision ?? 'day',
      qtyUnits: qty,
      freeUnits: free ?? 0,
      ptrPaise: ptr,
      mrpPaise: mrp,
      taxRateBp: tax,
      hsn,
      discountPaise: discount ?? 0,
      lineTotalPaise: lineTotal,
      evidence,
      source: { pageIndex, yCenter: cluster.reduce((s, b) => s + b.cy, 0) / cluster.length, tolerance, blocks: assigned },
    })
  }
  return rows
}

/**
 * Parse a normalized scan payload into supplier-table rows. Pure; exported for
 * unit tests. Returns parsed fields, preserved positions and review issues.
 */
export function parseOcrScan(payload: NormalizedScanPayload): { parsed: ParsedOcrScan; issues: ValidationIssue[]; layoutId: string } {
  const issues: ValidationIssue[] = []
  const allBlocks = payload.pages.flatMap((p) => p.blocks)
  const { header } = detectHeaderRow(payload.pages)
  const meta = extractHeaderMeta(allBlocks)
  const allText = allBlocks.map((b) => normalizeLabel(b.text)).join('')
  const detectedLayout =
    OCR_LAYOUTS.find((l) => allText.includes(normalizeLabel(l.supplierName))) ??
    OCR_LAYOUTS.find((l) => {
      const present = new Set(allBlocks.map((b) => canonicalForOcrHeader(b.text)).filter(Boolean))
      return present.size >= 5 && l.labels.every((label) => present.has(canonicalForOcrHeader(label) as ColumnKey))
    }) ??
    null
  const layoutId = payload.layoutId || detectedLayout?.id || 'generic'
  const supplierName = meta.supplierName || detectedLayout?.supplierName || payload.supplierGuess || null

  const state = { declaredTotalPaise: null as number | null }
  let rows: ParsedOcrRow[] = []

  if (!header) {
    issues.push({
      code: 'LAYOUT_UNRECOGNIZED',
      message: 'No supported supplier table header row was found in the OCR text blocks. Review the scan or enter the bill manually.',
      scope: 'header',
      layoutId,
    })
  } else {
    // Recompute header column centres from the actual header cluster so the
    // parser works even if payload.layoutId names a different/custom layout.
    const headerBlocks = payload.pages[header.pageIndex]?.blocks ?? []
    const headerCluster = clusterByY(withCenters(headerBlocks), header.tolerance).find((c) => Math.abs(c.reduce((s, b) => s + b.cy, 0) / c.length - header.yCenter) <= 0.01) ?? []
    const columns = header.columns
    payload.pages.forEach((page, pageIndex) => {
      const centered = withCenters(page.blocks)
      let dataBlocks: BlockWithCenter[]
      if (pageIndex === header.pageIndex) {
        dataBlocks = centered.filter((b) => b.cy > header.yCenter + header.tolerance * 0.75)
      } else if (pageIndex > header.pageIndex) {
        // Multi-page: if this page repeats a table header, skip it; otherwise
        // treat its blocks as continuation rows using the first header's columns.
        const pageTol = pageTolerance(page.blocks)
        const clusters = clusterByY(centered, pageTol)
        const repeatedHeader = clusters.find((cl) => {
          const canon = new Set(cl.map((b) => canonicalForOcrHeader(b.text)).filter(Boolean))
          return canon.size >= 5 && canon.has('product') && canon.has('qtyUnits')
        })
        dataBlocks = repeatedHeader ? centered.filter((b) => b.cy > repeatedHeader.reduce((s, b) => s + b.cy, 0) / repeatedHeader.length + pageTol * 0.75) : centered
      } else {
        dataBlocks = []
      }
      if (dataBlocks.length === 0) return
      rows = rows.concat(parseOcrPageRows(dataBlocks, columns, pageTolerance(page.blocks), pageIndex, issues, state))
    })
    void headerCluster
    if (rows.length === 0) {
      issues.push({ code: 'NO_ROWS_PARSED', message: 'A table header was found but no product rows could be reconstructed below it', scope: 'header' })
    }
  }

  if (!meta.invoiceNo) issues.push({ code: 'MISSING_INVOICE_NO', message: 'Invoice number was not found in the OCR text', scope: 'header', field: 'invoiceNo' })
  if (!meta.invoiceDate) issues.push({ code: 'MISSING_INVOICE_DATE', message: 'Invoice date was not found in the OCR text', scope: 'header', field: 'invoiceDate' })
  if (!supplierName) issues.push({ code: 'SUPPLIER_NOT_IDENTIFIED', message: 'Supplier was not identified from the scan; choose it when creating the draft', scope: 'header', field: 'supplierId' })

  const rowsWithTotal = rows.filter((r) => r.lineTotalPaise !== null)
  const linesSumPaise = rowsWithTotal.length > 0 ? rowsWithTotal.reduce((s, r) => s + (r.lineTotalPaise ?? 0), 0) : null
  if (state.declaredTotalPaise !== null && linesSumPaise !== null && rowsWithTotal.length === rows.length) {
    const diff = state.declaredTotalPaise - linesSumPaise
    if (Math.abs(diff) > 1) {
      issues.push({
        code: 'TOTAL_MISMATCH',
        message: `Printed total (${state.declaredTotalPaise} paise) differs from the sum of parsed line totals (${linesSumPaise} paise) by ${diff} paise`,
        scope: 'header',
        declaredTotalPaise: state.declaredTotalPaise,
        linesSumPaise,
        differencePaise: diff,
      })
    }
  }

  return {
    parsed: {
      layoutId,
      supplierName,
      invoiceNo: meta.invoiceNo,
      invoiceDate: meta.invoiceDate,
      declaredTotalPaise: state.declaredTotalPaise,
      rows,
      totals: { linesSumPaise, rowCount: rows.length },
      pageCount: payload.pages.length,
    },
    issues,
    layoutId,
  }
}

// ---------------------------------------------------------------------------
// Permissions helper
// ---------------------------------------------------------------------------

function assertAnyPermission(ctx: ServiceContext, permissions: Permission[]): void {
  if (!permissions.some((p) => ctx.actor.permissions.has(p))) {
    throw new AppError(403, 'FORBIDDEN', `Missing permission: one of ${permissions.join(', ')}`, { permissions })
  }
}

// ---------------------------------------------------------------------------
// Pairing + devices
// ---------------------------------------------------------------------------

function pairingCodeHash(code: string): string {
  return sha256Hex(`pharmacy-pairing:${code}`)
}

function randomPairingCode(): string {
  let code = ''
  const bytes = randomBytes(8)
  for (let i = 0; i < 8; i++) code += PAIRING_CODE_ALPHABET[bytes[i]! % PAIRING_CODE_ALPHABET.length]
  return code
}

export interface PairingChallengeResult {
  challengeId: string
  code: string
  qrPayload: string
  expiresAt: string
  storeId: string
  storeName: string
  ttlSeconds: number
}

/** Create a short-lived, single-use pairing code (device.manage). Only the
 * hash is stored; the plaintext code is returned once for QR/display. */
export function createPairingChallenge(ctx: ServiceContext): PairingChallengeResult {
  assertPermission(ctx, 'device.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS).toISOString()
  const store = db.prepare('SELECT id, name FROM stores WHERE id = ?').get(storeId) as { id: string; name: string } | undefined
  if (!store) throw notFound('Store')
  return withImmediate(db, () => {
    let challengeId = newId()
    let code = ''
    for (let attempt = 0; attempt < 8; attempt++) {
      code = randomPairingCode()
      const hash = pairingCodeHash(code)
      const existing = db.prepare('SELECT id FROM pairing_challenges WHERE code_hash = ?').get(hash)
      if (existing) continue
      challengeId = newId()
      db.prepare(
        'INSERT INTO pairing_challenges(id, store_id, code_hash, expires_at, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(challengeId, storeId, hash, expiresAt, ctx.actor.userId, now.toISOString())
      break
    }
    if (!code) throw new AppError(500, 'PAIRING_CODE_GENERATION_FAILED', 'Could not allocate a unique pairing code; retry')
    const qrPayload = JSON.stringify({
      v: 1,
      type: 'pharmacy-purchase-pair',
      code,
      storeId,
      storeName: store.name,
      expiresAt,
    })
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'device.pairing.created',
      entityType: 'pairing_challenge',
      entityId: challengeId,
      metadata: { expiresAt },
      now,
    })
    return { challengeId, code, qrPayload, expiresAt, storeId, storeName: store.name, ttlSeconds: PAIRING_CODE_TTL_MS / 1000 }
  })
}

export interface PairDeviceInput {
  code: string
  name: string
}

/** Exchange a valid pairing code for a per-device bearer token (shown once).
 * Public endpoint: no session/CSRF, protected by the short-lived code. */
export function pairDevice(
  db: Db,
  now: Date,
  input: PairDeviceInput,
): { deviceId: string; token: string; deviceName: string; storeId: string; authorizedAt: string } {
  const code = String(input?.code ?? '').trim().toUpperCase().replace(/\s+/g, '')
  if (!/^[A-Z0-9]{6,12}$/.test(code)) throw badRequest('PAIRING_CODE_INVALID', 'Enter the pairing code shown on the host')
  const name = String(input?.name ?? '').trim()
  if (name.length < 1 || name.length > 80) throw badRequest('VALIDATION_ERROR', 'Device name is required (1-80 characters)')
  return withImmediate(db, () => {
    const challenge = db.prepare('SELECT * FROM pairing_challenges WHERE code_hash = ?').get(pairingCodeHash(code)) as
      | { id: string; store_id: string; expires_at: string; used_at: string | null; device_id: string | null; created_by: string }
      | undefined
    if (!challenge) throw badRequest('PAIRING_CODE_INVALID', 'Pairing code is invalid. Generate a new code on the host.')
    if (challenge.used_at) throw conflict('PAIRING_CODE_USED', 'This pairing code has already been used. Generate a new code on the host.')
    if (new Date(challenge.expires_at).getTime() <= now.getTime()) {
      throw new AppError(410, 'PAIRING_CODE_EXPIRED', 'This pairing code has expired. Generate a new code on the host.')
    }
    const token = `phdev_${randomBytes(32).toString('base64url')}`
    const deviceId = newId()
    const nowIso = now.toISOString()
    db.prepare(
      `INSERT INTO devices(id, store_id, name, token_hash, authorized_at, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(deviceId, challenge.store_id, name, sha256Hex(token), nowIso, nowIso)
    db.prepare('UPDATE pairing_challenges SET used_at = ?, device_id = ? WHERE id = ?').run(nowIso, deviceId, challenge.id)
    writeAudit(db, {
      storeId: challenge.store_id,
      actorUserId: challenge.created_by,
      action: 'device.paired',
      entityType: 'device',
      entityId: deviceId,
      after: { name, pairingChallengeId: challenge.id },
      now,
    })
    return { deviceId, token, deviceName: name, storeId: challenge.store_id, authorizedAt: nowIso }
  })
}

function publicDevice(row: DeviceRow): Record<string, unknown> {
  return {
    id: row.id,
    storeId: row.store_id,
    name: row.name,
    authorizedAt: row.authorized_at,
    revokedAt: row.revoked_at,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    active: row.revoked_at === null,
  }
}

export function listDevices(ctx: ServiceContext): { items: Array<Record<string, unknown>> } {
  assertPermission(ctx, 'device.manage')
  const rows = ctx.db
    .prepare('SELECT * FROM devices WHERE store_id = ? ORDER BY created_at DESC, id DESC')
    .all(ctx.actor.storeId) as unknown as DeviceRow[]
  return { items: rows.map(publicDevice) }
}

export function revokeDevice(ctx: ServiceContext, deviceId: string): Record<string, unknown> {
  assertPermission(ctx, 'device.manage')
  const db = ctx.db
  const now = ctx.now()
  return withImmediate(db, () => {
    const row = db.prepare('SELECT * FROM devices WHERE id = ? AND store_id = ?').get(deviceId, ctx.actor.storeId) as DeviceRow | undefined
    if (!row) throw notFound('Device')
    if (row.revoked_at) return publicDevice(row)
    db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND store_id = ?').run(now.toISOString(), deviceId, ctx.actor.storeId)
    writeAudit(db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'device.revoked',
      entityType: 'device',
      entityId: deviceId,
      before: { name: row.name, revokedAt: row.revoked_at },
      now,
    })
    const updated = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId) as unknown as DeviceRow
    return publicDevice(updated)
  })
}

/** Resolve a device bearer token to its device row. Throws stable 401 codes. */
export function requireDeviceByToken(db: Db, token: string | undefined): DeviceRow {
  const raw = String(token ?? '').trim()
  if (!raw) throw new AppError(401, 'INVALID_DEVICE_TOKEN', 'A device bearer token is required')
  const row = db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(sha256Hex(raw)) as DeviceRow | undefined
  if (!row) throw new AppError(401, 'INVALID_DEVICE_TOKEN', 'Device token is invalid. Pair the scanner again.')
  if (row.revoked_at) throw new AppError(401, 'DEVICE_REVOKED', 'This device has been revoked. Generate a new pairing code on the host.')
  return row
}

/** Build a server-side actor context for a verified device token. The device
 * is never trusted for a user identity; it only receives the narrow OCR
 * intake permission and cannot create drafts or post stock. */
export function contextForDevice(db: Db, now: () => Date, requestId: string, dataDir: string, device: DeviceRow): ServiceContext {
  const actor: Actor = {
    userId: `device:${device.id}`,
    username: 'device',
    displayName: device.name,
    storeId: device.store_id,
    roles: [],
    permissions: new Set<Permission>(['ocr.review']),
    sessionId: `device:${device.id}`,
  }
  return { db, actor, now, requestId, dataDir }
}

function publicScanSummary(row: OcrScanRow, parsed: ParsedOcrScan | null, issues: ValidationIssue[], includePayloadMeta: boolean): Record<string, unknown> {
  const meta = includePayloadMeta ? fromJson<NormalizedScanPayload | null>(row.payload_json, null) : null
  const review = includePayloadMeta && meta ? (meta as unknown as { review?: unknown }).review : undefined
  return {
    id: row.id,
    scanId: row.scan_id,
    status: row.status,
    sourceChannel: row.source_channel,
    supplierGuess: row.supplier_guess,
    layoutId: row.layout_id,
    sourceAttachmentId: row.source_attachment_id,
    deviceId: row.device_id,
    receivedAt: row.received_at,
    updatedAt: row.updated_at,
    draftPurchaseId: row.draft_purchase_id,
    parsed,
    issues,
    ...(meta
      ? {
          payloadMeta: {
            schemaVersion: meta.schemaVersion,
            mime: meta.mime,
            imageSha256: meta.imageSha256,
            imageSizeBytes: meta.imageSizeBytes,
            pageCount: meta.pages.length,
            blockCount: meta.pages.reduce((s, p) => s + p.blocks.length, 0),
            capturedAt: meta.capturedAt,
            desktopExtraction: meta.desktopExtraction ?? null,
          },
          ...(review ? { review } : {}),
        }
      : {}),
  }
}

// ---------------------------------------------------------------------------
// Scan intake
// ---------------------------------------------------------------------------

function getScanRow(db: Db, storeId: string, idOrScanId: string): OcrScanRow {
  const row = db.prepare('SELECT * FROM ocr_scans WHERE store_id = ? AND (id = ? OR scan_id = ?)').get(storeId, idOrScanId, idOrScanId) as OcrScanRow | undefined
  if (!row) throw notFound('OCR scan')
  return row
}

function ackFor(row: OcrScanRow, duplicates: { duplicate: boolean }, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scanId: row.scan_id,
    status: row.status,
    issues: fromJson<ValidationIssue[]>(row.issues_json, []),
    scanRecordId: row.id,
    layoutId: row.layout_id,
    duplicate: duplicates.duplicate,
    ...extra,
  }
}

export interface IntakeScanOptions {
  /** Verified device id for bearer-token uploads; null/undefined for sessions. */
  deviceId?: string | null
  /** Forced transport channel (USB import); otherwise payload/default decides. */
  forcedChannel?: 'lan' | 'usb'
  /** When a session is used, require one of these permissions. */
  sessionPermissions?: Permission[]
  /** Additional review issues from a local extractor (e.g. desktop low-confidence flags). */
  extraIssues?: ValidationIssue[]
  /** Original filename for the encrypted source attachment (desktop fallback). */
  originalName?: string | null
  /** Trusted local desktop extractor: allow a PDF source document (never for device/LAN payloads). */
  allowPdfSource?: boolean
  /** Trusted local desktop extractor: accept `desktopExtraction` provenance (never for device/LAN/USB payloads). */
  trustedDesktop?: boolean
}

/**
 * Store + parse + dedupe a scan. Device uploads are authenticated by deviceId
 * (verified token in the route); session uploads require ocr.review /
 * purchase.import. Never creates stock or a purchase.
 */
export function intakeScan(ctx: ServiceContext, input: OcrScanPayloadInput, options: IntakeScanOptions = {}): Record<string, unknown> {
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const deviceId = options.deviceId ?? null
  if (!deviceId) {
    assertAnyPermission(ctx, options.sessionPermissions ?? ['ocr.review', 'purchase.import'])
  }
  const { normalized, bytes, scanId } = normalizeScanPayload(input, options.forcedChannel, {
    allowPdfSource: options.allowPdfSource === true,
    trustedDesktop: options.trustedDesktop === true,
  })
  const contentHash = scanContentHash(normalized)
  const parsedResult = parseOcrScan(normalized)
  const reviewIssues: ValidationIssue[] = [...parsedResult.issues, ...(options.extraIssues ?? [])]
  const now = ctx.now()
  const nowIso = now.toISOString()

  return withImmediate(db, () => {
    if (deviceId) {
      const device = db.prepare('SELECT * FROM devices WHERE id = ? AND store_id = ?').get(deviceId, storeId) as DeviceRow | undefined
      if (!device) throw new AppError(401, 'INVALID_DEVICE_TOKEN', 'Device token is invalid. Pair the scanner again.')
      if (device.revoked_at) throw new AppError(401, 'DEVICE_REVOKED', 'This device has been revoked. Generate a new pairing code on the host.')
      db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(nowIso, deviceId)
    }

    const existing = db.prepare('SELECT * FROM ocr_scans WHERE store_id = ? AND scan_id = ?').get(storeId, scanId) as OcrScanRow | undefined
    if (existing) {
      const existingPayload = fromJson<NormalizedScanPayload | null>(existing.payload_json, null)
      const same = existingPayload ? scanContentHash(existingPayload) === contentHash : false
      if (!same) {
        throw conflict('SCAN_ID_CONFLICT', 'This scanId was already received with different scan content. Use a new scanId for a different page/image.', {
          scanId,
          existingScanRecordId: existing.id,
        })
      }
      return ackFor(existing, { duplicate: true }, { rowCount: fromJson<ParsedOcrScan | null>(existing.parsed_json, null)?.rows.length ?? 0 })
    }

    const attachment = saveAttachment(db, {
      storeId,
      kind: 'invoice_scan',
      refType: 'ocr_scan',
      refId: scanId,
      originalName:
        options.originalName?.trim() ||
        `scan-${scanId}.${normalized.mime === 'image/png' ? 'png' : normalized.mime === 'image/webp' ? 'webp' : normalized.mime === 'application/pdf' ? 'pdf' : 'jpg'}`,
      mime: normalized.mime,
      bytes,
      uploadedBy: ctx.actor.userId,
      now,
      dataDir: ctx.dataDir,
    })
    const id = newId()
    const status: OcrScanRow['status'] = parsedResult.parsed.rows.length > 0 ? 'parsed' : 'received'
    const supplierGuess = normalized.supplierGuess ?? parsedResult.parsed.supplierName ?? null
    db.prepare(
      `INSERT INTO ocr_scans(id, store_id, scan_id, status, source_channel, supplier_guess, layout_id, source_attachment_id, payload_json, parsed_json,
         issues_json, device_id, received_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, storeId, scanId, status, normalized.sourceChannel, supplierGuess, parsedResult.layoutId, attachment.id,
      // Privacy: keep the raw OCR text/positions + image metadata/hash for audit
      // and scanId dedupe, but do NOT keep the plaintext base64 image in the DB.
      // The original image bytes live only in the AES-256-GCM encrypted attachment.
      toJson({ ...normalized, imageBase64: '' }),
      toJson(parsedResult.parsed), toJson(reviewIssues), deviceId, nowIso, nowIso,
    )
    writeAudit(db, {
      storeId,
      actorUserId: deviceId ? null : ctx.actor.userId,
      action: 'ocr.scan.received',
      entityType: 'ocr_scan',
      entityId: id,
      after: {
        scanId,
        sourceChannel: normalized.sourceChannel,
        layoutId: parsedResult.layoutId,
        rowCount: parsedResult.parsed.rows.length,
        issueCount: reviewIssues.length,
        imageSha256: normalized.imageSha256,
        imageSizeBytes: normalized.imageSizeBytes,
        attachmentId: attachment.id,
        deviceId,
        desktopExtraction: normalized.desktopExtraction ?? null,
      },
      now,
    })
    const row = db.prepare('SELECT * FROM ocr_scans WHERE id = ?').get(id) as unknown as OcrScanRow
    return ackFor(row, { duplicate: false }, { rowCount: parsedResult.parsed.rows.length, supplierGuess, attachmentId: attachment.id })
  })
}

// ---------------------------------------------------------------------------
// Scan read models
// ---------------------------------------------------------------------------

export interface ScanListQuery {
  status?: string
  sourceChannel?: string
  limit?: number
  offset?: number
}

export function listScans(ctx: ServiceContext, query: ScanListQuery = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['ocr.review', 'purchase.read'])
  const db = ctx.db
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.status) {
    if (!['received', 'parsed', 'draft_created', 'rejected'].includes(query.status)) throw badRequest('INVALID_STATUS_FILTER', 'status must be received, parsed, draft_created or rejected')
    where.push('status = ?')
    params.push(query.status)
  }
  if (query.sourceChannel) {
    if (!['lan', 'usb'].includes(query.sourceChannel)) throw badRequest('INVALID_CHANNEL_FILTER', 'sourceChannel must be lan or usb')
    where.push('source_channel = ?')
    params.push(query.sourceChannel)
  }
  const whereSql = where.join(' AND ')
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200)
  const offset = Math.max(Math.trunc(query.offset ?? 0), 0)
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM ocr_scans WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const rows = db
    .prepare(`SELECT * FROM ocr_scans WHERE ${whereSql} ORDER BY received_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as OcrScanRow[]
  const items = rows.map((row) => publicScanSummary(row, fromJson<ParsedOcrScan | null>(row.parsed_json, null), fromJson<ValidationIssue[]>(row.issues_json, []), false))
  return { items, total, limit, offset }
}

export function getScan(ctx: ServiceContext, idOrScanId: string): Record<string, unknown> {
  assertAnyPermission(ctx, ['ocr.review', 'purchase.read'])
  const db = ctx.db
  const row = getScanRow(db, ctx.actor.storeId, idOrScanId)
  const attachment = row.source_attachment_id
    ? (db.prepare('SELECT id, kind, ref_type, ref_id, original_name, mime, size_bytes, sha256, created_at FROM attachments WHERE id = ? AND store_id = ?').get(
        row.source_attachment_id,
        ctx.actor.storeId,
      ) as Record<string, unknown> | undefined)
    : undefined
  return {
    scan: publicScanSummary(row, fromJson<ParsedOcrScan | null>(row.parsed_json, null), fromJson<ValidationIssue[]>(row.issues_json, []), true),
    attachment: attachment ?? null,
  }
}

// ---------------------------------------------------------------------------
// Draft creation from a parsed scan (never posts stock)
// ---------------------------------------------------------------------------

export interface ReviewedScanRowInput {
  rowNo?: number
  /** Explicit reviewer choice from the indexed catalogue lookup; overrides text matching. */
  productId?: string | null
  productText?: string | null
  supplierCode?: string | null
  batchNo?: string | null
  expiryDate?: string | null
  expiryPrecision?: 'day' | 'month'
  qtyUnits?: number | null
  freeUnits?: number
  acceptedUnits?: number | null
  rejectedUnits?: number
  shortUnits?: number
  unitCode?: string | null
  ptrPaise?: number | null
  mrpPaise?: number | null
  taxRateBp?: number | null
  hsn?: string | null
  discountPaise?: number
  /** Original OCR (or bill) line total, kept as review evidence only. */
  sourceLineTotalPaise?: number | null
  /** Explicit per-row field verification by the reviewer. */
  confirmed?: boolean
}

export interface CreateDraftFromScanOverrides {
  supplierId?: string | null
  invoiceNo?: string | null
  invoiceDate?: string | null
  paymentMode?: 'credit' | 'cash'
  declaredTotalPaise?: number | null
  shippingPaise?: number
  roundoffPaise?: number
  /** Reviewed (possibly corrected) rows. When supplied, the reviewed-row contract applies. */
  rows?: ReviewedScanRowInput[]
  /** Explicit confirmation that a human reviewed/verified the rows and header. */
  reviewed?: boolean
}

export interface ScanReviewPreviewInput {
  supplierId?: string | null
  declaredTotalPaise?: number | null
  shippingPaise?: number
  roundoffPaise?: number
  rows?: ReviewedScanRowInput[]
}

function ocrSourceFingerprint(parsed: ParsedOcrScan): string {
  const content = {
    invoiceNo: parsed.invoiceNo,
    invoiceDate: parsed.invoiceDate,
    declaredTotalPaise: parsed.declaredTotalPaise,
    rows: parsed.rows.map((r) => ({
      productText: r.productText,
      batchNo: r.batchNo,
      expiryDate: r.expiryDate,
      qtyUnits: r.qtyUnits,
      freeUnits: r.freeUnits,
      ptrPaise: r.ptrPaise,
      mrpPaise: r.mrpPaise,
      taxRateBp: r.taxRateBp,
      lineTotalPaise: r.lineTotalPaise,
    })),
  }
  return `ocr:${sha256Hex(stableStringify(content))}`
}

// ---------------------------------------------------------------------------
// Reviewed rows: source image, editable OCR row preview and verification
// ---------------------------------------------------------------------------

interface ReviewSourceRow {
  rowNo: number
  productId: string | null
  productText: string
  supplierCode: string | null
  batchNo: string | null
  expiryDate: string | null
  expiryPrecision: 'day' | 'month'
  qtyUnits: number | null
  freeUnits: number
  acceptedUnits: number | null
  rejectedUnits: number
  shortUnits: number
  unitCode: string | null
  ptrPaise: number | null
  mrpPaise: number | null
  taxRateBp: number | null
  hsn: string | null
  discountPaise: number
  sourceLineTotalPaise: number | null
  confirmed: boolean
}

function toIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null
}

/** Normalise raw parsed rows OR reviewer-supplied row overrides into one shape. */
function reviewSourceRows(parsed: ParsedOcrScan, overrideRows?: ReviewedScanRowInput[]): ReviewSourceRow[] {
  if (overrideRows) {
    return overrideRows.map((row, index) => ({
      rowNo: typeof row.rowNo === 'number' && Number.isFinite(row.rowNo) ? Math.trunc(row.rowNo) : index + 1,
      productId: typeof row.productId === 'string' && row.productId.trim() !== '' ? row.productId.trim() : null,
      productText: String(row.productText ?? '').trim(),
      supplierCode: typeof row.supplierCode === 'string' && row.supplierCode.trim() !== '' ? row.supplierCode.trim() : null,
      batchNo: typeof row.batchNo === 'string' && row.batchNo.trim() !== '' ? row.batchNo.trim() : null,
      expiryDate: typeof row.expiryDate === 'string' && row.expiryDate.trim() !== '' ? row.expiryDate.trim() : null,
      expiryPrecision: row.expiryPrecision === 'month' ? 'month' : 'day',
      qtyUnits: toIntOrNull(row.qtyUnits),
      freeUnits: toIntOrNull(row.freeUnits) ?? 0,
      acceptedUnits: toIntOrNull(row.acceptedUnits),
      rejectedUnits: toIntOrNull(row.rejectedUnits) ?? 0,
      shortUnits: toIntOrNull(row.shortUnits) ?? 0,
      unitCode: typeof row.unitCode === 'string' && row.unitCode.trim() !== '' ? row.unitCode.trim() : null,
      ptrPaise: toIntOrNull(row.ptrPaise),
      mrpPaise: toIntOrNull(row.mrpPaise),
      taxRateBp: toIntOrNull(row.taxRateBp),
      hsn: typeof row.hsn === 'string' && row.hsn.trim() !== '' ? row.hsn.trim() : null,
      discountPaise: toIntOrNull(row.discountPaise) ?? 0,
      sourceLineTotalPaise: toIntOrNull(row.sourceLineTotalPaise),
      confirmed: row.confirmed === true,
    }))
  }
  return parsed.rows.map((row) => ({
    rowNo: row.rowNo,
    productId: null,
    productText: row.productText,
    supplierCode: row.supplierCode ?? null,
    batchNo: row.batchNo ?? null,
    expiryDate: row.expiryDate ?? null,
    expiryPrecision: row.expiryPrecision === 'month' ? 'month' : 'day',
    qtyUnits: row.qtyUnits ?? null,
    freeUnits: row.freeUnits ?? 0,
    acceptedUnits: null,
    rejectedUnits: 0,
    shortUnits: 0,
    unitCode: null,
    ptrPaise: row.ptrPaise ?? null,
    mrpPaise: row.mrpPaise ?? null,
    taxRateBp: row.taxRateBp ?? null,
    hsn: row.hsn ?? null,
    discountPaise: row.discountPaise ?? 0,
    sourceLineTotalPaise: row.lineTotalPaise ?? null,
    confirmed: false,
  }))
}

function defaultPurchaseUnitCode(db: Db, productId: string): string | null {
  const units = db
    .prepare('SELECT code, factor_to_base, is_default_purchase FROM product_units WHERE product_id = ? ORDER BY factor_to_base, code')
    .all(productId) as Array<{ code: string; factor_to_base: number; is_default_purchase: number }>
  return units.find((u) => u.is_default_purchase === 1)?.code ?? units.find((u) => u.factor_to_base === 1)?.code ?? units[0]?.code ?? null
}

interface ResolvedReviewRow {
  source: ReviewSourceRow
  outcome: 'matched' | 'ambiguous' | 'unmatched'
  productId: string | null
  productName: string | null
  skuCode: string | null
  unitCode: string | null
  matchedBy: string | null
  candidates: Array<{ productId: string; name: string; skuCode: string; unitCode?: string | null }>
  /** Effective rate used for the computed total: explicit row tax, else the product's dated GST rule. */
  effectiveTaxRateBp: number
  effectiveHsn: string | null
  computedLineTotalPaise: number
}

/** Shared mapping + review-total arithmetic for preview and reviewed draft creation. */
function resolveReviewRows(
  db: Db,
  storeId: string,
  supplierId: string | null,
  rows: ReviewSourceRow[],
  businessDateIso: string,
): { rows: ResolvedReviewRow[]; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  const resolved: ResolvedReviewRow[] = []
  for (const [index, row] of rows.entries()) {
    const rowNo = Number.isFinite(row.rowNo) ? row.rowNo : index + 1
    let productId: string | null = null
    let productName: string | null = null
    let skuCode: string | null = null
    let matchedBy: string | null = null
    let candidates: ResolvedReviewRow['candidates'] = []
    let outcome: ResolvedReviewRow['outcome'] = 'unmatched'

    if (row.productId) {
      const picked = db.prepare('SELECT id, name, sku_code, status FROM products WHERE id = ? AND store_id = ?').get(row.productId, storeId) as
        | { id: string; name: string; sku_code: string; status: string }
        | undefined
      if (!picked) {
        issues.push({ code: 'PRODUCT_NOT_FOUND', message: 'The selected catalogue product does not exist in this store', rowNo, scope: 'line', field: 'productId' })
      } else {
        productId = picked.id
        productName = picked.name
        skuCode = picked.sku_code
        matchedBy = 'reviewer'
        outcome = 'matched'
        if (picked.status !== 'active') {
          issues.push({ code: 'PRODUCT_ARCHIVED', message: `Product "${picked.name}" is archived and cannot be received`, rowNo, scope: 'line', field: 'productId' })
        }
      }
    } else {
      const match = matchProductForSupplier(db, storeId, supplierId, row.productText || null, row.supplierCode)
      candidates = match.candidates
      if (match.productId) {
        productId = match.productId
        matchedBy = match.matchedBy
        outcome = 'matched'
        const picked = db.prepare('SELECT id, name, sku_code, status FROM products WHERE id = ? AND store_id = ?').get(productId, storeId) as
          | { id: string; name: string; sku_code: string; status: string }
          | undefined
        productName = picked?.name ?? null
        skuCode = picked?.sku_code ?? null
        if (picked && picked.status !== 'active') {
          issues.push({ code: 'PRODUCT_ARCHIVED', message: `Product "${picked.name}" is archived and cannot be received`, rowNo, scope: 'line', field: 'productId' })
        }
      } else if (candidates.length > 1) {
        outcome = 'ambiguous'
        issues.push({
          code: 'PRODUCT_AMBIGUOUS',
          message: `"${row.productText}" matches ${candidates.length} catalogue products; choose one on the draft line`,
          rowNo,
          scope: 'line',
          field: 'productId',
          candidates,
        })
      } else {
        outcome = 'unmatched'
        issues.push({
          code: 'PRODUCT_UNMATCHED',
          message: `"${row.productText}" was not matched to a catalogue product or approved supplier mapping; map it before posting`,
          rowNo,
          scope: 'line',
          field: 'productId',
          productText: row.productText,
        })
      }
    }

    let unitCode: string | null = row.unitCode
    if (!unitCode && productId) unitCode = defaultPurchaseUnitCode(db, productId)
    if (!unitCode && candidates[0]?.unitCode) unitCode = candidates[0].unitCode

    const qty = row.qtyUnits ?? 0
    const ptr = row.ptrPaise ?? 0
    const discount = row.discountPaise ?? 0
    const taxable = Math.max(0, ptr * qty - discount)
    // Parity with create-draft: purchase line preparation applies the product's
    // effective dated GST rule (and HSN) when the row's taxRateBp is omitted/null
    // (see applyRuleDefaults in purchasing.ts). Preview must use the same rule,
    // otherwise a reviewed row with no explicit tax would preview at 0% but be
    // drafted at the catalogue rate. An explicit 0 stays 0.
    const rule = productId ? getRuleForDate(db, storeId, productId, businessDateIso) : null
    const rate = row.taxRateBp ?? rule?.gst_rate_bp ?? 0
    const effectiveHsn = row.hsn && row.hsn.trim() !== '' ? row.hsn.trim() : rule?.hsn ?? null
    const tax = taxable > 0 && rate > 0 ? Math.floor((taxable * rate + 5000) / 10000) : 0

    resolved.push({
      source: { ...row, rowNo },
      outcome,
      productId,
      productName,
      skuCode,
      unitCode,
      matchedBy,
      candidates,
      effectiveTaxRateBp: rate,
      effectiveHsn,
      computedLineTotalPaise: taxable + tax,
    })
  }
  return { rows: resolved, issues }
}

function ocrReviewedFingerprint(invoiceNo: string, invoiceDate: string, declaredTotalPaise: number | null | undefined, rows: ResolvedReviewRow[]): string {
  const content = {
    invoiceNo,
    invoiceDate,
    declaredTotalPaise: declaredTotalPaise ?? null,
    rows: rows.map((row) => ({
      productId: row.productId,
      productText: row.source.productText,
      batchNo: row.source.batchNo,
      expiryDate: row.source.expiryDate,
      qtyUnits: row.source.qtyUnits,
      freeUnits: row.source.freeUnits,
      ptrPaise: row.source.ptrPaise,
      mrpPaise: row.source.mrpPaise,
      taxRateBp: row.source.taxRateBp,
      lineTotalPaise: row.computedLineTotalPaise,
    })),
  }
  return `ocr:${sha256Hex(stableStringify(content))}`
}

interface ReviewSupplierResult {
  supplier: { id: string; code: string; name: string; active: number } | null
  issue: ValidationIssue | null
  candidates?: Array<{ id: string; code: string; name: string }>
}

/** Supplier resolution for review preview (mirrors create-draft, but returns an issue instead of throwing). */
function resolveReviewSupplier(db: Db, storeId: string, scan: OcrScanRow, parsed: ParsedOcrScan, supplierId: string | null | undefined): ReviewSupplierResult {
  if (supplierId && supplierId.trim() !== '') {
    const supplier = db.prepare('SELECT id, code, name, active FROM suppliers WHERE id = ? AND store_id = ?').get(supplierId.trim(), storeId) as
      | { id: string; code: string; name: string; active: number }
      | undefined
    if (!supplier) {
      return { supplier: null, issue: { code: 'SUPPLIER_NOT_FOUND', message: 'Select a supplier recorded in the supplier master', scope: 'header', field: 'supplierId' } }
    }
    if (!supplier.active) {
      return { supplier, issue: { code: 'SUPPLIER_ARCHIVED', message: `Supplier ${supplier.name} is archived. Reactivate it before receiving new purchases.`, scope: 'header', field: 'supplierId', supplierId: supplier.id } }
    }
    return { supplier, issue: null }
  }
  const names = [parsed.supplierName, scan.supplier_guess]
    .filter((n): n is string => typeof n === 'string' && n.trim() !== '')
    .map((n) => normalizeProductText(n))
  const all = db.prepare('SELECT id, code, name, active FROM suppliers WHERE store_id = ?').all(storeId) as unknown as Array<{ id: string; code: string; name: string; active: number }>
  const matches: typeof all = []
  for (const n of names) {
    for (const s of all) {
      if ((normalizeProductText(s.name) === n || normalizeProductText(s.code) === n) && !matches.some((m) => m.id === s.id)) matches.push(s)
    }
  }
  if (matches.length === 0) {
    return {
      supplier: null,
      issue: {
        code: 'SUPPLIER_UNMATCHED',
        message: 'The supplier named in the scan is not in the supplier master; choose a supplier to create the draft',
        scope: 'header',
        field: 'supplierId',
        supplierName: parsed.supplierName ?? scan.supplier_guess ?? null,
      },
    }
  }
  if (matches.length > 1) {
    return {
      supplier: null,
      issue: {
        code: 'SUPPLIER_AMBIGUOUS',
        message: 'The scan supplier matches more than one supplier; choose supplierId explicitly',
        scope: 'header',
        field: 'supplierId',
        candidates: matches.map((m) => ({ id: m.id, code: m.code, name: m.name })),
      },
      candidates: matches.map((m) => ({ id: m.id, code: m.code, name: m.name })),
    }
  }
  const supplier = matches[0]
  if (!supplier.active) {
    return { supplier, issue: { code: 'SUPPLIER_ARCHIVED', message: `Supplier ${supplier.name} is archived. Reactivate it before receiving new purchases.`, scope: 'header', field: 'supplierId', supplierId: supplier.id } }
  }
  return { supplier, issue: null }
}

/**
 * Read the original encrypted scan image for the review workspace. Permission
 * mirrors scan detail (ocr.review or purchase.read); the read is audited and
 * the bytes are returned with private/no-store headers. Raw base64 is never
 * exposed in the JSON scan list/detail.
 */
export function readScanSourceImage(ctx: ServiceContext, idOrScanId: string): { meta: AttachmentMeta; bytes: Buffer } {
  assertAnyPermission(ctx, ['ocr.review', 'purchase.read'])
  const db = ctx.db
  const row = getScanRow(db, ctx.actor.storeId, idOrScanId)
  if (!row.source_attachment_id) throw notFound('Scan source image')
  const meta = getAttachmentMeta(db, ctx.actor.storeId, row.source_attachment_id)
  if (meta.kind !== 'invoice_scan') throw notFound('Scan source image')
  const bytes = readAttachmentBytes(ctx.dataDir, meta)
  writeAudit(db, {
    storeId: ctx.actor.storeId,
    actorUserId: ctx.actor.userId,
    action: 'ocr.scan.image.read',
    entityType: 'ocr_scan',
    entityId: row.id,
    metadata: { scanId: row.scan_id, attachmentId: meta.id },
    now: ctx.now(),
  })
  return { meta, bytes }
}

/**
 * Dry-run review preview: map the (possibly corrected) OCR rows through the
 * same supplier/catalogue matching used by create-draft and compute source vs
 * computed totals. Never writes a draft, stock or ledger row.
 */
export function reviewScanPreview(ctx: ServiceContext, idOrScanId: string, input: ScanReviewPreviewInput = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['ocr.review', 'purchase.manage'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const scan = getScanRow(db, storeId, idOrScanId)
  const parsed = fromJson<ParsedOcrScan | null>(scan.parsed_json, null)
  if (!parsed || parsed.rows.length === 0) {
    throw unprocessable('SCAN_NOT_PARSED', 'The scan has no parsed invoice rows to review. Enter the bill manually instead.', { scanId: scan.scan_id, status: scan.status })
  }
  if (scan.status === 'rejected') throw conflict('SCAN_REJECTED', 'This scan was rejected and cannot be reviewed for a draft', { scanId: scan.scan_id })
  const rows = reviewSourceRows(parsed, input.rows)
  if (rows.length === 0) throw unprocessable('SCAN_NOT_PARSED', 'The scan has no rows to review', { scanId: scan.scan_id })
  const supplierResult = resolveReviewSupplier(db, storeId, scan, parsed, input.supplierId)
  const mapping = resolveReviewRows(db, storeId, supplierResult.supplier?.id ?? null, rows, businessDate(ctx))
  const shippingPaise = Number.isInteger(input.shippingPaise) ? (input.shippingPaise as number) : 0
  const roundoffPaise = Number.isInteger(input.roundoffPaise) ? (input.roundoffPaise as number) : 0
  const computedTotalPaise = mapping.rows.reduce((sum, row) => sum + row.computedLineTotalPaise, 0) + shippingPaise + roundoffPaise
  const sourceValues = rows.map((row) => row.sourceLineTotalPaise).filter((value): value is number => typeof value === 'number')
  const sourceRowSumPaise = sourceValues.length > 0 ? sourceValues.reduce((sum, value) => sum + value, 0) : null
  const declaredTotalPaise = input.declaredTotalPaise !== undefined ? input.declaredTotalPaise : parsed.declaredTotalPaise
  const differencePaise = declaredTotalPaise === null || declaredTotalPaise === undefined ? null : declaredTotalPaise - computedTotalPaise
  return {
    scanId: scan.scan_id,
    status: scan.status,
    supplier: supplierResult.supplier,
    supplierIssue: supplierResult.issue,
    rows: mapping.rows.map((row) => ({
      rowNo: row.source.rowNo,
      productText: row.source.productText,
      supplierCode: row.source.supplierCode,
      outcome: row.outcome,
      productId: row.productId,
      productName: row.productName,
      skuCode: row.skuCode,
      unitCode: row.unitCode,
      matchedBy: row.matchedBy,
      candidates: row.candidates,
      batchNo: row.source.batchNo,
      expiryDate: row.source.expiryDate,
      expiryPrecision: row.source.expiryPrecision,
      qtyUnits: row.source.qtyUnits,
      freeUnits: row.source.freeUnits,
      acceptedUnits: row.source.acceptedUnits,
      rejectedUnits: row.source.rejectedUnits,
      shortUnits: row.source.shortUnits,
      ptrPaise: row.source.ptrPaise,
      mrpPaise: row.source.mrpPaise,
      taxRateBp: row.source.taxRateBp,
      hsn: row.source.hsn,
      discountPaise: row.source.discountPaise,
      sourceLineTotalPaise: row.source.sourceLineTotalPaise,
      // Effective values used for computedLineTotalPaise/computedTotalPaise:
      // explicit row tax/HSN, else the product's dated GST rule (same as create-draft).
      effectiveTaxRateBp: row.effectiveTaxRateBp,
      effectiveHsn: row.effectiveHsn,
      computedLineTotalPaise: row.computedLineTotalPaise,
      confirmed: row.source.confirmed,
    })),
    issues: [...(supplierResult.issue ? [supplierResult.issue] : []), ...mapping.issues],
    totals: {
      sourceRowSumPaise,
      declaredTotalPaise: declaredTotalPaise ?? null,
      computedTotalPaise,
      differencePaise,
      lineCount: rows.length,
    },
  }
}

/**
 * Map parsed scan rows → supplier product mappings/aliases → a normal purchase
 * draft (source android_ocr/usb, source_scan_id, attachment id, source
 * fingerprint). Unmatched/ambiguous rows stay on review as draft lines with no
 * productId (purchase validation blocks posting). A scan can create at most one
 * draft; posting remains a separate, owner-only, revalidated action.
 */
export function createDraftFromScan(ctx: ServiceContext, idOrScanId: string, overrides: CreateDraftFromScanOverrides = {}): Record<string, unknown> {
  assertPermission(ctx, 'purchase.manage')
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowIso = now.toISOString()
  return withImmediate(db, () => {
    const scan = getScanRow(db, storeId, idOrScanId)
    if (scan.draft_purchase_id) {
      throw conflict('SCAN_DRAFT_EXISTS', 'This scan has already been turned into a purchase draft; edit that draft instead', {
        scanId: scan.scan_id,
        purchaseId: scan.draft_purchase_id,
      })
    }
    if (scan.status === 'rejected') throw conflict('SCAN_REJECTED', 'This scan was rejected and cannot create a draft', { scanId: scan.scan_id })
    const parsed = fromJson<ParsedOcrScan | null>(scan.parsed_json, null)
    if (!parsed || parsed.rows.length === 0) {
      throw unprocessable('SCAN_NOT_PARSED', 'The scan has no parsed invoice rows to create a draft from. Review the scan or enter the bill manually.', {
        scanId: scan.scan_id,
        status: scan.status,
        layoutId: scan.layout_id,
      })
    }

    // Reviewed-row contract: corrected rows are only accepted with explicit
    // human confirmation (global review flag + per-row verification). The
    // legacy parsed-row path stays unchanged for callers without corrections.
    const useReviewed = Array.isArray(overrides.rows)
    if (useReviewed) {
      if (overrides.reviewed !== true) {
        throw unprocessable('REVIEW_CONFIRMATION_REQUIRED', 'Confirm that you reviewed the corrected OCR rows before creating a draft', { scanId: scan.scan_id })
      }
      const rowsInput = overrides.rows ?? []
      if (rowsInput.length === 0) {
        throw unprocessable('SCAN_NOT_PARSED', 'The scan has no rows to create a draft from', { scanId: scan.scan_id })
      }
      const unconfirmed = rowsInput
        .map((row, index) => ({ row, rowNo: typeof row.rowNo === 'number' ? row.rowNo : index + 1 }))
        .filter(({ row }) => row.confirmed !== true)
        .map(({ rowNo }) => rowNo)
      if (unconfirmed.length > 0) {
        throw unprocessable('REVIEW_ROWS_UNCONFIRMED', 'Confirm the verified fields for every reviewed row before creating the draft', { scanId: scan.scan_id, rowNos: unconfirmed })
      }
    }

    // --- supplier resolution (explicit override > parsed supplier > guess) ---
    let supplier: { id: string; code: string; name: string; active: number } | undefined
    if (overrides.supplierId) {
      supplier = db.prepare('SELECT id, code, name, active FROM suppliers WHERE id = ? AND store_id = ?').get(overrides.supplierId, storeId) as
        | { id: string; code: string; name: string; active: number }
        | undefined
      if (!supplier) throw badRequest('SUPPLIER_NOT_FOUND', 'Select a supplier recorded in the supplier master', { supplierId: overrides.supplierId })
      if (!supplier.active) throw conflict('SUPPLIER_ARCHIVED', `Supplier ${supplier.name} is archived. Reactivate it before receiving new purchases.`, { supplierId: supplier.id })
    } else {
      const names = [parsed.supplierName, scan.supplier_guess]
        .filter((n): n is string => typeof n === 'string' && n.trim() !== '')
        .map((n) => normalizeProductText(n))
      const all = db.prepare('SELECT id, code, name, active FROM suppliers WHERE store_id = ?').all(storeId) as unknown as Array<{ id: string; code: string; name: string; active: number }>
      const matches: typeof all = []
      for (const n of names) {
        for (const s of all) {
          if ((normalizeProductText(s.name) === n || normalizeProductText(s.code) === n) && !matches.some((m) => m.id === s.id)) matches.push(s)
        }
      }
      if (matches.length === 0) {
        throw unprocessable('SUPPLIER_UNMATCHED', 'The supplier named in the scan is not in the supplier master; choose a supplier to create the draft', {
          scanId: scan.scan_id,
          supplierName: parsed.supplierName ?? scan.supplier_guess ?? null,
          hint: 'Pass supplierId to create-draft after mapping the supplier.',
        })
      }
      if (matches.length > 1) {
        throw conflict('SUPPLIER_AMBIGUOUS', 'The scan supplier matches more than one supplier; choose supplierId explicitly', {
          scanId: scan.scan_id,
          candidates: matches.map((m) => ({ id: m.id, code: m.code, name: m.name })),
        })
      }
      supplier = matches[0]
      if (!supplier.active) {
        throw conflict('SUPPLIER_ARCHIVED', `Supplier ${supplier.name} is archived. Reactivate it before receiving new purchases.`, { supplierId: supplier.id })
      }
    }

    // --- header ---
    const invoiceNo = overrides.invoiceNo?.trim() || parsed.invoiceNo
    if (!invoiceNo) throw unprocessable('SCAN_HEADER_INCOMPLETE', 'Invoice number could not be read from the scan; supply invoiceNo to create the draft', { scanId: scan.scan_id, missing: ['invoiceNo'] })
    const invoiceDate = overrides.invoiceDate ? parseDateFlexible(overrides.invoiceDate) : parsed.invoiceDate
    if (!invoiceDate) {
      throw unprocessable('SCAN_HEADER_INCOMPLETE', 'Invoice date could not be read from the scan; supply invoiceDate (YYYY-MM-DD) to create the draft', {
        scanId: scan.scan_id,
        missing: ['invoiceDate'],
      })
    }
    const declaredTotalPaise = overrides.declaredTotalPaise !== undefined ? overrides.declaredTotalPaise : parsed.declaredTotalPaise

    // --- rows -> draft lines (reviewed overrides or parsed rows through mappings) ---
    const parsedByRowNo = new Map(parsed.rows.map((row) => [row.rowNo, row]))
    const sourceRows = reviewSourceRows(parsed, overrides.rows)
    const mapping = resolveReviewRows(db, storeId, supplier.id, sourceRows, businessDate(ctx))
    const mappingIssues: ValidationIssue[] = mapping.issues
    const mappedRows: Array<Record<string, unknown>> = []
    if (useReviewed) {
      const unresolved = mapping.rows.filter((row) => !row.productId)
      if (unresolved.length > 0) {
        throw unprocessable('REVIEW_ROWS_UNRESOLVED', 'Choose a catalogue product for every unresolved OCR row before creating the draft', {
          scanId: scan.scan_id,
          rows: unresolved.map((row) => ({ rowNo: row.source.rowNo, productText: row.source.productText, outcome: row.outcome })),
        })
      }
    }
    const lines: PurchaseLineInput[] = mapping.rows.map((resolved) => {
      const row = resolved.source
      const qtyUnits = row.qtyUnits ?? 0
      const freeUnits = row.freeUnits ?? 0
      const original = parsedByRowNo.get(row.rowNo)
      mappedRows.push({
        rowNo: row.rowNo,
        productText: row.productText,
        outcome: resolved.outcome,
        productId: resolved.productId,
        productName: resolved.productName,
        skuCode: resolved.skuCode,
        unitCode: resolved.unitCode,
        matchedBy: resolved.matchedBy,
        candidates: resolved.candidates,
        batchNo: row.batchNo,
        expiryDate: row.expiryDate,
        qtyUnits: row.qtyUnits,
        freeUnits: row.freeUnits,
        ptrPaise: row.ptrPaise,
        mrpPaise: row.mrpPaise,
        sourceLineTotalPaise: row.sourceLineTotalPaise,
        computedLineTotalPaise: resolved.computedLineTotalPaise,
        confirmed: row.confirmed,
      })
      return {
        productId: resolved.productId,
        productNameText: row.productText || resolved.productName || '',
        batchNo: row.batchNo,
        expiryDate: row.expiryDate,
        expiryPrecision: row.expiryPrecision,
        qtyUnits,
        freeUnits,
        // `acceptedUnits` counts accepted paid units; free units are added to
        // accepted stock separately (`acceptedBase + freeBase`) at posting.
        acceptedUnits: row.acceptedUnits === null ? qtyUnits : row.acceptedUnits,
        rejectedUnits: row.rejectedUnits,
        shortUnits: row.shortUnits,
        unitCode: resolved.unitCode ?? undefined,
        ptrPaise: row.ptrPaise ?? 0,
        mrpPaise: row.mrpPaise ?? 0,
        discountPaise: row.discountPaise,
        taxRateBp: row.taxRateBp ?? undefined,
        hsn: row.hsn ?? undefined,
        sourceRowJson: {
          rowNo: row.rowNo,
          outcome: resolved.outcome,
          matchedBy: resolved.matchedBy,
          candidates: resolved.candidates,
          sourceLineTotalPaise: row.sourceLineTotalPaise,
          reviewed: useReviewed,
          confirmed: row.confirmed,
          evidence: original?.evidence,
          source: original?.source,
        },
      }
    })

    const draftInput: PurchaseDraftInput = {
      supplierId: supplier.id,
      invoiceNo,
      invoiceDate,
      paymentMode: overrides.paymentMode ?? 'credit',
      declaredTotalPaise: declaredTotalPaise ?? null,
      shippingPaise: overrides.shippingPaise ?? 0,
      roundoffPaise: overrides.roundoffPaise ?? 0,
      notes: `Created from OCR scan ${scan.scan_id}`,
      source: scan.source_channel === 'usb' ? 'usb' : 'android_ocr',
      sourceScanId: scan.scan_id,
      sourceFilename: `scan-${scan.scan_id}`,
      sourceFingerprint: useReviewed ? ocrReviewedFingerprint(invoiceNo, invoiceDate, declaredTotalPaise, mapping.rows) : ocrSourceFingerprint(parsed),
      lines,
    }
    // Normal purchase draft creation: applies the same validation, pack
    // conversion, totalling and audit as manual entry.
    const detail = createPurchaseDraft(ctx, draftInput) as {
      purchase: { id: string }
      validation?: { valid: boolean; errors: ValidationIssue[]; warnings: ValidationIssue[] }
    }
    // A reviewed OCR draft must be valid before it is created: a reviewer's
    // explicit confirmation cannot silently create a draft with blocking
    // purchase errors (mismatched totals, bad expiry, missing batch, etc.).
    // Throwing here rolls back the whole draft transaction; the client keeps
    // its edited rows and can correct the flagged cells.
    if (useReviewed && detail.validation && detail.validation.valid !== true) {
      throw unprocessable('SCAN_REVIEW_INVALID', 'The reviewed rows still have purchase validation errors; correct them and review again', {
        scanId: scan.scan_id,
        errors: detail.validation.errors,
        warnings: detail.validation.warnings,
      })
    }
    const purchaseId = detail.purchase.id
    db.prepare(
      "UPDATE ocr_scans SET status = 'draft_created', draft_purchase_id = ?, supplier_guess = ?, updated_at = ? WHERE id = ? AND store_id = ?",
    ).run(purchaseId, supplier.name, nowIso, scan.id, storeId)
    if (useReviewed) {
      // Preserve the verified rows + provenance beside the OCR blocks. The
      // review snapshot is exposed on scan detail/read and never alters the
      // parsed evidence used for dedupe.
      const payload = fromJson<Record<string, unknown> | null>(scan.payload_json, null) ?? {}
      payload.review = {
        reviewedAt: nowIso,
        reviewedBy: ctx.actor.userId,
        confirmed: true,
        rows: mapping.rows.map((row) => ({
          rowNo: row.source.rowNo,
          productId: row.productId,
          productName: row.productName,
          unitCode: row.unitCode,
          outcome: row.outcome,
          batchNo: row.source.batchNo,
          expiryDate: row.source.expiryDate,
          qtyUnits: row.source.qtyUnits,
          freeUnits: row.source.freeUnits,
          ptrPaise: row.source.ptrPaise,
          mrpPaise: row.source.mrpPaise,
          taxRateBp: row.source.taxRateBp,
          hsn: row.source.hsn,
          discountPaise: row.source.discountPaise,
          sourceLineTotalPaise: row.source.sourceLineTotalPaise,
          computedLineTotalPaise: row.computedLineTotalPaise,
          confirmed: row.source.confirmed,
        })),
      }
      db.prepare('UPDATE ocr_scans SET payload_json = ? WHERE id = ? AND store_id = ?').run(toJson(payload), scan.id, storeId)
    }
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'ocr.scan.draft_created',
      entityType: 'ocr_scan',
      entityId: scan.id,
      after: { scanId: scan.scan_id, purchaseId, supplierId: supplier.id, mappedRows: mappedRows.length, mappingIssues: mappingIssues.map((i) => i.code), reviewed: useReviewed },
      now,
    })
    const updated = db.prepare('SELECT * FROM ocr_scans WHERE id = ?').get(scan.id) as unknown as OcrScanRow
    return {
      scan: publicScanSummary(updated, parsed, fromJson<ValidationIssue[]>(updated.issues_json, []), false),
      purchase: detail,
      mapping: { rows: mappedRows, issues: mappingIssues },
    }
  })
}
