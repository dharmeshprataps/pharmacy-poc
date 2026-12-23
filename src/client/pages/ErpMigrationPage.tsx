import { useEffect, useMemo, useRef, useState } from 'react'
import { api, errorMessage, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import { ErrorPanel, LoadingPanel, OpsEmpty, formatMoney, formatNumber, useApi } from '../components/Ops'
import PksBackupPreflightPanel from '../components/PksBackupPreflightPanel'

/** ON-03 guided legacy ERP migration and reconciliation — a wizard over the ON-02 opening import. */

type Dataset = 'products' | 'suppliers' | 'customers' | 'opening_lots' | 'opening_balances'
type Step = 1 | 2 | 3 | 4
const DATASETS: Dataset[] = ['products', 'suppliers', 'customers', 'opening_lots', 'opening_balances']
const DATASET_SHORT: Record<Dataset, string> = {
  products: 'Product variants', suppliers: 'Suppliers', customers: 'Customers / parties', opening_lots: 'Opening lots', opening_balances: 'Opening balances',
}
const STEPS: Array<{ n: Step; label: string }> = [
  { n: 1, label: 'Source & field mapping' },
  { n: 2, label: 'Reconcile & preview' },
  { n: 3, label: 'Backup & cutover' },
  { n: 4, label: 'Cutover report' },
]
const NO_UNDO_NOTE = 'An approved cutover is immutable and cannot be undone or deleted here. Corrections use audited stock/ledger workflows (cycle counts and approved adjustments, quarantine/recall, supplier credits/claims, ledger corrections). To retry after an operator-level inconsistency, restore the pre-migration backup from Settings → Backup & restore first, take a fresh pre-migration backup of the restored state, then retry the staged cutover (or cancel it and stage a corrected new migration). Approval is atomic: an interrupted cutover rolls back in place and can be retried with the same key.'

interface Preset {
  id: string
  name: string
  description: string
  notes: string[]
}
interface PresetResponse {
  items: Preset[]
  datasets: Dataset[]
  fields: Record<Dataset, Array<{ key: string; label: string; required: boolean; note: string }>>
  guidance: string[]
}
interface InspectFile {
  dataset: Dataset
  filename: string
  format: string
  headerRow: number
  headers: string[]
  dataRowCount: number
  mapping: Record<string, string>
  suggestedMapping: Record<string, string>
  missingRequiredFields: string[]
  missingRequiredColumns: string[]
  unmatchedExplicitFields: Array<{ field: string; label: string }>
  unmappedSourceHeaders: string[]
  canStage: boolean
}
interface InspectResult {
  preset: { id: string | null; name: string }
  files: InspectFile[]
  canStage: boolean
}
interface RowIssue {
  code: string
  message: string
  field?: string
  details?: Record<string, unknown>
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
  suggestedMapping: { dataset: 'products' | 'suppliers' | 'customers'; sourceId: string; targetId: string; targetLabel: string; matchedOn: string } | null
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
interface PreviewReconciliation {
  openingLots: { count: number; qtyBase: number; totalCostPaise: number; valuationPaise: number; items: Array<{ sourceId: string; batchNo: string; qtyBase: number }> }
  openingBalances: {
    count: number
    supplierPayablePaise: number
    customerReceivablePaise: number
    supplierAdvancePaise: number
    customerAdvancePaise: number
    items: Array<{ sourceId: string; partyType: 'supplier' | 'customer'; partyId: string | null; partyName: string | null; amountPaise: number; docNo: string; docDate: string; reference: string | null }>
  }
}
interface Preview {
  batchIssues: RowIssue[]
  datasets: Partial<Record<Dataset, DatasetPreview>>
  counts: { total: number; valid: number; mapped: number; error: number; duplicate: number; unmatched: number }
  summary: { blockingRows: number; canApprove: boolean; blockedDatasets: Dataset[]; batchIssueCount: number }
  reconciliation: PreviewReconciliation
}
interface MigrationFile {
  dataset: Dataset
  filename: string
  format: string
  sha256: string
  sizeBytes: number
  rowCount: number
  columnMap: Record<string, string>
  presetId: string | null
}
interface PreMigrationBackup {
  runId: string
  kind: string
  filename: string
  archivePath: string | null
  archiveSha256: string | null
  sizeBytes: number
  status: string
  verifiedAt: string | null
  createdAt: string
  createdBy: string
}
interface MigrationView {
  id: string
  status: 'staged' | 'approved' | 'cancelled'
  importBatchId: string
  presetId: string | null
  presetName: string | null
  sourceLabel: string | null
  asOfDate: string
  sourceFingerprint: string
  notes: string | null
  files: MigrationFile[]
  expected: Record<string, number | null>
  resolutions: Record<string, string>
  preMigrationBackup: PreMigrationBackup | null
  createdBy: string
  createdAt: string
  updatedAt: string
  approvedBy: string | null
  approvedAt: string | null
  cancelledBy: string | null
  cancelledAt: string | null
}
interface ReconRow {
  key: string
  label: string
  required: boolean
  unit: 'paise' | 'base_units'
  basis: string
  expected: number | null
  actual: number
  difference: number | null
  status: 'matched' | 'discrepancy' | 'incomplete' | 'not_checked'
  resolution: string | null
  resolved: boolean
}
interface BillLiability {
  sourceId: string
  partyType: 'supplier' | 'customer'
  partyId: string | null
  partyName: string | null
  document: string
  docDate: string
  reference: string | null
  amountPaise: number
  direction: 'customer_receivable' | 'supplier_payable' | 'customer_advance' | 'supplier_advance'
}
interface ReconciliationAssessment {
  asOfDate: string
  rows: ReconRow[]
  expectedComplete: boolean
  matchedCount: number
  discrepancyCount: number
  resolvedDiscrepancyCount: number
  unresolvedDiscrepancyCount: number
  billLevelLiabilities: BillLiability[]
  stockValuation: { lotCount: number; qtyBase: number; totalCostPaise: number; valuationPaise: number }
  duplicateSourceDocument: { sourceFingerprint: string; approvedMigrationId: string | null; approvedImportBatchId: string | null; otherStagedMigrationId: string | null }
  preMigrationBackup: PreMigrationBackup | null
  definitions: string[]
}
interface AppliedReconciliation {
  products: { created: Array<{ sourceId: string; skuCode: string; name: string }>; reused: Array<{ sourceId: string; skuCode: string; name: string }> }
  suppliers: { created: Array<{ sourceId: string; code: string; name: string }>; reused: Array<{ sourceId: string; code: string; name: string }> }
  customers: { created: Array<{ sourceId: string; name: string }>; reused: Array<{ sourceId: string; name: string }> }
  openingLots: { count: number; qtyBase: number; totalCostPaise: number; valuationPaise: number; items: Array<{ sourceId: string; batchNo: string; qtyBase: number; expiryDate?: string; mrpPaise?: number; valuationPaise?: number }> }
  openingBalances: { count: number; supplierPayablePaise: number; customerReceivablePaise: number; supplierAdvancePaise: number; customerAdvancePaise: number; items: Array<{ sourceId: string; partyType: string; partyName: string | null; amountPaise: number; docNo: string; docDate: string }> }
}
interface CutoverReport {
  schemaVersion: number
  status: 'draft' | 'approved'
  migrationId: string
  storeId: string
  storeName: string | null
  generatedAt: string
  asOfDate: string
  preset: { id: string | null; name: string | null }
  sourceLabel: string | null
  sourceFingerprint: string
  files: MigrationFile[]
  reconciliation: {
    rows: ReconRow[]
    stockValuation: ReconciliationAssessment['stockValuation']
    billLevelLiabilities: BillLiability[]
    expectedComplete: boolean
    matchedCount: number
    discrepancyCount: number
    resolvedDiscrepancyCount: number
    unresolvedDiscrepancyCount: number
    totalsBasis: string[]
  }
  applied: AppliedReconciliation
  appliedPreview: boolean
  counts: { total: number; valid: number; mapped: number; error: number; duplicate: number; unmatched: number }
  cutover: {
    approvedAt: string | null
    approvedBy: string | null
    approvedByDisplayName: string | null
    migrationAuditEventId: string | null
    importApprovalAuditEventId: string | null
    preMigrationBackup: PreMigrationBackup | null
    noUndoPolicy: string
  }
  blockingIssues: RowIssue[]
  statement: string
}
interface MigrationDetail {
  migration: MigrationView
  preview: Preview | null
  reconciliation: ReconciliationAssessment | null
  blockingIssues: RowIssue[]
  canApprove: boolean
  report: CutoverReport | null
}
interface MigrationListResponse {
  items: Array<MigrationView & { fileCount: number; rowCount: number; reconciliation: { openingStockValuePaise: number; customerDuesPaise: number; supplierDuesPaise: number; resolvedDiscrepancies: number } | null }>
  total: number
}

function bytesToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) binary += String.fromCharCode(...Array.from(bytes.subarray(offset, offset + 0x8000)))
  return btoa(binary)
}

function formatDateTime(iso: string | null): string {
  if (!iso) return '—'
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function paiseInput(paise: number | null | undefined): string {
  if (paise === null || paise === undefined) return ''
  const negative = paise < 0
  const abs = Math.abs(paise)
  return `${negative ? '-' : ''}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`
}

function parseAmountInput(text: string, unit: 'paise' | 'base_units'): { ok: boolean; value: number | null } {
  const t = text.trim()
  if (t === '') return { ok: true, value: null }
  if (unit === 'base_units') {
    if (!/^\d+$/.test(t)) return { ok: false, value: null }
    const n = Number(t)
    return Number.isSafeInteger(n) ? { ok: true, value: n } : { ok: false, value: null }
  }
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(t)
  if (!match) return { ok: false, value: null }
  const total = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'))
  return Number.isSafeInteger(total) ? { ok: true, value: total } : { ok: false, value: null }
}

function signedMoney(paise: number | null): string {
  if (paise === null) return '—'
  return `${paise > 0 ? '+' : ''}${formatMoney(paise)}`
}
function signedQty(qty: number | null): string {
  if (qty === null) return '—'
  return `${qty > 0 ? '+' : ''}${formatNumber(qty)}`
}

const OUTCOME_LABEL: Record<PreviewRow['outcome'], string> = { valid: 'Will create', mapped: 'Reuse existing', duplicate: 'Duplicate', unmatched: 'Unmatched', error: 'Error' }
const OUTCOME_TONE: Record<PreviewRow['outcome'], 'good' | 'info' | 'warn' | 'bad' | 'neutral'> = { valid: 'good', mapped: 'info', duplicate: 'warn', unmatched: 'warn', error: 'bad' }
const BILL_DIRECTION: Record<BillLiability['direction'], string> = {
  customer_receivable: 'Customer receivable', supplier_payable: 'Supplier payable', customer_advance: 'Customer advance', supplier_advance: 'Supplier advance',
}
const RECON_STATUS_TONE: Record<ReconRow['status'], 'good' | 'warn' | 'bad' | 'neutral'> = { matched: 'good', discrepancy: 'warn', incomplete: 'bad', not_checked: 'neutral' }
const RECON_STATUS_LABEL: Record<ReconRow['status'], string> = { matched: 'Matched', discrepancy: 'Discrepancy', incomplete: 'Expected missing', not_checked: 'Not checked' }

function statusPillFor(migration: MigrationView | null, canApprove?: boolean) {
  if (!migration) return <StatusPill tone="neutral">No migration open</StatusPill>
  if (migration.status === 'approved') return <StatusPill tone="good">Cutover approved</StatusPill>
  if (migration.status === 'cancelled') return <StatusPill tone="neutral">Cancelled</StatusPill>
  return <StatusPill tone={canApprove ? 'info' : 'warn'}>{canApprove ? 'Ready for owner approval' : 'Staged · dry run only'}</StatusPill>
}

export default function ErpMigrationPage({ user, navigate }: { user: User; navigate: (to: string, replace?: boolean) => void }) {
  const canApprove = user.permissions.includes('store.manage')
  const canBackup = user.permissions.includes('backup.manage')
  const [presetId, setPresetId] = useState('legacy-erp-export')
  const [asOf, setAsOf] = useState('')
  const [sourceLabel, setSourceLabel] = useState('Legacy ERP cutover')
  const [notes, setNotes] = useState('')
  const [selectedFiles, setSelectedFiles] = useState<Partial<Record<Dataset, File | null>>>({})
  const [inspect, setInspect] = useState<InspectResult | null>(null)
  const [inspectMaps, setInspectMaps] = useState<Partial<Record<Dataset, Record<string, string>>>>({})
  const [active, setActive] = useState<MigrationDetail | null>(null)
  const [step, setStep] = useState<Step>(1)
  const [expectedInputs, setExpectedInputs] = useState<Record<string, string>>({})
  const [resolutionInputs, setResolutionInputs] = useState<Record<string, string>>({})
  const [reconAsOf, setReconAsOf] = useState('')
  const [confirmCutover, setConfirmCutover] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const approveKeys = useRef<Record<string, string>>({})

  const presets = useApi<PresetResponse>('/migrations/presets')
  const migrations = useApi<MigrationListResponse>('/migrations?limit=20')
  const products = useApi<{ items: Array<{ id: string; name: string; skuCode: string }> }>('/products?limit=200&status=active')
  const suppliers = useApi<{ items: Array<{ id: string; code: string; name: string }> }>('/suppliers?limit=200')
  const customers = useApi<{ items: Array<{ id: string; name: string; phone: string | null }> }>('/customers?limit=200')

  // Keep editable reconciliation inputs in sync with the server detail that was just loaded/saved.
  useEffect(() => {
    if (!active) {
      setExpectedInputs({})
      setResolutionInputs({})
      setReconAsOf('')
      setConfirmCutover(false)
      return
    }
    const nextExpected: Record<string, string> = {}
    for (const row of active.reconciliation?.rows ?? []) {
      nextExpected[row.key] = row.expected === null ? '' : row.unit === 'paise' ? paiseInput(row.expected) : String(row.expected)
    }
    for (const [key, value] of Object.entries(active.migration.expected)) {
      if (!(key in nextExpected)) nextExpected[key] = value === null ? '' : key === 'openingStockBaseQty' ? String(value) : paiseInput(value)
    }
    setExpectedInputs(nextExpected)
    setResolutionInputs({ ...active.migration.resolutions })
    setReconAsOf(active.migration.asOfDate)
    setConfirmCutover(false)
  }, [active])

  const preset = presets.data?.items.find((item) => item.id === presetId) ?? null
  const chosenFiles = DATASETS.map((dataset) => ({ dataset, file: selectedFiles[dataset] ?? null })).filter((entry): entry is { dataset: Dataset; file: File } => Boolean(entry.file))

  const missingRequiredByDataset = useMemo(() => {
    const missing: Partial<Record<Dataset, string[]>> = {}
    if (!inspect || !presets.data) return missing
    for (const file of inspect.files) {
      const map = inspectMaps[file.dataset] ?? {}
      const required = (presets.data.fields[file.dataset] ?? []).filter((field) => field.required && !String(map[field.key] ?? '').trim())
      if (required.length > 0) missing[file.dataset] = required.map((field) => field.label)
    }
    return missing
  }, [inspect, inspectMaps, presets.data])
  const canStage = Boolean(inspect?.files.length) && Object.keys(missingRequiredByDataset).length === 0

  const openMigration = async (migrationId: string) => {
    setError('')
    setNotice('')
    setBusy(`open:${migrationId}`)
    try {
      const detail = await api<MigrationDetail>(`/migrations/${migrationId}`)
      setActive(detail)
      setInspect(null)
      setSelectedFiles({})
      setStep(detail.migration.status === 'approved' ? 4 : 2)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const chooseFile = (dataset: Dataset, file: File | null) => {
    setSelectedFiles((prev) => ({ ...prev, [dataset]: file }))
    setInspect(null)
    setError('')
    setNotice('')
  }

  const inspectSources = async () => {
    if (chosenFiles.length === 0) {
      setError('Choose at least one legacy ERP export file (CSV or XLSX) before inspecting field mapping.')
      return
    }
    setError('')
    setNotice('')
    setBusy('inspect')
    try {
      const files = []
      for (const entry of chosenFiles) files.push({ dataset: entry.dataset, filename: entry.file.name, contentBase64: bytesToBase64(await entry.file.arrayBuffer()) })
      const result = await api<InspectResult>('/migrations/inspect', { method: 'POST', body: { presetId: presetId === 'custom' ? null : presetId, files } })
      setInspect(result)
      const maps: Partial<Record<Dataset, Record<string, string>>> = {}
      for (const file of result.files) maps[file.dataset] = { ...file.mapping }
      setInspectMaps(maps)
      setNotice(`Detected source headers in ${result.files.length} file${result.files.length === 1 ? '' : 's'}. Review and edit the per-file mapping below — nothing has been staged or posted yet.`)
      setStep(1)
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const stageMigration = async () => {
    if (!inspect) {
      setError('Inspect the source files and review their field mapping before staging the migration.')
      return
    }
    if (!canStage) {
      setError('Map every required canonical field to a source column before staging the migration.')
      return
    }
    setError('')
    setNotice('')
    setBusy('stage')
    try {
      const files = []
      for (const inspected of inspect.files) {
        const chosen = chosenFiles.find((entry) => entry.dataset === inspected.dataset)
        if (!chosen) continue
        const map = inspectMaps[inspected.dataset] ?? {}
        const columnMap: Record<string, string> = {}
        for (const [key, value] of Object.entries(map)) if (String(value ?? '').trim() !== '') columnMap[key] = String(value).trim()
        files.push({ dataset: inspected.dataset, filename: inspected.filename, contentBase64: bytesToBase64(await chosen.file.arrayBuffer()), columnMap })
      }
      const detail = await api<MigrationDetail>('/migrations', {
        method: 'POST',
        body: { presetId: presetId === 'custom' ? null : presetId, files, asOfDate: asOf.trim() || undefined, sourceLabel: sourceLabel.trim() || null, notes: notes.trim() || null },
      })
      setActive(detail)
      setSelectedFiles({})
      setInspect(null)
      setInspectMaps({})
      setStep(2)
      setNotice('Source files staged with their field mapping. This is a dry run — no product, stock, ledger or audit posting exists until the owner approves the cutover. Next: enter the legacy expected totals and resolve any discrepancy.')
      migrations.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const updateMapping = (dataset: Dataset, fieldKey: string, value: string) => {
    setInspectMaps((prev) => ({ ...prev, [dataset]: { ...(prev[dataset] ?? {}), [fieldKey]: value } }))
  }

  const saveReconciliation = async () => {
    if (!active || !active.reconciliation) return
    setError('')
    setNotice('')
    const expected: Record<string, number | null> = {}
    for (const row of active.reconciliation.rows) {
      const parsed = parseAmountInput(expectedInputs[row.key] ?? '', row.unit)
      if (!parsed.ok) {
        setError(`${row.label}: enter ${row.unit === 'paise' ? 'a non-negative rupee amount with up to 2 decimals (e.g. 2415.00)' : 'a non-negative whole number of base units'}.`)
        return
      }
      expected[row.key] = parsed.value
    }
    const resolutions: Record<string, string> = {}
    for (const row of active.reconciliation.rows) resolutions[row.key] = (resolutionInputs[row.key] ?? '').trim()
    const body: Record<string, unknown> = { expected, resolutions }
    if (reconAsOf.trim() !== active.migration.asOfDate) body.asOfDate = reconAsOf.trim() || null
    setBusy('reconcile')
    const hadBackup = Boolean(active.migration.preMigrationBackup)
    try {
      const detail = await api<MigrationDetail>(`/migrations/${active.migration.id}/reconciliation`, { method: 'PATCH', body })
      setActive(detail)
      const invalidated = hadBackup && !detail.migration.preMigrationBackup
      setNotice(
        invalidated
          ? 'Reconciliation saved and the dry-run recalculated. The previous pre-migration backup was invalidated because the reconciliation inputs changed — create a fresh pre-migration backup in Step 3 before cutover.'
          : 'Reconciliation saved and the dry-run recalculated. Expected vs actual totals and any explicit discrepancy resolutions are shown below; nothing has been posted.',
      )
      migrations.reload()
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
    const hadBackup = Boolean(active.migration.preMigrationBackup)
    try {
      const detail = await api<MigrationDetail>(`/migrations/${active.migration.id}/mapping`, { method: 'PATCH', body: { mapping: { [dataset]: { [sourceId]: targetId } } } })
      setActive(detail)
      const invalidated = hadBackup && !detail.migration.preMigrationBackup
      setNotice(
        `Mapped legacy source ID “${sourceId}” to the selected internal ${dataset === 'products' ? 'product SKU' : dataset === 'suppliers' ? 'supplier' : 'customer'}. The preview and reconciliation were recalculated; nothing is posted until cutover approval.` +
          (invalidated ? ' The previous pre-migration backup was invalidated because mapping inputs changed — create a fresh backup in Step 3 before cutover.' : ''),
      )
      migrations.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const makeBackup = async () => {
    if (!active) return
    setError('')
    setNotice('')
    setBusy('backup')
    try {
      const detail = await api<MigrationDetail>(`/migrations/${active.migration.id}/backup`, { method: 'POST', body: {} })
      setActive(detail)
      setNotice(`Pre-migration backup verified: ${detail.migration.preMigrationBackup?.filename ?? 'backup archive'}. The owner may now approve the cutover; the backup is the documented recovery path if the cutover must be retried later.`)
      migrations.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const approveCutover = async () => {
    if (!active || !active.canApprove || !confirmCutover) return
    setError('')
    setNotice('')
    setBusy('approve')
    try {
      const id = active.migration.id
      const key = (approveKeys.current[id] ??= `ui-erp-migration-${id.slice(0, 8)}-${Date.now()}`)
      const detail = await api<MigrationDetail>(`/migrations/${id}/approve`, { method: 'POST', body: { idempotencyKey: key } })
      setActive(detail)
      setStep(4)
      setNotice('Cutover approved. Opening products, parties, lots, stock movements and dated ledger references were posted once in one atomic transaction; the approved report is now immutable.')
      migrations.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const cancelStaged = async () => {
    if (!active) return
    setError('')
    setNotice('')
    setBusy('cancel')
    try {
      const detail = await api<MigrationDetail>(`/migrations/${active.migration.id}/cancel`, { method: 'POST', body: { reason: 'Cancelled on the Legacy ERP migration screen' } })
      setActive(detail)
      setStep(2)
      setNotice('Staged migration cancelled. Nothing was posted; the source fingerprint was not consumed, so corrected files can be staged as a new migration.')
      migrations.reload()
    } catch (err) {
      setError(errorMessage(err))
    } finally {
      setBusy('')
    }
  }

  const startNew = () => {
    setActive(null)
    setStep(1)
    setSelectedFiles({})
    setInspect(null)
    setInspectMaps({})
    setExpectedInputs({})
    setResolutionInputs({})
    setReconAsOf('')
    setConfirmCutover(false)
    setError('')
    setNotice('')
    migrations.reload()
  }

  const stepEnabled = (n: Step) => {
    if (n === 1) return true
    if (n === 2 || n === 3) return Boolean(active) && active?.migration.status === 'staged'
    return Boolean(active?.report)
  }

  const preview = active?.preview ?? null
  const assessment = active?.reconciliation ?? null
  const blocking = active?.blockingIssues ?? []
  const rowByKey = new Map((assessment?.rows ?? []).map((row) => [row.key, row]))

  const unresolvedRows: PreviewRow[] = []
  if (preview) {
    for (const dataset of DATASETS) {
      for (const row of preview.datasets[dataset]?.rows ?? []) {
        if (row.outcome !== 'valid' && row.outcome !== 'mapped') unresolvedRows.push(row)
      }
    }
  }

  const mapSelectFor = (row: PreviewRow) => {
    if (!active || active.migration.status !== 'staged') return null
    const codes = row.issues.map((issue) => issue.code)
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
          {(products.data?.items ?? []).map((product) => <option key={product.id} value={product.id}>{product.name} — {product.skuCode}</option>)}
        </select>
      )
    }
    if (row.dataset === 'opening_lots' && codes.includes('UNKNOWN_SUPPLIER')) {
      return (
        <select className="onb-map-select" aria-label={`Map supplier source ${String(row.raw.supplierSourceId ?? '')} to an existing supplier`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('suppliers', String(row.raw.supplierSourceId ?? ''), event.target.value)}>
          <option value="">Map supplier source to existing supplier…</option>
          {(suppliers.data?.items ?? []).map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name} — {supplier.code}</option>)}
        </select>
      )
    }
    if (row.dataset === 'opening_balances' && codes.includes('UNMATCHED_PARTY')) {
      const partyType = String(row.raw.partyType ?? '').toLowerCase()
      if (partyType === 'supplier') {
        return (
          <select className="onb-map-select" aria-label={`Map supplier party ${String(row.raw.partySourceId ?? '')} to an existing supplier`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('suppliers', String(row.raw.partySourceId ?? ''), event.target.value)}>
            <option value="">Map party source to existing supplier…</option>
            {(suppliers.data?.items ?? []).map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name} — {supplier.code}</option>)}
          </select>
        )
      }
      if (partyType === 'customer') {
        return (
          <select className="onb-map-select" aria-label={`Map customer party ${String(row.raw.partySourceId ?? '')} to an existing customer`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('customers', String(row.raw.partySourceId ?? ''), event.target.value)}>
            <option value="">Map party source to existing customer…</option>
            {(customers.data?.items ?? []).map((customer) => <option key={customer.id} value={customer.id}>{customer.name}{customer.phone ? ` — ${customer.phone}` : ''}</option>)}
          </select>
        )
      }
    }
    if (row.dataset === 'products' && row.sourceId) {
      return (
        <select className="onb-map-select" aria-label={`Map product source ${row.sourceId} to an existing SKU`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('products', row.sourceId, event.target.value)}>
          <option value="">Map source to existing SKU…</option>
          {(products.data?.items ?? []).map((product) => <option key={product.id} value={product.id}>{product.name} — {product.skuCode}</option>)}
        </select>
      )
    }
    if (row.dataset === 'suppliers' && row.sourceId) {
      return (
        <select className="onb-map-select" aria-label={`Map supplier source ${row.sourceId} to an existing supplier`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('suppliers', row.sourceId, event.target.value)}>
          <option value="">Map source to existing supplier…</option>
          {(suppliers.data?.items ?? []).map((supplier) => <option key={supplier.id} value={supplier.id}>{supplier.name} — {supplier.code}</option>)}
        </select>
      )
    }
    if (row.dataset === 'customers' && row.sourceId) {
      return (
        <select className="onb-map-select" aria-label={`Map customer source ${row.sourceId} to an existing customer`} defaultValue="" disabled={busy !== ''} onChange={(event) => void mapSource('customers', row.sourceId, event.target.value)}>
          <option value="">Map source to existing customer…</option>
          {(customers.data?.items ?? []).map((customer) => <option key={customer.id} value={customer.id}>{customer.name}{customer.phone ? ` — ${customer.phone}` : ''}</option>)}
        </select>
      )
    }
    return null
  }

  const renderReconTable = (rows: ReconRow[], editable: boolean, tableLabel: string) => (
    <div className="table-wrap">
      <table className="data-table ops-table mig-recon-table" aria-label={tableLabel} data-testid="mig-recon-table">
        <thead>
          <tr>
            <th scope="col">Control</th>
            <th scope="col">Expected</th>
            <th scope="col">Actual</th>
            <th scope="col">Difference</th>
            <th scope="col">Status</th>
            <th scope="col">Explicit resolution</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} data-testid={`mig-recon-row-${row.key}`} className={row.status === 'discrepancy' || row.status === 'incomplete' ? 'mig-recon-attention' : ''}>
              <td>
                <strong>{row.label}{row.required ? ' *' : ''} {!row.required && <span className="onb-count-chip">optional</span>}</strong>
                <span className="cell-sub mig-basis">{row.basis}</span>
              </td>
              <td>
                {editable ? (
                  <div className="mig-expected-wrap">
                    {row.unit === 'paise' && <span className="mig-rupee">₹</span>}
                    <input
                      id={`mig-expected-${row.key}`}
                      name={`mig-expected-${row.key}`}
                      className="mig-expected-input"
                      aria-label={`Expected ${row.label}${row.unit === 'paise' ? ' in rupees' : ' in base units'}`}
                      inputMode={row.unit === 'paise' ? 'decimal' : 'numeric'}
                      value={expectedInputs[row.key] ?? ''}
                      onChange={(event) => setExpectedInputs((prev) => ({ ...prev, [row.key]: event.target.value }))}
                      placeholder={row.unit === 'paise' ? '0.00' : '0'}
                    />
                  </div>
                ) : (
                  <strong>{row.expected === null ? '—' : row.unit === 'paise' ? formatMoney(row.expected) : formatNumber(row.expected)}</strong>
                )}
              </td>
              <td><strong>{row.unit === 'paise' ? formatMoney(row.actual) : formatNumber(row.actual)}</strong></td>
              <td>{row.difference === null ? '—' : row.unit === 'paise' ? signedMoney(row.difference) : signedQty(row.difference)}</td>
              <td><StatusPill tone={RECON_STATUS_TONE[row.status]}>{RECON_STATUS_LABEL[row.status]}</StatusPill>{row.resolved && row.status === 'discrepancy' && <span className="cell-sub mig-resolved-note">Resolved with note</span>}</td>
              <td>
                {editable ? (
                  <textarea
                    id={`mig-resolution-${row.key}`}
                    name={`mig-resolution-${row.key}`}
                    className="mig-resolution-input"
                    aria-label={`Discrepancy resolution for ${row.label}`}
                    value={resolutionInputs[row.key] ?? ''}
                    onChange={(event) => setResolutionInputs((prev) => ({ ...prev, [row.key]: event.target.value }))}
                    placeholder={row.status === 'discrepancy' ? 'Required: explain the discrepancy and how it was verified…' : 'Not needed when matched'}
                    maxLength={500}
                    rows={2}
                  />
                ) : row.resolution ? (
                  <span className="mig-resolution-text">{row.resolution}</span>
                ) : (
                  <span className="cell-muted">{row.status === 'matched' ? '—' : 'No resolution recorded'}</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )

  const renderBills = (bills: BillLiability[]) => (
    <div className="table-wrap">
      <table className="data-table ops-table mig-bills-table" aria-label="Bill-level opening liabilities" data-testid="mig-bills-table">
        <thead>
          <tr>
            <th scope="col">Party type</th><th scope="col">Party</th><th scope="col">Document / bill</th><th scope="col">Document date</th><th scope="col" className="num">Amount</th><th scope="col">Direction</th><th scope="col">Reference</th>
          </tr>
        </thead>
        <tbody>
          {bills.map((bill) => (
            <tr key={`${bill.sourceId}-${bill.document}`}>
              <td><StatusPill tone={bill.partyType === 'supplier' ? 'info' : 'neutral'}>{bill.partyType}</StatusPill></td>
              <td>{bill.partyName ?? '—'}<span className="cell-sub"> source {bill.sourceId}</span></td>
              <td><span className="ops-code">{bill.document}</span></td>
              <td>{bill.docDate}</td>
              <td className="num"><strong>{formatMoney(bill.amountPaise)}</strong></td>
              <td>{BILL_DIRECTION[bill.direction]}</td>
              <td>{bill.reference ?? '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )

  const renderFilesProvenance = (files: MigrationFile[]) => (
    <div className="table-wrap">
      <table className="data-table ops-table mig-files-table" aria-label="Source files and field mapping" data-testid="mig-files-table">
        <thead>
          <tr><th scope="col">Dataset</th><th scope="col">Source file</th><th scope="col">Format</th><th scope="col">Rows</th><th scope="col">File SHA-256</th><th scope="col">Field mapping (canonical ← source column)</th></tr>
        </thead>
        <tbody>
          {files.map((file) => (
            <tr key={`${file.dataset}-${file.filename}`}>
              <td><StatusPill tone="neutral">{file.dataset}</StatusPill></td>
              <td><strong>{file.filename}</strong></td>
              <td>{file.format}</td>
              <td>{formatNumber(file.rowCount)}</td>
              <td><span className="ops-code mig-hash">{file.sha256}</span></td>
              <td><span className="cell-sub mig-mapping-text">{Object.entries(file.columnMap).map(([key, label]) => `${key} ← ${label}`).join(' · ') || 'Auto-detected canonical headers'}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )

  const renderBlockers = (issues: RowIssue[], title = 'Blocking issues') => {
    if (issues.length === 0) return null
    return (
      <div className="mig-blocker-list" aria-label={title}>
        <div className="mig-subhead"><span className="eyebrow">{title}</span><span className="panel-count">{issues.length} open</span></div>
        {issues.map((issue, index) => (
          <Alert key={`${issue.code}-${index}`} tone="warning" title={issue.code}>
            {issue.message}
          </Alert>
        ))}
      </div>
    )
  }

  const renderReport = (report: CutoverReport) => {
    const approved = report.status === 'approved'
    return (
      <div className="mig-report" data-testid="mig-report">
        <div className="mig-report-head">
          <div>
            <span className="eyebrow">Step 4 · {approved ? 'Approved cutover report' : 'Draft cutover report — not approved'}</span>
            <h3>{approved ? 'Cutover report & provenance' : 'Draft cutover report'}</h3>
            <p className="mig-report-statement">{report.statement}</p>
          </div>
          <div className="mig-report-actions">
            <a className="btn btn-primary btn-sm" href={`/api/migrations/${report.migrationId}/report?format=csv`} download={`migration-cutover-report-${report.migrationId.slice(0, 8)}-${report.status}.csv`} data-testid="mig-report-csv">
              <Icon name="download" size={14} /> Download CSV report
            </a>
            <a className="btn btn-secondary btn-sm" href={`/api/migrations/${report.migrationId}/report?format=json`} target="_blank" rel="noreferrer" download>
              <Icon name="download" size={14} /> JSON
            </a>
          </div>
        </div>
        <div className="mig-report-meta">
          <div><span className="eyebrow">Migration</span><strong className="ops-code">{report.migrationId}</strong></div>
          <div><span className="eyebrow">As-of date</span><strong>{report.asOfDate}</strong></div>
          <div><span className="eyebrow">Preset</span><strong>{report.preset.name ?? 'Custom field mapping'}</strong></div>
          <div><span className="eyebrow">Source fingerprint</span><strong className="ops-code mig-hash">{report.sourceFingerprint}</strong></div>
          <div><span className="eyebrow">Approved</span><strong>{approved ? `${formatDateTime(report.cutover.approvedAt)} · ${report.cutover.approvedByDisplayName ?? report.cutover.approvedBy ?? 'owner'}` : 'Not approved'}</strong></div>
          <div><span className="eyebrow">Pre-migration backup</span><strong>{report.cutover.preMigrationBackup ? `${report.cutover.preMigrationBackup.filename} (${report.cutover.preMigrationBackup.status})` : '—'}</strong></div>
          <div><span className="eyebrow">Migration audit event</span><strong className="ops-code">{report.cutover.migrationAuditEventId ?? '—'}</strong></div>
          <div><span className="eyebrow">ON-02 approval audit event</span><strong className="ops-code">{report.cutover.importApprovalAuditEventId ?? '—'}</strong></div>
          <div><span className="eyebrow">Source label</span><strong>{report.sourceLabel ?? '—'}</strong></div>
          <div><span className="eyebrow">Generated</span><strong>{formatDateTime(report.generatedAt)}</strong></div>
        </div>
        {!approved && report.blockingIssues.length > 0 && renderBlockers(report.blockingIssues, 'Draft report blocking issues')}
        <div className="mig-report-section">
          <div className="panel-heading"><div><span className="eyebrow">Expected vs actual</span><h4>Opening totals reconciliation</h4></div><span className="panel-count">{report.reconciliation.expectedComplete ? 'expected totals complete' : 'expected totals incomplete'} · {report.reconciliation.discrepancyCount} discrepancy(ies) · {report.reconciliation.resolvedDiscrepancyCount} resolved</span></div>
          {renderReconTable(report.reconciliation.rows, false, 'Cutover report reconciliation')}
        </div>
        <div className="mig-report-section">
          <div className="panel-heading"><div><span className="eyebrow">Opening valuation</span><h4>Opening stock & bill-level liabilities</h4></div><span className="panel-count">{formatNumber(report.reconciliation.stockValuation.lotCount)} lots · {formatNumber(report.reconciliation.stockValuation.qtyBase)} base units · {formatMoney(report.reconciliation.stockValuation.valuationPaise)} valuation</span></div>
          <div className="mig-val-grid">
            <div className="mig-val-card"><span className="eyebrow">Opening valuation</span><strong>{formatMoney(report.reconciliation.stockValuation.valuationPaise)}</strong><span className="cell-sub">input cost {formatMoney(report.reconciliation.stockValuation.totalCostPaise)} · {formatNumber(report.reconciliation.stockValuation.qtyBase)} base units across {formatNumber(report.reconciliation.stockValuation.lotCount)} lots</span></div>
            <div className="mig-val-card"><span className="eyebrow">Customer dues</span><strong>{formatMoney(rowByKeyOr(report.reconciliation.rows, 'customerDuesPaise', 'actual'))}</strong><span className="cell-sub">positive opening customer balances</span></div>
            <div className="mig-val-card"><span className="eyebrow">Supplier dues</span><strong>{formatMoney(rowByKeyOr(report.reconciliation.rows, 'supplierDuesPaise', 'actual'))}</strong><span className="cell-sub">positive opening supplier balances</span></div>
          </div>
          {report.reconciliation.billLevelLiabilities.length === 0 ? <p className="onb-help">No bill-level opening liabilities in this cutover.</p> : renderBills(report.reconciliation.billLevelLiabilities)}
        </div>
        <div className="mig-report-section">
          <div className="panel-heading"><div><span className="eyebrow">Provenance</span><h4>Source files, fingerprints & field mapping</h4></div><span className="panel-count">{report.files.length} file{report.files.length === 1 ? '' : 's'} · {formatNumber(report.files.reduce((sum, file) => sum + file.rowCount, 0))} source rows</span></div>
          {renderFilesProvenance(report.files)}
        </div>
        <div className="mig-report-section">
          <div className="panel-heading"><div><span className="eyebrow">{report.appliedPreview ? 'Dry-run expectation — not posted' : 'Posted exactly once'}</span><h4>Imported opening records</h4></div><span className="panel-count">{formatNumber(report.counts.total)} rows: {formatNumber(report.counts.valid)} valid · {formatNumber(report.counts.mapped)} mapped · {formatNumber(report.counts.unmatched)} unmatched</span></div>
          <div className="mig-applied-grid">
            <div className="mig-applied-card"><strong>Products</strong><span className="cell-sub">{report.applied.products.created.length} created · {report.applied.products.reused.length} reused</span><ul>{[...report.applied.products.created.map((p) => `${p.skuCode} — ${p.name} (new)`), ...report.applied.products.reused.map((p) => `${p.skuCode} — ${p.name} (reused)`)].map((line) => <li key={line}>{line}</li>)}</ul></div>
            <div className="mig-applied-card"><strong>Suppliers</strong><span className="cell-sub">{report.applied.suppliers.created.length} created · {report.applied.suppliers.reused.length} reused</span><ul>{[...report.applied.suppliers.created.map((s) => `${s.code} — ${s.name} (new)`), ...report.applied.suppliers.reused.map((s) => `${s.code} — ${s.name} (reused)`)].map((line) => <li key={line}>{line}</li>)}</ul></div>
            <div className="mig-applied-card"><strong>Customers</strong><span className="cell-sub">{report.applied.customers.created.length} created · {report.applied.customers.reused.length} reused</span><ul>{[...report.applied.customers.created.map((c) => `${c.name} (new)`), ...report.applied.customers.reused.map((c) => `${c.name} (reused)`)].map((line) => <li key={line}>{line}</li>)}</ul></div>
            <div className="mig-applied-card"><strong>Opening lots</strong><span className="cell-sub">{formatNumber(report.applied.openingLots.count)} lots · {formatNumber(report.applied.openingLots.qtyBase)} base units · {formatMoney(report.applied.openingLots.valuationPaise)} valuation</span><ul>{report.applied.openingLots.items.map((lot) => <li key={lot.sourceId}>{lot.batchNo} · {lot.sourceId} · {formatNumber(lot.qtyBase)} base units</li>)}</ul></div>
            <div className="mig-applied-card"><strong>Opening balances</strong><span className="cell-sub">{formatNumber(report.applied.openingBalances.count)} ledger references · supplier payable {formatMoney(report.applied.openingBalances.supplierPayablePaise)} · customer receivable {formatMoney(report.applied.openingBalances.customerReceivablePaise)}</span><ul>{report.applied.openingBalances.items.map((item) => <li key={item.sourceId}>{item.partyType} · {item.partyName ?? '—'} · {item.docNo} · {formatMoney(item.amountPaise)}</li>)}</ul></div>
          </div>
        </div>
        <div className="mig-report-section">
          <Alert tone={approved ? 'info' : 'warning'} title="No-undo policy (explicit)">
            {report.cutover.noUndoPolicy}
          </Alert>
          <p className="onb-help">Cutover report generated {formatDateTime(report.generatedAt)}. This report is the local audit evidence for the approved cutover; the CSV download contains the same reconciliation, bill-level liabilities, source fingerprints/field mapping and imported-record evidence.</p>
          <div className="mig-report-actions">
            {approved ? (
              <>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/inventory')}><Icon name="inventory" size={14} /> View opening lots</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/suppliers')}><Icon name="suppliers" size={14} /> View suppliers</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/customers')}><Icon name="customers" size={14} /> View customers</button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => navigate('/imports')}><Icon name="imports" size={14} /> ON-02 opening import</button>
              </>
            ) : null}
            <button type="button" className="btn btn-primary btn-sm" onClick={startNew}><Icon name="plus" size={14} /> Start another migration</button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="ops-page onb-page mig-page">
      <PageHeader
        eyebrow="ON-03 · ON-02 · INV-01 · FIN-02"
        title="Legacy ERP migration"
        description="Guided cutover from synthetic/local legacy ERP exports: map source columns, reconcile opening stock, customer dues and supplier dues side-by-side, resolve discrepancies explicitly, take a pre-migration backup and let the owner approve once — atomically."
        actions={statusPillFor(active?.migration ?? null, active?.canApprove)}
      />
      <Alert tone="info" title="Guided cutover · dry-run first · owner-approved · no undo">
        Presets are synthetic column maps only — no vendor credentials or internet connection are used. Staging, mapping, reconciliation and the draft report are a dry run computed from the ON-02 preview inside a rolled-back transaction: nothing posts until the owner approves. Approval is atomic, needs a verified pre-migration backup and an idempotency key; an approved cutover cannot be undone here.
      </Alert>
      <PksBackupPreflightPanel canRun={canApprove} canReview={canApprove || user.permissions.includes('report.audit')} onOpenMigration={openMigration} />
      {error && <Alert tone="error" title="Legacy ERP migration could not complete" onDismiss={() => setError('')}>{error}</Alert>}
      {notice && <Alert tone="success" title="Legacy ERP migration" onDismiss={() => setNotice('')}>{notice}</Alert>}

      <div className="mig-steps" role="tablist" aria-label="Migration wizard steps">
        {STEPS.map((item) => (
          <button key={item.n} type="button" role="tab" aria-selected={step === item.n} className={`mig-step ${step === item.n ? 'is-active' : ''}`} disabled={!stepEnabled(item.n) || busy !== ''} onClick={() => setStep(item.n)} data-testid={`mig-step-${item.n}`}>
            <span className="mig-step-num">{item.n}</span>
            <span>{item.label}</span>
          </button>
        ))}
        {active && <button type="button" className="btn btn-ghost btn-sm mig-new-btn" onClick={startNew}><Icon name="plus" size={14} /> New migration</button>}
      </div>

      {step === 1 && (
        <>
          <section className="panel ops-panel" aria-label="Source files and field mapping">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">Step 1 · Source &amp; field mapping</span>
                <h3>Choose a source preset and upload the legacy ERP exports</h3>
              </div>
              <span className="panel-count">CSV · XLSX · no vendor credentials</span>
            </div>
            <p className="onb-help">Pick a synthetic preset (or <strong>Custom mapping</strong> for any other export layout), choose the files and inspect the suggested per-file field mapping. Every canonical field can be re-mapped to a different source column before staging. Extra source columns are ignored; all mappings and file fingerprints are stored as provenance on the migration.</p>
            {presets.error && !presets.data && <ErrorPanel message={presets.error} onRetry={presets.reload} />}
            {presets.loading && !presets.data && <LoadingPanel label="Loading migration presets…" />}
            {presets.data && (
              <div className="mig-form-grid">
                <div className="field">
                  <label htmlFor="mig-preset">Legacy ERP source preset</label>
                  <select id="mig-preset" name="mig-preset" className="mig-select" value={presetId} onChange={(event) => { setPresetId(event.target.value); setInspect(null) }}>
                    <option value="custom">Custom mapping — auto-detect canonical headers</option>
                    {presets.data.items.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  </select>
                  {preset ? <span className="field-hint">{preset.description}</span> : <span className="field-hint">No preset: headers are matched to canonical template labels/aliases; unmatched required fields can be mapped after inspection.</span>}
                </div>
                <Field label="Cutover as-of date" name="mig-asof" type="date" value={asOf} onChange={setAsOf} hint="Defaults to the store business date; must be on or before it. Opening balance bill dates must be on or before this date." />
                <Field label="Source label (optional)" name="mig-source-label" value={sourceLabel} onChange={setSourceLabel} placeholder="e.g. Legacy ERP cutover — March batch" maxLength={120} />
              </div>
            )}
            {preset && preset.notes.length > 0 && (
              <p className="onb-help mig-preset-notes"><Icon name="info" size={13} /> {preset.notes.join(' ')}</p>
            )}
            <div className="onb-file-grid mig-file-grid">
              {DATASETS.map((dataset) => (
                <div key={dataset} className="onb-file-card">
                  <label htmlFor={`mig-file-${dataset}`}>
                    <span className="eyebrow">{DATASET_SHORT[dataset]}</span>
                    <strong>{selectedFiles[dataset]?.name ?? 'No file chosen'}</strong>
                  </label>
                  <input id={`mig-file-${dataset}`} type="file" name={`mig-${dataset}`} accept=".csv,.xlsx,.xls,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(event) => chooseFile(dataset, event.target.files?.[0] ?? null)} />
                  <span className="cell-sub">One file per dataset is simplest; multi-file exports can be combined via the API.</span>
                </div>
              ))}
            </div>
            <Field label="Migration notes (optional)" name="mig-notes" value={notes} onChange={setNotes} placeholder="Who prepared the cutover, reference, reconciliation context" maxLength={500} />
            <div className="onb-stage-actions mig-stage-actions">
              <button type="button" className="btn btn-secondary" onClick={() => void inspectSources()} disabled={busy !== '' || chosenFiles.length === 0} data-testid="mig-inspect">
                <Icon name="search" size={16} /> {busy === 'inspect' ? 'Inspecting source headers…' : 'Inspect field mapping'}
              </button>
              <button type="button" className="btn btn-primary" onClick={() => void stageMigration()} disabled={busy !== '' || !inspect || !canStage} data-testid="mig-stage">
                <Icon name="upload" size={16} /> {busy === 'stage' ? 'Staging dry-run migration…' : 'Stage migration & dry run'}
              </button>
              <span className="cell-sub">Staging never posts business rows. You can inspect again after changing files or preset.</span>
            </div>
            {inspect && (
              <div className="mig-inspect-block" data-testid="mig-inspect-result">
                <div className="panel-heading mig-subheading">
                  <div>
                    <span className="eyebrow">Per-file field mapping</span>
                    <h4>Detected source columns → canonical fields</h4>
                  </div>
                  <div className="ops-chip-row">
                    <StatusPill tone={inspect.canStage ? 'good' : 'warn'}>{inspect.canStage ? 'All required fields mapped' : 'Map required fields'}</StatusPill>
                    <span className="panel-count">{inspect.files.length} file{inspect.files.length === 1 ? '' : 's'} · {inspect.files.reduce((sum, file) => sum + file.dataRowCount, 0)} data rows</span>
                  </div>
                </div>
                {inspect.files.map((file) => {
                  const missing = missingRequiredByDataset[file.dataset] ?? []
                  return (
                    <article key={file.dataset} className="mig-mapping-card" data-testid={`mig-mapping-${file.dataset}`}>
                      <div className="mig-mapping-head">
                        <div>
                          <strong>{DATASET_SHORT[file.dataset]} <span className="ops-code">{file.filename}</span></strong>
                          <span className="cell-sub">{file.format.toUpperCase()} · {file.dataRowCount} data row{file.dataRowCount === 1 ? '' : 's'} · header row {file.headerRow} · {file.headers.length} source columns</span>
                        </div>
                        <StatusPill tone={missing.length === 0 ? 'good' : 'warn'}>{missing.length === 0 ? 'Ready to stage' : `${missing.length} required field${missing.length === 1 ? '' : 's'} unmapped`}</StatusPill>
                      </div>
                      <div className="mig-mapping-grid">
                        {(presets.data?.fields[file.dataset] ?? []).map((field) => {
                          const selected = inspectMaps[file.dataset]?.[field.key] ?? ''
                          const options = selected && !file.headers.includes(selected) ? [selected, ...file.headers] : file.headers
                          return (
                            <div key={field.key} className={`mig-mapping-row ${field.required && !selected ? 'is-missing' : ''}`}>
                              <label htmlFor={`mig-map-${file.dataset}-${field.key}`}>
                                <strong>{field.label}{field.required ? <span className="required-mark"> *</span> : null}</strong>
                                <span className="cell-sub">{field.note}</span>
                              </label>
                              <select
                                id={`mig-map-${file.dataset}-${field.key}`}
                                className="onb-map-select mig-map-select"
                                aria-label={`Map ${DATASET_SHORT[file.dataset]} ${field.label} to source column`}
                                value={selected}
                                onChange={(event) => updateMapping(file.dataset, field.key, event.target.value)}
                              >
                                <option value="">— not mapped —</option>
                                {options.map((header) => <option key={header} value={header}>{header}</option>)}
                              </select>
                            </div>
                          )
                        })}
                      </div>
                      {file.unmappedSourceHeaders.length > 0 && <p className="cell-sub mig-unmapped"><strong>Unmapped source columns (ignored):</strong> {file.unmappedSourceHeaders.join(', ')}</p>}
                      {file.missingRequiredColumns.length > 0 && <p className="cell-sub mig-missing"><strong>Previously unmatched required columns:</strong> {file.missingRequiredColumns.join(', ')} — pick a source column above.</p>}
                    </article>
                  )
                })}
                {!canStage && <Alert tone="warning" title="Required fields are not mapped yet">Map every required canonical field to a source column above. Required fields are marked *; the stage button stays disabled until each file can be parsed.</Alert>}
              </div>
            )}
          </section>
        </>
      )}

      {step === 2 && active && (
        <>
          {active.migration.status === 'cancelled' ? (
            <section className="panel ops-panel" aria-label="Cancelled migration">
              <div className="panel-heading">
                <div><span className="eyebrow">Step 2 · Cancelled</span><h3>Migration cancelled — nothing was posted</h3></div>
                <StatusPill tone="neutral">Cancelled</StatusPill>
              </div>
              <p className="onb-help">Migration <span className="ops-code">{active.migration.id}</span> was cancelled {formatDateTime(active.migration.cancelledAt)}. Its source fingerprint was not consumed; stage corrected files as a new migration. You can still inspect the cancelled record below.</p>
              <div className="mig-report-actions"><button type="button" className="btn btn-primary btn-sm" onClick={startNew}><Icon name="plus" size={14} /> Start a new migration</button></div>
            </section>
          ) : (
            <section className="panel ops-panel onb-preview" aria-label="Migration reconciliation and preview">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Step 2 · Reconcile &amp; preview</span>
                  <h3>{active.canApprove ? 'Reconciled — ready for backup & owner cutover' : 'Reconciliation or rows still need attention'}</h3>
                  <span className="cell-sub onb-meta">Migration {active.migration.id.slice(0, 8)} · {formatDateTime(active.migration.createdAt)} · preset {active.migration.presetName ?? 'Custom field mapping'} · as of {active.migration.asOfDate} · {active.migration.files.length} file{active.migration.files.length === 1 ? '' : 's'} · fingerprint <span className="ops-code">{active.migration.sourceFingerprint.slice(0, 16)}…</span></span>
                </div>
                <div className="onb-preview-actions">
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openMigration(active.migration.id)} disabled={busy !== ''}><Icon name="refresh" size={14} /> Refresh dry run</button>
                  {active.report && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(4)} data-testid="mig-view-draft-report"><Icon name="eye" size={14} /> Preview draft report</button>}
                </div>
              </div>
              {!canApprove && <div className="ops-readonly-note"><Icon name="lock" size={14} /><span>You can stage, map source IDs and reconcile expected totals. Creating the pre-migration backup and approving the cutover require the store owner (backup.manage + store.manage).</span></div>}
              <Alert tone="info" title="Opening totals side-by-side · dry run only">
                Enter the expected totals from the legacy ERP cutover / trial balance. The actual column is computed from the ON-02 preview of these exact source files — <strong>nothing is posted</strong>. Every non-zero difference needs an explicit written resolution before cutover; missing required expected totals block approval as incomplete balances.
              </Alert>
              {renderBlockers(blocking)}
              {blocking.length === 0 && (
                <Alert tone="success" title="No blocking migration issues">
                  Reconciled totals, all opening rows ready and a verified pre-migration backup is recorded. The owner may approve the cutover in Step 3.
                </Alert>
              )}
              <div className="stat-grid onb-stats mig-stats">
                <article className="stat-card">
                  <div className="stat-top"><span className="stat-icon"><Icon name="inventory" size={20} /></span><span className={`stat-indicator ${assessment?.resolvedDiscrepancyCount !== undefined && assessment.unresolvedDiscrepancyCount === 0 && assessment.expectedComplete ? 'stat-good' : 'stat-warn'}`} /></div>
                  <div className="stat-label">Opening stock valuation</div>
                  <div className="stat-value">{formatMoney(assessment?.stockValuation.valuationPaise)}</div>
                  <div className="stat-detail">{formatNumber(assessment?.stockValuation.lotCount)} lots · {formatNumber(assessment?.stockValuation.qtyBase)} base units · cost {formatMoney(assessment?.stockValuation.totalCostPaise)}</div>
                </article>
                <article className="stat-card">
                  <div className="stat-top"><span className="stat-icon"><Icon name="customers" size={20} /></span><span className={`stat-indicator ${rowByKey.get('customerDuesPaise')?.resolved ? 'stat-good' : 'stat-warn'}`} /></div>
                  <div className="stat-label">Customer dues (receivable)</div>
                  <div className="stat-value">{formatMoney(rowByKey.get('customerDuesPaise')?.actual)}</div>
                  <div className="stat-detail">expected {rowByKey.get('customerDuesPaise')?.expected === null ? 'not entered' : formatMoney(rowByKey.get('customerDuesPaise')?.expected)} · difference {signedMoney(rowByKey.get('customerDuesPaise')?.difference ?? null)}</div>
                </article>
                <article className="stat-card">
                  <div className="stat-top"><span className="stat-icon"><Icon name="suppliers" size={20} /></span><span className={`stat-indicator ${rowByKey.get('supplierDuesPaise')?.resolved ? 'stat-good' : 'stat-warn'}`} /></div>
                  <div className="stat-label">Supplier dues (payable)</div>
                  <div className="stat-value">{formatMoney(rowByKey.get('supplierDuesPaise')?.actual)}</div>
                  <div className="stat-detail">expected {rowByKey.get('supplierDuesPaise')?.expected === null ? 'not entered' : formatMoney(rowByKey.get('supplierDuesPaise')?.expected)} · difference {signedMoney(rowByKey.get('supplierDuesPaise')?.difference ?? null)}</div>
                </article>
                <article className="stat-card">
                  <div className="stat-top"><span className="stat-icon"><Icon name="shield" size={20} /></span><span className={`stat-indicator ${active.canApprove ? 'stat-good' : 'stat-warn'}`} /></div>
                  <div className="stat-label">Cutover gate</div>
                  <div className="stat-value onb-gate">{active.canApprove ? 'Ready' : 'Blocked'}</div>
                  <div className="stat-detail">{active.canApprove ? 'All reconciliation controls resolved, rows ready, pre-migration backup recorded. Owner approval is the last step.' : `${blocking.length} blocking issue${blocking.length === 1 ? '' : 's'} remain. Nothing can post until they are resolved.`}</div>
                </article>
              </div>

              <div className="mig-recon-head">
                <div><span className="eyebrow">Opening totals — side by side</span><h4>Expected legacy totals vs actual ON-02 dry-run totals</h4></div>
                <span className="panel-count">Difference = actual − expected · resolution required for non-zero required controls</span>
              </div>
              {renderReconTable(assessment?.rows ?? [], true, 'Migration reconciliation')}
              <div className="mig-recon-save">
                <div className="field mig-asof-field">
                  <label htmlFor="mig-recon-asof">Cutover as-of date</label>
                  <input id="mig-recon-asof" name="mig-recon-asof" type="date" value={reconAsOf} onChange={(event) => setReconAsOf(event.target.value)} />
                </div>
                <button type="button" className="btn btn-primary" onClick={() => void saveReconciliation()} disabled={busy !== ''} data-testid="mig-save-reconciliation">
                  <Icon name="check" size={16} /> {busy === 'reconcile' ? 'Saving reconciliation…' : 'Save reconciliation & recalculate'}
                </button>
                <span className="cell-sub">Saving only recalculates the dry-run reconciliation; no stock, ledger or audit posting occurs until owner cutover.</span>
              </div>

              <div className="mig-recon-head mig-unresolved-head">
                <div><span className="eyebrow">Unresolved rows &amp; source-ID mapping</span><h4>{unresolvedRows.length === 0 ? 'All preview rows are valid or mapped' : `${unresolvedRows.length} row${unresolvedRows.length === 1 ? '' : 's'} need mapping or a source correction`}</h4></div>
                <span className="panel-count">Preview: {formatNumber(preview?.counts.total)} rows · {formatNumber(preview?.counts.valid)} valid · {formatNumber(preview?.counts.unmatched)} unmatched · {formatNumber(preview?.counts.duplicate)} duplicate · {formatNumber(preview?.counts.error)} error</span>
              </div>
              {unresolvedRows.length === 0 ? (
                <p className="onb-help">Every source row resolved against a new or existing master. Duplicate or invalid rows would be listed here with their blocking reason and mapping action.</p>
              ) : (
                <div className="table-wrap">
                  <table className="data-table ops-table onb-rows-table mig-unresolved-table" aria-label="Unresolved source rows">
                    <thead><tr><th scope="col">Row</th><th scope="col">Source ID</th><th scope="col">Outcome</th><th scope="col">Reason</th><th scope="col">Map legacy ID to existing master</th></tr></thead>
                    <tbody>
                      {unresolvedRows.slice(0, 40).map((row) => (
                        <tr key={row.id} className="onb-row-blocking">
                          <td><strong>{row.rowNo}</strong><span className="cell-sub"> {row.sourceFile ?? ''} · line {row.sourceRow ?? '—'}</span></td>
                          <td><span className="ops-code">{row.sourceId ?? '—'}</span></td>
                          <td><StatusPill tone={OUTCOME_TONE[row.outcome]}>{OUTCOME_LABEL[row.outcome]}</StatusPill></td>
                          <td><ul className="onb-issue-list">{row.issues.map((issue, index) => <li key={`${issue.code}-${index}`}><span className="ops-code onb-issue-code">{issue.code}</span> {issue.message}</li>)}</ul></td>
                          <td>{mapSelectFor(row) ?? <span className="cell-sub">Correct the source file and stage a new migration.</span>}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {unresolvedRows.length > 40 && <p className="cell-sub">Showing first 40 of {formatNumber(unresolvedRows.length)} unresolved rows; approval validates every row.</p>}

              <div className="mig-recon-head mig-bills-head">
                <div><span className="eyebrow">Opening valuation &amp; bill-level liabilities</span><h4>These opening ledger references will post as-is</h4></div>
                <span className="panel-count">{formatNumber(assessment?.billLevelLiabilities.length ?? 0)} bill-level reference{assessment?.billLevelLiabilities.length === 1 ? '' : 's'} · as of {assessment?.asOfDate}</span>
              </div>
              {assessment && assessment.billLevelLiabilities.length > 0 ? renderBills(assessment.billLevelLiabilities) : <p className="onb-help">No opening balance bills in this migration.</p>}
              <p className="onb-help">Bill-level liabilities are individual opening ledger references (party, document/bill, doc date, signed amount, direction). No payment, adjustment, allocation or cash movement is created by cutover.</p>

              <details className="mig-files-details">
                <summary><Icon name="imports" size={14} /> Source files, fingerprints &amp; field mapping ({active.migration.files.length})</summary>
                {renderFilesProvenance(active.migration.files)}
              </details>

              <div className="mig-wizard-nav">
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(1)}><Icon name="arrowLeft" size={14} /> Back to source &amp; mapping</button>
                <div className="mig-wizard-nav-right">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => setStep(3)} data-testid="mig-continue-backup"><Icon name="shield" size={14} /> Continue to backup &amp; cutover <Icon name="arrowRight" size={14} /></button>
                </div>
              </div>
            </section>
          )}
        </>
      )}

      {step === 3 && active && active.migration.status === 'staged' && (
        <section className="panel ops-panel" aria-label="Backup and owner cutover">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">Step 3 · Backup &amp; cutover</span>
              <h3>Take the pre-migration backup, then owner approves the cutover</h3>
              <span className="cell-sub onb-meta">Migration {active.migration.id.slice(0, 8)} · as of {active.migration.asOfDate} · fingerprint <span className="ops-code">{active.migration.sourceFingerprint.slice(0, 20)}…</span></span>
            </div>
            {statusPillFor(active.migration, active.canApprove)}
          </div>
          <Alert tone="warning" title="No-undo policy — read before approving">
            {NO_UNDO_NOTE}
          </Alert>
          {renderBlockers(blocking)}
          {blocking.length === 0 && <Alert tone="success" title="All cutover gates are green">Reconciliation totals match or have explicit resolutions, every preview row is valid or mapped, no duplicate source document exists, and a verified pre-migration backup is recorded. The owner may approve once.</Alert>}

          <div className="mig-cutover-grid">
            <article className="mig-cutover-card">
              <div className="panel-heading">
                <div><span className="eyebrow">Safety checkpoint</span><h4>Pre-migration backup</h4></div>
                <StatusPill tone={active.migration.preMigrationBackup ? 'good' : 'warn'}>{active.migration.preMigrationBackup ? 'Backup recorded' : 'Required'}</StatusPill>
              </div>
              <p className="onb-help">Uses the existing encrypted local backup (Settings → Backup &amp; restore). The backup is created from the current database <strong>before</strong> cutover; it is the documented recovery path if the cutover must be retried after an operator-level inconsistency. Approval is atomic, so an interrupted approval rolls back in place without needing a restore.</p>
              <p className="onb-help">Before approval the gate re-verifies the backup row, the archive file’s existence/readability/size/SHA-256 and freshness: any later mapping or reconciliation edit invalidates the backup, and any business posting after the backup makes it stale. In both cases create a fresh pre-migration backup immediately before cutover.</p>
              {active.migration.preMigrationBackup && blocking.some((issue) => issue.code === 'PRE_MIGRATION_BACKUP_STALE' || issue.code === 'PRE_MIGRATION_BACKUP_INVALID') && (
                <Alert tone="warning" title={blocking.find((issue) => issue.code === 'PRE_MIGRATION_BACKUP_STALE' || issue.code === 'PRE_MIGRATION_BACKUP_INVALID')!.code}>
                  {blocking.find((issue) => issue.code === 'PRE_MIGRATION_BACKUP_STALE' || issue.code === 'PRE_MIGRATION_BACKUP_INVALID')!.message}
                </Alert>
              )}
              {active.migration.preMigrationBackup ? (
                <dl className="mig-kv">
                  <div><dt>Archive</dt><dd><strong>{active.migration.preMigrationBackup.filename}</strong></dd></div>
                  <div><dt>Status</dt><dd><StatusPill tone="good">{active.migration.preMigrationBackup.status}</StatusPill></dd></div>
                  <div><dt>Run ID</dt><dd className="ops-code">{active.migration.preMigrationBackup.runId}</dd></div>
                  <div><dt>Archive SHA-256</dt><dd className="ops-code mig-hash">{active.migration.preMigrationBackup.archiveSha256}</dd></div>
                  <div><dt>Created</dt><dd>{formatDateTime(active.migration.preMigrationBackup.createdAt)}</dd></div>
                  <div><dt>Location</dt><dd className="ops-code mig-hash">{active.migration.preMigrationBackup.archivePath ?? '—'}</dd></div>
                </dl>
              ) : (
                <p className="mig-missing"><Icon name="alert" size={14} /> No pre-migration backup yet — approval is blocked.</p>
              )}
              {!canBackup && <div className="ops-readonly-note"><Icon name="lock" size={14} /><span>Only the store owner (backup.manage) can create the pre-migration backup.</span></div>}
              <div className="mig-cutover-actions">
                <button type="button" className="btn btn-secondary" onClick={() => void makeBackup()} disabled={busy !== '' || !canBackup} title={canBackup ? 'Create an encrypted local backup before cutover' : 'Only the owner can create the pre-migration backup'} data-testid="mig-backup">
                  <Icon name="shield" size={16} /> {busy === 'backup' ? 'Creating encrypted backup…' : active.migration.preMigrationBackup ? 'Create fresh pre-migration backup' : 'Create pre-migration backup'}
                </button>
              </div>
              {!canBackup && <p className="cell-sub">If the store has no backup passphrase or destination configured yet, set them up under Settings → Backup &amp; restore first. Backup errors are shown at the top of the page without changing the migration.</p>}
            </article>

            <article className="mig-cutover-card">
              <div className="panel-heading">
                <div><span className="eyebrow">Owner approval · atomic cutover</span><h4>Approve &amp; post opening records</h4></div>
                <StatusPill tone={active.canApprove ? 'good' : 'warn'}>{active.canApprove ? 'Ready' : 'Blocked'}</StatusPill>
              </div>
              <div className="mig-cutover-summary">
                <div><span className="eyebrow">Expected vs actual</span><strong>{assessment?.rows.filter((row) => row.status === 'matched').length ?? 0} matched · {assessment?.discrepancyCount ?? 0} discrepancy(ies) · {assessment?.resolvedDiscrepancyCount ?? 0} resolved</strong><span className="cell-sub">{assessment?.expectedComplete ? 'All required expected totals entered' : 'Required expected totals missing — go back to Step 2'}</span></div>
                <div><span className="eyebrow">Opening rows</span><strong>{formatNumber(preview?.counts.total)} source rows: {formatNumber(preview?.counts.valid)} valid · {formatNumber(preview?.counts.mapped)} mapped · {formatNumber(preview?.counts.unmatched)} unmatched</strong><span className="cell-sub">{active.migration.files.length} file{active.migration.files.length === 1 ? '' : 's'} · {formatMoney(assessment?.stockValuation.valuationPaise)} opening valuation · {formatNumber(assessment?.billLevelLiabilities.length ?? 0)} bill-level liabilities</span></div>
                <div><span className="eyebrow">Pre-migration backup</span><strong>{active.migration.preMigrationBackup ? `${active.migration.preMigrationBackup.filename} (${active.migration.preMigrationBackup.status})` : 'Not recorded'}</strong><span className="cell-sub">Required before the approve button unlocks</span></div>
              </div>
              {!canApprove && <div className="ops-readonly-note"><Icon name="lock" size={14} /><span>Only the store owner (store.manage) can approve the cutover. Stock clerks can stage, map and reconcile.</span></div>}
              <label className="mig-confirm-label" htmlFor="mig-confirm-cutover">
                <input id="mig-confirm-cutover" type="checkbox" checked={confirmCutover} onChange={(event) => setConfirmCutover(event.target.checked)} disabled={!active.canApprove || !canApprove || busy !== ''} />
                <span>I understand an approved cutover is <strong>immutable and cannot be undone</strong>; corrections need audited workflows or restoring the pre-migration backup. I have reviewed the reconciliation, unresolved rows, opening valuation and bill-level liabilities.</span>
              </label>
              <div className="mig-cutover-actions">
                <button type="button" className="btn btn-primary mig-approve-btn" onClick={() => void approveCutover()} disabled={!canApprove || !active.canApprove || !confirmCutover || busy !== ''} title={canApprove ? 'Approve and post opening records atomically' : 'Only the store owner can approve the cutover'} data-testid="mig-approve">
                  <Icon name="check" size={16} /> {busy === 'approve' ? 'Posting cutover…' : 'Approve cutover & post opening records'}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(2)}><Icon name="arrowLeft" size={14} /> Back to reconcile</button>
              </div>
              <p className="cell-sub">Approval requires an idempotency key (generated per migration in this tab); retrying the same key replays the result without posting twice. The underlying ON-02 import batch, content-hash guard, applied keys and audit remain authoritative.</p>
            </article>
          </div>

          <div className="mig-cancel-row">
            <div>
              <span className="eyebrow">Before cutover</span>
              <p className="onb-help">Staged migration wrong or needs corrected files? Cancel it — nothing is posted and the source fingerprint is released for a corrected export. Cancelled and approved migrations are immutable.</p>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => void cancelStaged()} disabled={busy !== ''} data-testid="mig-cancel"><Icon name="close" size={14} /> Cancel staged migration</button>
          </div>
          <div className="mig-wizard-nav">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(2)}><Icon name="arrowLeft" size={14} /> Back to reconcile &amp; preview</button>
            {active.report && <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(4)}><Icon name="eye" size={14} /> Preview draft report</button>}
          </div>
        </section>
      )}

      {step === 4 && active && active.report && (
        <section className="panel ops-panel" aria-label="Cutover report">
          {renderReport(active.report)}
        </section>
      )}

      {step === 4 && (!active || !active.report) && (
        <section className="panel ops-panel">
          <div className="panel-heading"><div><span className="eyebrow">Step 4 · Cutover report</span><h3>No cutover report available yet</h3></div></div>
          <p className="onb-help">A draft report appears once source files are staged; the approved cutover report is stored immutably after owner approval. Open a migration from history or complete Steps 1–3.</p>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setStep(active ? 2 : 1)}><Icon name="arrowLeft" size={14} /> Back</button>
        </section>
      )}

      <section className="panel ops-panel" aria-label="Migration history">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Migration history · provenance</span>
            <h3>Legacy ERP migration runs</h3>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => migrations.reload()} disabled={migrations.loading}><Icon name="refresh" size={14} /> Refresh</button>
        </div>
        {migrations.error && !migrations.data && <ErrorPanel message={migrations.error} onRetry={migrations.reload} />}
        {migrations.loading && !migrations.data && <LoadingPanel label="Loading migration history…" />}
        {migrations.data && migrations.data.items.length === 0 && (
          <OpsEmpty icon="imports" title="No legacy ERP migrations yet">Choose a synthetic preset above, inspect the per-file field mapping and stage a dry-run migration. No vendor credentials or internet connection are required.</OpsEmpty>
        )}
        {migrations.data && migrations.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="data-table ops-table mig-history-table" aria-label="Migration history">
              <thead><tr><th scope="col">Migration</th><th scope="col">Status</th><th scope="col">Preset</th><th scope="col">As-of</th><th scope="col">Files / rows</th><th scope="col">Source</th><th scope="col">Created</th><th scope="col">Opening totals</th><th scope="col">Action</th></tr></thead>
              <tbody>
                {migrations.data.items.map((item) => (
                  <tr key={item.id} className={active?.migration.id === item.id ? 'mig-history-active' : ''}>
                    <td><span className="ops-code">{item.id.slice(0, 8)}…</span>{item.status === 'approved' && item.approvedAt && <span className="cell-sub"> approved {formatDateTime(item.approvedAt)}</span>}</td>
                    <td><StatusPill tone={item.status === 'approved' ? 'good' : item.status === 'cancelled' ? 'neutral' : 'info'}>{item.status === 'approved' ? 'Cutover approved' : item.status === 'cancelled' ? 'Cancelled' : 'Staged · dry run'}</StatusPill></td>
                    <td>{item.presetName ?? 'Custom field mapping'}<span className="cell-sub"> fingerprint {item.sourceFingerprint.slice(0, 12)}…</span></td>
                    <td>{item.asOfDate}</td>
                    <td>{formatNumber(item.fileCount)} file{item.fileCount === 1 ? '' : 's'} · {formatNumber(item.rowCount)} rows</td>
                    <td>{item.sourceLabel ?? '—'}</td>
                    <td>{formatDateTime(item.createdAt)}</td>
                    <td>{item.reconciliation ? `${formatMoney(item.reconciliation.openingStockValuePaise)} stock · ${formatMoney(item.reconciliation.customerDuesPaise)} cust · ${formatMoney(item.reconciliation.supplierDuesPaise)} supp${item.reconciliation.resolvedDiscrepancies > 0 ? ` · ${item.reconciliation.resolvedDiscrepancies} resolved` : ''}` : item.status === 'cancelled' ? 'No posting' : 'Pending reconciliation'}</td>
                    <td><button type="button" className="btn btn-secondary btn-sm" onClick={() => void openMigration(item.id)} disabled={busy !== ''} data-testid={`mig-open-${item.id}`}>{active?.migration.id === item.id ? 'Selected' : item.status === 'approved' ? 'View report' : item.status === 'cancelled' ? 'View cancelled' : 'Open dry run'}</button></td>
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

function rowByKeyOr(rows: ReconRow[], key: string, field: 'actual'): number {
  return rows.find((row) => row.key === key)?.[field] ?? 0
}
