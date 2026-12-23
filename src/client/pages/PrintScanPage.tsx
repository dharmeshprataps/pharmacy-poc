import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { api, errorMessage, type User } from '../api'
import { Icon } from '../components/Icons'
import { Alert, Field, PageHeader, Spinner, StatusPill } from '../components/Ui'
import { CheckboxField, ErrorPanel, LoadingPanel, OpTabs, OpsEmpty, ReadOnlyNote, SelectField, useApi } from '../components/Ops'
import {
  ALLOWED_PAPERS,
  BUILTIN_TEMPLATES,
  DOCUMENT_REQUIRED_PERMISSIONS,
  PRINT_BROWSER_LIMIT_NOTE,
  PRINT_COLUMNS,
  PRINT_DOCUMENT_TYPES,
  PRINT_OPTIONS,
  PRINT_PAPERS,
  PRINT_STATUS_LABELS,
  defaultOptions,
} from '../../shared/print'
import type { PrintAttemptStatus, PrintDocumentType, PrintPaper } from '../../shared/print'
import { formatMoney } from '../components/Ops'

interface PrintTemplate {
  id: string
  name: string
  documentType: PrintDocumentType
  paper: PrintPaper
  printerName: string | null
  copies: number
  marginTopMm: number
  marginRightMm: number
  marginBottomMm: number
  marginLeftMm: number
  columns: string[]
  options: Record<string, boolean>
  isDefault: boolean
  isBuiltin: boolean
  notes: string | null
  updatedAt: string
  updatedBy: string | null
}

interface PreviewResult {
  html: string
  paper: { key: PrintPaper; label: string; shortLabel: string; widthMm: number; heightMm: number | null; kind: 'thermal' | 'sheet'; note: string }
  copies: number
  template: PrintTemplate
  document: { documentType: PrintDocumentType; documentId: string; documentNo: string; documentDate: string; partyName: string }
}

interface PrintAttempt {
  id: string
  documentType: PrintDocumentType
  documentId: string
  documentNo: string | null
  documentDate: string | null
  templateId: string | null
  templateName: string
  paper: PrintPaper
  paperLabel: string
  copies: number
  action: 'print' | 'reprint'
  attemptNo: number
  status: PrintAttemptStatus
  reprintOf: string | null
  reason: string | null
  note: string | null
  failureReason: string | null
  actorName: string | null
  createdAt: string
  attemptedAt: string | null
  confirmedAt: string | null
  updatedAt: string
}

interface PrintJobResult {
  attempt: PrintAttempt
  html: string
  paper: PreviewResult['paper']
  document: { documentType: PrintDocumentType; documentId: string; documentNo: string; documentDate: string; partyName: string }
  duplicate: boolean
  originalSnapshotMatches: boolean | null
}

interface DocumentOption {
  id: string
  no: string
  date: string
  party: string
  amountPaise: number | null
  status: string | null
  detail: string
}

interface ScanProductHit {
  productId: string
  skuCode: string
  name: string
  strength: string | null
  packLabel: string
  barcode: string | null
  category: string | null
  matchType: string
  totalSaleable: number
}

interface ScanResult {
  kind: 'label' | 'product' | 'ambiguous' | 'unknown'
  code: string
  message: string
  requiresExplicitSelection: boolean
  product?: ScanProductHit
  items?: ScanProductHit[]
  suggestions?: ScanProductHit[]
  label?: Record<string, any>
  recovery?: { kind: 'unknown'; actions: string[]; searchHint: string }
  auditAction: string
}

interface ScanHistoryItem {
  id: string
  action: string
  kind: string
  code: string
  productId: string | null
  productName: string | null
  skuCode: string | null
  detail: string | null
  actorName: string | null
  createdAt: string
}

interface ProductRow {
  id: string
  skuCode: string
  name: string
  strength: string | null
  packLabel: string
  barcode: string | null
}

type TabId = 'print' | 'templates' | 'history' | 'scanner'

function canUseDocumentType(permissions: string[], documentType: PrintDocumentType): boolean {
  if (!permissions.includes('print.use')) return false
  return DOCUMENT_REQUIRED_PERMISSIONS[documentType].every((p) => permissions.includes(p))
}

function statusTone(status: PrintAttemptStatus): 'good' | 'warn' | 'bad' | 'info' | 'neutral' {
  switch (status) {
    case 'confirmed':
      return 'good'
    case 'attempted':
      return 'info'
    case 'failed':
      return 'bad'
    default:
      return 'neutral'
  }
}

function docTypeLabel(documentType: PrintDocumentType): string {
  return PRINT_DOCUMENT_TYPES.find((d) => d.value === documentType)?.shortLabel ?? documentType
}

function timeLabel(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  return date.toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
}

/** Demo/default draft for a new template of the given document type. */
function draftForDocumentType(documentType: PrintDocumentType): DraftTemplate {
  const builtin =
    BUILTIN_TEMPLATES.find((t) => t.documentType === documentType && t.paper === (documentType === 'receipt' ? 'thermal_80' : 'stockist_10x12')) ??
    BUILTIN_TEMPLATES.find((t) => t.documentType === documentType)
  return {
    id: null,
    name: '',
    documentType,
    paper: builtin?.paper ?? ALLOWED_PAPERS[documentType][0],
    printerName: '',
    copies: builtin?.copies ?? 1,
    marginTopMm: builtin?.marginTopMm ?? 4,
    marginRightMm: builtin?.marginRightMm ?? 4,
    marginBottomMm: builtin?.marginBottomMm ?? 4,
    marginLeftMm: builtin?.marginLeftMm ?? 4,
    columns: builtin?.columns ?? [],
    options: defaultOptions(documentType),
    isDefault: false,
    isBuiltin: false,
    notes: '',
  }
}

interface DraftTemplate {
  id: string | null
  name: string
  documentType: PrintDocumentType
  paper: PrintPaper
  printerName: string
  copies: number
  marginTopMm: number
  marginRightMm: number
  marginBottomMm: number
  marginLeftMm: number
  columns: string[]
  options: Record<string, boolean>
  isDefault: boolean
  isBuiltin: boolean
  notes: string
}

function draftFromTemplate(t: PrintTemplate): DraftTemplate {
  return {
    id: t.id,
    name: t.name,
    documentType: t.documentType,
    paper: t.paper,
    printerName: t.printerName ?? '',
    copies: t.copies,
    marginTopMm: t.marginTopMm,
    marginRightMm: t.marginRightMm,
    marginBottomMm: t.marginBottomMm,
    marginLeftMm: t.marginLeftMm,
    columns: [...t.columns],
    options: { ...t.options },
    isDefault: t.isDefault,
    isBuiltin: t.isBuiltin,
    notes: t.notes ?? '',
  }
}

export default function PrintScanPage({ user }: { user: User; navigate?: (path: string) => void }) {
  const permissions = user.permissions
  const canPrint = permissions.includes('print.use')
  const canManageTemplates = permissions.includes('print.manage')
  const allowedDocTypes = useMemo(() => PRINT_DOCUMENT_TYPES.filter((d) => canUseDocumentType(permissions, d.value)), [permissions])

  const [tab, setTab] = useState<TabId>('print')
  const [openTarget, setOpenTarget] = useState<{ documentType: PrintDocumentType; documentId: string; nonce: number } | null>(null)
  const templatesApi = useApi<{ templates: PrintTemplate[] }>('/print/templates')
  const [templatesTick, setTemplatesTick] = useState(0)
  const templates = templatesApi.data?.templates ?? []
  const loadTemplates = useCallback(() => {
    templatesApi.reload()
    setTemplatesTick((t) => t + 1)
  }, [templatesApi])

  const tabs: Array<{ id: TabId; label: string; icon: any }> = [
    { id: 'print', label: 'Print & reprint', icon: 'barcode' },
    { id: 'templates', label: 'Templates & paper', icon: 'settings' },
    { id: 'history', label: 'Print history', icon: 'clock' },
    { id: 'scanner', label: 'Scanner', icon: 'scanner' },
  ]

  return (
    <div className="print-scan-page" data-testid="print-scan-page">
      <PageHeader
        eyebrow="SYS-12 · #82 · local printing & scanner"
        title="Printing & scanner"
        description="Configure printer/paper templates for 58/80 mm thermal receipts, A4/PDF and stockist 10×12 / 10×6 invoice, challan, order and collection-statement formats. Preview at physical millimetres, print or reprint the original invoice, and test a keyboard-wedge barcode scanner on this PC."
        actions={<StatusPill tone="info">Offline · local browser print</StatusPill>}
      />
      <div className="print-page-tabs">
        <OpTabs
          tabs={tabs.map((t) => ({ id: t.id, label: t.label, icon: t.icon }))}
          active={tab}
          onChange={(id) => setTab(id as TabId)}
          label="Printing and scanner sections"
          panelId="print-scan-panel"
        />
      </div>

      {!canPrint && (
        <Alert tone="warning" title="Printing is not available for this role">
          Your role can open this page but does not hold <code>print.use</code>. Ask the owner for the counter printing role.
        </Alert>
      )}

      {tab === 'print' && (
        <PrintTab
          user={user}
          allowedDocTypes={allowedDocTypes}
          templates={templates}
          templatesLoading={templatesApi.loading}
          templatesError={templatesApi.error}
          loadTemplates={loadTemplates}
          templatesTick={templatesTick}
          openTarget={openTarget}
        />
      )}
      {tab === 'templates' && (
        <TemplatesTab
          templates={templates}
          loading={templatesApi.loading}
          error={templatesApi.error}
          reload={loadTemplates}
          canManage={canManageTemplates}
          templatesTick={templatesTick}
        />
      )}
      {tab === 'history' && (
        <HistoryTab
          allowedDocTypes={allowedDocTypes}
          onOpenToReprint={(documentType, documentId) => {
            setOpenTarget({ documentType, documentId, nonce: Date.now() })
            setTab('print')
          }}
        />
      )}
      {tab === 'scanner' && <ScannerTab permissions={permissions} />}
    </div>
  )
}

function PrintTab({
  user,
  allowedDocTypes,
  templates,
  templatesLoading,
  templatesError,
  loadTemplates,
  templatesTick,
  openTarget,
}: {
  user: User
  allowedDocTypes: typeof PRINT_DOCUMENT_TYPES
  templates: PrintTemplate[]
  templatesLoading: boolean
  templatesError: string
  loadTemplates: () => void
  templatesTick: number
  openTarget: { documentType: PrintDocumentType; documentId: string; nonce: number } | null
}) {
  const [documentType, setDocumentType] = useState<PrintDocumentType>(() => (allowedDocTypes.some((d) => d.value === 'invoice') ? 'invoice' : allowedDocTypes[0]?.value ?? 'invoice'))
  const [docQuery, setDocQuery] = useState('')
  const [docSubmitted, setDocSubmitted] = useState('')
  const [selectedDocId, setSelectedDocId] = useState('')
  const [selectedTemplateId, setSelectedTemplateId] = useState('')
  const [copies, setCopies] = useState(1)
  const [reprintReason, setReprintReason] = useState('')
  const [reprintOfId, setReprintOfId] = useState<string | null>(null)
  const [preview, setPreview] = useState<PreviewResult | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [printError, setPrintError] = useState('')
  const [printNotice, setPrintNotice] = useState('')
  const [printBusy, setPrintBusy] = useState(false)
  const [statusBusy, setStatusBusy] = useState('')
  const [printResult, setPrintResult] = useState<PrintJobResult | null>(null)
  const [printDoc, setPrintDoc] = useState('')
  const [failureReason, setFailureReason] = useState('Printer offline / paper out')
  const [attemptsTick, setAttemptsTick] = useState(0)
  const [historyOpen, setHistoryOpen] = useState(true)
  const printFrameRef = useRef<HTMLIFrameElement>(null)
  const pendingPrintRef = useRef<PrintJobResult | null>(null)
  const previewSeqRef = useRef(0)
  // One idempotency key per print intention: a retry of the same click (e.g. after a lost
  // response) reuses the key, so a server-created `prepared` attempt is replayed instead of
  // turning the retry into an unexplained reprint. Reset on success or when the user changes
  // document/template/copies/reason.
  const lastPrintRequestRef = useRef<{ signature: string; key: string } | null>(null)

  const typeTemplates = useMemo(() => templates.filter((t) => t.documentType === documentType), [templates, documentType])
  const selectedTemplate = typeTemplates.find((t) => t.id === selectedTemplateId) ?? null
  const defaultTemplate = typeTemplates.find((t) => t.isDefault) ?? typeTemplates[0] ?? null

  // Follow the template default when the document type / template list changes.
  useEffect(() => {
    if (typeTemplates.length === 0) {
      setSelectedTemplateId('')
      return
    }
    if (!typeTemplates.some((t) => t.id === selectedTemplateId)) {
      setSelectedTemplateId((typeTemplates.find((t) => t.isDefault) ?? typeTemplates[0]).id)
    }
  }, [typeTemplates, selectedTemplateId])

  useEffect(() => {
    if (selectedTemplate) setCopies(selectedTemplate.copies)
  }, [selectedTemplate?.id])

  const docsPath = canUseDocumentType(user.permissions, documentType)
    ? `/print/documents?documentType=${documentType}&limit=30${docSubmitted ? `&q=${encodeURIComponent(docSubmitted)}` : ''}`
    : null
  const docsApi = useApi<{ documentType: PrintDocumentType; items: DocumentOption[] }>(docsPath)
  const docs = docsApi.data?.items ?? []

  const openingTargetRef = useRef(false)
  useEffect(() => {
    if (openingTargetRef.current) {
      // The document type was changed by "Open to reprint" from history; keep its target document.
      openingTargetRef.current = false
      return
    }
    // Reset document selection when the document type changes.
    setSelectedDocId('')
    setReprintReason('')
    setReprintOfId(null)
    setPrintResult(null)
    setPrintNotice('')
    setPrintError('')
    setPreview(null)
  }, [documentType])

  // "Open to reprint" from history: pre-select the document (and its type) in this tab.
  useEffect(() => {
    if (!openTarget) return
    if (!canUseDocumentType(user.permissions, openTarget.documentType)) return
    if (openTarget.documentType !== documentType) openingTargetRef.current = true
    setDocumentType(openTarget.documentType)
    setDocQuery('')
    setDocSubmitted('')
    setSelectedDocId(openTarget.documentId)
    // Keep a template that is valid for the target document type; the template effect
    // picks the default when the type changes (clearing it here would cancel that effect).
    setSelectedTemplateId((prev) => (templates.some((t) => t.id === prev && t.documentType === openTarget.documentType) ? prev : ''))
    setReprintReason('')
    setReprintOfId(null)
    setPrintResult(null)
    setPrintNotice('')
    setPrintError('')
    setPreview(null)
    setHistoryOpen(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openTarget?.nonce])

  const attemptsPath = selectedDocId ? `/print/attempts?documentType=${documentType}&documentId=${encodeURIComponent(selectedDocId)}&limit=50&t=${attemptsTick}` : null
  const attemptsApi = useApi<{ items: PrintAttempt[]; total: number }>(attemptsPath)
  // History API returns newest first; show the document's attempts oldest → newest.
  const docAttempts = useMemo(() => [...(attemptsApi.data?.items ?? [])].sort((a, b) => a.attemptNo - b.attemptNo), [attemptsApi.data])
  const lastAttempt = docAttempts.length ? docAttempts[docAttempts.length - 1] : null

  // Clear a stale target if history "open to reprint" points at a document not in the first page.
  useEffect(() => {
    if (!selectedDocId) return
    if (docsApi.loading || !docsApi.data) return
    if (!docs.some((d) => d.id === selectedDocId)) {
      // Keep the selection (history can reference older documents) — add a placeholder option so the select shows it.
    }
  }, [docs, docsApi.loading, docsApi.data, selectedDocId])

  // Auto preview (current document + template + copies) with a small debounce.
  useEffect(() => {
    if (!selectedDocId || !selectedTemplate) {
      setPreview(null)
      setPreviewError('')
      return
    }
    const seq = ++previewSeqRef.current
    const timer = window.setTimeout(() => {
      setPreviewLoading(true)
      setPreviewError('')
      api<PreviewResult>('/print/preview', { method: 'POST', body: { documentType, documentId: selectedDocId, templateId: selectedTemplate.id } })
        .then((res) => {
          if (seq !== previewSeqRef.current) return
          setPreview(res)
        })
        .catch((error: unknown) => {
          if (seq !== previewSeqRef.current) return
          setPreviewError(errorMessage(error))
          setPreview(null)
        })
        .finally(() => {
          if (seq === previewSeqRef.current) setPreviewLoading(false)
        })
    }, 220)
    return () => window.clearTimeout(timer)
  }, [documentType, selectedDocId, selectedTemplate?.id, selectedTemplate?.updatedAt, templatesTick, copies])

  async function runPreview() {
    if (!selectedDocId || !selectedTemplate) return
    setPreviewLoading(true)
    setPreviewError('')
    try {
      setPreview(await api<PreviewResult>('/print/preview', { method: 'POST', body: { documentType, documentId: selectedDocId, templateId: selectedTemplate.id } }))
    } catch (error) {
      setPreviewError(errorMessage(error))
      setPreview(null)
    } finally {
      setPreviewLoading(false)
    }
  }

  function selectDocument(id: string) {
    setSelectedDocId(id)
    setReprintReason('')
    setReprintOfId(null)
    setPrintResult(null)
    setPrintError('')
    setPrintNotice('')
  }

  function idempotencyKey(): string {
    const c = globalThis.crypto as Crypto | undefined
    if (c && typeof c.randomUUID === 'function') return c.randomUUID()
    return `print-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  }

  async function submitPrint(asReprint: boolean) {
    if (!selectedDocId || !selectedTemplate) return
    setPrintError('')
    setPrintNotice('')
    setPrintBusy(true)
    try {
      const signature = JSON.stringify({ documentType, documentId: selectedDocId, templateId: selectedTemplate.id, copies, asReprint, reason: asReprint ? reprintReason.trim() : '' })
      const key = lastPrintRequestRef.current?.signature === signature ? lastPrintRequestRef.current.key : idempotencyKey()
      lastPrintRequestRef.current = { signature, key }
      const body: Record<string, unknown> = {
        documentType,
        documentId: selectedDocId,
        templateId: selectedTemplate.id,
        copies,
        idempotencyKey: key,
      }
      if (asReprint) {
        body.reprintOf = reprintOfId ?? lastAttempt?.id ?? null
        if (reprintReason.trim()) body.reason = reprintReason.trim()
      }
      const res = await api<PrintJobResult>('/print/jobs', { method: 'POST', body })
      lastPrintRequestRef.current = null
      setPrintResult(res)
      setPrintNotice(
        res.attempt.action === 'reprint'
          ? `Reprint attempt #${res.attempt.attemptNo} prepared for ${res.document.documentNo}. The browser print dialog is opening — the same original document, no new sale or stock posting.`
          : `Print attempt #${res.attempt.attemptNo} prepared for ${res.document.documentNo}. The browser print dialog is opening. Confirm below whether the page actually printed.`,
      )
      pendingPrintRef.current = res
      setPrintDoc(res.html)
      setAttemptsTick((t) => t + 1)
      if (res.attempt.action === 'reprint') setReprintReason('')
    } catch (error) {
      setPrintError(errorMessage(error))
      // The request may have reached the server even if the response was lost: refresh the
      // attempt list so an existing prepared attempt can be confirmed/reprinted. The next click
      // with the same signature reuses the idempotency key and replays that attempt.
      setAttemptsTick((t) => t + 1)
    } finally {
      setPrintBusy(false)
    }
  }

  function onPrintFrameLoad() {
    const job = pendingPrintRef.current
    if (!job) return
    pendingPrintRef.current = null
    const win = printFrameRef.current?.contentWindow
    if (!win) {
      markStatus(job.attempt.id, 'failed', 'Browser could not open the print dialog', true)
      return
    }
    try {
      win.focus()
      win.print()
      // The browser only confirms that the dialog call returned. Paper output is not observable.
      void markStatus(job.attempt.id, 'attempted')
    } catch {
      void markStatus(job.attempt.id, 'failed', 'Browser could not open the print dialog', true)
    }
  }

  async function markStatus(attemptId: string, status: 'attempted' | 'confirmed' | 'failed', reason?: string, force = false) {
    if (statusBusy && !force) return
    setStatusBusy(attemptId)
    setPrintError('')
    try {
      const res = await api<PrintAttempt>(`/print/attempts/${attemptId}/status`, { method: 'POST', body: { status, ...(reason ? { reason } : {}) } })
      setPrintResult((prev) => (prev && prev.attempt.id === attemptId ? { ...prev, attempt: res } : prev))
      setAttemptsTick((t) => t + 1)
      if (status === 'failed') {
        setReprintReason(reason && reason !== 'Marked failed by staff' ? reason : 'Printer error — reprint original')
      }
      if (status === 'confirmed') {
        setPrintNotice(`Attempt #${res.attemptNo} confirmed as printed. The invoice/stock/ledger are unchanged.`)
      }
      if (status === 'failed') {
        setPrintNotice(`Attempt #${res.attemptNo} marked failed / paper out. The document and business records are unchanged — use “Reprint original” once the printer is ready.`)
      }
    } catch (error) {
      setPrintError(errorMessage(error))
      setAttemptsTick((t) => t + 1)
    } finally {
      setStatusBusy('')
    }
  }

  const docHasAttempts = docAttempts.length > 0
  const lastStatus = lastAttempt?.status ?? null
  const previewPaper = preview?.paper ?? (selectedTemplate ? PRINT_PAPERS[selectedTemplate.paper] : null)
  const previewCopies = preview?.copies ?? copies

  if (allowedDocTypes.length === 0) {
    return (
      <Alert tone="warning" title="Printing is not available for this role">
        Your role can open this page but cannot print any of the document types. Ask the owner for the counter printing role.
      </Alert>
    )
  }

  return (
    <div className="print-layout" data-testid="print-tab">
      {templatesError && <Alert tone="error" title="Print templates could not be loaded">{templatesError}</Alert>}
      {templatesLoading && templates.length === 0 && <LoadingPanel label="Loading print templates…" />}

      <section className="panel ops-panel print-panel" data-testid="print-job-panel">
        <div className="panel-heading">
          <div>
            <h2>Print or reprint a document</h2>
            <p className="panel-sub">Pick an immutable document and a printer/paper template. Printing and reprinting only record a print attempt — they never change the invoice, stock, tax or ledger. A reprint is marked REPRINT on paper.</p>
          </div>
        </div>

        <div className="print-controls">
          <SelectField
            label="Document type"
            name="printDocumentType"
            value={documentType}
            onChange={(value) => setDocumentType(value as PrintDocumentType)}
            options={allowedDocTypes.map((d) => ({ value: d.value, label: d.label }))}
            hint="Only document types your role may read are listed (e.g. collection statements need ledger access)."
          />
          <SelectField
            label="Printer / paper template"
            name="printTemplate"
            value={selectedTemplateId}
            onChange={(value) => setSelectedTemplateId(value)}
            options={typeTemplates.map((t) => ({ value: t.id, label: `${t.name}${t.isDefault ? ' (default)' : ''} · ${PRINT_PAPERS[t.paper].shortLabel} · ${t.copies} cop${t.copies === 1 ? 'y' : 'ies'}` }))}
            hint={selectedTemplate?.printerName ? `Windows printer hint: ${selectedTemplate.printerName} — choose it in the browser print dialog.` : 'Choose the printer in the browser print dialog; the template sets paper size, copies and layout.'}
          />
          <Field
            label="Copies for this print"
            name="printCopies"
            type="number"
            value={String(copies)}
            onChange={(value) => setCopies(Math.max(1, Math.min(5, Number(value) || 1)))}
            hint="1–5. Templates default to the stockist copy count (10×12 invoice = 2)."
            maxLength={1}
          />
        </div>

        <div className="print-doc-search">
          <form
            className="print-search-form"
            onSubmit={(event: FormEvent) => {
              event.preventDefault()
              setDocSubmitted(docQuery.trim())
            }}
          >
            <Field
              label="Find document"
              name="printDocSearch"
              value={docQuery}
              onChange={(value) => setDocQuery(value)}
              placeholder={documentType === 'collection_statement' ? 'Party name or phone' : documentType === 'order' ? 'Order no., customer or phone' : 'Invoice number or customer'}
              hint="Search or choose from the latest documents below."
            />
            <button type="submit" className="btn btn-secondary btn-sm">
              <Icon name="search" size={15} /> Search
            </button>
          </form>
          {docsApi.error && <Alert tone="error" title="Documents could not be loaded">{docsApi.error}</Alert>}
          {docsApi.loading && <p className="cell-muted"><Spinner size={14} /> Loading documents…</p>}
          {!docsApi.loading && docs.length === 0 && (
            <OpsEmpty icon="search" title="No documents match this search">
              Create a sale, customer order or credit sale first, or clear the search. Only posted documents can be printed.
            </OpsEmpty>
          )}
          {docs.length > 0 && (
            <div className="print-doc-list" role="listbox" aria-label="Documents available to print" data-testid="print-doc-list">
              {docs.map((doc) => (
                <button
                  key={doc.id}
                  type="button"
                  role="option"
                  aria-selected={selectedDocId === doc.id}
                  className={`print-doc-option ${selectedDocId === doc.id ? 'is-selected' : ''}`}
                  data-testid="print-doc-option"
                  onClick={() => selectDocument(doc.id)}
                >
                  <span className="print-doc-no">{doc.no}</span>
                  <span className="print-doc-party">{doc.party}</span>
                  <span className="print-doc-sub">{doc.date}{doc.amountPaise !== null ? ` · ${formatMoney(doc.amountPaise)}` : ''}{doc.status ? ` · ${doc.status.replace(/_/g, ' ')}` : ''}</span>
                </button>
              ))}
            </div>
          )}
          {selectedDocId && !docs.some((d) => d.id === selectedDocId) && (
            <p className="cell-muted" data-testid="print-selected-doc">Selected document: {selectedDocId.slice(0, 8)}… (opened from history)</p>
          )}
        </div>

        {printError && <Alert tone="error" title="Print action failed">{printError}</Alert>}
        {printNotice && <Alert tone={printResult?.attempt.status === 'failed' ? 'warning' : 'info'} onDismiss={() => setPrintNotice('')}>{printNotice}</Alert>}

        {selectedDocId && selectedTemplate && (
          <>
            <div className="print-actions" data-testid="print-actions">
              {!docHasAttempts ? (
                <button type="button" className="btn btn-primary" data-testid="print-original-button" disabled={printBusy} onClick={() => void submitPrint(false)}>
                  {printBusy ? <Spinner size={16} /> : <Icon name="barcode" size={16} />} Print original
                </button>
              ) : (
                <>
                  <Field
                    label="Reprint reason (required)"
                    name="printReprintReason"
                    value={reprintReason}
                    onChange={(value) => setReprintReason(value)}
                    placeholder={lastStatus === 'failed' ? 'Printer error — reprint original' : 'e.g. Customer lost the first copy'}
                    hint="Every reprint is recorded separately with a reason; the original invoice number and values are reused."
                  />
                  <button type="button" className="btn btn-primary" data-testid="reprint-original-button" disabled={printBusy} onClick={() => void submitPrint(true)}>
                    {printBusy ? <Spinner size={16} /> : <Icon name="barcode" size={16} />} {lastStatus === 'failed' ? 'Reprint original after printer fix' : 'Reprint original'}
                  </button>
                </>
              )}
              <button type="button" className="btn btn-secondary" data-testid="refresh-preview-button" disabled={previewLoading} onClick={() => void runPreview()}>
                <Icon name="search" size={15} /> Refresh preview
              </button>
            </div>
            <p className="print-limit-inline cell-muted">{PRINT_BROWSER_LIMIT_NOTE}</p>

            {printResult && (
              <div className="print-confirm-box" data-testid="print-confirm-box">
                <div className="print-confirm-head">
                  <div>
                    <strong>Attempt #{printResult.attempt.attemptNo} — {PRINT_STATUS_LABELS[printResult.attempt.status]}</strong>
                    <div className="cell-muted">
                      {printResult.attempt.documentNo} · {printResult.attempt.templateName} · {PRINT_PAPERS[printResult.attempt.paper].shortLabel} · {printResult.attempt.copies} cop{printResult.attempt.copies === 1 ? 'y' : 'ies'} · attempt {printResult.attempt.attemptNo}
                    </div>
                  </div>
                  <StatusPill tone={statusTone(printResult.attempt.status)}>{PRINT_STATUS_LABELS[printResult.attempt.status]}</StatusPill>
                </div>
                {printResult.attempt.status === 'attempted' && (
                  <div className="print-confirm-actions">
                    <span>Did the page come out correctly?</span>
                    <button type="button" className="btn btn-primary btn-sm" data-testid="print-confirmed-button" disabled={statusBusy === printResult.attempt.id} onClick={() => void markStatus(printResult.attempt.id, 'confirmed')}>
                      <Icon name="check" size={14} /> It printed
                    </button>
                    <button type="button" className="btn btn-secondary btn-sm" data-testid="print-failed-button" disabled={statusBusy === printResult.attempt.id} onClick={() => void markStatus(printResult.attempt.id, 'failed', failureReason || 'Printer error or paper out')}>
                      <Icon name="alert" size={14} /> Printer error or paper out
                    </button>
                  </div>
                )}
                {printResult.attempt.status === 'failed' && (
                  <Alert tone="warning" title="Marked as failed — the invoice is unchanged">
                    {printResult.attempt.failureReason ?? 'Printer error or paper out'}. The invoice number, amounts and stock are untouched. Fix the printer and use <strong>Reprint original after printer fix</strong> above — it reprints the same original document and records a new attempt.
                  </Alert>
                )}
                {printResult.attempt.status === 'confirmed' && (
                  <Alert tone="success" title="Confirmed printed">
                    Staff confirmed the paper copy. Need another copy? Enter a reprint reason above and use <strong>Reprint original</strong>; it reuses the original invoice and records a separate attempt.
                  </Alert>
                )}
                {printResult.attempt.status === 'prepared' && (
                  <Alert tone="warning" title="Print dialog was not confirmed">
                    The browser print dialog did not report back. If it opened, mark it printed or failed above; otherwise click Print again to create a new attempt.
                  </Alert>
                )}
              </div>
            )}

            {attemptsApi.error && <Alert tone="error" title="Print history could not be loaded">{attemptsApi.error}</Alert>}
            {docAttempts.length > 0 && (
              <div className="print-attempt-history" data-testid="print-doc-history">
                <div className="print-subhead">
                  <h3>Attempts for this document</h3>
                  <button type="button" className="text-button" onClick={() => setHistoryOpen((v) => !v)}>{historyOpen ? 'Hide' : 'Show'}</button>
                </div>
                {historyOpen && (
                  <div className="table-wrap">
                    <table className="data-table print-attempt-table">
                      <caption>Print and reprint attempts for the selected document</caption>
                      <thead>
                        <tr>
                          <th scope="col">#</th>
                          <th scope="col">Action</th>
                          <th scope="col">Status</th>
                          <th scope="col">Template / paper</th>
                          <th scope="col">Copies</th>
                          <th scope="col">When</th>
                          <th scope="col">By</th>
                          <th scope="col">Reason / failure</th>
                          <th scope="col">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {docAttempts.map((a) => (
                          <tr key={a.id} data-testid="print-doc-attempt-row">
                            <td>{a.attemptNo}</td>
                            <td>{a.action === 'reprint' ? 'Reprint' : 'Print'}</td>
                            <td><StatusPill tone={statusTone(a.status)}>{PRINT_STATUS_LABELS[a.status]}</StatusPill></td>
                            <td>{a.templateName} · {a.paperLabel}</td>
                            <td>{a.copies}</td>
                            <td>{timeLabel(a.createdAt)}</td>
                            <td>{a.actorName ?? '—'}</td>
                            <td>{a.failureReason ?? a.reason ?? '—'}</td>
                            <td>
                              {(a.status === 'failed' || a.status === 'confirmed') && (
                                <button
                                  type="button"
                                  className="text-button"
                                  data-testid="print-retry-attempt"
                                  onClick={() => {
                                    setReprintOfId(a.id)
                                    setReprintReason(a.status === 'failed' ? 'Printer error — reprint original' : reprintReason || '')
                                    setPrintNotice(`Ready to reprint attempt #${a.attemptNo}. ${a.status === 'failed' ? 'The reason is prefilled — click “Reprint original after printer fix”.' : 'Enter a reprint reason, then click “Reprint original”.'}`)
                                  }}
                                >
                                  Use for reprint
                                </button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {!selectedDocId && (
          <OpsEmpty icon="barcode" title="Choose a document above">
            Select a posted invoice, customer order or party to preview and print. Nothing is posted by printing; the original invoice is never edited or duplicated by a reprint.
          </OpsEmpty>
        )}
      </section>

      <section className="panel ops-panel print-preview-panel" data-testid="print-preview-panel">
        <div className="panel-heading">
          <div>
            <h2>Physical-mm preview</h2>
            <p className="panel-sub">The sheet below is rendered in real millimetres (same HTML that goes to the print dialog), so margins, columns and copies can be checked before printing.</p>
          </div>
          {previewPaper && (
            <StatusPill tone="info">{previewPaper.shortLabel}{previewPaper.heightMm !== null ? ` · ${previewPaper.widthMm} × ${previewPaper.heightMm} mm` : ` · ${previewPaper.widthMm} mm roll`}</StatusPill>
          )}
        </div>
        {previewError && <Alert tone="error" title="Preview could not be rendered">{previewError}</Alert>}
        {!selectedDocId || !selectedTemplate ? (
          <OpsEmpty icon="eye" title="No preview yet">
            Choose a document and a template to see the exact printable layout at its real paper size.
          </OpsEmpty>
        ) : preview ? (
          <>
            <div className="print-preview-meta" data-testid="print-preview-meta">
              <span><strong>{preview.document.documentNo}</strong> · {preview.document.partyName}</span>
              <span>{preview.paper.label} · {preview.copies} cop{preview.copies === 1 ? 'y' : 'ies'} · {preview.template.name}</span>
              <span className="print-ruler" aria-hidden="true"><span className="print-ruler-bar" /> 10 mm scale (on-screen ≈ physical at 96 dpi)</span>
              {previewLoading && <span className="cell-muted"><Spinner size={13} /> updating…</span>}
            </div>
            <iframe title="Print preview" className="print-preview-frame" data-testid="print-preview-frame" srcDoc={preview.html} />
            <p className="print-limit-inline cell-muted">{previewPaper?.note}</p>
          </>
        ) : (
          <p className="cell-muted"><Spinner size={15} /> Rendering preview…</p>
        )}
      </section>

      <iframe ref={printFrameRef} title="Printable document" className="print-hidden-frame" data-testid="print-frame" srcDoc={printDoc} onLoad={onPrintFrameLoad} aria-hidden="true" tabIndex={-1} />
    </div>
  )
}

function TemplatesTab({
  templates,
  loading,
  error,
  reload,
  canManage,
  templatesTick,
}: {
  templates: PrintTemplate[]
  loading: boolean
  error: string
  reload: () => void
  canManage: boolean
  templatesTick: number
}) {
  const [draft, setDraft] = useState<DraftTemplate | null>(null)
  const [saving, setSaving] = useState(false)
  const [formError, setFormError] = useState('')
  const [notice, setNotice] = useState('')
  const [preview, setPreview] = useState<PreviewResult | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [previewLoading, setPreviewLoading] = useState(false)
  const [filterType, setFilterType] = useState<string>('')
  const previewSeq = useRef(0)

  const shown = filterType ? templates.filter((t) => t.documentType === filterType) : templates

  function startNew(documentType: PrintDocumentType = 'invoice') {
    setDraft(draftForDocumentType(documentType))
    setFormError('')
    setNotice('')
    setPreview(null)
  }
  function startEdit(t: PrintTemplate) {
    setDraft(draftFromTemplate(t))
    setFormError('')
    setNotice('')
    setPreview(null)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  // Live sample preview of the draft template (not a print attempt).
  useEffect(() => {
    if (!draft) {
      setPreview(null)
      return
    }
    const seq = ++previewSeq.current
    const timer = window.setTimeout(() => {
      setPreviewLoading(true)
      setPreviewError('')
      api<PreviewResult>('/print/sample-preview', {
        method: 'POST',
        body: {
          name: draft.name || 'Draft template',
          documentType: draft.documentType,
          paper: draft.paper,
          copies: draft.copies,
          marginTopMm: draft.marginTopMm,
          marginRightMm: draft.marginRightMm,
          marginBottomMm: draft.marginBottomMm,
          marginLeftMm: draft.marginLeftMm,
          columns: draft.columns,
          options: draft.options,
          notes: draft.notes || null,
        },
      })
        .then((res) => {
          if (seq === previewSeq.current) setPreview(res)
        })
        .catch((e: unknown) => {
          if (seq === previewSeq.current) {
            setPreviewError(errorMessage(e))
            setPreview(null)
          }
        })
        .finally(() => {
          if (seq === previewSeq.current) setPreviewLoading(false)
        })
    }, 300)
    return () => window.clearTimeout(timer)
  }, [draft])

  async function saveDraft() {
    if (!draft) return
    setSaving(true)
    setFormError('')
    setNotice('')
    try {
      const body = {
        name: draft.name.trim(),
        documentType: draft.documentType,
        paper: draft.paper,
        printerName: draft.printerName.trim() || null,
        copies: draft.copies,
        marginTopMm: draft.marginTopMm,
        marginRightMm: draft.marginRightMm,
        marginBottomMm: draft.marginBottomMm,
        marginLeftMm: draft.marginLeftMm,
        columns: draft.columns,
        options: draft.options,
        isDefault: draft.isDefault,
        notes: draft.notes.trim() || null,
      }
      if (draft.id) {
        const res = await api<PrintTemplate>(`/print/templates/${draft.id}`, { method: 'PATCH', body })
        setNotice(`Template “${res.name}” saved. New prints use the new layout; past attempts keep their original template snapshot.`)
        setDraft(draftFromTemplate(res))
      } else {
        const res = await api<PrintTemplate>('/print/templates', { method: 'POST', body })
        setNotice(`Template “${res.name}” created.${res.isDefault ? ' It is the default for this document type.' : ''}`)
        setDraft(draftFromTemplate(res))
      }
      reload()
    } catch (e) {
      setFormError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  async function deleteDraftTemplate(t: PrintTemplate) {
    if (!window.confirm(`Delete the custom template “${t.name}”? Past print attempts keep their template snapshot.`)) return
    setFormError('')
    setNotice('')
    try {
      const res = await api<{ deleted: boolean; promotedDefaultId: string | null }>(`/print/templates/${t.id}`, { method: 'DELETE' })
      setNotice(`Template “${t.name}” deleted.${res.promotedDefaultId ? ' Another template became the default for this document type.' : ''}`)
      if (draft?.id === t.id) setDraft(null)
      reload()
    } catch (e) {
      setFormError(errorMessage(e))
    }
  }

  const columnsForType = draft ? PRINT_COLUMNS[draft.documentType] : []
  const optionsForType = draft ? PRINT_OPTIONS[draft.documentType] : []
  const allowedPapers = draft ? ALLOWED_PAPERS[draft.documentType] : []
  const paper = draft ? PRINT_PAPERS[draft.paper] : null

  return (
    <div className="print-templates-layout" data-testid="print-templates-tab">
      {error && <Alert tone="error" title="Templates could not be loaded">{error}</Alert>}
      {!canManage && (
        <ReadOnlyNote>
          Templates and paper profiles are read-only for your role. Only the owner (<code>print.manage</code>) can change margins, columns, copies or defaults.
        </ReadOnlyNote>
      )}

      <section className="panel ops-panel" data-testid="print-template-list-panel">
        <div className="panel-heading">
          <div>
            <h2>Printer / paper templates</h2>
            <p className="panel-sub">Each template is a saved printer + paper + layout profile: paper size, copies, margins, columns and print options. Built-in templates cover 58/80 mm receipts, A4/PDF and the stockist 10×12 / 10×6 invoice, challan, order and collection statement; edit them or add your own.</p>
          </div>
          {canManage && (
            <button type="button" className="btn btn-primary btn-sm" data-testid="new-template-button" onClick={() => startNew()}>
              <Icon name="plus" size={15} /> New template
            </button>
          )}
        </div>
        <div className="print-filter-row">
          <SelectField
            label="Filter by document type"
            name="templateFilterType"
            value={filterType}
            onChange={(v) => setFilterType(v)}
            options={[{ value: '', label: 'All document types' }, ...PRINT_DOCUMENT_TYPES.map((d) => ({ value: d.value, label: d.label }))]}
          />
        </div>
        {loading && templates.length === 0 ? (
          <LoadingPanel label="Loading templates…" />
        ) : (
          <div className="table-wrap">
            <table className="data-table print-template-table" data-testid="print-template-table">
              <caption>Saved printer/paper/layout templates</caption>
              <thead>
                <tr>
                  <th scope="col">Template</th>
                  <th scope="col">Document</th>
                  <th scope="col">Paper</th>
                  <th scope="col">Copies</th>
                  <th scope="col">Margins (T/R/B/L mm)</th>
                  <th scope="col">Columns</th>
                  <th scope="col">Default</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((t) => (
                  <tr key={t.id} data-testid="print-template-row" data-template-id={t.id}>
                    <td>
                      <strong>{t.name}</strong>
                      <div className="cell-muted">{t.isBuiltin ? 'Built-in' : 'Custom'}{t.printerName ? ` · ${t.printerName}` : ''}{t.notes ? ` · ${t.notes}` : ''}</div>
                    </td>
                    <td>{PRINT_DOCUMENT_TYPES.find((d) => d.value === t.documentType)?.shortLabel ?? t.documentType}</td>
                    <td>{PRINT_PAPERS[t.paper].shortLabel}<div className="cell-muted">{PRINT_PAPERS[t.paper].widthMm}{PRINT_PAPERS[t.paper].heightMm !== null ? ` × ${PRINT_PAPERS[t.paper].heightMm}` : ''} mm</div></td>
                    <td>{t.copies}</td>
                    <td>{t.marginTopMm} / {t.marginRightMm} / {t.marginBottomMm} / {t.marginLeftMm}</td>
                    <td>{t.documentType === 'receipt' ? <span className="cell-muted">receipt layout</span> : t.columns.join(', ')}</td>
                    <td>{t.isDefault ? <StatusPill tone="good">Default</StatusPill> : <span className="cell-muted">—</span>}</td>
                    <td>
                      <div className="print-row-actions">
                        <button type="button" className="btn btn-secondary btn-sm" data-testid="edit-template" onClick={() => startEdit(t)}>
                          {canManage ? 'Edit / preview' : 'Preview'}
                        </button>
                        {canManage && !t.isBuiltin && (
                          <button type="button" className="btn btn-secondary btn-sm" data-testid="delete-template" onClick={() => void deleteDraftTemplate(t)}>
                            Delete
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="print-limit-inline cell-muted">Built-in templates cannot be deleted (edit them instead). Real 10×12 / 10×6 paper, margins and columns must be confirmed against a trial print on the owner’s printer; the built-in sizes use 10 in × 12 in = 254 × 305 mm and 10 in × 6 in = 254 × 152 mm.</p>
      </section>

      {draft && (
        <section className="panel ops-panel print-template-editor" data-testid="print-template-editor">
          <div className="panel-heading">
            <div>
              <h2>{draft.id ? `Edit template — ${draft.name || 'untitled'}` : 'New template'}</h2>
              <p className="panel-sub">Changes affect future prints only. Past attempts keep their template snapshot, so a reprint always matches the original paper layout.</p>
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setDraft(null)}>Close editor</button>
          </div>
          {formError && <Alert tone="error" title="Template was not saved">{formError}</Alert>}
          {notice && <Alert tone="success" onDismiss={() => setNotice('')}>{notice}</Alert>}
          {!canManage && <ReadOnlyNote>Read-only preview. Only the owner can save template changes.</ReadOnlyNote>}

          <div className="print-editor-grid">
            <div className="print-editor-form">
              <Field label="Template name" name="templateName" value={draft.name} onChange={(v) => setDraft({ ...draft, name: v })} placeholder="e.g. Stockist invoice 10×12 — 3 copies" disabled={!canManage} />
              <SelectField
                label="Document type"
                name="templateDocType"
                value={draft.documentType}
                onChange={(v) => {
                  const dt = v as PrintDocumentType
                  setDraft({ ...draftForDocumentType(dt), id: draft.id, name: draft.name, isDefault: false, isBuiltin: draft.isBuiltin, notes: draft.notes, printerName: draft.printerName })
                }}
                options={PRINT_DOCUMENT_TYPES.map((d) => ({ value: d.value, label: d.label }))}
                hint={draft.id ? 'A template’s document type cannot be changed after saving — create a new template instead.' : undefined}
                disabled={!canManage || Boolean(draft.id)}
              />
              <SelectField
                label="Paper size"
                name="templatePaper"
                value={draft.paper}
                onChange={(v) => {
                  const p = v as PrintPaper
                  const next = draftForDocumentType(draft.documentType)
                  setDraft({ ...draft, paper: p, copies: p === 'stockist_10x12' && draft.documentType === 'invoice' ? 2 : draft.copies, columns: draft.columns.length ? draft.columns : next.columns })
                }}
                options={allowedPapers.map((p) => ({ value: p, label: PRINT_PAPERS[p].label }))}
                hint={paper?.note}
                disabled={!canManage}
              />
              <Field label="Windows printer name (optional hint)" name="templatePrinterName" value={draft.printerName} onChange={(v) => setDraft({ ...draft, printerName: v })} placeholder="e.g. TVS RP 3230 — counter" hint="Shown as a reminder; the browser print dialog always chooses the actual Windows printer/driver." disabled={!canManage} />
              <div className="print-number-row">
                <Field label="Copies (1–5)" name="templateCopies" type="number" value={String(draft.copies)} onChange={(v) => setDraft({ ...draft, copies: Math.max(1, Math.min(5, Number(v) || 1)) })} disabled={!canManage} />
                <Field label="Top margin (mm)" name="marginTop" type="number" value={String(draft.marginTopMm)} onChange={(v) => setDraft({ ...draft, marginTopMm: Math.max(0, Math.min(40, Number(v) || 0)) })} disabled={!canManage} />
                <Field label="Right margin (mm)" name="marginRight" type="number" value={String(draft.marginRightMm)} onChange={(v) => setDraft({ ...draft, marginRightMm: Math.max(0, Math.min(40, Number(v) || 0)) })} disabled={!canManage} />
                <Field label="Bottom margin (mm)" name="marginBottom" type="number" value={String(draft.marginBottomMm)} onChange={(v) => setDraft({ ...draft, marginBottomMm: Math.max(0, Math.min(40, Number(v) || 0)) })} disabled={!canManage} />
                <Field label="Left margin (mm)" name="marginLeft" type="number" value={String(draft.marginLeftMm)} onChange={(v) => setDraft({ ...draft, marginLeftMm: Math.max(0, Math.min(40, Number(v) || 0)) })} disabled={!canManage} />
              </div>
              {draft.documentType !== 'receipt' ? (
                <fieldset className="print-columns-fieldset">
                  <legend>Item / ledger columns (printed in this order)</legend>
                  <p className="cell-muted">Check the columns the stockist format needs. The physical-mm preview updates below. Keep long forms to fewer columns on 10×6 paper.</p>
                  <div className="print-checkbox-grid">
                    {columnsForType.map((c) => {
                      const checked = draft.columns.includes(c.key)
                      return (
                        <label key={c.key} className="print-checkbox">
                          <input
                            type="checkbox"
                            name={`column-${c.key}`}
                            checked={checked}
                            disabled={!canManage}
                            onChange={(e) => {
                              const next = e.target.checked ? [...draft.columns, c.key] : draft.columns.filter((k) => k !== c.key)
                              // Keep the canonical column order for deterministic output.
                              const ordered = columnsForType.map((col) => col.key).filter((k) => next.includes(k))
                              setDraft({ ...draft, columns: ordered })
                            }}
                          />
                          <span><strong>{c.label}</strong>{c.description ? <span className="cell-muted"> — {c.description}</span> : null}</span>
                        </label>
                      )
                    })}
                  </div>
                </fieldset>
              ) : (
                <p className="cell-muted">Receipt layouts use the existing counter-receipt renderer (item, batch/expiry, qty, rate, tax, total, tenders); columns are not configurable for receipts. Paper, copies and margins apply.</p>
              )}
              {optionsForType.length > 0 && (
                <fieldset className="print-columns-fieldset">
                  <legend>Print options</legend>
                  <div className="print-checkbox-grid">
                    {optionsForType.map((o) => (
                      <label key={o.key} className="print-checkbox">
                        <input
                          type="checkbox"
                          name={`option-${o.key}`}
                          checked={DraftOption(draft, o.key)}
                          disabled={!canManage}
                          onChange={(e) => setDraft({ ...draft, options: { ...draft.options, [o.key]: e.target.checked } })}
                        />
                        <span><strong>{o.label}</strong><span className="cell-muted"> — {o.description}</span></span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              <div className="print-editor-flags">
                <CheckboxField label="Default template for this document type" name="templateDefault" checked={draft.isDefault} onChange={(v) => setDraft({ ...draft, isDefault: v })} hint="One default per document type; the previous default is demoted automatically." />
                <button type="button" className="btn btn-secondary btn-sm" disabled={!canManage || saving} data-testid="reset-template-draft" onClick={() => setDraft(draft.id ? draftFromTemplate(templates.find((t) => t.id === draft.id) ?? ({ ...draft, columns: draft.columns, options: draft.options } as PrintTemplate)) : draftForDocumentType(draft.documentType))}>
                  Reset unsaved changes
                </button>
              </div>
              <Field label="Template notes (optional)" name="templateNotes" value={draft.notes} onChange={(v) => setDraft({ ...draft, notes: v })} placeholder="e.g. owner trial 10×12; 3 copies — original, office, transport" disabled={!canManage} />
              <div className="print-editor-actions">
                <button type="button" className="btn btn-primary" data-testid="save-template-button" disabled={!canManage || saving} onClick={() => void saveDraft()}>
                  {saving ? <Spinner size={16} /> : <Icon name="check" size={16} />} {draft.id ? 'Save template' : 'Create template'}
                </button>
                {draft.id && !draft.isBuiltin && canManage && (
                  <button type="button" className="btn btn-secondary" data-testid="delete-template-editor" onClick={() => { const t = templates.find((x) => x.id === draft.id); if (t) void deleteDraftTemplate(t) }}>
                    Delete template
                  </button>
                )}
                {draft.isDefault && <StatusPill tone="good">Default for {docTypeLabel(draft.documentType)}</StatusPill>}
                {draft.isBuiltin && <StatusPill tone="neutral">Built-in — editable, not deletable</StatusPill>}
              </div>
            </div>

            <div className="print-editor-preview">
              <div className="print-subhead">
                <h3>Physical-mm preview</h3>
                {paper && <StatusPill tone="info">{paper.shortLabel}{paper.heightMm !== null ? ` · ${paper.widthMm} × ${paper.heightMm} mm` : ` · ${paper.widthMm} mm roll`}</StatusPill>}
              </div>
              <p className="cell-muted">Sample synthetic document. Shown at CSS 96 dpi (1 mm ≈ 3.78 px), close to physical size; confirm on a trial print.</p>
              {previewError && <Alert tone="error" title="Preview could not be rendered">{previewError}</Alert>}
              {previewLoading && <p className="cell-muted"><Spinner size={14} /> rendering…</p>}
              {preview && (
                <>
                  <div className="print-preview-meta" data-testid="template-preview-meta">
                    <span><strong>{preview.paper.label}</strong> · {preview.copies} cop{preview.copies === 1 ? 'y' : 'ies'}</span>
                    <span className="print-ruler" aria-hidden="true"><span className="print-ruler-bar" /> 10 mm</span>
                  </div>
                  <iframe title="Template preview" className="print-preview-frame print-template-preview-frame" data-testid="template-preview-frame" srcDoc={preview.html} />
                </>
              )}
              {!preview && !previewError && !previewLoading && <OpsEmpty icon="eye" title="Preview appears here">Adjust name, paper, copies, margins or columns; the sample preview updates automatically.</OpsEmpty>}
            </div>
          </div>
        </section>
      )}
    </div>
  )
}

function DraftOption(draft: DraftTemplate, key: string): boolean {
  return Boolean(draft.options[key])
}

function HistoryTab({ allowedDocTypes, onOpenToReprint }: { allowedDocTypes: typeof PRINT_DOCUMENT_TYPES; onOpenToReprint: (documentType: PrintDocumentType, documentId: string) => void }) {
  const [documentType, setDocumentType] = useState('')
  const [status, setStatus] = useState('')
  const [tick, setTick] = useState(0)
  const path = `/print/attempts?limit=60${documentType ? `&documentType=${documentType}` : ''}${status ? `&status=${status}` : ''}&t=${tick}`
  const apiState = useApi<{ items: PrintAttempt[]; total: number }>(path)
  const items = apiState.data?.items ?? []
  return (
    <div className="print-history-layout" data-testid="print-history-tab">
      <section className="panel ops-panel">
        <div className="panel-heading">
          <div>
            <h2>Print attempt history</h2>
            <p className="panel-sub">Every print and reprint attempt is appended here with the template, paper, copies, actor, reason and staff-confirmed status. Printing is never a business posting — the invoice, stock and ledger stay unchanged.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setTick((t) => t + 1)}><Icon name="search" size={15} /> Refresh</button>
        </div>
        <div className="print-filter-row">
          <SelectField
            label="Document type"
            name="historyDocType"
            value={documentType}
            onChange={(v) => setDocumentType(v)}
            options={[{ value: '', label: 'All document types' }, ...allowedDocTypes.map((d) => ({ value: d.value, label: d.label }))]}
          />
          <SelectField
            label="Status"
            name="historyStatus"
            value={status}
            onChange={(v) => setStatus(v)}
            options={[
              { value: '', label: 'All statuses' },
              { value: 'prepared', label: 'Prepared' },
              { value: 'attempted', label: 'Dialog opened — confirm' },
              { value: 'confirmed', label: 'Confirmed printed' },
              { value: 'failed', label: 'Failed / paper out' },
            ]}
          />
        </div>
        <Alert tone="info" title="What the browser can and cannot record">
          {PRINT_BROWSER_LIMIT_NOTE}
        </Alert>
        {apiState.error && <Alert tone="error" title="Print history could not be loaded">{apiState.error}</Alert>}
        {apiState.loading && items.length === 0 && <LoadingPanel label="Loading print history…" />}
        {!apiState.loading && items.length === 0 && (
          <OpsEmpty icon="clock" title="No print attempts yet">
            Print a receipt, stockist invoice, challan, order or collection statement from the “Print & reprint” tab; each attempt appears here.
          </OpsEmpty>
        )}
        {items.length > 0 && (
          <div className="table-wrap">
            <table className="data-table print-attempt-table" data-testid="print-history-table">
              <caption>Print and reprint attempts, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Document</th>
                  <th scope="col">Template / paper</th>
                  <th scope="col">Copies</th>
                  <th scope="col">Action</th>
                  <th scope="col">Status</th>
                  <th scope="col">By</th>
                  <th scope="col">Reason / failure</th>
                  <th scope="col">Open</th>
                </tr>
              </thead>
              <tbody>
                {items.map((a) => (
                  <tr key={a.id} data-testid="print-history-row">
                    <td>{timeLabel(a.createdAt)}</td>
                    <td><strong>{a.documentNo ?? '—'}</strong><div className="cell-muted">{docTypeLabel(a.documentType)}{a.documentDate ? ` · ${a.documentDate}` : ''}{a.reprintOf ? ' · reprint' : ''}</div></td>
                    <td>{a.templateName}<div className="cell-muted">{PRINT_PAPERS[a.paper]?.label ?? a.paper}</div></td>
                    <td>{a.copies}</td>
                    <td>{a.action === 'reprint' ? `Reprint (#${a.attemptNo})` : `Print (#${a.attemptNo})`}</td>
                    <td><StatusPill tone={statusTone(a.status)}>{PRINT_STATUS_LABELS[a.status]}</StatusPill></td>
                    <td>{a.actorName ?? '—'}</td>
                    <td>{a.failureReason ?? a.reason ?? '—'}</td>
                    <td>
                      <button type="button" className="text-button" data-testid="history-open-reprint" onClick={() => onOpenToReprint(a.documentType, a.documentId)}>Open to reprint</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {apiState.data && <p className="cell-muted">Showing {items.length} of {apiState.data.total} attempt(s). History is store-scoped; only print-enabled roles (or auditors) can read it.</p>}
      </section>
    </div>
  )
}

function ScannerTab({ permissions }: { permissions: string[] }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ScanResult | null>(null)
  const [error, setError] = useState('')
  const [chosenProduct, setChosenProduct] = useState<ScanProductHit | null>(null)
  const [manualQuery, setManualQuery] = useState('')
  const [manualSubmitted, setManualSubmitted] = useState('')
  const [historyTick, setHistoryTick] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const manualRef = useRef<HTMLInputElement>(null)
  const historyApi = useApi<{ items: ScanHistoryItem[]; total: number }>(`/scan/history?limit=10&t=${historyTick}`)
  const manualApi = useApi<{ items: ProductRow[]; total: number }>(manualSubmitted ? `/products?status=active&limit=8&q=${encodeURIComponent(manualSubmitted)}` : null)

  useEffect(() => {
    // The scan box owns keyboard focus when the Scanner tab is open (keyboard-wedge ready).
    const timer = window.setTimeout(() => inputRef.current?.focus(), 80)
    return () => window.clearTimeout(timer)
  }, [])

  function focusScanner(select = true) {
    const el = inputRef.current
    if (!el) return
    el.focus()
    if (select) el.select()
  }

  async function resolve(raw: string) {
    const value = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim()
    if (!value) {
      setError('Scan or type a barcode or internal label code first.')
      focusScanner()
      return
    }
    setBusy(true)
    setError('')
    setChosenProduct(null)
    try {
      const res = await api<ScanResult>('/scan/resolve', { method: 'POST', body: { code: value } })
      setResult(res)
      setCode('')
      setHistoryTick((t) => t + 1)
      window.setTimeout(() => focusScanner(false), 30)
    } catch (e) {
      setError(errorMessage(e))
      setResult(null)
      focusScanner()
    } finally {
      setBusy(false)
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    void resolve(code)
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    // Wedge scanners usually end with Enter (CR). Some send Tab: treat a non-empty Tab as submit too.
    if (event.key === 'Tab' && code.trim()) {
      event.preventDefault()
      void resolve(code)
    }
  }

  const chosenFromSuggestions = chosenProduct
  const label = result?.label as Record<string, any> | undefined
  const labelLot = (label?.lot ?? null) as Record<string, any> | null
  const candidateLots = (label?.candidateLots ?? []) as Array<Record<string, any>>

  return (
    <div className="print-scanner-layout" data-testid="scanner-tab">
      <section className="panel ops-panel print-scanner-panel" data-testid="scanner-panel">
        <div className="panel-heading">
          <div>
            <h2>Keyboard-wedge scanner</h2>
            <p className="panel-sub">A keyboard-wedge scanner types the barcode and presses Enter. Keep this box focused, scan a manufacturer barcode or an internal PSKU-/PLOT- label, and the code is resolved locally on this PC — no internet needed. Resolution selects nothing and creates no sale or stock movement.</p>
          </div>
          <StatusPill tone="info">Focused input · Enter or Tab ends a scan</StatusPill>
        </div>
        <form className="print-scan-form" onSubmit={onSubmit}>
          <label className="print-scan-label" htmlFor="print-scan-input">Scan barcode or label</label>
          <div className="print-scan-row">
            <input
              id="print-scan-input"
              ref={inputRef}
              data-testid="scanner-input"
              name="scannerCode"
              className="print-scan-input"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Scan here, or type a barcode / PSKU-… / PLOT-… and press Enter"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              inputMode="text"
              aria-describedby="print-scan-help"
              disabled={busy}
            />
            <button type="submit" className="btn btn-primary" data-testid="scanner-submit" disabled={busy}>
              {busy ? <Spinner size={16} /> : <Icon name="scanner" size={16} />} Resolve code
            </button>
            <button type="button" className="btn btn-secondary" data-testid="scanner-clear" onClick={() => { setCode(''); setResult(null); setError(''); setChosenProduct(null); focusScanner() }}>
              Clear
            </button>
          </div>
          <p id="print-scan-help" className="cell-muted">The scan box keeps focus after each scan. Internal label codes resolve through the INV-07 label rules; manufacturer barcodes must match exactly. Unknown codes never select a product — use “Scan again” or search by name in the recovery panel.</p>
        </form>
        {error && <Alert tone="error" title="Scan could not be resolved">{error}</Alert>}
        {!permissions.includes('catalog.read') && <Alert tone="warning" title="Scanner lookup not available">Your role needs catalog.read to resolve scanned codes.</Alert>}

        {result && (
          <div className={`print-scan-result print-scan-${result.kind}`} data-testid="scanner-result" data-result-kind={result.kind}>
            {result.kind === 'product' && result.product && (
              <>
                <div className="print-scan-result-head">
                  <h3>Barcode matched one product</h3>
                  <StatusPill tone="good">Exact barcode match</StatusPill>
                </div>
                <ProductIdentity product={result.product} />
                <p className="print-scan-msg">{result.message} Nothing was billed by this lookup.</p>
                <div className="print-scan-actions">
                  <button type="button" className="btn btn-secondary btn-sm" data-testid="scanner-scan-again" onClick={() => focusScanner()}>Scan next code</button>
                </div>
              </>
            )}
            {result.kind === 'ambiguous' && (
              <>
                <div className="print-scan-result-head">
                  <h3>Shared barcode — choose the intended product</h3>
                  <StatusPill tone="warn">Explicit choice required</StatusPill>
                </div>
                <p className="print-scan-msg">{result.message}</p>
                <ul className="print-scan-choices">
                  {(result.items ?? []).map((item) => (
                    <li key={item.productId} data-testid="scanner-ambiguous-item">
                      <ProductIdentity product={item} />
                      <button type="button" className="btn btn-secondary btn-sm" data-testid="scanner-choose-product" onClick={() => { setChosenProduct(item); focusScanner() }}>Choose this variant</button>
                    </li>
                  ))}
                </ul>
                {chosenFromSuggestions && <Alert tone="success" title="Chosen variant">Selected {chosenFromSuggestions.name} {chosenFromSuggestions.strength ?? ''} · {chosenFromSuggestions.packLabel}. Confirm the physical pack before billing.</Alert>}
                <div className="print-scan-actions">
                  <button type="button" className="btn btn-secondary btn-sm" data-testid="scanner-scan-again" onClick={() => focusScanner()}>Scan again</button>
                </div>
              </>
            )}
            {result.kind === 'label' && result.product && (
              <>
                <div className="print-scan-result-head">
                  <h3>Internal label resolved{label?.level === 'lot' ? ' to the exact lot' : ' to the product (confirm lot)'}</h3>
                  <StatusPill tone={label?.level === 'lot' ? 'good' : 'info'}>{label?.level === 'lot' ? 'Lot label' : 'SKU label'}</StatusPill>
                </div>
                <ProductIdentity product={result.product} />
                {label?.level === 'lot' && labelLot ? (
                  <div className="print-scan-lot" data-testid="scanner-lot-detail">
                    <strong>Batch {labelLot.batchNo ?? '—'}</strong> · Expiry {labelLot.expiryDate ?? '—'} · MRP {formatMoney(labelLot.mrpPaise ?? 0)} · Rack {labelLot.rackDisplay ?? '—'} · Saleable {labelLot.saleableBase ?? 0}
                  </div>
                ) : (
                  <div className="print-scan-lot" data-testid="scanner-lot-candidates">
                    <strong>This SKU label does not select a lot.</strong> Confirm the physical pack and batch; candidate lots:
                    <ul>
                      {candidateLots.slice(0, 6).map((lot) => (
                        <li key={lot.id}>{lot.batchNo ?? '—'} · exp {lot.expiryDate ?? '—'} · MRP {formatMoney(lot.mrpPaise ?? 0)} · saleable {lot.saleableBase ?? 0}</li>
                      ))}
                    </ul>
                  </div>
                )}
                <p className="print-scan-msg">{result.message}</p>
                <div className="print-scan-actions">
                  <button type="button" className="btn btn-secondary btn-sm" data-testid="scanner-scan-again" onClick={() => focusScanner()}>Scan next code</button>
                </div>
              </>
            )}
            {result.kind === 'unknown' && (
              <div className="print-scan-recovery" data-testid="scanner-recovery">
                <div className="print-scan-result-head">
                  <h3>Unknown code — nothing was selected</h3>
                  <StatusPill tone="bad">Unknown code</StatusPill>
                </div>
                <p className="print-scan-msg" data-testid="scanner-unknown-message">{result.message}</p>
                <p className="print-scan-code">Code scanned: <code>{result.code}</code></p>
                {result.suggestions && result.suggestions.length > 0 && (
                  <>
                    <p className="print-scan-msg">Possible matches by name (not selected):</p>
                    <ul className="print-scan-suggestions">
                      {result.suggestions.map((s) => (
                        <li key={s.productId}>
                          <button type="button" className="text-button" data-testid="scanner-suggestion" onClick={() => { setManualQuery(s.name); setManualSubmitted(s.name); manualRef.current?.focus() }}>
                            {s.name} {s.strength ?? ''} · {s.skuCode} · {s.packLabel}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}
                <div className="print-scan-actions">
                  <button type="button" className="btn btn-primary btn-sm" data-testid="scanner-scan-again" onClick={() => focusScanner()}>
                    <Icon name="scanner" size={14} /> Scan again
                  </button>
                  <button type="button" className="btn btn-secondary btn-sm" data-testid="scanner-search-by-name" onClick={() => manualRef.current?.focus()}>
                    <Icon name="search" size={14} /> Search by name instead
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {result?.kind === 'unknown' && (
          <div className="print-scan-manual" data-testid="scanner-manual-search">
            <h3>Recovery: search by product name or SKU</h3>
            <form
              className="print-search-form"
              onSubmit={(e) => {
                e.preventDefault()
                setChosenProduct(null)
                setManualSubmitted(manualQuery.trim())
              }}
            >
              <input
                ref={manualRef}
                data-testid="scanner-manual-input"
                name="scannerManualQuery"
                className="print-scan-input print-scan-manual-input"
                value={manualQuery}
                onChange={(e) => setManualQuery(e.target.value)}
                placeholder="Product name, SKU or barcode"
                autoComplete="off"
                spellCheck={false}
                aria-label="Search products by name or SKU"
              />
              <button type="submit" className="btn btn-secondary" data-testid="scanner-manual-submit"><Icon name="search" size={15} /> Search</button>
            </form>
            {manualApi.error && <Alert tone="error" title="Product search failed">{manualApi.error}</Alert>}
            {manualApi.loading && <p className="cell-muted"><Spinner size={14} /> Searching…</p>}
            {manualSubmitted && !manualApi.loading && (manualApi.data?.items?.length ?? 0) === 0 && <p className="cell-muted">No product matches “{manualSubmitted}”. Check the spelling or create the product first.</p>}
            {(manualApi.data?.items ?? []).length > 0 && (
              <ul className="print-scan-choices">
                {manualApi.data!.items.map((p) => (
                  <li key={p.id} data-testid="scanner-manual-result">
                    <div>
                      <strong>{p.name}</strong> {p.strength ?? ''} <span className="cell-muted">{p.skuCode} · {p.packLabel}{p.barcode ? ` · ${p.barcode}` : ''}</span>
                    </div>
                    <button type="button" className="btn btn-secondary btn-sm" data-testid="scanner-choose-manual" onClick={() => setChosenProduct({ productId: p.id, skuCode: p.skuCode, name: p.name, strength: p.strength, packLabel: p.packLabel, barcode: p.barcode, category: null, matchType: 'manual', totalSaleable: 0 })}>
                      Select product
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {chosenFromSuggestions && chosenFromSuggestions.matchType === 'manual' && (
              <Alert tone="success" title="Product selected from manual search">
                {chosenFromSuggestions.name} {chosenFromSuggestions.strength ?? ''} · {chosenFromSuggestions.skuCode}. This is a selection only — confirm pack/batch and bill it from Counter billing.
              </Alert>
            )}
          </div>
        )}
      </section>

      <section className="panel ops-panel print-scan-history-panel" data-testid="scanner-history-panel">
        <div className="panel-heading">
          <div>
            <h2>Recent scans</h2>
            <p className="panel-sub">Resolved labels, barcodes and unknown codes from the audit trail. This is a recovery aid, not a stock or sale record.</p>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={() => setHistoryTick((t) => t + 1)}><Icon name="search" size={15} /> Refresh</button>
        </div>
        {historyApi.error && <Alert tone="error" title="Scan history could not be loaded">{historyApi.error}</Alert>}
        {(historyApi.data?.items ?? []).length === 0 ? (
          <OpsEmpty icon="scanner" title="No scans recorded yet">Scan a barcode or label above to test the keyboard-wedge input and unknown-code recovery.</OpsEmpty>
        ) : (
          <div className="table-wrap">
            <table className="data-table print-scan-history-table" data-testid="scanner-history-table">
              <caption>Recent scanner resolutions and unknown codes</caption>
              <thead>
                <tr><th scope="col">When</th><th scope="col">Result</th><th scope="col">Code</th><th scope="col">Product</th><th scope="col">By</th></tr>
              </thead>
              <tbody>
                {historyApi.data!.items.map((item) => (
                  <tr key={item.id} data-testid="scanner-history-row">
                    <td>{timeLabel(item.createdAt)}</td>
                    <td>{item.kind === 'unknown' ? <StatusPill tone="bad">Unknown</StatusPill> : item.kind === 'ambiguous' ? <StatusPill tone="warn">Shared barcode</StatusPill> : item.kind === 'label' ? <StatusPill tone="good">Label</StatusPill> : <StatusPill tone="good">Barcode</StatusPill>}</td>
                    <td><code>{item.code}</code></td>
                    <td>{item.productName ?? '—'}<div className="cell-muted">{item.detail ?? ''}</div></td>
                    <td>{item.actorName ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="print-limit-inline cell-muted">No sale, stock movement, reservation or label print is created by scanning here. Physical keyboard-wedge hardware speed and code suffix behaviour (Enter vs Tab) must be confirmed with the shop scanner; this page accepts both.</p>
      </section>
    </div>
  )
}

function ProductIdentity({ product }: { product: ScanProductHit }) {
  return (
    <div className="print-scan-product" data-testid="scanner-product">
      <div className="print-scan-product-name"><strong>{product.name}</strong> {product.strength ?? ''}</div>
      <div className="cell-muted">{product.skuCode} · {product.packLabel}{product.barcode ? ` · barcode ${product.barcode}` : ''}{product.category ? ` · ${product.category}` : ''}</div>
    </div>
  )
}
