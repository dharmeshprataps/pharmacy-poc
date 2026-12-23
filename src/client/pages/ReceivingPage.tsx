import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, errorCode, errorMessage, formatBusinessDate, formatDateTime, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { canAccess } from '../routes'
import PurchaseGridEditor from './PurchaseGridEditor'
import { queryValue, setQueryParams } from '../persist'
import {
  formatINR,
  parseRupeesToPaise,
  purchaseStatusLabel,
  purchaseStatusTone,
  shortId,
  type PurchaseStatus,
} from './supply-helpers'

export interface SupplierLite {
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

export interface ValidationIssue {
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

export interface PurchaseLine {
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

export interface PurchaseDetail {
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

interface ReceivingPageProps {
  user: User
  navigate: (path: string) => void
  businessDate: string
}

function unitCostLabel(micros: number): string {
  // Landed cost is stored in micro-paise per base unit (1 paise = 1,000,000 micros).
  return formatINR(Math.round(micros / 1_000_000))
}

function ocrRowMeta(sourceEvidence: unknown): string | null {
  if (!sourceEvidence || typeof sourceEvidence !== 'object') return null
  const value = sourceEvidence as { rowNo?: unknown; outcome?: unknown; matchedBy?: unknown; reviewed?: unknown }
  if (typeof value.rowNo !== 'number') return null
  const outcome = typeof value.outcome === 'string' ? value.outcome : 'reviewed'
  const matchedBy = typeof value.matchedBy === 'string' && value.matchedBy !== 'null' ? ` · via ${value.matchedBy}` : ''
  return `OCR row ${value.rowNo} · ${outcome}${matchedBy}${value.reviewed === true ? ' · verified' : ''}`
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
  // SYS-02: purchase filters and the selected draft persist in the URL across reloads.
  const [queryInput, setQueryInput] = useState(() => queryValue('q'))
  const [statusInput, setStatusInput] = useState(() => queryValue('status'))
  const [supplierInput, setSupplierInput] = useState(() => queryValue('supplier'))
  const [applied, setApplied] = useState(() => ({ q: queryValue('q'), status: queryValue('status'), supplierId: queryValue('supplier') }))
  const [listTick, setListTick] = useState(0)


  const [selectedId, setSelectedId] = useState<string | null>(() => queryValue('purchase') || null)

  useEffect(() => {
    setQueryParams({ purchase: selectedId })
  }, [selectedId])
  const [detail, setDetail] = useState<PurchaseDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailTick, setDetailTick] = useState(0)

  const [showCreate, setShowCreate] = useState(false)
  const [editingDetail, setEditingDetail] = useState<PurchaseDetail | null>(null)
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
    const next = { q: queryInput.trim(), status: statusInput, supplierId: supplierInput }
    setApplied(next)
    setQueryParams({ q: next.q || null, status: next.status || null, supplier: next.supplierId || null, purchase: null })
  }

  const clearFilters = () => {
    setQueryInput('')
    setStatusInput('')
    setSupplierInput('')
    setApplied({ q: '', status: '', supplierId: '' })
    setQueryParams({ q: null, status: null, supplier: null, purchase: null })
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

  /** Called by the purchase grid after create/edit. A blocking issue keeps the user in the grid. */
  const onEditorSaved = (saved: PurchaseDetail, kind: 'validated' | 'draft') => {
    const wasEdit = editingDetail !== null
    setShowCreate(false)
    setEditingDetail(null)
    setDetail(saved)
    setSelectedId(saved.purchase.id)
    if (kind === 'draft') {
      setNotice(
        saved.validation.valid
          ? `Purchase draft ${saved.purchase.invoice_no} saved. Review the validation result, then post it when ready.`
          : `Purchase draft ${saved.purchase.invoice_no} saved. It has validation issues and is on hold — use Edit draft to fix them before posting.`,
      )
    } else {
      setNotice(
        wasEdit
          ? `Purchase draft ${saved.purchase.invoice_no} updated and validated. Review the result, then post it when ready.`
          : `Purchase draft ${saved.purchase.invoice_no} saved. Review the validation result, then post it when ready.`,
      )
    }
    setPageError('')
    setPostError(null)
    if (!wasEdit) {
      setQueryInput('')
      setStatusInput('')
      setSupplierInput('')
      setApplied({ q: '', status: '', supplierId: '' })
    }
    setListTick((tick) => tick + 1)
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  const startEdit = () => {
    if (!detail || detail.purchase.status !== 'draft') return
    setEditingDetail(detail)
    setShowCreate(false)
    setNotice('')
    setPageError('')
    setPostError(null)
    setConfirmPost(false)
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

  const headerActions = showCreate || editingDetail ? undefined : (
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
            setEditingDetail(null)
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
              <button type="button" className="btn btn-secondary btn-sm" onClick={startEdit} disabled={validating || posting}>
                <Icon name="edit" size={15} /> Edit draft
              </button>
            )}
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
                {purchase.source === 'android_ocr' || purchase.source === 'usb' ? (
                  <span className="supply-tag supply-tag-ok">Created from OCR scan</span>
                ) : purchase.source === 'csv_import' ? (
                  <span className="supply-tag">CSV / XLSX import</span>
                ) : (
                  <span className="supply-tag">Manual entry</span>
                )}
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
        description="Search supplier purchase bills, correct drafts in a compact keyboard-driven purchase grid, reconcile the bill and post accepted stock to lots and the supplier ledger."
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
        <PurchaseGridEditor
          mode="create"
          suppliers={suppliers}
          businessDate={businessDate}
          canManage={canManage}
          onSaved={onEditorSaved}
          onCancel={() => {
            setShowCreate(false)
            setNotice('')
          }}
          onOpenSuppliers={() => navigate('/suppliers')}
        />
      ) : editingDetail ? (
        <PurchaseGridEditor
          mode="edit"
          initialDetail={editingDetail}
          suppliers={suppliers}
          businessDate={businessDate}
          canManage={canManage}
          onSaved={onEditorSaved}
          onCancel={() => {
            setEditingDetail(null)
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
