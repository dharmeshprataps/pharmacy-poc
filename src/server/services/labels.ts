/**
 * INV-07 local SKU/lot label generation, print/reprint and scan resolution.
 *
 * No migration: label history is stored in the append-only `audit_events`
 * (`inventory.label.printed|reprinted|resolved`), keyed by a generated job id;
 * labels are rendered on demand from authoritative product/lot rows and never
 * mutate stock, prices or manufacturer barcodes. No network/service is used:
 * QR modules come from the bundled `qrcode` package and Code 39 bars are
 * encoded in `src/shared/labels.ts`; both render as inline SVG in a
 * self-contained HTML sheet that the browser prints locally.
 *
 * Safety:
 *  - internal label codes are namespaced separately from `products.barcode`
 *    (manufacturer identity is never overwritten or encoded);
 *  - a SKU label resolves to a product with `requiresLotConfirmation: true` and
 *    a lot candidate list; it never auto-selects a lot;
 *  - a lot label resolves to the exact canonical lot id, still with
 *    `physicalPackVerificationRequired: true` for the human-readable batch/
 *    expiry/MRP text on the pack;
 *  - malformed/unknown/foreign-store codes return safe errors with no product
 *    or lot data and no substitution.
 */
import { createHash } from 'node:crypto'
import QRCode from 'qrcode'
import type { Db } from '../db'
import { newId, withImmediate } from '../db'
import type { ServiceContext } from '../context'
import { assertPermission, businessDate } from '../context'
import { AppError, badRequest, conflict } from '../../shared/errors'
import { writeAudit } from '../audit'
import { activeRecallForBatch, getProduct, stockStateBalance, type LotRow, type ProductRow } from './inventory-core'
import {
  LABEL_TEMPLATES,
  LOT_SHORT_PREFIX,
  MAX_LABEL_COPIES,
  MAX_LABEL_ITEMS,
  MAX_TOTAL_LABELS,
  SHORT_TOKEN_LENGTH,
  SKU_SHORT_PREFIX,
  computeSheetLayout,
  escapeHtml,
  findLabelTemplate,
  formatLabelMoney,
  isLabelSheet,
  labelExpiryText,
  lotCanonicalLabelCode,
  parseLabelCode,
  renderCode39Svg,
  skuCanonicalLabelCode,
  type LabelKind,
  type LabelSelectionItem,
  type LabelSheet,
  type LabelTemplate,
  type LabelSymbology,
  type SheetLayout,
} from '../../shared/labels'

const PRINT_PERMISSION = 'inventory.label.print' as const
const READ_PERMISSION = 'inventory.read' as const
const HISTORY_LIMIT_DEFAULT = 20
const HISTORY_LIMIT_MAX = 50
const PRINT_ACTIONS = ['inventory.label.printed', 'inventory.label.reprinted'] as const

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface LabelItemInput {
  kind?: string
  productId?: string | null
  lotId?: string | null
  copies?: number
}

export interface LabelSelectionInput {
  templateId?: string
  sheet?: string
  items?: LabelItemInput[]
}

export interface LabelPrintInput extends LabelSelectionInput {
  reprint?: boolean
  reason?: string | null
  reprintOf?: string | null
}

export interface LabelProductView {
  id: string
  skuCode: string
  name: string
  strength: string | null
  dosageForm: string | null
  packLabel: string
  packSizeBase: number
  baseUnitLabel: string
  rack: string
  manufacturerBarcodeRetained: boolean
}

export interface LabelLotView {
  id: string
  lotId: string
  productId: string
  batchNo: string
  expiryDate: string
  expiryPrecision: string
  mrpPaise: number
  rackDisplay: string
  saleableBase: number
  totalBase: number
  expired: boolean
  recallActive: boolean
}

export interface LabelWarning {
  code: string
  message: string
  productId?: string
  lotId?: string
}

export interface LabelInstance {
  index: number
  kind: LabelKind
  templateId: string
  product: LabelProductView
  lot: LabelLotView | null
  /** Encoded symbol content: canonical URI for QR; short token for Code 39. */
  payload: string
  /** Human-readable deterministic short internal code (PSKU-/PLOT-). */
  shortCode: string
  /** Short internal reference printed as `SKU-…` / `LOT-…`. */
  labelRef: string
}

export interface LabelSelectionSummary {
  templateId: string
  templateName: string
  kind: LabelKind
  symbology: LabelSymbology
  sheet: LabelSheet
  itemCount: number
  labelCount: number
  layout: SheetLayout
  items: Array<{
    kind: LabelKind
    productId: string
    lotId: string | null
    copies: number
    skuCode: string
    productName: string
    batchNo: string | null
    expiryDate: string | null
    mrpPaise: number | null
    rack: string
  }>
}

export interface LabelPreviewResult {
  html: string
  summary: LabelSelectionSummary
  warnings: LabelWarning[]
}

export interface LabelPrintResult extends LabelPreviewResult {
  jobId: string
  reprint: boolean
  reprintOf: string | null
}

export interface LabelHistoryItem {
  jobId: string
  templateId: string
  templateName: string
  kind: LabelKind | null
  symbology: LabelSymbology | null
  sheet: LabelSheet
  labelCount: number
  itemCount: number
  items: Array<{ kind: LabelKind; productId: string; lotId: string | null; copies: number; skuCode?: string; productName?: string; batchNo?: string | null; expiryDate?: string | null; rack?: string }>
  reprint: boolean
  reprintOf: string | null
  reason: string | null
  actorUserId: string | null
  actorName: string | null
  createdAt: string
}

export interface LabelResolvedLot {
  id: string
  lotId: string
  productId: string
  batchNo: string
  expiryDate: string
  expiryPrecision: string
  mrpPaise: number
  rackDisplay: string
  saleableBase: number
  totalBase: number
  expired: boolean
  recallActive: boolean
}

export interface LabelResolution {
  ok: true
  level: LabelKind
  code: { raw: string; format: 'qr-canonical' | 'code39-token' }
  requiresLotConfirmation: boolean
  physicalPackVerificationRequired: true
  product: LabelProductView
  /** Null for a SKU-level label: the caller must confirm the physical pack/lot and choose a lot. */
  lot: LabelResolvedLot | null
  /** Candidate lots for a SKU-level code (FEFO order); empty for a lot-level code. */
  candidateLots: LabelResolvedLot[]
  warnings: LabelWarning[]
  message: string
}

// ---------------------------------------------------------------------------
// Deterministic internal code tokens (no mapping table / no migration)
// ---------------------------------------------------------------------------

/**
 * Short internal token derived from the canonical id: first 12 hex chars of
 * sha256(storeId:kind:id). The store id is part of the digest so a token from
 * another store never resolves here; `PSKU-` / `PLOT-` namespaces are distinct
 * from any manufacturer barcode. Collisions are detected and surfaced — never
 * silently resolved to one of the candidates.
 */
function shortToken(storeId: string, kind: LabelKind, canonicalId: string): string {
  return createHash('sha256').update(`${storeId}:${kind}:${canonicalId}`).digest('hex').slice(0, SHORT_TOKEN_LENGTH).toUpperCase()
}

function shortCodeFor(storeId: string, kind: LabelKind, canonicalId: string): string {
  return `${kind === 'sku' ? SKU_SHORT_PREFIX : LOT_SHORT_PREFIX}${shortToken(storeId, kind, canonicalId)}`
}

function labelRefFor(shortCode: string): string {
  return shortCode.replace(/^P/, '')
}

function tokenIndex(db: Db, storeId: string, kind: LabelKind): Map<string, string[]> {
  const map = new Map<string, string[]>()
  const ids = kind === 'sku'
    ? (db.prepare('SELECT id FROM products WHERE store_id = ?').all(storeId) as Array<{ id: string }>)
    : (db.prepare('SELECT id FROM lots WHERE store_id = ?').all(storeId) as Array<{ id: string }>)
  for (const row of ids) {
    const token = shortToken(storeId, kind, row.id)
    const list = map.get(token) ?? []
    list.push(row.id)
    map.set(token, list)
  }
  return map
}

function assertNoTokenCollision(db: Db, storeId: string, kind: LabelKind, canonicalId: string): void {
  const matches = tokenIndex(db, storeId, kind).get(shortToken(storeId, kind, canonicalId)) ?? []
  if (matches.length > 1) {
    throw conflict('LABEL_CODE_COLLISION', 'The short internal label token for this record collides with another record in this store; use the QR label template or contact support', {
      kind,
      canonicalId,
      token: shortToken(storeId, kind, canonicalId),
      matches,
    })
  }
}

// ---------------------------------------------------------------------------
// Loading / validation / view mapping
// ---------------------------------------------------------------------------

interface ProductRowFull extends ProductRow {
  barcode: string | null
}

function productView(row: ProductRow): LabelProductView {
  return {
    id: row.id,
    skuCode: row.sku_code,
    name: row.name,
    strength: row.strength,
    dosageForm: row.dosage_form,
    packLabel: row.pack_label,
    packSizeBase: row.pack_size_base,
    baseUnitLabel: row.base_unit_label,
    rack: row.default_rack?.trim() || 'Unassigned',
    manufacturerBarcodeRetained: Boolean((row as ProductRowFull).barcode),
  }
}

function loadProduct(db: Db, storeId: string, productId: string): ProductRow {
  const row = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(productId, storeId) as ProductRow | undefined
  if (!row) throw new AppError(404, 'LABEL_PRODUCT_NOT_FOUND', 'The product for this label was not found in this store', { productId })
  return row
}

function loadLot(db: Db, storeId: string, lotId: string): { lot: LotRow; product: ProductRow } {
  const lot = db.prepare('SELECT * FROM lots WHERE id = ? AND store_id = ?').get(lotId, storeId) as LotRow | undefined
  if (!lot) throw new AppError(404, 'LABEL_LOT_NOT_FOUND', 'The lot for this label was not found in this store', { lotId })
  const product = getProduct(db, storeId, lot.product_id)
  return { lot, product }
}

function lotView(db: Db, storeId: string, lot: LotRow, product: ProductRow, bd: string): LabelLotView {
  const saleableBase = stockStateBalance(db, lot.id, 'saleable')
  const totalRow = db.prepare('SELECT COALESCE(SUM(qty_delta), 0) AS q FROM stock_movements WHERE lot_id = ?').get(lot.id) as { q: number }
  return {
    id: lot.id,
    lotId: lot.id,
    productId: product.id,
    batchNo: lot.batch_no,
    expiryDate: lot.expiry_date,
    expiryPrecision: lot.expiry_precision ?? 'day',
    mrpPaise: Number(lot.mrp_paise),
    rackDisplay: lot.rack?.trim() || product.default_rack?.trim() || 'Unassigned',
    saleableBase,
    totalBase: Number(totalRow.q ?? 0),
    expired: lot.expiry_date < bd,
    recallActive: Boolean(activeRecallForBatch(db, storeId, product.id, lot.batch_no)),
  }
}

function lotWarnings(lot: LabelLotView, product: LabelProductView): LabelWarning[] {
  const warnings: LabelWarning[] = []
  if (lot.expired) warnings.push({ code: 'LOT_EXPIRED', message: `Lot ${lot.batchNo} is past its expiry date (${lot.expiryDate}); verify before labelling saleable stock`, productId: product.id, lotId: lot.id })
  if (lot.recallActive) warnings.push({ code: 'LOT_RECALLED', message: `Batch ${lot.batchNo} is under an active recall; do not label as saleable without review`, productId: product.id, lotId: lot.id })
  if (lot.saleableBase <= 0) warnings.push({ code: 'LOT_ZERO_SALEABLE', message: `Lot ${lot.batchNo} has 0 saleable units (state may be quarantined/reserved/expired); the label describes the lot, not available stock`, productId: product.id, lotId: lot.id })
  return warnings
}

interface PreparedSelection {
  template: LabelTemplate
  sheet: LabelSheet
  instances: LabelInstance[]
  summary: LabelSelectionSummary
  warnings: LabelWarning[]
}

function normalizeSelection(db: Db, storeId: string, bd: string, input: LabelSelectionInput, opts: { forReprint?: boolean } = {}): PreparedSelection {
  const template = findLabelTemplate(String(input.templateId ?? ''))
  if (!template) {
    throw badRequest('UNKNOWN_LABEL_TEMPLATE', 'Choose a valid label template (see GET /api/labels/templates)', { templateId: input.templateId ?? null, templates: LABEL_TEMPLATES.map((t) => t.id) })
  }
  if (!isLabelSheet(input.sheet)) {
    throw badRequest('INVALID_LABEL_SHEET', 'Sheet must be "single" (one label per page/roll) or "a4" (grid on an A4 sheet)', { sheet: input.sheet ?? null })
  }
  const sheet = input.sheet
  const items = Array.isArray(input.items) ? input.items : []
  if (items.length === 0) throw badRequest('LABEL_SELECTION_EMPTY', 'Select at least one product or lot to label', { templateId: template.id })
  if (items.length > MAX_LABEL_ITEMS) throw badRequest('LABEL_SELECTION_LIMIT', `A label batch may contain at most ${MAX_LABEL_ITEMS} selected items`, { itemCount: items.length, maxItems: MAX_LABEL_ITEMS })
  let labelCount = 0
  const seen = new Set<string>()
  const instances: LabelInstance[] = []
  const summaryItems: LabelSelectionSummary['items'] = []
  const warnings: LabelWarning[] = []
  const warningSeen = new Set<string>()
  let index = 0

  for (const raw of items) {
    const kind = String(raw.kind ?? '')
    if (kind !== 'sku' && kind !== 'lot') throw badRequest('INVALID_LABEL_ITEM', 'Each label item must have kind "sku" or "lot"', { item: raw })
    if (kind !== template.kind) {
      throw badRequest('LABEL_ITEM_KIND_MISMATCH', `Template ${template.id} prints ${template.kind === 'sku' ? 'product/SKU' : 'batch/lot'} labels; a ${kind} item was supplied`, {
        templateId: template.id,
        templateKind: template.kind,
        itemKind: kind,
      })
    }
    const copies = raw.copies
    if (!Number.isInteger(copies) || (copies as number) < 1 || (copies as number) > MAX_LABEL_COPIES) {
      throw badRequest('INVALID_LABEL_COPIES', `Copies per item must be a whole number between 1 and ${MAX_LABEL_COPIES}`, { copies: copies ?? null, maxCopies: MAX_LABEL_COPIES })
    }
    labelCount += copies as number
    let product: ProductRow
    let lot: LotRow | null = null
    let key: string
    if (kind === 'sku') {
      const productId = String(raw.productId ?? '').trim()
      if (!productId) throw badRequest('INVALID_LABEL_ITEM', 'A SKU label item requires productId', { item: raw })
      key = `sku:${productId}`
      product = loadProduct(db, storeId, productId)
      if (product.status !== 'active') {
        throw conflict('PRODUCT_ARCHIVED', 'Archived medicines cannot receive new SKU shelf labels; reactivate the product first', { productId, skuCode: product.sku_code })
      }
    } else {
      const lotId = String(raw.lotId ?? '').trim()
      if (!lotId) throw badRequest('INVALID_LABEL_ITEM', 'A lot label item requires lotId', { item: raw })
      key = `lot:${lotId}`
      const loaded = loadLot(db, storeId, lotId)
      lot = loaded.lot
      product = loaded.product
    }
    if (seen.has(key)) {
      throw badRequest('DUPLICATE_LABEL_ITEM', 'Each product/lot may appear only once in a label batch; change its copies instead', { item: key })
    }
    seen.add(key)
    assertNoTokenCollision(db, storeId, kind, kind === 'sku' ? product.id : lot!.id)
    if (product.status !== 'active' && kind === 'lot') {
      const w = { code: 'PRODUCT_ARCHIVED', message: `Product ${product.sku_code} is archived; this lot label is for identification/reconciliation only`, productId: product.id, lotId: lot!.id }
      if (!warningSeen.has(w.code + w.lotId)) {
        warningSeen.add(w.code + w.lotId)
        warnings.push(w)
      }
    }
    const productLabel = productView(product)
    const lotLabel = lot ? lotView(db, storeId, lot, product, bd) : null
    if (lot && lotLabel) {
      for (const w of lotWarnings(lotLabel, productLabel)) {
        if (warningSeen.has(w.code + (w.lotId ?? ''))) continue
        warningSeen.add(w.code + (w.lotId ?? ''))
        warnings.push(w)
      }
    }
    if (labelCount > MAX_TOTAL_LABELS) {
      throw badRequest('LABEL_COUNT_LIMIT', `A label batch may contain at most ${MAX_TOTAL_LABELS} labels (selected copies sum); reduce copies or selection`, { labelCount, maxLabels: MAX_TOTAL_LABELS })
    }
    const canonicalId = kind === 'sku' ? product.id : lot!.id
    const shortCode = shortCodeFor(storeId, kind, canonicalId)
    const payload = template.symbology === 'qr'
      ? (kind === 'sku' ? skuCanonicalLabelCode(product.id) : lotCanonicalLabelCode(lot!.id))
      : shortCode
    for (let c = 0; c < (copies as number); c++) {
      instances.push({ index: index++, kind, templateId: template.id, product: productLabel, lot: lotLabel, payload, shortCode, labelRef: labelRefFor(shortCode) })
    }
    summaryItems.push({
      kind,
      productId: product.id,
      lotId: lot?.id ?? null,
      copies: copies as number,
      skuCode: product.sku_code,
      productName: product.name,
      batchNo: lot?.batch_no ?? null,
      expiryDate: lot?.expiry_date ?? null,
      mrpPaise: lot ? Number(lot.mrp_paise) : null,
      rack: lot ? lotLabel!.rackDisplay : productLabel.rack,
    })
  }
  if (labelCount === 0) throw badRequest('LABEL_SELECTION_EMPTY', 'Select at least one product or lot to label')
  const layout = computeSheetLayout(template, sheet, labelCount)
  return {
    template,
    sheet,
    instances,
    warnings,
    summary: {
      templateId: template.id,
      templateName: template.name,
      kind: template.kind,
      symbology: template.symbology,
      sheet,
      itemCount: summaryItems.length,
      labelCount,
      layout,
      items: summaryItems,
    },
  }
}

// ---------------------------------------------------------------------------
// Rendering (QR + Code 39 + self-contained printable HTML)
// ---------------------------------------------------------------------------

const VISUALS: Record<string, { nameSize: number; lineSize: number; codeSize: number; barcodeWidth: number; barcodeHeight: number }> = {
  'sku-qr-50x25': { nameSize: 2.45, lineSize: 2.0, codeSize: 12.5, barcodeWidth: 0, barcodeHeight: 0 },
  'sku-code39-70x30': { nameSize: 2.8, lineSize: 2.25, codeSize: 0, barcodeWidth: 33, barcodeHeight: 11.5 },
  'lot-qr-50x35': { nameSize: 2.25, lineSize: 1.9, codeSize: 14.5, barcodeWidth: 0, barcodeHeight: 0 },
  'lot-code39-100x50': { nameSize: 3.5, lineSize: 2.7, codeSize: 0, barcodeWidth: 49, barcodeHeight: 16 },
}

function renderQrSvg(payload: string): string {
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' })
  const size = qr.modules.size
  const data = qr.modules.data
  let path = ''
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (data[y * size + x]) path += `M${x} ${y}h1v1h-1z`
    }
  }
  return (
    `<svg class="label-qr" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR label code ${escapeHtml(payload)}">` +
    `<rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`
  )
}

function renderLabelHtml(instance: LabelInstance, template: LabelTemplate, visual: (typeof VISUALS)[string], meta: { reprint: boolean; reprintReason?: string | null; preview: boolean }): string {
  const { product, lot } = instance
  const isLot = instance.kind === 'lot'
  const symbolSvg = template.symbology === 'qr'
    ? renderQrSvg(instance.payload)
    : renderCode39Svg(instance.payload, { heightMm: visual.barcodeHeight, className: 'label-barcode' })
  const codeBlock = template.symbology === 'qr'
    ? `<div class="label-code label-code-qr">${symbolSvg}<div class="label-symbology">SCAN QR</div></div>`
    : `<div class="label-code label-code-barcode" style="width:${visual.barcodeWidth}mm"><div class="label-codewrap">${symbolSvg}</div><div class="label-symbology">CODE 39 · ${escapeHtml(instance.payload)}</div></div>`
  const fields = isLot && lot
    ? `<div class="label-field"><span>BATCH</span><strong>${escapeHtml(lot.batchNo)}</strong></div>` +
      `<div class="label-field"><span>EXP</span><strong>${escapeHtml(labelExpiryText(lot.expiryDate, lot.expiryPrecision))}</strong></div>` +
      `<div class="label-field"><span>MRP</span><strong>${escapeHtml(formatLabelMoney(lot.mrpPaise))}</strong></div>` +
      `<div class="label-field"><span>SKU</span><strong>${escapeHtml(product.skuCode)}</strong></div>` +
      `<div class="label-field"><span>RACK</span><strong>${escapeHtml(lot.rackDisplay)}</strong></div>`
    : `<div class="label-field"><span>SKU</span><strong>${escapeHtml(product.skuCode)}</strong></div>` +
      `<div class="label-field"><span>PACK</span><strong>${escapeHtml(product.packLabel)}</strong></div>` +
      `<div class="label-field"><span>RACK</span><strong>${escapeHtml(product.rack)}</strong></div>`
  const strengthLine = [product.strength, product.dosageForm].filter(Boolean).join(' · ')
  const footText = isLot ? 'Verify BATCH + EXP on physical pack' : 'Product-level · confirm pack + lot'
  const reprintBadge = meta.reprint ? `<span class="label-reprint">REPRINT</span>` : ''
  return (
    `<div class="label tpl-${escapeHtml(template.id)}" data-label-kind="${instance.kind}" data-label-payload="${escapeHtml(instance.payload)}" ` +
    `data-label-ref="${escapeHtml(instance.shortCode)}" data-label-product="${escapeHtml(product.id)}" data-label-lot="${escapeHtml(lot?.id ?? '')}" ` +
    `style="--name-size:${visual.nameSize}mm;--line-size:${visual.lineSize}mm;--code-size:${visual.codeSize}mm">` +
    `<div class="label-head"><div class="label-title"><div class="label-name">${escapeHtml(product.name)}</div>` +
    (strengthLine ? `<div class="label-strength">${escapeHtml(strengthLine)}</div>` : '') +
    `</div><div class="label-head-right"><div class="label-ref">${escapeHtml(instance.labelRef)}</div>${reprintBadge}</div></div>` +
    `<div class="label-body"><div class="label-fields">${fields}</div>${codeBlock}</div>` +
    `<div class="label-foot"><span>${escapeHtml(footText)}</span><span>${escapeHtml(template.symbology === 'qr' ? 'QR · canonical ID' : 'Code 39 · internal token')}</span></div>` +
    `</div>`
  )
}

function renderLabelDocument(selection: PreparedSelection, meta: { jobId?: string | null; reprint?: boolean; reprintReason?: string | null; preview?: boolean }): string {
  const { template, sheet, summary } = selection
  const layout = summary.layout
  const visual = VISUALS[template.id] ?? VISUALS['sku-qr-50x25']
  const labels = selection.instances
  const pages: LabelInstance[][] = []
  for (let i = 0; i < labels.length; i += layout.labelsPerPage) pages.push(labels.slice(i, i + layout.labelsPerPage))
  const pageRule = sheet === 'single'
    ? `@page { size: ${template.widthMm}mm ${template.heightMm}mm; margin: 0; }`
    : `@page { size: A4; margin: ${layout.marginMm}mm; }`
  const pageCss = sheet === 'single'
    ? `.sheet-page { width:${template.widthMm}mm; height:${template.heightMm}mm; padding:0; display:grid; grid-template-columns:${template.widthMm}mm; grid-auto-rows:${template.heightMm}mm; gap:0; align-content:start; page-break-after:always; }`
    : `.sheet-page { width:${layout.pageWidthMm}mm; min-height:${layout.pageHeightMm - layout.marginMm * 2}mm; padding:${layout.marginMm}mm; display:grid; grid-template-columns:repeat(${layout.columns}, ${template.widthMm}mm); grid-auto-rows:${template.heightMm}mm; gap:${layout.gapMm}mm; align-content:start; page-break-after:always; }`
  const css = `
${pageRule}
* { box-sizing: border-box; }
html, body { margin:0; padding:0; background:#fff; color:#000; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; }
body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
@media screen { body { background:#eef0ec; padding:8px; } .sheet-page { margin:0 auto 10px; background:#fff; box-shadow:0 1px 5px rgba(0,0,0,.18); } }
@media print { body { background:#fff; padding:0; } .sheet-page { margin:0; box-shadow:none; } .sheet-page:last-child { page-break-after:auto; } }
.sheet-page { ${pageCss.slice(pageCss.indexOf('{') + 1, pageCss.lastIndexOf('}'))} overflow:hidden; }
.label { width:${template.widthMm}mm; height:${template.heightMm}mm; border:0.28mm solid #000; border-radius:0.7mm; padding:1.05mm 1.35mm; background:#fff; display:flex; flex-direction:column; justify-content:space-between; overflow:hidden; break-inside:avoid; page-break-inside:avoid; }
.label-head { display:flex; justify-content:space-between; align-items:flex-start; gap:1.2mm; }
.label-title { min-width:0; flex:1; }
.label-name { font-size:var(--name-size); font-weight:800; line-height:1.05; overflow-wrap:anywhere; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; }
.label-strength { font-size:calc(var(--line-size) * 0.84); line-height:1.12; margin-top:0.2mm; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.label-head-right { flex:0 0 auto; display:flex; flex-direction:column; align-items:flex-end; gap:0.3mm; }
.label-ref { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size:calc(var(--line-size) * 0.92); font-weight:800; letter-spacing:0.02em; white-space:nowrap; }
.label-reprint { font-size:1.6mm; font-weight:800; letter-spacing:0.08em; border:0.25mm solid #000; padding:0.1mm 0.5mm; line-height:1.1; }
.label-body { display:flex; gap:1.2mm; align-items:center; justify-content:space-between; flex:1; min-height:0; padding:0.35mm 0; }
.label-fields { display:flex; flex-direction:column; gap:0.42mm; min-width:0; flex:1 1 auto; }
.label-field { display:flex; align-items:baseline; gap:0.75mm; font-size:var(--line-size); line-height:1.1; white-space:nowrap; overflow:hidden; }
.label-field span { font-size:calc(var(--line-size) * 0.68); letter-spacing:0.04em; font-weight:700; flex:0 0 auto; }
.label-field strong { font-weight:800; overflow:hidden; text-overflow:ellipsis; }
.label-code { flex:0 0 auto; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:0.35mm; min-width:0; }
.label-code-qr { width:var(--code-size); }
.label-qr { width:var(--code-size); height:var(--code-size); display:block; }
.label-code-barcode { display:flex; flex-direction:column; justify-content:center; }
.label-barcode { width:100%; height:auto; display:block; }
.label-symbology { font-size:calc(var(--line-size) * 0.62); letter-spacing:0.04em; color:#111; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
.label-code-barcode .label-symbology { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.label-foot { border-top:0.18mm solid #666; padding-top:0.4mm; display:flex; justify-content:space-between; gap:1mm; font-size:calc(var(--line-size) * 0.66); line-height:1.1; white-space:nowrap; overflow:hidden; }
.label-foot span:last-child { font-family:ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.reprint-note { font-size:2.4mm; font-family:ui-monospace,monospace; padding:2mm 3mm; background:#fff; border-bottom:0.3mm solid #000; max-width:${layout.pageWidthMm}mm; margin:0 auto 6px; }
`
  const reprintNote = meta.reprint
    ? `<div class="reprint-note">REPRINT · ${escapeHtml(meta.reprintReason ?? '')}</div>`
    : ''
  const bodyAttrs = [
    `data-template="${escapeHtml(template.id)}"`,
    `data-sheet="${escapeHtml(sheet)}"`,
    `data-label-count="${labels.length}"`,
    `data-page-count="${layout.pageCount}"`,
    meta.jobId ? `data-job-id="${escapeHtml(meta.jobId)}"` : 'data-preview="true"',
    meta.reprint ? 'data-reprint="true"' : '',
  ].filter(Boolean).join(' ')
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${escapeHtml(template.name)} · ${labels.length} label(s)</title><style>${css}</style></head>` +
    `<body ${bodyAttrs}>${reprintNote}${pages.map((page) => `<section class="sheet-page" data-page>${page.map((instance) => renderLabelHtml(instance, template, visual, { reprint: Boolean(meta.reprint), reprintReason: meta.reprintReason, preview: Boolean(meta.preview) })).join('')}</section>`).join('')}</body></html>`
  )
}

// ---------------------------------------------------------------------------
// Template list
// ---------------------------------------------------------------------------

export function listLabelTemplates(ctx: ServiceContext): {
  templates: LabelTemplate[]
  sheets: Array<{ id: LabelSheet; label: string; description: string }>
  limits: { maxItems: number; maxCopies: number; maxTotalLabels: number }
} {
  assertPermission(ctx, READ_PERMISSION)
  return {
    templates: LABEL_TEMPLATES.map((t) => ({ ...t })),
    sheets: [
      { id: 'single', label: 'Single labels / roll', description: 'One label per page at the template size (label printer or roll).' },
      { id: 'a4', label: 'A4 sheet grid', description: 'Repeated labels laid out on an A4 sheet with 6 mm margins and 2 mm gaps; print, then cut or use label stock.' },
    ],
    limits: { maxItems: MAX_LABEL_ITEMS, maxCopies: MAX_LABEL_COPIES, maxTotalLabels: MAX_TOTAL_LABELS },
  }
}

// ---------------------------------------------------------------------------
// Preview / print / reprint
// ---------------------------------------------------------------------------

function requireRead(ctx: ServiceContext): void {
  assertPermission(ctx, READ_PERMISSION)
}

export function previewLabels(ctx: ServiceContext, input: LabelSelectionInput): LabelPreviewResult {
  requireRead(ctx)
  const selection = normalizeSelection(ctx.db, ctx.actor.storeId, businessDate(ctx), input)
  return {
    html: renderLabelDocument(selection, { preview: true }),
    summary: selection.summary,
    warnings: selection.warnings,
  }
}

function requireReprintReason(value: unknown): string {
  const reason = typeof value === 'string' ? value.trim() : ''
  if (!reason) throw badRequest('REPRINT_REASON_REQUIRED', 'A reason is required to reprint labels (reprint is audited separately from the first print)', {})
  if (reason.length > 300) throw badRequest('VALIDATION_ERROR', 'Reprint reason must be at most 300 characters')
  return reason
}

function loadPrintJob(db: Db, storeId: string, jobId: string): { action: string; after: Record<string, any>; reason: string | null } | null {
  const row = db
    .prepare("SELECT action, after_json, reason FROM audit_events WHERE store_id = ? AND entity_type = 'label_batch' AND entity_id = ? AND action IN ('inventory.label.printed','inventory.label.reprinted') ORDER BY rowid ASC LIMIT 1")
    .get(storeId, jobId) as { action: string; after_json: string | null; reason: string | null } | undefined
  if (!row) return null
  let after: Record<string, any> = {}
  try {
    after = row.after_json ? JSON.parse(row.after_json) : {}
  } catch {
    after = {}
  }
  return { action: row.action, after, reason: row.reason }
}

function canonicalSelection(selection: { templateId: string; sheet: string; items: Array<{ kind: string; productId?: string | null; lotId?: string | null; copies: number }> }): string {
  // A lot item is identified by lotId only (the stored summary also carries its productId for display);
  // a SKU item is identified by productId. Copies are compared exactly. Order is irrelevant.
  const items = selection.items
    .map((item) => item.kind === 'lot'
      ? { kind: 'lot', lotId: item.lotId ?? null, copies: Number(item.copies) }
      : { kind: 'sku', productId: item.productId ?? null, copies: Number(item.copies) })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return JSON.stringify({ templateId: selection.templateId, sheet: selection.sheet, items })
}

/**
 * Create a printable label batch and audit it. A print is an audited render,
 * not a stock posting: no inventory/catalog row is written. If the audit insert
 * fails, the whole transaction rolls back and no label HTML is returned; the
 * identical request may be retried safely (no stock or label records exist to
 * duplicate — history rows are audit events only).
 */
export function printLabels(ctx: ServiceContext, input: LabelPrintInput): LabelPrintResult {
  assertPermission(ctx, PRINT_PERMISSION)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  return withImmediate(db, () => {
    const reprint = Boolean(input.reprint)
    const reprintOf = input.reprintOf ? String(input.reprintOf).trim() || null : null
    const reason = reprint ? requireReprintReason(input.reason) : input.reason ? String(input.reason).trim().slice(0, 300) || null : null
    let original: { action: string; after: Record<string, any>; reason: string | null } | null = null
    if (reprint && reprintOf) {
      original = loadPrintJob(db, storeId, reprintOf)
      if (!original) throw new AppError(404, 'LABEL_PRINT_NOT_FOUND', 'The label batch being reprinted was not found in this store', { reprintOf })
      const expected = original.after
      const requested = canonicalSelection({ templateId: String(input.templateId ?? ''), sheet: String(input.sheet ?? ''), items: (input.items ?? []).map((i) => ({ kind: String(i.kind ?? ''), productId: i.productId ?? null, lotId: i.lotId ?? null, copies: Number(i.copies) })) })
      const originalSelection = canonicalSelection({ templateId: String(expected.templateId ?? ''), sheet: String(expected.sheet ?? ''), items: expected.items ?? [] })
      if (requested !== originalSelection) {
        throw badRequest('REPRINT_SELECTION_MISMATCH', 'A reprint must use the same template, sheet and items/copies as the original label batch; load the original batch from history', { reprintOf })
      }
    }
    if (!reprint && reprintOf) throw badRequest('INVALID_LABEL_REPRINT', 'reprintOf can only be used with reprint: true')
    const selection = normalizeSelection(db, storeId, businessDate(ctx), input, { forReprint: reprint })
    const jobId = newId()
    const now = ctx.now()
    const action = reprint ? 'inventory.label.reprinted' : 'inventory.label.printed'
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action,
      entityType: 'label_batch',
      entityId: jobId,
      reason: reprint ? reason : null,
      after: {
        jobId,
        templateId: selection.template.id,
        templateName: selection.template.name,
        kind: selection.template.kind,
        symbology: selection.template.symbology,
        sheet: selection.sheet,
        labelCount: selection.summary.labelCount,
        itemCount: selection.summary.items.length,
        pageCount: selection.summary.layout.pageCount,
        items: selection.summary.items,
        reprint,
        reprintOf: reprint ? reprintOf : null,
        reason: reprint ? reason : null,
        warnings: selection.warnings.map((w) => w.code),
      },
      metadata: { templateId: selection.template.id, sheet: selection.sheet, labelCount: selection.summary.labelCount, reprint, reprintOf: reprint ? reprintOf : null },
      now,
    })
    return {
      jobId,
      reprint,
      reprintOf: reprint ? reprintOf : null,
      html: renderLabelDocument(selection, { jobId, reprint, reprintReason: reprint ? reason : null }),
      summary: selection.summary,
      warnings: selection.warnings,
    }
  })
}

// ---------------------------------------------------------------------------
// History (audit-backed; no label-job table / no migration)
// ---------------------------------------------------------------------------

export function listLabelHistory(ctx: ServiceContext, query: { limit?: number } = {}): { items: LabelHistoryItem[]; total: number } {
  requireRead(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? HISTORY_LIMIT_DEFAULT), 1), HISTORY_LIMIT_MAX)
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM audit_events WHERE store_id = ? AND entity_type = 'label_batch' AND action IN ('inventory.label.printed','inventory.label.reprinted')`).get(storeId) as { c: number }).c
  const rows = db
    .prepare(
      `SELECT a.id AS audit_id, a.action, a.actor_user_id, a.reason, a.after_json, a.created_at, u.display_name AS actor_name
       FROM audit_events a LEFT JOIN users u ON u.id = a.actor_user_id
       WHERE a.store_id = ? AND a.entity_type = 'label_batch' AND a.action IN ('inventory.label.printed','inventory.label.reprinted')
       ORDER BY a.created_at DESC, a.rowid DESC LIMIT ?`,
    )
    .all(storeId, limit) as Array<{ audit_id: string; action: string; actor_user_id: string | null; reason: string | null; after_json: string | null; created_at: string; actor_name: string | null }>
  const items: LabelHistoryItem[] = []
  for (const row of rows) {
    let after: Record<string, any> = {}
    try {
      after = row.after_json ? JSON.parse(row.after_json) : {}
    } catch {
      after = {}
    }
    const template = findLabelTemplate(String(after.templateId ?? ''))
    const sheet = isLabelSheet(after.sheet) ? after.sheet : 'single'
    const itemsList = Array.isArray(after.items) ? after.items : []
    items.push({
      jobId: after.jobId ?? row.audit_id,
      templateId: String(after.templateId ?? template?.id ?? ''),
      templateName: String(after.templateName ?? template?.name ?? 'Label batch'),
      kind: after.kind === 'sku' || after.kind === 'lot' ? after.kind : template?.kind ?? null,
      symbology: after.symbology === 'qr' || after.symbology === 'code39' ? after.symbology : template?.symbology ?? null,
      sheet,
      labelCount: Number(after.labelCount ?? 0),
      itemCount: Number(after.itemCount ?? itemsList.length),
      items: itemsList.map((item: any) => ({
        kind: item.kind,
        productId: String(item.productId ?? ''),
        lotId: item.lotId ?? null,
        copies: Number(item.copies ?? 0),
        skuCode: item.skuCode,
        productName: item.productName,
        batchNo: item.batchNo ?? null,
        expiryDate: item.expiryDate ?? null,
        rack: item.rack,
      })),
      reprint: Boolean(after.reprint ?? row.action === 'inventory.label.reprinted'),
      reprintOf: after.reprintOf ?? null,
      reason: row.reason ?? after.reason ?? null,
      actorUserId: row.actor_user_id,
      actorName: row.actor_name,
      createdAt: row.created_at,
    })
  }
  return { items, total }
}

// ---------------------------------------------------------------------------
// Scan resolution
// ---------------------------------------------------------------------------

function resolveLotForOutput(db: Db, storeId: string, lot: LotRow, product: ProductRow, bd: string): LabelResolvedLot {
  const view = lotView(db, storeId, lot, product, bd)
  return view
}

/**
 * Resolve an internal label code to the canonical SKU or specific lot. Accepts
 * QR canonical URIs and Code 39 short tokens only. Manufacturer barcodes are
 * deliberately not accepted here (their identity is not overwritten or reused).
 * A SKU-level code never selects a lot: `requiresLotConfirmation: true` and the
 * candidate lot list are returned so the caller confirms the physical pack/lot.
 * Unknown/malformed/other-store codes return safe errors with no product data.
 */
export function resolveLabel(ctx: ServiceContext, input: { code?: string | null }): LabelResolution {
  requireRead(ctx)
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const raw = typeof input.code === 'string' ? input.code.trim() : ''
  if (!raw || raw.length > 300) {
    throw badRequest('INVALID_LABEL_CODE', 'Enter a label code exactly as printed (QR payload or PSKU-/PLOT- internal token)', { length: raw.length })
  }
  const parsed = parseLabelCode(raw)
  if (!parsed) {
    throw badRequest('INVALID_LABEL_CODE', 'This is not a recognised internal label code. No product or lot was selected; check the label and scan again.', {})
  }
  const bd = businessDate(ctx)
  const now = ctx.now()
  const nowStr = now.toISOString()

  if ('productId' in parsed) {
    const product = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(parsed.productId, storeId) as ProductRow | undefined
    if (!product) throw new AppError(404, 'LABEL_NOT_FOUND', 'This label code was not recognised in this store. No product or lot was selected.', {})
    const productLabel = productView(product)
    const lots = db.prepare('SELECT * FROM lots WHERE store_id = ? AND product_id = ? ORDER BY expiry_date ASC, created_at ASC, id ASC').all(storeId, product.id) as unknown as LotRow[]
    const candidates = lots.map((lot) => resolveLotForOutput(db, storeId, lot, product, bd))
    const warnings: LabelWarning[] = []
    if (product.status !== 'active') warnings.push({ code: 'PRODUCT_ARCHIVED', message: `Product ${product.sku_code} is archived`, productId: product.id })
    return withImmediate(db, () => {
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'inventory.label.resolved',
        entityType: 'product',
        entityId: product.id,
        after: { level: 'sku', codeFormat: 'qr-canonical', rawCode: raw.slice(0, 120), productId: product.id, lotId: null, requiresLotConfirmation: true, candidateLotCount: candidates.length },
        now,
      })
      return {
        ok: true as const,
        level: 'sku' as const,
        code: { raw, format: 'qr-canonical' as const },
        requiresLotConfirmation: true,
        physicalPackVerificationRequired: true as const,
        product: productLabel,
        lot: null,
        candidateLots: candidates,
        warnings,
        message: 'SKU label resolved to the product only. Confirm the physical pack and batch/lot; the label does not select a lot.',
      }
    })
  }

  if ('token' in parsed) {
    const kind = parsed.kind
    const tokens = tokenIndex(db, storeId, kind)
    const matches = tokens.get(parsed.token) ?? []
    if (matches.length === 0) throw new AppError(404, 'LABEL_NOT_FOUND', 'This label code was not recognised in this store. No product or lot was selected.', {})
    if (matches.length > 1) throw conflict('LABEL_CODE_AMBIGUOUS', 'This short label token matches more than one record; no product was substituted — use the QR label', {})
    const canonicalId = matches[0]
    if (kind === 'sku') {
      const product = db.prepare('SELECT * FROM products WHERE id = ? AND store_id = ?').get(canonicalId, storeId) as ProductRow | undefined
      if (!product) throw new AppError(404, 'LABEL_NOT_FOUND', 'This label code was not recognised in this store. No product or lot was selected.', {})
      const lots = db.prepare('SELECT * FROM lots WHERE store_id = ? AND product_id = ? ORDER BY expiry_date ASC, created_at ASC, id ASC').all(storeId, product.id) as unknown as LotRow[]
      const candidates = lots.map((lot) => resolveLotForOutput(db, storeId, lot, product, bd))
      return withImmediate(db, () => {
        writeAudit(db, {
          storeId,
          actorUserId: ctx.actor.userId,
          action: 'inventory.label.resolved',
          entityType: 'product',
          entityId: product.id,
          after: { level: 'sku', codeFormat: 'code39-token', rawCode: raw.slice(0, 120), productId: product.id, lotId: null, requiresLotConfirmation: true, candidateLotCount: candidates.length },
          now,
        })
        return {
          ok: true as const,
          level: 'sku' as const,
          code: { raw, format: 'code39-token' as const },
          requiresLotConfirmation: true,
          physicalPackVerificationRequired: true as const,
          product: productView(product),
          lot: null,
          candidateLots: candidates,
          warnings: product.status === 'active' ? [] : [{ code: 'PRODUCT_ARCHIVED', message: `Product ${product.sku_code} is archived`, productId: product.id }],
          message: 'SKU label resolved to the product only. Confirm the physical pack and batch/lot; the label does not select a lot.',
        }
      })
    }
    // lot-level short token
    const lot = db.prepare('SELECT * FROM lots WHERE id = ? AND store_id = ?').get(canonicalId, storeId) as LotRow | undefined
    if (!lot) throw new AppError(404, 'LABEL_NOT_FOUND', 'This label code was not recognised in this store. No product or lot was selected.', {})
    const product = getProduct(db, storeId, lot.product_id)
    const resolvedLot = resolveLotForOutput(db, storeId, lot, product, bd)
    const productLabel = productView(product)
    const warnings = lotWarnings(resolvedLot, productLabel)
    return withImmediate(db, () => {
      writeAudit(db, {
        storeId,
        actorUserId: ctx.actor.userId,
        action: 'inventory.label.resolved',
        entityType: 'lot',
        entityId: lot.id,
        after: { level: 'lot', codeFormat: 'code39-token', rawCode: raw.slice(0, 120), productId: product.id, lotId: lot.id, requiresLotConfirmation: false, batchNo: lot.batch_no, expiryDate: lot.expiry_date },
        now,
      })
      return {
        ok: true as const,
        level: 'lot' as const,
        code: { raw, format: 'code39-token' as const },
        requiresLotConfirmation: false,
        physicalPackVerificationRequired: true as const,
        product: productLabel,
        lot: resolvedLot,
        candidateLots: [],
        warnings,
        message: 'Lot label resolved to this exact batch/lot. Verify the physical pack batch, expiry and MRP against the label before dispensing.',
      }
    })
  }

  // Canonical URI for a lot.
  const lot = db.prepare('SELECT * FROM lots WHERE id = ? AND store_id = ?').get(parsed.lotId, storeId) as LotRow | undefined
  if (!lot) throw new AppError(404, 'LABEL_NOT_FOUND', 'This label code was not recognised in this store. No product or lot was selected.', {})
  const product = getProduct(db, storeId, lot.product_id)
  const resolvedLot = resolveLotForOutput(db, storeId, lot, product, bd)
  const productLabel = productView(product)
  const warnings = lotWarnings(resolvedLot, productLabel)
  return withImmediate(db, () => {
    writeAudit(db, {
      storeId,
      actorUserId: ctx.actor.userId,
      action: 'inventory.label.resolved',
      entityType: 'lot',
      entityId: lot.id,
      after: { level: 'lot', codeFormat: 'qr-canonical', rawCode: raw.slice(0, 120), productId: product.id, lotId: lot.id, requiresLotConfirmation: false, batchNo: lot.batch_no, expiryDate: lot.expiry_date },
      now,
    })
    return {
      ok: true as const,
      level: 'lot' as const,
      code: { raw, format: 'qr-canonical' as const },
      requiresLotConfirmation: false,
      physicalPackVerificationRequired: true as const,
      product: productLabel,
      lot: resolvedLot,
      candidateLots: [],
      warnings,
      message: 'Lot label resolved to this exact batch/lot. Verify the physical pack batch, expiry and MRP against the label before dispensing.',
    }
  })
}
