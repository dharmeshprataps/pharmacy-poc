import { useMemo, useState } from 'react'
import { formatBusinessDate, formatDateTime } from '../../api'
import { StatusPill } from '../../components/Ui'
import { formatBp, formatCount, formatPaise, formatQty } from '../../format'
import { EmptyState, MetricCard, ReportError, ReportLoading, ReportNote, useReport } from './common'

type AbcBy = 'value' | 'qty' | 'cogs'
type AbcClass = 'A' | 'B' | 'C'

interface AbcItem {
  productId: string
  skuCode: string | null
  productName: string | null
  qtyBase: number
  salesValuePaise: number
  cogsPaise: number
  grossProfitPaise: number
  metricValue: number
  shareBp: number
  cumulativeShareBeforeBp: number
  cumulativeShareBp: number
  class: AbcClass
}

interface DeadStockLot {
  lotId: string
  productId: string
  skuCode: string | null
  productName: string | null
  batchNo: string
  expiryDate: string
  qtyBase: number
  costValuePaise: number
}

interface AbcData {
  from: string
  to: string
  generatedAt: string
  by: AbcBy
  thresholds: { aBp: number; bBp: number }
  totals: { products: number; metricValue: number; salesValuePaise: number }
  classes: Record<AbcClass, { products: number; metricValue: number; salesValuePaise: number }>
  items: AbcItem[]
  deadStock: { count: number; costValuePaise: number; lots: DeadStockLot[] }
  demandTrend: Array<{ date: string; qtyBase: number; taxablePaise: number; invoices: number }>
}

const BY_OPTIONS: Array<{ value: AbcBy; label: string }> = [
  { value: 'value', label: 'By sales value (ex-tax)' },
  { value: 'qty', label: 'By quantity sold (base units)' },
  { value: 'cogs', label: 'By COGS' },
]

const MAX_ITEM_ROWS = 100

function metricText(by: AbcBy, value: number): string {
  return by === 'qty' ? `${formatQty(value)} units` : formatPaise(value)
}

export default function AbcReport({ from, to, refreshKey }: { from: string; to: string; refreshKey: number }) {
  const [by, setBy] = useState<AbcBy>('value')
  const url = useMemo(() => (from && to ? `/api/reports/abc?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&by=${by}` : null), [from, to, by])
  const { state, reload } = useReport<AbcData>(url, refreshKey)

  if (state.status === 'loading' || state.status === 'idle') return <ReportLoading label="Loading ABC analysis, dead stock and demand trend…" />
  if (state.status === 'error') return <ReportError title="ABC analysis could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null

  const data = state.data
  const period = from === to ? formatBusinessDate(from) : `${formatBusinessDate(from)} – ${formatBusinessDate(to)}`
  const shown = data.items.slice(0, MAX_ITEM_ROWS)
  const deadShown = data.deadStock.lots.slice(0, 100)
  const trendShown = data.demandTrend.slice(-31)

  return (
    <div className="rpt-report" data-testid="report-abc">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">RPT-04 · ABC analysis, dead stock &amp; demand trend</span>
          <h2>ABC &amp; dead stock — {period}</h2>
          <p className="rpt-lede">
            Products ranked by cumulative contribution over the period, with dead-stock lots that had no posted sale in the window and the daily demand signal. Class thresholds are inclusive and
            applied to the cumulative share before each item (default A ≤ {formatBp(data.thresholds.aBp)}, B ≤ {formatBp(data.thresholds.bBp)}, rest C).
          </p>
        </div>
        <div className="rpt-head-actions">
          <label className="rpt-inline-field">
            <span>Rank by</span>
            <select value={by} onChange={(event) => setBy(event.target.value as AbcBy)} name="abcBy">
              {BY_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      <div className="stat-grid rpt-metrics" aria-label="ABC summary">
        <MetricCard label="Products with sales" value={formatCount(data.totals.products)} detail={`Ranked by ${by === 'value' ? 'sales value' : by === 'qty' ? 'quantity sold' : 'COGS'} · returns not netted in this P1 view`} icon="catalogue" tone="good" />
        <MetricCard label="Total ranked metric" value={metricText(by, data.totals.metricValue)} detail={`Sales value in window ${formatPaise(data.totals.salesValuePaise)}`} icon="reports" />
        <MetricCard label="Class A products" value={formatCount(data.classes.A.products)} detail={`${formatBp(data.thresholds.aBp)} cumulative threshold · ${formatPaise(data.classes.A.salesValuePaise)} sales value`} icon="sparkle" tone="good" />
        <MetricCard
          label="Dead stock"
          value={`${formatCount(data.deadStock.count)} lot${data.deadStock.count === 1 ? '' : 's'}`}
          detail={`${formatPaise(data.deadStock.costValuePaise)} at cost · saleable, not expired, no sale in window`}
          icon="expiry"
          tone={data.deadStock.costValuePaise > 0 ? 'warn' : 'neutral'}
        />
      </div>

      <div className="rpt-class-grid" aria-label="ABC class totals">
        {(['A', 'B', 'C'] as AbcClass[]).map((cls) => (
          <div className={`rpt-class-card rpt-class-${cls.toLowerCase()}`} key={cls}>
            <span className={`rpt-class-badge rpt-class-badge-${cls.toLowerCase()}`}>{cls}</span>
            <div>
              <strong>
                {formatCount(data.classes[cls].products)} product{data.classes[cls].products === 1 ? '' : 's'}
              </strong>
              <span className="fin-muted fin-small">
                {metricText(by, data.classes[cls].metricValue)} ranked metric · {formatPaise(data.classes[cls].salesValuePaise)} sales value
              </span>
            </div>
          </div>
        ))}
      </div>

      <section className="panel rpt-panel" aria-label="ABC ranking">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Cumulative contribution</span>
            <h3>Product ranking</h3>
          </div>
          <span className="fin-muted fin-small">
            {data.items.length > MAX_ITEM_ROWS ? `Showing first ${MAX_ITEM_ROWS} of ${formatCount(data.items.length)} products` : `${formatCount(data.items.length)} product${data.items.length === 1 ? '' : 's'}`}
          </span>
        </div>
        {data.items.length === 0 ? (
          <EmptyState icon="catalogue" title="No products sold in this period">
            ABC analysis needs at least one posted sale line between {formatBusinessDate(from)} and {formatBusinessDate(to)}. Widen the date range or pick a business day with billing activity.
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table fin-table">
              <thead>
                <tr>
                  <th>Class</th>
                  <th>SKU</th>
                  <th>Product</th>
                  <th className="fin-num">Qty sold</th>
                  <th className="fin-num">Sales value</th>
                  <th className="fin-num">COGS</th>
                  <th className="fin-num">Gross profit</th>
                  <th className="fin-num">Share</th>
                  <th className="fin-num">Cumulative</th>
                  <th className="fin-num">{by === 'value' ? 'Ranked value (ex-tax)' : by === 'qty' ? 'Ranked qty (base)' : 'Ranked COGS'}</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((item) => (
                  <tr key={item.productId}>
                    <td>
                      <span className={`rpt-class-badge rpt-class-badge-${item.class.toLowerCase()}`}>{item.class}</span>
                    </td>
                    <td>
                      <strong>{item.skuCode ?? '—'}</strong>
                    </td>
                    <td>{item.productName ?? '—'}</td>
                    <td className="fin-num">{formatQty(item.qtyBase)}</td>
                    <td className="fin-num">{formatPaise(item.salesValuePaise)}</td>
                    <td className="fin-num">{formatPaise(item.cogsPaise)}</td>
                    <td className={`fin-num ${item.grossProfitPaise < 0 ? 'fin-neg' : ''}`}>{formatPaise(item.grossProfitPaise)}</td>
                    <td className="fin-num">{formatBp(item.shareBp)}</td>
                    <td className="fin-num">{formatBp(item.cumulativeShareBp)}</td>
                    <td className="fin-num">{metricText(by, item.metricValue)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="fin-muted fin-small">Class is assigned from the cumulative share before adding the item, so the item that crosses a threshold stays in the lower class; zero-metric items are class C.</p>
      </section>

      <div className="rpt-two-col">
        <section className="panel rpt-panel" aria-label="Dead stock">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">No sale in the window</span>
              <h3>Dead stock lots</h3>
            </div>
            <span className="fin-muted fin-small">{formatPaise(data.deadStock.costValuePaise)} at cost</span>
          </div>
          {deadShown.length === 0 ? (
            <EmptyState icon="check" title="No dead stock in this window">
              Every saleable, non-expired lot had at least one posted sale in the selected period.
            </EmptyState>
          ) : (
            <div className="table-wrap rpt-scroll">
              <table className="data-table fin-table">
                <thead>
                  <tr>
                    <th>SKU / product</th>
                    <th>Batch</th>
                    <th>Expiry</th>
                    <th className="fin-num">Qty (base)</th>
                    <th className="fin-num">Cost value</th>
                  </tr>
                </thead>
                <tbody>
                  {deadShown.map((lot) => (
                    <tr key={lot.lotId}>
                      <td>
                        <strong>{lot.skuCode ?? '—'}</strong>
                        <span className="fin-cell-sub">{lot.productName ?? '—'}</span>
                      </td>
                      <td>{lot.batchNo}</td>
                      <td>{formatBusinessDate(lot.expiryDate)}</td>
                      <td className="fin-num">{formatQty(lot.qtyBase)}</td>
                      <td className="fin-num">{formatPaise(lot.costValuePaise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data.deadStock.count > deadShown.length && <p className="fin-muted fin-small">Showing the first {deadShown.length} of {formatCount(data.deadStock.count)} dead-stock lots, highest cost value first.</p>}
        </section>

        <section className="panel rpt-panel" aria-label="Demand trend">
          <div className="rpt-panel-head">
            <div>
              <span className="eyebrow">Daily demand signal</span>
              <h3>Demand trend</h3>
            </div>
            <span className="fin-muted fin-small">{formatCount(data.demandTrend.length)} day{data.demandTrend.length === 1 ? '' : 's'} with sales</span>
          </div>
          {trendShown.length === 0 ? (
            <EmptyState icon="clock" title="No daily demand in this period">
              Posted sale lines dated in the window will build the trend here.
            </EmptyState>
          ) : (
            <div className="table-wrap rpt-scroll">
              <table className="data-table fin-table">
                <thead>
                  <tr>
                    <th>Business date</th>
                    <th className="fin-num">Invoices</th>
                    <th className="fin-num">Qty (base)</th>
                    <th className="fin-num">Taxable value</th>
                  </tr>
                </thead>
                <tbody>
                  {trendShown.map((row) => (
                    <tr key={row.date}>
                      <td>
                        <strong>{formatBusinessDate(row.date)}</strong>
                      </td>
                      <td className="fin-num">{formatCount(row.invoices)}</td>
                      <td className="fin-num">{formatQty(row.qtyBase)}</td>
                      <td className="fin-num">{formatPaise(row.taxablePaise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {data.demandTrend.length > trendShown.length && <p className="fin-muted fin-small">Showing the most recent {trendShown.length} of {formatCount(data.demandTrend.length)} days.</p>}
        </section>
      </div>

      <ReportNote>
        Generated {formatDateTime(data.generatedAt)} · period {formatBusinessDate(data.from)} – {formatBusinessDate(data.to)} · ABC is a P1 view over posted sale lines; returns are not netted. Dead stock =
        saleable lots as of the To date whose product has no posted sale line in the window, excluding already-expired lots. Demand trend groups posted sale line quantity and taxable value by business
        date.
      </ReportNote>
    </div>
  )
}
