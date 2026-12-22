import { useMemo, useState } from 'react'
import { formatBusinessDate, formatDateTime } from '../../api'
import { Alert, StatusPill } from '../../components/Ui'
import { formatCount, formatPaise, formatQty, humanToken } from '../../format'
import { CsvLink, EmptyState, MetricCard, ReportError, ReportLoading, ReportNote, reportUrl, useReport } from './common'

interface InventoryLot {
  lotId: string
  productId: string
  skuCode: string
  productName: string
  batchNo: string
  expiryDate: string
  rack: string | null
  supplierId: string | null
  mrpPaise: number
  unitCostMicros: number
  expiredAsOf: boolean
  states: Record<string, number>
  totalQtyBase: number
  costValuePaise: number
  saleableValuePaise: number
  quarantinedValuePaise: number
  otherValuePaise: number
}

interface SkuSummary {
  productId: string
  skuCode: string
  productName: string
  lots: number
  qtyBase: number
  saleableQtyBase: number
  quarantinedQtyBase: number
  costValuePaise: number
  saleableValuePaise: number
  quarantinedValuePaise: number
  otherValuePaise: number
  qtySold30Base: number
  qtySold90Base: number
  activity: 'fast' | 'slow' | 'none'
}

interface InventoryData {
  asOf: string
  generatedAt: string
  store: { name: string }
  filters: { productId: string | null; supplierId: string | null; rack: string | null; status: string | null; expiryBucket: string | null }
  lots: InventoryLot[]
  totalLots: number
  returnedLots: number
  limit: number
  offset: number
  truncated: boolean
  totals: {
    lots: number
    qtyBase: number
    costValuePaise: number
    saleableQtyBase: number
    saleableValuePaise: number
    quarantinedQtyBase: number
    quarantinedValuePaise: number
    otherValuePaise: number
  }
  skuSummary: SkuSummary[]
  movementSummary: {
    asOf: string
    scope: string
    byType: Array<{ type: string; count: number; qtyDelta: number }>
    openingQty: number
    inboundQty: number
    outboundQty: number
    netOtherQty: number
    closingQty: number
    formula: string
    lotQtyBeforeStatusFilter: number
    reconciles: boolean
  }
}

const STATUS_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: 'All stock lots' },
  { value: 'in_stock', label: 'In stock (qty > 0)' },
  { value: 'saleable', label: 'Has saleable qty' },
  { value: 'quarantined', label: 'Has quarantined qty' },
  { value: 'expired', label: 'Has expired qty' },
  { value: 'returned', label: 'Has returned qty' },
  { value: 'recalled', label: 'Has recalled qty' },
  { value: 'disposed', label: 'Has disposed qty' },
  { value: 'in_transit', label: 'Has in-transit qty' },
  { value: 'reserved', label: 'Has reserved qty' },
  { value: 'empty', label: 'Empty lots (qty = 0)' },
]

const EXPIRY_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: 'All expiry dates' },
  { value: 'expired', label: 'Expired as of date' },
  { value: 'within30', label: 'Expiring within 30 days' },
  { value: 'within60', label: 'Expiring within 60 days' },
  { value: 'within90', label: 'Expiring within 90 days' },
]

export default function InventoryReport({ date, refreshKey, canExport }: { date: string; refreshKey: number; canExport: boolean }) {
  const [status, setStatus] = useState('')
  const [expiryBucket, setExpiryBucket] = useState('')

  const url = useMemo(
    () =>
      reportUrl('/reports/inventory', {
        asOf: date,
        status: status || undefined,
        expiryBucket: expiryBucket || undefined,
        limit: 100,
      }),
    [date, status, expiryBucket],
  )
  const { state, reload } = useReport<InventoryData>(date ? url : null, refreshKey)

  if (state.status === 'loading' || state.status === 'idle') return <ReportLoading label="Loading inventory valuation and movement reconciliation…" />
  if (state.status === 'error') return <ReportError title="Inventory valuation could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null

  const data = state.data
  const { totals, movementSummary } = data
  const fast = data.skuSummary.filter((sku) => sku.activity === 'fast').length
  const slow = data.skuSummary.filter((sku) => sku.activity === 'slow').length
  const none = data.skuSummary.filter((sku) => sku.activity === 'none').length
  const hasFilters = Boolean(status || expiryBucket)

  return (
    <div className="rpt-report" data-testid="report-inventory">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">RPT-02 · Inventory valuation, availability &amp; movement</span>
          <h2>Stock on hand as of {formatBusinessDate(data.asOf)}</h2>
          <p className="rpt-lede">
            Lot-level on-hand states valued at landed cost, with SKU availability and a movement reconciliation for {data.store.name}. Quantities are exact base units; valuation is the sum of per-lot
            rounded cost values.
          </p>
        </div>
        <div className="rpt-head-actions">
          {canExport && <CsvLink path="/reports/inventory" params={{ asOf: date, status: status || undefined, expiryBucket: expiryBucket || undefined }} label="Export inventory CSV" />}
        </div>
      </div>

      <div className="rpt-filter-bar" role="group" aria-label="Inventory report filters">
        <label className="rpt-inline-field">
          <span>Stock filter</span>
          <select value={status} onChange={(event) => setStatus(event.target.value)} name="inventoryStatus">
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value || 'all'} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        <label className="rpt-inline-field">
          <span>Expiry filter</span>
          <select value={expiryBucket} onChange={(event) => setExpiryBucket(event.target.value)} name="inventoryExpiry">
            {EXPIRY_OPTIONS.map((option) => (
              <option key={option.value || 'all'} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
        </label>
        {hasFilters && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setStatus('')
              setExpiryBucket('')
            }}
          >
            Clear filters
          </button>
        )}
        <span className="fin-muted fin-small rpt-filter-hint">Status and expiry filters apply to the lot rows and totals; movement reconciliation stays scoped to the date only.</span>
      </div>

      <div className="stat-grid rpt-metrics" aria-label="Inventory valuation summary">
        <MetricCard label="Stock value at cost" value={formatPaise(totals.costValuePaise)} detail={`${formatCount(totals.lots)} lot${totals.lots === 1 ? '' : 's'} in view · ${formatQty(totals.qtyBase)} base units on hand`} icon="inventory" tone="good" />
        <MetricCard label="Saleable value" value={formatPaise(totals.saleableValuePaise)} detail={`${formatQty(totals.saleableQtyBase)} base units available to sell`} icon="check" tone="good" />
        <MetricCard label="Quarantined value" value={formatPaise(totals.quarantinedValuePaise)} detail={`${formatQty(totals.quarantinedQtyBase)} base units blocked from sale · other non-saleable ${formatPaise(totals.otherValuePaise)}`} icon="shield" tone={totals.quarantinedQtyBase > 0 ? 'warn' : 'neutral'} />
        <MetricCard label="SKU activity" value={`${formatCount(fast)} fast · ${formatCount(slow)} slow`} detail={`${formatCount(none)} SKU${none === 1 ? '' : 's'} with no posted sale in the last 90 days`} icon="clock" />
      </div>

      <section className="panel rpt-panel" aria-label="Movement reconciliation">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Stock ledger reconciliation</span>
            <h3>Opening + inbound + outbound = closing on-hand</h3>
          </div>
          <StatusPill tone={movementSummary.reconciles ? 'good' : 'bad'}>{movementSummary.reconciles ? 'Reconciles' : 'Does not reconcile'}</StatusPill>
        </div>
        <div className="rpt-movement-grid">
          <div className="rpt-movement-cell">
            <span className="fin-kpi-label">Opening qty</span>
            <strong>{formatQty(movementSummary.openingQty)}</strong>
          </div>
          <div className="rpt-movement-cell">
            <span className="fin-kpi-label">Inbound (+)</span>
            <strong>{formatQty(movementSummary.inboundQty)}</strong>
          </div>
          <div className="rpt-movement-cell">
            <span className="fin-kpi-label">Outbound (−)</span>
            <strong className={movementSummary.outboundQty < 0 ? 'fin-neg' : ''}>{formatQty(movementSummary.outboundQty)}</strong>
          </div>
          <div className="rpt-movement-cell">
            <span className="fin-kpi-label">Closing on-hand qty</span>
            <strong>{formatQty(movementSummary.closingQty)}</strong>
          </div>
          <div className="rpt-movement-cell">
            <span className="fin-kpi-label">Lot qty before status filter</span>
            <strong>{formatQty(movementSummary.lotQtyBeforeStatusFilter)}</strong>
          </div>
        </div>
        {!movementSummary.reconciles && (
          <Alert tone="warning" title="Movement ledger and on-hand states differ">
            Closing quantity {formatQty(movementSummary.closingQty)} does not equal the lot quantity before the status filter {formatQty(movementSummary.lotQtyBeforeStatusFilter)}. Treat the valuation as
            needing investigation before relying on it.
          </Alert>
        )}
        <div className="rpt-meta-row">
          {movementSummary.byType.map((entry) => (
            <span className="fin-chip" key={entry.type}>
              {humanToken(entry.type)} · {formatCount(entry.count)} · qty {formatQty(entry.qtyDelta)}
            </span>
          ))}
        </div>
        <p className="fin-muted fin-small">{movementSummary.scope}</p>
      </section>

      <section className="panel rpt-panel" aria-label="Lot valuation">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Lot-level valuation</span>
            <h3>Lots on hand</h3>
          </div>
          <span className="fin-muted fin-small">
            {data.truncated ? `Showing ${formatCount(data.lots.length)} of ${formatCount(data.totalLots)} lots — narrow the filters or export CSV for all.` : `${formatCount(data.totalLots)} lot${data.totalLots === 1 ? '' : 's'}`}
          </span>
        </div>
        {data.lots.length === 0 ? (
          <EmptyState icon="inventory" title="No stock lots match this view">
            {hasFilters
              ? 'No lots match the selected stock or expiry filter for this date. Clear the filters or pick another date.'
              : 'No lots have on-hand quantity recorded on or before this date. Pick a later as-of date.'}
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table fin-table rpt-lots-table">
              <thead>
                <tr>
                  <th>Product</th>
                  <th>Batch</th>
                  <th>Expiry</th>
                  <th>Rack</th>
                  <th className="fin-num">Saleable</th>
                  <th className="fin-num">Quarantined</th>
                  <th className="fin-num">Total qty</th>
                  <th className="fin-num">Cost value</th>
                  <th className="fin-num">Saleable value</th>
                </tr>
              </thead>
              <tbody>
                {data.lots.map((lot) => (
                  <tr key={lot.lotId}>
                    <td>
                      <strong>{lot.skuCode}</strong>
                      <span className="fin-cell-sub">{lot.productName}</span>
                    </td>
                    <td>{lot.batchNo}</td>
                    <td>
                      {formatBusinessDate(lot.expiryDate)}
                      {lot.expiredAsOf && (
                        <span className="fin-cell-sub">
                          <StatusPill tone="bad">Expired</StatusPill>
                        </span>
                      )}
                    </td>
                    <td>{lot.rack ?? '—'}</td>
                    <td className="fin-num">{formatQty(lot.states.saleable ?? 0)}</td>
                    <td className="fin-num">{formatQty(lot.states.quarantined ?? 0)}</td>
                    <td className="fin-num">{formatQty(lot.totalQtyBase)}</td>
                    <td className="fin-num">
                      <strong>{formatPaise(lot.costValuePaise)}</strong>
                    </td>
                    <td className="fin-num">{formatPaise(lot.saleableValuePaise)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <ReportNote>
          On-hand states sum stock movements dated on or before {formatBusinessDate(data.asOf)}. Cost value = landed cost × on-hand quantity, rounded half-up per lot. Saleable value covers the saleable state
          only; quarantined and other non-saleable states are valued separately.
        </ReportNote>
      </section>

      <section className="panel rpt-panel" aria-label="SKU availability and activity">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Availability &amp; demand signal</span>
            <h3>SKU summary</h3>
          </div>
          <span className="fin-muted fin-small">fast = sold in last 30 days · slow = sold only in last 90 days · none = no posted sale in 90 days</span>
        </div>
        {data.skuSummary.length === 0 ? (
          <EmptyState icon="catalogue" title="No SKUs in this view">
            SKU availability appears when at least one lot matches the selected filters.
          </EmptyState>
        ) : (
          <div className="table-wrap rpt-scroll">
            <table className="data-table fin-table">
              <thead>
                <tr>
                  <th>SKU</th>
                  <th>Product</th>
                  <th className="fin-num">Lots</th>
                  <th className="fin-num">Saleable qty</th>
                  <th className="fin-num">Cost value</th>
                  <th className="fin-num">Sold 30d</th>
                  <th className="fin-num">Sold 90d</th>
                  <th>Activity</th>
                </tr>
              </thead>
              <tbody>
                {data.skuSummary.map((sku) => (
                  <tr key={sku.productId}>
                    <td>
                      <strong>{sku.skuCode}</strong>
                    </td>
                    <td>{sku.productName}</td>
                    <td className="fin-num">{formatCount(sku.lots)}</td>
                    <td className="fin-num">{formatQty(sku.saleableQtyBase)}</td>
                    <td className="fin-num">{formatPaise(sku.costValuePaise)}</td>
                    <td className="fin-num">{formatQty(sku.qtySold30Base)}</td>
                    <td className="fin-num">{formatQty(sku.qtySold90Base)}</td>
                    <td>
                      <StatusPill tone={sku.activity === 'fast' ? 'good' : sku.activity === 'slow' ? 'warn' : 'neutral'}>{humanToken(sku.activity)}</StatusPill>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <ReportNote>
        Generated {formatDateTime(data.generatedAt)} · valuation as of {formatBusinessDate(data.asOf)} · {data.filters.status ? `stock filter: ${humanToken(data.filters.status)} · ` : ''}
        {data.filters.expiryBucket ? `expiry filter: ${data.filters.expiryBucket} · ` : ''}stock quantities are exact base units from the append-only stock ledger.
      </ReportNote>
    </div>
  )
}
