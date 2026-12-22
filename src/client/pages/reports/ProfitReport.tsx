import { useMemo, useState } from 'react'
import { formatBusinessDate, formatDateTime } from '../../api'
import { Alert, StatusPill } from '../../components/Ui'
import { formatBp, formatCount, formatPaise, formatQty } from '../../format'
import { CsvLink, EmptyState, MetricCard, ReportError, ReportLoading, ReportNote, useReport } from './common'

interface ProductProfit {
  productId: string
  skuCode: string | null
  productName: string | null
  qtySoldBase: number
  qtyReturnedBase: number
  qtyNetBase: number
  salesTaxablePaise: number
  returnsTaxablePaise: number
  revenuePaise: number
  salesCogsPaise: number
  returnsCogsPaise: number
  cogsPaise: number
  grossProfitPaise: number
  missingCost: boolean
}

interface InvoiceProfit {
  saleId: string
  invoiceNo: string
  businessDate: string
  qtyNetBase: number
  revenuePaise: number
  cogsPaise: number
  grossProfitPaise: number
  hasReturns: boolean
}

interface SupplierProfit {
  supplierId: string | null
  supplierName: string
  qtyNetBase: number
  revenuePaise: number
  cogsPaise: number
  grossProfitPaise: number
}

interface LotProfit {
  lotId: string
  batchNo: string | null
  expiryDate: string | null
  skuCode: string | null
  productName: string | null
  qtyNetBase: number
  revenuePaise: number
  cogsPaise: number
  grossProfitPaise: number
}

interface ProfitData {
  from: string
  to: string
  generatedAt: string
  basis: string
  revenueExTaxPaise: number
  cogsPaise: number
  grossProfitPaise: number
  grossMarginBp: number | null
  sales: { lineCount: number; taxablePaise: number; cogsPaise: number }
  returns: { count: number; lineCount: number; taxableReversedPaise: number; cogsReversedPaise: number; taxReversedPaise: number; refundTotalPaise: number }
  missingCost: { flag: boolean; lineCount: number; lines: Array<{ saleLineId: string; invoiceNo: string; qtyBase: number; taxablePaise: number }> }
  missingCostFlag: boolean
  missingCostLineCount: number
  missingCostAffectedPaise: number
  cogsComplete: boolean
  byProduct: ProductProfit[]
  byLot: LotProfit[]
  byInvoice: InvoiceProfit[]
  bySupplier: SupplierProfit[]
}

type Dimension = 'product' | 'invoice' | 'supplier' | 'lot'

const DIMENSIONS: Array<{ key: Dimension; label: string }> = [
  { key: 'product', label: 'By product' },
  { key: 'invoice', label: 'By invoice' },
  { key: 'supplier', label: 'By supplier' },
  { key: 'lot', label: 'By lot' },
]

function marginBp(revenue: number, profit: number): string {
  if (revenue <= 0) return '—'
  return formatBp(Math.round((profit * 10000) / revenue))
}

export default function ProfitReport({ from, to, refreshKey, canExport }: { from: string; to: string; refreshKey: number; canExport: boolean }) {
  const [dimension, setDimension] = useState<Dimension>('product')
  const url = useMemo(() => (from && to ? `/api/reports/profit?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : null), [from, to])
  const { state, reload } = useReport<ProfitData>(url, refreshKey)

  if (state.status === 'loading' || state.status === 'idle') return <ReportLoading label="Loading COGS and gross-profit detail…" />
  if (state.status === 'error') return <ReportError title="COGS and gross profit could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null

  const data = state.data
  const period = from === to ? formatBusinessDate(from) : `${formatBusinessDate(from)} – ${formatBusinessDate(to)}`
  const empty = data.sales.lineCount === 0 && data.returns.count === 0

  return (
    <div className="rpt-report" data-testid="report-profit">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">FIN-05 · COGS &amp; gross profit</span>
          <h2>COGS &amp; gross profit — {period}</h2>
          <p className="rpt-lede">
            Accrual-basis gross profit from persisted lot-cost snapshots: revenue excludes GST, returns reverse revenue and COGS, and cash collection timing does not change the result. Operating
            expenses are not part of this report.
          </p>
        </div>
        <div className="rpt-head-actions">
          <StatusPill tone={data.cogsComplete ? 'good' : 'warn'}>{data.cogsComplete ? 'COGS complete' : `${formatCount(data.missingCostLineCount)} line(s) at zero cost`}</StatusPill>
          {canExport && <CsvLink path="/reports/profit" params={{ from, to }} label="Export profit by product CSV" />}
        </div>
      </div>

      {data.missingCostFlag && (
        <Alert tone="warning" title="Some sale lines have no captured cost">
          {formatCount(data.missingCostLineCount)} sale line(s) with positive quantity carry zero COGS ({formatPaise(data.missingCostAffectedPaise)} of taxable sales). They stay in revenue, COGS and gross
          profit at zero cost, so gross profit is incomplete until those lots carry a cost. Review the flagged lines below.
        </Alert>
      )}

      {empty ? (
        <EmptyState icon="reports" title="No sales or returns in this period">
          COGS and gross profit need at least one posted sale or credit note dated between {formatBusinessDate(from)} and {formatBusinessDate(to)}. Widen the date range or pick a business day with
          billing activity.
        </EmptyState>
      ) : (
        <>
          <div className="stat-grid rpt-metrics" aria-label="Profit summary">
            <MetricCard label="Net revenue (ex-tax)" value={formatPaise(data.revenueExTaxPaise)} detail={`Sales taxable ${formatPaise(data.sales.taxablePaise)} less returns ${formatPaise(data.returns.taxableReversedPaise)} · ${formatCount(data.sales.lineCount)} sold line(s)`} icon="reports" tone="good" />
            <MetricCard label="COGS" value={formatPaise(data.cogsPaise)} detail={`Lot-cost snapshot ${formatPaise(data.sales.cogsPaise)} less returns ${formatPaise(data.returns.cogsReversedPaise)} · not a cash payment`} icon="inventory" />
            <MetricCard label="Gross profit" value={formatPaise(data.grossProfitPaise)} detail={`Revenue less COGS · accrual basis · before operating expenses`} icon="sparkle" tone={data.grossProfitPaise < 0 ? 'warn' : 'good'} />
            <MetricCard label="Gross margin" value={formatBp(data.grossMarginBp)} detail={data.grossMarginBp === null ? 'Not defined while net revenue is zero' : `Gross profit ÷ net revenue · ${formatCount(data.returns.count)} return(s) reversed`} icon="dashboard" tone={data.grossMarginBp !== null && data.grossMarginBp < 0 ? 'warn' : 'neutral'} />
          </div>

          <section className="panel rpt-panel" aria-label="Profit breakdown">
            <div className="rpt-panel-head">
              <div>
                <span className="eyebrow">Drill-down</span>
                <h3>Profit breakdown</h3>
              </div>
              <div className="rpt-register-tabs" role="group" aria-label="Profit breakdown dimension">
                {DIMENSIONS.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className={`rpt-register-tab ${dimension === item.key ? 'rpt-register-tab-active' : ''}`}
                    aria-pressed={dimension === item.key}
                    onClick={() => setDimension(item.key)}
                  >
                    <span>{item.label}</span>
                    <span className="rpt-register-count">
                      {item.key === 'product'
                        ? formatCount(data.byProduct.length)
                        : item.key === 'invoice'
                          ? formatCount(data.byInvoice.length)
                          : item.key === 'supplier'
                            ? formatCount(data.bySupplier.length)
                            : formatCount(data.byLot.length)}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {dimension === 'product' &&
              (data.byProduct.length === 0 ? (
                <EmptyState icon="catalogue" title="No product profit rows in this period" />
              ) : (
                <div className="table-wrap">
                  <table className="data-table fin-table">
                    <thead>
                      <tr>
                        <th>SKU</th>
                        <th>Product</th>
                        <th className="fin-num">Qty net</th>
                        <th className="fin-num">Revenue (ex-tax)</th>
                        <th className="fin-num">COGS</th>
                        <th className="fin-num">Gross profit</th>
                        <th className="fin-num">Margin</th>
                        <th>Cost flag</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byProduct.map((row) => (
                        <tr key={row.productId}>
                          <td>
                            <strong>{row.skuCode ?? '—'}</strong>
                          </td>
                          <td>{row.productName ?? '—'}</td>
                          <td className="fin-num">{formatQty(row.qtyNetBase)}</td>
                          <td className="fin-num">{formatPaise(row.revenuePaise)}</td>
                          <td className="fin-num">{formatPaise(row.cogsPaise)}</td>
                          <td className={`fin-num ${row.grossProfitPaise < 0 ? 'fin-neg' : ''}`}>
                            <strong>{formatPaise(row.grossProfitPaise)}</strong>
                          </td>
                          <td className="fin-num">{marginBp(row.revenuePaise, row.grossProfitPaise)}</td>
                          <td>{row.missingCost ? <StatusPill tone="warn">Zero cost</StatusPill> : <span className="fin-muted">—</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

            {dimension === 'invoice' &&
              (data.byInvoice.length === 0 ? (
                <EmptyState icon="invoices" title="No invoice profit rows in this period" />
              ) : (
                <div className="table-wrap">
                  <table className="data-table fin-table">
                    <thead>
                      <tr>
                        <th>Invoice</th>
                        <th>Business date</th>
                        <th className="fin-num">Qty net</th>
                        <th className="fin-num">Revenue</th>
                        <th className="fin-num">COGS</th>
                        <th className="fin-num">Gross profit</th>
                        <th className="fin-num">Margin</th>
                        <th>Returns</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byInvoice.map((row) => (
                        <tr key={row.saleId}>
                          <td>
                            <strong>{row.invoiceNo}</strong>
                          </td>
                          <td>{formatBusinessDate(row.businessDate)}</td>
                          <td className="fin-num">{formatQty(row.qtyNetBase)}</td>
                          <td className="fin-num">{formatPaise(row.revenuePaise)}</td>
                          <td className="fin-num">{formatPaise(row.cogsPaise)}</td>
                          <td className={`fin-num ${row.grossProfitPaise < 0 ? 'fin-neg' : ''}`}>
                            <strong>{formatPaise(row.grossProfitPaise)}</strong>
                          </td>
                          <td className="fin-num">{marginBp(row.revenuePaise, row.grossProfitPaise)}</td>
                          <td>{row.hasReturns ? <StatusPill tone="warn">Returned</StatusPill> : <span className="fin-muted">—</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

            {dimension === 'supplier' &&
              (data.bySupplier.length === 0 ? (
                <EmptyState icon="suppliers" title="No supplier profit rows in this period" />
              ) : (
                <div className="table-wrap">
                  <table className="data-table fin-table">
                    <thead>
                      <tr>
                        <th>Supplier</th>
                        <th className="fin-num">Qty net</th>
                        <th className="fin-num">Revenue allocated</th>
                        <th className="fin-num">COGS</th>
                        <th className="fin-num">Gross profit</th>
                        <th className="fin-num">Margin</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.bySupplier.map((row) => (
                        <tr key={row.supplierId ?? 'unassigned'}>
                          <td>
                            <strong>{row.supplierName}</strong>
                          </td>
                          <td className="fin-num">{formatQty(row.qtyNetBase)}</td>
                          <td className="fin-num">{formatPaise(row.revenuePaise)}</td>
                          <td className="fin-num">{formatPaise(row.cogsPaise)}</td>
                          <td className={`fin-num ${row.grossProfitPaise < 0 ? 'fin-neg' : ''}`}>
                            <strong>{formatPaise(row.grossProfitPaise)}</strong>
                          </td>
                          <td className="fin-num">{marginBp(row.revenuePaise, row.grossProfitPaise)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

            {dimension === 'lot' &&
              (data.byLot.length === 0 ? (
                <EmptyState icon="inventory" title="No lot profit rows in this period" />
              ) : (
                <div className="table-wrap">
                  <table className="data-table fin-table">
                    <thead>
                      <tr>
                        <th>SKU / product</th>
                        <th>Batch</th>
                        <th>Expiry</th>
                        <th className="fin-num">Qty net</th>
                        <th className="fin-num">Revenue allocated</th>
                        <th className="fin-num">COGS</th>
                        <th className="fin-num">Gross profit</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.byLot.map((row) => (
                        <tr key={row.lotId}>
                          <td>
                            <strong>{row.skuCode ?? '—'}</strong>
                            <span className="fin-cell-sub">{row.productName ?? '—'}</span>
                          </td>
                          <td>{row.batchNo ?? '—'}</td>
                          <td>{row.expiryDate ? formatBusinessDate(row.expiryDate) : '—'}</td>
                          <td className="fin-num">{formatQty(row.qtyNetBase)}</td>
                          <td className="fin-num">{formatPaise(row.revenuePaise)}</td>
                          <td className="fin-num">{formatPaise(row.cogsPaise)}</td>
                          <td className={`fin-num ${row.grossProfitPaise < 0 ? 'fin-neg' : ''}`}>
                            <strong>{formatPaise(row.grossProfitPaise)}</strong>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ))}

            {data.missingCostFlag && data.missingCost.lines.length > 0 && (
              <details className="rpt-details" open>
                <summary>Sale lines flagged with zero captured COGS ({formatCount(data.missingCostLineCount)})</summary>
                <div className="table-wrap">
                  <table className="data-table fin-table">
                    <thead>
                      <tr>
                        <th>Invoice</th>
                        <th className="fin-num">Qty base</th>
                        <th className="fin-num">Taxable value</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.missingCost.lines.map((line) => (
                        <tr key={line.saleLineId}>
                          <td>
                            <strong>{line.invoiceNo}</strong>
                          </td>
                          <td className="fin-num">{formatQty(line.qtyBase)}</td>
                          <td className="fin-num">{formatPaise(line.taxablePaise)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            )}
          </section>
        </>
      )}

      <ReportNote>
        Generated {formatDateTime(data.generatedAt)} · period {formatBusinessDate(data.from)} – {formatBusinessDate(data.to)} · {data.basis} basis: COGS is the persisted lot-cost snapshot, not a cash
        payment; returns reverse revenue and COGS proportionally. Missing-cost lines are included at zero cost and flagged, so gross profit is incomplete while the flag is set. Cash collections and
        tender timing do not change revenue or COGS.
      </ReportNote>
    </div>
  )
}
