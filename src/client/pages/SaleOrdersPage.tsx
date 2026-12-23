import { useEffect, useMemo, useRef, useState } from 'react'
import type { User } from '../api'
import { api, errorCode, errorMessage, formatBusinessDate } from '../api'
import { Alert, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { Icon } from '../components/Icons'
import { formatMoney, newIdempotencyKey } from '../pos'

interface Props {
  user: User
  navigate?: (path: string) => void
}

interface UnitOption {
  code: string
  label: string
  factorToBase: number
  canSell?: boolean
}
interface ProductSearchItem {
  id: string
  skuCode: string
  name: string
  strength: string | null
}
interface ProductDetail {
  product: { id: string; name: string; strength: string | null; packLabel: string; baseUnitLabel: string }
  units: UnitOption[]
}
interface CustomerOption {
  id: string
  name: string
  phone: string | null
  customerCategory?: string | null
  creditLimitPaise?: number
}
interface QuoteLine {
  index: number
  productId: string
  name: string | null
  unitCode: string
  qtyUnits: number
  qtyBase: number
  unitPricePaise: number
  unitMrpPaise: number
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  lineTotalPaise: number
}
interface EligibleScheme {
  id: string
  code: string
  name: string
  applyUnitCode: string
  paidQtyUnits: number
  freeQtyUnits: number
  computedFreeQtyUnits: number
  multiples: number
  why: string
  policyBlocked: boolean
}
interface QuoteWholesaleLine {
  lineIndex: number
  basis: string
  basisLabel: string
  rule: { id: string; code: string; name: string; ratePaise: number; rateUnitCode: string; discountBp: number } | null
  unitPricePaise: number
  paidQtyUnits: number
  freeQtyUnits: number
  paidQtyBase: number
  freeQtyBase: number
  totalQtyBase: number
  scheme: { id: string; code: string; name: string; paidQtyUnits: number; freeQtyUnits: number; applyUnitCode: string } | null
  eligibleSchemes: EligibleScheme[]
  why: string
}
interface QuoteResponse {
  totals: { grossPaise: number; discountPaise: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; roundoffPaise: number; totalPaise: number }
  lines: QuoteLine[]
  warnings: Array<{ code?: string; message: string }>
  wholesale: { policy: { configured: boolean; schemeGstPolicy: string | null; policyReference: string | null; message: string }; lines: QuoteWholesaleLine[] } | null
}

interface RowDraft {
  key: string
  productId: string
  name: string
  unitCode: string
  units: UnitOption[]
  qtyUnits: string
  schemeId: string
}

interface OrderSummary {
  id: string
  orderNo: string
  status: string
  customerName: string
  source: string
  sourceReference: string | null
  requestedDate: string
  reference: string | null
  totalPaise: number
  outstandingBase: number
  reservedBase: number
  shortageBase: number
  anyInvoiced?: boolean
  createdAt?: string
}
interface OrderLineView {
  id: string
  lineNo: number
  productId: string
  product: Record<string, any>
  unitCode: string
  unitFactor: number
  orderedPaidUnits: number
  orderedFreeUnits: number
  orderedPaidBase: number
  orderedFreeBase: number
  orderedTotalBase: number
  invoicedPaidBase: number
  invoicedFreeBase: number
  invoicedTotalBase: number
  deliveredPaidBase: number
  deliveredFreeBase: number
  deliveredTotalBase: number
  challanInvoicedPaidBase: number
  challanInvoicedFreeBase: number
  deliveredOpenPaidBase: number
  deliveredOpenFreeBase: number
  deliveredOpenTotalBase: number
  undeliveredPaidBase: number
  undeliveredFreeBase: number
  undeliveredTotalBase: number
  undeliveredPaidUnits: number
  undeliveredFreeUnits: number
  reservedBase: number
  remainingPaidBase: number
  remainingFreeBase: number
  remainingPaidUnits: number
  remainingFreeUnits: number
  remainingTotalBase: number
  remainingTotalUnits: number
  shortageBase: number
  unitPricePaise: number
  unitMrpPaise: number
  priceBasis: string | null
  priceRuleCode: string | null
  tradeSchemeCode: string | null
  tradeSchemeId: string | null
  schemeGstPolicy: string | null
  overrideReason: string | null
  grossPaise: number
  discountPaise: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  lineTotalPaise: number
  notes: string | null
}
interface OrderView {
  order: Record<string, any>
  lines: OrderLineView[]
  invoices: Array<Record<string, any>>
  challans: Array<Record<string, any>>
  reservations: Array<Record<string, any>>
  outstanding: { paidBase: number; freeBase: number; totalBase: number; reservedBase: number; deliveredNotInvoicedBase: number; undeliveredBase?: number; shortageBase: number }
  auditEvents?: Array<Record<string, any>>
}
interface ChallanSummary {
  id: string
  challanNo: string
  status: string
  orderId: string
  orderNo: string
  customerName: string
  businessDate: string
  issuedAt: string
  deliveryType: string
  totalQtyBase: number
  paidQtyBase: number
  freeQtyBase: number
  invoicedQtyBase: number
  receivedBy?: string | null
}
interface ChallanView {
  challan: Record<string, any>
}

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  on_hold: 'On hold',
  confirmed: 'Confirmed',
  partially_fulfilled: 'Partially fulfilled',
  completed: 'Completed',
  cancelled: 'Cancelled',
  expired: 'Expired',
  issued: 'Issued',
  posted: 'Posted',
  voided: 'Voided',
}
function statusLabel(s: string): string {
  return STATUS_LABEL[s] ?? s
}
function statusTone(s: string): 'neutral' | 'info' | 'good' | 'warn' | 'bad' {
  if (s === 'completed' || s === 'posted') return 'good'
  if (s === 'cancelled' || s === 'expired' || s === 'voided') return 'bad'
  if (s === 'partially_fulfilled' || s === 'on_hold') return 'warn'
  if (s === 'confirmed' || s === 'issued' || s === 'draft') return s === 'draft' ? 'neutral' : 'info'
  return 'neutral'
}
function basisLabel(basis: string | null | undefined, fallback?: string | null): string {
  const labels: Record<string, string> = { ptr: 'PTR', wholesale_rate: 'Wholesale rate', party_price: 'Party price', manual_override: 'Manual override' }
  return (basis && labels[basis]) || fallback || basis || '—'
}
function unitQty(n: number | undefined | null): string {
  const v = Number(n ?? 0)
  return Number.isInteger(v) ? String(v) : v.toFixed(2)
}
function todayIso(): string {
  return new Date().toISOString().slice(0, 10)
}

export default function SaleOrdersPage({ user, navigate }: Props) {
  const canManage = user.permissions.includes('sale_order.manage')
  const canVoid = user.permissions.includes('sale.void')
  const [tab, setTab] = useState<'orders' | 'challans'>('orders')
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')

  // ── Orders queue ──
  const [orders, setOrders] = useState<OrderSummary[]>([])
  const [ordersTotal, setOrdersTotal] = useState(0)
  const [ordersLoading, setOrdersLoading] = useState(false)
  const [q, setQ] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const [tick, setTick] = useState(0)

  // ── Challans queue ──
  const [challans, setChallans] = useState<ChallanSummary[]>([])
  const [challanQ, setChallanQ] = useState('')
  const [challanStatus, setChallanStatus] = useState('')
  const [challansLoading, setChallansLoading] = useState(false)
  const [challanTick, setChallanTick] = useState(0)

  // ── Selected documents ──
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null)
  const [detail, setDetail] = useState<OrderView | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [selectedChallanId, setSelectedChallanId] = useState<string | null>(null)
  const [challanDetail, setChallanDetail] = useState<ChallanView | null>(null)

  // ── Editor (new/edit draft) ──
  const [editorOpen, setEditorOpen] = useState(false)
  const [editingOrderId, setEditingOrderId] = useState<string | null>(null)
  const [customers, setCustomers] = useState<CustomerOption[]>([])
  const [customerId, setCustomerId] = useState('')
  const [source, setSource] = useState('counter')
  const [sourceReference, setSourceReference] = useState('')
  const [reference, setReference] = useState('')
  const [requestedDate, setRequestedDate] = useState(todayIso())
  const [expiresOn, setExpiresOn] = useState('')
  const [deliveryType, setDeliveryType] = useState<'delivery' | 'pickup'>('delivery')
  const [deliveryNote, setDeliveryNote] = useState('')
  const [notes, setNotes] = useState('')
  const [rows, setRows] = useState<RowDraft[]>([])
  const [productQuery, setProductQuery] = useState('')
  const [productResults, setProductResults] = useState<ProductSearchItem[]>([])
  const [productBusy, setProductBusy] = useState(false)
  const [quote, setQuote] = useState<QuoteResponse | null>(null)
  const [quoteError, setQuoteError] = useState('')
  const [quoteLoading, setQuoteLoading] = useState(false)
  const rowSeq = useRef(0)

  // ── Detail actions: reserve / challan / invoice / cancel / print ──
  const [busy, setBusy] = useState('')
  const [challanFormOpen, setChallanFormOpen] = useState(false)
  const [challanItems, setChallanItems] = useState<Record<string, { paid: string; free: string }>>({})
  const [challanReceivedBy, setChallanReceivedBy] = useState('')
  const [challanVehicleRef, setChallanVehicleRef] = useState('')
  const [challanNote, setChallanNote] = useState('')
  const [invoiceFormOpen, setInvoiceFormOpen] = useState(false)
  const [invoiceChallanId, setInvoiceChallanId] = useState<string | null>(null)
  const [invoiceItems, setInvoiceItems] = useState<Record<string, { paid: string; free: string }>>({})
  const [invoicePreview, setInvoicePreview] = useState<Record<string, any> | null>(null)
  const [invoicePreviewError, setInvoicePreviewError] = useState('')
  const [invoicePreviewLoading, setInvoicePreviewLoading] = useState(false)
  const [invoiceMode, setInvoiceMode] = useState<'credit' | 'cash' | 'upi' | 'card'>('credit')
  const [invoiceRef, setInvoiceRef] = useState('')
  const [cancelOpen, setCancelOpen] = useState(false)
  const [cancelReason, setCancelReason] = useState('')
  const [printModal, setPrintModal] = useState<{ title: string; html: string; documentType: string; documentId: string; idempotencyKey: string } | null>(null)
  const [printBusy, setPrintBusy] = useState(false)
  const [challanCancelReason, setChallanCancelReason] = useState('')
  const [challanCancelOpen, setChallanCancelOpen] = useState(false)

  // ── Load queues ──
  useEffect(() => {
    let alive = true
    setOrdersLoading(true)
    const params = new URLSearchParams()
    if (q.trim()) params.set('q', q.trim())
    if (statusFilter) params.set('status', statusFilter)
    if (fromDate) params.set('from', fromDate)
    if (toDate) params.set('to', toDate)
    params.set('limit', '100')
    void api<{ items: OrderSummary[]; total: number }>(`/sale-orders?${params.toString()}`)
      .then((res) => { if (alive) { setOrders(res.items ?? []); setOrdersTotal(res.total ?? 0) } })
      .catch((e) => { if (alive) setActionError(errorMessage(e)) })
      .finally(() => { if (alive) setOrdersLoading(false) })
    return () => { alive = false }
  }, [q, statusFilter, fromDate, toDate, tick])

  useEffect(() => {
    let alive = true
    setChallansLoading(true)
    const params = new URLSearchParams()
    if (challanQ.trim()) params.set('q', challanQ.trim())
    if (challanStatus) params.set('status', challanStatus)
    params.set('limit', '100')
    void api<{ items: ChallanSummary[] }>(`/delivery-challans?${params.toString()}`)
      .then((res) => { if (alive) setChallans(res.items ?? []) })
      .catch((e) => { if (alive) setActionError(errorMessage(e)) })
      .finally(() => { if (alive) setChallansLoading(false) })
    return () => { alive = false }
  }, [challanQ, challanStatus, challanTick])

  useEffect(() => {
    if (!editorOpen) return
    void api<{ items: CustomerOption[] }>('/customers?limit=200')
      .then((res) => {
        const list = res.items ?? []
        setCustomers(list)
        setCustomerId((prev) => prev || list[0]?.id || '')
      })
      .catch(() => {})
  }, [editorOpen])

  // Product search in the editor.
  useEffect(() => {
    const term = productQuery.trim()
    if (!term || !editorOpen) { setProductResults([]); return }
    let alive = true
    const t = window.setTimeout(() => {
      setProductBusy(true)
      void api<{ items: ProductSearchItem[] }>(`/products?q=${encodeURIComponent(term)}&status=active&limit=8`)
        .then((res) => { if (alive) setProductResults(res.items ?? []) })
        .catch(() => { if (alive) setProductResults([]) })
        .finally(() => { if (alive) setProductBusy(false) })
    }, 160)
    return () => { alive = false; window.clearTimeout(t) }
  }, [productQuery, editorOpen])

  // Live quote preview for the editor grid (wholesale pricing + scheme eligibility + free qty).
  useEffect(() => {
    if (!editorOpen || !customerId || rows.length === 0) { setQuote(null); setQuoteError(''); return }
    let alive = true
    const t = window.setTimeout(() => {
      setQuoteLoading(true)
      const items = rows.map((r) => ({ productId: r.productId, unitCode: r.unitCode, qtyUnits: Number(r.qtyUnits) || 0, ...(r.schemeId ? { tradeSchemeId: r.schemeId } : {}) }))
      void api<QuoteResponse>('/sales/quote', { method: 'POST', body: { saleMode: 'wholesale', customerId, items } })
        .then((res) => { if (alive) { setQuote(res); setQuoteError('') } })
        .catch((e) => { if (alive) { setQuote(null); setQuoteError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`) } })
        .finally(() => { if (alive) setQuoteLoading(false) })
    }, 240)
    return () => { alive = false; window.clearTimeout(t) }
  }, [editorOpen, customerId, rows])

  // Invoice preview (partial/full) in the detail panel.
  useEffect(() => {
    if (!invoiceFormOpen || !detail || !selectedOrderId) { setInvoicePreview(null); setInvoicePreviewError(''); return }
    const items = Object.entries(invoiceItems)
      .map(([orderLineId, v]) => ({ orderLineId, qtyUnits: Number(v.paid) || 0, freeQtyUnits: Number(v.free) || 0 }))
      .filter((it) => it.qtyUnits > 0 || it.freeQtyUnits > 0)
    if (items.length === 0) { setInvoicePreview(null); setInvoicePreviewError(''); return }
    let alive = true
    const t = window.setTimeout(() => {
      setInvoicePreviewLoading(true)
      void api<Record<string, any>>(`/sale-orders/${selectedOrderId}/invoice-preview`, { method: 'POST', body: { items, ...(invoiceChallanId ? { challanId: invoiceChallanId } : {}) } })
        .then((res) => { if (alive) { setInvoicePreview(res); setInvoicePreviewError('') } })
        .catch((e) => { if (alive) { setInvoicePreview(null); setInvoicePreviewError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`) } })
        .finally(() => { if (alive) setInvoicePreviewLoading(false) })
    }, 240)
    return () => { alive = false; window.clearTimeout(t) }
  }, [invoiceFormOpen, detail, selectedOrderId, invoiceItems, invoiceChallanId])

  async function loadOrder(id: string) {
    setSelectedOrderId(id)
    setDetailLoading(true)
    setActionError('')
    try {
      const res = await api<OrderView>(`/sale-orders/${id}`)
      setDetail(res)
    } catch (e) {
      setDetail(null)
      setActionError(errorMessage(e))
    } finally {
      setDetailLoading(false)
    }
  }

  async function loadChallan(id: string) {
    setSelectedChallanId(id)
    setActionError('')
    try {
      const res = await api<ChallanView>(`/delivery-challans/${id}`)
      setChallanDetail(res)
    } catch (e) {
      setChallanDetail(null)
      setActionError(errorMessage(e))
    }
  }

  function openNewOrder() {
    setEditingOrderId(null)
    setEditorOpen(true)
    setCustomerId('')
    setSource('counter')
    setSourceReference('')
    setReference('')
    setRequestedDate(todayIso())
    setExpiresOn('')
    setDeliveryType('delivery')
    setDeliveryNote('')
    setNotes('')
    setRows([])
    setProductQuery('')
    setQuote(null)
    setQuoteError('')
    setActionError('')
    setNotice('')
    setTimeout(() => document.getElementById('so-product-search')?.focus(), 0)
  }

  function openEditDraft() {
    if (!detail) return
    const o = detail.order
    setEditingOrderId(String(o.id))
    setEditorOpen(true)
    setCustomerId(String(o.customerId ?? ''))
    setSource(String(o.source ?? 'counter'))
    setSourceReference(String(o.sourceReference ?? ''))
    setReference(String(o.reference ?? ''))
    setRequestedDate(String(o.requestedDate ?? todayIso()))
    setExpiresOn(String(o.expiresOn ?? ''))
    setDeliveryType(o.deliveryType === 'pickup' ? 'pickup' : 'delivery')
    setDeliveryNote(String(o.deliveryNote ?? ''))
    setNotes(String(o.notes ?? ''))
    setRows(detail.lines.map((l) => ({
      key: `edit-${l.id}`,
      productId: l.productId,
      name: String(l.product?.name ?? ''),
      unitCode: l.unitCode,
      units: [{ code: l.unitCode, label: String(l.product?.unitLabel ?? l.unitCode), factorToBase: l.unitFactor }],
      qtyUnits: String(l.orderedPaidUnits),
      schemeId: l.tradeSchemeId ?? '',
    })))
    setProductQuery('')
    setQuote(null)
    setQuoteError('')
  }

  async function addProduct(item: ProductSearchItem) {
    if (rows.some((r) => r.productId === item.id)) {
      setNotice(`${item.name} is already on this order — edit its quantity instead.`)
      return
    }
    try {
      const detailRes = await api<ProductDetail>(`/products/${item.id}`)
      const units = (detailRes.units ?? []).filter((u) => u.canSell !== false).sort((a, b) => b.factorToBase - a.factorToBase)
      if (units.length === 0) { setNotice(`"${item.name}" has no sellable unit.`); return }
      rowSeq.current += 1
      setRows((prev) => [...prev, { key: `row-${rowSeq.current}`, productId: item.id, name: detailRes.product.name, unitCode: units[0].code, units, qtyUnits: '1', schemeId: '' }])
      setProductQuery('')
      setProductResults([])
    } catch (e) {
      setActionError(errorMessage(e))
    }
  }

  function updateRow(key: string, patch: Partial<RowDraft>) {
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)))
  }

  async function saveOrder(confirmAfter: boolean) {
    if (busy) return
    if (!customerId) { setActionError('Choose a customer for the sale order.'); return }
    if (rows.length === 0) { setActionError('Add at least one product line.'); return }
    setBusy('save')
    setActionError('')
    setNotice('')
    try {
      const ql = quote?.wholesale?.lines ?? []
      const items = rows.map((r, i) => ({
        productId: r.productId,
        unitCode: r.unitCode,
        qtyUnits: Number(r.qtyUnits) || 0,
        ...(r.schemeId ? { tradeSchemeId: r.schemeId, freeQtyUnits: ql[i]?.freeQtyUnits ?? 0 } : {}),
      }))
      const payload = {
        customerId,
        source,
        sourceReference: sourceReference.trim() || null,
        reference: reference.trim() || null,
        requestedDate: requestedDate || todayIso(),
        expiresOn: expiresOn || null,
        deliveryType,
        deliveryNote: deliveryNote.trim() || null,
        notes: notes.trim() || null,
        items,
      }
      let saved: OrderView
      if (editingOrderId) {
        saved = await api<OrderView>(`/sale-orders/${editingOrderId}`, { method: 'PATCH', body: payload })
      } else {
        saved = await api<OrderView>('/sale-orders', { method: 'POST', body: { ...payload, idempotencyKey: newIdempotencyKey('so-create') } })
      }
      let orderId = String(saved.order.id)
      if (confirmAfter) {
        const confirmed = await api<OrderView>(`/sale-orders/${orderId}/confirm`, { method: 'POST', body: {} })
        saved = confirmed
      }
      setEditorOpen(false)
      setEditingOrderId(null)
      setDetail(saved)
      setSelectedOrderId(orderId)
      setNotice(confirmAfter ? `Sale order ${saved.order.orderNo} saved and confirmed — stock/reservations are still separate until you reserve or invoice.` : `Sale order ${saved.order.orderNo} saved as draft.`)
      setTick((t) => t + 1)
      setTab('orders')
    } catch (e) {
      setActionError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`)
    } finally {
      setBusy('')
    }
  }

  async function runOrderAction(action: string, fn: () => Promise<any>, success: string) {
    if (busy) return
    setBusy(action)
    setActionError('')
    setNotice('')
    try {
      const res = await fn()
      setNotice(typeof success === 'string' ? success : success)
      if (res && res.order) {
        setDetail(res as OrderView)
        if (res.order?.id) setSelectedOrderId(String(res.order.id))
      } else if (res && res.id) {
        await loadOrder(String(res.id))
      } else if (selectedOrderId) {
        await loadOrder(selectedOrderId)
      }
      setTick((t) => t + 1)
      setChallanTick((t) => t + 1)
    } catch (e) {
      setActionError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`)
    } finally {
      setBusy('')
    }
  }

  async function confirmOrder() {
    await runOrderAction('confirm', () => api<OrderView>(`/sale-orders/${selectedOrderId}/confirm`, { method: 'POST', body: {} }), 'Order confirmed with the current STK-01 quote snapshot. Reserve stock or invoice next.')
  }
  async function repriceOrder() {
    await runOrderAction('reprice', () => api<OrderView>(`/sale-orders/${selectedOrderId}/reprice`, { method: 'POST', body: {} }), 'Order repriced from the current wholesale rules/schemes — preview becomes postable.')
  }
  async function reserveStock(allowPartial: boolean) {
    await runOrderAction('reserve', () => api<OrderView>(`/sale-orders/${selectedOrderId}/reserve`, { method: 'POST', body: { allowPartial } }), allowPartial ? 'Reserved what was eligible; any shortage stays as backorder.' : 'Reserved the full remaining quantity FEFO through the shared reservation lifecycle.')
  }
  async function releaseReservations() {
    await runOrderAction('release', () => api<OrderView>(`/sale-orders/${selectedOrderId}/release`, { method: 'POST', body: {} }), 'Reservations released back to saleable stock.')
  }
  async function holdOrder() {
    await runOrderAction('hold', () => api<OrderView>(`/sale-orders/${selectedOrderId}/hold`, { method: 'POST', body: {} }), 'Order put on hold (still editable, no stock held).')
  }
  async function resumeOrder() {
    await runOrderAction('resume', () => api<OrderView>(`/sale-orders/${selectedOrderId}/resume`, { method: 'POST', body: {} }), 'Order resumed to draft.')
  }
  async function submitCancelOrder() {
    if (!cancelReason.trim()) { setActionError('A cancellation reason is required.'); return }
    await runOrderAction('cancel', () => api<OrderView>(`/sale-orders/${selectedOrderId}/cancel`, { method: 'POST', body: { reason: cancelReason.trim() } }), 'Remaining quantity cancelled; active reservations released. Issued documents remain linked as history.')
    setCancelOpen(false)
    setCancelReason('')
  }

  function openChallanForm() {
    if (!detail) return
    // Deliverable = undelivered remaining (remaining net of returns minus delivered-not-invoiced on
    // issued challans). The server recomputes and validates the same caps; prefilled 0 means nothing
    // can be delivered for that line until the open challan is invoiced/cancelled.
    const prefill: Record<string, { paid: string; free: string }> = {}
    for (const l of detail.lines) {
      prefill[l.id] = { paid: String(Math.round((l.undeliveredPaidUnits ?? 0) * 100) / 100), free: String(Math.round((l.undeliveredFreeUnits ?? 0) * 100) / 100) }
    }
    setChallanItems(prefill)
    setChallanReceivedBy('')
    setChallanVehicleRef('')
    setChallanNote('')
    setChallanFormOpen(true)
    setInvoiceFormOpen(false)
    setCancelOpen(false)
  }

  async function submitChallan() {
    if (!detail || busy) return
    setBusy('challan')
    setActionError('')
    setNotice('')
    try {
      const items = detail.lines.map((l) => ({ orderLineId: l.id, qtyUnits: Number(challanItems[l.id]?.paid ?? 0) || 0, freeQtyUnits: Number(challanItems[l.id]?.free ?? 0) || 0 })).filter((it) => it.qtyUnits > 0 || it.freeQtyUnits > 0)
      if (items.length === 0) { setActionError('Enter a paid or free challan quantity for at least one line.'); setBusy(''); return }
      const res = await api<{ challan: ChallanView; order: OrderView }>(`/sale-orders/${selectedOrderId}/challans`, {
        method: 'POST',
        body: { idempotencyKey: newIdempotencyKey('dc'), items, receivedBy: challanReceivedBy.trim() || null, vehicleRef: challanVehicleRef.trim() || null, deliveryNote: challanNote.trim() || null },
      })
      setDetail(res.order)
      setChallanFormOpen(false)
      setChallanTick((t) => t + 1)
      setTick((t) => t + 1)
      setNotice(`Delivery challan ${res.challan.challan.challanNo} issued — delivery document only (NOT A TAX INVOICE); no stock, tax or ledger effect until the invoice.`)
    } catch (e) {
      setActionError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`)
    } finally {
      setBusy('')
    }
  }

  function openInvoiceForm() {
    if (!detail) return
    // Direct-from-order invoice: only undelivered remaining qty can be invoiced without a challan.
    const items: Record<string, { paid: string; free: string }> = {}
    for (const l of detail.lines) {
      items[l.id] = { paid: String(l.undeliveredPaidUnits ?? 0), free: String(l.undeliveredFreeUnits ?? 0) }
    }
    setInvoiceItems(items)
    setInvoiceChallanId(null)
    setInvoiceMode('credit')
    setInvoiceRef('')
    setInvoicePreview(null)
    setInvoicePreviewError('')
    setInvoiceFormOpen(true)
    setChallanFormOpen(false)
    setCancelOpen(false)
  }

  async function openInvoiceFromChallan(challanId: string) {
    if (!detail || !selectedOrderId) return
    setActionError('')
    try {
      // The server defaults to the challan’s delivered-not-invoiced quantity on the net basis and
      // validates the exact protected lots; use its preview `items` to seed the form.
      const prev = await api<Record<string, any>>(`/sale-orders/${selectedOrderId}/invoice-preview`, { method: 'POST', body: { challanId } })
      const items: Record<string, { paid: string; free: string }> = {}
      for (const it of prev.items ?? []) items[it.orderLineId] = { paid: String(it.qtyUnits), free: String(it.freeQtyUnits ?? 0) }
      setInvoiceItems(items)
      setInvoiceChallanId(challanId)
      setInvoiceMode('credit')
      setInvoiceRef('')
      setInvoicePreview(prev)
      setInvoicePreviewError('')
      setInvoiceFormOpen(true)
      setChallanFormOpen(false)
      setCancelOpen(false)
    } catch (e) {
      setActionError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`)
    }
  }

  async function postInvoice() {
    if (!detail || busy) return
    setBusy('invoice')
    setActionError('')
    setNotice('')
    try {
      const items = Object.entries(invoiceItems).map(([orderLineId, v]) => ({ orderLineId, qtyUnits: Number(v.paid) || 0, freeQtyUnits: Number(v.free) || 0 })).filter((it) => it.qtyUnits > 0 || it.freeQtyUnits > 0)
      if (items.length === 0) { setActionError('Enter an invoice quantity for at least one line.'); setBusy(''); return }
      if (!invoicePreview) { setActionError('Wait for the invoice preview (or fix the preview error) before posting.'); setBusy(''); return }
      const total = Number(invoicePreview.totals.totalPaise)
      const res = await api<{ sale: Record<string, any>; order: OrderView }>(`/sale-orders/${selectedOrderId}/invoice`, {
        method: 'POST',
        body: {
          idempotencyKey: newIdempotencyKey('so-invoice'),
          items,
          ...(invoiceChallanId ? { challanId: invoiceChallanId } : {}),
          tenders: [{ mode: invoiceMode, amountPaise: total, ...(invoiceRef.trim() ? { reference: invoiceRef.trim() } : {}) }],
        },
      })
      setDetail(res.order)
      setInvoiceFormOpen(false)
      setInvoiceChallanId(null)
      setTick((t) => t + 1)
      setChallanTick((t) => t + 1)
      setNotice(`Invoice ${res.sale.sale.invoice_no} posted${res.order.order.status === 'completed' ? ' — order completed' : ' — partial fulfilment linked to the order/challan'}. Stock, tax and ledger moved once through the normal sale path.`)
    } catch (e) {
      setActionError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`)
    } finally {
      setBusy('')
    }
  }

  async function openPrint(documentType: 'order' | 'challan', documentId: string, title: string) {
    setActionError('')
    try {
      const res = await api<{ html: string }>('/print/preview', { method: 'POST', body: { documentType, documentId } })
      setPrintModal({ title, html: res.html, documentType, documentId, idempotencyKey: newIdempotencyKey('print') })
    } catch (e) {
      setActionError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`)
    }
  }

  async function recordPrintJob() {
    if (!printModal || printBusy) return
    setPrintBusy(true)
    setActionError('')
    try {
      const res = await api<{ attempt: { attemptNo: number }; duplicate: boolean }>('/print/jobs', { method: 'POST', body: { documentType: printModal.documentType, documentId: printModal.documentId, idempotencyKey: printModal.idempotencyKey } })
      setNotice(`Print job recorded for ${printModal.title}${res.duplicate ? ' (duplicate replay)' : ` — attempt #${res.attempt.attemptNo}`}. Reprint from Printing & scanner keeps the original reference.`)
      setPrintModal(null)
    } catch (e) {
      setActionError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`)
    } finally {
      setPrintBusy(false)
    }
  }

  async function cancelChallan() {
    if (!challanDetail || !challanCancelReason.trim()) { setActionError('A reason is required to cancel a delivery challan.'); return }
    const id = String(challanDetail.challan.id)
    setBusy('cancel-challan')
    setActionError('')
    try {
      const res = await api<ChallanView>(`/delivery-challans/${id}/cancel`, { method: 'POST', body: { reason: challanCancelReason.trim() } })
      setChallanDetail(res)
      setChallanCancelOpen(false)
      setChallanCancelReason('')
      setChallanTick((t) => t + 1)
      setTick((t) => t + 1)
      setNotice(`Delivery challan ${challanDetail.challan.challanNo} cancelled (uninvoiced). The order remains outstanding; reservations are unchanged.`)
    } catch (e) {
      setActionError(`${errorMessage(e)}${errorCode(e) ? ` [${errorCode(e)}]` : ''}`)
    } finally {
      setBusy('')
    }
  }

  const openCreate = editorOpen && !editingOrderId
  const detailStatus = detail ? String(detail.order.status) : ''
  const canConfirm = detail && ['draft', 'on_hold'].includes(detailStatus)
  const canOperate = detail && ['confirmed', 'partially_fulfilled'].includes(detailStatus)
  const canCancelOrder = detail && ['draft', 'on_hold', 'confirmed', 'partially_fulfilled'].includes(detailStatus)
  const totalQuote = quote?.totals?.totalPaise ?? 0

  return (
    <div className="ops-page sale-orders-page" data-testid="sale-orders-page">
      <PageHeader
        eyebrow="STK-02 · Sale orders & challans · outbound B2B workflow"
        title="Sale orders & challans"
        description="Take a B2B retailer order, reserve picked stock, issue an optional delivery challan, then part-invoice or complete it. The challan is a delivery document only — stock, tax and payable/receivable move once at the linked invoice; every invoice line stays linked to its order line."
        actions={
          <div className="so-head-actions">
            <StatusPill tone="info">Wholesale B2B</StatusPill>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate?.('/wholesale')}>
              <Icon name="offers" size={15} /> Price rules &amp; schemes
            </button>
            {canManage && !editorOpen && (
              <button type="button" className="btn btn-primary btn-sm" onClick={openNewOrder} data-testid="new-sale-order">
                <Icon name="plus" size={15} /> New sale order
              </button>
            )}
          </div>
        }
      />

      {notice && <Alert tone="info" title="Note" onDismiss={() => setNotice('')}>{notice}</Alert>}
      {actionError && <Alert tone="error" title="Action not completed" onDismiss={() => setActionError('')}>{actionError}</Alert>}

      <div className="so-tabs" role="tablist" aria-label="Sale order documents">
        <button type="button" role="tab" aria-selected={tab === 'orders'} className={`so-tab ${tab === 'orders' ? 'is-active' : ''}`} onClick={() => setTab('orders')}>
          <Icon name="orders" size={15} /> Sale orders <span className="so-tab-count">{ordersTotal}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'challans'} className={`so-tab ${tab === 'challans' ? 'is-active' : ''}`} onClick={() => setTab('challans')}>
          <Icon name="invoices" size={15} /> Delivery challans <span className="so-tab-count">{challans.length}</span>
        </button>
        <span className="so-tab-note">Retail quick-sale at <button type="button" className="link-btn" onClick={() => navigate?.('/billing')}>Counter billing</button> is unchanged — no order is forced for walk-ins.</span>
      </div>

      {editorOpen ? (
        <section className="so-panel" data-testid="sale-order-editor">
          <div className="so-panel-head">
            <div>
              <div className="eyebrow">STK-02 · {editingOrderId ? 'Edit draft' : 'New customer sale order'}</div>
              <h2>{editingOrderId ? `Edit draft${detail?.order?.orderNo ? ` · ${detail.order.orderNo}` : ''}` : 'New sale order'}</h2>
              <p className="so-hint">Keyboard-first: pick the party, type a product and press <kbd>Enter</kbd> to add the first match, then <kbd>Tab</kbd> through unit → paid qty → scheme. Free units come from the chosen paid+free trade scheme (never auto-added); totals update live from STK-01 wholesale pricing. Confirm snapshots the quote — stock is not reserved until you reserve.</p>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setEditorOpen(false); setEditingOrderId(null) }}>Back to queue</button>
          </div>

          <div className="so-form-grid">
            <div className="field">
              <label htmlFor="so-customer">Customer (party) *</label>
              <select id="so-customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                <option value="">— choose a saved customer —</option>
                {customers.map((c) => <option key={c.id} value={c.id}>{c.name}{c.phone ? ` · ${c.phone}` : ''}{c.customerCategory ? ` · ${c.customerCategory}` : ''}</option>)}
              </select>
            </div>
            <div className="field">
              <label htmlFor="so-source">Order source</label>
              <select id="so-source" value={source} onChange={(e) => setSource(e.target.value)}>
                <option value="counter">Counter</option>
                <option value="phone">Phone</option>
                <option value="whatsapp">WhatsApp message</option>
                <option value="sms">SMS message</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="so-source-ref">Source reference (phone/message note)</label>
              <input id="so-source-ref" value={sourceReference} onChange={(e) => setSourceReference(e.target.value)} placeholder="e.g. WA-2026-1201-01 — reference only, no auto consent/payment" />
            </div>
            <div className="field">
              <label htmlFor="so-reference">Customer reference / PO</label>
              <input id="so-reference" value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. PO-STK02-001" />
            </div>
            <div className="field">
              <label htmlFor="so-requested">Requested date</label>
              <input id="so-requested" type="date" value={requestedDate} onChange={(e) => setRequestedDate(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="so-expires">Expires on (optional — releases holds + closes remaining)</label>
              <input id="so-expires" type="date" value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="so-delivery">Fulfilment</label>
              <select id="so-delivery" value={deliveryType} onChange={(e) => setDeliveryType(e.target.value as 'delivery' | 'pickup')}>
                <option value="delivery">Delivery</option>
                <option value="pickup">Pickup</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="so-delivery-note">Delivery / pickup note</label>
              <input id="so-delivery-note" value={deliveryNote} onChange={(e) => setDeliveryNote(e.target.value)} placeholder="e.g. Delivery gate 2 — synthetic stockist" />
            </div>
            <div className="field so-field-wide">
              <label htmlFor="so-notes">Order notes</label>
              <input id="so-notes" value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Synthetic order note — no consent is inferred from a phone/message reference" />
            </div>
          </div>

          <div className="so-add-row">
            <label htmlFor="so-product-search" className="so-search-label">Add product</label>
            <input
              id="so-product-search"
              aria-label="Search products to add"
              value={productQuery}
              onChange={(e) => setProductQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); if (productResults[0]) void addProduct(productResults[0]) }
              }}
              placeholder="Type product name or SKU, press Enter to add the first match…"
              autoComplete="off"
            />
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => productResults[0] && void addProduct(productResults[0])} disabled={productSearchDisabled(productBusy, productResults.length)}>
              {productBusy ? <Spinner size={14} /> : <Icon name="plus" size={15} />} Add
            </button>
            {productResults.length > 0 && (
              <div className="so-product-results" role="listbox" aria-label="Product matches">
                {productResults.map((p) => (
                  <button type="button" role="option" key={p.id} className="so-product-option" onClick={() => void addProduct(p)}>
                    <strong>{p.name}</strong> <span className="pos-muted">{p.strength ?? ''} · {p.skuCode}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="table-wrap so-grid-wrap">
            <table className="data-table so-grid" aria-label="Sale order lines">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Unit</th>
                  <th>Paid qty</th>
                  <th>Trade scheme (paid + free)</th>
                  <th>Free qty</th>
                  <th>Rate</th>
                  <th>Basis / rule</th>
                  <th className="pos-num">Line value</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 && <tr><td colSpan={9} className="so-empty">No lines yet — search a product above and press Enter.</td></tr>}
                {rows.map((r, i) => {
                  const ql = quote?.lines?.[i]
                  const wl = quote?.wholesale?.lines?.[i]
                  const scheme = wl?.scheme
                  const eligible = wl?.eligibleSchemes ?? []
                  const unit = r.units.find((u) => u.code === r.unitCode)
                  return (
                    <tr key={r.key}>
                      <td><strong>{r.name}</strong></td>
                      <td>
                        <select aria-label={`Unit for ${r.name}`} value={r.unitCode} onChange={(e) => updateRow(r.key, { unitCode: e.target.value, schemeId: '' })}>
                          {r.units.map((u) => <option key={u.code} value={u.code}>{u.code} ×{u.factorToBase}</option>)}
                        </select>
                        {unit && unit.factorToBase > 1 && <span className="cell-sub">{unit.label}</span>}
                      </td>
                      <td>
                        <input
                          className="so-qty"
                          aria-label={`Paid qty for ${r.name}`}
                          inputMode="numeric"
                          value={r.qtyUnits}
                          onChange={(e) => updateRow(r.key, { qtyUnits: e.target.value.replace(/[^\d]/g, '') })}
                        />
                      </td>
                      <td>
                        <select aria-label={`Trade scheme for ${r.name}`} value={r.schemeId} onChange={(e) => updateRow(r.key, { schemeId: e.target.value })}>
                          <option value="">No scheme (paid only)</option>
                          {eligible.map((s) => (
                            <option key={s.id} value={s.id} disabled={s.policyBlocked}>{s.code} · {s.paidQtyUnits}+{s.freeQtyUnits} {s.applyUnitCode}{s.policyBlocked ? ' (policy blocked)' : ''}</option>
                          ))}
                          {scheme && !eligible.some((s) => s.id === scheme.id) && <option value={scheme.id}>{scheme.code} (selected)</option>}
                        </select>
                        {eligible.length === 0 && <span className="cell-sub">No eligible scheme for this qty/unit</span>}
                        {scheme && <span className="cell-sub">Applied {scheme.code}: {scheme.paidQtyUnits} paid + {scheme.freeQtyUnits} free per {scheme.applyUnitCode} → free qty {wl?.freeQtyUnits ?? 0}</span>}
                      </td>
                      <td><strong>{unitQty(wl?.freeQtyUnits ?? 0)}</strong></td>
                      <td>{ql ? formatMoney(ql.unitPricePaise) : '—'}</td>
                      <td>
                        {wl ? <><StatusPill tone="info">{basisLabel(wl.basis, wl.basisLabel)}</StatusPill><span className="cell-sub">{wl.rule?.code ?? 'manual'} · {wl.rule ? `PTR/rate ${formatMoney(wl.rule.ratePaise)}/${wl.rule.rateUnitCode}` : 'override'}</span></> : <span className="pos-muted">—</span>}
                      </td>
                      <td className="pos-num">{ql ? <strong>{formatMoney(ql.lineTotalPaise)}</strong> : '—'}<span className="cell-sub">{ql ? `gross ${formatMoney(ql.grossPaise)}` : ''}</span></td>
                      <td><button type="button" className="btn btn-ghost btn-sm" aria-label={`Remove ${r.name}`} onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))}>×</button></td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          {quoteLoading && <p className="so-hint"><Spinner size={13} /> Updating quote…</p>}
          {quoteError && <Alert tone="warning" title="Quote not available">{quoteError}</Alert>}
          {quote?.warnings?.length ? <Alert tone="warning" title="Quote warnings">{quote.warnings.map((w, i) => <div key={i}>{w.message}</div>)}</Alert> : null}
          {quote && quote.wholesale?.policy.configured === false && (
            <Alert tone="warning" title="Scheme GST policy not configured">Free trade-scheme units are blocked until the owner records the synthetic scheme GST policy and reference in Wholesale pricing. Paid-only lines remain available without a scheme.</Alert>
          )}

          <div className="so-editor-foot">
            <div className="so-quote-summary" data-testid="sale-order-quote-total">
              <div><span className="eyebrow">Quoted total</span><strong>{quote ? formatMoney(totalQuote) : '—'}</strong></div>
              {quote && (
                <>
                  <div><span className="eyebrow">Taxable</span><strong>{formatMoney(quote.totals.taxablePaise)}</strong></div>
                  <div><span className="eyebrow">GST</span><strong>{formatMoney(quote.totals.cgstPaise + quote.totals.sgstPaise + quote.totals.igstPaise)}</strong></div>
                  <div><span className="eyebrow">Free units</span><strong>{quote.wholesale?.lines.reduce((s, l) => s + l.freeQtyUnits, 0) ?? 0}</strong></div>
                </>
              )}
            </div>
            <div className="so-editor-actions">
              <button type="button" className="btn btn-secondary" onClick={() => { setEditorOpen(false); setEditingOrderId(null) }} disabled={busy === 'save'}>Cancel</button>
              {!editingOrderId && (
                <button type="button" className="btn btn-secondary" onClick={() => void saveOrder(false)} disabled={busy === 'save' || !quote} data-testid="save-order-draft">
                  {busy === 'save' ? <Spinner size={15} /> : <Icon name="check" size={15} />} Save draft
                </button>
              )}
              <button type="button" className="btn btn-primary" onClick={() => void saveOrder(true)} disabled={busy === 'save' || !quote} data-testid="save-confirm-order">
                {busy === 'save' ? <Spinner size={15} /> : <Icon name="check" size={15} />} {editingOrderId ? 'Save changes & confirm' : 'Save & confirm order'}
              </button>
            </div>
          </div>
        </section>
      ) : tab === 'orders' ? (
        <div className="so-layout">
          <section className="so-panel so-queue" aria-label="Sale orders queue">
            <div className="so-filter-row">
              <div className="field so-search-field">
                <label htmlFor="so-search">Search orders</label>
                <input id="so-search" aria-label="Search sale orders" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Order no., customer, reference, source ref…" />
              </div>
              <div className="field">
                <label htmlFor="so-status-filter">Status</label>
                <select id="so-status-filter" aria-label="Filter order status" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
                  <option value="">All statuses</option>
                  {['draft', 'on_hold', 'confirmed', 'partially_fulfilled', 'completed', 'cancelled', 'expired'].map((s) => <option key={s} value={s}>{statusLabel(s)}</option>)}
                </select>
              </div>
              <div className="field"><label htmlFor="so-from">Requested from</label><input id="so-from" type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} /></div>
              <div className="field"><label htmlFor="so-to">To</label><input id="so-to" type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} /></div>
            </div>

            {ordersLoading ? <p className="so-hint"><Spinner size={14} /> Loading orders…</p> : orders.length === 0 ? (
              <div className="so-empty-state">
                <Icon name="orders" size={26} />
                <h3>No sale orders yet</h3>
                <p>Take a retailer's B2B order here, reserve picked stock, issue an optional delivery challan and part-invoice it. Walk-in retail billing at Counter billing is unchanged.</p>
                {canManage && <button type="button" className="btn btn-primary" onClick={openNewOrder}><Icon name="plus" size={15} /> New sale order</button>}
              </div>
            ) : (
              <div className="table-wrap">
                <table className="data-table so-queue-table" aria-label="Sale orders">
                  <thead><tr><th>Order</th><th>Party</th><th>Requested</th><th>Status</th><th className="pos-num">Quoted</th><th className="pos-num">Outstanding</th><th>Ref</th><th /></tr></thead>
                  <tbody>
                    {orders.map((o) => (
                      <tr key={o.id} data-testid="sale-order-row" className={selectedOrderId === o.id ? 'is-selected' : ''}>
                        <td><strong>{o.orderNo}</strong><div className="cell-sub">{o.source}{o.sourceReference ? ` · ${o.sourceReference}` : ''}</div></td>
                        <td>{o.customerName}</td>
                        <td>{formatBusinessDate(o.requestedDate)}</td>
                        <td><StatusPill tone={statusTone(o.status)}>{statusLabel(o.status)}</StatusPill></td>
                        <td className="pos-num">{formatMoney(o.totalPaise)}</td>
                        <td className="pos-num">{o.outstandingBase > 0 ? `${o.outstandingBase} base` : '—'}{o.shortageBase > 0 ? <div className="cell-sub so-short">short {o.shortageBase}</div> : null}</td>
                        <td>{o.reference ?? '—'}</td>
                        <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => void loadOrder(o.id)}>Open</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {detailLoading && <section className="so-panel"><p className="so-hint"><Spinner size={14} /> Loading order…</p></section>}
          {detail && !detailLoading && (
            <OrderDetailPanel
              detail={detail}
              canManage={canManage}
              canVoid={canVoid}
              busy={busy}
              onClose={() => { setDetail(null); setSelectedOrderId(null); setCancelOpen(false); setChallanFormOpen(false); setInvoiceFormOpen(false) }}
              onConfirm={() => void confirmOrder()}
              onReprice={() => void repriceOrder()}
              onReserve={(partial) => void reserveStock(partial)}
              onRelease={() => void releaseReservations()}
              onHold={() => void holdOrder()}
              onResume={() => void resumeOrder()}
              onEdit={openEditDraft}
              onPrintOrder={() => void openPrint('order', String(detail.order.id), `Sale order ${detail.order.orderNo}`)}
              // challan form
              challanFormOpen={challanFormOpen}
              onToggleChallan={() => (challanFormOpen ? setChallanFormOpen(false) : openChallanForm())}
              challanItems={challanItems}
              setChallanItems={setChallanItems}
              challanReceivedBy={challanReceivedBy}
              setChallanReceivedBy={setChallanReceivedBy}
              challanVehicleRef={challanVehicleRef}
              setChallanVehicleRef={setChallanVehicleRef}
              challanNote={challanNote}
              setChallanNote={setChallanNote}
              onSubmitChallan={() => void submitChallan()}
              // invoice form
              invoiceFormOpen={invoiceFormOpen}
              invoiceChallanId={invoiceChallanId}
              invoiceItems={invoiceItems}
              setInvoiceItems={setInvoiceItems}
              invoicePreview={invoicePreview}
              invoicePreviewError={invoicePreviewError}
              invoicePreviewLoading={invoicePreviewLoading}
              invoiceMode={invoiceMode}
              setInvoiceMode={setInvoiceMode}
              invoiceRef={invoiceRef}
              setInvoiceRef={setInvoiceRef}
              onToggleInvoice={() => (invoiceFormOpen ? setInvoiceFormOpen(false) : openInvoiceForm())}
              onInvoiceFromChallan={(ch) => { void openInvoiceFromChallan(String(ch.id)) }}
              onPostInvoice={() => void postInvoice()}
              onRepriceFromInvoice={() => void repriceOrder()}
              // cancel
              cancelOpen={cancelOpen}
              onToggleCancel={() => setCancelOpen((v) => !v)}
              cancelReason={cancelReason}
              setCancelReason={setCancelReason}
              onSubmitCancel={() => void submitCancelOrder()}
              // print/view challan
              onPrintChallan={(ch) => void openPrint('challan', String(ch.id), `Delivery challan ${ch.challanNo}`)}
              onViewChallan={(ch) => { setTab('challans'); void loadChallan(String(ch.id)); setChallanCancelOpen(false) }}
              navigate={navigate}
            />
          )}
        </div>
      ) : (
        <div className="so-layout">
          <section className="so-panel so-queue" aria-label="Delivery challans queue">
            <div className="so-filter-row">
              <div className="field so-search-field">
                <label htmlFor="dc-search">Search delivery challans</label>
                <input id="dc-search" aria-label="Search delivery challans" value={challanQ} onChange={(e) => setChallanQ(e.target.value)} placeholder="Challan no., order no., customer…" />
              </div>
              <div className="field">
                <label htmlFor="dc-status">Status</label>
                <select id="dc-status" value={challanStatus} onChange={(e) => setChallanStatus(e.target.value)}>
                  <option value="">All statuses</option>
                  <option value="issued">Issued</option>
                  <option value="cancelled">Cancelled</option>
                </select>
              </div>
            </div>
            {challansLoading ? <p className="so-hint"><Spinner size={14} /> Loading challans…</p> : challans.length === 0 ? (
              <div className="so-empty-state"><Icon name="invoices" size={26} /><h3>No delivery challans yet</h3><p>Issue an optional delivery challan from a confirmed sale order. Each challan has its own immutable DC reference and is clearly labelled NOT A TAX INVOICE.</p></div>
            ) : (
              <div className="table-wrap">
                <table className="data-table" aria-label="Delivery challans">
                  <thead><tr><th>Challan</th><th>Order</th><th>Party</th><th>Date</th><th>Status</th><th className="pos-num">Delivered</th><th className="pos-num">Invoiced</th><th /></tr></thead>
                  <tbody>
                    {challans.map((c) => (
                      <tr key={c.id} data-testid="delivery-challan-row" className={selectedChallanId === c.id ? 'is-selected' : ''}>
                        <td><strong>{c.challanNo}</strong><div className="cell-sub">NOT A TAX INVOICE</div></td>
                        <td>{c.orderNo}</td>
                        <td>{c.customerName}</td>
                        <td>{formatBusinessDate(c.businessDate)}</td>
                        <td><StatusPill tone={statusTone(c.status)}>{statusLabel(c.status)}</StatusPill></td>
                        <td className="pos-num">{c.totalQtyBase} base<div className="cell-sub">{c.paidQtyBase} paid + {c.freeQtyBase} free</div></td>
                        <td className="pos-num">{c.invoicedQtyBase} base</td>
                        <td><div className="so-row-actions"><button type="button" className="btn btn-secondary btn-sm" onClick={() => { setChallanCancelOpen(false); void loadChallan(c.id) }}>Open</button><button type="button" className="btn btn-ghost btn-sm" onClick={() => void openPrint('challan', c.id, `Delivery challan ${c.challanNo}`)}>Print</button></div></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {challanDetail && (
            <section className="so-panel so-detail" data-testid="delivery-challan-detail">
              <div className="so-detail-head">
                <div>
                  <div className="eyebrow">STK-02 · Delivery challan</div>
                  <h2>{challanDetail.challan.challanNo} <StatusPill tone={statusTone(challanDetail.challan.status)}>{statusLabel(challanDetail.challan.status)}</StatusPill></h2>
                  <p className="so-hint">Order {challanDetail.challan.orderNo}{challanDetail.challan.orderReference ? ` · ref ${challanDetail.challan.orderReference}` : ''} · {challanDetail.challan.customer?.name} · {formatBusinessDate(challanDetail.challan.businessDate)}</p>
                </div>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setChallanDetail(null); setSelectedChallanId(null) }}>Close</button>
              </div>
              <div className="so-not-tax" role="note"><strong>DELIVERY CHALLAN — NOT A TAX INVOICE.</strong> Delivery document only: no stock movement, taxable supply, payable or receivable arises here. Stock, COGS, GST and credit arise once at the linked invoice. {challanDetail.challan.stockEffect}</div>
              {challanDetail.challan.status === 'cancelled' && (
                <Alert tone="warning" title="Challan cancelled">{challanDetail.challan.cancelReason ?? 'Cancelled'}{challanDetail.challan.cancelledAt ? ` · ${challanDetail.challan.cancelledAt}` : ''} — it cannot be invoiced; the order remains outstanding.</Alert>
              )}
              <div className="so-summary-cards">
                <div><span className="eyebrow">Delivered qty</span><strong>{challanDetail.challan.summary.totalQtyBase} base</strong><span className="cell-sub">{challanDetail.challan.summary.paidQtyBase} paid + {challanDetail.challan.summary.freeQtyBase} free</span></div>
                <div><span className="eyebrow">Invoiced against challan</span><strong>{challanDetail.challan.summary.invoicedQtyBase} base</strong><span className="cell-sub">net of void / returns · {challanDetail.challan.summary.invoicedPaidBase ?? 0} paid + {challanDetail.challan.summary.invoicedFreeBase ?? 0} free</span></div>
                <div><span className="eyebrow">Received by</span><strong>{challanDetail.challan.receivedBy ?? '—'}</strong><span className="cell-sub">{challanDetail.challan.vehicleRef ?? 'no vehicle ref'}</span></div>
                <div><span className="eyebrow">Linked invoices</span><strong>{challanDetail.challan.invoices?.length ?? 0}</strong></div>
              </div>
              <div className="table-wrap">
                <table className="data-table" aria-label="Challan lines and lots">
                  <thead><tr><th>#</th><th>Product</th><th>Delivered</th><th>Lots / batch / expiry / qty</th><th className="pos-num">Invoiced base</th></tr></thead>
                  <tbody>
                    {challanDetail.challan.lines.map((l: any) => (
                      <tr key={l.id}>
                        <td>{l.lineNo}</td>
                        <td><strong>{l.product?.name}</strong><div className="cell-sub">{l.product?.strength ?? ''} · HSN {l.product?.hsn ?? '—'}</div></td>
                        <td><strong>{l.qtyUnits}{l.freeQtyUnits ? ` + ${l.freeQtyUnits} free` : ''} {l.unitCode}</strong><div className="cell-sub">{l.qtyBase} base ({l.paidQtyBase} paid + {l.freeQtyBase} free)</div></td>
                        <td>{l.lots.map((lot: any) => <div key={lot.id} className="cell-sub"><strong>{lot.batchNo}</strong> · exp {lot.expiryDate} · {lot.qtyBase} base</div>)}</td>
                        <td className="pos-num">{challanDetail.challan.summary.invoicedQtyBase > 0 ? 'see invoices' : '0'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="so-detail-actions">
                <button type="button" className="btn btn-secondary" onClick={() => void openPrint('challan', String(challanDetail.challan.id), `Delivery challan ${challanDetail.challan.challanNo}`)}><Icon name="download" size={15} /> Print preview</button>
                {challanDetail.challan.orderId && <button type="button" className="btn btn-ghost" onClick={() => { setTab('orders'); void loadOrder(String(challanDetail.challan.orderId)) }}>Open sale order {challanDetail.challan.orderNo}</button>}
                {canVoid && challanDetail.challan.status === 'issued' && (challanCancelOpen ? (
                  <span className="so-inline-cancel">
                    <input aria-label="Challan cancellation reason" value={challanCancelReason} onChange={(e) => setChallanCancelReason(e.target.value)} placeholder="Reason for cancelling this challan" />
                    <button type="button" className="btn btn-danger btn-sm" disabled={busy === 'cancel-challan'} onClick={() => void cancelChallan()}>Confirm cancel challan</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setChallanCancelOpen(false)}>Keep</button>
                  </span>
                ) : (
                  <button type="button" className="btn btn-danger btn-sm" onClick={() => setChallanCancelOpen(true)}>Cancel challan (owner)</button>
                ))}
              </div>
              {challanDetail.challan.invoices?.length > 0 && (
                <div className="so-linked">
                  <span className="eyebrow">Linked invoices</span>
                  {challanDetail.challan.invoices.map((inv: any) => (
                    <button key={inv.saleId} type="button" className="link-btn" onClick={() => navigate?.(`/invoices?invoice=${encodeURIComponent(inv.invoiceNo)}`)}>{inv.invoiceNo} · {statusLabel(inv.status)} · {formatMoney(inv.totalPaise)} · net {inv.netQtyBase ?? 0} base</button>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      )}

      {printModal && (
        <div className="so-modal-backdrop" role="dialog" aria-modal="true" aria-label="Print preview" data-testid="print-preview-modal">
          <div className="so-modal">
            <div className="so-modal-head">
              <div><div className="eyebrow">SYS-12 print preview</div><h3>{printModal.title}</h3></div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setPrintModal(null)}>Close</button>
            </div>
            <iframe title="Print preview" className="so-print-frame" srcDoc={printModal.html} />
            <div className="so-modal-foot">
              <span className="so-hint">Preview uses the default SYS-12 template/paper. Recording a print job stores a template+document snapshot; reprints keep the original reference.</span>
              <button type="button" className="btn btn-primary" onClick={() => void recordPrintJob()} disabled={printBusy}>{printBusy ? <Spinner size={14} /> : <Icon name="download" size={15} />} Record print job</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}

function productSearchDisabled(busy: boolean, count: number): boolean {
  return busy || count === 0
}

// ─────────────────────────────── Order detail panel ─────────────────────────────────────────

interface DetailProps {
  detail: OrderView
  canManage: boolean
  canVoid: boolean
  busy: string
  onClose: () => void
  onConfirm: () => void
  onReprice: () => void
  onReserve: (partial: boolean) => void
  onRelease: () => void
  onHold: () => void
  onResume: () => void
  onEdit: () => void
  onPrintOrder: () => void
  challanFormOpen: boolean
  onToggleChallan: () => void
  challanItems: Record<string, { paid: string; free: string }>
  setChallanItems: (v: Record<string, { paid: string; free: string }> | ((prev: Record<string, { paid: string; free: string }>) => Record<string, { paid: string; free: string }>)) => void
  challanReceivedBy: string
  setChallanReceivedBy: (v: string) => void
  challanVehicleRef: string
  setChallanVehicleRef: (v: string) => void
  challanNote: string
  setChallanNote: (v: string) => void
  onSubmitChallan: () => void
  invoiceFormOpen: boolean
  invoiceChallanId: string | null
  invoiceItems: Record<string, { paid: string; free: string }>
  setInvoiceItems: (v: Record<string, { paid: string; free: string }> | ((prev: Record<string, { paid: string; free: string }>) => Record<string, { paid: string; free: string }>)) => void
  invoicePreview: Record<string, any> | null
  invoicePreviewError: string
  invoicePreviewLoading: boolean
  invoiceMode: 'credit' | 'cash' | 'upi' | 'card'
  setInvoiceMode: (v: 'credit' | 'cash' | 'upi' | 'card') => void
  invoiceRef: string
  setInvoiceRef: (v: string) => void
  onToggleInvoice: () => void
  onInvoiceFromChallan: (ch: Record<string, any>) => void
  onPostInvoice: () => void
  onRepriceFromInvoice: () => void
  cancelOpen: boolean
  onToggleCancel: () => void
  cancelReason: string
  setCancelReason: (v: string) => void
  onSubmitCancel: () => void
  onPrintChallan: (ch: Record<string, any>) => void
  onViewChallan: (ch: Record<string, any>) => void
  navigate?: (path: string) => void
}

function OrderDetailPanel(p: DetailProps) {
  const { detail } = p
  const o = detail.order
  const status = String(o.status)
  const canOperate = ['confirmed', 'partially_fulfilled'].includes(status)
  const canCancel = ['draft', 'on_hold', 'confirmed', 'partially_fulfilled'].includes(status)
  const canConfirm = ['draft', 'on_hold'].includes(status)
  const totalRemaining = detail.outstanding.totalBase
  return (
    <section className="so-panel so-detail" data-testid="sale-order-detail">
      <div className="so-detail-head">
        <div>
          <div className="eyebrow">STK-02 · Customer sale order</div>
          <h2>{o.orderNo} <StatusPill tone={statusTone(status)}>{statusLabel(status)}</StatusPill></h2>
          <p className="so-hint">
            {o.customer?.name} · requested {formatBusinessDate(String(o.requestedDate))}{o.expiresOn ? ` · expires ${formatBusinessDate(String(o.expiresOn))}` : ''} · {o.source}{o.sourceReference ? ` · ref ${o.sourceReference}` : ''}{o.reference ? ` · PO ${o.reference}` : ''}
            {o.wholesalePolicy ? ` · policy ${o.wholesalePolicy} (${o.wholesalePolicyReference ?? '—'})` : ''}
          </p>
        </div>
        <button type="button" className="btn btn-secondary btn-sm" onClick={p.onClose}>Close</button>
      </div>

      {status === 'draft' && <Alert tone="info" title="Draft — not yet a commitment">Edit or confirm this order. Confirming snapshots the current STK-01 quote; it does not reserve stock or create a tax invoice.</Alert>}
      {status === 'on_hold' && <Alert tone="warning" title="On hold">Still editable and not reserved. Resume to draft or cancel.</Alert>}
      {status === 'cancelled' && <Alert tone="warning" title="Order cancelled">{o.cancelReason ?? 'Cancelled'} — remaining quantity closed; active reservations were released. Issued challans/invoices remain as history.</Alert>}
      {status === 'expired' && <Alert tone="warning" title="Order expired">{o.cancelReason ?? 'Expired'} — the remaining quantity closed and its reservations were released automatically.</Alert>}
      {status === 'completed' && <Alert tone="info" title="Completed">Every ordered paid + free unit is invoiced. Documents stay linked; corrections go through the existing invoice void/return path.</Alert>}
      {(detail.outstanding.deliveredNotInvoicedBase ?? 0) > 0 && canOperate && (
        <Alert tone="warning" title="Delivered quantity is protected on its delivery challan">
          {(detail.outstanding.deliveredNotInvoicedBase ?? 0)} base was delivered on an issued delivery challan and is not yet invoiced (net of void/returns). Those holds cannot be released, re-picked or cancelled, and a direct invoice can only cover the undelivered balance. Invoice the delivered quantity from its challan; to close the order without invoicing it, the owner must first cancel the uninvoiced challan (if it has no net invoiced qty).
        </Alert>
      )}

      <div className="so-summary-cards">
        <div><span className="eyebrow">Ordered</span><strong>{detail.lines.reduce((s, l) => s + l.orderedTotalBase, 0)} base</strong><span className="cell-sub">{detail.lines.reduce((s, l) => s + l.orderedPaidUnits, 0)} paid + {detail.lines.reduce((s, l) => s + l.orderedFreeUnits, 0)} free units</span></div>
        <div><span className="eyebrow">Reserved (shared holds)</span><strong>{detail.outstanding.reservedBase} base</strong><span className="cell-sub">FEFO picked lots · release on cancel/expiry</span></div>
        <div><span className="eyebrow">Delivered (challans)</span><strong>{detail.lines.reduce((s, l) => s + l.deliveredTotalBase, 0)} base</strong><span className="cell-sub">{detail.challans.filter((c) => c.status === 'issued').length} issued · {detail.challans.filter((c) => c.status === 'cancelled').length} cancelled · {detail.outstanding.deliveredNotInvoicedBase ?? 0} delivered-open</span></div>
        <div><span className="eyebrow">Invoiced</span><strong>{detail.lines.reduce((s, l) => s + l.invoicedTotalBase, 0)} base</strong><span className="cell-sub">{detail.invoices.filter((i) => i.status === 'posted').length} posted · {detail.invoices.filter((i) => i.status === 'voided').length} voided</span></div>
        <div className={totalRemaining > 0 ? 'is-outstanding' : ''}><span className="eyebrow">Remaining to fulfil</span><strong>{totalRemaining} base</strong><span className="cell-sub">{detail.outstanding.shortageBase > 0 ? `${detail.outstanding.shortageBase} base short (backorder)` : 'no shortage'} · {detail.outstanding.undeliveredBase ?? totalRemaining} undelivered</span></div>
        <div><span className="eyebrow">Quoted value</span><strong>{formatMoney(Number(o.totalPaise))}</strong><span className="cell-sub">invoice revalidates price, stock &amp; credit</span></div>
      </div>

      <div className="so-detail-actions">
        {canConfirm && p.canManage && (
          <>
            <button type="button" className="btn btn-primary sm" onClick={p.onEdit} data-testid="edit-draft">Edit draft</button>
            <button type="button" className="btn btn-primary btn-sm" onClick={p.onConfirm} disabled={p.busy === 'confirm'} data-testid="confirm-order"><Icon name="check" size={15} /> Confirm order</button>
            {status === 'draft' && <button type="button" className="btn btn-secondary btn-sm" onClick={p.onHold} disabled={p.busy === 'hold'}>Put on hold</button>}
            {status === 'on_hold' && <button type="button" className="btn btn-secondary btn-sm" onClick={p.onResume} disabled={p.busy === 'resume'}>Resume draft</button>}
          </>
        )}
        {canOperate && p.canManage && (
          <>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => p.onReserve(true)} disabled={p.busy === 'reserve' || (detail.outstanding.deliveredNotInvoicedBase ?? 0) > 0} title={(detail.outstanding.deliveredNotInvoicedBase ?? 0) > 0 ? 'Delivered goods are protected on their challan — invoice from the challan first' : undefined} data-testid="reserve-available"><Icon name="inventory" size={15} /> Reserve available (FEFO)</button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => p.onReserve(false)} disabled={p.busy === 'reserve' || (detail.outstanding.deliveredNotInvoicedBase ?? 0) > 0}>Reserve full quantity</button>
            {detail.outstanding.reservedBase > 0 && <button type="button" className="btn btn-ghost btn-sm" onClick={p.onRelease} disabled={p.busy === 'release' || (detail.outstanding.deliveredNotInvoicedBase ?? 0) > 0} title={(detail.outstanding.deliveredNotInvoicedBase ?? 0) > 0 ? 'Delivered goods are protected on their challan' : undefined}>Release reservations</button>}
            <button type="button" className="btn btn-secondary btn-sm" onClick={p.onToggleChallan} data-testid="toggle-challan"><Icon name="invoices" size={15} /> {p.challanFormOpen ? 'Close challan form' : 'Create delivery challan'}</button>
            {(detail.outstanding.undeliveredBase ?? detail.outstanding.totalBase) > 0 && <button type="button" className="btn btn-primary btn-sm" onClick={p.onToggleInvoice} data-testid="toggle-invoice"><Icon name="billing" size={15} /> {p.invoiceFormOpen ? 'Close invoice form' : 'Create invoice (undelivered)'}</button>}
            {detail.invoices.length === 0 && <button type="button" className="btn btn-ghost btn-sm" onClick={p.onReprice} disabled={p.busy === 'reprice'} title="Re-quote remaining order from current rules/schemes">Reprice</button>}
          </>
        )}
        <button type="button" className="btn btn-secondary btn-sm" onClick={p.onPrintOrder}><Icon name="download" size={15} /> Print order</button>
        {canCancel && p.canManage && (
          <button type="button" className="btn btn-danger btn-sm" onClick={p.onToggleCancel} disabled={(detail.outstanding.deliveredNotInvoicedBase ?? 0) > 0} title={(detail.outstanding.deliveredNotInvoicedBase ?? 0) > 0 ? 'Invoice from the challan or cancel the uninvoiced challan before cancelling the order' : undefined} data-testid="toggle-cancel">{p.cancelOpen ? 'Keep order' : (detail.invoices.length > 0 ? 'Cancel remaining' : 'Cancel order')}</button>
        )}
      </div>

      {p.cancelOpen && (
        <div className="so-inline-form so-cancel-form">
          <div className="field">
            <label htmlFor="so-cancel-reason">Cancellation reason *</label>
            <input id="so-cancel-reason" value={p.cancelReason} onChange={(e) => p.setCancelReason(e.target.value)} placeholder="e.g. Customer cancelled the balance before dispatch" />
            <span className="field-hint">Cancelling releases any active order-level reservations and closes the remaining unfulfilled quantity. Delivered-not-invoiced quantity on an issued challan is protected: invoice it from the challan, or the owner cancels the uninvoiced challan first. Issued challans/invoices stay linked as history; posted invoices are reversed only through the existing void/return path.</span>
          </div>
          <button type="button" className="btn btn-danger" onClick={p.onSubmitCancel} disabled={p.busy === 'cancel' || !p.cancelReason.trim()}>{p.busy === 'cancel' ? <Spinner size={14} /> : <Icon name="alert" size={15} />} Confirm cancellation</button>
        </div>
      )}

      {p.challanFormOpen && canOperate && (
        <div className="so-inline-form" data-testid="challan-form">
          <h3>Issue delivery challan <span className="so-not-tax-inline">NOT A TAX INVOICE</span></h3>
          <p className="so-hint">Choose the quantities being dispatched now (paid and free units). Lots come from this order's active FEFO holds; if the delivery exceeds current holds the server tops them up from eligible saleable stock (or refuses with shortage). The challan snapshot is immutable; it does not move stock, tax or ledger.</p>
          <div className="table-wrap">
            <table className="data-table" aria-label="Challan quantities">
              <thead><tr><th>Product</th><th>Ordered</th><th>Invoiced</th><th>Delivered</th><th>Remaining</th><th>Challan paid qty</th><th>Challan free qty</th></tr></thead>
              <tbody>
                {detail.lines.map((l) => (
                  <tr key={l.id}>
                    <td><strong>{l.product?.name}</strong><div className="cell-sub">{l.unitCode} (×{l.unitFactor})</div></td>
                    <td>{unitQty(l.orderedPaidUnits)}{l.orderedFreeUnits ? ` + ${l.orderedFreeUnits} free` : ''}</td>
                    <td>{l.invoicedTotalBase} base</td>
                    <td>{l.deliveredTotalBase} base</td>
                    <td><strong>{l.remainingTotalBase} base</strong></td>
                    <td><input aria-label={`Challan paid qty for ${l.product?.name}`} className="so-qty" inputMode="decimal" value={p.challanItems[l.id]?.paid ?? ''} onChange={(e) => p.setChallanItems((prev) => ({ ...prev, [l.id]: { paid: e.target.value.replace(/[^\d.]/g, ''), free: prev[l.id]?.free ?? '' } }))} /></td>
                    <td><input aria-label={`Challan free qty for ${l.product?.name}`} className="so-qty" inputMode="decimal" value={p.challanItems[l.id]?.free ?? ''} onChange={(e) => p.setChallanItems((prev) => ({ ...prev, [l.id]: { paid: prev[l.id]?.paid ?? '', free: e.target.value.replace(/[^\d.]/g, '') } }))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="so-form-grid so-form-grid-3">
            <div className="field"><label htmlFor="dc-received">Received by (optional)</label><input id="dc-received" value={p.challanReceivedBy} onChange={(e) => p.setChallanReceivedBy(e.target.value)} placeholder="Name of person receiving goods" /></div>
            <div className="field"><label htmlFor="dc-vehicle">Vehicle / reference (optional)</label><input id="dc-vehicle" value={p.challanVehicleRef} onChange={(e) => p.setChallanVehicleRef(e.target.value)} placeholder="e.g. MH-12-AB-0000" /></div>
            <div className="field"><label htmlFor="dc-note">Delivery note (optional)</label><input id="dc-note" value={p.challanNote} onChange={(e) => p.setChallanNote(e.target.value)} placeholder="e.g. Handed to party's driver" /></div>
          </div>
          <div className="so-inline-actions">
            <button type="button" className="btn btn-primary" onClick={p.onSubmitChallan} disabled={p.busy === 'challan'} data-testid="issue-challan">{p.busy === 'challan' ? <Spinner size={15} /> : <Icon name="check" size={15} />} Issue delivery challan</button>
            <button type="button" className="btn btn-ghost" onClick={p.onToggleChallan}>Cancel</button>
          </div>
        </div>
      )}

      {p.invoiceFormOpen && canOperate && (
        <div className="so-inline-form" data-testid="invoice-form">
          <h3>{p.invoiceChallanId ? 'Invoice from delivery challan' : 'Create invoice (partial or full)'}</h3>
          <p className="so-hint">Invoice only what you are fulfilling now. Previously invoiced and remaining quantities are shown; paid and free units are capped separately. Posting reuses the normal STK-01 sale path (FEFO, tax, credit, ledger, receipt); the order snapshot is revalidated and any price/policy drift blocks with ORDER_PRICE_CHANGED until you reprice (only before the first invoice).</p>
          <div className="table-wrap">
            <table className="data-table" aria-label="Invoice quantities">
              <thead><tr><th>Product</th><th>Ordered</th><th>Invoiced</th><th>Remaining</th><th>Invoice paid qty</th><th>Invoice free qty</th></tr></thead>
              <tbody>
                {detail.lines.filter((l) => l.remainingTotalBase > 0 || p.invoiceChallanId).map((l) => (
                  <tr key={l.id}>
                    <td><strong>{l.product?.name}</strong><div className="cell-sub">{l.unitCode} ×{l.unitFactor} · {l.priceRuleCode ?? 'override'} · {basisLabel(l.priceBasis)}</div></td>
                    <td>{unitQty(l.orderedPaidUnits)}{l.orderedFreeUnits ? ` + ${l.orderedFreeUnits} free` : ''}</td>
                    <td>{l.invoicedTotalBase} base</td>
                    <td><strong>{unitQty(l.remainingPaidUnits)} paid{l.remainingFreeUnits > 0 ? ` + ${unitQty(l.remainingFreeUnits)} free` : ''}</strong><div className="cell-sub">{l.remainingTotalBase} base</div></td>
                    <td><input aria-label={`Invoice paid qty for ${l.product?.name}`} className="so-qty" inputMode="decimal" value={p.invoiceItems[l.id]?.paid ?? ''} onChange={(e) => p.setInvoiceItems((prev) => ({ ...prev, [l.id]: { paid: e.target.value.replace(/[^\d.]/g, ''), free: prev[l.id]?.free ?? '' } }))} /></td>
                    <td><input aria-label={`Invoice free qty for ${l.product?.name}`} className="so-qty" inputMode="decimal" value={p.invoiceItems[l.id]?.free ?? ''} onChange={(e) => p.setInvoiceItems((prev) => ({ ...prev, [l.id]: { paid: prev[l.id]?.paid ?? '', free: e.target.value.replace(/[^\d.]/g, '') } }))} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {p.invoicePreviewLoading && <p className="so-hint"><Spinner size={13} /> Checking price revalidation and previewing invoice…</p>}
          {p.invoicePreviewError && <Alert tone="error" title="Invoice preview blocked">{p.invoicePreviewError}</Alert>}
          {p.invoicePreview && p.invoicePreview.changed && (
            <Alert tone="warning" title="ORDER_PRICE_CHANGED — quoted price/policy drifted">
              {p.invoicePreview.changes?.map((c: any) => <div key={c.orderLineId}>{c.productId}: {c.fields.join(', ')}</div>)}
              <div>Reprice the order (allowed while no invoice is posted) and preview again before posting.</div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={p.onRepriceFromInvoice} disabled={p.busy === 'reprice'}>Reprice order</button>
            </Alert>
          )}
          {p.invoicePreview && !p.invoicePreview.changed && (
            <div className="so-invoice-preview" data-testid="invoice-preview-total">
              <div><span className="eyebrow">Invoice total</span><strong>{formatMoney(Number(p.invoicePreview.totals.totalPaise))}</strong></div>
              <div><span className="eyebrow">Taxable</span><strong>{formatMoney(Number(p.invoicePreview.totals.taxablePaise))}</strong></div>
              <div><span className="eyebrow">GST</span><strong>{formatMoney(Number(p.invoicePreview.totals.cgstPaise) + Number(p.invoicePreview.totals.sgstPaise) + Number(p.invoicePreview.totals.igstPaise))}</strong></div>
              <div><span className="eyebrow">Challan</span><strong>{p.invoicePreview.challanNo ?? 'direct from order'}</strong></div>
            </div>
          )}
          <div className="so-form-grid so-form-grid-3">
            <div className="field">
              <label htmlFor="so-invoice-mode">Payment mode</label>
              <select id="so-invoice-mode" aria-label="Payment mode" value={p.invoiceMode} onChange={(e) => p.setInvoiceMode(e.target.value as 'credit' | 'cash' | 'upi' | 'card')}>
                <option value="credit">Credit to party account</option>
                <option value="cash">Cash</option>
                <option value="upi">UPI</option>
                <option value="card">Card</option>
              </select>
              <span className="field-hint">Credit uses the party's credit limit and posts to the ledger; cash needs an open shift. Tender amount = preview total.</span>
            </div>
            <div className="field"><label htmlFor="so-invoice-ref">Payment reference (optional)</label><input id="so-invoice-ref" value={p.invoiceRef} onChange={(e) => p.setInvoiceRef(e.target.value)} placeholder="UPI/card reference or note" /></div>
          </div>
          <div className="so-inline-actions">
            <button type="button" className="btn btn-primary" onClick={p.onPostInvoice} disabled={p.busy === 'invoice' || !p.invoicePreview || p.invoicePreview.changed} data-testid="post-invoice">{p.busy === 'invoice' ? <Spinner size={15} /> : <Icon name="check" size={15} />} Post invoice</button>
            <button type="button" className="btn btn-ghost" onClick={p.onToggleInvoice}>Cancel</button>
          </div>
        </div>
      )}

      <div className="table-wrap">
        <table className="data-table so-lines-table" aria-label="Sale order lines, fulfilment and remaining quantities">
          <thead>
            <tr>
              <th>#</th><th>Product</th><th>Ordered</th><th>Reserved</th><th>Delivered</th><th>Invoiced</th><th>Remaining</th><th>Basis / rule / scheme</th><th className="pos-num">Rate</th><th className="pos-num">Quoted line</th>
            </tr>
          </thead>
          <tbody>
            {detail.lines.map((l) => (
              <tr key={l.id}>
                <td>{l.lineNo}</td>
                <td><strong>{l.product?.name}</strong><div className="cell-sub">{l.product?.strength ?? ''} · {l.unitCode} (×{l.unitFactor})</div></td>
                <td><strong>{unitQty(l.orderedPaidUnits)}{l.orderedFreeUnits ? ` + ${unitQty(l.orderedFreeUnits)} free` : ''}</strong><div className="cell-sub">{l.orderedTotalBase} base</div></td>
                <td>{l.reservedBase} base</td>
                <td>{l.deliveredTotalBase} base<div className="cell-sub">{l.deliveredPaidBase} paid + {l.deliveredFreeBase} free</div></td>
                <td>{l.invoicedTotalBase} base<div className="cell-sub">{l.invoicedPaidBase} paid + {l.invoicedFreeBase} free</div></td>
                <td><strong>{unitQty(l.remainingPaidUnits)}{l.remainingFreeUnits > 0 ? ` + ${unitQty(l.remainingFreeUnits)} free` : ''}</strong><div className="cell-sub">{l.remainingTotalBase} base{l.shortageBase > 0 ? ` · short ${l.shortageBase} base` : ''}{(l.deliveredOpenTotalBase ?? 0) > 0 ? ` · ${l.deliveredOpenTotalBase} delivered-open (challan)` : ''}{(l.undeliveredTotalBase ?? 0) > 0 ? ` · ${l.undeliveredTotalBase} undelivered` : ''}</div></td>
                <td><StatusPill tone="info">{basisLabel(l.priceBasis)}</StatusPill><div className="cell-sub">{l.priceRuleCode ?? '—'}{l.tradeSchemeCode ? ` · ${l.tradeSchemeCode}` : ''}</div>{l.overrideReason ? <div className="cell-sub">override: {l.overrideReason}</div> : null}</td>
                <td className="pos-num">{formatMoney(l.unitPricePaise)}</td>
                <td className="pos-num">{formatMoney(l.lineTotalPaise)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {detail.reservations.length > 0 && (
        <div className="so-linked-block">
          <span className="eyebrow">Active shared reservations (source: sale order {o.orderNo})</span>
          <div className="so-chip-list">
            {detail.reservations.map((r: any) => (
              <span key={r.id} className="so-chip"><strong>{r.batchNo ?? 'lot'}</strong> · exp {r.expiryDate ? formatBusinessDate(r.expiryDate) : '—'} · {r.qtyBase} base reserved{r.expiresAt ? ` · until ${formatBusinessDate(String(r.expiresAt).slice(0, 10))}` : ''}</span>
            ))}
          </div>
        </div>
      )}

      <div className="so-two-col">
        <div className="so-linked-block">
          <span className="eyebrow">Delivery challans</span>
          {detail.challans.length === 0 ? <p className="so-hint">No delivery challan yet — optional. Invoice directly from the order or issue a challan first.</p> : (
            <table className="data-table so-small-table">
              <thead><tr><th>Challan</th><th>Status</th><th>Date</th><th className="pos-num">Qty</th><th /></tr></thead>
              <tbody>
                {detail.challans.map((c: any) => (
                  <tr key={c.id}>
                    <td><strong>{c.challanNo}</strong></td>
                    <td><StatusPill tone={statusTone(c.status)}>{statusLabel(c.status)}</StatusPill></td>
                    <td>{formatBusinessDate(c.businessDate)}</td>
                    <td className="pos-num">{c.totalQtyBase} base<div className="cell-sub">invoiced {c.invoicedQtyBase}</div></td>
                    <td><div className="so-row-actions">
                      {c.status === 'issued' && canOperate && <button type="button" className="btn btn-primary btn-sm" onClick={() => p.onInvoiceFromChallan(c)} disabled={p.busy === 'invoice'}>Invoice from challan</button>}
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => p.onPrintChallan(c)}>Print</button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => p.onViewChallan(c)}>View</button>
                    </div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        <div className="so-linked-block">
          <span className="eyebrow">Linked invoices</span>
          {detail.invoices.length === 0 ? <p className="so-hint">No invoice posted yet.</p> : (
            <table className="data-table so-small-table">
              <thead><tr><th>Invoice</th><th>Status</th><th>Challan</th><th className="pos-num">Total</th><th /></tr></thead>
              <tbody>
                {detail.invoices.map((inv: any) => (
                  <tr key={inv.id}>
                    <td><strong>{inv.invoiceNo}</strong><div className="cell-sub">{inv.businessDate}</div></td>
                    <td><StatusPill tone={statusTone(inv.status)}>{statusLabel(inv.status)}</StatusPill></td>
                    <td>{inv.challanNo ?? '—'}</td>
                    <td className="pos-num">{formatMoney(Number(inv.totalPaise))}</td>
                    <td>{inv.status === 'posted' && <button type="button" className="btn btn-ghost btn-sm" onClick={() => p.navigate?.(`/invoices?invoice=${encodeURIComponent(inv.invoiceNo)}`)}>Open invoice</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      {detail.order.deliveryNote && <p className="so-hint"><strong>Delivery note:</strong> {detail.order.deliveryNote}</p>}
      {detail.order.notes && <p className="so-hint"><strong>Order note:</strong> {detail.order.notes}</p>}
    </section>
  )
}
