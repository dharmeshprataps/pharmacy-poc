import { useMemo, useState } from 'react'
import { api, errorMessage, formatBusinessDate, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import { ErrorPanel, formatMoney, formatNumber, formatQty, LoadingPanel, OpTabs, OpsEmpty, ReadOnlyNote, ResultMeta, SearchForm, SelectField, TextAreaField, useApi } from '../components/Ops'

interface ProductOption {
  id: string
  name: string
  skuCode: string
  strength: string | null
  packLabel: string
  baseUnitLabel: string
}

interface ShortageView {
  id: string
  productId: string
  productName: string
  skuCode: string
  baseUnitLabel: string
  qtyBase: number
  reason: string | null
  source: string
  customerRequestId: string | null
  customerRequestStatus: string | null
  customerName: string | null
  customerPhone: string | null
  status: string
  notes: string | null
  createdBy: string
  createdAt: string
}

interface ShortageSummaryRow {
  productId: string
  productName: string
  skuCode: string
  baseUnitLabel: string
  qtyBase: number
  openQty: number
  orderedQty: number
  fulfilledQty: number
  cancelledQty: number
  activeQty: number
  requestCount: number
  sources: Array<{ id: string; qtyBase: number; status: string; source: string; reason: string | null; customerRequestId: string | null; createdAt: string }>
}

interface ShortageListResponse {
  items: ShortageView[]
  total: number
  summary: ShortageSummaryRow[]
}

interface ReorderProposal {
  productId: string
  skuCode: string
  productName: string
  brand: string | null
  baseUnitLabel: string
  packSizeBase: number
  purchaseUnitCode: string
  supplierName: string | null
  supplierActive: boolean | null
  minStockBase: number
  policyTargetStockBase: number
  netDemandBase: number
  leadTimeDays: number
  reorderPoint: number
  target: number
  onHand: number
  reserved: number
  inbound: number
  position: number
  recommendedBase: number
  recommendedWithShortageBase: number
  shortageQty: number
  lastUnitCostPaise: number
  estimatedCostPaise: number
  action: 'order' | 'review' | 'ok'
  reasons: string[]
}

interface ReorderProposalResponse {
  generatedAt: string
  businessDate: string
  windowDays: number
  windowStart: string
  formula: Record<string, string>
  total: number
  count: number
  items: ReorderProposal[]
  totals: { orderItems: number; reviewItems: number; okItems: number; estimatedCostPaise: number; recommendedBase: number }
}

interface PurchaseOrderLineView {
  id: string
  productName: string
  skuCode: string
  baseUnitLabel: string
  qtyBase: number
  unitCode: string
  qtyUnits: number
  unitCostPaise: number
  expectedTotalPaise: number
  receivedBaseQty: number
  pendingBaseQty: number
  notes: string | null
}

interface PurchaseOrderView {
  id: string
  orderNo: string
  supplierId: string
  supplierName: string | null
  status: string
  orderDate: string
  expectedDate: string | null
  notes: string | null
  createdBy: string
  placedAt: string | null
  cancelledAt: string | null
  cancelReason: string | null
  lines: PurchaseOrderLineView[]
  totals: { lineCount: number; totalQtyBase: number; receivedQtyBase: number; pendingQtyBase: number; expectedTotalPaise: number }
}

const SHORTAGE_STATUS_LABELS: Record<string, string> = { open: 'Open', ordered: 'Ordered', fulfilled: 'Fulfilled', cancelled: 'Cancelled' }
const SOURCE_LABELS: Record<string, string> = { manual: 'Manual', lookup: 'Lookup', low_stock: 'Low stock' }
const SHORTAGE_REASON_LABELS: Record<string, string> = { customer_request: 'Customer request', low_stock: 'Low stock', manual: 'Manual' }

function shortageReasonLabel(reason: string | null): string {
  if (!reason) return '—'
  return SHORTAGE_REASON_LABELS[reason] ?? reason
}
const PO_STATUS_LABELS: Record<string, string> = { draft: 'Draft', placed: 'Placed', partial: 'Partially received', received: 'Received', cancelled: 'Cancelled' }
const REASON_LABELS: Record<string, string> = {
  below_reorder_point: 'Below reorder point',
  below_target: 'Below target',
  at_or_above_target: 'At or above target',
  open_shortage_demand: 'Open shortage demand',
  ordered_shortage_inbound: 'Ordered shortage inbound',
  pack_multiple_rounding: 'Rounded to pack multiple',
  shortage_not_added_to_recommendation: 'Shortage not added to recommendation',
}

function shortageTone(status: string): 'warn' | 'info' | 'good' | 'neutral' {
  if (status === 'open') return 'warn'
  if (status === 'ordered') return 'info'
  if (status === 'fulfilled') return 'good'
  return 'neutral'
}

function poTone(status: string): 'neutral' | 'info' | 'warn' | 'good' | 'bad' {
  if (status === 'placed') return 'info'
  if (status === 'partial') return 'warn'
  if (status === 'received') return 'good'
  if (status === 'cancelled') return 'bad'
  return 'neutral'
}

function proposalTone(action: ReorderProposal['action']): 'warn' | 'info' | 'good' {
  if (action === 'order') return 'warn'
  if (action === 'review') return 'info'
  return 'good'
}

const PROPOSAL_ACTION_LABELS: Record<ReorderProposal['action'], string> = { order: 'Order', review: 'Review', ok: 'Covered' }

const EMPTY_SHORTAGE = { productId: '', qtyBase: '1', reason: '' }

export default function ReorderPage({ user }: { user: User }) {
  const permissions = user.permissions
  const canShortages = ['shortage.manage', 'reorder.manage', 'inventory.read', 'report.inventory'].some((permission) => permissions.includes(permission))
  const canProposals = ['reorder.manage', 'report.inventory'].some((permission) => permissions.includes(permission))
  const canPurchaseOrders = ['purchase_order.manage', 'purchase.read', 'report.inventory', 'report.financial'].some((permission) => permissions.includes(permission))
  const canManageShortage = permissions.includes('shortage.manage')

  const tabs = useMemo(() => {
    const list: Array<{ id: string; label: string; icon: 'reorder' | 'inventory' | 'receiving' }> = []
    if (canShortages) list.push({ id: 'shortages', label: 'Shortage book', icon: 'reorder' })
    if (canProposals) list.push({ id: 'proposals', label: 'Reorder proposals', icon: 'inventory' })
    if (canPurchaseOrders) list.push({ id: 'purchase-orders', label: 'Purchase orders', icon: 'receiving' })
    return list
  }, [canShortages, canProposals, canPurchaseOrders])

  const [activeTab, setActiveTab] = useState<string>(() => {
    try {
      const raw = new URLSearchParams(window.location.search).get('tab')
      return tabs.find((tab) => tab.id === raw)?.id ?? tabs[0]?.id ?? 'shortages'
    } catch {
      return tabs[0]?.id ?? 'shortages'
    }
  })
  const [notice, setNotice] = useState('')
  const [showShortageForm, setShowShortageForm] = useState(false)
  const [shortageForm, setShortageForm] = useState(EMPTY_SHORTAGE)
  const [shortageErrors, setShortageErrors] = useState<Record<string, string>>({})
  const [shortageSubmitting, setShortageSubmitting] = useState(false)
  const [shortageSubmitError, setShortageSubmitError] = useState('')

  const [proposalSearchInput, setProposalSearchInput] = useState('')
  const [proposalSearch, setProposalSearch] = useState('')
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null)

  const shortages = useApi<ShortageListResponse>(activeTab === 'shortages' && canShortages ? '/shortages?limit=200' : null)
  const proposalsPath = useMemo(() => {
    const params = new URLSearchParams({ limit: '100' })
    if (proposalSearch.trim()) params.set('search', proposalSearch.trim())
    return `/reorder/proposals?${params.toString()}`
  }, [proposalSearch])
  const proposals = useApi<ReorderProposalResponse>(activeTab === 'proposals' && canProposals ? proposalsPath : null)
  const purchaseOrders = useApi<{ items: PurchaseOrderView[]; total: number }>(activeTab === 'purchase-orders' && canPurchaseOrders ? '/purchase-orders?limit=100' : null)
  const purchaseOrderDetail = useApi<PurchaseOrderView>(activeTab === 'purchase-orders' && selectedOrderId ? `/purchase-orders/${encodeURIComponent(selectedOrderId)}` : null)
  const productOptions = useApi<{ items: ProductOption[] }>(canManageShortage ? '/products?status=active&limit=100' : null)

  const switchTab = (id: string) => {
    setActiveTab(id)
    setNotice('')
    setShowShortageForm(false)
    setShortageSubmitError('')
    setSelectedOrderId(null)
  }

  const shortageUpdate = (key: keyof typeof EMPTY_SHORTAGE) => (value: string) => {
    setShortageForm((prev) => ({ ...prev, [key]: value }))
    setShortageErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const submitShortage = async (event: React.FormEvent) => {
    event.preventDefault()
    setShortageSubmitError('')
    setNotice('')
    const errors: Record<string, string> = {}
    if (!shortageForm.productId) errors.productId = 'Choose the medicine that is short.'
    const qty = Number(shortageForm.qtyBase)
    if (!Number.isInteger(qty) || qty <= 0) errors.qtyBase = 'Shortage quantity must be a positive whole number of base units.'
    if (shortageForm.reason.trim().length > 300) errors.reason = 'Reason must be at most 300 characters.'
    setShortageErrors(errors)
    if (Object.keys(errors).length > 0) return
    setShortageSubmitting(true)
    try {
      const created = await api<ShortageView>('/shortages', {
        method: 'POST',
        body: { productId: shortageForm.productId, qtyBase: qty, reason: shortageForm.reason.trim() || null, source: 'manual' },
      })
      setNotice(`Shortage of ${formatQty(created.qtyBase, created.baseUnitLabel)} for “${created.productName}” added to the book.`)
      setShortageForm(EMPTY_SHORTAGE)
      setShowShortageForm(false)
      shortages.reload()
    } catch (error) {
      setShortageSubmitError(errorMessage(error))
    } finally {
      setShortageSubmitting(false)
    }
  }

  const shortageData = shortages.data
  const shortageItems = shortageData?.items ?? []
  const shortageSummary = shortageData?.summary ?? []
  const openEntries = shortageItems.filter((item) => item.status === 'open')
  const openQty = shortageSummary.reduce((sum, row) => sum + row.openQty, 0)
  const openProducts = shortageSummary.filter((row) => row.activeQty > 0).length

  const proposalData = proposals.data
  const proposalItems = proposalData?.items ?? []

  const poData = purchaseOrders.data
  const poItems = poData?.items ?? []

  const headerAction =
    activeTab === 'shortages' ? (
      canManageShortage ? (
        <button type="button" className="btn btn-primary" onClick={() => setShowShortageForm((open) => !open)}>
          <Icon name={showShortageForm ? 'close' : 'plus'} size={17} /> {showShortageForm ? 'Close form' : 'Add shortage'}
        </button>
      ) : (
        <StatusPill tone="neutral">Read-only for your role</StatusPill>
      )
    ) : (
      <StatusPill tone="neutral">Read-only view</StatusPill>
    )

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="ORD-01 – ORD-04"
        title="Short book & purchase orders"
        description="Capture unmet demand, see the arithmetic behind every reorder proposal, and read supplier purchase orders — all from the local operations ledger."
        actions={headerAction}
      />

      {notice && (
        <Alert tone="success" title="Shortage book updated" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}

      <OpTabs tabs={tabs} active={activeTab} onChange={switchTab} label="Short book and purchase orders" panelId="reorder-panel" />

      {tabs.length < 3 && (
        <Alert tone="info" title="Limited view for your role">
          {tabs.length === 1
            ? 'Your role can work the shortage book. Reorder proposals and purchase orders need reorder or purchasing access.'
            : 'Some reorder views are not available for your role. Ask the store owner if you need access.'}
        </Alert>
      )}

      <div id="reorder-panel" role="tabpanel" aria-labelledby={`reorder-panel-tab-${activeTab}`}>
        {activeTab === 'shortages' && canShortages && (
          <>
            {showShortageForm && canManageShortage && (
              <section className="panel ops-panel" aria-label="Add shortage">
                <div className="panel-heading">
                  <div>
                    <span className="eyebrow">Unmet demand</span>
                    <h3>Add a shortage entry</h3>
                  </div>
                  <button type="button" className="icon-button" onClick={() => setShowShortageForm(false)} aria-label="Close add shortage form">
                    <Icon name="close" size={18} />
                  </button>
                </div>
                <p className="panel-sub">A shortage records demand that could not be met from saleable stock. It is shown separately from reorder recommendations and never silently added to them.</p>
                {shortageSubmitError && (
                  <Alert tone="error" title="The shortage entry was not added">
                    {shortageSubmitError}
                  </Alert>
                )}
                <form className="inline-create-form" onSubmit={submitShortage} noValidate>
                  <div className="form-grid">
                    <SelectField
                      label="Medicine"
                      name="shortageProduct"
                      value={shortageForm.productId}
                      onChange={shortageUpdate('productId')}
                      required
                      autoFocus
                      error={shortageErrors.productId}
                      options={[
                        { value: '', label: productOptions.loading ? 'Loading medicines…' : 'Choose a medicine…' },
                        ...(productOptions.data?.items ?? []).map((product) => ({ value: product.id, label: `${product.name} — ${product.skuCode}` })),
                      ]}
                      hint={productOptions.error ? `Medicines could not be loaded: ${productOptions.error}` : 'Only active medicines can be added.'}
                    />
                    <Field label="Shortage quantity (base units)" name="shortageQty" value={shortageForm.qtyBase} onChange={shortageUpdate('qtyBase')} required inputMode="numeric" error={shortageErrors.qtyBase} hint="Whole base units, for example 10 tablets." />
                    <Field label="Reason (optional)" name="shortageReason" value={shortageForm.reason} onChange={shortageUpdate('reason')} placeholder="e.g. Counter request — out of stock" error={shortageErrors.reason} className="field-span-2" />
                  </div>
                  <div className="form-actions">
                    <button type="button" className="btn btn-ghost" onClick={() => setShowShortageForm(false)} disabled={shortageSubmitting}>
                      Cancel
                    </button>
                    <button type="submit" className="btn btn-primary" disabled={shortageSubmitting}>
                      {shortageSubmitting ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="plus" size={16} />}
                      {shortageSubmitting ? 'Adding shortage…' : 'Add to shortage book'}
                    </button>
                  </div>
                </form>
              </section>
            )}

            <section className="panel ops-panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Shortage book · grouped by medicine</span>
                  <h3>What customers are waiting for</h3>
                </div>
                {shortageData && <span className="panel-count">{formatNumber(shortageData.total)} entr{shortageData.total === 1 ? 'y' : 'ies'}</span>}
              </div>

              {shortageData && (
                <div className="ops-summary-strip" aria-label="Shortage summary">
                  <div><span>Open entries</span><strong>{formatNumber(openEntries.length)}</strong></div>
                  <div><span>Open quantity</span><strong>{formatNumber(openQty)} base units</strong></div>
                  <div><span>Medicines with active demand</span><strong>{formatNumber(openProducts)}</strong></div>
                  <div><span>Sources retained</span><strong>{formatNumber(shortageData.total)}</strong></div>
                </div>
              )}

              {shortages.error && !shortageData && <ErrorPanel message={shortages.error} onRetry={shortages.reload} />}
              {shortages.loading && !shortageData && <LoadingPanel label="Loading the shortage book…" />}
              {shortageData && shortages.error && <Alert tone="warning" title="The shortage book could not be refreshed">{shortages.error}</Alert>}

              {shortageData && shortageItems.length === 0 && (
                <OpsEmpty icon="reorder" title="The shortage book is empty.">
                  {canManageShortage ? 'Use “Add shortage” when a customer asks for a medicine you cannot supply, or record a customer request with “add to shortage book” ticked.' : 'Shortages recorded at the counter will appear here.'}
                </OpsEmpty>
              )}

              {shortageData && shortageSummary.length > 0 && (
                <>
                  <div className="table-wrap">
                    <table className="data-table ops-table">
                      <caption className="sr-only">Shortage demand grouped by medicine</caption>
                      <thead>
                        <tr>
                          <th>Medicine</th>
                          <th>Open</th>
                          <th>Ordered</th>
                          <th>Fulfilled</th>
                          <th>Requests</th>
                          <th>Open reasons</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shortageSummary.map((row) => {
                          const reasons = Array.from(new Set(row.sources.filter((source) => source.status === 'open' && source.reason).map((source) => source.reason as string)))
                          return (
                            <tr key={row.productId}>
                              <td>
                                <strong>{row.productName}</strong>
                                <span className="cell-sub"><code className="ops-code">{row.skuCode}</code></span>
                              </td>
                              <td><strong>{formatQty(row.openQty, row.baseUnitLabel)}</strong></td>
                              <td>{formatNumber(row.orderedQty)}</td>
                              <td>{formatNumber(row.fulfilledQty)}</td>
                              <td>{formatNumber(row.requestCount)}</td>
                              <td>{reasons.length > 0 ? reasons.map(shortageReasonLabel).join(' · ') : '—'}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>

                  <h4 className="ops-subhead ops-subhead-spaced">Every shortage entry</h4>
                  <div className="table-wrap">
                    <table className="data-table ops-table">
                      <caption className="sr-only">Shortage entries</caption>
                      <thead>
                        <tr>
                          <th>Medicine</th>
                          <th>Quantity</th>
                          <th>Reason</th>
                          <th>Source</th>
                          <th>Customer</th>
                          <th>Status</th>
                          <th>Logged</th>
                        </tr>
                      </thead>
                      <tbody>
                        {shortageItems.map((entry) => (
                          <tr key={entry.id}>
                            <td>
                              <strong>{entry.productName}</strong>
                              <span className="cell-sub"><code className="ops-code">{entry.skuCode}</code></span>
                            </td>
                            <td>{formatQty(entry.qtyBase, entry.baseUnitLabel)}</td>
                            <td>{shortageReasonLabel(entry.reason)}{entry.notes && <span className="cell-sub">{entry.notes}</span>}</td>
                            <td>{SOURCE_LABELS[entry.source] ?? entry.source}</td>
                            <td>
                              {entry.customerName ?? (entry.customerRequestId ? 'Linked request' : '—')}
                              {entry.customerRequestStatus && <span className="cell-sub">request {entry.customerRequestStatus.replace('_', ' ')}</span>}
                            </td>
                            <td><StatusPill tone={shortageTone(entry.status)}>{SHORTAGE_STATUS_LABELS[entry.status] ?? entry.status}</StatusPill></td>
                            <td>{formatBusinessDate(entry.createdAt.slice(0, 10))}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </section>
          </>
        )}

        {activeTab === 'proposals' && canProposals && (
          <section className="panel ops-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">ORD-02 · reorder proposals</span>
                <h3>Transparent replenishment proposals</h3>
              </div>
              {proposalData && <span className="panel-count">last {proposalData.windowDays} days · {formatBusinessDate(proposalData.windowStart)} → {formatBusinessDate(proposalData.businessDate)}</span>}
            </div>
            <p className="panel-sub">Proposals compare eligible saleable stock plus confirmed inbound with demand over the last {proposalData?.windowDays ?? 30} days, lead time, safety stock and the policy target. Open shortages are shown separately, never folded in silently.</p>

            <div className="ops-toolbar">
              <SearchForm
                label="Search reorder proposals"
                value={proposalSearchInput}
                onChange={setProposalSearchInput}
                onSubmit={() => setProposalSearch(proposalSearchInput)}
                onClear={() => {
                  setProposalSearchInput('')
                  setProposalSearch('')
                }}
                placeholder="Medicine or SKU…" autoFocus />
            </div>

            {proposalData && (
              <div className="ops-summary-strip" aria-label="Reorder proposal summary">
                <div><span>Order now</span><strong>{formatNumber(proposalData.totals.orderItems)}</strong></div>
                <div><span>Review</span><strong>{formatNumber(proposalData.totals.reviewItems)}</strong></div>
                <div><span>Covered</span><strong>{formatNumber(proposalData.totals.okItems)}</strong></div>
                <div><span>Estimated order cost</span><strong>{formatMoney(proposalData.totals.estimatedCostPaise)}</strong></div>
              </div>
            )}

            {proposals.error && !proposalData && <ErrorPanel message={proposals.error} onRetry={proposals.reload} />}
            {proposals.loading && !proposalData && <LoadingPanel label="Calculating reorder proposals…" />}
            {proposalData && proposals.error && <Alert tone="warning" title="Reorder proposals could not be refreshed">{proposals.error}</Alert>}

            {proposalData && (
              <ResultMeta>
                Showing {formatNumber(proposalItems.length)} of {formatNumber(proposalData.total)} active medicine{proposalData.total === 1 ? '' : 's'}
                {proposalSearch.trim() ? ` matching “${proposalSearch.trim()}”` : ''}.
              </ResultMeta>
            )}

            {proposalData && proposalItems.length === 0 && (
              <OpsEmpty icon="inventory" title={proposalSearch.trim() ? 'No proposals match this search.' : 'No reorder proposals are being generated yet.'}>
                {proposalSearch.trim() ? 'Try a different medicine name or SKU.' : 'Proposals are generated for active medicines that have a stock policy.'}
                {proposalSearch.trim() && (
                  <span className="ops-empty-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setProposalSearchInput('')
                        setProposalSearch('')
                      }}
                    >
                      Clear search
                    </button>
                  </span>
                )}
              </OpsEmpty>
            )}

            {proposalData && proposalItems.length > 0 && (
              <div className="table-wrap">
                <table className="data-table ops-table">
                  <caption className="sr-only">Reorder proposals</caption>
                  <thead>
                    <tr>
                      <th>Medicine</th>
                      <th>On hand</th>
                      <th>Inbound</th>
                      <th>Position</th>
                      <th>Target</th>
                      <th>Recommended</th>
                      <th>Open shortage</th>
                      <th>Action</th>
                      <th>Est. cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {proposalItems.map((item) => (
                      <tr key={item.productId}>
                        <td>
                          <strong>{item.productName}</strong>
                          <span className="cell-sub">
                            <code className="ops-code">{item.skuCode}</code> · {item.supplierName ?? 'No default supplier'}
                          </span>
                        </td>
                        <td>{formatQty(item.onHand, item.baseUnitLabel)}</td>
                        <td>{formatQty(item.inbound, item.baseUnitLabel)}</td>
                        <td>
                          <strong>{formatQty(item.position, item.baseUnitLabel)}</strong>
                          <span className="cell-sub">reorder point {formatNumber(item.reorderPoint)}</span>
                        </td>
                        <td>{formatQty(item.target, item.baseUnitLabel)}</td>
                        <td>
                          <strong>{formatQty(item.recommendedBase, item.baseUnitLabel)}</strong>
                          {item.recommendedWithShortageBase > item.recommendedBase && <span className="cell-sub">with open shortage: {formatNumber(item.recommendedWithShortageBase)}</span>}
                          <span className="cell-sub">pack multiple {formatNumber(item.packSizeBase)}</span>
                        </td>
                        <td>{item.shortageQty > 0 ? formatQty(item.shortageQty, item.baseUnitLabel) : '—'}</td>
                        <td>
                          <StatusPill tone={proposalTone(item.action)}>{PROPOSAL_ACTION_LABELS[item.action]}</StatusPill>
                          {item.reasons.length > 0 && <span className="cell-sub">{item.reasons.map((reason) => REASON_LABELS[reason] ?? reason).join(' · ')}</span>}
                        </td>
                        <td>{formatMoney(item.estimatedCostPaise)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {proposalData && (
              <details className="ops-formula">
                <summary>How these proposals are calculated</summary>
                <dl>
                  {Object.entries(proposalData.formula).map(([key, value]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
                </dl>
                <p className="ops-formula-foot">Generated at {formatBusinessDate(proposalData.businessDate)} from committed sales, saleable ledger balances, open shortages and placed purchase orders. No values are estimated client-side.</p>
              </details>
            )}
          </section>
        )}

        {activeTab === 'purchase-orders' && canPurchaseOrders && (
          <>
            {selectedOrderId && (
              <section className="panel ops-panel ops-detail" aria-label="Purchase order detail">
                <div className="panel-heading">
                  <div>
                    <span className="eyebrow">Purchase order</span>
                    <h3>{purchaseOrderDetail.data ? purchaseOrderDetail.data.orderNo : 'Loading purchase order…'}</h3>
                  </div>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedOrderId(null)}>
                    <Icon name="close" size={15} /> Close order
                  </button>
                </div>
                {purchaseOrderDetail.error && !purchaseOrderDetail.data && <ErrorPanel message={purchaseOrderDetail.error} onRetry={purchaseOrderDetail.reload} />}
                {purchaseOrderDetail.loading && !purchaseOrderDetail.data && <LoadingPanel label="Loading the purchase order…" />}
                {purchaseOrderDetail.data && (
                  <>
                    <div className="ops-fact-grid">
                      <div><span>Supplier</span><strong>{purchaseOrderDetail.data.supplierName ?? '—'}</strong></div>
                      <div><span>Status</span><StatusPill tone={poTone(purchaseOrderDetail.data.status)}>{PO_STATUS_LABELS[purchaseOrderDetail.data.status] ?? purchaseOrderDetail.data.status}</StatusPill></div>
                      <div><span>Order date</span><strong>{formatBusinessDate(purchaseOrderDetail.data.orderDate)}</strong></div>
                      <div><span>Expected date</span><strong>{purchaseOrderDetail.data.expectedDate ? formatBusinessDate(purchaseOrderDetail.data.expectedDate) : 'Not set'}</strong></div>
                      <div><span>Placed</span><strong>{purchaseOrderDetail.data.placedAt ? formatBusinessDate(purchaseOrderDetail.data.placedAt.slice(0, 10)) : 'Not placed yet'}</strong></div>
                      <div><span>Expected value</span><strong>{formatMoney(purchaseOrderDetail.data.totals.expectedTotalPaise)}</strong></div>
                    </div>
                    {purchaseOrderDetail.data.notes && <p className="ops-note-text">{purchaseOrderDetail.data.notes}</p>}
                    {purchaseOrderDetail.data.cancelReason && <Alert tone="warning" title="Cancellation reason">{purchaseOrderDetail.data.cancelReason}</Alert>}
                    <div className="table-wrap">
                      <table className="data-table ops-table">
                        <caption className="sr-only">Order lines for {purchaseOrderDetail.data.orderNo}</caption>
                        <thead>
                          <tr>
                            <th>Medicine</th>
                            <th>Ordered</th>
                            <th>Unit cost</th>
                            <th>Expected total</th>
                            <th>Received</th>
                            <th>Pending</th>
                          </tr>
                        </thead>
                        <tbody>
                          {purchaseOrderDetail.data.lines.map((line) => (
                            <tr key={line.id}>
                              <td>
                                <strong>{line.productName}</strong>
                                <span className="cell-sub"><code className="ops-code">{line.skuCode}</code></span>
                              </td>
                              <td>
                                {formatQty(line.qtyBase, line.baseUnitLabel)}
                                <span className="cell-sub">{formatNumber(line.qtyUnits)} × {line.unitCode}</span>
                              </td>
                              <td>{formatMoney(line.unitCostPaise)}</td>
                              <td>{formatMoney(line.expectedTotalPaise)}</td>
                              <td>{formatNumber(line.receivedBaseQty)}</td>
                              <td>{formatNumber(line.pendingBaseQty)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="ops-summary-strip ops-summary-strip-tight" aria-label="Purchase order totals">
                      <div><span>Lines</span><strong>{formatNumber(purchaseOrderDetail.data.totals.lineCount)}</strong></div>
                      <div><span>Ordered quantity</span><strong>{formatNumber(purchaseOrderDetail.data.totals.totalQtyBase)} base units</strong></div>
                      <div><span>Received</span><strong>{formatNumber(purchaseOrderDetail.data.totals.receivedQtyBase)}</strong></div>
                      <div><span>Pending</span><strong>{formatNumber(purchaseOrderDetail.data.totals.pendingQtyBase)}</strong></div>
                    </div>
                  </>
                )}
              </section>
            )}

            <section className="panel ops-panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">ORD-03 / ORD-04 · purchasing</span>
                  <h3>Purchase orders</h3>
                </div>
                {poData && <span className="panel-count">{formatNumber(poData.total)} order{poData.total === 1 ? '' : 's'}</span>}
              </div>
              <ReadOnlyNote>Purchase orders are shown read-only in this slice. Creating, editing and placing orders stays in the purchasing workflow.</ReadOnlyNote>

              {purchaseOrders.error && !poData && <ErrorPanel message={purchaseOrders.error} onRetry={purchaseOrders.reload} />}
              {purchaseOrders.loading && !poData && <LoadingPanel label="Loading purchase orders…" />}
              {poData && purchaseOrders.error && <Alert tone="warning" title="Purchase orders could not be refreshed">{purchaseOrders.error}</Alert>}

              {poData && poItems.length === 0 && (
                <OpsEmpty icon="receiving" title="No purchase orders yet.">
                  Purchase orders raised from reorder proposals will appear here, with lines, expected dates and receipt progress.
                </OpsEmpty>
              )}

              {poData && poItems.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table ops-table">
                    <caption className="sr-only">Purchase orders</caption>
                    <thead>
                      <tr>
                        <th>Order</th>
                        <th>Supplier</th>
                        <th>Status</th>
                        <th>Order date</th>
                        <th>Expected</th>
                        <th>Lines</th>
                        <th>Pending</th>
                        <th>Expected value</th>
                        <th className="table-actions">Order</th>
                      </tr>
                    </thead>
                    <tbody>
                      {poItems.map((order) => (
                        <tr key={order.id}>
                          <td>
                            <strong>{order.orderNo}</strong>
                            {order.placedAt && <span className="cell-sub">placed {formatBusinessDate(order.placedAt.slice(0, 10))}</span>}
                          </td>
                          <td>{order.supplierName ?? '—'}</td>
                          <td><StatusPill tone={poTone(order.status)}>{PO_STATUS_LABELS[order.status] ?? order.status}</StatusPill></td>
                          <td>{formatBusinessDate(order.orderDate)}</td>
                          <td>{order.expectedDate ? formatBusinessDate(order.expectedDate) : '—'}</td>
                          <td>{formatNumber(order.totals.lineCount)}</td>
                          <td>{formatNumber(order.totals.pendingQtyBase)}</td>
                          <td>{formatMoney(order.totals.expectedTotalPaise)}</td>
                          <td className="table-actions">
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedOrderId(order.id)} aria-label={`View purchase order ${order.orderNo}`}>
                              <Icon name="eye" size={15} /> View
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}

        {tabs.length === 0 && <OpsEmpty icon="lock" title="No reorder views are available for your role.">Ask the store owner if you need access to the shortage book or purchase orders.</OpsEmpty>}
      </div>
    </div>
  )
}
