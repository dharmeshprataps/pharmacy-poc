import { useEffect, useMemo, useState } from 'react'
import type { User } from '../api'
import { ApiError, api, errorCode, errorMessage, formatBusinessDate } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import { CheckboxField, ErrorPanel, formatMoney, LoadingPanel, OpsEmpty, ReadOnlyNote, SearchForm, SelectField, TextAreaField, useApi } from '../components/Ops'

/**
 * STK-01 — owner screen for wholesale PTR / party / company price-basis rules, paid+free
 * trade schemes and the explicit synthetic scheme-GST policy gate. Mutations need
 * `wholesale.rule.manage` (owner only); every role can read via catalog.read.
 */
interface RuleView {
  id: string
  code: string
  name: string
  basis: 'ptr' | 'wholesale_rate' | 'party_price'
  basisLabel: string
  customerId: string | null
  customerName: string | null
  customerCategory: string | null
  productId: string | null
  productName: string | null
  productCategory: string | null
  company: string | null
  ratePaise: number
  rateUnitCode: string
  discountBp: number
  priority: number
  effectiveFrom: string
  effectiveTo: string | null
  state: 'active' | 'scheduled' | 'expired' | 'archived'
  status: 'active' | 'archived'
  notes: string | null
  why: string
  createdAt: string
  updatedAt: string
}
interface SchemeView {
  id: string
  code: string
  name: string
  customerId: string | null
  customerName: string | null
  customerCategory: string | null
  productId: string | null
  productName: string | null
  productCategory: string | null
  company: string | null
  applyUnitCode: string
  paidQtyUnits: number
  freeQtyUnits: number
  priority: number
  effectiveFrom: string
  effectiveTo: string | null
  state: 'active' | 'scheduled' | 'expired' | 'archived'
  status: 'active' | 'archived'
  notes: string | null
  why: string
  createdAt: string
  updatedAt: string
}
interface ListResponse<T> {
  items: T[]
  total: number
  limit: number
  offset: number
  businessDate: string
}
interface PolicyView {
  configured: boolean
  schemeGstPolicy: 'zero_value_free_supply' | null
  policyLabel: string | null
  policyReference: string | null
  policyAttestedBy: string | null
  policyAttestedAt: string | null
  supportedPolicies: Array<{ value: string; label: string }>
  updatedAt: string | null
  message: string
}
interface Option {
  id: string
  name: string
  type?: string
  customerCategory?: string | null
}

const EMPTY_RULE = {
  code: '',
  name: '',
  basis: 'ptr' as RuleView['basis'],
  customerId: '',
  customerCategory: '',
  productId: '',
  productCategory: '',
  company: '',
  rateRupees: '',
  rateUnitCode: 'pack',
  discountPercent: '',
  priority: '100',
  effectiveFrom: '',
  effectiveTo: '',
  notes: '',
}
const EMPTY_SCHEME = {
  code: '',
  name: '',
  customerId: '',
  customerCategory: '',
  productId: '',
  productCategory: '',
  company: '',
  applyUnitCode: 'pack',
  paidQtyUnits: '',
  freeQtyUnits: '',
  priority: '100',
  effectiveFrom: '',
  effectiveTo: '',
  notes: '',
}

function addDays(dateIso: string, days: number): string {
  const d = new Date(`${dateIso}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
function rupees(raw: string): number | null {
  const cleaned = raw.replace(/[₹,\s]/g, '')
  if (cleaned === '') return null
  if (!/^\d+(\.\d{1,2})?$/.test(cleaned)) return NaN
  return Math.round(Number(cleaned) * 100)
}
function stateTone(state: string): 'good' | 'warn' | 'bad' | 'neutral' | 'info' {
  if (state === 'active') return 'good'
  if (state === 'scheduled') return 'info'
  if (state === 'expired') return 'warn'
  if (state === 'archived') return 'bad'
  return 'neutral'
}

export default function WholesalePricingPage({ user }: { user: User }) {
  const canManage = user.permissions.includes('wholesale.rule.manage')
  const [tab, setTab] = useState<'rules' | 'schemes' | 'policy'>('rules')
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)
  const [rulesQ, setRulesQ] = useState('')
  const [rulesQuery, setRulesQuery] = useState('')
  const [schemesQ, setSchemesQ] = useState('')
  const [schemesQuery, setSchemesQuery] = useState('')
  const rules = useApi<ListResponse<RuleView>>(`/wholesale/price-rules?limit=100${rulesQuery.trim() ? `&q=${encodeURIComponent(rulesQuery.trim())}` : ''}`)
  const schemes = useApi<ListResponse<SchemeView>>(`/wholesale/schemes?limit=100${schemesQuery.trim() ? `&q=${encodeURIComponent(schemesQuery.trim())}` : ''}`)
  const settings = useApi<PolicyView>('/wholesale/settings')
  const products = useApi<{ items: Array<{ id: string; name: string; skuCode: string }> }>('/products?status=active&limit=100')
  const customers = useApi<{ items: Option[] }>('/customers?limit=200')
  const bizDate = rules.data?.businessDate ?? ''

  const [ruleFormOpen, setRuleFormOpen] = useState(false)
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null)
  const [ruleForm, setRuleForm] = useState({ ...EMPTY_RULE })
  const [ruleError, setRuleError] = useState('')
  const [schemeFormOpen, setSchemeFormOpen] = useState(false)
  const [editingSchemeId, setEditingSchemeId] = useState<string | null>(null)
  const [schemeForm, setSchemeForm] = useState({ ...EMPTY_SCHEME })
  const [schemeError, setSchemeError] = useState('')
  const [policyValue, setPolicyValue] = useState('')
  const [policyRef, setPolicyRef] = useState('')
  const [attestation, setAttestation] = useState(false)
  const [policyError, setPolicyError] = useState('')

  useEffect(() => {
    if (settings.data) {
      setPolicyValue(settings.data.schemeGstPolicy ?? '')
      setPolicyRef(settings.data.policyReference ?? '')
      setAttestation(false)
    }
  }, [settings.data])

  const reloadAll = () => {
    rules.reload()
    schemes.reload()
    settings.reload()
  }
  const openNewRule = () => {
    setEditingRuleId(null)
    setRuleForm({ ...EMPTY_RULE, effectiveFrom: bizDate, effectiveTo: bizDate ? addDays(bizDate, 90) : '' })
    setRuleError('')
    setRuleFormOpen(true)
  }
  const openEditRule = (r: RuleView) => {
    setEditingRuleId(r.id)
    setRuleForm({
      code: r.code,
      name: r.name,
      basis: r.basis,
      customerId: r.customerId ?? '',
      customerCategory: r.customerCategory ?? '',
      productId: r.productId ?? '',
      productCategory: r.productCategory ?? '',
      company: r.company ?? '',
      rateRupees: (r.ratePaise / 100).toFixed(2),
      rateUnitCode: r.rateUnitCode,
      discountPercent: r.discountBp ? String(r.discountBp / 100) : '',
      priority: String(r.priority),
      effectiveFrom: r.effectiveFrom,
      effectiveTo: r.effectiveTo ?? '',
      notes: r.notes ?? '',
    })
    setRuleError('')
    setRuleFormOpen(true)
  }
  const openNewScheme = () => {
    setEditingSchemeId(null)
    setSchemeForm({ ...EMPTY_SCHEME, effectiveFrom: bizDate, effectiveTo: bizDate ? addDays(bizDate, 90) : '' })
    setSchemeError('')
    setSchemeFormOpen(true)
  }
  const openEditScheme = (s: SchemeView) => {
    setEditingSchemeId(s.id)
    setSchemeForm({
      code: s.code,
      name: s.name,
      customerId: s.customerId ?? '',
      customerCategory: s.customerCategory ?? '',
      productId: s.productId ?? '',
      productCategory: s.productCategory ?? '',
      company: s.company ?? '',
      applyUnitCode: s.applyUnitCode,
      paidQtyUnits: String(s.paidQtyUnits),
      freeQtyUnits: String(s.freeQtyUnits),
      priority: String(s.priority),
      effectiveFrom: s.effectiveFrom,
      effectiveTo: s.effectiveTo ?? '',
      notes: s.notes ?? '',
    })
    setSchemeError('')
    setSchemeFormOpen(true)
  }

  async function submitRule(event: React.FormEvent) {
    event.preventDefault()
    setRuleError('')
    setNotice('')
    const ratePaise = rupees(ruleForm.rateRupees)
    if (ratePaise === null || Number.isNaN(ratePaise) || ratePaise <= 0) return setRuleError('Enter a positive rate in rupees (e.g. 330.00). Zero/invalid rates are refused — there is no MRP fallback.')
    const disc = ruleForm.discountPercent.trim() === '' ? 0 : Number(ruleForm.discountPercent)
    if (!Number.isFinite(disc) || disc < 0 || disc > 100) return setRuleError('Trade discount percent must be between 0 and 100.')
    if (!ruleForm.code.trim() || !ruleForm.name.trim()) return setRuleError('Code and name are required.')
    if (!ruleForm.effectiveFrom) return setRuleError('Effective-from is required.')
    if (ruleForm.customerId && ruleForm.customerCategory.trim()) return setRuleError('Choose either a specific party or a customer category, not both.')
    if (ruleForm.productId && (ruleForm.productCategory.trim() || ruleForm.company.trim())) return setRuleError('Choose either a specific product, a product category or a company, not more than one.')
    if (ruleForm.productCategory.trim() && ruleForm.company.trim()) return setRuleError('Choose either a product category or a company, not both.')
    const body: Record<string, unknown> = {
      code: ruleForm.code.trim().toUpperCase(),
      name: ruleForm.name.trim(),
      basis: ruleForm.basis,
      customerId: ruleForm.customerId || null,
      customerCategory: ruleForm.customerCategory.trim() || null,
      productId: ruleForm.productId || null,
      productCategory: ruleForm.productCategory.trim() || null,
      company: ruleForm.company.trim() || null,
      ratePaise,
      rateUnitCode: ruleForm.rateUnitCode.trim().toLowerCase() || 'pack',
      discountBp: Math.round(disc * 100),
      priority: Number(ruleForm.priority) || 0,
      effectiveFrom: ruleForm.effectiveFrom,
      effectiveTo: ruleForm.effectiveTo || null,
      notes: ruleForm.notes.trim() || null,
    }
    setBusy(true)
    try {
      if (editingRuleId) await api(`/wholesale/price-rules/${editingRuleId}`, { method: 'PATCH', body })
      else await api('/wholesale/price-rules', { method: 'POST', body })
      setNotice(`Price rule ${String(body.code)} ${editingRuleId ? 'updated' : 'created'}.`)
      setRuleFormOpen(false)
      setEditingRuleId(null)
      reloadAll()
    } catch (error) {
      setRuleError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  async function submitScheme(event: React.FormEvent) {
    event.preventDefault()
    setSchemeError('')
    setNotice('')
    const paid = Number(ruleFormSchemePaid())
    const free = Number(schemeForm.freeQtyUnits)
    if (!schemeForm.code.trim() || !schemeForm.name.trim()) return setSchemeError('Code and name are required.')
    if (!Number.isInteger(paid) || paid <= 0) return setSchemeError('Paid quantity must be a positive whole number of apply units (e.g. 10).')
    if (!Number.isInteger(free) || free <= 0) return setSchemeError('Free quantity must be a positive whole number of apply units (e.g. 1). Free units are a trade scheme, never silent.')
    if (!schemeForm.applyUnitCode.trim()) return setSchemeError('Apply unit is required (e.g. pack or box).')
    if (!schemeForm.effectiveFrom) return setSchemeError('Effective-from is required.')
    if (schemeForm.customerId && schemeForm.customerCategory.trim()) return setSchemeError('Choose either a specific party or a customer category, not both.')
    if (schemeForm.productId && (schemeForm.productCategory.trim() || schemeForm.company.trim())) return setSchemeError('Choose either a specific product, a product category or a company, not more than one.')
    if (schemeForm.productCategory.trim() && schemeForm.company.trim()) return setSchemeError('Choose either a product category or a company, not both.')
    const body: Record<string, unknown> = {
      code: schemeForm.code.trim().toUpperCase(),
      name: schemeForm.name.trim(),
      customerId: schemeForm.customerId || null,
      customerCategory: schemeForm.customerCategory.trim() || null,
      productId: schemeForm.productId || null,
      productCategory: schemeForm.productCategory.trim() || null,
      company: schemeForm.company.trim() || null,
      applyUnitCode: schemeForm.applyUnitCode.trim().toLowerCase(),
      paidQtyUnits: paid,
      freeQtyUnits: free,
      priority: Number(schemeForm.priority) || 0,
      effectiveFrom: schemeForm.effectiveFrom,
      effectiveTo: schemeForm.effectiveTo || null,
      notes: schemeForm.notes.trim() || null,
    }
    setBusy(true)
    try {
      if (editingSchemeId) await api(`/wholesale/schemes/${editingSchemeId}`, { method: 'PATCH', body })
      else await api('/wholesale/schemes', { method: 'POST', body })
      setNotice(`Trade scheme ${String(body.code)} ${editingSchemeId ? 'updated' : 'created'}.`)
      setSchemeFormOpen(false)
      setEditingSchemeId(null)
      reloadAll()
    } catch (error) {
      setSchemeError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }
  function ruleFormSchemePaid(): string {
    return schemeForm.paidQtyUnits
  }

  async function archiveRule(r: RuleView) {
    setActionError('')
    setBusy(true)
    try {
      await api(`/wholesale/price-rules/${r.id}/archive`, { method: 'POST', body: {} })
      setNotice(`Price rule ${r.code} archived (history keeps the snapshot; archived rules never price a sale).`)
      reloadAll()
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }
  async function archiveScheme(s: SchemeView) {
    setActionError('')
    setBusy(true)
    try {
      await api(`/wholesale/schemes/${s.id}/archive`, { method: 'POST', body: {} })
      setNotice(`Trade scheme ${s.code} archived (free units are never applied from an archived scheme).`)
      reloadAll()
    } catch (error) {
      setActionError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }
  async function savePolicy(event: React.FormEvent) {
    event.preventDefault()
    setPolicyError('')
    setNotice('')
    setBusy(true)
    try {
      await api('/wholesale/settings', { method: 'PUT', body: { schemeGstPolicy: policyValue || null, policyReference: policyValue ? policyRef.trim() || null : null, attestation: policyValue ? attestation : false } })
      setNotice(policyValue ? 'Scheme GST policy recorded — free trade-scheme units can now be billed (synthetic policy; not tax advice).' : 'Scheme GST policy cleared — free trade-scheme units are blocked again.')
      settings.reload()
    } catch (error) {
      setPolicyError(`${errorMessage(error)}${errorCode(error) ? ` [${errorCode(error)}]` : ''}`)
    } finally {
      setBusy(false)
    }
  }

  const ruleItems = rules.data?.items ?? []
  const schemeItems = schemes.data?.items ?? []
  const customerOptions = customers.data?.items ?? []
  const productOptions = products.data?.items ?? []
  const policy = settings.data

  return (
    <div className="ops-page">
      <PageHeader
        eyebrow="STK-01 · Wholesale trade pricing"
        title="Wholesale pricing & schemes"
        description="Owner-managed effective-dated wholesale price-basis rules (PTR / approved wholesale rate / party price) with deterministic precedence, paid+free trade schemes (explicit opt-in, whole multiples), and the synthetic scheme-GST valuation policy gate. Retail POS-11 offers never apply to wholesale lines; neither wholesale mode nor these settings change the retail quick-sale defaults."
        actions={canManage ? undefined : <StatusPill tone="neutral">Read-only for your role</StatusPill>}
      />
      {notice && <Alert tone="success" title="Saved" onDismiss={() => setNotice('')}>{notice}</Alert>}
      {actionError && <Alert tone="error" title="The action was not completed" onDismiss={() => setActionError('')}>{actionError}</Alert>}
      {!canManage && <ReadOnlyNote>Wholesale price rules, trade schemes and the scheme GST policy are owner-authorized (wholesale.rule.manage). Your role can view them; billing in wholesale mode uses the normal sale.create permission.</ReadOnlyNote>}

      <div className="ops-tabs" role="tablist" aria-label="Wholesale pricing sections">
        <button type="button" role="tab" aria-selected={tab === 'rules'} className={`ops-tab ${tab === 'rules' ? 'active' : ''}`} onClick={() => setTab('rules')}>
          <Icon name="offers" size={16} /> Price-basis rules <span className="ops-tab-count">{rules.data?.total ?? 0}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'schemes'} className={`ops-tab ${tab === 'schemes' ? 'active' : ''}`} onClick={() => setTab('schemes')}>
          <Icon name="invoices" size={16} /> Paid + free trade schemes <span className="ops-tab-count">{schemes.data?.total ?? 0}</span>
        </button>
        <button type="button" role="tab" aria-selected={tab === 'policy'} className={`ops-tab ${tab === 'policy' ? 'active' : ''}`} onClick={() => setTab('policy')}>
          <Icon name="shield" size={16} /> Scheme GST policy <StatusPill tone={policy?.configured ? 'good' : 'warn'}>{policy?.configured ? 'Configured' : 'Unconfigured'}</StatusPill>
        </button>
      </div>

      {tab === 'rules' && (
        <>
          {canManage && (
            <div className="ops-toolbar">
              <button type="button" className="btn btn-primary" onClick={() => (ruleFormOpen ? setRuleFormOpen(false) : openNewRule())}>
                <Icon name={ruleFormOpen ? 'close' : 'plus'} size={16} /> {ruleFormOpen ? 'Close rule form' : 'New price rule'}
              </button>
              <span className="cell-sub">Precedence: party-specific (customer id &gt; customer category) &gt; product-specific &gt; product category &gt; company (manufacturer) &gt; store default. Ties: priority desc, effective-from desc, code asc. No rule → WHOLESALE_RATE_UNRESOLVED (never MRP fallback).</span>
            </div>
          )}
          {ruleFormOpen && canManage && (
            <section className="panel ops-panel" aria-label="Price rule form">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">{editingRuleId ? 'Edit price rule' : 'New wholesale price-basis rule'}</span>
                  <h3>{editingRuleId ? 'Edit price rule' : 'Create a price rule'}</h3>
                </div>
              </div>
              <p className="panel-sub">Rate is stored per <strong>rate unit</strong> (e.g. PTR per pack) and converted exactly to the line's sale unit (e.g. box/case of 12) with shared pack factors + roundHalfUp. Leave party selectors empty for a generic rule; leave product selectors empty for a store default. A trade discount is a percent of the paid gross and is authorized like an offer (excluded from cashier manual-discount thresholds).</p>
              {ruleError && <Alert tone="error" title="The price rule was not saved">{ruleError}</Alert>}
              <form onSubmit={submitRule} noValidate>
                <div className="form-grid">
                  <Field label="Rule code" name="wrCode" value={ruleForm.code} onChange={(v) => setRuleForm((p) => ({ ...p, code: v }))} required placeholder="e.g. PTR-VITC-PARTY" hint="2–40 chars: letters/digits/dot/dash/plus/underscore; unique per store." />
                  <Field label="Rule name" name="wrName" value={ruleForm.name} onChange={(v) => setRuleForm((p) => ({ ...p, name: v }))} required placeholder="e.g. Stockist PTR — Vitamin C" />
                  <SelectField label="Price basis" name="wrBasis" value={ruleForm.basis} onChange={(v) => setRuleForm((p) => ({ ...p, basis: v as RuleView['basis'] }))} options={[{ value: 'ptr', label: 'PTR (price to retailer)' }, { value: 'wholesale_rate', label: 'Approved wholesale rate' }, { value: 'party_price', label: 'Permitted party price' }]} hint="The basis label is snapshotted on every invoice line." />
                  <Field label="Rate ₹ per rate unit" name="wrRate" value={ruleForm.rateRupees} onChange={(v) => setRuleForm((p) => ({ ...p, rateRupees: v }))} inputMode="decimal" required placeholder="e.g. 330.00" />
                  <Field label="Rate unit (pack / box / base unit code)" name="wrRateUnit" value={ruleForm.rateUnitCode} onChange={(v) => setRuleForm((p) => ({ ...p, rateUnitCode: v }))} required placeholder="pack" hint="Must be a sellable unit of the product (e.g. pack, box; for syrups box = 12 bottles)." />
                  <Field label="Trade discount % (optional)" name="wrDiscount" value={ruleForm.discountPercent} onChange={(v) => setRuleForm((p) => ({ ...p, discountPercent: v }))} inputMode="decimal" placeholder="e.g. 5" hint="Percent of paid gross; snapshotted with the rule." />
                  <Field label="Priority (higher wins ties)" name="wrPriority" value={ruleForm.priority} onChange={(v) => setRuleForm((p) => ({ ...p, priority: v }))} inputMode="numeric" />
                  <Field label="Effective from" name="wrFrom" type="date" value={ruleForm.effectiveFrom} onChange={(v) => setRuleForm((p) => ({ ...p, effectiveFrom: v }))} required />
                  <Field label="Effective to (optional, inclusive)" name="wrTo" type="date" value={ruleForm.effectiveTo} onChange={(v) => setRuleForm((p) => ({ ...p, effectiveTo: v }))} />
                  <SelectField label="Party (optional — specific customer)" name="wrCustomer" value={ruleForm.customerId} onChange={(v) => setRuleForm((p) => ({ ...p, customerId: v }))} options={[{ value: '', label: 'Any party / generic rule' }, ...customerOptions.map((c) => ({ value: c.id, label: `${c.name}${c.type ? ` · ${c.type}` : ''}` }))]} />
                  <Field label="Customer category (optional)" name="wrCustomerCategory" value={ruleForm.customerCategory} onChange={(v) => setRuleForm((p) => ({ ...p, customerCategory: v }))} placeholder="e.g. stockist" hint="Matches the saved customer's category (normalized). Cannot combine with a specific party." />
                  <SelectField label="Product (optional)" name="wrProduct" value={ruleForm.productId} onChange={(v) => setRuleForm((p) => ({ ...p, productId: v }))} options={[{ value: '', label: 'Any product matching the other selectors' }, ...productOptions.map((p) => ({ value: p.id, label: `${p.name} — ${p.skuCode}` }))]} />
                  <Field label="Product category (optional)" name="wrProductCategory" value={ruleForm.productCategory} onChange={(v) => setRuleForm((p) => ({ ...p, productCategory: v }))} placeholder="e.g. Wellness" hint="Catalogue category (e.g. Wellness, Respiratory, Analgesic)." />
                  <Field label="Company / manufacturer (optional)" name="wrCompany" value={ruleForm.company} onChange={(v) => setRuleForm((p) => ({ ...p, company: v }))} placeholder="e.g. Demo Labs Pvt Ltd (synthetic)" />
                </div>
                <TextAreaField label="Notes / rationale (optional)" name="wrNotes" value={ruleForm.notes} onChange={(v) => setRuleForm((p) => ({ ...p, notes: v }))} rows={2} placeholder="e.g. Party negotiation ref / approved by owner" />
                <div className="form-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => setRuleFormOpen(false)} disabled={busy}>Cancel</button>
                  <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : editingRuleId ? 'Save rule changes' : 'Create price rule'}</button>
                </div>
              </form>
            </section>
          )}

          <section className="panel ops-panel" aria-label="Price rules list">
            <div className="panel-heading">
              <div><span className="eyebrow">Effective-dated wholesale price basis</span><h3>Price rules</h3></div>
              <span className="panel-count">{rules.data?.total ?? 0} rule{(rules.data?.total ?? 0) === 1 ? '' : 's'}</span>
            </div>
            <div className="ops-toolbar">
              <SearchForm label="Search price rules" value={rulesQ} onChange={setRulesQ} onSubmit={() => setRulesQuery(rulesQ)} onClear={() => { setRulesQ(''); setRulesQuery('') }} placeholder="Code, name, company, category…" />
            </div>
            {rules.error && !rules.data && <ErrorPanel message={rules.error} onRetry={rules.reload} />}
            {rules.loading && !rules.data && <LoadingPanel label="Loading price rules…" />}
            {rules.data && ruleItems.length === 0 && <OpsEmpty icon="offers" title={rulesQuery ? 'No price rules match this search.' : 'No wholesale price rules yet.'}>{canManage ? 'Create an effective-dated rule (PTR / wholesale rate / party price) before billing in wholesale mode.' : 'Rules created by the owner will appear here.'}</OpsEmpty>}
            {rules.data && ruleItems.length > 0 && (
              <div className="table-wrap">
                <table className="data-table ops-table" aria-label="Wholesale price rules">
                  <thead><tr><th>Rule</th><th>Basis &amp; rate</th><th>Scope &amp; precedence</th><th>Validity</th><th>State</th>{canManage && <th />}</tr></thead>
                  <tbody>
                    {ruleItems.map((r) => (
                      <tr key={r.id}>
                        <td><strong>{r.name}</strong> <code className="ops-code">{r.code}</code>{r.notes && <span className="cell-sub">{r.notes}</span>}</td>
                        <td><strong>{r.basisLabel}</strong> · {formatMoney(r.ratePaise)}/{r.rateUnitCode}{r.discountBp > 0 && <span className="cell-sub">{r.discountBp / 100}% trade discount</span>}</td>
                        <td>{r.why}</td>
                        <td>{formatBusinessDate(r.effectiveFrom)} → {r.effectiveTo ? formatBusinessDate(r.effectiveTo) : 'open-ended'}</td>
                        <td><StatusPill tone={stateTone(r.state)}>{r.state}</StatusPill></td>
                        {canManage && (
                          <td>
                            <div className="order-action-strip" style={{ margin: 0 }}>
                              {r.status === 'active' && <button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditRule(r)} disabled={busy}>Edit</button>}
                              {r.status === 'active' && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void archiveRule(r)} disabled={busy}>Archive</button>}
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {tab === 'schemes' && (
        <>
          {canManage && (
            <div className="ops-toolbar">
              <button type="button" className="btn btn-primary" onClick={() => (schemeFormOpen ? setSchemeFormOpen(false) : openNewScheme())}>
                <Icon name={schemeFormOpen ? 'close' : 'plus'} size={16} /> {schemeFormOpen ? 'Close scheme form' : 'New trade scheme'}
              </button>
              <span className="cell-sub">Schemes are applied only when explicitly selected on a wholesale line (never auto-added). Free quantity = whole multiples of (paid qty ÷ paid scheme units) × free scheme units; units convert exactly via pack/box factors. Archived schemes are explicitly ineligible.</span>
            </div>
          )}
          {schemeFormOpen && canManage && (
            <section className="panel ops-panel" aria-label="Trade scheme form">
              <div className="panel-heading"><div><span className="eyebrow">{editingSchemeId ? 'Edit trade scheme' : 'New paid + free trade scheme'}</span><h3>{editingSchemeId ? 'Edit trade scheme' : 'Create a trade scheme'}</h3></div></div>
              <p className="panel-sub">Example: 10 paid + 1 free in <code>pack</code> → 10 paid packs earn 1 free pack, 20 paid packs earn 2 free packs, 9 paid packs earn none. A scheme 1 paid + 1 free in <code>box</code> applies only to exact whole box lines (or exact convertible pack lines; non-integral conversions are ineligible — never rounded). Free units need the scheme GST policy configured by the owner (Scheme GST policy tab).</p>
              {schemeError && <Alert tone="error" title="The trade scheme was not saved">{schemeError}</Alert>}
              <form onSubmit={submitScheme} noValidate>
                <div className="form-grid">
                  <Field label="Scheme code" name="wsCode" value={schemeForm.code} onChange={(v) => setSchemeForm((p) => ({ ...p, code: v }))} required placeholder="e.g. PACK10+1" />
                  <Field label="Scheme name" name="wsName" value={schemeForm.name} onChange={(v) => setSchemeForm((p) => ({ ...p, name: v }))} required placeholder="e.g. Vitamin C 10 paid + 1 free (pack)" />
                  <SelectField label="Apply unit" name="wsUnit" value={schemeForm.applyUnitCode} onChange={(v) => setSchemeForm((p) => ({ ...p, applyUnitCode: v }))} options={[{ value: 'pack', label: 'pack' }, { value: 'box', label: 'box / case (e.g. 12 bottles)' }, { value: 'bottle', label: 'bottle (base)' }, { value: 'tablet', label: 'tablet (base)' }]} hint="Must exist as a sellable unit on the matched product." />
                  <Field label="Paid qty (in apply units)" name="wsPaid" value={schemeForm.paidQtyUnits} onChange={(v) => setSchemeForm((p) => ({ ...p, paidQtyUnits: v }))} inputMode="numeric" required placeholder="10" />
                  <Field label="Free qty (in apply units)" name="wsFree" value={schemeForm.freeQtyUnits} onChange={(v) => setSchemeForm((p) => ({ ...p, freeQtyUnits: v }))} inputMode="numeric" required placeholder="1" />
                  <Field label="Priority (higher wins ties)" name="wsPriority" value={schemeForm.priority} onChange={(v) => setSchemeForm((p) => ({ ...p, priority: v }))} inputMode="numeric" />
                  <Field label="Effective from" name="wsFrom" type="date" value={schemeForm.effectiveFrom} onChange={(v) => setSchemeForm((p) => ({ ...p, effectiveFrom: v }))} required />
                  <Field label="Effective to (optional)" name="wsTo" type="date" value={schemeForm.effectiveTo} onChange={(v) => setSchemeForm((p) => ({ ...p, effectiveTo: v }))} />
                  <SelectField label="Party (optional — specific customer)" name="wsCustomer" value={schemeForm.customerId} onChange={(v) => setSchemeForm((p) => ({ ...p, customerId: v }))} options={[{ value: '', label: 'Any party' }, ...customerOptions.map((c) => ({ value: c.id, label: c.name }))]} />
                  <Field label="Customer category (optional)" name="wsCustomerCategory" value={schemeForm.customerCategory} onChange={(v) => setSchemeForm((p) => ({ ...p, customerCategory: v }))} placeholder="e.g. stockist" />
                  <SelectField label="Product (optional)" name="wsProduct" value={schemeForm.productId} onChange={(v) => setSchemeForm((p) => ({ ...p, productId: v }))} options={[{ value: '', label: 'Any matching product' }, ...productOptions.map((p) => ({ value: p.id, label: `${p.name} — ${p.skuCode}` }))]} />
                  <Field label="Product category (optional)" name="wsProductCategory" value={schemeForm.productCategory} onChange={(v) => setSchemeForm((p) => ({ ...p, productCategory: v }))} placeholder="e.g. Wellness" />
                  <Field label="Company / manufacturer (optional)" name="wsCompany" value={schemeForm.company} onChange={(v) => setSchemeForm((p) => ({ ...p, company: v }))} placeholder="e.g. Demo Labs Pvt Ltd (synthetic)" />
                </div>
                <TextAreaField label="Notes / rationale (optional)" name="wsNotes" value={schemeForm.notes} onChange={(v) => setSchemeForm((p) => ({ ...p, notes: v }))} rows={2} placeholder="e.g. Synthetic approved trade scheme reference" />
                <div className="form-actions">
                  <button type="button" className="btn btn-ghost" onClick={() => setSchemeFormOpen(false)} disabled={busy}>Cancel</button>
                  <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : editingSchemeId ? 'Save scheme changes' : 'Create trade scheme'}</button>
                </div>
              </form>
            </section>
          )}

          <section className="panel ops-panel" aria-label="Trade schemes list">
            <div className="panel-heading">
              <div><span className="eyebrow">Paid + free trade schemes (explicit opt-in)</span><h3>Trade schemes</h3></div>
              <span className="panel-count">{schemes.data?.total ?? 0} scheme{(schemes.data?.total ?? 0) === 1 ? '' : 's'}</span>
            </div>
            <div className="ops-toolbar">
              <SearchForm label="Search trade schemes" value={schemesQ} onChange={setSchemesQ} onSubmit={() => setSchemesQuery(schemesQ)} onClear={() => { setSchemesQ(''); setSchemesQuery('') }} placeholder="Code, name, company, category…" />
            </div>
            {schemes.error && !schemes.data && <ErrorPanel message={schemes.error} onRetry={schemes.reload} />}
            {schemes.loading && !schemes.data && <LoadingPanel label="Loading trade schemes…" />}
            {schemes.data && schemeItems.length === 0 && <OpsEmpty icon="offers" title={schemesQuery ? 'No trade schemes match this search.' : 'No paid + free trade schemes yet.'}>{canManage ? 'Create an approved trade scheme such as 10 paid + 1 free; free units are only ever applied when the operator selects it explicitly.' : 'Schemes created by the owner will appear here.'}</OpsEmpty>}
            {schemes.data && schemeItems.length > 0 && (
              <div className="table-wrap">
                <table className="data-table ops-table" aria-label="Wholesale trade schemes">
                  <thead><tr><th>Scheme</th><th>Paid + free</th><th>Scope</th><th>Validity</th><th>State</th>{canManage && <th />}</tr></thead>
                  <tbody>
                    {schemeItems.map((s) => (
                      <tr key={s.id}>
                        <td><strong>{s.name}</strong> <code className="ops-code">{s.code}</code>{s.notes && <span className="cell-sub">{s.notes}</span>}</td>
                        <td><strong>{s.paidQtyUnits} paid + {s.freeQtyUnits} free</strong> <span className="cell-sub">per {s.applyUnitCode}</span></td>
                        <td>{s.why}</td>
                        <td>{formatBusinessDate(s.effectiveFrom)} → {s.effectiveTo ? formatBusinessDate(s.effectiveTo) : 'open-ended'}</td>
                        <td><StatusPill tone={stateTone(s.state)}>{s.state}</StatusPill></td>
                        {canManage && (
                          <td>
                            <div className="order-action-strip" style={{ margin: 0 }}>
                              {s.status === 'active' && <button type="button" className="btn btn-secondary btn-sm" onClick={() => openEditScheme(s)} disabled={busy}>Edit</button>}
                              {s.status === 'active' && <button type="button" className="btn btn-ghost btn-sm" onClick={() => void archiveScheme(s)} disabled={busy}>Archive</button>}
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}

      {tab === 'policy' && (
        <section className="panel ops-panel" aria-label="Scheme GST policy">
          <div className="panel-heading">
            <div><span className="eyebrow">Scheme GST valuation / credit-note policy</span><h3>Scheme GST policy</h3></div>
            <StatusPill tone={policy?.configured ? 'good' : 'warn'}>{policy?.configured ? 'Configured' : 'Unconfigured — free units blocked'}</StatusPill>
          </div>
          {settings.error && !settings.data && <ErrorPanel message={settings.error} onRetry={settings.reload} />}
          {settings.loading && !settings.data && <LoadingPanel label="Loading policy…" />}
          {policy && (
            <>
              <Alert tone={policy.configured ? 'info' : 'warning'} title={policy.configured ? 'Policy recorded (synthetic)' : 'Free trade-scheme units are blocked'}>
                {policy.message}
              </Alert>
              <p className="panel-sub">
                This application does not invent a tax rule for free goods. By default the store policy is <strong>unconfigured</strong>, so any quote/posting that includes free trade-scheme units is blocked with <code>WHOLESALE_SCHEME_GST_POLICY_UNCONFIGURED</code>. The only supported synthetic option is <strong>zero-value free supply</strong>: free units carry zero taxable value/payable and are included in physical stock and COGS; the invoice records the policy + reference snapshot and COGS includes the free units.
              </p>
              {policy.configured && (
                <div className="order-summary-grid">
                  <div><span className="eyebrow">Policy</span><div><strong>{policy.policyLabel}</strong></div><div className="cell-sub">{policy.schemeGstPolicy}</div></div>
                  <div><span className="eyebrow">Reference</span><div>{policy.policyReference ?? '—'}</div></div>
                  <div><span className="eyebrow">Attested by</span><div>{policy.policyAttestedBy ?? '—'}</div><div className="cell-sub">{policy.policyAttestedAt ?? ''}</div></div>
                  <div><span className="eyebrow">Updated</span><div>{policy.updatedAt ?? '—'}</div></div>
                </div>
              )}
              {canManage ? (
                <form onSubmit={savePolicy} noValidate>
                  {policyError && <Alert tone="error" title="The policy was not saved">{policyError}</Alert>}
                  <div className="form-grid">
                    <SelectField label="Scheme GST policy" name="wsPolicy" value={policyValue} onChange={setPolicyValue} options={[{ value: '', label: 'Unconfigured — block free units (default)' }, ...policy.supportedPolicies.map((p) => ({ value: p.value, label: p.label }))]} hint="Only accountant-approved synthetic policy options should be enabled; no compliance claim is made." />
                    <Field label="Policy reference (required when enabling)" name="wsPolicyRef" value={policyRef} onChange={setPolicyRef} placeholder="e.g. SYNTH-ACCT-2026-12-23 — synthetic assumption review" />
                  </div>
                  <CheckboxField label="I attest this is a synthetic, configurable policy assumption (not tax advice or a compliance determination) recorded for this store." name="wsPolicyAttest" checked={attestation} onChange={setAttestation} />
                  <div className="form-actions">
                    <button type="submit" className="btn btn-primary" disabled={busy}>{busy ? 'Saving…' : policyValue ? 'Record synthetic policy' : 'Clear policy (block free units)'}</button>
                  </div>
                </form>
              ) : (
                <ReadOnlyNote>Only the owner (wholesale.rule.manage) can change the scheme GST policy.</ReadOnlyNote>
              )}
              <div className="panel-sub">
                <strong>Limits (honest):</strong> this is a synthetic configurable gate for the pilot; real accountant/pharmacist validation of the scheme GST valuation and credit-note treatment remains open. No credit-note document/ledger is generated for free goods under zero-value free supply; other treatments (e.g. a taxable credit-note path) are explicitly unsupported and remain blocked.
              </div>
            </>
          )}
        </section>
      )}
    </div>
  )
}
