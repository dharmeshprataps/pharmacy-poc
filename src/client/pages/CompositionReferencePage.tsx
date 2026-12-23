import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, errorMessage, formatBusinessDate, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { formatMoney, shortId, titleCase } from '../pos'

interface CompositionReferencePageProps {
  user: { permissions: string[]; roles: string[] }
  navigate: (to: string) => void
}

interface RefIngredient {
  ingredient: string
  strength: string | null
}

interface RefProduct {
  id: string
  skuCode: string
  name: string
  brand: string | null
  genericName: string | null
  composition: RefIngredient[]
  strength: string | null
  dosageForm: string | null
  route: string | null
  releaseType: string | null
  packLabel: string
  packSizeBase: number
  baseUnitLabel: string
  status: 'active' | 'archived'
  schedule: string | null
  prescriptionRequired: boolean | null
  classificationVerified: boolean
  classificationSource: string | null
}

interface RefAvailability {
  saleableQtyBase: number
  lotCount: number
  nearestExpiry: string | null
  mrpFromPaise: number | null
  mrpToPaise: number | null
  mrpPerBaseFromPaise: number | null
  packLabel: string
  packSizeBase: number
}

interface RefMismatch {
  field: string
  code: string
  label: string
  source: string
  candidate: string
  message: string
}

interface RefCandidate {
  product: RefProduct
  availability: RefAvailability
  match: { exact: boolean; matchReasons: string[]; mismatches: RefMismatch[] }
  substitution: { eligible: boolean; blockers: Array<{ code: string; message: string }> }
}

interface RefOverview {
  product: RefProduct
  availability: RefAvailability
}

interface RefResult {
  mode: 'product' | 'search'
  businessDate: string
  source?: RefOverview
  exactMatches: RefCandidate[]
  nearMatches: RefCandidate[]
  groups?: Array<{ source: RefOverview; exactMatches: RefCandidate[]; nearMatches: RefCandidate[] }>
  totalSourcesMatched?: number
  counts: { exact: number; near: number; substitutable: number }
  rules: { exactMatch: string[]; substitution: string[]; notes: string[] }
}

interface RxLineOption {
  id: string
  product_id: string
  product?: { id: string; skuCode?: string; name: string; strength: string | null; packLabel?: string } | null
  authorized_qty_base: number
  fulfilled_qty_base: number
  remaining_qty_base: number
  match_status?: string
  verified?: boolean
  verified_at?: string | null
}

interface RxOption {
  id: string
  reference?: string
  rx_date: string
  status: string
  patient_name?: string
  prescriber_name?: string
  lines: RxLineOption[]
}

interface RxSubstitution {
  id: string
  status: 'requested' | 'prescriber_approved' | 'verified' | 'rejected' | 'cancelled'
  prescription: { id: string; reference: string | null; rxDate: string; prescriberName: string; prescriberRegNo: string | null; status: string }
  prescriptionLineId: string
  originalProductId: string
  replacementProductId: string
  originalProduct: RefProduct & { availabilityAtRequest?: RefAvailability }
  replacementProduct: RefProduct & { availabilityAtRequest?: RefAvailability }
  reason: string | null
  matchBasis: { reasons: string[] }
  requestedByName: string | null
  requestedAt: string
  prescriberApproval: { method: string; reference: string; approvedAt: string; notes: string | null; recordedByName: string | null; recordedAt: string | null } | null
  verification: { verifiedByName: string | null; verifiedAt: string | null; note: string | null } | null
  rejection: { rejectedByName: string | null; rejectedAt: string | null; reason: string | null } | null
  dispenses: Array<{ saleId: string; saleLineId: string; invoiceNo: string; qtyBase: number; businessDate: string | null; createdAt: string }>
  nextStep: string
}

const APPROVAL_METHODS: Array<{ value: string; label: string }> = [
  { value: 'phone', label: 'Phone call' },
  { value: 'whatsapp', label: 'WhatsApp message' },
  { value: 'sms', label: 'SMS' },
  { value: 'email', label: 'Email' },
  { value: 'in_person', label: 'In person' },
  { value: 'written', label: 'Written note / prescription' },
  { value: 'other', label: 'Other documented method' },
]

const SUB_STATUS_TONE: Record<string, 'neutral' | 'good' | 'warn' | 'bad' | 'info'> = {
  requested: 'warn',
  prescriber_approved: 'info',
  verified: 'good',
  rejected: 'bad',
  cancelled: 'neutral',
}

function approvalMethodLabel(value: string | null | undefined): string {
  return APPROVAL_METHODS.find((m) => m.value === value)?.label ?? value ?? '—'
}

function localDateTimeInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function defaultApprovalLocal(): string {
  return localDateTimeInput(new Date(Date.now() - 5 * 60 * 1000))
}

function compositionText(product: Pick<RefProduct, 'composition'> | null | undefined): string {
  if (!product?.composition?.length) return 'Composition not recorded'
  return product.composition.map((c) => `${c.ingredient}${c.strength ? ` ${c.strength}` : ''}`).join(' + ')
}

function productLabel(product: { name: string; strength?: string | null; skuCode?: string } | null | undefined): string {
  if (!product) return '—'
  return `${product.name}${product.strength ? ` · ${product.strength}` : ''}`
}

function priceText(av: RefAvailability): string {
  if (av.mrpFromPaise === null) return 'No saleable lots — price unavailable'
  const range = av.mrpFromPaise === av.mrpToPaise ? formatMoney(av.mrpFromPaise) : `${formatMoney(av.mrpFromPaise)} – ${formatMoney(av.mrpToPaise)}`
  return `${range} MRP / ${av.packLabel}${av.mrpPerBaseFromPaise !== null ? ` · ${formatMoney(av.mrpPerBaseFromPaise)} per ${av.packSizeBase > 1 ? 'base unit' : 'unit'} (derived)` : ''}`
}

function AvailabilitySummary({ av, sourceAv, compact }: { av: RefAvailability; sourceAv?: RefAvailability; compact?: boolean }) {
  return (
    <div className={`comp-avail ${compact ? 'comp-avail-compact' : ''}`}>
      <div>
        <span className="comp-avail-label">Saleable stock</span>
        {av.saleableQtyBase > 0 ? (
          <strong data-testid="availability-qty">{av.saleableQtyBase} base units · {av.lotCount} lot{av.lotCount === 1 ? '' : 's'}</strong>
        ) : (
          <strong className="comp-out">Out of stock</strong>
        )}
        {av.nearestExpiry && <span className="pos-muted"> nearest expiry {formatBusinessDate(av.nearestExpiry)}</span>}
      </div>
      <div>
        <span className="comp-avail-label">Price comparison</span>
        <span>{priceText(av)}</span>
        {sourceAv && sourceAv.mrpFromPaise !== null && av.mrpFromPaise !== null && (
          <span className="pos-muted"> · source {formatMoney(sourceAv.mrpFromPaise)}</span>
        )}
      </div>
    </div>
  )
}

/** One substitution request card: prescriber-approval capture -> separate pharmacist verification -> dispense guidance. */
function SubstitutionCard({ sub, onChanged }: { sub: RxSubstitution; onChanged: () => Promise<void> | void }) {
  const [method, setMethod] = useState('phone')
  const [reference, setReference] = useState('')
  const [approvedAt, setApprovedAt] = useState(defaultApprovalLocal())
  const [approvalNotes, setApprovalNotes] = useState('')
  const [verifyNote, setVerifyNote] = useState('')
  const [rejectReason, setRejectReason] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')

  const act = async (kind: string, run: () => Promise<unknown>, done: string) => {
    setBusy(kind)
    setError('')
    setSuccess('')
    try {
      await run()
      setSuccess(done)
      await onChanged()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const recordApproval = () =>
    act(
      'approval',
      async () => {
        const iso = new Date(approvedAt).toISOString()
        await api(`/composition-reference/substitutions/${sub.id}/prescriber-approval`, {
          method: 'POST',
          body: { method, reference: reference.trim(), approvedAt: iso, notes: approvalNotes.trim() || null },
        })
      },
      'Documented prescriber approval recorded. A separate pharmacist verification is still required before dispensing.',
    )

  const verify = () =>
    act(
      'verify',
      () => api(`/composition-reference/substitutions/${sub.id}/verify`, { method: 'POST', body: { note: verifyNote.trim() || null } }),
      'Substitution verified by the pharmacist. The counter may now bill the chosen replacement against this prescription.',
    )

  const reject = () =>
    act('reject', () => api(`/composition-reference/substitutions/${sub.id}/reject`, { method: 'POST', body: { reason: rejectReason.trim() } }), 'Substitution rejected and retained as evidence.')

  const terminal = sub.status === 'verified' || sub.status === 'rejected' || sub.status === 'cancelled'

  return (
    <article className="comp-sub-card" data-testid={`substitution-card-${sub.id}`} aria-labelledby={`comp-sub-${sub.id}`}>
      <div className="comp-sub-head">
        <div>
          <div className="eyebrow">Rx substitution · {shortId(sub.id)}</div>
          <h3 id={`comp-sub-${sub.id}`}>
            {productLabel(sub.originalProduct)} <span className="comp-arrow">→</span> {productLabel(sub.replacementProduct)}{' '}
            <StatusPill tone={SUB_STATUS_TONE[sub.status] ?? 'neutral'}>
              <span data-testid="substitution-status">{titleCase(sub.status.replace('_', ' '))}</span>
            </StatusPill>
          </h3>
          <p className="pos-hint">
            Original request {formatDateTime(sub.requestedAt)} by {sub.requestedByName ?? 'pharmacist'} · {sub.reason || 'No reason recorded'} · Prescriber: {sub.prescription.prescriberName}
          </p>
        </div>
      </div>

      <div className="comp-sub-compare" data-testid="substitution-compare">
        <div>
          <span className="comp-avail-label">Original prescribed product (kept on the Rx)</span>
          <strong>{productLabel(sub.originalProduct)}</strong>
          <div className="pos-muted">{compositionText(sub.originalProduct)} · {sub.originalProduct.route} · {sub.originalProduct.dosageForm} · {sub.originalProduct.releaseType}</div>
        </div>
        <div>
          <span className="comp-avail-label">Chosen replacement (dispensed)</span>
          <strong>{productLabel(sub.replacementProduct)}</strong>
          <div className="pos-muted">{compositionText(sub.replacementProduct)} · {sub.replacementProduct.route} · {sub.replacementProduct.dosageForm} · {sub.replacementProduct.releaseType}</div>
        </div>
      </div>
      <div className="comp-match-reasons comp-match-reasons-small">
        <strong>Why it matched:</strong>{' '}
        {sub.matchBasis.reasons.map((reason) => (
          <span key={reason} className="comp-reason-chip">
            <Icon name="check" size={12} /> {reason}
          </span>
        ))}
      </div>

      <div className="comp-steps">
        <div className={`comp-step ${sub.prescriberApproval ? 'comp-step-done' : ''}`}>
          <span className="comp-step-no">1</span>
          <div>
            <strong>Prescriber approval</strong>
            {sub.prescriberApproval ? (
              <div className="pos-muted">
                Documented: {approvalMethodLabel(sub.prescriberApproval.method)} · ref {sub.prescriberApproval.reference} · approved {formatDateTime(sub.prescriberApproval.approvedAt)}
                {sub.prescriberApproval.notes ? ` · ${sub.prescriberApproval.notes}` : ''} · recorded by {sub.prescriberApproval.recordedByName ?? 'pharmacist'}
              </div>
            ) : (
              <div className="pos-muted">Not yet documented — capture how and when the prescriber approved the chosen product.</div>
            )}
          </div>
        </div>
        <div className={`comp-step ${sub.verification ? 'comp-step-done' : ''}`}>
          <span className="comp-step-no">2</span>
          <div>
            <strong>Pharmacist verification</strong>
            {sub.verification ? (
              <div className="pos-muted">
                Verified by {sub.verification.verifiedByName ?? 'pharmacist'} · {formatDateTime(sub.verification.verifiedAt ?? '')}
                {sub.verification.note ? ` · ${sub.verification.note}` : ''}
              </div>
            ) : (
              <div className="pos-muted">Not yet verified — a pharmacist must independently verify the matching replacement.</div>
            )}
          </div>
        </div>
        <div className={`comp-step ${sub.status === 'verified' ? 'comp-step-done' : ''}`}>
          <span className="comp-step-no">3</span>
          <div>
            <strong>Dispense with retained reference</strong>
            {sub.dispenses.length > 0 ? (
              <div className="pos-muted">
                Dispensed on {sub.dispenses.map((d) => `${d.invoiceNo} (${d.qtyBase} base)`).join(', ')}. The prescription line and each invoice keep this substitution reference.
              </div>
            ) : (
              <div className="pos-muted">No dispense yet. Counter billing accepts the chosen product only after step 2; the original Rx line is consumed while both references are retained.</div>
            )}
          </div>
        </div>
      </div>

      {error && (
        <Alert tone="error" title="Substitution action failed" onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}
      {success && (
        <Alert tone="success" onDismiss={() => setSuccess('')}>
          {success}
        </Alert>
      )}

      {sub.status === 'requested' && (
        <div className="comp-action-box">
          <h4 className="pos-mini-heading">Record documented prescriber approval</h4>
          <p className="pos-hint">Record the real approval evidence: method, verifiable reference (call log / message / written note) and when it was given. This is not pharmacist verification.</p>
          <div className="comp-form-grid">
            <div className="field">
              <label htmlFor={`approval-method-${sub.id}`}>Approval method</label>
              <select id={`approval-method-${sub.id}`} data-testid="approval-method" value={method} onChange={(e) => setMethod(e.target.value)}>
                {APPROVAL_METHODS.map((m) => (
                  <option key={m.value} value={m.value}>{m.label}</option>
                ))}
              </select>
            </div>
            <Field label="Approval reference (required)" name={`approval-ref-${sub.id}`} value={reference} onChange={setReference} placeholder="e.g. call log / WhatsApp message / written note ref" maxLength={160} />
            <Field label="Approved at (local date & time)" name={`approval-at-${sub.id}`} type="datetime-local" value={approvedAt} onChange={setApprovedAt} />
            <Field label="Notes (optional)" name={`approval-notes-${sub.id}`} value={approvalNotes} onChange={setApprovalNotes} placeholder="What exactly did the prescriber approve?" maxLength={500} />
          </div>
          <div className="form-actions">
            <button type="button" className="btn btn-primary" data-testid="approval-submit" disabled={busy !== '' || !reference.trim()} onClick={() => void recordApproval()}>
              {busy === 'approval' ? <Spinner size={15} /> : <Icon name="shield" size={15} />} {busy === 'approval' ? 'Recording…' : 'Record prescriber approval'}
            </button>
          </div>
        </div>
      )}

      {sub.status === 'prescriber_approved' && (
        <div className="comp-action-box">
          <h4 className="pos-mini-heading">Pharmacist verification &amp; authorization</h4>
          <p className="pos-hint">Prescriber approval is documented. Independently confirm the replacement is the verified exact-composition product before authorizing it for dispensing.</p>
          <Field label="Verification note (optional)" name={`verify-note-${sub.id}`} value={verifyNote} onChange={setVerifyNote} placeholder="What did you check?" maxLength={500} />
          <div className="form-actions">
            <button type="button" className="btn btn-primary" data-testid="verify-submit" disabled={busy !== ''} onClick={() => void verify()}>
              {busy === 'verify' ? <Spinner size={15} /> : <Icon name="check" size={15} />} {busy === 'verify' ? 'Verifying…' : 'Verify & authorize substitution'}
            </button>
          </div>
        </div>
      )}

      {sub.status === 'rejected' && sub.rejection && (
        <Alert tone="warning" title="Substitution rejected">
          {sub.rejection.reason} · rejected by {sub.rejection.rejectedByName ?? 'pharmacist'} at {formatDateTime(sub.rejection.rejectedAt ?? '')}. A fresh request can be created once a replacement is agreed.
        </Alert>
      )}

      {!terminal && (
        <details className="comp-reject-details">
          <summary>Reject / cancel this request</summary>
          <div className="comp-reject-row">
            <Field label="Rejection reason (required)" name={`reject-reason-${sub.id}`} value={rejectReason} onChange={setRejectReason} placeholder="Why is this substitution not going ahead?" maxLength={500} />
            <button type="button" className="btn btn-danger btn-sm" data-testid="reject-submit" disabled={busy !== '' || !rejectReason.trim()} onClick={() => void reject()}>
              {busy === 'reject' ? <Spinner size={14} /> : <Icon name="close" size={14} />} Reject substitution
            </button>
          </div>
        </details>
      )}
    </article>
  )
}

export default function CompositionReferencePage({ user, navigate }: CompositionReferencePageProps) {
  const canUse = user.permissions.includes('rx.verify')
  const [query, setQuery] = useState('')
  const [qResult, setQResult] = useState<RefResult | null>(null)
  const [result, setResult] = useState<RefResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [sourceProductId, setSourceProductId] = useState('')
  const [rxOptions, setRxOptions] = useState<RxOption[]>([])
  const [rxLoading, setRxLoading] = useState(false)
  const [selectedRxId, setSelectedRxId] = useState('')
  const [selectedRx, setSelectedRx] = useState<RxOption | null>(null)
  const [selectedLineId, setSelectedLineId] = useState('')
  const [requestReason, setRequestReason] = useState('')
  const [subs, setSubs] = useState<RxSubstitution[]>([])
  const [subsLoading, setSubsLoading] = useState(false)
  const [requestingId, setRequestingId] = useState('')
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')
  const [showRules, setShowRules] = useState(false)
  const resultRef = useRef<HTMLElement | null>(null)
  const subsRef = useRef<HTMLElement | null>(null)

  const selectedLine = useMemo(() => selectedRx?.lines.find((line) => line.id === selectedLineId) ?? null, [selectedRx, selectedLineId])
  const contextLine = selectedLine ?? null

  const loadReference = useCallback(async (productId: string) => {
    if (!productId) return
    setLoading(true)
    setError('')
    try {
      const data = await api<RefResult>(`/composition-reference/search?productId=${encodeURIComponent(productId)}`)
      setResult({ ...data, mode: 'product', source: data.source, exactMatches: data.exactMatches ?? [], nearMatches: data.nearMatches ?? [] })
      setSourceProductId(productId)
      setQResult(null)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }, [])

  const loadPrescription = useCallback(async (rxId: string, preferredLineId?: string) => {
    if (!rxId) {
      setSelectedRx(null)
      setSelectedLineId('')
      return
    }
    try {
      const rx = await api<RxOption>(`/prescriptions/${encodeURIComponent(rxId)}`)
      setSelectedRx(rx)
      const matched = rx.lines.filter((line) => line.match_status === 'matched')
      const chosen = rx.lines.find((line) => line.id === preferredLineId && line.match_status === 'matched') ?? matched[0] ?? rx.lines[0] ?? null
      if (chosen) {
        setSelectedLineId(chosen.id)
        await loadReference(chosen.product_id)
      }
    } catch (err) {
      setError(errorMessage(err))
    }
  }, [loadReference])

  const loadSubs = useCallback(async (rxId: string) => {
    if (!rxId) {
      setSubs([])
      return
    }
    setSubsLoading(true)
    try {
      const data = await api<{ items: RxSubstitution[] }>(`/composition-reference/substitutions?prescriptionId=${encodeURIComponent(rxId)}&limit=100`)
      setSubs(data.items)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setSubsLoading(false)
    }
  }, [])

  // Deep link from a prescription line: /composition-reference?productId=...&prescriptionId=...&lineId=...
  useEffect(() => {
    if (!canUse) return
    const params = new URLSearchParams(window.location.search)
    const pId = params.get('prescriptionId') ?? ''
    const lId = params.get('lineId') ?? ''
    const productId = params.get('productId') ?? ''
    let cancelled = false
    const boot = async () => {
      setRxLoading(true)
      try {
        const list = await api<{ items: RxOption[] }>('/prescriptions?limit=100')
        if (cancelled) return
        setRxOptions(list.items)
      } catch (err) {
        if (!cancelled) setError(errorMessage(err))
      } finally {
        if (!cancelled) setRxLoading(false)
      }
      if (pId) {
        setSelectedRxId(pId)
        await loadPrescription(pId, lId || undefined)
        await loadSubs(pId)
      } else if (productId) {
        await loadReference(productId)
      }
    }
    void boot()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canUse])

  const syncUrl = (productId: string, rxId: string, lineId: string) => {
    const params = new URLSearchParams()
    if (productId) params.set('productId', productId)
    if (rxId) params.set('prescriptionId', rxId)
    if (lineId) params.set('lineId', lineId)
    const qs = params.toString()
    const url = `/composition-reference${qs ? `?${qs}` : ''}`
    if (`${window.location.pathname}${window.location.search}` !== url) window.history.replaceState(null, '', url)
  }

  const inspectSource = async (productId: string, rxId = selectedRxId, lineId = selectedLineId) => {
    setNotice('')
    await loadReference(productId)
    syncUrl(productId, rxId, lineId)
  }

  const runSearch = async (event?: React.FormEvent) => {
    event?.preventDefault()
    const term = query.trim()
    if (term.length < 2) {
      setError('Enter at least two characters — a medicine name, SKU, ingredient or strength.')
      return
    }
    setLoading(true)
    setError('')
    setQResult(null)
    try {
      const data = await api<RefResult>(`/composition-reference/search?q=${encodeURIComponent(term)}`)
      setQResult(data)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setLoading(false)
    }
  }

  const chooseRx = async (rxId: string) => {
    setSelectedRxId(rxId)
    setNotice('')
    setActionError('')
    setRequestReason('')
    if (!rxId) {
      setSelectedRx(null)
      setSelectedLineId('')
      setSubs([])
      syncUrl(sourceProductId, '', '')
      return
    }
    await loadPrescription(rxId)
    await loadSubs(rxId)
    const rx = rxOptions.find((item) => item.id === rxId) ?? null
    const line = rx?.lines.find((l) => l.match_status === 'matched') ?? rx?.lines[0]
    if (line) syncUrl(line.product_id, rxId, line.id)
  }

  const chooseLine = async (lineId: string) => {
    setSelectedLineId(lineId)
    setNotice('')
    setActionError('')
    const line = selectedRx?.lines.find((item) => item.id === lineId)
    if (line) {
      await loadReference(line.product_id)
      syncUrl(line.product_id, selectedRxId, lineId)
    }
  }

  const refreshAfterSubChange = async () => {
    if (selectedRxId) {
      await loadSubs(selectedRxId)
      await loadPrescription(selectedRxId, selectedLineId || undefined)
    }
  }

  const requestSubstitution = async (candidate: RefCandidate) => {
    if (!selectedRxId || !selectedLineId || !selectedLine) {
      setActionError('Select a prescription and a matched line above before requesting an Rx substitution. You can still compare references without a prescription — nothing is swapped automatically.')
      return
    }
    setRequestingId(candidate.product.id)
    setActionError('')
    setNotice('')
    try {
      const created = await api<RxSubstitution>('/composition-reference/substitutions', {
        method: 'POST',
        body: {
          prescriptionId: selectedRxId,
          prescriptionLineId: selectedLineId,
          replacementProductId: candidate.product.id,
          reason: requestReason.trim() || null,
        },
      })
      setRequestReason('')
      await loadSubs(selectedRxId)
      await loadPrescription(selectedRxId, selectedLineId)
      syncUrl(candidate.product.id, selectedRxId, selectedLineId)
      setNotice(`Substitution request ${shortId(created.id)} created for ${candidate.product.name}. Capture the documented prescriber approval, then separately verify it as a pharmacist.`)
      window.setTimeout(() => subsRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' }), 80)
    } catch (err) {
      setActionError(errorMessage(err))
    } finally {
      setRequestingId('')
    }
  }

  if (!canUse) {
    return (
      <div className="pos-page composition-page">
        <PageHeader eyebrow="MD-06 · Pharmacist only" title="Composition reference &amp; Rx substitution" description="Reference lookup and Rx substitution are restricted to the pharmacist role." />
        <Alert tone="error" title="Pharmacist-only workspace">
          Composition reference lookup and Rx substitution require <code>rx.verify</code>. Ask the pharmacist to compare references or record a substitution; it is never an automatic product swap.
        </Alert>
      </div>
    )
  }

  const candidates = result?.exactMatches ?? []
  const near = result?.nearMatches ?? []
  const showResult = result && result.mode === 'product' && result.source

  return (
    <div className="pos-page composition-page" data-testid="composition-page">
      <PageHeader
        eyebrow="MD-06 · P1 · Pharmacist only (rx.verify)"
        title="Composition reference &amp; Rx substitution"
        description="Compare same-composition alternatives by active ingredient, strength, route, form and release characteristics — with stock and price — then run a documented prescriber-approved and pharmacist-verified Rx substitution. Lookup is read-only: no automatic Rx product swap."
        actions={
          <div className="pos-head-actions">
            <button type="button" className="btn btn-secondary" onClick={() => navigate('/prescriptions')}>
              <Icon name="prescriptions" size={16} /> Prescriptions
            </button>
            <button type="button" className="btn btn-secondary" onClick={() => setShowRules((v) => !v)} aria-expanded={showRules}>
              <Icon name="info" size={16} /> Matching rules
            </button>
          </div>
        }
      />

      <Alert tone="info" title="Reference search is pharmacist-only and never swaps a prescription">
        Searching or comparing references only reads the catalogue and stock — no product, price, prescription or stock changes. A different product can be dispensed only against an Rx substitution with documented prescriber approval <em>and</em> separate pharmacist verification.
      </Alert>

      {showRules && (
        <section className="panel comp-rules" aria-label="Matching and substitution rules">
          <h3 className="pos-mini-heading">Exact reference rules</h3>
          <ul className="comp-rule-list">
            {result?.rules.exactMatch?.map((rule) => <li key={rule}>{rule}</li>) ?? (
              <li>Exact matches require equivalent active ingredients and per-ingredient strengths, overall strength, route, dosage form and release characteristics.</li>
            )}
          </ul>
          <h3 className="pos-mini-heading">Permitted Rx substitution</h3>
          <ul className="comp-rule-list">
            {result?.rules.substitution?.map((rule) => <li key={rule}>{rule}</li>) ?? (
              <li>Only exact matches can be requested; the replacement must be active, verified, schedule-preserving and not Schedule X/NDPS. Prescriber approval + pharmacist verification are both required before dispensing.</li>
            )}
          </ul>
          <p className="pos-hint">Synthetic fixtures are configured by the store; no real-drug legal claims are made by this workspace.</p>
        </section>
      )}

      {error && (
        <Alert tone="error" title="Reference lookup failed" onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}
      {actionError && (
        <Alert tone="error" title="Substitution action blocked" onDismiss={() => setActionError('')}>
          {actionError}
        </Alert>
      )}
      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}

      <section className="panel comp-search-panel" aria-labelledby="comp-search-heading">
        <div className="comp-search-head">
          <div>
            <span className="eyebrow">Step 1 · Find a reference</span>
            <h2 id="comp-search-heading">Search a medicine, then compare exact composition references</h2>
            <p className="panel-sub">Search by name, SKU, generic ingredient or strength. Different strength, route, form or release formulation never appears as an exact match — it is shown separately as a near miss with the mismatch reason.</p>
          </div>
        </div>
        <form className="comp-search-form" onSubmit={(e) => void runSearch(e)}>
          <label htmlFor="composition-q">Search medicine by name, SKU, ingredient or strength</label>
          <div className="comp-search-row">
            <input
              id="composition-q"
              data-testid="composition-search-input"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="e.g. MD06 Para 500 or synthetic paracetamol"
              maxLength={120}
            />
            <button type="submit" className="btn btn-primary" data-testid="composition-search-submit" disabled={loading}>
              {loading ? <Spinner size={15} /> : <Icon name="search" size={15} />} Search references
            </button>
          </div>
        </form>
        {rxLoading && <p className="pos-hint"><Spinner size={13} /> Loading prescriptions for substitution context…</p>}
        {qResult && qResult.mode === 'search' && (
          <div className="comp-group-list" data-testid="composition-search-groups">
            <p className="pos-hint">
              {qResult.groups?.length ?? 0} composition group{(qResult.groups?.length ?? 0) === 1 ? '' : 's'} for “{query.trim()}” ({qResult.counts.exact} exact reference{(qResult.counts.exact ?? 0) === 1 ? '' : 's'}). Choose a source product to inspect exact and near matches.
            </p>
            {(qResult.groups ?? []).length === 0 && <p className="pos-hint">No products matched that search. Try a shorter name, SKU or ingredient.</p>}
            {(qResult.groups ?? []).map((group) => (
              <button
                key={group.source.product.id}
                type="button"
                className="comp-group-card"
                data-testid={`composition-group-${group.source.product.id}`}
                onClick={() => void inspectSource(group.source.product.id)}
              >
                <div>
                  <strong>{group.source.product.name}</strong> · {group.source.product.strength ?? '—'} · {group.source.product.dosageForm ?? '—'} / {group.source.product.route ?? '—'} / {group.source.product.releaseType ?? '—'}
                  <div className="pos-muted">{compositionText(group.source.product)} · SKU {group.source.product.skuCode}</div>
                </div>
                <div className="comp-group-counts">
                  <StatusPill tone={group.exactMatches.length > 0 ? 'good' : 'neutral'}>{group.exactMatches.length} exact</StatusPill>
                  <StatusPill tone="neutral">{group.nearMatches.length} near</StatusPill>
                  <span className="comp-linklike">Inspect matches <Icon name="arrowRight" size={13} /></span>
                </div>
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="panel comp-rx-context" aria-labelledby="comp-rx-heading" data-testid="composition-rx-context">
        <div className="comp-search-head">
          <div>
            <span className="eyebrow">Step 2 · Prescription context (for substitution only)</span>
            <h2 id="comp-rx-heading">Choose the prescription line that a replacement would be dispensed against</h2>
            <p className="panel-sub">Reference comparison works without a prescription. Requesting a substitution needs a matched prescription line; the original prescribed product stays on the prescription and invoice, and the chosen replacement is recorded separately.</p>
          </div>
        </div>
        <div className="comp-context-grid">
          <div className="field">
            <label htmlFor="composition-prescription-select">Prescription</label>
            <select
              id="composition-prescription-select"
              data-testid="composition-prescription-select"
              value={selectedRxId}
              onChange={(event) => void chooseRx(event.target.value)}
            >
              <option value="">No prescription selected — reference lookup only</option>
              {rxOptions.map((rx) => (
                <option key={rx.id} value={rx.id}>
                  {rx.reference ?? `Rx ${shortId(rx.id)}`} · {rx.patient_name ?? 'Patient'} · {titleCase(rx.status)} · {rx.rx_date} · {rx.prescriber_name ?? 'Prescriber'}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor="composition-line-select">Prescription line</label>
            <select
              id="composition-line-select"
              data-testid="composition-line-select"
              value={selectedLineId}
              onChange={(event) => void chooseLine(event.target.value)}
              disabled={!selectedRx}
            >
              {!selectedRx && <option value="">Select a prescription first</option>}
              {selectedRx?.lines.map((line) => (
                <option key={line.id} value={line.id}>
                  {productLabel(line.product) || line.product_id} · {line.match_status ?? 'unverified'} · {line.remaining_qty_base} base remaining
                </option>
              ))}
            </select>
          </div>
        </div>
        {selectedRx && selectedLine && (
          <div className="comp-context-summary" data-testid="composition-context-summary">
            <div>
              <span className="comp-avail-label">Prescription</span>
              <strong>{selectedRx.reference ?? shortId(selectedRx.id)}</strong> · {selectedRx.patient_name ?? 'Patient'} · {selectedRx.prescriber_name ?? 'Prescriber'} · <StatusPill tone={selectedRx.status === 'verified' || selectedRx.status === 'partially_fulfilled' ? 'good' : 'warn'}>{titleCase(selectedRx.status)}</StatusPill>
            </div>
            <div>
              <span className="comp-avail-label">Original prescribed product (source)</span>
              <strong>{productLabel(selectedLine.product)}</strong> · match {selectedLine.match_status ?? 'unverified'} · remaining {selectedLine.remaining_qty_base} base
              {selectedRx.status === 'captured' && <span className="pos-muted"> · prescription still awaits pharmacist verification before dispensing</span>}
            </div>
            <div className="comp-reason-field">
              <label htmlFor="composition-request-reason">Substitution request reason (optional)</label>
              <input
                id="composition-request-reason"
                data-testid="composition-request-reason"
                value={requestReason}
                onChange={(event) => setRequestReason(event.target.value)}
                placeholder="e.g. source brand unavailable; same-composition alternative proposed"
                maxLength={500}
              />
            </div>
          </div>
        )}
        {!selectedRx && (
          <p className="pos-hint">
            <Icon name="info" size={14} /> No prescription selected. You can search and compare references below; the “Request substitution” action stays unavailable until a prescription and matched line are chosen. Deep-linking from a prescription line fills this automatically.
          </p>
        )}
        {selectedRx && selectedLine && (selectedLine.match_status !== 'matched') && (
          <Alert tone="warning" title="This line is not matched">
            Correction is required in the prescription workspace before it can be considered for substitution.
          </Alert>
        )}
      </section>

      {loading && !result && (
        <section className="panel comp-loading" aria-live="polite">
          <Spinner size={18} /> Looking up composition references…
        </section>
      )}

      {showResult && result.source && (
        <section className="panel comp-result" ref={resultRef} aria-labelledby="comp-result-heading" data-testid="composition-result">
          <div className="comp-source-head">
            <div>
              <span className="eyebrow">Source product · exact reference basis</span>
              <h2 id="comp-result-heading">
                {result.source.product.name} <span className="comp-strength">{result.source.product.strength ?? '—'}</span>
              </h2>
              <p className="pos-muted">
                {result.source.product.brand ?? 'No brand'} · SKU {result.source.product.skuCode} · {compositionText(result.source.product)}
                <br />
                {result.source.product.dosageForm ?? '—'} · {result.source.product.route ?? '—'} · {result.source.product.releaseType ?? '—'} · Schedule {String(result.source.product.schedule ?? '—').toUpperCase()} · classification {result.source.product.classificationVerified ? 'verified' : 'unverified'} · {result.source.product.status}
              </p>
            </div>
            <div className="comp-source-side">
              <AvailabilitySummary av={result.source.availability} />
              <div className="comp-count-row">
                <span data-testid="exact-count"><StatusPill tone={result.counts.exact > 0 ? 'good' : 'warn'}>{result.counts.exact} exact</StatusPill></span>
                <StatusPill tone="neutral">{result.counts.near} near miss{result.counts.near === 1 ? '' : 'es'}</StatusPill>
                <StatusPill tone={result.counts.substitutable > 0 ? 'info' : 'neutral'}>{result.counts.substitutable} permitted replacement{result.counts.substitutable === 1 ? '' : 's'}</StatusPill>
              </div>
              {sourceProductId !== (selectedLine?.product_id ?? '') && selectedLine && (
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => void inspectSource(selectedLine.product_id, selectedRxId, selectedLineId)}>
                  <Icon name="refresh" size={14} /> Compare against the selected prescription’s product
                </button>
              )}
            </div>
          </div>

          <section className="comp-match-section" data-testid="composition-exact-list" aria-labelledby="comp-exact-heading">
            <div className="comp-section-head">
              <div>
                <span className="eyebrow">Exact matches only</span>
                <h3 id="comp-exact-heading">Equivalent active ingredients, strength, route, form &amp; release</h3>
              </div>
              <span className="pos-hint">{result.counts.exact === 0 ? 'No exact reference match — nothing here can be substituted.' : 'Select a permitted exact match to request and document an Rx substitution.'}</span>
            </div>
            {candidates.length === 0 ? (
              <div className="comp-empty" data-testid="composition-no-exact">
                <Icon name="alert" size={20} />
                <div>
                  <strong>No exact composition reference match.</strong>
                  <p className="pos-hint">This product has no active alternative with equivalent active ingredients, strength, route, dosage form and release characteristics. A different strength or release formulation is never an exact match, so no substitution can be requested for it.</p>
                </div>
              </div>
            ) : (
              <div className="comp-match-grid">
                {candidates.map((candidate) => (
                  <article key={candidate.product.id} className={`comp-match-card ${candidate.substitution.eligible ? 'comp-match-eligible' : 'comp-match-blocked'}`} data-testid={`composition-match-${candidate.product.id}`}>
                    <div className="comp-match-card-head">
                      <div>
                        <h4>
                          {candidate.product.name} <span className="comp-strength">{candidate.product.strength ?? '—'}</span>
                        </h4>
                        <div className="pos-muted">
                          {candidate.product.brand ?? 'No brand'} · SKU {candidate.product.skuCode} · {candidate.product.dosageForm} / {candidate.product.route} / {candidate.product.releaseType}
                        </div>
                      </div>
                      <StatusPill tone={candidate.substitution.eligible ? 'good' : 'warn'}>
                        {candidate.substitution.eligible ? 'Substitution permitted' : 'Reference only'}
                      </StatusPill>
                    </div>
                    <div className="comp-compare-grid">
                      <div>
                        <span className="comp-avail-label">Composition</span>
                        <strong>{compositionText(candidate.product)}</strong>
                        <div className="pos-muted">Schedule {String(candidate.product.schedule ?? '—').toUpperCase()} · prescription {candidate.product.prescriptionRequired ? 'required' : 'not required'} · classification {candidate.product.classificationVerified ? 'verified' : 'unverified'} · {candidate.product.status}</div>
                      </div>
                      <AvailabilitySummary av={candidate.availability} sourceAv={result.source!.availability} compact />
                    </div>
                    <div className="comp-match-reasons">
                      <strong>Why it matched:</strong>
                      {candidate.match.matchReasons.map((reason) => (
                        <span key={reason} className="comp-reason-chip"><Icon name="check" size={12} /> {reason}</span>
                      ))}
                    </div>
                    {candidate.substitution.blockers.length > 0 && (
                      <div className="comp-blockers" data-testid={`blockers-${candidate.product.id}`}>
                        <strong>Why this exact reference cannot be substituted:</strong>
                        <ul>
                          {candidate.substitution.blockers.map((blocker) => (
                            <li key={blocker.code}><code>{blocker.code}</code> {blocker.message}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    <div className="comp-match-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        data-testid={`request-substitution-${candidate.product.id}`}
                        disabled={!candidate.substitution.eligible || requestingId !== '' || !selectedRx || !selectedLine}
                        title={!selectedRx || !selectedLine ? 'Select a prescription and matched line above to request a substitution' : !candidate.substitution.eligible ? 'This reference is not permitted for Rx substitution' : undefined}
                        onClick={() => void requestSubstitution(candidate)}
                      >
                        {requestingId === candidate.product.id ? <Spinner size={14} /> : <Icon name="shield" size={14} />} {requestingId === candidate.product.id ? 'Requesting…' : 'Request substitution'}
                      </button>
                      {!candidate.substitution.eligible && <span className="pos-hint">Reference only — not permitted as a replacement.</span>}
                      {candidate.substitution.eligible && (!selectedRx || !selectedLine) && <span className="pos-hint">Select a prescription line to request this substitution.</span>}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>

          {near.length > 0 && (
            <section className="comp-match-section comp-near-section" data-testid="composition-near-list" aria-labelledby="comp-near-heading">
              <div className="comp-section-head">
                <div>
                  <span className="eyebrow">Near misses — reference only</span>
                  <h3 id="comp-near-heading">Same ingredient name(s), but NOT equivalent</h3>
                </div>
                <span className="pos-hint">These are never exact matches and can never be requested as a substitution. The mismatch reason explains why.</span>
              </div>
              <div className="table-wrap">
                <table className="data-table comp-near-table">
                  <thead>
                    <tr>
                      <th>Product</th>
                      <th>Different strength / route / form / release</th>
                      <th>Why it is not an exact match</th>
                      <th>Stock &amp; price</th>
                    </tr>
                  </thead>
                  <tbody>
                    {near.map((candidate) => (
                      <tr key={candidate.product.id} data-testid={`near-match-${candidate.product.id}`}>
                        <td>
                          <strong>{candidate.product.name}</strong> · {candidate.product.strength ?? '—'}
                          <div className="pos-muted">SKU {candidate.product.skuCode} · {candidate.product.dosageForm} / {candidate.product.route} / {candidate.product.releaseType}</div>
                        </td>
                        <td>
                          {candidate.match.mismatches.map((m) => (
                            <div key={m.code} className="comp-mismatch-line">
                              <code>{m.code}</code> {m.message}
                            </div>
                          ))}
                        </td>
                        <td>
                          {candidate.match.mismatches.map((m) => (
                            <div key={m.field}>
                              <span className="comp-avail-label">{m.label}</span> source <strong>{m.source}</strong> → candidate <strong>{m.candidate}</strong>
                            </div>
                          ))}
                        </td>
                        <td>
                          <AvailabilitySummary av={candidate.availability} compact />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </section>
      )}

      {selectedRxId && (
        <section className="panel comp-subs-section" ref={subsRef} aria-labelledby="comp-subs-heading" data-testid="composition-subs-section">
          <div className="comp-section-head">
            <div>
              <span className="eyebrow">Step 3 · Documented Rx substitution workflow</span>
              <h3 id="comp-subs-heading">Substitution requests for {selectedRx?.reference ?? shortId(selectedRxId)}</h3>
              <p className="pos-hint">Request → documented prescriber approval → separate pharmacist verification → dispense with the reference retained on the prescription and invoice. A replacement without both approvals is blocked at the sale gate.</p>
            </div>
            <StatusPill tone={subs.length > 0 ? 'info' : 'neutral'}>{subs.length} request{subs.length === 1 ? '' : 's'}</StatusPill>
          </div>
          {subsLoading && <p className="pos-hint"><Spinner size={13} /> Loading substitution requests…</p>}
          {!subsLoading && subs.length === 0 && (
            <p className="pos-hint">No substitution requests for this prescription yet. Choose a permitted exact match above and use “Request substitution”. Original prescribed products dispense normally without a substitution.</p>
          )}
          <div className="comp-sub-list">
            {subs.map((sub) => (
              <SubstitutionCard key={sub.id} sub={sub} onChanged={refreshAfterSubChange} />
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
