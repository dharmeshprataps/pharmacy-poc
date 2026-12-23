import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, errorMessage, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, Spinner } from '../components/Ui'

/**
 * SYS-14 owner-only backup & restore UI.
 *
 * Two surfaces share the restore verification flow:
 *   - BackupRestorePanel: Settings → Backup & restore (existing installation)
 *   - FreshRestorePanel: the first-run Setup screen ("restore from an encrypted
 *     backup instead") for a clean Windows installation.
 * The passphrase is only held in component state for the request; it is never
 * persisted client-side and never returned by the API.
 */

interface BackupRun {
  id: string
  kind: string
  status: string
  filename: string
  archivePath: string | null
  archiveSha256: string | null
  sizeBytes: number
  startedAt: string | null
  finishedAt: string | null
  verifiedAt: string | null
  errorCode: string | null
  errorMessage: string | null
  notes: string | null
  triggerSource: string | null
  counts: Record<string, number> | null
}

interface BackupWarning {
  code: string
  severity: 'error' | 'warning' | 'info'
  message: string
  action?: string
}

interface PendingRestore {
  restoreId: string
  stagedAt: string
  store: { name: string; code?: string } | null
  counts: Record<string, number> | null
  safetyBackupPath: string | null
  source: string | null
  status: 'pending' | 'invalid'
  error?: string
}

interface RestoreLogEntry {
  at: string
  restoreId: string | null
  status: string
  error?: string
  storeName?: string | null
  safetyBackupPath?: string | null
}

interface BackupSettings {
  storeId: string
  destinationDir: string | null
  dailyEnabled: boolean
  dailyTime: string
  hourlyEnabled: boolean
  retainCount: number
  updatedAt: string | null
}

interface BackupStatus {
  generatedAt: string
  passphraseConfigured: boolean
  passphraseInvalid: boolean
  settings: BackupSettings
  destination: { configured: boolean; path: string | null; exists: boolean; isDirectory: boolean; freeBytes: number | null; sameDeviceAsDataDir: boolean | null }
  lastSuccess: BackupRun | null
  lastFailure: BackupRun | null
  recentRuns: BackupRun[]
  warnings: BackupWarning[]
  ok: boolean
  pendingRestore: PendingRestore | null
  restoreLog: RestoreLogEntry[]
  schedule: { dailyEnabled: boolean; hourlyEnabled: boolean; dailyTime: string; nextDailyAt: string | null; nextHourlyAt: string | null }
  dataDirFreeBytes: number | null
}

interface RestoreCheck {
  id: string
  label: string
  ok: boolean
  detail: string
}

interface RestorePreflightSummary {
  archive: { path: string; sha256: string; sizeBytes: number; createdAt: string; kind: string; appVersion: string; archiveFormatVersion: number; schemaVersion: number }
  store: { id: string; code: string; name: string; legalName: string | null; businessDate: string }
  counts: Record<string, number>
  aggregates: {
    stockSaleableBase: number
    lots: number
    sales: number
    postedSales: number
    invoiceTotalPaise: number
    ledgerEntries: number
    customerBalancePaise: number
    supplierBalancePaise: number
    users: number
    activeUsers: number
    owners: number
    attachments: number
    rxAttachments: number
    attachmentBytes: number
  }
  checks: RestoreCheck[]
  attachments: { count: number; rxCount: number; totalBytes: number; verified: boolean }
  space: { requiredBytes: number; freeBytes: number | null; sufficient: boolean; unknown: boolean }
  current: { schemaVersion: number; storeName: string | null; counts: Record<string, number> } | null
  countsDelta: Array<{ table: string; backup: number; current: number; delta: number }>
  warnings: string[]
  expiresAt: string
  freshInstallation: boolean
}

interface RestoreActivation {
  status: 'restart_required'
  restoreId: string
  store: { name: string; code?: string }
  counts: Record<string, number>
  safetyBackupPath: string | null
  stagedAt: string
  guidance: string[]
}

interface RestoreFlowProps {
  mode: 'fresh' | 'existing'
  onActivated?: () => void
  onCancel?: () => void
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

function formatRupees(paise: number | null | undefined): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—'
  return `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

function kindLabel(kind: string): string {
  switch (kind) {
    case 'scheduled-daily':
      return 'Scheduled daily'
    case 'scheduled-hourly':
      return 'Scheduled hourly'
    case 'pre-restore':
      return 'Pre-restore safety'
    default:
      return 'Manual'
  }
}

function statusPill(run: BackupRun): { label: string; cls: string } {
  if (run.status === 'verified') return { label: 'Verified', cls: 'status-good' }
  if (run.status === 'failed') return { label: 'Failed', cls: 'status-bad' }
  return { label: run.status, cls: 'status-neutral' }
}

const CHECK_LABELS: Record<string, string> = {
  stockSaleableBase: 'Saleable stock (base units)',
  lots: 'Lots',
  sales: 'Invoices',
  postedSales: 'Posted invoices',
  invoiceTotalPaise: 'Invoice total',
  ledgerEntries: 'Ledger entries',
  customerBalancePaise: 'Customer balance',
  supplierBalancePaise: 'Supplier balance',
  users: 'Users',
  owners: 'Active owners',
  attachments: 'Attachments',
  rxAttachments: 'Rx attachments',
}

function RestoreSummaryView({ summary }: { summary: RestorePreflightSummary }) {
  const changed = summary.countsDelta.filter((row) => row.delta !== 0).slice(0, 12)
  return (
    <div className="backup-summary" data-testid="restore-summary">
      <Alert tone={summary.checks.every((c) => c.ok) && summary.space.sufficient ? 'success' : 'warning'} title="Backup verified — nothing has been activated yet">
        <div>
          <strong>{summary.store.name}</strong> · backup created {formatDateTime(summary.archive.createdAt)} · {formatBytes(summary.archive.sizeBytes)} · schema v
          {summary.archive.schemaVersion}
        </div>
        <div className="backup-mono">SHA-256 {summary.archive.sha256.slice(0, 16)}… · {summary.archive.path}</div>
      </Alert>

      <div className="backup-summary-grid">
        <div className="backup-summary-card">
          <span className="backup-summary-label">Store</span>
          <strong>{summary.store.name}</strong>
          <span>{summary.store.code} · business date {summary.store.businessDate}</span>
        </div>
        <div className="backup-summary-card">
          <span className="backup-summary-label">Stock &amp; invoices in this backup</span>
          <strong>{summary.aggregates.lots} lots · {summary.aggregates.postedSales} posted invoices</strong>
          <span>
            {summary.aggregates.stockSaleableBase} saleable base units · {formatRupees(summary.aggregates.invoiceTotalPaise)} invoiced
          </span>
        </div>
        <div className="backup-summary-card">
          <span className="backup-summary-label">Ledger balances</span>
          <strong>Customer {formatRupees(summary.aggregates.customerBalancePaise)}</strong>
          <span>Supplier {formatRupees(summary.aggregates.supplierBalancePaise)} · {summary.aggregates.ledgerEntries} ledger entries</span>
        </div>
        <div className="backup-summary-card">
          <span className="backup-summary-label">Users &amp; protected attachments</span>
          <strong>{summary.aggregates.users} users · {summary.attachments.count} attachments</strong>
          <span>
            {summary.aggregates.activeUsers} active users, {summary.aggregates.owners} active owner(s) · {summary.attachments.rxCount} Rx attachment(s) decrypted &amp; verified
          </span>
        </div>
      </div>

      <div className="backup-check-list" aria-label="Restore reconciliation checks">
        {summary.checks.map((check) => (
          <span key={check.id} className={`backup-check ${check.ok ? 'backup-check-ok' : 'backup-check-bad'}`} title={check.detail}>
            <Icon name={check.ok ? 'check' : 'alert'} size={14} /> {check.label}
          </span>
        ))}
        <span className={`backup-check ${summary.attachments.verified ? 'backup-check-ok' : 'backup-check-bad'}`}>
          <Icon name={summary.attachments.verified ? 'check' : 'alert'} size={14} /> All {summary.attachments.count} attachment file(s) checksummed and decrypted
        </span>
      </div>

      <div className={`backup-space ${summary.space.sufficient ? 'backup-space-ok' : 'backup-space-bad'}`} data-testid="restore-space">
        <Icon name={summary.space.sufficient ? 'check' : 'alert'} size={15} />
        {summary.space.sufficient ? (
          <span>
            Disk space precheck passed: {formatBytes(summary.space.requiredBytes)} needed, {formatBytes(summary.space.freeBytes)} free on the data drive.
          </span>
        ) : (
          <span>
            Not enough free space on the data drive: {formatBytes(summary.space.requiredBytes)} needed, only {formatBytes(summary.space.freeBytes)} free. Free space before restoring.
          </span>
        )}
      </div>

      {summary.current && (
        <div className="backup-delta">
          <span className="backup-summary-label">This restore will replace the current data{summary.current.storeName ? ` for “${summary.current.storeName}”` : ''}</span>
          {changed.length === 0 ? (
            <span className="backup-muted">Table counts match the current installation.</span>
          ) : (
            <div className="backup-delta-chips">
              {changed.map((row) => (
                <span key={row.table} className="backup-delta-chip">
                  {row.table.replace(/_/g, ' ')}: {row.current} → {row.backup}
                </span>
              ))}
              {summary.countsDelta.filter((row) => row.delta !== 0).length > 12 && <span className="backup-muted">…and more table count changes.</span>}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

/**
 * Verify → review → explicitly confirm → stage for the next restart.
 * The same component drives the fresh-install Setup screen and Settings.
 */
export function RestoreFlow({ mode, onActivated, onCancel }: RestoreFlowProps) {
  const base = mode === 'fresh' ? '/setup/restore' : '/restore'
  const [archivePath, setArchivePath] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [busy, setBusy] = useState<'verify' | 'activate' | ''>('')
  const [error, setError] = useState('')
  const [summary, setSummary] = useState<RestorePreflightSummary | null>(null)
  const [token, setToken] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [activated, setActivated] = useState<RestoreActivation | null>(null)

  const verify = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    setSummary(null)
    setActivated(null)
    setToken('')
    setConfirmation('')
    if (!archivePath.trim()) return setError('Enter the full path of the backup file (.phb).')
    if (!passphrase) return setError('Enter the backup passphrase.')
    setBusy('verify')
    try {
      const result = await api<{ summary: RestorePreflightSummary; token: string }>(`${base}/preflight`, {
        method: 'POST',
        body: { archivePath: archivePath.trim(), passphrase },
      })
      setSummary(result.summary)
      setToken(result.token)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const activate = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    if (!summary || !token) return setError('Verify the backup archive first.')
    if (confirmation.trim().toUpperCase() !== 'RESTORE') {
      return setError('Type RESTORE in the confirmation box to replace the current data with this backup.')
    }
    setBusy('activate')
    try {
      const result = await api<RestoreActivation>(`${base}/activate`, {
        method: 'POST',
        body: { archivePath: summary.archive.path, passphrase, preflightToken: token, confirmation: confirmation.trim().toUpperCase() },
      })
      setActivated(result)
      setSummary(null)
      setToken('')
      setConfirmation('')
      onActivated?.()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  if (activated) {
    return (
      <div className="backup-restart" data-testid="restore-restart-required">
        <Alert tone="warning" title="Restore staged — restart the app to finish">
          <span>
            “{activated.store.name}” has been verified and staged. Your current data has <strong>not</strong> been replaced yet. Close this browser window and start the
            Pharmacy POC app again; the restore is applied before the database opens.
          </span>
        </Alert>
        <div className="backup-restart-steps">
          {activated.guidance.map((line, index) => (
            <p key={index}>{line}</p>
          ))}
        </div>
        <div className="backup-meta-grid">
          <span>
            <strong>Restore ID</strong> {activated.restoreId}
          </span>
          <span>
            <strong>Staged</strong> {formatDateTime(activated.stagedAt)}
          </span>
          <span>
            <strong>Pre-restore safety backup</strong> {activated.safetyBackupPath ?? 'None needed (fresh installation)'}
          </span>
        </div>
        <div className="form-actions">
          <button type="button" className="btn btn-secondary" onClick={() => window.location.reload()}>
            <Icon name="refresh" size={16} /> Refresh after restarting
          </button>
          {onCancel && (
            <button type="button" className="btn btn-secondary" onClick={onCancel}>
              Back
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="backup-restore-form" data-testid="restore-flow">
      <form onSubmit={verify} className="backup-verify-form">
      <div className="form-grid form-grid-two">
        <Field
          label="Backup file (.phb) — full path"
          name="backupRestorePath"
          value={archivePath}
          onChange={setArchivePath}
          placeholder={mode === 'fresh' ? 'e.g. E:\\PharmacyBackups\\backup-pharmacy-manual-….phb' : '/Volumes/BackupDrive/Pharmacy/backup-pharmacy-manual-….phb'}
          hint="The encrypted archive on the external drive. Copy the full path from Explorer/Finder; nothing is activated until you confirm."
          className="field-span-2"
          disabled={busy !== ''}
        />
        <Field
          label="Backup passphrase"
          name="backupRestorePassphrase"
          value={passphrase}
          onChange={setPassphrase}
          type="password"
          autoComplete="off"
          placeholder="The passphrase chosen when the backup was created"
          hint="Used only in memory to decrypt and verify the archive. It is never stored or written to disk."
          disabled={busy !== ''}
        />
      </div>
      {error && <Alert tone="error" title="Backup could not be used">{error}</Alert>}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy !== ''}>
          {busy === 'verify' ? (
            <>
              <Spinner size={17} /> Verifying archive…
            </>
          ) : (
            <>
              <Icon name="shield" size={17} /> Verify backup
            </>
          )}
        </button>
      </div>
      </form>

      {summary && (
        <form onSubmit={activate} className="backup-confirm" data-testid="restore-confirm-form">
          <RestoreSummaryView summary={summary} />
          <Alert tone="warning" title="Confirm replacement">
            <span>
              Restoring replaces the current {mode === 'fresh' ? 'fresh installation' : 'database, settings, users and attachments'} with the backup. A pre-restore safety backup is
              created automatically{mode === 'existing' ? ' before anything is staged' : ''}. If the restore fails at startup, the app rolls back to the previous data.
            </span>
          </Alert>
          <div className="form-grid form-grid-two">
            <Field
              label="Type RESTORE to confirm"
              name="backupRestoreConfirm"
              value={confirmation}
              onChange={setConfirmation}
              placeholder="RESTORE"
              hint="Explicit confirmation is required before the restore can be staged."
              disabled={busy !== '' || !summary.space.sufficient}
            />
          </div>
          {error && <Alert tone="error">{error}</Alert>}
          <div className="form-actions">
            <button type="button" className="btn btn-secondary" onClick={() => { setSummary(null); setToken(''); setConfirmation(''); setError('') }} disabled={busy !== ''}>
              Verify another backup
            </button>
            <button type="submit" className="btn btn-danger" disabled={busy !== '' || !summary.space.sufficient || confirmation.trim().toUpperCase() !== 'RESTORE'}>
              {busy === 'activate' ? (
                <>
                  <Spinner size={17} /> Staging restore…
                </>
              ) : (
                <>
                  <Icon name="upload" size={17} /> Stage restore and restart
                </>
              )}
            </button>
          </div>
        </form>
      )}
    </div>
  )
}

/** First-run Setup screen: restore an encrypted backup onto a clean installation. */
export function FreshRestorePanel({ onCancel }: { onCancel: () => void }) {
  return (
    <div data-testid="fresh-restore-panel">
      <p className="setup-lede">
        Already have an encrypted backup from another PC? Verify the archive, review what it contains and stage it for the next start. The restore is applied before this
        installation&apos;s database opens, and the accounts from the backup become the sign-in accounts.
      </p>
      <Alert tone="info" title="Fresh installation only">
        <span>
          Restoring here replaces this clean installation with the backup. You will sign in using the owner account that was in the backup. Your backup passphrase is
          required; it is never stored.
        </span>
      </Alert>
      <RestoreFlow mode="fresh" onCancel={onCancel} />
      <div className="form-actions backup-fresh-cancel">
        <button type="button" className="btn btn-secondary" onClick={onCancel}>
          <Icon name="arrowLeft" size={17} /> Back to new store setup
        </button>
      </div>
    </div>
  )
}

/** Settings → Backup & restore (owner only). */
export default function BackupRestorePanel() {
  const [status, setStatus] = useState<BackupStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState<'settings' | 'passphrase' | 'backup' | 'cancel' | ''>('')

  const [destination, setDestination] = useState('')
  const [retainCount, setRetainCount] = useState('14')
  const [dailyEnabled, setDailyEnabled] = useState(false)
  const [dailyTime, setDailyTime] = useState('21:00')
  const [hourlyEnabled, setHourlyEnabled] = useState(false)
  const [settingsDirty, setSettingsDirty] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [confirmPassphrase, setConfirmPassphrase] = useState('')
  const [showPassphraseForm, setShowPassphraseForm] = useState(false)

  const applyStatus = useCallback((next: BackupStatus, resetForms = false) => {
    setStatus(next)
    if (resetForms || !settingsDirty) {
      setDestination(next.settings.destinationDir ?? '')
      setRetainCount(String(next.settings.retainCount))
      setDailyEnabled(next.settings.dailyEnabled)
      setDailyTime(next.settings.dailyTime)
      setHourlyEnabled(next.settings.hourlyEnabled)
    }
  }, [settingsDirty])

  const load = useCallback(async (resetForms = false) => {
    setLoadError('')
    try {
      const next = await api<BackupStatus>('/backups/status')
      applyStatus(next, resetForms)
    } catch (err) {
      setLoadError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [applyStatus])

  useEffect(() => {
    void load()
    // Load once on mount; subsequent refreshes are explicit after an action.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const saveSettings = async (event: FormEvent) => {
    event.preventDefault()
    setNotice('')
    setActionError('')
    setBusy('settings')
    try {
      await api('/backups/settings', {
        method: 'PUT',
        body: {
          destinationDir: destination.trim() || null,
          retainCount: Number(retainCount),
          dailyEnabled,
          dailyTime,
          hourlyEnabled,
        },
      })
      setSettingsDirty(false)
      setNotice(dailyEnabled || hourlyEnabled ? 'Backup schedule saved. Keep the backup drive connected and the app running at the scheduled time.' : 'Backup destination and retention saved.')
      await load(true)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const savePassphrase = async (event: FormEvent) => {
    event.preventDefault()
    setNotice('')
    setActionError('')
    if (passphrase.length < 10) return setActionError('Use a backup passphrase of at least 10 characters.')
    if (passphrase !== confirmPassphrase) return setActionError('The two passphrase entries do not match.')
    setBusy('passphrase')
    try {
      await api('/backups/passphrase', { method: 'POST', body: { passphrase } })
      setPassphrase('')
      setConfirmPassphrase('')
      setShowPassphraseForm(false)
      setNotice('Backup passphrase set. A key derived from it is kept in the protected data directory so scheduled backups can run; the passphrase itself is never stored. Record it somewhere safe and separate from the backup drive.')
      await load(true)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const backupNow = async () => {
    setNotice('')
    setActionError('')
    if (!destination.trim()) return setActionError('Choose a backup destination folder first.')
    if (!status?.passphraseConfigured) return setActionError('Set a backup passphrase before creating a backup.')
    setBusy('backup')
    try {
      const run = await api<BackupRun>('/backups', { method: 'POST', body: {} })
      setNotice(`Backup verified: ${run.filename} (${formatBytes(run.sizeBytes)}). SHA-256 ${run.archiveSha256?.slice(0, 16) ?? ''}… Copy the backup drive somewhere safe.`)
      await load()
    } catch (err) {
      setActionError(errorMessage(err))
      await load()
    } finally {
      setBusy('')
    }
  }

  const cancelPending = async () => {
    setNotice('')
    setActionError('')
    setBusy('cancel')
    try {
      const res = await api<{ cancelled: boolean }>('/restore/cancel', { method: 'POST', body: {} })
      setNotice(res.cancelled ? 'Staged restore cancelled. Your current data is unchanged.' : 'There was no staged restore to cancel.')
      await load()
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  if (loading) {
    return (
      <div className="loading-page">
        <Spinner size={26} />
        <span>Loading backup status…</span>
      </div>
    )
  }

  return (
    <div className="backup-panel" data-testid="backup-panel">
      {loadError && <Alert tone="error" title="Could not load backup status">{loadError}</Alert>}
      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {actionError && (
        <Alert tone="error" title="Backup action failed" onDismiss={() => setActionError('')}>
          {actionError}
        </Alert>
      )}

      {status && (
        <>
          <section className="panel settings-panel" data-testid="backup-status">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">SYS-14 · Owner only</span>
                <h3>Backup health</h3>
                <p className="panel-sub">
                  Last success and last failure come from the encrypted archives on disk. The passphrase is never stored in the database or the archive.
                </p>
              </div>
              <div className="backup-head-actions">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() => {
                    const target = document.querySelector<HTMLElement>('[data-testid="backup-now"]')
                    if (!target) return
                    target.scrollIntoView({ block: 'center', behavior: 'auto' })
                    window.setTimeout(() => target.focus(), 0)
                  }}
                >
                  <Icon name="download" size={15} /> Go to manual backup
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
                  <Icon name="refresh" size={15} /> Refresh
                </button>
              </div>
            </div>

            {status.warnings.length > 0 && (
              <div className="backup-warnings" data-testid="backup-warnings">
                {status.warnings.map((warning) => (
                  <Alert key={warning.code} tone={warning.severity === 'error' ? 'error' : warning.severity === 'info' ? 'info' : 'warning'} title={warning.message}>
                    {warning.action && <span>{warning.action}</span>}
                  </Alert>
                ))}
              </div>
            )}
            {status.warnings.length === 0 && (
              <Alert tone="success" title="Backup health is good">
                <span>The latest backup attempt succeeded, the destination is reachable and the schedule is healthy.</span>
              </Alert>
            )}

            <div className="backup-status-grid">
              <div className={`backup-status-card ${status.lastSuccess ? 'backup-status-good' : 'backup-status-neutral'}`}>
                <span className="backup-summary-label"><Icon name="check" size={14} /> Last successful backup</span>
                {status.lastSuccess ? (
                  <>
                    <strong>{formatDateTime(status.lastSuccess.finishedAt ?? status.lastSuccess.startedAt ?? '')}</strong>
                    <span>{kindLabel(status.lastSuccess.kind)} · {formatBytes(status.lastSuccess.sizeBytes)} · verified</span>
                    <span className="backup-mono" title={status.lastSuccess.archivePath ?? ''}>{status.lastSuccess.filename}</span>
                  </>
                ) : (
                  <strong>No verified backup yet</strong>
                )}
              </div>
              <div className={`backup-status-card ${status.lastFailure ? 'backup-status-bad' : 'backup-status-neutral'}`}>
                <span className="backup-summary-label"><Icon name="alert" size={14} /> Last failure</span>
                {status.lastFailure ? (
                  <>
                    <strong>{formatDateTime(status.lastFailure.finishedAt ?? status.lastFailure.startedAt ?? '')}</strong>
                    <span>{status.lastFailure.errorCode ?? 'FAILED'} · {kindLabel(status.lastFailure.kind)}</span>
                    <span className="backup-error-text">{status.lastFailure.errorMessage ?? 'Unknown error'}</span>
                  </>
                ) : (
                  <strong>No failed backup recorded</strong>
                )}
              </div>
              <div className="backup-status-card">
                <span className="backup-summary-label"><Icon name="shield" size={14} /> Encryption</span>
                <strong>{status.passphraseInvalid ? 'Key file unreadable' : status.passphraseConfigured ? 'Passphrase configured' : 'Passphrase not set'}</strong>
                <span>
                  {status.passphraseConfigured
                    ? 'A scrypt-derived key is kept locally for scheduled backups; the passphrase is never stored.'
                    : 'Set a backup passphrase before backing up. It cannot be recovered from the archive.'}
                </span>
              </div>
              <div className="backup-status-card">
                <span className="backup-summary-label"><Icon name="clock" size={14} /> Schedule</span>
                <strong>
                  {status.settings.dailyEnabled ? `Daily at ${status.settings.dailyTime}` : 'Daily off'}
                  {status.settings.hourlyEnabled ? ' · Hourly on' : ' · Hourly off'}
                </strong>
                <span>
                  {status.schedule.nextDailyAt ? `Next daily ${formatDateTime(status.schedule.nextDailyAt)}` : 'Enable daily backups for a once-a-day snapshot.'}
                  {status.settings.hourlyEnabled && status.schedule.nextHourlyAt ? ` · next hourly ${formatDateTime(status.schedule.nextHourlyAt)}` : ''}
                </span>
              </div>
            </div>

            {status.pendingRestore && (
              <div className="backup-pending" data-testid="backup-pending-restore">
                <Alert tone="warning" title="A restore is staged and waiting for a restart">
                  <span>
                    {status.pendingRestore.status === 'invalid'
                      ? `The pending restore marker is invalid: ${status.pendingRestore.error ?? 'unknown error'}`
                      : `Restore “${status.pendingRestore.store?.name ?? 'backup'}” (${status.pendingRestore.restoreId ?? ''}) was verified on ${formatDateTime(status.pendingRestore.stagedAt)}. Close this window and start the app again to apply it. Until then your current data is unchanged.`}
                  </span>
                  {status.pendingRestore.safetyBackupPath && (
                    <div className="backup-mono">Pre-restore safety backup: {status.pendingRestore.safetyBackupPath}</div>
                  )}
                </Alert>
                <div className="form-actions">
                  <button type="button" className="btn btn-secondary" onClick={() => void cancelPending()} disabled={busy === 'cancel'}>
                    {busy === 'cancel' ? <Spinner size={16} /> : <Icon name="close" size={16} />} Cancel staged restore
                  </button>
                </div>
              </div>
            )}
          </section>

          <section className="panel settings-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Destination &amp; schedule</span>
                <h3>Choose where backups go and when they run</h3>
                <p className="panel-sub">
                  Use a folder on a separate external drive or network share. A backup on the same disk protects against mistakes, not disk failure.
                </p>
              </div>
            </div>
            <form onSubmit={saveSettings} data-testid="backup-settings-form">
              <div className="form-grid form-grid-three">
                <Field
                  label="Backup destination folder — full path"
                  name="backupDestination"
                  value={destination}
                  onChange={(value) => { setDestination(value); setSettingsDirty(true) }}
                  placeholder={navigator.platform.toLowerCase().includes('win') ? 'e.g. E:\\PharmacyBackups' : 'e.g. /Volumes/BackupDrive/PharmacyBackups'}
                  hint="An absolute path to a folder on an external drive. The folder is created if missing."
                  className="field-span-2"
                />
                <Field
                  label="Dated backups to keep"
                  name="backupRetainCount"
                  value={retainCount}
                  onChange={(value) => { setRetainCount(value.replace(/\D/g, '')); setSettingsDirty(true) }}
                  inputMode="numeric"
                  maxLength={3}
                  hint="Oldest dated archives in the destination are pruned after each successful backup. Unrelated files are never deleted."
                />
              </div>
              <div className="backup-schedule-row">
                <label className="checkbox-row">
                  <input type="checkbox" name="backupDailyEnabled" checked={dailyEnabled} onChange={(event) => { setDailyEnabled(event.target.checked); setSettingsDirty(true) }} />
                  <span>Daily backup at</span>
                </label>
                <input
                  type="time"
                  name="backupDailyTime"
                  aria-label="Daily backup time"
                  value={dailyTime}
                  onChange={(event) => { setDailyTime(event.target.value); setSettingsDirty(true) }}
                  className="backup-time-input"
                />
                <label className="checkbox-row">
                  <input type="checkbox" name="backupHourlyEnabled" checked={hourlyEnabled} onChange={(event) => { setHourlyEnabled(event.target.checked); setSettingsDirty(true) }} />
                  <span>Hourly snapshot while the app is open (optional)</span>
                </label>
              </div>
              <div className="settings-meta-row">
                <span>
                  <Icon name="store" size={15} /> Destination: {status.destination.configured ? status.destination.path : 'not set'}
                  {status.destination.configured && (status.destination.exists ? ` · ${formatBytes(status.destination.freeBytes)} free` : ' · currently unavailable')}
                </span>
                <span>
                  <Icon name="shield" size={15} /> {status.destination.sameDeviceAsDataDir === true ? 'Same volume as data — choose an external drive' : 'Passphrase required to restore on another PC'}
                </span>
              </div>
              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={busy === 'settings'}>
                  {busy === 'settings' ? <Spinner size={17} /> : <Icon name="check" size={17} />} Save backup settings
                </button>
                <button type="button" className="btn btn-secondary" onClick={() => { void load(true); setSettingsDirty(false) }} disabled={busy !== ''}>
                  Reset
                </button>
              </div>
            </form>
          </section>

          <section className="panel settings-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Encryption</span>
                <h3>Backup passphrase</h3>
                <p className="panel-sub">
                  The archive is encrypted with AES-256-GCM using a key derived from this passphrase (scrypt). The passphrase is never stored by the app; keep it somewhere
                  safe and separate from the backup drive. Losing it makes the archives unrecoverable.
                </p>
              </div>
            </div>
            {status.passphraseConfigured && !showPassphraseForm ? (
              <div className="backup-passphrase-state">
                <Alert tone="success" title="Backup passphrase is configured">
                  <span>
                    Scheduled backups can run unattended with a locally stored derived key{status.settings.updatedAt ? ` (last changed ${formatDateTime(status.settings.updatedAt)})` : ''}. You still need the
                    passphrase to restore on another PC.
                  </span>
                </Alert>
                <div className="form-actions">
                  <button type="button" className="btn btn-secondary" onClick={() => setShowPassphraseForm(true)}>
                    <Icon name="edit" size={16} /> Change passphrase
                  </button>
                </div>
              </div>
            ) : (
              <form onSubmit={savePassphrase} data-testid="backup-passphrase-form">
                <div className="form-grid form-grid-two">
                  <Field
                    label="Backup passphrase"
                    name="backupPassphrase"
                    value={passphrase}
                    onChange={setPassphrase}
                    type="password"
                    autoComplete="new-password"
                    placeholder="At least 10 characters"
                    hint="Choose a passphrase you will remember or store safely; it cannot be recovered from the archive."
                  />
                  <Field
                    label="Confirm backup passphrase"
                    name="backupPassphraseConfirm"
                    value={confirmPassphrase}
                    onChange={setConfirmPassphrase}
                    type="password"
                    autoComplete="new-password"
                    placeholder="Repeat the passphrase"
                  />
                </div>
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary" disabled={busy === 'passphrase'}>
                    {busy === 'passphrase' ? <Spinner size={17} /> : <Icon name="shield" size={17} />} Set backup passphrase
                  </button>
                  {status.passphraseConfigured && (
                    <button type="button" className="btn btn-secondary" onClick={() => { setShowPassphraseForm(false); setPassphrase(''); setConfirmPassphrase('') }}>
                      Cancel
                    </button>
                  )}
                </div>
              </form>
            )}
          </section>

          <section className="panel settings-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Manual backup</span>
                <h3>Back up now</h3>
                <p className="panel-sub">
                  Takes a consistent SQLite snapshot (VACUUM INTO), includes the attachment key and encrypted Rx attachments, encrypts the archive and verifies it by decrypting
                  it again. The archive is written to the destination under a dated filename.
                </p>
              </div>
              <button type="button" className="btn btn-primary" onClick={() => void backupNow()} disabled={busy === 'backup' || !status.passphraseConfigured || !status.destination.configured} data-testid="backup-now">
                {busy === 'backup' ? <Spinner size={17} /> : <Icon name="download" size={17} />} Back up now
              </button>
            </div>
            {(!status.passphraseConfigured || !status.destination.configured) && (
              <Alert tone="info">
                <span>
                  {!status.passphraseConfigured ? 'Set a backup passphrase above. ' : ''}
                  {!status.destination.configured ? 'Choose a backup destination folder. ' : ''}
                  Then you can create a manual or scheduled backup.
                </span>
              </Alert>
            )}
            <div className="table-wrap">
              <table className="data-table backup-runs-table">
                <thead>
                  <tr>
                    <th>Completed</th>
                    <th>Kind</th>
                    <th>Status</th>
                    <th>Size</th>
                    <th>Archive</th>
                  </tr>
                </thead>
                <tbody>
                  {status.recentRuns.map((run) => {
                    const pill = statusPill(run)
                    return (
                      <tr key={run.id}>
                        <td>{formatDateTime(run.finishedAt ?? run.startedAt ?? '')}</td>
                        <td>{kindLabel(run.kind)}{run.triggerSource === 'scheduler' ? ' · scheduler' : ''}</td>
                        <td>
                          <span className={`status-pill ${pill.cls}`}>{pill.label}</span>
                          {run.status === 'failed' && (
                            <div className="backup-error-text">
                              {run.errorCode}: {run.errorMessage}
                            </div>
                          )}
                        </td>
                        <td>{run.sizeBytes ? formatBytes(run.sizeBytes) : '—'}</td>
                        <td className="backup-mono">{run.archivePath ?? run.filename ?? '—'}</td>
                      </tr>
                    )
                  })}
                  {status.recentRuns.length === 0 && (
                    <tr>
                      <td colSpan={5} className="empty-cell">No backup runs recorded yet. Set a passphrase and destination, then choose “Back up now”.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {status.restoreLog.length > 0 && (
              <div className="backup-restore-log">
                <span className="backup-summary-label">Last restore activity</span>
                {status.restoreLog.slice(-3).reverse().map((entry, index) => (
                  <span key={`${entry.at}-${index}`} className="backup-muted">
                    {formatDateTime(entry.at)} · <strong>{entry.status}</strong>
                    {entry.storeName ? ` · ${entry.storeName}` : ''}
                    {entry.error ? ` · ${entry.error}` : ''}
                  </span>
                ))}
              </div>
            )}
          </section>

          <section className="panel settings-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Guided restore</span>
                <h3>Restore from a verified backup</h3>
                <p className="panel-sub">
                  This replaces the current local database, users, settings and Rx attachments with the backup. Nothing is activated until you verify the archive, review the
                  reconciliation summary and type RESTORE. A pre-restore safety backup is created automatically and the restore is applied when the app restarts.
                </p>
              </div>
            </div>
            <Alert tone="warning" title="Restoring replaces all current data">
              <span>
                The restore is verified again at activation and again at startup. If anything fails, the app rolls back to the previous database and records the failure in
                restore-log.json. To restore onto a clean Windows PC, use “Restore from an encrypted backup” on the first-run Setup screen instead.
              </span>
            </Alert>
            <RestoreFlow mode="existing" onActivated={() => void load()} />
          </section>
        </>
      )}
    </div>
  )
}
