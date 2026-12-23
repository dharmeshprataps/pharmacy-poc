/**
 * SYS-07 (#77) — optional mobile owner reports and sync status routes.
 *
 *   POST /api/mobile/pairing          owner session + report.mobile (+ CSRF) → 8-char code (5 min)
 *   POST /api/mobile/pair             public, code-only                       → read-only bearer token (shown once)
 *   GET  /api/mobile/devices          owner session + report.mobile           → paired phones + sync telemetry
 *   POST /api/mobile/devices/:id/revoke owner session + report.mobile (+ CSRF) → immediate revocation
 *   GET  /api/mobile/reports/snapshot owner session OR Bearer phmob_… (read-only) → snapshot + sync status
 *
 * The snapshot GET is the only route that accepts a mobile bearer token, and it
 * only reads. No mobile route accepts a business mutation; writes stay on the
 * authoritative desktop. The public /pair route is CSRF-exempt like
 * /api/devices/pair (no ambient cookie authority; protected by the 5-minute
 * single-use code).
 */
import { Router, type Request, type Response, type NextFunction, type RequestHandler } from 'express'
import { z } from 'zod'
import { requireAuth } from '../auth'
import type { Db } from '../db'
import { unauthorized } from '../../shared/errors'
import { ctxOf, param, parse, queryString, route, writeRoute } from './helpers'
import {
  createMobilePairing,
  getMobileSnapshot,
  listMobileDevices,
  mobileContextFromToken,
  pairMobileDevice,
  recordMobileSync,
  revokeMobileDevice,
  type MobilePairingOptions,
} from '../services/mobile-reports'

const PairInputSchema = z
  .object({
    code: z.string().min(1).max(32),
    label: z.string().max(80).optional(),
  })
  .strict()

export interface MobileReportsRouterOptions extends MobilePairingOptions {
  db: Db
  now: () => Date
  dataDir: string
}

function noStore(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store')
  next()
}

/** Owner-session or mobile-bearer snapshot read. Read-only: no business write path. */
function snapshotHandler(options: MobileReportsRouterOptions): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const date = queryString(req.query.date)
      const authorization = req.header('authorization')
      if (authorization?.startsWith('Bearer ')) {
        const token = mobileContextFromToken(options.db, options.now(), options.dataDir, req.requestId ?? 'mobile', authorization.slice('Bearer '.length))
        const snapshot = getMobileSnapshot(token.ctx, { date })
        recordMobileSync(options.db, token.token.id, options.now())
        const access = snapshot.access as Record<string, unknown>
        res.json({ ...snapshot, access: { ...access, tokenLabel: token.token.label, expiresAt: token.token.expires_at, lastSuccessfulSyncAt: token.token.last_synced_at, lastUsedAt: token.token.last_used_at } })
        return
      }
      if (!req.ctx) throw unauthorized('Pair this phone with a code from the shop PC, or sign in as the owner.')
      res.json(getMobileSnapshot(req.ctx, { date }))
    } catch (error) {
      next(error)
    }
  }
}

export function mobileReportsRouter(options: MobileReportsRouterOptions): Router {
  const router = Router()
  const { db, now, dataDir } = options

  router.post(
    '/mobile/pairing',
    requireAuth,
    noStore,
    writeRoute((req) => createMobilePairing(ctxOf(req), { listenHost: options.listenHost, listenPort: options.listenPort, networkInterfaces: options.networkInterfaces })),
  )

  // Public, code-only exchange (no session/cookie authority). The code is short-lived, single-use,
  // high-entropy (8 chars from 32 symbols) and stored only as a hash.
  router.post(
    '/mobile/pair',
    noStore,
    route((req) => {
      const input = parse(PairInputSchema, req.body ?? {})
      return pairMobileDevice(db, now(), input)
    }),
  )

  router.get(
    '/mobile/devices',
    requireAuth,
    noStore,
    route((req) => listMobileDevices(ctxOf(req))),
  )

  router.post(
    '/mobile/devices/:id/revoke',
    requireAuth,
    noStore,
    writeRoute((req) => revokeMobileDevice(ctxOf(req), param(req, 'id'))),
  )

  router.get('/mobile/reports/snapshot', noStore, snapshotHandler(options))

  return router
}
