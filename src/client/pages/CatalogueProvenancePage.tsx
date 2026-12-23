import { useCallback, useEffect, useMemo, useState } from 'react'
import type { User } from '../api'
import { api, errorMessage, formatDateTime } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner } from '../components/Ui'

/** MD-05 — verified catalogue provenance, versioned updates and reviewer workflow. */

interface FeedField {
  field: string
  label: string
  value: unknown
  sourceKind: string | null
  sourceLabel: string | null
  sourceRef: string | null
  sourceVersion: string | null
  verified: boolean
  verifiedBy: string | null
  verifiedAt: string | null
  recordedBy: string | null
  recordedAt: string | null
  batchId: string | null
}

interface VersionSummary {
  version: number
  changeType: string
  sourceKind: string
  sourceLabel: string | null
  sourceRef: string | null
  sourceVersion: string | null
  batchId: string | null
  actorUserId: string | null
  reason: string | null
  restoredFromVersion: number | null
  createdAt: string
  changedFields: string[]
}

interface ProvenanceView {
  product: { id: string; skuCode: string; name: string; version: number; status: string }
  fields: FeedField[]
  versions: VersionSummary[]
  currentVersion: number
  lastVerifiedAt: string | null
  unverifiedFieldCount: number
  pendingReviewCount: number
  businessDate: string
}

interface VersionDetail extends VersionSummary {
  snapshot: Record<string, unknown>
  diff: Array<{ path: string; before: unknown; after: unknown }>
  comparedTo: number | null
}

interface ReviewItem {
  id: string
  batchId: string
  rowNo: number
  skuCode: string
  reviewKind: 'new_variant' | 'conflict' | 'unverified' | 'changed_restriction'
  proposal: Record<string, any>
  conflicts: Array<{ field: string; label?: string; current: unknown; proposed: unknown; reason?: string }>
  status: 'pending' | 'approved' | 'rejected'
  decisionBy: string | null
  decidedAt: string | null
  decisionNote: string | null
  appliedProductId: string | null
  createdAt: string
}

interface BatchView {
  id: string
  batchNo: string
  sourceKind: 'manual_feed' | 'signed_package'
  sourceLabel: string
  sourceRef: string | null
  sourceVersion: string
  packageId: string | null
  packageVersion: string | null
  packageSha256: string | null
  status: 'applied' | 'partially_applied' | 'awaiting_review' | 'rejected'
  rowsTotal: number
  rowsApplied: number
  rowsRejected: number
  rowsHeld: number
  rejectedRows: Array<{ rowNo: number; skuCode: string | null; code: string; message: string; errors: string[] }>
  summary: Record<string, any>
  reviewCounts: { pending: number; approved: number; rejected: number }
  receivedBy: string | null
  receivedAt: string
  appliedAt: string | null
  verifiedAt: string | null
}

interface Overview {
  businessDate: string
  lastVerifiedAt: string | null
  lastProvenanceAt: string | null
  pendingReviewCount: number
  totalBatches: number
  counts: { products: number; unverifiedClassificationProducts: number }
  batches: BatchView[]
  stateDefinitions: Record<string, string>
}

interface ProductLite {
  id: string
  skuCode: string
  name: string
  status: string
  version: number
}

const REVIEW_KIND_LABEL: Record<string, string> = {
  new_variant: 'New variant',
  conflict: 'Disputed / conflicting record',
  unverified: 'Unverified classification',
  changed_restriction: 'Changed restriction',
}
const BATCH_STATUS_LABEL: Record<string, string> = {
  applied: 'Applied',
  partially_applied: 'Partially applied',
  awaiting_review: 'Awaiting review',
  rejected: 'Rejected',
}
const BATCH_TONE: Record<string, string> = {
  applied: 'status-good',
  partially_applied: 'status-warn',
  awaiting_review: 'status-warn',
  rejected: 'status-bad',
}
const CHANGE_LABEL: Record<string, string> = {
  baseline: 'Baseline record',
  created: 'Created',
  updated: 'Product updated',
  classification_added: 'Classification added (effective-dated)',
  classification_corrected: 'Classification corrected',
  archived: 'Archived (removed from sale)',
  rollback: 'Rollback (restored snapshot)',
}

function compact(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function sourceLabel(kind: string | null): string {
  switch (kind) {
    case 'manual':
      return 'Manual entry'
    case 'existing_record':
      return 'Existing local record'
    case 'import':
      return 'Versioned source feed'
    case 'signed_package':
      return 'Signed offline package'
    case 'correction':
      return 'Reviewer correction'
    case 'rollback':
      return 'Version rollback'
    default:
      return kind ?? '—'
  }
}

export default function CatalogueProvenancePage({ user }: { user: User }) {
  const canImport = user.permissions.includes('catalog.manage')
  const canReview = user.permissions.includes('catalog.classification.manage')
  const [overview, setOverview] = useState<Overview | null>(null)
  const [batches, setBatches] = useState<BatchView[]>([])
  const [reviews, setReviews] = useState<ReviewItem[]>([])
  const [products, setProducts] = useState<ProductLite[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')

  const [selectedProductId, setSelectedProductId] = useState('')
  const [provenance, setProvenance] = useState<ProvenanceView | null>(null)
  const [versionDetail, setVersionDetail] = useState<VersionDetail | null>(null)
  const [provenanceBusy, setProvenanceBusy] = useState(false)

  const [feed, setFeed] = useState({ label: 'Synthetic catalogue feed', ref: 'FEED-1', version: '2026.12.1', verified: true, rows: '' })
  const [packagePath, setPackagePath] = useState('')
  const [showImport, setShowImport] = useState(false)

  const [reviewAction, setReviewAction] = useState<{ id: string; type: 'approve' | 'reject' } | null>(null)
  const [reviewNote, setReviewNote] = useState('')
  const [reviewSource, setReviewSource] = useState('')
  const [reviewVerifiedAt, setReviewVerifiedAt] = useState('')

  const [rollbackVersion, setRollbackVersion] = useState<number | null>(null)
  const [rollbackReason, setRollbackReason] = useState('')

  const loadProduct = useCallback(async (productId: string, withLatestVersion = true) => {
    if (!productId) {
      setProvenance(null)
      setVersionDetail(null)
      return
    }
    setProvenanceBusy(true)
    try {
      const view = await api<ProvenanceView>(`/products/${productId}/provenance`)
      setProvenance(view)
      if (withLatestVersion && view.versions.length > 0) {
        const latest = view.versions[0].version
        const detail = await api<{ version: VersionDetail }>(`/products/${productId}/versions/${latest}`)
        setVersionDetail(detail.version)
      } else {
        setVersionDetail(null)
      }
    } catch (loadError) {
      setError(errorMessage(loadError))
    } finally {
      setProvenanceBusy(false)
    }
  }, [])

  const loadAll = useCallback(async () => {
    try {
      const [ov, batchList, productList, reviewList] = await Promise.all([
        api<Overview>('/catalogue/provenance'),
        api<{ items: BatchView[] }>('/catalogue/provenance/batches?limit=20'),
        api<{ items: ProductLite[] }>('/products?status=all&limit=200'),
        canReview ? api<{ items: ReviewItem[] }>('/catalogue/provenance/reviews?status=pending') : Promise.resolve({ items: [] as ReviewItem[] }),
      ])
      setOverview(ov)
      setBatches(batchList.items)
      setProducts(productList.items)
      setReviews(reviewList.items)
      setError('')
      setSelectedProductId((current) => {
        const next = current && productList.items.some((p) => p.id === current) ? current : (productList.items[0]?.id ?? '')
        return next
      })
    } catch (loadError) {
      setError(errorMessage(loadError))
    } finally {
      setLoading(false)
    }
  }, [canReview])

  useEffect(() => {
    void loadAll()
  }, [loadAll])

  useEffect(() => {
    if (selectedProductId) void loadProduct(selectedProductId, true)
    else {
      setProvenance(null)
      setVersionDetail(null)
    }
  }, [selectedProductId, loadProduct])

  const unverifiedFields = useMemo(() => (provenance ? provenance.fields.filter((field) => !field.verified) : []), [provenance])

  const importFeed = async () => {
    setError('')
    setNotice('')
    let rows: unknown
    try {
      rows = JSON.parse(feed.rows)
    } catch {
      setError('The source rows are not valid JSON. Paste a JSON array of records (see the field notes above).')
      return
    }
    if (!Array.isArray(rows)) {
      setError('The source rows must be a JSON array.')
      return
    }
    setBusy('feed')
    try {
      const result = await api<{ batch: BatchView }>('/catalogue/provenance/import', {
        method: 'POST',
        body: { source: { label: feed.label.trim(), ref: feed.ref.trim() || null, version: feed.version.trim(), verified: feed.verified }, rows },
      })
      const batch = result.batch
      setNotice(`Source batch ${batch.batchNo} received: ${batch.rowsApplied} applied, ${batch.rowsHeld} held for review, ${batch.rowsRejected} rejected. ${batch.status === 'awaiting_review' ? 'Review the held rows before they affect the catalogue.' : ''}`)
      await loadAll()
    } catch (importError) {
      setError(errorMessage(importError))
    } finally {
      setBusy('')
    }
  }

  const importPackage = async () => {
    setError('')
    setNotice('')
    if (!packagePath.trim()) {
      setError('Enter the local path of a signed .phup catalogue package.')
      return
    }
    setBusy('package')
    try {
      const result = await api<{ batch: BatchView }>('/catalogue/provenance/import-package', { method: 'POST', body: { packagePath: packagePath.trim() } })
      const batch = result.batch
      setNotice(`Signed package ${batch.packageId}@${batch.packageVersion} verified (Ed25519) and received as ${batch.batchNo}: ${batch.rowsApplied} applied, ${batch.rowsHeld} held, ${batch.rowsRejected} rejected.`)
      await loadAll()
    } catch (packageError) {
      setError(errorMessage(packageError))
    } finally {
      setBusy('')
    }
  }

  const decideReview = async (review: ReviewItem) => {
    if (!reviewAction) return
    setError('')
    setNotice('')
    if (reviewAction.type === 'reject' && !reviewNote.trim()) {
      setError('A rejection reason is required for the audit trail.')
      return
    }
    setBusy(review.id)
    try {
      if (reviewAction.type === 'approve') {
        const body: Record<string, unknown> = { note: reviewNote.trim() || null }
        if (reviewSource.trim()) {
          body.classificationVerified = true
          body.source = reviewSource.trim()
          if (reviewVerifiedAt.trim()) body.verifiedAt = reviewVerifiedAt.trim()
        }
        const result = await api<Record<string, any>>(`/catalogue/provenance/reviews/${review.id}/approve`, { method: 'POST', body })
        setNotice(
          result.productCreated
            ? `Review approved: ${review.skuCode} created${result.heldClassification ? ' — classification kept on hold as unverified/Rx-only; no OTC claim was made' : ' with the verified classification'}.`
            : result.ruleApplied
              ? `Review approved: ${review.skuCode} classification correction applied as a new version${result.heldClassification ? ' (classification held)' : ''}.`
              : result.heldClassification
                ? `Review approved: identity changes applied, but the unverified classification was NOT applied (kept on hold).`
                : `Review approved for ${review.skuCode}.`,
        )
      } else {
        await api(`/catalogue/provenance/reviews/${review.id}/reject`, { method: 'POST', body: { reason: reviewNote.trim() } })
        setNotice(`Review rejected for ${review.skuCode}: ${reviewNote.trim()}`)
      }
      setReviewAction(null)
      setReviewNote('')
      setReviewSource('')
      setReviewVerifiedAt('')
      await loadAll()
      if (selectedProductId) await loadProduct(selectedProductId, true)
    } catch (decisionError) {
      setError(errorMessage(decisionError))
    } finally {
      setBusy('')
    }
  }

  const viewVersion = async (version: number) => {
    if (!provenance) return
    setError('')
    try {
      const detail = await api<{ version: VersionDetail }>(`/products/${provenance.product.id}/versions/${version}`)
      setVersionDetail(detail.version)
    } catch (detailError) {
      setError(errorMessage(detailError))
    }
  }

  const submitRollback = async () => {
    if (!provenance || rollbackVersion === null) return
    setError('')
    setNotice('')
    if (!rollbackReason.trim()) {
      setError('A rollback reason is required; rollback creates a new version and keeps the prior history.')
      return
    }
    setBusy('rollback')
    try {
      const result = await api<{ previousVersion: number; newVersion: number; restoredFromVersion: number }>(`/products/${provenance.product.id}/versions/${rollbackVersion}/rollback`, {
        method: 'POST',
        body: { reason: rollbackReason.trim() },
      })
      setNotice(`Version ${result.restoredFromVersion} restored as new version ${result.newVersion} (previous ${result.previousVersion}); the older versions and sale snapshots are unchanged.`)
      setRollbackVersion(null)
      setRollbackReason('')
      await loadProduct(provenance.product.id, true)
      await loadAll()
    } catch (rollbackError) {
      setError(errorMessage(rollbackError))
    } finally {
      setBusy('')
    }
  }

  if (loading) {
    return (
      <div className="loading-page">
        <Spinner size={26} />
        <span>Loading catalogue provenance…</span>
      </div>
    )
  }

  return (
    <div className="ops-page md05-page">
      <PageHeader
        eyebrow="MD-05 · Verified catalogue provenance"
        title="Catalogue sources & versions"
        description="Every critical medicine and classification attribute carries its source, version and verification. Review unverified or disputed imports before they affect the catalogue, and keep an immutable version trail with diffs and rollback."
        actions={
          <button type="button" className="btn btn-secondary" onClick={() => void loadAll()} disabled={busy !== ''}>
            <Icon name="refresh" size={16} /> Refresh
          </button>
        }
      />

      {error && (
        <Alert tone="error" title="Catalogue provenance action was not completed" onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}
      {notice && (
        <Alert tone="success" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}
      {!canImport && (
        <Alert tone="info" title="Read-only catalogue provenance">
          Your role can read sources, verification status and version history. {canReview ? 'You can review held classification items.' : 'Importing catalogue data, applying corrections and rolling back versions need the owner (catalog.manage); review decisions need a pharmacist or owner.'}
        </Alert>
      )}

      {overview && (
        <div className="md05-stats" aria-label="Catalogue provenance summary">
          <div className="md05-stat">
            <span className="md05-stat-label">Last verified</span>
            <strong>{overview.lastVerifiedAt ? formatDateTime(overview.lastVerifiedAt) : 'Never verified'}</strong>
            <span className="cell-sub">Newest verified field or classification rule</span>
          </div>
          <div className="md05-stat">
            <span className="md05-stat-label">Pending reviews</span>
            <strong>{overview.pendingReviewCount}</strong>
            <span className="cell-sub">Unverified / disputed rows held before they affect the catalogue</span>
          </div>
          <div className="md05-stat">
            <span className="md05-stat-label">Source batches</span>
            <strong>{overview.totalBatches}</strong>
            <span className="cell-sub">Manual feeds + signed offline packages</span>
          </div>
          <div className="md05-stat">
            <span className="md05-stat-label">Unverified classifications</span>
            <strong>{overview.counts.unverifiedClassificationProducts}</strong>
            <span className="cell-sub">Products whose current classification is not verified (never sold as OTC)</span>
          </div>
        </div>
      )}

      {canReview && (
        <section className="panel ops-panel" data-testid="md05-review-queue">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Reviewer workflow</span>
              <h3>Held catalogue rows ({reviews.length})</h3>
              <p className="panel-sub">
                New variants, conflicting identity fields and unverified/changed restrictions wait here. Nothing on hold changes the live catalogue. An unverified classification is never approved as
                permitted OTC: approve the variant to keep it unverified (Rx-only), or record the verified source explicitly.
              </p>
            </div>
          </div>
          {reviews.length === 0 ? (
            <div className="empty-cell">No catalogue rows are waiting for review. Unverified or conflicting imports appear here.</div>
          ) : (
            <div className="md05-review-list">
              {reviews.map((review) => {
                const isOpen = reviewAction?.id === review.id
                return (
                  <article key={review.id} className="md05-review" data-testid={`md05-review-${review.id}`}>
                    <div className="md05-review-head">
                      <div>
                        <span className={`status-pill ${review.reviewKind === 'new_variant' ? 'status-info' : review.reviewKind === 'conflict' ? 'status-warn' : 'status-bad'}`}>{REVIEW_KIND_LABEL[review.reviewKind] ?? review.reviewKind}</span>{' '}
                        <strong>{review.skuCode}</strong>
                        <span className="cell-sub">Batch row #{review.rowNo} · received {formatDateTime(review.createdAt)}</span>
                      </div>
                      <div className="md05-review-actions">
                        <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setReviewAction({ id: review.id, type: 'approve' }); setReviewNote(''); setReviewSource(''); setReviewVerifiedAt(''); setError('') }} disabled={busy !== ''}>
                          Approve…
                        </button>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setReviewAction({ id: review.id, type: 'reject' }); setReviewNote(''); setReviewSource(''); setReviewVerifiedAt(''); setError('') }} disabled={busy !== ''}>
                          Reject…
                        </button>
                      </div>
                    </div>
                    <div className="md05-conflicts">
                      {review.conflicts.map((conflict, index) => (
                        <div key={`${conflict.field}-${index}`} className="md05-conflict-row">
                          <span className="md05-conflict-field">{conflict.label ?? conflict.field}</span>
                          <span><span className="fin-muted">current:</span> {compact(conflict.current)}</span>
                          <span><span className="fin-muted">proposed:</span> {compact(conflict.proposed)}</span>
                          {conflict.reason && <span className="fin-muted">{conflict.reason}</span>}
                        </div>
                      ))}
                    </div>
                    <p className="fin-muted md05-review-source">
                      Source: {review.proposal?.source?.label ?? '—'} · version {review.proposal?.source?.version ?? '—'}
                      {review.proposal?.rule?.source ? ` · clinical source: ${review.proposal.rule.source}` : ' · no verified clinical source'}
                    </p>
                    {isOpen && (
                      <form
                        className="md05-review-form"
                        data-testid="md05-review-form"
                        onSubmit={(event) => { event.preventDefault(); void decideReview(review) }}
                      >
                        <div className="field">
                          <label htmlFor={`md05-review-note-${review.id}`}>{reviewAction?.type === 'reject' ? 'Rejection reason (required)' : 'Reviewer note'}</label>
                          <textarea id={`md05-review-note-${review.id}`} rows={2} value={reviewNote} onChange={(event) => setReviewNote(event.target.value)} placeholder={reviewAction?.type === 'reject' ? 'Why is this row being rejected?' : 'What did you check?'} />
                        </div>
                        {reviewAction?.type === 'approve' && (
                          <>
                            <p className="md05-verify-note">
                              <Icon name="shield" size={14} /> To apply a changed classification, record the verified source below. Leave it blank to approve an unverified <strong>new variant</strong> as an unverified, prescription-only record (never OTC). A classification change cannot be approved without this.
                            </p>
                            <div className="md05-form-row">
                              <Field label="Verified source (optional unless applying a classification change)" name="md05ReviewSource" value={reviewSource} onChange={setReviewSource} placeholder="e.g. Synthetic Gazette correction 2026-12-22" />
                              <Field label="Verified at (optional ISO timestamp)" name="md05ReviewVerifiedAt" value={reviewVerifiedAt} onChange={setReviewVerifiedAt} placeholder="e.g. 2026-12-22T10:00:00.000Z" />
                            </div>
                          </>
                        )}
                        <div className="form-actions">
                          <button type="submit" className="btn btn-primary btn-sm" disabled={busy !== ''} data-testid="md05-review-submit">
                            {busy === review.id ? 'Saving…' : reviewAction?.type === 'reject' ? 'Reject row' : reviewSource.trim() ? 'Approve with verified source' : 'Approve'}
                          </button>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReviewAction(null)} disabled={busy !== ''}>Cancel</button>
                        </div>
                      </form>
                    )}
                  </article>
                )
              })}
            </div>
          )}
        </section>
      )}

      {canImport && (
        <section className="panel ops-panel" data-testid="md05-import-panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Authorised catalogue data</span>
              <h3>Import a versioned source</h3>
              <p className="panel-sub">
                A source feed or a signed offline package is a versioned batch. Rows are validated individually: malformed rows are rejected and retained on the batch; reliable, verified rows apply; unverified or conflicting rows are held for review. Versions must increase
                (MAJOR.MINOR.PATCH); a duplicate package/version is refused.
              </p>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setShowImport((value) => !value)} aria-expanded={showImport}>
              {showImport ? 'Hide import forms' : 'Show import forms'}
            </button>
          </div>
          {showImport && (
            <div className="md05-import-forms">
              <div className="md05-import-card">
                <h4>Versioned JSON source feed</h4>
                <div className="md05-form-row">
                  <Field label="Source label" name="md05FeedLabel" value={feed.label} onChange={(v) => setFeed((f) => ({ ...f, label: v }))} />
                  <Field label="Source reference" name="md05FeedRef" value={feed.ref} onChange={(v) => setFeed((f) => ({ ...f, ref: v }))} />
                  <Field label="Source version (MAJOR.MINOR.PATCH)" name="md05FeedVersion" value={feed.version} onChange={(v) => setFeed((f) => ({ ...f, version: v }))} />
                </div>
                <label className="checkbox-row md05-check">
                  <input type="checkbox" checked={feed.verified} onChange={(event) => setFeed((f) => ({ ...f, verified: event.target.checked }))} /> Source declared verified (unverified rows with `verified:false` stay on hold regardless)
                </label>
                <div className="field">
                  <label htmlFor="md05-feed-rows">Source rows (JSON array)</label>
                  <textarea
                    id="md05-feed-rows"
                    rows={5}
                    value={feed.rows}
                    onChange={(event) => setFeed((f) => ({ ...f, rows: event.target.value }))}
                    placeholder='[{"skuCode":"NEW-1","product":{"name":"…","packSizeBase":10,"packLabel":"…","baseUnitLabel":"tablet"},"rule":{"hsn":"30049099","gstRateBp":1200,"schedule":"otc","classificationVerified":true,"source":"…"}}]'
                  />
                  <span className="field-hint">Row fields: skuCode; optional product / rule; optional fieldSources for per-field source/ref/version; optional source override and note. A new variant needs complete name, pack fields and an initial rule. Never invent a verified source for unverified data.</span>
                </div>
                <div className="form-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void importFeed()} disabled={busy !== ''} data-testid="md05-import-feed">
                    {busy === 'feed' ? 'Importing…' : 'Import source feed'}
                  </button>
                </div>
              </div>
              <div className="md05-import-card">
                <h4>Signed offline catalogue package (.phup)</h4>
                <p className="fin-muted">
                  Verified with the installed Ed25519 trust anchor (same envelope as SYS-15). Must be a catalogue-only package with no migrations/configuration. Duplicate or older versions are refused. Unverified rows are held for review.
                </p>
                <Field label="Local package path (PC/USB)" name="md05PackagePath" value={packagePath} onChange={setPackagePath} placeholder="e.g. /path/to/catalogue-2026.12.1.phup" />
                <div className="form-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => void importPackage()} disabled={busy !== ''} data-testid="md05-import-package">
                    {busy === 'package' ? 'Verifying…' : 'Verify & import signed package'}
                  </button>
                </div>
              </div>
            </div>
          )}
        </section>
      )}

      <section className="panel ops-panel" data-testid="md05-batches-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Source history</span>
            <h3>Import & package batches</h3>
            <p className="panel-sub">Every batch keeps its source, version, package fingerprint, rejected rows and review outcome even after later batches arrive.</p>
          </div>
        </div>
        {batches.length === 0 ? (
          <div className="empty-cell">No catalogue source batch has been received yet. Import an authorised feed or signed package to begin.</div>
        ) : (
          <div className="md05-batch-list">
            {batches.map((batch) => (
              <details key={batch.id} className="md05-batch" data-testid={`md05-batch-${batch.batchNo}`}>
                <summary>
                  <strong>{batch.batchNo}</strong>
                  <span className={`status-pill ${BATCH_TONE[batch.status]}`}>{BATCH_STATUS_LABEL[batch.status] ?? batch.status}</span>
                  <span>{batch.sourceKind === 'signed_package' ? 'Signed package' : 'Versioned feed'} · {batch.sourceLabel} · v{batch.sourceVersion}</span>
                  <span className="fin-muted">{formatDateTime(batch.receivedAt)}</span>
                  <span className="fin-muted">applied {batch.rowsApplied} · held {batch.rowsHeld} · rejected {batch.rowsRejected}</span>
                </summary>
                <div className="md05-batch-body">
                  <p className="fin-muted">
                    {batch.packageId ? `Package ${batch.packageId}@${batch.packageVersion} · SHA-256 ${batch.packageSha256?.slice(0, 16)}… · ` : ''}
                    verified {batch.verifiedAt ? formatDateTime(batch.verifiedAt) : '—'} · received by {batch.receivedBy ?? '—'}{batch.sourceRef ? ` · ref ${batch.sourceRef}` : ''}
                  </p>
                  {batch.rejectedRows.length > 0 ? (
                    <table className="data-table md05-table" aria-label={`Rejected rows in ${batch.batchNo}`}>
                      <thead>
                        <tr><th>Row</th><th>SKU</th><th>Code</th><th>Reason</th></tr>
                      </thead>
                      <tbody>
                        {batch.rejectedRows.map((row) => (
                          <tr key={`${batch.id}-${row.rowNo}`}>
                            <td>#{row.rowNo}</td>
                            <td>{row.skuCode ?? '—'}</td>
                            <td>{row.code}</td>
                            <td>{row.message}{row.errors.length > 0 ? ` — ${row.errors.join('; ')}` : ''}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <p className="fin-muted">No rejected rows in this batch.</p>
                  )}
                </div>
              </details>
            ))}
          </div>
        )}
      </section>

      <section className="panel ops-panel" data-testid="md05-provenance-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Critical-attribute provenance</span>
            <h3>Medicine source, verification & version history</h3>
            <p className="panel-sub">Each critical attribute has a source and verification state. Baseline rows were recorded from the stored record when history began; imports, corrections, archives and rollbacks add a new version and never edit old snapshots.</p>
          </div>
        </div>
        <div className="md05-product-picker">
          <div className="field">
            <label htmlFor="md05-product">Medicine record</label>
            <select id="md05-product" value={selectedProductId} onChange={(event) => { setSelectedProductId(event.target.value); setRollbackVersion(null) }} data-testid="md05-product-select">
              <option value="">Select a medicine…</option>
              {products.map((product) => (
                <option key={product.id} value={product.id}>{product.skuCode} — {product.name}{product.status === 'archived' ? ' (archived)' : ''}</option>
              ))}
            </select>
          </div>
          {provenance && (
            <div className="md05-product-meta">
              <span className={`status-pill ${provenance.product.status === 'active' ? 'status-good' : 'status-neutral'}`}>{provenance.product.status}</span>
              <span>current version <strong>v{provenance.currentVersion}</strong></span>
              <span>last verified <strong>{provenance.lastVerifiedAt ? formatDateTime(provenance.lastVerifiedAt) : 'never'}</strong></span>
              {provenance.unverifiedFieldCount > 0 && <span className="status-pill status-warn">{provenance.unverifiedFieldCount} unverified field(s)</span>}
              {provenance.pendingReviewCount > 0 && <span className="status-pill status-info">{provenance.pendingReviewCount} review(s) pending</span>}
            </div>
          )}
        </div>

        {provenanceBusy && !provenance && <div className="empty-cell"><Spinner size={18} /> Loading provenance…</div>}
        {provenance && (
          <>
            <div className="table-wrap">
              <table className="data-table md05-table" aria-label="Field provenance">
                <thead>
                  <tr><th>Critical attribute</th><th>Value</th><th>Source</th><th>Version / ref</th><th>Verified</th><th>Recorded</th></tr>
                </thead>
                <tbody>
                  {provenance.fields.map((field) => (
                    <tr key={field.field} data-testid={`md05-field-${field.field}`}>
                      <td><strong>{field.label}</strong><div className="cell-sub">{field.field}</div></td>
                      <td>{compact(field.value)}</td>
                      <td>{field.sourceLabel}<div className="cell-sub">{sourceLabel(field.sourceKind)}</div></td>
                      <td>{field.sourceVersion ?? '—'}<div className="cell-sub">{field.sourceRef ?? '—'}</div></td>
                      <td>{field.verified ? <span className="status-pill status-good">Verified</span> : <span className="status-pill status-warn">Unverified</span>}<div className="cell-sub">{field.verifiedAt ? formatDateTime(field.verifiedAt) : 'no verification source'}</div></td>
                      <td>{field.recordedAt ? formatDateTime(field.recordedAt) : '—'}<div className="cell-sub">{field.batchId ? `batch ${field.batchId.slice(0, 8)}` : '—'}</div></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="md05-versions">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Immutable history</span>
                  <h4>Versions ({provenance.versions.length})</h4>
                  <p className="panel-sub">Corrections and removals are new versions. Rollback restores an old snapshot as a new version; prior versions, audit rows and historical sale-line snapshots are never rewritten.</p>
                </div>
              </div>
              <div className="table-wrap">
                <table className="data-table md05-table" aria-label="Catalogue version history">
                  <thead>
                    <tr><th>Version</th><th>Change</th><th>Source</th><th>Reason</th><th>When</th><th>Changed</th><th>Actions</th></tr>
                  </thead>
                  <tbody>
                    {provenance.versions.map((version) => (
                      <tr key={version.version} data-testid={`md05-version-${version.version}`}>
                        <td><strong>v{version.version}</strong>{version.restoredFromVersion ? <div className="cell-sub">restored from v{version.restoredFromVersion}</div> : null}</td>
                        <td>{CHANGE_LABEL[version.changeType] ?? version.changeType}<div className="cell-sub">{sourceLabel(version.sourceKind)}</div></td>
                        <td>{version.sourceLabel ?? '—'}<div className="cell-sub">v{version.sourceVersion ?? '—'}{version.batchId ? ` · batch ${version.batchId.slice(0, 8)}` : ''}</div></td>
                        <td>{version.reason ?? '—'}</td>
                        <td>{formatDateTime(version.createdAt)}</td>
                        <td>{version.changedFields.length === 0 ? <span className="fin-muted">baseline</span> : <span className="cell-sub">{version.changedFields.slice(0, 3).join(', ')}{version.changedFields.length > 3 ? ` +${version.changedFields.length - 3}` : ''}</span>}</td>
                        <td>
                          <div className="md05-version-actions">
                            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void viewVersion(version.version)} data-testid={`md05-view-version-${version.version}`}>View diff</button>
                            {canImport && version.version < provenance.currentVersion && (
                              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setRollbackVersion(version.version); setRollbackReason(''); setError(''); setNotice('') }} data-testid={`md05-rollback-start-${version.version}`}>Rollback…</button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {rollbackVersion !== null && (
              <form className="md05-rollback-form" onSubmit={(event) => { event.preventDefault(); void submitRollback() }} data-testid="md05-rollback-form">
                <h4>Restore version {rollbackVersion} as a new version</h4>
                <p className="fin-muted">This restores the product fields, pack/units, aliases, classification rules and provenance from v{rollbackVersion} as <strong>v{provenance.currentVersion + 1}</strong>. Existing versions and past sale snapshots stay intact; pack/SKU changes are refused when stock or sales reference the product.</p>
                <div className="field">
                  <label htmlFor="md05-rollback-reason">Rollback reason (required)</label>
                  <textarea id="md05-rollback-reason" rows={2} value={rollbackReason} onChange={(event) => setRollbackReason(event.target.value)} placeholder="Why is this earlier verified state being restored?" />
                </div>
                <div className="form-actions">
                  <button type="submit" className="btn btn-primary btn-sm" disabled={busy !== ''} data-testid="md05-rollback-submit">{busy === 'rollback' ? 'Restoring…' : `Restore v${rollbackVersion} as v${provenance.currentVersion + 1}`}</button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRollbackVersion(null)} disabled={busy !== ''}>Cancel</button>
                </div>
              </form>
            )}

            {versionDetail && (
              <div className="md05-diff" data-testid="md05-version-diff">
                <div className="panel-heading">
                  <div>
                    <span className="eyebrow">Snapshot diff</span>
                    <h4>v{versionDetail.version} — {CHANGE_LABEL[versionDetail.changeType] ?? versionDetail.changeType}</h4>
                    <p className="panel-sub">
                      {versionDetail.comparedTo !== null ? `Compared with v${versionDetail.comparedTo}.` : 'Compared with the previous version.'} {versionDetail.changedFields.length === 0 ? 'Baseline snapshot (no prior version).' : `${versionDetail.changedFields.length} change(s).`}
                    </p>
                  </div>
                  <span className="fin-muted">Captured {formatDateTime(versionDetail.createdAt)} · {versionDetail.sourceLabel ?? sourceLabel(versionDetail.sourceKind)}</span>
                </div>
                {versionDetail.diff.length === 0 ? (
                  <div className="empty-cell">No differences against the compared version.</div>
                ) : (
                  <div className="table-wrap">
                    <table className="data-table md05-table" aria-label="Version diff">
                      <thead><tr><th>Field / path</th><th>Before</th><th>After</th></tr></thead>
                      <tbody>
                        {versionDetail.diff.map((entry) => (
                          <tr key={entry.path}>
                            <td><code>{entry.path}</code></td>
                            <td>{compact(entry.before)}</td>
                            <td>{compact(entry.after)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                <details className="md05-snapshot">
                  <summary>View immutable snapshot (product, units, aliases, rules, provenance)</summary>
                  <pre>{JSON.stringify(versionDetail.snapshot, null, 2)}</pre>
                </details>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}
