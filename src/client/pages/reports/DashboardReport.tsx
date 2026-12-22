import { formatBusinessDate, formatDateTime } from '../../api'
import { Alert, StatusPill } from '../../components/Ui'
import { Icon } from '../../components/Icons'
import { formatCount, formatPaise, formatQty, humanToken } from '../../format'
import { EmptyState, MetricCard, ReportError, ReportLoading, ReportNote, useReport } from './common'

interface DuesSnapshot {
  asOf: string
  totalPaise: number
  grossOutstandingPaise: number
  unappliedPaymentsPaise: number
  unappliedCreditsPaise: number
  partiesWithDues: number
  reconciles: boolean
}

interface ExpiryBucket {
  lots: number
  qtyBase: number
  valuePaise?: number
}

interface TenderMode {
  mode: string
  count: number
  totalPaise: number
  confirmedPaise: number
  pendingPaise: number
  failedPaise: number
  refundedPaise: number
}

interface DashboardData {
  date: string
  store: { name: string; gstin: string | null; gstMode: string; stateCode: string | null }
  generatedAt: string
  financialsRedacted: boolean
  redaction: { note: string; requiredPermission: string; omitted?: string[] }
  sales?: {
    count: number
    grossPaise: number
    discountPaise: number
    taxablePaise: number
    cgstPaise: number
    sgstPaise: number
    igstPaise: number
    taxPaise: number
    roundoffPaise: number
    totalPaise: number
    cogsPaise: number
  }
  grossSalesPaise?: number
  taxableSalesPaise?: number
  salesTaxPaise?: number
  salesTotalPaise?: number
  salesCogsPaise?: number
  collections: {
    totalPaise: number
    confirmedTenderCollectionsPaise: number
    customerPaymentsPaise: number
    customerPaymentCount: number
    confirmedCreditTendersPaise: number
    creditIsNotCollection: boolean
    scope: string
  }
  tenders: {
    byMode: TenderMode[]
    byStatus: Array<{ status: string; count: number; amountPaise: number }>
  }
  pendingDigital: {
    count: number
    amountPaise: number
    byMode: Array<{ mode: string; count: number; amountPaise: number }>
    failedDigitalPaise: number
    excludedFromCollections: boolean
    scope: string
  }
  dues?: { supplier: DuesSnapshot; customer: DuesSnapshot }
  supplierDues?: DuesSnapshot
  customerDues?: DuesSnapshot
  openShortages: { count: number; qtyBase: number; valuePaise?: number; valueRedacted?: boolean; scope: string }
  openShortageCount: number
  expiryActions: {
    asOf: string
    scope: string
    expired: ExpiryBucket
    expiringWithin30: ExpiryBucket
    expiringWithin60: ExpiryBucket
    expiringWithin90: ExpiryBucket
    returnable: ExpiryBucket
    returnWindowClosed: ExpiryBucket
    termsUnverified: ExpiryBucket
    saleableLots: ExpiryBucket
    definitions: Record<string, string>
  }
  openClaims: {
    count: number
    expectedValuePaise?: number
    valueRedacted?: boolean
    scope: string
    drillDown: string
    byStatus: Array<{ status: string; count: number; expectedValuePaise?: number; drillDown: string }>
  }
  openClaimCount: number
  openShift: {
    id: string
    openedBy: string
    openedAt: string
    openingCashPaise?: number
    expectedCashPaise?: number
    cashMovementsCount?: number
    cashDetailsRedacted?: boolean
    scope: string
  } | null
  drillDowns: Record<string, string>
  redactedFields: string[]
}

const DRILL_LABELS: Record<string, { label: string; detail: string }> = {
  collections: { label: 'Customer receipts', detail: 'Payments recorded against customer dues for this date' },
  pendingDigital: { label: 'Pending digital tenders', detail: 'Pending UPI/card tenders for this date' },
  openShortages: { label: 'Open shortage book', detail: 'Current open shortage requests' },
  expiry: { label: 'Expiry queue', detail: 'Current expiry and return-action queue' },
  openClaims: { label: 'Supplier claims', detail: 'Supplier returns in draft, dispatched or partially settled' },
  openShift: { label: 'Open shift summary', detail: 'Cash movements and tender totals of the open shift' },
  sales: { label: 'Sales summary', detail: 'Posted sales, tender mix and returns for this date' },
  salesRegister: { label: 'GST / tax register', detail: 'Sales, purchase and credit-note lines for this date' },
  supplierDues: { label: 'Supplier dues aging', detail: 'Bill-wise supplier payable as of this date' },
  customerDues: { label: 'Customer dues aging', detail: 'Bill-wise customer receivable as of this date' },
  audit: { label: 'Operator audit register', detail: 'Audit, reprint, void, shift and expense events for this date' },
}

const EXPIRY_ROWS: Array<{ key: keyof DashboardData['expiryActions']; label: string }> = [
  { key: 'expired', label: 'Already expired' },
  { key: 'expiringWithin30', label: 'Expiring within 30 days' },
  { key: 'expiringWithin60', label: 'Expiring within 60 days' },
  { key: 'expiringWithin90', label: 'Expiring within 90 days' },
  { key: 'returnable', label: 'Returnable to supplier' },
  { key: 'returnWindowClosed', label: 'Return window closed' },
  { key: 'termsUnverified', label: 'Return terms unverified' },
  { key: 'saleableLots', label: 'All saleable lots' },
]

function valueCell(bucket: ExpiryBucket): string {
  return bucket.valuePaise === undefined ? 'Hidden for your role' : formatPaise(bucket.valuePaise)
}

function DuesCard({ title, dues }: { title: string; dues: DuesSnapshot }) {
  return (
    <div className="rpt-dues-card">
      <div className="rpt-dues-head">
        <span className="eyebrow">{title}</span>
        <StatusPill tone={dues.reconciles ? 'good' : 'bad'}>{dues.reconciles ? 'Reconciles' : 'Check required'}</StatusPill>
      </div>
      <strong className="rpt-dues-total">{formatPaise(dues.totalPaise)}</strong>
      <dl className="fin-def-list">
        <div>
          <dt>Gross outstanding</dt>
          <dd>{formatPaise(dues.grossOutstandingPaise)}</dd>
        </div>
        <div>
          <dt>Unapplied payments</dt>
          <dd>{formatPaise(dues.unappliedPaymentsPaise)}</dd>
        </div>
        <div>
          <dt>Unapplied credits</dt>
          <dd>{formatPaise(dues.unappliedCreditsPaise)}</dd>
        </div>
        <div>
          <dt>Parties with dues</dt>
          <dd>{formatCount(dues.partiesWithDues)}</dd>
        </div>
      </dl>
      <span className="fin-muted fin-small">Snapshot as of {formatBusinessDate(dues.asOf)}</span>
    </div>
  )
}

export default function DashboardReport({
  date,
  refreshKey,
  navigate,
}: {
  date: string
  refreshKey: number
  navigate: (to: string) => void
}) {
  const { state, reload } = useReport<DashboardData>(date ? `/api/reports/dashboard?date=${encodeURIComponent(date)}` : null, refreshKey)

  if (state.status === 'loading' || state.status === 'idle') return <ReportLoading label="Loading the owner dashboard from committed records…" />
  if (state.status === 'error') return <ReportError title="The owner dashboard could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null

  const data = state.data
  const redacted = data.financialsRedacted
  const sales = data.sales
  const customerDues = data.dues?.customer ?? data.customerDues
  const supplierDues = data.dues?.supplier ?? data.supplierDues
  const grossProfit = sales ? sales.taxablePaise - sales.cogsPaise : null
  const drillDowns = Object.entries(data.drillDowns ?? {})
  const hasAnyDrilldown = drillDowns.length > 0

  return (
    <div className="rpt-report" data-testid="report-dashboard">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">RPT-01 · Owner dashboard</span>
          <h2>Today at the counter — {formatBusinessDate(data.date)}</h2>
          <p className="rpt-lede">
            One operational picture for {data.store.name}: sales and collections, digital pending, dues, expiry, claims and the open shift. Every figure is derived from committed records for the
            selected date; queues marked “current” are as of now.
          </p>
        </div>
        {redacted ? <StatusPill tone="info">Redacted view</StatusPill> : <StatusPill tone="good">Full financial view</StatusPill>}
      </div>

      {redacted && (
        <Alert tone="info" title="Financial figures are hidden for your role">
          <div data-testid="redaction-notice">
            <p>{data.redaction.note}</p>
            <p className="fin-small">
              The API omitted sales totals, dues, COGS, cost valuations and shift cash details entirely — they are not shown as zero. Full financial figures need the <code>{data.redaction.requiredPermission}</code>{' '}
              permission (owner or accountant). Safe operational counts, collections, tender status and expiry quantities remain visible below.
            </p>
          </div>
        </Alert>
      )}

      {sales ? (
        <div className="stat-grid rpt-metrics" aria-label="Sales and margin for the selected date">
          <MetricCard label="Sales billed (incl. GST)" value={formatPaise(sales.totalPaise)} detail={`${formatCount(sales.count)} posted bill${sales.count === 1 ? '' : 's'} · total incl. GST · not net of returns`} icon="reports" tone="good" />
          <MetricCard
            label="Taxable sales"
            value={formatPaise(sales.taxablePaise)}
            detail={`Gross ${formatPaise(sales.grossPaise)} · discounts ${formatPaise(sales.discountPaise)}`}
            icon="invoices"
          />
          <MetricCard
            label="GST collected"
            value={formatPaise(sales.taxPaise)}
            detail={`CGST ${formatPaise(sales.cgstPaise)} · SGST ${formatPaise(sales.sgstPaise)} · IGST ${formatPaise(sales.igstPaise)}`}
            icon="shield"
          />
          <MetricCard
            label="Gross profit (before expenses)"
            value={formatPaise(grossProfit)}
            detail={`COGS ${formatPaise(sales.cogsPaise)} · accrual basis, tax excluded`}
            icon="sparkle"
            tone={grossProfit !== null && grossProfit < 0 ? 'warn' : 'neutral'}
          />
        </div>
      ) : null}

      <div className="stat-grid rpt-metrics" aria-label="Collections, pending digital and action queues">
        <MetricCard
          label="Collections"
          value={formatPaise(data.collections.totalPaise)}
          detail={`Confirmed cash/UPI/card ${formatPaise(data.collections.confirmedTenderCollectionsPaise)} + customer receipts ${formatPaise(data.collections.customerPaymentsPaise)}. Credit tenders and pending digital excluded.`}
          icon="closing"
          tone="good"
        />
        <MetricCard
          label="Pending digital"
          value={formatPaise(data.pendingDigital.amountPaise)}
          detail={`${formatCount(data.pendingDigital.count)} UPI/card tender${data.pendingDigital.count === 1 ? '' : 's'} awaiting confirmation · not counted as cash or collections`}
          icon="clock"
          tone={data.pendingDigital.count > 0 ? 'warn' : 'neutral'}
        />
        {!redacted && customerDues && supplierDues ? (
          <>
            <MetricCard
              label="Customer dues"
              value={formatPaise(customerDues.totalPaise)}
              detail={`${formatCount(customerDues.partiesWithDues)} customer${customerDues.partiesWithDues === 1 ? '' : 's'} with dues · as of ${formatBusinessDate(customerDues.asOf)}`}
              icon="customers"
            />
            <MetricCard
              label="Supplier dues"
              value={formatPaise(supplierDues.totalPaise)}
              detail={`${formatCount(supplierDues.partiesWithDues)} supplier${supplierDues.partiesWithDues === 1 ? '' : 's'} with dues · as of ${formatBusinessDate(supplierDues.asOf)}`}
              icon="suppliers"
            />
          </>
        ) : (
          <>
            <MetricCard
              label="Open shortages"
              value={formatCount(data.openShortages.count)}
              detail={`${formatQty(data.openShortages.qtyBase)} base unit(s) short · current queue${data.openShortages.valuePaise === undefined ? ' · value hidden for your role' : ''}`}
              icon="reorder"
              tone={data.openShortages.count > 0 ? 'warn' : 'neutral'}
            />
            <MetricCard
              label="Open supplier claims"
              value={formatCount(data.openClaims.count)}
              detail={`Current draft, dispatched or partially settled claims${data.openClaims.valueRedacted ? ' · value hidden for your role' : ''}`}
              icon="expiry"
              tone={data.openClaims.count > 0 ? 'warn' : 'neutral'}
            />
          </>
        )}
      </div>

      <div className="rpt-two-col">
        <section className="panel rpt-panel" aria-label="Tender mix">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">How the day was paid</span>
              <h3>Tender mix</h3>
            </div>
            <span className="fin-muted fin-small">Posted sales on {formatBusinessDate(data.date)}</span>
          </div>
          {data.tenders.byMode.length === 0 ? (
            <EmptyState icon="closing" title="No tenders recorded for this date">
              Posted sales with a confirmed, pending, failed or refunded tender will appear here.
            </EmptyState>
          ) : (
            <div className="table-wrap">
              <table className="data-table fin-table">
                <thead>
                  <tr>
                    <th>Mode</th>
                    <th className="fin-num">Count</th>
                    <th className="fin-num">Confirmed</th>
                    <th className="fin-num">Pending</th>
                    <th className="fin-num">Failed</th>
                    <th className="fin-num">Refunded</th>
                    <th className="fin-num">Total</th>
                  </tr>
                </thead>
                <tbody>
                  {data.tenders.byMode.map((tender) => (
                    <tr key={tender.mode}>
                      <td>
                        <strong>{humanToken(tender.mode)}</strong>
                      </td>
                      <td className="fin-num">{formatCount(tender.count)}</td>
                      <td className="fin-num">{formatPaise(tender.confirmedPaise)}</td>
                      <td className="fin-num">{formatPaise(tender.pendingPaise)}</td>
                      <td className="fin-num">{formatPaise(tender.failedPaise)}</td>
                      <td className="fin-num">{formatPaise(tender.refundedPaise)}</td>
                      <td className="fin-num">
                        <strong>{formatPaise(tender.totalPaise)}</strong>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <div className="rpt-meta-row">
            {data.tenders.byStatus.map((entry) => (
              <span className="fin-chip" key={entry.status}>
                {humanToken(entry.status)} · {formatCount(entry.count)} · {formatPaise(entry.amountPaise)}
              </span>
            ))}
          </div>
          {data.pendingDigital.count > 0 && (
            <Alert tone="warning" title="Pending digital is not settled money">
              {formatPaise(data.pendingDigital.amountPaise)} across {formatCount(data.pendingDigital.count)} pending UPI/card tender(s) is excluded from collections and from expected drawer cash.
              {data.pendingDigital.failedDigitalPaise > 0 ? ` Failed digital tenders: ${formatPaise(data.pendingDigital.failedDigitalPaise)}.` : ''}
            </Alert>
          )}
        </section>

        <section className="panel rpt-panel" aria-label="Open shift and action queues">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">Current state</span>
              <h3>Open shift &amp; action queues</h3>
            </div>
            {data.openShift && <StatusPill tone="good">Shift open</StatusPill>}
          </div>

          {data.openShift ? (
            <div className="rpt-open-shift">
              <dl className="fin-def-list">
                <div>
                  <dt>Opened</dt>
                  <dd>{formatDateTime(data.openShift.openedAt)}</dd>
                </div>
                <div>
                  <dt>Opened by (user ID)</dt>
                  <dd>
                    <code>{data.openShift.openedBy.slice(0, 8)}</code>
                  </dd>
                </div>
                {data.openShift.openingCashPaise !== undefined && data.openShift.expectedCashPaise !== undefined ? (
                  <>
                    <div>
                      <dt>Opening cash</dt>
                      <dd>{formatPaise(data.openShift.openingCashPaise)}</dd>
                    </div>
                    <div>
                      <dt>Expected cash now</dt>
                      <dd>
                        <strong>{formatPaise(data.openShift.expectedCashPaise)}</strong>
                      </dd>
                    </div>
                    <div>
                      <dt>Cash movement rows</dt>
                      <dd>{formatCount(data.openShift.cashMovementsCount)}</dd>
                    </div>
                  </>
                ) : (
                  <div>
                    <dt>Drawer cash</dt>
                    <dd>Hidden for your role{data.openShift.cashDetailsRedacted ? ' (cash details redacted)' : ''}</dd>
                  </div>
                )}
              </dl>
              {data.openShift.cashDetailsRedacted && (
                <p className="fin-muted fin-small">The open shift identity is visible, but opening cash, expected cash and movement counts are omitted because your role does not hold report.financial.</p>
              )}
              <div className="rpt-inline-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/closing')}>
                  <Icon name="closing" size={15} /> Open daily close
                </button>
              </div>
            </div>
          ) : (
            <EmptyState icon="closing" title="No cash shift is open right now">
              Opening cash, expected drawer cash and cash movements appear here while a shift is open.
            </EmptyState>
          )}

          <div className="rpt-queue-list">
            <div className="rpt-queue-item">
              <span className="rpt-queue-label">Open shortages</span>
              <span className="rpt-queue-value">
                {formatCount(data.openShortages.count)} · {formatQty(data.openShortages.qtyBase)} base units
                {data.openShortages.valuePaise !== undefined ? ` · ${formatPaise(data.openShortages.valuePaise)} est. cost` : ' · value hidden'}
              </span>
            </div>
            <div className="rpt-queue-item">
              <span className="rpt-queue-label">Open supplier claims</span>
              <span className="rpt-queue-value">
                {formatCount(data.openClaims.count)}
                {data.openClaims.expectedValuePaise !== undefined ? ` · ${formatPaise(data.openClaims.expectedValuePaise)} expected` : ' · value hidden'}
              </span>
            </div>
            {data.openClaims.byStatus.length > 0 && (
              <div className="rpt-meta-row">
                {data.openClaims.byStatus.map((entry) => (
                  <span className="fin-chip" key={entry.status}>
                    {humanToken(entry.status)} · {formatCount(entry.count)}
                    {entry.expectedValuePaise !== undefined ? ` · ${formatPaise(entry.expectedValuePaise)}` : ''}
                  </span>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>

      {!redacted && customerDues && supplierDues && (
        <section className="panel rpt-panel" aria-label="Party dues">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">FIN-02 · Bill-wise balances</span>
              <h3>Dues as of {formatBusinessDate(data.date)}</h3>
            </div>
            <span className="fin-muted fin-small">Net of allocations and unapplied credits</span>
          </div>
          <div className="rpt-dues-grid">
            <DuesCard title="Customer dues (receivable)" dues={customerDues} />
            <DuesCard title="Supplier dues (payable)" dues={supplierDues} />
          </div>
        </section>
      )}

      <div className="rpt-two-col">
        <section className="panel rpt-panel" aria-label="Expiry actions">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">RPT-01 · expiry actions</span>
              <h3>Expiry exposure</h3>
            </div>
            <span className="fin-muted fin-small">Saleable lots as of {formatBusinessDate(data.expiryActions.asOf)}</span>
          </div>
          <div className="table-wrap">
            <table className="data-table fin-table">
              <thead>
                <tr>
                  <th>Bucket</th>
                  <th className="fin-num">Lots</th>
                  <th className="fin-num">Qty (base)</th>
                  <th className="fin-num">Cost value</th>
                </tr>
              </thead>
              <tbody>
                {EXPIRY_ROWS.map((row) => {
                  const bucket = data.expiryActions[row.key] as ExpiryBucket
                  return (
                    <tr key={row.key}>
                      <td>
                        <strong>{row.label}</strong>
                      </td>
                      <td className="fin-num">{formatCount(bucket.lots)}</td>
                      <td className="fin-num">{formatQty(bucket.qtyBase)}</td>
                      <td className={`fin-num ${bucket.valuePaise === undefined ? 'fin-muted' : ''}`}>{valueCell(bucket)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          <details className="rpt-details">
            <summary>How these expiry buckets are defined</summary>
            <ul className="rpt-def-list">
              {['expired', 'expiringWithin30', 'expiringWithin60', 'expiringWithin90', 'returnable', 'returnWindowClosed', 'termsUnverified', 'saleableLots'].map((key) => (
                <li key={key}>
                  <strong>{humanToken(key)}:</strong> {data.expiryActions.definitions[key]}
                </li>
              ))}
            </ul>
          </details>
        </section>

        <section className="panel rpt-panel" aria-label="Drill-down source records">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">Permission-filtered</span>
              <h3>Drill-down to source records</h3>
            </div>
            <span className="panel-count">{drillDowns.length}</span>
          </div>
          <p className="fin-muted fin-small rpt-drill-note">
            Only the links this role may call are returned by the server. They open the read-only source records or report JSON for this date in a new tab; permission is checked again at the API
            boundary.
          </p>
          {hasAnyDrilldown ? (
            <ul className="rpt-drill-list">
              {drillDowns.map(([key, href]) => {
                const meta = DRILL_LABELS[key] ?? { label: humanToken(key), detail: 'Read-only source records' }
                return (
                  <li key={key}>
                    <a href={href} target="_blank" rel="noreferrer" className="rpt-drill-link">
                      <span>
                        <strong>{meta.label}</strong>
                        <small>{meta.detail}</small>
                      </span>
                      <Icon name="arrowRight" size={15} />
                    </a>
                  </li>
                )
              })}
            </ul>
          ) : (
            <EmptyState icon="lock" title="No drill-down links are available for your role">
              The server returned no source links for this account.
            </EmptyState>
          )}
        </section>
      </div>

      <ReportNote>
        Generated {formatDateTime(data.generatedAt)} for business date {formatBusinessDate(data.date)} · Sales, collections, pending digital and expiry are date-scoped; dues are an as-of snapshot; open
        shortages, claims and the open shift are current. Collections = confirmed cash/UPI/card tenders on posted sales + confirmed customer receipts; credit tenders and pending digital are excluded.
      </ReportNote>
    </div>
  )
}
