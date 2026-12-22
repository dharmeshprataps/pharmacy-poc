import { useMemo, useState } from 'react'
import { formatBusinessDate } from '../api'
import { Icon } from '../components/Icons'
import { Alert, PageHeader, StatusPill } from '../components/Ui'
import { ErrorPanel, formatMoney, formatNumber, LoadingPanel, OpsEmpty, ReadOnlyNote, ResultMeta, SearchForm, SelectField, useApi } from '../components/Ops'

interface SupplierView {
  id: string
  code: string
  name: string
  gstin: string | null
  drugLicenceNo: string | null
  drugLicenceExpiry: string | null
  contactPerson: string | null
  phone: string | null
  email: string | null
  city: string | null
  state: string | null
  paymentTermsDays: number
  creditLimitPaise: number
  leadTimeDays: number
  returnWindowDays: number
  returnTermsVerified: boolean
  active: boolean
  notes: string | null
}

interface SupplierListResponse {
  items: SupplierView[]
  total: number
  q: string | null
}

export default function SuppliersPage() {
  const [queryInput, setQueryInput] = useState('')
  const [query, setQuery] = useState('')
  const [active, setActive] = useState<'all' | 'true' | 'false'>('all')

  const path = useMemo(() => {
    const params = new URLSearchParams({ active, limit: '100' })
    if (query.trim()) params.set('q', query.trim())
    return `/suppliers?${params.toString()}`
  }, [query, active])
  const suppliers = useApi<SupplierListResponse>(path)

  const data = suppliers.data
  const items = data?.items ?? []
  const verifiedCount = items.filter((supplier) => supplier.returnTermsVerified).length
  const activeCount = items.filter((supplier) => supplier.active).length

  const filtersActive = query.trim() !== '' || active !== 'all'
  const clearFilters = () => {
    setQueryInput('')
    setQuery('')
    setActive('all')
  }

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="PUR-01 · FIN-02 · EXP-04"
        title="Suppliers & payables"
        description="Supplier identity, licence details, payment terms and return windows. These terms drive reorder lead times and expiry return eligibility across the operational screens."
        actions={<StatusPill tone="neutral">Read-only view</StatusPill>}
      />

      <ReadOnlyNote>Supplier master data is shown read-only in this slice. Editing suppliers, payables and settlements stays in the purchasing and finance workflows.</ReadOnlyNote>

      <section className="panel ops-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Supplier master</span>
            <h3>Search suppliers</h3>
          </div>
          {data && <span className="panel-count">{formatNumber(data.total)} supplier{data.total === 1 ? '' : 's'}</span>}
        </div>

        <div className="ops-toolbar">
          <SearchForm
            label="Search suppliers"
            value={queryInput}
            onChange={setQueryInput}
            onSubmit={() => setQuery(queryInput)}
            onClear={() => {
              setQueryInput('')
              setQuery('')
            }}
            placeholder="Name, code, GSTIN or phone…"
          />
          <SelectField
            label="Status"
            name="supplierStatus"
            value={active}
            onChange={(value) => setActive(value === 'true' ? 'true' : value === 'false' ? 'false' : 'all')}
            options={[
              { value: 'all', label: 'Active + archived' },
              { value: 'true', label: 'Active suppliers' },
              { value: 'false', label: 'Archived suppliers' },
            ]}
            className="ops-filter-field"
          />
        </div>

        {data && (
          <>
            <ResultMeta>
              Showing {formatNumber(items.length)} of {formatNumber(data.total)} supplier{data.total === 1 ? '' : 's'}
              {query.trim() ? ` matching “${query.trim()}”` : ''}. {formatNumber(activeCount)} active on this page, {formatNumber(verifiedCount)} with verified return terms.
            </ResultMeta>
            <div className="ops-summary-strip" aria-label="Supplier summary">
              <div><span>Active suppliers</span><strong>{formatNumber(activeCount)}</strong></div>
              <div><span>Return terms verified</span><strong>{formatNumber(verifiedCount)}</strong></div>
              <div><span>Return terms unverified</span><strong>{formatNumber(items.filter((supplier) => !supplier.returnTermsVerified).length)}</strong></div>
              <div><span>Total credit limit on page</span><strong>{formatMoney(items.reduce((sum, supplier) => sum + supplier.creditLimitPaise, 0))}</strong></div>
            </div>
          </>
        )}

        {suppliers.error && !data && <ErrorPanel message={suppliers.error} onRetry={suppliers.reload} />}
        {suppliers.loading && !data && <LoadingPanel label="Loading suppliers…" />}
        {data && suppliers.error && <Alert tone="warning" title="Suppliers could not be refreshed">{suppliers.error}</Alert>}

        {data && items.length === 0 && (
          <OpsEmpty icon="suppliers" title={filtersActive ? 'No suppliers match these filters.' : 'No suppliers recorded yet.'}>
            {filtersActive ? 'Try another supplier name, code or status.' : 'Supplier records created in the purchasing workflow will appear here.'}
            {filtersActive && (
              <span className="ops-empty-actions">
                <button type="button" className="btn btn-secondary btn-sm" onClick={clearFilters}>
                  Clear filters
                </button>
              </span>
            )}
          </OpsEmpty>
        )}

        {data && items.length > 0 && (
          <div className="table-wrap">
            <table className="data-table ops-table">
              <caption className="sr-only">Suppliers</caption>
              <thead>
                <tr>
                  <th>Supplier</th>
                  <th>Contact</th>
                  <th>GSTIN &amp; licence</th>
                  <th>Payment &amp; credit</th>
                  <th>Reorder &amp; return terms</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {items.map((supplier) => (
                  <tr key={supplier.id}>
                    <td>
                      <strong>{supplier.name}</strong>
                      <span className="cell-sub"><code className="ops-code">{supplier.code}</code> · {[supplier.city, supplier.state].filter(Boolean).join(', ') || 'Location not recorded'}</span>
                    </td>
                    <td>
                      {supplier.contactPerson ?? '—'}
                      <span className="cell-sub">{[supplier.phone, supplier.email].filter(Boolean).join(' · ') || 'No contact details'}</span>
                    </td>
                    <td>
                      {supplier.gstin ? <code className="ops-code">{supplier.gstin}</code> : 'GSTIN not recorded'}
                      <span className="cell-sub">
                        {supplier.drugLicenceNo ? `Licence ${supplier.drugLicenceNo}` : 'No drug licence recorded'}
                        {supplier.drugLicenceExpiry ? ` · expires ${formatBusinessDate(supplier.drugLicenceExpiry)}` : ''}
                      </span>
                    </td>
                    <td>
                      {supplier.paymentTermsDays} day{supplier.paymentTermsDays === 1 ? '' : 's'}
                      <span className="cell-sub">Credit limit {formatMoney(supplier.creditLimitPaise)}</span>
                    </td>
                    <td>
                      Lead time {supplier.leadTimeDays} day{supplier.leadTimeDays === 1 ? '' : 's'} · return window {supplier.returnWindowDays} day{supplier.returnWindowDays === 1 ? '' : 's'}
                      <span className="cell-sub">
                        <StatusPill tone={supplier.returnTermsVerified ? 'good' : 'warn'}>{supplier.returnTermsVerified ? 'Return terms verified' : 'Return terms unverified'}</StatusPill>
                      </span>
                    </td>
                    <td>
                      <StatusPill tone={supplier.active ? 'good' : 'neutral'}>{supplier.active ? 'Active' : 'Archived'}</StatusPill>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
