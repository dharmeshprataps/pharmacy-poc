import { useEffect, useRef, useState } from 'react'
import { api, errorMessage, type User } from '../api'
import { openingLotReconciliationText } from '../format'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import { ErrorPanel, LoadingPanel, OpsEmpty, formatMoney, formatNumber, useApi } from '../components/Ops'

/** ON-02 opening import: local templates → staged preview + source mapping → owner-only atomic approval. */

type Dataset = 'products' | 'suppliers' | 'customers' | 'opening_lots' | 'opening_balances'
const DATASETS: Dataset[] = ['products', 'suppliers', 'customers', 'opening_lots', 'opening_balances']

interface TemplateColumn {
  key: string
  label: string
  required?: boolean
  example: string
  note: string
}
interface TemplateSummary {
  dataset: Dataset
  title: string
  description: string
  columns: TemplateColumn[]
  requiredColumns: string[]
  exampleRows: Array<Record<string, string | number>>
  notes: string[]
}
interface StagedFile {
  dataset: Dataset
  filename: string
  format: string
  rowCount: number
}
interface RowIssue {
  code: string
  message: string
  field?: string
  details?: Record<string, unknown>
}
interface SuggestedMapping {
  dataset: 'products' | 'suppliers' | 'customers'
  sourceId: string
  targetId: string
  targetLabel: string
  matchedOn: string
}
interface PreviewRow {
  id: string
  dataset: Dataset
  rowNo: number
  sourceFile: string | null
  sourceRow: number | null
  sourceId: string | null
  raw: Record<string, unknown>
  outcome: 'valid' | 'mapped' | 'duplicate' | 'unmatched' | 'error'
  action: 'create' | 'reuse' | 'blocked'
  issues: RowIssue[]
  targetId: string | null
  targetLabel: string | null
  suggestedMapping: SuggestedMapping | null
  resolved: Record<string, unknown> | null
}
interface DatasetPreview {
  dataset: Dataset
  label: string
  rowCount: number
  ready: boolean
  counts: { total: number; valid: number; mapped: number; error: number; duplicate: number; unmatched: number }
  rows: PreviewRow[]
}
interface Reconciliation {
  products: { created: Array<{ sourceId: string; skuCode: string; name: string }>; reused: Array<{ sourceId: string; skuCode: string; name: string }> }
  suppliers: { created: Array<{ sourceId: string; code: string; name: string }>; reused: Array<{ sourceId: string; code: string; name: string }> }
  customers: { created: Array<{ sourceId: string; name: string }>; reused: Array<{ sourceId: string; name: string }> }
  openingLots: { count: number; qtyBase: number; totalCostPaise: number; valuationPaise: number; items: Array<{ sourceId: string; batchNo: string; qtyBase: number }> }
  openingBalances: {
    count: number
    supplierPayablePaise: number
    supplierAdvancePaise: number
    customerReceivablePaise: number
    customerAdvancePaise: number
    totalDebitPaise: number
    totalCreditPaise: number
    items: Array<{ sourceId: string; partyType: string; amountPaise: number; docNo: string }>
  }
}
interface ImportPreview {
  generatedAt: string
  batchId: string
  batchIssues: RowIssue[]
  duplicates: { approvedBatchId: string | null; approvedAt: string | null }
  datasets: Partial<Record<Dataset, DatasetPreview>>
  counts: { total: number; valid: number; mapped: number; error: number; duplicate: number; unmatched: number }
  summary: { totalRows: number; validRows: number; mappedRows: number; blockingRows: number; canApprove: boolean; readyDatasets: Dataset[]; blockedDatasets: Dataset[]; batchIssueCount: number }
  reconciliation: Reconciliation
  result: { batchId: string; approvedAt: string; approvedBy: string; auditEventId: string } | null
}
interface ImportBatchView {
  id: string
  status: 'staged' | 'approved' | 'cancelled'
  contentHash: string
  files: StagedFile[]
  mapping: { products: Record<string, string>; suppliers: Record<string, string>; customers: Record<string, string> }
  sourceLabel: string | null
  notes: string | null
  rowCount: number
  createdAt: string
  approvedAt: string | null
  cancelledAt: string | null
  duplicates: { approvedBatchId: string | null; approvedAt: string | null }
  reconciliation: Reconciliation | null
}
interface ImportBatchResponse {
  batch: ImportBatchView
  preview: ImportPreview | null
}
interface ImportListResponse {
  items: ImportBatchView[]
  total: number
}

const OUTCOME_LABEL: Record<PreviewRow['outcome'], string> = {
  valid: 'Will create',
  mapped: 'Reuse existing',
  duplicate: 'Duplicate',
  unmatched: 'Unmatched',
  error: 'Error',
}
const OUTCOME_TONE: Record<PreviewRow['outcome'], 'good' | 'info' | 'warn' | 'bad' | 'neutral'> = {
  valid: 'good',
  mapped: 'info',
  duplicate: 'warn',
  unmatched: 'warn',
  error: 'bad',
}
const DATASET_SHORT: Record<Dataset, string> = {
  products: 'Product variants',
  suppliers: 'Suppliers',
  customers: 'Customers / parties',
  opening_lots: 'Opening lots',
  opening_balances: 'Opening balances',
}

function bytesToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...Array.from(bytes.subarray(offset, offset + 0x8000)))
  }
  return btoa(binary)
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function issueCodes(row: PreviewRow): string[] {
  return row.issues.map((issue) => issue.code)
}

function rowResolvedSummary(row: PreviewRow): string {
  const r = row.resolved
  if (!r) return ''
  if (row.dataset === 'opening_lots') {
    return `${formatNumber(Number(r.qtyBase ?? 0))} base units from ${String(r.qtyUnits ?? '')} × ${String(r.unitCode ?? '')} · expiry ${String(r.expiryDate ?? '')} (${String(r.expiryPrecision ?? 'day')}) · MRP ${formatMoney(Number(r.mrpPaise ?? 0))} · lot value ${formatMoney(Number(r.valuationPaise ?? 0))}`
  }
  if (row.dataset === 'opening_balances') {
    return `${String(r.partyType ?? '')} ${String(r.partyName ?? '')} · ${formatMoney(Number(r.amountPaise ?? 0))} · doc date ${String(r.docDate ?? '')} · ref ${String(r.docNo ?? '')}`
  }
  return ''
}

export default function OpeningImportPage({ user, navigate }: { user: User; navigate: (to: string, replace?: boolean) => void }) {
  const canApprove = user.permissions.includes('store.manage')
  const [selectedFiles, setSelectedFiles] = useState<Partial<Record<Dataset, File | null>>>({})
  const [sourceLabel, setSourceLabel] = useState('Opening migration')
  const [notes, setNotes] = useState('')
  const [active, setActive] = useState<ImportBatchResponse | null>(null)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const approveKeys = useRef<Record<string, string>>({})
  const autoOpened = useRef(false)

  const templates = useApi<{ items: TemplateSummary[] }>('/imports/templates')
  const batches = useApi<ImportListResponse>('/imports?limit=20')
  const products = useApi<{ items: Array<{ id: string; name: string; skuCode: string }> }>('/products?limit=200&status=active')
  const suppliers = useApi<{ items: Array<{ id: string; code: string; name: string }> }>('/suppliers?limit=200')
  const customers = useApi<{ items: Array<{ id: string; name: string; phone: string | null }> }>('/customers?limit=200')

  const openBatch = async (batchId: string) => {
    setError('')
    setNotice('')
    setBusy('open')
    try {
      const response = await api<ImportBatchResponse>(`/imports/${batchId}`)
      setActive(response)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  // Open the most recent batch on first load so a staged/approved batch is visible straight away.
  useEffect(() => {
    if (autoOpened.current || active) return
    const first = batches.data?.items[0]
    if (first) {
      autoOpened.current = true
      void openBatch(first.id)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batches.data])

  const chooseFile = (dataset: Dataset, file: File | null) => {
    setSelectedFiles((prev) => ({ ...prev, [dataset]: file }))
    setError('')
    setNotice('')
  }

  const stageFiles = async () => {
    setError('')
    setNotice('')
    const chosen = DATASETS.map((dataset) => ({ dataset, file: selectedFiles[dataset] })).filter((entry): entry is { dataset: Dataset; file: File } => Boolean(entry.file))
    if (chosen.length === 0) {
      setError('Choose at least one template file (CSV or XLSX) before staging.')
      return
    }
    setBusy('stage')
    try {
      const files = []
      for (const entry of chosen) {
        const buffer = await entry.file.arrayBuffer()
        files.push({ dataset: entry.dataset, filename: entry.file.name, contentBase64: bytesToBase64(buffer) })
      }
      const response = await api<ImportBatchResponse>('/imports', {
        method: 'POST',
        body: { files, sourceLabel: sourceLabel.trim() || null, notes: notes.trim() || null },
      })
      setActive(response)
      setNotice('Files staged. The preview below is a dry-run — no product, stock, ledger or audit posting has happened yet.')
      setSelectedFiles({})
      batches.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const mapSource = async (dataset: 'products' | 'suppliers' | 'customers', sourceId: string | null, targetId: string) => {
    if (!active || !sourceId || !targetId) return
    setError('')
    setNotice('')
    setBusy('map')
    try {
      const response = await api<ImportBatchResponse>(`/imports/${active.batch.id}/mapping`, {
        method: 'PATCH',
        body: { mapping: { [dataset]: { [sourceId]: targetId } } },
      })
      setActive(response)
      setNotice(`Mapped source ID “${sourceId}” to the selected internal ${dataset === 'products' ? 'product SKU' : dataset === 'suppliers' ? 'supplier' : 'customer'}. The preview and reconciliation were recalculated; nothing is posted until approval.`)
      batches.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const approve = async () => {
    if (!active?.preview?.summary.canApprove) return
    setError('')
    setNotice('')
    setBusy('approve')
    try {
      const batchId = active.batch.id
      const key = (approveKeys.current[batchId] ??= `ui-opening-import-${batchId.slice(0, 8)}-${Date.now()}`)
      const response = await api<ImportBatchResponse>(`/imports/${batchId}/approve`, { method: 'POST', body: { idempotencyKey: key } })
      setActive(response)
      setNotice('Opening import approved. Opening lots, opening stock movements and dated opening ledger references were posted once in a single transaction.')
      batches.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const cancelBatch = async () => {
    if (!active) return
    setError('')
    setNotice('')
    setBusy('cancel')
    try {
      await api(`/imports/${active.batch.id}/cancel`, { method: 'POST', body: { reason: 'Cancelled on the Opening import screen' } })
      await openBatch(active.batch.id)
      setNotice('Staged batch cancelled. No business rows were posted; upload corrected files to stage a new batch.')
      batches.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const preview = active?.preview ?? null
  const batch = active?.batch ?? null
  const isApproved = batch?.status === 'approved'
  const isCancelled = batch?.status === 'cancelled'
  const blockingDatasets = preview ? DATASETS.map((dataset) => preview.datasets[dataset]).filter((ds): ds is DatasetPreview => Boolean(ds && !ds.ready)) : []

  const mapSelectFor = (row: PreviewRow) => {
    if (row.outcome === 'valid' || row.outcome === 'mapped') return null
    const codes = issueCodes(row)
    if (row.suggestedMapping) {
      const suggestion = row.suggestedMapping
      return (
        <button type="button" className="btn btn-primary btn-sm onb-map-btn" disabled={busy !== ''} onClick={() => void mapSource(suggestion.dataset, suggestion.sourceId, suggestion.targetId)}>
          <Icon name="check" size={14} /> Map to {suggestion.targetLabel}
        </button>
      )
    }
    if (row.dataset === 'opening_lots' && codes.includes('UNMATCHED_PRODUCT')) {
      return (
        <select className="onb-map-select" aria-label={`Map product source ${String(row.raw.productSourceId ?? '')} to an existing SKU`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('products', String(row.raw.productSourceId ?? ''), event.target.value)}>
          <option value="">Map product source to existing SKU…</option>
          {(products.data?.items ?? []).map((product) => (
            <option key={product.id} value={product.id}>{product.name} — {product.skuCode}</option>
          ))}
        </select>
      )
    }
    if (row.dataset === 'opening_lots' && codes.includes('UNKNOWN_SUPPLIER')) {
      return (
        <select className="onb-map-select" aria-label={`Map supplier source ${String(row.raw.supplierSourceId ?? '')} to an existing supplier`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('suppliers', String(row.raw.supplierSourceId ?? ''), event.target.value)}>
          <option value="">Map supplier source to existing supplier…</option>
          {(suppliers.data?.items ?? []).map((supplier) => (
            <option key={supplier.id} value={supplier.id}>{supplier.name} — {supplier.code}</option>
          ))}
        </select>
      )
    }
    if (row.dataset === 'opening_balances' && codes.includes('UNMATCHED_PARTY')) {
      const partyType = String(row.raw.partyType ?? '').toLowerCase()
      if (partyType === 'supplier') {
        return (
          <select className="onb-map-select" aria-label={`Map supplier party ${String(row.raw.partySourceId ?? '')} to an existing supplier`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('suppliers', String(row.raw.partySourceId ?? ''), event.target.value)}>
            <option value="">Map party source to existing supplier…</option>
            {(suppliers.data?.items ?? []).map((supplier) => (
              <option key={supplier.id} value={supplier.id}>{supplier.name} — {supplier.code}</option>
            ))}
          </select>
        )
      }
      if (partyType === 'customer') {
        return (
          <select className="onb-map-select" aria-label={`Map customer party ${String(row.raw.partySourceId ?? '')} to an existing customer`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('customers', String(row.raw.partySourceId ?? ''), event.target.value)}>
            <option value="">Map party source to existing customer…</option>
            {(customers.data?.items ?? []).map((customer) => (
              <option key={customer.id} value={customer.id}>{customer.name}{customer.phone ? ` — ${customer.phone}` : ''}</option>
            ))}
          </select>
        )
      }
    }
    if (row.dataset === 'products' && row.sourceId) {
      return (
        <select className="onb-map-select" aria-label={`Map product source ${row.sourceId} to an existing SKU`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('products', row.sourceId, event.target.value)}>
          <option value="">Map source to existing SKU…</option>
          {(products.data?.items ?? []).map((product) => (
            <option key={product.id} value={product.id}>{product.name} — {product.skuCode}</option>
          ))}
        </select>
      )
    }
    if (row.dataset === 'suppliers' && row.sourceId) {
      return (
        <select className="onb-map-select" aria-label={`Map supplier source ${row.sourceId} to an existing supplier`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('suppliers', row.sourceId, event.target.value)}>
          <option value="">Map source to existing supplier…</option>
          {(suppliers.data?.items ?? []).map((supplier) => (
            <option key={supplier.id} value={supplier.id}>{supplier.name} — {supplier.code}</option>
          ))}
        </select>
      )
    }
    if (row.dataset === 'customers' && row.sourceId) {
      return (
        <select className="onb-map-select" aria-label={`Map customer source ${row.sourceId} to an existing customer`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('customers', row.sourceId, event.target.value)}>
          <option value="">Map source to existing customer…</option>
          {(customers.data?.items ?? []).map((customer) => (
            <option key={customer.id} value={customer.id}>{customer.name}{customer.phone ? ` — ${customer.phone}` : ''}</option>
          ))}
        </select>
      )
    }
    return null
  }

  return (
    <div className="ops-page onb-page">
      <PageHeader
        eyebrow="ON-02 · MD-01 · MD-03 · INV-01 · PUR-01"
        title="Opening import"
        description="Migrate the opening catalogue, suppliers, customers, opening lots and opening dues from local CSV/XLSX files. Preview every row, map source IDs to existing masters and let the owner approve once — atomically."
        actions={<StatusPill tone={isApproved ? 'good' : preview?.summary.canApprove ? 'info' : 'neutral'}>{isApproved ? 'Approved' : batch ? 'Preview only · not posted' : 'No batch selected'}</StatusPill>}
      />

      <Alert tone="info" title="Local templates · dry-run preview · one atomic approval">
        Templates are generated locally and never call the internet. Staging and preview validate every row by dry-running the approval path inside a rolled-back transaction — no product, stock movement, ledger entry or approval audit is written before approval. Approval is owner-only and requires one idempotency key; it posts everything in a single transaction and any blocking row blocks the whole import. Use the <strong>Approve opening import</strong> button only when the preview is Ready.
      </Alert>

      {error && (
        <Alert tone="error" title="Opening import could not complete" onDismiss={() => setError('')}>
          {error}
        </Alert>
      )}
      {notice && (
        <Alert tone="success" title="Opening import" onDismiss={() => setNotice('')}>
          {notice}
        </Alert>
      )}

      <section className="panel ops-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Step 1 · Local templates</span>
            <h3>Download templates with known columns and units</h3>
          </div>
          <span className="panel-count">CSV · XLSX · synthetic example rows</span>
        </div>
        {templates.error && !templates.data && <ErrorPanel message={templates.error} onRetry={templates.reload} />}
        {templates.loading && !templates.data && <LoadingPanel label="Loading local templates…" />}
        {templates.data && (
          <div className="onb-template-grid">
            {templates.data.items.map((template) => (
              <article key={template.dataset} className="onb-template-card">
                <div className="onb-template-head">
                  <span className="onb-template-icon"><Icon name={template.dataset === 'opening_lots' ? 'inventory' : template.dataset === 'suppliers' ? 'suppliers' : template.dataset === 'customers' ? 'customers' : template.dataset === 'opening_balances' ? 'reports' : 'catalogue'} size={18} /></span>
                  <div>
                    <strong>{template.title}</strong>
                    <span className="cell-sub">{template.columns.length} columns · {template.requiredColumns.length} required · {template.exampleRows.length} example row{template.exampleRows.length === 1 ? '' : 's'}</span>
                  </div>
                </div>
                <p className="onb-template-desc">{template.description}</p>
                <div className="onb-template-actions">
                  <a className="btn btn-secondary btn-sm" href={`/api/imports/templates/${template.dataset}?format=csv`} download={`opening-import-${template.dataset}.csv`}>
                    <Icon name="download" size={14} /> CSV
                  </a>
                  <a className="btn btn-secondary btn-sm" href={`/api/imports/templates/${template.dataset}?format=xlsx`} download={`opening-import-${template.dataset}.xlsx`}>
                    <Icon name="download" size={14} /> XLSX
                  </a>
                </div>
                <details className="onb-template-details">
                  <summary>Columns &amp; units</summary>
                  <ul>
                    {template.columns.map((column) => (
                      <li key={column.key}>
                        <strong>{column.label}</strong>{column.required ? ' *' : ''} — <span className="cell-muted">{column.note || `Example: ${column.example}`}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              </article>
            ))}
          </div>
        )}
      </section>

      <section className="panel ops-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Step 2 · Stage files</span>
            <h3>Choose the filled templates</h3>
          </div>
          <span className="panel-count">CSV/XLSX · max 5 MB &amp; 2000 rows per file</span>
        </div>
        <p className="onb-help">
          Pick any combination of the five templates. Rows are matched to the dataset selected here (the file name is evidence only). Source IDs are case-insensitive; one file per dataset is usually simplest. <strong>Staging never posts business data.</strong>
        </p>
        <div className="onb-file-grid">
          {DATASETS.map((dataset) => (
            <div key={dataset} className="onb-file-card">
              <label htmlFor={`onb-file-${dataset}`}>
                <span className="eyebrow">{DATASET_SHORT[dataset]}</span>
                <strong>{selectedFiles[dataset]?.name ?? 'No file chosen'}</strong>
              </label>
              <input
                id={`onb-file-${dataset}`}
                type="file"
                name={`onb-${dataset}`}
                accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                onChange={(event) => chooseFile(dataset, event.target.files?.[0] ?? null)}
              />
              <span className="cell-sub">Download the {DATASET_SHORT[dataset].toLowerCase()} template above to see every column.</span>
            </div>
          ))}
        </div>
        <div className="onb-stage-fields">
          <Field label="Source label (optional)" name="onb-source-label" value={sourceLabel} onChange={setSourceLabel} placeholder="e.g. Opening migration from Tally" maxLength={120} />
          <Field label="Notes (optional)" name="onb-notes" value={notes} onChange={setNotes} placeholder="Who prepared the opening data / reference" maxLength={500} />
        </div>
        <div className="onb-stage-actions">
          <button type="button" className="btn btn-primary" onClick={() => void stageFiles()} disabled={busy !== '' || !DATASETS.some((dataset) => selectedFiles[dataset])}>
            <Icon name="upload" size={16} /> {busy === 'stage' ? 'Staging files…' : 'Stage files for preview'}
          </button>
          <span className="cell-sub">Only the uploaded source rows and mapping are stored; nothing posts until approval.</span>
        </div>
      </section>

      {batch && preview && (
        <section className="panel ops-panel onb-preview" aria-label="Import preview">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Step 3 · Preview &amp; mapping</span>
              <h3>{isApproved ? 'Approved opening import' : isCancelled ? 'Cancelled import batch' : preview.summary.canApprove ? 'Ready for owner approval' : 'Blocking rows need attention'}</h3>
              <span className="cell-sub onb-meta">
                Batch {batch.id.slice(0, 8)} · {formatDateTime(batch.createdAt)} · {batch.files.length} file{batch.files.length === 1 ? '' : 's'} · {formatNumber(batch.rowCount)} row{batch.rowCount === 1 ? '' : 's'} · fingerprint {batch.contentHash.slice(0, 12)}…{batch.sourceLabel ? ` · ${batch.sourceLabel}` : ''}
              </span>
            </div>
            <div className="onb-preview-actions">
              {!isApproved && !isCancelled && (
                <>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openBatch(batch.id)} disabled={busy !== ''}>
                    <Icon name="refresh" size={14} /> Refresh preview
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => void cancelBatch()} disabled={busy !== ''}>
                    <Icon name="close" size={14} /> Cancel batch
                  </button>
                  <button type="button" className="btn btn-primary btn-sm onb-approve-btn" onClick={() => void approve()} disabled={!canApprove || !preview.summary.canApprove || busy !== ''} title={canApprove ? 'Approve and post all rows atomically' : 'Only the owner can approve an opening import'}>
                    <Icon name="check" size={15} /> {busy === 'approve' ? 'Posting…' : 'Approve opening import'}
                  </button>
                </>
              )}
              {isApproved && (
                <>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/inventory')}><Icon name="inventory" size={14} /> View inventory lots</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/suppliers')}><Icon name="suppliers" size={14} /> View suppliers</button>
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/customers')}><Icon name="customers" size={14} /> View customers</button>
                </>
              )}
            </div>
          </div>

          {!canApprove && !isApproved && !isCancelled && (
            <div className="ops-readonly-note">
              <Icon name="lock" size={14} />
              <span>You can stage, preview and map source IDs. Approving the import (and posting opening stock + ledger dues) requires the store owner.</span>
            </div>
          )}

          {isApproved && (
            <Alert tone="success" title="Posted once — no duplicate possible">
              Approved {formatDateTime(batch.approvedAt)} by the store owner. Opening stock, opening movements and dated opening ledger entries were posted in one transaction; the batch is now immutable. Re-uploading the same files is blocked as a duplicate; retrying the original approval key replays this result without posting again.
              {preview.result && <span className="cell-sub onb-meta">Approval audit event {preview.result.auditEventId.slice(0, 8)}…</span>}
            </Alert>
          )}
          {isCancelled && <Alert tone="info" title="Batch cancelled">No rows from this batch were posted. Stage corrected files to begin again.</Alert>}

          {preview.batchIssues.length > 0 && (
            <div className="onb-batch-issues" role="alert">
              {preview.batchIssues.map((issue) => (
                <Alert key={issue.code} tone="warning" title={issue.code === 'DUPLICATE_IMPORT' ? 'Duplicate of an approved import' : issue.code}>
                  {issue.message}
                </Alert>
              ))}
            </div>
          )}

          <div className="stat-grid onb-stats">
            <article className="stat-card">
              <div className="stat-top"><span className="stat-icon"><Icon name="invoices" size={20} /></span><span className={`stat-indicator ${preview.summary.blockingRows === 0 ? 'stat-good' : 'stat-warn'}`} /></div>
              <div className="stat-label">Rows previewed</div>
              <div className="stat-value">{formatNumber(preview.counts.total)}</div>
              <div className="stat-detail">{formatNumber(preview.counts.valid)} will create · {formatNumber(preview.counts.mapped)} reuse existing · {formatNumber(preview.summary.blockingRows)} blocking</div>
            </article>
            <article className="stat-card">
              <div className="stat-top"><span className="stat-icon"><Icon name="inventory" size={20} /></span><span className={`stat-indicator ${preview.reconciliation.openingLots.count > 0 ? 'stat-good' : 'stat-neutral'}`} /></div>
              <div className="stat-label">Opening stock</div>
              <div className="stat-value">{formatNumber(preview.reconciliation.openingLots.qtyBase)} <span className="onb-unit">base units</span></div>
              <div className="stat-detail">{formatNumber(preview.reconciliation.openingLots.count)} opening lot{preview.reconciliation.openingLots.count === 1 ? '' : 's'} · cost {formatMoney(preview.reconciliation.openingLots.totalCostPaise)} · value {formatMoney(preview.reconciliation.openingLots.valuationPaise)}</div>
            </article>
            <article className="stat-card">
              <div className="stat-top"><span className="stat-icon"><Icon name="reports" size={20} /></span><span className={`stat-indicator ${preview.reconciliation.openingBalances.count > 0 ? 'stat-good' : 'stat-neutral'}`} /></div>
              <div className="stat-label">Opening dues (ledger)</div>
              <div className="stat-value">{formatMoney(preview.reconciliation.openingBalances.supplierPayablePaise + preview.reconciliation.openingBalances.customerReceivablePaise)}</div>
              <div className="stat-detail">supplier payable {formatMoney(preview.reconciliation.openingBalances.supplierPayablePaise)} · customer receivable {formatMoney(preview.reconciliation.openingBalances.customerReceivablePaise)} · advances hold {formatMoney(preview.reconciliation.openingBalances.supplierAdvancePaise + preview.reconciliation.openingBalances.customerAdvancePaise)}</div>
            </article>
            <article className="stat-card">
              <div className="stat-top"><span className="stat-icon"><Icon name="shield" size={20} /></span><span className={`stat-indicator ${isApproved || preview.summary.canApprove ? 'stat-good' : 'stat-warn'}`} /></div>
              <div className="stat-label">Approval gate</div>
              <div className="stat-value onb-gate">{isApproved ? 'Posted' : isCancelled ? 'Cancelled' : preview.summary.canApprove ? 'Ready' : 'Blocked'}</div>
              <div className="stat-detail">{isApproved ? 'Posted once in one transaction; batch immutable. Re-uploads are blocked and approval replay is idempotent.' : isCancelled ? 'Cancelled — no rows were posted.' : preview.summary.canApprove ? 'All rows valid or mapped; no duplicate approved batch. Owner may approve.' : 'Resolve every invalid, duplicate and unmatched row (and map source IDs) before approval.'}</div>
            </article>
          </div>

          <div className="onb-recon-grid">
            <div className="onb-recon-card">
              <span className="eyebrow">Reconciliation preview</span>
              <h4>Opening stock lots</h4>
              {preview.reconciliation.openingLots.count === 0 ? (
                <span className="cell-muted">No opening lots in this batch.</span>
              ) : (
                <ul className="onb-recon-list">
                  {preview.reconciliation.openingLots.items.map((item) => (
                    <li key={item.sourceId}><strong>{item.sourceId}</strong> · batch {item.batchNo} · {formatNumber(item.qtyBase)} base units</li>
                  ))}
                </ul>
              )}
              <span className="cell-sub">{openingLotReconciliationText({ rows: preview.datasets.opening_lots?.rows ?? [], qtyBase: preview.reconciliation.openingLots.qtyBase, lotCount: preview.reconciliation.openingLots.count, approved: isApproved })}</span>
            </div>
            <div className="onb-recon-card">
              <span className="eyebrow">Reconciliation preview</span>
              <h4>Opening dues ledger</h4>
              {preview.reconciliation.openingBalances.count === 0 ? (
                <span className="cell-muted">No opening balances in this batch.</span>
              ) : (
                <ul className="onb-recon-list">
                  {preview.reconciliation.openingBalances.items.map((item) => (
                    <li key={item.sourceId}><strong>{item.sourceId}</strong> · {item.partyType} · {formatMoney(item.amountPaise)} · {item.docNo}</li>
                  ))}
                </ul>
              )}
              <span className="cell-sub">Dated append-only opening ledger entries (entry_type/doc_type opening). No payment, allocation or cash movement is created.</span>
            </div>
          </div>

          {blockingDatasets.length > 0 && (
            <div className="onb-blocking-note">
              <Icon name="alert" size={15} /> {blockingDatasets.length} dataset{blockingDatasets.length === 1 ? '' : 's'} contain blocking rows: {blockingDatasets.map((ds) => `${ds.label} (${ds.counts.error + ds.counts.duplicate + ds.counts.unmatched})`).join(' · ')}. Nothing will post until each is fixed or mapped.
            </div>
          )}

          {DATASETS.map((dataset) => {
            const ds = preview.datasets[dataset]
            if (!ds) return null
            const shown = ds.rows.slice(0, 60)
            return (
              <section key={dataset} className="onb-dataset" aria-label={`${ds.label} preview rows`}>
                <div className="onb-dataset-head">
                  <div>
                    <span className="eyebrow">{DATASET_SHORT[dataset]}</span>
                    <h4>{ds.label} <span className="panel-count">{formatNumber(ds.rowCount)} row{ds.rowCount === 1 ? '' : 's'}</span></h4>
                  </div>
                  <div className="ops-chip-row">
                    <StatusPill tone={ds.ready ? 'good' : 'bad'}>{ds.ready ? 'All rows ready' : `${ds.counts.error + ds.counts.duplicate + ds.counts.unmatched} blocking`}</StatusPill>
                    {ds.counts.valid > 0 && <span className="onb-count-chip onb-count-valid">{formatNumber(ds.counts.valid)} create</span>}
                    {ds.counts.mapped > 0 && <span className="onb-count-chip onb-count-mapped">{formatNumber(ds.counts.mapped)} reuse</span>}
                    {ds.counts.duplicate > 0 && <span className="onb-count-chip onb-count-warn">{formatNumber(ds.counts.duplicate)} duplicate</span>}
                    {ds.counts.unmatched > 0 && <span className="onb-count-chip onb-count-warn">{formatNumber(ds.counts.unmatched)} unmatched</span>}
                    {ds.counts.error > 0 && <span className="onb-count-chip onb-count-bad">{formatNumber(ds.counts.error)} error</span>}
                  </div>
                </div>
                <div className="table-wrap">
                  <table className="data-table ops-table onb-rows-table">
                    <thead>
                      <tr>
                        <th scope="col">Row</th>
                        <th scope="col">Source ID</th>
                        <th scope="col">Outcome</th>
                        <th scope="col">Reason / action</th>
                        <th scope="col">Mapping / target</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((row) => {
                        const mapControl = !isApproved && !isCancelled ? mapSelectFor(row) : null
                        return (
                          <tr key={row.id} className={row.outcome === 'error' || row.outcome === 'duplicate' || row.outcome === 'unmatched' ? 'onb-row-blocking' : ''}>
                            <td>
                              <strong>{row.rowNo}</strong>
                              <span className="cell-sub"> {row.sourceFile ? `${row.sourceFile} · ` : ''}line {row.sourceRow ?? '—'}</span>
                            </td>
                            <td><span className="ops-code">{row.sourceId ?? '—'}</span></td>
                            <td><StatusPill tone={OUTCOME_TONE[row.outcome]}>{OUTCOME_LABEL[row.outcome]}</StatusPill></td>
                            <td>
                              {row.outcome === 'valid' && (
                                <span>
                                  {row.targetLabel ?? (row.dataset === 'opening_lots' || row.dataset === 'opening_balances' ? 'Will create' : 'Will create new record')}
                                  {rowResolvedSummary(row) && <span className="cell-sub onb-resolved">{rowResolvedSummary(row)}</span>}
                                </span>
                              )}
                              {row.outcome === 'mapped' && <span>Reuse existing <strong>{row.targetLabel}</strong> (no overwrite)</span>}
                              {(row.outcome === 'error' || row.outcome === 'duplicate' || row.outcome === 'unmatched') && (
                                <ul className="onb-issue-list">
                                  {row.issues.map((issue, index) => (
                                    <li key={`${issue.code}-${index}`}>
                                      <span className="ops-code onb-issue-code">{issue.code}</span> {issue.message}
                                    </li>
                                  ))}
                                </ul>
                              )}
                            </td>
                            <td>
                              {row.targetId && row.outcome !== 'mapped' ? <span className="cell-sub">Target {row.targetId.slice(0, 8)}…</span> : null}
                              {mapControl}
                              {!mapControl && row.outcome === 'mapped' && <span className="cell-sub">Mapped</span>}
                              {!mapControl && (row.outcome === 'valid' || row.outcome === 'mapped') && row.targetLabel && <span className="cell-sub">{row.targetId ? `Internal ID ${row.targetId.slice(0, 8)}…` : 'New record'}</span>}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                {ds.rows.length > shown.length && <span className="cell-sub onb-more">Showing first {shown.length} of {formatNumber(ds.rows.length)} rows — fix blocking rows or split the file; approval still validates every row.</span>}
              </section>
            )
          })}
        </section>
      )}

      {batch && !preview && (
        <section className="panel ops-panel">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Selected batch</span>
              <h3>{batch.status === 'cancelled' ? 'Cancelled import batch' : 'Approved opening import'}</h3>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void openBatch(batch.id)}><Icon name="refresh" size={14} /> Reopen</button>
          </div>
          <p className="onb-help">Batch {batch.id.slice(0, 8)} · {batch.status} · {formatNumber(batch.rowCount)} source row{batch.rowCount === 1 ? '' : 's'}. This batch was cancelled or its stored preview is unavailable.</p>
        </section>
      )}

      <section className="panel ops-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Import history</span>
            <h3>Recent opening import batches</h3>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => batches.reload()} disabled={batches.loading}><Icon name="refresh" size={14} /> Refresh</button>
        </div>
        {batches.error && !batches.data && <ErrorPanel message={batches.error} onRetry={batches.reload} />}
        {batches.loading && !batches.data && <LoadingPanel label="Loading recent import batches…" />}
        {batches.data && batches.data.items.length === 0 && (
          <OpsEmpty icon="upload" title="No opening import batches yet">Stage the five local templates above; preview and mapping come first, owner approval is always the last step.</OpsEmpty>
        )}
        {batches.data && batches.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="data-table ops-table onb-batches-table">
              <thead>
                <tr>
                  <th scope="col">Batch</th>
                  <th scope="col">Status</th>
                  <th scope="col">Rows / files</th>
                  <th scope="col">Created</th>
                  <th scope="col">Source</th>
                  <th scope="col">Opening result</th>
                  <th scope="col">Action</th>
                </tr>
              </thead>
              <tbody>
                {batches.data.items.map((item) => (
                  <tr key={item.id}>
                    <td><span className="ops-code">{item.id.slice(0, 8)}…</span></td>
                    <td><StatusPill tone={item.status === 'approved' ? 'good' : item.status === 'cancelled' ? 'neutral' : 'info'}>{item.status === 'approved' ? 'Approved' : item.status === 'cancelled' ? 'Cancelled' : 'Staged · preview only'}</StatusPill></td>
                    <td>{formatNumber(item.rowCount)} rows · {item.files.length} files</td>
                    <td>{formatDateTime(item.createdAt)}</td>
                    <td>{item.sourceLabel ?? '—'}</td>
                    <td>{item.reconciliation ? `${formatNumber(item.reconciliation.openingLots.qtyBase)} base units · ${formatMoney(item.reconciliation.openingBalances.supplierPayablePaise + item.reconciliation.openingBalances.customerReceivablePaise)} dues` : item.status === 'cancelled' ? 'No posting' : 'Not posted'}</td>
                    <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => void openBatch(item.id)} disabled={busy !== ''}>{active?.batch.id === item.id ? 'Selected' : item.status === 'staged' ? 'Open preview' : 'View result'}</button></td>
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
