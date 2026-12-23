import { useCallback, useEffect, useMemo, useState } from 'react'
import { api, errorCode, errorMessage, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Spinner } from '../components/Ui'

/**
 * SYS-07 — Settings → Mobile reports (owner-only).
 *
 * Owner desktop side of the optional phone view: generate a short-lived
 * single-use pairing code, show the local-network URL, list paired phones with
 * their last successful sync, and revoke immediately. No cloud account, no
 * public relay, no writes from the phone.
 */

interface PairingInfo {
  bind: { host: string; port: number; mode: string; lanReachable: boolean }
  recommended: { url: string; address: string; reachableForPhone: boolean } | null
  loopback: { url: string }
  needsRestart: boolean
  warning: string | null
  restartHint: string | null
}

interface MobileDevice {
  id: string
  label: string
  storeId: string
  createdAt: string
  createdByName: string | null
  expiresAt: string
  lastUsedAt: string | null
  lastSyncedAt: string | null
  revokedAt: string | null
  revokedByName: string | null
  active: boolean
  expired: boolean
}

interface DevicesResponse {
  items: MobileDevice[]
  pendingPairings: number
  lastSyncedAt: string | null
  generatedAt: string
  tokenTtlSeconds: number
  pairingCodeTtlSeconds: number
}

interface PairingChallenge {
  challengeId: string
  code: string
  expiresAt: string
  ttlSeconds: number
  storeId: string
  storeName: string
  path: string
  mobileUrl: string
  loopbackUrl: string
  lanReachable: boolean
  needsRestart: boolean | null
  warning: string | null
  restartHint: string | null
}

function mmss(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export default function MobileReportsPanel() {
  const [devices, setDevices] = useState<DevicesResponse | null>(null)
  const [pairingInfo, setPairingInfo] = useState<PairingInfo | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [errorCodeText, setErrorCodeText] = useState('')
  const [notice, setNotice] = useState('')
  const [challenge, setChallenge] = useState<PairingChallenge | null>(null)
  const [tick, setTick] = useState(() => Date.now())

  const load = useCallback(async () => {
    try {
      const [list, info] = await Promise.all([
        api<DevicesResponse>('/mobile/devices'),
        api<PairingInfo>('/devices/pairing-info').catch(() => null),
      ])
      setDevices(list)
      setPairingInfo(info)
    } catch (err) {
      setError(errorMessage(err))
      setErrorCodeText(errorCode(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  useEffect(() => {
    if (!challenge) return
    const timer = window.setInterval(() => setTick(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [challenge])

  const remaining = challenge ? Math.max(0, Math.ceil((Date.parse(challenge.expiresAt) - tick) / 1000)) : 0
  const baseUrl = useMemo(() => {
    if (challenge) return challenge.mobileUrl
    if (pairingInfo?.recommended?.url) return `${pairingInfo.recommended.url}/m`
    return `${pairingInfo?.loopback.url ?? ''}/m`
  }, [challenge, pairingInfo])

  const generate = async () => {
    setBusy(true)
    setError('')
    setErrorCodeText('')
    setNotice('')
    try {
      const next = await api<PairingChallenge>('/mobile/pairing', { method: 'POST', body: {} })
      setChallenge(next)
      setTick(Date.now())
      setNotice('Pairing code created — it works once and expires in 5 minutes.')
      await load()
    } catch (err) {
      setError(errorMessage(err))
      setErrorCodeText(errorCode(err))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (device: MobileDevice) => {
    setBusy(true)
    setError('')
    setErrorCodeText('')
    setNotice('')
    try {
      await api(`/mobile/devices/${device.id}/revoke`, { method: 'POST', body: {} })
      setNotice(`Revoked “${device.label}”. The phone can no longer read the snapshot (even its cached copy is cleared on the next refresh).`)
      await load()
    } catch (err) {
      setError(errorMessage(err))
      setErrorCodeText(errorCode(err))
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <div className="loading-page">
        <Spinner size={26} />
        <span>Loading mobile access…</span>
      </div>
    )
  }

  const latest = devices?.lastSyncedAt ?? null

  return (
    <div className="mobile-panel" data-testid="mobile-reports-panel">
      {error && (
        <Alert tone="error" title={errorCodeText ? `Mobile reports error — ${errorCodeText}` : 'Mobile reports error'} onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}
      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}

      <section className="panel settings-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">SYS-07 · Owner only · Optional</span>
            <h3>Owner reports on your phone</h3>
            <p className="panel-sub">
              A read-only snapshot of today’s sales, collections, dues, stock and pending acknowledgements for the owner’s phone on the same local Wi-Fi. No cloud account, no internet and no
              downloads: the phone talks directly to this shop PC. All billing and edits stay on this desktop.
            </p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={busy}>
            <Icon name="refresh" size={15} /> Refresh
          </button>
        </div>

        <div className="mobile-howto-grid">
          <div className="mobile-howto-card">
            <span className="backup-summary-label"><Icon name="eye" size={14} /> What the phone can see</span>
            <ul className="mobile-list">
              <li>Posted sales and collections for the business date (same numbers as the desktop dashboard).</li>
              <li>Supplier and customer dues, saleable stock quantity/value and expiry watch counts.</li>
              <li>Pending acknowledgements (owner variance sign-offs, pending digital, open shortages/claims).</li>
              <li>Sync status: last successful backup, last applied update, app/schema version and data as-of time.</li>
            </ul>
            <span className="mobile-muted">Read-only: no sale, payment, stock or settings change is possible from the phone. There is no online sync service — “sync” is the phone fetching this local snapshot.</span>
          </div>
          <div className="mobile-howto-card">
            <span className="backup-summary-label"><Icon name="shield" size={14} /> Access &amp; security</span>
            <ul className="mobile-list">
              <li>Only an active owner can generate a code (owner-only <code>report.mobile</code> permission).</li>
              <li>The 8-character code is single-use, expires after 5 minutes and is stored only as a hash.</li>
              <li>The phone receives a read-only token valid for 12 hours (hash only in the database). Revoke it at any time for immediate effect.</li>
              <li>If the owner account is deactivated or loses the owner role, paired phones stop working immediately.</li>
              <li>The last snapshot is cached in the phone browser so a dropped connection shows an explicitly stale copy — no invented live numbers.</li>
            </ul>
          </div>
        </div>

        <div className="mobile-url-row">
          <div>
            <span className="backup-summary-label">Open on the phone (same Wi-Fi)</span>
            <div className="mobile-url-value" data-testid="mobile-url">
              {baseUrl || '/m'}
            </div>
            {pairingInfo?.needsRestart ? (
              <span className="mobile-warn-text">
                <Icon name="alert" size={14} /> {pairingInfo.warning ?? 'This PC is only accepting connections from itself.'} {pairingInfo.restartHint ?? 'Restart with PHARMACY_HOST=0.0.0.0 to allow a phone on the same Wi-Fi.'}
              </span>
            ) : (
              <span className="mobile-muted">Type this address into the phone browser (the phone must be on the same local network as this PC). On this PC you can also open the mobile view directly.</span>
            )}
          </div>
          <a className="btn btn-secondary" href="/m" target="_blank" rel="noreferrer" data-testid="mobile-open-view">
            <Icon name="eye" size={16} /> Open mobile view
          </a>
        </div>

        <div className="mobile-pair-row">
          <button type="button" className="btn btn-primary" onClick={() => void generate()} disabled={busy || (challenge !== null && remaining > 0)} data-testid="mobile-generate-code">
            {busy ? (
              <>
                <Spinner size={16} /> Generating…
              </>
            ) : (
              <>
                <Icon name="shield" size={16} /> Generate pairing code
              </>
            )}
          </button>
          <span className="mobile-muted">The code appears here for 5 minutes; enter it on the phone together with a device name.</span>
        </div>

        {challenge && (
          <div className={`mobile-code-card ${remaining > 0 ? '' : 'mobile-code-expired'}`} data-testid="mobile-pairing-code">
            <div className="mobile-code-head">
              <span className="backup-summary-label">Pairing code</span>
              {remaining > 0 ? (
                <span className="status-pill status-warn">Expires in {mmss(remaining)}</span>
              ) : (
                <span className="status-pill status-bad">Expired — generate a new code</span>
              )}
            </div>
            <strong className="mobile-code-value" aria-label={`Pairing code ${challenge.code.split('').join(' ')}`}>
              {challenge.code}
            </strong>
            <span className="mobile-muted">
              On the phone open <strong>{challenge.mobileUrl}</strong>, enter this code and a name such as “Owner phone”. Single use · expires {formatDateTime(challenge.expiresAt)}.
            </span>
            {remaining <= 0 && (
              <span className="mobile-warn-text">
                <Icon name="alert" size={14} /> This code has expired. Generate a new one; an old code can never be reused.
              </span>
            )}
          </div>
        )}
      </section>

      <section className="panel settings-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Paired phones</span>
            <h3>Mobile access &amp; last sync</h3>
            <p className="panel-sub">
              The last successful sync is recorded when a paired phone fetches a snapshot. Revoking a phone is immediate and does not touch any business record.
            </p>
          </div>
          <span className="mobile-muted">
            <Icon name="clock" size={14} /> Last phone sync: {latest ? formatDateTime(latest) : 'not yet'}
          </span>
        </div>

        <div className="table-wrap">
          <table className="data-table mobile-devices-table" data-testid="mobile-devices">
            <thead>
              <tr>
                <th>Phone</th>
                <th>Paired</th>
                <th>Last successful sync</th>
                <th>Token expires</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {(devices?.items ?? []).map((device) => (
                <tr key={device.id}>
                  <td>
                    <strong>{device.label}</strong>
                    <div className="mobile-muted">paired by {device.createdByName ?? 'owner'}</div>
                  </td>
                  <td>{formatDateTime(device.createdAt)}</td>
                  <td>{device.lastSyncedAt ? formatDateTime(device.lastSyncedAt) : <span className="mobile-muted">Never synced</span>}</td>
                  <td>{formatDateTime(device.expiresAt)}</td>
                  <td>
                    {device.revokedAt ? (
                      <span className="status-pill status-bad">Revoked</span>
                    ) : device.expired ? (
                      <span className="status-pill status-warn">Expired</span>
                    ) : (
                      <span className="status-pill status-good">Active</span>
                    )}
                    {device.revokedAt && <div className="mobile-muted">by {device.revokedByName ?? 'owner'} · {formatDateTime(device.revokedAt)}</div>}
                  </td>
                  <td>
                    {device.active ? (
                      <button type="button" className="btn btn-secondary btn-sm" onClick={() => void revoke(device)} disabled={busy} data-testid={`mobile-revoke-${device.id}`}>
                        Revoke
                      </button>
                    ) : (
                      <span className="mobile-muted">—</span>
                    )}
                  </td>
                </tr>
              ))}
              {(devices?.items ?? []).length === 0 && (
                <tr>
                  <td colSpan={6} className="empty-cell">
                    No phones paired yet. Generate a pairing code above, then enter it on the phone at {baseUrl || '/m'}.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        <p className="mobile-muted">
          Limits: this is a read-only, local-network view — it is not an encrypted cloud backup or a resumable sync service (SYS-18 is separate and not included here). The phone browser caches the last
          snapshot in its local storage; anyone with the unlocked phone can read that cached copy until you revoke the device, press “Forget this device” on the phone, or the browser data is cleared. Use
          device lock/PIN on the phone; the link is plain HTTP on the local network, so use it only on a trusted Wi-Fi.
        </p>
      </section>
    </div>
  )
}
