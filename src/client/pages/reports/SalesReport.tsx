import { formatBusinessDate, formatDateTime } from '../../api'
import { StatusPill } from '../../components/Ui'
import { formatCount, formatPaise, humanToken } from '../../format'
import { EmptyState, MetricCard, ReportError, ReportLoading, ReportNote, useReport } from './common'

interface SalesData {
  from: string
  to: string
  generatedAt: string
  summary: {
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
  byDay: Array<{
    date: string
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
  }>
  byMode: Array<{ mode: string; count: number; totalPaise: number; confirmedPaise: number; pendingPaise: number; failedPaise: number; refundedPaise: number }>
  byTenderStatus: Array<{ status: string; count: number; amountPaise: number }>
  salesStatus: Array<{ status: string; count: number; totalPaise: number }>
  returns: {
    count: number
    refundTotalPaise: number
    taxableReversedPaise: number
    taxReversedPaise: number
    cogsReversedPaise: number
    byDay: Array<{ date: string; count: number; refundTotalPaise: number; taxableReversedPaise: number; cogsReversedPaise: number }>
  }
  net: { revenueExTaxPaise: number; cogsPaise: number; grossProfitPaise: number; netSalesValuePaise: number; netTaxPaise: number }
}

export default function SalesReport({ from, to, refreshKey }: { from: string; to: string; refreshKey: number }) {
  const { state, reload } = useReport<SalesData>(from && to ? `/api/reports/sales?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : null, refreshKey)

  if (state.status === 'loading' || state.status === 'idle') return <ReportLoading label="Loading the sales summary…" />
  if (state.status === 'error') return <ReportError title="The sales summary could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null

  const data = state.data
  const { summary, returns, net } = data
  const period = from === to ? formatBusinessDate(from) : `${formatBusinessDate(from)} – ${formatBusinessDate(to)}`
  const empty = summary.count === 0 && returns.count === 0

  return (
    <div className="rpt-report" data-testid="report-sales">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">FIN-05 · Sales summary (supporting profit)</span>
          <h2>Sales summary — {period}</h2>
          <p className="rpt-lede">Posted, non-voided sales with persisted header totals, tender mix and returns for the period. Revenue is stated excluding GST on an accrual basis; cash collection is a separate report.</p>
        </div>
        <StatusPill tone="good">Accrual view</StatusPill>
      </div>

      {empty ? (
        <EmptyState icon="invoices" title="No posted sales or returns in this period">
          There are no posted, non-voided sales and no credit notes dated between {formatBusinessDate(from)} and {formatBusinessDate(to)}. Widen the date range or pick a business day with billing
          activity.
        </EmptyState>
      ) : (
        <>
          <div className="stat-grid rpt-metrics" aria-label="Sales summary totals">
            <MetricCard label="Posted bills" value={formatCount(summary.count)} detail={`Gross ${formatPaise(summary.grossPaise)} · discounts ${formatPaise(summary.discountPaise)} · round-off ${formatPaise(summary.roundoffPaise)}`} icon="invoices" tone="good" />
            <MetricCard label="Sales less returns (incl. GST)" value={formatPaise(net.netSalesValuePaise)} detail={`Billed ${formatPaise(summary.totalPaise)} less returns ${formatPaise(returns.refundTotalPaise)} · includes GST`} icon="reports" tone="good" />
            <MetricCard label="Net revenue (ex-tax)" value={formatPaise(net.revenueExTaxPaise)} detail={`Taxable ${formatPaise(summary.taxablePaise)} · GST ${formatPaise(net.netTaxPaise)} · returns reversed`} icon="shield" />
            <MetricCard
              label="Gross profit (accrual)"
              value={formatPaise(net.grossProfitPaise)}
              detail={`COGS ${formatPaise(net.cogsPaise)} · before operating expenses · tax excluded`}
              icon="sparkle"
              tone={net.grossProfitPaise < 0 ? 'warn' : 'neutral'}
            />
          </div>

          {returns.count > 0 && (
            <section className="panel rpt-panel" aria-label="Returns and credit notes">
              <div className="rpt-panel-head">
                <div>
                  <span className="eyebrow">Reversals kept separate</span>
                  <h3>Returns / credit notes</h3>
                </div>
                <span className="panel-count">{formatCount(returns.count)}</span>
              </div>
              <div className="rpt-return-strip">
                <div>
                  <span className="fin-kpi-label">Refund total</span>
                  <strong>{formatPaise(returns.refundTotalPaise)}</strong>
                </div>
                <div>
                  <span className="fin-kpi-label">Taxable reversed</span>
                  <strong>{formatPaise(returns.taxableReversedPaise)}</strong>
                </div>
                <div>
                  <span className="fin-kpi-label">Tax reversed</span>
                  <strong>{formatPaise(returns.taxReversedPaise)}</strong>
                </div>
                <div>
                  <span className="fin-kpi-label">COGS reversed</span>
                  <strong>{formatPaise(returns.cogsReversedPaise)}</strong>
                </div>
              </div>
              {returns.byDay.length > 0 && (
                <div className="table-wrap">
                  <table className="data-table fin-table">
                    <thead>
                      <tr>
                        <th>Date</th>
                        <th className="fin-num">Credit notes</th>
                        <th className="fin-num">Refund total</th>
                        <th className="fin-num">Taxable reversed</th>
                        <th className="fin-num">COGS reversed</th>
                      </tr>
                    </thead>
                    <tbody>
                      {returns.byDay.map((row) => (
                        <tr key={row.date}>
                          <td>
                            <strong>{formatBusinessDate(row.date)}</strong>
                          </td>
                          <td className="fin-num">{formatCount(row.count)}</td>
                          <td className="fin-num">{formatPaise(row.refundTotalPaise)}</td>
                          <td className="fin-num">{formatPaise(row.taxableReversedPaise)}</td>
                          <td className="fin-num">{formatPaise(row.cogsReversedPaise)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          <section className="panel rpt-panel" aria-label="Sales by day">
            <div className="rpt-panel-head">
              <div>
                <span className="eyebrow">Day by day</span>
                <h3>Sales by business date</h3>
              </div>
              <span className="fin-muted fin-small">{formatCount(data.byDay.length)} day{data.byDay.length === 1 ? '' : 's'} with posted sales</span>
            </div>
            {data.byDay.length === 0 ? (
              <EmptyState icon="invoices" title="No posted sales on these dates">
                Only credit notes were recorded in this period; the returns panel above explains the reversal.
              </EmptyState>
            ) : (
              <div className="table-wrap">
                <table className="data-table fin-table">
                  <thead>
                    <tr>
                      <th>Business date</th>
                      <th className="fin-num">Bills</th>
                      <th className="fin-num">Gross</th>
                      <th className="fin-num">Discount</th>
                      <th className="fin-num">Taxable</th>
                      <th className="fin-num">GST</th>
                      <th className="fin-num">Round-off</th>
                      <th className="fin-num">Total</th>
                      <th className="fin-num">COGS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.byDay.map((row) => (
                      <tr key={row.date}>
                        <td>
                          <strong>{formatBusinessDate(row.date)}</strong>
                        </td>
                        <td className="fin-num">{formatCount(row.count)}</td>
                        <td className="fin-num">{formatPaise(row.grossPaise)}</td>
                        <td className="fin-num">{formatPaise(row.discountPaise)}</td>
                        <td className="fin-num">{formatPaise(row.taxablePaise)}</td>
                        <td className="fin-num">{formatPaise(row.taxPaise)}</td>
                        <td className="fin-num">{formatPaise(row.roundoffPaise)}</td>
                        <td className="fin-num">
                          <strong>{formatPaise(row.totalPaise)}</strong>
                        </td>
                        <td className="fin-num">{formatPaise(row.cogsPaise)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="rpt-two-col">
            <section className="panel rpt-panel" aria-label="Tender mix">
              <div className="rpt-panel-head">
                <div>
                  <span className="eyebrow">Payment mix</span>
                  <h3>Tenders by mode and status</h3>
                </div>
              </div>
              {data.byMode.length === 0 ? (
                <EmptyState icon="closing" title="No tenders on posted sales in this period" />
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
                      {data.byMode.map((tender) => (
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
                {data.byTenderStatus.map((entry) => (
                  <span className="fin-chip" key={entry.status}>
                    {humanToken(entry.status)} · {formatCount(entry.count)} · {formatPaise(entry.amountPaise)}
                  </span>
                ))}
              </div>
              <p className="fin-muted fin-small">Pending and failed digital tenders are shown separately and are never treated as settled collections. Credit tenders are receivables, not cash.</p>
            </section>

            <section className="panel rpt-panel" aria-label="Bill status">
              <div className="rpt-panel-head">
                <div>
                  <span className="eyebrow">Register coverage</span>
                  <h3>Bill status</h3>
                </div>
              </div>
              {data.salesStatus.length === 0 ? (
                <EmptyState icon="invoices" title="No bills in this period" />
              ) : (
                <div className="rpt-status-list">
                  {data.salesStatus.map((entry) => (
                    <div className="rpt-status-row" key={entry.status}>
                      <span>
                        <StatusPill tone={entry.status === 'posted' ? 'good' : entry.status === 'voided' ? 'bad' : 'neutral'}>{humanToken(entry.status)}</StatusPill>
                      </span>
                      <span className="fin-muted">
                        {formatCount(entry.count)} bill{entry.count === 1 ? '' : 's'} · {formatPaise(entry.totalPaise)}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <p className="fin-muted fin-small">Summary totals include posted, non-voided bills only. Voided bills remain visible here for reconciliation but are excluded from sales and profit.</p>
            </section>
          </div>
        </>
      )}

      <ReportNote>
        Generated {formatDateTime(data.generatedAt)} · period {formatBusinessDate(data.from)} – {formatBusinessDate(data.to)} · Posted, non-voided sales; totals are the persisted sale header snapshots. Returns are
        shown separately from sales. Gross profit here is accrual revenue less COGS, before operating expenses and excluding GST; cash collections are not revenue.
      </ReportNote>
    </div>
  )
}
