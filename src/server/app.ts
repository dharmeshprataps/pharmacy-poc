import express, { type NextFunction, type Request, type Response } from 'express'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Db } from './db'
import { AppError } from '../shared/errors'
import { requireCsrf } from './auth'
import { authRouter } from './routes/auth'
import { platformRouter } from './routes/platform'
import { backupRouter } from './routes/backup'
import { updateRouter } from './routes/updates'
import { inventoryRouter } from './routes/inventory'
import { catalogRouter } from './routes/catalog'
import { catalogueProvenanceRouter } from './routes/catalogue-provenance'
import { coldchainRouter } from './routes/coldchain'
import { labelsRouter } from './routes/labels'
import { printRouter } from './routes/print'
import { scanRouter } from './routes/scan'
import { reorderRouter } from './routes/reorder'
import { expiryRouter } from './routes/expiry'
import { claimsRouter } from './routes/claims'
import { customersRouter } from './routes/customers'
import { importsRouter } from './routes/imports'
import { migrationsRouter } from './routes/migrations'
import { compositionReferenceRouter } from './routes/composition-reference'
import { ocrRouter } from './routes/ocr'
import { purchasingRouter } from './routes/purchasing'
import { salesRouter } from './routes/sales'
import { prescriptionsRouter } from './routes/prescriptions'
import { financeRouter } from './routes/finance'
import { ledgerRouter } from './routes/ledger'
import { reportsRouter } from './routes/reports'
import { staffOrdersRouter } from './routes/staff-orders'
import { saleOrdersRouter } from './routes/sale-orders'
import { offersRouter } from './routes/offers'
import { wholesaleRouter } from './routes/wholesale'
import { accountingRouter } from './routes/accounting'
import { outboxRouter } from './routes/outbox'
import { mobileReportsRouter } from './routes/mobile-reports'
import { UNCONFIGURED_EXTERNAL_GATEWAY, resolveOutboxPolicy, type ExternalGateway, type OutboxPolicy } from './services/outbox'

export interface AppOptions {
  db: Db
  dataDir: string
  publicDir?: string
  now?: () => Date
  /** The host/port the HTTP server is actually bound to (for /devices/pairing-info). */
  listenHost?: string
  listenPort?: number
  /** Injectable network interface listing for tests; defaults to os.networkInterfaces(). */
  networkInterfaces?: () => NodeJS.Dict<import('node:os').NetworkInterfaceInfo[]>
  /** Injectable free-space probe for deterministic backup/restore disk-precheck tests. */
  backupFreeBytes?: (dir: string) => number | null
  /** SYS-16: external-service gateway. Defaults to `unconfigured` (everything unavailable; manual fallbacks only). */
  externalGateway?: ExternalGateway
  /** SYS-16: bounded retry/timeout policy for the outbox dispatcher. */
  outboxPolicy?: Partial<OutboxPolicy>
  /** Override the compiled-in SYS-15 update signing trust anchors (tests/vendor key rotation). */
  updateTrustAnchors?: readonly import('./services/update-trust').UpdateTrustAnchor[]
}

const CSRF_EXEMPT_PREFIXES = ['/api/health', '/api/setup', '/api/auth/login', '/api/auth/unlock', '/api/devices/pair', '/api/mobile/pair']

function isCsrfExempt(req: Request): boolean {
  const path = (req.originalUrl || req.url || '').split('?')[0]
  // Device-token scan uploads are authenticated by a Bearer token, not by a
  // browser session. A cookie-authenticated scan upload/import must still send
  // a CSRF token; only requests that actually present a device Bearer token
  // are exempt, and only on the scan-upload route (not /api/ocr/import).
  if (path === '/api/ocr/scans' || path.startsWith('/api/ocr/scans/')) {
    return Boolean(req.header('authorization')?.startsWith('Bearer '))
  }
  return CSRF_EXEMPT_PREFIXES.some((p) => path === p || path.startsWith(p + '/'))
}

export function createApp(options: AppOptions): express.Express {
  const { db } = options
  const now = options.now ?? (() => new Date())
  const dataDir = resolve(options.dataDir)
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '12mb' }))
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    next()
  })

  const authOptions = { db, dataDir, now }
  // attachRequestContext is installed by authRouter; everything mounted after
  // it shares the same request context and CSRF check.
  app.use('/api', authRouter(authOptions))
  app.use('/api', (req: Request, res: Response, next: NextFunction) => {
    // req.path is mount-relative inside `app.use('/api', ...)`; the exemption
    // helper compares the full URL path (and requires a device Bearer token for
    // the scan-upload route).
    if (isCsrfExempt(req)) return next()
    requireCsrf(req, res, next)
  })
  app.use('/api', platformRouter())
  app.use('/api', backupRouter({ db, dataDir, now, freeBytes: options.backupFreeBytes }))
  app.use('/api', updateRouter({ db, dataDir, now, trustAnchors: options.updateTrustAnchors, freeBytes: options.backupFreeBytes }))
  app.use('/api', mobileReportsRouter({ db, dataDir, now, listenHost: options.listenHost, listenPort: options.listenPort, networkInterfaces: options.networkInterfaces }))
  // purchasing + OCR are mounted before inventory/catalog/reorder/...: those
  // routers apply a blanket `router.use(requireAuth)`, while /api/devices/pair
  // is public and /api/ocr/scans authenticates a device Bearer token (no
  // session). Their route paths are otherwise disjoint from the main routers,
  // which keep their main-branch order below.
  app.use('/api', purchasingRouter())
  app.use(
    '/api',
    ocrRouter({
      db,
      now,
      dataDir,
      listenHost: options.listenHost,
      listenPort: options.listenPort,
      networkInterfaces: options.networkInterfaces,
    }),
  )
  app.use('/api', inventoryRouter())
  app.use('/api', catalogRouter())
  app.use('/api', catalogueProvenanceRouter({ trustAnchors: options.updateTrustAnchors }))
  app.use('/api', coldchainRouter())
  app.use('/api', labelsRouter())
  app.use('/api', printRouter())
  app.use('/api', scanRouter())
  app.use('/api', reorderRouter())
  app.use('/api', expiryRouter())
  app.use('/api', claimsRouter())
  app.use('/api', customersRouter())
  app.use('/api', staffOrdersRouter())
  app.use('/api', saleOrdersRouter())
  app.use('/api', offersRouter())
  app.use('/api', wholesaleRouter())
  app.use('/api', importsRouter())
  app.use('/api', migrationsRouter())
  app.use('/api', compositionReferenceRouter())
  app.use('/api', salesRouter())
  app.use('/api', prescriptionsRouter())
  app.use('/api', financeRouter())
  app.use('/api', ledgerRouter())
  app.use('/api', reportsRouter())
  app.use(
    '/api',
    outboxRouter({ gateway: options.externalGateway ?? UNCONFIGURED_EXTERNAL_GATEWAY, policy: resolveOutboxPolicy(options.outboxPolicy) }),
  )
  app.use('/api', accountingRouter())
  app.use('/api', (req: Request, res: Response) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: `No API route for ${req.method} ${req.originalUrl}` }, requestId: req.requestId })
  })

  const publicDir = options.publicDir ?? join(process.cwd(), 'dist', 'public')
  if (existsSync(publicDir)) {
    app.use(express.static(publicDir, { index: false, maxAge: 0 }))
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) return next()
      const indexFile = join(publicDir, 'index.html')
      if (existsSync(indexFile)) return res.sendFile(indexFile, { dotfiles: 'allow' })
      next()
    })
  }

  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const requestId = req.requestId
    if (res.headersSent) return
    if (err instanceof AppError) {
      const payload = err.toJSON()
      res.status(err.status).json({ ...payload, requestId })
      return
    }
    const anyErr = err as { type?: string; status?: number; message?: string; code?: string }
    if (anyErr?.type === 'entity.parse.failed' || anyErr?.status === 400) {
      res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Request body is not valid JSON' }, requestId })
      return
    }
    if (anyErr?.type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' }, requestId })
      return
    }
    const message = String(anyErr?.message ?? err)
    if (/UNIQUE constraint failed/i.test(message)) {
      res.status(409).json({ error: { code: 'CONFLICT', message: 'That record conflicts with an existing record', details: message }, requestId })
      return
    }
    if (/FOREIGN KEY constraint failed/i.test(message)) {
      res.status(409).json({ error: { code: 'REFERENCE_CONFLICT', message: 'A referenced record is missing or still in use', details: message }, requestId })
      return
    }
    // Migration v3 closed/open-shift DB triggers (cash_movements, expenses, shifts). Map to stable 409 codes.
    if (/SHIFT_CLOSED/.test(message)) {
      res.status(409).json({ error: { code: 'SHIFT_CLOSED', message: 'This shift is closed and cannot accept changes' }, requestId })
      return
    }
    if (/NO_OPEN_SHIFT/.test(message)) {
      res.status(409).json({ error: { code: 'NO_OPEN_SHIFT', message: 'An open shift is required for cash-affecting postings' }, requestId })
      return
    }
    // Migration v8 FIN-01 follow-up triggers (variance acknowledgements, post-close corrections).
    if (/ORIGINAL_SHIFT_NOT_CLOSED/.test(message)) {
      res.status(409).json({ error: { code: 'ORIGINAL_SHIFT_NOT_CLOSED', message: 'Post-close corrections require a closed original shift' }, requestId })
      return
    }
    if (/VARIANCE_ACK_NOT_REQUIRED/.test(message)) {
      res.status(409).json({ error: { code: 'VARIANCE_ACK_NOT_REQUIRED', message: 'This shift variance does not need an acknowledgement' }, requestId })
      return
    }
    if (/INVALID_CORRECTION/.test(message)) {
      res.status(400).json({ error: { code: 'INVALID_CORRECTION', message: 'The post-close correction is not valid' }, requestId })
      return
    }
    if (/would make state balance negative/i.test(message)) {
      res.status(409).json({ error: { code: 'STOCK_CONFLICT', message: 'The stock ledger rejected a movement that would make a state balance negative' }, requestId })
      return
    }
    if (/append-only/i.test(message)) {
      res.status(409).json({ error: { code: 'IMMUTABLE_RECORD', message: 'This record is append-only and cannot be modified or deleted' }, requestId })
      return
    }
    if (/database is locked|SQLITE_BUSY/i.test(message)) {
      res.status(503).json({ error: { code: 'DATABASE_BUSY', message: 'The local database is busy. Please retry.' }, requestId })
      return
    }
    // Do not leak stack traces or secrets; log a compact diagnostic for the operator.
    console.error(`[${requestId}] ${req.method} ${req.originalUrl}:`, err)
    res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected local error occurred. No changes were committed if this was a posting action.' }, requestId })
  })

  return app
}
