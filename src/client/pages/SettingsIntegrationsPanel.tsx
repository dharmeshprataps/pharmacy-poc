import { useCallback, useEffect, useState } from 'react'
import type { User } from '../api'
import { api, errorMessage, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, Spinner } from '../components/Ui'

type ExternalKind = 'digital_payment_verification' | 'supplier_order' | 'outbound_message' | 'network_integration'
type OutboxStatus = 'unavailable' | 'queued' | 'pending' | 'confirmed' | 'failed' | 'cancelled'
type CapabilityState = 'available' | 'degraded' | 'unavailable'

interface CapabilityService {
  kind: ExternalKind
  state: CapabilityState
  reason: string | null
  retryAfterSeconds: number | null
  manualFallback: string
  counts: Record<OutboxStatus, number>
  lastAttemptAt: string | null
  lastErrorAt: string | null
  lastErrorCode: string | null
  lastError: string | null
}

interface Capabilities {
  checkedAt: string
  provider: string
  localFirst: boolean
  criticalPathBlocked: boolean
  policy: { maxAttempts: number; baseDelayMs: number; maxDelayMs: number; timeoutMs: number; leaseGraceMs: number; maxDispatchBatch: number }
  stateDefinitions: Record<OutboxStatus, string>
  services: CapabilityService[]
  summary: { available: number; degraded: number; unavailable: number; openOperations: number; failedOperations: number; legacyOperations: number }
}

interface OutboxItem {
  id: string
  kind: ExternalKind
  idempotencyKey: string
  payload: Record<string, unknown>
  status: OutboxStatus
  attempts: number
  maxAttempts: number
  nextAttemptAt: string | null
  lastAttemptAt: string | null
  lastErrorCode: string | null
  lastError: string | null
  externalRef: string | null
  provider: string | null
  providerStatus: string | null
  providerAcknowledgedAt: string | null
  sourceType: string | null
  sourceId: string | null
  sourceCreatedAt: string | null
  confirmedBy: string | null
  confirmedAt: string | null
  createdAt: string
  updatedAt: string
  manualFallback: string
}

interface DispatchResult {
  summary: { considered: number; attempted: number; confirmed: number; pending: number; failed: number; unavailable: number; reconciled: number; skipped: number }
}

interface ActionDraft {
  id: string
  type: 'confirm' | 'cancel'
}

const KIND_LABEL: Record<string, string> = {
  digital_payment_verification: 'Digital payment verification',
  supplier_order: 'Supplier order transmission',
  outbound_message: 'Outbound message',
  network_integration: 'Network integration',
}

const STATE_LABEL: Record<CapabilityState, string> = { available: 'Available', degraded: 'Degraded', unavailable: 'Unavailable' }
const STATE_TONE: Record<CapabilityState, string> = { available: 'status-good', degraded: 'status-warn', unavailable: 'status-bad' }

const STATUS_LABEL: Record<OutboxStatus, string> = {
  unavailable: 'Unavailable',
  queued: 'Queued',
  pending: 'Pending verification',
  confirmed: 'Confirmed',
  failed: 'Failed',
  cancelled: 'Cancelled',
}
const STATUS_TONE: Record<OutboxStatus, string> = {
  unavailable: 'status-warn',
  queued: 'status-neutral',
  pending: 'status-warn',
  confirmed: 'status-good',
  failed: 'status-bad',
  cancelled: 'status-neutral',
}

function seconds(ms: number): string {
  if (ms >= 60000) return `${Math.round((ms / 60000) * 10) / 10} min`
  return `${Math.round(ms / 100) / 10} s`
}

/**
 * SYS-16 — honest external-service status + manual fallback actions.
 *
 * Everything shown here comes from the live outbox/capability API: the provider
 * is the local `unconfigured` gateway unless an approved connector is injected,
 * so no state is faked. The counter's critical path (billing, stock, cash) is
 * never blocked by any of these rows.
 */
export default function SettingsIntegrationsPanel({ user }: { user: User }) {
  const [capabilities, setCapabilities] = useState<Capabilities | null>(null)
  const [items, setItems] = useState<OutboxItem[]>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const [draft, setDraft] = useState<ActionDraft | null>(null)
  const [draftValue, setDraftValue] = useState('')

  const canManageAll = user.permissions.includes('outbox.manage')
  const canPayment = user.permissions.includes('payment.manage')
  const readOnly = !canManageAll && !canPayment
  const canAct = (kind: ExternalKind) => canManageAll || (canPayment && kind === 'digital_payment_verification')
  const hasOpen = capabilities ? capabilities.summary.openOperations + capabilities.summary.failedOperations > 0 : false

  const load = useCallback(async () => {
    try {
      const [caps, list] = await Promise.all([
        api<Capabilities>('/outbox/capabilities'),
        api<{ items: OutboxItem[]; total: number }>('/outbox?limit=100'),
      ])
      setCapabilities(caps)
      setItems(list.items)
      setTotal(list.total)
      setError('')
    } catch (loadError) {
      setError(errorMessage(loadError))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const refreshAuditNote = () => {
    setNotice('')
  }

  const dispatchDue = async () => {
    refreshAuditNote()
    setBusy('dispatch')
    try {
      const result = await api<DispatchResult>('/outbox/dispatch', { method: 'POST', body: {} })
      const summary = result.summary
      setNotice(
        summary.considered === 0
          ? 'No external operation is due right now. Pending items wait for their backoff window; use Retry to try one immediately.'
          : `Checked ${summary.considered} due operation(s): ${summary.confirmed} confirmed, ${summary.pending} pending verification, ${summary.failed} failed, ${summary.unavailable} unavailable${summary.reconciled ? `, ${summary.reconciled} reconciled` : ''}.`,
      )
      await load()
    } catch (dispatchError) {
      setError(errorMessage(dispatchError))
    } finally {
      setBusy('')
    }
  }

  const retryItem = async (item: OutboxItem) => {
    refreshAuditNote()
    setBusy(item.id)
    try {
      const result = await api<{ item: OutboxItem; attempt: { outcome: string; errorCode?: string | null } | null }>(`/outbox/${item.id}/retry`, {
        method: 'POST',
        body: { note: 'Retried from Settings → External services' },
      })
      setNotice(
        `Retry for ${KIND_LABEL[item.kind] ?? item.kind}: ${STATUS_LABEL[result.item.status] ?? result.item.status}${
          result.attempt?.errorCode ? ` (${result.attempt.errorCode})` : ''
        }. The local sale/order/message record was not changed.`,
      )
      await load()
    } catch (retryError) {
      setError(errorMessage(retryError))
    } finally {
      setBusy('')
    }
  }

  const submitDraft = async (item: OutboxItem) => {
    if (!draft || draft.id !== item.id) return
    refreshAuditNote()
    setBusy(item.id)
    try {
      if (draft.type === 'confirm') {
        const reference = draftValue.trim()
        await api(`/outbox/${item.id}/confirm`, {
          method: 'POST',
          body: { externalRef: reference || null, note: 'Confirmed manually from Settings → External services' },
        })
        setNotice(
          `${KIND_LABEL[item.kind] ?? item.kind} recorded as confirmed${reference ? ` with reference ${reference}` : ''}. ${
            item.kind === 'digital_payment_verification' ? 'The pending tender was confirmed through the normal tender workflow.' : 'No provider was called and no new sale/order/message record was created.'
          }`,
        )
      } else {
        const reason = draftValue.trim()
        await api(`/outbox/${item.id}/cancel`, { method: 'POST', body: { reason: reason || 'Cancelled from Settings → External services' } })
        setNotice(`${KIND_LABEL[item.kind] ?? item.kind} cancelled. ${item.kind === 'digital_payment_verification' ? 'The pending tender itself is unchanged; confirm or fail it from Billing or Closing.' : 'The local source record is unchanged.'}`)
      }
      setDraft(null)
      setDraftValue('')
      await load()
    } catch (actionError) {
      setError(errorMessage(actionError))
    } finally {
      setBusy('')
    }
  }

  if (loading) {
    return (
      <div className="loading-page">
        <Spinner size={24} />
        <span>Loading external-service contracts…</span>
      </div>
    )
  }

  if (!capabilities) {
    return <Alert tone="error" title="Could not load external-service status">{error || 'The outbox status is unavailable.'}</Alert>
  }

  const policy = capabilities.policy

  return (
    <div className="integrations-panel">
      {error && (
        <Alert tone="error" title="Action failed" onDismiss={() => setError('')}>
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
            <span className="eyebrow">SYS-16 · offline-first external contracts</span>
            <h3>External services & outbox</h3>
            <p className="panel-sub">
              Every network-dependent action is a durable outbox row with an idempotency key. The counter never waits for the network: billing, stock, cash and credit commit
              locally first, and external work is attempted afterwards. Checked {formatDateTime(capabilities.checkedAt)} · provider: <strong>{capabilities.provider}</strong>.
            </p>
          </div>
          <div className="integrations-head-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()} disabled={busy !== ''}>
              <Icon name="refresh" size={15} /> Refresh
            </button>
            {!readOnly && (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => void dispatchDue()} disabled={busy !== ''}>
                <Icon name="arrowRight" size={15} /> {busy === 'dispatch' ? 'Attempting…' : 'Attempt due now'}
              </button>
            )}
          </div>
        </div>

        {readOnly && (
          <Alert tone="info" title="Read-only view">
            Your role can see external-operation status but cannot retry, confirm or cancel it. The owner or a payment.manage role handles the manual fallback.
          </Alert>
        )}
        {capabilities.provider === 'unconfigured' && (
          <Alert tone="info" title="No external provider is configured — nothing is claimed as sent automatically">
            UPI/card verification, supplier-order transmission, outbound messages and network integrations stay explicitly <strong>unavailable</strong> with a manual workflow. Cash, credit,
            stock, purchases, returns and reports remain fully local. A pending UPI/card tender is still shown in Billing and Closing, where it can be confirmed or failed manually.
          </Alert>
        )}
        {(capabilities.summary.legacyOperations ?? 0) > 0 && (
          <Alert tone="warning" title="Legacy external operations need manual review">
            {capabilities.summary.legacyOperations} operation(s) carried over from an older version use an unrecognised kind. They are preserved exactly as recorded and are never
            sent automatically or hidden; the owner may cancel them after review.
          </Alert>
        )}
        {capabilities.provider !== 'unconfigured' && hasOpen && (
          <Alert tone="warning" title="Some external work is still waiting for an acknowledgement">
            {capabilities.summary.openOperations} operation(s) are queued, pending verification or unavailable and {capabilities.summary.failedOperations} failed. Use{' '}
            <strong>Attempt due now</strong> after the connection returns, or record a manual confirmation with the reference you verified out-of-band.
          </Alert>
        )}

        <div className="integrations-policy" aria-label="Retry and timeout policy">
          <span><Icon name="clock" size={15} /> Up to <strong>{policy.maxAttempts} attempts</strong> per run</span>
          <span>Backoff <strong>{seconds(policy.baseDelayMs)} → {seconds(policy.baseDelayMs * 2)} → …</strong> capped at {seconds(policy.maxDelayMs)}</span>
          <span>Provider timeout <strong>{seconds(policy.timeoutMs)}</strong> · single-flight lease {seconds(policy.timeoutMs + (policy.leaseGraceMs ?? 0))}</span>
          <span>Batch limit <strong>{policy.maxDispatchBatch}</strong></span>
          <span>Local transactions never await the provider</span>
        </div>

        <div className="integrations-grid">
          {capabilities.services.map((service) => (
            <article className="integrations-card" key={service.kind} data-testid={`external-service-${service.kind}`}>
              <header className="integrations-card-head">
                <h4>{KIND_LABEL[service.kind] ?? service.kind}</h4>
                <span className={`status-pill ${STATE_TONE[service.state]}`}>{STATE_LABEL[service.state]}</span>
              </header>
              <p className="integrations-reason">
                {service.state === 'available'
                  ? 'Provider capability is reported available. Acknowledgements are recorded with an external reference and provider timestamp.'
                  : service.reason === 'provider_not_configured'
                    ? 'No provider is configured for this capability. Manual fallback only — the system does not fabricate an acknowledgement.'
                    : `Capability reported ${service.state}: ${service.reason ?? 'no reason given'}.`}
              </p>
              <div className="integrations-counts">
                {(['queued', 'pending', 'unavailable', 'confirmed', 'failed', 'cancelled'] as OutboxStatus[]).map((status) => (
                  <span key={status} className={service.counts[status] > 0 ? 'integrations-count integrations-count-live' : 'integrations-count'}>
                    {STATUS_LABEL[status]} <strong>{service.counts[status]}</strong>
                  </span>
                ))}
              </div>
              <p className="integrations-fallback"><strong>Manual fallback:</strong> {service.manualFallback}</p>
              {(service.lastError || service.lastAttemptAt) && (
                <p className="integrations-last">
                  {service.lastAttemptAt ? `Last attempt ${formatDateTime(service.lastAttemptAt)}` : 'No attempt yet'}
                  {service.lastErrorCode ? ` · last error ${service.lastErrorCode}` : ''}
                  {service.lastError ? ` — ${service.lastError}` : ''}
                </p>
              )}
            </article>
          ))}
        </div>
      </section>

      <section className="panel settings-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Durable queue</span>
            <h3>External operations</h3>
            <p className="panel-sub">
              Newest {items.length} of {total} operation(s). A pending UPI/card tender and a placed purchase order create their outbox row in the same local transaction as the source
              record. Confirming an operation records an acknowledgement; it never creates another sale, payment, purchase order or message.
            </p>
          </div>
        </div>
        {items.length === 0 ? (
          <div className="empty-cell">
            No external operation has been queued yet. Record a UPI/card tender at Billing, or place a purchase order, and it will appear here as queued regardless of connectivity.
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table ops-table integrations-table">
              <thead>
                <tr>
                  <th scope="col">Operation</th>
                  <th scope="col">Status / attempts</th>
                  <th scope="col">Ack / source</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.id} data-testid={`outbox-row-${item.id}`}>
                    <td>
                      <strong>{KIND_LABEL[item.kind] ?? item.kind}</strong>
                      <div className="cell-sub integrations-key"><code className="ops-code">{item.idempotencyKey}</code></div>
                      <div className="cell-sub">{item.sourceType ?? 'manual'}{item.sourceId ? ` · ${item.sourceId.slice(0, 8)}` : ''}</div>
                    </td>
                    <td>
                      <span className={`status-pill ${STATUS_TONE[item.status]}`}>{STATUS_LABEL[item.status]}</span>
                      {item.lastErrorCode && <div className="cell-sub">{item.lastErrorCode}</div>}
                      <div className="cell-sub">Attempts {item.attempts} / {item.maxAttempts}</div>
                      {item.nextAttemptAt && <div className="cell-sub">next attempt {formatDateTime(item.nextAttemptAt)}</div>}
                      {item.lastError && <div className="cell-sub integrations-error">{item.lastError}</div>}
                    </td>
                    <td>
                      {item.externalRef ? (
                        <>
                          <strong>{item.externalRef}</strong>
                          <div className="cell-sub">{item.provider ?? 'provider'}{item.providerStatus ? ` · ${item.providerStatus}` : ''}</div>
                          {item.providerAcknowledgedAt && <div className="cell-sub">acknowledged {formatDateTime(item.providerAcknowledgedAt)}</div>}
                        </>
                      ) : (
                        <span className="fin-muted">No acknowledgement yet</span>
                      )}
                    </td>
                    <td>
                      {canAct(item.kind) && item.status !== 'confirmed' && item.status !== 'cancelled' ? (
                        <div className="integrations-actions">
                          {(item.status === 'failed' || item.status === 'pending' || item.status === 'unavailable' || item.status === 'queued') && (
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void retryItem(item)} disabled={busy !== ''}>
                              Retry now
                            </button>
                          )}
                          <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setDraft({ id: item.id, type: 'confirm' }); setDraftValue(''); setNotice(''); setError('') }} disabled={busy !== ''}>
                            Confirm…
                          </button>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setDraft({ id: item.id, type: 'cancel' }); setDraftValue(''); setNotice(''); setError('') }} disabled={busy !== ''}>
                            Cancel…
                          </button>
                          {draft?.id === item.id && (
                            <form
                              className="integrations-action-form"
                              onSubmit={(event) => {
                                event.preventDefault()
                                void submitDraft(item)
                              }}
                            >
                              <Field
                                label={draft.type === 'confirm' ? 'External reference (optional)' : 'Cancellation reason'}
                                name={`outbox-${draft.type}-${item.id}`}
                                value={draftValue}
                                onChange={setDraftValue}
                                placeholder={draft.type === 'confirm' ? 'e.g. UPI/bank ref, distributor order no.' : 'Why is this operation being cancelled?'}
                                hint={draft.type === 'confirm' ? 'Record only a reference you verified in the bank/UPI app, distributor confirmation or call log.' : undefined}
                              />
                              <div className="form-actions">
                                <button type="submit" className="btn btn-primary btn-sm" disabled={busy !== ''}>
                                  {busy === item.id ? 'Saving…' : draft.type === 'confirm' ? 'Record confirmation' : 'Cancel operation'}
                                </button>
                                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDraft(null)} disabled={busy !== ''}>
                                  Close
                                </button>
                              </div>
                            </form>
                          )}
                        </div>
                      ) : (
                        <span className="fin-muted">
                          {item.status === 'confirmed' ? 'Acknowledged' : item.status === 'cancelled' ? 'Cancelled' : 'Owner only'}
                        </span>
                      )}
                      {item.status !== 'confirmed' && item.status !== 'cancelled' && (
                        <details className="integrations-detail">
                          <summary>What to do if it stays open</summary>
                          <p>{item.manualFallback}</p>
                        </details>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel settings-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Contract reference</span>
            <h3>External-operation states</h3>
            <p className="panel-sub">
              The same definitions are returned by <code>GET /api/outbox/capabilities</code> and documented in <code>docs/validation/external-degradation.md</code>. A local sale, purchase
              order or message request commits before any provider attempt; an attempt never creates a second financial or message record.
            </p>
          </div>
        </div>
        <dl className="integrations-states">
          {(['unavailable', 'queued', 'pending', 'confirmed', 'failed', 'cancelled'] as OutboxStatus[]).map((status) => (
            <div key={status}>
              <dt><span className={`status-pill ${STATUS_TONE[status]}`}>{STATUS_LABEL[status]}</span></dt>
              <dd>{capabilities.stateDefinitions[status]}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  )
}
