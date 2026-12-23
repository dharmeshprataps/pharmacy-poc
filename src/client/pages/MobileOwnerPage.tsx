import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api, errorCode, errorMessage, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Spinner } from '../components/Ui'

/**
 * SYS-07 — /m: standalone, mobile-first read-only owner snapshot.
 *
 * The phone pairs with a short-lived code generated on the shop PC (or, on
 * this PC, the signed-in owner session can preview it). Data comes from the
 * same dashboard/inventory/backup/update services as the desktop; nothing is
 * written except the phone’s sync timestamp. The last successful snapshot is
 * cached in this browser: a lost connection shows that saved snapshot marked
 * stale/unavailable — never invented current numbers. Reconnecting/refreshing
 * only re-reads the snapshot; there is no business write and no duplicate row.
 */

const STORAGE_KEY = 'pharmacy.mobile.owner.v1'
const STALE_AFTER_MS = 5 * 60 * 1000

interface Snapshot {
  schema: string
  schemaVersion: number
  readOnly: boolean
  generatedAt: string
  asOf: string
  businessDate: string
  currency: string
  store: { id: string; code: string | null; name: string | null; stateCode: string | null; gstin: string | null; businessDate: string }
  sales: { count: number; grossPaise: number; discountPaise: number; taxablePaise: number; taxPaise: number; totalPaise: number; cogsPaise: number }
  collections: { totalPaise: number; confirmedTenderCollectionsPaise: number; customerPaymentsPaise: number; customerPaymentCount: number; creditIsNotCollection: boolean }
  dues: {
    supplierTotalPaise: number
    customerTotalPaise: number
    supplier: { totalPaise: number; partiesWithDues: number; reconciles: boolean }
    customer: { totalPaise: number; partiesWithDues: number; reconciles: boolean }
    asOf: string
  }
  stock: {
    asOf: string
    lots: number
    totalQtyBase: number
    totalCostValuePaise: number
    saleableQtyBase: number
    saleableValuePaise: number
    quarantinedQtyBase: number
    quarantinedValuePaise: number
    skuCount: number
  }
  pending: {
    varianceAcknowledgements: number
    pendingDigitalCount: number
    pendingDigitalPaise: number
    openShortages: number
    openClaims: number
    expiredLots: number
    expiringWithin30Lots: number
    openShift: { open: boolean; openedAt: string | null }
  }
  sync: {
    generatedAt: string
    dataThrough: string | null
    asOf: string
    businessDate: string
    backup: {
      configured: boolean
      ok: boolean
      lastSuccessAt: string | null
      lastSuccessKind: string | null
      lastFailureAt: string | null
      lastFailureCode: string | null
      pendingRestore: { requestedAt?: string | null } | null
      schedule: { dailyEnabled: boolean; hourlyEnabled: boolean; dailyTime: string; nextDailyAt: string | null; nextHourlyAt: string | null }
      warnings: Array<{ code: string; severity: string; message: string }>
    }
    update: {
      appVersion: string
      schemaVersion: number
      lastAppliedAt: string | null
      lastAppliedPackage: { packageId: string; packageVersion: string; toSchemaVersion: number } | null
      lastFailureAt: string | null
      lastRejectedAt: string | null
      pendingUpdate: { jobId: string; packageId: string; packageVersion: string; startedAt: string } | null
      activeJob: { id: string; status: string; packageId: string; packageVersion: string } | null
    }
  }
  access: { mode: 'mobile-token' | 'owner-session'; displayName?: string; tokenLabel?: string; expiresAt?: string; lastSuccessfulSyncAt?: string; lastUsedAt?: string; readOnly: boolean }
  readOnlyNotice: string
}

interface StoredState {
  token: string | null
  label: string | null
  storeId: string | null
  snapshot: Snapshot | null
  lastSyncedAt: string | null
  date: string | null
}

interface AccessError {
  status?: number
  code: string
  message: string
}

type Screen = 'loading' | 'snapshot' | 'pair' | 'access' | 'unavailable' | 'error'

function readStored(): StoredState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as StoredState
    if (!parsed || typeof parsed !== 'object' || !parsed.snapshot) return null
    return parsed
  } catch {
    return null
  }
}

function writeStored(next: StoredState | null): void {
  try {
    if (next === null) localStorage.removeItem(STORAGE_KEY)
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    /* storage may be unavailable (private mode); the live snapshot still works */
  }
}

function formatInr(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return '—'
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(paise / 100)
}
function formatQty(qty: number | null | undefined): string {
  if (qty === null || qty === undefined) return '—'
  return new Intl.NumberFormat('en-IN').format(qty)
}
function ageLabel(fromIso: string | null | undefined, now: number): string {
  if (!fromIso) return ''
  const ms = Math.max(0, now - Date.parse(fromIso))
  const mins = Math.floor(ms / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins} min ago`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} h ${mins % 60} min ago`
  return `${Math.floor(hours / 24)} day(s) ago`
}
function clockTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return new Intl.DateTimeFormat('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).format(date)
}

export default function MobileOwnerPage() {
  const [screen, setScreen] = useState<Screen>('loading')
  const [stored, setStored] = useState<StoredState | null>(null)
  const [token, setToken] = useState<string | null>(null)
  const [connection, setConnection] = useState<'live' | 'offline' | 'error'>('live')
  const [accessError, setAccessError] = useState<AccessError | null>(null)
  const [errorText, setErrorText] = useState('')
  const [busy, setBusy] = useState(false)
  const [date, setDate] = useState('')
  const [nowTick, setNowTick] = useState(() => Date.now())
  const [pairCode, setPairCode] = useState('')
  const [pairLabel, setPairLabel] = useState('Owner phone')
  const [pairError, setPairError] = useState<AccessError | null>(null)
  const [pairBusy, setPairBusy] = useState(false)
  const initialised = useRef(false)
  const storedRef = useRef<StoredState | null>(null)

  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(Date.now()), 15000)
    return () => window.clearInterval(timer)
  }, [])

  const snapshot = stored?.snapshot ?? null

  const clearLocal = useCallback(() => {
    writeStored(null)
    storedRef.current = null
    setStored(null)
    setToken(null)
    setDate('')
  }, [])

  const applySnapshot = useCallback((next: Snapshot, syncedAt: string, tokenUsed: string | null, label: string | null) => {
    const nextStored: StoredState = {
      token: tokenUsed,
      label: label ?? next.access.tokenLabel ?? null,
      storeId: next.store.id,
      snapshot: next,
      lastSyncedAt: syncedAt,
      date: next.asOf === next.businessDate ? null : next.asOf,
    }
    writeStored(nextStored)
    storedRef.current = nextStored
    setStored(nextStored)
    setToken(tokenUsed)
    setConnection('live')
    setAccessError(null)
    setErrorText('')
    setScreen('snapshot')
  }, [])

  const refresh = useCallback(
    async (options: { date?: string; tokenOverride?: string | null; silent?: boolean } = {}) => {
      const tokenUsed = options.tokenOverride !== undefined ? options.tokenOverride : token
      const day = options.date !== undefined ? options.date : date
      const currentStored = storedRef.current
      if (!options.silent) setBusy(true)
      try {
        const headers: Record<string, string> = { Accept: 'application/json' }
        if (tokenUsed) headers.Authorization = `Bearer ${tokenUsed}`
        let response: Response
        try {
          response = await fetch(`/api/mobile/reports/snapshot${day ? `?date=${encodeURIComponent(day)}` : ''}`, {
            method: 'GET',
            credentials: 'same-origin',
            cache: 'no-store',
            headers,
          })
        } catch {
          // The shop PC could not be reached: keep the last saved snapshot, flagged stale. Never invent data.
          if (currentStored?.snapshot) {
            setConnection('offline')
            setAccessError(null)
            setErrorText('')
            setScreen('snapshot')
          } else {
            setAccessError(null)
            setErrorText('Could not reach the shop PC. Check that this phone is on the same Wi-Fi as the shop PC and that the Pharmacy app is running there.')
            setScreen('unavailable')
          }
          return
        }
        let body: unknown = null
        try {
          body = await response.json()
        } catch {
          body = null
        }
        if (response.ok) {
          const next = body as Snapshot
          // Store identity guard: a snapshot must belong to the store this phone was paired with.
          if (currentStored?.storeId && next?.store?.id !== currentStored.storeId) {
            clearLocal()
            setAccessError({ code: 'STORE_MISMATCH', message: 'This snapshot belongs to a different store. Ask the owner to pair this phone again with the shop PC.' })
            setScreen('access')
            return
          }
          applySnapshot(next, new Date().toISOString(), tokenUsed ?? null, currentStored?.label ?? null)
          return
        }
        const err = (body as { error?: { code?: string; message?: string } } | null)?.error
        const code = err?.code ?? `HTTP_${response.status}`
        const message = err?.message ?? 'The snapshot could not be loaded.'
        if (response.status === 401 || response.status === 403) {
          // Revoked, expired, deactivated owner or non-owner: clear the cached snapshot so it cannot be read after access ended.
          clearLocal()
          setAccessError({ status: response.status, code, message })
          if (response.status === 401 && !tokenUsed) {
            setScreen('pair')
          } else {
            setScreen('access')
          }
          return
        }
        if (currentStored?.snapshot) {
          setConnection('error')
          setErrorText(message)
          setScreen('snapshot')
        } else {
          setAccessError({ status: response.status, code, message })
          setScreen('error')
        }
      } finally {
        if (!options.silent) setBusy(false)
      }
    },
    [applySnapshot, clearLocal, date, token],
  )

  // Initial load: use the saved pairing (or owner session on this PC).
  useEffect(() => {
    if (initialised.current) return
    initialised.current = true
    const existing = readStored()
    storedRef.current = existing
    if (existing) {
      setStored(existing)
      setToken(existing.token)
      setDate(existing.date ?? '')
      setScreen('snapshot')
      void refresh({ tokenOverride: existing.token, date: existing.date ?? '', silent: true })
    } else {
      void refresh({ tokenOverride: null, date: '', silent: true })
    }
  }, [refresh])

  const isStale = useMemo(() => {
    if (!stored?.lastSyncedAt) return false
    return nowTick - Date.parse(stored.lastSyncedAt) > STALE_AFTER_MS
  }, [stored, nowTick])

  const submitPair = async (event: FormEvent) => {
    event.preventDefault()
    setPairError(null)
    setPairBusy(true)
    try {
      const result = await api<{ token: string; tokenId: string; label: string; storeId: string; storeName: string; expiresAt: string }>('/mobile/pair', {
        method: 'POST',
        body: { code: pairCode.trim().toUpperCase(), label: pairLabel.trim() || 'Owner phone' },
      })
      setPairCode('')
      await refresh({ tokenOverride: result.token, date: '', silent: false })
      setNowTick(Date.now())
    } catch (error) {
      setPairError({ code: errorCode(error) || 'PAIR_FAILED', message: errorMessage(error) })
    } finally {
      setPairBusy(false)
    }
  }

  const forget = async () => {
    clearLocal()
    setConnection('live')
    setAccessError(null)
    setErrorText('')
    // On this PC the owner session can re-read; on a phone the next fetch returns 401 → pairing screen.
    await refresh({ tokenOverride: null, date: '', silent: false })
  }

  const changeDate = (value: string) => {
    setDate(value)
    void refresh({ date: value })
  }

  if (screen === 'loading') {
    return (
      <div className="mobile-owner mobile-center" data-testid="mobile-page">
        <div className="mobile-brand">
          <span className="mobile-brand-mark">+</span>
          <div>
            <strong>Pharmacy POC</strong>
            <span>Owner mobile reports</span>
          </div>
        </div>
        <div className="mobile-loading">
          <Spinner size={26} />
          <span>Checking access…</span>
        </div>
      </div>
    )
  }

  if (screen === 'pair') {
    return (
      <div className="mobile-owner" data-testid="mobile-page">
        <div className="mobile-brand">
          <span className="mobile-brand-mark">+</span>
          <div>
            <strong>Pharmacy POC</strong>
            <span>Owner mobile reports</span>
          </div>
        </div>
        <div className="mobile-card mobile-pair-card" data-testid="mobile-pair-screen">
          <span className="eyebrow">Read-only · Owner only</span>
          <h1>Pair this phone</h1>
          <p>
            On the shop PC, sign in as the owner, open <strong>Settings → Mobile reports</strong> and choose <strong>Generate pairing code</strong>. Enter the 8-character code here. The phone must be on
            the same local Wi-Fi as the shop PC.
          </p>
          <form onSubmit={submitPair} className="mobile-pair-form" data-testid="mobile-pair-form">
            <label htmlFor="mobile-pair-code">Pairing code</label>
            <input
              id="mobile-pair-code"
              name="pairCode"
              data-testid="mobile-pair-code"
              value={pairCode}
              onChange={(event) => setPairCode(event.target.value.toUpperCase())}
              placeholder="ABCD2345"
              autoCapitalize="characters"
              autoComplete="one-time-code"
              inputMode="text"
              maxLength={12}
              required
            />
            <label htmlFor="mobile-pair-label">Name this phone</label>
            <input
              id="mobile-pair-label"
              name="pairLabel"
              data-testid="mobile-pair-label"
              value={pairLabel}
              onChange={(event) => setPairLabel(event.target.value)}
              placeholder="Owner phone"
              maxLength={60}
            />
            {pairError && (
              <div className="mobile-alert mobile-alert-error" role="alert" data-testid="mobile-pair-error">
                <strong>Could not pair ({pairError.code})</strong>
                <span>{pairError.message}</span>
              </div>
            )}
            <button type="submit" className="mobile-btn mobile-btn-primary" disabled={pairBusy || pairCode.trim().length < 6} data-testid="mobile-pair-submit">
              {pairBusy ? 'Pairing…' : 'Pair & view snapshot'}
            </button>
          </form>
          <p className="mobile-fineprint">
            Codes are single-use and expire after 5 minutes. The phone receives a read-only token for 12 hours; the owner can revoke it at any time. No internet or cloud account is needed. Writes
            (billing, payments, stock) stay on the shop PC.
          </p>
        </div>
      </div>
    )
  }

  if (screen === 'unavailable') {
    return (
      <div className="mobile-owner" data-testid="mobile-page">
        <div className="mobile-brand">
          <span className="mobile-brand-mark">+</span>
          <div>
            <strong>Pharmacy POC</strong>
            <span>Owner mobile reports</span>
          </div>
        </div>
        <div className="mobile-card mobile-center-card" data-testid="mobile-unavailable">
          <span className="mobile-badge mobile-badge-offline"><Icon name="wifiOff" size={15} /> Unavailable offline</span>
          <h1>No saved snapshot on this phone</h1>
          <p>{errorText || 'The shop PC could not be reached and this phone has not saved a snapshot yet.'}</p>
          <p className="mobile-fineprint">No numbers are shown because no current data could be confirmed. Connect to the shop PC’s local Wi-Fi and try again.</p>
          <button type="button" className="mobile-btn mobile-btn-primary" onClick={() => void refresh({ silent: false })} disabled={busy} data-testid="mobile-retry">
            {busy ? 'Trying…' : 'Try again'}
          </button>
        </div>
      </div>
    )
  }

  if (screen === 'access' || screen === 'error') {
    const ended = screen === 'access'
    return (
      <div className="mobile-owner" data-testid="mobile-page">
        <div className="mobile-brand">
          <span className="mobile-brand-mark">+</span>
          <div>
            <strong>Pharmacy POC</strong>
            <span>Owner mobile reports</span>
          </div>
        </div>
        <div className="mobile-card mobile-center-card" data-testid="mobile-access-ended">
          <span className="mobile-badge mobile-badge-offline"><Icon name="lock" size={15} /> {ended ? 'Access ended' : 'Snapshot unavailable'}</span>
          <h1>{ended ? 'Mobile access is not available' : 'Could not load the snapshot'}</h1>
          <p>{accessError?.message ?? errorText ?? 'This phone cannot read the owner snapshot right now.'}</p>
          {accessError?.code && <p className="mobile-code-note">Code: {accessError.code}</p>}
          <p className="mobile-fineprint">
            {ended
              ? 'For your protection the saved snapshot on this phone was cleared. Ask the owner to generate a new pairing code on the shop PC (Settings → Mobile reports).'
              : 'Try again. If the problem continues, the owner can check the shop PC and pairing settings.'}
          </p>
          <div className="mobile-btn-row">
            {ended && (
              <button
                type="button"
                className="mobile-btn mobile-btn-primary"
                onClick={() => {
                  setAccessError(null)
                  setPairError(null)
                  setScreen('pair')
                }}
                data-testid="mobile-pair-again"
              >
                Pair again
              </button>
            )}
            <button type="button" className="mobile-btn mobile-btn-secondary" onClick={() => void refresh({ silent: false })} disabled={busy} data-testid="mobile-retry">
              {busy ? 'Trying…' : 'Try again'}
            </button>
          </div>
        </div>
      </div>
    )
  }

  if (!snapshot) return null

  const offline = connection === 'offline'
  const stale = offline || isStale
  const statusPill = offline ? { label: 'Stale · offline', cls: 'mobile-pill-offline' } : errorText ? { label: 'Refresh failed', cls: 'mobile-pill-offline' } : isStale ? { label: 'Stale', cls: 'mobile-pill-offline' } : { label: 'Live snapshot', cls: 'mobile-pill-live' }
  const b = snapshot.sync.backup
  const u = snapshot.sync.update
  const backupTone = b.lastFailureAt && (!b.lastSuccessAt || b.lastFailureAt > b.lastSuccessAt) ? 'bad' : b.lastSuccessAt ? 'good' : 'warn'
  const accessMode = snapshot.access.mode === 'mobile-token' ? `Paired phone${snapshot.access.tokenLabel ? ` · ${snapshot.access.tokenLabel}` : ''}` : 'Owner session on this device'

  return (
    <div className="mobile-owner" data-testid="mobile-page">
      <header className="mobile-top">
        <div className="mobile-brand">
          <span className="mobile-brand-mark">+</span>
          <div>
            <strong>{snapshot.store.name ?? 'Pharmacy POC'}</strong>
            <span>Owner mobile reports · read only</span>
          </div>
        </div>
        <span className={`mobile-status-pill ${statusPill.cls}`} data-testid="mobile-status-pill">
          {offline ? <Icon name="wifiOff" size={13} /> : <Icon name="shield" size={13} />} {statusPill.label}
        </span>
      </header>

      <main className="mobile-main">
        {offline && (
          <div className="mobile-alert mobile-alert-stale" role="status" data-testid="mobile-stale-banner">
            <strong>Offline — showing the last saved snapshot, which may be stale.</strong>
            <span>
              Last successful sync {stored?.lastSyncedAt ? formatDateTime(stored.lastSyncedAt) : '—'} ({ageLabel(stored?.lastSyncedAt, nowTick)}). The shop PC could not be reached just now, so these numbers
              are not live and should not be treated as current. They will refresh when you reconnect.
            </span>
          </div>
        )}
        {!offline && isStale && (
          <div className="mobile-alert mobile-alert-stale" role="status" data-testid="mobile-stale-banner">
            <strong>This snapshot is stale.</strong>
            <span>It was last refreshed {ageLabel(stored?.lastSyncedAt, nowTick)}. Tap Refresh to confirm today’s numbers.</span>
          </div>
        )}
        {!offline && errorText && (
          <div className="mobile-alert mobile-alert-stale" role="status" data-testid="mobile-stale-banner">
            <strong>Refresh failed — showing the last saved snapshot.</strong>
            <span>{errorText}</span>
          </div>
        )}

        <section className="mobile-sync-strip" data-testid="mobile-sync-status">
          <div>
            <span className="mobile-label">Last successful sync</span>
            <strong>{stored?.lastSyncedAt ? formatDateTime(stored.lastSyncedAt) : '—'}</strong>
            <span className="mobile-fineprint">Snapshot generated {clockTime(snapshot.generatedAt)} on the shop PC · as of {snapshot.asOf}</span>
          </div>
          <button type="button" className="mobile-btn mobile-btn-primary mobile-refresh-btn" onClick={() => void refresh({ silent: false })} disabled={busy} data-testid="mobile-refresh">
            {busy ? 'Refreshing…' : offline ? 'Reconnect & refresh' : 'Refresh'}
          </button>
        </section>

        <section className="mobile-date-row">
          <label htmlFor="mobile-date">Snapshot date</label>
          <input id="mobile-date" type="date" value={date || snapshot.businessDate} max={snapshot.businessDate} onChange={(event) => changeDate(event.target.value)} data-testid="mobile-date" />
          <span className="mobile-fineprint">Business date {snapshot.businessDate} · totals are for the selected date; dues and stock are as-of that date.</span>
        </section>

        <section className="mobile-kpis" data-testid="mobile-snapshot">
          <div className="mobile-kpi mobile-kpi-hero">
            <span className="mobile-label">Sales today</span>
            <strong data-testid="mobile-sales-total">{formatInr(snapshot.sales.totalPaise)}</strong>
            <span>{snapshot.sales.count} bill{snapshot.sales.count === 1 ? '' : 's'} · gross {formatInr(snapshot.sales.grossPaise)}</span>
          </div>
          <div className="mobile-kpi">
            <span className="mobile-label">Collections</span>
            <strong>{formatInr(snapshot.collections.totalPaise)}</strong>
            <span>incl. customer payments {formatInr(snapshot.collections.customerPaymentsPaise)} · pending digital excluded</span>
          </div>
          <div className="mobile-kpi">
            <span className="mobile-label">Outstanding dues</span>
            <strong>{formatInr(snapshot.dues.customerTotalPaise + snapshot.dues.supplierTotalPaise)}</strong>
            <span>customers {formatInr(snapshot.dues.customerTotalPaise)} · suppliers {formatInr(snapshot.dues.supplierTotalPaise)}</span>
          </div>
          <div className="mobile-kpi">
            <span className="mobile-label">Saleable stock</span>
            <strong>{formatInr(snapshot.stock.saleableValuePaise)}</strong>
            <span>{formatQty(snapshot.stock.saleableQtyBase)} base units · {snapshot.stock.lots} lots · {snapshot.stock.skuCount} SKUs</span>
          </div>
          <div className="mobile-kpi">
            <span className="mobile-label">Pending acknowledgements</span>
            <strong data-testid="mobile-pending-acks">{snapshot.pending.varianceAcknowledgements}</strong>
            <span>owner variance sign-offs{pendingDigitalText(snapshot)}</span>
          </div>
        </section>

        <section className="mobile-card">
          <h2>Sales &amp; collections</h2>
          <dl className="mobile-dl">
            <div><dt>Bills posted</dt><dd>{snapshot.sales.count}</dd></div>
            <div><dt>Gross sales</dt><dd>{formatInr(snapshot.sales.grossPaise)}</dd></div>
            <div><dt>Discounts</dt><dd>{formatInr(snapshot.sales.discountPaise)}</dd></div>
            <div><dt>Taxable value</dt><dd>{formatInr(snapshot.sales.taxablePaise)}</dd></div>
            <div><dt>Tax</dt><dd>{formatInr(snapshot.sales.taxPaise)}</dd></div>
            <div><dt>Invoice total</dt><dd><strong>{formatInr(snapshot.sales.totalPaise)}</strong></dd></div>
            <div><dt>Collections</dt><dd>{formatInr(snapshot.collections.totalPaise)}</dd></div>
            <div><dt>Customer payments</dt><dd>{formatInr(snapshot.collections.customerPaymentsPaise)} ({snapshot.collections.customerPaymentCount})</dd></div>
            <div><dt>Pending digital (not settled)</dt><dd>{snapshot.pending.pendingDigitalCount} · {formatInr(snapshot.pending.pendingDigitalPaise)}</dd></div>
          </dl>
          <p className="mobile-fineprint">Credit tenders, pending digital and supplier payments are not counted as collections. Same calculation as the desktop dashboard.</p>
        </section>

        <section className="mobile-card">
          <h2>Dues, stock &amp; action queues</h2>
          <dl className="mobile-dl">
            <div><dt>Customer dues (as of {snapshot.dues.asOf})</dt><dd>{formatInr(snapshot.dues.customerTotalPaise)} · {snapshot.dues.customer.partiesWithDues} parties</dd></div>
            <div><dt>Supplier dues (as of {snapshot.dues.asOf})</dt><dd>{formatInr(snapshot.dues.supplierTotalPaise)} · {snapshot.dues.supplier.partiesWithDues} parties</dd></div>
            <div><dt>Total stock on hand</dt><dd>{formatQty(snapshot.stock.totalQtyBase)} base units · {formatInr(snapshot.stock.totalCostValuePaise)} at cost</dd></div>
            <div><dt>Quarantined stock</dt><dd>{formatQty(snapshot.stock.quarantinedQtyBase)} base units · {formatInr(snapshot.stock.quarantinedValuePaise)}</dd></div>
            <div><dt>Variance acknowledgements pending</dt><dd><strong>{snapshot.pending.varianceAcknowledgements}</strong></dd></div>
            <div><dt>Open shortages / open claims</dt><dd>{snapshot.pending.openShortages} / {snapshot.pending.openClaims}</dd></div>
            <div><dt>Expired lots / expiring in 30 days</dt><dd>{snapshot.pending.expiredLots} / {snapshot.pending.expiringWithin30Lots}</dd></div>
            <div><dt>Cash shift</dt><dd>{snapshot.pending.openShift.open ? `Open${snapshot.pending.openShift.openedAt ? ` since ${clockTime(snapshot.pending.openShift.openedAt)}` : ''}` : 'No open shift'}</dd></div>
          </dl>
          <p className="mobile-fineprint">Queues are current values (not date-filtered); stock and dues are as-of {snapshot.asOf}. This view never acknowledges, releases or changes anything.</p>
        </section>

        <section className="mobile-card" data-testid="mobile-sync-card">
          <h2>Backup, update &amp; freshness</h2>
          <dl className="mobile-dl">
            <div>
              <dt>Last successful backup</dt>
              <dd>
                {b.lastSuccessAt ? (
                  <>
                    {formatDateTime(b.lastSuccessAt)} <span className="mobile-tag mobile-tag-good">verified</span>
                    <div className="mobile-fineprint">{b.lastSuccessKind ?? 'backup'} · {ageLabel(b.lastSuccessAt, nowTick)}</div>
                  </>
                ) : (
                  <span className="mobile-tag mobile-tag-warn">No verified backup yet</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Last backup failure</dt>
              <dd>{b.lastFailureAt ? <>{formatDateTime(b.lastFailureAt)} <span className="mobile-tag mobile-tag-bad">{b.lastFailureCode ?? 'failed'}</span></> : <span className="mobile-muted-inline">None recorded</span>}</dd>
            </div>
            <div>
              <dt>Last applied update</dt>
              <dd>
                {u.lastAppliedPackage ? (
                  <>
                    {u.lastAppliedPackage.packageId} v{u.lastAppliedPackage.packageVersion} <span className="mobile-tag mobile-tag-good">applied</span>
                    <div className="mobile-fineprint">{u.lastAppliedAt ? formatDateTime(u.lastAppliedAt) : ''} · schema → v{u.lastAppliedPackage.toSchemaVersion}</div>
                  </>
                ) : (
                  <span className="mobile-muted-inline">No offline update applied</span>
                )}
              </dd>
            </div>
            <div><dt>App / database schema</dt><dd>App {u.appVersion} · schema v{u.schemaVersion}</dd></div>
            <div><dt>Data through (latest local record)</dt><dd>{snapshot.sync.dataThrough ? clockTime(snapshot.sync.dataThrough) : '—'}</dd></div>
            <div><dt>Backup configured</dt><dd>{b.configured ? (b.ok ? <span className="mobile-tag mobile-tag-good">Ready</span> : <span className="mobile-tag mobile-tag-warn">Needs attention</span>) : <span className="mobile-tag mobile-tag-warn">Not configured</span>}</dd></div>
            {b.pendingRestore && <div><dt>Restore pending</dt><dd><span className="mobile-tag mobile-tag-warn">Staged — restart the shop PC</span></dd></div>}
            {u.pendingUpdate && <div><dt>Update pending</dt><dd><span className="mobile-tag mobile-tag-warn">{u.pendingUpdate.packageId} v{u.pendingUpdate.packageVersion} — restart to reconcile</span></dd></div>}
            {u.activeJob && <div><dt>Update in progress</dt><dd>{u.activeJob.packageId} v{u.activeJob.packageVersion} · {u.activeJob.status}</dd></div>}
          </dl>
          {b.warnings.length > 0 && (
            <div className="mobile-warnings">
              {b.warnings.slice(0, 4).map((warning) => (
                <span key={warning.code} className={`mobile-warning ${warning.severity === 'error' ? 'mobile-warning-error' : ''}`}>
                  <Icon name="alert" size={13} /> {warning.message}
                </span>
              ))}
            </div>
          )}
          <p className="mobile-fineprint">
            This is the same sync evidence as the desktop: encrypted backup status from SYS-14, signed offline update status from SYS-15, and the local records timestamp. “Last successful sync” is when this
            phone last fetched a snapshot.
          </p>
        </section>

        <p className="mobile-readonly-note">
          <Icon name="lock" size={14} /> Read-only owner snapshot · {accessMode}{snapshot.access.expiresAt ? ` · access expires ${formatDateTime(snapshot.access.expiresAt)}` : ''}. {snapshot.readOnlyNotice}
        </p>

        <div className="mobile-btn-row mobile-footer-actions">
          <button type="button" className="mobile-btn mobile-btn-secondary" onClick={() => void forget()} disabled={busy} data-testid="mobile-forget">
            {token ? 'Forget this device & clear cache' : 'Clear cached snapshot'}
          </button>
          <a className="mobile-btn mobile-btn-secondary" href="/login" data-testid="mobile-desktop-link">
            Owner sign-in on this PC
          </a>
        </div>
        <p className="mobile-fineprint mobile-limits">
          Limits: no cloud sync, no push notifications and no writes. Connect only on a trusted local Wi-Fi (plain HTTP on the shop LAN). The saved copy lives in this browser’s local storage and is readable
          by anyone with the unlocked phone; use the phone’s lock/PIN, revoke the device on the shop PC if lost, or tap “Forget this device” to clear it. For a fresh reload with the shop PC switched off, the
          app shell itself must be reachable — the cached snapshot covers a dropped connection while the page stays open. Backup/update “last success” is as reported by the shop PC; a phone that is offline
          only sees the last snapshot it saved.
        </p>
      </main>
    </div>
  )
}

function pendingDigitalText(snapshot: Snapshot): string {
  if (snapshot.pending.pendingDigitalCount > 0) return ` · ${snapshot.pending.pendingDigitalCount} pending digital (${formatInr(snapshot.pending.pendingDigitalPaise)})`
  return ''
}
