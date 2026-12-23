import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ApiError, api, errorCode, errorMessage, formatBusinessDate } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Spinner } from '../components/Ui'
import { formatConfidence, formatINR, parseRupeesToPaise, rowConfidence, shortId } from './supply-helpers'
import type { CreateDraftResult, MappingRow, ParsedOcrRow, ParsedOcrScan, ScanSummary, SupplierLite } from './ScannerPage'

/**
 * OCR review workspace (PUR-12, owner UX follow-up).
 *
 * The reviewer sees the source invoice photo beside (or toggled above, at
 * 1024×768) the editable extracted rows. Mapping status, per-row errors,
 * source-vs-computed totals, explicit per-row verification and the final
 * review confirmation block "Create purchase draft" until everything is
 * resolved. Creating a draft never posts stock; the created draft then goes
 * through the shared purchase grid + posting flow.
 *
 * The rows are reviewed against the *source photo* — edits are never sent as
 * reviewed unless every row is explicitly confirmed and the final checkbox is
 * ticked. The server repeats the same checks (review flag, per-row
 * confirmation, unresolved rows, purchase validation) authoritatively.
 */

interface ProductUnitView {
  id: string
  code: string
  label: string
  factorToBase: number
  canPurchase: boolean
  isDefaultPurchase: boolean
}

interface ProductSearchItem {
  id: string
  skuCode: string
  name: string
  strength: string | null
  packLabel: string
  packSizeBase: number
  baseUnitLabel: string
  mrpPaise: number | null
  /** Effective dated GST/HSN rule from the catalogue search result. */
  rule?: { hsn: string | null; gstRateBp: number } | null
}

interface ProductSearchResponse {
  items: ProductSearchItem[]
}

interface ProductDetailResponse {
  product: { id: string; name: string; skuCode: string; packLabel: string; packSizeBase: number; baseUnitLabel: string }
  units: ProductUnitView[]
  currentRule?: { hsn: string | null; gstRateBp: number } | null
}

interface PreviewRow {
  rowNo: number
  productText: string
  outcome: 'matched' | 'ambiguous' | 'unmatched'
  productId: string | null
  productName: string | null
  skuCode: string | null
  unitCode: string | null
  matchedBy: string | null
  candidates: Array<{ productId?: string; id?: string; name: string; skuCode?: string; code?: string }>
  computedLineTotalPaise: number
  sourceLineTotalPaise: number | null
  confirmed: boolean
}

interface PreviewResponse {
  scanId: string
  supplier: { id: string; code: string; name: string; active: number } | null
  supplierIssue: { code: string; message: string; candidates?: Array<{ id: string; code: string; name: string }> } | null
  rows: PreviewRow[]
  issues: Array<{ code: string; message: string; rowNo?: number; field?: string }>
  totals: {
    sourceRowSumPaise: number | null
    declaredTotalPaise: number | null
    computedTotalPaise: number
    differencePaise: number | null
    lineCount: number
  }
}

interface ReviewRowState {
  rowNo: number
  chosenProductId: string | null
  productText: string
  supplierCode: string | null
  batchNo: string
  expiryDate: string
  expiryPrecision: 'day' | 'month'
  qtyUnits: string
  freeUnits: string
  unitCode: string
  ptrRupees: string
  mrpRupees: string
  taxPercent: string
  hsn: string
  discountRupees: string
  sourceLineTotalPaise: number | null
  confirmed: boolean
  /** Original OCR values, preserved for source-vs-edit comparison and evidence. */
  original: ParsedOcrRow
}

interface WorkspaceIssue {
  code: string
  message: string
  rowNo?: number
  field?: string
  blocking: boolean
}

type RowField = 'product' | 'batch' | 'expiry' | 'qty' | 'free' | 'unit' | 'ptr' | 'mrp' | 'tax' | 'hsn' | 'discount' | 'confirm'

const FIELD_ORDER: RowField[] = ['product', 'batch', 'expiry', 'qty', 'free', 'unit', 'ptr', 'mrp', 'tax', 'hsn', 'discount', 'confirm']

const SERVER_FIELDS: Record<string, RowField> = {
  productId: 'product',
  productNameText: 'product',
  batchNo: 'batch',
  expiryDate: 'expiry',
  qtyUnits: 'qty',
  freeUnits: 'free',
  unitCode: 'unit',
  ptrPaise: 'ptr',
  mrpPaise: 'mrp',
  taxRateBp: 'tax',
  hsn: 'hsn',
  discountPaise: 'discount',
}

function whole(raw: string): number | null {
  const value = raw.trim()
  if (value === '') return null
  if (!/^\d{1,7}$/.test(value)) return null
  return Number(value)
}

function taxPercentToBp(raw: string): number | null {
  const value = raw.trim()
  if (value === '') return null
  if (!/^\d{1,3}(\.\d{0,2})?$/.test(value)) return null
  const percent = Number(value)
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null
  return Math.round(percent * 100)
}

function taxOf(taxable: number, rateBp: number): number {
  return taxable > 0 && rateBp > 0 ? Math.floor((taxable * rateBp + 5000) / 10000) : 0
}

function paiseToInput(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return ''
  return (paise / 100).toFixed(2)
}

function rowsFromParsed(parsed: ParsedOcrScan): ReviewRowState[] {
  return parsed.rows.map((row) => ({
    rowNo: row.rowNo,
    chosenProductId: null,
    productText: row.productText,
    supplierCode: row.supplierCode ?? null,
    batchNo: row.batchNo ?? '',
    expiryDate: row.expiryDate ?? '',
    expiryPrecision: row.expiryPrecision,
    qtyUnits: row.qtyUnits === null ? '' : String(row.qtyUnits),
    freeUnits: String(row.freeUnits ?? 0),
    unitCode: '',
    ptrRupees: paiseToInput(row.ptrPaise),
    mrpRupees: paiseToInput(row.mrpPaise),
    taxPercent: row.taxRateBp === null ? '' : String(row.taxRateBp / 100),
    hsn: row.hsn ?? '',
    discountRupees: paiseToInput(row.discountPaise ?? 0),
    sourceLineTotalPaise: row.lineTotalPaise ?? null,
    confirmed: false,
    original: row,
  }))
}

function defaultUnitCode(units: ProductUnitView[]): string {
  const purchasable = units.filter((unit) => unit.canPurchase)
  return (purchasable.find((unit) => unit.isDefaultPurchase) ?? purchasable[0] ?? units[0])?.code ?? ''
}

function roundHalfUp(numerator: number, denominator: number): number {
  if (denominator <= 0) return numerator
  return Math.floor((numerator * 2 + denominator) / (2 * denominator))
}

/** Per-unit MRP derived from the product's pack MRP (same rule as the purchase grid). */
function derivedUnitMrp(product: ProductSearchItem, unit: ProductUnitView | undefined): string {
  if (product.mrpPaise === null || product.mrpPaise === undefined || !unit) return ''
  return (roundHalfUp(product.mrpPaise * unit.factorToBase, product.packSizeBase || 1) / 100).toFixed(2)
}

export interface OcrReviewWorkspaceProps {
  scan: ScanSummary
  parsed: ParsedOcrScan
  businessDate: string
  createdResult: CreateDraftResult | null
  onDraftCreated: (result: CreateDraftResult) => void
  onOpenPurchase: (purchaseId: string) => void
}

export default function OcrReviewWorkspace({ scan, parsed, businessDate, createdResult, onDraftCreated, onOpenPurchase }: OcrReviewWorkspaceProps) {
  const [rows, setRows] = useState<ReviewRowState[]>(() => rowsFromParsed(parsed))
  const [suppliers, setSuppliers] = useState<SupplierLite[]>([])
  const [supplierOverride, setSupplierOverride] = useState('')
  const [invoiceNo, setInvoiceNo] = useState(parsed.invoiceNo ?? '')
  const [invoiceDate, setInvoiceDate] = useState(parsed.invoiceDate ?? '')
  const [paymentMode, setPaymentMode] = useState<'credit' | 'cash'>('credit')
  const [declaredTotal, setDeclaredTotal] = useState(paiseToInput(parsed.declaredTotalPaise))
  const [globalConfirm, setGlobalConfirm] = useState(false)
  const [showSource, setShowSource] = useState<boolean>(() => (typeof window === 'undefined' ? true : window.innerWidth > 1180))
  const [imageError, setImageError] = useState(false)

  const [preview, setPreview] = useState<PreviewResponse | null>(null)
  const [previewLoading, setPreviewLoading] = useState(true)
  const [previewError, setPreviewError] = useState('')
  const [unitsByProduct, setUnitsByProduct] = useState<Record<string, ProductUnitView[]>>({})
  const unitFetchRef = useRef<Set<string>>(new Set())

  const [search, setSearch] = useState<{ rowNo: number; term: string; items: ProductSearchItem[]; loading: boolean; error: string } | null>(null)
  const [filter, setFilter] = useState<'all' | 'attention' | 'matched' | 'unmatched' | 'unverified'>('all')
  const [issueCursor, setIssueCursor] = useState(0)

  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<{ code: string; message: string; details?: unknown } | null>(null)
  const [serverIssues, setServerIssues] = useState<WorkspaceIssue[]>([])

  const refs = useRef<Record<string, HTMLElement | null>>({})
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const previewSeq = useRef(0)
  const searchSeq = useRef(0)
  const mountedRef = useRef(true)
  useEffect(() => {
    return () => {
      mountedRef.current = false
    }
  }, [])

  /* Suppliers for the override select. */
  useEffect(() => {
    let cancelled = false
    api<{ items: SupplierLite[] }>('/suppliers?active=all&limit=200')
      .then((result) => {
        if (!cancelled) setSuppliers(result.items)
      })
      .catch(() => {
        /* scan supplier matching still works without the override list */
      })
    return () => {
      cancelled = true
    }
  }, [])

  /* Debounced, read-only mapping/status/total preview. */
  const declaredPaise = declaredTotal.trim() === '' ? null : parseRupeesToPaise(declaredTotal)
  const previewPayload = useMemo(() => {
    return {
      supplierId: supplierOverride || null,
      declaredTotalPaise: declaredPaise,
      rows: rows.map((row) => ({
        rowNo: row.rowNo,
        productId: row.chosenProductId,
        productText: row.productText,
        supplierCode: row.supplierCode,
        batchNo: row.batchNo.trim() || null,
        expiryDate: row.expiryDate.trim() || null,
        expiryPrecision: row.expiryPrecision,
        qtyUnits: whole(row.qtyUnits),
        freeUnits: whole(row.freeUnits) ?? 0,
        unitCode: row.unitCode || null,
        ptrPaise: row.ptrRupees.trim() === '' ? null : parseRupeesToPaise(row.ptrRupees),
        mrpPaise: row.mrpRupees.trim() === '' ? null : parseRupeesToPaise(row.mrpRupees),
        taxRateBp: taxPercentToBp(row.taxPercent),
        hsn: row.hsn.trim() || null,
        discountPaise: row.discountRupees.trim() === '' ? 0 : parseRupeesToPaise(row.discountRupees),
        sourceLineTotalPaise: row.sourceLineTotalPaise,
        confirmed: row.confirmed,
      })),
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, supplierOverride, declaredPaise])
  const previewKey = JSON.stringify(previewPayload)

  useEffect(() => {
    if (createdResult) return
    const seq = ++previewSeq.current
    setPreviewLoading(true)
    setPreviewError('')
    const timer = window.setTimeout(() => {
      api<PreviewResponse>(`/ocr/scans/${encodeURIComponent(scan.id)}/review-preview`, { method: 'POST', body: previewPayload })
        .then((result) => {
          if (seq !== previewSeq.current || !mountedRef.current) return
          setPreview(result)
          setPreviewLoading(false)
          // Seed default unit/pack conversions for newly resolved products.
          for (const row of rowsRef.current) {
            const mapped = result.rows.find((item) => item.rowNo === row.rowNo)
            if (mapped?.productId && !row.unitCode && !unitFetchRef.current.has(mapped.productId)) {
              unitFetchRef.current.add(mapped.productId)
              api<ProductDetailResponse>(`/products/${mapped.productId}`)
                .then((detail) => {
                  if (!mountedRef.current) return
                  setUnitsByProduct((current) => ({ ...current, [detail.product.id]: detail.units }))
                  setRows((current) =>
                    current.map((item) =>
                      item.rowNo === row.rowNo && item.unitCode === '' && item.chosenProductId === null
                        ? { ...item, unitCode: defaultUnitCode(detail.units) }
                        : item,
                    ),
                  )
                })
                .catch(() => {
                  /* options stay empty; the server still uses the default purchase unit */
                })
            }
          }
        })
        .catch((err) => {
          if (seq !== previewSeq.current || !mountedRef.current) return
          setPreviewError(errorMessage(err))
          setPreviewLoading(false)
        })
    }, 400)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey, createdResult, scan.id])

  /* Indexed medicine lookup for the row being edited. */
  useEffect(() => {
    if (!search || search.term.trim() === '') return
    const seq = ++searchSeq.current
    const term = search.term.trim()
    const rowNo = search.rowNo
    const timer = window.setTimeout(() => {
      setSearch((current) => (current && current.rowNo === rowNo ? { ...current, loading: true, error: '' } : current))
      api<ProductSearchResponse>(`/products?status=active&limit=8&q=${encodeURIComponent(term)}`)
        .then((result) => {
          if (seq !== searchSeq.current) return
          setSearch((current) => (current && current.rowNo === rowNo ? { ...current, loading: false, items: result.items, error: '' } : current))
        })
        .catch((err) => {
          if (seq !== searchSeq.current) return
          setSearch((current) => (current && current.rowNo === rowNo ? { ...current, loading: false, items: [], error: errorMessage(err) } : current))
        })
    }, 240)
    return () => window.clearTimeout(timer)
  }, [search?.term, search?.rowNo])

  const mappingByRowNo = useMemo(() => new Map((preview?.rows ?? []).map((row) => [row.rowNo, row])), [preview])
  const previewIssuesByRow = useMemo(() => {
    const map = new Map<number, Array<{ code: string; message: string }>>()
    for (const issue of preview?.issues ?? []) {
      if (typeof issue.rowNo !== 'number') continue
      const list = map.get(issue.rowNo) ?? []
      list.push({ code: issue.code, message: issue.message })
      map.set(issue.rowNo, list)
    }
    return map
  }, [preview])

  /* ---------------------------------------------------------------- */
  /* Live totals from reviewed rows.                                   */
  /* ---------------------------------------------------------------- */
  const rowMath = rows.map((row) => {
    const qty = whole(row.qtyUnits)
    const free = row.freeUnits.trim() === '' ? 0 : whole(row.freeUnits)
    const ptr = row.ptrRupees.trim() === '' ? null : parseRupeesToPaise(row.ptrRupees)
    const mrp = row.mrpRupees.trim() === '' ? null : parseRupeesToPaise(row.mrpRupees)
    const discount = row.discountRupees.trim() === '' ? 0 : parseRupeesToPaise(row.discountRupees)
    const rateBp = taxPercentToBp(row.taxPercent)
    let lineTotal: number | null = null
    if (qty !== null && ptr !== null && discount !== null && rateBp !== null) {
      const taxable = Math.max(0, ptr * qty - discount)
      lineTotal = taxable + taxOf(taxable, rateBp)
    }
    return { qty, free, ptr, mrp, discount, rateBp, lineTotal }
  })
  const computedTotalPaise = rowMath.some((item) => item.lineTotal === null) ? null : rowMath.reduce((sum, item) => sum + (item.lineTotal ?? 0), 0)
  const sourceRowSum = useMemo(() => {
    const values = rows.map((row) => row.sourceLineTotalPaise).filter((value): value is number => value !== null)
    return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null
  }, [rows])
  const differencePaise = declaredPaise !== null && computedTotalPaise !== null ? declaredPaise - computedTotalPaise : null
  const totalStatus =
    computedTotalPaise === null
      ? 'Complete the quantity and money fields to compute the total.'
      : declaredPaise === null
        ? 'Enter the source / declared bill total to reconcile.'
        : differencePaise === 0
          ? 'Source total matches computed total'
          : Math.abs(differencePaise ?? 0) <= 1
            ? '1 paise rounding tolerance'
            : `Differs from the declared total by ${formatINR(differencePaise)}`

  /* ---------------------------------------------------------------- */
  /* Field-level blocking issues per row (plus mapping issues).        */
  /* ---------------------------------------------------------------- */
  const rowFieldIssues = rows.map((row, index) => {
    const math = rowMath[index]
    const mapped = mappingByRowNo.get(row.rowNo)
    const issues: WorkspaceIssue[] = []
    const push = (code: string, message: string, field: RowField, blocking = true) => issues.push({ code, message, rowNo: row.rowNo, field, blocking })
    if (!preview && previewLoading) push('MATCH_CHECK_PENDING', 'Checking the catalogue match…', 'product')
    else if (previewError) push('MATCH_CHECK_FAILED', 'Catalogue match check failed — retry before creating the draft.', 'product')
    else if (mapped) {
      if (mapped.outcome === 'ambiguous') push('PRODUCT_AMBIGUOUS', `Ambiguous — ${mapped.candidates.length} catalogue products match this text. Choose the right one.`, 'product')
      else if (mapped.outcome === 'unmatched') push('PRODUCT_UNMATCHED', 'Unmatched — no catalogue product matches this text. Search and choose the medicine.', 'product')
    }
    if (row.productText.trim() === '') push('PRODUCT_REQUIRED', 'Medicine is required.', 'product')
    if (row.batchNo.trim() === '') push('BATCH_REQUIRED', 'Batch number is required.', 'batch')
    if (row.expiryDate.trim() === '') push('EXPIRY_REQUIRED', 'Expiry date is required.', 'expiry')
    else if (!/^\d{4}-\d{2}-\d{2}$/.test(row.expiryDate.trim())) push('INVALID_EXPIRY', 'Expiry must be a real date (YYYY-MM-DD).', 'expiry')
    else if (row.expiryDate.trim() <= businessDate) push('EXPIRY_NOT_FUTURE', `Expiry ${row.expiryDate} must be after the store business date ${businessDate}.`, 'expiry')
    if (math.qty === null || math.qty < 1) push('INVALID_QTY', 'Billed qty must be a positive whole number.', 'qty')
    if (math.free === null) push('INVALID_FREE_QTY', 'Free qty must be a non-negative whole number.', 'free')
    if (math.ptr === null) push('INVALID_PTR', 'PTR must be a rupee amount such as 24.00.', 'ptr')
    if (math.mrp === null || math.mrp <= 0) push('INVALID_MRP', 'MRP must be a positive rupee amount such as 30.00.', 'mrp')
    if (math.discount === null) push('INVALID_DISCOUNT', 'Discount must be a rupee amount (0 if none).', 'discount')
    else if (math.ptr !== null && math.qty !== null && math.discount > math.ptr * math.qty) push('DISCOUNT_EXCEEDS_GROSS', 'Discount cannot exceed the line gross.', 'discount')
    if (math.rateBp === null) push('INVALID_TAX_RATE', 'GST % is required — enter the rate printed on the bill.', 'tax')
    return issues
  })
  const serverIssuesForRow = (rowNo: number) => serverIssues.filter((issue) => issue.rowNo === rowNo)
  const extraPreviewIssues = (rowNo: number): WorkspaceIssue[] =>
    (previewIssuesByRow.get(rowNo) ?? [])
      .filter((issue) => issue.code !== 'PRODUCT_UNMATCHED' && issue.code !== 'PRODUCT_AMBIGUOUS')
      .map((issue) => ({ code: issue.code, message: issue.message, rowNo, field: 'product' as RowField, blocking: true }))
  const rowIssues = (rowNo: number): WorkspaceIssue[] => [
    ...(rowFieldIssues[rows.findIndex((row) => row.rowNo === rowNo)] ?? []),
    ...extraPreviewIssues(rowNo),
    ...serverIssuesForRow(rowNo),
  ]

  /* ---------------------------------------------------------------- */
  /* Overall blockers (row issues + header + totals + verification).   */
  /* ---------------------------------------------------------------- */
  const blocking: WorkspaceIssue[] = []
  if (preview?.supplierIssue) {
    blocking.push({ code: preview.supplierIssue.code, message: preview.supplierIssue.message, field: 'supplier', blocking: true })
  }
  if (!preview && previewError) blocking.push({ code: 'MATCH_CHECK_FAILED', message: 'Catalogue match check failed — retry before creating the draft.', field: 'supplier', blocking: true })
  if (!preview && previewLoading) blocking.push({ code: 'MATCH_CHECK_PENDING', message: 'Checking catalogue matches for the reviewed rows…', field: 'supplier', blocking: true })
  if (invoiceNo.trim() === '') blocking.push({ code: 'INVOICE_NO_REQUIRED', message: 'Enter the supplier invoice number.', field: 'invoiceNo', blocking: true })
  if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) blocking.push({ code: 'INVALID_INVOICE_DATE', message: 'Enter the invoice date as YYYY-MM-DD.', field: 'invoiceDate', blocking: true })
  if (declaredTotal.trim() !== '' && declaredPaise === null) blocking.push({ code: 'INVALID_DECLARED_TOTAL', message: 'Declared bill total must be a rupee amount such as 868.00.', field: 'declaredTotal', blocking: true })
  if (declaredPaise !== null && computedTotalPaise !== null) {
    const diff = declaredPaise - computedTotalPaise
    if (Math.abs(diff) > 1) {
      blocking.push({
        code: 'TOTAL_MISMATCH',
        message: `Source/declared total ${formatINR(declaredPaise)} differs from the computed total ${formatINR(computedTotalPaise)} by ${formatINR(diff)}. Correct a row or the bill total before creating the draft.`,
        field: 'declaredTotal',
        blocking: true,
      })
    }
  }
  for (const row of rows) {
    const issues = rowFieldIssues[rows.indexOf(row)] ?? []
    const extra = [...serverIssuesForRow(row.rowNo), ...extraPreviewIssues(row.rowNo)]
    const all = [...issues, ...extra]
    for (const issue of all) {
      if (issue.blocking) blocking.push(issue)
    }
  }
  // Duplicate-line warnings (same product, batch, expiry) — non-blocking.
  const warnings: WorkspaceIssue[] = []
  const seen = new Map<string, number>()
  for (const row of rows) {
    const mapped = mappingByRowNo.get(row.rowNo)
    const key = `${row.chosenProductId ?? mapped?.productId ?? ''}|${row.batchNo.trim().toLowerCase()}|${row.expiryDate.trim()}`
    if ((row.chosenProductId || mapped?.productId) && row.batchNo.trim() && row.expiryDate.trim()) {
      if (seen.has(key)) warnings.push({ code: 'DUPLICATE_LINE', message: `Row ${row.rowNo} repeats row ${seen.get(key)} (same medicine, batch and expiry).`, rowNo: row.rowNo, field: 'product', blocking: false })
      else seen.set(key, row.rowNo)
    }
  }
  // PUR-08: extraction review exceptions recorded on the scan (low-confidence
  // fields, missing row cells, unrecognised layout from the local desktop
  // fallback) are surfaced as non-blocking warnings beside the source. They
  // force the reviewer to look at the flagged field, while the explicit
  // per-row verification + final confirmation remain the authoritative gate.
  const extractionWarningCodes = new Set(['LOW_CONFIDENCE', 'ROW_FIELD_MISSING', 'ROW_VALUE_UNPARSEABLE', 'LAYOUT_UNRECOGNIZED', 'MISSING_INVOICE_NO', 'MISSING_INVOICE_DATE', 'SUPPLIER_NOT_IDENTIFIED', 'OCR_NO_TEXT', 'TOTAL_MISMATCH'])
  const seenWarnings = new Set(warnings.map((issue) => `${issue.code}|${issue.rowNo ?? ''}|${issue.message}`))
  for (const issue of scan.issues ?? []) {
    if (!extractionWarningCodes.has(issue.code)) continue
    const dedupeKey = `${issue.code}|${issue.rowNo ?? ''}|${issue.message}`
    if (seenWarnings.has(dedupeKey)) continue
    seenWarnings.add(dedupeKey)
    const mappedField = issue.field ? SERVER_FIELDS[issue.field] : undefined
    warnings.push({
      code: issue.code,
      message: issue.message,
      ...(typeof issue.rowNo === 'number' ? { rowNo: issue.rowNo } : {}),
      field: mappedField ?? 'product',
      blocking: false,
    })
  }
  const unverifiedRows = rows.filter((row) => !row.confirmed)
  const rowBlockingCount = rows.filter((row) => rowIssues(row.rowNo).some((issue) => issue.blocking)).length
  if (unverifiedRows.length > 0) blocking.push({ code: 'ROWS_NOT_VERIFIED', message: `${unverifiedRows.length} row(s) are not verified yet — tick “Row verified” after checking each against the bill.`, field: `row-${unverifiedRows[0]?.rowNo}`, blocking: true })
  if (rows.some((row) => rowIssues(row.rowNo).some((issue) => issue.blocking))) blocking.push({ code: 'ROWS_NEED_ATTENTION', message: `${rowBlockingCount} row(s) still need attention — use the filter and “Jump to next issue”.`, field: 'rows', blocking: true })
  if (!globalConfirm) blocking.push({ code: 'REVIEW_CONFIRMATION_REQUIRED', message: 'Tick the final review confirmation after checking the bill against the source photo.', field: 'globalConfirm', blocking: true })

  const jumpToNextIssue = () => {
    if (blocking.length === 0) return
    const next = blocking[issueCursor % blocking.length]
    setIssueCursor((cursor) => cursor + 1)
    if (next) focusIssue(next)
  }

  const focusField = (key: string) => {
    const el = refs.current[key]
    if (!el) return
    el.focus({ preventScroll: true })
    el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'auto' })
  }

  const focusIssue = (issue: WorkspaceIssue) => {
    if (issue.rowNo !== undefined && issue.field) {
      focusField(`${issue.rowNo}:${issue.field}`)
      return
    }
    const field = issue.field ?? ''
    if (field.startsWith('row-')) {
      focusField(`${field.slice(4)}:confirm`)
      return
    }
    focusField(`h:${field || 'invoiceNo'}`)
  }

  /* ---------------------------------------------------------------- */
  /* Row mutation — any edit clears that row's verification.            */
  /* ---------------------------------------------------------------- */
  const patchRow = (rowNo: number, patch: Partial<ReviewRowState>) => {
    setRows((current) => current.map((row) => (row.rowNo === rowNo ? { ...row, ...patch, confirmed: false } : row)))
    setGlobalConfirm(false)
    setServerIssues([])
    setSubmitError(null)
  }

  const onProductText = (rowNo: number, term: string) => {
    const row = rowsRef.current.find((item) => item.rowNo === rowNo)
    if (!row) return
    patchRow(rowNo, { productText: term, chosenProductId: null, unitCode: '' })
    setSearch({ rowNo, term, items: search && search.rowNo === rowNo ? search.items : [], loading: false, error: '' })
  }

  const pickProduct = async (rowNo: number, product: ProductSearchItem) => {
    // Choosing a catalogue product prefills visible, editable catalogue defaults:
    // GST/HSN from the effective dated rule, and MRP derived from the pack MRP
    // when the cell is blank. An OCR-read MRP is kept as printed on the bill so
    // a catalogue stock-lot MRP never silently overwrites the source photo's
    // value (the reviewer can still clear/edit it); batch/expiry/qty/PTR stay as
    // read against the photo.
    patchRow(rowNo, {
      productText: product.name,
      chosenProductId: product.id,
      unitCode: '',
      taxPercent: product.rule ? String(product.rule.gstRateBp / 100) : '',
      hsn: product.rule?.hsn ?? '',
    })
    setSearch(null)
    try {
      const detail = await api<ProductDetailResponse>(`/products/${product.id}`)
      if (!mountedRef.current) return
      setUnitsByProduct((current) => ({ ...current, [product.id]: detail.units }))
      const unitCode = defaultUnitCode(detail.units)
      const unit = detail.units.find((item) => item.code === unitCode)
      const derivedMrp = derivedUnitMrp(product, unit)
      setRows((current) =>
        current.map((row) =>
          row.rowNo === rowNo
            ? {
                ...row,
                unitCode,
                taxPercent: detail.currentRule ? String(detail.currentRule.gstRateBp / 100) : row.taxPercent,
                hsn: detail.currentRule?.hsn ?? row.hsn,
                mrpRupees: derivedMrp !== '' && row.mrpRupees.trim() === '' ? derivedMrp : row.mrpRupees,
                confirmed: false,
              }
            : row,
        ),
      )
    } catch {
      /* retry/preview: the server still validates the chosen product + default unit */
    }
    window.setTimeout(() => focusField(`${rowNo}:batch`), 40)
  }

  const toggleRowConfirm = (rowNo: number, checked: boolean) => {
    setRows((current) => current.map((row) => (row.rowNo === rowNo ? { ...row, confirmed: checked } : row)))
    setServerIssues([])
  }

  const confirmAllValidRows = () => {
    setRows((current) => current.map((row) => (rowIssues(row.rowNo).some((issue) => issue.blocking) ? row : { ...row, confirmed: true })))
    setServerIssues([])
  }

  /* Keyboard: Enter/Shift+Enter move between cells; header Enter moves down. */
  const stepRow = (rowNo: number, field: RowField, direction: 1 | -1, event: KeyboardEvent<HTMLElement>) => {
    event.preventDefault()
    const rowIndex = rowsRef.current.findIndex((row) => row.rowNo === rowNo)
    const pos = FIELD_ORDER.indexOf(field)
    let targetRowIndex = rowIndex
    let nextPos = pos + direction
    if (nextPos >= FIELD_ORDER.length) {
      nextPos = 0
      targetRowIndex = rowIndex + 1
      if (targetRowIndex >= rowsRef.current.length) return
    } else if (nextPos < 0) {
      nextPos = FIELD_ORDER.length - 1
      targetRowIndex = rowIndex - 1
      if (targetRowIndex < 0) return
    }
    const targetRow = rowsRef.current[targetRowIndex]
    focusField(`${targetRow.rowNo}:${FIELD_ORDER[nextPos]}`)
  }

  const onCellKeyDown = (event: KeyboardEvent<HTMLElement>, rowNo: number, field: RowField) => {
    if (event.key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey) return
    stepRow(rowNo, field, event.shiftKey ? -1 : 1, event)
  }

  /* ---------------------------------------------------------------- */
  /* Create the reviewed draft.                                        */
  /* ---------------------------------------------------------------- */
  const buildReviewedRows = () =>
    rows.map((row, index) => {
      const math = rowMath[index]
      return {
        rowNo: row.rowNo,
        productId: row.chosenProductId,
        productText: row.productText,
        supplierCode: row.supplierCode,
        batchNo: row.batchNo.trim() || null,
        expiryDate: row.expiryDate.trim() || null,
        expiryPrecision: row.expiryPrecision,
        qtyUnits: math.qty ?? 0,
        freeUnits: math.free ?? 0,
        unitCode: row.unitCode || null,
        ptrPaise: math.ptr ?? 0,
        mrpPaise: math.mrp ?? 0,
        taxRateBp: math.rateBp ?? 0,
        hsn: row.hsn.trim() || null,
        discountPaise: math.discount ?? 0,
        sourceLineTotalPaise: row.sourceLineTotalPaise,
        confirmed: row.confirmed,
      }
    })

  const submit = async () => {
    setSubmitError(null)
    setServerIssues([])
    if (blocking.length > 0) {
      const first = blocking[0]
      if (first) focusIssue(first)
      return
    }
    setSubmitting(true)
    try {
      const result = await api<CreateDraftResult>(`/ocr/scans/${encodeURIComponent(scan.id)}/create-draft`, {
        method: 'POST',
        body: {
          supplierId: supplierOverride || null,
          invoiceNo: invoiceNo.trim() || null,
          invoiceDate: invoiceDate || null,
          paymentMode,
          declaredTotalPaise: declaredPaise,
          shippingPaise: 0,
          roundoffPaise: 0,
          rows: buildReviewedRows(),
          reviewed: true,
        },
      })
      onDraftCreated(result)
    } catch (err) {
      const code = errorCode(err)
      const details = err instanceof ApiError ? (err.details as { errors?: Array<{ code: string; message: string; lineNo?: number; field?: string }> } | undefined) : undefined
      if (code === 'SCAN_REVIEW_INVALID' && details?.errors) {
        const mapped: WorkspaceIssue[] = details.errors.map((issue) => {
          if (typeof issue.lineNo === 'number') {
            const targetRow = rowsRef.current[issue.lineNo - 1]
            return {
              code: issue.code,
              message: issue.message,
              rowNo: targetRow?.rowNo,
              field: issue.field ? SERVER_FIELDS[issue.field] ?? 'product' : 'product',
              blocking: true,
            }
          }
          return { code: issue.code, message: issue.message, field: issue.field === 'declaredTotalPaise' ? 'declaredTotal' : 'invoiceNo', blocking: true }
        })
        setServerIssues(mapped.filter((issue) => issue.rowNo !== undefined))
        setSubmitError({ code, message: errorMessage(err), details })
        const firstRowIssue = mapped.find((issue) => issue.rowNo !== undefined)
        if (firstRowIssue) window.setTimeout(() => focusField(`${firstRowIssue.rowNo}:${firstRowIssue.field}`), 40)
        return
      }
      setSubmitError({ code, message: errorMessage(err), details: err instanceof ApiError ? err.details : undefined })
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }

  const supplierFromScan = parsed.supplierName ?? scan.supplierGuess ?? null
  const supplierMatch = preview?.supplier ?? null

  /* ---------------------------------------------------------------- */
  /* Success state: draft created from the reviewed rows.               */
  /* ---------------------------------------------------------------- */
  if (createdResult) {
    const mappingRows = createdResult.mapping.rows as MappingRow[]
    const matchedCount = mappingRows.filter((row) => row.outcome === 'matched').length
    return (
      <section className="panel ocrw-success" aria-label="Purchase draft created from scan">
        <Alert tone="success" title="Purchase draft created">
          Purchase draft {createdResult.purchase.purchase.invoice_no} created from this scan. {matchedCount} of {mappingRows.length} row(s) matched a catalogue product. Stock is not posted until the purchase is posted.
          <div className="supply-alert-action">
            <button type="button" className="btn btn-primary btn-sm" onClick={() => onOpenPurchase(createdResult.purchase.purchase.id)}>
              Open purchase draft <Icon name="arrowRight" size={14} />
            </button>
          </div>
        </Alert>
        <div className="supply-mapping-result">
          <div className="supply-subheading">Row mapping result</div>
          <div className="table-wrap">
            <table className="data-table">
              <caption className="supply-sr-only">Supplier product mapping outcome for each reviewed row</caption>
              <thead>
                <tr>
                  <th scope="col">Row</th>
                  <th scope="col">Product text</th>
                  <th scope="col">Outcome</th>
                  <th scope="col">Matched product / unit</th>
                  <th scope="col">Matched by</th>
                </tr>
              </thead>
              <tbody>
                {mappingRows.map((row) => (
                  <tr key={row.rowNo}>
                    <td>{row.rowNo}</td>
                    <td>
                      <strong>{row.productText}</strong>
                    </td>
                    <td>
                      <span className={`status-pill ${row.outcome === 'matched' ? 'status-good' : row.outcome === 'ambiguous' ? 'status-warn' : 'status-bad'}`}>{row.outcome}</span>
                    </td>
                    <td>
                      {row.productId ? (
                        <>
                          <strong>{row.productName ?? row.productText}</strong>
                          <span className="supply-subline">
                            {row.skuCode ? `${row.skuCode} · ` : ''}
                            {row.unitCode ? `unit ${row.unitCode}` : 'unit —'}
                          </span>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>{row.matchedBy ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {createdResult.mapping.issues.length > 0 && (
            <Alert tone="warning" title={`${createdResult.mapping.issues.length} row mapping issue(s) carried onto the draft`}>
              <ul className="supply-issue-list">
                {createdResult.mapping.issues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`}>
                    <span className="supply-issue-code supply-issue-code-warn">{issue.code}</span>
                    {typeof issue.rowNo === 'number' && <span className="supply-issue-line">Row {issue.rowNo}</span>}
                    <span>{issue.message}</span>
                  </li>
                ))}
              </ul>
            </Alert>
          )}
        </div>
        <p className="supply-fineprint">
          The reviewed rows and your per-row confirmations are stored with the scan’s review snapshot. Continue in the purchase grid to edit any line, then post it as a separate owner action — scanning and draft creation never
          create stock or a payable.
        </p>
      </section>
    )
  }

  /* ---------------------------------------------------------------- */
  /* Review workspace.                                                  */
  /* ---------------------------------------------------------------- */
  const filterCounts = {
    all: rows.length,
    attention: rowBlockingCount,
    matched: rows.filter((row) => mappingByRowNo.get(row.rowNo)?.outcome === 'matched').length,
    unmatched: rows.filter((row) => {
      const outcome = mappingByRowNo.get(row.rowNo)?.outcome
      return outcome === 'unmatched' || outcome === 'ambiguous'
    }).length,
    unverified: unverifiedRows.length,
  }
  const visibleRows = rows.filter((row) => {
    if (filter === 'all') return true
    if (filter === 'attention') return rowIssues(row.rowNo).some((issue) => issue.blocking)
    if (filter === 'matched') return mappingByRowNo.get(row.rowNo)?.outcome === 'matched'
    if (filter === 'unmatched') {
      const outcome = mappingByRowNo.get(row.rowNo)?.outcome
      return outcome === 'unmatched' || outcome === 'ambiguous'
    }
    return !row.confirmed
  })
  const canCreate = blocking.length === 0 && !submitting
  const sourceSrc = `/api/ocr/scans/${encodeURIComponent(scan.id)}/image`
  // PUR-08: a desktop text PDF's encrypted source is a PDF document (not an
  // <img>); its text layer is shown through the preserved field evidence below.
  const sourceMime = scan.payloadMeta?.mime ?? ''
  const isPdfSource = sourceMime === 'application/pdf'
  const desktopInfo = scan.payloadMeta?.desktopExtraction ?? null
  const desktopEngineLabel = (engine: string) => (engine === 'pdf-text-v1' ? 'PDF text layer' : engine === 'pdf-image-ocr-v1' ? 'Scanned PDF · local OCR' : engine === 'bitmap-ocr-v1' ? 'Image · local OCR' : engine)

  return (
    <div className="ocrw">
      <div className="ocrw-topbar">
        <div>
          <span className="eyebrow">PUR-12 · human review workspace</span>
          <h3>Review invoice against the source</h3>
          <p className="panel-sub">
            Check each row against the original {isPdfSource ? 'PDF source' : 'photo'}, correct what the extraction got wrong and verify critical fields. Mapping status updates live; nothing is created or posted until every
            row is verified, the final confirmation is ticked and “Create purchase draft” passes the shared purchase validation.
            {desktopInfo && (
              <>
                {' '}
                <span className="status-pill status-info" title="Extracted on this PC without internet (PUR-08)">
                  Desktop extraction · {desktopEngineLabel(desktopInfo.engine)} · evidence v{desktopInfo.evidenceVersion}
                </span>
              </>
            )}
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm ocrw-source-toggle" onClick={() => setShowSource((value) => !value)} aria-expanded={showSource} aria-controls="ocrw-source-panel">
          <Icon name="eye" size={15} /> {showSource ? (isPdfSource ? 'Hide source document' : 'Hide source photo') : isPdfSource ? 'Show source document' : 'Show source photo'}
        </button>
      </div>

      <div className={`ocrw-layout ${showSource ? 'ocrw-source-visible' : ''}`}>
        <aside id="ocrw-source-panel" className={`ocrw-source ${showSource ? 'ocrw-source-open' : ''}`} aria-label={isPdfSource ? 'Original invoice source PDF' : 'Original invoice source photo'}>
          <div className="ocrw-source-head">
            <div>
              <span className="eyebrow">{desktopInfo ? 'PUR-08 · private source' : 'PUR-11 · private source'}</span>
              <h3>{isPdfSource ? 'Original invoice PDF' : 'Original invoice photo'}</h3>
            </div>
            <span className="status-pill status-info">Private</span>
          </div>
          {isPdfSource ? (
            scan.sourceAttachmentId ? (
              <div className="ocrw-source-pdf">
                <Icon name="receiving" size={24} />
                <strong>PDF source document</strong>
                <span>
                  {desktopInfo?.textLayer
                    ? 'The PDF text layer was read directly (no OCR guess); positioned text, confidence 1.0 and page coordinates are preserved in the evidence below.'
                    : 'This scanned PDF has no text layer; its embedded page image was read by local CPU OCR and the original PDF is kept encrypted.'}
                </span>
                <a className="btn btn-secondary btn-sm" href={sourceSrc} target="_blank" rel="noreferrer">
                  <Icon name="eye" size={14} /> Open source PDF
                </a>
              </div>
            ) : (
              <div className="ocrw-source-missing">
                <Icon name="alert" size={18} />
                <span>This scan has no stored source PDF.</span>
              </div>
            )
          ) : scan.sourceAttachmentId && !imageError ? (
            <img
              className="ocrw-source-img"
              src={sourceSrc}
              alt={`Original invoice photo for scan ${scan.scanId}`}
              onError={() => setImageError(true)}
              loading="eager"
            />
          ) : (
            <div className="ocrw-source-missing">
              <Icon name="alert" size={18} />
              <span>{imageError ? 'The source image could not be loaded. Check your permission/session and retry.' : 'This scan has no stored source image.'}</span>
            </div>
          )}
          {scan.sourceAttachmentId && !imageError && !isPdfSource && (
            <a className="text-link ocrw-source-open-link" href={sourceSrc} target="_blank" rel="noreferrer">
              <Icon name="eye" size={14} /> Open full-size photo
            </a>
          )}
          <dl className="ocrw-source-meta">
            <div>
              <dt>Scan id</dt>
              <dd className="supply-mono">{scan.scanId}</dd>
            </div>
            <div>
              <dt>Channel</dt>
              <dd>{scan.sourceChannel === 'usb' ? 'USB / local file' : 'Wi-Fi (Android device)'}</dd>
            </div>
            <div>
              <dt>Captured</dt>
              <dd>{scan.payloadMeta?.capturedAt ? formatBusinessDate(scan.payloadMeta.capturedAt.slice(0, 10)) : '—'}</dd>
            </div>
            <div>
              <dt>{isPdfSource ? 'Source PDF' : 'Image'}</dt>
              <dd>{scan.payloadMeta ? `${scan.payloadMeta.mime} · ${scan.payloadMeta.imageSizeBytes.toLocaleString('en-IN')} bytes` : '—'}</dd>
            </div>
            <div>
              <dt>Pages / blocks</dt>
              <dd>{scan.payloadMeta ? `${scan.payloadMeta.pageCount} page(s) · ${scan.payloadMeta.blockCount} OCR block(s)` : `${parsed.pageCount} page(s)`}</dd>
            </div>
            {desktopInfo && (
              <div>
                <dt>Extraction</dt>
                <dd>
                  {desktopEngineLabel(desktopInfo.engine)} · evidence v{desktopInfo.evidenceVersion}
                  <span className="supply-subline">{desktopInfo.textLayer ? 'PDF text layer (confidence 1.0)' : 'CPU-only local OCR on this PC'} · job {shortId(desktopInfo.jobId)}</span>
                </dd>
              </div>
            )}
          </dl>
          <p className="supply-fineprint">
            {isPdfSource
              ? 'The original PDF source is stored encrypted on this PC and is never embedded in the JSON scan list/detail API — opening it is an authenticated, audited read. Positioned text/OCR evidence and page coordinates remain in the scan’s private provenance; edits are kept beside the observed text below.'
              : 'The original image is stored encrypted on this PC and is not rendered on this screen from the JSON scan list/detail API — this authenticated image read is audited. Source positions and OCR text remain in the scan’s private provenance; edits are kept beside the observed text below.'}
          </p>
        </aside>

        <div className="ocrw-main">
          <section className="panel ocrw-header" aria-label="Reviewed bill header">
            <div className="form-grid form-grid-three">
              <div className="field field-span-2">
                <label htmlFor="scan-supplier-override">Supplier</label>
                <select
                  id="scan-supplier-override"
                  name="scanSupplierOverride"
                  ref={(el) => {
                    refs.current['h:supplier'] = el
                  }}
                  value={supplierOverride}
                  onChange={(event) => {
                    setSupplierOverride(event.target.value)
                    setRows((current) => current.map((row) => ({ ...row, confirmed: false })))
                    setGlobalConfirm(false)
                    setServerIssues([])
                  }}
                >
                  <option value="">Use the supplier read from the scan{supplierFromScan ? ` (${supplierFromScan})` : ''}</option>
                  {suppliers
                    .filter((supplier) => supplier.active)
                    .map((supplier) => (
                      <option key={supplier.id} value={supplier.id}>
                        {supplier.name} ({supplier.code})
                      </option>
                    ))}
                </select>
                <span className="field-hint">
                  {supplierOverride
                    ? 'Supplier override selected — rows will map through this supplier’s approved mappings.'
                    : supplierMatch
                      ? `Matched supplier: ${supplierMatch.name} (${supplierMatch.code}).`
                      : 'Choose the supplier if the scan text does not match a supplier in the master.'}
                </span>
              </div>
              <div className="field">
                <label htmlFor="draft-invoice-no">Invoice number</label>
                <input
                  id="draft-invoice-no"
                  name="draftInvoiceNo"
                  ref={(el) => {
                    refs.current['h:invoiceNo'] = el
                  }}
                  value={invoiceNo}
                  onChange={(event) => {
                    setInvoiceNo(event.target.value)
                    setGlobalConfirm(false)
                  }}
                  placeholder="As printed on the bill"
                />
              </div>
              <div className="field">
                <label htmlFor="draft-invoice-date">Invoice date</label>
                <input
                  id="draft-invoice-date"
                  name="draftInvoiceDate"
                  type="date"
                  ref={(el) => {
                    refs.current['h:invoiceDate'] = el
                  }}
                  value={invoiceDate}
                  onChange={(event) => {
                    setInvoiceDate(event.target.value)
                    setGlobalConfirm(false)
                  }}
                />
              </div>
              <div className="field">
                <label htmlFor="scan-payment-mode">Payment mode</label>
                <select
                  id="scan-payment-mode"
                  name="draftPaymentMode"
                  value={paymentMode}
                  onChange={(event) => {
                    setPaymentMode(event.target.value as 'credit' | 'cash')
                    setGlobalConfirm(false)
                  }}
                >
                  <option value="credit">Credit (supplier payable)</option>
                  <option value="cash">Cash (needs an open shift at posting)</option>
                </select>
              </div>
              <div className="field">
                <label htmlFor="draft-declared-total">Source / declared bill total (₹)</label>
                <input
                  id="draft-declared-total"
                  name="draftDeclaredTotal"
                  ref={(el) => {
                    refs.current['h:declaredTotal'] = el
                  }}
                  value={declaredTotal}
                  onChange={(event) => {
                    setDeclaredTotal(event.target.value)
                    setGlobalConfirm(false)
                  }}
                  placeholder="As printed on the bill"
                  inputMode="decimal"
                />
                <span className="field-hint">Compare with the computed total of the reviewed rows below.</span>
              </div>
            </div>
          </section>

          <div className="ocrw-toolbar">
            <div className="ocrw-filter" role="group" aria-label="Filter reviewed rows">
              {(
                [
                  ['all', 'All rows', filterCounts.all],
                  ['attention', 'Needs attention', filterCounts.attention],
                  ['matched', 'Matched', filterCounts.matched],
                  ['unmatched', 'Unmatched / ambiguous', filterCounts.unmatched],
                  ['unverified', 'Not verified', filterCounts.unverified],
                ] as Array<[typeof filter, string, number]>
              ).map(([value, label, count]) => (
                <button key={value} type="button" className={`ocrw-filter-btn ${filter === value ? 'ocrw-filter-btn-active' : ''}`} aria-pressed={filter === value} onClick={() => setFilter(value)}>
                  {label} <span>{count}</span>
                </button>
              ))}
            </div>
            <div className="ocrw-toolbar-actions">
              <button type="button" className="btn btn-secondary btn-sm" onClick={jumpToNextIssue} disabled={blocking.length === 0}>
                <Icon name="arrowRight" size={14} /> Jump to next issue
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={confirmAllValidRows} disabled={rows.length === 0 || rowBlockingCount > 0}>
                <Icon name="check" size={15} /> Confirm all reviewed rows
              </button>
            </div>
          </div>

          <div className={`ocrw-totals ocrw-totals-${differencePaise === null ? 'neutral' : Math.abs(differencePaise) <= 1 ? 'good' : 'bad'}`} aria-label="Reviewed source versus computed totals">
            <div>
              <span className="ocrw-total-label">Source rows (OCR)</span>
              <strong>{sourceRowSum !== null ? formatINR(sourceRowSum) : '—'}</strong>
            </div>
            <div>
              <span className="ocrw-total-label">Source / declared bill total</span>
              <strong>{declaredPaise !== null ? formatINR(declaredPaise) : 'Not entered'}</strong>
            </div>
            <div>
              <span className="ocrw-total-label">Computed from reviewed rows</span>
              <strong>{computedTotalPaise !== null ? formatINR(computedTotalPaise) : '—'}</strong>
            </div>
            <div>
              <span className="ocrw-total-label">Difference</span>
              <strong>{differencePaise !== null ? formatINR(differencePaise) : '—'}</strong>
            </div>
            <div className="ocrw-total-status">
              <span className={`status-pill ${differencePaise === null ? 'status-neutral' : Math.abs(differencePaise) <= 1 ? 'status-good' : 'status-bad'}`}>{totalStatus}</span>
            </div>
          </div>

          {blocking.length > 0 && (
            <div className="pgrid-issue-summary" role="alert" aria-label="Review blockers">
              <div className="pgrid-issue-summary-head">
                <div>
                  <strong>{blocking.length} item{blocking.length === 1 ? '' : 's'} to resolve before the draft is created</strong>
                  <span>Your edits are kept. Use “Jump to next issue” or click an item to focus the field.</span>
                </div>
              </div>
              <ul className="supply-issue-list">
                {blocking.map((issue, index) => (
                  <li key={`${issue.code}-${issue.rowNo ?? 'h'}-${index}`}>
                    <button type="button" className="pgrid-issue-link" onClick={() => focusIssue(issue)}>
                      <span className={"supply-issue-code"}>{issue.code}</span>
                      {issue.rowNo !== undefined && <span className="supply-issue-line">Row {issue.rowNo}</span>}
                      <span>{issue.message}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {warnings.length > 0 && (
            <div className="pgrid-warning-summary" role="status" aria-label="Review warnings">
              <strong>Warnings — review but not blocking</strong>
              <ul className="supply-issue-list">
                {warnings.map((issue, index) => (
                  <li key={`${issue.code}-${index}`}>
                    <button type="button" className="pgrid-issue-link" onClick={() => focusIssue(issue)}>
                      <span className="supply-issue-code supply-issue-code-warn">{issue.code}</span>
                      <span>{issue.message}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {submitError && (
            <Alert
              tone="error"
              title={submitError.code === 'SCAN_REVIEW_INVALID' ? 'Reviewed rows still have validation errors' : submitError.code === 'SUPPLIER_UNMATCHED' ? 'Choose the supplier for this scan' : 'Purchase draft could not be created'}
              onDismiss={() => setSubmitError(null)}
            >
              <p>{submitError.message}</p>
              {submitError.code === 'SCAN_REVIEW_INVALID' && <p>The server rejected the reviewed rows as a purchase draft; nothing was saved. Fix the flagged rows above and create again.</p>}
              {submitError.code === 'SUPPLIER_ARCHIVED' && <p>Reactivate the supplier on the Suppliers screen, or choose another active supplier.</p>}
            </Alert>
          )}

          <div className="supply-scan-rows" aria-label="Editable reviewed OCR rows">
            {visibleRows.length === 0 && (
              <div className="supply-empty supply-empty-inline">
                <div>
                  <strong>No rows match the current filter.</strong>
                  <p>Switch back to “All rows” — your edits and verifications are kept.</p>
                </div>
              </div>
            )}
            {visibleRows.map((row) => {
              const index = rows.indexOf(row)
              const math = rowMath[index]
              const mapped = mappingByRowNo.get(row.rowNo)
              const issues = rowIssues(row.rowNo)
              const blockingRowIssues = issues.filter((issue) => issue.blocking)
              const average = rowConfidence(row.original.evidence)
              const evidence = Object.entries(row.original.evidence ?? {}).filter(([, value]) => value && typeof value.text === 'string')
              const outcome = mapped?.outcome
              const outcomeTone = outcome === 'matched' ? 'good' : outcome === 'unmatched' ? 'bad' : outcome === 'ambiguous' ? 'warn' : 'neutral'
              const outcomeLabel = outcome === 'matched' ? 'Matched' : outcome === 'unmatched' ? 'Unmatched' : outcome === 'ambiguous' ? 'Ambiguous' : 'Checking match…'
              const units = mapped?.productId ? (unitsByProduct[mapped.productId] ?? []) : []
              const searchActive = search && search.rowNo === row.rowNo && search.term.trim() !== ''
              return (
                <article key={row.rowNo} className={`supply-scan-row ocrw-row ${blockingRowIssues.length > 0 ? 'supply-scan-row-warn' : ''} ${row.confirmed ? 'ocrw-row-confirmed' : ''}`} data-row={row.rowNo}>
                  <div className="supply-scan-row-head">
                    <div>
                      <span className="supply-row-number">Row {row.rowNo}</span>
                      <strong className="supply-scan-product">{row.original.productText}</strong>
                      <span className="ocrw-source-line">
                        <span className="supply-subline supply-subline-mono">
                          OCR read: {row.original.productText} · batch {row.original.batchNo ?? '—'} · exp {row.original.expiryDate ?? '—'} · qty {row.original.qtyUnits ?? '—'}
                          {row.original.freeUnits ? ` + ${row.original.freeUnits} free` : ''} · PTR {row.original.ptrPaise !== null ? formatINR(row.original.ptrPaise) : '—'} · MRP{' '}
                          {row.original.mrpPaise !== null ? formatINR(row.original.mrpPaise) : '—'}
                        </span>
                      </span>
                    </div>
                    <div className="supply-scan-row-badges">
                      {row.original.supplierCode && <span className="supply-tag">Supplier code {row.original.supplierCode}</span>}
                      <span className={`status-pill status-${outcomeTone}`} data-testid={`row-outcome-${row.rowNo}`}>
                        {outcomeLabel}
                        {mapped?.matchedBy ? ` · ${mapped.matchedBy}` : ''}
                      </span>
                      <span className="status-pill status-neutral">Confidence {formatConfidence(average)}</span>
                      {row.confirmed ? <span className="status-pill status-good">Row verified</span> : <span className="status-pill status-warn">Needs verification</span>}
                    </div>
                  </div>

                  <div className="ocrw-fields">
                    <div className="field field-span-2">
                      <label htmlFor={`ocrw-product-${row.rowNo}`}>Medicine / product text</label>
                      <input
                        id={`ocrw-product-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-product`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:product`] = el
                        }}
                        value={row.productText}
                        onChange={(event) => onProductText(row.rowNo, event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
                            event.preventDefault()
                            if (searchActive && search && search.items.length > 0) void pickProduct(row.rowNo, search.items[0])
                            else stepRow(row.rowNo, 'product', 1, event)
                          } else if (event.key === 'Enter' && event.shiftKey) stepRow(row.rowNo, 'product', -1, event)
                        }}
                        placeholder="Search the indexed catalogue to re-map"
                        autoComplete="off"
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'product') || undefined}
                      />
                      {mapped?.outcome === 'matched' && mapped.productName && (
                        <span className="field-hint">
                          Mapped to <strong>{mapped.productName}</strong> ({mapped.skuCode ?? '—'}) via {mapped.matchedBy ?? 'mapping'} — edit the text to search again.
                        </span>
                      )}
                      {mapped?.outcome === 'ambiguous' && mapped.candidates.length > 0 && (
                        <span className="field-error">
                          {mapped.candidates.length} candidates: {mapped.candidates.map((candidate) => candidate.name).join(' / ')} — pick one from the lookup.
                        </span>
                      )}
                      {searchActive && search && (
                        <div className="pgrid-lookup-panel ocrw-lookup" aria-label={`Medicine lookup for row ${row.rowNo}`}>
                          <div className="pgrid-lookup-head">
                            <strong>Medicine lookup — row {row.rowNo}</strong>
                            <span>
                              {search.loading
                                ? 'Searching indexed catalogue…'
                                : search.error
                                  ? search.error
                                  : search.items.length === 0
                                    ? 'No active catalogue product matches this text.'
                                    : `${search.items.length} match(es) — click or press Enter to use the first.`}
                            </span>
                          </div>
                          {search.items.length > 0 && (
                            <ul className="supply-product-results pgrid-lookup-results">
                              {search.items.map((product) => (
                                <li key={product.id}>
                                  <button type="button" className="supply-product-result" onClick={() => void pickProduct(row.rowNo, product)}>
                                    <span>
                                      <strong>{product.name}</strong>
                                      <span>
                                        {product.skuCode} · {product.packLabel}
                                        {product.strength ? ` · ${product.strength}` : ''}
                                      </span>
                                    </span>
                                    <span className="supply-product-result-meta">{product.mrpPaise !== null ? `MRP ${formatINR(product.mrpPaise)}` : 'No MRP yet'}</span>
                                  </button>
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-batch-${row.rowNo}`}>Batch</label>
                      <input
                        id={`ocrw-batch-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-batch`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:batch`] = el
                        }}
                        value={row.batchNo}
                        onChange={(event) => patchRow(row.rowNo, { batchNo: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'batch')}
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'batch') || undefined}
                        autoComplete="off"
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-expiry-${row.rowNo}`}>Expiry</label>
                      <input
                        id={`ocrw-expiry-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-expiry`}
                        type="date"
                        ref={(el) => {
                          refs.current[`${row.rowNo}:expiry`] = el
                        }}
                        value={row.expiryDate}
                        onChange={(event) => patchRow(row.rowNo, { expiryDate: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'expiry')}
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'expiry') || undefined}
                      />
                      {row.expiryPrecision === 'month' && <span className="field-hint">Month-only on the bill → stored as month end {row.expiryDate}.</span>}
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-qty-${row.rowNo}`}>Billed qty</label>
                      <input
                        id={`ocrw-qty-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-qty`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:qty`] = el
                        }}
                        value={row.qtyUnits}
                        onChange={(event) => patchRow(row.rowNo, { qtyUnits: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'qty')}
                        inputMode="numeric"
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'qty') || undefined}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-free-${row.rowNo}`}>Free qty</label>
                      <input
                        id={`ocrw-free-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-free`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:free`] = el
                        }}
                        value={row.freeUnits}
                        onChange={(event) => patchRow(row.rowNo, { freeUnits: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'free')}
                        inputMode="numeric"
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'free') || undefined}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-unit-${row.rowNo}`}>Unit</label>
                      <select
                        id={`ocrw-unit-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-unit`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:unit`] = el
                        }}
                        value={row.unitCode}
                        onChange={(event) => patchRow(row.rowNo, { unitCode: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'unit')}
                        disabled={units.length === 0}
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'unit') || undefined}
                      >
                        {units.length === 0 && <option value="">Default purchase unit</option>}
                        {units
                          .filter((unit) => unit.canPurchase)
                          .map((unit) => (
                            <option key={unit.code} value={unit.code}>
                              {unit.code} (×{unit.factorToBase})
                            </option>
                          ))}
                      </select>
                      {units.length === 0 ? (
                        <span className="field-hint">Resolve the medicine first, then pick the pack/loose unit.</span>
                      ) : (
                        <span className="field-hint">
                          {units.find((unit) => unit.code === row.unitCode)?.label ?? 'Default purchase unit'} · 1 unit ={' '}
                          {units.find((unit) => unit.code === row.unitCode)?.factorToBase ?? 1} base
                        </span>
                      )}
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-ptr-${row.rowNo}`}>PTR (₹)</label>
                      <input
                        id={`ocrw-ptr-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-ptr`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:ptr`] = el
                        }}
                        value={row.ptrRupees}
                        onChange={(event) => patchRow(row.rowNo, { ptrRupees: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'ptr')}
                        inputMode="decimal"
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'ptr') || undefined}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-mrp-${row.rowNo}`}>MRP (₹)</label>
                      <input
                        id={`ocrw-mrp-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-mrp`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:mrp`] = el
                        }}
                        value={row.mrpRupees}
                        onChange={(event) => patchRow(row.rowNo, { mrpRupees: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'mrp')}
                        inputMode="decimal"
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'mrp') || undefined}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-tax-${row.rowNo}`}>GST %</label>
                      <input
                        id={`ocrw-tax-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-tax`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:tax`] = el
                        }}
                        value={row.taxPercent}
                        onChange={(event) => patchRow(row.rowNo, { taxPercent: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'tax')}
                        inputMode="decimal"
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'tax') || undefined}
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-hsn-${row.rowNo}`}>HSN</label>
                      <input
                        id={`ocrw-hsn-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-hsn`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:hsn`] = el
                        }}
                        value={row.hsn}
                        onChange={(event) => patchRow(row.rowNo, { hsn: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'hsn')}
                        maxLength={8}
                        autoComplete="off"
                      />
                    </div>
                    <div className="field">
                      <label htmlFor={`ocrw-discount-${row.rowNo}`}>Discount (₹)</label>
                      <input
                        id={`ocrw-discount-${row.rowNo}`}
                        name={`ocrLine-${row.rowNo}-discount`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:discount`] = el
                        }}
                        value={row.discountRupees}
                        onChange={(event) => patchRow(row.rowNo, { discountRupees: event.target.value })}
                        onKeyDown={(event) => onCellKeyDown(event, row.rowNo, 'discount')}
                        inputMode="decimal"
                        aria-invalid={blockingRowIssues.some((issue) => issue.field === 'discount') || undefined}
                      />
                    </div>
                    <div className="field ocrw-computed-cell">
                      <span className="field-label">Computed line total</span>
                      <strong className="pgrid-line-total">{math.lineTotal !== null ? formatINR(math.lineTotal) : '—'}</strong>
                      <span className="field-hint">OCR source {row.sourceLineTotalPaise !== null ? formatINR(row.sourceLineTotalPaise) : '—'}</span>
                    </div>
                  </div>

                  {issues.length > 0 && (
                    <ul className="supply-issue-list supply-row-issues">
                      {issues.map((issue, issueIndex) => (
                        <li key={`${issue.code}-${issueIndex}`}>
                          <button type="button" className="pgrid-issue-link" onClick={() => focusIssue(issue)}>
                            <span className={`supply-issue-code ${issue.blocking ? '' : 'supply-issue-code-warn'}`}>{issue.code}</span>
                            <span>{issue.message}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}

                  <div className="ocrw-row-foot">
                    <label className="checkbox-row ocrw-verify-check">
                      <input
                        type="checkbox"
                        name={`ocrConfirmRow-${row.rowNo}`}
                        ref={(el) => {
                          refs.current[`${row.rowNo}:confirm`] = el
                        }}
                        checked={row.confirmed}
                        disabled={blockingRowIssues.length > 0}
                        onChange={(event) => toggleRowConfirm(row.rowNo, event.target.checked)}
                      />
                      <span>
                        <strong>Row verified</strong> — batch, expiry, quantity, unit, PTR/MRP, GST/discount checked against the source photo
                      </span>
                    </label>
                    <details className="supply-evidence ocrw-evidence">
                      <summary>
                        Observed OCR evidence <span className="supply-evidence-count">{evidence.length} field{evidence.length === 1 ? '' : 's'}</span>
                      </summary>
                      {evidence.length > 0 ? (
                        <div className="table-wrap supply-table-space">
                          <table className="data-table">
                            <caption className="supply-sr-only">Observed OCR evidence for row {row.rowNo}</caption>
                            <thead>
                              <tr>
                                <th scope="col">Field</th>
                                <th scope="col">Observed text</th>
                                <th scope="col">Confidence</th>
                                <th scope="col">Position (x, y · w × h)</th>
                              </tr>
                            </thead>
                            <tbody>
                              {evidence.map(([field, value]) => (
                                <tr key={field}>
                                  <td>{field}</td>
                                  <td>
                                    <strong className="supply-mono">{value.text}</strong>
                                  </td>
                                  <td>{formatConfidence(typeof value.confidence === 'number' ? value.confidence : null)}</td>
                                  <td className="supply-mono supply-fineprint">{value.bbox ? `${value.bbox.x}, ${value.bbox.y} · ${value.bbox.w} × ${value.bbox.h}` : '—'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : (
                        <p className="supply-fineprint">No field-level evidence was stored for this row. The full OCR blocks remain in the private scan package on this PC.</p>
                      )}
                      {row.original.source && (
                        <p className="supply-fineprint">
                          Source: page {row.original.source.pageIndex + 1} · y-centre {Math.round(row.original.source.yCenter)} · {row.original.source.blocks.length} block(s) clustered into this row.
                        </p>
                      )}
                    </details>
                  </div>
                </article>
              )
            })}
          </div>

          <section className="ocrw-confirm" aria-label="Verification and create draft">
            <label className="checkbox-row ocrw-final-check">
              <input
                type="checkbox"
                name="ocrConfirmReview"
                ref={(el) => {
                  refs.current['h:globalConfirm'] = el
                }}
                checked={globalConfirm}
                onChange={(event) => setGlobalConfirm(event.target.checked)}
              />
              <span>
                <strong>I verified the supplier, invoice number/date, medicine, batch, expiry, quantities and prices against the original bill photo.</strong> I understand that the draft is created from these reviewed rows and that stock is
                only posted by the separate purchase posting step.
              </span>
            </label>
            <div className="ocrw-confirm-actions">
              <span className="ocrw-blocker-count" role="status">
                {blocking.length === 0 ? (
                  <>
                    <Icon name="check" size={15} /> All reviewed rows verified and reconciled — ready to create the draft.
                  </>
                ) : (
                  <>
                    {blocking.length} item{blocking.length === 1 ? '' : 's'} still block draft creation — use “Jump to next issue”.
                  </>
                )}
              </span>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void submit()}
                disabled={!canCreate}
                title={blocking.length > 0 ? `Resolve ${blocking.length} blocking item(s) and confirm every row first` : 'Create the reviewed purchase draft (does not post stock)'}
              >
                {submitting ? (
                  <>
                    <Spinner size={17} /> Creating draft…
                  </>
                ) : (
                  <>
                    <Icon name="receiving" size={17} /> Create purchase draft
                  </>
                )}
              </button>
            </div>
            <p className="supply-fineprint">
              “Create purchase draft” sends the reviewed rows with your confirmation; the server re-checks explicit confirmation, row mapping and the shared purchase validation inside the transaction before creating a draft. A draft
              is not stock: only posting the purchase on the receiving screen creates lots, movements and the supplier payable.
            </p>
          </section>
        </div>
      </div>
    </div>
  )
}
