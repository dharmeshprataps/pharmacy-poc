import { useEffect, useState } from 'react'
import type { SessionInfo } from '../api'
import { api, formatBusinessDate, roleLabel } from '../api'
import { Icon } from '../components/Icons'
import { PageHeader } from '../components/Ui'
import { MODULES, canAccess } from '../routes'

interface DashboardPageProps {
  session: Required<Pick<SessionInfo, 'user' | 'store'>>
  navigate: (path: string) => void
}

interface StoreApiResponse {
  store: {
    name: string
    gst_mode: string
    business_date: string
    setup_complete: number
    drug_licence_no: string | null
    gstin: string | null
  }
  invoiceSeries: Array<{ id: string; code: string; prefix: string; fiscal_year: string; next_number: number; is_default: number; active: number }>
}

function greeting(): string {
  const hour = new Date().getHours()
  if (hour < 12) return 'Good morning'
  if (hour < 17) return 'Good afternoon'
  return 'Good evening'
}

export default function DashboardPage({ session, navigate }: DashboardPageProps) {
  const { user, store } = session
  const [storeData, setStoreData] = useState<StoreApiResponse | null>(null)
  const [storeError, setStoreError] = useState('')
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    api<StoreApiResponse>('/store')
      .then((data) => {
        if (!cancelled) setStoreData(data)
      })
      .catch(() => {
        if (!cancelled) setStoreError('Store settings could not be loaded from the local server.')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  const firstName = user.displayName.split(/\s+/)[0] ?? user.displayName
  const series = storeData?.invoiceSeries ?? []
  const activeSeries = series.filter((item) => item.active)
  const roleText = user.roles.map(roleLabel).join(' · ')
  const modules = MODULES.filter((module) => canAccess(user.permissions, module.permissions))

  const readiness = [
    {
      label: 'Local server',
      value: 'Connected',
      detail: 'The workspace is answering on this PC.',
      tone: 'good' as const,
      icon: 'shield' as const,
    },
    {
      label: 'Store profile',
      value: storeData ? 'Configured' : loading ? 'Loading…' : 'Needs attention',
      detail: storeData ? `${storeData.store.name} · ${storeData.store.gst_mode === 'unregistered' ? 'Unregistered' : storeData.store.gst_mode === 'composition' ? 'Composition GST' : 'Regular GST'}` : storeError || 'Reading local settings…',
      tone: storeData ? ('good' as const) : loading ? ('neutral' as const) : ('warn' as const),
      icon: 'store' as const,
    },
    {
      label: 'Invoice series',
      value: loading ? 'Loading…' : `${activeSeries.length} active`,
      detail: activeSeries[0] ? `${activeSeries[0].prefix}… · next ${activeSeries[0].next_number}` : 'Configure a series before billing.',
      tone: activeSeries.length > 0 ? ('good' as const) : loading ? ('neutral' as const) : ('warn' as const),
      icon: 'invoices' as const,
    },
    {
      label: 'Your access',
      value: roleText || 'Staff',
      detail: `${user.permissions.length} permissions granted for this store.`,
      tone: 'neutral' as const,
      icon: 'user' as const,
    },
  ]

  return (
    <div className="dashboard-page">
      <PageHeader
        eyebrow="Workspace overview"
        title={`${greeting()}, ${firstName}.`}
        description={`Everything starts from the local ledger. Today’s business date is ${formatBusinessDate(store.businessDate)} and the counter data lives on this PC.`}
        actions={
          canAccess(user.permissions, ['sale.create']) ? (
            <button type="button" className="btn btn-primary" onClick={() => navigate('/billing')}>
              <Icon name="billing" size={18} /> Open counter billing
            </button>
          ) : undefined
        }
      />

      <section className="overview-banner">
        <div className="overview-banner-copy">
          <div className="overview-banner-badge">
            <span className="pulse-dot" aria-hidden="true" /> Local workspace ready
          </div>
          <h2>
            {store.name}
            <span> is running on this PC.</span>
          </h2>
          <p>
            {navigator.onLine
              ? 'The internet is available, but none of the core workflows depend on it. You can keep working if it drops.'
              : 'You are offline. Sign-in, records and the local ledger continue to work from this PC.'}
          </p>
          <div className="overview-banner-meta">
            <span>
              <Icon name="clock" size={15} /> Business day {formatBusinessDate(store.businessDate)}
            </span>
            <span>
              <Icon name="store" size={15} /> {store.gstMode === 'unregistered' ? 'Unregistered store' : store.gstMode === 'composition' ? 'Composition GST' : 'Regular GST'}
            </span>
            <span>
              <Icon name="user" size={15} /> {roleText}
            </span>
          </div>
        </div>
        <div className="overview-banner-art" aria-hidden="true">
          <div className="art-ring art-ring-one" />
          <div className="art-ring art-ring-two" />
          <div className="art-tile art-tile-ledger">
            <span className="art-tile-label">Local ledger</span>
            <div className="art-lines">
              <span style={{ width: '82%' }} />
              <span style={{ width: '64%' }} />
              <span style={{ width: '74%' }} />
            </div>
            <span className="art-tile-foot">
              <Icon name="check" size={13} /> SQLite · durable commits
            </span>
          </div>
          <div className="art-tile art-tile-stamp">
            <Icon name="shield" size={22} />
            <span>Offline-first</span>
          </div>
        </div>
      </section>

      <div className="section-heading">
        <div>
          <span className="eyebrow">At a glance</span>
          <h2>Workspace readiness</h2>
        </div>
        <button type="button" className="text-button" onClick={() => navigate('/settings')}>
          Open settings <Icon name="arrowRight" size={15} />
        </button>
      </div>

      {storeError && <p className="inline-error">{storeError}</p>}

      <div className="stat-grid">
        {readiness.map((item) => (
          <article className="stat-card" key={item.label}>
            <div className="stat-top">
              <span className="stat-icon">
                <Icon name={item.icon} size={20} />
              </span>
              <span className={`stat-indicator stat-${item.tone}`} />
            </div>
            <div className="stat-label">{item.label}</div>
            <div className="stat-value">{item.value}</div>
            <div className="stat-detail">{item.detail}</div>
          </article>
        ))}
      </div>

      <div className="dashboard-columns">
        <section className="panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Operational picture</span>
              <h3>Today at the counter</h3>
            </div>
            <span className="status-pill status-warn">Metrics module in delivery</span>
          </div>
          <div className="coming-panel">
            <div className="coming-icon">
              <Icon name="reports" size={24} />
            </div>
            <div>
              <strong>Live sales, collections and action queues are not connected yet.</strong>
              <p>
                The reporting slice is being built on top of the same local ledger. Until it lands, this panel deliberately shows no sales or cash figures — you won’t see placeholder numbers in a
                pharmacy workspace.
              </p>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/reports')}>
                Preview reporting scope <Icon name="arrowRight" size={15} />
              </button>
            </div>
          </div>
          <div className="flow-strip" aria-label="Core local flow">
            <span>
              <Icon name="receiving" size={16} /> Receive
            </span>
            <Icon name="chevronRight" size={14} />
            <span>
              <Icon name="inventory" size={16} /> Stock ledger
            </span>
            <Icon name="chevronRight" size={14} />
            <span>
              <Icon name="billing" size={16} /> Bill
            </span>
            <Icon name="chevronRight" size={14} />
            <span>
              <Icon name="closing" size={16} /> Close day
            </span>
          </div>
        </section>

        <section className="panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Delivery map</span>
              <h3>Modules you can explore</h3>
            </div>
            <span className="panel-count">{modules.length}</span>
          </div>
          <div className="module-list">
            {modules.slice(0, 6).map((module) => (
              <button type="button" key={module.path} className="module-list-item" onClick={() => navigate(module.path)}>
                <span className="module-list-icon">
                  <Icon name={module.icon} size={19} />
                </span>
                <span className="module-list-text">
                  <strong>{module.title}</strong>
                  <span>{module.kicker}</span>
                </span>
                <Icon name="chevronRight" size={16} />
              </button>
            ))}
          </div>
          {modules.length > 6 && (
            <button type="button" className="text-button module-more" onClick={() => navigate('/settings')}>
              All modules are listed in the sidebar <Icon name="arrowRight" size={15} />
            </button>
          )}
        </section>
      </div>

      <div className="dashboard-footnote">
        <Icon name="info" size={16} />
        <span>
          This workspace is being delivered in reviewed slices. <strong>Readiness cards above use live local data</strong>; operational modules show an honest preview until their screens
          are approved.
        </span>
      </div>
    </div>
  )
}
