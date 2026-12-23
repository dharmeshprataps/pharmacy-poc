import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import type { User } from '../api'
import { api, errorMessage, formatBusinessDate, formatDateTime, todayIso } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { shortId, statusTone, titleCase } from '../pos'

interface PrescriptionsPageProps {
  user: User
  navigate?: (to: string) => void
}

interface RxSubstitutionRef {
  id: string
  status: string
  prescriptionLineId: string
  originalProductId: string
  replacementProductId: string
  originalProduct?: { name?: string; strength?: string | null; skuCode?: string } | null
  replacementProduct?: { name?: string; strength?: string | null; skuCode?: string } | null
  reason?: string | null
  requestedByName?: string | null
  requestedAt?: string
  prescriberApproval?: { method: string; reference: string; approvedAt: string; notes?: string | null; recordedByName?: string | null; recordedAt?: string | null } | null
  verification?: { verifiedByName?: string | null; verifiedAt?: string | null; note?: string | null } | null
  rejection?: { rejectedByName?: string | null; rejectedAt?: string | null; reason?: string | null } | null
  dispenses?: Array<{ saleId: string; saleLineId: string; invoiceNo: string; qtyBase: number; businessDate?: string | null; createdAt?: string }>
}

const RX_SUB_METHOD_LABELS: Record<string, string> = {
  phone: 'phone call',
  whatsapp: 'WhatsApp message',
  sms: 'SMS',
  email: 'email',
  in_person: 'in person',
  written: 'written note',
  other: 'other documented method',
}

function rxSubMethodLabel(value: string | null | undefined): string {
  return value ? RX_SUB_METHOD_LABELS[value] ?? value : '—'
}

function rxSubTone(status: string): 'neutral' | 'good' | 'warn' | 'bad' | 'info' {
  if (status === 'verified') return 'good'
  if (status === 'prescriber_approved') return 'info'
  if (status === 'requested') return 'warn'
  if (status === 'rejected') return 'bad'
  return 'neutral'
}

interface ProductRef {
  id: string
  skuCode: string
  name: string
  strength: string | null
  packLabel: string
}

interface RxLine {
  id: string
  product_id: string
  product?: { id: string; skuCode?: string; name: string; strength: string | null; packLabel: string } | null
  prescribed_text?: string | null
  authorized_qty_base: number
  fulfilled_qty_base: number
  remaining_qty_base: number
  refills_allowed: number
  refills_used: number
  match_status?: string
  verified?: boolean
  verified_at?: string | null
  verified_by?: string | null
  total_authorized_qty_base?: number
  substitutions?: RxSubstitutionRef[]
}

interface RxAttachment {
  id: string
  mime: string
  filename: string | null
  sizeBytes: number
  sha256?: string
  retentionUntil: string | null
  createdAt?: string
}

interface RxRecord {
  id: string
  status: string
  rx_date: string
  access: 'full' | 'status'
  reference?: string
  patient_name?: string
  patient_age?: number | null
  patient_gender?: string | null
  patient_phone?: string | null
  patient_address?: string | null
  prescriber_name?: string
  prescriber_reg_no?: string | null
  prescriber_address?: string | null
  notes?: string | null
  verified_at?: string | null
  verified_by?: string | null
  created_at?: string
  created_by?: string
  attachment?: RxAttachment | null
  line_count?: number
  substitutions?: RxSubstitutionRef[]
  lines: RxLine[]
}

interface RxListResponse {
  items: RxRecord[]
  total: number
  limit: number
  offset: number
}

interface RxFilters {
  q: string
  status: string
  from: string
  to: string
}

interface H1EntryRow {
  id: string
  entry_date: string
  patient_name: string
  patient_address?: string | null
  prescriber_name: string
  prescriber_address?: string | null
  drug_name: string
  strength?: string | null
  quantity_base: number
  batch_no: string
  invoice_no: string
  prescription_ref: string
}

interface AttachmentPreview {
  url: string
  mime: string
  filename: string
}

function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/**
 * Attachment MIME allowlist, aligned with the server's saveAttachment
 * allowlist (image/jpeg, image/png, image/webp, application/pdf). The input's
 * `accept` attribute is advisory only, so every selected/opened attachment is
 * re-checked here; anything else is refused rather than turned into a
 * same-origin blob link.
 */
const ATTACHMENT_MIME_ALLOWLIST = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'] as const
const ATTACHMENT_TYPE_ERROR = 'Only JPEG, PNG, WebP or PDF attachments are accepted.'

function isAllowedAttachmentMime(mime: string | null | undefined): boolean {
  return (ATTACHMENT_MIME_ALLOWLIST as readonly string[]).includes((mime ?? '').trim().toLowerCase())
}

function initialVerifySelection(rx: RxRecord): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const line of rx.lines) {
    if (line.match_status === 'matched' && !line.verified_at && !line.verified) out[line.id] = true
  }
  return out
}

export default function PrescriptionsPage({ user, navigate }: PrescriptionsPageProps) {
  const canFull = user.permissions.includes('rx.read')
  const canVerify = user.permissions.includes('rx.verify')
  const canAttachment = user.permissions.includes('rx.attachment.read')
  const canExport = user.permissions.includes('rx.export')

  const [products, setProducts] = useState<ProductRef[]>([])
  const [items, setItems] = useState<RxRecord[]>([])
  const [total, setTotal] = useState(0)
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState('')
  const [filters, setFilters] = useState<RxFilters>({ q: '', status: '', from: '', to: '' })

  const [selectedId, setSelectedId] = useState('')
  const [selected, setSelected] = useState<RxRecord | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [verifySelected, setVerifySelected] = useState<Record<string, boolean>>({})
  const [verifyBusy, setVerifyBusy] = useState(false)

  const [captureOpen, setCaptureOpen] = useState(false)
  const [notice, setNotice] = useState('')
  const [actionError, setActionError] = useState('')

  const [attachmentBusy, setAttachmentBusy] = useState(false)
  const [attachmentPreview, setAttachmentPreview] = useState<AttachmentPreview | null>(null)

  const [h1From, setH1From] = useState('')
  const [h1To, setH1To] = useState('')
  const [h1Items, setH1Items] = useState<H1EntryRow[] | null>(null)
  const [h1Count, setH1Count] = useState<number | null>(null)
  const [h1Loading, setH1Loading] = useState(false)
  const [h1Exporting, setH1Exporting] = useState(false)
  const [h1Error, setH1Error] = useState('')
  const [h1Notice, setH1Notice] = useState('')

  const detailRef = useRef<HTMLElement | null>(null)

  const productMap = useMemo(() => {
    const map = new Map<string, ProductRef>()
    for (const product of products) map.set(product.id, product)
    return map
  }, [products])

  const productName = useCallback(
    (line: RxLine) => line.product?.name ?? productMap.get(line.product_id)?.name ?? `Product ${shortId(line.product_id)}`,
    [productMap],
  )

  async function loadList(next: RxFilters) {
    setListLoading(true)
    setListError('')
    try {
      const params = new URLSearchParams({ limit: '50' })
      if (next.status) params.set('status', next.status)
      if (next.from) params.set('from', next.from)
      if (next.to) params.set('to', next.to)
      if (next.q.trim()) params.set('q', next.q.trim())
      const res = await api<RxListResponse>(`/prescriptions?${params.toString()}`)
      setItems(res.items)
      setTotal(res.total)
    } catch (error) {
      setListError(errorMessage(error))
      setItems([])
      setTotal(0)
    } finally {
      setListLoading(false)
    }
  }

  useEffect(() => {
    void loadList(filters)
    void (async () => {
      try {
        const res = await api<{ items: ProductRef[] }>('/products?status=active&limit=200')
        setProducts(res.items)
      } catch {
        setProducts([])
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  async function openPrescription(id: string) {
    setSelectedId(id)
    setSelected(null)
    setDetailError('')
    setActionError('')
    setAttachmentPreview(null)
    setVerifySelected({})
    setDetailLoading(true)
    try {
      const res = await api<RxRecord>(`/prescriptions/${id}`)
      setSelected(res)
      setVerifySelected(initialVerifySelection(res))
      window.setTimeout(() => detailRef.current?.scrollIntoView({ block: 'start', behavior: 'auto' }), 60)
    } catch (error) {
      setDetailError(errorMessage(error))
    } finally {
      setDetailLoading(false)
    }
  }

  function submitFilters(event: FormEvent) {
    event.preventDefault()
    void loadList(filters)
  }

  function clearFilters() {
    const next: RxFilters = { q: '', status: '', from: '', to: '' }
    setFilters(next)
    void loadList(next)
  }

  async function verifyLines() {
    if (!selected || verifyBusy || !canVerify) return
    setActionError('')
    const lineIds = selected.lines.filter((line) => verifySelected[line.id] && !line.verified_at && !line.verified).map((line) => line.id)
    if (lineIds.length === 0) {
      setActionError('Select at least one unverified matched line to verify.')
      return
    }
    setVerifyBusy(true)
    try {
      const res = await api<RxRecord>(`/prescriptions/${selected.id}/verify`, { method: 'POST', body: { lineIds } })
      setSelected(res)
      setVerifySelected(initialVerifySelection(res))
      setNotice(`Verified ${lineIds.length} line${lineIds.length === 1 ? '' : 's'} · prescription status is now ${titleCase(res.status)}. The lines can now be dispensed in Counter billing.`)
      void loadList(filters)
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      setVerifyBusy(false)
    }
  }

  async function viewAttachment(rx: RxRecord) {
    if (attachmentBusy) return
    setAttachmentBusy(true)
    setActionError('')
    try {
      const res = await api<{ base64: string; attachment: { mime: string; filename?: string | null } }>(`/prescriptions/${rx.id}/attachment`)
      const mime = (res.attachment.mime ?? '').trim().toLowerCase()
      // Defence in depth: never create a same-origin blob preview for a MIME
      // outside the image/PDF allowlist, even if an unexpected record reaches the API.
      if (!isAllowedAttachmentMime(mime)) {
        if (attachmentPreview?.url) URL.revokeObjectURL(attachmentPreview.url)
        setAttachmentPreview(null)
        setActionError('Unsupported attachment type — only JPEG, PNG, WebP or PDF attachments can be opened.')
        return
      }
      const binary = atob(res.base64)
      const bytes = new Uint8Array(binary.length)
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
      const blob = new Blob([bytes], { type: mime })
      if (attachmentPreview?.url) URL.revokeObjectURL(attachmentPreview.url)
      setAttachmentPreview({ url: URL.createObjectURL(blob), mime, filename: res.attachment.filename ?? 'prescription-attachment' })
      setNotice('Protected attachment opened; the access was written to the audit trail.')
    } catch (error) {
      setActionError(errorMessage(error))
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function loadH1() {
    if (h1Loading) return
    setH1Loading(true)
    setH1Error('')
    setH1Notice('')
    try {
      const params = new URLSearchParams({ format: 'json' })
      if (h1From) params.set('from', h1From)
      if (h1To) params.set('to', h1To)
      const res = await api<{ items: H1EntryRow[]; count: number }>(`/h1-register?${params.toString()}`)
      setH1Items(res.items)
      setH1Count(res.count)
      setH1Notice(`H1 register read (${res.count} entr${res.count === 1 ? 'y' : 'ies'}); the read was written to the audit trail.`)
    } catch (error) {
      setH1Error(errorMessage(error))
      setH1Items(null)
    } finally {
      setH1Loading(false)
    }
  }

  async function exportH1Csv() {
    if (h1Exporting || !canExport) return
    setH1Exporting(true)
    setH1Error('')
    setH1Notice('')
    try {
      const params = new URLSearchParams({ format: 'csv' })
      if (h1From) params.set('from', h1From)
      if (h1To) params.set('to', h1To)
      let response: Response
      try {
        response = await fetch(`/api/h1-register?${params.toString()}`, { credentials: 'same-origin' })
      } catch {
        throw new Error('The local workspace server is not reachable. Check that the Pharmacy app is running on this PC.')
      }
      const text = await response.text()
      if (!response.ok) {
        let message = 'The H1 register could not be exported.'
        try {
          const payload = JSON.parse(text) as { error?: { message?: string } }
          if (payload.error?.message) message = payload.error.message
        } catch {
          /* leave the generic message */
        }
        throw new Error(message)
      }
      const blob = new Blob([text], { type: 'text/csv;charset=utf-8' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `h1-register${h1From ? `-from-${h1From}` : ''}${h1To ? `-to-${h1To}` : ''}.csv`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      setH1Notice(`H1 register CSV exported${h1Count !== null ? ` (${h1Count} entries)` : ''}; the export was written to the audit trail.`)
    } catch (error) {
      setH1Error(errorMessage(error))
    } finally {
      setH1Exporting(false)
    }
  }

  const allLinesVerified = selected !== null && selected.lines.length > 0 && selected.lines.every((line) => Boolean(line.verified_at) || Boolean(line.verified))
  const showVerify = selected !== null && selected.access === 'full' && selected.status !== 'fulfilled' && selected.status !== 'rejected' && !allLinesVerified

  return (
    <div className="pos-page prescriptions-page">
      <PageHeader
        eyebrow="RX-01 – RX-04"
        title="Prescription workspace"
        description="Capture the prescription record, match lines to the dispensed product and quantity, have a pharmacist verify each line, and export the Schedule H1 register."
        actions={
          <div className="pos-head-actions">
            <button type="button" className="btn btn-secondary" onClick={() => void loadList(filters)}>
              <Icon name="refresh" size={16} /> Refresh
            </button>
            <button type="button" className="btn btn-primary" onClick={() => setCaptureOpen((open) => !open)}>
              <Icon name={captureOpen ? 'close' : 'plus'} size={16} /> {captureOpen ? 'Close capture' : 'New prescription'}
            </button>
          </div>
        }
      />

      {!canFull && (
        <Alert tone="info" title="Status-only view for counter staff">
          The API returns a status-only projection to your role: patient, prescriber, reference and attachment details are hidden. You can capture a new prescription; a pharmacist
          must verify its lines before restricted items can be dispensed.
        </Alert>
      )}

      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {actionError && (
        <Alert tone="error" onDismiss={() => setActionError('')}>
          {actionError}
        </Alert>
      )}

      {captureOpen && (
        <RxCaptureForm
          products={products}
          onCancel={() => setCaptureOpen(false)}
          onCaptured={async (created, reference) => {
            setCaptureOpen(false)
            await loadList(filters)
            await openPrescription(created.id)
            setNotice(
              canFull
                ? `Prescription ${reference} captured. Select the matched lines and have a pharmacist verify them before dispensing.`
                : `Prescription ${reference} captured. Counter roles see status only; a pharmacist must verify before dispensing.`,
            )
          }}
        />
      )}

      <section className="panel pos-list-panel" aria-labelledby="rx-list-heading">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Prescription register</span>
            <h3 id="rx-list-heading">Captured prescriptions</h3>
            <p className="panel-sub">
              {canFull
                ? 'Full records for prescription readers, newest first. Search by patient, prescriber or reference.'
                : 'Status-only list for counter roles. Patient and prescriber search is available to prescription readers only.'}
            </p>
          </div>
          <span className="panel-count" aria-label={`${total} matching prescriptions`}>{total}</span>
        </div>

        <form className="pos-filter-grid pos-rx-filter-grid" onSubmit={submitFilters} noValidate>
          {canFull ? (
            <Field label="Search patient, prescriber or reference" name="rxQ" value={filters.q} onChange={(value) => setFilters((prev) => ({ ...prev, q: value }))} placeholder="e.g. Rx reference or patient name" />
          ) : (
            <div className="field">
              <label htmlFor="rx-q-disabled">Search patient, prescriber or reference</label>
              <input id="rx-q-disabled" type="text" value="" placeholder="Not available to counter roles" disabled aria-describedby="rx-q-disabled-hint" />
              <span className="field-hint" id="rx-q-disabled-hint">
                Patient and prescriber search needs rx.read.
              </span>
            </div>
          )}
          <div className="field">
            <label htmlFor="rx-status-filter">Prescription status</label>
            <select id="rx-status-filter" value={filters.status} onChange={(event) => setFilters((prev) => ({ ...prev, status: event.target.value }))}>
              <option value="">All statuses</option>
              <option value="captured">Captured</option>
              <option value="verified">Verified</option>
              <option value="partially_fulfilled">Partially fulfilled</option>
              <option value="fulfilled">Fulfilled</option>
              <option value="rejected">Rejected</option>
            </select>
          </div>
          <Field label="Rx date from" name="rxFrom" type="date" value={filters.from} onChange={(value) => setFilters((prev) => ({ ...prev, from: value }))} />
          <Field label="Rx date to" name="rxTo" type="date" value={filters.to} onChange={(value) => setFilters((prev) => ({ ...prev, to: value }))} />
          <div className="pos-filter-actions">
            <button type="submit" className="btn btn-primary">
              <Icon name="search" size={15} /> Search
            </button>
            <button type="button" className="btn btn-secondary" onClick={clearFilters}>
              Clear
            </button>
          </div>
        </form>

        {listError && (
          <Alert tone="error" title="Prescriptions could not be loaded" onDismiss={() => setListError('')}>
            {listError}
          </Alert>
        )}

        {listLoading ? (
          <p className="pos-loading-note">
            <Spinner size={16} /> Loading prescriptions…
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table pos-rx-table">
              <thead>
                <tr>
                  {canFull ? (
                    <>
                      <th>Reference</th>
                      <th>Rx date</th>
                      <th>Patient</th>
                      <th>Prescriber</th>
                      <th>Status</th>
                      <th>Lines / remaining</th>
                    </>
                  ) : (
                    <>
                      <th>Prescription</th>
                      <th>Rx date</th>
                      <th>Status</th>
                      <th>Lines / remaining</th>
                    </>
                  )}
                  <th />
                </tr>
              </thead>
              <tbody>
                {items.length === 0 ? (
                  <tr>
                    <td colSpan={canFull ? 7 : 5} className="empty-cell">
                      No prescriptions match these filters. Capture one with “New prescription” or clear the filters.
                    </td>
                  </tr>
                ) : (
                  items.map((item) => {
                    const remaining = item.lines.reduce((sum, line) => sum + Number(line.remaining_qty_base ?? 0), 0)
                    return (
                      <tr key={item.id} className={selectedId === item.id ? 'pos-row-selected' : ''}>
                        {canFull ? (
                          <>
                            <td>
                              <strong>{item.reference ?? '—'}</strong>
                              <div className="pos-muted">ID {shortId(item.id)}</div>
                            </td>
                            <td>{formatBusinessDate(item.rx_date)}</td>
                            <td>
                              {item.patient_name ?? '—'}
                              {item.patient_age !== null && item.patient_age !== undefined ? ` · ${item.patient_age}` : ''}
                            </td>
                            <td>
                              {item.prescriber_name ?? '—'}
                              {item.prescriber_reg_no ? <div className="pos-muted">Reg {item.prescriber_reg_no}</div> : null}
                            </td>
                          </>
                        ) : (
                          <>
                            <td>
                              <strong>Rx {shortId(item.id)}</strong>
                              <div className="pos-muted">Status-only projection</div>
                            </td>
                            <td>{formatBusinessDate(item.rx_date)}</td>
                          </>
                        )}
                        <td>
                          <StatusPill tone={statusTone(item.status)}>{titleCase(item.status)}</StatusPill>
                        </td>
                        <td>
                          {item.lines.length} line{item.lines.length === 1 ? '' : 's'}
                          <div className="pos-muted">{remaining} base remaining</div>
                        </td>
                        <td className="table-actions">
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            aria-label={`Open prescription ${item.reference ?? shortId(item.id)}`}
                            onClick={() => void openPrescription(item.id)}
                          >
                            Open
                          </button>
                        </td>
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
        <p className="pos-list-count">
          {total} prescription{total === 1 ? '' : 's'} match the current filters · newest first
        </p>
      </section>

      {detailLoading && (
        <section className="panel pos-detail-loading" aria-live="polite">
          <Spinner size={18} /> Loading prescription…
        </section>
      )}
      {detailError && (
        <Alert tone="error" title="Prescription detail could not be loaded" onDismiss={() => setDetailError('')}>
          {detailError}
        </Alert>
      )}

      {selected && !detailLoading && (
        <section className="panel pos-detail-panel" id="rx-detail" data-testid="rx-detail" ref={detailRef} aria-labelledby="rx-detail-heading">
          <div className="pos-detail-head">
            <div>
              <span className="eyebrow">Prescription detail · {selected.access === 'full' ? 'full record' : 'status-only projection'}</span>
              <h2 id="rx-detail-heading">
                Rx {selected.access === 'full' ? selected.reference : shortId(selected.id)}{' '}
                <StatusPill tone={statusTone(selected.status)}>
                  <span data-testid="rx-status">{titleCase(selected.status)}</span>
                </StatusPill>
              </h2>
              <p className="panel-sub">
                Rx date {formatBusinessDate(selected.rx_date)} · ID {shortId(selected.id)}
                {selected.created_at ? ` · captured ${formatDateTime(selected.created_at)}` : ''}
              </p>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setSelected(null); setSelectedId(''); setAttachmentPreview(null); setActionError('') }}>
              <Icon name="close" size={14} /> Close record
            </button>
          </div>

          {selected.access === 'status' ? (
            <>
              <Alert tone="info" title="Status-only view">
                Patient, prescriber, reference and attachment details are hidden for your role. A pharmacist can read the full record and verify lines.
              </Alert>
              <dl className="pos-meta-grid">
                <div>
                  <dt>Rx date</dt>
                  <dd>{formatBusinessDate(selected.rx_date)}</dd>
                </div>
                <div>
                  <dt>Lines</dt>
                  <dd>{selected.lines.length}</dd>
                </div>
                <div>
                  <dt>Verification</dt>
                  <dd>{allLinesVerified ? 'All lines verified by a pharmacist' : 'Awaiting pharmacist verification'}</dd>
                </div>
                <div>
                  <dt>Dispensing</dt>
                  <dd>{selected.status === 'fulfilled' ? 'Fully dispensed' : selected.status === 'partially_fulfilled' ? 'Partially dispensed' : 'Not yet dispensed'}</dd>
                </div>
              </dl>
            </>
          ) : (
            <>
              <dl className="pos-meta-grid">
                <div>
                  <dt>Patient</dt>
                  <dd>
                    {selected.patient_name ?? '—'}
                    {selected.patient_age !== null && selected.patient_age !== undefined ? ` · ${selected.patient_age} yrs` : ''}
                    {selected.patient_gender ? ` · ${selected.patient_gender}` : ''}
                    {selected.patient_phone ? ` · ${selected.patient_phone}` : ''}
                  </dd>
                </div>
                <div>
                  <dt>Prescriber</dt>
                  <dd>
                    {selected.prescriber_name ?? '—'}
                    {selected.prescriber_reg_no ? ` · Reg ${selected.prescriber_reg_no}` : ''}
                  </dd>
                </div>
                <div>
                  <dt>Prescription reference</dt>
                  <dd>{selected.reference ?? '—'}</dd>
                </div>
                <div>
                  <dt>Verified</dt>
                  <dd>
                    {selected.verified_at
                      ? `${formatDateTime(selected.verified_at)} · ${shortId(selected.verified_by)}`
                      : 'Not yet verified — a pharmacist must verify the matched lines'}
                  </dd>
                </div>
              </dl>
              {selected.notes && (
                <p className="pos-rx-notes">
                  <strong>Notes:</strong> {selected.notes}
                </p>
              )}
            </>
          )}

          <section className="pos-detail-section">
            <h3 className="pos-mini-heading">Authorised lines &amp; fulfilment</h3>
            <div className="table-wrap">
              <table className="data-table pos-rx-lines">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Product</th>
                    <th>Match</th>
                    <th className="pos-num">Authorised / fill</th>
                    <th className="pos-num">Total authorised</th>
                    <th className="pos-num">Fulfilled</th>
                    <th className="pos-num">Remaining</th>
                    <th>Refills</th>
                    <th>Verified</th>
                  </tr>
                </thead>
                <tbody>
                  {selected.lines.map((line, index) => {
                    const totalAuthorized = line.total_authorized_qty_base ?? line.authorized_qty_base * (1 + Math.max(0, line.refills_allowed))
                    const verified = Boolean(line.verified_at) || Boolean(line.verified)
                    return (
                      <tr key={line.id}>
                        <td>{index + 1}</td>
                        <td>
                          <strong>{productName(line)}</strong>
                          {line.prescribed_text ? <div className="pos-muted">Prescribed: {line.prescribed_text}</div> : null}
                          {line.substitutions && line.substitutions.length > 0 && (
                            <div className="comp-rx-line-subs">
                              {line.substitutions.map((sub) => (
                                <div key={sub.id} className="pos-muted">
                                  <StatusPill tone={rxSubTone(sub.status)}>{titleCase(sub.status.replace('_', ' '))}</StatusPill>{' '}
                                  {sub.originalProduct?.name ?? 'Original'} → {sub.replacementProduct?.name ?? 'Replacement'}
                                  {sub.dispenses && sub.dispenses.length > 0 ? ` · ${sub.dispenses.length} dispense${sub.dispenses.length === 1 ? '' : 's'}` : ''}
                                </div>
                              ))}
                            </div>
                          )}
                          {canVerify && selected.access === 'full' && line.match_status === 'matched' && selected.status !== 'fulfilled' && navigate && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm comp-rx-link"
                              data-testid={`rx-composition-link-${line.id}`}
                              onClick={() => navigate(`/composition-reference?productId=${encodeURIComponent(line.product_id)}&prescriptionId=${encodeURIComponent(selected.id)}&lineId=${encodeURIComponent(line.id)}`)}
                            >
                              <Icon name="shield" size={13} /> Composition reference &amp; substitution
                            </button>
                          )}
                        </td>
                        <td>
                          <StatusPill tone={line.match_status === 'matched' ? 'good' : 'bad'}>{titleCase(line.match_status ?? 'unverified')}</StatusPill>
                        </td>
                        <td className="pos-num">{line.authorized_qty_base} base</td>
                        <td className="pos-num">{totalAuthorized} base</td>
                        <td className="pos-num">{line.fulfilled_qty_base} base</td>
                        <td className="pos-num">
                          <strong>{line.remaining_qty_base} base</strong>
                        </td>
                        <td>
                          {line.refills_used} / {line.refills_allowed} used
                        </td>
                        <td>
                          {verified ? (
                            <>
                              <StatusPill tone="good">Verified</StatusPill>
                              {line.verified_at ? <div className="pos-muted">{formatDateTime(line.verified_at)}</div> : null}
                            </>
                          ) : (
                            <StatusPill tone="warn">Unverified</StatusPill>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <p className="pos-hint">
              Total authorised = authorised qty per fill × (1 + refills). Remaining is cumulative across fills; dispensing is blocked by the API when a line is unverified, mismatched or exhausted.
            </p>
          </section>

          {showVerify && (
            <section className="pos-verify-box" aria-labelledby="rx-verify-heading">
              <h3 className="pos-mini-heading" id="rx-verify-heading">
                Pharmacist verification
              </h3>
              {canVerify ? (
                <>
                  <p className="pos-hint">
                    Confirm the product, strength and quantity against the prescription, then verify the selected lines. Lines flagged mismatch or unverified cannot be verified until
                    they are corrected; partial verification is allowed.
                  </p>
                  <ul className="pos-verify-lines">
                    {selected.lines.map((line, index) => {
                      const verified = Boolean(line.verified_at) || Boolean(line.verified)
                      const selectable = line.match_status === 'matched' && !verified
                      return (
                        <li key={line.id}>
                          <label className="checkbox-row">
                            <input
                              type="checkbox"
                              checked={Boolean(verifySelected[line.id])}
                              disabled={!selectable}
                              aria-label={`Verify line ${index + 1} (${productName(line)})`}
                              onChange={(event) => setVerifySelected((prev) => ({ ...prev, [line.id]: event.target.checked }))}
                            />
                            <span>
                              Line {index + 1} · {productName(line)} · {line.match_status === 'matched' ? 'matched' : `flagged ${line.match_status}`}
                              {verified ? ' · already verified' : ''}
                              {line.match_status !== 'matched' && !verified ? ' · blocked until corrected' : ''}
                            </span>
                          </label>
                        </li>
                      )
                    })}
                  </ul>
                  <div className="form-actions">
                    <button type="button" className="btn btn-primary" disabled={verifyBusy} onClick={() => void verifyLines()}>
                      {verifyBusy ? <Spinner size={15} /> : <Icon name="check" size={15} />} {verifyBusy ? 'Verifying…' : 'Verify selected lines'}
                    </button>
                  </div>
                </>
              ) : (
                <p className="pos-hint">
                  <Icon name="shield" size={14} /> Verification requires the pharmacist role (<code>rx.verify</code>). Your role can read this record but cannot verify its lines.
                </p>
              )}
            </section>
          )}
          {allLinesVerified && selected.access === 'full' && selected.status !== 'fulfilled' && (
            <p className="pos-hint">
              <Icon name="check" size={14} /> All lines are pharmacist-verified. The prescription can now be selected in Counter billing to dispense the remaining quantity.
            </p>
          )}

          {selected.access === 'full' && (
            <section className="pos-detail-section" data-testid="rx-substitutions" aria-labelledby="rx-subs-heading">
              <h3 className="pos-mini-heading" id="rx-subs-heading">
                MD-06 composition substitutions
              </h3>
              {selected.substitutions && selected.substitutions.length > 0 ? (
                <>
                  <p className="pos-hint">
                    Original request + chosen replacement + prescriber approval + pharmacist verification + dispense references are retained here. The original prescribed product stays on the line; invoices keep the substitution reference.
                  </p>
                  <div className="comp-sub-list">
                    {selected.substitutions.map((sub) => (
                      <article key={sub.id} className="comp-sub-card" data-testid={`rx-substitution-${sub.id}`}>
                        <div className="comp-sub-head">
                          <div>
                            <span className="eyebrow">Rx substitution · {shortId(sub.id)} · requested {sub.requestedAt ? formatDateTime(sub.requestedAt) : '—'}{sub.requestedByName ? ` by ${sub.requestedByName}` : ''}</span>
                            <h4>
                              {sub.originalProduct?.name ?? 'Original product'} {sub.originalProduct?.strength ? `· ${sub.originalProduct.strength}` : ''} <span className="comp-arrow">→</span> {sub.replacementProduct?.name ?? 'Chosen replacement'} {sub.replacementProduct?.strength ? `· ${sub.replacementProduct.strength}` : ''}{' '}
                              <StatusPill tone={rxSubTone(sub.status)}>{titleCase(sub.status.replace('_', ' '))}</StatusPill>
                            </h4>
                            {sub.reason ? <div className="pos-muted">Reason: {sub.reason}</div> : null}
                          </div>
                        </div>
                        <div className="comp-sub-compare">
                          <div>
                            <span className="comp-avail-label">Original request (prescribed)</span>
                            <strong>{sub.originalProduct?.name ?? '—'} {sub.originalProduct?.strength ?? ''}</strong>
                            <div className="pos-muted">SKU {sub.originalProduct?.skuCode ?? '—'} · retained on the prescription line</div>
                          </div>
                          <div>
                            <span className="comp-avail-label">Chosen product (dispensed if fulfilled)</span>
                            <strong>{sub.replacementProduct?.name ?? '—'} {sub.replacementProduct?.strength ?? ''}</strong>
                            <div className="pos-muted">SKU {sub.replacementProduct?.skuCode ?? '—'} · linked via substitution reference</div>
                          </div>
                        </div>
                        <div className="comp-sub-evidence">
                          <div>
                            <strong>Documented prescriber approval</strong>
                            {sub.prescriberApproval ? (
                              <div className="pos-muted">
                                {rxSubMethodLabel(sub.prescriberApproval.method)} · ref {sub.prescriberApproval.reference} · approved {formatDateTime(sub.prescriberApproval.approvedAt)}
                                {sub.prescriberApproval.notes ? ` · ${sub.prescriberApproval.notes}` : ''} · recorded {sub.prescriberApproval.recordedAt ? formatDateTime(sub.prescriberApproval.recordedAt) : '—'}{sub.prescriberApproval.recordedByName ? ` by ${sub.prescriberApproval.recordedByName}` : ''}
                              </div>
                            ) : (
                              <div className="pos-muted">Not yet documented.</div>
                            )}
                          </div>
                          <div>
                            <strong>Pharmacist verification</strong>
                            {sub.verification ? (
                              <div className="pos-muted">
                                Verified {sub.verification.verifiedAt ? formatDateTime(sub.verification.verifiedAt) : '—'}{sub.verification.verifiedByName ? ` by ${sub.verification.verifiedByName}` : ''}
                                {sub.verification.note ? ` · ${sub.verification.note}` : ''}
                              </div>
                            ) : (
                              <div className="pos-muted">Not yet verified.</div>
                            )}
                          </div>
                          <div>
                            <strong>Retained dispense references</strong>
                            {sub.dispenses && sub.dispenses.length > 0 ? (
                              <div className="pos-muted">
                                {sub.dispenses.map((d) => (
                                  <div key={d.saleLineId}>
                                    Invoice {d.invoiceNo} · {d.qtyBase} base · {d.createdAt ? formatDateTime(d.createdAt) : ''}
                                  </div>
                                ))}
                              </div>
                            ) : (
                              <div className="pos-muted">No dispense against this substitution yet.</div>
                            )}
                          </div>
                        </div>
                        {sub.rejection && (
                          <Alert tone="warning" title="Substitution rejected">
                            {sub.rejection.reason} · {sub.rejection.rejectedAt ? formatDateTime(sub.rejection.rejectedAt) : ''}{sub.rejection.rejectedByName ? ` by ${sub.rejection.rejectedByName}` : ''}
                          </Alert>
                        )}
                        {canVerify && navigate && selected.status !== 'fulfilled' && (
                          <div className="form-actions">
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              data-testid={`rx-open-substitution-${sub.id}`}
                              onClick={() => navigate(`/composition-reference?productId=${encodeURIComponent(sub.replacementProductId)}&prescriptionId=${encodeURIComponent(selected.id)}&lineId=${encodeURIComponent(sub.prescriptionLineId)}`)}
                            >
                              <Icon name="shield" size={14} /> Open substitution in composition reference
                            </button>
                          </div>
                        )}
                      </article>
                    ))}
                  </div>
                </>
              ) : (
                <p className="pos-hint">
                  <Icon name="info" size={14} /> No substitution requests for this prescription. The prescribed product dispenses normally. To compare same-composition alternatives (not an automatic swap), use “Composition reference &amp; substitution” on a matched line: a replacement requires documented prescriber approval and separate pharmacist verification before billing.
                </p>
              )}
            </section>
          )}
          {selected.access === 'full' && (
            <section className="pos-detail-section" data-testid="rx-attachment">
              <h3 className="pos-mini-heading">Protected attachment</h3>
              {selected.attachment ? (
                <>
                  <p className="pos-hint">
                    {selected.attachment.filename ?? 'Prescription image'} · {selected.attachment.mime} · {Math.max(1, Math.round((selected.attachment.sizeBytes ?? 0) / 1024))} KB · retained until{' '}
                    {selected.attachment.retentionUntil ? formatBusinessDate(selected.attachment.retentionUntil) : '—'} · encrypted at rest
                  </p>
                  {canAttachment ? (
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => void viewAttachment(selected)} disabled={attachmentBusy}>
                      {attachmentBusy ? <Spinner size={14} /> : <Icon name="eye" size={15} />} Open protected attachment
                    </button>
                  ) : (
                    <p className="pos-hint">Attachment access requires rx.attachment.read (pharmacist).</p>
                  )}
                  {attachmentPreview && (
                    <div className="pos-attachment-preview" data-testid="attachment-preview">
                      {attachmentPreview.mime.startsWith('image/') ? (
                        <img src={attachmentPreview.url} alt={`Prescription attachment ${attachmentPreview.filename}`} />
                      ) : attachmentPreview.mime === 'application/pdf' ? (
                        <iframe title="Prescription attachment" src={attachmentPreview.url} className="pos-receipt-frame" />
                      ) : (
                        <p className="pos-line-issue" role="status">
                          <Icon name="alert" size={14} /> Unsupported attachment type — this file cannot be previewed safely.
                        </p>
                      )}
                      <p className="pos-hint">Opened {attachmentPreview.filename}; the decryption access was audited.</p>
                    </div>
                  )}
                </>
              ) : (
                <p className="pos-empty-note">No attachment was stored with this prescription.</p>
              )}
            </section>
          )}
        </section>
      )}

      {canFull && (
        <section className="panel pos-h1-panel" aria-labelledby="h1-heading">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">RX-03 · Schedule H1</span>
              <h3 id="h1-heading">H1 register &amp; inspection export</h3>
              <p className="panel-sub">
                Chronological posted-sale H1 entries from the local ledger. Reads and exports are audited; voided sales are excluded. CSV cells starting with a formula trigger are neutralised.
              </p>
            </div>
            <StatusPill tone="info">{h1Count === null ? 'Not loaded' : `${h1Count} entr${h1Count === 1 ? 'y' : 'ies'}`}</StatusPill>
          </div>
          <div className="pos-h1-controls">
            <Field label="H1 from date" name="h1From" type="date" value={h1From} onChange={setH1From} />
            <Field label="H1 to date" name="h1To" type="date" value={h1To} onChange={setH1To} />
            <div className="pos-h1-actions">
              <button type="button" className="btn btn-primary" onClick={() => void loadH1()} disabled={h1Loading}>
                {h1Loading ? <Spinner size={15} /> : <Icon name="search" size={15} />} Load H1 register
              </button>
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => void exportH1Csv()}
                disabled={!canExport || h1Exporting}
                title={canExport ? 'Download the filtered H1 register as CSV (audited)' : 'CSV export requires rx.export'}
              >
                {h1Exporting ? <Spinner size={15} /> : <Icon name="invoices" size={15} />} Export H1 CSV
              </button>
            </div>
          </div>
          {!canExport && <p className="pos-hint">CSV export requires rx.export. Your role can read the register on this screen only.</p>}
          {h1Error && (
            <Alert tone="error" onDismiss={() => setH1Error('')}>
              {h1Error}
            </Alert>
          )}
          {h1Notice && (
            <Alert tone="success" onDismiss={() => setH1Notice('')}>
              {h1Notice}
            </Alert>
          )}
          {h1Items !== null &&
            (h1Items.length === 0 ? (
              <p className="pos-empty-note">No Schedule H1 supplies were recorded for this period. H1 entries are created only when a verified prescription for an H1 product is dispensed.</p>
            ) : (
              <div className="table-wrap">
                <table className="data-table pos-h1-table">
                  <thead>
                    <tr>
                      <th>Entry date</th>
                      <th>Patient</th>
                      <th>Prescriber</th>
                      <th>Drug</th>
                      <th>Strength</th>
                      <th className="pos-num">Qty (base)</th>
                      <th>Batch</th>
                      <th>Invoice</th>
                      <th>Rx reference</th>
                    </tr>
                  </thead>
                  <tbody>
                    {h1Items.map((entry) => (
                      <tr key={entry.id}>
                        <td>{formatBusinessDate(entry.entry_date)}</td>
                        <td>
                          <strong>{entry.patient_name}</strong>
                          {entry.patient_address ? <div className="pos-muted">{entry.patient_address}</div> : null}
                        </td>
                        <td>
                          {entry.prescriber_name}
                          {entry.prescriber_address ? <div className="pos-muted">{entry.prescriber_address}</div> : null}
                        </td>
                        <td>
                          <strong>{entry.drug_name}</strong>
                        </td>
                        <td>{entry.strength ?? '—'}</td>
                        <td className="pos-num">{entry.quantity_base}</td>
                        <td>{entry.batch_no}</td>
                        <td>{entry.invoice_no}</td>
                        <td>{entry.prescription_ref}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))}
          <p className="pos-hint">Dates filter on the sale business date. Exports include the same filters; reads and exports each write an audit event.</p>
        </section>
      )}
    </div>
  )
}

// ── Capture form ────────────────────────────────────────────────────────────

interface CaptureLineDraft {
  key: string
  productId: string
  authorizedQty: string
  refills: string
  matchStatus: 'matched' | 'mismatch' | 'unverified'
  prescribedText: string
}

interface SelectedAttachment {
  name: string
  mime: string
  base64: string
  sizeBytes: number
}

function newLineDraft(): CaptureLineDraft {
  return {
    key: `line-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    productId: '',
    authorizedQty: '',
    refills: '0',
    matchStatus: 'matched',
    prescribedText: '',
  }
}

function RxCaptureForm({
  products,
  onCaptured,
  onCancel,
}: {
  products: ProductRef[]
  onCaptured: (created: RxRecord, reference: string) => Promise<void> | void
  onCancel: () => void
}) {
  const [patientName, setPatientName] = useState('')
  const [patientAge, setPatientAge] = useState('')
  const [patientGender, setPatientGender] = useState('')
  const [patientPhone, setPatientPhone] = useState('')
  const [prescriberName, setPrescriberName] = useState('')
  const [prescriberRegNo, setPrescriberRegNo] = useState('')
  const [rxDate, setRxDate] = useState(todayIso())
  const [reference, setReference] = useState('')
  const [notes, setNotes] = useState('')
  const [lines, setLines] = useState<CaptureLineDraft[]>(() => [newLineDraft()])
  const [attachment, setAttachment] = useState<SelectedAttachment | null>(null)
  const [formError, setFormError] = useState('')
  const [busy, setBusy] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  function updateLine(key: string, patch: Partial<CaptureLineDraft>) {
    setLines((prev) => prev.map((line) => (line.key === key ? { ...line, ...patch } : line)))
  }

  function removeLine(key: string) {
    setLines((prev) => (prev.length > 1 ? prev.filter((line) => line.key !== key) : prev))
  }

  async function chooseAttachment(file: File | null) {
    setFormError('')
    if (!file) {
      setAttachment(null)
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      setFormError('The prescription attachment must be 5 MB or smaller.')
      if (fileRef.current) fileRef.current.value = ''
      return
    }
    // `accept` is advisory only: refuse an explicitly disallowed File.type before reading it.
    if (file.type && !isAllowedAttachmentMime(file.type)) {
      setFormError(ATTACHMENT_TYPE_ERROR)
      setAttachment(null)
      if (fileRef.current) fileRef.current.value = ''
      return
    }
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error('The selected file could not be read.'))
        reader.readAsDataURL(file)
      })
      const match = /^data:([^;,]+);base64,(.*)$/.exec(dataUrl)
      // Validate the MIME carried by the data URL itself, not just the filename or accept hint.
      if (!match || !isAllowedAttachmentMime(match[1])) throw new Error(ATTACHMENT_TYPE_ERROR)
      setAttachment({ name: file.name, mime: match[1].trim().toLowerCase(), base64: match[2], sizeBytes: file.size })
    } catch (error) {
      setFormError(errorMessage(error))
      setAttachment(null)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy) return
    setFormError('')
    const errors: string[] = []
    if (!patientName.trim()) errors.push('Patient name is required.')
    if (patientAge.trim()) {
      const age = Number(patientAge.trim())
      if (!Number.isInteger(age) || age < 0 || age > 150) errors.push('Patient age must be a whole number between 0 and 150.')
    }
    if (!prescriberName.trim()) errors.push('Prescriber name is required.')
    if (!isIsoDate(rxDate)) errors.push('Prescription date must be a real date (YYYY-MM-DD).')
    if (!reference.trim()) errors.push('Prescription reference is required.')
    if (lines.length === 0) errors.push('Add at least one prescription line.')
    const seenProducts = new Set<string>()
    lines.forEach((line, index) => {
      if (!line.productId) errors.push(`Line ${index + 1}: choose a product.`)
      if (line.productId) {
        if (seenProducts.has(line.productId)) errors.push(`Line ${index + 1}: a product can appear only once on a prescription.`)
        seenProducts.add(line.productId)
      }
      const qty = Number(line.authorizedQty)
      if (!line.authorizedQty.trim() || !Number.isInteger(qty) || qty <= 0) errors.push(`Line ${index + 1}: authorised quantity must be a positive whole number of base units.`)
      const refills = Number(line.refills || '0')
      if (!Number.isInteger(refills) || refills < 0 || refills > 50) errors.push(`Line ${index + 1}: refills allowed must be a whole number between 0 and 50.`)
    })
    if (errors.length > 0) {
      setFormError(errors.join(' '))
      return
    }
    setBusy(true)
    try {
      const payload = {
        patient: {
          name: patientName.trim(),
          ...(patientAge.trim() ? { age: Number(patientAge.trim()) } : {}),
          ...(patientGender ? { gender: patientGender } : {}),
          ...(patientPhone.trim() ? { phone: patientPhone.trim() } : {}),
        },
        prescriber: { name: prescriberName.trim(), ...(prescriberRegNo.trim() ? { regNo: prescriberRegNo.trim() } : {}) },
        rxDate,
        reference: reference.trim(),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
        lines: lines.map((line) => ({
          productId: line.productId,
          authorizedQtyBase: Number(line.authorizedQty),
          refillsAllowed: Number(line.refills || '0'),
          matchStatus: line.matchStatus,
          ...(line.prescribedText.trim() ? { prescribedText: line.prescribedText.trim() } : {}),
        })),
        ...(attachment ? { attachment: { base64: attachment.base64, mime: attachment.mime, filename: attachment.name } } : {}),
      }
      const created = await api<RxRecord>('/prescriptions', { method: 'POST', body: payload })
      await onCaptured(created, reference.trim())
    } catch (error) {
      setFormError(errorMessage(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel pos-capture-panel" aria-labelledby="rx-capture-heading">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">RX-01 · Capture</span>
          <h3 id="rx-capture-heading">Capture a prescription</h3>
          <p className="panel-sub">
            Record the patient and prescriber, the prescription reference and date, and each authorised product line. Attachments are optional and stored encrypted; every access is
            audited. A new prescription starts as <strong>captured</strong> and cannot be dispensed until a pharmacist verifies the lines.
          </p>
        </div>
      </div>

      <form onSubmit={submit} noValidate aria-label="Capture prescription">
        {formError && (
          <Alert tone="error" title="Prescription not captured" onDismiss={() => setFormError('')}>
            {formError}
          </Alert>
        )}

        <div className="pos-capture-section">
          <h4>Patient</h4>
          <div className="form-grid form-grid-three">
            <div className="field">
              <label htmlFor="rx-patient-name">
                Patient name <span className="required-mark">*</span>
              </label>
              <input id="rx-patient-name" name="patientName" type="text" value={patientName} onChange={(event) => setPatientName(event.target.value)} placeholder="Full name as on the prescription" autoComplete="off" />
            </div>
            <div className="field">
              <label htmlFor="rx-patient-age">Patient age</label>
              <input id="rx-patient-age" name="patientAge" type="number" min={0} max={150} inputMode="numeric" value={patientAge} onChange={(event) => setPatientAge(event.target.value)} placeholder="Years" />
            </div>
            <div className="field">
              <label htmlFor="rx-patient-gender">Patient gender</label>
              <select id="rx-patient-gender" name="patientGender" value={patientGender} onChange={(event) => setPatientGender(event.target.value)}>
                <option value="">Not specified</option>
                <option value="female">Female</option>
                <option value="male">Male</option>
                <option value="other">Other</option>
              </select>
            </div>
            <div className="field">
              <label htmlFor="rx-patient-phone">Patient phone</label>
              <input id="rx-patient-phone" name="patientPhone" type="tel" value={patientPhone} onChange={(event) => setPatientPhone(event.target.value)} placeholder="Optional" autoComplete="off" />
            </div>
          </div>
        </div>

        <div className="pos-capture-section">
          <h4>Prescriber &amp; reference</h4>
          <div className="form-grid form-grid-three">
            <div className="field">
              <label htmlFor="rx-prescriber-name">
                Prescriber name <span className="required-mark">*</span>
              </label>
              <input id="rx-prescriber-name" name="prescriberName" type="text" value={prescriberName} onChange={(event) => setPrescriberName(event.target.value)} placeholder="Doctor’s name" autoComplete="off" />
            </div>
            <div className="field">
              <label htmlFor="rx-prescriber-reg">Prescriber registration no.</label>
              <input id="rx-prescriber-reg" name="prescriberRegNo" type="text" value={prescriberRegNo} onChange={(event) => setPrescriberRegNo(event.target.value)} placeholder="State medical council reg. no." autoComplete="off" />
            </div>
            <div className="field">
              <label htmlFor="rx-date">
                Prescription date <span className="required-mark">*</span>
              </label>
              <input id="rx-date" name="rxDate" type="date" value={rxDate} onChange={(event) => setRxDate(event.target.value)} />
            </div>
            <div className="field">
              <label htmlFor="rx-reference">
                Prescription reference <span className="required-mark">*</span>
              </label>
              <input id="rx-reference" name="reference" type="text" value={reference} onChange={(event) => setReference(event.target.value)} placeholder="e.g. RX-2026-0001" autoComplete="off" />
              <span className="field-hint">Required so the H1 register and invoice receipt always carry a prescription reference.</span>
            </div>
            <div className="field field-span-2">
              <label htmlFor="rx-notes">Notes (optional)</label>
              <input id="rx-notes" name="notes" type="text" value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Anything the pharmacist should know" autoComplete="off" />
            </div>
          </div>
        </div>

        <div className="pos-capture-section">
          <div className="pos-capture-section-head">
            <h4>Authorised lines</h4>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setLines((prev) => [...prev, newLineDraft()])}>
              <Icon name="plus" size={14} /> Add line
            </button>
          </div>
          <p className="pos-hint">Authorised quantity is in base units (for example tablets). One product can appear only once. Flag a line mismatch when the prescribed product differs from the dispensed variant.</p>
          <div className="pos-capture-lines">
            {lines.map((line, index) => (
              <div className="pos-capture-line" key={line.key}>
                <div className="pos-capture-line-head">
                  <strong>Line {index + 1}</strong>
                  {lines.length > 1 && (
                    <button type="button" className="btn btn-ghost btn-xs" aria-label={`Remove line ${index + 1}`} onClick={() => removeLine(line.key)}>
                      <Icon name="close" size={13} /> Remove
                    </button>
                  )}
                </div>
                <div className="form-grid form-grid-three">
                  <div className="field">
                    <label htmlFor={`rx-line-${line.key}-product`}>Product for line {index + 1}</label>
                    <select id={`rx-line-${line.key}-product`} value={line.productId} onChange={(event) => updateLine(line.key, { productId: event.target.value })}>
                      <option value="">Choose a product…</option>
                      {products.map((product) => (
                        <option key={product.id} value={product.id}>
                          {product.name}
                          {product.strength ? ` · ${product.strength}` : ''} · {product.packLabel}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="field">
                    <label htmlFor={`rx-line-${line.key}-qty`}>Authorised qty (base) for line {index + 1}</label>
                    <input
                      id={`rx-line-${line.key}-qty`}
                      type="number"
                      min={1}
                      step={1}
                      inputMode="numeric"
                      value={line.authorizedQty}
                      onChange={(event) => updateLine(line.key, { authorizedQty: event.target.value })}
                      placeholder="Base units"
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`rx-line-${line.key}-refills`}>Refills allowed for line {index + 1}</label>
                    <input
                      id={`rx-line-${line.key}-refills`}
                      type="number"
                      min={0}
                      max={50}
                      step={1}
                      inputMode="numeric"
                      value={line.refills}
                      onChange={(event) => updateLine(line.key, { refills: event.target.value })}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor={`rx-line-${line.key}-match`}>Match status for line {index + 1}</label>
                    <select id={`rx-line-${line.key}-match`} value={line.matchStatus} onChange={(event) => updateLine(line.key, { matchStatus: event.target.value as CaptureLineDraft['matchStatus'] })}>
                      <option value="matched">Matched — product, strength and quantity checked</option>
                      <option value="mismatch">Mismatch — prescribed product differs</option>
                      <option value="unverified">Unverified — needs pharmacist review</option>
                    </select>
                  </div>
                  <div className="field field-span-2">
                    <label htmlFor={`rx-line-${line.key}-text`}>Prescribed text for line {index + 1}</label>
                    <input
                      id={`rx-line-${line.key}-text`}
                      type="text"
                      value={line.prescribedText}
                      onChange={(event) => updateLine(line.key, { prescribedText: event.target.value })}
                      placeholder="As written on the prescription (optional)"
                    />
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="pos-capture-section">
          <h4>Attachment (optional)</h4>
          <div className="pos-capture-attachment">
            <div className="field">
              <label htmlFor="rx-attachment">Prescription attachment (optional)</label>
              <input
                ref={fileRef}
                id="rx-attachment"
                type="file"
                accept="image/jpeg,image/png,image/webp,application/pdf"
                onChange={(event) => void chooseAttachment(event.target.files?.[0] ?? null)}
              />
              <span className="field-hint">JPEG, PNG, WebP or PDF up to 5 MB. Stored encrypted at rest with the configured retention period; opening it writes an audit event.</span>
            </div>
            {attachment && (
              <div className="pos-capture-attachment-chip">
                <Icon name="shield" size={15} />
                <span>
                  {attachment.name} · {Math.max(1, Math.round(attachment.sizeBytes / 1024))} KB
                </span>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  onClick={() => {
                    setAttachment(null)
                    if (fileRef.current) fileRef.current.value = ''
                  }}
                >
                  Remove attachment
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="form-actions">
          <span className="form-actions-spacer" />
          <button type="button" className="btn btn-secondary" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? <Spinner size={15} /> : <Icon name="check" size={16} />} {busy ? 'Capturing…' : 'Capture prescription'}
          </button>
        </div>
      </form>
    </section>
  )
}
