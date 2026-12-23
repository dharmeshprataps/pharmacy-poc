import { useState } from 'react'
import { api, errorMessage } from '../api'
import { Alert, Field } from './Ui'

/**
 * ON-04 (#145) — PKS Stockist backup read-only preflight + reconciled dry run.
 * Embedded in the normal ERP migration entry point (`/migrations`). Only owner/accountant
 * permissions see it; the path is read locally, never uploaded, and a dry run never posts.
 */

interface PksException {
  entity: string
  index: number
  ref: string
  label: string | null
  reasons: string[]
  itemCode?: string | null
  receiptId?: string | null
  batchNo?: string | null
  qtyBase?: number | null
  mrpPaise?: number | null
  expiryDate?: string | null
}

interface PksSummary {
  mappingVersion: string
  openingAsOfDate: string | null
  generatedAt: string
  source: {
    kind: 'zip' | 'folder'
    label: string
    archiveSha256: string | null
    folderSha256: string | null
    sourceFingerprint: string
    backupDate: string | null
    latestBusinessDate: string | null
    sourceBytes: number
    entriesSeen: number
    crcVerifiedEntries: number
    ignoredFileCount: number
    ignoredDbfTableCount: number
    readOnly: true
    networkUsed: false
  }
  tables: Array<{ file: string; role: string; description: string; present: boolean; records: number; deleted: number; accepted: number; excluded: number; exceptions: number; imported: boolean; sourceControl: string | null }>
  counts: {
    items: { source: number; accepted: number; exceptions: number; deleted: number; zeroStockAccepted: number; positiveStockAccepted: number }
    lots: { source: number; accepted: number; zeroExcluded: number; exceptions: number; deleted: number }
    companies: { source: number; mapped: number; deleted: number; unresolvedItemCompanies: number }
    suppliers: { source: number; accepted: number; exceptions: number; deleted: number; withBalance: number }
    customers: { source: number; accepted: number; exceptions: number; deleted: number; withBalance: number }
    historyRows: number
  }
  exceptionsByCode: Record<string, number>
  exceptionsRowCount: number
  exceptionsDetailCount: number
  reconciliation: {
    itemPartition: { source: number; accepted: number; exceptions: number; deleted: number; difference: number }
    lotPartition: { source: number; accepted: number; zeroExcluded: number; exceptions: number; deleted: number; difference: number }
    quantity: { sourceItemBalanceMilli: string; sourceLotBalanceMilli: string; acceptedLotsMilli: string; zeroExcludedLotsMilli: string; exceptionLotsMilli: string; unmatchedItemLotsMilli: string; itemVsLotDifferenceMilli: string; itemVsLotDifferenceExplainedByUnmatched: boolean; lotPartitionDifferenceMilli: string; equationMismatchLots: number; acceptedItemMasterBalanceMilli: string; exceptionItemMasterBalanceMilli: string; itemMasterPartitionDifferenceMilli: string }
    acceptedStock: { lots: number; baseQtyMilli: string; mappedCostPaise: number; mrpValuePaise: number; costToMrpRatio: number | null; lotsWithRoundedPaise: number; netRoundingAdjustmentMilliPaise: string; costBasis: string }
    exactBalanceEquation: { checkedLots: number; mismatches: number }
    repeatedBatches: { repeatedItemBatchGroups: number; lotsInRepeatedGroups: number; blankBatchRows: number }
    silentLoss: { items: number; lots: number; quantityMilli: string; allZero: boolean }
  }
  partyBalances: {
    customers: { rows: number; nonzero: number; totalSignedPaise: number; receivablePaise: number; advancePaise: number }
    suppliers: { rows: number; nonzero: number; totalSignedPaise: number; payablePaise: number; advancePaise: number }
    openingBalanceRows: number
    historicalSalesOutstandingPaise: number
    historicalPurchaseOutstandingPaise: number
    historicalReceiptsBalancePaise: number
    historicalSupplierPaymentsBalancePaise: number
    sourceReportReconciliationRequired: boolean
    note: string
  }
  historyCoverage: { salesHeaders: number; salesLines: number; salesLineDeleted: number; salesHeadersWithoutLines: number; salesLinesWithoutHeaders: number; purchaseHeaders: number; purchaseLines: number; purchaseLineDeleted: number; purchaseHeadersWithoutLines: number; purchaseLinesWithoutHeaders: number; customerReceipts: number; supplierPayments: number; importedAsPostings: boolean; note: string }
  classification: { importedSchedule: string; prescriptionRequired: boolean; classificationVerified: boolean; note: string }
  costBasis: { version: string; assumption: string; requiresAccountantReconciliation: boolean; note: string }
  dryRun: { postsStockLedgerOpeningBalances: boolean; requiresOwnerAccountantReview: boolean; commitBlockedUntil: string[]; on03EntryPoint: string; policy: string }
  review: { required: boolean; requiredRoles: string[]; status: 'pending' | 'acknowledged'; acknowledgements: Array<{ actorUserId: string; actorRole: string; at: string; note: string | null }> }
  files: Array<{ dataset: string; filename: string; rowCount: number; sha256: string }>
  blockers: string[]
}

interface PksResponse {
  summary: PksSummary
  exceptions: PksException[]
  migration: { id: string; status: string; presetName: string | null; sourceFingerprint: string; asOfDate: string; createdAt: string; approvedAt: string | null } | null
  files: Array<{ dataset: string; filename: string; rowCount: number; sha256: string }>
  on03: { migrationId: string; status: string; importBatchId: string; previewRowCount: number; blockingIssueCount: number; canApprove: boolean } | null
  dryRunVerification: { checked: string[]; before: Record<string, number>; after: Record<string, number>; unchanged: boolean } | null
}

const num = (value: number): string => Number(value || 0).toLocaleString('en-IN')
const money = (paise: number): string => `₹${(Number(paise || 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const qty = (milli: string): string => (Number(milli || 0) / 1000).toLocaleString('en-IN', { maximumFractionDigits: 3 })
const shortHash = (value: string | null): string => (value ? `${value.slice(0, 16)}…` : '—')
const fmtWhen = (iso: string | null): string => (iso ? new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')
const BLOCKER_LABEL: Record<string, string> = {
  OWNER_AND_ACCOUNTANT_REVIEW_REQUIRED: 'Owner and accountant review acknowledgement required',
  SOURCE_REPORT_BALANCE_RECONCILIATION_REQUIRED: 'Opening dues must be reconciled to a same-date PKS outstanding report',
  COST_BASIS_ACCOUNTANT_CONFIRMATION_REQUIRED: 'Cost basis (NET_PURC × pack qty) needs accountant confirmation against stock valuation',
  PHARMACIST_CLASSIFICATION_REVIEW_REQUIRED: 'Product drug schedule/Rx classification needs pharmacist review (PKS has no schedule field; staged unverified)',
  HISTORICAL_TRANSACTIONS_NOT_IMPORTED: 'Historical sales/purchases/payments are coverage-only and never posted',
  PRE_MIGRATION_BACKUP_AND_ON03_OWNER_APPROVAL_REQUIRED: 'Approved opening commit remains ON-03 owner gate: pre-migration backup + expected controls + owner approval',
  COST_ROUNDING_REVIEW_REQUIRED: 'One or more accepted lots needed half-up rounding to paise; accountant must confirm the rounded cost',
  NO_ACCEPTED_ROWS_TO_STAGE: 'No accepted rows to stage',
  PARTY_MASTER_COVERAGE_GAP: 'Party master table(s) missing from source',
  BALANCE_EQUATION_MISMATCH_ROWS: 'One or more lots fail OP_QTY + PURC_QTY − SALE_QTY = BL_QTY',
}

export default function PksBackupPreflightPanel({ canRun, canReview, onOpenMigration }: { canRun: boolean; canReview: boolean; onOpenMigration: (migrationId: string) => void | Promise<void> }) {
  const [sourcePath, setSourcePath] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [result, setResult] = useState<PksResponse | null>(null)
  const [reviewNote, setReviewNote] = useState('')
  if (!canReview && !canRun) return null
  const summary = result?.summary ?? null
  const ackRoles = new Set((summary?.review.acknowledgements ?? []).map((ack) => ack.actorRole))
  const missingReviewRoles = ['owner', 'accountant'].filter((role) => !ackRoles.has(role))
  const reviewComplete = missingReviewRoles.length === 0

  const run = async (mode: 'preflight' | 'dry-run'): Promise<void> => {
    const path = sourcePath.trim()
    if (!path) {
      setError('Enter the local path of the PKS backup ZIP or extracted DBF folder first.')
      return
    }
    setBusy(mode)
    setError('')
    setNotice('')
    try {
      const response = mode === 'preflight'
        ? await api<PksResponse>('/migrations/pks/preflight', { method: 'POST', body: { sourcePath: path } })
        : await api<PksResponse>('/migrations/pks/dry-run', { method: 'POST', body: { sourcePath: path } })
      setResult(response)
      if (mode === 'preflight') setNotice('Read-only preflight complete. No migration was staged and nothing was posted.')
      else if (response.migration) setNotice(`Reconciled dry run staged migration ${response.migration.id.slice(0, 8)}… through ON-03/ON-02. Nothing was posted; owner/accountant review + source-report reconciliation are still required.`)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const recordReview = async (): Promise<void> => {
    if (!result?.migration) return
    setBusy('review')
    setError('')
    setNotice('')
    try {
      const updated = await api<PksResponse>(`/migrations/${result.migration.id}/pks-preflight/review`, { method: 'POST', body: { note: reviewNote.trim() || null } })
      setResult(updated)
      setReviewNote('')
      setNotice('Review acknowledgement recorded on the local preflight sidecar. The migration stays staged; nothing is posted. Both owner + accountant acknowledgements are required by the ON-03 approval gate.')
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  return (
    <section className="pks-panel panel" data-testid="pks-preflight-panel">
      <div className="pks-head">
        <div>
          <span className="eyebrow">ON-04 · #145 · owner-directed PKS migration preflight</span>
          <h3>PKS Stockist backup — read-only preflight &amp; reconciled dry run</h3>
          <p className="panel-sub">
            Reads a local PKS Stockist v26.03 ZIP (or extracted DBF folder) <strong>read-only</strong>, verifies CRC/structure against a strict table/field allowlist, maps a versioned canonical opening dataset and stages the normal ON-03 migration for preview. <strong>No network, no source write, no posting</strong> — raw rows stay local; the downloadable report contains aggregate counts/fingerprints only.
          </p>
        </div>
        <span className="pks-chip">Read-only · dry run only</span>
      </div>
      {!canRun && <Alert tone="info" title="Reviewer access">Owner/accountant may inspect a staged PKS preflight and record review. Running a new local preflight/dry run needs the owner role (<code>store.manage</code>).</Alert>}
      <form className="pks-form" onSubmit={(event) => { event.preventDefault(); void run('dry-run') }}>
        <Field
          label="PKS backup path (local ZIP or extracted DBF folder)"
          name="pks-source-path"
          value={sourcePath}
          onChange={setSourcePath}
          placeholder="e.g. D:\\PKS_BACKUP\\PK_DATA.ZIP or /Users/…/PK_DATA"
          hint="Local path only. The backup is opened read-only, never uploaded, copied into the repo or sent to a model. Use synthetic data for screenshots/tests."
          data-testid="pks-source-path"
        />
        <div className="pks-form-actions">
          <button type="button" className="btn btn-secondary" data-testid="pks-run-preflight" disabled={Boolean(busy) || !canRun} onClick={() => void run('preflight')}>
            {busy === 'preflight' ? 'Reading backup…' : 'Run read-only preflight'}
          </button>
          <button type="submit" className="btn btn-primary" data-testid="pks-run-dry-run" disabled={Boolean(busy) || !canRun}>
            {busy === 'dry-run' ? 'Reconciling & staging…' : 'Run reconciled dry run (no posting)'}
          </button>
        </div>
      </form>
      {error && <Alert tone="error" title="PKS preflight could not complete" onDismiss={() => setError('')}>{error}</Alert>}
      {notice && <Alert tone="success" title="PKS preflight" onDismiss={() => setNotice('')}>{notice}</Alert>}

      {summary && result && (
        <div className="pks-result" data-testid="pks-result">
          <Alert tone="warning" title="Dry run only — nothing posted">
            This is a read-only preflight / reconciled dry run. No stock, lot, ledger, opening balance or sale was posted. Approved opening commit remains the ON-03 (#3) owner gate with pre-migration backup, expected-control reconciliation and source-report confirmation by the owner/accountant.
          </Alert>

          <div className="pks-cards" data-testid="pks-summary">
            <div className="pks-card"><span className="pks-card-label">Mapping version</span><strong>{summary.mappingVersion}</strong><span className="cell-sub">Source: {summary.source.kind} · {summary.source.label}</span></div>
            <div className="pks-card"><span className="pks-card-label">Backup date</span><strong>{summary.source.backupDate ?? '—'}</strong><span className="cell-sub">Opening as-of {summary.openingAsOfDate ?? '—'} · latest business date {summary.source.latestBusinessDate ?? '—'}</span></div>
            <div className="pks-card"><span className="pks-card-label">Source fingerprint</span><strong title={summary.source.sourceFingerprint}>{shortHash(summary.source.sourceFingerprint)}</strong><span className="cell-sub">CRC-verified tables {summary.source.crcVerifiedEntries} · read-only {summary.source.readOnly ? 'yes' : 'no'} · network {summary.source.networkUsed ? 'yes' : 'no'}</span></div>
            <div className="pks-card"><span className="pks-card-label">Review</span><strong>{summary.review.status === 'acknowledged' ? 'Acknowledged' : 'Pending'}</strong><span className="cell-sub">{summary.review.acknowledgements.length} acknowledgement(s) · missing: {reviewComplete ? 'none' : missingReviewRoles.join(' + ')}</span></div>
          </div>

          <div className="pks-grid-2">
            <div className="pks-box">
              <h4>Rows accounted for (zero silent loss)</h4>
              <div className="pks-kv"><span>Items: source → accepted / exception / deleted</span><strong>{num(summary.counts.items.source)} → {num(summary.counts.items.accepted)} / {num(summary.counts.items.exceptions)} / {num(summary.counts.items.deleted)}</strong></div>
              <div className="pks-kv"><span>Lots: source → accepted / zero excluded / exception / deleted</span><strong>{num(summary.counts.lots.source)} → {num(summary.counts.lots.accepted)} / {num(summary.counts.lots.zeroExcluded)} / {num(summary.counts.lots.exceptions)} / {num(summary.counts.lots.deleted)}</strong></div>
              <div className="pks-kv"><span>Customers: accepted / exception</span><strong>{num(summary.counts.customers.accepted)} / {num(summary.counts.customers.exceptions)}</strong></div>
              <div className="pks-kv"><span>Suppliers: accepted / exception</span><strong>{num(summary.counts.suppliers.accepted)} / {num(summary.counts.suppliers.exceptions)}</strong></div>
              <div className="pks-kv"><span>Exact quantity: source items = source lots = accepted + zero + exception</span><strong>{qty(summary.reconciliation.quantity.sourceItemBalanceMilli)} = {qty(summary.reconciliation.quantity.sourceLotBalanceMilli)} base · accepted {qty(summary.reconciliation.quantity.acceptedLotsMilli)} · exception {qty(summary.reconciliation.quantity.exceptionLotsMilli)} · unmatched {qty(summary.reconciliation.quantity.unmatchedItemLotsMilli)}</strong></div>
              <div className="pks-kv"><span>Partition differences / silent loss</span><strong>{num(summary.reconciliation.itemPartition.difference)} / {num(summary.reconciliation.lotPartition.difference)} / {summary.reconciliation.silentLoss.quantityMilli} {summary.reconciliation.silentLoss.allZero ? '· zero silent loss ✓' : '· REVIEW'}</strong></div>
              <div className="pks-kv"><span>Balance equation OP + PURC − SALE = BL (mismatching lots)</span><strong>{num(summary.reconciliation.exactBalanceEquation.mismatches)} of {num(summary.reconciliation.exactBalanceEquation.checkedLots)}</strong></div>
              <div className="pks-kv"><span>Repeated batch codes preserved as receipt layers</span><strong>{num(summary.reconciliation.repeatedBatches.repeatedItemBatchGroups)} groups / {num(summary.reconciliation.repeatedBatches.lotsInRepeatedGroups)} lots</strong></div>
            </div>
            <div className="pks-box">
              <h4>Accepted opening stock &amp; financial interpretation</h4>
              <div className="pks-kv"><span>Accepted lots / base qty</span><strong>{num(summary.reconciliation.acceptedStock.lots)} lots · {qty(summary.reconciliation.acceptedStock.baseQtyMilli)} base</strong></div>
              <div className="pks-kv"><span>Mapped cost / MRP value</span><strong>{money(summary.reconciliation.acceptedStock.mappedCostPaise)} / {money(summary.reconciliation.acceptedStock.mrpValuePaise)}</strong></div>
              <div className="pks-kv"><span>Cost rounding (non-exact paise lots)</span><strong>{num(summary.reconciliation.acceptedStock.lotsWithRoundedPaise)} lots · {summary.reconciliation.acceptedStock.netRoundingAdjustmentMilliPaise} milli-paise</strong></div>
              <div className="pks-kv"><span>Cost basis</span><strong>{summary.costBasis.version} · accountant confirmation required</strong></div>
              <p className="pks-note">{summary.costBasis.note}</p>
              <div className="pks-kv"><span>Classification</span><strong>{summary.classification.importedSchedule} · Rx required {summary.classification.prescriptionRequired ? 'yes' : 'no'} · verified {summary.classification.classificationVerified ? 'yes' : 'no'}</strong></div>
              <p className="pks-note">{summary.classification.note}</p>
              <div className="pks-kv"><span>Party opening balances mapped</span><strong>{num(summary.partyBalances.openingBalanceRows)} rows · customers {money(summary.partyBalances.customers.totalSignedPaise)} · suppliers {money(summary.partyBalances.suppliers.totalSignedPaise)}</strong></div>
              <p className="pks-note">{summary.partyBalances.note}</p>
            </div>
          </div>

          <div className="pks-grid-2">
            <div className="pks-box">
              <h4>Exceptions by code <span className="pks-muted">({num(summary.exceptionsRowCount)} rows; local drilldown below)</span></h4>
              <table className="pks-table">
                <thead><tr><th>Code</th><th className="num">Rows</th></tr></thead>
                <tbody>
                  {Object.entries(summary.exceptionsByCode).map(([code, count]) => <tr key={code}><td><code>{code}</code></td><td className="num">{num(count)}</td></tr>)}
                </tbody>
              </table>
            </div>
            <div className="pks-box">
              <h4>History coverage (never imported as postings)</h4>
              <div className="pks-kv"><span>Sales headers / lines (deleted lines)</span><strong>{num(summary.historyCoverage.salesHeaders)} / {num(summary.historyCoverage.salesLines)} ({num(summary.historyCoverage.salesLineDeleted)})</strong></div>
              <div className="pks-kv"><span>Sales headers without lines / lines without headers</span><strong>{num(summary.historyCoverage.salesHeadersWithoutLines)} / {num(summary.historyCoverage.salesLinesWithoutHeaders)}</strong></div>
              <div className="pks-kv"><span>Purchase headers / lines (deleted lines)</span><strong>{num(summary.historyCoverage.purchaseHeaders)} / {num(summary.historyCoverage.purchaseLines)} ({num(summary.historyCoverage.purchaseLineDeleted)})</strong></div>
              <div className="pks-kv"><span>Purchase headers without lines / lines without headers</span><strong>{num(summary.historyCoverage.purchaseHeadersWithoutLines)} / {num(summary.historyCoverage.purchaseLinesWithoutHeaders)}</strong></div>
              <div className="pks-kv"><span>Customer receipts / supplier payments</span><strong>{num(summary.historyCoverage.customerReceipts)} / {num(summary.historyCoverage.supplierPayments)}</strong></div>
              <div className="pks-kv"><span>Historical outstanding fields (sales / purchases)</span><strong>{money(summary.partyBalances.historicalSalesOutstandingPaise)} / {money(summary.partyBalances.historicalPurchaseOutstandingPaise)}</strong></div>
            </div>
          </div>

          <div className="pks-box">
            <h4>Required review &amp; commit blockers</h4>
            <ul className="pks-blockers">
              {summary.blockers.map((blocker) => <li key={blocker}><code>{blocker}</code> — {BLOCKER_LABEL[blocker] ?? 'Review required before commit'}</li>)}
            </ul>
            <p className="pks-note">Only accepted canonical rows are staged in the ON-03 migration preview (ON-02 validation). Exceptions and excluded rows are never silently imported; they remain visible here and in the local preflight sidecar.</p>
          </div>

          <details className="pks-details" data-testid="pks-exceptions-detail">
            <summary>Local-only exception drill-down — {num(result.exceptions.length)} rows (not in aggregate download/report)</summary>
            <p className="pks-note">Synthetic/local display only. This local drilldown is stored under the app data directory and is not part of the downloadable aggregate report; raw values are never logged, committed or uploaded.</p>
            <div className="pks-exceptions-scroll">
              <table className="pks-table">
                <thead><tr><th>Entity</th><th>Source ref</th><th>Batch / receipt</th><th>Qty base</th><th>Reasons</th></tr></thead>
                <tbody>
                  {result.exceptions.slice(0, 80).map((row) => (
                    <tr key={`${row.entity}:${row.index}:${row.ref}`}>
                      <td>{row.entity}</td>
                      <td>{row.ref}</td>
                      <td>{row.batchNo ?? '—'}{row.receiptId ? ` · ${row.receiptId}` : ''}</td>
                      <td className="num">{row.qtyBase ?? '—'}</td>
                      <td>{row.reasons.map((reason) => <code key={reason} className="pks-reason">{reason}</code>)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {result.exceptions.length > 80 && <p className="pks-note">Showing first 80 of {num(result.exceptions.length)} local exception rows (full detail in the local preflight sidecar).</p>}
          </details>

          {result.migration && (
            <div className="pks-box pks-staged" data-testid="pks-staged">
              <h4>Staged ON-03 migration — dry run only</h4>
              <div className="pks-kv"><span>Migration id / status</span><strong><code>{result.migration.id}</code> · {result.migration.status}</strong></div>
              <div className="pks-kv"><span>ON-02 preview rows / blocking issues</span><strong>{num(result.on03?.previewRowCount ?? 0)} rows · {num(result.on03?.blockingIssueCount ?? 0)} blocking (expected controls + pre-migration backup)</strong></div>
              {result.dryRunVerification && (
                <div className="pks-kv"><span>Business tables unchanged by dry run</span><strong>{result.dryRunVerification.unchanged ? 'YES ✓' : 'NO — investigate'} · checked {result.dryRunVerification.checked.length} tables</strong></div>
              )}
              <div className="pks-staged-actions">
                <button type="button" className="btn btn-primary btn-sm" data-testid="pks-open-migration" onClick={() => void onOpenMigration(result.migration!.id)}>Open ON-03 migration preview</button>
                <a className="btn btn-secondary btn-sm" data-testid="pks-download-md" href={`/api/migrations/${result.migration.id}/pks-preflight/report?format=md`} target="_blank" rel="noreferrer">Download reconciliation report (.md)</a>
                <a className="btn btn-secondary btn-sm" data-testid="pks-download-json" href={`/api/migrations/${result.migration.id}/pks-preflight/report?format=json`} target="_blank" rel="noreferrer">Download aggregate JSON</a>
              </div>
              <p className="pks-note">The report contains aggregate counts, fingerprints, mapping version and exception codes only — no raw rows/names. Keep both report and backup local; the backup itself is never uploaded.</p>
              {summary.review.acknowledgements.length > 0 && (
                <div className="pks-review pks-reviewed" data-testid="pks-review-ack">
                  <strong>Review acknowledgements recorded ({summary.review.acknowledgements.length}) — required roles: owner + accountant:</strong>
                  <ul>{summary.review.acknowledgements.map((ack, index) => <li key={`${ack.actorUserId}-${ack.at}-${index}`}>{ack.actorRole} · {fmtWhen(ack.at)}{ack.note ? ` — ${ack.note}` : ''}</li>)}</ul>
                  <span className="cell-sub">{reviewComplete ? 'Both owner and accountant acknowledgements are recorded. This is local preflight evidence only; it does not approve or post the migration. Commit remains the ON-03 owner gate with backup + source-report reconciliation.' : `Still missing: ${missingReviewRoles.join(' + ')} acknowledgement. The ON-03 approval gate requires BOTH roles; acknowledgements are local evidence only and never post.`}</span>
                </div>
              )}
              {!reviewComplete && (
                <div className="pks-review">
                  <Field label="Review note (optional)" name="pks-review-note" value={reviewNote} onChange={setReviewNote} placeholder="e.g. Exceptions reviewed against same-date PKS stock/outstanding reports" />
                  <button type="button" className="btn btn-secondary btn-sm" data-testid="pks-review-submit" disabled={Boolean(busy) || !canReview} onClick={() => void recordReview()}>{busy === 'review' ? 'Recording…' : 'Record owner/accountant review acknowledgement'}</button>
                  <span className="cell-sub">Sign in as the other required role (owner / accountant) to record its acknowledgement. ON-03 approval stays blocked until both are recorded, plus backup + expected controls.</span>
                </div>
              )}
            </div>
          )}

          {!result.migration && (
            <p className="pks-note">Read-only preflight only — no migration was staged. Use <strong>Run reconciled dry run (no posting)</strong> to stage the normal ON-03 migration preview.</p>
          )}
        </div>
      )}
    </section>
  )
}
