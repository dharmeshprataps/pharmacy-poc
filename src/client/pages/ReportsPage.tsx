import { useEffect, useMemo, useState, type KeyboardEvent } from 'react'
import type { User } from '../api'
import { formatBusinessDate, roleLabel } from '../api'
import { Icon, type IconName } from '../components/Icons'
import { Alert, Field, PageHeader } from '../components/Ui'
import { isoAddDays, isValidIsoDate } from '../format'
import { queryValue, setQueryParams } from '../persist'
import AbcReport from './reports/AbcReport'
import AccountingReport from './reports/AccountingReport'
import AuditReport from './reports/AuditReport'
import DashboardReport from './reports/DashboardReport'
import ExpiryExposureReport from './reports/ExpiryExposureReport'
import InventoryReport from './reports/InventoryReport'
import ProfitReport from './reports/ProfitReport'
import SalesReport from './reports/SalesReport'
import TaxReport from './reports/TaxReport'

interface ReportsPageProps {
  user: User
  businessDate: string
  fiscalYearStart: string
  navigate: (to: string) => void
}

type TabId = 'dashboard' | 'inventory' | 'tax' | 'profit' | 'abc' | 'sales' | 'audit' | 'accounting' | 'expiry'

interface TabDef {
  id: TabId
  label: string
  req: string
  icon: IconName
  permissions: string[]
  singleDate?: boolean
}

const TABS: TabDef[] = [
  { id: 'dashboard', label: 'Owner dashboard', req: 'RPT-01', icon: 'dashboard', permissions: ['report.dashboard'], singleDate: true },
  { id: 'inventory', label: 'Inventory', req: 'RPT-02', icon: 'inventory', permissions: ['report.inventory'], singleDate: true },
  { id: 'tax', label: 'GST & tax', req: 'FIN-04', icon: 'invoices', permissions: ['report.tax'] },
  { id: 'profit', label: 'COGS & profit', req: 'FIN-05', icon: 'reports', permissions: ['report.profit'] },
  { id: 'abc', label: 'ABC & dead stock', req: 'RPT-04', icon: 'catalogue', permissions: ['report.financial', 'report.profit', 'report.inventory'] },
  { id: 'sales', label: 'Sales summary', req: 'RPT-01', icon: 'billing', permissions: ['report.financial'] },
  { id: 'audit', label: 'Operator audit', req: 'RPT-03', icon: 'shield', permissions: ['report.audit', 'audit.read'] },
  { id: 'accounting', label: 'Accounting & journals', req: 'FIN-06', icon: 'reports', permissions: ['report.financial'], singleDate: true },
  { id: 'expiry', label: 'Expiry & recovery', req: 'EXP-05', icon: 'expiry', permissions: ['report.inventory'], singleDate: true },
]

function tabFromSearch(search: string): TabId | null {
  try {
    const raw = new URLSearchParams(search).get('tab')
    return TABS.find((item) => item.id === raw)?.id ?? null
  } catch {
    return null
  }
}

export default function ReportsPage({ user, businessDate, fiscalYearStart, navigate }: ReportsPageProps) {
  const can = (permission: string) => user.permissions.includes(permission)
  const visibleTabs = useMemo(() => TABS.filter((tab) => tab.permissions.some((permission) => user.permissions.includes(permission))), [user.permissions])
  const [tab, setTab] = useState<TabId>(() => {
    const fromQuery = tabFromSearch(window.location.search)
    return fromQuery && visibleTabs.some((item) => item.id === fromQuery) ? fromQuery : visibleTabs[0]?.id ?? 'dashboard'
  })
  const activeTab = visibleTabs.find((item) => item.id === tab) ?? visibleTabs[0]

  // Deep links from the Overview cards use /reports?tab=<id>; keep the tab in sync on browser back/forward and in-app navigation.
  useEffect(() => {
    const syncFromUrl = () => {
      const fromQuery = tabFromSearch(window.location.search)
      if (fromQuery && visibleTabs.some((item) => item.id === fromQuery)) setTab(fromQuery)
      else if (!fromQuery) setTab(visibleTabs[0]?.id ?? 'dashboard')
      // Dates follow the same URL round-trip as the tab (Back/Forward between report tabs).
      const urlDate = queryValue('date')
      const urlFrom = queryValue('from')
      const urlTo = queryValue('to')
      setDate(isValidIsoDate(urlDate) ? urlDate : businessDate)
      setFrom(isValidIsoDate(urlFrom) ? urlFrom : businessDate)
      setTo(isValidIsoDate(urlTo) ? urlTo : businessDate)
    }
    window.addEventListener('popstate', syncFromUrl)
    window.addEventListener('pharmacy:navigate', syncFromUrl)
    return () => {
      window.removeEventListener('popstate', syncFromUrl)
      window.removeEventListener('pharmacy:navigate', syncFromUrl)
    }
  }, [visibleTabs])

  // SYS-02: the report tab and date range live in the URL so a reload, a shared link or Back/Forward
  // restores the same report view.
  // Entering Reports with the keyboard lands on the active tab so ←/→ switch reports immediately.
  useEffect(() => {
    document.getElementById(`rpt-tab-${activeTab?.id ?? ''}`)?.focus({ preventScroll: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [date, setDate] = useState(() => {
    const fromQuery = queryValue('date')
    return isValidIsoDate(fromQuery) ? fromQuery : businessDate
  })
  const [from, setFrom] = useState(() => {
    const fromQuery = queryValue('from')
    return isValidIsoDate(fromQuery) ? fromQuery : businessDate
  })
  const [to, setTo] = useState(() => {
    const fromQuery = queryValue('to')
    return isValidIsoDate(fromQuery) ? fromQuery : businessDate
  })
  const [refreshKey, setRefreshKey] = useState(0)

  useEffect(() => {
    const usesSingleDate = activeTab?.singleDate === true
    // Keep default-date URLs clean (/reports?tab=sales stays shareable and matches
    // the Overview deep links); any date the operator changes away from the
    // business-day default is persisted so a reload restores the same range.
    if (usesSingleDate) {
      setQueryParams({ date: date !== businessDate ? date : null, from: null, to: null })
    } else {
      setQueryParams({ date: null, from: from !== businessDate ? from : null, to: to !== businessDate ? to : null })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, from, to, activeTab?.singleDate])

  const canExport = can('report.export')
  const canOpenClose = can('shift.open') || can('shift.close') || can('report.financial')
  const roleText = user.roles.map(roleLabel).join(' · ')

  const datePresets = useMemo(() => {
    if (activeTab?.singleDate) {
      return [
        { label: 'Business day', date: businessDate, from: businessDate, to: businessDate },
        { label: 'Month start', date: `${businessDate.slice(0, 8)}01`, from: `${businessDate.slice(0, 8)}01`, to: businessDate },
      ]
    }
    return [
      { label: 'Business day', date: businessDate, from: businessDate, to: businessDate },
      { label: 'Last 7 days', date: businessDate, from: isoAddDays(businessDate, -6), to: businessDate },
      { label: 'Fiscal year to date', date: businessDate, from: fiscalYearStart, to: businessDate },
    ]
  }, [activeTab?.singleDate, businessDate, fiscalYearStart])

  const singleDate = activeTab?.singleDate === true
  const dateValid = isValidIsoDate(date)
  const rangeValid = isValidIsoDate(from) && isValidIsoDate(to) && from <= to
  const valid = singleDate ? dateValid : rangeValid

  const selectTab = (next: TabId) => {
    setTab(next)
    try {
      const url = new URL(window.location.href)
      url.searchParams.set('tab', next)
      window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`)
    } catch {
      /* URL updates are a convenience; the tab still changes without them */
    }
  }
  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return
    if (!activeTab || visibleTabs.length === 0) return
    event.preventDefault()
    const index = visibleTabs.findIndex((item) => item.id === activeTab.id)
    let next = index
    if (event.key === 'ArrowRight') next = (index + 1) % visibleTabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + visibleTabs.length) % visibleTabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = visibleTabs.length - 1
    const target = visibleTabs[next]
    if (!target) return
    selectTab(target.id)
    document.getElementById(`rpt-tab-${target.id}`)?.focus()
  }

  return (
    <div className="reports-page">
      <PageHeader
        eyebrow="RPT-01 – RPT-04 · FIN-04 – FIN-06"
        title="Reports & exports"
        description={`Oversight derived from committed records. The store’s business date is ${formatBusinessDate(businessDate)}; reports opened from here are read-only and permission-filtered by role.`}
        actions={
          <>
            <button type="button" className="btn btn-secondary" onClick={() => setRefreshKey((value) => value + 1)}>
              <Icon name="refresh" size={16} /> Refresh report
            </button>
            {canOpenClose && (
              <button type="button" className="btn btn-primary" onClick={() => navigate('/closing')}>
                <Icon name="closing" size={17} /> Open daily close
              </button>
            )}
          </>
        }
      />

      <section className="panel rpt-toolbar" aria-label="Report sections and date filters">
        <div className="rpt-tabbar" role="tablist" aria-label="Report sections" onKeyDown={onTabKeyDown}>
          {visibleTabs.map((item) => {
            const selected = item.id === activeTab?.id
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                id={`rpt-tab-${item.id}`}
                aria-selected={selected}
                aria-controls="rpt-panel"
                tabIndex={selected ? 0 : -1}
                className={`rpt-tab ${selected ? 'rpt-tab-active' : ''}`}
                onClick={() => selectTab(item.id)}
              >
                <Icon name={item.icon} size={17} />
                <span className="rpt-tab-text">
                  <span>{item.label}</span>
                  <small>{item.req}</small>
                </span>
              </button>
            )
          })}
        </div>

        <div className="rpt-datebar">
          <div className="rpt-date-fields">
            {singleDate ? (
              <Field
                label={activeTab?.id === 'inventory' ? 'Valuation as of' : activeTab?.id === 'accounting' ? 'Books as of' : activeTab?.id === 'expiry' ? 'Exposure as of' : 'Business date'}
                name="reportDate"
                type="date"
                value={date}
                onChange={setDate}
                error={dayError(date)}
              />
            ) : (
              <>
                <Field label="From" name="reportFrom" type="date" value={from} onChange={setFrom} />
                <Field label="To" name="reportTo" type="date" value={to} onChange={setTo} />
              </>
            )}
          </div>
          <div className="rpt-presets" role="group" aria-label="Quick date presets">
            {datePresets.map((preset) => {
              const active = singleDate
                ? date === preset.date
                : from === preset.from && to === preset.to
              return (
                <button
                  key={preset.label}
                  type="button"
                  className={`fin-filter-chip ${active ? 'fin-filter-chip-active' : ''}`}
                  aria-pressed={active}
                  onClick={() => {
                    setDate(preset.date)
                    setFrom(preset.from)
                    setTo(preset.to)
                  }}
                >
                  {preset.label}
                </button>
              )
            })}
          </div>
          <span className="rpt-date-note">
            <Icon name="shield" size={14} /> Signed in as {user.displayName} ({roleText || 'staff'}). {visibleTabs.length} of {TABS.length} reports are available to your role; the server enforces the same
            permission checks.{canExport ? ' CSV export is available for the reports that support it.' : ' CSV export is not granted to your role.'}
          </span>
        </div>
      </section>

      <div id="rpt-panel" role="tabpanel" aria-labelledby={activeTab ? `rpt-tab-${activeTab.id}` : undefined}>
        {!activeTab ? (
          <Alert tone="info" title="No reports are available for your role">
            Your account has no report permission. Ask the store owner if you need access.
          </Alert>
        ) : !valid ? (
          <Alert tone="error" title="Check the report dates">
            {singleDate
              ? 'Choose a valid report date (YYYY-MM-DD) to load this report.'
              : isValidIsoDate(from) && isValidIsoDate(to)
                ? 'The From date must be on or before the To date.'
                : 'Choose valid From and To dates (YYYY-MM-DD) to load this report.'}
          </Alert>
        ) : activeTab.id === 'dashboard' ? (
          <DashboardReport date={date} refreshKey={refreshKey} navigate={navigate} />
        ) : activeTab.id === 'inventory' ? (
          <InventoryReport date={date} refreshKey={refreshKey} canExport={canExport} />
        ) : activeTab.id === 'tax' ? (
          <TaxReport from={from} to={to} refreshKey={refreshKey} canExport={canExport} />
        ) : activeTab.id === 'profit' ? (
          <ProfitReport from={from} to={to} refreshKey={refreshKey} canExport={canExport} />
        ) : activeTab.id === 'abc' ? (
          <AbcReport from={from} to={to} refreshKey={refreshKey} />
        ) : activeTab.id === 'sales' ? (
          <SalesReport from={from} to={to} refreshKey={refreshKey} />
        ) : activeTab.id === 'accounting' ? (
          <AccountingReport date={date} refreshKey={refreshKey} canExport={canExport} canManage={can('accounting.manage')} canReopen={can('store.manage')} />
        ) : activeTab.id === 'expiry' ? (
          <ExpiryExposureReport date={date} refreshKey={refreshKey} canExport={canExport} canManage={can('expiry.manage')} />
        ) : (
          <AuditReport from={from} to={to} refreshKey={refreshKey} canExport={canExport} />
        )}
      </div>
    </div>
  )
}

function dayError(value: string): string | undefined {
  if (!value) return 'Choose a date to load this report.'
  if (!isValidIsoDate(value)) return 'Enter a real date (YYYY-MM-DD).'
  return undefined
}
