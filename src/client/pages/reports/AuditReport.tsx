import { useEffect, useMemo, useState } from 'react'
import { formatBusinessDate, formatDateTime } from '../../api'
import { StatusPill } from '../../components/Ui'
import { formatCount, formatPaise, formatVariancePaise, humanToken, prettyJson } from '../../format'
import { CsvLink, EmptyState, MetricCard, ReportError, ReportLoading, ReportNote, useReport } from './common'

interface AuditItem {
  id: string
  source: string
  action: string
  actorUserId: string | null
  actorName?: string | null
  entityType: string
  entityId: string | null
  reason: string | null
  amountPaise: number | null
  createdAt: string
  details: Record<string, unknown> | null
}

interface AuditData {
  from: string
  to: string
  generatedAt: string
  filters: { actorUserId: string | null; action: string | null }
  actionValues: string[]
  counts: Record<string, number>
  total: number
  limit: number
  offset: number
  items: AuditItem[]
  truncated: boolean
  readOnly: boolean
}

const SOURCE_ORDER = ['audit', 'print', 'sale_void', 'shift', 'stock_adjustment', 'expense', 'margin_alert', 'discount_alert']

const SOURCE_TONE: Record<string, 'neutral' | 'good' | 'warn' | 'bad' | 'info'> = {
  audit: 'neutral',
  print: 'info',
  sale_void: 'bad',
  shift: 'good',
  stock_adjustment: 'warn',
  expense: 'warn',
  margin_alert: 'bad',
  discount_alert: 'warn',
}

function hasDetails(details: Record<string, unknown> | null): boolean {
  return Boolean(details && Object.keys(details).length > 0)
}

export default function AuditReport({ from, to, refreshKey, canExport }: { from: string; to: string; refreshKey: number; canExport: boolean }) {
  const [action, setAction] = useState('')
  const [actorUserId, setActorUserId] = useState('')
  const [actors, setActors] = useState<Record<string, string>>({})

  const url = useMemo(() => {
    if (!from || !to) return null
    const query = new URLSearchParams({ from, to, limit: '100' })
    if (action) query.set('action', action)
    if (actorUserId) query.set('actorUserId', actorUserId)
    return `/api/reports/audit?${query.toString()}`
  }, [from, to, action, actorUserId])
  const { state, reload } = useReport<AuditData>(url, refreshKey)

  // Remember operator names seen in any loaded page so the dropdown stays stable while filtering.
  useEffect(() => {
    if (state.status !== 'success' || !state.data) return
    const loadedItems = state.data.items
    setActors((previous) => {
      let changed = false
      const next = { ...previous }
      for (const item of loadedItems) {
        if (item.actorUserId && !next[item.actorUserId]) {
          next[item.actorUserId] = item.actorName ?? `User ${item.actorUserId.slice(0, 8)}`
          changed = true
        }
      }
      return changed ? next : previous
    })
  }, [state])

  if (state.status === 'loading' || state.status === 'idle') return <ReportLoading label="Loading the operator audit register…" />
  if (state.status === 'error') return <ReportError title="The operator audit register could not be loaded" state={state} onRetry={reload} />
  if (!state.data) return null

  const data = state.data
  const period = from === to ? formatBusinessDate(from) : `${formatBusinessDate(from)} – ${formatBusinessDate(to)}`
  const filtered = Boolean(action || actorUserId)
  const actorOptions = Object.entries(actors).sort((a, b) => a[1].localeCompare(b[1]))
  const actionOptions = [...new Set([...data.actionValues, ...(action ? [action] : [])])].sort()

  return (
    <div className="rpt-report" data-testid="report-audit">
      <div className="rpt-report-head">
        <div>
          <span className="eyebrow">RPT-03 · Operator audit register</span>
          <h2>Operator audit &amp; event register — {period}</h2>
          <p className="rpt-lede">
            One read-only operator feed for the period: the immutable audit trail plus print/reprint, sale void, shift, stock adjustment, expense and margin/discount alert events that are not already
            in the audit trail. Amounts, reasons and before/after details are shown exactly as recorded.
          </p>
        </div>
        <div className="rpt-head-actions">
          <StatusPill tone="info">Read-only</StatusPill>
          {canExport && <CsvLink path="/reports/audit" params={{ from, to, action: action || undefined, actorUserId: actorUserId || undefined }} label="Export audit CSV" />}
        </div>
      </div>

      <div className="stat-grid rpt-metrics" aria-label="Audit event summary">
        <MetricCard label="Events in view" value={formatCount(data.total)} detail={`${formatCount(data.items.length)} shown on this page${data.truncated ? ' · more rows exist (filter or export CSV)' : ''} · read-only`} icon="shield" tone="good" />
        <MetricCard label="Audit trail events" value={formatCount(data.counts.audit ?? 0)} detail="Immutable append-only rows from the primary audit trail (including shift and expense audit events)." icon="invoices" />
        <MetricCard
          label="Derived operational events"
          value={formatCount((data.counts.print ?? 0) + (data.counts.sale_void ?? 0) + (data.counts.shift ?? 0) + (data.counts.stock_adjustment ?? 0) + (data.counts.expense ?? 0))}
          detail={`${formatCount(data.counts.print ?? 0)} print · ${formatCount(data.counts.sale_void ?? 0)} void · ${formatCount(data.counts.shift ?? 0)} shift · ${formatCount(data.counts.stock_adjustment ?? 0)} adjustment · ${formatCount(data.counts.expense ?? 0)} expense events outside the audit trail`}
          icon="closing"
        />
        <MetricCard
          label="Margin &amp; discount alerts"
          value={formatCount((data.counts.margin_alert ?? 0) + (data.counts.discount_alert ?? 0))}
          detail={`${formatCount(data.counts.margin_alert ?? 0)} below-cost bill line(s) · ${formatCount(data.counts.discount_alert ?? 0)} discounted bill(s)`}
          icon="alert"
          tone={(data.counts.margin_alert ?? 0) > 0 ? 'warn' : 'neutral'}
        />
      </div>

      <section className="panel rpt-panel" aria-label="Operator event register">
        <div className="rpt-panel-head">
          <div>
            <span className="eyebrow">Filter the feed</span>
            <h3>Recorded operator activity</h3>
          </div>
          <div className="rpt-meta-row rpt-meta-row-tight">
            {SOURCE_ORDER.filter((source) => (data.counts[source] ?? 0) > 0).map((source) => (
              <span className="fin-chip" key={source}>
                {humanToken(source)} · {formatCount(data.counts[source] ?? 0)}
              </span>
            ))}
          </div>
        </div>

        <div className="rpt-filter-bar" role="group" aria-label="Audit register filters">
          <label className="rpt-inline-field">
            <span>Action</span>
            <select value={action} onChange={(event) => setAction(event.target.value)} name="auditAction">
              <option value="">All actions</option>
              {actionOptions.map((value) => (
                <option key={value} value={value}>
                  {humanToken(value)}
                </option>
              ))}
            </select>
          </label>
          <label className="rpt-inline-field">
            <span>Operator</span>
            <select value={actorUserId} onChange={(event) => setActorUserId(event.target.value)} name="auditActor" disabled={actorOptions.length === 0}>
              <option value="">All operators</option>
              {actorOptions.map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {filtered && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setAction('')
                setActorUserId('')
              }}
            >
              Clear filters
            </button>
          )}
          <span className="fin-muted fin-small rpt-filter-hint">Date range is inclusive over the UTC date of each event (from 00:00 to the next day 00:00 UTC). The operator list is built from events loaded in this session.</span>
        </div>

        {data.items.length === 0 ? (
          <EmptyState icon="shield" title={filtered ? 'No operator events match these filters' : 'No operator activity in this period'}>
            {filtered
              ? 'Try a different action or operator, or clear the filters to see the whole period.'
              : `No audit, print, void, shift, adjustment, expense or alert event was recorded between ${formatBusinessDate(from)} and ${formatBusinessDate(to)}. Widen the date range or pick a period with activity.`}
          </EmptyState>
        ) : (
          <div className="table-wrap">
            <table className="data-table fin-table rpt-audit-table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Action</th>
                  <th>Source</th>
                  <th>Operator</th>
                  <th>Entity</th>
                  <th>Reason / note</th>
                  <th className="fin-num">Amount</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong>{formatDateTime(item.createdAt)}</strong>
                    </td>
                    <td>
                      <span className="rpt-action-tag">{humanToken(item.action)}</span>
                    </td>
                    <td>
                      <StatusPill tone={SOURCE_TONE[item.source] ?? 'neutral'}>{humanToken(item.source)}</StatusPill>
                    </td>
                    <td>{item.actorName ?? (item.actorUserId ? `User ${item.actorUserId.slice(0, 8)}` : 'System')}</td>
                    <td>
                      {humanToken(item.entityType)}
                      {item.entityId ? <span className="fin-cell-sub">{item.entityId.slice(0, 8)}</span> : null}
                    </td>
                    <td className="rpt-reason-cell">{item.reason ?? '—'}</td>
                    <td className={`fin-num ${item.amountPaise !== null && item.amountPaise < 0 ? 'fin-neg' : ''}`}>{item.amountPaise === null ? '—' : formatVariancePaise(item.amountPaise)}</td>
                    <td>
                      {hasDetails(item.details) ? (
                        <details className="rpt-row-details">
                          <summary>View</summary>
                          <pre className="rpt-json">{prettyJson(item.details)}</pre>
                        </details>
                      ) : (
                        <span className="fin-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="fin-muted fin-small fin-list-foot">
          Showing {formatCount(data.items.length)} of {formatCount(data.total)} event{data.total === 1 ? '' : 's'} (newest first, at most {formatCount(data.limit)} per page).
          {data.truncated ? ' More events exist — narrow the date range, filter, or export the CSV for the full set.' : ''}
        </p>
      </section>

      <ReportNote>
        Generated {formatDateTime(data.generatedAt)} · period {formatBusinessDate(data.from)} – {formatBusinessDate(data.to)} · Combined operator feed de-duplicated by action + entity id: audit_events plus
        print events, sale voids, shifts, stock adjustments, expenses and below-cost/discount alerts not already represented by an audit row. CSV export appends a report.exported audit event. This
        report is read-only; the audit trail cannot be edited here. Amounts shown are the recorded event amounts (expense payouts, refunds and variances are negative).
      </ReportNote>
    </div>
  )
}
