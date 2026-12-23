import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { StoreSummary, User } from '../api'
import { isPlainEscape, queryValue, setQueryParams } from '../persist'
import { ApiError, api, errorCode, errorMessage, formatBusinessDate, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner, StatusPill } from '../components/Ui'
import {
  dispositionLabel,
  formatMoney,
  modeLabel,
  newIdempotencyKey,
  shortId,
  statusTone,
  titleCase,
  type ReturnLot,
  type SaleDetail,
  type SaleLine,
  type SaleListItem,
  type SaleReturnView,
} from '../pos'


const WHOLESALE_BASIS_LABELS: Record<string, string> = {
  ptr: 'PTR',
  wholesale_rate: 'Wholesale rate',
  party_price: 'Party price',
  manual_override: 'Manual override',
}

/** STK-01: readable basis label for wholesale invoice lines. */
function basisText(basis: string | null | undefined): string {
  return basis ? (WHOLESALE_BASIS_LABELS[basis] ?? basis) : '—'
}

/** STK-01: paid vs free quantities and physical base split for a sale line (retail: paid = qty, free = 0). */
function lineQtyMeta(line: SaleLine): { wholesale: boolean; paidUnits: number; freeUnits: number; paidBase: number; freeBase: number } {
  const freeUnits = Number(line.free_qty_units ?? 0)
  return {
    wholesale: freeUnits > 0 || Boolean(line.price_basis),
    paidUnits: Number(line.paid_qty_units ?? line.qty_units ?? 0),
    freeUnits,
    paidBase: Number(line.paid_qty_base ?? line.qty_base ?? 0),
    freeBase: Number(line.free_qty_base ?? 0),
  }
}

const RX_APPROVAL_METHOD_LABELS: Record<string, string> = {
  phone: 'phone call',
  whatsapp: 'WhatsApp message',
  sms: 'SMS',
  email: 'email',
  in_person: 'in person',
  written: 'written note',
  other: 'other documented method',
}

function rxApprovalMethodLabel(value: string): string {
  return RX_APPROVAL_METHOD_LABELS[value] ?? value
}

interface InvoicesPageProps {
  user: User
  store: StoreSummary
  navigate: (to: string) => void
}

interface Filters {
  invoiceNo: string
  from: string
  to: string
  status: string
}

interface SaleListResponse {
  items: SaleListItem[]
  total: number
  limit: number
  offset: number
}

interface ReceiptModel {
  invoice: Record<string, any>
  seller: Record<string, any>
  customer: Record<string, any>
  lines: Array<Record<string, any>>
  totals: Record<string, number>
  tenders: Array<Record<string, any>>
  notes?: Record<string, any>
  [key: string]: any
}

interface ReceiptResponse {
  format: string
  html?: string
  receipt?: ReceiptModel
  reprintCount?: number
}

interface DispDraft {
  decision: string
  reason: string
}

function emptyFilters(): Filters {
  return { invoiceNo: '', from: '', to: '', status: '' }
}

function initialFilters(): Filters {
  const invoice = queryValue('invoice')
  const status = queryValue('status')
  return {
    invoiceNo: queryValue('invoiceNo') || invoice,
    from: queryValue('from'),
    to: queryValue('to'),
    status: status === 'posted' || status === 'voided' ? status : '',
  }
}

export default function InvoicesPage({ user, store, navigate }: InvoicesPageProps) {
  const initialInvoice = useMemo(() => queryValue('invoice'), [])
  const initialSaleId = useMemo(() => queryValue('sale'), [])
  // SYS-02: filters and the selected invoice live in the URL so a reload or Back/Forward reopens the same view.
  const [filters, setFilters] = useState<Filters>(initialFilters)
  const [items, setItems] = useState<SaleListItem[]>([])
  const [total, setTotal] = useState(0)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')

  const [selectedId, setSelectedId] = useState('')
  const [detail, setDetail] = useState<SaleDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')

  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState<{ code: string; message: string } | null>(null)

  const [returnQty, setReturnQty] = useState<Record<string, string>>({})
  /** STK-01: free-unit return quantities (base) for wholesale invoices; refund is always ₹0. */
  const [returnFreeQty, setReturnFreeQty] = useState<Record<string, string>>({})
  const [returnMode, setReturnMode] = useState<'cash' | 'credit'>('cash')
  const [returnReason, setReturnReason] = useState('')
  const [returnError, setReturnError] = useState('')
  const [returnBusy, setReturnBusy] = useState(false)

  const [voidReason, setVoidReason] = useState('')
  const [voidConfirm, setVoidConfirm] = useState(false)
  const [voidBusy, setVoidBusy] = useState(false)

  const [receiptModel, setReceiptModel] = useState<ReceiptModel | null>(null)
  const [receiptHtml, setReceiptHtml] = useState('')
  const [receiptFormat, setReceiptFormat] = useState('')
  const [receiptError, setReceiptError] = useState('')
  const [receiptBusy, setReceiptBusy] = useState('')

  const [disposition, setDisposition] = useState<Record<string, DispDraft>>({})
  const [dispBusy, setDispBusy] = useState('')

  const receiptFrameRef = useRef<HTMLIFrameElement>(null)
  const detailRef = useRef<HTMLElement | null>(null)
  const selectedIdRef = useRef('')
  selectedIdRef.current = selectedId
  const returnIdemRef = useRef<string | null>(null)
  const voidIdemRef = useRef<string | null>(null)

  const canReturn = user.permissions.includes('return.create')
  const canVoid = user.permissions.includes('sale.void')
  const canReprint = user.permissions.includes('sale.reprint')
  const canReceipt = canReprint || user.permissions.includes('sale.create')
  const canDispose = user.permissions.includes('return.disposition')

  async function runList(next: Filters): Promise<SaleListResponse | null> {
    setListLoading(true)
    setListError('')
    try {
      const params = new URLSearchParams({ limit: '50' })
      if (next.invoiceNo.trim()) params.set('invoiceNo', next.invoiceNo.trim())
      if (next.from) params.set('from', next.from)
      if (next.to) params.set('to', next.to)
      if (next.status) params.set('status', next.status)
      const res = await api<SaleListResponse>(`/sales?${params.toString()}`)
      setItems(res.items)
      setTotal(res.total)
      return res
    } catch (error) {
      setListError(errorMessage(error))
      setItems([])
      setTotal(0)
      return null
    } finally {
      setListLoading(false)
    }
  }

  useEffect(() => {
    void (async () => {
      const res = await runList(filters)
      if (res && initialInvoice) {
        const match = res.items.find((item) => item.invoice_no.toLowerCase() === initialInvoice.trim().toLowerCase())
        if (match) void openInvoice(match.id)
      } else if (initialSaleId) {
        void openInvoice(initialSaleId)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function resetInvoiceState() {
    setNotice('')
    setActionError(null)
    setReturnQty({})
    setReturnFreeQty({})
    setReturnMode('cash')
    setReturnReason('')
    setReturnError('')
    setVoidReason('')
    setVoidConfirm(false)
    setReceiptModel(null)
    setReceiptHtml('')
    setReceiptFormat('')
    setReceiptError('')
    setDisposition({})
    returnIdemRef.current = null
    voidIdemRef.current = null
  }

  async function openInvoice(id: string) {
    resetInvoiceState()
    setSelectedId(id)
    setDetail(null)
    setDetailError('')
    setDetailLoading(true)
    setQueryParams({ sale: id })
    try {
      const res = await api<SaleDetail>(`/sales/${id}`)
      setDetail(res)
      window.setTimeout(() => {
        const section = detailRef.current
        if (!section) return
        section.scrollIntoView({ block: 'start', behavior: 'auto' })
        section.focus({ preventScroll: true })
      }, 60)
    } catch (error) {
      setDetailError(errorMessage(error))
    } finally {
      setDetailLoading(false)
    }
  }

  async function refreshDetail(id: string) {
    try {
      const res = await api<SaleDetail>(`/sales/${id}`)
      setDetail(res)
    } catch (error) {
      setDetailError(errorMessage(error))
    }
  }

  function closeDetail() {
    setSelectedId('')
    setDetail(null)
    setDetailError('')
    resetInvoiceState()
    setQueryParams({ sale: null, invoice: null })
  }

  /** SYS-02: Escape closes an open invoice detail and returns focus to the row that opened it. */
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!isPlainEscape(event)) return
      const previous = selectedIdRef.current
      if (!previous) return
      event.preventDefault()
      closeDetail()
      window.setTimeout(() => {
        document.querySelector<HTMLElement>(`[data-invoice-open="${previous}"]`)?.focus()
      }, 0)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function submitFilters(event: FormEvent) {
    event.preventDefault()
    const next = { ...filters, invoiceNo: filters.invoiceNo.trim() }
    setQueryParams({
      invoiceNo: next.invoiceNo || null,
      from: next.from || null,
      to: next.to || null,
      status: next.status || null,
      invoice: null,
      sale: null,
    })
    void runList(next)
  }

  function clearFilters() {
    const next = emptyFilters()
    setFilters(next)
    setQueryParams({ invoiceNo: null, from: null, to: null, status: null, invoice: null, sale: null })
    void runList(next)
  }

  /** ArrowDown from the invoice-number box moves focus to the first matching invoice's Open button. */
  function onInvoiceSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'ArrowDown' || event.altKey || event.ctrlKey || event.metaKey) return
    if (items.length === 0) return
    event.preventDefault()
    document.querySelector<HTMLElement>('[data-invoice-open]')?.focus()
  }

  // ── Return helpers (STK-01: wholesale paid/free kinds are capped independently) ────────
  function isWholesaleInvoice(): boolean {
    return detail?.sale?.sale_mode === 'wholesale'
  }
  function soldBaseByKind(line: SaleLine): { paid: number; free: number } {
    if (!isWholesaleInvoice()) return { paid: Number(line.qty_base ?? 0), free: 0 }
    return {
      paid: Number(line.paid_qty_base ?? line.qty_base ?? 0),
      free: Number(line.free_qty_base ?? 0),
    }
  }
  function returnedQtyByKind(lineId: string, kind: 'paid' | 'free'): number {
    return (detail?.returns ?? [])
      .flatMap((ret) => ret.lines)
      .filter((line) => line.sale_line_id === lineId && (line.return_kind ?? 'paid') === kind)
      .reduce((sum, line) => sum + Number(line.qty_base ?? 0), 0)
  }
  function returnableFor(line: SaleLine, kind: 'paid' | 'free'): number {
    return Math.max(0, soldBaseByKind(line)[kind] - returnedQtyByKind(line.id, kind))
  }
  function returnableQty(lineId: string): number {
    const line = detail?.lines.find((entry) => entry.id === lineId)
    if (!line) return 0
    return returnableFor(line, 'paid') + returnableFor(line, 'free')
  }

  async function submitReturn(event: FormEvent) {
    event.preventDefault()
    if (!detail || returnBusy) return
    setReturnError('')
    setActionError(null)
    const saleId = String(detail.sale.id)
    const wholesale = isWholesaleInvoice()
    const chosen: Array<{ saleLineId: string; qtyBase: number; kind?: 'paid' | 'free' }> = []
    for (const line of detail.lines) {
      const rawPaid = (returnQty[line.id] ?? '').trim()
      const rawFree = wholesale ? (returnFreeQty[line.id] ?? '').trim() : ''
      const name = line.product?.name ?? 'this line'
      const paidQty = rawPaid ? Number(rawPaid) : 0
      const freeQty = rawFree ? Number(rawFree) : 0
      if (rawPaid && (!Number.isInteger(paidQty) || paidQty <= 0)) {
        setReturnError(`Paid return quantity for ${name} must be a whole number of base units.`)
        return
      }
      if (rawFree && (!Number.isInteger(freeQty) || freeQty <= 0)) {
        setReturnError(`Free return quantity for ${name} must be a whole number of base units.`)
        return
      }
      const maxPaid = returnableFor(line, 'paid')
      const maxFree = wholesale ? returnableFor(line, 'free') : 0
      if (paidQty > maxPaid) {
        setReturnError(`Only ${maxPaid} paid base units remain returnable for ${name}.`)
        return
      }
      if (freeQty > maxFree) {
        setReturnError(`Only ${maxFree} free base units remain returnable for ${name}.`)
        return
      }
      if (paidQty > 0) chosen.push(wholesale ? { saleLineId: line.id, qtyBase: paidQty, kind: 'paid' } : { saleLineId: line.id, qtyBase: paidQty })
      if (freeQty > 0) chosen.push({ saleLineId: line.id, qtyBase: freeQty, kind: 'free' })
    }
    if (chosen.length === 0) {
      setReturnError('Enter a return quantity for at least one line.')
      return
    }
    if (!returnReason.trim()) {
      setReturnError('A return reason is required.')
      return
    }
    const hasPaidReturn = chosen.some((item) => (item.kind ?? 'paid') === 'paid')
    // A free-only wholesale return refunds ₹0: the API needs neither an open cash shift nor a
    // customer on the sale. The client mirrors that rule and only asks for a customer when money
    // actually moves (paid or mixed returns, credit mode).
    if (returnMode === 'credit' && !detail.sale.customer_id && hasPaidReturn) {
      setReturnError('A credit refund requires a customer on the original sale. This is a walk-in invoice — use a cash refund.')
      return
    }
    setReturnBusy(true)
    const key = returnIdemRef.current ?? newIdempotencyKey('return')
    returnIdemRef.current = key
    try {
      const res = await api<SaleReturnView>(`/sales/${saleId}/returns`, {
        method: 'POST',
        body: { idempotencyKey: key, items: chosen, reason: returnReason.trim(), refundMode: returnMode },
      })
      returnIdemRef.current = null
      const freeOnly = !hasPaidReturn
      setNotice(
        freeOnly
          ? `Return ${res.return.return_no} created for free units · refund ₹0.00 (nothing was charged for free units); original lot COGS reversed and stock quarantined until a pharmacist records disposition.`
          : `Return ${res.return.return_no} created · refund ${formatMoney(res.return.refund_total_paise)} by ${res.return.refund_mode}. Returned stock is quarantined until a pharmacist records its disposition.`,
      )
      setReturnQty({})
      setReturnFreeQty({})
      setReturnReason('')
      setReturnMode('cash')
      await refreshDetail(saleId)
      await runList(filters)
    } catch (error) {
      setActionError({ code: errorCode(error), message: errorMessage(error) })
      if (!(error instanceof ApiError) || error.status !== 0) returnIdemRef.current = null
    } finally {
      setReturnBusy(false)
    }
  }

  // ── Void (owner) ──────────────────────────────────────────────────────────
  async function submitVoid() {
    if (!detail || voidBusy) return
    setActionError(null)
    if (!voidReason.trim()) {
      setActionError({ code: 'VALIDATION_ERROR', message: 'A void reason is required.' })
      return
    }
    setVoidBusy(true)
    const saleId = String(detail.sale.id)
    const key = voidIdemRef.current ?? newIdempotencyKey('void')
    voidIdemRef.current = key
    try {
      const res = await api<SaleDetail>(`/sales/${saleId}/void`, {
        method: 'POST',
        body: { idempotencyKey: key, reason: voidReason.trim() },
      })
      voidIdemRef.current = null
      setDetail(res)
      setVoidConfirm(false)
      setVoidReason('')
      setNotice(`Invoice ${res.sale.invoice_no} voided · stock restored and a linked void record was written.`)
      await runList(filters)
    } catch (error) {
      setActionError({ code: errorCode(error), message: errorMessage(error) })
      if (!(error instanceof ApiError) || error.status !== 0) voidIdemRef.current = null
    } finally {
      setVoidBusy(false)
    }
  }

  // ── Receipts ──────────────────────────────────────────────────────────────
  async function previewReceipt() {
    if (!detail || receiptBusy) return
    setReceiptBusy('preview')
    setReceiptError('')
    setReceiptHtml('')
    try {
      const res = await api<ReceiptResponse>(`/sales/${String(detail.sale.id)}/receipt?format=json`)
      setReceiptModel(res.receipt ?? null)
      setReceiptFormat('json')
    } catch (error) {
      setReceiptError(errorMessage(error))
    } finally {
      setReceiptBusy('')
    }
  }

  async function reprint(format: 'a4' | 'thermal') {
    if (!detail || receiptBusy) return
    setReceiptBusy(format)
    setReceiptError('')
    setReceiptModel(null)
    try {
      const width = store.receiptWidth === '58mm' ? '58mm' : '80mm'
      const res = await api<ReceiptResponse>(`/sales/${String(detail.sale.id)}/reprint`, {
        method: 'POST',
        body: format === 'thermal' ? { format, width } : { format },
      })
      setReceiptHtml(res.html ?? '')
      setReceiptFormat(format)
      setNotice(`Reprint logged (${format === 'a4' ? 'A4' : 'thermal'}) and appended to the invoice print log.`)
      await refreshDetail(String(detail.sale.id))
    } catch (error) {
      setReceiptError(errorMessage(error))
    } finally {
      setReceiptBusy('')
    }
  }

  // ── Pharmacist disposition ────────────────────────────────────────────────
  function dispDraft(lotId: string): DispDraft {
    return disposition[lotId] ?? { decision: '', reason: '' }
  }

  function setDisp(lotId: string, patch: Partial<DispDraft>) {
    setDisposition((prev) => ({ ...prev, [lotId]: { ...(prev[lotId] ?? { decision: '', reason: '' }), ...patch } }))
  }

  function returnLotLabel(lot: ReturnLot): { batch: string; product: string } {
    let batch = shortId(lot.lot_id)
    let product = 'Returned item'
    for (const line of detail?.lines ?? []) {
      const match = line.lots.find((candidate) => candidate.id === lot.sale_line_lot_id || candidate.lot_id === lot.lot_id)
      if (match) {
        batch = match.batch_snapshot
        product = line.product?.name ?? product
        break
      }
    }
    return { batch, product }
  }

  async function submitDisposition(returnId: string, lot: ReturnLot, batch: string) {
    if (!detail || dispBusy) return
    const draft = dispDraft(lot.id)
    if (!draft.decision) {
      setActionError({ code: 'VALIDATION_ERROR', message: `Choose a disposition for batch ${batch}.` })
      return
    }
    if (!draft.reason.trim()) {
      setActionError({ code: 'VALIDATION_ERROR', message: `A disposition reason is required for batch ${batch}.` })
      return
    }
    setDispBusy(lot.id)
    setActionError(null)
    const saleId = String(detail.sale.id)
    try {
      await api(`/sales/${saleId}/returns/${returnId}/dispositions`, {
        method: 'POST',
        body: { returnLotId: lot.id, decision: draft.decision, reason: draft.reason.trim() },
      })
      setNotice(`Batch ${batch} disposition recorded: ${dispositionLabel(draft.decision)}.`)
      setDisposition((prev) => ({ ...prev, [lot.id]: { decision: '', reason: '' } }))
      await refreshDetail(saleId)
    } catch (error) {
      setActionError({ code: errorCode(error), message: errorMessage(error) })
    } finally {
      setDispBusy('')
    }
  }

  const hasReturnable = Boolean(detail?.lines.some((line) => returnableQty(line.id) > 0))

  function renderActionError() {
    if (!actionError) return null
    const isShift = actionError.code === 'NO_OPEN_SHIFT'
    const isReturns = actionError.code === 'HAS_RETURNS'
    return (
      <Alert tone={isShift ? 'warning' : 'error'} title={isShift ? 'Cash shift required' : 'Action not completed'} onDismiss={() => setActionError(null)}>
        <p>{actionError.message}</p>
        {isShift && (
          <p className="pos-alert-guidance">
            Cash refunds and cash-tender voids must land in an open shift for this operator.{' '}
            <a
              href="/closing"
              className="text-link"
              onClick={(event) => {
                event.preventDefault()
                navigate('/closing')
              }}
            >
              Go to Daily close <Icon name="arrowRight" size={13} />
            </a>
          </p>
        )}
        {isReturns && <p className="pos-alert-guidance">Reverse the remaining quantity through a sales return instead — a sale with linked returns cannot be voided.</p>}
        {actionError.code === 'FORBIDDEN' && <p className="pos-alert-guidance">Your role does not hold the permission for this action.</p>}
      </Alert>
    )
  }

  return (
    <div className="pos-page invoices-page">
      <PageHeader
        eyebrow="POS-07 – POS-10"
        title="Invoices &amp; returns"
        description="Search immutable invoices, inspect the original lines, lots, tenders and print log, reprint without touching stock, and reverse a sale only through linked, auditable records."
        actions={
          <button type="button" className="btn btn-secondary" onClick={() => void runList(filters)}>
            <Icon name="refresh" size={16} /> Refresh
          </button>
        }
      />

      <section className="panel pos-list-panel" aria-labelledby="invoice-search-heading">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Invoice history</span>
            <h3 id="invoice-search-heading">Search posted invoices</h3>
            <p className="panel-sub">Filter by invoice number, business date or status. Post a sale in Counter billing to see it here immediately.</p>
          </div>
          <span className="panel-count" aria-label={`${total} matching invoices`}>{total}</span>
        </div>

        <form className="pos-filter-grid" onSubmit={submitFilters} noValidate>
          <Field
            label="Invoice number"
            name="invoiceNo"
            value={filters.invoiceNo}
            onChange={(value) => setFilters((prev) => ({ ...prev, invoiceNo: value }))}
            placeholder="e.g. DEMO0001"
            uxSearch
            onKeyDown={onInvoiceSearchKeyDown}
          />
          <Field label="From date" name="from" type="date" value={filters.from} onChange={(value) => setFilters((prev) => ({ ...prev, from: value }))} />
          <Field label="To date" name="to" type="date" value={filters.to} onChange={(value) => setFilters((prev) => ({ ...prev, to: value }))} />
          <div className="field">
            <label htmlFor="invoice-status-filter">Invoice status</label>
            <select id="invoice-status-filter" value={filters.status} onChange={(event) => setFilters((prev) => ({ ...prev, status: event.target.value }))}>
              <option value="">All statuses</option>
              <option value="posted">Posted</option>
              <option value="voided">Voided</option>
            </select>
          </div>
          <div className="pos-filter-actions">
            <button type="submit" className="btn btn-primary">
              <Icon name="search" size={15} /> Search invoices
            </button>
            <button type="button" className="btn btn-secondary" onClick={clearFilters}>
              Clear
            </button>
          </div>
        </form>

        {listError && (
          <Alert tone="error" title="Invoices could not be loaded" onDismiss={() => setListError('')}>
            {listError}
          </Alert>
        )}

        {listLoading ? (
          <p className="pos-loading-note">
            <Spinner size={16} /> Loading invoices…
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table pos-invoice-table">
              <thead>
                <tr>
                  <th>Invoice</th>
                  <th>Business date / sold</th>
                  <th>Customer</th>
                  <th>Status</th>
                  <th className="pos-num">Total</th>
                  <th>Pending tenders</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="empty-cell">
                      No invoices match these filters. Clear the filters or complete a sale in Counter billing.
                    </td>
                  </tr>
                ) : (
                  items.map((item) => (
                    <tr key={item.id} className={selectedId === item.id ? 'pos-row-selected' : ''}>
                      <td>
                        <strong>{item.invoice_no}</strong>
                        <div className="pos-muted">Series {item.invoice_series}</div>
                      </td>
                      <td>
                        {formatBusinessDate(item.business_date)}
                        <div className="pos-muted">{formatDateTime(item.sold_at)}</div>
                      </td>
                      <td>{item.customerSnapshot?.name || 'Walk-in customer'}</td>
                      <td>
                        <StatusPill tone={statusTone(item.status)}>{titleCase(item.status)}</StatusPill>
                      </td>
                      <td className="pos-num">{formatMoney(item.total_paise)}</td>
                      <td>
                        {item.tenderSummary && item.tenderSummary.pendingPaise > 0 ? (
                          <StatusPill tone="warn">Pending {formatMoney(item.tenderSummary.pendingPaise)}</StatusPill>
                        ) : (
                          <span className="pos-muted">—</span>
                        )}
                      </td>
                      <td className="table-actions">
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          aria-label={`Open invoice ${item.invoice_no}`}
                          data-invoice-open={item.id}
                          onClick={() => void openInvoice(item.id)}
                        >
                          Open
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
        <p className="pos-list-count">
          {total} invoice{total === 1 ? '' : 's'} match the current filters · newest first
        </p>
      </section>

      {detailLoading && (
        <section className="panel pos-detail-loading" aria-live="polite">
          <Spinner size={18} /> Loading invoice detail…
        </section>
      )}
      {detailError && (
        <div id="invoice-detail">
          <Alert tone="error" title="Invoice detail could not be loaded" onDismiss={() => setDetailError('')}>
            {detailError}
          </Alert>
        </div>
      )}

      {detail && !detailLoading && (
        <section className="panel pos-detail-panel" id="invoice-detail" data-testid="invoice-detail" aria-labelledby="invoice-detail-heading" tabIndex={-1} ref={detailRef}>
          <div className="pos-detail-head">
            <div>
              <span className="eyebrow">Invoice detail</span>
              <h2 id="invoice-detail-heading">
                {detail.sale.invoice_no}{' '}
                <StatusPill tone={statusTone(detail.sale.status)}>{titleCase(detail.sale.status)}</StatusPill>
              </h2>
              <p className="panel-sub">
                Business date {formatBusinessDate(detail.sale.business_date)} · sold {formatDateTime(detail.sale.sold_at)} · operator {shortId(detail.sale.created_by)}
              </p>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={closeDetail}>
              <Icon name="close" size={14} /> Close invoice
            </button>
          </div>

          {notice && (
            <Alert tone="success" onDismiss={() => setNotice('')}>
              {notice}
            </Alert>
          )}
          {renderActionError()}

          {detail.void && (
            <Alert tone="warning" title={`Voided ${detail.void.void_no ?? ''}`}>
              <p>
                {formatDateTime(String(detail.void.created_at))} · reason: {detail.void.reason} · refund {formatMoney(Number(detail.void.refund_total_paise ?? 0))} · by{' '}
                {shortId(String(detail.void.created_by ?? ''))}
              </p>
            </Alert>
          )}

          <dl className="pos-meta-grid">
            <div>
              <dt>Customer</dt>
              <dd>
                {detail.sale.customerSnapshot?.name || 'Walk-in customer'}
                {detail.sale.customerSnapshot?.phone ? ` · ${detail.sale.customerSnapshot.phone}` : ''}
                {detail.sale.customerSnapshot?.gstin ? ` · GSTIN ${detail.sale.customerSnapshot.gstin}` : ''}
              </dd>
            </div>
            <div>
              <dt>Prescription reference</dt>
              <dd>{detail.sale.prescriptionReference || '—'}</dd>
            </div>
            <div>
              <dt>Series / number</dt>
              <dd>
                {detail.sale.invoice_series} · #{detail.sale.invoice_number}
              </dd>
            </div>
            <div>
              <dt>Seller snapshot</dt>
              <dd>{detail.sale.sellerSnapshot?.name || '—'}</dd>
            </div>
          </dl>

          <section className="pos-detail-section">
            <h3 className="pos-mini-heading">Original invoice lines, lots &amp; tax</h3>
            <div className="table-wrap">
              <table className="data-table pos-lines-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Item</th>
                    <th>Qty</th>
                    <th>Batch / expiry / qty</th>
                    <th className="pos-num">Rate</th>
                    <th className="pos-num">Discount</th>
                    <th className="pos-num">Taxable</th>
                    <th className="pos-num">GST</th>
                    <th className="pos-num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.lines.map((line) => (
                    <tr key={line.id}>
                      <td>{line.line_no}</td>
                      <td>
                        <strong>{line.product?.name}</strong>
                        {line.product?.strength ? ` · ${line.product.strength}` : ''}
                        <div className="pos-muted">
                          {line.schedule ? `Schedule ${String(line.schedule).toUpperCase()} · ` : ''}HSN {line.hsn ?? '—'}
                        </div>
                        {line.substitution && (
                          <div className="comp-invoice-ref" data-testid={`invoice-substitution-${line.id}`}>
                            <div>
                              <StatusPill tone="info">Rx substitution</StatusPill> Originally <strong>{line.substitution.originalProductName}{line.substitution.originalProductStrength ? ` · ${line.substitution.originalProductStrength}` : ''}</strong>
                            </div>
                            <div className="pos-muted">
                              Prescriber approval: {rxApprovalMethodLabel(line.substitution.prescriberApproval.method)} · ref {line.substitution.prescriberApproval.reference} · approved {formatDateTime(line.substitution.prescriberApproval.approvedAt)}
                            </div>
                            <div className="pos-muted">
                              Pharmacist verified {line.substitution.verifiedAt ? formatDateTime(line.substitution.verifiedAt) : '—'}{line.substitution.verifiedByName ? ` by ${line.substitution.verifiedByName}` : ''} · substitution ref {shortId(line.substitution.id)}
                            </div>
                          </div>
                        )}
                      </td>
                      <td>
                        {(() => {
                          const m = lineQtyMeta(line)
                          if (!m.wholesale) {
                            return (
                              <>
                                {line.qty_units} × {line.product?.unitLabel ?? line.unit_code}
                                <div className="pos-muted">
                                  {line.qty_base} {line.product?.baseUnitLabel ?? 'base'}
                                </div>
                              </>
                            )
                          }
                          return (
                            <>
                              <strong>
                                {m.paidUnits} {line.unit_code}
                                {m.freeUnits > 0 ? ` + ${m.freeUnits} free` : ''}
                              </strong>
                              <div className="pos-muted">
                                {m.paidBase} paid{m.freeBase > 0 ? ` + ${m.freeBase} free` : ''} = {line.qty_base} base total
                              </div>
                              <div className="pos-muted">
                                <StatusPill tone="info">{basisText(line.price_basis)}</StatusPill>
                                {line.price_rule_code ? ` Rule ${line.price_rule_code}` : ''}
                                {line.override_reason ? ` · override: ${line.override_reason}` : ''}
                                {line.trade_scheme_code ? ` · scheme ${line.trade_scheme_code}` : ''}
                                {m.freeUnits > 0 ? ` · free units ₹0 (${line.scheme_gst_policy ?? 'zero-value'})` : ''}
                              </div>
                            </>
                          )
                        })()}
                      </td>
                      <td>
                        {line.lots.map((lot) => (
                          <div key={lot.id} className="pos-lot-line">
                            <strong>{lot.batch_snapshot}</strong> · exp {formatBusinessDate(lot.expiry_snapshot)} · {lot.qty_base} base
                          </div>
                        ))}
                      </td>
                      <td className="pos-num">{formatMoney(line.unit_price_paise)}</td>
                      <td className="pos-num">{formatMoney(line.discount_paise)}</td>
                      <td className="pos-num">{formatMoney(line.taxable_paise)}</td>
                      <td className="pos-num">{formatMoney(Number(line.cgst_paise) + Number(line.sgst_paise) + Number(line.igst_paise))}</td>
                      <td className="pos-num">
                        <strong>{formatMoney(line.line_total_paise)}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="pos-detail-two">
            <section className="pos-detail-section">
              <h3 className="pos-mini-heading">Tenders</h3>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Mode</th>
                      <th className="pos-num">Amount</th>
                      <th className="pos-num">Tendered</th>
                      <th className="pos-num">Change</th>
                      <th>Reference</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.tenders.map((tender) => (
                      <tr key={tender.id}>
                        <td>
                          <strong>{modeLabel(tender.mode)}</strong>
                        </td>
                        <td className="pos-num">{formatMoney(tender.amount_paise)}</td>
                        <td className="pos-num">{formatMoney(tender.tendered_paise)}</td>
                        <td className="pos-num">{formatMoney(tender.change_paise)}</td>
                        <td>{tender.reference || <span className="pos-muted">—</span>}</td>
                        <td>
                          <StatusPill tone={statusTone(tender.status)}>{titleCase(tender.status)}</StatusPill>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
            <section className="pos-detail-section">
              <h3 className="pos-mini-heading">Totals as posted</h3>
              <dl className="pos-totals pos-totals-card">
                <div>
                  <dt>Gross</dt>
                  <dd>{formatMoney(detail.sale.gross_paise)}</dd>
                </div>
                <div>
                  <dt>Discount</dt>
                  <dd>{formatMoney(detail.sale.discount_paise)}</dd>
                </div>
                <div>
                  <dt>Taxable value</dt>
                  <dd>{formatMoney(detail.sale.taxable_paise)}</dd>
                </div>
                {Number(detail.sale.cgst_paise) > 0 && (
                  <div>
                    <dt>CGST</dt>
                    <dd>{formatMoney(detail.sale.cgst_paise)}</dd>
                  </div>
                )}
                {Number(detail.sale.sgst_paise) > 0 && (
                  <div>
                    <dt>SGST</dt>
                    <dd>{formatMoney(detail.sale.sgst_paise)}</dd>
                  </div>
                )}
                {Number(detail.sale.igst_paise) > 0 && (
                  <div>
                    <dt>IGST</dt>
                    <dd>{formatMoney(detail.sale.igst_paise)}</dd>
                  </div>
                )}
                <div>
                  <dt>Round off</dt>
                  <dd>{formatMoney(detail.sale.roundoff_paise)}</dd>
                </div>
                <div className="pos-totals-grand">
                  <dt>Invoice total</dt>
                  <dd>{formatMoney(detail.sale.total_paise)}</dd>
                </div>
              </dl>
            </section>
          </div>

          <section className="pos-detail-section" data-testid="returns-section">
            <h3 className="pos-mini-heading">Returns &amp; quarantine disposition</h3>
            {detail.returns.length === 0 ? (
              <p className="pos-empty-note">No returns recorded against this invoice.</p>
            ) : (
              detail.returns.map((ret) => (
                <article className="pos-return-card" key={ret.return.id}>
                  <header className="pos-return-head">
                    <div>
                      <strong>{ret.return.return_no}</strong>{' '}
                      <StatusPill tone="warn">{titleCase(ret.return.refund_mode)} refund</StatusPill>{' '}
                      <StatusPill tone="good">Refund {formatMoney(ret.return.refund_total_paise)}</StatusPill>
                    </div>
                    <span className="pos-muted">
                      {formatDateTime(ret.return.created_at)} · taxable {formatMoney(ret.return.taxable_reversed_paise)} · tax {formatMoney(ret.return.tax_reversed_paise)} · operator{' '}
                      {shortId(ret.return.created_by)}
                    </span>
                  </header>
                  <p className="pos-return-reason">
                    <strong>Reason:</strong> {ret.return.reason}
                  </p>
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Item</th>
                          <th>Qty returned</th>
                          <th className="pos-num">Refund</th>
                          <th>Quarantined lot</th>
                          <th>Disposition</th>
                        </tr>
                      </thead>
                      <tbody>
                        {ret.lines.map((line) => {
                          const saleLine = detail.lines.find((entry) => entry.id === line.sale_line_id)
                          const productName = saleLine?.product?.name ?? `Product ${shortId(line.product_id)}`
                          return line.lots.map((lot, index) => {
                            const label = returnLotLabel(lot)
                            const pending = lot.disposition === 'quarantined' || !lot.disposition
                            const draft = dispDraft(lot.id)
                            return (
                              <tr key={lot.id}>
                                {index === 0 && (
                                  <td rowSpan={line.lots.length}>
                                    <strong>{productName}</strong>
                                    <div className="pos-muted">
                                      {line.qty_units} × {saleLine?.product?.unitLabel ?? line.unit_code} · {line.qty_base} base
                                    </div>
                                  </td>
                                )}
                                {index === 0 && (
                                  <td rowSpan={line.lots.length}>
                                    <strong>
                                      {line.qty_base} base
                                    </strong>
                                    <div className="pos-muted">
                                      {line.qty_units} × {line.unit_code}
                                    </div>
                                    <StatusPill tone={line.return_kind === 'free' ? 'info' : 'neutral'}>
                                      {line.return_kind === 'free' ? 'Free units · refund ₹0' : 'Paid units'}
                                    </StatusPill>
                                    <div className="pos-muted">COGS reversed {formatMoney(Number(line.cogs_reversed_paise ?? 0))}</div>
                                  </td>
                                )}
                                {index === 0 && (
                                  <td className="pos-num" rowSpan={line.lots.length}>
                                    {formatMoney(line.total_reversed_paise)}
                                    {line.return_kind === 'free' && <div className="pos-muted">₹0 — nothing was charged for free units</div>}
                                  </td>
                                )}
                                <td>
                                  <strong>{label.batch}</strong>
                                  <div className="pos-muted">
                                    {lot.qty_base} base · {label.product}
                                  </div>
                                </td>
                                <td>
                                  {pending ? (
                                    <>
                                      <StatusPill tone="warn">Quarantined — awaiting disposition</StatusPill>
                                      {canDispose ? (
                                        <div className="pos-disposition">
                                          <select
                                            aria-label={`Disposition for batch ${label.batch}`}
                                            value={draft.decision}
                                            onChange={(event) => setDisp(lot.id, { decision: event.target.value })}
                                          >
                                            <option value="">Choose disposition…</option>
                                            <option value="saleable">Return to saleable stock</option>
                                            <option value="disposed">Dispose / destroy</option>
                                            <option value="supplier_return">Hold for supplier return</option>
                                          </select>
                                          <input
                                            aria-label={`Disposition reason for batch ${label.batch}`}
                                            type="text"
                                            placeholder="Reason (required)"
                                            value={draft.reason}
                                            onChange={(event) => setDisp(lot.id, { reason: event.target.value })}
                                          />
                                          <button
                                            type="button"
                                            className="btn btn-primary btn-sm"
                                            aria-label={`Record decision for batch ${label.batch}`}
                                            disabled={dispBusy === lot.id}
                                            onClick={() => void submitDisposition(ret.return.id, lot, label.batch)}
                                          >
                                            {dispBusy === lot.id ? <Spinner size={14} /> : <Icon name="check" size={14} />} Record disposition
                                          </button>
                                        </div>
                                      ) : (
                                        <p className="pos-hint">Awaiting pharmacist disposition — only a pharmacist (return.disposition) can release or dispose quarantined stock.</p>
                                      )}
                                    </>
                                  ) : (
                                    <>
                                      <StatusPill tone={statusTone(lot.disposition)}>{dispositionLabel(lot.disposition)}</StatusPill>
                                      <div className="pos-muted">
                                        {lot.disposition_reason || '—'} · {lot.disposition_at ? formatDateTime(lot.disposition_at) : '—'} · by {shortId(lot.disposition_by)}
                                      </div>
                                    </>
                                  )}
                                </td>
                              </tr>
                            )
                          })
                        })}
                      </tbody>
                    </table>
                  </div>
                </article>
              ))
            )}

            {detail.sale.status === 'voided' && <p className="pos-hint">A voided invoice cannot be returned.</p>}

            {canReturn && detail.sale.status === 'posted' && hasReturnable && (
              <form className="pos-return-form" onSubmit={submitReturn} noValidate aria-label="Create a return">
                <h4>Create a linked return</h4>
                <p className="pos-hint">
                  {isWholesaleInvoice()
                    ? 'Enter paid and/or free quantities in base units. Paid returns refund the paid value proportionally (tax, discount and COGS reversed); free-unit returns refund ₹0 — they were never charged — and reverse only the original lot COGS while quarantining stock. A free-unit-only return needs no open cash shift or customer. Returned stock always moves to quarantine first for pharmacist disposition.'
                    : 'Enter quantities in base units. Returned stock always moves to quarantine first; a pharmacist then records its disposition. Refunds reverse tax, discount and COGS proportionally and are linked to this invoice.'}
                </p>
                {isWholesaleInvoice() ? (
                  <div className="table-wrap">
                    <table className="data-table" aria-label="Wholesale paid and free return quantities">
                      <thead>
                        <tr>
                          <th>Item</th>
                          <th>Paid sold</th>
                          <th>Paid returned</th>
                          <th>Paid returnable</th>
                          <th>Free sold</th>
                          <th>Free returned</th>
                          <th>Free returnable</th>
                          <th>Paid return qty (base)</th>
                          <th>Free return qty (base) · refund ₹0</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.lines
                          .filter((line) => returnableQty(line.id) > 0)
                          .map((line) => {
                            const sold = soldBaseByKind(line)
                            const maxPaid = returnableFor(line, 'paid')
                            const maxFree = returnableFor(line, 'free')
                            return (
                              <tr key={line.id}>
                                <td>
                                  <strong>{line.product?.name}</strong>
                                  <div className="pos-muted">
                                    {line.paid_qty_units ?? line.qty_units} × {line.unit_code} paid
                                    {Number(line.free_qty_units ?? 0) > 0 ? ` + ${line.free_qty_units} free` : ''} = {line.qty_base} {line.product?.baseUnitLabel ?? 'base'}
                                  </div>
                                </td>
                                <td>{sold.paid}</td>
                                <td>{returnedQtyByKind(line.id, 'paid')}</td>
                                <td>{maxPaid}</td>
                                <td>{sold.free}</td>
                                <td>{returnedQtyByKind(line.id, 'free')}</td>
                                <td>{maxFree}</td>
                                <td>
                                  <input
                                    className="pos-inline-input"
                                    aria-label={`Return quantity for ${line.product?.name}`}
                                    type="number"
                                    min={1}
                                    max={Math.max(0, maxPaid)}
                                    step={1}
                                    inputMode="numeric"
                                    disabled={maxPaid <= 0}
                                    placeholder={maxPaid <= 0 ? '0' : undefined}
                                    value={returnQty[line.id] ?? ''}
                                    onChange={(event) => {
                                      setReturnQty((prev) => ({ ...prev, [line.id]: event.target.value }))
                                      returnIdemRef.current = null
                                    }}
                                  />
                                </td>
                                <td>
                                  <input
                                    className="pos-inline-input"
                                    aria-label={`Free return quantity for ${line.product?.name}`}
                                    type="number"
                                    min={1}
                                    max={Math.max(0, maxFree)}
                                    step={1}
                                    inputMode="numeric"
                                    disabled={maxFree <= 0}
                                    placeholder={maxFree <= 0 ? '0' : undefined}
                                    value={returnFreeQty[line.id] ?? ''}
                                    onChange={(event) => {
                                      setReturnFreeQty((prev) => ({ ...prev, [line.id]: event.target.value }))
                                      returnIdemRef.current = null
                                    }}
                                  />
                                </td>
                              </tr>
                            )
                          })}
                      </tbody>
                    </table>
                    <p className="pos-hint">
                      Free units: refund ₹0.00, taxable/tax reversed ₹0.00; only the original lot COGS is reversed and stock is quarantined (original invoice lot allocations). Cumulative caps are enforced separately for paid and free base units.
                    </p>
                  </div>
                ) : (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Item</th>
                          <th>Sold</th>
                          <th>Already returned</th>
                          <th>Returnable</th>
                          <th>Return qty (base)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.lines
                          .filter((line) => returnableQty(line.id) > 0)
                          .map((line) => (
                            <tr key={line.id}>
                              <td>
                                <strong>{line.product?.name}</strong>
                                <div className="pos-muted">
                                  {line.qty_units} × {line.product?.unitLabel ?? line.unit_code} = {line.qty_base} {line.product?.baseUnitLabel ?? 'base'}
                                </div>
                              </td>
                              <td>{line.qty_base}</td>
                              <td>{returnedQtyByKind(line.id, 'paid')}</td>
                              <td>{returnableQty(line.id)}</td>
                              <td>
                                <input
                                  className="pos-inline-input"
                                  aria-label={`Return quantity for ${line.product?.name}`}
                                  type="number"
                                  min={1}
                                  max={returnableQty(line.id)}
                                  step={1}
                                  inputMode="numeric"
                                  value={returnQty[line.id] ?? ''}
                                  onChange={(event) => {
                                    setReturnQty((prev) => ({ ...prev, [line.id]: event.target.value }))
                                    returnIdemRef.current = null
                                  }}
                                />
                              </td>
                            </tr>
                          ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <div className="pos-return-fields">
                  <div className="field">
                    <label htmlFor="return-mode">Refund mode</label>
                    <select
                      id="return-mode"
                      value={returnMode}
                      onChange={(event) => {
                        setReturnMode(event.target.value as 'cash' | 'credit')
                        returnIdemRef.current = null
                      }}
                    >
                      <option value="cash">Cash refund</option>
                      <option value="credit">Credit to customer account</option>
                    </select>
                    <span className="field-hint">
                      Cash refunds need an open shift for this operator; credit refunds need a customer on the invoice and create a ledger credit. A free-unit-only return refunds ₹0 and needs neither an open shift nor a customer.
                    </span>
                  </div>
                  <div className="field">
                    <label htmlFor="return-reason">Return reason</label>
                    <input
                      id="return-reason"
                      type="text"
                      placeholder="e.g. Damaged strip returned by customer"
                      value={returnReason}
                      onChange={(event) => {
                        setReturnReason(event.target.value)
                        returnIdemRef.current = null
                      }}
                    />
                  </div>
                </div>
                {returnError && (
                  <Alert tone="error" onDismiss={() => setReturnError('')}>
                    {returnError}
                  </Alert>
                )}
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary" disabled={returnBusy}>
                    {returnBusy ? <Spinner size={15} /> : <Icon name="refresh" size={15} />} {returnBusy ? 'Creating return…' : 'Create return'}
                  </button>
                </div>
              </form>
            )}
            {!canReturn && (
              <p className="pos-hint">Your role can view invoices but cannot create returns (return.create is required).</p>
            )}
          </section>

          {detail.sale.status === 'posted' && canVoid && (
            <section className="pos-detail-section pos-void-box" data-testid="void-section">
              <h3 className="pos-mini-heading">Void invoice (owner)</h3>
              {voidConfirm ? (
                <>
                  <Alert tone="warning" title="Confirm void">
                    This restores every sold lot to saleable stock and writes a linked void record. It cannot be undone. A confirmed cash tender needs an open shift; UPI/card/credit-only
                    invoices can be voided shiftless.
                  </Alert>
                  <div className="field pos-void-reason">
                    <label htmlFor="void-reason">Void reason</label>
                    <input
                      id="void-reason"
                      type="text"
                      placeholder="e.g. Wrong customer / duplicate bill"
                      value={voidReason}
                      onChange={(event) => {
                        setVoidReason(event.target.value)
                        voidIdemRef.current = null
                      }}
                    />
                  </div>
                  <div className="form-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setVoidConfirm(false)
                        setVoidReason('')
                        voidIdemRef.current = null
                      }}
                    >
                      Cancel
                    </button>
                    <button type="button" className="btn btn-danger" disabled={voidBusy} onClick={() => void submitVoid()}>
                      {voidBusy ? <Spinner size={15} /> : <Icon name="alert" size={15} />} Confirm void
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <p className="pos-hint">
                    Only an owner (sale.void) can void. The server blocks a void when linked returns exist and when a confirmed cash tender would need an open shift. The original
                    invoice stays immutable; the void is a linked record.
                  </p>
                  <div className="form-actions">
                    <button type="button" className="btn btn-danger" onClick={() => setVoidConfirm(true)}>
                      <Icon name="alert" size={15} /> Void invoice
                    </button>
                  </div>
                </>
              )}
            </section>
          )}
          {detail.sale.status === 'posted' && !canVoid && (
            <p className="pos-hint">Voiding an invoice is restricted to the owner role (sale.void).</p>
          )}

          <section className="pos-detail-section" data-testid="receipt-section">
            <h3 className="pos-mini-heading">Receipt &amp; reprint</h3>
            {canReceipt ? (
              <>
                <div className="pos-receipt-actions">
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void previewReceipt()} disabled={receiptBusy !== ''}>
                    {receiptBusy === 'preview' ? <Spinner size={14} /> : <Icon name="eye" size={15} />} Preview receipt (JSON)
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void reprint('a4')} disabled={receiptBusy !== ''}>
                    {receiptBusy === 'a4' ? <Spinner size={14} /> : <Icon name="invoices" size={15} />} Reprint A4
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void reprint('thermal')} disabled={receiptBusy !== ''}>
                    {receiptBusy === 'thermal' ? <Spinner size={14} /> : <Icon name="invoices" size={15} />} Reprint thermal ({store.receiptWidth === '58mm' ? '58mm' : '80mm'})
                  </button>
                </div>
                <p className="pos-hint">
                  Preview returns the read-only receipt model (no print event). A reprint renders the original invoice at its historic prices and appends a print event to the log below.
                </p>
                {receiptError && (
                  <Alert tone="error" onDismiss={() => setReceiptError('')}>
                    {receiptError}
                  </Alert>
                )}
                {receiptModel && <ReceiptModelView model={receiptModel} />}
                {receiptHtml && (
                  <div className="pos-receipt-preview">
                    <div className="pos-receipt-preview-head">
                      <h4 className="pos-mini-heading">Reprint preview · {receiptFormat === 'a4' ? 'A4' : 'thermal'}</h4>
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => receiptFrameRef.current?.contentWindow?.print()}>
                        <Icon name="invoices" size={15} /> Print / Save PDF
                      </button>
                    </div>
                    <iframe ref={receiptFrameRef} title="Printable receipt" className="pos-receipt-frame" srcDoc={receiptHtml} />
                  </div>
                )}
              </>
            ) : (
              <p className="pos-hint">Receipt preview and reprint require sale.reprint or sale.create. Your role has read-only access to this invoice.</p>
            )}
          </section>

          <section className="pos-detail-section" data-testid="print-events">
            <h3 className="pos-mini-heading">Print log</h3>
            {detail.printEvents.length === 0 ? (
              <p className="pos-empty-note">No print attempts logged for this invoice yet.</p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>When</th>
                      <th>Action</th>
                      <th>Format</th>
                      <th>Actor</th>
                      <th>Note</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.printEvents.map((event) => (
                      <tr key={String(event.id)}>
                        <td>{formatDateTime(String(event.created_at))}</td>
                        <td>
                          <StatusPill tone={event.action === 'reprint' ? 'warn' : 'info'}>{titleCase(String(event.action))}</StatusPill>
                        </td>
                        <td>{String(event.format ?? '—')}</td>
                        <td>{shortId(String(event.actor_user_id ?? ''))}</td>
                        <td>{event.note ? String(event.note) : <span className="pos-muted">—</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <details className="pos-audit-details">
            <summary>Audit trail ({detail.auditEvents.length} sale events)</summary>
            {detail.auditEvents.length === 0 ? (
              <p className="pos-empty-note">No sale-level audit events were returned.</p>
            ) : (
              <ul className="pos-audit-list">
                {detail.auditEvents.map((event) => (
                  <li key={String(event.id)}>
                    <span className="pos-muted">{formatDateTime(String(event.created_at))}</span>
                    <strong>{titleCase(String(event.action).replace(/\./g, ' '))}</strong>
                    <span className="pos-muted">by {shortId(String(event.actor_user_id ?? ''))}</span>
                  </li>
                ))}
              </ul>
            )}
          </details>
        </section>
      )}
    </div>
  )
}

function ReceiptModelView({ model }: { model: ReceiptModel }) {
  const invoice = model.invoice ?? {}
  const seller = model.seller ?? {}
  return (
    <div className="pos-receipt-model" data-testid="receipt-preview">
      <div className="pos-receipt-model-head">
        <div>
          <strong>{seller.name}</strong>
          <div className="pos-muted">
            {[seller.address, seller.city, seller.state].filter(Boolean).join(', ')}
            {seller.gstin ? ` · GSTIN ${seller.gstin}` : ''}
          </div>
        </div>
        <div className="pos-receipt-model-meta">
          <StatusPill tone={statusTone(String(invoice.status))}>{titleCase(String(invoice.status))}</StatusPill>
          <div>
            Invoice <strong>{invoice.no}</strong>
          </div>
          <div className="pos-muted">
            {formatBusinessDate(String(invoice.businessDate ?? ''))}
            {invoice.soldAt ? ` · ${formatDateTime(String(invoice.soldAt))}` : ''}
          </div>
        </div>
      </div>
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>Item</th>
              <th>Batch</th>
              <th>Qty</th>
              <th className="pos-num">Rate</th>
              <th className="pos-num">GST</th>
              <th className="pos-num">Total</th>
            </tr>
          </thead>
          <tbody>
            {(model.lines ?? []).map((line, index) => (
              <tr key={`${line.lineNo ?? index}`}>
                <td>
                  <strong>{line.name}</strong>
                  {line.strength ? ` · ${line.strength}` : ''}
                </td>
                <td>{line.batchNo ?? '—'}</td>
                <td>
                  {(() => {
                    const freeU = Number(line.freeQtyUnits ?? 0)
                    const paidU = Number(line.paidQtyUnits ?? line.qtyUnits ?? 0)
                    const wholesaleLine = freeU > 0 || Boolean(line.priceBasis)
                    if (!wholesaleLine) {
                      return (
                        <>
                          {line.qtyUnits} × {line.unitLabel ?? line.unitCode} <span className="pos-muted">({line.qtyBase} base)</span>
                        </>
                      )
                    }
                    return (
                      <>
                        {paidU} × {line.unitCode}
                        {freeU > 0 ? ` + ${freeU} free` : ''}{' '}
                        <span className="pos-muted">
                          ({Number(line.paidQtyBase ?? 0)} paid{Number(line.freeQtyBase ?? 0) > 0 ? ` + ${line.freeQtyBase} free` : ''} = {line.qtyBase} base)
                        </span>
                        <div className="pos-muted">
                          {basisText(line.priceBasis)}
                          {line.priceRuleCode ? ` · ${line.priceRuleCode}` : ''}
                          {line.tradeSchemeCode ? ` · ${line.tradeSchemeCode}` : ''}
                        </div>
                      </>
                    )
                  })()}
                </td>
                <td className="pos-num">{formatMoney(line.unitPricePaise)}</td>
                <td className="pos-num">{formatMoney(Number(line.cgstPaise) + Number(line.sgstPaise) + Number(line.igstPaise))}</td>
                <td className="pos-num">{formatMoney(line.totalPaise)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="pos-receipt-model-foot">
        <ul className="pos-receipt-tenders">
          {(model.tenders ?? []).map((tender, index) => (
            <li key={index}>
              <span>
                {modeLabel(String(tender.mode))}
                {tender.reference ? ` · ${tender.reference}` : ''}
              </span>
              <span>
                {formatMoney(tender.amountPaise)} <StatusPill tone={statusTone(String(tender.status))}>{titleCase(String(tender.status))}</StatusPill>
              </span>
            </li>
          ))}
        </ul>
        <dl className="pos-totals">
          <div>
            <dt>Taxable</dt>
            <dd>{formatMoney(model.totals?.taxablePaise)}</dd>
          </div>
          <div>
            <dt>GST</dt>
            <dd>{formatMoney(model.totals?.taxPaise)}</dd>
          </div>
          <div>
            <dt>Round off</dt>
            <dd>{formatMoney(model.totals?.roundoffPaise)}</dd>
          </div>
          <div className="pos-totals-grand">
            <dt>Total</dt>
            <dd>{formatMoney(model.totals?.totalPaise)}</dd>
          </div>
        </dl>
      </div>
      {model.notes?.rx && <p className="pos-hint">{String(model.notes.rx)}</p>}
      {model.notes?.h1 && <p className="pos-hint">{String(model.notes.h1)}</p>}
    </div>
  )
}
