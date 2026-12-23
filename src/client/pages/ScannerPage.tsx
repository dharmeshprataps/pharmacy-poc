import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError, api, errorCode, errorMessage, formatBusinessDate, formatDateTime, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { canAccess } from '../routes'
import { queryValue, queryValueIn, setQueryParams } from '../persist'
import OcrReviewWorkspace from './OcrReviewWorkspace'
import {
  channelLabel,
  countdownLabel,
  formatConfidence,
  formatINR,
  parseRupeesToPaise,
  rowConfidence,
  scanStatusLabel,
  scanStatusTone,
  secondsUntil,
  shortId,
  type EvidenceValue,
} from './supply-helpers'

export interface ScanIssue {
  code: string
  message: string
  rowNo?: number
  field?: string
  scope?: string
}

export interface ParsedRowSource {
  pageIndex: number
  yCenter: number
  tolerance: number
  blocks: Array<{ text: string; bbox: { x: number; y: number; w: number; h: number }; confidence?: number; column: string | null }>
}

export interface ParsedOcrRow {
  rowNo: number
  productText: string
  supplierCode: string | null
  batchNo: string | null
  expiryDate: string | null
  expiryPrecision: 'day' | 'month'
  qtyUnits: number | null
  freeUnits: number
  ptrPaise: number | null
  mrpPaise: number | null
  taxRateBp: number | null
  hsn: string | null
  discountPaise: number
  lineTotalPaise: number | null
  evidence: Record<string, EvidenceValue>
  source?: ParsedRowSource
}

export interface ParsedOcrScan {
  layoutId: string
  supplierName: string | null
  invoiceNo: string | null
  invoiceDate: string | null
  declaredTotalPaise: number | null
  rows: ParsedOcrRow[]
  totals: { linesSumPaise: number | null; rowCount: number }
  pageCount: number
}

export interface ScanSummary {
  id: string
  scanId: string
  status: 'received' | 'parsed' | 'draft_created' | 'rejected'
  sourceChannel: 'lan' | 'usb'
  supplierGuess: string | null
  layoutId: string | null
  sourceAttachmentId: string | null
  deviceId: string | null
  receivedAt: string
  updatedAt: string
  draftPurchaseId: string | null
  parsed: ParsedOcrScan | null
  issues: ScanIssue[]
  payloadMeta?: {
    schemaVersion?: number
    mime: string
    imageSha256: string
    imageSizeBytes: number
    pageCount: number
    blockCount: number
    capturedAt?: string | null
    desktopExtraction?: { engine: string; jobId: string; evidenceVersion: number; textLayer?: boolean } | null
  }
}

interface ScanListResponse {
  items: ScanSummary[]
  total: number
  limit: number
  offset: number
}

interface ScanAttachment {
  id: string
  kind: string
  ref_type: string
  ref_id: string
  original_name: string | null
  mime: string
  size_bytes: number
  sha256: string
  created_at: string
}

interface ScanDetailResponse {
  scan: ScanSummary
  attachment: ScanAttachment | null
}

interface Device {
  id: string
  name: string
  authorizedAt: string
  revokedAt: string | null
  lastSeenAt: string | null
  createdAt: string
  active: boolean
}

interface DeviceListResponse {
  items: Device[]
}

interface PairingChallenge {
  challengeId: string
  code: string
  qrPayload: string
  expiresAt: string
  storeId: string
  storeName: string
  ttlSeconds: number
}

export interface PairingAddress {
  address: string
  port: number
  url: string
  kind: 'lan' | 'loopback'
  interface: string | null
  virtual: boolean
  reachableForPhone: boolean
  recommended: boolean
  note: string | null
}

export interface PairingInfo {
  bind: { host: string; port: number; mode: 'loopback' | 'lan' | 'specific'; lanReachable: boolean }
  addresses: PairingAddress[]
  recommended: PairingAddress | null
  loopback: PairingAddress
  needsRestart: boolean
  warning: string | null
  restartHint: string | null
  phoneAccepts: string
}

interface ScanImportAck {
  scanId: string
  status: string
  duplicate: boolean
  scanRecordId?: string
  rowCount?: number
  issues?: ScanIssue[]
}

/** PUR-08 local desktop fallback extraction job (PDF / PNG / JPEG → OCR scan). */
export interface DesktopExtractionJob {
  id: string
  filename: string
  mime: string
  sizeBytes: number
  mode: 'auto' | 'text' | 'ocr'
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  stage: string
  progressPct: number
  pagesTotal: number
  pagesDone: number
  engine: string | null
  scanId: string | null
  scanRecordId: string | null
  reviewRequired: boolean
  retryOf: string | null
  cancelRequested: boolean
  errorCode: string | null
  errorMessage: string | null
  diagnostics: Record<string, unknown>
  result: {
    rows?: number
    pageCount?: number
    blockCount?: number
    reviewRequired?: boolean
    duplicateScan?: boolean
    engine?: string
    textLayer?: boolean
    issues?: Array<{ code: string; message: string; rowNo?: number; field?: string }>
  } | null
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  cancelledAt: string | null
}

interface DesktopJobListResponse {
  items: DesktopExtractionJob[]
  total: number
}

export interface SupplierLite {
  id: string
  code: string
  name: string
  active: boolean
}

interface SupplierListResponse {
  items: SupplierLite[]
}

export interface MappingRow {
  rowNo: number
  productText: string
  outcome: string
  productId: string | null
  productName?: string | null
  skuCode?: string | null
  unitCode: string | null
  matchedBy?: string | null
}

interface CreatedPurchaseLite {
  purchase: {
    id: string
    invoice_no: string
    status: string
    supplier?: { name?: string } | null
  }
}

export interface CreateDraftResult {
  scan: ScanSummary
  purchase: CreatedPurchaseLite
  mapping: { rows: MappingRow[]; issues: ScanIssue[] }
}

interface ScannerPageProps {
  user: User
  navigate: (path: string) => void
  businessDate: string
}

function scanRowIssue(row: ParsedOcrRow, issues: ScanIssue[]): ScanIssue | undefined {
  return issues.find((issue) => issue.rowNo === row.rowNo)
}

function evidenceEntries(evidence: Record<string, EvidenceValue> | null | undefined): Array<[string, EvidenceValue]> {
  if (!evidence) return []
  return Object.entries(evidence).filter(([, value]) => value && typeof value.text === 'string')
}

function numericOrDash(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—'
  return String(value)
}

function desktopMimeForFile(file: File): string | null {
  const type = (file.type || '').toLowerCase()
  if (type === 'application/pdf' || type === 'image/png' || type === 'image/jpeg' || type === 'image/jpg') return type === 'image/jpg' ? 'image/jpeg' : type
  const lower = file.name.toLowerCase()
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  return null
}

async function fileToBase64(file: File): Promise<string> {
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  return btoa(binary)
}

function desktopEngineLabel(engine: string | null | undefined): string {
  if (engine === 'pdf-text-v1') return 'PDF text layer'
  if (engine === 'pdf-image-ocr-v1') return 'Scanned PDF · local OCR'
  if (engine === 'bitmap-ocr-v1') return 'Image · local OCR'
  return engine ?? '—'
}

function desktopJobStatusLabel(job: DesktopExtractionJob): string {
  if (job.status === 'queued') return job.cancelRequested ? 'Cancelling…' : 'Queued'
  if (job.status === 'running') return job.cancelRequested ? 'Cancelling…' : job.pagesTotal > 0 ? `Extracting… ${job.pagesDone}/${job.pagesTotal} page(s)` : 'Extracting…'
  if (job.status === 'completed') return job.reviewRequired || !job.scanRecordId ? 'Needs review' : 'Ready for review'
  if (job.status === 'failed') return 'Failed'
  return 'Cancelled'
}

export default function ScannerPage({ user, navigate, businessDate }: ScannerPageProps) {
  const canManageDevices = canAccess(user.permissions, ['device.manage'])
  const canManagePurchases = canAccess(user.permissions, ['purchase.manage'])
  const canReadPurchases = canAccess(user.permissions, ['purchase.read'])
  const canReadSuppliers = canAccess(user.permissions, ['supplier.read'])
  const canImportScans = canAccess(user.permissions, ['purchase.import'])
  // Desktop fallback extraction is available to the same roles that can submit
  // or review a scan (purchase.import / ocr.review); read-only roles see jobs only.
  const canRunDesktop = canImportScans || canAccess(user.permissions, ['ocr.review'])

  // SYS-02: scanner tab and filters persist in the URL across reloads and shared links.
  const [tab, setTab] = useState<'scans' | 'devices'>(() => (queryValue('tab') === 'devices' ? 'devices' : 'scans'))

  // ---- scans list ---------------------------------------------------------
  const [scans, setScans] = useState<ScanSummary[]>([])
  const [scanTotal, setScanTotal] = useState(0)
  const [scansLoading, setScansLoading] = useState(true)
  const [scansError, setScansError] = useState('')
  const [statusFilter, setStatusFilter] = useState<string>(() => queryValueIn(['received', 'parsed', 'draft_created', 'rejected'] as const, 'status'))
  const [channelFilter, setChannelFilter] = useState<string>(() => queryValueIn(['lan', 'usb'] as const, 'channel'))
  const [scansTick, setScansTick] = useState(0)

  useEffect(() => {
    setQueryParams({ tab: tab === 'devices' ? 'devices' : null })
  }, [tab])

  useEffect(() => {
    setQueryParams({ status: statusFilter || null })
  }, [statusFilter])

  useEffect(() => {
    setQueryParams({ channel: channelFilter || null })
  }, [channelFilter])

  // ---- USB / local-file import -------------------------------------------
  const [importing, setImporting] = useState(false)
  const [importError, setImportError] = useState<{ code: string; message: string } | null>(null)
  const [importNotice, setImportNotice] = useState<{ tone: 'success' | 'info'; title: string; message: string } | null>(null)
  const importInputRef = useRef<HTMLInputElement | null>(null)

  // ---- PUR-08 desktop fallback extraction (PDF / PNG / JPEG) --------------
  const [desktopJobs, setDesktopJobs] = useState<DesktopExtractionJob[]>([])
  const [desktopJobsLoading, setDesktopJobsLoading] = useState(false)
  const [desktopJobsError, setDesktopJobsError] = useState('')
  const [desktopJobsTick, setDesktopJobsTick] = useState(0)
  const [desktopBusy, setDesktopBusy] = useState(false)
  const [desktopError, setDesktopError] = useState<{ code: string; message: string } | null>(null)
  const [desktopNotice, setDesktopNotice] = useState<{ tone: 'success' | 'info' | 'warning'; title: string; message: string } | null>(null)
  const [desktopActionId, setDesktopActionId] = useState<string | null>(null)
  const desktopInputRef = useRef<HTMLInputElement | null>(null)
  const handledDesktopJobsRef = useRef<Set<string>>(new Set())
  // Jobs started in THIS page session get an auto-open/notice when they finish;
  // historical jobs loaded from the server are shown in the list only.
  const startedDesktopJobsRef = useRef<Set<string>>(new Set())

  // ---- scan detail --------------------------------------------------------
  const [selectedScanId, setSelectedScanId] = useState<string | null>(null)
  const [scanDetail, setScanDetail] = useState<ScanDetailResponse | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState('')
  const [detailTick, setDetailTick] = useState(0)

  // ---- create draft from scan --------------------------------------------
  const [suppliers, setSuppliers] = useState<SupplierLite[]>([])
  const [supplierOverride, setSupplierOverride] = useState('')
  const [draftInvoiceNo, setDraftInvoiceNo] = useState('')
  const [draftInvoiceDate, setDraftInvoiceDate] = useState('')
  const [draftPaymentMode, setDraftPaymentMode] = useState<'credit' | 'cash'>('credit')
  const [draftDeclaredTotal, setDraftDeclaredTotal] = useState('')
  const [draftError, setDraftError] = useState<{ code: string; message: string; details?: unknown } | null>(null)
  const [drafting, setDrafting] = useState(false)
  const [draftResult, setDraftResult] = useState<CreateDraftResult | null>(null)
  const [draftNotice, setDraftNotice] = useState('')
  // Editable OCR review workspace (owner/stock clerk): keeps the success/mapping state after the scan flips to draft_created.
  const [reviewCompleted, setReviewCompleted] = useState<CreateDraftResult | null>(null)

  // ---- devices & pairing --------------------------------------------------
  const [devices, setDevices] = useState<Device[]>([])
  const [devicesLoading, setDevicesLoading] = useState(false)
  const [devicesError, setDevicesError] = useState('')
  const [devicesTick, setDevicesTick] = useState(0)
  const [challenge, setChallenge] = useState<PairingChallenge | null>(null)
  const [pairingBusy, setPairingBusy] = useState(false)
  const [pairingError, setPairingError] = useState('')
  const [nowMs, setNowMs] = useState(() => Date.now())
  const [revokeTarget, setRevokeTarget] = useState<string | null>(null)
  const [revoking, setRevoking] = useState(false)
  const [deviceNotice, setDeviceNotice] = useState('')
  const [pairingInfo, setPairingInfo] = useState<PairingInfo | null>(null)
  const [pairingInfoLoading, setPairingInfoLoading] = useState(false)
  const [pairingInfoError, setPairingInfoError] = useState('')

  const listSeq = useRef(0)
  const scanDetailRef = useRef<HTMLDivElement>(null)

  // Cross-screen hand-off: "View source scan" on a purchase opens the scan here.
  useEffect(() => {
    const focus = sessionStorage.getItem('pharmacy:focus-scan')
    if (focus) {
      sessionStorage.removeItem('pharmacy:focus-scan')
      setTab('scans')
      setSelectedScanId(focus)
    }
  }, [])

  // Load scans (list) — filters are applied as they change.
  useEffect(() => {
    let cancelled = false
    const seq = ++listSeq.current
    setScansLoading(true)
    setScansError('')
    const params = new URLSearchParams()
    if (statusFilter) params.set('status', statusFilter)
    if (channelFilter) params.set('sourceChannel', channelFilter)
    params.set('limit', '100')
    api<ScanListResponse>(`/ocr/scans?${params.toString()}`)
      .then((result) => {
        if (cancelled || seq !== listSeq.current) return
        setScans(result.items)
        setScanTotal(result.total)
      })
      .catch((err) => {
        if (cancelled || seq !== listSeq.current) return
        setScansError(errorMessage(err))
        setScans([])
        setScanTotal(0)
      })
      .finally(() => {
        if (!cancelled && seq === listSeq.current) setScansLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [statusFilter, channelFilter, scansTick])

  // PUR-08 desktop jobs: load on the scans tab and while polling; one bounded
  // local extraction runs at a time, so poll while any job is queued/running.
  useEffect(() => {
    if (tab !== 'scans') return
    let cancelled = false
    setDesktopJobsLoading(true)
    api<DesktopJobListResponse>('/ocr/desktop/jobs?limit=10')
      .then((result) => {
        if (cancelled) return
        setDesktopJobs(result.items)
        setDesktopJobsError('')
      })
      .catch((err) => {
        if (!cancelled) setDesktopJobsError(errorMessage(err))
      })
      .finally(() => {
        if (!cancelled) setDesktopJobsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab, desktopJobsTick])

  useEffect(() => {
    const pending = desktopJobs.some((job) => job.status === 'queued' || job.status === 'running' || job.cancelRequested)
    if (!pending) return
    const timer = window.setInterval(() => setDesktopJobsTick((tick) => tick + 1), 650)
    return () => window.clearInterval(timer)
  }, [desktopJobs])

  // When a desktop job finishes: refresh scans and open the resulting scan in
  // the shared review workspace; exceptions stay as notices (never auto-draft).
  useEffect(() => {
    let changed = false
    for (const job of desktopJobs) {
      if (job.status !== 'completed' && job.status !== 'failed' && job.status !== 'cancelled') continue
      if (handledDesktopJobsRef.current.has(job.id)) continue
      handledDesktopJobsRef.current.add(job.id)
      // Historical terminal jobs from an earlier session: list only, no notice
      // and no surprise auto-open of an old scan on page refresh.
      if (!startedDesktopJobsRef.current.has(job.id)) continue
      changed = true
      if (job.status === 'failed') {
        setDesktopNotice({
          tone: 'warning',
          title: 'Desktop extraction failed',
          message: `${job.errorMessage ?? 'The file could not be read.'} No scan, draft or stock was created. Retry below or enter the bill manually.`,
        })
      } else if (job.status === 'cancelled') {
        setDesktopNotice({ tone: 'info', title: 'Desktop extraction cancelled', message: `${job.filename} was cancelled before a scan was stored. Nothing was drafted or posted.` })
      } else if (job.reviewRequired || !job.scanRecordId) {
        setDesktopNotice({
          tone: 'warning',
          title: 'Extraction needs review',
          message: job.scanRecordId
            ? `${job.filename} was read with ${job.result?.issues?.length ?? 0} review exception(s). The scan is open for correction — check uncertain/missing fields before creating a draft.`
            : `${job.filename}: ${job.result?.issues?.[0]?.message ?? 'no printed text could be recognised.'} No scan was created; retry or enter the bill manually.`,
        })
      } else {
        setDesktopNotice({
          tone: 'success',
          title: 'Desktop extraction finished',
          message: `${job.filename} → ${job.result?.rows ?? 0} row(s) via ${desktopEngineLabel(job.engine)}. Review every row against the source before creating a purchase draft; nothing is posted automatically.`,
        })
      }
      if (job.status === 'completed') setScansTick((tick) => tick + 1)
      if (job.status === 'completed' && job.scanRecordId) {
        setSelectedScanId(job.scanRecordId)
        setDraftResult(null)
        setDraftNotice('')
        setDraftError(null)
        setReviewCompleted(null)
        setImportError(null)
        setImportNotice(null)
        window.scrollTo({ top: 0, behavior: 'auto' })
      }
    }
    if (changed) setDesktopJobsTick((tick) => tick + 1)
  }, [desktopJobs])

  useEffect(() => {
    if (!selectedScanId) {
      setScanDetail(null)
      setDetailError('')
      return
    }
    let cancelled = false
    setDetailLoading(true)
    setDetailError('')
    api<ScanDetailResponse>(`/ocr/scans/${encodeURIComponent(selectedScanId)}`)
      .then((result) => {
        if (!cancelled) {
          setScanDetail(result)
          setDraftResult(null)
          setDraftError(null)
          setDraftNotice('')
          setReviewCompleted(null)
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setDetailError(errorMessage(err))
          setScanDetail(null)
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedScanId, detailTick])

  // Prefill the draft override form from the parsed scan header.
  useEffect(() => {
    const parsed = scanDetail?.scan.parsed
    if (!parsed) return
    setSupplierOverride('')
    setDraftInvoiceNo(parsed.invoiceNo ?? '')
    setDraftInvoiceDate(parsed.invoiceDate ?? '')
    setDraftPaymentMode('credit')
    setDraftDeclaredTotal(parsed.declaredTotalPaise === null ? '' : (parsed.declaredTotalPaise / 100).toFixed(2))
  }, [scanDetail?.scan.id, scanDetail?.scan.scanId])

  // Suppliers are only needed for the create-draft override (purchase.manage roles).
  useEffect(() => {
    if (!canManagePurchases || !canReadSuppliers) return
    let cancelled = false
    api<SupplierListResponse>('/suppliers?active=all&limit=200')
      .then((result) => {
        if (!cancelled) setSuppliers(result.items)
      })
      .catch(() => {
        /* supplier override is optional; parsed supplier matching still works */
      })
    return () => {
      cancelled = true
    }
  }, [canManagePurchases, canReadSuppliers])

  // Devices load when the tab is opened (and on refresh/revoke/pairing refresh).
  useEffect(() => {
    if (!canManageDevices || tab !== 'devices') return
    let cancelled = false
    setDevicesLoading(true)
    setDevicesError('')
    api<DeviceListResponse>('/devices')
      .then((result) => {
        if (!cancelled) setDevices(result.items)
      })
      .catch((err) => {
        if (!cancelled) {
          setDevicesError(errorMessage(err))
          setDevices([])
        }
      })
      .finally(() => {
        if (!cancelled) setDevicesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [canManageDevices, tab, devicesTick])

  // Local pairing address/port (auth + device.manage); refreshed with devices.
  useEffect(() => {
    if (!canManageDevices || tab !== 'devices') return
    let cancelled = false
    setPairingInfoLoading(true)
    setPairingInfoError('')
    api<PairingInfo>('/devices/pairing-info')
      .then((result) => {
        if (!cancelled) setPairingInfo(result)
      })
      .catch((err) => {
        if (!cancelled) {
          setPairingInfoError(errorMessage(err))
          setPairingInfo(null)
        }
      })
      .finally(() => {
        if (!cancelled) setPairingInfoLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [canManageDevices, tab, devicesTick])

  // Live countdown for the one-time pairing code.
  useEffect(() => {
    if (!challenge) return
    setNowMs(Date.now())
    const handle = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(handle)
  }, [challenge])

  const pairingSecondsLeft = challenge ? secondsUntil(challenge.expiresAt, nowMs) : 0
  const pairingExpired = Boolean(challenge) && pairingSecondsLeft <= 0

  const activeFilters = statusFilter !== '' || channelFilter !== ''
  const clearScanFilters = () => {
    setStatusFilter('')
    setChannelFilter('')
  }

  const selectScan = (id: string) => {
    setSelectedScanId(id)
    setDraftResult(null)
    setDraftNotice('')
    setDraftError(null)
    setReviewCompleted(null)
    setImportError(null)
    setImportNotice(null)
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  const backToScans = () => {
    setSelectedScanId(null)
    setScanDetail(null)
    setDraftResult(null)
    setDraftNotice('')
    setDraftError(null)
    setReviewCompleted(null)
    setImportError(null)
    setImportNotice(null)
    setScansTick((tick) => tick + 1)
  }

  const openPurchase = (purchaseId: string) => {
    sessionStorage.setItem('pharmacy:focus-purchase', purchaseId)
    navigate('/receiving')
  }

  const onDraftCreatedFromReview = (result: CreateDraftResult) => {
    setReviewCompleted(result)
    setScanDetail((current) => (current ? { ...current, scan: { ...result.scan, payloadMeta: current.scan.payloadMeta } } : current))
    setScansTick((tick) => tick + 1)
  }

  /** USB/local file: read the Android export JSON, POST /ocr/import, open the package for review. */
  const handleImportFile = async (file: File | null | undefined) => {
    if (!file) return
    setImportError(null)
    setImportNotice(null)
    setImporting(true)
    try {
      const text = await file.text()
      let payload: unknown
      try {
        payload = JSON.parse(text)
      } catch {
        setImportError({
          code: 'NOT_JSON',
          message: `“${file.name}” is not a Pharmacy invoice package. Choose the invoice-<date>-<shortid>.json file saved by the Android scanner app.`,
        })
        return
      }
      const candidate =
        payload && typeof payload === 'object' && !Array.isArray(payload) && (payload as Record<string, unknown>).package && typeof (payload as Record<string, unknown>).package === 'object'
          ? ((payload as Record<string, unknown>).package as Record<string, unknown>)
          : (payload as Record<string, unknown> | null)
      if (!candidate || typeof candidate.scanId !== 'string' || typeof candidate.imageBase64 !== 'string') {
        setImportError({
          code: 'NOT_SCAN_PACKAGE',
          message: `“${file.name}” does not look like an invoice package (missing scan id or image). Choose the invoice-<date>-<shortid>.json file saved by the phone app — the separate .jpg photo is not needed.`,
        })
        return
      }
      const ack = await api<ScanImportAck>('/ocr/import', { method: 'POST', body: payload })
      const recordId = ack.scanRecordId ?? ack.scanId
      if (ack.duplicate) {
        setImportNotice({
          tone: 'info',
          title: 'This scan file was already imported',
          message: `Scan ${ack.scanId} is already on this PC — nothing was duplicated. Opening the existing package for review.`,
        })
      } else {
        setImportNotice({
          tone: 'success',
          title: 'Scan file imported',
          message: `Scan ${ack.scanId} from ${file.name} is on this PC${typeof ack.rowCount === 'number' ? ` (${ack.rowCount} parsed row(s))` : ''}. Review every row before creating a purchase draft — an import never posts stock.`,
        })
      }
      setScansTick((tick) => tick + 1)
      if (recordId) {
        setSelectedScanId(recordId)
        setDraftResult(null)
        setDraftNotice('')
        setDraftError(null)
        setReviewCompleted(null)
        window.scrollTo({ top: 0, behavior: 'auto' })
      }
    } catch (err) {
      const code = errorCode(err) || 'IMPORT_FAILED'
      const baseMessage = errorMessage(err)
      const message =
        code === 'FORBIDDEN'
          ? 'Your role cannot import scan files. Ask the owner or stock clerk to import the invoice file.'
          : code === 'SCAN_ID_CONFLICT'
            ? `${baseMessage} Check that you selected the right file; a changed invoice must be exported again from the phone with a new scan id.`
            : baseMessage
      setImportError({ code, message })
    } finally {
      setImporting(false)
      if (importInputRef.current) importInputRef.current.value = ''
    }
  }

  /** PUR-08 desktop fallback: upload a PDF/PNG/JPEG, let the local worker extract
   *  it and open the resulting scan in the shared review workspace. Nothing is
   *  drafted or posted by extraction. */
  const handleDesktopFile = async (file: File | null | undefined) => {
    if (!file) return
    setDesktopError(null)
    setDesktopNotice(null)
    const mime = desktopMimeForFile(file)
    if (!mime) {
      setDesktopError({
        code: 'UNSUPPORTED_DESKTOP_FILE',
        message: `“${file.name}” is not a PDF, PNG or JPEG invoice. Choose a PDF or image file, or enter the bill manually.`,
      })
      return
    }
    if (file.size > 8 * 1024 * 1024) {
      setDesktopError({ code: 'DESKTOP_FILE_TOO_LARGE', message: `“${file.name}” is ${(file.size / 1024 / 1024).toFixed(1)} MB. Desktop extraction files are limited to 8 MB. Compress the file or enter the bill manually.` })
      return
    }
    setDesktopBusy(true)
    try {
      const contentBase64 = await fileToBase64(file)
      const result = await api<{ job: DesktopExtractionJob }>('/ocr/desktop/jobs', {
        method: 'POST',
        body: { filename: file.name, mime, contentBase64, mode: 'auto' },
      })
      startedDesktopJobsRef.current.add(result.job.id)
      setDesktopJobs((current) => [result.job, ...current.filter((job) => job.id !== result.job.id)].slice(0, 10))
      setDesktopJobsTick((tick) => tick + 1)
      setDesktopNotice({
        tone: 'info',
        title: 'Local extraction started',
        message: `${file.name} is being read on this PC with no internet (PDF text layer first, OCR fallback for scanned pages). Checkout stays available while it runs; you can cancel below.`,
      })
    } catch (err) {
      setDesktopError({ code: errorCode(err) || 'DESKTOP_UPLOAD_FAILED', message: errorMessage(err) })
    } finally {
      setDesktopBusy(false)
      if (desktopInputRef.current) desktopInputRef.current.value = ''
    }
  }

  const cancelDesktopJob = async (job: DesktopExtractionJob) => {
    setDesktopError(null)
    setDesktopActionId(job.id)
    try {
      await api(`/ocr/desktop/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST', body: {} })
      setDesktopNotice({ tone: 'info', title: 'Cancelling extraction…', message: `${job.filename} stops at the next checkpoint; it cannot create a scan, draft or stock after cancellation.` })
      setDesktopJobsTick((tick) => tick + 1)
    } catch (err) {
      setDesktopError({ code: errorCode(err) || 'CANCEL_FAILED', message: errorMessage(err) })
    } finally {
      setDesktopActionId(null)
    }
  }

  const retryDesktopJob = async (job: DesktopExtractionJob, mode?: 'auto' | 'ocr') => {
    setDesktopError(null)
    setDesktopNotice(null)
    setDesktopActionId(job.id)
    try {
      const result = await api<{ job: DesktopExtractionJob }>(`/ocr/desktop/jobs/${encodeURIComponent(job.id)}/retry`, {
        method: 'POST',
        body: mode ? { mode } : {},
      })
      startedDesktopJobsRef.current.add(result.job.id)
      setDesktopJobs((current) => [result.job, ...current.filter((item) => item.id !== result.job.id)].slice(0, 10))
      setDesktopJobsTick((tick) => tick + 1)
      setDesktopNotice({
        tone: 'info',
        title: 'Retry queued',
        message: `Retrying ${job.filename}${mode === 'ocr' ? ' with local OCR fallback' : ''} as a new job. The original document is kept; nothing is posted automatically.`,
      })
    } catch (err) {
      setDesktopError({ code: errorCode(err) || 'RETRY_FAILED', message: errorMessage(err) })
    } finally {
      setDesktopActionId(null)
    }
  }

  const openDesktopJobScan = (job: DesktopExtractionJob) => {
    if (job.scanRecordId) selectScan(job.scanRecordId)
  }

  const generatePairing = async () => {
    setPairingBusy(true)
    setPairingError('')
    setDeviceNotice('')
    try {
      const result = await api<PairingChallenge>('/devices/pairing', { method: 'POST', body: {} })
      setChallenge(result)
      setNowMs(Date.now())
      setRevokeTarget(null)
    } catch (err) {
      setPairingError(errorMessage(err))
    } finally {
      setPairingBusy(false)
    }
  }

  const revokeDevice = async (deviceId: string) => {
    setRevoking(true)
    setDevicesError('')
    setDeviceNotice('')
    try {
      await api(`/devices/${deviceId}/revoke`, { method: 'POST', body: {} })
      setRevokeTarget(null)
      setDeviceNotice('Device revoked. Scans already uploaded stay on this PC; the phone must pair again with a new code before uploading more.')
      setDevicesTick((tick) => tick + 1)
    } catch (err) {
      setDevicesError(errorMessage(err))
    } finally {
      setRevoking(false)
    }
  }

  const submitCreateDraft = async (event: FormEvent) => {
    event.preventDefault()
    if (!scanDetail) return
    setDraftError(null)
    setDraftNotice('')
    setDraftResult(null)
    if (draftInvoiceDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(draftInvoiceDate)) {
      setDraftError({ code: 'VALIDATION_ERROR', message: 'Invoice date must be a real date (YYYY-MM-DD).' })
      return
    }
    let declaredTotalPaise: number | null = null
    if (draftDeclaredTotal.trim() !== '') {
      declaredTotalPaise = parseRupeesToPaise(draftDeclaredTotal)
      if (declaredTotalPaise === null) {
        setDraftError({ code: 'VALIDATION_ERROR', message: 'Declared total must be a rupee amount such as 868.00, or left blank.' })
        return
      }
    }
    setDrafting(true)
    try {
      const result = await api<CreateDraftResult>(`/ocr/scans/${encodeURIComponent(scanDetail.scan.id)}/create-draft`, {
        method: 'POST',
        body: {
          supplierId: supplierOverride || null,
          invoiceNo: draftInvoiceNo.trim() === '' ? null : draftInvoiceNo.trim(),
          invoiceDate: draftInvoiceDate === '' ? null : draftInvoiceDate,
          paymentMode: draftPaymentMode,
          declaredTotalPaise,
        },
      })
      setDraftResult(result)
      setDraftNotice(
        `Purchase draft ${result.purchase.purchase.invoice_no} created from this scan. ${result.mapping.rows.filter((row) => row.outcome === 'matched').length} of ${result.mapping.rows.length} row(s) matched a catalogue product. Stock is not posted until the purchase is posted.`,
      )
      setScanDetail((current) => (current ? { ...current, scan: { ...result.scan, payloadMeta: current.scan.payloadMeta } } : current))
      setScansTick((tick) => tick + 1)
    } catch (err) {
      setDraftError({
        code: errorCode(err),
        message: errorMessage(err),
        details: err instanceof ApiError ? err.details : undefined,
      })
    } finally {
      setDrafting(false)
    }
  }

  const hasParsedRows = Boolean(scanDetail?.scan.parsed && scanDetail.scan.parsed.rows.length > 0)
  const supplierFromScan = scanDetail?.scan.parsed?.supplierName ?? scanDetail?.scan.supplierGuess ?? null
  const scan = scanDetail?.scan ?? null
  const parsed = scan?.parsed ?? null
  const attachment = scanDetail?.attachment ?? null
  const mappingIssuesForRows = draftResult?.mapping.issues ?? []
  const draftErrorDetails = (draftError?.details && typeof draftError.details === 'object' ? draftError.details : null) as { purchaseId?: string; supplierName?: string; candidates?: Array<{ name: string; code: string }>; missing?: string[]; hint?: string } | null

  const scanList = useMemo(() => {
    if (scansLoading) return null
    return scans
  }, [scans, scansLoading])

  /* ------------------------------------------------------------------ */
  /* Render: scan list                                                   */
  /* ------------------------------------------------------------------ */
  const renderScanList = () => (
    <section className="panel" aria-label="OCR scan packages">
      <div className="panel-heading">
        <div>
          <span className="eyebrow">PUR-10 · PUR-12</span>
          <h3>Scan packages</h3>
          <p className="panel-sub">Invoice packages received from the Android scanner app over local Wi-Fi, or imported from a USB transfer. The PC parses positioned OCR text; a reviewer checks every row before a draft is created. No stock posts from a scan itself.</p>
        </div>
        <span className="panel-count" title="Scan packages matching the current filters">
          {scanTotal}
        </span>
      </div>

      <div className="supply-toolbar supply-toolbar-wide">
        <div className="supply-filter-row">
          <select aria-label="Scan status filter" name="scanStatusFilter" value={statusFilter} onChange={(event) => setStatusFilter(event.target.value)}>
            <option value="">All scan statuses</option>
            <option value="received">Received — layout not recognised</option>
            <option value="parsed">Parsed — needs review</option>
            <option value="draft_created">Draft created</option>
            <option value="rejected">Rejected</option>
          </select>
          <select aria-label="Scan source channel filter" name="scanChannelFilter" value={channelFilter} onChange={(event) => setChannelFilter(event.target.value)}>
            <option value="">All channels</option>
            <option value="lan">Wi-Fi (Android device)</option>
            <option value="usb">USB / local file</option>
          </select>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setScansTick((tick) => tick + 1)}>
            <Icon name="refresh" size={15} /> Refresh scans
          </button>
          {canImportScans && (
            <>
              <input
                ref={importInputRef}
                type="file"
                name="scanImportFile"
                accept=".json,application/json"
                className="supply-sr-only"
                aria-label="Import an invoice package JSON file saved by the Android scanner app"
                onChange={(event) => void handleImportFile(event.target.files?.[0])}
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => importInputRef.current?.click()}
                disabled={importing}
              >
                {importing ? <Spinner size={15} /> : <Icon name="upload" size={15} />} Import file
              </button>
            </>
          )}
        </div>
      </div>
      {canImportScans && (
        <div className="supply-import-hint" aria-label="Import from USB or local file">
          <span className="supply-import-hint-icon">
            <Icon name="upload" size={16} />
          </span>
          <div>
            <strong>No Wi-Fi? Import the phone’s invoice file.</strong>
            <p>
              On the phone choose <strong>Save invoice for USB</strong> (or <strong>Save copies on this phone</strong>), copy{' '}
              <code>invoice-&lt;date&gt;-&lt;shortid&gt;.json</code> to this PC, then <strong>Import file</strong>. The file is validated and deduplicated by content —
              importing the same invoice twice does not add a second scan. Nothing is posted to stock until you review the rows and post the draft.
            </p>
          </div>
        </div>
      )}
      {canRunDesktop && (
        <section className="supply-desktop" aria-label="Desktop fallback extraction (PDF, PNG or JPEG)">
          <div className="supply-desktop-head">
            <div>
              <span className="eyebrow">PUR-08 · local fallback</span>
              <h3>No phone? Extract from a PDF or image</h3>
              <p className="panel-sub">
                Runs entirely on this PC with no internet. A text PDF is read directly (positioned text, no OCR); scanned PDFs and PNG/JPEG pages run CPU-only OCR one page at a time in a bounded local
                worker. Output is a normal scan for the review workspace — extraction never creates a draft, stock or ledger entry.
              </p>
            </div>
            <div className="supply-desktop-actions">
              <input
                ref={desktopInputRef}
                type="file"
                name="desktopExtractFile"
                accept=".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg"
                className="supply-sr-only"
                aria-label="Choose a PDF, PNG or JPEG invoice to extract on this PC"
                onChange={(event) => void handleDesktopFile(event.target.files?.[0])}
              />
              <button type="button" className="btn btn-primary btn-sm" onClick={() => desktopInputRef.current?.click()} disabled={desktopBusy}>
                {desktopBusy ? <Spinner size={15} /> : <Icon name="upload" size={15} />} Extract from PDF / image
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => navigate('/receiving')}>
                <Icon name="receiving" size={15} /> Enter bill manually
              </button>
            </div>
          </div>
          <p className="supply-fineprint supply-desktop-note">
            PDF text layer first → OCR fallback for scanned pages. PNG/JPEG via local CPU bitmap OCR. Files up to 8 MB, one extraction at a time; you can keep using checkout while it runs. The bundled recogniser is a
            deterministic synthetic-layout fallback (real scanner accuracy on arbitrary printed invoices is pending); uncertain or faded fields are flagged for review, never guessed.
          </p>
          {desktopError && (
            <Alert tone="error" title={`Desktop extraction could not start (${desktopError.code})`} onDismiss={() => setDesktopError(null)}>
              {desktopError.message}
            </Alert>
          )}
          {desktopNotice && (
            <Alert tone={desktopNotice.tone} title={desktopNotice.title} onDismiss={() => setDesktopNotice(null)}>
              {desktopNotice.message}
            </Alert>
          )}
          {desktopJobsError && (
            <Alert tone="error" title="Desktop extraction jobs could not be loaded">
              {desktopJobsError}
            </Alert>
          )}
          {desktopJobs.length > 0 && (
            <div className="supply-desktop-jobs">
              <div className="supply-desktop-jobs-head">
                <strong>Recent desktop extractions</strong>
                <button type="button" className="text-button" onClick={() => setDesktopJobsTick((tick) => tick + 1)} disabled={desktopJobsLoading}>
                  {desktopJobsLoading ? 'Refreshing…' : 'Refresh'}
                </button>
              </div>
              <ul className="supply-desktop-job-list">
                {desktopJobs.map((job) => {
                  const pending = job.status === 'queued' || job.status === 'running'
                  const issues = job.result?.issues ?? []
                  return (
                    <li key={job.id} className={`supply-desktop-job supply-desktop-job-${job.status}`}>
                      <div className="supply-desktop-job-main">
                        <div className="supply-desktop-job-name">
                          <strong>{job.filename}</strong>
                          <span className="supply-tag">{job.mime === 'application/pdf' ? 'PDF' : job.mime === 'image/png' ? 'PNG' : 'JPEG'}</span>
                          <StatusPill tone={job.status === 'completed' ? (job.reviewRequired ? 'warn' : 'good') : job.status === 'failed' ? 'bad' : job.status === 'cancelled' ? 'neutral' : 'info'}>
                            {desktopJobStatusLabel(job)}
                          </StatusPill>
                        </div>
                        <div className="supply-desktop-job-meta">
                          <span>{desktopEngineLabel(job.engine)}</span>
                          {job.status === 'completed' && typeof job.result?.rows === 'number' && <span>· {job.result.rows} row(s)</span>}
                          {job.status === 'completed' && issues.length > 0 && <span>· {issues.length} review exception(s)</span>}
                          {job.retryOf && <span>· retry of {shortId(job.retryOf)}</span>}
                          <span>· {formatDateTime(job.createdAt)}</span>
                        </div>
                        {pending && (
                          <div
                            className="supply-desktop-progress"
                            role="progressbar"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={job.progressPct}
                            aria-label={`Desktop extraction progress for ${job.filename}`}
                          >
                            <div className="supply-desktop-progress-bar" style={{ width: `${Math.max(4, Math.min(100, job.progressPct))}%` }} />
                          </div>
                        )}
                        {job.status === 'failed' && (
                          <p className="supply-desktop-job-error">
                            <span className="supply-issue-code supply-issue-code-warn">{job.errorCode ?? 'FAILED'}</span> {job.errorMessage}
                            {typeof job.diagnostics.hint === 'string' && <span className="supply-subline">{job.diagnostics.hint}</span>}
                          </p>
                        )}
                        {job.status === 'completed' && issues.length > 0 && (
                          <details className="supply-desktop-job-issues">
                            <summary>{issues.length} review exception(s) — inspect before drafting</summary>
                            <ul className="supply-issue-list">
                              {issues.slice(0, 8).map((issue, index) => (
                                <li key={`${issue.code}-${index}`}>
                                  <span className="supply-issue-code supply-issue-code-warn">{issue.code}</span>
                                  {typeof issue.rowNo === 'number' && <span className="supply-issue-line">Row {issue.rowNo}</span>}
                                  {issue.field && <span className="supply-issue-line">{issue.field}</span>}
                                  <span>{issue.message}</span>
                                </li>
                              ))}
                              {issues.length > 8 && <li className="supply-fineprint">…and {issues.length - 8} more (see the scan detail).</li>}
                            </ul>
                          </details>
                        )}
                      </div>
                      <div className="supply-desktop-job-actions">
                        {pending && canRunDesktop && (
                          <button
                            type="button"
                            className="btn btn-secondary btn-xs"
                            onClick={() => void cancelDesktopJob(job)}
                            disabled={desktopActionId === job.id || job.cancelRequested}
                          >
                            {desktopActionId === job.id ? <Spinner size={13} /> : <Icon name="close" size={13} />} {job.cancelRequested ? 'Cancelling…' : 'Cancel'}
                          </button>
                        )}
                        {job.status === 'completed' && job.scanRecordId && (
                          <button type="button" className="btn btn-primary btn-xs" onClick={() => openDesktopJobScan(job)}>
                            <Icon name="eye" size={13} /> Review scan
                          </button>
                        )}
                        {(job.status === 'failed' || job.status === 'cancelled') && canRunDesktop && (
                          <>
                            <button type="button" className="btn btn-secondary btn-xs" onClick={() => void retryDesktopJob(job)} disabled={desktopActionId === job.id}>
                              {desktopActionId === job.id ? <Spinner size={13} /> : <Icon name="refresh" size={13} />} Retry
                            </button>
                            {job.mime === 'application/pdf' && job.errorCode === 'PDF_TEXT_LAYER_EMPTY' && (
                              <button type="button" className="btn btn-secondary btn-xs" onClick={() => void retryDesktopJob(job, 'ocr')} disabled={desktopActionId === job.id}>
                                Retry with OCR
                              </button>
                            )}
                          </>
                        )}
                        {job.status === 'completed' && !job.scanRecordId && canRunDesktop && (
                          <button type="button" className="btn btn-secondary btn-xs" onClick={() => void retryDesktopJob(job)} disabled={desktopActionId === job.id}>
                            <Icon name="refresh" size={13} /> Retry
                          </button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )}
        </section>
      )}
      {activeFilters && (
        <div className="supply-active-filters">
          <span>
            {statusFilter !== '' && <>Status: {scanStatusLabel(statusFilter)} </>}
            {channelFilter !== '' && <>· Channel: {channelLabel(channelFilter)}</>}
          </span>
          <button type="button" className="text-button" onClick={clearScanFilters}>
            Clear filters
          </button>
        </div>
      )}

      {scanList === null && (
        <div className="supply-inline-loading">
          <Spinner size={20} /> Loading scan packages…
        </div>
      )}
      {scanList !== null && scansError && (
        <Alert tone="error" title="Scan packages could not be loaded">
          {scansError}
          <div className="supply-alert-action">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setScansTick((tick) => tick + 1)}>
              <Icon name="refresh" size={15} /> Try again
            </button>
          </div>
        </Alert>
      )}
      {scanList !== null && !scansError && scanList.length === 0 && (
        <div className="supply-empty">
          <span className="supply-empty-icon">
            <Icon name="scanner" size={22} />
          </span>
          <strong>{activeFilters ? 'No scan packages match these filters.' : 'No scan packages have arrived yet.'}</strong>
          <p>
            {activeFilters
              ? 'Clear the status or channel filter to see every scan package.'
              : 'The Android Invoice Scanner app is a separate offline app: it captures a supplier bill, runs on-device OCR, then uploads the private scan package over local Wi-Fi with a paired device token — or save its invoice file and import it here over USB. This PC screen does not capture or simulate a scan.'}
          </p>
          <div className="supply-empty-actions">
            {activeFilters ? (
              <button type="button" className="btn btn-secondary btn-sm" onClick={clearScanFilters}>
                Clear filters
              </button>
            ) : (
              <>
                {canManageDevices && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => setTab('devices')}>
                    <Icon name="scanner" size={15} /> Pair an Android device
                  </button>
                )}
                {canImportScans && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={() => importInputRef.current?.click()} disabled={importing}>
                    {importing ? <Spinner size={15} /> : <Icon name="upload" size={15} />} Import from file
                  </button>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {scanList !== null && !scansError && scanList.length > 0 && (
        <>
          <div className="table-wrap">
            <table className="data-table supply-scan-table">
              <caption className="supply-sr-only">OCR scan packages received on this PC</caption>
              <thead>
                <tr>
                  <th scope="col">Scan id</th>
                  <th scope="col">Received</th>
                  <th scope="col">Supplier guess</th>
                  <th scope="col">Layout</th>
                  <th scope="col" className="supply-num">Rows</th>
                  <th scope="col">Status</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {scanList.map((item) => (
                  <tr key={item.id}>
                    <td>
                      <strong className="supply-mono">{item.scanId}</strong>
                      {item.issues.length > 0 && <span className="supply-subline supply-subline-warn">{item.issues.length} parse issue(s)</span>}
                    </td>
                    <td>
                      {formatDateTime(item.receivedAt)}
                      <span className="supply-subline">{channelLabel(item.sourceChannel)}</span>
                    </td>
                    <td>{item.parsed?.supplierName ?? item.supplierGuess ?? '—'}</td>
                    <td>{item.layoutId ?? item.parsed?.layoutId ?? '—'}</td>
                    <td className="supply-num">{item.parsed ? item.parsed.rows.length : '—'}</td>
                    <td>
                      <StatusPill tone={scanStatusTone(item.status)}>{scanStatusLabel(item.status)}</StatusPill>
                    </td>
                    <td className="table-actions">
                      {item.draftPurchaseId && canReadPurchases && (
                        <button type="button" className="btn btn-ghost btn-xs" onClick={() => openPurchase(item.draftPurchaseId as string)}>
                          Open draft
                        </button>
                      )}
                      <button type="button" className="btn btn-secondary btn-xs" onClick={() => selectScan(item.id)}>
                        Review <Icon name="arrowRight" size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {scanTotal > scanList.length && (
            <p className="supply-fineprint">
              Showing the first {scanList.length} of {scanTotal} scan packages. Narrow the status or channel filter to see the rest.
            </p>
          )}
        </>
      )}
    </section>
  )

  /* ------------------------------------------------------------------ */
  /* Render: scan detail + create draft                                  */
  /* ------------------------------------------------------------------ */
  const renderScanDetail = () => {
    if (detailLoading && !scanDetail) {
      return (
        <section className="panel supply-inline-loading">
          <Spinner size={20} /> Loading scan package…
        </section>
      )
    }
    if (detailError) {
      return (
        <section className="panel supply-detail-empty">
          <span className="supply-empty-icon">
            <Icon name="alert" size={22} />
          </span>
          <strong>Scan package could not be loaded</strong>
          <p>{detailError}</p>
          <div className="supply-empty-actions">
            <button type="button" className="btn btn-secondary btn-sm" onClick={backToScans}>
              <Icon name="arrowLeft" size={15} /> All scan packages
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDetailTick((tick) => tick + 1)}>
              <Icon name="refresh" size={15} /> Try again
            </button>
          </div>
        </section>
      )
    }
    if (!scan || !parsed) {
      if (!scan) return null
      return (
        <>
          <div className="supply-detail-nav">
            <button type="button" className="btn btn-ghost btn-sm" onClick={backToScans}>
              <Icon name="arrowLeft" size={15} /> All scan packages
            </button>
          </div>
          <section className="panel supply-detail-head">
            <div className="supply-detail-title">
              <div>
                <span className="eyebrow">Scan package · {channelLabel(scan.sourceChannel)}</span>
                <h2 className="supply-mono-title">{scan.scanId}</h2>
                <div className="supply-badges">
                  <StatusPill tone={scanStatusTone(scan.status)}>{scanStatusLabel(scan.status)}</StatusPill>
                  <span className="supply-tag">Received {formatDateTime(scan.receivedAt)}</span>
                  {scan.layoutId && <span className="supply-tag">Layout {scan.layoutId}</span>}
                </div>
              </div>
            </div>
          </section>
          <Alert tone="warning" title={scan.status === 'received' ? 'No invoice table layout was recognised' : 'No parsed rows are available for this scan'}>
            The OCR package was stored, but the parser could not reconstruct any invoice rows. No draft can be created from it. Review the source evidence and enter the bill manually on the receiving screen, or ask
            for the invoice to be re-captured.
          </Alert>
          {scan.issues.length > 0 && (
            <section className="panel" aria-label="Parse issues">
              <div className="panel-heading">
                <div>
                  <span className="eyebrow">Parser notes</span>
                  <h3>Issues recorded for this scan</h3>
                </div>
              </div>
              <ul className="supply-issue-list">
                {scan.issues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`}>
                    <span className="supply-issue-code supply-issue-code-warn">{issue.code}</span>
                    {typeof issue.rowNo === 'number' && <span className="supply-issue-line">Row {issue.rowNo}</span>}
                    <span>{issue.message}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {renderAttachmentPanel()}
        </>
      )
    }

    const receiptDifference =
      parsed.declaredTotalPaise !== null && parsed.totals.linesSumPaise !== null ? parsed.declaredTotalPaise - parsed.totals.linesSumPaise : null
    return (
      <>
        <div className="supply-detail-nav">
          <button type="button" className="btn btn-ghost btn-sm" onClick={backToScans}>
            <Icon name="arrowLeft" size={15} /> All scan packages
          </button>
          <div className="supply-detail-nav-actions">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDetailTick((tick) => tick + 1)} disabled={detailLoading}>
              {detailLoading ? <Spinner size={15} /> : <Icon name="refresh" size={15} />} Refresh scan
            </button>
          </div>
        </div>

        {draftNotice && (
          <Alert tone="success" title="Purchase draft created" onDismiss={() => setDraftNotice('')}>
            {draftNotice}
            {draftResult && (
              <div className="supply-alert-action">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openPurchase(draftResult.purchase.purchase.id)}>
                  Open purchase draft <Icon name="arrowRight" size={14} />
                </button>
              </div>
            )}
          </Alert>
        )}

        <section className="panel supply-detail-head" aria-label="Scan package summary">
          <div className="supply-detail-title">
            <div>
              <span className="eyebrow">Scan package · {channelLabel(scan.sourceChannel)}</span>
              <h2 className="supply-mono-title">{scan.scanId}</h2>
              <div className="supply-badges">
                <StatusPill tone={scanStatusTone(scan.status)}>{scanStatusLabel(scan.status)}</StatusPill>
                <span className="supply-tag">Layout {parsed.layoutId || scan.layoutId || '—'}</span>
                <span className="supply-tag">{parsed.rows.length} parsed row{parsed.rows.length === 1 ? '' : 's'}</span>
                <span className="supply-tag">Received {formatDateTime(scan.receivedAt)}</span>
                {scan.deviceId && <span className="supply-tag">Device {shortId(scan.deviceId)}</span>}
                {scan.payloadMeta?.desktopExtraction && (
                  <span className="supply-tag" title="Extracted on this PC without internet (PUR-08)">
                    Desktop {desktopEngineLabel(scan.payloadMeta.desktopExtraction.engine)}
                    {scan.payloadMeta.desktopExtraction.textLayer ? ' · text layer' : ' · local OCR'}
                  </span>
                )}
              </div>
            </div>
            <div className="supply-head-actions">
              {scan.draftPurchaseId && canReadPurchases && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openPurchase(scan.draftPurchaseId as string)}>
                  <Icon name="receiving" size={15} /> Open purchase draft
                </button>
              )}
            </div>
          </div>
          <dl className="supply-facts">
            <div>
              <dt>Parsed supplier</dt>
              <dd>
                {parsed.supplierName ?? 'Not read'}
                {scan.supplierGuess && <span className="supply-subline">Scan package guess: {scan.supplierGuess}</span>}
              </dd>
            </div>
            <div>
              <dt>Invoice number</dt>
              <dd>{parsed.invoiceNo ?? 'Not read'}</dd>
            </div>
            <div>
              <dt>Invoice date</dt>
              <dd>{parsed.invoiceDate ? formatBusinessDate(parsed.invoiceDate) : 'Not read'}</dd>
            </div>
            <div>
              <dt>Declared bill total</dt>
              <dd>{parsed.declaredTotalPaise !== null ? formatINR(parsed.declaredTotalPaise) : 'Not read'}</dd>
            </div>
            <div>
              <dt>Sum of parsed rows</dt>
              <dd>
                {parsed.totals.linesSumPaise !== null ? formatINR(parsed.totals.linesSumPaise) : 'Not derivable'}
                {receiptDifference !== null && (
                  <span className={`supply-subline ${receiptDifference === 0 ? 'supply-subline-ok' : 'supply-subline-warn'}`}>
                    {receiptDifference === 0 ? 'Matches the declared total' : `${formatINR(Math.abs(receiptDifference))} ${receiptDifference > 0 ? 'below' : 'above'} the declared total`}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt>Pages / OCR blocks</dt>
              <dd>
                {scan.payloadMeta ? `${scan.payloadMeta.pageCount} page(s) · ${scan.payloadMeta.blockCount} positioned block(s)` : `${parsed.pageCount} page(s)`}
                {scan.payloadMeta?.capturedAt && <span className="supply-subline">Captured {formatDateTime(scan.payloadMeta.capturedAt)}</span>}
              </dd>
            </div>
          </dl>
          {scan.issues.length > 0 && (
            <Alert tone="warning" title={`${scan.issues.length} parser issue${scan.issues.length === 1 ? '' : 's'} recorded`}>
              <ul className="supply-issue-list">
                {scan.issues.map((issue, index) => (
                  <li key={`${issue.code}-${index}`}>
                    <span className="supply-issue-code supply-issue-code-warn">{issue.code}</span>
                    {typeof issue.rowNo === 'number' && <span className="supply-issue-line">Row {issue.rowNo}</span>}
                    <span>{issue.message}</span>
                  </li>
                ))}
              </ul>
            </Alert>
          )}
        </section>

        {scan.status === 'draft_created' && !draftNotice && !reviewCompleted && (
          <Alert tone="success" title="A purchase draft was already created from this scan">
            A scan can create at most one draft.{' '}
            {canReadPurchases
              ? 'Open the linked purchase draft to review its validation result and post it when permitted.'
              : 'Opening the linked purchase draft requires purchase.read, which your role does not have.'}
            {scan.draftPurchaseId && canReadPurchases && (
              <div className="supply-alert-action">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openPurchase(scan.draftPurchaseId as string)}>
                  <Icon name="receiving" size={15} /> Open purchase draft
                </button>
              </div>
            )}
          </Alert>
        )}
        {scan.status === 'rejected' && (
          <Alert tone="error" title="This scan was rejected">
            A rejected scan cannot create a purchase draft. Enter the bill manually from the original invoice, or ask for a fresh capture.
          </Alert>
        )}

        {canManagePurchases && (scan.status === 'parsed' || reviewCompleted) ? (
          <OcrReviewWorkspace
            scan={scan}
            parsed={parsed}
            businessDate={businessDate}
            createdResult={reviewCompleted}
            onDraftCreated={onDraftCreatedFromReview}
            onOpenPurchase={openPurchase}
          />
        ) : (
          <>
        <section className="panel" aria-label="Parsed OCR rows">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">PUR-10 · OCR row review</span>
              <h3>Parsed invoice rows</h3>
              <p className="panel-sub">
                Each row shows the positioned OCR blocks the parser assembled, the extracted fields and the evidence confidence. Rows are review candidates only — a draft is created from them but no stock posts until the purchase is posted.
              </p>
            </div>
            <span className="panel-count">{parsed.rows.length}</span>
          </div>
          <div className="supply-scan-rows">
            {parsed.rows.map((row) => {
              const rowIssues = scan.issues.filter((issue) => issue.rowNo === row.rowNo)
              const evidence = evidenceEntries(row.evidence)
              const average = rowConfidence(row.evidence)
              const issue = scanRowIssue(row, scan.issues)
              return (
                <article key={row.rowNo} className={`supply-scan-row ${rowIssues.length > 0 || issue ? 'supply-scan-row-warn' : ''}`}>
                  <div className="supply-scan-row-head">
                    <div>
                      <span className="supply-row-number">Row {row.rowNo}</span>
                      <strong className="supply-scan-product">{row.productText}</strong>
                    </div>
                    <div className="supply-scan-row-badges">
                      {row.supplierCode && <span className="supply-tag">Supplier code {row.supplierCode}</span>}
                      <StatusPill tone={average === null ? 'neutral' : average >= 0.85 ? 'good' : average >= 0.65 ? 'warn' : 'bad'}>
                        Confidence {formatConfidence(average)}
                      </StatusPill>
                    </div>
                  </div>
                  <dl className="supply-row-facts">
                    <div>
                      <dt>Batch</dt>
                      <dd>{row.batchNo ?? 'Not read'}</dd>
                    </div>
                    <div>
                      <dt>Expiry</dt>
                      <dd>
                        {row.expiryDate ? formatBusinessDate(row.expiryDate) : 'Not read'}
                        {row.expiryPrecision === 'month' && <span className="supply-subline">month precision</span>}
                      </dd>
                    </div>
                    <div>
                      <dt>Billed qty</dt>
                      <dd>{numericOrDash(row.qtyUnits)}</dd>
                    </div>
                    <div>
                      <dt>Free / FOC</dt>
                      <dd>{row.freeUnits}</dd>
                    </div>
                    <div>
                      <dt>PTR</dt>
                      <dd>{row.ptrPaise !== null ? formatINR(row.ptrPaise) : 'Not read'}</dd>
                    </div>
                    <div>
                      <dt>MRP</dt>
                      <dd>{row.mrpPaise !== null ? formatINR(row.mrpPaise) : 'Not read'}</dd>
                    </div>
                    <div>
                      <dt>GST</dt>
                      <dd>{row.taxRateBp !== null ? `${(row.taxRateBp / 100).toFixed(row.taxRateBp % 100 === 0 ? 0 : 2)}%` : 'Not read'}</dd>
                    </div>
                    <div>
                      <dt>Line total</dt>
                      <dd>{row.lineTotalPaise !== null ? formatINR(row.lineTotalPaise) : 'Not read'}</dd>
                    </div>
                  </dl>
                  {rowIssues.length > 0 && (
                    <ul className="supply-issue-list supply-row-issues">
                      {rowIssues.map((rowIssue, index) => (
                        <li key={`${rowIssue.code}-${index}`}>
                          <span className="supply-issue-code supply-issue-code-warn">{rowIssue.code}</span>
                          <span>{rowIssue.message}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <details className="supply-evidence">
                    <summary>
                      Observed OCR evidence <span className="supply-evidence-count">{evidence.length} field{evidence.length === 1 ? '' : 's'}</span>
                    </summary>
                    {evidence.length > 0 ? (
                      <div className="table-wrap supply-table-space">
                        <table className="data-table">
                          <caption className="supply-sr-only">Observed OCR evidence for row {row.rowNo}</caption>
                          <thead>
                            <tr>
                              <th scope="col">Field</th>
                              <th scope="col">Observed text</th>
                              <th scope="col" className="supply-num">Confidence</th>
                              <th scope="col">Position (x, y · w × h)</th>
                            </tr>
                          </thead>
                          <tbody>
                            {evidence.map(([field, value]) => (
                              <tr key={field}>
                                <td>{field}</td>
                                <td>
                                  <strong className="supply-mono">{value.text}</strong>
                                </td>
                                <td className="supply-num">{formatConfidence(typeof value.confidence === 'number' ? value.confidence : null)}</td>
                                <td className="supply-mono supply-fineprint">
                                  {value.bbox ? `${value.bbox.x}, ${value.bbox.y} · ${value.bbox.w} × ${value.bbox.h}` : '—'}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    ) : (
                      <p className="supply-fineprint">No field-level evidence was stored for this row. The full OCR blocks are in the private scan package on this PC.</p>
                    )}
                    {row.source && (
                      <p className="supply-fineprint">
                        Source: page {row.source.pageIndex + 1} · y-centre {Math.round(row.source.yCenter)} · {row.source.blocks.length} block(s) clustered into this row.
                      </p>
                    )}
                  </details>
                </article>
              )
            })}
          </div>
        </section>

        {renderDraftCreation()}
        {renderAttachmentPanel()}
          </>
        )}
      </>
    )
  }

  const renderDraftCreation = () => {
    if (!scan || !parsed) return null
    const formAllowed = canManagePurchases && hasParsedRows && scan.status !== 'draft_created' && scan.status !== 'rejected'
    const showReadOnlyInfo = !canManagePurchases && hasParsedRows && scan.status !== 'draft_created' && scan.status !== 'rejected'
    if (!formAllowed && !draftResult && !showReadOnlyInfo) return null
    return (
      <section className="panel" aria-label="Create purchase draft from scan">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">PUR-12 · human review → draft</span>
            <h3>{formAllowed || showReadOnlyInfo ? 'Create a purchase draft from this scan' : 'Row mapping result'}</h3>
            <p className="panel-sub">
              The server maps each parsed row through approved supplier product mappings and the catalogue. Unmatched or ambiguous rows become draft lines with validation errors so they can be reviewed before posting. Creating a draft
              never posts stock or records a payable.
            </p>
          </div>
          <StatusPill tone={scan.status === 'parsed' ? 'warn' : 'neutral'}>{scan.status === 'parsed' ? 'Parsed — not drafted yet' : scanStatusLabel(scan.status)}</StatusPill>
        </div>

        {!canManagePurchases && hasParsedRows && scan.status !== 'draft_created' && (
          <Alert tone="info" title="Creating a draft requires purchase.manage">
            Your role can review this scan and its OCR rows. Creating a purchase draft from a scan requires <code>purchase.manage</code> (owner or stock clerk). Nothing is created from this screen under your role.
          </Alert>
        )}

        {draftError && (
          <Alert tone="error" title={draftError.code === 'SUPPLIER_UNMATCHED' ? 'Choose the supplier for this scan' : draftError.code === 'SCAN_HEADER_INCOMPLETE' ? 'Some header fields could not be read' : 'Purchase draft could not be created'} onDismiss={() => setDraftError(null)}>
            <p>{draftError.message}</p>
            {draftError.code === 'SUPPLIER_UNMATCHED' && (
              <p>
                The supplier named on the scan{draftErrorDetails?.supplierName ? ` (“${draftErrorDetails.supplierName}”)` : ''} is not in the supplier master. Choose an active supplier in the form above and create the draft again.
              </p>
            )}
            {draftError.code === 'SUPPLIER_AMBIGUOUS' && draftErrorDetails?.candidates && draftErrorDetails.candidates.length > 0 && (
              <ul className="supply-issue-list">
                {draftErrorDetails.candidates.map((candidate) => (
                  <li key={candidate.code}>
                    {candidate.name} ({candidate.code})
                  </li>
                ))}
              </ul>
            )}
            {draftError.code === 'SCAN_HEADER_INCOMPLETE' && draftErrorDetails?.missing && (
              <p>Missing: {draftErrorDetails.missing.join(', ')}. Fill it in the form above, then try again.</p>
            )}
            {draftError.code === 'SCAN_DRAFT_EXISTS' && draftErrorDetails?.purchaseId && (
              <div className="supply-alert-action">
                <button type="button" className="btn btn-primary btn-sm" onClick={() => openPurchase(draftErrorDetails.purchaseId as string)}>
                  Open the existing purchase draft <Icon name="arrowRight" size={14} />
                </button>
              </div>
            )}
            {draftError.code === 'SUPPLIER_ARCHIVED' && <p>Reactivate the supplier on the Suppliers screen, or choose another active supplier.</p>}
          </Alert>
        )}

        {formAllowed && (
          <form onSubmit={submitCreateDraft} noValidate>
            <div className="form-grid form-grid-three">
              <div className="field field-span-2">
                <label htmlFor="scan-supplier-override">Supplier overrides</label>
                <select id="scan-supplier-override" name="scanSupplierOverride" value={supplierOverride} onChange={(event) => setSupplierOverride(event.target.value)} disabled={!canReadSuppliers}>
                  <option value="">Use the supplier read from the scan{supplierFromScan ? ` (${supplierFromScan})` : ''}</option>
                  {suppliers
                    .filter((supplier) => supplier.active)
                    .map((supplier) => (
                      <option key={supplier.id} value={supplier.id}>
                        {supplier.name} ({supplier.code})
                      </option>
                    ))}
                </select>
                <span className="field-hint">Only needed when the scan supplier is missing, archived or ambiguous. Archived suppliers are not selectable.</span>
              </div>
              <Field label="Invoice number" name="draftInvoiceNo" value={draftInvoiceNo} onChange={setDraftInvoiceNo} hint="Prefilled from the scan — correct it if OCR was wrong." />
              <Field label="Invoice date" name="draftInvoiceDate" type="date" value={draftInvoiceDate} onChange={setDraftInvoiceDate} hint="Prefilled from the scan." />
              <div className="field">
                <label htmlFor="scan-payment-mode">Payment mode</label>
                <select id="scan-payment-mode" name="draftPaymentMode" value={draftPaymentMode} onChange={(event) => setDraftPaymentMode(event.target.value as 'credit' | 'cash')}>
                  <option value="credit">Credit (supplier payable)</option>
                  <option value="cash">Cash (needs an open shift)</option>
                </select>
              </div>
              <Field label="Declared bill total (₹)" name="draftDeclaredTotal" value={draftDeclaredTotal} onChange={setDraftDeclaredTotal} inputMode="decimal" hint="Prefilled from the scan. Clear it to let the computed total apply." />
            </div>
            <div className="form-actions">
              <span className="form-actions-spacer" />
              <button type="submit" className="btn btn-primary" disabled={drafting}>
                {drafting ? (
                  <>
                    <Spinner size={17} /> Creating draft…
                  </>
                ) : (
                  <>
                    <Icon name="receiving" size={17} /> Create purchase draft
                  </>
                )}
              </button>
            </div>
          </form>
        )}

        {draftResult && (
          <div className="supply-mapping-result">
            <div className="supply-subheading">Row mapping result</div>
            <div className="table-wrap">
              <table className="data-table">
                <caption className="supply-sr-only">Supplier product mapping outcome for each parsed row</caption>
                <thead>
                  <tr>
                    <th scope="col">Row</th>
                    <th scope="col">Product text</th>
                    <th scope="col">Outcome</th>
                    <th scope="col">Matched product / unit</th>
                    <th scope="col">Matched by</th>
                  </tr>
                </thead>
                <tbody>
                  {draftResult.mapping.rows.map((row) => (
                    <tr key={row.rowNo}>
                      <td>{row.rowNo}</td>
                      <td>
                        <strong>{row.productText}</strong>
                      </td>
                      <td>
                        <StatusPill tone={row.outcome === 'matched' ? 'good' : row.outcome === 'ambiguous' ? 'warn' : 'bad'}>{row.outcome}</StatusPill>
                      </td>
                      <td>
                        {row.productId ? <span className="supply-mono">{shortId(row.productId)}</span> : '—'}
                        {row.unitCode && <span className="supply-subline">Unit {row.unitCode}</span>}
                      </td>
                      <td>{row.matchedBy ?? '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {mappingIssuesForRows.length > 0 && (
              <Alert tone="warning" title={`${mappingIssuesForRows.length} row mapping issue${mappingIssuesForRows.length === 1 ? '' : 's'} carried onto the draft`}>
                <ul className="supply-issue-list">
                  {mappingIssuesForRows.map((issue, index) => (
                    <li key={`${issue.code}-${index}`}>
                      <span className="supply-issue-code supply-issue-code-warn">{issue.code}</span>
                      {typeof issue.rowNo === 'number' && <span className="supply-issue-line">Row {issue.rowNo}</span>}
                      <span>{issue.message}</span>
                    </li>
                  ))}
                </ul>
                <p>The draft was still created; the flagged lines block posting until their product mapping is resolved.</p>
              </Alert>
            )}
          </div>
        )}
      </section>
    )
  }

  const renderAttachmentPanel = () => {
    if (!scan) return null
    return (
      <section className="panel" aria-label="Source attachment and privacy">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">PUR-11 · private scan package</span>
            <h3>Original page &amp; privacy</h3>
            <p className="panel-sub">
              The original image is stored encrypted on this PC and is not rendered on this screen. The scan list and detail API return only attachment metadata and parsed OCR evidence — never raw image bytes or base64.
            </p>
          </div>
          <StatusPill tone="info">Private attachment</StatusPill>
        </div>
        <dl className="supply-facts">
          <div>
            <dt>Source channel</dt>
            <dd>{channelLabel(scan.sourceChannel)}</dd>
          </div>
          <div>
            <dt>Original file</dt>
            <dd>{attachment?.original_name ?? '—'}</dd>
          </div>
          <div>
            <dt>MIME type</dt>
            <dd>{attachment?.mime ?? scan.payloadMeta?.mime ?? '—'}</dd>
          </div>
          <div>
            <dt>Stored size</dt>
            <dd>{attachment ? `${attachment.size_bytes.toLocaleString('en-IN')} bytes` : scan.payloadMeta ? `${scan.payloadMeta.imageSizeBytes.toLocaleString('en-IN')} bytes` : '—'}</dd>
          </div>
          <div className="supply-fact-wide">
            <dt>SHA-256</dt>
            <dd className="supply-mono supply-sha">{attachment?.sha256 ?? scan.payloadMeta?.imageSha256 ?? '—'}</dd>
          </div>
          <div>
            <dt>Device</dt>
            <dd>{scan.deviceId ? shortId(scan.deviceId) : 'Not recorded (USB / local import)'}</dd>
          </div>
          <div>
            <dt>Parse issues</dt>
            <dd>{scan.issues.length === 0 ? 'None' : `${scan.issues.length} issue(s)`}</dd>
          </div>
        </dl>
        <p className="supply-fineprint">
          Capturing an invoice happens only in the separate Android app. This PC screen receives and reviews the package; it cannot take a photo or simulate a capture. Reviewing parsed rows does not post stock — only posting the purchase draft does.
        </p>
      </section>
    )
  }

  /* ------------------------------------------------------------------ */
  /* Render: devices & pairing                                           */
  /* ------------------------------------------------------------------ */
  const renderDevicesTab = () => {
    if (!canManageDevices) {
      return (
        <section className="panel" aria-label="Devices and pairing">
          <div className="panel-heading">
            <div>
              <span className="eyebrow">PUR-11 · device pairing</span>
              <h3>Devices &amp; pairing</h3>
            </div>
          </div>
          <Alert tone="info" title="Device pairing requires device.manage">
            Your role can review scan packages but cannot list paired devices, generate pairing codes or revoke a device. Those actions require <code>device.manage</code> (owner or stock clerk).
          </Alert>
        </section>
      )
    }
    const activeDevices = devices.filter((device) => device.active)
    const recommendedAddress = pairingInfo?.recommended ? `${pairingInfo.recommended.address}:${pairingInfo.recommended.port}` : null
    const fallbackPort = pairingInfo?.bind.port ?? (window.location.port || '80')
    return (
      <>
        {deviceNotice && (
          <Alert tone="success" onDismiss={() => setDeviceNotice('')}>
            {deviceNotice}
          </Alert>
        )}
        {pairingError && (
          <Alert tone="error" title="Pairing code could not be generated" onDismiss={() => setPairingError('')}>
            {pairingError}
          </Alert>
        )}
        <div className="supply-two-col">
          <section className="panel supply-pair-panel" aria-label="Pair an Android device">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">PUR-10 · short-lived pairing</span>
                <h3>Pair a shop Android phone</h3>
              </div>
              <StatusPill tone="info">Separate offline app</StatusPill>
            </div>
            <p className="panel-sub supply-pair-copy">
              The <strong>Pharmacy Invoice Scanner</strong> Android app captures a supplier bill, runs on-device OCR and queues the package offline. Pairing lets that phone upload to this PC over local Wi-Fi; without Wi-Fi, save the phone’s invoice file and <strong>Import file</strong> on this screen under Scan packages. This screen never captures a photo or simulates a scan.
            </p>
            {!challenge ? (
              <div className="supply-pair-action">
                <button type="button" className="btn btn-primary" onClick={() => void generatePairing()} disabled={pairingBusy}>
                  {pairingBusy ? (
                    <>
                      <Spinner size={17} /> Generating code…
                    </>
                  ) : (
                    <>
                      <Icon name="plus" size={17} /> Generate pairing code
                    </>
                  )}
                </button>
                <span className="supply-pair-action-note">One-time 8-character code, valid for 5 minutes. Generate it first, then enter it on the phone using the address below.</span>
              </div>
            ) : (
              <>
                <div className={`supply-pair-code-box ${pairingExpired ? 'supply-pair-code-expired' : ''}`} aria-live="polite">
                  <span className="supply-pair-code-label">One-time pairing code</span>
                  <strong className="supply-pair-code" data-testid="pairing-code" aria-label={`Pairing code ${challenge.code}`}>
                    {challenge.code}
                  </strong>
                  <span className="supply-pair-expiry">
                    {pairingExpired ? (
                      <>Code expired. Generate a new code — this one can no longer be used.</>
                    ) : (
                      <>
                        Valid for <strong>{countdownLabel(pairingSecondsLeft)}</strong> more · expires {formatDateTime(challenge.expiresAt)} · single use
                      </>
                    )}
                  </span>
                </div>
                <div className="supply-pair-actions">
                  <button type="button" className="btn btn-primary" onClick={() => void generatePairing()} disabled={pairingBusy}>
                    {pairingBusy ? <Spinner size={17} /> : <Icon name="refresh" size={17} />} Generate new code
                  </button>
                  <button type="button" className="btn btn-secondary" onClick={() => setDevicesTick((tick) => tick + 1)}>
                    <Icon name="refresh" size={17} /> Refresh devices
                  </button>
                </div>
              </>
            )}

            <div className="supply-address-panel" data-testid="pairing-address-panel" aria-label="This computer’s pairing address">
              <div className="supply-address-head">
                <span className="eyebrow">This computer’s address</span>
                {pairingInfoLoading && !pairingInfo ? (
                  <Spinner size={14} />
                ) : pairingInfo?.recommended ? (
                  <StatusPill tone="good">Ready for a phone on Wi-Fi</StatusPill>
                ) : pairingInfo?.bind.mode === 'loopback' ? (
                  <StatusPill tone="warn">This PC only</StatusPill>
                ) : pairingInfo ? (
                  <StatusPill tone="warn">No LAN address found</StatusPill>
                ) : null}
              </div>
              {pairingInfoError && (
                <p className="supply-address-error">
                  Could not read this computer’s local addresses: {pairingInfoError}. Use this PC’s LAN address and the port <strong>{window.location.port || '80'}</strong>.
                </p>
              )}
              {!pairingInfo && !pairingInfoError && (
                <p className="supply-address-loading">
                  <Spinner size={14} /> Checking this computer’s local network addresses…
                </p>
              )}
              {pairingInfo && (
                <>
                  {pairingInfo.recommended ? (
                    <div className="supply-address-primary">
                      <span className="supply-address-label">Enter this on the phone:</span>
                      <strong className="supply-address-value" data-testid="pairing-primary-address">
                        {pairingInfo.recommended.address}:{pairingInfo.recommended.port}
                      </strong>
                      <span className="supply-address-meta">
                        {pairingInfo.recommended.interface ? `Interface ${pairingInfo.recommended.interface} · ` : ''}
                        {pairingInfo.recommended.url}
                      </span>
                    </div>
                  ) : pairingInfo.bind.mode === 'loopback' ? (
                    <div className="supply-address-primary supply-address-primary-warn">
                      <span className="supply-address-label">This PC only — no phone on Wi-Fi can reach it yet</span>
                      <strong className="supply-address-value" data-testid="pairing-primary-address">
                        127.0.0.1:{pairingInfo.bind.port}
                      </strong>
                      <span className="supply-address-meta">Android emulator: use 10.0.2.2:{pairingInfo.bind.port} instead.</span>
                    </div>
                  ) : null}
                  {pairingInfo.warning && (
                    <div className="supply-address-warning" role="status" data-testid="pairing-address-warning">
                      <Icon name="wifiOff" size={17} />
                      <div>
                        <strong>{pairingInfo.bind.mode === 'loopback' ? 'This PC is listening only on 127.0.0.1' : 'Pairing address needs attention'}</strong>
                        <p>{pairingInfo.warning}</p>
                        {pairingInfo.restartHint && <p className="supply-address-restart">{pairingInfo.restartHint}</p>}
                      </div>
                    </div>
                  )}
                  {pairingInfo.addresses.filter((item) => item.kind === 'lan' && !item.recommended).length > 0 && (
                    <div className="supply-address-list">
                      <span className="supply-address-list-label">
                        {pairingInfo.bind.mode === 'loopback'
                          ? 'Detected on this PC — not reachable from a phone until the server is restarted on the LAN'
                          : 'Other addresses detected on this PC'}
                      </span>
                      <ul>
                        {pairingInfo.addresses
                          .filter((item) => item.kind === 'lan' && !item.recommended)
                          .map((item) => (
                            <li key={item.address} className={item.reachableForPhone ? '' : 'supply-address-unreachable'}>
                              <code>
                                {item.address}:{item.port}
                              </code>
                              <span>
                                {item.interface ?? 'adapter'}
                                {item.virtual ? ' · virtual/VPN adapter' : ''} · {item.reachableForPhone ? 'reachable from the phone' : `not reachable while bound to ${pairingInfo.bind.host}`}
                              </span>
                            </li>
                          ))}
                      </ul>
                    </div>
                  )}
                  <div className="supply-address-foot">
                    <p className="supply-fineprint">{pairingInfo.phoneAccepts}</p>
                    <button type="button" className="btn btn-ghost btn-xs" onClick={() => setDevicesTick((tick) => tick + 1)} disabled={pairingInfoLoading}>
                      <Icon name="refresh" size={13} /> Refresh address
                    </button>
                  </div>
                </>
              )}
            </div>
            {!challenge ? (
              <ol className="supply-steps">
                  <li>On the Android phone, open the Pharmacy Invoice Scanner app and go to its pairing section.</li>
                  <li>
                    On this PC, choose <strong>Generate pairing code</strong> — a one-time 8-character code appears below for 5 minutes.
                  </li>
                  <li>
                    Type that code into the phone and tap <strong>Pair phone</strong>. The phone sends its own device name (for example “Pharmacy Scanner (model)”) — there is no
                    device name to type here.
                  </li>
                  <li>
                    For the address, enter{' '}
                    {recommendedAddress ? (
                      <>
                        this PC’s address <strong>{recommendedAddress}</strong> (shown above)
                      </>
                    ) : pairingInfo?.bind.mode === 'loopback' ? (
                      <>
                        <strong>10.0.2.2:{fallbackPort}</strong> on the Android emulator — a real phone needs this PC restarted on the LAN first (see above)
                      </>
                    ) : (
                      <>
                        this PC’s LAN address and the port <strong>{fallbackPort}</strong> shown above
                      </>
                    )}
                    , and keep the phone on the same Wi-Fi or hotspot.
                  </li>
                </ol>
            ) : (
              <ol className="supply-steps">
                  <li>
                    On the Android phone, open the Pharmacy Invoice Scanner app and enter this PC’s address and port:{' '}
                    <strong>{recommendedAddress ?? `10.0.2.2:${fallbackPort}`}</strong>
                    {recommendedAddress ? '' : ' (emulator value — a real phone needs the LAN restart above)'}.
                  </li>
                  <li>
                    Type the 8-character code above into the phone and tap <strong>Pair phone</strong>. The phone sends its own device name (for example “Pharmacy Scanner (model)”); there is no
                    device name to type here.
                  </li>
                  <li>Keep the phone on the same Wi-Fi or hotspot. This code expires in {challenge.ttlSeconds / 60} minutes and can be used once.</li>
                  <li>
                    After pairing, tap <strong>Refresh devices</strong>. The phone appears under Paired devices by the name it sent. The code is shown only here and only its hash is stored.
                  </li>
                </ol>
            )}

            <p className="supply-fineprint">No QR image is shown on this screen — the Android app pairs by entering the code and this PC’s address. Pairing codes, device tokens and the QR payload are managed by the local server; the phone never receives a browser session.</p>
          </section>

          <section className="panel" aria-label="Paired devices">
            <div className="panel-heading">
              <div>
                <span className="eyebrow">PUR-11 · paired devices</span>
                <h3>Paired devices</h3>
              </div>
              <span className="panel-count">{activeDevices.length} active</span>
            </div>
            <div className="supply-device-toolbar">
              <span className="supply-fineprint">A device stays paired until revoked here. Revoking blocks further uploads; scans already on this PC remain. Device names are sent by the phone app (for example “Pharmacy Scanner (model)”).</span>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDevicesTick((tick) => tick + 1)} disabled={devicesLoading}>
                {devicesLoading ? <Spinner size={15} /> : <Icon name="refresh" size={15} />} Refresh
              </button>
            </div>
            {devicesError && (
              <Alert tone="error" title="Paired devices could not be loaded">
                {devicesError}
              </Alert>
            )}
            {!devicesError && devicesLoading && devices.length === 0 && (
              <div className="supply-inline-loading">
                <Spinner size={20} /> Loading paired devices…
              </div>
            )}
            {!devicesError && !devicesLoading && devices.length === 0 && (
              <div className="supply-empty supply-empty-inline">
                <div>
                  <strong>No devices have been paired yet.</strong>
                  <p>Generate a pairing code, then enter it on the phone and tap Pair phone. The phone appears here by the device name it sends, with its last-seen time.</p>
                </div>
              </div>
            )}
            {!devicesError && devices.length > 0 && (
              <ul className="supply-device-list">
                {devices.map((device) => (
                  <li key={device.id} className={`supply-device ${device.active ? '' : 'supply-device-revoked'}`}>
                    <div className="supply-device-main">
                      <div className="supply-device-title">
                        <strong>{device.name}</strong>
                        <StatusPill tone={device.active ? 'good' : 'neutral'}>{device.active ? 'Active' : 'Revoked'}</StatusPill>
                      </div>
                      <span className="supply-subline">
                        Device {shortId(device.id)} · paired {formatDateTime(device.authorizedAt)} ·{' '}
                        {device.lastSeenAt ? `last upload ${formatDateTime(device.lastSeenAt)}` : 'no uploads yet'}
                        {device.revokedAt ? ` · revoked ${formatDateTime(device.revokedAt)}` : ''}
                      </span>
                    </div>
                    {device.active && revokeTarget !== device.id && (
                      <button type="button" className="btn btn-ghost btn-sm supply-revoke" onClick={() => setRevokeTarget(device.id)}>
                        Revoke
                      </button>
                    )}
                    {device.active && revokeTarget === device.id && (
                      <div className="supply-confirm supply-device-confirm" role="alertdialog" aria-label={`Confirm revoking ${device.name}`}>
                        <p>
                          Revoke <strong>{device.name}</strong>? The phone must pair again with a new code before uploading more scans. Scans already received are kept.
                        </p>
                        <div className="supply-confirm-actions">
                          <button type="button" className="btn btn-secondary btn-xs" onClick={() => setRevokeTarget(null)} disabled={revoking}>
                            Cancel
                          </button>
                          <button type="button" className="btn btn-danger btn-xs" onClick={() => void revokeDevice(device.id)} disabled={revoking}>
                            {revoking ? <Spinner size={13} /> : null} Confirm revoke
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </>
    )
  }

  return (
    <div className="supply-page">
      <PageHeader
        eyebrow="PUR-10 – PUR-12"
        title="Android invoice scanner"
        description="Pair a shop Android phone, import its USB invoice file when there is no Wi-Fi, review offline OCR scan packages on this PC, and turn a parsed invoice into a validated purchase draft."
      />

      {tab === 'scans' && !selectedScanId && (
        <Alert tone="info" title="Capture happens in the separate Android app">
          This page lists and reviews scan packages already received by this PC. It does not use the PC camera and does not simulate an Android capture; the phone app runs offline OCR and transfers the package to this store's local
          server.
        </Alert>
      )}

      <div className="supply-tabs" role="tablist" aria-label="Scanner sections">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'scans'}
          className={`supply-tab ${tab === 'scans' ? 'supply-tab-active' : ''}`}
          onClick={() => {
            setTab('scans')
            setSelectedScanId(null)
            setImportError(null)
            setImportNotice(null)
          }}
        >
          <Icon name="scanner" size={16} /> Scan packages
          <span className="supply-tab-count">{scanTotal}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'devices'}
          className={`supply-tab ${tab === 'devices' ? 'supply-tab-active' : ''}`}
          onClick={() => {
            setTab('devices')
            setSelectedScanId(null)
            setImportError(null)
            setImportNotice(null)
          }}
        >
          <Icon name="shield" size={16} /> Devices &amp; pairing
          {canManageDevices && <span className="supply-tab-count">{devices.filter((device) => device.active).length} active</span>}
        </button>
      </div>

      {importNotice && (
        <Alert tone={importNotice.tone} title={importNotice.title} onDismiss={() => setImportNotice(null)}>
          {importNotice.message}
        </Alert>
      )}
      {importError && (
        <Alert tone="error" title="Scan file could not be imported" onDismiss={() => setImportError(null)}>
          <span className="supply-issue-code">{importError.code}</span> {importError.message}
        </Alert>
      )}
      {tab === 'devices' ? renderDevicesTab() : selectedScanId ? renderScanDetail() : renderScanList()}
    </div>
  )
}
