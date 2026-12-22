import { useCallback, useEffect, useMemo, useState } from 'react'
import type { SessionInfo } from '../api'
import { api, formatBusinessDate, roleLabel } from '../api'
import { Icon, type IconName } from '../components/Icons'
import { Alert, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { formatCount, formatPaise, formatQty } from '../format'
import { MODULES, canAccess } from '../routes'

interface DashboardPageProps {
  session: Required<Pick<SessionInfo, 'user' | 'store'>>
  navigate: (path: string) => void
}

interface OverviewDashboard {
  date: string
  financialsRedacted: boolean
  sales?: { count: number; totalPaise: number; taxablePaise: number; cogsPaise: number }
  collections: { totalPaise: number }
  pendingDigital: { count: number; amountPaise: number }
  dues?: {
    customer: { totalPaise: number; partiesWithDues: number }
    supplier: { totalPaise: number; partiesWithDues: number }
  }
  openShortages: { count: number; qtyBase: number }
  openClaims: { count: number }
  expiryActions?: {
    expired?: { lots: number; qtyBase: number }
    expiringWithin30?: { lots: number; qtyBase: number }
    returnable?: { lots: number; qtyBase: number }
    returnWindowClosed?: { lots: number; qtyBase: number }
    termsUnverified?: { lots: number; qtyBase: number }
  }
  openShift: { id: string; openingCashPaise?: number; expectedCashPaise?: number; cashDetailsRedacted?: boolean } | null
  redaction: { requiredPermission: string }
}

interface OverviewCard {
  id: string
  label: string
  value: string
  detail: string
  icon: IconName
  path: string
  tone: 'neutral' | 'good' | 'warn' | 'bad' | 'info'
  /** Short label for the drill-down link underneath the value. */
  action: string
}

function greeting(): string {
  const hour = new Date().getHours()
  if (hour < 12) return 'Good morning'
  if (hour < 17) return 'Good afternoon'
  return 'Good evening'
}

const QUICK_ACTIONS: Array<{ label: string; path: string; icon: IconName; permissions?: string[]; combo?: string; title: string }> = [
  { label: 'New bill', path: '/billing', icon: 'billing', permissions: ['sale.create'], combo: 'Alt+Shift+B', title: 'Start a new counter bill' },
  { label: 'Medicine lookup', path: '/catalogue', icon: 'catalogue', title: 'Search the medicine catalogue' },
  { label: 'Receive stock', path: '/receiving', icon: 'receiving', permissions: ['purchase.read'], combo: 'Alt+Shift+R', title: 'Receive a supplier invoice' },
  { label: 'Shortage book', path: '/reorder', icon: 'reorder', permissions: ['shortage.manage', 'reorder.manage', 'purchase_order.manage'], combo: 'Alt+Shift+S', title: 'Capture and review shortages / reorder' },
  { label: 'Expiry review', path: '/expiry', icon: 'expiry', permissions: ['expiry.read'], combo: 'Alt+Shift+E', title: 'Review expiry risk and supplier claims' },
  { label: 'Daily close', path: '/closing', icon: 'closing', permissions: ['shift.open', 'shift.close', 'report.financial'], combo: 'Alt+Shift+D', title: 'Open, reconcile or close the cash drawer' },
]

export default function DashboardPage({ session, navigate }: DashboardPageProps) {
  const { user, store } = session
  const canSeeDashboard = user.permissions.includes('report.dashboard')
  const [overview, setOverview] = useState<OverviewDashboard | null>(null)
  const [overviewLoading, setOverviewLoading] = useState(false)
  const [overviewError, setOverviewError] = useState('')
  const [overviewReload, setOverviewReload] = useState(0)

  const loadOverview = useCallback(() => setOverviewReload((value) => value + 1), [])

  useEffect(() => {
    if (!canSeeDashboard) {
      setOverview(null)
      setOverviewLoading(false)
      return
    }
    let cancelled = false
    setOverviewLoading(true)
    setOverviewError('')
    api<OverviewDashboard>(`/reports/dashboard?date=${encodeURIComponent(store.businessDate)}`)
      .then((data) => {
        if (!cancelled) setOverview(data)
      })
      .catch((error) => {
        if (!cancelled) {
          setOverview(null)
          setOverviewError(error instanceof Error ? error.message : 'Today’s figures could not be loaded from the local server.')
        }
      })
      .finally(() => {
        if (!cancelled) setOverviewLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [canSeeDashboard, store.businessDate, overviewReload])

  const firstName = user.displayName.split(/\s+/)[0] ?? user.displayName
  const roleText = user.roles.map(roleLabel).join(' · ')
  const modules = MODULES.filter((module) => canAccess(user.permissions, module.permissions))
  const quickActions = useMemo(
    () => QUICK_ACTIONS.filter((action) => !action.permissions || canAccess(user.permissions, action.permissions)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [user.permissions],
  )

  const cards = useMemo<OverviewCard[]>(() => {
    if (!overview) return []
    const list: OverviewCard[] = []
    if (overview.sales) {
      list.push({
        id: 'sales',
        label: 'Sales billed (incl. GST)',
        value: formatPaise(overview.sales.totalPaise),
        detail: `${formatCount(overview.sales.count)} posted bill${overview.sales.count === 1 ? '' : 's'} · not net of returns`,
        icon: 'reports',
        path: '/reports?tab=sales',
        tone: 'good',
        action: 'Open sales summary',
      })
    }
    list.push({
      id: 'collections',
      label: 'Collections',
      value: formatPaise(overview.collections.totalPaise),
      detail: 'Confirmed cash/UPI/card + customer receipts · pending digital excluded',
      icon: 'closing',
      path: '/reports?tab=dashboard',
      tone: 'good',
      action: 'Open collection detail',
    })
    list.push({
      id: 'pending-digital',
      label: 'Pending digital',
      value: formatPaise(overview.pendingDigital.amountPaise),
      detail: `${formatCount(overview.pendingDigital.count)} UPI/card tender${overview.pendingDigital.count === 1 ? '' : 's'} awaiting confirmation · not settled cash`,
      icon: 'clock',
      path: '/reports?tab=dashboard',
      tone: overview.pendingDigital.count > 0 ? 'warn' : 'neutral',
      action: 'Review pending tenders',
    })
    if (overview.openShift) {
      const expected = overview.openShift.expectedCashPaise
      list.push({
        id: 'open-shift',
        label: 'Open shift',
        value: 'Open now',
        detail: expected !== undefined ? `Expected ${formatPaise(expected)} in the drawer` : 'Cash details hidden for your role',
        icon: 'closing',
        path: '/closing',
        tone: 'good',
        action: 'Continue daily close',
      })
    } else {
      list.push({
        id: 'open-shift',
        label: 'Open shift',
        value: 'No shift open',
        detail: 'Open the cash drawer before taking cash sales',
        icon: 'closing',
        path: '/closing',
        tone: 'warn',
        action: 'Open the cash shift',
      })
    }
    list.push({
      id: 'shortages',
      label: 'Open shortages',
      value: formatCount(overview.openShortages.count),
      detail: `${formatQty(overview.openShortages.qtyBase)} base unit${overview.openShortages.qtyBase === 1 ? '' : 's'} short · shortage & reorder book`,
      icon: 'reorder',
      path: '/reorder',
      tone: overview.openShortages.count > 0 ? 'warn' : 'neutral',
      action: 'Open shortage book',
    })
    const within30 = overview.expiryActions?.expiringWithin30
    const expired = overview.expiryActions?.expired
    const returnable = overview.expiryActions?.returnable
    list.push({
      id: 'expiring',
      label: 'Expiring in 30 days',
      value: `${formatCount(within30?.lots ?? 0)} lot${(within30?.lots ?? 0) === 1 ? '' : 's'}`,
      detail: `${formatQty(within30?.qtyBase ?? 0)} base units · ${formatCount(expired?.lots ?? 0)} expired · ${formatCount(returnable?.lots ?? 0)} returnable to supplier`,
      icon: 'expiry',
      path: '/expiry?window=30',
      tone: (within30?.lots ?? 0) > 0 ? 'warn' : 'neutral',
      action: 'Review expiry & claims',
    })
    if (!overview.financialsRedacted && overview.dues) {
      list.push({
        id: 'supplier-dues',
        label: 'Supplier dues',
        value: formatPaise(overview.dues.supplier.totalPaise),
        detail: `${formatCount(overview.dues.supplier.partiesWithDues)} supplier${overview.dues.supplier.partiesWithDues === 1 ? '' : 's'} with dues · as-of snapshot`,
        icon: 'suppliers',
        path: '/reports?tab=dashboard',
        tone: 'neutral',
        action: 'Open dues detail',
      })
      list.push({
        id: 'customer-dues',
        label: 'Customer dues',
        value: formatPaise(overview.dues.customer.totalPaise),
        detail: `${formatCount(overview.dues.customer.partiesWithDues)} customer${overview.dues.customer.partiesWithDues === 1 ? '' : 's'} with dues · as-of snapshot`,
        icon: 'customers',
        path: '/reports?tab=dashboard',
        tone: 'neutral',
        action: 'Open dues detail',
      })
    } else {
      list.push({
        id: 'claims',
        label: 'Open supplier claims',
        value: formatCount(overview.openClaims.count),
        detail: 'Draft, dispatched or partially settled supplier returns · current queue',
        icon: 'expiry',
        path: '/expiry?tab=returns',
        tone: overview.openClaims.count > 0 ? 'warn' : 'neutral',
        action: 'Open supplier returns',
      })
    }
    return list
  }, [overview])

  return (
    <div className="dashboard-page ov-page">
      <PageHeader
        eyebrow="Workspace overview"
        title={`${greeting()}, ${firstName}.`}
        description={`Business day ${formatBusinessDate(store.businessDate)} · ${store.name} · ${roleText || 'Staff'}. What needs attention today, with a direct route to each source.`}
        actions={
          canAccess(user.permissions, ['sale.create']) ? (
            <button type="button" className="btn btn-primary ov-new-bill" onClick={() => navigate('/billing')} title="Start a new counter bill (Alt+Shift+B)">
              <Icon name="billing" size={18} /> New bill
            </button>
          ) : canAccess(user.permissions, ['sale.reprint', 'report.financial']) ? (
            <button type="button" className="btn btn-secondary" onClick={() => navigate('/reports?tab=dashboard')}>
              <Icon name="reports" size={17} /> Open reports
            </button>
          ) : undefined
        }
      />

      <div className="ov-context" aria-label="Working context">
        <span className="ov-context-item">
          <Icon name="store" size={14} /> {store.name}
        </span>
        <span className="ov-context-item">
          <Icon name="clock" size={14} /> Business day <strong>{formatBusinessDate(store.businessDate)}</strong>
        </span>
        <span className="ov-context-item">
          <Icon name="user" size={14} /> {roleText || 'Staff'}
        </span>
        <span className="ov-context-item ov-context-ok">
          <Icon name="shield" size={14} /> Local ledger on this PC · offline-ready
        </span>
        <span className="ov-context-spacer" />
        <span className="ov-context-hint">
          Press <kbd>?</kbd> for keyboard shortcuts
        </span>
      </div>

      {quickActions.length > 0 && (
        <nav className="ov-quickbar" aria-label="Frequent actions">
          {quickActions.map((action) => (
            <button
              key={action.path}
              type="button"
              className={`ov-quick ${action.path === '/billing' ? 'ov-quick-primary' : ''}`}
              onClick={() => navigate(action.path)}
              title={action.combo ? `${action.title} (${action.combo})` : action.title}
              data-testid={`ov-quick-${action.path.replace(/^\//, '')}`}
            >
              <Icon name={action.icon} size={16} />
              <span>{action.label}</span>
              {action.combo && <kbd className="ov-quick-kbd">{action.combo.replace('Alt+Shift+', 'A+S+')}</kbd>}
            </button>
          ))}
        </nav>
      )}

      <div className="section-heading ov-section-head">
        <div>
          <span className="eyebrow">Live actionable signals</span>
          <h2>Today at the counter</h2>
        </div>
        <div className="ov-section-actions">
          {canSeeDashboard && overview ? (
            <StatusPill tone={overview.financialsRedacted ? 'info' : 'good'}>{overview.financialsRedacted ? 'Redacted view for your role' : 'Live from the local ledger'}</StatusPill>
          ) : (
            <span className="status-pill status-warn">{canSeeDashboard ? 'Reading ledger…' : 'Role-restricted'}</span>
          )}
          {canSeeDashboard && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={loadOverview} disabled={overviewLoading} aria-label="Refresh overview figures">
              <Icon name="refresh" size={14} /> Refresh
            </button>
          )}
        </div>
      </div>

      {!canSeeDashboard ? (
        <section className="panel ov-role-note" aria-label="Role-restricted overview">
          <span className="ov-role-icon">
            <Icon name="lock" size={22} />
          </span>
          <div>
            <strong>Your role does not include the owner dashboard.</strong>
            <p>
              Today’s sales, collections and action queues are available to roles with the <code>report.dashboard</code> permission. No figures are shown here because the server would refuse them
              for this account. Use the quick actions above to start work.
            </p>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/reports')}>
              See what your role can report <Icon name="arrowRight" size={15} />
            </button>
          </div>
        </section>
      ) : overviewLoading && !overview ? (
        <div className="panel ov-live-loading" role="status" aria-live="polite">
          <Spinner size={20} /> <span>Reading today’s committed records from the local ledger…</span>
        </div>
      ) : overviewError ? (
        <Alert tone="error" title="Today’s figures could not be loaded">
          {overviewError} No placeholder totals are shown in their place.
          <div className="ov-live-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={loadOverview}>
              <Icon name="refresh" size={15} /> Try again
            </button>
          </div>
        </Alert>
      ) : overview ? (
        <>
          {overview.financialsRedacted && (
            <Alert tone="info" title="Financial figures are hidden for your role">
              Your role sees the safe operational dashboard only. Sales, dues, COGS, cost valuations and shift cash details are omitted by the API — not shown as zero. Full figures need the{' '}
              <code>{overview.redaction.requiredPermission}</code> permission.
            </Alert>
          )}
          <div className="ov-card-grid" aria-label={`Actionable signals for ${formatBusinessDate(overview.date)}`}>
            {cards.map((card) => (
              <button
                key={card.id}
                type="button"
                className={`ov-card ov-card-${card.tone}`}
                onClick={() => navigate(card.path)}
                aria-label={`${card.label}: ${card.value}. ${card.action}`}
                data-testid={`ov-card-${card.id}`}
                title={`${card.action} — ${card.detail}`}
              >
                <span className="ov-card-top">
                  <span className="ov-card-icon">
                    <Icon name={card.icon} size={16} />
                  </span>
                  <Icon name="arrowRight" size={14} />
                </span>
                <span className="ov-card-label">{card.label}</span>
                <strong className="ov-card-value">{card.value}</strong>
                <span className="ov-card-detail">{card.detail}</span>
                <span className="ov-card-action">{card.action}</span>
              </button>
            ))}
          </div>
          <div className="ov-live-foot">
            <span className="ov-live-note">
              <Icon name="clock" size={14} /> Figures for business date {formatBusinessDate(overview.date)}. {overview.openShift ? 'A cash shift is open now.' : 'No cash shift is open right now.'} Select any
              card to open the filtered source.
            </span>
            <span className="ov-live-actions">
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/reports?tab=dashboard')}>
                <Icon name="reports" size={15} /> Full owner dashboard
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/closing')}>
                <Icon name="closing" size={15} /> Daily close
              </button>
            </span>
          </div>
        </>
      ) : null}

      <details className="ov-more">
        <summary>All workspaces ({modules.length})</summary>
        <div className="ov-more-grid">
          {modules.map((module) => (
            <button type="button" key={module.path} className="ov-more-item" onClick={() => navigate(module.path)}>
              <span className="module-list-icon">
                <Icon name={module.icon} size={17} />
              </span>
              <span className="module-list-text">
                <strong>{module.title}</strong>
                <span>{module.kicker}</span>
              </span>
              <Icon name="chevronRight" size={15} />
            </button>
          ))}
        </div>
      </details>

      <div className="dashboard-footnote ov-footnote">
        <Icon name="info" size={15} />
        <span>
          This overview reads committed local records for the business date (bounded dashboard query, refreshed on open or with Refresh). Financial cards are omitted for roles without{' '}
          <code>report.financial</code> — never replaced with zero. Resuming a held bill is not in this slice; held counter drafts are not exposed by the current POS screen.
        </span>
      </div>
    </div>
  )
}
