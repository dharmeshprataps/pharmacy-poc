import { useMemo, useState } from 'react'
import { api, errorMessage, formatBusinessDate, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import { ErrorPanel, formatMoney, formatNumber, formatQty, LoadingPanel, OpsEmpty, ReadOnlyNote, ResultMeta, SearchForm, SelectField, useApi } from '../components/Ops'
import { queryValue, setQueryParams } from '../persist'

interface ProductRule {
  id: string
  effectiveFrom: string
  hsn: string
  gstRateBp: number
  taxInclusive: boolean
  schedule: string
  prescriptionRequired: boolean
  classificationVerified: boolean
}

interface ProductSearchItem {
  id: string
  skuCode: string
  name: string
  strength: string | null
  dosageForm: string | null
  packLabel: string
  packSizeBase: number
  baseUnitLabel: string
  category: string | null
  rack: string | null
  status: 'active' | 'archived'
  totalSaleable: number
  totalReserved: number
  totalQuarantined: number
  totalBase: number
  lotCount: number
  nearestExpiry: string | null
  rule: ProductRule | null
  classificationStatus: 'verified' | 'unverified' | 'missing'
}

interface ProductSearchResult {
  items: ProductSearchItem[]
  total: number
  limit: number
  offset: number
  q: string | null
  status: string
  fuzzyFallback: boolean
  catalog: { unresolvedClassificationCount: number; totalProducts: number; activeProducts: number; businessDate: string }
}

interface ProductDetail {
  product: {
    id: string
    skuCode: string
    name: string
    brand: string | null
    genericName: string | null
    strength: string | null
    dosageForm: string | null
    manufacturer: string | null
    packLabel: string
    packSizeBase: number
    baseUnitLabel: string
    barcode: string | null
    category: string | null
    defaultRack: string | null
    splittable: boolean
    status: 'active' | 'archived'
    notes: string | null
  }
  units: Array<{ id: string; code: string; label: string; factorToBase: number; canSell: boolean; canPurchase: boolean; isDefaultSale: boolean; isDefaultPurchase: boolean }>
  currentRule: ProductRule | null
  stockSummary: {
    totalSaleableBase: number
    totalReservedBase: number
    totalQuarantinedBase: number
    totalExpiredBase: number
    totalBase: number
    saleableValuePaise: number
    lotCount: number
    nearestSaleableExpiry: string | null
    lots: Array<{
      id: string
      batchNo: string
      expiryDate: string
      rackDisplay: string
      balances: Record<string, number>
      totalBase: number
      saleableValuePaise: number
    }>
  }
  businessDate: string
  classificationStatus: 'verified' | 'unverified' | 'missing'
}

const SCHEDULE_OPTIONS = [
  { value: 'otc', label: 'OTC — over the counter' },
  { value: 'h', label: 'Schedule H — prescription required' },
  { value: 'h1', label: 'Schedule H1 — prescription + register' },
  { value: 'x', label: 'Schedule X — controlled' },
  { value: 'ndps', label: 'NDPS — controlled' },
  { value: 'unverified', label: 'Unverified — needs classification review' },
]

const SCHEDULE_LABELS: Record<string, string> = {
  otc: 'OTC',
  h: 'Schedule H',
  h1: 'Schedule H1',
  x: 'Schedule X',
  ndps: 'NDPS',
  unverified: 'Unverified',
}

function scheduleTone(schedule: string | undefined): 'good' | 'info' | 'warn' | 'bad' | 'neutral' {
  if (!schedule) return 'neutral'
  if (schedule === 'otc') return 'good'
  if (schedule === 'h') return 'info'
  if (schedule === 'h1') return 'warn'
  return 'bad'
}

function gstLabel(bp: number | undefined): string {
  if (bp === undefined) return '—'
  return `${Number((bp / 100).toFixed(2))}%`
}

const EMPTY_FORM = {
  skuCode: '',
  name: '',
  strength: '',
  dosageForm: '',
  packLabel: '',
  packSizeBase: '10',
  baseUnitLabel: 'tablet',
  hsn: '',
  gstPercent: '12',
  schedule: 'otc',
  category: '',
  defaultRack: '',
}

type FormState = typeof EMPTY_FORM

function validateProductForm(form: FormState): Record<string, string> {
  const errors: Record<string, string> = {}
  if (!/^[A-Za-z0-9._-]{2,40}$/.test(form.skuCode.trim())) errors.skuCode = 'SKU must be 2–40 characters: letters, digits, dot, underscore or hyphen.'
  if (form.name.trim().length < 2 || form.name.trim().length > 200) errors.name = 'Product name must be 2–200 characters.'
  if (!form.packLabel.trim()) errors.packLabel = 'Pack label is required (for example “Strip of 10 tablets”).'
  const pack = Number(form.packSizeBase)
  if (!Number.isInteger(pack) || pack < 1 || pack > 100000) errors.packSizeBase = 'Pack size must be a positive whole number of base units (1–100000).'
  if (!form.baseUnitLabel.trim()) errors.baseUnitLabel = 'Base unit label is required (for example “tablet”).'
  if (!/^(\d{4}|\d{6}|\d{8})$/.test(form.hsn.trim())) errors.hsn = 'HSN must be a 4, 6 or 8 digit code.'
  const gst = Number(form.gstPercent)
  if (form.gstPercent.trim() === '' || !Number.isFinite(gst) || gst < 0 || gst > 100) errors.gstPercent = 'GST rate must be a number between 0 and 100.'
  if (!SCHEDULE_OPTIONS.some((option) => option.value === form.schedule)) errors.schedule = 'Choose a classification schedule.'
  return errors
}

export default function CataloguePage({ user }: { user: User }) {
  const canManage = user.permissions.includes('catalog.manage')
  // `?q=` deep links (e.g. from the unknown-code recovery panel) and reloads keep the search.
  const [queryInput, setQueryInput] = useState(() => queryValue('q'))
  const [query, setQuery] = useState(() => queryValue('q'))
  const [status, setStatus] = useState<'active' | 'all'>('active')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [showCreate, setShowCreate] = useState(false)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [formErrors, setFormErrors] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState('')
  const [notice, setNotice] = useState('')

  const listPath = useMemo(() => {
    const params = new URLSearchParams({ status, limit: '50' })
    if (query.trim()) params.set('q', query.trim())
    return `/products?${params.toString()}`
  }, [query, status])

  const products = useApi<ProductSearchResult>(listPath)
  const detail = useApi<ProductDetail>(selectedId ? `/products/${encodeURIComponent(selectedId)}` : null)

  const update = (key: keyof FormState) => (value: string) => {
    setForm((prev) => ({ ...prev, [key]: value }))
    setFormErrors((prev) => {
      if (!prev[key]) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const applySearch = (next: string) => {
    setQueryInput(next)
    setQuery(next)
    setQueryParams({ q: next.trim() || null })
  }

  const clearSearch = () => {
    applySearch('')
  }

  const resetFilters = () => {
    clearSearch()
    setStatus('active')
  }

  const closeCreate = () => {
    setShowCreate(false)
    setSubmitError('')
    setFormErrors({})
  }

  const submitCreate = async (event: React.FormEvent) => {
    event.preventDefault()
    setSubmitError('')
    setNotice('')
    const errors = validateProductForm(form)
    setFormErrors(errors)
    if (Object.keys(errors).length > 0) return
    setSubmitting(true)
    try {
      const created = await api<ProductDetail>('/products', {
        method: 'POST',
        body: {
          skuCode: form.skuCode.trim(),
          name: form.name.trim(),
          strength: form.strength.trim() || null,
          dosageForm: form.dosageForm.trim() || null,
          packSizeBase: Number(form.packSizeBase),
          packLabel: form.packLabel.trim(),
          baseUnitLabel: form.baseUnitLabel.trim(),
          category: form.category.trim() || null,
          defaultRack: form.defaultRack.trim() || null,
          rule: { hsn: form.hsn.trim(), gstRateBp: Math.round(Number(form.gstPercent) * 100), schedule: form.schedule },
        },
      })
      setNotice(`Medicine “${created.product.name}” added to the catalogue.`)
      setForm(EMPTY_FORM)
      setShowCreate(false)
      setSelectedId(null)
      setQueryInput('')
      setQuery('')
      setStatus('active')
      products.reload()
    } catch (error) {
      setSubmitError(errorMessage(error))
    } finally {
      setSubmitting(false)
    }
  }

  const openRecord = (productId: string) => {
    setSelectedId(productId)
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  const showListError = products.error && !products.data
  const result = products.data
  const items = result?.items ?? []

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="MD-01 – MD-04 · SYS-11"
        title="Medicine catalogue"
        description="One record per saleable variant — strength, form, pack hierarchy, identifiers, classification and live stock context read from the local ledger."
        actions={
          canManage ? (
            <button type="button" className="btn btn-primary" onClick={() => (showCreate ? closeCreate() : setShowCreate(true))}>
              <Icon name={showCreate ? 'close' : 'plus'} size={17} /> {showCreate ? 'Close form' : 'Add medicine'}
            </button>
          ) : (
            <StatusPill tone="neutral">Read-only for your role</StatusPill>
          )
        }
      />

      {notice && (
        <Alert tone="success" title="Catalogue updated" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {!canManage && <ReadOnlyNote>Your role can search and view the catalogue. Adding medicines requires catalogue management access.</ReadOnlyNote>}

      {showCreate && canManage && (
        <section className="panel ops-panel" aria-label="Add medicine">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">New product master</span>
              <h3>Add a medicine variant</h3>
            </div>
            <button type="button" className="icon-button" onClick={closeCreate} aria-label="Close add medicine form">
              <Icon name="close" size={18} />
            </button>
          </div>
          <p className="panel-sub">
            Creates the product, its base/pack units, the initial classification rule effective from today and default stock policy. Stock is added only by receiving or an opening stock entry.
          </p>
          {submitError && (
            <Alert tone="error" title="The medicine was not created">
              {submitError}
            </Alert>
          )}
          <form className="inline-create-form" onSubmit={submitCreate} noValidate>
            <div className="form-grid">
              <Field label="SKU code" name="skuCode" value={form.skuCode} onChange={update('skuCode')} required placeholder="e.g. SYN-PARA-500" error={formErrors.skuCode} hint="Letters, digits, dot, underscore or hyphen." />
              <Field label="Medicine name" name="name" value={form.name} onChange={update('name')} required placeholder="e.g. Synthetic Paracetamol 500" error={formErrors.name} />
              <Field label="Strength" name="strength" value={form.strength} onChange={update('strength')} placeholder="e.g. 500 mg" />
              <Field label="Dosage form" name="dosageForm" value={form.dosageForm} onChange={update('dosageForm')} placeholder="e.g. Tablet" />
              <Field label="Pack label" name="packLabel" value={form.packLabel} onChange={update('packLabel')} required placeholder="e.g. Strip of 10 tablets" error={formErrors.packLabel} />
              <Field label="Pack size (base units)" name="packSizeBase" value={form.packSizeBase} onChange={update('packSizeBase')} required inputMode="numeric" error={formErrors.packSizeBase} hint="How many base units are in one pack." />
              <Field label="Base unit label" name="baseUnitLabel" value={form.baseUnitLabel} onChange={update('baseUnitLabel')} required placeholder="e.g. tablet" error={formErrors.baseUnitLabel} />
              <Field label="Category" name="category" value={form.category} onChange={update('category')} placeholder="e.g. Analgesic" />
              <Field label="HSN code" name="hsn" value={form.hsn} onChange={update('hsn')} required inputMode="numeric" placeholder="e.g. 30049099" error={formErrors.hsn} hint="4, 6 or 8 digits." />
              <Field label="GST rate (%)" name="gstPercent" value={form.gstPercent} onChange={update('gstPercent')} required inputMode="decimal" error={formErrors.gstPercent} hint="For example 12 for 12% GST." />
              <SelectField label="Classification schedule" name="schedule" value={form.schedule} onChange={update('schedule')} options={SCHEDULE_OPTIONS} required error={formErrors.schedule} hint="Non-OTC schedules require prescription review; classification stays unverified until reviewed." />
              <Field label="Default rack" name="defaultRack" value={form.defaultRack} onChange={update('defaultRack')} placeholder="e.g. A-04" />
            </div>
            <div className="form-actions">
              <button type="button" className="btn btn-ghost" onClick={closeCreate} disabled={submitting}>
                Cancel
              </button>
              <button type="submit" className="btn btn-primary" disabled={submitting}>
                {submitting ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="plus" size={16} />}
                {submitting ? 'Creating medicine…' : 'Create medicine'}
              </button>
            </div>
          </form>
        </section>
      )}

      {selectedId && (
        <section className="panel ops-panel ops-detail" aria-label="Medicine record">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Product record</span>
              <h3>{detail.data?.product.name ?? 'Loading medicine…'}</h3>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setSelectedId(null)}>
              <Icon name="close" size={15} /> Close record
            </button>
          </div>
          {detail.error && !detail.data && <ErrorPanel message={detail.error} onRetry={detail.reload} />}
          {detail.loading && !detail.data && <LoadingPanel label="Loading the medicine record…" />}
          {detail.data && (
            <>
              <div className="ops-fact-grid">
                <div><span>SKU</span><strong>{detail.data.product.skuCode}</strong></div>
                <div><span>Strength / form</span><strong>{[detail.data.product.strength, detail.data.product.dosageForm].filter(Boolean).join(' · ') || '—'}</strong></div>
                <div><span>Pack</span><strong>{detail.data.product.packLabel} · {detail.data.product.packSizeBase} {detail.data.product.baseUnitLabel}</strong></div>
                <div><span>Category</span><strong>{detail.data.product.category ?? '—'}</strong></div>
                <div><span>Default rack</span><strong>{detail.data.product.defaultRack ?? 'Unassigned'}</strong></div>
                <div><span>Barcode</span><strong>{detail.data.product.barcode ?? '—'}</strong></div>
                <div><span>Manufacturer</span><strong>{detail.data.product.manufacturer ?? '—'}</strong></div>
                <div><span>Splittable</span><strong>{detail.data.product.splittable ? 'Yes — loose base units can be sold' : 'No — whole packs only'}</strong></div>
              </div>
              <div className="ops-detail-cols">
                <div>
                  <h4 className="ops-subhead">Classification</h4>
                  <div className="ops-fact-list">
                    <div><span>Schedule</span><StatusPill tone={scheduleTone(detail.data.currentRule?.schedule)}>{SCHEDULE_LABELS[detail.data.currentRule?.schedule ?? ''] ?? 'Not classified'}</StatusPill></div>
                    <div><span>HSN</span><strong>{detail.data.currentRule?.hsn ?? '—'}</strong></div>
                    <div><span>GST</span><strong>{gstLabel(detail.data.currentRule?.gstRateBp)} {detail.data.currentRule?.taxInclusive ? '(inclusive)' : '(exclusive)'}</strong></div>
                    <div><span>Prescription</span><strong>{detail.data.currentRule?.prescriptionRequired ? 'Required' : 'Not required'}</strong></div>
                    <div><span>Classification status</span><StatusPill tone={detail.data.classificationStatus === 'verified' ? 'good' : 'warn'}>{detail.data.classificationStatus === 'verified' ? 'Verified' : detail.data.classificationStatus === 'missing' ? 'Missing' : 'Unverified'}</StatusPill></div>
                  </div>
                </div>
                <div>
                  <h4 className="ops-subhead">Stock on hand</h4>
                  <div className="ops-fact-list">
                    <div><span>Saleable</span><strong>{formatQty(detail.data.stockSummary.totalSaleableBase, detail.data.product.baseUnitLabel)}</strong></div>
                    <div><span>Reserved</span><strong>{formatQty(detail.data.stockSummary.totalReservedBase, detail.data.product.baseUnitLabel)}</strong></div>
                    <div><span>Quarantined</span><strong>{formatQty(detail.data.stockSummary.totalQuarantinedBase, detail.data.product.baseUnitLabel)}</strong></div>
                    <div><span>Saleable value</span><strong>{formatMoney(detail.data.stockSummary.saleableValuePaise)}</strong></div>
                    <div><span>Nearest expiry</span><strong>{formatBusinessDate(detail.data.stockSummary.nearestSaleableExpiry)}</strong></div>
                  </div>
                </div>
              </div>
              {detail.data.stockSummary.lots.length > 0 ? (
                <div className="table-wrap">
                  <table className="data-table">
                    <caption className="sr-only">Lots for {detail.data.product.name}</caption>
                    <thead>
                      <tr>
                        <th>Batch</th>
                        <th>Expiry</th>
                        <th>Rack</th>
                        <th>Saleable</th>
                        <th>Reserved</th>
                        <th>Quarantined</th>
                        <th>Total</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.data.stockSummary.lots.map((lot) => (
                        <tr key={lot.id}>
                          <td><strong>{lot.batchNo}</strong></td>
                          <td>{formatBusinessDate(lot.expiryDate)}</td>
                          <td>{lot.rackDisplay}</td>
                          <td>{formatNumber(lot.balances.saleable ?? 0)}</td>
                          <td>{formatNumber(lot.balances.reserved ?? 0)}</td>
                          <td>{formatNumber(lot.balances.quarantined ?? 0)}</td>
                          <td>{formatQty(lot.totalBase, detail.data?.product.baseUnitLabel ?? 'unit')}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <OpsEmpty icon="inventory" title="No stock lots for this medicine yet.">
                  Receiving or an opening stock entry will create the first lot. Nothing is fabricated here.
                </OpsEmpty>
              )}
            </>
          )}
        </section>
      )}

      <section className="panel ops-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Product master</span>
            <h3>Search medicines</h3>
          </div>
          {result && (
            <span className="panel-count">
              {formatNumber(result.catalog.activeProducts)} active · {formatNumber(result.catalog.totalProducts)} total
            </span>
          )}
        </div>

        {result && result.catalog.unresolvedClassificationCount > 0 && (
          <Alert tone="info">
            {result.catalog.unresolvedClassificationCount === 1
              ? '1 medicine still needs classification review. Search for “unverified” or open the record to see its current schedule.'
              : `${formatNumber(result.catalog.unresolvedClassificationCount)} medicines still need classification review. Search for “unverified” or open a record to see its current schedule.`}
          </Alert>
        )}

        <div className="ops-toolbar">
          <SearchForm label="Search medicines" value={queryInput} onChange={setQueryInput} onSubmit={() => applySearch(queryInput)} onClear={clearSearch} placeholder="Name, SKU, barcode or alias…" autoFocus />
          <SelectField
            label="Status"
            name="status"
            value={status}
            onChange={(value) => setStatus(value === 'all' ? 'all' : 'active')}
            options={[
              { value: 'active', label: 'Active medicines' },
              { value: 'all', label: 'Active + archived' },
            ]}
            className="ops-filter-field"
          />
        </div>

        {result && (
          <ResultMeta>
            Showing {formatNumber(items.length)} of {formatNumber(result.total)} medicine{result.total === 1 ? '' : 's'}
            {query.trim() ? ` for “${query.trim()}”` : ''}
            {result.fuzzyFallback ? ' — no exact match, showing spelling suggestions' : ''}.
          </ResultMeta>
        )}

        {showListError && <ErrorPanel message={products.error} onRetry={products.reload} />}
        {products.loading && !result && <LoadingPanel label="Loading the medicine catalogue…" />}
        {result && products.error && <Alert tone="warning" title="The catalogue could not be refreshed">{products.error}</Alert>}

        {result && items.length === 0 && (
          <OpsEmpty icon="catalogue" title="No medicines match this search.">
            {query.trim() ? <>Nothing in the catalogue matches “{query.trim()}”. Try a different name, SKU or barcode.</> : 'No medicines have been added to the catalogue yet.'}
            <span className="ops-empty-actions">
              <button type="button" className="btn btn-secondary btn-sm" onClick={resetFilters}>
                Clear filters
              </button>
            </span>
          </OpsEmpty>
        )}

        {result && items.length > 0 && (
          <div className="table-wrap">
            <table className="data-table ops-table">
              <caption className="sr-only">Medicine catalogue</caption>
              <thead>
                <tr>
                  <th>Medicine</th>
                  <th>SKU</th>
                  <th className="ops-hide-narrow">Classification</th>
                  <th className="ops-hide-narrow">Pack</th>
                  <th>Stock on hand</th>
                  <th>Rack</th>
                  <th className="table-actions">Record</th>
                </tr>
              </thead>
              <tbody>
                {items.map((product) => (
                  <tr key={product.id}>
                    <td>
                      <strong>{product.name}</strong>
                      <span className="cell-sub">{[product.strength, product.dosageForm].filter(Boolean).join(' · ') || '—'}</span>
                      {/* At 1024 / 125% the Classification and Pack columns fold away; keep the essentials here so the sticky medicine column still carries them. */}
                      <span className="cell-sub ops-narrow-only">
                        {product.packLabel} · {SCHEDULE_LABELS[product.rule?.schedule ?? ''] ?? 'Not classified'}
                      </span>
                    </td>
                    <td>
                      <code className="ops-code">{product.skuCode}</code>
                    </td>
                    <td className="ops-hide-narrow">
                      <StatusPill tone={scheduleTone(product.rule?.schedule)}>{SCHEDULE_LABELS[product.rule?.schedule ?? ''] ?? 'Not classified'}</StatusPill>
                      <span className="cell-sub">
                        {product.rule ? `HSN ${product.rule.hsn} · GST ${gstLabel(product.rule.gstRateBp)}` : 'No classification rule'}
                      </span>
                    </td>
                    <td className="ops-hide-narrow">
                      {product.packLabel}
                      <span className="cell-sub">
                        {product.packSizeBase} {product.baseUnitLabel}
                        {product.packSizeBase === 1 ? '' : 's'} per pack
                      </span>
                    </td>
                    <td>
                      {formatQty(product.totalSaleable, product.baseUnitLabel)} saleable
                      <span className="cell-sub">
                        {product.lotCount} lot{product.lotCount === 1 ? '' : 's'}
                        {product.nearestExpiry ? ` · nearest expiry ${formatBusinessDate(product.nearestExpiry)}` : ' · no expiry on hand'}
                      </span>
                    </td>
                    <td>{product.rack ?? 'Unassigned'}</td>
                    <td className="table-actions">
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => openRecord(product.id)} aria-label={`View ${product.name} record`}>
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
    </div>
  )
}
