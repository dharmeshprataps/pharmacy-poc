import { useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, errorMessage, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, StatusPill } from '../components/Ui'
import { ErrorPanel, LoadingPanel, OpTabs, OpsEmpty, ReadOnlyNote, SearchForm, SelectField, useApi } from '../components/Ops'

interface LabelTemplate {
  id: string
  name: string
  kind: 'sku' | 'lot'
  symbology: 'qr' | 'code39'
  widthMm: number
  heightMm: number
  description: string
}

interface TemplatesResponse {
  templates: LabelTemplate[]
  sheets: Array<{ id: 'single' | 'a4'; label: string; description: string }>
  limits: { maxItems: number; maxCopies: number; maxTotalLabels: number }
}

interface ProductRow {
  id: string
  skuCode: string
  name: string
  strength: string | null
  dosageForm: string | null
  packLabel: string
  defaultRack: string | null
  barcode: string | null
  status: string
}

interface ProductListResponse {
  items: ProductRow[]
  total: number
}

interface LotRow {
  id: string
  batchNo: string
  expiryDate: string
  expiryPrecision: string
  mrpPaise: number
  rackDisplay: string
  saleableBase: number
  totalBase: number
  product: { id: string; skuCode: string; name: string; strength: string | null; packLabel: string }
}

interface LotListResponse {
  items: LotRow[]
  total: number
}

interface LabelSelectionSummary {
  templateId: string
  templateName: string
  kind: 'sku' | 'lot'
  symbology: 'qr' | 'code39'
  sheet: 'single' | 'a4'
  itemCount: number
  labelCount: number
  layout: { columns: number; rows: number; labelsPerPage: number; pageCount: number; pageWidthMm: number; pageHeightMm: number }
  items: Array<{ kind: 'sku' | 'lot'; productId: string; lotId: string | null; copies: number; skuCode: string; productName: string; batchNo: string | null; expiryDate: string | null; mrpPaise: number | null; rack: string }>
}

interface LabelWarning {
  code: string
  message: string
}

interface PreviewResponse {
  html: string
  summary: LabelSelectionSummary
  warnings: LabelWarning[]
}

interface PrintResponse extends PreviewResponse {
  jobId: string
  reprint: boolean
  reprintOf: string | null
}

interface HistoryItem {
  jobId: string
  templateId: string
  templateName: string
  kind: 'sku' | 'lot' | null
  symbology: 'qr' | 'code39' | null
  sheet: 'single' | 'a4'
  labelCount: number
  itemCount: number
  items: Array<{ kind: 'sku' | 'lot'; productId: string; lotId: string | null; copies: number; skuCode?: string; productName?: string; batchNo?: string | null; expiryDate?: string | null; rack?: string }>
  reprint: boolean
  reprintOf: string | null
  reason: string | null
  actorName: string | null
  createdAt: string
}

interface LabelResolvedLot {
  id: string
  batchNo: string
  expiryDate: string
  expiryPrecision: string
  mrpPaise: number
  rackDisplay: string
  saleableBase: number
  totalBase: number
  expired: boolean
  recallActive: boolean
}

interface ResolveResponse {
  ok: true
  level: 'sku' | 'lot'
  code: { raw: string; format: 'qr-canonical' | 'code39-token' }
  requiresLotConfirmation: boolean
  physicalPackVerificationRequired: boolean
  product: { id: string; skuCode: string; name: string; strength: string | null; dosageForm: string | null; packLabel: string; baseUnitLabel: string; rack: string; manufacturerBarcodeRetained: boolean }
  lot: LabelResolvedLot | null
  candidateLots: LabelResolvedLot[]
  warnings: LabelWarning[]
  message: string
}

function tempTime(iso: string): string {
  return new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
}

function money(paise: number | null | undefined): string {
  const value = Number(paise ?? 0)
  return `₹${Math.floor(Math.abs(value) / 100).toLocaleString('en-IN')}.${String(Math.abs(value) % 100).padStart(2, '0')}`
}

function expiryText(expiryDate: string, precision?: string | null): string {
  return precision === 'month' ? expiryDate.slice(0, 7) : expiryDate
}

const KIND_LABEL: Record<string, string> = { lot: 'Lot / batch label', sku: 'SKU shelf label' }
const SYMBOLOGY_LABEL: Record<string, string> = { qr: 'QR', code39: 'Code 39' }
const SHEET_LABEL: Record<string, string> = { single: 'Single labels / roll', a4: 'A4 sheet grid' }
const EVENT_LABEL: Record<string, string> = { lot: 'Lot label', sku: 'SKU label' }

export default function LabelsPage({ user }: { user: User }) {
  const canPrint = user.permissions.includes('inventory.label.print')
  const templatesApi = useApi<TemplatesResponse>('/labels/templates')
  const [kind, setKind] = useState<'lot' | 'sku'>('lot')
  const [templateId, setTemplateId] = useState('lot-qr-50x35')
  const [sheet, setSheet] = useState<'single' | 'a4'>('a4')
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [copies, setCopies] = useState<Record<string, number>>({})

  const [preview, setPreview] = useState<PreviewResponse | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [printBusy, setPrintBusy] = useState(false)
  const [printError, setPrintError] = useState('')
  const [notice, setNotice] = useState('')
  const [printDoc, setPrintDoc] = useState('')
  const [lastJob, setLastJob] = useState<{ jobId: string; reprint: boolean; labelCount: number } | null>(null)
  const [reprintOf, setReprintOf] = useState<string | null>(null)
  const [reprintReason, setReprintReason] = useState('')
  const [historyTick, setHistoryTick] = useState(0)
  const pendingPrintRef = useRef(false)
  const printFrameRef = useRef<HTMLIFrameElement>(null)

  const [scanCode, setScanCode] = useState('')
  const [scanResult, setScanResult] = useState<ResolveResponse | null>(null)
  const [scanError, setScanError] = useState('')
  const [scanBusy, setScanBusy] = useState(false)
  const [scanNotice, setScanNotice] = useState('')

  const productsPath = kind === 'sku' ? `/products?status=active&limit=100${search ? `&q=${encodeURIComponent(search)}` : ''}` : null
  const lotsPath = kind === 'lot' ? `/inventory/lots?limit=100&includeZero=true${search ? `&q=${encodeURIComponent(search)}` : ''}` : null
  const products = useApi<ProductListResponse>(productsPath)
  const lots = useApi<LotListResponse>(lotsPath)
  const history = useApi<{ items: HistoryItem[]; total: number }>(`/labels/history?limit=12&t=${historyTick}`)

  const templates = templatesApi.data?.templates ?? []
  const kindTemplates = useMemo(() => templates.filter((template) => template.kind === kind), [templates, kind])
  const currentTemplate = templates.find((template) => template.id === templateId) ?? null
  const productItems = products.data?.items ?? []
  const lotItems = lots.data?.items ?? []

  // Selection is keyed by canonical productId (SKU labels) or lotId (lot labels).
  const items = useMemo(() => {
    if (kind === 'lot') {
      return Object.entries(copies).filter(([, n]) => n > 0).map(([lotId, n]) => ({ kind: 'lot' as const, lotId, copies: n }))
    }
    return Object.entries(copies).filter(([, n]) => n > 0).map(([productId, n]) => ({ kind: 'sku' as const, productId, copies: n }))
  }, [copies, kind])
  const selectedCount = items.length
  const labelCount = items.reduce((sum, item) => sum + item.copies, 0)
  const maxCopies = templatesApi.data?.limits.maxCopies ?? 50
  const maxTotal = templatesApi.data?.limits.maxTotalLabels ?? 300
  const sheetLabel = templatesApi.data?.sheets.find((s) => s.id === sheet)?.label ?? SHEET_LABEL[sheet]
  const sym = currentTemplate?.symbology ?? 'qr'

  function clearPreview() {
    setPreview(null)
    setPreviewError('')
    setPrintError('')
  }

  function clearTransient() {
    clearPreview()
    setNotice('')
    if (reprintOf) {
      setReprintOf(null)
      setReprintReason('')
    }
  }

  function switchKind(next: 'lot' | 'sku') {
    if (next === kind) return
    setKind(next)
    const first = templates.find((template) => template.kind === next)
    setTemplateId(first?.id ?? (next === 'lot' ? 'lot-qr-50x35' : 'sku-qr-50x25'))
    setCopies({})
    setSearch('')
    setSearchInput('')
    setReprintOf(null)
    setReprintReason('')
    setScanNotice('')
    clearTransient()
  }

  function changeTemplate(nextId: string) {
    // Same-kind template/sheet changes keep the selection; only reprint mode resets.
    setTemplateId(nextId)
    setReprintOf(null)
    setReprintReason('')
    clearTransient()
  }

  function changeSheet(next: 'single' | 'a4') {
    setSheet(next)
    setReprintOf(null)
    setReprintReason('')
    clearTransient()
  }

  function toggleSelect(id: string) {
    setRePrintIfNeeded()
    setCopies((prev) => {
      const next = { ...prev }
      if (next[id] && next[id] > 0) delete next[id]
      else next[id] = 1
      return next
    })
    clearTransient()
  }

  function setItemCopies(id: string, raw: string) {
    const value = Number(raw)
    setRePrintIfNeeded()
    setCopies((prev) => {
      const next = { ...prev }
      if (!Number.isFinite(value) || value <= 0) delete next[id]
      else next[id] = Math.min(Math.trunc(value), maxCopies)
      return next
    })
    clearTransient()
  }

  function setRePrintIfNeeded() {
    if (reprintOf) {
      setReprintOf(null)
      setReprintReason('')
    }
  }

  function applySearch() {
    setSearch(searchInput.trim())
    clearTransient()
  }

  async function runPreview() {
    if (items.length === 0) {
      setPreviewError('Select at least one product or lot, then enter copies before previewing.')
      return
    }
    setPreviewBusy(true)
    setPreviewError('')
    setNotice('')
    try {
      const res = await api<PreviewResponse>('/labels/preview', { method: 'POST', body: { templateId, sheet, items } })
      setPreview(res)
    } catch (error) {
      setPreview(null)
      setPreviewError(errorMessage(error))
    } finally {
      setPreviewBusy(false)
    }
  }

  async function submitPrint(asReprint: boolean) {
    if (items.length === 0) {
      setPrintError('Select at least one product or lot, then enter copies before printing.')
      return
    }
    if (asReprint && !reprintReason.trim()) {
      setPrintError('Enter a reprint reason before reprinting (reprints are audited separately from the first print).')
      return
    }
    setPrintBusy(true)
    setPrintError('')
    setNotice('')
    try {
      const body: Record<string, unknown> = { templateId, sheet, items }
      if (asReprint) body.reprint = true
      if (asReprint) body.reprintOf = reprintOf
      if (asReprint) body.reason = reprintReason.trim()
      const res = await api<PrintResponse>('/labels/print', { method: 'POST', body })
      setPreview({ html: res.html, summary: res.summary, warnings: res.warnings })
      setLastJob({ jobId: res.jobId, reprint: res.reprint, labelCount: res.summary.labelCount })
      setHistoryTick((n) => n + 1)
      setNotice(
        res.reprint
          ? `Reprint job ${res.jobId.slice(0, 8)}… prepared for ${res.summary.labelCount} label(s). A printer failure or cancelled dialog changes no stock or label records; retry or reprint is safe.`
          : `Print job ${res.jobId.slice(0, 8)}… prepared for ${res.summary.labelCount} label(s). The browser print dialog is opening for the local printer.`,
      )
      if (res.reprint) {
        setReprintOf(null)
        setReprintReason('')
      }
      pendingPrintRef.current = true
      setPrintDoc(res.html)
    } catch (error) {
      setPrintError(errorMessage(error))
    } finally {
      setPrintBusy(false)
    }
  }

  function onPrintFrameLoad() {
    if (!pendingPrintRef.current) return
    pendingPrintRef.current = false
    const win = printFrameRef.current?.contentWindow
    if (!win) {
      setPrintError('The browser print frame was not available. Labels and inventory are unchanged — click Print labels to retry.')
      return
    }
    try {
      win.focus()
      win.print()
    } catch {
      setPrintError('The browser could not open the print dialog. Labels and inventory are unchanged — click Print labels to retry, or use Load for reprint in history.')
    }
  }

  function loadForReprint(job: HistoryItem) {
    if (!canPrint || !job.kind || !job.templateId) return
    const nextKind = job.kind
    setKind(nextKind)
    setTemplateId(job.templateId)
    setSheet(job.sheet)
    const next: Record<string, number> = {}
    for (const item of job.items) {
      const id = item.kind === 'lot' ? item.lotId : item.productId
      if (id) next[id] = item.copies
    }
    setCopies(next)
    setSearch('')
    setSearchInput('')
    setReprintOf(job.jobId)
    setReprintReason('')
    setScanNotice('')
    clearPreview()
    setNotice(`Loaded job ${job.jobId.slice(0, 8)}… into the builder for reprint. Enter a reprint reason, then click “Reprint labels”.`)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  async function submitScan(event: FormEvent) {
    event.preventDefault()
    setScanError('')
    setScanNotice('')
    setScanResult(null)
    if (!scanCode.trim()) {
      setScanError('Scan or type a label code first.')
      return
    }
    setScanBusy(true)
    try {
      const res = await api<ResolveResponse>('/labels/resolve', { method: 'POST', body: { code: scanCode.trim() } })
      setScanResult(res)
      if (res.level === 'lot') setScanNotice('Exact lot resolved. Verify the physical pack batch, expiry and MRP against this label before dispensing.')
      else setScanNotice('Product-level SKU label resolved. No lot was selected — confirm the physical pack and batch/lot before use.')
    } catch (error) {
      setScanError(errorMessage(error))
    } finally {
      setScanBusy(false)
    }
  }

  const tabs = [
    { id: 'lot', label: 'Lot / batch labels', icon: 'inventory' as const, count: lotItems.length || undefined },
    { id: 'sku', label: 'SKU shelf labels', icon: 'catalogue' as const, count: productItems.length || undefined },
  ]

  const previewStale = preview && labelCount === 0

  return (
    <div className="ops-page labels-page">
      <PageHeader
        eyebrow="INV-07 · Local label printing"
        title="Labels & barcodes"
        description="Generate internal SKU and batch/lot labels with QR or Code 39 codes, preview the physical sheet, print or reprint locally, and resolve a scanned label back to the correct product or exact lot. No external label service is used."
        actions={<StatusPill tone={canPrint ? 'good' : 'neutral'}>{canPrint ? 'Local print + reprint' : 'Read-only · preview + scan'}</StatusPill>}
      />

      {notice && <Alert tone="success" title="Label batch prepared" onDismiss={() => setNotice('')}>{notice}</Alert>}
      {printError && <Alert tone="error" title="Label printing failed" onDismiss={() => setPrintError('')}>{printError}</Alert>}
      {!canPrint && <ReadOnlyNote>You can preview label sheets and resolve scanned label codes. Printing and reprinting labels requires the label-print permission (owner, pharmacist or stock clerk).</ReadOnlyNote>}

      <section className="panel ops-panel" data-testid="labels-builder-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Label builder</span>
            <h3>Choose labels, template and sheet</h3>
          </div>
          <span className="panel-count">{selectedCount} item(s) · {labelCount} label(s) selected</span>
        </div>
        <p className="panel-sub">Internal label identities are separate from manufacturer barcodes: QR labels carry a canonical <strong>pharmapoc://label/v1/…</strong> payload; Code 39 labels carry a deterministic <strong>PSKU-</strong>/<strong>PLOT-</strong> token. <strong>products.barcode is never overwritten or encoded.</strong> A SKU label is product-level only and never selects a batch; a lot label resolves one exact batch/lot.</p>

        <OpTabs tabs={tabs} active={kind} onChange={(id) => switchKind(id === 'sku' ? 'sku' : 'lot')} label="Label kind" panelId="labels-panel" />
        <div id="labels-panel" role="tabpanel" aria-labelledby={`labels-panel-tab-${kind}`}>
          <div className="label-controls">
            <SelectField
              label="Label template & size"
              name="labelTemplate"
              value={templateId}
              onChange={changeTemplate}
              options={kindTemplates.map((template) => ({ value: template.id, label: `${template.name} · ${template.symbology === 'qr' ? 'QR' : 'Code 39'}` }))}
              hint={currentTemplate?.description}
            />
            <SelectField
              label="Sheet"
              name="labelSheet"
              value={sheet}
              onChange={(value) => changeSheet(value === 'single' ? 'single' : 'a4')}
              options={[
                { value: 'single', label: 'Single labels / roll (one per page)' },
                { value: 'a4', label: 'A4 sheet grid (repeated labels)' },
              ]}
              hint={sheet === 'a4' ? 'A4 layout fit: columns and pages are recalculated for the chosen template.' : 'Each label prints on its own page at the template size (roll or label printer).'}
            />
            <div className="label-template-summary">
              <span className="eyebrow">Selected template</span>
              <strong>{currentTemplate?.name ?? '—'}</strong>
              <div className="cell-muted">{currentTemplate ? `${currentTemplate.widthMm} × ${currentTemplate.heightMm} mm · ${SYMBOLOGY_LABEL[currentTemplate.symbology]} · ${KIND_LABEL[currentTemplate.kind]}` : 'Loading templates…'}</div>
            </div>
          </div>

          <div className="label-search-row">
            <SearchForm
              label={kind === 'lot' ? 'Search lots by product, batch or SKU' : 'Search products by name or SKU'}
              value={searchInput}
              onChange={setSearchInput}
              onSubmit={applySearch}
              placeholder={kind === 'lot' ? 'e.g. Demo Para or DP500' : 'e.g. Demo Para 500'}
              submitLabel="Search"
              onClear={() => { setSearchInput(''); setSearch(''); clearTransient() }}
            />
            <span className="cell-muted">Showing {kind === 'lot' ? lotItems.length : productItems.length} of {kind === 'lot' ? (lots.data?.total ?? 0) : (products.data?.total ?? 0)} {kind === 'lot' ? 'lot(s)' : 'product(s)'}</span>
          </div>

          {kind === 'lot' && lots.error && !lots.data && <ErrorPanel message={lots.error} onRetry={lots.reload} />}
          {kind === 'sku' && products.error && !products.data && <ErrorPanel message={products.error} onRetry={products.reload} />}
          {(kind === 'lot' ? lots.loading : products.loading) && !(kind === 'lot' ? lots.data : products.data) && <LoadingPanel label="Loading label candidates…" />}

          {kind === 'lot' && lots.data && lotItems.length === 0 && (
            <OpsEmpty icon="inventory" title="No lots match this search">Clear the search to see all lots. Lot labels can be printed for any recorded batch, including zero-saleable lots (warnings are shown in preview).</OpsEmpty>
          )}
          {kind === 'sku' && products.data && productItems.length === 0 && (
            <OpsEmpty icon="catalogue" title="No products match this search">Clear the search to see active products. Archived products cannot receive new SKU shelf labels.</OpsEmpty>
          )}

          {kind === 'lot' && lotItems.length > 0 && (
            <div className="table-wrap">
              <table className="data-table" data-testid="label-lot-table">
                <thead>
                  <tr>
                    <th>Select</th>
                    <th>Medicine / batch</th>
                    <th>Expiry</th>
                    <th>MRP</th>
                    <th>Rack</th>
                    <th>Saleable / total</th>
                    <th>Copies</th>
                  </tr>
                </thead>
                <tbody>
                  {lotItems.map((lot) => {
                    const selected = (copies[lot.id] ?? 0) > 0
                    return (
                      <tr key={lot.id} data-testid="label-lot-row" data-lot-id={lot.id} className={selected ? 'label-row-selected' : ''}>
                        <td>
                          <input type="checkbox" checked={selected} onChange={() => toggleSelect(lot.id)} aria-label={`Select lot ${lot.batchNo} of ${lot.product.name}`} data-testid={`select-lot-${lot.batchNo}`} />
                        </td>
                        <td><strong>{lot.product.name}</strong><div className="cell-muted">{lot.product.skuCode} · batch {lot.batchNo}</div></td>
                        <td>{expiryText(lot.expiryDate, lot.expiryPrecision)}</td>
                        <td>{money(lot.mrpPaise)}</td>
                        <td>{lot.rackDisplay}</td>
                        <td>{lot.saleableBase} / {lot.totalBase}</td>
                        <td>
                          <input
                            type="number"
                            min={1}
                            max={maxCopies}
                            value={selected ? copies[lot.id] : ''}
                            onChange={(event) => setItemCopies(lot.id, event.target.value)}
                            disabled={!selected}
                            aria-label={`Copies for lot ${lot.batchNo}`}
                            data-testid={`copies-lot-${lot.batchNo}`}
                            className="label-copies-input"
                          />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {kind === 'sku' && productItems.length > 0 && (
            <div className="table-wrap">
              <table className="data-table" data-testid="label-product-table">
                <thead>
                  <tr>
                    <th>Select</th>
                    <th>Medicine</th>
                    <th>SKU</th>
                    <th>Pack</th>
                    <th>Rack</th>
                    <th>Manufacturer barcode (unchanged)</th>
                    <th>Copies</th>
                  </tr>
                </thead>
                <tbody>
                  {productItems.map((product) => {
                    const selected = (copies[product.id] ?? 0) > 0
                    return (
                      <tr key={product.id} data-testid="label-product-row" data-product-id={product.id} className={selected ? 'label-row-selected' : ''}>
                        <td>
                          <input type="checkbox" checked={selected} onChange={() => toggleSelect(product.id)} aria-label={`Select product ${product.name}`} data-testid={`select-product-${product.skuCode}`} />
                        </td>
                        <td><strong>{product.name}</strong><div className="cell-muted">{[product.strength, product.dosageForm].filter(Boolean).join(' · ') || '—'}</div></td>
                        <td>{product.skuCode}</td>
                        <td>{product.packLabel}</td>
                        <td>{product.defaultRack ?? 'Unassigned'}</td>
                        <td>{product.barcode ? <span className="cell-muted">{product.barcode}</span> : <span className="cell-muted">Not set</span>}</td>
                        <td>
                          <input
                            type="number"
                            min={1}
                            max={maxCopies}
                            value={selected ? copies[product.id] : ''}
                            onChange={(event) => setItemCopies(product.id, event.target.value)}
                            disabled={!selected}
                            aria-label={`Copies for product ${product.name}`}
                            data-testid={`copies-product-${product.skuCode}`}
                            className="label-copies-input"
                          />
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {selectedCount > 0 && (
            <div className="label-selection-bar">
              <div>
                <strong>{selectedCount}</strong> selected {kind === 'lot' ? 'lot(s)' : 'product(s)'} → <strong>{labelCount}</strong> label(s) · {SHEET_LABEL[sheet]}
                {labelCount > maxTotal && <span className="cell-muted"> · exceeds the {maxTotal}-label batch limit</span>}
              </div>
              <div className="label-selection-actions">
                <button type="button" className="btn btn-secondary" onClick={runPreview} disabled={previewBusy || labelCount > maxTotal} data-testid="preview-labels">
                  {previewBusy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="eye" size={16} />}
                  {previewBusy ? 'Building preview…' : 'Preview labels'}
                </button>
                {canPrint && reprintOf && (
                  <button type="button" className="btn btn-ghost" onClick={() => { setReprintOf(null); setReprintReason(''); setNotice('') }} disabled={printBusy}>
                    Cancel reprint
                  </button>
                )}
                {canPrint && (
                  <button type="button" className="btn btn-primary" onClick={() => submitPrint(Boolean(reprintOf))} disabled={printBusy || labelCount > maxTotal} data-testid="print-labels">
                    {printBusy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="upload" size={16} />}
                    {printBusy ? 'Preparing labels…' : reprintOf ? 'Reprint labels' : 'Print labels'}
                  </button>
                )}
              </div>
            </div>
          )}

          {canPrint && reprintOf && (
            <div className="label-reprint-panel" data-testid="reprint-panel">
              <div>
                <span className="eyebrow">Reprint mode</span>
                <div>Reprinting job <strong>{reprintOf.slice(0, 12)}…</strong> with the same template, sheet, items and copies. A reason is required and the reprint is audited separately from the original print.</div>
              </div>
              <Field label="Reprint reason" name="labelReprintReason" value={reprintReason} onChange={setReprintReason} placeholder="e.g. Printer jam / damaged label roll" required />
            </div>
          )}

          {previewError && <Alert tone="error" title="Preview was not generated">{previewError}</Alert>}
          {!canPrint && selectedCount > 0 && (
            <p className="cell-muted label-readonly-hint">Preview is available; printing requires the label-print permission (owner, pharmacist or stock clerk).</p>
          )}
        </div>
      </section>

      <section className="panel ops-panel" data-testid="labels-preview-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Sheet preview</span>
            <h3>Physical layout &amp; print proof</h3>
          </div>
          {preview && (
            <span className="panel-count" data-testid="preview-summary">
              {preview.summary.labelCount} label(s) · {preview.summary.layout.pageCount} page(s) · {preview.summary.layout.columns}×{preview.summary.layout.rows} per {preview.summary.sheet === 'a4' ? 'A4 sheet' : 'page'}
            </span>
          )}
        </div>
        <p className="panel-sub">The preview is rendered by the same local service as the print job, at the template’s physical millimetre size ({currentTemplate ? `${currentTemplate.widthMm} × ${currentTemplate.heightMm} mm` : '—'}; {sheetLabel.toLowerCase()}). It contains inline QR/Code 39 SVG only — no image or label service, no network request.</p>
        {preview?.warnings && preview.warnings.length > 0 && (
          <Alert tone="warning" title="Label warnings">
            <ul className="label-warning-list">{preview.warnings.map((w) => <li key={`${w.code}-${w.message}`}>{w.message}</li>)}</ul>
          </Alert>
        )}
        {preview ? (
          <>
            <div className="label-preview-meta">
              <StatusPill tone="info">{preview.summary.templateName}</StatusPill>
              <span className="cell-muted">Include: {preview.summary.kind === 'lot' ? 'SKU, batch, expiry, MRP, rack, internal label ID' : 'product name, pack, SKU, rack, internal label ID'}</span>
              {lastJob && <span className="cell-muted" data-testid="last-job">Last job {lastJob.jobId.slice(0, 8)}…{lastJob.reprint ? ' · reprint' : ''}</span>}
            </div>
            <iframe title="Label preview" className="label-preview-frame" data-testid="label-preview-frame" srcDoc={preview.html} />
          </>
        ) : (
          <OpsEmpty icon="eye" title="No label preview yet">
            Select products or lots above, choose a template and sheet, then click <strong>Preview labels</strong>. Printing is only available after the preview matches what you expect.
          </OpsEmpty>
        )}
        {previewStale && <p className="cell-muted">The current selection is empty; preview may be stale.</p>}
        <p className="cell-muted label-limit-note">Physical limits: labels print through the browser’s print dialog to a local/network printer. A physical label-printer, roll calibration and barcode-scanner read-back were not available here; printed dimensions and scan reliability need validation on the target hardware. A cancelled/failed print dialog cannot be detected by the browser — inventory/label records are unchanged and the batch can be retried or reprinted from history.</p>
      </section>

      <section className="panel ops-panel" data-testid="labels-scan-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Scan resolution</span>
            <h3>Resolve a scanned or typed label code</h3>
          </div>
          <StatusPill tone="neutral">Exact lot or product-level only</StatusPill>
        </div>
        <p className="panel-sub">Paste or scan the code printed on a label (QR payload <strong>pharmapoc://label/v1/…</strong> or Code 39 token <strong>PSKU-</strong>/<strong>PLOT-</strong>). Unknown, malformed, tampered or manufacturer-barcode input is rejected safely with no product substitution. A SKU label resolves the product only and lists candidate lots — it never auto-selects a lot; a lot label resolves that exact batch/lot and still requires checking the physical pack.</p>
        {scanError && <Alert tone="error" title="Label was not resolved" onDismiss={() => setScanError('')}>{scanError}</Alert>}
        {scanNotice && (
          <Alert tone={scanResult?.level === 'lot' ? 'success' : 'info'} title={scanResult?.level === 'lot' ? 'Exact lot resolved' : 'Product-level label'}>
            {scanNotice}
          </Alert>
        )}
        <form className="label-scan-form" onSubmit={submitScan} noValidate>
          <Field
            label="Label code"
            name="labelScanCode"
            value={scanCode}
            onChange={setScanCode}
            placeholder="Scan or paste QR payload / PSKU-… / PLOT-…"
            required
            hint="A scanner that types or pastes into this field works; hardware scanner validation is pending."
          />
          <div className="label-scan-actions">
            <button type="submit" className="btn btn-primary" disabled={scanBusy} data-testid="resolve-label">
              {scanBusy ? <span className="btn-spinner" aria-hidden="true" /> : <Icon name="search" size={16} />}
              {scanBusy ? 'Resolving…' : 'Resolve label'}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => { setScanCode(''); setScanResult(null); setScanError(''); setScanNotice('') }} disabled={scanBusy}>
              Clear
            </button>
          </div>
        </form>

        {scanResult && (
          <div className="label-scan-result" data-testid="label-scan-result" data-scan-level={scanResult.level}>
            <div className="label-scan-head">
              <div>
                <span className="eyebrow">{scanResult.level === 'lot' ? 'Specific lot resolved' : 'SKU label · product-level only'}</span>
                <h4>{scanResult.product.name}</h4>
                <div className="cell-muted">{scanResult.product.skuCode} · {scanResult.product.packLabel}{scanResult.product.strength ? ` · ${scanResult.product.strength}` : ''}</div>
              </div>
              <StatusPill tone={scanResult.level === 'lot' ? 'good' : 'warn'}>{scanResult.level === 'lot' ? 'Exact lot' : 'Confirm physical pack / lot'}</StatusPill>
            </div>
            <p className="label-scan-message">{scanResult.message}</p>
            {scanResult.warnings.length > 0 && (
              <Alert tone="warning" title="Lot warnings">
                <ul className="label-warning-list">{scanResult.warnings.map((w) => <li key={`${w.code}-${w.message}`}>{w.message}</li>)}</ul>
              </Alert>
            )}

            {scanResult.level === 'lot' && scanResult.lot ? (
              <div className="label-scan-grid" data-testid="label-scan-lot-details">
                <div><span className="cell-muted">Batch</span><strong>{scanResult.lot.batchNo}</strong></div>
                <div><span className="cell-muted">Expiry</span><strong>{expiryText(scanResult.lot.expiryDate, scanResult.lot.expiryPrecision)}</strong></div>
                <div><span className="cell-muted">MRP</span><strong>{money(scanResult.lot.mrpPaise)}</strong></div>
                <div><span className="cell-muted">Rack</span><strong>{scanResult.lot.rackDisplay}</strong></div>
                <div><span className="cell-muted">Saleable</span><strong>{scanResult.lot.saleableBase} / {scanResult.lot.totalBase}</strong></div>
                <div><span className="cell-muted">Internal lot id</span><strong className="label-mono">{scanResult.lot.id.slice(0, 8)}…</strong></div>
              </div>
            ) : (
              <>
                <ReadOnlyNote>This is a <strong>product-level SKU label</strong>. It does not identify a batch: confirm the physical pack and choose/scan a lot label before dispensing. Candidate lots for this product are listed below (FEFO order); none is selected automatically.</ReadOnlyNote>
                <div className="table-wrap">
                  <table className="data-table" data-testid="label-scan-candidate-lots">
                    <thead>
                      <tr><th>Batch</th><th>Expiry</th><th>MRP</th><th>Rack</th><th>Saleable / total</th><th>Status</th></tr>
                    </thead>
                    <tbody>
                      {scanResult.candidateLots.map((lot) => (
                        <tr key={lot.id}>
                          <td><strong>{lot.batchNo}</strong></td>
                          <td>{expiryText(lot.expiryDate, lot.expiryPrecision)}</td>
                          <td>{money(lot.mrpPaise)}</td>
                          <td>{lot.rackDisplay}</td>
                          <td>{lot.saleableBase} / {lot.totalBase}</td>
                          <td>{lot.recallActive ? <StatusPill tone="bad">Recalled</StatusPill> : lot.expired ? <StatusPill tone="warn">Expired</StatusPill> : lot.saleableBase <= 0 ? <StatusPill tone="neutral">Not saleable</StatusPill> : <StatusPill tone="good">Saleable</StatusPill>}</td>
                        </tr>
                      ))}
                      {scanResult.candidateLots.length === 0 && <tr><td colSpan={6} className="cell-muted">No lots recorded for this product.</td></tr>}
                    </tbody>
                  </table>
                </div>
              </>
            )}
            <p className="cell-muted label-scan-foot">Physical pack verification required: compare the printed batch, expiry and MRP (and pack/SKU for product-level labels) with the pack in hand. The server resolves canonical IDs only; it does not inspect the physical pack.</p>
          </div>
        )}
      </section>

      <section className="panel ops-panel" data-testid="labels-history-panel">
        <div className="panel-heading">
          <div>
            <span className="eyebrow">Print history &amp; reprints</span>
            <h3>Audited label batches</h3>
          </div>
          <span className="panel-count">{history.data ? `${history.data.total} job(s)` : 'loading…'}</span>
        </div>
        <p className="panel-sub">Label prints and reprints are audit events (<strong>inventory.label.printed</strong> / <strong>inventory.label.reprinted</strong>) — they never move stock or change the manufacturer barcode. A reprint must use the same template, sheet, items and copies and requires a reason; load a past batch below to reprint it.</p>
        {history.error && !history.data && <ErrorPanel message={history.error} onRetry={history.reload} />}
        {history.loading && !history.data && <LoadingPanel label="Loading label print history…" />}
        {history.data && history.data.items.length === 0 && (
          <OpsEmpty icon="clock" title="No label batches printed yet">Preview a label sheet, then print or reprint it. Each audited job will appear here with its template, label count, actor and reason.</OpsEmpty>
        )}
        {history.data && history.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="data-table" data-testid="label-history-table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>When / actor</th>
                  <th>Template / sheet</th>
                  <th>Labels</th>
                  <th>Selection</th>
                  <th>Type / reason</th>
                  {canPrint && <th>Action</th>}
                </tr>
              </thead>
              <tbody>
                {history.data.items.map((job) => (
                  <tr key={job.jobId} data-testid="label-history-row" data-job-id={job.jobId}>
                    <td><strong className="label-mono">{job.jobId.slice(0, 8)}…</strong></td>
                    <td>{tempTime(job.createdAt)}<div className="cell-muted">{job.actorName ?? 'Unknown user'}</div></td>
                    <td>{job.templateName}<div className="cell-muted">{SHEET_LABEL[job.sheet] ?? job.sheet}</div></td>
                    <td><strong>{job.labelCount}</strong><div className="cell-muted">{job.itemCount} item(s)</div></td>
                    <td>
                      <div className="cell-muted">
                        {(job.items ?? []).map((item, idx) => (
                          <div key={idx}>{item.kind === 'lot' ? `${item.productName ?? item.productId} · ${item.batchNo ?? item.lotId} × ${item.copies}` : `${item.productName ?? item.productId} × ${item.copies}`}</div>
                        ))}
                      </div>
                    </td>
                    <td>
                      {job.reprint ? <StatusPill tone="warn">Reprint</StatusPill> : <StatusPill tone="good">Print</StatusPill>}
                      {job.reprint && job.reprintOf && <div className="cell-muted">of {job.reprintOf.slice(0, 8)}…</div>}
                      {job.reason && <div className="cell-muted">reason: {job.reason}</div>}
                    </td>
                    {canPrint && (
                      <td>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => loadForReprint(job)} data-testid="load-for-reprint">
                          <Icon name="refresh" size={14} /> Load for reprint
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="cell-muted label-limit-note">No migration was added: label jobs live in the append-only audit log. History shows the most recent 12 batches; the API accepts limit up to 50.</p>
      </section>

      <iframe ref={printFrameRef} title="Printable labels" className="label-print-frame" srcDoc={printDoc} onLoad={onPrintFrameLoad} aria-hidden="true" tabIndex={-1} />
    </div>
  )
}
