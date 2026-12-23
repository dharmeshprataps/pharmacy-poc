/**
 * OCR + device pairing routes (PUR-10..12 host side).
 *
 *   POST   /api/devices/pairing         auth + device.manage + CSRF  -> short-lived pairing code
 *   POST   /api/devices/pair            public, CSRF-exempt           -> { deviceId, token } once
 *   GET    /api/devices                 auth + device.manage
 *   POST   /api/devices/:id/revoke      auth + device.manage + CSRF
 *   POST   /api/ocr/scans               device Bearer token (CSRF-exempt) OR ocr.review session (CSRF required)
 *   POST   /api/ocr/import              auth session + CSRF (USB/local file; same validator)
 *   GET    /api/ocr/scans               auth + ocr.review/purchase.read
 *   GET    /api/ocr/scans/:id           auth + ocr.review/purchase.read
 *   POST   /api/ocr/scans/:id/create-draft  auth + purchase.manage + CSRF
 */
import { Router, type NextFunction, type Request, type Response } from 'express'
import { z } from 'zod'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import { requireAuth } from '../auth'
import { unauthorized } from '../../shared/errors'
import type { Db } from '../db'
import {
  contextForDevice,
  createDraftFromScan,
  createPairingChallenge,
  getScan,
  intakeScan,
  listDevices,
  listScans,
  pairDevice,
  readScanSourceImage,
  requireDeviceByToken,
  reviewScanPreview,
  revokeDevice,
  type CreateDraftFromScanOverrides,
  type IntakeScanOptions,
  type OcrScanPayloadInput,
  type ScanListQuery,
} from '../services/ocr'
import { getPairingInfo } from '../services/pairing-info'
import {
  cancelDesktopJob,
  createDesktopJob,
  desktopExtractionCapabilities,
  getDesktopJob,
  listDesktopJobs,
  retryDesktopJob,
  type CreateDesktopJobInput,
} from '../services/desktop-ocr'

export interface OcrRouterOptions {
  db: Db
  now: () => Date
  dataDir: string
  /** Actual HTTP bind host/port, used by GET /devices/pairing-info. */
  listenHost?: string
  listenPort?: number
  networkInterfaces?: () => NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>
}

const BboxSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().nonnegative(),
  h: z.number().finite().nonnegative(),
})

const BlockSchema = z
  .object({
    text: z.string().min(1).max(2000),
    bbox: BboxSchema,
    confidence: z.number().finite().optional(),
    angle: z.number().finite().optional(),
  })
  .passthrough()

const PageSchema = z
  .object({
    pageNumber: z.number().finite().optional(),
    width: z.number().finite().positive().optional(),
    height: z.number().finite().positive().optional(),
    blocks: z.array(BlockSchema).max(5000).optional(),
  })
  .passthrough()

const LineSchema = z
  .object({
    text: z.string().min(1).max(2000),
    bbox: BboxSchema.optional(),
    confidence: z.number().finite().optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    w: z.number().finite().nonnegative().optional(),
    h: z.number().finite().nonnegative().optional(),
  })
  .passthrough()

/** Scan package schema shared by device/LAN intake and USB import. Extra
 * Android fields (textBlocks, rows, quality, device, schemaVersion) pass
 * through untouched and are ignored by the parser. */
const ScanSchema = z
  .object({
    schemaVersion: z.number().int().optional(),
    scanId: z.string().min(6).max(100),
    capturedAt: z.string().max(40).nullable().optional(),
    supplierGuess: z.string().max(200).nullable().optional(),
    layoutId: z.string().max(60).nullable().optional(),
    sourceChannel: z.string().max(20).nullable().optional(),
    mime: z.string().max(40),
    imageBase64: z.string().max(20 * 1024 * 1024),
    imageHash: z.string().max(80).nullable().optional(),
    imageSha256: z.string().max(80).nullable().optional(),
    pages: z.array(PageSchema).max(10).optional(),
    lines: z.array(LineSchema).max(5000).optional(),
    imageWidth: z.number().finite().positive().optional(),
    imageHeight: z.number().finite().positive().optional(),
  })
  .passthrough()
  .refine((v) => (Array.isArray(v.pages) && v.pages.length > 0) || (Array.isArray(v.lines) && v.lines.length > 0), {
    message: 'pages (or lines) with positioned OCR text blocks are required',
    path: ['pages'],
  })

const PairSchema = z.object({
  code: z.string().min(6).max(12),
  name: z.string().min(1).max(80),
})

/**
 * One reviewer-editable OCR row. Every accepted row must carry `confirmed: true`
 * (explicit field verification) when the reviewed-row path is used.
 */
const ReviewedRowSchema = z.object({
  rowNo: z.number().int().min(1).max(9999).optional(),
  productId: z.string().max(80).nullable().optional(),
  productText: z.string().max(500).nullable().optional(),
  supplierCode: z.string().max(80).nullable().optional(),
  batchNo: z.string().max(80).nullable().optional(),
  expiryDate: z.string().max(30).nullable().optional(),
  expiryPrecision: z.enum(['day', 'month']).optional(),
  qtyUnits: z.number().int().min(0).max(1_000_000).nullable().optional(),
  freeUnits: z.number().int().min(0).max(1_000_000).optional(),
  acceptedUnits: z.number().int().min(0).max(1_000_000).nullable().optional(),
  rejectedUnits: z.number().int().min(0).max(1_000_000).optional(),
  shortUnits: z.number().int().min(0).max(1_000_000).optional(),
  unitCode: z.string().max(40).nullable().optional(),
  ptrPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  mrpPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  taxRateBp: z.number().int().min(0).max(10000).nullable().optional(),
  hsn: z.string().max(20).nullable().optional(),
  discountPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  sourceLineTotalPaise: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable().optional(),
  confirmed: z.boolean().optional(),
})

const ReviewPreviewSchema = z.object({
  supplierId: z.string().max(80).nullable().optional(),
  declaredTotalPaise: z.number().int().min(0).nullable().optional(),
  shippingPaise: z.number().int().min(0).optional(),
  roundoffPaise: z.number().int().optional(),
  rows: z.array(ReviewedRowSchema).max(500).optional(),
})

const CreateDraftSchema = z.object({
  supplierId: z.string().max(80).nullable().optional(),
  invoiceNo: z.string().max(80).nullable().optional(),
  invoiceDate: z.string().max(20).nullable().optional(),
  paymentMode: z.enum(['credit', 'cash']).optional(),
  declaredTotalPaise: z.number().int().nullable().optional(),
  shippingPaise: z.number().int().optional(),
  roundoffPaise: z.number().int().optional(),
  rows: z.array(ReviewedRowSchema).max(500).optional(),
  reviewed: z.boolean().optional(),
  overrides: z
    .object({
      supplierId: z.string().max(80).nullable().optional(),
      invoiceNo: z.string().max(80).nullable().optional(),
      invoiceDate: z.string().max(20).nullable().optional(),
      paymentMode: z.enum(['credit', 'cash']).optional(),
      declaredTotalPaise: z.number().int().nullable().optional(),
      shippingPaise: z.number().int().optional(),
      roundoffPaise: z.number().int().optional(),
      rows: z.array(ReviewedRowSchema).max(500).optional(),
      reviewed: z.boolean().optional(),
    })
    .optional(),
})

const DesktopJobSchema = z.object({
  filename: z.string().min(1).max(255),
  mime: z.string().max(60).nullable().optional(),
  contentBase64: z.string().min(1).max(13 * 1024 * 1024),
  mode: z.enum(['auto', 'text', 'ocr']).optional(),
})

const DesktopRetrySchema = z.object({
  mode: z.enum(['auto', 'text', 'ocr']).optional(),
})

export function ocrRouter(options: OcrRouterOptions): Router {
  const router = Router()
  const { db, now, dataDir } = options

  // ---- device pairing -----------------------------------------------------
  router.post(
    '/devices/pairing',
    requireAuth,
    writeRoute((req) => createPairingChallenge(ctxOf(req))),
  )

  router.post(
    '/devices/pair',
    route((req) => {
      const input = parse(PairSchema, req.body ?? {})
      return pairDevice(db, now(), { code: input.code, name: input.name })
    }),
  )

  router.get(
    '/devices',
    requireAuth,
    route((req) => listDevices(ctxOf(req))),
  )

  /**
   * Which local address should the operator type into the phone, and is it
   * reachable from the LAN? Auth + device.manage only; no-store. The bind
   * host/port come from the actual server, never from request headers.
   */
  router.get(
    '/devices/pairing-info',
    requireAuth,
    route((req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      return getPairingInfo(ctxOf(req), {
        listenHost: options.listenHost,
        listenPort: options.listenPort ?? req.socket.localPort ?? null,
        interfaces: options.networkInterfaces,
      })
    }),
  )

  router.post(
    '/devices/:id/revoke',
    requireAuth,
    writeRoute((req) => revokeDevice(ctxOf(req), param(req, 'id'))),
  )

  // ---- scan intake --------------------------------------------------------
  /**
   * Device Bearer token (CSRF-exempt, no ambient cookie authority) or an
   * authenticated ocr.review session (normal CSRF header required).
   */
  router.post('/ocr/scans', (req: Request, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.header('authorization') ?? ''
      let ctx
      let deviceId: string | null = null
      if (/^Bearer\s+/i.test(authHeader)) {
        const token = authHeader.replace(/^Bearer\s+/i, '').trim()
        const device = requireDeviceByToken(db, token)
        ctx = contextForDevice(db, now, req.requestId ?? '', dataDir, device)
        deviceId = device.id
      } else if (req.ctx) {
        ctx = req.ctx
      } else {
        throw unauthorized('Provide a device bearer token or sign in to upload a scan')
      }
      const input = parse(ScanSchema, req.body ?? {}) as unknown as OcrScanPayloadInput
      const intakeOptions: IntakeScanOptions = deviceId ? { deviceId } : { sessionPermissions: ['ocr.review', 'purchase.import'] }
      return res.json(intakeScan(ctx, input, intakeOptions))
    } catch (error) {
      next(error)
    }
  })

  /** USB/local-file import: authenticated session + CSRF, same validator and
   * dedupe as the LAN path, source channel forced to `usb`. The body may be a
   * bare scan package or `{ package: <scan package> }`. */
  router.post(
    '/ocr/import',
    requireAuth,
    writeRoute((req) => {
      const body = (req.body ?? {}) as Record<string, unknown>
      const payload = body.package && typeof body.package === 'object' ? (body.package as Record<string, unknown>) : body
      const input = parse(ScanSchema, payload) as unknown as OcrScanPayloadInput
      return intakeScan(ctxOf(req), input, { forcedChannel: 'usb', sessionPermissions: ['purchase.import'] })
    }),
  )

  router.get(
    '/ocr/scans',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      const listQuery: ScanListQuery = {
        status: queryString(q.status),
        sourceChannel: queryString(q.sourceChannel),
        limit: q.limit !== undefined && q.limit !== '' ? Number(Array.isArray(q.limit) ? q.limit[0] : q.limit) : undefined,
        offset: q.offset !== undefined && q.offset !== '' ? Number(Array.isArray(q.offset) ? q.offset[0] : q.offset) : undefined,
      }
      return listScans(ctxOf(req), listQuery)
    }),
  )

  // Original encrypted scan image for the review workspace. Authenticated and
  // permission-checked (same read permission as scan detail); audited; served
  // with private/no-store headers. JSON scan payloads never contain base64.
  router.get('/ocr/scans/:id/image', requireAuth, (req: Request, res: Response, next: NextFunction) => {
    try {
      const { meta, bytes } = readScanSourceImage(ctxOf(req), param(req, 'id'))
      const ext = meta.mime === 'image/png' ? 'png' : meta.mime === 'image/webp' ? 'webp' : meta.mime === 'application/pdf' ? 'pdf' : 'jpg'
      const safeName = String(param(req, 'id')).replace(/[^A-Za-z0-9._-]/g, '_')
      res.setHeader('Content-Type', meta.mime)
      res.setHeader('Content-Length', String(bytes.length))
      res.setHeader('Cache-Control', 'private, no-store, max-age=0')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Content-Disposition', `inline; filename="scan-${safeName}.${ext}"`)
      res.send(bytes)
    } catch (error) {
      next(error)
    }
  })

  // Dry-run review preview: map corrected OCR rows + source-vs-computed totals.
  // Read-only (never creates a draft, stock or ledger row); enables the review
  // workspace to show matched/ambiguous/unmatched status before drafting.
  router.post(
    '/ocr/scans/:id/review-preview',
    requireAuth,
    route((req) => {
      const input = parse(ReviewPreviewSchema, req.body ?? {})
      return reviewScanPreview(ctxOf(req), param(req, 'id'), input)
    }),
  )

  router.get(
    '/ocr/scans/:id',
    requireAuth,
    route((req) => getScan(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/ocr/scans/:id/create-draft',
    requireAuth,
    writeRoute((req) => {
      const body = parse(CreateDraftSchema, req.body ?? {})
      const overrides: CreateDraftFromScanOverrides = {
        supplierId: body.overrides?.supplierId ?? body.supplierId ?? null,
        invoiceNo: body.overrides?.invoiceNo ?? body.invoiceNo ?? null,
        invoiceDate: body.overrides?.invoiceDate ?? body.invoiceDate ?? null,
        paymentMode: body.overrides?.paymentMode ?? body.paymentMode,
        declaredTotalPaise: body.overrides?.declaredTotalPaise !== undefined ? body.overrides.declaredTotalPaise : body.declaredTotalPaise,
        shippingPaise: body.overrides?.shippingPaise ?? body.shippingPaise,
        roundoffPaise: body.overrides?.roundoffPaise ?? body.roundoffPaise,
        rows: body.overrides?.rows ?? body.rows,
        reviewed: body.overrides?.reviewed ?? body.reviewed,
      }
      return createDraftFromScan(ctxOf(req), param(req, 'id'), overrides)
    }),
  )

  // ---- PUR-08 desktop-local PDF/OCR fallback ---------------------------------
  /** What the local fallback can read (synthetic-fixture recogniser; no cloud). */
  router.get(
    '/ocr/desktop/capabilities',
    requireAuth,
    route(() => desktopExtractionCapabilities()),
  )

  /**
   * Upload a PDF/PNG/JPEG invoice for local extraction. Returns a queued job;
   * poll GET /ocr/desktop/jobs/:id for progress. Nothing is drafted or posted.
   */
  router.post(
    '/ocr/desktop/jobs',
    requireAuth,
    route((req) => {
      const input = parse(DesktopJobSchema, req.body ?? {}) as CreateDesktopJobInput
      return createDesktopJob(ctxOf(req), input)
    }),
  )

  router.get(
    '/ocr/desktop/jobs',
    requireAuth,
    route((req) => {
      const q = req.query as Record<string, unknown>
      const n = (v: unknown): number | undefined => (v !== undefined && v !== '' ? Number(Array.isArray(v) ? v[0] : v) : undefined)
      return listDesktopJobs(ctxOf(req), { status: queryString(q.status), limit: n(q.limit), offset: n(q.offset) })
    }),
  )

  router.get(
    '/ocr/desktop/jobs/:id',
    requireAuth,
    route((req) => getDesktopJob(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/ocr/desktop/jobs/:id/cancel',
    requireAuth,
    writeRoute((req) => cancelDesktopJob(ctxOf(req), param(req, 'id'))),
  )

  router.post(
    '/ocr/desktop/jobs/:id/retry',
    requireAuth,
    route((req) => {
      const body = parse(DesktopRetrySchema, req.body ?? {}) as { mode?: 'auto' | 'text' | 'ocr' }
      return retryDesktopJob(ctxOf(req), param(req, 'id'), body)
    }),
  )

  return router
}
