import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, errorCode, errorMessage, formatBusinessDate, formatDateTime, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { canAccess } from '../routes'
import {
  formatINR,
  parseRupeesToPaise,
  purchaseStatusLabel,
  purchaseStatusTone,
  shortId,
  type PurchaseStatus,
} from './supply-helpers'

interface SupplierLite {
  id: string
  code: string
  name: string
  active: boolean
}

interface PurchaseSummary {
  id: string
  supplier_id: string
  supplier_name?: string
  supplier_code?: string
  invoice_no: string
  invoice_date: string
  status: PurchaseStatus
  source: string
  source_scan_id: string | null
  source_filename: string | null
  notes: string | null
  payment_mode: 'credit' | 'cash'
  payment_amount_paise: number
  subtotal_paise: number
  discount_paise: number
  taxable_paise: number
  tax_paise: number
  shipping_paise: number
  roundoff_paise: number
  total_paise: number
  declared_total_paise: number | null
  reconciliation_note: string | null
  created_by: string
  created_at: string
  updated_at: string
  posted_by: string | null
  posted_at: string | null
  line_count?: number
  invalid_line_count?: number
}

interface ValidationIssue {
  code: string
  message: string
  field?: string
  lineNo?: number
  scope?: 'header' | 'line'
}

interface DuplicateInfo {
  id: string
  invoiceNo: string
  invoiceDate: string
  totalPaise: number
  status: string
  matchedOn: 'invoice' | 'fingerprint'
}

interface PurchaseLine {
  id: string
  line_no: number
  product_id: string | null
  product_name_text: string | null
  batch_no: string | null
  expiry_date: string | null
  expiry_precision: 'day' | 'month'
  qty_units: number
  free_units: number
  accepted_units: number
  rejected_units: number
  short_units: number
  unit_code: string | null
  unit_factor: number
  qty_base: number
  free_base: number
  accepted_base: number
  ptr_paise: number
  mrp_paise: number
  discount_paise: number
  tax_rate_bp: number
  hsn: string | null
  taxable_paise: number
  tax_paise: number
  line_total_paise: number
  effective_unit_cost_micros: number
  validationErrors: ValidationIssue[]
  warnings: ValidationIssue[]
  sourceEvidence?: unknown
  computed?: {
    grossPaise: number
    taxablePaise: number
    taxPaise: number
    lineTotalPaise: number
    effectiveUnitCostMicros: number
  }
}

interface Lot {
  id: string
  purchase_id: string
  supplier_id: string
  batch_no: string
  expiry_date: string
  expiry_precision: string
  mrp_paise: number
  pack_size_base: number
  rack: string | null
  landed_cost_micros: number
  received_base_qty: number
  purchase_line_id: string
}

interface PurchaseLedgerEntry {
  id: string
  entry_type: string
  doc_type: string
  doc_id: string
  doc_no: string | null
  doc_date: string
  amount_paise: number
  description: string | null
}

interface PurchasePayment {
  id: string
  amount_paise: number
  mode: string
  reference: string | null
  status: string
  business_date: string
}

interface PurchaseEvaluation {
  computed: {
    subtotalPaise: number
    discountPaise: number
    taxablePaise: number
    taxPaise: number
    shippingPaise: number
    roundoffPaise: number
    totalPaise: number
    acceptedBaseUnits: number
    freeBaseUnits: number
  }
}

interface PurchaseDetail {
  purchase: PurchaseSummary & { supplier: SupplierLite | null }
  lines: PurchaseLine[]
  lots: Lot[]
  ledgerEntries: PurchaseLedgerEntry[]
  payments: PurchasePayment[]
  allocations: unknown[]
  validation: {
    valid: boolean
    headerErrors: ValidationIssue[]
    lineErrors: ValidationIssue[]
    errors: ValidationIssue[]
    warnings: ValidationIssue[]
    duplicates: { posted: DuplicateInfo[]; drafts: DuplicateInfo[] }
  }
  evaluation: PurchaseEvaluation | null
}

interface PurchaseListResponse {
  items: PurchaseSummary[]
  total: number
  limit: number
  offset: number
}

interface SupplierListResponse {
  items: SupplierLite[]
  total: number
}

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
  product: ProductSearchItem
  units: ProductUnitView[]
  currentRule: { hsn: string; gstRateBp: number } | null
}

interface DraftLineState {
  key: string
  product: ProductSearchItem | null
  units: ProductUnitView[]
  unitCode: string
  batchNo: string
  expiryDate: string
  qtyUnits: string
  freeUnits: string
  ptrRupees: string
  mrpRupees: string
  taxPercent: string
  hsn: string
}

interface ReceivingPageProps {
  user: User
  navigate: (path: string) => void
  businessDate: string
}

function roundHalfUp(numerator: number, denominator: number): number {
  if (denominator <= 0) return numerator
  return Math.floor((numerator * 2 + denominator) / (2 * denominator))
}

function unitCostLabel(micros: number): string {
  // Landed cost is stored in micro-paise per base unit (1 paise = 1,000,000 micros).
  return formatINR(Math.round(micros / 1_000_000))
}

function newLine(): DraftLineState {
  return {
    key: `line-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    product: null,
    units: [],
    unitCode: '',
    batchNo: '',
    expiryDate: '',
    qtyUnits: '1',
    freeUnits: '0',
    ptrRupees: '',
    mrpRupees: '',
    taxPercent: '',
    hsn: '',
  }
}

function defaultUnit(units: ProductUnitView[], product: ProductSearchItem): ProductUnitView | undefined {
  const purchasable = units.filter((unit) => unit.canPurchase)
  return (
    purchasable.find((unit) => unit.isDefaultPurchase) ??
    purchasable.find((unit) => unit.factorToBase === product.packSizeBase) ??
    purchasable[0] ??
    units[0]
  )
}

function derivedUnitMrp(product: ProductSearchItem, unit: ProductUnitView | undefined): string {
  if (product.mrpPaise === null || product.mrpPaise === undefined || !unit) return ''
  const value = roundHalfUp(product.mrpPaise * unit.factorToBase, product.packSizeBase || 1)
  return (value / 100).toFixed(2)
}

function ocrRowMeta(sourceEvidence: unknown): string | null {
  if (!sourceEvidence || typeof sourceEvidence !== 'object') return null
  const value = sourceEvidence as { rowNo?: unknown; outcome?: unknown; matchedBy?: unknown }
  if (typeof value.rowNo !== 'number') return null
  const outcome = typeof value.outcome === 'string' ? value.outcome : 'reviewed'
  const matchedBy = typeof value.matchedBy === 'string' && value.matchedBy !== 'null' ? ` · via ${value.matchedBy}` : ''
  return `OCR row ${value.rowNo} · ${outcome}${matchedBy}`
}

/* ------------------------------------------------------------------ */
/* Line editor (product search + batch / expiry / money)               */
/* ------------------------------------------------------------------ */

function DraftLineEditor({
  line,
  index,
  canRemove,
  onPatch,
  onRemove,
}: {
  line: DraftLineState
  index: number
  canRemove: boolean
  onPatch: (patch: Partial<DraftLineState>) => void
  onRemove: () => void
}) {
  const [search, setSearch] = useState('')
  const [results, setResults] = useState<ProductSearchItem[]>([])
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [detailLoading, setDetailLoading] = useState(false)
  const [pickerError, setPickerError] = useState('')
  const seq = useRef(0)

  useEffect(() => {
    if (line.product) return
    const seqNow = ++seq.current
    const handle = window.setTimeout(() => {
      setSearching(true)
      setSearchError('')
      api<ProductSearchResponse>(`/products?status=active&limit=8&q=${encodeURIComponent(search.trim())}`)
        .then((result) => {
          if (seqNow !== seq.current) return
          setResults(result.items)
        })
        .catch((err) => {
          if (seqNow !== seq.current) return
          setResults([])
          setSearchError(errorMessage(err))
        })
        .finally(() => {
          if (seqNow === seq.current) setSearching(false)
        })
    }, 250)
    return () => window.clearTimeout(handle)
  }, [search, line.product])

  const chooseProduct = async (product: ProductSearchItem) => {
    setPickerError('')
    onPatch({ product, units: [], unitCode: '', taxPercent: product.rule ? String(product.rule.gstRateBp / 100) : '', hsn: product.rule?.hsn ?? '', mrpRupees: '' })
    setDetailLoading(true)
    try {
      const detail = await api<ProductDetailResponse>(`/products/${product.id}`)
      const unit = defaultUnit(detail.units, product)
      const rule = detail.currentRule ?? product.rule
      onPatch({
        units: detail.units,
        unitCode: unit?.code ?? '',
        taxPercent: rule ? String(rule.gstRateBp / 100) : '',
        hsn: rule?.hsn ?? '',
        mrpRupees: derivedUnitMrp(product, unit),
      })
    } catch {
      // Keep the product selected; server-side validation still checks pack/unit rules.
      setPickerError('Product pack details could not be loaded; the default purchase unit will be used.')
    } finally {
      setDetailLoading(false)
    }
  }

  const changeUnit = (code: string) => {
    const unit = line.units.find((item) => item.code === code)
    onPatch({ unitCode: code, mrpRupees: line.product ? derivedUnitMrp(line.product, unit) : line.mrpRupees })
  }

  const selectedUnit = line.units.find((unit) => unit.code === line.unitCode)

  return (
    <div className="supply-line-editor" role="group" aria-label={`Purchase line ${index + 1}`}>
      <div className="supply-line-head">
        <span className="supply-line-number">Line {index + 1}</span>
        {canRemove && (
          <button type="button" className="text-button supply-remove-line" onClick={onRemove} aria-label={`Remove line ${index + 1}`}>
            <Icon name="close" size={14} /> Remove
          </button>
        )}
      </div>

      {line.product ? (
        <div className="supply-product-picked">
          <div>
            <strong>{line.product.name}</strong>
            <span>
              {line.product.skuCode} · {line.product.packLabel}
              {line.product.strength ? ` · ${line.product.strength}` : ''}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-xs"
            onClick={() => {
              setPickerError('')
              setSearch('')
              setResults([])
              onPatch({ product: null, units: [], unitCode: '', mrpRupees: '' })
            }}
          >
            Change product
          </button>
        </div>
      ) : (
        <div className="supply-product-picker">
          <div className="supply-search supply-search-block">
            <Icon name="search" size={16} />
            <input
              type="search"
              name={`line-${index}-search`}
              aria-label={`Search catalogue for line ${index + 1}`}
              placeholder="Search catalogue by name, SKU or barcode"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              autoComplete="off"
            />
            {searching && <Spinner size={15} />}
          </div>
          {searchError && <span className="field-error">{searchError}</span>}
          {!searchError && results.length === 0 && !searching && (
            <p className="supply-picker-hint">No active catalogue products match “{search.trim()}”. Check the spelling or add the product in the catalogue first.</p>
          )}
          {results.length > 0 && (
            <ul className="supply-product-results" aria-label={`Catalogue results for line ${index + 1}`}>
              {results.map((product) => (
                <li key={product.id}>
                  <button type="button" className="supply-product-result" onClick={() => void chooseProduct(product)}>
                    <span>
                      <strong>{product.name}</strong>
                      <span>
                        {product.skuCode} · {product.packLabel}
                        {product.strength ? ` · ${product.strength}` : ''}
                      </span>
                    </span>
                    <span className="supply-product-result-meta">
                      {product.mrpPaise !== null ? `MRP ${formatINR(product.mrpPaise)}` : 'No MRP yet'}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {detailLoading && (
        <div className="supply-inline-loading">
          <Spinner size={15} /> Reading pack units &amp; tax rule…
        </div>
      )}
      {pickerError && <span className="field-error">{pickerError}</span>}

      {line.product && (
        <>
          <div className="form-grid form-grid-three supply-line-grid">
            <Field label="Batch number" name={`line-${index}-batch`} value={line.batchNo} onChange={(value) => onPatch({ batchNo: value })} placeholder="As printed on the bill" />
            <Field label="Expiry date" name={`line-${index}-expiry`} type="date" value={line.expiryDate} onChange={(value) => onPatch({ expiryDate: value })} hint="Must be after the business date." />
            <div className="field">
              <label htmlFor={`line-${index}-unit`}>Purchase unit</label>
              <select
                id={`line-${index}-unit`}
                name={`line-${index}-unit`}
                value={line.unitCode}
                onChange={(event) => changeUnit(event.target.value)}
                disabled={line.units.length === 0}
              >
                {line.units.filter((unit) => unit.canPurchase).length === 0 && <option value="">Default purchase unit</option>}
                {line.units
                  .filter((unit) => unit.canPurchase)
                  .map((unit) => (
                    <option key={unit.code} value={unit.code}>
                      {unit.label} (×{unit.factorToBase})
                    </option>
                  ))}
              </select>
              <span className="field-hint">{selectedUnit ? `1 ${selectedUnit.label} = ${selectedUnit.factorToBase} base unit(s)` : 'Default purchase unit will be used.'}</span>
            </div>
            <Field label="Billed quantity" name={`line-${index}-qty`} value={line.qtyUnits} onChange={(value) => onPatch({ qtyUnits: value })} inputMode="numeric" required hint="Paid units of the selected pack." />
            <Field label="Free / scheme units" name={`line-${index}-free`} value={line.freeUnits} onChange={(value) => onPatch({ freeUnits: value })} inputMode="numeric" hint="FOC quantity, not billed." />
            <Field label="PTR (₹)" name={`line-${index}-ptr`} value={line.ptrRupees} onChange={(value) => onPatch({ ptrRupees: value })} inputMode="decimal" placeholder="e.g. 24.00" hint="Per selected purchase unit." required />
            <Field label="MRP (₹)" name={`line-${index}-mrp`} value={line.mrpRupees} onChange={(value) => onPatch({ mrpRupees: value })} inputMode="decimal" hint="Per selected purchase unit." required />
            <Field label="GST %" name={`line-${index}-tax`} value={line.taxPercent} onChange={(value) => onPatch({ taxPercent: value })} inputMode="decimal" hint="From the product's effective tax rule." />
            <Field label="HSN" name={`line-${index}-hsn`} value={line.hsn} onChange={(value) => onPatch({ hsn: value })} maxLength={8} hint="From the product's effective tax rule." />
          </div>
          <p className="supply-fineprint">
            Full billed quantity is treated as accepted at this step. Rejected, short and free-unit handling, plus per-line editing after saving, are not part of this screen yet.
          </p>
        </>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* Create form                                                         */
/* ------------------------------------------------------------------ */

function PurchaseCreateForm({
  suppliers,
  businessDate,
  onCreated,
  onCancel,
  onOpenSuppliers,
}: {
  suppliers: SupplierLite[]
  businessDate: string
  onCreated: (detail: PurchaseDetail) => void
  onCancel: () => void
  onOpenSuppliers: () => void
}) {
  const activeSuppliers = suppliers.filter((supplier) => supplier.active)
  const [supplierId, setSupplierId] = useState('')
  const [invoiceNo, setInvoiceNo] = useState('')
  const [invoiceDate, setInvoiceDate] = useState(businessDate)
  const [paymentMode, setPaymentMode] = useState<'credit' | 'cash'>('credit')
  const [declaredTotal, setDeclaredTotal] = useState('')
  const [notes, setNotes] = useState('')
  const [lines, setLines] = useState<DraftLineState[]>([newLine()])
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)

  const patchLine = (index: number, patch: Partial<DraftLineState>) => {
    setLines((current) => current.map((line, i) => (i === index ? { ...line, ...patch } : line)))
  }

  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (!supplierId) {
      setError('Choose the supplier this bill belongs to.')
      return
    }
    if (invoiceNo.trim() === '') {
      setError('Enter the supplier invoice number.')
      return
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(invoiceDate)) {
      setError('Enter the invoice date as YYYY-MM-DD.')
      return
    }
    let declaredTotalPaise: number | null = null
    if (declaredTotal.trim() !== '') {
      declaredTotalPaise = parseRupeesToPaise(declaredTotal)
      if (declaredTotalPaise === null) {
        setError('Declared bill total must be a rupee amount such as 868.00, or leave it blank.')
        return
      }
    }
    const payloadLines: Array<Record<string, unknown>> = []
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      const label = `Line ${index + 1}`
      if (!line.product) {
        setError(`${label}: choose a catalogue product.`)
        return
      }
      if (line.batchNo.trim() === '') {
        setError(`${label}: enter the batch number.`)
        return
      }
      if (!/^\d{4}-\d{2}-\d{2}$/.test(line.expiryDate)) {
        setError(`${label}: enter the expiry date as YYYY-MM-DD.`)
        return
      }
      if (line.expiryDate <= businessDate) {
        setError(`${label}: expiry ${line.expiryDate} must be after the store business date ${businessDate}.`)
        return
      }
      const qty = /^\d{1,6}$/.test(line.qtyUnits.trim()) ? Number(line.qtyUnits.trim()) : null
      if (qty === null || qty < 1) {
        setError(`${label}: billed quantity must be a positive whole number.`)
        return
      }
      const free = line.freeUnits.trim() === '' ? 0 : /^\d{1,6}$/.test(line.freeUnits.trim()) ? Number(line.freeUnits.trim()) : null
      if (free === null) {
        setError(`${label}: free units must be a non-negative whole number.`)
        return
      }
      const ptrPaise = parseRupeesToPaise(line.ptrRupees)
      if (ptrPaise === null) {
        setError(`${label}: PTR must be a rupee amount such as 24.00.`)
        return
      }
      const mrpPaise = parseRupeesToPaise(line.mrpRupees)
      if (mrpPaise === null || mrpPaise <= 0) {
        setError(`${label}: MRP must be a positive rupee amount such as 30.00.`)
        return
      }
      const unit = line.units.find((item) => item.code === line.unitCode)
      if (unit && line.product.packSizeBase > 0) {
        const unitMrp = roundHalfUp(mrpPaise * unit.factorToBase, line.product.packSizeBase)
        if (ptrPaise > unitMrp) {
          setError(`${label}: PTR ${formatINR(ptrPaise)} exceeds the MRP-derived value ${formatINR(unitMrp)} for ${unit.label}.`)
          return
        }
      }
      let taxRateBp: number | null = null
      if (line.taxPercent.trim() !== '') {
        const percent = Number(line.taxPercent)
        if (!Number.isFinite(percent) || percent < 0 || percent > 100) {
          setError(`${label}: GST % must be between 0 and 100.`)
          return
        }
        taxRateBp = Math.round(percent * 100)
      }
      payloadLines.push({
        productId: line.product.id,
        productNameText: line.product.name,
        batchNo: line.batchNo.trim(),
        expiryDate: line.expiryDate,
        expiryPrecision: 'day',
        qtyUnits: qty,
        freeUnits: free,
        unitCode: line.unitCode || undefined,
        ptrPaise,
        mrpPaise,
        taxRateBp: taxRateBp === null ? undefined : taxRateBp,
        hsn: line.hsn.trim() === '' ? undefined : line.hsn.trim(),
      })
    }

    setSaving(true)
    try {
      const detail = await api<PurchaseDetail>('/purchases', {
        method: 'POST',
        body: {
          supplierId,
          invoiceNo: invoiceNo.trim(),
          invoiceDate,
          paymentMode,
          declaredTotalPaise,
          notes: notes.trim() === '' ? null : notes.trim(),
          lines: payloadLines,
        },
      })
      onCreated(detail)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setSaving(false)
    }
  }

  if (activeSuppliers.length === 0) {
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

  return (
    <section className="panel supply-create-panel" aria-label="New purchase draft">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">PUR-02 · PUR-04</span>
          <h3>New purchase draft</h3>
          <p className="panel-sub">Enter the supplier bill header and one or more lines. The draft is validated against the catalogue, pack units and business date; posting is a separate step that creates lots and the supplier payable.</p>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error && (
        <Alert tone="error" title="Purchase draft could not be created" onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}
      <form onSubmit={submit} noValidate>
        <div className="form-grid form-grid-three">
          <div className="field">
            <label htmlFor="purchase-supplier">
              Supplier<span className="required-mark" aria-hidden="true"> *</span>
            </label>
            <select id="purchase-supplier" name="purchaseSupplier" value={supplierId} onChange={(event) => setSupplierId(event.target.value)} required autoFocus>
              <option value="">Choose an active supplier…</option>
              {activeSuppliers.map((supplier) => (
                <option key={supplier.id} value={supplier.id}>
                  {supplier.name} ({supplier.code})
                </option>
              ))}
            </select>
          </div>
          <Field label="Supplier invoice number" name="purchaseInvoiceNo" value={invoiceNo} onChange={setInvoiceNo} placeholder="e.g. DD/2026/0043" required />
          <Field label="Invoice date" name="purchaseInvoiceDate" type="date" value={invoiceDate} onChange={setInvoiceDate} required />
          <div className="field">
            <label htmlFor="purchase-payment-mode">Payment mode</label>
            <select id="purchase-payment-mode" name="purchasePaymentMode" value={paymentMode} onChange={(event) => setPaymentMode(event.target.value as 'credit' | 'cash')}>
              <option value="credit">Credit (supplier payable)</option>
              <option value="cash">Cash (needs an open shift)</option>
            </select>
            <span className="field-hint">Cash purchases require an open cash shift when posted.</span>
          </div>
          <Field label="Declared bill total (₹)" name="purchaseDeclaredTotal" value={declaredTotal} onChange={setDeclaredTotal} inputMode="decimal" placeholder="Optional — as printed on the bill" hint="If entered, it is reconciled with the computed total." />
          <Field label="Notes" name="purchaseNotes" value={notes} onChange={setNotes} placeholder="Optional note for the audit trail" />
        </div>

        <div className="supply-lines-head">
          <div>
            <span className="eyebrow">Bill lines</span>
            <h3 className="supply-lines-title">
              Products on this bill <span className="panel-count">{lines.length}</span>
            </h3>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLines((current) => [...current, newLine()])}>
            <Icon name="plus" size={15} /> Add line
          </button>
        </div>
        {lines.map((line, index) => (
          <DraftLineEditor
            key={line.key}
            line={line}
            index={index}
            canRemove={lines.length > 1}
            onPatch={(patch) => patchLine(index, patch)}
            onRemove={() => setLines((current) => current.filter((_, i) => i !== index))}
          />
        ))}

        <div className="form-actions">
          <span className="form-actions-spacer" />
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={saving}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? (
              <>
                <Spinner size={17} /> Saving draft…
              </>
            ) : (
              <>
                <Icon name="check" size={17} /> Save purchase draft
              </>
            )}
          </button>
        </div>
      </form>
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Page                                                                */
/* ------------------------------------------------------------------ */

export default function ReceivingPage({ user, navigate, businessDate }: ReceivingPageProps) {
  const canManage = canAccess(user.permissions, ['purchase.manage'])
  const canPost = canAccess(user.permissions, ['purchase.post'])
  const canOpenShift = canAccess(user.permissions, ['shift.open'])
  const canScan = canAccess(user.permissions, ['device.manage', 'ocr.review'])

  const [suppliers, setSuppliers] = useState<SupplierLite[]>([])
  const [items, setItems] = useState<PurchaseSummary[]>([])
  const [total, setTotal] = useState(0)
  const [loadingList, setLoadingList] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState('')
  const [queryInput, setQueryInput] = useState('')
  const [statusInput, setStatusInput] = useState('')
  const [supplierInput, setSupplierInput] = useState('')
  const [applied, setApplied] = useState({ q: '', status: '', supplierId: '' })
  const [listTick, setListTick] = useState(0)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<PurchaseDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailTick, setDetailTick] = useState(0)

  const [showCreate, setShowCreate] = useState(false)
  const [notice, setNotice] = useState('')
  const [pageError, setPageError] = useState('')
  const [postError, setPostError] = useState<{ code: string; message: string } | null>(null)
  const [confirmPost, setConfirmPost] = useState(false)
  const [posting, setPosting] = useState(false)
  const [validating, setValidating] = useState(false)

  const seq = useRef(0)
  const idempotencyRef = useRef('')

  // Cross-screen focus hand-off from the scanner (draft created from a scan).
  useEffect(() => {
    const focus = sessionStorage.getItem('pharmacy:focus-purchase')
    if (focus) {
      sessionStorage.removeItem('pharmacy:focus-purchase')
      setSelectedId(focus)
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    api<SupplierListResponse>('/suppliers?active=all&limit=200')
      .then((result) => {
        if (!cancelled) setSuppliers(result.items)
      })
      .catch(() => {
        /* supplier filter is optional; the list and detail still render */
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    let cancelled = false
    const seqNow = ++seq.current
    setLoadingList(true)
    setListError('')
    const params = new URLSearchParams()
    if (applied.q) params.set('q', applied.q)
    if (applied.status) params.set('status', applied.status)
    if (applied.supplierId) params.set('supplierId', applied.supplierId)
    params.set('limit', '50')
    api<PurchaseListResponse>(`/purchases?${params.toString()}`)
      .then((result) => {
        if (cancelled || seqNow !== seq.current) return
        setItems(result.items)
        setTotal(result.total)
      })
      .catch((err) => {
        if (cancelled || seqNow !== seq.current) return
        setListError(errorMessage(err))
        setItems([])
        setTotal(0)
      })
      .finally(() => {
        if (!cancelled && seqNow === seq.current) setLoadingList(false)
      })
    return () => {
      cancelled = true
    }
  }, [applied, listTick])

  useEffect(() => {
    if (!selectedId) {
      setDetail(null)
      setDetailError('')
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setDetailError('')
    api<PurchaseDetail>(`/purchases/${selectedId}`)
      .then((result) => {
        if (!cancelled) setDetail(result)
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailError(errorMessage(err))
          setDetail(null)
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedId, detailTick])

  useEffect(() => {
    setConfirmPost(false)
    setPostError(null)
  }, [selectedId])

  const loadMore = async () => {
    if (loadingMore || items.length >= total) return
    setLoadingMore(true)
    try {
      const params = new URLSearchParams()
      if (applied.q) params.set('q', applied.q)
      if (applied.status) params.set('status', applied.status)
      if (applied.supplierId) params.set('supplierId', applied.supplierId)
      params.set('limit', '50')
      params.set('offset', String(items.length))
      const result = await api<PurchaseListResponse>(`/purchases?${params.toString()}`)
      setItems((current) => [...current, ...result.items])
      setTotal(result.total)
    } catch (err) {
      setListError(errorMessage(err))
    } finally {
      setLoadingMore(false)
    }
  }

  const runSearch = (event: FormEvent) => {
    event.preventDefault()
    setNotice('')
    setApplied({ q: queryInput.trim(), status: statusInput, supplierId: supplierInput })
  }

  const clearFilters = () => {
    setQueryInput('')
    setStatusInput('')
    setSupplierInput('')
    setApplied({ q: '', status: '', supplierId: '' })
  }

  const openPurchase = (purchaseId: string) => {
    setSelectedId(purchaseId)
    setNotice('')
    setPageError('')
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  const backToList = () => {
    setSelectedId(null)
    setDetail(null)
    setPostError(null)
    setConfirmPost(false)
    setNotice('')
    setListTick((tick) => tick + 1)
  }

  const onCreated = (created: PurchaseDetail) => {
    setShowCreate(false)
    setDetail(created)
    setSelectedId(created.purchase.id)
    setNotice(`Purchase draft ${created.purchase.invoice_no} saved. Review the validation result, then post it when ready.`)
    setPageError('')
    setPostError(null)
    setQueryInput('')
    setStatusInput('')
    setSupplierInput('')
    setApplied({ q: '', status: '', supplierId: '' })
    setListTick((tick) => tick + 1)
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  const handleValidate = async () => {
    if (!detail) return
    setValidating(true)
    setPostError(null)
    setPageError('')
    try {
      const result = await api<PurchaseDetail>(`/purchases/${detail.purchase.id}/validate`, { method: 'POST', body: {} })
      setDetail(result)
      setNotice('Draft re-validated against the current catalogue, supplier, pack units and business date.')
      setListTick((tick) => tick + 1)
    } catch (err) {
      setPostError({ code: errorCode(err), message: errorMessage(err) })
    } finally {
      setValidating(false)
    }
  }

  const handlePost = async () => {
    if (!detail) return
    if (!idempotencyRef.current) {
      idempotencyRef.current = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `post-${Date.now()}-${Math.random().toString(36).slice(2)}`
    }
    setPosting(true)
    setPostError(null)
    setPageError('')
    try {
      const result = await api<PurchaseDetail>(`/purchases/${detail.purchase.id}/post`, {
        method: 'POST',
        body: { idempotencyKey: idempotencyRef.current },
      })
      idempotencyRef.current = ''
      setDetail(result)
      setConfirmPost(false)
      setNotice(`Purchase ${result.purchase.invoice_no} posted. Stock lots, saleable movements and the supplier payable are recorded.`)
      setListTick((tick) => tick + 1)
      window.scrollTo({ top: 0, behavior: 'auto' })
    } catch (err) {
      const code = errorCode(err)
      setPostError({ code, message: errorMessage(err) })
      setConfirmPost(false)
      if (code === 'PURCHASE_ALREADY_POSTED' || code === 'PURCHASE_IMMUTABLE') setDetailTick((tick) => tick + 1)
    } finally {
      setPosting(false)
    }
  }

  const openSourceScan = (scanId: string) => {
    sessionStorage.setItem('pharmacy:focus-scan', scanId)
    navigate('/scanner')
  }

  const headerActions = showCreate ? undefined : (
    <>
      {canScan && (
        <button type="button" className="btn btn-secondary" onClick={() => navigate('/scanner')}>
          <Icon name="scanner" size={17} /> Open invoice scanner
        </button>
      )}
      {canManage && (
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            setShowCreate(true)
            setNotice('')
            setPageError('')
            setPostError(null)
            setSelectedId(null)
            window.scrollTo({ top: 0, behavior: 'auto' })
          }}
        >
          <Icon name="plus" size={17} /> New purchase draft
        </button>
      )}
    </>
  )

  const purchase = detail?.purchase
  const isDraft = purchase?.status === 'draft'
  const computed = detail?.evaluation?.computed ?? null
  const totals = computed
    ? {
        subtotalPaise: computed.subtotalPaise,
        discountPaise: computed.discountPaise,
        taxablePaise: computed.taxablePaise,
        taxPaise: computed.taxPaise,
        shippingPaise: computed.shippingPaise,
        roundoffPaise: computed.roundoffPaise,
        totalPaise: computed.totalPaise,
      }
    : purchase
      ? {
          subtotalPaise: purchase.subtotal_paise,
          discountPaise: purchase.discount_paise,
          taxablePaise: purchase.taxable_paise,
          taxPaise: purchase.tax_paise,
          shippingPaise: purchase.shipping_paise,
          roundoffPaise: purchase.roundoff_paise,
          totalPaise: purchase.total_paise,
        }
      : null
  const allWarnings = detail
    ? [...detail.validation.warnings, ...detail.lines.flatMap((line) => line.warnings.map((warning) => ({ ...warning, lineNo: warning.lineNo ?? line.line_no })))]
    : []
  const declaredDiff =
    purchase && totals && purchase.declared_total_paise !== null && purchase.declared_total_paise !== undefined
      ? purchase.declared_total_paise - totals.totalPaise
      : null

  const renderTotals = () => {
    if (!detail || !totals) return null
    return (
      <section className="panel" aria-label="Purchase totals">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">PUR-04 · reconciliation</span>
            <h3>Bill totals</h3>
          </div>
          {purchase?.declared_total_paise !== null && purchase?.declared_total_paise !== undefined && (
            <StatusPill tone={declaredDiff === 0 ? 'good' : Math.abs(declaredDiff ?? 0) <= 1 ? 'warn' : 'bad'}>
              {declaredDiff === 0 ? 'Declared total matches' : Math.abs(declaredDiff ?? 0) <= 1 ? '1 paise tolerance' : 'Declared total differs'}
            </StatusPill>
          )}
        </div>
        <div className="supply-total-grid">
          <dl className="supply-total-list">
            <div>
              <dt>Line subtotal</dt>
              <dd>{formatINR(totals.subtotalPaise)}</dd>
            </div>
            <div>
              <dt>Line discounts</dt>
              <dd>{formatINR(totals.discountPaise)}</dd>
            </div>
            <div>
              <dt>Taxable value</dt>
              <dd>{formatINR(totals.taxablePaise)}</dd>
            </div>
            <div>
              <dt>GST</dt>
              <dd>{formatINR(totals.taxPaise)}</dd>
            </div>
            <div>
              <dt>Shipping</dt>
              <dd>{formatINR(totals.shippingPaise)}</dd>
            </div>
            <div>
              <dt>Round-off</dt>
              <dd>{formatINR(totals.roundoffPaise)}</dd>
            </div>
            <div className="supply-total-strong">
              <dt>Computed bill total</dt>
              <dd>{formatINR(totals.totalPaise)}</dd>
            </div>
          </dl>
          <div className="supply-recon">
            <div>
              <span className="supply-metric-label">Declared on bill</span>
              <strong>{purchase?.declared_total_paise !== null && purchase?.declared_total_paise !== undefined ? formatINR(purchase.declared_total_paise) : 'Not entered'}</strong>
            </div>
            {declaredDiff !== null && (
              <p className={`supply-recon-note ${declaredDiff === 0 ? 'supply-recon-ok' : 'supply-recon-warn'}`}>
                {declaredDiff === 0
                  ? 'The declared bill total matches the computed total exactly.'
                  : Math.abs(declaredDiff) <= 1
                    ? `A ${Math.abs(declaredDiff)} paise rounding tolerance is applied. The posted payable stays the computed total.`
                    : `Difference of ${formatINR(Math.abs(declaredDiff))} — correct the lines, shipping or declared total before posting.`}
              </p>
            )}
            {declaredDiff === null && <p className="supply-recon-note">No declared total was entered. The computed total is used for the payable.</p>}
            {purchase?.reconciliation_note && <p className="supply-recon-note">Reconciliation note: {purchase.reconciliation_note}</p>}
            {detail.evaluation && (
              <p className="supply-recon-note">
                Accepted stock: {detail.evaluation.computed.acceptedBaseUnits} base units · free scheme: {detail.evaluation.computed.freeBaseUnits} base units.
              </p>
            )}
            {!isDraft && (
              <p className="supply-recon-note">
                Posted at {purchase?.posted_at ? formatDateTime(purchase.posted_at) : '—'}. These totals are frozen snapshots; later corrections use supplier returns or credit notes.
              </p>
            )}
          </div>
        </div>
      </section>
    )
  }

  const renderList = () => (
    <section className="panel" aria-label="Purchase bills">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">PUR-02 · PUR-04 · PUR-07</span>
          <h3>Purchase bills</h3>
          <p className="panel-sub">Drafts and posted supplier bills from the local ledger. Search by invoice number, supplier name or supplier code.</p>
        </div>
        <span className="panel-count" title="Purchases matching the current filters">
          {total}
        </span>
      </div>

      <form className="supply-toolbar supply-toolbar-wide" onSubmit={runSearch} role="search">
        <div className="supply-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            name="purchaseSearch"
            aria-label="Search purchases"
            placeholder="Invoice number, supplier name or supplier code"
            value={queryInput}
            onChange={(event) => setQueryInput(event.target.value)}
          />
        </div>
        <div className="supply-filter-row">
          <select aria-label="Purchase status filter" name="purchaseStatusFilter" value={statusInput} onChange={(event) => setStatusInput(event.target.value)}>
            <option value="">All statuses</option>
            <option value="draft">Draft</option>
            <option value="posted">Posted</option>
            <option value="cancelled">Cancelled</option>
          </select>
          <select aria-label="Purchase supplier filter" name="purchaseSupplierFilter" value={supplierInput} onChange={(event) => setSupplierInput(event.target.value)}>
            <option value="">All suppliers</option>
            {suppliers.map((supplier) => (
              <option key={supplier.id} value={supplier.id}>
                {supplier.name}
              </option>
            ))}
          </select>
          <button type="submit" className="btn btn-secondary btn-sm">
            Search
          </button>
        </div>
      </form>
      {(applied.q !== '' || applied.status !== '' || applied.supplierId !== '') && (
        <div className="supply-active-filters">
          <span>
            {applied.q !== '' && <>Search “{applied.q}” </>}
            {applied.status !== '' && <>· {purchaseStatusLabel(applied.status)} </>}
            {applied.supplierId !== '' && <>· {suppliers.find((supplier) => supplier.id === applied.supplierId)?.name ?? 'Supplier'} </>}
          </span>
          <button type="button" className="text-button" onClick={clearFilters}>
            Clear filters
          </button>
        </div>
      )}

      {loadingList && (
        <div className="supply-inline-loading">
          <Spinner size={20} /> Loading purchase bills…
        </div>
      )}
      {!loadingList && listError && (
        <Alert tone="error" title="Purchase bills could not be loaded">
          {listError}
          <div className="supply-alert-action">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setListTick((tick) => tick + 1)}>
              <Icon name="refresh" size={15} /> Try again
            </button>
          </div>
        </Alert>
      )}
      {!loadingList && !listError && items.length === 0 && (
        <div className="supply-empty">
          <span className="supply-empty-icon">
            <Icon name="receiving" size={22} />
          </span>
          <strong>{applied.q !== '' || applied.status !== '' || applied.supplierId !== '' ? 'No purchase bills match these filters.' : 'No purchase bills yet.'}</strong>
          <p>
            {applied.q !== '' || applied.status !== '' || applied.supplierId !== ''
              ? 'Clear the filters to see every purchase in this store.'
              : 'Start a manual purchase draft, or import an invoice scan from the Android scanner and turn the parsed rows into a draft.'}
          </p>
          <div className="supply-empty-actions">
            {applied.q !== '' || applied.status !== '' || applied.supplierId !== '' ? (
              <button type="button" className="btn btn-secondary btn-sm" onClick={clearFilters}>
                Clear filters
              </button>
            ) : (
              <>
                {canManage && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowCreate(true)}>
                    <Icon name="plus" size={15} /> New purchase draft
                  </button>
                )}
                {canScan && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/scanner')}>
                    <Icon name="scanner" size={15} /> Open invoice scanner
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {!loadingList && !listError && items.length > 0 && (
        <>
          <div className="table-wrap">
            <table className="data-table supply-purchase-table">
              <caption className="supply-sr-only">Purchase bills in this store</caption>
              <thead>
                <tr>
                  <th scope="col">Invoice</th>
                  <th scope="col">Supplier</th>
                  <th scope="col">Invoice date</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="supply-num">Lines</th>
                  <th scope="col" className="supply-num">Total</th>
                  <th scope="col">Updated</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{item.invoice_no}</strong>
                      {item.source === 'android_ocr' || item.source === 'usb' ? <span className="supply-subline">Created from scanner</span> : null}
                    </td>
                    <td>
                      {item.supplier_name ?? '—'}
                      {item.supplier_code && <span className="supply-subline">{item.supplier_code}</span>}
                    </td>
                    <td>{formatBusinessDate(item.invoice_date)}</td>
                    <td>
                      <StatusPill tone={purchaseStatusTone(item.status)}>{purchaseStatusLabel(item.status)}</StatusPill>
                      {item.status === 'draft' && Number(item.invalid_line_count ?? 0) > 0 && <span className="supply-subline supply-subline-warn">{Number(item.invalid_line_count)} line(s) need attention</span>}
                    </td>
                    <td className="supply-num">{Number(item.line_count ?? 0)}</td>
                    <td className="supply-num">
                      <strong>{formatINR(item.total_paise)}</strong>
                    </td>
                    <td>{formatDateTime(item.updated_at)}</td>
                    <td className="table-actions">
                      <button type="button" className="btn btn-secondary btn-xs" onClick={() => openPurchase(item.id)}>
                        Open <Icon name="arrowRight" size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="supply-list-foot">
            <span className="supply-fineprint">
              Showing {items.length} of {total} purchase bill(s).
            </span>
            {items.length < total && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadMore()} disabled={loadingMore}>
                {loadingMore ? <Spinner size={15} /> : <Icon name="refresh" size={15} />} Load more
              </button>
            )}
          </div>
        </>
      )}
    </section>
  )

  const renderDetail = () => {
    if (detailLoading && !detail) {
      return (
        <section className="panel supply-inline-loading">
          <Spinner size={20} /> Loading purchase detail…
        </section>
      )
    }
    if (detailError) {
      return (
        <section className="panel supply-detail-empty">
          <span className="supply-empty-icon">
            <Icon name="alert" size={22} />
          </span>
          <strong>Purchase detail could not be loaded</strong>
          <p>{detailError}</p>
          <div className="supply-empty-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={backToList}>
              <Icon name="arrowLeft" size={15} /> Back to purchases
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDetailTick((tick) => tick + 1)}>
              <Icon name="refresh" size={15} /> Try again
            </button>
          </div>
        </section>
      )
    }
    if (!detail || !purchase || !totals) return null

    const errCount = detail.validation.errors.length
    const allWarningsCount = allWarnings.length
    const duplicateCount = detail.validation.duplicates.posted.length + detail.validation.duplicates.drafts.length
    return (
      <>
        <div className="supply-detail-nav">
          <button type="button" className="btn btn-ghost btn-sm" onClick={backToList}>
            <Icon name="arrowLeft" size={15} /> All purchases
          </button>
          <div className="supply-detail-nav-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDetailTick((tick) => tick + 1)} disabled={detailLoading}>
              {detailLoading ? <Spinner size={15} /> : <Icon name="refresh" size={15} />} Refresh
            </button>
            {isDraft && canManage && (
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void handleValidate()} disabled={validating || posting}>
                {validating ? <Spinner size={15} /> : <Icon name="check" size={15} />} Validate draft
              </button>
            )}
          </div>
        </div>

        {postError && (
          <Alert
            tone="error"
            title={postError.code === 'NO_OPEN_SHIFT' ? 'Open a cash shift before posting this cash purchase' : postError.code === 'PURCHASE_INVALID' ? 'Purchase has validation errors' : 'Purchase could not be posted'}
            onDismiss={() => setPostError(null)}
          >
            {postError.code === 'NO_OPEN_SHIFT' ? (
              <>
                <p>
                  This purchase is marked cash, so posting takes money from the drawer and needs an open cash shift. Open a shift in Daily close, then come back and post the same draft. Nothing was posted and no stock or
                  payable was recorded.
                </p>
                {canOpenShift && (
                  <div className="supply-alert-action">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/closing')}>
                      <Icon name="closing" size={15} /> Open Daily close
                    </button>
                  </div>
                )}
              </>
            ) : (
              <p>{postError.message}</p>
            )}
          </Alert>
        )}

        <section className="panel supply-detail-head" aria-label="Purchase header">
          <div className="supply-detail-title">
            <div>
              <span className="eyebrow">Purchase bill · {purchase.status === 'posted' ? 'posted snapshot' : purchase.status === 'draft' ? 'draft' : purchase.status}</span>
              <h2>
                Invoice {purchase.invoice_no}
                <span className="supply-title-supplier"> · {purchase.supplier?.name ?? 'Unknown supplier'}</span>
              </h2>
              <div className="supply-badges">
                <StatusPill tone={purchaseStatusTone(purchase.status)}>{purchaseStatusLabel(purchase.status)}</StatusPill>
                <span className="supply-tag">{purchase.payment_mode === 'cash' ? 'Cash purchase' : 'Credit purchase'}</span>
                {purchase.supplier && <span className="supply-tag">{purchase.supplier.code}</span>}
                {purchase.source === 'android_ocr' || purchase.source === 'usb' ? <span className="supply-tag supply-tag-ok">Created from OCR scan</span> : <span className="supply-tag">Manual entry</span>}
                {purchase.payment_mode === 'cash' && isDraft && canPost && <span className="supply-tag supply-tag-warn">Needs an open shift to post</span>}
              </div>
            </div>
            <div className="supply-head-actions">
              {purchase.source_scan_id && canScan && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => openSourceScan(purchase.source_scan_id as string)}>
                  <Icon name="scanner" size={15} /> View source scan
                </button>
              )}
            </div>
          </div>
          <dl className="supply-facts">
            <div>
              <dt>Supplier</dt>
              <dd>
                {purchase.supplier?.name ?? '—'}
                <span className="supply-subline">
                  {purchase.supplier?.code ?? '—'}
                  {purchase.supplier && !purchase.supplier.active ? ' · archived' : ''}
                </span>
              </dd>
            </div>
            <div>
              <dt>Invoice date</dt>
              <dd>{formatBusinessDate(purchase.invoice_date)}</dd>
            </div>
            <div>
              <dt>Invoice number</dt>
              <dd>{purchase.invoice_no}</dd>
            </div>
            <div>
              <dt>Payment mode</dt>
              <dd>{purchase.payment_mode === 'cash' ? 'Cash' : 'Credit'}</dd>
            </div>
            <div>
              <dt>Created</dt>
              <dd>
                {formatDateTime(purchase.created_at)}
                <span className="supply-subline">Draft entered by user {shortId(purchase.created_by)}</span>
              </dd>
            </div>
            <div>
              <dt>Posted</dt>
              <dd>
                {purchase.posted_at ? formatDateTime(purchase.posted_at) : 'Not posted yet'}
                {purchase.posted_by && <span className="supply-subline">Posted by user {shortId(purchase.posted_by)}</span>}
              </dd>
            </div>
            {purchase.source_scan_id && (
              <div>
                <dt>Source scan</dt>
                <dd className="supply-mono">{purchase.source_scan_id}</dd>
              </div>
            )}
            {purchase.notes && (
              <div className="supply-fact-wide">
                <dt>Notes</dt>
                <dd>{purchase.notes}</dd>
              </div>
            )}
          </dl>
        </section>

        {isDraft && (
          <section className="panel" aria-label="Draft validation">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">PUR-07 · validation</span>
                <h3>Draft validation</h3>
                <p className="panel-sub">
                  Checked against the catalogue, pack units, the store business date {formatBusinessDate(businessDate)}, supplier status, duplicate invoices and the declared bill total. Posting re-runs the same checks inside the
                  transaction.
                </p>
              </div>
              <StatusPill tone={detail.validation.valid ? 'good' : 'bad'}>{detail.validation.valid ? 'Valid' : `${errCount} issue${errCount === 1 ? '' : 's'}`}</StatusPill>
            </div>
            {detail.validation.valid && (
              <Alert tone="success" title="Validation passed — ready to post">
                {canPost
                  ? 'Posting will create lots, saleable stock movements and the supplier payable. It cannot be undone.'
                  : 'Posting requires purchase.post. Your role can prepare and validate this draft; the owner posts it.'}
              </Alert>
            )}
            {!detail.validation.valid && (
              <Alert tone="error" title={`${errCount} validation issue${errCount === 1 ? '' : 's'} block posting`}>
                <ul className="supply-issue-list">
                  {detail.validation.errors.map((issue, index) => (
                    <li key={`${issue.code}-${index}`}>
                      <span className="supply-issue-code">{issue.code}</span>
                      {typeof issue.lineNo === 'number' && <span className="supply-issue-line">Line {issue.lineNo}</span>}
                      <span>{issue.message}</span>
                    </li>
                  ))}
                </ul>
                {canManage && <p className="supply-fineprint">Fix the flagged lines in the catalogue or re-enter the draft. Line editing after saving is not part of this screen yet.</p>}
              </Alert>
            )}
            {allWarningsCount > 0 && (
              <Alert tone="warning" title={`${allWarningsCount} warning${allWarningsCount === 1 ? '' : 's'} — review before posting`}>
                <ul className="supply-issue-list">
                  {allWarnings.map((warning, index) => (
                    <li key={`${warning.code}-${index}`}>
                      <span className="supply-issue-code supply-issue-code-warn">{warning.code}</span>
                      {typeof warning.lineNo === 'number' && <span className="supply-issue-line">Line {warning.lineNo}</span>}
                      <span>{warning.message}</span>
                    </li>
                  ))}
                </ul>
              </Alert>
            )}
            {duplicateCount > 0 && (
              <Alert tone="warning" title="Possible duplicate supplier invoice">
                <p>Another posted bill or draft in this store shares the invoice number or source content. Posting a duplicate is blocked by the server.</p>
                <ul className="supply-issue-list">
                  {detail.validation.duplicates.posted.map((dup) => (
                    <li key={dup.id}>
                      <span className="supply-issue-code">POSTED</span>
                      <span>
                        {dup.invoiceNo} · {formatBusinessDate(dup.invoiceDate)} · {formatINR(dup.totalPaise)} (matched on {dup.matchedOn})
                      </span>
                      <button type="button" className="text-button" onClick={() => openPurchase(dup.id)}>
                        Open
                      </button>
                    </li>
                  ))}
                  {detail.validation.duplicates.drafts.map((dup) => (
                    <li key={dup.id}>
                      <span className="supply-issue-code supply-issue-code-warn">DRAFT</span>
                      <span>
                        {dup.invoiceNo} · {formatBusinessDate(dup.invoiceDate)} · {formatINR(dup.totalPaise)} (matched on {dup.matchedOn})
                      </span>
                      <button type="button" className="text-button" onClick={() => openPurchase(dup.id)}>
                        Open
                      </button>
                    </li>
                  ))}
                </ul>
              </Alert>
            )}
          </section>
        )}

        {isDraft && (
          <section className="panel supply-post-panel" aria-label="Posting">
            <div className="supply-post-row">
              <div>
                <span className="eyebrow">PUR-07 · post purchase</span>
                <h3>Post this purchase</h3>
                <p className="panel-sub">
                  {canPost
                    ? `Post ${purchase.invoice_no} for ${formatINR(totals.totalPaise)}. The server re-validates, then atomically records stock lots, saleable movements, the supplier payable and an audit entry. Posting is irreversible.`
                    : 'Posting requires the purchase.post permission (owner). You can prepare and validate the draft; the owner posts it.'}
                </p>
              </div>
              <div className="supply-post-actions">
                {canPost ? (
                  !detail.validation.valid ? (
                    <span className="supply-post-blocked">
                      <Icon name="alert" size={16} /> Fix the {errCount} validation issue{errCount === 1 ? '' : 's'} before posting
                    </span>
                  ) : !confirmPost ? (
                    <button type="button" className="btn btn-primary" onClick={() => setConfirmPost(true)} disabled={posting || validating}>
                      <Icon name="check" size={17} /> Post purchase
                    </button>
                  ) : (
                    <span className="supply-post-blocked">Review the confirmation below before posting.</span>
                  )
                ) : (
                  <StatusPill tone="info">Read-only for your role</StatusPill>
                )}
              </div>
            </div>
            {confirmPost && canPost && detail.validation.valid && (
              <div className="supply-confirm supply-confirm-wide" role="alertdialog" aria-label="Confirm posting this purchase">
                <div>
                  <strong>Confirm posting {purchase.invoice_no}?</strong>
                  <p>
                    {purchase.payment_mode === 'cash'
                      ? 'This is a cash purchase: posting needs an open shift and records the drawer outflow. '
                      : 'This is a credit purchase: posting records a supplier payable. '}
                    {detail.lines.filter((line) => line.accepted_base > 0).length} line(s) will create stock lots. Posted purchases cannot be edited or cancelled.
                  </p>
                </div>
                <div className="supply-confirm-actions">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setConfirmPost(false)} disabled={posting}>
                    Not yet
                  </button>
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void handlePost()} disabled={posting}>
                    {posting ? <Spinner size={15} /> : null} Yes, post purchase
                  </button>
                </div>
              </div>
            )}
          </section>
        )}

        {renderTotals()}

        <section className="panel" aria-label="Purchase lines">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">PUR-03 · pack &amp; line detail</span>
              <h3>Bill lines</h3>
              <p className="panel-sub">Quantities are in the selected purchase unit; base-unit quantities and effective landed cost are derived by the server at posting.</p>
            </div>
            <span className="panel-count">{detail.lines.length}</span>
          </div>
          {detail.lines.length === 0 ? (
            <div className="supply-empty supply-empty-inline">
              <div>
                <strong>This draft has no lines.</strong>
                <p>Line editing after saving is not part of this screen yet. Create a new draft with at least one line.</p>
              </div>
            </div>
          ) : (
            <div className="table-wrap">
              <table className="data-table supply-lines-table">
                <caption className="supply-sr-only">Purchase bill lines</caption>
                <thead>
                  <tr>
                    <th scope="col">#</th>
                    <th scope="col">Product</th>
                    <th scope="col">Batch</th>
                    <th scope="col">Expiry</th>
                    <th scope="col" className="supply-num">Qty</th>
                    <th scope="col" className="supply-num">Free</th>
                    <th scope="col" className="supply-num">Accepted</th>
                    <th scope="col" className="supply-num">PTR</th>
                    <th scope="col" className="supply-num">MRP</th>
                    <th scope="col" className="supply-num">GST</th>
                    <th scope="col" className="supply-num">Line total</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((line) => {
                    const ocrMeta = ocrRowMeta(line.sourceEvidence)
                    const lineIssueCount = line.validationErrors.length
                    const lineWarnCount = line.warnings.length
                    return (
                      <tr key={line.id} className={lineIssueCount > 0 ? 'supply-line-row-invalid' : undefined}>
                        <td>{line.line_no}</td>
                        <td>
                          <strong>{line.product_name_text ?? 'Unmapped product'}</strong>
                          <span className="supply-subline">
                            {line.unit_code ? `Unit: ${line.unit_code}` : 'Default purchase unit'}
                            {line.accepted_base > 0 ? ` · ${line.accepted_base} base accepted` : ''}
                          </span>
                          {(lineIssueCount > 0 || lineWarnCount > 0) && (
                            <span className={`supply-subline ${lineIssueCount > 0 ? 'supply-subline-bad' : 'supply-subline-warn'}`}>
                              {lineIssueCount > 0 ? `${lineIssueCount} error(s)` : ''}
                              {lineIssueCount > 0 && lineWarnCount > 0 ? ' · ' : ''}
                              {lineWarnCount > 0 ? `${lineWarnCount} warning(s)` : ''}
                            </span>
                          )}
                          {ocrMeta && <span className="supply-subline supply-subline-mono">{ocrMeta}</span>}
                        </td>
                        <td>{line.batch_no ?? '—'}</td>
                        <td>{line.expiry_date ? formatBusinessDate(line.expiry_date) : '—'}</td>
                        <td className="supply-num">{line.qty_units}</td>
                        <td className="supply-num">{line.free_units}</td>
                        <td className="supply-num">{line.accepted_units}</td>
                        <td className="supply-num">{formatINR(line.ptr_paise)}</td>
                        <td className="supply-num">{formatINR(line.mrp_paise)}</td>
                        <td className="supply-num">{(line.tax_rate_bp / 100).toFixed(line.tax_rate_bp % 100 === 0 ? 0 : 2)}%</td>
                        <td className="supply-num">
                          <strong>{formatINR(line.line_total_paise)}</strong>
                          {line.effective_unit_cost_micros > 0 && <span className="supply-subline">Landed {unitCostLabel(line.effective_unit_cost_micros)}/base unit</span>}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
          {detail.lines.some((line) => line.validationErrors.length > 0 || line.warnings.length > 0) && (
            <div className="supply-line-notes">
              {detail.lines.map((line) =>
                line.validationErrors.length > 0 || line.warnings.length > 0 ? (
                  <div key={line.id} className="supply-line-note">
                    <strong>Line {line.line_no}</strong>
                    <ul className="supply-issue-list">
                      {line.validationErrors.map((issue, index) => (
                        <li key={`${issue.code}-${index}`}>
                          <span className="supply-issue-code">{issue.code}</span>
                          <span>{issue.message}</span>
                        </li>
                      ))}
                      {line.warnings.map((warning, index) => (
                        <li key={`${warning.code}-${index}`}>
                          <span className="supply-issue-code supply-issue-code-warn">{warning.code}</span>
                          <span>{warning.message}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null,
              )}
            </div>
          )}
        </section>

        {(purchase.status === 'posted' || detail.lots.length > 0 || detail.ledgerEntries.length > 0 || detail.payments.length > 0) && (
          <section className="panel" aria-label="Stock and ledger posting">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">PUR-07 · stock &amp; ledger evidence</span>
                <h3>What posting recorded</h3>
                <p className="panel-sub">Lots and saleable movements are created only for accepted stock. The supplier payable is recorded separately in the ledger; free scheme units ride with accepted paid stock.</p>
              </div>
              <span className="panel-count">{detail.lots.length} lot{detail.lots.length === 1 ? '' : 's'}</span>
            </div>
            {detail.lots.length > 0 ? (
              <div className="table-wrap">
                <table className="data-table">
                  <caption className="supply-sr-only">Lots created by this purchase</caption>
                  <thead>
                    <tr>
                      <th scope="col">Batch</th>
                      <th scope="col">Expiry</th>
                      <th scope="col">Rack</th>
                      <th scope="col" className="supply-num">Received base qty</th>
                      <th scope="col" className="supply-num">MRP</th>
                      <th scope="col" className="supply-num">Landed cost / base</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.lots.map((lot) => (
                      <tr key={lot.id}>
                        <td>
                          <strong>{lot.batch_no}</strong>
                        </td>
                        <td>{formatBusinessDate(lot.expiry_date)}</td>
                        <td>{lot.rack ?? '—'}</td>
                        <td className="supply-num">{lot.received_base_qty}</td>
                        <td className="supply-num">{formatINR(lot.mrp_paise)}</td>
                        <td className="supply-num">{unitCostLabel(lot.landed_cost_micros)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="supply-empty supply-empty-inline">
                <div>
                  <strong>No lots were created.</strong>
                  <p>No accepted paid units were recorded on this bill, so no stock was received. The payable still follows the computed bill total.</p>
                </div>
              </div>
            )}
            <div className="supply-subheading">Supplier ledger &amp; payments</div>
            {detail.ledgerEntries.length > 0 ? (
              <div className="table-wrap">
                <table className="data-table">
                  <caption className="supply-sr-only">Supplier ledger entries for this purchase</caption>
                  <thead>
                    <tr>
                      <th scope="col">Document</th>
                      <th scope="col">Date</th>
                      <th scope="col">Entry</th>
                      <th scope="col">Description</th>
                      <th scope="col" className="supply-num">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.ledgerEntries.map((entry) => (
                      <tr key={entry.id}>
                        <td>
                          <strong>{entry.doc_no ?? '—'}</strong>
                        </td>
                        <td>{formatBusinessDate(entry.doc_date)}</td>
                        <td>{entry.entry_type}</td>
                        <td>{entry.description ?? '—'}</td>
                        <td className="supply-num">{formatINR(entry.amount_paise)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="supply-fineprint">No supplier ledger entry is attached to this purchase yet. The payable is recorded when the purchase is posted.</p>
            )}
            {detail.payments.length > 0 && (
              <div className="table-wrap supply-table-space">
                <table className="data-table">
                  <caption className="supply-sr-only">Payments recorded for this purchase</caption>
                  <thead>
                    <tr>
                      <th scope="col">Payment</th>
                      <th scope="col">Mode</th>
                      <th scope="col">Reference</th>
                      <th scope="col">Date</th>
                      <th scope="col">Status</th>
                      <th scope="col" className="supply-num">Amount</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.payments.map((payment) => (
                      <tr key={payment.id}>
                        <td>
                          <strong className="supply-mono">{shortId(payment.id)}</strong>
                        </td>
                        <td>{payment.mode}</td>
                        <td>{payment.reference ?? '—'}</td>
                        <td>{formatBusinessDate(payment.business_date)}</td>
                        <td>{payment.status}</td>
                        <td className="supply-num">{formatINR(payment.amount_paise)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="supply-fineprint">
              Supplier returns, credit notes and payment settlement are handled by the claims and ledger modules; this screen records only the purchase posting. The purchase is now immutable.
            </p>
          </section>
        )}

        <p className="supply-fineprint supply-detail-foot">
          Purchase id <span className="supply-mono">{purchase.id}</span> · created {formatDateTime(purchase.created_at)} · updated {formatDateTime(purchase.updated_at)}
        </p>
      </>
    )
  }

  return (
    <div className="supply-page">
      <PageHeader
        eyebrow="PUR-01 – PUR-07 · PUR-12"
        title="Receive stock"
        description="Search supplier purchase bills, review line-level validation and reconciliation, create a manual draft, and post accepted stock to lots and the supplier ledger."
        actions={headerActions}
      />

      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {pageError && (
        <Alert tone="error" title="Something went wrong" onDismiss={() => setPageError('')}>
          {pageError}
        </Alert>
      )}
      {!canManage && !selectedId && !showCreate && (
        <Alert tone="info" title="Read-only purchasing for your role">
          You can read purchase bills. Creating or editing drafts requires <code>purchase.manage</code>; posting requires <code>purchase.post</code> (owner).
        </Alert>
      )}
      {!canPost && canManage && !selectedId && !showCreate && (
        <Alert tone="info" title="Draft preparation without posting">
          You can create and validate purchase drafts. Posting a draft requires <code>purchase.post</code> (owner); hand the draft over for review before stock is received.
        </Alert>
      )}

      {showCreate ? (
        <PurchaseCreateForm
          suppliers={suppliers}
          businessDate={businessDate}
          onCreated={onCreated}
          onCancel={() => {
            setShowCreate(false)
            setNotice('')
          }}
          onOpenSuppliers={() => navigate('/suppliers')}
        />
      ) : selectedId ? (
        renderDetail()
      ) : (
        renderList()
      )}
    </div>
  )
}
