import { useMemo, useState } from 'react'
import { formatBusinessDate, formatDateTime } from '../../api'
import { Alert, StatusPill } from '../../components/Ui'
import { formatBp, formatCount, formatPaise, humanToken } from '../../format'
import { CsvLink, EmptyState, ReportError, ReportLoading, ReportNote, useReport } from './common'

interface TaxRow {
  register: 'sales' | 'purchases' | 'sales_returns'
  documentType: 'sale_invoice' | 'purchase_invoice' | 'credit_note'
  documentNo: string
  documentDate: string
  originalInvoiceNo: string | null
  originalInvoiceDate: string | null
  storeGstin: string | null
  partyName: string
  partyGstin: string | null
  partyStateCode: string | null
  placeOfSupply: string | null
  hsn: string | null
  description: string | null
  taxRateBp: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  taxPaise: number
  totalPaise: number
  refundMode: string | null
}

interface TaxTotals {
  rows: number
  documents: number
  taxablePaise: number
  cgstPaise: number
  sgstPaise: number
  igstPaise: number
  taxPaise: number
  totalPaise: number
  reconciled: boolean
}

interface RegisterRecon {
  documentCount: number
  lineCount: number
  reconciles: boolean
  differences: Record<string, number>
}

interface TaxData {
  from: string
  to: string
  generatedAt: string
  registrationMode: string
  registration: { gstMode: string; gstin: string | null; stateCode: string | null; filing: string }
  limitations: string[]
  registers: {
    sales: { rows: TaxRow[]; totals: TaxTotals }
    purchases: { rows: TaxRow[]; totals: TaxTotals }
    returns: { rows: TaxRow[]; totals: TaxTotals }
  }
  reconciliation: { sales: RegisterRecon; purchases: RegisterRecon; returns: RegisterRecon; reconciles: boolean }
  csvColumns: string[]
}

type RegisterKey = 'sales' | 'purchases' | 'returns'

const REGISTER_META: Array<{ key: RegisterKey; label: string; emptyTitle: string; emptyHint: string }> = [
  { key: 'sales', label: 'Sales register', emptyTitle: 'No sales register lines in this period', emptyHint: 'Posted, non-voided sale lines dated in the selected period will appear here.' },
  { key: 'purchases', label: 'Purchase register', emptyTitle: 'No purchase register lines in this period', emptyHint: 'Posted purchase lines with an invoice date in the selected period will appear here.' },
  { key: 'returns', label: 'Credit notes', emptyTitle: 'No credit notes in this period', emptyHint: 'Sale returns dated in the selected period will appear here as credit notes.' },
]

function TotalsFooter({ totals, isReturns }: { totals: TaxTotals; isReturns: boolean }) {
  return (
    <tfoot>
      <tr>
        <td colSpan={isReturns ? 7 : 6}>
          <strong>
            Total · {formatCount(totals.rows)} line{totals.rows === 1 ? '' : 's'} · {formatCount(totals.documents)} document{totals.documents === 1 ? '' : 's'}
          </strong>
        </td>
        <td className="fin-num" />
        <td className="fin-num">
          <strong>{formatPaise(totals.taxablePaise)}</strong>
        </td>
        <td className="fin-num">
          <strong>{formatPaise(totals.cgstPaise)}</strong>
        </td>
        <td className="fin-num">
          <strong>{formatPaise(totals.sgstPaise)}</strong>
        </td>
        <td className="fin-num">
          <strong>{formatPaise(totals.igstPaise)}</strong>
        </td>
        {isReturns && <td className="fin-num" />}
        <td className="fin-num">
          <strong>{formatPaise(totals.totalPaise)}</strong>
        </td>
      </tr>
    </tfoot>
  )
}

function RegisterTable({ register, rows, totals }: { register: RegisterKey; rows: TaxRow[]; totals: TaxTotals }) {
  if (rows.length === 0) {
    const meta = REGISTER_META.find((item) => item.key === register)!
    return (
      <EmptyState icon="invoices" title={meta.emptyTitle}>
        {meta.emptyHint}
      </EmptyState>
    )
  }
  const isReturns = register === 'returns'
  return (
    <div className="table-wrap">
      <table className={`data-table fin-table rpt-tax-table ${isReturns ? 'rpt-tax-table-returns' : ''}`}>
        <thead>
          <tr>
            <th>Date</th>
            <th>Document</th>
            {isReturns && <th>Original invoice</th>}
            <th>Party</th>
            <th>GSTIN</th>
            <th>HSN</th>
            <th>Description</th>
            <th className="fin-num">Rate</th>
            <th className="fin-num">Taxable</th>
            <th className="fin-num">CGST</th>
            <th className="fin-num">SGST</th>
            <th className="fin-num">IGST</th>
            {isReturns && <th>Refund mode</th>}
            <th className="fin-num">Total</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={`${row.documentNo}-${index}`}>
              <td>{formatBusinessDate(row.documentDate)}</td>
              <td>
                <strong>{row.documentNo}</strong>
              </td>
              {isReturns && (
                <td>
                  {row.originalInvoiceNo ?? '—'}
                  {row.originalInvoiceDate ? <span className="fin-cell-sub">{formatBusinessDate(row.originalInvoiceDate)}</span> : null}
                </td>
              )}
              <td>
                {row.partyName}
                {row.partyStateCode ? <span className="fin-cell-sub">State {row.partyStateCode}</span> : null}
              </td>
              <td>{row.partyGstin ?? '—'}</td>
              <td>{row.hsn ?? '—'}</td>
              <td>{row.description ?? '—'}</td>
              <td className="fin-num">{formatBp(row.taxRateBp)}</td>
              <td className="fin-num">{formatPaise(row.taxablePaise)}</td>
              <td className="fin-num">{formatPaise(row.cgstPaise)}</td>
              <td className="fin-num">{formatPaise(row.sgstPaise)}</td>
              <td className="fin-num">{formatPaise(row.igstPaise)}</td>
              {isReturns && <td>{row.refundMode ? humanToken(row.refundMode) : '—'}</td>}
              <td className="fin-num">
                <strong>{formatPaise(row.totalPaise)}</strong>
              </td>
            </tr>
          ))}
        </tbody>
        <TotalsFooter totals={totals} isReturns={isReturns} />
      </table>
    </div>
  )
}

export default function TaxReport({ from, to, refreshKey, canExport }: { from: string; to: string; refreshKey: number; canExport: boolean }) {
  const [register, setRegister] = useState<RegisterKey>('sales')
  const url = useMemo(() => (from && to ? `/api/reports/tax?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}` : null), [from, to])
  const { state, reload } = useReport<TaxData>(url, refreshKey)

  if (state.status === 'loading' || state.status === 'idle') return <ReportLoading label="Loading the GST / tax register…" />
  if (state.status === 'error') return <ReportError title="The GST / tax register could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null

  const data = state.data
  const period = from === to ? formatBusinessDate(from) : `${formatBusinessDate(from)} – ${formatBusinessDate(to)}`
  const reasons: string[] = []
  if (!data.reconciliation.sales.reconciles) reasons.push('Sales register lines do not reconcile to the persisted sale headers.')
  if (!data.reconciliation.purchases.reconciles) reasons.push('Purchase register lines do not reconcile to the persisted purchase headers.')
  if (!data.reconciliation.returns.reconciles) reasons.push('Credit-note lines do not reconcile to the persisted return headers.')
  const active = data.registers[register]
  const allEmpty = data.registers.sales.rows.length === 0 && data.registers.purchases.rows.length === 0 && data.registers.returns.rows.length === 0

  return (
    <div className="rpt-report" data-testid="report-tax">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">FIN-04 · GST / tax register</span>
          <h2>GST register — {period}</h2>
          <p className="rpt-lede">
            Local bookkeeping register of sale invoices, purchase invoices and credit notes with persisted tax splits for {data.registration.gstin ? `GSTIN ${data.registration.gstin}` : 'this store'}. This
            is an export for review by a tax professional; it does not file or submit any GST return.
          </p>
        </div>
        <div className="rpt-head-actions">
          {canExport && <CsvLink path="/reports/tax" params={{ from, to }} label="Export GST register CSV" />}
        </div>
      </div>

      <section className="panel rpt-panel rpt-registration" aria-label="Registration and reconciliation">
        <div className="rpt-registration-grid">
          <div>
            <span className="fin-kpi-label">Registration mode</span>
            <strong>{humanToken(data.registration.gstMode)}</strong>
          </div>
          <div>
            <span className="fin-kpi-label">GSTIN</span>
            <strong>{data.registration.gstin ?? 'Not registered'}</strong>
          </div>
          <div>
            <span className="fin-kpi-label">State code</span>
            <strong>{data.registration.stateCode ?? '—'}</strong>
          </div>
          <div>
            <span className="fin-kpi-label">Overall reconciliation</span>
            <StatusPill tone={data.reconciliation.reconciles ? 'good' : 'bad'}>{data.reconciliation.reconciles ? 'All registers reconcile' : 'Check differences'}</StatusPill>
          </div>
        </div>
        <div className="rpt-meta-row">
          <span className="fin-chip">
            Sales · {formatCount(data.reconciliation.sales.lineCount)} lines · <StatusPill tone={data.reconciliation.sales.reconciles ? 'good' : 'bad'}>{data.reconciliation.sales.reconciles ? 'Reconciles' : 'Differs'}</StatusPill>
          </span>
          <span className="fin-chip">
            Purchases · {formatCount(data.reconciliation.purchases.lineCount)} lines ·{' '}
            <StatusPill tone={data.reconciliation.purchases.reconciles ? 'good' : 'bad'}>{data.reconciliation.purchases.reconciles ? 'Reconciles' : 'Differs'}</StatusPill>
          </span>
          <span className="fin-chip">
            Credit notes · {formatCount(data.reconciliation.returns.lineCount)} lines ·{' '}
            <StatusPill tone={data.reconciliation.returns.reconciles ? 'good' : 'bad'}>{data.reconciliation.returns.reconciles ? 'Reconciles' : 'Differs'}</StatusPill>
          </span>
        </div>
        {reasons.length > 0 && (
          <Alert tone="warning" title="Register totals need investigation">
            <ul className="rpt-def-list">
              {reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          </Alert>
        )}
        <p className="fin-muted fin-small">{data.registration.filing}</p>
      </section>

      {allEmpty ? (
        <EmptyState icon="invoices" title="No tax register rows in this period">
          There are no posted sale invoices, posted purchase invoices or credit notes dated between {formatBusinessDate(from)} and {formatBusinessDate(to)}. Widen the date range or pick a period with
          posted documents.
        </EmptyState>
      ) : (
        <section className="panel rpt-panel" aria-label="Tax register lines">
          <div className="rpt-register-tabs" role="group" aria-label="Register">
            {REGISTER_META.map((meta) => {
              const rows = data.registers[meta.key].rows
              return (
                <button
                  key={meta.key}
                  type="button"
                  className={`rpt-register-tab ${register === meta.key ? 'rpt-register-tab-active' : ''}`}
                  aria-pressed={register === meta.key}
                  onClick={() => setRegister(meta.key)}
                >
                  <span>{meta.label}</span>
                  <span className="rpt-register-count">{formatCount(rows.length)}</span>
                </button>
              )
            })}
            <span className="fin-muted fin-small rpt-register-hint">Rates are persisted GST rates (tax-inclusive billing is split at the line snapshot).</span>
          </div>
          <RegisterTable register={register} rows={active.rows} totals={active.totals} />
          <details className="rpt-details">
            <summary>Limitations and basis of this register</summary>
            <ul className="rpt-def-list">
              {data.limitations.map((limitation) => (
                <li key={limitation}>{limitation}</li>
              ))}
            </ul>
          </details>
          <details className="rpt-details">
            <summary>CSV columns ({data.csvColumns.length})</summary>
            <p className="rpt-mono">{data.csvColumns.join(', ')}</p>
          </details>
        </section>
      )}

      <ReportNote>
        Generated {formatDateTime(data.generatedAt)} · period {formatBusinessDate(data.from)} – {formatBusinessDate(data.to)} · Local bookkeeping register only: no online GST return is filed or implied; a tax
        professional must review it before real filing. See the limitations above for purchase-master and credit-note caveats.
      </ReportNote>
    </div>
  )
}
