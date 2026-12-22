import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { api, errorMessage } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Spinner } from '../components/Ui'
import { formatINR, parseRupeesToPaise } from './supply-helpers'
import type { PurchaseDetail, PurchaseLine, SupplierLite, ValidationIssue } from './ReceivingPage'

/**
 * Compact, keyboard-driven purchase grid for manual / CSV / OCR drafts.
 *
 * One editor is used for creating a draft, correcting an invalid draft and
 * editing an OCR-created draft. Nothing is silently inferred: catalogue
 * defaults (unit, MRP, GST, HSN) are prefilled, visibly editable, and PTR /
 * batch / expiry are always typed. Every row shows its live computed line
 * total; the summary bar compares the source/declared bill total with the
 * computed total while editing. "Save purchase draft" runs the shared server
 * validator and jumps to the first blocking cell; "Save draft only" preserves
 * an incomplete draft for later editing.
 */

interface ProductUnitView {
  id: string
  code: string
  label: string
  factorToBase: number
  canSell: boolean
  canPurchase: boolean
  isDefaultSale: boolean
  isDefaultPurchase: boolean
}

interface ProductSearchItem {
  id: string
  skuCode: string
  name: string
  strength: string | null
  dosageForm: string | null
  packLabel: string
  packSizeBase: number
  baseUnitLabel: string
  barcode: string | null
  mrpPaise: number | null
  rule: { hsn: string; gstRateBp: number; schedule: string; classificationVerified: boolean } | null
}

interface ProductSearchResponse {
  items: ProductSearchItem[]
  total: number
}

interface ProductDetailResponse {
  product: {
    id: string
    skuCode: string
    name: string
    strength: string | null
    dosageForm: string | null
    packLabel: string
    packSizeBase: number
    baseUnitLabel: string
    barcode: string | null
  }
  units: ProductUnitView[]
  currentRule: { hsn: string; gstRateBp: number } | null
}

export interface PurchaseGridEditorProps {
  mode: 'create' | 'edit'
  initialDetail?: PurchaseDetail | null
  suppliers: SupplierLite[]
  businessDate: string
  canManage: boolean
  onCancel: () => void
  onSaved: (detail: PurchaseDetail, kind: 'validated' | 'draft') => void
  onOpenSuppliers: () => void
}

interface GridRowState {
  key: string
  product: ProductSearchItem | null
  productId: string | null
  productText: string
  units: ProductUnitView[]
  unitCode: string
  batchNo: string
  expiryDate: string
  expiryPrecision: 'day' | 'month'
  qtyUnits: string
  freeUnits: string
  acceptedUnits: string
  rejectedUnits: string
  shortUnits: string
  ptrRupees: string
  mrpRupees: string
  taxPercent: string
  hsn: string
  discountRupees: string
  sourceLineTotalPaise: number | null
  fromOcr: boolean
}

type GridField = 'product' | 'batch' | 'expiry' | 'qty' | 'free' | 'accepted' | 'rejected' | 'short' | 'unit' | 'ptr' | 'mrp' | 'tax' | 'hsn' | 'discount'

const FIELD_ORDER: GridField[] = ['product', 'batch', 'expiry', 'qty', 'free', 'accepted', 'rejected', 'short', 'unit', 'ptr', 'mrp', 'tax', 'hsn', 'discount']

interface GridIssue {
  code: string
  message: string
  rowIndex?: number
  field?: GridField
  /** Header focus target ('supplier' | 'invoiceNo' | ...) when rowIndex is undefined. */
  header?: string
  blocking: boolean
}

interface RowComputed {
  qty: number | null
  free: number | null
  accepted: number | null
  rejected: number | null
  short: number | null
  ptr: number | null
  mrp: number | null
  discount: number | null
  taxRateBp: number | null
  lineTotal: number | null
  taxable: number | null
  tax: number | null
  unitFactor: number
  baseAccepted: number | null
  mrpLimit: number | null
}

function rowKey(): string {
  return `row-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function parseWhole(raw: string): number | null {
  const value = raw.trim()
  if (value === '') return null
  if (!/^\d{1,7}$/.test(value)) return null
  return Number(value)
}

function parseTaxPercent(raw: string): number | null {
  const value = raw.trim()
  if (value === '') return null
  if (!/^\d{1,3}(\.\d{0,2})?$/.test(value)) return null
  const percent = Number(value)
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null
  return Math.round(percent * 100)
}

function roundHalfUp(numerator: number, denominator: number): number {
  if (denominator <= 0) return numerator
  return Math.floor((numerator * 2 + denominator) / (2 * denominator))
}

function taxPaise(taxable: number, rateBp: number): number {
  return taxable > 0 && rateBp > 0 ? Math.floor((taxable * rateBp + 5000) / 10000) : 0
}

function paiseToInput(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return ''
  return (paise / 100).toFixed(2)
}

function defaultUnitCode(units: ProductUnitView[], product: ProductSearchItem | null): string {
  const purchasable = units.filter((unit) => unit.canPurchase)
  const preferred =
    purchasable.find((unit) => unit.isDefaultPurchase) ??
    purchasable.find((unit) => product && unit.factorToBase === product.packSizeBase) ??
    purchasable[0] ??
    units[0]
  return preferred?.code ?? ''
}

function derivedUnitMrp(product: ProductSearchItem, unit: ProductUnitView | undefined): string {
  if (!product.mrpPaise || !unit) return ''
  return (roundHalfUp(product.mrpPaise * unit.factorToBase, product.packSizeBase || 1) / 100).toFixed(2)
}

function sourceMeta(line: PurchaseLine): { sourceLineTotalPaise: number | null; fromOcr: boolean } {
  const evidence = line.sourceEvidence && typeof line.sourceEvidence === 'object' ? (line.sourceEvidence as Record<string, unknown>) : null
  const raw = evidence?.sourceLineTotalPaise
  return {
    sourceLineTotalPaise: typeof raw === 'number' && Number.isFinite(raw) ? raw : null,
    fromOcr: Boolean(evidence && typeof evidence.rowNo === 'number'),
  }
}

function blankRow(): GridRowState {
  return {
    key: rowKey(),
    product: null,
    productId: null,
    productText: '',
    units: [],
    unitCode: '',
    batchNo: '',
    expiryDate: '',
    expiryPrecision: 'day',
    qtyUnits: '1',
    freeUnits: '0',
    acceptedUnits: '1',
    rejectedUnits: '0',
    shortUnits: '0',
    ptrRupees: '',
    mrpRupees: '',
    taxPercent: '',
    hsn: '',
    discountRupees: '0',
    sourceLineTotalPaise: null,
    fromOcr: false,
  }
}

function rowFromLine(line: PurchaseLine): GridRowState {
  const meta = sourceMeta(line)
  return {
    key: `edit-${line.id}`,
    product: null,
    productId: line.product_id,
    productText: line.product_name_text ?? '',
    units: [],
    unitCode: line.unit_code ?? '',
    batchNo: line.batch_no ?? '',
    expiryDate: line.expiry_date ?? '',
    expiryPrecision: line.expiry_precision === 'month' ? 'month' : 'day',
    qtyUnits: String(line.qty_units),
    freeUnits: String(line.free_units),
    acceptedUnits: String(line.accepted_units),
    rejectedUnits: String(line.rejected_units),
    shortUnits: String(line.short_units),
    ptrRupees: paiseToInput(line.ptr_paise),
    mrpRupees: paiseToInput(line.mrp_paise),
    taxPercent: String(line.tax_rate_bp / 100),
    hsn: line.hsn ?? '',
    discountRupees: paiseToInput(line.discount_paise),
    sourceLineTotalPaise: meta.sourceLineTotalPaise,
    fromOcr: meta.fromOcr,
  }
}

interface ImportPreviewLine {
  productId?: string | null
  productNameText?: string | null
  batchNo?: string | null
  expiryDate?: string | null
  expiryPrecision?: 'day' | 'month'
  qtyUnits?: number
  freeUnits?: number
  acceptedUnits?: number
  rejectedUnits?: number
  shortUnits?: number
  unitCode?: string | null
  ptrPaise?: number
  mrpPaise?: number
  discountPaise?: number
  taxRateBp?: number | null
  hsn?: string | null
}

interface ImportPreviewResult {
  filename: string
  format: 'csv' | 'xlsx'
  contentHash: string
  counts: { total: number; matched: number; ambiguous: number; unmatched: number; error: number; blocked: number }
  issues?: Array<{ code: string; message: string }>
  suggestedDraft: {
    supplierId: string
    invoiceNo: string
    invoiceDate: string
    paymentMode?: 'credit' | 'cash'
    declaredTotalPaise?: number | null
    shippingPaise?: number
    roundoffPaise?: number
    notes?: string | null
    lines: ImportPreviewLine[]
  } | null
}

/** Turn a CSV/XLSX preview draft line into an editable grid row (values stay visible/editable). */
function rowFromImportLine(line: ImportPreviewLine): GridRowState {
  const qty = line.qtyUnits ?? 0
  return {
    key: rowKey(),
    product: null,
    productId: line.productId ?? null,
    productText: line.productNameText ?? '',
    units: [],
    unitCode: line.unitCode ?? '',
    batchNo: line.batchNo ?? '',
    expiryDate: line.expiryDate ?? '',
    expiryPrecision: line.expiryPrecision === 'month' ? 'month' : 'day',
    qtyUnits: String(qty),
    freeUnits: String(line.freeUnits ?? 0),
    acceptedUnits: String(line.acceptedUnits ?? qty),
    rejectedUnits: String(line.rejectedUnits ?? 0),
    shortUnits: String(line.shortUnits ?? 0),
    ptrRupees: paiseToInput(line.ptrPaise ?? 0),
    mrpRupees: paiseToInput(line.mrpPaise ?? 0),
    taxPercent: String((line.taxRateBp ?? 0) / 100),
    hsn: line.hsn ?? '',
    discountRupees: paiseToInput(line.discountPaise ?? 0),
    sourceLineTotalPaise: null,
    fromOcr: false,
  }
}

function computeRow(row: GridRowState, businessDate: string): RowComputed {
  const qty = parseWhole(row.qtyUnits)
  const free = row.freeUnits.trim() === '' ? 0 : parseWhole(row.freeUnits)
  const accepted = row.acceptedUnits.trim() === '' ? null : parseWhole(row.acceptedUnits)
  const rejected = row.rejectedUnits.trim() === '' ? 0 : parseWhole(row.rejectedUnits)
  const short = row.shortUnits.trim() === '' ? 0 : parseWhole(row.shortUnits)
  const ptr = parseRupeesToPaise(row.ptrRupees)
  const mrp = parseRupeesToPaise(row.mrpRupees)
  const discount = row.discountRupees.trim() === '' ? 0 : parseRupeesToPaise(row.discountRupees)
  const taxRateBp = parseTaxPercent(row.taxPercent)
  const unit = row.units.find((item) => item.code === row.unitCode)
  const unitFactor = unit?.factorToBase ?? 1
  let lineTotal: number | null = null
  let taxable: number | null = null
  let tax: number | null = null
  if (qty !== null && ptr !== null && discount !== null && taxRateBp !== null) {
    taxable = Math.max(0, ptr * qty - discount)
    tax = taxPaise(taxable, taxRateBp)
    lineTotal = taxable + tax
  }
  let mrpLimit: number | null = null
  if (row.product && mrp !== null && mrp > 0) {
    mrpLimit = roundHalfUp(mrp * unitFactor, row.product.packSizeBase || 1)
  }
  const baseAccepted = accepted !== null ? accepted * unitFactor : null
  return { qty, free, accepted, rejected, short, ptr, mrp, discount, taxRateBp, lineTotal, taxable, tax, unitFactor, baseAccepted, mrpLimit }
}

const HEADER_FIELD_KEYS: Record<string, string> = {
  supplierId: 'supplier',
  invoiceNo: 'invoiceNo',
  invoiceDate: 'invoiceDate',
  paymentMode: 'paymentMode',
  declaredTotalPaise: 'declaredTotal',
  shippingPaise: 'shipping',
  roundoffPaise: 'roundoff',
  notes: 'notes',
}

const SERVER_FIELD_MAP: Record<string, GridField> = {
  productId: 'product',
  productNameText: 'product',
  batchNo: 'batch',
  expiryDate: 'expiry',
  expiryPrecision: 'expiry',
  qtyUnits: 'qty',
  freeUnits: 'free',
  acceptedUnits: 'accepted',
  rejectedUnits: 'rejected',
  shortUnits: 'short',
  unitCode: 'unit',
  ptrPaise: 'ptr',
  mrpPaise: 'mrp',
  taxRateBp: 'tax',
  hsn: 'hsn',
  discountPaise: 'discount',
}

export default function PurchaseGridEditor({ mode, initialDetail, suppliers, businessDate, onCancel, onSaved, onOpenSuppliers }: PurchaseGridEditorProps) {
  const activeSuppliers = suppliers.filter((supplier) => supplier.active)
  const [supplierId, setSupplierId] = useState(initialDetail?.purchase.supplier_id ?? '')
  const [invoiceNo, setInvoiceNo] = useState(initialDetail?.purchase.invoice_no ?? '')
  const [invoiceDate, setInvoiceDate] = useState(initialDetail?.purchase.invoice_date ?? businessDate)
  const [paymentMode, setPaymentMode] = useState<'credit' | 'cash'>(initialDetail?.purchase.payment_mode ?? 'credit')
  const [declaredTotal, setDeclaredTotal] = useState(paiseToInput(initialDetail?.purchase.declared_total_paise ?? null))
  const [shipping, setShipping] = useState(paiseToInput(initialDetail?.purchase.shipping_paise ?? 0))
  const [roundoff, setRoundoff] = useState(paiseToInput(initialDetail?.purchase.roundoff_paise ?? 0))
  const [notes, setNotes] = useState(initialDetail?.purchase.notes ?? '')
  const [rows, setRows] = useState<GridRowState[]>(() => (initialDetail ? initialDetail.lines.map(rowFromLine) : [blankRow()]))
  const [editingProductIndex, setEditingProductIndex] = useState<number | null>(null)
  const [search, setSearch] = useState<{ rowKey: string; term: string; items: ProductSearchItem[]; loading: boolean; error: string } | null>(null)
  const [issues, setIssues] = useState<GridIssue[]>([])
  const [attempted, setAttempted] = useState(false)
  const [issueCursor, setIssueCursor] = useState(0)
  const [saveError, setSaveError] = useState('')
  const [saving, setSaving] = useState<'validate' | 'draft' | null>(null)
  const [duplicateInvoice, setDuplicateInvoice] = useState<Array<{ id: string; invoiceNo: string; status: string; supplierName?: string; invoiceDate: string; totalPaise: number }>>([])
  const [hydrating, setHydrating] = useState(false)
  const [hydrateTick, setHydrateTick] = useState(0)
  const [importing, setImporting] = useState(false)
  const [importNotice, setImportNotice] = useState('')
  const [importError, setImportError] = useState('')
  const [importMeta, setImportMeta] = useState<{ filename: string; contentHash: string; format: string } | null>(null)
  const importInputRef = useRef<HTMLInputElement | null>(null)

  const fieldRefs = useRef<Record<string, HTMLElement | null>>({})
  const rowsRef = useRef(rows)
  rowsRef.current = rows
  const searchSeq = useRef(0)
  const hydrationRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)
  useEffect(() => {
    return () => {
      mountedRef.current = false
    }
  }, [])

  const setHeaderRef = (key: string) => (el: HTMLElement | null) => {
    fieldRefs.current[`h:${key}`] = el
  }
  const setFieldRef = (index: number, field: GridField) => (el: HTMLElement | null) => {
    fieldRefs.current[`${index}:${field}`] = el
  }

  const registerIssue = useCallback((next: GridIssue[]) => {
    setIssues(next)
    setIssueCursor(0)
  }, [])

  /* ---------------------------------------------------------------- */
  /* Hydrate catalogue product + pack units when editing an existing   */
  /* draft (values from the draft stay authoritative).                 */
  /* ---------------------------------------------------------------- */
  useEffect(() => {
    const pending = rowsRef.current.filter((row) => row.productId && !row.product && !hydrationRef.current.has(row.key))
    if (pending.length === 0) return
    let alive = true
    setHydrating(true)
    ;(async () => {
      for (const row of pending) {
        hydrationRef.current.add(row.key)
        try {
          const detail = await api<ProductDetailResponse>(`/products/${row.productId}`)
          if (!alive || !mountedRef.current) return
          const product: ProductSearchItem = {
            ...detail.product,
            mrpPaise: null,
            rule: detail.currentRule ? { hsn: detail.currentRule.hsn, gstRateBp: detail.currentRule.gstRateBp, schedule: '', classificationVerified: true } : null,
          }
          setRows((current) =>
            current.map((item) =>
              item.key === row.key
                ? {
                    ...item,
                    product,
                    units: detail.units,
                    // Keep the draft's unit/MRP/GST; only fill a blank unit label.
                    unitCode: item.unitCode || defaultUnitCode(detail.units, product),
                  }
                : item,
            ),
          )
        } catch {
          /* keep productId + text so the row can still be saved/corrected */
        }
      }
      if (alive && mountedRef.current) setHydrating(false)
    })()
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialDetail, hydrateTick])

  /* ---------------------------------------------------------------- */
  /* Autofocus the primary input on entering the workflow.            */
  /* ---------------------------------------------------------------- */
  useEffect(() => {
    const timer = window.setTimeout(() => {
      if (mode === 'create' && !initialDetail?.purchase.supplier_id && supplierId === '') {
        fieldRefs.current['h:supplier']?.focus({ preventScroll: true })
      } else {
        const first = mode === 'edit' ? 'batch' : 'product'
        fieldRefs.current[`0:${first}`]?.focus({ preventScroll: true })
      }
    }, 120)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  /* ---------------------------------------------------------------- */
  /* Indexed medicine lookup (debounced) for the active search cell.    */
  /* ---------------------------------------------------------------- */
  useEffect(() => {
    if (!search || search.term.trim() === '') return
    const seq = ++searchSeq.current
    const term = search.term.trim()
    const rowKeyValue = search.rowKey
    const timer = window.setTimeout(() => {
      setSearch((current) => (current && current.rowKey === rowKeyValue ? { ...current, loading: true, error: '' } : current))
      api<ProductSearchResponse>(`/products?status=active&limit=8&q=${encodeURIComponent(term)}`)
        .then((result) => {
          if (seq !== searchSeq.current) return
          setSearch((current) => (current && current.rowKey === rowKeyValue ? { ...current, loading: false, items: result.items, error: '' } : current))
        })
        .catch((err) => {
          if (seq !== searchSeq.current) return
          setSearch((current) => (current && current.rowKey === rowKeyValue ? { ...current, loading: false, items: [], error: errorMessage(err) } : current))
        })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [search?.term, search?.rowKey])

  /* ---------------------------------------------------------------- */
  /* Warn on a probable duplicate supplier invoice (non-blocking).      */
  /* ---------------------------------------------------------------- */
  useEffect(() => {
    const trimmed = invoiceNo.trim()
    if (trimmed.length < 3 || !supplierId) {
      setDuplicateInvoice([])
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      api<{ items: Array<{ id: string; invoice_no: string; invoice_date: string; status: string; total_paise: number; supplier_id: string; supplier_name?: string }> }>(
        `/purchases?q=${encodeURIComponent(trimmed)}&limit=20`,
      )
        .then((result) => {
          if (cancelled) return
          const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, '')
          const matches = result.items
            .filter((item) => item.id !== initialDetail?.purchase.id && item.supplier_id === supplierId && norm(item.invoice_no) === norm(trimmed) && (item.status === 'draft' || item.status === 'posted'))
            .map((item) => ({ id: item.id, invoiceNo: item.invoice_no, status: item.status, supplierName: item.supplier_name, invoiceDate: item.invoice_date, totalPaise: item.total_paise }))
          setDuplicateInvoice(matches)
        })
        .catch(() => {
          /* duplicate hint is advisory; server still blocks duplicates at post */
        })
    }, 350)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [invoiceNo, supplierId, initialDetail?.purchase.id])

  /* ---------------------------------------------------------------- */
  /* Live totals + source/declared reconciliation.                     */
  /* ---------------------------------------------------------------- */
  const computedRows = useMemo(() => rows.map((row) => computeRow(row, businessDate)), [rows, businessDate])
  const computedTotalPaise = useMemo(() => {
    if (rows.length === 0 || computedRows.some((row) => row.lineTotal === null)) return null
    return computedRows.reduce((sum, row) => sum + (row.lineTotal ?? 0), 0)
  }, [computedRows, rows.length])
  const subtotalPaise = computedRows.reduce((sum, row) => sum + (row.ptr !== null && row.qty !== null ? row.ptr * row.qty : 0), 0)
  const discountPaise = computedRows.reduce((sum, row) => sum + (row.discount ?? 0), 0)
  const taxTotalPaise = computedRows.reduce((sum, row) => sum + (row.tax ?? 0), 0)
  const shippingPaise = shipping.trim() === '' ? 0 : parseRupeesToPaise(shipping)
  const roundoffPaise = roundoff.trim() === '' ? 0 : parseRupeesToPaise(roundoff)
  const declaredPaise = declaredTotal.trim() === '' ? null : parseRupeesToPaise(declaredTotal)
  const computedGrandTotalPaise = computedTotalPaise === null || shippingPaise === null || roundoffPaise === null ? null : computedTotalPaise + shippingPaise + roundoffPaise
  const differencePaise = declaredPaise !== null && computedGrandTotalPaise !== null ? declaredPaise - computedGrandTotalPaise : null
  const acceptedBaseUnits = computedRows.reduce((sum, row) => sum + (row.baseAccepted ?? 0), 0)
  const sourceRowSum = useMemo(() => {
    const values = rows.map((row) => row.sourceLineTotalPaise).filter((value): value is number => value !== null)
    return values.length > 0 ? values.reduce((sum, value) => sum + value, 0) : null
  }, [rows])

  /* ---------------------------------------------------------------- */
  /* Client validation (mirrors the authoritative server checks).      */
  /* ---------------------------------------------------------------- */
  const validate = useCallback((): { blocking: GridIssue[]; warnings: GridIssue[] } => {
    const blocking: GridIssue[] = []
    const warnings: GridIssue[] = []
    if (!supplierId) blocking.push({ code: 'SUPPLIER_REQUIRED', message: 'Choose the supplier this bill belongs to.', header: 'supplier', blocking: true })
    if (invoiceNo.trim() === '') blocking.push({ code: 'INVOICE_NO_REQUIRED', message: 'Enter the supplier invoice number.', header: 'invoiceNo', blocking: true })
    if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) blocking.push({ code: 'INVALID_INVOICE_DATE', message: 'Enter the invoice date as YYYY-MM-DD.', header: 'invoiceDate', blocking: true })
    if (declaredTotal.trim() !== '' && declaredPaise === null) blocking.push({ code: 'INVALID_DECLARED_TOTAL', message: 'Declared bill total must be a rupee amount such as 868.00, or blank.', header: 'declaredTotal', blocking: true })
    if (shipping.trim() !== '' && shippingPaise === null) blocking.push({ code: 'INVALID_SHIPPING', message: 'Shipping must be a rupee amount such as 0.00.', header: 'shipping', blocking: true })
    if (roundoff.trim() !== '' && roundoffPaise === null) blocking.push({ code: 'INVALID_ROUNDOFF', message: 'Round-off must be a rupee amount (use a minus sign if needed).', header: 'roundoff', blocking: true })
    if (rows.length === 0) blocking.push({ code: 'NO_LINES', message: 'Add at least one purchase line.', blocking: true })

    const seenLines = new Map<string, number>()
    rows.forEach((row, index) => {
      const c = computedRows[index]
      const rowNo = index + 1
      const push = (code: string, message: string, field: GridField, isBlocking = true) => {
        const issue: GridIssue = { code, message, rowIndex: index, field, blocking: isBlocking }
        if (isBlocking) blocking.push(issue)
        else warnings.push(issue)
      }
      if (!row.product && !row.productId) {
        if (row.productText.trim()) push('PRODUCT_UNMATCHED', 'Medicine needs a catalogue match — pick it from the lookup.', 'product')
        else push('PRODUCT_REQUIRED', 'Select a medicine from the catalogue.', 'product')
      }
      if (row.batchNo.trim() === '') push('BATCH_REQUIRED', 'Batch number is required.', 'batch')
      if (row.expiryDate.trim() === '') push('EXPIRY_REQUIRED', 'Expiry date is required.', 'expiry')
      else if (!/^\d{4}-\d{2}-\d{2}$/.test(row.expiryDate.trim())) push('INVALID_EXPIRY', 'Expiry date must be a real date (YYYY-MM-DD).', 'expiry')
      else if (row.expiryDate.trim() <= businessDate) push('EXPIRY_NOT_FUTURE', `Expiry ${row.expiryDate} must be after the store business date ${businessDate}.`, 'expiry')
      if (c.qty === null || c.qty < 1) {
        push('INVALID_QTY', 'Billed qty must be a positive whole number.', 'qty')
      }
      if (c.free === null) push('INVALID_FREE_QTY', 'Free qty must be a non-negative whole number.', 'free')
      if (c.accepted === null || c.accepted < 0) push('INVALID_ACCEPTED_QTY', 'Accepted qty must be a non-negative whole number.', 'accepted')
      if (c.rejected === null) push('INVALID_REJECTED_QTY', 'Rejected qty must be a non-negative whole number.', 'rejected')
      if (c.short === null) push('INVALID_SHORT_QTY', 'Short qty must be a non-negative whole number.', 'short')
      if (c.qty !== null && c.accepted !== null && c.accepted > c.qty) push('ACCEPTED_EXCEEDS_BILLED', `Accepted qty (${c.accepted}) cannot exceed billed qty (${c.qty}).`, 'accepted')
      if (c.qty !== null && c.accepted !== null && c.rejected !== null && c.short !== null) {
        const accounted = c.accepted + c.rejected + c.short
        if (accounted > c.qty) push('QUANTITY_EXCEEDS_BILLED', `Accepted + rejected + short (${accounted}) cannot exceed billed qty (${c.qty}).`, 'accepted')
        else if (accounted < c.qty) push('UNACCOUNTED_QUANTITY', `${c.qty - accounted} billed unit(s) are not marked accepted, rejected or short.`, 'accepted', false)
      }
      if (c.ptr === null) push('INVALID_PTR', 'PTR must be a rupee amount such as 24.00.', 'ptr')
      if (c.mrp === null || c.mrp <= 0) push('INVALID_MRP', 'MRP must be a positive rupee amount such as 30.00.', 'mrp')
      if (c.discount === null) push('INVALID_DISCOUNT', 'Discount must be a rupee amount (0 if none).', 'discount')
      if (c.taxRateBp === null) push('INVALID_TAX_RATE', 'GST % is required — enter 0, 5, 12 or 18 (or the bill rate).', 'tax')
      if (c.ptr !== null && c.qty !== null && c.discount !== null && c.discount > c.ptr * c.qty) {
        push('DISCOUNT_EXCEEDS_GROSS', `Discount ${formatINR(c.discount)} cannot exceed the line gross ${formatINR(c.ptr * c.qty)}.`, 'discount')
      }
      if (c.mrpLimit !== null && c.ptr !== null && c.ptr > c.mrpLimit) {
        push('PTR_ABOVE_MRP', `PTR ${formatINR(c.ptr)} exceeds the MRP-derived value ${formatINR(c.mrpLimit)} for this pack.`, 'ptr')
      }
      // Duplicate-line warning: same catalogue product + batch + expiry (and unit).
      const fingerprint = row.product || row.productId ? `${row.product?.id ?? row.productId}|${row.batchNo.trim().toLowerCase()}|${row.expiryDate.trim()}|${row.unitCode}` : ''
      if (fingerprint && seenLines.has(fingerprint)) {
        push('DUPLICATE_LINE', `Line ${index + 1} repeats line ${(seenLines.get(fingerprint) ?? 0) + 1} (same medicine, batch, expiry and unit).`, 'product', false)
      } else if (fingerprint) {
        seenLines.set(fingerprint, index)
      }
    })

    if (declaredPaise !== null && computedGrandTotalPaise !== null) {
      const diff = declaredPaise - computedGrandTotalPaise
      if (Math.abs(diff) > 1) {
        blocking.push({
          code: 'TOTAL_MISMATCH',
          message: `Declared bill total ${formatINR(declaredPaise)} differs from the computed total ${formatINR(computedGrandTotalPaise)} by ${formatINR(diff)}. Correct the lines, shipping or bill total.`,
          header: 'declaredTotal',
          blocking: true,
        })
      } else if (diff !== 0) {
        warnings.push({
          code: 'TOTAL_TOLERANCE_APPLIED',
          message: `A ${Math.abs(diff)} paise rounding tolerance applies; the posted payable stays the computed total ${formatINR(computedGrandTotalPaise)}.`,
          header: 'declaredTotal',
          blocking: false,
        })
      }
    }
    return { blocking, warnings }
  }, [supplierId, invoiceNo, invoiceDate, declaredTotal, declaredPaise, shipping, shippingPaise, roundoff, roundoffPaise, rows, computedRows, computedGrandTotalPaise, businessDate])

  const liveValidation = useMemo(() => validate(), [validate])
  const visibleIssues = attempted ? liveValidation.blocking : []
  const visibleWarnings = attempted || liveValidation.warnings.some((issue) => issue.code === 'DUPLICATE_LINE' || issue.code === 'TOTAL_TOLERANCE_APPLIED') ? liveValidation.warnings : []

  /* ---------------------------------------------------------------- */
  /* Focus + keyboard movement.                                        */
  /* ---------------------------------------------------------------- */
  const focusKey = (key: string) => {
    const el = fieldRefs.current[key]
    if (!el) return
    el.focus({ preventScroll: true })
    el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'auto' })
  }

  const focusIssue = useCallback((issue: GridIssue) => {
    if (issue.rowIndex !== undefined && issue.field) {
      let el = fieldRefs.current[`${issue.rowIndex}:${issue.field}`]
      // A mapped row's product cell is a "Change" button; missing-product rows own a search input.
      if (!el) el = fieldRefs.current[`${issue.rowIndex}:product`]
      if (el) {
        el.focus({ preventScroll: true })
        el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'auto' })
        return
      }
      return
    }
    if (issue.header) {
      focusKey(`h:${issue.header}`)
    }
  }, [])

  const jumpToNextIssue = () => {
    const list = liveValidation.blocking
    if (list.length === 0) return
    const next = list[issueCursor % list.length]
    setIssueCursor((cursor) => cursor + 1)
    if (next) focusIssue(next)
  }

  const focusCell = (index: number, field: GridField) => {
    const apply = () => {
      const el = fieldRefs.current[`${index}:${field}`]
      if (!el) return false
      el.focus({ preventScroll: true })
      el.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'auto' })
      return true
    }
    // Focus synchronously when the target cell already exists so fast keyboard
    // sequences (Enter then type) never race a timer. Cells that appear only
    // after a state change (e.g. Batch after choosing a medicine) retry once.
    if (!apply()) window.setTimeout(apply, 20)
  }

  const stepCell = (index: number, field: GridField, direction: 1 | -1) => {
    const pos = FIELD_ORDER.indexOf(field)
    let nextIndex = index
    let nextPos = pos + direction
    if (nextPos >= FIELD_ORDER.length) {
      nextPos = 0
      nextIndex = index + 1
      if (nextIndex >= rowsRef.current.length) {
        // Enter in the last cell adds a row and moves to its first cell.
        const added = blankRow()
        setRows((current) => [...current, added])
        window.setTimeout(() => focusCell(rowsRef.current.length - 1, 'product'), 30)
        return
      }
    } else if (nextPos < 0) {
      nextPos = FIELD_ORDER.length - 1
      nextIndex = index - 1
      if (nextIndex < 0) return
    }
    const nextField = FIELD_ORDER[nextPos]
    if (nextField === 'product' && rowsRef.current[nextIndex]?.product) {
      // Product cell has a "Change" button when a product is selected.
      focusCell(nextIndex, 'product')
    } else if (nextField === 'product' && rowsRef.current[nextIndex] && !rowsRef.current[nextIndex].product) {
      // Opening the lookup for the previous/next row's empty product cell.
      window.setTimeout(() => {
        setEditingProductIndex(nextIndex)
        setSearch({ rowKey: rowsRef.current[nextIndex]!.key, term: '', items: [], loading: false, error: '' })
        focusCell(nextIndex, 'product')
      }, 0)
    } else {
      focusCell(nextIndex, nextField)
    }
  }

  const gridKeyDown = (event: KeyboardEvent<HTMLElement>, index: number, field: GridField) => {
    if (event.key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.shiftKey) {
      event.preventDefault()
      stepCell(index, field, -1)
    } else {
      event.preventDefault()
      stepCell(index, field, 1)
    }
  }

  const headerKeyDown = (event: KeyboardEvent<HTMLElement>, nextKey: string | null) => {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    if (nextKey) focusKey(`h:${nextKey}`)
    else focusCell(0, 'product')
  }

  /* ---------------------------------------------------------------- */
  /* Row mutations.                                                    */
  /* ---------------------------------------------------------------- */
  const patchRow = (index: number, patch: Partial<GridRowState>) => {
    setRows((current) =>
      current.map((row, i) => {
        if (i !== index) return row
        const next = { ...row, ...patch }
        if (patch.acceptedUnits === undefined) {
          const autoAccepted = row.acceptedUnits === '' || row.acceptedUnits === row.qtyUnits
          if (autoAccepted && (patch.qtyUnits !== undefined || patch.rejectedUnits !== undefined || patch.shortUnits !== undefined)) {
            const qty = parseWhole(next.qtyUnits) ?? 0
            const rejected = parseWhole(next.rejectedUnits) ?? 0
            const short = parseWhole(next.shortUnits) ?? 0
            next.acceptedUnits = String(Math.max(0, qty - rejected - short))
          }
        }
        return next
      }),
    )
  }

  const chooseProduct = async (index: number, product: ProductSearchItem) => {
    setIssues([])
    setAttempted(false)
    setEditingProductIndex(null)
    setSearch(null)
    patchRow(index, { product, productId: product.id, productText: product.name, units: [], unitCode: '', mrpRupees: '', taxPercent: product.rule ? String(product.rule.gstRateBp / 100) : '', hsn: product.rule?.hsn ?? '' })
    focusCell(index, 'batch')
    try {
      const detail = await api<ProductDetailResponse>(`/products/${product.id}`)
      const units = detail.units
      const unitCode = defaultUnitCode(units, product)
      const unit = units.find((item) => item.code === unitCode)
      setRows((current) =>
        current.map((row, i) =>
          i === index && row.productId === product.id
            ? {
                ...row,
                units,
                unitCode,
                taxPercent: detail.currentRule ? String(detail.currentRule.gstRateBp / 100) : row.taxPercent,
                hsn: detail.currentRule?.hsn ?? row.hsn,
                mrpRupees: row.mrpRupees !== '' ? row.mrpRupees : derivedUnitMrp(product, unit),
              }
            : row,
        ),
      )
    } catch {
      /* Product stays selected; the server still validates pack/unit rules. */
    }
  }

  const changeUnit = (index: number, code: string) => {
    setRows((current) =>
      current.map((row, i) => {
        if (i !== index) return row
        const unit = row.units.find((item) => item.code === code)
        return { ...row, unitCode: code, mrpRupees: row.product ? derivedUnitMrp(row.product, unit) || row.mrpRupees : row.mrpRupees }
      }),
    )
  }

  const addRow = (focus = true) => {
    const added = blankRow()
    setRows((current) => [...current, added])
    setEditingProductIndex(rowsRef.current.length)
    setSearch({ rowKey: added.key, term: '', items: [], loading: false, error: '' })
    if (focus) window.setTimeout(() => focusCell(rowsRef.current.length, 'product'), 30)
  }

  const duplicateRow = (index: number) => {
    const source = rowsRef.current[index]
    if (!source) return
    const copy: GridRowState = { ...source, key: rowKey() }
    setRows((current) => [...current.slice(0, index + 1), copy, ...current.slice(index + 1)])
    setAttempted(false)
    focusCell(index + 1, 'qty')
  }

  const removeRow = (index: number) => {
    if (rowsRef.current.length <= 1) return
    setRows((current) => current.filter((_, i) => i !== index))
    setAttempted(false)
    focusCell(Math.max(0, index - 1), 'product')
  }

  const onSearchInput = (index: number, term: string) => {
    const row = rowsRef.current[index]
    if (!row) return
    setSearch({ rowKey: row.key, term, items: search?.rowKey === row.key ? search.items : [], loading: false, error: '' })
    if (row.product && term !== row.product.name) {
      patchRow(index, { product: null, productId: null, units: [], unitCode: '', productText: term })
    } else if (!row.product) {
      patchRow(index, { productText: term })
    }
  }

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>, index: number) => {
    if (event.key !== 'Enter' || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.shiftKey) {
      event.preventDefault()
      stepCell(index, 'product', -1)
      return
    }
    if (search && search.rowKey === rowsRef.current[index]?.key && search.term.trim() !== '' && search.items.length > 0) {
      event.preventDefault()
      void chooseProduct(index, search.items[0])
      return
    }
    event.preventDefault()
    stepCell(index, 'product', 1)
  }

  /* ---------------------------------------------------------------- */
  /* Build payload + save.                                             */
  /* ---------------------------------------------------------------- */
  const buildLines = (lenient: boolean): Array<Record<string, unknown>> =>
    rows.map((row) => {
      const c = computeRow(row, businessDate)
      return {
        productId: row.product?.id ?? row.productId ?? null,
        productNameText: row.product?.name ?? (row.productText.trim() || null),
        batchNo: row.batchNo.trim() || null,
        expiryDate: row.expiryDate.trim() || null,
        expiryPrecision: row.expiryPrecision,
        qtyUnits: c.qty ?? (lenient ? 0 : 0),
        freeUnits: c.free ?? 0,
        acceptedUnits: c.accepted === null ? (lenient ? 0 : undefined) : c.accepted,
        rejectedUnits: c.rejected ?? 0,
        shortUnits: c.short ?? 0,
        unitCode: row.unitCode || undefined,
        ptrPaise: c.ptr ?? 0,
        mrpPaise: c.mrp ?? 0,
        discountPaise: c.discount ?? 0,
        taxRateBp: c.taxRateBp === null ? undefined : c.taxRateBp,
        hsn: row.hsn.trim() === '' ? undefined : row.hsn.trim(),
      }
    })

  const payload = (lenient: boolean) => ({
    supplierId,
    invoiceNo: invoiceNo.trim(),
    invoiceDate,
    paymentMode,
    declaredTotalPaise: declaredTotal.trim() === '' ? null : (declaredPaise ?? null),
    shippingPaise: shippingPaise ?? 0,
    roundoffPaise: roundoffPaise ?? 0,
    notes: notes.trim() === '' ? null : notes.trim(),
    ...(mode === 'create' && importMeta ? { source: 'csv_import', sourceFilename: importMeta.filename, sourceFingerprint: importMeta.contentHash } : {}),
    lines: buildLines(lenient),
  })

  const mapServerIssues = (serverIssues: ValidationIssue[]): GridIssue[] =>
    serverIssues.map((issue) => {
      const rowIndex = typeof issue.lineNo === 'number' ? issue.lineNo - 1 : undefined
      if (rowIndex !== undefined) {
        return {
          code: issue.code,
          message: issue.message,
          rowIndex,
          field: issue.field ? SERVER_FIELD_MAP[issue.field] ?? 'product' : 'product',
          blocking: true,
        }
      }
      const header = issue.field ? HEADER_FIELD_KEYS[issue.field] : undefined
      return { code: issue.code, message: issue.message, header: header ?? 'invoiceNo', blocking: true }
    })

  /** CSV/XLSX import: read-only preview -> rows into this same editable grid. */
  const handleImportFile = async (file: File | null | undefined) => {
    if (!file) return
    setImportError('')
    setImportNotice('')
    if (!supplierId) {
      setImportError('Choose the supplier first — CSV/XLSX row matching uses that supplier’s codes and mappings.')
      if (importInputRef.current) importInputRef.current.value = ''
      return
    }
    setImporting(true)
    try {
      const buffer = await file.arrayBuffer()
      const bytes = new Uint8Array(buffer)
      let binary = ''
      for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...Array.from(bytes.subarray(offset, offset + 0x8000)))
      }
      const base64 = btoa(binary)
      const result = await api<ImportPreviewResult>('/purchases/import-preview', {
        method: 'POST',
        body: {
          filename: file.name,
          contentBase64: base64,
          supplierId,
          invoiceNo: invoiceNo.trim() || undefined,
          invoiceDate: /^\d{4}-\d{2}-\d{2}$/.test(invoiceDate) ? invoiceDate : undefined,
        },
      })
      const draft = result.suggestedDraft
      if (!draft || !Array.isArray(draft.lines) || draft.lines.length === 0) {
        const firstIssue = result.issues?.[0]?.message ?? 'The file did not contain any importable invoice rows.'
        setImportError(`Import preview could not load rows: ${firstIssue}`)
        return
      }
      const importedRows = draft.lines.map(rowFromImportLine)
      setSupplierId(draft.supplierId || supplierId)
      setInvoiceNo(draft.invoiceNo || invoiceNo)
      setInvoiceDate(draft.invoiceDate || invoiceDate)
      setPaymentMode(draft.paymentMode ?? 'credit')
      setDeclaredTotal(paiseToInput(draft.declaredTotalPaise ?? null))
      setShipping(paiseToInput(draft.shippingPaise ?? 0))
      setRoundoff(paiseToInput(draft.roundoffPaise ?? 0))
      setNotes(draft.notes ?? '')
      setRows(importedRows)
      setImportMeta({ filename: result.filename, contentHash: result.contentHash, format: result.format })
      setImportNotice(
        `Imported ${importedRows.length} row(s) from ${result.filename} (${result.format.toUpperCase()}) — ${result.counts.matched} matched, ${result.counts.ambiguous} ambiguous, ${result.counts.unmatched} unmatched, ${result.counts.error} error. Review, correct and validate before saving.`,
      )
      setAttempted(false)
      setIssues([])
      setEditingProductIndex(null)
      setSearch(null)
      setHydrateTick((tick) => tick + 1)
      window.setTimeout(() => focusCell(0, 'batch'), 140)
    } catch (err) {
      setImportError(errorMessage(err))
    } finally {
      setImporting(false)
      if (importInputRef.current) importInputRef.current.value = ''
    }
  }

  const save = async (kind: 'validate' | 'draft') => {
    setSaveError('')
    setAttempted(true)
    const validation = validate()
    if (kind === 'validate' && validation.blocking.length > 0) {
      registerIssue(validation.blocking)
      setSaveError('')
      window.setTimeout(() => {
        const first = validation.blocking[0]
        if (first) focusIssue(first)
      }, 30)
      return
    }
    setSaving(kind)
    try {
      const body = payload(kind === 'draft')
      const result =
        mode === 'edit' && initialDetail
          ? await api<PurchaseDetail>(`/purchases/${initialDetail.purchase.id}`, { method: 'PATCH', body })
          : await api<PurchaseDetail>('/purchases', { method: 'POST', body })
      if (kind === 'validate') {
        const serverBlocking = result.validation.valid ? [] : mapServerIssues(result.validation.errors)
        if (serverBlocking.length > 0) {
          registerIssue(serverBlocking)
          window.setTimeout(() => {
            const first = serverBlocking[0]
            if (first) focusIssue(first)
          }, 30)
          setAttempted(true)
          return
        }
        onSaved(result, 'validated')
        return
      }
      onSaved(result, 'draft')
    } catch (err) {
      setSaveError(errorMessage(err))
    } finally {
      if (mountedRef.current) setSaving(null)
    }
  }

  const onEditorKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      if (!saving) void save('validate')
    }
  }

  const activeSearch = search
  const searchRowIndex = activeSearch ? rows.findIndex((row) => row.key === activeSearch.rowKey) : -1
  const searchRow = searchRowIndex >= 0 ? rows[searchRowIndex] : null
  const supplierMissing = activeSuppliers.length === 0

  if (supplierMissing) {
    return (
      <section className="panel supply-create-panel" aria-label="New purchase draft">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">PUR-02</span>
            <h3>New purchase draft</h3>
          </div>
        </div>
        <Alert tone="warning" title="No active suppliers are available">
          A purchase draft needs an active supplier from the supplier master. Add or reactivate a supplier first.
          <div className="supply-alert-action">
            <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenSuppliers}>
              <Icon name="suppliers" size={15} /> Open suppliers
            </button>
          </div>
        </Alert>
        <div className="form-actions">
          <span className="form-actions-spacer" />
          <button type="button" className="btn btn-secondary" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </section>
    )
  }

  const moneyStatusTone = differencePaise === null ? 'neutral' : Math.abs(differencePaise) <= 1 ? 'good' : 'bad'
  const moneyStatusLabel =
    computedGrandTotalPaise === null
      ? 'Totals incomplete'
      : declaredPaise === null
        ? 'No bill total entered — computed total will be used'
        : differencePaise === 0
          ? 'Source total matches computed total'
          : Math.abs(differencePaise ?? 0) <= 1
            ? '1 paise tolerance applied'
            : `Difference ${formatINR(differencePaise)} vs source`

  return (
    <div onKeyDown={onEditorKeyDown}>
      <section className="panel supply-create-panel pgrid-panel" aria-label={mode === 'edit' ? 'Edit purchase draft' : 'New purchase draft'}>
        <div className="panel-heading">
          <div>
            <span className="eyebrow">{mode === 'edit' ? 'PUR-02 · edit draft' : 'PUR-02 · PUR-04'}</span>
            <h3>{mode === 'edit' ? `Edit purchase draft${initialDetail ? ` · ${initialDetail.purchase.invoice_no}` : ''}` : 'New purchase draft'}</h3>
            <p className="panel-sub">
              Type the bill header, then fill the grid. Enter moves to the next cell, Shift+Enter goes back, Tab moves between fields and Ctrl+Enter runs save &amp; validate. Catalogue defaults (unit, MRP, GST, HSN) are
              prefilled, visible and editable; batch, expiry and PTR are never guessed. Your entries stay on screen when validation fails.
            </p>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} disabled={saving !== null}>
            Cancel
          </button>
        </div>

        {saveError && (
          <Alert tone="error" title="Purchase draft could not be saved" onDismiss={() => setSaveError('')}>
            {saveError}
          </Alert>
        )}

        <div className="form-grid form-grid-three pgrid-header-fields">
          <div className="field">
            <label htmlFor="purchase-supplier">
              Supplier<span className="required-mark" aria-hidden="true"> *</span>
            </label>
            <select
              id="purchase-supplier"
              name="purchaseSupplier"
              ref={setHeaderRef('supplier') as unknown as React.Ref<HTMLSelectElement>}
              value={supplierId}
              onChange={(event) => setSupplierId(event.target.value)}
              onKeyDown={(event) => headerKeyDown(event, 'invoiceNo')}
              required
            >
              <option value="">Choose an active supplier…</option>
              {activeSuppliers.map((supplier) => (
                <option key={supplier.id} value={supplier.id}>
                  {supplier.name} ({supplier.code})
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="purchase-invoice-no">
              Supplier invoice number<span className="required-mark" aria-hidden="true"> *</span>
            </label>
            <input
              id="purchase-invoice-no"
              name="purchaseInvoiceNo"
              ref={setHeaderRef('invoiceNo') as unknown as React.Ref<HTMLInputElement>}
              value={invoiceNo}
              onChange={(event) => setInvoiceNo(event.target.value)}
              onKeyDown={(event) => headerKeyDown(event, 'invoiceDate')}
              placeholder="e.g. DD/2026/0043"
              autoComplete="off"
            />
          </div>
          <div className="field">
            <label htmlFor="purchase-invoice-date">
              Invoice date<span className="required-mark" aria-hidden="true"> *</span>
            </label>
            <input
              id="purchase-invoice-date"
              name="purchaseInvoiceDate"
              type="date"
              ref={setHeaderRef('invoiceDate') as unknown as React.Ref<HTMLInputElement>}
              value={invoiceDate}
              onChange={(event) => setInvoiceDate(event.target.value)}
              onKeyDown={(event) => headerKeyDown(event, 'paymentMode')}
            />
          </div>
          <div className="field">
            <label htmlFor="purchase-payment-mode">Payment mode</label>
            <select
              id="purchase-payment-mode"
              name="purchasePaymentMode"
              ref={setHeaderRef('paymentMode') as unknown as React.Ref<HTMLSelectElement>}
              value={paymentMode}
              onChange={(event) => setPaymentMode(event.target.value as 'credit' | 'cash')}
            >
              <option value="credit">Credit (supplier payable)</option>
              <option value="cash">Cash (needs an open shift)</option>
            </select>
            <span className="field-hint">Cash purchases require an open shift when posted.</span>
          </div>
          <div className="field">
            <label htmlFor="purchase-shipping">Shipping (₹)</label>
            <input
              id="purchase-shipping"
              name="purchaseShipping"
              ref={setHeaderRef('shipping') as unknown as React.Ref<HTMLInputElement>}
              value={shipping}
              onChange={(event) => setShipping(event.target.value)}
              placeholder="0.00"
              inputMode="decimal"
              onKeyDown={(event) => headerKeyDown(event, 'roundoff')}
            />
            <span className="field-hint">Allocated to landed cost on posting.</span>
          </div>
          <div className="field">
            <label htmlFor="purchase-roundoff">Round-off (₹)</label>
            <input
              id="purchase-roundoff"
              name="purchaseRoundoff"
              ref={setHeaderRef('roundoff') as unknown as React.Ref<HTMLInputElement>}
              value={roundoff}
              onChange={(event) => setRoundoff(event.target.value)}
              placeholder="0.00"
              inputMode="decimal"
              onKeyDown={(event) => headerKeyDown(event, 'declaredTotal')}
            />
            <span className="field-hint">Signed adjustment, e.g. -0.24.</span>
          </div>
          <div className="field field-span-2">
            <label htmlFor="purchase-notes">Notes</label>
            <input
              id="purchase-notes"
              name="purchaseNotes"
              ref={setHeaderRef('notes') as unknown as React.Ref<HTMLInputElement>}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Optional note for the audit trail"
            />
          </div>
        </div>

        {duplicateInvoice.length > 0 && (
          <Alert tone="warning" title="Possible duplicate supplier invoice">
            <p>
              Another {duplicateInvoice.length === 1 ? 'record' : 'records'} in this store uses invoice <strong>{invoiceNo.trim()}</strong> for this supplier. The server blocks duplicate posting; you can keep editing and saving this
              draft.
            </p>
            <ul className="supply-issue-list">
              {duplicateInvoice.map((dup) => (
                <li key={dup.id}>
                  <span className={`supply-issue-code ${dup.status === 'posted' ? '' : 'supply-issue-code-warn'}`}>{dup.status.toUpperCase()}</span>
                  <span>
                    {dup.invoiceNo} · {dup.invoiceDate} · {formatINR(dup.totalPaise)}
                  </span>
                </li>
              ))}
            </ul>
          </Alert>
        )}

        {visibleIssues.length > 0 && (
          <div className="pgrid-issue-summary" role="alert" aria-label="Validation issues">
            <div className="pgrid-issue-summary-head">
              <div>
                <strong>{visibleIssues.length === 1 ? '1 issue blocks posting' : `${visibleIssues.length} issues block posting`}</strong>
                <span>Fix the flagged cells below or use “Jump to next issue”. Your entries are kept.</span>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={jumpToNextIssue}>
                <Icon name="arrowRight" size={14} /> Jump to next issue
              </button>
            </div>
            <ul className="supply-issue-list">
              {visibleIssues.map((issue, index) => (
                <li key={`${issue.code}-${issue.rowIndex ?? 'h'}-${index}`}>
                  <button type="button" className="pgrid-issue-link" onClick={() => focusIssue(issue)}>
                    <span className="supply-issue-code">{issue.code}</span>
                    {issue.rowIndex !== undefined && <span className="supply-issue-line">Line {issue.rowIndex + 1}</span>}
                    <span>{issue.message}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {visibleWarnings.length > 0 && (
          <div className="pgrid-warning-summary" role="status" aria-label="Warnings">
            <strong>Warnings — review but not blocking</strong>
            <ul className="supply-issue-list">
              {visibleWarnings.map((issue, index) => (
                <li key={`${issue.code}-${issue.rowIndex ?? 'h'}-${index}`}>
                  <button type="button" className="pgrid-issue-link" onClick={() => focusIssue(issue)}>
                    <span className="supply-issue-code supply-issue-code-warn">{issue.code}</span>
                    {issue.rowIndex !== undefined && <span className="supply-issue-line">Line {issue.rowIndex + 1}</span>}
                    <span>{issue.message}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="pgrid-summary" aria-label="Bill totals while editing">
          <div className="pgrid-summary-math">
            <div className="pgrid-summary-cell">
              <label htmlFor="purchase-declared-total">Source / bill total (₹)</label>
              <input
                id="purchase-declared-total"
                name="purchaseDeclaredTotal"
                ref={setHeaderRef('declaredTotal') as unknown as React.Ref<HTMLInputElement>}
                value={declaredTotal}
                onChange={(event) => setDeclaredTotal(event.target.value)}
                onKeyDown={(event) => headerKeyDown(event, null)}
                placeholder="As printed on the bill"
                inputMode="decimal"
                aria-invalid={attempted && liveValidation.blocking.some((issue) => issue.code === 'INVALID_DECLARED_TOTAL' || issue.code === 'TOTAL_MISMATCH') ? true : undefined}
              />
              {sourceRowSum !== null && <span className="pgrid-cell-note">OCR source rows sum {formatINR(sourceRowSum)}</span>}
            </div>
            <div className="pgrid-summary-cell">
              <span className="pgrid-summary-label">Computed total</span>
              <strong className="pgrid-summary-total">{computedGrandTotalPaise !== null ? formatINR(computedGrandTotalPaise) : '—'}</strong>
              <span className="pgrid-cell-note">
                Taxable {computedTotalPaise !== null ? formatINR((computedTotalPaise ?? 0) - (taxTotalPaise ?? 0)) : '—'} · GST {formatINR(taxTotalPaise)} · Subtotal {formatINR(subtotalPaise)} · Disc {formatINR(discountPaise)}
              </span>
            </div>
            <div className="pgrid-summary-cell">
              <span className="pgrid-summary-label">Source vs computed</span>
              <strong className={`pgrid-summary-total pgrid-diff-${moneyStatusTone}`}>{differencePaise !== null ? formatINR(differencePaise) : '—'}</strong>
              <span className={`pgrid-cell-note pgrid-diff-${moneyStatusTone}`}>{moneyStatusLabel}</span>
            </div>
            <div className="pgrid-summary-cell">
              <span className="pgrid-summary-label">Accepted stock</span>
              <strong className="pgrid-summary-total">{acceptedBaseUnits} <small>base units</small></strong>
              <span className="pgrid-cell-note">Free {computedRows.reduce((sum, row) => sum + (row.free ?? 0) * row.unitFactor, 0)} · {rows.filter((row) => row.product).length} of {rows.length} rows mapped</span>
            </div>
          </div>
          <div className="pgrid-summary-actions">
            <button type="button" className="btn btn-secondary" onClick={() => void save('validate')} disabled={saving !== null}>
              {saving === 'validate' ? (
                <>
                  <Spinner size={17} /> Validating…
                </>
              ) : (
                <>
                  <Icon name="check" size={17} /> {mode === 'edit' ? 'Save & validate draft' : 'Save purchase draft'}
                </>
              )}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => void save('draft')} disabled={saving !== null}>
              {saving === 'draft' ? <Spinner size={15} /> : null} Save draft only
            </button>
          </div>
        </div>
        <div className="pgrid-toolbar">
          <div className="pgrid-toolbar-title">
            <span className="eyebrow">Bill lines</span>
            <h3 className="supply-lines-title">
              Products on this bill <span className="panel-count">{rows.length}</span>
            </h3>
          </div>
          <div className="pgrid-toolbar-actions">
            <span className="pgrid-kbd-hint" aria-label="Keyboard help">
              <kbd>Enter</kbd> next cell · <kbd>Shift</kbd>+<kbd>Enter</kbd> previous · <kbd>Tab</kbd> field · <kbd>Ctrl</kbd>+<kbd>Enter</kbd> save &amp; validate
            </span>
            {mode === 'create' && (
              <>
                <input
                  ref={importInputRef}
                  type="file"
                  name="purchaseImportFile"
                  accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel"
                  className="pgrid-file-input"
                  aria-label="Import a CSV or XLSX supplier bill into the grid"
                  onChange={(event) => void handleImportFile(event.target.files?.[0])}
                />
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => importInputRef.current?.click()} disabled={importing}>
                  {importing ? <Spinner size={15} /> : <Icon name="invoices" size={15} />} Import CSV / XLSX
                </button>
              </>
            )}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => addRow()}>
              <Icon name="plus" size={15} /> Add row
            </button>
          </div>
        </div>
        {importError && (
          <Alert tone="error" title="CSV / XLSX import could not be loaded" onDismiss={() => setImportError('')}>
            {importError}
          </Alert>
        )}
        {importNotice && (
          <Alert tone="info" title="CSV / XLSX preview loaded into the grid" onDismiss={() => setImportNotice('')}>
            {importNotice}
            {importMeta && (
              <span className="supply-subline supply-subline-mono">
                {importMeta.format.toUpperCase()} source fingerprint {importMeta.contentHash.slice(0, 16)}… — stored on the draft for duplicate prevention at posting. Preview itself never creates stock or a draft.
              </span>
            )}
          </Alert>
        )}

        {activeSearch && activeSearch.term.trim() !== '' && searchRow && (!searchRow.product || editingProductIndex === searchRowIndex) && (
          <div className="pgrid-lookup-panel" aria-label="Medicine lookup results">
            <div className="pgrid-lookup-head">
              <strong>Medicine lookup — line {(editingProductIndex ?? 0) + 1}</strong>
              <span>{activeSearch.loading ? 'Searching indexed catalogue…' : activeSearch.error ? activeSearch.error : activeSearch.items.length === 0 ? 'No active catalogue product matches this text.' : `${activeSearch.items.length} match(es) — click or press Enter to use the first.`}</span>
            </div>
            {activeSearch.error && <span className="field-error">{activeSearch.error}</span>}
            {activeSearch.items.length > 0 && (
              <ul className="supply-product-results pgrid-lookup-results">
                {activeSearch.items.map((product) => (
                  <li key={product.id}>
                    <button
                      type="button"
                      className="supply-product-result"
                      onClick={() => {
                        const idx = rowsRef.current.findIndex((row) => row.key === activeSearch.rowKey)
                        if (idx >= 0) void chooseProduct(idx, product)
                      }}
                    >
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

        <div className="pgrid-scroll" role="region" aria-label="Purchase lines grid (scrolls horizontally)">
          <table className="pgrid">
            <caption className="supply-sr-only">Editable purchase bill lines</caption>
            <colgroup>
              <col style={{ width: '24px' }} />
              <col style={{ width: '160px' }} />
              <col style={{ width: '76px' }} />
              <col style={{ width: '108px' }} />
              <col style={{ width: '172px' }} />
              <col style={{ width: '116px' }} />
              <col style={{ width: '94px' }} />
              <col style={{ width: '78px' }} />
              <col style={{ width: '96px' }} />
              <col style={{ width: '44px' }} />
            </colgroup>
            <thead>
              <tr>
                <th scope="col" className="pgrid-col-num">#</th>
                <th scope="col" className="pgrid-col-product">Medicine</th>
                <th scope="col">Batch</th>
                <th scope="col">Expiry</th>
                <th scope="col" className="pgrid-col-qty" title="Billed / Free / Accepted / Rejected / Short quantities (in the selected unit)">
                  Qty <span>Billed · Free · Acc · Rej · Short</span>
                </th>
                <th scope="col">Unit</th>
                <th scope="col" className="pgrid-col-money">PTR / MRP ₹</th>
                <th scope="col" className="pgrid-col-small">GST % / HSN</th>
                <th scope="col" className="pgrid-col-total">Line total / Disc ₹</th>
                <th scope="col" className="pgrid-col-actions">Row</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => {
                const c = computedRows[index]
                const rowIssues = attempted ? [...liveValidation.blocking, ...liveValidation.warnings].filter((issue) => issue.rowIndex === index) : liveValidation.warnings.filter((issue) => issue.rowIndex === index && (issue.code === 'DUPLICATE_LINE' || issue.code === 'UNACCOUNTED_QUANTITY'))
                const rowErrors = attempted ? liveValidation.blocking.filter((issue) => issue.rowIndex === index) : []
                const isEditingThis = editingProductIndex === index
                const showSearch = !row.product || isEditingThis
                const searchValue = search && search.rowKey === row.key && showSearch ? search.term : row.product ? row.product.name : row.productText
                const invalid = (field: GridField) => rowIssues.some((issue) => issue.field === field)
                return (
                  <FragmentRow key={row.key}>
                    <tr className={rowErrors.length > 0 ? 'pgrid-row-invalid' : undefined} data-line={index + 1}>
                      <td className="pgrid-col-num">{index + 1}</td>
                      <td className="pgrid-col-product">
                        {showSearch ? (
                          <>
                            <input
                              name={`line-${index}-search`}
                              aria-label={`Medicine for line ${index + 1}`}
                              ref={setFieldRef(index, 'product') as unknown as React.Ref<HTMLInputElement>}
                              value={searchValue}
                              onChange={(event) => onSearchInput(index, event.target.value)}
                              onKeyDown={(event) => onSearchKeyDown(event, index)}
                              placeholder="Search medicine, SKU or barcode"
                              autoComplete="off"
                              aria-invalid={invalid('product') || undefined}
                            />
                            {row.product && isEditingThis ? (
                              <button
                                type="button"
                                className="text-button pgrid-search-cancel"
                                onClick={() => {
                                  setEditingProductIndex(null)
                                  setSearch(null)
                                  focusCell(index, 'product')
                                }}
                              >
                                Keep {row.product.name}
                              </button>
                            ) : null}
                          </>
                        ) : row.product ? (
                          <div className="pgrid-product-picked">
                            <strong>{row.product.name}</strong>
                            <span>
                              {row.product.skuCode} · {row.product.packLabel}
                              {row.product.strength ? ` · ${row.product.strength}` : ''}
                            </span>
                            <button
                              type="button"
                              className="pgrid-change"
                              ref={setFieldRef(index, 'product') as unknown as React.Ref<HTMLButtonElement>}
                              onClick={() => {
                                setEditingProductIndex(index)
                                setSearch({ rowKey: row.key, term: '', items: [], loading: false, error: '' })
                                window.setTimeout(() => focusCell(index, 'product'), 30)
                              }}
                            >
                              Change
                            </button>
                          </div>
                        ) : (
                          <div className="pgrid-product-missing">
                            <span>{row.productText || 'Unmapped medicine'}</span>
                            <span className="supply-subline">No catalogue match — search to choose one</span>
                          </div>
                        )}
                        {row.fromOcr && <span className="supply-subline supply-subline-mono">From OCR scan — verify every field</span>}
                      </td>
                      <td>
                        <input
                          name={`line-${index}-batch`}
                          aria-label={`Batch for line ${index + 1}`}
                          ref={setFieldRef(index, 'batch') as unknown as React.Ref<HTMLInputElement>}
                          value={row.batchNo}
                          onChange={(event) => patchRow(index, { batchNo: event.target.value })}
                          onKeyDown={(event) => gridKeyDown(event, index, 'batch')}
                          aria-invalid={invalid('batch') || undefined}
                          autoComplete="off"
                        />
                      </td>
                      <td>
                        <input
                          name={`line-${index}-expiry`}
                          aria-label={`Expiry for line ${index + 1}`}
                          type="date"
                          ref={setFieldRef(index, 'expiry') as unknown as React.Ref<HTMLInputElement>}
                          value={row.expiryDate}
                          onChange={(event) => patchRow(index, { expiryDate: event.target.value })}
                          onKeyDown={(event) => gridKeyDown(event, index, 'expiry')}
                          aria-invalid={invalid('expiry') || undefined}
                        />
                        {row.expiryPrecision === 'month' && <span className="pgrid-cell-note">Month from OCR → month end</span>}
                      </td>
                      <td className="pgrid-col-qty">
                        <div className="pgrid-qty-group">
                          <label>
                            <span>Billed</span>
                            <input
                              name={`line-${index}-qty`}
                              aria-label={`Billed qty for line ${index + 1}`}
                              ref={setFieldRef(index, 'qty') as unknown as React.Ref<HTMLInputElement>}
                              value={row.qtyUnits}
                              onChange={(event) => patchRow(index, { qtyUnits: event.target.value })}
                              onKeyDown={(event) => gridKeyDown(event, index, 'qty')}
                              inputMode="numeric"
                              aria-invalid={invalid('qty') || undefined}
                            />
                          </label>
                          <label>
                            <span>Free</span>
                            <input
                              name={`line-${index}-free`}
                              aria-label={`Free qty for line ${index + 1}`}
                              ref={setFieldRef(index, 'free') as unknown as React.Ref<HTMLInputElement>}
                              value={row.freeUnits}
                              onChange={(event) => patchRow(index, { freeUnits: event.target.value })}
                              onKeyDown={(event) => gridKeyDown(event, index, 'free')}
                              inputMode="numeric"
                              aria-invalid={invalid('free') || undefined}
                            />
                          </label>
                          <label>
                            <span>Acc</span>
                            <input
                              name={`line-${index}-accepted`}
                              aria-label={`Accepted qty for line ${index + 1}`}
                              ref={setFieldRef(index, 'accepted') as unknown as React.Ref<HTMLInputElement>}
                              value={row.acceptedUnits}
                              onChange={(event) => patchRow(index, { acceptedUnits: event.target.value })}
                              onKeyDown={(event) => gridKeyDown(event, index, 'accepted')}
                              inputMode="numeric"
                              aria-invalid={invalid('accepted') || undefined}
                            />
                          </label>
                          <label>
                            <span>Rej</span>
                            <input
                              name={`line-${index}-rejected`}
                              aria-label={`Rejected qty for line ${index + 1}`}
                              ref={setFieldRef(index, 'rejected') as unknown as React.Ref<HTMLInputElement>}
                              value={row.rejectedUnits}
                              onChange={(event) => patchRow(index, { rejectedUnits: event.target.value })}
                              onKeyDown={(event) => gridKeyDown(event, index, 'rejected')}
                              inputMode="numeric"
                              aria-invalid={invalid('rejected') || undefined}
                            />
                          </label>
                          <label>
                            <span>Short</span>
                            <input
                              name={`line-${index}-short`}
                              aria-label={`Short qty for line ${index + 1}`}
                              ref={setFieldRef(index, 'short') as unknown as React.Ref<HTMLInputElement>}
                              value={row.shortUnits}
                              onChange={(event) => patchRow(index, { shortUnits: event.target.value })}
                              onKeyDown={(event) => gridKeyDown(event, index, 'short')}
                              inputMode="numeric"
                              aria-invalid={invalid('short') || undefined}
                            />
                          </label>
                        </div>
                      </td>
                      <td>
                        <select
                          name={`line-${index}-unit`}
                          aria-label={`Purchase unit for line ${index + 1}`}
                          ref={setFieldRef(index, 'unit') as unknown as React.Ref<HTMLSelectElement>}
                          value={row.unitCode}
                          onChange={(event) => changeUnit(index, event.target.value)}
                          onKeyDown={(event) => gridKeyDown(event, index, 'unit')}
                          disabled={row.units.length === 0}
                          aria-invalid={invalid('unit') || undefined}
                        >
                          {row.units.filter((unit) => unit.canPurchase).length === 0 && <option value="">Default</option>}
                          {row.units
                            .filter((unit) => unit.canPurchase)
                            .map((unit) => (
                              <option key={unit.code} value={unit.code}>
                                {unit.code} (×{unit.factorToBase})
                              </option>
                            ))}
                        </select>
                        {row.product && c.unitFactor > 0 && (
                          <span className="pgrid-cell-note">{row.units.find((unit) => unit.code === row.unitCode)?.label ?? 'Purchase unit'} · 1 = {c.unitFactor} base</span>
                        )}
                      </td>
                      <td className="pgrid-col-money">
                        <div className="pgrid-stack">
                        <label className="pgrid-stack-field">
                          <span>PTR ₹</span>
                          <input
                            name={`line-${index}-ptr`}
                            aria-label={`PTR for line ${index + 1}`}
                            ref={setFieldRef(index, 'ptr') as unknown as React.Ref<HTMLInputElement>}
                            value={row.ptrRupees}
                            onChange={(event) => patchRow(index, { ptrRupees: event.target.value })}
                            onKeyDown={(event) => gridKeyDown(event, index, 'ptr')}
                            inputMode="decimal"
                            placeholder="0.00"
                            aria-invalid={invalid('ptr') || undefined}
                          />
                        </label>
                        <label className="pgrid-stack-field">
                          <span>MRP ₹</span>
                          <input
                            name={`line-${index}-mrp`}
                            aria-label={`MRP for line ${index + 1}`}
                            ref={setFieldRef(index, 'mrp') as unknown as React.Ref<HTMLInputElement>}
                            value={row.mrpRupees}
                            onChange={(event) => patchRow(index, { mrpRupees: event.target.value })}
                            onKeyDown={(event) => gridKeyDown(event, index, 'mrp')}
                            inputMode="decimal"
                            placeholder="0.00"
                            aria-invalid={invalid('mrp') || undefined}
                          />
                        </label>
                        </div>
                      </td>
                      <td className="pgrid-col-small">
                        <div className="pgrid-stack">
                        <label className="pgrid-stack-field">
                          <span>GST %</span>
                          <input
                            name={`line-${index}-tax`}
                            aria-label={`GST percent for line ${index + 1}`}
                            ref={setFieldRef(index, 'tax') as unknown as React.Ref<HTMLInputElement>}
                            value={row.taxPercent}
                            onChange={(event) => patchRow(index, { taxPercent: event.target.value })}
                            onKeyDown={(event) => gridKeyDown(event, index, 'tax')}
                            inputMode="decimal"
                            placeholder="0"
                            aria-invalid={invalid('tax') || undefined}
                          />
                        </label>
                        <label className="pgrid-stack-field">
                          <span>HSN</span>
                          <input
                            name={`line-${index}-hsn`}
                            aria-label={`HSN for line ${index + 1}`}
                            ref={setFieldRef(index, 'hsn') as unknown as React.Ref<HTMLInputElement>}
                            value={row.hsn}
                            onChange={(event) => patchRow(index, { hsn: event.target.value })}
                            onKeyDown={(event) => gridKeyDown(event, index, 'hsn')}
                            maxLength={8}
                            autoComplete="off"
                            aria-invalid={invalid('hsn') || undefined}
                          />
                        </label>
                        </div>
                      </td>
                      <td className="pgrid-col-total">
                        <strong className="pgrid-line-total">{c.lineTotal !== null ? formatINR(c.lineTotal) : '—'}</strong>
                        {row.fromOcr && row.sourceLineTotalPaise !== null && (
                          <span className={`pgrid-cell-note ${row.sourceLineTotalPaise !== c.lineTotal ? 'pgrid-cell-note-warn' : ''}`}>OCR source {formatINR(row.sourceLineTotalPaise)}</span>
                        )}
                        <label className="pgrid-stack-field pgrid-discount-field">
                          <span>Disc ₹</span>
                          <input
                            name={`line-${index}-discount`}
                            aria-label={`Line discount for line ${index + 1}`}
                            ref={setFieldRef(index, 'discount') as unknown as React.Ref<HTMLInputElement>}
                            value={row.discountRupees}
                            onChange={(event) => patchRow(index, { discountRupees: event.target.value })}
                            onKeyDown={(event) => gridKeyDown(event, index, 'discount')}
                            inputMode="decimal"
                            aria-invalid={invalid('discount') || undefined}
                          />
                        </label>
                      </td>
                      <td className="pgrid-col-actions">
                        <button type="button" className="pgrid-rowbtn" onClick={() => duplicateRow(index)} aria-label={`Duplicate line ${index + 1}`} title="Duplicate this row">
                          Dup
                        </button>
                        <button type="button" className="pgrid-rowbtn pgrid-rowbtn-danger" onClick={() => removeRow(index)} disabled={rows.length <= 1} aria-label={`Remove line ${index + 1}`} title="Remove this row">
                          ×
                        </button>
                      </td>
                    </tr>
                    {rowIssues.length > 0 && (
                      <tr className="pgrid-error-row">
                        <td colSpan={10}>
                          <ul className="supply-issue-list">
                            {rowIssues.map((issue, issueIndex) => (
                              <li key={`${issue.code}-${issueIndex}`}>
                                <button type="button" className="pgrid-issue-link" onClick={() => focusIssue(issue)}>
                                  <span className={`supply-issue-code ${issue.blocking ? '' : 'supply-issue-code-warn'}`}>{issue.code}</span>
                                  <span>{issue.message}</span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        </td>
                      </tr>
                    )}
                  </FragmentRow>
                )
              })}
            </tbody>
          </table>
        </div>
        {rows.length > 0 && rows.some((row) => row.product && row.units.length === 0) && hydrating && (
          <div className="supply-inline-loading">
            <Spinner size={16} /> Loading pack units for existing draft lines…
          </div>
        )}

        <p className="supply-fineprint">
          Drafts from manual entry, CSV import and OCR review all open in this same grid. Incomplete drafts can be saved with “Save draft only” (they stay on hold and cannot post until validation passes). Posting is a separate,
          owner-only step that re-validates inside one transaction; no stock or payable is created here.
        </p>
      </section>
    </div>
  )
}

/** Tiny wrapper so each line keeps its key even with an optional error-row sibling. */
function FragmentRow({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
