import { useMemo, useState } from 'react'
import type { User } from '../api'
import { formatBusinessDate } from '../api'
import { Icon } from '../components/Icons'
import { Alert, PageHeader, StatusPill } from '../components/Ui'
import { daysBetween, ErrorPanel, formatMoney, formatNumber, formatQty, LoadingPanel, OpsEmpty, ResultMeta, SearchForm, SelectField, useApi } from '../components/Ops'

interface LotView {
  id: string
  productId: string
  product: {
    id: string
    skuCode: string
    name: string
    strength: string | null
    dosageForm: string | null
    packLabel: string
    packSizeBase: number
    baseUnitLabel: string
    defaultRack: string | null
    status: string
    barcode: string | null
  }
  batchNo: string
  expiryDate: string
  expiryPrecision: string
  mrpPaise: number
  rackDisplay: string
  balances: Record<string, number>
  totalBase: number
  saleableBase: number
  saleableValuePaise: number
  totalValuePaise: number
}

interface LotListResponse {
  items: LotView[]
  total: number
  limit: number
  offset: number
  businessDate: string
  totals: { saleableBase: number; totalBase: number; saleableValuePaise: number }
}

interface InventorySummary {
  businessDate: string
  totals: { qtyBase: number; valuePaise: number; saleableQtyBase: number; saleableValuePaise: number; lotCount: number; productCount: number }
  expiring: { expiredLots: number; within30DaysLots: number; within60DaysLots: number; within90DaysLots: number }
}

interface ProductOption {
  id: string
  name: string
  skuCode: string
}

const STATE_FILTERS: Array<{ id: string; label: string }> = [
  { id: 'all', label: 'All lots' },
  { id: 'saleable', label: 'Saleable' },
  { id: 'reserved', label: 'Reserved' },
  { id: 'quarantined', label: 'Quarantined' },
  { id: 'expired', label: 'Expired' },
  { id: 'recalled', label: 'Recalled' },
  { id: 'returned', label: 'Returned' },
  { id: 'in_transit', label: 'In transit' },
  { id: 'disposed', label: 'Disposed' },
]

const STATE_LABELS: Record<string, string> = {
  saleable: 'Saleable',
  reserved: 'Reserved',
  quarantined: 'Quarantined',
  expired: 'Expired',
  recalled: 'Recalled',
  returned: 'Returned',
  disposed: 'Disposed',
  in_transit: 'In transit',
}

function expiryTone(days: number): 'bad' | 'warn' | 'info' | 'neutral' {
  if (days < 0) return 'bad'
  if (days <= 30) return 'warn'
  if (days <= 90) return 'info'
  return 'neutral'
}

function expiryLabel(days: number): string {
  if (days < 0) return `Expired ${Math.abs(days)} day${Math.abs(days) === 1 ? '' : 's'} ago`
  if (days === 0) return 'Expires today'
  return `in ${days} day${days === 1 ? '' : 's'}`
}

export default function InventoryPage({ user }: { user: User }) {
  const [queryInput, setQueryInput] = useState('')
  const [query, setQuery] = useState('')
  const [state, setState] = useState('all')
  const [productId, setProductId] = useState('')

  const summary = useApi<InventorySummary>('/inventory/summary')
  const productOptions = useApi<{ items: ProductOption[] }>('/products?status=active&limit=100')

  const lotsPath = useMemo(() => {
    const params = new URLSearchParams({ limit: '100' })
    if (query.trim()) params.set('q', query.trim())
    if (state !== 'all') params.set('state', state)
    if (productId) params.set('productId', productId)
    return `/inventory/lots?${params.toString()}`
  }, [query, state, productId])
  const lots = useApi<LotListResponse>(lotsPath)

  const result = lots.data
  const items = result?.items ?? []
  const selectedProduct = productOptions.data?.items.find((product) => product.id === productId)

  const clearFilters = () => {
    setQueryInput('')
    setQuery('')
    setState('all')
    setProductId('')
  }

  const filtersActive = query.trim() !== '' || state !== 'all' || productId !== ''

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="INV-01 – INV-06"
        title="Inventory & lots"
        description="The batch-level stock ledger: saleable, reserved and quarantined quantities for every lot, read directly from the local database. Expiry days use the store business date."
        actions={<StatusPill tone="neutral">Read-only stock view</StatusPill>}
      />

      {summary.error && !summary.data && <ErrorPanel message={summary.error} onRetry={summary.reload} />}
      {summary.data && (
        <div className="stat-grid">
          <article className="stat-card">
            <div className="stat-top">
              <span className="stat-icon"><Icon name="inventory" size={20} /></span>
              <span className="stat-indicator stat-good" />
            </div>
            <div className="stat-label">Saleable stock</div>
            <div className="stat-value">{formatNumber(summary.data.totals.saleableQtyBase)}</div>
            <div className="stat-detail">base units across {formatNumber(summary.data.totals.productCount)} medicines and {formatNumber(summary.data.totals.lotCount)} lots</div>
          </article>
          <article className="stat-card">
            <div className="stat-top">
              <span className="stat-icon"><Icon name="reports" size={20} /></span>
              <span className="stat-indicator stat-neutral" />
            </div>
            <div className="stat-label">Saleable value</div>
            <div className="stat-value">{formatMoney(summary.data.totals.saleableValuePaise)}</div>
            <div className="stat-detail">at landed cost · all states total {formatMoney(summary.data.totals.valuePaise)}</div>
          </article>
          <article className="stat-card">
            <div className="stat-top">
              <span className="stat-icon"><Icon name="expiry" size={20} /></span>
              <span className={`stat-indicator ${summary.data.expiring.expiredLots > 0 ? 'stat-warn' : 'stat-neutral'}`} />
            </div>
            <div className="stat-label">Expiry watch</div>
            <div className="stat-value">
              {formatNumber(summary.data.expiring.within90DaysLots)} {summary.data.expiring.within90DaysLots === 1 ? 'lot' : 'lots'}
            </div>
            <div className="stat-detail">within 90 days · {formatNumber(summary.data.expiring.within30DaysLots)} within 30 days · {formatNumber(summary.data.expiring.expiredLots)} expired</div>
          </article>
          <article className="stat-card">
            <div className="stat-top">
              <span className="stat-icon"><Icon name="clock" size={20} /></span>
              <span className="stat-indicator stat-good" />
            </div>
            <div className="stat-label">Business date</div>
            <div className="stat-value ops-stat-date">{formatBusinessDate(summary.data.businessDate)}</div>
            <div className="stat-detail">expiry buckets and FEFO eligibility are calculated for this date</div>
          </article>
        </div>
      )}

      <section className="panel ops-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Lot ledger</span>
            <h3>Lots and balances</h3>
          </div>
          {result && (
            <span className="panel-count">
              {formatNumber(result.total)} lot{result.total === 1 ? '' : 's'} · {formatQty(result.totals.saleableBase, 'unit')} saleable
            </span>
          )}
        </div>

        <div className="ops-toolbar">
          <SearchForm
            label="Search lots"
            value={queryInput}
            onChange={setQueryInput}
            onSubmit={() => setQuery(queryInput)}
            onClear={() => {
              setQueryInput('')
              setQuery('')
            }}
            placeholder="Medicine, SKU, batch or rack…"
          />
          <SelectField
            label="Medicine"
            name="productId"
            value={productId}
            onChange={setProductId}
            options={[{ value: '', label: 'All medicines' }, ...(productOptions.data?.items ?? []).map((product) => ({ value: product.id, label: `${product.name} — ${product.skuCode}` }))]}
            className="ops-filter-field ops-filter-wide"
          />
        </div>

        <div className="ops-chip-row" role="group" aria-label="Filter lots by stock state">
          {STATE_FILTERS.map((filter) => (
            <button key={filter.id} type="button" className={`ops-chip ${state === filter.id ? 'ops-chip-active' : ''}`} aria-pressed={state === filter.id} onClick={() => setState(filter.id)}>
              {filter.label}
            </button>
          ))}
        </div>

        {result && (
          <ResultMeta>
            Showing {formatNumber(items.length)} of {formatNumber(result.total)} lot{result.total === 1 ? '' : 's'}
            {selectedProduct ? ` for ${selectedProduct.name}` : ''}
            {state !== 'all' ? ` with ${STATE_LABELS[state]?.toLowerCase() ?? state} stock` : ''}
            {query.trim() ? ` matching “${query.trim()}”` : ''}. Total saleable value on this page: {formatMoney(result.totals.saleableValuePaise)}.
          </ResultMeta>
        )}

        {lots.error && !result && <ErrorPanel message={lots.error} onRetry={lots.reload} />}
        {lots.loading && !result && <LoadingPanel label="Loading stock lots…" />}
        {result && lots.error && <Alert tone="warning" title="The lot list could not be refreshed">{lots.error}</Alert>}

        {result && items.length === 0 && (
          <OpsEmpty icon="inventory" title="No lots match these filters.">
            {filtersActive ? 'Try another medicine, state or search term. Zero-stock lots are hidden unless they still carry a balance.' : 'No stock lots exist in the ledger yet.'}
            {filtersActive && (
              <span className="ops-empty-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={clearFilters}>
                  Clear filters
                </button>
              </span>
            )}
          </OpsEmpty>
        )}

        {result && items.length > 0 && (
          <div className="table-wrap">
            <table className="data-table ops-table">
              <caption className="sr-only">Stock lots</caption>
              <thead>
                <tr>
                  <th>Medicine</th>
                  <th>Batch</th>
                  <th>Expiry</th>
                  <th>Rack</th>
                  <th>State balances</th>
                  <th>Total</th>
                  <th>Value</th>
                </tr>
              </thead>
              <tbody>
                {items.map((lot) => {
                  const unit = lot.product.baseUnitLabel
                  const days = daysBetween(result.businessDate, lot.expiryDate)
                  const balances = Object.entries(lot.balances).filter(([, qty]) => qty > 0)
                  return (
                    <tr key={lot.id}>
                      <td>
                        <strong>{lot.product.name}</strong>
                        <span className="cell-sub">
                          {[lot.product.strength, lot.product.dosageForm].filter(Boolean).join(' · ') || lot.product.skuCode} · {lot.product.packLabel}
                        </span>
                      </td>
                      <td><code className="ops-code">{lot.batchNo}</code></td>
                      <td>
                        {formatBusinessDate(lot.expiryDate)}
                        <span className="cell-sub">
                          <StatusPill tone={expiryTone(days)}>{expiryLabel(days)}</StatusPill>
                        </span>
                      </td>
                      <td>{lot.rackDisplay}</td>
                      <td>
                        <div className="ops-state-list">
                          {balances.length === 0 && <span className="cell-muted">No balance</span>}
                          {balances.map(([key, qty]) => (
                            <span key={key} className={`ops-state-tag ops-state-${key}`}>
                              {STATE_LABELS[key] ?? key} {formatNumber(qty)}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        <strong>{formatQty(lot.totalBase, unit)}</strong>
                      </td>
                      <td>{formatMoney(lot.totalValuePaise)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
