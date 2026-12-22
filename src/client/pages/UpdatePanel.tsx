import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, errorCode, errorMessage, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, Spinner } from '../components/Ui'

/**
 * SYS-15 owner-only offline updates panel (Settings → Offline updates).
 *
 * Flow: choose a signed `.phup` from local disk/USB → Validate (signature,
 * compatibility, migration plan + dry-run on a snapshot, no live writes) →
 * review the summary and dry-run checks → type UPDATE → Apply (pre-update
 * encrypted backup, one transaction, verification) → outcome/history.
 * Rejected packages, pre-update backup paths and rollback guidance are shown.
 */

interface UpdateBlocker {
  code: string
  message: string
  hint?: string
}

interface UpdateJob {
  id: string
  packageId: string
  packageVersion: string
  packageKind: string
  packageSha256: string
  packagePath: string | null
  fromSchemaVersion: number
  toSchemaVersion: number
  status: string
  backupPath: string | null
  backupRunId: string | null
  errorCode: string | null
  errorMessage: string | null
  createdAt: string
  finishedAt: string | null
}

interface UpdateBackupReadiness {
  ready: boolean
  passphraseConfigured: boolean
  destinationConfigured: boolean
  destinationDir: string | null
  blockers: UpdateBlocker[]
}

interface PendingUpdate {
  jobId: string
  packageId: string
  packageVersion: string
  packagePath: string
  fromSchemaVersion: number
  toSchemaVersion: number
  backupPath: string | null
  startedAt: string
}

interface UpdateStatus {
  generatedAt: string
  appVersion: string
  schemaVersion: number
  baselineSchemaVersion: number
  trustAnchors: Array<{ keyId: string; label: string; fingerprint: string }>
  backup: UpdateBackupReadiness
  recentJobs: UpdateJob[]
  activeJob: UpdateJob | null
  lastApplied: UpdateJob | null
  lastFailed: UpdateJob | null
  lastRejected: UpdateJob | null
  pendingUpdate: PendingUpdate | null
  blockers: UpdateBlocker[]
  canApply: boolean
  updateLog: Array<{ id: string; version: string; packageSha256: string; status: string; backupId: string | null; appliedBy: string | null; notes: string | null; createdAt: string }>
  rollbackGuidance: string
  updatableSettings: Array<{ key: string; label: string; description: string }>
  trustNote: string
}

interface DryRunCheck {
  id: string
  label: string
  ok: boolean
  detail: string
}

interface PreflightSummary {
  package: {
    packageId: string
    version: string
    kind: string
    vendor: string
    createdAt: string
    expiresAt: string | null
    releaseNotes: string
    keyId: string
    packageSha256: string
    sizeBytes: number
    path: string
    fileName: string
    compatibility: { minAppVersion: string; maxAppVersion?: string; minSchemaVersion: number; targetSchemaVersion: number }
    migrations: Array<{ version: number; name: string }>
    catalogue: { products: string[]; rules: Array<{ skuCode: string; effectiveFrom: string | null }> }
    configuration: Array<{ key: string; label: string; value: unknown }>
  }
  current: { appVersion: string; schemaVersion: number; baselineSchemaVersion: number }
  plan: {
    migrations: Array<{ version: number; name: string }>
    products: string[]
    rules: Array<{ skuCode: string; effectiveFrom: string | null }>
    settings: Array<{ key: string; label: string; value: unknown }>
  }
  dryRun: {
    ok: boolean
    checks: DryRunCheck[]
    historical: { preserved: boolean; tables: Array<{ table: string; before: number; after: number }> }
    changes: {
      migrationsApplied: number
      productsAdded: string[]
      rulesAdded: string[]
      settingsUpdated: Array<{ key: string; value: unknown }>
      schemaVersion: { from: number; to: number }
      auditEventsAdded: number
    }
  }
  backup: UpdateBackupReadiness
  readyToApply: boolean
  blockers: UpdateBlocker[]
}

interface PreflightResponse {
  jobId: string | null
  token: string | null
  expiresAt: string | null
  readyToApply: boolean
  blockers: UpdateBlocker[]
  summary: PreflightSummary
}

interface ApplyResult {
  status: string
  jobId: string
  packageId: string
  packageVersion: string
  packageKind: string
  fromSchemaVersion: number
  toSchemaVersion: number
  schemaVersion: number
  appliedAt: string
  backup: { runId: string; path: string; sha256: string }
  changes: { migrationsApplied: number; productsAdded: string[]; rulesAdded: string[]; settingsUpdated: Array<{ key: string; value: unknown }> }
  checks: DryRunCheck[]
  rollback: { instruction: string; backupPath: string }
  guidance: string[]
}

function kindLabel(kind: string): string {
  switch (kind) {
    case 'software':
      return 'Software / schema'
    case 'catalogue':
      return 'Catalogue'
    case 'configuration':
      return 'Configuration'
    case 'combined':
      return 'Combined'
    case 'unknown':
      return 'Unrecognised'
    default:
      return kind
  }
}

function jobStatusPill(status: string): { label: string; cls: string } {
  switch (status) {
    case 'applied':
      return { label: 'Applied', cls: 'status-good' }
    case 'failed':
    case 'rolled_back':
      return { label: status === 'rolled_back' ? 'Rolled back' : 'Failed', cls: 'status-bad' }
    case 'rejected':
      return { label: 'Rejected', cls: 'status-bad' }
    case 'validated':
      return { label: 'Validated (not applied)', cls: 'status-warn' }
    case 'backup_created':
    case 'applying':
      return { label: 'In progress', cls: 'status-warn' }
    default:
      return { label: status, cls: 'status-neutral' }
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes)) return 'unknown'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function formatSettingValue(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null || value === undefined) return '—'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export default function UpdatePanel({ onOpenBackupTab }: { onOpenBackupTab?: () => void }) {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [actionErrorCode, setActionErrorCode] = useState('')
  const [packagePath, setPackagePath] = useState('')
  const [busy, setBusy] = useState<'validate' | 'apply' | ''>('')
  const [preflight, setPreflight] = useState<PreflightResponse | null>(null)
  const [confirmation, setConfirmation] = useState('')
  const [applied, setApplied] = useState<ApplyResult | null>(null)

  const load = useCallback(async () => {
    setLoadError('')
    try {
      const next = await api<UpdateStatus>('/updates/status')
      setStatus(next)
    } catch (err) {
      setLoadError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const clearMessages = () => {
    setNotice('')
    setActionError('')
    setActionErrorCode('')
  }

  const validate = async (event: FormEvent) => {
    event.preventDefault()
    clearMessages()
    setApplied(null)
    setPreflight(null)
    setConfirmation('')
    if (!packagePath.trim()) return setActionError('Enter the full path of the update package (.phup).')
    setBusy('validate')
    try {
      const result = await api<PreflightResponse>('/updates/preflight', { method: 'POST', body: { packagePath: packagePath.trim() } })
      setPreflight(result)
      if (result.readyToApply) {
        setNotice('Package signature, compatibility and dry-run checks passed. Review the summary and type UPDATE to apply it.')
      } else {
        setNotice('The package itself is valid, but it cannot be applied until the blockers below are resolved.')
      }
      await load()
    } catch (err) {
      setActionError(errorMessage(err))
      setActionErrorCode(errorCode(err))
      await load()
    } finally {
      setBusy('')
    }
  }

  const apply = async (event: FormEvent) => {
    event.preventDefault()
    if (!preflight || !preflight.token || !preflight.readyToApply) return
    clearMessages()
    if (confirmation.trim().toUpperCase() !== 'UPDATE') {
      return setActionError('Type UPDATE in the confirmation box to apply this package.')
    }
    setBusy('apply')
    try {
      const result = await api<ApplyResult>('/updates/apply', {
        method: 'POST',
        body: { packagePath: preflight.summary.package.path, preflightToken: preflight.token, confirmation: confirmation.trim().toUpperCase() },
      })
      setApplied(result)
      setPreflight(null)
      setConfirmation('')
      setNotice(`Update ${result.packageId} v${result.packageVersion} applied successfully.`)
      await load()
    } catch (err) {
      setActionError(errorMessage(err))
      setActionErrorCode(errorCode(err))
      await load()
    } finally {
      setBusy('')
    }
  }

  if (loading) {
    return (
      <div className="loading-page">
        <Spinner size={26} />
        <span>Loading update status…</span>
      </div>
    )
  }

  return (
    <div className="update-panel" data-testid="update-panel">
      {loadError && <Alert tone="error" title="Could not load update status">{loadError}</Alert>}
      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {actionError && (
        <Alert tone="error" title={actionErrorCode ? `Update failed — ${actionErrorCode}` : 'Update failed'} onDismiss={() => setActionError('')}>
          {actionError}
        </Alert>
      )}

      {status && (
        <>
          <section className="panel settings-panel" data-testid="update-status">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">SYS-15 · Owner only</span>
                <h3>Update health</h3>
                <p className="panel-sub">
                  Offline packages are read from a local file or USB drive, authenticated with the vendor’s Ed25519 key and applied with a mandatory pre-update backup. Nothing is downloaded and no update is required for normal startup.
                </p>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
                <Icon name="refresh" size={15} /> Refresh
              </button>
            </div>

            {(status.blockers.length > 0 || status.pendingUpdate) && (
              <div className="update-blockers" data-testid="update-blockers">
                {status.pendingUpdate && (
                  <Alert tone="warning" title="An update was interrupted and is waiting for reconciliation">
                    <span>
                      Update job {status.pendingUpdate.jobId} ({status.pendingUpdate.packageId} v{status.pendingUpdate.packageVersion}) left a pending marker. Restart the app to reconcile it; the
                      pre-update backup{status.pendingUpdate.backupPath ? ` at ${status.pendingUpdate.backupPath}` : ''} is kept. Do not delete the backup.
                    </span>
                  </Alert>
                )}
                {status.blockers
                  .filter((blocker) => blocker.code !== 'UPDATE_PENDING')
                  .map((blocker, index) => (
                    <Alert key={`${blocker.code}-${index}`} tone="error" title={blocker.message}>
                      {blocker.hint && <span>{blocker.hint}</span>}
                    </Alert>
                  ))}
              </div>
            )}
            {status.blockers.length === 0 && !status.pendingUpdate && (
              <Alert tone="success" title="Ready for a signed offline update">
                <span>A pre-update backup can be created and the installation is in a consistent state. No update is pending.</span>
              </Alert>
            )}

            <div className="update-status-grid">
              <div className="update-status-card">
                <span className="backup-summary-label"><Icon name="shield" size={14} /> Installation</span>
                <strong>App {status.appVersion} · database schema v{status.schemaVersion}</strong>
                <span>Bundled baseline schema v{status.baselineSchemaVersion}. A signed package may advance the schema further; restores accept archives between the baseline and the current schema.</span>
              </div>
              <div className={`update-status-card ${status.backup.ready ? 'update-status-good' : 'update-status-bad'}`}>
                <span className="backup-summary-label"><Icon name="download" size={14} /> Pre-update backup</span>
                <strong>{status.backup.ready ? 'Backup ready' : 'Backup not configured'}</strong>
                <span>
                  {status.backup.ready
                    ? `Encrypted pre-update archives will be written to ${status.backup.destinationDir}.`
                    : 'A mandatory pre-update backup needs a backup passphrase and destination folder.'}
                </span>
                {!status.backup.ready && onOpenBackupTab && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenBackupTab}>
                    Open Backup &amp; restore
                  </button>
                )}
              </div>
              <div className="update-status-card">
                <span className="backup-summary-label"><Icon name="shield" size={14} /> Trusted signing key</span>
                {status.trustAnchors.map((anchor) => (
                  <span key={anchor.keyId} className="update-anchor">
                    <strong>{anchor.keyId}</strong> · fingerprint {anchor.fingerprint}
                    <br />
                    <span className="update-muted">{anchor.label}</span>
                  </span>
                ))}
                <span className="update-muted">Unsigned packages, unknown keys and tampered payloads are rejected before anything is changed.</span>
              </div>
              <div className="update-status-card">
                <span className="backup-summary-label"><Icon name="check" size={14} /> Last applied update</span>
                {status.lastApplied ? (
                  <>
                    <strong>{status.lastApplied.packageId} v{status.lastApplied.packageVersion}</strong>
                    <span>
                      {formatDateTime(status.lastApplied.finishedAt ?? status.lastApplied.createdAt)} · schema v{status.lastApplied.fromSchemaVersion} → v{status.lastApplied.toSchemaVersion}
                    </span>
                    <span className="backup-mono">{status.lastApplied.backupPath}</span>
                  </>
                ) : (
                  <strong>No update applied yet</strong>
                )}
              </div>
            </div>

            {status.rollbackGuidance && (
              <div className="update-rollback-note">
                <Icon name="info" size={16} />
                <span>{status.rollbackGuidance}</span>
                {onOpenBackupTab && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenBackupTab}>
                    Open Backup &amp; restore
                  </button>
                )}
              </div>
            )}
            <p className="update-trust-note">{status.trustNote}</p>
          </section>

          <section className="panel settings-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Offline update package</span>
                <h3>Validate and apply a signed package</h3>
                <p className="panel-sub">
                  Choose a vendor-signed <code>.phup</code> file from this PC or a USB drive. Validation verifies the signature and version compatibility, then dry-runs every migration and
                  catalogue/config change on a copy of the current database. Nothing is changed until you type UPDATE.
                </p>
              </div>
            </div>
            <form onSubmit={validate} data-testid="update-validate-form">
              <div className="form-grid form-grid-two">
                <Field
                  label="Update package (.phup) — full path"
                  name="updatePackagePath"
                  value={packagePath}
                  onChange={setPackagePath}
                  placeholder="e.g. E:\\Updates\\pharmacy-update-1.3.0.phup"
                  hint="Signed package supplied by the vendor on local disk/USB. The file is read locally; no network access is used."
                  className="field-span-2"
                  disabled={busy !== ''}
                />
              </div>
              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={busy !== ''} data-testid="update-validate">
                  {busy === 'validate' ? (
                    <>
                      <Spinner size={17} /> Validating package…
                    </>
                  ) : (
                    <>
                      <Icon name="shield" size={17} /> Validate package
                    </>
                  )}
                </button>
              </div>
            </form>

            {preflight && (
              <div className="update-summary" data-testid="update-preflight-summary">
                <Alert tone={preflight.readyToApply ? 'success' : 'warning'} title={preflight.readyToApply ? 'Package verified — ready to apply after your confirmation' : 'Package verified, but it cannot be applied yet'}>
                  <span>
                    <strong>{preflight.summary.package.packageId}</strong> v{preflight.summary.package.version} · {kindLabel(preflight.summary.package.kind)} · {preflight.summary.package.vendor}
                    <br />
                    <span className="backup-mono">
                      signed by {preflight.summary.package.keyId} · SHA-256 {preflight.summary.package.packageSha256.slice(0, 16)}… · {formatBytes(preflight.summary.package.sizeBytes)} · {preflight.summary.package.fileName}
                    </span>
                  </span>
                </Alert>

                <div className="update-summary-grid">
                  <div className="update-summary-card">
                    <span className="backup-summary-label">Compatibility</span>
                    <strong>
                      App {preflight.summary.current.appVersion} ≥ {preflight.summary.package.compatibility.minAppVersion}
                      {preflight.summary.package.compatibility.maxAppVersion ? ` and ≤ ${preflight.summary.package.compatibility.maxAppVersion}` : ''}
                    </strong>
                    <span>
                      Database schema v{preflight.summary.current.schemaVersion} → v{preflight.summary.package.compatibility.targetSchemaVersion}
                      {preflight.summary.package.compatibility.targetSchemaVersion === preflight.summary.current.schemaVersion ? ' (no schema change)' : ''}
                    </span>
                  </div>
                  <div className="update-summary-card">
                    <span className="backup-summary-label">Declared changes</span>
                    <strong>
                      {preflight.summary.plan.migrations.length} migration(s) · {preflight.summary.plan.products.length} product(s) · {preflight.summary.plan.rules.length} rule(s) · {preflight.summary.plan.settings.length} setting(s)
                    </strong>
                    <span>{preflight.summary.package.releaseNotes || 'No release notes supplied.'}</span>
                  </div>
                </div>

                <div className="update-change-list">
                  {preflight.summary.plan.migrations.length > 0 && (
                    <div className="update-change-row">
                      <span className="backup-summary-label">Schema migrations</span>
                      <div className="backup-delta-chips">
                        {preflight.summary.plan.migrations.map((migration) => (
                          <span key={migration.version} className="backup-delta-chip">
                            v{migration.version} · {migration.name}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {preflight.summary.plan.products.length > 0 && (
                    <div className="update-change-row">
                      <span className="backup-summary-label">New catalogue products</span>
                      <div className="backup-delta-chips">
                        {preflight.summary.plan.products.map((sku) => (
                          <span key={sku} className="backup-delta-chip">{sku}</span>
                        ))}
                      </div>
                    </div>
                  )}
                  {preflight.summary.plan.rules.length > 0 && (
                    <div className="update-change-row">
                      <span className="backup-summary-label">Effective-dated classification/tax rules</span>
                      <div className="backup-delta-chips">
                        {preflight.summary.plan.rules.map((rule) => (
                          <span key={`${rule.skuCode}-${rule.effectiveFrom ?? 'current'}`} className="backup-delta-chip">
                            {rule.skuCode} · from {rule.effectiveFrom ?? 'business date'}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                  {preflight.summary.plan.settings.length > 0 && (
                    <div className="update-change-row">
                      <span className="backup-summary-label">Operational settings</span>
                      <div className="backup-delta-chips">
                        {preflight.summary.plan.settings.map((setting) => (
                          <span key={setting.key} className="backup-delta-chip">
                            {setting.key} → {formatSettingValue(setting.value)}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>

                <div className="backup-check-list" aria-label="Dry-run checks on a copy of the current database">
                  {preflight.summary.dryRun.checks.map((check) => (
                    <span key={check.id} className={`backup-check ${check.ok ? 'backup-check-ok' : 'backup-check-bad'}`} title={check.detail}>
                      <Icon name={check.ok ? 'check' : 'alert'} size={14} /> {check.label}
                    </span>
                  ))}
                </div>
                <p className="update-muted">
                  Dry run on a consistent snapshot copy: historic records preserved ({preflight.summary.dryRun.historical.preserved ? 'all counts unchanged' : 'changed — blocked'}), products +{preflight.summary.dryRun.changes.productsAdded.length}, rules +
                  {preflight.summary.dryRun.changes.rulesAdded.length}, settings {preflight.summary.dryRun.changes.settingsUpdated.length} updated, migrations +{preflight.summary.dryRun.changes.migrationsApplied}. No live data was changed by validation.
                </p>

                {preflight.blockers.length > 0 && (
                  <div className="update-blockers">
                    {preflight.blockers.map((blocker, index) => (
                      <Alert key={`${blocker.code}-${index}`} tone="warning" title={blocker.message}>
                        {blocker.hint && <span>{blocker.hint}</span>}
                      </Alert>
                    ))}
                  </div>
                )}

                {preflight.readyToApply && (
                  <form onSubmit={apply} className="update-confirm-form" data-testid="update-confirm-form">
                    <Alert tone="warning" title="Confirm applying this update">
                      <span>
                        A pre-update encrypted backup will be written first, then all changes are applied in one transaction and verified. Any failure or interruption rolls the update back to the previous data.
                        Existing historic sales, stock, ledger and attachments are not rewritten.
                      </span>
                    </Alert>
                    <div className="form-grid form-grid-two">
                      <Field
                        label="Type UPDATE to confirm"
                        name="updateConfirmation"
                        value={confirmation}
                        onChange={setConfirmation}
                        placeholder="UPDATE"
                        hint="Explicit owner confirmation is required before the package is applied."
                        disabled={busy !== ''}
                      />
                    </div>
                    <div className="form-actions">
                      <button type="button" className="btn btn-secondary" onClick={() => { setPreflight(null); setConfirmation(''); clearMessages() }} disabled={busy !== ''}>
                        Validate another package
                      </button>
                      <button type="submit" className="btn btn-primary" disabled={busy !== '' || confirmation.trim().toUpperCase() !== 'UPDATE'} data-testid="update-apply">
                        {busy === 'apply' ? (
                          <>
                            <Spinner size={17} /> Backing up &amp; applying…
                          </>
                        ) : (
                          <>
                            <Icon name="download" size={17} /> Apply update
                          </>
                        )}
                      </button>
                    </div>
                  </form>
                )}
              </div>
            )}

            {applied && (
              <div className="update-applied" data-testid="update-applied">
                <Alert tone="success" title={`Update applied — ${applied.packageId} v${applied.packageVersion}`}>
                  <span>
                    Schema v{applied.fromSchemaVersion} → v{applied.toSchemaVersion}. Historic records were verified unchanged; the update and its audit evidence committed in one transaction.
                  </span>
                </Alert>
                <div className="backup-meta-grid">
                  <span>
                    <strong>Pre-update backup</strong> {applied.backup.path} (SHA-256 {applied.backup.sha256.slice(0, 16)}…)
                  </span>
                  <span>
                    <strong>Changes</strong> {applied.changes.migrationsApplied} migration(s) · {applied.changes.productsAdded.length} product(s) · {applied.changes.rulesAdded.length} rule(s) · {applied.changes.settingsUpdated.length} setting(s)
                  </span>
                  <span>
                    <strong>Applied</strong> {formatDateTime(applied.appliedAt)}
                  </span>
                </div>
                <div className="backup-check-list">
                  {applied.checks.map((check) => (
                    <span key={check.id} className={`backup-check ${check.ok ? 'backup-check-ok' : 'backup-check-bad'}`} title={check.detail}>
                      <Icon name={check.ok ? 'check' : 'alert'} size={14} /> {check.label}
                    </span>
                  ))}
                </div>
                <div className="update-rollback-note">
                  <Icon name="info" size={16} />
                  <span>{applied.rollback.instruction}</span>
                  {onOpenBackupTab && (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={onOpenBackupTab}>
                      Open Backup &amp; restore
                    </button>
                  )}
                </div>
              </div>
            )}
          </section>

          <section className="panel settings-panel">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Update history</span>
                <h3>Recent update attempts</h3>
                <p className="panel-sub">
                  Every validated, applied, failed, rolled-back and rejected attempt is recorded with the package hash, resulting schema and (when a backup was made) the pre-update backup path.
                </p>
              </div>
            </div>
            <div className="table-wrap">
              <table className="data-table update-jobs-table" data-testid="update-history">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Package</th>
                    <th>Schema</th>
                    <th>Status</th>
                    <th>Evidence</th>
                  </tr>
                </thead>
                <tbody>
                  {status.recentJobs.map((job) => {
                    const pill = jobStatusPill(job.status)
                    return (
                      <tr key={job.id}>
                        <td>{formatDateTime(job.finishedAt ?? job.createdAt)}</td>
                        <td>
                          <strong>{job.packageId}</strong>
                          <div className="update-muted">v{job.packageVersion} · {kindLabel(job.packageKind)}</div>
                        </td>
                        <td>
                          v{job.fromSchemaVersion} → v{job.toSchemaVersion}
                        </td>
                        <td>
                          <span className={`status-pill ${pill.cls}`}>{pill.label}</span>
                          {(job.errorCode || job.errorMessage) && (
                            <div className="backup-error-text">
                              {job.errorCode}: {job.errorMessage}
                            </div>
                          )}
                        </td>
                        <td className="backup-mono">{job.backupPath ?? (job.packagePath ? job.packagePath : '—')}</td>
                      </tr>
                    )
                  })}
                  {status.recentJobs.length === 0 && (
                    <tr>
                      <td colSpan={5} className="empty-cell">No update attempts recorded yet. Validate a signed package above.</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            <div className="update-settings-allowlist">
              <span className="backup-summary-label">Configuration settings an update package may change</span>
              <div className="backup-delta-chips">
                {status.updatableSettings.map((setting) => (
                  <span key={setting.key} className="backup-delta-chip" title={setting.description}>
                    {setting.key}
                  </span>
                ))}
              </div>
              <span className="update-muted">Only these operational settings are accepted; attempts to change any other setting are rejected during validation.</span>
            </div>
          </section>
        </>
      )}
    </div>
  )
}
