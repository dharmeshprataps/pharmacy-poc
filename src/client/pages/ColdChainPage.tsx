import { useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import { api, errorMessage, formatBusinessDate, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import { ErrorPanel, formatNumber, LoadingPanel, OpsEmpty, ReadOnlyNote, SelectField, TextAreaField, useApi } from '../components/Ops'

interface SummaryResponse {
  businessDate: string
  pendingExcursions: number
  resolvedExcursions: number
  locations: number
  activeLocations: number
  logsToday: number
  latestLog: TemperatureLogView | null
  quarantineQtyBase: number
}

interface LocationView {
  id: string
  code: string
  name: string
  storageClass: string
  minTempMilliC: number
  maxTempMilliC: number
  rack: string | null
  active: boolean
  notes: string | null
  affectedLotCount: number
  affectedQtyBase: number
}

interface LocationListResponse {
  items: LocationView[]
  total: number
}

interface TemperatureLogView {
  id: string
  locationId: string
  locationCode: string
  locationName: string
  observedAt: string
  recordedAt: string
  tempMilliC: number
  minTempMilliC: number
  maxTempMilliC: number
  inRange: boolean
  source: 'manual' | 'sensor_import'
  sensorId: string
  operatorName: string | null
  notes: string | null
  status: 'recorded' | 'superseded'
  correctsLogId: string | null
  correctionReason: string | null
  supersededByLogId: string | null
  externalRef: string | null
  excursionId: string | null
  excursionStatus: 'pending_review' | 'resolved' | null
}

interface LogListResponse {
  items: TemperatureLogView[]
  total: number
}

interface ExcursionLotView {
  id: string
  lotId: string
  productName: string
  skuCode: string
  batchNo: string
  expiryDate: string
  rackDisplay: string
  baseUnitLabel: string
  qtyBase: number
  saleableQtyBase: number
  reservedQtyBase: number
  disposition: 'pending' | 'released_saleable' | 'disposed' | 'supplier_return'
  dispositionReason: string | null
  dispositionByName: string | null
  dispositionAt: string | null
  balances: Record<string, number>
}

interface ExcursionEventView {
  id: string
  type: string
  disposition: string | null
  qtyBase: number
  lotId: string | null
  reason: string | null
  actorName: string | null
  createdAt: string
}

interface ExcursionView {
  id: string
  locationId: string
  locationCode: string
  locationName: string
  storageClass: string
  logId: string
  status: 'pending_review' | 'resolved'
  observedAt: string
  tempMilliC: number
  minTempMilliC: number
  maxTempMilliC: number
  deviationMilliC: number
  reviewOwnerUserId: string | null
  reviewOwnerName: string | null
  resolutionDisposition: string | null
  resolutionReason: string | null
  resolvedByName: string | null
  resolvedAt: string | null
  createdAt: string
  affectedLotCount: number
  affectedQtyBase: number
  pendingLotCount: number
  pendingQtyBase: number
  lots: ExcursionLotView[]
  events?: ExcursionEventView[]
}

interface ExcursionListResponse {
  items: ExcursionView[]
  total: number
}

interface Reviewer {
  id: string
  username: string
  displayName: string
  roles: string[]
}

interface LotOption {
  id: string
  batchNo: string
  expiryDate: string
  rackDisplay: string
  saleableBase: number
  product: { name: string; skuCode: string; baseUnitLabel: string }
}

interface LotListResponse {
  items: LotOption[]
  total: number
}

const STORAGE_CLASSES = [
  { value: 'cold', label: 'Cold (fridge / cold room)' },
  { value: 'room', label: 'Room temperature' },
  { value: 'controlled', label: 'Controlled' },
  { value: 'freezer', label: 'Freezer' },
]

const DISPOSITION_LABELS: Record<string, string> = {
  pending: 'Pending review',
  released_saleable: 'Released to saleable',
  disposed: 'Disposed',
  supplier_return: 'Supplier return (still quarantined)',
}

const RESOLUTION_LABELS: Record<string, string> = {
  released_saleable: 'Released to saleable',
  disposed: 'Disposed',
  supplier_return: 'Supplier return',
  mixed: 'Mixed dispositions',
  no_affected_lots: 'No affected lots',
}

const EVENT_LABELS: Record<string, string> = {
  detected: 'Excursion detected',
  lot_quarantined: 'Lot quarantined',
  assigned: 'Action owner set',
  note: 'Review note',
  lot_disposition: 'Lot disposition',
  resolved: 'Review resolved',
  log_corrected: 'Reading corrected',
  reservation_quarantined: 'Reserved hold quarantined',
}

const SOURCE_LABELS: Record<string, string> = {
  manual: 'Manual',
  sensor_import: 'Sensor import',
}

function tempText(milli: number): string {
  return `${(milli / 1000).toFixed(1)}°C`
}

function dateTimeText(iso: string): string {
  return new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function localDateTimeInput(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function toMilli(value: string): number | null {
  const n = Number(value)
  if (value.trim() === '' || !Number.isFinite(n)) return null
  return Math.round(n * 1000)
}

// ---------------------------------------------------------------------------
// Excursion review card
// ---------------------------------------------------------------------------

function ExcursionCard({
  excursion,
  canReview,
  reviewers,
  onChanged,
}: {
  excursion: ExcursionView
  canReview: boolean
  reviewers: Reviewer[]
  onChanged: () => void
}) {
  const [reason, setReason] = useState('')
  const [resolveAs, setResolveAs] = useState('released_saleable')
  const [ownerId, setOwnerId] = useState(excursion.reviewOwnerUserId ?? '')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')

  const isPending = excursion.status === 'pending_review'
  const pendingLots = excursion.lots.filter((lot) => lot.disposition === 'pending')

  async function run(key: string, action: () => Promise<string>) {
    if (busy) return
    setBusy(key)
    setError('')
    setMessage('')
    try {
      const text = await action()
      setMessage(text)
      onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy(null)
    }
  }

  function requireReason(): string | null {
    if (!reason.trim()) {
      setError('Enter a review reason before recording a disposition or resolving the excursion.')
      return null
    }
    return reason.trim()
  }

  async function dispositionLot(lot: ExcursionLotView, disposition: 'released_saleable' | 'disposed' | 'supplier_return') {
    if (busy) return
    setError('')
    setMessage('')
    const text = requireReason()
    if (!text) return
    await run(`lot-${lot.lotId}-${disposition}`, async () => {
      await api(`/temperature-excursions/${excursion.id}/lots/${lot.lotId}/disposition`, {
        method: 'POST',
        body: { disposition, reason: text },
      })
      return `${lot.productName} batch ${lot.batchNo}: ${DISPOSITION_LABELS[disposition].toLowerCase()}.`
    })
  }

  async function resolveReview() {
    if (busy) return
    setError('')
    setMessage('')
    const text = requireReason()
    if (!text) return
    await run('resolve', async () => {
      await api(`/temperature-excursions/${excursion.id}/resolve`, {
        method: 'POST',
        body: pendingLots.length > 0 ? { disposition: resolveAs, reason: text } : { reason: text },
      })
      setReason('')
      return 'Review resolved and recorded in the excursion history.'
    })
  }

  async function assignOwner() {
    if (busy) return
    setError('')
    setMessage('')
    await run('owner', async () => {
      const updated = await api<ExcursionView>(`/temperature-excursions/${excursion.id}`, {
        method: 'PATCH',
        body: { ownerUserId: ownerId || null },
      })
      return updated.reviewOwnerName ? `Action owner set to ${updated.reviewOwnerName}.` : 'Action owner cleared.'
    })
  }

  async function addNote() {
    if (busy) return
    setError('')
    setMessage('')
    if (!note.trim()) {
      setError('Enter a note before adding it to the review history.')
      return
    }
    await run('note', async () => {
      await api(`/temperature-excursions/${excursion.id}`, { method: 'PATCH', body: { note: note.trim() } })
      setNote('')
      return 'Dated review note added.'
    })
  }

  return (
    <article className="panel cold-excursion-card" id={`excursion-${excursion.id}`} data-testid="excursion-card">
      <div className="cold-excursion-head">
        <div>
          <div className="cold-excursion-title">
            <StatusPill tone={isPending ? 'warn' : 'good'}>{isPending ? 'Pending pharmacist review' : 'Resolved'}</StatusPill>
            <strong>{excursion.locationCode} · {excursion.locationName}</strong>
            <span className="cell-muted">log {excursion.logId.slice(0, 8)}</span>
          </div>
          <p className="panel-sub">
            Reading <strong>{tempText(excursion.tempMilliC)}</strong> outside approved {tempText(excursion.minTempMilliC)}–{tempText(excursion.maxTempMilliC)} · deviation {tempText(excursion.deviationMilliC)} · observed {dateTimeText(excursion.observedAt)}
          </p>
        </div>
        <div className="cold-excursion-meta">
          <div><span className="cell-muted">Action owner</span><br />{excursion.reviewOwnerName ?? 'Unassigned'}</div>
          <div><span className="cell-muted">Quarantined by this event</span><br />{formatNumber(excursion.affectedQtyBase)} base units · {excursion.affectedLotCount} lot(s)</div>
          {!isPending && (
            <div><span className="cell-muted">Resolution</span><br />{excursion.resolutionDisposition ? RESOLUTION_LABELS[excursion.resolutionDisposition] ?? excursion.resolutionDisposition : '—'}</div>
          )}
        </div>
      </div>

      {error && <Alert tone="error" title="Review action was not recorded">{error}</Alert>}
      {message && <Alert tone="success" title="Review updated">{message}</Alert>}

      {excursion.lots.length === 0 ? (
        <p className="cell-muted">No saleable lots were affected when this excursion opened. The review record is still retained so a pharmacist can close it with a reason.</p>
      ) : (
        <>
          {isPending && canReview && (
            <div className="cold-review-reason">
              <Field
                label="Review reason (required for dispositions and resolution)"
                name={`reviewReason-${excursion.id}`}
                value={reason}
                onChange={setReason}
                placeholder="e.g. Fridge recovered; pharmacist assessed the lot as still within cold-chain limits"
                hint="Recorded against every lot disposition and the final review resolution."
              />
            </div>
          )}
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Medicine / batch</th>
                  <th>Expiry</th>
                  <th>Quarantined by event</th>
                  <th>Current stock states</th>
                  <th>Disposition</th>
                  {isPending && canReview && <th>Review action</th>}
                </tr>
              </thead>
              <tbody>
                {excursion.lots.map((lot) => {
                  const states = Object.entries(lot.balances).filter(([, qty]) => qty > 0)
                  return (
                    <tr key={lot.id}>
                      <td>
                        <strong>{lot.productName}</strong>
                        <div className="cell-muted">{lot.skuCode} · batch {lot.batchNo} · rack {lot.rackDisplay}</div>
                      </td>
                      <td>{lot.expiryDate}</td>
                      <td>
                        <strong>{formatNumber(lot.qtyBase)}</strong> {lot.baseUnitLabel}(s)
                        <div className="cell-muted">{formatNumber(lot.saleableQtyBase)} saleable + {formatNumber(lot.reservedQtyBase)} reserved at detection</div>
                      </td>
                      <td>
                        <div className="ops-state-list">
                          {states.length === 0 && <span className="cell-muted">No balance</span>}
                          {states.map(([state, qty]) => (
                            <span key={state} className={`ops-state-tag ops-state-${state}`}>{state} {formatNumber(qty)}</span>
                          ))}
                        </div>
                      </td>
                      <td>
                        <StatusPill tone={lot.disposition === 'pending' ? 'warn' : lot.disposition === 'released_saleable' ? 'good' : 'neutral'}>
                          {DISPOSITION_LABELS[lot.disposition] ?? lot.disposition}
                        </StatusPill>
                        {lot.dispositionReason && <div className="cell-muted">{lot.dispositionReason}</div>}
                        {lot.dispositionAt && <div className="cell-muted">{lot.dispositionByName ?? 'Reviewer'} · {dateTimeText(lot.dispositionAt)}</div>}
                      </td>
                      {isPending && canReview && (
                        <td>
                          {lot.disposition === 'pending' ? (
                            <div className="cold-lot-actions">
                              <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} data-testid={`release-${lot.lotId}`} onClick={() => dispositionLot(lot, 'released_saleable')}>
                                Release to saleable
                              </button>
                              <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null} data-testid={`dispose-${lot.lotId}`} onClick={() => dispositionLot(lot, 'disposed')}>
                                Dispose
                              </button>
                              <button type="button" className="btn btn-ghost btn-sm" disabled={busy !== null} data-testid={`supplier-return-${lot.lotId}`} onClick={() => dispositionLot(lot, 'supplier_return')}>
                                Supplier return
                              </button>
                            </div>
                          ) : (
                            <span className="cell-muted">Disposition recorded</span>
                          )}
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        </>
      )}

      {isPending && canReview && (
        <div className="cold-review-controls">
          <div className="cold-review-block">
            <h4>Close the review</h4>
            <p className="cell-muted">
              {pendingLots.length > 0
                ? `${pendingLots.length} lot(s) still await a disposition. Resolving here applies the chosen disposition to every pending lot with the review reason above. Releasing returns every quarantined unit (saleable-origin and reserved-origin) to saleable; suspended holds are not automatically restored.`
                : 'All lots are dispositioned. Close the review with the reason above to record the pharmacist’s final decision.'}
            </p>
            <div className="cold-review-inline">
              {pendingLots.length > 0 && (
                <SelectField
                  label="Resolve all pending lots as"
                  name={`resolveAs-${excursion.id}`}
                  value={resolveAs}
                  onChange={setResolveAs}
                  options={[
                    { value: 'released_saleable', label: 'Release to saleable' },
                    { value: 'disposed', label: 'Dispose' },
                    { value: 'supplier_return', label: 'Mark for supplier return (stays quarantined)' },
                  ]}
                />
              )}
              <button type="button" className="btn btn-primary" disabled={busy !== null || excursion.pendingLotCount === 0 && pendingLots.length > 0} data-testid="resolve-excursion" onClick={resolveReview}>
                {busy === 'resolve' ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="check" size={16} />}
                {pendingLots.length > 0 ? 'Resolve all pending lots' : 'Close review'}
              </button>
            </div>
          </div>
          <div className="cold-review-block">
            <h4>Action owner &amp; review note</h4>
            <div className="cold-review-inline">
              <SelectField
                label="Action owner (pharmacist or owner)"
                name={`owner-${excursion.id}`}
                value={ownerId}
                onChange={setOwnerId}
                options={[{ value: '', label: 'Unassigned' }, ...reviewers.map((reviewer) => ({ value: reviewer.id, label: reviewer.displayName }))]}
              />
              <button type="button" className="btn btn-secondary" disabled={busy !== null} data-testid="assign-owner" onClick={assignOwner}>
                {busy === 'owner' ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="user" size={16} />}
                Assign owner
              </button>
            </div>
            <div className="cold-review-inline cold-review-inline-end">
              <Field label="Add a dated note" name={`note-${excursion.id}`} value={note} onChange={setNote} placeholder="e.g. Called the supplier; replacement batch requested" />
              <button type="button" className="btn btn-ghost" disabled={busy !== null} data-testid="add-note" onClick={addNote}>
                {busy === 'note' ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="plus" size={16} />}
                Add note
              </button>
            </div>
          </div>
        </div>
      )}

      {!isPending && excursion.resolutionReason && (
        <div className="cold-resolution">
          <strong>Resolution:</strong> {RESOLUTION_LABELS[excursion.resolutionDisposition ?? ''] ?? excursion.resolutionDisposition} · {excursion.resolutionReason}
          <span className="cell-muted"> — {excursion.resolvedByName ?? 'Reviewer'}, {excursion.resolvedAt ? dateTimeText(excursion.resolvedAt) : '—'}</span>
        </div>
      )}

      <details className="cold-history" data-testid="review-history">
        <summary>Review &amp; disposition history ({excursion.events?.length ?? 0} events)</summary>
        <ol>
          {(excursion.events ?? []).map((event) => (
            <li key={event.id}>
              <strong>{EVENT_LABELS[event.type] ?? event.type}</strong>
              {event.disposition ? ` · ${DISPOSITION_LABELS[event.disposition] ?? RESOLUTION_LABELS[event.disposition] ?? event.disposition}` : ''}
              {event.qtyBase > 0 ? ` · ${formatNumber(event.qtyBase)} base units` : ''}
              <span className="cell-muted"> — {event.actorName ?? 'System'}, {dateTimeText(event.createdAt)}</span>
              {event.reason && <div className="cell-muted">{event.reason}</div>}
            </li>
          ))}
        </ol>
      </details>
    </article>
  )
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function ColdChainPage({ user }: { user: User }) {
  const canManage = user.permissions.includes('inventory.temperature.manage')
  const canReview = user.permissions.includes('inventory.temperature.review')

  const [notice, setNotice] = useState('')
  const [pageError, setPageError] = useState('')
  const [showLocationForm, setShowLocationForm] = useState(false)
  const [locationDraft, setLocationDraft] = useState({ code: '', name: '', storageClass: 'cold', minC: '2', maxC: '8', rack: '' })
  const [locationBusy, setLocationBusy] = useState(false)
  const [recordDraft, setRecordDraft] = useState(() => ({ locationId: '', observedAt: localDateTimeInput(new Date().toISOString()), tempC: '', sensorId: '', source: 'manual', notes: '' }))
  const [recordBusy, setRecordBusy] = useState(false)
  const [recordError, setRecordError] = useState('')
  const [logFilter, setLogFilter] = useState<'all' | 'recorded' | 'superseded' | 'excursion'>('all')
  const [correctLog, setCorrectLog] = useState<TemperatureLogView | null>(null)
  const [correctDraft, setCorrectDraft] = useState({ tempC: '', reason: '' })
  const [correctBusy, setCorrectBusy] = useState(false)
  const [correctError, setCorrectError] = useState('')
  const [assignDraft, setAssignDraft] = useState({ locationId: '', lotId: '' })
  const [assignBusy, setAssignBusy] = useState(false)

  const summary = useApi<SummaryResponse>('/cold-chain/summary')
  const locations = useApi<LocationListResponse>('/storage-locations?limit=100')
  const lots = useApi<LotListResponse>('/inventory/lots?limit=100&includeZero=false')
  const reviewers = useApi<{ items: Reviewer[] }>(canReview ? '/cold-chain/reviewers' : null)

  const logPath = useMemo(() => {
    if (logFilter === 'excursion') return '/temperature-logs?excursionOnly=true&limit=50'
    if (logFilter === 'recorded') return '/temperature-logs?status=recorded&limit=50'
    if (logFilter === 'superseded') return '/temperature-logs?status=superseded&limit=50'
    return '/temperature-logs?limit=50'
  }, [logFilter])
  const logs = useApi<LogListResponse>(logPath)
  const excursions = useApi<ExcursionListResponse>('/temperature-excursions?limit=50')

  const locationItems = locations.data?.items ?? []
  const activeLocations = locationItems.filter((loc) => loc.active)
  const logItems = logs.data?.items ?? []
  const excursionItems = excursions.data?.items ?? []
  const summaryData = summary.data
  const pendingExcursions = excursionItems.filter((item) => item.status === 'pending_review').length

  function reloadAll() {
    summary.reload()
    locations.reload()
    logs.reload()
    excursions.reload()
    lots.reload()
  }

  async function submitLocation(event: FormEvent) {
    event.preventDefault()
    setPageError('')
    setNotice('')
    const minMilli = toMilli(locationDraft.minC)
    const maxMilli = toMilli(locationDraft.maxC)
    if (!locationDraft.code.trim() || !locationDraft.name.trim()) {
      setPageError('Location code and name are required.')
      return
    }
    if (minMilli === null || maxMilli === null) {
      setPageError('Minimum and maximum temperature must be numeric °C values.')
      return
    }
    setLocationBusy(true)
    try {
      const created = await api<LocationView>('/storage-locations', {
        method: 'POST',
        body: {
          code: locationDraft.code.trim(),
          name: locationDraft.name.trim(),
          storageClass: locationDraft.storageClass,
          minTempMilliC: minMilli,
          maxTempMilliC: maxMilli,
          rack: locationDraft.rack.trim() || null,
        },
      })
      setNotice(`Storage location ${created.code} “${created.name}” configured with approved ${tempText(created.minTempMilliC)}–${tempText(created.maxTempMilliC)}.`)
      setLocationDraft({ code: '', name: '', storageClass: 'cold', minC: '2', maxC: '8', rack: '' })
      setShowLocationForm(false)
      locations.reload()
      summary.reload()
    } catch (error) {
      setPageError(errorMessage(error))
    } finally {
      setLocationBusy(false)
    }
  }

  async function toggleLocation(loc: LocationView) {
    setPageError('')
    setNotice('')
    try {
      await api(`/storage-locations/${loc.id}`, { method: 'PATCH', body: { active: !loc.active } })
      setNotice(loc.active ? `${loc.code} deactivated — new readings are blocked; existing reviews remain resolvable.` : `${loc.code} reactivated.`)
      locations.reload()
      summary.reload()
    } catch (error) {
      setPageError(errorMessage(error))
    }
  }

  async function submitRecord(event: FormEvent) {
    event.preventDefault()
    setRecordError('')
    setNotice('')
    const tempMilli = toMilli(recordDraft.tempC)
    if (!recordDraft.locationId) {
      setRecordError('Choose a storage location for this reading.')
      return
    }
    if (tempMilli === null) {
      setRecordError('Enter the observed temperature in °C (for example 5.2).')
      return
    }
    if (!recordDraft.sensorId.trim()) {
      setRecordError('Sensor / thermometer ID is required — every reading must identify the instrument it came from.')
      return
    }
    if (!recordDraft.observedAt || Number.isNaN(new Date(recordDraft.observedAt).getTime())) {
      setRecordError('Observed date-time is required.')
      return
    }
    setRecordBusy(true)
    try {
      const result = await api<{ log: TemperatureLogView; excursion: ExcursionView | null; duplicate: boolean }>('/temperature-logs', {
        method: 'POST',
        body: {
          locationId: recordDraft.locationId,
          observedAt: new Date(recordDraft.observedAt).toISOString(),
          tempMilliC: tempMilli,
          source: recordDraft.source,
          sensorId: recordDraft.sensorId.trim(),
          notes: recordDraft.notes.trim() || undefined,
        },
      })
      if (result.excursion) {
        setNotice(
          `Out-of-range reading ${tempText(result.log.tempMilliC)} recorded. Excursion ${result.excursion.id.slice(0, 8)} is pending pharmacist review; ${result.excursion.affectedLotCount} affected lot(s), ${formatNumber(result.excursion.affectedQtyBase)} base unit(s) quarantined.`,
        )
      } else {
        setNotice(`Reading ${tempText(result.log.tempMilliC)} at ${result.log.locationCode} is within the approved range ${tempText(result.log.minTempMilliC)}–${tempText(result.log.maxTempMilliC)}. No excursion was raised.`)
      }
      setRecordDraft((prev) => ({ ...prev, tempC: '', notes: '' }))
      reloadAll()
    } catch (error) {
      setRecordError(errorMessage(error))
    } finally {
      setRecordBusy(false)
    }
  }

  async function submitCorrection(event: FormEvent) {
    event.preventDefault()
    if (!correctLog) return
    setCorrectError('')
    setNotice('')
    const tempMilli = toMilli(correctDraft.tempC)
    if (tempMilli === null) {
      setCorrectError('Enter the corrected temperature in °C.')
      return
    }
    if (!correctDraft.reason.trim()) {
      setCorrectError('A correction reason is required; the original reading is retained as superseded.')
      return
    }
    setCorrectBusy(true)
    try {
      const result = await api<{ log: TemperatureLogView; supersedes: string; excursion: ExcursionView | null }>(`/temperature-logs/${correctLog.id}/correct`, {
        method: 'POST',
        body: { tempMilliC: tempMilli, reason: correctDraft.reason.trim() },
      })
      setNotice(
        `Reading ${tempText(correctLog.tempMilliC)} corrected to ${tempText(result.log.tempMilliC)}. The original is retained as superseded; correction reason recorded.${result.excursion ? ' The corrected reading is out of range and opened a new review.' : ' An existing excursion is not auto-released by a correction.'}`,
      )
      setCorrectLog(null)
      setCorrectDraft({ tempC: '', reason: '' })
      reloadAll()
    } catch (error) {
      setCorrectError(errorMessage(error))
    } finally {
      setCorrectBusy(false)
    }
  }

  async function assignLot(event: FormEvent) {
    event.preventDefault()
    setPageError('')
    setNotice('')
    if (!assignDraft.locationId || !assignDraft.lotId) {
      setPageError('Choose both a storage location and a lot to assign.')
      return
    }
    setAssignBusy(true)
    try {
      const result = await api<{ lotId: string; storageLocationId: string | null; locationCode: string | null; changed: boolean }>(`/inventory/lots/${assignDraft.lotId}/storage-location`, {
        method: 'PATCH',
        body: { storageLocationId: assignDraft.locationId },
      })
      const lot = lots.data?.items.find((item) => item.id === assignDraft.lotId)
      setNotice(result.changed ? `Lot ${lot ? `${lot.product.name} · ${lot.batchNo}` : result.lotId} assigned to ${result.locationCode ?? 'the storage location'}. Affected-lot previews now include it; no stock moved.` : 'Lot was already assigned to this storage location.')
      setAssignDraft((prev) => ({ ...prev, lotId: '' }))
      reloadAll()
    } catch (error) {
      setPageError(errorMessage(error))
    } finally {
      setAssignBusy(false)
    }
  }

  return (
    <div className="ops-page cold-page">
      <PageHeader
        eyebrow="INV-08 · Cold-chain safety"
        title="Cold chain & temperature"
        description="Log storage temperatures against configured limits, quarantine affected lots when a reading is out of range, and keep the pharmacist assessment, action owner, disposition and reason history."
        actions={<StatusPill tone={pendingExcursions > 0 ? 'warn' : 'good'}>{pendingExcursions > 0 ? `${pendingExcursions} excursion(s) pending review` : 'No pending review'}</StatusPill>}
      />

      {notice && <Alert tone="success" title="Cold-chain record updated" onDismiss={() => setNotice('')}>{notice}</Alert>}
      {pageError && <Alert tone="error" title="Cold-chain action was not completed" onDismiss={() => setPageError('')}>{pageError}</Alert>}
      {!canManage && <ReadOnlyNote>Your role can read cold-chain locations, logs and reviews. Recording readings and configuring locations requires the temperature-management permission (owner, pharmacist or stock clerk).</ReadOnlyNote>}
      {canManage && !canReview && <ReadOnlyNote>Readings can be logged and corrected by stock clerks, but only a pharmacist or owner can assess an excursion, assign its action owner, or release/dispose quarantined stock.</ReadOnlyNote>}

      <div className="stat-grid cold-stats">
        <article className="stat-card">
          <div className="stat-top"><span className="stat-icon"><Icon name="thermometer" size={20} /></span><span className="stat-indicator stat-neutral" /></div>
          <div className="stat-label">Storage locations</div>
          <div className="stat-value">{summaryData ? summaryData.activeLocations : '—'}</div>
          <div className="stat-detail">{summaryData ? `${summaryData.locations} configured · approved limits in force` : 'loading…'}</div>
        </article>
        <article className="stat-card">
          <div className="stat-top"><span className="stat-icon"><Icon name="alert" size={20} /></span><span className={`stat-indicator ${(summaryData?.pendingExcursions ?? 0) > 0 ? 'stat-warn' : 'stat-good'}`} /></div>
          <div className="stat-label">Excursions pending review</div>
          <div className="stat-value">{summaryData ? summaryData.pendingExcursions : '—'}</div>
          <div className="stat-detail">{summaryData ? `${summaryData.resolvedExcursions} resolved in history` : 'loading…'}</div>
        </article>
        <article className="stat-card">
          <div className="stat-top"><span className="stat-icon"><Icon name="inventory" size={20} /></span><span className={`stat-indicator ${(summaryData?.quarantineQtyBase ?? 0) > 0 ? 'stat-warn' : 'stat-neutral'}`} /></div>
          <div className="stat-label">Quarantined under review</div>
          <div className="stat-value">{summaryData ? formatNumber(summaryData.quarantineQtyBase) : '—'}</div>
          <div className="stat-detail">base units never saleable until a pharmacist disposes or releases them</div>
        </article>
        <article className="stat-card">
          <div className="stat-top"><span className="stat-icon"><Icon name="clock" size={20} /></span><span className="stat-indicator stat-good" /></div>
          <div className="stat-label">Readings today</div>
          <div className="stat-value">{summaryData ? formatNumber(summaryData.logsToday) : '—'}</div>
          <div className="stat-detail">{summaryData?.latestLog ? `latest ${tempText(summaryData.latestLog.tempMilliC)} at ${summaryData.latestLog.locationCode}` : summaryData ? `business date ${formatBusinessDate(summaryData.businessDate)}` : 'loading…'}</div>
        </article>
      </div>

      {canManage && (
        <section className="panel ops-panel" data-testid="record-reading-panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Temperature log</span>
              <h3>Record a reading</h3>
            </div>
            <span className="panel-count">{summaryData ? `business date ${formatBusinessDate(summaryData.businessDate)}` : ''}</span>
          </div>
          <p className="panel-sub">Every reading is stamped with the operator from your session, the observed time, the sensor/thermometer ID and the approved range in force now. A reading outside the range immediately quarantines affected saleable <strong>and reserved</strong> stock (suspending any active holds) and opens a pharmacist review.</p>
          {recordError && <Alert tone="error" title="Reading was not recorded">{recordError}</Alert>}
          <form className="inline-create-form" onSubmit={submitRecord} noValidate>
            <div className="form-grid">
              <SelectField
                label="Storage location"
                name="readingLocation"
                value={recordDraft.locationId}
                onChange={(value) => setRecordDraft((prev) => ({ ...prev, locationId: value }))}
                options={[{ value: '', label: 'Choose a location…' }, ...activeLocations.map((loc) => ({ value: loc.id, label: `${loc.code} · ${loc.name} (${tempText(loc.minTempMilliC)}–${tempText(loc.maxTempMilliC)})` }))]}
                required
                hint={activeLocations.length === 0 ? 'Configure an active storage location first.' : undefined}
              />
              <Field
                label="Observed at"
                name="readingObservedAt"
                type="datetime-local"
                value={recordDraft.observedAt}
                onChange={(value) => setRecordDraft((prev) => ({ ...prev, observedAt: value }))}
                required
                hint="Time the reading was taken (not the time it was typed)."
              />
              <Field
                label="Temperature (°C)"
                name="readingTempC"
                value={recordDraft.tempC}
                onChange={(value) => setRecordDraft((prev) => ({ ...prev, tempC: value }))}
                inputMode="decimal"
                placeholder="e.g. 5.2"
                required
                hint="One decimal precision; stored exactly in milli-degrees."
              />
              <Field
                label="Sensor / thermometer ID"
                name="readingSensorId"
                value={recordDraft.sensorId}
                onChange={(value) => setRecordDraft((prev) => ({ ...prev, sensorId: value }))}
                placeholder="e.g. FRIDGE-01-THERMO"
                required
                hint="Required for every reading — a log without instrument metadata is rejected."
              />
              <SelectField
                label="Source"
                name="readingSource"
                value={recordDraft.source}
                onChange={(value) => setRecordDraft((prev) => ({ ...prev, source: value }))}
                options={[{ value: 'manual', label: 'Manual reading' }, { value: 'sensor_import', label: 'Sensor / logger entry' }]}
                hint="Bulk data-logger files can use POST /api/temperature-logs/import."
              />
              <Field
                label="Notes (optional)"
                name="readingNotes"
                value={recordDraft.notes}
                onChange={(value) => setRecordDraft((prev) => ({ ...prev, notes: value }))}
                placeholder="e.g. Morning round; door seal checked"
              />
            </div>
            <div className="form-actions">
              <button type="submit" className="btn btn-primary" disabled={recordBusy} data-testid="record-reading-submit">
                {recordBusy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="thermometer" size={16} />}
                {recordBusy ? 'Recording reading…' : 'Record reading'}
              </button>
            </div>
          </form>
        </section>
      )}

      <section className="panel ops-panel" data-testid="storage-locations-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Cold-storage locations</span>
            <h3>Configured locations &amp; approved limits</h3>
          </div>
          {canManage && (
            <button type="button" className="btn btn-primary" onClick={() => setShowLocationForm((open) => !open)}>
              <Icon name={showLocationForm ? 'close' : 'plus'} size={16} />
              {showLocationForm ? 'Close form' : 'Add storage location'}
            </button>
          )}
        </div>
        <p className="panel-sub">Affected lots are those explicitly assigned to the location, or — when no explicit assignment exists — lots whose effective product storage class matches the location class. Affected stock includes <strong>saleable and reserved</strong> units: an excursion quarantines both and suspends active holds. Limits are snapshotted on every reading, so changing a range never rewrites old logs.</p>

        {showLocationForm && canManage && (
          <form className="inline-create-form" onSubmit={submitLocation} noValidate data-testid="location-form">
            <div className="form-grid">
              <Field label="Location code" name="locationCode" value={locationDraft.code} onChange={(value) => setLocationDraft((prev) => ({ ...prev, code: value }))} placeholder="e.g. COLD-01" required hint="2–20 characters, uppercase letters/digits/-/_." />
              <Field label="Location name" name="locationName" value={locationDraft.name} onChange={(value) => setLocationDraft((prev) => ({ ...prev, name: value }))} placeholder="e.g. Vaccine fridge" required />
              <SelectField label="Storage class" name="locationClass" value={locationDraft.storageClass} onChange={(value) => setLocationDraft((prev) => ({ ...prev, storageClass: value }))} options={STORAGE_CLASSES} required hint="Matches the product rule storage class for automatic affected-lot selection." />
              <Field label="Minimum approved temp (°C)" name="locationMinC" value={locationDraft.minC} onChange={(value) => setLocationDraft((prev) => ({ ...prev, minC: value }))} inputMode="decimal" required placeholder="2" />
              <Field label="Maximum approved temp (°C)" name="locationMaxC" value={locationDraft.maxC} onChange={(value) => setLocationDraft((prev) => ({ ...prev, maxC: value }))} inputMode="decimal" required placeholder="8" />
              <Field label="Rack (optional)" name="locationRack" value={locationDraft.rack} onChange={(value) => setLocationDraft((prev) => ({ ...prev, rack: value }))} placeholder="e.g. C-01" />
            </div>
            <div className="form-actions">
              <button type="button" className="btn btn-ghost" onClick={() => setShowLocationForm(false)} disabled={locationBusy}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={locationBusy} data-testid="location-submit">
                {locationBusy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="plus" size={16} />}
                {locationBusy ? 'Saving location…' : 'Save location'}
              </button>
            </div>
          </form>
        )}

        {locations.error && !locations.data && <ErrorPanel message={locations.error} onRetry={locations.reload} />}
        {locations.loading && !locations.data && <LoadingPanel label="Loading storage locations…" />}
        {locations.data && locationItems.length === 0 && (
          <OpsEmpty icon="thermometer" title="No storage locations configured yet">
            Add a cold-storage location with its approved temperature limits to start logging readings. {canManage ? 'Use “Add storage location” above.' : 'Ask the owner, pharmacist or stock clerk to configure one.'}
          </OpsEmpty>
        )}
        {locationItems.length > 0 && (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Location</th>
                  <th>Storage class</th>
                  <th>Approved range</th>
                  <th>Rack</th>
                  <th>Affected stock (saleable + reserved)</th>
                  <th>Status</th>
                  {canManage && <th>Manage</th>}
                </tr>
              </thead>
              <tbody>
                {locationItems.map((loc) => (
                  <tr key={loc.id}>
                    <td><strong>{loc.code}</strong><div className="cell-muted">{loc.name}</div></td>
                    <td>{loc.storageClass}</td>
                    <td><strong>{tempText(loc.minTempMilliC)} – {tempText(loc.maxTempMilliC)}</strong></td>
                    <td>{loc.rack ?? '—'}</td>
                    <td>{loc.affectedLotCount} lot(s) · {formatNumber(loc.affectedQtyBase)} base units<div className="cell-muted">all saleable + reserved units would be quarantined</div></td>
                    <td><StatusPill tone={loc.active ? 'good' : 'neutral'}>{loc.active ? 'Active' : 'Inactive'}</StatusPill></td>
                    {canManage && (
                      <td>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => toggleLocation(loc)}>
                          {loc.active ? 'Deactivate' : 'Reactivate'}
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {canManage && (
          <form className="cold-assign-form" onSubmit={assignLot} noValidate>
            <h4>Assign a lot to a storage location</h4>
            <p className="cell-muted">Explicit assignment links the lot to one location even if its product storage class is different; no stock movement occurs. Lots with no explicit assignment fall back to the product storage class.</p>
            <div className="form-grid form-grid-three">
              <SelectField
                label="Storage location"
                name="assignLocation"
                value={assignDraft.locationId}
                onChange={(value) => setAssignDraft((prev) => ({ ...prev, locationId: value }))}
                options={[{ value: '', label: 'Choose a location…' }, ...activeLocations.map((loc) => ({ value: loc.id, label: `${loc.code} · ${loc.name}` }))]}
              />
              <SelectField
                label="Lot"
                name="assignLot"
                value={assignDraft.lotId}
                onChange={(value) => setAssignDraft((prev) => ({ ...prev, lotId: value }))}
                options={[
                  { value: '', label: lots.data ? 'Choose a lot…' : 'Loading lots…' },
                  ...(lots.data?.items ?? []).map((lot) => ({
                    value: lot.id,
                    label: `${lot.product.name} · ${lot.batchNo} · expires ${lot.expiryDate} · saleable ${lot.saleableBase}`,
                  })),
                ]}
                hint="Only lots with stock are listed (first 100)."
              />
              <div className="cold-assign-action">
                <button type="submit" className="btn btn-secondary" disabled={assignBusy} data-testid="assign-lot-submit">
                  {assignBusy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="inventory" size={16} />}
                  {assignBusy ? 'Assigning…' : 'Assign lot'}
                </button>
              </div>
            </div>
          </form>
        )}
      </section>

      <section className="panel ops-panel" data-testid="excursions-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Excursion review</span>
            <h3>Out-of-range readings &amp; pharmacist dispositions</h3>
          </div>
          <span className="panel-count">{excursions.data ? `${pendingExcursions} pending · ${excursionItems.length} shown` : 'loading…'}</span>
        </div>
        <p className="panel-sub">A failed storage check creates a quarantine action and a review record. Affected <strong>saleable and reserved</strong> stock is quarantined and active holds are suspended (expired, customer-request readiness reconciled); a suspended hold is never consumed by a sale and is not automatically restored on release. Nothing here judges medicine stability automatically: stock stays quarantined until a pharmacist or owner records a disposition and a reason. While a lot is pending review it cannot be voided, stock-count-adjusted, manually released from quarantine, dispositioned as a sale-return, or sent through the supplier-return flow. “Supplier return” is a hold consumed only by the supplier-return flow — it never becomes saleable.</p>
        {!canReview && <ReadOnlyNote>Review, disposition and release actions require a pharmacist or owner (inventory.temperature.review). You can read every review, its action owner and history here.</ReadOnlyNote>}
        {excursions.error && !excursions.data && <ErrorPanel message={excursions.error} onRetry={excursions.reload} />}
        {excursions.loading && !excursions.data && <LoadingPanel label="Loading temperature excursions…" />}
        {excursions.data && excursionItems.length === 0 && (
          <OpsEmpty icon="thermometer" title="No temperature excursions recorded">
            Readings inside their approved limits need no review. An out-of-range reading will appear here with the affected lots already quarantined.
          </OpsEmpty>
        )}
        <div className="cold-excursion-list">
          {excursionItems.map((excursion) => (
            <ExcursionCard key={excursion.id} excursion={excursion} canReview={canReview} reviewers={reviewers.data?.items ?? []} onChanged={reloadAll} />
          ))}
        </div>
      </section>

      <section className="panel ops-panel" data-testid="temperature-logs-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Dated temperature log</span>
            <h3>Readings, range result &amp; correction history</h3>
          </div>
          <span className="panel-count">{logs.data ? `${logs.data.total} log(s)` : 'loading…'}</span>
        </div>
        <p className="panel-sub">Original readings are never deleted (measured/identity columns are immutable at DB level; DELETE is blocked). A correction creates a new linked row; the original becomes “Superseded” and remains visible here with its correction reason. Correcting a reading does not auto-release any quarantine.</p>
        <div className="ops-toolbar ops-toolbar-end">
          <div className="ops-chip-row" role="group" aria-label="Temperature log filter">
            {([
              ['all', 'All logs'],
              ['recorded', 'Current'],
              ['superseded', 'Superseded originals'],
              ['excursion', 'Excursion readings'],
            ] as Array<[typeof logFilter, string]>).map(([id, label]) => (
              <button key={id} type="button" className={`ops-chip ${logFilter === id ? 'ops-chip-active' : ''}`} aria-pressed={logFilter === id} onClick={() => setLogFilter(id)}>
                {label}
              </button>
            ))}
          </div>
        </div>

        {correctLog && canManage && (
          <form className="inline-create-form cold-correction-form" onSubmit={submitCorrection} noValidate data-testid="correction-form">
            <h4>Correct reading — {correctLog.locationCode}, {dateTimeText(correctLog.observedAt)}, {tempText(correctLog.tempMilliC)}</h4>
            <p className="cell-muted">The original row is retained as superseded with a link to this correction. Correcting an out-of-range reading to an in-range value does <strong>not</strong> release quarantine — a pharmacist must still disposition the excursion and close its review.</p>
            {correctError && <Alert tone="error" title="Correction was not recorded">{correctError}</Alert>}
            <div className="form-grid">
              <Field label="Corrected temperature (°C)" name="correctTempC" value={correctDraft.tempC} onChange={(value) => setCorrectDraft((prev) => ({ ...prev, tempC: value }))} inputMode="decimal" required placeholder={tempText(correctLog.tempMilliC).replace('°C', '')} />
              <Field label="Correction reason" name="correctReason" value={correctDraft.reason} onChange={(value) => setCorrectDraft((prev) => ({ ...prev, reason: value }))} required placeholder="e.g. Transposed digits; thermometer showed 5.2°C" />
            </div>
            <div className="form-actions">
              <button type="button" className="btn btn-ghost" onClick={() => { setCorrectLog(null); setCorrectError('') }} disabled={correctBusy}>Cancel</button>
              <button type="submit" className="btn btn-primary" disabled={correctBusy} data-testid="correction-submit">
                {correctBusy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="edit" size={16} />}
                {correctBusy ? 'Saving correction…' : 'Save correction (keep original)'}
              </button>
            </div>
          </form>
        )}

        {logs.error && !logs.data && <ErrorPanel message={logs.error} onRetry={logs.reload} />}
        {logs.loading && !logs.data && <LoadingPanel label="Loading temperature log…" />}
        {logs.data && logItems.length === 0 && (
          <OpsEmpty icon="clock" title="No readings in this view">
            {logFilter === 'all' ? 'Record the first storage temperature above to start the dated log.' : 'Try another filter or record a new reading.'}
          </OpsEmpty>
        )}
        {logItems.length > 0 && (
          <div className="table-wrap">
            <table className="data-table" data-testid="temperature-log-table">
              <thead>
                <tr>
                  <th>Observed</th>
                  <th>Location</th>
                  <th>Reading vs approved range</th>
                  <th>Result</th>
                  <th>Sensor &amp; source</th>
                  <th>Operator</th>
                  <th>Log status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {logItems.map((log) => (
                  <tr key={log.id} data-testid="temperature-log-row">
                    <td>
                      <strong>{dateTimeText(log.observedAt)}</strong>
                      <div className="cell-muted">recorded {dateTimeText(log.recordedAt)}</div>
                    </td>
                    <td><strong>{log.locationCode}</strong><div className="cell-muted">{log.locationName}</div></td>
                    <td>
                      <strong>{tempText(log.tempMilliC)}</strong>
                      <div className="cell-muted">approved {tempText(log.minTempMilliC)} – {tempText(log.maxTempMilliC)}</div>
                    </td>
                    <td>
                      {log.inRange ? <StatusPill tone="good">In range</StatusPill> : <StatusPill tone="bad">Excursion</StatusPill>}
                      {log.excursionId && <div className="cell-muted">review {log.excursionId.slice(0, 8)} · {log.excursionStatus === 'resolved' ? 'resolved' : 'pending'}</div>}
                    </td>
                    <td>{log.sensorId}<div className="cell-muted">{SOURCE_LABELS[log.source] ?? log.source}{log.externalRef ? ` · ref ${log.externalRef}` : ''}</div></td>
                    <td>{log.operatorName ?? '—'}</td>
                    <td>
                      {log.status === 'superseded' ? (
                        <>
                          <StatusPill tone="neutral">Superseded</StatusPill>
                          <div className="cell-muted">corrected by {log.supersededByLogId ? log.supersededByLogId.slice(0, 8) : 'a linked correction'}</div>
                        </>
                      ) : log.correctsLogId ? (
                        <>
                          <StatusPill tone="info">Correction</StatusPill>
                          <div className="cell-muted">supersedes {log.correctsLogId.slice(0, 8)}</div>
                        </>
                      ) : (
                        <StatusPill tone="neutral">Recorded</StatusPill>
                      )}
                      {log.correctionReason && <div className="cell-muted">reason: {log.correctionReason}</div>}
                    </td>
                    <td>
                      {log.status === 'recorded' && canManage ? (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => { setCorrectLog(log); setCorrectDraft({ tempC: (log.tempMilliC / 1000).toFixed(1), reason: '' }); setCorrectError('') }}
                        >
                          <Icon name="edit" size={14} /> Correct
                        </button>
                      ) : (
                        <span className="cell-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
