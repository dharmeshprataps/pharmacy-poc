/**
 * PUR-08 — desktop-local OCR and PDF text-extraction fallback.
 *
 * The Windows host can extract a supplier invoice from a PDF/PNG/JPEG without
 * any WAN or cloud service:
 *   1. A text PDF is read directly: the minimal PDF parser lifts positioned
 *      text blocks from its content streams (no OCR guess, confidence 1.0) and
 *      feeds them through the SAME supplier-table parser used for Android scans.
 *   2. A scanned PDF (no text layer) or a PNG/JPEG runs the bundled CPU-only
 *      bitmap OCR engine one page at a time.
 *   3. Output is a normal `ocr_scans` record (sourceChannel `usb`, encrypted
 *      original file, positioned blocks/evidence, low-confidence/missing-field
 *      review issues) — so the existing scanner review workspace, reviewed-row
 *      confirmation and create-draft/purchase validation are reused unchanged.
 *      Desktop extraction NEVER creates a purchase/stock/ledger row.
 *
 * Scheduling: a small bounded in-process worker (`DesktopExtractionRunner`)
 * runs at most ONE extraction at a time and yields to the event loop between
 * stages/pages (optional `PHARMACY_DESKTOP_OCR_PACE_MS` pacing for benchmark
 * and concurrency tests). HTTP checkout keeps serving while a job runs; a
 * job is cancellable between cooperative steps and cancellation can never
 * auto-post or create a draft. This is not an OS worker thread: if a future
 * real OCR engine (Tesseract/Windows OCR) is plugged into the same
 * `extractDesktopSource` seam and its CPU pages are long, it should move to a
 * worker_thread/child process. The synthetic-only bitmap engine is fast and
 * deterministic and is explicitly not a real-scanner accuracy claim.
 *
 * Persistence: `desktop_extract_jobs` (branch-local migration v9 placeholder)
 * holds status/stage/progress/diagnostics/versioned evidence; the original
 * bytes live encrypted in `attachments` (kind `desktop_invoice_source`). A job
 * left queued/running by a dead process is recovered as failed
 * (`WORKER_RESTARTED`, retryable) when the queue is next read.
 */
import type { Db } from '../db'
import { newId, toJson, fromJson, withImmediate, sha256Hex } from '../db'
import type { Actor, ServiceContext } from '../context'
import { AppError, badRequest, conflict, notFound, unprocessable } from '../../shared/errors'
import { writeAudit } from '../audit'
import { getAttachmentMeta, readAttachmentBytes, saveAttachment } from './attachments'
import { rolesForUserStore } from '../auth'
import { listPermissions, type Permission } from '../../shared/permissions'
import {
  intakeScan,
  normalizeScanPayload,
  parseOcrScan,
  type IntakeScanOptions,
  type OcrPageInput,
  type OcrScanPayloadInput,
} from './ocr'
import type { ValidationIssue } from './purchasing'
import { extractPdf, PDF_TEXT_ENGINE_VERSION } from './desktop-ocr/pdf'
import { ocrBitmap, decodeImageToGray, BITMAP_OCR_VERSION, BITMAP_LOW_CONFIDENCE, type BitmapOcrBlock } from './desktop-ocr/bitmap'
import { DesktopExtractError } from './desktop-ocr/errors'

export const DESKTOP_OCR_EVIDENCE_VERSION = 1
export const DESKTOP_SOURCE_MAX_BYTES = 8 * 1024 * 1024
const DESKTOP_ALLOWED_MIME = new Set(['application/pdf', 'image/png', 'image/jpeg'])

const ENGINE_PDF_TEXT = PDF_TEXT_ENGINE_VERSION
const ENGINE_PDF_IMAGE_OCR = 'pdf-image-ocr-v1'
const ENGINE_BITMAP_OCR = BITMAP_OCR_VERSION

const ENGINE_SCAN_KEY: Record<string, string> = {
  [ENGINE_PDF_TEXT]: 'pdftext1',
  [ENGINE_PDF_IMAGE_OCR]: 'pdfimageocr1',
  [ENGINE_BITMAP_OCR]: 'bitmapocr1',
}

export type DesktopJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
export type DesktopJobMode = 'auto' | 'text' | 'ocr'

export interface DesktopJobRow {
  id: string
  store_id: string
  filename: string
  mime: string
  size_bytes: number
  source_sha256: string
  source_attachment_id: string | null
  mode: DesktopJobMode
  status: DesktopJobStatus
  stage: string
  progress_pct: number
  pages_total: number
  pages_done: number
  engine: string | null
  evidence_version: number
  scan_id: string | null
  scan_record_id: string | null
  review_required: number
  result_json: string | null
  error_code: string | null
  error_message: string | null
  diagnostics_json: string
  retry_of: string | null
  cancel_requested: number
  requested_by: string
  created_at: string
  started_at: string | null
  finished_at: string | null
  updated_at: string
  cancelled_by: string | null
  cancelled_at: string | null
}

export interface CreateDesktopJobInput {
  filename: string
  mime?: string | null
  contentBase64: string
  mode?: DesktopJobMode
}

class DesktopJobCancelled extends Error {
  constructor() {
    super('desktop extraction cancelled')
    this.name = 'DesktopJobCancelled'
  }
}

// ---------------------------------------------------------------------------
// Permissions / actors / helpers
// ---------------------------------------------------------------------------

function assertAnyPermission(ctx: ServiceContext, permissions: Permission[]): void {
  if (!permissions.some((p) => ctx.actor.permissions.has(p))) {
    throw new AppError(403, 'FORBIDDEN', `Missing permission: one of ${permissions.join(', ')}`, { permissions })
  }
}

function actorForJobUser(db: Db, storeId: string, userId: string): Actor | null {
  const user = db.prepare('SELECT id, username, display_name, active FROM users WHERE id = ?').get(userId) as
    | { id: string; username: string; display_name: string; active: number }
    | undefined
  if (!user || !user.active) return null
  if (!db.prepare('SELECT 1 AS ok FROM user_stores WHERE user_id = ? AND store_id = ?').get(userId, storeId)) return null
  const roles = rolesForUserStore(db, userId, storeId)
  return {
    userId: user.id,
    username: user.username,
    displayName: user.display_name,
    storeId,
    roles,
    permissions: new Set(listPermissions(roles)),
    sessionId: `desktop-job:${userId}`,
  }
}

function getJobRow(db: Db, storeId: string, id: string): DesktopJobRow {
  const row = db.prepare('SELECT * FROM desktop_extract_jobs WHERE id = ? AND store_id = ?').get(id, storeId) as unknown as DesktopJobRow | undefined
  if (!row) throw notFound('Desktop extraction job')
  return row
}

function getJobRowById(db: Db, id: string): DesktopJobRow | undefined {
  return db.prepare('SELECT * FROM desktop_extract_jobs WHERE id = ?').get(id) as unknown as DesktopJobRow | undefined
}

function paceMs(): number {
  const raw = Number(process.env.PHARMACY_DESKTOP_OCR_PACE_MS ?? '0')
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.min(2000, Math.trunc(raw))
}

function staleAfterMs(): number {
  const raw = Number(process.env.PHARMACY_DESKTOP_OCR_STALE_MS ?? '120000')
  if (!Number.isFinite(raw) || raw < 1000) return 120000
  return Math.trunc(raw)
}

async function cooperativeYield(): Promise<void> {
  const wait = paceMs()
  await new Promise<void>((resolve) => setTimeout(resolve, wait))
  await new Promise<void>((resolve) => setImmediate(resolve))
}

function inferMime(filename: string, declared: string | null | undefined): string {
  const m = String(declared ?? '').trim().toLowerCase()
  if (m === 'image/jpg') return 'image/jpeg'
  if (m) return m
  const lower = filename.toLowerCase()
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  return ''
}

function dedupeScanId(engine: string, sourceSha256: string): string {
  const key = ENGINE_SCAN_KEY[engine] ?? 'desktop'
  return `desktop-${key}-${sourceSha256.slice(0, 16)}`
}

function normaliseMode(value: unknown): DesktopJobMode {
  if (value === undefined || value === null || value === '') return 'auto'
  if (value === 'auto' || value === 'text' || value === 'ocr') return value
  throw badRequest('INVALID_EXTRACTION_MODE', 'mode must be auto, text or ocr')
}

// ---------------------------------------------------------------------------
// Public job view
// ---------------------------------------------------------------------------

export function publicDesktopJob(row: DesktopJobRow): Record<string, unknown> {
  return {
    id: row.id,
    filename: row.filename,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    sourceSha256: row.source_sha256,
    sourceAttachmentId: row.source_attachment_id,
    mode: row.mode,
    status: row.status,
    stage: row.stage,
    progressPct: row.progress_pct,
    pagesTotal: row.pages_total,
    pagesDone: row.pages_done,
    engine: row.engine,
    evidenceVersion: row.evidence_version,
    scanId: row.scan_id,
    scanRecordId: row.scan_record_id,
    reviewRequired: Boolean(row.review_required),
    retryOf: row.retry_of,
    cancelRequested: Boolean(row.cancel_requested),
    errorCode: row.error_code,
    errorMessage: row.error_message,
    diagnostics: fromJson<Record<string, unknown>>(row.diagnostics_json, {}),
    result: fromJson<Record<string, unknown> | null>(row.result_json, null),
    requestedBy: row.requested_by,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    updatedAt: row.updated_at,
    cancelledAt: row.cancelled_at,
  }
}

// ---------------------------------------------------------------------------
// Extraction pipeline (pure-ish; no DB writes; progress/cancel via hooks)
// ---------------------------------------------------------------------------

interface ExtractionHooks {
  /** Persist stage/progress, yield to the event loop, then throw if cancelled. */
  step(stage: string, progressPct: number, message: string, extra?: { pagesTotal?: number; pagesDone?: number }): Promise<void>
}

export interface ExtractionOutcome {
  engine: string
  textLayer: boolean
  pages: Array<{ pageNumber: number; width: number; height: number; blocks: Array<{ text: string; bbox: { x: number; y: number; w: number; h: number }; confidence: number }> }>
  issues: ValidationIssue[]
  diagnostics: Record<string, unknown>
  pageCount: number
  blockCount: number
  /** True when the extraction produced evidence that needs human exception review. */
  reviewRequired: boolean
  /** No positioned text could be recognised; no scan is created. */
  noScan?: boolean
}

function mapBitmapBlocks(blocks: BitmapOcrBlock[]): Array<{ text: string; bbox: { x: number; y: number; w: number; h: number }; confidence: number }> {
  return blocks.map((b) => ({ text: b.text, bbox: { ...b.bbox }, confidence: b.confidence }))
}

function mapTextBlocks(blocks: Array<{ text: string; bbox: { x: number; y: number; w: number; h: number }; confidence: number }>): Array<{ text: string; bbox: { x: number; y: number; w: number; h: number }; confidence: number }> {
  return blocks.map((b) => ({ text: b.text, bbox: { ...b.bbox }, confidence: b.confidence }))
}

/**
 * Flag low-confidence positioned fields from the parsed rows so the review
 * workspace/scan detail shows them as review exceptions. Missing fields are
 * already raised by the shared parser (ROW_FIELD_MISSING / *REQUIRED).
 */
export function confidenceReviewIssues(parsed: ReturnType<typeof parseOcrScan>['parsed']): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  for (const row of parsed.rows) {
    for (const [field, evidence] of Object.entries(row.evidence)) {
      const confidence = evidence?.confidence
      if (typeof confidence === 'number' && confidence < BITMAP_LOW_CONFIDENCE) {
        issues.push({
          code: 'LOW_CONFIDENCE',
          message: `Field "${field}" was read at ${Math.round(confidence * 100)}% confidence; check it against the source and correct it before verifying this row.`,
          rowNo: row.rowNo,
          field,
          scope: 'line',
          confidence,
        })
        if (issues.length >= 60) return issues
      }
    }
  }
  return issues
}

interface CandidateEval {
  blocks: number
  rows: number
  issues: ValidationIssue[]
  body: ReturnType<typeof parseOcrScan>['parsed']
}

/** Run the shared positioned-block parser over extracted blocks (no DB). */
export function evaluateExtractedPages(
  pages: Array<{ pageNumber: number; width: number; height: number; blocks: Array<{ text: string; bbox: { x: number; y: number; w: number; h: number }; confidence?: number }> }>,
  sourceBytes: Buffer,
  mime: string,
  engine: string,
  sourceSha256: string,
): CandidateEval {
  const totalBlocks = pages.reduce((sum, p) => sum + p.blocks.length, 0)
  if (totalBlocks === 0) {
    // No positioned text at all: never feed an empty page into the scan
    // validator; callers surface OCR_NO_TEXT as a review exception.
    return {
      blocks: 0,
      rows: 0,
      issues: [
        {
          code: 'OCR_NO_TEXT',
          message: 'No printed text could be recognised. The page may be too faded, cropped or not an invoice; retry or enter the bill manually.',
          scope: 'header',
        },
      ],
      body: {
        layoutId: 'generic',
        supplierName: null,
        invoiceNo: null,
        invoiceDate: null,
        declaredTotalPaise: null,
        rows: [],
        totals: { linesSumPaise: null, rowCount: 0 },
        pageCount: pages.length,
      },
    }
  }
  const scanId = dedupeScanId(engine, sourceSha256)
  const payload: OcrScanPayloadInput = {
    schemaVersion: 1,
    scanId,
    sourceChannel: 'usb',
    mime,
    imageBase64: sourceBytes.toString('base64'),
    imageSha256: sourceSha256,
    pages: pages as OcrPageInput[],
  }
  const { normalized } = normalizeScanPayload(payload, 'usb', { allowPdfSource: mime === 'application/pdf', trustedDesktop: true })
  const parsed = parseOcrScan(normalized)
  const blockCount = pages.reduce((sum, p) => sum + p.blocks.length, 0)
  const issues = [...parsed.issues, ...confidenceReviewIssues(parsed.parsed)]
  return { blocks: blockCount, rows: parsed.parsed.rows.length, issues, body: parsed.parsed }
}

/** Strip the image bytes from a payload before handing it to intakeScan (intake re-reads bytes). */
function withoutImage(payload: OcrScanPayloadInput): OcrScanPayloadInput {
  return { ...payload, imageBase64: '' }
}

/**
 * Pure extraction seam: takes the source bytes + job metadata and returns
 * versioned positioned evidence. Exported for unit tests/benchmark.
 */
export async function extractDesktopSource(
  job: Pick<DesktopJobRow, 'id' | 'filename' | 'mime' | 'mode' | 'source_sha256'>,
  bytes: Buffer,
  hooks: ExtractionHooks,
): Promise<ExtractionOutcome> {
  const mime = job.mime
  const sourceSha = job.source_sha256
  const diagnostics: Record<string, unknown> = { filename: job.filename, mime, sizeBytes: bytes.length, sourceSha256: sourceSha, mode: job.mode }

  if (mime === 'application/pdf') {
    await hooks.step('reading', 5, 'Reading PDF text layer…')
    const pdf = extractPdf(bytes)
    diagnostics.pdf = {
      pageCount: pdf.pageCount,
      textChars: pdf.textChars,
      hasTextLayer: pdf.hasTextLayer,
      embeddedImages: pdf.images.length,
      parserDiagnostics: pdf.diagnostics,
    }
    await hooks.step('extracting', 20, `PDF has ${pdf.pageCount} page(s), ${pdf.textChars} text character(s), ${pdf.images.length} embedded image(s)`, {
      pagesTotal: Math.max(pdf.pageCount, pdf.images.length, 1),
      pagesDone: 0,
    })

    const textPages = pdf.pages.map((p) => ({
      pageNumber: p.pageNumber,
      width: p.width,
      height: p.height,
      blocks: mapTextBlocks(p.blocks),
    }))
    const textBlockCount = textPages.reduce((sum, p) => sum + p.blocks.length, 0)

    if (job.mode !== 'ocr' && textBlockCount > 0) {
      const textEval = evaluateExtractedPages(textPages, bytes, mime, ENGINE_PDF_TEXT, sourceSha)
      if (textEval.rows > 0 || job.mode === 'text' || pdf.images.length === 0) {
        await hooks.step('finalizing', 90, `Parsed ${textEval.rows} row(s) from the PDF text layer`, { pagesTotal: textPages.length, pagesDone: textPages.length })
        return {
          engine: ENGINE_PDF_TEXT,
          textLayer: true,
          pages: textPages,
          issues: textEval.issues,
          diagnostics,
          pageCount: textPages.length,
          blockCount: textBlockCount,
          reviewRequired: textEval.issues.length > 0 || textEval.rows === 0,
        }
      }
      // Text layer exists but was not a recognised supplier table, and an
      // embedded page image exists: automatic OCR fallback below.
      diagnostics.textLayerNotRecognised = { blocks: textBlockCount, rows: 0 }
    }

    if (job.mode === 'text' && textBlockCount === 0) {
      throw new DesktopExtractError(
        'PDF_TEXT_LAYER_EMPTY',
        'This PDF has no extractable text layer (it looks like a scanned image). Retry with OCR fallback or enter the bill manually.',
        { pageCount: pdf.pageCount, textChars: pdf.textChars, embeddedImages: pdf.images.length, hint: 'Retry this job with mode "ocr" (or "auto") to run the local CPU OCR fallback on embedded page images.' },
        true,
      )
    }

    if (job.mode === 'ocr' || pdf.images.length > 0) {
      if (pdf.images.length === 0) {
        throw new DesktopExtractError(
          'PDF_NO_OCR_IMAGE',
          'No supported embedded page image was found in this PDF for local OCR fallback.',
          { pageCount: pdf.pageCount, textChars: pdf.textChars, parserDiagnostics: pdf.diagnostics, hint: 'Export the invoice page as PNG/JPEG and upload it, or enter the bill manually.' },
          true,
        )
      }
      // OCR embedded page images one at a time (bounded; cooperative yields).
      const ocrPages: Array<{ pageNumber: number; width: number; height: number; blocks: Array<{ text: string; bbox: { x: number; y: number; w: number; h: number }; confidence: number }> }> = []
      const ocrDiagnostics: Array<Record<string, unknown>> = []
      let done = 0
      for (const image of pdf.images) {
        await hooks.step('extracting', 25 + Math.round((done / pdf.images.length) * 55), `Running local OCR on embedded page image ${done + 1}/${pdf.images.length}…`, {
          pagesTotal: pdf.images.length,
          pagesDone: done,
        })
        const ocr = ocrBitmap({ width: image.width, height: image.height, data: image.gray })
        ocrPages.push({ pageNumber: image.pageNumber, width: image.width, height: image.height, blocks: mapBitmapBlocks(ocr.blocks) })
        ocrDiagnostics.push({ pageNumber: image.pageNumber, filter: image.filter, ...ocr.diagnostics } as unknown as Record<string, unknown>)
        done += 1
        await hooks.step('extracting', 25 + Math.round((done / pdf.images.length) * 55), `OCR page ${done}/${pdf.images.length} finished`, { pagesTotal: pdf.images.length, pagesDone: done })
      }
      diagnostics.ocr = ocrDiagnostics
      const ocrBlockCount = ocrPages.reduce((sum, p) => sum + p.blocks.length, 0)
      if (ocrBlockCount === 0) {
        await hooks.step('finalizing', 95, 'No printed text was recognised in the embedded page image(s)', { pagesTotal: ocrPages.length, pagesDone: ocrPages.length })
        return {
          engine: ENGINE_PDF_IMAGE_OCR,
          textLayer: false,
          pages: ocrPages,
          issues: [
            {
              code: 'OCR_NO_TEXT',
              message: 'No printed text could be recognised in the scanned PDF pages. The scan may be too faded, cropped or not an invoice; retry with a clearer file or enter the bill manually.',
              scope: 'header',
            },
          ],
          diagnostics,
          pageCount: ocrPages.length,
          blockCount: 0,
          reviewRequired: true,
          noScan: true,
        }
      }
      const ocrEval = evaluateExtractedPages(ocrPages, bytes, mime, ENGINE_PDF_IMAGE_OCR, sourceSha)
      await hooks.step('finalizing', 92, `Parsed ${ocrEval.rows} row(s) from OCR of ${ocrPages.length} embedded image page(s)`, { pagesTotal: ocrPages.length, pagesDone: ocrPages.length })
      return {
        engine: ENGINE_PDF_IMAGE_OCR,
        textLayer: false,
        pages: ocrPages,
        issues: ocrEval.issues,
        diagnostics,
        pageCount: ocrPages.length,
        blockCount: ocrPages.reduce((sum, p) => sum + p.blocks.length, 0),
        reviewRequired: ocrEval.issues.length > 0 || ocrEval.rows === 0,
      }
    }

    // A text layer exists but no rows and no images: keep it as a review
    // exception scan (the parser's LAYOUT_UNRECOGNIZED etc. explain why).
    if (textBlockCount > 0) {
      const textEval = evaluateExtractedPages(textPages, bytes, mime, ENGINE_PDF_TEXT, sourceSha)
      return {
        engine: ENGINE_PDF_TEXT,
        textLayer: true,
        pages: textPages,
        issues: textEval.issues,
        diagnostics,
        pageCount: textPages.length,
        blockCount: textBlockCount,
        reviewRequired: true,
      }
    }
    throw new DesktopExtractError(
      'PDF_NO_TEXT_OR_IMAGE',
      'The PDF has no extractable text layer and no supported embedded page image.',
      { pageCount: pdf.pageCount, parserDiagnostics: pdf.diagnostics, hint: 'Export the page as PNG/JPEG and upload it, or enter the bill manually.' },
      true,
    )
  }

  // PNG / JPEG image: decode and run the local bitmap OCR engine.
  if (mime === 'image/png' || mime === 'image/jpeg') {
    await hooks.step('reading', 10, 'Decoding image…', { pagesTotal: 1, pagesDone: 0 })
    const gray = decodeImageToGray(bytes, mime)
    diagnostics.image = { width: gray.width, height: gray.height }
    await hooks.step('extracting', 35, 'Running local CPU OCR…', { pagesTotal: 1, pagesDone: 0 })
    const ocr = ocrBitmap(gray)
    diagnostics.ocr = ocr.diagnostics
    const pages = [{ pageNumber: 1, width: ocr.width, height: ocr.height, blocks: mapBitmapBlocks(ocr.blocks) }]
    const blockCount = pages[0].blocks.length
    if (blockCount === 0) {
      await hooks.step('finalizing', 95, 'No printed text was recognised', { pagesTotal: 1, pagesDone: 1 })
      return {
        engine: ENGINE_BITMAP_OCR,
        textLayer: false,
        pages,
        issues: [
          {
            code: 'OCR_NO_TEXT',
            message: 'No printed text could be recognised in this image. It may be too faded, cropped or not an invoice; retry with a clearer image or enter the bill manually.',
            scope: 'header',
          },
        ],
        diagnostics,
        pageCount: 1,
        blockCount: 0,
        reviewRequired: true,
        noScan: true,
      }
    }
    const evalResult = evaluateExtractedPages(pages, bytes, mime, ENGINE_BITMAP_OCR, sourceSha)
    await hooks.step('finalizing', 92, `Parsed ${evalResult.rows} row(s) from local OCR`, { pagesTotal: 1, pagesDone: 1 })
    return {
      engine: ENGINE_BITMAP_OCR,
      textLayer: false,
      pages,
      issues: evalResult.issues,
      diagnostics,
      pageCount: 1,
      blockCount,
      reviewRequired: evalResult.issues.length > 0 || evalResult.rows === 0,
    }
  }

  throw new DesktopExtractError('UNSUPPORTED_DESKTOP_FILE', 'Only PDF, PNG and JPEG invoices are supported by desktop extraction', { mime }, false)
}

// ---------------------------------------------------------------------------
// Bounded background runner
// ---------------------------------------------------------------------------

interface RunnerHooksInternal extends ExtractionHooks {
  checkCancelled(): void
}

class DesktopExtractionRunner {
  private readonly queue: string[] = []
  private active: string | null = null
  private readonly activeIds = new Set<string>()
  private readonly db: Db
  private readonly dataDir: string
  private readonly now: () => Date

  constructor(db: Db, dataDir: string, now: () => Date) {
    this.db = db
    this.dataDir = dataDir
    this.now = now
  }

  isActive(jobId: string): boolean {
    return this.active === jobId || this.activeIds.has(jobId)
  }

  isPending(jobId: string): boolean {
    return this.isActive(jobId) || this.queue.includes(jobId)
  }

  removeQueued(jobId: string): void {
    const idx = this.queue.indexOf(jobId)
    if (idx >= 0) this.queue.splice(idx, 1)
  }

  enqueue(jobId: string): void {
    if (this.isPending(jobId)) return
    this.queue.push(jobId)
    this.kick()
  }

  private kick(): void {
    if (this.active) return
    const next = this.queue.shift()
    if (!next) return
    this.active = next
    this.activeIds.add(next)
    setImmediate(() => {
      void this.process(next)
        .catch((error) => {
          console.error(`[desktop-ocr] runner failure for job ${next}:`, error)
        })
        .finally(() => {
          this.activeIds.delete(next)
          this.active = null
          this.kick()
        })
    })
  }

  private update(jobId: string, fields: Record<string, unknown>): void {
    const keys = Object.keys(fields)
    if (keys.length === 0) return
    const sql = `UPDATE desktop_extract_jobs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`
    this.db.prepare(sql).run(...(keys.map((k) => fields[k]) as never[]), jobId)
  }

  private markFailed(job: DesktopJobRow, code: string, message: string, diagnostics: Record<string, unknown>, nowIso: string, retryable = true): void {
    this.update(job.id, {
      status: 'failed',
      stage: 'failed',
      error_code: code,
      error_message: message,
      diagnostics_json: toJson({ ...diagnostics, retryable }),
      finished_at: nowIso,
      updated_at: nowIso,
    })
    writeAudit(this.db, {
      storeId: job.store_id,
      actorUserId: job.requested_by,
      action: 'ocr.desktop.failed',
      entityType: 'desktop_extract_job',
      entityId: job.id,
      after: { filename: job.filename, mode: job.mode, errorCode: code, retryable },
      now: new Date(nowIso),
    })
  }

  private async process(jobId: string): Promise<void> {
    const db = this.db
    const now = this.now
    let job = getJobRowById(db, jobId)
    if (!job || (job.status !== 'queued' && job.status !== 'running')) return

    // Cancelled while queued: mark cancelled without doing any extraction.
    if (job.cancel_requested) {
      const nowIso = now().toISOString()
      withImmediate(db, () => {
        this.update(jobId, {
          status: 'cancelled',
          stage: 'cancelled',
          finished_at: nowIso,
          cancelled_at: job!.cancelled_at ?? nowIso,
          updated_at: nowIso,
        })
        writeAudit(db, {
          storeId: job!.store_id,
          actorUserId: job!.cancelled_by ?? job!.requested_by,
          action: 'ocr.desktop.cancelled',
          entityType: 'desktop_extract_job',
          entityId: jobId,
          after: { filename: job!.filename, stage: 'queued' },
          now: new Date(nowIso),
        })
      })
      return
    }

    const startedIso = now().toISOString()
    this.update(jobId, { status: 'running', stage: 'reading', started_at: job.started_at ?? startedIso, updated_at: startedIso, progress_pct: 2 })
    job = getJobRowById(db, jobId) as DesktopJobRow

    const actor = actorForJobUser(db, job.store_id, job.requested_by)
    if (!actor) {
      this.markFailed(job, 'REQUESTER_UNAVAILABLE', 'The user who requested this extraction is no longer active for this store. Sign in and retry.', {}, now().toISOString(), false)
      return
    }
    const ctx: ServiceContext = { db, actor, now, requestId: `desktop-ocr:${job.id}`, dataDir: this.dataDir }

    const hooks: RunnerHooksInternal = {
      step: async (stage, progressPct, message, extra) => {
        const ts = now().toISOString()
        this.update(jobId, {
          stage,
          progress_pct: Math.max(0, Math.min(99, Math.round(progressPct))),
          updated_at: ts,
          ...(extra?.pagesTotal !== undefined ? { pages_total: extra.pagesTotal } : {}),
          ...(extra?.pagesDone !== undefined ? { pages_done: extra.pagesDone } : {}),
        })
        await cooperativeYield()
        this.checkCancelledFor(jobId)
        void message
      },
      checkCancelled: () => {
        this.checkCancelledFor(jobId)
      },
    }

    const isCancelled = (): boolean => {
      const row = getJobRowById(db, jobId)
      return !row || row.status === 'cancelled' || row.cancel_requested === 1
    }

    try {
      // Load and decrypt the original document (never logged; bound to the job).
      if (!job.source_attachment_id) throw new DesktopExtractError('SOURCE_MISSING', 'The original document for this job is missing', {}, false)
      let bytes: Buffer
      try {
        const meta = getAttachmentMeta(db, job.store_id, job.source_attachment_id)
        bytes = readAttachmentBytes(this.dataDir, meta)
      } catch (error) {
        throw new DesktopExtractError('SOURCE_UNAVAILABLE', 'The stored original document could not be read', { reason: String((error as Error)?.message ?? error).slice(0, 160) }, true)
      }
      if (sha256Hex(bytes) !== job.source_sha256) {
        throw new DesktopExtractError('SOURCE_CORRUPT', 'The stored original document no longer matches its recorded hash', {}, false)
      }
      const outcome = await extractDesktopSource(job, bytes, hooks)

      if (isCancelled()) throw new DesktopJobCancelled()

      // --- Store the result through the shared OCR intake --------------------
      const scanId = dedupeScanId(outcome.engine, job.source_sha256)
      let scanRecordId: string | null = null
      let scanAck: Record<string, unknown> | null = null
      let scanCreationError: string | null = null
      const issueAudit = outcome.issues.map((i) => i.code)
      if (!outcome.noScan) {
        const payload: OcrScanPayloadInput = {
          schemaVersion: 1,
          scanId,
          capturedAt: job.created_at,
          sourceChannel: 'usb',
          mime: job.mime,
          imageBase64: bytes.toString('base64'),
          imageSha256: job.source_sha256,
          pages: outcome.pages as OcrPageInput[],
          desktopExtraction: { engine: outcome.engine, jobId: job.id, evidenceVersion: DESKTOP_OCR_EVIDENCE_VERSION, textLayer: outcome.textLayer },
        }
        try {
          const intakeOptions: IntakeScanOptions = {
            forcedChannel: 'usb',
            sessionPermissions: ['purchase.import', 'ocr.review'],
            extraIssues: outcome.issues,
            originalName: job.filename,
            allowPdfSource: job.mime === 'application/pdf',
            trustedDesktop: true,
          }
          scanAck = intakeScan(ctx, payload, intakeOptions)
          scanRecordId = String(scanAck.scanRecordId ?? '') || null
        } catch (error) {
          if (error instanceof DesktopExtractError) throw error
          // A scanId content conflict (e.g. same engine+source produced different
          // pages) is a real extraction failure; surface diagnostics rather than
          // leaving the job running.
          scanCreationError = error instanceof AppError ? error.code : 'SCAN_CREATE_FAILED'
          throw new DesktopExtractError(
            scanCreationError,
            error instanceof AppError ? error.message : 'The extracted evidence could not be stored as a scan package',
            { reason: String((error as Error)?.message ?? error).slice(0, 200), hint: 'Retry the extraction, or enter the bill manually.' },
            true,
          )
        }
      }

      if (isCancelled()) throw new DesktopJobCancelled()
      const finishedIso = now().toISOString()
      const rowCount = outcome.noScan ? 0 : Number((scanAck && typeof scanAck.rowCount === 'number' ? scanAck.rowCount : 0) || 0)
      const reviewRequired = outcome.reviewRequired || issueAudit.length > 0 || rowCount === 0
      const result = {
        evidenceVersion: DESKTOP_OCR_EVIDENCE_VERSION,
        engine: outcome.engine,
        textLayer: outcome.textLayer,
        mode: job.mode,
        source: { filename: job.filename, mime: job.mime, sizeBytes: job.size_bytes, sha256: job.source_sha256 },
        pageCount: outcome.pageCount,
        blockCount: outcome.blockCount,
        rows: rowCount,
        issues: outcome.issues,
        issueCodes: issueAudit,
        diagnostics: outcome.diagnostics,
        reviewRequired,
        scanId: outcome.noScan ? null : (scanAck?.scanId ?? scanId),
        duplicateScan: Boolean(scanAck?.duplicate),
      }
      withImmediate(db, () => {
        this.update(jobId, {
          status: 'completed',
          stage: 'completed',
          progress_pct: 100,
          pages_total: outcome.pageCount,
          pages_done: outcome.pageCount,
          engine: outcome.engine,
          evidence_version: DESKTOP_OCR_EVIDENCE_VERSION,
          scan_id: outcome.noScan ? null : (scanAck?.scanId ?? scanId),
          scan_record_id: scanRecordId,
          review_required: reviewRequired ? 1 : 0,
          result_json: toJson(result),
          diagnostics_json: toJson(outcome.diagnostics),
          finished_at: finishedIso,
          updated_at: finishedIso,
        })
        writeAudit(db, {
          storeId: job!.store_id,
          actorUserId: job!.requested_by,
          action: 'ocr.desktop.completed',
          entityType: 'desktop_extract_job',
          entityId: jobId,
          after: {
            filename: job!.filename,
            mode: job!.mode,
            engine: outcome.engine,
            textLayer: outcome.textLayer,
            pageCount: outcome.pageCount,
            blockCount: outcome.blockCount,
            rows: rowCount,
            issueCount: issueAudit.length,
            reviewRequired,
            scanId: outcome.noScan ? null : (scanAck?.scanId ?? scanId),
            duplicateScan: Boolean(scanAck?.duplicate),
            evidenceVersion: DESKTOP_OCR_EVIDENCE_VERSION,
          },
          now: new Date(finishedIso),
        })
      })
    } catch (error) {
      if (error instanceof DesktopJobCancelled || isCancelled()) {
        const cancelledIso = now().toISOString()
        withImmediate(db, () => {
          this.update(jobId, {
            status: 'cancelled',
            stage: 'cancelled',
            finished_at: cancelledIso,
            cancelled_at: job!.cancelled_at ?? cancelledIso,
            updated_at: cancelledIso,
          })
          writeAudit(db, {
            storeId: job!.store_id,
            actorUserId: job!.cancelled_by ?? job!.requested_by,
            action: 'ocr.desktop.cancelled',
            entityType: 'desktop_extract_job',
            entityId: jobId,
            after: { filename: job!.filename, stage: 'running' },
            now: new Date(cancelledIso),
          })
        })
        return
      }
      if (error instanceof DesktopExtractError) {
        this.markFailed(job, error.code, error.message, { ...(error.diagnostics ?? {}) }, now().toISOString(), error.retryable)
        return
      }
      if (error instanceof AppError) {
        this.markFailed(job, error.code, error.message, { details: error.details ?? null }, now().toISOString(), false)
        return
      }
      console.error(`[desktop-ocr] unexpected extraction failure for job ${jobId}:`, error)
      this.markFailed(job, 'EXTRACTION_FAILED', 'The local extraction failed unexpectedly. No stock or draft was created; retry or enter the bill manually.', {}, now().toISOString(), true)
    }
  }

  private checkCancelledFor(jobId: string): void {
    const row = getJobRowById(this.db, jobId)
    if (!row || row.status === 'cancelled' || row.cancel_requested === 1) throw new DesktopJobCancelled()
  }
}

const runners = new WeakMap<Db, DesktopExtractionRunner>()

function getRunner(db: Db, dataDir: string, now: () => Date): DesktopExtractionRunner {
  let runner = runners.get(db)
  if (!runner) {
    runner = new DesktopExtractionRunner(db, dataDir, now)
    runners.set(db, runner)
  }
  return runner
}

/**
 * Mark jobs abandoned by a previous process as failed/recoverable.
 *
 * Writer-only: called from job-creating/retrying/cancelling actions (which
 * already need `purchase.import`/`ocr.review`), never from read-only list/get
 * views, so an `ocr.review`/`purchase.read` reader cannot trigger state writes.
 * The audit actor is the job's original requester (system-style recovery), with
 * the acting writer recorded in metadata. Single-process assumption: a live
 * runner is tracked in memory; cross-process coordination is out of scope for
 * the POC (only one local API process owns the SQLite file).
 */
export function recoverStaleDesktopJobs(ctx: ServiceContext): number {
  const db = ctx.db
  const now = ctx.now()
  const runner = getRunner(db, ctx.dataDir, ctx.now)
  const threshold = staleAfterMs()
  const rows = db
    .prepare("SELECT * FROM desktop_extract_jobs WHERE store_id = ? AND status IN ('queued','running')")
    .all(ctx.actor.storeId) as unknown as DesktopJobRow[]
  let recovered = 0
  for (const row of rows) {
    if (runner.isPending(row.id)) continue
    const age = now.getTime() - new Date(row.updated_at).getTime()
    if (age < threshold) continue
    const nowIso = now.toISOString()
    withImmediate(db, () => {
      db.prepare(
        `UPDATE desktop_extract_jobs SET status = 'failed', stage = 'failed', error_code = 'WORKER_RESTARTED',
           error_message = ?, diagnostics_json = ?, finished_at = ?, updated_at = ? WHERE id = ? AND store_id = ? AND status IN ('queued','running')`,
      ).run(
        'The local extraction worker restarted before this job finished. The original document is kept; retry the extraction or enter the bill manually.',
        toJson({ retryable: true, recovered: true, previousStatus: row.status, previousStage: row.stage, hint: 'Retry this job; nothing was drafted or posted.' }),
        nowIso,
        nowIso,
        row.id,
        row.store_id,
      )
      writeAudit(db, {
        storeId: row.store_id,
        // Attribute recovery to the original requester (not the writer who
        // happened to trigger the sweep); record who ran the sweep in metadata.
        actorUserId: row.requested_by,
        action: 'ocr.desktop.failed',
        entityType: 'desktop_extract_job',
        entityId: row.id,
        after: { filename: row.filename, mode: row.mode, errorCode: 'WORKER_RESTARTED', recovered: true },
        metadata: { recoveredBy: ctx.actor.userId, trigger: 'writer_action' },
        now,
      })
    })
    recovered += 1
  }
  return recovered
}

// ---------------------------------------------------------------------------
// Job service API
// ---------------------------------------------------------------------------

function decodeSourceFile(input: { filename: string; mime?: string | null; contentBase64: string }): { filename: string; mime: string; bytes: Buffer; sha256: string } {
  const filename = String(input.filename ?? '').trim().slice(0, 255)
  if (!filename) throw badRequest('VALIDATION_ERROR', 'filename is required')
  const mime = inferMime(filename, input.mime)
  if (!DESKTOP_ALLOWED_MIME.has(mime)) {
    throw badRequest('UNSUPPORTED_DESKTOP_FILE', 'Desktop extraction supports PDF, PNG and JPEG invoice files only', {
      filename,
      mime: mime || null,
      supported: [...DESKTOP_ALLOWED_MIME],
    })
  }
  let raw = String(input.contentBase64 ?? '').trim()
  const idx = raw.indexOf('base64,')
  if (raw.startsWith('data:') && idx >= 0) raw = raw.slice(idx + 7)
  raw = raw.replace(/\s+/g, '')
  if (!raw || !/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) throw badRequest('INVALID_FILE_DATA', 'The file content is not valid base64')
  let bytes: Buffer
  try {
    bytes = Buffer.from(raw, 'base64')
  } catch {
    throw badRequest('INVALID_FILE_DATA', 'The file content is not valid base64')
  }
  if (bytes.length === 0) throw badRequest('EMPTY_SOURCE_FILE', 'The selected file is empty')
  if (bytes.length > DESKTOP_SOURCE_MAX_BYTES) {
    throw new AppError(413, 'DESKTOP_FILE_TOO_LARGE', `Desktop extraction files are limited to ${DESKTOP_SOURCE_MAX_BYTES / 1024 / 1024} MB`, {
      sizeBytes: bytes.length,
      limitBytes: DESKTOP_SOURCE_MAX_BYTES,
    })
  }
  return { filename, mime, bytes, sha256: sha256Hex(bytes) }
}

function insertJobRow(
  db: Db,
  fields: {
    storeId: string
    filename: string
    mime: string
    bytes: Buffer
    sha256: string
    mode: DesktopJobMode
    requestedBy: string
    nowIso: string
    retryOf: string | null
    dataDir: string
  },
): DesktopJobRow {
  const jobId = newId()
  const attachment = saveAttachment(db, {
    storeId: fields.storeId,
    kind: 'desktop_invoice_source',
    refType: 'desktop_extract_job',
    refId: jobId,
    originalName: fields.filename,
    mime: fields.mime,
    bytes: fields.bytes,
    uploadedBy: fields.requestedBy,
    now: new Date(fields.nowIso),
    dataDir: fields.dataDir,
  })
  db.prepare(
    `INSERT INTO desktop_extract_jobs(id, store_id, filename, mime, size_bytes, source_sha256, source_attachment_id, mode, status, stage,
       progress_pct, pages_total, pages_done, evidence_version, retry_of, requested_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'queued', 0, 0, 0, ?, ?, ?, ?, ?)`,
  ).run(
    jobId, fields.storeId, fields.filename, fields.mime, fields.bytes.length, fields.sha256, attachment.id, fields.mode,
    DESKTOP_OCR_EVIDENCE_VERSION, fields.retryOf, fields.requestedBy, fields.nowIso, fields.nowIso,
  )
  writeAudit(db, {
    storeId: fields.storeId,
    actorUserId: fields.requestedBy,
    action: fields.retryOf ? 'ocr.desktop.retry_requested' : 'ocr.desktop.created',
    entityType: 'desktop_extract_job',
    entityId: jobId,
    after: {
      filename: fields.filename,
      mime: fields.mime,
      sizeBytes: fields.bytes.length,
      sourceSha256: fields.sha256,
      mode: fields.mode,
      retryOf: fields.retryOf,
      evidenceVersion: DESKTOP_OCR_EVIDENCE_VERSION,
      originalAttachmentId: attachment.id,
    },
    now: new Date(fields.nowIso),
  })
  return getJobRowById(db, jobId) as DesktopJobRow
}

/**
 * Create a desktop extraction job for an uploaded PDF/PNG/JPEG. The original
 * bytes are stored encrypted; extraction is scheduled on the bounded runner
 * and returns immediately with a queued job. No stock/draft is created.
 */
export function createDesktopJob(ctx: ServiceContext, input: CreateDesktopJobInput): Record<string, unknown> {
  assertAnyPermission(ctx, ['purchase.import', 'ocr.review'])
  const db = ctx.db
  const storeId = ctx.actor.storeId
  const now = ctx.now()
  const nowIso = now.toISOString()
  const mode = normaliseMode(input.mode)
  const decoded = decodeSourceFile(input)
  if (mode === 'text' && decoded.mime !== 'application/pdf') {
    throw badRequest('INVALID_EXTRACTION_MODE', 'mode "text" is only valid for PDF files (images always run local OCR)')
  }
  recoverStaleDesktopJobs(ctx)
  const job = withImmediate(db, () =>
    insertJobRow(db, {
      storeId,
      filename: decoded.filename,
      mime: decoded.mime,
      bytes: decoded.bytes,
      sha256: decoded.sha256,
      mode,
      requestedBy: ctx.actor.userId,
      nowIso,
      retryOf: null,
      dataDir: ctx.dataDir,
    }),
  )
  getRunner(db, ctx.dataDir, ctx.now).enqueue(job.id)
  return { job: publicDesktopJob(job) }
}

export interface DesktopJobListQuery {
  status?: string
  limit?: number
  offset?: number
}

export function listDesktopJobs(ctx: ServiceContext, query: DesktopJobListQuery = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['ocr.review', 'purchase.read'])
  const db = ctx.db
  // Read-only view: no stale-recovery writes here (writer-triggered recovery only).
  const where: string[] = ['store_id = ?']
  const params: unknown[] = [ctx.actor.storeId]
  if (query.status) {
    if (!['queued', 'running', 'completed', 'failed', 'cancelled'].includes(query.status)) {
      throw badRequest('INVALID_STATUS_FILTER', 'status must be queued, running, completed, failed or cancelled')
    }
    where.push('status = ?')
    params.push(query.status)
  }
  const whereSql = where.join(' AND ')
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 25), 1), 100)
  const offset = Math.max(Math.trunc(query.offset ?? 0), 0)
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM desktop_extract_jobs WHERE ${whereSql}`).get(...(params as never[])) as { c: number }).c
  const rows = db
    .prepare(`SELECT * FROM desktop_extract_jobs WHERE ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(...(params as never[]), limit, offset) as unknown as DesktopJobRow[]
  return { items: rows.map(publicDesktopJob), total, limit, offset, activeCount: rows.filter((r) => r.status === 'running' || r.status === 'queued').length }
}

export function getDesktopJob(ctx: ServiceContext, id: string): Record<string, unknown> {
  assertAnyPermission(ctx, ['ocr.review', 'purchase.read'])
  // Read-only view: no stale-recovery writes here (writer-triggered recovery only).
  return { job: publicDesktopJob(getJobRow(ctx.db, ctx.actor.storeId, id)) }
}

/**
 * Request cancellation. Queued jobs are cancelled immediately; a running job
 * is flagged and stops at its next cooperative yield (it can never create a
 * scan after the flag is observed, and never posts/drafts anything).
 *
 * POC ownership intent: any user in the same store with `purchase.import` or
 * `ocr.review` may cancel/retry ANY desktop job in that store (shared
 * workstation workflow; the job retains `requested_by` for audit). There is no
 * per-job ownership restriction; adding one would be a follow-up policy change.
 */
export function cancelDesktopJob(ctx: ServiceContext, id: string): Record<string, unknown> {
  assertAnyPermission(ctx, ['purchase.import', 'ocr.review'])
  const db = ctx.db
  const now = ctx.now()
  const nowIso = now.toISOString()
  const runner = getRunner(db, ctx.dataDir, ctx.now)
  // Cancel is itself a writer action, but it does NOT sweep stale jobs here:
  // the whole writeRoute runs in one immediate transaction, so a recovery
  // followed by a JOB_NOT_CANCELLABLE conflict would be rolled back. A stale
  // running/queued row with no live runner is simply cancelled (nothing was
  // stored/drafted/posted); retry/create writer actions perform the stale sweep.
  return withImmediate(db, () => {
    const job = getJobRow(db, ctx.actor.storeId, id)
    if (job.status === 'cancelled') return { job: publicDesktopJob(job) }
    if (job.status === 'completed' || job.status === 'failed') {
      throw conflict('JOB_NOT_CANCELLABLE', `This extraction is already ${job.status} and can no longer be cancelled`, { jobId: id, status: job.status })
    }
    const active = runner.isActive(job.id)
    if (active) {
      db.prepare('UPDATE desktop_extract_jobs SET cancel_requested = 1, cancelled_by = ?, updated_at = ? WHERE id = ? AND store_id = ?').run(ctx.actor.userId, nowIso, job.id, ctx.actor.storeId)
      writeAudit(db, {
        storeId: ctx.actor.storeId,
        actorUserId: ctx.actor.userId,
        action: 'ocr.desktop.cancel_requested',
        entityType: 'desktop_extract_job',
        entityId: job.id,
        after: { filename: job.filename, stage: job.stage },
        now,
      })
      return { job: publicDesktopJob(getJobRow(db, ctx.actor.storeId, id)) }
    }
    // Queued (not yet started): cancel now and drop from the queue.
    runner.removeQueued(job.id)
    db.prepare(
      "UPDATE desktop_extract_jobs SET status = 'cancelled', stage = 'cancelled', cancel_requested = 1, cancelled_by = ?, cancelled_at = ?, finished_at = ?, updated_at = ? WHERE id = ? AND store_id = ?",
    ).run(ctx.actor.userId, nowIso, nowIso, nowIso, job.id, ctx.actor.storeId)
    writeAudit(db, {
      storeId: ctx.actor.storeId,
      actorUserId: ctx.actor.userId,
      action: 'ocr.desktop.cancelled',
      entityType: 'desktop_extract_job',
      entityId: job.id,
      after: { filename: job.filename, stage: job.stage ?? 'queued' },
      now,
    })
    return { job: publicDesktopJob(getJobRow(db, ctx.actor.storeId, id)) }
  })
}

/**
 * Retry a failed/cancelled/completed job with the same original document.
 * The retry is a NEW job row (linked by `retry_of`) and may switch mode
 * (e.g. a text-layer-only attempt that failed can be retried with `ocr`/auto
 * fallback). Nothing is posted/drafted by the retry itself.
 *
 * POC ownership intent: any user in the same store with `purchase.import` or
 * `ocr.review` may retry ANY desktop job (shared workstation); the new job's
 * `requested_by` is the retrying user and `retry_of` keeps the chain/audit.
 */
export function retryDesktopJob(ctx: ServiceContext, id: string, input: { mode?: DesktopJobMode } = {}): Record<string, unknown> {
  assertAnyPermission(ctx, ['purchase.import', 'ocr.review'])
  const db = ctx.db
  const now = ctx.now()
  const nowIso = now.toISOString()
  // Writer-triggered recovery first: an abandoned queued/running job becomes
  // failed/retryable, so retrying a stale job works without a separate sweep.
  recoverStaleDesktopJobs(ctx)
  const original = getJobRow(db, ctx.actor.storeId, id)
  if (original.status === 'queued' || original.status === 'running') {
    throw conflict('JOB_IN_PROGRESS', 'This extraction is still running; wait for it to finish or cancel it before retrying', { jobId: id, status: original.status })
  }
  if (!original.source_attachment_id) throw unprocessable('SOURCE_MISSING', 'The original document for this job is no longer available; upload the file again', { jobId: id })
  const mode = input.mode !== undefined ? normaliseMode(input.mode) : original.mode
  if (mode === 'text' && original.mime !== 'application/pdf') {
    throw badRequest('INVALID_EXTRACTION_MODE', 'mode "text" is only valid for PDF files (images always run local OCR)')
  }
  let bytes: Buffer
  try {
    const meta = getAttachmentMeta(db, ctx.actor.storeId, original.source_attachment_id)
    bytes = readAttachmentBytes(ctx.dataDir, meta)
  } catch (error) {
    throw unprocessable('SOURCE_UNAVAILABLE', 'The original document for this job could not be read; upload the file again', {
      jobId: id,
      reason: String((error as Error)?.message ?? error).slice(0, 160),
    })
  }
  const job = withImmediate(db, () =>
    insertJobRow(db, {
      storeId: ctx.actor.storeId,
      filename: original.filename,
      mime: original.mime,
      bytes,
      sha256: original.source_sha256,
      mode,
      requestedBy: ctx.actor.userId,
      nowIso,
      retryOf: original.id,
      dataDir: ctx.dataDir,
    }),
  )
  getRunner(db, ctx.dataDir, ctx.now).enqueue(job.id)
  return { job: publicDesktopJob(job), retryOf: original.id }
}

/** Test/benchmark helper: wait until a job reaches a terminal state. */
export async function waitForDesktopJob(
  ctx: ServiceContext,
  id: string,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<DesktopJobRow> {
  const timeoutMs = options.timeoutMs ?? 15_000
  const pollMs = options.pollMs ?? 15
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const row = getJobRow(ctx.db, ctx.actor.storeId, id)
    if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') return row
    if (Date.now() > deadline) throw new Error(`Timed out waiting for desktop extraction job ${id} (status ${row.status})`)
    await new Promise<void>((resolve) => setTimeout(resolve, pollMs))
  }
}

/** Diagnostics for the scanner UI/health: what the local fallback can read. */
export function desktopExtractionCapabilities(): Record<string, unknown> {
  return {
    engines: [
      { id: ENGINE_PDF_TEXT, kind: 'pdf-text', description: 'Positioned text extracted directly from a PDF text layer (no OCR; confidence 1.0).', offline: true },
      { id: ENGINE_PDF_IMAGE_OCR, kind: 'pdf-image-ocr', description: 'CPU-only bitmap OCR of embedded scanned page images in a PDF.', offline: true },
      { id: ENGINE_BITMAP_OCR, kind: 'bitmap-ocr', description: 'CPU-only bitmap OCR for PNG/JPEG invoice pages (bundled 5×7 synthetic-layout recogniser).', offline: true },
    ],
    supportedMime: [...DESKTOP_ALLOWED_MIME],
    maxSourceBytes: DESKTOP_SOURCE_MAX_BYTES,
    evidenceVersion: DESKTOP_OCR_EVIDENCE_VERSION,
    lowConfidenceThreshold: BITMAP_LOW_CONFIDENCE,
    localOnly: true,
    hardwareNote: 'Synthetic-fixture recogniser only; real scanner/Windows accuracy and 30s-per-page benchmarks remain pending.',
  }
}
