import { useEffect, useMemo, useState } from 'react'
import { setQueryParams } from '../persist'
import { formatBusinessDate, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, PageHeader, StatusPill } from '../components/Ui'
import { ErrorPanel, formatMoney, formatNumber, formatQty, LoadingPanel, OpTabs, OpsEmpty, ReadOnlyNote, ResultMeta, useApi } from '../components/Ops'

interface ExpiryQueueItem {
  lotId: string
  productId: string
  productName: string
  skuCode: string
  batchNo: string
  expiryDate: string
  daysToExpiry: number
  bucket: 'expired' | '<=30' | '<=60' | '<=90' | '>90'
  saleableQty: number
  quarantinedQty: number
  qtyBase: number
  rack: string
  supplierId: string | null
  supplierName: string | null
  returnWindowDays: number | null
  returnTermsVerified: boolean
  returnDeadline: string | null
  daysToReturnDeadline: number | null
  termUnknown: boolean
  returnEligible: boolean
  deadlinePassed: boolean
  valuePaise: number
  recoverableValuePaise: number
  action: string
  reasons: string[]
}

interface ExpiryQueueResponse {
  businessDate: string
  generatedAt: string
  days: '30' | '60' | '90' | 'all'
  totals: { lotCount: number; qtyBase: number; valuePaise: number; recoverableValuePaise: number; termUnknownCount: number; expiredCount: number }
  buckets: Array<{ key: string; lotCount: number; qtyBase: number; valuePaise: number; recoverableValuePaise: number }>
  items: ExpiryQueueItem[]
}

interface SupplierReturnView {
  id: string
  returnNo: string
  supplierName: string | null
  productName: string
  skuCode: string
  batchNo: string
  expiryDate: string
  returnDeadline: string | null
  qtyBase: number
  expectedValuePaise: number
  reason: string
  status: 'draft' | 'dispatched' | 'partially_settled' | 'settled' | 'rejected' | 'cancelled'
  claimAgeDays: number | null
  createdAt: string
  reconciliation: { creditedPaise: number; outstandingClaimPaise: number; settledValuePaise: number; acceptedQty: number; pendingQty: number }
}

interface SupplierReturnListResponse {
  items: SupplierReturnView[]
  total: number
}

const DAY_WINDOWS: Array<{ id: ExpiryQueueResponse['days']; label: string }> = [
  { id: '30', label: '30 days' },
  { id: '60', label: '60 days' },
  { id: '90', label: '90 days' },
  { id: 'all', label: 'All lots' },
]

const BUCKET_LABELS: Record<string, string> = { expired: 'Expired', '<=30': '≤30 days', '<=60': '≤60 days', '<=90': '≤90 days', '>90': '>90 days' }
const ACTION_LABELS: Record<string, string> = {
  expired: 'Expired — act now',
  review_terms: 'Review supplier terms',
  return_urgent: 'Return urgent',
  return_due: 'Return due',
  deadline_passed: 'Return deadline passed',
}
const REASON_LABELS: Record<string, string> = {
  expired: 'Expired',
  return_terms_unverified: 'Return terms unverified',
  return_window_still_open: 'Return window still open',
  return_deadline_passed: 'Return deadline passed',
  inside_return_window: 'Inside return window',
  return_deadline_soon: 'Deadline within 7 days',
}
const RETURN_STATUS_LABELS: Record<string, string> = {
  draft: 'Draft',
  dispatched: 'Dispatched',
  partially_settled: 'Partially settled',
  settled: 'Settled',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
}
const RETURN_REASON_LABELS: Record<string, string> = { expiry: 'Expiry', damage: 'Damage', recall: 'Recall', other: 'Other' }

function actionTone(action: string): 'bad' | 'warn' | 'info' | 'neutral' {
  if (action === 'expired' || action === 'deadline_passed') return 'bad'
  if (action === 'return_urgent' || action === 'review_terms') return 'warn'
  if (action === 'return_due') return 'info'
  return 'neutral'
}

function returnTone(status: string): 'neutral' | 'info' | 'warn' | 'good' | 'bad' {
  if (status === 'dispatched') return 'info'
  if (status === 'partially_settled') return 'warn'
  if (status === 'settled') return 'good'
  if (status === 'rejected' || status === 'cancelled') return 'bad'
  return 'neutral'
}

function expiryDaysLabel(days: number): string {
  if (days < 0) return `Expired ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago`
  if (days === 0) return 'Expires today'
  return `in ${days} day${days === 1 ? '' : 's'}`
}

function expiryQuery(): { tab: 'queue' | 'returns'; days: ExpiryQueueResponse['days'] } {
  try {
    const params = new URLSearchParams(window.location.search)
    const rawDays = params.get('window') ?? params.get('days')
    const days = DAY_WINDOWS.find((item) => item.id === rawDays)?.id ?? '90'
    return { tab: params.get('tab') === 'returns' ? 'returns' : 'queue', days }
  } catch {
    return { tab: 'queue', days: '90' }
  }
}

export default function ExpiryPage({ user }: { user: User }) {
  const canManage = user.permissions.includes('expiry.manage')
  const initialQuery = useMemo(expiryQuery, [])
  const [activeTab, setActiveTab] = useState<'queue' | 'returns'>(initialQuery.tab)
  const [days, setDays] = useState<ExpiryQueueResponse['days']>(initialQuery.days)

  // SYS-02: the expiry window and active tab live in the URL, so a reload or a shared link
  // reopens the same expiry/report view.
  useEffect(() => {
    setQueryParams({ tab: activeTab === 'returns' ? 'returns' : null, window: String(days) === '90' ? null : String(days) })
  }, [activeTab, days])

  const queue = useApi<ExpiryQueueResponse>(`/expiry/queue?days=${days}`)
  const returns = useApi<SupplierReturnListResponse>(activeTab === 'returns' ? '/supplier-returns?limit=100' : null)

  const queueData = queue.data
  const returnData = returns.data
  const returnItems = returnData?.items ?? []

  const tabs = [
    { id: 'queue', label: 'Expiry queue', ...(queueData ? { count: queueData.totals.lotCount } : {}), icon: 'expiry' as const },
    { id: 'returns', label: 'Supplier returns & claims', ...(returnData ? { count: returnData.total } : {}), icon: 'suppliers' as const },
  ]

  const windowLabel = DAY_WINDOWS.find((item) => item.id === days)?.label ?? days

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="EXP-01 – EXP-04"
        title="Expiry & supplier returns"
        description="See value at risk before it is lost: the expiry action queue is calculated from lot expiry, supplier return terms and the store business date, with supplier return claims read from their own ledger."
        actions={<StatusPill tone="neutral">Read-only view</StatusPill>}
      />

      <OpTabs tabs={tabs} active={activeTab} onChange={(id) => setActiveTab(id === 'returns' ? 'returns' : 'queue')} label="Expiry queue and supplier returns" panelId="expiry-panel" />

      <div id="expiry-panel" role="tabpanel" aria-labelledby={`expiry-panel-tab-${activeTab}`}>
        {activeTab === 'queue' && (
          <>
            <section className="panel ops-panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Action queue</span>
                  <h3>Lots approaching expiry</h3>
                </div>
                {queueData && <span className="panel-count">business date {formatBusinessDate(queueData.businessDate)}</span>}
              </div>
              <p className="panel-sub">Choose how far ahead to look. Buckets use the store business date; return eligibility uses each supplier’s return window and whether its terms are verified.</p>

              <div className="ops-toolbar ops-toolbar-end">
                <div className="ops-chip-row" role="group" aria-label="Expiry window">
                  {DAY_WINDOWS.map((item) => (
                    <button key={item.id} type="button" className={`ops-chip ${days === item.id ? 'ops-chip-active' : ''}`} aria-pressed={days === item.id} onClick={() => setDays(item.id)}>
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              {queueData && (
                <div className="stat-grid">
                  <article className="stat-card">
                    <div className="stat-top">
                      <span className="stat-icon"><Icon name="expiry" size={20} /></span>
                      <span className={`stat-indicator ${queueData.totals.expiredCount > 0 ? 'stat-warn' : 'stat-neutral'}`} />
                    </div>
                    <div className="stat-label">Lots in window</div>
                    <div className="stat-value">{formatNumber(queueData.totals.lotCount)}</div>
                    <div className="stat-detail">{formatQty(queueData.totals.qtyBase, 'base unit')} · window {windowLabel.toLowerCase()}</div>
                  </article>
                  <article className="stat-card">
                    <div className="stat-top">
                      <span className="stat-icon"><Icon name="reports" size={20} /></span>
                      <span className="stat-indicator stat-warn" />
                    </div>
                    <div className="stat-label">Value at risk</div>
                    <div className="stat-value">{formatMoney(queueData.totals.valuePaise)}</div>
                    <div className="stat-detail">at landed cost, across every state in the queue</div>
                  </article>
                  <article className="stat-card">
                    <div className="stat-top">
                      <span className="stat-icon"><Icon name="shield" size={20} /></span>
                      <span className="stat-indicator stat-good" />
                    </div>
                    <div className="stat-label">Recoverable estimate</div>
                    <div className="stat-value">{formatMoney(queueData.totals.recoverableValuePaise)}</div>
                    <div className="stat-detail">value on lots inside the supplier return window</div>
                  </article>
                  <article className="stat-card">
                    <div className="stat-top">
                      <span className="stat-icon"><Icon name="alert" size={20} /></span>
                      <span className={`stat-indicator ${queueData.totals.expiredCount > 0 || queueData.totals.termUnknownCount > 0 ? 'stat-warn' : 'stat-neutral'}`} />
                    </div>
                    <div className="stat-label">Needs attention</div>
                    <div className="stat-value">{formatNumber(queueData.totals.expiredCount)} expired</div>
                    <div className="stat-detail">{formatNumber(queueData.totals.termUnknownCount)} {queueData.totals.termUnknownCount === 1 ? 'lot' : 'lots'} with unverified supplier return terms</div>
                  </article>
                </div>
              )}
            </section>

            {queueData && queueData.buckets.length > 0 && (
              <div className="ops-bucket-row" aria-label="Expiry buckets">
                {queueData.buckets.map((bucket) => (
                  <div key={bucket.key} className={`ops-bucket ops-bucket-${bucket.key === 'expired' ? 'bad' : bucket.key === '<=30' ? 'warn' : 'neutral'}`}>
                    <span>{BUCKET_LABELS[bucket.key] ?? bucket.key}</span>
                    <strong>{formatNumber(bucket.lotCount)} {bucket.lotCount === 1 ? 'lot' : 'lots'}</strong>
                    <em>{formatMoney(bucket.valuePaise)} at risk</em>
                  </div>
                ))}
              </div>
            )}

            <section className="panel ops-panel">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">EXP-01 · expiry action queue</span>
                  <h3>Lots to act on</h3>
                </div>
                {queueData && <span className="panel-count">{windowLabel} · {formatNumber(queueData.items.length)} shown</span>}
              </div>

              {queue.error && !queueData && <ErrorPanel message={queue.error} onRetry={queue.reload} />}
              {queue.loading && !queueData && <LoadingPanel label="Calculating the expiry queue…" />}
              {queueData && queue.error && <Alert tone="warning" title="The expiry queue could not be refreshed">{queue.error}</Alert>}

              {queueData && queueData.items.length === 0 && (
                <OpsEmpty icon="expiry" title="No lots fall in this expiry window.">
                  Nothing on hand expires within {windowLabel.toLowerCase()} of {formatBusinessDate(queueData.businessDate)}. Try “All lots” to see the full shelf life picture.
                  <span className="ops-empty-actions">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDays('all')}>
                      Show all lots
                    </button>
                  </span>
                </OpsEmpty>
              )}

              {queueData && queueData.items.length > 0 && (
                <>
                  <ResultMeta>
                    {formatNumber(queueData.items.length)} lot{queueData.items.length === 1 ? '' : 's'} in the {windowLabel.toLowerCase()} window, ordered by action priority and expiry. Days are counted from {formatBusinessDate(queueData.businessDate)}.
                  </ResultMeta>
                  <div className="table-wrap">
                    <table className="data-table ops-table">
                      <caption className="sr-only">Expiry action queue</caption>
                      <thead>
                        <tr>
                          <th>Medicine</th>
                          <th>Batch</th>
                          <th>Expiry</th>
                          <th>Action</th>
                          <th>Quantity</th>
                          <th>Rack</th>
                          <th>Supplier &amp; return window</th>
                          <th>Value</th>
                          <th>Recoverable</th>
                        </tr>
                      </thead>
                      <tbody>
                        {queueData.items.map((item) => (
                          <tr key={item.lotId}>
                            <td>
                              <strong>{item.productName}</strong>
                              <span className="cell-sub"><code className="ops-code">{item.skuCode}</code></span>
                            </td>
                            <td><code className="ops-code">{item.batchNo}</code></td>
                            <td>
                              {formatBusinessDate(item.expiryDate)}
                              <span className="cell-sub">
                                <StatusPill tone={item.daysToExpiry < 0 ? 'bad' : item.daysToExpiry <= 30 ? 'warn' : item.daysToExpiry <= 90 ? 'info' : 'neutral'}>{expiryDaysLabel(item.daysToExpiry)}</StatusPill>
                              </span>
                            </td>
                            <td>
                              <StatusPill tone={actionTone(item.action)}>{ACTION_LABELS[item.action] ?? item.action}</StatusPill>
                              <span className="cell-sub">{item.reasons.map((reason) => REASON_LABELS[reason] ?? reason).join(' · ')}</span>
                            </td>
                            <td>
                              {formatNumber(item.qtyBase)} base units
                              <span className="cell-sub">
                                {formatNumber(item.saleableQty)} saleable · {formatNumber(item.quarantinedQty)} quarantined
                              </span>
                            </td>
                            <td>{item.rack || 'Unassigned'}</td>
                            <td>
                              {item.supplierName ?? 'No supplier on lot'}
                              <span className="cell-sub">
                                {item.termUnknown
                                  ? 'Return terms unverified'
                                  : item.returnDeadline
                                    ? `Return by ${formatBusinessDate(item.returnDeadline)}${item.daysToReturnDeadline !== null ? ` · ${item.daysToReturnDeadline < 0 ? `${Math.abs(item.daysToReturnDeadline)}d past` : `in ${item.daysToReturnDeadline}d`}` : ''}`
                                    : 'No return deadline on terms'}
                              </span>
                            </td>
                            <td>{formatMoney(item.valuePaise)}</td>
                            <td>{formatMoney(item.recoverableValuePaise)}</td>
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

        {activeTab === 'returns' && (
          <section className="panel ops-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">EXP-02 – EXP-04 · supplier returns &amp; claims</span>
                <h3>Return and claim register</h3>
              </div>
              {returnData && <span className="panel-count">{formatNumber(returnData.total)} return{returnData.total === 1 ? '' : 's'}</span>}
            </div>
            <ReadOnlyNote>Supplier returns and claim events are shown read-only in this slice. Raising a return, dispatching it and recording supplier responses stays in the expiry/claims workflow.</ReadOnlyNote>

            {returns.error && !returnData && <ErrorPanel message={returns.error} onRetry={returns.reload} />}
            {returns.loading && !returnData && <LoadingPanel label="Loading supplier returns…" />}
            {returnData && returns.error && <Alert tone="warning" title="Supplier returns could not be refreshed">{returns.error}</Alert>}

            {returnData && returnItems.length === 0 && (
              <OpsEmpty icon="suppliers" title="No supplier returns yet.">
                Returns raised against expiring or damaged lots will appear here with their claim reconciliation, dispatch age and settlement status.
              </OpsEmpty>
            )}

            {returnData && returnItems.length > 0 && (
              <>
                <ResultMeta>
                  {formatNumber(returnItems.length)} of {formatNumber(returnData.total)} supplier returns, newest first. Outstanding claim is expected value less credits and write-offs recorded against the return.
                </ResultMeta>
                <div className="table-wrap">
                  <table className="data-table ops-table">
                    <caption className="sr-only">Supplier returns and claims</caption>
                    <thead>
                      <tr>
                        <th>Return</th>
                        <th>Supplier</th>
                        <th>Medicine / batch</th>
                        <th>Quantity</th>
                        <th>Expected value</th>
                        <th>Outstanding claim</th>
                        <th>Status</th>
                        <th>Claim age</th>
                      </tr>
                    </thead>
                    <tbody>
                      {returnItems.map((item) => (
                        <tr key={item.id}>
                          <td>
                            <strong>{item.returnNo}</strong>
                            <span className="cell-sub">{RETURN_REASON_LABELS[item.reason] ?? item.reason} · {formatBusinessDate(item.createdAt.slice(0, 10))}</span>
                          </td>
                          <td>
                            {item.supplierName ?? '—'}
                            <span className="cell-sub">{item.returnDeadline ? `Return by ${formatBusinessDate(item.returnDeadline)}` : 'No return deadline'}</span>
                          </td>
                          <td>
                            <strong>{item.productName}</strong>
                            <span className="cell-sub"><code className="ops-code">{item.batchNo}</code> · expires {formatBusinessDate(item.expiryDate)}</span>
                          </td>
                          <td>{formatQty(item.qtyBase, 'base unit')}</td>
                          <td>{formatMoney(item.expectedValuePaise)}</td>
                          <td>
                            <strong>{formatMoney(item.reconciliation.outstandingClaimPaise)}</strong>
                            <span className="cell-sub">credited {formatMoney(item.reconciliation.creditedPaise)} · settled {formatMoney(item.reconciliation.settledValuePaise)}</span>
                          </td>
                          <td><StatusPill tone={returnTone(item.status)}>{RETURN_STATUS_LABELS[item.status] ?? item.status}</StatusPill></td>
                          <td>{item.claimAgeDays === null ? 'Not dispatched' : `${formatNumber(item.claimAgeDays)} day${item.claimAgeDays === 1 ? '' : 's'}`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
