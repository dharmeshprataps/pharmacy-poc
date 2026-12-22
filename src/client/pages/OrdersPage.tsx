import { useEffect, useMemo, useState } from 'react'
import { api, errorCode, errorMessage, formatBusinessDate, formatDateTime, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import {
  CheckboxField,
  ErrorPanel,
  formatMoney,
  formatNumber,
  LoadingPanel,
  OpsEmpty,
  ReadOnlyNote,
  ResultMeta,
  SearchForm,
  SelectField,
  TextAreaField,
  useApi,
} from '../components/Ops'

/**
 * CRM-04 — staff-entered phone / approved-messaging orders and pickup/delivery
 * queue. This screen never talks to WhatsApp/SMS: staff type in an order they
 * took on a call or message, record the caller's consent, hold stock when it is
 * ready, take a deposit if asked, and turn ready units into a normal invoice
 * through the sales pipeline (or link an invoice already posted at the counter).
 */

type OrderStatus = 'waiting' | 'partially_ready' | 'ready' | 'dispatched' | 'completed' | 'cancelled'

interface OrderLineView {
  id: string
  lineNo: number
  productId: string
  productName: string
  skuCode: string
  strength: string | null
  baseUnitLabel: string
  unitCode: string
  unitLabel: string
  unitFactor: number
  schedule: string | null
  requiresPrescription: boolean
  rxVerified: boolean
  qtyUnits: number
  qtyBase: number
  readyQtyBase: number
  readyQtyUnits: number
  fulfilledQtyBase: number
  remainingQtyBase: number
  remainingQtyUnits: number
  availableSaleableBase: number
  saleLineId: string | null
  notes: string | null
}

interface OrderDepositView {
  id: string
  amountPaise: number
  mode: string
  reference: string | null
  note: string | null
  paymentId: string
  receivedBy: string
  receivedAt: string
  unappliedPaise: number
  appliedToOrderPaise: number
}

interface OrderSaleLinkView {
  linkId: string
  saleId: string
  invoiceNo: string
  businessDate: string
  totalPaise: number
  status: string
  linkedAt: string
  linkedBy: string
}

interface OrderEventView {
  id: string
  action: string
  actorName: string | null
  note: string | null
  createdAt: string
}

interface OrderRxGate {
  required: boolean
  ok: boolean
  code: string | null
  message: string | null
  prescriptionId: string | null
}

interface OrderView {
  id: string
  orderNo: string
  source: 'phone' | 'whatsapp' | 'sms' | 'other'
  status: OrderStatus
  customerId: string | null
  customerName: string
  customerPhone: string
  consentContact: boolean
  consentNote: string | null
  fulfillmentType: 'pickup' | 'delivery'
  deliveryAddress: string | null
  deliveryWindow: string | null
  prescriptionId: string | null
  notes: string | null
  orderDate: string
  createdAt: string
  updatedAt: string
  readyAt: string | null
  dispatchedAt: string | null
  completedAt: string | null
  cancelledAt: string | null
  cancelReason: string | null
  saleId: string | null
  active: boolean
  lines: OrderLineView[]
  readyQtyBase: number
  fulfilledQtyBase: number
  remainingQtyBase: number
  allReady: boolean
  allFulfilled: boolean
  rxRequired: boolean
  rxOk: boolean
  rxGate: OrderRxGate
  sales: OrderSaleLinkView[]
  deposits: OrderDepositView[]
  depositPaise: number
  unappliedDepositPaise: number
  depositAppliedToOrderPaise: number
  events: OrderEventView[]
  lastSale?: { id: string; invoiceNo: string; totalPaise: number; status: string; depositAppliedPaise: number } | null
  depositPayment?: { paymentId: string; amountPaise: number; mode: string; unappliedPaise: number }
  duplicate?: boolean
}

interface OrderListResponse {
  items: OrderView[]
  total: number
  limit: number
  offset: number
}

interface ProductOption {
  id: string
  name: string
  skuCode: string
  packLabel?: string
  baseUnitLabel?: string
}

interface ProductDetail {
  product: { id: string; name: string; skuCode: string }
  units: Array<{ code: string; label: string; factorToBase: number; canSell: boolean; isDefaultSale?: boolean }>
  currentRule: { schedule: string; prescriptionRequired: boolean } | null
}

interface QuoteResult {
  totals: { totalPaise: number; taxablePaise: number; cgstPaise: number; sgstPaise: number; igstPaise: number; discountPaise: number }
  rx: { ok: boolean; error: { code: string; message: string } | null }
  lines: Array<{ productId: string; qtyUnits: number; unitCode: string; lineTotalPaise: number }>
}

interface IntakeLine {
  key: string
  productId: string
  unitCode: string
  qtyUnits: string
}

const STATUS_LABEL: Record<OrderStatus, string> = {
  waiting: 'Waiting',
  partially_ready: 'Partly ready',
  ready: 'Ready',
  dispatched: 'Dispatched',
  completed: 'Completed',
  cancelled: 'Cancelled',
}

function statusTone(status: OrderStatus): 'warn' | 'info' | 'good' | 'neutral' | 'bad' {
  if (status === 'waiting') return 'warn'
  if (status === 'partially_ready') return 'info'
  if (status === 'ready' || status === 'dispatched') return 'good'
  if (status === 'cancelled') return 'bad'
  return 'neutral'
}

const SOURCE_LABEL: Record<OrderView['source'], string> = {
  phone: 'Phone call',
  whatsapp: 'WhatsApp',
  sms: 'SMS',
  other: 'Other message',
}

const EMPTY_INTAKE = {
  source: 'phone' as OrderView['source'],
  customerId: '',
  customerName: '',
  customerPhone: '',
  consentContact: false,
  consentNote: '',
  fulfillmentType: 'pickup' as OrderView['fulfillmentType'],
  deliveryAddress: '',
  deliveryWindow: '',
  prescriptionId: '',
  notes: '',
}

function newKey(): string {
  return `ui-order-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`
}

function rupeesToPaise(raw: string): number {
  const cleaned = raw.replace(/[₹,\s]/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return NaN
  return Math.round(Number(cleaned) * 100)
}

function eventLabel(action: string): string {
  switch (action) {
    case 'created':
      return 'Order taken'
    case 'updated':
      return 'Order details edited'
    case 'ready_updated':
      return 'Ready stock updated'
    case 'dispatched':
      return 'Dispatched for delivery'
    case 'sale_linked':
      return 'Invoice linked'
    case 'completed':
      return 'Order completed'
    case 'cancelled':
      return 'Order cancelled'
    case 'deposit_recorded':
      return 'Deposit receipt recorded'
    case 'deposit_applied':
      return 'Deposit applied to invoice'
    case 'customer_linked':
      return 'Customer linked'
    default:
      return action
  }
}

export default function OrdersPage({ user }: { user: User }) {
  const canManage = user.permissions.includes('order.manage')
  const canPay = user.permissions.includes('payment.manage')

  const [tab, setTab] = useState<'queue' | 'intake'>('queue')
  const [statusFilter, setStatusFilter] = useState<'active' | 'all' | 'waiting' | 'ready' | 'completed' | 'cancelled'>('active')
  const [queryInput, setQueryInput] = useState('')
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)

  // Intake form
  const [intake, setIntake] = useState({ ...EMPTY_INTAKE })
  const [intakeLines, setIntakeLines] = useState<IntakeLine[]>([{ key: 'line-1', productId: '', unitCode: '', qtyUnits: '1' }])
  const [intakeError, setIntakeError] = useState('')
  const [productDetails, setProductDetails] = useState<Record<string, ProductDetail>>({})
  const productOptions = useApi<{ items: ProductOption[] }>(canManage ? '/products?status=active&limit=100' : null)
  const customers = useApi<{ items: Array<{ id: string; name: string; phone: string | null }> }>(canManage ? '/customers?limit=200' : null)

  const ordersPath = useMemo(() => {
    const params = new URLSearchParams({ limit: '100' })
    if (statusFilter === 'active') params.set('active', '1')
    else if (statusFilter !== 'all') params.set('status', statusFilter)
    if (query.trim()) params.set('q', query.trim())
    return `/staff-orders?${params.toString()}`
  }, [statusFilter, query])
  const orders = useApi<OrderListResponse>(ordersPath)
  const orderPath = selectedId ? `/staff-orders/${selectedId}` : null
  const detail = useApi<OrderView>(orderPath)

  // Per-order action inputs
  const [readyInputs, setReadyInputs] = useState<Record<string, string>>({})
  const [cancelReason, setCancelReason] = useState('')
  const [dispatchNote, setDispatchNote] = useState('')
  const [depositAmount, setDepositAmount] = useState('')
  const [depositMode, setDepositMode] = useState('cash')
  const [depositRef, setDepositRef] = useState('')
  const [depositNote, setDepositNote] = useState('')
  const [quote, setQuote] = useState<QuoteResult | null>(null)
  const [tenderMode, setTenderMode] = useState('cash')
  const [tenderAmount, setTenderAmount] = useState('')
  const [tenderRef, setTenderRef] = useState('')
  const [linkSaleId, setLinkSaleId] = useState('')

  const order = detail.data
  const readySignature = detail.data ? detail.data.lines.map((line) => `${line.id}:${line.readyQtyUnits}`).join('|') : ''
  useEffect(() => {
    // Reset per-order inputs whenever a different order is opened.
    setActionError('')
    setCancelReason('')
    setDispatchNote('')
    setDepositAmount('')
    setDepositMode('cash')
    setDepositRef('')
    setDepositNote('')
    setQuote(null)
    setTenderAmount('')
    setTenderRef('')
    setLinkSaleId('')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.data?.id])
  useEffect(() => {
    // Keep the per-line ready inputs in step with the server after a reserve/set action
    // (without clobbering edits while the user is typing — the signature only changes on reload).
    if (detail.data) {
      const next: Record<string, string> = {}
      for (const line of detail.data.lines) next[line.id] = String(line.readyQtyUnits)
      setReadyInputs(next)
    } else {
      setReadyInputs({})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail.data?.id, readySignature])

  const reloadAll = () => {
    orders.reload()
    detail.reload()
  }

  const loadProductDetail = async (productId: string) => {
    if (!productId || productDetails[productId]) return
    try {
      const d = await api<ProductDetail>(`/products/${productId}`)
      setProductDetails((prev) => ({ ...prev, [productId]: d }))
    } catch {
      /* product options error is surfaced by the select hint */
    }
  }

  const defaultUnitFor = (productId: string): string => {
    const d = productDetails[productId]
    if (!d) return ''
    const sellable = d.units.filter((u) => u.canSell)
    return sellable.find((u) => u.isDefaultSale)?.code ?? sellable[0]?.code ?? ''
  }

  const resetIntake = () => {
    setIntake({ ...EMPTY_INTAKE })
    setIntakeLines([{ key: 'line-1', productId: '', unitCode: '', qtyUnits: '1' }])
    setIntakeError('')
  }

  const updateIntake = (key: keyof typeof EMPTY_INTAKE) => (value: string) => setIntake((prev) => ({ ...prev, [key]: value }))

  const updateLine = async (key: string, patch: Partial<IntakeLine>) => {
    setIntakeLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)))
    if (patch.productId !== undefined) await loadProductDetail(patch.productId)
  }

  const selectProduct = async (key: string, productId: string) => {
    await loadProductDetail(productId)
    setIntakeLines((prev) => prev.map((line) => (line.key === key ? { ...line, productId, unitCode: '' } : line)))
  }

  const submitIntake = async (event: React.FormEvent) => {
    event.preventDefault()
    setIntakeError('')
    setNotice('')
    if (!intake.customerId) {
      if (!intake.customerName.trim()) return setIntakeError('Caller name is required for a staff-entered order.')
      if (!intake.customerPhone.trim()) return setIntakeError('Caller phone is required so the counter can call back about this order.')
    }
    if (!intake.customerId && !/^[+0-9()\-\s]{6,20}$/.test(intake.customerPhone.trim())) {
      return setIntakeError('Caller phone may contain digits, spaces, +, - and parentheses (6-20 characters).')
    }
    if ((intake.source === 'whatsapp' || intake.source === 'sms') && !intake.consentContact) {
      return setIntakeError('Messaging orders need recorded consent to contact the caller. Tick the consent box or record the order as a phone call.')
    }
    if (intake.fulfillmentType === 'delivery' && !intake.deliveryAddress.trim()) {
      return setIntakeError('A delivery address is required for a delivery order.')
    }
    const lines = []
    for (const line of intakeLines) {
      if (!line.productId) return setIntakeError('Choose a medicine for every order line.')
      const qty = Number(line.qtyUnits)
      if (!Number.isInteger(qty) || qty <= 0) return setIntakeError('Quantity must be a positive whole number of sale units.')
      const unitCode = line.unitCode || defaultUnitFor(line.productId)
      if (!unitCode) return setIntakeError('Choose a sale unit for every medicine on the order.')
      lines.push({ productId: line.productId, unitCode, qtyUnits: qty })
    }
    setBusy(true)
    try {
      const created = await api<OrderView>('/staff-orders', {
        method: 'POST',
        body: {
          idempotencyKey: newKey(),
          source: intake.source,
          customerId: intake.customerId || undefined,
          customerName: intake.customerName.trim() || undefined,
          customerPhone: intake.customerPhone.trim() || undefined,
          consentContact: intake.consentContact,
          consentNote: intake.consentNote.trim() || undefined,
          fulfillmentType: intake.fulfillmentType,
          deliveryAddress: intake.fulfillmentType === 'delivery' ? intake.deliveryAddress.trim() : undefined,
          deliveryWindow: intake.deliveryWindow.trim() || undefined,
          prescriptionId: intake.prescriptionId.trim() || undefined,
          notes: intake.notes.trim() || undefined,
          lines,
        },
      })
      setNotice(`Order ${created.orderNo} recorded for ${created.customerName} (${SOURCE_LABEL[created.source].toLowerCase()}).`)
      resetIntake()
      setTab('queue')
      setStatusFilter('active')
      setSelectedId(created.id)
      orders.reload()
    } catch (error) {
      setIntakeError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const run = async (fn: () => Promise<unknown>, success: string) => {
    setActionError('')
    setNotice('')
    setBusy(true)
    try {
      await fn()
      setNotice(success)
      setQuote(null)
      reloadAll()
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const reserveAll = () =>
    run(
      () => api(`/staff-orders/${order!.id}/ready`, { method: 'POST', body: {} }),
      `Reserved every available saleable unit for ${order!.orderNo}.`,
    )

  const setLineReady = (line: OrderLineView) =>
    run(
      () =>
        api(`/staff-orders/${order!.id}/ready`, {
          method: 'POST',
          body: { lines: [{ lineId: line.id, readyUnits: Number(readyInputs[line.id] ?? line.readyQtyUnits) }] },
        }),
      `Ready quantity updated for ${line.productName}.`,
    )

  const dispatch = () =>
    run(
      () => api(`/staff-orders/${order!.id}/dispatch`, { method: 'POST', body: { note: dispatchNote.trim() || undefined } }),
      `Order ${order!.orderNo} dispatched for delivery.`,
    )

  const cancel = () =>
    run(
      () => api(`/staff-orders/${order!.id}/cancel`, { method: 'POST', body: { reason: cancelReason.trim() || undefined } }),
      `Order ${order!.orderNo} cancelled; only this order's holds were released.`,
    )

  const recordDeposit = async () => {
    setActionError('')
    setNotice('')
    const amountPaise = rupeesToPaise(depositAmount)
    if (!Number.isFinite(amountPaise) || amountPaise <= 0) return setActionError('Enter the deposit amount in rupees, for example 100.00.')
    setBusy(true)
    try {
      const result = await api<OrderView>(`/staff-orders/${order!.id}/deposits`, {
        method: 'POST',
        body: {
          idempotencyKey: newKey(),
          amountPaise,
          mode: depositMode,
          reference: depositRef.trim() || undefined,
          note: depositNote.trim() || undefined,
        },
      })
      setNotice(`Deposit ${formatMoney(amountPaise)} received (${depositMode.toUpperCase()}) and linked to ${result.orderNo}. Unapplied advance: ${formatMoney(result.unappliedDepositPaise)}.`)
      setDepositAmount('')
      setDepositRef('')
      setDepositNote('')
      setQuote(null)
      reloadAll()
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const billItems = useMemo(() => {
    if (!order) return []
    return order.lines
      .filter((line) => line.remainingQtyBase > 0 && line.readyQtyUnits > 0)
      .map((line) => ({ productId: line.productId, unitCode: line.unitCode, qtyUnits: Math.min(Math.floor(line.readyQtyUnits), Math.floor(line.remainingQtyUnits)) }))
      .filter((item) => item.qtyUnits > 0)
  }, [order])

  const previewBill = async () => {
    if (!order) return
    setActionError('')
    setNotice('')
    if (billItems.length === 0) return setActionError('No ready units are available to bill. Reserve stock first or use “Link posted invoice”.')
    setBusy(true)
    try {
      const q = await api<QuoteResult>('/sales/quote', {
        method: 'POST',
        body: {
          items: billItems,
          ...(order.customerId ? { customerId: order.customerId } : { customer: { name: order.customerName, phone: order.customerPhone, ...(order.deliveryAddress ? { address: order.deliveryAddress } : {}) } }),
          ...(order.prescriptionId ? { prescriptionId: order.prescriptionId } : {}),
        },
      })
      setQuote(q)
      const deposit = order.customerId ? Math.min(order.unappliedDepositPaise, q.totals.totalPaise) : 0
      setTenderAmount(((q.totals.totalPaise - deposit) / 100).toFixed(2))
      if (deposit === 0) setTenderAmount((q.totals.totalPaise / 100).toFixed(2))
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const billAndComplete = async () => {
    if (!order || !quote) return
    setActionError('')
    setNotice('')
    const totalPaise = quote.totals.totalPaise
    const depositToApply = order.customerId ? Math.min(order.unappliedDepositPaise, totalPaise) : 0
    const expected = totalPaise - depositToApply
    const tenderPaise = expected === 0 ? 0 : rupeesToPaise(tenderAmount)
    if (expected > 0 && (!Number.isFinite(tenderPaise) || tenderPaise !== expected)) {
      return setActionError(`Tenders must equal the amount to collect at the counter: ${formatMoney(expected)} (invoice ${formatMoney(totalPaise)} minus deposit applied ${formatMoney(depositToApply)}).`)
    }
    setBusy(true)
    try {
      const tenders = expected > 0 ? [{ mode: tenderMode, amountPaise: tenderPaise, ...(tenderRef.trim() ? { reference: tenderRef.trim() } : {}) }] : undefined
      const result = await api<OrderView>(`/staff-orders/${order.id}/complete`, {
        method: 'POST',
        body: {
          idempotencyKey: newKey(),
          sale: { ...(tenders ? { tenders } : {}), notes: `Staff order ${order.orderNo}` },
        },
      })
      const inv = result.lastSale
      setNotice(
        inv
          ? `Invoice ${inv.invoiceNo} posted for ${formatMoney(inv.totalPaise)}${inv.depositAppliedPaise ? ` (deposit applied ${formatMoney(inv.depositAppliedPaise)})` : ''}. Order is ${STATUS_LABEL[result.status].toLowerCase()}.`
          : `Order ${result.orderNo} updated.`,
      )
      setQuote(null)
      setTenderAmount('')
      setTenderRef('')
      reloadAll()
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const linkSale = () =>
    run(
      () =>
        api(`/staff-orders/${order!.id}/complete`, {
          method: 'POST',
          body: { idempotencyKey: newKey(), saleId: linkSaleId.trim() },
        }),
      `Posted invoice linked to ${order!.orderNo}.`,
    )

  const queueItems = orders.data?.items ?? []
  const canCancel = order && order.status !== 'completed' && order.status !== 'cancelled' && order.status !== 'dispatched'
  const canDispatch = order && order.fulfillmentType === 'delivery' && order.status === 'ready'
  const canBill = order && order.status !== 'cancelled' && order.status !== 'completed' && canManage
  const hasReadyToBill = billItems.length > 0
  const depositPreview = order && quote ? (order.customerId ? Math.min(order.unappliedDepositPaise, quote.totals.totalPaise) : 0) : 0

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="CRM-04 · Phone & message orders"
        title="Phone & message orders"
        description="Take phone or WhatsApp/SMS orders at the counter, hold ready stock, track pickup or delivery, record deposits against the customer ledger and turn ready units into a normal invoice."
        actions={
          canManage ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setTab(tab === 'intake' ? 'queue' : 'intake')
                setIntakeError('')
              }}
            >
              <Icon name={tab === 'intake' ? 'close' : 'plus'} size={17} /> {tab === 'intake' ? 'Close intake form' : 'New phone order'}
            </button>
          ) : (
            <StatusPill tone="neutral">Read-only for your role</StatusPill>
          )
        }
      />

      {notice && (
        <Alert tone="success" title="Order updated" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {!canManage && (
        <ReadOnlyNote>
          Your role can view the order queue and open orders. Taking, editing, holding, dispatching, cancelling or billing an order needs order.manage (owner, pharmacist or cashier).
        </ReadOnlyNote>
      )}

      <div className="ops-tabs" role="tablist" aria-label="Phone orders workspace">
        <button type="button" role="tab" aria-selected={tab === 'queue'} className={`ops-tab ${tab === 'queue' ? 'active' : ''}`} onClick={() => setTab('queue')}>
          <Icon name="orders" size={16} /> Order queue <span className="ops-tab-count">{formatNumber(orders.data?.total ?? 0)}</span>
        </button>
        {canManage && (
          <button type="button" role="tab" aria-selected={tab === 'intake'} className={`ops-tab ${tab === 'intake' ? 'active' : ''}`} onClick={() => setTab('intake')}>
            <Icon name="plus" size={16} /> New order
          </button>
        )}
      </div>

      {tab === 'intake' && canManage && (
        <section className="panel ops-panel" aria-label="New phone or message order" id="order-intake">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Staff-entered order · no online messaging integration</span>
              <h3>Take a phone / message order</h3>
            </div>
          </div>
          <p className="panel-sub">
            Record the caller's name and phone with their contact consent. WhatsApp/SMS orders require consent to be ticked; no message is sent by this app. Restricted (Schedule H / H1) lines can be held but need a verified prescription before dispatch or billing, and Schedule X / NDPS or unverified classifications are blocked.
          </p>
          {intakeError && (
            <Alert tone="error" title="The order was not recorded">
              {intakeError}
            </Alert>
          )}
          <form className="inline-create-form" onSubmit={submitIntake} noValidate>
            <div className="form-grid">
              <SelectField
                label="Order came in by"
                name="orderSource"
                value={intake.source}
                onChange={updateIntake('source')}
                options={[
                  { value: 'phone', label: 'Phone call' },
                  { value: 'whatsapp', label: 'WhatsApp message' },
                  { value: 'sms', label: 'SMS message' },
                  { value: 'other', label: 'Other message' },
                ]}
              />
              <SelectField
                label="Saved customer (optional)"
                name="orderCustomer"
                value={intake.customerId}
                onChange={updateIntake('customerId')}
                options={[{ value: '', label: 'No saved customer — use caller name + phone' }, ...(customers.data?.items ?? []).map((c) => ({ value: c.id, label: `${c.name}${c.phone ? ` · ${c.phone}` : ''}` }))]}
                hint="A saved customer keeps credit, dues and deposit advances linked. Without one, the caller's name and phone are recorded on the order."
              />
              <Field label="Caller name" name="orderCallerName" value={intake.customerName} onChange={updateIntake('customerName')} required={!intake.customerId} placeholder="e.g. Synthetic Caller" hint={intake.customerId ? 'Optional when a saved customer is chosen.' : 'Required for a staff-entered order.'} />
              <Field label="Caller phone" name="orderCallerPhone" value={intake.customerPhone} onChange={updateIntake('customerPhone')} required={!intake.customerId} inputMode="tel" placeholder="e.g. 9000000201" hint="Used to call back about this order and to find a unique saved customer." />
              <SelectField
                label="Pickup or delivery"
                name="orderFulfillment"
                value={intake.fulfillmentType}
                onChange={updateIntake('fulfillmentType')}
                options={[
                  { value: 'pickup', label: 'Pickup at the counter' },
                  { value: 'delivery', label: 'Delivery to the caller' },
                ]}
              />
              <Field label="Preferred time / window (optional)" name="orderWindow" value={intake.deliveryWindow} onChange={updateIntake('deliveryWindow')} placeholder="e.g. Tomorrow 5–7 pm" />
              {intake.fulfillmentType === 'delivery' && (
                <Field label="Delivery address" name="orderAddress" value={intake.deliveryAddress} onChange={updateIntake('deliveryAddress')} required className="field-span-2" placeholder="House / street / landmark, city" />
              )}
              <Field label="Prescription ID (optional)" name="orderPrescription" value={intake.prescriptionId} onChange={updateIntake('prescriptionId')} placeholder="Paste prescription ID" hint="Only needed for Schedule H / H1 lines; it must be verified by a pharmacist before billing or dispatch." />
              <Field label="Consent note (optional)" name="orderConsentNote" value={intake.consentNote} onChange={updateIntake('consentNote')} placeholder="How consent was given, e.g. confirmed on the call" />
            </div>
            <CheckboxField
              label="Caller consented to be contacted about this order"
              name="orderConsent"
              checked={intake.consentContact}
              onChange={(checked) => setIntake((prev) => ({ ...prev, consentContact: checked }))}
              hint="Required for WhatsApp/SMS orders; phone orders may record consent=false if the caller did not agree."
            />

            <div className="panel-heading" style={{ marginTop: 14 }}>
              <div>
                <span className="eyebrow">Catalogue lines</span>
                <h3>Medicines on this order</h3>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setIntakeLines((prev) => [...prev, { key: `line-${Date.now()}-${prev.length}`, productId: '', unitCode: '', qtyUnits: '1' }])}
              >
                <Icon name="plus" size={15} /> Add line
              </button>
            </div>
            {productOptions.error && <Alert tone="warning" title="Medicines could not be loaded">{productOptions.error}</Alert>}
            {intakeLines.map((line, index) => {
              const detailFor = productDetails[line.productId]
              const unitOptions = (detailFor?.units ?? []).filter((u) => u.canSell).map((u) => ({ value: u.code, label: `${u.label} (${u.factorToBase} base)` }))
              return (
                <div className="order-line-grid" key={line.key}>
                  <SelectField
                    label={`Medicine ${index + 1}`}
                    name={`orderProduct-${line.key}`}
                    value={line.productId}
                    onChange={(value) => void selectProduct(line.key, value)}
                    required
                    options={[
                      { value: '', label: productOptions.loading ? 'Loading medicines…' : 'Choose a medicine…' },
                      ...(productOptions.data?.items ?? []).map((p) => ({ value: p.id, label: `${p.name} — ${p.skuCode}` })),
                    ]}
                  />
                  <SelectField
                    label="Sale unit"
                    name={`orderUnit-${line.key}`}
                    value={line.unitCode || (line.productId ? defaultUnitFor(line.productId) : '')}
                    onChange={(value) => void updateLine(line.key, { unitCode: value })}
                    options={[{ value: line.unitCode || (line.productId ? defaultUnitFor(line.productId) : ''), label: line.productId ? (unitOptions.find((u) => u.value === (line.unitCode || defaultUnitFor(line.productId)))?.label ?? 'Select unit') : 'Choose a medicine first' }, ...unitOptions.filter((u) => u.value !== (line.unitCode || defaultUnitFor(line.productId)))]}
                    disabled={!line.productId}
                  />
                  <Field label="Quantity (sale units)" name={`orderQty-${line.key}`} value={line.qtyUnits} onChange={(value) => void updateLine(line.key, { qtyUnits: value })} inputMode="numeric" required />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-label={`Remove medicine ${index + 1}`}
                    disabled={intakeLines.length <= 1}
                    onClick={() => setIntakeLines((prev) => prev.filter((l) => l.key !== line.key))}
                  >
                    <Icon name="close" size={15} /> Remove
                  </button>
                </div>
              )
            })}
            <TextAreaField label="Order notes (optional)" name="orderNotes" value={intake.notes} onChange={updateIntake('notes')} placeholder="Anything the counter or delivery team should know." rows={2} />
            <div className="form-actions">
              <button type="button" className="btn btn-ghost" onClick={() => { resetIntake(); setTab('queue') }} disabled={busy}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                {busy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="check" size={16} />}
                {busy ? 'Recording order…' : 'Record order'}
              </button>
            </div>
          </form>
        </section>
      )}

      {tab === 'queue' && (
        <section className="panel ops-panel" aria-label="Order queue">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Counter queue</span>
              <h3>Order queue</h3>
            </div>
            {orders.data && <span className="panel-count">{formatNumber(orders.data.total)} order{orders.data.total === 1 ? '' : 's'}</span>}
          </div>
          <div className="ops-toolbar">
            <SearchForm
              label="Search orders"
              value={queryInput}
              onChange={setQueryInput}
              onSubmit={() => setQuery(queryInput)}
              onClear={() => {
                setQueryInput('')
                setQuery('')
              }}
              placeholder="Order no, caller name or phone…"
              autoFocus
            />
            <div className="chip-row" role="group" aria-label="Filter orders by status">
              {([
                ['active', 'Active'],
                ['waiting', 'Waiting'],
                ['ready', 'Ready'],
                ['completed', 'Completed'],
                ['cancelled', 'Cancelled'],
                ['all', 'All'],
              ] as const).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  className={`chip ${statusFilter === value ? 'chip-active' : ''}`}
                  aria-pressed={statusFilter === value}
                  onClick={() => setStatusFilter(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          {orders.data && (
            <ResultMeta>
              Showing {formatNumber(queueItems.length)} of {formatNumber(orders.data.total)} order{orders.data.total === 1 ? '' : 's'}
              {query.trim() ? ` matching “${query.trim()}”` : ''}. “Active” covers waiting, partly ready, ready and dispatched orders.
            </ResultMeta>
          )}
          {orders.error && !orders.data && <ErrorPanel message={orders.error} onRetry={orders.reload} />}
          {orders.loading && !orders.data && <LoadingPanel label="Loading phone orders…" />}
          {orders.data && orders.error && <Alert tone="warning" title="The order queue could not be refreshed">{orders.error}</Alert>}
          {orders.data && queueItems.length === 0 && (
            <OpsEmpty
              icon="orders"
              title={orders.data.total === 0 && !query.trim() && (statusFilter === 'active' || statusFilter === 'all') ? 'No phone or message orders yet.' : 'No orders match this view.'}
            >
              {orders.data.total === 0 && !query.trim() && (statusFilter === 'active' || statusFilter === 'all')
                ? canManage
                  ? 'Use “New phone order” to take the first order from a call or message.'
                  : 'Orders taken at the counter will appear here.'
                : 'Try another search or filter.'}
            </OpsEmpty>
          )}
          {orders.data && queueItems.length > 0 && (
            <div className="table-wrap">
              <table className="data-table ops-table orders-queue-table">
                <caption className="sr-only">Phone and message orders</caption>
                <thead>
                  <tr>
                    <th>Order</th>
                    <th>Caller</th>
                    <th className="ops-hide-narrow">Source</th>
                    <th>Pickup / delivery</th>
                    <th>Status</th>
                    <th>Ready / ordered</th>
                    <th>Deposit</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {queueItems.map((item) => (
                    <tr key={item.id} className={selectedId === item.id ? 'row-selected' : ''}>
                      <td>
                        <strong className="order-no">{item.orderNo}</strong>
                        <span className="cell-sub">
                          {formatBusinessDate(item.orderDate)}
                          <span className="ops-hide-narrow"> · {formatDateTime(item.createdAt)}</span>
                        </span>
                      </td>
                      <td>
                        {item.customerName}
                        <span className="cell-sub">{item.customerPhone}{item.customerId ? ' · saved customer' : ''}</span>
                        <span className="cell-sub ops-narrow-only">{SOURCE_LABEL[item.source]}{item.consentContact ? ' · consent recorded' : ''}</span>
                      </td>
                      <td className="ops-hide-narrow">
                        {SOURCE_LABEL[item.source]}
                        {item.consentContact && <span className="cell-sub">consent recorded</span>}
                      </td>
                      <td>
                        {item.fulfillmentType === 'delivery' ? 'Delivery' : 'Pickup'}
                        {item.fulfillmentType === 'delivery' && item.deliveryWindow && <span className="cell-sub">{item.deliveryWindow}</span>}
                      </td>
                      <td>
                        <StatusPill tone={statusTone(item.status)}>{STATUS_LABEL[item.status]}</StatusPill>
                        {item.rxRequired && (
                          <span className="cell-sub">{item.rxOk ? 'Rx verified' : `Rx gate: ${item.rxGate.code ?? 'pending'}`}</span>
                        )}
                      </td>
                      <td>
                        <strong>{formatNumber(item.readyQtyBase)}</strong> ready / {formatNumber(item.lines.reduce((s, l) => s + l.qtyBase, 0))} base
                        <span className="cell-sub">{formatNumber(item.fulfilledQtyBase)} fulfilled · {formatNumber(item.remainingQtyBase)} open</span>
                      </td>
                      <td>
                        {item.depositPaise > 0 ? (
                          <>
                            <strong>{formatMoney(item.depositPaise)}</strong>
                            <span className="cell-sub">{formatMoney(item.unappliedDepositPaise)} unapplied</span>
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => {
                            setSelectedId(item.id)
                            setActionError('')
                            setNotice('')
                          }}
                          aria-label={`Open order ${item.orderNo}`}
                        >
                          Open <Icon name="chevronRight" size={14} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {selectedId && (
        <section className="panel ops-panel" aria-label="Order detail" id="order-detail">
          {detail.error && !order && <ErrorPanel message={detail.error} onRetry={detail.reload} />}
          {detail.loading && !order && <LoadingPanel label="Loading order…" />}
          {order && (
            <>
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Order detail · {SOURCE_LABEL[order.source]}</span>
                  <h3>
                    {order.orderNo} · {order.customerName} <StatusPill tone={statusTone(order.status)}>{STATUS_LABEL[order.status]}</StatusPill>
                  </h3>
                </div>
                <button type="button" className="icon-button" onClick={() => setSelectedId(null)} aria-label="Close order detail">
                  <Icon name="close" size={18} />
                </button>
              </div>
              {actionError && (
                <Alert tone="error" title="The action was not completed">
                  {actionError}
                </Alert>
              )}
              {order.rxRequired && !order.rxOk && (
                <Alert tone="warning" title={`Prescription gate: ${order.rxGate.code ?? 'verification required'}`}>
                  {`${(order.rxGate.message ?? 'A verified prescription is required before this order can be dispatched or billed.').replace(/[.\s]+$/, '')}. `}Link a verified prescription ID below.
                </Alert>
              )}
              <div className="order-summary-grid">
                <div>
                  <span className="eyebrow">Caller</span>
                  <div><strong>{order.customerName}</strong> · {order.customerPhone}</div>
                  <div className="cell-sub">
                    {order.customerId ? 'Linked to a saved customer' : 'Caller snapshot only (a customer is created/linked on the first deposit)'} · consent {order.consentContact ? 'recorded' : 'not recorded'}
                    {order.consentNote ? ` (“${order.consentNote}”)` : ''}
                  </div>
                </div>
                <div>
                  <span className="eyebrow">{order.fulfillmentType === 'delivery' ? 'Delivery' : 'Pickup'}</span>
                  {order.fulfillmentType === 'delivery' ? (
                    <>
                      <div>{order.deliveryAddress}</div>
                      <div className="cell-sub">{order.deliveryWindow ?? 'No window given'}</div>
                    </>
                  ) : (
                    <div className="cell-sub">Collect at the counter; no dispatch step.</div>
                  )}
                </div>
                <div>
                  <span className="eyebrow">Progress</span>
                  <div><strong>{formatNumber(order.readyQtyBase)}</strong> ready · <strong>{formatNumber(order.fulfilledQtyBase)}</strong> fulfilled · <strong>{formatNumber(order.remainingQtyBase)}</strong> open (base units)</div>
                  <div className="cell-sub">
                    {order.readyAt
                      ? `Ready since ${formatDateTime(order.readyAt)}`
                      : order.readyQtyBase > 0
                        ? `${formatNumber(order.readyQtyBase)} base held — the order becomes ready when every line is held`
                        : 'Nothing held yet'}
                    {order.dispatchedAt ? ` · dispatched ${formatDateTime(order.dispatchedAt)}` : ''}
                    {order.completedAt ? ` · completed ${formatDateTime(order.completedAt)}` : ''}
                    {order.cancelledAt ? ` · cancelled ${formatDateTime(order.cancelledAt)}${order.cancelReason ? ` (${order.cancelReason})` : ''}` : ''}
                  </div>
                </div>
                <div>
                  <span className="eyebrow">Deposits</span>
                  <div><strong>{formatMoney(order.depositPaise)}</strong> received · {formatMoney(order.unappliedDepositPaise)} unapplied · {formatMoney(order.depositAppliedToOrderPaise)} applied to this order</div>
                  <div className="cell-sub">Deposits are finance customer advances (cash lands in the open shift); cancellation leaves them on account.</div>
                </div>
              </div>

              {order.notes && <p className="panel-sub">Notes: {order.notes}</p>}
              {order.prescriptionId && <p className="panel-sub">Linked prescription: <code className="ops-code">{order.prescriptionId}</code> {order.rxRequired ? (order.rxOk ? '· gate open' : `· gate: ${order.rxGate.code ?? 'pending'}`) : '· OTC order (no Rx needed)'}</p>}

              {canManage && order.status !== 'cancelled' && order.status !== 'completed' && (
                <div className="order-action-strip">
                  {order.status !== 'dispatched' && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={reserveAll} disabled={busy}>
                      <Icon name="refresh" size={14} /> Reserve every available unit
                    </button>
                  )}
                  {canDispatch && (
                    <>
                      <input className="order-input" aria-label="Dispatch note" placeholder="Courier / dispatch note" value={dispatchNote} onChange={(e) => setDispatchNote(e.target.value)} />
                      <button type="button" className="btn btn-primary btn-sm" onClick={dispatch} disabled={busy}>
                        <Icon name="arrowRight" size={14} /> Dispatch delivery
                      </button>
                    </>
                  )}
                  <input className="order-input" aria-label="Cancel reason" placeholder="Cancellation reason" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
                  <button type="button" className="btn btn-danger btn-sm" onClick={cancel} disabled={busy || !canCancel} title={order.status === 'dispatched' ? 'Dispatched orders cannot be cancelled' : undefined}>
                    <Icon name="close" size={14} /> Cancel order
                  </button>
                </div>
              )}

              <div className="table-wrap">
                <table className="data-table ops-table orders-lines-table">
                  <caption className="sr-only">Order lines</caption>
                  <thead>
                    <tr>
                      <th>Medicine</th>
                      <th>Ordered</th>
                      <th>Fulfilled</th>
                      <th>Held / ready</th>
                      <th className="ops-hide-narrow">Available saleable</th>
                      <th>Rx gate</th>
                      {canManage && order.status !== 'cancelled' && order.status !== 'completed' && order.status !== 'dispatched' && <th>Set ready units</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {order.lines.map((line) => (
                      <tr key={line.id}>
                        <td>
                          <strong>{line.productName}</strong> {line.strength ? <span className="muted">· {line.strength}</span> : null}
                          <span className="cell-sub">{line.skuCode} · {line.unitLabel} ({line.unitFactor} base) {line.saleLineId ? '· invoiced' : ''}</span>
                        </td>
                        <td>{line.qtyUnits} {line.unitCode}<span className="cell-sub">{line.qtyBase} base</span></td>
                        <td>{formatNumber(line.fulfilledQtyBase)} base<span className="cell-sub">{formatNumber(line.remainingQtyBase)} base open</span></td>
                        <td>
                          <strong>{formatNumber(line.readyQtyBase)}</strong> base
                          <span className="cell-sub">{line.readyQtyUnits} {line.unitCode} held</span>
                          <span className="cell-sub ops-narrow-only">{formatNumber(line.availableSaleableBase)} base available</span>
                        </td>
                        <td className="ops-hide-narrow">{formatNumber(line.availableSaleableBase)} base</td>
                        <td>
                          {line.requiresPrescription ? (
                            <StatusPill tone={line.rxVerified ? 'good' : 'warn'}>{line.rxVerified ? 'Verified' : (order.rxGate.code ?? 'Required')}</StatusPill>
                          ) : (
                            <StatusPill tone="neutral">Not required</StatusPill>
                          )}
                          {line.schedule ? <span className="cell-sub">Schedule {line.schedule.toUpperCase()}</span> : null}
                        </td>
                        {canManage && order.status !== 'cancelled' && order.status !== 'completed' && order.status !== 'dispatched' && (
                          <td>
                            <div className="order-ready-control">
                              <input
                                className="order-input order-ready-input"
                                aria-label={`Ready units for ${line.productName}`}
                                inputMode="numeric"
                                value={readyInputs[line.id] ?? String(line.readyQtyUnits)}
                                onChange={(e) => setReadyInputs((prev) => ({ ...prev, [line.id]: e.target.value }))}
                              />
                              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLineReady(line)} disabled={busy}>
                                Set
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {canPay && order.status !== 'cancelled' && order.status !== 'completed' && (
                <div className="order-subpanel">
                  <div className="panel-heading">
                    <div>
                      <span className="eyebrow">Deposit / prepayment</span>
                      <h3>Record a customer advance</h3>
                    </div>
                  </div>
                  <p className="panel-sub">Records a finance customer receipt (unapplied advance on the customer ledger; cash needs an open shift). It is offered for allocation against this order's invoice when the order is billed.</p>
                  <div className="order-deposit-grid">
                    <Field label="Amount (₹)" name="depositAmount" value={depositAmount} onChange={setDepositAmount} inputMode="decimal" placeholder="e.g. 100.00" />
                    <SelectField label="Mode" name="depositMode" value={depositMode} onChange={setDepositMode} options={[{ value: 'cash', label: 'Cash' }, { value: 'upi', label: 'UPI' }, { value: 'card', label: 'Card' }, { value: 'bank', label: 'Bank transfer' }]} />
                    <Field label="Reference (optional)" name="depositRef" value={depositRef} onChange={setDepositRef} placeholder="e.g. CASH-DEP-1" />
                    <Field label="Note (optional)" name="depositNote" value={depositNote} onChange={setDepositNote} placeholder="e.g. Phone advance" />
                    <button type="button" className="btn btn-primary btn-sm" onClick={recordDeposit} disabled={busy}>
                      <Icon name="plus" size={14} /> Record deposit
                    </button>
                  </div>
                  {order.deposits.length > 0 && (
                    <div className="table-wrap">
                      <table className="data-table ops-table">
                        <caption className="sr-only">Deposits on this order</caption>
                        <thead>
                          <tr><th>Received</th><th>Mode</th><th>Amount</th><th>Unapplied</th><th>Applied to this order</th><th>Reference</th></tr>
                        </thead>
                        <tbody>
                          {order.deposits.map((d) => (
                            <tr key={d.id}>
                              <td>{formatDateTime(d.receivedAt)}</td>
                              <td>{d.mode.toUpperCase()}</td>
                              <td>{formatMoney(d.amountPaise)}</td>
                              <td>{formatMoney(d.unappliedPaise)}</td>
                              <td>{formatMoney(d.appliedToOrderPaise)}</td>
                              <td>{d.reference ?? '—'}{d.note ? <span className="cell-sub">{d.note}</span> : null}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {canBill && (
                <div className="order-subpanel">
                  <div className="panel-heading">
                    <div>
                      <span className="eyebrow">Conversion · invoice</span>
                      <h3>Bill ready units &amp; complete</h3>
                    </div>
                  </div>
                  {order.rxRequired && !order.rxOk && <Alert tone="warning" title="Rx gate blocks billing">The prescription gate above must be resolved before this order can be billed.</Alert>}
                  <p className="panel-sub">
                    Bills the {formatNumber(order.readyQtyBase)} ready base units through the normal sale pipeline, consuming this order's holds. A saved customer's unapplied deposit is added as a credit tender and allocated to the invoice; collect the rest at the counter. To bill only part of the order, reserve only the units you want to bill and preview again.
                  </p>
                  <div className="order-action-strip">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={previewBill} disabled={busy || !hasReadyToBill}>
                      <Icon name="eye" size={14} /> Preview bill ({billItems.length} ready line{billItems.length === 1 ? '' : 's'})
                    </button>
                    {!hasReadyToBill && <span className="cell-sub">No ready units to bill yet — reserve stock or link an already-posted invoice.</span>}
                  </div>
                  {quote && (
                    <div className="order-quote">
                      <div className="order-quote-row"><span>Invoice total (incl. GST{quote.totals.discountPaise ? ', after discount' : ''})</span><strong>{formatMoney(quote.totals.totalPaise)}</strong></div>
                      <div className="order-quote-row"><span>Deposit applied to this invoice</span><strong>{formatMoney(depositPreview)}</strong></div>
                      <div className="order-quote-row order-quote-total"><span>Collect at the counter</span><strong>{formatMoney(quote.totals.totalPaise - depositPreview)}</strong></div>
                      {!quote.rx.ok && quote.rx.error && <Alert tone="warning" title={`Prescription gate: ${quote.rx.error.code}`}>{quote.rx.error.message}</Alert>}
                      <div className="order-deposit-grid">
                        <SelectField label="Counter tender" name="orderTenderMode" value={tenderMode} onChange={setTenderMode} options={[{ value: 'cash', label: 'Cash' }, { value: 'upi', label: 'UPI' }, { value: 'card', label: 'Card' }]} />
                        <Field label="Collect now (₹)" name="orderTenderAmount" value={tenderAmount} onChange={setTenderAmount} inputMode="decimal" hint="Equals invoice total minus the deposit applied." />
                        <Field label="Payment reference (optional)" name="orderTenderRef" value={tenderRef} onChange={setTenderRef} placeholder="UPI / card reference" />
                        <button type="button" className="btn btn-primary btn-sm" onClick={billAndComplete} disabled={busy || (order.rxRequired && !order.rxOk)}>
                          <Icon name="check" size={14} /> Bill &amp; complete
                        </button>
                      </div>
                    </div>
                  )}
                  <div className="order-action-strip" style={{ marginTop: 10 }}>
                    <input className="order-input" aria-label="Posted invoice ID to link" placeholder="Already billed? Paste posted invoice ID" value={linkSaleId} onChange={(e) => setLinkSaleId(e.target.value)} />
                    <button type="button" className="btn btn-secondary btn-sm" onClick={linkSale} disabled={busy || !linkSaleId.trim()}>
                      <Icon name="invoices" size={14} /> Link posted invoice
                    </button>
                  </div>
                </div>
              )}

              {order.sales.length > 0 && (
                <div className="order-subpanel">
                  <div className="panel-heading">
                    <div>
                      <span className="eyebrow">Linked invoices</span>
                      <h3>Invoices for this order</h3>
                    </div>
                  </div>
                  <div className="table-wrap">
                    <table className="data-table ops-table">
                      <caption className="sr-only">Linked invoices</caption>
                      <thead><tr><th>Invoice</th><th>Date</th><th>Total</th><th>Status</th><th>Linked</th></tr></thead>
                      <tbody>
                        {order.sales.map((s) => (
                          <tr key={s.linkId}>
                            <td><strong>{s.invoiceNo}</strong></td>
                            <td>{formatBusinessDate(s.businessDate)}</td>
                            <td>{formatMoney(s.totalPaise)}</td>
                            <td><StatusPill tone={s.status === 'posted' ? 'good' : 'neutral'}>{s.status}</StatusPill></td>
                            <td>{formatDateTime(s.linkedAt)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              <div className="order-subpanel">
                <div className="panel-heading">
                  <div>
                    <span className="eyebrow">History</span>
                    <h3>Order timeline</h3>
                  </div>
                </div>
                <ol className="order-events">
                  {order.events.map((e) => (
                    <li key={e.id}>
                      <strong>{eventLabel(e.action)}</strong> <span className="muted">· {formatDateTime(e.createdAt)}{e.actorName ? ` · ${e.actorName}` : ''}</span>
                      {e.note ? <div className="cell-sub">{e.note}</div> : null}
                    </li>
                  ))}
                </ol>
              </div>
            </>
          )}
        </section>
      )}
    </div>
  )
}
