import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import type { SessionInfo } from '../api'
import { api, errorMessage, formatBusinessDate, formatDateTime, roleLabel } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner } from '../components/Ui'
import BackupRestorePanel from './BackupRestorePanel'
import SettingsIntegrationsPanel from './SettingsIntegrationsPanel'
import UpdatePanel from './UpdatePanel'
import MobileReportsPanel from './MobileReportsPanel'
import { queryValueIn, setQueryParams } from '../persist'

interface StoreRow {
  id: string
  code: string
  name: string
  legal_name: string | null
  address: string | null
  city: string | null
  state: string | null
  state_code: string | null
  pincode: string | null
  phone: string | null
  email: string | null
  gstin: string | null
  gst_mode: 'regular' | 'composition' | 'unregistered'
  drug_licence_no: string | null
  drug_licence_expiry: string | null
  fiscal_year_start: string
  fiscal_year_end: string
  business_date: string
  receipt_printer: string | null
  receipt_width: string
  setup_complete: number
  created_at: string
  updated_at: string
}

interface SeriesRow {
  id: string
  code: string
  prefix: string
  next_number: number
  fiscal_year: string
  is_default: number
  active: number
  created_at: string
}

interface StoreResponse {
  store: StoreRow
  settings: Record<string, unknown>
  invoiceSeries: SeriesRow[]
}

interface UserRow {
  id: string
  username: string
  display_name: string
  active: number
  must_change_password: number
  created_at: string
  updated_at: string
  roles: string[]
  storeIds: string[]
}

interface AuditRow {
  id: string
  actor_user_id: string | null
  action: string
  entity_type: string
  entity_id: string | null
  reason: string | null
  before_json: string | null
  after_json: string | null
  metadata_json: string | null
  created_at: string
}

type Tab = 'store' | 'series' | 'users' | 'audit' | 'backup' | 'updates' | 'integrations' | 'mobile'
const ROLE_OPTIONS = ['owner', 'pharmacist', 'cashier', 'stock_clerk', 'accountant'] as const

interface StoreForm {
  name: string
  legalName: string
  address: string
  city: string
  state: string
  stateCode: string
  pincode: string
  phone: string
  email: string
  gstMode: 'regular' | 'composition' | 'unregistered'
  gstin: string
  drugLicenceNo: string
  drugLicenceExpiry: string
  fiscalYearStart: string
  fiscalYearEnd: string
  businessDate: string
  receiptPrinter: string
  receiptWidth: '58mm' | '80mm' | 'a4'
}

function formFromStore(store: StoreRow): StoreForm {
  return {
    name: store.name,
    legalName: store.legal_name ?? '',
    address: store.address ?? '',
    city: store.city ?? '',
    state: store.state ?? '',
    stateCode: store.state_code ?? '',
    pincode: store.pincode ?? '',
    phone: store.phone ?? '',
    email: store.email ?? '',
    gstMode: store.gst_mode,
    gstin: store.gstin ?? '',
    drugLicenceNo: store.drug_licence_no ?? '',
    drugLicenceExpiry: store.drug_licence_expiry ?? '',
    fiscalYearStart: store.fiscal_year_start,
    fiscalYearEnd: store.fiscal_year_end,
    businessDate: store.business_date,
    receiptPrinter: store.receipt_printer ?? '',
    receiptWidth: (store.receipt_width as StoreForm['receiptWidth']) ?? '80mm',
  }
}

function prettyJson(raw: string | null): string {
  if (!raw) return ''
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

function humanAction(action: string): string {
  return action
    .replace(/[._]/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase())
}

export default function SettingsPage({ session }: { session: Required<Pick<SessionInfo, 'user'>> }) {
  const { user } = session
  const can = (permission: string) => user.permissions.includes(permission)
  const canManageStore = can('store.manage')
  const canManageSeries = can('invoice_series.manage')
  const canManageUsers = can('users.manage')
  const canReadAudit = can('audit.read')
  const canManageBackup = can('backup.manage')
  const canViewIntegrations = can('outbox.manage') || can('payment.manage') || can('report.dashboard')
  const canManageUpdates = can('updates.apply')
  const canManageMobile = can('report.mobile')

  // SYS-02: the active settings section lives in the URL so a reload/share reopens the same tab
  // (e.g. /settings?tab=backup for the owner backup panel, /settings?tab=users for roles).
  const [tab, setTab] = useState<Tab>(() => {
    const raw = queryValueIn(['store', 'series', 'users', 'audit', 'backup', 'updates', 'integrations', 'mobile'] as const, 'tab')
    return (raw || 'store') as Tab
  })
  const [storeData, setStoreData] = useState<StoreResponse | null>(null)
  const [users, setUsers] = useState<UserRow[]>([])
  const [audit, setAudit] = useState<AuditRow[]>([])
  const [auditTotal, setAuditTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [pageError, setPageError] = useState('')

  const [storeForm, setStoreForm] = useState<StoreForm | null>(null)
  const [savingStore, setSavingStore] = useState(false)
  const [storeErrors, setStoreErrors] = useState<Record<string, string>>({})

  const [seriesForm, setSeriesForm] = useState({ code: '', prefix: '', fiscalYear: '', isDefault: false })
  const [seriesError, setSeriesError] = useState('')
  const [savingSeries, setSavingSeries] = useState(false)

  const [editingRoles, setEditingRoles] = useState<string | null>(null)
  const [roleDraft, setRoleDraft] = useState<string[]>([])
  const [userError, setUserError] = useState('')
  const [savingUser, setSavingUser] = useState(false)
  const [newUser, setNewUser] = useState({ username: '', displayName: '', password: '', roles: ['cashier'] as string[] })
  const [creatingUser, setCreatingUser] = useState(false)
  const [showNewUser, setShowNewUser] = useState(false)

  const loadAll = useCallback(async () => {
    setLoadError('')
    try {
      const store = await api<StoreResponse>('/store')
      setStoreData(store)
      setStoreForm((current) => current ?? formFromStore(store.store))
      if (canManageUsers) {
        const result = await api<{ items: UserRow[] }>('/users')
        setUsers(result.items)
      }
      if (canReadAudit) {
        const result = await api<{ rows: AuditRow[]; total: number }>('/audit?limit=80')
        setAudit(result.rows)
        setAuditTotal(result.total)
      }
    } catch (error) {
      setLoadError(errorMessage(error))
    } finally {
      setLoading(false)
    }
  }, [canManageUsers, canReadAudit])

  useEffect(() => {
    setQueryParams({ tab: tab === 'store' ? null : tab })
  }, [tab])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  const refreshAudit = useCallback(async () => {
    if (!canReadAudit) return
    try {
      const result = await api<{ rows: AuditRow[]; total: number }>('/audit?limit=80')
      setAudit(result.rows)
      setAuditTotal(result.total)
    } catch {
      /* keep the previous list if refresh fails */
    }
  }, [canReadAudit])

  const actorNames = useMemo(() => {
    const map = new Map<string, string>()
    for (const row of users) map.set(row.id, row.display_name)
    if (user) map.set(user.id, user.displayName)
    return map
  }, [users, user])

  const clearMessages = () => {
    setNotice('')
    setPageError('')
    setUserError('')
  }

  const updateStoreField = <K extends keyof StoreForm>(key: K, value: StoreForm[K]) => {
    setStoreForm((current) => (current ? { ...current, [key]: value } : current))
    setStoreErrors((current) => ({ ...current, [key]: '' }))
    setNotice('')
    setPageError('')
  }

  const validateStore = (form: StoreForm): Record<string, string> => {
    const errors: Record<string, string> = {}
    if (form.name.trim().length < 2) errors.name = 'Store name is required.'
    if (!/^\d{2}$/.test(form.stateCode.trim())) errors.stateCode = 'Use a two-digit GST state code.'
    if (form.gstMode !== 'unregistered') {
      if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(form.gstin.trim().toUpperCase())) errors.gstin = 'Enter a valid 15-character GSTIN.'
      else if (form.gstin.trim().slice(0, 2) !== form.stateCode.trim()) errors.gstin = 'GSTIN must begin with the state code.'
    } else if (form.gstin.trim()) {
      errors.gstin = 'An unregistered store must not carry a GSTIN.'
    }
    if (!form.drugLicenceNo.trim()) errors.drugLicenceNo = 'Drug licence number is required.'
    if (!form.drugLicenceExpiry) errors.drugLicenceExpiry = 'Drug licence expiry is required.'
    if (form.businessDate && (form.businessDate < form.fiscalYearStart || form.businessDate > form.fiscalYearEnd)) errors.businessDate = 'Business date must be inside the fiscal year.'
    return errors
  }

  const saveStore = async (event: FormEvent) => {
    event.preventDefault()
    if (!storeForm || !canManageStore) return
    clearMessages()
    const errors = validateStore(storeForm)
    if (Object.keys(errors).length > 0) {
      setStoreErrors(errors)
      return
    }
    setSavingStore(true)
    try {
      const response = await api<{ store: StoreRow }>('/store', {
        method: 'PUT',
        body: {
          name: storeForm.name.trim(),
          legalName: storeForm.legalName.trim() || null,
          address: storeForm.address.trim() || null,
          city: storeForm.city.trim() || null,
          state: storeForm.state.trim() || null,
          stateCode: storeForm.stateCode.trim(),
          pincode: storeForm.pincode.trim() || null,
          phone: storeForm.phone.trim() || null,
          email: storeForm.email.trim() || null,
          gstMode: storeForm.gstMode,
          gstin: storeForm.gstMode === 'unregistered' ? null : storeForm.gstin.trim().toUpperCase(),
          drugLicenceNo: storeForm.drugLicenceNo.trim(),
          drugLicenceExpiry: storeForm.drugLicenceExpiry,
          fiscalYearStart: storeForm.fiscalYearStart,
          fiscalYearEnd: storeForm.fiscalYearEnd,
          businessDate: storeForm.businessDate,
          receiptPrinter: storeForm.receiptPrinter.trim() || null,
          receiptWidth: storeForm.receiptWidth,
        },
      })
      setStoreData((current) => (current ? { ...current, store: response.store } : current))
      setStoreForm(formFromStore(response.store))
      setNotice('Store profile saved. New bills use the updated details; historic invoices keep their original snapshot.')
      await refreshAudit()
    } catch (error) {
      setPageError(errorMessage(error))
    } finally {
      setSavingStore(false)
    }
  }

  const createSeries = async (event: FormEvent) => {
    event.preventDefault()
    clearMessages()
    setSeriesError('')
    const code = seriesForm.code.trim().toUpperCase()
    const prefix = seriesForm.prefix.trim().toUpperCase()
    const fiscalYear = seriesForm.fiscalYear.trim()
    if (!/^[A-Z0-9_-]{2,20}$/.test(code)) return setSeriesError('Series code must be 2–20 characters (letters, digits, hyphen or underscore).')
    if (!/^[A-Z0-9][A-Z0-9/-]{0,20}$/.test(prefix)) return setSeriesError('Prefix may use letters, digits, hyphen or slash.')
    if (!/^\d{4}-\d{2}$/.test(fiscalYear)) return setSeriesError('Fiscal year must look like 2026-27.')
    setSavingSeries(true)
    try {
      await api('/invoice-series', { method: 'POST', body: { code, prefix, fiscalYear, isDefault: seriesForm.isDefault } })
      const store = await api<StoreResponse>('/store')
      setStoreData(store)
      setSeriesForm({ code: '', prefix: '', fiscalYear: '', isDefault: false })
      setNotice(`Invoice series ${code} created for ${fiscalYear}.`)
      await refreshAudit()
    } catch (error) {
      setSeriesError(errorMessage(error))
    } finally {
      setSavingSeries(false)
    }
  }

  const startEditRoles = (row: UserRow) => {
    clearMessages()
    setEditingRoles(row.id)
    setRoleDraft([...row.roles])
  }

  const saveRoles = async (userId: string) => {
    clearMessages()
    if (roleDraft.length === 0) {
      setUserError('A user needs at least one role.')
      return
    }
    setSavingUser(true)
    try {
      await api(`/users/${userId}/roles`, { method: 'PATCH', body: { roles: roleDraft } })
      setEditingRoles(null)
      const result = await api<{ items: UserRow[] }>('/users')
      setUsers(result.items)
      setNotice('Roles updated. The new permissions apply on the user’s next request.')
      await refreshAudit()
    } catch (error) {
      setUserError(errorMessage(error))
    } finally {
      setSavingUser(false)
    }
  }

  const createUser = async (event: FormEvent) => {
    event.preventDefault()
    clearMessages()
    if (newUser.roles.length === 0) {
      setUserError('Choose at least one role for the new user.')
      return
    }
    setCreatingUser(true)
    try {
      await api('/users', {
        method: 'POST',
        body: { username: newUser.username.trim().toLowerCase(), displayName: newUser.displayName.trim(), password: newUser.password, roles: newUser.roles },
      })
      const result = await api<{ items: UserRow[] }>('/users')
      setUsers(result.items)
      setNewUser({ username: '', displayName: '', password: '', roles: ['cashier'] })
      setShowNewUser(false)
      setNotice('Staff account created. Share the temporary password privately; the account holder can change it after signing in.')
      await refreshAudit()
    } catch (error) {
      setUserError(errorMessage(error))
    } finally {
      setCreatingUser(false)
    }
  }

  const toggleNewUserRole = (role: string) => {
    setNewUser((current) => ({ ...current, roles: current.roles.includes(role) ? current.roles.filter((r) => r !== role) : [...current.roles, role] }))
  }

  const tabs: Array<{ id: Tab; label: string; icon: 'store' | 'invoices' | 'customers' | 'shield' | 'download' | 'wifiOff' | 'eye'; count?: number }> = [
    { id: 'store', label: 'Store profile', icon: 'store' },
    { id: 'series', label: 'Invoice series', icon: 'invoices', count: storeData?.invoiceSeries.length },
    ...(canManageUsers ? [{ id: 'users' as Tab, label: 'Users & roles', icon: 'customers' as const, count: users.length }] : []),
    ...(canReadAudit ? [{ id: 'audit' as Tab, label: 'Audit trail', icon: 'shield' as const, count: auditTotal }] : []),
    ...(canManageBackup ? [{ id: 'backup' as Tab, label: 'Backup & restore', icon: 'shield' as const }] : []),
    ...(canManageUpdates ? [{ id: 'updates' as Tab, label: 'Offline updates', icon: 'download' as const }] : []),
    ...(canManageMobile ? [{ id: 'mobile' as Tab, label: 'Mobile reports', icon: 'eye' as const }] : []),
    ...(canViewIntegrations ? [{ id: 'integrations' as Tab, label: 'External services', icon: 'wifiOff' as const }] : []),
  ]

  if (loading) {
    return (
      <div className="loading-page">
        <Spinner size={26} />
        <span>Loading workspace settings…</span>
      </div>
    )
  }

  return (
    <div className="settings-page">
      <PageHeader
        eyebrow="Administration"
        title="Settings"
        description="Store identity, invoice numbering, staff roles and the audit trail for this local workspace."
        actions={
          <button type="button" className="btn btn-secondary" onClick={() => void loadAll()}>
            <Icon name="refresh" size={16} /> Refresh
          </button>
        }
      />

      {loadError && <Alert tone="error" title="Could not load settings">{loadError}</Alert>}
      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {pageError && (
        <Alert tone="error" onDismiss={() => setPageError('')}>
          {pageError}
        </Alert>
      )}

      <div className="settings-layout">
        <nav className="settings-tabs" aria-label="Settings sections">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`settings-tab ${tab === item.id ? 'settings-tab-active' : ''}`}
              onClick={() => {
                setTab(item.id)
                clearMessages()
              }}
              aria-current={tab === item.id ? 'page' : undefined}
            >
              <Icon name={item.icon} size={18} />
              <span>{item.label}</span>
              {typeof item.count === 'number' && <span className="settings-tab-count">{item.count}</span>}
            </button>
          ))}
          <div className="settings-tabs-note">
            <Icon name="shield" size={17} />
            <span>Every change to store settings, roles and master data is written to the append-only audit trail.</span>
          </div>
        </nav>

        <div className="settings-content">
          {tab === 'store' && storeForm && storeData && (
            <>
              {!canManageStore && (
                <Alert tone="info" title="Read-only view">
                  Only an owner with store management permission can edit these details.
                </Alert>
              )}
              <form className="panel settings-panel" onSubmit={saveStore} noValidate>
                <div className="panel-heading">
                  <div>
                    <span className="eyebrow">Store profile</span>
                    <h3>Identity, licence and business date</h3>
                    <p className="panel-sub">Shown on receipts and purchase documents. Historic invoices keep the snapshot they were issued with.</p>
                  </div>
                  <span className="store-code-chip">{storeData.store.code}</span>
                </div>
                <div className="form-grid">
                  <Field label="Store name" name="storeName" value={storeForm.name} onChange={(v) => updateStoreField('name', v)} error={storeErrors.name} disabled={!canManageStore} required />
                  <Field label="Legal name" name="storeLegalName" value={storeForm.legalName} onChange={(v) => updateStoreField('legalName', v)} disabled={!canManageStore} />
                  <Field label="Street address" name="storeAddress" value={storeForm.address} onChange={(v) => updateStoreField('address', v)} disabled={!canManageStore} className="field-span-2" />
                  <Field label="City / town" name="storeCity" value={storeForm.city} onChange={(v) => updateStoreField('city', v)} disabled={!canManageStore} />
                  <Field label="State" name="storeState" value={storeForm.state} onChange={(v) => updateStoreField('state', v)} disabled={!canManageStore} />
                  <Field label="GST state code" name="storeStateCode" value={storeForm.stateCode} onChange={(v) => updateStoreField('stateCode', v.replace(/\D/g, '').slice(0, 2))} error={storeErrors.stateCode} disabled={!canManageStore} maxLength={2} inputMode="numeric" />
                  <Field label="PIN code" name="storePincode" value={storeForm.pincode} onChange={(v) => updateStoreField('pincode', v)} disabled={!canManageStore} maxLength={10} />
                  <Field label="Phone" name="storePhone" value={storeForm.phone} onChange={(v) => updateStoreField('phone', v)} disabled={!canManageStore} />
                  <Field label="Email" name="storeEmail" value={storeForm.email} onChange={(v) => updateStoreField('email', v)} disabled={!canManageStore} />
                </div>

                <div className="form-divider" />

                <div className="form-grid">
                  <div className="field">
                    <label htmlFor="settings-gst-mode">GST registration</label>
                    <select id="settings-gst-mode" value={storeForm.gstMode} onChange={(event) => updateStoreField('gstMode', event.target.value as StoreForm['gstMode'])} disabled={!canManageStore}>
                      <option value="regular">Regular GST registration</option>
                      <option value="composition">Composition scheme</option>
                      <option value="unregistered">Unregistered store</option>
                    </select>
                  </div>
                  <Field label="GSTIN" name="storeGstin" value={storeForm.gstin} onChange={(v) => updateStoreField('gstin', v.toUpperCase())} error={storeErrors.gstin} disabled={!canManageStore || storeForm.gstMode === 'unregistered'} maxLength={15} />
                  <Field label="Drug licence number" name="storeLicence" value={storeForm.drugLicenceNo} onChange={(v) => updateStoreField('drugLicenceNo', v)} error={storeErrors.drugLicenceNo} disabled={!canManageStore} required />
                  <Field label="Drug licence expiry" name="storeLicenceExpiry" value={storeForm.drugLicenceExpiry} onChange={(v) => updateStoreField('drugLicenceExpiry', v)} type="date" error={storeErrors.drugLicenceExpiry} disabled={!canManageStore} required />
                  <Field label="Fiscal year starts" name="fyStart" value={storeForm.fiscalYearStart} onChange={(v) => updateStoreField('fiscalYearStart', v)} type="date" disabled={!canManageStore} required />
                  <Field label="Fiscal year ends" name="fyEnd" value={storeForm.fiscalYearEnd} onChange={(v) => updateStoreField('fiscalYearEnd', v)} type="date" disabled={!canManageStore} required />
                  <Field label="Business date" name="businessDate" value={storeForm.businessDate} onChange={(v) => updateStoreField('businessDate', v)} type="date" error={storeErrors.businessDate} disabled={!canManageStore} required hint="Used for new bills, expiry checks and daily reporting." />
                  <Field label="Receipt printer" name="receiptPrinter" value={storeForm.receiptPrinter} onChange={(v) => updateStoreField('receiptPrinter', v)} disabled={!canManageStore} placeholder="e.g. Counter thermal printer" />
                  <div className="field">
                    <label htmlFor="settings-receipt-width">Receipt layout</label>
                    <select id="settings-receipt-width" value={storeForm.receiptWidth} onChange={(event) => updateStoreField('receiptWidth', event.target.value as StoreForm['receiptWidth'])} disabled={!canManageStore}>
                      <option value="80mm">80 mm thermal</option>
                      <option value="58mm">58 mm thermal</option>
                      <option value="a4">A4 / PDF</option>
                    </select>
                  </div>
                </div>

                <div className="settings-meta-row">
                  <span>
                    <Icon name="clock" size={15} /> Current business day: <strong>{formatBusinessDate(storeData.store.business_date)}</strong>
                  </span>
                  <span>
                    <Icon name="shield" size={15} /> Last updated {formatDateTime(storeData.store.updated_at)}
                  </span>
                </div>

                {canManageStore && (
                  <div className="form-actions">
                    <button type="button" className="btn btn-secondary" onClick={() => { setStoreForm(formFromStore(storeData.store)); setStoreErrors({}); clearMessages() }}>
                      Reset changes
                    </button>
                    <button type="submit" className="btn btn-primary" disabled={savingStore}>
                      {savingStore ? (
                        <>
                          <Spinner size={17} /> Saving…
                        </>
                      ) : (
                        <>
                          <Icon name="check" size={17} /> Save store profile
                        </>
                      )}
                    </button>
                  </div>
                )}
              </form>

              <div className="settings-coming-grid">
                <div className="mini-coming-card">
                  <span className="mini-coming-icon"><Icon name="shield" size={20} /></span>
                  <div>
                    <strong>Encrypted backup &amp; restore</strong>
                    <span>Consistent AES-256-GCM snapshots with attachment files, retention, failure warnings and a verified guided restore are available to the owner on the Backup &amp; restore tab.</span>
                  </div>
                  {canManageBackup ? (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setTab('backup'); clearMessages() }}>
                      Open backup &amp; restore
                    </button>
                  ) : (
                    <span className="status-pill status-neutral">Owner only</span>
                  )}
                </div>
                <div className="mini-coming-card">
                  <span className="mini-coming-icon"><Icon name="refresh" size={20} /></span>
                  <div>
                    <strong>Signed offline updates</strong>
                    <span>Ed25519-signed, versioned package import with a snapshot dry-run, mandatory pre-update backup, one-transaction migrations and automatic rollback. Available to the owner on the Offline updates tab.</span>
                  </div>
                  {canManageUpdates ? (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setTab('updates'); clearMessages() }}>
                      Open offline updates
                    </button>
                  ) : (
                    <span className="status-pill status-neutral">Owner only</span>
                  )}
                </div>
              </div>
            </>
          )}

          {tab === 'series' && storeData && (
            <>
              <section className="panel settings-panel">
                <div className="panel-heading">
                  <div>
                    <span className="eyebrow">Invoice numbering</span>
                    <h3>Series for each fiscal year</h3>
                    <p className="panel-sub">The default active series for the business date’s fiscal year is used when a bill is posted. Numbers are allocated inside the same transaction as the stock movements.</p>
                  </div>
                </div>
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Code</th>
                        <th>Prefix</th>
                        <th>Fiscal year</th>
                        <th>Next number</th>
                        <th>Status</th>
                        <th>Default</th>
                      </tr>
                    </thead>
                    <tbody>
                      {storeData.invoiceSeries.map((series) => (
                        <tr key={series.id}>
                          <td><strong>{series.code}</strong></td>
                          <td>{series.prefix}</td>
                          <td>{series.fiscal_year}</td>
                          <td>{series.active ? `${series.prefix}${String(series.next_number).padStart(4, '0')}` : '—'}</td>
                          <td><span className={`status-pill ${series.active ? 'status-good' : 'status-neutral'}`}>{series.active ? 'Active' : 'Inactive'}</span></td>
                          <td>{series.is_default ? 'Yes' : '—'}</td>
                        </tr>
                      ))}
                      {storeData.invoiceSeries.length === 0 && (
                        <tr>
                          <td colSpan={6} className="empty-cell">No invoice series configured yet.</td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              {canManageSeries ? (
                <form className="panel settings-panel" onSubmit={createSeries}>
                  <div className="panel-heading">
                    <div>
                      <span className="eyebrow">Add a series</span>
                      <h3>New invoice series</h3>
                    </div>
                  </div>
                  {seriesError && <Alert tone="error">{seriesError}</Alert>}
                  <div className="form-grid form-grid-three">
                    <Field label="Series code" name="seriesCode" value={seriesForm.code} onChange={(v) => setSeriesForm((current) => ({ ...current, code: v.toUpperCase() }))} placeholder="e.g. MAIN" required />
                    <Field label="Prefix" name="seriesPrefix" value={seriesForm.prefix} onChange={(v) => setSeriesForm((current) => ({ ...current, prefix: v.toUpperCase() }))} placeholder="e.g. INV" required hint="INV + 0001 → INV0001" />
                    <Field label="Fiscal year" name="seriesFY" value={seriesForm.fiscalYear} onChange={(v) => setSeriesForm((current) => ({ ...current, fiscalYear: v }))} placeholder="e.g. 2026-27" required />
                  </div>
                  <label className="checkbox-row">
                    <input type="checkbox" checked={seriesForm.isDefault} onChange={(event) => setSeriesForm((current) => ({ ...current, isDefault: event.target.checked }))} />
                    <span>Use as the default active series for this fiscal year</span>
                  </label>
                  <div className="form-actions">
                    <span className="form-actions-spacer" />
                    <button type="submit" className="btn btn-primary" disabled={savingSeries}>
                      {savingSeries ? (
                        <>
                          <Spinner size={17} /> Creating…
                        </>
                      ) : (
                        <>
                          <Icon name="plus" size={17} /> Create invoice series
                        </>
                      )}
                    </button>
                  </div>
                </form>
              ) : (
                <Alert tone="info">Only an owner can create or change invoice series.</Alert>
              )}
            </>
          )}

          {tab === 'users' && (
            <>
              {!canManageUsers ? (
                <Alert tone="info" title="Restricted area">Only an owner can view and manage staff accounts and role assignments.</Alert>
              ) : (
                <>
                  {userError && <Alert tone="error" onDismiss={() => setUserError('')}>{userError}</Alert>}
                  <section className="panel settings-panel">
                    <div className="panel-heading">
                      <div>
                        <span className="eyebrow">Team access</span>
                        <h3>Staff accounts and roles</h3>
                        <p className="panel-sub">A user can hold several roles in this store. Permission changes apply on their next request, without signing in again.</p>
                      </div>
                      <button type="button" className="btn btn-primary btn-sm" onClick={() => { clearMessages(); setShowNewUser((open) => !open) }}>
                        <Icon name={showNewUser ? 'close' : 'plus'} size={16} /> {showNewUser ? 'Close' : 'Add staff account'}
                      </button>
                    </div>

                    {showNewUser && (
                      <form className="inline-create-form" onSubmit={createUser}>
                        <div className="form-grid">
                          <Field label="Display name" name="newDisplayName" value={newUser.displayName} onChange={(v) => setNewUser((current) => ({ ...current, displayName: v }))} placeholder="e.g. Counter Assistant" required />
                          <Field label="Username" name="newUsername" value={newUser.username} onChange={(v) => setNewUser((current) => ({ ...current, username: v.toLowerCase() }))} placeholder="e.g. counter1" required />
                          <Field label="Temporary password" name="newPassword" value={newUser.password} onChange={(v) => setNewUser((current) => ({ ...current, password: v }))} type="password" placeholder="At least 8 characters" required />
                          <div className="field">
                            <span className="field-label">Roles</span>
                            <div className="checkbox-grid">
                              {ROLE_OPTIONS.map((role) => (
                                <label key={role} className="checkbox-chip">
                                  <input type="checkbox" checked={newUser.roles.includes(role)} onChange={() => toggleNewUserRole(role)} />
                                  <span>{roleLabel(role)}</span>
                                </label>
                              ))}
                            </div>
                          </div>
                        </div>
                        <div className="form-actions">
                          <span className="form-actions-spacer" />
                          <button type="button" className="btn btn-secondary" onClick={() => setShowNewUser(false)}>Cancel</button>
                          <button type="submit" className="btn btn-primary" disabled={creatingUser}>
                            {creatingUser ? <><Spinner size={17} /> Creating…</> : <><Icon name="plus" size={17} /> Create staff account</>}
                          </button>
                        </div>
                      </form>
                    )}

                    <div className="table-wrap">
                      <table className="data-table users-table">
                        <thead>
                          <tr>
                            <th>Staff member</th>
                            <th>Roles</th>
                            <th>Status</th>
                            <th aria-label="Actions" />
                          </tr>
                        </thead>
                        <tbody>
                          {users.map((row) => (
                            <tr key={row.id}>
                              <td>
                                <div className="user-cell">
                                  <span className="avatar avatar-soft">{row.display_name.slice(0, 1).toUpperCase()}</span>
                                  <div>
                                    <strong>{row.display_name}</strong>
                                    <span>@{row.username}</span>
                                  </div>
                                </div>
                              </td>
                              <td>
                                {editingRoles === row.id ? (
                                  <div className="checkbox-grid checkbox-grid-inline">
                                    {ROLE_OPTIONS.map((role) => (
                                      <label key={role} className="checkbox-chip">
                                        <input
                                          type="checkbox"
                                          checked={roleDraft.includes(role)}
                                          onChange={() => setRoleDraft((current) => (current.includes(role) ? current.filter((item) => item !== role) : [...current, role]))}
                                        />
                                        <span>{roleLabel(role)}</span>
                                      </label>
                                    ))}
                                  </div>
                                ) : (
                                  <div className="role-chips">
                                    {row.roles.map((role) => (
                                      <span className="role-chip" key={role}>{roleLabel(role)}</span>
                                    ))}
                                  </div>
                                )}
                              </td>
                              <td>
                                <span className={`status-pill ${row.active ? 'status-good' : 'status-neutral'}`}>{row.active ? 'Active' : 'Disabled'}</span>
                                {row.must_change_password ? <span className="small-note">Password change pending</span> : null}
                              </td>
                              <td className="table-actions">
                                {editingRoles === row.id ? (
                                  <>
                                    <button type="button" className="btn btn-primary btn-xs" disabled={savingUser} onClick={() => void saveRoles(row.id)}>
                                      {savingUser ? 'Saving…' : 'Save roles'}
                                    </button>
                                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setEditingRoles(null)} disabled={savingUser}>Cancel</button>
                                  </>
                                ) : (
                                  <button type="button" className="btn btn-secondary btn-xs" onClick={() => startEditRoles(row)}>
                                    <Icon name="edit" size={14} /> Edit roles
                                  </button>
                                )}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="settings-meta-row">
                      <span><Icon name="shield" size={15} /> At least one active owner must remain at all times.</span>
                      <span><Icon name="user" size={15} /> Least-privilege roles: owner, pharmacist, cashier, stock clerk, accountant</span>
                    </div>
                  </section>
                </>
              )}
            </>
          )}

          {tab === 'backup' && canManageBackup && <BackupRestorePanel />}

          {tab === 'updates' && canManageUpdates && <UpdatePanel onOpenBackupTab={() => { setTab('backup'); clearMessages() }} />}

          {tab === 'mobile' && canManageMobile && <MobileReportsPanel />}

          {tab === 'integrations' && canViewIntegrations && <SettingsIntegrationsPanel user={user} />}

          {tab === 'audit' && (
            <>
              {!canReadAudit ? (
                <Alert tone="info" title="Restricted area">Only an owner or accountant can read the workspace audit trail.</Alert>
              ) : (
                <section className="panel settings-panel">
                  <div className="panel-heading">
                    <div>
                      <span className="eyebrow">Append-only record</span>
                      <h3>Recent workspace activity</h3>
                      <p className="panel-sub">Showing the newest {audit.length} of {auditTotal} events. Entries cannot be edited or deleted by any user.</p>
                    </div>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void refreshAudit()}>
                      <Icon name="refresh" size={15} /> Refresh
                    </button>
                  </div>
                  <div className="audit-list">
                    {audit.map((row) => (
                      <details className="audit-row" key={row.id}>
                        <summary>
                          <span className="audit-dot" aria-hidden="true" />
                          <span className="audit-action">{humanAction(row.action)}</span>
                          <span className="audit-entity">{row.entity_type}{row.entity_id ? ` · ${row.entity_id.slice(0, 8)}` : ''}</span>
                          <span className="audit-actor">{row.actor_user_id ? actorNames.get(row.actor_user_id) ?? 'Staff user' : 'System'}</span>
                          <span className="audit-time">{formatDateTime(row.created_at)}</span>
                          <span className="audit-chevron"><Icon name="chevronDown" size={15} /></span>
                        </summary>
                        <div className="audit-detail">
                          {row.reason && <p><strong>Reason:</strong> {row.reason}</p>}
                          {row.before_json && (
                            <div>
                              <span className="audit-detail-label">Before</span>
                              <pre>{prettyJson(row.before_json)}</pre>
                            </div>
                          )}
                          {row.after_json && (
                            <div>
                              <span className="audit-detail-label">After</span>
                              <pre>{prettyJson(row.after_json)}</pre>
                            </div>
                          )}
                          {row.metadata_json && (
                            <div>
                              <span className="audit-detail-label">Metadata</span>
                              <pre>{prettyJson(row.metadata_json)}</pre>
                            </div>
                          )}
                        </div>
                      </details>
                    ))}
                    {audit.length === 0 && <div className="empty-cell">No audit events recorded yet.</div>}
                  </div>
                  <div className="settings-meta-row">
                    <span><Icon name="shield" size={15} /> Audit rows are protected by database triggers against update and delete.</span>
                    <span>Event ID · {audit[0]?.id.slice(0, 8) ?? '—'}</span>
                  </div>
                </section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
