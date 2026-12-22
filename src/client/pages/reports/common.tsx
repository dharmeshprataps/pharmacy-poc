import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { ApiError, api, errorCode, errorMessage } from '../../api'
import { Icon, type IconName } from '../../components/Icons'
import { Alert, Spinner } from '../../components/Ui'

export interface ReportState<T> {
  status: 'idle' | 'loading' | 'success' | 'error'
  data: T | null
  error: string
  code: string
  httpStatus: number
}

/**
 * Fetch one report endpoint. The URL is the single source of truth for the
 * query (date range, filters, etc.); `refreshKey` re-runs the same request.
 * Previous data is cleared on error so a stale figure is never shown as live.
 */
export function useReport<T>(url: string | null, refreshKey: number): { state: ReportState<T>; reload: () => void } {
  const [state, setState] = useState<ReportState<T>>({ status: 'idle', data: null, error: '', code: '', httpStatus: 0 })
  const [tick, setTick] = useState(0)

  useEffect(() => {
    if (!url) {
      setState({ status: 'idle', data: null, error: '', code: '', httpStatus: 0 })
      return
    }
    let cancelled = false
    setState((previous) => ({ status: 'loading', data: previous.data, error: '', code: '', httpStatus: 0 }))
    // `url` is a same-origin `/api/...` URL (also used by PDF/CSV links); the JSON client adds the `/api` prefix itself.
    const apiPath = url.startsWith('/api/') ? url.slice(4) : url
    api<T>(apiPath)
      .then((data) => {
        if (!cancelled) setState({ status: 'success', data, error: '', code: '', httpStatus: 200 })
      })
      .catch((error) => {
        if (cancelled) return
        setState({
          status: 'error',
          data: null,
          error: errorMessage(error),
          code: errorCode(error),
          httpStatus: error instanceof ApiError ? error.status : 0,
        })
      })
    return () => {
      cancelled = true
    }
  }, [url, refreshKey, tick])

  const reload = useCallback(() => setTick((value) => value + 1), [])
  return { state, reload }
}

/** Build a same-origin API URL with a query string, dropping empty values. */
export function reportUrl(path: string, params: Record<string, string | number | undefined | null> = {}): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    query.set(key, String(value))
  }
  const suffix = query.toString()
  return `/api${path}${suffix ? `?${suffix}` : ''}`
}

/** Same-origin CSV download link (GET; the session cookie authorises it, no CSRF needed for reads). */
export function CsvLink({ path, params, label }: { path: string; params: Record<string, string | number | undefined | null>; label: string }) {
  return (
    <a className="btn btn-secondary btn-sm rpt-csv" href={reportUrl(path, { ...params, format: 'csv' })} download>
      <Icon name="download" size={15} /> {label}
    </a>
  )
}

export function ReportLoading({ label }: { label: string }) {
  return (
    <div className="panel rpt-loading" role="status" aria-live="polite">
      <Spinner size={22} />
      <span>{label}</span>
    </div>
  )
}

export function ReportError({
  title,
  state,
  onRetry,
}: {
  title: string
  state: Pick<ReportState<unknown>, 'error' | 'code' | 'httpStatus'>
  onRetry: () => void
}) {
  const forbidden = state.httpStatus === 403
  return (
    <Alert tone="error" title={forbidden ? 'This report is not available for your role' : title}>
      <p>
        {state.error || 'The local server did not return this report.'}
        {state.code ? ` (${state.code})` : ''}
        {forbidden ? ' The server refused access; no figures are shown in its place.' : ' Nothing is shown in place of the failed report, so a stale figure cannot be mistaken for live data.'}
      </p>
      {!forbidden && (
        <div className="rpt-alert-actions">
          <button type="button" className="btn btn-secondary btn-sm" onClick={onRetry}>
            <Icon name="refresh" size={15} /> Try again
          </button>
        </div>
      )}
    </Alert>
  )
}

export function EmptyState({ icon = 'info', title, children }: { icon?: IconName; title: string; children?: ReactNode }) {
  return (
    <div className="rpt-empty" role="status">
      <span className="rpt-empty-icon">
        <Icon name={icon} size={24} />
      </span>
      <strong>{title}</strong>
      {children && <p className="fin-muted">{children}</p>}
    </div>
  )
}

export function MetricCard({
  label,
  value,
  detail,
  icon,
  tone = 'neutral',
}: {
  label: string
  value: string
  detail?: ReactNode
  icon: IconName
  tone?: 'neutral' | 'good' | 'warn' | 'info'
}) {
  return (
    <article className="stat-card rpt-metric">
      <div className="stat-top">
        <span className="stat-icon">
          <Icon name={icon} size={18} />
        </span>
        <span className={`stat-indicator stat-${tone}`} />
      </div>
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
      {detail && <div className="stat-detail">{detail}</div>}
    </article>
  )
}

/** Small footnote for the report's basis, generated timestamp and scope. */
export function ReportNote({ children }: { children: ReactNode }) {
  return (
    <p className="rpt-note">
      <Icon name="info" size={14} /> <span>{children}</span>
    </p>
  )
}
