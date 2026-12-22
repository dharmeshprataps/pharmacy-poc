import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { User } from '../../api'
import { api, errorMessage, formatDateTime } from '../../api'
import { Alert, Field, Spinner, StatusPill } from '../../components/Ui'
import { formatPaise, formatVariancePaise, newIdempotencyKey, parseRupeesToPaise } from '../../format'
import type { ShiftCorrectionView, ShiftSummaryResponse } from './types'

interface ShiftFollowUpProps {
  summary: ShiftSummaryResponse
  user: User
  /** True when a cash correction can post its movement to the current open drawer. */
  hasOpenShift: boolean
  /** Reload the summary/list after an acknowledgement or correction is saved; optional notice is shown by the page. */
  onChanged: (notice?: { tone: 'success'; title: string; message: string }) => void | Promise<void>
}

interface PartyOption {
  id: string
  name: string
}

/** Reuse the same retry key for an identical submission, but never for a new one. */
function idempotencyFor(holder: { current: { sig: string; key: string } | null }, sig: string, prefix: string): string {
  if (!holder.current || holder.current.sig !== sig) holder.current = { sig, key: newIdempotencyKey(prefix) }
  return holder.current.key
}

function actorName(name: string | null, fallback: string | null): string {
  return name ?? fallback ?? 'Unknown operator'
}

/**
 * FIN-01 follow-up controls for a CLOSED shift:
 *  - owner acknowledgement of a recorded cash variance (who/when/note; append-only), and
 *  - linked, authorized post-close corrections (cash posted to the current open shift, or a party ledger
 *    adjustment) with reason, reference and audit.
 * The closed shift snapshot itself is immutable; this component never edits it.
 */
export default function ShiftFollowUp({ summary, user, hasOpenShift, onChanged }: ShiftFollowUpProps) {
  const { shift } = summary
  const canAck = user.permissions.includes('shift.variance.acknowledge')
  const canCorrect = user.permissions.includes('shift.correction.manage')
  const isClosed = shift.status === 'closed'
  const hasVariance = shift.variancePaise !== null && shift.variancePaise !== 0

  /* ---------------- owner acknowledgement ---------------- */
  const [ackNote, setAckNote] = useState('')
  const [ackErrors, setAckErrors] = useState<Record<string, string>>({})
  const [ackFormError, setAckFormError] = useState('')
  const [ackBusy, setAckBusy] = useState(false)
  const ackKey = useRef<{ sig: string; key: string } | null>(null)

  /* ---------------- post-close correction ---------------- */
  const [corrOpen, setCorrOpen] = useState(false)
  const [corrKind, setCorrKind] = useState<'cash' | 'ledger'>('cash')
  const [corrDirection, setCorrDirection] = useState<'in' | 'out'>('out')
  const [corrAmount, setCorrAmount] = useState('')
  const [corrReason, setCorrReason] = useState('')
  const [corrReference, setCorrReference] = useState('')
  const [corrPartyType, setCorrPartyType] = useState<'customer' | 'supplier'>('customer')
  const [corrPartyId, setCorrPartyId] = useState('')
  const [parties, setParties] = useState<PartyOption[]>([])
  const [partyState, setPartyState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
  const [partyError, setPartyError] = useState('')
  const [corrErrors, setCorrErrors] = useState<Record<string, string>>({})
  const [corrFormError, setCorrFormError] = useState('')
  const [corrBusy, setCorrBusy] = useState(false)
  const corrKey = useRef<{ sig: string; key: string } | null>(null)

  // A different shift's detail is a different workflow: clear any in-progress note/form.
  useEffect(() => {
    setAckNote('')
    setAckErrors({})
    setAckFormError('')
    ackKey.current = null
    setCorrOpen(false)
    setCorrKind('cash')
    setCorrDirection('out')
    setCorrAmount('')
    setCorrReason('')
    setCorrReference('')
    setCorrPartyType('customer')
    setCorrPartyId('')
    setCorrErrors({})
    setCorrFormError('')
    corrKey.current = null
  }, [shift.id])

  // Ledger corrections need the party picker; load active customers/suppliers only while the form is open.
  useEffect(() => {
    if (!corrOpen || corrKind !== 'ledger') return
    let cancelled = false
    setPartyState('loading')
    setPartyError('')
    const path = corrPartyType === 'customer' ? '/customers?limit=200&active=true' : '/suppliers?limit=200&active=true'
    api<{ items: Array<{ id: string; name: string; active?: boolean }> }>(path)
      .then((data) => {
        if (cancelled) return
        const options = data.items.filter((p) => p.active !== false).map((p) => ({ id: p.id, name: p.name }))
        setParties(options)
        setPartyState('ready')
        setCorrPartyId((current) => (options.some((p) => p.id === current) ? current : options[0]?.id ?? ''))
      })
      .catch((error) => {
        if (cancelled) return
        setPartyError(errorMessage(error))
        setPartyState('error')
      })
    return () => {
      cancelled = true
    }
  }, [corrOpen, corrKind, corrPartyType])

  if (!isClosed) return null

  const pendingAck = shift.varianceStatus === 'pending_owner_acknowledgement'
  const acknowledged = shift.varianceStatus === 'acknowledged'
  const ack = summary.varianceAcknowledgement
  const corrections = summary.corrections
  const effectCorrections = summary.effectCorrections

  const submitAck = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canAck || ackBusy) return
    setAckFormError('')
    const note = ackNote.trim()
    if (!note) {
      setAckErrors({ note: 'Add a short note explaining what the owner reviewed and accepts.' })
      return
    }
    setAckErrors({})
    setAckBusy(true)
    try {
      const key = idempotencyFor(ackKey, `${shift.id}|${note}`, 'ack')
      const result = await api<{ acknowledgement: { acknowledgedAt: string } }>(`/shifts/${shift.id}/acknowledge-variance`, {
        method: 'POST',
        body: { note, idempotencyKey: key },
      })
      setAckNote('')
      ackKey.current = null
      await onChanged({
        tone: 'success',
        title: 'Variance acknowledged',
        message: `Acknowledged by the owner at ${formatDateTime(result.acknowledgement.acknowledgedAt)}. The note is saved with the shift audit trail; the closed shift snapshot is unchanged.`,
      })
    } catch (error) {
      setAckFormError(errorMessage(error))
    } finally {
      setAckBusy(false)
    }
  }

  const resetCorrection = () => {
    setCorrKind('cash')
    setCorrDirection('out')
    setCorrAmount('')
    setCorrReason('')
    setCorrReference('')
    setCorrPartyType('customer')
    setCorrPartyId('')
    setCorrErrors({})
    setCorrFormError('')
    corrKey.current = null
  }

  const openCorrectionForm = () => {
    resetCorrection()
    setCorrOpen(true)
  }

  const submitCorrection = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canCorrect || corrBusy) return
    setCorrFormError('')
    const errors: Record<string, string> = {}
    const paise = parseRupeesToPaise(corrAmount)
    if (paise === null || paise === 0) errors.amount = 'Enter a positive rupee amount, for example 500 or 500.50.'
    const reason = corrReason.trim()
    if (!reason) errors.reason = 'Explain why this correction is needed.'
    const reference = corrReference.trim()
    if (!reference) errors.reference = 'Add a supporting reference such as a bill, receipt or approval note.'
    if (corrKind === 'ledger' && !corrPartyId) errors.party = 'Select the customer or supplier whose ledger is adjusted.'
    if (corrKind === 'cash' && !hasOpenShift) errors.form = 'No shift is open. Open the next shift before recording a cash correction — its cash effect must post to an open drawer.'
    if (Object.keys(errors).length > 0 || paise === null) {
      setCorrErrors(errors)
      return
    }
    setCorrErrors({})
    const signedPaise = corrDirection === 'in' ? paise : -paise
    const body: Record<string, unknown> = {
      kind: corrKind,
      amountPaise: signedPaise,
      reason,
      reference,
      ...(corrKind === 'ledger' ? { partyType: corrPartyType, partyId: corrPartyId } : {}),
    }
    setCorrBusy(true)
    try {
      const key = idempotencyFor(corrKey, JSON.stringify({ shiftId: shift.id, ...body }), 'corr')
      body.idempotencyKey = key
      const result = await api<{ correction: { correctionNo: string } }>(`/shifts/${shift.id}/corrections`, { method: 'POST', body })
      setCorrOpen(false)
      resetCorrection()
      await onChanged({
        tone: 'success',
        title: 'Post-close correction recorded',
        message: `Correction ${result.correction.correctionNo} is linked to this closed shift. The closed snapshot was not edited; its cash movement or ledger entry is attributed below.`,
      })
    } catch (error) {
      setCorrFormError(errorMessage(error))
    } finally {
      setCorrBusy(false)
    }
  }

  const correctionRow = (correction: ShiftCorrectionView, context: 'original' | 'effect') => (
    <li key={correction.id} className="fin-correction-row" data-testid="correction-row">
      <div className="fin-correction-head">
        <span className="fin-correction-id">
          <strong>{correction.correctionNo}</strong>
          <StatusPill tone={correction.kind === 'cash' ? 'info' : 'neutral'}>{correction.kind === 'cash' ? 'Cash correction' : 'Ledger correction'}</StatusPill>
        </span>
        <strong className={`fin-correction-amount ${correction.amountPaise < 0 ? 'fin-neg' : ''}`}>{formatVariancePaise(correction.amountPaise)}</strong>
      </div>
      <p className="fin-correction-reason">{correction.reason}</p>
      <p className="fin-muted fin-small">
        Reference <code>{correction.reference}</code> · {actorName(correction.createdByName, correction.createdBy)} · {formatDateTime(correction.createdAt)}
      </p>
      <p className="fin-muted fin-small">
        {correction.kind === 'cash' ? (
          context === 'original' ? (
            <>Cash movement posted to the open shift {correction.effectShiftId?.slice(0, 8) ?? '—'} (its expected cash includes this {formatVariancePaise(correction.amountPaise)}); this closed shift’s recorded snapshot is unchanged.</>
          ) : (
            <>Cash posted to this shift’s drawer; linked to the closed shift {formatDateTime(correction.originalShiftOpenedAt)} ({correction.originalShiftId.slice(0, 8)}).</>
          )
        ) : (
          <>
            {correction.partyType === 'customer' ? 'Customer' : 'Supplier'} ledger <strong>{correction.partyName ?? correction.partyId?.slice(0, 8) ?? '—'}</strong> adjusted by {formatVariancePaise(correction.amountPaise)} · linked to this closed shift.
          </>
        )}
      </p>
    </li>
  )

  return (
    <section className="fin-followup" data-testid="shift-followup" aria-label="Variance acknowledgement and post-close corrections">
      {/* ---------------- variance acknowledgement ---------------- */}
      <div className="fin-followup-head">
        <div>
          <span className="eyebrow">FIN-01 follow-up · owner sign-off</span>
          <h3>Variance acknowledgement</h3>
          <p className="fin-muted fin-small">
            The close is final and the closed shift stays immutable. When the counted cash differs from expected, the owner records an explicit acknowledgement — who reviewed it, when, and a note — against the
            recorded variance.
          </p>
        </div>
        <StatusPill tone={pendingAck ? 'warn' : acknowledged ? 'good' : 'neutral'}>
          {pendingAck ? 'Awaiting owner acknowledgement' : acknowledged ? 'Owner acknowledged' : 'No acknowledgement required'}
        </StatusPill>
      </div>

      <div className="fin-ack-body" data-testid="variance-ack">
        {pendingAck && (
          <>
            <Alert tone="warning" title="Owner acknowledgement required">
              A variance of {formatVariancePaise(shift.variancePaise)} was recorded when {actorName(shift.closedByName, shift.closedBy)} closed this shift at {formatDateTime(shift.closedAt ?? shift.openedAt)}. The counted
              cash and recorded variance stay as closed. Only the store owner can acknowledge it; the acknowledgement is an append-only audit record.
            </Alert>
            {canAck ? (
              <form className="fin-ack-form" onSubmit={submitAck} noValidate aria-label="Acknowledge cash variance" data-testid="ack-form">
                {ackFormError && (
                  <Alert tone="error" title="The variance was not acknowledged">
                    {ackFormError}
                  </Alert>
                )}
                <Field
                  label="Owner acknowledgement note"
                  name="ackNote"
                  value={ackNote}
                  onChange={(value) => {
                    setAckNote(value)
                    setAckErrors({})
                    setAckFormError('')
                  }}
                  placeholder="e.g. Reviewed the counter log and CCTV; accepted the ₹10 short change."
                  hint="Required. Saved with your name, the time and the recorded variance snapshot in the audit trail."
                  error={ackErrors.note}
                  required
                  maxLength={1000}
                />
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary" disabled={ackBusy} data-testid="ack-submit">
                    {ackBusy ? (
                      <>
                        <Spinner size={16} /> Acknowledging…
                      </>
                    ) : (
                      <>Acknowledge variance</>
                    )}
                  </button>
                </div>
              </form>
            ) : (
              <p className="fin-muted fin-small" data-testid="ack-owner-only">
                Only the store owner can acknowledge this variance (permission <code>shift.variance.acknowledge</code>). Your role can review the close and correction history, but cannot sign it off.
              </p>
            )}
          </>
        )}

        {acknowledged && ack && (
          <div className="fin-ack-done" data-testid="variance-ack-done">
            <div className="fin-ack-done-head">
              <StatusPill tone="good">Owner acknowledged</StatusPill>
              <span className="fin-muted fin-small">
                {actorName(ack.acknowledgedByName, ack.acknowledgedBy)} · {formatDateTime(ack.acknowledgedAt)}
              </span>
            </div>
            <p className="fin-ack-note">
              <strong>Owner note:</strong> {ack.note}
            </p>
            <p className="fin-muted fin-small">
              Recorded variance {formatVariancePaise(shift.variancePaise)} · expected {formatPaise(shift.expectedCashPaise)} · counted {formatPaise(shift.countedCashPaise)}. The acknowledgement is append-only and does
              not edit the closed shift.
            </p>
          </div>
        )}

        {!hasVariance && (
          <p className="fin-muted fin-small" data-testid="ack-not-required">
            The drawer balanced at close (expected {formatPaise(shift.expectedCashPaise)}, counted {formatPaise(shift.countedCashPaise)}). A balanced drawer needs no owner acknowledgement.
          </p>
        )}
      </div>

      {/* ---------------- post-close corrections ---------------- */}
      <div className="fin-followup-head fin-followup-head-second">
        <div>
          <span className="eyebrow">FIN-01 follow-up · linked authorized correction</span>
          <h3>Post-close corrections</h3>
          <p className="fin-muted fin-small">
            If something is found after close, it is never edited into the closed shift. Record an append-only correction linked to this shift: a cash correction posts its movement to the current open shift’s
            drawer; a ledger correction adjusts a customer/supplier balance. Every correction needs a reason, a reference and is audited.
          </p>
        </div>
        <span className="fin-corrections-count">
          {corrections.length} linked correction{corrections.length === 1 ? '' : 's'}
          {summary.cashCorrectionNetPaise !== 0 && ` · cash ${formatVariancePaise(summary.cashCorrectionNetPaise)}`}
        </span>
      </div>

      <div data-testid="post-close-corrections">
        {corrections.length > 0 ? (
          <ul className="fin-corrections-list" data-testid="corrections-list" aria-label="Corrections linked to this shift">
            {corrections.map((correction) => correctionRow(correction, 'original'))}
          </ul>
        ) : (
          <p className="fin-muted fin-small fin-corrections-empty" data-testid="corrections-empty">
            No post-close corrections have been recorded for this shift.
          </p>
        )}

        {effectCorrections.length > 0 && (
          <div className="fin-effect-corrections" data-testid="effect-corrections">
            <h4>Cash corrections posted to this shift’s drawer</h4>
            <p className="fin-muted fin-small">These movements are included in this shift’s expected cash. They stay attributed to the earlier closed shift shown on each row.</p>
            <ul className="fin-corrections-list">{effectCorrections.map((correction) => correctionRow(correction, 'effect'))}</ul>
          </div>
        )}

        {corrections.length > 0 && (
          <div className="fin-correction-recon" data-testid="correction-recon">
            <span>
              Recorded expected <strong>{formatPaise(shift.expectedCashPaise)}</strong> · recorded variance <strong>{formatVariancePaise(shift.variancePaise)}</strong>
            </span>
            <span>
              Cash corrections attributed <strong>{formatVariancePaise(summary.cashCorrectionNetPaise)}</strong> · analytical adjusted expected <strong>{formatPaise(summary.adjustedExpectedCashPaise)}</strong> · analytical adjusted
              variance <strong>{formatVariancePaise(summary.adjustedVariancePaise)}</strong>
            </span>
            <span className="fin-muted fin-small">{summary.reconciliation.correctionNote}</span>
          </div>
        )}

        {canCorrect ? (
          corrOpen ? (
            <form className="fin-correction-form" onSubmit={submitCorrection} noValidate aria-label="Record post-close correction" data-testid="correction-form">
              {corrFormError && (
                <Alert tone="error" title="The correction was not recorded">
                  {corrFormError}
                </Alert>
              )}
              <div className="form-grid">
                <div className="field">
                  <label htmlFor="correction-kind">Correction type</label>
                  <select
                    id="correction-kind"
                    value={corrKind}
                    onChange={(event) => {
                      const value = event.target.value as 'cash' | 'ledger'
                      setCorrKind(value)
                      setCorrDirection(value === 'cash' ? 'out' : 'in')
                      setCorrErrors({})
                      setCorrFormError('')
                      corrKey.current = null
                    }}
                  >
                    <option value="cash">Cash drawer correction (posts to the current open shift)</option>
                    <option value="ledger">Ledger adjustment (customer / supplier balance, no cash)</option>
                  </select>
                  <span className="field-hint">
                    {corrKind === 'cash'
                      ? 'A signed cash movement is added to the current open shift; this closed shift is not edited.'
                      : 'Adds a signed shift_correction entry to the party ledger; no cash movement is created.'}
                  </span>
                </div>
                <div className="field">
                  <label htmlFor="correction-direction">Direction</label>
                  <select
                    id="correction-direction"
                    value={corrDirection}
                    onChange={(event) => {
                      setCorrDirection(event.target.value as 'in' | 'out')
                      corrKey.current = null
                    }}
                  >
                    {corrKind === 'cash' ? (
                      <>
                        <option value="out">Money out (−) — decreases the open shift’s expected cash</option>
                        <option value="in">Money in (+) — increases the open shift’s expected cash</option>
                      </>
                    ) : (
                      <>
                        <option value="in">Increase party balance (charge, +)</option>
                        <option value="out">Reduce party balance (credit, −)</option>
                      </>
                    )}
                  </select>
                </div>
                <Field
                  label="Correction amount (₹)"
                  name="corrAmount"
                  value={corrAmount}
                  onChange={(value) => {
                    setCorrAmount(value)
                    setCorrErrors((current) => ({ ...current, amount: '', form: '' }))
                    setCorrFormError('')
                  }}
                  placeholder="e.g. 500"
                  inputMode="decimal"
                  hint="A positive rupee amount. The direction above sets the sign."
                  error={corrErrors.amount}
                  required
                />
                <Field
                  label="Reference"
                  name="corrReference"
                  value={corrReference}
                  onChange={(value) => {
                    setCorrReference(value)
                    setCorrErrors((current) => ({ ...current, reference: '' }))
                    setCorrFormError('')
                  }}
                  placeholder="e.g. BILL-778, receipt no., owner approval note"
                  hint="Required. The supporting document or approval for this correction."
                  error={corrErrors.reference}
                  required
                  maxLength={200}
                />
                {corrKind === 'ledger' && (
                  <>
                    <div className="field">
                      <label htmlFor="correction-party-type">Party type</label>
                      <select
                        id="correction-party-type"
                        value={corrPartyType}
                        onChange={(event) => {
                          setCorrPartyType(event.target.value as 'customer' | 'supplier')
                          setCorrPartyId('')
                          setCorrErrors((current) => ({ ...current, party: '' }))
                          corrKey.current = null
                        }}
                      >
                        <option value="customer">Customer</option>
                        <option value="supplier">Supplier</option>
                      </select>
                    </div>
                    <div className="field">
                      <label htmlFor="correction-party">Party</label>
                      <select
                        id="correction-party"
                        value={corrPartyId}
                        onChange={(event) => {
                          setCorrPartyId(event.target.value)
                          setCorrErrors((current) => ({ ...current, party: '' }))
                          corrKey.current = null
                        }}
                        disabled={partyState !== 'ready'}
                        aria-invalid={corrErrors.party ? true : undefined}
                      >
                        {partyState !== 'ready' && <option value="">{partyState === 'error' ? 'Could not load parties' : 'Loading parties…'}</option>}
                        {partyState === 'ready' && parties.length === 0 && <option value="">No active {corrPartyType === 'customer' ? 'customers' : 'suppliers'} found</option>}
                        {parties.map((party) => (
                          <option key={party.id} value={party.id}>
                            {party.name}
                          </option>
                        ))}
                      </select>
                      {partyState === 'error' && (
                        <span className="field-hint" role="alert">
                          {partyError}
                        </span>
                      )}
                      {corrErrors.party && <span className="field-error">{corrErrors.party}</span>}
                    </div>
                  </>
                )}
                <div className="field field-wide">
                  <label htmlFor="correction-reason">Reason for the post-close correction</label>
                  <textarea
                    id="correction-reason"
                    name="corrReason"
                    value={corrReason}
                    onChange={(event) => {
                      setCorrReason(event.target.value)
                      setCorrErrors((current) => ({ ...current, reason: '', form: '' }))
                      setCorrFormError('')
                    }}
                    placeholder="e.g. Late cleaning bill paid from the drawer after the shift closed."
                    rows={2}
                    maxLength={1000}
                    required
                    aria-invalid={corrErrors.reason ? true : undefined}
                  />
                  {corrErrors.reason && <span className="field-error">{corrErrors.reason}</span>}
                  <span className="field-hint">Required. Shown in the linked correction record and audit trail.</span>
                </div>
              </div>
              {corrKind === 'cash' && !hasOpenShift && (
                <Alert tone="warning" title="Open the next shift first">
                  No shift is open. A cash correction posts its cash movement to the current open drawer, so open the next shift before recording it. The correction stays linked to this closed shift.
                </Alert>
              )}
              {corrErrors.form && <Alert tone="error" title="No open shift">{corrErrors.form}</Alert>}
              <div className="form-actions">
                <button type="submit" className="btn btn-primary" disabled={corrBusy || (corrKind === 'cash' && !hasOpenShift)} data-testid="correction-submit">
                  {corrBusy ? (
                    <>
                      <Spinner size={16} /> Posting…
                    </>
                  ) : (
                    'Post correction'
                  )}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={() => {
                    setCorrOpen(false)
                    resetCorrection()
                  }}
                  disabled={corrBusy}
                >
                  Cancel
                </button>
              </div>
            </form>
          ) : (
            <div className="fin-correction-actions">
              <button type="button" className="btn btn-secondary" onClick={openCorrectionForm} data-testid="correction-toggle">
                <span aria-hidden="true">＋</span> Record post-close correction
              </button>
              <span className="fin-muted fin-small">
                Needs <code>shift.correction.manage</code> (owner or accountant). Closed shift rows stay immutable; cash movements post to the current open shift, ledger adjustments post a party ledger entry.
              </span>
            </div>
          )
        ) : (
          <p className="fin-muted fin-small" data-testid="correction-owner-only">
            Recording post-close corrections needs <code>shift.correction.manage</code> (owner or accountant). You can still review the linked corrections and their audit trail here.
          </p>
        )}
      </div>
    </section>
  )
}
