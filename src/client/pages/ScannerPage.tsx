import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ApiError, api, errorCode, errorMessage, formatBusinessDate, formatDateTime, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { canAccess } from '../routes'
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

export default function ScannerPage({ user, navigate, businessDate }: ScannerPageProps) {
  const canManageDevices = canAccess(user.permissions, ['device.manage'])
  const canManagePurchases = canAccess(user.permissions, ['purchase.manage'])
  const canReadPurchases = canAccess(user.permissions, ['purchase.read'])
  const canReadSuppliers = canAccess(user.permissions, ['supplier.read'])

  const [tab, setTab] = useState<'scans' | 'devices'>('scans')

  // ---- scans list ---------------------------------------------------------
  const [scans, setScans] = useState<ScanSummary[]>([])
  const [scanTotal, setScanTotal] = useState(0)
  const [scansLoading, setScansLoading] = useState(true)
  const [scansError, setScansError] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [channelFilter, setChannelFilter] = useState('')
  const [scansTick, setScansTick] = useState(0)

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
    window.scrollTo({ top: 0, behavior: 'auto' })
  }

  const backToScans = () => {
    setSelectedScanId(null)
    setScanDetail(null)
    setDraftResult(null)
    setDraftNotice('')
    setDraftError(null)
    setReviewCompleted(null)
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
        </div>
      </div>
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
              : 'The Android Invoice Scanner app is a separate offline app: it captures a supplier bill, runs on-device OCR, then uploads the private scan package over local Wi-Fi with a paired device token. This PC screen does not capture or simulate a scan.'}
          </p>
          <div className="supply-empty-actions">
            {activeFilters ? (
              <button type="button" className="btn btn-secondary btn-sm" onClick={clearScanFilters}>
                Clear filters
              </button>
            ) : canManageDevices ? (
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setTab('devices')}>
                <Icon name="scanner" size={15} /> Pair an Android device
              </button>
            ) : null}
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
              The <strong>Pharmacy Invoice Scanner</strong> Android app captures a supplier bill, runs on-device OCR and queues the package offline. Pairing lets that phone upload to this PC over local Wi-Fi. This screen never captures a
              photo or simulates a scan.
            </p>
            {!challenge ? (
              <>
                <ol className="supply-steps">
                  <li>On this PC, generate a one-time 8-character pairing code.</li>
                  <li>On the Android phone, open the scanner app, enter this PC&apos;s LAN address and the code, and a device name.</li>
                  <li>The phone receives a device token once; the code expires after 5 minutes and cannot be reused.</li>
                  <li>Once paired, the phone can upload offline scan packages; each device can be revoked here at any time.</li>
                </ol>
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
              </>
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
                <ol className="supply-steps">
                  <li>On the Android phone, open the Pharmacy Invoice Scanner app and choose <strong>Pair with store</strong>.</li>
                  <li>Enter this PC&apos;s local address and port <strong>{window.location.port || '80'}</strong> (the phone accepts loopback, RFC1918 or link-local addresses only), then the 8-character code above and a device name.</li>
                  <li>Keep the phone on the same local Wi-Fi. The code expires in {challenge.ttlSeconds / 60} minutes and can be used once.</li>
                  <li>When the phone pairs, refresh <strong>Paired devices</strong>. The code is shown only here and only its hash is stored.</li>
                </ol>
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
            <p className="supply-fineprint">No QR image is shown on this screen — the Android app pairs by entering the code and device name. Pairing codes, device tokens and the QR payload are managed by the local server; the phone never receives a browser session.</p>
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
              <span className="supply-fineprint">A device stays paired until revoked here. Revoking blocks further uploads; scans already on this PC remain.</span>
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
                  <p>Generate a pairing code and enter it in the Android scanner app. The paired device will appear here with its last-seen time.</p>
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
        description="Pair a shop Android phone, review offline OCR scan packages on this PC, and turn a parsed invoice into a validated purchase draft."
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
          onClick={() => setTab('devices')}
        >
          <Icon name="shield" size={16} /> Devices &amp; pairing
          {canManageDevices && <span className="supply-tab-count">{devices.filter((device) => device.active).length} active</span>}
        </button>
      </div>

      {tab === 'devices' ? renderDevicesTab() : selectedScanId ? renderScanDetail() : renderScanList()}
    </div>
  )
}
