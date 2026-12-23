import { useMemo, useState } from 'react'
import { api, errorMessage, formatBusinessDate, formatDateTime } from '../../api'
import { Icon } from '../../components/Icons'
import { Alert, Spinner, StatusPill } from '../../components/Ui'
import { formatBp, formatCount, formatPaise } from '../../format'
import { MetricCard, ReportError, ReportLoading, ReportNote, reportUrl, useReport } from './common'

type Row = Record<string, any>

const WINDOWS: Array<{ value: string; label: string }> = [
  { value: '30', label: 'Within 30 days' },
  { value: '60', label: 'Within 60 days' },
  { value: '90', label: 'Within 90 days (default)' },
  { value: 'all', label: 'All expiry dates' },
]

const DIMENSIONS: Array<{ key: 'supplier' | 'rack' | 'owner' | 'deadline'; label: string }> = [
  { key: 'supplier', label: 'Supplier' },
  { key: 'rack', label: 'Rack' },
  { key: 'owner', label: 'Owner (task)' },
  { key: 'deadline', label: 'Return deadline' },
]

interface Feedback {
  tone: 'success' | 'error' | 'warning' | 'info'
  title: string
  message: string
}

function windowLabel(value: string): string {
  return WINDOWS.find((item) => item.value === value)?.label ?? value
}

export default function ExpiryExposureReport({
  date,
  refreshKey,
  canExport,
  canManage,
}: {
  date: string
  refreshKey: number
  canExport: boolean
  canManage: boolean
}) {
  const [windowKey, setWindowKey] = useState('90')
  const [supplierId, setSupplierId] = useState('')
  const [rack, setRack] = useState('')
  const [ownerId, setOwnerId] = useState('')
  const [dimension, setDimension] = useState<'supplier' | 'rack' | 'owner' | 'deadline'>('supplier')
  const [showAllClaims, setShowAllClaims] = useState(false)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)

  const [selectedLotId, setSelectedLotId] = useState<string | null>(null)
  const [lotDetail, setLotDetail] = useState<Row | null>(null)
  const [lotLoading, setLotLoading] = useState(false)
  const [lotError, setLotError] = useState('')
  const [assigneeId, setAssigneeId] = useState('')
  const [dueDate, setDueDate] = useState('')
  const [taskNote, setTaskNote] = useState('')

  const [selectedClaimId, setSelectedClaimId] = useState<string | null>(null)
  const [claimDetail, setClaimDetail] = useState<Row | null>(null)
  const [claimLoading, setClaimLoading] = useState(false)
  const [claimError, setClaimError] = useState('')
  const [claimAssigneeId, setClaimAssigneeId] = useState('')
  const [claimDueDate, setClaimDueDate] = useState('')
  const [claimNote, setClaimNote] = useState('')

  const url = useMemo(
    () =>
      date
        ? reportUrl('/reports/expiry-exposure', {
            asOf: date,
            window: windowKey,
            supplierId,
            rack,
            ownerId,
            overdueAfterDays: 30,
            trendPoints: 8,
          })
        : null,
    [date, windowKey, supplierId, rack, ownerId],
  )
  const { state, reload } = useReport<Row>(url, refreshKey)

  if ((state.status === 'loading' || state.status === 'idle') && !state.data) return <ReportLoading label="Calculating expiry exposure, claim recovery and aging…" />
  if (state.status === 'error' && !state.data) return <ReportError title="Expiry exposure and recovery report could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null
  const data = state.data
  const totals: Row = data.totals ?? {}
  const recovery: Row = data.recovery ?? {}
  const alerts: Row = data.alerts ?? { items: [] }
  const checks: Row[] = data.reconciliation?.checks ?? []
  const failedChecks = checks.filter((check) => !check.reconciles)
  const reconciliation = data.reconciliation ?? { reconciles: false, checks: [] }
  const assignees: Row[] = data.assignees ?? []
  const filterOptions: Row = data.filterOptions ?? { suppliers: [], racks: [], owners: [] }
  const activeFilters = Boolean(supplierId || rack || ownerId || windowKey !== '90')

  const refreshDetail = async () => {
    if (selectedLotId) {
      try {
        setLotDetail(await api<Row>(`/reports/expiry-exposure/lots/${encodeURIComponent(selectedLotId)}?asOf=${encodeURIComponent(date)}`))
      } catch (error) {
        setLotError(errorMessage(error))
      }
    }
    if (selectedClaimId) {
      try {
        setClaimDetail(await api<Row>(`/reports/expiry-exposure/claims/${encodeURIComponent(selectedClaimId)}?asOf=${encodeURIComponent(date)}&overdueAfterDays=30`))
      } catch (error) {
        setClaimError(errorMessage(error))
      }
    }
  }

  const act = async (work: () => Promise<Feedback>, refreshActions = true) => {
    if (busy) return
    setBusy(true)
    setFeedback(null)
    try {
      const next = await work()
      setFeedback(next)
      if (refreshActions) {
        reload()
        await refreshDetail()
      }
    } catch (error) {
      setFeedback({ tone: 'error', title: 'Expiry follow-up action failed', message: errorMessage(error) })
    } finally {
      setBusy(false)
    }
  }

  const loadLot = async (lotId: string) => {
    setSelectedLotId(lotId)
    setLotDetail(null)
    setLotError('')
    setLotLoading(true)
    setAssigneeId('')
    setDueDate('')
    setTaskNote('')
    try {
      setLotDetail(await api<Row>(`/reports/expiry-exposure/lots/${encodeURIComponent(lotId)}?asOf=${encodeURIComponent(date)}`))
    } catch (error) {
      setLotError(errorMessage(error))
    } finally {
      setLotLoading(false)
    }
  }

  const loadClaim = async (returnId: string) => {
    setSelectedClaimId(returnId)
    setClaimDetail(null)
    setClaimError('')
    setClaimLoading(true)
    setClaimAssigneeId('')
    setClaimDueDate('')
    setClaimNote('')
    try {
      setClaimDetail(await api<Row>(`/reports/expiry-exposure/claims/${encodeURIComponent(returnId)}?asOf=${encodeURIComponent(date)}&overdueAfterDays=30`))
    } catch (error) {
      setClaimError(errorMessage(error))
    } finally {
      setClaimLoading(false)
    }
  }

  const assignLotTask = (lotId: string, batchNo: string) =>
    act(async () => {
      if (!assigneeId) return { tone: 'warning', title: 'Choose an assignee', message: 'Select the staff member who owns this follow-up.' }
      await api('/expiry/followups', { method: 'POST', body: { lotId, assigneeUserId: assigneeId, dueDate: dueDate || null, note: taskNote.trim() || null } })
      setAssigneeId('')
      setDueDate('')
      setTaskNote('')
      return { tone: 'success', title: 'Follow-up task assigned', message: `The at-risk lot ${batchNo} now has an owner; the report's Owner dimension and alerts update immediately.` }
    })

  const assignClaimTask = (lotId: string, returnId: string, returnNo: string) =>
    act(async () => {
      if (!claimAssigneeId) return { tone: 'warning', title: 'Choose an assignee', message: 'Select the staff member who owns this claim follow-up.' }
      await api('/expiry/followups', { method: 'POST', body: { lotId, supplierReturnId: returnId, assigneeUserId: claimAssigneeId, dueDate: claimDueDate || null, note: claimNote.trim() || null } })
      setClaimAssigneeId('')
      setClaimDueDate('')
      setClaimNote('')
      return { tone: 'success', title: 'Claim follow-up assigned', message: `Claim ${returnNo} is now owned by the selected staff member (claim-specific task takes precedence over the lot owner).` }
    })

  const updateTask = (taskId: string, body: Row, label: string) =>
    act(async () => {
      await api(`/expiry/followups/${taskId}`, { method: 'PATCH', body })
      return { tone: 'success', title: label, message: 'Task updated; owner grouping, overdue-task alerts and audit history are current.' }
    })

  const resetFilters = () => {
    setWindowKey('90')
    setSupplierId('')
    setRack('')
    setOwnerId('')
  }

  const groupRows: Row[] =
    dimension === 'supplier' ? data.bySupplier : dimension === 'rack' ? data.byRack : dimension === 'owner' ? data.byOwner : (data.deadlineBuckets ?? []).map((row: Row) => ({ ...row, lotCount: row.lotCount, openTasks: 0, overdueTasks: 0, claimCount: 0, claimUnrealizedRecoveryPaise: 0 }))

  const claimsToShow: Row[] = showAllClaims ? (data.claims ?? []) : (data.overdueClaims ?? [])
  const csvParams = { asOf: date, window: windowKey, supplierId, rack, ownerId, overdueAfterDays: 30 }

  const renderTask = (task: Row, compact = false) => (
    <div className="exp-task-row" key={task.id} data-testid={`expiry-task-${task.id}`}>
      <div className="exp-task-main">
        <strong>{task.title}</strong>
        <span className="exp-subtle">
          {task.assigneeName} · {task.status === 'open' ? (task.overdue ? 'Open · overdue' : 'Open') : task.status === 'done' ? 'Done' : 'Cancelled'}
          {task.dueDate ? ` · due ${formatBusinessDate(task.dueDate)}` : ' · no due date'}
          {task.supplierReturnId ? ` · claim ${task.returnNo ?? task.supplierReturnId.slice(0, 8)}` : ' · lot task'}
        </span>
        {task.note && <span className="exp-subtle">{task.note}</span>}
      </div>
      {canManage && task.status === 'open' && (
        <div className="exp-task-actions">
          <select aria-label={`Reassign task ${task.id}`} value={task.assigneeUserId} onChange={(event) => void updateTask(task.id, { assigneeUserId: event.target.value }, 'Task reassigned')} disabled={busy}>
            {assignees.map((user) => (
              <option key={user.id} value={user.id}>{user.displayName}</option>
            ))}
          </select>
          <button type="button" className="btn btn-secondary btn-xs" disabled={busy} onClick={() => void updateTask(task.id, { status: 'done' }, 'Task completed')}>
            Mark done
          </button>
          <button type="button" className="btn btn-ghost btn-xs" disabled={busy} onClick={() => void updateTask(task.id, { status: 'cancelled' }, 'Task cancelled')}>
            Cancel
          </button>
        </div>
      )}
      {canManage && task.status !== 'open' && (
        <div className="exp-task-actions">
          <button type="button" className="btn btn-secondary btn-xs" disabled={busy} onClick={() => void updateTask(task.id, { status: 'open' }, 'Task reopened')}>
            Reopen
          </button>
        </div>
      )}
      {compact ? null : null}
    </div>
  )

  return (
    <div className="rpt-report exp-report" data-testid="report-expiry-exposure">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">EXP-05 · Expiry exposure, aging &amp; realized recovery</span>
          <h2>Expiry exposure &amp; recovery — as of {formatBusinessDate(data.asOf)}</h2>
          <p className="rpt-lede">
            At-risk stock at landed cost by expiry window, return deadline, supplier, rack, lot and staff owner; claim recovery at as-of date from actual credit notes and replacements, with unresolved
            and overdue amounts aged from dispatch. Stock exposure, claim values and recovered inventory are separate views — a returned unit is counted once at cost, realized recovery is a flow, and a
            replacement receipt is a new lot counted once by its own state. Every figure reconciles to the inventory report, supplier claims, the supplier ledger credit notes and the recovery identity.
          </p>
        </div>
        <div className="rpt-head-actions">
          <StatusPill tone={reconciliation.reconciles ? 'good' : 'warn'}>{reconciliation.reconciles ? 'Reconciles to inventory & claims' : `${failedChecks.length} reconciliation difference(s)`}</StatusPill>
          {alerts.overdueClaims?.count > 0 && <StatusPill tone="bad">{formatCount(alerts.overdueClaims.count)} overdue claim{alerts.overdueClaims.count === 1 ? '' : 's'}</StatusPill>}
          {alerts.expiredStock?.count > 0 && <StatusPill tone="warn">{formatCount(alerts.expiredStock.count)} expired lot{alerts.expiredStock.count === 1 ? '' : 's'}</StatusPill>}
          {canExport && (
            <>
              <a className="btn btn-primary btn-sm rpt-csv" href={reportUrl('/reports/expiry-exposure', { ...csvParams, format: 'xlsx' })} download data-testid="expiry-export-xlsx">
                <Icon name="download" size={15} /> Exposure workbook (XLSX)
              </a>
              <a className="btn btn-secondary btn-sm rpt-csv" href={reportUrl('/reports/expiry-exposure', { ...csvParams, format: 'csv', view: 'lots' })} download data-testid="expiry-export-lots-csv">
                <Icon name="download" size={15} /> Exposure lots CSV
              </a>
              <a className="btn btn-secondary btn-sm rpt-csv" href={reportUrl('/reports/expiry-exposure', { ...csvParams, format: 'csv', view: 'claims' })} download data-testid="expiry-export-claims-csv">
                <Icon name="download" size={15} /> Claims CSV
              </a>
            </>
          )}
          {!canExport && <span className="exp-locked"><Icon name="lock" size={14} /> Export needs report.export</span>}
        </div>
      </div>

      {feedback && (
        <Alert tone={feedback.tone} title={feedback.title} onDismiss={() => setFeedback(null)}>
          {feedback.message}
        </Alert>
      )}
      {state.status === 'error' && state.data && <Alert tone="error" title="Refresh failed">Showing the last loaded exposure view; {state.error}</Alert>}

      <section className="panel exp-filters" aria-label="Exposure filters" data-testid="expiry-filters">
        <div className="field">
          <label htmlFor="exp-window">Expiry window</label>
          <select id="exp-window" value={windowKey} onChange={(event) => setWindowKey(event.target.value)}>
            {WINDOWS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="exp-supplier">Supplier</label>
          <select id="exp-supplier" value={supplierId} onChange={(event) => setSupplierId(event.target.value)}>
            <option value="">All suppliers</option>
            {(filterOptions.suppliers ?? []).map((item: Row) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="exp-rack">Rack</label>
          <select id="exp-rack" value={rack} onChange={(event) => setRack(event.target.value)}>
            <option value="">All racks</option>
            {(filterOptions.racks ?? []).map((item: string) => <option key={item} value={item}>{item}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="exp-owner">Owner</label>
          <select id="exp-owner" value={ownerId} onChange={(event) => setOwnerId(event.target.value)}>
            <option value="">All owners</option>
            {(filterOptions.owners ?? []).map((item: Row) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </div>
        <div className="exp-filter-side">
          <span className="exp-subtle">As of {formatBusinessDate(data.asOf)} · overdue threshold {data.overdueAfterDays} days</span>
          <button type="button" className="btn btn-secondary btn-sm" onClick={resetFilters} disabled={!activeFilters || busy}>Reset filters</button>
        </div>
      </section>

      <div data-testid="expiry-alerts">
        {(alerts.items ?? []).map((item: Row) => (
          <Alert key={item.kind} tone={item.severity === 'critical' ? 'error' : item.severity === 'warning' ? 'warning' : 'info'} title={item.title}>
            {item.detail}
          </Alert>
        ))}
        {(alerts.items ?? []).length === 0 && (
          <Alert tone="success" title="No expiry or claim alerts under this scope">
            No overdue unresolved claims, expired stock, passed return deadlines, unassigned at-risk lots or overdue follow-up tasks for the active filters at {formatBusinessDate(data.asOf)}.
          </Alert>
        )}
      </div>

      <div className="stat-grid rpt-metrics exp-metrics" aria-label="Expiry exposure summary">
        <MetricCard label="At-risk stock value" value={formatPaise(totals.atRiskStockValuePaise)} detail={`${formatCount(totals.lotCount)} lots · saleable ${formatPaise(totals.saleableValuePaise)} · quarantined ${formatPaise(totals.quarantinedValuePaise)} · claim state ${formatPaise(totals.claimStateValuePaise)}`} icon="inventory" tone="neutral" />
        <MetricCard label="Expired at-risk stock" value={formatPaise(totals.expiredValuePaise)} detail={`${formatCount(totals.expiredLotCount)} lot(s) past expiry · blocked ${formatPaise(totals.blockedValuePaise)} · disposed ${formatPaise(totals.disposedValuePaise)} excluded`} icon="expiry" tone={totals.expiredValuePaise > 0 ? 'warn' : 'neutral'} />
        <MetricCard label="Unresolved claim recovery" value={formatPaise(recovery.unrealizedRecoveryPaise)} detail={`${formatCount(recovery.claimCount)} dispatched claim(s) · ${formatCount(recovery.overdueClaimCount)} overdue · claimable ${formatPaise(recovery.claimableValuePaise)}`} icon="suppliers" tone={recovery.unrealizedRecoveryPaise > 0 ? 'warn' : 'neutral'} />
        <MetricCard label="Overdue unresolved" value={formatPaise(recovery.overdueUnrealizedPaise)} detail={`Claims unresolved for more than ${data.overdueAfterDays} day(s) after dispatch`} icon="expiry" tone={recovery.overdueUnrealizedPaise > 0 ? 'warn' : 'good'} />
        <MetricCard label="Realized recovery" value={formatPaise(recovery.realizedRecoveryPaise)} detail={`Credits ${formatPaise(recovery.creditedPaise)} + replacements ${formatPaise(recovery.replacementValuePaise)} · recovery rate ${formatBp(recovery.recoveryRateBp)} · approved ${formatBp(recovery.approvedRecoveryRateBp)}`} icon="check" tone="good" />
        <MetricCard label="Follow-up tasks" value={formatCount(data.followups?.openCount ?? 0)} detail={`${formatCount(data.followups?.overdueCount ?? 0)} overdue · ${formatCount(totals.unassignedLotCount)} unassigned lot(s) worth ${formatPaise(totals.unassignedValuePaise)}`} icon="user" tone={(data.followups?.overdueCount ?? 0) > 0 ? 'warn' : 'neutral'} />
      </div>

      {Number(recovery.overSettlementValuePaise ?? 0) > 0 && (
        <Alert tone="error" title={`Over-settlement detected: ${formatPaise(recovery.overSettlementValuePaise)}`}>
          <span data-testid="expiry-over-settlement">
            Actual credits/replacements + rejected value + write-offs exceed the expected claim value. The excess is exposed as overSettlementValuePaise and fails the recovery identity/reconciliation; it is not shown as negative unrecoverable. Review the legacy/direct claim rows (claims CSV column overSettlementPaise).
          </span>
        </Alert>
      )}
      {!reconciliation.reconciles && (
        <Alert tone="error" title="Reconciliation differences — review before exporting">
          {failedChecks.map((check) => `${check.label}: report ${formatPaise(check.reportValuePaise)} vs source ${formatPaise(check.sourceValuePaise)} (difference ${formatPaise(check.differencePaise)})`).join(' · ')}
        </Alert>
      )}

      <section className="panel rpt-panel" aria-label="Exposure by expiry window" data-testid="expiry-buckets">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Aging · expiry window</span>
            <h3>At-risk stock by days to expiry</h3>
            <p className="panel-sub">At-risk value excludes only disposed stock; claim-state stock (returned to supplier) is shown separately from saleable and quarantined/blocked stock so the same unit is never counted twice.</p>
          </div>
          <span className="panel-count">{windowLabel(data.window)} · {formatCount(totals.lotCount)} lots</span>
        </div>
        <div className="table-wrap">
          <table className="data-table fin-table exp-table">
            <thead>
              <tr>
                <th>Expiry window</th>
                <th className="fin-num">Lots</th>
                <th className="fin-num">At-risk qty</th>
                <th className="fin-num">At-risk cost</th>
                <th className="fin-num">Saleable</th>
                <th className="fin-num">Quarantined</th>
                <th className="fin-num">Blocked (expired/recalled)</th>
                <th className="fin-num">Claim state (returned)</th>
                <th className="fin-num">Expired value</th>
                <th className="fin-num">Return window open</th>
              </tr>
            </thead>
            <tbody>
              {(data.buckets ?? []).map((row: Row) => (
                <tr key={row.key}>
                  <td><strong>{row.label}</strong></td>
                  <td className="fin-num">{formatCount(row.lotCount)}</td>
                  <td className="fin-num">{formatCount(row.atRiskQtyBase)}</td>
                  <td className="fin-num"><strong>{formatPaise(row.atRiskStockValuePaise)}</strong></td>
                  <td className="fin-num">{formatPaise(row.saleableValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.quarantinedValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.blockedValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.claimStateValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.expiredValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.returnWindowOpenValuePaise)}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td><strong>TOTAL</strong></td>
                <td className="fin-num"><strong>{formatCount(totals.lotCount)}</strong></td>
                <td className="fin-num"><strong>{formatCount(totals.atRiskQtyBase)}</strong></td>
                <td className="fin-num"><strong>{formatPaise(totals.atRiskStockValuePaise)}</strong></td>
                <td className="fin-num"><strong>{formatPaise(totals.saleableValuePaise)}</strong></td>
                <td className="fin-num"><strong>{formatPaise(totals.quarantinedValuePaise)}</strong></td>
                <td className="fin-num"><strong>{formatPaise(totals.blockedValuePaise)}</strong></td>
                <td className="fin-num"><strong>{formatPaise(totals.claimStateValuePaise)}</strong></td>
                <td className="fin-num"><strong>{formatPaise(totals.expiredValuePaise)}</strong></td>
                <td className="fin-num"><strong>{formatPaise(totals.returnWindowOpenValuePaise)}</strong></td>
              </tr>
            </tfoot>
          </table>
        </div>
        <ReportNote>At-risk = saleable + quarantined + blocked + claim state + other on-hand (reserved/in-transit) = all-state stock cost − disposed value. At-risk stock is reported once; the claim expected/unresolved values below are a separate claim view and are not added to stock cost.</ReportNote>
      </section>

      <section className="panel rpt-panel" aria-label="Exposure by dimension" data-testid="expiry-groups">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Drill-down dimensions</span>
            <h3>Exposure by supplier, rack, owner and return deadline</h3>
            <p className="panel-sub">Stock exposure and unresolved claim value grouped by the selected dimension. Owner is the latest open follow-up task (lot task for stock; claim task first for a claim).</p>
          </div>
          <div className="rpt-register-tabs" role="group" aria-label="Exposure grouping dimension">
            {DIMENSIONS.map((item) => (
              <button key={item.key} type="button" className={`rpt-register-tab ${dimension === item.key ? 'rpt-register-tab-active' : ''}`} aria-pressed={dimension === item.key} onClick={() => setDimension(item.key)}>
                <span>{item.label}</span>
                <span className="rpt-register-count">{formatCount(groupRows.length)}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="table-wrap">
          <table className="data-table fin-table exp-table">
            <thead>
              <tr>
                <th>{DIMENSIONS.find((item) => item.key === dimension)?.label}</th>
                <th className="fin-num">Lots</th>
                <th className="fin-num">At-risk cost</th>
                <th className="fin-num">Saleable</th>
                <th className="fin-num">Quarantined</th>
                <th className="fin-num">Blocked</th>
                <th className="fin-num">Claim state</th>
                <th className="fin-num">Expired</th>
                <th className="fin-num">Open tasks</th>
                <th className="fin-num">Overdue tasks</th>
                <th className="fin-num">Claims</th>
                <th className="fin-num">Claim unresolved</th>
                <th className="fin-num">Overdue unresolved</th>
              </tr>
            </thead>
            <tbody>
              {groupRows.map((row: Row) => (
                <tr key={row.key}>
                  <td><strong>{row.label}</strong></td>
                  <td className="fin-num">{formatCount(row.lotCount)}</td>
                  <td className="fin-num"><strong>{formatPaise(row.atRiskStockValuePaise)}</strong></td>
                  <td className="fin-num">{formatPaise(row.saleableValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.quarantinedValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.blockedValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.claimStateValuePaise)}</td>
                  <td className="fin-num">{formatPaise(row.expiredValuePaise)}</td>
                  <td className="fin-num">{formatCount(row.openTasks)}</td>
                  <td className={`fin-num ${row.overdueTasks > 0 ? 'fin-neg' : ''}`}>{formatCount(row.overdueTasks)}</td>
                  <td className="fin-num">{formatCount(row.claimCount)}</td>
                  <td className="fin-num">{formatPaise(row.claimUnrealizedRecoveryPaise)}</td>
                  <td className={`fin-num ${row.overdueUnrealizedPaise > 0 ? 'fin-neg' : ''}`}>{formatPaise(row.overdueUnrealizedPaise)}</td>
                </tr>
              ))}
              {groupRows.length === 0 && (
                <tr><td colSpan={13}><span className="exp-subtle">No stock exposure or claims match the active filters.</span></td></tr>
              )}
            </tbody>
          </table>
        </div>
        <ReportNote>The return-deadline dimension uses supplier terms: open = verified and as-of ≤ expiry − return window; passed = deadline passed; unknown = unverified terms/no supplier (no recoverable value is assumed). Open/overdue task counts are per owner for the owner dimension and per included lot for other dimensions.</ReportNote>
      </section>

      <section className="panel rpt-panel" aria-label="Claim recovery and aging" data-testid="expiry-recovery">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Realized vs unrealized recovery</span>
            <h3>Claim recovery &amp; aging</h3>
            <p className="panel-sub">Actual credits and replacements recovered against approved claims, and unresolved amounts aged from dispatch. Expected = realized + unrealized + unrecoverable (identity below).</p>
          </div>
          <StatusPill tone={recovery.identity?.reconciles ? 'good' : 'bad'}>
            {Number(recovery.overSettlementValuePaise ?? 0) > 0
              ? `Over-settlement ${formatPaise(recovery.overSettlementValuePaise)}`
              : `Identity difference ${formatPaise(recovery.identity?.differencePaise ?? 0)}`}
          </StatusPill>
        </div>
        <div className="exp-recovery-grid">
          <div className="exp-kv"><span>Expected claim value</span><strong>{formatPaise(recovery.expectedValuePaise)}</strong><small>{formatCount(recovery.claimCount)} dispatched claim(s)</small></div>
          <div className="exp-kv"><span>Approved (accepted) value</span><strong>{formatPaise(recovery.acceptedValuePaise)}</strong><small>pending review {formatPaise(recovery.pendingValuePaise)} · rejected {formatPaise(recovery.rejectedValuePaise)}</small></div>
          <div className="exp-kv"><span>Realized recovery</span><strong>{formatPaise(recovery.realizedRecoveryPaise)}</strong><small>credits {formatPaise(recovery.creditedPaise)} · replacements {formatPaise(recovery.replacementValuePaise)} ({formatCount(recovery.replacementQty)} unit(s))</small></div>
          <div className="exp-kv"><span>Unrealized recovery</span><strong>{formatPaise(recovery.unrealizedRecoveryPaise)}</strong><small>of which overdue {formatPaise(recovery.overdueUnrealizedPaise)}</small></div>
          <div className="exp-kv"><span>Unrecoverable</span><strong>{formatPaise(recovery.unrecoverableValuePaise)}</strong><small>rejected value + write-offs {formatPaise(recovery.writtenOffPaise)} + residual</small></div>
          <div className="exp-kv"><span>Recovery rate</span><strong>{formatBp(recovery.recoveryRateBp)}</strong><small>realized ÷ claimable · approved-only {formatBp(recovery.approvedRecoveryRateBp)}</small></div>
        </div>
        <div className="exp-two-col">
          <div>
            <h4 className="exp-h4">Claim aging (unresolved claims)</h4>
            <div className="table-wrap">
              <table className="data-table fin-table" data-testid="expiry-aging">
                <thead><tr><th>Age bucket</th><th className="fin-num">Claims</th><th className="fin-num">Expected</th><th className="fin-num">Realized</th><th className="fin-num">Unresolved</th></tr></thead>
                <tbody>
                  {(data.claimAging ?? []).map((row: Row) => (
                    <tr key={row.key} className={row.overdue && row.claimCount > 0 ? 'exp-overdue-row' : undefined}>
                      <td><strong>{row.label}</strong></td>
                      <td className="fin-num">{formatCount(row.claimCount)}</td>
                      <td className="fin-num">{formatPaise(row.expectedValuePaise)}</td>
                      <td className="fin-num">{formatPaise(row.realizedRecoveryPaise)}</td>
                      <td className={`fin-num ${row.overdue && row.unrealizedRecoveryPaise > 0 ? 'fin-neg' : ''}`}><strong>{formatPaise(row.unrealizedRecoveryPaise)}</strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
          <div>
            <h4 className="exp-h4">Return-deadline exposure</h4>
            <div className="table-wrap">
              <table className="data-table fin-table" data-testid="expiry-deadlines">
                <thead><tr><th>Deadline status</th><th className="fin-num">Lots</th><th className="fin-num">At-risk qty</th><th className="fin-num">At-risk cost</th><th className="fin-num">Saleable</th><th className="fin-num">Claim state</th></tr></thead>
                <tbody>
                  {(data.deadlineBuckets ?? []).map((row: Row) => (
                    <tr key={row.key}>
                      <td><strong>{row.label}</strong></td>
                      <td className="fin-num">{formatCount(row.lotCount)}</td>
                      <td className="fin-num">{formatCount(row.atRiskQtyBase)}</td>
                      <td className="fin-num"><strong>{formatPaise(row.atRiskStockValuePaise)}</strong></td>
                      <td className="fin-num">{formatPaise(row.saleableValuePaise)}</td>
                      <td className="fin-num">{formatPaise(row.claimStateValuePaise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        <ReportNote>
          Recovery identity: expected {formatPaise(recovery.expectedValuePaise)} = realized {formatPaise(recovery.realizedRecoveryPaise)} + unrealized {formatPaise(recovery.unrealizedRecoveryPaise)} + unrecoverable{' '}
          {formatPaise(recovery.unrecoverableValuePaise)} (difference {formatPaise(recovery.identity?.differencePaise ?? 0)}). Unrealized = max(0, expected − rejected value − credits/replacements − write-offs); overdue = unresolved and claim age (dispatch business date → as-of) &gt; {data.overdueAfterDays} days. Write-offs are not recovery.
        </ReportNote>
      </section>

      <section className="panel rpt-panel" aria-label="Outstanding claims" data-testid="expiry-claims">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Owner follow-up queue · overdue first</span>
            <h3>{showAllClaims ? 'All dispatched claims' : 'Overdue unresolved claims'}</h3>
            <p className="panel-sub">Claims dispatched on/before as-of with unresolved recovery older than {data.overdueAfterDays} days. Mixed partial settlements show accepted/rejected quantity, actual credits/replacements, write-offs and remaining unresolved value. Click View claim for the event, ledger and dispatch evidence.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowAllClaims((value) => !value)} data-testid="expiry-toggle-claims">
            {showAllClaims ? `Show overdue only (${formatCount((data.overdueClaims ?? []).length)})` : `Show all dispatched claims (${formatCount((data.claims ?? []).length)})`}
          </button>
        </div>
        {claimsToShow.length === 0 ? (
          <div className="rpt-empty" role="status">
            <span className="rpt-empty-icon"><Icon name="check" size={24} /></span>
            <strong>{showAllClaims ? 'No claims dispatched on or before this date' : 'No overdue unresolved claims'}</strong>
            <p>{showAllClaims ? 'Supplier returns dispatched on or before the as-of date will appear here.' : 'All dispatched claims are within the overdue threshold or fully resolved at this as-of date.'}</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table fin-table exp-table" data-testid="expiry-claims-table">
              <thead>
                <tr>
                  <th>Return</th>
                  <th>Supplier</th>
                  <th>Lot / batch</th>
                  <th>Dispatched</th>
                  <th className="fin-num">Age</th>
                  <th>Status</th>
                  <th className="fin-num">Expected</th>
                  <th className="fin-num">Realized</th>
                  <th className="fin-num">Unresolved</th>
                  <th>Owner</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {claimsToShow.map((claim: Row) => (
                  <tr key={claim.returnId} className={claim.overdue ? 'exp-overdue-row' : undefined} data-testid={`expiry-claim-row-${claim.returnNo}`}>
                    <td><strong>{claim.returnNo}</strong></td>
                    <td>{claim.supplierName}</td>
                    <td>{claim.productName}<br /><span className="exp-subtle">{claim.batchNo}</span></td>
                    <td>{formatBusinessDate(claim.dispatchedDate)}</td>
                    <td className={`fin-num ${claim.overdue ? 'fin-neg' : ''}`}>{formatCount(claim.claimAgeDays)}d</td>
                    <td>{claim.overdue ? <StatusPill tone="bad">Overdue</StatusPill> : claim.unrealizedRecoveryPaise > 0 ? <StatusPill tone="warn">Open</StatusPill> : <StatusPill tone="good">Resolved</StatusPill>}</td>
                    <td className="fin-num">{formatPaise(claim.expectedValuePaise)}</td>
                    <td className="fin-num">{formatPaise(claim.realizedRecoveryPaise)}</td>
                    <td className={`fin-num ${claim.unrealizedRecoveryPaise > 0 ? 'fin-neg' : ''}`}><strong>{formatPaise(claim.unrealizedRecoveryPaise)}</strong></td>
                    <td>{claim.ownerName}</td>
                    <td><button type="button" className="btn btn-secondary btn-xs" onClick={() => void loadClaim(claim.returnId)}>View claim</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {selectedClaimId && (
        <section className="panel rpt-panel exp-drill" data-testid="expiry-claim-drilldown">
          <div className="exp-drill-head">
            <div>
              <span className="eyebrow">Claim document drill-down</span>
              <h3>{claimDetail?.claim?.returnNo ?? 'Loading claim…'}</h3>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setSelectedClaimId(null); setClaimDetail(null) }}>Close claim</button>
          </div>
          {claimLoading && <div className="rpt-loading"><Spinner size={18} /> Loading claim documents…</div>}
          {claimError && <Alert tone="error" title="Could not load claim">{claimError}</Alert>}
          {claimDetail && (
            <>
              <div className="exp-recovery-grid">
                <div className="exp-kv"><span>Claim status at as-of</span><strong>{claimDetail.claim.status}</strong><small>{claimDetail.claim.overdue ? 'Overdue unresolved' : claimDetail.claim.unrealizedRecoveryPaise > 0 ? 'Open' : 'Resolved'} · age {formatCount(claimDetail.claim.claimAgeDays)}d · dispatched {formatBusinessDate(claimDetail.claim.dispatchedDate)}</small></div>
                <div className="exp-kv"><span>Expected / claimable</span><strong>{formatPaise(claimDetail.claim.expectedValuePaise)}</strong><small>claimable {formatPaise(claimDetail.claim.claimableValuePaise)} · accepted {formatCount(claimDetail.claim.acceptedQty)} / rejected {formatCount(claimDetail.claim.rejectedQty)} / pending {formatCount(claimDetail.claim.pendingQty)}</small></div>
                <div className="exp-kv"><span>Realized recovery</span><strong>{formatPaise(claimDetail.claim.realizedRecoveryPaise)}</strong><small>credits {formatPaise(claimDetail.claim.creditedPaise)} · replacements {formatPaise(claimDetail.claim.replacementValuePaise)} · write-offs {formatPaise(claimDetail.claim.writtenOffPaise)}</small></div>
                <div className="exp-kv"><span>Unresolved / unrecoverable</span><strong>{formatPaise(claimDetail.claim.unrealizedRecoveryPaise)}</strong><small>unrecoverable {formatPaise(claimDetail.claim.unrecoverableValuePaise)} · recovery rate {formatBp(claimDetail.claim.recoveryRateBp)}</small></div>
              </div>
              <div className="exp-two-col">
                <div>
                  <h4 className="exp-h4">Supplier return events ({claimDetail.events.length})</h4>
                  <div className="table-wrap">
                    <table className="data-table fin-table">
                      <thead><tr><th>Event</th><th className="fin-num">Qty</th><th className="fin-num">Amount</th><th>Reference / note</th><th>Business date</th></tr></thead>
                      <tbody>
                        {claimDetail.events.map((event: Row) => (
                          <tr key={event.id}>
                            <td><strong>{event.type}</strong></td>
                            <td className="fin-num">{event.qtyBase ? formatCount(event.qtyBase) : '—'}</td>
                            <td className="fin-num">{event.amountPaise ? formatPaise(event.amountPaise) : '—'}</td>
                            <td>{event.reference || event.note || '—'}</td>
                            <td>{formatBusinessDate(event.businessDate)}</td>
                          </tr>
                        ))}
                        {claimDetail.events.length === 0 && <tr><td colSpan={5}><span className="exp-subtle">No claim events recorded on or before this as-of date.</span></td></tr>}
                      </tbody>
                    </table>
                  </div>
                  <h4 className="exp-h4">Supplier ledger &amp; dispatch evidence</h4>
                  <div className="table-wrap">
                    <table className="data-table fin-table">
                      <thead><tr><th>Ledger entry</th><th>Doc</th><th>Date</th><th className="fin-num">Amount</th></tr></thead>
                      <tbody>
                        {(claimDetail.ledgerEntries ?? []).map((entry: Row) => (
                          <tr key={entry.id}><td>{entry.entryType}</td><td>{entry.docNo} · {entry.description}</td><td>{formatBusinessDate(entry.docDate)}</td><td className="fin-num">{formatPaise(entry.amountPaise)}</td></tr>
                        ))}
                        {!claimDetail.dispatchMovement && <tr><td colSpan={4}><span className="exp-subtle">No dispatch movement on or before this as-of date.</span></td></tr>}
                      </tbody>
                    </table>
                  </div>
                  {claimDetail.dispatchMovement && (
                    <ReportNote>
                      Dispatch evidence: supplier_return_dispatch {formatCount(claimDetail.dispatchMovement.qtyDelta)} unit(s) → {claimDetail.dispatchMovement.state} on {formatBusinessDate(claimDetail.dispatchMovement.businessDate)}. Claim age is measured from this business date. <a href={claimDetail.slipUrl} target="_blank" rel="noreferrer">Open supplier return slip</a>.
                    </ReportNote>
                  )}
                </div>
                <div>
                  <h4 className="exp-h4">Claim follow-up tasks ({claimDetail.followups.length})</h4>
                  {claimDetail.followups.length === 0 && <p className="exp-subtle">No claim-specific or lot task yet. A claim task takes precedence for the claim owner; otherwise the lot owner is used.</p>}
                  {(claimDetail.followups ?? []).map((task: Row) => renderTask(task))}
                  {canManage && (
                    <div className="exp-assign-form">
                      <h4 className="exp-h4">Assign claim follow-up</h4>
                      <label>Assignee
                        <select aria-label={`Claim assignee for ${claimDetail.claim.returnNo}`} value={claimAssigneeId} onChange={(event) => setClaimAssigneeId(event.target.value)}>
                          <option value="">Choose staff…</option>
                          {assignees.map((user: Row) => <option key={user.id} value={user.id}>{user.displayName}</option>)}
                        </select>
                      </label>
                      <label>Due date
                        <input type="date" aria-label={`Claim due date for ${claimDetail.claim.returnNo}`} value={claimDueDate} onChange={(event) => setClaimDueDate(event.target.value)} />
                      </label>
                      <label>Note
                        <input type="text" aria-label={`Claim task note for ${claimDetail.claim.returnNo}`} value={claimNote} onChange={(event) => setClaimNote(event.target.value)} placeholder="e.g. chase final credit note" maxLength={500} />
                      </label>
                      <button type="button" className="btn btn-primary btn-sm" disabled={busy || !claimAssigneeId} onClick={() => void assignClaimTask(claimDetail.claim.lotId, claimDetail.claim.returnId, claimDetail.claim.returnNo)} data-testid="expiry-assign-claim">
                        Assign claim task
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </section>
      )}

      <section className="panel rpt-panel" aria-label="At-risk lots" data-testid="expiry-exposure-lots">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Lot-level exposure · at landed cost</span>
            <h3>At-risk lots</h3>
            <p className="panel-sub">One row per lot in the active scope. States are reconstructed from stock movements dated on/before as-of; disposed stock is excluded from at-risk value. Owner is the latest open lot task (claim tasks do not steal stock ownership).</p>
          </div>
          <span className="panel-count">{formatCount((data.lots ?? []).length)} lots</span>
        </div>
        {(data.lots ?? []).length === 0 ? (
          <div className="rpt-empty" role="status">
            <span className="rpt-empty-icon"><Icon name="expiry" size={24} /></span>
            <strong>No at-risk lots in this window/scope</strong>
            <p>Widen the expiry window, clear filters, or choose another as-of date.</p>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table fin-table exp-table">
              <thead>
                <tr>
                  <th>Product / batch</th>
                  <th>Expiry</th>
                  <th className="fin-num">Days / bucket</th>
                  <th>Supplier / rack</th>
                  <th>Owner</th>
                  <th className="fin-num">Saleable</th>
                  <th className="fin-num">Quarantined</th>
                  <th className="fin-num">Claim state</th>
                  <th className="fin-num">At-risk cost</th>
                  <th>Return deadline</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {(data.lots ?? []).map((lot: Row) => (
                  <tr key={lot.lotId} className={selectedLotId === lot.lotId ? 'exp-selected-row' : undefined} data-testid={`expiry-lot-row-${lot.batchNo}`}>
                    <td><strong>{lot.productName}</strong><br /><span className="exp-subtle">{lot.skuCode} · {lot.batchNo}</span></td>
                    <td>{formatBusinessDate(lot.expiryDate)}</td>
                    <td className={`fin-num ${lot.expired ? 'fin-neg' : ''}`}>{formatCount(lot.daysToExpiry)}d<br /><span className="exp-subtle">{lot.bucket}</span></td>
                    <td>{lot.supplierName ?? 'No supplier'}<br /><span className="exp-subtle">{lot.rack}</span></td>
                    <td>{lot.ownerName}{lot.openTaskCount > 0 ? <span className="exp-subtle"> · {lot.openTaskCount} open</span> : null}</td>
                    <td className="fin-num">{formatCount(lot.states.saleable)}</td>
                    <td className="fin-num">{formatCount(lot.states.quarantined + lot.states.expired + lot.states.recalled)}</td>
                    <td className="fin-num">{formatCount(lot.states.returned)}</td>
                    <td className="fin-num"><strong>{formatPaise(lot.atRiskStockValuePaise)}</strong><br /><span className="exp-subtle">of {formatPaise(lot.totalCostValuePaise)} all-state</span></td>
                    <td>{lot.returnDeadline ? formatBusinessDate(lot.returnDeadline) : '—'}<br /><span className={`exp-subtle ${lot.deadlinePassed ? 'fin-neg' : ''}`}>{lot.termUnknown ? 'terms unverified' : lot.returnEligible ? `open · ${formatCount(lot.daysToReturnDeadline)}d left` : `passed ${formatCount(Math.abs(lot.daysToReturnDeadline ?? 0))}d ago`}</span></td>
                    <td><button type="button" className="btn btn-secondary btn-xs" onClick={() => void loadLot(lot.lotId)} data-testid={`expiry-drill-lot-${lot.batchNo}`}>Drill down</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <ReportNote>The lot table sums to the filtered totals (checks “lotsSum” and “lotsCostSum”). Reconciliation to the INV-05 inventory report is intentionally unfiltered at as-of so the report-level identity matches the full stock ledger.</ReportNote>
      </section>

      {selectedLotId && (
        <section className="panel rpt-panel exp-drill" data-testid="expiry-drilldown">
          <div className="exp-drill-head">
            <div>
              <span className="eyebrow">Lot &amp; movement drill-down</span>
              <h3>{lotDetail?.lot ? `${lotDetail.lot.productName} · ${lotDetail.lot.batchNo}` : 'Loading lot…'}</h3>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setSelectedLotId(null); setLotDetail(null) }}>Close lot</button>
          </div>
          {lotLoading && <div className="rpt-loading"><Spinner size={18} /> Loading lot movements and documents…</div>}
          {lotError && <Alert tone="error" title="Could not load lot drill-down">{lotError}</Alert>}
          {lotDetail && (
            <>
              <div className="exp-recovery-grid">
                <div className="exp-kv"><span>Lot at as-of</span><strong>{formatPaise(lotDetail.lot.atRiskStockValuePaise)}</strong><small>{formatBusinessDate(lotDetail.lot.expiryDate)} · {formatCount(lotDetail.lot.daysToExpiry)}d to expiry · {lotDetail.lot.bucket}</small></div>
                <div className="exp-kv"><span>Stock states</span><strong>{formatCount(lotDetail.lot.states.saleable)} saleable</strong><small>quarantined {formatCount(lotDetail.lot.states.quarantined)} · claim {formatCount(lotDetail.lot.states.returned)} · disposed {formatCount(lotDetail.lot.states.disposed)}</small></div>
                <div className="exp-kv"><span>Return window</span><strong>{lotDetail.lot.returnDeadline ? formatBusinessDate(lotDetail.lot.returnDeadline) : 'Unknown terms'}</strong><small>{lotDetail.lot.termUnknown ? 'supplier terms unverified' : lotDetail.lot.returnEligible ? `open · ${formatCount(lotDetail.lot.daysToReturnDeadline)}d left` : `passed · ${formatCount(Math.abs(lotDetail.lot.daysToReturnDeadline ?? 0))}d ago`}</small></div>
                <div className="exp-kv"><span>Owner / tasks</span><strong>{lotDetail.lot.ownerName}</strong><small>{formatCount(lotDetail.lot.openTaskCount)} open follow-up task(s)</small></div>
              </div>
              <div className="exp-two-col">
                <div>
                  <h4 className="exp-h4">Stock movements on/before as-of ({lotDetail.movements.length})</h4>
                  <div className="table-wrap">
                    <table className="data-table fin-table">
                      <thead><tr><th>Date</th><th>Type</th><th>State</th><th className="fin-num">Qty Δ</th><th>Source / reason</th></tr></thead>
                      <tbody>
                        {lotDetail.movements.map((movement: Row) => (
                          <tr key={movement.id}>
                            <td>{formatBusinessDate(movement.businessDate)}</td>
                            <td>{movement.type}</td>
                            <td>{movement.state}</td>
                            <td className={`fin-num ${movement.qtyDelta < 0 ? 'fin-neg' : ''}`}>{movement.qtyDelta > 0 ? '+' : ''}{formatCount(movement.qtyDelta)}</td>
                            <td>{movement.reason ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <h4 className="exp-h4">Supplier returns / claim documents ({lotDetail.supplierReturns.length})</h4>
                  <div className="table-wrap">
                    <table className="data-table fin-table">
                      <thead><tr><th>Return</th><th>Status</th><th className="fin-num">Qty</th><th className="fin-num">Expected</th><th>Dispatch</th></tr></thead>
                      <tbody>
                        {lotDetail.supplierReturns.map((ret: Row) => (
                          <tr key={ret.id}><td><strong>{ret.returnNo}</strong></td><td>{ret.status}</td><td className="fin-num">{formatCount(ret.qtyBase)}</td><td className="fin-num">{formatPaise(ret.expectedValuePaise)}</td><td>{ret.dispatchedAt ? formatDateTime(ret.dispatchedAt) : '—'}</td></tr>
                        ))}
                        {lotDetail.supplierReturns.length === 0 && <tr><td colSpan={5}><span className="exp-subtle">No supplier return has been created for this lot.</span></td></tr>}
                      </tbody>
                    </table>
                  </div>
                  <h4 className="exp-h4">Claims as-of ({lotDetail.claims.length})</h4>
                  {(lotDetail.claims ?? []).map((claim: Row) => (
                    <p key={claim.returnId} className="exp-subtle">{claim.returnNo} · {claim.status} · expected {formatPaise(claim.expectedValuePaise)} · realized {formatPaise(claim.realizedRecoveryPaise)} · unresolved {formatPaise(claim.unrealizedRecoveryPaise)} · owner {claim.ownerName}</p>
                  ))}
                </div>
                <div>
                  <h4 className="exp-h4">Follow-up tasks for this lot ({lotDetail.followups.length})</h4>
                  {(lotDetail.followups ?? []).map((task: Row) => renderTask(task))}
                  {lotDetail.followups.length === 0 && <p className="exp-subtle">No follow-up task yet for this lot.</p>}
                  {canManage && (
                    <div className="exp-assign-form">
                      <h4 className="exp-h4">Assign lot follow-up</h4>
                      <label>Assignee
                        <select aria-label={`Assignee for ${lotDetail.lot.batchNo}`} value={assigneeId} onChange={(event) => setAssigneeId(event.target.value)}>
                          <option value="">Choose staff…</option>
                          {assignees.map((user: Row) => <option key={user.id} value={user.id}>{user.displayName}</option>)}
                        </select>
                      </label>
                      <label>Due date
                        <input type="date" aria-label={`Due date for ${lotDetail.lot.batchNo}`} value={dueDate} onChange={(event) => setDueDate(event.target.value)} />
                      </label>
                      <label>Note
                        <input type="text" aria-label={`Task note for ${lotDetail.lot.batchNo}`} value={taskNote} onChange={(event) => setTaskNote(event.target.value)} placeholder="e.g. call supplier before return deadline" maxLength={500} />
                      </label>
                      <button type="button" className="btn btn-primary btn-sm" disabled={busy || !assigneeId} onClick={() => void assignLotTask(lotDetail.lot.lotId, lotDetail.lot.batchNo)} data-testid="expiry-assign-lot">
                        Assign follow-up
                      </button>
                    </div>
                  )}
                  {!canManage && <ReportNote>Assigning and updating follow-up tasks requires expiry.manage (owner, pharmacist or stock clerk).</ReportNote>}
                </div>
              </div>
            </>
          )}
        </section>
      )}

      <section className="panel rpt-panel" aria-label="Weekly exposure trend" data-testid="expiry-trends">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Exposure trend · weekly snapshots ending at as-of</span>
            <h3>At-risk stock and claim recovery trend</h3>
            <p className="panel-sub">Each point is recomputed with the same filters and the same as-of rules (stock movements and claim events dated on/before that point). Current owner tasks are used for the owner filter in every point; this is an exposure trend, not a historic assignment audit.</p>
          </div>
        </div>
        <div className="table-wrap">
          <table className="data-table fin-table exp-table">
            <thead>
              <tr><th>Snapshot</th><th className="fin-num">At-risk stock</th><th className="fin-num">Expired</th><th className="fin-num">Claim state</th><th className="fin-num">Claim expected</th><th className="fin-num">Realized recovery</th><th className="fin-num">Unresolved</th><th className="fin-num">Overdue unresolved</th></tr>
            </thead>
            <tbody>
              {(data.trends ?? []).map((point: Row) => (
                <tr key={point.date}>
                  <td><strong>{formatBusinessDate(point.date)}</strong></td>
                  <td className="fin-num">{formatPaise(point.atRiskStockValuePaise)}</td>
                  <td className="fin-num">{formatPaise(point.expiredValuePaise)}</td>
                  <td className="fin-num">{formatPaise(point.claimStateValuePaise)}</td>
                  <td className="fin-num">{formatPaise(point.claimExpectedValuePaise)}</td>
                  <td className="fin-num">{formatPaise(point.claimRealizedRecoveryPaise)}</td>
                  <td className="fin-num">{formatPaise(point.claimUnrealizedRecoveryPaise)}</td>
                  <td className={`fin-num ${point.overdueUnrealizedPaise > 0 ? 'fin-neg' : ''}`}>{formatPaise(point.overdueUnrealizedPaise)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel rpt-panel" aria-label="Reconciliation checks" data-testid="expiry-reconciliation">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Reconciliation · inventory ↔ lots ↔ claims ↔ ledger</span>
            <h3>Reconciliation to source ledgers</h3>
            <p className="panel-sub">Checks are recomputed every load. Inventory checks are unfiltered at as-of; lot-sum checks use the filtered scope. Supplier ledger credits and claim expected values are reconciled against the in-scope claims.</p>
          </div>
          <StatusPill tone={reconciliation.reconciles ? 'good' : 'warn'}>{reconciliation.reconciles ? 'All checks pass' : `${failedChecks.length} difference(s)`}</StatusPill>
        </div>
        <div className="table-wrap">
          <table className="data-table fin-table exp-table">
            <thead><tr><th>Check</th><th className="fin-num">Report</th><th className="fin-num">Source</th><th className="fin-num">Difference</th><th>Result</th><th>Basis</th></tr></thead>
            <tbody>
              {checks.map((check) => (
                <tr key={check.key} className={check.reconciles ? undefined : 'exp-overdue-row'}>
                  <td><strong>{check.label}</strong></td>
                  <td className="fin-num">{formatPaise(check.reportValuePaise)}</td>
                  <td className="fin-num">{formatPaise(check.sourceValuePaise)}</td>
                  <td className={`fin-num ${check.differencePaise !== 0 ? 'fin-neg' : ''}`}>{formatPaise(check.differencePaise)}</td>
                  <td>{check.reconciles ? <StatusPill tone="good">Reconciles</StatusPill> : <StatusPill tone="bad">Difference</StatusPill>}</td>
                  <td className="exp-basis">{check.basis}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <ReportNote>Stock reconciliation values: all-state cost {formatPaise(reconciliation.stockStatesUnfiltered?.totalCostValuePaise)} = at-risk {formatPaise(reconciliation.stockStatesUnfiltered?.atRiskStockValuePaise)} + disposed {formatPaise(reconciliation.stockStatesUnfiltered?.disposedValuePaise)}; INV-05 report cost value {formatPaise(reconciliation.inventoryReport?.costValuePaise)}.</ReportNote>
      </section>

      <details className="panel rpt-panel exp-about" data-testid="expiry-definitions">
        <summary><Icon name="info" size={15} /> Metric definitions, accounting-date rules &amp; limitations</summary>
        <div className="exp-about-body">
          <div className="table-wrap">
            <table className="data-table fin-table">
              <thead><tr><th>Metric / rule</th><th>Definition</th></tr></thead>
              <tbody>
                {Object.entries(data.definitions ?? {}).map(([key, value]) => (
                  <tr key={key}><td><code>{key}</code></td><td>{String(value)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <h4 className="exp-h4">Limitations</h4>
          <ul>{(data.limitations ?? []).map((item: string) => <li key={item}>{item}</li>)}</ul>
          <p className="exp-subtle">Generated {formatDateTime(data.generatedAt)} · as of {data.asOf} · overdue threshold {data.overdueAfterDays} days · {formatCount(data.claims?.length ?? 0)} dispatched claim(s) in scope. Synthetic local data only; not a statutory report.</p>
        </div>
      </details>
    </div>
  )
}
